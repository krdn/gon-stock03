/**
 * 현물 장부 물리 불변식 단언 시뮬레이터 모듈.
 * - 매 체결 및 종가 평가 시 현물 장부 불변식(음수 현금 금지, 보유 초과 매도 금지, 정수 수량, 자본 일치)을 런타임 단언한다.
 * - 기본 경로(parityMode: false)는 항상 B군 시장 물리(KRX 호가단위·매도세·수수료·스프레드+충격 슬리피지·±30% 상하한가)를 활성화한다.
 * - risk.unconstrained === true 시 A군 선택 리스크 규칙을 전부 우회하고, false 시 15종 가드레일 전수를 실행·기록한다.
 */
import {
  calcCommission,
  computeFillPriceAndCost,
  computeFrictionVersion,
  isPriceLimitBlocked,
  resolveFrictionConfig,
} from './friction.ts';
import { rollingAdvSeries } from './indicators.ts';
import {
  buildUniverseCaches,
  evaluateBreakoutEntry,
  evaluatePortfolioSignalAt,
  evaluateSingleSignalAt,
  genomeWarmup,
  isPortfolioSignal,
  type AssetIndicatorCache,
} from './signals.ts';
import type {
  AdaptiveGuardrailRule,
  CostBreakdown,
  FrictionConfig,
  GuardrailTriggerEvent,
  OrderSide,
  SimulateOptions,
  SimulationResult,
  StrategyGenomeV1,
  TradeRecord,
  UniverseSeries,
} from './types.ts';

interface PositionBook {
  code: string;
  qty: number;
  avgPrice: number;
  entryBar: number;
  trailStop?: number;
}

const INVARIANT_EPS = 1e-6;

/**
 * 매 체결 및 일일 정산 후 현물 장부 물리 불변식을 런타임 단언한다.
 */
function assertSpotLedgerInvariants(params: {
  cash: number;
  prevCash?: number;
  side?: OrderSide;
  qty?: number;
  prevHoldingQty?: number;
  fillPrice?: number;
  notional?: number;
  buyCommission?: number;
  positions: ReadonlyMap<string, PositionBook>;
  markPrices: ReadonlyMap<string, number>;
  equity: number;
}): void {
  if (!Number.isFinite(params.cash) || params.cash < -1e-9) {
    throw new Error(`현물 장부 불변식 위반: 가용 현금이 음수입니다(${params.cash}).`);
  }
  if (params.side !== undefined) {
    if (params.qty === undefined || !Number.isInteger(params.qty) || params.qty <= 0) {
      throw new Error(`현물 장부 불변식 위반: 체결 수량이 양의 정수가 아닙니다(${String(params.qty)}).`);
    }
    if (params.fillPrice === undefined || !Number.isFinite(params.fillPrice) || params.fillPrice <= 0) {
      throw new Error(`현물 장부 불변식 위반: 체결 단가가 유한 양수가 아닙니다(${String(params.fillPrice)}).`);
    }
    if (params.side === 'buy') {
      const prevCash = params.prevCash ?? 0;
      const spent = (params.notional ?? 0) + (params.buyCommission ?? 0);
      if (spent > prevCash + 1e-9) {
        throw new Error(`현물 장부 불변식 위반: 매수 총액(${spent})이 직전 현금(${prevCash})을 초과했습니다.`);
      }
    } else {
      const prevHolding = params.prevHoldingQty ?? 0;
      if (params.qty > prevHolding) {
        throw new Error(`현물 장부 불변식 위반: 매도 수량(${params.qty})이 보유 수량(${prevHolding})을 초과했습니다.`);
      }
    }
  }

  let marketValue = 0;
  for (const [code, pos] of params.positions) {
    if (!Number.isInteger(pos.qty) || pos.qty < 0) {
      throw new Error(`현물 장부 불변식 위반: 보유 수량 손상(${code}=${pos.qty}).`);
    }
    if (pos.qty === 0) continue;
    const mark = params.markPrices.get(code) ?? pos.avgPrice;
    if (!Number.isFinite(mark) || mark <= 0) {
      throw new Error(`현물 장부 불변식 위반: 평가 가격 손상(${code}=${mark}).`);
    }
    marketValue += pos.qty * mark;
  }

  const expectedEquity = params.cash + marketValue;
  if (!Number.isFinite(params.equity) || Math.abs(params.equity - expectedEquity) > INVARIANT_EPS) {
    throw new Error(
      `현물 장부 불변식 위반: 평가 자본 불일치(actual=${params.equity}, expected=${expectedEquity}).`,
    );
  }
}

/**
 * 레거시 backtestRules 패리티 모드용 정수 수량 계산(server/engine.ts unitsAt과 동일).
 */
function parityUnitsAt(budget: number, price: number, feeBps: number): number {
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(price) || price <= 0) return 0;
  let units = Math.floor(budget / (price * (1 + feeBps / 10_000)));
  if (units * price + calcCommission(units * price, feeBps) > budget) {
    units -= 1;
  }
  return Math.max(0, units);
}

/**
 * B군 시장 물리(제곱근 충격 슬리피지 + KRX 호가 반올림 + 수수료) 하에서
 * 예산을 절대 초과하지 않는 최대 정수 매수 수량을 이진 탐색으로 구한다.
 */
