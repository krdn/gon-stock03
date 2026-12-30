import { eligibleDailyRun } from './strategy-contract.ts';
import {
  isoDay,
  isCalendarSnapshotFresh,
  isKrxTradingDay,
  resolveConfirmedKrxHours,
  verifyCalendar,
} from '../shared/krx-calendar.ts';
import { addDays, type DailyPrice } from '../shared/market-data.ts';
import { atr } from '../shared/indicators.ts';
import { assertRealtimeRule, evaluateClose, isBasicRealtimeSma, normalizeRule, warmup, type ExitOverlay, type Holding } from '../shared/strategy-rules.ts';
import type { MorningReport } from '../shared/morning.ts';
import { sessionBounds, type ExchangeNotice } from '../shared/trading-policy.ts';
import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import { redactSensitive, sliceCodePointSafe } from './redact.ts';
import { isSqliteBusyError, Store } from './store.ts';
import { PaperBroker } from './paper.ts';
import { KisNotSent, resolveEffectiveExchangeNotice } from './kis.ts';
import { record, signal } from './engine.ts';
import type { PaperOrder, Strategy, StrategyEvaluation } from '../shared/model.ts';
import type { RealtimeStatus } from '../shared/realtime.ts';
import { configuredPaperOrderInput, limitOrderInput, type PaperOrderInput, type OrderInput } from '../shared/contracts.ts';
import {
  MicrostructureAggregator,
  parseH0stcnt0MicrostructureTick,
  sharedMicrostructureAggregator,
  type H0stcnt0TradeSide,
  type MicrostructureDailySummary,
  type OrderbookImbalanceSample,
  type ParsedH0stcnt0MicrostructureTick,
} from './microstructure-aggregator.ts';

export {
  parseH0stcnt0MicrostructureTick,
  type H0stcnt0TradeSide,
  type MicrostructureDailySummary,
  type OrderbookImbalanceSample,
  type ParsedH0stcnt0MicrostructureTick,
};

const DEFAULT_WS_URL = 'ws://ops.koreainvestment.com:31000/tryitout';
const PRICE = 'H0STCNT0', NOTICE = 'H0STCNI9';
const sessionSchema = z.object({ date: z.iso.date(), open: z.string().regex(/^\d{2}:\d{2}$/), close: z.string().regex(/^\d{2}:\d{2}$/), verified: z.literal(true) }).strict();
export type RealtimeConfig = { approvalKey: string; htsId: string; session: z.infer<typeof sessionSchema> };
export type RealtimeSocketOwner = 'manual' | 'morning' | 'autopilot' | null;
export interface AutopilotRealtimeTick {
  code: string;
  price: number;
  volume: number;
  time: number;
  receivedAtMs?: number;
  seq?: number;
  event: string;
  stopped: boolean;
  generation: number;
  revision: number;
  reconciledRevision: number;
}
export type RealtimeRefreshResult = Awaited<ReturnType<PaperBroker['refresh']>>;

export interface AutopilotRealtimeHooks {
  isArmed?: () => boolean;
  onTick?: (tick: AutopilotRealtimeTick) => void;
  onReady?: () => void;
  onNotice?: (reconcilePromise?: Promise<RealtimeRefreshResult | undefined>) => void;
  onDisconnected?: (reason: string) => void;
  onReconcileFailed?: () => void;
}
type Socket = Pick<WebSocket, 'on' | 'send' | 'pong' | 'terminate'> & {
  ping?: () => void;
  readyState?: number;
};
const CLIENT_WS_PING_INTERVAL_MS = 20_000;
const CLIENT_WS_PONG_TIMEOUT_MS = 12_000;
const MAX_AUTO_RECONCILE_ATTEMPTS = 3;
const MAX_WS_CLOSE_REASON_UNITS = 200;
const WS_DISCONNECTED_BASE_MESSAGE = '실시간 연결끊김 · REST 대조 필요';

/**
 * WebSocket 종료 코드가 RFC 6455 유효 범위(`1000..4999`) 내 정수인지 화이트리스트 검증한다(`#527`).
 * - 비정수·`NaN`·`±Infinity`·범위 외(`<= 999`, `>= 5000`) 및 비수치 입력은 `null`을 반환한다.
 */
export function normalizeRfc6455CloseCode(code: unknown): number | null {
  if (typeof code !== 'number' || !Number.isInteger(code)) return null;
  if (code < 1000 || code > 4999) return null;
  return code;
}

/**
 * 공개 상태(`state.realtime.message`, `state.events`, `autopilot.events`, P0 알림)에 전달할
 * WebSocket 단절 상태 메시지를 화이트리스트 기반으로 조립한다(`#527`).
 * - RFC 6455 범위 검증 정수 `code`(`1000..4999`)와 유한 리터럴 `trigger`(`'error' | 'close'`)만 허용한다.
 * - 자유 문자열 `reason`/`safeReason`은 절대 포함하지 않으며, `safeCode === null`일 때는 기존 기본 문구를 유지한다.
 */
export function formatWsDisconnectedMessage(trigger: unknown, safeCode: unknown): string {
  const safeTrigger = trigger === 'close' || trigger === 'error' ? trigger : null;
  const validatedCode = normalizeRfc6455CloseCode(safeCode);
  if (validatedCode === null || safeTrigger === null) {
    return WS_DISCONNECTED_BASE_MESSAGE;
  }
  return `${WS_DISCONNECTED_BASE_MESSAGE} (code=${validatedCode}, trigger=${safeTrigger})`;
}

/**
 * WebSocket `close` 이벤트의 `reason`(`string`·`Buffer`·`Uint8Array` 포함 `ArrayBufferView`·`ArrayBuffer`·`undefined`)을
 * 불필요한 버퍼 복사 없이 UTF-8 문자열로 안전하게 정규화한다(#460, #467).
 */
function normalizeWsCloseReason(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (Buffer.isBuffer(reason)) return reason.toString('utf8');
  if (ArrayBuffer.isView(reason)) {
    return Buffer.from(reason.buffer, reason.byteOffset, reason.byteLength).toString('utf8');
  }
  if (reason instanceof ArrayBuffer) return Buffer.from(reason).toString('utf8');
  return '';
}

/**
 * WebSocket `error` 이벤트 인자(`Error`·`ErrorEvent` 유사 객체·문자열·버퍼·기타)에서
 * 스택 노출 없이 단일 종료 사유 문자열을 추출한다(#467).
 */
function normalizeWsErrorReason(err: unknown): string {
  if (err instanceof Error) return typeof err.message === 'string' ? err.message : '';
  if (
    err !== null &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message;
  }
  return normalizeWsCloseReason(err);
}

/**
 * 종료 사유 문자열에서 세션 자격증명·복호화 키를 마스킹하고 UTF-16 서로게이트 쌍 경계를 보존해
 * 최대 200 코드 유닛 이하로 절단한다(#460).
 */
function sanitizeWsCloseReason(
  rawReason: string,
  extraSecrets: readonly (string | undefined | null)[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!rawReason) return '';
  const redacted = redactSensitive(rawReason, extraSecrets, env, MAX_WS_CLOSE_REASON_UNITS);
  if (redacted.length <= MAX_WS_CLOSE_REASON_UNITS) return redacted;
  let truncated = sliceCodePointSafe(redacted, MAX_WS_CLOSE_REASON_UNITS);
  const lastBracket = truncated.lastIndexOf('[');
  if (
    lastBracket >= 0 &&
    lastBracket > truncated.length - '[REDACTED]'.length &&
    redacted.slice(lastBracket, lastBracket + '[REDACTED]'.length) === '[REDACTED]'
  ) {
    const prefix = truncated.slice(0, lastBracket);
    truncated =
      prefix.length + '[REDACTED]'.length <= MAX_WS_CLOSE_REASON_UNITS
        ? `${prefix}[REDACTED]`
        : prefix;
  }
  return truncated;
}

type SafeWsTr = 'H0STCNT0' | 'H0STCNI9' | 'PINGPONG' | 'unknown';
type WsContractReasonCode =
  | 'binary_frame'
  | 'frame_too_large'
  | 'json_parse_failed'
  | 'invalid_pingpong'
  | 'unexpected_ack'
  | 'duplicate_ack'
  | 'invalid_ack_key'
  | 'invalid_pipe_header'
  | 'invalid_count'
  | 'unexpected_tr'
  | 'unencrypted_notice'
  | 'invalid_base64'
  | 'decrypt_failed'
  | 'invalid_field_width'
  | 'invalid_quote_record'
  | 'invalid_notice_record'
  | 'unexpected';

function sanitizeWsTr(raw: unknown): SafeWsTr {
  if (raw === PRICE || raw === NOTICE || raw === 'PINGPONG') {
    return raw;
  }
  return 'unknown';
}

/**
 * KIS WebSocket 프로토콜 계약 위반 전용 예외.
 * 원시 프레임·암호문·복호화 평문·AES 키/IV·계좌번호·주문번호·종목코드를 절대 포함하지 않는다.
 */
class WsContractError extends Error {
  readonly reasonCode: WsContractReasonCode;
  readonly tr: SafeWsTr;
  readonly count: number | null;
  readonly fieldsLen: number | null;

  constructor(
    reasonCode: WsContractReasonCode,
    meta: { tr?: SafeWsTr; count?: number | null; fieldsLen?: number | null } = {},
  ) {
    super('ws_contract_error');
    this.name = 'WsContractError';
    this.reasonCode = reasonCode;
    this.tr = meta.tr ?? 'unknown';
    this.count = meta.count ?? null;
    this.fieldsLen = meta.fieldsLen ?? null;
  }
}
export type SocketFactory = (url: string) => Socket;

/**
 * KIS WebSocket 엔드포인트가 공식 모의투자 WS(`ws://ops.koreainvestment.com:31000/tryitout`) 또는
 * 테스트용 로컬 루프백(`ws://127.0.0.1:*`·`ws://localhost:*`)인지 검증하고 실전 WS 호스트를 차단한다.
 */
export function assertPaperKisWsEndpoint(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('유효하지 않은 KIS WebSocket URL입니다.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('KIS WebSocket URL에 자격증명을 포함할 수 없습니다.');
  }
  const isOfficialPaper =
    parsed.protocol === 'ws:' &&
    parsed.hostname === 'ops.koreainvestment.com' &&
    parsed.port === '31000' &&
    parsed.pathname === '/tryitout';
  const isLoopbackTest =
    parsed.protocol === 'ws:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    parsed.port !== '';
  if (!isOfficialPaper && !isLoopbackTest) {
    throw new Error('실전 KIS WebSocket 호스트 또는 비허용 WS 포트는 모의 전용 시스템에서 사용할 수 없습니다.');
  }
  return parsed.toString();
}

