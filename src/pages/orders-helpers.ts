import {
  auditTimelineResponseSchema,
  averageFillPrice,
  calcDemoFee,
  calcKrStockTax,
  type AuditTimelineEntry,
  type PaperLedger,
} from '../../shared/contracts.ts';
import { initialState } from '../../shared/fixtures.ts';
import { orderStatus, won, type DataStatus, type Instrument, type Order, type State } from '../../shared/model.ts';
import {
  computeTradeRoundTrips,
  inferPerformanceAssetKind,
  normalizeIsoDay,
  toKstIsoDay,
  type PerformanceSeedLot,
  type PerformanceTradeEvent,
  type TradeRoundTrip,
} from '../../shared/performance.ts';
import {
  KST_OFFSET_MS,
  escapeCsvCell,
  formatServerFileStamp,
  getValidServerNow,
  parseIsoMs,
} from './paper-helpers.ts';
import { isEditableShortcutTarget } from './trade-helpers.ts';

export { escapeCsvCell, formatServerFileStamp, getValidServerNow, isEditableShortcutTarget };

/** `/orders` 원장 보기 축 식별자. */
export type OrderView = 'kis' | 'history' | 'demo';
export type OrderSideFilter = 'all' | 'buy' | 'sell';
export type OrderSourceFilter = 'all' | 'manual' | 'strategy' | 'autopilot' | 'morning';
export type OrderTypeFilter = 'all' | 'limit' | 'market';
export type OrderPeriodFilter = 'all' | 'today' | '7d' | '30d';
export type OrderSortKey = 'default' | 'newest' | 'oldest' | 'amount-desc' | 'qty-desc' | 'code-asc';
export type PageSizeOption = '20' | '50' | 'all';
export type OrderSnapshotState = 'live' | 'stale' | 'partial' | 'unobserved';
export type ResolvedKisOrigin = 'morning' | 'strategy' | 'autopilot' | 'manual' | 'unknown';
export type LedgerOrder = PaperLedger['orders'][number];

export const DEMO_STATUS_FILTERS: readonly [string, string][] = [
  ['all', '전체'],
  ['pending', '미체결'],
  ['filled', '체결'],
  ['cancelled', '취소'],
];

export const KIS_STATUS_FILTERS: readonly [string, string][] = [
  ['all', '전체'],
  ['sending', '전송 중'],
  ['accepted', '미체결'],
  ['partial', '부분체결'],
  ['filled', '체결'],
  ['cancelled', '취소'],
  ['unknown', '불명'],
  ['rejected', '거부'],
];

export const PAPER_STATUS_LABELS: Record<LedgerOrder['status'], string> = {
  sending: '전송 중',
  accepted: '접수 · 미체결',
  unknown: '응답 불명 · 대조 필요',
  rejected: '거부 · 미접수',
  partial: '부분체결',
  filled: '체결',
  cancelled: '취소',
};

export const PAPER_AUDIT_BEFORE_STATUS_LABELS: Record<
  NonNullable<AuditTimelineEntry['before']>,
  string
> = {
  ...PAPER_STATUS_LABELS,
  unacknowledged: '미확인 외부 주문',
  pending_match: '복구 매칭 유예',
  acknowledged: '외부 주문 확인됨',
};

export const AUDIT_ACTOR_LABELS: Record<AuditTimelineEntry['actor'], string> = {
  system: '시스템',
  'local-user': '로컬 사용자',
};

export const AUDIT_ACTION_LABELS: Record<AuditTimelineEntry['action'], string> = {
  sending: '주문 전송 시작',
  response: '주문 응답 기록',
  reconcile: 'KIS 원장 대조',
  reconcile_contradiction: '종결 주문 사후 모순 경보',
  'buy-halt-clear': '체결 모순 매수 잠금 해제',
  'owner-reanchor': '포지션 소유자 실잔고 재정렬',
  foreign_order: '외부 주문 감지 경보',
  'foreign-order-acknowledge': '외부 주문 개별 확인 해제',
  restart: '서버 재시작 감지',
  'recovery-inspect': '불명 복구 후보 조회',
  'recovery-confirm': '불명 복구 연결 확정',
  'cancel-attempt': '한정 잔량 취소 시도',
  'cancel-response': '한정 잔량 취소 응답',
};

export const ORDER_ORIGIN_LABELS: Record<ResolvedKisOrigin, string> = {
  morning: '장전 포트폴리오',
  strategy: '전략 주문',
  autopilot: '전략 자동(자율)',
  manual: '수동·일반 모의 주문',
  unknown: '출처 미확인',
};

export const SNAPSHOT_STATE_LABELS: Record<OrderSnapshotState, string> = {
  live: '로컬 원장 읽기 완료',
  stale: '이전 스냅샷',
  partial: '일부 누락',
  unobserved: '미확인',
};

export const ORDER_PERIOD_LABELS: Record<OrderPeriodFilter, string> = {
  all: '전체 기간',
  today: '오늘 (KST)',
  '7d': '최근 7일',
  '30d': '최근 30일',
};

/** 환경과 스냅샷 상태에 맞는 정직한 상태 라벨을 반환한다. */
export function getSnapshotStateLabel(view: OrderView, state: OrderSnapshotState): string {
  if (state === 'live') return view === 'demo' ? '최신' : '로컬 원장 읽기 완료';
  return SNAPSHOT_STATE_LABELS[state];
}

/**
 * KIS 원장(현재·지난 실행)의 스냅샷 상태를 판정한다.
 * 서버 연결이 단절(`available === false`)되거나 재조회가 실패하면 반드시 `'stale'`로 구분한다.
 */
export function resolveKisSnapshotState(input: {
  hasOrders: boolean;
  ledgerPhase: 'loading' | 'ready' | 'error';
  available: boolean;
  isHistory: boolean;
  unavailableCount: number;
}): OrderSnapshotState {
  if (!input.hasOrders) return 'unobserved';
  if (!input.available || input.ledgerPhase !== 'ready') return 'stale';
  if (input.isHistory && input.unavailableCount > 0) return 'partial';
  return 'live';
}

/** 기간 필터가 선택됐으나 기준 KST 날짜(`serverNow`)를 확인할 수 없는 상태인지 판정한다. */
export function isPeriodFilterUnavailable(period: OrderPeriodFilter, referenceKstDate: string | null): boolean {
  return period !== 'all' && (!referenceKstDate || !/^\d{8}$/.test(referenceKstDate));
}

export type PeriodFilterState = 'inactive' | 'ready' | 'reobserving' | 'unavailable';

export interface PeriodFilterResolution {
  state: PeriodFilterState;
  effectiveReferenceKstDate: string | null;
  unavailable: boolean;
  reobserving: boolean;
}

/**
 * KST 기간 필터의 검증 상태와 유효 기준일을 결정한다.
 * - 탭 복귀 등 일시 재관측(`statusPhase === 'loading'`) 구간에 직전 검증 기준일이 있으면
 *   표 DOM·`<details>`·키보드 포커스를 보존하되 재확인 배지·`aria-busy`·내보내기/변경 잠금을 유지하는 `reobserving`을 반환한다.
 * - 재관측 실패·시각 불일치/만료·최초 미확인 등 `loading`이 아니거나 직전 검증 기준일이 없으면 즉시 Fail-Closed `unavailable`로 차단한다.
 */
export function resolvePeriodFilterState(input: {
  period: OrderPeriodFilter;
  referenceKstDate: string | null;
  lastVerifiedKstDate: string | null;
  statusPhase: DataStatus['phase'];
}): PeriodFilterResolution {
  const validCurrent = input.referenceKstDate && /^\d{8}$/.test(input.referenceKstDate)
    ? input.referenceKstDate
    : null;
  const validPrior = input.lastVerifiedKstDate && /^\d{8}$/.test(input.lastVerifiedKstDate)
    ? input.lastVerifiedKstDate
    : null;

  if (input.period === 'all') {
    return {
      state: 'inactive',
      effectiveReferenceKstDate: validCurrent,
      unavailable: false,
      reobserving: false,
    };
  }
  if (validCurrent) {
    return {
      state: 'ready',
      effectiveReferenceKstDate: validCurrent,
      unavailable: false,
      reobserving: false,
    };
  }
  if (input.statusPhase === 'loading' && validPrior) {
    return {
      state: 'reobserving',
      effectiveReferenceKstDate: validPrior,
      unavailable: false,
      reobserving: true,
    };
  }
  return {
    state: 'unavailable',
    effectiveReferenceKstDate: null,
    unavailable: true,
    reobserving: false,
  };
}

export type RefreshStateOutcome = 'ok' | 'restarted' | 'failed' | 'ignored';
export type SyncAfterActionOutcome = 'ok' | 'restarted' | 'failed';

