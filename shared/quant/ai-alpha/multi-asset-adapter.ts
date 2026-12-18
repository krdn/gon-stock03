/**
 * AI Alpha Engine v1 다중자산 포트폴리오 어댑터 (`shared/quant/ai-alpha/multi-asset-adapter.ts`).
 *
 * - `shared/research/alpha-2024-2026-engine.ts`의 `MultiAssetStrategyDefinition`과 구조적(structural) 호환된다.
 *   (`shared/quant/**` 격리 경계상 `shared/research/**`를 직접 import하지 않으며 외부 npm 0개·`Date` 호출 0건을 유지한다.)
 * - 5일 오버래핑 트랜치 + No-Trade Buffer + 종목당 최대 비중 캡(`krx_stock_s <= 12%`, `krx_etf_e <= 25%`) +
 *   동적 위험노출도(`E_t = regime × kelly × vol × dd`)를 적용한다.
 * - `trainedThroughDate` 가드:
 *   - 기본 모드(`AiAlphaScoresByDate`): `signalDate <= artifact.trainedThroughDate`이면 즉시 `LookAheadViolationError`.
 *   - WFO OOS 리플레이 모드(`mode: 'foldOosScores'`): 각 일자가 소속 폴드의 `[testStartDate, testEndDate]`
 *     내부이며 `signalDate > fold.trainEndDate`임을 강제하고, 폴드 중첩·미등록 일자 스코어를 즉시 거부한다.
 * - Holdout 봉인 가드: `allowHoldout !== true`이면 `2025-10-13` 이후 날짜 평가 시 즉시 `LookAheadViolationError`.
 */
import {
  ArtifactValidationError,
  LookAheadViolationError,
  assertIsoDate,
  type AiAlphaModelArtifactV1,
  type AiAlphaTrack,
} from './types.ts';

/** 기본 봉인 Holdout 시작일 (292거래일: `2025-10-13 ~ 2026-12-17`). */
export const DEFAULT_HOLDOUT_START_DATE = '2025-10-13';

/** 트랙별 하드 종목당 최대 비중 상한. */
export const TRACK_HARD_MAX_WEIGHT: Readonly<Record<AiAlphaTrack, number>> = {
  krx_stock_s: 0.12,
  krx_etf_e: 0.25,
};

const COMPACT_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EPS = 1e-12;
const SQRT_252 = Math.sqrt(252.0);

/** 단일 `(date, code)` 사전 계산 스코어 레코드. */
export interface AiAlphaScoreEntry {
  readonly alphaScore: number;
  readonly metaWinProb?: number;
  readonly regimeProbs?: readonly number[];
  readonly halted?: boolean;
}

/** 일자(`YYYY-MM-DD`) → 종목코드 → 스코어 맵. */
export type AiAlphaScoresByDate = Readonly<
  Record<string, Readonly<Record<string, number | AiAlphaScoreEntry>>>
>;

/** Purged WFO 단일 폴드 메타데이터 (인샘플 혼입 물리 차단용). */
export interface AiAlphaFoldOosPeriod {
  readonly foldId: number;
  readonly trainEndDate: string;
  readonly testStartDate: string;
  readonly testEndDate: string;
}

/** WFO OOS 리플레이 전용 스코어 입력 (`foldOosScores` 명시 모드). */
export interface AiAlphaFoldOosScoresInput {
  readonly mode: 'foldOosScores';
  readonly folds: readonly AiAlphaFoldOosPeriod[];
  readonly foldIdByDate: Readonly<Record<string, number>>;
  readonly scoresByDate: AiAlphaScoresByDate;
}

/** 어댑터에 전달 가능한 사전 계산 스코어 소스. */
export type AiAlphaAdapterScoreSource = AiAlphaScoresByDate | AiAlphaFoldOosScoresInput;

