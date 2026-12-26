import './paper.css';
import { PaperAutopilotCockpit } from '../components/PaperAutopilotCockpit';
import {
  AUTOPILOT_POLICY_ANCHOR_ID,
  readAutopilotSnapshot,
  summarizeAutopilotLimits,
} from '../components/paper-autopilot-helpers';
import { PaperCancellationPanel } from '../components/PaperCancellation';
import { PaperHelpPanel } from '../components/PaperHelpPanel';
import { RealtimeStatus } from '../components/RealtimeStatus';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  BookOpen,
  Check,
  Clock,
  Copy,
  Download,
  History,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  DEFAULT_PAPER_MAX_QTY,
  configuredPaperOrderInput,
  samePaperIntent,
  paperLedgerSchema,
  paperCancellationSchema,
  type PaperCancellation,
  type PaperOrderInput,
} from '../../shared/contracts';
import { useServerNow, useWorkbench } from '../context';
import { copyToClipboard } from '../lib/clipboard';
import { downloadLocalFile } from '../lib/download';
import { Badge, Change, Chart, DataStatusLine, Empty, Panel, Stat } from '../components/ui';
import { emptyStatus, freshness, QUOTE_REFRESH_MS } from '../../shared/status';
import {
  won,
  type BrokerOrder,
  type ConnectionState,
  type KisBar,
  type KisQuote,
  type PaperOrder,
} from '../../shared/model';
import {
  PAPER_AUDIT_MAX_ROWS,
  PAPER_LEDGER_PAGE_SIZE,
  PAPER_ORDER_STATUS_LABELS,
  PAPER_REALTIME_PHASE_LABELS,
  analyzeQuoteMetrics,
  buildPaperDiagnosticMarkdown,
  buildPaperDiagnosticPayload,
  buildPaperLedgerCsv,
  buildQuickSymbolChips,
  buildSymbolNameMap,
  describeAccountBalanceFreshness,
  describeBlockingGates,
  describeRealtimeAutopilotDisplay,
  evaluatePaperPreflight,
  filterBrokerOrders,
  filterLedgerOrders,
  formatIsoKst,
  formatIsoTimeKst,
  formatServerFileStamp,
  formatTradeDate,
  getBrokerOrderStatus,
  getValidServerNow,
  isBrokerOrderMatchedToLedger,
  paginateItems,
  parseAuditResponse,
  parseIsoMs,
  stepLimitPrice,
  stepOrderQty,
  summarizeBarsTrend,
  summarizePaperRiskTodayOrders,
  summarizeSymbolHolding,
  type BarRange,
  type BrokerStatusFilter,
  type LedgerStatusFilter,
  type SanitizedAuditEntry,
  type SideFilter,
} from './paper-helpers';

const pendingKey = 'kis-paper-pending';
type Recovery = {
  order: PaperOrder;
  evidenceId: string;
  evidence: { observedAt: string; tradeDate: string };
  candidates: BrokerOrder[];
  manualResolutionRequired?: boolean;
  message?: string;
};
type SettingsInput = { code: string; side: 'buy' | 'sell'; qty: string; price: string };
const inputPrefix = 'paper-settings-input:';

const PAPER_QUICK_NAV = [
  ['paper-autopilot', '자율 모의매매'],
  ['paper-entry', '종목·주문'],
  ['paper-broker', '계좌·당일 대조'],
  ['paper-ledger', '앱 주문 원장'],
  ['paper-cancel', '잔량 취소'],
  ['paper-realtime', '실시간 대조'],
  ['paper-backup', '진단 백업'],
] as const;

const LEDGER_STATUS_FILTERS: { id: LedgerStatusFilter; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'unresolved', label: '미확정(전송중·불명)' },
  { id: 'open', label: '미체결(접수·부분체결)' },
  { id: 'done', label: '완료(체결·취소)' },
  { id: 'rejected', label: '거부' },
];

interface AuditViewState {
  requestId: string;
  phase: 'loading' | 'ready' | 'error' | 'stale';
  entries: SanitizedAuditEntry[];
  totalCount: number;
  truncated: boolean;
  error: string;
}

function readSettingsInput(returnKey: unknown, requestedCode: string | null) {
  try {
    const local = window.history.state?.paperSettingsInput;
    const entry = local?.href === window.location.href ? local : null;
    const key = entry?.key ?? returnKey;
    if (typeof key !== 'string') return null;
    const snapshot = JSON.parse(sessionStorage.getItem(inputPrefix + key) ?? 'null');
    if (!snapshot || (!entry && snapshot.code !== requestedCode)) return null;
    const input = entry?.input ?? snapshot;
    if (
      typeof input.code !== 'string'
      || !['buy', 'sell'].includes(input.side)
      || typeof input.qty !== 'string'
      || typeof input.price !== 'string'
    ) {
      return null;
    }
    return { key, input: input as SettingsInput };
  } catch {
    return null;
  }
}

function rememberEntry(locationKey: string, key: string, input: SettingsInput) {
  if ((window.history.state?.key ?? 'default') !== locationKey) return;
  window.history.replaceState(
    { ...window.history.state, paperSettingsInput: { key, href: window.location.href, input } },
    '',
  );
}

/** 1회 승인 지정가/시장가 계약 요약 문구를 반환한다. */
function approvalModeLabel(
  approval: Extract<NonNullable<ReturnType<typeof paperLedgerSchema.parse>['minimumRun']>, { active: true }>,
): string {
  if (approval.orderType === 'market') return '시장가';
  const mode = approval.policy?.priceMode ?? 'current';
  const limit = approval.policy?.limitPrice;
  if (mode === 'cappedCurrent') return limit ? `지정가 · 상한 지정 현재가 (최대 ${won(limit)}원)` : '지정가 · 상한 지정 현재가';
  if (mode === 'fixed') return limit ? `지정가 · 계약 고정 (${won(limit)}원)` : '지정가 · 계약 고정';
  if (mode === 'lower') return limit ? `지정가 · 하한가 (${won(limit)}원)` : '지정가 · 하한가';
  return '지정가 · 현재가 일치';
}

export function Paper() {
  const location = useLocation();
  return <PaperForm key={location.key} />;
}

