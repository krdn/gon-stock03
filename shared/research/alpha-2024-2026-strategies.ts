/**
 * 2024-2026 다중자산·양방향·앙상블 알파 리서치:
 * - 동결 캐시 로더 및 SHA-256·워밍업 무결성 검증기
 * - 4대 직교 전략 축(축 1 양방향 돌파, 축 2 크로스 에셋 위험조정 모멘텀 + 현물 1x/2x 변동성 타기팅,
 *   축 3 오버나잇/장중 드리프트 분해 및 단기 과매도 평균회귀, 축 4 직교 다중 슬리브 앙상블) 구현체.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  FrozenDatasetManifest,
  FrozenSymbolManifestEntry,
  FrozenSymbolPayload,
  Stage3ExtendedManifest,
  Stage3SymbolManifestEntry,
} from '../../scripts/collect-alpha-2024-2026-cache.ts';
import type { MacroSeriesId } from '../macro-history.ts';
import {
  PointInTimeAssetHistory,
  clampNumber,
  interpolateSpot1x2xWeights,
  type IntradayBreakoutSlotOrder,
  type MorningDecisionContext,
  type MorningExecutionPlan,
  type MultiAssetStrategyDefinition,
} from './alpha-2024-2026-engine.ts';
import type {
  AlignedAssetSeries,
  MacroSeriesMap,
  ResearchDailyBar,
  StrategyTierScope,
} from './alpha-2024-2026-types.ts';
import {
  classifyKrxEtfFromMaster,
  type AlphaUniverseTier,
} from './alpha-2024-2026-universe.ts';

// ============================================================================
// 1. Frozen Dataset Loader & Warmup Integrity Verifier
// ============================================================================

export interface WarmupIntegrityAuditRow {
  readonly code: string;
  readonly name: string;
  readonly tier: AlphaUniverseTier;
  readonly admittedPrimary: boolean;
  readonly barsBefore20240102: number;
  readonly sma200ReadyOn20240102: boolean;
  readonly mom120ReadyOn20240102: boolean;
  readonly atr14ReadyOn20240102: boolean;
  readonly vol60ReadyOn20240102: boolean;
  readonly rsi2ReadyOn20240102: boolean;
}

export interface LoadedFrozenResearchDataset {
  readonly manifest: FrozenDatasetManifest;
  readonly calendarDates: readonly string[];
  readonly macro: MacroSeriesMap;
  readonly allAssetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  readonly admittedTierACodes: readonly string[];
  readonly admittedTierABCodes: readonly string[];
  readonly admittedTierA1xOnlyCodes: readonly string[];
  readonly admittedTierAB1xOnlyCodes: readonly string[];
  /** `1x` 기본 종목 코드 -> 동일 방향 `2x` 레버리지/인버스2X 종목 코드 매핑 (2023 유동성 통과 종목만). */
  readonly pair2xByBase1xCode: ReadonlyMap<string, string>;
  readonly warmupAudit: {
    readonly firstEvalDate2024: string;
    readonly index20240102: number;
    readonly allAdmittedFullyWarmedUpOn20240102: boolean;
    readonly missingOrTruncatedIndicatorCount: number;
    readonly rows: readonly WarmupIntegrityAuditRow[];
  };
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function loadFrozenResearchDataset(
  cacheDir: string,
  options?: { min2023MedianTradingValueWon?: number },
): LoadedFrozenResearchDataset {
  const manifestRaw = readFileSync(join(cacheDir, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as FrozenDatasetManifest;
  const minTvWon =
    options?.min2023MedianTradingValueWon ?? manifest.min2023MedianTradingValueWon;

  const macroAbs = join(cacheDir, manifest.macroFile.fileRelPath);
  const macroRaw = readFileSync(macroAbs, 'utf8');
  if (sha256Hex(macroRaw) !== manifest.macroFile.sha256) {
    throw new Error('macro.json SHA-256 무결성 검증에 실패했습니다.');
  }
  const macroParsed = JSON.parse(macroRaw) as { series: MacroSeriesMap };
  const macro = macroParsed.series;
  for (const sId of ['SP500', 'NASDAQCOM', 'VIXCLS', 'DGS10'] as readonly MacroSeriesId[]) {
    if (!Array.isArray(macro[sId]) || macro[sId].length === 0) {
      throw new Error(`동결 거시 데이터 누락: ${sId}`);
    }
  }

  // 마스터 거래일 달력은 069500 (KODEX 200) 확정 일봉 날짜로 정의
  const rawPayloads = new Map<string, { entry: FrozenSymbolManifestEntry; payload: FrozenSymbolPayload }>();
  for (const entry of manifest.symbols) {
    const absPath = join(cacheDir, entry.fileRelPath);
    const raw = readFileSync(absPath, 'utf8');
    if (sha256Hex(raw) !== entry.sha256) {
      throw new Error(`종목 ${entry.code} 캐시 파일 SHA-256 해시 불일치!`);
    }
    const payload = JSON.parse(raw) as FrozenSymbolPayload;
    rawPayloads.set(entry.code, { entry, payload });
  }

  const master069500 = rawPayloads.get('069500');
  if (!master069500 || master069500.payload.bars.length === 0) {
    throw new Error('마스터 기준 종목(069500) 시세가 존재하지 않습니다.');
  }
  const calendarDates = master069500.payload.bars.map((b) => b.date);
  const dateToIdx = new Map<string, number>();
  calendarDates.forEach((d, i) => dateToIdx.set(d, i));

  const allAssetsByCode = new Map<string, AlignedAssetSeries>();
  for (const [code, { entry, payload }] of rawPayloads.entries()) {
    if (payload.bars.length === 0) continue;
    const aligned: (ResearchDailyBar | null)[] = new Array(calendarDates.length).fill(null);
    for (const b of payload.bars) {
      const idx = dateToIdx.get(b.date);
      if (idx !== undefined) {
        aligned[idx] = {
          date: b.date,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
          tradingValue: b.tradingValue,
        };
      }
    }
    const normalizedEntry: FrozenSymbolManifestEntry = {
      ...entry,
      ...classifyKrxEtfFromMaster(entry.code, entry.actualName || entry.expectedName),
    };
    allAssetsByCode.set(code, {
      spec: normalizedEntry,
      actualName: entry.actualName,
      firstBarDate: entry.firstBarDate ?? payload.bars[0].date,
      lastBarDate: entry.lastBarDate ?? payload.bars[payload.bars.length - 1].date,
      median2023TradingValueWon: entry.median2023TradingValueWon,
      mean2023TradingValueWon: entry.mean2023TradingValueWon,
      warmupBarsBefore2023: entry.warmupBarsBefore2023,
      warmupBarsBefore2024: entry.warmupBarsBefore2024,
      alignedBars: aligned,
    });
  }

  const normalizedManifestSymbols: FrozenSymbolManifestEntry[] = manifest.symbols.map((s) => ({
    ...s,
    ...classifyKrxEtfFromMaster(s.code, s.actualName || s.expectedName),
  }));

  // 2023년 사전 유동성 임계치(minTvWon) 및 동일 기초지수(duplicateBenchmarkGroup) 최상위 대표 종목 일원화
  const bestCodeByGroup = new Map<string, string>();
  const bestTvByGroup = new Map<string, number>();
  for (const s of normalizedManifestSymbols) {
    if (!s.eligibleDateRange || s.median2023TradingValueWon < minTvWon) continue;
    const prevTv = bestTvByGroup.get(s.duplicateBenchmarkGroup) ?? -1;
    if (s.median2023TradingValueWon > prevTv) {
      bestTvByGroup.set(s.duplicateBenchmarkGroup, s.median2023TradingValueWon);
      bestCodeByGroup.set(s.duplicateBenchmarkGroup, s.code);
    }
  }
  const admittedEntries = normalizedManifestSymbols.filter(
    (s) =>
      s.eligibleDateRange &&
      s.median2023TradingValueWon >= minTvWon &&
      bestCodeByGroup.get(s.duplicateBenchmarkGroup) === s.code,
  );
  const admittedSet = new Set(admittedEntries.map((s) => s.code));
  const admittedTierACodes = admittedEntries.filter((s) => s.tier === 'A').map((s) => s.code);
  const admittedTierABCodes = admittedEntries.map((s) => s.code);
  const isPure1xLongNonInverse = (s: FrozenSymbolManifestEntry) =>
    s.leverageMultiple === 1 &&
    !s.role.includes('inverse');
  const admittedTierA1xOnlyCodes = admittedEntries
    .filter((s) => s.tier === 'A' && isPure1xLongNonInverse(s))
    .map((s) => s.code);
  const admittedTierAB1xOnlyCodes = admittedEntries
    .filter((s) => isPure1xLongNonInverse(s))
    .map((s) => s.code);

  // 1x -> 2x 쌍 자동 매핑 (환노출 기초자산은 환노출 2x 우선 매칭 후 유동성 순 폴백)
  const pair2xByBase1xCode = new Map<string, string>();
  const admittedByFamily = new Map<string, FrozenSymbolManifestEntry[]>();
  for (const s of admittedEntries) {
    if (!s.leveragePairFamily) continue;
    const list = admittedByFamily.get(s.leveragePairFamily) ?? [];
    list.push(s);
    admittedByFamily.set(s.leveragePairFamily, list);
  }
  for (const [family, list] of admittedByFamily.entries()) {
    const base1x = list
      .filter((s) => Math.abs(s.leverageMultiple) === 1)
      .sort((a, b) => b.median2023TradingValueWon - a.median2023TradingValueWon)[0];
    const levCandidates = list
      .filter((s) => Math.abs(s.leverageMultiple) === 2)
      .sort((a, b) => {
        // US_NDX_LONG의 기본 1x(133690)가 환노출이므로 환노출 2x(418660)가 자격 통과 시 통화 노출 일치 우선
        if (family === 'US_NDX_LONG') {
          const aUnhedged = !a.actualName.includes('(H)') && !a.actualName.includes(' H)') ? 1 : 0;
          const bUnhedged = !b.actualName.includes('(H)') && !b.actualName.includes(' H)') ? 1 : 0;
          if (aUnhedged !== bUnhedged) return bUnhedged - aUnhedged;
        }
        return b.median2023TradingValueWon - a.median2023TradingValueWon;
      });
    const lev2x = levCandidates[0];
    if (base1x && lev2x) {
      pair2xByBase1xCode.set(base1x.code, lev2x.code);
    }
  }

  // 2024-01-02 (2024년 첫 거래일) 시점 워밍업 무결성 전수 검증
  const index20240102 = calendarDates.findIndex((d) => d >= '20240101');
  if (index20240102 < 200) {
    throw new Error(`2024년 첫 거래일 이전 워밍업 봉 수 부족: index=${index20240102}`);
  }
  const firstEvalDate2024 = calendarDates[index20240102];

  const auditRows: WarmupIntegrityAuditRow[] = [];
  let missingOrTruncatedIndicatorCount = 0;

  for (const entry of manifest.symbols) {
    const series = allAssetsByCode.get(entry.code);
    if (!series) continue;
    const hist = new PointInTimeAssetHistory(series, index20240102);
    const sma200 = hist.smaClose(200) !== null;
    const mom120 = hist.returnPct(120) !== null;
    const atr14 = hist.atr(14) !== null;
    const vol60 = hist.realizedAnnualVolPct(60) !== null;
    const rsi2 = hist.rsi(2) !== null;

    if (admittedSet.has(entry.code)) {
      for (const ok of [sma200, mom120, atr14, vol60, rsi2]) {
        if (!ok) missingOrTruncatedIndicatorCount += 1;
      }
    }

    auditRows.push({
      code: entry.code,
      name: entry.actualName,
      tier: entry.tier,
      admittedPrimary: admittedSet.has(entry.code),
      barsBefore20240102: entry.warmupBarsBefore2024,
      sma200ReadyOn20240102: sma200,
      mom120ReadyOn20240102: mom120,
      atr14ReadyOn20240102: atr14,
      vol60ReadyOn20240102: vol60,
      rsi2ReadyOn20240102: rsi2,
    });
  }

  return {
    manifest,
    calendarDates,
    macro,
    allAssetsByCode,
    admittedTierACodes,
    admittedTierABCodes,
    admittedTierA1xOnlyCodes,
    admittedTierAB1xOnlyCodes,
    pair2xByBase1xCode,
    warmupAudit: {
      firstEvalDate2024,
      index20240102,
      allAdmittedFullyWarmedUpOn20240102: missingOrTruncatedIndicatorCount === 0,
      missingOrTruncatedIndicatorCount,
      rows: auditRows,
    },
  };
}

// ============================================================================
// 2. Benchmark Strategies & Overnight/Intraday Return Decomposition
// ============================================================================

export function buildSingleAssetBuyAndHoldStrategy(
  code: string,
  label: string,
  tierScope: AlphaUniverseTier | 'AB' = 'A',
): MultiAssetStrategyDefinition {
  return {
    id: `bh_${code}`,
    label,
    axis: 'benchmark',
    tierScope,
    allowsLeverageAndInverse: false,
    createRunner: () => {
      let entered = false;
      return () => {
        if (!entered) {
          entered = true;
          return { openTargetWeights: { [code]: 1.0 } };
        }
        return { openTargetWeights: null };
      };
    },
  };
}

export function buildEqualWeightMacroBenchmarkStrategy(
  codes: readonly string[],
  id = 'bench_ew_macro',
  label = '동일비중 거시 자산배분 벤치마크 (월간 리밸런싱)',
): MultiAssetStrategyDefinition {
  return {
    id,
    label,
    axis: 'benchmark',
    tierScope: 'A',
    allowsLeverageAndInverse: false,
    createRunner: () => {
      let stepCount = 0;
      return () => {
        const shouldRebalance = stepCount % 21 === 0;
        stepCount += 1;
        if (!shouldRebalance) return { openTargetWeights: null };
        const w = 1 / Math.max(1, codes.length);
        const weights: Record<string, number> = {};
        for (const c of codes) weights[c] = w;
        return { openTargetWeights: weights, rebalanceBandAbs: 0.03 };
      };
    },
  };
}

export interface OvernightIntradayYearDecomposition {
  readonly code: string;
  readonly name: string;
  readonly year: number;
  readonly tradingDays: number;
  readonly closeToCloseReturnPct: number;
  /** 무비용 순수 오버나잇 누적 수익률 (`prod(Open[t] / Close[t-1]) - 1`). */
  readonly rawOvernightReturnPct: number;
  /** 무비용 순수 장중 누적 수익률 (`prod(Close[t] / Open[t]) - 1`). */
  readonly rawIntradayReturnPct: number;
  /** 현실 마찰(왕복 14bps: 수수료 2+슬리피지 5 편도) 반영 일간 장중 매매 누적 수익률. */
  readonly frictionAdjustedDailyIntradayPct: number;
}

export function computeOvernightIntradayDecomposition(
  series: AlignedAssetSeries,
  years: readonly number[] = [2023, 2024, 2025, 2026],
): OvernightIntradayYearDecomposition[] {
  const validBars = series.alignedBars.filter((b): b is ResearchDailyBar => b !== null);
  const out: OvernightIntradayYearDecomposition[] = [];
  for (const year of years) {
    const yStr = String(year);
    let onMult = 1.0;
    let idMult = 1.0;
    let idFrictionMult = 1.0;
    let ccMult = 1.0;
    let days = 0;
    for (let i = 1; i < validBars.length; i++) {
      const cur = validBars[i];
      const prev = validBars[i - 1];
      if (cur.date.slice(0, 4) !== yStr) continue;
      if (prev.close <= 0 || cur.open <= 0) continue;
      days += 1;
      onMult *= cur.open / prev.close;
      idMult *= cur.close / cur.open;
      idFrictionMult *= (cur.close * (1 - 0.0007)) / (cur.open * (1 + 0.0007));
      ccMult *= cur.close / prev.close;
    }
    out.push({
      code: series.spec.code,
      name: series.actualName,
      year,
      tradingDays: days,
      closeToCloseReturnPct: (ccMult - 1) * 100,
      rawOvernightReturnPct: (onMult - 1) * 100,
      rawIntradayReturnPct: (idMult - 1) * 100,
      frictionAdjustedDailyIntradayPct: (idFrictionMult - 1) * 100,
    });
  }
  return out;
}

// ============================================================================
// 3. Axis 1: Bi-Directional Regime-Switching & Volatility Breakout
// ============================================================================

export interface Axis1SwingBreakoutParams {
  readonly k: number; // 기본 0.5
  readonly regimeSmaPeriod: number; // 기본 60
  readonly exitSmaPeriod: number; // 기본 20
  readonly chandelierAtrMult: number; // 기본 3.0
  readonly maxSlots: number; // 기본 2
  readonly holdOneDayOnly?: boolean; // true이면 1일 보유 익일 시가 청산(마찰 누수 비교용)
  readonly tierScope: AlphaUniverseTier | 'AB';
  readonly allowLeverageAndInverse: boolean;
}

export function buildAxis1BiDirectionalBreakoutStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  candidateCodes: readonly string[],
  params: Axis1SwingBreakoutParams,
): MultiAssetStrategyDefinition {
  const regimeSma = Math.max(10, Math.round(params.regimeSmaPeriod));
  const exitSma = Math.max(5, Math.round(params.exitSmaPeriod));
  const maxSlots = Math.max(1, Math.round(params.maxSlots));

  return {
    id,
    label,
    axis: 'axis1_breakout',
    tierScope: params.tierScope,
    allowsLeverageAndInverse: params.allowLeverageAndInverse,
    createRunner: () => (ctx: MorningDecisionContext): MorningExecutionPlan => {
      const kospiHist = ctx.history('069500');
      const kosdaqHist = ctx.history('229200');
      const kospiClose = kospiHist?.prevBar()?.close ?? null;
      const kospiSma = kospiHist?.smaClose(regimeSma) ?? null;
      const kosdaqClose = kosdaqHist?.prevBar()?.close ?? null;
      const kosdaqSma = kosdaqHist?.smaClose(regimeSma) ?? null;

      if (kospiClose === null || kospiSma === null) {
        return { openTargetWeights: null };
      }

      const domesticBull = kospiClose > kospiSma;
      const kosdaqBull = kosdaqClose !== null && kosdaqSma !== null && kosdaqClose > kosdaqSma;
      const vixHighPanic =
        ctx.macro.vixLatest !== null && ctx.macro.vixLatest.value >= 28.0;

      // 1) 기존 보유 포지션 청산 판정 (오직 <= T-1 확정 종가 기준 -> Open[t] 청산)
      const explicitExits: string[] = [];
      for (const [heldCode, held] of ctx.holdings.entries()) {
        if (params.holdOneDayOnly && held.holdingTradingDays >= 1) {
          explicitExits.push(heldCode);
          continue;
        }
        const h = ctx.history(heldCode);
        const prev = h?.prevBar();
        const smaExitVal = h?.smaClose(exitSma) ?? null;
        const atr14 = h?.atr(14) ?? null;
        if (!prev || smaExitVal === null || atr14 === null) continue;

        const chandelierStop = held.highestCloseSinceEntry - params.chandelierAtrMult * atr14;
        const effectiveStop = Math.max(smaExitVal, chandelierStop);
        if (prev.close < effectiveStop) {
          explicitExits.push(heldCode);
        }
      }

      const remainingHeldCodes = new Set<string>();
      const heldGroups = new Set<string>();
      for (const [heldCode] of ctx.holdings.entries()) {
        if (!explicitExits.includes(heldCode)) {
          remainingHeldCodes.add(heldCode);
          const spec = assetsByCode.get(heldCode)?.spec;
          if (spec) {
            heldGroups.add(spec.leveragePairFamily ?? spec.duplicateBenchmarkGroup);
          }
        }
      }

      const openSlotCount = Math.max(0, maxSlots - remainingHeldCodes.size);
      if (openSlotCount === 0) {
        return {
          openTargetWeights: null,
          explicitExitAtOpenCodes: explicitExits,
        };
      }

      // 2) T-1 종가 기준 양방향 돌파 후보 점수화 및 중복 기초자산 제거
      interface ScoredBreakoutCandidate {
        code: string;
        familyKey: string;
        score: number;
      }
      const scored: ScoredBreakoutCandidate[] = [];

      for (const code of candidateCodes) {
        if (remainingHeldCodes.has(code)) continue;
        const asset = assetsByCode.get(code);
        if (!asset) continue;
        const { spec } = asset;

        if (!params.allowLeverageAndInverse) {
          if (spec.leverageMultiple !== 1 || spec.role.includes('inverse')) continue;
        }

        // 레짐 정합성 게이트 (역추세 인버스 진입 및 공포장 2x 추격 원천 차단)
        if (spec.role.includes('inverse')) {
          if (spec.code === '251340') {
            if (kosdaqBull) continue;
          } else if (domesticBull) {
            continue;
          }
        }
        if (spec.leverageMultiple === 2 && (spec.code === '122630' || spec.code === '233740')) {
          if (vixHighPanic) continue;
          if (spec.code === '122630' && !domesticBull) continue;
          if (spec.code === '233740' && !kosdaqBull) continue;
        }

        const h = ctx.history(code);
        if (!h) continue;
        const prev = h.prevBar();
        const smaReg = h.smaClose(regimeSma);
        const smaFast = h.smaClose(20);
        const ret20 = h.returnPct(20);
        const ret60 = h.returnPct(Math.min(60, regimeSma));
        const vol20 = h.realizedAnnualVolPct(20);
        if (
          !prev ||
          smaReg === null ||
          smaFast === null ||
          ret20 === null ||
          ret60 === null ||
          vol20 === null ||
          vol20 <= 1
        ) {
          continue;
        }

        // 후보 자체 상승 추세 확인 (T-1 확정 종가 기준)
        if (prev.close <= smaReg || prev.close <= smaFast || ret20 <= 0) continue;

        const score = (0.6 * ret20 + 0.4 * ret60) / vol20;
        const familyKey = spec.leveragePairFamily ?? spec.duplicateBenchmarkGroup;
        if (heldGroups.has(familyKey)) continue;
        scored.push({ code, familyKey, score });
      }

      scored.sort((a, b) => b.score - a.score);

      const chosen: ScoredBreakoutCandidate[] = [];
      const chosenFamilies = new Set<string>();
      for (const cand of scored) {
        if (chosen.length >= openSlotCount) break;
        if (chosenFamilies.has(cand.familyKey)) continue;
        chosenFamilies.add(cand.familyKey);
        chosen.push(cand);
      }

      // 가용 현금을 남은 빈 슬롯 수(openSlotCount)로 균등 사전 배정 (1 / openSlotCount)
      const slotFraction = openSlotCount > 0 ? 1 / openSlotCount : 0;
      const intradaySlots: IntradayBreakoutSlotOrder[] = chosen.map((c) => ({
        code: c.code,
        slotCashFraction: slotFraction,
        k: params.k,
        exitAtSameDayClose: false,
        sleeveId: 'axis1_breakout',
      }));

      return {
        openTargetWeights: null,
        explicitExitAtOpenCodes: explicitExits,
        intradayBreakoutSlots: intradaySlots,
      };
    },
  };
}

export interface Axis1DonchianTrendParams {
  /** 신고가 돌파 룩백 거래일 (기본 20). */
  readonly entryChannelDays: number;
  /** 레짐 추세 SMA 기간 (기본 60). */
  readonly regimeSmaPeriod: number;
  /** 청산 추세 SMA 기간 (기본 20). */
  readonly exitSmaPeriod: number;
  /** Chandelier ATR 배수 (기본 3.0). */
  readonly chandelierAtrMult: number;
  /** 현물계좌 1x/2x 변동성 타기팅 목표 변동성 (%, 기본 34). */
  readonly targetAnnualVolPct: number;
  /** 최대 동시 보유 슬롯 수 (기본 2). */
  readonly maxSlots: number;
  readonly tierScope: AlphaUniverseTier | 'AB';
  readonly allowLeverageAndInverse: boolean;
}

/**
 * 축 1-C: T-1 종가 확정 채널 돌파(Donchian Breakout) -> Open[T] 집행 다일 추세 보유 + 1x/2x 변동성 타기팅 전략.
 * 장중 호가 돌파 가정 없이 100% 익일 시가(`Open[T]`)에 집행하면서도 다일 추세를 끝까지 보유한다.
 */
export function buildAxis1DonchianTrendStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  baseCandidateCodes: readonly string[],
  pair2xByBase1xCode: ReadonlyMap<string, string>,
  params: Axis1DonchianTrendParams,
): MultiAssetStrategyDefinition {
  const chDays = Math.max(5, Math.round(params.entryChannelDays));
  const regSma = Math.max(15, Math.round(params.regimeSmaPeriod));
  const exSma = Math.max(5, Math.round(params.exitSmaPeriod));
  const maxSlots = Math.max(1, Math.round(params.maxSlots));

  return {
    id,
    label,
    axis: 'axis1_breakout',
    tierScope: params.tierScope,
    allowsLeverageAndInverse: params.allowLeverageAndInverse,
    createRunner: () => {
      const activeBaseSlots = new Map<string, number>(); // baseCode -> highestBaseClose
      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const kospiHist = ctx.history('069500');
        const kosdaqHist = ctx.history('229200');
        const kospiBelow =
          (kospiHist?.prevBar()?.close ?? Infinity) < (kospiHist?.smaClose(regSma) ?? 0);
        const kosdaqBelow =
          (kosdaqHist?.prevBar()?.close ?? Infinity) < (kosdaqHist?.smaClose(regSma) ?? 0);

        // 1) 기존 활성 기초자산 트레일링 청산 점검 (<= T-1)
        let changed = false;
        for (const [baseCode, prevHighClose] of [...activeBaseSlots.entries()]) {
          const h = ctx.history(baseCode);
          const prev = h?.prevBar();
          const smaExit = h?.smaClose(exSma) ?? null;
          const atr14 = h?.atr(14) ?? null;
          if (!prev || smaExit === null || atr14 === null) continue;
          const updatedHigh = Math.max(prevHighClose, prev.close);
          activeBaseSlots.set(baseCode, updatedHigh);
          const chand = updatedHigh - params.chandelierAtrMult * atr14;
          if (prev.close < Math.max(smaExit, chand)) {
            activeBaseSlots.delete(baseCode);
            changed = true;
          }
        }

        // 2) 빈 슬롯이 있으면 T-1 종가 신고가 돌파 기초자산 탐색
        if (activeBaseSlots.size < maxSlots) {
          const cands: Array<{ baseCode: string; score: number; close: number }> = [];
          for (const code of baseCandidateCodes) {
            if (activeBaseSlots.has(code)) continue;
            const series = assetsByCode.get(code);
            if (!series) continue;
            const { spec } = series;
            const isStandaloneInverse2x =
              params.allowLeverageAndInverse &&
              spec.leveragePairFamily === null &&
              Math.abs(spec.leverageMultiple) === 2;
            if (Math.abs(spec.leverageMultiple) !== 1 && !isStandaloneInverse2x) continue;
            if (!params.allowLeverageAndInverse && spec.role.includes('inverse')) continue;
            if (spec.role.includes('inverse')) {
              if (code === '251340' && !kosdaqBelow) continue;
              if (code === '114800' && !kospiBelow) continue;
            }

            const h = ctx.history(code);
            const prev = h?.prevBar();
            const smaReg = h?.smaClose(regSma) ?? null;
            const priorHighest = h?.highestClose(chDays) ?? null;
            const ret20 = h?.returnPct(20) ?? null;
            const vol20 = h?.realizedAnnualVolPct(20) ?? null;
            if (
              !prev ||
              smaReg === null ||
              priorHighest === null ||
              ret20 === null ||
              vol20 === null ||
              vol20 <= 0.5
            ) {
              continue;
            }
            if (prev.close > smaReg && prev.close >= priorHighest && ret20 > 0) {
              cands.push({ baseCode: code, score: ret20 / Math.max(8.0, vol20), close: prev.close });
            }
          }
          cands.sort((a, b) => b.score - a.score);
          for (const c of cands) {
            if (activeBaseSlots.size >= maxSlots) break;
            activeBaseSlots.set(c.baseCode, c.close);
            changed = true;
          }
        }

        // 변화가 없고 주간 리밸런싱 주기도 아니면 매매 생략 (회전·과세 억제)
        if (!changed && ctx.dayIndex % 5 !== 0) {
          return { openTargetWeights: null };
        }

        const slotShare = 1 / maxSlots;
        const weights: Record<string, number> = {};
        const vixStress = (ctx.macro.vixLatest?.value ?? 0) >= 26.0;

        for (const [baseCode] of activeBaseSlots.entries()) {
          const h = ctx.history(baseCode);
          const vol20 = h?.realizedAnnualVolPct(20) ?? 20;
          const pair2x = params.allowLeverageAndInverse
            ? pair2xByBase1xCode.get(baseCode)
            : undefined;
          const has2x =
            pair2x !== undefined && assetsByCode.get(pair2x)?.alignedBars[ctx.dayIndex] !== null;
          const isLongEq = assetsByCode.get(baseCode)?.spec.role === 'equity_long_1x';
          const maxLev = vixStress && isLongEq ? 1.25 : 2.0;

          const interp = interpolateSpot1x2xWeights({
            targetAnnualVolPct: params.targetAnnualVolPct,
            realizedAnnualVolPct: vol20,
            allow2x: params.allowLeverageAndInverse,
            has2xPair: has2x,
            maxLeverage: maxLev,
          });
          if (interp.weight1x > 1e-6) {
            weights[baseCode] = (weights[baseCode] ?? 0) + slotShare * interp.weight1x;
          }
          if (has2x && pair2x && interp.weight2x > 1e-6) {
            weights[pair2x] = (weights[pair2x] ?? 0) + slotShare * interp.weight2x;
          }
        }

        return {
          openTargetWeights: weights,
          rebalanceBandAbs: 0.07,
        };
      };
    },
  };
}