/** 어댑터 구성 옵션. */
export interface AiAlphaAdapterOptions {
  readonly id?: string;
  readonly label?: string;
  readonly tranches?: number;
  readonly topK?: number;
  readonly maxWeight?: number;
  readonly noTradeBufferBps?: number;
  readonly phaseOffset?: number;
  readonly useDynamicExposure?: boolean;
  /** 기본 `false` — `true`는 봉인 Holdout 1회 평가 CLI 플래그(`--allow-holdout-once`) 전용. */
  readonly allowHoldout?: boolean;
  /** 기본 `DEFAULT_HOLDOUT_START_DATE` (`2025-10-13`). `allowHoldout !== true`일 때 이보다 늦은 날짜로의 완화는 차단된다. */
  readonly holdoutStartDate?: string;
  /** 기본 `artifact.portfolioPolicy.executionLagDays` (`>= 1`). */
  readonly executionLagDays?: number;
}

/** `shared/research/alpha-2024-2026-engine.ts` `PointInTimeAssetHistory` 최소 구조적 뷰. */
export interface AdapterAssetHistoryView {
  readonly returnPct?: (lookback: number) => number | null;
  readonly barAt?: (idx: number) => { readonly close: number } | null;
}

/** `shared/research/alpha-2024-2026-engine.ts` `MorningDecisionContext` 구조적 호환 뷰. */
export interface AdapterMorningDecisionContext {
  readonly dayIndex: number;
  readonly evalDate: string;
  readonly prevDate: string | null;
  readonly history: (code: string) => AdapterAssetHistoryView | null;
  readonly eligibleCodes: readonly string[];
}

/** `shared/research/alpha-2024-2026-engine.ts` `MorningExecutionPlan` 구조적 호환 반환 타입. */
export interface AdapterMorningExecutionPlan {
  readonly openTargetWeights: Readonly<Record<string, number>> | null;
  readonly rebalanceBandAbs?: number;
}

/** `shared/research/alpha-2024-2026-engine.ts` `MultiAssetStrategyDefinition` 구조적 호환 타입. */
export interface AiAlphaMultiAssetStrategyDefinition {
  readonly id: string;
  readonly label: string;
  readonly axis: 'expB_stock_hybrid' | 'expA_etf_master';
  readonly tierScope: 'STOCK' | 'B';
  readonly allowsLeverageAndInverse: boolean;
  readonly createRunner: () => (ctx: AdapterMorningDecisionContext) => AdapterMorningExecutionPlan;
}

/** `YYYYMMDD` 또는 `YYYY-MM-DD` 문자열을 검증된 `YYYY-MM-DD`로 정규화한다. */
export function normalizeAdapterIsoDate(raw: string, label: string): string {
  if (ISO_DATE_RE.test(raw)) {
    return assertIsoDate(raw, label);
  }
  const m = COMPACT_DATE_RE.exec(raw);
  if (m) {
    return assertIsoDate(`${m[1]}-${m[2]}-${m[3]}`, label);
  }
  return assertIsoDate(raw, label);
}

function isFoldOosScoresInput(
  source: AiAlphaAdapterScoreSource,
): source is AiAlphaFoldOosScoresInput {
  return (
    typeof source === 'object' &&
    source !== null &&
    Object.hasOwn(source, 'mode') &&
    (source as { mode?: unknown }).mode === 'foldOosScores'
  );
}