/** 변경 요청 후속 상태 재조회(추월 경합 포함)의 전체 대기 상한(ms). */
export const SYNC_AFTER_ACTION_TIMEOUT_MS = 15_000;

export interface RefreshTrackerState {
  appliedSeq: number;
  appliedOutcome: SyncAfterActionOutcome | null;
  inFlight: Map<number, Promise<RefreshStateOutcome>>;
}

export type SyncTimeoutHandle = ReturnType<typeof setTimeout> | number;

export interface RunSyncAfterActionDeps {
  getIssuedSeq: () => number;
  tracker: RefreshTrackerState;
  refreshState: (signal: AbortSignal) => Promise<RefreshStateOutcome>;
  timeoutMs?: number;
  maxFollowUpWaits?: number;
  scheduleTimeout?: (cb: () => void, ms: number) => SyncTimeoutHandle;
  cancelTimeout?: (id: SyncTimeoutHandle) => void;
}

/**
 * 변경 요청 직후 상태 재조회 및 후속 추월 GET 대기를 최대 3회·총량 타임아웃 상한(기본 15초)으로 제어한다.
 * 총량 상한 초과 시 자체 재조회 요청을 즉시 abort하고 타이머를 정리한 뒤 fail-closed `'failed'`를 반환한다.
 */
export async function runSyncStateAfterAction(
  deps: RunSyncAfterActionDeps,
): Promise<SyncAfterActionOutcome> {
  const timeoutMs = deps.timeoutMs ?? SYNC_AFTER_ACTION_TIMEOUT_MS;
  const maxFollowUpWaits = deps.maxFollowUpWaits ?? 3;
  const schedule = deps.scheduleTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const cancel = deps.cancelTimeout ?? (id => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>));

  const minSeq = deps.getIssuedSeq() + 1;
  const controller = new AbortController();
  let timedOut = false;
  let timerId: SyncTimeoutHandle | undefined;

  const timeoutPromise = new Promise<'timeout'>(resolve => {
    timerId = schedule(() => {
      timedOut = true;
      controller.abort();
      resolve('timeout');
    }, timeoutMs);
  });

  const raceWithBudget = <T,>(promise: Promise<T>): Promise<T | 'timeout'> => {
    if (timedOut) return Promise.resolve('timeout');
    return Promise.race([promise, timeoutPromise]);
  };

  try {
    const initial = await raceWithBudget(deps.refreshState(controller.signal));
    if (initial === 'timeout' || timedOut) return 'failed';
    if (initial === 'ok' || initial === 'restarted') return initial;

    // 추월 선행 GET(appliedSeq >= minSeq)이 이미 최신 상태를 성공적으로 반영 완료했다면 후속 정기 폴링까지 추가 대기하지 않는다.
    const settledSuccess = (): 'ok' | 'restarted' | null => {
      if (
        deps.tracker.appliedSeq >= minSeq
        && (deps.tracker.appliedOutcome === 'ok' || deps.tracker.appliedOutcome === 'restarted')
      ) {
        return deps.tracker.appliedOutcome;
      }
      return null;
    };
    const earlySuccess = settledSuccess();
    if (earlySuccess !== null) return earlySuccess;

    let lastWaitedSeq = minSeq;
    // 연쇄 추월·폴링 중첩 시 무한 대기를 막기 위해 후속 inFlight 대기는 최대 3회 및 전체 상한(15초)으로 제한한다.
    for (let attempt = 0; attempt < maxFollowUpWaits; attempt++) {
      if (timedOut) return 'failed';
      const loopSuccess = settledSuccess();
      if (loopSuccess !== null) return loopSuccess;
      let latestPendingSeq = -1;
      let latestPending: Promise<RefreshStateOutcome> | null = null;
      for (const [seq, promise] of deps.tracker.inFlight.entries()) {
        if (seq > lastWaitedSeq && seq > deps.tracker.appliedSeq && seq > latestPendingSeq) {
          latestPendingSeq = seq;
          latestPending = promise;
        }
      }
      if (!latestPending) break;
      lastWaitedSeq = latestPendingSeq;
      const latestOutcome = await raceWithBudget(latestPending);
      if (latestOutcome === 'timeout' || timedOut) return 'failed';
      if (
        (latestOutcome === 'ok' || latestOutcome === 'restarted')
        && deps.tracker.appliedSeq === latestPendingSeq
      ) {
        break;
      }
    }

    if (timedOut) return 'failed';
    // 루프 종료(조기 break 또는 최대 3회 후속 대기 완료) 시 minSeq 이후 마지막 적용 결과를 반환하고, 적용 기록이 없으면 fail-closed로 'failed'를 반환한다.
    if (deps.tracker.appliedSeq >= minSeq && deps.tracker.appliedOutcome !== null) {
      return deps.tracker.appliedOutcome;
    }
    return 'failed';
  } finally {
    if (timerId !== undefined) cancel(timerId);
  }
}

/**
 * URL `view` 쿼리를 정규화한다.
 * 누락되거나 알 수 없는 값은 기본값인 KIS 모의 현재 원장(`'kis'`)으로 해석한다.
 */
export function parseOrderView(raw: string | null | undefined): OrderView {
  if (raw === 'demo' || raw === 'history' || raw === 'kis') return raw;
  return 'kis';
}

/** URL 검색 문자열 또는 `URLSearchParams`에서 주문 화면 환경을 해석한다. */
export function parseOrderViewFromSearch(search: string | URLSearchParams): OrderView {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  return parseOrderView(params.get('view'));
}

/** 환경별 허용 목록으로 상태 필터 값을 검증하고 잘못된 값은 `'all'`로 되돌린다. */
export function parseOrderStatus(view: OrderView, raw: string | null | undefined): string {
  const allowed = view === 'demo' ? DEMO_STATUS_FILTERS : KIS_STATUS_FILTERS;
  return allowed.find(([id]) => id === raw)?.[0] ?? 'all';
}

/**
 * `/orders` URL 쿼리를 직렬화한다.
 * DEMO 선택 시에도 `view=demo`를 항상 명시하고 검색어는 절대 URL에 넣지 않는다.
 */
export function buildOrdersSearchParams(
  current: URLSearchParams,
  view: OrderView,
  status: string,
): URLSearchParams {
  const next = new URLSearchParams(current);
  next.set('view', view);
  const validStatus = parseOrderStatus(view, status);
  if (validStatus === 'all') next.delete('status');
  else next.set('status', validStatus);
  return next;
}

/** 상단 배지용 환경 라벨을 반환한다 (`App.tsx`와 공유). */
export function getOrdersTopBadgeLabel(view: OrderView): string {
  if (view === 'history') return 'KIS 모의 · 지난 실행';
  if (view === 'demo') return 'DEMO 연습 · 합성 원장';
  return 'KIS 모의 · 현재 원장';
}

const kstDateTimeFormatter = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/**
 * ISO 문자열 또는 epoch ms를 캐시된 한국 표준시(`Asia/Seoul`, 24시간 `00`시 표기) 문자열로 변환한다.
 * 무효한 입력은 `Invalid Date` 대신 `fallback`을 반환한다.
 */
export function formatKstDateTime(value: string | number | null | undefined, fallback = '미확인'): string {
  if (value === null || value === undefined || value === '') return fallback;
  const ms = typeof value === 'number'
    ? (Number.isFinite(value) && Math.abs(value + KST_OFFSET_MS) <= 8.64e15 ? value : null)
    : parseIsoMs(value);
  if (ms === null) return fallback;
  return kstDateTimeFormatter.format(new Date(ms));
}

/** `YYYYMMDD` 거래일 문자열을 `YYYY-MM-DD`로 변환한다. */
export function formatTradeDate(tradeDate: string | null | undefined): string {
  if (!tradeDate || typeof tradeDate !== 'string') return '미확인';
  return /^\d{8}$/.test(tradeDate)
    ? `${tradeDate.slice(0, 4)}-${tradeDate.slice(4, 6)}-${tradeDate.slice(6)}`
    : tradeDate;
}

/** ISO 시각 또는 epoch ms를 KST 기준 `YYYYMMDD` 날짜 문자열로 정규화한다. */
export function toKstTradeDate(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number'
    ? (Number.isFinite(value) && value > 0 && Math.abs(value + KST_OFFSET_MS) <= 8.64e15 ? value : null)
    : parseIsoMs(value);
  if (ms === null) return null;
  const iso = new Date(ms + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
}

/** `YYYYMMDD` 날짜를 UTC 달력 산술로 `deltaDays`만큼 이동해 `YYYYMMDD`로 반환한다. */
export function shiftKstTradeDate(yyyymmdd: string, deltaDays: number): string | null {
  if (!/^\d{8}$/.test(yyyymmdd) || !Number.isSafeInteger(deltaDays)) return null;
  const year = Number(yyyymmdd.slice(0, 4));
  const month = Number(yyyymmdd.slice(4, 6)) - 1;
  const day = Number(yyyymmdd.slice(6, 8));
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
    return null;
  }
  date.setUTCDate(date.getUTCDate() + deltaDays);
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
}