// ============================================================================
// 4. Axis 2: Cross-Asset Risk-Adjusted Momentum + Spot 1x/2x Vol-Targeting
// ============================================================================

export interface Axis2CrossAssetMomentumParams {
  /** 단기 모멘텀 룩백 (기본 20거래일). */
  readonly fastLookback: number;
  /** 중기 모멘텀 룩백 (기본 60거래일). */
  readonly midLookback: number;
  /** 장기 모멘텀 룩백 (기본 120거래일). */
  readonly slowLookback: number;
  /** 절대 추세 이동평균 필터 (기본 60거래일). */
  readonly trendSmaPeriod: number;
  /** 실현 변동성 측정 기간 (기본 20거래일). */
  readonly volLookback: number;
  /** 슬롯별 목표 연간 변동성 (%, 기본 32 ~ 36; 1x 전용일 때는 자동으로 <= 1.0x 캡). */
  readonly targetAnnualVolPct: number;
  /** 동시 보유 상위 기초자산 수 (기본 2). */
  readonly topN: number;
  /** 정기 리밸런싱 주기 거래일 (기본 5 = 주간; 1이면 조건부 밴드/순위 이탈 리밸런싱). */
  readonly rebalanceEveryDays: number;
  /** 미세 비중 조정 억제 밴드 (기본 0.06 = 6%p). */
  readonly rebalanceBandAbs: number;
  /** 기존 보유 자산 회전 억제 순위 버퍼 (예: 1이면 topN+1 이내 및 추세 유지 시 교체 생략, 기본 0). */
  readonly holdRankBuffer?: number;
  /** 장기(slowLookback) 가중치 (기본 0.20; 전술적 중단기 모멘텀일 때 0). */
  readonly slowWeight?: number;
  /**
   * 인버스 자산을 정방향 자산과 동등 경쟁시킬지(`false`), 아니면 정방향 상승 추세 자산이 `topN`개를 채우지 못하는
   * 글로벌/전방위 하락장 빈 슬롯에서만 위기 알파 폴백으로 투입할지(`true`, 기관 표준 ERP 원칙) 여부.
   */
  readonly inverseAsBearFallbackOnly?: boolean;
  /** 전일(T-1) 5일 중앙값 거래대금의 1% 이내로 슬롯 주문을 제한하는 유동성 용량 캡 활성화 여부. */
  readonly enforce1PctAdvCap?: boolean;
  /** 하방 변동성(Sortino) 기반 위험조정 점수 사용 여부 (기본 true). */
  readonly useDownsideSortino: boolean;
  /** FRED 거시 위험 회피 가드(`VIX`, `SP500`, `DGS10 <= T-2`) 사용 여부 (기본 true). */
  readonly useMacroRegimeGuard: boolean;
  readonly tierScope: AlphaUniverseTier | 'AB';
  readonly allowLeverageAndInverse: boolean;
}