function affordableUnitsBPhysics(params: {
  budget: number;
  referencePrice: number;
  isEtf: boolean;
  dailyVol: number;
  advNotional: number;
  config: FrictionConfig;
}): number {
  const { budget, referencePrice, isEtf, dailyVol, advNotional, config } = params;
  if (!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(referencePrice) || referencePrice <= 0) {
    return 0;
  }
  const upper = Math.floor(budget / referencePrice);
  if (upper <= 0) return 0;

  const totalOutlay = (qty: number): number => {
    const res = computeFillPriceAndCost({
      side: 'buy',
      referencePrice,
      qty,
      isEtf,
      dailyVol,
      advNotional,
      config,
    });
    return res.notional + res.cost.commission;
  };

  if (totalOutlay(upper) <= budget) return upper;

  let lo = 0;
  let hi = upper;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (totalOutlay(mid) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * 과거 종료 거래 수익률만으로 Fractional Kelly 비율을 추정한다(미래참조 0).
 */
function estimateFractionalKellyFraction(
  closedReturns: readonly number[],
  lambda: number,
  lookbackTrades: number,
  minFraction: number,
  maxFraction: number,
): number {
  if (closedReturns.length < 5) return Math.min(maxFraction, Math.max(minFraction, 0.25));
  const slice = closedReturns.slice(-lookbackTrades);
  let wins = 0;
  let winSum = 0;
  let lossSum = 0;
  let losses = 0;
  for (const r of slice) {
    if (r > 0) {
      wins += 1;
      winSum += r;
    } else if (r < 0) {
      losses += 1;
      lossSum += -r;
    }
  }
  if (wins === 0 || losses === 0) {
    return wins > 0 ? maxFraction : minFraction;
  }
  const p = wins / slice.length;
  const avgWin = winSum / wins;
  const avgLoss = lossSum / losses;
  const payoffRatio = avgLoss > 0 ? avgWin / avgLoss : 1;
  const kelly = p - (1 - p) / Math.max(1e-6, payoffRatio);
  const scaled = Math.min(0.5, lambda) * Math.max(0, kelly);
  return Math.min(maxFraction, Math.max(minFraction, scaled));
}

function getRulesByKind(rules: readonly AdaptiveGuardrailRule[], kind: AdaptiveGuardrailRule['kind']) {
  return rules.filter((r) => r.kind === kind);
}

/**
 * 전략 게놈을 주어진 유니버스 시계열 위에서 결정론적으로 시뮬레이션한다.
 */
export function simulateStrategy(
  universe: UniverseSeries,
  genome: StrategyGenomeV1,
  options: SimulateOptions,
): SimulationResult {
  const initialCapital = options.initialCapital;
  if (!Number.isFinite(initialCapital) || initialCapital <= 0) {
    throw new Error('초기 자본은 양의 유한 숫자여야 합니다.');
  }
  const parityMode = options.parityMode === true;
  const frictionConfig: FrictionConfig = parityMode
    ? resolveFrictionConfig({
        commissionBps: options.parityFeeBps ?? 1.5,
        halfSpreadBps: options.paritySlippageBps ?? 0,
        etfHalfSpreadBps: options.paritySlippageBps ?? 0,
        impactCoeff: 0,
        applyTickRounding: false,
        applySellTax: false,
        applyPriceLimits: false,
        costMultiplier: 1,
      })
    : resolveFrictionConfig(options.friction);

  const frictionVersion = parityMode
    ? `parity-flat-bps:${options.parityFeeBps ?? 0}:${options.paritySlippageBps ?? 0}`
    : computeFrictionVersion(frictionConfig);

  const caches = buildUniverseCaches(universe);
  const assetMetaMap = new Map(universe.assets.map((a) => [a.code, a]));
  const advCacheMap = new Map<string, Map<number, number[]>>();

  const getAdvSeries = (code: string, period: number): readonly number[] => {
    let byPeriod = advCacheMap.get(code);
    if (!byPeriod) {
      byPeriod = new Map<number, number[]>();
      advCacheMap.set(code, byPeriod);
    }
    let arr = byPeriod.get(period);
    if (!arr) {
      const asset = assetMetaMap.get(code);
      arr = asset ? rollingAdvSeries(asset.bars, period) : [];
      byPeriod.set(period, arr);
    }
    return arr;
  };

  const targetCodes = isPortfolioSignal(genome.signal)
    ? (genome.signal.safeAsset ? [...genome.signal.assets, genome.signal.safeAsset] : [...genome.signal.assets])
    : [...genome.universe.codes];

  for (const code of targetCodes) {
    if (!caches.has(code)) {
      throw new Error(`유니버스에 필요한 종목(${code}) 시계열이 없습니다.`);
    }
  }

  const benchmarkCode = universe.benchmarkCode ?? targetCodes[0];
  const benchmarkCache = caches.get(benchmarkCode);
  const totalBars = universe.dates.length;
  const warmupBars = genomeWarmup(genome);
  if (totalBars <= warmupBars) {
    throw new Error(`판정과 다음 봉 체결에 최소 ${warmupBars + 1}봉이 필요합니다(현재 ${totalBars}봉).`);
  }

  const activeRules: readonly AdaptiveGuardrailRule[] = genome.risk.unconstrained
    ? []
    : genome.risk.rules;

  const positions = new Map<string, PositionBook>();
  for (const code of targetCodes) {
    positions.set(code, { code, qty: 0, avgPrice: 0, entryBar: -1 });
  }

  let cash = initialCapital;
  let peakEquity = initialCapital;
  let prevDayEquity = initialCapital;
  let totalCommission = 0;
  let totalTax = 0;
  let totalSlippage = 0;
  let blockedByPriceLimit = 0;
  let ruinBreached = false;
  let consecutiveLosses = 0;
  let cooldownUntilBar = -1;

  const closedTradeReturns: number[] = [];
  const equityCurve: number[] = [];
  const dailyReturns: number[] = [];
  const exposureSeries: number[] = [];
  const trades: TradeRecord[] = [];
  const guardrailTriggers: GuardrailTriggerEvent[] = [];

  const evalStart = Math.max(warmupBars, options.evalStartIndex ?? warmupBars);

  const computeCurrentEquity = (barIdx: number, useOpen = false): { equity: number; markPrices: Map<string, number> } => {
    const markPrices = new Map<string, number>();
    let invested = 0;
    for (const code of targetCodes) {
      const bar = caches.get(code)!.bars[barIdx];
      const px = useOpen ? bar.open : bar.close;
      markPrices.set(code, px);
      const pos = positions.get(code)!;
      if (pos.qty > 0) invested += pos.qty * px;
    }
    return { equity: cash + invested, markPrices };
  };

  const executeOrder = (params: {
    barIdx: number;
    code: string;
    side: OrderSide;
    qty: number;
    referencePrice: number;
    reason: string;
    markPrices: Map<string, number>;
  }): boolean => {
    const { barIdx, code, side, qty, referencePrice, reason, markPrices } = params;
    if (qty <= 0) return false;
    const asset = assetMetaMap.get(code)!;
    const cache = caches.get(code)!;
    const pos = positions.get(code)!;
    const t = barIdx - 1;

    // B군 ±30% 상하한가 체결 불가 판정
    if (!parityMode && frictionConfig.applyPriceLimits && t >= 0) {
      const prevClose = cache.bars[t].close;
      if (isPriceLimitBlocked(prevClose, referencePrice, side)) {
        blockedByPriceLimit += 1;
        return false;
      }
    }

    const prevCash = cash;
    const prevHoldingQty = pos.qty;

    let fillPrice: number;
    let notional: number;
    let cost: CostBreakdown;

    if (parityMode) {
      const slipBps = options.paritySlippageBps ?? 0;
      const feeBps = options.parityFeeBps ?? 0;
      fillPrice = referencePrice * (1 + (side === 'buy' ? 1 : -1) * (slipBps / 10_000));
      notional = fillPrice * qty;
      const commission = calcCommission(notional, feeBps);
      const slippage = Math.abs(fillPrice - referencePrice) * qty;
      cost = {
        commission,
        tax: 0,
        slippage,
        totalCost: commission + slippage,
        impactBps: 0,
        spreadBps: slipBps,
        frictionVersion,
      };
    } else {
      const dailyVol = t >= 0 ? cache.rollingVol(frictionConfig.volLookback, false)[t] : 0.02;
      const advNotional = t >= 0 ? getAdvSeries(code, frictionConfig.advLookback)[t] : 0;
      const filled = computeFillPriceAndCost({
        side,
        referencePrice,
        qty,
        isEtf: asset.isEtf,
        dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
        advNotional: Number.isFinite(advNotional) ? advNotional : 0,
        config: frictionConfig,
      });
      fillPrice = filled.fillPrice;
      notional = filled.notional;
      cost = filled.cost;
    }

    let realizedPnl: number | undefined;
    if (side === 'buy') {
      const outlay = notional + cost.commission;
      if (outlay > cash + 1e-9) return false;
      cash = Math.max(0, cash - outlay);
      const nextQty = pos.qty + qty;
      pos.avgPrice = pos.qty === 0 ? fillPrice : (pos.qty * pos.avgPrice + notional) / nextQty;
      if (pos.qty === 0) {
        pos.entryBar = barIdx;
        pos.trailStop = undefined;
      }
      pos.qty = nextQty;
    } else {
      if (qty > pos.qty) return false;
      const proceeds = notional - cost.commission - cost.tax;
      if (cash + proceeds < 0) return false;
      const tradeCostBasis = pos.avgPrice * qty;
      realizedPnl = proceeds - tradeCostBasis;
      const tradeRet = tradeCostBasis > 0 ? realizedPnl / tradeCostBasis : 0;
      cash += proceeds;
      pos.qty -= qty;
      if (pos.qty === 0) {
        pos.avgPrice = 0;
        pos.entryBar = -1;
        pos.trailStop = undefined;
        closedTradeReturns.push(tradeRet);
        if (realizedPnl < 0) {
          consecutiveLosses += 1;
        } else {
          consecutiveLosses = 0;
        }
        // loss_streak_cooldown 발동 확인
        for (const rule of getRulesByKind(activeRules, 'loss_streak_cooldown')) {
          const maxStreak = Number(rule.params.maxConsecutiveLosses ?? 3);
          const cdBars = Number(rule.params.cooldownBars ?? 5);
          if (consecutiveLosses >= maxStreak) {
            cooldownUntilBar = Math.max(cooldownUntilBar, barIdx + cdBars);
            consecutiveLosses = 0;
            guardrailTriggers.push({
              bar: barIdx,
              date: universe.dates[barIdx],
              code,
              kind: 'loss_streak_cooldown',
              action: 'block_entry',
              detail: `${maxStreak}연패 도달 → ${cdBars}봉 신규 진입 쿨다운`,
            });
          }
        }
      }
    }

    totalCommission += cost.commission;
    totalTax += cost.tax;
    totalSlippage += cost.slippage;

    const postMarkEquity =
      cash +
      Array.from(positions.values()).reduce(
        (s, p) => s + p.qty * (markPrices.get(p.code) ?? p.avgPrice),
        0,
      );

    assertSpotLedgerInvariants({
      cash,
      prevCash,
      side,
      qty,
      prevHoldingQty,
      fillPrice,
      notional,
      buyCommission: side === 'buy' ? cost.commission : 0,
      positions,
      markPrices,
      equity: postMarkEquity,
    });

    trades.push({
      bar: barIdx,
      date: universe.dates[barIdx],
      signalDate: t >= 0 ? universe.dates[t] : universe.dates[barIdx],
      code,
      side,
      qty,
      referencePrice,
      fillPrice,
      notional,
      cost,
      reason,
      positionAfter: pos.qty,
      ...(realizedPnl !== undefined ? { realizedPnl } : {}),
    });
    return true;
  };

  /**
   * 5종 사이징과 A군 가드레일(drawdown_throttle, max_weight, vol_target, liquidity_cap)을 결합해
   * 매수 수량을 산출한다.
   */
  const computeBuyQty = (params: {
    barIdx: number;
    code: string;
    targetWeight: number;
    referencePrice: number;
    equityNow: number;
    ddScale: number;
  }): number => {
    const { barIdx, code, referencePrice, equityNow, ddScale } = params;
    const t = barIdx - 1;
    const asset = assetMetaMap.get(code)!;
    const cache = caches.get(code)!;
    let weight = Math.min(1, Math.max(0, params.targetWeight));

    // A군 max_weight 가드레일
    for (const rule of getRulesByKind(activeRules, 'max_weight')) {
      const cap = Number(rule.params.maxWeightPct ?? 100) / 100;
      if (weight > cap) {
        weight = cap;
        guardrailTriggers.push({
          bar: barIdx,
          date: universe.dates[barIdx],
          code,
          kind: 'max_weight',
          action: 'scale_down',
          detail: `단일 비중 상한 ${(cap * 100).toFixed(0)}% 적용`,
          scaleFactor: cap,
        });
      }
    }

    // A군 vol_target 가드레일
    for (const rule of getRulesByKind(activeRules, 'vol_target')) {
      const lb = Number(rule.params.volLookback ?? 20);
      const targetVol = Number(rule.params.targetAnnualVolPct ?? 20);
      const maxScale = Number(rule.params.maxScale ?? 1);
      const annVolPct = t >= 0 ? cache.rollingVol(lb, true)[t] * 100 : Number.NaN;
      if (Number.isFinite(annVolPct) && annVolPct > 0) {
        const scale = Math.min(maxScale, targetVol / annVolPct);
        if (scale < 1) {
          weight *= scale;
          guardrailTriggers.push({
            bar: barIdx,
            date: universe.dates[barIdx],
            code,
            kind: 'vol_target',
            action: 'scale_down',
            detail: `변동성 목표 가드레일(연 ${annVolPct.toFixed(1)}% → 배수 ${scale.toFixed(2)})`,
            scaleFactor: scale,
          });
        }
      }
    }

    // 사이징 5종 계산
    let budget = 0;
    const sizing = genome.sizing;
    switch (sizing.kind) {
      case 'all_in': {
        const maxAlloc = (sizing.maxAllocationPct ?? 100) / 100;
        const basePool = parityMode ? cash : Math.min(cash, equityNow * weight * maxAlloc * ddScale);
        budget = parityMode ? cash * Math.min(1, weight * maxAlloc * ddScale) : basePool;
        break;
      }
      case 'fixed_fraction': {
        budget = Math.min(cash, equityNow * sizing.fraction * weight * ddScale);
        break;
      }
      case 'vol_target': {
        const annVolPct = t >= 0 ? cache.rollingVol(sizing.volLookback, true)[t] * 100 : Number.NaN;
        const cap = sizing.maxAllocationPct / 100;
        const alloc =
          Number.isFinite(annVolPct) && annVolPct > 0
            ? Math.min(cap, sizing.targetAnnualVolPct / annVolPct)
            : cap;
        const base = parityMode ? cash : equityNow;
        budget = Math.min(cash, base * alloc * weight * ddScale);
        break;
      }
      case 'atr_risk': {
        const atrVal = t >= 0 ? cache.atr(sizing.atrPeriod)[t] : Number.NaN;
        const maxAlloc = (sizing.maxAllocationPct ?? 100) / 100;
        const maxBudget = Math.min(cash, equityNow * maxAlloc * weight * ddScale);
        if (Number.isFinite(atrVal) && atrVal > 0) {
          const riskAmount = equityNow * (sizing.riskPerTradeBps / 10_000) * ddScale;
          const stopDist = atrVal * sizing.atrStopMultiple;
          const targetUnits = Math.floor(riskAmount / stopDist);
          budget = Math.min(maxBudget, targetUnits * referencePrice);
        } else {
          budget = maxBudget;
        }
        break;
      }
      case 'fractional_kelly': {
        const frac = estimateFractionalKellyFraction(
          closedTradeReturns,
          sizing.lambda,
          sizing.lookbackTrades,
          sizing.minFraction ?? 0.05,
          sizing.maxFraction,
        );
        budget = Math.min(cash, equityNow * frac * weight * ddScale);
        break;
      }
    }

    // A군 liquidity_cap 가드레일
    for (const rule of getRulesByKind(activeRules, 'liquidity_cap')) {
      const lb = Number(rule.params.advLookback ?? 20);
      const maxPart = Number(rule.params.maxParticipationPct ?? 2) / 100;
      const advVal = t >= 0 ? getAdvSeries(code, lb)[t] : Number.NaN;
      if (Number.isFinite(advVal) && advVal > 0) {
        const capNotional = advVal * maxPart;
        if (budget > capNotional) {
          budget = capNotional;
          guardrailTriggers.push({
            bar: barIdx,
            date: universe.dates[barIdx],
            code,
            kind: 'liquidity_cap',
            action: 'scale_down',
            detail: `유동성 상한(ADV ${(maxPart * 100).toFixed(1)}%) 적용`,
          });
        }
      }
    }

    if (budget <= 0) return 0;
    if (parityMode) {
      const slipBps = options.paritySlippageBps ?? 0;
      const feeBps = options.parityFeeBps ?? 0;
      const price = referencePrice * (1 + slipBps / 10_000);
      return parityUnitsAt(budget, price, feeBps);
    }

    const dailyVol = t >= 0 ? cache.rollingVol(frictionConfig.volLookback, false)[t] : 0.02;
    const advNotional = t >= 0 ? getAdvSeries(code, frictionConfig.advLookback)[t] : 0;
    return affordableUnitsBPhysics({
      budget,
      referencePrice,
      isEtf: asset.isEtf,
      dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
      advNotional: Number.isFinite(advNotional) ? advNotional : 0,
      config: frictionConfig,
    });
  };

  for (let i = 0; i < totalBars; i++) {
    const t = i - 1;
    const { equity: openEquity, markPrices: openMarks } = computeCurrentEquity(i, true);
    let tradesToday = 0;

    // 포트폴리오 단위 일간 손실 한도 & 낙폭 스로틀 & 레짐 차단 평가(전일 종가 t 기준)
    let entryBlockedGlobal = false;
    let flattenAll = false;
    let ddScale = 1;

    if (t >= 0 && activeRules.length > 0) {
      const lastCloseEquity = equityCurve[t];
      const prevCloseEquity = t >= 1 ? equityCurve[t - 1] : initialCapital;
      const dailyRetPct = prevCloseEquity > 0 ? ((lastCloseEquity / prevCloseEquity) - 1) * 100 : 0;

      for (const rule of getRulesByKind(activeRules, 'portfolio_daily_loss')) {
        const limit = Number(rule.params.maxDailyLossPct ?? 3);
        if (dailyRetPct <= -limit) {
          entryBlockedGlobal = true;
          if (rule.params.flattenOnTrigger === true) flattenAll = true;
          guardrailTriggers.push({
            bar: i,
            date: universe.dates[i],
            kind: 'portfolio_daily_loss',
            action: rule.params.flattenOnTrigger === true ? 'halt_day' : 'block_entry',
            detail: `일간 손실 ${dailyRetPct.toFixed(2)}% ≤ -${limit}%`,
          });
        }
      }

      const ddPct = peakEquity > 0 ? ((peakEquity - lastCloseEquity) / peakEquity) * 100 : 0;
      for (const rule of getRulesByKind(activeRules, 'drawdown_throttle')) {
        const thresh = Number(rule.params.ddThresholdPct ?? 10);
        const factor = Number(rule.params.scaleFactor ?? 0.5);
        if (ddPct >= thresh) {
          ddScale = Math.min(ddScale, factor);
          guardrailTriggers.push({
            bar: i,
            date: universe.dates[i],
            kind: 'drawdown_throttle',
            action: 'scale_down',
            detail: `낙폭 ${ddPct.toFixed(1)}% ≥ ${thresh}% → 비중 배수 ${factor}`,
            scaleFactor: factor,
          });
        }
      }

      for (const rule of getRulesByKind(activeRules, 'regime_block')) {
        if (!benchmarkCache) continue;
        const maPeriod = Number(rule.params.trendMaPeriod ?? 100);
        const volLb = Number(rule.params.volLookback ?? 20);
        const maxVol = Number(rule.params.maxAnnualVolPct ?? 30);
        const bClose = benchmarkCache.closes[t];
        const bMa = benchmarkCache.sma(maPeriod)[t];
        const bVolPct = benchmarkCache.rollingVol(volLb, true)[t] * 100;
        if (
          (Number.isFinite(bMa) && bClose <= bMa) ||
          (Number.isFinite(bVolPct) && bVolPct > maxVol)
        ) {
          entryBlockedGlobal = true;
          guardrailTriggers.push({
            bar: i,
            date: universe.dates[i],
            kind: 'regime_block',
            action: 'block_entry',
            detail: `레짐 차단(지수 추세 이탈 또는 변동성 ${Number.isFinite(bVolPct) ? bVolPct.toFixed(1) : 'N/A'}%)`,
          });
        }
      }
    }

    if (i < cooldownUntilBar) {
      entryBlockedGlobal = true;
    }

    // 전체 청산(portfolio_daily_loss flattenOnTrigger) 처리
    if (flattenAll) {
      for (const code of targetCodes) {
        const pos = positions.get(code)!;
        if (pos.qty > 0) {
          const refPx = options.parityExecution === 'close' ? caches.get(code)!.bars[i].close : caches.get(code)!.bars[i].open;
          if (executeOrder({ barIdx: i, code, side: 'sell', qty: pos.qty, referencePrice: refPx, reason: '일간 손실 한도 긴급 청산', markPrices: openMarks })) {
            tradesToday += 1;
          }
        }
      }
    }

    if (isPortfolioSignal(genome.signal)) {
      const rule = genome.signal;
      const rebalDays = genome.execution.rebalanceDays ?? rule.rebalanceDays;
      // 1) 개별 보유 포지션 가드레일 손절/시간청산 먼저 점검
      if (t >= 0 && activeRules.length > 0) {
        for (const code of targetCodes) {
          const pos = positions.get(code)!;
          if (pos.qty <= 0) continue;
          const stopReason = checkPositionExitGuardrails({
            barIdx: i,
            t,
            pos,
            cache: caches.get(code)!,
            activeRules,
            date: universe.dates[i],
            guardrailTriggers,
          });
          if (stopReason) {
            const refPx = caches.get(code)!.bars[i].open;
            if (executeOrder({ barIdx: i, code, side: 'sell', qty: pos.qty, referencePrice: refPx, reason: stopReason, markPrices: openMarks })) {
              tradesToday += 1;
            }
          }
        }
      }

      // 2) 정기 리밸런싱 실행
      if (i >= warmupBars && (i - warmupBars) % rebalDays === 0 && !flattenAll) {
        const { weights, reason } = evaluatePortfolioSignalAt(caches, t, rule);
        const { equity: curEq, markPrices: curMarks } = computeCurrentEquity(i, true);

        const targetQtys = new Map<string, number>();
        for (const code of targetCodes) {
          let w = (weights[code] ?? 0) * ddScale;
          if (entryBlockedGlobal && code !== rule.safeAsset) {
            w = 0;
          }
          for (const mw of getRulesByKind(activeRules, 'max_weight')) {
            const cap = Number(mw.params.maxWeightPct ?? 100) / 100;
            if (w > cap) w = cap;
          }
          const refPx = caches.get(code)!.bars[i].open;
          const budget = curEq * w;
          const asset = assetMetaMap.get(code)!;
          const dailyVol = caches.get(code)!.rollingVol(frictionConfig.volLookback, false)[t];
          const advNotional = getAdvSeries(code, frictionConfig.advLookback)[t];
          const targetQty = parityMode
            ? parityUnitsAt(budget, refPx * (1 + (options.paritySlippageBps ?? 0) / 10_000), options.parityFeeBps ?? 0)
            : affordableUnitsBPhysics({
                budget,
                referencePrice: refPx,
                isEtf: asset.isEtf,
                dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
                advNotional: Number.isFinite(advNotional) ? advNotional : 0,
                config: frictionConfig,
              });
          targetQtys.set(code, targetQty);
        }

        // 매도 먼저 실행 후 매수 실행(현물 현금 확보)
        for (const side of ['sell', 'buy'] as const) {
          for (const code of targetCodes) {
            const pos = positions.get(code)!;
            const targetQty = targetQtys.get(code) ?? 0;
            const diff = targetQty - pos.qty;
            const refPx = caches.get(code)!.bars[i].open;
            if (side === 'sell' && diff < 0) {
              if (executeOrder({ barIdx: i, code, side: 'sell', qty: -diff, referencePrice: refPx, reason, markPrices: curMarks })) {
                tradesToday += 1;
              }
            } else if (side === 'buy' && diff > 0) {
              if (checkEntryBarGuardrails({ barIdx: i, code, cache: caches.get(code)!, activeRules, positions, tradesToday, date: universe.dates[i], guardrailTriggers })) {
                continue;
              }
              const asset = assetMetaMap.get(code)!;
              const dailyVol = caches.get(code)!.rollingVol(frictionConfig.volLookback, false)[t];
              const advNotional = getAdvSeries(code, frictionConfig.advLookback)[t];
              const maxAff = parityMode
                ? parityUnitsAt(cash, refPx * (1 + (options.paritySlippageBps ?? 0) / 10_000), options.parityFeeBps ?? 0)
                : affordableUnitsBPhysics({
                    budget: cash,
                    referencePrice: refPx,
                    isEtf: asset.isEtf,
                    dailyVol: Number.isFinite(dailyVol) ? dailyVol : 0.02,
                    advNotional: Number.isFinite(advNotional) ? advNotional : 0,
                    config: frictionConfig,
                  });
              const buyQty = Math.min(diff, maxAff);
              if (buyQty > 0 && executeOrder({ barIdx: i, code, side: 'buy', qty: buyQty, referencePrice: refPx, reason, markPrices: curMarks })) {
                tradesToday += 1;
              }
            }
          }
        }
      }
    } else {
      // 단일/P1/앙상블 신호 처리(복수 종목 유니버스 실행 시 동일 비중 분배 지원)
      const perAssetSlotWeight = 1 / Math.max(1, targetCodes.length);

      for (const code of targetCodes) {
        const cache = caches.get(code)!;
        const pos = positions.get(code)!;
        const holding = pos.qty > 0 ? { barsHeld: i - pos.entryBar, entryPrice: pos.avgPrice } : undefined;
        const refExecutionPrice =
          options.parityExecution === 'close' ? cache.bars[i].close : cache.bars[i].open;

        // 1) 보유 중 포지션 가드레일(샹들리에·비율손절·ATR손절·시간청산) 우선 점검
        if (pos.qty > 0 && t >= 0 && activeRules.length > 0 && i >= warmupBars) {
          const stopReason = checkPositionExitGuardrails({
            barIdx: i,
            t,
            pos,
            cache,
            activeRules,
            date: universe.dates[i],
            guardrailTriggers,
          });
          if (stopReason) {
            if (executeOrder({ barIdx: i, code, side: 'sell', qty: pos.qty, referencePrice: refExecutionPrice, reason: stopReason, markPrices: openMarks })) {
              tradesToday += 1;
            }
            continue;
          }
        }

        // 2) 윌리엄스 변동성 돌파 당일 목표가 진입 확인
        if (genome.signal.kind === 'volatility_breakout' && pos.qty === 0 && i >= warmupBars && !entryBlockedGlobal) {
          const breakoutPx = evaluateBreakoutEntry(cache, i, genome.signal);
          if (breakoutPx !== undefined) {
            if (!checkEntryBarGuardrails({ barIdx: i, code, cache, activeRules, positions, tradesToday, date: universe.dates[i], guardrailTriggers })) {
              const qty = computeBuyQty({
                barIdx: i,
                code,
                targetWeight: perAssetSlotWeight,
                referencePrice: breakoutPx,
                equityNow: openEquity,
                ddScale,
              });
              if (qty > 0 && executeOrder({ barIdx: i, code, side: 'buy', qty, referencePrice: breakoutPx, reason: '전일 변동폭 기준 당일 목표가 상향 돌파', markPrices: openMarks })) {
                tradesToday += 1;
              }
            }
            continue;
          }
        }

        // 3) 전일 종가(t = i - 1) 기반 신호 평가 → 당일 시가 체결
        if (t < 0 || i < warmupBars) continue;
        const decision = evaluateSingleSignalAt(cache, t, genome.signal, holding, benchmarkCache);
        if (decision.kind === 'abstain') continue;

        if ((decision.sideHint === 'sell' || decision.targetWeight <= 0) && pos.qty > 0) {
          if (executeOrder({ barIdx: i, code, side: 'sell', qty: pos.qty, referencePrice: refExecutionPrice, reason: decision.reason, markPrices: openMarks })) {
            tradesToday += 1;
          }
        } else if (decision.targetWeight > 0 && pos.qty === 0 && !entryBlockedGlobal && !flattenAll) {
          if (checkEntryBarGuardrails({ barIdx: i, code, cache, activeRules, positions, tradesToday, date: universe.dates[i], guardrailTriggers })) {
            continue;
          }
          const desiredWeight = Math.min(1, decision.targetWeight * perAssetSlotWeight);
          const qty = computeBuyQty({
            barIdx: i,
            code,
            targetWeight: desiredWeight,
            referencePrice: refExecutionPrice,
            equityNow: openEquity,
            ddScale,
          });
          if (qty > 0 && executeOrder({ barIdx: i, code, side: 'buy', qty, referencePrice: refExecutionPrice, reason: decision.reason, markPrices: openMarks })) {
            tradesToday += 1;
          }
        }
      }
    }

    // 종가 기준 일일 평가 및 현물 장부 불변식 최종 검증
    const { equity: closeEquity, markPrices: closeMarks } = computeCurrentEquity(i, false);
    assertSpotLedgerInvariants({
      cash,
      positions,
      markPrices: closeMarks,
      equity: closeEquity,
    });

    equityCurve.push(closeEquity);
    if (closeEquity > peakEquity) peakEquity = closeEquity;
    if (closeEquity < initialCapital * 0.3) ruinBreached = true;

    if (i >= evalStart) {
      const prevEq = i > 0 ? equityCurve[i - 1] : prevDayEquity;
      const dayRet = prevEq > 0 ? closeEquity / prevEq - 1 : 0;
      dailyReturns.push(dayRet);
      const investedValue = Math.max(0, closeEquity - cash);
      exposureSeries.push(closeEquity > 0 ? Math.min(1, investedValue / closeEquity) : 0);
    }
    prevDayEquity = closeEquity;
  }

  const finalEquity = equityCurve[equityCurve.length - 1] ?? initialCapital;
  const totalCost = totalCommission + totalTax + totalSlippage;

  return {
    genomeId: genome.id,
    datasetKind: universe.datasetKind,
    frictionVersion,
    initialCapital,
    finalEquity,
    warmupBars,
    dates: [...universe.dates],
    equityCurve,
    dailyReturns,
    exposureSeries,
    trades,
    guardrailTriggers,
    blockedByPriceLimit,
    totalCommission,
    totalTax,
    totalSlippage,
    totalCost,
    ruinBreached,
    invariantsVerified: true,
    parityMode,
  };
}

/**
 * 보유 포지션에 대한 청산형 A군 가드레일(trailing_chandelier, stop_pct, stop_atr, time_stop)을 검사한다.
 */
function checkPositionExitGuardrails(params: {
  barIdx: number;
  t: number;
  pos: PositionBook;
  cache: AssetIndicatorCache;
  activeRules: readonly AdaptiveGuardrailRule[];
  date: string;
  guardrailTriggers: GuardrailTriggerEvent[];
}): string | null {
  const { barIdx, t, pos, cache, activeRules, date, guardrailTriggers } = params;
  const close = cache.closes[t];
  const barsHeld = barIdx - pos.entryBar;

  // 1) 샹들리에 추적 손절(shared/strategy-rules.ts 단조성 규격 일치)
  for (const rule of getRulesByKind(activeRules, 'trailing_chandelier')) {
    const atrPeriod = Number(rule.params.atrPeriod ?? 14);
    const atrMult = Number(rule.params.atrMultiplier ?? 3);
    const atrVal = cache.atr(atrPeriod)[t];
    if (Number.isFinite(atrVal) && pos.entryBar >= 0) {
      let maxHigh = Number.NEGATIVE_INFINITY;
      for (let k = Math.max(0, pos.entryBar); k <= t; k++) {
        if (cache.bars[k].high > maxHigh) maxHigh = cache.bars[k].high;
      }
      const nextStop = Math.max(pos.trailStop ?? Number.NEGATIVE_INFINITY, maxHigh - atrMult * atrVal);
      pos.trailStop = nextStop;
      if (close <= nextStop) {
        guardrailTriggers.push({
          bar: barIdx,
          date,
          code: pos.code,
          kind: 'trailing_chandelier',
          action: 'exit',
          detail: `샹들리에 추적 손절선(${nextStop.toFixed(1)}) 도달`,
        });
        return '샹들리에 추적 손절선 도달';
      }
    }
  }

  // 2) 비율 손절(stop_pct)
  for (const rule of getRulesByKind(activeRules, 'stop_pct')) {
    const pct = Number(rule.params.pct ?? 5);
    if (pos.avgPrice > 0 && close <= pos.avgPrice * (1 - pct / 100)) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code: pos.code,
        kind: 'stop_pct',
        action: 'exit',
        detail: `비율 손절(-${pct}%) 도달`,
      });
      return `비율 손절(-${pct}%) 도달`;
    }
  }

  // 3) ATR 손절(stop_atr)
  for (const rule of getRulesByKind(activeRules, 'stop_atr')) {
    const atrPeriod = Number(rule.params.atrPeriod ?? 14);
    const atrMult = Number(rule.params.atrMult ?? 2);
    const atrVal = cache.atr(atrPeriod)[t];
    if (Number.isFinite(atrVal) && pos.avgPrice > 0 && close <= pos.avgPrice - atrMult * atrVal) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code: pos.code,
        kind: 'stop_atr',
        action: 'exit',
        detail: `ATR 손절(${atrMult}×ATR) 도달`,
      });
      return `ATR 손절(${atrMult}×ATR) 도달`;
    }
  }

  // 4) 시간 청산(time_stop)
  for (const rule of getRulesByKind(activeRules, 'time_stop')) {
    const maxBars = Number(rule.params.maxBars ?? 20);
    if (barsHeld >= maxBars) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code: pos.code,
        kind: 'time_stop',
        action: 'exit',
        detail: `최대 보유 기간(${maxBars}봉) 만료`,
      });
      return `최대 보유 기간(${maxBars}봉) 만료`;
    }
  }

  return null;
}