/**
 * 정규화된 KST 거래일이 선택한 기간 필터 범위에 포함되는지 판정한다.
 * 기간 필터가 선택됐는데 `referenceKstDate`가 미확인(`null`)이면 조용히 전체 통과시키지 않고 `false`를 반환한다.
 */
export function isTradeDateWithinPeriod(
  tradeDate: string | null,
  period: OrderPeriodFilter,
  referenceKstDate: string | null,
): boolean {
  if (period === 'all') return true;
  if (!referenceKstDate || !/^\d{8}$/.test(referenceKstDate)) return false;
  if (!tradeDate || !/^\d{8}$/.test(tradeDate)) return false;
  if (period === 'today') return tradeDate === referenceKstDate;
  const lookbackDays = period === '7d' ? 6 : 29;
  const lowerBound = shiftKstTradeDate(referenceKstDate, -lookbackDays);
  if (!lowerBound) return false;
  return tradeDate >= lowerBound && tradeDate <= referenceKstDate;
}

/** 종목코드 → 종목명 조회를 O(1)로 수행하는 `Map`을 구성한다. */
export function buildInstrumentNameIndex(instruments: readonly Pick<Instrument, 'code' | 'name'>[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const item of instruments) {
    if (item.code && item.name) index.set(item.code, item.name);
  }
  return index;
}

/** 전략 ID → 전략명 조회를 O(1)로 수행하는 `Map`을 구성한다. */
export function buildStrategyNameIndex(strategies: readonly Pick<State['strategies'][number], 'id' | 'name'>[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const item of strategies) {
    if (item.id && item.name) index.set(item.id, item.name);
  }
  return index;
}

/**
 * KIS 주문 표시 종목명을 우선순위에 따라 결정한다.
 * `instrumentName`(현재 종목 마스터 기준) → 기존 종목명 인덱스(이름 호환용, 가격 미사용) → 6자리 코드 순.
 */
export function resolveKisOrderName(
  order: Pick<LedgerOrder, 'code' | 'instrumentName'>,
  nameIndex: ReadonlyMap<string, string>,
): string {
  return order.instrumentName ?? nameIndex.get(order.code) ?? order.code;
}

export type KisOriginInput = Pick<LedgerOrder, 'origin' | 'strategy'> & {
  signalSource?: string;
};

/**
 * KIS 주문 출처를 판정한다.
 * 서버(`store.ts` · `order-history.ts`)와 동일한 단일 우선순위(`strategy` > `autopilot` > `morning` > `manual`)를 적용하며,
 * 구형 DB에서 출처 근거가 모두 없으면 `'manual'`로 단정하지 않고 `'unknown'`을 반환한다.
 */
export function resolveKisOrderOrigin(order: KisOriginInput): ResolvedKisOrigin {
  if (Boolean(order.strategy) || order.origin === 'strategy' || order.signalSource === 'strategy') {
    return 'strategy';
  }
  if (order.origin === 'autopilot' || order.signalSource === 'autopilot') return 'autopilot';
  if (order.origin === 'morning' || order.signalSource === 'morning') return 'morning';
  if (order.origin === 'manual' || order.signalSource === 'manual') return 'manual';
  return 'unknown';
}

/** KIS 주문 출처 표시 문자열을 생성한다. */
export function formatKisOrderOrigin(order: KisOriginInput): string {
  const origin = resolveKisOrderOrigin(order);
  return ORDER_ORIGIN_LABELS[origin];
}

/** KIS 주문 상세용 출처 설명 문자열을 생성한다. */
export function formatKisOrderOriginDetail(order: KisOriginInput): string {
  const origin = resolveKisOrderOrigin(order);
  if (origin === 'strategy' && order.strategy) {
    const signalLabel = order.strategy.signal === 'buy' ? '매수' : '매도';
    const barSuffix = order.strategy.signalBarDate ? ` · 기준일 ${order.strategy.signalBarDate}` : '';
    return `전략 ${order.strategy.id} (rev.${order.strategy.revision} · ${signalLabel} 신호${barSuffix})`;
  }
  return ORDER_ORIGIN_LABELS[origin];
}

/**
 * KIS 주문 평균 체결단가를 계산·포맷한다.
 * 근거가 있을 때만 표시 직전 반올림하고, 근거 없는 체결은 `'미확인'`으로 반환한다(지정가 대체 금지).
 */
export function formatKisAverageFillPrice(order: Pick<LedgerOrder, 'filled' | 'fillAmount'>): {
  raw: number | undefined;
  rounded: number | undefined;
  text: string;
} {
  const raw = averageFillPrice(order);
  if (raw !== undefined) {
    const rounded = Math.round(raw);
    return { raw, rounded, text: `${won(rounded)}원` };
  }
  if (order.filled > 0) {
    return { raw: undefined, rounded: undefined, text: '미확인' };
  }
  return { raw: undefined, rounded: undefined, text: '—' };
}

/** 체결 진행률(%)을 0~100 범위 정수로 계산한다. */
export function calcFillProgressPct(filled: number, qty: number): number {
  if (!Number.isFinite(filled) || !Number.isFinite(qty) || qty <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((filled / qty) * 100)));
}

/** DEMO 활성 원장 단일 순회 집계 결과. */
export interface DemoOrdersSummary {
  total: number;
  pending: number;
  filled: number;
  cancelled: number;
  buyCount: number;
  sellCount: number;
  manualCount: number;
  strategyCount: number;
  pendingBuyReserved: number;
  pendingSellQty: number;
  filledBuyAmt: number;
  filledSellAmt: number;
  unpricedFilledCount: number;
  totalFees: number;
  totalTaxes: number;
  totalImprovement: number;
  improvementText: string;
}

/** DEMO 전체 원장을 단일 순회로 집계한다. */
export function computeDemoOrdersSummary(orders: readonly Order[]): DemoOrdersSummary {
  let pending = 0;
  let filled = 0;
  let cancelled = 0;
  let buyCount = 0;
  let manualCount = 0;
  let pendingBuyReserved = 0;
  let pendingSellQty = 0;
  let filledBuyAmt = 0;
  let filledSellAmt = 0;
  let unpricedFilledCount = 0;
  let totalFees = 0;
  let totalTaxes = 0;
  let improvementRaw = 0;

  for (const o of orders) {
    if (o.side === 'buy') buyCount += 1;
    if (o.source === 'manual') manualCount += 1;
    totalFees += o.fee;
    totalTaxes += o.tax ?? 0;

    if (o.status === 'pending') {
      pending += 1;
      if (o.side === 'buy') {
        const base = o.qty * o.price;
        pendingBuyReserved += base + calcDemoFee(base);
      } else {
        pendingSellQty += o.qty;
      }
    } else if (o.status === 'filled') {
      filled += 1;
      if (typeof o.filledPrice === 'number') {
        const amt = o.qty * o.filledPrice;
        if (o.side === 'buy') filledBuyAmt += amt;
        else filledSellAmt += amt;
        const unitDiff = o.side === 'buy' ? o.price - o.filledPrice : o.filledPrice - o.price;
        improvementRaw += unitDiff * o.qty;
      } else {
        unpricedFilledCount += 1;
      }
    } else if (o.status === 'cancelled') {
      cancelled += 1;
    }
  }

  const totalImprovement = Math.round(improvementRaw);
  const improvementText = totalImprovement > 0
    ? `유리 차액 +${won(totalImprovement)}원`
    : totalImprovement < 0
      ? `불리 차액 -${won(Math.abs(totalImprovement))}원`
      : '차액 0원';

  return {
    total: orders.length,
    pending,
    filled,
    cancelled,
    buyCount,
    sellCount: orders.length - buyCount,
    manualCount,
    strategyCount: orders.length - manualCount,
    pendingBuyReserved,
    pendingSellQty,
    filledBuyAmt,
    filledSellAmt,
    unpricedFilledCount,
    totalFees,
    totalTaxes,
    totalImprovement,
    improvementText,
  };
}

