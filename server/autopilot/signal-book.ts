import { createHash } from 'node:crypto';
import { atr, averageVolume, rollingHighest, rollingLowest } from '../../shared/indicators.ts';
import { verifyEtfBasketInvariants } from '../../shared/etf-pdf.ts';
import { resolveEtfBasketThreeTier } from '../etf-pdf-sync.ts';
import { addDays, type MasterInstrument, type StoredBar } from '../../shared/market-data.ts';
import type { ConnectionState, State } from '../../shared/model.ts';
import { matchesDisclosureItem, type MorningItem, type MorningReport } from '../../shared/morning.ts';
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
import {
  TRACK_HARD_MAX_WEIGHT,
  allocateAiAlphaTopK,
  assertIsoDate,
  inferBatch,
  type AiAlphaFeatureRow,
  type AiAlphaModelArtifactV1,
  type AiAlphaTrack,
} from '../../shared/quant/ai-alpha/index.ts';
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
import { KisFailure, type KisClient } from '../kis.ts';
import {
  captureWindowPriority,
  compareQualifiedDailyRuns,
  isQualifiedRawDailyRun,
  normalizeCanonicalBarDate,
  resolveBarCaptureWindowFromRun,
  resolveMorningBarsCaptureWindow,
  sanitizeConfirmedBars,
  shouldReplaceConfirmedSeries,
  type EffectiveDailyCaptureWindow,
} from '../confirmed-bars.ts';
import type { ExchangeNotice } from '../../shared/trading-policy.ts';
import { MAX_REDACT_INPUT_LENGTH, redactSensitive } from '../redact.ts';
import { previousKrxTradingDay, type Store } from '../store.ts';
import { computeMinOneShareRequiredBudget } from './execution-planner.ts';
import { resolveAutopilotTradableCash, type AutopilotTradableCashSource } from './tradable-cash.ts';

export { normalizeCanonicalBarDate };

/** 위험 공시 제목 즉시 거부(veto) 정규식. */
const RISK_DISCLOSURE_PATTERN = /거래정지|상장폐지|감사의견거절|회생절차/;

/** 전략 스튜디오에서 읽기 전용으로 전달받는 승격 후보 요약 DTO. */
export interface PromotedStudioCandidateInput {
  candidateId: string;
  genomeId: string;
  stage: PromotionStage;
  eligible: boolean;
  /** Plane P 실무장 자격 충족 여부(Stage 2 전진 실체결 대조 통과 필수; false이면 오토파일럿 편입 차단). */
  armingEligible?: boolean;
  /** 선택 승격 증빙 객체(`server/http.ts`와 동일한 단일 진입 가드로 검증). */
  evidence?: Readonly<Record<string, unknown>> | null;
  artifactHash: string;
  datasetSha: string | null;
  genome: StrategyGenomeV1;
}

/** PR #497 이월 하드닝: `server/http.ts`와 `signal-book.ts`가 공유하는 후보 진입 가드 입력. */
export interface StudioCandidateEntryGuardInput {
  readonly eligible: unknown;
  readonly stage: unknown;
  readonly armingEligible?: unknown;
  readonly evidence?: unknown;
}

function isPlainEvidenceObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Plane P 자율 모의매매(`server/http.ts` DB 조회 · `SignalBook` 편입) 단일 공용 후보 진입 가드(Fail-Closed).
 * - Stage 1만 통과한 `candidate` 단계나 `eligible !== true` 후보는 무조건 제외한다.
 * - `armingEligible`가 명시된 경우 반드시 `true`여야 한다(레거시 미기재 `undefined`만 하위 호환 허용).
 * - `evidence`가 제공된 경우 평범한 객체여야 하며 `stage2RequiredForArming === true`,
 *   `evidence.armingEligible !== true`(키 존재 시), `forwardExecutionVerification.passed !== true`(존재 시),
 *   `backtestDataIntegrity.passed !== true`(존재 시) 중 하나라도 해당하면 무조건 제외한다.
 */
export function isAutopilotArmableStudioCandidate<T extends StudioCandidateEntryGuardInput>(
  item: T,
): item is T & { stage: 'paper_probation'; eligible: true } {
  if (item.eligible !== true) return false;
  if (item.stage !== 'paper_probation') return false;
  if (item.armingEligible !== undefined && item.armingEligible !== true) return false;
  if (item.evidence !== undefined && item.evidence !== null) {
    if (!isPlainEvidenceObject(item.evidence)) return false;
    const ev = item.evidence;
    if (ev.stage2RequiredForArming === true) return false;
    if ('armingEligible' in ev && ev.armingEligible !== true) return false;
    if ('forwardExecutionVerification' in ev && ev.forwardExecutionVerification !== undefined) {
      const fwd = ev.forwardExecutionVerification as { passed?: unknown } | null;
      if (!isPlainEvidenceObject(fwd) || fwd.passed !== true) return false;
    }
    if ('backtestDataIntegrity' in ev && ev.backtestDataIntegrity !== undefined) {
      const bti = ev.backtestDataIntegrity as { passed?: unknown } | null;
      if (!isPlainEvidenceObject(bti) || bti.passed !== true) return false;
    }
  }
  return true;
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
  exchangeNotice?: ExchangeNotice;
  /** AI Alpha Shadow 관측 입력 (절대 불변: `shadowOnly: true`, 발주 점수 기여 `0`, 반환 `PaperAutopilotSignalBook` 및 `inputsHash` 무변경). */
  aiAlphaShadow?: AiAlphaShadowAdapterParams;
  /** AI Alpha Shadow 관측 결과 수신 콜백 (동기 throw 및 비동기 Promise rejection은 완전 격리). */
  onAiAlphaShadowObserved?: (result: AiAlphaShadowAdapterResult) => void | Promise<unknown>;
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

/**
 * 미보유(`!holding`) 후보 평가 시 보유 청산용 상태성 매도(`sell`) 신호를 중립(`0`) 처리할 6종 규칙 집합.
 * - 평균회귀 목표가·이격도 복원: `bollinger_percent_b`, `disparity_reversion`
 * - 추세·변동성·눌림목 상태성 청산: `adx_dmi_trend`, `bollinger_squeeze`, `ttm_squeeze`, `low_volume_pullback`
 * 반대로 이벤트·돌파성 하락 규칙(`ma_crossover`, `macd_momentum`, `donchian_breakout`)은 미보유 시에도 `-1` 표를 유지한다.
 * (코어 4계열·스튜디오 단일 규칙 브리지의 단일 계약 공유 및 단위 테스트 직접 검증을 위해 공개 export를 유지한다 · #463 N-3)
 */
export const FLAT_NEUTRALIZE_STATEFUL_SELL_RULES: ReadonlySet<StrategyRule['kind']> = new Set([
  'bollinger_percent_b',
  'disparity_reversion',
  'adx_dmi_trend',
  'bollinger_squeeze',
  'ttm_squeeze',
  'low_volume_pullback',
]);

/**
 * 단일 전략 규칙의 `evaluateClose` 판정을 SignalBook 투표값(`VoteValue`)과 사유로 변환하는 공용 헬퍼.
 * `evaluateSafeRule`과 `evaluateStudioBridgeForSymbol`(`projection.kind === 'single'`)이 동일 경로로 공유하며,
 * 규칙별 중립화 경계 단위 검증을 위해 모듈 외부로 공개 export한다(#458 · #463 N-3).
 * - 미보유(`!holding`) 상태에서 6종 상태성 청산 규칙이 `sell`을 반환하면 `vote: 0`으로 중립화해 타 계열 매수 표 상쇄를 방지한다.
 * - 보유 중(`holding !== undefined`) 청산 `sell(-1)`, 모든 규칙의 `buy(+1)`, 비대상 규칙의 `sell(-1)`은 그대로 보존한다.
 */
export function resolveSignalBookRuleVote(
  ruleKind: StrategyRule['kind'],
  decision: { signal: 'buy' | 'sell' | 'hold'; reason: string },
  holding?: Holding,
): { vote: VoteValue; reason: string } {
  if (!holding && decision.signal === 'sell' && FLAT_NEUTRALIZE_STATEFUL_SELL_RULES.has(ruleKind)) {
    return { vote: 0, reason: '미보유 상태 상태성 청산 신호 중립 처리' };
  }
  return { vote: signalToVote(decision.signal), reason: decision.reason };
}

export function evaluateSafeRule(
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
    return resolveSignalBookRuleVote(rule.kind, res, holding);
  } catch {
    return { vote: 0, reason: '봉 필드 부족' };
  }
}

const ETF_WEIGHT_SUM_MIN = 0.995;
const ETF_WEIGHT_SUM_MAX = 1.005;

export interface ConfirmedPriorBarSeries {
  bars: StoredBar[];
  captureWindow: EffectiveDailyCaptureWindow;
  source: 'morning_daily_bars' | 'daily_run';
}

/**
 * 종목별 직전 거래일 확정 일봉(`bar.date < dayCompact`)과 출처 확정 등급(`captureWindow`)을 함께 수집한다.
 * 동일 최신일에서는 `next_day_confirmed(3) > regular_post_close(2) > legacy/morning(1) > after_market_provisional(0)` 우선순위를 적용한다.
 */
export function loadConfirmedPriorBarsWithMeta(
  store: Store,
  dayCompact: string,
  notice?: ExchangeNotice,
): Map<string, ConfirmedPriorBarSeries> {
  const canonicalDay = normalizeCanonicalBarDate(dayCompact) ?? dayCompact.replaceAll('-', '');
  const result = new Map<string, ConfirmedPriorBarSeries>();
  const farFutureCutoff = '9999-12-31T23:59:59.999Z';
  const runs = store
    .dailyRuns()
    .filter((r) => /^\d{6}$/.test(r.code) && isQualifiedRawDailyRun(r))
    .sort((a, b) => compareQualifiedDailyRuns(a, b, notice));
  const runsByCode = new Map<string, typeof runs>();
  for (const run of runs) {
    const list = runsByCode.get(run.code);
    if (list) list.push(run);
    else runsByCode.set(run.code, [run]);
  }

  const morningBars =
    typeof store.morningRecentBarsWithMeta === 'function'
      ? store.morningRecentBarsWithMeta(addDays(canonicalDay, -380), canonicalDay, farFutureCutoff)
      : new Map(
          [...store.morningRecentBars(addDays(canonicalDay, -380), canonicalDay, farFutureCutoff).entries()].map(
            ([code, bars]) => [code, { bars, meta: undefined }] as const,
          ),
        );
  for (const [code, morningEntry] of morningBars) {
    if (!/^\d{6}$/.test(code)) continue;
    const sanitized = sanitizeConfirmedBars(morningEntry.bars, { beforeDayCompact: canonicalDay });
    if (!sanitized.ok || sanitized.bars.length === 0) continue;
    const existing = result.get(code);
    const effectiveMorningWindow = resolveMorningBarsCaptureWindow({
      bars: sanitized.bars,
      meta: morningEntry.meta,
      matchingDailyRuns: runsByCode.get(code),
      notice,
    });
    const candidatePriority = captureWindowPriority(effectiveMorningWindow);
    if (
      shouldReplaceConfirmedSeries(existing?.bars, sanitized.bars, {
        existingPriority: existing ? captureWindowPriority(existing.captureWindow) : -1,
        candidatePriority,
      })
    ) {
      result.set(code, {
        bars: sanitized.bars,
        captureWindow: effectiveMorningWindow,
        source: 'morning_daily_bars',
      });
    }
  }

  for (const run of runs) {
    const existing = result.get(run.code);
    const sanitized = sanitizeConfirmedBars(store.dailyBars(run.id), {
      beforeDayCompact: canonicalDay,
    });
    if (!sanitized.ok || sanitized.bars.length === 0) continue;
    const lastBarDate = sanitized.bars.at(-1)!.date;
    const effectiveWindow = resolveBarCaptureWindowFromRun(run, lastBarDate, notice);
    const candidatePriority = captureWindowPriority(effectiveWindow);
    if (
      shouldReplaceConfirmedSeries(existing?.bars, sanitized.bars, {
        existingPriority: existing ? captureWindowPriority(existing.captureWindow) : -1,
        candidatePriority,
      })
    ) {
      result.set(run.code, {
        bars: sanitized.bars,
        captureWindow: effectiveWindow,
        source: 'daily_run',
      });
    }
  }
  return result;
}

/**
 * 종목별 직전 거래일 확정 일봉(`bar.date < dayCompact`)을 수집한다.
 * 장 시작(09:00) 이후 중도 가동 시에도 당일 미확정 봉을 배제하고 직전 거래일 확정 일봉만 결정론적으로 사용한다.
 * 두 저장원(`morningBars`, `dailyRun`) 입구에서 날짜를 `YYYYMMDD`로 정규화·검증하고 동일 날짜 OHLCV 충돌 시 거부한다.
 * 서로 다른 저장원이 존재할 때는 마지막 확정 거래일이 더 최신인 시계열을 우선 선택하며,
 * 최신 거래일이 동일한 경우에는 `captureWindow` 우선순위, 그다음 더 긴 시계열을 선택한다.
 */
export function loadConfirmedPriorBars(
  store: Store,
  dayCompact: string,
  notice?: ExchangeNotice,
): Map<string, StoredBar[]> {
  const withMeta = loadConfirmedPriorBarsWithMeta(store, dayCompact, notice);
  const result = new Map<string, StoredBar[]>();
  for (const [code, entry] of withMeta) {
    result.set(code, entry.bars);
  }
  return result;
}

/**
 * 4대 직교 전략 계열별 다수결(`±1`) 및 Morning 20일 돌파 투표를 계산한다.
 * `volatility_breakout` 및 `volatilityParity`는 `assertRealtimeRule` 기준에 따라 원천 제외한다.
 * - `morning_20d` 직전 5일 저가 하향 이탈(`last.close <= low5`, `-1`)은 상태성 차익실현이 아닌 가격 지지선 붕괴(역추세 칼날 진입 차단) 필터이므로,
 *   `donchian_breakout`과 동일하게 기본값(`neutralizeFlatMorning20dBreakdown = false`)에서 `holding` 유무와 무관하게 `-1`을 유지한다(#463 M-1).
 */