const socketFactory: SocketFactory = url => new WebSocket(assertPaperKisWsEndpoint(url), { followRedirects: false, handshakeTimeout: 10000, maxPayload: 65536, perMessageDeflate: false });
const initial = (): RealtimeStatus => ({ phase: 'stopped', required: false, ordersAllowed: false, message: '실시간 미연결 · 자동 시작 없음', code: null, lastQuoteAt: null, lastNoticeAt: null, reconciledAt: null, price: null, fresh: false });

// Reconciliation evidence carries cumulative execution amount. A limit or market
// order's submitted price is not its fill price.
function filledAmount(store: Store, order: PaperOrder) {
  const normalize = (id?: string) => id?.replace(/^0+(?=\d)/, '');
  // Phase 1A-1a: broker_executions 테이블에 행이 존재하는 주문은 최종 누적 스냅샷을 단일 원천으로 사용한다(paper_audit 역스캔 혼합 금지).
  const execSnap = store.latestBrokerExecutionForOrder(order.requestId);
  if (execSnap !== null) {
    if (
      order.brokerId &&
      normalize(execSnap.brokerId) === normalize(order.brokerId) &&
      (!order.organization ||
        execSnap.organization === '' ||
        normalize(execSnap.organization) === normalize(order.organization)) &&
      execSnap.tradeDate === order.tradeDate &&
      execSnap.code === order.code &&
      execSnap.side === order.side &&
      execSnap.orderPrice === order.price &&
      execSnap.orderType === (order.orderType ?? 'limit') &&
      execSnap.cumFilledQty === order.filled &&
      execSnap.cumFilledAmtWon > 0
    ) {
      return execSnap.cumFilledAmtWon;
    }
    return undefined;
  }
  // broker_executions 미존재 구형 레거시 주문에 한해 기존 필드·paper_audit 폴백 유지
  if (typeof order.fillAmount === 'number' && Number.isSafeInteger(order.fillAmount) && order.fillAmount > 0) {
    return order.fillAmount;
  }
  for (const audit of store.paperAudit(order.requestId).reverse()) {
    const rows = audit.evidence?.orders.filter(row => order.brokerId && normalize(row.brokerId) === normalize(order.brokerId)
      && (!order.organization || normalize(row.organization) === normalize(order.organization))
      && row.date === order.tradeDate && row.code === order.code && row.side === order.side
      && row.qty === order.qty && row.filled === order.filled && row.price === order.price
      && (row.orderType ?? 'limit') === (order.orderType ?? 'limit'));
    if (rows?.length === 1 && rows[0].fillAmount && rows[0].fillAmount > 0) return rows[0].fillAmount;
  }
}

export function dailyHolding(store: Store, orders: PaperOrder[], bars: DailyPrice[], minimum: number, overlay?: ExitOverlay): Holding | undefined {
  let shares = 0, entryDate = '', cost: number | undefined = 0;
  // paperOrders returns newest first. Reverse first to preserve insertion order on timestamp ties.
  for (const order of orders.filter(o => o.filled > 0).reverse().sort((a,b) => a.createdAt.localeCompare(b.createdAt))) {
    if (order.side === 'buy') {
      const previous = shares;
      shares += order.filled;
      if (shares <= 0) continue;
      if (previous <= 0) entryDate = order.tradeDate;
      const amount = filledAmount(store, order);
      const longQty = Math.min(shares, order.filled);
      cost = cost !== undefined && amount !== undefined ? cost + amount * (longQty / order.filled) : undefined;
    } else {
      const remaining = shares - order.filled;
      cost = remaining <= 0 ? 0 : cost === undefined ? undefined : cost * (remaining / shares);
      shares = remaining;
    }
  }
  if (shares <= 0) return;
  const barsHeld = Math.max(1, bars.filter(bar => bar.date >= entryDate).length);
  const holding: Holding = { barsHeld, entryPrice: cost === undefined ? undefined : cost / shares };
  const chandelier = overlay?.chandelier;
  if (chandelier) {
    const {atrPeriod, atrMultiplier} = chandelier;
    let highest = -Infinity, range = atr(bars.slice(0, atrPeriod), atrPeriod);
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      if (i >= atrPeriod) {
        const previous = bars[i-1].close;
        range += (1 / atrPeriod) * (Math.max(bar.high, previous) - Math.min(bar.low, previous) - range);
      }
      if (bar.date < entryDate) continue;
      highest = Math.max(highest, bar.high);
      if (i + 1 >= minimum) holding.trailStop = Math.max(holding.trailStop ?? -Infinity, highest - atrMultiplier * range);
    }
  }
  return holding;
}

export class Realtime {
  private morningArmed = false;
  private morningReport: MorningReport | null = null;
  private morningWatch = new Map<string, MorningReport['watch'][number]>();
  private carryReports = new Map<string, MorningReport>();
  refreshMorningTerms() {
    const account = this.paper.morningAccount(),
      day = this.config?.session.date;
    if (!account || !day) return;
    this.morningReport = this.store.morning(account, day);
    this.morningWatch = new Map(this.morningReport?.watch.map((p) => [p.code, p]));
    this.carryReports = new Map(this.store.carry(account, day).map((c) => [c.code, c.report]));
  }
  morningRun() {
    return {
      armed: this.morningArmed,
      buyId: this.morningArmed ? this.morningBuyId : null,
      subscriptions: this.morningCodes.size,
      phase: this.state.phase,
      session: this.config?.session.date ?? null,
    };
  }
  private morningBuyId: string | null = null;
  private morningBusy = false;
  private pendingExits = new Set<string>();
  private exitRetryAfter=new Map<string,number>();
  private deferredExitRevision = new Map<string, number>();
  private morningCodes = new Set<string>();
  private autopilotCodes = new Set<string>();
  private autopilotHooks?: AutopilotRealtimeHooks;
  private owner: RealtimeSocketOwner = null;
  private autopilotOwnerGen: number | null = null;
  private symbolAcks = new Set<string>();
  private ticks = new Map<string, { time: number; volume: number; price: number; stopped: boolean }>();
  private opening?: ReturnType<typeof setTimeout>;
  private autoReconciling = false;
  private autoReconcileGeneration: number | null = null;
  private noticeRevision = 0;
  private autoReconcilePromise: Promise<RealtimeRefreshResult | undefined> | null = null;

  /** 현재 실시간 WebSocket 인스턴스가 열려 있는 활성 상태인지 반환한다. */
  isSocketOpen(): boolean {
    return (
      this.socket !== undefined &&
      (this.socket.readyState === undefined || this.socket.readyState === WebSocket.OPEN)
    );
  }