/** KIS 활성/지난 원장 단일 순회 집계 결과. */
export interface KisOrdersSummary {
  total: number;
  buyCount: number;
  sellCount: number;
  accepted: number;
  partial: number;
  open: number;
  filled: number;
  closed: number;
  unknown: number;
  sending: number;
  totalQty: number;
  filledQty: number;
  remainingQty: number;
  fillPct: number;
  matched: number;
  unmatched: number;
  latestMatchedAt: string | null;
  manual: number;
  strategy: number;
  autopilot: number;
  morning: number;
  originUnknown: number;
  market: number;
  limit: number;
  capped: number;
  confirmedFillAmount: number;
  pricedFilledCount: number;
  filledWithSharesCount: number;
  historyDateRangeText: string;
  distinctArchiveSources: number;
}

/** KIS 현재 또는 지난 원장을 단일 순회로 집계한다(DEMO 수수료/세율 미적용). */
export function computeKisOrdersSummary(orders: readonly LedgerOrder[]): KisOrdersSummary {
  let buyCount = 0;
  let accepted = 0;
  let partial = 0;
  let filled = 0;
  let closed = 0;
  let unknown = 0;
  let sending = 0;
  let totalQty = 0;
  let filledQty = 0;
  let remainingQty = 0;
  let matched = 0;
  let latestMatchedAt: string | null = null;
  let latestMatchedMs = -Infinity;
  let manual = 0;
  let strategy = 0;
  let autopilot = 0;
  let morning = 0;
  let originUnknown = 0;
  let market = 0;
  let capped = 0;
  let confirmedFillAmount = 0;
  let pricedFilledCount = 0;
  let filledWithSharesCount = 0;
  const dateSet = new Set<string>();
  const sourceSet = new Set<string>();

  for (const o of orders) {
    if (o.side === 'buy') buyCount += 1;
    switch (o.status) {
      case 'accepted': accepted += 1; break;
      case 'partial': partial += 1; break;
      case 'filled': filled += 1; break;
      case 'cancelled':
      case 'rejected': closed += 1; break;
      case 'unknown': unknown += 1; break;
      case 'sending': sending += 1; break;
    }

    totalQty += o.qty;
    filledQty += o.filled;
    remainingQty += o.remaining;

    if (o.lastMatchedAt) {
      matched += 1;
      const ms = parseIsoMs(o.lastMatchedAt);
      if (ms !== null && ms > latestMatchedMs) {
        latestMatchedMs = ms;
        latestMatchedAt = o.lastMatchedAt;
      }
    }

    const origin = resolveKisOrderOrigin(o);
    if (origin === 'morning') morning += 1;
    else if (origin === 'strategy') strategy += 1;
    else if (origin === 'autopilot') autopilot += 1;
    else if (origin === 'manual') manual += 1;
    else originUnknown += 1;

    if (o.orderType === 'market') market += 1;
    if (o.priceCeiling !== undefined) capped += 1;

    if (o.filled > 0) {
      filledWithSharesCount += 1;
      if (averageFillPrice(o) !== undefined && typeof o.fillAmount === 'number') {
        pricedFilledCount += 1;
        confirmedFillAmount += o.fillAmount;
      }
    }

    if (/^\d{8}$/.test(o.tradeDate)) dateSet.add(o.tradeDate);
    sourceSet.add(o.sourceId ?? o.sourceLabel ?? 'default');
  }

  const sortedDates = [...dateSet].sort();
  const historyDateRangeText = sortedDates.length === 0
    ? '기록 없음'
    : sortedDates.length === 1
      ? `${formatTradeDate(sortedDates[0])} (1거래일)`
      : `${formatTradeDate(sortedDates[0])} ~ ${formatTradeDate(sortedDates[sortedDates.length - 1])} (${sortedDates.length}거래일)`;

  return {
    total: orders.length,
    buyCount,
    sellCount: orders.length - buyCount,
    accepted,
    partial,
    open: accepted + partial,
    filled,
    closed,
    unknown,
    sending,
    totalQty,
    filledQty,
    remainingQty,
    fillPct: calcFillProgressPct(filledQty, totalQty),
    matched,
    unmatched: orders.length - matched,
    latestMatchedAt,
    manual,
    strategy,
    autopilot,
    morning,
    originUnknown,
    market,
    limit: orders.length - market,
    capped,
    confirmedFillAmount,
    pricedFilledCount,
    filledWithSharesCount,
    historyDateRangeText,
    distinctArchiveSources: sourceSet.size,
  };
}

/** 다차원 필터·정렬 조건. */
export interface OrdersFilterCriteria {
  query: string;
  status: string;
  side: OrderSideFilter;
  source: OrderSourceFilter;
  orderType: OrderTypeFilter;
  period: OrderPeriodFilter;
  sort: OrderSortKey;
  referenceKstDate: string | null;
}

/** 정규화된 검색어와 8자리 날짜 후보를 반환한다. */
export function parseSearchQuery(query: string): { needle: string; dateDigits: string } {
  const needle = query.trim().toLowerCase();
  const dateDigits = /^\d{4}[-./]?\d{2}[-./]?\d{2}$/.test(needle) ? needle.replace(/\D/g, '') : '';
  return { needle, dateDigits };
}

/** KIS 주문의 개인 식별자(`requestId`, `brokerId`) 검색 일치 여부를 판정한다. */
export function matchesKisIdentifier(order: Pick<LedgerOrder, 'requestId' | 'brokerId'>, needle: string): boolean {
  if (!needle) return false;
  if (order.requestId.toLowerCase().includes(needle)) return true;
  if (order.brokerId && order.brokerId.toLowerCase().includes(needle)) return true;
  return false;
}

/** KIS 주문의 종목명·코드 검색 일치 여부를 판정한다. */
export function matchesKisSymbol(
  order: Pick<LedgerOrder, 'code' | 'instrumentName'>,
  nameIndex: ReadonlyMap<string, string>,
  needle: string,
): boolean {
  if (!needle) return true;
  const resolved = resolveKisOrderName(order, nameIndex);
  const fallback = nameIndex.get(order.code) ?? '';
  return `${order.code} ${resolved} ${fallback}`.toLowerCase().includes(needle);
}

/** 추가 필터(방향·출처·주문유형·기간·정렬) 활성 개수를 계산한다. */
export function countActiveExtraFilters(criteria: Pick<OrdersFilterCriteria, 'side' | 'source' | 'orderType' | 'period' | 'sort'>): number {
  let count = 0;
  if (criteria.side !== 'all') count += 1;
  if (criteria.source !== 'all') count += 1;
  if (criteria.orderType !== 'all') count += 1;
  if (criteria.period !== 'all') count += 1;
  if (criteria.sort !== 'default') count += 1;
  return count;
}

/** 조건이 하나라도 적용되었는지 판정한다. */
export function hasAnyActiveFilter(criteria: Pick<OrdersFilterCriteria, 'query' | 'status' | 'side' | 'source' | 'orderType' | 'period'>): boolean {
  return Boolean(
    criteria.query.trim()
    || criteria.status !== 'all'
    || criteria.side !== 'all'
    || criteria.source !== 'all'
    || criteria.orderType !== 'all'
    || criteria.period !== 'all',
  );
}

function stableSortCopy<T>(items: readonly T[], compare: (a: T, b: T) => number): T[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => compare(a.item, b.item) || a.idx - b.idx)
    .map(entry => entry.item);
}

function demoOrderAmount(order: Order): number {
  if (order.status === 'filled' && typeof order.filledPrice === 'number') {
    return order.qty * order.filledPrice;
  }
  return order.qty * order.price;
}

function kisOrderSortAmount(order: LedgerOrder): number {
  if (typeof order.fillAmount === 'number' && order.fillAmount > 0) return order.fillAmount;
  if (order.orderType !== 'market' && order.price > 0) return order.qty * order.price;
  return 0;
}

/** DEMO 주문 목록을 다차원 필터링하고 복사본에서 안정 정렬한다. */
export function filterAndSortDemoOrders(
  orders: readonly Order[],
  nameIndex: ReadonlyMap<string, string>,
  criteria: OrdersFilterCriteria,
): Order[] {
  const { needle, dateDigits } = parseSearchQuery(criteria.query);
  const matched: Order[] = [];

  for (const o of orders) {
    if (criteria.status !== 'all' && o.status !== criteria.status) continue;
    if (criteria.side !== 'all' && o.side !== criteria.side) continue;
    if (criteria.source === 'manual' && o.source !== 'manual') continue;
    if (criteria.source === 'strategy' && o.source === 'manual') continue;
    if (criteria.source === 'morning' || criteria.source === 'autopilot') continue;
    const isMarket = o.orderType === 'MARKET';
    if (criteria.orderType === 'market' && !isMarket) continue;
    if (criteria.orderType === 'limit' && isMarket) continue;

    const kstDate = toKstTradeDate(o.createdAt);
    if (!isTradeDateWithinPeriod(kstDate, criteria.period, criteria.referenceKstDate)) continue;

    if (needle) {
      const name = nameIndex.get(o.code) ?? o.code;
      const symbolMatch = `${o.code} ${name}`.toLowerCase().includes(needle);
      const idMatch = o.id.toLowerCase().includes(needle) || o.requestId.toLowerCase().includes(needle);
      const dateMatch = Boolean(dateDigits && kstDate === dateDigits);
      if (!symbolMatch && !idMatch && !dateMatch) continue;
    }

    matched.push(o);
  }

  if (criteria.sort === 'default') return matched;

  return stableSortCopy(matched, (a, b) => {
    switch (criteria.sort) {
      case 'newest': return (parseIsoMs(b.createdAt) ?? 0) - (parseIsoMs(a.createdAt) ?? 0);
      case 'oldest': return (parseIsoMs(a.createdAt) ?? 0) - (parseIsoMs(b.createdAt) ?? 0);
      case 'amount-desc': return demoOrderAmount(b) - demoOrderAmount(a);
      case 'qty-desc': return b.qty - a.qty;
      case 'code-asc': return a.code.localeCompare(b.code);
      default: return 0;
    }
  });
}

