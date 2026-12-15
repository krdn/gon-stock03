import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import {
  BookOpen,
  Check,
  ChevronDown,
  Copy,
  Download,
  Landmark,
  RefreshCw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Wallet,
} from 'lucide-react';
import './Settings.css';
import { SettingsHelpPanel } from '../components/SettingsHelpPanel';
import { Badge, Panel } from '../components/ui';
import { useServerNow, useWorkbench } from '../context';
import { DEFAULT_PAPER_MAX_QTY } from '../../shared/contracts';
import { won, type ConnectionFailure, type ConnectionState, type Event as WorkspaceEvent } from '../../shared/model';
import { portfolioValue, resolveKisCashBreakdown } from '../../shared/portfolio';
import { authenticationStatus, BALANCE_STALE_MS } from '../../shared/status';

type HoldingFilter = 'all' | 'gain' | 'loss' | 'restricted';
type HoldingSort = 'default' | 'value-desc' | 'profit-desc' | 'return-desc' | 'weight-desc';
type SettingsEventFilter = 'all' | 'settings' | 'alert';

interface SettingsPrivateState {
  holdingSearch: string;
  holdingFilter: HoldingFilter;
  holdingSort: HoldingSort;
  eventFilter: SettingsEventFilter;
}

const DEFAULT_SETTINGS_PRIVATE_STATE: SettingsPrivateState = {
  holdingSearch: '',
  holdingFilter: 'all',
  holdingSort: 'default',
  eventFilter: 'all',
};

const HOLDING_FILTER_VALUES: readonly HoldingFilter[] = ['all', 'gain', 'loss', 'restricted'];
const HOLDING_SORT_VALUES: readonly HoldingSort[] = ['default', 'value-desc', 'profit-desc', 'return-desc', 'weight-desc'];
const EVENT_FILTER_VALUES: readonly SettingsEventFilter[] = ['all', 'settings', 'alert'];

const HOLDING_FILTER_OPTIONS: { id: HoldingFilter; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'gain', label: '수익' },
  { id: 'loss', label: '손실' },
  { id: 'restricted', label: '주문제한·평가불가' },
];

const HOLDING_SORT_OPTIONS: { id: HoldingSort; label: string }[] = [
  { id: 'default', label: '기본 순서' },
  { id: 'value-desc', label: '평가액 높은순' },
  { id: 'profit-desc', label: '평가손익 높은순' },
  { id: 'return-desc', label: '수익률 높은순' },
  { id: 'weight-desc', label: '비중 높은순' },
];

const EVENT_FILTER_OPTIONS: { id: SettingsEventFilter; label: string }[] = [
  { id: 'all', label: '전체(KIS·연결)' },
  { id: 'settings', label: '연결·설정만' },
  { id: 'alert', label: '주의·오류만' },
];

const EVENT_LEVEL_LABELS: Record<WorkspaceEvent['level'], string> = {
  info: '안내',
  warning: '주의',
  error: '오류',
};

const EVENT_ENV_LABELS: Record<'demo' | 'kis-paper' | 'shared' | 'unknown', string> = {
  demo: 'DEMO',
  'kis-paper': 'KIS 모의',
  shared: '공통 위험',
  unknown: '환경 미확인',
};

const REALTIME_PHASE_LABELS = {
  stopped: '미연결',
  connecting: '연결 중',
  reconciling: 'REST 대조 필요',
  ready: 'REST 대조 완료',
  disconnected: '수신 중단',
  error: '오류',
} as const;

const QUICK_NAV_LINKS = [
  ['#settings-hud', '건전성'],
  ['#settings-balance', '계좌 잔고'],
  ['#settings-events', '연결 이력'],
  ['#settings-hub', '운영 현황'],
  ['#settings-technical', '서버 상세'],
] as const;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const SETTINGS_EVENTS_LIMIT = 20;
const CSV_DANGEROUS_PATTERN = /^(?:[\t\r\n]|[\s\u0000-\u0020\u007F]*[=+\-@])/;

const connectionRecovery: Record<ConnectionFailure['kind'], { label: string; action: string }> = {
  missing: { label: '필수 설정 미주입', action: '연결 설정 방법을 열어 Infisical에 모의 계좌 정보를 등록한 뒤 서버를 다시 실행하세요.' },
  invalid: { label: '설정 형식 오류', action: 'Infisical에서 키 앞뒤 공백·개행 여부와 계좌번호 앞 8자리, 상품코드 2자리를 확인하고 서버를 다시 실행하세요.' },
  expired: { label: '만료·갱신 필요', action: '인증 갱신 대기 시각 이후 다시 조회하세요. 토큰은 서버에서 갱신하며 잔고 응답까지 확인합니다.' },
  permission: { label: '인증·권한 거부', action: '모의투자 API 서비스 신청, 모의 전용 키와 계좌 권한을 확인하세요. 키를 바꿨다면 서버를 다시 실행하세요.' },
  'rate-limit': { label: '호출 제한', action: '연속 클릭을 멈추고 잠시 기다린 뒤 다시 조회하세요. 인증 발급은 1분 간격으로 제한합니다.' },
  network: { label: '네트워크 오류', action: '네트워크와 KIS 모의 서버 연결을 확인한 뒤 다시 조회하세요. 실전 서버로 전환하지 않습니다.' },
  upstream: { label: 'KIS 서비스 오류', action: 'KIS 서비스 상태와 점검 공지를 확인하고 잠시 후 다시 조회하세요.' },
  contract: { label: '응답 확인 불가', action: '전체 잔고를 확정하지 못했습니다. 다시 조회해도 반복되면 응답 계약을 점검하세요.' },
  rejected: { label: '요청 거부', action: '모의 계좌·키·서비스 이용 가능 시간을 확인한 뒤 다시 조회하세요.' },
};

function hasOwnKey(obj: unknown, key: string): obj is Record<string, unknown> {
  return Boolean(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key));
}

function readOwnPrivateObject(sources: readonly unknown[], key: string): Record<string, unknown> | null {
  for (const source of sources) {
    if (hasOwnKey(source, key)) {
      const value = source[key];
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    }
  }
  return null;
}

/**
 * window.history.state(최상위 -> usr) 최신값을 최우선으로 읽고 location.state는 최후 폴백으로만 사용한다.
 * 명시적으로 기록된 빈 문자열("")이나 "all"·"default"는 hasOwnProperty로 판정해 이전 값으로 되살아나지 않게 한다.
 */
function readSettingsPrivateState(locationState: unknown): SettingsPrivateState {
  const histObj = typeof history !== 'undefined' && history.state && typeof history.state === 'object'
    ? (history.state as Record<string, unknown>)
    : null;
  const usrObj = histObj && hasOwnKey(histObj, 'usr') && histObj.usr && typeof histObj.usr === 'object'
    ? (histObj.usr as Record<string, unknown>)
    : null;
  const view = readOwnPrivateObject([histObj, usrObj, locationState], 'settingsView');
  if (!view) return { ...DEFAULT_SETTINGS_PRIVATE_STATE };

  const holdingSearch = hasOwnKey(view, 'holdingSearch') && typeof view.holdingSearch === 'string'
    ? view.holdingSearch
    : '';
  const holdingFilter = hasOwnKey(view, 'holdingFilter') && typeof view.holdingFilter === 'string'
    && (HOLDING_FILTER_VALUES as readonly string[]).includes(view.holdingFilter)
    ? (view.holdingFilter as HoldingFilter)
    : 'all';
  const holdingSort = hasOwnKey(view, 'holdingSort') && typeof view.holdingSort === 'string'
    && (HOLDING_SORT_VALUES as readonly string[]).includes(view.holdingSort)
    ? (view.holdingSort as HoldingSort)
    : 'default';
  const eventFilter = hasOwnKey(view, 'eventFilter') && typeof view.eventFilter === 'string'
    && (EVENT_FILTER_VALUES as readonly string[]).includes(view.eventFilter)
    ? (view.eventFilter as SettingsEventFilter)
    : 'all';

  return { holdingSearch, holdingFilter, holdingSort, eventFilter };
}

/** 기존 window.history.state.usr을 보존하면서 최신 settingsView를 합친 링크·라우터용 state 객체를 만든다. */
function buildSettingsRouterState(next: SettingsPrivateState, fallbackLocationState: unknown): Record<string, unknown> {
  const histObj = typeof history !== 'undefined' && history.state && typeof history.state === 'object'
    ? (history.state as Record<string, unknown>)
    : null;
  const existingUsr = histObj && hasOwnKey(histObj, 'usr') && histObj.usr && typeof histObj.usr === 'object'
    ? (histObj.usr as Record<string, unknown>)
    : fallbackLocationState && typeof fallbackLocationState === 'object'
      ? (fallbackLocationState as Record<string, unknown>)
      : {};
  return {
    ...existingUsr,
    settingsView: next,
  };
}

/** 프라이빗 탐색·필터·정렬 상태를 URL 쿼리 미노출 상태로 window.history.state에 replaceState 동기화한다. */
function persistSettingsPrivateHistory(next: SettingsPrivateState) {
  try {
    const base = history.state && typeof history.state === 'object' ? (history.state as Record<string, unknown>) : {};
    const existingUsr = hasOwnKey(base, 'usr') && base.usr && typeof base.usr === 'object'
      ? (base.usr as Record<string, unknown>)
      : {};
    history.replaceState({
      ...base,
      usr: {
        ...existingUsr,
        settingsView: next,
      },
      settingsView: next,
    }, '');
  } catch {
    /* 브라우저 history 쓰기가 제한돼도 인메모리 상태는 정상 동작한다. */
  }
}

/** ISO 문자열을 안전하게 파싱해 유효한 epoch ms 또는 null을 반환한다. */
function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** 한국시간(Asia/Seoul) 로캘 시각 문자열을 반환하며 무효 문자열 시 '없음'을 돌려준다. */
function formatKstTime(value: string | null | undefined): string {
  const ms = parseIsoMs(value);
  if (ms === null) return '없음';
  return new Date(ms).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
}