  /**
   * 구독 확인 또는 신규 체결통보 수신 시 REST 원장 대조를 단일 루프로 수렴시킨다.
   * - 대조 도중 신규 `H0STCNI9` 체결통보로 `noticeRevision`만 전진한 경우 최대 3회까지 최신 리비전으로 재수렴한다.
   * - 실제 REST 오류, `unknown`/`sending` 미해결 주문, 소켓 단절, 세대 변경, 3회 상한 소진 시에는 즉시 Fail-Closed로 전환한다.
   */
  private autoReconcile(): Promise<RealtimeRefreshResult | undefined> {
    const isMorning = this.morningArmed && this.morningCodes.size > 0;
    const isAutopilot = this.owner === 'autopilot' && this.autopilotCodes.size > 0;
    if ((!isMorning && !isAutopilot) || this.acknowledgements.size !== 2 || !this.isSocketOpen()) {
      return Promise.resolve(undefined);
    }
    if (this.autoReconcilePromise !== null && this.autoReconcileGeneration === this.generation) {
      return this.autoReconcilePromise;
    }
    const reconcileGen = this.generation;
    this.autoReconciling = true;
    this.autoReconcileGeneration = reconcileGen;
    let promise: Promise<RealtimeRefreshResult | undefined> | null = null;
    const clearInFlightIfCurrent = () => {
      if (promise === null || this.autoReconcilePromise === promise) {
        this.autoReconciling = false;
        this.autoReconcileGeneration = null;
        this.autoReconcilePromise = null;
      }
    };
    const runLoop = async (): Promise<RealtimeRefreshResult | undefined> => {
      /**
       * `autoReconcile`이 수렴하지 못한 모든 경로(REST 예외, `unknown`/`sending` 미해결 주문,
       * 3회 재수렴 상한 소진, 동일 세대 소켓 비개방·`onReady` 예외 등)를 Fail-Closed로 마감한다.
       * - 주문 차단은 `status()`의 동적 불변식(`phase === 'ready' && reconciledRevision === revision`)으로 강제된다.
       *   `phase === 'ready'`는 `reconciledRevision === revision`일 때만 성립하므로, 동일 세대에서 리비전이 일치할 때만
       *   `invalidate()`로 무효화하고 이미 미대조(`reconciling`) 상태이면 불필요한 `revision` 재증가 없이 문구만 정합화한다.
       * - 동일 세대(`this.generation === attemptedGen`) 내 모든 `autoReconcile` 실패(3회 `stale_revision` 상한 소진 등
       *   `reconcileInternal` 단독 실패 외 경로 포함)에 대해 활성 KIS 전략(`pauseStrategies`)도 함께 일시정지한다.
       */
      const applyFailClosed = (attemptedGen: number): undefined => {
        if (this.generation === attemptedGen) {
          if (this.reconciledRevision === this.revision) {
            this.invalidate('REST 대조 실패 또는 대조 중 통보 수신 · 다시 대조 필요');
          } else if (this.state.phase === 'reconciling') {
            this.state.message = 'REST 대조 실패 또는 대조 중 통보 수신 · 다시 대조 필요';
          }
          if (isMorning || this.morningArmed) {
            this.morningArmed = false;
          }
          try {
            this.pauseStrategies();
          } catch {
            /* SQLITE_BUSY 등 저장소 예외 시에도 리비전 불일치 기반 주문 차단 및 onReconcileFailed 전이를 보장한다. */
          }
        }
        clearInFlightIfCurrent();
        if (this.generation === attemptedGen && this.owner === 'autopilot') {
          try {
            this.autopilotHooks?.onReconcileFailed?.();
          } catch {
            /* 콜백 예외가 미처리 Promise 거부로 전파되지 않도록 격리한다. */
          }
        }
        return undefined;
      };

      let latestAttemptedGen = reconcileGen;
      try {
        for (let attempt = 1; ; attempt++) {
          const attemptedGen = this.generation;
          latestAttemptedGen = attemptedGen;
          const attemptedNoticeRev = this.noticeRevision;
          const res = await this.reconcileInternal();
          const sameActiveSocket =
            this.generation === attemptedGen &&
            this.acknowledgements.size === 2 &&
            this.isSocketOpen();

          if (
            res.ok &&
            sameActiveSocket &&
            this.noticeRevision === attemptedNoticeRev &&
            this.reconciledRevision === this.revision
          ) {
            if (this.owner === 'autopilot') {
              this.autopilotHooks?.onReady?.();
            }
            return res.refreshed;
          }

          const advancedByNewNotice =
            sameActiveSocket &&
            this.noticeRevision > attemptedNoticeRev &&
            (res.ok || res.kind === 'stale_revision');

          if (advancedByNewNotice && attempt < MAX_AUTO_RECONCILE_ATTEMPTS) {
            continue;
          }

          return applyFailClosed(attemptedGen);
        }
      } catch {
        return applyFailClosed(latestAttemptedGen);
      } finally {
        clearInFlightIfCurrent();
      }
    };

    promise = runLoop();
    this.autoReconcilePromise = promise;
    return promise;
  }
  morningPrice(code: string) {
    const tick = this.ticks.get(code);
    if (
      !tick ||
      tick.stopped ||
      this.now() - tick.time > 5000 ||
      !this.sessionOpen() ||
      this.state.phase !== 'ready' ||
      this.revision !== this.reconciledRevision ||
      this.store.read().risk.halted
    )
      return null;
    return tick.price;
  }
  private isAutopilotActive(): boolean {
    return this.owner === 'autopilot' || Boolean(this.autopilotHooks?.isArmed?.());
  }
  checkPrepareMorning(report: MorningReport): { ok: true; codes: string[] } | { ok: false; reason: string } {
    if (this.isAutopilotActive())
      return { ok: false, reason: '자율 모의매매가 실시간 세션을 사용 중입니다. 먼저 자율 운용을 해제하세요.' };
    if (!this.config?.approvalKey.trim() || !this.config.htsId.trim() || !this.canApproveMorning(report.day))
      return { ok: false, reason: '당일 실시간 구독 설정이 필요합니다.' };
    const account = this.paper.morningAccount();
    const carry = account ? this.store.carry(account, report.day) : [];
    const codes = [...new Set([...report.candidates, ...carry].map((p) => p.code))];
    if (codes.some((code) => !/^\d{6}$/.test(code)) || codes.length > 18)
      return { ok: false, reason: '이번 실시간 구독 가능 범위를 초과했습니다.' };
    for (const p of report.watch) if (codes.length < 18 && !codes.includes(p.code) && /^\d{6}$/.test(p.code)) codes.push(p.code);
    if ((this.socket || this.retry) && (!this.morningCodes.size || codes.some((c) => !this.morningCodes.has(c))))
      return { ok: false, reason: '기존 실시간 구독을 정지한 뒤 포트폴리오 운용을 승인하세요.' };
    return { ok: true, codes };
  }
  prepareMorning(report: MorningReport) {
    const check = this.checkPrepareMorning(report);
    if (!check.ok) throw new Error(check.reason);
    return check.codes;
  }
  canMonitorCarry(day: string, codes?: string[]) {
    if (this.isAutopilotActive()) return false;
    const active = Boolean(this.socket || this.retry);
    return (
      this.canApproveMorning(day) &&
      !!this.config?.approvalKey.trim() &&
      !!this.config?.htsId.trim() &&
      !this.morningArmed &&
      !this.store.read().risk.halted &&
      (!active || (this.morningCodes.size > 0 && (!codes || codes.every((c) => this.morningCodes.has(c)))))
    );
  }
  armMorning(codes: string[], buyId: string | null = null) {
    if (this.isAutopilotActive()) throw new Error('자율 모의매매가 실시간 세션을 사용 중입니다. 먼저 자율 운용을 해제하세요.');
    this.refreshMorningTerms();
    this.morningBuyId = buyId;
    this.morningArmed = true;
    if (!codes.length) return;
    this.owner = 'morning';
    this.autopilotOwnerGen = null;
    if (this.socket) {
      if (this.state.phase !== 'ready') this.autoReconcile();
      return;
    }
    if (this.retry && this.morningCodes.size > 0 && codes.every((c) => this.morningCodes.has(c))) return;
    this.morningCodes = new Set(codes);
    clearTimeout(this.opening);
    const start = () => {
      if (!this.morningArmed || this.isAutopilotActive() || !this.sessionOpen() || this.store.read().risk.halted) return;
      try {
        this.start(codes[0], true);
      } catch {
        this.morningArmed = false;
      }
    };
    const open = Date.parse(this.config!.session.date + 'T' + this.config!.session.open + ':00+09:00');
    if (this.now() >= open) start();
    else {
      this.opening = setTimeout(start, open - this.now());
      this.opening.unref();
    }
  }
  morningOpenTime(day: string) {
    return this.config?.session.verified && this.config.session.date === day ? this.config.session.open : '09:00';
  }
  morningCloseTime(day: string) {
    return this.config?.session.verified && this.config.session.date === day ? this.config.session.close : null;
  }
  canApproveMorning(day: string) {
    const session = this.config?.session;
    return (
      !!session &&
      session.verified &&
      session.date === day &&
      this.now() < Date.parse(day + 'T' + session.close + ':00+09:00')
    );
  }
  private async evaluateMorning(code: string, event: string, price: number, previous: number) {
    const account = this.paper.morningAccount();
    if (!account || !code || !this.config) return;
    const today = this.morningReport;
    const prior = this.carryReports.get(code);
    const additions = today ? this.store.additions(today.id) : [];
    const current =
      today?.candidates.find((p) => p.code === code) ??
      additions.find((a) => a.approved && a.candidate.code === code)?.candidate;
    if (today?.approvedAt && !current) {
      const levels = this.morningWatch.get(code);
      if (
        this.morningPrice(code)!==null && !this.store.morningStopped(account,today.day) && today.exposureComplete &&
        levels &&
        levels.limit > 0 &&
        previous <= levels.reference &&
        price > levels.reference
      ) {
        const reserved = additions.filter((a) => a.approved).reduce((v, a) => v + a.candidate.limit, 0);
        const limit = Math.min(
          (today.retainedCash ?? 0) - reserved,
          levels.limit,
          (levels.sectorRoom??Infinity)-additions.filter(a=>levels.sector && a.approved && a.candidate.sector===levels.sector).reduce((v,a)=>v+a.candidate.limit,0),
          this.store.read().risk.maxOrder,
        );
        if (limit >= price)
          this.store.proposeMorning(today.id, { ...levels, closes: [], limit }, this.now() + 60000);
      }
    }
    const carry = prior?.candidates.find((p) => p.code === code);
    const buy = current && previous <= current.reference && price > current.reference;
    const exitSignal = (report: MorningReport | null | undefined, terms: typeof current) => {
      if (!report || !terms) return false;
      const key = report.id + ':' + code;
      if (price >= terms.exit) {
        this.pendingExits.delete(key);
        this.deferredExitRevision.delete(key);
      } else if (previous >= terms.exit) this.pendingExits.add(key);
      return this.now()>=(this.exitRetryAfter.get(key)??0) && this.pendingExits.has(key) && this.deferredExitRevision.get(key) !== this.revision;
    };
    const sell = exitSignal(today, current),
      carrySell = exitSignal(prior, carry);
    const ready = this.morningPrice(code) !== null;
    if (!ready && !sell && !carrySell) return;
    const useCarry = carrySell && !(today?.approvedAt && sell);
    const report = useCarry ? prior : today,
      candidate = useCarry ? carry : current;
    if (!(buy || sell || carrySell) || !candidate || !report) return;
    const side = useCarry || sell ? 'sell' : 'buy';
    const enabled =
      !!report.approvedAt &&
      this.morningArmed &&
      this.morningCodes.has(code) &&
      (useCarry || this.morningBuyId === report.id);
    const requestId=randomUUID();
    if (
      !this.store.morningSignal(
        report.id,
        event,
        code,
        side,
        price,
        new Date(this.now()).toISOString(),
        !ready
          ? '계좌 대조 대기'
          : enabled
            ? this.morningBusy
              ? '이전 신호 검사 중 · 보류'
              : '검사 중'
            : '가상 신호 · 매매 미승인',
        enabled && ready && !this.morningBusy ? requestId:null,
      )
    )
      return;
    if (!enabled && side === 'sell') this.pendingExits.delete(report.id + ':' + code);
    if (!ready && side === 'sell') this.deferredExitRevision.set(report.id + ':' + code, -1);
    if (!enabled || this.morningBusy || !ready) return;
    this.morningBusy = true;
    try {
      const generation = this.generation,
        revision = this.revision,
        signalTime = this.ticks.get(code)!.time;
      const order = await this.paper.submit(
        { code, price, qty: 1, side, requestId },
        (wait) => {
          const latest=this.morningPrice(code);
          if (
            generation !== this.generation ||
            revision !== this.revision ||
            this.now() - signalTime + (wait ?? 0) > 5000 ||
            !this.morningArmed ||
            latest===null || (side==='buy' ? latest<=candidate.reference : latest>=candidate.exit)
          )
            throw new KisNotSent('운용 상태 또는 신호 가격 변경');
        },
        undefined,
        { report, candidate, account },
      );
      if (side==='sell'){
        if(order.notSent) this.exitRetryAfter.set(report.id+':'+code,this.now()+5000);
        else this.pendingExits.delete(report.id+':'+code);
      }
      this.store.finishMorningSignal(report.id, event, code, order.status + ' · ' + order.requestId);
    } catch (e) {
      if (side === 'sell') {
        if (e instanceof Error && e.message.includes('기존 미체결 주문'))
          this.deferredExitRevision.set(report.id + ':' + code, this.revision);
        else if(e instanceof KisNotSent || (e instanceof Error && /시세|대조|응답 불명/.test(e.message))) this.exitRetryAfter.set(report.id+':'+code,this.now()+5000);
        else this.pendingExits.delete(report.id + ':' + code);
      }
      this.store.finishMorningSignal(report.id, event, code, e instanceof Error ? e.message : '주문 검사 실패');
    } finally {
      this.morningBusy = false;
    }
  }
  private state = initial();
  private socket?: Socket;
  private generation = 0;
  private wsTickSeq = 0;
  private revision = 0;
  private reconciledRevision = -1;
  private acknowledgements = new Set<string>();
  private key?: Buffer;
  private iv?: Buffer;
  private seen = new Set<string>();
  private quoteTime = 0;
  private volume = -1;
  private stopped = false;
  private history: number[] = [];
  private consumed = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setInterval>;
  private attempts = 0;
  private lastFrame = 0;
  private lastControlFrame = 0;
  private lastPingSentAt = 0;
  private pendingPingAt: number | null = null;
  private required: boolean;
  private readonly wsUrl: string;
  private microstructureAggregator: MicrostructureAggregator | null = sharedMicrostructureAggregator;
  private microstructureTickObserver?: (tick: ParsedH0stcnt0MicrostructureTick) => void;
  constructor(private store: Store, private paper: PaperBroker, private config?: RealtimeConfig, private connect: SocketFactory = socketFactory, private now = Date.now, wsUrl = DEFAULT_WS_URL, private envNotice?: ExchangeNotice) {
    this.wsUrl = assertPaperKisWsEndpoint(wsUrl);
    this.required = store.realtimeRequired();
    paper.setRealtimeGuard(code => this.orderGuard(code), () => this.now());
  }
  setEnvExchangeNotice(notice?: ExchangeNotice) {
    this.envNotice = notice;
  }
  private effectiveNoticeFor(day: string): ExchangeNotice | undefined {
    if (this.paper.isDedicatedRun()) {
      return this.paper.effectiveNoticeFor(day);
    }
    return resolveEffectiveExchangeNotice(day, {
      policyNotice: this.paper.timingPolicy?.exchangeNotice,
      envNotice: this.envNotice,
    });
  }
  private historicalNoticeFor(day: string, activeSessionDay: string): ExchangeNotice | undefined {
    if (this.paper.isDedicatedRun()) {
      if (this.paper.timingPolicy || isoDay(day) >= isoDay(activeSessionDay)) {
        return this.paper.effectiveNoticeFor(day);
      }
    }
    return resolveEffectiveExchangeNotice(day, {
      policyNotice: this.paper.timingPolicy?.exchangeNotice,
      envNotice: this.envNotice,
    });
  }
  socketOwner(): RealtimeSocketOwner {
    return this.owner;
  }
  /** 구독 ACK 이후 REST 계좌·주문 자동 대조(`autoReconcile`)가 진행 중인지 반환한다. */
  isAutoReconciling(): boolean {
    return this.autoReconciling;
  }
  /**
   * 현재 열려 있는 활성 세대 소켓(`isSocketOpen() === true` 및 동일 `generation`)에서
   * 구독 ACK 이후 REST 자동 대조(`autoReconcile`)가 진행 중인지 반환한다(`#527`).
   * - 소켓이 이미 닫혔거나 단절 후 이전 세대의 잔류 `paper.refresh(true)`만 남은 경우 `false`를 반환한다.
   */
  isActiveSocketAutoReconciling(): boolean {
    if (!this.isAutoReconciling() || !this.isSocketOpen()) {
      return false;
    }
    if (
      this.autoReconciling &&
      this.autoReconcileGeneration !== null &&
      this.autoReconcileGeneration !== this.generation
    ) {
      return false;
    }
    return true;
  }
  configuredHtsId(): string {
    return (this.config?.htsId || process.env.KIS_HTS_ID || '').trim();
  }
  configuredApprovalKey(): string {
    return (this.config?.approvalKey || '').trim();
  }
  setAutopilotHooks(hooks?: AutopilotRealtimeHooks) {
    this.autopilotHooks = hooks;
  }
  /**
   * 장중 `H0STCNT0` 체결 및 `FHKST01010200` 호가 미시구조 집계기를 설정한다 (`null` 지정 시 집계 비활성화).
   */
  setMicrostructureAggregator(aggregator: MicrostructureAggregator | null): void {
    this.microstructureAggregator = aggregator;
  }
  /** 현재 연결된 미시구조 집계기 인스턴스를 반환한다. */
  getMicrostructureAggregator(): MicrostructureAggregator | null {
    return this.microstructureAggregator;
  }
  /** 파싱된 `H0STCNT0` 미시구조 체결 틱에 대한 비동기·예외 격리 관측 콜백을 등록한다. */
  setMicrostructureTickObserver(
    observer?: (tick: ParsedH0stcnt0MicrostructureTick) => void,
  ): void {
    this.microstructureTickObserver = observer;
  }
  /**
   * `FHKST01010200` 10호가 스냅샷을 현재 미시구조 집계기에 안전하게 기록한다(예외 격리).
   */
  recordOrderbookMicrostructure(sample: OrderbookImbalanceSample, explicitDate?: string): void {
    try {
      this.microstructureAggregator?.recordOrderbook(sample, explicitDate);
    } catch {
      // 호가·주문 경로로 집계 예외 전파 금지
    }
  }
  /** 현재 집계기에서 장후 미시구조 일일 요약 스냅샷을 조회한다. */
  getDailyMicrostructureSummaries(date?: string): MicrostructureDailySummary[] {
    try {
      return this.microstructureAggregator?.getDailySummaries(date) ?? [];
    } catch {
      return [];
    }
  }
  /** 현재 집계기에서 장후 미시구조 일일 요약 스냅샷을 수거하고 메모리를 비운다. */
  drainDailyMicrostructureSummaries(date?: string): MicrostructureDailySummary[] {
    try {
      return this.microstructureAggregator?.drainDailySummaries(date) ?? [];
    } catch {
      return [];
    }
  }
  /**
   * 개장 전(`pre_open_ready`) 및 가동 준비(`arming`) 단계부터 실시간 소켓 소유권을 `'autopilot'`으로 선점(예약)한다.
   */
  reserveAutopilot(ownerGen?: number) {
    if ((this.owner && this.owner !== 'autopilot') || ((this.socket || this.retry) && this.owner !== 'autopilot')) {
      throw new Error('기존 실시간 수신 세션을 먼저 정지한 뒤 자율 운용을 시작하세요.');
    }
    if (this.morningArmed) {
      throw new Error('장전 포트폴리오 운용이 활성화되어 있어 자율 운용 세션을 예약할 수 없습니다.');
    }
    if (this.store.read().strategies.some(s => s.environment === 'kis-paper' && s.active)) {
      throw new Error('활성 KIS 전략이 있어 자율 운용 세션을 예약할 수 없습니다.');
    }
    this.owner = 'autopilot';
    if (ownerGen !== undefined) {
      this.autopilotOwnerGen = ownerGen;
    }
  }
  /**
   * 실시간 세션과 접속키를 교체한다.
   * `detach()` 호출 이전에 먼저 `owner`·장전 운용·전략 충돌을 검증하고,
   * 호출 즉시 `generation` 증가·기존 소켓 분리·신규 구독 ACK 및 REST `reconcile()` 완료 전까지 주문을 차단한다.
   */
  setSession(
    nextConfig: RealtimeConfig,
    expectedOwner: Exclude<RealtimeSocketOwner, null> = 'autopilot',
    expectedOwnerGen?: number,
  ) {
    if ((this.owner && this.owner !== expectedOwner) || ((this.socket || this.retry) && this.owner !== expectedOwner)) {
      throw new Error('기존 실시간 수신 세션을 먼저 정지한 뒤 세션을 갱신하세요.');
    }
    if (
      expectedOwner === 'autopilot' &&
      expectedOwnerGen !== undefined &&
      this.autopilotOwnerGen !== null &&
      this.autopilotOwnerGen !== expectedOwnerGen
    ) {
      throw new Error('취소된 이전 무장 세대는 실시간 세션을 갱신할 수 없습니다.');
    }
    if (expectedOwner === 'autopilot' && this.morningArmed) {
      throw new Error('장전 포트폴리오 운용이 활성화되어 있어 자율 운용 세션을 갱신할 수 없습니다.');
    }
    if (expectedOwner === 'autopilot' && this.store.read().strategies.some(s => s.environment === 'kis-paper' && s.active)) {
      throw new Error('활성 KIS 전략이 있어 자율 운용 세션을 갱신할 수 없습니다.');
    }
    const session = sessionSchema.parse(nextConfig.session);
    const approvalKey = nextConfig.approvalKey.trim();
    const htsId = nextConfig.htsId.trim();
    if (!approvalKey || !htsId) {
      throw new Error('실시간 세션 갱신에는 유효한 접속키와 HTS ID가 필요합니다.');
    }
    this.detach();
    this.ticks.clear();
    this.symbolAcks.clear();
    this.acknowledgements.clear();
    this.quoteTime = 0;
    this.volume = -1;
    this.stopped = false;
    this.history = [];
    this.seen.clear();
    this.config = { approvalKey, htsId, session };
    this.invalidate('세션 갱신 · 신규 구독 확인과 REST 대조 전 주문 차단');
  }
  startAutopilot(codes: string[], ownerGen?: number) {
    if ((this.owner && this.owner !== 'autopilot') || ((this.socket || this.retry) && this.owner !== 'autopilot')) {
      throw new Error('기존 실시간 수신 세션을 먼저 정지한 뒤 자율 운용을 시작하세요.');
    }
    if (
      ownerGen !== undefined &&
      this.autopilotOwnerGen !== null &&
      this.autopilotOwnerGen !== ownerGen
    ) {
      throw new Error('취소된 이전 무장 세대는 실시간 소켓을 시작할 수 없습니다.');
    }
    if (this.morningArmed) {
      throw new Error('장전 포트폴리오 운용이 활성화되어 있어 자율 운용 소켓을 열 수 없습니다.');
    }
    if (this.store.read().strategies.some(s => s.environment === 'kis-paper' && s.active)) {
      throw new Error('활성 KIS 전략이 있어 자율 운용 소켓을 열 수 없습니다.');
    }
    const unique = [...new Set(codes)];
    if (!unique.length || unique.length > 18 || unique.some(c => !/^\d{6}$/.test(c))) {
      throw new Error('자율 운용 실시간 구독 종목 범위(1~18종목)를 확인하세요.');
    }
    if (!this.config?.approvalKey.trim() || !this.config.htsId.trim() || !this.sessionOpen()) {
      throw new Error('실시간 시작에는 서버 비밀주입과 당일 개장·거래시간 확인이 필요합니다.');
    }
    if (this.store.read().risk.halted) {
      throw new Error('긴급정지 상태에서는 실시간 수신을 시작할 수 없습니다.');
    }
    this.detach();
    this.morningCodes.clear();
    this.autopilotCodes = new Set(unique);
    this.owner = 'autopilot';
    if (ownerGen !== undefined) {
      this.autopilotOwnerGen = ownerGen;
    }
    this.state = { ...initial(), code: unique[0] };
    this.attempts = 0;
    this.history = [];
    this.consumed = 0;
    this.open();
  }
  stopAutopilot(expectedOwnerGen?: number) {
    if (
      expectedOwnerGen !== undefined &&
      this.autopilotOwnerGen !== null &&
      this.autopilotOwnerGen !== expectedOwnerGen
    ) {
      return;
    }
    if (this.owner !== 'autopilot' && !this.autopilotCodes.size) {
      this.autopilotOwnerGen = null;
      return;
    }
    const wasStarted = Boolean(this.socket || this.retry);
    this.detach();
    this.autopilotCodes.clear();
    this.owner = null;
    this.autopilotOwnerGen = null;
    this.quoteTime = 0;
    this.invalidate('자율 운용 실시간 수신 정지 · REST 대조 필요');
    this.state.phase = 'stopped';
    if (wasStarted) {
      try {
        this.store.withBusyTimeoutCap(50, () => {
          this.event('KIS 실시간 수신 정지', this.state.message);
        });
      } catch {
        // SQLite 잠금 경합 중에도 소켓 분리 및 소유권 해제는 예외 없이 완료한다.
      }
    }
  }
  autopilotTick(code: string): AutopilotRealtimeTick | null {
    if (
      this.owner !== 'autopilot' ||
      !this.autopilotCodes.has(code) ||
      this.state.phase !== 'ready' ||
      this.revision !== this.reconciledRevision ||
      !this.sessionOpen() ||
      this.store.read().risk.halted
    ) {
      return null;
    }
    const tick = this.ticks.get(code);
    if (!tick || tick.stopped) return null;
    const age = this.now() - tick.time;
    if (age < 0 || age > 5_000) return null;
    return {
      code,
      price: tick.price,
      volume: tick.volume,
      time: tick.time,
      event: `${this.config!.session.date.replaceAll('-', '')}:${tick.volume}`,
      stopped: false,
      generation: this.generation,
      revision: this.revision,
      reconciledRevision: this.reconciledRevision,
    };
  }
  /**
   * 자율 운용(`owner === 'autopilot'`) 구독 종목의 최신 실시간 체결 프레임(`H0STCNT0`)이
   * 거래정지·변동성완화장치(`TRHT_YN = 'Y'`, `tick.stopped === true`) 상태인지 조회한다(`#453`).
   * - `autopilotTick(code)`의 정지 시 Fail-Closed `null` 반환 불변식을 그대로 보존하면서,
   *   `!latestTick`(`QUOTE_STALE`) 선행 평가 전에 실시간 정지 여부를 명시적으로 식별한다.
   */
  isAutopilotSymbolHalted(code: string): boolean {
    if (
      this.owner !== 'autopilot' ||
      !this.autopilotCodes.has(code) ||
      this.state.phase !== 'ready' ||
      this.revision !== this.reconciledRevision ||
      !this.sessionOpen()
    ) {
      return false;
    }
    return this.ticks.get(code)?.stopped === true;
  }
  autopilotSubscribedCodes(): string[] {
    return this.owner === 'autopilot' ? [...this.autopilotCodes] : [];
  }
  private orderGuard(code: string) {
    const generation = this.generation, revision = this.revision, quoteTime = this.quoteTime;
    const check = (minimumWaitMs = 0) => {
      if (!this.required) return;
      this.assertReady(code);
      const age = this.now() - quoteTime;
      const policy = this.paper.timingPolicy;
      const signalMs = (policy && 'signalSeconds' in policy ? policy.signalSeconds : policy?.quoteSeconds ?? 5) * 1000;
      if (generation !== this.generation || revision !== this.revision || age > signalMs || age < 0) throw new KisNotSent('주문 검증 중 실시간 상태가 바뀌었습니다. 다시 확인하세요.');
      if (age + minimumWaitMs > signalMs) throw new KisNotSent('다음 전송 가능 시각에 원 신호가 만료됩니다.');
    };
    check(); return check;
  }
  static configuration(notice?: ExchangeNotice, env: NodeJS.ProcessEnv = process.env): RealtimeConfig | undefined {
    const setting = env.KIS_WS_SESSION;
    if (!setting && !notice) return undefined;
    try {
      const session = sessionSchema.parse(setting ? JSON.parse(setting) : {date:notice!.date, open:notice!.open, close:notice!.close, verified:true});
      return {approvalKey:env.KIS_WS_APPROVAL_KEY ?? '', htsId:env.KIS_HTS_ID ?? '', session};
    }
    catch { return undefined; }
  }
  sessionOpen() {
    if (!this.config) return false;
    const parsed = sessionSchema.safeParse(this.config.session);
    if (!parsed.success) return false;
    const { date, open, close } = parsed.data;
    const effectiveNotice = this.effectiveNoticeFor(date);
    const official = resolveConfirmedKrxHours(date, effectiveNotice);
    if (!official) return false;
    const begin = Date.parse(`${date}T${open}:00+09:00`), end = Date.parse(`${date}T${close}:00+09:00`);
    const policy = this.paper.timingPolicy;
    if (policy) {
      const bounds = sessionBounds(date, policy.session, effectiveNotice);
      return !!bounds && open >= official.open && close <= official.close && begin < end &&
        this.now() >= Math.max(begin, bounds.start) && this.now() < Math.min(end, bounds.end);
    }
    return open >= official.open && close <= official.close && begin < end && this.now() >= begin && this.now() < end;
  }
  status(): RealtimeStatus {
    const age = this.now() - this.quoteTime;
    const fresh = !this.stopped && this.quoteTime > 0 && age >= 0 && age <= (this.paper.timingPolicy?.quoteSeconds ?? 5) * 1000 && this.sessionOpen();
    let riskHalted = true;
    try {
      riskHalted = this.store.read().risk.halted;
    } catch (err) {
      if (!isSqliteBusyError(err)) throw err;
    }
    const ordersAllowed = this.state.phase === 'ready' && fresh && this.reconciledRevision === this.revision && !riskHalted;
    return { ...this.state, quoteSeconds:this.paper.timingPolicy?.quoteSeconds ?? 5, required: this.required, fresh, ordersAllowed, message: this.state.phase === 'ready' && !ordersAllowed ? '신규 주문 차단 · 시세 지연/장외 또는 긴급정지를 확인하세요.' : this.state.message };
  }
  private event(title: string, message: string, level: 'info' | 'warning' = 'warning') {
    this.store.update(state => record(state, title, message, level, { environment: 'kis-paper', target: 'paper' }));
  }
  private invalidate(message: string) {
    // status().ordersAllowed는 phase === 'ready' && reconciledRevision === revision 등으로 매 호출 동적 계산된다.
    this.revision++;
    this.state.reconciledAt = null;
    this.state.phase = 'reconciling';
    this.state.message = message;
  }
  start(code: string, portfolio=false) {
    if (this.isAutopilotActive()) throw new Error('자율 모의매매가 실시간 세션을 사용 중입니다. 먼저 자율 운용을 해제하세요.');
    if (!/^\d{6}$/.test(code) || !this.config?.approvalKey.trim() || !this.config.htsId.trim() || !this.sessionOpen()) throw new Error('실시간 시작에는 서버 비밀주입과 당일 개장·거래시간 확인이 필요합니다.');
    if (this.socket) throw new Error('실시간 수신이 이미 시작되었습니다.');
    if (this.store.read().risk.halted) throw new Error('긴급정지 상태에서는 실시간 수신을 시작할 수 없습니다.');
    if(!portfolio) {this.morningCodes.clear();this.morningArmed=false;clearTimeout(this.opening);}
    this.autopilotCodes.clear();
    this.owner = portfolio ? 'morning' : 'manual';
    this.autopilotOwnerGen = null;
    clearTimeout(this.retry); this.retry = undefined;
    this.store.requireRealtime(); this.required = true;
    this.state = { ...initial(), code }; this.attempts = 0; this.history = []; this.consumed = 0;
    this.open();

  }
  private open() {
    if (!this.sessionOpen() || this.store.read().risk.halted) { this.stop(true); return; }
    const generation = ++this.generation;
    this.ticks.clear();this.symbolAcks.clear();
    this.acknowledgements.clear(); this.key = undefined; this.iv = undefined;
    this.quoteTime = 0; this.volume = -1; this.stopped = false; this.history = []; this.seen.clear();
    this.invalidate('구독 확인과 REST 대조 전 신규 주문 차단'); this.state.phase = 'connecting';
    this.lastFrame = this.now();
    this.lastControlFrame = this.lastFrame;
    this.lastPingSentAt = this.lastFrame;
    this.pendingPingAt = null;
    let socket: Socket;
    try {
      const safeWsUrl = assertPaperKisWsEndpoint(this.wsUrl);
      socket = this.connect(safeWsUrl);
      this.socket = socket;
    }
    catch { this.failed(generation); return; }
    const targetSymbols = this.autopilotCodes.size
      ? [...this.autopilotCodes]
      : this.morningCodes.size
        ? [...this.morningCodes]
        : [this.state.code!];
    socket.on('open', () => {
      if (generation !== this.generation) return;
      try {
        for (const [tr_id, tr_key] of [...targetSymbols.map(code=>[PRICE,code]), [NOTICE, this.config!.htsId]]) socket.send(JSON.stringify({ header: { approval_key: this.config!.approvalKey, custtype: 'P', tr_type: '1', 'content-type': 'utf-8' }, body: { input: { tr_id, tr_key } } }));
      } catch { this.failed(generation); }
    });
    socket.on('message', (data, binary) => {
      if (generation !== this.generation) return;
      try {
        if (binary) throw new WsContractError('binary_frame');
        this.receive(data.toString());
      } catch (err) {
        const safeErr = err instanceof WsContractError ? err : new WsContractError('unexpected');
        console.warn(
          JSON.stringify({
            event: 'kis_ws_contract_error',
            timestamp: new Date(this.now()).toISOString(),
            reasonCode: safeErr.reasonCode,
            tr: safeErr.tr,
            count: safeErr.count,
            fieldsLen: safeErr.fieldsLen,
          }),
        );
        this.failed(generation, '실시간 응답 계약 오류 · REST 대조 필요');
      }
    });
    // RFC 6455 제어 프레임(ping/pong)은 TCP 전송 응답(lastControlFrame·pendingPingAt) 확인에만 사용하며,
    // 앱 계층 무음 감시(lastFrame 45초 watchdog)와 시세 신선도(quoteTime 5초 가드)는 절대 갱신하지 않는다(좀비 세션 차단).
    socket.on('ping', () => {
      if (generation === this.generation) {
        this.lastControlFrame = this.now();
        this.pendingPingAt = null;
      }
    });
    socket.on('pong', () => {
      if (generation === this.generation) {
        this.lastControlFrame = this.now();
        this.pendingPingAt = null;
      }
    });
    let closeLogged = false;
    let closeDisconnectMessage = WS_DISCONNECTED_BASE_MESSAGE;
    const emitWsCloseLog = (
      trigger: 'close' | 'error',
      code: unknown,
      rawReasonInput: unknown,
    ): string => {
      if (closeLogged) return closeDisconnectMessage;
      closeLogged = true;
      const safeTrigger: 'close' | 'error' | null =
        trigger === 'close' || trigger === 'error' ? trigger : null;
      const safeCode = safeTrigger === 'close' ? normalizeRfc6455CloseCode(code) : null;
      closeDisconnectMessage = formatWsDisconnectedMessage(safeTrigger, safeCode);
      // this.failed(generation) 내부 detach()가 this.key / this.iv를 지우기 전에 마스킹 로깅을 먼저 수행하고,
      // 전송 계층 'error' 선행 시에도 후속 'close' 세대 증가로 종료 로그가 누락되지 않게 단일 기록하며,
      // 어떤 로깅 예외도 Fail-Closed 상태 전이와 화이트리스트 태그 전달을 막지 못하도록 격리한다(#460, #467, #527).
      try {
        const rawReason =
          safeTrigger === 'error'
            ? normalizeWsErrorReason(rawReasonInput)
            : normalizeWsCloseReason(rawReasonInput);
        const safeReason = sanitizeWsCloseReason(rawReason, [
          this.config?.approvalKey,
          this.config?.htsId,
          this.key?.toString('utf8'),
          this.iv?.toString('utf8'),
        ]);
        console.warn(
          JSON.stringify({
            event: 'kis_ws_close',
            timestamp: new Date(this.now()).toISOString(),
            trigger: safeTrigger ?? 'close',
            code: safeCode,
            reason: safeReason,
            owner: this.owner,
            phase: this.state.phase,
          }),
        );
      } catch {
        // 로깅 예외 격리: Fail-Closed 전이(this.failed) 보장
      }
      return closeDisconnectMessage;
    };
    socket.on('error', (err: unknown) => {
      if (generation !== this.generation) return;
      const disconnectMessage = emitWsCloseLog('error', null, err);
      this.failed(generation, disconnectMessage);
    });
    socket.on('close', (code: unknown, reason: unknown) => {
      if (generation !== this.generation) return;
      const disconnectMessage = emitWsCloseLog('close', code, reason);
      this.failed(generation, disconnectMessage);
    });
    this.watchdog = setInterval(() => {
      const currentNow = this.now();
      const silenceMs = (this.paper.timingPolicy?.silenceSeconds ?? 45) * 1000;
      const pingIntervalMs = Math.min(CLIENT_WS_PING_INTERVAL_MS, Math.max(1_000, Math.floor(silenceMs / 2)));
      const pongTimeoutMs = Math.min(CLIENT_WS_PONG_TIMEOUT_MS, Math.max(1_000, silenceMs - pingIntervalMs));
      if (!this.sessionOpen() || this.store.read().risk.halted) this.stop(true);
      else if (
        currentNow - this.lastFrame > silenceMs ||
        currentNow < this.lastFrame ||
        (this.pendingPingAt !== null &&
          (currentNow - this.pendingPingAt > pongTimeoutMs || currentNow < this.pendingPingAt))
      ) {
        this.failed(generation, '실시간 수신 시간 초과 · REST 대조 필요');
      } else {
        if (this.paper.contractExpired() || (this.state.phase === 'ready' && !this.status().fresh)) this.pauseStrategies();
        if (
          silenceMs > 2_000 &&
          this.acknowledgements.size === 2 &&
          typeof socket.ping === 'function' &&
          this.pendingPingAt === null &&
          currentNow - this.lastFrame >= pingIntervalMs &&
          currentNow - this.lastControlFrame >= pingIntervalMs &&
          currentNow - this.lastPingSentAt >= pingIntervalMs
        ) {
          try {
            this.lastPingSentAt = currentNow;
            this.pendingPingAt = currentNow;
            socket.ping();
          } catch {
            this.failed(generation, '실시간 연결끊김 · REST 대조 필요');
          }
        }
      }
    }, 1000);
    this.watchdog.unref();
    this.event('KIS 실시간 연결 시작', '구독 확인·REST 대조와 신선한 시세가 필요합니다.', 'info');
  }
  private detach() {
    clearTimeout(this.opening); this.morningBuyId=null;this.morningArmed = false;
    ++this.generation;
    clearInterval(this.watchdog); clearTimeout(this.retry); this.watchdog = undefined; this.retry = undefined;
    this.pendingPingAt = null;
    const socket = this.socket; this.socket = undefined;
    socket?.terminate(); this.key = undefined; this.iv = undefined;
  }
  private failed(generation: number, message = '실시간 연결끊김 · REST 대조 필요') {
    if (generation !== this.generation) return;
    const wasAutopilot = this.owner === 'autopilot';
    this.detach(); this.invalidate(message); this.state.phase = 'disconnected';
    this.pauseStrategies();
    this.event('KIS 실시간 수신 중단', message);
    if (wasAutopilot) {
      this.autopilotHooks?.onDisconnected?.(message);
      return;
    }
    if (this.attempts < (this.paper.timingPolicy?.reconnects ?? 3) && this.sessionOpen() && !this.store.read().risk.halted) {
      this.retry = setTimeout(() => { this.retry = undefined; this.open(); }, Math.min(60000, 1000 * 2 ** this.attempts++));
      this.retry.unref();
    } else {
      this.owner = null;
    }
  }
  stop(force = false) {
    if (!force && this.isAutopilotActive()) {
      throw new Error('자율 모의매매가 사용 중인 실시간 수신은 자율 운용 해제로 정지하세요.');
    }
    const wasStarted = Boolean(this.socket || this.retry);
    this.detach();
    this.autopilotCodes.clear();
    this.morningCodes.clear();
    this.owner = null;
    this.autopilotOwnerGen = null;
    this.quoteTime = 0; this.invalidate('실시간 중단 · REST 대조 필요 · 자동 거래 재개 없음'); this.state.phase = 'stopped';
    if (force) {
      try {
        this.store.withBusyTimeoutCap(50, () => {
          this.pauseStrategies();
        });
      } catch {
        // 강제 정지 중 저장소 잠금이 발생하더라도 소켓·소유권 해제는 유지한다.
      }
      if (wasStarted) {
        try {
          this.store.withBusyTimeoutCap(50, () => {
            this.event('KIS 실시간 수신 정지', this.state.message);
          });
        } catch {
          // 강제 정지 중 이벤트 기록 실패는 격리한다.
        }
      }
      return;
    }
    this.pauseStrategies();
    if (wasStarted) this.event('KIS 실시간 수신 정지', this.state.message);
  }
  private receive(raw: string) {
    if (Buffer.byteLength(raw) > 65536) throw new WsContractError('frame_too_large');
    const frameNow = this.now();
    this.lastFrame = frameNow;
    this.lastControlFrame = frameNow;
    this.pendingPingAt = null;
    if (raw.startsWith('{')) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw);
      } catch {
        throw new WsContractError('json_parse_failed');
      }
      if (!parsedJson || typeof parsedJson !== 'object') {
        throw new WsContractError('json_parse_failed');
      }
      const message = parsedJson as {
        header?: { tr_id?: unknown; tr_key?: unknown };
        body?: { msg1?: unknown; rt_cd?: unknown; output?: { key?: unknown; iv?: unknown } };
      };
      const tr = message.header?.tr_id;
      const safeTr = sanitizeWsTr(tr);
      if (tr === 'PINGPONG') {
        if (Buffer.byteLength(raw) > 125) {
          throw new WsContractError('invalid_pingpong', { tr: 'PINGPONG' });
        }
        this.socket!.pong(raw);
        return;
      }
      const trKey = typeof message.header?.tr_key === 'string' ? message.header.tr_key : '';
      const validPriceSymbol = this.autopilotCodes.size
        ? this.autopilotCodes.has(trKey)
        : this.morningCodes.size
          ? this.morningCodes.has(trKey)
          : this.state.code === trKey;
      const expectedSymbolAcks = this.autopilotCodes.size
        ? this.autopilotCodes.size
        : Math.max(1, this.morningCodes.size);
      if (
        String(message.body?.msg1 ?? '').startsWith('UNSUB') ||
        (tr !== PRICE && tr !== NOTICE) ||
        message.body?.rt_cd !== '0' ||
        (tr === PRICE ? !validPriceSymbol : trKey !== this.config!.htsId)
      ) {
        throw new WsContractError('unexpected_ack', { tr: safeTr });
      }
      if (this.acknowledgements.has(tr)) {
        throw new WsContractError('duplicate_ack', { tr: safeTr });
      }
      if (tr === PRICE) {
        if (this.symbolAcks.has(trKey)) {
          throw new WsContractError('duplicate_ack', { tr: 'H0STCNT0' });
        }
        this.symbolAcks.add(trKey);
        if (this.symbolAcks.size < expectedSymbolAcks) return;
      }
      if (tr === NOTICE) {
        const key = message.body?.output?.key;
        const iv = message.body?.output?.iv;
        if (
          typeof key !== 'string' ||
          typeof iv !== 'string' ||
          Buffer.byteLength(key) !== 32 ||
          Buffer.byteLength(iv) !== 16
        ) {
          throw new WsContractError('invalid_ack_key', { tr: 'H0STCNI9' });
        }
        this.key = Buffer.from(key);
        this.iv = Buffer.from(iv);
      }
      this.acknowledgements.add(tr);
      if (this.acknowledgements.size === 2) {
        this.invalidate('구독 확인 · REST 계좌·주문 대조 필요');
        this.event('KIS 실시간 구독 확인', this.state.message, 'info');
        void this.autoReconcile();
      }
      return;
    }

    const parts = raw.split('|');
    if (parts.length !== 4) {
      throw new WsContractError('invalid_pipe_header');
    }
    const [encryptedRaw, trRaw, countRaw, payloadRaw] = parts;
    const encrypted = encryptedRaw.trim();
    const tr = trRaw.trim();
    const safeTr = sanitizeWsTr(tr);
    const countText = countRaw.trim();
    if (!/^\d{1,4}$/.test(countText)) {
      throw new WsContractError('invalid_count', { tr: safeTr });
    }
    const count = Number(countText);
    if (!Number.isSafeInteger(count) || count < 1 || count > 100) {
      throw new WsContractError('invalid_count', { tr: safeTr, count });
    }
    if (!(this.acknowledgements.has(tr) || (tr === PRICE && this.symbolAcks.size > 0))) {
      throw new WsContractError('unexpected_tr', { tr: safeTr, count });
    }

    if (tr === PRICE) {
      if (encrypted !== '0') {
        throw new WsContractError('unexpected_tr', { tr: 'H0STCNT0', count });
      }
      const fields = payloadRaw.split('^');
      if (fields.length !== count * 47) {
        throw new WsContractError('invalid_field_width', {
          tr: 'H0STCNT0',
          count,
          fieldsLen: fields.length,
        });
      }
      for (let offset = 0; offset < fields.length; offset += 47) {
        this.quote(fields.slice(offset, offset + 47));
      }
      return;
    }

    if (tr !== NOTICE) {
      throw new WsContractError('unexpected_tr', { tr: safeTr, count });
    }
    if (encrypted !== '1' || !this.key || !this.iv) {
      throw new WsContractError('unencrypted_notice', { tr: 'H0STCNI9', count });
    }
    const cleanPayload = payloadRaw.trim();
    if (
      cleanPayload.length === 0 ||
      cleanPayload.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(cleanPayload)
    ) {
      throw new WsContractError('invalid_base64', { tr: 'H0STCNI9', count });
    }
    let plain: string;
    try {
      const decipher = createDecipheriv('aes-256-cbc', this.key, this.iv);
      plain = Buffer.concat([
        decipher.update(Buffer.from(cleanPayload, 'base64')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new WsContractError('decrypt_failed', { tr: 'H0STCNI9', count });
    }

    const fields = plain.trimEnd().split('^');
    if (
      count >= 2 &&
      fields.length % count === 1 &&
      fields.at(-1) === '' &&
      (fields.length - 1) / count >= 23 &&
      (fields.length - 1) / count <= 26
    ) {
      fields.pop();
    }
    if (fields.length % count !== 0) {
      throw new WsContractError('invalid_field_width', {
        tr: 'H0STCNI9',
        count,
        fieldsLen: fields.length,
      });
    }
    const width = fields.length / count;
    if (width < 23 || width > 26) {
      throw new WsContractError('invalid_field_width', {
        tr: 'H0STCNI9',
        count,
        fieldsLen: fields.length,
      });
    }

    // 1단계(순수 검증): 0..count-1 전 레코드를 먼저 검증·정규화(단 1건이라도 위반 시 부작용 0건으로 전체 거부)
    const parsedFingerprints: string[] = [];
    for (let offset = 0; offset < fields.length; offset += width) {
      const row = fields.slice(offset, offset + width);
      const orderNo = (row[2] ?? '').trim();
      if (!/^\d{1,12}$/.test(orderNo)) {
        throw new WsContractError('invalid_notice_record', {
          tr: 'H0STCNI9',
          count,
          fieldsLen: fields.length,
        });
      }
      const rawSymbol = (row[8] ?? '').trim();
      const normalizedSymbol =
        rawSymbol.length === 7 &&
        (rawSymbol[0] === 'A' || rawSymbol[0] === 'Q' || rawSymbol[0] === 'J')
          ? rawSymbol.slice(1)
          : rawSymbol;
      if (!/^[0-9A-Z]{6}$/.test(normalizedSymbol)) {
        throw new WsContractError('invalid_notice_record', {
          tr: 'H0STCNI9',
          count,
          fieldsLen: fields.length,
        });
      }
      const noticeKind = (row[13] ?? '').trim();
      if (noticeKind !== '1' && noticeKind !== '2') {
        throw new WsContractError('invalid_notice_record', {
          tr: 'H0STCNI9',
          count,
          fieldsLen: fields.length,
        });
      }
      const normalizedRow = row.map((v) => v.trim());
      normalizedRow[2] = orderNo;
      normalizedRow[8] = normalizedSymbol;
      normalizedRow[13] = noticeKind;
      const fingerprint = createHash('sha256').update(normalizedRow.join('^')).digest('hex');
      parsedFingerprints.push(fingerprint);
    }

    // 2단계(원자 커밋): 중복 해시 제거 후 신규 레코드가 1건 이상일 때만 프레임당 1회 커밋
    const newFingerprints: string[] = [];
    const batchSeen = new Set<string>();
    for (const fp of parsedFingerprints) {
      if (this.seen.has(fp) || batchSeen.has(fp)) continue;
      batchSeen.add(fp);
      newFingerprints.push(fp);
    }
    if (newFingerprints.length === 0) return;

    for (const fp of newFingerprints) {
      if (this.seen.size >= 1000) {
        this.seen.delete(this.seen.values().next().value!);
      }
      this.seen.add(fp);
    }
    this.state.lastNoticeAt = new Date(this.now()).toISOString();
    this.event(
      'KIS 체결통보 수신',
      '접수·체결 통보를 수신했습니다. 원장 수량은 REST 대조로 확인하세요.',
      'info',
    );
    this.invalidate('체결통보 수신 · 수량 확정은 REST 대조 필요');
    this.noticeRevision += 1;
    const reconcilePromise = this.autoReconcile();
    if (this.owner === 'autopilot') {
      this.autopilotHooks?.onNotice?.(reconcilePromise);
    }
  }
  private quote(row: string[]) {
    if (
      !this.symbolAcks.has(row[0]) ||
      !/^\d{8}$/.test(row[33]) ||
      !/^\d{6}$/.test(row[1]) ||
      !/^\d+$/.test(row[2]) ||
      !/^\d+$/.test(row[13])
    ) {
      throw new WsContractError('invalid_quote_record', {
        tr: 'H0STCNT0',
        count: 1,
        fieldsLen: row.length,
      });
    }
    const date = `${row[33].slice(0, 4)}-${row[33].slice(4, 6)}-${row[33].slice(6)}`;
    const time = Date.parse(`${date}T${row[1].slice(0, 2)}:${row[1].slice(2, 4)}:${row[1].slice(4)}+09:00`);
    const receivedAtMs = this.now();
    const price = Number(row[2]), volume = Number(row[13]), age = receivedAtMs - time;
    if (!Number.isSafeInteger(price) || price <= 0 || !Number.isSafeInteger(volume) || !Number.isFinite(time)) {
      throw new WsContractError('invalid_quote_record', {
        tr: 'H0STCNT0',
        count: 1,
        fieldsLen: row.length,
      });
    }
    const configured = this.paper.timingPolicy && sessionBounds(date, this.paper.timingPolicy.session, this.effectiveNoticeFor(date));
    if (configured && (time < configured.start || time >= configured.end)) return;
    if (time < Date.parse(`${this.config!.session.date}T${this.config!.session.open}:00+09:00`)) return;
    if (!this.sessionOpen() || date !== this.config!.session.date || age < 0 || age > (this.paper.timingPolicy?.quoteSeconds ?? 5) * 1000) return;
    const before=this.ticks.get(row[0]);
    if(before && (time<before.time || volume<before.volume || (volume===before.volume && row[35]!=='Y'))) return;
    this.ticks.set(row[0],{time,volume,price,stopped:row[35]==='Y'});
    this.captureMicrostructureTick(row);
    if (this.owner === 'autopilot' && this.autopilotCodes.has(row[0])) {
      if (row[0] === this.state.code) {
        this.quoteTime = time;
        this.volume = volume;
        this.stopped = row[35] === 'Y';
        if (!this.stopped) {
          this.state.price = price;
          this.state.lastQuoteAt = new Date(time).toISOString();
        }
      }
      this.autopilotHooks?.onTick?.({
        code: row[0],
        price,
        volume,
        time,
        receivedAtMs,
        seq: ++this.wsTickSeq,
        event: `${row[33]}:${volume}`,
        stopped: row[35] === 'Y',
        generation: this.generation,
        revision: this.revision,
        reconciledRevision: this.reconciledRevision,
      });
      return;
    }
    if(this.morningCodes.size && !before?.stopped && row[35]!=='Y') void this.evaluateMorning(row[0],row[33]+':'+volume,price,before?.price??Infinity).catch(()=>{this.morningArmed=false;});
    if(row[0]!==this.state.code) return;
    if (row[35] === 'Y') { this.quoteTime = time; this.volume = volume; this.stopped = true; return; }
    if (volume === this.volume) return;
    this.stopped = false;
    this.quoteTime = time; this.volume = volume; this.state.price = price; this.state.lastQuoteAt = new Date(time).toISOString();
    this.history.push(price); this.history = this.history.slice(-500);
    void this.evaluateStrategies(`${row[33]}:${volume}`).catch(() => {
      this.detach(); this.quoteTime = 0; this.state.phase = 'error'; this.state.message = '전략 평가 저장 실패 · 신규 주문 차단 · 서버 점검 필요';
      try { this.pauseStrategies(); } catch { /* The in-memory guard remains closed if storage is unavailable. */ }
    });
  }
  private captureMicrostructureTick(row: readonly string[]): void {
    try {
      if (!this.microstructureAggregator && !this.microstructureTickObserver) return;
      const parsed = parseH0stcnt0MicrostructureTick(row);
      if (!parsed) return;
      if (this.microstructureAggregator) {
        this.microstructureAggregator.recordTick(parsed, this.config?.session.open);
      }
      this.microstructureTickObserver?.(parsed);
    } catch {
      // 미시구조 파싱·집계·관측 콜백 오류는 라이브 WS·주문·자율매매 경로로 절대 전파하지 않는다.
    }
  }
  private async reconcileInternal(): Promise<
    | { ok: true; refreshed: RealtimeRefreshResult }
    | { ok: false; kind: 'stale_revision' | 'error'; error: Error }
  > {
    if (this.acknowledgements.size !== 2 || !this.isSocketOpen()) {
      return {
        ok: false,
        kind: 'error',
        error: new Error('실시간 구독 확인 후 대조하세요.'),
      };
    }
    const generation = this.generation;
    const revision = this.revision;
    this.state.phase = 'reconciling';
    try {
      const result = await this.paper.refresh(true);
      if (generation !== this.generation || !this.isSocketOpen()) {
        return {
          ok: false,
          kind: 'error',
          error: new Error('실시간 대조를 완료하지 못했습니다. 신규 주문 차단을 유지합니다.'),
        };
      }
      if (result.orders.some((o) => ['unknown', 'sending'].includes(o.status))) {
        if (revision === this.revision) {
          this.invalidate('REST 대조 실패 또는 대조 중 통보 수신 · 다시 대조 필요');
          try {
            this.pauseStrategies();
          } catch {
            /* SQLITE_BUSY 등 저장소 예외 시에도 리비전 불일치 기반 주문 차단(invalidate)은 유지된다. */
          }
        }
        return {
          ok: false,
          kind: 'error',
          error: new Error('실시간 대조를 완료하지 못했습니다. 신규 주문 차단을 유지합니다.'),
        };
      }
      if (revision !== this.revision) {
        return {
          ok: false,
          kind: 'stale_revision',
          error: new Error('실시간 대조를 완료하지 못했습니다. 신규 주문 차단을 유지합니다.'),
        };
      }
      this.reconciledRevision = revision;
      this.state.reconciledAt = new Date(this.now()).toISOString();
      this.state.phase = 'ready';
      this.state.message = 'REST 대조 완료 · 신선한 시세에서만 주문 허용';
      this.event(
        'KIS 실시간 REST 대조 완료',
        '대조를 확인했습니다. 전략은 자동 재개하지 않습니다.',
        'info',
      );
      return { ok: true, refreshed: result };
    } catch {
      if (generation === this.generation && revision === this.revision) {
        this.invalidate('REST 대조 실패 또는 대조 중 통보 수신 · 다시 대조 필요');
        try {
          this.pauseStrategies();
        } catch {
          /* SQLITE_BUSY 등 저장소 예외 시에도 리비전 불일치 기반 주문 차단(invalidate)은 유지된다. */
        }
      }
      return {
        ok: false,
        kind: 'error',
        error: new Error('실시간 대조를 완료하지 못했습니다. 신규 주문 차단을 유지합니다.'),
      };
    }
  }

  async reconcile() {
    const res = await this.reconcileInternal();
    if (!res.ok) {
      throw res.error;
    }
  }
  private assertReady(code: string) {
    if (code !== this.state.code || !this.status().ordersAllowed) throw new KisNotSent('실시간 구독·시세·거래시간·REST 대조를 확인하기 전 신규 주문을 차단합니다.');
  }
  setStrategyActive(id: string, active: boolean) {
    if (active && this.isAutopilotActive()) {
      throw new Error('자율 모의매매가 가동 중일 때는 개별 KIS 전략을 시작할 수 없습니다.');
    }
    try { this.store.update(state => {
      const strategy = state.strategies.find(s => s.id === id && s.environment === 'kis-paper');
      if (!strategy) throw new Error('KIS 전략을 찾지 못했습니다.');
      if (active) { assertRealtimeRule(strategy.rule, strategy.overlay, strategy.slow); this.assertReady(strategy.code); this.paper.checkStrategyStart(strategy); }
      if (strategy.active === active) return;
      strategy.active = active; strategy.run = (strategy.run ?? 0) + 1;
      if (active) {
        const event = `${this.config!.session.date.replaceAll('-', '')}:${this.volume}`;
        if (!strategy.lastEvent || strategy.lastEvent.split(':')[0] < event.split(':')[0] || (strategy.lastEvent.split(':')[0] === event.split(':')[0] && Number(strategy.lastEvent.split(':')[1]) < this.volume)) strategy.lastEvent = event;
      }
      record(state, active ? 'KIS 전략 시작' : 'KIS 전략 정지', `${strategy.name} · revision ${strategy.revision ?? 1} · 접수 주문은 별도 대조하세요.`, 'info', { environment: 'kis-paper', target: 'strategies' });
    }); } catch (error) {
      if (!active && !this.isAutopilotActive()) {
        try { this.stop(); } catch { /* 원래 예외 보존 */ }
      }
      throw error;
    }
  }
  private pauseStrategies() {
    if (!this.store.read().strategies.some(s => s.environment === 'kis-paper' && s.active)) return;
    this.store.update(state => {
      for (const strategy of state.strategies) if (strategy.environment === 'kis-paper' && strategy.active) {
        strategy.active = false; strategy.run = (strategy.run ?? 0) + 1;
      }
      record(state, 'KIS 전략 정지', '실시간 중단 · 대조 후 개별 시작 필요', 'warning', { environment: 'kis-paper', target: 'strategies' });
    });
  }
  private dailyDecision(strategy: Strategy, day: string, event: string): Pick<StrategyEvaluation, 'signal' | 'reason'> & { signalBarDate?: string } {
    const orders = this.store.paperOrdersAll().filter(o => o.code === strategy.code);
    const revision = strategy.revision ?? 1;
    if (orders.some(o => o.tradeDate === day && o.strategy?.id === strategy.id && o.strategy.revision === revision && o.status !== 'rejected')
      || strategy.evaluations?.some(e => e.revision === revision && e.event === event && ['sending','accepted','unknown'].includes(e.status)))
      return { signal: 'hold' as const, reason: '당일 확정 일봉 신호 이미 집행됨' };
    const run = this.store.dailyRuns().filter(r => eligibleDailyRun(r, strategy.code)).sort((a,b) => b.startedAt.localeCompare(a.startedAt))[0];
    // daily_bars has a unique (run_id,date) key and dailyBars reads ORDER BY date.
    const bars = run ? this.store.dailyBars(run.id).filter(b => b.date < day) : [];
    const rule = normalizeRule(strategy.rule, strategy.fast, strategy.slow);
    const minimum = warmup(rule, strategy.overlay);
    if (bars.length < minimum) return { signal: 'hold' as const, reason: '확정 일봉 준비 봉 부족' };
    const first = bars[0].date, last = bars.at(-1)!.date;
    const unverified = { signal: 'hold' as const, reason: '직전 거래일 확정 일봉 미확인' };
    if (!isKrxTradingDay(day) || !isCalendarSnapshotFresh(Number(first.slice(0,4)))) return unverified;
    const calendar = verifyCalendar(first, addDays(day, -1), bars, d => this.historicalNoticeFor(d, day));
    if (!calendar.verified || calendar.dates.length !== bars.length || last !== calendar.dates.at(-1)) return unverified;
    if (orders.some(o => o.status !== 'rejected' && o.strategy?.id === strategy.id && o.strategy.revision === revision
      && o.strategy.signalBarDate === last))
      return { signal: 'hold', reason: '동일 확정 일봉 신호 이미 집행됨' };
    const holding = dailyHolding(this.store, orders, bars, minimum, strategy.overlay);
    const decision = evaluateClose(bars, rule, holding, strategy.overlay);
    if (holding && holding.entryPrice === undefined && rule.kind === 'disparity_reversion' && decision.signal !== 'sell')
      return { signal: 'hold' as const, reason: '대조된 매수 체결금액 부족' };
    return { ...decision, signalBarDate: last };
  }

  private async evaluateStrategies(event: string) {
    if (!this.store.read().strategies.some(s => s.active && s.environment === 'kis-paper' && s.code === this.state.code)) return;
    const jobs: { id: string; revision: number; event: string; signalBarDate?: string; input: PaperOrderInput; check: (minimumWaitMs?: number) => void }[] = [];
    const prices = [...this.history], price = this.state.price!, code = this.state.code!;
    this.store.update(state => {
      for (const strategy of state.strategies) {
        if (!strategy.active || strategy.environment !== 'kis-paper' || strategy.code !== code) continue;
        if (strategy.lastEvent && (strategy.lastEvent.split(':')[0] > event.split(':')[0] || (strategy.lastEvent.split(':')[0] === event.split(':')[0] && Number(strategy.lastEvent.split(':')[1]) >= this.volume))) continue;
        strategy.lastEvent = event;
        const basic = isBasicRealtimeSma(strategy.rule, strategy.overlay, strategy.slow);
        const day = basic ? '' : this.config!.session.date.replaceAll('-', '');
        const sourceEvent = basic ? event : day + ':daily';
        const evaluation: StrategyEvaluation = { event: sourceEvent, at: new Date(this.now()).toISOString(),
          revision: strategy.revision ?? 1, signal: 'hold', status: 'hold', reason: '' };
        const run = strategy.run ?? 0;
        try {
          const decision = basic
            ? { signal: signal(prices, strategy.fast, strategy.slow), reason: prices.length < strategy.slow + 1 ? '표본 부족' : '교차 없음' }
            : this.dailyDecision(strategy, day, sourceEvent);
          const direction = decision.signal;
          evaluation.signal = direction;
          evaluation.reason = decision.reason;
          if (basic && direction === 'hold') this.orderGuard(code);
          if (direction !== 'hold') {
            const ready = this.orderGuard(code);
            if (strategy.evaluations?.some(e => e.status === 'sending')) throw new KisNotSent('이전 전략 주문 검사 중 · 이번 신호는 재전송하지 않습니다.');
            const market = this.paper.strategyOrderType === 'market';
            const input = configuredPaperOrderInput.parse({ code, price: market ? 0 : price, ...(market && {orderType:'market'}),
              qty: strategy.qty, side: direction, requestId: randomUUID() });
            evaluation.status = 'sending'; evaluation.reason = basic ? '공통 승인·위험 검사 대기' : decision.reason; evaluation.requestId = input.requestId;
            jobs.push({ id: strategy.id, revision: strategy.revision ?? 1, event: sourceEvent, signalBarDate: decision.signalBarDate, input, check: minimumWaitMs => {
              ready(minimumWaitMs);
              const current = this.store.read().strategies.find(s => s.id === strategy.id);
              if (!current?.active || (current.run ?? 0) !== run || current.revision !== strategy.revision) throw new KisNotSent('전략 정지 또는 실행 변경으로 전송을 차단했습니다.');
            } });
          }
        } catch (error) { evaluation.status = 'blocked'; evaluation.reason = error instanceof Error ? error.message : '평가 차단'; }
        strategy.lastSignal = evaluation.signal;
        const evaluations = [evaluation, ...(strategy.evaluations ?? [])];
        let remaining = 100 - evaluations.filter(e => e.status === 'sending').length;
        strategy.evaluations = evaluations.filter(e => e.status === 'sending' || remaining-- > 0);
      }
    });
    for (const job of jobs) {
      let result: Partial<StrategyEvaluation>;
      try {
        const source = { id: job.id, revision: job.revision, event: job.event, signal: job.input.side,
          ...(job.signalBarDate && { signalBarDate: job.signalBarDate }) };
        const order = await this.paper.submit(job.input, job.check, source);
        result = { status: order.status === 'accepted' ? 'accepted' : order.status === 'rejected' ? 'rejected' : 'unknown', reason: order.message, brokerId: order.brokerId };
      } catch (error) { result = { status: 'blocked', reason: error instanceof Error ? error.message : '공통 주문 검사 실패' }; }
      this.store.update(state => {
        const strategy = state.strategies.find(s => s.id === job.id)!;
        const evaluation = strategy.evaluations?.find(e => e.requestId === job.input.requestId);
        if (evaluation) {
          if (job.event.endsWith(':daily')) result.reason = evaluation.reason + ' · ' + result.reason;
          Object.assign(evaluation, result);
        }
        if (strategy.active && (result.status === 'unknown' || this.paper.budgetExhausted() || this.paper.contractExpired())) {
          strategy.active = false;
          strategy.run = (strategy.run ?? 0) + 1;
        }
        record(state, result.status === 'accepted' ? 'KIS 전략 주문 접수' : 'KIS 전략 주문 차단', `${strategy.name} · revision ${strategy.revision ?? 1} · ${result.reason}`, result.status === 'accepted' ? 'info' : 'warning', { environment: 'kis-paper', target: 'strategies', requestId: job.input.requestId });
      });
    }
  }
  async submitSignal(input: Pick<OrderInput, 'requestId' | 'qty'> & { fast: number; slow: number }) {
    this.assertReady(this.state.code!);
    if (!Number.isInteger(input.fast) || !Number.isInteger(input.slow) || input.fast < 1 || input.slow <= input.fast || input.slow > 499) throw new Error('전략 기간을 확인하세요.');
    const validated = limitOrderInput.pick({ requestId: true, qty: true }).parse({ requestId: input.requestId, qty: input.qty });
    if (this.volume <= this.consumed) return null;
    this.consumed = this.volume;
    const side = signal(this.history, input.fast, input.slow);
    if (side === 'hold') return null;
    return this.paper.submit(limitOrderInput.parse({ ...validated, code: this.state.code!, price: this.state.price!, side }), this.orderGuard(this.state.code!));
  }
}