/**
 * 신규 매수 직전 진입 차단형 A군 가드레일(max_concurrent, gap_block, limit_proximity_block, max_trades_per_day)을 검사한다.
 */
function checkEntryBarGuardrails(params: {
  barIdx: number;
  code: string;
  cache: AssetIndicatorCache;
  activeRules: readonly AdaptiveGuardrailRule[];
  positions: ReadonlyMap<string, PositionBook>;
  tradesToday: number;
  date: string;
  guardrailTriggers: GuardrailTriggerEvent[];
}): boolean {
  const { barIdx, code, cache, activeRules, positions, tradesToday, date, guardrailTriggers } = params;
  if (activeRules.length === 0) return false;

  // max_concurrent
  let openCount = 0;
  for (const p of positions.values()) {
    if (p.qty > 0) openCount += 1;
  }
  const alreadyHeld = (positions.get(code)?.qty ?? 0) > 0;
  if (!alreadyHeld) {
    for (const rule of getRulesByKind(activeRules, 'max_concurrent')) {
      const maxPos = Number(rule.params.maxPositions ?? 5);
      if (openCount >= maxPos) {
        guardrailTriggers.push({
          bar: barIdx,
          date,
          code,
          kind: 'max_concurrent',
          action: 'block_entry',
          detail: `동시 보유 종목 상한(${maxPos}) 도달`,
        });
        return true;
      }
    }
  }

  // max_trades_per_day
  for (const rule of getRulesByKind(activeRules, 'max_trades_per_day')) {
    const maxTrades = Number(rule.params.maxTrades ?? 4);
    if (tradesToday >= maxTrades) {
      guardrailTriggers.push({
        bar: barIdx,
        date,
        code,
        kind: 'max_trades_per_day',
        action: 'block_entry',
        detail: `일일 최대 거래 횟수(${maxTrades}) 도달`,
      });
      return true;
    }
  }

  // gap_block & limit_proximity_block
  if (barIdx > 0) {
    const prevClose = cache.bars[barIdx - 1].close;
    const open = cache.bars[barIdx].open;
    if (prevClose > 0) {
      const gapPct = ((open / prevClose) - 1) * 100;
      for (const rule of getRulesByKind(activeRules, 'gap_block')) {
        const maxGap = Number(rule.params.maxGapPct ?? 5);
        if (Math.abs(gapPct) > maxGap) {
          guardrailTriggers.push({
            bar: barIdx,
            date,
            code,
            kind: 'gap_block',
            action: 'block_entry',
            detail: `시가 갭 ${gapPct.toFixed(2)}% > 허용 ${maxGap}%`,
          });
          return true;
        }
      }
      for (const rule of getRulesByKind(activeRules, 'limit_proximity_block')) {
        const bufferPct = Number(rule.params.bufferPct ?? 5);
        if (gapPct >= 30 - bufferPct) {
          guardrailTriggers.push({
            bar: barIdx,
            date,
            code,
            kind: 'limit_proximity_block',
            action: 'block_entry',
            detail: `상한가 근접(시가 +${gapPct.toFixed(2)}%, 완충 ${bufferPct}%)`,
          });
          return true;
        }
      }
    }
  }

  return false;
}