export function evaluateDecorrelatedFamilies(
  bars: readonly StoredBar[],
  holding?: Holding,
  options?: { neutralizeFlatMorning20dBreakdown?: boolean },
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
      if (holding || !options?.neutralizeFlatMorning20dBreakdown) {
        breakoutSum -= 1;
        reasons.push('[돌파:morning_20d] 직전 5일 저가 하향 이탈');
      }
    }
  }
  const breakout = normalizeVote(breakoutSum);

  return { trend, squeeze, meanReversion, breakout, reasons, prev20High, relativeVolume };
}

export interface AlignedPortfolioLegsSuccess {
  ok: true;
  alignedLegs: { code: string; bars: StoredBar[] }[];
  commonDates: string[];
}

export interface AlignedPortfolioLegsFailure {
  ok: false;
  commonCount: number;
  minBars: number;
  reason: string;
}

/**
 * 다종목 포트폴리오 레그를 canonical `YYYYMMDD` 기준 날짜 교집합(inner join, 오름차순 정렬)으로 정렬한다.
 * 동일 날짜에 상이한 OHLCV 충돌이 감지되거나 교집합 길이가 `minBars` 미만이면 제외 사유를 반환한다.
 */
export function alignPortfolioLegsByDate(
  legs: readonly { code: string; bars: readonly StoredBar[] }[],
  minBars: number,
): AlignedPortfolioLegsSuccess | AlignedPortfolioLegsFailure {
  if (legs.length === 0) {
    return {
      ok: false,
      commonCount: 0,
      minBars,
      reason: '포트폴리오 레그 시계열 없음',
    };
  }
  const legMaps: Map<string, StoredBar>[] = [];
  for (const leg of legs) {
    const sanitized = sanitizeConfirmedBars(leg.bars);
    if (!sanitized.ok) {
      return {
        ok: false,
        commonCount: 0,
        minBars,
        reason: `포트폴리오 레그(${leg.code}) 동일 거래일(${sanitized.conflictDate}) OHLCV 충돌 감지`,
      };
    }
    const byDate = new Map<string, StoredBar>();
    for (const bar of sanitized.bars) {
      byDate.set(bar.date, bar);
    }
    legMaps.push(byDate);
  }
  const commonDates = [...legMaps[0].keys()]
    .filter((date) => legMaps.every((m) => m.has(date)))
    .sort((a, b) => a.localeCompare(b));
  if (commonDates.length < minBars) {
    return {
      ok: false,
      commonCount: commonDates.length,
      minBars,
      reason: `포트폴리오 레그 공통 거래일 교집합 부족(${commonDates.length}봉 < 최소 ${minBars}봉)`,
    };
  }
  const alignedLegs = legs.map((leg, idx) => ({
    code: leg.code,
    bars: commonDates.map((date) => legMaps[idx].get(date)!),
  }));
  return { ok: true, alignedLegs, commonDates };
}

/**
 * 전략 스튜디오 승격 후보(`candidate` / `paper_probation`, `toLegacyProjection(genome).compatible === true`)의
 * 고정 규칙 투표를 종목별로 최대 `±1`표로 정규화한다.
 * - 중립화된 후보(`vote === 0`)도 선행 비-0 후보가 없으면 기존 `hold`와 동일하게 `chosenEvidence`(및 `usedStudioIds`)에 기록되나,
 *   `chosenReason`은 기록하지 않아 거짓 매도 사유 노출을 차단한다(#458 · #463 N-3).
 */