/**
 * 크로스 에셋 위험조정 듀얼 모멘텀 + 현물계좌(`cash >= 0`) 1x/2x 연속 변동성 타기팅 목표 비중 계산기.
 * (단독 전략 및 축 4 다중 슬리브 앙상블의 코어 슬리브에서 동일 함수를 공유한다.)
 */
export function computeAxis2TargetWeightsAtMorning(params: {
  ctx: MorningDecisionContext;
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  baseCandidateCodes: readonly string[];
  pair2xByBase1xCode: ReadonlyMap<string, string>;
  cfg: Axis2CrossAssetMomentumParams;
}): Record<string, number> {
  const { ctx, assetsByCode, baseCandidateCodes, pair2xByBase1xCode, cfg } = params;
  const fastL = Math.max(5, Math.round(cfg.fastLookback));
  const midL = Math.max(15, Math.round(cfg.midLookback));
  const slowL = Math.max(30, Math.round(cfg.slowLookback));
  const smaP = Math.max(15, Math.round(cfg.trendSmaPeriod));
  const volL = Math.max(10, Math.round(cfg.volLookback));
  const topN = Math.max(1, Math.round(cfg.topN));

  const isBelowSma = (h: PointInTimeAssetHistory | null): boolean => {
    if (!h) return false;
    const prev = h.prevBar();
    const sma = h.smaClose(smaP);
    return prev !== null && sma !== null && prev.close < sma;
  };
  const kospiHist = ctx.history('069500');
  const kosdaqHist = ctx.history('229200');
  const usNdxHist = ctx.history('133690');
  const usdHist = ctx.history('261240');
  const kospiBelowSma = isBelowSma(kospiHist);
  const kosdaqBelowSma = isBelowSma(kosdaqHist);
  const usNdxBelowSma = isBelowSma(usNdxHist);
  const usdBelowSma = isBelowSma(usdHist);

  // Point-in-Time FRED 거시 스트레스 진단 (DGS10은 이미 <= T-2 보정 완료됨)
  let macroRiskOffStress = false;
  if (cfg.useMacroRegimeGuard) {
    const vixHigh =
      ctx.macro.vixLatest !== null &&
      (ctx.macro.vixLatest.value >= 25.0 ||
        (ctx.macro.vixSma20 !== null &&
          ctx.macro.vixLatest.value > 22.0 &&
          ctx.macro.vixLatest.value > ctx.macro.vixSma20 * 1.15));
    const usBreak =
      ctx.macro.spxLatest !== null &&
      ctx.macro.spxSma20 !== null &&
      ctx.macro.spxLatest.value < ctx.macro.spxSma20;
    const rateShock =
      ctx.macro.dgs10Change20PctPt !== null && ctx.macro.dgs10Change20PctPt >= 0.35;
    macroRiskOffStress = vixHigh || (usBreak && rateShock);
  }

  interface ScoredAsset {
    baseCode: string;
    score: number;
    realizedVolPct: number;
    isRiskOnEquity: boolean;
  }
  const scored: ScoredAsset[] = [];

  for (const code of baseCandidateCodes) {
    const series = assetsByCode.get(code);
    if (!series) continue;
    const { spec } = series;

    // 1x 기초자산(또는 1x 기초자산이 없는 단독 2x 통화인버스 261260) 위에서 모든 자산군 대칭적으로 위험조정 모멘텀 점수를 산출
    const isStandalone2x =
      cfg.allowLeverageAndInverse &&
      spec.leveragePairFamily === null &&
      Math.abs(spec.leverageMultiple) === 2;
    if (Math.abs(spec.leverageMultiple) !== 1 && !isStandalone2x) continue;
    if (!cfg.allowLeverageAndInverse && spec.role.includes('inverse')) continue;

    // 인버스 기초자산은 해당 대표지수가 추세선 하방일 때만 활성화
    if (spec.role.includes('inverse')) {
      if (code === '251340' && !kosdaqBelowSma) continue;
      if (code === '114800' && !kospiBelowSma) continue;
      if (code === '409810' && !usNdxBelowSma) continue;
      if (code === '261260' && usdHist !== null && !usdBelowSma) continue;
    }

    const h = ctx.history(code);
    if (!h) continue;
    const prev = h.prevBar();
    const smaVal = h.smaClose(smaP);
    const smaFast20 = h.smaClose(Math.min(20, smaP));
    const rFast = h.returnPct(fastL);
    const rMid = h.returnPct(midL);
    const rSlow = h.returnPct(slowL);
    const rVol = h.realizedAnnualVolPct(volL);
    const dVol = h.downsideAnnualVolPct(volL, 7.5);
    const atr14 = h.atr(14);
    const hi20 = h.highestClose(Math.min(20, fastL));

    if (
      !prev ||
      smaVal === null ||
      smaFast20 === null ||
      rFast === null ||
      rMid === null ||
      rSlow === null ||
      rVol === null ||
      dVol === null ||
      rVol <= 0.5
    ) {
      continue;
    }

    // 듀얼 모멘텀 + 단기/중기 추세 정렬 + 급등 후 고점 대비 3*ATR 붕괴 자산 진입 차단
    if (prev.close <= smaVal || prev.close <= smaFast20 || rFast <= 0) continue;
    if (atr14 !== null && hi20 !== null && prev.close < hi20 - 3.2 * atr14) continue;

    const wSlow = clampNumber(cfg.slowWeight ?? 0.2, 0, 0.5);
    const wFast = (1 - wSlow) * 0.5625;
    const wMid = 1 - wSlow - wFast;
    const blendedReturn = wFast * rFast + wMid * rMid + wSlow * rSlow;
    if (blendedReturn <= 0) continue;

    const denomVol = cfg.useDownsideSortino ? Math.max(dVol, rVol * 0.65) : Math.max(8.0, rVol);
    const effRatio = h.efficiencyRatio(fastL) ?? 0.5;
    const isRiskOnEquity = spec.role === 'equity_long_1x';
    const macroAdj =
      cfg.useMacroRegimeGuard && macroRiskOffStress
        ? isRiskOnEquity
          ? 0.8
          : 1.15
        : 1.0;

    const score = (blendedReturn / denomVol) * (0.75 + 0.5 * effRatio) * macroAdj;
    scored.push({
      baseCode: code,
      score,
      realizedVolPct: rVol,
      isRiskOnEquity,
    });
  }

  scored.sort((a, b) => b.score - a.score);

  // inverseAsBearFallbackOnly === true 일 때: 정방향(long/gold/fx/bond) 상승 추세 자산을 우선 채우고,
  // 정방향 상승 추세 자산 수가 topN에 미달하는 전방위 하락장에서만 빈 슬롯에 인버스 위기 알파를 배정한다.
  let poolForSelection = scored;
  if (cfg.inverseAsBearFallbackOnly) {
    const nonInverse = scored.filter(
      (s) => !assetsByCode.get(s.baseCode)?.spec.role.includes('inverse'),
    );
    const inverseOnly = scored.filter((s) =>
      assetsByCode.get(s.baseCode)?.spec.role.includes('inverse'),
    );
    poolForSelection = [...nonInverse, ...inverseOnly];
  }

  const rankBuffer = Math.max(0, Math.round(cfg.holdRankBuffer ?? 0));
  let selected: ScoredAsset[];
  if (rankBuffer > 0 && ctx.holdings.size > 0) {
    const heldBaseSet = new Set<string>();
    for (const [heldCode] of ctx.holdings.entries()) {
      heldBaseSet.add(heldCode);
      for (const [b1, l2] of pair2xByBase1xCode.entries()) {
        if (l2 === heldCode) heldBaseSet.add(b1);
      }
    }
    // 정방향 우선 모드에서는 인버스 보유분이 정방향 신규 상승 추세를 가로막지 않도록 정방향 보유분만 버퍼 유지
    const eligibleBufferPool = cfg.inverseAsBearFallbackOnly
      ? poolForSelection.slice(0, topN + rankBuffer).filter((s) =>
          poolForSelection.slice(0, topN).some((x) => !assetsByCode.get(x.baseCode)?.spec.role.includes('inverse'))
            ? !assetsByCode.get(s.baseCode)?.spec.role.includes('inverse')
            : true,
        )
      : poolForSelection.slice(0, topN + rankBuffer);
    const kept = eligibleBufferPool
      .filter((s) => heldBaseSet.has(s.baseCode))
      .slice(0, topN);
    const keptCodes = new Set(kept.map((k) => k.baseCode));
    const fillers = poolForSelection
      .filter((s) => !keptCodes.has(s.baseCode))
      .slice(0, topN - kept.length);
    selected = [...kept, ...fillers];
  } else {
    selected = poolForSelection.slice(0, topN);
  }
  if (selected.length === 0) {
    return {};
  }

  // 각 선택 슬롯에 균등 목표 슬롯(1 / selected.length)을 배정하고 슬롯 내부에서 목표 변동성 타기팅 수행
  const baseSlotShare = 1 / selected.length;

  const weights: Record<string, number> = {};
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];

    const pair2xCode = cfg.allowLeverageAndInverse
      ? pair2xByBase1xCode.get(item.baseCode)
      : undefined;
    const has2xToday =
      pair2xCode !== undefined &&
      assetsByCode.get(pair2xCode)?.alignedBars[ctx.dayIndex] !== null;

    // 거시 스트레스 국면에서 정방향 주식의 최대 레버리지를 1.3x로 자동 디레버리징
    const maxLevForItem =
      cfg.useMacroRegimeGuard && macroRiskOffStress && item.isRiskOnEquity ? 1.3 : 2.0;

    const interp = interpolateSpot1x2xWeights({
      targetAnnualVolPct: cfg.targetAnnualVolPct,
      realizedAnnualVolPct: item.realizedVolPct,
      allow2x: cfg.allowLeverageAndInverse,
      has2xPair: has2xToday,
      maxLeverage: maxLevForItem,
    });

    if (interp.weight1x > 1e-6) {
      weights[item.baseCode] = (weights[item.baseCode] ?? 0) + baseSlotShare * interp.weight1x;
    }
    if (has2xToday && pair2xCode && interp.weight2x > 1e-6) {
      weights[pair2xCode] = (weights[pair2xCode] ?? 0) + baseSlotShare * interp.weight2x;
    }
  }

  // 정규화: 총 비중 합계가 1.0을 초과하면 비례 축소하여 cash >= 0 보장
  let sumW = 0;
  for (const w of Object.values(weights)) sumW += w;
  if (sumW > 1.0) {
    for (const k of Object.keys(weights)) {
      weights[k] = weights[k] / sumW;
    }
  }

  return weights;
}