/** KIS 현재/지난 주문 목록을 다차원 필터링하고 복사본에서 안정 정렬한다. */
export function filterAndSortKisOrders(
  orders: readonly LedgerOrder[],
  nameIndex: ReadonlyMap<string, string>,
  criteria: OrdersFilterCriteria,
): LedgerOrder[] {
  const { needle, dateDigits } = parseSearchQuery(criteria.query);
  const matched: LedgerOrder[] = [];

  for (const o of orders) {
    if (criteria.status !== 'all' && o.status !== criteria.status) continue;
    if (criteria.side !== 'all' && o.side !== criteria.side) continue;
    if (criteria.source !== 'all' && resolveKisOrderOrigin(o) !== criteria.source) continue;
    const isMarket = o.orderType === 'market';
    if (criteria.orderType === 'market' && !isMarket) continue;
    if (criteria.orderType === 'limit' && isMarket) continue;

    const tradeDate = /^\d{8}$/.test(o.tradeDate) ? o.tradeDate : toKstTradeDate(o.createdAt);
    if (!isTradeDateWithinPeriod(tradeDate, criteria.period, criteria.referenceKstDate)) continue;

    if (needle) {
      const symbolHit = matchesKisSymbol(o, nameIndex, needle);
      const dateHit = Boolean(dateDigits && o.tradeDate === dateDigits);
      const idHit = matchesKisIdentifier(o, needle);
      if (!symbolHit && !dateHit && !idHit) continue;
    }

    matched.push(o);
  }

  if (criteria.sort === 'default') return matched;

  return stableSortCopy(matched, (a, b) => {
    switch (criteria.sort) {
      case 'newest': return (parseIsoMs(b.createdAt) ?? 0) - (parseIsoMs(a.createdAt) ?? 0);
      case 'oldest': return (parseIsoMs(a.createdAt) ?? 0) - (parseIsoMs(b.createdAt) ?? 0);
      case 'amount-desc': return kisOrderSortAmount(b) - kisOrderSortAmount(a);
      case 'qty-desc': return b.qty - a.qty;
      case 'code-asc': return a.code.localeCompare(b.code);
      default: return 0;
    }
  });
}

/** 목록을 안전하게 페이지네이션하고 범위를 벗어난 페이지 번호를 clamp한다. */
export function paginateOrders<T>(items: readonly T[], page: number, pageSize: PageSizeOption): {
  rows: readonly T[];
  totalCount: number;
  currentPage: number;
  totalPages: number;
  rangeStart: number;
  rangeEnd: number;
} {
  const totalCount = items.length;
  if (pageSize === 'all') {
    return {
      rows: items,
      totalCount,
      currentPage: 1,
      totalPages: 1,
      rangeStart: totalCount === 0 ? 0 : 1,
      rangeEnd: totalCount,
    };
  }
  const size = Number(pageSize);
  const totalPages = Math.max(1, Math.ceil(totalCount / size));
  const safePage = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
  const currentPage = Math.min(safePage, totalPages);
  const startIndex = (currentPage - 1) * size;
  const rows = totalCount <= size ? items : items.slice(startIndex, startIndex + size);
  return {
    rows,
    totalCount,
    currentPage,
    totalPages,
    rangeStart: totalCount === 0 ? 0 : startIndex + 1,
    rangeEnd: Math.min(totalCount, startIndex + size),
  };
}

/** `/orders` 키보드 단축키 동작 식별자. */
export type OrdersShortcutAction = 'search' | 'help' | 'escape';

/**
 * `/orders` 전역 키보드 단축키(`/`, `?`, `Escape`)를 `event.key` 기준으로 해석한다.
 * 비미국 자판 오판을 막기 위해 물리 키 `event.code` 추론을 사용하지 않으며,
 * IME 조합·반복 키·조합키·편집 요소 내부 입력을 차단하되 `Escape`는 열린 레이어 닫기를 위해 허용한다.
 */
export function resolveOrdersShortcutAction(event: {
  key: string;
  code?: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  target?: unknown;
}): OrdersShortcutAction | null {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.repeat) return null;

  if (event.key === 'Escape') {
    if (event.ctrlKey || event.metaKey || event.altKey) return null;
    return 'escape';
  }

  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isEditableShortcutTarget(event.target)) return null;

  if (event.key === '?') {
    return 'help';
  }
  if (!event.shiftKey && event.key === '/') {
    return 'search';
  }
  return null;
}

/**
 * `POST /api/orders/revise` HTTP 200 응답 본문의 엄격 계약을 검증한다.
 * 비배열 객체, `error` 키 부재, 비어있지 않은 `message`, 요청한 `order.id`/`qty`/`price` 일치를 모두 요구한다.
 */
export function validateDemoReviseSuccessBody(
  body: unknown,
  expected: { id: string; qty: number; price: number },
): { valid: true; message: string } | { valid: false } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { valid: false };
  const record = body as Record<string, unknown>;
  if ('error' in record) return { valid: false };
  if (typeof record.message !== 'string' || record.message.trim().length === 0) return { valid: false };
  const order = record.order;
  if (!order || typeof order !== 'object' || Array.isArray(order)) return { valid: false };
  const orderRecord = order as Record<string, unknown>;
  if (
    orderRecord.id !== expected.id
    || orderRecord.qty !== expected.qty
    || orderRecord.price !== expected.price
  ) {
    return { valid: false };
  }
  return { valid: true, message: record.message.trim() };
}

/**
 * `POST /api/orders/cancel` HTTP 200 응답 본문의 엄격 계약을 검증한다.
 * 비배열 객체, `error` 키 부재, 비어있지 않은 `message`를 모두 요구한다.
 */
export function validateDemoCancelSuccessBody(
  body: unknown,
): { valid: true; message: string } | { valid: false } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { valid: false };
  const record = body as Record<string, unknown>;
  if ('error' in record) return { valid: false };
  if (typeof record.message !== 'string' || record.message.trim().length === 0) return { valid: false };
  return { valid: true, message: record.message.trim() };
}

/** 단건 감사 타임라인 표시 항목(허용 필드만 보유). */
export interface SanitizedTimelineEntry {
  id: string;
  at: string;
  atKst: string;
  actor: AuditTimelineEntry['actor'];
  actorLabel: string;
  action: AuditTimelineEntry['action'];
  actionLabel: string;
  beforeLabel: string;
  afterLabel: string;
  observedAtKst: string | null;
  tradeDateFormatted: string | null;
  recovered: boolean;
}

export type StrictAuditTimelineResult =
  | { ok: true; entries: SanitizedTimelineEntry[]; total: number; truncated: boolean }
  | { ok: false; error: string };

/**
 * `GET /api/kis/audit?requestId=...&view=timeline` 응답을 `auditTimelineResponseSchema`로 엄격 파싱한다.
 * 알 수 없는 필드(`evidence`, `recovery` 등)가 하나라도 있으면 거부하며 원문을 반환하지 않는다.
 */
export function parseAuditTimelineStrict(raw: unknown): StrictAuditTimelineResult {
  const parsed = auditTimelineResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: '감사 이력 조회 불가 · 응답 형식이 보안 계약과 일치하지 않습니다.' };
  }

  const entries: SanitizedTimelineEntry[] = parsed.data.audit.map(item => ({
    id: item.id,
    at: item.at,
    atKst: formatKstDateTime(item.at, '시각 미확인'),
    actor: item.actor,
    actorLabel: AUDIT_ACTOR_LABELS[item.actor],
    action: item.action,
    actionLabel: AUDIT_ACTION_LABELS[item.action],
    beforeLabel: item.before === null ? '초기' : PAPER_AUDIT_BEFORE_STATUS_LABELS[item.before],
    afterLabel: PAPER_STATUS_LABELS[item.after],
    observedAtKst: item.observedAt ? formatKstDateTime(item.observedAt, '시각 미확인') : null,
    tradeDateFormatted: item.tradeDate ? formatTradeDate(item.tradeDate) : null,
    recovered: item.recovered,
  }));

  return {
    ok: true,
    entries,
    total: parsed.data.total,
    truncated: parsed.data.total > entries.length,
  };
}