export function evaluateStudioBridgeForSymbol(
  code: string,
  barsByCode: ReadonlyMap<string, StoredBar[]>,
  holding: Holding | undefined,
  promoted: readonly PromotedStudioCandidateInput[],
): {
  vote: VoteValue;
  evidence: PaperAutopilotStudioEvidence | null;
  reason: string | null;
  skippedReasons: string[];
} {
  const symbolBars = barsByCode.get(code);
  if (!symbolBars || symbolBars.length === 0 || promoted.length === 0) {
    return { vote: 0, evidence: null, reason: null, skippedReasons: [] };
  }

  let voteSum = 0;
  let chosenEvidence: PaperAutopilotStudioEvidence | null = null;
  let chosenReason: string | null = null;
  const skippedReasons: string[] = [];

  for (const item of promoted) {
    if (!isAutopilotArmableStudioCandidate(item)) continue;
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
        const resolved = resolveSignalBookRuleVote(rule.kind, decision, holding);
        const v = resolved.vote;
        voteSum += v;
        if (chosenEvidence === null || v !== 0) {
          chosenEvidence = {
            candidateId: item.candidateId,
            genomeId: item.genomeId,
            stage: item.stage,
            artifactHash: item.artifactHash,
            datasetSha: item.datasetSha,
          };
          // 중립화(v === 0) 시 거짓 매도 사유가 후보 reasons에 기록되지 않도록 0이 아닐 때만 사유를 기록한다.
          if (v !== 0) chosenReason = `[스튜디오:${rule.kind}] ${resolved.reason}`;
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
      const aligned = alignPortfolioLegsByDate(legs, minBars);
      if (!aligned.ok) {
        skippedReasons.push(`[스튜디오:${rule.kind}] ${aligned.reason}`);
        continue;
      }
      try {
        const res = targetWeights(aligned.alignedLegs, aligned.commonDates.length - 1, rule);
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
    skippedReasons,
  };
}

export interface SignalBookAllocationHolding {
  code: string;
  value: number;
  kind?: 'stock' | 'etf';
  /**
   * `reclamp` 시점 실제 계좌 보유로 확인되어 신규 포지션 슬롯 차감을 면제할지 여부.
   * 미지정 시 `true`(확정 보유 목록 직접 전달), 잔고 불확실·매도 완료 불일치 시 `false`로 보수 처리한다.
   */
  slotExempt?: boolean;
  /**
   * 보유 수량 > 0이나 유효한 양수 평가단가(`currentPrice → prevClose → avgPrice`)를
   * 확보하지 못한 경우 `true`로 표시한다(R3-1: 평가액 0 묵인 금지, 영향 범위 Fail-Closed 차단).
   */
  unvalued?: boolean;
}

/**
 * KIS 연결 상태의 잔고 스냅샷이 확정(정상·완료) 상태인지 판별한다(R3-4).
 * KIS 캐시는 조회 오류(`phase === 'error'`)·미완료(`complete === false`) 후에도 직전 `balance`를
 * 보존할 수 있으므로 `balance` 존재 여부만으로 확정값 취급하지 않는다.
 */
export function isConfirmedConnectionBalance(connection: ConnectionState | undefined): boolean {
  if (!connection || connection.balance === undefined) return false;
  return connection.status.phase === 'ready' && connection.status.complete === true;
}

/**
 * 보유 포지션 평가단가를 `buildAutopilotSignalBook`과 `reclampSignalBookForPolicy`에서
 * 동일한 우선순위(`currentPrice → prevClose → avgPrice`, 유한 양수만 채택)로 결정한다.
 */
export function resolvePositionValuationPrice(input: {
  currentPrice?: number | null;
  prevClose?: number | null;
  avgPrice?: number | null;
}): number {
  for (const candidate of [input.currentPrice, input.prevClose, input.avgPrice]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return 0;
}

export interface MergeHoldingsForReclampInput {
  localPositions: readonly {
    code: string;
    qty: number;
    kind: 'stock' | 'etf';
    currentPrice?: number | null;
    averagePrice?: number | null;
    updatedAt?: string;
  }[];
  accountPositions?: readonly {
    code: string;
    qty: number;
    price?: number | null;
    average?: number | null;
  }[];
  /** 계좌 잔고 스냅샷이 정상·완전 조회되었는지 여부. */
  accountBalanceConfirmed: boolean;
  resolveKind: (code: string) => 'stock' | 'etf';
  resolvePrevClose: (code: string) => number | null | undefined;
}

/**
 * `reclamp` 시 로컬 포지션 원장과 계좌 잔고 포지션을 보수적(Fail-Closed)으로 병합한다.
 * - 동일 종목의 두 관측이 다르면 노출 과소평가를 막기 위해 더 큰 평가액(`Math.max(localValue, accountValue)`)을 채택한다.
 * - 평가단가는 `build`와 동일하게 `currentPrice → prevClose → avgPrice` 우선순위를 공유한다.
 * - `maxPositions` 점유 수에는 두 관측의 합집합을 사용하되, 신규 포지션 슬롯 면제(`slotExempt`)는
 *   계좌 잔고가 확정되고 실제 계좌 보유 수량이 양수인 종목에만 부여한다(M1·M4).
 */
export function mergeHoldingsForReclamp(
  input: MergeHoldingsForReclampInput,
): SignalBookAllocationHolding[] {
  const localByCode = new Map<string, MergeHoldingsForReclampInput['localPositions'][number]>();
  for (const pos of input.localPositions) {
    if (pos.qty <= 0 || !/^\d{6}$/.test(pos.code)) continue;
    localByCode.set(pos.code, pos);
  }
  const accountByCode = new Map<
    string,
    NonNullable<MergeHoldingsForReclampInput['accountPositions']>[number]
  >();
  for (const pos of input.accountPositions ?? []) {
    if (pos.qty <= 0 || !/^\d{6}$/.test(pos.code)) continue;
    accountByCode.set(pos.code, pos);
  }

  const allCodes = [...new Set([...localByCode.keys(), ...accountByCode.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  const merged: SignalBookAllocationHolding[] = [];
  for (const code of allCodes) {
    const local = localByCode.get(code);
    const acct = accountByCode.get(code);
    const prevClose = input.resolvePrevClose(code);
    const localPrice = local
      ? resolvePositionValuationPrice({
          currentPrice: local.currentPrice,
          prevClose,
          avgPrice: local.averagePrice,
        })
      : 0;
    const acctPrice = acct
      ? resolvePositionValuationPrice({
          currentPrice: acct.price,
          prevClose,
          avgPrice: acct.average,
        })
      : 0;
    const localValue =
      local && (localPrice > 0 || acctPrice > 0)
        ? Math.max(0, local.qty * (localPrice > 0 ? localPrice : acctPrice))
        : 0;
    const acctValue =
      acct && (acctPrice > 0 || localPrice > 0)
        ? Math.max(0, acct.qty * (acctPrice > 0 ? acctPrice : localPrice))
        : 0;
    const unvalued = localPrice <= 0 && acctPrice <= 0;
    const kind: 'stock' | 'etf' =
      local?.kind === 'etf' || input.resolveKind(code) === 'etf' ? 'etf' : 'stock';
    merged.push({
      code,
      value: Math.max(localValue, acctValue),
      kind,
      slotExempt: input.accountBalanceConfirmed && acct !== undefined && acct.qty > 0,
      ...(unvalued ? { unvalued: true } : {}),
    });
  }
  return merged;
}

function readOptionalWeightLookup(
  lookup: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined,
  code: string,
): number | undefined {
  if (!lookup) return undefined;
  if (lookup instanceof Map) {
    return (lookup as ReadonlyMap<string, number>).get(code);
  }
  const rec = lookup as Readonly<Record<string, number>>;
  return Object.prototype.hasOwnProperty.call(rec, code) ? rec[code] : undefined;
}

/**
 * 지정 ETF 종목에 대해 단일 공유 불변식 검증기(`verifyEtfBasketInvariants`)를 통과하는
 * 신뢰 바스켓(`equity` + `cash` + `non_equity`)이 존재하는지 검증한다(M2 · #415 Fail-Closed).
 */
export function hasTrustedEtfBasket(
  etfBaskets:
    | ReadonlyMap<string, ReadonlyMap<string, number>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>
    | undefined,
  code: string,
  etfCashWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
  etfNonEquityWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>,
): boolean {
  if (!etfBaskets) return false;
  let constituents: ReadonlyMap<string, number> | Readonly<Record<string, number>> | undefined;
  if (etfBaskets instanceof Map) {
    constituents = (etfBaskets as ReadonlyMap<string, ReadonlyMap<string, number>>).get(code);
  } else {
    const rec = etfBaskets as Readonly<Record<string, Readonly<Record<string, number>>>>;
    constituents = Object.prototype.hasOwnProperty.call(rec, code) ? rec[code] : undefined;
  }
  if (!constituents || typeof constituents !== 'object') return false;
  const cashWeight = readOptionalWeightLookup(etfCashWeights, code);
  const nonEquityWeight = readOptionalWeightLookup(etfNonEquityWeights, code);
  return verifyEtfBasketInvariants({
    constituents,
    cashWeight,
    nonEquityWeight,
  }).ok;
}

export interface SignalBookAllocationInput {
  candidates: readonly PaperAutopilotCandidate[];
  policy: Pick<
    PaperAutopilotPolicy,
    'maxOrderAmount' | 'maxPositionAmount' | 'maxPositions' | 'minCashReservePct'
  > &
    Partial<Pick<PaperAutopilotPolicy, 'buyOrderMode'>>;
  risk: Pick<State['risk'], 'maxOrder' | 'maxPosition'>;
  cautiousMacro: boolean;
  holdings: readonly SignalBookAllocationHolding[];
  etfBaskets:
    | ReadonlyMap<string, ReadonlyMap<string, number>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>;
  etfCashWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  etfNonEquityWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  unvaluedHeldEtf: boolean;
  resolveSector: (code: string) => string | undefined;
  totalEquity: number | null;
  availableCash: number | null;
  /** KIS 계좌 잔고 스냅샷 확정 여부(`status.phase === 'ready' && status.complete`). 미확정 시 슬롯 면제·상향 복원 차단(R3-4). */
  balanceConfirmed?: boolean;
  /** true이면 클램프 전 원본 배정 예산(`originalAllocatedBudget`)을 절대 상한으로 적용한다(부재 시 하향 전용). */
  capByOriginalBudget?: boolean;
  /** true이면 구 스냅샷·잔고 미확정 상태에서 하향 클램프만 허용한다. */
  downwardOnly?: boolean;
}

export interface SignalBookCandidateAllocation {
  exposureRoom: number;
  allocatedBudget: number;
}

/**
 * `kis.etfWeights`가 반환한 바스켓이 `hasTrustedEtfBasket` 검증을 통과하지 못한 사유를
 * 민감정보·원시 본문 없이 짧은 정규화 코드로 요약한다(#401-2).
 */
export function summarizeUntrustedEtfBasket(weights: ReadonlyMap<string, number>): string {
  if (weights.size === 0) {
    return 'empty_basket(빈 구성비 바스켓)';
  }
  let sum = 0;
  for (const [compCode, weight] of weights) {
    if (
      !/^[0-9A-Z]{6}$/.test(compCode) ||
      typeof weight !== 'number' ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      weight > 1
    ) {
      return 'invalid_component_weight(개별 구성종목 코드·비중 범위 오류)';
    }
    sum += weight;
  }
  return `weight_sum_out_of_range(구성비 합계 ${(sum * 100).toFixed(2)}% 허용 범위 99.5~100.5% 이탈)`;
}

/**
 * 단일 정방향 선형 문자 스캔(`O(n)`)으로 `<...>` 태그 및 미종결 꼬리 `<...` 구간을 공백으로 치환한다(`#417`).
 * 정규식 역추적이나 중첩 `<` 잔존 없이 모든 `<` 시작 블록을 결정론적으로 제거한다.
 */
function stripAngleBracketBlocksLinear(input: string): string {
  if (!input.includes('<')) return input;
  const out: string[] = [];
  let inAngle = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (!inAngle) {
      if (ch === '<') {
        out.push(' ');
        inAngle = true;
      } else {
        out.push(ch);
      }
    } else if (ch === '>') {
      inAngle = false;
    }
  }
  return out.join('');
}

const IPV4_DOT_TOKEN_PATTERN =
  /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const INTERNAL_DOMAIN_TLD_SET: ReadonlySet<string> = new Set([
  'local',
  'internal',
  'corp',
  'lan',
  'intranet',
  'private',
  'arpa',
  'svc',
  'localhost',
]);

/**
 * 점(`.`)으로 분절된 복합 토큰(`seg1.seg2...`, 개별 세그먼트가 24자 미만인 경우 포함)이
 * 마스킹 대상 민감 토큰(IPv4·내부 도메인·JWT/JWS·세션키·`hex.hex`·서명 토큰·프리픽스 키 등)인지 판정한다(`#417`, `PR #418 m4`).
 * 일반 상태·수치·버전(`HTTP 500`, `0.995`, `99.5%`, `v1.2.3`) 및 짧은 일반 속성 경로(`res.body.getReader`, `output2.0.ratio`)는 보존한다.
 */
function shouldRedactDotSegmentedToken(token: string): boolean {
  const segments = token.split('.');
  if (segments.length < 2) return false;
  if (segments.length === 4 && IPV4_DOT_TOKEN_PATTERN.test(token)) {
    return true;
  }
  if (/^v\d{1,4}(?:\.\d{1,4}){1,3}$/i.test(token)) return false;
  if (/^\d+(?:\.\d+)+$/.test(token)) {
    if (segments.length === 2 && /^\d{1,4}\.\d{1,6}$/.test(token)) return false;
    const digitCount = segments.reduce((acc, s) => acc + s.length, 0);
    return digitCount >= 8;
  }
  const lastSegLower = segments.at(-1)!.toLowerCase();
  if (
    INTERNAL_DOMAIN_TLD_SET.has(lastSegLower) &&
    segments.every((s) => s.length >= 1 && /^[A-Za-z0-9_-]+$/.test(s)) &&
    /[A-Za-z]/.test(segments[0]!)
  ) {
    return true;
  }
  if (segments.some((s) => /^ey[IJ][A-Za-z0-9+/=_-]{2,}/.test(s)) || /[+/=]/.test(token)) {
    return true;
  }
  if (token.length >= 24) {
    return true;
  }
  if (/(?:^|[._-])(?:sk|pk|rk|ak|tok|key|sec)[_-]/i.test(token)) {
    return true;
  }
  const isPureLowerDiagnosticWords = segments.every((s) => /^[a-z]{2,15}$/.test(s));
  if (
    !isPureLowerDiagnosticWords &&
    /(?:^|[._-])(?:j?session(?:id)?|phpsessid|aspsessionid|connect[_-]?sid|sid|csrf|xsrf|auth|token|secret|passwd|pwd)(?:$|[._-])/i.test(
      token,
    )
  ) {
    return true;
  }
  if (
    segments.every((s) => /^[0-9a-f]{4,}$/i.test(s)) &&
    /[a-f]/i.test(token) &&
    /\d/.test(token)
  ) {
    return true;
  }
  if (token.length >= 14) {
    const alnumMixedSegs = segments.filter(
      (s) => s.length >= 4 && /[A-Za-z]/.test(s) && /\d/.test(s),
    );
    const hasMixedCaseAndDigit = /[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token);
    const hasHexHashSeg = segments.some(
      (s) => s.length >= 6 && /^[0-9a-f]+$/i.test(s) && /[a-f]/i.test(s) && /\d/.test(s),
    );
    if (alnumMixedSegs.length >= 2 && (hasMixedCaseAndDigit || hasHexHashSeg)) {
      return true;
    }
  }
  return false;
}

/**
 * `kis.etfWeights(code)` 호출 예외를 민감 자격증명·URL·원시 응답 본문 노출 없이
 * 안전한 정규화 사유 코드 및 요약 문구로 변환한다(#401-2).
 */
export function summarizeEtfWeightsFailure(error: unknown): string {
  if (error && typeof error === 'object' && Array.isArray((error as { issues?: unknown }).issues)) {
    const rawIssues = (error as { issues: unknown[] }).issues;
    const issues = rawIssues.filter(
      (iss): iss is { path?: unknown; code?: unknown } =>
        Boolean(iss) && typeof iss === 'object',
    );
    if (issues.some((iss) => Array.isArray(iss.path) && iss.path[0] === 'rt_cd')) {
      return 'rt_cd_nonzero(응답 결과 코드 비정상)';
    }
    const output2RootIssue = issues.find(
      (iss) => Array.isArray(iss.path) && iss.path.length === 1 && iss.path[0] === 'output2',
    );
    if (output2RootIssue) {
      if (output2RootIssue.code === 'too_small') {
        return 'empty_output2(output2 빈 배열 · 모의 미지원 또는 구성종목 미제공)';
      }
      return 'missing_output2(output2 필드 누락·형식 불일치)';
    }
    return 'schema_mismatch(구성종목 응답 스키마 불일치)';
  }

  const rawMsg =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const trimmedMsg = rawMsg.trim();
  if (trimmedMsg === 'ETF 구성비 합계 확인 필요') {
    return 'weight_sum_out_of_range(ETF 구성비 합계 확인 필요 · 100종목 절삭 또는 비중 합계 이탈)';
  }
  if (trimmedMsg === 'ETF 구성비 확인 필요') {
    return 'invalid_component_weight(ETF 구성비 확인 필요 · 개별 비중 범위/중복 오류)';
  }
  if (trimmedMsg === 'ETF 구성비 미확인') {
    return 'unverified_basket(ETF 구성비 미확인)';
  }

  if (error instanceof KisFailure) {
    const safeKind = /^[a-z0-9_-]{1,32}$/i.test(error.kind) ? error.kind : 'unknown';
    const redactedCode =
      typeof error.code === 'string' ? redactSensitive(error.code.trim(), [], process.env, 32) : '';
    const safeCode =
      redactedCode &&
      !redactedCode.includes('[REDACTED]') &&
      /^[A-Za-z0-9_.-]{1,20}$/.test(redactedCode)
        ? redactedCode
        : null;
    const safeStatus =
      typeof error.httpStatus === 'number' &&
      Number.isInteger(error.httpStatus) &&
      error.httpStatus >= 100 &&
      error.httpStatus <= 599
        ? error.httpStatus
        : null;
    const parts = [
      `kind=${safeKind}`,
      safeCode ? `code=${safeCode}` : null,
      safeStatus !== null ? `http=${safeStatus}` : null,
    ].filter((p): p is string => p !== null);
    return `kis_api_error(${parts.join(', ')})`;
  }

  if (!trimmedMsg) {
    return 'request_failed(구성비 조회 예외)';
  }

  // R2-Major2 + #417: 선절단이나 마스킹 마커 삽입 전에 닫힌·미종결 꼬리 JSON 객체/배열/태그(단방향 선형 스캔)/URL을 먼저 제거해
  // 거대·불완전 원시 응답 조각 노출을 원천 차단하고, 최종 80자 절단은 redactSensitive에 위임해 [REDACTED] 경계를 보존한다.
  const boundedRaw = trimmedMsg.length > 16_384 ? trimmedMsg.slice(0, 16_384) : trimmedMsg;
  const structureStripped = stripAngleBracketBlocksLinear(
    boundedRaw
      .replace(/https?:\/\/\S+/gi, '[URL]')
      .replace(/\{[\s\S]*$/g, '[RAW_BODY_OMITTED]')
      .replace(
        /\[\s*(?:\]|(?:\{|"|'|-?\d|true\b|false\b|null\b|\[)[\s\S]*$)/g,
        '[RAW_BODY_OMITTED]',
      )
      .replace(
        /"[^"\r\n]{1,64}"\s*:\s*(?:"[^"]*"|-?\d+(?:\.\d+)?|true\b|false\b|null\b)/g,
        '[RAW_BODY_OMITTED]',
      ),
  );
  const preRedacted = redactSensitive(structureStripped, [], process.env, MAX_REDACT_INPUT_LENGTH);
  const tokenStripped = preRedacted
    .replace(/(?:[A-Za-z0-9+/=_-]+\.)*\[REDACTED\](?:\.[A-Za-z0-9+/=_-]+)*/g, '[REDACTED]')
    .replace(
      /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]+(?:\.[A-Za-z0-9+/=_-]+)+(?![A-Za-z0-9+/=_-])/g,
      (match) => (shouldRedactDotSegmentedToken(match) ? '[REDACTED]' : match),
    )
    .replace(
      /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{24,}(?![A-Za-z0-9+/=_-])/g,
      '[REDACTED]',
    )
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  const postRedacted = redactSensitive(tokenStripped, [], process.env, 80).trim();
  return `request_failed(${postRedacted || '구성비 조회 예외'})`;
}

/**
 * 잔여 노출 한도(`remainingExposureCap`)를 기초 비중(`weight`)으로 나눈 안전 정수 주문 가능 한도를 계산한다.
 * 초소형 양수 비중(`1.9e-12`, `1e-305` 등)에서 `quotient`가 `Number.MAX_SAFE_INTEGER`를 초과해
 * `room - 1 === room`으로 무한 루프에 빠지지 않도록 `safeCap` 선클램프와 단조 감소 불변식 가드를 강제한다(R2-Major1).
 */
export function safeWeightedRoom(
  remainingExposureCap: number,
  weight: number,
  maxRoom?: number,
): number {
  if (
    !Number.isFinite(remainingExposureCap) ||
    remainingExposureCap <= 0 ||
    !Number.isFinite(weight) ||
    weight <= 0
  ) {
    return 0;
  }
  const safeCap = Math.max(
    0,
    Math.min(
      typeof maxRoom === 'number' && Number.isFinite(maxRoom)
        ? Math.floor(maxRoom)
        : Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER,
    ),
  );
  if (safeCap <= 0) {
    return 0;
  }
  const quotient = remainingExposureCap / weight;
  let room =
    !Number.isFinite(quotient) || quotient >= safeCap
      ? safeCap
      : Math.max(0, Math.floor(quotient));
  while (room > 0 && room * weight > remainingExposureCap) {
    const next = room - 1;
    if (next >= room || next < 0) return 0;
    room = next;
  }
  return room;
}

function createComponentsResolver(
  etfBaskets:
    | ReadonlyMap<string, ReadonlyMap<string, number>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>,
): (code: string) => [string, number][] {
  const basketMap =
    etfBaskets instanceof Map
      ? (etfBaskets as ReadonlyMap<string, ReadonlyMap<string, number>>)
      : null;
  const basketRec =
    basketMap === null
      ? (etfBaskets as Readonly<Record<string, Readonly<Record<string, number>>>>)
      : null;
  return (code: string): [string, number][] => {
    if (basketMap !== null) {
      const m = basketMap.get(code);
      return m && m.size > 0 ? [...m.entries()] : [[code, 1]];
    }
    const rec =
      basketRec !== null && Object.prototype.hasOwnProperty.call(basketRec, code)
        ? basketRec[code]
        : undefined;
    const entries: [string, number][] = rec ? Object.entries(rec) : [];
    return entries.length > 0 ? entries : [[code, 1]];
  };
}

interface HoldingsExposureSummary {
  unvaluedGlobalBlock: boolean;
  unknownHeldEtfExposure: number;
  constituentExposure: Map<string, number>;
  sectorExposure: Map<string, number>;
  unclassifiedSectorExposure: number;
  slotExemptCodes: Set<string>;
}

function summarizeHoldingsExposure(params: {
  holdings: readonly SignalBookAllocationHolding[];
  etfBaskets:
    | ReadonlyMap<string, ReadonlyMap<string, number>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>;
  etfCashWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  etfNonEquityWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  unvaluedHeldEtf: boolean;
  effectiveBalanceConfirmed: boolean;
  componentsOf: (code: string) => [string, number][];
  resolveSector: (code: string) => string | undefined;
}): HoldingsExposureSummary {
  const constituentExposure = new Map<string, number>();
  const sectorExposure = new Map<string, number>();
  const slotExemptCodes = new Set<string>();
  let unclassifiedSectorExposure = 0;
  let unknownHeldEtfExposure = 0;
  let unvaluedGlobalBlock = Boolean(params.unvaluedHeldEtf);

  for (const h of params.holdings) {
    if (params.effectiveBalanceConfirmed && h.slotExempt !== false) {
      slotExemptCodes.add(h.code);
    }
    const isUnvaluedHolding =
      Boolean(h.unvalued) ||
      !Number.isFinite(h.value) ||
      h.value < 0 ||
      (h.kind === 'etf' && h.value <= 0);
    if (isUnvaluedHolding) {
      unvaluedGlobalBlock = true;
      continue;
    }
    const heldValue = Math.max(0, h.value);
    if (
      h.kind === 'etf' &&
      !hasTrustedEtfBasket(
        params.etfBaskets,
        h.code,
        params.etfCashWeights,
        params.etfNonEquityWeights,
      )
    ) {
      // #401-2: 평가액 V_e > 0이 확정된 보유 미확인 ETF는 임의 단일 종목·섹터 100% 집중 최악 상한으로 합산한다.
      unknownHeldEtfExposure += heldValue;
      continue;
    }
    for (const [compCode, weight] of params.componentsOf(h.code)) {
      if (weight <= 0) continue;
      const added = heldValue * weight;
      constituentExposure.set(compCode, (constituentExposure.get(compCode) ?? 0) + added);
      const rawSec = params.resolveSector(compCode);
      const sec = rawSec?.trim() ? rawSec.trim() : undefined;
      if (sec) {
        sectorExposure.set(sec, (sectorExposure.get(sec) ?? 0) + added);
      } else {
        unclassifiedSectorExposure += added;
      }
    }
    if (h.kind === 'etf') {
      const heldNonEquity = readOptionalWeightLookup(params.etfNonEquityWeights, h.code) ?? 0;
      if (heldNonEquity > 0) {
        // #415: 비주식 잔여 비중(<= 0.005)은 절대 노출 0으로 숨기지 않고 최악 상한(100% 중첩)에 합산한다.
        unknownHeldEtfExposure += heldValue * heldNonEquity;
      }
    }
  }

  return {
    unvaluedGlobalBlock,
    unknownHeldEtfExposure,
    constituentExposure,
    sectorExposure,
    unclassifiedSectorExposure,
    slotExemptCodes,
  };
}

function computeCandidateWorstCaseExposureRoom(params: {
  cand: Pick<PaperAutopilotCandidate, 'code' | 'kind' | 'sector'>;
  effectiveMaxPosition: number;
  unknownHeldEtfExposure: number;
  constituentExposure: ReadonlyMap<string, number>;
  sectorExposure: ReadonlyMap<string, number>;
  unclassifiedSectorExposure: number;
  etfBaskets:
    | ReadonlyMap<string, ReadonlyMap<string, number>>
    | Readonly<Record<string, Readonly<Record<string, number>>>>;
  etfCashWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  etfNonEquityWeights?: ReadonlyMap<string, number> | Readonly<Record<string, number>>;
  componentsOf: (code: string) => [string, number][];
  resolveSector: (code: string) => string | undefined;
}): {
  room: number;
  weights: [string, number][];
  sectorWeights: Map<string, number>;
  unclassifiedWeight: number;
  candNonEquityWeight: number;
} {
  // 불변식 2: 구성비 미확인 ETF 자체에 대한 신규 매수 후보는 항상 노출 여유 0원으로 차단
  if (
    params.cand.kind === 'etf' &&
    !hasTrustedEtfBasket(
      params.etfBaskets,
      params.cand.code,
      params.etfCashWeights,
      params.etfNonEquityWeights,
    )
  ) {
    return {
      room: 0,
      weights: [],
      sectorWeights: new Map<string, number>(),
      unclassifiedWeight: 0,
      candNonEquityWeight: 0,
    };
  }

  const candNonEquityWeight =
    params.cand.kind === 'etf'
      ? Math.max(0, readOptionalWeightLookup(params.etfNonEquityWeights, params.cand.code) ?? 0)
      : 0;
  const effectiveCap = Math.max(0, params.effectiveMaxPosition - params.unknownHeldEtfExposure);
  const weights = params.componentsOf(params.cand.code);
  const sectorWeights = new Map<string, number>();
  let unclassifiedWeight = candNonEquityWeight;

  for (const [compCode, weight] of weights) {
    if (weight <= 0) continue;
    const rawSec =
      params.resolveSector(compCode) ??
      (compCode === params.cand.code ? params.cand.sector : undefined);
    const sec = rawSec?.trim() ? rawSec.trim() : undefined;
    if (sec) {
      sectorWeights.set(sec, (sectorWeights.get(sec) ?? 0) + weight);
    } else {
      unclassifiedWeight += weight;
    }
  }

  if (effectiveCap <= 0) {
    return { room: 0, weights, sectorWeights, unclassifiedWeight, candNonEquityWeight };
  }

  let constituentRoom = params.effectiveMaxPosition;
  for (const [compCode, weight] of weights) {
    if (weight <= 0) continue;
    const rem = effectiveCap - (params.constituentExposure.get(compCode) ?? 0);
    constituentRoom = Math.min(
      constituentRoom,
      safeWeightedRoom(rem, weight + candNonEquityWeight, params.effectiveMaxPosition),
    );
  }
  if (candNonEquityWeight > 0) {
    let maxExistingConstituentExposure = 0;
    for (const exp of params.constituentExposure.values()) {
      if (exp > maxExistingConstituentExposure) maxExistingConstituentExposure = exp;
    }
    constituentRoom = Math.min(
      constituentRoom,
      safeWeightedRoom(
        effectiveCap - maxExistingConstituentExposure,
        candNonEquityWeight,
        params.effectiveMaxPosition,
      ),
    );
  }

  let sectorRoom = params.effectiveMaxPosition;
  for (const [sec, secWeight] of sectorWeights) {
    if (secWeight <= 0) continue;
    const rem = effectiveCap - ((params.sectorExposure.get(sec) ?? 0) + params.unclassifiedSectorExposure);
    sectorRoom = Math.min(
      sectorRoom,
      safeWeightedRoom(rem, secWeight + unclassifiedWeight, params.effectiveMaxPosition),
    );
  }
  if (unclassifiedWeight > 0) {
    let maxOtherKnownSectorExposure = 0;
    for (const [knownSec, exp] of params.sectorExposure) {
      if (!sectorWeights.has(knownSec) && exp > maxOtherKnownSectorExposure) {
        maxOtherKnownSectorExposure = exp;
      }
    }
    const remUnclassified =
      effectiveCap - (maxOtherKnownSectorExposure + params.unclassifiedSectorExposure);
    sectorRoom = Math.min(
      sectorRoom,
      safeWeightedRoom(remUnclassified, unclassifiedWeight, params.effectiveMaxPosition),
    );
  }

  return {
    room: Math.max(0, Math.floor(Math.min(constituentRoom, sectorRoom))),
    weights,
    sectorWeights,
    unclassifiedWeight,
    candNonEquityWeight,
  };
}

/**
 * SignalBook 후보별 노출 한도(`exposureRoom`)와 배정 예산(`allocatedBudget`)을 결정론적으로 계산하는 순수 함수.
 * `buildAutopilotSignalBook`과 `reclampSignalBook`(`service.ts`)이 업종(`sectorExposure`),
 * ETF 기초자산(`constituentExposure`), 확정 평가액 보유 미확인 ETF 최악 상한(`unknownHeldEtfExposure`) 차감을 100% 공유한다.
 *
 * 배분 및 단조성 계약(m4 · #401-2):
 * - 후보는 우선순위 순(보유 우선 → 비거부 → 총점 내림차순 → 상대거래량 내림차순 → 코드 오름차순)으로 순차 재배분된다.
 * - 가격/평가액 자체가 미확정(`unvalued` / `!Number.isFinite(value)` / `value < 0`, 보유 ETF는 `value <= 0` 포함)인 보유 자산이
 *   1건이라도 존재하거나 `unvaluedHeldEtf === true`이면 전역 Fail-Closed(`exposureRoom: 0, allocatedBudget: 0`)를 유지한다.
 * - 평가액 `V_e > 0`이 확정된 보유 미확인 ETF는 합산 `V_unknown_etf` 전액을 모든 기초자산·섹터(미분류 최악 중첩 포함)에
 *   100% 집중 가정으로 보수 차감하여 `기존 노출 + 신규 배정 합 + V_unknown_etf <= 한도` 불변식을 수학적으로 보존한다.
 */
export function allocateSignalBookBudgets(
  input: SignalBookAllocationInput,
): SignalBookCandidateAllocation[] {
  if (input.unvaluedHeldEtf) {
    return input.candidates.map(() => ({ exposureRoom: 0, allocatedBudget: 0 }));
  }

  const componentsOf = createComponentsResolver(input.etfBaskets);
  const effectiveMaxPosition = Math.max(
    0,
    Math.min(input.policy.maxPositionAmount, input.risk.maxPosition),
  );
  const effectiveMaxOrder = Math.max(0, Math.min(input.policy.maxOrderAmount, input.risk.maxOrder));
  const effectiveMinCashReservePct = Math.max(
    AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
    input.policy.minCashReservePct,
  );
  const macroScale = input.cautiousMacro ? 0.5 : 1;
  const macroScaledMaxOrder = Math.floor(effectiveMaxOrder * macroScale);
  const effectiveBalanceConfirmed =
    input.balanceConfirmed ?? (input.totalEquity !== null && input.availableCash !== null);

  const exposureState = summarizeHoldingsExposure({
    holdings: input.holdings,
    etfBaskets: input.etfBaskets,
    etfCashWeights: input.etfCashWeights,
    etfNonEquityWeights: input.etfNonEquityWeights,
    unvaluedHeldEtf: input.unvaluedHeldEtf,
    effectiveBalanceConfirmed,
    componentsOf,
    resolveSector: input.resolveSector,
  });
  if (exposureState.unvaluedGlobalBlock) {
    return input.candidates.map(() => ({ exposureRoom: 0, allocatedBudget: 0 }));
  }

  const { constituentExposure, sectorExposure, slotExemptCodes } = exposureState;
  let { unclassifiedSectorExposure, unknownHeldEtfExposure } = exposureState;

  // Fail-Closed (m3 · R3-4 · R3-6):
  // - totalEquity / availableCash를 각각 독립 검증해 한쪽이 null이어도 다른 쪽의 비유한·음수·0 값을 놓치지 않는다.
  // - build(비하향 전용)에서 balanceConfirmed === false이면 캐시 잔고로 신규 예산을 배정하지 않는다.
  const equityProvided = input.totalEquity !== null && input.totalEquity !== undefined;
  const cashProvided = input.availableCash !== null && input.availableCash !== undefined;
  const invalidEquity =
    equityProvided && (!Number.isFinite(input.totalEquity!) || input.totalEquity! <= 0);
  const invalidOrZeroCash =
    cashProvided && (!Number.isFinite(input.availableCash!) || input.availableCash! <= 0);

  let remainingPool: number;
  if (invalidEquity || invalidOrZeroCash) {
    remainingPool = 0;
  } else if (!effectiveBalanceConfirmed && !input.downwardOnly) {
    remainingPool = 0;
  } else if (!equityProvided || !cashProvided) {
    remainingPool = Infinity;
  } else {
    remainingPool = Math.floor(
      Math.max(
        0,
        input.availableCash! - Math.ceil(input.totalEquity! * (effectiveMinCashReservePct / 100)),
      ) * macroScale,
    );
  }
  let openPositionSlots = Math.max(0, input.policy.maxPositions - input.holdings.length);

  const allocations: SignalBookCandidateAllocation[] = [];
  for (const cand of input.candidates) {
    // m2: 부분 스냅샷(신규 ETF 메타 존재하나 해당 후보의 originalAllocatedBudget 누락)은 양쪽 값 모두 하향 전용
    const candidateDownwardOnly =
      Boolean(input.downwardOnly) ||
      (Boolean(input.capByOriginalBudget) && cand.originalAllocatedBudget === undefined);

    const { room, weights, sectorWeights, unclassifiedWeight, candNonEquityWeight } =
      computeCandidateWorstCaseExposureRoom({
        cand,
        effectiveMaxPosition,
        unknownHeldEtfExposure,
        constituentExposure,
        sectorExposure,
        unclassifiedSectorExposure,
        etfBaskets: input.etfBaskets,
        etfCashWeights: input.etfCashWeights,
        etfNonEquityWeights: input.etfNonEquityWeights,
        componentsOf,
        resolveSector: input.resolveSector,
      });

    let exposureRoom = cand.vetoed ? 0 : room;
    if (candidateDownwardOnly) {
      exposureRoom = Math.min(exposureRoom, cand.exposureRoom);
    }
    exposureRoom = Math.max(0, Math.floor(exposureRoom));

    // M4: 최초 스냅샷의 cand.heldQty가 아닌 현재 시점 확정 보유 목록(slotExemptCodes)으로만 슬롯 면제 판정
    const isSlotExempt = slotExemptCodes.has(cand.code);
    if (
      cand.vetoed ||
      cand.votes.totalScore < 1 ||
      exposureRoom <= 0 ||
      (!isSlotExempt && openPositionSlots <= 0)
    ) {
      allocations.push({ exposureRoom, allocatedBudget: 0 });
      continue;
    }

    let budget = Math.max(0, Math.min(macroScaledMaxOrder, exposureRoom, remainingPool));
    if (candidateDownwardOnly) {
      budget = Math.min(budget, cand.allocatedBudget);
    } else if (input.capByOriginalBudget) {
      budget = Math.min(budget, cand.originalAllocatedBudget!);
    }
    budget = Math.max(0, Math.floor(budget));

    const minOneShareBudget = computeMinOneShareRequiredBudget({
      buyOrderMode: input.policy.buyOrderMode,
      kind: cand.kind,
      entryTriggerPrice: cand.entryTriggerPrice,
      stopPrice: cand.stopPrice,
      lastClose: cand.lastClose,
    });
    if (budget < minOneShareBudget) {
      budget = 0;
    }

    allocations.push({ exposureRoom, allocatedBudget: budget });
    if (budget > 0) {
      if (Number.isFinite(remainingPool)) {
        remainingPool = Math.max(0, remainingPool - budget);
      }
      if (!isSlotExempt) {
        openPositionSlots = Math.max(0, openPositionSlots - 1);
      }
      for (const [compCode, weight] of weights) {
        if (weight <= 0) continue;
        constituentExposure.set(
          compCode,
          (constituentExposure.get(compCode) ?? 0) + budget * weight,
        );
      }
      for (const [sec, weight] of sectorWeights) {
        if (weight <= 0) continue;
        sectorExposure.set(sec, (sectorExposure.get(sec) ?? 0) + budget * weight);
      }
      if (unclassifiedWeight > candNonEquityWeight) {
        unclassifiedSectorExposure += budget * (unclassifiedWeight - candNonEquityWeight);
      }
      if (candNonEquityWeight > 0) {
        unknownHeldEtfExposure += budget * candNonEquityWeight;
      }
    }
  }
  return allocations;
}

function selectSignalBookSubscribedCodes(
  candidates: ReadonlyArray<
    Pick<PaperAutopilotCandidate, 'code' | 'heldQty' | 'vetoed' | 'allocatedBudget' | 'votes'>
  >,
  heldCodeList?: readonly string[],
): string[] {
  const subscribedCodes: string[] = [];
  const pushSub = (code: string) => {
    if (
      /^\d{6}$/.test(code) &&
      subscribedCodes.length < MAX_AUTOPILOT_WS_SUBSCRIPTIONS &&
      !subscribedCodes.includes(code)
    ) {
      subscribedCodes.push(code);
    }
  };
  const explicitHeldSet =
    heldCodeList !== undefined ? new Set(heldCodeList.filter((c) => /^\d{6}$/.test(c))) : null;
  const isHeld = (cand: Pick<PaperAutopilotCandidate, 'code' | 'heldQty'>): boolean =>
    explicitHeldSet !== null ? explicitHeldSet.has(cand.code) : cand.heldQty > 0;

  for (const cand of candidates) {
    if (isHeld(cand)) pushSub(cand.code);
  }
  if (explicitHeldSet !== null) {
    for (const heldCode of explicitHeldSet) {
      pushSub(heldCode);
    }
  }
  for (const cand of candidates) {
    if (!isHeld(cand) && !cand.vetoed && cand.allocatedBudget > 0 && cand.votes.totalScore >= 1) {
      pushSub(cand.code);
    }
  }
  for (const cand of candidates) {
    if (!cand.vetoed) pushSub(cand.code);
  }
  return subscribedCodes;
}

export interface ReclampSignalBookOptions {
  policy: Pick<
    PaperAutopilotPolicy,
    'maxOrderAmount' | 'maxPositionAmount' | 'maxPositions' | 'minCashReservePct'
  > &
    Partial<Pick<PaperAutopilotPolicy, 'buyOrderMode'>>;
  risk: Pick<State['risk'], 'maxOrder' | 'maxPosition'>;
  holdings: readonly SignalBookAllocationHolding[];
  totalEquity: number | null;
  availableCash: number | null;
  /** 계좌 잔고 확정 여부(`status.phase === 'ready' && status.complete`). false 시 상향 복원 및 슬롯 면제 전면 금지(R3-4). */
  balanceConfirmed?: boolean;
  resolveSector?: (code: string) => string | undefined;
  resolveKind?: (code: string) => 'stock' | 'etf';
}

/**
 * 정책·위험 한도 변경 시 기존 `SignalBook`의 종목별 `exposureRoom`·`allocatedBudget`을 재계산한다.
 * - Fail-Closed (a) / R3-4: 구 스냅샷이거나 잔고가 미확정(`balanceConfirmed === false` 또는 null)이면 하향 클램프만 허용하고 슬롯 면제를 금지한다.
 * - Fail-Closed (b): 신규 스냅샷의 한도 상향 복원은 클램프 전 `originalAllocatedBudget`을 절대 초과하지 않으며,
 *   원본 예산이 누락된 부분 스냅샷 후보는 `exposureRoom`과 `allocatedBudget` 모두 하향 전용으로 제한한다(m2).
 * - Fail-Closed (c) / M2 · #401-2: 보유 ETF 평가단가가 미확정(`unvaluedHeldEtf` 또는 `unvalued`/`value <= 0`)이면
 *   전면 `0`원으로 차단하고, 양수 평가액이 확정된 구성비 미확인 보유 ETF는 전 종목·섹터 최악 상한(`100%` 집중) 노출로 보수 차감한다.
 * - M4: 신규 포지션 슬롯 면제는 최초 스냅샷 `heldQty`가 아니라 `reclamp` 시점 확정 보유 목록으로만 판정한다.
 */
export function reclampSignalBook(
  book: PaperAutopilotSignalBook,
  options: ReclampSignalBookOptions,
): PaperAutopilotSignalBook {
  const isLegacySnapshot = book.etfBaskets === undefined || book.unvaluedHeldEtf === undefined;
  const missingBalance = options.totalEquity === null || options.availableCash === null;
  const effectiveBalanceConfirmed = options.balanceConfirmed !== false && !missingBalance;
  const downwardOnly = isLegacySnapshot || !effectiveBalanceConfirmed;
  const snapshotSectors = book.constituentSectors ?? {};
  const candidateSectors = new Map<string, string>();
  const candidateKinds = new Map<string, 'stock' | 'etf'>();
  for (const cand of book.candidates) {
    if (cand.sector) candidateSectors.set(cand.code, cand.sector);
    candidateKinds.set(cand.code, cand.kind);
  }
  const normalizedHoldings: SignalBookAllocationHolding[] = options.holdings.map((h) => {
    const resolvedKind: 'stock' | 'etf' =
      h.kind === 'etf' ||
      options.resolveKind?.(h.code) === 'etf' ||
      candidateKinds.get(h.code) === 'etf'
        ? 'etf'
        : 'stock';
    return {
      ...h,
      kind: resolvedKind,
      // 잔고 미확정 시 보수적으로 슬롯 면제 불허(M4·R3-4)
      slotExempt: effectiveBalanceConfirmed ? h.slotExempt : false,
    };
  });
  const hasTrulyUnvaluedHeldEtf = normalizedHoldings.some(
    (h) => h.kind === 'etf' && (Boolean(h.unvalued) || !Number.isFinite(h.value) || h.value <= 0),
  );
  const effectiveUnvaluedHeldEtf = Boolean(book.unvaluedHeldEtf) || hasTrulyUnvaluedHeldEtf;
  const resolveSector = (code: string): string | undefined =>
    options.resolveSector?.(code) ??
    (Object.prototype.hasOwnProperty.call(snapshotSectors, code) ? snapshotSectors[code] : undefined) ??
    candidateSectors.get(code);

  const allocations = allocateSignalBookBudgets({
    candidates: book.candidates,
    policy: options.policy,
    risk: options.risk,
    cautiousMacro: book.cautiousMacro,
    holdings: normalizedHoldings,
    etfBaskets: book.etfBaskets ?? {},
    etfCashWeights: book.etfCashWeights,
    etfNonEquityWeights: book.etfNonEquityWeights,
    unvaluedHeldEtf: effectiveUnvaluedHeldEtf,
    resolveSector,
    totalEquity: options.totalEquity,
    availableCash: options.availableCash,
    balanceConfirmed: effectiveBalanceConfirmed,
    capByOriginalBudget: !downwardOnly,
    downwardOnly,
  });

  const rawNextCandidates = book.candidates.map((cand, idx) => ({
    ...cand,
    exposureRoom: allocations[idx].exposureRoom,
    allocatedBudget: allocations[idx].allocatedBudget,
  }));
  const subscribedCodes = selectSignalBookSubscribedCodes(
    rawNextCandidates,
    normalizedHoldings.map((h) => h.code),
  );
  const subSet = new Set(subscribedCodes);
  const nextCandidates = rawNextCandidates.map((cand) => ({
    ...cand,
    subscribed: subSet.has(cand.code),
  }));

  return {
    ...book,
    subscribedCodes,
    candidates: nextCandidates,
  };
}

/**
 * item:570 PR-A2 설계 C: 체결 종료 확정 후 미사용 잔여 예산 차순위 재배분 입력.
 * 일반 위험 한도/정책 변경 재클램프(`reclampSignalBook`)와 명확히 분리된 명시적 체결 정산 재배분 모드 전용이다.
 */
export interface SettlementReallocationOptions {
  policy: ReclampSignalBookOptions['policy'];
  risk: ReclampSignalBookOptions['risk'];
  holdings: readonly SignalBookAllocationHolding[];
  totalEquity: number | null;
  /** 계좌 잔고 확정 여부. 미확정이면 재배분을 수행하지 않는다(Fail-Closed). */
  balanceConfirmed: boolean;
  /** `resolveAutopilotTradableCash` 결과(비음수). */
  tradableCash: number;
  /** 가용현금 출처(`settlement`: D+2 확정, `dnca_fallback`: D+0 보수 폴백). */
  cashSource: AutopilotTradableCashSource;
  /** 잔고 스냅샷이 최신 체결을 아직 반영하지 못한 stale 구간이면 `true`(당일 체결 매수액 보수 차감). */
  settlementStale: boolean;
  /** 당일 체결 매수 금액 합계(확정 불가 시 `null`). */
  todayFilledBuyAmount: number | null;
  /** 미체결 매수 예약액(지정가 `price*remaining` + 시장가 상한가 예약액). 확정 불가 시 `null`. */
  pendingBuyReserved: number | null;
  /** 실제 보유 수량 > 0 종목(신규 예산 배정 제외). */
  heldCodes: ReadonlySet<string>;
  /** 당일 `entry` claim이 소비된 종목(신규 예산 배정 제외). */
  entryClaimedCodes: ReadonlySet<string>;
  /** 비보유 상태로 미체결 매수 주문이 걸려 있어 포지션 슬롯을 점유하는 종목. */
  pendingBuyCodes?: ReadonlySet<string>;
  resolveSector?: (code: string) => string | undefined;
  resolveKind?: (code: string) => 'stock' | 'etf';
}

export interface SettlementReallocationResult {
  /** 재배분 계산 수행 여부(`false`면 `book`은 입력 그대로이며 `reason`에 Fail-Closed 사유). */
  ok: boolean;
  reason: string;
  book: PaperAutopilotSignalBook;
  /** 예산·상한·구독 집합 중 하나라도 바뀌었는지 여부. */
  changed: boolean;
  excludedCodes: string[];
  lockedCodes: string[];
  promotedCodes: string[];
  /** 차순위 후보에 배분 가능했던 신규 풀(원). */
  pool: number;
  /** 풀 산정 시 차감한 금액(미체결 예약액 + 필요 시 당일 체결 매수액). */
  deduction: number;
}

/**
 * item:570 PR-A2 설계 C: 자율 매수 주문 체결 종료 확정 후 미사용 잔여 예산을 차순위 후보에 동적 재배분한다(순수 함수).
 *
 * 불변식:
 * - 보유(`heldCodes`)·당일 `entry` claim 소비(`entryClaimedCodes`) 종목은 `allocatedBudget = 0`,
 *   `originalAllocatedBudget = 0`으로 고정해 이후 일반 재클램프에서도 풀을 재점유하지 못한다(실제 보유 평가액만 노출·섹터·슬롯에 반영).
 * - 미진입 유효 상위 후보(`allocatedBudget > 0`)는 예산을 뺏지 않고 잠금 유지한다(하향 전용 · 현재 한도 내).
 * - 남는 풀 = `(가용현금 - 최소예비현금) * 거시배율 - 미체결 예약액 - [D+0 폴백·stale 시 당일 체결 매수액] - 잠금 예산 합`.
 *   D+2 `settlementCash` 최신 반영 시에는 당일 체결 매수액이 이미 차감되어 있으므로 다시 빼지 않는다(이중 차감 방지).
 * - 차순위 후보(비보유·무 claim·`totalScore >= 1`·비거부)만 `maxOrderAmount`·`exposureRoom`·섹터/ETF 한도·
 *   1주 최소 예산 범위 안에서 배정하고 `originalAllocatedBudget` 기준선을 승격한다.
 *   이후 일반 `reclampSignalBook`은 승격된 상한을 넘지 못한다(위험 한도 상향 복원 금지 유지).
 * - 잔고 미확정·구 스냅샷·미확정 시장가 예약·체결액 미확정·미평가 보유 ETF는 재배분하지 않는다(Fail-Closed).
 */
export function reallocateSignalBookAfterSettlement(
  book: PaperAutopilotSignalBook,
  options: SettlementReallocationOptions,
): SettlementReallocationResult {
  const failClosed = (reason: string): SettlementReallocationResult => ({
    ok: false,
    reason,
    book,
    changed: false,
    excludedCodes: [],
    lockedCodes: [],
    promotedCodes: [],
    pool: 0,
    deduction: 0,
  });
  if (book.etfBaskets === undefined || book.unvaluedHeldEtf === undefined) {
    return failClosed('구 스냅샷(ETF 메타 누락) SignalBook은 체결 정산 재배분을 수행하지 않습니다.');
  }
  if (!options.balanceConfirmed) {
    return failClosed('계좌 잔고 미확정 상태여서 체결 정산 재배분을 보류합니다.');
  }
  if (
    options.totalEquity === null ||
    !Number.isFinite(options.totalEquity) ||
    options.totalEquity <= 0 ||
    !Number.isFinite(options.tradableCash) ||
    options.tradableCash < 0
  ) {
    return failClosed('총평가금액 또는 가용현금이 유효하지 않아 체결 정산 재배분을 보류합니다.');
  }
  if (options.pendingBuyReserved === null || !Number.isFinite(options.pendingBuyReserved)) {
    return failClosed('예약 금액을 확정할 수 없는 미체결 시장가 매수 주문이 있어 체결 정산 재배분을 0원으로 중단합니다.');
  }
  const deductFilled = options.cashSource !== 'settlement' || options.settlementStale;
  if (
    deductFilled &&
    (options.todayFilledBuyAmount === null || !Number.isFinite(options.todayFilledBuyAmount))
  ) {
    return failClosed('D+0 폴백·stale 잔고 구간에서 당일 체결 매수액을 확정할 수 없어 체결 정산 재배분을 보류합니다.');
  }
  const deduction =
    Math.max(0, options.pendingBuyReserved) +
    (deductFilled ? Math.max(0, options.todayFilledBuyAmount ?? 0) : 0);

  const candidateKinds = new Map<string, 'stock' | 'etf'>();
  const candidateSectors = new Map<string, string>();
  for (const cand of book.candidates) {
    candidateKinds.set(cand.code, cand.kind);
    if (cand.sector) candidateSectors.set(cand.code, cand.sector);
  }
  const snapshotSectors = book.constituentSectors ?? {};
  const resolveSector = (code: string): string | undefined =>
    options.resolveSector?.(code) ??
    (Object.prototype.hasOwnProperty.call(snapshotSectors, code) ? snapshotSectors[code] : undefined) ??
    candidateSectors.get(code);
  const holdings: SignalBookAllocationHolding[] = options.holdings.map((h) => ({
    ...h,
    kind:
      h.kind === 'etf' ||
      options.resolveKind?.(h.code) === 'etf' ||
      candidateKinds.get(h.code) === 'etf'
        ? 'etf'
        : 'stock',
  }));
  const hasUnvaluedHeldEtf =
    Boolean(book.unvaluedHeldEtf) ||
    holdings.some(
      (h) => h.kind === 'etf' && (Boolean(h.unvalued) || !Number.isFinite(h.value) || h.value <= 0),
    );
  if (hasUnvaluedHeldEtf) {
    return failClosed('평가 미확정 보유 ETF가 있어 체결 정산 재배분을 보류합니다.');
  }
  const etfBaskets = book.etfBaskets;
  const componentsOf = createComponentsResolver(etfBaskets);
  const exposureState = summarizeHoldingsExposure({
    holdings,
    etfBaskets,
    etfCashWeights: book.etfCashWeights,
    etfNonEquityWeights: book.etfNonEquityWeights,
    unvaluedHeldEtf: false,
    effectiveBalanceConfirmed: true,
    componentsOf,
    resolveSector,
  });
  if (exposureState.unvaluedGlobalBlock) {
    return failClosed('평가 미확정 보유 자산이 있어 체결 정산 재배분을 보류합니다.');
  }
  const { constituentExposure, sectorExposure, slotExemptCodes } = exposureState;
  let { unclassifiedSectorExposure, unknownHeldEtfExposure } = exposureState;

  const effectiveMaxPosition = Math.max(
    0,
    Math.min(options.policy.maxPositionAmount, options.risk.maxPosition),
  );
  const effectiveMaxOrder = Math.max(
    0,
    Math.min(options.policy.maxOrderAmount, options.risk.maxOrder),
  );
  const effectiveMinCashReservePct = Math.max(
    AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
    options.policy.minCashReservePct,
  );
  const macroScale = book.cautiousMacro ? 0.5 : 1;
  const macroScaledMaxOrder = Math.floor(effectiveMaxOrder * macroScale);
  const minCashReserve = Math.ceil(options.totalEquity * (effectiveMinCashReservePct / 100));
  const holdingCodes = new Set(holdings.map((h) => h.code));
  const pendingSlotCodes = [...(options.pendingBuyCodes ?? [])].filter(
    (code) => !holdingCodes.has(code),
  );
  let openPositionSlots = Math.max(
    0,
    options.policy.maxPositions - holdings.length - new Set(pendingSlotCodes).size,
  );

  const computeRoom = (cand: PaperAutopilotCandidate) =>
    computeCandidateWorstCaseExposureRoom({
      cand,
      effectiveMaxPosition,
      unknownHeldEtfExposure,
      constituentExposure,
      sectorExposure,
      unclassifiedSectorExposure,
      etfBaskets,
      etfCashWeights: book.etfCashWeights,
      etfNonEquityWeights: book.etfNonEquityWeights,
      componentsOf,
      resolveSector,
    });
  const applyExposure = (
    budget: number,
    exposure: ReturnType<typeof computeRoom>,
  ) => {
    for (const [compCode, weight] of exposure.weights) {
      if (weight <= 0) continue;
      constituentExposure.set(compCode, (constituentExposure.get(compCode) ?? 0) + budget * weight);
    }
    for (const [sec, weight] of exposure.sectorWeights) {
      if (weight <= 0) continue;
      sectorExposure.set(sec, (sectorExposure.get(sec) ?? 0) + budget * weight);
    }
    if (exposure.unclassifiedWeight > exposure.candNonEquityWeight) {
      unclassifiedSectorExposure +=
        budget * (exposure.unclassifiedWeight - exposure.candNonEquityWeight);
    }
    if (exposure.candNonEquityWeight > 0) {
      unknownHeldEtfExposure += budget * exposure.candNonEquityWeight;
    }
  };
  const minOneShareFor = (cand: PaperAutopilotCandidate) =>
    computeMinOneShareRequiredBudget({
      buyOrderMode: options.policy.buyOrderMode,
      kind: cand.kind,
      entryTriggerPrice: cand.entryTriggerPrice,
      stopPrice: cand.stopPrice,
      lastClose: cand.lastClose,
    });

  const next: PaperAutopilotCandidate[] = book.candidates.map((cand) => ({ ...cand }));
  const excludedCodes: string[] = [];
  const lockedCodes: string[] = [];
  const promotedCodes: string[] = [];
  const lockedTopUpIndices: number[] = [];
  const deferred: number[] = [];
  let lockedSum = 0;

  // 1차: 보유·기진입 제외 및 미진입 유효 상위 후보 잠금(C2 · 부분 스냅샷 originalAllocatedBudget 누락 후보는 하향 전용 유지)
  for (let idx = 0; idx < next.length; idx++) {
    const cand = next[idx];
    if (options.heldCodes.has(cand.code) || options.entryClaimedCodes.has(cand.code)) {
      next[idx] = { ...cand, allocatedBudget: 0, originalAllocatedBudget: 0 };
      excludedCodes.push(cand.code);
      continue;
    }
    const eligible = !cand.vetoed && cand.votes.totalScore >= 1;
    if (!eligible) {
      next[idx] = { ...cand, allocatedBudget: 0 };
      continue;
    }
    const candidateDownwardOnly = cand.originalAllocatedBudget === undefined;
    if (cand.allocatedBudget <= 0) {
      if (!candidateDownwardOnly) {
        deferred.push(idx);
      } else {
        next[idx] = {
          ...cand,
          exposureRoom: Math.max(0, Math.floor(Math.min(cand.exposureRoom, computeRoom(cand).room))),
          allocatedBudget: 0,
        };
      }
      continue;
    }
    const exposure = computeRoom(cand);
    const exposureRoom = Math.max(
      0,
      Math.floor(candidateDownwardOnly ? Math.min(cand.exposureRoom, exposure.room) : exposure.room),
    );
    const isSlotExempt = slotExemptCodes.has(cand.code);
    let budget = Math.max(
      0,
      Math.floor(Math.min(cand.allocatedBudget, exposureRoom, macroScaledMaxOrder)),
    );
    if (!isSlotExempt && openPositionSlots <= 0) budget = 0;
    if (budget < minOneShareFor(cand)) budget = 0;
    next[idx] = { ...cand, exposureRoom, allocatedBudget: budget };
    if (budget > 0) {
      lockedCodes.push(cand.code);
      lockedSum += budget;
      if (!isSlotExempt) openPositionSlots = Math.max(0, openPositionSlots - 1);
      applyExposure(budget, exposure);
      if (!candidateDownwardOnly && budget < Math.min(macroScaledMaxOrder, exposureRoom)) {
        lockedTopUpIndices.push(idx);
      }
    }
  }

  let pool = Math.floor(
    Math.max(
      0,
      (options.tradableCash - minCashReserve) * macroScale - deduction - lockedSum,
    ),
  );
  const initialPool = pool;

  // 1-b차(Minor-2): C2 비감액 잠금 완료 후, 아침 가용현금 꼬리로 부분 배정(0 < budget < 상한)되었던 상위 잠금 후보를 우선순위 순으로 먼저 증액(top-up)한다.
  for (const idx of lockedTopUpIndices) {
    if (pool <= 0) break;
    const cand = next[idx];
    const extraExposure = computeRoom(cand);
    const extraRoom = Math.max(0, Math.floor(extraExposure.room));
    const totalExposureRoom = Math.min(cand.exposureRoom, cand.allocatedBudget + extraRoom);
    const targetCap = Math.min(macroScaledMaxOrder, totalExposureRoom);
    const topUp = Math.max(0, Math.floor(Math.min(targetCap - cand.allocatedBudget, pool)));
    if (topUp <= 0) continue;
    const nextBudget = cand.allocatedBudget + topUp;
    next[idx] = {
      ...cand,
      exposureRoom: totalExposureRoom,
      allocatedBudget: nextBudget,
      originalAllocatedBudget: Math.max(cand.originalAllocatedBudget ?? 0, nextBudget),
    };
    promotedCodes.push(cand.code);
    pool = Math.max(0, pool - topUp);
    applyExposure(topUp, extraExposure);
  }

  // 2차: 남는 풀만 차순위 후보(초기 0원 절사 후보 포함)에 현재 유효 위험 한도 내에서 배분
  for (const idx of deferred) {
    const cand = next[idx];
    const exposure = computeRoom(cand);
    const exposureRoom = Math.max(0, Math.floor(exposure.room));
    const isSlotExempt = slotExemptCodes.has(cand.code);
    let budget = Math.max(0, Math.floor(Math.min(macroScaledMaxOrder, exposureRoom, pool)));
    if (!isSlotExempt && openPositionSlots <= 0) budget = 0;
    if (budget < minOneShareFor(cand)) budget = 0;
    if (budget <= 0) continue;
    next[idx] = {
      ...cand,
      exposureRoom,
      allocatedBudget: budget,
      originalAllocatedBudget: Math.max(cand.originalAllocatedBudget ?? 0, budget),
    };
    promotedCodes.push(cand.code);
    pool = Math.max(0, pool - budget);
    if (!isSlotExempt) openPositionSlots = Math.max(0, openPositionSlots - 1);
    applyExposure(budget, exposure);
  }

  const subscribedCodes = selectSignalBookSubscribedCodes(next, [...holdingCodes]);
  const subSet = new Set(subscribedCodes);
  const nextCandidates = next.map((cand) => ({ ...cand, subscribed: subSet.has(cand.code) }));
  const changed =
    subscribedCodes.length !== book.subscribedCodes.length ||
    subscribedCodes.some((code, i) => code !== book.subscribedCodes[i]) ||
    nextCandidates.some((cand, i) => {
      const prev = book.candidates[i];
      return (
        cand.allocatedBudget !== prev.allocatedBudget ||
        cand.originalAllocatedBudget !== prev.originalAllocatedBudget ||
        cand.exposureRoom !== prev.exposureRoom ||
        cand.subscribed !== prev.subscribed
      );
    });

  return {
    ok: true,
    reason: `체결 정산 재배분: 잠금 ${lockedCodes.length}종목 · 승격 ${promotedCodes.length}종목 · 제외 ${excludedCodes.length}종목`,
    book: { ...book, subscribedCodes, candidates: nextCandidates },
    changed,
    excludedCodes,
    lockedCodes,
    promotedCodes,
    pool: initialPool,
    deduction,
  };
}

/**
 * 당일 결정론적 `SignalBook`을 생성한다(09:00 이전 장전 및 09:00 이후 중도 가동 모두 지원).
 */
/** AI Alpha Shadow 어댑터 상태 코드. */
export type AiAlphaShadowStatus = 'ok' | 'unavailable' | 'blocked_gate1' | 'error';

/** AI Alpha Shadow 어댑터 사전 계산 스코어 입력 항목. */
export interface AiAlphaShadowPrecomputedScore {
  readonly alphaScore: number;
  readonly metaWinProb: number;
  readonly regimeProbs: readonly number[];
  readonly targetWeight?: number;
}

/** `evaluateAiAlphaShadowAdapter` 입력 파라미터. */
export interface AiAlphaShadowAdapterParams {
  readonly artifact?: AiAlphaModelArtifactV1 | null;
  readonly asOfDate?: string;
  readonly featuresBySymbol?: Readonly<Record<string, AiAlphaFeatureRow>>;
  readonly precomputedScoresBySymbol?: Readonly<Record<string, AiAlphaShadowPrecomputedScore>>;
  /** 단일 종목 요약 대상 (미지정 시 상위 1위 종목을 최상위 요약 필드에 채움). */
  readonly symbol?: string;
  /** 동적 노출도 `E_t ∈ [0, 1]` (기본 `1.0`). */
  readonly exposure?: number;
  /** Gate 1 미통과 아티팩트 차단 여부 (기본 `true`). */
  readonly requireGate1?: boolean;
}

/** AI Alpha Shadow 종목별 관측 메타데이터. */
export interface AiAlphaShadowSymbolObservation {
  readonly code: string;
  readonly alphaScore: number;
  readonly metaWinProb: number;
  readonly regimeProbs: readonly number[];
  readonly targetWeight: number;
}

/**
 * `evaluateAiAlphaShadowAdapter` 반환값.
 * - 절대 불변식: `shadowOnly: true`, `scoreContribution: 0`.
 * - `signal-book.ts`의 진입/청산/합산 점수/투표/주문 결정에 0.0 영향을 보장한다.
 */
export interface AiAlphaShadowAdapterResult {
  readonly shadowOnly: true;
  readonly scoreContribution: 0;
  readonly status: AiAlphaShadowStatus;
  readonly reason?: string;
  readonly artifactId: string | null;
  readonly track: AiAlphaTrack | null;
  readonly asOfDate: string | null;
  readonly gate1Passed: boolean;
  readonly alphaScore: number | null;
  readonly metaWinProb: number | null;
  readonly regimeProbs: readonly number[] | null;
  readonly targetWeight: number | null;
  readonly observations: readonly AiAlphaShadowSymbolObservation[];
}

function makeEmptyShadowResult(
  status: Exclude<AiAlphaShadowStatus, 'ok'>,
  artifact: AiAlphaModelArtifactV1 | null | undefined,
  asOfDate: string | null,
  gate1Passed: boolean,
  reason: string,
): AiAlphaShadowAdapterResult {
  return {
    shadowOnly: true,
    scoreContribution: 0,
    status,
    reason,
    artifactId: artifact?.artifactId ?? null,
    track: artifact?.track ?? null,
    asOfDate,
    gate1Passed,
    alphaScore: null,
    metaWinProb: null,
    regimeProbs: null,
    targetWeight: null,
    observations: [],
  };
}

function isAiAlphaGate1Passed(artifact: AiAlphaModelArtifactV1): boolean {
  const summary = artifact.oosAuditSummary as Record<string, unknown> | undefined;
  if (!summary || typeof summary !== 'object') return false;
  if (summary.gate1Passed === true) return true;
  const kc = summary.killCriteria as Record<string, unknown> | undefined;
  return Boolean(kc && typeof kc === 'object' && kc.overallGate1 === 'PASS');
}

/**
 * AI Alpha v1 Shadow 관측 어댑터.
 *
 * - **절대 불변식**: `shadowOnly: true`, `scoreContribution: 0`.
 * - 아티팩트 미등록, `gate1Passed !== true`, `asOfDate <= trainedThroughDate`, 추론 오류 등
 *   모든 예외를 내부 `try/catch`로 완전 격리하여 기존 자율매매 경로에 예외를 전파하지 않는다.
 */
export function evaluateAiAlphaShadowAdapter(
  params: AiAlphaShadowAdapterParams,
): AiAlphaShadowAdapterResult {
  const artifact = params?.artifact ?? null;
  const rawDate = typeof params?.asOfDate === 'string' ? params.asOfDate : null;

  try {
    if (!artifact) {
      return makeEmptyShadowResult('unavailable', null, rawDate, false, 'AI_ALPHA_ARTIFACT_UNAVAILABLE');
    }
    const gate1Passed = isAiAlphaGate1Passed(artifact);
    if (params.requireGate1 !== false && !gate1Passed) {
      return makeEmptyShadowResult('blocked_gate1', artifact, rawDate, false, 'GATE1_NOT_PASSED');
    }
    if (!rawDate) {
      return makeEmptyShadowResult('unavailable', artifact, null, gate1Passed, 'AS_OF_DATE_MISSING');
    }
    const normalizedAsOf = assertIsoDate(rawDate, 'asOfDate');
    const normalizedTrained = assertIsoDate(artifact.trainedThroughDate, 'artifact.trainedThroughDate');
    if (normalizedAsOf <= normalizedTrained) {
      return makeEmptyShadowResult(
        'error',
        artifact,
        normalizedAsOf,
        gate1Passed,
        `LOOK_AHEAD_VIOLATION: ${normalizedAsOf} <= ${normalizedTrained}`,
      );
    }

    const exposure =
      typeof params.exposure === 'number' && Number.isFinite(params.exposure)
        ? Math.max(0, Math.min(1, params.exposure))
        : 1.0;
    const maxWeight = Math.min(artifact.portfolioPolicy.maxWeight, TRACK_HARD_MAX_WEIGHT[artifact.track]);
    const topK = artifact.portfolioPolicy.topK;

    const rawEntries: {
      code: string;
      alphaScore: number;
      metaWinProb: number;
      regimeProbs: readonly number[];
      presetWeight?: number;
    }[] = [];

    if (params.precomputedScoresBySymbol) {
      for (const code of Object.keys(params.precomputedScoresBySymbol).sort()) {
        const s = params.precomputedScoresBySymbol[code];
        if (!s || !Number.isFinite(s.alphaScore)) continue;
        rawEntries.push({
          code,
          alphaScore: s.alphaScore,
          metaWinProb: Number.isFinite(s.metaWinProb) ? s.metaWinProb : 0.5,
          regimeProbs: Array.isArray(s.regimeProbs) ? [...s.regimeProbs] : [],
          presetWeight: s.targetWeight,
        });
      }
    } else if (params.featuresBySymbol) {
      const codes = Object.keys(params.featuresBySymbol).sort();
      if (codes.length > 0) {
        const rows = codes.map((c) => params.featuresBySymbol![c]);
        const outputs = inferBatch(artifact, normalizedAsOf, rows);
        for (let i = 0; i < codes.length; i += 1) {
          const out = outputs[i];
          rawEntries.push({
            code: codes[i],
            alphaScore: out.alphaScore,
            metaWinProb: out.metaWinProb,
            regimeProbs: [...out.regimeProbs],
          });
        }
      }
    } else {
      return makeEmptyShadowResult('unavailable', artifact, normalizedAsOf, gate1Passed, 'NO_INPUT_FEATURES');
    }

    if (rawEntries.length === 0) {
      return makeEmptyShadowResult('unavailable', artifact, normalizedAsOf, gate1Passed, 'EMPTY_OBSERVATIONS');
    }

    const allocated = allocateAiAlphaTopK(
      rawEntries.map((e) => ({ code: e.code, score: e.alphaScore })),
      topK,
      maxWeight,
      exposure,
    );

    const observations: AiAlphaShadowSymbolObservation[] = rawEntries
      .map((e) => ({
        code: e.code,
        alphaScore: e.alphaScore,
        metaWinProb: e.metaWinProb,
        regimeProbs: e.regimeProbs,
        targetWeight:
          e.presetWeight !== undefined && Number.isFinite(e.presetWeight)
            ? Math.max(0, Math.min(maxWeight, e.presetWeight))
            : (allocated[e.code] ?? 0),
      }))
      .sort((a, b) => (b.alphaScore !== a.alphaScore ? b.alphaScore - a.alphaScore : a.code.localeCompare(b.code)));

    const focus = params.symbol
      ? (observations.find((o) => o.code === params.symbol) ?? null)
      : (observations[0] ?? null);

    return {
      shadowOnly: true,
      scoreContribution: 0,
      status: 'ok',
      artifactId: artifact.artifactId,
      track: artifact.track,
      asOfDate: normalizedAsOf,
      gate1Passed,
      alphaScore: focus?.alphaScore ?? null,
      metaWinProb: focus?.metaWinProb ?? null,
      regimeProbs: focus?.regimeProbs ?? null,
      targetWeight: focus?.targetWeight ?? null,
      observations,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : 'UNKNOWN_ERROR';
    return makeEmptyShadowResult(
      'error',
      artifact,
      rawDate,
      false,
      redactSensitive(rawMsg.slice(0, MAX_REDACT_INPUT_LENGTH)),
    );
  }
}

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
  const priorSeriesByCode = loadConfirmedPriorBarsWithMeta(store, dayCompact, options.exchangeNotice);
  const barsByCode = new Map<string, StoredBar[]>();
  for (const [code, entry] of priorSeriesByCode) {
    barsByCode.set(code, entry.bars);
  }
  const expectedPriorIso = previousKrxTradingDay(day);
  const expectedPriorCompact = expectedPriorIso ? expectedPriorIso.replaceAll('-', '') : null;
  const calendarStale = expectedPriorCompact === null;
  const freshBarsByCode = new Map<string, StoredBar[]>();
  const staleBarsByCode = new Map<string, StoredBar[]>();
  if (calendarStale) {
    for (const [code, bars] of barsByCode) {
      staleBarsByCode.set(code, bars);
    }
  } else {
    for (const [code, bars] of barsByCode) {
      if (bars.at(-1)?.date === expectedPriorCompact) {
        freshBarsByCode.set(code, bars);
      } else {
        staleBarsByCode.set(code, bars);
      }
    }
  }

  const holdings = (connection.balance?.positions ?? []).filter((p) => p.qty > 0 && /^\d{6}$/.test(p.code));
  const heldByCode = new Map(holdings.map((h) => [h.code, h]));

  const promoted = policy.useStudioCandidates ? (options.promotedStudioCandidates ?? []) : [];
  const studioCodes = new Set<string>();
  for (const item of promoted) {
    if (!isAutopilotArmableStudioCandidate(item)) continue;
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

  // 유동성 상위 확정 일봉 보유 종목(평균 거래대금 순 · 직전 KRX 거래일 일치 시계열만 대상)
  const liquidityRankedCodes = [...freshBarsByCode.entries()]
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
  // 지연(stale) 거시 지표는 신선 레짐으로 오판하지 않도록 제외한다.
  const sp500Weak = indicators.some(
    (i) => i.id === 'SP500' && i.stale !== true && i.latest !== null && i.previous !== null && i.latest < i.previous,
  );
  const krwWeak = indicators.some(
    (i) => i.id === 'DEXKOUS' && i.stale !== true && i.latest !== null && i.previous !== null && i.latest > i.previous,
  );
  const cautiousMacro = sp500Weak && krwWeak;
  const warnings: string[] = [];
  if (midSession) {
    warnings.push('장 시작 이후 중도 가동되어 직전 거래일 확정 일봉 기준으로 당일 SignalBook을 고정했습니다.');
  }
  if (cautiousMacro) {
    warnings.push('거시 주의 레짐(SP500 하락 + 원/달러 상승) 감지로 신규 배분 한도를 50%로 축소했습니다.');
  }
  for (const indicator of indicators) {
    if ((indicator.id === 'SP500' || indicator.id === 'DEXKOUS') && indicator.stale === true && indicator.date !== null) {
      const ageLabel = typeof indicator.ageDays === 'number' ? `${indicator.ageDays}일 경과` : '신선 기준 초과';
      warnings.push(
        `거시 지표 ${indicator.name}(${indicator.id}) 지연 관측(${indicator.date}, ${ageLabel})으로 거시 주의 판정에서 제외했습니다.`,
      );
    }
  }
  if (calendarStale) {
    warnings.push(
      `KRX 거래일 달력 스냅샷 미검증(stale)으로 ${day} 직전 거래일을 확정할 수 없어 모든 신규 진입을 보류합니다.`,
    );
  } else if (staleBarsByCode.size > 0) {
    const staleSummary = [...staleBarsByCode.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, 10)
      .map(([code, bars]) => `${code}(${bars.at(-1)?.date ?? '없음'})`)
      .join(', ');
    const extraCount = staleBarsByCode.size > 10 ? ` 외 ${staleBarsByCode.size - 10}건` : '';
    warnings.push(
      `확정 일봉 기준일 불일치(기대 직전 거래일 ${expectedPriorCompact})로 stale ${staleBarsByCode.size}개 종목 신규 진입 보류: ${staleSummary}${extraCount}`,
    );
  }

  // ETF 구성종목 비중 확인(SQLite 신선 verified 스냅샷 우선 → kis.etfWeights 폴백 → Fail-Closed)
  const etfBaskets = new Map<string, Map<string, number>>();
  const etfCashWeights = new Map<string, number>();
  const etfNonEquityWeights = new Map<string, number>();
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

  const etfFailureReasons = new Map<string, string>();
  for (const code of [...sourceTags.keys()].sort((a, b) => a.localeCompare(b))) {
    if (resolveKind(code) !== 'etf') continue;
    const resolved = await resolveEtfBasketThreeTier({
      store,
      kis,
      etfCode: code,
      refDay: day,
      nowMs,
      masterInstruments: masterMap,
    });
    if (resolved.ok) {
      etfBaskets.set(code, resolved.weights);
      etfCashWeights.set(code, resolved.cashWeight);
      if (resolved.nonEquityWeight > 0) {
        etfNonEquityWeights.set(code, resolved.nonEquityWeight);
      }
    } else if (resolved.origin === 'kis_untrusted') {
      unverifiedEtfs.add(code);
      etfFailureReasons.set(code, summarizeUntrustedEtfBasket(resolved.untrustedWeights));
    } else {
      unverifiedEtfs.add(code);
      etfFailureReasons.set(code, summarizeEtfWeightsFailure(resolved.kisError));
    }
  }

  // M3: 비동기 ETF 구성비 조회 이후 최신 위험 한도를 동기 재조회해 진행 중 한도 축소 누락을 차단한다.
  const latestRisk = store.read().risk;
  const balanceConfirmed = isConfirmedConnectionBalance(connection);

  // 보유 포지션 평가액 및 미확인 보유 ETF(#401-2 최악 상한 vs 미평가 전역 차단) / 평가 불가 보유(R3-1) 판정
  let unvaluedHeldEtf = false;
  let hasUnvaluedHeldStock = false;
  const unvaluedHeldEtfCodes: string[] = [];
  const unvaluedHeldStockCodes: string[] = [];
  const valuedUnverifiedHeldEtfs: Array<{ code: string; value: number; reason: string }> = [];
  const allocationHoldings: SignalBookAllocationHolding[] = holdings.map((h) => {
    const kind = resolveKind(h.code);
    const unitPrice = resolvePositionValuationPrice({
      currentPrice: h.price,
      prevClose: barsByCode.get(h.code)?.at(-1)?.close,
      avgPrice: h.average,
    });
    const rawValue = unitPrice * h.qty;
    const unvalued = h.qty > 0 && (unitPrice <= 0 || !Number.isFinite(rawValue) || rawValue <= 0);
    const value = unvalued ? 0 : rawValue;
    if (unvalued) {
      if (kind === 'etf') {
        unvaluedHeldEtf = true;
        unvaluedHeldEtfCodes.push(h.code);
      } else {
        hasUnvaluedHeldStock = true;
        unvaluedHeldStockCodes.push(h.code);
      }
    } else if (
      kind === 'etf' &&
      !hasTrustedEtfBasket(etfBaskets, h.code, etfCashWeights, etfNonEquityWeights)
    ) {
      valuedUnverifiedHeldEtfs.push({
        code: h.code,
        value,
        reason: etfFailureReasons.get(h.code) ?? 'unverified_basket(ETF 구성비 미확인)',
      });
    }
    return {
      code: h.code,
      value,
      kind,
      slotExempt: balanceConfirmed,
      ...(unvalued ? { unvalued: true } : {}),
    };
  });

  const buildComponentsOf = createComponentsResolver(etfBaskets);
  const initialExposureState = summarizeHoldingsExposure({
    holdings: allocationHoldings,
    etfBaskets,
    etfCashWeights,
    etfNonEquityWeights,
    unvaluedHeldEtf,
    effectiveBalanceConfirmed: balanceConfirmed,
    componentsOf: buildComponentsOf,
    resolveSector,
  });
  const effectiveMaxPositionForBuild = Math.max(
    0,
    Math.min(policy.maxPositionAmount, latestRisk.maxPosition),
  );

  if (unvaluedHeldEtf) {
    const unvaluedEtfSummary = unvaluedHeldEtfCodes
      .map((code) => {
        const reason = etfFailureReasons.get(code);
        return reason ? `${code}(${reason})` : code;
      })
      .join(', ');
    warnings.push(
      `보유 ETF(${unvaluedEtfSummary}) 평가단가를 확정할 수 없어 최악 노출 상한 계산이 불가하므로 모든 신규 매수를 보류합니다.`,
    );
  } else if (valuedUnverifiedHeldEtfs.length > 0) {
    const heldSummary = [...valuedUnverifiedHeldEtfs]
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((item) => `${item.code}(${Math.ceil(item.value).toLocaleString('ko-KR')}원 · ${item.reason})`)
      .join(', ');
    warnings.push(
      `보유 ETF 구성비 미확인[${heldSummary}]: 해당 ETF 신규 매수를 차단하고 확정 평가액 합계 ${Math.ceil(initialExposureState.unknownHeldEtfExposure).toLocaleString('ko-KR')}원을 전 종목·섹터 최악 상한(100% 집중 가정) 노출로 보수 차감합니다.`,
    );
  }

  const nonHeldUnverifiedEtfs = [...etfFailureReasons.entries()].filter(
    ([code]) => !heldByCode.has(code),
  );
  if (nonHeldUnverifiedEtfs.length > 0) {
    const nonHeldSummary = nonHeldUnverifiedEtfs
      .map(([code, reason]) => `${code}(${reason})`)
      .join(', ');
    warnings.push(
      `신규 후보 ETF 구성비 미확인[${nonHeldSummary}]: 해당 ETF 신규 매수를 보류합니다.`,
    );
  }

  if (unvaluedHeldStockCodes.length > 0) {
    warnings.push(
      `보유 주식(${unvaluedHeldStockCodes.join(', ')}) 평가단가를 확인할 수 없어 포트폴리오 전역 신규 배분을 보수적으로 차단합니다.`,
    );
  }
  if (!balanceConfirmed) {
    warnings.push('계좌 잔고가 미확정(오류·미완료) 상태여서 신규 포지션 슬롯 면제 및 신규 배분을 보수적으로 차단합니다.');
  }

  const rawCandidates: PaperAutopilotCandidate[] = [];
  const usedStudioIds = new Set<string>();
  const portfolioSkipWarnings = new Set<string>();
  const provisionalBarCodes: string[] = [];
  const outOfRangeCloseCodes: string[] = [];

  for (const [code, tags] of sourceTags) {
    const freshBars = freshBarsByCode.get(code) ?? [];
    const staleBars = staleBarsByCode.get(code);
    const isStaleSymbol = !calendarStale && freshBars.length === 0 && staleBars !== undefined;
    const bars = freshBars;
    const held = heldByCode.get(code);
    const heldQty = held?.qty ?? 0;
    const name = resolveName(code);
    const kind = resolveKind(code);
    const sector = resolveSector(code);
    const masterRow = masterMap.get(code);

    if (bars.length === 0 && !staleBars && heldQty === 0) continue;

    const lastBar = bars.at(-1) ?? staleBars?.at(-1);
    const asOfDate = lastBar?.date ?? expectedPriorCompact ?? addDays(dayCompact, -1);
    const lastClose =
      lastBar?.close ?? held?.price ?? (held && held.average > 0 ? Math.round(held.average) : 10_000);
    const selectedMeta = priorSeriesByCode.get(code);
    const isProvisionalSource =
      !calendarStale &&
      !isStaleSymbol &&
      bars.length > 0 &&
      selectedMeta?.captureWindow === 'after_market_provisional';
    const isCloseOutsideBarRange =
      lastBar !== undefined && (lastClose < lastBar.low || lastClose > lastBar.high);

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
            reasons: [
              calendarStale
                ? 'KRX 거래일 달력 미검증 · 신규 진입 보류'
                : isStaleSymbol
                  ? `확정 일봉 기준일 불일치(stale: ${staleBars?.at(-1)?.date ?? '없음'} ≠ 직전 거래일 ${expectedPriorCompact}) · 신규 진입 보류`
                  : '저장 일봉 부재 · 보유 포지션 방어 감시 전용',
            ],
            prev20High: lastClose,
            relativeVolume: 0,
          };

    const studioRes =
      policy.useStudioCandidates && bars.length > 0
        ? evaluateStudioBridgeForSymbol(code, freshBarsByCode, holdingCtx, promoted)
        : { vote: 0 as VoteValue, evidence: null, reason: null, skippedReasons: [] };

    if (studioRes.evidence) usedStudioIds.add(studioRes.evidence.candidateId);
    const reasons = [...fam.reasons];
    if (studioRes.reason) reasons.push(studioRes.reason);
    for (const skipReason of studioRes.skippedReasons) {
      reasons.push(skipReason);
      portfolioSkipWarnings.add(`${code}: ${skipReason}`);
    }

    const totalScore = fam.trend + fam.squeeze + fam.meanReversion + fam.breakout + studioRes.vote;

    const vetoReasons: string[] = [];
    if (calendarStale) {
      vetoReasons.push('KRX 거래일 달력 미검증(직전 거래일 확정 불가)');
    } else if (isStaleSymbol) {
      vetoReasons.push(
        `확정 일봉 기준일 불일치(stale: ${staleBars?.at(-1)?.date ?? '없음'} ≠ 직전 거래일 ${expectedPriorCompact})`,
      );
    }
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
    if (hasUnvaluedHeldStock) {
      vetoReasons.push('보유 자산 평가액 미확정');
    }
    if (
      !unvaluedHeldEtf &&
      !hasUnvaluedHeldStock &&
      initialExposureState.unknownHeldEtfExposure > 0
    ) {
      const reachesWorstCaseCap =
        initialExposureState.unknownHeldEtfExposure >= effectiveMaxPositionForBuild ||
        (!(kind === 'etf' && unverifiedEtfs.has(code)) &&
          computeCandidateWorstCaseExposureRoom({
            cand: { code, kind, sector },
            effectiveMaxPosition: effectiveMaxPositionForBuild,
            unknownHeldEtfExposure: initialExposureState.unknownHeldEtfExposure,
            constituentExposure: initialExposureState.constituentExposure,
            sectorExposure: initialExposureState.sectorExposure,
            unclassifiedSectorExposure: initialExposureState.unclassifiedSectorExposure,
            etfBaskets,
            etfCashWeights,
            etfNonEquityWeights,
            componentsOf: buildComponentsOf,
            resolveSector,
          }).room <= 0);
      if (reachesWorstCaseCap) {
        vetoReasons.push('보유 ETF 최악 가정 노출 한도 도달');
      }
    }
    const riskNews = allDisclosures.filter(
      (item) => RISK_DISCLOSURE_PATTERN.test(item.title) && matchesDisclosureItem(item, { code, name }),
    );
    if (riskNews.length > 0) {
      vetoReasons.push('위험 공시 제목 감지(거래정지·상장폐지·감사의견거절·회생절차)');
    }
    if (!calendarStale && !isStaleSymbol && bars.length < 20) {
      vetoReasons.push('검증된 확정 일봉 표본 부족(20봉 미만)');
    }
    if (isProvisionalSource) {
      vetoReasons.push('확정 일봉 미검증(after_market_provisional · 애프터마켓 이후 임시 수집본)');
      provisionalBarCodes.push(code);
    }
    if (isCloseOutsideBarRange) {
      vetoReasons.push('확정 일봉 기준가 범위 이탈(lastClose가 확정 봉 [low, high] 범위 밖)');
      outOfRangeCloseCodes.push(code);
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

  if (provisionalBarCodes.length > 0) {
    const sortedCodes = [...new Set(provisionalBarCodes)].sort((a, b) => a.localeCompare(b));
    const preview = sortedCodes.slice(0, 10).join(', ');
    const extra = sortedCodes.length > 10 ? ` 외 ${sortedCodes.length - 10}건` : '';
    warnings.push(
      `애프터마켓 이후 임시 수집(after_market_provisional) 일봉 ${sortedCodes.length}개 종목 신규 진입 보류: ${preview}${extra}`,
    );
  }
  if (outOfRangeCloseCodes.length > 0) {
    const sortedCodes = [...new Set(outOfRangeCloseCodes)].sort((a, b) => a.localeCompare(b));
    const preview = sortedCodes.slice(0, 10).join(', ');
    const extra = sortedCodes.length > 10 ? ` 외 ${sortedCodes.length - 10}건` : '';
    warnings.push(
      `확정 일봉 기준가 범위 이탈(lastClose ∉ [low, high]) ${sortedCodes.length}개 종목 신규 진입 보류: ${preview}${extra}`,
    );
  }
  for (const warn of [...portfolioSkipWarnings].sort((a, b) => a.localeCompare(b))) {
    warnings.push(warn);
  }

  // 매수 후보 정렬 및 노출도/거시 레짐 반영 예산 배분(공통 순수 함수 allocateSignalBookBudgets 사용)
  rawCandidates.sort((a, b) => {
    if ((b.heldQty > 0) !== (a.heldQty > 0)) return Number(b.heldQty > 0) - Number(a.heldQty > 0);
    if (a.vetoed !== b.vetoed) return Number(a.vetoed) - Number(b.vetoed);
    if (b.votes.totalScore !== a.votes.totalScore) return b.votes.totalScore - a.votes.totalScore;
    if (b.relativeVolume !== a.relativeVolume) return b.relativeVolume - a.relativeVolume;
    return a.code.localeCompare(b.code);
  });

  const totalEquity = connection.balance?.totalEquity ?? 0;
  // item:570 PR-A2 설계 B: D+2 가수도정산금(settlementCash) 기반 단일 가용현금 헬퍼(음수 0 클램프 · 누락 시 D+0 보수 폴백)
  const availableCash = resolveAutopilotTradableCash(connection.balance);
  const effectiveMinCashReservePct = Math.max(
    AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
    policy.minCashReservePct,
  );
  const allocations = allocateSignalBookBudgets({
    candidates: rawCandidates,
    policy,
    risk: latestRisk,
    cautiousMacro,
    holdings: allocationHoldings,
    etfBaskets,
    etfCashWeights,
    etfNonEquityWeights,
    unvaluedHeldEtf,
    resolveSector,
    totalEquity,
    availableCash,
    balanceConfirmed,
    capByOriginalBudget: false,
    downwardOnly: false,
  });
  for (let i = 0; i < rawCandidates.length; i++) {
    rawCandidates[i].exposureRoom = allocations[i].exposureRoom;
    rawCandidates[i].allocatedBudget = allocations[i].allocatedBudget;
    rawCandidates[i].originalAllocatedBudget = allocations[i].allocatedBudget;
  }

  const serializedEtfBaskets: Record<string, Record<string, number>> = {};
  const serializedEtfCashWeights: Record<string, number> = {};
  const serializedEtfNonEquityWeights: Record<string, number> = {};
  for (const etfCode of [...etfBaskets.keys()].sort((a, b) => a.localeCompare(b))) {
    const weightsMap = etfBaskets.get(etfCode)!;
    const weightsObj: Record<string, number> = {};
    for (const compCode of [...weightsMap.keys()].sort((a, b) => a.localeCompare(b))) {
      const weight = weightsMap.get(compCode)!;
      if (/^[0-9A-Z]{6}$/.test(compCode) && weight > 0 && weight <= 1) {
        weightsObj[compCode] = weight;
      }
    }
    serializedEtfBaskets[etfCode] = weightsObj;
    const cashW = etfCashWeights.get(etfCode);
    if (typeof cashW === 'number' && Number.isFinite(cashW) && cashW >= 0 && cashW <= 0.2) {
      serializedEtfCashWeights[etfCode] = cashW;
    }
    const neW = etfNonEquityWeights.get(etfCode);
    if (typeof neW === 'number' && Number.isFinite(neW) && neW > 0 && neW <= 0.005) {
      serializedEtfNonEquityWeights[etfCode] = neW;
    }
  }

  const serializedConstituentSectors: Record<string, string> = {};
  const sectorCodes = new Set<string>();
  for (const h of holdings) sectorCodes.add(h.code);
  for (const c of rawCandidates) sectorCodes.add(c.code);
  for (const weightsMap of etfBaskets.values()) {
    for (const compCode of weightsMap.keys()) sectorCodes.add(compCode);
  }
  for (const code of [...sectorCodes].sort((a, b) => a.localeCompare(b))) {
    if (!/^[0-9A-Z]{6}$/.test(code)) continue;
    const sec = resolveSector(code);
    if (sec) serializedConstituentSectors[code] = sec;
  }

  // WS 구독 슬롯 최대 18종목 절삭(보유 종목 최우선 포함!)
  const subscribedCodes = selectSignalBookSubscribedCodes(
    rawCandidates,
    holdings.map((h) => h.code),
  );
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
      buyOrderMode: policy.buyOrderMode,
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
      maxOrder: latestRisk.maxOrder,
      maxPosition: latestRisk.maxPosition,
      dailyLoss: latestRisk.dailyLoss,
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

  // AI Alpha Shadow 관측 (절대 불변: shadowOnly=true, scoreContribution=0, 반환 signalBook/inputsHash 무변경)
  if (options.aiAlphaShadow !== undefined) {
    try {
      const shadowObs = evaluateAiAlphaShadowAdapter({
        ...options.aiAlphaShadow,
        asOfDate: options.aiAlphaShadow.asOfDate ?? day,
      });
      const onObserved = options.onAiAlphaShadowObserved;
      if (onObserved) {
        void Promise.resolve()
          .then(() => onObserved(shadowObs))
          .catch(() => {
            // 관측 콜백 동기/비동기 예외는 자율매매 경로에 절대 전파하지 않는다.
          });
      }
    } catch {
      // Shadow 관측 예외 완전 격리
    }
  }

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
    etfBaskets: serializedEtfBaskets,
    ...(Object.keys(serializedEtfCashWeights).length > 0
      ? { etfCashWeights: serializedEtfCashWeights }
      : {}),
    ...(Object.keys(serializedEtfNonEquityWeights).length > 0
      ? { etfNonEquityWeights: serializedEtfNonEquityWeights }
      : {}),
    unvaluedHeldEtf,
    constituentSectors: serializedConstituentSectors,
  };
}
