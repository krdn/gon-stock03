import { createHash } from 'node:crypto';
import { atr, averageVolume, rollingHighest, rollingLowest } from '../../shared/indicators.ts';
import { addDays, type MasterInstrument, type StoredBar } from '../../shared/market-data.ts';
import type { ConnectionState } from '../../shared/model.ts';
import { matchCandidateCodesInText, type MorningItem, type MorningReport } from '../../shared/morning.ts';
import {
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  MAX_AUTOPILOT_WS_SUBSCRIPTIONS,
  type PaperAutopilotCandidate,
  type PaperAutopilotPolicy,
  type PaperAutopilotSignalBook,
  type PaperAutopilotStudioEvidence,
  type VoteValue,
} from '../../shared/paper-autopilot.ts';
import { portfolioCodes, portfolioWarmup, targetWeights } from '../../shared/portfolio-rules.ts';
import { toLegacyProjection } from '../../shared/quant/genome.ts';
import type { PromotionStage, StrategyGenomeV1 } from '../../shared/quant/types.ts';
import {
  STRATEGY_CATALOG,
  assertRealtimeRule,
  evaluateClose,
  warmup,
  type Holding,
  type RuleBar,
  type StrategyRule,
} from '../../shared/strategy-rules.ts';
import type { KisClient } from '../kis.ts';
import type { Store } from '../store.ts';

/** 위험 공시 제목 즉시 거부(veto) 정규식. */
const RISK_DISCLOSURE_PATTERN = /거래정지|상장폐지|감사의견거절|회생절차/;

/** 전략 스튜디오에서 읽기 전용으로 전달받는 승격 후보 요약 DTO. */
export interface PromotedStudioCandidateInput {
  candidateId: string;
  genomeId: string;
  stage: PromotionStage;
  eligible: boolean;
  artifactHash: string;
  datasetSha: string | null;
  genome: StrategyGenomeV1;
}

export interface BuildSignalBookOptions {
  store: Store;
  kis: KisClient;
  account: string;
  day: string;
  nowMs: number;
  openTime: string;
  policy: PaperAutopilotPolicy;
  connection: ConnectionState;
  promotedStudioCandidates?: readonly PromotedStudioCandidateInput[];
  extraDisclosures?: readonly MorningItem[];
  extraIndicators?: MorningReport['indicators'];
}

function canonicalHash(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (typeof v === 'number') return Object.is(v, -0) ? 0 : v;
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(normalize);
    const rec = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec).sort()) {
      if (rec[key] !== undefined) out[key] = normalize(rec[key]);
    }
    return out;
  };
  return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex');
}

function normalizeVote(sum: number): VoteValue {
  if (sum > 0) return 1;
  if (sum < 0) return -1;
  return 0;
}

function signalToVote(signal: 'buy' | 'sell' | 'hold'): VoteValue {
  if (signal === 'buy') return 1;
  if (signal === 'sell') return -1;
  return 0;
}

function evaluateSafeRule(
  bars: readonly RuleBar[],
  rule: StrategyRule,
  holding?: Holding,
): { vote: VoteValue; reason: string } {
  assertRealtimeRule(rule);
  if (bars.length < warmup(rule)) {
    return { vote: 0, reason: '준비 봉 부족' };
  }
  try {
    const res = evaluateClose(bars, rule, holding);
    // 미보유(flat) 후보 평가 시 평균회귀 규칙(bollinger_percent_b, disparity_reversion)의 목표가 복원 'sell'은
    // 보유 포지션 익절 청산 조건이므로 상승 추세·돌파 진입을 역방향 표로 상쇄하지 않는다.
    if (
      !holding &&
      res.signal === 'sell' &&
      (rule.kind === 'bollinger_percent_b' || rule.kind === 'disparity_reversion')
    ) {
      return { vote: 0, reason: '미보유 상태 평균회귀 익절 신호 중립 처리' };
    }
    return { vote: signalToVote(res.signal), reason: res.reason };
  } catch {
    return { vote: 0, reason: '봉 필드 부족' };
  }
}