export function buildAxis2CrossAssetMomentumStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  baseCandidateCodes: readonly string[],
  pair2xByBase1xCode: ReadonlyMap<string, string>,
  cfg: Axis2CrossAssetMomentumParams,
): MultiAssetStrategyDefinition {
  const rebPeriod = Math.max(1, Math.round(cfg.rebalanceEveryDays));
  return {
    id,
    label,
    axis: 'axis2_momentum',
    tierScope: cfg.tierScope,
    allowsLeverageAndInverse: cfg.allowLeverageAndInverse,
    createRunner: () => {
      let stepCounter = 0;
      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const isScheduledRebalance = stepCounter % rebPeriod === 0;
        stepCounter += 1;

        // 비리밸런싱 날에도 보유 중인 종목이 단기 추세선(SMA 20) 또는 고점 대비 3*ATR Chandelier 아래로 붕괴하면 즉시 방어 회전
        if (!isScheduledRebalance) {
          let emergencyTrendBreak = false;
          const smaP = Math.max(15, Math.round(cfg.trendSmaPeriod));
          const fastExitP = Math.min(20, smaP);
          for (const [heldCode, held] of ctx.holdings.entries()) {
            const h = ctx.history(heldCode);
            const prev = h?.prevBar();
            const smaMid = h?.smaClose(smaP) ?? null;
            const smaFast = h?.smaClose(fastExitP) ?? null;
            const atr14 = h?.atr(14) ?? null;
            if (!prev) continue;
            const brokeMid = smaMid !== null && prev.close < smaMid * 0.99;
            const brokeFast = smaFast !== null && prev.close < smaFast * 0.985;
            const brokeChand =
              atr14 !== null && prev.close < held.highestCloseSinceEntry - 3.0 * atr14;
            if (brokeMid || (brokeFast && brokeChand)) {
              emergencyTrendBreak = true;
              break;
            }
          }
          if (!emergencyTrendBreak) {
            return { openTargetWeights: null };
          }
        }

        const weights = computeAxis2TargetWeightsAtMorning({
          ctx,
          assetsByCode,
          baseCandidateCodes,
          pair2xByBase1xCode,
          cfg,
        });

        return {
          openTargetWeights: weights,
          rebalanceBandAbs: cfg.rebalanceBandAbs,
        };
      };
    },
  };
}

// ============================================================================
// 5. Axis 3: Oversold Dip Mean-Reversion (RSI(2) / IBS) & Drift Strategies
// ============================================================================

export interface Axis3MeanReversionParams {
  readonly rsiPeriod: number; // 기본 2
  readonly rsiEntryMax: number; // 기본 10 (또는 12)
  readonly ibsEntryMax: number; // 기본 0.20
  readonly rsiExitMin: number; // 기본 65
  readonly maxHoldDays: number; // 기본 5
  readonly longTermSmaFilter: number | null; // 기본 200 (장기 상승장 내 급락 매수) 또는 null
  readonly maxPositions: number; // 기본 2
  readonly tierScope: AlphaUniverseTier | 'AB';
  readonly allowLeverage: boolean;
}

export function computeAxis3MeanReversionSignalsAtMorning(params: {
  ctx: MorningDecisionContext;
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  baseCandidateCodes: readonly string[];
  pair2xByBase1xCode: ReadonlyMap<string, string>;
  cfg: Axis3MeanReversionParams;
  /**
   * 다중 슬리브 앙상블 격리용: 이 슬리브 자신이 진입한 가상 보유 상태(`code -> entryDayIndex`).
   * 지정 시 `ctx.holdings`(타 슬리브 보유분 포함)를 읽지 않아 슬리브 간 상태 오염을 100% 차단한다.
   */
  isolatedSleeveHoldings?: ReadonlyMap<string, number>;
}): {
  keepCodes: Set<string>;
  newEntryCodes: string[];
} {
  const {
    ctx,
    assetsByCode,
    baseCandidateCodes,
    pair2xByBase1xCode,
    cfg,
    isolatedSleeveHoldings,
  } = params;
  const rsiP = Math.max(2, Math.round(cfg.rsiPeriod));
  const maxHold = Math.max(1, Math.round(cfg.maxHoldDays));
  const maxPos = Math.max(1, Math.round(cfg.maxPositions));

  const keepCodes = new Set<string>();
  const heldEntries: Array<[string, number]> = isolatedSleeveHoldings
    ? [...isolatedSleeveHoldings.entries()].map(([code, entryIdx]) => [
        code,
        Math.max(0, ctx.dayIndex - entryIdx),
      ])
    : [...ctx.holdings.entries()].map(([code, held]) => [code, held.holdingTradingDays]);

  for (const [heldCode, holdingTradingDays] of heldEntries) {
    if (holdingTradingDays >= maxHold) continue;
    const h = ctx.history(heldCode);
    const prev = h?.prevBar();
    const prev2 = h && h.endExclusive >= 2 ? h.barAt(h.endExclusive - 2) : null;
    const rsiVal = h?.rsi(rsiP) ?? null;
    if (!prev || rsiVal === null) {
      keepCodes.add(heldCode);
      continue;
    }
    // 반등 확인 청산: T-1 종가가 T-2 고가를 돌파했거나 RSI(2) >= rsiExitMin 회복 시 Open[T] 익절/청산
    const bouncedAbovePrevHigh = prev2 !== null && prev.close > prev2.high;
    if (rsiVal >= cfg.rsiExitMin || bouncedAbovePrevHigh) {
      continue; // 청산
    }
    keepCodes.add(heldCode);
  }

  if (keepCodes.size >= maxPos) {
    return { keepCodes, newEntryCodes: [] };
  }

  interface DipCandidate {
    execCode: string;
    oversoldSeverity: number;
  }
  const cands: DipCandidate[] = [];

  for (const baseCode of baseCandidateCodes) {
    const series = assetsByCode.get(baseCode);
    if (!series) continue;
    const { spec } = series;
    if (spec.leverageMultiple !== 1 || spec.role.includes('inverse')) continue;
    // 채권은 단기 급락 평균회귀 변동폭이 너무 작아 제외 (주식·금·환율만 대상)
    if (spec.role === 'bond_1x') continue;

    const h = ctx.history(baseCode);
    if (!h) continue;
    const prev = h.prevBar();
    const rsiVal = h.rsi(rsiP);
    const ibsVal = h.prevIbs();
    const ret3 = h.returnPct(3);
    if (!prev || rsiVal === null || ibsVal === null || ret3 === null) continue;

    if (cfg.longTermSmaFilter !== null) {
      const ltSma = h.smaClose(Math.max(20, Math.round(cfg.longTermSmaFilter)));
      if (ltSma === null || prev.close < ltSma * 0.94) continue;
    }

    if (rsiVal <= cfg.rsiEntryMax && ibsVal <= cfg.ibsEntryMax && ret3 <= -1.5) {
      const pair2x = cfg.allowLeverage ? pair2xByBase1xCode.get(baseCode) : undefined;
      const use2x =
        pair2x !== undefined &&
        assetsByCode.get(pair2x)?.alignedBars[ctx.dayIndex] !== null &&
        (ctx.macro.vixLatest === null || ctx.macro.vixLatest.value < 32);
      const execCode = use2x && pair2x ? pair2x : baseCode;
      if (keepCodes.has(execCode) || keepCodes.has(baseCode)) continue;

      const severity = (cfg.rsiEntryMax - rsiVal) + Math.abs(ret3) * 2 + (cfg.ibsEntryMax - ibsVal) * 10;
      cands.push({ execCode, oversoldSeverity: severity });
    }
  }

  cands.sort((a, b) => b.oversoldSeverity - a.oversoldSeverity);
  const needed = Math.max(0, maxPos - keepCodes.size);
  const newEntryCodes = cands.slice(0, needed).map((c) => c.execCode);

  return { keepCodes, newEntryCodes };
}

