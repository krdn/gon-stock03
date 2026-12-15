import './orders-current-v2.css';
import '../components/portfolio/portfolio-performance.css';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { BookOpen, Download, History, Pencil, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { useServerNow, useWorkbench, type ActJsonOptions, type ActJsonResult, type DemoOrderFeedback } from '../context';
import { OrdersHelpPanel } from '../components/OrdersHelpPanel';
import { HistoryOrder, paperStatus, type LedgerOrder } from '../components/HistoryOrder';
import { RealtimeStatus } from '../components/RealtimeStatus';
import { TradeInlineTooltip } from '../components/TradeInlineTooltip';
import { Badge, Empty, Panel, phaseLabels } from '../components/ui';
import {
  DEFAULT_PAPER_MAX_QTY,
  orderHistorySchema,
  orderInput,
  paperLedgerSchema,
  type OrderInput,
  type PaperLedger,
} from '../../shared/contracts';
import { equity, orderStatus, won, type DataStatus, type Instrument, type Order, type State } from '../../shared/model';
import { explainDemoCancelError, explainDemoReviseError, type ContextualErrorGuide } from './trade-helpers';
import {
  DEMO_STATUS_FILTERS,
  KIS_STATUS_FILTERS,
  buildDemoExportCsv,
  buildDemoExportPayload,
  buildInstrumentNameIndex,
  buildKisExportCsv,
  buildKisExportPayload,
  buildOrdersExportFilename,
  buildOrdersSearchParams,
  buildStrategyNameIndex,
  calcFillProgressPct,
  computeDemoOrdersSummary,
  computeKisOrdersSummary,
  computeOrdersRealizedPnlForDemo,
  computeOrdersRealizedPnlForKis,
  countActiveExtraFilters,
  filterAndSortDemoOrders,
  filterAndSortKisOrders,
  formatKisAverageFillPrice,
  formatKisOrderOrigin,
  formatKisOrderOriginDetail,
  formatKstDateTime,
  formatTradeDate,
  getSnapshotStateLabel,
  getValidServerNow,
  hasAnyActiveFilter,
  matchesKisIdentifier,
  matchesKisSymbol,
  paginateOrders,
  parseAuditTimelineStrict,
  parseOrderStatus,
  parseOrderView,
  parseSearchQuery,
  resolveKisOrderName,
  resolveKisSnapshotState,
  resolveOrdersShortcutAction,
  resolvePeriodFilterState,
  selectDemoWorkspaceProps,
  selectKisWorkspaceProps,
  validateDemoCancelSuccessBody,
  validateDemoReviseSuccessBody,
  type OrderPeriodFilter,
  type OrderRealizedPnlBadge,
  type OrderSideFilter,
  type OrderSnapshotState,
  type OrderSortKey,
  type OrderSourceFilter,
  type OrderTypeFilter,
  type OrderView,
  type PageSizeOption,
  type SanitizedTimelineEntry,
  type StableDemoSliceProps,
  type StableKisSliceProps,
} from './orders-helpers';

type LedgerView = {
  orders: PaperLedger['orders'] | null;
  minimumRun?: PaperLedger['minimumRun'];
  phase: 'loading' | 'ready' | 'error';
  readAt: string | null;
  unavailable: string[];
  sourceCount: number;
  generation: number;
};

const emptyLedger: LedgerView = {
  orders: null,
  minimumRun: undefined,
  phase: 'loading',
  readAt: null,
  unavailable: [],
  sourceCount: 0,
  generation: 0,
};

type AuditRowState = {
  phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error' | 'stale';
  open: boolean;
  entries: SanitizedTimelineEntry[];
  total: number;
  truncated: boolean;
  error: string;
  ledgerGeneration: number;
};

type DemoEditDraft = {
  orderId: string;
  code: string;
  side: 'buy' | 'sell';
  expectedRevisedAt: string;
  originalPrice: number;
  originalQty: number;
  price: string;
  qty: string;
};

/** sessionStorage에 보존된 DEMO 미확인 요청을 안전하게 읽는다. */
function readPendingDemoOrder(): OrderInput | null {
  try {
    const raw = sessionStorage.getItem('demo-order-pending');
    if (raw === null) return null;
    return orderInput.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 로컬 텍스트(CSV/JSON)를 네트워크 호출 없이 안전하게 파일로 다운로드한다. */
function downloadTextFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * `/orders` 최상위 얇은 구독자 컴포넌트.
 * `WorkbenchContext`에서 안정 참조·원시값만 추출해 `React.memo` 환경 자식에 전달함으로써
 * `App.tsx`의 1초 시계 tick이 주문 목록 필터·KPI 집계를 재실행하지 못하도록 격리한다.
 */
export function Orders() {
  const workbench = useWorkbench();
  const serverNow = useServerNow();
  const [params, navigate] = useSearchParams();
  const environment = parseOrderView(params.get('view'));
  const filter = parseOrderStatus(environment, params.get('status'));
  const [helpOpen, setHelpOpen] = useState(false);
  const helpOpenRef = useRef(helpOpen);
  helpOpenRef.current = helpOpen;
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);

  const actRef = useRef(workbench.act);
  actRef.current = workbench.act;
  const actJsonRef = useRef(workbench.actJson);
  actJsonRef.current = workbench.actJson;
  const setDemoOrderFeedbackRef = useRef(workbench.setDemoOrderFeedback);
  setDemoOrderFeedbackRef.current = workbench.setDemoOrderFeedback;
  const clearOrdersToastRef = useRef(workbench.clearOrdersToast);
  clearOrdersToastRef.current = workbench.clearOrdersToast;
  const serverNowRef = useRef(serverNow);
  serverNowRef.current = serverNow;

  const searchFocusRef = useRef<(() => boolean) | null>(null);
  const escHandlerRef = useRef<(() => boolean) | null>(null);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const stableAct = useCallback(<T = unknown>(path: string, body?: unknown) => actRef.current<T>(path, body), []);
  const stableActJson = useCallback(
    (path: string, body?: unknown, options?: ActJsonOptions) => actJsonRef.current(path, body, options),
    [],
  );
  const stableSetDemoOrderFeedback = useCallback(
    (feedback: DemoOrderFeedback | null) => setDemoOrderFeedbackRef.current(feedback),
    [],
  );
  const stableClearOrdersToast = useCallback(() => clearOrdersToastRef.current(), []);
  const getServerNow = useCallback(() => serverNowRef.current, []);

  const registerSearchFocus = useCallback((fn: (() => boolean) | null) => {
    searchFocusRef.current = fn;
  }, []);
  const registerEscHandler = useCallback((fn: (() => boolean) | null) => {
    escHandlerRef.current = fn;
  }, []);

  const closeHelp = useCallback(() => {
    helpOpenRef.current = false;
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }, []);

  const toggleHelp = useCallback(() => {
    const next = !helpOpenRef.current;
    helpOpenRef.current = next;
    setHelpOpen(next);
    if (!next) {
      window.queueMicrotask(() => helpToggleRef.current?.focus());
    }
  }, []);

  const choose = useCallback(
    (view: OrderView, status: string) => {
      const next = buildOrdersSearchParams(paramsRef.current, view, status);
      navigate(next);
    },
    [navigate],
  );

  const setFilter = useCallback(
    (status: string) => {
      choose(environment, status);
    },
    [choose, environment],
  );

  const showHistory = useCallback(() => {
    choose('history', 'all');
  }, [choose]);

  // 전역 단축키: `/` 검색 포커스, `?` 도움말 토글, `Esc` 가장 안쪽 열린 레이어 닫기 + 포커스 복귀
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const action = resolveOrdersShortcutAction(event);
      if (!action) return;
      if (action === 'search') {
        const focused = searchFocusRef.current?.() ?? false;
        if (focused) event.preventDefault();
        return;
      }
      if (action === 'help') {
        event.preventDefault();
        toggleHelp();
        return;
      }
      if (action === 'escape') {
        const closedInner = escHandlerRef.current?.() ?? false;
        if (closedInner) {
          event.preventDefault();
          return;
        }
        if (helpOpen) {
          event.preventDefault();
          closeHelp();
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeHelp, helpOpen, toggleHelp]);

  const urgentRealtime =
    workbench.realtime?.phase === 'error'
    || workbench.realtime?.phase === 'disconnected'
    || Boolean(workbench.realtime?.required && !workbench.realtime.ordersAllowed);

  const subscriberInput = {
    state: workbench.state,
    status: workbench.status,
    connectionPhase: workbench.connection.status.phase,
    paperRiskUnresolved: workbench.paperRisk?.unresolvedCount ?? null,
    realtimeReconciledAt: workbench.realtime?.reconciledAt ?? null,
    urgentRealtime,
    serverInstanceId: workbench.server?.instanceId ?? 'preview',
    serverNow,
    busy: workbench.busy,
    available: workbench.available,
  };

  const isKisGroup = environment === 'kis' || environment === 'history';

  return (
    <>
      <div className="orders-env-bar">
        <div className="tabs order-views" role="group" aria-label="주문 환경">
          <button
            type="button"
            className={isKisGroup ? 'active' : ''}
            aria-pressed={isKisGroup}
            onClick={() => {
              if (environment !== 'kis') choose('kis', 'all');
            }}
          >
            KIS 모의 원장
          </button>
          <button
            type="button"
            className={environment === 'demo' ? 'active' : ''}
            aria-pressed={environment === 'demo'}
            onClick={() => {
              if (environment !== 'demo') choose('demo', 'all');
            }}
          >
            DEMO 주문
          </button>
        </div>
        {isKisGroup && (
          <div className="orders-kis-scope" role="group" aria-label="KIS 원장 범위">
            <button
              type="button"
              className={environment === 'kis' ? 'active' : ''}
              aria-pressed={environment === 'kis'}
              onClick={() => {
                if (environment !== 'kis') choose('kis', 'all');
              }}
            >
              현재 원장
            </button>
            <button
              type="button"
              className={environment === 'history' ? 'active' : ''}
              aria-pressed={environment === 'history'}
              onClick={() => {
                if (environment !== 'history') choose('history', 'all');
              }}
            >
              지난 KIS 실행 기록
            </button>
          </div>
        )}
      </div>

      {environment === 'kis' && urgentRealtime && <RealtimeStatus />}

      {environment === 'demo' ? (
        <DemoOrdersWorkspace
          key="demo"
          {...selectDemoWorkspaceProps(subscriberInput)}
          filter={filter}
          setFilter={setFilter}
          act={stableAct}
          actJson={stableActJson}
          demoOrderFeedback={workbench.demoOrderFeedback}
          setDemoOrderFeedback={stableSetDemoOrderFeedback}
          clearOrdersToast={stableClearOrdersToast}
          getServerNow={getServerNow}
          helpOpen={helpOpen}
          helpPanelId={helpPanelId}
          helpToggleRef={helpToggleRef}
          onToggleHelp={toggleHelp}
          onCloseHelp={closeHelp}
          registerSearchFocus={registerSearchFocus}
          registerEscHandler={registerEscHandler}
        />
      ) : (
        <KisOrdersWorkspace
          key={environment}
          {...selectKisWorkspaceProps(environment, subscriberInput)}
          filter={filter}
          setFilter={setFilter}
          showHistory={showHistory}
          getServerNow={getServerNow}
          helpOpen={helpOpen}
          helpPanelId={helpPanelId}
          helpToggleRef={helpToggleRef}
          onToggleHelp={toggleHelp}
          onCloseHelp={closeHelp}
          registerSearchFocus={registerSearchFocus}
          registerEscHandler={registerEscHandler}
        />
      )}

      {environment === 'kis' && !urgentRealtime && <RealtimeStatus />}
    </>
  );
}

/**
 * DEMO 연습 주문 워크스페이스 (`React.memo`로 1초 시계 tick 리렌더 완전 차단).
 */
const DemoOrdersWorkspace = memo(function DemoOrdersWorkspace({
  orders,
  instruments,
  strategies,
  positions,
  cash,
  startingEquity,
  tick,
  riskHalted,
  riskMaxOrder,
  riskMaxPosition,
  riskDailyLoss,
  statusPhase,
  statusLastSuccessAt,
  busy,
  available,
  serverInstanceId,
  referenceKstDate,
  filter,
  setFilter,
  act,
  actJson,
  demoOrderFeedback,
  setDemoOrderFeedback,
  clearOrdersToast,
  getServerNow,
  helpOpen,
  helpPanelId,
  helpToggleRef,
  onToggleHelp,
  onCloseHelp,
  registerSearchFocus,
  registerEscHandler,
}: StableDemoSliceProps & {
  filter: string;
  setFilter: (status: string) => void;
  act: <T = unknown>(path: string, body?: unknown) => Promise<T>;
  actJson: (path: string, body?: unknown, options?: ActJsonOptions) => Promise<ActJsonResult>;
  demoOrderFeedback: DemoOrderFeedback | null;
  setDemoOrderFeedback: (feedback: DemoOrderFeedback | null) => void;
  clearOrdersToast: () => void;
  getServerNow: () => number;
  helpOpen: boolean;
  helpPanelId: string;
  helpToggleRef: RefObject<HTMLButtonElement | null>;
  onToggleHelp: () => void;
  onCloseHelp: () => void;
  registerSearchFocus: (fn: (() => boolean) | null) => void;
  registerEscHandler: (fn: (() => boolean) | null) => void;
}) {
  const [query, setQuery] = useState('');
  const [sideFilter, setSideFilter] = useState<OrderSideFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<OrderSourceFilter>('all');
  const [orderTypeFilter, setOrderTypeFilter] = useState<OrderTypeFilter>('all');
  const [periodFilter, setPeriodFilter] = useState<OrderPeriodFilter>('all');
  const [sortKey, setSortKey] = useState<OrderSortKey>('default');
  const [pageSize, setPageSize] = useState<PageSizeOption>('20');
  const [page, setPage] = useState(1);
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const [pendingDemoRequest] = useState<OrderInput | null>(() => readPendingDemoOrder());

  const [editDraft, setEditDraft] = useState<DemoEditDraft | null>(null);
  const [mutating, setMutating] = useState<{ kind: 'cancel' | 'revise'; orderId: string } | null>(null);
  const [exportNotice, setExportNotice] = useState('');

  const searchField = useRef<HTMLInputElement>(null);
  const editTriggerRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const feedbackRef = useRef<HTMLDivElement>(null);
  const focusFeedbackPendingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    clearOrdersToast();
    return () => {
      mountedRef.current = false;
    };
  }, [clearOrdersToast]);

  useEffect(() => {
    if (!focusFeedbackPendingRef.current || !demoOrderFeedback) return;
    focusFeedbackPendingRef.current = false;
    feedbackRef.current?.focus();
  }, [demoOrderFeedback]);

  const actionFeedback = useMemo(() => {
    if (!demoOrderFeedback) return null;
    let guide: ContextualErrorGuide | null = null;
    if (demoOrderFeedback.kind === 'error') {
      if (demoOrderFeedback.action === 'revise') {
        guide = explainDemoReviseError(
          demoOrderFeedback.message,
          demoOrderFeedback.code,
          demoOrderFeedback.status ?? undefined,
        );
      } else if (demoOrderFeedback.action === 'cancel') {
        guide = explainDemoCancelError(demoOrderFeedback.message);
      }
    }
    return {
      kind: demoOrderFeedback.kind,
      message: demoOrderFeedback.message,
      guide,
    };
  }, [demoOrderFeedback]);

  useEffect(() => {
    setPage(1);
  }, [query, filter, sideFilter, sourceFilter, orderTypeFilter, periodFilter, sortKey, pageSize]);

  const nameIndex = useMemo(() => buildInstrumentNameIndex(instruments), [instruments]);
  const strategyNameIndex = useMemo(() => buildStrategyNameIndex(strategies), [strategies]);

  // 전체 원장 단일 순회 KPI 집계 (필터·페이지·도움말 변경과 독립)
  const summary = useMemo(() => computeDemoOrdersSummary(orders), [orders]);
  const realizedSummary = useMemo(
    () => computeOrdersRealizedPnlForDemo({ orders, positions, instruments }),
    [orders, positions, instruments],
  );

  const verifiedKstDateRef = useRef<{ instanceId: string; date: string | null }>({
    instanceId: serverInstanceId,
    date: referenceKstDate,
  });
  if (verifiedKstDateRef.current.instanceId !== serverInstanceId) {
    verifiedKstDateRef.current = { instanceId: serverInstanceId, date: referenceKstDate };
  } else if (referenceKstDate) {
    verifiedKstDateRef.current.date = referenceKstDate;
  } else if (statusPhase !== 'loading') {
    verifiedKstDateRef.current.date = null;
  }
  const periodResolution = resolvePeriodFilterState({
    period: periodFilter,
    referenceKstDate,
    lastVerifiedKstDate: verifiedKstDateRef.current.date,
    statusPhase,
  });
  const effectiveReferenceKstDate = periodResolution.effectiveReferenceKstDate;
  const periodUnavailable = periodResolution.unavailable;
  const periodReobserving = periodResolution.reobserving;

  // 다차원 필터 + 안정 정렬
  const filteredRows = useMemo(
    () =>
      filterAndSortDemoOrders(orders, nameIndex, {
        query,
        status: filter,
        side: sideFilter,
        source: sourceFilter,
        orderType: orderTypeFilter,
        period: periodFilter,
        sort: sortKey,
        referenceKstDate: effectiveReferenceKstDate,
      }),
    [orders, nameIndex, query, filter, sideFilter, sourceFilter, orderTypeFilter, periodFilter, sortKey, effectiveReferenceKstDate],
  );

  // 페이지네이션 (범위 초과 자동 clamp)
  const pagination = useMemo(() => paginateOrders(filteredRows, page, pageSize), [filteredRows, page, pageSize]);

  const { currentDailyLoss, demoDailyLossRemaining, lossLimitHit, activeDemoStrategies } = useMemo(() => {
    const eq = equity({ cash, positions, instruments } as State);
    const loss = Math.max(0, startingEquity - eq);
    return {
      currentDailyLoss: loss,
      demoDailyLossRemaining: Math.max(0, riskDailyLoss - loss),
      lossLimitHit: loss >= riskDailyLoss,
      activeDemoStrategies: strategies.filter(s => s.active && (s.environment ?? 'demo') === 'demo').length,
    };
  }, [cash, positions, instruments, startingEquity, riskDailyLoss, strategies]);

  const filtered = hasAnyActiveFilter({
    query,
    status: filter,
    side: sideFilter,
    source: sourceFilter,
    orderType: orderTypeFilter,
    period: periodFilter,
  });
  const extraFilterCount = countActiveExtraFilters({
    side: sideFilter,
    source: sourceFilter,
    orderType: orderTypeFilter,
    period: periodFilter,
    sort: sortKey,
  });

  const total = orders.length;
  const resultCount = filteredRows.length;
  const hasSnapshot = available || Boolean(statusLastSuccessAt);
  const snapshotState: OrderSnapshotState = available ? 'live' : statusLastSuccessAt ? 'stale' : 'unobserved';
  const snapshotStateLabel = getSnapshotStateLabel('demo', snapshotState);
  const showControls = Boolean(total) || (hasSnapshot && filtered);
  const canExport = snapshotState !== 'unobserved' && !periodUnavailable && !periodReobserving;

  const closeEdit = useCallback((restoreFocusToId?: string) => {
    setEditDraft(null);
    if (restoreFocusToId) {
      window.queueMicrotask(() => {
        const trigger = editTriggerRefs.current.get(restoreFocusToId);
        if (trigger && trigger.isConnected) {
          trigger.focus();
        } else {
          feedbackRef.current?.focus();
        }
      });
    }
  }, []);

  useEffect(() => {
    registerSearchFocus(() => {
      if (!searchField.current) return false;
      searchField.current.focus();
      return true;
    });
    return () => registerSearchFocus(null);
  }, [registerSearchFocus]);

  useEffect(() => {
    registerEscHandler(() => {
      if (!editDraft) return false;
      if (busy || Boolean(mutating)) return true;
      const targetId = editDraft.orderId;
      closeEdit(targetId);
      return true;
    });
    return () => registerEscHandler(null);
  }, [busy, closeEdit, editDraft, mutating, registerEscHandler]);

  function clearConditions() {
    setQuery('');
    setSideFilter('all');
    setSourceFilter('all');
    setOrderTypeFilter('all');
    setPeriodFilter('all');
    setSortKey('default');
    setPage(1);
    if (filter !== 'all') setFilter('all');
    searchField.current?.focus();
  }

  function openEdit(order: Order) {
    if (!available || periodReobserving || busy || Boolean(mutating) || order.status !== 'pending' || order.orderType === 'MARKET') {
      return;
    }
    setDemoOrderFeedback(null);
    setEditDraft({
      orderId: order.id,
      code: order.code,
      side: order.side,
      // 편집 시작 시점의 버전 토큰을 고정해 폴링 중 무경고 덮어쓰기를 차단한다.
      expectedRevisedAt: order.revisedAt ?? order.createdAt,
      originalPrice: order.price,
      originalQty: order.qty,
      price: String(order.price),
      qty: String(order.qty),
    });
  }

  async function submitRevise(event: FormEvent) {
    event.preventDefault();
    if (!available || periodReobserving || !editDraft || busy || Boolean(mutating)) return;

    const liveOrder = orders.find(
      o => o.id === editDraft.orderId && o.status === 'pending' && o.orderType !== 'MARKET',
    );
    if (!liveOrder) {
      focusFeedbackPendingRef.current = true;
      setDemoOrderFeedback({
        kind: 'error',
        message: '대상 주문이 이미 체결·취소되었거나 정정 대상에서 제외되어 전송을 차단했습니다.',
        code: 'demo-order-not-pending',
        status: 409,
        action: 'revise',
      });
      closeEdit();
      return;
    }

    const nextPrice = Number(editDraft.price);
    const nextQty = Number(editDraft.qty);
    if (
      !Number.isSafeInteger(nextPrice)
      || nextPrice < 1
      || nextPrice > 10_000_000
      || !Number.isSafeInteger(nextQty)
      || nextQty < 1
      || nextQty > 100_000
    ) {
      setDemoOrderFeedback({
        kind: 'error',
        message: '정정 수량(1~100,000주)과 지정가(1~10,000,000원) 범위를 확인하세요.',
        code: 'demo-order-invalid',
        status: 400,
        action: 'revise',
      });
      return;
    }

    if (nextPrice === liveOrder.price && nextQty === liveOrder.qty && (liveOrder.revisedAt ?? liveOrder.createdAt) === editDraft.expectedRevisedAt) {
      setDemoOrderFeedback({
        kind: 'error',
        message: '입력한 정정 가격과 수량이 기존 주문과 동일합니다.',
        code: 'demo-order-unchanged',
        status: 400,
        action: 'revise',
      });
      return;
    }

    const targetId = editDraft.orderId;
    const pinnedToken = editDraft.expectedRevisedAt;
    setMutating({ kind: 'revise', orderId: targetId });
    setDemoOrderFeedback(null);
    focusFeedbackPendingRef.current = true;

    try {
      const result = await actJson(
        'orders/revise',
        {
          id: targetId,
          qty: nextQty,
          price: nextPrice,
          expectedRevisedAt: pinnedToken,
          requestId: crypto.randomUUID(),
        },
        {
          timeoutMs: 15_000,
          interpretOutcome: res => {
            if (res.notSent && !res.busyBlocked) {
              const msg = '최신 로컬 상태를 확인한 뒤 다시 시도하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.timedOut) {
              const msg = '정정 결과 미확인 (확인 필요) · 응답 대기 시간(15초)을 초과해 서버 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.networkError) {
              const msg = '정정 결과 미확인 (확인 필요) · 네트워크 응답을 받지 못해 서버 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.ok && res.status === 200) {
              const checked = validateDemoReviseSuccessBody(res.body, {
                id: targetId,
                qty: nextQty,
                price: nextPrice,
              });
              if (!checked.valid) {
                const msg = '정정 결과 미확인 (확인 필요) · 서버 응답 형식이 계약과 일치하지 않습니다. 최신 원장을 확인하세요.';
                return {
                  feedback: { kind: 'error', message: msg },
                  toastText: msg,
                  toastError: true,
                };
              }
              if (res.refreshFailed) {
                const msg = '정정 결과 미확인 (확인 필요) · 정정 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다. 원장을 새로고침해 확인하세요.';
                return {
                  feedback: { kind: 'error', message: msg },
                  toastText: msg,
                  toastError: true,
                };
              }
              return {
                feedback: { kind: 'status', message: checked.message },
                toastText: checked.message,
                toastError: false,
              };
            }
            if (res.status !== null && res.status >= 200 && res.status < 300) {
              const msg = `정정 결과 미확인 (확인 필요) · 계약 외 응답 상태(${res.status})로 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.`;
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.status !== null && res.status >= 500) {
              const msg = '정정 결과 미확인 (확인 필요) · 서버 응답 오류(5xx)로 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            const bodyRecord = res.body && typeof res.body === 'object' && !Array.isArray(res.body)
              ? (res.body as { error?: unknown })
              : null;
            const errorMessage =
              typeof bodyRecord?.error === 'string' && bodyRecord.error.trim()
                ? bodyRecord.error
                : res.status === 409
                  ? '동시 수정 충돌 또는 상태 변경으로 주문을 정정할 수 없습니다.'
                  : res.status === 404
                    ? '정정 대상 주문을 찾지 못했습니다.'
                    : '정정 입력 조건을 확인하세요.';
            return {
              feedback: {
                kind: 'error',
                message: errorMessage,
                code: res.code,
                status: res.status,
                action: 'revise',
              },
              toastText: errorMessage,
              toastError: true,
            };
          },
        },
      );

      if (result.busyBlocked) {
        focusFeedbackPendingRef.current = false;
        return;
      }

      if (!mountedRef.current) return;
      const keepDraftOpen =
        (result.notSent && !result.busyBlocked)
        || (!result.ok && !result.networkError && !result.timedOut && result.status === 400);
      if (!keepDraftOpen) {
        setEditDraft(null);
      }
    } finally {
      if (mountedRef.current) setMutating(null);
    }
  }

  async function cancelDemoOrder(order: Order) {
    if (!available || periodReobserving || busy || Boolean(mutating) || order.status !== 'pending') return;
    setMutating({ kind: 'cancel', orderId: order.id });
    setDemoOrderFeedback(null);
    focusFeedbackPendingRef.current = true;

    try {
      const result = await actJson(
        'orders/cancel',
        { id: order.id },
        {
          timeoutMs: 15_000,
          interpretOutcome: res => {
            if (res.notSent && !res.busyBlocked) {
              const msg = '최신 로컬 상태를 확인한 뒤 다시 시도하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.timedOut) {
              const msg = '취소 결과 미확인 (확인 필요) · 응답 대기 시간(15초)을 초과해 취소 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.networkError) {
              const msg = '취소 결과 미확인 (확인 필요) · 네트워크 응답을 받지 못해 취소 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.ok && res.status === 200) {
              const checked = validateDemoCancelSuccessBody(res.body);
              if (!checked.valid) {
                const msg = '취소 결과 미확인 (확인 필요) · 서버 응답 형식이 계약과 일치하지 않습니다. 최신 원장을 확인하세요.';
                return {
                  feedback: { kind: 'error', message: msg },
                  toastText: msg,
                  toastError: true,
                };
              }
              if (res.refreshFailed) {
                const msg = '취소 결과 미확인 (확인 필요) · 취소 응답은 받았으나 최신 상태를 다시 확인하지 못했습니다. 원장을 새로고침해 확인하세요.';
                return {
                  feedback: { kind: 'error', message: msg },
                  toastText: msg,
                  toastError: true,
                };
              }
              return {
                feedback: { kind: 'status', message: checked.message },
                toastText: checked.message,
                toastError: false,
              };
            }
            if (res.status !== null && res.status >= 200 && res.status < 300) {
              const msg = `취소 결과 미확인 (확인 필요) · 계약 외 응답 상태(${res.status})로 취소 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.`;
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            if (res.status !== null && res.status >= 500) {
              const msg = '취소 결과 미확인 (확인 필요) · 서버 응답 오류(5xx)로 취소 반영 여부를 확정할 수 없습니다. 최신 원장을 확인하세요.';
              return {
                feedback: { kind: 'error', message: msg },
                toastText: msg,
                toastError: true,
              };
            }
            const bodyRecord = res.body && typeof res.body === 'object' && !Array.isArray(res.body)
              ? (res.body as { error?: unknown })
              : null;
            const errorMessage =
              typeof bodyRecord?.error === 'string' && bodyRecord.error.trim()
                ? bodyRecord.error
                : '미체결 주문을 취소할 수 없습니다.';
            return {
              feedback: {
                kind: 'error',
                message: errorMessage,
                status: res.status,
                action: 'cancel',
              },
              toastText: errorMessage,
              toastError: true,
            };
          },
        },
      );

      if (result.busyBlocked) {
        focusFeedbackPendingRef.current = false;
        return;
      }

      if (mountedRef.current && editDraft?.orderId === order.id && !result.notSent) {
        setEditDraft(null);
      }
    } finally {
      if (mountedRef.current) setMutating(null);
    }
  }

  function handleExport(format: 'csv' | 'json') {
    if (snapshotState === 'unobserved' || periodUnavailable || periodReobserving) return;
    const now = getServerNow();
    const input = {
      orders: filteredRows,
      totalLedgerCount: total,
      nameIndex,
      snapshotState,
      serverNow: now,
      ledgerReadAt: statusLastSuccessAt,
      filtered,
      periodFilter,
      sort: sortKey,
    };
    const filename = buildOrdersExportFilename('demo', now, format);
    if (format === 'csv') {
      downloadTextFile(filename, buildDemoExportCsv(input), 'text/csv;charset=utf-8');
    } else {
      downloadTextFile(filename, JSON.stringify(buildDemoExportPayload(input), null, 2), 'application/json;charset=utf-8');
    }
    setExportNotice(
      `${format.toUpperCase()} 내보내기 완료 (${filteredRows.length}건 · ${snapshotStateLabel} · ${filename})`,
    );
  }

  const editingTargetInCurrentPage = editDraft
    ? pagination.rows.some(o => o.id === editDraft.orderId && o.status === 'pending' && o.orderType !== 'MARKET')
    : false;
  const editingLiveOrder = editDraft ? orders.find(o => o.id === editDraft.orderId) : undefined;
  const editingOrderDisappeared = Boolean(
    editDraft && (!editingLiveOrder || editingLiveOrder.status !== 'pending' || editingLiveOrder.orderType === 'MARKET'),
  );

  const clearButton = (
    <button type="button" className="text-link" onClick={clearConditions}>
      조건 지우기
    </button>
  );
  const noMatch = <Empty title="검색 조건에 맞는 주문이 없습니다">{clearButton}</Empty>;

  return (
    <Panel
      className="current-orders"
      title="DEMO 주문 내역"
      action={
        <div className="orders-panel-actions">
          <button
            ref={helpToggleRef}
            type="button"
            className={`button small-button ${helpOpen ? 'primary' : 'secondary'} orders-help-toggle`}
            aria-expanded={helpOpen}
            aria-controls={helpOpen ? helpPanelId : undefined}
            onClick={onToggleHelp}
          >
            <BookOpen size={14} aria-hidden="true" />
            사용방법 도움말
          </button>
        </div>
      }
    >
      {helpOpen && <OrdersHelpPanel panelId={helpPanelId} onClose={onCloseHelp} />}

      {statusPhase === 'loading' && <p role="status">DEMO 주문 확인 중…</p>}
      {!available && statusPhase !== 'loading' && (
        <p role="status" className="notice warning">
          {statusLastSuccessAt
            ? '이전에 확인한 DEMO 주문입니다. 최신 주문 상태를 확인할 수 없습니다.'
            : 'DEMO 주문 내역 미확인 · 로컬 상태를 확인해야 합니다.'}
        </p>
      )}
      {hasSnapshot && (
        <p className="order-counts">
          로컬 DEMO · 전체 {summary.total}건 · 미체결 {summary.pending}건 · 체결 {summary.filled}건
          {!available && ' · 이전 스냅샷'}
        </p>
      )}

      {hasSnapshot && (
        <section className="orders-kpi-strip" aria-label="DEMO 원장 요약 지표">
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">총 주문 (DEMO 원장 전체)</span>
            <strong className="orders-kpi-value">{summary.total.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">매수 {summary.buyCount} · 매도 {summary.sellCount}</small>
          </article>
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">미체결 · 매수 예약</span>
            <strong className="orders-kpi-value">{summary.pending.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">DEMO 예약 {won(summary.pendingBuyReserved)}원</small>
          </article>
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">체결</span>
            <strong className="orders-kpi-value">{summary.filled.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">체결 총액 {won(summary.filledBuyAmt + summary.filledSellAmt)}원</small>
          </article>
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">취소 · 출처</span>
            <strong className="orders-kpi-value">{summary.cancelled.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">수동 {summary.manualCount} · 전략 {summary.strategyCount}</small>
          </article>
        </section>
      )}

      {hasSnapshot && (realizedSummary.closedCount > 0 || realizedSummary.unmatchedSellCount > 0) && (
        <section className="orders-perf-strip" aria-label="DEMO 매칭 실현손익 요약">
          <div className="orders-perf-metrics">
            <span>
              매칭 실현 순손익{' '}
              <strong
                className={
                  realizedSummary.matchedNetPnlWon > 0
                    ? 'up'
                    : realizedSummary.matchedNetPnlWon < 0
                      ? 'down'
                      : ''
                }
              >
                {realizedSummary.matchedNetPnlWon > 0 ? '+' : ''}
                {won(realizedSummary.matchedNetPnlWon)}원
              </strong>
            </span>
            <span>
              승률{' '}
              <strong>
                {realizedSummary.winRatePct !== null
                  ? `${realizedSummary.winRatePct.toFixed(1)}% (${realizedSummary.winCount}승 ${realizedSummary.lossCount}패)`
                  : '—'}
              </strong>
            </span>
            {realizedSummary.unmatchedSellCount > 0 && (
              <span>이월·원가 미확인 {realizedSummary.unmatchedSellCount}건 제외</span>
            )}
            <span className="orders-perf-scope">현재 탭 로컬 원장 기준 (전체 계좌 통합 체결 원장은 포트폴리오 참조)</span>
          </div>
          <Link className="text-link" to="/portfolio?environment=demo&tab=trades">
            매매 손익·승률 상세
          </Link>
        </section>
      )}

      {showControls && (
        <div className="orders-unified-toolbar" role="region" aria-label="주문 세부 필터 및 표시 제어">
          <div className="orders-toolbar-primary">
            <label className="field">
              주문 종목 검색
              <input
                ref={searchField}
                type="search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="종목명·코드·주문 ID·요청 ID"
              />
            </label>
            <label className="field">
              상태 필터
              <select value={filter} onChange={e => setFilter(e.target.value)}>
                {DEMO_STATUS_FILTERS.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button secondary small-button orders-more-toggle"
              aria-expanded={moreFiltersOpen}
              onClick={() => setMoreFiltersOpen(open => !open)}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              추가 필터{extraFilterCount > 0 ? ` (${extraFilterCount})` : ''}
            </button>
          </div>

          <div className={`orders-toolbar-secondary${moreFiltersOpen ? ' is-open' : ''}`}>
            <div className="orders-sub-filters">
              <div className="orders-chip-group" role="group" aria-label="매매 방향 필터">
                {([
                  ['all', '전체'],
                  ['buy', '매수'],
                  ['sell', '매도'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`orders-chip${sideFilter === id ? ' active' : ''}`}
                    aria-pressed={sideFilter === id}
                    onClick={() => setSideFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="orders-chip-group" role="group" aria-label="주문 출처 필터">
                {([
                  ['all', '전체'],
                  ['manual', '수동 주문'],
                  ['strategy', '전략 주문'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`orders-chip${sourceFilter === id ? ' active' : ''}`}
                    aria-pressed={sourceFilter === id}
                    onClick={() => setSourceFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="orders-compact-select">
                <span className="sr-only">주문 유형 필터</span>
                <select
                  aria-label="주문 유형 필터"
                  value={orderTypeFilter}
                  onChange={e => setOrderTypeFilter(e.target.value as OrderTypeFilter)}
                >
                  <option value="all">전체 유형</option>
                  <option value="limit">지정가</option>
                  <option value="market">시장가</option>
                </select>
              </label>
              <label className="orders-compact-select">
                <span className="sr-only">KST 기간 필터</span>
                <select
                  aria-label="KST 기간 필터"
                  value={periodFilter}
                  onChange={e => setPeriodFilter(e.target.value as OrderPeriodFilter)}
                >
                  <option value="all">전체 기간</option>
                  <option value="today">오늘 (KST)</option>
                  <option value="7d">최근 7일</option>
                  <option value="30d">최근 30일</option>
                </select>
              </label>
              <label className="orders-compact-select">
                <span className="sr-only">주문 정렬</span>
                <select
                  aria-label="주문 정렬"
                  value={sortKey}
                  onChange={e => setSortKey(e.target.value as OrderSortKey)}
                >
                  <option value="default">기본순</option>
                  <option value="newest">최신순</option>
                  <option value="oldest">오래된순</option>
                  <option value="amount-desc">금액 높은순</option>
                  <option value="qty-desc">수량 많은순</option>
                  <option value="code-asc">종목코드순</option>
                </select>
              </label>
            </div>

            <div className="orders-export-group" aria-label="로컬 파일 내보내기">
              <span className="orders-export-meta">
                {periodUnavailable
                  ? '기준 시각 미확인 · 기간 필터 해제 후 내보내기 가능'
                  : periodReobserving
                    ? '기준 시각 재확인 중 · 확인 완료 후 내보내기 가능'
                    : <>필터 결과 {resultCount}건{snapshotState !== 'live' ? ` · ${snapshotStateLabel}` : ''}</>}
              </span>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!canExport}
                aria-label="필터 결과 CSV 내보내기"
                onClick={() => handleExport('csv')}
              >
                <Download size={13} aria-hidden="true" />
                CSV
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!canExport}
                aria-label="필터 결과 JSON 내보내기"
                onClick={() => handleExport('json')}
              >
                <Download size={13} aria-hidden="true" />
                JSON
              </button>
            </div>
          </div>

          {resultCount > 20 && (
            <div className="orders-pagination">
              <span className="orders-page-range">
                {pagination.rangeStart}–{pagination.rangeEnd} / 총 {resultCount}건
              </span>
              <div className="orders-page-actions">
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={pageSize === 'all' || pagination.currentPage <= 1}
                  onClick={() => setPage(Math.max(1, pagination.currentPage - 1))}
                >
                  이전 페이지
                </button>
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={pageSize === 'all' || pagination.currentPage >= pagination.totalPages}
                  onClick={() => setPage(Math.min(pagination.totalPages, pagination.currentPage + 1))}
                >
                  다음 페이지
                </button>
                <select
                  aria-label="페이지당 표시 건수"
                  value={pageSize}
                  onChange={e => setPageSize(e.target.value as PageSizeOption)}
                >
                  <option value="20">20건씩</option>
                  <option value="50">50건씩</option>
                  <option value="all">전체 보기</option>
                </select>
              </div>
            </div>
          )}
        </div>
      )}

      {filtered && Boolean(total) && !periodUnavailable && !periodReobserving && (
        <p className="order-counts" role="status">
          검색 결과 {resultCount}건 / 전체 {total}건
          {resultCount > 0 && <> · {clearButton}</>}
        </p>
      )}
      {periodReobserving && (
        <div className="orders-period-unavailable notice" role="status">
          <span>
            <Badge tone="amber">기준 시각 재확인 중</Badge>{' '}
            서버 시각을 다시 확인하고 있습니다. 확인 전까지 직전 기준일({formatTradeDate(effectiveReferenceKstDate)})로 표시하며 내보내기·변경 작업은 잠깁니다.
          </span>
          <button
            type="button"
            className="text-link"
            onClick={() => setPeriodFilter('all')}
          >
            전체 기간으로 보기
          </button>
        </div>
      )}
      {periodUnavailable && (
        <div className="orders-period-unavailable notice warning" role="status">
          <span>기준 시각 미확인 — 서버 연결 확인 후 기간 필터를 적용할 수 있습니다.</span>
          <button
            type="button"
            className="text-link"
            onClick={() => setPeriodFilter('all')}
          >
            전체 기간으로 보기
          </button>
        </div>
      )}
      {exportNotice && (
        <p className="orders-export-feedback" role="status">
          {exportNotice}
        </p>
      )}

      {actionFeedback && (
        <div
          ref={feedbackRef}
          tabIndex={-1}
          className={`orders-action-feedback ${actionFeedback.kind === 'error' ? 'is-error' : 'is-success'}`}
          role={actionFeedback.kind === 'error' ? 'alert' : 'status'}
        >
          <p className="orders-action-feedback-main">{actionFeedback.message}</p>
          {actionFeedback.guide && (
            <dl className="orders-action-guide" aria-label="주문 처리 오류 원인 및 해결 안내">
              <div>
                <dt>원인</dt>
                <dd>{actionFeedback.guide.cause}</dd>
              </div>
              <div>
                <dt>해결</dt>
                <dd>
                  {actionFeedback.guide.solution}
                  {actionFeedback.guide.actionTo && actionFeedback.guide.actionLabel && (
                    <>
                      {' '}
                      <Link className="text-link" to={actionFeedback.guide.actionTo}>
                        {actionFeedback.guide.actionLabel} ↗
                      </Link>
                    </>
                  )}
                </dd>
              </div>
            </dl>
          )}
        </div>
      )}

      {editDraft && (!editingTargetInCurrentPage || editingOrderDisappeared) && (
        <div className="orders-revise-orphan" role="status">
          <p>
            {editingOrderDisappeared
              ? `정정 중이던 주문(${editDraft.orderId})이 이미 체결·취소되어 정정할 수 없습니다.`
              : `정정 중이던 주문(${editDraft.orderId})이 현재 필터·페이지 밖에 있습니다. 안전을 위해 편집을 닫거나 필터를 초기화하세요.`}
          </p>
          <button
            type="button"
            className="button secondary small-button"
            disabled={busy || Boolean(mutating)}
            onClick={() => closeEdit(editDraft.orderId)}
          >
            정정 닫기
          </button>
        </div>
      )}

      {periodUnavailable ? null : filteredRows.length > 0 ? (
        <CurrentOrderTable demo busy={periodReobserving}>
          {pagination.rows.map(o => {
            const name = nameIndex.get(o.code) ?? o.code;
            const filledQty = o.status === 'filled' ? o.qty : 0;
            const remainingQty = o.status === 'pending' ? o.qty : 0;
            const fillPct = calcFillProgressPct(filledQty, o.qty);
            const isEditingThis = editDraft?.orderId === o.id && o.status === 'pending' && o.orderType !== 'MARKET';
            const isCancellingThis = mutating?.kind === 'cancel' && mutating.orderId === o.id;
            const isRevisingThis = mutating?.kind === 'revise' && mutating.orderId === o.id;
            const orderChangedWhileEditing =
              isEditingThis && (o.revisedAt ?? o.createdAt) !== editDraft.expectedRevisedAt;
            const sourceLabel = o.source === 'manual' ? '수동 주문' : strategyNameIndex.get(o.source) ?? '전략 주문';

            return (
              <DemoOrderRowGroup
                key={o.id}
                order={o}
                name={name}
                filledQty={filledQty}
                remainingQty={remainingQty}
                fillPct={fillPct}
                sourceLabel={sourceLabel}
                realizedBadge={o.side === 'sell' && o.status === 'filled' ? realizedSummary.bySellKey.get(o.id) : undefined}
                available={available}
                busy={busy}
                mutatingAny={Boolean(mutating)}
                periodReobserving={periodReobserving}
                isCancellingThis={isCancellingThis}
                isRevisingThis={isRevisingThis}
                isEditingThis={isEditingThis}
                editDraft={isEditingThis ? editDraft : null}
                orderChangedWhileEditing={orderChangedWhileEditing}
                onSetTriggerRef={el => {
                  if (el) editTriggerRefs.current.set(o.id, el);
                  else editTriggerRefs.current.delete(o.id);
                }}
                onOpenEdit={() => openEdit(o)}
                onCancelOrder={() => void cancelDemoOrder(o)}
                onReloadLatest={() => openEdit(o)}
                onChangePrice={val => setEditDraft(prev => (prev ? { ...prev, price: val } : prev))}
                onChangeQty={val => setEditDraft(prev => (prev ? { ...prev, qty: val } : prev))}
                onSubmitRevise={submitRevise}
                onCloseEdit={() => closeEdit(o.id)}
              />
            );
          })}
        </CurrentOrderTable>
      ) : total > 0 && filtered ? (
        noMatch
      ) : (
        available && (
          <Empty title="아직 주문이 없습니다">
            <Link to="/trade?mode=demo">DEMO 연습</Link>에서 DEMO 주문을 확인하세요.
          </Empty>
        )
      )}

      <div className="order-playback">
        <span>미체결 취소는 DEMO 예약을 해제합니다. 다음 봉을 재생하면 체결 조건을 평가합니다.</span>
        <button
          type="button"
          disabled={busy || !available || Boolean(mutating) || periodReobserving}
          className="button secondary"
          onClick={() => void act('tick').catch(() => {})}
        >
          다음 데모 봉 재생
        </button>
      </div>

      {!showControls && (
        <div className="orders-export-bar" role="region" aria-label="주문 내보내기 상태">
          <span className="orders-export-meta">
            {periodUnavailable
              ? '기준 시각 미확인 · 기간 필터 해제 후 내보내기 가능'
              : periodReobserving
                ? '기준 시각 재확인 중 · 확인 완료 후 내보내기 가능'
                : canExport
                  ? `확정 원장 0건 · ${snapshotState === 'live' ? '내보내기 가능' : snapshotStateLabel}`
                  : '원장 미확인 · 조회 성공 후 내보내기 가능'}
          </span>
          <div className="orders-export-group">
            <button
              type="button"
              className="button secondary small-button"
              disabled={!canExport}
              aria-label="필터 결과 CSV 내보내기"
              onClick={() => handleExport('csv')}
            >
              <Download size={13} aria-hidden="true" />
              CSV
            </button>
            <button
              type="button"
              className="button secondary small-button"
              disabled={!canExport}
              aria-label="필터 결과 JSON 내보내기"
              onClick={() => handleExport('json')}
            >
              <Download size={13} aria-hidden="true" />
              JSON
            </button>
          </div>
        </div>
      )}

      {pendingDemoRequest && (() => {
        const matchedPendingOrder = orders.find(o => o.requestId === pendingDemoRequest.requestId);
        const pendingOrderType = pendingDemoRequest.orderType ?? 'LIMIT';
        const matchedOrderType = matchedPendingOrder?.orderType ?? 'LIMIT';
        const exactPendingMatch = Boolean(
          matchedPendingOrder
          && matchedPendingOrder.code === pendingDemoRequest.code
          && matchedPendingOrder.side === pendingDemoRequest.side
          && matchedPendingOrder.qty === pendingDemoRequest.qty
          && matchedOrderType === pendingOrderType
          && (pendingOrderType === 'MARKET' || matchedPendingOrder.price === pendingDemoRequest.price),
        );
        const reconcileText = matchedPendingOrder
          ? exactPendingMatch
            ? `원장 접수 확인됨 · 상태: ${orderStatus[matchedPendingOrder.status]}`
            : `요청 ID 충돌 (주문 조건 불일치) · 원장: ${matchedPendingOrder.code} ${matchedPendingOrder.side === 'buy' ? '매수' : '매도'} ${matchedPendingOrder.qty}주 × ${won(matchedPendingOrder.price)}원`
          : available
            ? '원장 미접수 확인 · 트레이딩 화면에서 재시도 가능'
            : '로컬 상태 연결 후 원장 대조 가능';
        return (
          <section className="orders-pending-reconcile" role="region" aria-label="보존된 DEMO 요청 원장 대조">
            <div className="orders-pending-head">
              <h3>보존된 DEMO 요청 원장 대조</h3>
              <Badge tone={exactPendingMatch ? 'teal' : 'amber'}>
                {matchedPendingOrder ? (exactPendingMatch ? '원장 일치' : '조건 불일치') : available ? '미접수' : '대조 대기'}
              </Badge>
            </div>
            <p className="orders-pending-meta">
              {pendingDemoRequest.code} · {pendingDemoRequest.side === 'buy' ? '매수' : '매도'} ·{' '}
              {pendingOrderType === 'MARKET'
                ? `시장가 · ${pendingDemoRequest.qty}주`
                : `${pendingDemoRequest.qty}주 × ${won(pendingDemoRequest.price)}원`}{' '}
              · 요청 ID <code>{pendingDemoRequest.requestId}</code>
            </p>
            <div className="orders-pending-foot">
              <p role="status">{reconcileText}</p>
              <Link className="text-link" to={`/trade?mode=demo&code=${encodeURIComponent(pendingDemoRequest.code)}`}>
                DEMO 연습 주문 화면으로 이동
              </Link>
            </div>
          </section>
        );
      })()}

      {hasSnapshot && (
        <section className="orders-hub" role="region" aria-label="주문·체결 분석 및 원장 진단 허브">
          <div className="orders-hub-grid">
            <article className="orders-hub-card">
              <h3>DEMO 주문 구성 요약</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>총 주문 · 현재 일치</dt>
                  <dd>
                    총 주문 {summary.total}건 · 현재 일치 {resultCount}건
                  </dd>
                </div>
                <div>
                  <dt>상태별 분포</dt>
                  <dd>
                    미체결 {summary.pending}건 · 체결 {summary.filled}건 · 취소 {summary.cancelled}건
                  </dd>
                </div>
                <div>
                  <dt>매매 방향별</dt>
                  <dd>
                    매수 {summary.buyCount}건 · 매도 {summary.sellCount}건
                  </dd>
                </div>
                <div>
                  <dt>주문 출처별</dt>
                  <dd>
                    수동 {summary.manualCount}건 · 전략 {summary.strategyCount}건
                  </dd>
                </div>
              </dl>
            </article>
            <article className="orders-hub-card">
              <h3>DEMO 예약 및 체결 자금 분석</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>미체결 매수 예약 잠금 현금</dt>
                  <dd>
                    {won(summary.pendingBuyReserved)}원 · 예약 제외 가용 현금{' '}
                    {won(Math.max(0, cash - summary.pendingBuyReserved))}원
                  </dd>
                </div>
                <div>
                  <dt>미체결 매도 예약 잠금 수량</dt>
                  <dd>{summary.pendingSellQty.toLocaleString('ko-KR')}주</dd>
                </div>
                <div>
                  <dt>누적 체결 총액</dt>
                  <dd>
                    매수 체결 {won(summary.filledBuyAmt)}원 · 매도 체결 {won(summary.filledSellAmt)}원
                    {summary.unpricedFilledCount > 0 ? ` (체결가 미확인 ${summary.unpricedFilledCount}건 제외)` : ''}
                  </dd>
                </div>
                <div>
                  <dt>누적 수수료 및 단가 개선</dt>
                  <dd>
                    누적 수수료 {won(summary.totalFees)}원
                    {summary.totalTaxes > 0 ? ` · 누적 거래세 ${won(summary.totalTaxes)}원` : ''} · 지정가 대비{' '}
                    {summary.improvementText}
                  </dd>
                </div>
              </dl>
            </article>
            <article className="orders-hub-card">
              <h3>DEMO 위험 한도 및 연계 화면</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>신규 주문 제어</dt>
                  <dd>
                    {!available
                      ? '로컬 상태 미확인 (차단)'
                      : riskHalted
                        ? '긴급정지 켜짐 (차단)'
                        : lossLimitHit
                          ? '일일 손실 한도 도달 (차단)'
                          : '정상 (주문 가능)'}
                  </dd>
                </div>
                <div>
                  <dt>공통 한도</dt>
                  <dd>
                    1회 {won(riskMaxOrder)}원 · 종목별 {won(riskMaxPosition)}원
                  </dd>
                </div>
                <div>
                  <dt>일일 손실 한도 여유액</dt>
                  <dd>
                    {won(demoDailyLossRemaining)}원 / {won(riskDailyLoss)}원 (현재 손실 {won(currentDailyLoss)}원)
                  </dd>
                </div>
                <div>
                  <dt>데모 봉 · 전략</dt>
                  <dd>
                    봉 #{tick} · 활성 DEMO 전략 {activeDemoStrategies}개
                  </dd>
                </div>
              </dl>
              <div className="orders-hub-links">
                <Link className="text-link" to="/trade?mode=demo">
                  DEMO 연습 주문
                </Link>
                <Link className="text-link" to="/portfolio?environment=demo">
                  포트폴리오
                </Link>
                <Link className="text-link" to="/strategies?environment=demo">
                  자동매매 전략
                </Link>
                <Link className="text-link" to="/risk">
                  위험관리
                </Link>
              </div>
            </article>
          </div>
        </section>
      )}
    </Panel>
  );
});

/** DEMO 주문 단건 행 + 인라인 정정 폼 행. */
function DemoOrderRowGroup({
  order: o,
  name,
  filledQty,
  remainingQty,
  fillPct,
  sourceLabel,
  realizedBadge,
  available,
  busy,
  mutatingAny,
  periodReobserving,
  isCancellingThis,
  isRevisingThis,
  isEditingThis,
  editDraft,
  orderChangedWhileEditing,
  onSetTriggerRef,
  onOpenEdit,
  onCancelOrder,
  onReloadLatest,
  onChangePrice,
  onChangeQty,
  onSubmitRevise,
  onCloseEdit,
}: {
  order: Order;
  name: string;
  filledQty: number;
  remainingQty: number;
  fillPct: number;
  sourceLabel: string;
  realizedBadge?: OrderRealizedPnlBadge;
  available: boolean;
  busy: boolean;
  mutatingAny: boolean;
  periodReobserving: boolean;
  isCancellingThis: boolean;
  isRevisingThis: boolean;
  isEditingThis: boolean;
  editDraft: DemoEditDraft | null;
  orderChangedWhileEditing: boolean;
  onSetTriggerRef: (el: HTMLButtonElement | null) => void;
  onOpenEdit: () => void;
  onCancelOrder: () => void;
  onReloadLatest: () => void;
  onChangePrice: (value: string) => void;
  onChangeQty: (value: string) => void;
  onSubmitRevise: (event: FormEvent) => void;
  onCloseEdit: () => void;
}) {
  return (
    <>
      <tr role="row">
        <td role="cell" className="order-symbol">
          <div className="order-symbol-head">
            <Link className="stock-name" to={`/trade?mode=demo&code=${o.code}`}>
              {name}
            </Link>
            <span className={`order-side-badge ${o.side}`}>{o.side === 'buy' ? '매수' : '매도'}</span>
          </div>
          <small>
            {o.code} · {o.orderType === 'MARKET' ? '시장가' : `지정가 ${won(o.price)}원`}
            {o.revisedAt && ' · 정정됨'}
            {(o.tax ?? 0) > 0 && ` · 거래세 ${won(o.tax!)}원`}
          </small>
        </td>
        <td role="cell" className="order-status">
          <Badge tone={o.status === 'filled' ? 'teal' : 'neutral'}>{orderStatus[o.status]}</Badge>
          {o.orderType === 'MARKET' && <Badge tone="teal">시장가</Badge>}
          {o.revisedAt && <Badge tone="neutral">정정됨</Badge>}
        </td>
        <td role="cell" className="order-quantity">
          <span>
            {o.qty} / {filledQty} / {remainingQty}주
          </span>
          <span className="order-qty-progress" aria-hidden="true">
            <span className="order-qty-bar">
              <span className="order-qty-fill" style={{ width: `${fillPct}%` }} />
            </span>
            <small>{fillPct}%</small>
          </span>
        </td>
        <td role="cell" className="order-avg-price">
          {o.status === 'filled' && typeof o.filledPrice === 'number' ? `${won(o.filledPrice)}원` : '—'}
          {realizedBadge && (
            <div>
              <span
                className={`orders-realized-chip${realizedBadge.tone ? ` ${realizedBadge.tone}` : ''}`}
                data-testid="order-realized-pnl-chip"
              >
                {realizedBadge.label}
              </span>
            </div>
          )}
        </td>
        <td role="cell" className="order-observation">
          {o.filledAt ? (
            <span className="order-time-text">{formatKstDateTime(o.filledAt)}</span>
          ) : (
            <span className="order-time-text">{formatKstDateTime(o.createdAt)}</span>
          )}
        </td>
        <td role="cell" className="order-origin">
          {sourceLabel}
        </td>
        <td role="cell" className="order-management">
          {o.status === 'pending' ? (
            <div className="order-row-actions">
              {o.orderType !== 'MARKET' && (
                <button
                  ref={onSetTriggerRef}
                  type="button"
                  className="button secondary small-button"
                  disabled={busy || !available || mutatingAny || periodReobserving}
                  aria-expanded={isEditingThis}
                  onClick={onOpenEdit}
                >
                  <Pencil size={12} aria-hidden="true" />
                  정정
                </button>
              )}
              <button
                type="button"
                className="button secondary small-button"
                disabled={busy || !available || mutatingAny || periodReobserving}
                onClick={onCancelOrder}
              >
                {isCancellingThis ? '취소 중…' : '취소'}
              </button>
            </div>
          ) : (
            <span className="muted">취소 불가</span>
          )}
        </td>
        <td role="cell" className="order-detail">
          <details>
            <summary aria-label={`${name} DEMO 주문 상세`}>주문 상세</summary>
            <div className="order-detail-body">
              <dl>
                <dt>주문 ID</dt>
                <dd>{o.id}</dd>
                <dt>주문 유형</dt>
                <dd>{o.orderType === 'MARKET' ? '시장가 (즉시 체결)' : '지정가'}</dd>
                <dt>접수 (KST)</dt>
                <dd>{formatKstDateTime(o.createdAt)}</dd>
                {o.revisedAt && (
                  <>
                    <dt>최근 정정 (KST)</dt>
                    <dd>{formatKstDateTime(o.revisedAt)}</dd>
                  </>
                )}
                {o.filledAt && (
                  <>
                    <dt>체결 (KST)</dt>
                    <dd>{formatKstDateTime(o.filledAt)}</dd>
                  </>
                )}
                <dt>수수료</dt>
                <dd>{won(o.fee)}원</dd>
                {(o.tax ?? 0) > 0 && (
                  <>
                    <dt>거래세</dt>
                    <dd>{won(o.tax!)}원</dd>
                  </>
                )}
                <dt>출처</dt>
                <dd>{sourceLabel}</dd>
                <dt>앱 요청 ID</dt>
                <dd>{o.requestId}</dd>
                <dt>주문 금액</dt>
                <dd>{won(o.qty * o.price)}원</dd>
                {o.status === 'filled' && typeof o.filledPrice === 'number' && (() => {
                  const filledPrice = o.filledPrice;
                  const unitDiff = o.side === 'buy' ? o.price - filledPrice : filledPrice - o.price;
                  const diff = Math.round(unitDiff * o.qty);
                  const unitLabel = Math.abs(unitDiff).toLocaleString('ko-KR', { maximumFractionDigits: 20 });
                  const diffText =
                    o.orderType === 'MARKET'
                      ? '시장가 즉시 체결'
                      : diff > 0
                        ? `+${won(diff)}원 유리 (주당 ${unitLabel}원)`
                        : diff < 0
                          ? `-${won(Math.abs(diff))}원 불리 (주당 ${unitLabel}원)`
                          : '지정가 일치 (0원)';
                  return (
                    <>
                      <dt>체결 금액</dt>
                      <dd>{won(o.qty * filledPrice)}원</dd>
                      <dt>지정가 대비 체결 차액</dt>
                      <dd>{diffText}</dd>
                    </>
                  );
                })()}
              </dl>
            </div>
          </details>
        </td>
      </tr>

      {isEditingThis && editDraft && (
        <tr role="row" className="orders-revise-row">
          <td role="cell" colSpan={8}>
            <form
              className="orders-revise-form"
              aria-label={`${name} DEMO 미체결 주문 인라인 정정`}
              onSubmit={onSubmitRevise}
            >
              <div className="orders-revise-head">
                <strong>
                  {name} ({o.code}) · {o.side === 'buy' ? '매수' : '매도'} 미체결 지정가 정정
                </strong>
                <small>원본 {editDraft.originalQty}주 × {won(editDraft.originalPrice)}원</small>
              </div>
              {orderChangedWhileEditing && (
                <div className="orders-revise-stale" role="status">
                  <span>다른 경로에서 주문이 변경되었습니다. 최신 조건으로 다시 불러오거나 제출 시 충돌(409)이 확인됩니다.</span>
                  <button
                    type="button"
                    className="button secondary small-button"
                    disabled={isRevisingThis || !available || busy || mutatingAny || periodReobserving}
                    onClick={onReloadLatest}
                  >
                    최신값으로 다시 불러오기
                  </button>
                </div>
              )}
              <div className="orders-revise-fields">
                <label className="field">
                  정정 가격 (원)
                  <input
                    type="number"
                    min="1"
                    max="10000000"
                    step="1"
                    required
                    disabled={isRevisingThis}
                    value={editDraft.price}
                    onChange={e => onChangePrice(e.target.value)}
                  />
                </label>
                <label className="field">
                  정정 수량 (주)
                  <input
                    type="number"
                    min="1"
                    max="100000"
                    step="1"
                    required
                    disabled={isRevisingThis}
                    value={editDraft.qty}
                    onChange={e => onChangeQty(e.target.value)}
                  />
                </label>
                <div className="orders-revise-actions">
                  <button
                    type="submit"
                    className="button primary small-button"
                    disabled={busy || !available || mutatingAny || periodReobserving}
                  >
                    {isRevisingThis ? '정정 중…' : '정정 확인'}
                  </button>
                  <button
                    type="button"
                    className="button secondary small-button"
                    disabled={busy || mutatingAny}
                    onClick={onCloseEdit}
                  >
                    정정 취소
                  </button>
                </div>
              </div>
            </form>
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * KIS 모의 원장(현재 원장 · 지난 KIS 실행 기록) 워크스페이스 (`React.memo`로 1초 시계 tick 리렌더 완전 차단).
 */
const KisOrdersWorkspace = memo(function KisOrdersWorkspace({
  mode,
  instruments,
  paperManualMaxQty,
  riskHalted,
  statusPhase,
  connectionPhase,
  paperRiskUnresolved,
  realtimeReconciledAt,
  available,
  serverInstanceId,
  referenceKstDate,
  filter,
  setFilter,
  showHistory,
  getServerNow,
  helpOpen,
  helpPanelId,
  helpToggleRef,
  onToggleHelp,
  onCloseHelp,
  registerSearchFocus,
  registerEscHandler,
}: StableKisSliceProps & {
  filter: string;
  setFilter: (status: string) => void;
  showHistory: () => void;
  getServerNow: () => number;
  helpOpen: boolean;
  helpPanelId: string;
  helpToggleRef: RefObject<HTMLButtonElement | null>;
  onToggleHelp: () => void;
  onCloseHelp: () => void;
  registerSearchFocus: (fn: (() => boolean) | null) => void;
  registerEscHandler: (fn: (() => boolean) | null) => void;
}) {
  const history = mode === 'history';
  const [query, setQuery] = useState('');
  const [sideFilter, setSideFilter] = useState<OrderSideFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<OrderSourceFilter>('all');
  const [orderTypeFilter, setOrderTypeFilter] = useState<OrderTypeFilter>('all');
  const [periodFilter, setPeriodFilter] = useState<OrderPeriodFilter>('all');
  const [sortKey, setSortKey] = useState<OrderSortKey>('default');
  const [pageSize, setPageSize] = useState<PageSizeOption>('20');
  const [page, setPage] = useState(1);
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [ledger, setLedger] = useState<LedgerView>(emptyLedger);
  const [exportNotice, setExportNotice] = useState('');

  // 현재 KIS 원장 전용 단건 감사 타임라인 상태 (지난 실행에서는 호출 0회)
  const [auditMap, setAuditMap] = useState<Record<string, AuditRowState>>({});
  const auditControllersRef = useRef(new Map<string, AbortController>());
  const ledgerEpochRef = useRef(0);
  const ledgerGenerationRef = useRef(0);
  const auditRowSeqRef = useRef(new Map<string, number>());
  const detailRefs = useRef(new Map<string, HTMLDetailsElement | null>());
  const auditTriggerRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const lastOpenedAuditIdRef = useRef<string | null>(null);
  const searchField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPage(1);
  }, [query, filter, sideFilter, sourceFilter, orderTypeFilter, periodFilter, sortKey, pageSize]);

  // 원장 세대 변경·언마운트 시 진행 중 감사 요청 중단
  const abortAllAudits = useCallback(() => {
    ledgerEpochRef.current += 1;
    for (const controller of auditControllersRef.current.values()) {
      controller.abort();
    }
    auditControllersRef.current.clear();
    auditRowSeqRef.current.clear();
  }, []);

  useEffect(() => () => abortAllAudits(), [abortAllAudits]);

  // 인스턴스 변경 시 감사 캐시 초기화
  useEffect(() => {
    ledgerGenerationRef.current = 0;
    abortAllAudits();
    setAuditMap({});
  }, [abortAllAudits, serverInstanceId]);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLedger(old => ({ ...old, phase: 'loading' }));
    void (async () => {
      try {
        const response = await fetch(history ? '/api/kis/history' : '/api/kis/ledger', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
        });
        if (!response.ok) throw new Error('ledger');
        const data = await response.json();
        const result = history
          ? orderHistorySchema.parse(data)
          : { ...paperLedgerSchema.parse(data), unavailable: [], sourceCount: 1 };
        if (active) {
          const validNow = getValidServerNow(getServerNow());
          const readAt = validNow !== null ? new Date(validNow).toISOString() : null;
          const hadPriorLedger = ledgerGenerationRef.current > 0;
          const nextGen = ledgerGenerationRef.current + 1;
          ledgerGenerationRef.current = nextGen;

          setLedger({
            orders: result.orders,
            minimumRun: result.minimumRun,
            unavailable: result.unavailable,
            sourceCount: result.sourceCount,
            phase: 'ready',
            readAt,
            generation: nextGen,
          });

          if (!history && hadPriorLedger) {
            // 원장 재조회 시 진행 중 감사 요청은 중단하되 패널은 유지하고 재조회 안내로 전환한다.
            abortAllAudits();
            setAuditMap(oldMap => {
              const updated: Record<string, AuditRowState> = {};
              for (const [reqId, row] of Object.entries(oldMap)) {
                if (row.phase === 'ready' || row.phase === 'empty') {
                  updated[reqId] = { ...row, phase: 'stale' };
                } else if (row.phase === 'loading') {
                  updated[reqId] = row.open
                    ? {
                        ...row,
                        phase: 'error',
                        open: true,
                        error: '원장이 갱신되어 감사 조회를 중단했습니다. 다시 조회해 주세요.',
                      }
                    : {
                        ...row,
                        phase: 'idle',
                        open: false,
                        error: '',
                      };
                } else {
                  updated[reqId] = row;
                }
              }
              return updated;
            });
          }
        }
      } catch {
        if (active) setLedger(old => ({ ...old, phase: 'error' }));
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [abortAllAudits, getServerNow, history, reload, realtimeReconciledAt]);

  const fetchAuditTimeline = useCallback(
    async (requestId: string) => {
      if (history) return;
      const existingCtrl = auditControllersRef.current.get(requestId);
      existingCtrl?.abort();

      const controller = new AbortController();
      auditControllersRef.current.set(requestId, controller);
      const epoch = ledgerEpochRef.current;
      const rowSeq = (auditRowSeqRef.current.get(requestId) ?? 0) + 1;
      auditRowSeqRef.current.set(requestId, rowSeq);
      const currentLedgerGen = ledgerGenerationRef.current;
      lastOpenedAuditIdRef.current = requestId;

      setAuditMap(prev => ({
        ...prev,
        [requestId]: {
          phase: 'loading',
          open: true,
          entries: prev[requestId]?.entries ?? [],
          total: prev[requestId]?.total ?? 0,
          truncated: prev[requestId]?.truncated ?? false,
          error: '',
          ledgerGeneration: currentLedgerGen,
        },
      }));

      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 8000);

      const isStale = () =>
        epoch !== ledgerEpochRef.current || rowSeq !== auditRowSeqRef.current.get(requestId);

      try {
        const response = await fetch(`/api/kis/audit?requestId=${encodeURIComponent(requestId)}&view=timeline`, {
          signal: controller.signal,
        });
        if (isStale() || (controller.signal.aborted && !timedOut)) return;
        if (!response.ok) {
          setAuditMap(prev => ({
            ...prev,
            [requestId]: {
              phase: 'error',
              open: true,
              entries: [],
              total: 0,
              truncated: false,
              error: '감사 이력 조회 불가 · 원장 읽기에는 영향이 없으며 다시 조회할 수 있습니다.',
              ledgerGeneration: currentLedgerGen,
            },
          }));
          return;
        }
        const raw: unknown = await response.json().catch(() => null);
        if (isStale()) return;
        if (timedOut) {
          setAuditMap(prev => ({
            ...prev,
            [requestId]: {
              phase: 'error',
              open: true,
              entries: [],
              total: 0,
              truncated: false,
              error: '감사 이력 조회 시간이 초과되었습니다(8초). 다시 조회해 주세요.',
              ledgerGeneration: currentLedgerGen,
            },
          }));
          return;
        }
        if (controller.signal.aborted) return;
        const parsed = parseAuditTimelineStrict(raw);
        if (!parsed.ok) {
          // strict 검증 실패 시 응답을 상태·DOM·내보내기에 절대 넣지 않는다(raw 재조회 금지).
          setAuditMap(prev => ({
            ...prev,
            [requestId]: {
              phase: 'error',
              open: true,
              entries: [],
              total: 0,
              truncated: false,
              error: parsed.error,
              ledgerGeneration: currentLedgerGen,
            },
          }));
          return;
        }
        setAuditMap(prev => ({
          ...prev,
          [requestId]: {
            phase: parsed.entries.length === 0 ? 'empty' : 'ready',
            open: true,
            entries: parsed.entries,
            total: parsed.total,
            truncated: parsed.truncated,
            error: '',
            ledgerGeneration: currentLedgerGen,
          },
        }));
      } catch {
        if (isStale()) return;
        if (timedOut) {
          setAuditMap(prev => ({
            ...prev,
            [requestId]: {
              phase: 'error',
              open: true,
              entries: [],
              total: 0,
              truncated: false,
              error: '감사 이력 조회 시간이 초과되었습니다(8초). 다시 조회해 주세요.',
              ledgerGeneration: currentLedgerGen,
            },
          }));
          return;
        }
        if (controller.signal.aborted) return;
        setAuditMap(prev => ({
          ...prev,
          [requestId]: {
            phase: 'error',
            open: true,
            entries: [],
            total: 0,
            truncated: false,
            error: '감사 이력 조회 불가 · 연결을 확인한 뒤 다시 조회하세요.',
            ledgerGeneration: currentLedgerGen,
          },
        }));
      } finally {
        window.clearTimeout(timeoutId);
        if (auditControllersRef.current.get(requestId) === controller) {
          auditControllersRef.current.delete(requestId);
        }
      }
    },
    [history],
  );

  const handleToggleAudit = useCallback(
    (requestId: string) => {
      if (history) return;
      const current = auditMap[requestId];
      if (current?.open) {
        auditControllersRef.current.get(requestId)?.abort();
        auditControllersRef.current.delete(requestId);
        auditRowSeqRef.current.set(requestId, (auditRowSeqRef.current.get(requestId) ?? 0) + 1);
        setAuditMap(prev => ({
          ...prev,
          [requestId]: { ...prev[requestId], open: false },
        }));
        return;
      }
      if (
        current
        && (current.phase === 'ready' || current.phase === 'empty')
        && current.ledgerGeneration === ledger.generation
      ) {
        lastOpenedAuditIdRef.current = requestId;
        setAuditMap(prev => ({
          ...prev,
          [requestId]: { ...prev[requestId], open: true },
        }));
        return;
      }
      void fetchAuditTimeline(requestId);
    },
    [auditMap, fetchAuditTimeline, history, ledger.generation],
  );

  useEffect(() => {
    registerSearchFocus(() => {
      if (!searchField.current) return false;
      searchField.current.focus();
      return true;
    });
    return () => registerSearchFocus(null);
  }, [registerSearchFocus]);

  useEffect(() => {
    registerEscHandler(() => {
      const openIds = Object.entries(auditMap)
        .filter(([id, row]) => row.open && Boolean(detailRefs.current.get(id)?.open))
        .map(([id]) => id);
      if (openIds.length === 0) return false;
      const targetId =
        lastOpenedAuditIdRef.current && openIds.includes(lastOpenedAuditIdRef.current)
          ? lastOpenedAuditIdRef.current
          : openIds[openIds.length - 1];
      auditControllersRef.current.get(targetId)?.abort();
      auditControllersRef.current.delete(targetId);
      auditRowSeqRef.current.set(targetId, (auditRowSeqRef.current.get(targetId) ?? 0) + 1);
      setAuditMap(prev => ({
        ...prev,
        [targetId]: { ...prev[targetId], open: false },
      }));
      window.queueMicrotask(() => {
        auditTriggerRefs.current.get(targetId)?.focus();
      });
      return true;
    });
    return () => registerEscHandler(null);
  }, [auditMap, registerEscHandler]);

  const nameIndex = useMemo(() => buildInstrumentNameIndex(instruments), [instruments]);
  const kisOrders = ledger.orders ?? [];

  // 단일 순회 KIS 원장 KPI 집계
  const summary = useMemo(() => computeKisOrdersSummary(kisOrders), [kisOrders]);
  const realizedSummary = useMemo(
    () => computeOrdersRealizedPnlForKis(kisOrders, instruments),
    [kisOrders, instruments],
  );

  const verifiedKstDateRef = useRef<{ instanceId: string; date: string | null }>({
    instanceId: serverInstanceId,
    date: referenceKstDate,
  });
  if (verifiedKstDateRef.current.instanceId !== serverInstanceId) {
    verifiedKstDateRef.current = { instanceId: serverInstanceId, date: referenceKstDate };
  } else if (referenceKstDate) {
    verifiedKstDateRef.current.date = referenceKstDate;
  } else if (statusPhase !== 'loading') {
    verifiedKstDateRef.current.date = null;
  }
  const periodResolution = resolvePeriodFilterState({
    period: periodFilter,
    referenceKstDate,
    lastVerifiedKstDate: verifiedKstDateRef.current.date,
    statusPhase,
  });
  const effectiveReferenceKstDate = periodResolution.effectiveReferenceKstDate;
  const periodUnavailable = periodResolution.unavailable;
  const periodReobserving = periodResolution.reobserving;

  // 다차원 필터 + 안정 정렬
  const filteredRows = useMemo(
    () =>
      ledger.orders === null
        ? []
        : filterAndSortKisOrders(ledger.orders, nameIndex, {
            query,
            status: filter,
            side: sideFilter,
            source: sourceFilter,
            orderType: orderTypeFilter,
            period: periodFilter,
            sort: sortKey,
            referenceKstDate: effectiveReferenceKstDate,
          }),
    [ledger.orders, nameIndex, query, filter, sideFilter, sourceFilter, orderTypeFilter, periodFilter, sortKey, effectiveReferenceKstDate],
  );

  const pagination = useMemo(() => paginateOrders(filteredRows, page, pageSize), [filteredRows, page, pageSize]);

  const { needle, dateDigits } = useMemo(() => parseSearchQuery(query), [query]);
  const filtered = hasAnyActiveFilter({
    query,
    status: filter,
    side: sideFilter,
    source: sourceFilter,
    orderType: orderTypeFilter,
    period: periodFilter,
  });
  const extraFilterCount = countActiveExtraFilters({
    side: sideFilter,
    source: sourceFilter,
    orderType: orderTypeFilter,
    period: periodFilter,
    sort: sortKey,
  });

  const total = ledger.orders?.length ?? 0;
  const resultCount = filteredRows.length;
  const hasSnapshot = ledger.orders !== null;
  const snapshotState = resolveKisSnapshotState({
    hasOrders: hasSnapshot,
    ledgerPhase: ledger.phase,
    available,
    isHistory: history,
    unavailableCount: ledger.unavailable.length,
  });
  const snapshotStateLabel = getSnapshotStateLabel(mode, snapshotState);
  const showControls = history || Boolean(total) || (hasSnapshot && filtered);
  const canExport = snapshotState !== 'unobserved' && !periodUnavailable && !periodReobserving;

  function clearConditions() {
    setQuery('');
    setSideFilter('all');
    setSourceFilter('all');
    setOrderTypeFilter('all');
    setPeriodFilter('all');
    setSortKey('default');
    setPage(1);
    if (filter !== 'all') setFilter('all');
    searchField.current?.focus();
  }

  function handleExport(format: 'csv' | 'json') {
    if (snapshotState === 'unobserved' || periodUnavailable || periodReobserving) return;
    const now = getServerNow();
    const input = {
      view: mode,
      orders: filteredRows,
      totalLedgerCount: total,
      nameIndex,
      snapshotState,
      serverNow: now,
      ledgerReadAt: ledger.readAt,
      filtered,
      periodFilter,
      sort: sortKey,
      sourceCount: ledger.sourceCount,
      unavailableArchiveCount: ledger.unavailable.length,
    };
    const filename = buildOrdersExportFilename(mode, now, format);
    if (format === 'csv') {
      downloadTextFile(filename, buildKisExportCsv(input), 'text/csv;charset=utf-8');
    } else {
      downloadTextFile(filename, JSON.stringify(buildKisExportPayload(input), null, 2), 'application/json;charset=utf-8');
    }
    setExportNotice(
      `${format.toUpperCase()} 내보내기 완료 (${filteredRows.length}건 · ${snapshotStateLabel} · ${filename})`,
    );
  }

  const clearButton = (
    <button type="button" className="text-link" onClick={clearConditions}>
      조건 지우기
    </button>
  );
  const noMatch = <Empty title="검색 조건에 맞는 주문이 없습니다">{clearButton}</Empty>;

  return (
    <Panel
      className={history ? 'history-panel' : 'current-orders'}
      title={history ? '지난 주문' : '현재 KIS 저장 원장'}
      action={
        <div className="orders-panel-actions">
          <button
            type="button"
            className="button secondary small-button"
            disabled={ledger.phase === 'loading'}
            onClick={() => setReload(value => value + 1)}
          >
            원장 다시 읽기
          </button>
          <button
            ref={helpToggleRef}
            type="button"
            className={`button small-button ${helpOpen ? 'primary' : 'secondary'} orders-help-toggle`}
            aria-expanded={helpOpen}
            aria-controls={helpOpen ? helpPanelId : undefined}
            onClick={onToggleHelp}
          >
            <BookOpen size={14} aria-hidden="true" />
            사용방법 도움말
          </button>
        </div>
      }
    >
      {helpOpen && <OrdersHelpPanel panelId={helpPanelId} onClose={onCloseHelp} />}

      {!history && (
        <p className="order-scope">읽기 전용 · 로컬 읽기 성공은 최신 KIS 상태 확인이 아닙니다.</p>
      )}

      {ledger.phase === 'loading' && <p role="status">로컬 원장 읽는 중…</p>}
      {ledger.phase === 'error' && (
        <p role="alert">원장을 읽지 못했습니다. 연결을 확인하고 다시 읽으세요.</p>
      )}
      {ledger.unavailable.length > 0 && (
        <p role="alert">일부 원장을 읽지 못했습니다 · {ledger.unavailable.join(', ')}</p>
      )}
      {ledger.phase !== 'ready' && ledger.orders !== null && (
        <p className="notice warning">
          {ledger.orders.length
            ? '이전에 읽은 원장'
            : '이전에 읽은 범위는 0건입니다. 현재 건수는 미확인입니다.'}
        </p>
      )}

      {hasSnapshot && (
        <section
          className="orders-kpi-strip"
          aria-label={history ? '지난 KIS 아카이브 요약 지표' : '현재 KIS 원장 요약 지표'}
        >
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">
              총 주문 ({history ? '지난 아카이브 전체' : '현재 원장 전체'})
            </span>
            <strong className="orders-kpi-value">{summary.total.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">
              매수 {summary.buyCount} · 매도 {summary.sellCount}
              {snapshotState !== 'live' ? ` · ${snapshotStateLabel}` : ''}
            </small>
          </article>
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">미체결 · 부분</span>
            <strong className="orders-kpi-value">{summary.open.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">
              접수 {summary.accepted} · 부분 {summary.partial}
            </small>
          </article>
          <article className="orders-kpi-card">
            <span className="orders-kpi-label">체결 · 확인 금액</span>
            <strong className="orders-kpi-value">{summary.filled.toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">
              {summary.pricedFilledCount > 0
                ? `${won(summary.confirmedFillAmount)}원 (금액 확인 ${summary.pricedFilledCount}건 / 체결 ${summary.filledWithSharesCount}건)`
                : `금액 확인 ${summary.pricedFilledCount}건 / 체결 ${summary.filledWithSharesCount}건`}
            </small>
          </article>
          <article className={`orders-kpi-card${summary.unknown + summary.sending > 0 ? ' is-warn' : ''}`}>
            <span className="orders-kpi-label">불명 · 미확인</span>
            <strong className="orders-kpi-value">{(summary.unknown + summary.sending).toLocaleString('ko-KR')}건</strong>
            <small className="orders-kpi-sub">
              불명 {summary.unknown} · 전송 중 {summary.sending} · 대조 미확인 {summary.unmatched}
            </small>
          </article>
        </section>
      )}

      {hasSnapshot && (realizedSummary.closedCount > 0 || realizedSummary.unmatchedSellCount > 0) && (
        <section className="orders-perf-strip" aria-label="KIS 매칭 실현손익 요약">
          <div className="orders-perf-metrics">
            <span>
              매칭 실현 순손익{' '}
              <strong
                className={
                  realizedSummary.matchedNetPnlWon > 0
                    ? 'up'
                    : realizedSummary.matchedNetPnlWon < 0
                      ? 'down'
                      : ''
                }
              >
                {realizedSummary.matchedNetPnlWon > 0 ? '+' : ''}
                {won(realizedSummary.matchedNetPnlWon)}원
              </strong>
            </span>
            <span>
              승률{' '}
              <strong>
                {realizedSummary.winRatePct !== null
                  ? `${realizedSummary.winRatePct.toFixed(1)}% (${realizedSummary.winCount}승 ${realizedSummary.lossCount}패)`
                  : '—'}
              </strong>
            </span>
            {realizedSummary.unmatchedSellCount > 0 && (
              <span>이월·원가 미확인 {realizedSummary.unmatchedSellCount}건 제외</span>
            )}
            <span className="orders-perf-scope">현재 탭 로컬 원장 기준 (전체 계좌 통합 체결 원장은 포트폴리오 참조)</span>
          </div>
          <Link className="text-link" to="/portfolio?tab=trades">
            매매 손익·승률 상세
          </Link>
        </section>
      )}

      {showControls && (
        <div className="orders-unified-toolbar" role="region" aria-label="주문 세부 필터 및 표시 제어">
          <div className="orders-toolbar-primary">
            <label className="field">
              {history ? '지난 주문 검색' : '주문 종목 검색'}
              <input
                ref={searchField}
                type="search"
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder="종목·코드·주문일·요청 ID·주문번호"
              />
            </label>
            <label className="field">
              상태 필터
              <select value={filter} onChange={e => setFilter(e.target.value)}>
                {KIS_STATUS_FILTERS.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="button secondary small-button orders-more-toggle"
              aria-expanded={moreFiltersOpen}
              onClick={() => setMoreFiltersOpen(open => !open)}
            >
              <SlidersHorizontal size={14} aria-hidden="true" />
              추가 필터{extraFilterCount > 0 ? ` (${extraFilterCount})` : ''}
            </button>
          </div>

          <div className={`orders-toolbar-secondary${moreFiltersOpen ? ' is-open' : ''}`}>
            <div className="orders-sub-filters">
              <div className="orders-chip-group" role="group" aria-label="매매 방향 필터">
                {([
                  ['all', '전체'],
                  ['buy', '매수'],
                  ['sell', '매도'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`orders-chip${sideFilter === id ? ' active' : ''}`}
                    aria-pressed={sideFilter === id}
                    onClick={() => setSideFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="orders-chip-group" role="group" aria-label="주문 출처 필터">
                {([
                  ['all', '전체'],
                  ['manual', '수동·일반'],
                  ['strategy', '전략 주문'],
                  ['autopilot', '전략 자동(자율)'],
                  ['morning', '장전 포트폴리오'],
                ] as const).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    className={`orders-chip${sourceFilter === id ? ' active' : ''}`}
                    aria-pressed={sourceFilter === id}
                    onClick={() => setSourceFilter(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="orders-compact-select">
                <span className="sr-only">주문 유형 필터</span>
                <select
                  aria-label="주문 유형 필터"
                  value={orderTypeFilter}
                  onChange={e => setOrderTypeFilter(e.target.value as OrderTypeFilter)}
                >
                  <option value="all">전체 유형</option>
                  <option value="limit">지정가</option>
                  <option value="market">시장가</option>
                </select>
              </label>
              <label className="orders-compact-select">
                <span className="sr-only">KST 기간 필터</span>
                <select
                  aria-label="KST 기간 필터"
                  value={periodFilter}
                  onChange={e => setPeriodFilter(e.target.value as OrderPeriodFilter)}
                >
                  <option value="all">전체 기간</option>
                  <option value="today">오늘 (KST)</option>
                  <option value="7d">최근 7일</option>
                  <option value="30d">최근 30일</option>
                </select>
              </label>
              <label className="orders-compact-select">
                <span className="sr-only">주문 정렬</span>
                <select
                  aria-label="주문 정렬"
                  value={sortKey}
                  onChange={e => setSortKey(e.target.value as OrderSortKey)}
                >
                  <option value="default">기본순</option>
                  <option value="newest">최신순</option>
                  <option value="oldest">오래된순</option>
                  <option value="amount-desc">금액 높은순</option>
                  <option value="qty-desc">수량 많은순</option>
                  <option value="code-asc">종목코드순</option>
                </select>
              </label>
            </div>

            <div className="orders-export-group" aria-label="로컬 파일 내보내기">
              <span className="orders-export-meta">
                {periodUnavailable
                  ? '기준 시각 미확인 · 기간 필터 해제 후 내보내기 가능'
                  : periodReobserving
                    ? '기준 시각 재확인 중 · 확인 완료 후 내보내기 가능'
                    : <>필터 결과 {resultCount}건{snapshotState !== 'live' ? ` · ${snapshotStateLabel}` : ''}</>}
              </span>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!canExport}
                aria-label="필터 결과 CSV 내보내기"
                onClick={() => handleExport('csv')}
              >
                <Download size={13} aria-hidden="true" />
                CSV
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!canExport}
                aria-label="필터 결과 JSON 내보내기"
                onClick={() => handleExport('json')}
              >
                <Download size={13} aria-hidden="true" />
                JSON
              </button>
            </div>
          </div>

          {resultCount > 20 && (
            <div className="orders-pagination">
              <span className="orders-page-range">
                {pagination.rangeStart}–{pagination.rangeEnd} / 총 {resultCount}건
              </span>
              <div className="orders-page-actions">
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={pageSize === 'all' || pagination.currentPage <= 1}
                  onClick={() => setPage(Math.max(1, pagination.currentPage - 1))}
                >
                  이전 페이지
                </button>
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={pageSize === 'all' || pagination.currentPage >= pagination.totalPages}
                  onClick={() => setPage(Math.min(pagination.totalPages, pagination.currentPage + 1))}
                >
                  다음 페이지
                </button>
                <select
                  aria-label="페이지당 표시 건수"
                  value={pageSize}
                  onChange={e => setPageSize(e.target.value as PageSizeOption)}
                >
                  <option value="20">20건씩</option>
                  <option value="50">50건씩</option>
                  <option value="all">전체 보기</option>
                </select>
              </div>
            </div>
          )}
        </div>
      )}

      {filtered && Boolean(total) && !periodUnavailable && !periodReobserving && (
        <p className="order-counts" role="status">
          검색 결과 {resultCount}건 / 전체 {total}건
          {resultCount > 0 && <> · {clearButton}</>}
        </p>
      )}
      {periodReobserving && (
        <div className="orders-period-unavailable notice" role="status">
          <span>
            <Badge tone="amber">기준 시각 재확인 중</Badge>{' '}
            서버 시각을 다시 확인하고 있습니다. 확인 전까지 직전 기준일({formatTradeDate(effectiveReferenceKstDate)})로 표시하며 내보내기·변경 작업은 잠깁니다.
          </span>
          <button
            type="button"
            className="text-link"
            onClick={() => setPeriodFilter('all')}
          >
            전체 기간으로 보기
          </button>
        </div>
      )}
      {periodUnavailable && (
        <div className="orders-period-unavailable notice warning" role="status">
          <span>기준 시각 미확인 — 서버 연결 확인 후 기간 필터를 적용할 수 있습니다.</span>
          <button
            type="button"
            className="text-link"
            onClick={() => setPeriodFilter('all')}
          >
            전체 기간으로 보기
          </button>
        </div>
      )}
      {exportNotice && (
        <p className="orders-export-feedback" role="status">
          {exportNotice}
        </p>
      )}

      {periodUnavailable ? null : filteredRows.length > 0 && history ? (
        <ul className="history-list" aria-label="지난 주문 목록" aria-busy={periodReobserving || undefined}>
          {pagination.rows.map(o => (
            <HistoryOrder
              key={JSON.stringify([o.sourceId, o.requestId])}
              order={o}
              name={resolveKisOrderName(o, nameIndex)}
              reveal={
                matchesKisIdentifier(o, needle)
                && !matchesKisSymbol(o, nameIndex, needle)
                && o.tradeDate !== dateDigits
              }
            />
          ))}
        </ul>
      ) : filteredRows.length > 0 ? (
        <CurrentOrderTable demo={false} busy={periodReobserving}>
          {pagination.rows.map(o => {
            const displayName = resolveKisOrderName(o, nameIndex);
            const avgFill = formatKisAverageFillPrice(o);
            const fillPct = calcFillProgressPct(o.filled, o.qty);
            const originShort = formatKisOrderOrigin(o);
            const realizedBadge = o.side === 'sell' && o.filled > 0 ? realizedSummary.bySellKey.get(o.requestId) : undefined;
            const auditState = auditMap[o.requestId];

            return (
              <tr role="row" key={o.requestId}>
                <td role="cell" className="order-symbol">
                  <div className="order-symbol-head">
                    <strong>{displayName}</strong>
                    <span className={`order-side-badge ${o.side}`}>{o.side === 'buy' ? '매수' : '매도'}</span>
                  </div>
                  <small>
                    {o.code} · {o.orderType === 'market' ? '시장가' : `지정가 ${won(o.price)}원`}
                    {o.priceCeiling !== undefined ? ` · 상한 캡 ${won(o.priceCeiling)}원` : ''}
                    {o.strategy ? ` · 전략 ${o.strategy.id}` : o.origin === 'morning' ? ' · 장전 포트폴리오' : ''}
                  </small>
                </td>
                <td role="cell" className="order-status">
                  <Badge
                    tone={
                      ['partial', 'unknown', 'rejected'].includes(o.status)
                        ? 'amber'
                        : o.status === 'filled'
                          ? 'teal'
                          : 'neutral'
                    }
                  >
                    {paperStatus[o.status]}
                  </Badge>
                </td>
                <td role="cell" className="order-quantity">
                  <span>
                    {o.qty} / {o.filled} / {o.remaining}주
                  </span>
                  <span className="order-qty-progress" aria-hidden="true">
                    <span className="order-qty-bar">
                      <span className="order-qty-fill" style={{ width: `${fillPct}%` }} />
                    </span>
                    <small>{fillPct}%</small>
                  </span>
                </td>
                <td role="cell" className="order-avg-price">
                  {avgFill.text}
                  {realizedBadge && (
                    <div>
                      <span
                        className={`orders-realized-chip${realizedBadge.tone ? ` ${realizedBadge.tone}` : ''}`}
                        data-testid="order-realized-pnl-chip"
                      >
                        {realizedBadge.label}
                      </span>
                    </div>
                  )}
                </td>
                <td role="cell" className="order-observation">
                  {o.lastMatchedAt ? (
                    <time dateTime={o.lastMatchedAt}>{formatKstDateTime(o.lastMatchedAt)}</time>
                  ) : (
                    <strong className="history-unknown">미확인</strong>
                  )}
                  {o.executionObservedAt && (
                    <span className="order-exec-observed">
                      체결 근거 {formatKstDateTime(o.executionObservedAt)}
                    </span>
                  )}
                </td>
                <td role="cell" className="order-origin">
                  {originShort}
                </td>
                <td role="cell" className="order-management">
                  <Link to={`/paper?code=${o.code}`}>KIS 원장·복구 화면</Link>
                </td>
                <td role="cell" className="order-detail">
                  <details
                    ref={el => {
                      if (el) detailRefs.current.set(o.requestId, el);
                      else detailRefs.current.delete(o.requestId);
                    }}
                    onToggle={e => {
                      if (!e.currentTarget.open && auditMap[o.requestId]?.open) {
                        auditControllersRef.current.get(o.requestId)?.abort();
                        auditControllersRef.current.delete(o.requestId);
                        auditRowSeqRef.current.set(o.requestId, (auditRowSeqRef.current.get(o.requestId) ?? 0) + 1);
                        setAuditMap(prev =>
                          prev[o.requestId] ? { ...prev, [o.requestId]: { ...prev[o.requestId], open: false } } : prev,
                        );
                      }
                    }}
                  >
                    <summary aria-label={`${displayName} KIS 주문 상세`}>주문 상세</summary>
                    <div className="order-detail-body">
                      <dl>
                        <dt>주문일</dt>
                        <dd>{o.tradeDate}</dd>
                        <dt>요청 생성 (KST)</dt>
                        <dd>{formatKstDateTime(o.createdAt)}</dd>
                        <dt>
                          주문별 KIS 확인 (KST)
                          <TradeInlineTooltip
                            label="주문별 KIS 확인 시각"
                            title="주문별 KIS 확인 (KST)"
                            content="원주문과 증권사 응답이 일치한 마지막 대조 시각입니다. 로컬 읽기 시각이나 실제 체결 시각과 다릅니다."
                            align="right"
                          />
                        </dt>
                        <dd>{o.lastMatchedAt ? formatKstDateTime(o.lastMatchedAt) : '미확인'}</dd>
                        <dt>
                          체결 근거 확인 (KST)
                          <TradeInlineTooltip
                            label="체결 근거 확인 시각"
                            title="체결 근거 확인 (KST)"
                            content="로컬 감사 기록에서 체결금액·취소확인수량 근거를 관측한 시각이며 실제 체결 시각이 아닙니다."
                            align="right"
                          />
                        </dt>
                        <dd>{o.executionObservedAt ? formatKstDateTime(o.executionObservedAt) : '미확인'}</dd>
                        <dt>평균 체결단가</dt>
                        <dd>
                          {avgFill.rounded !== undefined && typeof o.fillAmount === 'number'
                            ? `${won(avgFill.rounded)}원 (누적 체결금액 ${won(o.fillAmount)}원 / ${o.filled}주)`
                            : avgFill.text}
                        </dd>
                        {o.confirmedCancelQty !== undefined && (
                          <>
                            <dt>취소 확인 수량</dt>
                            <dd>{o.confirmedCancelQty.toLocaleString('ko-KR')}주</dd>
                          </>
                        )}
                        {o.instrumentName && (
                          <>
                            <dt>종목명 기준</dt>
                            <dd>{o.instrumentName} (현재 종목 마스터 기준)</dd>
                          </>
                        )}
                        <dt>앱 요청 ID</dt>
                        <dd>{o.requestId}</dd>
                        <dt>증권사 주문번호</dt>
                        <dd>{o.brokerId ?? '미확인'}</dd>
                        {o.priceCeiling !== undefined && (
                          <>
                            <dt>상한 지정가 캡</dt>
                            <dd>{won(o.priceCeiling)}원</dd>
                          </>
                        )}
                        {o.orderType !== 'market' && o.price > 0 && (
                          <>
                            <dt>주문 기준 금액</dt>
                            <dd>{won(o.qty * o.price)}원</dd>
                          </>
                        )}
                        <dt>체결 진행률</dt>
                        <dd>
                          {fillPct}% ({o.filled}/{o.qty}주 체결 · 잔량 {o.remaining}주)
                        </dd>
                        <dt>주문 출처</dt>
                        <dd>{formatKisOrderOriginDetail(o)}</dd>
                      </dl>

                      <div className="orders-audit-box">
                        <div className="orders-audit-head">
                          <button
                            ref={el => {
                              if (el) auditTriggerRefs.current.set(o.requestId, el);
                              else auditTriggerRefs.current.delete(o.requestId);
                            }}
                            type="button"
                            className="button secondary small-button"
                            aria-expanded={Boolean(auditState?.open)}
                            onClick={() => handleToggleAudit(o.requestId)}
                          >
                            <History size={13} aria-hidden="true" />
                            {auditState?.open ? '감사 이력 닫기' : '감사 이력 보기'}
                          </button>
                          {auditState?.open && (auditState.phase === 'error' || auditState.phase === 'stale') && (
                            <button
                              type="button"
                              className="button secondary small-button"
                              onClick={() => void fetchAuditTimeline(o.requestId)}
                            >
                              <RefreshCw size={12} aria-hidden="true" />
                              감사 이력 다시 조회
                            </button>
                          )}
                        </div>

                        {auditState?.open && (
                          <div className="orders-audit-panel" role="region" aria-label={`${displayName} 단건 감사 타임라인`}>
                            {auditState.phase === 'loading' && <p role="status">감사 이력 읽는 중…</p>}
                            {auditState.phase === 'error' && (
                              <p className="orders-audit-error" role="alert">
                                {auditState.error}
                              </p>
                            )}
                            {auditState.phase === 'stale' && (
                              <p className="orders-audit-stale" role="status">
                                이전 원장 기준 감사 이력입니다. 최신 이력을 보려면 다시 조회하세요.
                              </p>
                            )}
                            {auditState.phase === 'empty' && (
                              <p className="orders-audit-empty" role="status">
                                기록된 감사 이력이 없습니다. (주문 존재 여부와 무관합니다)
                              </p>
                            )}
                            {(auditState.phase === 'ready' || (auditState.phase === 'stale' && auditState.entries.length > 0)) && (
                              <>
                                {auditState.truncated && (
                                  <p className="orders-audit-note">
                                    전체 {auditState.total}건 중 최신 {auditState.entries.length}건
                                  </p>
                                )}
                                <ol className="orders-audit-timeline">
                                  {auditState.entries.map(entry => (
                                    <li key={entry.id}>
                                      <div className="orders-audit-row-top">
                                        <strong>{entry.actionLabel}</strong>
                                        <span>
                                          {entry.beforeLabel} → {entry.afterLabel}
                                        </span>
                                      </div>
                                      <small>
                                        {entry.atKst} · {entry.actorLabel}
                                        {entry.observedAtKst ? ` · 관측 ${entry.observedAtKst}` : ''}
                                        {entry.tradeDateFormatted ? ` · 거래일 ${entry.tradeDateFormatted}` : ''}
                                        {entry.recovered ? ' · 명시 복구' : ''}
                                      </small>
                                    </li>
                                  ))}
                                </ol>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </details>
                </td>
              </tr>
            );
          })}
        </CurrentOrderTable>
      ) : total > 0 && filtered ? (
        noMatch
      ) : (
        ledger.phase === 'ready' && (
          <Empty
            title={
              history
                ? ledger.unavailable.length
                  ? '읽을 수 있는 과거 주문이 없습니다'
                  : '등록된 지난 실행에 저장된 주문이 없습니다'
                : '저장된 KIS 주문이 없습니다'
            }
          >
            {history ? (
              '이 PC에 연결한 실행 원장 범위입니다.'
            ) : (
              <>
                현재 실행 원장 범위입니다.
                {ledger.readAt && ` (마지막 로컬 읽기 KST · ${formatKstDateTime(ledger.readAt)})`}{' '}
                <button type="button" className="text-link orders-empty-cta" onClick={showHistory}>
                  지난 실행 기록 보기
                </button>
              </>
            )}
          </Empty>
        )
      )}

      {!showControls && (
        <div className="orders-export-bar" role="region" aria-label="주문 내보내기 상태">
          <span className="orders-export-meta">
            {periodUnavailable
              ? '기준 시각 미확인 · 기간 필터 해제 후 내보내기 가능'
              : periodReobserving
                ? '기준 시각 재확인 중 · 확인 완료 후 내보내기 가능'
                : canExport
                  ? `확정 원장 0건 · ${snapshotState === 'live' ? '내보내기 가능' : snapshotStateLabel}`
                  : '원장 미확인 · 조회 성공 후 내보내기 가능'}
          </span>
          <div className="orders-export-group">
            <button
              type="button"
              className="button secondary small-button"
              disabled={!canExport}
              aria-label="필터 결과 CSV 내보내기"
              onClick={() => handleExport('csv')}
            >
              <Download size={13} aria-hidden="true" />
              CSV
            </button>
            <button
              type="button"
              className="button secondary small-button"
              disabled={!canExport}
              aria-label="필터 결과 JSON 내보내기"
              onClick={() => handleExport('json')}
            >
              <Download size={13} aria-hidden="true" />
              JSON
            </button>
          </div>
        </div>
      )}

      {!history && hasSnapshot && (
        <p className="order-read-at" role="status">
          {ledger.phase === 'ready' ? '로컬 원장 읽기 완료' : '마지막 로컬 읽기'} (KST) ·{' '}
          {ledger.readAt ? formatKstDateTime(ledger.readAt) : '기준 시각 미확인'}
        </p>
      )}

      <details className="history-info">
        <summary>
          원장 정보{history && hasSnapshot && ` · 읽은 실행 원장 ${ledger.sourceCount}개`}
        </summary>
        <p>
          {history
            ? '지난 실행은 읽기 전용입니다.'
            : '현재 실행의 주문 대조와 복구는 KIS 모의 매매에서 진행합니다.'}{' '}
          주문별 KIS 확인은 원주문과 증권사 응답이 일치한 마지막 저장 시각이며, 체결 근거 확인 시각은 실제 체결 시각이
          아닙니다.
        </p>
        {history && hasSnapshot && (
          <p>
            마지막 로컬 읽기 (KST) · {ledger.readAt ? formatKstDateTime(ledger.readAt) : '기준 시각 미확인'}
          </p>
        )}
        <p>
          평균 체결단가는 검증된 로컬 체결금액 근거가 있는 주문에 한해 표시하며 근거가 없으면 미확인입니다. 수수료는 현재
          KIS 원장에 미제공입니다.
        </p>
      </details>

      {!history && hasSnapshot && (
        <section className="orders-hub" role="region" aria-label="주문·체결 분석 및 원장 진단 허브">
          <div className="orders-hub-grid">
            <article className="orders-hub-card">
              <h3>KIS 저장 원장 체결 요약</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>원장 총계</dt>
                  <dd>
                    총 주문 {summary.total}건 · 매수 {summary.buyCount}건 · 매도 {summary.sellCount}건
                  </dd>
                </div>
                <div>
                  <dt>진행 상태</dt>
                  <dd>
                    열린 주문(미체결·부분) {summary.open}건 · 체결 {summary.filled}건 · 취소·거부 {summary.closed}건
                  </dd>
                </div>
                <div>
                  <dt>대조 필요</dt>
                  <dd>
                    불명 {summary.unknown}건 · 전송 중 {summary.sending}건
                  </dd>
                </div>
                <div>
                  <dt>누적 수량 · 확인 체결 금액</dt>
                  <dd>
                    주문 {summary.totalQty}주 / 체결 {summary.filledQty}주 / 잔량 {summary.remainingQty}주 (
                    {summary.fillPct}%) · 확인 체결액 {won(summary.confirmedFillAmount)}원 (금액 확인{' '}
                    {summary.pricedFilledCount}건 / 체결 {summary.filledWithSharesCount}건)
                  </dd>
                </div>
              </dl>
            </article>
            <article className="orders-hub-card">
              <h3>KIS 대조 및 실행 계약 진단</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>주문별 KIS 확인</dt>
                  <dd>
                    확인 완료 {summary.matched}건 / 미확인 {summary.unmatched}건
                  </dd>
                </div>
                <div>
                  <dt>최근 주문별 KIS 확인 시각</dt>
                  <dd>{summary.latestMatchedAt ? formatKstDateTime(summary.latestMatchedAt) : '확인 기록 없음'}</dd>
                </div>
                <div>
                  <dt>위험 스냅샷 미결 상태</dt>
                  <dd>
                    {!available || paperRiskUnresolved === null
                      ? '불명·전송 중 미확인'
                      : `불명·전송 중 ${paperRiskUnresolved}건`}
                  </dd>
                </div>
                <div>
                  <dt>다음 한정 실행 계약</dt>
                  <dd>
                    {ledger.minimumRun === undefined
                      ? '미확인'
                      : ledger.minimumRun.active
                        ? `활성 (${ledger.minimumRun.code ?? '종목 미지정'} · 상한 ${ledger.minimumRun.maxQty}주)`
                        : '비활성'}
                  </dd>
                </div>
              </dl>
            </article>
            <article className="orders-hub-card">
              <h3>KIS 모의 운영 및 복구 허브</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>계좌 · 긴급정지</dt>
                  <dd>
                    KIS 계좌 {phaseLabels[connectionPhase]} ·{' '}
                    {!available ? '긴급정지 미확인' : riskHalted ? '긴급정지 켜짐' : '긴급정지 꺼짐'}
                  </dd>
                </div>
                <div>
                  <dt>수동 주문 수량 상한</dt>
                  <dd>{available ? `1회 최대 ${paperManualMaxQty || DEFAULT_PAPER_MAX_QTY}주` : '미확인'}</dd>
                </div>
                <div>
                  <dt>출처 분포</dt>
                  <dd>
                    수동·일반 {summary.manual}건 · 전략 자동 {summary.strategy}건
                    {summary.autopilot > 0 ? ` · 자율 ${summary.autopilot}건` : ''} · 장전 {summary.morning}건
                    {summary.originUnknown > 0 ? ` · 미확인 ${summary.originUnknown}건` : ''}
                  </dd>
                </div>
              </dl>
              <div className="orders-hub-links">
                <Link className="text-link" to="/portfolio?tab=trades">
                  매매 손익·승률
                </Link>
                <Link className="text-link" to="/paper">
                  KIS 모의 매매·복구 이동
                </Link>
                <Link className="text-link" to="/settings/trading">
                  매매 설정
                </Link>
                <Link className="text-link" to="/settings">
                  연결·설정
                </Link>
                <Link className="text-link" to="/alerts">
                  알림·이벤트
                </Link>
              </div>
            </article>
          </div>
        </section>
      )}

      {history && hasSnapshot && (
        <section className="orders-hub" role="region" aria-label="주문·체결 분석 및 원장 진단 허브">
          <div className="orders-hub-grid">
            <article className="orders-hub-card">
              <h3>지난 실행 아카이브 요약</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>연결된 실행 원장</dt>
                  <dd>
                    읽은 원장 {ledger.sourceCount}개
                    {ledger.unavailable.length ? ` · 읽기 실패 ${ledger.unavailable.length}개` : ' · 전체 정상'}
                  </dd>
                </div>
                <div>
                  <dt>보존 주문 총계</dt>
                  <dd>
                    총 주문 {summary.total}건 · 매수 {summary.buyCount}건 · 매도 {summary.sellCount}건
                  </dd>
                </div>
                <div>
                  <dt>종결 분포</dt>
                  <dd>
                    전량 체결 {summary.filled}건 · 부분체결 {summary.partial}건 · 취소·거부 {summary.closed}건 ·
                    불명·미체결 {summary.unknown + summary.accepted + summary.sending}건
                  </dd>
                </div>
                <div>
                  <dt>누적 체결 수량 · 확인 금액</dt>
                  <dd>
                    주문 {summary.totalQty}주 중 체결 {summary.filledQty}주 ({summary.fillPct}%) · 금액 확인{' '}
                    {summary.pricedFilledCount}건 / 체결 {summary.filledWithSharesCount}건
                  </dd>
                </div>
              </dl>
            </article>
            <article className="orders-hub-card">
              <h3>아카이브 거래일 및 유형 분석</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>기록된 거래일 범위</dt>
                  <dd>{summary.historyDateRangeText}</dd>
                </div>
                <div>
                  <dt>KIS 확인 시각 보존</dt>
                  <dd>
                    확인 시각 보존 {summary.matched}건 / 미확인 {summary.unmatched}건
                  </dd>
                </div>
                <div>
                  <dt>주문 유형 분포</dt>
                  <dd>
                    지정가 {summary.limit}건 (상한 캡 {summary.capped}건) · 시장가 {summary.market}건
                  </dd>
                </div>
                <div>
                  <dt>아카이브 출처 분포</dt>
                  <dd>
                    {summary.distinctArchiveSources}개 실행 세션 아카이브 · 장전 {summary.morning}건 · 전략{' '}
                    {summary.strategy}건
                  </dd>
                </div>
              </dl>
            </article>
            <article className="orders-hub-card">
              <h3>아카이브 감사 및 연계 화면</h3>
              <dl className="orders-hub-list">
                <div>
                  <dt>식별자 검색 안내</dt>
                  <dd>앱 요청 ID·증권사 주문번호 검색 시 해당 주문 상세 자동 펼침</dd>
                </div>
                <div>
                  <dt>거래일 검색 안내</dt>
                  <dd>YYYY-MM-DD 또는 YYYYMMDD 입력으로 거래일 필터링 (지난 실행 단건 감사 API 미제공)</dd>
                </div>
              </dl>
              <div className="orders-hub-links">
                <Link className="text-link" to="/paper">
                  KIS 모의 매매·복구 이동
                </Link>
                <Link className="text-link" to="/settings/trading">
                  매매 설정
                </Link>
                <Link className="text-link" to="/journal">
                  매매일지
                </Link>
              </div>
            </article>
          </div>
        </section>
      )}
    </Panel>
  );
});

function CurrentOrderTable({ demo, busy, children }: { demo: boolean; busy?: boolean; children: ReactNode }) {
  const headers = demo
    ? ['종목 / 주문', '상태', '주문 / 체결 / 잔량', '평균 체결가', '접수·체결 (KST)', '출처', '관리', '상세']
    : ['종목 / 주문', '상태', '주문 / 체결 / 잔량', '평균 체결단가', '주문별 KIS 확인 (KST)', '출처', '관리', '상세'];
  return (
    <div
      className={`current-order-table ${demo ? 'demo-orders' : 'kis-orders'}${busy ? ' is-reobserving' : ''}`}
      aria-busy={busy || undefined}
    >
      <table role="table" aria-label={demo ? 'DEMO 주문 목록' : '현재 KIS 주문 목록'}>
        <thead role="rowgroup">
          <tr role="row">
            {headers.map(label => (
              <th key={label} role="columnheader" scope="col">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody role="rowgroup">{children}</tbody>
      </table>
    </div>
  );
}