/** 내보내기 파일명 생성 (`serverNow` 무효 시 `undated`). */
export function buildOrdersExportFilename(
  view: OrderView,
  serverNow: unknown,
  ext: 'csv' | 'json',
): string {
  const stamp = formatServerFileStamp(serverNow);
  return `orders-${view}-${stamp}.${ext}`;
}

/** DEMO 로컬 내보내기 허용 필드 행 (원본 전개·식별자·검색어 제외). */
export interface DemoExportRow {
  environment: 'demo';
  ledgerScope: 'demo-local';
  code: string;
  instrumentName: string;
  side: '매수' | '매도';
  orderType: '지정가' | '시장가';
  status: string;
  qty: number;
  filledQty: number;
  remainingQty: number;
  orderPrice: number | null;
  avgFillPrice: number | null;
  fee: number;
  tax: number | null;
  origin: '수동 주문' | '전략 주문';
  createdAtKst: string;
  revisedAtKst: string | null;
  filledAtKst: string | null;
}

/** KIS 로컬 내보내기 허용 필드 행 (`organization`·`message`·`evidence`·`recovery`·`sourceLabel`·`brokerId`·`requestId` 완전 제외). */
export interface KisExportRow {
  environment: 'kis-paper';
  ledgerScope: 'kis-current' | 'kis-history';
  tradeDate: string;
  code: string;
  instrumentName: string;
  side: '매수' | '매도';
  orderType: '지정가' | '시장가';
  status: string;
  qty: number;
  filledQty: number;
  remainingQty: number;
  confirmedCancelQty: number | null;
  orderPrice: number | null;
  priceCeiling: number | null;
  fillAmount: number | null;
  avgFillPrice: number | null;
  feeStatus: '미제공';
  origin: string;
  createdAtKst: string;
  lastMatchedAtKst: string | null;
  executionObservedAtKst: string | null;
}

export interface DemoExportInput {
  orders: readonly Order[];
  totalLedgerCount: number;
  nameIndex: ReadonlyMap<string, string>;
  snapshotState: Exclude<OrderSnapshotState, 'unobserved'>;
  serverNow: unknown;
  ledgerReadAt: string | null;
  filtered: boolean;
  periodFilter?: OrderPeriodFilter;
  sort: OrderSortKey;
}

export interface KisExportInput {
  view: 'kis' | 'history';
  orders: readonly LedgerOrder[];
  totalLedgerCount: number;
  nameIndex: ReadonlyMap<string, string>;
  snapshotState: Exclude<OrderSnapshotState, 'unobserved'>;
  serverNow: unknown;
  ledgerReadAt: string | null;
  filtered: boolean;
  periodFilter?: OrderPeriodFilter;
  sort: OrderSortKey;
  sourceCount: number;
  unavailableArchiveCount: number;
}

function projectDemoExportRow(order: Order, nameIndex: ReadonlyMap<string, string>): DemoExportRow {
  const isMarket = order.orderType === 'MARKET';
  const isFilled = order.status === 'filled';
  return {
    environment: 'demo',
    ledgerScope: 'demo-local',
    code: order.code,
    instrumentName: nameIndex.get(order.code) ?? order.code,
    side: order.side === 'buy' ? '매수' : '매도',
    orderType: isMarket ? '시장가' : '지정가',
    status: orderStatus[order.status],
    qty: order.qty,
    filledQty: isFilled ? order.qty : 0,
    remainingQty: order.status === 'pending' ? order.qty : 0,
    orderPrice: isMarket ? null : order.price,
    avgFillPrice: isFilled && typeof order.filledPrice === 'number' ? order.filledPrice : null,
    fee: order.fee,
    tax: typeof order.tax === 'number' ? order.tax : null,
    origin: order.source === 'manual' ? '수동 주문' : '전략 주문',
    createdAtKst: formatKstDateTime(order.createdAt, '미확인'),
    revisedAtKst: order.revisedAt ? formatKstDateTime(order.revisedAt, '미확인') : null,
    filledAtKst: order.filledAt ? formatKstDateTime(order.filledAt, '미확인') : null,
  };
}

function projectKisExportRow(
  order: LedgerOrder,
  view: 'kis' | 'history',
  nameIndex: ReadonlyMap<string, string>,
): KisExportRow {
  const isMarket = order.orderType === 'market';
  const avg = averageFillPrice(order);
  return {
    environment: 'kis-paper',
    ledgerScope: view === 'history' ? 'kis-history' : 'kis-current',
    tradeDate: formatTradeDate(order.tradeDate),
    code: order.code,
    instrumentName: resolveKisOrderName(order, nameIndex),
    side: order.side === 'buy' ? '매수' : '매도',
    orderType: isMarket ? '시장가' : '지정가',
    status: PAPER_STATUS_LABELS[order.status],
    qty: order.qty,
    filledQty: order.filled,
    remainingQty: order.remaining,
    confirmedCancelQty: typeof order.confirmedCancelQty === 'number' ? order.confirmedCancelQty : null,
    orderPrice: isMarket ? null : order.price,
    priceCeiling: typeof order.priceCeiling === 'number' ? order.priceCeiling : null,
    fillAmount: typeof order.fillAmount === 'number' ? order.fillAmount : null,
    avgFillPrice: avg !== undefined ? Math.round(avg) : null,
    feeStatus: '미제공',
    origin: formatKisOrderOrigin(order),
    createdAtKst: formatKstDateTime(order.createdAt, '미확인'),
    lastMatchedAtKst: order.lastMatchedAt ? formatKstDateTime(order.lastMatchedAt, '미확인') : null,
    executionObservedAtKst: order.executionObservedAt ? formatKstDateTime(order.executionObservedAt, '미확인') : null,
  };
}

/** DEMO 필터·정렬 결과 전체의 화이트리스트 JSON 객체를 생성한다. */
export function buildDemoExportPayload(input: DemoExportInput) {
  const safeNow = getValidServerNow(input.serverNow);
  const periodFilter = input.periodFilter ?? 'all';
  return {
    schema: 'gon-stock03.orders-export.v1' as const,
    environment: 'demo' as const,
    view: 'demo' as const,
    snapshotState: input.snapshotState,
    snapshotStateLabel: getSnapshotStateLabel('demo', input.snapshotState),
    exportedAtKst: safeNow !== null ? formatKstDateTime(safeNow, '기준 시각 미확인') : '기준 시각 미확인',
    ledgerReadAtKst: input.ledgerReadAt ? formatKstDateTime(input.ledgerReadAt, '기준 시각 미확인') : '기준 시각 미확인',
    filtered: input.filtered,
    periodFilter,
    sort: input.sort,
    totalLedgerCount: input.totalLedgerCount,
    exportedCount: input.orders.length,
    orders: input.orders.map(order => projectDemoExportRow(order, input.nameIndex)),
  };
}

/** KIS(현재/지난) 필터·정렬 결과 전체의 화이트리스트 JSON 객체를 생성한다. */
export function buildKisExportPayload(input: KisExportInput) {
  const safeNow = getValidServerNow(input.serverNow);
  const periodFilter = input.periodFilter ?? 'all';
  return {
    schema: 'gon-stock03.orders-export.v1' as const,
    environment: 'kis-paper' as const,
    view: input.view,
    snapshotState: input.snapshotState,
    snapshotStateLabel: getSnapshotStateLabel(input.view, input.snapshotState),
    exportedAtKst: safeNow !== null ? formatKstDateTime(safeNow, '기준 시각 미확인') : '기준 시각 미확인',
    ledgerReadAtKst: input.ledgerReadAt ? formatKstDateTime(input.ledgerReadAt, '기준 시각 미확인') : '기준 시각 미확인',
    filtered: input.filtered,
    periodFilter,
    sort: input.sort,
    sourceCount: input.sourceCount,
    unavailableArchiveCount: input.unavailableArchiveCount,
    totalLedgerCount: input.totalLedgerCount,
    exportedCount: input.orders.length,
    orders: input.orders.map(order => projectKisExportRow(order, input.view, input.nameIndex)),
  };
}