export function buildAxis3OversoldMeanReversionStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  baseCandidateCodes: readonly string[],
  pair2xByBase1xCode: ReadonlyMap<string, string>,
  cfg: Axis3MeanReversionParams,
): MultiAssetStrategyDefinition {
  const maxPos = Math.max(1, Math.round(cfg.maxPositions));
  return {
    id,
    label,
    axis: 'axis3_reversion',
    tierScope: cfg.tierScope,
    allowsLeverageAndInverse: cfg.allowLeverage,
    createRunner: () => {
      // 슬리브 전용 독립 보유 상태 (타 슬리브의 ctx.holdings 오염 원천 차단!)
      const ownSleeveHoldings = new Map<string, number>(); // code -> entryDayIndex
      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const { keepCodes, newEntryCodes } = computeAxis3MeanReversionSignalsAtMorning({
          ctx,
          assetsByCode,
          baseCandidateCodes,
          pair2xByBase1xCode,
          cfg,
          isolatedSleeveHoldings: ownSleeveHoldings,
        });

        for (const existingCode of [...ownSleeveHoldings.keys()]) {
          if (!keepCodes.has(existingCode)) {
            ownSleeveHoldings.delete(existingCode);
          }
        }
        for (const newCode of newEntryCodes) {
          if (!ownSleeveHoldings.has(newCode)) {
            ownSleeveHoldings.set(newCode, ctx.dayIndex);
          }
        }

        const activeCodes = [...keepCodes, ...newEntryCodes];
        const slotW = 1 / maxPos;
        const weights: Record<string, number> = {};
        for (const c of activeCodes) {
          weights[c] = slotW;
        }
        return {
          openTargetWeights: weights,
          rebalanceBandAbs: 0.08,
        };
      };
    },
  };
}

/** 축 3 보조: 일간 장중 드리프트(`Open[T]` 매수 -> `Close[T]` 매도) 현실 마찰 실험용 전략. */
export function buildAxis3DailyIntradayDriftStrategy(
  id: string,
  label: string,
  code: string,
  trendSmaPeriod: number | null = 60,
): MultiAssetStrategyDefinition {
  return {
    id,
    label,
    axis: 'axis3_reversion',
    tierScope: 'A',
    allowsLeverageAndInverse: code === '122630',
    createRunner: () => (ctx: MorningDecisionContext): MorningExecutionPlan => {
      if (trendSmaPeriod !== null) {
        const h = ctx.history(code);
        const prev = h?.prevBar();
        const sma = h?.smaClose(trendSmaPeriod) ?? null;
        if (!prev || sma === null || prev.close <= sma) {
          return { openTargetWeights: {} };
        }
      }
      return {
        openTargetWeights: { [code]: 1.0 },
        exitOpenBuysAtSameDayClose: true,
      };
    },
  };
}

// ============================================================================
// 6. Axis 4: Orthogonal Multi-Sleeve Ensemble (Single Spot Cash Account)
// ============================================================================

export interface Axis4EnsembleParams {
  /** 슬리브 1 (크로스 에셋 위험조정 모멘텀 + 변동성 타기팅) 기본 비중 (예: 0.65). */
  readonly momentumSleeveWeight: number;
  /** 슬리브 2 (양방향 다일 추세 돌파) 기본 비중 (예: 0.25). */
  readonly breakoutSleeveWeight: number;
  /** 슬리브 3 (단기 과매도 평균회귀 + 유휴현금 오버레이) 기본 비중 (예: 0.10). */
  readonly reversionSleeveWeight: number;
  /** 슬리브 1/2 유휴 현금이 있을 때 과매도 급락 반등 슬리브가 최대 추가 활용할 수 있는 오버레이 한도 (예: 0.15). */
  readonly opportunisticCashDipCap?: number;
  /** 핵심 공유 자유도 (최대 5개 표준 파라미터): */
  readonly fastMomLookback: number; // 기본 20
  readonly midTrendLookback: number; // 기본 60
  readonly targetAnnualVolPct: number; // 기본 34
  readonly breakoutK: number; // 기본 0.5
  readonly rsi2EntryMax: number; // 기본 10
  readonly topNMomentum: number; // 기본 2
  readonly rebalanceEveryDays: number; // 기본 5
  readonly useRollingInverseVolWeights?: boolean; // T-1 롤링 역변동성 슬리브 가중치 여부
  readonly useDonchianBreakoutSleeve?: boolean; // true면 슬리브 2에 채널 돌파 사용, 기본 false면 전술적 Top-1 고속 추세 돌파 리더 사용
  readonly inverseAsBearFallbackOnly?: boolean; // 미지정 시 Tier AB는 true(정방향 우선), 순수 거시 Tier A는 false(양방향 대칭)
  readonly tierScope: AlphaUniverseTier | 'AB';
  readonly allowLeverageAndInverse: boolean;
}

/**
 * 축 4: 단일 현물계좌(`cash >= 0`) 직교 다중 슬리브 앙상블 전략 생성기.
 * - 슬리브 1 (다중주기 20/60/120 분산형 크로스 에셋 듀얼 모멘텀 + 1x/2x 변동성 타기팅): 중장기 다중자산 안정적 코어 추세
 * - 슬리브 2 (양방향 고속 추세 리더 / 채널 돌파 가속 슬리브 + Chandelier 3*ATR 트레일링): 최강 추세 집중 및 하락장 인버스2X/환율 빠른 전환
 * - 슬리브 3 (극단 과매도 `RSI(2)`/`IBS` 급락 리버설 + 유휴현금 오버레이): 박스권·급락 반등 장세에서 음(-) 상관 수익 보강
 */
export function buildAxis4OrthogonalEnsembleStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  candidateCodes: readonly string[],
  pair2xByBase1xCode: ReadonlyMap<string, string>,
  params: Axis4EnsembleParams,
): MultiAssetStrategyDefinition {
  const bearFallback = params.inverseAsBearFallbackOnly ?? (params.tierScope === 'AB');
  const momDef = buildAxis2CrossAssetMomentumStrategy(
    `${id}_s1_mom`,
    'Sleeve 1 Multi-Horizon Diversified Momentum',
    assetsByCode,
    candidateCodes,
    pair2xByBase1xCode,
    {
      fastLookback: params.fastMomLookback,
      midLookback: params.midTrendLookback,
      slowLookback: Math.round(params.midTrendLookback * 2),
      slowWeight: 0.2,
      trendSmaPeriod: params.midTrendLookback,
      volLookback: params.fastMomLookback,
      targetAnnualVolPct: params.targetAnnualVolPct,
      topN: Math.max(2, params.topNMomentum),
      rebalanceEveryDays: params.rebalanceEveryDays,
      rebalanceBandAbs: 0.06,
      holdRankBuffer: 1,
      inverseAsBearFallbackOnly: bearFallback,
      useDownsideSortino: true,
      useMacroRegimeGuard: true,
      tierScope: params.tierScope,
      allowLeverageAndInverse: params.allowLeverageAndInverse,
    },
  );

  const channelDays = Math.max(8, Math.round(params.fastMomLookback * 2 * params.breakoutK));
  const brkDef = params.useDonchianBreakoutSleeve
    ? buildAxis1DonchianTrendStrategy(
        `${id}_s2_brk_donchian`,
        'Sleeve 2 Bi-Directional Channel Breakout',
        assetsByCode,
        candidateCodes,
        pair2xByBase1xCode,
        {
          entryChannelDays: channelDays,
          regimeSmaPeriod: params.midTrendLookback,
          exitSmaPeriod: Math.max(10, Math.round(params.fastMomLookback)),
          chandelierAtrMult: 3.0,
          targetAnnualVolPct: params.targetAnnualVolPct,
          maxSlots: Math.max(1, params.topNMomentum),
          tierScope: params.tierScope,
          allowLeverageAndInverse: params.allowLeverageAndInverse,
        },
      )
    : buildAxis2CrossAssetMomentumStrategy(
        `${id}_s2_brk_tactical_leader`,
        'Sleeve 2 Bi-Directional Tactical Leader Breakout',
        assetsByCode,
        candidateCodes,
        pair2xByBase1xCode,
        {
          fastLookback: Math.max(8, Math.round(params.fastMomLookback * 2 * params.breakoutK)),
          midLookback: params.midTrendLookback,
          slowLookback: Math.round(params.midTrendLookback * 2),
          slowWeight: 0,
          trendSmaPeriod: params.midTrendLookback,
          volLookback: params.fastMomLookback,
          targetAnnualVolPct: params.targetAnnualVolPct,
          topN: 1,
          rebalanceEveryDays: params.rebalanceEveryDays,
          rebalanceBandAbs: 0.07,
          holdRankBuffer: 1,
          inverseAsBearFallbackOnly: bearFallback,
          useDownsideSortino: true,
          useMacroRegimeGuard: true,
          tierScope: params.tierScope,
          allowLeverageAndInverse: params.allowLeverageAndInverse,
        },
      );

  const mrDef = buildAxis3OversoldMeanReversionStrategy(
    `${id}_s3_mr`,
    'Sleeve 3 Oversold RSI(2)/IBS Dip Reversion',
    assetsByCode,
    candidateCodes,
    pair2xByBase1xCode,
    {
      rsiPeriod: 2,
      rsiEntryMax: params.rsi2EntryMax,
      ibsEntryMax: 0.2,
      rsiExitMin: 65,
      maxHoldDays: 5,
      longTermSmaFilter: 180,
      maxPositions: 2,
      tierScope: params.tierScope,
      allowLeverage: params.allowLeverageAndInverse,
    },
  );

  return {
    id,
    label,
    axis: 'axis4_ensemble',
    tierScope: params.tierScope,
    allowsLeverageAndInverse: params.allowLeverageAndInverse,
    createRunner: () => {
      const runMom = momDef.createRunner();
      const runBrk = brkDef.createRunner();
      const runMr = mrDef.createRunner();

      let latestMomW: Record<string, number> = {};
      let latestBrkW: Record<string, number> = {};
      let latestMrW: Record<string, number> = {};

      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const filterHoldingsForSleeve = (
          sleeveWeights: Readonly<Record<string, number>>,
        ): MorningDecisionContext => {
          const filtered = new Map(
            [...ctx.holdings.entries()].filter(([code]) => (sleeveWeights[code] ?? 0) > 1e-6),
          );
          return { ...ctx, holdings: filtered };
        };

        const pMom = runMom(filterHoldingsForSleeve(latestMomW));
        const pBrk = runBrk(filterHoldingsForSleeve(latestBrkW));
        const pMr = runMr(filterHoldingsForSleeve(latestMrW));

        let anyUpdated = false;
        if (pMom.openTargetWeights !== null) {
          latestMomW = { ...pMom.openTargetWeights };
          anyUpdated = true;
        }
        if (pBrk.openTargetWeights !== null) {
          latestBrkW = { ...pBrk.openTargetWeights };
          anyUpdated = true;
        }
        const prevMrCount = Object.keys(latestMrW).length;
        if (pMr.openTargetWeights !== null) {
          const nextMrCount = Object.keys(pMr.openTargetWeights).length;
          if (nextMrCount !== prevMrCount || nextMrCount > 0) {
            anyUpdated = true;
          }
          latestMrW = { ...pMr.openTargetWeights };
        }

        if (!anyUpdated) {
          return { openTargetWeights: null };
        }

        // T-1 롤링 역변동성 가중치 또는 고정 표준 가중치 결정
        let wMom = params.momentumSleeveWeight;
        let wBrk = params.breakoutSleeveWeight;
        let wMr = params.reversionSleeveWeight;
        if (params.useRollingInverseVolWeights) {
          const kospiVol = ctx.history('069500')?.realizedAnnualVolPct(60) ?? 18;
          const highVolRatio = clampNumber(kospiVol / 18.0, 0.75, 1.45);
          const rawMom = params.momentumSleeveWeight / highVolRatio;
          const rawBrk = params.breakoutSleeveWeight * Math.sqrt(highVolRatio);
          const rawMr = params.reversionSleeveWeight * highVolRatio;
          const s = rawMom + rawBrk + rawMr;
          if (s > 0) {
            wMom = rawMom / s;
            wBrk = rawBrk / s;
            wMr = rawMr / s;
          }
        }

        const combined: Record<string, number> = {};
        let usedTrendWeight = 0;

        for (const [c, w] of Object.entries(latestMomW)) {
          const contrib = wMom * w;
          if (contrib > 1e-6) {
            combined[c] = (combined[c] ?? 0) + contrib;
            usedTrendWeight += contrib;
          }
        }
        for (const [c, w] of Object.entries(latestBrkW)) {
          const contrib = wBrk * w;
          if (contrib > 1e-6) {
            combined[c] = (combined[c] ?? 0) + contrib;
            usedTrendWeight += contrib;
          }
        }

        // 모멘텀+돌파 슬리브가 디레버리징해 남긴 유휴 현금이 있을 때 급락 평균회귀 오버레이 활용
        const unusedTrendCash = Math.max(0, wMom + wBrk - usedTrendWeight);
        const extraDipBudget = Math.min(params.opportunisticCashDipCap ?? 0.15, unusedTrendCash);
        const mrEntries = Object.entries(latestMrW).filter(([, w]) => w > 1e-6);
        if (mrEntries.length > 0) {
          const effectiveMrBudget = wMr + extraDipBudget;
          let mrRawSum = 0;
          for (const [, w] of mrEntries) mrRawSum += w;
          const scale = mrRawSum > 1.0 ? 1 / mrRawSum : 1.0;
          for (const [c, w] of mrEntries) {
            combined[c] = (combined[c] ?? 0) + effectiveMrBudget * w * scale;
          }
        }

        return {
          openTargetWeights: combined,
          rebalanceBandAbs: 0.06,
        };
      };
    },
  };
}