function validateFoldPeriods(folds: readonly AiAlphaFoldOosPeriod[]): Map<number, AiAlphaFoldOosPeriod> {
  if (folds.length === 0) {
    throw new ArtifactValidationError('foldOosScores.folds는 최소 1개 이상이어야 합니다.');
  }
  const byId = new Map<number, AiAlphaFoldOosPeriod>();
  const normalized: AiAlphaFoldOosPeriod[] = [];
  for (let i = 0; i < folds.length; i += 1) {
    const f = folds[i];
    if (!Number.isSafeInteger(f.foldId) || f.foldId < 0) {
      throw new ArtifactValidationError(`folds[${i}].foldId는 0 이상의 정수여야 합니다.`);
    }
    if (byId.has(f.foldId)) {
      throw new ArtifactValidationError(`folds에 중복 foldId(${f.foldId})가 존재합니다.`);
    }
    const trainEndDate = assertIsoDate(f.trainEndDate, `folds[${i}].trainEndDate`);
    const testStartDate = assertIsoDate(f.testStartDate, `folds[${i}].testStartDate`);
    const testEndDate = assertIsoDate(f.testEndDate, `folds[${i}].testEndDate`);
    if (trainEndDate >= testStartDate) {
      throw new LookAheadViolationError(
        `폴드 ${f.foldId} 룩어헤드 위반: trainEndDate(${trainEndDate}) >= testStartDate(${testStartDate})`,
      );
    }
    if (testStartDate > testEndDate) {
      throw new ArtifactValidationError(
        `폴드 ${f.foldId} 기간 오류: testStartDate(${testStartDate}) > testEndDate(${testEndDate})`,
      );
    }
    const item: AiAlphaFoldOosPeriod = { foldId: f.foldId, trainEndDate, testStartDate, testEndDate };
    byId.set(f.foldId, item);
    normalized.push(item);
  }
  normalized.sort((a, b) => (a.testStartDate < b.testStartDate ? -1 : a.testStartDate > b.testStartDate ? 1 : 0));
  for (let i = 1; i < normalized.length; i += 1) {
    if (normalized[i].testStartDate <= normalized[i - 1].testEndDate) {
      throw new ArtifactValidationError(
        `WFO 폴드 테스트 구간 중첩: fold ${normalized[i - 1].foldId}(~${normalized[i - 1].testEndDate}) vs fold ${normalized[i].foldId}(${normalized[i].testStartDate}~)`,
      );
    }
  }
  return byId;
}

/**
 * Python `meta_sizer.py`의 `compute_dynamic_exposure`와 동일한 동적 시장 노출도 `E_t ∈ [0, 1]`을 계산한다.
 */
export function computeAiAlphaDynamicExposure(params: {
  readonly regimeProbs: readonly number[];
  readonly meanMetaProb: number;
  readonly realizedAnnualVol: number;
  readonly currentDrawdown: number;
  readonly regimeWeights: readonly number[];
  readonly thresholdProb: number;
  readonly targetAnnualVol: number;
  readonly maxDdThrottle: number;
  readonly sizingMode?: 'legacy_kelly' | 'calibrated_vol_target';
}): number {
  const {
    regimeProbs,
    meanMetaProb,
    realizedAnnualVol,
    currentDrawdown,
    regimeWeights,
    thresholdProb,
    targetAnnualVol,
    maxDdThrottle,
    sizingMode = 'legacy_kelly',
  } = params;

  const rLen = Math.min(regimeProbs.length, regimeWeights.length);
  let regimeMult = 1.0;
  if (rLen > 0) {
    let dot = 0.0;
    for (let i = 0; i < rLen; i += 1) {
      dot += regimeProbs[i] * regimeWeights[i];
    }
    regimeMult = dot;
  }

  const p = Number.isFinite(meanMetaProb) ? Math.max(0.0, Math.min(1.0, meanMetaProb)) : 0.5;
  const vol =
    Number.isFinite(realizedAnnualVol) && realizedAnnualVol > 0.0
      ? realizedAnnualVol
      : targetAnnualVol;

  let kellyMult: number;
  let volScalar: number;
  if (sizingMode === 'calibrated_vol_target') {
    kellyMult = Math.max(0.5, Math.min(1.15, 0.8 + 3.0 * (p - thresholdProb)));
    volScalar = Math.max(0.35, Math.min(2.0, targetAnnualVol / Math.max(vol, 0.05)));
  } else {
    if (p < thresholdProb) {
      kellyMult = 0.25 * (p / Math.max(thresholdProb, 1e-6));
    } else {
      const halfKelly = Math.max(0.0, (2.0 * p - 1.0) * 0.5);
      kellyMult = Math.min(1.0, 0.35 + halfKelly * 2.0);
    }
    volScalar = Math.max(0.25, Math.min(1.5, targetAnnualVol / Math.max(vol, 0.05)));
  }

  const dd = Number.isFinite(currentDrawdown) ? Math.min(0.0, currentDrawdown) : 0.0;
  const ddRatio = Math.min(1.0, Math.abs(dd) / Math.max(maxDdThrottle, 1e-6));
  const ddThrottle = 1.0 - 0.75 * ddRatio;

  return Math.max(0.0, Math.min(1.0, regimeMult * kellyMult * volScalar * ddThrottle));
}

