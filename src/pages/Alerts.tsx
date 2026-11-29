import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { BookOpen, Check, Copy, Download, Layers, Search } from 'lucide-react';
import { useWorkbench } from '../context';
import { Empty, Panel } from '../components/ui';
import { RealtimeStatus } from '../components/RealtimeStatus';
import { AlertsHelpPanel } from '../components/AlertsHelpPanel';
import type { ConnectionState, Event as WorkspaceEvent } from '../../shared/model';
import { authenticationStatus } from '../../shared/status';
import './Alerts.css';

const ALERTS_MAX_EVENTS = 1000;
const ALERTS_PAGE_SIZE = 25;
const ALERTS_KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const ALERTS_DAY_MS = 24 * 60 * 60 * 1000;
const CSV_DANGEROUS_PATTERN = /^(?:[\t\r\n]|[\s\u0000-\u0020\u007F]*[=+\-@])/;

const alertFilters = [
  { key: 'level', label: '중요도', options: [['info', '안내'], ['warning', '주의'], ['error', '오류']] },
  { key: 'env', label: '환경', options: [['demo', 'DEMO'], ['kis-paper', 'KIS 모의'], ['shared', '공통 위험'], ['unknown', '미확인']] },
  { key: 'read', label: '읽음 상태', options: [['unread', '미읽음'], ['read', '읽음']] },
] as const;

const ALERT_TARGET_OPTIONS = [
  ['risk', '위험관리'],
  ['paper', 'KIS 모의 매매'],
  ['settings', '연결·설정'],
  ['orders', '주문·체결'],
  ['strategies', '전략'],
  ['unassigned', '기타·미지정'],
] as const;

type AlertTargetKey = (typeof ALERT_TARGET_OPTIONS)[number][0];
type AlertPeriodFilter = 'all' | 'today' | '24h' | '7d';
type AlertSortKey = 'newest' | 'oldest' | 'severity';
type AlertPresetId = 'all' | 'urgent-unread' | 'kis-paper' | 'risk-failure' | 'request-id';

interface AlertsPrivateState {
  alertsSearch: string;
  trackedRequestId: string | null;
  alertsUrgentOnly: boolean;
  alertsRiskFailureOnly: boolean;
  alertsRequestIdOnly: boolean;
}

const DEFAULT_ALERTS_PRIVATE_STATE: AlertsPrivateState = {
  alertsSearch: '',
  trackedRequestId: null,
  alertsUrgentOnly: false,
  alertsRiskFailureOnly: false,
  alertsRequestIdOnly: false,
};

const ALERT_PERIOD_OPTIONS: { id: AlertPeriodFilter; label: string }[] = [
  { id: 'all', label: '전체 기간' },
  { id: 'today', label: '오늘(KST)' },
  { id: '24h', label: '최근 24시간' },
  { id: '7d', label: '최근 7일' },
];

const ALERT_SORT_OPTIONS: { id: AlertSortKey; label: string }[] = [
  { id: 'newest', label: '최신순' },
  { id: 'oldest', label: '오래된순' },
  { id: 'severity', label: '심각도 우선' },
];

const LEVEL_LABELS: Record<WorkspaceEvent['level'], string> = {
  info: '안내',
  warning: '주의',
  error: '오류',
};

const ENV_LABELS: Record<'demo' | 'kis-paper' | 'shared' | 'unknown', string> = {
  demo: 'DEMO',
  'kis-paper': 'KIS 모의',
  shared: '공통 위험',
  unknown: '환경 미확인',
};

const TARGET_LABELS: Record<AlertTargetKey, string> = {
  risk: '위험관리',
  paper: 'KIS 모의 매매',
  settings: '연결·설정',
  orders: '주문·체결',
  strategies: '전략',
  unassigned: '기타·미지정',
};

const SEVERITY_RANK: Record<WorkspaceEvent['level'], number> = {
  error: 3,
  warning: 2,
  info: 1,
};

const REALTIME_PHASE_LABELS = {
  stopped: '미연결',
  connecting: '연결 중',
  reconciling: '대조 필요',
  ready: '대조 완료',
  disconnected: '수신 중단',
  error: '오류',
} as const;

const alertsKstFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

type DisplayEventItem =
  | { kind: 'single'; key: string; event: WorkspaceEvent }
  | { kind: 'group'; key: string; items: WorkspaceEvent[] };

/** 이벤트의 원인 이동 경로와 라벨을 계산한다. */
function alertCause(event: WorkspaceEvent) {
  if (!event.target) return null;
  const kis = event.environment === 'kis-paper';
  const prefix = kis ? 'KIS 모의 ' : event.environment === 'demo' ? 'DEMO ' : '';
  switch (event.target) {
    case 'strategies': return { to: kis ? '/strategies?environment=kis-paper' : '/strategies', label: prefix + '전략' };
    case 'orders': return { to: kis ? '/orders?view=kis' : '/orders', label: prefix + '주문·체결' };
    case 'risk': return { to: kis ? '/risk?env=kis' : '/risk', label: '위험관리' };
    case 'paper': return { to: '/paper', label: 'KIS 모의 매매' };
    case 'settings': return { to: '/settings', label: '연결·설정' };
  }
}

function hasOwnKey(obj: unknown, key: string): obj is Record<string, unknown> {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function readOwnPrivateField(sources: readonly unknown[], key: string): { found: boolean; value: unknown } {
  for (const source of sources) {
    if (hasOwnKey(source, key)) {
      return { found: true, value: source[key] };
    }
  }
  return { found: false, value: undefined };
}

/**
 * window.history.state(최상위 -> usr) 최신값을 최우선으로 읽고 location.state는 최후 폴백으로만 사용한다.
 * 명시적으로 기록된 키("", null, false)는 hasOwnProperty로 판정해 다음 소스로 fallthrough 하지 않는다.
 */
function readAlertsPrivateState(locationState: unknown): AlertsPrivateState {
  const histObj = typeof history !== 'undefined' && history.state && typeof history.state === 'object'
    ? (history.state as Record<string, unknown>)
    : null;
  const usrObj = histObj && hasOwnKey(histObj, 'usr') && histObj.usr && typeof histObj.usr === 'object'
    ? (histObj.usr as Record<string, unknown>)
    : null;
  const sources = [histObj, usrObj, locationState];

  const searchField = readOwnPrivateField(sources, 'alertsSearch');
  const trackedField = readOwnPrivateField(sources, 'trackedRequestId');
  const urgentField = readOwnPrivateField(sources, 'alertsUrgentOnly');
  const riskField = readOwnPrivateField(sources, 'alertsRiskFailureOnly');
  const requestIdOnlyField = readOwnPrivateField(sources, 'alertsRequestIdOnly');

  return {
    alertsSearch: searchField.found && typeof searchField.value === 'string' ? searchField.value : '',
    trackedRequestId: trackedField.found && typeof trackedField.value === 'string' && trackedField.value.length > 0
      ? trackedField.value
      : null,
    alertsUrgentOnly: urgentField.found && typeof urgentField.value === 'boolean' ? urgentField.value : false,
    alertsRiskFailureOnly: riskField.found && typeof riskField.value === 'boolean' ? riskField.value : false,
    alertsRequestIdOnly: requestIdOnlyField.found && typeof requestIdOnlyField.value === 'boolean' ? requestIdOnlyField.value : false,
  };
}

/** 프라이빗 검색어·추적 요청 ID·프리셋을 URL 미노출 상태로 window.history.state 최상위와 usr에 함께 동기화한다. */
function persistAlertsPrivateHistory(next: AlertsPrivateState) {
  try {
    const base = history.state && typeof history.state === 'object' ? (history.state as Record<string, unknown>) : {};
    const existingUsr = hasOwnKey(base, 'usr') && base.usr && typeof base.usr === 'object'
      ? (base.usr as Record<string, unknown>)
      : {};
    const nextUsr = {
      ...existingUsr,
      alertsSearch: next.alertsSearch,
      trackedRequestId: next.trackedRequestId,
      alertsUrgentOnly: next.alertsUrgentOnly,
      alertsRiskFailureOnly: next.alertsRiskFailureOnly,
      alertsRequestIdOnly: next.alertsRequestIdOnly,
    };
    history.replaceState({
      ...base,
      usr: nextUsr,
      alertsSearch: next.alertsSearch,
      trackedRequestId: next.trackedRequestId,
      alertsUrgentOnly: next.alertsUrgentOnly,
      alertsRiskFailureOnly: next.alertsRiskFailureOnly,
      alertsRequestIdOnly: next.alertsRequestIdOnly,
    }, '');
  } catch {
    /* 브라우저 history 쓰기가 제한돼도 인메모리 필터는 정상 동작한다. */
  }
}

/** epoch ms를 KST(Asia/Seoul) 달력 일자 인덱스로 변환한다. */
function alertsKstDayIndex(ms: number): number {
  return Math.floor((ms + ALERTS_KST_OFFSET_MS) / ALERTS_DAY_MS);
}

/** ISO 시각을 KST YYYY-MM-DD HH:mm:ss 문자열로 변환한다. */
function formatAlertsKstTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${alertsKstFormatter.format(date)} KST`;
}

/** 서버 기준 시각(serverNow) 대비 상대 경과 시간을 계산한다(미래 시각 시계 오차 시 생략). */
function formatAlertsRelativeTime(iso: string, serverNowMs: number | null): string | null {
  if (serverNowMs === null) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const diff = serverNowMs - ms;
  if (diff < 0) return null;
  if (diff < 60_000) return '방금 전';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}분 전`;
  if (diff < ALERTS_DAY_MS) return `${Math.floor(diff / 3_600_000)}시간 전`;
  return `${Math.floor(diff / ALERTS_DAY_MS)}일 전`;
}