// ============================================================================
// 7. Stage 3: Zero-Snooping Extended Dataset Loader & Pure Canonical Strategies
//    (<= 4 Standard Textbook Parameters, Zero Hand-Crafted Magic Constants)
// ============================================================================

export interface LoadedStage3ResearchDataset {
  readonly manifest: Stage3ExtendedManifest;
  readonly calendarDates: readonly string[];
  readonly macro: MacroSeriesMap;
  readonly allAssetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  /** KRX 마스터 전수 점검 통과 비-머니마켓 ETF 전체 코드 목록. */
  readonly allMasterEtfCodes: readonly string[];
  /**
   * 연금저축펀드 적격 비파생 실물 현물 `1x` ETF 코드 목록
   * (레버리지·인버스·머니마켓 및 `선물`·`합성` 명칭 파생형 `1x` ETF 12종을 제외한 순수 실물 현물 `1x` 98종, `411060 ACE KRX금현물` 포함).
   */
  readonly pensionEligibleMasterEtfCodes: readonly string[];
  /** 연금저축 적격 유니버스에서 제외된 선물·합성 파생형 `1x` ETF 코드 목록 (12종). */
  readonly excludedDerivative1xEtfCodes: readonly string[];
  /** 순수 거시(Tier A) 비-머니마켓 ETF 코드 목록. */
  readonly tierAMasterEtfCodes: readonly string[];
  /** 머니마켓·단기금리(KOFR/CD금리) 참고 ETF 코드 목록. */
  readonly cashParkingEtfCodes: readonly string[];
  /** 2022년(2022-01-03..2022-12-29) 연간 중앙값 거래대금 상위 30개 국내 대형 보통주 (합병 소멸주 포함). */
  readonly top30Stock2022MedianCodes: readonly string[];
  /** 2022년 연간 중앙값 거래대금 상위 35개 국내 대형 보통주. */
  readonly top35Stock2022MedianCodes: readonly string[];
  /** 2022년 연간 중앙값 거래대금 상위 40개 국내 대형 보통주 (합병 소멸주 포함). */
  readonly top40Stock2022MedianCodes: readonly string[];
  /** 2022년 연간 중앙값 거래대금 상위 45개 국내 대형 보통주 (#42 셀트리온헬스케어 포함). */
  readonly top45Stock2022MedianCodes: readonly string[];
  /** 동결된 2022년 보통주 전체 코드 목록 (#42 셀트리온헬스케어, #85 메리츠화재, #86 메리츠증권 포함 46종). */
  readonly allFrozenStock2022Codes: readonly string[];
  /** 2022년 연간 일평균 거래대금 상위 30개 국내 대형 보통주 (합병 소멸주 포함). */
  readonly top30Stock2022MeanCodes: readonly string[];
  /** 2022년 연간 일평균 거래대금 상위 40개 국내 대형 보통주 (합병 소멸주 포함). */
  readonly top40Stock2022MeanCodes: readonly string[];
  /** 2022년 상위 대형주 중 2023~2026 사이 흡수합병·상장폐지로 중도 소멸한 종목 목록. */
  readonly mergedOrDelistedStockEntries: readonly Stage3SymbolManifestEntry[];
}