/** DEMO 필터·정렬 결과 전체의 수식 방어 CSV 문자열을 생성한다. */
export function buildDemoExportCsv(input: DemoExportInput): string {
  const payload = buildDemoExportPayload(input);
  const metaLine = [
    '# 메타데이터',
    `환경=DEMO`,
    `스냅샷상태=${payload.snapshotStateLabel}(${payload.snapshotState})`,
    `내보내기시각(KST)=${payload.exportedAtKst}`,
    `원장읽기시각(KST)=${payload.ledgerReadAtKst}`,
    `필터적용=${payload.filtered ? '예' : '아니오'}`,
    `기간필터=${ORDER_PERIOD_LABELS[payload.periodFilter]}(${payload.periodFilter})`,
    `내보내기건수=${payload.exportedCount}/${payload.totalLedgerCount}`,
  ].map(escapeCsvCell).join(',');

  const header = [
    '환경',
    '원장구분',
    '스냅샷상태',
    '종목코드',
    '종목명',
    '방향',
    '주문유형',
    '상태',
    '주문수량',
    '체결수량',
    '잔량',
    '주문단가(원)',
    '평균체결가(원)',
    '수수료(원)',
    '거래세(원)',
    '출처',
    '접수시각(KST)',
    '최근정정(KST)',
    '체결시각(KST)',
  ].map(escapeCsvCell).join(',');

  const rows = payload.orders.map(row => [
    'DEMO',
    '로컬 합성 원장',
    payload.snapshotStateLabel,
    row.code,
    row.instrumentName,
    row.side,
    row.orderType,
    row.status,
    String(row.qty),
    String(row.filledQty),
    String(row.remainingQty),
    row.orderPrice === null ? '' : String(row.orderPrice),
    row.avgFillPrice === null ? '' : String(row.avgFillPrice),
    String(row.fee),
    row.tax === null ? '' : String(row.tax),
    row.origin,
    row.createdAtKst,
    row.revisedAtKst ?? '',
    row.filledAtKst ?? '',
  ].map(escapeCsvCell).join(','));

  return `\uFEFF${[metaLine, header, ...rows].join('\r\n')}\r\n`;
}

/** KIS(현재/지난) 필터·정렬 결과 전체의 수식 방어 CSV 문자열을 생성한다. */
export function buildKisExportCsv(input: KisExportInput): string {
  const payload = buildKisExportPayload(input);
  const scopeLabel = input.view === 'history' ? '지난 KIS 실행 기록' : '현재 KIS 실행 원장';
  const metaLine = [
    '# 메타데이터',
    `환경=KIS 모의`,
    `원장범위=${scopeLabel}`,
    `스냅샷상태=${payload.snapshotStateLabel}(${payload.snapshotState})`,
    `내보내기시각(KST)=${payload.exportedAtKst}`,
    `원장읽기시각(KST)=${payload.ledgerReadAtKst}`,
    `필터적용=${payload.filtered ? '예' : '아니오'}`,
    `기간필터=${ORDER_PERIOD_LABELS[payload.periodFilter]}(${payload.periodFilter})`,
    `읽은원장수=${payload.sourceCount}`,
    `읽기실패원장수=${payload.unavailableArchiveCount}`,
    `내보내기건수=${payload.exportedCount}/${payload.totalLedgerCount}`,
  ].map(escapeCsvCell).join(',');

  const header = [
    '환경',
    '원장구분',
    '스냅샷상태',
    '거래일',
    '종목코드',
    '종목명',
    '방향',
    '주문유형',
    '상태',
    '주문수량',
    '체결수량',
    '잔량',
    '취소확인수량',
    '주문단가(원)',
    '상한지정가캡(원)',
    '누적체결금액(원)',
    '평균체결단가(원)',
    '수수료',
    '출처',
    '요청생성(KST)',
    '주문별KIS확인(KST)',
    '체결근거확인(KST)',
  ].map(escapeCsvCell).join(',');

  const rows = payload.orders.map(row => [
    'KIS 모의',
    scopeLabel,
    payload.snapshotStateLabel,
    row.tradeDate,
    row.code,
    row.instrumentName,
    row.side,
    row.orderType,
    row.status,
    String(row.qty),
    String(row.filledQty),
    String(row.remainingQty),
    row.confirmedCancelQty === null ? '' : String(row.confirmedCancelQty),
    row.orderPrice === null ? '' : String(row.orderPrice),
    row.priceCeiling === null ? '' : String(row.priceCeiling),
    row.fillAmount === null ? '' : String(row.fillAmount),
    row.avgFillPrice === null ? '' : String(row.avgFillPrice),
    row.feeStatus,
    row.origin,
    row.createdAtKst,
    row.lastMatchedAtKst ?? '',
    row.executionObservedAtKst ?? '',
  ].map(escapeCsvCell).join(','));

  return `\uFEFF${[metaLine, header, ...rows].join('\r\n')}\r\n`;
}

/**
 * 얇은 `WorkbenchContext` 구독자가 `React.memo` 환경 자식으로 전달할 안정 props를 추출한다.
 * `serverNow`, 매 렌더 재생성되는 `connection`/`server`/`act` 객체 참조를 차단해
 * `App.tsx` 1초 시계 tick 동안 목록·필터·KPI 재실행을 0회로 유지한다.
 */
export interface OrdersSubscriberInput {
  state: State;
  status: DataStatus;
  connectionPhase: DataStatus['phase'];
  paperRiskUnresolved: number | null;
  realtimeReconciledAt: string | null;
  urgentRealtime: boolean;
  serverInstanceId: string;
  serverNow: unknown;
  busy: boolean;
  available: boolean;
}

export interface StableDemoSliceProps {
  orders: readonly Order[];
  instruments: readonly Instrument[];
  strategies: readonly State['strategies'][number][];
  positions: readonly State['positions'][number][];
  cash: number;
  startingEquity: number;
  tick: number;
  riskHalted: boolean;
  riskMaxOrder: number;
  riskMaxPosition: number;
  riskDailyLoss: number;
  statusPhase: DataStatus['phase'];
  statusLastSuccessAt: string | null;
  busy: boolean;
  available: boolean;
  serverInstanceId: string;
  referenceKstDate: string | null;
}

export interface StableKisSliceProps {
  mode: 'kis' | 'history';
  instruments: readonly Instrument[];
  paperManualMaxQty: number;
  riskHalted: boolean;
  statusPhase: DataStatus['phase'];
  connectionPhase: DataStatus['phase'];
  paperRiskUnresolved: number | null;
  realtimeReconciledAt: string | null;
  urgentRealtime: boolean;
  available: boolean;
  serverInstanceId: string;
  referenceKstDate: string | null;
}

/** DEMO `React.memo` 자식에 넘길 안정 슬라이스 props를 추출한다. */
export function selectDemoWorkspaceProps(input: OrdersSubscriberInput): StableDemoSliceProps {
  return {
    orders: input.state.orders,
    instruments: input.state.instruments,
    strategies: input.state.strategies,
    positions: input.state.positions,
    cash: input.state.cash,
    startingEquity: input.state.startingEquity,
    tick: input.state.tick,
    riskHalted: input.state.risk.halted,
    riskMaxOrder: input.state.risk.maxOrder,
    riskMaxPosition: input.state.risk.maxPosition,
    riskDailyLoss: input.state.risk.dailyLoss,
    statusPhase: input.status.phase,
    statusLastSuccessAt: input.status.lastSuccessAt,
    busy: input.busy,
    available: input.available,
    serverInstanceId: input.serverInstanceId,
    referenceKstDate: toKstTradeDate(getValidServerNow(input.serverNow)),
  };
}

/** KIS `React.memo` 자식에 넘길 안정 슬라이스 props를 추출한다. */
export function selectKisWorkspaceProps(
  mode: 'kis' | 'history',
  input: OrdersSubscriberInput,
): StableKisSliceProps {
  return {
    mode,
    instruments: input.state.instruments,
    paperManualMaxQty: input.state.paperManualMaxQty ?? 5,
    riskHalted: input.state.risk.halted,
    statusPhase: input.status.phase,
    connectionPhase: input.connectionPhase,
    paperRiskUnresolved: input.paperRiskUnresolved,
    realtimeReconciledAt: mode === 'kis' ? input.realtimeReconciledAt : null,
    urgentRealtime: input.urgentRealtime,
    available: input.available,
    serverInstanceId: input.serverInstanceId,
    referenceKstDate: toKstTradeDate(getValidServerNow(input.serverNow)),
  };
}