/**
 * Python `meta_sizer.py`의 `_allocate_top_k`와 동일하게 상위 K개 종목에 `maxWeight` 상한으로 비중을 배분한다.
 */
export function allocateAiAlphaTopK(
  entries: readonly { readonly code: string; readonly score: number }[],
  topK: number,
  maxWeight: number,
  exposure: number,
): Record<string, number> {
  if (exposure <= 0.0 || entries.length === 0 || topK <= 0 || maxWeight <= 0.0) {
    return {};
  }
  const valid = entries.filter((e) => Number.isFinite(e.score));
  if (valid.length === 0) return {};

  valid.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const chosen = valid.slice(0, topK);

  let mean = 0.0;
  for (let i = 0; i < chosen.length; i += 1) mean += chosen[i].score;
  mean /= chosen.length;

  let varSum = 0.0;
  for (let i = 0; i < chosen.length; i += 1) {
    const d = chosen[i].score - mean;
    varSum += d * d;
  }
  const sd = Math.sqrt(varSum / chosen.length);

  const wRaw: number[] = new Array(chosen.length);
  let rawSum = 0.0;
  for (let i = 0; i < chosen.length; i += 1) {
    if (sd > EPS) {
      const z = Math.max(-2.5, Math.min(2.5, (chosen[i].score - mean) / sd));
      wRaw[i] = Math.exp(0.5 * z);
    } else {
      wRaw[i] = 1.0;
    }
    rawSum += wRaw[i];
  }

  const weights: number[] = new Array(chosen.length);
  for (let i = 0; i < chosen.length; i += 1) {
    weights[i] = (wRaw[i] / rawSum) * exposure;
  }

  // 반복 캡 재분배 (종목당 <= maxWeight)
  for (let iter = 0; iter < chosen.length; iter += 1) {
    let anyOver = false;
    let excess = 0.0;
    let underSum = 0.0;
    const isOver: boolean[] = new Array(chosen.length);
    for (let i = 0; i < chosen.length; i += 1) {
      if (weights[i] > maxWeight) {
        isOver[i] = true;
        anyOver = true;
        excess += weights[i] - maxWeight;
        weights[i] = maxWeight;
      } else {
        isOver[i] = false;
        underSum += weights[i];
      }
    }
    if (!anyOver || excess <= EPS || underSum <= EPS) break;
    for (let i = 0; i < chosen.length; i += 1) {
      if (!isOver[i]) {
        weights[i] += excess * (weights[i] / underSum);
      }
    }
  }

  const out: Record<string, number> = {};
  for (let i = 0; i < chosen.length; i += 1) {
    if (weights[i] > EPS) {
      out[chosen[i].code] = weights[i];
    }
  }
  return out;
}

function readPriorDailyReturn(history: AdapterAssetHistoryView | null, dayIndex: number): number | null {
  if (!history) return null;
  if (typeof history.returnPct === 'function') {
    const pct = history.returnPct(1);
    if (pct !== null && Number.isFinite(pct)) {
      return pct / 100.0;
    }
    return null;
  }
  if (typeof history.barAt === 'function' && dayIndex >= 2) {
    const last = history.barAt(dayIndex - 1);
    const prev = history.barAt(dayIndex - 2);
    if (last && prev && Number.isFinite(last.close) && Number.isFinite(prev.close) && prev.close > 0) {
      return last.close / prev.close - 1.0;
    }
  }
  return null;
}

function sampleStd(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return 0.0;
  let mean = 0.0;
  for (let i = 0; i < n; i += 1) mean += values[i];
  mean /= n;
  let sumSq = 0.0;
  for (let i = 0; i < n; i += 1) {
    const d = values[i] - mean;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / (n - 1));
}