export function loadStage3ExtendedResearchDataset(
  cacheDir: string,
): LoadedStage3ResearchDataset {
  const manifestRaw = readFileSync(join(cacheDir, 'manifest-stage3.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as Stage3ExtendedManifest;

  const macroAbs = join(cacheDir, manifest.macroFile.fileRelPath);
  const macroRaw = readFileSync(macroAbs, 'utf8');
  if (sha256Hex(macroRaw) !== manifest.macroFile.sha256) {
    throw new Error('macro.json SHA-256 무결성 검증에 실패했습니다.');
  }
  const macro = (JSON.parse(macroRaw) as { series: MacroSeriesMap }).series;

  const etfCensusRaw = readFileSync(
    join(cacheDir, manifest.etfMasterCensusSummary.censusFileRelPath),
    'utf8',
  );
  if (sha256Hex(etfCensusRaw) !== manifest.etfMasterCensusSummary.censusSha256) {
    throw new Error('etf-master-census.json SHA-256 무결성 검증에 실패했습니다.');
  }
  const stockCensusRaw = readFileSync(
    join(cacheDir, manifest.stock2022CensusSummary.censusFileRelPath),
    'utf8',
  );
  if (sha256Hex(stockCensusRaw) !== manifest.stock2022CensusSummary.censusSha256) {
    throw new Error('stock-2022-census.json SHA-256 무결성 검증에 실패했습니다.');
  }

  const rawPayloads = new Map<
    string,
    { entry: Stage3SymbolManifestEntry; payload: FrozenSymbolPayload }
  >();
  for (const entry of manifest.symbols) {
    const absPath = join(cacheDir, entry.fileRelPath);
    const raw = readFileSync(absPath, 'utf8');
    if (sha256Hex(raw) !== entry.sha256) {
      throw new Error(`종목 ${entry.code} 캐시 파일 SHA-256 불일치!`);
    }
    rawPayloads.set(entry.code, {
      entry,
      payload: JSON.parse(raw) as FrozenSymbolPayload,
    });
  }

  const master069500 = rawPayloads.get('069500');
  if (!master069500 || master069500.payload.bars.length === 0) {
    throw new Error('마스터 달력 기준 종목(069500) 캐시 누락');
  }
  const calendarDates = master069500.payload.bars.map((b) => b.date);
  const dateToIdx = new Map<string, number>();
  calendarDates.forEach((d, i) => dateToIdx.set(d, i));

  const allAssetsByCode = new Map<string, AlignedAssetSeries>();
  for (const [code, { entry, payload }] of rawPayloads.entries()) {
    if (payload.bars.length === 0) continue;
    const aligned: (ResearchDailyBar | null)[] = new Array(calendarDates.length).fill(null);
    for (const b of payload.bars) {
      const idx = dateToIdx.get(b.date);
      if (idx !== undefined) {
        aligned[idx] = {
          date: b.date,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
          tradingValue: b.tradingValue,
        };
      }
    }
    const normalizedStage3Spec: Stage3SymbolManifestEntry =
      entry.instrumentKind === 'stock'
        ? entry
        : {
            ...entry,
            ...classifyKrxEtfFromMaster(entry.code, entry.actualName || entry.expectedName),
          };
    allAssetsByCode.set(code, {
      spec: normalizedStage3Spec,
      actualName: entry.actualName,
      firstBarDate: entry.firstBarDate ?? payload.bars[0].date,
      lastBarDate: entry.lastBarDate ?? payload.bars[payload.bars.length - 1].date,
      median2022TradingValueWon: entry.median2022TradingValueWon,
      mean2022TradingValueWon: entry.mean2022TradingValueWon,
      rank2022StockMedianTv: entry.rank2022StockMedianTv,
      rank2022StockMeanTv: entry.rank2022StockMeanTv,
      delistedOrMergedBeforeEnd: entry.delistedOrMergedBeforeEnd,
      median2023TradingValueWon: entry.median2023TradingValueWon,
      mean2023TradingValueWon: entry.mean2023TradingValueWon,
      warmupBarsBefore2023: entry.warmupBarsBefore2023,
      warmupBarsBefore2024: entry.warmupBarsBefore2024,
      alignedBars: aligned,
    });
  }

  const normalizedStage3Symbols: Stage3SymbolManifestEntry[] = manifest.symbols.map((s) =>
    s.instrumentKind === 'stock'
      ? s
      : {
          ...s,
          ...classifyKrxEtfFromMaster(s.code, s.actualName || s.expectedName),
        },
  );

  const etfEntries = normalizedStage3Symbols.filter(
    (s) => s.instrumentKind !== 'stock' && s.eligibleDateRange,
  );
  const allMasterEtfCodes = etfEntries
    .filter((s) => s.role !== 'cash_parking_1x')
    .map((s) => s.code);
  const pensionEligibleMasterEtfCodes = etfEntries
    .filter((s) => s.pensionSavingsEligible === true)
    .map((s) => s.code);
  const excludedDerivative1xEtfCodes = etfEntries
    .filter(
      (s) =>
        s.role !== 'cash_parking_1x' &&
        s.leverageMultiple === 1 &&
        !s.role.includes('inverse') &&
        s.pensionSavingsEligible !== true,
    )
    .map((s) => s.code);
  const tierAMasterEtfCodes = etfEntries
    .filter((s) => s.tier === 'A' && s.role !== 'cash_parking_1x')
    .map((s) => s.code);
  const cashParkingEtfCodes = etfEntries
    .filter((s) => s.role === 'cash_parking_1x')
    .map((s) => s.code);

  const stockEntries = normalizedStage3Symbols.filter((s) => s.instrumentKind === 'stock');
  const byMed22 = stockEntries
    .filter((s) => s.rank2022StockMedianTv !== null)
    .sort((a, b) => a.rank2022StockMedianTv! - b.rank2022StockMedianTv!);
  const byMean22 = stockEntries
    .filter((s) => s.rank2022StockMeanTv !== null)
    .sort((a, b) => a.rank2022StockMeanTv! - b.rank2022StockMeanTv!);

  return {
    manifest: {
      ...manifest,
      symbols: normalizedStage3Symbols,
    },
    calendarDates,
    macro,
    allAssetsByCode,
    allMasterEtfCodes,
    pensionEligibleMasterEtfCodes,
    excludedDerivative1xEtfCodes,
    tierAMasterEtfCodes,
    cashParkingEtfCodes,
    top30Stock2022MedianCodes: byMed22
      .filter((s) => s.rank2022StockMedianTv! <= 30)
      .map((s) => s.code),
    top35Stock2022MedianCodes: byMed22
      .filter((s) => s.rank2022StockMedianTv! <= 35)
      .map((s) => s.code),
    top40Stock2022MedianCodes: byMed22
      .filter((s) => s.rank2022StockMedianTv! <= 40)
      .map((s) => s.code),
    top45Stock2022MedianCodes: byMed22
      .filter((s) => s.rank2022StockMedianTv! <= 45)
      .map((s) => s.code),
    allFrozenStock2022Codes: byMed22.map((s) => s.code),
    top30Stock2022MeanCodes: byMean22
      .filter((s) => s.rank2022StockMeanTv! <= 30)
      .map((s) => s.code),
    top40Stock2022MeanCodes: byMean22
      .filter((s) => s.rank2022StockMeanTv! <= 40)
      .map((s) => s.code),
    mergedOrDelistedStockEntries: stockEntries.filter((s) => s.delistedOrMergedBeforeEnd),
  };
}

/**
 * 실험 A: 무스누핑(Zero-Snooping) KRX ETF 마스터 전수 기반 `T-1` 롤링 유동성 + 동적 기초지수 클러스터 중복 제거 표준 모멘텀.
 *
 * 자유도 제약 (표준 파라미터 <= 4개, 수작업 매직 넘버 0개):
 * 1. `baseLookbackDays` (표준 `20`일 -> `[L, 3L, 6L] = [20, 60, 120]` 1/3 균등 가중 수익률 ÷ `L`일 실현변동성)
 * 2. `trendSmaDays` (표준 `60`일 또는 `120`일 절대 추세 필터: `Close[T-1] > SMA[T-1]` & `평균수익률 > 0`)
 * 3. `topN` (표준 `2` 또는 `3`종목 슬롯)
 * 4. `rebalanceEveryDays` (표준 `5`일 주간 또는 `10`일 격주 정기 리밸런싱 전용)
 */
export interface ZeroSnoopingMasterEtfMomentumParams {
  readonly baseLookbackDays: number; // 표준 20
  readonly trendSmaDays: number; // 표준 60 또는 120
  readonly topN: number; // 표준 2 또는 3
  readonly rebalanceEveryDays: number; // 표준 5 또는 10
  /** 매 시점 T-1 60거래일 중앙값 거래대금 하한 (10억 / 20억 / 30억 / 50억 / 100억 연속 스윕). */
  readonly rolling60dMinAdvWon: number;
  readonly tierScope: 'A' | 'AB';
  /** 1x 전용(false) vs T-1 고유동성 1x/2x 변동성 타기팅 + 하락장 방어 자산 허용(true). */
  readonly allowLeverageAndInverse: boolean;
  /** allowLeverageAndInverse === true 일 때 표준 목표 변동성 (예: 30 또는 35; 1x 전용에서는 미사용). */
  readonly targetAnnualVolPct?: number;
  /** 선택된 자산 수가 topN 미만일 때 빈 슬롯을 현금으로 둘지(false, 기본 1/topN 고정 슬롯) 선택 자산에 재분배할지(true, 1/K). */
  readonly concentrateAvailableWinners?: boolean;
  /**
   * 추가 자유도 0개 표준 보호 청산: 이미 정의된 단기 주기 `L`(`baseLookbackDays`, 예: 20일)의 `SMA(L)`을 함께 사용해
   * 진입 시 `Close > SMA(L) && Close > SMA(trendSmaDays)`를 요구하고, 비리밸런싱 날에도 보유 종목이 `Close < SMA(L)`로 이탈하면
   * 익일 시가에 해당 종목만 현금으로 즉시 청산할지 여부 (매직 배수 0.99/0.985 일절 없음).
   */
  readonly useFastSmaProtectiveExit?: boolean;
  /** 리밸런싱 요일·위상 민감도 감사용 오프셋 (`0 .. rebalanceEveryDays - 1`, 기본값 `0`, 전략 튜닝 파라미터 아님). */
  readonly rebalancePhaseOffset?: number;
}

export function buildZeroSnoopingMasterEtfMomentumStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  masterEtfCodes: readonly string[],
  cfg: ZeroSnoopingMasterEtfMomentumParams,
): MultiAssetStrategyDefinition {
  const L = Math.max(5, Math.round(cfg.baseLookbackDays));
  const smaP = Math.max(15, Math.round(cfg.trendSmaDays));
  const topN = Math.max(1, Math.round(cfg.topN));
  const rebDays = Math.max(1, Math.round(cfg.rebalanceEveryDays));
  const phaseOffset = ((Math.round(cfg.rebalancePhaseOffset ?? 0) % rebDays) + rebDays) % rebDays;
  const minAdv60 = Math.max(0, cfg.rolling60dMinAdvWon);

  return {
    id,
    label,
    axis: 'expA_etf_master',
    tierScope: cfg.tierScope,
    allowsLeverageAndInverse: cfg.allowLeverageAndInverse,
    createRunner: () => {
      let stepCounter = 0;
      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const isRebalance = stepCounter % rebDays === phaseOffset;
        stepCounter += 1;
        if (!isRebalance) {
          if (cfg.useFastSmaProtectiveExit && ctx.holdings.size > 0) {
            const exits: string[] = [];
            for (const [heldCode] of ctx.holdings.entries()) {
              const h = ctx.history(heldCode);
              const prev = h?.prevBar();
              const smaFast = h?.smaClose(L) ?? null;
              if (prev && smaFast !== null && prev.close < smaFast) {
                exits.push(heldCode);
              }
            }
            if (exits.length > 0) {
              return { openTargetWeights: null, explicitExitAtOpenCodes: exits };
            }
          }
          return { openTargetWeights: null };
        }

        // 1) T-1 60일 중앙값 거래대금 >= minAdv60 통과 종목만 추출 후,
        //    동일 기초지수 클러스터(duplicateBenchmarkGroup) 내 T-1 최고 유동성 대표 1종만 동적 선택
        const best1xByCluster = new Map<string, { code: string; adv60: number }>();
        const best2xByFamily = new Map<string, { code: string; adv60: number }>();

        for (const code of masterEtfCodes) {
          const series = assetsByCode.get(code);
          if (!series) continue;
          const { spec } = series;
          if (spec.role === 'cash_parking_1x' || spec.instrumentKind === 'stock') continue;
          if (cfg.tierScope === 'A' && spec.tier !== 'A') continue;

          const h = ctx.history(code);
          const adv60 = h?.medianTradingValue(60) ?? null;
          if (adv60 === null || adv60 < minAdv60) continue;

          if (Math.abs(spec.leverageMultiple) === 1) {
            if (!cfg.allowLeverageAndInverse && spec.role.includes('inverse')) continue;
            const prevBest = best1xByCluster.get(spec.duplicateBenchmarkGroup);
            if (!prevBest || adv60 > prevBest.adv60) {
              best1xByCluster.set(spec.duplicateBenchmarkGroup, { code, adv60 });
            }
          } else if (cfg.allowLeverageAndInverse && Math.abs(spec.leverageMultiple) === 2) {
            if (spec.leveragePairFamily) {
              const prev2x = best2xByFamily.get(spec.leveragePairFamily);
              if (!prev2x || adv60 > prev2x.adv60) {
                best2xByFamily.set(spec.leveragePairFamily, { code, adv60 });
              }
            } else {
              // 1x 쌍이 없는 단독 -2x (예: 달러인버스2X)
              const prevBest = best1xByCluster.get(spec.duplicateBenchmarkGroup);
              if (!prevBest || adv60 > prevBest.adv60) {
                best1xByCluster.set(spec.duplicateBenchmarkGroup, { code, adv60 });
              }
            }
          }
        }

        const kospiH = ctx.history('069500');
        const kospiPrev = kospiH?.prevBar()?.close ?? null;
        const kospiSma = kospiH?.smaClose(smaP) ?? null;
        const kospiBear =
          kospiPrev !== null && kospiSma !== null && kospiPrev < kospiSma;

        interface ClusterScore {
          code: string;
          score: number;
          volPct: number;
          isInverse: boolean;
          pairFamily: string | null;
        }
        const longWinners: ClusterScore[] = [];
        const inverseWinners: ClusterScore[] = [];

        for (const { code } of best1xByCluster.values()) {
          const series = assetsByCode.get(code)!;
          const isInverse = series.spec.role.includes('inverse');
          if (isInverse && !kospiBear) continue;

          const h = ctx.history(code);
          if (!h) continue;
          const prev = h.prevBar();
          const sma = h.smaClose(smaP);
          const smaFast = cfg.useFastSmaProtectiveExit ? h.smaClose(L) : sma;
          const r1 = h.returnPct(L);
          const r3 = h.returnPct(3 * L);
          const r6 = h.returnPct(6 * L);
          const vol = h.realizedAnnualVolPct(L);
          if (
            !prev ||
            sma === null ||
            smaFast === null ||
            r1 === null ||
            r3 === null ||
            r6 === null ||
            vol === null ||
            vol <= 0.5
          ) {
            continue;
          }

          const blended = (r1 + r3 + r6) / 3;
          if (prev.close <= sma || prev.close <= smaFast || blended <= 0) continue;

          const score = blended / vol;
          const item: ClusterScore = {
            code,
            score,
            volPct: vol,
            isInverse,
            pairFamily: series.spec.leveragePairFamily,
          };
          if (isInverse) inverseWinners.push(item);
          else longWinners.push(item);
        }

        longWinners.sort((a, b) => b.score - a.score);
        inverseWinners.sort((a, b) => b.score - a.score);

        // 정방향/안전자산(주식·금·달러·채권) 상승 추세 우선 배정 후 빈 슬롯에만 하락장 인버스 폴백
        const selected = [
          ...longWinners.slice(0, topN),
          ...inverseWinners.slice(0, Math.max(0, topN - longWinners.length)),
        ].slice(0, topN);

        if (selected.length === 0) {
          return { openTargetWeights: {}, rebalanceBandAbs: 0.05 };
        }

        const slotShare = cfg.concentrateAvailableWinners
          ? 1 / selected.length
          : 1 / topN;
        const weights: Record<string, number> = {};

        for (const item of selected) {
          if (!cfg.allowLeverageAndInverse || !cfg.targetAnnualVolPct) {
            weights[item.code] = (weights[item.code] ?? 0) + slotShare;
            continue;
          }
          const pair2xCode = item.pairFamily
            ? best2xByFamily.get(item.pairFamily)?.code
            : undefined;
          const interp = interpolateSpot1x2xWeights({
            targetAnnualVolPct: cfg.targetAnnualVolPct,
            realizedAnnualVolPct: item.volPct,
            allow2x: true,
            has2xPair: pair2xCode !== undefined,
            maxLeverage: 2.0,
          });
          if (interp.weight1x > 1e-6) {
            weights[item.code] = (weights[item.code] ?? 0) + slotShare * interp.weight1x;
          }
          if (pair2xCode && interp.weight2x > 1e-6) {
            weights[pair2xCode] = (weights[pair2xCode] ?? 0) + slotShare * interp.weight2x;
          }
        }

        return {
          openTargetWeights: weights,
          rebalanceBandAbs: 0.05,
        };
      };
    },
  };
}