/** `React.memo` 기본 얕은 비교(`Object.is`)와 동일한 동등성 판정. */
export function shallowPropsEqual<T extends object>(prev: T, next: T): boolean {
  const prevKeys = Object.keys(prev) as (keyof T)[];
  const nextKeys = Object.keys(next) as (keyof T)[];
  if (prevKeys.length !== nextKeys.length) return false;
  for (const key of prevKeys) {
    if (!Object.prototype.hasOwnProperty.call(next, key)) return false;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

/** `/orders` 매도 체결 행에 표시할 FIFO 실현손익 칩 모델. */
export interface OrderRealizedPnlBadge {
  kind: 'matched' | 'partial' | 'carryover';
  netPnlWon: number | null;
  netReturnPct: number | null;
  label: string;
  tone: 'up' | 'down' | 'carryover' | '';
}

/** `/orders` 상단 미니 요약 스트립용 FIFO 실현손익·승률 요약. */
export interface OrdersRealizedPnlSummary {
  bySellKey: Map<string, OrderRealizedPnlBadge>;
  matchedNetPnlWon: number;
  closedCount: number;
  winCount: number;
  lossCount: number;
  winRatePct: number | null;
  unmatchedSellCount: number;
}

function buildRealizedBadgeSummary(
  roundTrips: readonly TradeRoundTrip[],
  keyForTrip: (rt: TradeRoundTrip) => string,
): OrdersRealizedPnlSummary {
  const grouped = new Map<string, TradeRoundTrip[]>();
  let matchedNetPnlWon = 0;
  let closedCount = 0;
  let winCount = 0;
  let lossCount = 0;
  let unmatchedSellCount = 0;

  for (const rt of roundTrips) {
    const key = keyForTrip(rt);
    const list = grouped.get(key) ?? [];
    list.push(rt);
    grouped.set(key, list);

    if (rt.matchStatus === 'unmatched_carryover') {
      unmatchedSellCount += 1;
    } else {
      closedCount += 1;
      const net = rt.netPnlWon ?? 0;
      matchedNetPnlWon += net;
      if (net > 0) winCount += 1;
      else if (net < 0) lossCount += 1;
    }
  }

  const bySellKey = new Map<string, OrderRealizedPnlBadge>();
  for (const [key, list] of grouped) {
    const matchedPart = list.find((item) => item.matchStatus !== 'unmatched_carryover');
    const carryPart = list.find((item) => item.matchStatus === 'unmatched_carryover');

    if (!matchedPart) {
      bySellKey.set(key, {
        kind: 'carryover',
        netPnlWon: null,
        netReturnPct: null,
        label: '이월·원가 미확인',
        tone: 'carryover',
      });
      continue;
    }

    const net = Math.round(matchedPart.netPnlWon ?? 0);
    const pct = matchedPart.netReturnPct;
    const signWon = net === 0 ? '0원' : `${net > 0 ? '+' : ''}${won(net)}원`;
    const signPct =
      pct !== null && Number.isFinite(pct)
        ? ` (${Math.round(pct * 100) / 100 === 0 ? '0.00' : `${pct > 0 ? '+' : ''}${pct.toFixed(2)}`}%)`
        : '';
    const tone: OrderRealizedPnlBadge['tone'] = net > 0 ? 'up' : net < 0 ? 'down' : '';
    const suffix = carryPart ? ' · 일부 이월' : '';
    bySellKey.set(key, {
      kind: carryPart ? 'partial' : 'matched',
      netPnlWon: net,
      netReturnPct: pct,
      label: `${signWon}${signPct}${suffix}`,
      tone,
    });
  }

  return {
    bySellKey,
    matchedNetPnlWon: Math.round(matchedNetPnlWon),
    closedCount,
    winCount,
    lossCount,
    winRatePct: closedCount > 0 ? Math.round(((winCount / closedCount) * 100) * 10) / 10 : null,
    unmatchedSellCount,
  };
}

export type KisRealizedPnlOrderInput = Pick<
  LedgerOrder,
  'requestId' | 'code' | 'side' | 'filled' | 'fillAmount' | 'createdAt' | 'tradeDate'
> & {
  instrumentName?: string;
  executionObservedAt?: string;
  lastMatchedAt?: string;
};

/**
 * KIS 로컬 원장 주문 목록에서 추가 네트워크 요청 없이 FIFO 매매 실현손익·승률 및 매도 행 칩을 계산한다.
 */
export function computeOrdersRealizedPnlForKis(
  orders: readonly KisRealizedPnlOrderInput[],
  instruments: readonly Pick<Instrument, 'code' | 'name' | 'market'>[],
): OrdersRealizedPnlSummary {
  const instMap = new Map(instruments.map((inst) => [inst.code, inst]));
  const events: PerformanceTradeEvent[] = [];

  for (const order of orders) {
    if (order.filled <= 0 || typeof order.fillAmount !== 'number' || order.fillAmount <= 0) continue;
    const inst = instMap.get(order.code);
    const name = order.instrumentName ?? inst?.name ?? order.code;
    events.push({
      id: order.requestId,
      requestId: order.requestId,
      code: order.code,
      name,
      side: order.side,
      qty: order.filled,
      amountWon: order.fillAmount,
      executedAt: order.executionObservedAt ?? order.lastMatchedAt ?? order.createdAt,
      tradeDay: normalizeIsoDay(order.tradeDate),
      assetKind: inferPerformanceAssetKind(name, inst?.market),
      costSource: 'estimated',
    });
  }

  const { roundTrips } = computeTradeRoundTrips(events);
  return buildRealizedBadgeSummary(roundTrips, (rt) => rt.sellRequestId ?? rt.sellOrderId);
}

/**
 * DEMO 로컬 상태(`orders`, `positions`, `instruments`)에서 FIFO 매매 실현손익·승률 및 매도 행 칩을 계산한다.
 */
export function computeOrdersRealizedPnlForDemo(
  state: {
    readonly orders: readonly Order[];
    readonly positions: readonly State['positions'][number][];
    readonly instruments: readonly Instrument[];
  },
): OrdersRealizedPnlSummary {
  const instMap = new Map(state.instruments.map((inst) => [inst.code, inst]));
  const fixtureInitial = new Map(initialState().positions.map((pos) => [pos.code, pos]));

  const buyQty = new Map<string, number>();
  const sellQty = new Map<string, number>();
  const events: PerformanceTradeEvent[] = [];

  for (const order of state.orders) {
    if (order.status !== 'filled' || order.qty <= 0) continue;
    const unitPrice = order.filledPrice ?? order.price;
    const amountWon = Math.round(order.qty * unitPrice);
    if (amountWon <= 0) continue;
    const inst = instMap.get(order.code);
    const name = inst?.name ?? order.code;
    const executedAt = order.filledAt ?? order.createdAt;

    if (order.side === 'buy') buyQty.set(order.code, (buyQty.get(order.code) ?? 0) + order.qty);
    else sellQty.set(order.code, (sellQty.get(order.code) ?? 0) + order.qty);

    events.push({
      id: order.id,
      requestId: order.requestId,
      code: order.code,
      name,
      side: order.side,
      qty: order.qty,
      amountWon,
      executedAt,
      tradeDay: toKstIsoDay(executedAt),
      assetKind: inferPerformanceAssetKind(name, inst?.market),
      feeWon: order.fee,
      taxWon: order.side === 'sell' ? (order.tax ?? calcKrStockTax(amountWon, inst?.market)) : 0,
      costSource: 'actual',
    });
  }

  const allCodes = new Set<string>([
    ...state.positions.map((p) => p.code),
    ...buyQty.keys(),
    ...sellQty.keys(),
  ]);
  const earliestMs = events.reduce((min, ev) => {
    const ms = Date.parse(ev.executedAt);
    return Number.isFinite(ms) && ms < min ? ms : min;
  }, Date.now());
  const seedAt = new Date(earliestMs - 1000).toISOString();
  const seedDay = toKstIsoDay(seedAt);

  const seedLots: PerformanceSeedLot[] = [];
  for (const code of allCodes) {
    const cur = state.positions.find((p) => p.code === code);
    const initQty = (cur?.qty ?? 0) + (sellQty.get(code) ?? 0) - (buyQty.get(code) ?? 0);
    if (initQty <= 0) continue;
    const fix = fixtureInitial.get(code);
    const avgPrice =
      fix && fix.qty === initQty ? fix.average : cur && cur.average > 0 ? cur.average : fix?.average ?? 0;
    if (avgPrice <= 0) continue;
    const inst = instMap.get(code);
    seedLots.push({
      code,
      name: inst?.name ?? code,
      qty: initQty,
      avgPrice,
      assetKind: inferPerformanceAssetKind(inst?.name, inst?.market),
      seededAt: seedAt,
      seededDay: seedDay,
      costSource: 'actual',
    });
  }

  const { roundTrips } = computeTradeRoundTrips(events, { seedLots });
  return buildRealizedBadgeSummary(roundTrips, (rt) => rt.sellOrderId);
}