function toScoreEntry(raw: number | AiAlphaScoreEntry): AiAlphaScoreEntry {
  return typeof raw === 'number' ? { alphaScore: raw } : raw;
}

/**
 * `AiAlphaModelArtifactV1`와 사전 계산 스코어를 기존 B군 마찰 시뮬레이터(`runPortfolioSimulation`)용
 * `MultiAssetStrategyDefinition`으로 감싼다.
 */
export function buildAiAlphaMultiAssetAdapter(
  artifact: AiAlphaModelArtifactV1,
  precomputedScores: AiAlphaAdapterScoreSource,
  options: AiAlphaAdapterOptions = {},
): AiAlphaMultiAssetStrategyDefinition {
  const trainedThrough = assertIsoDate(artifact.trainedThroughDate, 'artifact.trainedThroughDate');
  const holdoutStart = assertIsoDate(
    options.holdoutStartDate ?? DEFAULT_HOLDOUT_START_DATE,
    'options.holdoutStartDate',
  );
  const allowHoldout = options.allowHoldout === true;
  if (!allowHoldout && holdoutStart > DEFAULT_HOLDOUT_START_DATE) {
    throw new LookAheadViolationError(
      `봉인 Holdout 시작일 완화 차단: holdoutStartDate(${holdoutStart}) > 기본 봉인일(${DEFAULT_HOLDOUT_START_DATE})`,
    );
  }

  const trancheCount = options.tranches ?? artifact.portfolioPolicy.tranches;
  if (!Number.isSafeInteger(trancheCount) || trancheCount < 1) {
    throw new ArtifactValidationError(`tranches는 1 이상의 정수여야 합니다: ${trancheCount}`);
  }
  const topK = options.topK ?? artifact.portfolioPolicy.topK;
  if (!Number.isSafeInteger(topK) || topK < 1) {
    throw new ArtifactValidationError(`topK는 1 이상의 정수여야 합니다: ${topK}`);
  }
  const trackHardCap = TRACK_HARD_MAX_WEIGHT[artifact.track];
  const requestedMaxWeight = options.maxWeight ?? artifact.portfolioPolicy.maxWeight;
  if (!Number.isFinite(requestedMaxWeight) || requestedMaxWeight <= 0) {
    throw new ArtifactValidationError(`maxWeight는 양수여야 합니다: ${requestedMaxWeight}`);
  }
  const maxWeight = Math.min(requestedMaxWeight, trackHardCap);

  const noTradeBufferBps = options.noTradeBufferBps ?? artifact.portfolioPolicy.noTradeBufferBps;
  if (!Number.isFinite(noTradeBufferBps) || noTradeBufferBps < 0) {
    throw new ArtifactValidationError(`noTradeBufferBps는 0 이상이어야 합니다: ${noTradeBufferBps}`);
  }
  const bufferAbs = noTradeBufferBps * 1e-4;
  const phaseOffset = options.phaseOffset ?? 0;
  if (!Number.isSafeInteger(phaseOffset) || phaseOffset < 0) {
    throw new ArtifactValidationError(`phaseOffset는 0 이상의 정수여야 합니다: ${phaseOffset}`);
  }
  const executionLagDays = options.executionLagDays ?? artifact.portfolioPolicy.executionLagDays;
  if (!Number.isSafeInteger(executionLagDays) || executionLagDays < 1) {
    throw new ArtifactValidationError(`executionLagDays는 1 이상의 정수여야 합니다: ${executionLagDays}`);
  }
  const useDynamicExposure = options.useDynamicExposure !== false;

  const foldMode = isFoldOosScoresInput(precomputedScores);
  const foldsById = foldMode ? validateFoldPeriods(precomputedScores.folds) : null;
  const foldIdByDate = foldMode ? precomputedScores.foldIdByDate : null;
  const scoresByDate = foldMode ? precomputedScores.scoresByDate : precomputedScores;

  const { regimeWeights, thresholdProb, targetAnnualVol, drawdownThrottleMaxDd } = artifact.metaLabeler;
  const sizingMode = artifact.metaLabeler.sizingMode ?? 'legacy_kelly';
  const id = options.id ?? `ai-alpha-${artifact.track}-h${artifact.horizonDays}`;
  const label = options.label ?? `AI Alpha (${artifact.track}, h=${artifact.horizonDays}d, buf=${noTradeBufferBps}bp)`;
  const axis: 'expB_stock_hybrid' | 'expA_etf_master' =
    artifact.track === 'krx_stock_s' ? 'expB_stock_hybrid' : 'expA_etf_master';
  const tierScope: 'STOCK' | 'B' = artifact.track === 'krx_stock_s' ? 'STOCK' : 'B';

  return {
    id,
    label,
    axis,
    tierScope,
    allowsLeverageAndInverse: false,
    createRunner: () => {
      const tranches: Record<string, number>[] = Array.from({ length: trancheCount }, () => ({}));
      const prevDateQueue: string[] = [];
      let prevWeights: Record<string, number> = {};
      let dayCounter = 0;
      const visibleRecentRets: number[] = [];
      let visibleEquity = 1.0;
      let visiblePeak = 1.0;

      return (ctx: AdapterMorningDecisionContext): AdapterMorningExecutionPlan => {
        const evalIso = normalizeAdapterIsoDate(ctx.evalDate, 'ctx.evalDate');
        if (!allowHoldout && evalIso >= holdoutStart) {
          throw new LookAheadViolationError(
            `봉인 Holdout 평가 차단: evalDate(${evalIso}) >= holdoutStartDate(${holdoutStart})`,
          );
        }

        if (ctx.prevDate === null) {
          return { openTargetWeights: null };
        }
        const prevIso = normalizeAdapterIsoDate(ctx.prevDate, 'ctx.prevDate');
        prevDateQueue.push(prevIso);

        // executionLagDays === 1 -> prevIso(T-1), executionLagDays === 2 -> T-2
        const signalQueueIdx = prevDateQueue.length - executionLagDays;
        if (signalQueueIdx < 0) {
          return { openTargetWeights: null };
        }
        const signalIso = prevDateQueue[signalQueueIdx];
        if (!allowHoldout && signalIso >= holdoutStart) {
          throw new LookAheadViolationError(
            `봉인 Holdout 평가 차단: signalDate(${signalIso}) >= holdoutStartDate(${holdoutStart})`,
          );
        }

        // 직전 확정 종가 기준 포트폴리오 수익률 프록시 갱신 (동적 노출도 vol/DD 입력용, [0..t-1]만 사용)
        const prevCodes = Object.keys(prevWeights);
        if (prevCodes.length > 0) {
          let portRet = 0.0;
          for (let i = 0; i < prevCodes.length; i += 1) {
            const c = prevCodes[i];
            const r = readPriorDailyReturn(ctx.history(c), ctx.dayIndex);
            if (r !== null && Number.isFinite(r)) {
              portRet += prevWeights[c] * r;
            }
          }
          visibleRecentRets.push(portRet);
          if (visibleRecentRets.length > 20) {
            visibleRecentRets.shift();
          }
          visibleEquity *= 1.0 + portRet;
          if (visibleEquity > visiblePeak) {
            visiblePeak = visibleEquity;
          }
        }

        if (!foldMode) {
          if (signalIso <= trainedThrough) {
            throw new LookAheadViolationError(
              `인샘플 누수 차단: signalDate(${signalIso}) <= trainedThroughDate(${trainedThrough})`,
            );
          }
        }

        const dayScores = Object.hasOwn(scoresByDate, signalIso) ? scoresByDate[signalIso] : undefined;
        if (!dayScores) {
          return { openTargetWeights: null };
        }

        if (foldMode && foldsById && foldIdByDate) {
          const foldId = Object.hasOwn(foldIdByDate, signalIso) ? foldIdByDate[signalIso] : undefined;
          if (foldId === undefined) {
            throw new LookAheadViolationError(
              `WFO OOS 누수 차단: signalDate(${signalIso})에 대한 foldId 매핑이 없습니다.`,
            );
          }
          const fold = foldsById.get(foldId);
          if (!fold) {
            throw new LookAheadViolationError(
              `WFO OOS 누수 차단: signalDate(${signalIso})의 foldId(${foldId})가 등록되지 않았습니다.`,
            );
          }
          if (signalIso <= fold.trainEndDate || signalIso < fold.testStartDate || signalIso > fold.testEndDate) {
            throw new LookAheadViolationError(
              `WFO OOS 누수 차단: signalDate(${signalIso})가 fold ${foldId} 테스트 구간(${fold.testStartDate}..${fold.testEndDate}, trainEnd=${fold.trainEndDate}) 밖입니다.`,
            );
          }
        }

        const eligibleSet = new Set(ctx.eligibleCodes);
        const candidates: { code: string; score: number; metaWinProb?: number }[] = [];
        let sampleRegimeProbs: readonly number[] | null = null;

        for (const code of Object.keys(dayScores)) {
          if (!eligibleSet.has(code)) continue;
          const entry = toScoreEntry(dayScores[code]);
          if (entry.halted === true) continue;
          if (!Number.isFinite(entry.alphaScore)) continue;
          candidates.push({ code, score: entry.alphaScore, metaWinProb: entry.metaWinProb });
          if (sampleRegimeProbs === null && entry.regimeProbs && entry.regimeProbs.length > 0) {
            sampleRegimeProbs = entry.regimeProbs;
          }
        }

        let exposure = 1.0;
        if (useDynamicExposure) {
          const rp = sampleRegimeProbs ?? [1 / 3, 1 / 3, 1 / 3];
          const sortedForMeta = [...candidates].sort((a, b) => b.score - a.score).slice(0, topK);
          let mpSum = 0.0;
          let mpCount = 0;
          for (let i = 0; i < sortedForMeta.length; i += 1) {
            const mp = sortedForMeta[i].metaWinProb;
            if (mp !== undefined && Number.isFinite(mp)) {
              mpSum += mp;
              mpCount += 1;
            }
          }
          const meanMetaProb = mpCount > 0 ? mpSum / mpCount : 0.55;
          const realizedVol =
            visibleRecentRets.length >= 20 ? sampleStd(visibleRecentRets) * SQRT_252 : targetAnnualVol;
          const curDd = visiblePeak > EPS ? visibleEquity / visiblePeak - 1.0 : 0.0;
          exposure = computeAiAlphaDynamicExposure({
            regimeProbs: rp,
            meanMetaProb,
            realizedAnnualVol: realizedVol,
            currentDrawdown: curDd,
            regimeWeights,
            thresholdProb,
            targetAnnualVol,
            maxDdThrottle: drawdownThrottleMaxDd,
            sizingMode,
          });
        }

        const desired = allocateAiAlphaTopK(candidates, topK, maxWeight, exposure);
        const slot = (dayCounter + phaseOffset) % trancheCount;
        tranches[slot] = desired;
        dayCounter += 1;

        const wTarget: Record<string, number> = {};
        const invT = 1.0 / trancheCount;
        for (let t = 0; t < trancheCount; t += 1) {
          const tr = tranches[t];
          for (const code of Object.keys(tr)) {
            wTarget[code] = (wTarget[code] ?? 0.0) + tr[code] * invT;
          }
        }

        // No-Trade Buffer 적용
        const allCodes = new Set<string>([...Object.keys(prevWeights), ...Object.keys(wTarget)]);
        const wNew: Record<string, number> = {};
        let totalW = 0.0;
        for (const code of allCodes) {
          const prevW = prevWeights[code] ?? 0.0;
          const tgtW = wTarget[code] ?? 0.0;
          const nextW = Math.abs(tgtW - prevW) < bufferAbs ? prevW : tgtW;
          if (nextW > EPS) {
            wNew[code] = nextW;
            totalW += nextW;
          }
        }
        if (totalW > 1.0) {
          const scale = 1.0 / totalW;
          for (const code of Object.keys(wNew)) {
            wNew[code] *= scale;
          }
        }

        prevWeights = wNew;
        return { openTargetWeights: wNew };
      };
    },
  };
}