/** 보관 슬롯 소진율 구간(0~79% / 80~99% / 100%)과 표시 퍼센트가 충돌하지 않도록 내림 정규화한다. */
function formatAlertsSlotPct(count: number): number {
  const ratio = count / ALERTS_MAX_EVENTS;
  if (ratio <= 0) return 0;
  if (ratio >= 1) return 100;
  if (ratio >= 0.8) return Math.min(99, Math.max(80, Math.floor(ratio * 100)));
  return Math.min(79, Math.max(0, Math.floor(ratio * 100)));
}

/** KIS REST 연결·인증(만료 우선)·최초 미조회 상태를 정직하게 분류해 라벨로 반환한다. */
function formatKisConnectionLabel(
  connection: ConnectionState,
  available: boolean,
  validServerNow: number | null,
): string {
  if (!available) return '미확인';
  const auth = authenticationStatus(connection.authentication, validServerNow ?? NaN);
  const balanceReady = connection.connected && connection.status.phase === 'ready' && connection.status.complete;

  // server/kis.ts:307-311 계약상 잔고 캐시(ready) 유지 중에도 토큰이 만료될 수 있으므로 인증 만료를 먼저 판정한다.
  if (auth.phase === 'expired') {
    return balanceReady ? '잔고 캐시 유지 · 인증 만료' : '인증 만료';
  }
  if (connection.status.phase === 'stale') return '오래됨';
  if (connection.status.phase === 'partial') return '일부 수신';
  if (connection.status.phase === 'loading' || auth.phase === 'loading') return '조회 중';
  if (
    connection.status.phase === 'error'
    || auth.phase === 'error'
    || connection.injection.phase === 'invalid'
  ) {
    return '오류';
  }
  if (balanceReady) return '연결됨';

  const neverQueried = connection.status.phase === 'disconnected'
    && auth.phase === 'unverified'
    && !connection.status.observedAt
    && !connection.checkedAt
    && !connection.failure;
  if (neverQueried) return '미조회';
  if (connection.status.phase === 'disconnected') return '미연결';
  return '미확인';
}

/** 차단·실패·위험·긴급정지 계열 이벤트 여부를 판별한다. */
function isRiskOrFailureEvent(event: WorkspaceEvent): boolean {
  return event.level === 'error'
    || event.level === 'warning'
    || event.target === 'risk'
    || /차단|실패|오류|위험|긴급정지|불명|중단/.test(`${event.title} ${event.detail}`);
}