/**
 * 실험 B: 양도세·금융소득종합과세 0% 국내 초유동성 대형 보통주(2022년 거래대금 기계적 상위 N종) + 거시 방어 ETF 하이브리드 표준 전략.
 *
 * 자유도 제약 (표준 파라미터 <= 4개, 수작업 매직 넘버 0개):
 * 1. `baseLookbackDays` (표준 `20`일 -> `[20, 60, 120]` 1/3 균등 가중 위험조정 모멘텀)
 * 2. `trendSmaDays` (표준 `60`일 또는 `120`일 추세 필터)
 * 3. `topN` (표준 `3`, `4`, `5`종목 균등 슬롯)
 * 4. `rebalanceEveryDays` (표준 `5`일 주간 또는 `10`일 격주 정기 리밸런싱)
 */
export interface ZeroSnoopingLargeCapStockHybridParams {
  readonly baseLookbackDays: number; // 표준 20
  readonly trendSmaDays: number; // 표준 60 또는 120
  readonly topN: number; // 표준 3, 4, 5
  readonly rebalanceEveryDays: number; // 표준 5 또는 10
  /** T-1 60일 중앙값 거래대금 하한 (기본 20억 원). */
  readonly rolling60dMinAdvWon: number;
  /**
   * 하락장 방어 결합 방식:
   * - `'cash_only'`: 100% 국내 대형주 + 현금만 사용 (일반계좌 배당소득세·금융소득종합과세 완벽 0원!)
   * - `'defensive_etf_fallback'`: 상승 추세 국내 대형주가 topN 미만일 때만 빈 슬롯에 T-1 고유동성 거시 방어 ETF(달러/금/인버스/미국지수) 배정
   * - `'joint_competition'`: 2022 상위 대형주와 T-1 중복제거 거시 1x ETF가 동일 점수로 경쟁
   */
  readonly defensiveMode: 'cash_only' | 'defensive_etf_fallback' | 'joint_competition';
  readonly concentrateAvailableWinners?: boolean;
  /** 추가 자유도 0개 표준 보호 청산: `Close > SMA(L)` 진입 정렬 및 비리밸런싱일 `Close < SMA(L)` 즉시 현금 청산. */
  readonly useFastSmaProtectiveExit?: boolean;
  /**
   * Clenow(2015) 표준 시장 레짐 게이트(추가 수치 파라미터 0개):
   * 국내 대표지수(`069500` KODEX 200)가 `Close[T-1] > SMA(trendSmaDays)[T-1]` 상승장일 때만 국내 개별주를 보유/매수하고,
   * 국내 대표지수가 이동평균 하방(`약세장`)일 때는 개별주 데드캣 바운스 추격을 전면 중단하고 현금(`cash_only`) 또는 거시 방어 ETF로 대피한다.
   */
  readonly requireDomesticIndexBullForStocks?: boolean;
  /** 리밸런싱 요일·위상 민감도 감사용 오프셋 (`0 .. rebalanceEveryDays - 1`, 기본값 `0`, 전략 튜닝 파라미터 아님). */
  readonly rebalancePhaseOffset?: number;
}

export function buildZeroSnoopingLargeCapStockHybridStrategy(
  id: string,
  label: string,
  assetsByCode: ReadonlyMap<string, AlignedAssetSeries>,
  stockCodes2022Top: readonly string[],
  macroDefensiveEtfCodes: readonly string[],
  cfg: ZeroSnoopingLargeCapStockHybridParams,
): MultiAssetStrategyDefinition {
  const L = Math.max(5, Math.round(cfg.baseLookbackDays));
  const smaP = Math.max(15, Math.round(cfg.trendSmaDays));
  const topN = Math.max(1, Math.round(cfg.topN));
  const rebDays = Math.max(1, Math.round(cfg.rebalanceEveryDays));
  const phaseOffset = ((Math.round(cfg.rebalancePhaseOffset ?? 0) % rebDays) + rebDays) % rebDays;
  const minAdv60 = Math.max(0, cfg.rolling60dMinAdvWon);

  return {
    id,
    label,
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: cfg.defensiveMode === 'defensive_etf_fallback',
    createRunner: () => {
      let stepCounter = 0;
      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        const isRebalance = stepCounter % rebDays === phaseOffset;
        stepCounter += 1;
        if (!isRebalance) {
          if (cfg.useFastSmaProtectiveExit && ctx.holdings.size > 0) {
            const exits: string[] = [];
            for (const [heldCode] of ctx.holdings.entries()) {
              const h = ctx.history(heldCode);
              const prev = h?.prevBar();
              const smaFast = h?.smaClose(L) ?? null;
              if (prev && smaFast !== null && prev.close < smaFast) {
                exits.push(heldCode);
              }
            }
            if (exits.length > 0) {
              return { openTargetWeights: null, explicitExitAtOpenCodes: exits };
            }
          }
          return { openTargetWeights: null };
        }

        const scoreCode = (code: string): number | null => {
          const h = ctx.history(code);
          if (!h) return null;
          const adv60 = h.medianTradingValue(60);
          if (adv60 === null || adv60 < minAdv60) return null;
          const prev = h.prevBar();
          if (!prev || prev.open <= 0 || prev.volume <= 0) return null;
          const sma = h.smaClose(smaP);
          const smaFast = cfg.useFastSmaProtectiveExit ? h.smaClose(L) : sma;
          const r1 = h.returnPct(L);
          const r3 = h.returnPct(3 * L);
          const r6 = h.returnPct(6 * L);
          const vol = h.realizedAnnualVolPct(L);
          if (
            sma === null ||
            smaFast === null ||
            r1 === null ||
            r3 === null ||
            r6 === null ||
            vol === null ||
            vol <= 1.0
          ) {
            return null;
          }
          const blended = (r1 + r3 + r6) / 3;
          if (prev.close <= sma || prev.close <= smaFast || blended <= 0) return null;
          return blended / vol;
        };

        const kospiH = ctx.history('069500');
        const kospiClose = kospiH?.prevBar()?.close ?? null;
        const kospiSma = kospiH?.smaClose(smaP) ?? null;
        const kospiBull =
          kospiClose !== null && kospiSma !== null && kospiClose > kospiSma;

        const stockWinners: Array<{ code: string; score: number }> = [];
        if (!cfg.requireDomesticIndexBullForStocks || kospiBull) {
          for (const code of stockCodes2022Top) {
            const sc = scoreCode(code);
            if (sc !== null) {
              stockWinners.push({ code, score: sc });
            }
          }
          stockWinners.sort((a, b) => b.score - a.score);
        }

        // 거시 방어 ETF 클러스터별 T-1 최고 유동성 1종 동적 중복 제거
        const dedupMacroWinners: Array<{ code: string; score: number }> = [];
        if (cfg.defensiveMode !== 'cash_only') {
          const kospiBear = !kospiBull;
          const bestMacroByCluster = new Map<string, { code: string; adv60: number }>();

          for (const eCode of macroDefensiveEtfCodes) {
            const series = assetsByCode.get(eCode);
            if (!series || series.spec.role === 'cash_parking_1x') continue;
            if (Math.abs(series.spec.leverageMultiple) !== 1) continue;
            if (series.spec.role.includes('inverse') && !kospiBear) continue;
            // joint_competition 모드에서는 국내 대형주 ETF(069500) 제외하고 해외/금/달러/채권 1x만 결합
            if (
              cfg.defensiveMode === 'joint_competition' &&
              series.spec.role.includes('inverse')
            ) {
              continue;
            }
            const adv60 = ctx.history(eCode)?.medianTradingValue(60) ?? null;
            if (adv60 === null || adv60 < minAdv60) continue;
            const prev = bestMacroByCluster.get(series.spec.duplicateBenchmarkGroup);
            if (!prev || adv60 > prev.adv60) {
              bestMacroByCluster.set(series.spec.duplicateBenchmarkGroup, {
                code: eCode,
                adv60,
              });
            }
          }

          for (const { code } of bestMacroByCluster.values()) {
            const sc = scoreCode(code);
            if (sc !== null) dedupMacroWinners.push({ code, score: sc });
          }
          dedupMacroWinners.sort((a, b) => b.score - a.score);
        }

        let selectedCodes: string[];
        if (cfg.defensiveMode === 'cash_only') {
          selectedCodes = stockWinners.slice(0, topN).map((x) => x.code);
        } else if (cfg.defensiveMode === 'defensive_etf_fallback') {
          const primary = stockWinners.slice(0, topN).map((x) => x.code);
          const remaining = Math.max(0, topN - primary.length);
          const fallback = dedupMacroWinners.slice(0, remaining).map((x) => x.code);
          selectedCodes = [...primary, ...fallback];
        } else {
          const all = [...stockWinners, ...dedupMacroWinners].sort(
            (a, b) => b.score - a.score,
          );
          selectedCodes = all.slice(0, topN).map((x) => x.code);
        }

        if (selectedCodes.length === 0) {
          return { openTargetWeights: {}, rebalanceBandAbs: 0.05 };
        }

        const slotW = cfg.concentrateAvailableWinners
          ? 1 / selectedCodes.length
          : 1 / topN;
        const weights: Record<string, number> = {};
        for (const c of selectedCodes) {
          weights[c] = slotW;
        }
        return {
          openTargetWeights: weights,
          rebalanceBandAbs: 0.05,
        };
      };
    },
  };
}

/**
 * 실험 B 보조: 문헌 표준 Turtle / Donchian N일 신고가 추세 돌파 + M일 이동평균 청산 (자유도 3개, 매직 넘버 0개).
 */
export function buildZeroSnoopingLargeCapDonchianStrategy(
  id: string,
  label: string,
  stockCodes2022Top: readonly string[],
  params: {
    readonly entryChannelDays: number; // 표준 20 또는 55
    readonly exitSmaDays: number; // 표준 20
    readonly maxSlots: number; // 표준 3, 4, 5
    readonly rolling60dMinAdvWon: number;
  },
): MultiAssetStrategyDefinition {
  const chDays = Math.max(5, Math.round(params.entryChannelDays));
  const exSma = Math.max(5, Math.round(params.exitSmaDays));
  const maxSlots = Math.max(1, Math.round(params.maxSlots));
  const minAdv60 = Math.max(0, params.rolling60dMinAdvWon);

  return {
    id,
    label,
    axis: 'expB_stock_hybrid',
    tierScope: 'STOCK_HYBRID',
    allowsLeverageAndInverse: false,
    createRunner: () => {
      const heldSet = new Set<string>();
      return (ctx: MorningDecisionContext): MorningExecutionPlan => {
        let changed = false;

        // 1) 보유 종목 추세 이탈(Close[T-1] < SMA(exitSmaDays)[T-1]) 점검
        for (const code of [...heldSet]) {
          const h = ctx.history(code);
          const prev = h?.prevBar();
          const sma = h?.smaClose(exSma) ?? null;
          if (!prev || prev.open <= 0 || prev.volume <= 0 || sma === null) continue;
          if (prev.close < sma) {
            heldSet.delete(code);
            changed = true;
          }
        }

        // 2) 빈 슬롯이 있을 때 T-1 종가 N일 최고 종가 돌파 종목을 T-1 위험조정 수익률 순으로 편입
        if (heldSet.size < maxSlots) {
          const cands: Array<{ code: string; score: number }> = [];
          for (const code of stockCodes2022Top) {
            if (heldSet.has(code)) continue;
            const h = ctx.history(code);
            if (!h) continue;
            const adv60 = h.medianTradingValue(60);
            if (adv60 === null || adv60 < minAdv60) continue;
            const prev = h.prevBar();
            const hiClose = h.highestClose(chDays);
            const sma = h.smaClose(exSma);
            const ret = h.returnPct(chDays);
            const vol = h.realizedAnnualVolPct(20);
            if (
              !prev ||
              prev.open <= 0 ||
              prev.volume <= 0 ||
              hiClose === null ||
              sma === null ||
              ret === null ||
              vol === null ||
              vol <= 1.0
            ) {
              continue;
            }
            if (prev.close >= hiClose && prev.close > sma && ret > 0) {
              cands.push({ code, score: ret / vol });
            }
          }
          cands.sort((a, b) => b.score - a.score);
          for (const c of cands) {
            if (heldSet.size >= maxSlots) break;
            heldSet.add(c.code);
            changed = true;
          }
        }

        if (!changed && ctx.dayIndex % 10 !== 0) {
          return { openTargetWeights: null };
        }

        const slotW = 1 / maxSlots;
        const weights: Record<string, number> = {};
        for (const c of heldSet) weights[c] = slotW;
        return {
          openTargetWeights: weights,
          rebalanceBandAbs: 0.05,
        };
      };
    },
  };
}