function PaperForm() {
  const { state, act, busy, available, connection, realtime, paperRisk, server, status } = useWorkbench();
  const serverNow = useServerNow();
  const [params] = useSearchParams();
  const location = useLocation();

  // 기존 설정 왕복 입력 보존 계약 100% 유지
  const [savedInput] = useState(() => readSettingsInput(location.state?.paperReturn, params.get('code')));
  const restored = savedInput?.input;
  const [formKey, setFormKey] = useState<string | null>(() => crypto.randomUUID());
  const entryKey = useRef(savedInput?.key);
  function rememberInput() {
    if (!formKey) return;
    try {
      const input = { code, side, qty, price };
      sessionStorage.setItem(inputPrefix + formKey, JSON.stringify(input));
      rememberEntry(location.key, formKey, input);
      entryKey.current = formKey;
    } catch {
      /* Settings navigation also works without draft storage. */
    }
  }

  const [code, setCode] = useState(() => restored?.code ?? params.get('code') ?? '005930');
  const [quote, setQuote] = useState<KisQuote | null>(null);
  const [bars, setBars] = useState<KisBar[]>([]);
  const [barRange, setBarRange] = useState<BarRange>(60);

  const [ordersChecked, setOrdersChecked] = useState(false);
  const [ordersCheckedAt, setOrdersCheckedAt] = useState<string | null>(null);
  const [orders, setOrders] = useState<PaperOrder[]>([]);
  const [brokerOrders, setBrokerOrders] = useState<BrokerOrder[]>([]);

  const [side, setSide] = useState<'buy' | 'sell'>(restored?.side ?? 'buy');
  const [price, setPrice] = useState(restored?.price ?? '');
  const [qty, setQty] = useState(restored?.qty ?? '1');
  const [confirmed, setConfirmed] = useState(false);
  const [draft, setDraft] = useState<PaperOrderInput | null>(null);

  useEffect(() => {
    // A field change starts a new editable input after submission.
    setFormKey(current => current ?? crypto.randomUUID());
    // Edits after returning belong to this entry. Other settings links keep their snapshot.
    if (entryKey.current) {
      try {
        rememberEntry(location.key, entryKey.current, { code, side, qty, price });
      } catch {
        /* Optional navigation memory. */
      }
    }
  }, [location.key, code, side, qty, price]);

  const [pending, setPending] = useState<PaperOrderInput | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [recoveryResolution, setRecoveryResolution] = useState<'cancelled' | 'rejected'>('cancelled');
  const [recoveryReason, setRecoveryReason] = useState('');
  const [recoveryOrgInput, setRecoveryOrgInput] = useState('01234');
  const [cancelInfo, setCancelInfo] = useState<PaperCancellation | null>(null);
  const [approval, setApproval] = useState<
    Extract<NonNullable<ReturnType<typeof paperLedgerSchema.parse>['minimumRun']>, { active: true }> | null
  >(null);

  const marketOrder = approval?.orderType === 'market';
  const cappedCurrent = approval?.policy?.priceMode === 'cappedCurrent';
  const pinnedSide = approval?.policy?.side ?? (approval ? 'buy' : undefined);
  const manualLimit = state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY;
  const effectiveLimit = Math.min(manualLimit, approval?.maxQty ?? manualLimit);
  const overLimit = Number(qty) > effectiveLimit;

  const [priceBlocked, setPriceBlocked] = useState(false);
  const [marketState, setMarketState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [ordersState, setOrdersState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [recoveryMessage, setRecoveryMessage] = useState('');
  const ordersError = ordersState === 'error';

  // 도움말·필터·페이지네이션·감사 타임라인·백업 상태 (순수 React state — history.replaceState 미호출)
  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const backupDetailsRef = useRef<HTMLDetailsElement>(null);

  const [brokerQuery, setBrokerQuery] = useState('');
  const [brokerSide, setBrokerSide] = useState<SideFilter>('all');
  const [brokerStatus, setBrokerStatus] = useState<BrokerStatusFilter>('all');

  const [ledgerQuery, setLedgerQuery] = useState('');
  const [ledgerSide, setLedgerSide] = useState<SideFilter>('all');
  const [ledgerStatus, setLedgerStatus] = useState<LedgerStatusFilter>('all');
  const [ledgerPage, setLedgerPage] = useState(1);

  const [auditView, setAuditView] = useState<AuditViewState | null>(null);
  const auditAbortRef = useRef<AbortController | null>(null);
  const auditVersionRef = useRef(0);
  const auditRequestIdRef = useRef<string | null>(null);

  const [backupFeedback, setBackupFeedback] = useState('');

  const submitting = useRef(false);
  const marketVersion = useRef(0);
  const priceEdited = useRef(Boolean(restored?.price));
  const pendingRecoveryFocus = useRef(false);

  // 엄격한 serverNow 단조 시계 가드 (Date.now / 무인자 new Date 호출 0회)
  const validServerNow = getValidServerNow(serverNow);
  const serverNowRef = useRef<number | null>(validServerNow);
  serverNowRef.current = validServerNow;

  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(pendingKey);
      if (raw) setPending(configuredPaperOrderInput.parse(JSON.parse(raw)));
    } catch {
      setStorageError(true);
    }
  }, []);

  useEffect(() => {
    if (!backupFeedback) return;
    const timer = window.setTimeout(() => setBackupFeedback(''), 5000);
    return () => window.clearTimeout(timer);
  }, [backupFeedback]);

  useEffect(() => () => {
    marketVersion.current++;
    auditAbortRef.current?.abort();
    auditRequestIdRef.current = null;
  }, []);

  /** 열려 있는 온디맨드 감사 뷰를 닫고 진행 중 요청을 정리한다. */
  function closeAudit() {
    auditAbortRef.current?.abort();
    auditAbortRef.current = null;
    auditVersionRef.current++;
    auditRequestIdRef.current = null;
    setAuditView(null);
  }

  /** 원장 갱신·복구 확정·주문 전송 시 열려 있는 온디맨드 감사 뷰를 즉시 무효화한다. */
  function invalidateAuditIfOpen(targetRequestId?: string) {
    if (!auditRequestIdRef.current) return;
    if (targetRequestId && auditRequestIdRef.current !== targetRequestId) return;
    auditAbortRef.current?.abort();
    auditAbortRef.current = null;
    auditVersionRef.current++;
    setAuditView(prev => {
      if (!prev) return null;
      if (targetRequestId && prev.requestId !== targetRequestId) return prev;
      return {
        requestId: prev.requestId,
        phase: 'stale',
        entries: [],
        totalCount: 0,
        truncated: false,
        error: '',
      };
    });
  }

  const [ledger, setLedger] = useState<'loading' | 'ready' | 'error'>('loading');
  async function loadLedger(signal?: AbortSignal) {
    try {
      const response = await fetch('/api/kis/ledger', { signal });
      if (!response.ok) throw new Error('원장 조회 실패');
      const result: { orders: PaperOrder[]; cancellation?: unknown } = await response.json();
      const { minimumRun } = paperLedgerSchema.parse(result);
      if (signal?.aborted) return;
      setApproval(minimumRun?.active ? minimumRun : null);
      if (minimumRun?.active) {
        if (minimumRun.code) setCode(minimumRun.code);
        setSide(minimumRun.policy?.side ?? 'buy');
        if (minimumRun.orderType === 'market') setPrice('0');
        else if (minimumRun.policy?.limitPrice) setPrice(String(minimumRun.policy.limitPrice));
      }
      setOrders(result.orders);
      setLedger('ready');
      setCancelInfo(paperCancellationSchema.safeParse(result.cancellation).data ?? null);
      invalidateAuditIfOpen();
      const raw = sessionStorage.getItem(pendingKey);
      if (raw) {
        const saved = configuredPaperOrderInput.parse(JSON.parse(raw));
        if (result.orders.some(o => samePaperIntent(o, saved))) {
          sessionStorage.removeItem(pendingKey);
          setPending(null);
          setDraft(null);
          setConfirmed(false);
        }
      }
    } catch {
      if (!signal?.aborted) setLedger('error');
    }
  }

  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    void loadLedger(controller.signal);
    return () => controller.abort();
  }, [available, realtime?.reconciledAt, paperRisk?.unresolvedCount]);

  const confirmation = pending ?? draft;
  const checkedCode = pending?.code ?? (confirmed ? confirmation?.code : null) ?? code;
  const realtimeMismatch = Boolean(realtime?.required && realtime.code !== checkedCode);
  const realtimeBlocked = Boolean(realtime?.required && (!realtime.ordersAllowed || !realtime.fresh || realtimeMismatch));

  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (confirmed) dialog.current?.showModal();
    else dialog.current?.close();
  }, [confirmed]);

  function selectSymbolCode(nextCode: string) {
    if (approval?.code) return;
    marketVersion.current++;
    priceEdited.current = false;
    setCode(nextCode);
    setMarketState('idle');
    setQuote(null);
    setBars([]);
    setPrice('');
  }

  async function market(e?: React.FormEvent) {
    e?.preventDefault();
    const version = ++marketVersion.current;
    setQuote(null);
    setBars([]);
    setMarketState('loading');
    try {
      const result = await act<{ quote: KisQuote; bars: KisBar[] }>('kis/market', { code });
      if (version !== marketVersion.current) return;
      setMarketState('idle');
      setQuote(result.quote);
      setBars(result.bars);
      if (!priceEdited.current) {
        setPrice(String(marketOrder ? 0 : approval?.policy?.limitPrice ?? result.quote.price));
      }
    } catch {
      if (version === marketVersion.current) setMarketState('error');
    }
  }

  async function refresh() {
    setOrdersState('loading');
    setRecoveryMessage('');
    setRecovery(null);
    setRecoveryConfirmed(false);
    try {
      const result = await act<{
        orders: PaperOrder[];
        brokerOrders: BrokerOrder[];
        cancellation?: unknown;
        connection?: ConnectionState;
      }>('kis/orders');
      paperLedgerSchema.parse(result);
      if (!Array.isArray(result.brokerOrders)) throw new Error('당일 주문 목록 미확인');
      setCancelInfo(paperCancellationSchema.safeParse(result.cancellation).data ?? null);
      const observedAt =
        result.connection?.status?.observedAt
        ?? result.connection?.checkedAt
        ?? (serverNowRef.current !== null ? new Date(serverNowRef.current).toISOString() : null);
      setOrdersChecked(true);
      setOrdersCheckedAt(observedAt);
      setOrders(result.orders);
      setLedger('ready');
      setBrokerOrders(result.brokerOrders);
      setOrdersState('idle');
      invalidateAuditIfOpen();
      return result;
    } catch {
      setCancelInfo(null);
      setOrdersState('error');
    }
  }

  async function submit() {
    const input = pending ?? draft;
    if (!input || submitting.current || !available || busy || storageError || realtimeBlocked) return;
    submitting.current = true;
    const originalKey = entryKey.current;
    let originalSnapshot: string | null = null;
    try {
      try {
        sessionStorage.setItem(pendingKey, JSON.stringify(input));
      } catch {
        setStorageError(true);
        return;
      }
      if (!pending) {
        try {
          if (originalKey) {
            originalSnapshot = sessionStorage.getItem(inputPrefix + originalKey);
            sessionStorage.removeItem(inputPrefix + originalKey);
          }
        } catch {
          /* Optional input history. */
        }
        entryKey.current = undefined;
        setFormKey(null);
      }
      setPending(input);
      setPriceBlocked(false);
      const result = await act<{ order: PaperOrder }>('kis/order', input);
      paperLedgerSchema.parse({ orders: [result.order] });
      if (result.order.requestId !== input.requestId) throw new Error('요청 ID 불일치');
      setOrders(old => [result.order, ...old.filter(o => o.requestId !== result.order.requestId)]);
      invalidateAuditIfOpen();
      setConfirmed(false);
      sessionStorage.removeItem(pendingKey);
      setPending(null);
      setDraft(null);
      await loadLedger();
    } catch (error) {
      setPriceBlocked(error instanceof Error && error.message.includes('승인 지정가 불일치'));
      if (!pending && error instanceof Error && 'definitive' in error && error.definitive) {
        try {
          sessionStorage.removeItem(pendingKey);
          setPending(null);
        } catch {
          setStorageError(true);
        }
        if (originalKey && originalSnapshot) {
          try {
            sessionStorage.setItem(inputPrefix + originalKey, originalSnapshot);
            entryKey.current = originalKey;
          } catch {
            /* Optional input history. */
          }
        }
        setFormKey(current => current ?? formKey ?? crypto.randomUUID());
      }
    } finally {
      submitting.current = false;
    }
  }

  async function inspect(id: string) {
    setRecovery(null);
    setRecoveryConfirmed(false);
    setRecoveryReason('');
    setRecoveryMessage('복구 후보 조회 중…');
    try {
      const inspected = await act<Recovery>('kis/recovery/inspect', { id });
      setRecovery(inspected);
      if (inspected.candidates[0]?.organization) {
        setRecoveryOrgInput(inspected.candidates[0].organization);
      } else if (inspected.order.organization) {
        setRecoveryOrgInput(inspected.order.organization);
      }
      setRecoveryMessage('');
    } catch {
      setRecoveryMessage('복구 후보 조회 실패 · 불명 상태를 유지합니다. 다시 조회하세요.');
    }
  }

  async function recover() {
    if (!recovery || !recoveryConfirmed || submitting.current || busy || !available) {
      return;
    }
    const isManualResolution = Boolean(
      recovery.manualResolutionRequired &&
        recovery.order.brokerId &&
        recovery.candidates.length === 1,
    );
    if (recovery.candidates.length !== 1) {
      return;
    }
    if (isManualResolution && recoveryReason.trim().length < 2) {
      return;
    }
    submitting.current = true;
    setRecoveryMessage('선택 주문을 대조하고 있습니다.');
    try {
      const candidate = recovery.candidates[0];
      const brokerId = candidate?.brokerId ?? recovery.order.brokerId!;
      const organization = candidate?.organization ?? recovery.order.organization ?? recoveryOrgInput.trim();
      const result = await act<{ order: PaperOrder }>('kis/recovery/confirm', {
        id: recovery.order.requestId,
        evidenceId: recovery.evidenceId,
        brokerId,
        organization,
        confirmed: true,
        ...(isManualResolution
          ? { resolution: recoveryResolution, reason: recoveryReason.trim() }
          : {}),
      });
      paperLedgerSchema.parse({ orders: [result.order] });
      setOrders(old => old.map(o => (o.requestId === result.order.requestId ? result.order : o)));
      invalidateAuditIfOpen(result.order.requestId);
      setRecovery(null);
      setRecoveryConfirmed(false);
      setRecoveryReason('');
      setRecoveryMessage('');
      ledgerHeading.current?.focus();
    } catch {
      setRecoveryMessage('연결 결과 미확인 · 원장과 복구 후보를 다시 조회하세요.');
      setRecoveryConfirmed(false);
    } finally {
      submitting.current = false;
    }
  }

  /**
   * 원장 실존 행의 명시적 버튼 클릭으로만 `GET /api/kis/audit?requestId=<id>` 단건 1회 조회.
   * AbortController + 버전 가드로 행 전환·언마운트·중복 클릭 경합을 차단한다.
   */
  async function fetchAudit(requestId: string) {
    if (!available) return;
    if (!orders.some(o => o.requestId === requestId)) return;
    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;
    const version = ++auditVersionRef.current;
    auditRequestIdRef.current = requestId;
    setAuditView({
      requestId,
      phase: 'loading',
      entries: [],
      totalCount: 0,
      truncated: false,
      error: '',
    });
    try {
      const response = await fetch(`/api/kis/audit?requestId=${encodeURIComponent(requestId)}`, {
        signal: controller.signal,
      });
      if (version !== auditVersionRef.current || controller.signal.aborted) return;
      if (!response.ok) {
        setAuditView({
          requestId,
          phase: 'error',
          entries: [],
          totalCount: 0,
          truncated: false,
          error:
            response.status === 404
              ? '해당 요청의 감사 이력을 찾지 못했습니다.'
              : '감사 이력을 불러오지 못했습니다. 원장과 주문 입력에는 영향이 없으며 잠시 후 다시 조회할 수 있습니다.',
        });
        return;
      }
      const raw: unknown = await response.json().catch(() => null);
      if (version !== auditVersionRef.current || controller.signal.aborted) return;
      const parsed = parseAuditResponse(raw);
      if (!parsed.ok) {
        setAuditView({
          requestId,
          phase: 'error',
          entries: [],
          totalCount: 0,
          truncated: false,
          error: parsed.error,
        });
        return;
      }
      setAuditView({
        requestId,
        phase: 'ready',
        entries: parsed.entries,
        totalCount: parsed.totalCount,
        truncated: parsed.truncated,
        error: '',
      });
    } catch {
      if (version !== auditVersionRef.current || controller.signal.aborted) return;
      setAuditView({
        requestId,
        phase: 'error',
        entries: [],
        totalCount: 0,
        truncated: false,
        error: '감사 이력 조회 중 연결 오류가 발생했습니다. 잠시 후 다시 조회하세요.',
      });
    }
  }

  function toggleAudit(requestId: string) {
    if (auditView?.requestId === requestId && auditView.phase !== 'stale') {
      closeAudit();
      return;
    }
    void fetchAudit(requestId);
  }

  const recoveryButton = useRef<HTMLButtonElement>(null);
  const reconcileButton = useRef<HTMLButtonElement>(null);
  const evidenceHeading = useRef<HTMLHeadingElement>(null);
  const ledgerHeading = useRef<HTMLHeadingElement>(null);
  const realtimeSection = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (recovery) evidenceHeading.current?.focus();
  }, [recovery]);

  // 기존 11개 차단 게이트 계약 100% 보존 (절대 추가·변경 금지)
  const unknown = orders.some(o => o.status === 'sending' || o.status === 'unknown');
  const orderBlocked =
    overLimit
    || realtimeBlocked
    || Boolean(pending)
    || storageError
    || !available
    || busy
    || !quote
    || quote.code !== code
    || quote.stopped
    || state.risk.halted
    || unknown
    || ledger !== 'ready';
  const recoverable = orders.find(o => o.status === 'unknown' && !o.brokerId);
  const realtimeActive = Boolean(realtime?.required || (realtime && realtime.phase !== 'stopped'));
  const cancelReason = !available
    ? '서버 연결 미확인 · 취소 대상 확인 전입니다.'
    : ledger === 'error' || ordersError
      ? '원장 또는 당일 대조 실패 · 취소 결과를 다시 조회하세요.'
      : null;

  // 불명 주문 보기 버튼 클릭 시 원장 필터·검색·페이지를 자동 초기화해 recoverable 포커스 체인을 보호
  function jumpToUnresolved() {
    if (recoverable) {
      const targetIndex = orders.findIndex(o => o === recoverable);
      const targetPage = targetIndex >= 0 ? Math.floor(targetIndex / PAPER_LEDGER_PAGE_SIZE) + 1 : 1;
      const needsReset = ledgerQuery !== '' || ledgerStatus !== 'all' || ledgerSide !== 'all' || ledgerPage !== targetPage;
      if (needsReset) {
        setLedgerQuery('');
        setLedgerStatus('all');
        setLedgerSide('all');
        setLedgerPage(targetPage);
        pendingRecoveryFocus.current = true;
      } else {
        recoveryButton.current?.focus();
      }
    } else {
      reconcileButton.current?.focus();
    }
  }

  useEffect(() => {
    if (!pendingRecoveryFocus.current) return;
    if (recoveryButton.current) {
      pendingRecoveryFocus.current = false;
      recoveryButton.current.focus();
    }
  }, [ledgerQuery, ledgerStatus, ledgerSide, ledgerPage, orders]);

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function jumpToSection(id: string) {
    if (id === AUTOPILOT_POLICY_ANCHOR_ID) {
      setPolicyOpenNonce(count => count + 1);
      return;
    }
    if (id === 'paper-backup' && backupDetailsRef.current) {
      backupDetailsRef.current.open = true;
    }
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      target.focus({ preventScroll: true });
    }
  }

  const [cockpitJumpNonce, setCockpitJumpNonce] = useState(0);
  const [policyOpenNonce, setPolicyOpenNonce] = useState(0);

  async function jumpToUnresolvedFromCockpit() {
    await loadLedger();
    setCockpitJumpNonce(count => count + 1);
  }

  useEffect(() => {
    if (cockpitJumpNonce === 0) return;
    const frame = window.requestAnimationFrame(() => {
      jumpToUnresolved();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [cockpitJumpNonce]);

  useEffect(() => {
    const targetId = location.hash.replace(/^#/, '');
    if (!targetId || targetId === AUTOPILOT_POLICY_ANCHOR_ID) return;
    const frame = window.requestAnimationFrame(() => jumpToSection(targetId));
    return () => window.cancelAnimationFrame(frame);
  }, [location.hash]);

  function handleQuickNavClick(event: React.MouseEvent<HTMLAnchorElement>, id: string) {
    event.preventDefault();
    jumpToSection(id);
  }

  // 실시간 신선도 판정 (RealtimeStatus.tsx 계약과 100% 일치)
  const quoteSeconds = realtime?.quoteSeconds ?? 5;
  const lastQuoteMs = parseIsoMs(realtime?.lastQuoteAt);
  const quoteAgeMs = validServerNow !== null && lastQuoteMs !== null ? validServerNow - lastQuoteMs : null;
  const realtimeFresh = Boolean(
    available
    && validServerNow !== null
    && realtime
    && realtime.fresh
    && quoteAgeMs !== null
    && quoteAgeMs >= 0
    && quoteAgeMs <= quoteSeconds * 1000,
  );
  const realtimeOrdersAllowed = Boolean(realtimeFresh && realtime?.ordersAllowed);
  const realtimePhaseLabel = available && realtime ? (PAPER_REALTIME_PHASE_LABELS[realtime.phase] ?? '상태 미확인') : '미확인';

  // HUD 및 파생 지표 계산
  const unresolvedCount = orders.filter(o => o.status === 'sending' || o.status === 'unknown').length;
  const blockingReasons = useMemo(
    () =>
      describeBlockingGates({
        available,
        storageError,
        ledger,
        halted: state.risk.halted,
        hasPending: Boolean(pending),
        unknown,
        realtimeBlocked,
        realtimeMismatch,
        realtimeCode: realtime?.code ?? null,
        checkedCode,
        overLimit,
        effectiveLimit,
        quote,
        code,
        busy,
      }),
    [
      available,
      storageError,
      ledger,
      state.risk.halted,
      pending,
      unknown,
      realtimeBlocked,
      realtimeMismatch,
      realtime?.code,
      checkedCode,
      overLimit,
      effectiveLimit,
      quote,
      code,
      busy,
    ],
  );

  const quoteMetrics = useMemo(() => (quote ? analyzeQuoteMetrics(quote) : null), [quote]);
  const barsTrend = useMemo(() => summarizeBarsTrend(bars, barRange), [bars, barRange]);
  const quickChips = useMemo(
    () => buildQuickSymbolChips(available ? connection.balance : undefined, available ? state.watchlist : [], state.instruments),
    [available, connection.balance, state.watchlist, state.instruments],
  );
  const selectedHolding = useMemo(
    () => (available ? summarizeSymbolHolding(code, connection.balance, quote) : null),
    [available, code, connection.balance, quote],
  );

  const preflight = useMemo(
    () =>
      evaluatePaperPreflight({
        available,
        code,
        side,
        priceInput: price,
        qtyInput: qty,
        marketOrder,
        quote,
        risk: state.risk,
        balance: connection.balance,
        paperRisk,
        brokerOrders,
        brokerOrdersChecked: ordersChecked,
      }),
    [available, code, side, price, qty, marketOrder, quote, state.risk, connection.balance, paperRisk, brokerOrders, ordersChecked],
  );

  const filteredBrokerOrders = useMemo(
    () => filterBrokerOrders(brokerOrders, { query: brokerQuery, side: brokerSide, status: brokerStatus }),
    [brokerOrders, brokerQuery, brokerSide, brokerStatus],
  );
  const brokerFilterActive = brokerQuery.trim().length > 0 || brokerSide !== 'all' || brokerStatus !== 'all';

  const filteredLedgerOrders = useMemo(
    () => filterLedgerOrders(orders, { query: ledgerQuery, side: ledgerSide, status: ledgerStatus }),
    [orders, ledgerQuery, ledgerSide, ledgerStatus],
  );
  const ledgerFilterActive = ledgerQuery.trim().length > 0 || ledgerSide !== 'all' || ledgerStatus !== 'all';
  const ledgerPagination = useMemo(
    () => paginateItems(filteredLedgerOrders, ledgerPage, PAPER_LEDGER_PAGE_SIZE),
    [filteredLedgerOrders, ledgerPage],
  );

  const hasObservedSnapshot = Boolean(
    server
    || status.lastSuccessAt !== null
    || connection.status.lastSuccessAt !== null
    || connection.status.observedAt !== null
    || connection.balance !== undefined
    || connection.authentication.lastSuccessAt !== null,
  );

  // 4카드 HUD 계산 (오프라인 시 미확인 고정)
  const gateHud = (() => {
    if (!available) return { tone: 'neutral', value: '미확인', sub: '로컬 서버 연결 확인 필요' };
    if (ledger === 'loading') return { tone: 'neutral', value: '원장 확인 중', sub: '저장 주문 원장 조회 대기' };
    if (ledger === 'error') return { tone: 'danger', value: '차단 · 원장 오류', sub: '원장 조회 실패로 신규 주문 차단' };
    if (state.risk.halted) return { tone: 'danger', value: '차단 · 긴급정지', sub: '긴급정지 해제 전 신규 주문 불가' };
    if (storageError) return { tone: 'danger', value: '차단 · 저장소 오류', sub: '요청 보존 저장소 확인 필요' };
    if (pending) return { tone: 'warn', value: '차단 · 전송미확인', sub: '동일 요청 확인 또는 원장 재조회 필요' };
    if (unknown) return { tone: 'danger', value: `차단 · 미확정 ${unresolvedCount}건`, sub: '응답 불명·전송 중 주문 대조 필요' };
    if (realtimeBlocked) return { tone: 'warn', value: '차단 · 실시간 미충족', sub: realtimeMismatch ? `구독 ${realtime?.code ?? '없음'} ≠ 대상 ${checkedCode}` : '시세 신선도·REST 대조 필요' };
    if (!quote || quote.code !== code) return { tone: 'neutral', value: '시세 조회 대기', sub: '종목 현재가 조회 후 주문 확인 가능' };
    if (quote.stopped) return { tone: 'danger', value: '차단 · 거래정지', sub: '거래정지 종목은 주문 불가' };
    if (overLimit) return { tone: 'warn', value: '차단 · 수량 초과', sub: `적용 한도 ${effectiveLimit}주 이내 입력` };
    return { tone: 'ok', value: '주문 확인 가능', sub: '사전 게이트 통과 · 전송 시 서버 재검사' };
  })();

  const autopilot = readAutopilotSnapshot(state);
  const symbolNameByCode = useMemo(
    () =>
      buildSymbolNameMap({
        positions: autopilot?.positions,
        balancePositions: connection.balance?.positions,
        candidates: autopilot?.signalBook?.candidates,
        instruments: state.instruments,
      }),
    [autopilot?.positions, autopilot?.signalBook?.candidates, connection.balance?.positions, state.instruments],
  );
  const serverTodayOrders = useMemo(
    () => summarizePaperRiskTodayOrders(available ? paperRisk : undefined, symbolNameByCode),
    [available, paperRisk, symbolNameByCode],
  );

  const accountFreshness = describeAccountBalanceFreshness(available, connection, autopilot);
  const realtimeView = describeRealtimeAutopilotDisplay({
    available,
    serverNow: validServerNow ?? NaN,
    realtime,
    autopilot,
    riskHalted: state.risk.halted,
  });

  const accountHud = !available
    ? { tone: 'neutral', value: '미확인', sub: '로컬 서버 연결 확인 필요' }
    : !connection.balance
      ? { tone: 'neutral', value: '조회 전', sub: '계좌·주문 조회 또는 연결·설정에서 확인' }
      : {
        tone: accountFreshness.hudTone,
        value: `예수금 ${won(connection.balance.cash)}원`,
        sub: `총평가 ${won(connection.balance.totalEquity)}원 · 보유 ${connection.balance.positions.length}종목 · ${accountFreshness.hudFreshLabel}`,
      };

  const realtimeHud = (() => {
    if (!available || !realtime) return { tone: 'neutral', value: '미확인', sub: '실시간 상태 미수신' };
    if (validServerNow === null) {
      return { tone: 'warn', value: '신선도 미확인', sub: `${realtimePhaseLabel} · 기준 시각 미확인` };
    }
    if (realtimeView.hudSummary) {
      return realtimeView.hudSummary;
    }
    if (realtimeOrdersAllowed) {
      return {
        tone: realtimeMismatch ? 'warn' : 'ok',
        value: realtimeMismatch ? '종목 불일치 · 차단' : '실시간 주문 허용',
        sub: `구독 ${realtime.code ?? '없음'} · ${realtimePhaseLabel} · 시세 신선`,
      };
    }
    return {
      tone: realtime.required ? 'warn' : 'neutral',
      value: realtime.required ? '실시간 주문 차단' : realtimePhaseLabel,
      sub: `구독 ${realtime.code ?? '없음'} · ${realtime.required ? 'REST 대조·시세 확인 필요' : '수동 REST 검증 적용'}`,
    };
  })();

  const autopilotSummary = summarizeAutopilotLimits(autopilot);

  const limitHud = !available
    ? { tone: 'neutral', value: '미확인', sub: '한도·1회 승인 상태 확인 전' }
    : {
      tone: approval ? 'ok' : 'neutral',
      value: approval ? `적용 ${effectiveLimit}주 · 1회 승인` : `수동 최대 ${manualLimit}주`,
      sub: `1회 ${won(state.risk.maxOrder)}원 · 종목별 ${won(state.risk.maxPosition)}원 · 손실 ${won(state.risk.dailyLoss)}원`,
    };

  const canStepPrice = Boolean(
    quote && quote.code === code && quoteMetrics?.hasValidTick && !marketOrder && !approval?.policy?.limitPrice,
  );

  function buildCurrentDiagnostic() {
    return buildPaperDiagnosticPayload({
      available,
      hasObservedSnapshot,
      validServerNow,
      ledger,
      code,
      quote,
      barsCount: bars.length,
      orderBlocked,
      blockingReasons,
      storageError,
      hasPending: Boolean(pending),
      manualLimit,
      effectiveLimit,
      risk: state.risk,
      approval: approval ? { maxQty: approval.maxQty, orderType: approval.orderType, code: approval.code } : null,
      connection,
      realtime,
      realtimeFresh,
      realtimeOrdersAllowed,
      orders,
      brokerOrders,
      brokerOrdersChecked: ordersChecked,
      brokerOrdersCheckedAt: ordersCheckedAt,
      cancelEligible: Boolean(cancelInfo?.candidate),
    });
  }

  function handleExportJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-paper-diagnostic-${stamp}.json`;
    const payload = buildCurrentDiagnostic();
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setBackupFeedback(`진단 JSON(${filename})을 로컬로 내려받았습니다. 비밀값·주문번호 0바이트 · 서버 전송 없음.`);
  }

  function handleExportCsv() {
    if (!available || ledger !== 'ready' || orders.length === 0) return;
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-paper-ledger-${stamp}.csv`;
    const csv = buildPaperLedgerCsv(orders);
    downloadLocalFile(filename, csv, 'text/csv;charset=utf-8');
    setBackupFeedback(`앱 주문 원장 CSV(${filename})를 로컬로 내려받았습니다. 비밀값·주문번호 0바이트 · 수식 방어 적용.`);
  }

  async function handleCopySummary() {
    const markdown = buildPaperDiagnosticMarkdown(buildCurrentDiagnostic());
    const copied = await copyToClipboard(markdown);
    if (copied) {
      setBackupFeedback('진단 요약(Markdown)을 클립보드에 복사했습니다. 비밀값·주문번호 0바이트.');
    } else {
      setBackupFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 JSON 내보내기를 이용하세요.');
    }
  }

  return (
    <div className="paper-page">
      <div className="paper-tools">
        <button
          ref={helpToggleRef}
          type="button"
          className="button secondary paper-help-toggle"
          aria-expanded={helpOpen}
          aria-controls={helpOpen ? helpPanelId : undefined}
          onClick={() => setHelpOpen(open => !open)}
        >
          <BookOpen size={14} aria-hidden="true" />
          KIS 모의 매매 사용방법
        </button>
        <Link
          to="/ontology?lens=paper"
          className="button secondary paper-visual-guide-link"
          data-testid="paper-visual-guide-link"
        >
          시각 사용법 가이드 (2D/3D)
        </Link>
        <nav className="paper-quick-nav" aria-label="KIS 모의 매매 빠른 이동">
          {PAPER_QUICK_NAV.map(([id, label]) => (
            <a key={id} href={`#${id}`} onClick={event => handleQuickNavClick(event, id)}>
              {label}
            </a>
          ))}
        </nav>
      </div>

      {helpOpen && <PaperHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

      {storageError && (
        <div className="notice warning" role="alert">
          요청 보존 저장소를 확인할 수 없어 주문을 차단했습니다. 저장된 요청과 서버 원장을 확인하세요.
        </div>
      )}
      {pending && (
        <div className="notice warning" role="status">
          <div>
            <strong>전송 결과 미확인</strong>
            <p>
              요청 {pending.requestId} · {pending.code} · {pending.qty}주 ×{' '}
              {'orderType' in pending
                ? '시장가'
                : 'priceMode' in pending
                  ? '재조회 현재가 (최대 ' + won(pending.price) + '원)'
                  : won(pending.price) + '원'}
              . 새 주문은 차단하며 자동 재전송하지 않습니다. 같은 요청을 다시 보내면 기존 접수를 반환하거나, 서버에 미접수된 경우
              새로 접수할 수 있습니다.
            </p>
            <button className="button secondary" disabled={!available || busy || storageError} onClick={() => setConfirmed(true)}>
              동일 요청 확인
            </button>
            <button className="button secondary" disabled={!available || busy} onClick={() => void loadLedger()}>
              저장 원장 다시 읽기
            </button>
          </div>
        </div>
      )}
      {!/^\d{6}$/.test(code) && (
        <div className="notice warning" role="status">
          현재 주문 화면은 숫자 6자리 종목만 지원합니다. 코드 {code}는 이 화면에서 조회·주문할 수 없습니다.{' '}
          <Link to="/watchlist">관심종목으로 돌아가기</Link>
        </div>
      )}
      {unknown && ledger === 'ready' && (
        <div className="notice warning paper-unresolved" role="status">
          <div>
            <strong>주문 결과 확인 필요 · 신규 전송 차단</strong>
            <p>
              {recoverable ? '응답 불명 주문을 KIS 앱과 대조하세요.' : '진행 중인 주문의 상태를 계좌·당일 주문에서 대조하세요.'}{' '}
              자동 재전송하지 않습니다.
            </p>
          </div>
          <button
            className="button small secondary"
            disabled={!available || busy}
            onClick={jumpToUnresolved}
          >
            {recoverable ? '불명 주문 보기' : '당일 주문 대조로 이동'}
          </button>
        </div>
      )}
      {realtimeActive && (
        <div className="notice compact" role="status">
          <div>
            <strong>
              {realtimeView.isAutopilotSingleSymbolIdle
                ? `KIS 실시간 · 수동 단건 주문 차단 (단건 시세 대기 · 자율 WS ${realtimeView.subscribedCount}종목 감시 중)`
                : `KIS 실시간 · ${realtimeBlocked ? '현재 주문 차단' : '수신 상태'}`}
            </strong>
            <p>
              {realtimeView.isAutopilotSingleSymbolIdle
                ? (realtimeMismatch
                  ? `수동 주문 대상 ${checkedCode} · 대표 수신 ${realtime?.code ?? '없음'}. 종목·시세 수신 전까지 수동 단건 주문은 차단되며, 자율 WS ${realtimeView.subscribedCount}종목 감시는 정상 가동 중입니다.`
                  : realtimeView.messageLine)
                : (realtimeMismatch
                  ? `주문 대상 ${checkedCode} · 실시간 수신 종목 ${realtime?.code ?? '없음'}. 주문 대상의 시세와 대조를 확인하세요.`
                  : realtime?.message)}
            </p>
          </div>
          <button className="button small secondary" onClick={() => realtimeSection.current?.focus()}>
            실시간 상태 및 조작 보기
          </button>
        </div>
      )}
      {approval && (
        <div className="notice paper-approval-banner" role="note" aria-label="1회 승인 계약 활성 안내">
          <div>
            <strong>1회 승인 계약 활성</strong>
            <p>
              승인 종목 {approval.code ?? '069500'} · {pinnedSide === 'sell' ? '매도' : '매수'} · {approvalModeLabel(approval)} · 승인 수량 상한 {approval.maxQty}주 (적용 {effectiveLimit}주) · 요청 ID {approval.requestId.slice(0, 8)}…
            </p>
          </div>
          <Link className="text-link" to="/settings/trading">
            매매 설정 보기 ↗
          </Link>
        </div>
      )}

      <p className="paper-environment">
        <ShieldCheck size={17} aria-hidden="true" />
        KIS 모의 계좌 전용 · 조회와 주문은 모의 서버에 전달됩니다.
      </p>

      <section className="paper-hud" aria-label="KIS 모의 실행 건전성 요약">
        <article className={`paper-hud-card tone-${gateHud.tone}`} aria-label="주문 실행 게이트 카드">
          <div className="paper-hud-top">
            <span className="paper-hud-label">주문 실행 게이트</span>
            <span className="paper-source-tag">로컬 원장</span>
          </div>
          <strong className="paper-hud-value">{gateHud.value}</strong>
          <p className="paper-hud-sub">{gateHud.sub}</p>
        </article>

        <article className={`paper-hud-card tone-${accountHud.tone}`} aria-label="KIS 모의 계좌 요약 카드">
          <div className="paper-hud-top">
            <span className="paper-hud-label">KIS 모의 계좌</span>
            <span className="paper-source-tag">서버 실측</span>
          </div>
          <strong className="paper-hud-value">{accountHud.value}</strong>
          <p className="paper-hud-sub">
            {accountHud.sub}{' '}
            <Link className="text-link paper-hud-link" to="/settings">
              연결·설정 ↗
            </Link>
          </p>
        </article>

        <article className={`paper-hud-card tone-${realtimeHud.tone}`} aria-label="실시간 수신·대조 상태 카드">
          <div className="paper-hud-top">
            <span className="paper-hud-label">실시간 수신 · 대조</span>
            <span className="paper-source-tag">서버 실측</span>
          </div>
          <strong className="paper-hud-value">{realtimeHud.value}</strong>
          <p className="paper-hud-sub">{realtimeHud.sub}</p>
        </article>

        <article className={`paper-hud-card tone-${limitHud.tone}`} aria-label="한도·1회 승인 현황 카드">
          <div className="paper-hud-top">
            <span className="paper-hud-label">한도 · 1회 승인</span>
            <span className="paper-source-tag">서버 실측</span>
          </div>
          <strong className="paper-hud-value">{limitHud.value}</strong>
          <p className="paper-hud-sub">
            {limitHud.sub}{' '}
            <Link className="text-link paper-hud-link" to="/settings/trading/general">
              한도 관리 ↗
            </Link>
          </p>
          {available && autopilotSummary && (
            <p className="paper-hud-sub paper-hud-autopilot" data-testid="paper-hud-autopilot-limit">
              <span>{autopilotSummary.hudOrderLimitText}</span>{' '}
              <a
                className="text-link paper-hud-link"
                href={`#${AUTOPILOT_POLICY_ANCHOR_ID}`}
                onClick={event => handleQuickNavClick(event, AUTOPILOT_POLICY_ANCHOR_ID)}
              >
                정책 설정 ↗
              </a>
            </p>
          )}
        </article>
      </section>

      <PaperAutopilotCockpit
        onJumpToSection={jumpToSection}
        onJumpToUnresolved={jumpToUnresolvedFromCockpit}
        unresolvedOrderCount={unresolvedCount}
        policyOpenNonce={policyOpenNonce}
      />

      <div id="paper-entry" className="paper-entry paper-anchor" tabIndex={-1}>
        <Panel title="KIS 종목 조회" action={<Badge>REST · 수동 갱신</Badge>}>
          <form className="button-row market-query" onSubmit={market}>
            <label className="field">
              국내 종목코드 (6자리)
              <input
                aria-label="KIS 종목코드"
                readOnly={!!approval?.code}
                value={code}
                required
                pattern="[0-9]{6}"
                maxLength={6}
                onChange={e => {
                  marketVersion.current++;
                  priceEdited.current = false;
                  setCode(e.target.value);
                  setMarketState('idle');
                  setQuote(null);
                  setBars([]);
                  setPrice('');
                }}
              />
            </label>
            <button className="button secondary" disabled={!available || busy}>
              <RefreshCw size={15} aria-hidden="true" />
              시세·일봉 조회
            </button>
          </form>

          {quickChips.length > 0 && (
            <div className="paper-symbol-chips" role="group" aria-label="보유·관심 종목 빠른 선택">
              <span className="paper-chips-label">빠른 선택</span>
              <div className="paper-chips-list">
                {quickChips.map(chip => {
                  const selected = chip.code === code;
                  return (
                    <button
                      key={chip.code}
                      type="button"
                      className={`paper-chip${selected ? ' active' : ''}${chip.source === 'holding' || chip.source === 'both' ? ' held' : ''}`}
                      aria-pressed={selected}
                      disabled={Boolean(approval?.code)}
                      onClick={() => selectSymbolCode(chip.code)}
                    >
                      {chip.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {available && connection.balance && /^\d{6}$/.test(code) && (
            <div className="paper-holding-card" role="group" aria-label="선택 종목 KIS 보유 요약">
              {selectedHolding ? (
                <>
                  <div className="paper-holding-head">
                    <strong>{selectedHolding.displayTitle}</strong>
                    <Badge tone="teal">KIS 보유 중</Badge>
                  </div>
                  <dl className="paper-holding-grid">
                    <div>
                      <dt>보유 / 주문가능</dt>
                      <dd>
                        {selectedHolding.qty.toLocaleString('ko-KR')}주 / {selectedHolding.sellableText}
                      </dd>
                    </div>
                    <div>
                      <dt>평균 매입가</dt>
                      <dd>{selectedHolding.averageText}</dd>
                    </div>
                    <div>
                      <dt>평가액</dt>
                      <dd>{selectedHolding.evalValueText}</dd>
                    </div>
                    <div>
                      <dt>
                        평가손익
                        {selectedHolding.refPriceSource === 'quote'
                          ? ' (시세 기준)'
                          : selectedHolding.refPriceSource === 'balance'
                            ? ' (잔고 기준)'
                            : ''}
                      </dt>
                      <dd className={selectedHolding.evalProfit.tone}>
                        {selectedHolding.evalProfit.text}{' '}
                        <small className={selectedHolding.returnRate.tone}>({selectedHolding.returnRate.text})</small>
                      </dd>
                    </div>
                  </dl>
                </>
              ) : (
                <p className="muted tiny paper-holding-empty">선택 종목({code}) KIS 모의 보유 없음</p>
              )}
            </div>
          )}

          {quote ? (
            <>
              <div className="quote">
                <strong>
                  {won(quote.price)}
                  <small>KRW</small>
                </strong>
                <Change value={quote.change} />
                <Badge>{quote.stopped ? '거래정지' : '종목코드 ' + quote.code}</Badge>
              </div>
              <DataStatusLine
                label="KIS 현재가 상태"
                status={
                  validServerNow === null
                    ? {
                      ...emptyStatus('kis-paper'),
                      phase: 'stale',
                      complete: true,
                      observedAt: quote.receivedAt,
                      lastSuccessAt: quote.receivedAt,
                      staleAfterMs: QUOTE_REFRESH_MS,
                    }
                    : freshness(
                      {
                        ...emptyStatus('kis-paper'),
                        phase: 'ready',
                        complete: true,
                        observedAt: quote.receivedAt,
                        lastSuccessAt: quote.receivedAt,
                        staleAfterMs: QUOTE_REFRESH_MS,
                      },
                      validServerNow,
                    )
                }
              />

              {quoteMetrics && (
                <dl className="paper-quote-metrics" aria-label="호가 및 가격제한폭 요약">
                  <div>
                    <dt>상한가</dt>
                    <dd>
                      {quoteMetrics.upperText}
                      {quoteMetrics.upperRoom && (
                        <small className={quoteMetrics.upperRoom.tone}> ({quoteMetrics.upperRoom.text})</small>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>하한가</dt>
                    <dd>
                      {quoteMetrics.lowerText}
                      {quoteMetrics.lowerRoom && (
                        <small className={quoteMetrics.lowerRoom.tone}> ({quoteMetrics.lowerRoom.text})</small>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>가격제한폭 위치</dt>
                    <dd>
                      {quoteMetrics.bandPct !== null ? (
                        <>
                          <span>{quoteMetrics.bandPct}%</span>
                          <div className="paper-band-meter" aria-hidden="true">
                            <span style={{ width: `${quoteMetrics.bandPct}%` }} />
                          </div>
                        </>
                      ) : (
                        '계산 불가'
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>호가단위</dt>
                    <dd>{quoteMetrics.tickText}</dd>
                  </div>
                  <div>
                    <dt>누적 거래량</dt>
                    <dd>{quoteMetrics.volumeText}</dd>
                  </div>
                  <div>
                    <dt>업종 · 거래 상태</dt>
                    <dd>
                      {quoteMetrics.sectorText} ·{' '}
                      <span className={`paper-trade-state tone-${quoteMetrics.tradeStateTone}`}>
                        {quoteMetrics.tradeStateLabel}
                      </span>
                    </dd>
                  </div>
                </dl>
              )}

              {bars.length ? (
                <details className="paper-bars">
                  <summary>수정 일봉 {bars.length}개</summary>
                  {barsTrend ? (
                    <>
                      <div className="paper-bars-toolbar">
                        <div className="tabs" role="group" aria-label="일봉 구간 선택">
                          {([20, 60, 100] as const).map(rangeOption => (
                            <button
                              key={rangeOption}
                              type="button"
                              className={barRange === rangeOption ? 'active' : ''}
                              aria-pressed={barRange === rangeOption}
                              onClick={() => setBarRange(rangeOption)}
                            >
                              {rangeOption}일
                            </button>
                          ))}
                        </div>
                        <span className="muted tiny">
                          표시 {barsTrend.sliced.length}거래일 ({barsTrend.firstDate} ~ {barsTrend.lastDate})
                        </span>
                      </div>
                      <Chart
                        values={barsTrend.sliced.map(b => b.close)}
                        height={240}
                        label={`KIS ${code} 수정 일봉 종가`}
                      />
                      <div className="chart-axis">
                        <span>{barsTrend.firstDate}</span>
                        <span>최대 100개 · 수정 일봉</span>
                        <span>{barsTrend.lastDate}</span>
                      </div>
                      <dl className="paper-trend-grid" aria-label="수정 일봉 구간 추세 요약">
                        <div>
                          <dt>구간 수익률</dt>
                          <dd className={barsTrend.pct.tone}>
                            {barsTrend.pct.text} <small>({barsTrend.diff.text})</small>
                          </dd>
                        </div>
                        <div>
                          <dt>구간 최고 / 최저 종가</dt>
                          <dd>
                            최고 {won(barsTrend.maxBar.close)}원 ({formatTradeDate(barsTrend.maxBar.date)}) · 최저{' '}
                            {won(barsTrend.minBar.close)}원 ({formatTradeDate(barsTrend.minBar.date)})
                          </dd>
                        </div>
                        <div>
                          <dt>SMA 20</dt>
                          <dd>
                            {barsTrend.sma20 ? (
                              <>
                                {won(barsTrend.sma20.avg)}원{' '}
                                <small className={barsTrend.sma20.disparity.tone}>
                                  이격 {barsTrend.sma20.disparity.text}
                                </small>
                              </>
                            ) : (
                              '표본 부족 (20거래일 미만)'
                            )}
                          </dd>
                        </div>
                        <div>
                          <dt>SMA 60</dt>
                          <dd>
                            {barsTrend.sma60 ? (
                              <>
                                {won(barsTrend.sma60.avg)}원{' '}
                                <small className={barsTrend.sma60.disparity.tone}>
                                  이격 {barsTrend.sma60.disparity.text}
                                </small>
                              </>
                            ) : (
                              '표본 부족 (60거래일 미만)'
                            )}
                          </dd>
                        </div>
                      </dl>
                    </>
                  ) : (
                    <>
                      <Chart values={bars.map(b => b.close)} height={240} label={`KIS ${code} 수정 일봉 종가`} />
                      <div className="chart-axis">
                        <span>{bars[0]?.date}</span>
                        <span>최대 100개 · 수정 일봉</span>
                        <span>{bars.at(-1)?.date}</span>
                      </div>
                    </>
                  )}
                </details>
              ) : (
                <p className="muted tiny">조회된 일봉 없음</p>
              )}
              <p className="muted tiny">
                현재가 수신 시각은 마지막 거래 시각이 아닙니다. 장외에는 마지막 시세가 표시될 수 있습니다.
              </p>
            </>
          ) : (
            <p className="muted" role="status">
              {marketState === 'error'
                ? '시세 조회 실패 · 종목과 연결을 확인한 뒤 다시 조회하세요.'
                : marketState === 'loading'
                  ? '현재가와 수정 일봉을 조회하고 있습니다.'
                  : '6자리 종목코드로 KIS 현재가와 수정 일봉을 조회하세요.'}
            </p>
          )}
        </Panel>

        <Panel title="KIS 모의 주문" action={<Badge>{marketOrder ? '시장가' : '지정가'} · 현금</Badge>}>
          <form
            onSubmit={e => {
              e.preventDefault();
              if (orderBlocked) return;
              setDraft({
                code,
                side,
                price: marketOrder ? 0 : Number(price),
                ...(marketOrder && { orderType: 'market' as const }),
                ...(cappedCurrent && { side: 'buy' as const, priceMode: 'cappedCurrent' as const }),
                qty: Number(qty),
                requestId: approval?.requestId ?? crypto.randomUUID(),
              });
              setConfirmed(true);
            }}
          >
            <div className="side-tabs">
              <button
                type="button"
                className={side === 'buy' ? 'buy active' : ''}
                aria-pressed={side === 'buy'}
                disabled={pinnedSide === 'sell'}
                onClick={() => setSide('buy')}
              >
                매수
              </button>
              <button
                type="button"
                className={side === 'sell' ? 'sell active' : ''}
                aria-pressed={side === 'sell'}
                disabled={pinnedSide === 'buy'}
                onClick={() => setSide('sell')}
              >
                매도
              </button>
            </div>
            <label className="field">
              대상 종목
              <input readOnly value={quote?.code ?? '먼저 종목 조회'} />
            </label>
            <label className="field">
              {marketOrder ? '시장가 주문단가 (원)' : cappedCurrent ? '매수 단가 상한 (원)' : '지정가 (원)'}
              <input
                type="number"
                required
                readOnly={marketOrder || !!approval?.policy?.limitPrice}
                min={marketOrder ? 0 : 1}
                max="10000000"
                step="1"
                value={price}
                onFocus={() => {
                  priceEdited.current = true;
                }}
                onChange={e => {
                  priceEdited.current = true;
                  setPrice(e.target.value);
                }}
              />
            </label>
            <div className="paper-steppers" role="group" aria-label="호가 빠른 조정">
              <button
                type="button"
                disabled={!canStepPrice}
                onClick={() => {
                  const next = stepLimitPrice(price, quote, 'down');
                  if (next !== null) {
                    priceEdited.current = true;
                    setPrice(next);
                  }
                }}
              >
                -1호가
              </button>
              <button
                type="button"
                disabled={!canStepPrice}
                onClick={() => {
                  const next = stepLimitPrice(price, quote, 'current');
                  if (next !== null) {
                    priceEdited.current = true;
                    setPrice(next);
                  }
                }}
              >
                현재가
              </button>
              <button
                type="button"
                disabled={!canStepPrice}
                onClick={() => {
                  const next = stepLimitPrice(price, quote, 'up');
                  if (next !== null) {
                    priceEdited.current = true;
                    setPrice(next);
                  }
                }}
              >
                +1호가
              </button>
            </div>

            <label className="field">
              수량 (주)
              <input
                type="number"
                required
                min="1"
                max={effectiveLimit}
                step="1"
                value={qty}
                onChange={e => setQty(e.target.value)}
              />
            </label>
            <div className="paper-steppers" role="group" aria-label="수량 빠른 조정">
              <button type="button" onClick={() => setQty(stepOrderQty(qty, effectiveLimit, 'down'))}>
                -1주
              </button>
              <button type="button" onClick={() => setQty(stepOrderQty(qty, effectiveLimit, 'up'))}>
                +1주
              </button>
              <button type="button" onClick={() => setQty(stepOrderQty(qty, effectiveLimit, 'max'))}>
                최대 ({effectiveLimit}주)
              </button>
            </div>

            <p className="tiny muted">
              수동 한도 {manualLimit}주
              {approval && ` · 이번 1회 승인 상한 ${approval.maxQty}주 · 적용 한도 ${effectiveLimit}주`} ·{' '}
              <Link
                className="text-link"
                onClick={rememberInput}
                state={{ paperKey: formKey }}
                to={`/settings/trading/general?from=paper&code=${encodeURIComponent(code)}`}
              >
                {approval ? '적용 한도 보기' : '수량 한도 변경'}
              </Link>
            </p>
            {overLimit && <p role="alert">이 주문은 최대 {effectiveLimit}주까지 입력할 수 있습니다.</p>}
            {ledger === 'error' && <p role="status">저장 원장을 읽지 못해 새 주문을 차단했습니다. 페이지를 새로고침하세요.</p>}
            {realtimeBlocked && <p role="status">현재 종목의 실시간 시세와 주문 허용 상태를 확인한 뒤 주문하세요.</p>}

            <div className="order-total">
              <span>{marketOrder ? '상한가 기준 검사 금액' : cappedCurrent ? '최대 주문 금액' : '주문 금액'}</span>
              <strong>
                {won((marketOrder ? (quote?.upper ?? 0) : Number(price)) * Number(qty))}
                <small>원</small>
              </strong>
            </div>

            {blockingReasons.length > 0 && (
              <div className="paper-gate-box" role="note" aria-label="현재 주문 확인 차단 사유">
                <strong>현재 차단 사유 ({blockingReasons.length}건)</strong>
                <ul>
                  {blockingReasons.map(reason => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              </div>
            )}

            <div className="paper-preflight" role="note" aria-label="클라이언트 추정 주문 사전 점검">
              <div className="paper-preflight-head">
                <strong>주문 사전 점검 (비차단 참고)</strong>
                <div className="paper-preflight-badges">
                  <span className="paper-source-tag">클라이언트 추정</span>
                  <span className={`paper-preflight-pill ${preflight.warnCount > 0 ? 'warn' : 'ok'}`}>
                    {preflight.warnCount > 0
                      ? `주의 ${preflight.warnCount}건`
                      : preflight.unknownCount > 0
                        ? `통과 ${preflight.okCount} · 미확인 ${preflight.unknownCount}`
                        : '점검 항목 정상'}
                  </span>
                </div>
              </div>
              <ul className="paper-preflight-list">
                {preflight.items.map(item => (
                  <li key={item.id} className={`sev-${item.severity}`}>
                    <span className="paper-preflight-tag">
                      {item.severity === 'warn' ? '주의' : item.severity === 'ok' ? '정상' : '미확인'}
                    </span>
                    <div>
                      <strong>{item.label}</strong>
                      <span>{item.detail}</span>
                    </div>
                  </li>
                ))}
              </ul>
              <p className="paper-preflight-footnote">
                클라이언트 추정 참고치이며 주문을 차단하지 않습니다. 실제 미수 없는 매수가능수량 및 최신 시세·한도는
                주문 전송 시 KIS·로컬 서버가 최종 재검사합니다.
              </p>
            </div>

            <p className="tiny muted top-gap">
              서버가 현재 계좌·미체결·매수 가능 수량·한도를 다시 검사합니다. 주문 접수는 체결 완료가 아닙니다.
            </p>
            <button
              className={`button wide ${side === 'buy' ? 'buy-button' : 'sell-button'}`}
              disabled={orderBlocked}
            >
              KIS 모의 주문 확인
            </button>
          </form>
        </Panel>
      </div>

      <div id="paper-broker" className="paper-anchor" tabIndex={-1}>
        <Panel
          title="KIS 계좌·당일 주문 대조"
          className="paper-broker"
          action={
            <button
              ref={reconcileButton}
              className="button secondary"
              disabled={!available || busy}
              onClick={() => void refresh()}
            >
              <RefreshCw size={15} aria-hidden="true" />
              계좌·주문 조회
            </button>
          }
        >
          <div className="stats-grid three">
            <Stat
              label="KIS 모의 예수금"
              value={connection.balance ? `${won(connection.balance.cash)}원` : '조회 전'}
              sub={accountFreshness.statCashSub}
            />
            <Stat
              label="KIS 보유 종목"
              value={connection.balance ? `${connection.balance.positions.length}개` : '조회 전'}
              sub={accountFreshness.statHoldingsSub}
            />
            <Stat
              label="당일 주문"
              value={
                ordersChecked
                  ? `${brokerOrders.length}건`
                  : serverTodayOrders.hasOrders
                    ? `${serverTodayOrders.totalCount}건`
                    : '조회 전'
              }
              sub={
                ordersChecked
                  ? ordersCheckedAt
                    ? `조회 ${formatIsoTimeKst(ordersCheckedAt)} · ${ordersError ? '이전 조회값' : '수동 갱신'}`
                    : `조회 완료 · ${ordersError ? '이전 조회값' : '수동 갱신'}`
                  : serverTodayOrders.hasOrders
                    ? `${serverTodayOrders.summaryLabel}${
                        serverTodayOrders.openCount > 0 ? ` · 미체결 잔량 ${serverTodayOrders.openCount}건` : ''
                      }${
                        serverTodayOrders.cancelledCount > 0 ? ` · 취소 ${serverTodayOrders.cancelledCount}건` : ''
                      } · 대조 ${formatIsoTimeKst(serverTodayOrders.observedAt)}`
                    : 'KIS 당일 전체 조회 전'
              }
            />
          </div>
          {ordersState === 'loading' && <p role="status">계좌와 당일 주문을 대조하고 있습니다.</p>}
          {ordersError && (
            <p className="notice warning" role="alert">
              {ordersChecked
                ? '계좌·주문 조회 실패. 이전 조회값은 최신이 아닙니다.'
                : '계좌·주문 조회 실패. 수량을 확인하지 못했습니다. 다시 조회하세요.'}
            </p>
          )}
          {ordersChecked ? (
            <>
              <p className="muted tiny">
                {ordersCheckedAt ? `확인 시각 ${formatIsoKst(ordersCheckedAt)}.` : '확인 시각 미확인.'} 다른 매체에서
                생성한 당일 주문도 포함합니다. 이 표는 계좌·주문 조회 시점의 결과이며 실시간 REST 대조 결과는 자동
                반영하지 않습니다.
              </p>
              {brokerOrders.length ? (
                <>
                  <div className="paper-filter-bar" role="group" aria-label="당일 브로커 주문 필터">
                    <label className="paper-search-box">
                      <Search size={14} aria-hidden="true" />
                      <input
                        type="search"
                        aria-label="당일 주문 검색"
                        placeholder="종목명·코드·주문번호 검색"
                        value={brokerQuery}
                        onChange={e => setBrokerQuery(e.target.value)}
                      />
                    </label>
                    <select
                      aria-label="당일 주문 방향 필터"
                      value={brokerSide}
                      onChange={e => setBrokerSide(e.target.value as SideFilter)}
                    >
                      <option value="all">방향 전체</option>
                      <option value="buy">매수 주문</option>
                      <option value="sell">매도 주문</option>
                    </select>
                    <select
                      aria-label="당일 주문 상태 필터"
                      value={brokerStatus}
                      onChange={e => setBrokerStatus(e.target.value as BrokerStatusFilter)}
                    >
                      <option value="all">상태 전체</option>
                      <option value="open">미체결(접수·부분체결)</option>
                      <option value="filled">체결</option>
                      <option value="cancelled">취소</option>
                    </select>
                    {brokerFilterActive && (
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() => {
                          setBrokerQuery('');
                          setBrokerSide('all');
                          setBrokerStatus('all');
                        }}
                      >
                        필터 초기화
                      </button>
                    )}
                    <span className="paper-filter-count">
                      {brokerFilterActive
                        ? `전체 ${brokerOrders.length}건 중 ${filteredBrokerOrders.length}건 표시`
                        : `총 ${brokerOrders.length}건`}
                    </span>
                  </div>

                  {filteredBrokerOrders.length > 0 ? (
                    <div className="table-scroll">
                      <table>
                        <thead>
                          <tr>
                            <th>종목 / 주문번호</th>
                            <th>방향</th>
                            <th>주문</th>
                            <th>체결</th>
                            <th>잔량</th>
                            <th>취소확인</th>
                            <th>상태</th>
                            <th>원장 대조</th>
                          </tr>
                        </thead>
                        <tbody>
                          {filteredBrokerOrders.map(o => {
                            const matched = isBrokerOrderMatchedToLedger(o, orders);
                            const brokerSt = getBrokerOrderStatus(o);
                            return (
                              <tr key={`${o.date}-${o.brokerId}`}>
                                <td>
                                  <span>{o.name}</span>
                                  <small className="cell-small">{o.brokerId}</small>
                                </td>
                                <td>{o.side === 'buy' ? '매수' : '매도'}</td>
                                <td>{o.qty}</td>
                                <td>{o.filled}</td>
                                <td>{o.remaining}</td>
                                <td>{o.confirmedCancelQty === undefined ? '미제공' : `${o.confirmedCancelQty}주`}</td>
                                <td>
                                  {brokerSt === 'cancelled'
                                    ? '취소'
                                    : brokerSt === 'filled'
                                      ? '체결'
                                      : brokerSt === 'partial'
                                        ? '부분체결'
                                        : '접수'}
                                </td>
                                <td>
                                  <Badge tone={matched ? 'teal' : 'neutral'}>
                                    {matched ? '앱 원장 일치' : '외부 매체·미연결'}
                                  </Badge>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="paper-filter-empty" role="status">
                      <p>조건에 맞는 당일 주문이 없습니다. (전체 {brokerOrders.length}건 중 0건 일치)</p>
                      <button
                        type="button"
                        className="button secondary small-button"
                        onClick={() => {
                          setBrokerQuery('');
                          setBrokerSide('all');
                          setBrokerStatus('all');
                        }}
                      >
                        필터 초기화
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <Empty title="당일 주문 없음">KIS 모의 계좌에 조회되는 당일 주문이 없습니다.</Empty>
              )}
            </>
          ) : serverTodayOrders.hasOrders ? (
            <div className="paper-risk-reconciled" data-testid="paper-risk-reconciled-orders">
              <p className="muted tiny">
                직전 서버 대조 시각 {formatIsoKst(serverTodayOrders.observedAt)} 기준 {serverTodayOrders.summaryLabel} 요약입니다.{' '}
                {serverTodayOrders.reconcileGuidance}
              </p>
              <div className="table-scroll">
                <table aria-label="서버 직전 대조 당일 주문 요약">
                  <thead>
                    <tr>
                      <th>종목</th>
                      <th>방향</th>
                      <th>주문단가</th>
                      <th>미체결 잔량</th>
                      <th>상태</th>
                    </tr>
                  </thead>
                  <tbody>
                    {serverTodayOrders.rows.map(row => (
                      <tr key={row.key}>
                        <td>{row.displayTitle}</td>
                        <td>{row.sideLabel}</td>
                        <td>{row.priceText}</td>
                        <td>{row.remaining}주</td>
                        <td>
                          <Badge tone={row.badgeTone}>{row.statusLabel}</Badge>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            ordersState === 'idle' && <p className="muted">계좌·주문을 아직 조회하지 않았습니다.</p>
          )}
        </Panel>
      </div>

      <section id="paper-ledger" className="panel paper-ledger paper-anchor" tabIndex={-1}>
        <header className="panel-head">
          <h2 ref={ledgerHeading} tabIndex={-1}>
            이 앱에서 전송한 KIS 모의 주문
          </h2>
          <Link className="text-link" to="/design?screen=paper">
            처리 계약 보기
          </Link>
        </header>
        {ledger !== 'ready' ? (
          <Empty
            title={
              !available
                ? '로컬 서버 연결 대기'
                : ledger === 'loading'
                  ? '저장된 주문 원장 조회 중'
                  : '주문 원장 조회 실패'
            }
          >
            {ledger === 'error'
              ? '원장 확인 전에는 새 주문을 전송하지 않습니다. 연결을 확인한 후 페이지를 새로고침하세요.'
              : '원장 확인 후 주문 가능 여부를 표시합니다.'}
          </Empty>
        ) : orders.length ? (
          <>
            <div className="paper-filter-bar" role="group" aria-label="앱 주문 원장 필터">
              <label className="paper-search-box">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="앱 주문 원장 검색"
                  placeholder="종목코드·요청ID·주문번호·메시지 검색"
                  value={ledgerQuery}
                  onChange={e => {
                    setLedgerQuery(e.target.value);
                    setLedgerPage(1);
                  }}
                />
              </label>

              <div className="paper-chip-group" role="group" aria-label="앱 주문 원장 상태 필터">
                {LEDGER_STATUS_FILTERS.map(option => {
                  const active = ledgerStatus === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={`paper-chip${active ? ' active' : ''}`}
                      aria-pressed={active}
                      onClick={() => {
                        setLedgerStatus(option.id);
                        setLedgerPage(1);
                      }}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>

              <select
                aria-label="앱 주문 원장 방향 필터"
                value={ledgerSide}
                onChange={e => {
                  setLedgerSide(e.target.value as SideFilter);
                  setLedgerPage(1);
                }}
              >
                <option value="all">방향 전체</option>
                <option value="buy">매수 주문</option>
                <option value="sell">매도 주문</option>
              </select>

              {ledgerFilterActive && (
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => {
                    setLedgerQuery('');
                    setLedgerSide('all');
                    setLedgerStatus('all');
                    setLedgerPage(1);
                  }}
                >
                  원장 필터 초기화
                </button>
              )}

              <span className="paper-filter-count">
                {ledgerFilterActive
                  ? `전체 ${orders.length}건 중 ${filteredLedgerOrders.length}건 표시`
                  : `총 ${orders.length}건`}
              </span>
            </div>

            {ledgerPagination.rows.length > 0 ? (
              <>
                <table className="paper-orders" aria-label="이 앱의 KIS 주문 원장">
                  <thead>
                    <tr>
                      <th scope="col">종목 · 주문</th>
                      <th scope="col">처리 상태</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerPagination.rows.map(o => {
                      const isAuditOpen = auditView?.requestId === o.requestId;
                      return (
                        <tr key={o.requestId}>
                          <td>
                            <strong>
                              {o.code} · {o.side === 'buy' ? '매수' : '매도'}
                            </strong>
                            <span className="cell-small">
                              {o.orderType === 'market' ? '시장가' : `${won(o.price)}원`} × {o.qty}주
                            </span>
                            <details>
                              <summary>주문 식별 정보</summary>
                              <span className="cell-small">거래일 {o.tradeDate}</span>
                              <span className="cell-small">증권사 주문번호 {o.brokerId ?? '미확정'}</span>
                              <span className="cell-small">
                                앱 요청 ID <span>{o.requestId}</span>
                              </span>
                            </details>
                          </td>
                          <td>
                            <Badge tone={o.status === 'filled' ? 'teal' : 'neutral'}>
                              {PAPER_ORDER_STATUS_LABELS[o.status]}
                            </Badge>
                            <span className="cell-small">
                              {(o.status === 'unknown' || o.status === 'sending') && '미확정 · '}체결 {o.filled}주 · 잔량{' '}
                              {o.remaining}주
                            </span>
                            {o.message && <span className="cell-small">{o.message}</span>}
                            <div className="paper-row-actions">
                              {o.status === 'unknown' && !o.brokerId && (
                                <button
                                  ref={o === recoverable ? recoveryButton : undefined}
                                  type="button"
                                  className="button small secondary"
                                  disabled={!available || busy}
                                  onClick={() => void inspect(o.requestId)}
                                >
                                  불명 복구 조회
                                </button>
                              )}
                              {o.status === 'unknown' && Boolean(o.brokerId) && (
                                <button
                                  type="button"
                                  className="button small secondary"
                                  disabled={!available || busy}
                                  onClick={() => void inspect(o.requestId)}
                                >
                                  수동 종결 복구
                                </button>
                              )}
                              <button
                                type="button"
                                className="button small secondary paper-audit-btn"
                                aria-expanded={isAuditOpen}
                                disabled={!available}
                                onClick={() => toggleAudit(o.requestId)}
                              >
                                <History size={13} aria-hidden="true" />
                                {isAuditOpen && auditView?.phase !== 'stale' ? '감사 이력 닫기' : '감사 이력 보기'}
                              </button>
                            </div>

                            {isAuditOpen && auditView && (
                              <div className="paper-audit-box" role="region" aria-label={`감사 이력 타임라인 (${o.requestId})`}>
                                <div className="paper-audit-head">
                                  <strong>단건 감사 타임라인</strong>
                                  <span className="paper-source-tag">온디맨드 요약</span>
                                </div>
                                {auditView.phase === 'loading' && (
                                  <p className="muted tiny" role="status">
                                    감사 이력을 조회하고 있습니다…
                                  </p>
                                )}
                                {auditView.phase === 'stale' && (
                                  <div className="paper-audit-stale" role="status">
                                    <p>원장 상태가 갱신되어 감사 이력이 무효화되었습니다. 최신 이력을 다시 조회하세요.</p>
                                    <button
                                      type="button"
                                      className="button secondary small-button"
                                      disabled={!available}
                                      onClick={() => void fetchAudit(o.requestId)}
                                    >
                                      감사 이력 다시 조회
                                    </button>
                                  </div>
                                )}
                                {auditView.phase === 'error' && (
                                  <div className="paper-audit-error" role="status">
                                    <p>{auditView.error}</p>
                                    <button
                                      type="button"
                                      className="button secondary small-button"
                                      disabled={!available}
                                      onClick={() => void fetchAudit(o.requestId)}
                                    >
                                      다시 조회
                                    </button>
                                  </div>
                                )}
                                {auditView.phase === 'ready' && (
                                  <>
                                    {auditView.entries.length === 0 ? (
                                      <p className="muted tiny" role="status">
                                        기록된 감사 이력이 없습니다.
                                      </p>
                                    ) : (
                                      <>
                                        {auditView.truncated && (
                                          <p className="paper-audit-truncated" role="note">
                                            전체 {auditView.totalCount}건 중 최신 {PAPER_AUDIT_MAX_ROWS}건만 표시합니다.{' '}
                                            <Link className="text-link" to="/orders?view=kis">
                                              주문 관리에서 전체 보기 ↗
                                            </Link>
                                          </p>
                                        )}
                                        <ol className="paper-audit-list">
                                          {auditView.entries.map(entry => (
                                            <li key={entry.id} className="paper-audit-item">
                                              <div className="paper-audit-item-head">
                                                <strong>{entry.actionLabel}</strong>
                                                <span className="paper-audit-actor">{entry.actorLabel}</span>
                                                <time dateTime={parseIsoMs(entry.at) !== null ? entry.at : undefined}>
                                                  {entry.atKst}
                                                </time>
                                              </div>
                                              <div className="paper-audit-transition">
                                                상태 전이: {entry.beforeLabel} → {entry.afterLabel}
                                              </div>
                                              {entry.recoverySummary && (
                                                <div className="paper-audit-meta">{entry.recoverySummary}</div>
                                              )}
                                              {entry.evidenceSummary && (
                                                <div className="paper-audit-meta">
                                                  근거 요약: 관측 {entry.evidenceSummary.observedAtKst} · 거래일{' '}
                                                  {entry.evidenceSummary.tradeDate}
                                                  {entry.evidenceSummary.ordersCount !== null &&
                                                    ` · 당일주문 ${entry.evidenceSummary.ordersCount}건`}
                                                  {entry.evidenceSummary.positionsCount !== null &&
                                                    ` · 보유 ${entry.evidenceSummary.positionsCount}종목`}
                                                </div>
                                              )}
                                            </li>
                                          ))}
                                        </ol>
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>

                {ledgerPagination.totalPages > 1 && (
                  <div className="paper-pagination" role="group" aria-label="앱 주문 원장 페이지 이동">
                    <button
                      type="button"
                      className="button secondary small-button"
                      disabled={ledgerPagination.page <= 1}
                      onClick={() => setLedgerPage(p => Math.max(1, p - 1))}
                    >
                      이전 페이지
                    </button>
                    <span className="muted tiny">
                      {ledgerPagination.page} / {ledgerPagination.totalPages}페이지 ({ledgerPagination.start}–
                      {ledgerPagination.end} / {ledgerPagination.total}건)
                    </span>
                    <button
                      type="button"
                      className="button secondary small-button"
                      disabled={ledgerPagination.page >= ledgerPagination.totalPages}
                      onClick={() => setLedgerPage(p => Math.min(ledgerPagination.totalPages, p + 1))}
                    >
                      다음 페이지
                    </button>
                  </div>
                )}
              </>
            ) : (
              <div className="paper-filter-empty" role="status">
                <p>조건에 맞는 주문 원장이 없습니다. (전체 {orders.length}건 중 0건 일치)</p>
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => {
                    setLedgerQuery('');
                    setLedgerSide('all');
                    setLedgerStatus('all');
                    setLedgerPage(1);
                  }}
                >
                  원장 필터 초기화
                </button>
              </div>
            )}
          </>
        ) : (
          <Empty title="앱의 KIS 주문 기록 없음">로컬 데모 주문은 이 목록에 포함되지 않습니다.</Empty>
        )}
      </section>

      {recoveryMessage && (
        <p className="notice compact" role="status">
          {recoveryMessage}
        </p>
      )}
      {recovery && (
        <section className="panel paper-recovery">
          <header className="panel-head">
            <h2 ref={evidenceHeading} tabIndex={-1}>
              불명 주문 연결 확인
            </h2>
            <Badge tone={recovery.candidates.length === 1 ? 'teal' : 'neutral'}>
              {recovery.candidates.length === 1 ? '유일 후보 확인' : '유일 후보 없음 · 불명 유지'}
            </Badge>
          </header>
          <p>
            요청 {recovery.order.requestId} · 원래 거래일 {recovery.evidence.tradeDate} · 조회{' '}
            {formatIsoKst(recovery.evidence.observedAt)}
          </p>
          <p>
            조회는 주문 전송이 아닙니다. 후보가 없거나 여러 건이면 불명을 유지합니다. 고정한 복구 유효시간 안에 연결해야 하며
            서버가 다시 조회합니다.
          </p>
          {recovery.candidates.map(c => (
            <p key={`${c.date}-${c.brokerId}`}>
              주문번호 {c.brokerId} · 조직번호 {c.organization} · {c.date} · {c.code} · {c.side === 'buy' ? '매수' : '매도'} ·{' '}
              {c.qty}주 × {c.orderType === 'market' ? '시장가' : `${won(c.price)}원`} · 체결 {c.filled} / 잔량 {c.remaining}
            </p>
          ))}
          {recovery.manualResolutionRequired && recovery.order.brokerId && recovery.candidates.length === 1 ? (
            <div className="paper-manual-recovery-fields">
              <p role="status">
                {recovery.message ?? '잔량 0·취소 근거 미비 불명 주문입니다. KIS 앱 대조 결과를 입력해 확정하세요.'}
              </p>
              <label className="field">
                <span>확정 종결 상태</span>
                <select
                  value={recoveryResolution}
                  onChange={e => setRecoveryResolution(e.target.value as 'cancelled' | 'rejected')}
                >
                  <option value="cancelled">취소 종결 (cancelled)</option>
                  <option value="rejected">거부 종결 (rejected)</option>
                </select>
              </label>
              {!recovery.candidates[0]?.organization && !recovery.order.organization && (
                <label className="field">
                  <span>조직번호 (1~5자리 숫자)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={recoveryOrgInput}
                    onChange={e => setRecoveryOrgInput(e.target.value)}
                  />
                </label>
              )}
              <label className="field">
                <span>브로커 HTS·앱 대조 사유 메모</span>
                <input
                  type="text"
                  placeholder="예: KIS 모의 앱에서 잔량 2주 취소 완료 직접 대조 확인"
                  value={recoveryReason}
                  onChange={e => setRecoveryReason(e.target.value)}
                />
              </label>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={recoveryConfirmed}
                  onChange={e => setRecoveryConfirmed(e.target.checked)}
                />
                KIS 모의 앱·HTS에서 위 확정 상태와 잔량 0 종결을 직접 확인했습니다
              </label>
            </div>
          ) : recovery.candidates.length === 1 ? (
            <label className="check-row">
              <input
                type="checkbox"
                checked={recoveryConfirmed}
                onChange={e => setRecoveryConfirmed(e.target.checked)}
              />
              KIS 앱의 주문번호·거래일·종목·방향·수량·가격을 확인했습니다
            </label>
          ) : (
            <p role="status">유일한 후보 없음 · 불명 유지</p>
          )}
          <button
            className="button secondary"
            disabled={
              !available ||
              busy ||
              !recoveryConfirmed ||
              (recovery.manualResolutionRequired && recovery.order.brokerId && recovery.candidates.length === 1
                ? recoveryReason.trim().length < 2 || !/^\d{1,5}$/.test(recovery.candidates[0]?.organization ?? recovery.order.organization ?? recoveryOrgInput.trim())
                : recovery.candidates.length !== 1)
            }
            onClick={() => void recover()}
          >
            {recovery.manualResolutionRequired && recovery.order.brokerId && recovery.candidates.length === 1 ? '수동 대조 종결 확정' : '선택 주문 연결'}
          </button>
        </section>
      )}

      <div id="paper-cancel" className="paper-anchor" tabIndex={-1}>
        <PaperCancellationPanel
          info={cancelReason ? { candidate: null, reason: cancelReason } : ledger === 'ready' ? cancelInfo : null}
          orders={orders}
          refreshOrders={refresh}
        />
      </div>

      <div
        id="paper-realtime"
        ref={realtimeSection}
        className="paper-anchor paper-realtime-wrap"
        role="group"
        aria-label="실시간 수신 및 대조 조작"
        tabIndex={-1}
      >
        {checkedCode !== code && (
          <p className="paper-realtime-target">실시간 수신 대상 {checkedCode} · 미확인 요청의 종목</p>
        )}
        <RealtimeStatus code={checkedCode} />
      </div>

      <section id="paper-backup" className="panel paper-backup paper-anchor" aria-label="로컬 진단 백업 및 원장 연결" tabIndex={-1}>
        <details ref={backupDetailsRef} className="paper-backup-details">
          <summary>로컬 진단 백업 (비밀값·주문번호 0바이트)</summary>
          <div className="paper-backup-body">
            <p className="muted tiny">
              <Clock size={12} aria-hidden="true" /> 기준 시각 (KST):{' '}
              {validServerNow !== null ? formatIsoKst(new Date(validServerNow).toISOString()) : '기준 시각 미확인 (파일명 undated)'}
              {' · '}비밀값·토큰·계좌번호·증권사 주문번호(<code>brokerId</code>)·조직번호(<code>organization</code>)·감사{' '}
              <code>evidence</code> 원문은 0바이트 제외됩니다.
            </p>
            <div className="paper-backup-actions" role="group" aria-label="로컬 진단 백업 실행">
              <button type="button" className="button secondary small-button" onClick={handleExportJson}>
                <Download size={13} aria-hidden="true" />
                JSON 내보내기
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!available || ledger !== 'ready' || orders.length === 0}
                onClick={handleExportCsv}
              >
                <Download size={13} aria-hidden="true" />
                CSV 내보내기
              </button>
              <button type="button" className="button secondary small-button" onClick={() => void handleCopySummary()}>
                <Copy size={13} aria-hidden="true" />
                진단 요약 복사
              </button>
            </div>
            {backupFeedback && (
              <p className="paper-live-note" role="status" aria-live="polite">
                <Check size={13} aria-hidden="true" />
                {backupFeedback}
              </p>
            )}
          </div>
        </details>
        <div className="paper-footer-links">
          <Link to="/orders?view=kis">주문 관리에서 KIS 모의 원장 보기</Link>
        </div>
      </section>

      <dialog
        ref={dialog}
        className="order-dialog"
        aria-labelledby="kis-order-confirm-title"
        onCancel={() => setConfirmed(false)}
        onClose={() => setConfirmed(false)}
      >
        <div className="panel-head">
          <h2 id="kis-order-confirm-title">KIS 모의 계좌로 전송</h2>
          <button className="icon-button" aria-label="KIS 주문 확인 닫기" onClick={() => setConfirmed(false)}>
            <X size={18} />
          </button>
        </div>
        <Badge tone="teal">실제 KIS 모의 서버</Badge>
        <p>
          종목 {confirmation?.code} · {confirmation?.side === 'buy' ? '매수' : '매도'}
          <br />
          {confirmation?.qty}주 ×{' '}
          {confirmation && 'orderType' in confirmation
            ? '시장가'
            : confirmation && 'priceMode' in confirmation
              ? '재조회 현재가 (최대 ' + won(confirmation.price) + '원)'
              : won(confirmation?.price ?? 0) + '원'}
          <br />
          요청 ID {confirmation?.requestId}
        </p>
        <p>모의 계좌에 주문을 접수합니다. 취소 가능 여부는 접수 후 미체결 잔량 취소에서 확인하세요.</p>
        {priceBlocked && (
          <Link
            onClick={rememberInput}
            state={{ paperKey: formKey }}
            to={`/settings/trading/once/2?from=paper&code=${encodeURIComponent(code)}`}
            className="text-link"
          >
            지정가 적용 조건 확인
          </Link>
        )}
        {realtimeBlocked && (
          <p role="status">요청 종목 {checkedCode}의 실시간 시세·대조 상태를 확인해야 전송할 수 있습니다.</p>
        )}
        <div className="button-row">
          <button className="button secondary" onClick={() => setConfirmed(false)}>
            돌아가기
          </button>
          <button
            className="button primary"
            disabled={realtimeBlocked || busy || !available || storageError || (!pending && state.risk.halted)}
            onClick={() => void submit()}
          >
            KIS 모의 주문 전송
          </button>
        </div>
      </dialog>
    </div>
  );
}