/** CSV 셀 수식 인젝션 방어(선행 탭/CR/LF 및 ASCII 제어문자·공백 뒤 =,+,-,@ 앞 ' 접두) 및 RFC 4180 따옴표 이스케이프. */
function escapeAlertsCsvCell(raw: string): string {
  const guarded = CSV_DANGEROUS_PATTERN.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

/** 브라우저 내부에서만 로컬 백업 파일을 생성해 다운로드한다(서버 POST 호출 0건). */
function downloadAlertsFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 반복 안내 묶어보기용 그룹화 키를 생성한다(error/warning/requestId는 묶지 않는다). */
function groupableInfoKey(event: WorkspaceEvent): string | null {
  if (event.level !== 'info' || event.requestId) return null;
  return `${event.title}\u0000${event.environment ?? 'unknown'}\u0000${event.target ?? ''}\u0000${event.read ? '1' : '0'}`;
}

/** 현재 페이지 이벤트(최대 25건) 안에서 인접한 동일 패턴 안내(info, 무요청 ID) 2건 이상을 묶는다. */
function buildDisplayItems(events: WorkspaceEvent[], groupInfo: boolean): DisplayEventItem[] {
  if (!groupInfo) {
    return events.map(event => ({ kind: 'single', key: event.id, event }));
  }
  const runs: { groupKey: string | null; items: WorkspaceEvent[] }[] = [];
  for (const event of events) {
    const key = groupableInfoKey(event);
    const previous = runs[runs.length - 1];
    if (key !== null && previous && previous.groupKey === key) {
      previous.items.push(event);
    } else {
      runs.push({ groupKey: key, items: [event] });
    }
  }
  return runs.map((run, index) => {
    if (run.groupKey !== null && run.items.length >= 2) {
      return {
        kind: 'group',
        key: `group:${run.items[0].id}:${run.items.length}:${index}`,
        items: run.items,
      };
    }
    return {
      kind: 'single',
      key: run.items[0].id,
      event: run.items[0],
    };
  });
}

/**
 * `/alerts` 알림·이벤트 관제 화면.
 * 4탭 WAI-ARIA 도움말, 상단 4카드 운영 경보 HUD, 다차원 트리아지/반복 안내 묶어보기/페이지네이션,
 * 개별·일괄 읽음 확인 및 동일 요청 ID 정확 일치 추적, 하단 3카드 진단·감사·로컬 백업 허브를 제공한다.
 */
export function Alerts() {
  const { state, act, status, server, serverNow, realtime, connection, paperRisk, available, busy } = useWorkbench();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const helpPanelId = useId();

  const [helpOpen, setHelpOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [copyFeedback, setCopyFeedback] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [exportFeedback, setExportFeedback] = useState('');
  const [privateState, setPrivateState] = useState<AlertsPrivateState>(() => readAlertsPrivateState(location.state));
  const {
    alertsSearch: query,
    trackedRequestId,
    alertsUrgentOnly: urgentOnly,
    alertsRiskFailureOnly: riskFailureOnly,
    alertsRequestIdOnly: requestIdOnly,
  } = privateState;
  const privateStateRef = useRef<AlertsPrivateState>(privateState);
  privateStateRef.current = privateState;

  const [periodFilter, setPeriodFilter] = useState<AlertPeriodFilter>('all');
  const [sortBy, setSortBy] = useState<AlertSortKey>('newest');
  const [groupInfo, setGroupInfo] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [page, setPage] = useState(1);

  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const realtimeDetails = useRef<HTMLDetailsElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  // 뒤로·앞으로 가기, URL 파라미터 교체, instanceId 리마운트 시 window.history.state 최신값 최우선 복원
  useLayoutEffect(() => {
    const restored = readAlertsPrivateState(location.state);
    privateStateRef.current = restored;
    setPrivateState(restored);
    const hasAnyNonDefault = Boolean(
      restored.alertsSearch
      || restored.trackedRequestId
      || restored.alertsUrgentOnly
      || restored.alertsRiskFailureOnly
      || restored.alertsRequestIdOnly,
    );
    const histObj = typeof history !== 'undefined' && history.state && typeof history.state === 'object'
      ? (history.state as Record<string, unknown>)
      : null;
    const usrObj = histObj && hasOwnKey(histObj, 'usr') && histObj.usr && typeof histObj.usr === 'object'
      ? (histObj.usr as Record<string, unknown>)
      : null;
    const hasExplicitUsrState = Boolean(
      usrObj && (
        hasOwnKey(usrObj, 'alertsSearch')
        || hasOwnKey(usrObj, 'trackedRequestId')
        || hasOwnKey(usrObj, 'alertsUrgentOnly')
        || hasOwnKey(usrObj, 'alertsRiskFailureOnly')
        || hasOwnKey(usrObj, 'alertsRequestIdOnly')
      ),
    );
    if (hasAnyNonDefault || hasExplicitUsrState) {
      persistAlertsPrivateHistory(restored);
    }
  }, [location.key, location.state]);

  useEffect(() => () => {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
  }, []);

  const selection = alertFilters.map(group => group.options.find(([id]) => id === params.get(group.key))?.[0] ?? 'all');
  const [level, environment, read] = selection;
  const target: 'all' | AlertTargetKey = ALERT_TARGET_OPTIONS.find(([id]) => id === params.get('target'))?.[0] ?? 'all';

  const received = Boolean(server);
  const initialLoading = !received && status.phase === 'loading';
  const current = received && available && status.complete;
  const partial = received && (status.phase === 'partial' || (available && !status.complete));
  const events = received ? state.events : [];

  const validServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0 ? serverNow : null;
  const todayIdx = validServerNow !== null ? alertsKstDayIndex(validServerNow) : null;
  const periodPending = periodFilter !== 'all' && validServerNow === null;

  // RealtimeStatus.tsx:8-10과 동일한 시세 유효기간(quoteSeconds) 기반 실시간 주문 허용 판정 (서버 기준 시각 전용)
  const realtimeQuoteAge = realtime?.lastQuoteAt && validServerNow !== null
    ? validServerNow - Date.parse(realtime.lastQuoteAt)
    : Infinity;
  const realtimeFresh = Boolean(
    available
    && realtime?.fresh
    && realtimeQuoteAge >= 0
    && realtimeQuoteAge <= (realtime.quoteSeconds ?? 5) * 1000,
  );
  const realtimeOrdersAllowed = Boolean(realtimeFresh && realtime?.ordersAllowed);
  const realtimeOrderGateLabel = !received
    ? '연결 · 실시간 상태 미확인'
    : !realtime
      ? '허용 여부 미확인'
      : realtimeOrdersAllowed
        ? '실시간 주문 허용'
        : realtime.ordersAllowed && available && validServerNow !== null && !realtimeFresh
          ? '실시간 주문 차단 (시세 유효기간 만료)'
          : '실시간 주문 차단';
  const kisConnectionLabel = received ? formatKisConnectionLabel(connection, available, validServerNow) : '미확인';

  const realtimePhase = received && realtime ? REALTIME_PHASE_LABELS[realtime.phase] : '상태 미확인';
  const urgent = realtime?.phase === 'error' || realtime?.phase === 'disconnected' || realtime?.phase === 'reconciling'
    || Boolean(realtime?.required && !realtimeOrdersAllowed);

  useEffect(() => {
    if (received && urgent && realtimeDetails.current) realtimeDetails.current.open = true;
  }, [received, urgent]);

  // 다차원 필터 + 정렬
  const term = query.trim().toLowerCase();
  const hasActiveFilter = level !== 'all'
    || environment !== 'all'
    || read !== 'all'
    || target !== 'all'
    || periodFilter !== 'all'
    || Boolean(term)
    || trackedRequestId !== null
    || urgentOnly
    || riskFailureOnly
    || requestIdOnly;
  const hasAnyControlActive = hasActiveFilter || sortBy !== 'newest' || groupInfo;

  const filteredWithIndex = periodPending
    ? []
    : events
      .map((event, index) => ({
        event,
        index,
        timeMs: Date.parse(event.time),
      }))
      .filter(({ event, timeMs }) => {
        if (level !== 'all' && event.level !== level) return false;
        if (environment !== 'all' && (event.environment ?? 'unknown') !== environment) return false;
        if (read !== 'all' && event.read !== (read === 'read')) return false;
        if (target !== 'all' && (event.target ?? 'unassigned') !== target) return false;
        if (trackedRequestId !== null && event.requestId !== trackedRequestId) return false;
        if (urgentOnly && event.level !== 'error' && event.level !== 'warning') return false;
        if (riskFailureOnly && !isRiskOrFailureEvent(event)) return false;
        if (requestIdOnly && !event.requestId) return false;
        if (term) {
          const matched = [event.title, event.detail, event.requestId ?? ''].some(value => value.toLowerCase().includes(term));
          if (!matched) return false;
        }
        if (periodFilter !== 'all' && validServerNow !== null && todayIdx !== null) {
          if (Number.isNaN(timeMs)) return false;
          if (periodFilter === 'today') {
            if (alertsKstDayIndex(timeMs) !== todayIdx) return false;
          } else if (periodFilter === '24h') {
            const diffMs = validServerNow - timeMs;
            if (diffMs < 0 || diffMs > ALERTS_DAY_MS) return false;
          } else if (periodFilter === '7d') {
            const diffDays = todayIdx - alertsKstDayIndex(timeMs);
            if (diffDays < 0 || diffDays >= 7) return false;
          }
        }
        return true;
      });

  const sortedEvents = [...filteredWithIndex]
    .sort((a, b) => {
      const aTime = Number.isNaN(a.timeMs) ? 0 : a.timeMs;
      const bTime = Number.isNaN(b.timeMs) ? 0 : b.timeMs;
      if (sortBy === 'oldest') return aTime - bTime || b.index - a.index;
      if (sortBy === 'severity') {
        const diff = SEVERITY_RANK[b.event.level] - SEVERITY_RANK[a.event.level];
        if (diff !== 0) return diff;
        return bTime - aTime || a.index - b.index;
      }
      return bTime - aTime || a.index - b.index;
    })
    .map(item => item.event);

  const unreadIds = sortedEvents.filter(e => !e.read).map(e => e.id);

  // 이벤트 기준 25건 페이지 분할을 먼저 적용한 뒤 현재 페이지(최대 25건) 안에서만 반복 안내 묶어보기 적용
  const totalPages = Math.max(1, Math.ceil(sortedEvents.length / ALERTS_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageStart = (currentPage - 1) * ALERTS_PAGE_SIZE;
  const pageEvents = sortedEvents.slice(pageStart, pageStart + ALERTS_PAGE_SIZE);
  const visibleItems = buildDisplayItems(pageEvents, groupInfo);

  // 상단 4카드 HUD & 하단 3카드 진단 허브 집계 (useWorkbench 데이터만 사용, 추가 API 호출 0건)
  const unreadErrorCount = events.filter(e => !e.read && e.level === 'error').length;
  const unreadWarningCount = events.filter(e => !e.read && e.level === 'warning').length;
  const unreadUrgentCount = unreadErrorCount + unreadWarningCount;
  const totalUnreadCount = events.filter(e => !e.read).length;
  const slotPct = received ? formatAlertsSlotPct(events.length) : 0;
  const slotTone = !received
    ? 'neutral'
    : events.length >= ALERTS_MAX_EVENTS
      ? 'danger'
      : events.length >= 800
        ? 'warn'
        : 'safe';
  const slotStatusLabel = !received
    ? '미확인'
    : events.length >= ALERTS_MAX_EVENTS
      ? '상한 도달 · 오래된 항목부터 순환 밀림'
      : events.length >= 800
        ? '주의 (80% 이상)'
        : '여유';

  const paperAuditCount = events.filter(e => e.id.startsWith('paper:')).length;
  const workspaceEventCount = events.length - paperAuditCount;
  const paperAuditPct = events.length > 0 ? Math.floor((paperAuditCount / events.length) * 100) : 0;

  const levelCounts: Record<WorkspaceEvent['level'], number> = { error: 0, warning: 0, info: 0 };
  const envCounts: Record<'demo' | 'kis-paper' | 'shared' | 'unknown', number> = {
    demo: 0,
    'kis-paper': 0,
    shared: 0,
    unknown: 0,
  };
  const titleCounts = new Map<string, number>();
  const targetUnreadCounts = new Map<AlertTargetKey, number>();

  for (const event of events) {
    levelCounts[event.level] += 1;
    envCounts[event.environment ?? 'unknown'] += 1;
    titleCounts.set(event.title, (titleCounts.get(event.title) ?? 0) + 1);
    if (!event.read) {
      const targetKey: AlertTargetKey = event.target ?? 'unassigned';
      targetUnreadCounts.set(targetKey, (targetUnreadCounts.get(targetKey) ?? 0) + 1);
    }
  }

  const topTitles = [...titleCounts.entries()]
    .map(([title, count]) => ({ title, count }))
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, 'ko'))
    .slice(0, 5);
  const topTitleMax = topTitles[0]?.count ?? 1;

  const unreadByTarget = ALERT_TARGET_OPTIONS
    .map(([key, label]) => ({ key, label, count: targetUnreadCounts.get(key) ?? 0 }))
    .filter(item => item.count > 0);

  // 프라이빗 상태(검색어·추적 요청 ID·프리셋)를 React state + window.history.state(최상위 및 usr)에 원자적으로 반영
  function applyPrivateState(patch: Partial<AlertsPrivateState>): AlertsPrivateState {
    const next: AlertsPrivateState = { ...privateStateRef.current, ...patch };
    privateStateRef.current = next;
    setPrivateState(next);
    persistAlertsPrivateHistory(next);
    return next;
  }

  // URL 파라미터 갱신 시 최신 프라이빗 상태를 location.state와 window.history.state에 함께 동기화
  function commitParams(next: URLSearchParams, privatePatch?: Partial<AlertsPrivateState>) {
    const nextPrivate: AlertsPrivateState = privatePatch
      ? { ...privateStateRef.current, ...privatePatch }
      : privateStateRef.current;
    privateStateRef.current = nextPrivate;
    setPrivateState(nextPrivate);
    const existingState = location.state && typeof location.state === 'object'
      ? (location.state as Record<string, unknown>)
      : {};
    const nextUsrState = {
      ...existingState,
      alertsSearch: nextPrivate.alertsSearch,
      trackedRequestId: nextPrivate.trackedRequestId,
      alertsUrgentOnly: nextPrivate.alertsUrgentOnly,
      alertsRiskFailureOnly: nextPrivate.alertsRiskFailureOnly,
      alertsRequestIdOnly: nextPrivate.alertsRequestIdOnly,
    };
    setParams(next, { replace: true, state: nextUsrState });
    persistAlertsPrivateHistory(nextPrivate);
  }

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function writePrivateSearch(value: string) {
    setPage(1);
    applyPrivateState({ alertsSearch: value });
  }

  function clearTrackedRequestId() {
    setPage(1);
    applyPrivateState({ trackedRequestId: null });
  }

  function updateFilter(key?: string, value?: string, privatePatch?: Partial<AlertsPrivateState>) {
    const next = new URLSearchParams(params);
    if (!key) {
      alertFilters.forEach(group => next.delete(group.key));
      next.delete('target');
    } else if (value && value !== 'all') {
      next.set(key, value);
    } else {
      next.delete(key);
    }
    const mergedPatch: Partial<AlertsPrivateState> = {
      ...(key === 'level' ? { alertsUrgentOnly: false } : {}),
      ...privatePatch,
    };
    setFeedback('');
    setPage(1);
    commitParams(next, Object.keys(mergedPatch).length > 0 ? mergedPatch : undefined);
  }

  function resetAllControls() {
    const next = new URLSearchParams(params);
    alertFilters.forEach(group => next.delete(group.key));
    next.delete('target');
    setPeriodFilter('all');
    setSortBy('newest');
    setGroupInfo(false);
    setExpandedGroups({});
    setFeedback('');
    setPage(1);
    commitParams(next, DEFAULT_ALERTS_PRIVATE_STATE);
    persistAlertsPrivateHistory(DEFAULT_ALERTS_PRIVATE_STATE);
  }

  function applyPreset(preset: AlertPresetId) {
    const next = new URLSearchParams(params);
    alertFilters.forEach(group => next.delete(group.key));
    next.delete('target');
    setFeedback('');
    setPage(1);

    if (preset === 'all') {
      setPeriodFilter('all');
      commitParams(next, DEFAULT_ALERTS_PRIVATE_STATE);
      persistAlertsPrivateHistory(DEFAULT_ALERTS_PRIVATE_STATE);
      return;
    }
    if (preset === 'urgent-unread') {
      next.set('read', 'unread');
      setPeriodFilter('all');
      const nextPrivate: AlertsPrivateState = {
        ...DEFAULT_ALERTS_PRIVATE_STATE,
        alertsUrgentOnly: true,
      };
      commitParams(next, nextPrivate);
      persistAlertsPrivateHistory(nextPrivate);
      return;
    }
    if (preset === 'kis-paper') {
      next.set('env', 'kis-paper');
      const patch: Partial<AlertsPrivateState> = {
        alertsUrgentOnly: false,
        alertsRiskFailureOnly: false,
        alertsRequestIdOnly: false,
      };
      commitParams(next, patch);
      return;
    }
    if (preset === 'risk-failure') {
      const patch: Partial<AlertsPrivateState> = {
        alertsUrgentOnly: false,
        alertsRiskFailureOnly: true,
        alertsRequestIdOnly: false,
      };
      commitParams(next, patch);
      return;
    }
    if (preset === 'request-id') {
      const patch: Partial<AlertsPrivateState> = {
        alertsUrgentOnly: false,
        alertsRiskFailureOnly: false,
        alertsRequestIdOnly: true,
      };
      commitParams(next, patch);
    }
  }

  function traceRequestId(requestId: string) {
    const next = new URLSearchParams(params);
    alertFilters.forEach(group => next.delete(group.key));
    next.delete('target');
    setPeriodFilter('all');
    setGroupInfo(false);
    setExpandedGroups({});
    setFeedback('');
    setPage(1);
    const nextPrivate: AlertsPrivateState = {
      ...DEFAULT_ALERTS_PRIVATE_STATE,
      trackedRequestId: requestId,
    };
    commitParams(next, nextPrivate);
    persistAlertsPrivateHistory(nextPrivate);
  }

  function applyTargetUnreadFilter(targetKey: AlertTargetKey) {
    const next = new URLSearchParams(params);
    next.delete('level');
    next.delete('env');
    next.set('read', 'unread');
    next.set('target', targetKey);
    setPage(1);
    commitParams(next, {
      alertsUrgentOnly: false,
      alertsRiskFailureOnly: false,
      alertsRequestIdOnly: false,
    });
  }

  function toggleGroupExpand(groupKey: string) {
    setExpandedGroups(prev => ({ ...prev, [groupKey]: !prev[groupKey] }));
  }

  async function markVisibleRead() {
    setFeedback('');
    try {
      await act('events/read', { ids: unreadIds });
      setFeedback(`선택 당시 미읽음 ${unreadIds.length}건의 저장 요청을 처리했습니다.`);
    } catch {
      setFeedback('읽음 저장 결과를 확인하지 못했습니다. 목록의 읽음 상태를 확인한 뒤 다시 시도하세요.');
    }
  }

  async function markSingleRead(eventId: string) {
    setFeedback('');
    try {
      await act('events/read', { ids: [eventId] });
      setFeedback('선택한 이벤트 1건의 읽음 저장 요청을 처리했습니다.');
    } catch {
      setFeedback('읽음 저장 결과를 확인하지 못했습니다. 목록의 읽음 상태를 확인한 뒤 다시 시도하세요.');
    }
  }

  async function copyToClipboard(key: string, text: string, successMessage: string) {
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    try {
      if (!navigator.clipboard?.writeText) {
        setCopiedKey(null);
        setCopyFeedback('클립보드 접근이 제한된 환경입니다. 내용을 직접 선택해 복사하세요.');
      } else {
        await navigator.clipboard.writeText(text);
        setCopiedKey(key);
        setCopyFeedback(successMessage);
      }
    } catch {
      setCopiedKey(null);
      setCopyFeedback('클립보드 복사를 완료하지 못했습니다. 내용을 직접 선택해 복사하세요.');
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey(null);
      setCopyFeedback('');
    }, 3000);
  }

  function copyEventSummary(event: WorkspaceEvent) {
    const envLabel = ENV_LABELS[event.environment ?? 'unknown'];
    const lines = [
      `[${LEVEL_LABELS[event.level]}][${envLabel}] ${event.title}`,
      `시각: ${formatAlertsKstTime(event.time)}`,
      `상세: ${event.detail}`,
    ];
    if (event.requestId) lines.push(`요청 식별자: ${event.requestId}`);
    void copyToClipboard(`event:${event.id}`, lines.join('\n'), `'${event.title}' 이벤트 요약을 복사했습니다.`);
  }

  function exportJson() {
    if (!received || sortedEvents.length === 0 || periodPending) return;
    const dateStamp = validServerNow !== null
      ? new Date(validServerNow + ALERTS_KST_OFFSET_MS).toISOString().slice(0, 10)
      : null;
    const filename = dateStamp ? `gon-stock-alerts-${dateStamp}.json` : 'alerts-undated.json';
    const payload = {
      exportedAt: validServerNow !== null ? formatAlertsKstTime(new Date(validServerNow).toISOString()) : '기준 시각 미확인',
      scope: hasActiveFilter ? 'filtered' : current ? 'all' : 'received',
      totalReceived: events.length,
      exportedCount: sortedEvents.length,
      safetyNotice: '읽음 처리는 긴급정지, 실시간 주문 차단, KIS 불명·전송중 주문을 해제하지 않습니다.',
      events: sortedEvents,
    };
    downloadAlertsFile(filename, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    setExportFeedback(`JSON 백업 파일(${sortedEvents.length}건)을 내려받았습니다.`);
  }

  function exportCsv() {
    if (!received || sortedEvents.length === 0 || periodPending) return;
    const dateStamp = validServerNow !== null
      ? new Date(validServerNow + ALERTS_KST_OFFSET_MS).toISOString().slice(0, 10)
      : null;
    const filename = dateStamp ? `gon-stock-alerts-${dateStamp}.csv` : 'alerts-undated.csv';
    const header = ['시각(KST)', '중요도', '환경', '출처', '읽음 상태', '원인 영역', '제목', '상세', '요청 식별자']
      .map(escapeAlertsCsvCell)
      .join(',');
    const rows = sortedEvents.map(event => [
      formatAlertsKstTime(event.time),
      LEVEL_LABELS[event.level],
      ENV_LABELS[event.environment ?? 'unknown'],
      event.id.startsWith('paper:') ? 'KIS 감사 투영' : '워크스페이스',
      event.read ? '읽음' : '미읽음',
      TARGET_LABELS[event.target ?? 'unassigned'],
      event.title,
      event.detail,
      event.requestId ?? '',
    ].map(escapeAlertsCsvCell).join(','));
    const csv = `\uFEFF${[header, ...rows].join('\r\n')}`;
    downloadAlertsFile(filename, csv, 'text/csv;charset=utf-8');
    setExportFeedback(`CSV 백업 파일(${sortedEvents.length}건)을 내려받았습니다.`);
  }

  function renderEventCard(e: WorkspaceEvent) {
    const cause = alertCause(e);
    const relativeTime = formatAlertsRelativeTime(e.time, validServerNow);
    const isPaperAudit = e.id.startsWith('paper:');

    return (
      <article className={`event event-${e.level} ${e.read ? 'read' : 'event-unread'}`} key={e.id}>
        <div>
          <div className="alerts-meta">
            <span className={`alert-level ${e.level}`}>{LEVEL_LABELS[e.level]}</span>
            <span>{ENV_LABELS[e.environment ?? 'unknown']}</span>
            {isPaperAudit && <span className="alerts-audit-badge">KIS 감사 투영</span>}
            <span>{e.read ? '읽음' : '미읽음'}</span>
            <time dateTime={e.time}>{new Date(e.time).toLocaleString('ko-KR')}</time>
            {relativeTime && <span className="alerts-relative-time">{relativeTime}</span>}
          </div>
          <h3>{!e.read && <span className="unread-dot" aria-hidden="true" />}{e.title}</h3>
          <p>{e.detail}</p>
          <div className="alerts-card-actions">
            {cause && <Link to={cause.to} className="text-link alerts-cause">{cause.label} 원인 화면</Link>}
            {!e.read && (
              <button
                type="button"
                className="alerts-action-btn"
                disabled={!current || busy}
                onClick={() => void markSingleRead(e.id)}
              >
                <Check size={13} aria-hidden="true" />
                읽음 확인
              </button>
            )}
            <button
              type="button"
              className="alerts-action-btn"
              onClick={() => copyEventSummary(e)}
            >
              <Copy size={13} aria-hidden="true" />
              {copiedKey === `event:${e.id}` ? '복사됨' : '요약 복사'}
            </button>
          </div>
          {e.requestId && (
            <details className="alerts-request">
              <summary>요청 ID</summary>
              <div className="alerts-request-body">
                <code>{e.requestId}</code>
                <div className="alerts-request-actions">
                  <button
                    type="button"
                    className="alerts-action-btn"
                    onClick={() => void copyToClipboard(`req:${e.id}`, e.requestId!, '요청 식별자를 클립보드에 복사했습니다.')}
                  >
                    <Copy size={12} aria-hidden="true" />
                    {copiedKey === `req:${e.id}` ? '복사됨' : 'ID 복사'}
                  </button>
                  <button
                    type="button"
                    className="alerts-action-btn"
                    onClick={() => traceRequestId(e.requestId!)}
                  >
                    동일 요청 ID 추적
                  </button>
                </div>
              </div>
            </details>
          )}
        </div>
      </article>
    );
  }

  const presetAllActive = !hasActiveFilter;
  const presetUrgentActive = urgentOnly && read === 'unread' && level === 'all' && environment === 'all' && target === 'all' && trackedRequestId === null;
  const presetKisActive = environment === 'kis-paper' && level === 'all' && read === 'all' && target === 'all' && !urgentOnly && !riskFailureOnly && !requestIdOnly && trackedRequestId === null;
  const presetRiskActive = riskFailureOnly;
  const presetRequestActive = requestIdOnly;

  return (
    <div className="alerts-layout">
      <Panel
        className="alerts-page"
        title="워크스페이스 이벤트"
        action={(
          <div className="alerts-head-actions">
            <button
              type="button"
              className="button secondary"
              disabled={!current || busy || periodPending || !unreadIds.length}
              onClick={() => void markVisibleRead()}
            >
              <Check size={16} aria-hidden="true" />
              {current && !periodPending ? `이 목록 ${unreadIds.length}건 읽음 처리` : '이 목록 읽음 처리'}
            </button>
            <button
              ref={helpToggleRef}
              type="button"
              className={`button small-button ${helpOpen ? 'primary' : 'secondary'} alerts-help-toggle`}
              aria-expanded={helpOpen}
              aria-controls={helpOpen ? helpPanelId : undefined}
              onClick={() => setHelpOpen(open => !open)}
            >
              <BookOpen size={14} aria-hidden="true" />
              사용방법 도움말
            </button>
          </div>
        )}
      >
        {helpOpen && <AlertsHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

        <section className="alerts-hud" role="region" aria-label="운영 경보 관제 요약">
          <article className={`alerts-hud-card ${received && unreadUrgentCount > 0 ? 'tone-warn' : ''}`}>
            <div className="alerts-hud-label">즉시 확인 (오류 · 주의)</div>
            <strong className="alerts-hud-value">
              {!received ? '미확인' : `${unreadUrgentCount.toLocaleString('ko-KR')}건`}
            </strong>
            <p className="alerts-hud-sub">
              {!received
                ? '수신 전 상태 미확인'
                : `오류 ${unreadErrorCount.toLocaleString('ko-KR')} · 주의 ${unreadWarningCount.toLocaleString('ko-KR')}${!current ? ' · 수신 기준' : ''}`}
            </p>
            <div className="alerts-hud-foot">
              <button
                type="button"
                className="alerts-hud-btn"
                onClick={() => applyPreset('urgent-unread')}
              >
                미읽음 주의·오류 보기
              </button>
            </div>
          </article>

          <article className="alerts-hud-card">
            <div className="alerts-hud-label">보관 슬롯 · 미읽음</div>
            <strong className="alerts-hud-value">
              {!received ? '미확인' : `수신 ${events.length.toLocaleString('ko-KR')} / 1,000건 (${slotPct}%)`}
            </strong>
            <div className="alerts-meter-track" aria-hidden="true">
              <div className={`alerts-meter-fill ${slotTone}`} style={{ width: `${slotPct}%` }} />
            </div>
            <p className="alerts-hud-sub">
              {!received
                ? '수신 전 보관량 · 미읽음 미확인'
                : `전체 미읽음 ${totalUnreadCount.toLocaleString('ko-KR')}건${!current ? ' · 마지막 수신 기준' : ''}`}
            </p>
            {received && events.length >= 800 && (
              <p className={`alerts-hud-note ${slotTone}`}>{slotStatusLabel}</p>
            )}
          </article>

          <article className={`alerts-hud-card ${received && available && state.risk.halted ? 'tone-danger' : ''}`}>
            <div className="alerts-hud-label">긴급정지 · KIS 미해소</div>
            <strong className="alerts-hud-value">
              {!received
                ? '미확인'
                : !available
                  ? '긴급정지 미확인'
                  : state.risk.halted
                    ? '긴급정지 켜짐 (신규 주문 차단)'
                    : '긴급정지 꺼짐 (정상)'}
            </strong>
            <p className="alerts-hud-sub">
              {!received
                ? '긴급정지 · 불명·전송중 미확인'
                : !available
                  ? '불명·전송중 미확인 · 마지막 수신 기준'
                  : `${paperRisk ? `불명·전송중 ${paperRisk.unresolvedCount.toLocaleString('ko-KR')}건` : '불명·전송중 미확인'}${!current ? ' · 마지막 수신 기준' : ''}`}
            </p>
            <div className="alerts-hud-links">
              <Link className="text-link" to="/risk">위험관리 이동</Link>
              <Link className="text-link" to="/paper">KIS 모의 매매</Link>
            </div>
          </article>

          <article className={`alerts-hud-card ${received && urgent ? 'tone-warn' : ''}`}>
            <div className="alerts-hud-label">KIS 연결 · 실시간 게이트</div>
            <strong className="alerts-hud-value">
              {!received
                ? '미확인'
                : `${kisConnectionLabel} · ${realtime ? REALTIME_PHASE_LABELS[realtime.phase] : '실시간 상태 미확인'}`}
            </strong>
            <p className="alerts-hud-sub">
              {!received
                ? '연결 · 실시간 상태 미확인'
                : `${realtimeOrderGateLabel}${!current ? ' · 마지막 수신 기준' : ''}`}
            </p>
            <div className="alerts-hud-links">
              <Link className="text-link" to="/settings">연결·설정</Link>
              <Link className="text-link" to="/paper">실시간 대조</Link>
            </div>
          </article>
        </section>

        <div className="alerts-toolbar">
          <div className="alerts-filters">
            {alertFilters.map((group, index) => (
              <div key={group.key}>
                <label htmlFor={`alerts-${group.key}`}>{group.label}</label>
                <select
                  id={`alerts-${group.key}`}
                  value={selection[index]}
                  onChange={e => updateFilter(group.key, e.target.value)}
                >
                  <option value="all">전체</option>
                  {group.options.map(([id, label]) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </select>
              </div>
            ))}
            <div>
              <label htmlFor="alerts-target">원인 영역</label>
              <select
                id="alerts-target"
                aria-label="원인 영역"
                value={target}
                onChange={e => updateFilter('target', e.target.value)}
              >
                <option value="all">전체 영역</option>
                {ALERT_TARGET_OPTIONS.map(([id, label]) => (
                  <option key={id} value={id}>{label}</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="alerts-period">기간 필터</label>
              <select
                id="alerts-period"
                aria-label="기간 필터"
                value={periodFilter}
                onChange={e => {
                  setPeriodFilter(e.target.value as AlertPeriodFilter);
                  setPage(1);
                }}
              >
                {ALERT_PERIOD_OPTIONS.map(option => {
                  const needsClock = option.id !== 'all' && validServerNow === null;
                  return (
                    <option key={option.id} value={option.id} disabled={needsClock}>
                      {needsClock ? `${option.label} (기준 시각 미확인)` : option.label}
                    </option>
                  );
                })}
              </select>
            </div>
            <div>
              <label htmlFor="alerts-sort">정렬 기준</label>
              <select
                id="alerts-sort"
                aria-label="정렬 기준"
                value={sortBy}
                onChange={e => {
                  setSortBy(e.target.value as AlertSortKey);
                  setPage(1);
                }}
              >
                {ALERT_SORT_OPTIONS.map(option => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="alerts-search-row">
            <div className="alerts-search-box">
              <Search size={14} className="alerts-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="search"
                aria-label="이벤트 검색"
                placeholder="제목·상세·요청 ID 검색"
                value={query}
                onChange={e => writePrivateSearch(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="alerts-search-clear"
                  onClick={() => {
                    writePrivateSearch('');
                    searchInputRef.current?.focus();
                  }}
                >
                  검색 지우기
                </button>
              )}
            </div>
            <div className="alerts-toolbar-utils">
              <button
                type="button"
                className={`alerts-toggle-btn ${groupInfo ? 'active' : ''}`}
                aria-pressed={groupInfo}
                onClick={() => {
                  setGroupInfo(prev => !prev);
                  setPage(1);
                }}
              >
                <Layers size={13} aria-hidden="true" />
                반복 안내 묶어보기
              </button>
              {hasAnyControlActive && (
                <button
                  type="button"
                  className="text-link alerts-reset-btn"
                  onClick={resetAllControls}
                >
                  조건 지우기
                </button>
              )}
            </div>
          </div>

          {trackedRequestId !== null && (
            <div className="alerts-tracked-banner" role="status" aria-live="polite">
              <span className="alerts-tracked-label">
                추적 요청 ID: <code>{trackedRequestId}</code>
              </span>
              <button
                type="button"
                className="alerts-action-btn"
                onClick={clearTrackedRequestId}
              >
                추적 해제
              </button>
            </div>
          )}

          <div className="alerts-presets" role="group" aria-label="빠른 트리아지 프리셋">
            <button
              type="button"
              className={`alerts-chip ${presetAllActive ? 'active' : ''}`}
              aria-pressed={presetAllActive}
              onClick={() => applyPreset('all')}
            >
              전체
            </button>
            <button
              type="button"
              className={`alerts-chip ${presetUrgentActive ? 'active' : ''}`}
              aria-pressed={presetUrgentActive}
              onClick={() => applyPreset('urgent-unread')}
            >
              미읽음 주의·오류
            </button>
            <button
              type="button"
              className={`alerts-chip ${presetKisActive ? 'active' : ''}`}
              aria-pressed={presetKisActive}
              onClick={() => applyPreset('kis-paper')}
            >
              KIS 모의만
            </button>
            <button
              type="button"
              className={`alerts-chip ${presetRiskActive ? 'active' : ''}`}
              aria-pressed={presetRiskActive}
              onClick={() => applyPreset('risk-failure')}
            >
              차단·실패·위험
            </button>
            <button
              type="button"
              className={`alerts-chip ${presetRequestActive ? 'active' : ''}`}
              aria-pressed={presetRequestActive}
              onClick={() => applyPreset('request-id')}
            >
              요청 ID 추적
            </button>
          </div>
        </div>

        <div className="alerts-scope">
          <span role="status">
            {received && (periodPending
              ? <>수신 {events.length}건 · 기준 시각 미확인으로 기간 필터 결과·미읽음 집계 보류</>
              : <>수신 {events.length}건 중 표시 {sortedEvents.length}건 · 이 목록 미읽음 {unreadIds.length}건</>)}
          </span>
          <small>최신 통합 최대 1,000건(감사 투영·일반 합산) · 읽음만 로컬에 저장 · 외부 발송 없음</small>
        </div>

        {feedback && <p className="alerts-feedback" role="status" aria-live="polite">{feedback}</p>}
        {copyFeedback && <p className="alerts-live-note" role="status" aria-live="polite">{copyFeedback}</p>}

        {!current && (
          <p className={initialLoading ? 'alerts-feedback' : 'alerts-warning'} role="status">
            {!received
              ? initialLoading ? '이벤트를 불러오는 중입니다.' : '이벤트 수신 여부 미확인 · 로컬 서버 연결을 다시 확인하세요.'
              : `${partial ? '이벤트 일부 수신' : '최신 이벤트 미확인'} · 받은 기록만 표시합니다. 추가 이벤트가 누락될 수 있어 읽음 저장을 중단합니다.`}
            {received && status.lastSuccessAt && (
              <> 마지막 전체 확인 <time dateTime={status.lastSuccessAt}>{new Date(status.lastSuccessAt).toLocaleString('ko-KR')}</time></>
            )}
          </p>
        )}

        {received && urgent && (
          <p className="alerts-warning" role="alert">
            {!current && '마지막 수신 기준 · '}KIS 실시간 {realtimePhase}
            {realtime?.required && !realtimeOrdersAllowed && ' · 실시간 기준 신규 주문 차단'} · <Link to="/paper">KIS 대조 화면</Link>
          </p>
        )}

        <details className="alerts-realtime" ref={realtimeDetails}>
          <summary>{received && realtime && !current && '마지막 수신 기준 · '}KIS 실시간 {realtimePhase} 상세</summary>
          <RealtimeStatus />
        </details>

        {periodPending && (
          <div className="alerts-period-hold" role="status">
            <p>
              서버 기준 시각을 확인하거나 &apos;전체 기간&apos;으로 전환하세요. 기준 시각이 확인되기 전에는 기간 밖
              이벤트가 섞이지 않도록 목록·일괄 읽음·백업을 보류합니다.
            </p>
            <button
              type="button"
              className="button secondary small-button"
              onClick={() => {
                setPeriodFilter('all');
                setPage(1);
              }}
            >
              전체 기간으로 전환
            </button>
          </div>
        )}

        {visibleItems.map(item => {
          if (item.kind === 'single') {
            return renderEventCard(item.event);
          }
          const first = item.items[0];
          const last = item.items[item.items.length - 1];
          const isExpanded = Boolean(expandedGroups[item.key]);
          const hasDifferentDetails = item.items.some(ev => ev.detail !== first.detail);

          return (
            <article className={`event-group ${first.read ? 'read' : 'event-group-unread'}`} key={item.key}>
              <div className="alerts-meta">
                <span className="alert-level info">안내</span>
                <span className="alerts-group-badge">반복 안내 {item.items.length}건 묶음</span>
                <span>{ENV_LABELS[first.environment ?? 'unknown']}</span>
                <span>{first.read ? '읽음' : '미읽음'}</span>
                <time dateTime={first.time}>
                  {new Date(last.time).toLocaleString('ko-KR')} ~ {new Date(first.time).toLocaleString('ko-KR')}
                </time>
              </div>
              <h3>{first.title}</h3>
              <p>
                {first.detail}
                {hasDifferentDetails && ' 외 유사 반복 안내 포함'}
              </p>
              <div className="alerts-card-actions">
                <button
                  type="button"
                  className="alerts-action-btn"
                  aria-expanded={isExpanded}
                  onClick={() => toggleGroupExpand(item.key)}
                >
                  {isExpanded ? '묶음 접기' : `${item.items.length}건 펼치기`}
                </button>
              </div>
              {isExpanded && (
                <div className="event-group-children">
                  {item.items.map(child => renderEventCard(child))}
                </div>
              )}
            </article>
          );
        })}

        {!periodPending && !sortedEvents.length && (current || events.length > 0) && (
          <Empty title={events.length ? '조건에 맞는 이벤트가 없습니다' : '아직 이벤트가 없습니다'}>
            {events.length && hasActiveFilter
              ? <button type="button" className="text-link" onClick={resetAllControls}>필터 초기화</button>
              : '주문·전략·위험관리 동작이 이곳에 기록됩니다.'}
          </Empty>
        )}

        {sortedEvents.length > ALERTS_PAGE_SIZE && (
          <nav className="alerts-pagination" aria-label="이벤트 페이지 이동">
            <span>
              {pageStart + 1}–{Math.min(pageStart + ALERTS_PAGE_SIZE, sortedEvents.length)} / 총 {sortedEvents.length.toLocaleString('ko-KR')}건
            </span>
            <div className="alerts-page-buttons">
              <button
                type="button"
                className="button secondary small-button"
                disabled={currentPage <= 1}
                onClick={() => setPage(Math.max(1, currentPage - 1))}
              >
                이전 페이지
              </button>
              <span className="alerts-page-indicator">{currentPage} / {totalPages}</span>
              <button
                type="button"
                className="button secondary small-button"
                disabled={currentPage >= totalPages}
                onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
              >
                다음 페이지
              </button>
            </div>
          </nav>
        )}
      </Panel>

      <section className="alerts-hub" role="region" aria-label="알림·이벤트 진단 및 감사 허브">
        <div className="alerts-hub-grid">
          <article className="alerts-hub-card">
            <h3>보관 한도 및 심각도·환경 분포</h3>
            <div className="alerts-capacity-gauge">
              <div className="alerts-gauge-head">
                <span>
                  {!received
                    ? '보관 슬롯 미확인'
                    : `${events.length.toLocaleString('ko-KR')} / 1,000건 (${slotPct}%)`}
                </span>
                <span className={`alerts-gauge-badge ${slotTone}`}>
                  {!received ? '미확인' : `${slotStatusLabel}${!current ? ' · 수신 기준' : ''}`}
                </span>
              </div>
              <div className="alerts-meter-track" aria-hidden="true">
                <div className={`alerts-meter-fill ${slotTone}`} style={{ width: `${slotPct}%` }} />
              </div>
            </div>

            <dl className="alerts-hub-list">
              <div>
                <dt>출처 구성 (KIS 감사 투영 vs 일반 워크스페이스)</dt>
                <dd>
                  {!received
                    ? '미확인'
                    : `KIS 감사 투영 ${paperAuditCount.toLocaleString('ko-KR')}건 (${paperAuditPct}%) · 일반 ${workspaceEventCount.toLocaleString('ko-KR')}건`}
                </dd>
              </div>
            </dl>

            <div className="alerts-hub-block">
              <span className="alerts-hub-label">심각도 분포 (클릭하여 필터)</span>
              {!received ? (
                <p className="alerts-hub-muted">미확인</p>
              ) : (
                <ul className="alerts-dist-list">
                  {(['error', 'warning', 'info'] as const).map(lvl => {
                    const count = levelCounts[lvl];
                    const widthPct = events.length > 0 ? Math.round((count / events.length) * 100) : 0;
                    return (
                      <li key={lvl}>
                        <button
                          type="button"
                          className={`alerts-dist-btn ${level === lvl ? 'active' : ''}`}
                          onClick={() => updateFilter('level', lvl, {
                            alertsUrgentOnly: false,
                            alertsRiskFailureOnly: false,
                            alertsRequestIdOnly: false,
                          })}
                        >
                          <span>{LEVEL_LABELS[lvl]}</span>
                          <span className="alerts-dist-count">{count.toLocaleString('ko-KR')}건</span>
                          <span className="alerts-dist-bar" aria-hidden="true">
                            <span className={`bar-${lvl}`} style={{ width: `${widthPct}%` }} />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="alerts-hub-block">
              <span className="alerts-hub-label">환경 분포 (클릭하여 필터)</span>
              {!received ? (
                <p className="alerts-hub-muted">미확인</p>
              ) : (
                <ul className="alerts-dist-list">
                  {(['demo', 'kis-paper', 'shared', 'unknown'] as const).map(envKey => {
                    const count = envCounts[envKey];
                    const widthPct = events.length > 0 ? Math.round((count / events.length) * 100) : 0;
                    return (
                      <li key={envKey}>
                        <button
                          type="button"
                          className={`alerts-dist-btn ${environment === envKey ? 'active' : ''}`}
                          onClick={() => updateFilter('env', envKey, {
                            alertsUrgentOnly: false,
                            alertsRiskFailureOnly: false,
                            alertsRequestIdOnly: false,
                          })}
                        >
                          <span>{ENV_LABELS[envKey]}</span>
                          <span className="alerts-dist-count">{count.toLocaleString('ko-KR')}건</span>
                          <span className="alerts-dist-bar" aria-hidden="true">
                            <span className="bar-env" style={{ width: `${widthPct}%` }} />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </article>

          <article className="alerts-hub-card">
            <h3>반복 이벤트 TOP 5 및 영역별 미읽음</h3>
            <div className="alerts-hub-block">
              <span className="alerts-hub-label">반복 발생 제목 TOP 5 (클릭하여 검색)</span>
              {!received ? (
                <p className="alerts-hub-muted">미확인</p>
              ) : topTitles.length === 0 ? (
                <p className="alerts-hub-muted">기록된 이벤트가 없습니다.</p>
              ) : (
                <ul className="alerts-top-list">
                  {topTitles.map(item => (
                    <li key={item.title}>
                      <button
                        type="button"
                        className={`alerts-top-item ${query === item.title ? 'active' : ''}`}
                        onClick={() => {
                          writePrivateSearch(item.title);
                          searchInputRef.current?.focus();
                        }}
                      >
                        <span className="alerts-top-label">{item.title}</span>
                        <span className="alerts-top-count">{item.count.toLocaleString('ko-KR')}건</span>
                        <span className="alerts-top-bar" aria-hidden="true">
                          <span style={{ width: `${Math.max(8, Math.round((item.count / topTitleMax) * 100))}%` }} />
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="alerts-hub-block">
              <span className="alerts-hub-label">영역별 미읽음 (클릭하여 미읽음 필터)</span>
              {!received ? (
                <p className="alerts-hub-muted">미확인</p>
              ) : unreadByTarget.length === 0 ? (
                <p className="alerts-hub-muted">{current ? '미읽음 이벤트가 없습니다.' : '수신 기준 미읽음 이벤트 없음'}</p>
              ) : (
                <div className="alerts-unread-chips">
                  {unreadByTarget.map(item => (
                    <button
                      key={item.key}
                      type="button"
                      className={`alerts-unread-chip ${target === item.key && read === 'unread' ? 'active' : ''}`}
                      onClick={() => applyTargetUnreadFilter(item.key)}
                    >
                      <span>{item.label}</span>
                      <strong>{item.count.toLocaleString('ko-KR')}건</strong>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </article>

          <article className="alerts-hub-card">
            <h3>운영 경계 · 로컬 백업 및 연계 관제</h3>
            <dl className="alerts-hub-list">
              <div>
                <dt>보관 · 조회 상한 및 발송 범위</dt>
                <dd>
                  로컬 SQLite 영속 보관(<code>paper_audit</code> 투영과 일반 워크스페이스 이벤트를 합쳐 최신순 상위
                  1,000건 통합 조회 · 읽음 상태만 저장 · SMS/이메일/슬랙 외부 발송 없음)
                </dd>
              </div>
              <div>
                <dt>안전 경계 원칙</dt>
                <dd>읽음 처리는 긴급정지, 실시간 신규 주문 차단, KIS 불명·전송중 주문을 해제하지 않습니다.</dd>
              </div>
              <div>
                <dt>백업 내보내기 대상</dt>
                <dd>
                  {!received
                    ? '미확인'
                    : periodPending
                      ? '기간 필터 적용 중 기준 시각 미확인 — 전체 기간 전환 후 백업 가능'
                      : `${sortedEvents.length.toLocaleString('ko-KR')}건 (${hasActiveFilter ? '현재 필터 결과' : `${current ? '전체' : '수신'} 이벤트`}) · 서버 POST 0건`}
                </dd>
              </div>
            </dl>
            <div className="alerts-export-actions">
              <button
                type="button"
                className="button secondary small-button"
                disabled={!received || sortedEvents.length === 0 || periodPending}
                onClick={exportJson}
              >
                <Download size={13} aria-hidden="true" />
                JSON 내보내기
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!received || sortedEvents.length === 0 || periodPending}
                onClick={exportCsv}
              >
                <Download size={13} aria-hidden="true" />
                CSV 내보내기
              </button>
            </div>
            {exportFeedback && (
              <p className="alerts-live-note" role="status" aria-live="polite">{exportFeedback}</p>
            )}
            <div className="alerts-hub-links">
              <Link className="text-link" to="/paper">KIS 모의 매매</Link>
              <Link className="text-link" to="/settings">연결·설정</Link>
              <Link className="text-link" to="/risk">위험관리</Link>
              <Link className="text-link" to="/orders">주문·체결</Link>
              <Link className="text-link" to="/strategies">전략 스튜디오</Link>
              <Link className="text-link" to="/journal">매매일지</Link>
            </div>
          </article>
        </div>
      </section>
    </div>
  );
}
