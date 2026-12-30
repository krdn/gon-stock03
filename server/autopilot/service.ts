import { createHash, randomUUID } from 'node:crypto';
import { atr } from '../../shared/indicators.ts';
import {
  checkCalendarFreshness,
  isKrxTradingDay,
  resolveConfirmedKrxHours,
} from '../../shared/krx-calendar.ts';
import { addDays } from '../../shared/market-data.ts';
import type { BrokerOrder, ConnectionFailure, ConnectionState, KisQuote, PaperOrder } from '../../shared/model.ts';
import {
  AUTOPILOT_LEDGER_BUY_CAP,
  AUTOPILOT_LEDGER_HARD_CAP,
  AUTOPILOT_LIVE_WS_STALE_HOLDING_MS,
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS,
  AUTOPILOT_WS_INITIAL_RECONNECT_MS,
  AUTOPILOT_WS_INITIAL_YIELD_MAX_MS,
  AUTOPILOT_WS_RETRY_BASE_MS,
  AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT,
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  MAX_AUTOPILOT_EVENTS,
  MAX_AUTOPILOT_WS_SUBSCRIPTIONS,
  PROLONGED_HALT_WATCHDOG_INTERVAL_MS,
  UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS,
  computeHighestProlongedHaltMilestone,
  paperAutopilotArmInputSchema,
  paperAutopilotDailyCloseSchema,
  paperAutopilotDisarmInputSchema,
  paperAutopilotHaltReasonSchema,
  paperAutopilotPolicyUpdateInputSchema,
  paperAutopilotSnapshotSchema,
  protectiveResumeEvaluationSchema,
  type AutoReconcileStatusSummary,
  type PaperAutopilotDailyClose,
  type PaperAutopilotEvent,
  type PaperAutopilotEventKind,
  type PaperAutopilotHaltReason,
  type PaperAutopilotOrderIntent,
  type PaperAutopilotPhase,
  type PaperAutopilotPolicy,
  type PaperAutopilotPositionState,
  type PaperAutopilotSignalBook,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
  type ProtectiveResumeEvaluation,
} from '../../shared/paper-autopilot.ts';
import {
  afterCloseBuffer,
  classifyDailyCaptureWindow,
  type ExchangeNotice,
} from '../../shared/trading-policy.ts';
import {
  KisFailure,
  KisNotSent,
  assertPaperKisRestEndpoint,
  resolveEffectiveExchangeNotice,
  type KisClient,
} from '../kis.ts';
import type { MarketDataSync } from '../market-sync.ts';
import { seoulDay } from '../morning.ts';
import { redactSensitiveValue } from '../redact.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  AutopilotSignalInvalidatedNotSent,
  brokerOrderCompositeKey,
  computeAutopilotProtectiveSellQty,
  computeOpenExternalSellQty,
  computeOpenLocalSellQty,
  computeTodayFilledBuyAmountSnapshot,
  mergeBrokerOrderSnapshots,
  normalizeBrokerExecutionLookupKey,
  resolveLocalLinkedBrokerOrderMap,
  shouldRefreshEntryQuoteOrderbookPair,
  type AutopilotPrefetchedBuyingPower,
  type AutopilotSignalCheckContext,
  type AutopilotSubmitContext,
  type PaperBroker,
  type TodayFilledBuySnapshot,
} from '../paper.ts';
import type { AutopilotRealtimeTick, Realtime } from '../realtime.ts';
import {
  AccountLeaseConflictError,
  AccountLeaseLostError,
  type AccountLeaseManager,
} from '../account-lease.ts';
import {
  isSqliteBusyError,
  type AutopilotRangeReconcileMeta,
  type BrokerExecutionRecord,
  type Store,
} from '../store.ts';
import { record } from '../engine.ts';
import type { P0AlertNotifier } from '../notifier.ts';
import {
  computeAutopilotSignalKey,
  computeMinOneShareRequiredBudget,
  formatProtectiveMarketSellReason,
  planAutopilotBuyOrder,
  planAutopilotSellOrder,
  type ResolvedProtectiveMarketSellAudit,
} from './execution-planner.ts';
import {
  buildAutopilotSignalBook,
  isConfirmedConnectionBalance,
  loadConfirmedPriorBars,
  loadConfirmedPriorBarsWithMeta,
  mergeHoldingsForReclamp,
  reallocateSignalBookAfterSettlement,
  reclampSignalBook,
  resolvePositionValuationPrice,
  type PromotedStudioCandidateInput,
  type SettlementReallocationResult,
} from './signal-book.ts';
import {
  captureWindowPriority,
  isQualifiedRawDailyRun,
  resolveBarCaptureWindowFromRun,
  resolveEffectiveDailyRunCaptureWindow,
  resolveMorningBarsCaptureWindow,
  sanitizeConfirmedBars,
} from '../confirmed-bars.ts';
import { previousKrxTradingDay } from '../store.ts';
import {
  computeFilledBuyAmount,
  computeOpenBuyReserve,
  resolveAutopilotTradableCash,
  resolveAutopilotTradableCashSource,
  type OpenBuyReserveOrder,
} from './tradable-cash.ts';

/** `arm()` 내부 장전 확정 일봉 보정 인라인 최대 대기 시간 상한 (`10초`, `pre-open-auto-arm.ts` 25초 타임아웃 충돌 회피). */
export const PRE_OPEN_ARM_BACKFILL_WAIT_MS = 10_000;
/** `rolloverToNewTradingDay()` 장전 확정 일봉 보정 최대 bounded 대기 상한 (`90초`, 개장 2분 전 경계로 추가 절단). */
export const PRE_OPEN_ROLLOVER_BACKFILL_WAIT_MS = 90_000;
/** 유휴(`armed === false`) 상태 `08:00~08:30 KST` 장전 확정 보정 점검 타이머 주기 (`30초`). */
export const IDLE_PRE_OPEN_BACKFILL_INTERVAL_MS = 30_000;
/** 장전 확정 보정 허용 마감 버퍼 (개장 시각 `sessionOpenMs - 120_000`, 평일 `08:58 KST`). */
export const PRE_OPEN_BACKFILL_OPEN_BUFFER_MS = 120_000;

export interface PreOpenBackfillCheckResult {
  needed: boolean;
  expectedPriorCompact: string | null;
  reason: string;
}

/** item:570 PR-A2 설계 C: 체결 정산 재배분 1회 실행 결과(감사·테스트용). */
export type SettlementReallocationRunStatus =
  | 'skipped_not_armed'
  | 'skipped_in_progress'
  | 'skipped_no_trigger'
  | 'skipped_no_book'
  | 'skipped_stale_balance'
  | 'rejected_risk_generation'
  | 'fail_closed'
  | 'no_change'
  | 'committed'
  | 'commit_failed';

export interface SettlementReallocationRun {
  status: SettlementReallocationRunStatus;
  reason: string;
  triggerRequestIds: string[];
  result?: SettlementReallocationResult;
  wsResubscribeRequested?: boolean;
}

export class AutopilotHttpError extends Error {
  constructor(
    readonly status: number,
    readonly reasonCode: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AutopilotHttpError';
  }
}

const SUBMIT_NOT_ACCEPTED_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/거래정지|정리매매|변동성완화|단일가|\bVI\b/i, 'TRADING_HALT_OR_VI'],
  [/예수금|현금|증거금|매수가능|가능수량|예산/, 'INSUFFICIENT_CASH'],
  [/상한가|하한가|가격 제한|호가단위|슬리피지/, 'PRICE_OR_TICK_LIMIT'],
  [/초당|속도|대기열|rate-limit|EGW002/i, 'RATE_LIMIT'],
  [/정규장|시간창|개장|장마감/, 'SESSION_CLOSED'],
];

const SUBMIT_VALIDATION_FAILED_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/호가창.*유효기간|호가창 수신 시각|ORDERBOOK_STALE/, 'ORDERBOOK_STALE'],
  [/현재가 수신 시각|시세가 만료|QUOTE_STALE/, 'QUOTE_STALE'],
  [/변동성완화장치|\bVI\b|단일가/, 'VI_OR_AUCTION'],
  [/거래정지|정리매매/, 'TRADING_HALT_OR_LIQUIDATION'],
  [/가격 괴리|기준선 아래로 이탈|QUOTE_ORDERBOOK_DIVERGENCE/, 'PRICE_DIVERGENCE_OR_RETREAT'],
  [/스프레드|SPREAD_TOO_WIDE/, 'SPREAD_TOO_WIDE'],
  [/상한가|하한가|가격 제한|슬리피지|단가 상한/, 'PRICE_LIMIT_OR_SLIPPAGE'],
  [/호가단위|단조|1호가|잔량이 0|교차/, 'ORDERBOOK_INVALID'],
  [/예비현금|현금|예수금|매수 가능|예산/, 'INSUFFICIENT_CASH'],
  [/1회 주문 한도|종목당 최대|손실 한도|신규 주문 정지|baselineUnverified|위험 한도|정책 리비전|shadow 전환/, 'RISK_OR_POLICY_GUARD'],
  [/미체결|원장|계약이 손상|불명|전용 실행 모드/, 'LEDGER_OR_MODE_GUARD'],
  [/정규장|시간창|개장|장마감/, 'SESSION_CLOSED'],
  [/방어 모드|운용 상태가 해제/, 'AUTOPILOT_STATE_CHANGED'],
  [/초당|대기열|rate-limit|타임아웃|지연|통신|EGW/i, 'RATE_LIMIT_OR_TRANSPORT'],
];

/**
 * `executeEntrySignal`의 `SUBMIT_NOT_ACCEPTED`·`SUBMIT_VALIDATION_FAILED` 차단 사유를
 * 동적 가격·수치 원문 없이 유한 정규화 코드 집합으로 분류한다(`#453 MN-1`).
 */
export function classifyEntrySubmitBlockedReasonKey(
  prefix: 'SUBMIT_NOT_ACCEPTED' | 'SUBMIT_VALIDATION_FAILED',
  detail: string,
  statusHint?: string,
): string {
  const msg = detail ?? '';
  if (prefix === 'SUBMIT_NOT_ACCEPTED') {
    for (const [pattern, code] of SUBMIT_NOT_ACCEPTED_RULES) {
      if (pattern.test(msg)) return `SUBMIT_NOT_ACCEPTED:${code}`;
    }
    const finiteStatus =
      statusHint === 'rejected'
        ? 'REJECTED'
        : statusHint === 'unknown'
          ? 'UNKNOWN'
          : statusHint === 'sending'
            ? 'SENDING'
            : 'OTHER';
    return `SUBMIT_NOT_ACCEPTED:BROKER_${finiteStatus}`;
  }
  for (const [pattern, code] of SUBMIT_VALIDATION_FAILED_RULES) {
    if (pattern.test(msg)) return `SUBMIT_VALIDATION_FAILED:${code}`;
  }
  return 'SUBMIT_VALIDATION_FAILED:OTHER';
}

export interface StopRecoveryCheckInput {
  /** 재조회된 최신 브로커 REST 시세(`exchangeTsMs`가 존재하면 함께 전달). */
  quote: KisQuote & { exchangeTsMs?: number };
  /** 현재 포지션의 유효 손절선(`effectiveStopPrice`). */
  effectiveStopPrice: number;
  /** 하락 트리거 시점의 거래소 체결 시각(ms, 가용 시). */
  triggerExchangeTsMs?: number;
  /** 하락 트리거 시점의 누적 거래량(가용 시). */
  triggerVolume?: number;
  /** 하락 트리거 직전까지 관측됐던 가격 이력 집합(직전 `currentPrice`, `highestPrice`, `averagePrice` 등). */
  priorObservedPrices: Iterable<number>;
}

export type StopRecoveryReason =
  | 'stopped_or_liquidation'
  | 'below_or_equal_stop'
  | 'older_exchange_timestamp'
  | 'newer_exchange_timestamp'
  | 'decreased_cumulative_volume'
  | 'unchanged_cumulative_volume'
  | 'increased_cumulative_volume'
  | 'novel_price_above_stop'
  | 'ambiguous_prior_price_fail_safe_sell';

export interface StopRecoveryCheckResult {
  recovered: boolean;
  reason: StopRecoveryReason;
}

/**
 * 포지션 상태로부터 하락 트리거 직전까지 관측됐던 가격 집합을 도출한다.
 * (`priorObservedPrices` 이력 + `highestPrice` + 유효 `averagePrice`)
 */
export function collectPriorObservedPrices(pos: PaperAutopilotPositionState): Set<number> {
  const prices = new Set<number>();
  if (pos.priorObservedPrices) {
    for (const p of pos.priorObservedPrices) {
      if (Number.isFinite(p) && p > 0) {
        prices.add(p);
      }
    }
  }
  if (Number.isFinite(pos.highestPrice) && pos.highestPrice > 0) {
    prices.add(pos.highestPrice);
  }
  if (Number.isFinite(pos.averagePrice) && pos.averagePrice > 0) {
    prices.add(pos.averagePrice);
  }
  return prices;
}

/**
 * 실시간 WS/원장 하락 신호(`triggerPrice <= effectiveStopPrice`) 이후 조회된 브로커 REST 시세(`quote`)가
 * **미갱신 과거 스냅샷**인지 아니면 **실제로 손절선 위로 반등한 최신 회복 체결**인지 단일 정책으로 판정한다(`R9 Blocker 1·2` · `R10 Blocker 1`).
 *
 * ### 판정 근거 및 단조 반증(Fail-Safe) 정책
 * `quote.price > effectiveStopPrice`이고 정상 거래 상태(`!stopped && liquidation !== true`)일 때:
 * 1. **거래소 체결 시각 단조 비교 (`newer_exchange_timestamp` / `older_exchange_timestamp`)**:
 *    동일 거래일 기준 `quote.exchangeTsMs`와 `triggerExchangeTsMs`가 모두 유효할 때
 *    `quote.exchangeTsMs > triggerExchangeTsMs`이면 회복(`true`),
 *    **`quote.exchangeTsMs < triggerExchangeTsMs`이면 과거 체결 반증이 확정되므로 하위 가격 이력 분기로 넘어가지 않고 즉시 `false`를 반환**한다.
 * 2. **누적 거래량 단조 비교 (`increased_cumulative_volume` / `decreased_cumulative_volume` / `unchanged_cumulative_volume`)**:
 *    동일 거래일 기준 `quote.volume`과 `triggerVolume`이 모두 유효한 유한 비음수 숫자로 제공되었을 때
 *    - `quote.volume > triggerVolume`이면 실제 추가 체결이 입증되었으므로 회복(`true`)으로 판정한다(`80,000 -> 77,000 -> 80,000` 동일가 반등 포함).
 *    - **`quote.volume < triggerVolume`이면 명백한 과거 시세 반증이므로 절대 가격 이력 분기로 fallthrough하지 않고 즉시 `false`를 반환**한다.
 *    - 양쪽 모두 양수이고 `quote.volume === triggerVolume`인 경우에도 체결 추가 없이 가격이 상회로 바뀔 수 없으므로 즉시 `false`를 반환한다(오직 한쪽이라도 거래량 미제공/`undefined`일 때만 아래 3번 가격 이력 분기로 진행한다).
 * 3. **하락 직전 관측 이력과 구별되는 신규 회복 가격 (`novel_price_above_stop`)**:
 *    위 (1)·(2) 메타데이터가 제공되지 않아 체결 시각·거래량으로 선후를 판별할 수 없는 경우에만,
 *    `quote.price`가 하락 직전 관측 가격 이력(`priorObservedPrices`: 직전 `currentPrice`, `highestPrice`, `averagePrice` 등)에 없던 새로운 손절선 상회 가격(예: `82,000`원)이면 회복으로 판정한다.
 * 4. **불확실성 시 손절 유지 (`ambiguous_prior_price_fail_safe_sell`)**:
 *    체결시각·누적거래량 증가 증거 없이 하락 직전에 이미 관측됐던 가격(예: `80,000`원)을 그대로 반환하는 경우에는
 *    미갱신 REST 스냅샷 지연을 배제할 수 없으므로 실시간 WS 하락 체결 신호를 우선 유지(`recovered: false`)한다.
 */
export function isConfirmedStopRecovery(input: StopRecoveryCheckInput): StopRecoveryCheckResult {
  const {
    quote,
    effectiveStopPrice,
    triggerExchangeTsMs,
    triggerVolume,
    priorObservedPrices,
  } = input;

  if (quote.stopped || quote.liquidation === true) {
    return { recovered: false, reason: 'stopped_or_liquidation' };
  }
  if (!Number.isFinite(quote.price) || quote.price <= 0 || quote.price <= effectiveStopPrice) {
    return { recovered: false, reason: 'below_or_equal_stop' };
  }

  if (
    quote.exchangeTsMs !== undefined &&
    triggerExchangeTsMs !== undefined &&
    Number.isFinite(quote.exchangeTsMs) &&
    Number.isFinite(triggerExchangeTsMs)
  ) {
    if (quote.exchangeTsMs > triggerExchangeTsMs) {
      return { recovered: true, reason: 'newer_exchange_timestamp' };
    }
    if (quote.exchangeTsMs < triggerExchangeTsMs) {
      return { recovered: false, reason: 'older_exchange_timestamp' };
    }
  }

  const hasValidQuoteVolume =
    quote.volume !== undefined &&
    Number.isFinite(quote.volume) &&
    quote.volume >= 0;
  const hasValidTriggerVolume =
    triggerVolume !== undefined &&
    Number.isFinite(triggerVolume) &&
    triggerVolume >= 0;
  if (hasValidQuoteVolume && hasValidTriggerVolume) {
    const qVol = quote.volume!;
    const tVol = triggerVolume!;
    if (qVol > tVol) {
      return { recovered: true, reason: 'increased_cumulative_volume' };
    }
    if (qVol < tVol) {
      return { recovered: false, reason: 'decreased_cumulative_volume' };
    }
    if (qVol > 0 && tVol > 0 && qVol === tVol) {
      return { recovered: false, reason: 'unchanged_cumulative_volume' };
    }
  }

  const priorSet =
    priorObservedPrices instanceof Set ? priorObservedPrices : new Set(priorObservedPrices);
  if (!priorSet.has(quote.price)) {
    return { recovered: true, reason: 'novel_price_above_stop' };
  }

  return { recovered: false, reason: 'ambiguous_prior_price_fail_safe_sell' };
}

type QueuePriority = 1 | 2 | 3;

interface QueuedTask<T> {
  priority: QueuePriority;
  seq: number;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

/**
 * 3단 직렬 우선순위 큐 (`1: 보호매도·필수 대조` > `2: 신규 매수·일반 청산` > `3: 방어 시세 폴링·장후 마감`).
 */
class PrioritySerialQueue {
  private pending: QueuedTask<unknown>[] = [];
  private activePriority: QueuePriority | null = null;
  private seq = 0;
  private idleWaiters: Array<() => void> = [];

  enqueue<T>(priority: QueuePriority, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        priority,
        seq: ++this.seq,
        run: run as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.pending.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      this.pump();
    });
  }

  hasHighPriorityPendingOrActive(): boolean {
    if (this.activePriority !== null && this.activePriority <= 2) return true;
    return this.pending.some((item) => item.priority <= 2);
  }

  isBusy(): boolean {
    return this.activePriority !== null || this.pending.length > 0;
  }

  async drain(): Promise<void> {
    if (!this.isBusy()) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  clearPendingLowerThan(minKeepPriority: QueuePriority = 1) {
    const kept: QueuedTask<unknown>[] = [];
    for (const item of this.pending) {
      if (item.priority <= minKeepPriority) {
        kept.push(item);
      } else {
        item.reject(new Error('자율 운용 상태 전환으로 대기 작업을 취소했습니다.'));
      }
    }
    this.pending = kept;
  }

  private pump(): void {
    if (this.activePriority !== null) return;
    const next = this.pending.shift();
    if (!next) {
      const waiters = this.idleWaiters.splice(0);
      for (const notify of waiters) notify();
      return;
    }
    this.activePriority = next.priority;
    void Promise.resolve()
      .then(next.run)
      .then(
        (val) => next.resolve(val),
        (err) => next.reject(err),
      )
      .finally(() => {
        this.activePriority = null;
        this.pump();
      });
  }
}

const SUPERVISOR_BACKOFF_BASE_MS = 5_000;
const SUPERVISOR_BACKOFF_MIN_MS = 4_000;
const SUPERVISOR_BACKOFF_MAX_MS = 300_000;
const SUPERVISOR_BACKOFF_MAX_EXPONENT = 6;
const SUPERVISOR_BACKOFF_JITTER_RATIO = 0.2;
const POST_CLOSE_JITTER_MIN_MS = 1_000;
const POST_CLOSE_JITTER_MAX_MS = 4_000;
const OPENING_WS_SWEEP_JITTER_MIN_MS = 7_000;
const OPENING_WS_SWEEP_JITTER_MAX_MS = 8_500;
const MAX_OPEN_UNIT_RANDOM = 1 - Number.EPSILON;

/**
 * 주입된 난수 반환값을 반개구간 `[0, 1)` 내 유한 실수로 안전 클램프한다.
 * - 비수치 런타임 입력(`typeof raw !== 'number'`)과 `NaN`은 중립 중앙값(`0.5`), `0` 이하는 `0`, `1` 이상은 `1 - Number.EPSILON`으로 보정한다.
 */
export function clampAutopilotUnitRandom(raw: number): number {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return 0.5;
  if (raw <= 0) return 0;
  if (raw >= 1) return MAX_OPEN_UNIT_RANDOM;
  return raw;
}

/**
 * 수퍼바이저 연속 실패 횟수에 따른 지수 백오프(선언 상한 300초)에 ±20% 지터를 적용하고 `[4_000, 300_000]ms`로 클램프한다.
 */
export function computeSupervisorBackoffMs(failureCount: number, rawRandom: number): number {
  const safeCount = Number.isFinite(failureCount) ? Math.max(0, Math.trunc(failureCount)) : 0;
  const baseMs = Math.min(
    SUPERVISOR_BACKOFF_MAX_MS,
    SUPERVISOR_BACKOFF_BASE_MS * 2 ** Math.min(SUPERVISOR_BACKOFF_MAX_EXPONENT, safeCount),
  );
  const u = clampAutopilotUnitRandom(rawRandom);
  const jitterMultiplier = 1 + (u * 2 - 1) * SUPERVISOR_BACKOFF_JITTER_RATIO;
  const candidateMs = Math.round(baseMs * jitterMultiplier);
  return Math.min(SUPERVISOR_BACKOFF_MAX_MS, Math.max(SUPERVISOR_BACKOFF_MIN_MS, candidateMs));
}

/**
 * 장후 마감 버퍼 도달 직후 VTS 정각 스파이크 회피를 위한 거래일별 1~4초(`1_000..4_000ms`) 지터 오프셋을 계산한다.
 */
export function computePostCloseJitterOffsetMs(rawRandom: number): number {
  const u = clampAutopilotUnitRandom(rawRandom);
  const spanMs = POST_CLOSE_JITTER_MAX_MS - POST_CLOSE_JITTER_MIN_MS;
  const candidateMs = POST_CLOSE_JITTER_MIN_MS + Math.round(u * spanMs);
  return Math.min(POST_CLOSE_JITTER_MAX_MS, Math.max(POST_CLOSE_JITTER_MIN_MS, candidateMs));
}

/**
 * `pre_open_ready`에서 정규장 정각 개장(`09:00:00 KST` 등 `HH:00:00`) 첫 연결 진입 시
 * KIS VTS 벽시계 정각 TCP 스윕(`HH:00:01~06`)에 의한 이중 단절·`EGW00215` 대조 충돌을 회피하기 위한
 * 거래일별 개장 지터 오프셋(`7_000..8_500ms`)을 계산한다(`#527` 조건 4).
 * - 비수치·`NaN`·`±Infinity` 또는 `[0, 1]` 범위 외 입력은 `7_000ms` 하한으로 폴백한다.
 */
export function computeOpeningWsSweepJitterOffsetMs(rawRandom: number): number {
  if (typeof rawRandom !== 'number' || !Number.isFinite(rawRandom) || rawRandom < 0 || rawRandom > 1) {
    return OPENING_WS_SWEEP_JITTER_MIN_MS;
  }
  const u = clampAutopilotUnitRandom(rawRandom);
  const spanMs = OPENING_WS_SWEEP_JITTER_MAX_MS - OPENING_WS_SWEEP_JITTER_MIN_MS;
  const candidateMs = OPENING_WS_SWEEP_JITTER_MIN_MS + Math.round(u * spanMs);
  return Math.min(
    OPENING_WS_SWEEP_JITTER_MAX_MS,
    Math.max(OPENING_WS_SWEEP_JITTER_MIN_MS, candidateMs),
  );
}

/**
 * 당일 유효 `approval_key`를 재사용할 수 있는 1차 일시 WS 단절 시 초기 재연결 대기(`1_000..2_500ms`) 지터를 계산한다.
 * - 비수치·`NaN`·`±Infinity`(및 `sampleRawRandom()` 예외 폴백) 또는 `[0, 1]` 범위 외 입력은 `1_000ms`로 폴백한다.
 */
export function computeWsInitialReconnectDelayMs(rawRandom: number): number {
  if (typeof rawRandom !== 'number' || !Number.isFinite(rawRandom) || rawRandom < 0 || rawRandom > 1) {
    return AUTOPILOT_WS_INITIAL_RECONNECT_MS;
  }
  const u = clampAutopilotUnitRandom(rawRandom);
  const spanMs = AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS - AUTOPILOT_WS_INITIAL_RECONNECT_MS;
  const candidateMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS + Math.round(u * spanMs);
  return Math.min(
    AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS,
    Math.max(AUTOPILOT_WS_INITIAL_RECONNECT_MS, candidateMs),
  );
}

export type WsReconnectYieldOutcome =
  | 'fresh_yield'
  | 'stale_no_yield'
  | 'near_stop_no_yield'
  | 'deadline_expired';

export type SupervisorErrorCategory = 'transient' | 'permanent' | 'runtime';

export interface SupervisorErrorClassification {
  readonly level: 'warning' | 'error';
  readonly category: SupervisorErrorCategory;
  readonly kind: ConnectionFailure['kind'] | 'unknown';
  readonly tag: `[${SupervisorErrorCategory}:${ConnectionFailure['kind'] | 'unknown'}]`;
  readonly code?: string;
}

/**
 * 수퍼바이저 루프에서 포착된 예외를 `ConnectionFailure.kind` 9종 및 비-`KisFailure` 런타임 예외로 전수 분류한다.
 * - 일시 오류(`rate-limit`, `upstream`, `network`, `expired`): `warning` + `[transient:<kind>]`
 * - 영구·거부 오류(`permission`, `invalid`, `missing`, `contract`, `rejected`): `error` + `[permanent:<kind>]`
 * - 비-`KisFailure` 런타임 예외: `error` + `[runtime:unknown]`
 */
export function classifySupervisorError(err: unknown): SupervisorErrorClassification {
  if (err instanceof KisFailure) {
    switch (err.kind) {
      case 'rate-limit':
      case 'upstream':
      case 'network':
      case 'expired':
        return {
          level: 'warning',
          category: 'transient',
          kind: err.kind,
          tag: `[transient:${err.kind}]`,
          ...(err.code ? { code: err.code } : {}),
        };
      case 'permission':
      case 'invalid':
      case 'missing':
      case 'contract':
      case 'rejected':
        return {
          level: 'error',
          category: 'permanent',
          kind: err.kind,
          tag: `[permanent:${err.kind}]`,
          ...(err.code ? { code: err.code } : {}),
        };
      default: {
        const _exhaustive: never = err.kind;
        void _exhaustive;
        return {
          level: 'error',
          category: 'runtime',
          kind: 'unknown',
          tag: '[runtime:unknown]',
        };
      }
    }
  }
  return {
    level: 'error',
    category: 'runtime',
    kind: 'unknown',
    tag: '[runtime:unknown]',
  };
}

export interface PaperAutopilotOptions {
  store: Store;
  kis: KisClient;
  paper: PaperBroker;
  realtime: Realtime;
  sync: MarketDataSync;
  dedicatedRun: boolean;
  now?: () => number;
  /** 결정론 단위 테스트용 난수 생성기(기본 `Math.random`, 반환값은 `[0, 1)`로 안전 클램프). */
  random?: () => number;
  notice?: ExchangeNotice;
  readPromotedStudioCandidates?: () => readonly PromotedStudioCandidateInput[];
  accountLease?: AccountLeaseManager;
  notifier?: P0AlertNotifier;
  /** `arm()` 내부 장전 보정 동기화 인라인 최대 대기 상한(ms, 기본 `10_000`). */
  preOpenArmBackfillWaitMs?: number;
  /** `rolloverToNewTradingDay()` 장전 보정 동기화 최대 대기 상한(ms, 기본 `90_000`). */
  preOpenRolloverBackfillWaitMs?: number;
}

export class PaperAutopilot {
  private readonly store: Store;
  private readonly kis: KisClient;
  private readonly paper: PaperBroker;
  private readonly realtime: Realtime;
  private readonly sync: MarketDataSync;
  private readonly dedicatedRun: boolean;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly notice?: ExchangeNotice;
  private readonly readPromotedStudioCandidates?: () => readonly PromotedStudioCandidateInput[];
  private readonly accountLease: AccountLeaseManager;
  private readonly notifier?: P0AlertNotifier;
  private readonly preOpenArmBackfillWaitMs: number;
  private readonly preOpenRolloverBackfillWaitMs: number;
  private readonly sessionId = randomUUID();
  private readonly queue = new PrioritySerialQueue();

  private armed = false;
  private armedAt: string | null = null;
  private armGeneration = 0;
  private controlGeneration = 0;
  private activeLeaseHandleId: symbol | null = null;
  private readonly pendingArmLeaseHandles = new Set<symbol>();
  private armInFlight: Promise<PaperAutopilotSnapshot> | null = null;
  private activeDay: string | null = null;
  private dayPreOpenVerifiedFor: string | null = null;
  private phase: PaperAutopilotPhase;
  private wsMode: PaperAutopilotWsMode = 'idle';
  private haltReason: PaperAutopilotHaltReason = null;
  private haltedSince: string | null = null;
  private haltedAccount: string | null = null;
  private haltSequenceId = 0;
  private activeHaltEpisode: {
    sequenceId: number;
    account: string;
    reason: Exclude<PaperAutopilotHaltReason, null>;
    haltedSince: string;
    unknownAutoReconcileConsumed: boolean;
  } | null = null;
  private unknownAutoReconcileTimer?: ReturnType<typeof setTimeout>;
  private unknownAutoReconcileAbortController: AbortController | null = null;
  private unknownAutoReconcileInFlight = false;
  private autoReconcileStatus: AutoReconcileStatusSummary | null = null;
  private prolongedHaltWatchdogTimer?: ReturnType<typeof setInterval>;
  private readonly journaledProlongedMilestones = new Map<string, number>();
  private readonly webhookQueuedProlongedMilestones = new Map<string, number>();
  private protectiveOnlyLatch = false;
  private lastProtectiveResumeEvaluation: ProtectiveResumeEvaluation | null = null;
  private lastDefensePollAt: string | null = null;
  private lastDefensePollMs = -Infinity;
  private nextWsReconnectAtMs = -Infinity;
  private wsConnectStartedAtMs = -Infinity;
  private wsDisconnectStartedAtMs = -Infinity;
  private wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
  private wsYieldedInCurrentDisconnect = false;
  private lastRecordedWsYieldOutcome: WsReconnectYieldOutcome | null = null;
  private liveWsEstablishedAtMs = -Infinity;
  private wsReconnectAttempts = 0;
  private readonly activePostCloseSyncWatchers = new Map<string, symbol>();
  private readonly preOpenBackfillAttemptedKeys = new Set<string>();
  private readonly activePreOpenRebuildWatchers = new Map<string, symbol>();
  private readonly activePreOpenRebuildPromises = new Set<Promise<void>>();
  private idlePreOpenBackfillTimer?: ReturnType<typeof setInterval>;
  private supervisorFailureCount = 0;
  private supervisorErrorSeq = 0;
  private nextSupervisorRetryAtMs = -Infinity;
  private supervisorTimer?: ReturnType<typeof setInterval>;
  private wsReconnectTimer?: ReturnType<typeof setTimeout>;
  private pendingReconnect = false;
  private postCloseJitterTimer?: ReturnType<typeof setTimeout>;
  private pendingPostCloseWakeup = false;
  private postCloseJitterSample: { day: string; offsetMs: number } | null = null;
  private openingWsJitterTimer?: ReturnType<typeof setTimeout>;
  private pendingOpeningWsWakeup = false;
  private openingWsJitterSample: { day: string; offsetMs: number } | null = null;
  private pendingPersistenceTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private supervisorRunning = false;
  private inFlightSignalKeys = new Set<string>();
  private shadowRecordedKeys = new Set<string>();
  private blockedAlertCooldownUntil = new Map<string, number>();
  private lastBlockedAlertPruneDay: string | null = null;
  private readonly settlementReallocHoldWarnUntil = new Map<string, number>();
  private wsEstablishInFlight = false;
  private wsResubscribeInFlight = false;
  private pendingWsResubscribe: { day: string; codes: string[]; expectedGen: number } | null = null;
  private wsEstablishSeq = 0;
  private wsInitialFastReconnectPending = false;
  private yieldedToAutoReconcile = false;
  private lastAutoReconcileUrgentPollMs = -Infinity;
  private lastOpeningSweepUrgentPollMs = -Infinity;
  private inMemoryUnverifiedKeys = new Set<string>();
  private pendingBaselinePersist = new Map<
    string,
    { account: string; day: string; reason: string; updatedAt: string }
  >();
  private pendingPostOpenRecheck = new Map<
    string,
    { account: string; day: string; atMs: number; reasonOverride?: string | null }
  >();
  private pendingArmedStatePersist: {
    armed: boolean;
    armedAt: string | null;
    halted?: boolean;
    haltReason?: string | null;
    haltedAt?: string | null;
    haltedAccount?: string | null;
    clearHalt?: boolean;
    clearPriorRestartContext?: boolean;
  } | null = null;
  private pendingEvents: Array<{ account: string; event: PaperAutopilotEvent }> = [];
  private lastKnownConfig: { revision: number; policy: PaperAutopilotPolicy } = {
    revision: 1,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
  };
  /** R3-3: 관측된 위험 한도 세대/시그니처와 SignalBook에 실제 영속 반영된 세대/시그니처를 엄격 분리한다. */
  private observedRiskRevision = 0;
  private lastObservedRiskSig: string | null = null;
  private appliedRiskRevision = 0;
  private appliedRiskSig: string | null = null;
  private pendingRiskReclampReason: string | null = null;
  /** item:570 PR-A2 설계 C: 체결 정산 재배분 멱등 완료 키(`account:day:requestId`). */
  private readonly settlementReallocDoneKeys = new Set<string>();
  /** item:570 PR-A2 설계 C: 단일 직렬 큐에 재배분 작업이 이미 대기 중인지 여부(중복 적재 방지). */
  private settlementReallocQueued = false;
  /** item:570 PR-A2 Minor-1: 큐 대기 중 도착한 최신 잔고·브로커 주문 스냅샷 병합 버퍼. */
  private pendingSettlementReallocInput: {
    account: string;
    day: string;
    connection: ConnectionState;
    brokerOrders?: readonly BrokerOrder[];
  } | null = null;
  /** item:570 PR-A2 Major-1 · `#572`: `(account:day)` 시초/무장 시점 기준 보유 수량·선행 당일 체결·확정 정산현금 스냅샷. */
  private readonly openingHoldingsByAccountDay = new Map<
    string,
    {
      preOpenVerified: boolean;
      heldByCode: Map<string, number>;
      armBuyFilledByCode: Map<string, number>;
      armSellFilledByCode: Map<string, number>;
      openingSettlementCash: number | null;
      openingTotalEquity: number | null;
    }
  >();

  constructor(options: PaperAutopilotOptions) {
    this.store = options.store;
    this.kis = options.kis;
    this.paper = options.paper;
    this.realtime = options.realtime;
    this.sync = options.sync;
    this.dedicatedRun = options.dedicatedRun;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.notice = options.notice;
    this.readPromotedStudioCandidates = options.readPromotedStudioCandidates;
    this.accountLease = options.accountLease ?? options.store.accountLease;
    this.notifier = options.notifier;
    this.preOpenArmBackfillWaitMs = Math.max(
      0,
      Math.trunc(options.preOpenArmBackfillWaitMs ?? PRE_OPEN_ARM_BACKFILL_WAIT_MS),
    );
    this.preOpenRolloverBackfillWaitMs = Math.max(
      0,
      Math.trunc(options.preOpenRolloverBackfillWaitMs ?? PRE_OPEN_ROLLOVER_BACKFILL_WAIT_MS),
    );
    if (this.notice) {
      this.paper.setEnvExchangeNotice(this.notice);
      this.realtime.setEnvExchangeNotice(this.notice);
    }

    this.phase = this.dedicatedRun ? 'restricted_disabled' : 'disarmed';
    if (!this.dedicatedRun) {
      try {
        const persistedCfg = this.store.autopilotConfig();
        this.lastKnownConfig = { revision: persistedCfg.revision, policy: persistedCfg.policy };
        if (persistedCfg.halted) {
          const parsedReason = paperAutopilotHaltReasonSchema.safeParse(persistedCfg.haltReason);
          const resolvedReason: Exclude<PaperAutopilotHaltReason, null> =
            parsedReason.success && parsedReason.data !== null ? parsedReason.data : 'risk_halted';
          const currentAccount = this.accountKey();
          this.phase = 'halted';
          this.haltReason = resolvedReason;
          const samePersistedAccount =
            persistedCfg.haltedAccount === null || persistedCfg.haltedAccount === currentAccount;
          // Minor 1: 저장된 정지 계좌가 명시적으로 현재 계좌와 다르면 현재 계좌의 과거 정지 이벤트를 끌어와 오복원하지 않는다.
          const restoredHaltedAt = samePersistedAccount
            ? (persistedCfg.haltedAt ??
              this.findFallbackHaltedSinceFromEvents(currentAccount, resolvedReason))
            : null;
          this.haltedSince = restoredHaltedAt;
          this.haltedAccount = samePersistedAccount ? currentAccount : persistedCfg.haltedAccount;
          if (samePersistedAccount) {
            const seq = ++this.haltSequenceId;
            this.activeHaltEpisode = {
              sequenceId: seq,
              account: currentAccount,
              reason: resolvedReason,
              haltedSince: restoredHaltedAt ?? new Date(this.now()).toISOString(),
              unknownAutoReconcileConsumed: resolvedReason === 'unknown_order',
            };
          }
        }
        const initialRisk = this.store.read().risk;
        const initSig = this.riskSignature(initialRisk);
        this.lastObservedRiskSig = initSig;
        this.appliedRiskSig = initSig;
      } catch {
        // 초기화 중 일시 잠금 오류 무시(절대 재개 판단은 수행하지 않음)
      }
    }

    // 네트워크/타이머 자동 시작 없음 · 생성자에서 절대 protective_only 자동 재개 판단 없음(100% Inert 초기화)
    this.paper.setAutopilotIsArmedGetter(() => this.armed);
    this.paper.setAutopilotProtectiveOnlyGetter(() => this.protectiveOnlyLatch);
    this.paper.setAutopilotBalanceObserver(
      (connection, brokerOrders, rangeMeta, contradictedCodes, options) =>
        this.handleBalanceObserved(
          connection,
          brokerOrders,
          rangeMeta,
          contradictedCodes,
          options,
        ),
    );
    this.paper.setAutopilotContradictionObserver((local) => {
      this.recordEvent(
        'error',
        'order_blocked',
        `종결 주문 사후 대조 모순 감지 (${local.code})`,
        `종결 상태(${local.status}) 주문에 모순된 KIS 응답이 관측되어 원장 덮어쓰기를 차단하고 감사 경보를 기록했습니다.`,
        local.code,
      );
    });
    this.paper.setAutopilotForeignOrderObserver((fo, relocked, promotedFromPending) => {
      this.recordEvent(
        'error',
        'foreign_order',
        relocked
          ? `확인된 외부 주문 추가 체결 감지 (${fo.code})`
          : promotedFromPending
            ? `유예 외부 주문 미확인 확정 (${fo.code})`
            : `미확인 외부 주문 감지 (${fo.code})`,
        relocked
          ? `개별 확인 해제했던 외부 주문(#${fo.brokerId})에 추가 체결(누적 ${fo.cumFilledQty}주)이 감지되어 자동 경로 신규 매수를 재차단했습니다.`
          : promotedFromPending
            ? `복구 매칭 유예(pending_match) 중이던 외부 주문(${fo.side === 'buy' ? '매수' : '매도'} ${fo.qty}주, #${fo.brokerId})이 로컬 주문과 연결되지 않아 미확인 확정 처리하고 자동 경로 신규 매수를 차단했습니다.`
            : `로컬 원장에 없는 외부 브로커 주문(${fo.side === 'buy' ? '매수' : '매도'} ${fo.qty}주, #${fo.brokerId})이 감지되어 자동 경로 신규 매수를 차단했습니다.`,
        fo.code,
      );
    });
    this.realtime.setAutopilotHooks({
      isArmed: () => this.isArmed(),
      onTick: (tick) => {
        void this.handleWsTick(tick).catch((err) => {
          this.handleSupervisorError(err, '실시간 틱 처리 예외');
        });
      },
      onReady: () => {
        if (!this.armed || this.realtime.socketOwner() !== 'autopilot') return;
        this.clearWsReconnectTimer();
        this.clearOpeningWsJitterTimer();
        this.wsMode = 'live_ws';
        // Sticky Mode Latch: protectiveOnlyLatch가 활성화된 동안에는 WS 복구(onReady)가 절대 일반 매수 가능 상태(live_ws)로 캡을 덮어쓰지 못한다.
        this.phase = this.protectiveOnlyLatch ? 'protective_only' : 'live_ws';
        this.wsReconnectAttempts = 0;
        this.nextWsReconnectAtMs = -Infinity;
        this.wsConnectStartedAtMs = -Infinity;
        this.wsDisconnectStartedAtMs = -Infinity;
        this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
        this.wsYieldedInCurrentDisconnect = false;
        this.lastRecordedWsYieldOutcome = null;
        this.yieldedToAutoReconcile = false;
        this.lastAutoReconcileUrgentPollMs = -Infinity;
        this.lastOpeningSweepUrgentPollMs = -Infinity;
        this.liveWsEstablishedAtMs = this.now();
        this.recordEvent(
          'info',
          'ws_mode',
          this.protectiveOnlyLatch
            ? '실시간 구독 연결 완료 (보호 전용 유지)'
            : '실시간 구독 및 REST 대조 완료',
          this.protectiveOnlyLatch
            ? 'WebSocket이 복구되었으나 조건부 보호 전용(protective_only) 래치를 유지하여 신규 매수는 계속 차단하고 손절만 감시합니다.'
            : '신선한 WS 시세 기반 자율 감시를 활성화했습니다.',
        );
      },
      onNotice: (reconcilePromise) => {
        if (!this.armed) return;
        const expectedGen = this.armGeneration;
        void this.queue
          .enqueue(1, async () => {
            if (!this.armed || expectedGen !== this.armGeneration) return;
            let refreshed = reconcilePromise
              ? await reconcilePromise.catch(() => undefined)
              : undefined;
            if (!this.armed || expectedGen !== this.armGeneration) return;
            if (!refreshed) {
              refreshed = await this.paper.refresh(true);
              if (!this.armed || expectedGen !== this.armGeneration) return;
            }
            this.syncPositionsFromConnection(refreshed.connection, seoulDay(this.now()), {
              brokerOrders: refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
              rangeMeta: refreshed.autopilotRangeMeta,
            });
          })
          .catch(() => {
            /* 대조 실패는 onReconcileFailed/수퍼바이저에서 방어 모드로 전환 */
          });
      },
      onDisconnected: (reason) => {
        if (!this.armed) return;
        this.enterDefenseOnly(reason);
      },
      onReconcileFailed: () => {
        if (!this.armed) return;
        const hadAutoReconcileYield = this.yieldedToAutoReconcile;
        this.yieldedToAutoReconcile = false;
        this.enterDefenseOnly('실시간 대조 미완료 · REST 방어 모드로 보호 감시 전환');
        if (
          hadAutoReconcileYield &&
          !this.closed &&
          this.armed &&
          this.phase !== 'halted' &&
          !(Number.isFinite(this.nextSupervisorRetryAtMs) && this.now() < this.nextSupervisorRetryAtMs)
        ) {
          const expectedGen = this.armGeneration;
          if (this.supervisorRunning) {
            this.pendingReconnect = true;
          } else {
            queueMicrotask(() => {
              if (
                this.closed ||
                !this.armed ||
                this.phase === 'halted' ||
                expectedGen !== this.armGeneration ||
                this.supervisorRunning
              ) {
                return;
              }
              void this.runSupervisorTick().catch((err) => {
                this.handleSupervisorError(err);
              });
            });
          }
        }
      },
    });
  }

  isArmed(): boolean {
    return this.armed || this.armInFlight !== null;
  }

  /** 현재 세션에 조건부 보호 전용(`protective_only`) Sticky Mode Latch가 잠겨 있는지 반환한다. */
  isProtectiveOnlyLatched(): boolean {
    return this.protectiveOnlyLatch;
  }

  /** `/api/state` 노출용 조건부 보호 전용 재개 설정·래치·직전 기동 평가 요약을 반환한다. */
  protectiveResumeStatus(): {
    protectiveResumeOnRestart: boolean;
    protectiveOnlyLatch: boolean;
    lastProtectiveResumeEvaluation: ProtectiveResumeEvaluation | null;
  } {
    let optIn = this.lastKnownConfig.policy.protectiveResumeOnRestart;
    try {
      const cfg = this.store.autopilotConfig();
      this.lastKnownConfig = { revision: cfg.revision, policy: cfg.policy };
      optIn = cfg.policy.protectiveResumeOnRestart;
    } catch {
      // SQLITE_BUSY 시 캐시값 사용
    }
    return {
      protectiveResumeOnRestart: optIn,
      protectiveOnlyLatch: this.armed && this.protectiveOnlyLatch,
      lastProtectiveResumeEvaluation: this.lastProtectiveResumeEvaluation
        ? structuredClone(this.lastProtectiveResumeEvaluation)
        : null,
    };
  }

  /**
   * 장중 시간대(`opening` / `intraday` / `closing` / 장외) 전환에 따른 `phase` 재계산에서도
   * `protectiveOnlyLatch === true`이면 절대 일반 매수 가능 상태로 덮어쓰지 않고 `'protective_only'`를 고정 반환한다.
   */
  recomputeSessionPhaseForTime(atMs = this.now()): PaperAutopilotPhase {
    if (this.dedicatedRun) {
      this.phase = 'restricted_disabled';
      return this.phase;
    }
    if (this.phase === 'halted' || !this.armed) {
      return this.phase;
    }
    if (this.protectiveOnlyLatch) {
      this.phase = 'protective_only';
      return this.phase;
    }
    const day = seoulDay(atMs);
    const dayCompact = day.replaceAll('-', '');
    if (afterCloseBuffer(dayCompact, atMs, this.effectiveNoticeFor(day))) {
      this.phase = 'post_close_done';
      return this.phase;
    }
    if (!this.isWithinRegularSession(day, atMs)) {
      const confirmedHours = resolveConfirmedKrxHours(day, this.effectiveNoticeFor(day));
      const openMs = confirmedHours ? Date.parse(`${day}T${confirmedHours.open}:00+09:00`) : Infinity;
      this.phase = atMs < openMs ? 'pre_open_ready' : 'defense_only_rest';
      return this.phase;
    }
    this.phase =
      this.wsMode === 'live_ws'
        ? 'live_ws'
        : this.wsMode === 'connecting' && this.phase === 'arming'
          ? 'arming'
          : 'defense_only_rest';
    return this.phase;
  }

  private emitLossLatchHaltedAlert(account: string, day: string, detail: string): void {
    this.notifier?.notifyP0({
      eventType: 'halted',
      entityKey: `autopilot-loss:${account}:${day}`,
      title: '자율 모의매매 일일 손실 한도 도달(래치 잠금)',
      detail,
      severity: 'critical',
    });
  }

  private accountKey(): string {
    return this.kis.configured() ? this.kis.accountFingerprint() : 'unconfigured';
  }

  /**
   * 기존 DB 행(`halted === true`이나 `haltedAt` 필드 미존재)에서 동일 계좌·동일 사유·동일 정지 회차의
   * 최신 `halted` 이벤트 시각을 안전하게 역탐색한다(`armed`/`disarmed` 경계를 넘지 않음).
   */
  private findFallbackHaltedSinceFromEvents(
    account: string,
    reason: Exclude<PaperAutopilotHaltReason, null>,
  ): string | null {
    if (account === 'unconfigured') return null;
    try {
      const events = this.store.autopilotEvents(account, MAX_AUTOPILOT_EVENTS);
      for (const ev of events) {
        if (ev.kind === 'armed' || ev.kind === 'disarmed') {
          break;
        }
        if (ev.kind !== 'halted') continue;
        const matchesReason =
          ev.title.includes(`(${reason})`) ||
          (reason === 'reconcile_failed' && ev.title.includes('초기 계좌·주문 대조 실패'));
        if (matchesReason && Number.isFinite(Date.parse(ev.at))) {
          return ev.at;
        }
      }
    } catch {
      // 잠금 또는 읽기 실패 시 null 반환
    }
    return null;
  }

  private readAlertingEnabledSafe(): boolean {
    try {
      return typeof this.notifier?.snapshot === 'function'
        ? this.notifier.snapshot().enabled === true
        : false;
    } catch {
      return false;
    }
  }

  private emitAutopilotHaltJournal(payload: Record<string, unknown>): void {
    try {
      const htsId = this.realtime.configuredHtsId();
      const approvalKey = this.realtime.configuredApprovalKey();
      const sanitized = redactSensitiveValue(
        payload,
        [htsId, approvalKey],
        process.env,
        (text) => this.sanitizeText(text),
      );
      console.error(JSON.stringify(sanitized));
    } catch {
      // 저널 출력 오류는 정지·감시 경로로 전파하지 않음
    }
  }

  private countUnresolvedUnknownOrdersSafe(includeSendingForUnknownHalt = false): number {
    try {
      const count = this.store
        .paperOrders()
        .filter(
          (o) =>
            o.status === 'unknown' ||
            (includeSendingForUnknownHalt && o.status === 'sending'),
        ).length;
      return includeSendingForUnknownHalt ? Math.max(1, count) : count;
    } catch {
      return includeSendingForUnknownHalt ? 1 : 0;
    }
  }

  /**
   * `autoReconcileStatus.summary`(`z.string().max(400)`) 스키마 상한을 절대 초과하지 않도록
   * 본문과 접미사를 마스킹·조합한 최종 문자열을 400자 이내로 클램프한다(`#531` M5).
   */
  private formatAutoReconcileSummary(base: string, suffix = ''): string {
    const MAX_SUMMARY_LEN = 400;
    const cleanBase = this.sanitizeText(base).trim();
    const cleanSuffix = suffix ? this.sanitizeText(suffix) : '';
    if (cleanBase.length + cleanSuffix.length <= MAX_SUMMARY_LEN) {
      return `${cleanBase}${cleanSuffix}`;
    }
    if (cleanSuffix.length >= MAX_SUMMARY_LEN) {
      return cleanSuffix.slice(0, MAX_SUMMARY_LEN);
    }
    const baseBudget = MAX_SUMMARY_LEN - cleanSuffix.length;
    const truncatedBase =
      baseBudget > 1
        ? `${cleanBase.slice(0, baseBudget - 1).trimEnd()}…`
        : cleanBase.slice(0, baseBudget);
    return `${truncatedBase}${cleanSuffix}`.slice(0, MAX_SUMMARY_LEN);
  }

  private cancelUnknownAutoReconcile(
    reason: 'closed' | 'arm_requested' | 'disarmed' | 'account_changed' | 'reason_changed',
  ): void {
    if (this.unknownAutoReconcileTimer !== undefined) {
      clearTimeout(this.unknownAutoReconcileTimer);
      this.unknownAutoReconcileTimer = undefined;
    }
    if (this.unknownAutoReconcileAbortController !== null) {
      try {
        this.unknownAutoReconcileAbortController.abort(
          new Error(`unknown_auto_reconcile_cancelled:${reason}`),
        );
      } catch {
        // ignore abort error
      }
      this.unknownAutoReconcileAbortController = null;
    }
    this.unknownAutoReconcileInFlight = false;
    if (
      this.autoReconcileStatus &&
      (this.autoReconcileStatus.state === 'scheduled' ||
        this.autoReconcileStatus.state === 'running' ||
        this.autoReconcileStatus.state === 'retrying')
    ) {
      const prevSummary = this.autoReconcileStatus.summary;
      const nextSummary = prevSummary.endsWith(' (취소됨)')
        ? this.formatAutoReconcileSummary(prevSummary)
        : this.formatAutoReconcileSummary(prevSummary, ' (취소됨)');
      this.autoReconcileStatus = {
        ...this.autoReconcileStatus,
        state: 'cancelled',
        nextScheduledAt: null,
        summary: nextSummary,
      };
    }
  }

  private clearActiveHaltState(
    cancelReason: 'arm_requested' | 'disarmed' | 'account_changed' = 'disarmed',
  ): void {
    this.cancelUnknownAutoReconcile(cancelReason);
    this.haltedSince = null;
    this.haltedAccount = null;
    this.activeHaltEpisode = null;
    this.autoReconcileStatus = null;
  }

  private isAutoReconcileEpisodeValid(expectedSeq: number, expectedAccount: string): boolean {
    if (this.closed || this.dedicatedRun) return false;
    if (this.armed || this.armInFlight !== null || this.phase !== 'halted') return false;
    if (this.haltReason !== 'unknown_order') return false;
    if (!this.activeHaltEpisode || this.activeHaltEpisode.sequenceId !== expectedSeq) return false;
    if (this.accountKey() !== expectedAccount) return false;
    return true;
  }

  private scheduleUnknownAutoReconcile(params: {
    episodeSeq: number;
    episodeAccount: string;
    haltStartedMs: number;
    attempt: 1 | 2;
    delayMs: number;
  }): void {
    if (this.closed || this.dedicatedRun || !this.kis.configured()) return;
    if (!this.isAutoReconcileEpisodeValid(params.episodeSeq, params.episodeAccount)) return;
    if (this.unknownAutoReconcileTimer !== undefined) {
      clearTimeout(this.unknownAutoReconcileTimer);
      this.unknownAutoReconcileTimer = undefined;
    }
    const safeDelayMs = Math.max(0, Math.trunc(params.delayMs));
    const scheduledIso = new Date(this.now() + safeDelayMs).toISOString();
    if (params.attempt === 1) {
      this.autoReconcileStatus = {
        state: 'scheduled',
        attemptsCompleted: 0,
        maxAttempts: 2,
        nextScheduledAt: scheduledIso,
        lastObservedAt: null,
        allUniqueTerminal: false,
        summary: '1차 자동 읽기 전용 대조 예약됨 (+5초)',
      };
    } else if (this.autoReconcileStatus) {
      this.autoReconcileStatus = {
        ...this.autoReconcileStatus,
        state: 'retrying',
        nextScheduledAt: scheduledIso,
      };
    }

    const timer = setTimeout(() => {
      if (this.unknownAutoReconcileTimer === timer) {
        this.unknownAutoReconcileTimer = undefined;
      }
      void this.executeUnknownAutoReconcileAttempt(params);
    }, safeDelayMs);
    timer.unref?.();
    this.unknownAutoReconcileTimer = timer;
  }

  private async executeUnknownAutoReconcileAttempt(params: {
    episodeSeq: number;
    episodeAccount: string;
    haltStartedMs: number;
    attempt: 1 | 2;
  }): Promise<void> {
    if (
      this.closed ||
      this.unknownAutoReconcileInFlight ||
      !this.isAutoReconcileEpisodeValid(params.episodeSeq, params.episodeAccount)
    ) {
      return;
    }
    this.unknownAutoReconcileInFlight = true;
    const controller = new AbortController();
    this.unknownAutoReconcileAbortController = controller;
    this.autoReconcileStatus = {
      state: 'running',
      attemptsCompleted: params.attempt === 1 ? 0 : 1,
      maxAttempts: 2,
      nextScheduledAt: null,
      lastObservedAt: this.autoReconcileStatus?.lastObservedAt ?? null,
      allUniqueTerminal: false,
      summary: `${params.attempt}차 자동 읽기 전용 대조 실행 중`,
    };

    try {
      const res = await this.paper.observeUnknownOrdersReadOnly({
        attempt: params.attempt,
        signal: controller.signal,
        expectedAccountFingerprint: params.episodeAccount,
        now: this.now,
        isStillValid: () =>
          this.isAutoReconcileEpisodeValid(params.episodeSeq, params.episodeAccount),
      });

      if (
        res.aborted ||
        !this.isAutoReconcileEpisodeValid(params.episodeSeq, params.episodeAccount)
      ) {
        return;
      }

      const doneIso = new Date(this.now()).toISOString();
      if (res.querySucceeded && res.allUniqueTerminal) {
        this.autoReconcileStatus = {
          state: 'completed',
          attemptsCompleted: params.attempt,
          maxAttempts: 2,
          nextScheduledAt: null,
          lastObservedAt: doneIso,
          allUniqueTerminal: true,
          summary: this.formatAutoReconcileSummary(res.summary),
        };
        return;
      }

      if (params.attempt === 1) {
        const targetSecondMs =
          params.haltStartedMs + UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS[1];
        const delay2Ms = Math.max(0, targetSecondMs - this.now());
        const nextIso = new Date(this.now() + delay2Ms).toISOString();
        this.autoReconcileStatus = {
          state: 'retrying',
          attemptsCompleted: 1,
          maxAttempts: 2,
          nextScheduledAt: nextIso,
          lastObservedAt: doneIso,
          allUniqueTerminal: false,
          summary: this.formatAutoReconcileSummary(res.summary, ' · 2차 자동 대조 예약됨 (+25초)'),
        };
        this.scheduleUnknownAutoReconcile({
          episodeSeq: params.episodeSeq,
          episodeAccount: params.episodeAccount,
          haltStartedMs: params.haltStartedMs,
          attempt: 2,
          delayMs: delay2Ms,
        });
      } else {
        this.autoReconcileStatus = {
          state: 'incomplete',
          attemptsCompleted: 2,
          maxAttempts: 2,
          nextScheduledAt: null,
          lastObservedAt: doneIso,
          allUniqueTerminal: false,
          summary: this.formatAutoReconcileSummary(res.summary),
        };
      }
    } catch {
      if (!this.isAutoReconcileEpisodeValid(params.episodeSeq, params.episodeAccount)) {
        return;
      }
      const errIso = new Date(this.now()).toISOString();
      if (params.attempt === 1) {
        const targetSecondMs =
          params.haltStartedMs + UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS[1];
        const delay2Ms = Math.max(0, targetSecondMs - this.now());
        this.autoReconcileStatus = {
          state: 'retrying',
          attemptsCompleted: 1,
          maxAttempts: 2,
          nextScheduledAt: new Date(this.now() + delay2Ms).toISOString(),
          lastObservedAt: errIso,
          allUniqueTerminal: false,
          summary: '1차 자동 읽기 전용 대조 미완료 · 2차 자동 대조 예약됨 (+25초)',
        };
        this.scheduleUnknownAutoReconcile({
          episodeSeq: params.episodeSeq,
          episodeAccount: params.episodeAccount,
          haltStartedMs: params.haltStartedMs,
          attempt: 2,
          delayMs: delay2Ms,
        });
      } else {
        this.autoReconcileStatus = {
          state: 'incomplete',
          attemptsCompleted: 2,
          maxAttempts: 2,
          nextScheduledAt: null,
          lastObservedAt: errIso,
          allUniqueTerminal: false,
          summary: '2차 자동 읽기 전용 대조 미완료 · 수동 조회 필요',
        };
      }
    } finally {
      this.unknownAutoReconcileInFlight = false;
      if (this.unknownAutoReconcileAbortController === controller) {
        this.unknownAutoReconcileAbortController = null;
      }
    }
  }

  private sanitizeText(raw: string, extraSecrets: readonly (string | undefined | null)[] = []): string {
    const htsId = this.realtime.configuredHtsId();
    const approvalKey = this.realtime.configuredApprovalKey();
    return this.kis.redactSensitive(raw, [htsId, approvalKey, ...extraSecrets]);
  }

  private recordEvent(
    level: PaperAutopilotEvent['level'],
    kind: PaperAutopilotEventKind,
    title: string,
    detail: string,
    code?: string,
  ) {
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const event: PaperAutopilotEvent = {
      id: randomUUID(),
      at: new Date(nowMs).toISOString(),
      day,
      level,
      kind,
      ...(code && /^\d{6}$/.test(code) ? { code } : {}),
      title: this.sanitizeText(title).slice(0, 160),
      detail: this.sanitizeText(detail).slice(0, 600),
    };
    const account = this.accountKey();
    try {
      this.store.appendAutopilotEvent(account, event);
    } catch (err) {
      if (isSqliteBusyError(err)) {
        if (this.pendingEvents.length >= 32) {
          this.pendingEvents.shift();
        }
        this.pendingEvents.push({ account, event });
        this.schedulePendingPersistenceFlush();
      }
      // 이벤트 기록 실패로 보호·정지 동작이 중단되지 않도록 격리
    }
  }

  private hasPendingPersistence(): boolean {
    return (
      this.pendingBaselinePersist.size > 0 ||
      this.pendingPostOpenRecheck.size > 0 ||
      this.pendingArmedStatePersist !== null ||
      this.pendingEvents.length > 0
    );
  }

  private stopPendingPersistenceTimer(): void {
    if (this.pendingPersistenceTimer !== undefined) {
      clearTimeout(this.pendingPersistenceTimer);
      this.pendingPersistenceTimer = undefined;
    }
  }

  private schedulePendingPersistenceFlush(): void {
    if (this.closed || !this.hasPendingPersistence()) {
      this.stopPendingPersistenceTimer();
      return;
    }
    if (this.pendingPersistenceTimer !== undefined) {
      return;
    }
    const timer = setTimeout(() => {
      this.pendingPersistenceTimer = undefined;
      if (this.closed) {
        return;
      }
      this.tryFlushPendingPersistence();
    }, 60);
    timer.unref?.();
    this.pendingPersistenceTimer = timer;
  }

  /**
   * 직전 정지·감시 경로에서 `SQLITE_BUSY` 잠금 경합으로 보류된 DB 영속화 작업이 남아 있으면
   * 잠금이 해제된 재시도 타이머·다음 틱·조회 또는 `close()` 종료 시점에 순서대로 완료한다.
   * 여전히 잠금 중이면 예외 없이 보류 상태를 유지한다.
   */
  private tryFlushPendingPersistence(options?: { stopOnBusy?: boolean }): void {
    if (!this.hasPendingPersistence()) {
      this.stopPendingPersistenceTimer();
      return;
    }
    const stopOnBusy = options?.stopOnBusy ?? true;
    let hitBusy = false;
    try {
      this.store.withBusyTimeoutCap(50, () => {
        for (const [key, recheck] of [...this.pendingPostOpenRecheck.entries()]) {
          try {
            const existing = this.store.autopilotBaselineState(recheck.account, recheck.day);
            if (existing?.unverified === true) {
              this.inMemoryUnverifiedKeys.add(key);
              this.pendingPostOpenRecheck.delete(key);
              continue;
            }
            if (
              !this.inMemoryUnverifiedKeys.has(key) &&
              this.resolveVerifiedOpeningBaseline(recheck.account, recheck.day) !== null
            ) {
              this.pendingPostOpenRecheck.delete(key);
              continue;
            }
            const reason =
              recheck.reasonOverride ??
              'baselineUnverified: 개장 전 관측 잔고·장전 보고서·직전 거래일 완전 마감 등 검증된 개장 기준자산이 부재하여 단일 Fail-Closed 불변식에 따라 신규 매수를 보류하고 보호매도만 수행합니다.';
            const updatedAt = new Date(recheck.atMs).toISOString();
            this.inMemoryUnverifiedKeys.add(key);
            this.pendingBaselinePersist.set(key, {
              account: recheck.account,
              day: recheck.day,
              reason,
              updatedAt,
            });
            this.pendingPostOpenRecheck.delete(key);
          } catch (err) {
            if (isSqliteBusyError(err)) {
              hitBusy = true;
              if (stopOnBusy) return;
            }
          }
        }

        for (const [key, item] of [...this.pendingBaselinePersist.entries()]) {
          try {
            this.store.saveAutopilotBaselineState(item.account, item.day, {
              unverified: true,
              preOpenVerified: false,
              reason: item.reason,
              updatedAt: item.updatedAt,
            });
            this.pendingBaselinePersist.delete(key);
          } catch (err) {
            if (isSqliteBusyError(err)) {
              hitBusy = true;
              if (stopOnBusy) return;
            }
          }
        }

        if (this.pendingArmedStatePersist !== null) {
          try {
            const target = this.pendingArmedStatePersist;
            if (target.halted) {
              const persistedAt = this.store.setAutopilotHaltedState(
                true,
                target.haltReason ?? null,
                {
                  haltedAt: target.haltedAt ?? null,
                  haltedAccount: target.haltedAccount ?? null,
                },
              );
              if (
                persistedAt !== null &&
                this.phase === 'halted' &&
                (!target.haltedAccount || this.accountKey() === target.haltedAccount)
              ) {
                this.haltedSince = persistedAt;
              }
            } else {
              this.store.setAutopilotArmedState(target.armed, target.armedAt, {
                ...(target.clearHalt ? { clearHalt: true } : {}),
                ...(target.clearPriorRestartContext ? { clearPriorRestartContext: true } : {}),
              });
            }
            this.pendingArmedStatePersist = null;
          } catch (err) {
            if (isSqliteBusyError(err)) {
              hitBusy = true;
              if (stopOnBusy) return;
            }
          }
        }

        while (this.pendingEvents.length > 0) {
          const head = this.pendingEvents[0];
          try {
            this.store.appendAutopilotEvent(head.account, head.event);
            this.pendingEvents.shift();
          } catch (err) {
            if (isSqliteBusyError(err)) {
              hitBusy = true;
            }
            break;
          }
        }
      });
    } catch (err) {
      if (isSqliteBusyError(err)) {
        hitBusy = true;
      }
    } finally {
      if (!this.hasPendingPersistence() || this.closed) {
        this.stopPendingPersistenceTimer();
      } else if (hitBusy) {
        this.schedulePendingPersistenceFlush();
      }
    }
  }

  private pruneCooldownMap(map: Map<string, number>, currentDay: string, nowMs: number): void {
    const dayPrefix = `${currentDay}:`;
    for (const [key, expiresAt] of map) {
      if (expiresAt <= nowMs || !key.startsWith(dayPrefix)) {
        map.delete(key);
      }
    }
  }

  private recordThrottledOrderBlocked(params: {
    level: 'warning' | 'error';
    day: string;
    code?: string;
    intent: PaperAutopilotOrderIntent;
    reasonKey: string;
    title: string;
    detail: string;
    cooldownMs?: number;
  }) {
    const nowMs = this.now();
    // #453 N-1: 장기 구동 메모리 위생을 위해 거래일 전환 또는 256건 도달 시 만료·과거 거래일 쿨다운 엔트리를 정리한다.
    if (this.lastBlockedAlertPruneDay !== params.day || this.blockedAlertCooldownUntil.size >= 256) {
      this.pruneCooldownMap(this.blockedAlertCooldownUntil, params.day, nowMs);
      this.pruneCooldownMap(this.settlementReallocHoldWarnUntil, params.day, nowMs);
      this.lastBlockedAlertPruneDay = params.day;
    }
    const codeKey = params.code && /^\d{6}$/.test(params.code) ? params.code : 'ACCOUNT';
    const throttleKey = `${params.day}:${codeKey}:${params.intent}:${params.reasonKey}`;
    const until = this.blockedAlertCooldownUntil.get(throttleKey) ?? -Infinity;
    if (nowMs < until) return;
    this.blockedAlertCooldownUntil.set(throttleKey, nowMs + (params.cooldownMs ?? 60_000));
    this.recordEvent(params.level, 'order_blocked', params.title, params.detail, params.code);
  }

  /**
   * 체결 정산 재배분이 `skipped_stale_balance` 또는 `fail_closed`로 보류될 때
   * 무음 보류가 되지 않도록 동일 트리거 집합 기준 60초 쓰로틀링된 warning 운영 이벤트를 기록한다(`#455 Nit-2`).
   */
  private recordThrottledSettlementHoldWarning(params: {
    day: string;
    status: 'skipped_stale_balance' | 'fail_closed';
    reason: string;
    triggerRequestIds: readonly string[];
    cooldownMs?: number;
  }): void {
    const nowMs = this.now();
    if (this.settlementReallocHoldWarnUntil.size >= 128) {
      this.pruneCooldownMap(this.settlementReallocHoldWarnUntil, params.day, nowMs);
    }
    const triggerDigest = createHash('sha256')
      .update([...params.triggerRequestIds].sort().join(','))
      .digest('hex')
      .slice(0, 12);
    const key = `${params.day}:${params.status}:${triggerDigest}`;
    const until = this.settlementReallocHoldWarnUntil.get(key) ?? -Infinity;
    if (nowMs < until) return;
    this.settlementReallocHoldWarnUntil.set(key, nowMs + (params.cooldownMs ?? 60_000));
    const title =
      params.status === 'skipped_stale_balance'
        ? '체결 정산 잔여 예산 재배분 보류 (잔고 반영 대기)'
        : '체결 정산 잔여 예산 재배분 보류 (안전 잠금)';
    this.recordEvent(
      'warning',
      'signal_book',
      title,
      `${params.reason} (대상 주문 ${params.triggerRequestIds.length}건)`,
    );
  }

  private effectiveNoticeFor(dayIso: string, explicit?: ExchangeNotice): ExchangeNotice | undefined {
    return resolveEffectiveExchangeNotice(dayIso, {
      explicit,
      policyNotice: this.paper.timingPolicy?.exchangeNotice,
      envNotice: this.notice,
    });
  }

  private openCutoffMs(dayIso: string): number {
    const nineAmMs = Date.parse(`${dayIso}T09:00:00+09:00`);
    const hours = resolveConfirmedKrxHours(dayIso, this.effectiveNoticeFor(dayIso));
    if (!hours) return nineAmMs;
    const sessionOpenMs = Date.parse(`${dayIso}T${hours.open}:00+09:00`);
    return Number.isFinite(nineAmMs) && Number.isFinite(sessionOpenMs)
      ? Math.min(nineAmMs, sessionOpenMs)
      : nineAmMs;
  }

  private isPostOpenCutoff(dayIso: string, atMs: number): boolean {
    if (!isKrxTradingDay(dayIso)) return false;
    const cutoffMs = this.openCutoffMs(dayIso);
    return Number.isFinite(cutoffMs) && atMs >= cutoffMs;
  }

  private persistUnverifiedBaselineState(
    account: string,
    dayIso: string,
    atMs: number,
    reasonOverride?: string | null,
    useShortBusyTimeout = false,
  ): void {
    if (account === 'unconfigured') return;
    const key = `${account}:${dayIso}`;
    if (this.dayPreOpenVerifiedFor === dayIso) {
      this.dayPreOpenVerifiedFor = null;
    }
    const priorPending = this.pendingBaselinePersist.get(key);
    const reason =
      reasonOverride ??
      priorPending?.reason ??
      'baselineUnverified: 개장 전 관측 잔고·장전 보고서·직전 거래일 완전 마감 등 검증된 개장 기준자산이 부재하여 단일 Fail-Closed 불변식에 따라 신규 매수를 보류하고 보호매도만 수행합니다.';
    const updatedAt = new Date(atMs).toISOString();
    this.inMemoryUnverifiedKeys.add(key);
    this.pendingBaselinePersist.set(key, {
      account,
      day: dayIso,
      reason,
      updatedAt,
    });
    const writeFn = () => {
      this.store.saveAutopilotBaselineState(account, dayIso, {
        unverified: true,
        preOpenVerified: false,
        reason,
        updatedAt,
      });
    };
    try {
      if (useShortBusyTimeout) {
        this.store.withBusyTimeoutCap(50, writeFn);
      } else {
        writeFn();
      }
      this.pendingBaselinePersist.delete(key);
    } catch (err) {
      if (!isSqliteBusyError(err)) {
        throw err;
      }
      // SQLITE_BUSY 시 메모리(inMemoryUnverifiedKeys + pendingBaselinePersist)에 Sticky 유지, 잠금 해제 후 재시도 타이머·호출·종료에서 영속화 완료
      this.schedulePendingPersistenceFlush();
    }
  }

  private isBaselineUnverifiedForDay(
    account: string,
    dayIso: string,
    atMs = this.now(),
  ): boolean {
    this.tryFlushPendingPersistence();
    const key = `${account}:${dayIso}`;
    if (this.inMemoryUnverifiedKeys.has(key) || this.pendingPostOpenRecheck.has(key)) {
      return true;
    }
    try {
      if (this.store.isAutopilotBaselineUnverified(account, dayIso)) {
        if (this.isPostOpenCutoff(dayIso, atMs)) {
          this.inMemoryUnverifiedKeys.add(key);
        }
        return true;
      }
      return false;
    } catch (err) {
      if (isSqliteBusyError(err)) {
        return true;
      }
      throw err;
    }
  }

  /**
   * 무장 상태에서 개장 경계(`>= 09:00 KST`)에 진입·체류 중일 때 검증된 개장 기준자산이 부재하면
   * `autopilot_baseline_state` 행을 절대 `null` 또는 `(0, 0)`으로 방치하지 않고 즉시 `unverified = 1`(sticky)로 영속화한다.
   * `SQLITE_BUSY` 발생 시 메모리상 미검증 상태를 즉시 강제하고 잠금 해제 후 영속화를 완료한다.
   */
  private ensurePostOpenBaselineStatePersisted(
    account: string,
    dayIso: string,
    atMs: number,
    reasonOverride?: string | null,
    options?: { shortBusyTimeout?: boolean },
  ): boolean {
    if (account === 'unconfigured' || !this.isPostOpenCutoff(dayIso, atMs)) {
      return false;
    }
    const key = `${account}:${dayIso}`;
    const shortTimeout = options?.shortBusyTimeout === true;
    try {
      const existing = this.store.autopilotBaselineState(account, dayIso);
      if (existing?.unverified === true) {
        this.inMemoryUnverifiedKeys.add(key);
        this.pendingBaselinePersist.delete(key);
        this.pendingPostOpenRecheck.delete(key);
        if (this.dayPreOpenVerifiedFor === dayIso) {
          this.dayPreOpenVerifiedFor = null;
        }
        return true;
      }
      if (
        !this.inMemoryUnverifiedKeys.has(key) &&
        this.resolveVerifiedOpeningBaseline(account, dayIso) !== null
      ) {
        this.pendingPostOpenRecheck.delete(key);
        return false;
      }
    } catch (err) {
      if (!isSqliteBusyError(err)) {
        throw err;
      }
      if (this.inMemoryUnverifiedKeys.has(key)) {
        if (this.hasPendingPersistence()) {
          this.schedulePendingPersistenceFlush();
        }
        return true;
      }
      this.pendingPostOpenRecheck.set(key, {
        account,
        day: dayIso,
        atMs,
        reasonOverride,
      });
      this.schedulePendingPersistenceFlush();
      return this.dayPreOpenVerifiedFor !== dayIso;
    }
    this.pendingPostOpenRecheck.delete(key);
    this.persistUnverifiedBaselineState(account, dayIso, atMs, reasonOverride, shortTimeout);
    return true;
  }

  isWithinRegularSession(dayIso: string, atMs: number): boolean {
    const hours = resolveConfirmedKrxHours(dayIso, this.effectiveNoticeFor(dayIso));
    if (!hours) return false;
    const startMs = Date.parse(`${dayIso}T${hours.open}:00+09:00`);
    const endMs = Date.parse(`${dayIso}T${hours.close}:00+09:00`);
    return Number.isFinite(startMs) && Number.isFinite(endMs) && atMs >= startMs && atMs < endMs;
  }

  private checkRuntimeSafetyGuards(dayIso: string): void {
    if (this.dedicatedRun) {
      this.armed = false;
      this.phase = 'restricted_disabled';
      return;
    }
    let riskHalted = false;
    try {
      riskHalted = this.store.read().risk.halted;
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
    }
    if (riskHalted) {
      if (this.armed || this.haltReason !== 'risk_halted') {
        this.haltInternal('risk_halted', '전역 긴급정지(risk.halted)가 활성화되어 자율 모의매매를 즉시 정지했습니다.');
      }
      return;
    }
    const cal = checkCalendarFreshness(dayIso);
    if (!cal.fresh && this.armed) {
      this.haltInternal(
        'calendar_stale',
        cal.warning ?? 'KRX 거래일 달력 스냅샷 미검증 연도에 진입하여 자율 운용을 즉시 정지했습니다.',
      );
      return;
    }
    let hasUnknownOrder = false;
    if (this.armed) {
      try {
        hasUnknownOrder = this.store.paperOrders().some((o) => o.status === 'unknown');
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
      }
    }
    if (hasUnknownOrder) {
      this.haltInternal('unknown_order', '응답 불명(unknown) 주문이 감지되어 수동 복구 전까지 자율 운용을 정지했습니다.');
    }
  }

  private haltInternal(reason: Exclude<PaperAutopilotHaltReason, null>, detail: string): void {
    const haltNowMs = this.now();
    const haltDay = seoulDay(haltNowMs);
    const wasArmedInMemory = this.armed || this.armInFlight !== null || this.phase === 'arming';
    const priorActiveDay = this.activeDay;
    const prevReason = this.haltReason;

    // 1) 어떠한 DB 읽기·쓰기보다 먼저 최우선으로 세대 증가 · 메모리 정지 전환 · 타이머/큐 정리 · 실시간 소켓 소유권 해제
    ++this.controlGeneration;
    ++this.armGeneration;
    ++this.wsEstablishSeq;
    this.armInFlight = null;
    this.armed = false;
    this.armedAt = null;
    this.activeDay = null;
    this.dayPreOpenVerifiedFor = null;
    this.protectiveOnlyLatch = false;
    this.phase = 'halted';
    this.wsMode = 'idle';
    this.wsReconnectAttempts = 0;
    this.nextWsReconnectAtMs = -Infinity;
    this.wsConnectStartedAtMs = -Infinity;
    this.wsDisconnectStartedAtMs = -Infinity;
    this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
    this.wsYieldedInCurrentDisconnect = false;
    this.lastRecordedWsYieldOutcome = null;
    this.yieldedToAutoReconcile = false;
    this.lastAutoReconcileUrgentPollMs = -Infinity;
    this.lastOpeningSweepUrgentPollMs = -Infinity;
    this.pendingWsResubscribe = null;
    this.haltReason = reason;
    this.stopSupervisorTimer();
    if (reason === 'risk_halted') {
      this.queue.clearPendingLowerThan(1);
    }
    try {
      this.realtime.stopAutopilot();
    } catch {
      // 실시간 소켓 해제 후 부수 이벤트 오류는 정지 흐름을 방해하지 않도록 격리
    }

    // 2) 선행 정리 완료 후 DB 영속화를 개별 try/catch로 수행
    if (wasArmedInMemory) {
      try {
        const account = this.accountKey();
        if (priorActiveDay && priorActiveDay !== haltDay) {
          this.ensurePostOpenBaselineStatePersisted(account, priorActiveDay, haltNowMs, undefined, {
            shortBusyTimeout: true,
          });
        }
        this.ensurePostOpenBaselineStatePersisted(account, haltDay, haltNowMs, undefined, {
          shortBusyTimeout: true,
        });
      } catch {
        // 긴급 정지 중 개장 경계 영속화 실패는 보류 큐로 유지하고 정지를 중단하지 않음
      }
    }

    const account = this.accountKey();
    const haltNowIso = new Date(haltNowMs).toISOString();
    let shouldScheduleUnknownAutoReconcile = false;
    let episodeSeqForSchedule = 0;

    if (this.activeHaltEpisode !== null && this.activeHaltEpisode.account !== account) {
      this.cancelUnknownAutoReconcile('account_changed');
      this.activeHaltEpisode = null;
      this.haltedSince = null;
      this.haltedAccount = null;
      this.autoReconcileStatus = null;
    }

    if (this.activeHaltEpisode !== null && this.activeHaltEpisode.account === account) {
      const preservedHaltedSince = this.haltedSince ?? this.activeHaltEpisode.haltedSince;
      this.haltedSince = preservedHaltedSince;
      this.haltedAccount = account;
      if (this.activeHaltEpisode.reason !== reason) {
        if (this.activeHaltEpisode.reason === 'unknown_order') {
          this.cancelUnknownAutoReconcile('reason_changed');
        }
        this.activeHaltEpisode.reason = reason;
        if (reason === 'unknown_order' && !this.activeHaltEpisode.unknownAutoReconcileConsumed) {
          this.activeHaltEpisode.sequenceId = ++this.haltSequenceId;
          this.activeHaltEpisode.unknownAutoReconcileConsumed = true;
          shouldScheduleUnknownAutoReconcile = true;
          episodeSeqForSchedule = this.activeHaltEpisode.sequenceId;
        }
      }
    } else {
      const seq = ++this.haltSequenceId;
      const consumeUnknown = reason === 'unknown_order';
      this.haltedSince = haltNowIso;
      this.haltedAccount = account;
      this.activeHaltEpisode = {
        sequenceId: seq,
        account,
        reason,
        haltedSince: haltNowIso,
        unknownAutoReconcileConsumed: consumeUnknown,
      };
      if (consumeUnknown) {
        shouldScheduleUnknownAutoReconcile = true;
        episodeSeqForSchedule = seq;
      } else {
        this.autoReconcileStatus = null;
      }
    }

    let persistedArmed = false;
    if (!wasArmedInMemory) {
      try {
        persistedArmed = this.store.autopilotConfig().armed;
      } catch {
        persistedArmed = false;
      }
    }
    const wasArmed = wasArmedInMemory || persistedArmed;

    this.pendingArmedStatePersist = {
      armed: false,
      armedAt: null,
      halted: true,
      haltReason: reason,
      haltedAt: this.haltedSince,
      haltedAccount: account,
    };
    try {
      this.store.withBusyTimeoutCap(50, () => {
        const persistedAt = this.store.setAutopilotHaltedState(true, reason, {
          haltedAt: this.haltedSince,
          haltedAccount: account,
        });
        if (persistedAt !== null) {
          this.haltedSince = persistedAt;
          if (this.activeHaltEpisode && this.activeHaltEpisode.account === account) {
            this.activeHaltEpisode.haltedSince = persistedAt;
          }
        }
      });
      this.pendingArmedStatePersist = null;
    } catch {
      // ignore storage error during emergency halt; pendingArmedStatePersist retains halted state & haltedAt
      this.schedulePendingPersistenceFlush();
    }

    const title = `자율 운용 강제 정지 (${reason})`;
    let hasRecentSameHaltEvent = false;
    try {
      if (account !== 'unconfigured') {
        hasRecentSameHaltEvent = this.store
          .autopilotEvents(account, 5)
          .some((e) => e.kind === 'halted' && e.title === title);
      }
    } catch {
      hasRecentSameHaltEvent = false;
    }
    if (wasArmed || prevReason !== reason || !hasRecentSameHaltEvent) {
      try {
        this.store.withBusyTimeoutCap(50, () => {
          this.recordEvent('error', 'halted', title, detail);
        });
      } catch {
        // ignore event persistence error during emergency halt
      }
      const unresolvedUnknownCount = this.countUnresolvedUnknownOrdersSafe(
        reason === 'unknown_order',
      );
      this.emitAutopilotHaltJournal({
        event: 'autopilot_halted',
        timestamp: haltNowIso,
        haltReason: reason,
        haltedSince: this.haltedSince ?? haltNowIso,
        unresolvedUnknownCount,
        alertingEnabled: this.readAlertingEnabledSafe(),
      });
      this.notifier?.notifyP0({
        eventType: 'halted',
        entityKey: `${account}:${reason}`,
        title,
        detail,
        severity: 'critical',
      });
    }
    if (shouldScheduleUnknownAutoReconcile && !this.dedicatedRun && !this.closed && this.kis.configured()) {
      this.scheduleUnknownAutoReconcile({
        episodeSeq: episodeSeqForSchedule,
        episodeAccount: account,
        haltStartedMs: haltNowMs,
        attempt: 1,
        delayMs: UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS[0],
      });
    }
    if (this.hasPendingPersistence()) {
      this.schedulePendingPersistenceFlush();
    }
    if (!this.dedicatedRun && this.kis.configured()) {
      try {
        this.releaseOwnedAccountLease();
      } catch {
        // 정지 정리 중 lease 해제 오류 무시
      }
    }
  }

  onRiskHalt(): void {
    this.haltInternal('risk_halted', '전역 긴급정지 요청으로 자율 운용과 실시간 세션을 즉시 해제했습니다.');
  }

  /**
   * 주문 준비·전송 또는 수퍼바이저 점검 중 디스크 계좌 Lease 소유권 상실(만료 또는 타 인스턴스 교체)이 감지되었을 때,
   * 타 소유자의 디스크 Lease 행·마커는 단 1바이트도 건드리지 않고 본 인스턴스의 메모리·세션 무장 상태만 즉시 안전 해제한다(`R10 Blocker 2`).
   */
  handleAccountLeaseLost(detail?: string): void {
    const hadLocalActiveState =
      this.armed ||
      this.armInFlight !== null ||
      this.phase === 'arming' ||
      this.activeLeaseHandleId !== null ||
      this.pendingArmLeaseHandles.size > 0;
    if (!hadLocalActiveState) {
      return;
    }

    ++this.controlGeneration;
    ++this.armGeneration;
    ++this.wsEstablishSeq;
    this.armInFlight = null;
    this.armed = false;
    this.armedAt = null;
    this.activeDay = null;
    this.dayPreOpenVerifiedFor = null;
    this.protectiveOnlyLatch = false;
    this.wsMode = 'idle';
    this.wsReconnectAttempts = 0;
    this.nextWsReconnectAtMs = -Infinity;
    this.wsConnectStartedAtMs = -Infinity;
    this.wsDisconnectStartedAtMs = -Infinity;
    this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
    this.wsYieldedInCurrentDisconnect = false;
    this.lastRecordedWsYieldOutcome = null;
    this.yieldedToAutoReconcile = false;
    this.lastAutoReconcileUrgentPollMs = -Infinity;
    this.lastOpeningSweepUrgentPollMs = -Infinity;
    this.liveWsEstablishedAtMs = -Infinity;
    this.pendingWsResubscribe = null;
    this.activePostCloseSyncWatchers.clear();
    this.activePreOpenRebuildWatchers.clear();
    if (!this.dedicatedRun && this.phase !== 'halted') {
      this.phase = 'disarmed';
      this.haltReason = null;
    }
    this.stopSupervisorTimer();
    this.queue.clearPendingLowerThan(1);
    try {
      this.realtime.stopAutopilot();
    } catch {
      // 소켓 해제 부수 오류 격리
    }
    this.clearActiveLeaseOwnerToken();
    if (!this.dedicatedRun && this.kis.configured()) {
      try {
        this.accountLease.dropLocalOwnershipWithoutDiskTouch(this.kis.accountFingerprint());
      } catch {
        // 로컬 메모리 점유 정리 중 예외 격리
      }
    }

    try {
      this.store.withBusyTimeoutCap(50, () => {
        const currentCfg = this.store.autopilotConfig();
        if (
          currentCfg.armed &&
          (currentCfg.sessionId === null ||
            currentCfg.sessionId === undefined ||
            currentCfg.sessionId === this.sessionId)
        ) {
          this.store.setAutopilotArmedState(false, null);
        }
      });
    } catch {
      // 동일 DB 잠금 시에도 본 인스턴스의 메모리 무장 해제(snapshot.armed === false)는 이미 확정됨
    }

    const safeDetail =
      detail && detail.trim().length > 0
        ? detail
        : '계좌 배타 Lease 소유권이 만료되었거나 다른 인스턴스로 교체되어 자율 운용을 즉시 해제했습니다.';
    const title = '계좌 Lease 소유권 상실 감지 · 자율 운용 즉시 해제 (lease_lost)';
    try {
      this.store.withBusyTimeoutCap(50, () => {
        this.recordEvent('error', 'disarmed', title, safeDetail);
      });
    } catch {
      // 이벤트 기록 오류 격리
    }
    this.notifier?.notifyP0({
      eventType: 'halted',
      entityKey: `${this.accountKey()}:lease_lost`,
      title,
      detail: safeDetail,
      severity: 'critical',
    });
  }

  private sampleRawRandom(): number {
    try {
      return this.random();
    } catch {
      return Number.NaN;
    }
  }

  private resolvePostCloseJitterOffsetMs(day: string): number {
    if (this.postCloseJitterSample && this.postCloseJitterSample.day === day) {
      return this.postCloseJitterSample.offsetMs;
    }
    const offsetMs = computePostCloseJitterOffsetMs(this.sampleRawRandom());
    this.postCloseJitterSample = { day, offsetMs };
    return offsetMs;
  }

  private resolveOpeningWsSweepJitterOffsetMs(day: string): number {
    if (this.openingWsJitterSample && this.openingWsJitterSample.day === day) {
      return this.openingWsJitterSample.offsetMs;
    }
    const offsetMs = computeOpeningWsSweepJitterOffsetMs(this.sampleRawRandom());
    this.openingWsJitterSample = { day, offsetMs };
    return offsetMs;
  }

  private handleSupervisorError(err: unknown, context = '수퍼바이저 루프 예외'): void {
    const nowMs = this.now();
    const backoffMs = computeSupervisorBackoffMs(this.supervisorFailureCount, this.sampleRawRandom());
    this.supervisorErrorSeq += 1;
    this.supervisorFailureCount += 1;
    this.nextSupervisorRetryAtMs = nowMs + backoffMs;
    const classification = classifySupervisorError(err);
    const rawDetail = err instanceof Error ? err.message : '알 수 없는 비동기 오류';
    const safeDetail = this.sanitizeText(rawDetail).slice(0, 500);
    this.recordEvent(
      classification.level,
      'ws_mode',
      context,
      `${classification.tag} ${safeDetail} · ${Math.round(backoffMs / 1_000)}초 백오프 후 재시도합니다.`,
    );
  }

  private clearPostCloseJitterTimer(): void {
    if (this.postCloseJitterTimer !== undefined) {
      clearTimeout(this.postCloseJitterTimer);
      this.postCloseJitterTimer = undefined;
    }
    this.pendingPostCloseWakeup = false;
  }

  /**
   * 장후 버퍼 시각(`폐장 + 10분`) 도달 직후 거래일별 1~4초 지터 오프셋 미도달 시
   * 블로킹 대기 없이 목표 시각에 수퍼바이저를 깨우는 단일 `unref()` 타이머를 예약한다.
   */
  private schedulePostCloseJitterTimer(delayMs: number, expectedArmGen: number): void {
    this.clearPostCloseJitterTimer();
    if (this.closed || !this.armed || this.phase === 'halted' || this.armGeneration !== expectedArmGen) {
      return;
    }
    const boundedDelayMs = Math.max(0, Number.isFinite(delayMs) ? Math.ceil(delayMs) : 0);
    this.postCloseJitterTimer = setTimeout(() => {
      this.postCloseJitterTimer = undefined;
      if (
        this.closed ||
        !this.armed ||
        this.phase === 'halted' ||
        this.armGeneration !== expectedArmGen
      ) {
        return;
      }
      if (this.supervisorRunning) {
        this.pendingPostCloseWakeup = true;
        return;
      }
      void this.runSupervisorTick().catch((err) => {
        this.handleSupervisorError(err);
      });
    }, boundedDelayMs);
    this.postCloseJitterTimer.unref();
  }

  hasActivePostCloseJitterTimer(): boolean {
    return this.postCloseJitterTimer !== undefined;
  }

  private clearOpeningWsJitterTimer(): void {
    if (this.openingWsJitterTimer !== undefined) {
      clearTimeout(this.openingWsJitterTimer);
      this.openingWsJitterTimer = undefined;
    }
    this.pendingOpeningWsWakeup = false;
  }

  /**
   * `pre_open_ready -> HH:00:00` 정각 개장 첫 WS 연결 시 `HH:00:07.0~08.5 KST` 스윕 회피 목표 시각에
   * 수퍼바이저를 깨우는 단일 `unref()` 타이머를 예약한다(`#527` 조건 4).
   */
  private scheduleOpeningWsJitterTimer(delayMs: number, expectedArmGen: number): void {
    this.clearOpeningWsJitterTimer();
    if (this.closed || !this.armed || this.phase === 'halted' || this.armGeneration !== expectedArmGen) {
      return;
    }
    const boundedDelayMs = Math.max(0, Number.isFinite(delayMs) ? Math.ceil(delayMs) : 0);
    this.openingWsJitterTimer = setTimeout(() => {
      this.openingWsJitterTimer = undefined;
      if (
        this.closed ||
        !this.armed ||
        this.phase === 'halted' ||
        this.armGeneration !== expectedArmGen
      ) {
        return;
      }
      if (this.supervisorRunning) {
        this.pendingOpeningWsWakeup = true;
        return;
      }
      void this.runSupervisorTick().catch((err) => {
        this.handleSupervisorError(err);
      });
    }, boundedDelayMs);
    this.openingWsJitterTimer.unref();
  }

  hasActiveOpeningWsJitterTimer(): boolean {
    return this.openingWsJitterTimer !== undefined;
  }

  private clearWsReconnectTimer(): void {
    if (this.wsReconnectTimer !== undefined) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = undefined;
    }
    this.pendingReconnect = false;
    this.wsInitialFastReconnectPending = false;
  }

  /**
   * `supervisorRunning === true`(방어 폴링 실행 중)이더라도 아래 4대 안전 조건을 모두 만족할 때만
   * 비차단으로 1차 WS 재개설(`tryEstablishWsOrFallback`)을 즉시 착수한다(`#527` 조건 2).
   * 1. `nextSupervisorRetryAtMs` 백오프 통과
   * 2. `wsMode === 'defense_only_rest' && wsReconnectAttempts === 1`
   * 3. 당일 유효 메모리 `approval_key` 보유(REST 호출 0회 확정)
   * 4. `checkRuntimeSafetyGuards`, `accountLease.verifyActiveOwnershipOnDisk`, `protectiveOnlyLatch` 필터,
   *    `!queue.hasHighPriorityPendingOrActive()` 공통 안전 가드 통과
   */
  private tryStartNonBlockingInitialWsReconnect(
    fireDay: string,
    fireNowMs: number,
    expectedArmGen: number,
  ): boolean {
    if (
      this.dedicatedRun ||
      this.closed ||
      !this.armed ||
      this.phase === 'halted' ||
      this.armGeneration !== expectedArmGen ||
      this.wsEstablishInFlight ||
      this.wsResubscribeInFlight
    ) {
      return false;
    }
    if (Number.isFinite(this.nextSupervisorRetryAtMs) && fireNowMs < this.nextSupervisorRetryAtMs) {
      return false;
    }
    if (this.wsMode !== 'defense_only_rest' || this.wsReconnectAttempts !== 1) {
      return false;
    }
    if (this.activeDay !== null && this.activeDay !== fireDay) {
      return false;
    }
    const fireDayCompact = fireDay.replaceAll('-', '');
    if (afterCloseBuffer(fireDayCompact, fireNowMs, this.effectiveNoticeFor(fireDay))) {
      return false;
    }
    const htsId = this.realtime.configuredHtsId();
    const approvalKey = this.realtime.configuredApprovalKey();
    const hasReusableSameDayKey =
      Boolean(htsId) &&
      Boolean(approvalKey) &&
      this.realtime.morningRun().session === fireDay;
    if (!hasReusableSameDayKey) {
      return false;
    }
    if (this.queue.hasHighPriorityPendingOrActive()) {
      return false;
    }

    try {
      this.checkRuntimeSafetyGuards(fireDay);
      if (
        this.closed ||
        !this.armed ||
        (this.phase as PaperAutopilotPhase) === 'halted' ||
        this.armGeneration !== expectedArmGen
      ) {
        return true;
      }
      if (!this.dedicatedRun && this.kis.configured() && this.activeLeaseHandleId !== null) {
        const supFp = this.kis.accountFingerprint();
        if (
          !this.accountLease.verifyActiveOwnershipOnDisk(supFp, this.activeLeaseHandleId, {
            enforceTtl: false,
          })
        ) {
          this.handleAccountLeaseLost(
            '비차단 1차 WS 재개설 점검 중 디스크 계좌 Lease 소유권 상실(타 인스턴스 회수 또는 해제)이 감지되어 자율 운용을 즉시 해제했습니다.',
          );
          return true;
        }
      }
      const account = this.accountKey();
      const book = this.store.autopilotSignalBook(account, fireDay)?.book ?? null;
      const codes = this.protectiveOnlyLatch
        ? this.store
            .autopilotPositions(account)
            .filter((p) => p.managedByAutopilot && p.qty > 0)
            .map((p) => p.code)
            .slice(0, MAX_AUTOPILOT_WS_SUBSCRIPTIONS)
        : (book?.subscribedCodes ?? []);
      if (codes.length === 0) {
        return false;
      }
      if (this.queue.hasHighPriorityPendingOrActive()) {
        return false;
      }
      void this.tryEstablishWsOrFallback(fireDay, codes, expectedArmGen).catch((err) => {
        this.handleSupervisorError(err);
      });
      return true;
    } catch (err) {
      if (isSqliteBusyError(err)) {
        return false;
      }
      this.handleSupervisorError(err);
      return true;
    }
  }

  /**
   * `DEFENSE_ONLY` 진입 시 계산된 백오프 시각(`backoffMs`)에 정확히 수퍼바이저 재연결 평가를 깨우는 단일 타이머를 예약한다.
   * 기존 2초 `supervisorTimer` 주기 위상 대기를 제거하되, 수퍼바이저 실행 중 발화하면 무-REST 1차 안전 조건 충족 시에만
   * 비차단으로 즉시 WS 개설을 착수하고 그 외에는 `pendingReconnect` 1회 플래그로 위임한다(`#527` 조건 2).
   */
  private scheduleWsReconnectTimer(backoffMs: number): void {
    this.clearWsReconnectTimer();
    if (this.closed || !this.armed || this.phase === 'halted') return;
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    if (!this.isWithinRegularSession(day, nowMs)) return;
    const expectedArmGen = this.armGeneration;
    const delayMs = Math.max(0, Number.isFinite(backoffMs) ? Math.trunc(backoffMs) : 0);
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = undefined;
      if (
        this.closed ||
        !this.armed ||
        this.phase === 'halted' ||
        this.armGeneration !== expectedArmGen
      ) {
        this.wsInitialFastReconnectPending = false;
        return;
      }
      const fireNowMs = this.now();
      const fireDay = seoulDay(fireNowMs);
      if (!this.isWithinRegularSession(fireDay, fireNowMs)) {
        this.wsInitialFastReconnectPending = false;
        return;
      }
      if (Number.isFinite(this.nextSupervisorRetryAtMs) && fireNowMs < this.nextSupervisorRetryAtMs) {
        this.wsInitialFastReconnectPending = false;
        if (this.wsMode === 'defense_only_rest') {
          this.scheduleWsReconnectTimer(Math.ceil(this.nextSupervisorRetryAtMs - fireNowMs));
        }
        return;
      }
      if (this.supervisorRunning) {
        if (!this.tryStartNonBlockingInitialWsReconnect(fireDay, fireNowMs, expectedArmGen)) {
          this.pendingReconnect = true;
        }
        return;
      }
      void this.runSupervisorTick().catch((err) => {
        this.handleSupervisorError(err);
      });
    }, delayMs);
    this.wsReconnectTimer.unref();
  }

  hasActiveWsReconnectTimer(): boolean {
    return this.wsReconnectTimer !== undefined;
  }

  private stopSupervisorTimer(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = undefined;
    }
    this.clearWsReconnectTimer();
    this.clearPostCloseJitterTimer();
    this.clearOpeningWsJitterTimer();
  }

  /**
   * 유휴(`armed === false`) 상태에서도 영업일 `08:00~08:30 KST` 창에 전일 확정 일봉 누락/provisional을
   * 백그라운드 1회 선행 보정하는 경량 타이머를 시작한다(`unref` 처리, `close()`에서 정리).
   */
  startIdlePreOpenBackfillTimer(intervalMs = IDLE_PRE_OPEN_BACKFILL_INTERVAL_MS): void {
    if (this.dedicatedRun || this.closed) return;
    if (this.idlePreOpenBackfillTimer) {
      clearInterval(this.idlePreOpenBackfillTimer);
      this.idlePreOpenBackfillTimer = undefined;
    }
    this.idlePreOpenBackfillTimer = setInterval(() => {
      try {
        this.runIdlePreOpenBackfillIfDue();
      } catch (err) {
        this.handleSupervisorError(err, '장전 유휴 확정 일봉 보정 점검 예외');
      }
    }, Math.max(50, Math.trunc(intervalMs)));
    this.idlePreOpenBackfillTimer.unref();
  }

  stopIdlePreOpenBackfillTimer(): void {
    if (this.idlePreOpenBackfillTimer) {
      clearInterval(this.idlePreOpenBackfillTimer);
      this.idlePreOpenBackfillTimer = undefined;
    }
  }

  /**
   * KRX 영업일 정규장 시간대(`isWithinRegularSession`) 중 활성 `halted` 상태의 경과 시간을 감시하여
   * `[5, 15, 30, 60, 120]`분(이후 60분 간격) 마일스톤마다 단일행 구조화 저널(`autopilot_halt_prolonged`)과
   * 단방향 P0 알림을 발행하는 60초 로컬 무-KIS 워치독 타이머를 시작한다(`unref` 처리, `close()`에서 정리).
   */
  startProlongedHaltWatchdogTimer(intervalMs = PROLONGED_HALT_WATCHDOG_INTERVAL_MS): void {
    if (this.dedicatedRun || this.closed) return;
    this.stopProlongedHaltWatchdogTimer();
    try {
      this.runProlongedHaltWatchdogTick();
    } catch {
      // 워치독 예외는 메인 루프로 전파하지 않음
    }
    this.prolongedHaltWatchdogTimer = setInterval(() => {
      try {
        this.runProlongedHaltWatchdogTick();
      } catch {
        // 워치독 예외는 메인 루프로 전파하지 않음
      }
    }, Math.max(50, Math.trunc(intervalMs)));
    this.prolongedHaltWatchdogTimer.unref();
  }

  stopProlongedHaltWatchdogTimer(): void {
    if (this.prolongedHaltWatchdogTimer) {
      clearInterval(this.prolongedHaltWatchdogTimer);
      this.prolongedHaltWatchdogTimer = undefined;
    }
  }

  /**
   * 외부 KIS 호출을 단 1건도 수행하지 않고 로컬 정지 경과 시간과 KRX 정규장 여부를 판정해
   * 통과한 최고 마일스톤 1회만 저널 및 웹훅으로 분리 발화한다(`#531` Gap 2).
   */
  runProlongedHaltWatchdogTick(): void {
    if (this.closed || this.dedicatedRun) return;
    const account = this.accountKey();
    if (this.activeHaltEpisode && this.activeHaltEpisode.account !== account) {
      this.cancelUnknownAutoReconcile('account_changed');
    }
    if (this.phase !== 'halted' || this.haltReason === null) return;

    const reason = this.haltReason;
    let haltedSince =
      this.haltedSince && (!this.haltedAccount || this.haltedAccount === account)
        ? this.haltedSince
        : null;
    if (!haltedSince) {
      try {
        const cfg = this.store.autopilotConfig();
        if (cfg.halted && (cfg.haltedAccount === null || cfg.haltedAccount === account)) {
          haltedSince = cfg.haltedAt ?? this.findFallbackHaltedSinceFromEvents(account, reason);
          if (haltedSince) {
            this.haltedSince = haltedSince;
            this.haltedAccount = account;
          }
        }
      } catch {
        // SQLITE_BUSY 시 다음 주기에 재평가
      }
    }
    if (!haltedSince) return;

    const nowMs = this.now();
    const haltedMs = Date.parse(haltedSince);
    if (!Number.isFinite(nowMs) || !Number.isFinite(haltedMs) || nowMs < haltedMs) return;

    const day = seoulDay(nowMs);
    const cal = checkCalendarFreshness(day);
    if (!cal.fresh || !isKrxTradingDay(day) || !this.isWithinRegularSession(day, nowMs)) {
      return;
    }

    const staleHaltMinutes = Math.floor((nowMs - haltedMs) / 60_000);
    const milestoneMin = computeHighestProlongedHaltMilestone(staleHaltMinutes);
    if (milestoneMin === null) return;

    const sessionKey = `${account}:${reason}:${haltedSince}`;
    if (this.journaledProlongedMilestones.size > 64) {
      for (const k of [...this.journaledProlongedMilestones.keys()]) {
        if (k !== sessionKey) this.journaledProlongedMilestones.delete(k);
      }
    }
    if (this.webhookQueuedProlongedMilestones.size > 64) {
      for (const k of [...this.webhookQueuedProlongedMilestones.keys()]) {
        if (k !== sessionKey) this.webhookQueuedProlongedMilestones.delete(k);
      }
    }

    const unresolvedUnknownCount = this.countUnresolvedUnknownOrdersSafe(false);
    const observedSummary = this.autoReconcileStatus?.summary ?? null;
    const alertingEnabled = this.readAlertingEnabledSafe();

    const prevJournaled = this.journaledProlongedMilestones.get(sessionKey) ?? 0;
    if (milestoneMin > prevJournaled) {
      this.journaledProlongedMilestones.set(sessionKey, milestoneMin);
      this.emitAutopilotHaltJournal({
        event: 'autopilot_halt_prolonged',
        timestamp: new Date(nowMs).toISOString(),
        haltReason: reason,
        haltedSince,
        staleHaltMinutes,
        milestoneMinutes: milestoneMin,
        unresolvedUnknownCount,
        observedSummary,
        alertingEnabled,
      });
    }

    const prevWebhook = this.webhookQueuedProlongedMilestones.get(sessionKey) ?? 0;
    if (this.notifier && milestoneMin > prevWebhook) {
      const entityKey = `${account}:${reason}:${haltedSince}:${milestoneMin}m`;
      const summaryNote = observedSummary ? ` · ${observedSummary}` : '';
      const notifyRes = this.notifier.notifyP0({
        eventType: 'autopilot_halt_prolonged',
        entityKey,
        title: `자율 운용 장기 정지 지속 (${reason} · ${staleHaltMinutes}분 경과)`,
        detail: `정지 시작(${haltedSince}) 이후 ${staleHaltMinutes}분(${milestoneMin}분 단계) 경과 · 미해결 불명 주문 ${unresolvedUnknownCount}건${summaryNote}`,
        severity: 'critical',
        metadata: {
          haltReason: reason,
          haltedSince,
          staleHaltMinutes,
          milestoneMinutes: milestoneMin,
          unresolvedUnknownCount,
        },
      });
      // disabled / cooldown / queue_full / closed 반환 시에는 웹훅 발송 완료로 오집계하지 않는다.
      if (notifyRes.queued) {
        this.webhookQueuedProlongedMilestones.set(sessionKey, milestoneMin);
      }
    }
  }

  private resolvePreOpenBackfillWindow(
    day: string,
    nowMs: number,
  ): {
    windowStartMs: number;
    idleEndMs: number;
    windowEndMs: number;
    sessionOpenMs: number;
    openTime: string;
  } | null {
    if (!isKrxTradingDay(day)) return null;
    const confirmed = resolveConfirmedKrxHours(day, this.effectiveNoticeFor(day));
    if (!confirmed) return null;
    const windowStartMs = Date.parse(`${day}T08:00:00+09:00`);
    const sessionOpenMs = Date.parse(`${day}T${confirmed.open}:00+09:00`);
    if (!Number.isFinite(windowStartMs) || !Number.isFinite(sessionOpenMs)) return null;
    const windowEndMs = sessionOpenMs - PRE_OPEN_BACKFILL_OPEN_BUFFER_MS;
    const idleEndMs = Math.min(Date.parse(`${day}T08:30:00+09:00`), windowEndMs);
    if (!Number.isFinite(nowMs) || windowEndMs <= windowStartMs) return null;
    return { windowStartMs, idleEndMs, windowEndMs, sessionOpenMs, openTime: confirmed.open };
  }

  /**
   * 당일(`day`) 기준 직전 KRX 거래일(`expectedPriorCompact`) 확정 일봉의 누락 또는 `after_market_provisional` 오염 여부를 판정한다.
   */
  evaluatePreOpenBackfillNeed(day: string): PreOpenBackfillCheckResult {
    const expectedPriorIso = previousKrxTradingDay(day);
    if (!expectedPriorIso) {
      return { needed: false, expectedPriorCompact: null, reason: 'calendar_stale' };
    }
    const expectedPriorCompact = expectedPriorIso.replaceAll('-', '');
    const dayCompact = day.replaceAll('-', '');
    const notice = this.effectiveNoticeFor(day);
    const priorSeries = loadConfirmedPriorBarsWithMeta(this.store, dayCompact, notice);

    // 1) 직전 거래일 봉이 after_market_provisional인 종목이 1개라도 있으면 즉시 보정 대상
    for (const entry of priorSeries.values()) {
      if (
        entry.bars.at(-1)?.date === expectedPriorCompact &&
        entry.captureWindow === 'after_market_provisional'
      ) {
        return { needed: true, expectedPriorCompact, reason: 'provisional_prior_bars' };
      }
    }

    // 2) daily_runs에 직전 거래일 provisional 수집본만 존재하고 확정본이 없는 종목 감지
    const runs = this.store.dailyRuns().filter((r) => isQualifiedRawDailyRun(r));
    const confirmedCodes = new Set<string>();
    const provisionalCodes = new Set<string>();
    for (const r of runs) {
      if (r.to > expectedPriorCompact) {
        confirmedCodes.add(r.code);
      } else if (r.to === expectedPriorCompact) {
        const eff = resolveEffectiveDailyRunCaptureWindow(r, notice);
        if (eff === 'after_market_provisional') provisionalCodes.add(r.code);
        else confirmedCodes.add(r.code);
      }
    }
    for (const code of provisionalCodes) {
      if (!confirmedCodes.has(code)) {
        return { needed: true, expectedPriorCompact, reason: 'provisional_prior_bars' };
      }
    }

    // 3) 기준 ETF(069500) 마스터·저장 이력이 존재하는데 직전 거래일 확정 일봉이 누락된 경우 보정 대상
    const hasRefMaster = this.store.masterData().instruments.some((i) => i.code === '069500');
    const refSeries = priorSeries.get('069500');
    const refConfirmed =
      refSeries !== undefined &&
      refSeries.bars.at(-1)?.date === expectedPriorCompact &&
      refSeries.captureWindow !== 'after_market_provisional';
    if (!refConfirmed && (hasRefMaster || priorSeries.size > 0)) {
      return { needed: true, expectedPriorCompact, reason: 'missing_prior_confirmed_bars' };
    }

    // 4) 기존 추적·보유 종목 중 직전 거래일 확정 일봉이 누락(stale)된 종목 감지
    if (hasRefMaster && priorSeries.size > 0) {
      for (const entry of priorSeries.values()) {
        if (entry.bars.at(-1)?.date !== expectedPriorCompact) {
          return { needed: true, expectedPriorCompact, reason: 'stale_prior_bars' };
        }
      }
    }

    return { needed: false, expectedPriorCompact, reason: 'already_confirmed' };
  }

  /**
   * `armed === false` 유휴 상태에서 영업일 `08:00~08:30 KST` 창 내 전일 확정 일봉 누락/provisional을
   * 감지하면 세션당 1회 멱등 래치 하에 백그라운드 확정 보정(`trigger: 'post_close'`)을 선행 실행한다.
   */
  runIdlePreOpenBackfillIfDue(): {
    triggered: boolean;
    reason: string;
    expectedPriorCompact: string | null;
  } {
    if (this.closed || this.dedicatedRun || this.isArmed() || !this.kis.configured() || !this.store.isOpen) {
      return { triggered: false, reason: 'not_eligible', expectedPriorCompact: null };
    }
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const win = this.resolvePreOpenBackfillWindow(day, nowMs);
    if (!win || nowMs < win.windowStartMs || nowMs >= win.idleEndMs) {
      return { triggered: false, reason: 'outside_idle_window', expectedPriorCompact: null };
    }
    const check = this.evaluatePreOpenBackfillNeed(day);
    if (!check.needed || !check.expectedPriorCompact) {
      return { triggered: false, reason: check.reason, expectedPriorCompact: check.expectedPriorCompact };
    }
    const latchKey = `${day}:${check.expectedPriorCompact}`;
    if (this.isSyncCoveringBackfill(check.expectedPriorCompact)) {
      this.preOpenBackfillAttemptedKeys.add(latchKey);
      return { triggered: false, reason: 'sync_already_running', expectedPriorCompact: check.expectedPriorCompact };
    }
    if (this.sync.running) {
      // 무관한 동기화가 진행 중이면 1회 래치를 소비하지 않고 다음 점검에서 재시도한다.
      return { triggered: false, reason: 'unrelated_sync_running', expectedPriorCompact: check.expectedPriorCompact };
    }
    if (this.preOpenBackfillAttemptedKeys.has(latchKey)) {
      return { triggered: false, reason: 'already_attempted', expectedPriorCompact: check.expectedPriorCompact };
    }
    try {
      const res = this.sync.start({
        trigger: 'post_close',
        targetDate: check.expectedPriorCompact,
        includeMaster: false,
      });
      if (res.code === 202) {
        this.preOpenBackfillAttemptedKeys.add(latchKey);
        this.recordEvent(
          'info',
          'signal_book',
          '장전 유휴 직전 거래일 확정 일봉 보정 시작',
          `대상일 ${check.expectedPriorCompact} · 사유 ${check.reason}`,
        );
        return { triggered: true, reason: check.reason, expectedPriorCompact: check.expectedPriorCompact };
      }
      // 409 COLLECTION_ACTIVE 등 일시 경합 시 래치를 소비하지 않는다.
      if (res.code !== 409) {
        this.preOpenBackfillAttemptedKeys.add(latchKey);
      }
      return { triggered: false, reason: `sync_code_${res.code}`, expectedPriorCompact: check.expectedPriorCompact };
    } catch {
      return { triggered: false, reason: 'sync_start_error', expectedPriorCompact: check.expectedPriorCompact };
    }
  }

  private isSyncCoveringBackfill(expectedPriorCompact: string): boolean {
    if (typeof this.sync.isCoveringPreOpenBackfill === 'function') {
      return this.sync.isCoveringPreOpenBackfill(expectedPriorCompact);
    }
    return this.sync.running;
  }

  private isDailyBarsSyncBusy(): boolean {
    if (typeof this.sync.dailyBarsRunning === 'boolean') {
      return this.sync.dailyBarsRunning;
    }
    return this.sync.running;
  }

  private async waitForDailyBarsSyncIdle(): Promise<void> {
    if (typeof this.sync.waitForDailyBarsIdle === 'function') {
      await this.sync.waitForDailyBarsIdle();
      return;
    }
    if (typeof this.sync.waitForIdle === 'function') {
      await this.sync.waitForIdle();
    }
  }

  /**
   * 일봉 저장 완료(`waitForDailyBarsIdle`, ETF PDF 후속 훅 분리)를 최대 `maxWaitMs`까지만 대기한다.
   * 시간 내 완료되면 `true`, 아직 진행 중이면 `false`를 반환한다.
   */
  private async waitForSyncBounded(maxWaitMs: number): Promise<boolean> {
    if (!this.isDailyBarsSyncBusy()) return true;
    const boundedMs = Math.max(0, Math.trunc(maxWaitMs));
    if (boundedMs === 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        this.waitForDailyBarsSyncIdle(),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, boundedMs);
          timer.unref?.();
        }),
      ]);
      return !timedOut && !this.isDailyBarsSyncBusy();
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * `arm()` 또는 `rolloverToNewTradingDay()` 진입 시 `08:00 <= now < sessionOpenMs - 120_000` 창에서
   * 전일 확정 일봉 보정 동기화를 세션당 1회 멱등 트리거하고 상한(`maxWaitMs`)만큼 bounded 대기한다.
   * - 다른 날짜·협소 수동 동기화 등 무관한 `this.sync.running`이나 일시적 `409 COLLECTION_ACTIVE` 시에는
   *   1회 래치를 소비하지 않고 종료 후 보정을 재시도/연계한다.
   * - 상한 내 미완료 시 `pendingRebuild: true`를 반환해 Fail-Closed 진입 후 사후 원자 재구축을 연계한다.
   */
  private async runPreOpenBackfillWithBoundedWait(params: {
    day: string;
    maxWaitMs: number;
    mode: 'arm' | 'rollover';
  }): Promise<{ pendingRebuild: boolean; expectedPriorCompact: string | null }> {
    if (this.closed || this.dedicatedRun || !this.kis.configured() || !this.store.isOpen) {
      return { pendingRebuild: false, expectedPriorCompact: null };
    }
    const startNowMs = this.now();
    const win = this.resolvePreOpenBackfillWindow(params.day, startNowMs);
    if (!win || startNowMs < win.windowStartMs || startNowMs >= win.windowEndMs) {
      return { pendingRebuild: false, expectedPriorCompact: null };
    }
    let check = this.evaluatePreOpenBackfillNeed(params.day);
    if (!check.needed || !check.expectedPriorCompact) {
      return { pendingRebuild: false, expectedPriorCompact: check.expectedPriorCompact };
    }
    const expectedPriorCompact = check.expectedPriorCompact;
    const latchKey = `${params.day}:${expectedPriorCompact}`;
    const waitDeadlineMs = Math.min(startNowMs + Math.max(0, Math.trunc(params.maxWaitMs)), win.windowEndMs);

    // 1) 무관한 동기화가 실행 중이면 래치를 소비하지 않고 남은 예산 내에서 완료(active 해제)를 먼저 대기한다.
    if (this.sync.running && !this.isSyncCoveringBackfill(expectedPriorCompact)) {
      const remainingUnrelatedMs = Math.max(0, waitDeadlineMs - this.now());
      let unrelatedTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (remainingUnrelatedMs > 0) {
          await Promise.race([
            this.sync.waitForIdle(),
            new Promise<void>((resolve) => {
              unrelatedTimer = setTimeout(resolve, remainingUnrelatedMs);
              unrelatedTimer.unref?.();
            }),
          ]);
        }
      } finally {
        if (unrelatedTimer !== undefined) clearTimeout(unrelatedTimer);
      }
      if (this.sync.running) {
        return { pendingRebuild: true, expectedPriorCompact };
      }
      // 무관한 작업 종료 후 창 내 재평가
      const afterUnrelatedNow = this.now();
      if (afterUnrelatedNow >= win.windowEndMs) {
        return { pendingRebuild: false, expectedPriorCompact };
      }
      check = this.evaluatePreOpenBackfillNeed(params.day);
      if (!check.needed) {
        return { pendingRebuild: false, expectedPriorCompact };
      }
    }

    // 2) 대상일 보정이 이미 실행 중이면 래치를 기록하고, 아니면 1회 보정 시작(409/무관한 deduplicated 시 래치 미소비).
    let backfillActive = this.isSyncCoveringBackfill(expectedPriorCompact);
    if (backfillActive) {
      this.preOpenBackfillAttemptedKeys.add(latchKey);
    } else if (!this.preOpenBackfillAttemptedKeys.has(latchKey)) {
      try {
        const res = this.sync.start({
          trigger: 'post_close',
          targetDate: expectedPriorCompact,
          includeMaster: false,
        });
        const deduplicated = (res.body as { deduplicated?: boolean } | undefined)?.deduplicated === true;
        if (res.code === 202 && (!deduplicated || this.isSyncCoveringBackfill(expectedPriorCompact))) {
          backfillActive = true;
          this.preOpenBackfillAttemptedKeys.add(latchKey);
          this.recordEvent(
            'info',
            'signal_book',
            `장전 직전 거래일 확정 일봉 보정 시작 (${params.mode})`,
            `대상일 ${expectedPriorCompact} · 사유 ${check.reason}`,
          );
        } else if (res.code === 409 || (res.code === 202 && deduplicated)) {
          // 스캔·타 수집 일시 경합(409/무관한 중복 결합): 래치를 소비하지 않고, sync 실행 중일 때만 워처를 연계(스캔 경합 시 수퍼바이저 틱이 자동 재시도).
          return { pendingRebuild: this.sync.running, expectedPriorCompact };
        } else {
          this.preOpenBackfillAttemptedKeys.add(latchKey);
        }
      } catch {
        backfillActive = false;
      }
    }
    if (!backfillActive) {
      return { pendingRebuild: false, expectedPriorCompact };
    }
    const finished = await this.waitForSyncBounded(Math.max(0, waitDeadlineMs - this.now()));
    return {
      pendingRebuild: !finished && this.isDailyBarsSyncBusy(),
      expectedPriorCompact,
    };
  }

  /**
   * `pre_open_ready` 수퍼바이저 틱에서 일시적 `409` 경합 등으로 미시작된 장전 보정이 남아 있으면
   * `08:00 <= now < sessionOpenMs - 120_000` 창 안에서 1회 보정을 기동하고 재구축 워처를 연결한다.
   */
  private tryRecoverDeferredPreOpenBackfill(account: string, day: string, expectedGen: number): void {
    if (
      this.closed ||
      this.dedicatedRun ||
      !this.armed ||
      this.armGeneration !== expectedGen ||
      this.protectiveOnlyLatch ||
      !this.kis.configured() ||
      !this.store.isOpen
    ) {
      return;
    }
    const nowMs = this.now();
    const win = this.resolvePreOpenBackfillWindow(day, nowMs);
    if (!win || nowMs < win.windowStartMs || nowMs >= win.windowEndMs) return;
    const check = this.evaluatePreOpenBackfillNeed(day);
    if (!check.needed || !check.expectedPriorCompact) return;
    const expectedPriorCompact = check.expectedPriorCompact;
    const latchKey = `${day}:${expectedPriorCompact}`;
    if (this.preOpenBackfillAttemptedKeys.has(latchKey)) return;
    if (this.isSyncCoveringBackfill(expectedPriorCompact)) {
      this.preOpenBackfillAttemptedKeys.add(latchKey);
      this.attachPreOpenBackfillRebuildWatcher({ account, day, expectedGen, expectedPriorCompact });
      return;
    }
    if (this.sync.running) {
      this.attachPreOpenBackfillRebuildWatcher({ account, day, expectedGen, expectedPriorCompact });
      return;
    }
    try {
      const res = this.sync.start({
        trigger: 'post_close',
        targetDate: expectedPriorCompact,
        includeMaster: false,
      });
      if (res.code === 202) {
        this.preOpenBackfillAttemptedKeys.add(latchKey);
        this.recordEvent(
          'info',
          'signal_book',
          '장전 직전 거래일 확정 일봉 보정 재개 (경합 해소)',
          `대상일 ${expectedPriorCompact} · 사유 ${check.reason}`,
        );
        this.attachPreOpenBackfillRebuildWatcher({ account, day, expectedGen, expectedPriorCompact });
      } else if (res.code !== 409) {
        this.preOpenBackfillAttemptedKeys.add(latchKey);
      }
    } catch {
      // 다음 틱에서 재평가
    }
  }

  /**
   * bounded 대기 초과로 Fail-Closed `SignalBook`에 선진입한 상태에서 백그라운드 일봉 동기화(`waitForDailyBarsIdle()`)가
   * 완료되면 `armed && expectedGen && 개장 전` 조건 하에 필요 시 실제 전일 보정을 기동한 뒤 `SignalBook`을 1회 원자 재구축한다.
   * ETF PDF 후속 훅(`onPostSync`) 지연과 분리되어 일봉 저장 완료 즉시 개장 전 재구축을 보장한다.
   */
  private attachPreOpenBackfillRebuildWatcher(params: {
    account: string;
    day: string;
    expectedGen: number;
    expectedPriorCompact: string;
  }): void {
    const watcherKey = `${params.account}:${params.day}:${params.expectedGen}`;
    if (this.activePreOpenRebuildWatchers.has(watcherKey)) return;
    const watcherToken = Symbol(watcherKey);
    this.activePreOpenRebuildWatchers.set(watcherKey, watcherToken);
    const waitingForUnrelated =
      this.sync.running && !this.isSyncCoveringBackfill(params.expectedPriorCompact);
    const initialWaitPromise = waitingForUnrelated
      ? this.sync.waitForIdle()
      : this.waitForDailyBarsSyncIdle();
    const rebuildPromise = initialWaitPromise
      .then(async () => {
        if (
          this.closed ||
          !this.store.isOpen ||
          this.activePreOpenRebuildWatchers.get(watcherKey) !== watcherToken
        ) {
          return;
        }
        // 무관한 동기화가 끝난 경우 아직 창 내라면 실제 전일 보정을 시작하고 일봉 저장 완료(ETF PDF 훅 분리)만 대기한다.
        const latchKey = `${params.day}:${params.expectedPriorCompact}`;
        const postWaitNow = this.now();
        const win = this.resolvePreOpenBackfillWindow(params.day, postWaitNow);
        if (
          win &&
          postWaitNow >= win.windowStartMs &&
          postWaitNow < win.windowEndMs &&
          this.armed &&
          this.armGeneration === params.expectedGen &&
          !this.protectiveOnlyLatch &&
          !this.preOpenBackfillAttemptedKeys.has(latchKey)
        ) {
          const check = this.evaluatePreOpenBackfillNeed(params.day);
          if (check.needed) {
            if (this.sync.running && !this.isSyncCoveringBackfill(params.expectedPriorCompact)) {
              await this.sync.waitForIdle();
            }
            // 두 번째 waitForIdle() 직후 시각 컷오프(08:58)·무장/세대/워처 토큰/보호전용/보정 필요성을 전량 재검증한다.
            const recheckNow = this.now();
            const recheckWin = this.resolvePreOpenBackfillWindow(params.day, recheckNow);
            const canStartBackfillNow =
              !this.closed &&
              this.store.isOpen &&
              this.activePreOpenRebuildWatchers.get(watcherKey) === watcherToken &&
              this.armed &&
              this.armGeneration === params.expectedGen &&
              !this.protectiveOnlyLatch &&
              seoulDay(recheckNow) === params.day &&
              recheckWin !== null &&
              recheckNow >= recheckWin.windowStartMs &&
              recheckNow < recheckWin.windowEndMs &&
              !this.sync.running &&
              !this.preOpenBackfillAttemptedKeys.has(latchKey);
            const recheckNeed = canStartBackfillNow
              ? this.evaluatePreOpenBackfillNeed(params.day)
              : null;
            if (canStartBackfillNow && recheckNeed?.needed) {
              try {
                const res = this.sync.start({
                  trigger: 'post_close',
                  targetDate: params.expectedPriorCompact,
                  includeMaster: false,
                });
                const deduplicated =
                  (res.body as { deduplicated?: boolean } | undefined)?.deduplicated === true;
                if (
                  res.code === 202 &&
                  (!deduplicated || this.isSyncCoveringBackfill(params.expectedPriorCompact))
                ) {
                  this.preOpenBackfillAttemptedKeys.add(latchKey);
                  this.recordEvent(
                    'info',
                    'signal_book',
                    '장전 직전 거래일 확정 일봉 보정 시작 (선행 동기화 종료 후)',
                    `대상일 ${params.expectedPriorCompact} · 사유 ${recheckNeed.reason}`,
                  );
                  await this.waitForDailyBarsSyncIdle();
                } else if (res.code !== 409 && !(res.code === 202 && deduplicated)) {
                  this.preOpenBackfillAttemptedKeys.add(latchKey);
                }
              } catch {
                // 실패 시 현재 저장본 기준 Fail-Closed 유지
              }
            }
          }
        }

        if (
          this.closed ||
          !this.store.isOpen ||
          this.activePreOpenRebuildWatchers.get(watcherKey) !== watcherToken
        ) {
          return;
        }
        await this.queue.enqueue(2, async () => {
          if (
            this.closed ||
            !this.store.isOpen ||
            !this.armed ||
            this.armGeneration !== params.expectedGen ||
            this.protectiveOnlyLatch
          ) {
            return;
          }
          const rebuildNowMs = this.now();
          if (seoulDay(rebuildNowMs) !== params.day) return;
          const confirmedHours = resolveConfirmedKrxHours(
            params.day,
            this.effectiveNoticeFor(params.day),
          );
          if (!confirmedHours) return;
          const sessionOpenMs = Date.parse(`${params.day}T${confirmedHours.open}:00+09:00`);
          if (!Number.isFinite(sessionOpenMs) || rebuildNowMs >= sessionOpenMs) return;

          const cfg = this.store.autopilotConfig();
          const promoted = cfg.policy.useStudioCandidates
            ? (this.readPromotedStudioCandidates?.() ?? [])
            : [];
          const buildStartRiskRev = this.observeCurrentRisk().observedRev;
          const connection = this.kis.connection();
          const freshBook = await buildAutopilotSignalBook({
            store: this.store,
            kis: this.kis,
            account: params.account,
            day: params.day,
            nowMs: rebuildNowMs,
            openTime: confirmedHours.open,
            policy: cfg.policy,
            connection,
            promotedStudioCandidates: promoted,
            exchangeNotice: this.effectiveNoticeFor(params.day),
          });
          const commitNowMs = this.now();
          if (
            this.closed ||
            !this.store.isOpen ||
            !this.armed ||
            this.armGeneration !== params.expectedGen ||
            this.protectiveOnlyLatch ||
            seoulDay(commitNowMs) !== params.day ||
            commitNowMs >= sessionOpenMs
          ) {
            return;
          }
          const saved = this.commitSignalBookWithRiskGuard({
            account: params.account,
            day: params.day,
            candidateBook: freshBook,
            buildPolicy: cfg.policy,
            buildStartRiskRev,
            connection,
            nowIso: new Date(commitNowMs).toISOString(),
          });
          this.recordEvent(
            'info',
            'signal_book',
            '장전 확정 일봉 보정 완료 및 SignalBook 원자 재구축',
            `대상일 ${params.expectedPriorCompact} · 입력해시 ${saved.inputsHash.slice(0, 12)} · 후보 ${saved.candidates.length}종목`,
          );
        });
      })
      .catch((err) => {
        this.handleSupervisorError(err, '장전 보정 후 SignalBook 원자 재구축 예외');
      })
      .finally(() => {
        this.activePreOpenRebuildPromises.delete(rebuildPromise);
        if (this.activePreOpenRebuildWatchers.get(watcherKey) === watcherToken) {
          this.activePreOpenRebuildWatchers.delete(watcherKey);
        }
      });
    this.activePreOpenRebuildPromises.add(rebuildPromise);
  }

  private startSupervisorTimer(): void {
    if (this.supervisorTimer) {
      clearInterval(this.supervisorTimer);
      this.supervisorTimer = undefined;
    }
    this.supervisorTimer = setInterval(() => {
      try {
        void this.runSupervisorTick().catch((err) => {
          this.handleSupervisorError(err);
        });
      } catch (err) {
        this.handleSupervisorError(err);
      }
    }, 2_000);
    this.supervisorTimer.unref();
  }

  hasActiveSupervisorTimer(): boolean {
    return this.supervisorTimer !== undefined;
  }

  clearActiveLeaseOwnerToken(): void {
    this.activeLeaseHandleId = null;
    this.pendingArmLeaseHandles.clear();
  }

  hasOwnedAccountLease(): boolean {
    return this.activeLeaseHandleId !== null;
  }

  releaseOwnedAccountLease(): void {
    const handleId = this.activeLeaseHandleId;
    this.activeLeaseHandleId = null;
    const pendingHandles = [...this.pendingArmLeaseHandles];
    this.pendingArmLeaseHandles.clear();
    if (!this.dedicatedRun && this.kis.configured()) {
      const fp = this.kis.accountFingerprint();
      for (const cand of pendingHandles) {
        try {
          this.accountLease.releaseHandle(fp, cand);
        } catch {
          // ignore candidate handle cleanup error
        }
      }
      if (handleId !== null) {
        this.accountLease.releaseHandle(fp, handleId);
      }
    }
  }

  close(options?: { deferLeaseRelease?: boolean }): void {
    const closeNowMs = this.now();
    const closeDay = seoulDay(closeNowMs);
    const wasActive = this.armed || this.armInFlight !== null || this.phase === 'arming';
    const priorActiveDay = this.activeDay;

    this.closed = true;
    ++this.controlGeneration;
    ++this.armGeneration;
    ++this.wsEstablishSeq;
    this.armInFlight = null;
    this.stopSupervisorTimer();
    this.stopIdlePreOpenBackfillTimer();
    this.stopProlongedHaltWatchdogTimer();
    this.cancelUnknownAutoReconcile('closed');
    this.stopPendingPersistenceTimer();
    this.armed = false;
    this.armedAt = null;
    this.activeDay = null;
    this.dayPreOpenVerifiedFor = null;
    this.protectiveOnlyLatch = false;
    this.wsMode = 'idle';
    this.wsReconnectAttempts = 0;
    this.nextWsReconnectAtMs = -Infinity;
    this.wsConnectStartedAtMs = -Infinity;
    this.wsDisconnectStartedAtMs = -Infinity;
    this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
    this.wsYieldedInCurrentDisconnect = false;
    this.lastRecordedWsYieldOutcome = null;
    this.yieldedToAutoReconcile = false;
    this.lastAutoReconcileUrgentPollMs = -Infinity;
    this.lastOpeningSweepUrgentPollMs = -Infinity;
    this.liveWsEstablishedAtMs = -Infinity;
    this.pendingWsResubscribe = null;
    this.activePostCloseSyncWatchers.clear();
    this.activePreOpenRebuildWatchers.clear();
    if (!this.dedicatedRun && this.phase !== 'halted') {
      this.phase = 'disarmed';
    }
    try {
      this.realtime.stopAutopilot();
    } catch {
      // ignore stopAutopilot secondary error during close
    }

    try {
      if (wasActive) {
        const account = this.accountKey();
        if (priorActiveDay && priorActiveDay !== closeDay) {
          try {
            this.ensurePostOpenBaselineStatePersisted(account, priorActiveDay, closeNowMs, undefined, {
              shortBusyTimeout: true,
            });
          } catch {
            // 종료 시 이미 닫혔거나 잠긴 DB 오류는 무시
          }
        }
        try {
          this.ensurePostOpenBaselineStatePersisted(account, closeDay, closeNowMs, undefined, {
            shortBusyTimeout: true,
          });
        } catch {
          // 종료 시 이미 닫혔거나 잠긴 DB 오류는 무시
        }
      }

      if (this.hasPendingPersistence()) {
        try {
          this.tryFlushPendingPersistence({ stopOnBusy: false });
        } catch {
          // 종료 시 보류 쓰기 플러시 오류는 전파하지 않음
        }
      }
    } finally {
      this.stopPendingPersistenceTimer();
      if (!options?.deferLeaseRelease) {
        try {
          this.releaseOwnedAccountLease();
        } catch {
          // 종료 정리 중 lease 해제 오류 무시
        }
      }
    }
  }

  private handleBalanceObserved(
    connection: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
    rangeMeta?: AutopilotRangeReconcileMeta,
    contradictedCodes?: ReadonlySet<string>,
    options?: { preserveAutopilotPrices?: boolean },
  ): void {
    const account = this.paper.morningAccount();
    if (!account || !connection.balance || !connection.status.complete || connection.status.phase !== 'ready') {
      return;
    }
    this.tryFlushPendingPersistence();
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const nowIso = new Date(nowMs).toISOString();
    try {
      const cfg = this.store.autopilotConfig();
      const effectiveDailyLoss = Math.min(cfg.policy.dailyLossLimit, this.store.read().risk.dailyLoss);
      const isPreOpen = !this.isPostOpenCutoff(day, nowMs);
      const memKey = `${account}:${day}`;

      if (
        isPreOpen &&
        connection.balance.totalEquity > 0 &&
        !this.inMemoryUnverifiedKeys.has(memKey) &&
        !this.store.autopilotBaselineState(account, day)?.unverified
      ) {
        this.recordOpeningHoldingsSnapshot(account, day, connection, brokerOrders, true);
        const verifiedCandidate = this.resolveVerifiedOpeningBaseline(account, day);
        const candidateBaseline = Math.max(connection.balance.totalEquity, verifiedCandidate ?? 0);
        this.store.saveAutopilotBaselineState(account, day, {
          unverified: false,
          preOpenVerified: true,
          reason: null,
          updatedAt: nowIso,
        });
        const latch = this.store.seedOrRaiseAutopilotBaseline({
          account,
          day,
          currentEquity: connection.balance.totalEquity,
          candidateBaselineEquity: candidateBaseline,
          dailyLossLimit: effectiveDailyLoss,
          nowIso,
        });
        if (latch.newlyLocked) {
          const lossDetail = `당일 누적 평가손실이 한도(${effectiveDailyLoss.toLocaleString('ko-KR')}원) 이상에 도달하여 신규 매수를 차단하고 보유 포지션 보호매도만 유지합니다.`;
          this.recordEvent('warning', 'loss_latched', '일일 손실 한도 영속 래치 잠금', lossDetail);
          this.emitLossLatchHaltedAlert(account, day, lossDetail);
        }
        if (this.armed && this.activeDay === day) {
          this.syncPositionsFromConnection(connection, day, {
            brokerOrders,
            rangeMeta,
            contradictedCodes,
            preserveExistingPrices: options?.preserveAutopilotPrices,
          });
        } else {
          this.store.reconcileDisarmedAutopilotPositions(
            account,
            connection.balance.positions,
            nowIso,
            brokerOrders,
            rangeMeta,
            contradictedCodes,
          );
        }
        return;
      }

      if (this.armed && this.activeDay === day) {
        this.ensurePostOpenBaselineStatePersisted(account, day, nowMs);
      }
      const verifiedCandidate = this.inMemoryUnverifiedKeys.has(memKey)
        ? null
        : this.resolveVerifiedOpeningBaseline(account, day);
      const allowSeedHere = this.armed && this.activeDay === day;
      const latch = this.store.observeAutopilotLossLatch(
        account,
        day,
        connection.balance.totalEquity,
        effectiveDailyLoss,
        nowIso,
        allowSeedHere,
        verifiedCandidate ?? undefined,
      );
      if (latch?.newlyLocked) {
        const lossDetail = `당일 누적 평가손실이 한도(${effectiveDailyLoss.toLocaleString('ko-KR')}원) 이상에 도달하여 신규 매수를 차단하고 보유 포지션 보호매도만 유지합니다.`;
        this.recordEvent('warning', 'loss_latched', '일일 손실 한도 영속 래치 잠금', lossDetail);
        this.emitLossLatchHaltedAlert(account, day, lossDetail);
      }
      if (this.armed && this.activeDay === day) {
        this.syncPositionsFromConnection(connection, day, {
          brokerOrders,
          rangeMeta,
          contradictedCodes,
          preserveExistingPrices: options?.preserveAutopilotPrices,
        });
      } else {
        this.store.reconcileDisarmedAutopilotPositions(
          account,
          connection.balance.positions,
          nowIso,
          brokerOrders,
          rangeMeta,
          contradictedCodes,
        );
      }
    } catch (err) {
      if (!isSqliteBusyError(err)) {
        throw err;
      }
    }
  }

  private resolveInstrumentKind(code: string): 'stock' | 'etf' {
    const masterRow = this.store.masterData().instruments.find((i) => i.code === code);
    if (masterRow) return masterRow.kind;
    const seedRow = this.store.read().instruments.find((i) => i.code === code);
    if (seedRow?.market === 'ETF') return 'etf';
    return 'stock';
  }

  private getPositionObservedAtMs(pos: PaperAutopilotPositionState): number {
    const raw = pos.lastPriceObservedAt ?? pos.updatedAt;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : -Infinity;
  }

  private getQuoteObservedAtMs(quote: KisQuote): number {
    const ms = Date.parse(quote.receivedAt);
    return Number.isFinite(ms) ? ms : -Infinity;
  }

  private getEffectiveSameDayConfirmedVolume(
    pos: PaperAutopilotPositionState,
    dayIso: string,
  ): number | undefined {
    let best: number | undefined;
    const sameConfirmedDay =
      pos.lastConfirmedVolumeDay === dayIso ||
      (pos.lastConfirmedVolumeDay === undefined &&
        pos.lastPriceObservedAt !== undefined &&
        Number.isFinite(Date.parse(pos.lastPriceObservedAt)) &&
        seoulDay(Date.parse(pos.lastPriceObservedAt)) === dayIso);
    if (
      sameConfirmedDay &&
      pos.lastConfirmedVolume !== undefined &&
      Number.isFinite(pos.lastConfirmedVolume) &&
      pos.lastConfirmedVolume >= 0
    ) {
      best = pos.lastConfirmedVolume;
    }
    const sameWsDay =
      pos.lastWsExchangeDay === dayIso ||
      (pos.lastWsExchangeDay === undefined &&
        pos.lastWsExchangeAtMs !== undefined &&
        Number.isFinite(pos.lastWsExchangeAtMs) &&
        seoulDay(pos.lastWsExchangeAtMs) === dayIso);
    if (
      sameWsDay &&
      pos.lastWsVolume !== undefined &&
      Number.isFinite(pos.lastWsVolume) &&
      pos.lastWsVolume >= 0
    ) {
      best = best !== undefined ? Math.max(best, pos.lastWsVolume) : pos.lastWsVolume;
    }
    return best;
  }

  private getEffectiveSameDayExchangeTsMs(
    pos: PaperAutopilotPositionState,
    dayIso: string,
  ): number | undefined {
    const sameWsDay =
      pos.lastWsExchangeDay === dayIso ||
      (pos.lastWsExchangeDay === undefined &&
        pos.lastWsExchangeAtMs !== undefined &&
        Number.isFinite(pos.lastWsExchangeAtMs) &&
        seoulDay(pos.lastWsExchangeAtMs) === dayIso);
    if (
      sameWsDay &&
      pos.lastWsExchangeAtMs !== undefined &&
      Number.isFinite(pos.lastWsExchangeAtMs)
    ) {
      return pos.lastWsExchangeAtMs;
    }
    return undefined;
  }

  /**
   * 동일 거래일(`dayIso`) 기준으로 이미 원장에 확인된 거래소 체결 시각 또는 누적 거래량보다
   * 감소한 과거 REST/사전조회 시세인지 판정한다(`R11 Blocker 1`).
   * - `quote.volume === undefined` 또는 동일 거래량(`===`)은 통과시키며, 감소(`<`)는 명백한 과거 시세 반증으로 즉시 기각(`true`)한다.
   */
  private isSameDayQuoteMonotonicallyStale(
    pos: PaperAutopilotPositionState,
    quote: KisQuote & { exchangeTsMs?: number },
    dayIso: string,
  ): boolean {
    const quoteObsMs = this.getQuoteObservedAtMs(quote);
    if (Number.isFinite(quoteObsMs) && seoulDay(quoteObsMs) !== dayIso) {
      const posObsMs = this.getPositionObservedAtMs(pos);
      if (Number.isFinite(posObsMs) && quoteObsMs < posObsMs) {
        return true;
      }
      return false;
    }
    const posSameDayExchMs = this.getEffectiveSameDayExchangeTsMs(pos, dayIso);
    if (
      quote.exchangeTsMs !== undefined &&
      Number.isFinite(quote.exchangeTsMs) &&
      posSameDayExchMs !== undefined &&
      quote.exchangeTsMs < posSameDayExchMs
    ) {
      return true;
    }
    if (
      Number.isFinite(quoteObsMs) &&
      posSameDayExchMs !== undefined &&
      quoteObsMs < posSameDayExchMs
    ) {
      return true;
    }
    const posSameDayConfirmedVol = this.getEffectiveSameDayConfirmedVolume(pos, dayIso);
    if (
      quote.volume !== undefined &&
      Number.isFinite(quote.volume) &&
      quote.volume >= 0 &&
      posSameDayConfirmedVol !== undefined &&
      quote.volume < posSameDayConfirmedVol
    ) {
      return true;
    }
    return false;
  }

  private computePositionState(params: {
    code: string;
    name: string;
    kind: 'stock' | 'etf';
    qty: number;
    sellableQty: number;
    averagePrice: number;
    currentPrice: number | null;
    prior?: PaperAutopilotPositionState;
    atrValue: number | null;
    policy: PaperAutopilotPolicy;
    day: string;
    nowIso: string;
    priceObservedAt?: string;
    wsExchangeAtMs?: number;
    wsVolume?: number;
    observedVolume?: number;
    managedByAutopilot?: boolean;
    managedQty?: number;
  }): PaperAutopilotPositionState {
    const {
      code,
      name,
      kind,
      qty,
      sellableQty,
      averagePrice,
      currentPrice: rawCurrentPrice,
      prior,
      atrValue,
      policy,
      day,
      nowIso,
      priceObservedAt,
      wsExchangeAtMs,
      wsVolume,
      observedVolume,
    } = params;
    const candidateObsIso = priceObservedAt ?? nowIso;
    const candidateObsMs = Date.parse(candidateObsIso);
    const priorObsMs = prior ? this.getPositionObservedAtMs(prior) : -Infinity;
    const isStalePriceInput =
      prior !== undefined &&
      Number.isFinite(candidateObsMs) &&
      Number.isFinite(priorObsMs) &&
      candidateObsMs < priorObsMs;
    const currentPrice = isStalePriceInput ? prior.currentPrice : rawCurrentPrice;
    const effectiveLastPriceObservedAt = isStalePriceInput
      ? (prior.lastPriceObservedAt ?? prior.updatedAt)
      : rawCurrentPrice !== null
        ? candidateObsIso
        : prior?.lastPriceObservedAt;

    const safeAvg = averagePrice > 0 ? averagePrice : (currentPrice ?? prior?.averagePrice ?? 1);
    const observedHigh = Math.max(
      safeAvg,
      currentPrice ?? 0,
      prior?.highestPrice ?? 0,
    );
    const stopLossPrice = Math.max(0, Math.floor(safeAvg * (1 - policy.stopLossPct / 100)));
    const effectiveAtr = atrValue ?? prior?.atrValue ?? null;
    let chandelierStopPrice: number | null = null;
    if (policy.useChandelierTrail && effectiveAtr !== null && effectiveAtr > 0) {
      const rawTrail = Math.max(0, Math.floor(observedHigh - policy.atrMultiplier * effectiveAtr));
      chandelierStopPrice = Math.max(prior?.chandelierStopPrice ?? 0, rawTrail);
    }
    const effectiveStopPrice =
      policy.useChandelierTrail && chandelierStopPrice !== null
        ? Math.max(stopLossPrice, chandelierStopPrice)
        : stopLossPrice;
    const takeProfitPrice = Math.max(1, Math.ceil(safeAvg * (1 + policy.takeProfitPct / 100)));
    const refPrice = currentPrice ?? safeAvg;
    const distanceToStopPct =
      effectiveStopPrice > 0 ? ((refPrice - effectiveStopPrice) / effectiveStopPrice) * 100 : null;

    const fallbackPriorManagedQty =
      prior !== undefined
        ? prior.managedByAutopilot === false
          ? 0
          : (prior.managedQty ?? prior.qty)
        : qty;
    const rawManagedQty =
      params.managedQty !== undefined
        ? params.managedQty
        : params.managedByAutopilot === false
          ? 0
          : fallbackPriorManagedQty;
    const clampedManagedQty = Math.max(0, Math.min(qty, Math.floor(rawManagedQty)));
    const effectiveManaged =
      clampedManagedQty > 0 && (params.managedByAutopilot ?? prior?.managedByAutopilot ?? true);
    const priorSameWsDay =
      prior !== undefined &&
      prior.lastWsExchangeAtMs !== undefined &&
      Number.isFinite(prior.lastWsExchangeAtMs) &&
      (prior.lastWsExchangeDay ?? seoulDay(prior.lastWsExchangeAtMs)) === day;
    const priorWsExchMs = priorSameWsDay ? prior?.lastWsExchangeAtMs : undefined;
    const priorWsVol = priorSameWsDay ? prior?.lastWsVolume : undefined;

    const effectiveLastWsExchangeAtMs =
      wsExchangeAtMs !== undefined && Number.isFinite(wsExchangeAtMs)
        ? priorWsExchMs !== undefined
          ? Math.max(priorWsExchMs, wsExchangeAtMs)
          : wsExchangeAtMs
        : priorWsExchMs;
    const effectiveLastWsExchangeDay =
      effectiveLastWsExchangeAtMs !== undefined ? seoulDay(effectiveLastWsExchangeAtMs) : undefined;
    const effectiveLastWsVolume =
      wsExchangeAtMs !== undefined &&
      Number.isFinite(wsExchangeAtMs) &&
      wsVolume !== undefined &&
      Number.isFinite(wsVolume) &&
      wsVolume >= 0
        ? priorWsExchMs === wsExchangeAtMs && priorWsVol !== undefined
          ? Math.max(priorWsVol, Math.max(0, Math.trunc(wsVolume)))
          : Math.max(0, Math.trunc(wsVolume))
        : priorWsVol;

    const priorSameDayConfirmedVol = prior
      ? this.getEffectiveSameDayConfirmedVolume(prior, day)
      : undefined;
    let candidateSameDayVol: number | undefined;
    if (!isStalePriceInput) {
      if (wsVolume !== undefined && Number.isFinite(wsVolume) && wsVolume >= 0) {
        candidateSameDayVol = Math.max(0, Math.trunc(wsVolume));
      }
      if (observedVolume !== undefined && Number.isFinite(observedVolume) && observedVolume >= 0) {
        const normalizedObsVol = Math.max(0, Math.trunc(observedVolume));
        candidateSameDayVol =
          candidateSameDayVol !== undefined
            ? Math.max(candidateSameDayVol, normalizedObsVol)
            : normalizedObsVol;
      }
    }
    const effectiveLastConfirmedVolume =
      priorSameDayConfirmedVol !== undefined && candidateSameDayVol !== undefined
        ? Math.max(priorSameDayConfirmedVol, candidateSameDayVol)
        : (candidateSameDayVol ?? priorSameDayConfirmedVol);

    const nextPriorObservedList: number[] = [];
    const appendPriorPrice = (p: number | null | undefined) => {
      if (p === undefined || p === null || !Number.isFinite(p) || p <= 0) return;
      const existingIdx = nextPriorObservedList.indexOf(p);
      if (existingIdx >= 0) {
        nextPriorObservedList.splice(existingIdx, 1);
      }
      nextPriorObservedList.push(p);
    };
    if (prior?.priorObservedPrices) {
      for (const p of prior.priorObservedPrices) {
        appendPriorPrice(p);
      }
    }
    if (prior) {
      appendPriorPrice(prior.averagePrice);
      appendPriorPrice(prior.highestPrice);
      if (prior.currentPrice !== null && prior.currentPrice !== currentPrice) {
        appendPriorPrice(prior.currentPrice);
      }
    }
    const boundedPriorObservedPrices =
      nextPriorObservedList.length > 12
        ? nextPriorObservedList.slice(nextPriorObservedList.length - 12)
        : nextPriorObservedList;

    return {
      code,
      name,
      kind,
      qty,
      sellableQty,
      averagePrice: safeAvg,
      currentPrice,
      highestPrice: observedHigh,
      atrValue: effectiveAtr,
      stopLossPrice,
      chandelierStopPrice,
      effectiveStopPrice,
      takeProfitPrice,
      distanceToStopPct,
      entryDay: prior?.entryDay ?? day,
      carriedOver: prior ? (prior.carriedOver || prior.entryDay < day) : false,
      managedByAutopilot: effectiveManaged,
      managedQty: effectiveManaged ? clampedManagedQty : 0,
      ...(effectiveLastPriceObservedAt !== undefined
        ? { lastPriceObservedAt: effectiveLastPriceObservedAt }
        : {}),
      ...(prior?.priceObsSeq !== undefined ? { priceObsSeq: prior.priceObsSeq } : {}),
      ...(prior?.positionGeneration !== undefined
        ? { positionGeneration: prior.positionGeneration }
        : {}),
      ...(effectiveLastWsExchangeAtMs !== undefined
        ? { lastWsExchangeAtMs: effectiveLastWsExchangeAtMs }
        : {}),
      ...(effectiveLastWsExchangeDay !== undefined
        ? { lastWsExchangeDay: effectiveLastWsExchangeDay }
        : {}),
      ...(effectiveLastWsVolume !== undefined ? { lastWsVolume: effectiveLastWsVolume } : {}),
      ...(effectiveLastConfirmedVolume !== undefined
        ? {
            lastConfirmedVolume: effectiveLastConfirmedVolume,
            lastConfirmedVolumeDay: day,
          }
        : {}),
      ...(boundedPriorObservedPrices.length > 0
        ? { priorObservedPrices: boundedPriorObservedPrices }
        : {}),
      updatedAt: nowIso,
    };
  }

  private syncPositionsFromConnection(
    connection: ConnectionState,
    day: string,
    options?: {
      isInitialArm?: boolean;
      adoptSet?: ReadonlySet<string>;
      brokerOrders?: readonly BrokerOrder[];
      rangeMeta?: AutopilotRangeReconcileMeta;
      contradictedCodes?: ReadonlySet<string>;
      preserveExistingPrices?: boolean;
    },
  ): PaperAutopilotPositionState[] {
    const account = this.accountKey();
    if (account === 'unconfigured' || !connection.balance) {
      return this.store.autopilotPositions(account);
    }
    if (this.armed) {
      this.ensurePostOpenBaselineStatePersisted(account, day, this.now());
    }
    const cfg = this.store.autopilotConfig();
    const existingByCode = new Map(this.store.autopilotPositions(account).map((p) => [p.code, p]));
    const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
    const candByCode = new Map((book?.candidates ?? []).map((c) => [c.code, c]));
    const barsByCode = loadConfirmedPriorBars(this.store, day.replaceAll('-', ''));
    const nowIso = new Date(this.now()).toISOString();
    const dayCompact = day.replaceAll('-', '');

    const nextPositions: PaperAutopilotPositionState[] = [];
    const preserveFrozenTrackingCodes = new Set<string>();
    const gapReleasedCodes: string[] = [];
    const trackingByCode = new Map<
      string,
      {
        managedQty: number;
        sellFills: Record<string, number>;
        apBuyFills: Record<string, number>;
      }
    >();

    for (const row of connection.balance.positions) {
      if (row.qty <= 0 || !/^\d{6}$/.test(row.code)) continue;
      const heldQty = Math.floor(row.qty);
      let prior = existingByCode.get(row.code);
      if (options?.contradictedCodes?.has(row.code)) {
        preserveFrozenTrackingCodes.add(row.code);
        if (prior) {
          nextPositions.push(prior);
        }
        continue;
      }
      const probationQty = this.store.positionOwnerQty(account, row.code, 'probation');
      const maxAutopilotClaimableQty = Math.max(0, heldQty - probationQty);
      const tracking = this.store.autopilotPositionTracking(account, row.code);
      const fillSnap = this.store.computeSymbolOrderFillSnapshot(
        account,
        row.code,
        options?.brokerOrders,
      );
      const explicitlyAdopted = Boolean(options?.isInitialArm && options.adoptSet?.has(row.code));

      let managedByAutopilot = false;
      let nextManagedQty = 0;
      let freezeTrackingCheckpoint = false;
      let nextTrackingSellFills: Record<string, number> = fillSnap.sellFills;
      let nextTrackingApBuyFills: Record<string, number> = fillSnap.apBuyFills;

      if (prior !== undefined || (tracking !== null && tracking.managedQty > 0)) {
        const baseManagedQty =
          tracking && tracking.managedQty > 0
            ? tracking.managedQty
            : prior?.managedByAutopilot
              ? (prior.managedQty ?? prior.qty)
              : 0;
        const lastObsCompact = prior
          ? this.store.lastVerifiedPositionObsDateCompact(prior, tracking)
          : tracking
            ? new Date(Date.parse(tracking.updatedAt) + 9 * 3_600_000)
                .toISOString()
                .slice(0, 10)
                .replaceAll('-', '')
            : null;
        const coveredFrom = options?.rangeMeta?.coveredFromCompact ?? dayCompact;

        if (explicitlyAdopted) {
          nextManagedQty = maxAutopilotClaimableQty;
          managedByAutopilot = nextManagedQty > 0;
        } else if (
          baseManagedQty > 0 &&
          lastObsCompact !== null &&
          lastObsCompact < dayCompact &&
          (options?.rangeMeta?.rangeQueryFailed || lastObsCompact < coveredFrom)
        ) {
          // 결함 A: 직전 관측일이 조회 창 시작일보다 이전(미조회 공백 존재)이거나 범위 조회 실패 시 Fail-Closed 안전 해제
          this.store.sealLiquidatedAutopilotSymbol(account, row.code, nowIso);
          prior = undefined;
          managedByAutopilot = false;
          nextManagedQty = 0;
          gapReleasedCodes.push(row.code);
        } else if (
          baseManagedQty > 0 &&
          lastObsCompact !== null &&
          lastObsCompact < dayCompact &&
          options?.rangeMeta?.hasInconsistentHistoricalRows
        ) {
          // 결함 B: 범위 조회 결과에 손상(quantityInconsistent) 행이 포함되면 lastObservedDate를 전진시키지 않고 미증명 보호매도를 Fail-Closed 보류
          managedByAutopilot = false;
          nextManagedQty = 0;
          freezeTrackingCheckpoint = true;
          preserveFrozenTrackingCodes.add(row.code);
        } else {
          const reconciled = this.store.resolveAutopilotManagedReconcile({
            account,
            code: row.code,
            heldQty,
            probationQty,
            priorAccountQty: prior?.qty ?? baseManagedQty,
            baseManagedQty,
            priorSellFills: tracking?.sellFills,
            priorApBuyFills: tracking?.apBuyFills,
            legacyPriorUpdatedAt: tracking ? undefined : prior?.updatedAt,
            todayCompact: dayCompact,
            brokerOrders: options?.brokerOrders,
            rangeMeta: options?.rangeMeta,
            fillSnap,
          });
          nextTrackingSellFills = reconciled.nextSellFills;
          nextTrackingApBuyFills = reconciled.nextApBuyFills;

          if (baseManagedQty > 0) {
            if (reconciled.nextManagedQty > 0) {
              nextManagedQty = reconciled.nextManagedQty;
              managedByAutopilot = true;
            } else {
              this.store.sealLiquidatedAutopilotSymbol(account, row.code, nowIso);
              prior = undefined;
              managedByAutopilot = false;
              nextManagedQty = 0;
            }
          } else if (reconciled.hasNewApBuy && reconciled.nextManagedQty > 0) {
            nextManagedQty = reconciled.nextManagedQty;
            managedByAutopilot = true;
          } else {
            managedByAutopilot = false;
            nextManagedQty = 0;
          }
        }
      } else {
        if (explicitlyAdopted) {
          nextManagedQty = maxAutopilotClaimableQty;
          managedByAutopilot = nextManagedQty > 0;
        } else {
          const reconciled = this.store.resolveAutopilotManagedReconcile({
            account,
            code: row.code,
            heldQty,
            probationQty,
            priorAccountQty: 0,
            baseManagedQty: 0,
            priorSellFills: {},
            priorApBuyFills: {},
            todayCompact: dayCompact,
            brokerOrders: options?.brokerOrders,
            rangeMeta: options?.rangeMeta,
            fillSnap,
          });
          nextTrackingSellFills = reconciled.nextSellFills;
          nextTrackingApBuyFills = reconciled.nextApBuyFills;
          if (reconciled.hasNewApBuy && reconciled.nextManagedQty > 0) {
            // 실제 Autopilot 매수 체결(filled > 0)이 확인되고 동일일 Fail-Closed 차감 및 probation 상한 캡 후에도 생존한 순수량만 관리 수량으로 인정
            nextManagedQty = reconciled.nextManagedQty;
            managedByAutopilot = true;
          } else {
            managedByAutopilot = false;
            nextManagedQty = 0;
          }
        }
      }

      if (!freezeTrackingCheckpoint) {
        trackingByCode.set(row.code, {
          managedQty: managedByAutopilot ? nextManagedQty : 0,
          sellFills: nextTrackingSellFills,
          apBuyFills: nextTrackingApBuyFills,
        });
      }

      const cand = candByCode.get(row.code);
      let atrValue = cand?.atrValue ?? prior?.atrValue ?? null;
      if (atrValue === null) {
        const bars = barsByCode.get(row.code);
        if (bars && bars.length >= cfg.policy.atrPeriod) {
          // SignalBook 외 보유 종목도 저장 일봉이 있으면 Wilder ATR로 일원화하여 산출
          const computedAtr = atr(bars, cfg.policy.atrPeriod);
          if (Number.isFinite(computedAtr) && computedAtr > 0) {
            atrValue = computedAtr;
          }
        }
      }
      const preservePriorPrice = Boolean(
        options?.preserveExistingPrices && prior !== undefined && prior.currentPrice !== null,
      );
      nextPositions.push(
        this.computePositionState({
          code: row.code,
          name: row.name || prior?.name || row.code,
          kind: this.resolveInstrumentKind(row.code),
          qty: heldQty,
          sellableQty: row.sellable !== undefined ? row.sellable : heldQty,
          averagePrice: row.average,
          currentPrice: preservePriorPrice
            ? prior!.currentPrice
            : (row.price ?? prior?.currentPrice ?? null),
          prior,
          atrValue,
          policy: cfg.policy,
          day,
          nowIso,
          ...(preservePriorPrice
            ? { priceObservedAt: prior!.lastPriceObservedAt ?? prior!.updatedAt }
            : {}),
          managedByAutopilot,
          managedQty: managedByAutopilot ? nextManagedQty : 0,
        }),
      );
    }
    this.store.replaceAutopilotPositions(account, nextPositions, {
      sealUnheldHistoricalClaims: Boolean(options?.isInitialArm),
      preserveFrozenTrackingCodes,
      trackingByCode,
      contradictedCodes: options?.contradictedCodes,
      bumpPriceObsSeq: !options?.preserveExistingPrices,
    });
    if (!options?.isInitialArm) {
      // item:570 PR-A2 설계 C: 체결 대조 확정 직후 단일 직렬 큐에 체결 정산 재배분을 1회 적재한다.
      this.scheduleSettlementReallocation(day, connection, options?.brokerOrders);
    }
    if (gapReleasedCodes.length > 0) {
      this.recordEvent(
        'warning',
        'order_blocked',
        '이월 포지션 관측 공백 안전 해제',
        `직전 관측일 이후 브로커 체결 조회 공백이 확인된 종목(${gapReleasedCodes.join(', ')})을 자동 손절 관리에서 안전 해제했습니다. 계속 관리하려면 명시 재인수하세요.`,
        gapReleasedCodes[0],
      );
    }
    return nextPositions;
  }

  /**
   * 검증된 개장 기준자산 3대 출처(유효 양수 `> 0`)만 조회하여 최댓값을 반환한다(유효 후보가 없으면 `null`).
   * - `paper_baseline`은 장전·장중 첫 주문 시점이 구분되지 않으므로 검증 후보에서 완전히 배제한다.
   * - 출처 A: 당일 `[00:00:00.000+09:00, 09:00:00.000+09:00)` 생성이 입증된 `morning_reports.equity`
   * - 출처 B: `(account, day)`의 `autopilot_baseline_state.pre_open_verified === 1`(`!unverified`)인 기준자산
   * - 출처 C: KRX 캘린더 기준 정확히 직전 1영업일(`previousKrxTradingDay`, 달력 신선)이고 `completeness === 'complete'`인 `closing_equity`
   */
  private resolveVerifiedOpeningBaseline(account: string, day: string): number | null {
    return this.store.verifiedOpeningBaselineEquity(account, day);
  }

  /**
   * 단일 Fail-Closed 불변식에 따라 보수적 개장 기준자산(`baseline_equity`)과 검증 상태(`unverified` · `preOpenVerified`)를 산출한다.
   * - 개장 전(`< 09:00 KST`): 정상 양수 잔고가 관측되면 `preOpenVerified = true, unverified = false`를 반환한다.
   * - 개장 후(`>= 09:00 KST`): 3대 검증 출처 중 하나라도 유효(`> 0`)하고 기존 상태가 `unverified`가 아닐 때만 `unverified = false`이며,
   *   3대 출처가 모두 부재하면 래치·기존 `(0, 0)` 행·체결 유무와 무관하게 무조건 `unverified = true`(sticky)를 반환한다.
   */
  private resolveConservativeBaselineEquity(params: {
    account: string;
    day: string;
    connection: ConnectionState;
    localOrders: readonly PaperOrder[];
    brokerOrders: readonly BrokerOrder[];
    isPreOpen: boolean;
    preRefreshVerified: number | null;
    priorLatchBeforeRefresh: { baselineEquity: number; locked: boolean; updatedAt: string } | null;
    priorBaselineStateBeforeRefresh: {
      unverified: boolean;
      preOpenVerified: boolean;
      reason: string | null;
      updatedAt: string;
    } | null;
  }): {
    candidateBaseline: number;
    unverified: boolean;
    preOpenVerified: boolean;
    unverifiedReason: string | null;
  } {
    const {
      account,
      day,
      connection,
      localOrders,
      brokerOrders,
      isPreOpen,
      preRefreshVerified,
      priorLatchBeforeRefresh,
      priorBaselineStateBeforeRefresh,
    } = params;
    const currentEquity = connection.balance?.totalEquity ?? 0;
    const dayCompact = day.replaceAll('-', '');

    const memUnverified = this.inMemoryUnverifiedKeys.has(`${account}:${day}`);
    const postRefreshVerified = memUnverified ? null : this.resolveVerifiedOpeningBaseline(account, day);
    const validVerified = memUnverified
      ? []
      : [preRefreshVerified, postRefreshVerified].filter(
          (v): v is number => v !== null && Number.isFinite(v) && v > 0,
        );
    const verifiedOpeningCandidate = validVerified.length > 0 ? Math.max(...validVerified) : null;
    const existingLatch = this.store.autopilotLossLatch(account, day) ?? priorLatchBeforeRefresh;
    const rawPriorBaselineState =
      this.store.autopilotBaselineState(account, day) ?? priorBaselineStateBeforeRefresh;
    const priorBaselineState = memUnverified
      ? {
          unverified: true,
          preOpenVerified: false,
          reason:
            rawPriorBaselineState?.reason ??
            this.pendingBaselinePersist.get(`${account}:${day}`)?.reason ??
            null,
          updatedAt: rawPriorBaselineState?.updatedAt ?? new Date(this.now()).toISOString(),
        }
      : rawPriorBaselineState;
    const hasValidPreOpenState =
      priorBaselineState?.preOpenVerified === true &&
      !priorBaselineState.unverified &&
      ((existingLatch !== null &&
        Number.isFinite(existingLatch.baselineEquity) &&
        existingLatch.baselineEquity > 0) ||
        verifiedOpeningCandidate !== null);

    if (isPreOpen && !priorBaselineState?.unverified) {
      const preOpenCandidate = Math.max(
        Number.isFinite(currentEquity) ? currentEquity : 0,
        verifiedOpeningCandidate ?? 0,
      );
      if (preOpenCandidate > 0) {
        return {
          candidateBaseline: preOpenCandidate,
          unverified: false,
          preOpenVerified: true,
          unverifiedReason: null,
        };
      }
      return {
        candidateBaseline: 0,
        unverified: false,
        preOpenVerified: false,
        unverifiedReason: null,
      };
    }

    if (verifiedOpeningCandidate !== null && !priorBaselineState?.unverified) {
      return {
        candidateBaseline: verifiedOpeningCandidate,
        unverified: false,
        preOpenVerified: hasValidPreOpenState,
        unverifiedReason: null,
      };
    }

    const barsByCode = loadConfirmedPriorBars(this.store, dayCompact);
    let morningLossEstimate = 0;
    for (const pos of connection.balance?.positions ?? []) {
      if (pos.qty <= 0 || !/^\d{6}$/.test(pos.code)) continue;
      const prevClose = barsByCode.get(pos.code)?.at(-1)?.close;
      const curPrice = pos.price ?? (pos.average > 0 ? pos.average : undefined);
      if (
        prevClose !== undefined &&
        Number.isFinite(prevClose) &&
        prevClose > 0 &&
        curPrice !== undefined &&
        Number.isFinite(curPrice) &&
        curPrice > 0
      ) {
        morningLossEstimate += Math.floor(pos.qty) * Math.max(0, prevClose - curPrice);
      }
    }
    const estimatedOpening = Math.max(
      currentEquity + morningLossEstimate,
      verifiedOpeningCandidate ?? 0,
      existingLatch?.baselineEquity ?? 0,
      priorLatchBeforeRefresh?.baselineEquity ?? 0,
    );

    const hasTodayBrokerFill = brokerOrders.some(
      (o) => o.date === dayCompact && o.filled > 0,
    );
    const hasTodayLocalFill = localOrders.some(
      (o) =>
        o.tradeDate === dayCompact &&
        (o.filled > 0 || o.status === 'filled' || o.status === 'partial'),
    );
    const hasTodayExecutedTrade = hasTodayBrokerFill || hasTodayLocalFill;

    // 개장 후 3대 검증 출처(A/B/C) 모두 부재(verifiedOpeningCandidate === null && !hasValidPreOpenState) 또는 기존 unverified sticky 상태:
    // 당일 체결 유무·래치 유무·(0, 0) 행 유무와 무관하게 무조건 unverified=1(sticky) 반환
    return {
      candidateBaseline: estimatedOpening,
      unverified: true,
      preOpenVerified: false,
      unverifiedReason: hasTodayExecutedTrade
        ? 'baselineUnverified: 검증된 개장·직전 거래일 마감 기준자산 자료 없이 당일 기체결 주문 내역이 존재하여 오전 손익을 역산할 수 없으므로 신규 매수를 보류하고 보호매도만 수행합니다.'
        : 'baselineUnverified: 개장 전 관측 잔고·장전 보고서·직전 거래일 완전 마감 등 검증된 개장 기준자산이 부재하여 단일 Fail-Closed 불변식에 따라 신규 매수를 보류하고 보호매도만 수행합니다.',
    };
  }

  /**
   * 읽기 전용 스냅샷(`GET /api/autopilot` · `GET /api/state` 선택 필드).
   * 외부 KIS 네트워크 호출, 소켓 `detach`, 신규 이벤트 생성 등 상태 변이 부작용을 수행하지 않으며,
   * 이전 정지·감시 경로에서 `SQLITE_BUSY`로 보류된 영속화가 있을 때만 안전하게 완료하고 잠금 중에도 예외 없이 스냅샷을 반환한다.
   */
  snapshot(options?: { skipPendingFlush?: boolean }): PaperAutopilotSnapshot {
    if (!options?.skipPendingFlush) {
      this.tryFlushPendingPersistence();
    }
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const cal = checkCalendarFreshness(day);
    const account = this.accountKey();
    const memKey = `${account}:${day}`;

    let cfg: {
      revision: number;
      policy: PaperAutopilotPolicy;
      armed: boolean;
      armedAt: string | null;
      halted?: boolean;
      haltReason?: string | null;
      haltedAt?: string | null;
      haltedAccount?: string | null;
    };
    try {
      cfg = this.store.autopilotConfig();
      this.lastKnownConfig = { revision: cfg.revision, policy: cfg.policy };
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      cfg = {
        revision: this.lastKnownConfig.revision,
        policy: this.lastKnownConfig.policy,
        armed: this.armed,
        armedAt: this.armedAt,
        halted: this.phase === 'halted',
        haltReason: this.haltReason,
        haltedAt: this.haltedSince,
        haltedAccount: this.haltedAccount,
      };
    }

    let riskState = {
      maxOrder: cfg.policy.maxOrderAmount,
      maxPosition: cfg.policy.maxPositionAmount,
      dailyLoss: cfg.policy.dailyLossLimit,
      halted: false,
    };
    let readBusy = false;
    try {
      riskState = this.store.read().risk;
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      readBusy = true;
    }

    let orders: PaperOrder[] = [];
    try {
      orders = this.store.paperOrders();
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      readBusy = true;
    }

    const ledgerOrderCount = orders.filter((o) => !o.notSent).length;
    const effectiveMaxOrder = Math.min(cfg.policy.maxOrderAmount, riskState.maxOrder);
    const effectiveMaxPosition = Math.min(cfg.policy.maxPositionAmount, riskState.maxPosition);
    const effectiveDailyLoss = Math.min(cfg.policy.dailyLossLimit, riskState.dailyLoss);
    const effectiveMinCashReservePct = Math.max(
      AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
      cfg.policy.minCashReservePct,
    );

    let latchRow: ReturnType<Store['autopilotLossLatch']> = null;
    let unifiedAccountLatched = false;
    let baselineState: ReturnType<Store['autopilotBaselineState']> = null;
    let executionBuyHalted = false;
    let hasForeignOrderBlock = false;
    let hasProbationBlock = false;
    let hasOwnerSeedGraceBlock = false;
    if (account !== 'unconfigured') {
      try {
        latchRow = this.store.autopilotLossLatch(account, day);
        unifiedAccountLatched = this.store.isAccountLossLatched(account, day);
        executionBuyHalted = this.store.isExecutionContradictionBuyHalted(account);
        hasForeignOrderBlock = this.store.hasUnacknowledgedForeignOrders(account);
        hasProbationBlock = this.store.hasUnresolvedProbationPositions(account);
        hasOwnerSeedGraceBlock = this.store.hasPendingPositionOwnerSeedGraceStrike(account);
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
        readBusy = true;
      }
      try {
        baselineState = this.store.autopilotBaselineState(account, day);
        if (baselineState?.unverified === true) {
          this.inMemoryUnverifiedKeys.add(memKey);
        }
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
        readBusy = true;
      }
    }

    const isIntradayOrLater =
      account !== 'unconfigured' && this.isPostOpenCutoff(day, nowMs);
    const inMemoryUnverified =
      account !== 'unconfigured' &&
      (this.inMemoryUnverifiedKeys.has(memKey) || this.pendingPostOpenRecheck.has(memKey));
    let intradayMissingVerifiedBaseline = false;
    if (isIntradayOrLater) {
      if (inMemoryUnverified) {
        intradayMissingVerifiedBaseline = true;
      } else {
        try {
          intradayMissingVerifiedBaseline = this.resolveVerifiedOpeningBaseline(account, day) === null;
        } catch (err) {
          if (!isSqliteBusyError(err)) throw err;
          intradayMissingVerifiedBaseline = true;
        }
      }
    }
    const baselineUnverified =
      inMemoryUnverified ||
      baselineState?.unverified === true ||
      intradayMissingVerifiedBaseline ||
      readBusy;
    const currentEquity = this.kis.connection().balance?.totalEquity ?? null;
    const baselineEquity = latchRow?.baselineEquity ?? null;
    const drawdown =
      baselineEquity !== null && currentEquity !== null ? baselineEquity - currentEquity : null;

    let signalBook: PaperAutopilotSignalBook | null = null;
    let positions: PaperAutopilotPositionState[] = [];
    let dailyClose: PaperAutopilotDailyClose | null = null;
    let events: PaperAutopilotEvent[] = [];
    if (account !== 'unconfigured') {
      try {
        signalBook = this.store.autopilotSignalBook(account, day)?.book ?? null;
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
      }
      try {
        positions = this.store.autopilotPositions(account);
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
      }
      try {
        dailyClose = this.store.autopilotDailyClose(account, day);
        if (dailyClose && dailyClose.syncStatus === 'running' && !this.sync.running) {
          dailyClose = this.reconcileDailyCloseSyncIfRunning(account, day, dailyClose, {
            persist: !options?.skipPendingFlush,
            shortBusyTimeout: true,
          });
        }
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
      }
      try {
        events = this.store.autopilotEvents(account);
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
      }
    }
    const rtStatus = this.realtime.status();

    let projectedArmed = this.armed;
    let projectedHaltReason: PaperAutopilotHaltReason = this.haltReason;
    let phase: PaperAutopilotPhase = this.phase;

    if (this.dedicatedRun) {
      projectedArmed = false;
      phase = 'restricted_disabled';
    } else if (riskState.halted) {
      projectedArmed = false;
      phase = 'halted';
      projectedHaltReason = 'risk_halted';
    } else if (!cal.fresh && (this.armed || projectedHaltReason === 'calendar_stale')) {
      projectedArmed = false;
      phase = 'halted';
      projectedHaltReason = 'calendar_stale';
    } else if (this.armed && orders.some((o) => o.status === 'unknown')) {
      projectedArmed = false;
      phase = 'halted';
      projectedHaltReason = 'unknown_order';
    } else if (projectedArmed && this.protectiveOnlyLatch) {
      phase = 'protective_only';
    } else if (!projectedArmed && phase !== 'halted' && phase !== 'post_close_done' && phase !== 'arming') {
      phase = 'disarmed';
    }

    const effectiveLossLocked = Boolean(latchRow?.locked || unifiedAccountLatched);
    const projectedWsMode: PaperAutopilotWsMode = projectedArmed ? this.wsMode : 'idle';
    const projectedProtectiveLatch = projectedArmed && this.protectiveOnlyLatch;
    const message = this.buildStatusMessage(
      phase,
      effectiveLossLocked,
      baselineUnverified,
      cal.warning,
      projectedHaltReason,
    );

    if (this.activeHaltEpisode && this.activeHaltEpisode.account !== account) {
      this.cancelUnknownAutoReconcile('account_changed');
    }

    let projectedHaltedSince: string | null = null;
    let projectedStaleHaltMinutes: number | null = null;
    let projectedIsProlongedHalt = false;
    let projectedAutoReconcileStatus: AutoReconcileStatusSummary | null = null;

    if (phase === 'halted') {
      if (this.haltedSince && (!this.haltedAccount || this.haltedAccount === account)) {
        projectedHaltedSince = this.haltedSince;
      } else if (
        cfg.halted === true &&
        (cfg.haltedAccount === null || cfg.haltedAccount === undefined || cfg.haltedAccount === account)
      ) {
        projectedHaltedSince =
          cfg.haltedAt ??
          (projectedHaltReason
            ? this.findFallbackHaltedSinceFromEvents(account, projectedHaltReason)
            : null);
      }
      if (projectedHaltedSince !== null) {
        const haltedMs = Date.parse(projectedHaltedSince);
        if (Number.isFinite(haltedMs) && Number.isFinite(nowMs)) {
          projectedStaleHaltMinutes = Math.max(0, Math.floor((nowMs - haltedMs) / 60_000));
          projectedIsProlongedHalt =
            projectedStaleHaltMinutes >= 5 &&
            cal.fresh &&
            isKrxTradingDay(day) &&
            this.isWithinRegularSession(day, nowMs);
        }
      }
      if (
        this.autoReconcileStatus &&
        (!this.activeHaltEpisode || this.activeHaltEpisode.account === account)
      ) {
        projectedAutoReconcileStatus = this.autoReconcileStatus;
      }
    }

    return paperAutopilotSnapshotSchema.parse({
      revision: cfg.revision,
      armed: projectedArmed,
      armedAt: projectedArmed ? this.armedAt : null,
      phase,
      wsMode: projectedWsMode,
      haltReason: projectedHaltReason,
      haltedSince: projectedHaltedSince,
      staleHaltMinutes: projectedStaleHaltMinutes,
      isProlongedHalt: projectedIsProlongedHalt,
      autoReconcileStatus: projectedAutoReconcileStatus,
      baselineUnverified,
      protectiveResumeOnRestart: cfg.policy.protectiveResumeOnRestart,
      protectiveOnlyLatch: projectedProtectiveLatch,
      lastProtectiveResumeEvaluation: this.lastProtectiveResumeEvaluation,
      day,
      calendarFresh: cal.fresh,
      calendarWarning: cal.warning,
      policy: cfg.policy,
      effectiveLimits: {
        maxOrderAmount: effectiveMaxOrder,
        maxPositionAmount: effectiveMaxPosition,
        dailyLossLimit: effectiveDailyLoss,
        minCashReservePct: effectiveMinCashReservePct,
        maxPositions: cfg.policy.maxPositions,
        ledgerOrderCount,
        ledgerBuyAllowed:
          ledgerOrderCount < AUTOPILOT_LEDGER_BUY_CAP &&
          !projectedProtectiveLatch &&
          !this.kis.isCircuitBreakerActive() &&
          !effectiveLossLocked &&
          !executionBuyHalted &&
          !hasForeignOrderBlock &&
          !hasProbationBlock &&
          !hasOwnerSeedGraceBlock &&
          !baselineUnverified &&
          !riskState.halted &&
          !readBusy,
        ledgerProtectiveExitSlotsRemaining: Math.max(0, AUTOPILOT_LEDGER_HARD_CAP - ledgerOrderCount),
      },
      lossLatch: {
        day,
        baselineEquity,
        currentEquity,
        drawdown,
        dailyLossLimit: effectiveDailyLoss,
        locked: effectiveLossLocked,
      },
      session: {
        hasKisCredentials: this.kis.configured(),
        hasHtsId: this.realtime.configuredHtsId().length > 0,
        wsOwned: this.realtime.socketOwner() === 'autopilot',
        socketOwner: this.realtime.socketOwner(),
        subscribedCodes: this.realtime.autopilotSubscribedCodes(),
        reconciledAt: rtStatus.reconciledAt,
        lastDefensePollAt: this.lastDefensePollAt,
      },
      signalBook,
      positions,
      dailyClose,
      events,
      message: this.sanitizeText(message),
    });
  }

  private buildStatusMessage(
    phase: PaperAutopilotPhase,
    lossLocked: boolean,
    baselineUnverified: boolean,
    calendarWarning: string | null,
    haltReasonOverride: PaperAutopilotHaltReason = this.haltReason,
  ): string {
    switch (phase) {
      case 'restricted_disabled':
        return '전용 실행 모드(1회 승인·단일 전략 계약)에서는 자율 모의매매가 비활성화됩니다.';
      case 'halted':
        return `안전 정지 상태(${haltReasonOverride ?? 'halted'}) · 원장과 위험 설정을 확인한 뒤 수동 복구하세요.`;
      case 'pre_open_ready':
        return '당일 SignalBook 확정 완료 · 정규장 개장 시각 대기 중입니다.';
      case 'live_ws':
        return lossLocked
          ? '실시간 감시 중 · 일일 손실 래치 잠금으로 신규 매수는 닫히고 보유 포지션 보호매도만 수행합니다.'
          : baselineUnverified
            ? '실시간 감시 중 · 개장 기준자산 미검증(baselineUnverified)으로 신규 매수를 보류하고 보유 포지션 보호매도만 수행합니다.'
            : calendarWarning
              ? `실시간 자율 감시 중 · ${calendarWarning}`
              : '실시간 WebSocket 시세 기반 자율 모의매매 감시 중입니다.';
      case 'protective_only':
        return '조건부 보호 전용(protective_only) 재개 · 운영자 명시 재무장 전까지 모든 자동 신규 매수를 차단하고 기존 관리 보유분 보호매도만 감시합니다.';
      case 'defense_only_rest':
        return 'DEFENSE_ONLY 방어 모드 · 신규 매수를 중단하고 보유 포지션 손절·추적손절 REST 감시만 수행합니다.';
      case 'post_close_done':
        return '당일 장후 마감·이월·일지 기록을 완료했습니다.';
      case 'arming':
        return '계좌 대조 및 실시간 구독 연결을 준비 중입니다.';
      default:
        return '비활성(Disarmed) 대기 상태 · 명시적 가동 전에는 주문을 전송하지 않습니다.';
    }
  }

  private riskSignature(risk: { maxOrder: number; maxPosition: number; dailyLoss: number }): string {
    return `${risk.maxOrder}:${risk.maxPosition}:${risk.dailyLoss}`;
  }

  /**
   * 저장소의 현재 전역 위험 한도를 관측해 변경 시 `observedRiskRevision`만 단조 증가시킨다(R3-3).
   * `appliedRiskRevision`과 `appliedRiskSig`는 실제 SignalBook 재클램프·영속 저장 성공 시에만 갱신한다.
   */
  private observeCurrentRisk(): { observedRev: number; sig: string; risk: ReturnType<Store['read']>['risk'] } {
    const risk = this.store.read().risk;
    const sig = this.riskSignature(risk);
    if (this.lastObservedRiskSig === null) {
      this.lastObservedRiskSig = sig;
      if (this.appliedRiskSig === null) {
        this.appliedRiskSig = sig;
      }
    } else if (this.lastObservedRiskSig !== sig) {
      ++this.observedRiskRevision;
      this.lastObservedRiskSig = sig;
    }
    return { observedRev: this.observedRiskRevision, sig, risk };
  }

  /**
   * 관측된 위험 한도가 SignalBook에 아직 영속 반영되지 않았는지(신규 진입 Fail-Closed 보류 여부)를 반환한다.
   */
  isRiskReclampPending(): boolean {
    try {
      const obs = this.observeCurrentRisk();
      return (
        this.appliedRiskRevision < obs.observedRev ||
        (this.appliedRiskSig !== null && this.appliedRiskSig !== obs.sig)
      );
    } catch {
      return (
        this.appliedRiskRevision < this.observedRiskRevision ||
        (this.appliedRiskSig !== null &&
          this.lastObservedRiskSig !== null &&
          this.appliedRiskSig !== this.lastObservedRiskSig)
      );
    }
  }

  /**
   * R3-2·R4-m1: 저장 직전 최신 계좌 연결/잔고 스냅샷을 선택한다.
   * - `lastSuccessAt` 한쪽 누락 등 시각 근거가 불완전할 때는 `observedAt`을 우선 참조한다.
   * - 최신성 우열을 단정할 수 없으면 `live`와 `fallback` 중 더 보수적인(큰) 노출을 채택할 수 있도록
   *   병합 대상 포지션을 함께 반환한다.
   */
  private connectionTimestampMs(conn: ConnectionState): number {
    const obs = Date.parse(conn.status.observedAt ?? '');
    const succ = Date.parse(conn.status.lastSuccessAt ?? '');
    if (Number.isFinite(obs) && Number.isFinite(succ)) return Math.max(obs, succ);
    if (Number.isFinite(obs)) return obs;
    if (Number.isFinite(succ)) return succ;
    const chk = Date.parse(conn.checkedAt ?? '');
    if (Number.isFinite(chk)) return chk;
    return Number.NaN;
  }

  private selectLatestConnectionForReclamp(fallback?: ConnectionState): {
    conn: ConnectionState;
    extraConservativePositions?: NonNullable<ConnectionState['balance']>['positions'];
  } {
    const live = this.kis.connection();
    if (!fallback) return { conn: live };
    const liveTs = this.connectionTimestampMs(live);
    const fallbackTs = this.connectionTimestampMs(fallback);

    if (
      live.status.phase === 'disconnected' &&
      live.balance === undefined &&
      !Number.isFinite(liveTs)
    ) {
      return { conn: fallback };
    }
    if (live.status.phase === 'error') {
      return {
        conn: live,
        extraConservativePositions: fallback.balance?.positions,
      };
    }
    if (Number.isFinite(liveTs) && Number.isFinite(fallbackTs)) {
      if (fallbackTs > liveTs) {
        return {
          conn: fallback,
          ...(!isConfirmedConnectionBalance(fallback)
            ? { extraConservativePositions: live.balance?.positions }
            : {}),
        };
      }
      return {
        conn: live,
        ...(!isConfirmedConnectionBalance(live)
          ? { extraConservativePositions: fallback.balance?.positions }
          : {}),
      };
    }
    // R4-m1: 한쪽 이상 시각 근거가 불완전해 최신성 우열을 단정할 수 없으면
    // live를 기본으로 유지하되 두 스냅샷의 포지션을 보수적(더 큰 노출)으로 병합한다.
    const base = live.balance !== undefined ? live : fallback;
    const other = base === live ? fallback : live;
    return {
      conn: base,
      extraConservativePositions: other.balance?.positions,
    };
  }

  /**
   * 정책 또는 전역 위험 한도(`maxPositionAmount`, `maxOrderAmount`, `minCashReservePct`, `maxPositions` 등) 변경 시
   * 이미 생성된 당일 `SignalBook`의 종목별 `exposureRoom`·`allocatedBudget`을 `allocateSignalBookBudgets` 공통 로직으로 재산출한다.
   * - M1·R3-1: 로컬 포지션과 최신 계좌 잔고를 `mergeHoldingsForReclamp`로 보수 병합하며,
   *   `prevClose`는 후보의 대체 `lastClose`가 아닌 실제 저장 확정 일봉(`loadConfirmedPriorBars`)에서만 조회한다.
   * - R3-4: `isConfirmedConnectionBalance`로 오류·미완료 캐시 잔고를 미확정(`balanceConfirmed: false`)으로 전달한다.
   */
  private buildReclampOptions(
    account: string,
    day: string,
    _existingBook: PaperAutopilotSignalBook,
    policy: PaperAutopilotPolicy,
    connectionOverride?: ConnectionState,
  ) {
    const state = this.store.read();
    const master = this.store.masterData();
    const masterMap = new Map(master.instruments.map((i) => [i.code, i]));
    const seedMap = new Map(state.instruments.map((i) => [i.code, i]));
    const resolveKind = (code: string): 'stock' | 'etf' => {
      const m = masterMap.get(code);
      if (m) return m.kind;
      const s = seedMap.get(code);
      if (s?.market === 'ETF') return 'etf';
      return 'stock';
    };
    const resolveSector = (code: string): string | undefined =>
      masterMap.get(code)?.sector ?? seedMap.get(code)?.sector;

    // R3-1: 후보의 lastClose는 봉 부재 시 대체 가격(예: 10,000원)일 수 있으므로
    // 확정 직전 종가는 반드시 저장된 확정 일봉(loadConfirmedPriorBars)에서만 조회한다.
    let cachedPriorBars: Map<string, { close: number }[]> | null = null;
    const resolvePrevClose = (code: string): number | undefined => {
      if (cachedPriorBars === null) {
        cachedPriorBars = loadConfirmedPriorBars(this.store, day.replaceAll('-', ''));
      }
      return cachedPriorBars.get(code)?.at(-1)?.close;
    };

    const heldPositions = this.store.autopilotPositions(account);
    const { conn, extraConservativePositions } = this.selectLatestConnectionForReclamp(connectionOverride);
    const connBalance = conn.balance;
    const accountBalanceConfirmed = isConfirmedConnectionBalance(conn);

    // R5-M2: local·live·fallback 세 출처 포지션을 어느 기록도 버리지 않고 독립 평가해 보수 병합한다.
    // - 유효 단가가 있는 출처들의 확정 노출 최댓값(maxValuedExposure) 및 maxQty*bestUnitPrice 하한을 보장한다.
    // - qty > 0인데 유효 단가를 구하지 못한 출처가 1건이라도 존재하면 unvalued: true를 OR로 영구 보존한다.
    const baseHoldings = mergeHoldingsForReclamp({
      localPositions: heldPositions,
      accountPositions: connBalance?.positions,
      accountBalanceConfirmed,
      resolveKind,
      resolvePrevClose,
    });
    const baseByCode = new Map(baseHoldings.map((h) => [h.code, h]));

    interface ThreeSourceAggregate {
      maxValuedExposure: number;
      maxQty: number;
      bestUnitPrice: number;
      hasUnvaluedSource: boolean;
      isEtf: boolean;
    }
    const aggByCode = new Map<string, ThreeSourceAggregate>();
    const observeSourcePos = (pos: {
      code: string;
      qty: number;
      kind?: 'stock' | 'etf';
      currentPrice?: number | null;
      averagePrice?: number | null;
    }) => {
      if (pos.qty <= 0 || !/^\d{6}$/.test(pos.code)) return;
      const prevClose = resolvePrevClose(pos.code);
      const unitPrice = resolvePositionValuationPrice({
        currentPrice: pos.currentPrice,
        prevClose,
        avgPrice: pos.averagePrice,
      });
      const isEtf = pos.kind === 'etf' || resolveKind(pos.code) === 'etf';
      const cur = aggByCode.get(pos.code) ?? {
        maxValuedExposure: 0,
        maxQty: 0,
        bestUnitPrice: 0,
        hasUnvaluedSource: false,
        isEtf: false,
      };
      cur.maxQty = Math.max(cur.maxQty, pos.qty);
      cur.isEtf = cur.isEtf || isEtf;
      if (unitPrice > 0) {
        cur.maxValuedExposure = Math.max(cur.maxValuedExposure, pos.qty * unitPrice);
        cur.bestUnitPrice = Math.max(cur.bestUnitPrice, unitPrice);
      } else {
        cur.hasUnvaluedSource = true;
      }
      aggByCode.set(pos.code, cur);
    };

    for (const p of heldPositions) {
      observeSourcePos(p);
    }
    for (const p of connBalance?.positions ?? []) {
      observeSourcePos({
        code: p.code,
        qty: p.qty,
        currentPrice: p.price,
        averagePrice: p.average,
      });
    }
    for (const p of extraConservativePositions ?? []) {
      observeSourcePos({
        code: p.code,
        qty: p.qty,
        currentPrice: p.price,
        averagePrice: p.average,
      });
    }

    const holdings = [...new Set([...baseByCode.keys(), ...aggByCode.keys()])]
      .sort((a, b) => a.localeCompare(b))
      .map((code) => {
        const base = baseByCode.get(code);
        const agg = aggByCode.get(code);
        const valuedFloor = agg
          ? Math.max(
              agg.maxValuedExposure,
              agg.bestUnitPrice > 0 ? agg.maxQty * agg.bestUnitPrice : 0,
            )
          : 0;
        const value = Math.max(base?.value ?? 0, valuedFloor);
        const unvalued = Boolean(base?.unvalued) || Boolean(agg?.hasUnvaluedSource);
        const kind: 'stock' | 'etf' =
          base?.kind === 'etf' || agg?.isEtf || resolveKind(code) === 'etf' ? 'etf' : 'stock';
        return {
          code,
          value,
          kind,
          slotExempt: base?.slotExempt ?? false,
          ...(unvalued ? { unvalued: true } : {}),
        };
      });

    return {
      policy,
      risk: state.risk,
      holdings,
      totalEquity: connBalance?.totalEquity ?? null,
      // item:570 PR-A2 설계 B: 단일 가용현금 헬퍼(settlementCash 우선 · 음수 0 클램프 · 누락 시 D+0 보수 폴백)
      availableCash: connBalance ? resolveAutopilotTradableCash(connBalance) : null,
      balanceConfirmed: accountBalanceConfirmed,
      resolveSector,
      resolveKind,
    };
  }

  private reclampSignalBookForPolicy(
    account: string,
    day: string,
    policy: PaperAutopilotPolicy,
    nowIso: string,
  ): PaperAutopilotSignalBook | null {
    const existing = this.store.autopilotSignalBook(account, day);
    if (!existing) return null;
    const nextBook = reclampSignalBook(
      existing.book,
      this.buildReclampOptions(account, day, existing.book, policy),
    );
    this.store.saveAutopilotSignalBook(account, day, existing.inputsHash, nextBook, nowIso);
    return nextBook;
  }

  /**
   * 장중 `live_ws`/`connecting` 상태에서 `reclampSignalBook`(`selectSignalBookSubscribedCodes`: 보유 종목 최우선 →
   * 예산 배정 활성 후보 점수순, `MAX_AUTOPILOT_WS_SUBSCRIPTIONS = 18` 상한)으로 `subscribedCodes` 집합이
   * 실제 변경된 경우에만 최소 침습으로 WS 재구독을 트리거한다(`#441 Minor 3` · `Nit`).
   * - 동일 구독 집합 내 순서 변경만 발생한 경우에는 기존 소켓과 신선 틱 상태를 그대로 보존한다.
   * - 연속 정책·위험 한도 변경 시 single-flight 병합 큐(`wsResubscribeInFlight` + `pendingWsResubscribe`)로 직렬화하여
   *   `issueApprovalKey` 이중 발급 및 역순 덮어쓰기를 방지하고, 재구독 진행 중에는 `phase = 'arming'`을 표기한다.
   * - 구독 집합이 빈 집합(`0종목`)이 되어 `stopAutopilot`을 호출한 직후에도 무장 유지 중이면 즉시 `reserveAutopilot`을 재획득해
   *   `owner = null` 공백 구간의 외부 세션 탈취를 차단하고 후속 후보 승격 시 원활히 재연결한다.
   */
  private resubscribeWsIfSubscribedSetChanged(
    day: string,
    nextSubscribedCodes: readonly string[],
  ): void {
    if (
      this.dedicatedRun ||
      !this.armed ||
      this.protectiveOnlyLatch ||
      this.phase === 'halted' ||
      (this.wsMode !== 'live_ws' &&
        this.wsMode !== 'connecting' &&
        !this.wsResubscribeInFlight &&
        !this.wsEstablishInFlight)
    ) {
      return;
    }
    const nowMs = this.now();
    if (seoulDay(nowMs) !== day || !this.isWithinRegularSession(day, nowMs)) {
      return;
    }
    if (!this.realtime.configuredHtsId()) {
      return;
    }
    const nextUnique = [...new Set(nextSubscribedCodes)].slice(0, MAX_AUTOPILOT_WS_SUBSCRIPTIONS);
    const expectedGen = this.armGeneration;
    if (this.wsResubscribeInFlight || this.wsEstablishInFlight) {
      this.pendingWsResubscribe = { day, codes: nextUnique, expectedGen };
      return;
    }
    const currentSet = new Set(this.realtime.autopilotSubscribedCodes());
    if (
      currentSet.size === nextUnique.length &&
      nextUnique.every((code) => currentSet.has(code))
    ) {
      return;
    }
    this.wsResubscribeInFlight = true;
    this.pendingWsResubscribe = { day, codes: nextUnique, expectedGen };
    void this.drainPendingWsResubscribe();
  }

  private async drainPendingWsResubscribe(): Promise<void> {
    try {
      while (this.pendingWsResubscribe !== null) {
        const nextReq = this.pendingWsResubscribe;
        this.pendingWsResubscribe = null;
        if (
          this.dedicatedRun ||
          !this.armed ||
          this.protectiveOnlyLatch ||
          this.phase === 'halted' ||
          nextReq.expectedGen !== this.armGeneration
        ) {
          return;
        }
        const nowMs = this.now();
        if (seoulDay(nowMs) !== nextReq.day || !this.isWithinRegularSession(nextReq.day, nowMs)) {
          return;
        }
        const currentSet = new Set(this.realtime.autopilotSubscribedCodes());
        if (
          currentSet.size === nextReq.codes.length &&
          nextReq.codes.every((code) => currentSet.has(code))
        ) {
          continue;
        }
        if (nextReq.codes.length === 0) {
          ++this.wsEstablishSeq;
          if (currentSet.size > 0 || this.realtime.socketOwner() === 'autopilot') {
            this.realtime.stopAutopilot(nextReq.expectedGen);
          }
          try {
            this.realtime.reserveAutopilot(nextReq.expectedGen);
          } catch (reserveErr) {
            const reserveDetail =
              reserveErr instanceof Error
                ? reserveErr.message
                : '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패';
            this.enterDefenseOnly(reserveDetail);
            this.handleSupervisorError(reserveErr, '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패');
            return;
          }
        } else if (!this.protectiveOnlyLatch && this.phase === 'live_ws') {
          this.phase = 'arming';
        }
        try {
          await this.tryEstablishWsOrFallback(nextReq.day, nextReq.codes, nextReq.expectedGen);
        } catch (err) {
          this.handleSupervisorError(err, 'SignalBook 재클램프 WS 재구독 예외');
        }
      }
    } finally {
      this.wsResubscribeInFlight = false;
    }
  }

  /**
   * 당일(`dayCompact`) 활성 원장(`paperOrders`)과 당일 아카이브(`archivedPaperOrdersByTradeDate`)만 `requestId` 기준으로 병합한다(`#455 Minor-3`).
   * - 과거 거래일 아카이브 전량을 `JSON.parse`하지 않아 장기 누적 시 CPU·GC 부담을 해소한다.
   * - 당일 대량 주문으로 `rotateSettledPaperOrders`가 당일 종결 주문을 아카이브한 경우에도 누락 없이 조회한다.
   * - 테스트에서 `store.paperOrders` 또는 `store.paperOrdersAll` 인스턴스 메서드를 스텁한 경우에도 스텁 계약을 보존한다.
   */
  private readTodayLocalPaperOrders(dayCompact: string): PaperOrder[] {
    const byReq = new Map<string, PaperOrder>();
    for (const o of this.store.paperOrders()) {
      if (o.tradeDate === dayCompact) {
        byReq.set(o.requestId, o);
      }
    }
    const useCustomAllStub =
      Object.hasOwn(this.store, 'paperOrdersAll') ||
      typeof this.store.archivedPaperOrdersByTradeDate !== 'function';
    const archivedToday = useCustomAllStub
      ? this.store.paperOrdersAll().filter((o) => o.tradeDate === dayCompact)
      : this.store.archivedPaperOrdersByTradeDate(dayCompact);
    for (const o of archivedToday) {
      if (o.tradeDate === dayCompact && !byReq.has(o.requestId)) {
        byReq.set(o.requestId, o);
      }
    }
    return [...byReq.values()];
  }

  /**
   * 당일(`dayCompact`) 로컬·브로커 주문을 `${tradeDate}:${normOrg}:${normBrokerId}` 복합 키(`orgn_odno` 정정·취소 연쇄 포함)로
   * 정규화 대조하여 종목별 당일 매수·매도 체결 수량, 미체결 예약액, 당일 체결 매수액을 일관 산출한다.
   */
  private summarizeTodayOrderLedger(
    account: string,
    dayCompact: string,
    brokerOrders?: readonly BrokerOrder[],
    options?: { maxOrderStartMs?: number },
  ): {
    openOrders: OpenBuyReserveOrder[];
    knownMarketBuyReserves: Map<string, number>;
    pendingBuyCodes: Set<string>;
    pendingBuyReserved: number | null;
    todayBuyFilledByCode: Map<string, number>;
    todaySellFilledByCode: Map<string, number>;
    latestFilledOrderStartMs: number;
    todayFilledBuyAmount: number | null;
  } {
    const normId = (v: string | undefined): string => (v ?? '').trim().replace(/^0+(?=\d)/, '');
    const parseBrokerOrderStartMs = (row: BrokerOrder): number => {
      if (
        !row.orderTime ||
        !/^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(row.orderTime) ||
        !/^\d{8}$/.test(row.date)
      ) {
        return Number.NaN;
      }
      return Date.parse(
        `${row.date.slice(0, 4)}-${row.date.slice(4, 6)}-${row.date.slice(6, 8)}T${row.orderTime.slice(0, 2)}:${row.orderTime.slice(2, 4)}:${row.orderTime.slice(4, 6)}+09:00`,
      );
    };
    const maxOrderStartMs = options?.maxOrderStartMs;
    const isStartedAfterCutoff = (startMs: number): boolean =>
      maxOrderStartMs !== undefined &&
      Number.isFinite(maxOrderStartMs) &&
      Number.isFinite(startMs) &&
      startMs > maxOrderStartMs;

    const todayLocalOrders = this.readTodayLocalPaperOrders(dayCompact).filter((o) => !o.notSent);
    const todayBrokerOrders = (brokerOrders ?? []).filter((o) => o.date === dayCompact);
    const localLinkedByComposite = resolveLocalLinkedBrokerOrderMap(
      todayLocalOrders,
      todayBrokerOrders,
    );
    const linkedBrokerRowsByReq = new Map<string, BrokerOrder[]>();
    for (const row of todayBrokerOrders) {
      const linked = localLinkedByComposite.get(brokerOrderCompositeKey(row));
      if (!linked) continue;
      const list = linkedBrokerRowsByReq.get(linked.requestId) ?? [];
      list.push(row);
      linkedBrokerRowsByReq.set(linked.requestId, list);
    }

    const claimsByReq = this.store.autopilotClaimsByRequestId(account);
    const knownMarketBuyReserves = new Map<string, number>();
    const openOrders: OpenBuyReserveOrder[] = [];
    const pendingBuyCodes = new Set<string>();

    // Major-2: 당일(dayCompact) 로컬 미체결 매수만 수집하고, 복합 키로 예약액을 격리한다.
    for (const o of todayLocalOrders) {
      if (o.side !== 'buy' || o.status !== 'accepted' || o.remaining <= 0) continue;
      const hasBrokerId = Boolean(o.brokerId && o.brokerId.trim().length > 0);
      const localKey = hasBrokerId
        ? `${o.tradeDate}:${normId(o.organization)}:${normId(o.brokerId)}`
        : `req:${o.requestId}`;
      const claim = claimsByReq.get(o.requestId);
      if (claim && claim.reservedAmount > 0) {
        const proportional = Math.ceil(
          claim.reservedAmount * (o.remaining / Math.max(1, o.qty)),
        );
        knownMarketBuyReserves.set(localKey, proportional);
      }
      openOrders.push({
        brokerId: localKey,
        side: 'buy',
        price: o.price,
        remaining: o.remaining,
        cancelled: false,
      });
      pendingBuyCodes.add(o.code);
    }

    // Major-2: 당일(dayCompact) 브로커 미체결 중 복합 키 로컬 매칭되지 않은 외부 주문만 수집한다(과거 14일 만료 행 완전 배제).
    for (const row of todayBrokerOrders) {
      if (row.side !== 'buy' || row.remaining <= 0 || row.cancelled) continue;
      const comp = brokerOrderCompositeKey(row);
      if (localLinkedByComposite.has(comp)) continue;
      openOrders.push({
        brokerId: `ext:${comp}`,
        side: 'buy',
        price: row.price,
        remaining: row.remaining,
        cancelled: false,
      });
      pendingBuyCodes.add(row.code);
    }
    const pendingBuyReserved = computeOpenBuyReserve(openOrders, knownMarketBuyReserves);

    const todayBuyFilledByCode = new Map<string, number>();
    const todaySellFilledByCode = new Map<string, number>();
    let latestFilledOrderStartMs = Number.NaN;
    const recordStartMs = (ms: number) => {
      if (!Number.isFinite(ms)) return;
      latestFilledOrderStartMs = Number.isFinite(latestFilledOrderStartMs)
        ? Math.max(latestFilledOrderStartMs, ms)
        : ms;
    };

    for (const o of todayLocalOrders) {
      const localCreatedMs = Date.parse(o.createdAt);
      if (isStartedAfterCutoff(localCreatedMs)) continue;
      const linkedRows = (linkedBrokerRowsByReq.get(o.requestId) ?? []).filter(
        (r) => !isStartedAfterCutoff(parseBrokerOrderStartMs(r)),
      );
      const linkedFilledSum = linkedRows.reduce(
        (sum, r) => sum + Math.max(0, Math.floor(r.filled)),
        0,
      );
      const effFilled = Math.max(0, Math.floor(o.filled), linkedFilledSum);
      if (effFilled <= 0) continue;
      if (o.side === 'buy') {
        todayBuyFilledByCode.set(o.code, (todayBuyFilledByCode.get(o.code) ?? 0) + effFilled);
      } else {
        todaySellFilledByCode.set(o.code, (todaySellFilledByCode.get(o.code) ?? 0) + effFilled);
      }
      recordStartMs(localCreatedMs);
      for (const r of linkedRows) {
        if (r.filled > 0) recordStartMs(parseBrokerOrderStartMs(r));
      }
    }
    for (const row of todayBrokerOrders) {
      if (localLinkedByComposite.has(brokerOrderCompositeKey(row))) continue;
      const rowStartMs = parseBrokerOrderStartMs(row);
      if (isStartedAfterCutoff(rowStartMs)) continue;
      const effFilled = Math.max(0, Math.floor(row.filled));
      if (effFilled <= 0) continue;
      if (row.side === 'buy') {
        todayBuyFilledByCode.set(row.code, (todayBuyFilledByCode.get(row.code) ?? 0) + effFilled);
      } else {
        todaySellFilledByCode.set(row.code, (todaySellFilledByCode.get(row.code) ?? 0) + effFilled);
      }
      recordStartMs(rowStartMs);
    }

    const dedupBuyFillInputs = [
      ...todayLocalOrders
        .filter((o) => o.side === 'buy' && o.filled > 0)
        .map((o) => {
          const claim = claimsByReq.get(o.requestId);
          const marketFallback =
            o.price <= 0 && o.fillAmount === undefined && claim && claim.reservedAmount > 0
              ? Math.ceil(claim.reservedAmount * (o.filled / Math.max(1, o.qty)))
              : undefined;
          return {
            side: o.side,
            filled: o.filled,
            price: o.price,
            ...(o.fillAmount !== undefined
              ? { fillAmount: o.fillAmount }
              : marketFallback !== undefined
                ? { fillAmount: marketFallback }
                : {}),
          };
        }),
      ...todayBrokerOrders
        .filter(
          (row) =>
            row.side === 'buy' &&
            row.filled > 0 &&
            !localLinkedByComposite.has(brokerOrderCompositeKey(row)),
        )
        .map((row) => ({
          side: row.side,
          filled: row.filled,
          price: row.price,
          ...(row.fillAmount !== undefined ? { fillAmount: row.fillAmount } : {}),
          ...(row.avgFillPrice !== undefined ? { avgFillPrice: row.avgFillPrice } : {}),
        })),
    ];
    const brokerBuyFillInputs = todayBrokerOrders
      .filter((row) => row.side === 'buy' && row.filled > 0)
      .map((row) => {
        const linked = localLinkedByComposite.get(brokerOrderCompositeKey(row));
        const claim = linked ? claimsByReq.get(linked.requestId) : undefined;
        const marketFallback =
          row.price <= 0 &&
          row.fillAmount === undefined &&
          row.avgFillPrice === undefined &&
          claim &&
          claim.reservedAmount > 0 &&
          linked
            ? Math.ceil(claim.reservedAmount * (row.filled / Math.max(1, linked.qty)))
            : undefined;
        return {
          side: row.side,
          filled: row.filled,
          price: row.price,
          ...(row.fillAmount !== undefined
            ? { fillAmount: row.fillAmount }
            : marketFallback !== undefined
              ? { fillAmount: marketFallback }
              : {}),
          ...(row.avgFillPrice !== undefined ? { avgFillPrice: row.avgFillPrice } : {}),
        };
      });
    const dedupFilled = computeFilledBuyAmount(dedupBuyFillInputs);
    const brokerFilled = computeFilledBuyAmount(brokerBuyFillInputs);
    const todayFilledBuyAmount =
      dedupFilled === null || brokerFilled === null ? null : Math.max(dedupFilled, brokerFilled);

    return {
      openOrders,
      knownMarketBuyReserves,
      pendingBuyCodes,
      pendingBuyReserved,
      todayBuyFilledByCode,
      todaySellFilledByCode,
      latestFilledOrderStartMs,
      todayFilledBuyAmount,
    };
  }

  /**
   * `(account, day)` 기준 시초/무장 시점의 확정 보유 수량 및 선행 당일 체결 수량을 기록한다(`Major-1`).
   */
  private recordOpeningHoldingsSnapshot(
    account: string,
    day: string,
    connection: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
    isPreOpen = false,
  ): void {
    if (!connection.balance || !isConfirmedConnectionBalance(connection)) return;
    const key = `${account}:${day}`;
    const existing = this.openingHoldingsByAccountDay.get(key);
    if (existing && (existing.preOpenVerified || !isPreOpen)) return;

    const dayCompact = day.replaceAll('-', '');
    // #455 Nit-3: 장중 수동 무장(!isPreOpen) 시 balance 조회 시각(armBalanceTs) 이후에 발주·체결되어 dailyOrders에만 포착된 주문을
    // armBuy/armSell 역산에서 제외해 balance↔dailyOrders 사이 좁은 경합 구간의 시초 보유량 왜곡을 방지한다.
    const armBalanceTs = !isPreOpen ? this.connectionTimestampMs(connection) : Number.NaN;
    const ledger = this.summarizeTodayOrderLedger(
      account,
      dayCompact,
      brokerOrders,
      Number.isFinite(armBalanceTs) ? { maxOrderStartMs: armBalanceTs } : undefined,
    );
    const heldByCode = new Map<string, number>();
    for (const pos of connection.balance.positions) {
      if (pos.qty > 0 && /^\d{6}$/.test(pos.code)) {
        heldByCode.set(pos.code, Math.max(0, Math.floor(pos.qty)));
      }
    }
    const openingSettlementCash =
      isPreOpen &&
      connection.balance.settlementCash !== undefined &&
      Number.isFinite(connection.balance.settlementCash)
        ? connection.balance.settlementCash
        : null;
    const openingTotalEquity =
      isPreOpen &&
      Number.isFinite(connection.balance.totalEquity) &&
      connection.balance.totalEquity > 0
        ? connection.balance.totalEquity
        : null;
    if (this.openingHoldingsByAccountDay.size >= 16 && !this.openingHoldingsByAccountDay.has(key)) {
      const oldestKey = this.openingHoldingsByAccountDay.keys().next().value;
      if (oldestKey !== undefined) this.openingHoldingsByAccountDay.delete(oldestKey);
    }
    this.openingHoldingsByAccountDay.set(key, {
      preOpenVerified: isPreOpen,
      heldByCode,
      armBuyFilledByCode: ledger.todayBuyFilledByCode,
      armSellFilledByCode: ledger.todaySellFilledByCode,
      openingSettlementCash,
      openingTotalEquity,
    });
  }

  /**
   * item:570 PR-A2 설계 C + Nit-1 + `#455 Minor-3`: 당일 미처리 종료(전량 체결·잔량 취소·사후 거래소 거부) 자율 매수 주문과
   * 진행 중(부분 체결·전송 중·불명) 매수 주문 여부를 수집한다.
   * - 미결 주문은 절대 아카이브 회전되지 않으므로 활성 원장(`paperOrders`)만 먼저 확인하고,
   *   미처리 당일 매수 청구(`autopilotDayClaimedRequestIds`) 중 활성 원장에 없는 `requestId`가 있을 때만
   *   `paper_orders_archive`의 `UNIQUE(request_id)` 단건 조회(`findPaperOrder`)로 지연 병합해 매 잔고 관측 시 아카이브 전량 파싱을 제거한다.
   */
  private collectSettlementReallocTriggers(
    account: string,
    day: string,
  ): { inProgress: boolean; triggers: PaperOrder[] } {
    const dayCompact = day.replaceAll('-', '');
    const activeTodayOrders = this.store.paperOrders().filter((o) => o.tradeDate === dayCompact);
    const inProgress = activeTodayOrders.some(
      (o) => o.side === 'buy' && ['sending', 'partial', 'unknown'].includes(o.status),
    );
    if (inProgress) {
      return { inProgress: true, triggers: [] };
    }
    const claimsByReq = this.store.autopilotClaimsByRequestId(account);
    const todayByReq = new Map<string, PaperOrder>();
    for (const o of activeTodayOrders) {
      todayByReq.set(o.requestId, o);
    }
    if (Object.hasOwn(this.store, 'paperOrdersAll')) {
      for (const o of this.store.paperOrdersAll()) {
        if (o.tradeDate === dayCompact && !todayByReq.has(o.requestId)) {
          todayByReq.set(o.requestId, o);
        }
      }
    } else {
      const dayClaimReqIds = this.store.autopilotDayClaimedRequestIds(account, day);
      for (const reqId of dayClaimReqIds) {
        if (
          todayByReq.has(reqId) ||
          this.settlementReallocDoneKeys.has(`${account}:${day}:${reqId}`) ||
          claimsByReq.get(reqId)?.side !== 'buy'
        ) {
          continue;
        }
        const archived = this.store.findPaperOrder(reqId);
        if (archived && archived.tradeDate === dayCompact) {
          todayByReq.set(reqId, archived);
        }
      }
    }
    const triggers = [...todayByReq.values()].filter(
      (o) =>
        o.side === 'buy' &&
        !o.notSent &&
        (o.status === 'filled' || o.status === 'cancelled' || o.status === 'rejected') &&
        claimsByReq.get(o.requestId)?.side === 'buy' &&
        !this.settlementReallocDoneKeys.has(`${account}:${day}:${o.requestId}`),
    );
    return { inProgress: false, triggers };
  }

  /**
   * Minor-1: `settlementReallocQueued` 대기 중 후속 대조가 도착했을 때 최신 잔고와 브로커 주문 스냅샷을 무손실 병합한다.
   */
  private mergePendingSettlementReallocInput(
    account: string,
    day: string,
    connection: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
  ): void {
    const prev = this.pendingSettlementReallocInput;
    if (!prev || prev.account !== account || prev.day !== day) {
      this.pendingSettlementReallocInput = { account, day, connection, brokerOrders };
      return;
    }
    const prevTs = this.connectionTimestampMs(prev.connection);
    const nextTs = this.connectionTimestampMs(connection);
    const latestConnection =
      Number.isFinite(prevTs) && Number.isFinite(nextTs)
        ? nextTs >= prevTs
          ? connection
          : prev.connection
        : connection.balance !== undefined
          ? connection
          : prev.connection;
    const mergedBrokerOrders =
      prev.brokerOrders !== undefined && brokerOrders !== undefined
        ? mergeBrokerOrderSnapshots(prev.brokerOrders, brokerOrders)
        : (brokerOrders ?? prev.brokerOrders);
    this.pendingSettlementReallocInput = {
      account,
      day,
      connection: latestConnection,
      brokerOrders: mergedBrokerOrders,
    };
  }

  /**
   * item:570 PR-A2 설계 C + Minor-1: 체결 종료 확정 시점에만 `this.queue` 단일 직렬 큐에 재배분 작업을 1건 적재하되,
   * 큐 실행 전 도착한 후속 `connection`·`brokerOrders` 스냅샷을 최신 상태로 병합 보존한다.
   */
  private scheduleSettlementReallocation(
    day: string,
    connection: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
  ): void {
    if (this.dedicatedRun || !this.armed || this.activeDay !== day) {
      return;
    }
    const account = this.accountKey();
    if (account === 'unconfigured') return;
    if (this.settlementReallocQueued) {
      this.mergePendingSettlementReallocInput(account, day, connection, brokerOrders);
      return;
    }
    const { inProgress, triggers } = this.collectSettlementReallocTriggers(account, day);
    if (inProgress || triggers.length === 0) return;
    const expectedGen = this.armGeneration;
    this.settlementReallocQueued = true;
    this.mergePendingSettlementReallocInput(account, day, connection, brokerOrders);
    void this.queue
      .enqueue(2, async () => {
        const input = this.pendingSettlementReallocInput;
        this.pendingSettlementReallocInput = null;
        this.settlementReallocQueued = false;
        if (!this.armed || expectedGen !== this.armGeneration || !input) return;
        this.runSettlementReallocation(
          input.account,
          input.day,
          input.connection,
          input.brokerOrders,
        );
      })
      .catch(() => {
        this.pendingSettlementReallocInput = null;
        this.settlementReallocQueued = false;
      });
  }

  /**
   * item:570 PR-A2 설계 C: 체결 종료 확정 후 미사용 잔여 예산을 차순위 후보에 재배분한다.
   * 반드시 `this.queue` 직렬 큐 내부에서 호출되며, 종료 주문 `requestId` 기준 1회 멱등 실행한다.
   * 커밋은 위험 세대(`appliedRiskRevision`·ABA) 가드와 `commitSignalBookWithRiskGuard`를 통과해야 한다.
   */
  private runSettlementReallocation(
    account: string,
    day: string,
    connectionHint?: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
  ): SettlementReallocationRun {
    if (this.dedicatedRun || !this.armed || this.activeDay !== day) {
      return { status: 'skipped_not_armed', reason: '자율 운용 비가동 상태', triggerRequestIds: [] };
    }
    const { inProgress, triggers } = this.collectSettlementReallocTriggers(account, day);
    if (inProgress) {
      return {
        status: 'skipped_in_progress',
        reason: '부분 체결·전송 중·응답 불명 매수 주문이 있어 체결 종료 확정 전 재배분을 보류합니다.',
        triggerRequestIds: [],
      };
    }
    if (triggers.length === 0) {
      return { status: 'skipped_no_trigger', reason: '미처리 체결 종료 자율 매수 주문 없음', triggerRequestIds: [] };
    }
    const triggerRequestIds = triggers.map((o) => o.requestId);
    const markDone = () => {
      for (const id of triggerRequestIds) this.settlementReallocDoneKeys.add(`${account}:${day}:${id}`);
    };

    // 위험 세대 ABA 가드: 관측 세대·반영 세대·시그니처가 계획 시점과 모두 일치할 때만 커밋한다.
    const plannedObs = this.observeCurrentRisk();
    const plannedAppliedRev = this.appliedRiskRevision;
    const riskGenerationCurrent = (): boolean => {
      const obs = this.observeCurrentRisk();
      return (
        obs.observedRev === plannedObs.observedRev &&
        obs.sig === plannedObs.sig &&
        this.appliedRiskRevision === plannedAppliedRev &&
        this.appliedRiskRevision === obs.observedRev &&
        (this.appliedRiskSig === null || this.appliedRiskSig === obs.sig)
      );
    };
    if (!riskGenerationCurrent()) {
      return {
        status: 'rejected_risk_generation',
        reason: '위험 한도 세대 미반영 또는 ABA 경합으로 체결 정산 재배분 커밋을 거부합니다.',
        triggerRequestIds,
      };
    }

    const existing = this.store.autopilotSignalBook(account, day);
    if (!existing) {
      return { status: 'skipped_no_book', reason: '당일 SignalBook 없음', triggerRequestIds };
    }
    const cfg = this.store.autopilotConfig();
    const { conn } = this.selectLatestConnectionForReclamp(connectionHint);
    const reclampOpts = this.buildReclampOptions(account, day, existing.book, cfg.policy, connectionHint);
    const balance = conn.balance;
    const dayCompact = day.replaceAll('-', '');

    const heldCodes = new Set(reclampOpts.holdings.map((h) => h.code));
    const entryClaimedCodes = new Set(
      existing.book.candidates
        .filter((cand) =>
          this.store.hasAutopilotClaim(
            computeAutopilotSignalKey({
              account,
              day,
              code: cand.code,
              intent: 'entry',
              signalBucket: `entry:${cand.asOfDate}`,
            }),
          ),
        )
        .map((cand) => cand.code),
    );

    const ledger = this.summarizeTodayOrderLedger(account, dayCompact, brokerOrders);
    const cashSource = resolveAutopilotTradableCashSource(balance);

    // Major-1: 당일 전체 체결 원장(이월/시초 보유 수량 + 당일 매수 체결 합 - 당일 매도 체결 합) 및 관측 시각 기준으로 잔고 반영(stale) 여부를 판정한다.
    const balanceTs = this.connectionTimestampMs(conn);
    const balanceOlderThanFilledOrder =
      Number.isFinite(balanceTs) &&
      Number.isFinite(ledger.latestFilledOrderStartMs) &&
      balanceTs < ledger.latestFilledOrderStartMs;
    const openingSnap = this.openingHoldingsByAccountDay.get(`${account}:${day}`);
    const candHeldByCode = new Map(
      existing.book.candidates.map((c) => [c.code, Math.max(0, Math.floor(c.heldQty))]),
    );
    const balanceQtyByCode = new Map(
      (balance?.positions ?? []).map((p) => [p.code, Math.max(0, Math.floor(p.qty))]),
    );
    const isoToKstCompact = (iso: string): string | null => {
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return null;
      return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
    };
    const todayFilledCodes = new Set<string>([
      ...ledger.todayBuyFilledByCode.keys(),
      ...ledger.todaySellFilledByCode.keys(),
    ]);
    let hasUnreflectedSymbolFill = false;
    for (const code of todayFilledCodes) {
      const todayBuy = ledger.todayBuyFilledByCode.get(code) ?? 0;
      const todaySell = ledger.todaySellFilledByCode.get(code) ?? 0;
      if (todayBuy <= 0 && todaySell <= 0) continue;
      const armHeld = openingSnap?.heldByCode.get(code) ?? 0;
      const armBuy = openingSnap?.armBuyFilledByCode.get(code) ?? 0;
      const armSell = openingSnap?.armSellFilledByCode.get(code) ?? 0;
      const candHeld = candHeldByCode.get(code) ?? 0;
      const ownerRows = this.store.positionOwners(account, code);
      // #455 Nit-3: 당일 타 소유 버킷(예: autopilot 신규 진입)이 추가되더라도 당일 갱신되지 않은 이전 거래일 이월 버킷의 잔여 수량 하한을 보존한다.
      const priorDayOwnerQty = ownerRows.reduce((sum, r) => {
        const d = isoToKstCompact(r.updatedAt);
        return d !== null && d < dayCompact ? sum + Math.max(0, Math.floor(r.qty)) : sum;
      }, 0);
      const baseOpeningQty = openingSnap
        ? Math.max(0, armHeld - armBuy + armSell, candHeld - armBuy + armSell)
        : candHeld;
      const openingQty = Math.max(baseOpeningQty, priorDayOwnerQty);
      const expectedQty = Math.max(0, openingQty + todayBuy - todaySell);
      const actualQty = balanceQtyByCode.get(code) ?? 0;
      const canVerifySellExcess =
        todaySell > 0 &&
        (todayBuy > 0 || armHeld > 0 || candHeld > 0 || priorDayOwnerQty > 0 || (brokerOrders !== undefined && brokerOrders.length > 0));
      if (actualQty < expectedQty || (canVerifySellExcess && actualQty > expectedQty)) {
        hasUnreflectedSymbolFill = true;
        break;
      }
    }
    const settlementStale = balanceOlderThanFilledOrder || hasUnreflectedSymbolFill;
    if (cashSource === 'settlement' && settlementStale) {
      const reason =
        'D+2 가수도정산금 잔고 스냅샷이 당일 전체 체결 내역을 아직 반영하지 않아 최신 잔고 확정 시점까지 재배분을 보류합니다.';
      this.recordThrottledSettlementHoldWarning({
        day,
        status: 'skipped_stale_balance',
        reason,
        triggerRequestIds,
      });
      return {
        status: 'skipped_stale_balance',
        reason,
        triggerRequestIds,
      };
    }

    const result = reallocateSignalBookAfterSettlement(existing.book, {
      policy: cfg.policy,
      risk: reclampOpts.risk,
      holdings: reclampOpts.holdings,
      totalEquity: reclampOpts.totalEquity,
      balanceConfirmed: reclampOpts.balanceConfirmed && balance !== undefined,
      tradableCash: resolveAutopilotTradableCash(balance),
      cashSource,
      settlementStale: false,
      todayFilledBuyAmount: ledger.todayFilledBuyAmount,
      pendingBuyReserved: ledger.pendingBuyReserved,
      heldCodes,
      entryClaimedCodes,
      pendingBuyCodes: ledger.pendingBuyCodes,
      resolveSector: reclampOpts.resolveSector,
      resolveKind: reclampOpts.resolveKind,
    });
    if (!result.ok) {
      this.recordThrottledSettlementHoldWarning({
        day,
        status: 'fail_closed',
        reason: result.reason,
        triggerRequestIds,
      });
      return { status: 'fail_closed', reason: result.reason, triggerRequestIds, result };
    }
    if (!result.changed) {
      markDone();
      return { status: 'no_change', reason: result.reason, triggerRequestIds, result };
    }
    if (!riskGenerationCurrent()) {
      return {
        status: 'rejected_risk_generation',
        reason: '재배분 계산 중 위험 한도 세대 변경(ABA 포함)으로 커밋을 거부합니다.',
        triggerRequestIds,
        result,
      };
    }
    const prevSubscribed = new Set(existing.book.subscribedCodes);
    let saved: PaperAutopilotSignalBook;
    try {
      saved = this.commitSignalBookWithRiskGuard({
        account,
        day,
        candidateBook: result.book,
        buildPolicy: cfg.policy,
        buildStartRiskRev: plannedObs.observedRev,
        connection: conn,
        nowIso: new Date(this.now()).toISOString(),
      });
    } catch (err) {
      return {
        status: 'commit_failed',
        reason: err instanceof Error ? err.message : '체결 정산 재배분 커밋 실패',
        triggerRequestIds,
        result,
      };
    }
    markDone();
    const promotedDetail = saved.candidates
      .filter((c) => result.promotedCodes.includes(c.code))
      .map((c) => `${c.code} ${c.allocatedBudget.toLocaleString('ko-KR')}원`)
      .join(', ');
    this.recordEvent(
      'info',
      'signal_book',
      '체결 정산 잔여 예산 재배분',
      `체결 종료 확정 후 미사용 잔여 예산을 재배분했습니다(가용 풀 ${result.pool.toLocaleString('ko-KR')}원 · 차감 ${result.deduction.toLocaleString('ko-KR')}원 · 잠금 ${result.lockedCodes.join(', ') || '없음'} · 승격 ${promotedDetail || '없음'} · 제외 ${result.excludedCodes.join(', ') || '없음'}).`,
    );
    const nextSubscribed = new Set(saved.subscribedCodes);
    const subscribedChanged =
      prevSubscribed.size !== nextSubscribed.size ||
      [...nextSubscribed].some((code) => !prevSubscribed.has(code));
    if (subscribedChanged) {
      this.resubscribeWsIfSubscribedSetChanged(day, saved.subscribedCodes);
    }
    return {
      status: 'committed',
      reason: result.reason,
      triggerRequestIds,
      result: { ...result, book: saved },
      wsResubscribeRequested: subscribedChanged,
    };
  }

  /**
   * M3·R3-2·R3-3: `arm`/`roll`에서 비동기 `buildAutopilotSignalBook` 완료 직후 저장 직전까지
   * 최신 계좌 잔고(`this.kis.connection()`)·로컬 포지션·위험 한도·정책을 재조회해 동기 재클램프(최대 3회)하고
   * `observedRiskRevision` 일치 구간에서만 커밋해 선행 완료된 `onRiskUpdated`·최신 잔고 축소를 절대 덮어쓰지 않는다.
   */
  private commitSignalBookWithRiskGuard(params: {
    account: string;
    day: string;
    candidateBook: PaperAutopilotSignalBook;
    buildPolicy: PaperAutopilotPolicy;
    buildStartRiskRev: number;
    connection: ConnectionState;
    nowIso: string;
  }): PaperAutopilotSignalBook {
    const MAX_COMMIT_ATTEMPTS = 3;
    let lastError: unknown = null;
    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt++) {
      const obs = this.observeCurrentRisk();
      const latestCfg = this.store.autopilotConfig();
      const latestExisting = this.store.autopilotSignalBook(params.account, params.day);
      const policyChanged =
        latestCfg.policy.buyOrderMode !== params.buildPolicy.buyOrderMode ||
        latestCfg.policy.maxOrderAmount !== params.buildPolicy.maxOrderAmount ||
        latestCfg.policy.maxPositionAmount !== params.buildPolicy.maxPositionAmount ||
        latestCfg.policy.maxPositions !== params.buildPolicy.maxPositions ||
        latestCfg.policy.minCashReservePct !== params.buildPolicy.minCashReservePct;
      const riskChanged = obs.observedRev !== params.buildStartRiskRev;

      // R3-2: 옛 params.connection에 의존하지 않고 저장 직전 최신 계좌 잔고·로컬 포지션·위험 한도로 항상 동기 재클램프
      const reclampOpts = this.buildReclampOptions(
        params.account,
        params.day,
        params.candidateBook,
        latestCfg.policy,
        params.connection,
      );
      let bookToSave = reclampSignalBook(params.candidateBook, reclampOpts);

      // R4-M1·R5-M1: 잔고 미확정(오류/미완료 캐시) 상태에서는 당일 기존 영속 신호북 유무와 무관하게
      // 이전 영속 후보 맵(없으면 빈 맵)과 대조해 기존 후보는 최근 영속 budget·exposureRoom을 하향 상한으로 적용하고,
      // 기존 저장본에 없던 신규 후보(당일 첫 저장 포함)는 budget·exposureRoom을 모두 0으로 제한한다.
      if (!reclampOpts.balanceConfirmed) {
        const existingByCode = new Map(
          (latestExisting?.book.candidates ?? []).map((c) => [c.code, c]),
        );
        bookToSave = {
          ...bookToSave,
          candidates: bookToSave.candidates.map((cand) => {
            const prev = existingByCode.get(cand.code);
            if (!prev) {
              return { ...cand, exposureRoom: 0, allocatedBudget: 0 };
            }
            return {
              ...cand,
              exposureRoom: Math.min(cand.exposureRoom, prev.exposureRoom),
              allocatedBudget: Math.min(cand.allocatedBudget, prev.allocatedBudget),
            };
          }),
        };
      }

      const sameBudgetAsExisting =
        latestExisting !== null &&
        latestExisting.inputsHash === bookToSave.inputsHash &&
        latestExisting.book.subscribedCodes.length === bookToSave.subscribedCodes.length &&
        latestExisting.book.subscribedCodes.every(
          (code, idx) => code === bookToSave.subscribedCodes[idx],
        ) &&
        latestExisting.book.candidates.length === bookToSave.candidates.length &&
        latestExisting.book.candidates.every(
          (c, idx) =>
            c.code === bookToSave.candidates[idx].code &&
            c.allocatedBudget === bookToSave.candidates[idx].allocatedBudget &&
            c.exposureRoom === bookToSave.candidates[idx].exposureRoom,
        );
      const canReuseExisting =
        !riskChanged &&
        !policyChanged &&
        !this.isRiskReclampPending() &&
        sameBudgetAsExisting;

      try {
        if (!canReuseExisting) {
          this.store.saveAutopilotSignalBook(
            params.account,
            params.day,
            bookToSave.inputsHash,
            bookToSave,
            params.nowIso,
          );
        }
      } catch (err) {
        lastError = err;
        continue;
      }

      const postObs = this.observeCurrentRisk();
      if (postObs.observedRev === obs.observedRev && postObs.sig === obs.sig) {
        this.appliedRiskRevision = postObs.observedRev;
        this.appliedRiskSig = postObs.sig;
        this.pendingRiskReclampReason = null;
        return canReuseExisting && latestExisting ? latestExisting.book : bookToSave;
      }
      // 저장 도중 동시 위험 변경 발생 → 최신 세대로 재클램프 후 재시도
    }

    this.observeCurrentRisk();
    this.pendingRiskReclampReason =
      lastError instanceof Error
        ? lastError.message
        : 'SignalBook 저장 중 위험 한도 경합 또는 저장 실패로 신규 진입을 보류합니다.';
    throw lastError ?? new Error(this.pendingRiskReclampReason);
  }

  /**
   * M3·R3-3: 신규 매수 진입 직전에 관측 세대(`observedRiskRevision`/`sig`)와
   * SignalBook 반영 세대(`appliedRiskRevision`/`appliedRiskSig`) 일치 여부를 확인한다.
   * 불일치 시 최신 위험 한도로 재클램프·영속 저장에 실제로 성공했을 때만 반영 세대를 올리고 `true`를 반환하며,
   * 저장이 실패하거나 미반영 상태가 지속되면 매 호출마다 `false`를 반환해 구 예산 진입을 Fail-Closed 차단한다.
   */
  private ensureRiskReclampCurrentOrBlock(account: string, day: string): boolean {
    const obs = this.observeCurrentRisk();
    const needsReclamp =
      this.appliedRiskRevision < obs.observedRev ||
      (this.appliedRiskSig !== null && this.appliedRiskSig !== obs.sig);
    if (!needsReclamp) {
      return true;
    }
    try {
      const cfg = this.store.autopilotConfig();
      const saved = this.reclampSignalBookForPolicy(
        account,
        day,
        cfg.policy,
        new Date(this.now()).toISOString(),
      );
      // R4-m2: 실제 영속 저장이 성공(`saved !== null`)한 경우에만 반영 세대를 갱신한다.
      if (!saved) {
        return false;
      }
      const postObs = this.observeCurrentRisk();
      if (postObs.observedRev === obs.observedRev && postObs.sig === obs.sig) {
        this.appliedRiskRevision = postObs.observedRev;
        this.appliedRiskSig = postObs.sig;
        this.pendingRiskReclampReason = null;
        this.resubscribeWsIfSubscribedSetChanged(day, saved.subscribedCodes);
        return true;
      }
      return false;
    } catch (err) {
      this.pendingRiskReclampReason =
        err instanceof Error ? err.message : 'SignalBook 재클램프 복구 저장 실패';
      return false;
    }
  }

  /**
   * 전역 위험 한도(`POST /api/risk`의 `maxOrder`, `maxPosition` 등) 변경 시
   * `observedRiskRevision`을 갱신하고 제한 재시도(최대 3회)로 당일 `SignalBook`을 재클램프 저장한다.
   * 영속 저장에 실제로 성공했을 때만 `appliedRiskRevision`·`appliedRiskSig`를 갱신하며,
   * 실패 시 미반영 상태를 유지(신규 진입 Fail-Closed 보류)한 채 예외를 전파한다(M3·R3-3).
   */
  onRiskUpdated(): void {
    if (this.dedicatedRun || !this.kis.configured()) return;
    const obs = this.observeCurrentRisk();
    ++this.observedRiskRevision;
    const targetRev = this.observedRiskRevision;
    const targetSig = obs.sig;
    const MAX_RETRY = 3;
    let lastError: unknown = null;

    for (let attempt = 0; attempt < MAX_RETRY; attempt++) {
      try {
        const cfg = this.store.autopilotConfig();
        const account = this.accountKey();
        const nowMs = this.now();
        const day = seoulDay(nowMs);
        const saved = this.reclampSignalBookForPolicy(
          account,
          day,
          cfg.policy,
          new Date(nowMs).toISOString(),
        );
        // R4-m2: 당일 SignalBook이 아직 없어 저장 0회(`saved === null`)면 반영 세대를 갱신하지 않고 pending 유지
        if (!saved) {
          this.pendingRiskReclampReason = '당일 SignalBook 미생성 상태로 위험 한도 영속 반영 대기 중';
          return;
        }
        const postObs = this.observeCurrentRisk();
        if (postObs.observedRev === targetRev && postObs.sig === targetSig) {
          this.appliedRiskRevision = targetRev;
          this.appliedRiskSig = targetSig;
          this.pendingRiskReclampReason = null;
          this.resubscribeWsIfSubscribedSetChanged(day, saved.subscribedCodes);
          return;
        }
      } catch (err) {
        lastError = err;
      }
    }

    this.pendingRiskReclampReason =
      lastError instanceof Error ? lastError.message : '위험 한도 변경 후 SignalBook 재클램프 저장 실패';
    throw lastError ?? new Error(this.pendingRiskReclampReason);
  }

  /**
   * `POST /api/autopilot/policy`: `expectedRevision` CAS 검증 후 정책을 갱신한다.
   */
  updatePolicy(rawInput: unknown): PaperAutopilotSnapshot {
    if (this.dedicatedRun) {
      throw new AutopilotHttpError(
        409,
        'RESTRICTED_MODE',
        '전용 실행 모드에서는 자율 모의매매 정책을 변경할 수 없습니다.',
      );
    }
    const parsed = paperAutopilotPolicyUpdateInputSchema.parse(rawInput);
    try {
      this.tryFlushPendingPersistence();
      const currentCfg = this.store.autopilotConfig();
      if (
        (this.armed || this.armInFlight !== null || currentCfg.armed) &&
        parsed.policy.executionMode !== undefined &&
        parsed.policy.executionMode !== currentCfg.policy.executionMode
      ) {
        throw new AutopilotHttpError(
          409,
          'EXECUTION_MODE_LOCKED',
          '자율 모의매매 가동 중에는 실행 모드를 변경할 수 없습니다. 해제 후 모드를 변경하고 재가동하세요.',
        );
      }
      const updated = this.store.updateAutopilotPolicy(parsed.expectedRevision, parsed.policy);
      ++this.controlGeneration;
      this.lastKnownConfig = { revision: updated.revision, policy: updated.policy };
      if (this.kis.configured()) {
        const account = this.accountKey();
        const day = seoulDay(this.now());
        const nowIso = new Date(this.now()).toISOString();
        if (this.armed) {
          this.ensurePostOpenBaselineStatePersisted(account, day, this.now());
        }
        const existingPositions = this.store.autopilotPositions(account);
        if (existingPositions.length > 0) {
          const refreshedPositions = existingPositions.map((pos) =>
            this.computePositionState({
              code: pos.code,
              name: pos.name,
              kind: pos.kind,
              qty: pos.qty,
              sellableQty: pos.sellableQty,
              averagePrice: pos.averagePrice,
              currentPrice: pos.currentPrice,
              prior: pos,
              atrValue: pos.atrValue,
              policy: updated.policy,
              day,
              nowIso: pos.updatedAt,
              managedByAutopilot: pos.managedByAutopilot,
              managedQty: pos.managedQty,
            }),
          );
          this.store.replaceAutopilotPositions(account, refreshedPositions, {
            preserveAllTracking: true,
          });
        }
        try {
          const policyObs = this.observeCurrentRisk();
          const saved = this.reclampSignalBookForPolicy(account, day, updated.policy, nowIso);
          const postPolicyObs = this.observeCurrentRisk();
          if (
            saved &&
            postPolicyObs.observedRev === policyObs.observedRev &&
            postPolicyObs.sig === policyObs.sig
          ) {
            this.appliedRiskRevision = postPolicyObs.observedRev;
            this.appliedRiskSig = postPolicyObs.sig;
            this.pendingRiskReclampReason = null;
          }
          if (saved) {
            this.resubscribeWsIfSubscribedSetChanged(day, saved.subscribedCodes);
          }
        } catch (reclampErr) {
          ++this.observedRiskRevision;
          this.pendingRiskReclampReason =
            reclampErr instanceof Error
              ? reclampErr.message
              : '정책 변경 후 SignalBook 재클램프 저장 실패';
          throw reclampErr;
        }
      }
      this.recordEvent(
        'info',
        'policy_updated',
        '자율 모의매매 정책 갱신',
        `리비전 #${updated.revision} · 모드 ${updated.policy.executionMode} · 매수방식 ${updated.policy.buyOrderMode}`,
      );
      return this.snapshot();
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err && (err as { status?: unknown }).status === 409) {
        throw new AutopilotHttpError(
          409,
          String((err as { reasonCode?: unknown }).reasonCode ?? 'REVISION_CONFLICT'),
          err instanceof Error ? err.message : '정책 리비전 충돌이 발생했습니다.',
          { currentRevision: (err as { currentRevision?: unknown }).currentRevision },
        );
      }
      throw err;
    }
  }

  /**
   * `POST /api/autopilot/arm`:
   * 단일 실행 뮤텍스(`armInFlight`) · 무장 세대(`armGeneration`) · 소켓 소유권 선점(`reserveAutopilot`) 하에
   * 초기 `paper.refresh(true)` → 보수적 개장 기준자산 확정 → `SignalBook` 생성 → 세션 가동을 수행한다.
   */
  arm(rawInput: unknown = {}): Promise<PaperAutopilotSnapshot> {
    try {
      if (this.dedicatedRun) {
        throw new AutopilotHttpError(
          409,
          'RESTRICTED_MODE',
          '전용 실행 모드에서는 자율 모의매매를 가동할 수 없습니다.',
        );
      }
      const parsed = paperAutopilotArmInputSchema.parse(rawInput ?? {});
      this.closed = false;
      this.tryFlushPendingPersistence();
      const cfg = this.store.autopilotConfig();
      this.lastKnownConfig = { revision: cfg.revision, policy: cfg.policy };

      if (parsed.requirePaperAccount === true) {
        const kisConn = this.kis.connection();
        const rawRestOrigin =
          typeof this.kis.restBaseOrigin === 'function'
            ? this.kis.restBaseOrigin()
            : (this.kis as unknown as { baseOrigin?: unknown }).baseOrigin;
        let validPaperRestEndpoint = false;
        if (typeof rawRestOrigin === 'string' && rawRestOrigin.length > 0) {
          try {
            assertPaperKisRestEndpoint(rawRestOrigin);
            validPaperRestEndpoint = true;
          } catch {
            validPaperRestEndpoint = false;
          }
        }
        if (
          !this.kis.configured() ||
          !kisConn.configured ||
          (kisConn.mode as string) !== 'paper' ||
          !validPaperRestEndpoint
        ) {
          throw new AutopilotHttpError(
            409,
            'PAPER_ONLY_GUARD_FAILED',
            'KIS 모의(VTS) 계좌 및 REST 엔드포인트 이중 검증에 실패하여 자율 운용 가동을 차단했습니다.',
          );
        }
      }

      if (
        parsed.expectedExecutionMode !== undefined &&
        cfg.policy.executionMode !== parsed.expectedExecutionMode
      ) {
        throw new AutopilotHttpError(
          409,
          'EXECUTION_MODE_MISMATCH',
          `자율 운용 실행 모드(${cfg.policy.executionMode})가 요청한 기대 모드(${parsed.expectedExecutionMode})와 일치하지 않습니다.`,
          {
            currentExecutionMode: cfg.policy.executionMode,
            expectedExecutionMode: parsed.expectedExecutionMode,
          },
        );
      }

      if (parsed.requirePreOpenWindow === true) {
        if (cfg.halted || this.phase === 'halted' || this.haltReason !== null) {
          throw new AutopilotHttpError(
            409,
            'AUTOPILOT_HALTED',
            '자율 모의매매가 강제 정지(halted) 상태이므로 운영자 수동 점검·재가동 전에는 장전 자동 무장을 실행할 수 없습니다.',
          );
        }
        const guardNowMs = this.now();
        if (!Number.isFinite(guardNowMs)) {
          throw new AutopilotHttpError(
            409,
            'PRE_OPEN_WINDOW_EXPIRED',
            '유효한 서버 시각을 확인할 수 없어 장전 자동 무장을 차단했습니다.',
          );
        }
        const guardDay = seoulDay(guardNowMs);
        const preOpenCal = checkCalendarFreshness(guardDay);
        const confirmedHours = resolveConfirmedKrxHours(
          guardDay,
          this.effectiveNoticeFor(guardDay),
        );
        const preOpenWindowStartMs = Date.parse(`${guardDay}T08:35:00+09:00`);
        if (
          !preOpenCal.fresh ||
          !isKrxTradingDay(guardDay) ||
          confirmedHours === null ||
          !Number.isFinite(preOpenWindowStartMs) ||
          guardNowMs < preOpenWindowStartMs ||
          this.isPostOpenCutoff(guardDay, guardNowMs)
        ) {
          throw new AutopilotHttpError(
            409,
            'PRE_OPEN_WINDOW_EXPIRED',
            'KRX 거래일 장전 자동 무장 허용 시간대(08:35~개장 직전)가 아니거나 거래일 달력이 유효하지 않아 가동을 차단했습니다.',
          );
        }
      }

      if (parsed.expectedRevision !== undefined && parsed.expectedRevision !== cfg.revision) {
        throw new AutopilotHttpError(
          409,
          'REVISION_CONFLICT',
          '자율 운용 정책 리비전이 변경되었습니다. 최신 상태를 확인한 뒤 다시 가동하세요.',
          { currentRevision: cfg.revision },
        );
      }

      if (this.armed && !this.protectiveOnlyLatch) {
        return Promise.resolve(this.snapshot());
      }
      if (this.armInFlight !== null) {
        return this.armInFlight;
      }
      const rearmingFromProtectiveOnly = this.armed && this.protectiveOnlyLatch;
      const priorProtectiveState = rearmingFromProtectiveOnly
        ? {
            armedAt: this.armedAt,
            activeDay: this.activeDay,
            wsMode: this.wsMode,
            leaseHandleId: this.activeLeaseHandleId,
          }
        : null;

      const nowMs = this.now();
      const day = seoulDay(nowMs);
      const dayCompact = day.replaceAll('-', '');

      if (this.store.read().risk.halted) {
        this.haltInternal('risk_halted', '전역 긴급정지 상태에서 가동 요청이 차단되었습니다.');
        throw new AutopilotHttpError(409, 'RISK_HALTED', '긴급정지 상태에서는 자율 모의매매를 가동할 수 없습니다.');
      }

      const cal = checkCalendarFreshness(day);
      if (!cal.fresh) {
        this.haltInternal(
          'calendar_stale',
          cal.warning ?? 'KRX 거래일 달력 스냅샷 미검증 연도입니다.',
        );
        throw new AutopilotHttpError(
          409,
          'CALENDAR_STALE',
          cal.warning ?? 'KRX 거래일 달력 스냅샷이 만료되어 자율 운용을 가동할 수 없습니다.',
        );
      }

      if (!this.kis.configured()) {
        throw new AutopilotHttpError(400, 'KIS_UNCONFIGURED', 'KIS 모의 계좌 설정이 필요합니다.');
      }

      const account = this.accountKey();
      const adoptSet = new Set(parsed.adoptExistingHoldings);
      let armLeaseHandleId: symbol;
      try {
        armLeaseHandleId = this.accountLease.acquireHandle(account).handleId;
        this.pendingArmLeaseHandles.add(armLeaseHandleId);
      } catch (err) {
        if (err instanceof AccountLeaseConflictError) {
          throw new AutopilotHttpError(409, 'ACCOUNT_LEASE_CONFLICT', err.message);
        }
        throw err;
      }

      try {
        if (parsed.requirePreOpenWindow === true) {
          const postLeaseCfg = this.store.autopilotConfig();
          if (postLeaseCfg.halted || this.phase === 'halted' || this.haltReason !== null) {
            this.syncLocalHaltedMemoryFromConfig(account, postLeaseCfg);
            throw new AutopilotHttpError(
              409,
              'AUTOPILOT_HALTED',
              '자율 모의매매가 강제 정지(halted) 상태이므로 운영자 수동 점검·재가동 전에는 장전 자동 무장을 실행할 수 없습니다.',
            );
          }
        }
        const activeKisStrategy = this.store.read().strategies.some((s) => s.environment === 'kis-paper' && s.active);
        const morningReport = this.store.morning(account, day);
        const morningActiveToday =
          this.realtime.morningRun().armed ||
          (morningReport?.approvedAt !== null &&
            morningReport?.approvedAt !== undefined &&
            !afterCloseBuffer(dayCompact, nowMs, this.effectiveNoticeFor(day)));
        const foreignSocketOwner =
          this.realtime.socketOwner() !== null && this.realtime.socketOwner() !== 'autopilot';

        if (activeKisStrategy || morningActiveToday || foreignSocketOwner) {
          throw new AutopilotHttpError(
            409,
            'MODE_CONFLICT',
            '장전 승인 포트폴리오·활성 KIS 전략 또는 수동 실시간 구독이 실행 중입니다. 먼저 정지한 뒤 자율 운용을 가동하세요.',
          );
        }

        this.store.rotateSettledPaperOrders(dayCompact);
        if (this.store.paperOrders().some((o) => o.status === 'unknown' || o.status === 'sending')) {
          this.haltInternal('unknown_order', '미해결(unknown/sending) 주문이 존재하여 자율 운용 가동을 차단했습니다.');
          throw new AutopilotHttpError(
            409,
            'UNKNOWN_ORDER',
            '응답 불명 또는 전송 중 주문을 먼저 대조·복구하세요.',
          );
        }

        if (this.store.hasUnresolvedOwnerContradiction(account)) {
          throw new AutopilotHttpError(
            409,
            'RECONCILE_CONTRADICTION_LOCKED',
            '미해소 포지션 소유자 원장 모순(executionBuyHalt) 잠금이 활성화되어 있어 모순 해소 전까지 자율 운용을 가동할 수 없습니다.',
          );
        }

        const nextGen = this.armGeneration + 1;
        try {
          this.realtime.reserveAutopilot(nextGen);
        } catch {
          throw new AutopilotHttpError(
            409,
            'MODE_CONFLICT',
            '기존 실시간 수신 세션이 활성화되어 있어 자율 운용을 시작할 수 없습니다.',
          );
        }
      } catch (armPreErr) {
        this.pendingArmLeaseHandles.delete(armLeaseHandleId);
        if (!this.dedicatedRun) {
          try {
            // B1 R4: 본 arm 시도가 발급받은 핸들만 선택 해제하여 진행 중 기동 평가나 protective_only의 Lease를 절대 침범하지 않는다.
            this.accountLease.releaseHandle(account, armLeaseHandleId);
          } catch {
            // ignore secondary release error
          }
        }
        throw armPreErr;
      }

      // R4-1 + R4-2: 정식 arm의 DB 커밋이 성공하기 전까지는 이전 보호 핸들을 제거(transferExclusiveHandle)하지 않으며,
      // armLeaseHandleId는 pendingArmLeaseHandles에 머물다가 DB 커밋 성공 직후에만 배타 승격(promoted=true)된다.
      if (!this.accountLease.isHandleActive(account, armLeaseHandleId)) {
        this.pendingArmLeaseHandles.delete(armLeaseHandleId);
        try {
          this.accountLease.releaseHandle(account, armLeaseHandleId);
        } catch {
          // ignore secondary release error
        }
        throw new AutopilotHttpError(
          409,
          'ACCOUNT_LEASE_CONFLICT',
          '계좌 배타 Lease 소유권을 확정할 수 없어 자율 운용 가동을 차단했습니다.',
        );
      }

      // Track A Panelist A 보완: 모든 사전 가드(AUTOPILOT_HALTED, UNKNOWN_ORDER 등)를 통과해 실제로 arming 전환에 성공한 시점에만
      // 예약된 자동 대조를 취소하여, 정지 중 거부된 arm() 요청이 기존 정지 회차의 잔여 2차 대조를 조기 폐기하지 못하도록 보호한다.
      this.cancelUnknownAutoReconcile('arm_requested');
      ++this.controlGeneration;
      const myGen = ++this.armGeneration;
      ++this.wsEstablishSeq;
      if (!rearmingFromProtectiveOnly) {
        this.phase = 'arming';
      }

      const runPromise = this.performArmSequence(
        myGen,
        armLeaseHandleId,
        account,
        day,
        dayCompact,
        adoptSet,
        priorProtectiveState,
        parsed.requirePreOpenWindow === true,
      ).finally(() => {
        if (this.armInFlight === runPromise) {
          this.armInFlight = null;
        }
      });
      this.armInFlight = runPromise;
      return runPromise;
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private isArmGenCancelled(myGen: number): boolean {
    return myGen !== this.armGeneration;
  }

  private abortCancelledArmIfNeeded(myGen: number): PaperAutopilotSnapshot | null {
    if (!this.isArmGenCancelled(myGen)) return null;
    try {
      this.realtime.stopAutopilot(myGen);
    } catch {
      // ignore secondary stop error during cancelled arm cleanup
    }
    if (!this.armed && this.armInFlight === null) {
      this.stopSupervisorTimer();
    }
    return this.snapshot();
  }

  private syncLocalHaltedMemoryFromConfig(
    account: string,
    cfg: {
      halted: boolean;
      haltReason: string | null;
      haltedAt: string | null;
      haltedAccount: string | null;
    },
  ): void {
    if (!cfg.halted) return;
    const parsedReason = paperAutopilotHaltReasonSchema.safeParse(cfg.haltReason);
    const resolvedReason: Exclude<PaperAutopilotHaltReason, null> =
      parsedReason.success && parsedReason.data !== null ? parsedReason.data : 'risk_halted';
    ++this.wsEstablishSeq;
    this.stopSupervisorTimer();
    this.armed = false;
    this.armedAt = null;
    this.activeDay = null;
    this.dayPreOpenVerifiedFor = null;
    this.protectiveOnlyLatch = false;
    this.wsMode = 'idle';
    this.phase = 'halted';
    this.haltReason = resolvedReason;
    const sameAcct = cfg.haltedAccount === null || cfg.haltedAccount === account;
    this.haltedSince = sameAcct
      ? (cfg.haltedAt ?? this.findFallbackHaltedSinceFromEvents(account, resolvedReason))
      : null;
    this.haltedAccount = sameAcct ? account : cfg.haltedAccount;
  }

  private async performArmSequence(
    myGen: number,
    armLeaseHandleId: symbol,
    account: string,
    day: string,
    dayCompact: string,
    adoptSet: ReadonlySet<string>,
    priorProtectiveState: {
      armedAt: string | null;
      activeDay: string | null;
      wsMode: PaperAutopilotWsMode;
      leaseHandleId: symbol | null;
    } | null = null,
    requirePreOpenWindow = false,
  ): Promise<PaperAutopilotSnapshot> {
    let leaseHandlePromoted = false;
    try {
      this.tryFlushPendingPersistence();
      const preRefreshVerified = this.inMemoryUnverifiedKeys.has(`${account}:${day}`)
        ? null
        : this.resolveVerifiedOpeningBaseline(account, day);
      const priorLatchBeforeRefresh = this.store.autopilotLossLatch(account, day);
      const priorBaselineStateBeforeRefresh = this.store.autopilotBaselineState(account, day);

      let refreshed: Awaited<ReturnType<PaperBroker['refresh']>>;
      try {
        refreshed = await this.queue.enqueue(1, () => this.paper.refresh(true));
      } catch (err) {
        const cancelledSnap = this.abortCancelledArmIfNeeded(myGen);
        if (cancelledSnap) return cancelledSnap;
        if (priorProtectiveState !== null) {
          this.recordEvent(
            'warning',
            'protective_resume',
            '정식 재무장 초기 대조 실패 · 보호 전용 감시 유지',
            err instanceof Error ? err.message : 'KIS 잔고·주문 대조 실패로 기존 protective_only 감시를 유지합니다.',
          );
          throw new AutopilotHttpError(
            503,
            'RECONCILE_FAILED',
            '초기 KIS 모의 계좌·주문 대조를 완료하지 못해 기존 보호 전용(protective_only) 감시를 유지합니다.',
          );
        }
        ++this.wsEstablishSeq;
        this.realtime.stopAutopilot(myGen);
        const failNowIso = new Date(this.now()).toISOString();
        const failDetail =
          err instanceof Error ? err.message : 'KIS 잔고·주문 대조에 실패했습니다.';
        this.phase = 'halted';
        this.haltReason = 'reconcile_failed';
        if (this.activeHaltEpisode !== null && this.activeHaltEpisode.account === account) {
          this.haltedSince = this.haltedSince ?? this.activeHaltEpisode.haltedSince;
          this.haltedAccount = account;
          if (this.activeHaltEpisode.reason === 'unknown_order') {
            this.cancelUnknownAutoReconcile('reason_changed');
          }
          this.activeHaltEpisode.reason = 'reconcile_failed';
        } else {
          if (this.activeHaltEpisode !== null && this.activeHaltEpisode.account !== account) {
            this.cancelUnknownAutoReconcile('account_changed');
          }
          const seq = ++this.haltSequenceId;
          this.haltedSince = failNowIso;
          this.haltedAccount = account;
          this.activeHaltEpisode = {
            sequenceId: seq,
            account,
            reason: 'reconcile_failed',
            haltedSince: failNowIso,
            unknownAutoReconcileConsumed: false,
          };
          this.autoReconcileStatus = null;
        }
        this.pendingArmedStatePersist = {
          armed: false,
          armedAt: null,
          halted: true,
          haltReason: 'reconcile_failed',
          haltedAt: this.haltedSince,
          haltedAccount: account,
        };
        try {
          this.store.withBusyTimeoutCap(50, () => {
            const persistedAt = this.store.setAutopilotHaltedState(true, 'reconcile_failed', {
              haltedAt: this.haltedSince,
              haltedAccount: account,
            });
            if (persistedAt !== null) {
              this.haltedSince = persistedAt;
              if (this.activeHaltEpisode && this.activeHaltEpisode.account === account) {
                this.activeHaltEpisode.haltedSince = persistedAt;
              }
            }
          });
          this.pendingArmedStatePersist = null;
        } catch {
          this.schedulePendingPersistenceFlush();
        }
        this.recordEvent(
          'error',
          'halted',
          '초기 계좌·주문 대조 실패',
          failDetail,
        );
        this.emitAutopilotHaltJournal({
          event: 'autopilot_halted',
          timestamp: failNowIso,
          haltReason: 'reconcile_failed',
          haltedSince: this.haltedSince ?? failNowIso,
          unresolvedUnknownCount: this.countUnresolvedUnknownOrdersSafe(false),
          alertingEnabled: this.readAlertingEnabledSafe(),
        });
        this.notifier?.notifyP0({
          eventType: 'halted',
          entityKey: `${account}:reconcile_failed`,
          title: '자율 운용 강제 정지 (reconcile_failed)',
          detail: failDetail,
          severity: 'critical',
        });
        throw new AutopilotHttpError(
          503,
          'RECONCILE_FAILED',
          '초기 KIS 모의 계좌·주문 대조를 완료하지 못했습니다.',
        );
      }

      const afterRefreshCancelled = this.abortCancelledArmIfNeeded(myGen);
      if (afterRefreshCancelled) return afterRefreshCancelled;

      if (this.store.read().risk.halted) {
        this.haltInternal('risk_halted', '초기 대조 중 전역 긴급정지가 감지되었습니다.');
        throw new AutopilotHttpError(409, 'RISK_HALTED', '긴급정지 상태에서는 자율 모의매매를 가동할 수 없습니다.');
      }
      if (refreshed.orders.some((o) => o.status === 'unknown' || o.status === 'sending')) {
        this.haltInternal('unknown_order', '초기 대조에서 응답 불명 주문이 확인되었습니다.');
        throw new AutopilotHttpError(409, 'UNKNOWN_ORDER', '응답 불명 주문을 먼저 복구하세요.');
      }
      if (this.store.hasUnresolvedOwnerContradiction(account)) {
        throw new AutopilotHttpError(
          409,
          'RECONCILE_CONTRADICTION_LOCKED',
          '초기 대조에서 포지션 소유자 원장 모순(executionBuyHalt)이 감지되어 모순 해소 전까지 자율 운용을 가동할 수 없습니다.',
        );
      }

      const armNowMs = this.now();
      const confirmedArmHours = resolveConfirmedKrxHours(day, this.effectiveNoticeFor(day));
      const sessionOpenMs = confirmedArmHours
        ? Date.parse(`${day}T${confirmedArmHours.open}:00+09:00`)
        : Number.POSITIVE_INFINITY;
      const isPreOpen = !this.isPostOpenCutoff(day, armNowMs);

      const latestCfg = this.store.autopilotConfig();
      if (requirePreOpenWindow && (latestCfg.halted || this.phase === 'halted' || this.haltReason !== null)) {
        this.syncLocalHaltedMemoryFromConfig(account, latestCfg);
        throw new AutopilotHttpError(
          409,
          'AUTOPILOT_HALTED',
          '자율 모의매매가 강제 정지(halted) 상태이므로 운영자 수동 점검·재가동 전에는 장전 자동 무장을 실행할 수 없습니다.',
        );
      }
      const effectiveDailyLoss = Math.min(latestCfg.policy.dailyLossLimit, this.store.read().risk.dailyLoss);
      const totalEquity = refreshed.connection.balance?.totalEquity ?? 0;
      const armIso = new Date(armNowMs).toISOString();

      let resolvedBase = this.resolveConservativeBaselineEquity({
        account,
        day,
        connection: refreshed.connection,
        localOrders: refreshed.orders,
        brokerOrders: refreshed.brokerOrders,
        isPreOpen,
        preRefreshVerified,
        priorLatchBeforeRefresh,
        priorBaselineStateBeforeRefresh,
      });
      if (resolvedBase.unverified) {
        this.persistUnverifiedBaselineState(
          account,
          day,
          armNowMs,
          resolvedBase.unverifiedReason,
        );
      } else if (resolvedBase.preOpenVerified) {
        this.store.saveAutopilotBaselineState(account, day, {
          unverified: false,
          preOpenVerified: true,
          reason: null,
          updatedAt: armIso,
        });
      }

      let latch = this.store.seedOrRaiseAutopilotBaseline({
        account,
        day,
        currentEquity: totalEquity,
        candidateBaselineEquity: resolvedBase.candidateBaseline,
        dailyLossLimit: effectiveDailyLoss,
        nowIso: armIso,
      });
      if (latch.newlyLocked) {
        const armLossDetail = `보수적 개장 기준자산(${Math.round(latch.baselineEquity).toLocaleString('ko-KR')}원) 대비 당일 평가손실이 한도(${effectiveDailyLoss.toLocaleString('ko-KR')}원) 이상이어서 신규 매수를 즉시 차단하고 보호매도만 수행합니다.`;
        this.recordEvent(
          'warning',
          'loss_latched',
          '장중 오전 누적 손실 한도 감지 · 영속 래치 잠금',
          armLossDetail,
        );
        this.emitLossLatchHaltedAlert(account, day, armLossDetail);
      }
      if (resolvedBase.unverified && resolvedBase.unverifiedReason) {
        this.recordThrottledOrderBlocked({
          level: 'warning',
          day,
          code: '',
          intent: 'entry',
          reasonKey: 'BASELINE_UNVERIFIED',
          title: '개장 기준자산 미검증 신규 매수 보류 (baselineUnverified)',
          detail: resolvedBase.unverifiedReason,
          cooldownMs: 300_000,
        });
      }

      const armBackfill = await this.runPreOpenBackfillWithBoundedWait({
        day,
        maxWaitMs: this.preOpenArmBackfillWaitMs,
        mode: 'arm',
      });
      const afterBackfillCancelled = this.abortCancelledArmIfNeeded(myGen);
      if (afterBackfillCancelled) return afterBackfillCancelled;

      const promoted = latestCfg.policy.useStudioCandidates
        ? (this.readPromotedStudioCandidates?.() ?? [])
        : [];

      const buildStartRiskRev = this.observeCurrentRisk().observedRev;
      const freshBook = await buildAutopilotSignalBook({
        store: this.store,
        kis: this.kis,
        account,
        day,
        nowMs: this.now(),
        openTime: confirmedArmHours?.open ?? '09:00',
        policy: latestCfg.policy,
        connection: refreshed.connection,
        promotedStudioCandidates: promoted,
        exchangeNotice: this.effectiveNoticeFor(day),
      });

      const afterBookCancelled = this.abortCancelledArmIfNeeded(myGen);
      if (afterBookCancelled) return afterBookCancelled;

      const bookToUse = this.commitSignalBookWithRiskGuard({
        account,
        day,
        candidateBook: freshBook,
        buildPolicy: latestCfg.policy,
        buildStartRiskRev,
        connection: refreshed.connection,
        nowIso: armIso,
      });

      this.recordOpeningHoldingsSnapshot(
        account,
        day,
        refreshed.connection,
        refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
        isPreOpen,
      );
      this.syncPositionsFromConnection(refreshed.connection, day, {
        isInitialArm: true,
        adoptSet,
        brokerOrders: refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
        rangeMeta: refreshed.autopilotRangeMeta,
      });

      // 초기 기준자산 평가 당시에는 < 09:00 KST였으나 비동기 SignalBook 생성 등을 거치며 >= 09:00 KST 개장 경계를 넘은 경우 즉시 재평가·영속화
      const postBookNowMs = this.now();
      if (this.isPostOpenCutoff(day, postBookNowMs)) {
        const postBookIso = new Date(postBookNowMs).toISOString();
        if (isPreOpen) {
          resolvedBase = this.resolveConservativeBaselineEquity({
            account,
            day,
            connection: refreshed.connection,
            localOrders: refreshed.orders,
            brokerOrders: refreshed.brokerOrders,
            isPreOpen: false,
            preRefreshVerified,
            priorLatchBeforeRefresh,
            priorBaselineStateBeforeRefresh,
          });
          if (resolvedBase.unverified) {
            this.persistUnverifiedBaselineState(
              account,
              day,
              postBookNowMs,
              resolvedBase.unverifiedReason,
            );
            if (resolvedBase.unverifiedReason) {
              this.recordThrottledOrderBlocked({
                level: 'warning',
                day,
                code: '',
                intent: 'entry',
                reasonKey: 'BASELINE_UNVERIFIED',
                title: '개장 기준자산 미검증 신규 매수 보류 (baselineUnverified)',
                detail: resolvedBase.unverifiedReason,
                cooldownMs: 300_000,
              });
            }
          }
          const postBookLatch = this.store.seedOrRaiseAutopilotBaseline({
            account,
            day,
            currentEquity: totalEquity,
            candidateBaselineEquity: resolvedBase.candidateBaseline,
            dailyLossLimit: effectiveDailyLoss,
            nowIso: postBookIso,
          });
          if (postBookLatch.newlyLocked) {
            const postLossDetail = `보수적 개장 기준자산(${Math.round(postBookLatch.baselineEquity).toLocaleString('ko-KR')}원) 대비 당일 평가손실이 한도(${effectiveDailyLoss.toLocaleString('ko-KR')}원) 이상이어서 신규 매수를 즉시 차단하고 보호매도만 수행합니다.`;
            this.recordEvent(
              'warning',
              'loss_latched',
              '장중 오전 누적 손실 한도 감지 · 영속 래치 잠금',
              postLossDetail,
            );
            this.emitLossLatchHaltedAlert(account, day, postLossDetail);
          }
          latch = postBookLatch;
        }
        this.ensurePostOpenBaselineStatePersisted(
          account,
          day,
          postBookNowMs,
          resolvedBase.unverifiedReason,
        );
      }

      const prePersistCancelled = this.abortCancelledArmIfNeeded(myGen);
      if (prePersistCancelled) return prePersistCancelled;

      if (!this.accountLease.isHandleActive(account, armLeaseHandleId)) {
        throw new AutopilotHttpError(
          409,
          'ACCOUNT_LEASE_CONFLICT',
          '자율 운용 무장 확정 직전 계좌 배타 Lease 소유권이 유실되어 가동을 중단했습니다.',
        );
      }

      // R4-1: 정식 arm의 DB 무장 영속화가 성공한 직후에만 이전 보호 핸들을 새 핸들로 교체(transferExclusiveHandle)한다.
      // DB 쓰기에서 SQLITE_BUSY 등이 발생하면 이전 보호 핸들은 한 번도 제거되지 않은 무손실 상태를 그대로 유지한다!
      // M1: requirePreOpenWindow 자동 무장 경로는 쓰기 트랜잭션 내부에서 최신 halted 여부를 원자 재검증해 타 인스턴스가 기록한 정지를 절대 덮어쓰지 않는다.
      try {
        this.store.setAutopilotArmedState(true, armIso, {
          armedDay: day,
          sessionId: this.sessionId,
          clearHalt: !requirePreOpenWindow,
          forbidClearHaltIfHalted: requirePreOpenWindow,
        });
      } catch (armPersistErr) {
        if (
          armPersistErr instanceof Error &&
          (armPersistErr as { reasonCode?: unknown }).reasonCode === 'AUTOPILOT_HALTED'
        ) {
          try {
            this.syncLocalHaltedMemoryFromConfig(account, this.store.autopilotConfig());
          } catch {
            this.phase = 'halted';
            if (this.haltReason === null) this.haltReason = 'reconcile_failed';
          }
          throw new AutopilotHttpError(409, 'AUTOPILOT_HALTED', armPersistErr.message);
        }
        throw armPersistErr;
      }

      if (!this.accountLease.transferExclusiveHandle(account, armLeaseHandleId)) {
        try {
          this.store.withBusyTimeoutCap(50, () => {
            this.store.setAutopilotArmedState(false, null);
          });
        } catch {
          // ignore rollback error
        }
        throw new AutopilotHttpError(
          409,
          'ACCOUNT_LEASE_CONFLICT',
          '자율 운용 무장 확정 직후 계좌 배타 Lease 승격에 실패하여 가동을 중단했습니다.',
        );
      }
      this.pendingArmLeaseHandles.delete(armLeaseHandleId);
      this.activeLeaseHandleId = armLeaseHandleId;
      leaseHandlePromoted = true;

      const wasProtectiveOnly = this.protectiveOnlyLatch;
      this.protectiveOnlyLatch = false;
      this.armed = true;
      this.armedAt = armIso;
      this.activeDay = day;
      if (resolvedBase.preOpenVerified && !resolvedBase.unverified) {
        this.dayPreOpenVerifiedFor = day;
      } else if (this.dayPreOpenVerifiedFor === day) {
        this.dayPreOpenVerifiedFor = null;
      }
      this.haltReason = null;
      this.clearActiveHaltState('arm_requested');
      this.wsReconnectAttempts = 0;
      this.nextWsReconnectAtMs = -Infinity;
      this.wsConnectStartedAtMs = -Infinity;
      this.wsDisconnectStartedAtMs = -Infinity;
      this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
      this.wsYieldedInCurrentDisconnect = false;
      this.lastRecordedWsYieldOutcome = null;
      this.liveWsEstablishedAtMs = -Infinity;
      this.supervisorFailureCount = 0;
      this.nextSupervisorRetryAtMs = -Infinity;
      this.pendingArmedStatePersist = null;
      if (!this.hasPendingPersistence()) {
        this.stopPendingPersistenceTimer();
      }
      this.lastKnownConfig = { revision: latestCfg.revision, policy: latestCfg.policy };
      this.recordEvent(
        'info',
        'armed',
        wasProtectiveOnly ? '보호 전용 해제 및 정식 자율 모의매매 재가동' : '자율 모의매매 가동',
        `모드 ${latestCfg.policy.executionMode} · 구독후보 ${bookToUse.subscribedCodes.length}종목${latch.locked ? ' · 손실래치 잠금(보호매도 전용)' : resolvedBase.unverified ? ' · baselineUnverified(보호매도 전용)' : ''}`,
      );
      this.recordEvent(
        'info',
        'signal_book',
        '당일 SignalBook 확정',
        `입력해시 ${bookToUse.inputsHash.slice(0, 12)} · 후보 ${bookToUse.candidates.length}종목 · 스튜디오반영 ${bookToUse.studioCandidatesUsed}건`,
      );

      const currentNow = this.now();
      if (this.isPostOpenCutoff(day, currentNow)) {
        this.ensurePostOpenBaselineStatePersisted(
          account,
          day,
          currentNow,
          resolvedBase.unverifiedReason,
        );
      }
      if (afterCloseBuffer(dayCompact, currentNow, this.effectiveNoticeFor(day))) {
        ++this.wsEstablishSeq;
        this.realtime.stopAutopilot(myGen);
        if (latestCfg.policy.autoPostClose) {
          await this.runPostCloseIfDue(day);
        }
        const afterCloseCancelled = this.abortCancelledArmIfNeeded(myGen);
        if (afterCloseCancelled) return afterCloseCancelled;
        this.phase = 'post_close_done';
        this.wsMode = 'idle';
      } else if (!confirmedArmHours || currentNow < sessionOpenMs) {
        this.realtime.reserveAutopilot(myGen);
        this.phase = 'pre_open_ready';
        this.wsMode = 'idle';
      } else if (this.isWithinRegularSession(day, currentNow)) {
        await this.tryEstablishWsOrFallback(day, bookToUse.subscribedCodes, myGen);
        const afterWsCancelled = this.abortCancelledArmIfNeeded(myGen);
        if (afterWsCancelled) return afterWsCancelled;
      } else {
        // 15:30 직후 ~ 폐장+10분 버퍼 대기 구간
        this.realtime.reserveAutopilot(myGen);
        this.phase = 'defense_only_rest';
        this.wsMode = 'defense_only_rest';
      }

      if (!this.armed || this.isArmGenCancelled(myGen)) {
        return this.abortCancelledArmIfNeeded(myGen) ?? this.snapshot();
      }
      const settledNowMs = this.now();
      this.ensurePostOpenBaselineStatePersisted(
        account,
        day,
        settledNowMs,
        resolvedBase.unverifiedReason,
      );
      const settledDay = seoulDay(settledNowMs);
      if (settledDay !== day) {
        this.ensurePostOpenBaselineStatePersisted(account, settledDay, settledNowMs);
      }
      this.startSupervisorTimer();
      if (armBackfill.pendingRebuild && armBackfill.expectedPriorCompact) {
        this.attachPreOpenBackfillRebuildWatcher({
          account,
          day,
          expectedGen: myGen,
          expectedPriorCompact: armBackfill.expectedPriorCompact,
        });
      }
      return this.snapshot();
    } catch (err) {
      // R6 Blocker 1 (handoff-fail):
      // 보호 전용 세션에서 정식 arm이 실패했을 때, 이전 기동 평가가 들고 있던 핸들 ID(evalLeaseHandleId)를 그대로 재사용하면
      // 뒤늦게 실행되는 기동 평가의 finally가 동일 핸들을 해제해 Lease 유실이 발생한다(역순에서는 기동 평가가 먼저 해제한 뒤 arm이 해제해 유실).
      // 따라서 arm이 이미 확보한 고유 핸들(armLeaseHandleId)을 먼저 버리지 않고 transferExclusiveHandle로 배타 승격(leaseHandlePromoted = true)하여
      // 양쪽 완료 순서 모두에서 새 독립 핸들로 protective_only와 디스크 Lease 일치를 100% 보장한다!
      if (
        !leaseHandlePromoted &&
        myGen === this.armGeneration &&
        priorProtectiveState !== null &&
        this.phase !== 'halted'
      ) {
        const promotedToProtective = this.accountLease.transferExclusiveHandle(
          account,
          armLeaseHandleId,
        );
        if (promotedToProtective) {
          this.pendingArmLeaseHandles.delete(armLeaseHandleId);
          this.activeLeaseHandleId = armLeaseHandleId;
          leaseHandlePromoted = true;
          this.armed = true;
          this.armedAt = priorProtectiveState.armedAt;
          this.activeDay = priorProtectiveState.activeDay ?? day;
          this.protectiveOnlyLatch = true;
          this.haltReason = null;
          this.phase = 'protective_only';
          if (this.wsMode === 'idle') {
            this.wsMode =
              priorProtectiveState.wsMode === 'idle'
                ? 'defense_only_rest'
                : priorProtectiveState.wsMode;
          }
          try {
            this.realtime.reserveAutopilot(myGen);
          } catch {
            // ignore secondary reserve error while keeping protective timer
          }
          if (!this.supervisorTimer) {
            this.startSupervisorTimer();
          }
          throw err;
        }
        // 유효한 Lease 핸들을 하나도 확보하지 못했다면 절대로 armed=true로 복원하지 않고 아래 disarmed 안전 하강을 수행한다.
      }
      if (!leaseHandlePromoted) {
        this.pendingArmLeaseHandles.delete(armLeaseHandleId);
        if (!this.dedicatedRun && this.kis.configured()) {
          try {
            this.accountLease.releaseHandle(account, armLeaseHandleId);
          } catch {
            // ignore candidate handle cleanup error
          }
        }
      }
      try {
        if (myGen === this.armGeneration) {
          ++this.wsEstablishSeq;
        }
        this.realtime.stopAutopilot(myGen);
      } catch {
        // ignore stopAutopilot secondary error
      }
      if (myGen === this.armGeneration) {
        if (this.activeLeaseHandleId === armLeaseHandleId) {
          this.activeLeaseHandleId = null;
        }
        if (!this.dedicatedRun && this.kis.configured()) {
          try {
            this.accountLease.releaseHandle(account, armLeaseHandleId);
          } catch {
            // ignore cleanup release error
          }
        }
        if (this.phase !== 'halted') {
          this.stopSupervisorTimer();
          this.armed = false;
          this.armedAt = null;
          this.activeDay = null;
          this.dayPreOpenVerifiedFor = null;
          this.protectiveOnlyLatch = false;
          this.wsMode = 'idle';
          this.phase = this.dedicatedRun ? 'restricted_disabled' : 'disarmed';
          this.pendingArmedStatePersist = { armed: false, armedAt: null };
          try {
            this.store.withBusyTimeoutCap(50, () => {
              this.store.setAutopilotArmedState(false, null);
            });
            this.pendingArmedStatePersist = null;
          } catch {
            // ignore cleanup storage error; pendingArmedStatePersist retains unarmed state
            this.schedulePendingPersistenceFlush();
          }
        }
      }
      throw err;
    } finally {
      this.pendingArmLeaseHandles.delete(armLeaseHandleId);
      if (!leaseHandlePromoted && !this.dedicatedRun && this.kis.configured()) {
        try {
          this.accountLease.releaseHandle(account, armLeaseHandleId);
        } catch {
          // 조기 반환·세대 취소 경로에서도 미승격 후보 핸들을 100% 보장 해제(R4-2)
        }
      }
    }
  }

  /**
   * `POST /api/autopilot/disarm`: 즉시 무장 세대 무효화·무장 해제 및 Autopilot 소유 실시간 소켓·타이머 정리.
   * 어떠한 DB 읽기·쓰기보다 메모리·타이머·소켓 해제를 최우선으로 실행 완료하고,
   * 뒤이은 DB 영속화는 개별 `try/catch`로 격리하여 `SQLITE_BUSY` 잠금 경합 중에도 정상 해제 스냅샷을 반환한다.
   */
  disarm(rawInput: unknown = {}): PaperAutopilotSnapshot {
    const parsed =
      typeof rawInput === 'string'
        ? { reason: rawInput }
        : paperAutopilotDisarmInputSchema.parse(rawInput ?? {});
    const disarmNowMs = this.now();
    const disarmDay = seoulDay(disarmNowMs);
    const wasArmed = this.armed;
    const priorActiveDay = this.activeDay;
    const wasActive = this.armed || this.armInFlight !== null || this.phase === 'arming';

    // 1) 어떠한 DB 읽기·쓰기보다 먼저 최우선으로 세대 증가 · 메모리 해제 · 타이머/큐 정리 · 실시간 소켓 소유권 해제
    ++this.controlGeneration;
    ++this.armGeneration;
    ++this.wsEstablishSeq;
    this.armInFlight = null;
    this.armed = false;
    this.armedAt = null;
    this.activeDay = null;
    this.dayPreOpenVerifiedFor = null;
    this.protectiveOnlyLatch = false;
    this.haltReason = null;
    this.clearActiveHaltState('disarmed');
    this.wsMode = 'idle';
    this.wsReconnectAttempts = 0;
    this.nextWsReconnectAtMs = -Infinity;
    this.wsConnectStartedAtMs = -Infinity;
    this.wsDisconnectStartedAtMs = -Infinity;
    this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
    this.wsYieldedInCurrentDisconnect = false;
    this.lastRecordedWsYieldOutcome = null;
    this.yieldedToAutoReconcile = false;
    this.lastAutoReconcileUrgentPollMs = -Infinity;
    this.lastOpeningSweepUrgentPollMs = -Infinity;
    this.liveWsEstablishedAtMs = -Infinity;
    this.pendingWsResubscribe = null;
    this.activePostCloseSyncWatchers.clear();
    this.activePreOpenRebuildWatchers.clear();
    if (!this.dedicatedRun) {
      this.phase = 'disarmed';
    }
    this.stopSupervisorTimer();
    this.queue.clearPendingLowerThan(1);
    try {
      this.realtime.stopAutopilot();
    } catch {
      // 실시간 소켓 해제 이후 부수 작업 오류는 무장 해제를 방해하지 않도록 격리
    }

    // 2) 선행 정리 완료 후 DB 영속화를 개별 try/catch로 수행
    let hitBusy = false;
    if (wasArmed || wasActive) {
      try {
        const account = this.accountKey();
        if (priorActiveDay && priorActiveDay !== disarmDay) {
          this.ensurePostOpenBaselineStatePersisted(account, priorActiveDay, disarmNowMs, undefined, {
            shortBusyTimeout: true,
          });
        }
        this.ensurePostOpenBaselineStatePersisted(account, disarmDay, disarmNowMs, undefined, {
          shortBusyTimeout: true,
        });
        if (
          this.pendingBaselinePersist.has(`${account}:${disarmDay}`) ||
          this.pendingPostOpenRecheck.has(`${account}:${disarmDay}`)
        ) {
          hitBusy = true;
        }
      } catch {
        hitBusy = true;
      }
    }

    this.pendingArmedStatePersist = {
      armed: false,
      armedAt: null,
      clearHalt: true,
      clearPriorRestartContext: true,
    };
    try {
      this.store.withBusyTimeoutCap(50, () => {
        this.store.setAutopilotArmedState(false, null, {
          clearHalt: true,
          clearPriorRestartContext: true,
        });
      });
      this.pendingArmedStatePersist = null;
    } catch {
      hitBusy = true;
      this.schedulePendingPersistenceFlush();
    }

    if (wasActive) {
      const pendingBeforeEvent = this.pendingEvents.length;
      try {
        this.store.withBusyTimeoutCap(50, () => {
          this.recordEvent(
            'info',
            'disarmed',
            '자율 모의매매 해제',
            parsed.reason ?? '사용자 요청으로 자율 운용과 실시간 구독을 해제했습니다.',
          );
        });
        if (this.pendingEvents.length > pendingBeforeEvent) {
          hitBusy = true;
        }
      } catch {
        hitBusy = true;
      }
    }

    if (this.hasPendingPersistence()) {
      this.schedulePendingPersistenceFlush();
    }
    if (!this.dedicatedRun && this.kis.configured()) {
      try {
        this.releaseOwnedAccountLease();
      } catch {
        // 무장 해제 시 lease 해제 오류 무시
      }
    }

    return this.snapshot({ skipPendingFlush: hitBusy });
  }

  private enterDefenseOnly(reason: string): void {
    const targetPhase: PaperAutopilotPhase = this.protectiveOnlyLatch
      ? 'protective_only'
      : 'defense_only_rest';
    const changed = this.wsMode !== 'defense_only_rest' || (this.armed && this.phase !== targetPhase);
    this.wsMode = 'defense_only_rest';
    this.wsConnectStartedAtMs = -Infinity;
    this.liveWsEstablishedAtMs = -Infinity;
    if (this.armed) {
      this.phase = targetPhase;
    }
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    const attemptIndex = this.wsReconnectAttempts;
    if (attemptIndex === 0 || !Number.isFinite(this.wsDisconnectStartedAtMs)) {
      this.wsDisconnectStartedAtMs = nowMs;
      this.wsYieldedInCurrentDisconnect = false;
      this.lastRecordedWsYieldOutcome = null;
    }
    this.wsReconnectAttempts += 1;
    const isBenignSkip =
      reason === 'KIS_HTS_ID 미주입으로 WebSocket 연결 생략' ||
      reason === '실시간 구독 대상 종목 없음';
    const hasReusableSameDayKey =
      Boolean(this.realtime.configuredApprovalKey()) &&
      this.realtime.morningRun().session === day;
    const isFastInitialReconnect = attemptIndex === 0 && hasReusableSameDayKey && !isBenignSkip;
    let backoffMs: number;
    if (attemptIndex === 0 && hasReusableSameDayKey) {
      // 1차 일시 연결 단절(KIS 모의 브로커 정각 세션 리셋 등): 당일 유효 approval_key를 재사용하여 1,000~2,500ms 단일 지터 샘플 후 재연결한다.
      // 재구독 ACK 및 REST 대조(onReady)가 완료되기 전까지는 Fail-Closed DEFENSE_ONLY 상태를 엄격히 유지한다.
      const sampledDelayMs = isFastInitialReconnect
        ? computeWsInitialReconnectDelayMs(this.sampleRawRandom())
        : AUTOPILOT_WS_INITIAL_RECONNECT_MS;
      backoffMs = sampledDelayMs;
      this.wsInitialReconnectDelayMs = sampledDelayMs;
    } else {
      this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
      const expBackoffMs = Math.min(
        300_000,
        AUTOPILOT_WS_RETRY_BASE_MS * 2 ** Math.min(5, Math.max(0, attemptIndex - 1)),
      );
      const approvalCooldownMs =
        typeof this.kis.approvalCooldownRemainingMs === 'function'
          ? this.kis.approvalCooldownRemainingMs(nowMs)
          : 60_000;
      backoffMs = Math.max(expBackoffMs, approvalCooldownMs);
    }
    this.nextWsReconnectAtMs = nowMs + backoffMs;
    if (isBenignSkip) {
      this.clearWsReconnectTimer();
    } else {
      this.scheduleWsReconnectTimer(backoffMs);
      this.wsInitialFastReconnectPending = isFastInitialReconnect;
    }
    if (changed) {
      this.recordEvent(
        'warning',
        'ws_mode',
        this.protectiveOnlyLatch
          ? '보호 전용 REST 감시 전환'
          : 'DEFENSE_ONLY 방어 모드 전환',
        `${reason} · 신규 매수를 0건으로 차단하고 보유 종목 보호매도 감시만 유지합니다.`,
      );
      if (!isBenignSkip) {
        this.notifier?.notifyP0({
          eventType: 'feed_degraded',
          entityKey: this.accountKey(),
          title: '장중 실시간 시세 단절 · REST 방어 모드 전환',
          detail: `${reason} · 신규 매수를 차단하고 REST 보호매도 감시로 전환했습니다.`,
          severity: 'warning',
        });
      }
    }
  }

  private async tryEstablishWsOrFallback(
    day: string,
    codes: string[],
    expectedGen = this.armGeneration,
  ): Promise<void> {
    if (this.closed || !this.armed || this.phase === 'halted' || expectedGen !== this.armGeneration) {
      return;
    }
    if (this.wsEstablishInFlight) {
      if (this.wsMode === 'defense_only_rest') {
        this.pendingReconnect = true;
      }
      return;
    }
    this.wsEstablishInFlight = true;
    const myEstablishSeq = ++this.wsEstablishSeq;
    const dayCompact = day.replaceAll('-', '');
    try {
      const htsId = this.realtime.configuredHtsId();
      if (!htsId || codes.length === 0) {
        if (htsId && codes.length === 0 && this.realtime.socketOwner() !== 'autopilot') {
          try {
            this.realtime.reserveAutopilot(expectedGen);
          } catch (reserveErr) {
            const reserveDetail =
              reserveErr instanceof Error
                ? reserveErr.message
                : '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패';
            this.enterDefenseOnly(reserveDetail);
            this.handleSupervisorError(reserveErr, '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패');
            return;
          }
        }
        this.enterDefenseOnly(
          !htsId
            ? 'KIS_HTS_ID 미주입으로 WebSocket 연결 생략'
            : '실시간 구독 대상 종목 없음',
        );
        return;
      }

      // #441 Nit: 장중 재구독/초기 구독 진입 즉시(비동기 approvalKey 발급 대기 포함) phase='arming'으로 표기해 상태 불일치를 제거한다.
      if (!this.protectiveOnlyLatch && this.phase === 'live_ws') {
        this.phase = 'arming';
      }
      let approvalKey = this.realtime.configuredApprovalKey();
      const rtSessionDate = this.realtime.morningRun().session;
      // 1차 일시 끊김 재연결(wsReconnectAttempts === 1)에서는 당일 발급된 유효 approval_key를 재사용해
      // 불필요한 60초 재발급 쿨다운 지연과 일일 20회 발급 상한 소진을 방지한다.
      // 재사용 재연결까지 연속 실패한 2차 이상 시도(wsReconnectAttempts >= 2) 또는 당일 키 부재 시에만 새 접속키를 발급한다.
      if (!approvalKey || rtSessionDate !== day || this.wsReconnectAttempts >= 2) {
        approvalKey = await this.kis.issueApprovalKey({ now: this.now });
      }
      const preSessionNowMs = this.now();
      if (
        this.closed ||
        !this.armed ||
        (this.phase as PaperAutopilotPhase) === 'halted' ||
        expectedGen !== this.armGeneration ||
        myEstablishSeq !== this.wsEstablishSeq ||
        !this.isWithinRegularSession(day, preSessionNowMs) ||
        afterCloseBuffer(dayCompact, preSessionNowMs, this.effectiveNoticeFor(day))
      ) {
        return;
      }

      const confirmedWsHours = resolveConfirmedKrxHours(day, this.effectiveNoticeFor(day));
      if (!confirmedWsHours) return;
      this.realtime.setSession(
        {
          approvalKey,
          htsId,
          session: {
            date: day,
            open: confirmedWsHours.open,
            close: confirmedWsHours.close,
            verified: true,
          },
        },
        'autopilot',
        expectedGen,
      );
      this.clearWsReconnectTimer();
      this.clearOpeningWsJitterTimer();
      // 비동기 approvalKey 발급 대기 중 후속 재구독 집합이 도착했다면 구 집합 소켓을 열지 않고 즉시 최신 집합으로 병합한다(#441 Minor 3).
      let effectiveCodes = codes;
      if (
        this.pendingWsResubscribe !== null &&
        this.pendingWsResubscribe.day === day &&
        this.pendingWsResubscribe.expectedGen === expectedGen
      ) {
        const latestPending = this.pendingWsResubscribe;
        this.pendingWsResubscribe = null;
        if (latestPending.codes.length === 0) {
          this.realtime.stopAutopilot(expectedGen);
          try {
            this.realtime.reserveAutopilot(expectedGen);
          } catch (reserveErr) {
            const reserveDetail =
              reserveErr instanceof Error
                ? reserveErr.message
                : '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패';
            this.enterDefenseOnly(reserveDetail);
            this.handleSupervisorError(reserveErr, '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패');
            return;
          }
          this.enterDefenseOnly('실시간 구독 대상 종목 없음');
          return;
        }
        effectiveCodes = latestPending.codes;
      }
      this.wsMode = 'connecting';
      this.wsConnectStartedAtMs = this.now();
      this.realtime.startAutopilot(effectiveCodes, expectedGen);
      // 동기 모의 소켓이 즉시 open + ACK를 완료한 경우 autoReconcile 종료까지 짧게 합류
      await Promise.resolve();
      const postOpenNowMs = this.now();
      const outsideRegularSession = !this.isWithinRegularSession(day, postOpenNowMs);
      const reachedCloseBuffer = afterCloseBuffer(
        dayCompact,
        postOpenNowMs,
        this.effectiveNoticeFor(day),
      );
      if (
        this.closed ||
        !this.armed ||
        (this.phase as PaperAutopilotPhase) === 'halted' ||
        expectedGen !== this.armGeneration ||
        outsideRegularSession ||
        reachedCloseBuffer
      ) {
        this.realtime.stopAutopilot(expectedGen);
        if (
          !this.closed &&
          this.armed &&
          (this.phase as PaperAutopilotPhase) !== 'halted' &&
          expectedGen === this.armGeneration &&
          (outsideRegularSession || reachedCloseBuffer)
        ) {
          this.wsMode = 'idle';
          this.wsConnectStartedAtMs = -Infinity;
        }
        return;
      }
      if (myEstablishSeq !== this.wsEstablishSeq) {
        if ((this.wsMode as PaperAutopilotWsMode) === 'idle') {
          this.realtime.stopAutopilot(expectedGen);
        }
        return;
      }
      if (this.realtime.status().phase === 'ready' && this.realtime.socketOwner() === 'autopilot') {
        this.wsMode = 'live_ws';
        this.wsReconnectAttempts = 0;
        this.nextWsReconnectAtMs = -Infinity;
        this.wsConnectStartedAtMs = -Infinity;
        this.wsDisconnectStartedAtMs = -Infinity;
        this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
        this.wsYieldedInCurrentDisconnect = false;
        this.lastRecordedWsYieldOutcome = null;
        this.yieldedToAutoReconcile = false;
        this.lastAutoReconcileUrgentPollMs = -Infinity;
        this.lastOpeningSweepUrgentPollMs = -Infinity;
        this.liveWsEstablishedAtMs = this.now();
        this.phase = this.protectiveOnlyLatch ? 'protective_only' : 'live_ws';
      } else if (this.wsMode === 'connecting') {
        // 아직 구독/대조 진행 중이면 live_ws 전환 전까지 매수는 닫혀 있음(장중 재연결 시 기존 defense_only_rest 유지)
        this.phase = this.protectiveOnlyLatch
          ? 'protective_only'
          : this.phase === 'defense_only_rest'
            ? 'defense_only_rest'
            : 'arming';
      }
    } catch (err) {
      const catchNowMs = this.now();
      if (
        this.closed ||
        !this.armed ||
        (this.phase as PaperAutopilotPhase) === 'halted' ||
        expectedGen !== this.armGeneration ||
        myEstablishSeq !== this.wsEstablishSeq ||
        !this.isWithinRegularSession(day, catchNowMs) ||
        afterCloseBuffer(dayCompact, catchNowMs, this.effectiveNoticeFor(day))
      ) {
        return;
      }
      this.enterDefenseOnly(
        err instanceof Error ? err.message : 'WebSocket 접속키 발급 또는 연결 실패',
      );
    } finally {
      this.wsEstablishInFlight = false;
      if (
        this.pendingWsResubscribe !== null &&
        !this.wsResubscribeInFlight &&
        !this.closed &&
        this.armed &&
        !this.protectiveOnlyLatch &&
        (this.phase as PaperAutopilotPhase) !== 'halted'
      ) {
        this.wsResubscribeInFlight = true;
        void this.drainPendingWsResubscribe();
      }
    }
  }

  /**
   * 장후 마감(`post_close_done`) 이후 새 KRX 거래일(D+1) 진입 시 자동으로 계좌 대조·기준자산·`SignalBook`·이월 포지션 승계를 초기화한다.
   */
  private async rolloverToNewTradingDay(day: string, expectedGen: number): Promise<void> {
    if (!this.armed || expectedGen !== this.armGeneration) return;
    if (this.protectiveOnlyLatch) {
      // Sticky Mode Latch: protective_only 캡이 활성화된 상태에서는 익일 자동 전환으로도 일반 매수 가능 상태로 승격할 수 없다.
      ++this.wsEstablishSeq;
      this.clearOpeningWsJitterTimer();
      if (this.realtime.socketOwner() === 'autopilot') {
        this.realtime.stopAutopilot(expectedGen);
      }
      this.wsMode = 'idle';
      this.phase = 'protective_only';
      return;
    }
    const account = this.accountKey();
    if (account === 'unconfigured') return;

    this.tryFlushPendingPersistence();
    this.store.rotateSettledPaperOrders(day.replaceAll('-', ''));
    const preRefreshVerified = this.inMemoryUnverifiedKeys.has(`${account}:${day}`)
      ? null
      : this.resolveVerifiedOpeningBaseline(account, day);
    const priorLatchBeforeRefresh = this.store.autopilotLossLatch(account, day);
    const priorBaselineStateBeforeRefresh = this.store.autopilotBaselineState(account, day);

    ++this.wsEstablishSeq;
    if (this.realtime.socketOwner() === 'autopilot') {
      this.realtime.stopAutopilot(expectedGen);
    }
    this.realtime.reserveAutopilot(expectedGen);
    this.clearWsReconnectTimer();
    this.clearOpeningWsJitterTimer();
    this.wsReconnectAttempts = 0;
    this.nextWsReconnectAtMs = -Infinity;
    this.wsConnectStartedAtMs = -Infinity;
    this.wsDisconnectStartedAtMs = -Infinity;
    this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
    this.wsYieldedInCurrentDisconnect = false;
    this.lastRecordedWsYieldOutcome = null;
    this.yieldedToAutoReconcile = false;
    this.lastAutoReconcileUrgentPollMs = -Infinity;
    this.lastOpeningSweepUrgentPollMs = -Infinity;
    this.liveWsEstablishedAtMs = -Infinity;
    this.lastDefensePollMs = -Infinity;
    this.inFlightSignalKeys.clear();
    this.shadowRecordedKeys.clear();
    this.blockedAlertCooldownUntil.clear();
    this.settlementReallocHoldWarnUntil.clear();
    this.pendingWsResubscribe = null;
    this.pendingSettlementReallocInput = null;

    const refreshed = await this.queue.enqueue(1, () => this.paper.refresh(true));
    if (!this.armed || expectedGen !== this.armGeneration) return;

    this.checkRuntimeSafetyGuards(day);
    if (!this.armed) return;
    if (refreshed.orders.some((o) => o.status === 'unknown' || o.status === 'sending')) {
      this.haltInternal('unknown_order', '익일 거래일 전환 대조에서 미해결 주문이 감지되어 자율 운용을 정지했습니다.');
      return;
    }

    const rollNowMs = this.now();
    const confirmedRollHours = resolveConfirmedKrxHours(day, this.effectiveNoticeFor(day));
    const sessionOpenMs = confirmedRollHours
      ? Date.parse(`${day}T${confirmedRollHours.open}:00+09:00`)
      : Number.POSITIVE_INFINITY;
    const isPreOpen = !this.isPostOpenCutoff(day, rollNowMs);
    const nowIso = new Date(rollNowMs).toISOString();

    const cfg = this.store.autopilotConfig();
    const effectiveDailyLoss = Math.min(cfg.policy.dailyLossLimit, this.store.read().risk.dailyLoss);
    const totalEquity = refreshed.connection.balance?.totalEquity ?? 0;

    let resolvedBase = this.resolveConservativeBaselineEquity({
      account,
      day,
      connection: refreshed.connection,
      localOrders: refreshed.orders,
      brokerOrders: refreshed.brokerOrders,
      isPreOpen,
      preRefreshVerified,
      priorLatchBeforeRefresh,
      priorBaselineStateBeforeRefresh,
    });
    if (resolvedBase.unverified) {
      this.persistUnverifiedBaselineState(
        account,
        day,
        rollNowMs,
        resolvedBase.unverifiedReason,
      );
    } else if (resolvedBase.preOpenVerified) {
      this.store.saveAutopilotBaselineState(account, day, {
        unverified: false,
        preOpenVerified: true,
        reason: null,
        updatedAt: nowIso,
      });
    }

    const latch = this.store.seedOrRaiseAutopilotBaseline({
      account,
      day,
      currentEquity: totalEquity,
      candidateBaselineEquity: resolvedBase.candidateBaseline,
      dailyLossLimit: effectiveDailyLoss,
      nowIso,
    });
    if (latch.newlyLocked) {
      const rollLossDetail =
        '전일 마감 기준자산 대비 기발생 손실이 한도 이상이어서 신규 매수를 차단하고 보호매도만 유지합니다.';
      this.recordEvent(
        'warning',
        'loss_latched',
        `익일(${day}) 전환 시 일일 손실 래치 잠금`,
        rollLossDetail,
      );
      this.emitLossLatchHaltedAlert(account, day, rollLossDetail);
    }
    if (resolvedBase.unverified && resolvedBase.unverifiedReason) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code: '',
        intent: 'entry',
        reasonKey: 'BASELINE_UNVERIFIED',
        title: '개장 기준자산 미검증 신규 매수 보류 (baselineUnverified)',
        detail: resolvedBase.unverifiedReason,
        cooldownMs: 300_000,
      });
    }

    const rollBackfill = await this.runPreOpenBackfillWithBoundedWait({
      day,
      maxWaitMs: this.preOpenRolloverBackfillWaitMs,
      mode: 'rollover',
    });
    if (!this.armed || expectedGen !== this.armGeneration) return;

    const promoted = cfg.policy.useStudioCandidates
      ? (this.readPromotedStudioCandidates?.() ?? [])
      : [];
    const rollBuildStartRiskRev = this.observeCurrentRisk().observedRev;
    const freshBook = await buildAutopilotSignalBook({
      store: this.store,
      kis: this.kis,
      account,
      day,
      nowMs: this.now(),
      openTime: confirmedRollHours?.open ?? '09:00',
      policy: cfg.policy,
      connection: refreshed.connection,
      promotedStudioCandidates: promoted,
      exchangeNotice: this.effectiveNoticeFor(day),
    });
    if (!this.armed || expectedGen !== this.armGeneration) return;

    this.commitSignalBookWithRiskGuard({
      account,
      day,
      candidateBook: freshBook,
      buildPolicy: cfg.policy,
      buildStartRiskRev: rollBuildStartRiskRev,
      connection: refreshed.connection,
      nowIso,
    });
    if (rollBackfill.pendingRebuild && rollBackfill.expectedPriorCompact) {
      this.attachPreOpenBackfillRebuildWatcher({
        account,
        day,
        expectedGen,
        expectedPriorCompact: rollBackfill.expectedPriorCompact,
      });
    }
    this.recordOpeningHoldingsSnapshot(
      account,
      day,
      refreshed.connection,
      refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
      isPreOpen,
    );
    this.syncPositionsFromConnection(refreshed.connection, day, {
      brokerOrders: refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
      rangeMeta: refreshed.autopilotRangeMeta,
    });

    const postRollBookNowMs = this.now();
    if (this.isPostOpenCutoff(day, postRollBookNowMs)) {
      const postRollBookIso = new Date(postRollBookNowMs).toISOString();
      if (isPreOpen) {
        resolvedBase = this.resolveConservativeBaselineEquity({
          account,
          day,
          connection: refreshed.connection,
          localOrders: refreshed.orders,
          brokerOrders: refreshed.brokerOrders,
          isPreOpen: false,
          preRefreshVerified,
          priorLatchBeforeRefresh,
          priorBaselineStateBeforeRefresh,
        });
        if (resolvedBase.unverified) {
          this.persistUnverifiedBaselineState(
            account,
            day,
            postRollBookNowMs,
            resolvedBase.unverifiedReason,
          );
          if (resolvedBase.unverifiedReason) {
            this.recordThrottledOrderBlocked({
              level: 'warning',
              day,
              code: '',
              intent: 'entry',
              reasonKey: 'BASELINE_UNVERIFIED',
              title: '개장 기준자산 미검증 신규 매수 보류 (baselineUnverified)',
              detail: resolvedBase.unverifiedReason,
              cooldownMs: 300_000,
            });
          }
        }
        const postBookLatch = this.store.seedOrRaiseAutopilotBaseline({
          account,
          day,
          currentEquity: totalEquity,
          candidateBaselineEquity: resolvedBase.candidateBaseline,
          dailyLossLimit: effectiveDailyLoss,
          nowIso: postRollBookIso,
        });
        if (postBookLatch.newlyLocked) {
          const postRollLossDetail =
            '전일 마감 기준자산 대비 기발생 손실이 한도 이상이어서 신규 매수를 차단하고 보호매도만 유지합니다.';
          this.recordEvent(
            'warning',
            'loss_latched',
            `익일(${day}) 전환 시 일일 손실 래치 잠금`,
            postRollLossDetail,
          );
          this.emitLossLatchHaltedAlert(account, day, postRollLossDetail);
        }
      }
      this.ensurePostOpenBaselineStatePersisted(
        account,
        day,
        postRollBookNowMs,
        resolvedBase.unverifiedReason,
      );
    }

    this.activeDay = day;
    if (resolvedBase.preOpenVerified && !resolvedBase.unverified) {
      this.dayPreOpenVerifiedFor = day;
    } else if (this.dayPreOpenVerifiedFor === day) {
      this.dayPreOpenVerifiedFor = null;
    }
    this.recordEvent(
      'info',
      'signal_book',
      `익일(${day}) 거래일 자동 전환 및 SignalBook 확정`,
      `이월 포지션 및 신규 후보 ${freshBook.candidates.length}종목 · 구독 ${freshBook.subscribedCodes.length}종목`,
    );

    const dayCompact = day.replaceAll('-', '');
    const currentNow = this.now();
    if (this.isPostOpenCutoff(day, currentNow)) {
      this.ensurePostOpenBaselineStatePersisted(
        account,
        day,
        currentNow,
        resolvedBase.unverifiedReason,
      );
    }
    if (afterCloseBuffer(dayCompact, currentNow, this.effectiveNoticeFor(day))) {
      ++this.wsEstablishSeq;
      this.realtime.stopAutopilot(expectedGen);
      if (cfg.policy.autoPostClose) {
        await this.runPostCloseIfDue(day);
      }
      this.phase = 'post_close_done';
      this.wsMode = 'idle';
    } else if (!confirmedRollHours || currentNow < sessionOpenMs) {
      this.realtime.reserveAutopilot(expectedGen);
      this.phase = 'pre_open_ready';
      this.wsMode = 'idle';
    } else if (this.isWithinRegularSession(day, currentNow)) {
      await this.tryEstablishWsOrFallback(day, freshBook.subscribedCodes, expectedGen);
    } else {
      this.realtime.reserveAutopilot(expectedGen);
      this.phase = 'defense_only_rest';
      this.wsMode = 'defense_only_rest';
    }
    if (this.armed && expectedGen === this.armGeneration) {
      this.ensurePostOpenBaselineStatePersisted(
        account,
        day,
        this.now(),
        resolvedBase.unverifiedReason,
      );
    }
  }

  /**
   * `live_ws` 상태에서 REST 방어 감시가 필요한 관리 보유 종목 집합을 도출한다.
   * 1) WS 18종목 구독 상한 초과 미구독 보유분
   * 2) WS 구독 목록에 있으나 `live_ws` 진입 이후 실시간 시세가 `staleThresholdMs`(기본 30초) 이상 갱신되지 않은 무틱 보유분(좀비 세션 손절 공백 차단)
   */
  private liveWsDefenseTargetCodes(account: string, nowMs: number): Set<string> {
    const subscribed = new Set(this.realtime.autopilotSubscribedCodes());
    const silenceMs = Math.max(5_000, (this.paper.timingPolicy?.silenceSeconds ?? 45) * 1_000);
    const staleThresholdMs = Math.min(AUTOPILOT_LIVE_WS_STALE_HOLDING_MS, silenceMs);
    const targets = new Set<string>();
    for (const p of this.store.autopilotPositions(account)) {
      if (p.qty <= 0 || !p.managedByAutopilot) continue;
      if (!subscribed.has(p.code)) {
        targets.add(p.code);
        continue;
      }
      if ((p.managedQty ?? p.qty) <= 0) continue;
      const posObsMs = this.getPositionObservedAtMs(p);
      const baselineMs = Math.max(
        Number.isFinite(posObsMs) ? posObsMs : -Infinity,
        Number.isFinite(this.liveWsEstablishedAtMs) ? this.liveWsEstablishedAtMs : -Infinity,
      );
      if (!Number.isFinite(baselineMs) || nowMs - baselineMs >= staleThresholdMs) {
        targets.add(p.code);
      }
    }
    return targets;
  }

  private recordWsReconnectYieldOutcome(
    level: PaperAutopilotEvent['level'],
    outcome: WsReconnectYieldOutcome,
    detail: string,
    code?: string,
  ): void {
    if (this.lastRecordedWsYieldOutcome === outcome) {
      return;
    }
    this.lastRecordedWsYieldOutcome = outcome;
    const titleByOutcome: Record<WsReconnectYieldOutcome, string> = {
      fresh_yield: '1차 WS 재연결 방어 폴링 양보',
      stale_no_yield: '1차 WS 재연결 양보 생략 (시세 미검증·노후)',
      near_stop_no_yield: '1차 WS 재연결 양보 생략 (손절 근접·이탈)',
      deadline_expired: '1차 WS 재연결 양보 데드라인 만료 · 방어 폴링 재개',
    };
    this.recordEvent(level, 'ws_mode', titleByOutcome[outcome], `[${outcome}] ${detail}`, code);
  }

  /**
   * 1차 단기 WS 재연결(`<= 3,000ms`) 창에서 보유 관리 종목에 대해 방어 폴링 양보(`fresh_yield`)가 안전한지 전수 검증한다(`#491`, `#527` 조건 4).
   * - 미구독 보유 종목, `near_stop`(`stopDistancePct <= 1.0%`), `lastPriceObservedAt` 누락(`updatedAt` 단독 폴백 금지),
   *   음수/미래 시각(`< 0`) 또는 보유 생존 한도(`<= 30_000ms`)를 초과한 `obsAgeMs`·당일 `exchAgeMs`가 1종목이라도 있으면 즉시 양보를 거부한다.
   */
  private evaluateHeldPositionsForInitialWsYield(
    allPositions: readonly PaperAutopilotPositionState[],
    reconnectCodes: readonly string[],
    dayIso: string,
    nowMs: number,
  ):
    | { readonly yield: true; readonly managedCount: number }
    | {
        readonly yield: false;
        readonly reason: 'stale_no_yield' | 'near_stop_no_yield';
        readonly code?: string;
        readonly detail: string;
      } {
    const managedPositions = allPositions.filter(
      (p) => p.managedByAutopilot && p.qty > 0 && (p.managedQty ?? p.qty) > 0,
    );
    const reconnectCodeSet = new Set(reconnectCodes);
    const silenceMs = Math.max(5_000, (this.paper.timingPolicy?.silenceSeconds ?? 45) * 1_000);
    const maxHoldingYieldAgeMs = Math.min(AUTOPILOT_LIVE_WS_STALE_HOLDING_MS, silenceMs);

    let firstStaleFailure: { code: string; detail: string } | null = null;

    for (const pos of managedPositions) {
      if (!reconnectCodeSet.has(pos.code)) {
        firstStaleFailure ??= {
          code: pos.code,
          detail: `관리 보유 종목(${pos.code})이 재연결 구독 집합에 포함되지 않아 즉시 REST 방어 폴링을 실행합니다.`,
        };
        continue;
      }
      if (
        pos.currentPrice === null ||
        typeof pos.currentPrice !== 'number' ||
        !Number.isFinite(pos.currentPrice) ||
        pos.currentPrice <= 0
      ) {
        firstStaleFailure ??= {
          code: pos.code,
          detail: `관리 보유 종목(${pos.code})의 유효 현재가가 없어 즉시 REST 방어 폴링을 실행합니다.`,
        };
        continue;
      }
      if (typeof pos.lastPriceObservedAt !== 'string' || pos.lastPriceObservedAt.length === 0) {
        firstStaleFailure ??= {
          code: pos.code,
          detail: `관리 보유 종목(${pos.code})의 명시적 시세 관측 시각(lastPriceObservedAt)이 없어 즉시 REST 방어 폴링을 실행합니다.`,
        };
        continue;
      }
      const obsMs = Date.parse(pos.lastPriceObservedAt);
      const obsAgeMs = nowMs - obsMs;
      if (
        !Number.isFinite(obsMs) ||
        !Number.isFinite(obsAgeMs) ||
        obsAgeMs < 0 ||
        obsAgeMs > maxHoldingYieldAgeMs
      ) {
        firstStaleFailure ??= {
          code: pos.code,
          detail: `관리 보유 종목(${pos.code})의 시세 관측 경과(${Number.isFinite(obsAgeMs) ? `${Math.round(obsAgeMs)}ms` : 'invalid'})가 허용 범위(0..${maxHoldingYieldAgeMs}ms)를 벗어나 즉시 REST 방어 폴링을 실행합니다.`,
        };
        continue;
      }
      const hasSameDayWsMeta =
        pos.lastWsExchangeDay === dayIso ||
        (pos.lastWsExchangeDay === undefined && pos.lastWsExchangeAtMs !== undefined);
      if (hasSameDayWsMeta) {
        if (pos.lastWsExchangeAtMs === undefined || !Number.isFinite(pos.lastWsExchangeAtMs)) {
          firstStaleFailure ??= {
            code: pos.code,
            detail: `관리 보유 종목(${pos.code})의 당일 WS 거래소 체결 시각이 비유한하여 즉시 REST 방어 폴링을 실행합니다.`,
          };
          continue;
        }
        const rawExchAgeMs = nowMs - pos.lastWsExchangeAtMs;
        if (!Number.isFinite(rawExchAgeMs) || rawExchAgeMs < 0) {
          firstStaleFailure ??= {
            code: pos.code,
            detail: `관리 보유 종목(${pos.code})의 당일 WS 거래소 체결 시각이 미래(경과 ${Number.isFinite(rawExchAgeMs) ? `${Math.round(rawExchAgeMs)}ms` : 'invalid'})여서 즉시 REST 방어 폴링을 실행합니다.`,
          };
          continue;
        }
        const sameDayExchMs = this.getEffectiveSameDayExchangeTsMs(pos, dayIso);
        if (sameDayExchMs !== undefined) {
          const exchAgeMs = nowMs - sameDayExchMs;
          if (!Number.isFinite(exchAgeMs) || exchAgeMs < 0 || exchAgeMs > maxHoldingYieldAgeMs) {
            firstStaleFailure ??= {
              code: pos.code,
              detail: `관리 보유 종목(${pos.code})의 당일 WS 거래소 체결 경과(${Number.isFinite(exchAgeMs) ? `${Math.round(exchAgeMs)}ms` : 'invalid'})가 허용 범위(0..${maxHoldingYieldAgeMs}ms)를 벗어나 즉시 REST 방어 폴링을 실행합니다.`,
            };
            continue;
          }
        }
      }

      if (
        typeof pos.effectiveStopPrice !== 'number' ||
        !Number.isFinite(pos.effectiveStopPrice) ||
        pos.effectiveStopPrice <= 0 ||
        pos.currentPrice <= pos.effectiveStopPrice
      ) {
        return {
          yield: false,
          reason: 'near_stop_no_yield',
          code: pos.code,
          detail: `관리 보유 종목(${pos.code})이 유효 손절선 이하이거나 손절선이 미설정되어 즉시 REST 방어 폴링을 실행합니다.`,
        };
      }
      const stopDistancePct =
        ((pos.currentPrice - pos.effectiveStopPrice) / pos.effectiveStopPrice) * 100;
      if (!Number.isFinite(stopDistancePct) || stopDistancePct <= AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT) {
        return {
          yield: false,
          reason: 'near_stop_no_yield',
          code: pos.code,
          detail: `관리 보유 종목(${pos.code})의 손절 여유(${stopDistancePct.toFixed(2)}%)가 안전 버퍼(${AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT.toFixed(1)}%) 이하이므로 즉시 REST 방어 폴링을 실행합니다.`,
        };
      }
    }

    if (firstStaleFailure !== null) {
      return {
        yield: false,
        reason: 'stale_no_yield',
        code: firstStaleFailure.code,
        detail: firstStaleFailure.detail,
      };
    }

    return { yield: true, managedCount: managedPositions.length };
  }

  /**
   * 수퍼바이저 주기 점검(캘린더 만료 감시 · 익일 D+1 자동 전환 · 개장 전환 · `DEFENSE_ONLY`/초과 보유분 폴링 · WS 재연결 · 장후 마감).
   */
  async runSupervisorTick(): Promise<void> {
    if (this.supervisorRunning) return;
    if (!this.armed) {
      this.tryFlushPendingPersistence();
      this.runIdlePreOpenBackfillIfDue();
      return;
    }
    this.supervisorRunning = true;
    const expectedGen = this.armGeneration;
    const errorSeqAtTickStart = this.supervisorErrorSeq;
    let yieldedInThisTick = false;
    const clearSupervisorBackoffIfHealthy = () => {
      if (
        !yieldedInThisTick &&
        this.supervisorErrorSeq === errorSeqAtTickStart &&
        !(Number.isFinite(this.nextSupervisorRetryAtMs) && this.now() < this.nextSupervisorRetryAtMs)
      ) {
        this.supervisorFailureCount = 0;
        this.nextSupervisorRetryAtMs = -Infinity;
      }
    };
    try {
      this.tryFlushPendingPersistence();
      const nowMs = this.now();
      const day = seoulDay(nowMs);
      this.ensurePostOpenBaselineStatePersisted(this.accountKey(), day, nowMs, undefined, {
        shortBusyTimeout: true,
      });

      this.checkRuntimeSafetyGuards(day);
      if (!this.armed || expectedGen !== this.armGeneration) return;
      if (!this.dedicatedRun && this.kis.configured() && this.activeLeaseHandleId !== null) {
        const supFp = this.kis.accountFingerprint();
        if (
          !this.accountLease.verifyActiveOwnershipOnDisk(supFp, this.activeLeaseHandleId, {
            enforceTtl: false,
          })
        ) {
          this.handleAccountLeaseLost(
            '수퍼바이저 점검 중 디스크 계좌 Lease 소유권 상실(타 인스턴스 회수 또는 해제)이 감지되어 자율 운용을 즉시 해제했습니다.',
          );
          return;
        }
      }

      if (nowMs < this.nextSupervisorRetryAtMs) {
        return;
      }

      // 익일(D+1) 새 KRX 거래일 감지 시 post_close_done 등에서 자동 재개 (00:00~07:59 KST 야간 점검 중에는 네트워크 호출 대기)
      if (this.activeDay !== null && day > this.activeDay) {
        if (this.protectiveOnlyLatch) {
          ++this.wsEstablishSeq;
          this.clearOpeningWsJitterTimer();
          if (this.realtime.socketOwner() === 'autopilot') {
            this.realtime.stopAutopilot(expectedGen);
          }
          this.wsMode = 'idle';
          this.phase = 'protective_only';
          clearSupervisorBackoffIfHealthy();
          return;
        }
        if (!isKrxTradingDay(day)) {
          ++this.wsEstablishSeq;
          this.clearOpeningWsJitterTimer();
          if (this.realtime.socketOwner() === 'autopilot') {
            this.realtime.stopAutopilot(expectedGen);
          }
          this.activeDay = day;
          this.wsMode = 'idle';
          clearSupervisorBackoffIfHealthy();
          return;
        }
        const rolloverReadyMs = Date.parse(`${day}T08:00:00+09:00`);
        if (Number.isFinite(rolloverReadyMs) && nowMs < rolloverReadyMs) {
          ++this.wsEstablishSeq;
          this.clearOpeningWsJitterTimer();
          if (this.realtime.autopilotSubscribedCodes().length > 0) {
            this.realtime.stopAutopilot(expectedGen);
          }
          this.realtime.reserveAutopilot(expectedGen);
          this.wsMode = 'idle';
          this.phase = 'pre_open_ready';
          clearSupervisorBackoffIfHealthy();
          return;
        }
        await this.rolloverToNewTradingDay(day, expectedGen);
        if (!this.armed || expectedGen !== this.armGeneration) return;
      } else if (this.activeDay === null) {
        this.activeDay = day;
      }

      const cfg = this.store.autopilotConfig();
      const postRollNowMs = this.now();
      const postRollDay = seoulDay(postRollNowMs);
      const postRollDayCompact = postRollDay.replaceAll('-', '');
      const account = this.accountKey();
      this.ensurePostOpenBaselineStatePersisted(account, postRollDay, postRollNowMs, undefined, {
        shortBusyTimeout: true,
      });

      const effectiveCloseNotice = this.effectiveNoticeFor(postRollDay);
      if (afterCloseBuffer(postRollDayCompact, postRollNowMs, effectiveCloseNotice)) {
        this.clearWsReconnectTimer();
        this.clearOpeningWsJitterTimer();
        ++this.wsEstablishSeq;
        if (this.realtime.socketOwner() === 'autopilot') {
          this.realtime.stopAutopilot(expectedGen);
        }
        this.wsMode = 'idle';
        if (!this.protectiveOnlyLatch && cfg.policy.autoPostClose && this.phase !== 'post_close_done') {
          const confirmedCloseHours = resolveConfirmedKrxHours(postRollDay, effectiveCloseNotice);
          if (confirmedCloseHours) {
            const closeBufferAtMs =
              Date.parse(`${postRollDay}T${confirmedCloseHours.close}:00+09:00`) + 600_000;
            const jitterOffsetMs = this.resolvePostCloseJitterOffsetMs(postRollDay);
            const jitterTargetMs = closeBufferAtMs + jitterOffsetMs;
            if (Number.isFinite(jitterTargetMs) && postRollNowMs < jitterTargetMs) {
              this.schedulePostCloseJitterTimer(jitterTargetMs - postRollNowMs, expectedGen);
              clearSupervisorBackoffIfHealthy();
              return;
            }
          }
        }
        this.clearPostCloseJitterTimer();
        if (!this.protectiveOnlyLatch && cfg.policy.autoPostClose) {
          await this.runPostCloseIfDue(postRollDay);
        }
        if (!this.armed || expectedGen !== this.armGeneration) return;
        this.wsMode = 'idle';
        this.phase = this.protectiveOnlyLatch ? 'protective_only' : 'post_close_done';
        clearSupervisorBackoffIfHealthy();
        return;
      }

      if (!this.isWithinRegularSession(postRollDay, postRollNowMs)) {
        if (this.phase === 'pre_open_ready' && !this.protectiveOnlyLatch) {
          this.tryRecoverDeferredPreOpenBackfill(account, postRollDay, expectedGen);
        }
        clearSupervisorBackoffIfHealthy();
        return;
      }

      const book = this.store.autopilotSignalBook(account, postRollDay)?.book ?? null;
      const codes = this.protectiveOnlyLatch
        ? this.store
            .autopilotPositions(account)
            .filter((p) => p.managedByAutopilot && p.qty > 0)
            .map((p) => p.code)
            .slice(0, MAX_AUTOPILOT_WS_SUBSCRIPTIONS)
        : (book?.subscribedCodes ?? []);

      if (this.phase === 'pre_open_ready') {
        const openCheckNowMs = this.now();
        this.ensurePostOpenBaselineStatePersisted(account, postRollDay, openCheckNowMs, undefined, {
          shortBusyTimeout: true,
        });
        const confirmedOpenHours = resolveConfirmedKrxHours(postRollDay, effectiveCloseNotice);
        if (confirmedOpenHours && confirmedOpenHours.open.endsWith(':00')) {
          const sessionOpenMs = Date.parse(`${postRollDay}T${confirmedOpenHours.open}:00+09:00`);
          const openingJitterOffsetMs = this.resolveOpeningWsSweepJitterOffsetMs(postRollDay);
          const openingJitterTargetMs = sessionOpenMs + openingJitterOffsetMs;
          if (
            Number.isFinite(openingJitterTargetMs) &&
            openCheckNowMs >= sessionOpenMs &&
            openCheckNowMs < openingJitterTargetMs
          ) {
            this.scheduleOpeningWsJitterTimer(openingJitterTargetMs - openCheckNowMs, expectedGen);
            // 개장 스윕 회피 지터(HH:00:07.0~08.5 KST) 대기 중에도 손절 근접(<=1.0%) 또는 18종목 초과 미구독 이월 보유분이
            // 존재하면 wsReconnectAttempts·feed_degraded 오염 없이 경량 kis.quote() 손절 점검을 즉시 병행한다.
            const openingSubscribedSet = new Set(codes);
            const urgentCarryoverTargets = this.store
              .autopilotPositions(account)
              .filter(
                (p) =>
                  p.managedByAutopilot &&
                  p.qty > 0 &&
                  (p.managedQty ?? p.qty) > 0 &&
                  (!openingSubscribedSet.has(p.code) || this.isPositionNearOrBelowStop(p)),
              );
            if (
              urgentCarryoverTargets.length > 0 &&
              !this.queue.hasHighPriorityPendingOrActive() &&
              openCheckNowMs - this.lastOpeningSweepUrgentPollMs >= 2_000
            ) {
              this.lastOpeningSweepUrgentPollMs = openCheckNowMs;
              await this.queue.enqueue(3, async () => {
                if (
                  !this.armed ||
                  expectedGen !== this.armGeneration ||
                  this.queue.hasHighPriorityPendingOrActive() ||
                  !this.isWithinRegularSession(postRollDay, this.now())
                ) {
                  return;
                }
                await this.pollPositionsForProtectiveStop(
                  postRollDay,
                  account,
                  urgentCarryoverTargets,
                  expectedGen,
                );
              });
            }
            clearSupervisorBackoffIfHealthy();
            return;
          }
        }
        this.clearOpeningWsJitterTimer();
        if (!this.wsEstablishInFlight && !this.wsResubscribeInFlight) {
          await this.tryEstablishWsOrFallback(postRollDay, codes, expectedGen);
        }
        if (!this.armed || expectedGen !== this.armGeneration) return;
        if ((this.wsMode as PaperAutopilotWsMode) !== 'defense_only_rest') {
          clearSupervisorBackoffIfHealthy();
          return;
        }
      }

      if (this.wsMode === 'defense_only_rest') {
        const htsId = this.realtime.configuredHtsId();
        if (
          !this.wsEstablishInFlight &&
          !this.wsResubscribeInFlight &&
          htsId &&
          codes.length > 0 &&
          postRollNowMs >= this.nextWsReconnectAtMs &&
          !this.queue.hasHighPriorityPendingOrActive()
        ) {
          await this.tryEstablishWsOrFallback(postRollDay, codes, expectedGen);
          if (!this.armed || expectedGen !== this.armGeneration) return;
          if ((this.wsMode as PaperAutopilotWsMode) === 'live_ws') {
            clearSupervisorBackoffIfHealthy();
            return;
          }
        }
        // tryEstablishWsOrFallback으로 방금 비동기 WS 재연결·구독 대조(connecting)가 시작된 직후에는
        // Realtime.autoReconcile()의 paper.refresh(true)와 중복 충돌(EGW00215 초당 건수 초과)하지 않도록 양보한다.
        if ((this.wsMode as PaperAutopilotWsMode) === 'defense_only_rest') {
          const allPositions = this.store.autopilotPositions(account);
          const heldCount = allPositions.length;
          const minIntervalMs = Math.max(heldCount * 2_500, 6_000);
          const defenseNowMs = this.now();
          if (!this.isWithinRegularSession(seoulDay(defenseNowMs), defenseNowMs)) {
            clearSupervisorBackoffIfHealthy();
            return;
          }
          if (defenseNowMs - this.lastDefensePollMs >= minIntervalMs) {
            const localOrders = this.store.paperOrders();
            const hasAmbiguousInFlightLocalOrder = localOrders.some(
              (o) => !o.notSent && (o.status === 'unknown' || o.status === 'sending'),
            );
            const effectiveInitialDelayMs = Math.min(
              AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS,
              Math.max(
                AUTOPILOT_WS_INITIAL_RECONNECT_MS,
                Number.isFinite(this.wsInitialReconnectDelayMs)
                  ? this.wsInitialReconnectDelayMs
                  : AUTOPILOT_WS_INITIAL_RECONNECT_MS,
              ),
            );
            const remainingMs = this.nextWsReconnectAtMs - defenseNowMs;
            const hasDisconnectStart = Number.isFinite(this.wsDisconnectStartedAtMs);
            const elapsed = hasDisconnectStart
              ? defenseNowMs - this.wsDisconnectStartedAtMs
              : heldCount === 0
                ? effectiveInitialDelayMs - remainingMs
                : Infinity;
            const supervisorBackoffBlocksYield =
              Number.isFinite(this.nextSupervisorRetryAtMs) &&
              (defenseNowMs < this.nextSupervisorRetryAtMs ||
                this.nextSupervisorRetryAtMs > this.nextWsReconnectAtMs);
            const commonYieldEligible =
              this.wsInitialFastReconnectPending &&
              this.wsReconnectAttempts === 1 &&
              this.hasActiveWsReconnectTimer() &&
              Number.isFinite(this.nextWsReconnectAtMs) &&
              remainingMs > 0 &&
              remainingMs <= effectiveInitialDelayMs &&
              elapsed >= 0 &&
              elapsed <= AUTOPILOT_WS_INITIAL_YIELD_MAX_MS &&
              elapsed < minIntervalMs &&
              Boolean(htsId) &&
              codes.length > 0 &&
              !hasAmbiguousInFlightLocalOrder &&
              !supervisorBackoffBlocksYield;

            if (heldCount > 0) {
              if (commonYieldEligible) {
                const evalRes = this.evaluateHeldPositionsForInitialWsYield(
                  allPositions,
                  codes,
                  postRollDay,
                  defenseNowMs,
                );
                if (evalRes.yield) {
                  yieldedInThisTick = true;
                  this.wsYieldedInCurrentDisconnect = true;
                  this.recordWsReconnectYieldOutcome(
                    'info',
                    'fresh_yield',
                    `관리 보유 ${evalRes.managedCount}종목 시세 생존(<=30s)·손절 여유(>1.0%) 확인 · 1차 재연결(${Math.round(remainingMs)}ms 잔여/${effectiveInitialDelayMs}ms)에 방어 폴링을 양보합니다.`,
                  );
                } else {
                  this.wsYieldedInCurrentDisconnect = false;
                  this.recordWsReconnectYieldOutcome(
                    evalRes.reason === 'near_stop_no_yield' ? 'warning' : 'info',
                    evalRes.reason,
                    evalRes.detail,
                    evalRes.code,
                  );
                  await this.runDefensePollOnce();
                }
              } else {
                const deadlineExpired =
                  hasDisconnectStart &&
                  elapsed >= 0 &&
                  (elapsed > AUTOPILOT_WS_INITIAL_YIELD_MAX_MS || elapsed >= minIntervalMs) &&
                  this.wsYieldedInCurrentDisconnect;
                this.wsYieldedInCurrentDisconnect = false;
                if (deadlineExpired) {
                  this.recordWsReconnectYieldOutcome(
                    'warning',
                    'deadline_expired',
                    `1차 WS 재연결 양보 데드라인 만료(경과 ${Math.round(elapsed)}ms) · 즉시 REST 방어 폴링을 재개합니다.`,
                  );
                }
                await this.runDefensePollOnce();
              }
            } else {
              // 무보유(heldCount === 0) 시 활성 로컬 미체결 주문이 0건이면 불필요한 REST 잔고·체결 전수조회를 생략한다(#460).
              // 활성 로컬 미체결 주문(accepted/partial)이 존재하더라도 1차 단기 재연결 창이 유효하면 곧 수행될 WS 재연결 및
              // autoReconcile(paper.refresh(true))에 양보해 supervisorRunning 장기 점유와 EGW00215 경합을 방지한다.
              const hasActiveLocalOpenOrder = localOrders.some(
                (o) =>
                  !o.notSent &&
                  ['sending', 'accepted', 'partial', 'unknown'].includes(o.status),
              );
              if (hasActiveLocalOpenOrder) {
                if (commonYieldEligible) {
                  yieldedInThisTick = true;
                } else {
                  await this.runDefensePollOnce();
                }
              }
            }
          }
        }
      } else if (this.wsMode === 'connecting') {
        // WS 핸드셰이크·구독 ACK가 지연되는 동안에도 autoReconcile 중복이 없을 때 보수적 주기로 보유분 손절 감시를 유지한다.
        // 1차 양보(<=3,000ms)와 connecting 정체를 합산한 단일 절대 데드라인(Math.max(connectElapsedMs, nowMs - wsDisconnectStartedAtMs) >= minIntervalMs) 도달 시 즉시 재개한다.
        const heldCount = this.store.autopilotPositions(account).length;
        const minIntervalMs = Math.max(heldCount * 2_500, 6_000);
        const connectingNowMs = this.now();
        const connectElapsedMs = Number.isFinite(this.wsConnectStartedAtMs)
          ? connectingNowMs >= this.wsConnectStartedAtMs
            ? connectingNowMs - this.wsConnectStartedAtMs
            : Infinity
          : Infinity;
        const disconnectElapsedMs = Number.isFinite(this.wsDisconnectStartedAtMs)
          ? connectingNowMs >= this.wsDisconnectStartedAtMs
            ? connectingNowMs - this.wsDisconnectStartedAtMs
            : Infinity
          : -Infinity;
        const effectiveOutageElapsedMs = Math.max(connectElapsedMs, disconnectElapsedMs);
        const activeAutoReconciling = this.isActiveSocketAutoReconciling();
        const defenseDueDuringConnecting =
          heldCount > 0 &&
          effectiveOutageElapsedMs >= minIntervalMs &&
          connectingNowMs - this.lastDefensePollMs >= minIntervalMs;
        const hasUrgentAutoReconcileTargets =
          defenseDueDuringConnecting &&
          activeAutoReconciling &&
          connectingNowMs - this.lastAutoReconcileUrgentPollMs >= minIntervalMs &&
          this.collectUrgentDefenseTargetsDuringAutoReconcile(account).length > 0;
        if (defenseDueDuringConnecting && (!activeAutoReconciling || hasUrgentAutoReconcileTargets)) {
          if (this.wsYieldedInCurrentDisconnect) {
            this.wsYieldedInCurrentDisconnect = false;
            this.recordWsReconnectYieldOutcome(
              'warning',
              'deadline_expired',
              `WS 단절·연결 합산 절대 데드라인(${Math.round(effectiveOutageElapsedMs)}ms >= ${minIntervalMs}ms) 도달 · connecting 대기 중 REST 방어 폴링을 즉시 재개합니다.`,
            );
          }
          if (hasUrgentAutoReconcileTargets) {
            this.lastAutoReconcileUrgentPollMs = connectingNowMs;
          }
          await this.runDefensePollOnce();
        } else if (defenseDueDuringConnecting && activeAutoReconciling) {
          this.yieldedToAutoReconcile = true;
        }
      } else if (this.wsMode === 'live_ws') {
        // WS 18종목 구독 상한 초과 보유분 및 실시간 틱이 장시간 멈춘 무틱 보유분에 대한 저빈도 직렬 REST 방어 감시 병행
        const defenseTargets = this.liveWsDefenseTargetCodes(account, this.now());
        if (defenseTargets.size > 0 && !this.queue.hasHighPriorityPendingOrActive()) {
          const defenseIntervalMs = Math.max(defenseTargets.size * 3_000, 10_000);
          if (this.now() - this.lastDefensePollMs >= defenseIntervalMs) {
            await this.runDefensePollOnce({ targetCodes: defenseTargets });
          }
        }
      }
      clearSupervisorBackoffIfHealthy();
    } catch (err) {
      if (isSqliteBusyError(err)) {
        return;
      }
      this.handleSupervisorError(err);
    } finally {
      this.supervisorRunning = false;
      if (this.pendingOpeningWsWakeup) {
        this.pendingOpeningWsWakeup = false;
        if (
          !this.closed &&
          this.armed &&
          this.phase !== 'halted' &&
          expectedGen === this.armGeneration
        ) {
          queueMicrotask(() => {
            if (
              this.closed ||
              !this.armed ||
              this.phase === 'halted' ||
              expectedGen !== this.armGeneration ||
              this.supervisorRunning
            ) {
              return;
            }
            void this.runSupervisorTick().catch((err) => {
              this.handleSupervisorError(err);
            });
          });
        }
      }
      if (this.pendingPostCloseWakeup) {
        this.pendingPostCloseWakeup = false;
        if (
          !this.closed &&
          this.armed &&
          this.phase !== 'halted' &&
          expectedGen === this.armGeneration
        ) {
          queueMicrotask(() => {
            if (
              this.closed ||
              !this.armed ||
              this.phase === 'halted' ||
              expectedGen !== this.armGeneration ||
              this.supervisorRunning
            ) {
              return;
            }
            void this.runSupervisorTick().catch((err) => {
              this.handleSupervisorError(err);
            });
          });
        }
      }
      if (this.pendingReconnect) {
        this.pendingReconnect = false;
        if (
          !this.closed &&
          this.armed &&
          this.phase !== 'halted' &&
          expectedGen === this.armGeneration &&
          this.wsMode === 'defense_only_rest'
        ) {
          const retryNowMs = this.now();
          if (Number.isFinite(this.nextSupervisorRetryAtMs) && retryNowMs < this.nextSupervisorRetryAtMs) {
            this.wsInitialFastReconnectPending = false;
            this.scheduleWsReconnectTimer(Math.ceil(this.nextSupervisorRetryAtMs - retryNowMs));
          } else {
            queueMicrotask(() => {
              if (
                this.closed ||
                !this.armed ||
                this.phase === 'halted' ||
                expectedGen !== this.armGeneration ||
                this.wsMode !== 'defense_only_rest' ||
                this.supervisorRunning
              ) {
                return;
              }
              void this.runSupervisorTick().catch((err) => {
                this.handleSupervisorError(err);
              });
            });
          }
        }
      }
    }
  }

  /**
   * 현재 열려 있는 활성 세대 소켓(`isSocketOpen() === true` 및 동일 `generation`)에서
   * `Realtime.autoReconcile()`이 실제 진행 중인지 판정한다(`#527` 조건 3).
   * - 단절 직후 소켓이 이미 닫혔는데 잔류 `paper.refresh(true)`만 남은 경우에는 `false`를 반환하여 손절 감시 공백을 차단한다.
   */
  private isActiveSocketAutoReconciling(): boolean {
    const autoReconciling =
      typeof this.realtime.isAutoReconciling === 'function' && this.realtime.isAutoReconciling();
    if (!autoReconciling) {
      return false;
    }
    if (typeof this.realtime.isSocketOpen === 'function' && !this.realtime.isSocketOpen()) {
      return false;
    }
    if (
      typeof this.realtime.isActiveSocketAutoReconciling === 'function' &&
      !this.realtime.isActiveSocketAutoReconciling()
    ) {
      return false;
    }
    return true;
  }

  private isPositionNearOrBelowStop(pos: PaperAutopilotPositionState): boolean {
    if (
      pos.currentPrice === null ||
      typeof pos.currentPrice !== 'number' ||
      !Number.isFinite(pos.currentPrice) ||
      pos.currentPrice <= 0 ||
      typeof pos.effectiveStopPrice !== 'number' ||
      !Number.isFinite(pos.effectiveStopPrice) ||
      pos.effectiveStopPrice <= 0 ||
      pos.currentPrice <= pos.effectiveStopPrice
    ) {
      return true;
    }
    const stopDistancePct =
      ((pos.currentPrice - pos.effectiveStopPrice) / pos.effectiveStopPrice) * 100;
    return (
      !Number.isFinite(stopDistancePct) ||
      stopDistancePct <= AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT
    );
  }

  private collectUrgentDefenseTargetsDuringAutoReconcile(
    account: string,
    options?: {
      onlyUnsubscribed?: boolean;
      targetCodes?: ReadonlySet<string>;
    },
  ): PaperAutopilotPositionState[] {
    const managedPositions = this.store
      .autopilotPositions(account)
      .filter((p) => p.managedByAutopilot && p.qty > 0 && (p.managedQty ?? p.qty) > 0);
    if (managedPositions.length === 0) return [];
    const subscribedSet = new Set(this.realtime.autopilotSubscribedCodes());
    if (options?.targetCodes) {
      return managedPositions.filter((p) => options.targetCodes!.has(p.code));
    }
    if (options?.onlyUnsubscribed) {
      return managedPositions.filter((p) => !subscribedSet.has(p.code));
    }
    return managedPositions.filter(
      (p) => !subscribedSet.has(p.code) || this.isPositionNearOrBelowStop(p),
    );
  }

  /**
   * 대상 관리 보유 종목들을 손절 근접 순(`distanceToStopPct` 오름차순)으로 직렬 `kis.quote()` 조회하여
   * 최고가·추적손절선을 조건부 갱신하고 손절선 이하 시 보호매도 주문을 큐에 삽입한다.
   */
  private async pollPositionsForProtectiveStop(
    day: string,
    account: string,
    targetPositions: readonly PaperAutopilotPositionState[],
    expectedGen: number,
    knownBrokerOrders?: readonly BrokerOrder[],
  ): Promise<void> {
    if (targetPositions.length === 0) return;
    const sorted = [...targetPositions].sort(
      (a, b) =>
        (a.distanceToStopPct ?? Infinity) - (b.distanceToStopPct ?? Infinity) ||
        a.code.localeCompare(b.code),
    );
    const cfg = this.store.autopilotConfig();

    for (const pos of sorted) {
      if (
        !this.armed ||
        expectedGen !== this.armGeneration ||
        this.store.read().risk.halted ||
        !this.isWithinRegularSession(day, this.now()) ||
        this.queue.hasHighPriorityPendingOrActive()
      ) {
        break;
      }
      const prePollPos = this.store.autopilotPosition(account, pos.code);
      if (
        !prePollPos ||
        !prePollPos.managedByAutopilot ||
        prePollPos.qty <= 0 ||
        (prePollPos.managedQty ?? 0) <= 0
      ) {
        continue;
      }
      const capturedGeneration = prePollPos.positionGeneration;
      const capturedPriceObsSeq = prePollPos.priceObsSeq ?? 0;

      let quote: KisQuote;
      try {
        quote = await this.kis.quote(pos.code, 'identified');
      } catch {
        continue;
      }
      if (quote.stopped || quote.liquidation === true || quote.price <= 0) continue;
      const latestBeforePollWrite = this.store.autopilotPosition(account, pos.code);
      if (
        !latestBeforePollWrite ||
        this.isSameDayQuoteMonotonicallyStale(latestBeforePollWrite, quote, day)
      ) {
        continue;
      }

      // R7 Major 3 (poll-sold) + Blocker 2 (same-ms) + R11 Blocker 1 (stale-poll):
      // 과거 메모리 `pos` 폴백을 완전히 제거하고, 단일 트랜잭션 내에서 실제 행 존재 + managedQty > 0 +
      // 개설 세대(positionGeneration) 일치 + 시세 조회 중 원장 미전진(priceObsSeq <= capturedPriceObsSeq) +
      // 동일 거래일 거래소 시각·누적 거래량 비감소가 확인될 때만 가격·고가·손절선을 조건부 갱신한다.
      const updated = this.store.updateExistingAutopilotPositionMarketState({
        account,
        code: pos.code,
        checkGeneration: true,
        expectedGeneration: capturedGeneration,
        expectedMaxPriceObsSeq: capturedPriceObsSeq,
        requireManaged: true,
        computeNext: (latestDbPos) => {
          if (
            this.getQuoteObservedAtMs(quote) < this.getPositionObservedAtMs(latestDbPos) ||
            this.isSameDayQuoteMonotonicallyStale(latestDbPos, quote, day)
          ) {
            return null;
          }
          return this.computePositionState({
            code: latestDbPos.code,
            name: latestDbPos.name,
            kind: latestDbPos.kind,
            qty: latestDbPos.qty,
            sellableQty: latestDbPos.sellableQty,
            averagePrice: latestDbPos.averagePrice,
            currentPrice: quote.price,
            prior: latestDbPos,
            atrValue: latestDbPos.atrValue,
            policy: cfg.policy,
            day,
            nowIso: new Date(this.now()).toISOString(),
            priceObservedAt: quote.receivedAt,
            observedVolume: quote.volume,
            managedByAutopilot: latestDbPos.managedByAutopilot,
            managedQty: latestDbPos.managedQty,
          });
        },
      });
      if (!updated) {
        continue;
      }

      if (quote.price <= updated.effectiveStopPrice && (updated.managedQty ?? 0) > 0) {
        const dispatched = this.tryEnqueueExitOrder(
          updated,
          'protective_exit',
          quote,
          knownBrokerOrders,
        );
        if (dispatched) {
          break;
        }
      }
    }
  }

  /**
   * `DEFENSE_ONLY` 또는 WS 18종목 초과 보유분 REST 방어 감시 1회 실행:
   * - 주문/대조 작업이 진행 중이면 즉시 양보한다.
   * - 활성 열린 세대 소켓에서 `Realtime.autoReconcile()`이 이미 진행 중이면 `lastDefensePollMs`를 선갱신하지 않고
   *   중복 `paper.refresh(true)`를 양보하되, `near_stop(<=1.0%)` 및 18종목 초과 미구독 보유분의 `kis.quote()` 손절 점검은 유지한다(`#527` 조건 3).
   * - 첫 손절 대상 종목이 미체결·청구·거부 쿨다운 등으로 스킵되면 조기 종료하지 않고 다음 보유 종목을 계속 평가하며,
   *   실제 보호매도 주문이 큐에 삽입된 경우에만 이번 폴링 턴을 종료한다.
   */
  async runDefensePollOnce(options?: {
    onlyUnsubscribed?: boolean;
    targetCodes?: ReadonlySet<string>;
  }): Promise<void> {
    if (!this.armed) return;
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    this.checkRuntimeSafetyGuards(day);
    if (!this.armed) return;
    if (!this.isWithinRegularSession(day, nowMs)) return;
    if (this.queue.hasHighPriorityPendingOrActive()) return;
    if (this.isActiveSocketAutoReconciling()) {
      const urgentAtEntry = this.collectUrgentDefenseTargetsDuringAutoReconcile(
        this.accountKey(),
        options,
      );
      if (urgentAtEntry.length === 0) {
        this.yieldedToAutoReconcile = true;
        return;
      }
    }

    const expectedGen = this.armGeneration;
    await this.queue.enqueue(3, async () => {
      if (!this.armed || expectedGen !== this.armGeneration || this.queue.hasHighPriorityPendingOrActive()) return;
      if (!this.isWithinRegularSession(day, this.now())) return;
      const account = this.accountKey();
      this.ensurePostOpenBaselineStatePersisted(account, day, this.now());
      if (this.isActiveSocketAutoReconciling()) {
        const urgentTargets = this.collectUrgentDefenseTargetsDuringAutoReconcile(account, options);
        this.yieldedToAutoReconcile = true;
        if (urgentTargets.length === 0) {
          return;
        }
        await this.pollPositionsForProtectiveStop(day, account, urgentTargets, expectedGen);
        return;
      }
      this.yieldedToAutoReconcile = false;
      this.lastDefensePollMs = this.now();
      this.lastDefensePollAt = new Date(this.lastDefensePollMs).toISOString();

      const refreshed = await this.paper.refresh(true);
      this.checkRuntimeSafetyGuards(day);
      if (!this.armed || expectedGen !== this.armGeneration) return;
      if (!this.dedicatedRun && this.kis.configured() && this.activeLeaseHandleId !== null) {
        const supFp = this.kis.accountFingerprint();
        if (
          !this.accountLease.verifyActiveOwnershipOnDisk(supFp, this.activeLeaseHandleId, {
            enforceTtl: false,
          })
        ) {
          this.handleAccountLeaseLost(
            '방어 감시 점검 중 디스크 계좌 Lease 소유권 상실(타 인스턴스 회수 또는 해제)이 감지되어 자율 운용을 즉시 해제했습니다.',
          );
          return;
        }
      }

      const allPositions = this.syncPositionsFromConnection(refreshed.connection, day, {
        brokerOrders: refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
        rangeMeta: refreshed.autopilotRangeMeta,
      });
      const managedPositions = allPositions.filter((p) => p.managedByAutopilot);
      const subscribedSet = new Set(this.realtime.autopilotSubscribedCodes());
      const targetPositions = options?.targetCodes
        ? managedPositions.filter((p) => options.targetCodes!.has(p.code))
        : options?.onlyUnsubscribed
          ? managedPositions.filter((p) => !subscribedSet.has(p.code))
          : managedPositions;
      if (targetPositions.length === 0) return;

      await this.pollPositionsForProtectiveStop(
        day,
        account,
        targetPositions,
        expectedGen,
        refreshed.brokerOrders,
      );
    });
  }

  private async handleWsTick(tick: AutopilotRealtimeTick): Promise<void> {
    if (!this.armed) return;
    const nowMs = this.now();
    const day = seoulDay(nowMs);
    this.checkRuntimeSafetyGuards(day);
    if (!this.armed) return;

    const account = this.accountKey();
    if (account === 'unconfigured') return;
    this.ensurePostOpenBaselineStatePersisted(account, day, nowMs);
    const cfg = this.store.autopilotConfig();

    const receivedAtMs = tick.receivedAtMs ?? nowMs;
    const receptionAgeMs = nowMs - receivedAtMs;
    const exchangeLagMs = receivedAtMs - tick.time;
    const maxWsQuoteAgeMs = Math.max(5_000, (this.paper.timingPolicy?.quoteSeconds ?? 5) * 1_000);
    const freshWs =
      this.wsMode === 'live_ws' &&
      this.realtime.socketOwner() === 'autopilot' &&
      tick.reconciledRevision === tick.revision &&
      !tick.stopped &&
      receptionAgeMs >= 0 &&
      receptionAgeMs <= 5_000 &&
      exchangeLagMs >= 0 &&
      exchangeLagMs <= maxWsQuoteAgeMs &&
      this.isWithinRegularSession(day, nowMs);

    // 1) 보유 포지션 최고가 갱신 및 손절·추적손절·익절 판정 (managedByAutopilot === true 종목만 손절·청산 집행)
    const heldPos = this.store.autopilotPosition(account, tick.code);
    if (heldPos && !tick.stopped && tick.price > 0) {
      // R7 Blocker 1 (delayed-ticks):
      // - WS 틱 순서 검증은 오직 거래소 체결 시각(tick.time vs lastWsExchangeAtMs) 및 동일 초 누적 거래량끼리만 비교한다.
      //   수신 시각(lastPriceObservedAt / receivedAtMs)과 거래소 체결 시각(tick.time)을 절대 교차 비교하지 않는다!
      // - 신선도 검사는 수신 시각(nowMs - receivedAtMs 및 receivedAtMs - tick.time)으로 일관 적용한다.
      const prevSameDayExchMs = this.getEffectiveSameDayExchangeTsMs(heldPos, day);
      const prevSameDayConfirmedVol = this.getEffectiveSameDayConfirmedVolume(heldPos, day);
      if (prevSameDayExchMs !== undefined && Number.isFinite(tick.time)) {
        if (tick.time < prevSameDayExchMs) {
          return;
        }
      }
      if (
        prevSameDayConfirmedVol !== undefined &&
        tick.volume !== undefined &&
        Number.isFinite(tick.volume) &&
        tick.volume >= 0 &&
        tick.volume < prevSameDayConfirmedVol
      ) {
        return;
      }
      if (
        receptionAgeMs < 0 ||
        receptionAgeMs > 5_000 ||
        (Number.isFinite(tick.time) && (exchangeLagMs < 0 || exchangeLagMs > maxWsQuoteAgeMs))
      ) {
        return;
      }
      const heldReceptionObsMs = this.getPositionObservedAtMs(heldPos);
      if (Number.isFinite(heldReceptionObsMs) && receivedAtMs < heldReceptionObsMs) {
        return;
      }

      const tickReceptionIso = new Date(receivedAtMs).toISOString();
      const capturedWsGen = heldPos.positionGeneration;
      const updatedPos = this.store.updateExistingAutopilotPositionMarketState({
        account,
        code: heldPos.code,
        checkGeneration: true,
        expectedGeneration: capturedWsGen,
        requireManaged: false,
        computeNext: (latestDbPos) => {
          const latestSameDayExchMs = this.getEffectiveSameDayExchangeTsMs(latestDbPos, day);
          const latestSameDayConfirmedVol = this.getEffectiveSameDayConfirmedVolume(
            latestDbPos,
            day,
          );
          if (
            latestSameDayExchMs !== undefined &&
            Number.isFinite(tick.time) &&
            tick.time < latestSameDayExchMs
          ) {
            return null;
          }
          if (
            latestSameDayConfirmedVol !== undefined &&
            tick.volume !== undefined &&
            Number.isFinite(tick.volume) &&
            tick.volume >= 0 &&
            tick.volume < latestSameDayConfirmedVol
          ) {
            return null;
          }
          const latestReceptionMs = this.getPositionObservedAtMs(latestDbPos);
          if (Number.isFinite(latestReceptionMs) && receivedAtMs < latestReceptionMs) {
            return null;
          }
          return this.computePositionState({
            code: latestDbPos.code,
            name: latestDbPos.name,
            kind: latestDbPos.kind,
            qty: latestDbPos.qty,
            sellableQty: latestDbPos.sellableQty,
            averagePrice: latestDbPos.averagePrice,
            currentPrice: tick.price,
            prior: latestDbPos,
            atrValue: latestDbPos.atrValue,
            policy: cfg.policy,
            day,
            nowIso: new Date(nowMs).toISOString(),
            priceObservedAt: tickReceptionIso,
            wsExchangeAtMs: tick.time,
            wsVolume: tick.volume,
            managedByAutopilot: latestDbPos.managedByAutopilot,
            managedQty: latestDbPos.managedQty,
          });
        },
      });

      if (!updatedPos || !updatedPos.managedByAutopilot || (updatedPos.managedQty ?? 0) <= 0) {
        // 삭제된 포지션·세대 불일치·비관리 보유 종목은 자동 손절·청산 및 혼입 매수를 모두 제외한다.
        return;
      }

      if (tick.price <= updatedPos.effectiveStopPrice && updatedPos.qty > 0 && this.isWithinRegularSession(day, nowMs)) {
        await this.enqueueExitOrder(updatedPos, 'protective_exit');
        return;
      }

      // Sticky Mode Latch: protective_only 상태에서는 보호손절(protective_exit) 외 일반 익절·규칙 청산을 수행하지 않는다.
      if (this.protectiveOnlyLatch) {
        return;
      }

      if (freshWs && updatedPos.sellableQty > 0) {
        const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
        const cand = book?.candidates.find((c) => c.code === tick.code);
        if (tick.price >= updatedPos.takeProfitPrice) {
          await this.enqueueExitOrder(updatedPos, 'take_profit_exit');
          return;
        }
        if (cand && cand.votes.totalScore <= -2) {
          await this.enqueueExitOrder(updatedPos, 'rule_exit');
          return;
        }
      }
    }

    // 2) 신규 매수는 오직 신선한 WS 시세(freshWs === true) 및 비-protective_only 상태에서만 허용!
    if (!freshWs || this.protectiveOnlyLatch || this.kis.isCircuitBreakerActive()) return;
    if (heldPos && !heldPos.managedByAutopilot) return;
    if (!this.ensureRiskReclampCurrentOrBlock(account, day)) return;

    const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
    const cand = book?.candidates.find((c) => c.code === tick.code);
    if (!cand || cand.vetoed || cand.votes.totalScore < 1 || cand.allocatedBudget <= 0) return;

    const requiredOneShareBudget = computeMinOneShareRequiredBudget({
      buyOrderMode: cfg.policy.buyOrderMode,
      kind: cand.kind,
      entryTriggerPrice: cand.entryTriggerPrice,
      stopPrice: cand.stopPrice,
      lastClose: cand.lastClose,
      observedPrice: tick.price,
    });
    if (cand.allocatedBudget < requiredOneShareBudget) return;

    const priceTriggered = cand.breakoutOnly
      ? tick.price > cand.entryTriggerPrice || (cand.lastClose >= cand.entryTriggerPrice && tick.price >= cand.entryTriggerPrice)
      : tick.price >= cand.entryTriggerPrice && tick.price > cand.stopPrice;
    if (!priceTriggered) return;

    const latch = this.store.autopilotLossLatch(account, day);
    if (latch?.locked || this.store.isAccountLossLatched(account, day)) return;
    if (this.store.isExecutionContradictionBuyHalted(account)) return;
    if (this.store.hasUnacknowledgedForeignOrders(account)) return;
    if (this.store.hasUnresolvedProbationPositions(account)) return;
    if (this.store.hasPendingPositionOwnerSeedGraceStrike(account)) return;
    if (this.isBaselineUnverifiedForDay(account, day, nowMs)) return;
    const localOrders = this.store.paperOrders();
    if (localOrders.filter((o) => !o.notSent).length >= AUTOPILOT_LEDGER_BUY_CAP) return;
    if (localOrders.some((o) => o.code === tick.code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return;
    }

    const orderGuard = this.store.checkAutopilotOrderGuard(account, day, tick.code, 'entry', nowMs);
    if (!orderGuard.ok) {
      return;
    }

    const signalKey = computeAutopilotSignalKey({
      account,
      day,
      code: tick.code,
      intent: 'entry',
      signalBucket: `entry:${cand.asOfDate}`,
    });
    if (this.inFlightSignalKeys.has(signalKey) || this.store.hasAutopilotClaim(signalKey)) {
      return;
    }

    const expectedGen = this.armGeneration;
    this.inFlightSignalKeys.add(signalKey);
    void this.queue
      .enqueue(2, async () => {
        try {
          if (!this.armed || expectedGen !== this.armGeneration) return;
          await this.executeEntrySignal(day, account, cand.code, signalKey, expectedGen);
        } finally {
          this.inFlightSignalKeys.delete(signalKey);
        }
      })
      .catch(() => {
        this.inFlightSignalKeys.delete(signalKey);
      });
  }

  private isRealtimeSymbolHalted(code: string): boolean {
    if (
      typeof this.realtime.isAutopilotSymbolHalted === 'function' &&
      this.realtime.isAutopilotSymbolHalted(code)
    ) {
      return true;
    }
    return this.realtime.autopilotTick(code)?.stopped === true;
  }

  private async executeEntrySignal(
    day: string,
    account: string,
    code: string,
    signalKey: string,
    expectedGen: number,
  ): Promise<void> {
    if (!this.armed || this.protectiveOnlyLatch || expectedGen !== this.armGeneration || this.store.read().risk.halted || this.wsMode !== 'live_ws') return;
    if (this.kis.isCircuitBreakerActive()) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'CIRCUIT_BREAKER_ACTIVE',
        title: `KIS 서킷브레이커 활성 신규 매수 보류 (${code})`,
        detail: 'KIS API 연속 치명 오류 서킷브레이커가 활성화되어 신규 매수를 보류했습니다.',
      });
      return;
    }
    if (this.store.hasAutopilotClaim(signalKey)) return;
    if (!this.isWithinRegularSession(day, this.now()) || seoulDay(this.now()) !== day) return;
    if (this.isRealtimeSymbolHalted(code)) {
      const haltDetail =
        '실시간 WS 시세에서 거래정지·변동성완화장치(VI)가 감지되어 신규 매수를 보류합니다.';
      if (this.store.autopilotConfig().policy.executionMode === 'live_paper') {
        this.recordThrottledOrderBlocked({
          level: 'warning',
          day,
          code,
          intent: 'entry',
          reasonKey: classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', haltDetail),
          title: `신규 매수 차단 (${code})`,
          detail: haltDetail,
        });
      }
      return;
    }

    const liveTick = this.realtime.autopilotTick(code);
    if (!liveTick || liveTick.stopped) return;

    const cfg = this.store.autopilotConfig();
    const plannedRevision = cfg.revision;
    if (!this.ensureRiskReclampCurrentOrBlock(account, day)) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'RISK_RECLAMP_PENDING',
        title: `위험 한도 재클램프 보류 신규 매수 차단 (${code})`,
        detail:
          this.pendingRiskReclampReason ??
          '위험 한도 변경 후 SignalBook 재클램프 저장이 완료되지 않아 신규 매수를 보류합니다.',
      });
      return;
    }
    const plannedRiskObs = this.observeCurrentRisk();
    const plannedAppliedRiskRev = this.appliedRiskRevision;
    this.ensurePostOpenBaselineStatePersisted(account, day, this.now());
    const latch = this.store.autopilotLossLatch(account, day);
    if (latch?.locked || this.store.isAccountLossLatched(account, day)) return;
    if (this.store.isExecutionContradictionBuyHalted(account)) {
      this.recordThrottledOrderBlocked({
        level: 'error',
        day,
        code,
        intent: 'entry',
        reasonKey: 'EXECUTION_CONTRADICTION_HALT',
        title: `체결 원장 모순 감지 신규 매수 차단 (${code})`,
        detail:
          '체결 원장(broker_executions) 누적·차분 모순이 감지되어 Fail-Closed 원칙에 따라 계좌 신규 매수를 차단했습니다.',
      });
      return;
    }
    if (this.store.hasUnacknowledgedForeignOrders(account)) {
      this.recordThrottledOrderBlocked({
        level: 'error',
        day,
        code,
        intent: 'entry',
        reasonKey: 'FOREIGN_ORDER_UNACKNOWLEDGED',
        title: `미확인 외부 주문 신규 매수 차단 (${code})`,
        detail:
          '미확인 외부 브로커 주문(foreign_order)이 존재하여 운영자 개별 확인 해제 전까지 자율 신규 매수를 차단했습니다.',
      });
      return;
    }
    if (this.store.hasUnresolvedProbationPositions(account)) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'PROBATION_POSITION_BLOCK',
        title: `격리(probation) 보유 수량 신규 매수 차단 (${code})`,
        detail:
          '계좌에 미해소 probation 포지션 수량이 남아 있어 자율 신규 매수를 Fail-Closed 차단했습니다.',
      });
      return;
    }
    if (this.store.hasPendingPositionOwnerSeedGraceStrike(account)) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'OWNER_SEED_GRACE_STRIKE_BLOCK',
        title: `포지션 소유자 동결 검증 중 신규 매수 보류 (${code})`,
        detail:
          '첫 시드·재앵커링 직후 합계 초과 동결 검증 중이어서 해소 전까지 자율 신규 매수를 임시 보류했습니다.',
      });
      return;
    }
    const existingPos = this.store.autopilotPositions(account).find((p) => p.code === code);
    if (existingPos && !existingPos.managedByAutopilot) return;
    if (this.isBaselineUnverifiedForDay(account, day, this.now())) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'BASELINE_UNVERIFIED',
        title: `개장 기준자산 미검증 매수 보류 (${code})`,
        detail: 'baselineUnverified 상태여서 신규 매수를 보류하고 보호매도만 유지합니다.',
      });
      return;
    }

    const book = this.store.autopilotSignalBook(account, day)?.book ?? null;
    const cand = book?.candidates.find((c) => c.code === code);
    if (!cand || cand.vetoed || cand.allocatedBudget <= 0) return;
    // #453 N-3 · N-4:
    // - 시세 조회 전 사전 필터는 KRX 표준 상한가 추정치(±30%) 및 실시간 WS 체결가로 단주 미만 후보를 선절사해 불필요한 KIS REST 호출을 막고,
    //   레버리지·인버스 ETF·권리락일 등 실제 상한가 폭이 ±30%와 다른 종목은 아래 KIS 시세 조회 직후 확정 `quote.upper`로 Fail-Closed 재검증한다.
    // - 안전 래치·미검증 기준자산·1주 최소 예산 가드는 `shadow_signal`보다 먼저 평가해 실제 주문 자격이 있는 신호만 기록하되,
    //   실주문 쿨다운(`checkAutopilotOrderGuard`)·원장 950건 상한·KIS REST 시세/호가 조회는 `shadow` 분기 뒤에 두어 관찰 모드가 쿼터·쿨다운을 소모하지 않게 한다.
    const requiredOneShareBudget = computeMinOneShareRequiredBudget({
      buyOrderMode: cfg.policy.buyOrderMode,
      kind: cand.kind,
      entryTriggerPrice: cand.entryTriggerPrice,
      stopPrice: cand.stopPrice,
      lastClose: cand.lastClose,
      observedPrice: liveTick.price,
    });
    if (cand.allocatedBudget < requiredOneShareBudget) return;

    if (cfg.policy.executionMode === 'shadow') {
      if (!this.shadowRecordedKeys.has(signalKey)) {
        this.shadowRecordedKeys.add(signalKey);
        this.recordEvent(
          'info',
          'shadow_signal',
          `Shadow 매수 신호 기록 (${code})`,
          `주문 미전송(shadow) · 현재가 ${liveTick.price.toLocaleString('ko-KR')}원 · 점수 ${cand.votes.totalScore}`,
          code,
        );
      }
      return;
    }

    const guard = this.store.checkAutopilotOrderGuard(account, day, code, 'entry', this.now());
    if (!guard.ok) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: guard.reasonCode,
        title: `재발주 보호 쿨다운·상한 차단 (${code})`,
        detail: guard.reason,
      });
      return;
    }

    this.store.rotateSettledPaperOrders(day.replaceAll('-', ''));
    const localOrders = this.store.paperOrders();
    if (localOrders.filter((o) => !o.notSent).length >= AUTOPILOT_LEDGER_BUY_CAP) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'LEDGER_BUY_CAP_REACHED',
        title: `원장 용량 보호로 매수 차단 (${code})`,
        detail: '원장 950건 도달로 신규 매수를 차단했습니다.',
      });
      return;
    }
    if (localOrders.some((o) => o.code === code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return;
    }

    let quote: KisQuote;
    let orderbook: Awaited<ReturnType<KisClient['orderbook']>>;
    try {
      quote = await this.kis.quote(code, 'identified');
      orderbook = await this.kis.orderbook(code, true);
      if (
        this.armed &&
        expectedGen === this.armGeneration &&
        shouldRefreshEntryQuoteOrderbookPair({
          quote,
          orderbook,
          nowMs: this.now(),
          minimumRequestWaitMs: this.kis.minimumRequestWaitMs(),
        })
      ) {
        // 조건 5: orderbook 직렬 대기·지연으로 quote가 8초 유효기간에 근접·초과했거나 호가창이 2초를 초과한 경우,
        // planAutopilotBuyOrder 진입 전 반드시 quote -> orderbook 쌍으로 단 1회 갱신하여
        // MAX_BUY_QUOTE_AGE_MS(8s) 및 MAX_ORDERBOOK_AGE_MS(2s)를 동시 충족한다(재초과 시 기존 매수 보류 유지).
        quote = await this.kis.quote(code, 'identified');
        orderbook = await this.kis.orderbook(code, true);
      }
    } catch (err) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'QUOTE_OR_ORDERBOOK_FETCH_FAILED',
        title: `호가·시세 조회 실패로 매수 보류 (${code})`,
        detail: err instanceof Error ? err.message : '실시간 호가 조회 실패',
      });
      return;
    }

    if (!this.armed || expectedGen !== this.armGeneration) return;

    // #453 N-3: 권리락·재상장·레버리지/인버스 ETF 등 KIS 확정 상한가(`quote.upper`)·매도1호가가 사전 ±30% 추정치를 초과해
    // 1주 최소 필요 예산에 미달하는 경우 buyingPower REST 호출 전에 즉시 Fail-Closed 보류한다.
    const confirmedOneShareBudget = computeMinOneShareRequiredBudget({
      buyOrderMode: cfg.policy.buyOrderMode,
      kind: cand.kind,
      entryTriggerPrice: cand.entryTriggerPrice,
      stopPrice: cand.stopPrice,
      lastClose: cand.lastClose,
      observedPrice: orderbook.asks[0]?.price ?? quote.price,
      upperLimitPrice: quote.upper,
    });
    if (cand.allocatedBudget < confirmedOneShareBudget) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'BUDGET_BELOW_CONFIRMED_ONE_SHARE',
        title: `확정 상한가·호가 기준 1주 예산 미달 매수 보류 (${code})`,
        detail: `배정 예산(${cand.allocatedBudget.toLocaleString('ko-KR')}원)이 KIS 확정 상한가·1호가 기준 1주 최소 예산(${confirmedOneShareBudget.toLocaleString('ko-KR')}원) 미만이어서 매수를 보류했습니다.`,
      });
      return;
    }

    const conn = this.kis.connection();
    const balance = conn.balance;
    if (!balance) return;

    const activePositionCodes = new Set([
      ...balance.positions.filter((p) => p.qty > 0).map((p) => p.code),
      ...localOrders.filter((o) => o.side === 'buy' && ['accepted', 'partial', 'sending'].includes(o.status)).map((o) => o.code),
    ]);
    const heldQty = balance.positions.find((p) => p.code === code)?.qty ?? 0;
    const baselineEquity = latch?.baselineEquity ?? balance.totalEquity;

    const claimsByReq = this.store.autopilotClaimsByRequestId(account);
    const knownMarketBuyReserves = new Map<string, number>();
    const openLocalBrokerOrders = localOrders
      .filter((o) => ['accepted', 'partial', 'sending'].includes(o.status) && o.remaining > 0)
      .map((o) => {
        const syntheticBrokerKey = o.brokerId ?? `req:${o.requestId}`;
        const claim = claimsByReq.get(o.requestId);
        if (claim && claim.reservedAmount > 0) {
          const proportionalReserve = Math.ceil(
            claim.reservedAmount * (o.remaining / Math.max(1, o.qty)),
          );
          knownMarketBuyReserves.set(syntheticBrokerKey.replace(/^0+(?=\d)/, ''), proportionalReserve);
          knownMarketBuyReserves.set(syntheticBrokerKey, proportionalReserve);
        }
        return {
          brokerId: syntheticBrokerKey,
          date: o.tradeDate,
          code: o.code,
          name: o.code,
          side: o.side,
          qty: o.qty,
          price: o.price,
          filled: o.filled,
          remaining: o.remaining,
          cancelled: false,
          organization: o.organization ?? '1',
          ...(o.orderType ? { orderType: o.orderType } : {}),
        };
      });

    const dayCompactForPower = day.replaceAll('-', '');
    const computeLocalOpenBuyReserveIfClean = (): number | null => {
      const currentOrders = this.store.paperOrders();
      if (currentOrders.some((o) => o.status === 'unknown' || o.status === 'sending')) {
        return null;
      }
      const currentClaims = this.store.autopilotClaimsByRequestId(account);
      const currentReserves = new Map<string, number>();
      const currentOpenOrders = currentOrders
        .filter((o) => (o.status === 'accepted' || o.status === 'partial') && o.remaining > 0)
        .map((o) => {
          const syntheticKey = `req:${o.requestId}`;
          const claim = currentClaims.get(o.requestId);
          if (claim && claim.reservedAmount > 0) {
            const proportionalReserve = Math.ceil(
              claim.reservedAmount * (o.remaining / Math.max(1, o.qty)),
            );
            currentReserves.set(syntheticKey, proportionalReserve);
          }
          return {
            brokerId: syntheticKey,
            side: o.side,
            price: o.price,
            remaining: o.remaining,
            cancelled: false,
          };
        });
      return computeOpenBuyReserve(currentOpenOrders, currentReserves);
    };
    const computeCurrentTodayFilledBuySnapshot = (): TodayFilledBuySnapshot | null =>
      computeTodayFilledBuyAmountSnapshot({
        dayCompact: dayCompactForPower,
        brokerOrders: this.paper.peekLatestDayBrokerOrders(dayCompactForPower),
        localOrders: this.store.paperOrdersAll(),
      });

    const prePlanOpenBuyReserve = computeLocalOpenBuyReserveIfClean();
    const prePlanFilledBuySnapshot = computeCurrentTodayFilledBuySnapshot();
    const prePlanTradableCash = resolveAutopilotTradableCash(balance);
    const prePlanTradableCashSource = resolveAutopilotTradableCashSource(balance);
    const prePlanSettlementCash = balance.settlementCash;
    let prefetchedBuyingPower: AutopilotPrefetchedBuyingPower | undefined;

    const plan = await planAutopilotBuyOrder({
      code,
      kind: cand.kind,
      policy: cfg.policy,
      risk: this.store.read().risk,
      quote,
      orderbook,
      nowMs: this.now(),
      baselineEquity,
      balanceCash: balance.cash,
      // item:570 PR-A2 설계 B: planner가 단일 헬퍼(resolveAutopilotTradableCash)로 D+2 가용현금을 산출하도록 원천값 전달
      ...(balance.settlementCash !== undefined ? { settlementCash: balance.settlementCash } : {}),
      heldQty,
      activePositionCodes,
      brokerOrders: openLocalBrokerOrders,
      candidateBudget: cand.allocatedBudget,
      exposureRoom: cand.exposureRoom,
      knownMarketBuyReserves,
      fetchBuyingPower: async (c, p) => {
        const power = await this.kis.buyingPower(c, p);
        // R2 Major-4: 동기 원장 조회·JSON 파싱 이전에 buyingPower 응답 수신 시각을 즉시 캡처하여 8초 TTL 연장을 원천 차단한다.
        const buyingPowerObservedAtMs = this.kis.currentTimeMs();
        const postPowerBalance = this.kis.connection().balance;
        const postPowerOpenBuyReserve = computeLocalOpenBuyReserveIfClean();
        const postPowerFilledBuySnapshot = computeCurrentTodayFilledBuySnapshot();
        if (
          c === code &&
          prePlanTradableCashSource === 'settlement' &&
          typeof prePlanSettlementCash === 'number' &&
          Number.isFinite(prePlanSettlementCash) &&
          prePlanOpenBuyReserve !== null &&
          postPowerOpenBuyReserve !== null &&
          postPowerOpenBuyReserve === prePlanOpenBuyReserve &&
          prePlanFilledBuySnapshot !== null &&
          postPowerFilledBuySnapshot !== null &&
          postPowerFilledBuySnapshot.totalAmount === prePlanFilledBuySnapshot.totalAmount &&
          postPowerFilledBuySnapshot.fingerprint === prePlanFilledBuySnapshot.fingerprint &&
          postPowerBalance &&
          resolveAutopilotTradableCashSource(postPowerBalance) === 'settlement' &&
          typeof postPowerBalance.settlementCash === 'number' &&
          Number.isFinite(postPowerBalance.settlementCash) &&
          postPowerBalance.settlementCash === prePlanSettlementCash &&
          Number.isFinite(postPowerBalance.cash) &&
          postPowerBalance.cash === balance.cash &&
          resolveAutopilotTradableCash(postPowerBalance) === prePlanTradableCash
        ) {
          prefetchedBuyingPower = {
            code: c,
            queriedPrice: p,
            qty: power.qty,
            cash: power.cash,
            observedAtMs: buyingPowerObservedAtMs,
            snapshotTradableCash: prePlanTradableCash,
            snapshotTradableCashSource: 'settlement',
            snapshotBalanceCash: postPowerBalance.cash,
            snapshotSettlementCash: postPowerBalance.settlementCash,
            snapshotOpenBuyReserve: postPowerOpenBuyReserve,
            snapshotFilledBuyAmount: postPowerFilledBuySnapshot.totalAmount,
            snapshotFilledBuyFingerprint: postPowerFilledBuySnapshot.fingerprint,
          };
        } else {
          prefetchedBuyingPower = undefined;
        }
        return power;
      },
    });

    if (!plan.ok) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: plan.reasonCode,
        title: `매수 보류 (${code})`,
        detail: plan.reason,
      });
      return;
    }

    // R4-B1: 구매력 조회 등 비동기 대기 중 ABA 위험 한도 왕복·보유 증가로 최신 SignalBook 예산이 축소됐는지 즉시 재검증
    const plannedOrderNotional = plan.order.qty * plan.valuationPrice;
    const assertRiskAndBudgetStillCurrent = () => {
      const currentRiskObs = this.observeCurrentRisk();
      if (
        currentRiskObs.observedRev !== plannedRiskObs.observedRev ||
        this.appliedRiskRevision !== currentRiskObs.observedRev ||
        this.appliedRiskRevision !== plannedAppliedRiskRev ||
        (this.appliedRiskSig !== null && this.appliedRiskSig !== currentRiskObs.sig) ||
        currentRiskObs.sig !== plannedRiskObs.sig
      ) {
        throw new KisNotSent('주문 준비 중 위험 한도 세대 변경(ABA 포함) 또는 재클램프 미반영으로 신규 매수를 미전송 종결합니다.');
      }
      const latestBook = this.store.autopilotSignalBook(account, day)?.book ?? null;
      const latestCand = latestBook?.candidates.find((c) => c.code === code);
      if (
        !latestCand ||
        latestCand.vetoed ||
        latestCand.allocatedBudget <= 0 ||
        latestCand.allocatedBudget < plannedOrderNotional ||
        latestCand.exposureRoom < plannedOrderNotional
      ) {
        throw new KisNotSent('주문 준비 중 최신 SignalBook 예산 축소 또는 거부로 신규 매수를 미전송 종결합니다.');
      }
    };
    try {
      assertRiskAndBudgetStillCurrent();
    } catch (err) {
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: 'RISK_OR_BUDGET_CHANGED_DURING_PLAN',
        title: `매수 계획 폐기 (${code})`,
        detail: err instanceof Error ? err.message : '최신 위험 세대·SignalBook 예산 검증 실패',
      });
      return;
    }

    const context: AutopilotSubmitContext = {
      capability: AUTOPILOT_SUBMIT_CAPABILITY,
      account,
      day,
      signalKey,
      intent: 'entry',
      assetKind: cand.kind,
      policy: cfg.policy,
      expectedPolicyRevision: plannedRevision,
      exchangeNotice: this.effectiveNoticeFor(day),
      prefetchedQuote: quote,
      ...(prefetchedBuyingPower ? { prefetchedBuyingPower } : {}),
      isRealtimeHalted: () => this.isRealtimeSymbolHalted(code),
      bestAsk1: plan.bestAsk1,
      bestMidPrice: plan.bestMidPrice,
      exposureRoom: cand.exposureRoom,
      entryTriggerPrice: cand.entryTriggerPrice,
      breakoutOnly: cand.breakoutOnly,
      candidateLastClose: cand.lastClose,
      stopPrice: cand.stopPrice,
      onRiskHalted: () => this.onRiskHalt(),
      onUnknownOrder: () => this.haltInternal('unknown_order', '신규 매수 처리 중 응답 불명 주문이 발생했습니다.'),
      onLossLatched: () =>
        this.recordEvent('warning', 'loss_latched', '일일 손실 한도 영속 래치 잠금', '신규 매수를 차단하고 보호매도만 유지합니다.'),
      onLeaseLost: (reason) => this.handleAccountLeaseLost(reason),
    };

    try {
      const submitted = await this.paper.submit(
        plan.order,
        (waitMs = 0) => {
          if (
            !this.armed ||
            expectedGen !== this.armGeneration ||
            this.store.read().risk.halted ||
            this.wsMode !== 'live_ws'
          ) {
            throw new KisNotSent('실시간 자율 운용 상태가 해제되었거나 방어 모드로 전환되었습니다.');
          }
          const checkNow = this.now();
          if (!this.isWithinRegularSession(day, checkNow) || seoulDay(checkNow) !== day) {
            throw new KisNotSent('KRX 정규장 개장 시간창 밖이어서 신규 매수를 미전송 종결합니다.');
          }
          const latestCfg = this.store.autopilotConfig();
          if (latestCfg.policy.executionMode !== 'live_paper' || latestCfg.revision !== plannedRevision) {
            throw new KisNotSent('주문 준비 중 정책 리비전 변경 또는 shadow 전환으로 신규 매수를 미전송 종결합니다.');
          }
          assertRiskAndBudgetStillCurrent();
          if (this.isRealtimeSymbolHalted(code)) {
            throw new KisNotSent('실시간 WS 시세에서 거래정지·변동성완화장치(VI)가 감지되어 신규 매수를 보류합니다.');
          }
          const latestTick = this.realtime.autopilotTick(code);
          if (!latestTick || checkNow - latestTick.time + waitMs > 5_000) {
            throw new KisNotSent('실시간 WS 시세가 만료되어 신규 매수를 보류합니다.');
          }
          if (latestTick.stopped) {
            throw new KisNotSent('실시간 WS 시세에서 거래정지·변동성완화장치(VI)가 감지되어 신규 매수를 보류합니다.');
          }
          const tickStillTriggered = cand.breakoutOnly
            ? latestTick.price > cand.entryTriggerPrice ||
              (cand.lastClose >= cand.entryTriggerPrice && latestTick.price >= cand.entryTriggerPrice)
            : latestTick.price >= cand.entryTriggerPrice && latestTick.price > cand.stopPrice;
          if (!tickStillTriggered) {
            throw new KisNotSent('실시간 가격이 진입·돌파 기준선 아래로 이탈하여 신규 매수를 미전송 종결합니다.');
          }
        },
        undefined,
        undefined,
        context,
      );
      if (submitted.status === 'accepted') {
        this.recordEvent('info', 'order_submitted', `신규 매수 접수 (${code})`, plan.reason, code);
      } else {
        this.recordThrottledOrderBlocked({
          level: 'warning',
          day,
          code,
          intent: 'entry',
          reasonKey: classifyEntrySubmitBlockedReasonKey(
            'SUBMIT_NOT_ACCEPTED',
            submitted.message,
            submitted.status,
          ),
          title: `신규 매수 미접수 (${code})`,
          detail: submitted.message,
        });
      }
    } catch (err) {
      if (err instanceof AccountLeaseLostError) {
        this.handleAccountLeaseLost(err.message);
        return;
      }
      const errDetail = err instanceof Error ? err.message : '주문 검증 실패';
      this.recordThrottledOrderBlocked({
        level: 'warning',
        day,
        code,
        intent: 'entry',
        reasonKey: classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', errDetail),
        title: `신규 매수 차단 (${code})`,
        detail: errDetail,
      });
    }
  }

  private effectiveManagedExitQty(
    pos: PaperAutopilotPositionState,
    knownBrokerOrders?: readonly BrokerOrder[],
  ): number {
    if (!pos.managedByAutopilot) return 0;
    const account = this.accountKey();
    const ownerAutopilotQty =
      account !== 'unconfigured'
        ? this.store.positionOwnerQty(account, pos.code, 'autopilot')
        : 0;
    const posManagedCap =
      pos.managedQty !== undefined ? Math.max(0, Math.trunc(pos.managedQty)) : pos.qty;
    const autopilotOwnerQty = Math.min(ownerAutopilotQty, posManagedCap);
    if (autopilotOwnerQty <= 0) return 0;
    const dayCompact = seoulDay(this.now()).replaceAll('-', '');
    const allLocalOrders = this.store.paperOrdersAll();
    const openExternalSellQty =
      knownBrokerOrders !== undefined
        ? computeOpenExternalSellQty(pos.code, knownBrokerOrders, allLocalOrders)
        : this.paper.openExternalSellQty(pos.code, dayCompact);
    const openLocalSellQty =
      knownBrokerOrders !== undefined
        ? computeOpenLocalSellQty(pos.code, knownBrokerOrders, allLocalOrders)
        : 0;
    return Math.max(
      0,
      computeAutopilotProtectiveSellQty({
        autopilotOwnerQty,
        brokerHeldQty: pos.qty,
        openExternalSellQty,
        brokerSellableQty: pos.sellableQty,
      }) - openLocalSellQty,
    );
  }

  private tryEnqueueExitOrder(
    pos: PaperAutopilotPositionState,
    intent: Exclude<PaperAutopilotOrderIntent, 'entry'>,
    prefetchedQuote?: KisQuote,
    knownBrokerOrders?: readonly BrokerOrder[],
  ): boolean {
    if (!pos.managedByAutopilot) {
      return false;
    }
    if (this.protectiveOnlyLatch && intent !== 'protective_exit') {
      return false;
    }
    const nowMs = this.now();
    const account = this.accountKey();
    const day = seoulDay(nowMs);
    if (!this.armed || !this.isWithinRegularSession(day, nowMs)) {
      return false;
    }
    const latestPosForGuard = this.store.autopilotPosition(account, pos.code);
    if (
      !latestPosForGuard ||
      !latestPosForGuard.managedByAutopilot ||
      latestPosForGuard.qty <= 0 ||
      (latestPosForGuard.managedQty ?? 0) <= 0
    ) {
      return false;
    }
    if (
      pos.positionGeneration !== undefined &&
      latestPosForGuard.positionGeneration !== pos.positionGeneration
    ) {
      return false;
    }
    if (intent === 'protective_exit' && prefetchedQuote) {
      const quoteObsMs = this.getQuoteObservedAtMs(prefetchedQuote);
      const posObsMs = this.getPositionObservedAtMs(latestPosForGuard);
      const supersededBySeq =
        pos.priceObsSeq !== undefined &&
        (latestPosForGuard.priceObsSeq ?? 0) > pos.priceObsSeq;
      const ambiguousSameMsPriceMismatch =
        Number.isFinite(posObsMs) &&
        quoteObsMs <= posObsMs &&
        latestPosForGuard.currentPrice !== null &&
        latestPosForGuard.currentPrice !== prefetchedQuote.price;
      if (
        (Number.isFinite(posObsMs) && quoteObsMs < posObsMs) ||
        supersededBySeq ||
        ambiguousSameMsPriceMismatch ||
        prefetchedQuote.price > latestPosForGuard.effectiveStopPrice ||
        this.isSameDayQuoteMonotonicallyStale(latestPosForGuard, prefetchedQuote, day)
      ) {
        // R7 Blocker 2 (same-ms) + R11 Blocker 1 (stale-poll): 단조 순번 전진·동일 밀리초 가격 불일치·손절선 초과·누적 거래량/거래소 시각 감소 시 과거 시세 큐잉 차단
        return false;
      }
    }
    const localOrders = this.store.paperOrders();
    const allLocalOrders = this.store.paperOrdersAll();
    const localLinked = knownBrokerOrders
      ? resolveLocalLinkedBrokerOrderMap(allLocalOrders, knownBrokerOrders)
      : new Map<string, PaperOrder>();
    const hasOpenLocalSell =
      localOrders.some(
        (o) => o.code === pos.code && o.side === 'sell' && ['accepted', 'partial'].includes(o.status),
      ) ||
      Boolean(
        knownBrokerOrders?.some(
          (o) =>
            o.code === pos.code &&
            o.side === 'sell' &&
            o.remaining > 0 &&
            !o.cancelled &&
            localLinked.has(brokerOrderCompositeKey(o)),
        ),
      );
    if (hasOpenLocalSell) {
      if (intent === 'protective_exit') {
        this.recordThrottledOrderBlocked({
          level: 'warning',
          day,
          code: pos.code,
          intent,
          reasonKey: 'OPEN_SELL_ORDER_PENDING',
          title: `보호매도 보류 · 미체결 매도 잔량 대기 (${pos.code})`,
          detail:
            '기존 미체결 매도 주문 잔량이 대기 중이어서 중복 보호손절 발주를 스킵했습니다. 미체결 매도 주문을 확인·정정하세요.',
          cooldownMs: 60_000,
        });
      }
      return false;
    }
    const exitQtyCap = this.effectiveManagedExitQty(latestPosForGuard, knownBrokerOrders);
    if (exitQtyCap <= 0) {
      if (
        intent === 'protective_exit' &&
        Boolean(
          knownBrokerOrders?.some(
            (o) => o.code === pos.code && o.side === 'sell' && o.remaining > 0 && !o.cancelled,
          ) || pos.sellableQty <= 0,
        )
      ) {
        this.recordThrottledOrderBlocked({
          level: 'warning',
          day,
          code: pos.code,
          intent,
          reasonKey: 'OPEN_SELL_ORDER_PENDING',
          title: `보호매도 보류 · 미체결 매도 잔량 대기 (${pos.code})`,
          detail:
            '미체결 외부 매도 잔량 또는 매도 가능 수량 소진으로 보호손절 가능 수량이 0주여서 발주를 스킵했습니다.',
          cooldownMs: 60_000,
        });
      }
      return false;
    }
    const signalBucket = `${intent}:rem:${exitQtyCap}`;
    const signalKey = computeAutopilotSignalKey({
      account,
      day,
      code: pos.code,
      intent,
      signalBucket,
    });
    if (this.inFlightSignalKeys.has(signalKey)) {
      return false;
    }
    if (
      localOrders.some(
        (o) => o.code === pos.code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status),
      ) ||
      knownBrokerOrders?.some(
        (o) =>
          o.code === pos.code &&
          (o.quantityInconsistent === true ||
            (o.remaining > 0 &&
              !o.cancelled &&
              (intent !== 'protective_exit' || localLinked.has(brokerOrderCompositeKey(o))))),
      ) ||
      (intent !== 'protective_exit' && knownBrokerOrders?.some((o) => o.quantityInconsistent === true))
    ) {
      return false;
    }
    if (exitQtyCap <= 0 || this.store.hasAutopilotClaim(signalKey)) {
      return false;
    }
    const guard = this.store.checkAutopilotOrderGuard(account, day, pos.code, intent, nowMs);
    if (!guard.ok) {
      if (intent === 'protective_exit') {
        const isHardCap =
          guard.reasonCode === 'MAX_REJECTS_REACHED' || guard.reasonCode === 'DAILY_ATTEMPT_CAP';
        this.recordThrottledOrderBlocked({
          level: isHardCap ? 'error' : 'warning',
          day,
          code: pos.code,
          intent,
          reasonKey: guard.reasonCode,
          title: isHardCap
            ? `보호청산 상한 차단 (${pos.code})`
            : `보호청산 쿨다운 대기 (${pos.code})`,
          detail: guard.reason,
          cooldownMs: isHardCap ? 300_000 : 60_000,
        });
      }
      return false;
    }
    if (intent === 'protective_exit' && prefetchedQuote) {
      const cfg = this.store.autopilotConfig();
      if (cfg.policy.executionMode === 'live_paper') {
        const prePlan = planAutopilotSellOrder({
          code: pos.code,
          kind: pos.kind,
          intent,
          policy: cfg.policy,
          risk: this.store.read().risk,
          quote: prefetchedQuote,
          nowMs,
          sellableQty: exitQtyCap,
        });
        if (!prePlan.ok) {
          this.recordThrottledOrderBlocked({
            level: 'warning',
            day,
            code: pos.code,
            intent,
            reasonKey: prePlan.reasonCode,
            title: `보호매도 보류 (${pos.code})`,
            detail: prePlan.reason,
          });
          return false;
        }
      }
    }

    const expectedGen = this.armGeneration;
    const capturedEnqueueSeq = latestPosForGuard.priceObsSeq;
    const capturedEnqueueGen = latestPosForGuard.positionGeneration;
    const priority: QueuePriority = intent === 'protective_exit' ? 1 : 2;
    this.inFlightSignalKeys.add(signalKey);
    void this.queue
      .enqueue(priority, async () => {
        try {
          if (!this.armed || expectedGen !== this.armGeneration) return;
          await this.executeExitSignal(
            day,
            account,
            pos.code,
            intent,
            signalKey,
            expectedGen,
            prefetchedQuote,
            capturedEnqueueSeq,
            capturedEnqueueGen,
          );
        } finally {
          this.inFlightSignalKeys.delete(signalKey);
        }
      })
      .catch(() => {
        this.inFlightSignalKeys.delete(signalKey);
      });
    return true;
  }

  private enqueueExitOrder(
    pos: PaperAutopilotPositionState,
    intent: Exclude<PaperAutopilotOrderIntent, 'entry'>,
    prefetchedQuote?: KisQuote,
  ): Promise<void> {
    this.tryEnqueueExitOrder(pos, intent, prefetchedQuote);
    return Promise.resolve();
  }

  private async executeExitSignal(
    day: string,
    account: string,
    code: string,
    intent: Exclude<PaperAutopilotOrderIntent, 'entry'>,
    signalKey: string,
    expectedGen: number,
    prefetchedQuote?: KisQuote,
    prefetchedAtPriceObsSeq?: number,
    expectedPosGen?: number,
  ): Promise<void> {
    if (!this.armed || expectedGen !== this.armGeneration || this.store.read().risk.halted) return;
    if (this.protectiveOnlyLatch && intent !== 'protective_exit') return;
    if (intent !== 'protective_exit' && this.wsMode !== 'live_ws') return;
    if (!this.isWithinRegularSession(day, this.now()) || seoulDay(this.now()) !== day) return;
    if (this.store.hasAutopilotClaim(signalKey)) return;

    const currentPos = this.store.autopilotPosition(account, code);
    const currentExitQtyCap = currentPos ? this.effectiveManagedExitQty(currentPos) : 0;
    if (
      !currentPos ||
      !currentPos.managedByAutopilot ||
      currentExitQtyCap <= 0 ||
      (expectedPosGen !== undefined && currentPos.positionGeneration !== expectedPosGen)
    ) {
      return;
    }

    const localOrders = this.store.paperOrders();
    if (
      localOrders.some(
        (o) => o.code === code && o.side === 'sell' && ['accepted', 'partial'].includes(o.status),
      )
    ) {
      if (intent === 'protective_exit') {
        this.recordThrottledOrderBlocked({
          level: 'warning',
          day,
          code,
          intent,
          reasonKey: 'OPEN_SELL_ORDER_PENDING',
          title: `보호매도 보류 · 미체결 매도 잔량 대기 (${code})`,
          detail:
            '기존 미체결 매도 주문 잔량이 대기 중이어서 중복 보호손절 발주를 스킵했습니다. 미체결 매도 주문을 확인·정정하세요.',
          cooldownMs: 60_000,
        });
      }
      return;
    }
    if (localOrders.some((o) => o.code === code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))) {
      return;
    }

    const cfg = this.store.autopilotConfig();
    const plannedRevision = cfg.revision;
    // #453 N-4: 보유 포지션 유효성·세대 일치·미체결 중복 매도 차단을 먼저 확인한 뒤 `shadow_signal`을 기록하고,
    // 실주문 재발주 보호(`checkAutopilotOrderGuard`) 및 REST 시세/주문 전송은 `shadow` 분기 이후에만 수행한다.
    if (cfg.policy.executionMode === 'shadow') {
      if (!this.shadowRecordedKeys.has(signalKey)) {
        this.shadowRecordedKeys.add(signalKey);
        this.recordEvent(
          'info',
          'shadow_signal',
          `Shadow 청산 신호 기록 (${code})`,
          `주문 미전송(shadow) · 의도 ${intent} · 관리 청산 가능 ${currentExitQtyCap}주`,
          code,
        );
      }
      return;
    }

    const guard = this.store.checkAutopilotOrderGuard(account, day, code, intent, this.now());
    if (!guard.ok) {
      const isProtectiveHardCap =
        intent === 'protective_exit' &&
        (guard.reasonCode === 'MAX_REJECTS_REACHED' || guard.reasonCode === 'DAILY_ATTEMPT_CAP');
      this.recordEvent(
        isProtectiveHardCap ? 'error' : 'warning',
        'order_blocked',
        isProtectiveHardCap ? `보호청산 상한 차단 (${code})` : `재발주 보호 쿨다운·상한 차단 (${code})`,
        guard.reason,
        code,
      );
      return;
    }

    try {
      const posObsMsBeforeQuote = this.getPositionObservedAtMs(currentPos);
      const currentPosSeq = currentPos.priceObsSeq ?? 0;
      const prefetchedStillCurrent =
        prefetchedQuote !== undefined &&
        prefetchedAtPriceObsSeq !== undefined &&
        currentPosSeq === prefetchedAtPriceObsSeq &&
        (!Number.isFinite(posObsMsBeforeQuote) ||
          this.getQuoteObservedAtMs(prefetchedQuote) >= posObsMsBeforeQuote) &&
        (currentPos.currentPrice === null || currentPos.currentPrice === prefetchedQuote.price) &&
        !this.isSameDayQuoteMonotonicallyStale(currentPos, prefetchedQuote, day);
      const usablePrefetched = prefetchedStillCurrent ? prefetchedQuote : undefined;
      const quote = usablePrefetched ?? (await this.kis.quote(code, 'identified'));
      if (intent !== 'protective_exit' && this.wsMode !== 'live_ws') return;
      const orderbook =
        intent === 'protective_exit'
          ? this.kis.peekFreshOrderbook(code, 2_000)
          : await this.kis.orderbook(code, true);
      if (!this.armed || expectedGen !== this.armGeneration) return;
      if (intent !== 'protective_exit' && this.wsMode !== 'live_ws') return;

      // R7 Blocker 2 + Major 3 + R8 Blocker 2 (ontime-recovery & dispatch-recovery):
      // 발주 직전 최신 DB 포지션 존재·세대·단조 순번(priceObsSeq)·유효 손절선 재대조 및 새 REST 응답 실제 가격 직접 검증
      const latestPosBeforePlan = this.store.autopilotPosition(account, code);
      if (
        !latestPosBeforePlan ||
        !latestPosBeforePlan.managedByAutopilot ||
        latestPosBeforePlan.qty <= 0 ||
        (latestPosBeforePlan.managedQty ?? 0) <= 0 ||
        (expectedPosGen !== undefined && latestPosBeforePlan.positionGeneration !== expectedPosGen)
      ) {
        return;
      }
      let effectivePosForSubmit = latestPosBeforePlan;
      let confirmedSameDayMaxVolume = this.getEffectiveSameDayConfirmedVolume(
        latestPosBeforePlan,
        day,
      );
      let confirmedSameDayMaxExchangeTsMs = this.getEffectiveSameDayExchangeTsMs(
        latestPosBeforePlan,
        day,
      );
      const mergeConfirmedObservationFromPos = (pos: PaperAutopilotPositionState) => {
        const posVol = this.getEffectiveSameDayConfirmedVolume(pos, day);
        if (posVol !== undefined) {
          confirmedSameDayMaxVolume =
            confirmedSameDayMaxVolume !== undefined
              ? Math.max(confirmedSameDayMaxVolume, posVol)
              : posVol;
        }
        const posExchMs = this.getEffectiveSameDayExchangeTsMs(pos, day);
        if (posExchMs !== undefined) {
          confirmedSameDayMaxExchangeTsMs =
            confirmedSameDayMaxExchangeTsMs !== undefined
              ? Math.max(confirmedSameDayMaxExchangeTsMs, posExchMs)
              : posExchMs;
        }
      };
      const recordNonDecreasingSameDayQuoteVolume = (
        q: KisQuote & { exchangeTsMs?: number },
      ): boolean => {
        if (
          q.exchangeTsMs !== undefined &&
          Number.isFinite(q.exchangeTsMs) &&
          confirmedSameDayMaxExchangeTsMs !== undefined &&
          q.exchangeTsMs < confirmedSameDayMaxExchangeTsMs
        ) {
          return false;
        }
        const qObsMs = this.getQuoteObservedAtMs(q);
        if (
          Number.isFinite(qObsMs) &&
          confirmedSameDayMaxExchangeTsMs !== undefined &&
          qObsMs < confirmedSameDayMaxExchangeTsMs
        ) {
          return false;
        }
        if (q.volume === undefined || !Number.isFinite(q.volume) || q.volume < 0) {
          if (q.exchangeTsMs !== undefined && Number.isFinite(q.exchangeTsMs)) {
            confirmedSameDayMaxExchangeTsMs =
              confirmedSameDayMaxExchangeTsMs !== undefined
                ? Math.max(confirmedSameDayMaxExchangeTsMs, q.exchangeTsMs)
                : q.exchangeTsMs;
          }
          return true;
        }
        if (Number.isFinite(qObsMs) && seoulDay(qObsMs) !== day) {
          return false;
        }
        if (confirmedSameDayMaxVolume !== undefined && q.volume < confirmedSameDayMaxVolume) {
          return false;
        }
        if (q.exchangeTsMs !== undefined && Number.isFinite(q.exchangeTsMs)) {
          confirmedSameDayMaxExchangeTsMs =
            confirmedSameDayMaxExchangeTsMs !== undefined
              ? Math.max(confirmedSameDayMaxExchangeTsMs, q.exchangeTsMs)
              : q.exchangeTsMs;
        }
        const normalizedVol = Math.max(0, Math.trunc(q.volume));
        confirmedSameDayMaxVolume =
          confirmedSameDayMaxVolume !== undefined
            ? Math.max(confirmedSameDayMaxVolume, normalizedVol)
            : normalizedVol;
        return true;
      };

      const applyNonDelayedRestQuoteToPosition = (
        targetQuote: KisQuote,
        expectedGeneration: number | undefined,
      ): PaperAutopilotPositionState | null => {
        const targetQuoteObsMs = this.getQuoteObservedAtMs(targetQuote);
        return this.store.updateExistingAutopilotPositionMarketState({
          account,
          code,
          checkGeneration: expectedGeneration !== undefined,
          expectedGeneration,
          requireManaged: true,
          computeNext: (latestDbPos) => {
            const dbObsMs = this.getPositionObservedAtMs(latestDbPos);
            const dbSameDayExchMs = this.getEffectiveSameDayExchangeTsMs(latestDbPos, day);
            if (
              (Number.isFinite(dbObsMs) && targetQuoteObsMs < dbObsMs) ||
              (dbSameDayExchMs !== undefined && targetQuoteObsMs < dbSameDayExchMs)
            ) {
              return null;
            }
            const dbConfirmedVol = this.getEffectiveSameDayConfirmedVolume(latestDbPos, day);
            const baselineMaxVol =
              confirmedSameDayMaxVolume !== undefined && dbConfirmedVol !== undefined
                ? Math.max(confirmedSameDayMaxVolume, dbConfirmedVol)
                : (confirmedSameDayMaxVolume ?? dbConfirmedVol);
            if (
              targetQuote.volume !== undefined &&
              Number.isFinite(targetQuote.volume) &&
              targetQuote.volume >= 0 &&
              baselineMaxVol !== undefined &&
              targetQuote.volume < baselineMaxVol
            ) {
              // 동일 거래일 누적 거래량이 감소한 과거 REST 시세로는 원장 가격·손절선을 덮어쓰지 않는다(R10 Blocker 1).
              return null;
            }
            const computed = this.computePositionState({
              code: latestDbPos.code,
              name: latestDbPos.name,
              kind: latestDbPos.kind,
              qty: latestDbPos.qty,
              sellableQty: latestDbPos.sellableQty,
              averagePrice: latestDbPos.averagePrice,
              currentPrice: targetQuote.price,
              prior: latestDbPos,
              atrValue: latestDbPos.atrValue,
              policy: cfg.policy,
              day,
              nowIso: new Date(this.now()).toISOString(),
              priceObservedAt: targetQuote.receivedAt,
              observedVolume: targetQuote.volume,
              managedByAutopilot: latestDbPos.managedByAutopilot,
              managedQty: latestDbPos.managedQty,
            });
            const monotonicEffectiveStop = Math.max(
              latestDbPos.effectiveStopPrice,
              computed.effectiveStopPrice,
            );
            const monotonicStopLoss = Math.max(
              latestDbPos.stopLossPrice,
              computed.stopLossPrice,
            );
            const monotonicDistancePct =
              monotonicEffectiveStop > 0
                ? ((targetQuote.price - monotonicEffectiveStop) / monotonicEffectiveStop) * 100
                : computed.distanceToStopPct;
            return {
              ...computed,
              stopLossPrice: monotonicStopLoss,
              effectiveStopPrice: monotonicEffectiveStop,
              distanceToStopPct: monotonicDistancePct,
            };
          },
        });
      };

      if (intent === 'protective_exit') {
        if (usablePrefetched !== undefined) {
          if (
            prefetchedAtPriceObsSeq === undefined ||
            latestPosBeforePlan.priceObsSeq !== prefetchedAtPriceObsSeq ||
            usablePrefetched.price > latestPosBeforePlan.effectiveStopPrice ||
            this.isSameDayQuoteMonotonicallyStale(latestPosBeforePlan, usablePrefetched, day) ||
            !recordNonDecreasingSameDayQuoteVolume(usablePrefetched)
          ) {
            return;
          }
        } else {
          // 새로 REST quote를 조회한 분기:
          // 1) 조회 대기 중 원장에 이미 손절선 위로 회복된 최신 관측이 반영된 경우 즉시 취소
          if (
            (latestPosBeforePlan.priceObsSeq ?? 0) > currentPosSeq &&
            latestPosBeforePlan.currentPrice !== null &&
            latestPosBeforePlan.currentPrice > latestPosBeforePlan.effectiveStopPrice
          ) {
            return;
          }
          // 2) 지연되지 않은 새 REST 응답인지 확인 + 손절선 상회 시 공용 isConfirmedStopRecovery 정책으로 미갱신/과거 스냅샷 vs 입증 회복 판별
          const quoteObsMs = this.getQuoteObservedAtMs(quote);
          const latestPosObsMs = this.getPositionObservedAtMs(latestPosBeforePlan);
          const latestWsExchMs = confirmedSameDayMaxExchangeTsMs;
          const isNonDelayedFreshRestQuote =
            !quote.stopped &&
            quote.liquidation !== true &&
            quote.price > 0 &&
            (!Number.isFinite(latestPosObsMs) || quoteObsMs >= latestPosObsMs) &&
            (latestWsExchMs === undefined || quoteObsMs >= latestWsExchMs);
          if (isNonDelayedFreshRestQuote) {
            if (quote.price > latestPosBeforePlan.effectiveStopPrice) {
              const recoveryCheck = isConfirmedStopRecovery({
                quote,
                effectiveStopPrice: latestPosBeforePlan.effectiveStopPrice,
                triggerExchangeTsMs: confirmedSameDayMaxExchangeTsMs,
                triggerVolume: confirmedSameDayMaxVolume,
                priorObservedPrices: collectPriorObservedPrices(latestPosBeforePlan),
              });
              if (recoveryCheck.recovered) {
                recordNonDecreasingSameDayQuoteVolume(quote);
                applyNonDelayedRestQuoteToPosition(quote, expectedPosGen);
                return;
              }
              // 미갱신 또는 거래량 감소 과거 REST 스냅샷으로 판정된 경우:
              // 실시간 하락 가격(latestPosBeforePlan.currentPrice)과 확인된 최대 거래량을 그대로 유지하고 손절 주문을 진행한다.
            } else if (recordNonDecreasingSameDayQuoteVolume(quote)) {
              const refreshedByRest =
                latestPosBeforePlan.currentPrice !== quote.price
                  ? applyNonDelayedRestQuoteToPosition(quote, expectedPosGen)
                  : (() => {
                      const qExch = quote as KisQuote & { exchangeTsMs?: number };
                      const nextVol =
                        qExch.volume !== undefined &&
                        Number.isFinite(qExch.volume) &&
                        qExch.volume >= 0
                          ? Math.max(0, Math.trunc(qExch.volume))
                          : undefined;
                      const nextExchMs =
                        qExch.exchangeTsMs !== undefined &&
                        Number.isFinite(qExch.exchangeTsMs) &&
                        seoulDay(qExch.exchangeTsMs) === day
                          ? qExch.exchangeTsMs
                          : undefined;
                      const curVol = this.getEffectiveSameDayConfirmedVolume(
                        latestPosBeforePlan,
                        day,
                      );
                      const curExchMs = this.getEffectiveSameDayExchangeTsMs(
                        latestPosBeforePlan,
                        day,
                      );
                      if (
                        (nextVol === undefined || (curVol !== undefined && nextVol <= curVol)) &&
                        (nextExchMs === undefined ||
                          (curExchMs !== undefined && nextExchMs <= curExchMs))
                      ) {
                        return null;
                      }
                      return this.store.runInImmediateTx(() => {
                        const dbPos = this.store.autopilotPosition(account, code);
                        if (
                          !dbPos ||
                          !dbPos.managedByAutopilot ||
                          dbPos.qty <= 0 ||
                          (dbPos.managedQty ?? 0) <= 0 ||
                          this.store.positionOwnerQty(account, code, 'autopilot') <= 0 ||
                          (expectedPosGen !== undefined &&
                            dbPos.positionGeneration !== expectedPosGen) ||
                          dbPos.currentPrice !== quote.price
                        ) {
                          return null;
                        }
                        const dbVol = this.getEffectiveSameDayConfirmedVolume(dbPos, day);
                        const dbExch = this.getEffectiveSameDayExchangeTsMs(dbPos, day);
                        const raiseVol =
                          nextVol !== undefined && (dbVol === undefined || nextVol > dbVol);
                        const raiseExch =
                          nextExchMs !== undefined && (dbExch === undefined || nextExchMs > dbExch);
                        if (!raiseVol && !raiseExch) {
                          return dbPos;
                        }
                        return this.store.saveAutopilotPosition(
                          account,
                          {
                            ...dbPos,
                            ...(raiseVol
                              ? { lastConfirmedVolume: nextVol, lastConfirmedVolumeDay: day }
                              : {}),
                            ...(raiseExch
                              ? { lastWsExchangeAtMs: nextExchMs, lastWsExchangeDay: day }
                              : {}),
                          },
                          { syncOwners: false, bumpPriceObsSeq: false },
                        );
                      });
                    })();
              if (refreshedByRest) {
                effectivePosForSubmit = refreshedByRest;
                mergeConfirmedObservationFromPos(refreshedByRest);
              } else {
                const recheckedPos = this.store.autopilotPosition(account, code);
                if (
                  !recheckedPos ||
                  !recheckedPos.managedByAutopilot ||
                  recheckedPos.qty <= 0 ||
                  (recheckedPos.managedQty ?? 0) <= 0 ||
                  (expectedPosGen !== undefined && recheckedPos.positionGeneration !== expectedPosGen)
                ) {
                  return;
                }
                if (
                  recheckedPos.currentPrice !== null &&
                  recheckedPos.currentPrice > recheckedPos.effectiveStopPrice
                ) {
                  return;
                }
                effectivePosForSubmit = recheckedPos;
                mergeConfirmedObservationFromPos(recheckedPos);
              }
            }
          } else if (
            latestPosBeforePlan.currentPrice === null ||
            latestPosBeforePlan.currentPrice > latestPosBeforePlan.effectiveStopPrice
          ) {
            return;
          }
        }
      }

      const sellableQtyForPlan = this.effectiveManagedExitQty(effectivePosForSubmit);
      if (sellableQtyForPlan <= 0) {
        return;
      }
      const plan = planAutopilotSellOrder({
        code,
        kind: effectivePosForSubmit.kind,
        intent,
        policy: cfg.policy,
        risk: this.store.read().risk,
        quote,
        orderbook,
        nowMs: this.now(),
        sellableQty: sellableQtyForPlan,
      });

      if (!plan.ok) {
        this.recordEvent('warning', 'order_blocked', `매도 보류 (${code})`, plan.reason, code);
        return;
      }

      const rawAutopilotOwnerQty = Math.min(
        this.store.positionOwnerQty(account, code, 'autopilot'),
        Math.max(0, Math.trunc(effectivePosForSubmit.managedQty ?? effectivePosForSubmit.qty)),
      );
      const baselineSellFills =
        this.store.autopilotPositionTracking(account, code)?.sellFills ??
        this.store.computeSymbolOrderFillSnapshot(account, code).sellFills;
      const expectedGenAtSubmit = effectivePosForSubmit.positionGeneration ?? expectedPosGen;
      const signalSeqAtSubmit = effectivePosForSubmit.priceObsSeq;
      let resolvedProtectiveAudit: ResolvedProtectiveMarketSellAudit | undefined;
      const context: AutopilotSubmitContext = {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account,
        day,
        signalKey,
        intent,
        assetKind: effectivePosForSubmit.kind,
        policy: cfg.policy,
        expectedPolicyRevision: plannedRevision,
        managedSellCap: rawAutopilotOwnerQty,
        baselineSellFills,
        ...(plan.singleShareLiquidationOverride ? { singleShareLiquidationOverride: true } : {}),
        exchangeNotice: this.effectiveNoticeFor(day),
        bestBid1: plan.bestBid1,
        bestMidPrice: plan.bestMidPrice,
        expectedPositionGeneration: expectedGenAtSubmit,
        signalPriceObsSeq: signalSeqAtSubmit,
        ...(intent === 'protective_exit'
          ? {
              onProtectiveValuationResolved: (audit) => {
                resolvedProtectiveAudit = audit;
              },
            }
          : {}),
        onRiskHalted: () => this.onRiskHalt(),
        onUnknownOrder: () => this.haltInternal('unknown_order', '매도 처리 중 응답 불명 주문이 발생했습니다.'),
        onLossLatched: () =>
          this.recordEvent('warning', 'loss_latched', '일일 손실 한도 영속 래치 잠금', '신규 매수는 닫고 보호매도는 계속 허용합니다.'),
        onLeaseLost: (reason) => this.handleAccountLeaseLost(reason),
      };

      const submitted = await this.paper.submit(
        plan.order,
        (_minimumWaitMs?: number, signalCtx?: AutopilotSignalCheckContext) => {
          if (!this.armed || expectedGen !== this.armGeneration || this.store.read().risk.halted) {
            throw new KisNotSent('자율 운용 해제 또는 긴급정지로 매도 전송을 중단했습니다.');
          }
          const checkNow = this.now();
          if (!this.isWithinRegularSession(day, checkNow) || seoulDay(checkNow) !== day) {
            throw new KisNotSent('KRX 정규장 개장 시간창 밖이어서 매도 주문을 미전송 종결합니다.');
          }
          const latestCfg = this.store.autopilotConfig();
          if (latestCfg.policy.executionMode !== 'live_paper' || latestCfg.revision !== plannedRevision) {
            throw new KisNotSent('주문 준비 중 정책 리비전 변경 또는 shadow 전환으로 매도를 미전송 종결합니다.');
          }
          if (intent !== 'protective_exit' && this.wsMode !== 'live_ws') {
            throw new KisNotSent('방어 모드 전환으로 일반 지정가 청산을 중단했습니다.');
          }
          // R8 Blocker 2 + R9 Blocker 1·2 + R10 Blocker 1:
          // 브로커 주문 검증·HTTP 전송 직전 최신 포지션·세대·원장 회복 가격 및 PaperBroker 직접 조회 시세(단조 최대 누적 거래량·시각 반영)를 모두 재확인한다.
          const dispatchPos = this.store.autopilotPosition(account, code);
          if (
            !dispatchPos ||
            !dispatchPos.managedByAutopilot ||
            dispatchPos.qty <= 0 ||
            (dispatchPos.managedQty ?? 0) <= 0
          ) {
            signalCtx?.markSignalInvalidatedWithoutPenalty();
            throw new AutopilotSignalInvalidatedNotSent(
              '전송 직전 자율 관리 보유 포지션이 청산·해제되어 매도를 취소합니다.',
            );
          }
          if (
            expectedGenAtSubmit !== undefined &&
            dispatchPos.positionGeneration !== expectedGenAtSubmit
          ) {
            signalCtx?.markSignalInvalidatedWithoutPenalty();
            throw new AutopilotSignalInvalidatedNotSent(
              '전송 직전 포지션 세대가 변경되어 이전 세대의 매도를 취소합니다.',
            );
          }
          if (intent === 'protective_exit') {
            mergeConfirmedObservationFromPos(dispatchPos);
            if (
              signalSeqAtSubmit !== undefined &&
              (dispatchPos.priceObsSeq ?? 0) > signalSeqAtSubmit &&
              dispatchPos.currentPrice !== null &&
              dispatchPos.currentPrice > dispatchPos.effectiveStopPrice
            ) {
              signalCtx?.markSignalInvalidatedWithoutPenalty();
              throw new AutopilotSignalInvalidatedNotSent(
                `전송 직전 최신 관측가(${dispatchPos.currentPrice}원)가 유효 손절선(${dispatchPos.effectiveStopPrice}원) 위로 회복되어 보호매도를 취소합니다.`,
              );
            }
            const brokerQuote = signalCtx?.latestBrokerQuote;
            if (brokerQuote) {
              if (brokerQuote.price <= dispatchPos.effectiveStopPrice) {
                recordNonDecreasingSameDayQuoteVolume(brokerQuote);
              } else {
                const brokerQuoteObsMs = this.getQuoteObservedAtMs(brokerQuote);
                const dispatchPosObsMs = this.getPositionObservedAtMs(dispatchPos);
                const isNonDelayedBrokerQuote =
                  !brokerQuote.stopped &&
                  brokerQuote.liquidation !== true &&
                  brokerQuote.price > 0 &&
                  (!Number.isFinite(dispatchPosObsMs) || brokerQuoteObsMs >= dispatchPosObsMs) &&
                  (confirmedSameDayMaxExchangeTsMs === undefined ||
                    brokerQuoteObsMs >= confirmedSameDayMaxExchangeTsMs);
                if (isNonDelayedBrokerQuote) {
                  const brokerRecovery = isConfirmedStopRecovery({
                    quote: brokerQuote,
                    effectiveStopPrice: dispatchPos.effectiveStopPrice,
                    triggerExchangeTsMs: confirmedSameDayMaxExchangeTsMs,
                    triggerVolume: confirmedSameDayMaxVolume,
                    priorObservedPrices: collectPriorObservedPrices(dispatchPos),
                  });
                  if (brokerRecovery.recovered) {
                    recordNonDecreasingSameDayQuoteVolume(brokerQuote);
                    const updatedOnRecovery = applyNonDelayedRestQuoteToPosition(
                      brokerQuote,
                      expectedGenAtSubmit,
                    );
                    const stopForMsg =
                      updatedOnRecovery?.effectiveStopPrice ?? dispatchPos.effectiveStopPrice;
                    signalCtx?.markSignalInvalidatedWithoutPenalty();
                    throw new AutopilotSignalInvalidatedNotSent(
                      `브로커 최종 시세(${brokerQuote.price}원)가 유효 손절선 위로 회복(갱신 손절선 ${stopForMsg}원 · ${brokerRecovery.reason})되어 보호매도를 취소합니다.`,
                    );
                  }
                }
              }
            }
          }
        },
        undefined,
        undefined,
        context,
      );

      if (submitted.status === 'accepted') {
        const submittedReason =
          intent === 'protective_exit' && resolvedProtectiveAudit
            ? formatProtectiveMarketSellReason({
                qty: submitted.qty,
                sellableQty: sellableQtyForPlan,
                valuationPrice: resolvedProtectiveAudit.valuationPrice,
                valuationSource: resolvedProtectiveAudit.valuationSource,
                effectiveProtectiveMaxOrder: resolvedProtectiveAudit.effectiveProtectiveMaxOrder,
                globalUpperOrderCap: resolvedProtectiveAudit.globalUpperOrderCap,
                quoteUpperPrice: resolvedProtectiveAudit.quoteUpperPrice,
                singleShareExemptionApplied:
                  resolvedProtectiveAudit.singleShareCapExemptionApplied,
              })
            : plan.reason;
        this.recordEvent('info', 'order_submitted', `자율 매도 접수 (${code})`, submittedReason, code);
      } else {
        const postGuard =
          intent === 'protective_exit'
            ? this.store.checkAutopilotOrderGuard(account, day, code, intent, this.now())
            : { ok: true as const };
        const protectiveExhausted = !postGuard.ok && postGuard.reasonCode === 'MAX_REJECTS_REACHED';
        this.recordEvent(
          protectiveExhausted ? 'error' : 'warning',
          'order_blocked',
          protectiveExhausted ? `보호청산 거부 상한 도달 (${code})` : `자율 매도 미접수 (${code})`,
          protectiveExhausted && !postGuard.ok ? `${submitted.message} · ${postGuard.reason}` : submitted.message,
          code,
        );
      }
    } catch (err) {
      if (err instanceof AccountLeaseLostError) {
        this.handleAccountLeaseLost(err.message);
        return;
      }
      this.recordEvent(
        'warning',
        'order_blocked',
        `자율 매도 차단 (${code})`,
        err instanceof Error ? err.message : '매도 검증 실패',
        code,
      );
    }
  }

  /** 현재 등록된 장후 동기화 완료 대기 워처 키 개수(`disarm`·`close` 정리 검증용 읽기 전용). */
  get activePostCloseSyncWatcherCount(): number {
    return this.activePostCloseSyncWatchers.size;
  }

  /**
   * `autopilot_daily_close.syncStatus === 'running'` 잔류 레코드를 `MarketDataSync`/`market_sync_runs` 확정 상태와 대조해 갱신한다.
   * - 투영·쓰기 시점에는 `paperAutopilotDailyCloseSchema`(`z.strictObject`)로 계약을 검증하며,
   *   차기 릴리스 추가 필드가 섞인 저장소 행 롤백 읽기는 `Store`의 선언 키 투영(`#417 n3`)과 정합하게 동작한다.
   */
  private reconcileDailyCloseSyncIfRunning(
    account: string,
    day: string,
    current: PaperAutopilotDailyClose,
    options?: { persist?: boolean; shortBusyTimeout?: boolean },
  ): PaperAutopilotDailyClose {
    if (current.syncStatus !== 'running') return current;
    const shouldPersist = options?.persist ?? true;
    const dayCompact = day.replaceAll('-', '');

    if (!this.sync.running && !this.closed && this.store.isOpen && typeof this.sync.inventory === 'function') {
      try {
        if (options?.shortBusyTimeout) {
          this.store.withBusyTimeoutCap(50, () => {
            this.sync.inventory(1);
          });
        } else {
          this.sync.inventory(1);
        }
      } catch {
        // SQLITE_BUSY 또는 커스텀 동기화 스텁 예외 격리
      }
    }

    let matchedRun = null;
    if (this.store.isOpen) {
      try {
        matchedRun = current.syncRunId
          ? this.store.syncRunById(current.syncRunId)
          : this.store.findLegacyPostCloseSyncRun(dayCompact, current.completedAt);
      } catch (err) {
        if (!isSqliteBusyError(err)) throw err;
        return current;
      }
    }

    let resolvedStatus: string | null = null;
    const rawResolvedRunId = current.syncRunId ?? matchedRun?.runId ?? null;
    const resolvedRunId: string | null = rawResolvedRunId ? rawResolvedRunId.slice(0, 80) : null;
    let resolvedCompletedAt: string | null = null;
    let resolvedReasonCode: string | null = null;
    const nowIso = new Date(this.now()).toISOString();

    if (matchedRun && matchedRun.status !== 'running') {
      resolvedStatus = matchedRun.status;
      resolvedCompletedAt =
        typeof matchedRun.finishedAt === 'string' && !Number.isNaN(Date.parse(matchedRun.finishedAt))
          ? new Date(Date.parse(matchedRun.finishedAt)).toISOString()
          : nowIso;
      resolvedReasonCode = matchedRun.reasonCode ? matchedRun.reasonCode.slice(0, 80) : null;
    } else if (!this.sync.running) {
      resolvedStatus = matchedRun ? 'interrupted' : 'failed';
      resolvedCompletedAt = nowIso;
      const fallbackReason = matchedRun?.reasonCode ?? 'SYNC_NOT_RUNNING';
      resolvedReasonCode = fallbackReason ? fallbackReason.slice(0, 80) : null;
    }

    if (resolvedStatus === null) {
      return current;
    }

    const parsedProjected = paperAutopilotDailyCloseSchema.safeParse({
      ...current,
      syncStatus: resolvedStatus,
      syncRunId: resolvedRunId,
      syncCompletedAt: resolvedCompletedAt,
      syncReasonCode: resolvedReasonCode,
    });
    if (!parsedProjected.success) {
      return current;
    }
    const projected: PaperAutopilotDailyClose = parsedProjected.data;

    if (!shouldPersist || this.closed || !this.store.isOpen) {
      return projected;
    }

    try {
      const applyUpdate = () =>
        this.store.updateAutopilotDailyCloseSync({
          account,
          day,
          syncStatus: resolvedStatus,
          syncRunId: resolvedRunId,
          syncCompletedAt: resolvedCompletedAt,
          syncReasonCode: resolvedReasonCode,
        });
      const persisted = options?.shortBusyTimeout
        ? this.store.withBusyTimeoutCap(50, applyUpdate)
        : applyUpdate();
      return persisted ?? projected;
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
      return projected;
    }
  }

  private attachPostCloseSyncCompletionWatcher(
    account: string,
    day: string,
    syncRunId?: string | null,
  ): void {
    if (typeof this.sync.waitForIdle !== 'function') return;
    const watcherKey = `${account}:${day}:${syncRunId ?? 'legacy'}`;
    if (this.activePostCloseSyncWatchers.has(watcherKey)) return;
    const watcherToken = Symbol(watcherKey);
    this.activePostCloseSyncWatchers.set(watcherKey, watcherToken);
    void this.sync
      .waitForIdle()
      .then(() => {
        if (
          this.closed ||
          !this.store.isOpen ||
          this.activePostCloseSyncWatchers.get(watcherKey) !== watcherToken
        ) {
          return;
        }
        const latest = this.store.autopilotDailyClose(account, day);
        if (latest && latest.syncStatus === 'running') {
          this.reconcileDailyCloseSyncIfRunning(account, day, latest);
        }
      })
      .catch(() => {
        // 종료·잠금 경합 시 후속 snapshot/재진입/재기동 경로에서 자가 정합화된다.
      })
      .finally(() => {
        if (this.activePostCloseSyncWatchers.get(watcherKey) === watcherToken) {
          this.activePostCloseSyncWatchers.delete(watcherKey);
        }
      });
  }

  /**
   * 장후 자동 마감·포지션 이월·시세 동기화·매매일지 기록(`>= 폐장 + 10분 afterCloseBuffer`, 단일 트랜잭션 멱등).
   */
  async runPostCloseIfDue(dayOverride?: string): Promise<PaperAutopilotDailyClose | null> {
    const nowMs = this.now();
    const day = dayOverride ?? seoulDay(nowMs);
    const dayCompact = day.replaceAll('-', '');
    const account = this.accountKey();
    if (account === 'unconfigured') return null;

    const existing = this.store.autopilotDailyClose(account, day);
    if (existing) {
      const reconciled = this.reconcileDailyCloseSyncIfRunning(account, day, existing);
      if (reconciled.syncStatus === 'running') {
        this.attachPostCloseSyncCompletionWatcher(account, day, reconciled.syncRunId);
      }
      return reconciled;
    }

    const effectiveCloseNotice = this.effectiveNoticeFor(day);
    if (!afterCloseBuffer(dayCompact, nowMs, effectiveCloseNotice)) {
      return null;
    }

    return this.queue.enqueue(3, async () => {
      const doubleCheck = this.store.autopilotDailyClose(account, day);
      if (doubleCheck) {
        const reconciled = this.reconcileDailyCloseSyncIfRunning(account, day, doubleCheck);
        if (reconciled.syncStatus === 'running') {
          this.attachPostCloseSyncCompletionWatcher(account, day, reconciled.syncRunId);
        }
        return reconciled;
      }

      const confirmedCloseHours = resolveConfirmedKrxHours(day, this.effectiveNoticeFor(day));
      if (!confirmedCloseHours) return null;

      if (this.armed) {
        this.ensurePostOpenBaselineStatePersisted(account, day, this.now());
      }
      const refreshed = await this.paper.refresh(true);
      const balance = refreshed.connection.balance;
      const positions = this.syncPositionsFromConnection(refreshed.connection, day, {
        brokerOrders: refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders,
        rangeMeta: refreshed.autopilotRangeMeta,
      });

      // 익일 이월(carriedOver: true) 상태로 최고가·손절선 영속 보존 (비관리 보유분은 managedByAutopilot=false 유지 및 자동 이월 요약 제외)
      const carriedList: PaperAutopilotDailyClose['carriedPositions'] = [];
      for (const pos of positions) {
        const carriedPos: PaperAutopilotPositionState = {
          ...pos,
          carriedOver: true,
          updatedAt: new Date(this.now()).toISOString(),
        };
        this.store.saveAutopilotPosition(account, carriedPos);
        if (carriedPos.managedByAutopilot) {
          carriedList.push({
            code: carriedPos.code,
            qty: carriedPos.managedQty ?? carriedPos.qty,
            highestPrice: carriedPos.highestPrice,
            effectiveStopPrice: carriedPos.effectiveStopPrice,
          });
        }
      }

      const sessionOpenMs = Date.parse(`${day}T${confirmedCloseHours.open}:00+09:00`);
      const nineAmMs = Date.parse(`${day}T09:00:00+09:00`);
      const preOpenCutoffMs = Math.min(nineAmMs, sessionOpenMs);
      const latch = this.store.autopilotLossLatch(account, day);
      const baselineState = this.store.autopilotBaselineState(account, day);
      const unverifiedSticky =
        this.inMemoryUnverifiedKeys.has(`${account}:${day}`) || baselineState?.unverified === true;
      const preOpenVerified =
        !unverifiedSticky &&
        (baselineState?.preOpenVerified === true ||
          this.dayPreOpenVerifiedFor === day ||
          (this.armedAt !== null && Date.parse(this.armedAt) < preOpenCutoffMs)) &&
        latch !== null &&
        Number.isFinite(latch.baselineEquity) &&
        latch.baselineEquity > 0 &&
        balance !== undefined;

      const baselineEquity = latch?.baselineEquity ?? null;
      const closingEquity = balance?.totalEquity ?? null;
      const closingCash = balance?.cash ?? null;
      // D+2 가수도정산금(prvs_rcdl_excc_amt)은 음수·0 포함 유한 숫자를 원형 보존하고, 누락 시 closingCash 폴백 없이 null로 기록한다.
      const closingSettlementCash =
        balance?.settlementCash !== undefined && Number.isFinite(balance.settlementCash)
          ? balance.settlementCash
          : null;
      // D+1 익일정산금(nxdy_excc_amt)도 음수·0·양수 유한 숫자를 원형 보존하고, 누락·비유한 시 closingCash/closingSettlementCash 폴백 없이 null로 기록한다(#480).
      const closingNextDayCash =
        balance?.nextDayCash !== undefined && Number.isFinite(balance.nextDayCash)
          ? balance.nextDayCash
          : null;
      const todayAccountBrokerOrders = (
        refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders
      ).filter((o) => o.date === dayCompact);
      const latestDayExecutions = this.store.listLatestBrokerExecutionsByDay(account, dayCompact);
      const estimatedCostWon = computeDailyCloseEstimatedCostWon(
        todayAccountBrokerOrders,
        latestDayExecutions,
      );
      // snapshot().baselineUnverified 및 pre-open-auto-arm 계약과 동일하게 3분기(장전 검증 false / 전일 마감·장전 보고서 false / 미검증 sticky true)를 일치시킨다.
      const baselineUnverified =
        unverifiedSticky || (!preOpenVerified && this.resolveVerifiedOpeningBaseline(account, day) === null);
      const effectivePostCloseNotice = this.effectiveNoticeFor(day);
      const prevTradingDay = previousKrxTradingDay(day);
      const prevTradingDayCompact = prevTradingDay ? prevTradingDay.replaceAll('-', '') : null;
      const priorConfirmedCloseByCode = resolveConfirmedPriorDayBarCloses(
        this.store,
        dayCompact,
        prevTradingDayCompact,
        effectivePostCloseNotice,
      );
      const candidateBenchmarkCodes = new Set<string>([
        ...(balance?.positions.map((p) => p.code) ?? []),
        ...todayAccountBrokerOrders.map((o) => o.code),
      ]);
      const openingSnap = this.openingHoldingsByAccountDay.get(`${account}:${day}`) ?? null;
      if (openingSnap) {
        for (const c of openingSnap.heldByCode.keys()) candidateBenchmarkCodes.add(c);
      }
      const existingSignalBook = this.store.autopilotSignalBook(account, day)?.book ?? null;
      if (existingSignalBook) {
        for (const c of existingSignalBook.candidates) {
          if (c.heldQty > 0) candidateBenchmarkCodes.add(c.code);
        }
      }
      const sameDayConfirmedCloseByCode = resolveConfirmedSameDayBarCloses(
        this.store,
        candidateBenchmarkCodes,
        dayCompact,
        effectivePostCloseNotice,
      );
      const activeLocalOrders = this.store.paperOrders();
      const archivedTodayLocalOrders =
        typeof this.store.archivedPaperOrdersByTradeDate === 'function'
          ? this.store.archivedPaperOrdersByTradeDate(dayCompact)
          : [];
      const localOrdersByRequestId = new Map<string, PaperOrder>();
      for (const o of activeLocalOrders) {
        localOrdersByRequestId.set(o.requestId, o);
      }
      for (const o of archivedTodayLocalOrders) {
        if (!localOrdersByRequestId.has(o.requestId)) {
          localOrdersByRequestId.set(o.requestId, o);
        }
      }
      const candidateLocalOrders = [...localOrdersByRequestId.values()];
      const hasUnresolvedLocalOrders = candidateLocalOrders.some(
        (o) => !o.notSent && (o.status === 'unknown' || o.status === 'sending'),
      );
      const normalizeOrderId = (raw?: string): string => (raw ?? '').trim().replace(/^0+(?=\d)/, '');
      const hasUnreflectedLocalFill = candidateLocalOrders.some((o) => {
        if (o.notSent || o.tradeDate !== dayCompact || o.filled <= 0) return false;
        const localBrokerId = normalizeOrderId(o.brokerId);
        if (!localBrokerId) return true;
        const localOrg = o.organization ? normalizeOrderId(o.organization) : '';
        return !todayAccountBrokerOrders.some(
          (b) =>
            normalizeOrderId(b.brokerId) === localBrokerId &&
            (!localOrg || normalizeOrderId(b.organization) === localOrg) &&
            b.code === o.code &&
            b.side === o.side &&
            b.filled >= o.filled,
        );
      });
      const hasLedgerContradiction =
        this.store.isExecutionContradictionBuyHalted(account) ||
        this.store.hasActivePaperContradictionGuard(account) ||
        this.store.hasUnresolvedOwnerContradiction(account) ||
        hasUnreflectedLocalFill;
      const priorCompleteDailyClose = this.store.latestPriorAutopilotDailyClose(account, day);
      const { holdEquity, tradingContribution } = await computeDailyCloseHoldBenchmark({
        day,
        nowMs: this.now(),
        readNowMs: () => this.now(),
        notice: effectivePostCloseNotice,
        baselineUnverified,
        preOpenVerified,
        baselineEquity,
        closingEquity,
        balance,
        balanceConfirmed: isConfirmedConnectionBalance(refreshed.connection),
        rangeQueryFailed: refreshed.autopilotRangeMeta?.rangeQueryFailed === true,
        todayAccountBrokerOrders,
        hasUnresolvedLocalOrders,
        hasLedgerContradiction,
        preOpenSnapshot: openingSnap,
        signalBook: existingSignalBook,
        priorCompleteDailyClose,
        priorConfirmedCloseByCode,
        sameDayConfirmedCloseByCode,
        fetchSameDayRawBarClose: async (code) => {
          if (this.dedicatedRun || !this.kis.configured()) return null;
          try {
            const rows = await this.kis.dailyPage(
              {
                id: randomUUID(),
                code,
                from: dayCompact,
                to: dayCompact,
                adjustment: 'raw',
              },
              dayCompact,
              dayCompact,
            );
            const matched = rows.filter((r) => r.date === dayCompact);
            if (matched.length !== 1) return null;
            const close = matched[0]!.close;
            return Number.isFinite(close) && close > 0 ? close : null;
          } catch {
            return null;
          }
        },
      });
      const pnlAmount =
        baselineEquity !== null && closingEquity !== null ? closingEquity - baselineEquity : null;
      const pnlPct =
        pnlAmount !== null && baselineEquity !== null && baselineEquity > 0
          ? (pnlAmount / baselineEquity) * 100
          : null;

      const claimedIds = new Set(this.store.autopilotDayClaimedRequestIds(account, day));
      const completeness: 'complete' | 'partial' = preOpenVerified ? 'complete' : 'partial';
      const unarmedDayClose =
        !this.armed && this.armedAt === null && claimedIds.size === 0 && latch === null;
      const completenessNote =
        completeness === 'partial'
          ? unverifiedSticky
            ? (baselineState?.reason ??
              this.pendingBaselinePersist.get(`${account}:${day}`)?.reason ??
              '검증된 개장·직전 거래일 마감 기준자산 자료가 부재(baselineUnverified)하여 부분 기준(partial)으로 집계했습니다.')
            : unarmedDayClose
              ? '당일 자율 운용이 무장(가동)되지 않은 상태에서 장후 마감되어 장전 확정 기준자산 없이 부분 기준(partial)으로 집계했습니다.'
              : '장 시작 이후 중도 가동되었거나 개장 전 기준잔고가 없어 가동 시점 이후 부분 기준(partial)으로 집계했습니다.'
          : null;
      const todayAutopilotOrders = refreshed.orders.filter(
        (o) => o.tradeDate === dayCompact && claimedIds.has(o.requestId),
      );
      const filledBuyCount = todayAutopilotOrders.filter((o) => o.side === 'buy' && o.filled > 0).length;
      const filledSellCount = todayAutopilotOrders.filter((o) => o.side === 'sell' && o.filled > 0).length;

      const completedIso = new Date(this.now()).toISOString();
      let syncTriggered = false;
      let syncStatus: string | null = null;
      let syncRunId: string | null = null;
      let syncCompletedAt: string | null = null;
      let syncReasonCode: string | null = null;
      if (!this.dedicatedRun && this.kis.configured()) {
        let syncRes: ReturnType<MarketDataSync['start']> | null = null;
        try {
          syncRes = this.sync.start({
            trigger: 'post_close',
            targetDate: dayCompact,
            includeMaster: true,
          });
        } catch {
          syncTriggered = false;
          syncStatus = 'failed';
          syncRunId = null;
          syncCompletedAt = completedIso;
          syncReasonCode = 'SYNC_START_FAILED';
        }
        if (syncRes !== null) {
          const bodyObj = (syncRes.body ?? {}) as {
            runId?: unknown;
            targetDate?: unknown;
            status?: unknown;
            finishedAt?: unknown;
            reasonCode?: unknown;
          };
          const resRunId =
            typeof bodyObj.runId === 'string' && bodyObj.runId.length > 0 ? bodyObj.runId : null;
          const resTargetDate =
            typeof bodyObj.targetDate === 'string' && bodyObj.targetDate.length > 0
              ? bodyObj.targetDate
              : null;
          const resStatus =
            typeof bodyObj.status === 'string' && bodyObj.status.length > 0
              ? bodyObj.status
              : null;
          const resFinishedAt =
            typeof bodyObj.finishedAt === 'string' && bodyObj.finishedAt.length > 0
              ? bodyObj.finishedAt
              : null;
          const resReasonCode =
            typeof bodyObj.reasonCode === 'string' && bodyObj.reasonCode.length > 0
              ? bodyObj.reasonCode
              : null;

          if (syncRes.code === 202) {
            if (resTargetDate !== null && resTargetDate !== dayCompact) {
              // 타 거래일 동기화가 이미 실행 중이어서 당일 post_close_sync는 시작되지 않음
              syncTriggered = false;
              syncStatus = 'skipped';
              syncRunId = null;
              syncCompletedAt = completedIso;
              syncReasonCode = 'COLLECTION_ACTIVE';
            } else {
              syncTriggered = true;
              syncRunId = resRunId;
              let persistedRun: ReturnType<Store['syncRunById']> = null;
              if (resRunId) {
                try {
                  persistedRun = this.store.syncRunById(resRunId);
                } catch {
                  // start()가 이미 202로 비동기 잡을 기동한 뒤 후속 조회에서 일시 예외가 나더라도 running + syncRunId를 보존한다.
                  persistedRun = null;
                }
              }
              if (persistedRun && persistedRun.status !== 'running') {
                syncStatus = persistedRun.status;
                syncCompletedAt = persistedRun.finishedAt ?? completedIso;
                syncReasonCode = persistedRun.reasonCode ?? null;
              } else if (resStatus && resStatus !== 'running') {
                syncStatus = resStatus;
                syncCompletedAt = resFinishedAt ?? completedIso;
                syncReasonCode = resReasonCode;
              } else {
                syncStatus = 'running';
                syncCompletedAt = null;
                syncReasonCode = resReasonCode;
              }
            }
          } else {
            // 200 (BEFORE_CLOSE_BUFFER / KIS_UNCONFIGURED) · 409 (COLLECTION_ACTIVE) · 503 (SERVER_SHUTTING_DOWN)
            syncTriggered = false;
            syncRunId = resRunId;
            syncStatus = resStatus && resStatus !== 'running' ? resStatus : 'skipped';
            syncCompletedAt = resFinishedAt ?? completedIso;
            syncReasonCode = resReasonCode;
          }
        }
      }

      const journalCode =
        carriedList[0]?.code ??
        todayAutopilotOrders[0]?.code ??
        this.store.autopilotSignalBook(account, day)?.book.candidates[0]?.code ??
        '069500';
      const rawBrokerIds = refreshed.orders.map((o) => o.brokerId);

      const pnlText =
        pnlAmount !== null
          ? `${pnlAmount >= 0 ? '+' : ''}${Math.round(pnlAmount).toLocaleString('ko-KR')}원`
          : '미확정';
      const rawSummaryText = `[자율 모의매매 장후 마감 · ${day} · ${completeness === 'complete' ? '전체' : '부분(partial)'}] 당일 주문 ${todayAutopilotOrders.length}건(매수체결 ${filledBuyCount}건 · 매도체결 ${filledSellCount}건), 평가손익 ${pnlText}, 익일 이월 포지션 ${carriedList.length}종목.`;
      const safeJournalText = this.sanitizeText(rawSummaryText, rawBrokerIds);

      const saved = this.store.saveAutopilotDailyCloseWithJournal({
        account,
        day,
        closeWithoutJournal: {
          day,
          completedAt: completedIso,
          completeness,
          completenessNote,
          baselineUnverified,
          baselineEquity,
          closingEquity,
          closingCash,
          closingSettlementCash,
          closingNextDayCash,
          estimatedCostWon,
          holdEquity,
          tradingContribution,
          pnlAmount,
          pnlPct,
          ordersCount: todayAutopilotOrders.length,
          filledBuyCount,
          filledSellCount,
          carriedPositions: carriedList,
          syncTriggered,
          syncStatus,
          syncRunId,
          syncCompletedAt,
          syncReasonCode,
        },
        journalCode,
        journalText: safeJournalText,
        createdAt: completedIso,
      });

      if (saved.inserted) {
        this.recordEvent('info', 'daily_close', '장후 자동 마감 및 이월 완료', safeJournalText);
      }
      const settledRecord = this.reconcileDailyCloseSyncIfRunning(account, day, saved.record);
      if (settledRecord.syncStatus === 'running') {
        this.attachPostCloseSyncCompletionWatcher(account, day, settledRecord.syncRunId);
      }
      return settledRecord;
    });
  }

  /**
   * 서버 기동 직후(`server/index.ts` 단일 진입점)에서만 호출되는 조건부 `protective_only` 재개 평가기.
   * 8대 필수 진입 게이트 중 단 하나라도 미충족되면 즉시 `disarmed`(또는 기존 `halted`) 상태를 유지하고 차단 사유 기록 + P0 알림을 발행한다.
   */
  async evaluateStartupProtectiveResumeInternal(): Promise<ProtectiveResumeEvaluation> {
    const startControlGen = this.controlGeneration;
    const evalStartMs = this.now();
    const currentDay = seoulDay(evalStartMs);
    const restartCtx = this.store.autopilotRestartContext();
    const recentRestartCount10m = this.store.recentProcessRestartCount(600_000, evalStartMs);
    const cfg = this.store.autopilotConfig();
    const startPolicyRev = cfg.revision;
    this.lastKnownConfig = { revision: cfg.revision, policy: cfg.policy };

    let activeEvalControlGen = startControlGen;
    const getCancellationReason = (): string | null => {
      if (this.closed) {
        return 'GATE_CANCELLED_SERVER_CLOSING: 기동 보호 재개 평가 도중 서버 종료가 시작되어 평가를 중단했습니다.';
      }
      if (this.controlGeneration !== activeEvalControlGen) {
        return 'GATE_CANCELLED_BY_CONTROL_CHANGE: 기동 보호 재개 평가 도중 운영자 무장/해제/정책/정지 제어가 수행되어 평가를 중단했습니다.';
      }
      const latestRev = this.store.autopilotConfig().revision;
      if (latestRev !== startPolicyRev) {
        return `GATE_CANCELLED_POLICY_REVISION_CHANGED: 기동 보호 재개 평가 도중 정책 리비전이 변경되었습니다(${startPolicyRev} -> ${latestRev}).`;
      }
      return null;
    };

    const blockReasons: string[] = [];

    // 게이트 #1: protectiveResumeOnRestart === true (기본값 false, OPT-IN)
    if (this.dedicatedRun) {
      blockReasons.push('GATE_1_RESTRICTED_MODE: 전용 실행 모드에서는 조건부 보호 재개가 비활성화됩니다.');
    }
    if (cfg.policy.protectiveResumeOnRestart !== true) {
      blockReasons.push('GATE_1_OPT_IN_DISABLED: protectiveResumeOnRestart 정책이 비활성화(false) 상태입니다.');
    }

    // 게이트 #2: 동일 KRX 거래일 (직전 armed 거래일 === 현재 KRX 거래일)
    if (!restartCtx.priorArmedDay || restartCtx.priorArmedDay !== currentDay || !isKrxTradingDay(currentDay)) {
      blockReasons.push(
        `GATE_2_DIFFERENT_TRADING_DAY: 직전 무장 거래일(${restartCtx.priorArmedDay ?? '없음'})이 현재 KRX 거래일(${currentDay})과 일치하지 않습니다.`,
      );
    }

    // 게이트 #3: 직전 세션 armed=true 영속 + position_owners[autopilot].qty > 0 관리 포지션 1종목 이상
    const kisConfigured = this.kis.configured();
    const account = kisConfigured ? this.kis.accountFingerprint() : 'unconfigured';
    const initialManagedOwners =
      kisConfigured
        ? this.store
            .positionOwners(account)
            .filter((r) => r.owner === 'autopilot' && r.qty > 0)
        : [];
    // M1: 초기 대조 전 직전 관리 종목별 (code -> managedQty 및 체결 기준점) 스냅샷 보존
    const priorPositionsSnapshot = kisConfigured ? this.store.autopilotPositions(account) : [];
    const priorPositionsByCode = new Map(priorPositionsSnapshot.map((p) => [p.code, p]));
    const priorManagedSnapshot = new Map<
      string,
      {
        managedQty: number;
        priorAccountQty: number;
        priorSellFills?: Record<string, number>;
        priorApBuyFills?: Record<string, number>;
        legacyPriorUpdatedAt?: string;
      }
    >();
    if (kisConfigured) {
      for (const ownerRow of initialManagedOwners) {
        const priorPos = priorPositionsByCode.get(ownerRow.code);
        const tracking = this.store.autopilotPositionTracking(account, ownerRow.code);
        const ownerCursor = this.store.positionOwnerSyncCursor(account, ownerRow.code);
        priorManagedSnapshot.set(ownerRow.code, {
          managedQty: ownerRow.qty,
          priorAccountQty: priorPos?.qty ?? ownerRow.qty,
          priorSellFills: tracking?.sellFills ?? ownerCursor?.sellFills,
          priorApBuyFills: tracking?.apBuyFills,
          legacyPriorUpdatedAt: tracking || ownerCursor ? undefined : priorPos?.updatedAt,
        });
      }
    }

    if (!restartCtx.priorArmed) {
      blockReasons.push('GATE_3_NOT_PRIOR_ARMED: 직전 프로세스 세션이 무장(armed=true) 상태가 아니었습니다.');
    }
    if (!kisConfigured || initialManagedOwners.length === 0) {
      blockReasons.push(
        'GATE_3_NO_AUTOPILOT_MANAGED_HOLDINGS: position_owners[autopilot].qty > 0인 관리 보유 포지션이 없습니다.',
      );
    }

    // 게이트 #4: 로컬 unknown/sending 주문 0건 AND 재시작 전 잔존 미체결 매수(open buy) 0건
    const localOrders = this.store.paperOrders();
    const hasLocalUnresolved = localOrders.some(
      (o) => o.status === 'unknown' || o.status === 'sending',
    );
    if (hasLocalUnresolved) {
      blockReasons.push('GATE_4_LOCAL_UNRESOLVED_ORDER: 로컬 원장에 미해결(unknown/sending) 주문이 존재합니다.');
    }
    const hasLocalOpenBuy = localOrders.some(
      (o) =>
        o.side === 'buy' &&
        (o.status === 'accepted' ||
          o.status === 'partial' ||
          (o.remaining > 0 && !['filled', 'cancelled', 'rejected'].includes(o.status))),
    );
    if (hasLocalOpenBuy) {
      blockReasons.push('GATE_4_OPEN_BUY_ORDER: 재시작 전 잔존 미체결 매수(open buy) 주문이 존재합니다.');
    }

    // 게이트 #5: halted 미발동 + reconcile_contradiction / executionBuyHalt 미발동 + 일일 손실 래치 미발동 + 서킷브레이커 비활성
    const stateSnap = this.store.read();
    if (stateSnap.risk.halted || restartCtx.priorHalted || cfg.halted || this.phase === 'halted') {
      blockReasons.push('GATE_5_HALTED: 전역 긴급정지(risk.halted) 또는 직전 자율 운용 강제정지(halted)가 활성화되어 있습니다.');
    }
    if (
      kisConfigured &&
      (this.store.isExecutionContradictionBuyHalted(account) ||
        this.store.hasActivePaperContradictionGuard(account) ||
        this.store.hasPendingPositionOwnerSeedGraceStrike(account))
    ) {
      blockReasons.push(
        'GATE_5_CONTRADICTION_OR_BUY_HALT: 체결·소유자 원장 모순(reconcile_contradiction / executionBuyHalt) 잠금 또는 검증 보류가 활성화되어 있습니다.',
      );
    }
    if (
      kisConfigured &&
      (this.store.isAccountLossLatched(account, currentDay) ||
        this.store.autopilotLossLatch(account, currentDay)?.locked === true)
    ) {
      blockReasons.push(
        'GATE_5_DAILY_LOSS_LATCHED: 당일 일일 손실 한도 래치가 잠겨 있어 자동 재개가 차단되었습니다.',
      );
    }
    if (
      this.kis.isCircuitBreakerActive() ||
      (kisConfigured && this.store.isAutopilotRateLimitActive(account, currentDay, evalStartMs))
    ) {
      blockReasons.push(
        'GATE_5_CIRCUIT_BREAKER_ACTIVE: KIS 서킷브레이커 또는 호출 제한 보호 쿨다운이 활성 상태입니다.',
      );
    }

    // 게이트 #7 전반부(로컬): KRX 거래일 달력 fresh + 현재 정규장 시간 내
    const cal = checkCalendarFreshness(currentDay);
    if (!cal.fresh) {
      blockReasons.push(
        `GATE_7_CALENDAR_STALE: ${cal.warning ?? 'KRX 거래일 달력 스냅샷이 미검증(stale) 상태입니다.'}`,
      );
    }
    if (!isKrxTradingDay(currentDay) || !this.isWithinRegularSession(currentDay, evalStartMs)) {
      blockReasons.push(
        `GATE_7_OUTSIDE_REGULAR_SESSION: 현재 시각이 KRX 정규장 거래 시간 내가 아닙니다(${currentDay}).`,
      );
    }

    // 게이트 #8: 최근 10분 내 프로세스 재시작 횟수 상한 (3회 초과 시 진입 금지)
    if (recentRestartCount10m > 3) {
      blockReasons.push(
        `GATE_8_RESTART_BURST_EXCEEDED: 최근 10분 내 프로세스 재시작 횟수(${recentRestartCount10m}회)가 상한(3회)을 초과했습니다.`,
      );
    }

    const finalizeCancelled = (
      reason: string,
      evalArmGen: number | null = null,
    ): ProtectiveResumeEvaluation => {
      if (evalArmGen !== null && this.armGeneration === evalArmGen) {
        ++this.wsEstablishSeq;
        try {
          this.realtime.stopAutopilot(evalArmGen);
        } catch {
          // 취소 세대 소켓 정리 오류 무시
        }
        this.stopSupervisorTimer();
        this.armed = false;
        this.armedAt = null;
        this.activeDay = null;
        this.protectiveOnlyLatch = false;
        this.wsMode = 'idle';
        if (!this.dedicatedRun && this.phase !== 'halted') {
          this.phase = 'disarmed';
        }
        try {
          this.store.withBusyTimeoutCap(50, () => {
            this.store.setAutopilotArmedState(false, null);
          });
        } catch {
          // 취소 복구 시 DB 상태 원복 best-effort
        }
      }
      const evaluation = protectiveResumeEvaluationSchema.parse({
        evaluatedAt: new Date(this.now()).toISOString(),
        outcome: 'remained_disarmed',
        resumed: false,
        blockReasons: [this.sanitizeText(reason)],
        recentRestartCount10m,
        priorArmed: restartCtx.priorArmed,
        priorArmedDay: restartCtx.priorArmedDay,
        currentDay,
      });
      this.lastProtectiveResumeEvaluation = evaluation;
      return evaluation;
    };

    const finalizeBlocked = (reasons: string[]): ProtectiveResumeEvaluation => {
      const cancelNow = getCancellationReason();
      if (cancelNow) {
        return finalizeCancelled(cancelNow);
      }
      this.armed = false;
      this.armedAt = null;
      this.protectiveOnlyLatch = false;
      this.wsMode = 'idle';
      if (!this.dedicatedRun && this.phase !== 'halted') {
        this.phase = 'disarmed';
      }
      const evaluation = protectiveResumeEvaluationSchema.parse({
        evaluatedAt: new Date(this.now()).toISOString(),
        outcome: 'remained_disarmed',
        resumed: false,
        blockReasons: reasons.map((r) => this.sanitizeText(r)),
        recentRestartCount10m,
        priorArmed: restartCtx.priorArmed,
        priorArmedDay: restartCtx.priorArmedDay,
        currentDay,
      });
      this.lastProtectiveResumeEvaluation = evaluation;

      if (account !== 'unconfigured') {
        try {
          this.recordEvent(
            restartCtx.priorArmed && cfg.policy.protectiveResumeOnRestart ? 'warning' : 'info',
            'protective_resume',
            '조건부 보호 전용(protective_only) 재개 차단 · Disarmed 유지',
            evaluation.blockReasons.join(' | '),
          );
        } catch {
          // 이벤트 영속화 실패 격리
        }
      }
      this.notifier?.notifyP0({
        eventType: 'protective_resume_status',
        entityKey: `${account}:blocked`,
        title: '조건부 보호 전용(protective_only) 재개 차단 · Disarmed 유지',
        detail: evaluation.blockReasons.join(' | '),
        severity: restartCtx.priorArmed && cfg.policy.protectiveResumeOnRestart ? 'warning' : 'info',
      });
      return evaluation;
    };

    const preOnlineCancel = getCancellationReason();
    if (preOnlineCancel) {
      return finalizeCancelled(preOnlineCancel);
    }
    if (blockReasons.length > 0) {
      return finalizeBlocked(blockReasons);
    }

    // 게이트 #6 & #7 후반부(온라인 검증): Lease 핸들 획득 + 초기 대조 + foreign_orders/probation/실보유 검증 + 전 관리종목 개별 신선 시세 확보
    let evalLeaseHandleId: symbol | null = null;
    let enteredProtectiveOnly = false;
    let evalArmGen: number | null = null;
    try {
      const dayCompact = currentDay.replaceAll('-', '');
      const activeKisStrategy = stateSnap.strategies.some(
        (s) => s.environment === 'kis-paper' && s.active,
      );
      const morningReport = this.store.morning(account, currentDay);
      const morningActiveToday =
        this.realtime.morningRun().armed ||
        (morningReport?.approvedAt !== null &&
          morningReport?.approvedAt !== undefined &&
          !afterCloseBuffer(dayCompact, evalStartMs, this.effectiveNoticeFor(currentDay)));
      const foreignSocketOwner =
        this.realtime.socketOwner() !== null && this.realtime.socketOwner() !== 'autopilot';
      if (activeKisStrategy || morningActiveToday || foreignSocketOwner) {
        blockReasons.push(
          'GATE_6_MODE_CONFLICT: 활성 KIS 전략·장전 승인 포트폴리오 또는 타 실시간 구독 세션과 충돌합니다.',
        );
        return finalizeBlocked(blockReasons);
      }

      if (this.activeLeaseHandleId !== null || this.armed || this.armInFlight !== null) {
        return finalizeCancelled(
          'GATE_CANCELLED_BY_CONTROL_CHANGE: 이미 다른 제어 세대가 계좌 Lease 또는 무장을 보유 중입니다.',
        );
      }
      try {
        evalLeaseHandleId = this.accountLease.acquireHandle(account).handleId;
        this.activeLeaseHandleId = evalLeaseHandleId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '계좌 배타 Lease 획득 실패';
        blockReasons.push(`GATE_6_ACCOUNT_LEASE_FAILED: ${msg}`);
        return finalizeBlocked(blockReasons);
      }

      const afterLeaseCancel = getCancellationReason();
      if (afterLeaseCancel) {
        return finalizeCancelled(afterLeaseCancel);
      }

      let refreshed: Awaited<ReturnType<PaperBroker['refresh']>>;
      try {
        refreshed = await this.queue.enqueue(1, () => this.paper.refresh(true));
      } catch (err) {
        const cancelAfterReconcileErr = getCancellationReason();
        if (cancelAfterReconcileErr) {
          return finalizeCancelled(cancelAfterReconcileErr);
        }
        const msg = err instanceof Error ? err.message : '초기 KIS 계좌·주문 대조 실패';
        blockReasons.push(`GATE_6_INITIAL_RECONCILE_FAILED: ${msg}`);
        return finalizeBlocked(blockReasons);
      }

      const afterReconcileCancel = getCancellationReason();
      if (afterReconcileCancel) {
        return finalizeCancelled(afterReconcileCancel);
      }

      const balanceOk = Boolean(
        refreshed.connection.balance &&
          refreshed.connection.status.complete &&
          refreshed.connection.status.phase === 'ready',
      );
      const ordersConsistent =
        !refreshed.autopilotRangeMeta?.rangeQueryFailed &&
        !refreshed.autopilotRangeMeta?.hasInconsistentHistoricalRows &&
        !refreshed.priorForeignQueryFailed &&
        !refreshed.brokerOrders.some((o) => o.quantityInconsistent === true);
      if (!balanceOk || !ordersConsistent) {
        blockReasons.push(
          'GATE_6_INITIAL_RECONCILE_FAILED: 초기 계좌 잔고 또는 브로커 일별 주문 조회가 불완전하거나 손상 행이 감지되었습니다.',
        );
        return finalizeBlocked(blockReasons);
      }

      // 대조 직후 게이트 #4/#5/#6 사후 상태 재검증
      if (this.store.read().risk.halted || this.phase === 'halted') {
        blockReasons.push('GATE_5_HALTED: 초기 대조 중 긴급정지 상태가 감지되었습니다.');
      }
      if (
        this.store.isExecutionContradictionBuyHalted(account) ||
        this.store.hasActivePaperContradictionGuard(account) ||
        this.store.hasPendingPositionOwnerSeedGraceStrike(account)
      ) {
        blockReasons.push(
          'GATE_5_CONTRADICTION_OR_BUY_HALT: 초기 대조에서 원장 모순(reconcile_contradiction) 또는 소유자 검증 보류가 감지되었습니다.',
        );
      }
      if (
        this.store.isAccountLossLatched(account, currentDay) ||
        this.store.autopilotLossLatch(account, currentDay)?.locked === true
      ) {
        blockReasons.push(
          'GATE_5_DAILY_LOSS_LATCHED: 초기 대조 결과 당일 일일 손실 래치가 활성화되었습니다.',
        );
      }
      if (this.kis.isCircuitBreakerActive()) {
        blockReasons.push('GATE_5_CIRCUIT_BREAKER_ACTIVE: 초기 대조 중 KIS 서킷브레이커가 발동했습니다.');
      }
      if (refreshed.orders.some((o) => o.status === 'unknown' || o.status === 'sending')) {
        blockReasons.push(
          'GATE_4_LOCAL_UNRESOLVED_ORDER: 초기 대조 결과 미해결(unknown/sending) 주문이 확인되었습니다.',
        );
      }
      if (
        refreshed.orders.some(
          (o) =>
            o.side === 'buy' &&
            (o.status === 'accepted' ||
              o.status === 'partial' ||
              (o.remaining > 0 && !['filled', 'cancelled', 'rejected'].includes(o.status))),
        ) ||
        refreshed.brokerOrders.some((o) => o.side === 'buy' && o.remaining > 0 && !o.cancelled)
      ) {
        blockReasons.push(
          'GATE_4_OPEN_BUY_ORDER: 브로커 또는 로컬 원장에 미체결 매수(open buy) 주문이 남아 있습니다.',
        );
      }
      if (this.store.hasBlockingForeignOrders(account)) {
        blockReasons.push(
          'GATE_6_FOREIGN_ORDER_PRESENT: 미확인 또는 매칭 유예 외부 주문(foreign_orders)이 존재합니다.',
        );
      }
      if (this.store.hasUnresolvedProbationPositions(account)) {
        blockReasons.push('GATE_6_PROBATION_PRESENT: 미해소 격리(probation) 보유 수량이 존재합니다.');
      }

      const postReconcileManagedOwners = this.store
        .positionOwners(account)
        .filter((r) => r.owner === 'autopilot' && r.qty > 0);
      const postReconcileManagedByCode = new Map(
        postReconcileManagedOwners.map((r) => [r.code, r.qty]),
      );
      const heldMap = new Map<string, number>();
      for (const p of refreshed.connection.balance?.positions ?? []) {
        if (p.qty > 0) {
          heldMap.set(p.code, Math.max(0, Math.floor(p.qty)));
        }
      }

      // M1: 초기 대조 전 직전 관리 종목별 스냅샷과 대조 후 브로커 보유·당일 매도 체결 증거를 종목 단위로 비교하여
      // 체결 증거로 설명되지 않는 관리 수량 감소·종목 소실이 1건이라도 있으면 즉시 차단
      const reconcileBrokerOrders = refreshed.autopilotBrokerOrders ?? refreshed.brokerOrders;
      for (const [code, priorInfo] of priorManagedSnapshot.entries()) {
        const brokerHeld = heldMap.get(code) ?? 0;
        const postManagedQty = postReconcileManagedByCode.get(code) ?? 0;
        const fillSnap = this.store.computeSymbolOrderFillSnapshot(
          account,
          code,
          reconcileBrokerOrders,
        );
        const incrementalSellQty =
          priorInfo.priorSellFills !== undefined
            ? this.store
                .resolveIncrementalSellEvents(fillSnap.sellDetails, priorInfo.priorSellFills)
                .reduce((sum, ev) => sum + ev.qty, 0)
            : Object.values(fillSnap.sellDetails)
                .filter((d) => !priorInfo.legacyPriorUpdatedAt || d.date >= dayCompact)
                .reduce((sum, d) => sum + d.qty, 0);
        const { unclampedManagedQty } = this.store.computeNextAutopilotManagedQty({
          heldQty: brokerHeld,
          priorAccountQty: priorInfo.priorAccountQty,
          baseManagedQty: priorInfo.managedQty,
          priorSellFills: priorInfo.priorSellFills,
          priorApBuyFills: priorInfo.priorApBuyFills,
          account,
          code,
          legacyPriorUpdatedAt: priorInfo.legacyPriorUpdatedAt,
          fillSnap,
        });
        const minExpectedBySells = Math.max(0, priorInfo.managedQty - incrementalSellQty);
        const expectedManagedQty = Math.max(minExpectedBySells, unclampedManagedQty);
        if (brokerHeld < expectedManagedQty || postManagedQty < expectedManagedQty) {
          blockReasons.push(
            `GATE_6_UNEXPLAINED_MANAGED_POSITION_LOSS (${code}): 직전 autopilot 관리 수량(${priorInfo.managedQty}주)이 매도 체결 증거(신규 체결 ${incrementalSellQty}주) 없이 감소·소실되었습니다(브로커 실보유 ${brokerHeld}주, 대조 후 관리 ${postManagedQty}주).`,
          );
        }
      }

      if (postReconcileManagedOwners.length === 0) {
        blockReasons.push(
          'GATE_3_NO_AUTOPILOT_MANAGED_HOLDINGS: 초기 대조 후 보호 감시 대상 autopilot 관리 보유 수량이 0주입니다.',
        );
      }
      for (const ownerRow of postReconcileManagedOwners) {
        const brokerHeld = heldMap.get(ownerRow.code) ?? 0;
        if (brokerHeld < ownerRow.qty) {
          blockReasons.push(
            `GATE_6_BROKER_HELD_BELOW_MANAGED: 종목 ${ownerRow.code} 브로커 실보유(${brokerHeld}주) < autopilot 관리수량(${ownerRow.qty}주)입니다.`,
          );
        }
      }

      if (blockReasons.length > 0) {
        return finalizeBlocked(blockReasons);
      }

      // 게이트 #7 후반부: 모든 autopilot 관리 보유 종목별 개별 신선 시세 확보 + 달력/정규장 시각 재검증
      const quoteCheckNowMs = this.now();
      const postCal = checkCalendarFreshness(currentDay);
      if (!postCal.fresh) {
        blockReasons.push(
          `GATE_7_CALENDAR_STALE: ${postCal.warning ?? 'KRX 거래일 달력 스냅샷 미검증 상태입니다.'}`,
        );
        return finalizeBlocked(blockReasons);
      }
      if (!this.isWithinRegularSession(currentDay, quoteCheckNowMs)) {
        blockReasons.push(
          `GATE_7_OUTSIDE_REGULAR_SESSION: 시세 검증 시점에 정규장 거래 시간을 벗어났습니다(${currentDay}).`,
        );
        return finalizeBlocked(blockReasons);
      }

      const freshQuotesByCode = new Map<
        string,
        {
          quote: KisQuote;
          seqBeforeReq: number;
          seqAfterRes: number;
          capturedGeneration: number | undefined;
          supersededUseLatestPos?: boolean;
        }
      >();
      for (const ownerRow of postReconcileManagedOwners) {
        const preQuotePos = this.store.autopilotPosition(account, ownerRow.code);
        const seqBeforeReq = preQuotePos?.priceObsSeq ?? 0;
        const capturedGeneration = preQuotePos?.positionGeneration;
        let quote: KisQuote;
        try {
          quote = await this.kis.quote(ownerRow.code, 'identified');
        } catch (err) {
          const cancelAfterQuoteErr = getCancellationReason();
          if (cancelAfterQuoteErr) {
            return finalizeCancelled(cancelAfterQuoteErr);
          }
          const msg = err instanceof Error ? err.message : '개별 현재가 조회 실패';
          blockReasons.push(`GATE_7_SYMBOL_QUOTE_UNAVAILABLE (${ownerRow.code}): ${msg}`);
          continue;
        }
        const postQuotePos = this.store.autopilotPosition(account, ownerRow.code);
        const seqAfterRes = postQuotePos?.priceObsSeq ?? seqBeforeReq;
        const cancelAfterQuote = getCancellationReason();
        if (cancelAfterQuote) {
          return finalizeCancelled(cancelAfterQuote);
        }
        const receivedMs = Date.parse(quote.receivedAt);
        const ageMs = this.now() - receivedMs;
        if (
          !Number.isFinite(receivedMs) ||
          ageMs < -1_000 ||
          ageMs > 15_000 ||
          quote.price <= 0 ||
          quote.stopped ||
          quote.liquidation === true
        ) {
          blockReasons.push(
            `GATE_7_SYMBOL_QUOTE_STALE_OR_STOPPED (${ownerRow.code}): 신선한 정상 거래 시세를 확보하지 못했습니다(stopped=${String(quote.stopped)}, ageMs=${Math.round(ageMs)}).`,
          );
          continue;
        }
        freshQuotesByCode.set(ownerRow.code, {
          quote,
          seqBeforeReq,
          seqAfterRes,
          capturedGeneration,
          supersededUseLatestPos: false,
        });
      }

      if (this.kis.isCircuitBreakerActive()) {
        blockReasons.push('GATE_5_CIRCUIT_BREAKER_ACTIVE: 개별 시세 확인 중 KIS 서킷브레이커가 발동했습니다.');
      }

      if (blockReasons.length > 0) {
        return finalizeBlocked(blockReasons);
      }

      // R9 Major 3 (3점 선형화 — seqBeforeReq / seqAfterRes / currentSeq):
      // 밀리초 타임스탬프 동률에 의존하지 않고 단조 순번의 3개 시점만으로 기동 시세와 원장 대조 간 인과 순서를 확정한다.
      // - 경우 1 (seqBeforeReq === seqAfterRes && currentSeq > seqAfterRes):
      //   시세 응답이 완료된 **뒤**에 별도 대조/틱이 원장을 갱신(rising-price 및 same-ms) -> 인과적으로 latestPos가 최신이므로 latestPos 유지.
      // - 경우 2 (seqAfterRes > seqBeforeReq 또는 세대 변경):
      //   시세 요청과 응답 **사이**에 대조가 끼어듦(newly-fallen 및 동일 밀리초 fallen-tie 포함!) ->
      //   가격 불일치 시 밀리초 동률 여부를 불문하고 최대 2회 최신 REST 시세를 재조회(seqBeforeReq2 === seqAfterRes2 선형화)하여
      //   원장 갱신·손절 평가까지 완결하고, 끝내 경합 미해소 시 Fail-Closed(disarmed) 보류한다.
      for (const ownerRow of postReconcileManagedOwners) {
        const entry = freshQuotesByCode.get(ownerRow.code);
        if (!entry) continue;
        const latestPos = this.store.autopilotPosition(account, ownerRow.code);
        if (
          !latestPos ||
          !latestPos.managedByAutopilot ||
          latestPos.qty <= 0 ||
          (latestPos.managedQty ?? 0) <= 0
        ) {
          continue;
        }
        const currentSeq = latestPos.priceObsSeq ?? 0;
        const genChanged =
          entry.capturedGeneration !== undefined &&
          latestPos.positionGeneration !== entry.capturedGeneration;

        if (!genChanged && entry.seqBeforeReq === entry.seqAfterRes) {
          if (currentSeq === entry.seqAfterRes) {
            continue;
          }
          if (currentSeq > entry.seqAfterRes) {
            freshQuotesByCode.set(ownerRow.code, { ...entry, supersededUseLatestPos: true });
            continue;
          }
        }

        if (
          !genChanged &&
          entry.seqAfterRes > entry.seqBeforeReq &&
          currentSeq === entry.seqAfterRes &&
          latestPos.currentPrice !== null &&
          latestPos.currentPrice === entry.quote.price
        ) {
          freshQuotesByCode.set(ownerRow.code, {
            ...entry,
            seqBeforeReq: currentSeq,
            seqAfterRes: currentSeq,
            capturedGeneration: latestPos.positionGeneration,
            supersededUseLatestPos: false,
          });
          continue;
        }

        let resolvedRace = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          const cancelBeforeRetry = getCancellationReason();
          if (cancelBeforeRetry) {
            return finalizeCancelled(cancelBeforeRetry);
          }
          const retryNowMs = this.now();
          const retryDay = seoulDay(retryNowMs);
          const retryCal = checkCalendarFreshness(retryDay);
          if (retryDay !== currentDay || !retryCal.fresh) {
            blockReasons.push(
              `GATE_7_CALENDAR_STALE: 시세 경합 재조회 중 거래일 변경 또는 달력 스냅샷 미검증 상태입니다(${retryDay}).`,
            );
            return finalizeBlocked(blockReasons);
          }
          if (!this.isWithinRegularSession(currentDay, retryNowMs)) {
            blockReasons.push(
              `GATE_7_OUTSIDE_REGULAR_SESSION: 시세 경합 재조회 중 정규장 거래 시간을 벗어났습니다(${currentDay}).`,
            );
            return finalizeBlocked(blockReasons);
          }
          if (this.kis.isCircuitBreakerActive()) {
            blockReasons.push(
              'GATE_5_CIRCUIT_BREAKER_ACTIVE: 시세 경합 재조회 중 KIS 서킷브레이커가 발동했습니다.',
            );
            return finalizeBlocked(blockReasons);
          }

          const retryPrePos = this.store.autopilotPosition(account, ownerRow.code);
          if (
            !retryPrePos ||
            !retryPrePos.managedByAutopilot ||
            retryPrePos.qty <= 0 ||
            (retryPrePos.managedQty ?? 0) <= 0
          ) {
            break;
          }
          const seqBeforeReq2 = retryPrePos.priceObsSeq ?? 0;
          const retryGen = retryPrePos.positionGeneration;

          let retryQuote: KisQuote;
          try {
            retryQuote = await this.kis.quote(ownerRow.code, 'identified');
          } catch (err) {
            const cancelOnErr = getCancellationReason();
            if (cancelOnErr) {
              return finalizeCancelled(cancelOnErr);
            }
            const msg = err instanceof Error ? err.message : '경합 해소 시세 재조회 실패';
            blockReasons.push(`GATE_7_SYMBOL_QUOTE_UNAVAILABLE (${ownerRow.code}): ${msg}`);
            return finalizeBlocked(blockReasons);
          }
          const afterRetryPos = this.store.autopilotPosition(account, ownerRow.code);
          const seqAfterRes2 = afterRetryPos?.priceObsSeq ?? seqBeforeReq2;
          const cancelAfterRetry = getCancellationReason();
          if (cancelAfterRetry) {
            return finalizeCancelled(cancelAfterRetry);
          }
          const retryReceivedMs = Date.parse(retryQuote.receivedAt);
          const retryAgeMs = this.now() - retryReceivedMs;
          if (
            !Number.isFinite(retryReceivedMs) ||
            retryAgeMs < -1_000 ||
            retryAgeMs > 15_000 ||
            retryQuote.price <= 0 ||
            retryQuote.stopped ||
            retryQuote.liquidation === true
          ) {
            blockReasons.push(
              `GATE_7_SYMBOL_QUOTE_STALE_OR_STOPPED (${ownerRow.code}): 경합 해소 시세 재조회 결과가 유효하지 않습니다(stopped=${String(retryQuote.stopped)}, ageMs=${Math.round(retryAgeMs)}).`,
            );
            return finalizeBlocked(blockReasons);
          }

          if (
            !afterRetryPos ||
            !afterRetryPos.managedByAutopilot ||
            afterRetryPos.qty <= 0 ||
            (afterRetryPos.managedQty ?? 0) <= 0
          ) {
            break;
          }
          const afterRetryGenSame = afterRetryPos.positionGeneration === retryGen;
          if (afterRetryGenSame && seqBeforeReq2 === seqAfterRes2) {
            freshQuotesByCode.set(ownerRow.code, {
              quote: retryQuote,
              seqBeforeReq: seqBeforeReq2,
              seqAfterRes: seqAfterRes2,
              capturedGeneration: retryGen,
              supersededUseLatestPos: false,
            });
            resolvedRace = true;
            break;
          }
        }

        if (!resolvedRace) {
          const checkStillManaged = this.store.autopilotPosition(account, ownerRow.code);
          if (
            checkStillManaged &&
            checkStillManaged.managedByAutopilot &&
            checkStillManaged.qty > 0 &&
            (checkStillManaged.managedQty ?? 0) > 0
          ) {
            blockReasons.push(
              `GATE_7_SYMBOL_QUOTE_RACE_UNRESOLVED (${ownerRow.code}): 기동 시세 조회와 원장 대조 경합이 반복되어 최신 시세 선후를 확정할 수 없어 보호 재개를 차단했습니다.`,
            );
            return finalizeBlocked(blockReasons);
          }
        }
      }

      const preCommitCancel = getCancellationReason();
      if (preCommitCancel) {
        return finalizeCancelled(preCommitCancel);
      }

      // M2 + N1 + R4-B1 + R4-A: 커밋 직전(동일 트랜잭션 경계) 및 마지막 await(WS 승인키) 직후 양쪽에서 호출되는
      // 전체 변동 가능 게이트 전수 재읽기·재평가기.
      const evaluateAllMutableCommitGates = (checkNowMs: number): string[] => {
        const reasons: string[] = [];
        const commitDay = seoulDay(checkNowMs);
        const commitDayCompact = commitDay.replaceAll('-', '');
        const latestPolicyCfg = this.store.autopilotConfig();
        const latestWorkspaceState = this.store.read();

        if (
          evalLeaseHandleId === null ||
          !this.accountLease.isHandleActive(account, evalLeaseHandleId)
        ) {
          reasons.push(
            'GATE_6_ACCOUNT_LEASE_LOST: 진입 확정 직전 계좌 배타 Lease 소유권이 유효하지 않아 무장 진입을 차단했습니다.',
          );
        }

        if (this.dedicatedRun) {
          reasons.push('GATE_1_RESTRICTED_MODE: 전용 실행 모드에서는 조건부 보호 재개가 비활성화됩니다.');
        }
        if (latestPolicyCfg.policy.protectiveResumeOnRestart !== true) {
          reasons.push('GATE_1_OPT_IN_DISABLED: 진입 확정 직전 protectiveResumeOnRestart 정책이 비활성화 상태입니다.');
        }
        if (
          commitDay !== currentDay ||
          commitDay !== restartCtx.priorArmedDay ||
          !isKrxTradingDay(commitDay)
        ) {
          reasons.push(
            `GATE_2_DIFFERENT_TRADING_DAY: 진입 확정 시점에 KRX 거래일이 변경되었습니다(${currentDay} -> ${commitDay}).`,
          );
        }
        const commitCal = checkCalendarFreshness(commitDay);
        if (!commitCal.fresh) {
          reasons.push(
            `GATE_7_CALENDAR_STALE: ${commitCal.warning ?? '커밋 직전 KRX 거래일 달력 스냅샷 미검증 상태입니다.'}`,
          );
        }
        if (!this.isWithinRegularSession(commitDay, checkNowMs)) {
          reasons.push(
            `GATE_7_OUTSIDE_REGULAR_SESSION: 진입 확정 직전 시각이 KRX 정규장 거래 시간을 벗어났습니다(${commitDay}).`,
          );
        }
        if (latestWorkspaceState.risk.halted || latestPolicyCfg.halted || this.phase === 'halted') {
          reasons.push('GATE_5_HALTED: 진입 확정 직전 긴급정지(halted) 상태가 감지되었습니다.');
        }
        if (
          this.store.isAccountLossLatched(account, commitDay) ||
          this.store.autopilotLossLatch(account, commitDay)?.locked === true
        ) {
          reasons.push(
            'GATE_5_DAILY_LOSS_LATCHED: 진입 확정 직전 계좌 당일 손실 한도 래치가 활성화되어 보호 재개를 차단했습니다.',
          );
        }
        if (
          this.store.isExecutionContradictionBuyHalted(account) ||
          this.store.hasActivePaperContradictionGuard(account) ||
          this.store.hasPendingPositionOwnerSeedGraceStrike(account)
        ) {
          reasons.push(
            'GATE_5_CONTRADICTION_OR_BUY_HALT: 진입 확정 직전 원장·소유자 모순 잠금 또는 시드 검증 보류가 활성화되어 있습니다.',
          );
        }
        if (
          this.kis.isCircuitBreakerActive() ||
          this.store.isAutopilotRateLimitActive(account, commitDay, checkNowMs)
        ) {
          reasons.push(
            'GATE_5_CIRCUIT_BREAKER_ACTIVE: 진입 확정 직전 KIS 서킷브레이커 또는 호출 제한 보호 쿨다운이 활성 상태입니다.',
          );
        }

        const latestLocalOrders = this.store.paperOrders();
        if (latestLocalOrders.some((o) => o.status === 'unknown' || o.status === 'sending')) {
          reasons.push(
            'GATE_4_LOCAL_UNRESOLVED_ORDER: 진입 확정 직전 로컬 원장에 미해결(unknown/sending) 주문이 존재합니다.',
          );
        }
        if (
          latestLocalOrders.some(
            (o) =>
              o.side === 'buy' &&
              (o.status === 'accepted' ||
                o.status === 'partial' ||
                (o.remaining > 0 && !['filled', 'cancelled', 'rejected'].includes(o.status))),
          ) ||
          refreshed.brokerOrders.some((o) => o.side === 'buy' && o.remaining > 0 && !o.cancelled)
        ) {
          reasons.push(
            'GATE_4_OPEN_BUY_ORDER: 진입 확정 직전 로컬 또는 브로커 원장에 미체결 매수(open buy) 주문이 존재합니다.',
          );
        }
        if (this.store.hasBlockingForeignOrders(account)) {
          reasons.push(
            'GATE_6_FOREIGN_ORDER_PRESENT: 진입 확정 직전 미확인·유예 외부 주문(foreign_orders)이 존재합니다.',
          );
        }
        if (this.store.hasUnresolvedProbationPositions(account)) {
          reasons.push(
            'GATE_6_PROBATION_PRESENT: 진입 확정 직전 미해소 격리(probation) 보유 수량이 존재합니다.',
          );
        }

        const latestManagedOwners = this.store
          .positionOwners(account)
          .filter((r) => r.owner === 'autopilot' && r.qty > 0);
        const latestAutopilotPosByCode = new Map(
          this.store.autopilotPositions(account).map((p) => [p.code, p]),
        );
        if (latestManagedOwners.length === 0) {
          reasons.push(
            'GATE_3_NO_AUTOPILOT_MANAGED_HOLDINGS: 진입 확정 직전 보호 감시 대상 autopilot 관리 보유 수량이 0주입니다.',
          );
        }
        for (const ownerRow of latestManagedOwners) {
          const latestPos = latestAutopilotPosByCode.get(ownerRow.code);
          const latestPosHeld = latestPos ? Math.max(0, Math.trunc(latestPos.qty)) : 0;
          const latestPosManaged =
            latestPos && latestPos.managedByAutopilot
              ? Math.max(0, Math.trunc(latestPos.managedQty ?? latestPos.qty))
              : 0;
          if (latestPosHeld < ownerRow.qty || latestPosManaged !== ownerRow.qty) {
            reasons.push(
              `GATE_6_BROKER_HELD_BELOW_MANAGED: 진입 확정 직전 종목 ${ownerRow.code} 원장 실보유(${latestPosHeld}주)/관리(${latestPosManaged}주) 불변식이 autopilot 소유자(${ownerRow.qty}주)와 일치하지 않습니다.`,
            );
          }
          const quoteEntry = freshQuotesByCode.get(ownerRow.code);
          const quote = quoteEntry?.quote;
          const receivedMs = quote ? Date.parse(quote.receivedAt) : Number.NaN;
          const commitAgeMs = checkNowMs - receivedMs;
          if (
            !quote ||
            !Number.isFinite(receivedMs) ||
            commitAgeMs < -1_000 ||
            commitAgeMs > 15_000 ||
            quote.price <= 0 ||
            quote.stopped ||
            quote.liquidation === true
          ) {
            reasons.push(
              `GATE_7_SYMBOL_QUOTE_STALE_OR_STOPPED (${ownerRow.code}): 진입 확정 직전 시세가 만료되었거나 거래정지 상태입니다(ageMs=${Number.isFinite(commitAgeMs) ? Math.round(commitAgeMs) : 'NaN'}).`,
            );
          }
        }

        const latestActiveKisStrategy = latestWorkspaceState.strategies.some(
          (s) => s.environment === 'kis-paper' && s.active,
        );
        const latestMorning = this.store.morning(account, commitDay);
        const latestMorningActive =
          this.realtime.morningRun().armed ||
          (latestMorning?.approvedAt !== null &&
            latestMorning?.approvedAt !== undefined &&
            !afterCloseBuffer(commitDayCompact, checkNowMs, this.effectiveNoticeFor(commitDay)));
        const latestForeignSocket =
          this.realtime.socketOwner() !== null && this.realtime.socketOwner() !== 'autopilot';
        if (latestActiveKisStrategy || latestMorningActive || latestForeignSocket) {
          reasons.push(
            'GATE_6_MODE_CONFLICT: 진입 확정 직전 활성 전략·장전 운용 또는 타 실시간 세션 충돌이 감지되었습니다.',
          );
        }
        const latestRestartBurst = this.store.recentProcessRestartCount(600_000, checkNowMs);
        if (latestRestartBurst > 3) {
          reasons.push(
            `GATE_8_RESTART_BURST_EXCEEDED: 진입 확정 직전 최근 10분 재시작 횟수(${latestRestartBurst}회)가 상한(3회)을 초과했습니다.`,
          );
        }
        return reasons;
      };

      const commitNowMs = this.now();
      const preTxGateReasons = evaluateAllMutableCommitGates(commitNowMs);
      if (preTxGateReasons.length > 0) {
        return finalizeBlocked(preTxGateReasons);
      }

      // 8대 게이트 전수 통과! M3 + N1 + R4-A(quote-fill & rollback-fill):
      // - protective_only 커밋 트랜잭션은 절대 오래된 refreshed.connection 메모리 스냅샷으로 autopilot_positions·position_owners 수량을 덮어쓰지 않고,
      //   오직 무장 상태 메타데이터(setAutopilotArmedState)만 원자 전환하여 대기 중 별도 정상 대조 체결을 100% 보존한다.
      // - 롤백 시에도 오직 본 평가가 켠 무장 플래그(armed=false, protectiveOnlyLatch=false)만 되돌리고
      //   타 대조 작업이 커밋한 autopilot_positions·position_owners 행을 절대 과거 스냅샷으로 복원/덮어쓰지 않는다.
      const resumeIso = new Date(commitNowMs).toISOString();
      let managedCodes = postReconcileManagedOwners
        .map((r) => r.code)
        .slice(0, MAX_AUTOPILOT_WS_SUBSCRIPTIONS);
      let committedManagedOwnerCount = postReconcileManagedOwners.length;

      const rollbackEvalCommitIfStillCurrent = () => {
        this.stopSupervisorTimer();
        if (evalArmGen !== null && this.armGeneration === evalArmGen) {
          ++this.wsEstablishSeq;
          try {
            this.realtime.stopAutopilot(evalArmGen);
          } catch {
            // 소켓 롤백 오류 무시
          }
        }
        if (this.controlGeneration === activeEvalControlGen) {
          this.armed = false;
          this.armedAt = null;
          this.activeDay = null;
          this.protectiveOnlyLatch = false;
          this.wsMode = 'idle';
          this.pendingArmedStatePersist = null;
          if (!this.dedicatedRun && this.phase !== 'halted') {
            this.phase = 'disarmed';
          }
          try {
            this.store.setAutopilotArmedState(false, null);
          } catch {
            // 무장 플래그 원복 best-effort
          }
        }
      };

      const committedStartupQuoteSeqByCode = new Map<
        string,
        { seq: number; generation: number | undefined }
      >();

      try {
        let txGateReasons: string[] = [];
        this.store.runInImmediateTx(() => {
          committedStartupQuoteSeqByCode.clear();
          txGateReasons = evaluateAllMutableCommitGates(this.now());
          if (txGateReasons.length > 0) {
            return;
          }
          const latestPolicy = this.store.autopilotConfig().policy;
          const currentManagedOwners = this.store
            .positionOwners(account)
            .filter((r) => r.owner === 'autopilot' && r.qty > 0);
          committedManagedOwnerCount = currentManagedOwners.length;
          managedCodes = currentManagedOwners
            .map((r) => r.code)
            .slice(0, MAX_AUTOPILOT_WS_SUBSCRIPTIONS);

          // R4-4(resume-high) + R4-A(quote-fill) + R7 Blocker 2(same-ms):
          // 최신 DB 원장의 수량(qty, sellableQty, managedQty)과 position_owners 소유권은 단 1주도 건드리지 않고 그대로 보존하면서,
          // 기동 시세 확보 이후(동일 밀리초 포함) 원장 단조 순번(priceObsSeq)이 전진하지 않은 종목에 한해 현재가·고가·추적손절선만 상향 갱신한다.
          for (const pos of this.store.autopilotPositions(account)) {
            if (!pos.managedByAutopilot || pos.qty <= 0 || (pos.managedQty ?? 0) <= 0) {
              continue;
            }
            const quoteEntry = freshQuotesByCode.get(pos.code);
            if (!quoteEntry || quoteEntry.supersededUseLatestPos) continue;
            const { quote: freshQuote, seqBeforeReq, seqAfterRes, capturedGeneration } = quoteEntry;
            const currentPosSeq = pos.priceObsSeq ?? 0;
            const genMismatch =
              capturedGeneration !== undefined && pos.positionGeneration !== capturedGeneration;
            if (genMismatch || seqAfterRes > seqBeforeReq) {
              txGateReasons.push(
                `GATE_7_SYMBOL_QUOTE_RACE_UNRESOLVED (${pos.code}): 커밋 직전 시세·원장 순번 경합이 감지되어 보호 재개를 차단했습니다.`,
              );
              return;
            }
            if (currentPosSeq > seqAfterRes) {
              // 선형화된 시세 응답 완료(seqBeforeReq === seqAfterRes) 이후 커밋 직전에 후행 대조/틱이 반영된 경우(경우 1): latestPos 유지
              continue;
            }
            const savedStartupPos = this.store.updateExistingAutopilotPositionMarketState({
              account,
              code: pos.code,
              checkGeneration: capturedGeneration !== undefined,
              expectedGeneration: capturedGeneration,
              expectedMaxPriceObsSeq: seqAfterRes,
              requireManaged: true,
              computeNext: (latestDbPos) => {
                if (this.isSameDayQuoteMonotonicallyStale(latestDbPos, freshQuote, currentDay)) {
                  return null;
                }
                const computed = this.computePositionState({
                  code: latestDbPos.code,
                  name: latestDbPos.name,
                  kind: latestDbPos.kind,
                  qty: latestDbPos.qty,
                  sellableQty: latestDbPos.sellableQty,
                  averagePrice: latestDbPos.averagePrice,
                  currentPrice: freshQuote.price,
                  prior: latestDbPos,
                  atrValue: latestDbPos.atrValue,
                  policy: latestPolicy,
                  day: currentDay,
                  nowIso: resumeIso,
                  priceObservedAt: freshQuote.receivedAt,
                  observedVolume: freshQuote.volume,
                  managedByAutopilot: latestDbPos.managedByAutopilot,
                  managedQty: latestDbPos.managedQty,
                });
                const monotonicEffectiveStop = Math.max(
                  latestDbPos.effectiveStopPrice,
                  computed.effectiveStopPrice,
                );
                const monotonicStopLoss = Math.max(
                  latestDbPos.stopLossPrice,
                  computed.stopLossPrice,
                );
                const monotonicDistancePct =
                  monotonicEffectiveStop > 0
                    ? ((freshQuote.price - monotonicEffectiveStop) / monotonicEffectiveStop) * 100
                    : computed.distanceToStopPct;
                return {
                  ...computed,
                  stopLossPrice: monotonicStopLoss,
                  effectiveStopPrice: monotonicEffectiveStop,
                  distanceToStopPct: monotonicDistancePct,
                };
              },
            });
            if (savedStartupPos?.priceObsSeq !== undefined) {
              committedStartupQuoteSeqByCode.set(pos.code, {
                seq: savedStartupPos.priceObsSeq,
                generation: savedStartupPos.positionGeneration,
              });
            }
          }

          // DB 무장 메타데이터 원자 전환
          this.store.setAutopilotArmedState(true, resumeIso, {
            armedDay: currentDay,
            sessionId: this.sessionId,
          });
        });

        if (txGateReasons.length > 0) {
          return finalizeBlocked(txGateReasons);
        }

        const afterDbPersistCancel = getCancellationReason();
        if (afterDbPersistCancel) {
          if (this.controlGeneration === activeEvalControlGen) {
            try {
              this.store.setAutopilotArmedState(false, null);
            } catch {
              // ignore rollback error
            }
          }
          return finalizeCancelled(afterDbPersistCancel);
        }

        activeEvalControlGen = ++this.controlGeneration;
        evalArmGen = ++this.armGeneration;
        ++this.wsEstablishSeq;
        this.realtime.reserveAutopilot(evalArmGen);
        this.protectiveOnlyLatch = true;
        this.armed = true;
        this.armedAt = resumeIso;
        this.activeDay = currentDay;
        this.haltReason = null;
        this.phase = 'protective_only';
        this.wsReconnectAttempts = 0;
        this.nextWsReconnectAtMs = -Infinity;
        this.wsConnectStartedAtMs = -Infinity;
        this.wsDisconnectStartedAtMs = -Infinity;
        this.wsInitialReconnectDelayMs = AUTOPILOT_WS_INITIAL_RECONNECT_MS;
        this.wsYieldedInCurrentDisconnect = false;
        this.lastRecordedWsYieldOutcome = null;
        this.liveWsEstablishedAtMs = -Infinity;
        this.supervisorFailureCount = 0;
        this.nextSupervisorRetryAtMs = -Infinity;
        this.pendingArmedStatePersist = null;

        await this.tryEstablishWsOrFallback(currentDay, managedCodes, evalArmGen);

        const afterWsCancel = getCancellationReason();
        if (afterWsCancel) {
          return finalizeCancelled(afterWsCancel, evalArmGen);
        }

        // N1 + R4-B1: WS 승인키 await 구간 동안 손실 래치·긴급정지·원장 모순·외부 주문·폐장·Lease 소유권 유실 등이 발생했는지 마지막으로 한 번 더 재검증
        const postWsGateReasons = evaluateAllMutableCommitGates(this.now());
        if (postWsGateReasons.length > 0) {
          rollbackEvalCommitIfStillCurrent();
          return finalizeBlocked(postWsGateReasons);
        }

        const latestManagedAfterWs = this.store
          .positionOwners(account)
          .filter((r) => r.owner === 'autopilot' && r.qty > 0);
        committedManagedOwnerCount = latestManagedAfterWs.length;
        managedCodes = latestManagedAfterWs
          .map((r) => r.code)
          .slice(0, MAX_AUTOPILOT_WS_SUBSCRIPTIONS);

        // Sticky Mode Latch 최종 재확인
        this.protectiveOnlyLatch = true;
        this.phase = 'protective_only';
        this.startSupervisorTimer();
        enteredProtectiveOnly = true;
      } catch (commitErr) {
        rollbackEvalCommitIfStillCurrent();
        const cancelOnErr = getCancellationReason();
        if (cancelOnErr) {
          return finalizeCancelled(cancelOnErr, evalArmGen);
        }
        const msg = commitErr instanceof Error ? commitErr.message : '무장 상태 영속화 또는 세션 초기화 실패';
        blockReasons.push(`GATE_COMMIT_PERSIST_FAILED: ${msg}`);
        return finalizeBlocked(blockReasons);
      }

      // R7 Blocker 2 (same-ms):
      // 진입 완료 직후 초기 손절 평가 시, 기동 커밋 당시 기록한 단조 순번(committedStartupQuoteSeqByCode)과
      // 현재 DB의 priceObsSeq · positionGeneration을 비교한다.
      // WS 승인키 대기 중(동일 밀리초 동률 포함!) 별도 대조나 실시간 틱이 1건이라도 반영되어 priceObsSeq가 전진했다면
      // 오래된 startupQuote(freshQuote)는 절대 사용하지 않고 최신 DB 관측(pos.currentPrice <= pos.effectiveStopPrice) 기준으로만 판정한다.
      for (const pos of this.store.autopilotPositions(account)) {
        if (!pos.managedByAutopilot || pos.qty <= 0 || (pos.managedQty ?? 0) <= 0) continue;
        const quoteEntry = freshQuotesByCode.get(pos.code);
        const committedMeta = committedStartupQuoteSeqByCode.get(pos.code);
        const startupQuoteStillCurrent =
          quoteEntry !== undefined &&
          committedMeta !== undefined &&
          pos.priceObsSeq === committedMeta.seq &&
          pos.positionGeneration === committedMeta.generation &&
          pos.currentPrice === quoteEntry.quote.price;
        if (startupQuoteStillCurrent) {
          if (quoteEntry.quote.price <= pos.effectiveStopPrice) {
            this.tryEnqueueExitOrder(pos, 'protective_exit', quoteEntry.quote);
          }
        } else if (pos.currentPrice !== null && pos.currentPrice <= pos.effectiveStopPrice) {
          this.tryEnqueueExitOrder(pos, 'protective_exit');
        }
      }

      const evaluation = protectiveResumeEvaluationSchema.parse({
        evaluatedAt: resumeIso,
        outcome: 'entered_protective_only',
        resumed: true,
        blockReasons: [],
        recentRestartCount10m,
        priorArmed: restartCtx.priorArmed,
        priorArmedDay: restartCtx.priorArmedDay,
        currentDay,
      });
      this.lastProtectiveResumeEvaluation = evaluation;

      const summaryDetail = `8대 안전 게이트 전수 통과 · 관리 보유 ${committedManagedOwnerCount}종목(${managedCodes.join(', ')}) 손절·보호매도 전용 감시를 시작했습니다(신규 매수 전면 차단).`;
      this.recordEvent(
        'warning',
        'protective_resume',
        '조건부 보호 전용(protective_only) 자동 재개 진입',
        summaryDetail,
      );
      this.store.update((state) =>
        record(
          state,
          '조건부 보호 전용(protective_only) 재개 진입',
          summaryDetail,
          'warning',
          { environment: 'kis-paper', target: 'paper' },
        ),
      );
      this.notifier?.notifyP0({
        eventType: 'protective_resume_status',
        entityKey: `${account}:entered`,
        title: '조건부 보호 전용(protective_only) 재개 진입',
        detail: summaryDetail,
        severity: 'warning',
      });
      return evaluation;
    } finally {
      if (evalLeaseHandleId !== null && !enteredProtectiveOnly && !this.dedicatedRun) {
        if (this.activeLeaseHandleId === evalLeaseHandleId) {
          this.activeLeaseHandleId = null;
        }
        try {
          this.accountLease.releaseHandle(account, evalLeaseHandleId);
        } catch {
          // 실패 정리 중 Lease 핸들 해제 오류 무시
        }
      }
    }
  }

  /**
   * 테스트 및 종료 시 직렬 우선순위 큐와 장후 동기화·장전 보정 재구축 진행 중 작업 완료를 대기한다.
   */
  async flushQueue(): Promise<void> {
    await this.queue.drain();
    await this.sync.waitForIdle();
    while (this.activePreOpenRebuildPromises.size > 0) {
      await Promise.all([...this.activePreOpenRebuildPromises].map((p) => p.catch(() => {})));
    }
    await this.queue.drain();
  }
}

/**
 * 프로덕션 서버 엔트리(`server/index.ts`) 기동 완료 후 단 1회 호출되는 조건부 `protective_only` 재개 판단 함수.
 * `Store` 생성자나 `PaperAutopilot` 생성자에서는 절대 자동 호출되지 않는다.
 */
export async function evaluateStartupProtectiveResume(
  autopilot: PaperAutopilot,
): Promise<ProtectiveResumeEvaluation> {
  return autopilot.evaluateStartupProtectiveResumeInternal();
}

/**
 * 장후 마감(`dailyClose.estimatedCostWon`)용 당일 계좌 전체 추정 거래비용(`수수료 + 거래세`, 원)을 Fail-Closed로 집계한다(`#480`).
 * - 계좌 단위 정산 증분(`closingSettlementCash - closingNextDayCash`)과 범위를 일치시키기 위해 `claimedIds`가 아닌
 *   당일 계좌 전체 브로커 주문(`todayBrokerOrders`)과 주문별 최신 누적 체결 원장(`latestExecutions`, `rn = 1`)을 대조한다.
 * - 당일 체결 0건이면 `0`을 반환하고, 수량 손상(`quantityInconsistent`)이나 `cum_filled_qty === row.filled` 확정 원장이 없는
 *   불완전·모순 행이 1건이라도 있으면 `null`을 반환한다.
 */
export function computeDailyCloseEstimatedCostWon(
  todayBrokerOrders: readonly BrokerOrder[],
  latestExecutions: readonly BrokerExecutionRecord[],
): number | null {
  const latestExecByKey = new Map<string, BrokerExecutionRecord>();
  for (const exec of latestExecutions) {
    const execKey = normalizeBrokerExecutionLookupKey(exec.organization, exec.brokerId);
    if (latestExecByKey.has(execKey)) {
      return null;
    }
    latestExecByKey.set(execKey, exec);
  }

  const matchedExecKeys = new Set<string>();
  let totalCostWon = 0;

  for (const row of todayBrokerOrders) {
    if (row.quantityInconsistent === true) {
      return null;
    }
    if (!Number.isSafeInteger(row.filled) || row.filled < 0) {
      return null;
    }
    const execKey = normalizeBrokerExecutionLookupKey(row.organization, row.brokerId);
    const exec = latestExecByKey.get(execKey);
    if (row.filled === 0) {
      if (exec !== undefined) {
        return null;
      }
      continue;
    }
    if (
      exec === undefined ||
      exec.cumFilledQty !== row.filled ||
      exec.costSource !== 'estimated' ||
      row.fillAmountProvidedZero === true ||
      (row.fillAmount !== undefined && row.fillAmount !== exec.cumFilledAmtWon) ||
      !Number.isSafeInteger(exec.cumEstimatedFeeWon) ||
      exec.cumEstimatedFeeWon < 0 ||
      !Number.isSafeInteger(exec.cumEstimatedTaxWon) ||
      exec.cumEstimatedTaxWon < 0
    ) {
      return null;
    }
    if (!matchedExecKeys.has(execKey)) {
      matchedExecKeys.add(execKey);
      totalCostWon += exec.cumEstimatedFeeWon + exec.cumEstimatedTaxWon;
    }
  }

  if (matchedExecKeys.size !== latestExecByKey.size) {
    return null;
  }
  return matchedExecKeys.size === 0 ? 0 : totalCostWon;
}

/** `computeDailyCloseHoldBenchmark` 입력용 장전 인메모리 보유 스냅샷 구조. */
export interface PreOpenHoldingsBenchmarkSnapshot {
  readonly preOpenVerified: boolean;
  readonly heldByCode: ReadonlyMap<string, number>;
  readonly armBuyFilledByCode: ReadonlyMap<string, number>;
  readonly armSellFilledByCode: ReadonlyMap<string, number>;
  readonly openingSettlementCash: number | null;
  readonly openingTotalEquity: number | null;
}

/** `computeDailyCloseHoldBenchmark` 입력 파라미터(`#572`). */
export interface ComputeDailyCloseHoldBenchmarkParams {
  readonly day: string;
  readonly nowMs: number;
  readonly readNowMs?: () => number;
  readonly notice?: ExchangeNotice;
  readonly baselineUnverified: boolean;
  readonly preOpenVerified: boolean;
  readonly baselineEquity: number | null;
  readonly closingEquity: number | null;
  readonly balance: ConnectionState['balance'] | undefined;
  readonly balanceConfirmed: boolean;
  readonly rangeQueryFailed: boolean;
  readonly todayAccountBrokerOrders: readonly BrokerOrder[];
  readonly hasUnresolvedLocalOrders: boolean;
  readonly hasLedgerContradiction?: boolean;
  readonly preOpenSnapshot: PreOpenHoldingsBenchmarkSnapshot | null;
  readonly signalBook: PaperAutopilotSignalBook | null;
  readonly priorCompleteDailyClose: PaperAutopilotDailyClose | null;
  readonly priorConfirmedCloseByCode: ReadonlyMap<string, number>;
  readonly sameDayConfirmedCloseByCode: ReadonlyMap<string, number | 'conflict'>;
  readonly fetchSameDayRawBarClose: (code: string) => Promise<number | null>;
}

/** `computeDailyCloseHoldBenchmark` 결과 구조(`#572`). */
export interface DailyCloseHoldBenchmarkResult {
  readonly holdEquity: number | null;
  readonly tradingContribution: number | null;
}

/**
 * 저장소에 이미 적재된 직전 영업일(`prevTradingDayCompact`)의 비-임시(`after_market_provisional` 제외)
 * 확정 원시 일봉 종가를 종목별로 수집한다(`#572` 2순위 `openingSettlementCash` 역산용).
 */
function resolveConfirmedPriorDayBarCloses(
  store: Store,
  dayCompact: string,
  prevTradingDayCompact: string | null,
  notice?: ExchangeNotice,
): Map<string, number> {
  const result = new Map<string, number>();
  if (!prevTradingDayCompact) return result;
  const seriesMap = loadConfirmedPriorBarsWithMeta(store, dayCompact, notice);
  for (const [code, entry] of seriesMap) {
    if (entry.captureWindow === 'after_market_provisional') continue;
    const lastBar = entry.bars.at(-1);
    if (
      lastBar &&
      lastBar.date === prevTradingDayCompact &&
      Number.isFinite(lastBar.close) &&
      lastBar.close > 0
    ) {
      result.set(code, lastBar.close);
    }
  }
  return result;
}

/**
 * 저장소(`daily_runs` 및 `morning_daily_bars`)에서 당일(`dayCompact`) 확정 원시 일봉 종가를 조회한다(`#572` 1단계).
 * - `after_market_provisional` 수집창 일봉은 확정 종가 오염 방지를 위해 배제한다.
 * - 서로 다른 확정 원천 간 당일 종가가 불일치하거나 OHLCV 충돌이 감지되면 `'conflict'`로 표기해 Fail-Closed 처리한다.
 */
function resolveConfirmedSameDayBarCloses(
  store: Store,
  targetCodes: ReadonlySet<string>,
  dayCompact: string,
  notice?: ExchangeNotice,
): Map<string, number | 'conflict'> {
  const out = new Map<string, number | 'conflict'>();
  if (targetCodes.size === 0 || !/^\d{8}$/.test(dayCompact)) return out;

  const qualifiedRuns = store
    .dailyRuns()
    .filter((r) => targetCodes.has(r.code) && isQualifiedRawDailyRun(r));
  const runsByCode = new Map<string, typeof qualifiedRuns>();
  for (const run of qualifiedRuns) {
    const list = runsByCode.get(run.code);
    if (list) list.push(run);
    else runsByCode.set(run.code, [run]);
  }

  const bestByCode = new Map<string, { close: number; priority: number } | 'conflict'>();
  const consider = (code: string, close: number, priority: number) => {
    if (!Number.isFinite(close) || close <= 0 || priority <= 0) return;
    const current = bestByCode.get(code);
    if (current === 'conflict') return;
    if (!current) {
      bestByCode.set(code, { close, priority });
      return;
    }
    if (current.close !== close) {
      bestByCode.set(code, 'conflict');
      return;
    }
    if (priority > current.priority) {
      bestByCode.set(code, { close, priority });
    }
  };

  for (const run of qualifiedRuns) {
    const sanitized = sanitizeConfirmedBars(store.dailyBars(run.id), {
      throughDayCompact: dayCompact,
    });
    if (!sanitized.ok) {
      if (sanitized.conflictDate === dayCompact) {
        bestByCode.set(run.code, 'conflict');
      }
      continue;
    }
    const bar = sanitized.bars.find((b) => b.date === dayCompact);
    if (!bar) continue;
    const win = resolveBarCaptureWindowFromRun(run, dayCompact, notice);
    if (win === 'after_market_provisional') continue;
    consider(run.code, bar.close, captureWindowPriority(win));
  }

  if (typeof store.morningRecentBarsWithMeta === 'function') {
    const nextCalDay = addDays(dayCompact, 1);
    const farFutureCutoff = '9999-12-31T23:59:59.999Z';
    const morningMap = store.morningRecentBarsWithMeta(dayCompact, nextCalDay, farFutureCutoff);
    for (const [code, entry] of morningMap) {
      if (!targetCodes.has(code)) continue;
      const sanitized = sanitizeConfirmedBars(entry.bars, { throughDayCompact: dayCompact });
      if (!sanitized.ok) {
        if (sanitized.conflictDate === dayCompact) {
          bestByCode.set(code, 'conflict');
        }
        continue;
      }
      const bar = sanitized.bars.find((b) => b.date === dayCompact);
      if (!bar) continue;
      const win = resolveMorningBarsCaptureWindow({
        bars: sanitized.bars,
        meta: entry.meta,
        matchingDailyRuns: runsByCode.get(code),
        notice,
      });
      if (win === 'after_market_provisional') continue;
      consider(code, bar.close, captureWindowPriority(win));
    }
  }

  for (const [code, state] of bestByCode) {
    out.set(code, state === 'conflict' ? 'conflict' : state.close);
  }
  return out;
}

/**
 * 장후 마감(`dailyClose`)용 계좌 전체 기준 보유 유지 벤치마크(`holdEquity`)와 거래 순기여(`tradingContribution`)를
 * Fail-Closed 원칙에 따라 읽기 전용으로 산출한다(`#572`).
 * - `closingEquity`(`tot_evlu_amt`)의 D+2 가수도정산금(`prvs_rcdl_excc_amt`)에는 KIS 실정산 수수료·거래세가 이미 차감되어 있으므로,
 *   `tradingContribution = closingEquity - holdEquity`에서 `estimatedCostWon`을 절대 이중 차감하지 않는다.
 * - 장전 인메모리 확정 스냅샷(`preOpenSnapshot.openingSettlementCash`)이 없는 재기동·폴백 경로에서는 `preOpenVerified` 영속 플래그와 무관하게
 *   직전 `complete` 마감의 유한 `closingSettlementCash` 존재 및 `<= 1원` 정합성을 필수로 강제한다.
 * - 불변식: `(tradingContribution !== null) === (closingEquity !== null && holdEquity !== null)`.
 */
export async function computeDailyCloseHoldBenchmark(
  params: ComputeDailyCloseHoldBenchmarkParams,
): Promise<DailyCloseHoldBenchmarkResult> {
  const NULL_RESULT: DailyCloseHoldBenchmarkResult = {
    holdEquity: null,
    tradingContribution: null,
  };
  const {
    day,
    nowMs,
    notice,
    baselineUnverified,
    baselineEquity,
    closingEquity,
    balance,
    balanceConfirmed,
    rangeQueryFailed,
    todayAccountBrokerOrders,
    hasUnresolvedLocalOrders,
    preOpenSnapshot,
    signalBook,
    priorCompleteDailyClose,
    priorConfirmedCloseByCode,
    sameDayConfirmedCloseByCode,
    fetchSameDayRawBarClose,
  } = params;
  const readNow = params.readNowMs ?? (() => nowMs);
  const dayCompact = day.replaceAll('-', '');

  // 1) 공통 Fail-Closed 선행 게이트
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !/^\d{8}$/.test(dayCompact) ||
    baselineUnverified ||
    baselineEquity === null ||
    !Number.isFinite(baselineEquity) ||
    baselineEquity <= 0 ||
    closingEquity === null ||
    !Number.isFinite(closingEquity) ||
    !balance ||
    !balanceConfirmed ||
    rangeQueryFailed ||
    hasUnresolvedLocalOrders ||
    params.hasLedgerContradiction === true
  ) {
    return NULL_RESULT;
  }

  const closingQtyByCode = new Map<string, number>();
  const closingPriceByCode = new Map<string, number | null>();
  for (const pos of balance.positions) {
    if (pos.qty === 0) continue;
    if (!/^\d{6}$/.test(pos.code) || !Number.isSafeInteger(pos.qty) || pos.qty < 0) {
      return NULL_RESULT;
    }
    if (closingQtyByCode.has(pos.code)) {
      return NULL_RESULT;
    }
    closingQtyByCode.set(pos.code, pos.qty);
    closingPriceByCode.set(
      pos.code,
      pos.price !== null && pos.price !== undefined && Number.isFinite(pos.price) && pos.price > 0
        ? pos.price
        : null,
    );
  }

  const filledBuyByCode = new Map<string, number>();
  const filledSellByCode = new Map<string, number>();
  const seenOrderByKey = new Map<
    string,
    { code: string; side: BrokerOrder['side']; filled: number }
  >();
  for (const row of todayAccountBrokerOrders) {
    if (
      row.quantityInconsistent === true ||
      row.date !== dayCompact ||
      typeof row.brokerId !== 'string' ||
      row.brokerId.trim().length === 0 ||
      !/^\d{6}$/.test(row.code) ||
      (row.side !== 'buy' && row.side !== 'sell') ||
      !Number.isSafeInteger(row.filled) ||
      row.filled < 0 ||
      !Number.isSafeInteger(row.qty) ||
      row.qty < 0 ||
      row.filled > row.qty
    ) {
      return NULL_RESULT;
    }
    const orderKey = normalizeBrokerExecutionLookupKey(row.organization, row.brokerId);
    const prevSeen = seenOrderByKey.get(orderKey);
    if (prevSeen) {
      if (
        prevSeen.code !== row.code ||
        prevSeen.side !== row.side ||
        prevSeen.filled !== row.filled
      ) {
        return NULL_RESULT;
      }
      continue;
    }
    seenOrderByKey.set(orderKey, { code: row.code, side: row.side, filled: row.filled });
    if (row.filled === 0) continue;
    if (row.side === 'buy') {
      const nextBuy = (filledBuyByCode.get(row.code) ?? 0) + row.filled;
      if (!Number.isSafeInteger(nextBuy)) return NULL_RESULT;
      filledBuyByCode.set(row.code, nextBuy);
    } else {
      const nextSell = (filledSellByCode.get(row.code) ?? 0) + row.filled;
      if (!Number.isSafeInteger(nextSell)) return NULL_RESULT;
      filledSellByCode.set(row.code, nextSell);
    }
  }

  // 2) 수량 보존식: q_open = q_close - filledBuy + filledSell 및 스냅샷 교차검증
  const hasPreOpenSnap = preOpenSnapshot !== null && preOpenSnapshot.preOpenVerified === true;
  let hasPreOpenPriorFill = false;
  if (hasPreOpenSnap) {
    for (const v of preOpenSnapshot.armBuyFilledByCode.values()) {
      if (v !== 0) hasPreOpenPriorFill = true;
    }
    for (const v of preOpenSnapshot.armSellFilledByCode.values()) {
      if (v !== 0) hasPreOpenPriorFill = true;
    }
    // 장전 선행 체결이 있었거나 장전 실관측 총자산과 보수 상향 baselineEquity가 괴리된 경우 Tier 2 우회 없이 즉시 Fail-Closed 차단
    if (
      hasPreOpenPriorFill ||
      preOpenSnapshot.openingTotalEquity === null ||
      preOpenSnapshot.openingTotalEquity !== baselineEquity
    ) {
      return NULL_RESULT;
    }
  }

  const nonMidSessionBookHeldByCode =
    !hasPreOpenSnap && signalBook !== null && signalBook.day === day && signalBook.midSession === false
      ? new Map(
          signalBook.candidates.map((c) => [c.code, Math.max(0, Math.trunc(c.heldQty))]),
        )
      : null;

  const allCodes = new Set<string>([
    ...closingQtyByCode.keys(),
    ...filledBuyByCode.keys(),
    ...filledSellByCode.keys(),
  ]);
  if (hasPreOpenSnap) {
    for (const c of preOpenSnapshot.heldByCode.keys()) allCodes.add(c);
    for (const c of preOpenSnapshot.armBuyFilledByCode.keys()) allCodes.add(c);
    for (const c of preOpenSnapshot.armSellFilledByCode.keys()) allCodes.add(c);
  }
  if (nonMidSessionBookHeldByCode) {
    for (const [c, q] of nonMidSessionBookHeldByCode) {
      if (q > 0) allCodes.add(c);
    }
  }
  if (priorCompleteDailyClose && priorCompleteDailyClose.completeness === 'complete') {
    for (const cp of priorCompleteDailyClose.carriedPositions) {
      allCodes.add(cp.code);
    }
  }

  const openingHoldings: Array<{ code: string; qty: number }> = [];
  const qOpenByCode = new Map<string, number>();
  for (const code of [...allCodes].sort((a, b) => a.localeCompare(b))) {
    if (!/^\d{6}$/.test(code)) return NULL_RESULT;
    const qClose = closingQtyByCode.get(code) ?? 0;
    const buyQty = filledBuyByCode.get(code) ?? 0;
    const sellQty = filledSellByCode.get(code) ?? 0;
    const qOpen = qClose - buyQty + sellQty;
    if (!Number.isSafeInteger(qOpen) || qOpen < 0) {
      return NULL_RESULT;
    }
    if (hasPreOpenSnap) {
      const snapHeld = preOpenSnapshot.heldByCode.get(code) ?? 0;
      const snapBuy = preOpenSnapshot.armBuyFilledByCode.get(code) ?? 0;
      const snapSell = preOpenSnapshot.armSellFilledByCode.get(code) ?? 0;
      if (qOpen !== snapHeld - snapBuy + snapSell) {
        return NULL_RESULT;
      }
    } else if (nonMidSessionBookHeldByCode !== null) {
      const bookHeld = nonMidSessionBookHeldByCode.get(code) ?? 0;
      if (qOpen !== bookHeld) {
        return NULL_RESULT;
      }
    }
    qOpenByCode.set(code, qOpen);
    if (qOpen > 0) {
      openingHoldings.push({ code, qty: qOpen });
    }
  }

  // 장전 직접 스냅샷이 없는 경우 직전 완전 마감의 자율 관리 이월 수량 하한을 교차 확인(야간 감자·이관 모순 차단)
  if (!hasPreOpenSnap && priorCompleteDailyClose?.completeness === 'complete') {
    for (const cp of priorCompleteDailyClose.carriedPositions) {
      if ((qOpenByCode.get(cp.code) ?? 0) < cp.qty) {
        return NULL_RESULT;
      }
    }
  }

  const hasValidPriorCompleteClose =
    priorCompleteDailyClose !== null && priorCompleteDailyClose.completeness === 'complete';

  // 3) 기보유 0종목(전액 현금 출발): 시세 조회 없이 정산금 일관성 검증 후 확정
  if (openingHoldings.length === 0) {
    let holdEquity: number;
    if (hasPreOpenSnap && preOpenSnapshot.openingSettlementCash !== null) {
      if (
        !Number.isFinite(preOpenSnapshot.openingSettlementCash) ||
        Math.abs(baselineEquity - preOpenSnapshot.openingSettlementCash) > 1
      ) {
        return NULL_RESULT;
      }
      holdEquity = preOpenSnapshot.openingSettlementCash;
    } else {
      if (!hasValidPriorCompleteClose) {
        return NULL_RESULT;
      }
      const priorSettlement = priorCompleteDailyClose.closingSettlementCash;
      if (
        priorSettlement === null ||
        priorSettlement === undefined ||
        !Number.isFinite(priorSettlement) ||
        Math.abs(baselineEquity - priorSettlement) > 1
      ) {
        return NULL_RESULT;
      }
      holdEquity = baselineEquity;
    }
    const tradingContribution = closingEquity - holdEquity;
    if (!Number.isFinite(holdEquity) || !Number.isFinite(tradingContribution)) {
      return NULL_RESULT;
    }
    return { holdEquity, tradingContribution };
  }

  // 4) 기보유 1종목 이상: openingSettlementCash 2계층 확정
  let openingSettlementCash: number | null = null;
  if (hasPreOpenSnap && preOpenSnapshot.openingSettlementCash !== null) {
    if (!Number.isFinite(preOpenSnapshot.openingSettlementCash)) {
      return NULL_RESULT;
    }
    openingSettlementCash = preOpenSnapshot.openingSettlementCash;
  } else {
    if (!hasValidPriorCompleteClose) {
      return NULL_RESULT;
    }
    const priorSettlement = priorCompleteDailyClose.closingSettlementCash;
    if (
      priorSettlement === null ||
      priorSettlement === undefined ||
      !Number.isFinite(priorSettlement)
    ) {
      return NULL_RESULT;
    }
    let openingPositionsValueAtPriorClose = 0;
    for (const item of openingHoldings) {
      const priorClosePrice = priorConfirmedCloseByCode.get(item.code);
      if (
        priorClosePrice === undefined ||
        !Number.isFinite(priorClosePrice) ||
        priorClosePrice <= 0
      ) {
        return NULL_RESULT;
      }
      openingPositionsValueAtPriorClose += item.qty * priorClosePrice;
    }
    const impliedOpeningSettlementCash = baselineEquity - openingPositionsValueAtPriorClose;
    if (
      !Number.isFinite(impliedOpeningSettlementCash) ||
      Math.abs(impliedOpeningSettlementCash - priorSettlement) > 1
    ) {
      return NULL_RESULT;
    }
    openingSettlementCash = impliedOpeningSettlementCash;
  }

  if (openingSettlementCash === null || !Number.isFinite(openingSettlementCash)) {
    return NULL_RESULT;
  }

  // 5) 당일 종가 3단계 결정론 해결
  const resolveLiveCloseWindow = (tsMs: number) => {
    if (!Number.isFinite(tsMs)) return 'after_market_provisional' as const;
    const captureDateCompact = seoulDay(tsMs).replaceAll('-', '');
    return classifyDailyCaptureWindow({
      targetDate: dayCompact,
      captureDate: captureDateCompact,
      completedAtMs: tsMs,
      notice,
    });
  };

  let openingHoldingsValueAtTodayClose = 0;
  for (const item of openingHoldings) {
    let resolvedClose: number | null = null;

    // 1단계: 저장소 당일 확정 원시 일봉(after_market_provisional 제외) 우선 사용
    const storedSameDay = sameDayConfirmedCloseByCode.get(item.code);
    if (storedSameDay === 'conflict') {
      return NULL_RESULT;
    }
    if (storedSameDay !== undefined && Number.isFinite(storedSameDay) && storedSameDay > 0) {
      resolvedClose = storedSameDay;
    } else {
      const liveWin = resolveLiveCloseWindow(readNow());
      if (liveWin === 'regular_post_close' || liveWin === 'next_day_confirmed') {
        // 2단계: 당일 정규장 확정창([close+10m, close+25m)) 잔류 보유분만 잔고 종가를 사용하고,
        // 전량 매도분 및 익일 확정창(next_day_confirmed)은 실시간 prpr 오염 방지를 위해 해당일 원시 일봉만 단건 조회한다.
        const qClose = closingQtyByCode.get(item.code) ?? 0;
        if (liveWin === 'regular_post_close' && qClose > 0) {
          const posClose = closingPriceByCode.get(item.code) ?? null;
          if (posClose !== null && Number.isFinite(posClose) && posClose > 0) {
            resolvedClose = posClose;
          }
        } else {
          let fetchedClose: number | null = null;
          try {
            fetchedClose = await fetchSameDayRawBarClose(item.code);
          } catch {
            fetchedClose = null;
          }
          const postWin = resolveLiveCloseWindow(readNow());
          if (
            fetchedClose !== null &&
            Number.isFinite(fetchedClose) &&
            fetchedClose > 0 &&
            (postWin === 'regular_post_close' || postWin === 'next_day_confirmed')
          ) {
            resolvedClose = fetchedClose;
          }
        }
      }
    }

    // 3단계: 1종목이라도 확정 종가 결측 시 Fail-Closed null
    if (resolvedClose === null || !Number.isFinite(resolvedClose) || resolvedClose <= 0) {
      return NULL_RESULT;
    }
    openingHoldingsValueAtTodayClose += item.qty * resolvedClose;
    if (!Number.isFinite(openingHoldingsValueAtTodayClose)) {
      return NULL_RESULT;
    }
  }

  // 6) 이중 차감 금지 공식: holdEquity = openingSettlementCash + Σ(q_open × P_close), tradingContribution = closingEquity - holdEquity
  const holdEquity = openingSettlementCash + openingHoldingsValueAtTodayClose;
  if (!Number.isFinite(holdEquity)) {
    return NULL_RESULT;
  }
  const tradingContribution = closingEquity - holdEquity;
  if (!Number.isFinite(tradingContribution)) {
    return NULL_RESULT;
  }
  return { holdEquity, tradingContribution };
}