/**
 * 종목별 직전 거래일 확정 일봉(`bar.date < dayCompact`)을 수집한다.
 * 장 시작(09:00) 이후 중도 가동 시에도 당일 미확정 봉을 배제하고 직전 거래일 확정 일봉만 결정론적으로 사용한다.
 */
export function loadConfirmedPriorBars(store: Store, dayCompact: string): Map<string, StoredBar[]> {
  const result = new Map<string, StoredBar[]>();
  const farFutureCutoff = '9999-12-31T23:59:59.999Z';
  const morningBars = store.morningRecentBars(addDays(dayCompact, -380), dayCompact, farFutureCutoff);
  for (const [code, bars] of morningBars) {
    if (!/^\d{6}$/.test(code)) continue;
    const filtered = bars
      .filter((b) => b.date < dayCompact && b.close > 0 && b.high >= b.low && b.low > 0 && b.volume >= 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (filtered.length > 0) result.set(code, filtered);
  }

  const runs = store
    .dailyRuns()
    .filter(
      (r) =>
        /^\d{6}$/.test(r.code) &&
        r.adjustment === 'raw' &&
        r.quality.state === 'passed' &&
        r.coverageComplete &&
        r.status.complete,
    )
    .sort((a, b) => b.to.localeCompare(a.to) || b.startedAt.localeCompare(a.startedAt));

  for (const run of runs) {
    const existing = result.get(run.code);
    const bars = store
      .dailyBars(run.id)
      .filter((b) => b.date < dayCompact && b.close > 0 && b.high >= b.low && b.low > 0 && b.volume >= 0)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (bars.length > (existing?.length ?? 0)) {
      result.set(run.code, bars);
    }
  }
  return result;
}

/**
 * 4대 직교 전략 계열별 다수결(`±1`) 및 Morning 20일 돌파 투표를 계산한다.
 * `volatility_breakout` 및 `volatilityParity`는 `assertRealtimeRule` 기준에 따라 원천 제외한다.
 */
export function evaluateDecorrelatedFamilies(
  bars: readonly StoredBar[],
  holding?: Holding,
): {
  trend: VoteValue;
  squeeze: VoteValue;
  meanReversion: VoteValue;
  breakout: VoteValue;
  reasons: string[];
  prev20High: number;
  relativeVolume: number;
} {
  const reasons: string[] = [];

  // 1) 추세 계열: ma_crossover, macd_momentum, adx_dmi_trend
  const trendRules: StrategyRule[] = [
    STRATEGY_CATALOG.ma_crossover.presets.basic,
    STRATEGY_CATALOG.macd_momentum.presets.basic,
    STRATEGY_CATALOG.adx_dmi_trend.presets.basic,
  ];
  let trendSum = 0;
  for (const rule of trendRules) {
    const r = evaluateSafeRule(bars, rule, holding);
    trendSum += r.vote;
    if (r.vote !== 0) reasons.push(`[추세:${rule.kind}] ${r.reason}`);
  }
  const trend = normalizeVote(trendSum);

  // 2) 변동성 수축 계열: bollinger_squeeze, ttm_squeeze, bollinger_percent_b
  const squeezeRules: StrategyRule[] = [
    STRATEGY_CATALOG.bollinger_squeeze.presets.basic,
    STRATEGY_CATALOG.ttm_squeeze.presets.basic,
    STRATEGY_CATALOG.bollinger_percent_b.presets.basic,
  ];
  let squeezeSum = 0;
  for (const rule of squeezeRules) {
    const r = evaluateSafeRule(bars, rule, holding);
    squeezeSum += r.vote;
    if (r.vote !== 0) reasons.push(`[수축:${rule.kind}] ${r.reason}`);
  }
  const squeeze = normalizeVote(squeezeSum);

  // 3) 눌림목·평균회귀 계열: rsi2_pullback, low_volume_pullback, disparity_reversion
  const rsiRule: StrategyRule =
    bars.length >= 200
      ? STRATEGY_CATALOG.rsi2_pullback.presets.basic
      : STRATEGY_CATALOG.rsi2_pullback.presets.aggressive;
  const mrRules: StrategyRule[] = [
    rsiRule,
    STRATEGY_CATALOG.low_volume_pullback.presets.basic,
    STRATEGY_CATALOG.disparity_reversion.presets.basic,
  ];
  let mrSum = 0;
  for (const rule of mrRules) {
    const r = evaluateSafeRule(bars, rule, holding);
    mrSum += r.vote;
    if (r.vote !== 0) reasons.push(`[회귀:${rule.kind}] ${r.reason}`);
  }
  const meanReversion = normalizeVote(mrSum);

  // 4) 채널 돌파 계열: donchian_breakout + morning 20일 신고가·거래량 돌파
  let breakoutSum = 0;
  const donchianRes = evaluateSafeRule(bars, STRATEGY_CATALOG.donchian_breakout.presets.basic, holding);
  breakoutSum += donchianRes.vote;
  if (donchianRes.vote !== 0) reasons.push(`[돌파:donchian_breakout] ${donchianRes.reason}`);

  let prev20High = bars.at(-1)?.close ?? 0;
  let relativeVolume = 1;
  if (bars.length >= 21) {
    const last = bars.at(-1)!;
    const prev20 = bars.slice(-21, -1);
    const high20 = rollingHighest(
      prev20.map((b) => b.high),
      20,
    );
    const low5 = rollingLowest(
      prev20.slice(-5).map((b) => b.low),
      5,
    );
    const avgVol20 = averageVolume(
      prev20.map((b) => b.volume),
      20,
    );
    prev20High = Number.isFinite(high20) ? Math.max(high20, last.close) : last.close;
    relativeVolume = Number.isFinite(avgVol20) && avgVol20 > 0 ? last.volume / avgVol20 : 0;
    if (last.close >= high20 && avgVol20 > 0 && last.volume > avgVol20) {
      breakoutSum += 1;
      reasons.push('[돌파:morning_20d] 20일 신고가 및 평균 거래량 상회');
    } else if (Number.isFinite(low5) && last.close <= low5) {
      breakoutSum -= 1;
      reasons.push('[돌파:morning_20d] 직전 5일 저가 하향 이탈');
    }
  }
  const breakout = normalizeVote(breakoutSum);

  return { trend, squeeze, meanReversion, breakout, reasons, prev20High, relativeVolume };
}

/**
 * 전략 스튜디오 승격 후보(`candidate` / `paper_probation`, `toLegacyProjection(genome).compatible === true`)의
 * 고정 규칙 투표를 종목별로 최대 `±1`표로 정규화한다.
 */
function evaluateStudioBridgeForSymbol(
  code: string,
  barsByCode: ReadonlyMap<string, StoredBar[]>,
  holding: Holding | undefined,
  promoted: readonly PromotedStudioCandidateInput[],
): { vote: VoteValue; evidence: PaperAutopilotStudioEvidence | null; reason: string | null } {
  const symbolBars = barsByCode.get(code);
  if (!symbolBars || symbolBars.length === 0 || promoted.length === 0) {
    return { vote: 0, evidence: null, reason: null };
  }

  let voteSum = 0;
  let chosenEvidence: PaperAutopilotStudioEvidence | null = null;
  let chosenReason: string | null = null;

  for (const item of promoted) {
    if (!item.eligible) continue;
    if (item.stage !== 'candidate' && item.stage !== 'paper_probation') continue;
    const projection = toLegacyProjection(item.genome);
    if (!projection.compatible) continue;

    if (projection.kind === 'single') {
      if (projection.code !== code) continue;
      if (projection.rule.kind === 'volatility_breakout' || projection.overlay?.volatilityParity) {
        continue;
      }
      const rule = projection.rule as StrategyRule;
      try {
        assertRealtimeRule(rule, projection.overlay);
      } catch {
        continue;
      }
      const minBars = warmup(rule, projection.overlay);
      if (symbolBars.length < minBars) continue;
      try {
        const decision = evaluateClose(symbolBars, rule, holding, projection.overlay);
        const v = signalToVote(decision.signal);
        voteSum += v;
        if (chosenEvidence === null || v !== 0) {
          chosenEvidence = {
            candidateId: item.candidateId,
            genomeId: item.genomeId,
            stage: item.stage,
            artifactHash: item.artifactHash,
            datasetSha: item.datasetSha,
          };
          if (v !== 0) chosenReason = `[스튜디오:${rule.kind}] ${decision.reason}`;
        }
      } catch {
        continue;
      }
    } else if (projection.kind === 'portfolio') {
      const rule = projection.rule;
      const allCodes = portfolioCodes(rule);
      if (!allCodes.includes(code)) continue;
      const minBars = portfolioWarmup(rule);
      const legs = allCodes.map((c) => ({ code: c, bars: barsByCode.get(c) ?? [] }));
      if (legs.some((leg) => leg.bars.length < minBars)) continue;
      const minLen = Math.min(...legs.map((l) => l.bars.length));
      const alignedLegs = legs.map((l) => ({ code: l.code, bars: l.bars.slice(-minLen) }));
      try {
        const res = targetWeights(alignedLegs, minLen - 1, rule);
        const weight = res.weights[code] ?? 0;
        const v: VoteValue = weight > 0 ? 1 : -1;
        voteSum += v;
        chosenEvidence = {
          candidateId: item.candidateId,
          genomeId: item.genomeId,
          stage: item.stage,
          artifactHash: item.artifactHash,
          datasetSha: item.datasetSha,
        };
        chosenReason = `[스튜디오:${rule.kind}] ${res.reason}`;
      } catch {
        continue;
      }
    }
  }

  return {
    vote: normalizeVote(voteSum),
    evidence: chosenEvidence,
    reason: chosenReason,
  };
}

/**
 * 당일 결정론적 `SignalBook`을 생성한다(09:00 이전 장전 및 09:00 이후 중도 가동 모두 지원).
 */
export async function buildAutopilotSignalBook(
  options: BuildSignalBookOptions,
): Promise<PaperAutopilotSignalBook> {
  const { store, kis, account, day, nowMs, openTime, policy, connection } = options;
  const dayCompact = day.replaceAll('-', '');
  const openMs = Date.parse(`${day}T${openTime}:00+09:00`);
  const midSession = Number.isFinite(openMs) ? nowMs >= openMs : false;

  const state = store.read();
  const master = store.masterData();
  const masterMap = new Map<string, MasterInstrument>(master.instruments.map((i) => [i.code, i]));
  const seedMap = new Map(state.instruments.map((i) => [i.code, i]));
  const morningReport = store.morning(account, day);
  const barsByCode = loadConfirmedPriorBars(store, dayCompact);

  const holdings = (connection.balance?.positions ?? []).filter((p) => p.qty > 0 && /^\d{6}$/.test(p.code));
  const heldByCode = new Map(holdings.map((h) => [h.code, h]));

  const promoted = policy.useStudioCandidates ? (options.promotedStudioCandidates ?? []) : [];
  const studioCodes = new Set<string>();
  for (const item of promoted) {
    if (!item.eligible || (item.stage !== 'candidate' && item.stage !== 'paper_probation')) continue;
    const proj = toLegacyProjection(item.genome);
    if (!proj.compatible) continue;
    if (proj.kind === 'single' && /^\d{6}$/.test(proj.code)) {
      if (proj.rule.kind !== 'volatility_breakout' && !proj.overlay?.volatilityParity) {
        studioCodes.add(proj.code);
      }
    } else if (proj.kind === 'portfolio') {
      for (const c of portfolioCodes(proj.rule)) {
        if (/^\d{6}$/.test(c)) studioCodes.add(c);
      }
    }
  }

  // 유동성 상위 확정 일봉 보유 종목(평균 거래대금 순)
  const liquidityRankedCodes = [...barsByCode.entries()]
    .map(([code, bars]) => {
      const recent = bars.slice(-20);
      const avgTurnover =
        recent.length > 0
          ? recent.reduce((sum, b) => sum + b.close * b.volume, 0) / recent.length
          : 0;
      return { code, avgTurnover };
    })
    .filter((item) => item.avgTurnover > 0)
    .sort((a, b) => b.avgTurnover - a.avgTurnover || a.code.localeCompare(b.code))
    .slice(0, 30)
    .map((item) => item.code);

  const sourceTags = new Map<string, Set<PaperAutopilotCandidate['sources'][number]>>();
  const addSource = (code: string, src: PaperAutopilotCandidate['sources'][number]) => {
    if (!/^\d{6}$/.test(code)) return;
    const set = sourceTags.get(code) ?? new Set();
    set.add(src);
    sourceTags.set(code, set);
  };

  for (const h of holdings) addSource(h.code, 'holding');
  for (const c of morningReport?.candidates ?? []) addSource(c.code, 'morning');
  for (const w of morningReport?.watch ?? []) addSource(w.code, 'morning');
  for (const code of studioCodes) addSource(code, 'studio');
  for (const code of state.watchlist) addSource(code, 'watchlist');
  for (const code of liquidityRankedCodes) addSource(code, 'liquidity');

  const allDisclosures: MorningItem[] = [
    ...(morningReport?.news ?? []),
    ...(options.extraDisclosures ?? []),
  ];
  const indicators = options.extraIndicators ?? morningReport?.indicators ?? [];
  const sp500Weak = indicators.some(
    (i) => i.id === 'SP500' && i.latest !== null && i.previous !== null && i.latest < i.previous,
  );
  const krwWeak = indicators.some(
    (i) => i.id === 'DEXKOUS' && i.latest !== null && i.previous !== null && i.latest > i.previous,
  );
  const cautiousMacro = sp500Weak && krwWeak;
  const warnings: string[] = [];
  if (midSession) {
    warnings.push('장 시작 이후 중도 가동되어 직전 거래일 확정 일봉 기준으로 당일 SignalBook을 고정했습니다.');
  }
  if (cautiousMacro) {
    warnings.push('거시 주의 레짐(SP500 하락 + 원/달러 상승) 감지로 신규 배분 한도를 50%로 축소했습니다.');
  }

  // ETF 구성종목 비중 확인(노출도 합산 및 미확인 ETF 매수 거부용)
  const etfBaskets = new Map<string, Map<string, number>>();
  const unverifiedEtfs = new Set<string>();
  const resolveKind = (code: string): 'stock' | 'etf' => {
    const m = masterMap.get(code);
    if (m) return m.kind;
    const s = seedMap.get(code);
    if (s?.market === 'ETF') return 'etf';
    return 'stock';
  };
  const resolveName = (code: string): string =>
    masterMap.get(code)?.name ??
    heldByCode.get(code)?.name ??
    seedMap.get(code)?.name ??
    morningReport?.candidates.find((c) => c.code === code)?.name ??
    code;
  const resolveSector = (code: string): string | undefined =>
    masterMap.get(code)?.sector ?? seedMap.get(code)?.sector;

  for (const code of sourceTags.keys()) {
    if (resolveKind(code) !== 'etf') continue;
    try {
      const weights = await kis.etfWeights(code);
      etfBaskets.set(code, weights);
    } catch {
      unverifiedEtfs.add(code);
    }
  }

  // 기존 보유 포지션 기반 기초자산·업종 노출도 합산
  const effectiveMaxPosition = Math.min(policy.maxPositionAmount, state.risk.maxPosition);
  const effectiveMaxOrder = Math.min(policy.maxOrderAmount, state.risk.maxOrder);
  const constituentExposure = new Map<string, number>();
  const sectorExposure = new Map<string, number>();
  const componentsOf = (code: string): Map<string, number> =>
    etfBaskets.get(code) ?? new Map([[code, 1]]);
  let unvaluedHeldEtf = false;

  for (const h of holdings) {
    if (resolveKind(h.code) === 'etf' && unverifiedEtfs.has(h.code)) {
      unvaluedHeldEtf = true;
    }
    const unitPrice = h.price ?? barsByCode.get(h.code)?.at(-1)?.close ?? h.average;
    const heldValue = Math.max(0, unitPrice * h.qty);
    for (const [compCode, weight] of componentsOf(h.code)) {
      const added = heldValue * weight;
      constituentExposure.set(compCode, (constituentExposure.get(compCode) ?? 0) + added);
      const sec = resolveSector(compCode);
      if (sec) sectorExposure.set(sec, (sectorExposure.get(sec) ?? 0) + added);
    }
  }
  if (unvaluedHeldEtf) {
    warnings.push('보유 ETF 구성비를 확인하지 못해 중복 노출 보호 차원에서 신규 매수를 보류합니다.');
  }

  const rawCandidates: PaperAutopilotCandidate[] = [];
  const usedStudioIds = new Set<string>();

  for (const [code, tags] of sourceTags) {
    const bars = barsByCode.get(code) ?? [];
    const held = heldByCode.get(code);
    const heldQty = held?.qty ?? 0;
    const name = resolveName(code);
    const kind = resolveKind(code);
    const sector = resolveSector(code);
    const masterRow = masterMap.get(code);

    if (bars.length === 0 && heldQty === 0) continue;

    const lastBar = bars.at(-1);
    const asOfDate = lastBar?.date ?? addDays(dayCompact, -1);
    const lastClose =
      lastBar?.close ?? held?.price ?? (held && held.average > 0 ? Math.round(held.average) : 10_000);

    const holdingCtx: Holding | undefined =
      heldQty > 0
        ? {
            barsHeld: Math.max(1, bars.length > 0 ? Math.min(bars.length, 5) : 1),
            entryPrice: held && held.average > 0 ? held.average : lastClose,
          }
        : undefined;

    const fam =
      bars.length > 0
        ? evaluateDecorrelatedFamilies(bars, holdingCtx)
        : {
            trend: 0 as VoteValue,
            squeeze: 0 as VoteValue,
            meanReversion: 0 as VoteValue,
            breakout: 0 as VoteValue,
            reasons: ['저장 일봉 부재 · 보유 포지션 방어 감시 전용'],
            prev20High: lastClose,
            relativeVolume: 0,
          };

    const studioRes = policy.useStudioCandidates
      ? evaluateStudioBridgeForSymbol(code, barsByCode, holdingCtx, promoted)
      : { vote: 0 as VoteValue, evidence: null, reason: null };

    if (studioRes.evidence) usedStudioIds.add(studioRes.evidence.candidateId);
    const reasons = [...fam.reasons];
    if (studioRes.reason) reasons.push(studioRes.reason);

    const totalScore = fam.trend + fam.squeeze + fam.meanReversion + fam.breakout + studioRes.vote;

    const vetoReasons: string[] = [];
    if (masterRow?.tradingHalted === true) vetoReasons.push('종목 마스터 거래정지');
    if (masterRow?.liquidation === true) vetoReasons.push('종목 마스터 정리매매');
    if (masterRow && !['ST', 'EF'].includes(masterRow.group)) {
      vetoReasons.push('주식·ETF 외 비대상 증권 그룹');
    }
    if (kind === 'etf' && unverifiedEtfs.has(code)) {
      vetoReasons.push('ETF 구성비 미확인');
    }
    if (unvaluedHeldEtf) {
      vetoReasons.push('보유 ETF 기초 노출도 미확정');
    }
    const riskNews = allDisclosures.filter((item) => {
      if (!RISK_DISCLOSURE_PATTERN.test(item.title)) return false;
      return matchCandidateCodesInText(item.title, [{ code, name }]).includes(code) || item.title.includes(name);
    });
    if (riskNews.length > 0) {
      vetoReasons.push('위험 공시 제목 감지(거래정지·상장폐지·감사의견거절·회생절차)');
    }
    if (bars.length < 20) {
      vetoReasons.push('검증된 확정 일봉 표본 부족(20봉 미만)');
    }

    let atrVal: number | null = null;
    let chandelierStop: number | null = null;
    if (bars.length >= policy.atrPeriod) {
      const computedAtr = atr(bars, policy.atrPeriod);
      if (Number.isFinite(computedAtr) && computedAtr > 0) {
        atrVal = computedAtr;
        if (policy.useChandelierTrail) {
          const refHigh = Math.max(
            lastClose,
            ...bars.slice(-Math.min(bars.length, 20)).map((b) => b.high),
          );
          chandelierStop = Math.max(0, Math.floor(refHigh - policy.atrMultiplier * computedAtr));
        }
      }
    }

    const refEntry = held && held.average > 0 ? held.average : lastClose;
    const stopPrice = Math.max(0, Math.floor(refEntry * (1 - policy.stopLossPct / 100)));
    const takeProfitPrice = Math.max(1, Math.ceil(refEntry * (1 + policy.takeProfitPct / 100)));

    const breakoutOnly =
      fam.breakout > 0 &&
      fam.trend <= 0 &&
      fam.squeeze <= 0 &&
      fam.meanReversion <= 0 &&
      studioRes.vote <= 0;
    const entryTriggerPrice = breakoutOnly
      ? Math.max(1, fam.prev20High)
      : Math.max(1, Math.floor(lastClose * 0.985));

    rawCandidates.push({
      code,
      name,
      kind,
      ...(sector ? { sector } : {}),
      heldQty,
      asOfDate,
      lastClose,
      entryTriggerPrice,
      breakoutOnly,
      stopPrice,
      takeProfitPrice,
      chandelierStop,
      atrValue: atrVal,
      relativeVolume: Number.isFinite(fam.relativeVolume) ? fam.relativeVolume : 0,
      votes: {
        trend: fam.trend,
        squeeze: fam.squeeze,
        meanReversion: fam.meanReversion,
        breakout: fam.breakout,
        studio: studioRes.vote,
        totalScore,
      },
      studioEvidence: studioRes.evidence,
      vetoed: vetoReasons.length > 0,
      vetoReasons,
      allocatedBudget: 0,
      exposureRoom: 0,
      subscribed: false,
      sources: [...tags],
      reasons,
    });
  }

  // 매수 후보 정렬 및 노출도/거시 레짐 반영 예산 배분
  rawCandidates.sort((a, b) => {
    if ((b.heldQty > 0) !== (a.heldQty > 0)) return Number(b.heldQty > 0) - Number(a.heldQty > 0);
    if (a.vetoed !== b.vetoed) return Number(a.vetoed) - Number(b.vetoed);
    if (b.votes.totalScore !== a.votes.totalScore) return b.votes.totalScore - a.votes.totalScore;
    if (b.relativeVolume !== a.relativeVolume) return b.relativeVolume - a.relativeVolume;
    return a.code.localeCompare(b.code);
  });

  const totalEquity = connection.balance?.totalEquity ?? 0;
  const availableCash = connection.balance?.cash ?? 0;
  const effectiveMinCashReservePct = Math.max(
    AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
    policy.minCashReservePct,
  );
  const minCashReserve = Math.ceil(totalEquity * (effectiveMinCashReservePct / 100));
  const deployablePool = Math.floor(
    Math.max(0, availableCash - minCashReserve) * (cautiousMacro ? 0.5 : 1),
  );
  let remainingPool = deployablePool;
  let openPositionSlots = Math.max(0, policy.maxPositions - holdings.length);

  for (const cand of rawCandidates) {
    const weights = componentsOf(cand.code);
    let constituentRoom = effectiveMaxPosition;
    for (const [compCode, weight] of weights) {
      if (weight <= 0) continue;
      const room = Math.max(
        0,
        Math.floor((effectiveMaxPosition - (constituentExposure.get(compCode) ?? 0)) / weight),
      );
      constituentRoom = Math.min(constituentRoom, room);
    }

    const sectorWeights = new Map<string, number>();
    for (const [compCode, weight] of weights) {
      const sec = resolveSector(compCode) ?? (compCode === cand.code ? cand.sector : undefined);
      if (sec) sectorWeights.set(sec, (sectorWeights.get(sec) ?? 0) + weight);
    }
    let sectorRoom = effectiveMaxPosition;
    for (const [sec, weight] of sectorWeights) {
      if (weight <= 0) continue;
      const room = Math.max(
        0,
        Math.floor((effectiveMaxPosition - (sectorExposure.get(sec) ?? 0)) / weight),
      );
      sectorRoom = Math.min(sectorRoom, room);
    }

    const exposureRoom = cand.vetoed ? 0 : Math.min(constituentRoom, sectorRoom);
    cand.exposureRoom = exposureRoom;

    if (cand.vetoed || cand.votes.totalScore < 1 || exposureRoom <= 0) {
      cand.allocatedBudget = 0;
      continue;
    }
    if (cand.heldQty === 0 && openPositionSlots <= 0) {
      cand.allocatedBudget = 0;
      continue;
    }

    const macroScaledMaxOrder = Math.floor(effectiveMaxOrder * (cautiousMacro ? 0.5 : 1));
    const budget = Math.max(
      0,
      Math.min(macroScaledMaxOrder, exposureRoom, remainingPool),
    );
    cand.allocatedBudget = budget;
    if (budget > 0) {
      remainingPool = Math.max(0, remainingPool - budget);
      if (cand.heldQty === 0) openPositionSlots = Math.max(0, openPositionSlots - 1);
      for (const [compCode, weight] of weights) {
        constituentExposure.set(compCode, (constituentExposure.get(compCode) ?? 0) + budget * weight);
      }
      for (const [sec, weight] of sectorWeights) {
        sectorExposure.set(sec, (sectorExposure.get(sec) ?? 0) + budget * weight);
      }
    }
  }

  // WS 구독 슬롯 최대 18종목 절삭(보유 종목 최우선 포함!)
  const subscribedCodes: string[] = [];
  const pushSub = (code: string) => {
    if (subscribedCodes.length < MAX_AUTOPILOT_WS_SUBSCRIPTIONS && !subscribedCodes.includes(code)) {
      subscribedCodes.push(code);
    }
  };
  for (const cand of rawCandidates) {
    if (cand.heldQty > 0) pushSub(cand.code);
  }
  for (const cand of rawCandidates) {
    if (cand.heldQty === 0 && !cand.vetoed && cand.allocatedBudget > 0 && cand.votes.totalScore >= 1) {
      pushSub(cand.code);
    }
  }
  for (const cand of rawCandidates) {
    if (!cand.vetoed) pushSub(cand.code);
  }
  const subSet = new Set(subscribedCodes);
  for (const cand of rawCandidates) {
    cand.subscribed = subSet.has(cand.code);
  }
  if (holdings.length > MAX_AUTOPILOT_WS_SUBSCRIPTIONS) {
    warnings.push(
      `보유 종목(${holdings.length}개)이 실시간 구독 상한(${MAX_AUTOPILOT_WS_SUBSCRIPTIONS}개)을 초과하여 초과분은 REST 방어 폴링으로 병행 감시합니다.`,
    );
  }

  const inputsHash = canonicalHash({
    account,
    day,
    policy: {
      maxOrderAmount: policy.maxOrderAmount,
      maxPositionAmount: policy.maxPositionAmount,
      maxPositions: policy.maxPositions,
      minCashReservePct: effectiveMinCashReservePct,
      stopLossPct: policy.stopLossPct,
      takeProfitPct: policy.takeProfitPct,
      useChandelierTrail: policy.useChandelierTrail,
      atrPeriod: policy.atrPeriod,
      atrMultiplier: policy.atrMultiplier,
      useStudioCandidates: policy.useStudioCandidates,
    },
    risk: {
      maxOrder: state.risk.maxOrder,
      maxPosition: state.risk.maxPosition,
      dailyLoss: state.risk.dailyLoss,
    },
    cautiousMacro,
    holdings: holdings.map((h) => ({ code: h.code, qty: h.qty, average: h.average })),
    candidatesDigest: rawCandidates.map((c) => ({
      code: c.code,
      asOfDate: c.asOfDate,
      lastClose: c.lastClose,
      votes: c.votes,
      vetoed: c.vetoed,
      allocatedBudget: c.allocatedBudget,
      studioArtifact: c.studioEvidence?.artifactHash ?? null,
    })),
  });

  return {
    day,
    inputsHash,
    generatedAt: new Date(nowMs).toISOString(),
    midSession,
    cautiousMacro,
    studioCandidatesUsed: usedStudioIds.size,
    subscribedCodes,
    candidates: rawCandidates,
    warnings,
  };
}