/** 유효한 serverNow(epoch ms)를 파일명용 KST YYYYMMDD-HHmmss로, 무효 시 undated로 변환한다. */
function formatServerFileStamp(validServerNow: number | null): string {
  if (validServerNow === null) return 'undated';
  const iso = new Date(validServerNow + KST_OFFSET_MS).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

/** 유효한 serverNow(epoch ms)를 KST 로캘 문자열로, 무효 시 '기준 시각 미확인'으로 변환한다. */
function formatServerNowKst(validServerNow: number | null): string {
  if (validServerNow === null) return '기준 시각 미확인';
  return new Date(validServerNow).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
}

/** 밀리초 경과/잔여 시간을 한국어 시·분·초 문구로 변환한다. */
function formatDurationKorean(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '경과 미확인';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return hours > 0 ? `${days}일 ${hours}시간` : `${days}일`;
  if (hours > 0) return minutes > 0 ? `${hours}시간 ${minutes}분` : `${hours}시간`;
  if (minutes > 0) return seconds > 0 ? `${minutes}분 ${seconds}초` : `${minutes}분`;
  return `${seconds}초`;
}

/** 수익률(%)을 -0.00% 방지 정규화해 표시 텍스트와 톤을 돌려준다. */
function formatReturnRate(rate: number | null): { text: string; tone?: 'up' | 'down' } {
  if (rate === null || !Number.isFinite(rate)) return { text: '평가 불가' };
  const normalized = Math.abs(rate) < 0.005 ? 0 : rate;
  if (normalized > 0) return { text: `+${normalized.toFixed(2)}%`, tone: 'up' };
  if (normalized < 0) return { text: `${normalized.toFixed(2)}%`, tone: 'down' };
  return { text: '0.00%' };
}

/** 숫자 내림차순 비교 시 null/비유한 값을 항상 맨 뒤로 배치한다. */
function compareNullableDesc(a: number | null, b: number | null): number {
  const aValid = a !== null && Number.isFinite(a);
  const bValid = b !== null && Number.isFinite(b);
  if (!aValid && !bValid) return 0;
  if (!aValid) return 1;
  if (!bValid) return -1;
  return b - a;
}

/** CSV 셀 수식 인젝션 방어 및 RFC 4180 이중 따옴표 이스케이프. */
function escapeCsvCell(raw: string): string {
  const guarded = CSV_DANGEROUS_PATTERN.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

/** 소수점 평균 매입가 원형 보존용 비그룹 숫자 문자열 변환. */
function formatDecimalExact(value: number): string {
  return value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

/** 브라우저 내부에서만 로컬 진단 파일을 내려받는다(서버 쓰기 호출 0건). */
function downloadLocalFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** KIS REST 연결·인증(만료 우선)·미조회 상태를 모순 없이 단일 요약 문자열로 정규화한다. */
function summarizeConnectionStatus(
  connection: ConnectionState,
  auth: ConnectionState['authentication'],
  available: boolean,
  hasObservedSnapshot: boolean,
  validServerNow: number | null,
): string {
  if (!available) return hasObservedSnapshot ? '로컬 서버 미확인 (이전 관측값 · 최신 미확인)' : '최초 서버 응답 미수신';
  if (connection.injection.phase === 'missing') return '필수 설정 미주입';
  if (connection.injection.phase === 'invalid') return '설정 형식 오류';
  if (validServerNow === null) return '기준 시각 미확인';
  const balanceReady = connection.connected && connection.status.phase === 'ready' && connection.status.complete;
  if (auth.phase === 'expired') {
    return balanceReady ? '잔고 캐시 유지 · 토큰 만료' : '토큰 만료·갱신 필요';
  }
  if (connection.status.phase === 'loading' || auth.phase === 'loading') return '조회 중';
  if (connection.status.phase === 'partial') return '잔고 일부 수신';
  if (connection.status.phase === 'stale') return '잔고 재조회 필요';
  if (connection.status.phase === 'error' || auth.phase === 'error') return '오류';
  if (balanceReady) return '전체 잔고 연결됨';
  return '미조회';
}

/**
 * `/settings` 연결·설정 페이지.
 * KIS 모의 계좌 연결·3단계 상태·9종 오류 복구·4카드 건전성 HUD·자산 배분/보유종목 다차원 탐색기·
 * 최근 KIS 연결 이력 타임라인·비밀값 0바이트 로컬 진단 백업을 단일 `GET /api/state` 원천으로 제공한다.
 */
export function Settings() {
  const { state, act, busy, available, connection, realtime, paperRisk, refresh, server, status } = useWorkbench();
  const serverNow = useServerNow();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const showGuide = params.get('guide') === 'setup';

  const [checking, setChecking] = useState(false);
  const previousCheckStart = useRef<string | null>(null);
  const [refreshState, setRefreshState] = useState<'idle' | 'pending' | 'settled' | 'confirmed' | 'unavailable'>('idle');

  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const technicalDetailsRef = useRef<HTMLDetailsElement>(null);

  const [privateState, setPrivateState] = useState<SettingsPrivateState>(() => readSettingsPrivateState(location.state));
  const [guideCopyFeedback, setGuideCopyFeedback] = useState<string>('');
  const [diagnosticFeedback, setDiagnosticFeedback] = useState<string>('');

  useLayoutEffect(() => {
    setPrivateState(readSettingsPrivateState(location.state));
  }, [location.key, location.state]);

  useEffect(() => {
    if (refreshState === 'settled') {
      setRefreshState(available ? 'confirmed' : 'unavailable');
      return;
    }
    if (refreshState !== 'confirmed' && refreshState !== 'unavailable') return;
    if ((refreshState === 'confirmed') !== available) {
      setRefreshState('idle');
      return;
    }
    const timer = window.setTimeout(() => setRefreshState('idle'), 5000);
    return () => window.clearTimeout(timer);
  }, [available, refreshState]);

  useEffect(() => {
    if (!guideCopyFeedback) return;
    const timer = window.setTimeout(() => setGuideCopyFeedback(''), 4000);
    return () => window.clearTimeout(timer);
  }, [guideCopyFeedback]);

  useEffect(() => {
    if (!diagnosticFeedback) return;
    const timer = window.setTimeout(() => setDiagnosticFeedback(''), 5000);
    return () => window.clearTimeout(timer);
  }, [diagnosticFeedback]);

  function updatePrivateState(patch: Partial<SettingsPrivateState>) {
    setPrivateState(prev => {
      const next: SettingsPrivateState = { ...prev, ...patch };
      persistSettingsPrivateHistory(next);
      return next;
    });
  }

  function resetHoldingFilters() {
    updatePrivateState({
      holdingSearch: '',
      holdingFilter: 'all',
      holdingSort: 'default',
    });
  }

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  // 엄격한 serverNow 단조 시계 가드 (기기 시계 호출 0회)
  const validServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0 ? serverNow : null;
  const authentication = authenticationStatus(connection.authentication, validServerNow ?? NaN);

  const retryAtMs = parseIsoMs(authentication.retryAt);
  const retrySeconds = validServerNow !== null && retryAtMs !== null
    ? Math.max(0, Math.ceil((retryAtMs - validServerNow) / 1000))
    : 0;

  const checkStartedMs = parseIsoMs(connection.checkStartedAt);
  const elapsed = validServerNow !== null && checkStartedMs !== null && validServerNow >= checkStartedMs
    ? Math.floor((validServerNow - checkStartedMs) / 1000)
    : null;

  const loading = checking || connection.status.phase === 'loading';
  const confirmedProgress = connection.status.phase === 'loading' && connection.checkStartedAt !== null
    && (!checking || connection.checkStartedAt !== previousCheckStart.current);
  const currentBalance = available && connection.status.phase === 'ready' && connection.status.complete && Boolean(connection.balance) && !loading;

  const injectionLabel = { unverified: '미확인', missing: '미주입', invalid: '설정 형식 오류', present: '필수 값 있음' }[connection.injection.phase];
  const authLabel = { unverified: '미확인', loading: '인증 중', ready: '토큰 발급됨', expired: '만료·갱신 필요', error: '인증 실패' }[authentication.phase];
  const balanceLabel = { disconnected: '미조회', loading: '조회 중', ready: '전체 조회 확인', stale: '다시 조회 필요', partial: '일부만 수신', error: '조회 실패' }[connection.status.phase];
  const injectionFailure: ConnectionFailure | null = connection.injection.phase === 'missing' || connection.injection.phase === 'invalid'
    ? { kind: connection.injection.phase, message: '서버 필수 환경변수와 계좌 형식을 확인하세요.' }
    : null;
  const setupBlocked = available && injectionFailure !== null;
  const failure = available && !loading ? injectionFailure ?? connection.failure ?? authentication.failure : null;

  const balance = connection.balance;
  const kisCash = balance ? resolveKisCashBreakdown(balance) : null;
  const portfolio = balance && kisCash ? portfolioValue(kisCash.effectiveCash, balance.positions) : null;
  const formatProfit = (value: number | null) => {
    if (value === null) return { text: '평가 불가', tone: undefined as 'up' | 'down' | undefined };
    const rounded = Math.round(value);
    if (rounded > 0) return { text: `+${won(rounded)}원`, tone: 'up' as const };
    if (rounded < 0) return { text: `${won(rounded)}원`, tone: 'down' as const };
    return { text: '0원', tone: undefined };
  };
  const portfolioProfit = formatProfit(portfolio ? portfolio.profit : null);

  // 실시간 WebSocket 신선도·주문 게이트 판정 (src/components/RealtimeStatus.tsx 계약과 100% 일치)
  const realtimePhaseLabel = available && realtime ? (REALTIME_PHASE_LABELS[realtime.phase] ?? '상태 미확인') : '상태 미확인';
  const quoteSeconds = realtime?.quoteSeconds ?? 5;
  const quoteWindowMs = quoteSeconds * 1000;
  const lastQuoteMs = parseIsoMs(realtime?.lastQuoteAt);
  const quoteAgeMs = validServerNow !== null && lastQuoteMs !== null ? validServerNow - lastQuoteMs : null;
  const quoteClockReverted = quoteAgeMs !== null && quoteAgeMs < 0;
  const realtimeFresh = Boolean(
    available
    && validServerNow !== null
    && realtime
    && realtime.fresh
    && quoteAgeMs !== null
    && quoteAgeMs >= 0
    && quoteAgeMs <= quoteWindowMs,
  );
  const realtimeOrdersAllowed = Boolean(realtimeFresh && realtime?.ordersAllowed);

  const kisStrategies = state.strategies.filter(s => s.environment === 'kis-paper');
  const demoStrategies = state.strategies.filter(s => s.environment !== 'kis-paper');
  const missingSettings = connection.injection.phase === 'missing';
  const missingFields = connection.injection.missing;
  const initialLoad = !available && status.phase === 'loading';

  function overview() {
    if (initialLoad) return { title: '서버 상태를 확인하고 있습니다', detail: '서버의 연결 상태를 불러오는 중입니다.', tone: 'neutral' };
    if (!available) return { title: '로컬 서버 연결을 확인하세요', detail: '개발 서버를 실행한 뒤 서버 상태를 새로고침하세요.', tone: 'warning' };
    if (loading) return { title: '모의 잔고를 조회하고 있습니다', detail: '한국투자증권에서 전체 잔고를 받아오고 있습니다.', tone: 'neutral' };
    if (injectionFailure) {
      const detail = missingSettings && missingFields.length > 0
        ? `필수 값 ${missingFields.length}개가 빠졌습니다. 연결 설정 방법에서 누락 항목을 확인하고 Infisical에 등록하세요.`
        : connectionRecovery[injectionFailure.kind].action;
      return { title: missingSettings ? '모의 계좌 설정이 필요합니다' : '모의 계좌 설정을 수정하세요', detail, tone: 'warning' };
    }
    if (connection.status.phase === 'partial') {
      const recovery = failure && connectionRecovery[failure.kind];
      const balanceNote = balance ? '표시 금액은 이전 전체 조회 기준입니다.' : '아직 전체 조회 잔고가 없습니다.';
      return {
        title: recovery ? `잔고 일부 수신 · ${recovery.label}` : '잔고를 일부만 받았습니다',
        detail: `${balanceNote} ${recovery?.action ?? '전체 잔고를 확인하려면 다시 조회하세요.'}`,
        tone: 'warning',
      };
    }
    if (failure) {
      const recovery = connectionRecovery[failure.kind];
      const action = failure.kind === 'expired' && retrySeconds === 0
        ? '지금 다시 조회하면 서버에서 토큰을 갱신하고 전체 잔고를 확인합니다.'
        : recovery.action;
      const prefix = currentBalance
        ? '아래 잔고는 최근 전체 조회 기준입니다. '
        : balance
          ? '표시 금액은 이전 전체 조회 기준입니다. '
          : '';
      return { title: recovery.label, detail: prefix + action, tone: 'warning' };
    }
    if (retrySeconds > 0) return { title: '인증 갱신을 기다리고 있습니다', detail: '대기 시간이 끝나면 모의 잔고를 다시 조회할 수 있습니다.', tone: 'neutral' };
    if (currentBalance) return { title: '모의 잔고를 확인했습니다', detail: '아래에서 예수금과 보유 종목을 확인할 수 있습니다.', tone: 'success' };
    if (connection.status.phase === 'error') return { title: '모의 잔고 조회에 실패했습니다', detail: '잠시 후 다시 조회하세요. 서버 상세 정보에서 오류를 확인할 수 있습니다.', tone: 'warning' };
    if (balance) return { title: '잔고를 다시 조회하세요', detail: '아래 금액은 이전 전체 조회 기준입니다. 다시 조회하면 현재 잔고를 확인할 수 있습니다.', tone: 'warning' };
    return { title: '모의 잔고를 조회하세요', detail: '조회하면 한국투자증권 모의 계좌의 예수금과 보유 종목을 불러옵니다.', tone: 'neutral' };
  }

  // 최초 /api/state 미수신·실패 vs 재조회 실패(이전 관측값 존재) vs 정상 수신 구분
  const hasObservedSnapshot = Boolean(
    server
    || status.lastSuccessAt !== null
    || connection.status.lastSuccessAt !== null
    || connection.status.observedAt !== null
    || connection.balance !== undefined
    || connection.authentication.lastSuccessAt !== null,
  );
  const snapshotState: 'live' | 'stale-offline' | 'unobserved' = available
    ? 'live'
    : hasObservedSnapshot
      ? 'stale-offline'
      : 'unobserved';

  const summary = overview();
  const checkDisabled = !available || setupBlocked || busy || loading || retrySeconds > 0;
  const connectionSummaryText = summarizeConnectionStatus(
    connection,
    authentication,
    available,
    hasObservedSnapshot,
    validServerNow,
  );

  // 4카드 HUD 지표 계산
  // 1) KIS 키·토큰 수명 (발급시각 <= serverNow < 만료시각 순서가 모두 유효할 때만 잔여율 산출)
  const tokenValidUntilMs = parseIsoMs(authentication.validUntil);
  const tokenIssuedMs = parseIsoMs(authentication.lastSuccessAt);
  let tokenHudValue = '미확인';
  let tokenHudSub = '로컬 서버 연결 확인 필요';
  let tokenHudTone: 'ok' | 'warn' | 'danger' | 'neutral' = 'neutral';
  let tokenRemainingPct: number | null = null;
  let tokenLifetimeUnknown = false;

  if (available) {
    if (connection.injection.phase === 'missing') {
      tokenHudValue = '필수 설정 미주입';
      tokenHudSub = missingFields.length > 0 ? `누락 ${missingFields.length}개 · 연결 설정 방법 확인` : 'Infisical dev /kis 설정 필요';
      tokenHudTone = 'warn';
    } else if (connection.injection.phase === 'invalid') {
      tokenHudValue = '설정 형식 오류';
      tokenHudSub = '계좌 앞 8자리·상품코드 2자리 확인';
      tokenHudTone = 'danger';
    } else if (validServerNow === null) {
      tokenHudValue = '기준 시각 미확인';
      tokenHudSub = `키 ${injectionLabel} · 인증 ${authLabel}`;
      tokenHudTone = 'warn';
    } else if (authentication.phase === 'ready') {
      const tokenOrderValid = tokenIssuedMs !== null
        && tokenValidUntilMs !== null
        && tokenIssuedMs <= validServerNow
        && validServerNow < tokenValidUntilMs;
      if (tokenOrderValid) {
        const remainingMs = tokenValidUntilMs - validServerNow;
        const totalWindowMs = tokenValidUntilMs - tokenIssuedMs;
        tokenRemainingPct = Math.max(0, Math.min(100, Math.round((remainingMs / totalWindowMs) * 100)));
        tokenHudValue = `${formatDurationKorean(remainingMs)} 남음`;
        tokenHudSub = `키 ${injectionLabel} · 재확인 ${formatKstTime(authentication.validUntil)} · 잔여 ${tokenRemainingPct}%`;
        tokenHudTone = remainingMs <= 300_000 ? 'warn' : 'ok';
      } else if (
        tokenIssuedMs !== null
        && tokenValidUntilMs !== null
        && tokenIssuedMs < tokenValidUntilMs
        && tokenValidUntilMs <= validServerNow
      ) {
        tokenHudValue = '만료·갱신 필요';
        tokenHudSub = retrySeconds > 0 ? `재시도 대기 ${retrySeconds}초 남음` : '재조회 시 서버에서 자동 갱신';
        tokenHudTone = 'warn';
      } else if (tokenIssuedMs !== null && tokenIssuedMs > validServerNow) {
        tokenLifetimeUnknown = true;
        tokenHudValue = '수명 미확인';
        tokenHudSub = `키 ${injectionLabel} · 토큰 발급 시각 역전 · 잔여율 미확인`;
        tokenHudTone = 'warn';
      } else {
        tokenLifetimeUnknown = true;
        tokenHudValue = '수명 미확인';
        tokenHudSub = `키 ${injectionLabel} · 토큰 발급·만료 시각 미확인`;
        tokenHudTone = 'warn';
      }
    } else if (authentication.phase === 'expired') {
      const expiredWindowInconsistent = tokenIssuedMs === null
        || tokenValidUntilMs === null
        || tokenIssuedMs >= tokenValidUntilMs
        || tokenIssuedMs > validServerNow;
      tokenRemainingPct = null;
      const baseAction = retrySeconds > 0 ? `재시도 대기 ${retrySeconds}초 남음` : '재조회 시 서버에서 자동 갱신';
      if (expiredWindowInconsistent) {
        tokenLifetimeUnknown = true;
        tokenHudValue = '만료·갱신 필요 · 수명 미확인';
        tokenHudSub = `${baseAction} · 발급·만료 시각 불명/모순으로 수명 미확인`;
      } else {
        tokenHudValue = '만료·갱신 필요';
        tokenHudSub = baseAction;
      }
      tokenHudTone = 'warn';
    } else if (authentication.phase === 'loading') {
      tokenHudValue = '인증 진행 중';
      tokenHudSub = `키 ${injectionLabel} · 토큰 응답 대기`;
      tokenHudTone = 'neutral';
    } else if (authentication.phase === 'error') {
      tokenHudValue = '인증 실패';
      tokenHudSub = retrySeconds > 0 ? `재시도 대기 ${retrySeconds}초 남음` : '복구 안내에서 오류 원인 확인';
      tokenHudTone = 'danger';
    } else {
      tokenHudValue = '미발급 · 조회 전';
      tokenHudSub = `키 ${injectionLabel} · 잔고 조회 시 자동 발급`;
      tokenHudTone = 'neutral';
    }
  }

  // 2) 잔고 신선도·조회 상태
  const staleWindowMs = connection.status.staleAfterMs > 0 ? connection.status.staleAfterMs : BALANCE_STALE_MS;
  const balanceSuccessMs = parseIsoMs(connection.status.lastSuccessAt);
  let balanceHudValue = '미확인';
  let balanceHudSub = '로컬 서버 연결 확인 필요';
  let balanceHudTone: 'ok' | 'warn' | 'danger' | 'neutral' = 'neutral';
  let balanceFreshPct: number | null = null;

  if (available) {
    if (loading) {
      balanceHudValue = '조회 중';
      balanceHudSub = confirmedProgress
        ? (elapsed !== null
          ? `확인 ${connection.status.pages}페이지 · 경과 ${elapsed}초`
          : `확인 ${connection.status.pages}페이지 · 경과 미확인`)
        : '서버 조회 진행 상태 대기 중';
      balanceHudTone = 'neutral';
    } else if (validServerNow === null) {
      balanceHudValue = '신선도 미확인';
      balanceHudSub = `기준 시각 미확인 · 확인 ${connection.status.pages}페이지 · 제한 ${connection.balanceSeconds ?? 120}초`;
      balanceHudTone = 'warn';
    } else if (connection.status.phase === 'ready' && connection.status.complete) {
      if (balanceSuccessMs === null || validServerNow < balanceSuccessMs) {
        balanceHudValue = '신선도 미확인';
        balanceHudSub = `성공 시각 미확인·역전 · 확인 ${connection.status.pages}페이지`;
        balanceHudTone = 'warn';
      } else {
        const ageMs = validServerNow - balanceSuccessMs;
        if (ageMs < staleWindowMs) {
          const remainSec = Math.max(0, Math.ceil((staleWindowMs - ageMs) / 1000));
          balanceFreshPct = Math.max(0, Math.min(100, Math.round(((staleWindowMs - ageMs) / staleWindowMs) * 100)));
          balanceHudValue = `신선 · ${remainSec}초 남음`;
          balanceHudSub = `확인 ${connection.status.pages}페이지 · 조회 제한 ${connection.balanceSeconds ?? 120}초`;
          balanceHudTone = remainSec <= 10 ? 'warn' : 'ok';
        } else {
          balanceHudValue = '유효 시간 경과';
          balanceHudSub = `${formatDurationKorean(ageMs)} 경과 · 확인 ${connection.status.pages}페이지`;
          balanceHudTone = 'warn';
        }
      }
    } else if (connection.status.phase === 'stale') {
      if (balanceSuccessMs === null || validServerNow < balanceSuccessMs) {
        balanceHudValue = '신선도 미확인';
        balanceHudSub = `다시 조회 필요 · 확인 ${connection.status.pages}페이지`;
      } else {
        balanceHudValue = '다시 조회 필요';
        balanceHudSub = `${formatDurationKorean(validServerNow - balanceSuccessMs)} 경과 · 확인 ${connection.status.pages}페이지 · 제한 ${connection.balanceSeconds ?? 120}초`;
      }
      balanceHudTone = 'warn';
    } else if (connection.status.phase === 'partial') {
      balanceHudValue = '일부만 수신';
      balanceHudSub = `확인 ${connection.status.pages}페이지 · 전체 잔고 미확정`;
      balanceHudTone = 'warn';
    } else if (connection.status.phase === 'error') {
      balanceHudValue = '조회 실패';
      balanceHudSub = `확인 ${connection.status.pages}페이지 · 제한 ${connection.balanceSeconds ?? 120}초`;
      balanceHudTone = 'danger';
    } else {
      balanceHudValue = '미조회';
      balanceHudSub = `60초 유효 · 조회 제한 ${connection.balanceSeconds ?? 120}초`;
      balanceHudTone = 'neutral';
    }
  }

  // 3) 실시간 WebSocket·주문 게이트
  let realtimeHudValue = '미확인';
  let realtimeHudSub = '실시간 상태 미수신';
  let realtimeHudTone: 'ok' | 'warn' | 'danger' | 'neutral' = 'neutral';
  let hubRealtimeOrderStatus = '미확인';

  if (available && realtime) {
    if (validServerNow === null) {
      realtimeHudValue = '신선도 미확인';
      realtimeHudSub = `${realtimePhaseLabel} · 기준 시각 미확인 · 실시간 주문 차단`;
      realtimeHudTone = 'warn';
      hubRealtimeOrderStatus = `${realtime.code ?? '구독 없음'} · 신선도 미확인 (주문 차단)`;
    } else if (quoteClockReverted) {
      realtimeHudValue = '신선도 미확인';
      realtimeHudSub = `${realtimePhaseLabel} · 시세 시각 역전 · 실시간 주문 차단`;
      realtimeHudTone = 'warn';
      hubRealtimeOrderStatus = `${realtime.code ?? '구독 없음'} · 신선도 미확인 (주문 차단)`;
    } else if (realtimeOrdersAllowed) {
      realtimeHudValue = '실시간 주문 허용';
      realtimeHudSub = `${realtime.code ?? '구독 없음'} · ${realtimePhaseLabel} · 시세 ${Math.floor((quoteAgeMs ?? 0) / 1000)}초 전 (기준 ${quoteSeconds}초)`;
      realtimeHudTone = 'ok';
      hubRealtimeOrderStatus = `${realtime.code ?? '구독 없음'} · 실시간 주문 허용`;
    } else {
      realtimeHudValue = '실시간 주문 차단';
      const ageDetail = quoteAgeMs !== null
        ? (quoteAgeMs > quoteWindowMs ? `시세 만료 (${formatDurationKorean(quoteAgeMs)} 경과)` : `시세 ${Math.floor(quoteAgeMs / 1000)}초 전`)
        : '시세 미수신';
      realtimeHudSub = `${realtime.code ?? '구독 없음'} · ${realtimePhaseLabel} · ${ageDetail}`;
      realtimeHudTone = realtime.phase === 'error' || realtime.phase === 'disconnected' ? 'danger' : 'warn';
      hubRealtimeOrderStatus = `${realtime.code ?? '구독 없음'} · 실시간 주문 차단`;
    }
  }

  // 4) 공통 위험·긴급정지·불명 건수 및 당일 KIS 주문 대조 3상태 (reconciled / unreconciled / unknown)
  type OrdersReconcileState = 'reconciled' | 'unreconciled' | 'unknown';
  const ordersReconcileStatus: OrdersReconcileState = !available || paperRisk == null
    ? 'unknown'
    : paperRisk.orders === null
      ? 'unreconciled'
      : 'reconciled';
  const ordersReconciledAtKst = ordersReconcileStatus === 'reconciled' && paperRisk?.orders
    ? formatKstTime(paperRisk.orders.observedAt)
    : null;
  const hubOrdersReconcileText = !available
    ? '미대조 여부 미확인 (서버 상태 미확인)'
    : ordersReconcileStatus === 'reconciled'
      ? (ordersReconciledAtKst ?? '없음')
      : ordersReconcileStatus === 'unreconciled'
        ? '미대조'
        : '주문 대조 미확인';

  let riskHudValue = '미확인';
  let riskHudSub = '긴급정지·불명·주문 대조 미확인';
  let riskHudTone: 'ok' | 'warn' | 'danger' | 'neutral' = 'neutral';

  if (available) {
    riskHudValue = state.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐';
    const unresolvedText = paperRisk == null
      ? '불명·전송 중 미확인'
      : `불명·전송 중 ${paperRisk.unresolvedCount}건`;
    const ordersReconcileText = ordersReconcileStatus === 'unknown'
      ? '당일 주문 대조 미확인'
      : ordersReconcileStatus === 'unreconciled'
        ? '당일 주문 미대조'
        : `당일 주문 ${paperRisk!.orders!.rows.length}건 대조`;
    riskHudSub = `${unresolvedText} · ${ordersReconcileText}`;
    if (state.risk.halted || (paperRisk != null && paperRisk.unresolvedCount > 0)) {
      riskHudTone = 'danger';
    } else if (ordersReconcileStatus !== 'reconciled') {
      riskHudTone = 'warn';
    } else {
      riskHudTone = 'ok';
    }
  }

  // 자산 배분 & KIS 참고 총평가액 차이 계산
  const canComputeAllocation = Boolean(
    portfolio
    && portfolio.unpriced === 0
    && portfolio.total !== null
    && portfolio.total > 0
    && portfolio.cashWeight !== null
    && portfolio.investedWeight !== null,
  );
  const cashWeightPct = canComputeAllocation && portfolio !== null && portfolio.cashWeight !== null
    ? Math.max(0, Math.min(100, portfolio.cashWeight))
    : null;
  const investedWeightPct = canComputeAllocation && portfolio !== null && portfolio.investedWeight !== null
    ? Math.max(0, Math.min(100, portfolio.investedWeight))
    : null;
  const equityDifference = balance && portfolio && portfolio.total !== null && Number.isFinite(balance.totalEquity)
    ? Math.round(portfolio.total - balance.totalEquity)
    : null;

  // 보유종목 확장 지표 및 다차원 탐색기 (원본 balance.positions 절대 무변이)
  const enrichedHoldings = (balance?.positions ?? []).map((p, index) => {
    const priced = p.price !== null && Number.isFinite(p.price) && p.price > 0;
    const costBasis = p.qty * p.average;
    const evalValue = priced ? p.qty * p.price! : null;
    const evalProfit = evalValue !== null ? evalValue - costBasis : null;
    const returnRate = priced && p.average > 0 ? ((p.price! - p.average) / p.average) * 100 : null;
    const weight = canComputeAllocation && evalValue !== null && portfolio && portfolio.total !== null && portfolio.total > 0
      ? (evalValue / portfolio.total) * 100
      : null;
    const sellableValid = p.sellable !== undefined
      && Number.isFinite(p.sellable)
      && p.sellable >= 0
      && p.sellable <= p.qty;
    const sellableInvalid = p.sellable !== undefined && !sellableValid;
    const lockedQty = sellableValid ? p.qty - p.sellable! : null;
    const restricted = !priced || sellableInvalid || (lockedQty !== null && lockedQty > 0);
    return {
      position: p,
      index,
      priced,
      costBasis,
      evalValue,
      evalProfit,
      returnRate,
      weight,
      sellableValid,
      sellableInvalid,
      lockedQty,
      restricted,
    };
  });

  const normalizedHoldingQuery = privateState.holdingSearch.trim().toLowerCase();
  const filteredHoldings = enrichedHoldings
    .filter(item => {
      if (normalizedHoldingQuery) {
        const matched = item.position.name.toLowerCase().includes(normalizedHoldingQuery)
          || item.position.code.toLowerCase().includes(normalizedHoldingQuery);
        if (!matched) return false;
      }
      if (privateState.holdingFilter === 'gain') return item.evalProfit !== null && Math.round(item.evalProfit) > 0;
      if (privateState.holdingFilter === 'loss') return item.evalProfit !== null && Math.round(item.evalProfit) < 0;
      if (privateState.holdingFilter === 'restricted') return item.restricted;
      return true;
    })
    .sort((a, b) => {
      let cmp = 0;
      if (privateState.holdingSort === 'value-desc') cmp = compareNullableDesc(a.evalValue, b.evalValue);
      else if (privateState.holdingSort === 'profit-desc') cmp = compareNullableDesc(a.evalProfit, b.evalProfit);
      else if (privateState.holdingSort === 'return-desc') cmp = compareNullableDesc(a.returnRate, b.returnRate);
      else if (privateState.holdingSort === 'weight-desc') {
        if (a.priced !== b.priced) cmp = a.priced ? -1 : 1;
        else if (a.weight !== null && b.weight !== null) cmp = compareNullableDesc(a.weight, b.weight);
      }
      return cmp !== 0 ? cmp : a.index - b.index;
    });

  const holdingFilterActive = privateState.holdingSearch.trim().length > 0
    || privateState.holdingFilter !== 'all'
    || privateState.holdingSort !== 'default';

  // 최근 KIS 연결·인증 이력 타임라인 (읽기 전용 추출)
  const kisConnectionEvents = state.events.filter(
    event => event.target === 'settings' || event.environment === 'kis-paper',
  );
  const filteredEvents = kisConnectionEvents.filter(event => {
    if (privateState.eventFilter === 'settings') return event.target === 'settings';
    if (privateState.eventFilter === 'alert') return event.level === 'warning' || event.level === 'error';
    return true;
  });
  const visibleEvents = filteredEvents.slice(0, SETTINGS_EVENTS_LIMIT);

  // 서버 가동 경과 계산 (serverNow 단조 시계 가드)
  const serverStartedMs = parseIsoMs(server?.startedAt);
  const serverUptimeText = !server
    ? '미확인'
    : validServerNow !== null && serverStartedMs !== null && validServerNow >= serverStartedMs
      ? formatDurationKorean(validServerNow - serverStartedMs)
      : '경과 미확인';

  const privateLinkState = buildSettingsRouterState(privateState, location.state);

  function toggleGuide() {
    const next = new URLSearchParams(params);
    if (showGuide) next.delete('guide');
    else next.set('guide', 'setup');
    const nextRouterState = buildSettingsRouterState(privateState, location.state);
    setParams(next, { replace: true, preventScrollReset: true, state: nextRouterState });
    persistSettingsPrivateHistory(privateState);
  }

  function handleQuickNavClick(hash: string) {
    const id = hash.replace(/^#/, '');
    if (id === 'settings-technical' && technicalDetailsRef.current) {
      technicalDetailsRef.current.open = true;
    }
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }

  async function check() {
    previousCheckStart.current = connection.checkStartedAt;
    setChecking(true);
    try { await act('kis/check'); } catch { /* App displays the request error. */ } finally { setChecking(false); }
  }

  async function refreshStatus() {
    setRefreshState('pending');
    try { await refresh(); } finally { setRefreshState('settled'); }
  }

  async function copyRunCommand() {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText('npm run dev');
      setGuideCopyFeedback('실행 명령(npm run dev)을 클립보드에 복사했습니다.');
    } catch {
      setGuideCopyFeedback('클립보드 복사에 실패했습니다. 터미널에 npm run dev를 직접 입력하세요.');
    }
  }

  /** 화이트리스트 기반 비밀값 0바이트 진단 객체 생성 (raw state/connection 스프레드 금지). */
  function buildDiagnosticPayload() {
    const live = available;
    const unobserved = snapshotState === 'unobserved';
    const staleOffline = snapshotState === 'stale-offline';
    return {
      schema: 'gon-stock03.settings-diagnostic.v1',
      snapshotState,
      exportedAtKst: formatServerNowKst(validServerNow),
      clockValid: validServerNow !== null,
      available: live,
      connectionSummary: connectionSummaryText,
      server: {
        instancePrefix: server?.instanceId ? server.instanceId.slice(0, 8) : null,
        startedAtKst: server ? formatKstTime(server.startedAt) : null,
        uptime: server ? serverUptimeText : null,
        stateRevision: live ? state.revision : null,
      },
      stages: {
        injectionPhase: live ? connection.injection.phase : 'unknown',
        injectionLabel: live ? injectionLabel : unobserved ? '미확인' : '이전 관측값(최신 미확인)',
        missingCount: live ? missingFields.length : null,
        authPhase: live ? authentication.phase : 'unknown',
        authLabel: live ? authLabel : unobserved ? '미확인' : '이전 관측값(최신 미확인)',
        authLastSuccessAtKst: live ? formatKstTime(authentication.lastSuccessAt) : null,
        authValidUntilKst: live ? formatKstTime(authentication.validUntil) : null,
        tokenRemainingPct: live ? tokenRemainingPct : null,
        balancePhase: live ? connection.status.phase : 'unknown',
        balanceLabel: live ? (loading ? '조회 중' : balanceLabel) : unobserved ? '미확인' : '이전 관측값(최신 미확인)',
        balanceComplete: live ? connection.status.complete : null,
        balancePages: live ? connection.status.pages : null,
        balanceLastSuccessAtKst: live ? formatKstTime(connection.status.lastSuccessAt) : null,
        balanceObservedAtKst: live ? formatKstTime(connection.status.observedAt) : null,
        balanceSeconds: live ? (connection.balanceSeconds ?? 120) : null,
      },
      realtime: {
        phase: live && realtime ? realtime.phase : 'unknown',
        phaseLabel: live && realtime ? realtimePhaseLabel : '상태 미확인',
        fresh: live && realtime ? realtimeFresh : null,
        ordersAllowed: live && realtime ? realtimeOrdersAllowed : null,
        code: live && realtime ? realtime.code : null,
        quoteSeconds: live && realtime ? quoteSeconds : null,
        lastQuoteAtKst: live && realtime ? formatKstTime(realtime.lastQuoteAt) : null,
      },
      risk: {
        halted: live ? state.risk.halted : null,
        maxOrder: live ? state.risk.maxOrder : null,
        maxPosition: live ? state.risk.maxPosition : null,
        dailyLoss: live ? state.risk.dailyLoss : null,
        paperManualMaxQty: live ? (state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY) : null,
        unresolvedCount: live && paperRisk != null ? paperRisk.unresolvedCount : null,
        ordersReconciliation: {
          status: ordersReconcileStatus,
          reconciled: ordersReconcileStatus === 'reconciled'
            ? true
            : ordersReconcileStatus === 'unreconciled'
              ? false
              : null,
          observedAtKst: ordersReconciledAtKst,
        },
        ordersReconciledAtKst: ordersReconcileStatus === 'reconciled'
          ? ordersReconciledAtKst
          : ordersReconcileStatus === 'unreconciled'
            ? '미대조'
            : null,
      },
      strategies: {
        kis: live ? kisStrategies.length : null,
        demo: live ? demoStrategies.length : null,
      },
      balanceSummary: balance && kisCash
        ? {
          observedStatus: live
            ? (currentBalance ? '조회 완료' : '이전 조회 잔고')
            : '이전 관측값(최신 미확인)',
          current: live ? currentBalance : false,
          staleOffline,
          cash: balance.cash,
          cashSource: kisCash.source,
          settlementCash: kisCash.settlementCash ?? null,
          tradableCash: kisCash.tradableCash,
          kisReferenceTotalEquity: balance.totalEquity,
          computedTotalEquity: portfolio?.total ?? null,
          computedInvested: portfolio?.invested ?? null,
          computedProfit: portfolio?.profit ?? null,
          equityDifference,
          holdingCount: balance.positions.length,
          unpricedCount: portfolio?.unpriced ?? 0,
        }
        : null,
      recentKisEventsCount: live ? kisConnectionEvents.length : null,
      securityBoundary: {
        secretBytesExported: 0,
        kisMode: 'paper-vts-only',
        apiHost: 'openapivts.koreainvestment.com',
        secretSourcePath: 'Infisical dev /kis (server memory only)',
      },
    };
  }

  function exportDiagnosticJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-settings-diagnostic-${stamp}.json`;
    const payload = buildDiagnosticPayload();
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setDiagnosticFeedback(`진단 JSON(${filename})을 로컬로 내려받았습니다. 비밀값 0바이트 · 외부 전송 없음.`);
  }

  function exportHoldingsCsv() {
    if (!balance || balance.positions.length === 0) return;
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-settings-holdings-${stamp}.csv`;
    const header = [
      '종목코드',
      '종목명',
      '보유수량',
      '주문가능수량',
      '주문잠금수량',
      '평균매입가',
      '현재가',
      '매입금액',
      '평가액',
      '평가손익',
      '수익률(%)',
      '자산비중(%)',
    ].map(escapeCsvCell).join(',');

    const rows = enrichedHoldings.map(item => {
      const p = item.position;
      const returnText = item.returnRate !== null && Number.isFinite(item.returnRate)
        ? (Math.abs(item.returnRate) < 0.005 ? '0.00' : item.returnRate.toFixed(2))
        : '평가 불가';
      const weightText = item.weight !== null && Number.isFinite(item.weight)
        ? item.weight.toFixed(2)
        : '산출 불가';
      const cells = [
        p.code,
        p.name,
        String(p.qty),
        item.sellableValid ? String(p.sellable!) : '미확인',
        item.lockedQty !== null ? String(item.lockedQty) : '미확인',
        formatDecimalExact(p.average),
        p.price !== null && Number.isFinite(p.price) ? formatDecimalExact(p.price) : '평가 불가',
        String(Math.round(item.costBasis)),
        item.evalValue !== null ? String(Math.round(item.evalValue)) : '평가 불가',
        item.evalProfit !== null ? String(Math.round(item.evalProfit)) : '평가 불가',
        returnText,
        weightText,
      ];
      return cells.map(escapeCsvCell).join(',');
    });

    const csv = `\uFEFF${[header, ...rows].join('\r\n')}\r\n`;
    downloadLocalFile(filename, csv, 'text/csv;charset=utf-8');
    setDiagnosticFeedback(`보유종목 CSV(${filename})를 로컬로 내려받았습니다. 비밀값 0바이트 · 수식 방어 적용.`);
  }

  async function copyMarkdownSummary() {
    const d = buildDiagnosticPayload();
    const snapshotLabel = d.snapshotState === 'live'
      ? '정상 수신 (최신)'
      : d.snapshotState === 'stale-offline'
        ? '이전 관측값(최신 미확인)'
        : '최초 서버 응답 미수신';
    const missingSummary = d.stages.missingCount === null ? '미확인' : `${d.stages.missingCount}건`;
    const pagesSummary = d.stages.balancePages === null ? '확인 페이지 미확인' : `${d.stages.balancePages}페이지`;
    const tokenPctSummary = d.stages.tokenRemainingPct !== null
      ? `잔여 ${d.stages.tokenRemainingPct}%`
      : tokenLifetimeUnknown
        ? '수명·잔여율 미확인'
        : '잔여율 미확인';
    const realtimeOrderText = d.realtime.ordersAllowed === null
      ? '주문 허용 미확인'
      : d.realtime.ordersAllowed
        ? '실시간 주문 허용'
        : '실시간 주문 차단';
    const realtimeCodeText = d.realtime.ordersAllowed === null && d.realtime.code === null
      ? '미확인'
      : (d.realtime.code ?? '구독 없음');
    const ordersReconcileMarkdown = d.risk.ordersReconciliation.status === 'reconciled'
      ? `주문 대조 ${d.risk.ordersReconciliation.observedAtKst ?? '없음'}`
      : d.risk.ordersReconciliation.status === 'unreconciled'
        ? '주문 대조 미대조'
        : '주문 대조 미확인';
    const balanceLine = d.balanceSummary
      ? `- 모의 잔고 (${d.balanceSummary.observedStatus}): ${
        d.balanceSummary.cashSource === 'settlement' && d.balanceSummary.settlementCash !== null
          ? `D+2 정산예정금 ${won(d.balanceSummary.settlementCash)}원 (예수금 D+0 ${won(d.balanceSummary.cash)}원 · 주문가용 ${won(d.balanceSummary.tradableCash)}원)`
          : `예수금(D+0) ${won(d.balanceSummary.cash)}원`
      } · 화면 총평가자산 ${d.balanceSummary.computedTotalEquity !== null ? `${won(d.balanceSummary.computedTotalEquity)}원` : '평가 불가'} · KIS 참고 총평가액 ${won(d.balanceSummary.kisReferenceTotalEquity)}원 · 보유 ${d.balanceSummary.holdingCount}종목`
      : d.available
        ? '- 모의 잔고: 미조회'
        : '- 모의 잔고: 미확인';
    const lines = [
      '# GON Stock 연결·설정 진단 요약 (KIS 모의 전용)',
      `- 스냅샷 상태: ${snapshotLabel}`,
      `- 생성 기준 시각 (KST): ${d.exportedAtKst}`,
      `- 로컬 서버: ${d.available ? `연결됨 (인스턴스 ${d.server.instancePrefix ?? '미확인'}, 리비전 #${d.server.stateRevision ?? '-'}, 가동 ${d.server.uptime ?? '미확인'})` : d.snapshotState === 'stale-offline' ? `미확인 (이전 관측값 · 인스턴스 ${d.server.instancePrefix ?? '미확인'})` : '미확인'}`,
      `- 연결 요약: ${d.connectionSummary}`,
      `- 3단계 점검: 키·계좌=${d.stages.injectionLabel} (누락 ${missingSummary}) / 인증=${d.stages.authLabel} (${tokenPctSummary}) / 잔고=${d.stages.balanceLabel} (${pagesSummary})`,
      `- 실시간 게이트: ${d.realtime.phaseLabel} · 종목 ${realtimeCodeText} · ${realtimeOrderText}`,
      `- 공통 위험: ${d.risk.halted === null ? '미확인' : d.risk.halted ? '긴급정지 켜짐' : '긴급정지 꺼짐'} · 불명·전송 중 ${d.risk.unresolvedCount === null ? '미확인' : `${d.risk.unresolvedCount}건`} · ${ordersReconcileMarkdown}`,
      balanceLine,
      `- 최근 KIS 연결 이력: ${d.recentKisEventsCount === null ? '미확인' : `${d.recentKisEventsCount}건`}`,
      '- 보안 경계: 비밀값 0바이트 포함 (API 키·시크릿·계좌번호·토큰 제외)',
    ];
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(lines.join('\n'));
      setDiagnosticFeedback('Markdown 진단 요약을 클립보드에 복사했습니다. 비밀값 0바이트.');
    } catch {
      setDiagnosticFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 진단 JSON 다운로드를 이용하세요.');
    }
  }

  const guideButton = (
    <button
      key="guide"
      type="button"
      className={`button ${setupBlocked ? 'primary' : 'secondary'}`}
      aria-expanded={showGuide}
      aria-controls="connection-guide"
      onClick={toggleGuide}
    >
      연결 설정 방법
      <ChevronDown size={15} aria-hidden="true" />
    </button>
  );

  const checkButton = (
    <button
      key="check"
      type="button"
      className={`button ${checkDisabled ? 'secondary' : 'primary'}`}
      disabled={checkDisabled}
      aria-describedby={available && retrySeconds > 0 ? 'settings-retry' : 'settings-summary-detail'}
      onClick={() => void check()}
    >
      <Wallet size={17} aria-hidden="true" />
      KIS 모의 잔고 조회
    </button>
  );

  return (
    <div className="settings-page">
      <div className="settings-tools">
        <button
          ref={helpToggleRef}
          type="button"
          className="button secondary settings-help-toggle"
          aria-expanded={helpOpen}
          aria-controls={helpOpen ? helpPanelId : undefined}
          onClick={() => setHelpOpen(open => !open)}
        >
          <BookOpen size={14} aria-hidden="true" />
          연결·설정 사용방법
        </button>
        <nav className="settings-quick-nav" aria-label="연결·설정 빠른 이동">
          {QUICK_NAV_LINKS.filter(([hash]) => hash !== '#settings-balance' || Boolean(balance)).map(([hash, label]) => (
            <Link
              key={hash}
              to={{ pathname: location.pathname, search: location.search, hash }}
              replace
              state={privateLinkState}
              onClick={() => handleQuickNavClick(hash)}
            >
              {label}
            </Link>
          ))}
        </nav>
      </div>

      {helpOpen && <SettingsHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

      <section className="settings-overview" aria-label="모의 계좌 연결">
        <div className="settings-task">
          <header className="settings-provider">
            <span className="settings-provider-icon"><Landmark size={20} aria-hidden="true" /></span>
            <strong>한국투자증권</strong>
            <Badge>모의 계좌</Badge>
          </header>
          <div className={`settings-summary ${summary.tone}`} role="status" aria-label={failure ? '연결 복구 안내' : '현재 연결 상태'}>
            <h2>{summary.title}</h2>
            <p id="settings-summary-detail">{summary.detail}</p>
          </div>
          {available && retrySeconds > 0 && <p id="settings-retry">{retrySeconds}초 후 다시 조회할 수 있습니다.</p>}
          <div className="settings-actions">
            {setupBlocked ? guideButton : checkButton}
            <button
              type="button"
              className={`button ${!available && !initialLoad ? 'primary' : 'secondary'}`}
              disabled={refreshState === 'pending'}
              aria-describedby="settings-refresh-effect"
              onClick={() => void refreshStatus()}
            >
              <RefreshCw size={15} aria-hidden="true" />
              로컬 서버 상태 새로고침
            </button>
            {setupBlocked ? checkButton : guideButton}
          </div>
          <p className="settings-hint" id="settings-refresh-effect">새로고침은 로컬 상태만 읽습니다. KIS 조회에 성공하면 전체 잔고가 갱신됩니다.</p>
          <p className="settings-feedback" role="status" aria-label="새로고침 결과">
            {refreshState === 'pending' && '서버 응답을 기다리고 있습니다.'}
            {refreshState === 'confirmed' && available && '로컬 서버 상태를 확인했습니다. 외부 KIS 호출 없음.'}
            {refreshState === 'unavailable' && !available && '로컬 서버 상태를 확인하지 못했습니다. 외부 KIS 호출 없음.'}
          </p>
        </div>

        <section className="settings-checks" aria-label="연결 점검">
          <h3>연결 점검</h3>
          <div className="settings-stages">
            <div role="group" aria-label="서버 필수 설정 상태">
              <span><Settings2 size={16} aria-hidden="true" />서버 키·계좌 설정</span>
              <Badge>{available ? injectionLabel : '서버 상태 확인 필요'}</Badge>
            </div>
            <div role="group" aria-label="KIS 인증 상태">
              <span><ShieldCheck size={16} aria-hidden="true" />KIS 인증</span>
              <Badge tone={available && authentication.phase === 'ready' ? 'teal' : 'neutral'}>{available ? authLabel : '서버 상태 확인 필요'}</Badge>
            </div>
            <div role="group" aria-label="모의 잔고 조회 상태">
              <span><Wallet size={16} aria-hidden="true" />잔고 조회</span>
              <Badge tone={currentBalance ? 'teal' : 'neutral'}>{!available ? '서버 상태 확인 필요' : loading ? '조회 중' : balanceLabel}</Badge>
            </div>
          </div>
          {available && loading && (
            <p className="settings-progress">
              {confirmedProgress
                ? (elapsed !== null
                  ? `확인한 페이지: ${connection.status.pages} · 경과 ${elapsed}초`
                  : `확인한 페이지: ${connection.status.pages} · 경과 미확인`)
                : '서버의 조회 진행 상태를 기다리고 있습니다.'}
            </p>
          )}
        </section>

        <div id="connection-guide" className="settings-guide" hidden={!showGuide}>
          <h3>모의 계좌 연결 방법</h3>
          <ol>
            <li>한국투자증권에서 모의투자 API를 신청하고 모의 전용 키와 계좌를 준비하세요.</li>
            <li>
              Infisical의 <code>dev /kis</code>에{' '}
              {available && missingSettings && missingFields.length > 0
                ? <>누락된 항목을 등록하세요. <code>{missingFields.join(', ')}</code>.</>
                : <>모의 계좌의 <code>KIS_APP_KEY</code>, <code>KIS_APP_SECRET</code>, <code>KIS_CANO</code>, <code>KIS_ACNT_PRDT_CD</code>를 등록하세요.</>}
              {' '}계좌번호는 앞 8자리, 상품코드는 2자리입니다.
            </li>
            <li>
              프로젝트 폴더에서 <code className="connection-command">npm run dev</code>로 서버를 다시 실행하세요. 로그인 오류가 있으면 터미널에서 Infisical에 다시 로그인하세요.
            </li>
          </ol>
          <div className="settings-guide-tools">
            <button type="button" className="button secondary small-button" onClick={() => void copyRunCommand()}>
              <Copy size={13} aria-hidden="true" />
              실행 명령 복사 (npm run dev)
            </button>
            {guideCopyFeedback && (
              <span className="settings-inline-live" role="status" aria-live="polite">{guideCopyFeedback}</span>
            )}
          </div>
          <p>비밀값은 Infisical에서만 관리하세요. 서버를 다시 실행한 뒤 로컬 서버 상태를 새로고침하세요.</p>
        </div>
      </section>

      <section id="settings-hud" className="settings-hud" aria-label="연결·운영 건전성 요약" tabIndex={-1}>
        <article className={`settings-hud-card tone-${tokenHudTone}`} aria-label="KIS 키·토큰 수명 카드">
          <div className="settings-hud-label">KIS 키 · 토큰 수명</div>
          <strong className="settings-hud-value">{tokenHudValue}</strong>
          {tokenRemainingPct !== null && (
            <div className="settings-meter-track" aria-hidden="true">
              <div className={`settings-meter-fill ${tokenHudTone === 'warn' ? 'warn' : 'safe'}`} style={{ width: `${tokenRemainingPct}%` }} />
            </div>
          )}
          <p className="settings-hud-sub">{tokenHudSub}</p>
        </article>

        <article className={`settings-hud-card tone-${balanceHudTone}`} aria-label="잔고 신선도·조회 상태 카드">
          <div className="settings-hud-label">잔고 신선도 · 조회 상태</div>
          <strong className="settings-hud-value">{balanceHudValue}</strong>
          {balanceFreshPct !== null && (
            <div className="settings-meter-track" aria-hidden="true">
              <div className={`settings-meter-fill ${balanceHudTone === 'warn' ? 'warn' : 'safe'}`} style={{ width: `${balanceFreshPct}%` }} />
            </div>
          )}
          <p className="settings-hud-sub">{balanceHudSub}</p>
        </article>

        <article className={`settings-hud-card tone-${realtimeHudTone}`} aria-label="실시간 WebSocket·주문 게이트 카드">
          <div className="settings-hud-label">실시간 WebSocket · 주문 게이트</div>
          <strong className="settings-hud-value">{realtimeHudValue}</strong>
          <p className="settings-hud-sub">{realtimeHudSub}</p>
        </article>

        <article className={`settings-hud-card tone-${riskHudTone}`} aria-label="공통 위험·긴급정지·불명 건수 카드">
          <div className="settings-hud-label">공통 위험 · 긴급정지 · 불명 건수</div>
          <strong className="settings-hud-value">{riskHudValue}</strong>
          <p className="settings-hud-sub">{riskHudSub}</p>
        </article>
      </section>

      {balance && (
        <div id="settings-balance" className="settings-anchor" tabIndex={-1}>
          <Panel
            title="모의 계좌 잔고"
            className="settings-balance"
            action={<Badge tone={currentBalance ? 'teal' : 'neutral'}>{currentBalance ? '조회 완료' : '이전 조회 잔고'}</Badge>}
          >
            <p className="settings-hint">
              조회 기준 (한국시간){' '}
              <time dateTime={parseIsoMs(connection.status.lastSuccessAt) !== null ? (connection.status.lastSuccessAt ?? undefined) : undefined}>
                {formatKstTime(connection.status.lastSuccessAt)}
              </time>
            </p>
            {kisCash?.isSettlementDeficit && (
              <div className="notice warning" role="status">
                D+2 정산예정금 음수({won(kisCash.settlementCash!)}원 · 미수·정산 부족) · 주문 가용 현금은 0원으로 제한되며 비중 산출을 보류합니다.
              </div>
            )}
            {kisCash?.hasSettlementCash ? (
              <dl className="settings-cash">
                <dt>D+2 정산예정금</dt>
                <dd className={kisCash.isSettlementDeficit ? 'down' : undefined}>
                  {won(kisCash.settlementCash!)}원
                  <small className="settings-summary-note">
                    예수금(D+0) {won(kisCash.depositCash)}원
                    {kisCash.nextDayCash !== undefined ? ` · D+1 ${won(kisCash.nextDayCash)}원` : ''}
                    {' · '}주문가용 {won(kisCash.tradableCash)}원
                  </small>
                </dd>
              </dl>
            ) : (
              <dl className="settings-cash">
                <dt>예수금</dt>
                <dd>{won(balance.cash)}원</dd>
              </dl>
            )}
            <dl className="settings-balance-summary" aria-label="모의 계좌 평가 요약">
              <div>
                <dt>총 평가자산</dt>
                <dd>
                  {portfolio && portfolio.total !== null
                    ? <>{`${won(portfolio.total)}원`}<small className="settings-summary-note">{kisCash?.hasSettlementCash ? 'D+2 정산+평가' : '예수금+평가'}</small></>
                    : '평가 불가'}
                </dd>
              </div>
              <div>
                <dt>주식·ETF 평가액</dt>
                <dd>{portfolio && portfolio.invested !== null ? `${won(portfolio.invested)}원` : '평가 불가'}</dd>
              </div>
              <div>
                <dt>보유 평가손익</dt>
                <dd className={portfolioProfit.tone}>{portfolioProfit.text}</dd>
              </div>
              <div>
                <dt>KIS 총평가액 (참고)</dt>
                <dd>{`${won(balance.totalEquity)}원`}<small className="settings-summary-note">API 기준</small></dd>
              </div>
            </dl>

            <div className="settings-allocation" aria-label="자산 배분 및 총평가액 비교">
              {canComputeAllocation && cashWeightPct !== null && investedWeightPct !== null ? (
                <>
                  <div className="settings-allocation-head">
                    <strong>현금 · 주식·ETF 배분</strong>
                    <span className="settings-allocation-legend">
                      <span><i className="settings-dot-cash" aria-hidden="true" />{kisCash?.hasSettlementCash ? 'D+2 정산금' : '예수금'} {cashWeightPct.toFixed(1)}%</span>
                      <span><i className="settings-dot-invested" aria-hidden="true" />주식·ETF {investedWeightPct.toFixed(1)}%</span>
                    </span>
                  </div>
                  <div
                    className="settings-allocation-bar"
                    role="img"
                    aria-label={`${kisCash?.hasSettlementCash ? 'D+2 정산금' : '예수금'} ${cashWeightPct.toFixed(1)}%, 주식·ETF ${investedWeightPct.toFixed(1)}%`}
                  >
                    <div className="settings-allocation-cash" style={{ width: `${cashWeightPct}%` }} />
                    <div className="settings-allocation-invested" style={{ width: `${investedWeightPct}%` }} />
                  </div>
                </>
              ) : (
                <p className="settings-allocation-unavailable">
                  {portfolio && portfolio.unpriced > 0
                    ? '일부 종목 현재가 미확인으로 비중 산출 불가'
                    : kisCash?.isSettlementDeficit
                      ? 'D+2 정산 부족(음수 현금)으로 비중 산출 불가'
                      : '총 평가자산이 0원 이하로 비중 산출 불가'}
                </p>
              )}
              <p className="settings-equity-diff">
                {equityDifference === null
                  ? '화면 산출 총평가자산 미산출로 KIS 참고 총평가액 비교 불가'
                  : equityDifference === 0
                    ? '화면 총평가자산과 KIS 참고 총평가액 일치 (차이 0원)'
                    : equityDifference > 0
                      ? `화면 총평가자산 vs KIS 참고 총평가액 차이 +${won(equityDifference)}원`
                      : `화면 총평가자산 vs KIS 참고 총평가액 차이 ${won(equityDifference)}원`}
              </p>
            </div>

            {balance.positions.length ? (
              <>
                <div className="settings-holdings-head">
                  <h3>보유 종목 <span>{balance.positions.length}개</span></h3>
                  <span className="settings-holdings-count">
                    {holdingFilterActive
                      ? `전체 ${balance.positions.length}개 중 ${filteredHoldings.length}개 표시`
                      : `총 ${balance.positions.length}종목`}
                  </span>
                </div>

                <div className="settings-holdings-toolbar" aria-label="보유 종목 다차원 탐색">
                  <label className="settings-search-box">
                    <Search size={14} aria-hidden="true" />
                    <input
                      type="search"
                      name="holding-search"
                      aria-label="보유 종목 검색"
                      placeholder="종목명 또는 코드 검색"
                      value={privateState.holdingSearch}
                      onChange={event => updatePrivateState({ holdingSearch: event.target.value })}
                    />
                  </label>

                  <div className="settings-chip-group" role="group" aria-label="보유 종목 상태 필터">
                    {HOLDING_FILTER_OPTIONS.map(option => {
                      const active = privateState.holdingFilter === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          className={`settings-chip ${active ? 'active' : ''}`}
                          aria-pressed={active}
                          onClick={() => updatePrivateState({ holdingFilter: option.id })}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>

                  <div className="settings-sort-row">
                    <label className="settings-sort-label">
                      <span>정렬</span>
                      <select
                        aria-label="보유 종목 정렬"
                        value={privateState.holdingSort}
                        onChange={event => updatePrivateState({ holdingSort: event.target.value as HoldingSort })}
                      >
                        {HOLDING_SORT_OPTIONS.map(option => (
                          <option key={option.id} value={option.id}>{option.label}</option>
                        ))}
                      </select>
                    </label>
                    {holdingFilterActive && (
                      <button type="button" className="button secondary small-button" onClick={resetHoldingFilters}>
                        필터 초기화
                      </button>
                    )}
                  </div>
                </div>

                {filteredHoldings.length > 0 ? (
                  <ul className="settings-holdings">
                    {filteredHoldings.map(item => {
                      const p = item.position;
                      const posProfit = formatProfit(item.evalProfit);
                      const posReturn = formatReturnRate(item.returnRate);
                      return (
                        <li key={p.code}>
                          <div className="settings-stock">
                            <strong>{p.name}</strong>
                            <small>{p.code}</small>
                            {item.lockedQty !== null && item.lockedQty > 0 && (
                              <span className="settings-lock-badge">
                                주문잠금 {item.lockedQty.toLocaleString('ko-KR')}주
                              </span>
                            )}
                            {item.sellableInvalid && (
                              <span className="settings-lock-badge">
                                주문가능 미확인
                              </span>
                            )}
                            <Link className="text-link settings-stock-link" to={'/paper?code=' + encodeURIComponent(p.code)}>
                              모의 매매 ↗
                            </Link>
                          </div>
                          <dl>
                            <div><dt>보유 수량</dt><dd>{p.qty.toLocaleString('ko-KR')}주</dd></div>
                            <div><dt>평균 매입가</dt><dd>{`${p.average.toLocaleString('ko-KR', { maximumFractionDigits: 20 })}원`}</dd></div>
                            <div><dt>현재가</dt><dd>{p.price === null ? '평가 불가' : `${won(p.price)}원`}</dd></div>
                            <div><dt>매입금액</dt><dd>{`${won(item.costBasis)}원`}</dd></div>
                            <div><dt>평가액</dt><dd>{item.evalValue !== null ? `${won(item.evalValue)}원` : '평가 불가'}</dd></div>
                            <div><dt>평가손익</dt><dd className={posProfit.tone}>{posProfit.text}</dd></div>
                            <div>
                              <dt>수익률</dt>
                              <dd className={posReturn.tone ? `settings-return-${posReturn.tone}` : undefined}>
                                {posReturn.text}
                              </dd>
                            </div>
                            <div>
                              <dt>자산 비중</dt>
                              <dd>{item.weight !== null ? `${item.weight.toFixed(1)}%` : '산출 불가'}</dd>
                            </div>
                            {p.sellable !== undefined && (
                              <div>
                                <dt>주문가능 수량</dt>
                                <dd>{item.sellableValid ? `${p.sellable.toLocaleString('ko-KR')}주` : '미확인'}</dd>
                              </div>
                            )}
                          </dl>
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <div className="settings-filter-empty" role="status">
                    <p>조건에 맞는 보유 종목이 없습니다. (보유 종목 {balance.positions.length}개 중 0개 일치)</p>
                    <button type="button" className="button secondary small-button" onClick={resetHoldingFilters}>
                      필터 초기화
                    </button>
                  </div>
                )}
              </>
            ) : (
              <p className="settings-no-holdings">{currentBalance ? '보유 종목 없음' : '이전 조회 시 보유 종목 없음'}</p>
            )}

            <div className="settings-balance-links">
              <Link className="text-link" to="/portfolio">포트폴리오 상세 ↗</Link>
              <Link className="text-link" to="/paper">KIS 주문 대조 ↗</Link>
            </div>
          </Panel>
        </div>
      )}

      <div id="settings-events" className="settings-anchor" tabIndex={-1}>
        <Panel
          title="최근 KIS 연결·인증 이력 및 로컬 진단 백업"
          className="settings-events-panel"
          action={<Link className="text-link" to="/alerts?env=kis-paper">알림·이벤트 전체 추적 ↗</Link>}
        >
          <div className="settings-events-controls">
            <div className="settings-chip-group" role="group" aria-label="연결 이력 필터">
              {EVENT_FILTER_OPTIONS.map(option => {
                const active = privateState.eventFilter === option.id;
                return (
                  <button
                    key={option.id}
                    type="button"
                    className={`settings-chip ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    onClick={() => updatePrivateState({ eventFilter: option.id })}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            <div className="settings-export-actions" aria-label="로컬 진단 백업">
              <button type="button" className="button secondary small-button" onClick={exportDiagnosticJson}>
                <Download size={13} aria-hidden="true" />
                진단 JSON 다운로드
              </button>
              <button
                type="button"
                className="button secondary small-button"
                disabled={!balance || balance.positions.length === 0}
                onClick={exportHoldingsCsv}
              >
                <Download size={13} aria-hidden="true" />
                보유종목 CSV 다운로드
              </button>
              <button type="button" className="button secondary small-button" onClick={() => void copyMarkdownSummary()}>
                <Copy size={13} aria-hidden="true" />
                Markdown 요약 복사
              </button>
            </div>
          </div>

          {diagnosticFeedback && (
            <p className="settings-live-note" role="status" aria-live="polite">
              <Check size={13} aria-hidden="true" />
              {diagnosticFeedback}
            </p>
          )}

          {!available ? (
            <p className="settings-events-empty" role="status">
              로컬 서버에 연결되지 않아 최근 KIS 연결·인증 이력을 확인할 수 없습니다. 서버 연결 후 상태를 새로고침하세요.
            </p>
          ) : kisConnectionEvents.length === 0 ? (
            <p className="settings-events-empty">기록된 KIS 연결·인증 이력이 아직 없습니다.</p>
          ) : visibleEvents.length === 0 ? (
            <div className="settings-filter-empty" role="status">
              <p>선택한 필터에 해당하는 KIS 연결·인증 이력이 없습니다. (전체 {kisConnectionEvents.length}건)</p>
              <button
                type="button"
                className="button secondary small-button"
                onClick={() => updatePrivateState({ eventFilter: 'all' })}
              >
                이력 필터 초기화
              </button>
            </div>
          ) : (
            <>
              <p className="settings-events-meta">
                관련 이력 {filteredEvents.length}건 중 최근 {visibleEvents.length}건 표시 (최대 {SETTINGS_EVENTS_LIMIT}건)
              </p>
              <ul className="settings-events-list" aria-label="최근 KIS 연결·인증 이력 목록">
                {visibleEvents.map(event => {
                  const envKey = event.environment ?? 'unknown';
                  return (
                    <li key={event.id} className={`settings-event-item level-${event.level}`}>
                      <div className="settings-event-head">
                        <span className={`settings-event-level level-${event.level}`}>
                          {EVENT_LEVEL_LABELS[event.level]}
                        </span>
                        <span className="settings-event-env">{EVENT_ENV_LABELS[envKey]}</span>
                        {event.target === 'settings' && <span className="settings-event-target">연결·설정</span>}
                        <strong className="settings-event-title">{event.title}</strong>
                        <time dateTime={parseIsoMs(event.time) !== null ? event.time : undefined}>
                          {formatKstTime(event.time)}
                        </time>
                      </div>
                      <p className="settings-event-detail">{event.detail}</p>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </Panel>
      </div>

      <div id="settings-hub" className="settings-anchor" tabIndex={-1}>
        <Panel title="워크스페이스 연결·운영 설정 현황" className="settings-hub">
          <div className="settings-hub-grid">
            <section className="settings-hub-card" aria-label="KIS 실시간 및 토큰 상태">
              <h3>KIS 실시간 · 인증 유효성</h3>
              <dl className="settings-hub-list">
                <div><dt>토큰 상태</dt><dd>{available ? authLabel : '서버 상태 확인 필요'}</dd></div>
                <div><dt>토큰 재확인 기한</dt><dd>{available ? formatKstTime(authentication.validUntil) : '미확인'}</dd></div>
                <div><dt>실시간 WebSocket</dt><dd>{realtimePhaseLabel}</dd></div>
                <div><dt>구독 종목 / 주문 허용</dt><dd>{hubRealtimeOrderStatus}</dd></div>
              </dl>
              <div className="settings-hub-links">
                <Link className="text-link" to="/paper">KIS 모의 매매 · 실시간 대조 ↗</Link>
              </div>
            </section>
            <section className="settings-hub-card" aria-label="공통 주문 및 위험 한도 현황">
              <h3>공통 주문 · 위험 한도</h3>
              <dl className="settings-hub-list">
                <div><dt>신규 주문 제어</dt><dd>{!available ? '상태 미확인' : state.risk.halted ? '긴급정지 켜짐 (신규 주문 정지)' : '긴급정지 꺼짐 (정상)'}</dd></div>
                <div><dt>1회 주문 / 종목별 한도</dt><dd>{available ? `${won(state.risk.maxOrder)}원 / ${won(state.risk.maxPosition)}원` : '미확인'}</dd></div>
                <div><dt>공통 일일 손실 한도</dt><dd>{available ? `${won(state.risk.dailyLoss)}원` : '미확인'}</dd></div>
                <div>
                  <dt>KIS 수동 주문 상한 / 불명 건수</dt>
                  <dd>
                    {available
                      ? `1회 ${state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY}주 · ${paperRisk ? `불명·전송 중 ${paperRisk.unresolvedCount}건` : '불명·전송 중 미확인'}`
                      : '미확인'}
                  </dd>
                </div>
              </dl>
              <div className="settings-hub-links">
                <Link className="text-link" to="/settings/trading/general">일반 한도·수량 설정 ↗</Link>
                <Link className="text-link" to="/risk">위험관리·긴급정지 ↗</Link>
              </div>
            </section>
            <section className="settings-hub-card" aria-label="전략 계약 및 데이터 운영 현황">
              <h3>전략 계약 · 데이터 운영</h3>
              <dl className="settings-hub-list">
                <div><dt>KIS 모의 전략</dt><dd>{available ? `저장 ${kisStrategies.length}개 · 실행 중 ${kisStrategies.filter(s => s.active).length}개` : '미확인'}</dd></div>
                <div><dt>로컬 DEMO 전략</dt><dd>{available ? `저장 ${demoStrategies.length}개 · 실행 중 ${demoStrategies.filter(s => s.active).length}개` : '미확인'}</dd></div>
                <div><dt>당일 KIS 주문 대조</dt><dd>{hubOrdersReconcileText}</dd></div>
              </dl>
              <div className="settings-hub-links">
                <Link className="text-link" to="/settings/trading">매매 설정 · 전용 계약 ↗</Link>
                <Link className="text-link" to="/strategies?environment=kis-paper">KIS 전략 스튜디오 ↗</Link>
                <Link className="text-link" to="/data">데이터 상태 · 동기화 ↗</Link>
              </div>
            </section>
          </div>
        </Panel>
      </div>

      <details id="settings-technical" ref={technicalDetailsRef} className="settings-technical">
        <summary><Server size={17} aria-hidden="true" />서버·인증 상세 정보<ChevronDown size={16} aria-hidden="true" /></summary>
        <div className="settings-technical-body">
          <div>
            <h3>실행 서버</h3>
            <dl className="settings-server" aria-label="실행 서버 식별">
              <dt>모의 API</dt><dd><code>openapivts.koreainvestment.com</code></dd>
              <dt>비밀정보 경로</dt><dd>Infisical · dev /kis</dd>
              <dt>자동 주입·공시 경로</dt><dd>Universal Auth (.secrets/infisical-dev.json) · 공시 dev /stock</dd>
              <dt>서버 시작 (한국시간)</dt><dd>{server ? formatKstTime(server.startedAt) : '미확인'}</dd>
              <dt>서버 가동 경과</dt><dd>{serverUptimeText}</dd>
              <dt>인스턴스</dt><dd>{server?.instanceId.slice(0, 8) ?? '미확인'}</dd>
              <dt>상태 리비전</dt><dd>{available ? `#${state.revision}` : '미확인'}</dd>
            </dl>
            <p>필수 값과 계좌 형식만 검사합니다. 주입 출처 미확인. 키를 바꾸면 서버를 다시 실행하세요.</p>
          </div>
          <div>
            <h3>마지막 관측 기록 (한국시간)</h3>
            <dl className="settings-server">
              <dt>토큰 발급</dt><dd>{snapshotState === 'unobserved' ? '미확인' : formatKstTime(authentication.lastSuccessAt)}</dd>
              <dt>토큰 재확인</dt><dd>{snapshotState === 'unobserved' ? '미확인' : formatKstTime(authentication.validUntil)}</dd>
              <dt>잔고 전체 조회</dt><dd>{snapshotState === 'unobserved' ? '미확인' : formatKstTime(connection.status.lastSuccessAt)}</dd>
              <dt>확인한 페이지</dt>
              <dd>
                {available
                  ? connection.status.pages
                  : snapshotState === 'stale-offline'
                    ? `${connection.status.pages} (이전 관측값 · 최신 미확인)`
                    : '미확인'}
              </dd>
              <dt>최근 잔고 관측</dt><dd>{snapshotState === 'unobserved' ? '미확인' : formatKstTime(connection.status.observedAt)}</dd>
              <dt>잔고 신선도·제한시간</dt>
              <dd>
                {snapshotState === 'unobserved'
                  ? '미확인'
                  : `60초 유효 · 조회 제한 ${connection.balanceSeconds ?? 120}초`}
              </dd>
              <dt>실시간 시세 유효 창</dt>
              <dd>
                {snapshotState === 'unobserved'
                  ? '미확인'
                  : `${quoteSeconds}초 (serverNow 단조 시계 기준)`}
              </dd>
            </dl>
            {available && connection.status.error && !loading && <p>{connection.status.error}</p>}
            {failure && failure.message !== connection.status.error && <p>{failure.message}</p>}
            <p>이 화면은 KIS 모의 계좌만 조회합니다. 로컬 데모 잔고와 별개이며 실전 전환은 지원하지 않습니다.</p>
          </div>
          <div className="settings-security-boundary" aria-label="보안 경계 점검표">
            <h3>보안 경계 점검표</h3>
            <ul className="settings-boundary-list">
              <li>비밀 입력 폼 0개 · 브라우저 DOM 및 API 응답에 키·시크릿·계좌번호 미노출</li>
              <li>실전 계좌 전환 차단 · 모의(VTS) 도메인 고정</li>
              <li><code>.secrets/**</code>·<code>.local/**</code> 개발 서버 HTTP 노출 차단</li>
              <li>로컬 진단 JSON·CSV·Markdown 내보내기 비밀값 0바이트 · 서버 쓰기 0건</li>
            </ul>
          </div>
        </div>
      </details>
    </div>
  );
}
