import { RealtimeStatus } from '../components/RealtimeStatus';
import { RiskHelpPanel } from '../components/RiskHelpPanel';
import { JournalHelpPanel } from '../components/JournalHelpPanel';
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import './Settings.css';
import './Risk.css';
import './Alerts.css';
import './Journal.css';
import { BookOpen, Check, ChevronDown, Copy, Download, Landmark, RefreshCw, Server, Settings2, ShieldCheck, Square, Wallet } from 'lucide-react';
import { useWorkbench } from '../context';
import { Badge, Empty, Panel } from '../components/ui';
import { equity, won, type ConnectionFailure, type Event as WorkspaceEvent, type Journal as JournalEntry } from '../../shared/model';
import { DEFAULT_PAPER_MAX_QTY } from '../../shared/contracts';
import { portfolioValue } from '../../shared/portfolio';
import { authenticationStatus } from '../../shared/status';

type RiskExposureFilter = 'all' | 'warning' | 'reserved' | 'safe';
type RiskExposureSort = 'default' | 'used-desc' | 'room-asc' | 'held-desc' | 'pending-desc';
type RiskEventFilter = 'all' | 'halt' | 'block' | 'limit';
type RiskMorningStatus = 'idle' | 'loading' | 'loaded' | 'error';

interface RiskMorningReportSummary {
  id: string;
  day: string;
  dailyLoss: number;
  equity: number | null;
  approvedAt: string | null;
}

interface RiskMorningRunSummary {
  armed: boolean;
  buyId: string | null;
}

interface RiskMorningSignalSummary {
  at: string | null;
  outcome: string;
}

interface RiskMorningPayload {
  report: RiskMorningReportSummary | null;
  run: RiskMorningRunSummary | null;
  stoppedFlag: boolean;
  signals: RiskMorningSignalSummary[];
}

const RISK_EVENT_TITLES = [
  '위험 한도 변경',
  '신규 주문 긴급정지',
  '신규 주문 허용',
  '위험관리 요청 차단',
  '주문 요청 차단',
  '전략 주문 차단',
  'KIS 주문 요청 차단',
  'KIS 주문 대조 실패',
  'KIS 불명 복구 조회 차단',
  'KIS 불명 복구 확인 차단',
  'KIS 정정·취소 요청 차단',
  'KIS 한정 취소 요청 차단',
] as const;

const RISK_EXPOSURE_FILTERS: { id: RiskExposureFilter; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'warning', label: '주의·한도 도달' },
  { id: 'reserved', label: '매수 예약 있음' },
  { id: 'safe', label: '여유' },
];

const RISK_EXPOSURE_SORTS: { id: RiskExposureSort; label: string }[] = [
  { id: 'default', label: '기본 순서' },
  { id: 'used-desc', label: '사용량 높은 순' },
  { id: 'room-asc', label: '추가 매수 여유 적은 순' },
  { id: 'held-desc', label: '보유 평가액 높은 순' },
  { id: 'pending-desc', label: '매수 예약액 높은 순' },
];

const RISK_EVENT_FILTERS: { id: RiskEventFilter; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'halt', label: '정지·재개' },
  { id: 'block', label: '주문·전략 차단' },
  { id: 'limit', label: '한도 변경' },
];

const RISK_EVENT_LEVEL_LABEL: Record<WorkspaceEvent['level'], string> = {
  info: '안내',
  warning: '주의',
  error: '오류',
};

const RISK_EVENT_ENV_LABEL: Record<'demo' | 'kis-paper' | 'shared', string> = {
  demo: 'DEMO',
  'kis-paper': 'KIS 모의',
  shared: '공통 위험',
};

/** 위험도 구간(0~79% / 80~99% / 100%+)과 반올림 표시 퍼센트가 충돌하지 않도록 내림 정규화한다. */
function formatRiskPct(ratio: number): number {
  if (ratio <= 0) return 0;
  if (ratio >= 1) return Math.max(100, Math.floor(ratio * 100));
  if (ratio >= 0.8) return Math.min(99, Math.max(80, Math.floor(ratio * 100)));
  return Math.min(79, Math.max(0, Math.floor(ratio * 100)));
}

/** 서버 시각(epoch ms)을 서버 `seoulDay` 계약과 동일한 KST YYYY-MM-DD 문자열로 변환한다. */
function riskSeoulDay(nowMs: number, fallbackDay?: string): string {
  if (Number.isFinite(nowMs) && nowMs > 0) {
    return new Date(nowMs + 9 * 3_600_000).toISOString().slice(0, 10);
  }
  if (fallbackDay && /^\d{8}$/.test(fallbackDay)) {
    return `${fallbackDay.slice(0, 4)}-${fallbackDay.slice(4, 6)}-${fallbackDay.slice(6, 8)}`;
  }
  return '';
}

/** 정렬 시 null(미확인·산출 불가) 항목을 항상 뒤로 배치하는 비교 함수. */
function compareRiskNullable(a: number | null, b: number | null, dir: 'desc' | 'asc'): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return dir === 'desc' ? b - a : a - b;
}

/** 위험관리 이벤트 제목을 분류 필터 범주로 매핑한다. */
function classifyRiskEvent(title: string): Exclude<RiskEventFilter, 'all'> {
  if (title === '신규 주문 긴급정지' || title === '신규 주문 허용') return 'halt';
  if (title === '위험 한도 변경') return 'limit';
  return 'block';
}

export function Risk() {
  const { state, status, server, serverNow, act, busy, available, connection, paperRisk } = useWorkbench();
  const [params, setParams] = useSearchParams();
  const demo = params.get('env') !== 'kis';
  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const [exposureQuery, setExposureQuery] = useState('');
  const [exposureFilter, setExposureFilter] = useState<RiskExposureFilter>('all');
  const [exposureSort, setExposureSort] = useState<RiskExposureSort>('default');
  const exposureSearchRef = useRef<HTMLInputElement>(null);
  const [eventFilter, setEventFilter] = useState<RiskEventFilter>('all');
  const [morningStatus, setMorningStatus] = useState<RiskMorningStatus>('idle');
  const [morningData, setMorningData] = useState<RiskMorningPayload | null>(null);

  useEffect(() => {
    if (demo || !available) {
      setMorningStatus('idle');
      setMorningData(null);
      return;
    }
    const controller = new AbortController();
    setMorningStatus('loading');
    void fetch('/api/morning', { signal: controller.signal })
      .then(async res => {
        if (!res.ok) throw new Error('morning_http_error');
        const data: unknown = await res.json();
        if (!data || typeof data !== 'object') throw new Error('morning_invalid_payload');
        const obj = data as {
          report?: unknown;
          run?: unknown;
          stopped?: unknown;
          signals?: unknown;
        };
        let parsedReport: RiskMorningReportSummary | null = null;
        if (obj.report && typeof obj.report === 'object') {
          const r = obj.report as {
            id?: unknown;
            day?: unknown;
            dailyLoss?: unknown;
            equity?: unknown;
            approvedAt?: unknown;
          };
          if (
            typeof r.id === 'string'
            && r.id.length > 0
            && typeof r.day === 'string'
            && typeof r.dailyLoss === 'number'
            && Number.isFinite(r.dailyLoss)
            && r.dailyLoss > 0
          ) {
            parsedReport = {
              id: r.id,
              day: r.day,
              dailyLoss: r.dailyLoss,
              equity: typeof r.equity === 'number' && Number.isFinite(r.equity) ? r.equity : null,
              approvedAt: typeof r.approvedAt === 'string' && r.approvedAt.trim() !== '' ? r.approvedAt : null,
            };
          }
        }
        let parsedRun: RiskMorningRunSummary | null = null;
        if (obj.run && typeof obj.run === 'object') {
          const run = obj.run as { armed?: unknown; buyId?: unknown };
          parsedRun = {
            armed: Boolean(run.armed),
            buyId: typeof run.buyId === 'string' ? run.buyId : null,
          };
        }
        const parsedSignals: RiskMorningSignalSummary[] = Array.isArray(obj.signals)
          ? obj.signals
            .filter((item): item is { at?: unknown; outcome?: unknown } => Boolean(item && typeof item === 'object'))
            .filter(item => typeof item.outcome === 'string')
            .map(item => ({
              at: typeof item.at === 'string' ? item.at : null,
              outcome: item.outcome as string,
            }))
          : [];
        return {
          report: parsedReport,
          run: parsedRun,
          stoppedFlag: obj.stopped === true,
          signals: parsedSignals,
        } satisfies RiskMorningPayload;
      })
      .then(parsed => {
        if (!controller.signal.aborted) {
          setMorningData(parsed);
          setMorningStatus('loaded');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setMorningData(null);
          setMorningStatus('error');
        }
      });
    return () => controller.abort();
  }, [demo, available, server?.instanceId, paperRisk?.day, status.observedAt, connection.status.observedAt, state.events.length]);

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function clearExposureFilters() {
    setExposureQuery('');
    setExposureFilter('all');
    setExposureSort('default');
    exposureSearchRef.current?.focus();
  }

  function selectEnvironment(nextDemo: boolean) {
    if (nextDemo === demo) return;
    setExposureQuery('');
    setExposureFilter('all');
    setExposureSort('default');
    const next = new URLSearchParams(params);
    if (nextDemo) next.delete('env');
    else next.set('env', 'kis');
    setParams(next);
  }

  const ordersAge = paperRisk?.orders ? serverNow - Date.parse(paperRisk.orders.observedAt) : Infinity;
  const currentOrders = ordersAge >= 0 && ordersAge < 60_000;
  const currentBalance = connection.connected && connection.status.complete && Boolean(connection.balance);
  const known = available && (demo || (currentBalance && currentOrders && paperRisk?.unresolvedCount === 0));
  const positions = demo
    ? state.positions.map(p => ({ ...p, price: state.instruments.find(s => s.code === p.code)?.price ?? p.average }))
    : connection.balance?.positions ?? [];
  const orders = demo
    ? state.orders.filter(o => o.status === 'pending').map(o => ({ ...o, remaining: o.qty, cancelled: false }))
    : paperRisk?.orders?.rows ?? [];
  const codes = [...new Set([...positions.map(p => p.code), ...orders.filter(o => !o.cancelled && o.remaining > 0).map(o => o.code)])];
  const baseline = demo ? state.startingEquity : paperRisk?.baselineEquity;
  const currentEquity = demo ? equity(state) : connection.balance?.totalEquity;
  const loss = baseline != null && currentEquity != null ? Math.max(0, baseline - currentEquity) : null;
  const currentSeoulDay = riskSeoulDay(serverNow, paperRisk?.day);
  const morningReport = morningStatus === 'loaded' ? morningData?.report ?? null : null;
  const morningRun = morningStatus === 'loaded' ? morningData?.run ?? null : null;
  const morningActive = !demo
    && available
    && morningStatus === 'loaded'
    && morningReport !== null
    && morningReport.day === currentSeoulDay
    && Boolean(morningReport.approvedAt)
    && Boolean(morningRun?.armed)
    && morningRun?.buyId === morningReport.id;
  const morningSyncNote = !demo && available
    ? morningStatus === 'loading'
      ? '장전 상태 확인 중'
      : morningStatus === 'error'
        ? '장전 상태 미확인 (조회 실패)'
        : ''
    : '';
  const effectiveDailyLoss = morningActive ? Math.min(state.risk.dailyLoss, morningReport.dailyLoss) : state.risk.dailyLoss;
  const morningBaseline = morningActive ? (morningReport.equity ?? baseline) : null;
  const morningLoss = morningActive && morningBaseline != null && currentEquity != null
    ? Math.max(0, morningBaseline - currentEquity)
    : null;
  const morningOnlyBaseline = morningActive && baseline == null && morningLoss !== null;
  const morningLatchedStop = morningActive && Boolean(
    morningData?.stoppedFlag
    || morningData?.signals.some(sig => {
      if (!sig.outcome.includes('손실 한도로 새 매수를 중단')) return false;
      if (!sig.at) return true;
      const atMs = Date.parse(sig.at);
      return !Number.isFinite(atMs) || !currentSeoulDay || riskSeoulDay(atMs) === currentSeoulDay;
    }),
  );
  const commonLossBlocked = loss !== null && loss >= state.risk.dailyLoss;
  const morningLossBlocked = morningActive && morningLoss !== null && morningLoss >= effectiveDailyLoss;
  const loading = status.phase === 'loading';
  const unavailableValue = loading ? '확인 중' : '미확인';
  const halted = state.risk.halted;
  const [halting, setHalting] = useState(false);
  const unresolved = paperRisk?.unresolvedCount ?? 0;
  const resumeBlocked = halted && (!paperRisk || unresolved > 0);
  const changes = state.events
    .filter(e => (RISK_EVENT_TITLES as readonly string[]).includes(e.title))
    .slice(0, 10);
  const visibleChanges = eventFilter === 'all'
    ? changes
    : changes.filter(e => classifyRiskEvent(e.title) === eventFilter);
  const balanceReason = {
    disconnected: 'KIS 잔고 미연결', loading: 'KIS 잔고 조회 중', ready: 'KIS 전체 잔고 미확인',
    stale: 'KIS 잔고 확인 기한 경과', partial: 'KIS 잔고 일부만 수신', error: 'KIS 잔고 조회 실패',
  }[connection.status.phase];
  const kisGateBalanceStatus = currentBalance ? '정상' : {
    disconnected: '미연결', loading: '조회 중', ready: '전체 미확인',
    stale: '기한 경과', partial: '부분 수신', error: '조회 실패',
  }[connection.status.phase];
  const money = (amount: number) => available ? won(amount) + '원' : unavailableValue;
  const time = (at: string | null | undefined) => at ? new Date(at).toLocaleString('ko-KR') : '미확인';
  const effectiveLimitNote = morningActive
    ? `실효 한도 ${won(effectiveDailyLoss)}원 · 공통 ${won(state.risk.dailyLoss)}원 / 장전 계획 ${won(morningReport.dailyLoss)}원`
    : '';
  const morningStandaloneSuffix = morningOnlyBaseline ? ' · 일반 주문 기준은 첫 주문 전 대기' : '';

  // 손실 한도 소진율 게이지 계산 (공통 한도 + KIS 장전 운용 계획 실효 한도·당일 래치·조회 상태 반영)
  const lossGauge = (() => {
    if (morningActive) {
      if (loss === null && morningLoss === null) {
        return {
          pct: 0,
          tone: 'neutral' as const,
          label: morningLatchedStop ? '장전 당일 손실 정지 유지 (신규 매수 차단)' : '기준 대기',
          summary: morningLatchedStop
            ? `장전 당일 손실 정지 유지 (신규 매수 차단) · ${effectiveLimitNote}`
            : `첫 주문 검증 전 (손실 기준 미설정) · ${effectiveLimitNote}`,
        };
      }
      if (commonLossBlocked) {
        const pct = state.risk.dailyLoss > 0 ? formatRiskPct(loss! / state.risk.dailyLoss) : 100;
        return {
          pct: 100,
          tone: 'danger' as const,
          label: '한도 도달 차단',
          summary: `소진율 ${pct}% · 잔여 허용 0원 · ${effectiveLimitNote}`,
        };
      }
      if (morningLatchedStop) {
        const currentMorningPct = morningLoss !== null && effectiveDailyLoss > 0
          ? formatRiskPct(morningLoss / effectiveDailyLoss)
          : 100;
        return {
          pct: 100,
          tone: 'danger' as const,
          label: '장전 당일 손실 정지 유지 (신규 매수 차단)',
          summary: `${morningOnlyBaseline ? '장전 기준 ' : '장전 '}현재 소진율 ${currentMorningPct}% · 장전 당일 손실 정지 유지 (신규 매수 차단) · ${effectiveLimitNote}${morningStandaloneSuffix}`,
        };
      }
      if (morningLossBlocked) {
        const pct = effectiveDailyLoss > 0 ? formatRiskPct(morningLoss! / effectiveDailyLoss) : 100;
        return {
          pct: 100,
          tone: 'danger' as const,
          label: '한도 도달 차단 (장전 매수)',
          summary: `${morningOnlyBaseline ? '장전 기준 ' : '장전 '}소진율 ${pct}% · 잔여 허용 0원 · ${effectiveLimitNote}${morningStandaloneSuffix}`,
        };
      }
      const commonRatio = loss !== null && state.risk.dailyLoss > 0 ? loss / state.risk.dailyLoss : -1;
      const morningRatio = morningLoss !== null && effectiveDailyLoss > 0 ? morningLoss / effectiveDailyLoss : -1;
      const useMorning = morningRatio >= commonRatio;
      const activeRatio = useMorning ? morningRatio : commonRatio;
      const activePct = activeRatio < 0 ? 0 : formatRiskPct(activeRatio);
      const activeRoom = useMorning
        ? Math.max(0, effectiveDailyLoss - morningLoss!)
        : Math.max(0, state.risk.dailyLoss - loss!);
      const isWarn = activeRatio >= 0.8;
      return {
        pct: Math.min(100, activePct),
        tone: isWarn ? ('warn' as const) : ('safe' as const),
        label: isWarn ? '주의 (80% 이상)' : '안전 범위',
        summary: `${morningOnlyBaseline || useMorning ? '장전 기준 ' : ''}소진율 ${activePct}% · 잔여 허용 ${won(activeRoom)}원 · ${effectiveLimitNote}${morningStandaloneSuffix}`,
      };
    }

    const syncSuffix = morningSyncNote ? ` · ${morningSyncNote}` : '';
    if (loss === null) {
      return {
        pct: 0,
        tone: 'neutral' as const,
        label: morningSyncNote ? morningSyncNote : '기준 대기',
        summary: `첫 주문 검증 전 (손실 기준 미설정) · 한도 ${won(state.risk.dailyLoss)}원 대기${syncSuffix}`,
      };
    }
    if (state.risk.dailyLoss <= 0) {
      return {
        pct: 100,
        tone: 'danger' as const,
        label: '한도 도달 차단',
        summary: `손실 한도 산출 불가 · 잔여 허용 0원${syncSuffix}`,
      };
    }
    const ratio = loss / state.risk.dailyLoss;
    const pct = formatRiskPct(ratio);
    const room = Math.max(0, state.risk.dailyLoss - loss);
    if (loss >= state.risk.dailyLoss) {
      return {
        pct: 100,
        tone: 'danger' as const,
        label: '한도 도달 차단',
        summary: `소진율 ${Math.min(100, pct)}% · 잔여 허용 ${won(room)}원${syncSuffix}`,
      };
    }
    if (ratio >= 0.8) {
      return {
        pct,
        tone: 'warn' as const,
        label: '주의 (80% 이상)',
        summary: `소진율 ${pct}% · 잔여 허용 ${won(room)}원${syncSuffix}`,
      };
    }
    return {
      pct,
      tone: 'safe' as const,
      label: '안전 범위',
      summary: `소진율 ${pct}% · 잔여 허용 ${won(room)}원${syncSuffix}`,
    };
  })();

  // 카드 1 기준 자산 · 현재 평가자산 문구
  const hubBaselineSummary = !known
    ? `사용량 ${unavailableValue}`
    : morningOnlyBaseline
      ? `장전 기준 ${money(morningBaseline!)} · 현재 ${currentEquity == null ? '미확인' : money(currentEquity)} (일반 주문 기준은 첫 주문 전 대기)`
      : morningActive && morningBaseline != null && baseline != null && morningBaseline !== baseline
        ? `공통 기준 ${money(baseline)} · 장전 기준 ${money(morningBaseline)} · 현재 ${currentEquity == null ? '미확인' : money(currentEquity)}`
        : `기준 ${baseline == null ? '미설정' : money(baseline)} · 현재 ${currentEquity == null ? '미확인' : money(currentEquity)}`;

  // 카드 1 손실 소진율 · 잔여 여유 문구 (기준 미설정 시 정확 문구 출력, 장전 단독 기준/래치 구분)
  const hubLossSummary = (() => {
    if (!known) return `산출 대기 (${unavailableValue})`;
    if (morningActive) {
      if (loss === null && morningLoss === null) {
        return morningLatchedStop
          ? `장전 당일 손실 정지 유지 (신규 매수 차단) · ${effectiveLimitNote}`
          : '기준 미설정 (첫 주문 검증 전 산출 대기)';
      }
      if (commonLossBlocked) {
        const pct = state.risk.dailyLoss > 0 ? formatRiskPct(loss! / state.risk.dailyLoss) : 100;
        return `${pct}% 소진 · 잔여 여유 0원 · ${effectiveLimitNote}`;
      }
      if (morningLatchedStop) {
        const pct = morningLoss !== null && effectiveDailyLoss > 0 ? formatRiskPct(morningLoss / effectiveDailyLoss) : 100;
        return `${morningOnlyBaseline ? '장전 기준 ' : '장전 '}현재 ${pct}% · 장전 당일 손실 정지 유지 (신규 매수 차단) · ${effectiveLimitNote}${morningStandaloneSuffix}`;
      }
      if (morningLossBlocked) {
        const pct = effectiveDailyLoss > 0 ? formatRiskPct(morningLoss! / effectiveDailyLoss) : 100;
        return `${morningOnlyBaseline ? '장전 기준 ' : '장전 '}${pct}% 소진 · 잔여 여유 0원 · ${effectiveLimitNote}${morningStandaloneSuffix}`;
      }
      const commonRatio = loss !== null && state.risk.dailyLoss > 0 ? loss / state.risk.dailyLoss : -1;
      const morningRatio = morningLoss !== null && effectiveDailyLoss > 0 ? morningLoss / effectiveDailyLoss : -1;
      const useMorning = morningRatio >= commonRatio;
      const activeRatio = useMorning ? morningRatio : commonRatio;
      const activePct = activeRatio < 0 ? 0 : formatRiskPct(activeRatio);
      const activeRoom = useMorning
        ? Math.max(0, effectiveDailyLoss - morningLoss!)
        : Math.max(0, state.risk.dailyLoss - loss!);
      return `${morningOnlyBaseline || useMorning ? '장전 기준 ' : ''}${activePct}% 소진 · 잔여 여유 ${won(activeRoom)}원 · ${effectiveLimitNote}${morningStandaloneSuffix}`;
    }
    if (loss === null) return '기준 미설정 (첫 주문 검증 전 산출 대기)';
    if (state.risk.dailyLoss <= 0) return '한도 산출 불가';
    return `${formatRiskPct(loss / state.risk.dailyLoss)}% 소진 · 잔여 여유 ${won(Math.max(0, state.risk.dailyLoss - loss))}원`;
  })();

  // KIS 공통 손실 한도 도달 시 장전 운용 계획 상태(조회 중/실패·정지/도달·실효 한도 내·비활성) 독립 병기
  const kisCommonBlockedMorningClause = (() => {
    if (morningSyncNote) return morningSyncNote;
    if (morningActive && (morningLatchedStop || morningLossBlocked)) {
      const buyReason = morningLatchedStop ? '당일 손실 정지 유지' : '장전 손실 한도 도달';
      return `장전 신규 매수 차단 (${buyReason}) · 장전 매도는 매도가능수량 내 허용`;
    }
    if (morningActive) {
      return morningLoss === null
        ? '장전 매수 기준 미설정 · 장전 매도는 매도가능수량 내 허용'
        : '장전 매수는 실효 한도 내 (장전 당일 정지 이력 확인 필요) · 장전 매도는 매도가능수량 내 허용';
    }
    return '장전 계획 비활성';
  })();

  // 카드 1 서킷브레이커 작동 상태 (일반 주문 vs 장전 매수·매도 및 당일 래치·조회 상태 분리)
  const circuitBreakerStatus = !available
    ? `로컬 상태 ${unavailableValue}`
    : halted
      ? '긴급정지 활성 (신규 주문·전략 중단)'
      : !known
        ? '사용량 미확인 (차단 여부 대조 필요)'
        : commonLossBlocked
          ? demo
            ? '일일 손실 한도 도달 (신규 주문 차단)'
            : kisCommonBlockedMorningClause
              ? `일일 손실 한도 도달 (일반 주문 신규 매수·매도 차단 · ${kisCommonBlockedMorningClause})`
              : '일일 손실 한도 도달 (일반 주문 신규 매수·매도 차단)'
          : morningLatchedStop
            ? '장전 당일 손실 정지 유지 (신규 매수 차단 · 장전 매도는 매도가능수량 내 허용 · 일반 주문 공통 한도 내)'
            : morningLossBlocked
              ? '장전 손실 한도 도달 (장전 신규 매수 차단 · 장전 매도는 매도가능수량 내 허용 · 공통 한도 내)'
              : morningSyncNote
                ? loss === null
                  ? `첫 주문 전 기준 미설정 (${morningSyncNote})`
                  : `정상 감시 중 (일반 주문 한도 내 · ${morningSyncNote})`
                : morningActive
                  ? `${morningOnlyBaseline ? '장전 기준 감시 중 (일반 주문 기준은 첫 주문 전 대기)' : '정상 감시 중 (일반 주문 한도 내)'} · 장전 매수 한도 내 (장전 당일 정지 이력 확인 필요 · 장전 매도는 매도가능수량 내 허용)`
                  : loss === null
                    ? '첫 주문 전 기준 미설정 (정상 감시 대기)'
                    : '정상 감시 중 (한도 내 허용)';

  // 카드 3 공통 긴급정지 · 재개 게이트 일관 판정 (일반 주문 vs 장전 매수·매도, 래치, 조회 상태 분리)
  const orderGateStatus = !available
    ? `제어 상태 ${unavailableValue}`
    : halted
      ? resumeBlocked
        ? `긴급정지 중 · 재개 차단 (${!paperRisk ? '원장 미확인' : `불명·전송 중 ${unresolved}건`})`
        : '긴급정지 중 · 즉시 재개 가능 (불명 0건)'
      : !demo && (!paperRisk || unresolved > 0)
        ? !paperRisk
          ? '긴급정지 꺼짐 · 주문 원장 미확인 (신규 주문 차단)'
          : `긴급정지 꺼짐 · 불명·전송 중 ${unresolved}건 (대조 전 신규 주문 차단)`
        : !known
          ? '긴급정지 꺼짐 · 사용량 미확인 (잔고·주문 대조 필요)'
          : commonLossBlocked
            ? demo
              ? '손실 한도 도달 · 신규 매수·매도 차단 (긴급정지 꺼짐)'
              : kisCommonBlockedMorningClause
                ? `손실 한도 도달 · 신규 매수·매도 차단 (긴급정지 꺼짐) · 일반 주문 차단 · ${kisCommonBlockedMorningClause}`
                : '손실 한도 도달 · 신규 매수·매도 차단 (긴급정지 꺼짐) · 일반 주문 차단'
            : !demo && morningLatchedStop
              ? '장전 당일 손실 정지 유지 (신규 매수 차단 · 장전 매도는 매도가능수량 내 허용 · 긴급정지 꺼짐)'
              : !demo && morningLossBlocked
                ? '장전 손실 한도 도달 · 장전 신규 매수 차단 (긴급정지 꺼짐 · 장전 매도는 매도가능수량 내 허용)'
                : morningSyncNote
                  ? `${morningSyncNote} · 일반 주문 ${loss === null ? '첫 주문 시 손실 기준 설정' : '한도 내'} (긴급정지 꺼짐)`
                  : !demo && morningActive
                    ? `일반 주문 ${loss === null ? '첫 주문 시 손실 기준 설정' : '정상 허용'} · 장전 매수 한도 내 (장전 당일 정지 이력 확인 필요 · 장전 매도는 매도가능수량 내 허용)`
                    : loss === null
                      ? '정상 허용 (긴급정지 꺼짐 · 첫 주문 시 손실 기준 설정)'
                      : '정상 허용 (긴급정지 꺼짐 · 한도 내 주문 가능)';

  // 종목별 사용량·노출률·잔여 한도 단일 계산 (표 및 진단 허브 공용)
  const exposureEntries = codes.map(code => {
    const p = positions.find(pos => pos.code === code);
    const qty = p?.qty ?? 0;
    const held = qty === 0 ? 0 : p?.price == null ? null : qty * p.price;
    const buys = orders.filter(o => o.code === code && o.side === 'buy' && !o.cancelled && o.remaining > 0);
    const pendingBuy = buys.some(o => o.price <= 0) ? null : buys.reduce((sum, o) => sum + o.remaining * o.price, 0);
    const reservedSell = orders.filter(o => o.code === code && o.side === 'sell' && !o.cancelled).reduce((sum, o) => sum + o.remaining, 0);
    const used = held === null || pendingBuy === null ? null : held + pendingBuy;
    const name = (!demo && connection.balance?.positions.find(pos => pos.code === code)?.name)
      || state.instruments.find(i => i.code === code)?.name;
    const label = name ? `${name} ${code}` : code;
    const ratio = used === null || state.risk.maxPosition <= 0 ? null : used / state.risk.maxPosition;
    const room = used === null ? null : Math.max(0, state.risk.maxPosition - used);
    const exposureStatus: 'unknown' | 'limit-hit' | 'warning' | 'safe' =
      ratio === null ? 'unknown'
        : ratio >= 1 ? 'limit-hit'
          : ratio >= 0.8 ? 'warning'
            : 'safe';
    return { code, name, label, qty, held, pendingBuy, reservedSell, used, ratio, room, exposureStatus };
  });

  const normalizedExposureQuery = exposureQuery.trim().toLowerCase();
  const exposureControlsActive = normalizedExposureQuery !== '' || exposureFilter !== 'all' || exposureSort !== 'default';
  const visibleEntries = (() => {
    const filtered = exposureEntries.filter(entry => {
      if (
        normalizedExposureQuery
        && !(entry.name ?? '').toLowerCase().includes(normalizedExposureQuery)
        && !entry.code.toLowerCase().includes(normalizedExposureQuery)
      ) {
        return false;
      }
      if (exposureFilter === 'warning') {
        return entry.used === null || state.risk.maxPosition <= 0 || entry.used / state.risk.maxPosition >= 0.8;
      }
      if (exposureFilter === 'reserved') {
        return entry.pendingBuy === null || entry.pendingBuy > 0;
      }
      if (exposureFilter === 'safe') {
        return entry.used !== null && state.risk.maxPosition > 0 && entry.used / state.risk.maxPosition < 0.8;
      }
      return true;
    });
    if (exposureSort === 'default') return filtered;
    return [...filtered].sort((a, b) => {
      if (exposureSort === 'used-desc') return compareRiskNullable(a.used, b.used, 'desc');
      if (exposureSort === 'room-asc') return compareRiskNullable(a.room, b.room, 'asc');
      if (exposureSort === 'held-desc') return compareRiskNullable(a.held, b.held, 'desc');
      return compareRiskNullable(a.pendingBuy, b.pendingBuy, 'desc');
    });
  })();

  // 상호 배타적 노출 버킷 집계 (합계 === codes.length)
  const limitHitCount = exposureEntries.filter(e => e.exposureStatus === 'limit-hit').length;
  const warningCount = exposureEntries.filter(e => e.exposureStatus === 'warning').length;
  const safeCount = exposureEntries.filter(e => e.exposureStatus === 'safe').length;
  const unknownExposureCount = exposureEntries.filter(e => e.exposureStatus === 'unknown').length;
  const maxEntry = known && exposureEntries.length > 0 && unknownExposureCount === 0
    ? exposureEntries.reduce((best, entry) => (entry.used! > best.used! ? entry : best))
    : null;
  const minRoom = known && exposureEntries.length > 0 && unknownExposureCount === 0
    ? exposureEntries.reduce((min, entry) => Math.min(min, entry.room!), Infinity)
    : null;
  const totalPendingBuy = exposureEntries.some(e => e.pendingBuy === null)
    ? null
    : exposureEntries.reduce((sum, e) => sum + e.pendingBuy!, 0);
  const totalReservedSell = exposureEntries.reduce((sum, e) => sum + e.reservedSell, 0);
  const demoActiveStrategies = state.strategies.filter(s => (s.environment ?? 'demo') === 'demo' && s.active).length;
  const kisActiveStrategies = state.strategies.filter(s => s.environment === 'kis-paper' && s.active).length;

  return <div className="risk-page">
    <Panel
      title="환경별 사용량과 차단 이유"
      className="risk-usage"
      action={
        <button
          ref={helpToggleRef}
          type="button"
          className={`button small-button ${helpOpen ? 'primary' : 'secondary'} risk-help-toggle`}
          aria-expanded={helpOpen}
          aria-controls={helpOpen ? helpPanelId : undefined}
          onClick={() => setHelpOpen(open => !open)}
        >
          <BookOpen size={14} aria-hidden="true" />
          사용방법 도움말
        </button>
      }
    >
      {helpOpen && <RiskHelpPanel panelId={helpPanelId} onClose={closeHelp} />}
      <div className="tabs" role="group" aria-label="사용량 환경">
        <button type="button" aria-pressed={demo} className={demo ? 'active' : ''} onClick={() => selectEnvironment(true)}>DEMO 사용량</button>
        <button type="button" aria-pressed={!demo} className={!demo ? 'active' : ''} onClick={() => selectEnvironment(false)}>KIS 모의 사용량</button>
      </div>
      <div className="risk-reading">
        {known ? <>
          <div className="risk-loss"><span>손실 사용량 / 한도</span><strong>{loss === null ? '기준 미설정' : `${won(loss)}원 / ${won(state.risk.dailyLoss)}원`}</strong></div>
          <p className="muted">{demo ? 'DEMO 시작 자산 − 현재 평가자산, 최솟값 0' : 'KIS 당일 첫 주문 전 총평가금액 − 조회 총평가금액, 최솟값 0'}</p>
          <div role="status">
            {halted && <p>긴급정지로 신규 주문 차단</p>}
            {loss === null ? <p>첫 주문 검증 때 손실 기준을 설정합니다.</p> : loss >= state.risk.dailyLoss
              ? <p>손실 한도 도달 · 신규 매수·매도 차단</p>
              : !halted && <p>주문별 금액·현금·보유 수량을 추가 검사합니다.</p>}
          </div>
          <div className="risk-loss-gauge" role="region" aria-label="손실 한도 소진율 게이지">
            <div className="risk-gauge-head">
              <span>{lossGauge.summary}</span>
              <span className={`risk-gauge-badge ${lossGauge.tone}`}>{lossGauge.label}</span>
            </div>
            <div className="risk-gauge-track" aria-hidden="true">
              <div className={`risk-gauge-fill ${lossGauge.tone}`} style={{ width: `${lossGauge.pct}%` }} />
            </div>
          </div>
        </> : <>
          <h3>{demo ? 'DEMO' : 'KIS'} 사용량 {unavailableValue}</h3>
          {!available ? <p>{loading ? '로컬 상태를 읽고 있습니다.' : '로컬 서버의 최신 상태를 확인하세요.'}</p> : <ul>
            {!currentBalance && <li>{balanceReason} · <Link to="/settings">연결·잔고 확인</Link></li>}
            {!paperRisk || !currentOrders ? <li>{!paperRisk ? '로컬 주문 원장 상태 미확인' : !paperRisk.orders ? '당일 주문 대조 기록 없음' : ordersAge < 0 ? '주문 대조 시각 확인 필요' : '주문 대조 후 60초 경과'} · <Link to="/paper">KIS 주문 대조</Link></li> : null}
            {unresolved > 0 && <li>불명·전송 중 {unresolved}건 · <Link to="/paper">주문 상태 복구</Link></li>}
          </ul>}
        </>}
      </div>
      <details className="risk-details">
        <summary>계산 기준과 확인 시각</summary>
        <p>{demo ? 'DEMO는 일별 자동 초기화가 없습니다. 미체결 매수 금액은 현금·종목 한도에 예약되며 1회 주문 한도에는 합산하지 않습니다.' : 'KST 거래일의 기준 자산을 사용하며 입출금을 보정하지 않습니다. 이 화면은 저장된 조회 결과를 읽고, 새 주문은 최신 시세와 가능수량으로 다시 검사합니다.'}</p>
        {known && <p>기준 자산 / 현재 평가자산 · {baseline == null ? '미설정' : money(baseline)} / {currentEquity == null ? '미확인' : money(currentEquity)}</p>}
        <p>{demo ? `DEMO 합성 데이터 · 로컬 확인 ${time(status.lastSuccessAt)}` : `KIS 저장 조회값 · 기준일 ${paperRisk?.day ?? '미확인'} · 마지막 전체 잔고 ${time(connection.status.lastSuccessAt)} · 주문 대조 ${time(paperRisk?.orders?.observedAt)}`}</p>
      </details>
    </Panel>

    <Panel title="DEMO·KIS 공통 주문 제어" className="risk-controls" action={
      <Link className="text-link" to={'/settings/trading/general?from=risk' + (demo ? '' : '&env=kis')}>매매 한도 변경</Link>
    }>
      <p className="risk-impact" id="risk-impact">{!available ? '최신 서버 상태 확인 후 신규 주문을 제어할 수 있습니다.' : halted
        ? '재개하면 신규 주문의 긴급정지만 해제합니다. 기존 접수 주문과 보유자산은 유지됩니다.'
        : '신규 주문과 전략 실행을 멈춥니다. 접수된 주문과 보유자산은 유지됩니다.'}</p>
      {available && unresolved > 0 && <p className="risk-warning" role="alert">KIS 불명·전송 중 {unresolved}건 · {halted ? '대조 전 재개 금지' : '주문 상태 대조 필요'}</p>}
      {available && halted && !paperRisk && <p role="status">주문 원장 상태 미확인 · 새로고침 후 재개하세요.</p>}
      {available && halted && <p className="risk-resume" id="risk-resume">재개해도 손실 한도 검사가 적용되고 전략은 직접 시작해야 합니다.</p>}
      <button className={`button ${halted ? 'secondary' : 'danger'}`} disabled={(!halted ? halting : busy || halting) || !available || resumeBlocked}
        aria-describedby={available && halted ? 'risk-impact risk-resume' : 'risk-impact'} onClick={() => {
          setHalting(true);
          void act('risk/halt', { halted: !halted }).catch(() => {}).finally(() => setHalting(false));
        }}>
        {halted ? <Check size={15} aria-hidden="true" /> : <Square size={15} aria-hidden="true" />}{!available ? '신규 주문 상태 ' + unavailableValue : halted ? '신규 주문 허용' : '신규 주문 긴급정지'}
      </button>
      <div className="risk-order-links"><Link to="/orders">DEMO 미체결 주문 확인</Link><Link to="/paper">KIS 주문 대조·불명 복구</Link></div>
      <dl className="risk-caps">
        <div><dt>1회 주문 한도</dt><dd>{money(state.risk.maxOrder)}</dd></div>
        <div><dt>종목별 한도</dt><dd>{money(state.risk.maxPosition)}</dd></div>
        <div><dt>공통 손실 한도</dt><dd>{money(state.risk.dailyLoss)}</dd></div>
      </dl>
      <details className="risk-details"><summary>매매 한도 적용 방식</summary>
        <p>주문 1건의 지정가 × 수량</p><p>KIS 시장가 주문은 상한가 × 수량으로 검사합니다. 종목별 한도는 보유 평가액과 미체결 매수, 신규 매수 금액을 합산합니다. 공통 손실 한도는 각 환경의 기준 자산으로 매수·매도를 모두 검사합니다. 정지는 서버를 다시 시작해도 유지됩니다.</p>
      </details>
    </Panel>

    {known && <Panel title={demo ? 'DEMO 종목별 사용량' : 'KIS 모의 종목별 사용량'} className="risk-exposure">
      {exposureEntries.length > 0 && (
        <div className="risk-exposure-controls" role="region" aria-label="종목별 사용량 검색 및 정렬 제어">
          <div className="risk-exposure-search">
            <input
              ref={exposureSearchRef}
              type="search"
              aria-label="종목별 사용량 검색"
              placeholder="종목명 또는 코드"
              value={exposureQuery}
              onChange={e => setExposureQuery(e.target.value)}
            />
          </div>
          <div className="risk-filter-group" role="group" aria-label="위험 상태 필터">
            {RISK_EXPOSURE_FILTERS.map(item => (
              <button
                key={item.id}
                type="button"
                aria-pressed={exposureFilter === item.id}
                className={'risk-chip' + (exposureFilter === item.id ? ' active' : '')}
                onClick={() => setExposureFilter(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <div className="risk-exposure-sort">
            <select
              aria-label="종목별 사용량 정렬"
              value={exposureSort}
              onChange={e => setExposureSort(e.target.value as RiskExposureSort)}
            >
              {RISK_EXPOSURE_SORTS.map(item => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
            </select>
          </div>
          {exposureControlsActive && (
            <div className="risk-exposure-summary">
              <span role="status">표시 {visibleEntries.length}종목 / 전체 {exposureEntries.length}종목</span>
              <button type="button" className="text-link" onClick={clearExposureFilters}>조건 지우기</button>
            </div>
          )}
        </div>
      )}
      {exposureEntries.length === 0 ? (
        <Empty title="보유·미체결 없음">조회한 환경에 보유와 미체결 주문이 없습니다.</Empty>
      ) : visibleEntries.length === 0 ? (
        <Empty title="조건에 맞는 종목이 없습니다">
          <button type="button" className="text-link" onClick={clearExposureFilters}>조건 지우기</button>
        </Empty>
      ) : <div className="table-scroll" role="region" aria-label="종목별 한도 사용량" tabIndex={0}>
        <table><thead><tr>{['종목', '종목 한도 사용량 (원)', '한도 (원)', '노출률 · 잔여 한도', '보유 평가액 (원)', '매수 예약액 (원)', '매도 가능 보유'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{visibleEntries.map(entry => {
            const rateUnknown = entry.used === null || state.risk.maxPosition <= 0;
            const pct = rateUnknown ? 0 : formatRiskPct(entry.used! / state.risk.maxPosition);
            const clampedPct = Math.min(100, Math.max(0, pct));
            const barTone = entry.exposureStatus === 'limit-hit'
              ? 'danger'
              : entry.exposureStatus === 'warning'
                ? 'warn'
                : 'safe';
            const rateLabel = entry.exposureStatus === 'limit-hit'
              ? `${pct}% · 한도 도달 (여유 0원)`
              : entry.exposureStatus === 'warning'
                ? `${pct}% (주의) · 여유 ${won(entry.room!)}원`
                : `${pct}% · 여유 ${won(entry.room!)}원`;
            return <tr key={entry.code}>
              <td>
                <Link
                  className="text-link risk-stock-link"
                  to={demo
                    ? `/trade?mode=demo&code=${encodeURIComponent(entry.code)}`
                    : `/paper?code=${encodeURIComponent(entry.code)}`}
                >
                  {entry.name ? <>{entry.name} <small>{entry.code}</small></> : entry.code}
                </Link>
              </td>
              <td>{entry.used === null ? '미확인' : won(entry.used)}{entry.used !== null && entry.used >= state.risk.maxPosition && <Badge>추가 매수 한도 도달</Badge>}</td>
              <td>{won(state.risk.maxPosition)}</td>
              <td>
                {rateUnknown ? '산출 불가' : (
                  <div className="risk-exposure-rate">
                    <span className={`risk-exposure-rate-text ${barTone}`}>
                      {rateLabel}
                    </span>
                    <div className="risk-mini-bar" aria-hidden="true">
                      <div className={`risk-mini-bar-fill ${barTone}`} style={{ width: `${clampedPct}%` }} />
                    </div>
                  </div>
                )}
              </td>
              <td>{entry.held === null ? '평가 불가' : won(entry.held)}</td>
              <td>{entry.pendingBuy === null ? '예약액 미확인' : won(entry.pendingBuy)}</td>
              <td>{Math.max(0, entry.qty - entry.reservedSell)}주 / 보유 {entry.qty}주</td>
            </tr>;
          })}</tbody>
        </table>
      </div>}
    </Panel>}

    <section className="risk-hub" role="region" aria-label="위험관리 및 주문 게이트 종합 진단 허브">
      <div className="risk-hub-grid">
        <article className="risk-hub-card">
          <h3>손실 한도 및 서킷브레이커 진단</h3>
          <dl className="risk-hub-list">
            <div>
              <dt>선택 환경 · 손실 기준</dt>
              <dd>{demo ? '로컬 합성 · 시작 자산 기준' : `KIS REST · 거래일 ${paperRisk?.day ?? '미확인'} 첫 주문 기준${morningActive ? ' · 장전 운용 계획 병행' : morningSyncNote ? ` · ${morningSyncNote}` : ''}`}</dd>
            </div>
            <div>
              <dt>기준 자산 · 현재 평가자산</dt>
              <dd>{hubBaselineSummary}</dd>
            </div>
            <div>
              <dt>손실 소진율 · 잔여 여유</dt>
              <dd>{hubLossSummary}</dd>
            </div>
            <div>
              <dt>서킷브레이커 작동 상태</dt>
              <dd>{circuitBreakerStatus}</dd>
            </div>
          </dl>
        </article>

        <article className="risk-hub-card">
          <h3>종목별 노출 및 주문 가능 여유 진단</h3>
          <dl className="risk-hub-list">
            <div>
              <dt>감시 종목 · 노출 분포</dt>
              <dd>{!known
                ? `노출 분포 ${unavailableValue}`
                : codes.length === 0
                  ? '보유·미체결 종목 없음 (0종목)'
                  : `총 ${codes.length}종목 (한도 도달 ${limitHitCount} · 주의 ${warningCount} · 여유 ${safeCount}${unknownExposureCount > 0 ? ` · 미확인 ${unknownExposureCount}` : ''})`}</dd>
            </div>
            <div>
              <dt>최대 노출 종목 · 잔여 한도</dt>
              <dd>{!known
                ? `최대 노출 ${unavailableValue}`
                : codes.length === 0
                  ? `보유·예약 없음 (종목 한도 ${money(state.risk.maxPosition)})`
                  : unknownExposureCount > 0 || !maxEntry
                    ? '일부 종목 노출 미확인 (가격·예약액 확인 필요)'
                    : `${maxEntry.label} ${won(maxEntry.used!)}원 (${formatRiskPct(maxEntry.used! / state.risk.maxPosition)}%) · 잔여 ${won(Math.max(0, state.risk.maxPosition - maxEntry.used!))}원`}</dd>
            </div>
            <div>
              <dt>미체결 매수 예약 · 매도 예약</dt>
              <dd>{!known
                ? `예약 현황 ${unavailableValue}`
                : `매수 예약 ${totalPendingBuy === null ? '일부 미확인' : `${won(totalPendingBuy)}원`} · 매도 예약 ${totalReservedSell.toLocaleString('ko-KR')}주`}</dd>
            </div>
            <div>
              <dt>1회 주문 병목 진단</dt>
              <dd>{!available
                ? `주문 가능 상한 ${unavailableValue}`
                : !known
                  ? `1회 한도 ${money(state.risk.maxOrder)} · 종목별 잔여 미확인`
                  : codes.length === 0
                    ? `1회 한도 ${money(state.risk.maxOrder)} · 신규 종목 기준 1회 가능 ${won(Math.max(0, Math.min(state.risk.maxOrder, state.risk.maxPosition)))}원`
                    : unknownExposureCount > 0 || minRoom === null
                      ? `1회 한도 ${money(state.risk.maxOrder)} · 일부 종목 잔여 한도 미확인`
                      : `1회 한도 ${money(state.risk.maxOrder)} · 최소 잔여 종목 기준 1회 가능 ${won(Math.min(state.risk.maxOrder, minRoom))}원`}</dd>
            </div>
          </dl>
        </article>

        <article className="risk-hub-card">
          <h3>주문 제어 게이트 및 재개 준비도</h3>
          <dl className="risk-hub-list">
            <div>
              <dt>공통 긴급정지 · 재개 게이트</dt>
              <dd>{orderGateStatus}</dd>
            </div>
            <div>
              <dt>KIS 3대 무결성 게이트</dt>
              <dd>{!available
                ? `무결성 게이트 ${unavailableValue}`
                : `잔고 ${kisGateBalanceStatus} · 주문 대조 ${currentOrders ? '60초 내 최신' : '만료·미대조'} · 불명·전송 중 ${paperRisk ? `${unresolved}건` : '미확인'}`}</dd>
            </div>
            <div>
              <dt>환경별 활성 자동매매 전략</dt>
              <dd>{!available
                ? `전략 상태 ${unavailableValue}`
                : `DEMO 활성 ${demoActiveStrategies}개 · KIS 모의 활성 ${kisActiveStrategies}개${halted ? ' (긴급정지로 일괄 정지됨 · 재개 후 수동 시작)' : ''}`}</dd>
            </div>
          </dl>
          <div className="risk-hub-links">
            <Link className="text-link" to={'/settings/trading/general?from=risk' + (demo ? '' : '&env=kis')}>매매 한도 설정 허브</Link>
            <Link className="text-link" to={demo ? '/portfolio?environment=demo' : '/portfolio'}>포트폴리오 자산 확인</Link>
            <Link className="text-link" to={demo ? '/strategies?environment=demo' : '/strategies?environment=kis-paper'}>전략 스튜디오 확인</Link>
            <Link className="text-link" to="/alerts">전체 알림·이벤트</Link>
          </div>
        </article>
      </div>
    </section>

    <Panel
      title="최근 위험관리 이벤트"
      className="risk-events"
      action={available && changes.length > 0 ? <Link className="text-link" to="/alerts">전체 이벤트 보기</Link> : undefined}
    >
      {available && changes.length > 0 && (
        <div className="risk-events-controls">
          <div className="risk-filter-group" role="group" aria-label="위험관리 이벤트 분류">
            {RISK_EVENT_FILTERS.map(item => (
              <button
                key={item.id}
                type="button"
                aria-pressed={eventFilter === item.id}
                className={'risk-chip' + (eventFilter === item.id ? ' active' : '')}
                onClick={() => setEventFilter(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <span className="risk-events-count" role="status">표시 {visibleChanges.length}건 / 최근 {changes.length}건</span>
        </div>
      )}
      {!available
        ? <p>최신 이벤트 {unavailableValue}</p>
        : changes.length === 0
          ? <Empty title="위험관리 이벤트 없음">한도 변경·정지·재개·주문 차단을 이곳에서 확인합니다.</Empty>
          : visibleChanges.length === 0
            ? <Empty title="선택한 분류의 위험관리 이벤트가 없습니다">
              <button type="button" className="text-link" onClick={() => setEventFilter('all')}>전체 보기</button>
            </Empty>
            : visibleChanges.map(e => {
              const envKey = e.environment ?? 'shared';
              return <article className="event" key={e.id}>
                <div>
                  <div className="risk-event-badges">
                    <span className={`risk-event-level ${e.level}`}>{RISK_EVENT_LEVEL_LABEL[e.level]}</span>
                    <span className="risk-event-env">{RISK_EVENT_ENV_LABEL[envKey]}</span>
                  </div>
                  <h3>{e.title}</h3>
                  <p>{e.detail}</p>
                  <time>{time(e.time)}</time>
                </div>
              </article>;
            })}
    </Panel>
  </div>;
}

type JournalReviewTag = 'entry' | 'exit' | 'rule' | 'mistake';
type JournalReviewTagFilter = 'all' | JournalReviewTag;
type JournalPeriodFilter = 'all' | 'today' | '7d' | '30d';
type JournalSortKey = 'newest' | 'oldest' | 'stock' | 'longest';

const JOURNAL_MAX_ENTRIES = 2000;
const JOURNAL_MAX_LENGTH = 2000;
const JOURNAL_PAGE_SIZE = 20;
const JOURNAL_KST_OFFSET_MS = 9 * 3_600_000;
const JOURNAL_DAY_MS = 86_400_000;

const JOURNAL_TAG_FILTERS: { id: JournalReviewTagFilter; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'entry', label: '진입' },
  { id: 'exit', label: '청산' },
  { id: 'rule', label: '원칙' },
  { id: 'mistake', label: '실수·교훈' },
];

const JOURNAL_TAG_LABELS: Record<JournalReviewTag, string> = {
  entry: '진입',
  exit: '청산',
  rule: '원칙',
  mistake: '실수·교훈',
};

const JOURNAL_EXPLICIT_TAG_PATTERNS: Record<JournalReviewTag, RegExp> = {
  entry: /\[진입\]/,
  exit: /\[청산\]/,
  rule: /\[원칙\]/,
  mistake: /\[실수\]/,
};

const JOURNAL_KEYWORD_TAG_PATTERNS: Record<JournalReviewTag, RegExp> = {
  entry: /진입|매수\s*근거|분할\s*매수/,
  exit: /청산|익절|손절|매도\s*근거|분할\s*매도/,
  rule: /원칙|규칙|비중|손실\s*한도|체크리스트/,
  mistake: /실수|교훈|추격|뇌동|개선|복기/,
};

const JOURNAL_PERIOD_OPTIONS: { id: JournalPeriodFilter; label: string }[] = [
  { id: 'all', label: '전체 기간' },
  { id: 'today', label: '오늘' },
  { id: '7d', label: '최근 7일' },
  { id: '30d', label: '최근 30일' },
];

const JOURNAL_SORT_OPTIONS: { id: JournalSortKey; label: string }[] = [
  { id: 'newest', label: '최신순' },
  { id: 'oldest', label: '오래된순' },
  { id: 'stock', label: '종목명순' },
  { id: 'longest', label: '긴 메모순' },
];

const JOURNAL_TEMPLATES: { id: JournalReviewTag; label: string; body: string }[] = [
  {
    id: 'entry',
    label: '진입 근거',
    body: '[진입]\n- 진입 근거: \n- 분할·비중 계획: \n- 손절·무효화 조건: ',
  },
  {
    id: 'exit',
    label: '청산 복기',
    body: '[청산]\n- 청산 사유: \n- 계획 대비 실행: \n- 다음 개선점: ',
  },
  {
    id: 'rule',
    label: '원칙 점검',
    body: '[원칙]\n- 오늘 지킨 원칙: \n- 흔들린 순간: \n- 내일 첫 점검 항목: ',
  },
  {
    id: 'mistake',
    label: '실수·교훈',
    body: '[실수]\n- 발생한 실수: \n- 원인 분석: \n- 재발 방지 규칙: ',
  },
];

const journalKstFormatter = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Seoul',
  dateStyle: 'short',
  timeStyle: 'medium',
  hourCycle: 'h23',
});

/** 매매일지 본문에서 구조화 태그([진입]/[청산]/[원칙]/[실수] 우선, 미포함 시 대표 키워드)를 감지한다. */
function detectJournalTags(text: string): JournalReviewTag[] {
  const ordered: JournalReviewTag[] = ['entry', 'exit', 'rule', 'mistake'];
  const explicit = ordered.filter(tag => JOURNAL_EXPLICIT_TAG_PATTERNS[tag].test(text));
  if (explicit.length > 0) return explicit;
  return ordered.filter(tag => JOURNAL_KEYWORD_TAG_PATTERNS[tag].test(text));
}

/** epoch ms를 KST(Asia/Seoul) 달력 일자 인덱스로 변환한다. */
function journalKstDayIndex(ms: number): number {
  return Math.floor((ms + JOURNAL_KST_OFFSET_MS) / JOURNAL_DAY_MS);
}

/** ISO 시각을 KST YYYY-MM-DD HH:mm:ss 문자열로 변환한다. */
function formatJournalKstTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${journalKstFormatter.format(date)} KST`;
}

/** 보관 한도 소진율 구간(0~79% / 80~99% / 100%)과 표시 백분율이 충돌하지 않도록 내림 정규화한다. */
function formatJournalCapacityPct(count: number): number {
  const ratio = count / JOURNAL_MAX_ENTRIES;
  if (ratio <= 0) return 0;
  if (ratio >= 1) return 100;
  if (ratio >= 0.8) return Math.min(99, Math.max(80, Math.floor(ratio * 100)));
  return Math.min(79, Math.max(0, Math.floor(ratio * 100)));
}

/** 평균 매입가를 소수점 최대 4자리까지 읽기 쉽게 포맷한다. */
function formatJournalAveragePrice(value: number): string {
  return value.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
}

/** CSV 셀 수식 인젝션 방어(선행 공백·제어문자 포함 =, +, -, @ 또는 선행 탭/CR/LF 시 앞 ' 접두) 및 RFC 4180 따옴표 이스케이프. */
function escapeJournalCsvCell(raw: string): string {
  const guarded = /^[\t\r\n ]*[=+\-@]|^[\t\r\n]/.test(raw) ? `'${raw}` : raw;
  return `"${guarded.replace(/"/g, '""')}"`;
}

/** KST 달력 기준 연속 기록 일수를 계산한다(오늘 또는 어제부터 거슬러 올라가는 연속 일수). */
function calculateJournalStreak(records: JournalEntry[], todayIdx: number): number {
  const days = new Set<number>();
  for (const record of records) {
    const ms = Date.parse(record.date);
    if (Number.isNaN(ms)) continue;
    const idx = journalKstDayIndex(ms);
    if (idx <= todayIdx) days.add(idx);
  }
  let cursor = days.has(todayIdx) ? todayIdx : days.has(todayIdx - 1) ? todayIdx - 1 : -1;
  let streak = 0;
  while (cursor >= 0 && days.has(cursor)) {
    streak += 1;
    cursor -= 1;
  }
  return streak;
}

/** 브라우저 내부에서만 텍스트 파일을 생성해 다운로드한다(서버 POST 호출 0건). */
function downloadJournalFile(filename: string, content: string, mimeType: string) {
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

export function Journal() {
  const { state, server, serverNow, status, connection, act, refresh, available, busy } = useWorkbench();
  const { key: visit } = useLocation();
  const helpPanelId = useId();
  const [helpOpen, setHelpOpen] = useState(false);
  const instruments = server ? state.instruments : [];
  const firstCode = instruments[0]?.code ?? '';
  const [code, setCode] = useState(firstCode);
  useEffect(() => { if (!code && firstCode) setCode(firstCode); }, [code, firstCode]);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  useLayoutEffect(() => {
    setQuery(typeof history.state?.journalSearch === 'string' ? history.state.journalSearch : '');
  }, [visit]);
  const [targetCode, setTargetCode] = useState<string>('all');
  const [reviewTag, setReviewTag] = useState<JournalReviewTagFilter>('all');
  const [periodFilter, setPeriodFilter] = useState<JournalPeriodFilter>('all');
  const [sortBy, setSortBy] = useState<JournalSortKey>('newest');
  const [page, setPage] = useState(1);
  const [feedback, setFeedback] = useState<{ message: string; blocked?: boolean }>();
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyFeedback, setCopyFeedback] = useState('');
  const [exportFeedback, setExportFeedback] = useState('');

  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const recordsTitle = useRef<HTMLHeadingElement>(null);
  const stockInput = useRef<HTMLSelectElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const memoInput = useRef<HTMLTextAreaElement>(null);
  const draftRevision = useRef(0);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  const current = Boolean(server) && available && status.complete;
  useEffect(() => {
    if (current) setFeedback(previous => previous?.blocked ? undefined : previous);
  }, [current]);

  const records = server ? state.journal : [];
  const instrumentMap = new Map(instruments.map(s => [s.code, s]));
  const names = new Map(instruments.map(s => [s.code, s.name]));
  const validStock = names.has(code);
  const stockPlaceholder = instruments.length ? '종목을 다시 선택하세요' : current ? '선택할 종목 없음' : '종목 목록 미확인';

  const validServerNow = typeof serverNow === 'number' && Number.isFinite(serverNow) && serverNow > 0 ? serverNow : null;
  const todayIdx = validServerNow !== null ? journalKstDayIndex(validServerNow) : null;

  // 기록 보유 종목별 건수 집계 (대상 필터 및 TOP 5 분포 공용)
  const recordCountsByCode = new Map<string, number>();
  for (const record of records) {
    recordCountsByCode.set(record.code, (recordCountsByCode.get(record.code) ?? 0) + 1);
  }
  const targetOptions = [...recordCountsByCode.entries()]
    .map(([itemCode, count]) => ({
      code: itemCode,
      name: names.get(itemCode) ?? '종목명 미확인',
      count,
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ko') || a.code.localeCompare(b.code));
  const effectiveTargetCode = targetCode === 'all' || recordCountsByCode.has(targetCode) ? targetCode : 'all';
  const periodClockMissing = periodFilter !== 'all' && validServerNow === null;

  const term = query.trim().toLowerCase();
  const hasActiveFilter = Boolean(term || effectiveTargetCode !== 'all' || reviewTag !== 'all' || periodFilter !== 'all');
  const hasAnyControlActive = hasActiveFilter || sortBy !== 'newest';

  const filteredWithIndex = periodClockMissing
    ? []
    : records
      .map((entry, index) => ({
        entry,
        index,
        timeMs: Date.parse(entry.date),
        tags: detectJournalTags(entry.text),
      }))
      .filter(({ entry, timeMs, tags }) => {
        if (
          term
          && ![entry.text, entry.code, names.get(entry.code) ?? ''].some(value => value.toLowerCase().includes(term))
        ) {
          return false;
        }
        if (effectiveTargetCode !== 'all' && entry.code !== effectiveTargetCode) {
          return false;
        }
        if (reviewTag !== 'all' && !tags.includes(reviewTag)) {
          return false;
        }
        if (periodFilter !== 'all' && todayIdx !== null) {
          if (Number.isNaN(timeMs)) return false;
          const diffDays = todayIdx - journalKstDayIndex(timeMs);
          if (periodFilter === 'today' && diffDays !== 0) return false;
          if (periodFilter === '7d' && (diffDays < 0 || diffDays >= 7)) return false;
          if (periodFilter === '30d' && (diffDays < 0 || diffDays >= 30)) return false;
        }
        return true;
      });

  const sortedItems = [...filteredWithIndex].sort((a, b) => {
    const aTime = Number.isNaN(a.timeMs) ? 0 : a.timeMs;
    const bTime = Number.isNaN(b.timeMs) ? 0 : b.timeMs;
    if (sortBy === 'oldest') return aTime - bTime || b.index - a.index;
    if (sortBy === 'stock') {
      const aName = names.get(a.entry.code) ?? a.entry.code;
      const bName = names.get(b.entry.code) ?? b.entry.code;
      return aName.localeCompare(bName, 'ko') || a.entry.code.localeCompare(b.entry.code) || bTime - aTime || a.index - b.index;
    }
    if (sortBy === 'longest') {
      return b.entry.text.length - a.entry.text.length || bTime - aTime || a.index - b.index;
    }
    return bTime - aTime || a.index - b.index;
  });

  const entries = sortedItems.map(item => item.entry);
  const totalPages = Math.max(1, Math.ceil(entries.length / JOURNAL_PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  const pageStart = (currentPage - 1) * JOURNAL_PAGE_SIZE;
  const visibleItems = sortedItems.slice(pageStart, pageStart + JOURNAL_PAGE_SIZE);

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function search(value: string) {
    setQuery(value);
    setPage(1);
    // Keep free text out of the URL and keep the router's own history fields.
    try { history.replaceState({ ...history.state, journalSearch: value }, ''); }
    catch { /* Filtering still works when browser history writes are restricted. */ }
  }

  function selectTargetFilter(nextCode: string) {
    setTargetCode(nextCode);
    setPage(1);
  }

  function selectReviewTag(nextTag: JournalReviewTagFilter) {
    setReviewTag(nextTag);
    setPage(1);
  }

  function selectPeriodFilter(nextPeriod: JournalPeriodFilter) {
    setPeriodFilter(nextPeriod);
    setPage(1);
  }

  function selectSort(nextSort: JournalSortKey) {
    setSortBy(nextSort);
    setPage(1);
  }

  function resetExplorerFilters() {
    search('');
    setTargetCode('all');
    setReviewTag('all');
    setPeriodFilter('all');
    setSortBy('newest');
    setPage(1);
  }

  function clearAllControls() {
    resetExplorerFilters();
    (records.length ? searchInput.current : recordsTitle.current)?.focus();
  }

  function handleMemoKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229 || e.nativeEvent.keyCode === 229) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  }

  function applyTemplate(templateBody: string) {
    if (!server) return;
    draftRevision.current += 1;
    setText(previous => {
      const next = previous.trim().length === 0 ? templateBody : `${previous}\n\n${templateBody}`;
      return next.slice(0, JOURNAL_MAX_LENGTH);
    });
    memoInput.current?.focus();
  }

  function cloneEntryToDraft(entry: JournalEntry) {
    if (!server || !names.has(entry.code)) return;
    draftRevision.current += 1;
    setCode(entry.code);
    setText(entry.text.slice(0, JOURNAL_MAX_LENGTH));
    memoInput.current?.focus();
  }

  function startUnloggedDraft(stockCode: string) {
    if (!server || !names.has(stockCode)) return;
    draftRevision.current += 1;
    setCode(stockCode);
    memoInput.current?.focus();
  }

  async function copyEntryText(entry: JournalEntry) {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    try {
      if (!navigator.clipboard?.writeText) {
        setCopiedId(null);
        setCopyFeedback('클립보드 접근이 제한된 환경입니다. 본문을 직접 선택해 복사하세요.');
      } else {
        await navigator.clipboard.writeText(entry.text);
        setCopiedId(entry.id);
        setCopyFeedback(`${names.get(entry.code) ?? entry.code} 메모를 클립보드에 복사했습니다.`);
      }
    } catch {
      setCopiedId(null);
      setCopyFeedback('클립보드 복사를 완료하지 못했습니다. 본문을 직접 선택해 복사하세요.');
    }
    copyTimer.current = window.setTimeout(() => {
      setCopiedId(null);
      setCopyFeedback('');
    }, 3000);
  }

  function exportMarkdown() {
    if (!server || entries.length === 0 || periodClockMissing) return;
    const dateStamp = validServerNow !== null
      ? new Date(validServerNow + JOURNAL_KST_OFFSET_MS).toISOString().slice(0, 10)
      : null;
    const createdAtLabel = validServerNow !== null
      ? formatJournalKstTime(new Date(validServerNow).toISOString())
      : '기준 시각 미확인';
    const filename = dateStamp ? `gon-stock-journal-${dateStamp}.md` : 'journal-undated.md';
    const lines = [
      '# 매매일지 로컬 백업',
      '',
      `- 생성 시각: ${createdAtLabel}`,
      `- 내보낸 기록: ${entries.length}건 (${hasActiveFilter ? '현재 필터 결과' : `${current ? '전체' : '수신'} 기록`})`,
      '- 원장 경계: 매매일지는 로컬 회고 메모이며 DEMO·KIS 주문 승인 및 실제 체결 증거가 아닙니다.',
      '',
    ];
    for (const item of sortedItems) {
      const stockName = names.get(item.entry.code) ?? '종목명 미확인';
      const tagSummary = item.tags.length > 0 ? item.tags.map(tag => `[${JOURNAL_TAG_LABELS[tag]}]`).join(' ') : '태그 없음';
      lines.push(`## ${stockName} (${item.entry.code}) — ${formatJournalKstTime(item.entry.date)}`);
      lines.push(`- 복기 태그: ${tagSummary}`);
      lines.push('');
      lines.push(item.entry.text);
      lines.push('');
    }
    downloadJournalFile(filename, lines.join('\n'), 'text/markdown;charset=utf-8');
    setExportFeedback(`Markdown 백업 파일(${entries.length}건)을 내려받았습니다.`);
  }

  function exportCsv() {
    if (!server || entries.length === 0 || periodClockMissing) return;
    const dateStamp = validServerNow !== null
      ? new Date(validServerNow + JOURNAL_KST_OFFSET_MS).toISOString().slice(0, 10)
      : null;
    const filename = dateStamp ? `gon-stock-journal-${dateStamp}.csv` : 'journal-undated.csv';
    const header = ['기록 시각(KST)', '종목코드', '종목명', '복기 태그', '메모 본문']
      .map(escapeJournalCsvCell)
      .join(',');
    const rows = sortedItems.map(item => {
      const stockName = names.get(item.entry.code) ?? '종목명 미확인';
      const tagText = item.tags.map(tag => JOURNAL_TAG_LABELS[tag]).join(' · ');
      return [
        formatJournalKstTime(item.entry.date),
        item.entry.code,
        stockName,
        tagText,
        item.entry.text,
      ].map(escapeJournalCsvCell).join(',');
    });
    const csv = `\uFEFF${[header, ...rows].join('\r\n')}`;
    downloadJournalFile(filename, csv, 'text/csv;charset=utf-8');
    setExportFeedback(`CSV 백업 파일(${entries.length}건)을 내려받았습니다.`);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!validStock || busy) return;
    if (!current) {
      setFeedback({ message: '최신 로컬 상태를 확인한 뒤 다시 저장하세요. 초안은 유지됩니다.', blocked: true });
      return;
    }
    const submittedRevision = draftRevision.current;
    setFeedback(undefined);
    try {
      await act('journal', { code, text });
      if (draftRevision.current === submittedRevision) setText('');
      setFeedback({ message: `${names.get(code) ?? code} 메모를 저장했습니다.` });
    } catch (error) {
      setFeedback({ message: error instanceof Error && 'definitive' in error && error.definitive
        ? '저장하지 못했습니다. 입력한 내용을 확인하세요.'
        : '저장 결과를 확인하지 못했습니다. 초안은 유지됩니다. 다시 저장하기 전에 목록을 확인하세요.' });
    }
  }

  // 작성 도우미 · 글자수 진행 바 및 선택 종목 라이브 맥락 계산
  const charPct = Math.min(100, Math.round((text.length / JOURNAL_MAX_LENGTH) * 100));
  const charTone = text.length >= JOURNAL_MAX_LENGTH ? 'danger' : text.length >= 1800 ? 'warn' : 'safe';
  const charStatusLabel = text.length >= JOURNAL_MAX_LENGTH
    ? '2,000자 한도 도달'
    : text.length >= 1800
      ? `주의 · 잔여 ${(JOURNAL_MAX_LENGTH - text.length).toLocaleString('ko-KR')}자`
      : `${text.length.toLocaleString('ko-KR')} / 2,000자`;

  const selectedInstrument = validStock ? instrumentMap.get(code) : undefined;
  const selectedDemoPosition = server && validStock
    ? state.positions.find(p => p.code === code && p.qty > 0)
    : undefined;
  const selectedDemoFilledCount = server && validStock
    ? state.orders.filter(o => o.code === code && o.status === 'filled').length
    : 0;
  const kisBalanceKnown = Boolean(
    current && connection.connected && connection.balance && connection.status.phase === 'ready' && connection.status.complete,
  );
  const selectedKisPosition = kisBalanceKnown && validStock
    ? connection.balance!.positions.find(p => p.code === code && p.qty > 0)
    : undefined;
  const selectedStockJournalCount = server && validStock ? (recordCountsByCode.get(code) ?? 0) : 0;

  // 하단 3카드 진단 허브 지표 계산
  const unconfirmedZero = Boolean(server && !current && records.length === 0);
  const capacityPct = server && !unconfirmedZero ? formatJournalCapacityPct(records.length) : 0;
  const capacityTone = !server || unconfirmedZero
    ? 'neutral'
    : records.length >= JOURNAL_MAX_ENTRIES
      ? 'danger'
      : records.length >= 1600
        ? 'warn'
        : 'safe';
  const capacityBadgeLabel = !server || unconfirmedZero
    ? '미확인'
    : records.length >= JOURNAL_MAX_ENTRIES
      ? '한도 도달 · 저장 차단'
      : records.length >= 1600
        ? '주의 (80% 이상)'
        : '여유';

  const recent7dCount = server && todayIdx !== null
    ? records.filter(r => {
      const ms = Date.parse(r.date);
      if (Number.isNaN(ms)) return false;
      const diff = todayIdx - journalKstDayIndex(ms);
      return diff >= 0 && diff < 7;
    }).length
    : null;
  const recent30dCount = server && todayIdx !== null
    ? records.filter(r => {
      const ms = Date.parse(r.date);
      if (Number.isNaN(ms)) return false;
      const diff = todayIdx - journalKstDayIndex(ms);
      return diff >= 0 && diff < 30;
    }).length
    : null;
  const streakDays = server && todayIdx !== null ? calculateJournalStreak(records, todayIdx) : null;
  const averageLength = server && records.length > 0
    ? Math.round(records.reduce((sum, r) => sum + r.text.length, 0) / records.length)
    : 0;
  const taggedCount = server ? records.filter(r => detectJournalTags(r.text).length > 0).length : 0;
  const taggedPct = server && records.length > 0 ? Math.floor((taggedCount / records.length) * 100) : 0;
  const topStocks = targetOptions.slice(0, 5);
  const topMaxCount = topStocks[0]?.count ?? 1;

  // 미기록 보유·체결 종목 점검 (current 상태에서만 확정 계산; 작성 목록 외 종목은 별도 제외 집계)
  const { unloggedStocks, excludedUnregisteredCount } = (() => {
    if (!current) return { unloggedStocks: [], excludedUnregisteredCount: 0 };
    const reasonsByCode = new Map<string, string[]>();
    const excludedUnregisteredCodes = new Set<string>();
    const addReason = (stockCode: string, reason: string) => {
      if (!names.has(stockCode)) {
        excludedUnregisteredCodes.add(stockCode);
        return;
      }
      if (recordCountsByCode.has(stockCode)) return;
      const list = reasonsByCode.get(stockCode) ?? [];
      if (!list.includes(reason)) list.push(reason);
      reasonsByCode.set(stockCode, list);
    };
    for (const pos of state.positions) {
      if (pos.qty > 0) addReason(pos.code, 'DEMO 보유');
    }
    if (kisBalanceKnown && connection.balance?.positions) {
      for (const pos of connection.balance.positions) {
        if (pos.qty > 0) addReason(pos.code, 'KIS 보유');
      }
    }
    for (const order of state.orders) {
      if (order.status === 'filled') addReason(order.code, 'DEMO 체결');
    }
    return {
      unloggedStocks: [...reasonsByCode.entries()].map(([stockCode, reasons]) => ({
        code: stockCode,
        name: names.get(stockCode) ?? stockCode,
        reasons,
      })),
      excludedUnregisteredCount: excludedUnregisteredCodes.size,
    };
  })();

  const scope = current ? '전체' : '수신';
  const snapshotSuffix = !current && records.length > 0 ? ' · 수신 기록 기준' : '';
  const showSearch = Boolean(server && (records.length || query));

  return <div className="grid-main journal-page">
    <section className="panel journal-records" aria-labelledby="journal-records-title">
      <header className="panel-head journal-heading">
        <div className="journal-title-group">
          <h2 id="journal-records-title" tabIndex={-1} ref={recordsTitle}>나의 기록</h2>
          <span className="journal-source">
            로컬 저장{records.length > 0 && ` · ${hasActiveFilter ? `검색 ${entries.length}건 / ` : ''}${scope} ${records.length}건`}
          </span>
        </div>
        <div className="journal-head-actions">
          {records.length > 0 && (
            <button
              type="button"
              className="button secondary journal-jump"
              onClick={() => (stockInput.current?.disabled ? memoInput.current : stockInput.current)?.focus()}
            >
              메모 작성
            </button>
          )}
          <button
            ref={helpToggleRef}
            type="button"
            className={`button small-button ${helpOpen ? 'primary' : 'secondary'} journal-help-toggle`}
            aria-expanded={helpOpen}
            aria-controls={helpOpen ? helpPanelId : undefined}
            onClick={() => setHelpOpen(open => !open)}
          >
            <BookOpen size={14} aria-hidden="true" />
            사용방법 도움말
          </button>
        </div>
      </header>

      {helpOpen && <JournalHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

      {showSearch && (
        <div className="journal-controls">
          <div className="journal-controls-row">
            <div className="journal-search">
              <input
                ref={searchInput}
                aria-label="일지 검색"
                placeholder="종목명·코드·본문 검색"
                value={query}
                onChange={e => search(e.target.value)}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    search('');
                    (records.length ? searchInput.current : recordsTitle.current)?.focus();
                  }}
                >
                  검색 지우기
                </button>
              )}
            </div>
            <div className="journal-selects">
              <select
                aria-label="대상 필터"
                value={effectiveTargetCode}
                onChange={e => selectTargetFilter(e.target.value)}
              >
                <option value="all">전체 대상 ({records.length}건)</option>
                {targetOptions.map(option => (
                  <option key={option.code} value={option.code}>
                    {option.name} ({option.code}) · {option.count}건
                  </option>
                ))}
              </select>
              <select
                aria-label="기간 필터"
                value={periodFilter}
                onChange={e => selectPeriodFilter(e.target.value as JournalPeriodFilter)}
              >
                {JOURNAL_PERIOD_OPTIONS.map(option => {
                  const needsClock = option.id !== 'all' && todayIdx === null;
                  return (
                    <option key={option.id} value={option.id} disabled={needsClock}>
                      {needsClock ? `${option.label} (기준 시각 미확인)` : option.label}
                    </option>
                  );
                })}
              </select>
              <select
                aria-label="정렬 기준"
                value={sortBy}
                onChange={e => selectSort(e.target.value as JournalSortKey)}
              >
                {JOURNAL_SORT_OPTIONS.map(option => (
                  <option key={option.id} value={option.id}>{option.label}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="journal-tags-row">
            <div className="journal-tag-group" role="group" aria-label="복기 유형 필터">
              {JOURNAL_TAG_FILTERS.map(tag => (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={reviewTag === tag.id}
                  className={'journal-chip' + (reviewTag === tag.id ? ' active' : '')}
                  onClick={() => selectReviewTag(tag.id)}
                >
                  {tag.label}
                </button>
              ))}
            </div>
            {hasAnyControlActive && (
              <button type="button" className="text-link journal-reset-btn" onClick={clearAllControls}>
                조건 지우기
              </button>
            )}
          </div>
        </div>
      )}

      {!current && <p className="journal-status" role="status">{!server
        ? status.phase === 'loading' ? '저장한 기록을 불러오는 중입니다.' : '저장한 기록을 확인하지 못했습니다.'
        : status.phase === 'partial' || (available && !status.complete) ? '전체 기록을 확인하지 못했습니다. 받은 기록만 표시합니다.' : '마지막으로 받은 기록입니다. 최신 목록을 확인해야 합니다.'}</p>}

      {copyFeedback && <p className="journal-live-note" role="status" aria-live="polite">{copyFeedback}</p>}

      {visibleItems.map(({ entry: j, tags }) => {
        const inst = instrumentMap.get(j.code);
        return <article className="journal-entry" key={j.id}>
          <div className="journal-entry-head">
            <div className="journal-entry-meta">
              <strong>{names.get(j.code) ?? '종목명 미확인'} <small>{j.code}</small></strong>
              {inst && <span className="journal-meta-badge">{inst.market} · {inst.sector}</span>}
              {tags.map(tag => (
                <span key={tag} className={`journal-tag-badge ${tag}`}>{JOURNAL_TAG_LABELS[tag]}</span>
              ))}
            </div>
            <time dateTime={j.date}>{new Date(j.date).toLocaleString('ko-KR')}</time>
          </div>
          <p>{j.text}</p>
          <div className="journal-entry-actions">
            <button type="button" className="journal-action-btn" onClick={() => selectTargetFilter(j.code)}>
              이 종목만 보기
            </button>
            <Link className="journal-action-link" to={'/trade?mode=demo&code=' + encodeURIComponent(j.code)}>
              DEMO 매매
            </Link>
            <Link className="journal-action-link" to={'/paper?code=' + encodeURIComponent(j.code)}>
              KIS 모의
            </Link>
            <button type="button" className="journal-action-btn" onClick={() => void copyEntryText(j)}>
              <Copy size={12} aria-hidden="true" />
              {copiedId === j.id ? '복사됨' : '복사'}
            </button>
            <button
              type="button"
              className="journal-action-btn"
              disabled={!server || !names.has(j.code)}
              title={!server ? '서버 연결 확인 후 사용 가능' : !names.has(j.code) ? '미등록 종목은 초안 복제 불가' : undefined}
              onClick={() => cloneEntryToDraft(j)}
            >
              초안 복제
            </button>
          </div>
        </article>;
      })}

      {entries.length > JOURNAL_PAGE_SIZE && (
        <nav className="journal-pagination" aria-label="기록 페이지 이동">
          <span className="journal-page-range">
            {pageStart + 1}–{Math.min(pageStart + JOURNAL_PAGE_SIZE, entries.length)} / 총 {entries.length.toLocaleString('ko-KR')}건
          </span>
          <div className="journal-page-buttons">
            <button
              type="button"
              className="button secondary small-button"
              disabled={currentPage <= 1}
              onClick={() => setPage(Math.max(1, currentPage - 1))}
            >
              이전 페이지
            </button>
            <span className="journal-page-indicator">{currentPage} / {totalPages}</span>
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

      {(current || records.length > 0) && !entries.length && <div className="journal-empty">
        {periodClockMissing ? (
          <>
            <h3>서버 기준 시각을 확인하지 못했습니다</h3>
            <p>서버 기준 시각을 확인하거나 &apos;전체 기간&apos;으로 전환하세요.</p>
            <button
              type="button"
              className="text-link journal-period-fallback-btn"
              onClick={() => selectPeriodFilter('all')}
            >
              전체 기간으로 전환
            </button>
          </>
        ) : (
          <>
            <h3>{records.length ? (current ? '검색 결과가 없습니다' : '받은 기록에서 검색 결과가 없습니다') : '기록이 쌓이면 원칙이 보입니다'}</h3>
            <p>{records.length ? '다른 종목명·코드·본문이나 필터 조건으로 확인해 보세요.' : '종목을 고르고 첫 매매 메모를 남겨보세요.'}</p>
          </>
        )}
      </div>}
    </section>

    <section className="panel journal-compose" aria-labelledby="journal-compose-title">
      <form onSubmit={save}>
        <header className="journal-heading"><h2 id="journal-compose-title">기록 작성</h2>
          <label className="journal-stock">종목<select ref={stockInput} disabled={!instruments.length} value={validStock ? code : ''} onChange={e => { draftRevision.current += 1; setCode(e.target.value); }}>
            {!validStock && <option value="" disabled>{stockPlaceholder}</option>}
            {instruments.map(s => <option value={s.code} key={s.code}>{s.name}</option>)}
          </select></label>
        </header>
        <label className="field" htmlFor="journal-note">매매 메모</label>
        <textarea
          ref={memoInput}
          id="journal-note"
          rows={3}
          required
          maxLength={JOURNAL_MAX_LENGTH}
          disabled={!server}
          value={text}
          placeholder="관찰한 이유나 다음에 지킬 원칙 (Ctrl/Cmd+Enter 저장)"
          onChange={e => { draftRevision.current += 1; setText(e.target.value); }}
          onKeyDown={handleMemoKeyDown}
        />
        <div className="journal-submit">
          <span>{text.length.toLocaleString('ko-KR')} / 2,000</span>
          <button className="button primary" disabled={!current || !validStock || busy}>일지 저장</button>
        </div>
        {feedback && <div className="journal-feedback">
          <p role={feedback.blocked ? 'alert' : undefined}>{feedback.message}</p>
          {feedback.blocked ? <button type="button" onClick={() => void refresh()}>로컬 상태 확인</button> :
            <button type="button" onClick={() => { resetExplorerFilters(); recordsTitle.current?.focus(); void refresh(); }}>전체 기록 확인</button>}
        </div>}

        <div className="journal-char-meter" aria-label="메모 글자수 진행도">
          <div className="journal-char-meter-head">
            <span className={`journal-char-status ${charTone}`}>{charStatusLabel}</span>
            <span className="journal-shortcut-hint">Ctrl/Cmd+Enter 저장</span>
          </div>
          <div className="journal-meter-track" aria-hidden="true">
            <div className={`journal-meter-fill ${charTone}`} style={{ width: `${charPct}%` }} />
          </div>
        </div>

        <div className="journal-templates-box">
          <span className="journal-section-label">원클릭 복기 템플릿</span>
          <div className="journal-templates" role="group" aria-label="원클릭 복기 템플릿">
            {JOURNAL_TEMPLATES.map(template => (
              <button
                key={template.id}
                type="button"
                className="button secondary small-button journal-template-btn"
                disabled={!server}
                onClick={() => applyTemplate(template.body)}
              >
                {template.label}
              </button>
            ))}
          </div>
        </div>

        <div className="journal-stock-context" role="region" aria-label="선택 종목 복기 맥락">
          <div className="journal-context-head">
            <h3>선택 종목 복기 맥락</h3>
            {server && validStock && !current && (
              <span className="journal-context-stale">수신 스냅샷 기준 (최신 아님)</span>
            )}
          </div>
          {!server ? (
            <p className="journal-context-empty">서버 상태 미확인 — 최신 연결 후 종목 맥락을 확인하세요.</p>
          ) : !validStock || !selectedInstrument ? (
            <p className="journal-context-empty">유효한 종목을 선택하세요.</p>
          ) : (
            <>
              <dl className="journal-context-list">
                <div>
                  <dt>종목 · 현재가 (DEMO 기준)</dt>
                  <dd>
                    {selectedInstrument.name} <small>{selectedInstrument.code}</small> · {won(selectedInstrument.price)}원 (
                    <span className={selectedInstrument.change >= 0 ? 'up' : 'down'}>
                      {selectedInstrument.change >= 0 ? '+' : ''}{selectedInstrument.change.toFixed(2)}%
                    </span>
                    )
                  </dd>
                </div>
                <div>
                  <dt>DEMO 보유 · 체결 이력</dt>
                  <dd>
                    {selectedDemoPosition
                      ? `보유 ${selectedDemoPosition.qty.toLocaleString('ko-KR')}주 · 평단 ${formatJournalAveragePrice(selectedDemoPosition.average)}원`
                      : '미보유'}
                    {` · DEMO 체결 ${selectedDemoFilledCount.toLocaleString('ko-KR')}건`}
                  </dd>
                </div>
                <div>
                  <dt>KIS 저장 잔고</dt>
                  <dd>
                    {!kisBalanceKnown
                      ? 'KIS 잔고 미확인'
                      : selectedKisPosition
                        ? `보유 ${selectedKisPosition.qty.toLocaleString('ko-KR')}주 · 평단 ${formatJournalAveragePrice(selectedKisPosition.average)}원`
                        : '미보유 (KIS 저장 잔고 기준)'}
                  </dd>
                </div>
                <div>
                  <dt>이 종목 일지 기록</dt>
                  <dd>{selectedStockJournalCount.toLocaleString('ko-KR')}건{!current ? ' (수신 기준)' : ''}</dd>
                </div>
              </dl>
              <div className="journal-context-links">
                <Link className="text-link" to={'/trade?mode=demo&code=' + encodeURIComponent(code)}>DEMO 매매</Link>
                <Link className="text-link" to={'/paper?code=' + encodeURIComponent(code)}>KIS 모의</Link>
              </div>
            </>
          )}
        </div>
      </form>
    </section>

    <section className="journal-hub" role="region" aria-label="매매일지 복기 분석 및 기록 진단 허브">
      <div className="journal-hub-grid">
        <article className="journal-hub-card">
          <h3>기록 습관 및 보관 한도 진단</h3>
          <div className="journal-capacity-gauge" aria-label="로컬 일지 보관 한도 소진율">
            <div className="journal-gauge-head">
              <span>
                {!server
                  ? '로컬 보관 한도 미확인'
                  : unconfirmedZero
                    ? '수신 0건 (전체 보관 수량 미확인)'
                    : `${records.length.toLocaleString('ko-KR')} / ${JOURNAL_MAX_ENTRIES.toLocaleString('ko-KR')}건 (${capacityPct}%)${snapshotSuffix}`}
              </span>
              <span className={`journal-gauge-badge ${capacityTone}`}>{capacityBadgeLabel}</span>
            </div>
            <div className="journal-meter-track" aria-hidden="true">
              <div className={`journal-meter-fill ${capacityTone}`} style={{ width: `${capacityPct}%` }} />
            </div>
            {server && records.length >= JOURNAL_MAX_ENTRIES && (
              <p className="journal-capacity-warn">보관 한도(2,000건)에 도달해 신규 일지 저장이 차단됩니다. 백업 후 관리하세요.</p>
            )}
          </div>
          <dl className="journal-hub-list">
            <div>
              <dt>최근 7일 · 30일 기록 (KST)</dt>
              <dd>{!server ? '미확인' : recent7dCount === null || recent30dCount === null ? '기준 시각 미확인' : unconfirmedZero ? '미확인 (수신 0건)' : `${recent7dCount.toLocaleString('ko-KR')}건 · ${recent30dCount.toLocaleString('ko-KR')}건${!current ? ' (수신 기준)' : ''}`}</dd>
            </div>
            <div>
              <dt>KST 연속 기록 일수</dt>
              <dd>{!server ? '미확인' : streakDays === null ? '기준 시각 미확인' : unconfirmedZero ? '미확인 (수신 0건)' : `${streakDays.toLocaleString('ko-KR')}일${!current ? ' (수신 기준)' : ''}`}</dd>
            </div>
            <div>
              <dt>평균 메모 길이</dt>
              <dd>{!server ? '미확인' : unconfirmedZero ? '미확인 (수신 0건)' : records.length === 0 ? '기록 없음' : `${averageLength.toLocaleString('ko-KR')}자${!current ? ' (수신 기준)' : ''}`}</dd>
            </div>
            <div>
              <dt>구조화 태그 포함 비율</dt>
              <dd>{!server ? '미확인' : unconfirmedZero ? '미확인 (수신 0건)' : records.length === 0 ? '기록 없음' : `${taggedCount.toLocaleString('ko-KR')}건 / ${records.length.toLocaleString('ko-KR')}건 (${taggedPct}%)${!current ? ' (수신 기준)' : ''}`}</dd>
            </div>
          </dl>
        </article>

        <article className="journal-hub-card">
          <h3>종목별 기록 분포 및 미기록 체결 점검</h3>
          <div className="journal-hub-block">
            <span className="journal-section-label">기록 상위 TOP 5 종목 (클릭 시 대상 필터)</span>
            {!server ? (
              <p className="journal-hub-muted">종목별 기록 분포 미확인</p>
            ) : topStocks.length === 0 ? (
              <p className="journal-hub-muted">기록이 쌓이면 종목별 분포가 표시됩니다.</p>
            ) : (
              <ul className="journal-top-list">
                {topStocks.map(item => (
                  <li key={item.code}>
                    <button
                      type="button"
                      className={'journal-top-item' + (effectiveTargetCode === item.code ? ' active' : '')}
                      onClick={() => selectTargetFilter(item.code)}
                    >
                      <span className="journal-top-label">
                        <strong>{item.name}</strong> <small>{item.code}</small>
                      </span>
                      <span className="journal-top-count">{item.count.toLocaleString('ko-KR')}건</span>
                      <span className="journal-top-bar" aria-hidden="true">
                        <span style={{ width: `${Math.max(8, Math.round((item.count / topMaxCount) * 100))}%` }} />
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="journal-hub-block">
            <span className="journal-section-label">복기 미작성 종목 점검</span>
            {!current ? (
              <p className="journal-hub-muted">최신 상태 확인 후 점검</p>
            ) : unloggedStocks.length === 0 ? (
              <p className="journal-hub-muted">
                {kisBalanceKnown
                  ? excludedUnregisteredCount > 0
                    ? `일지 작성 가능 종목 기준 미기록 없음 · 작성 목록 외 보유 ${excludedUnregisteredCount}종목 점검 제외`
                    : '일지 작성 가능 종목 기준 DEMO 보유·체결 및 KIS 저장 잔고 보유 종목 모두 복기 완료 (미기록 없음)'
                  : excludedUnregisteredCount > 0
                    ? `일지 작성 가능 종목 기준 DEMO 보유·체결 미기록 없음 · 작성 목록 외 보유 ${excludedUnregisteredCount}종목 점검 제외 · KIS 저장 잔고 미확인`
                    : '일지 작성 가능 종목 기준 DEMO 보유·체결 미기록 없음 · KIS 저장 잔고 미확인'}
              </p>
            ) : (
              <>
                <div className="journal-unlogged-list">
                  {unloggedStocks.map(item => (
                    <button
                      key={item.code}
                      type="button"
                      className="journal-unlogged-chip"
                      onClick={() => startUnloggedDraft(item.code)}
                    >
                      <strong>{item.name}</strong> <small>{item.code}</small> · {item.reasons.join('/')}
                    </button>
                  ))}
                </div>
                {excludedUnregisteredCount > 0 && (
                  <p className="journal-hub-muted">작성 목록 외 보유 {excludedUnregisteredCount}종목 점검 제외</p>
                )}
                {!kisBalanceKnown && (
                  <p className="journal-hub-muted">KIS 저장 잔고 미확인 — 일지 작성 가능 종목의 DEMO 보유·체결 기준으로 점검했습니다.</p>
                )}
              </>
            )}
          </div>
        </article>

        <article className="journal-hub-card">
          <h3>원장 경계 · 로컬 백업 및 연계 허브</h3>
          <dl className="journal-hub-list">
            <div>
              <dt>일지 저장소 범위</dt>
              <dd>로컬 SQLite 영속 보관 (최대 2,000건 · 메모당 2,000자)</dd>
            </div>
            <div>
              <dt>체결 원장 분리 원칙</dt>
              <dd>매매일지는 개인 회고 메모이며 DEMO·KIS 주문 승인 및 실제 체결 증거가 아닙니다.</dd>
            </div>
            <div>
              <dt>백업 내보내기 대상</dt>
              <dd>
                {!server
                  ? '미확인'
                  : periodClockMissing
                    ? '기간 필터 적용 중 기준 시각 미확인 — 전체 기간 전환 후 백업 가능'
                    : `${entries.length.toLocaleString('ko-KR')}건 (${hasActiveFilter ? '현재 필터 결과' : `${scope} 기록`}) · 서버 POST 0건`}
              </dd>
            </div>
          </dl>
          <div className="journal-export-actions">
            <button
              type="button"
              className="button secondary small-button"
              disabled={!server || entries.length === 0 || periodClockMissing}
              onClick={exportMarkdown}
            >
              <Download size={13} aria-hidden="true" />
              Markdown (.md) 내보내기
            </button>
            <button
              type="button"
              className="button secondary small-button"
              disabled={!server || entries.length === 0 || periodClockMissing}
              onClick={exportCsv}
            >
              <Download size={13} aria-hidden="true" />
              CSV (.csv) 내보내기
            </button>
          </div>
          {exportFeedback && (
            <p className="journal-live-note" role="status" aria-live="polite">{exportFeedback}</p>
          )}
          <div className="journal-hub-links">
            <Link className="text-link" to="/orders">주문·체결</Link>
            <Link className="text-link" to="/portfolio">포트폴리오</Link>
            <Link className="text-link" to="/risk">위험관리</Link>
            <Link className="text-link" to="/trade?mode=demo">DEMO 트레이딩</Link>
            <Link className="text-link" to="/paper">KIS 모의 매매</Link>
          </div>
        </article>
      </div>
    </section>
  </div>;
}
const alertFilters = [
  { key: 'level', label: '중요도', options: [['info', '안내'], ['warning', '주의'], ['error', '오류']] },
  { key: 'env', label: '환경', options: [['demo', 'DEMO'], ['kis-paper', 'KIS 모의'], ['shared', '공통 위험'], ['unknown', '미확인']] },
  { key: 'read', label: '읽음 상태', options: [['unread', '미읽음'], ['read', '읽음']] },
] as const;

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

export function Alerts() {
  const { state, act, status, server, realtime, available, busy } = useWorkbench();
  const [params, setParams] = useSearchParams();
  const [feedback, setFeedback] = useState('');
  const selection = alertFilters.map(group => group.options.find(([id]) => id === params.get(group.key))?.[0] ?? 'all');
  const [level, environment, read] = selection;
  const received = Boolean(server);
  const initialLoading = !received && status.phase === 'loading';
  const current = received && available && status.complete;
  const partial = received && (status.phase === 'partial' || (available && !status.complete));
  const events = received ? state.events : [];
  const rows = events.filter(e => (level === 'all' || e.level === level)
    && (environment === 'all' || (e.environment ?? 'unknown') === environment)
    && (read === 'all' || e.read === (read === 'read')));
  const unreadIds = rows.filter(e => !e.read).map(e => e.id);
  const filtered = level !== 'all' || environment !== 'all' || read !== 'all';
  const realtimePhase = received && realtime ? { stopped: '미연결', connecting: '연결 중', reconciling: '대조 필요', ready: '대조 완료', disconnected: '수신 중단', error: '오류' }[realtime.phase] : '상태 미확인';
  const urgent = realtime?.phase === 'error' || realtime?.phase === 'disconnected' || realtime?.phase === 'reconciling'
    || Boolean(realtime?.required && !realtime.ordersAllowed);
  const realtimeDetails = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (received && urgent && realtimeDetails.current) realtimeDetails.current.open = true;
  }, [received, urgent]);

  function updateFilter(key?: string, value?: string) {
    const next = new URLSearchParams(params);
    if (!key) alertFilters.forEach(group => next.delete(group.key));
    else if (value && value !== 'all') next.set(key, value);
    else next.delete(key);
    setFeedback('');
    setParams(next, { replace: true });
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

  return <Panel className="alerts-page" title="워크스페이스 이벤트" action={
    <button className="button secondary" disabled={!current || busy || !unreadIds.length} onClick={() => void markVisibleRead()}>
      <Check size={16} aria-hidden="true" />{current ? `이 목록 ${unreadIds.length}건 읽음 처리` : '이 목록 읽음 처리'}
    </button>
  }>
    <div className="alerts-filters">{alertFilters.map((group, index) => <div key={group.key}>
      <label htmlFor={`alerts-${group.key}`}>{group.label}</label>
      <select id={`alerts-${group.key}`} value={selection[index]} onChange={e => updateFilter(group.key, e.target.value)}>
        <option value="all">전체</option>{group.options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </div>)}</div>
    <div className="alerts-scope"><span role="status">{received && <>수신 {events.length}건 중 표시 {rows.length}건 · 이 목록 미읽음 {unreadIds.length}건</>}</span>
      <small>최근 최대 1,000건 · 읽음만 로컬에 저장 · 외부 발송 없음</small>
    </div>
    {feedback && <p className="alerts-feedback" role="status">{feedback}</p>}
    {!current && <p className={initialLoading ? 'alerts-feedback' : 'alerts-warning'} role="status">{!received
      ? initialLoading ? '이벤트를 불러오는 중입니다.' : '이벤트 수신 여부 미확인 · 로컬 서버 연결을 다시 확인하세요.'
      : `${partial ? '이벤트 일부 수신' : '최신 이벤트 미확인'} · 받은 기록만 표시합니다. 추가 이벤트가 누락될 수 있어 읽음 저장을 중단합니다.`}
      {received && status.lastSuccessAt && <> 마지막 전체 확인 <time dateTime={status.lastSuccessAt}>{new Date(status.lastSuccessAt).toLocaleString('ko-KR')}</time></>}
    </p>}
    {received && urgent && <p className="alerts-warning" role="alert">{!current && '마지막 수신 기준 · '}KIS 실시간 {realtimePhase}
      {realtime?.required && !realtime.ordersAllowed && ' · 실시간 기준 신규 주문 차단'} · <Link to="/paper">KIS 대조 화면</Link>
    </p>}
    <details className="alerts-realtime" ref={realtimeDetails}><summary>{received && realtime && !current && '마지막 수신 기준 · '}KIS 실시간 {realtimePhase} 상세</summary><RealtimeStatus /></details>
    {rows.map(e => {
      const cause = alertCause(e);
      return <article className={`event ${e.read ? 'read' : ''}`} key={e.id}>
        <div>
          <div className="alerts-meta"><span className={`alert-level ${e.level}`}>{{ info: '안내', warning: '주의', error: '오류' }[e.level]}</span>
            <span>{e.environment ? { 'kis-paper': 'KIS 모의', shared: '공통 위험', demo: 'DEMO' }[e.environment] : '환경 미확인'}</span>
            <span>{e.read ? '읽음' : '미읽음'}</span><time dateTime={e.time}>{new Date(e.time).toLocaleString('ko-KR')}</time>
          </div>
          <h3>{!e.read && <span className="unread-dot" aria-hidden="true" />}{e.title}</h3>
          <p>{e.detail}</p>
          {cause && <Link to={cause.to} className="text-link alerts-cause">{cause.label} 원인 화면</Link>}
          {e.requestId && <details className="alerts-request"><summary>요청 ID</summary><code>{e.requestId}</code></details>}
        </div>
      </article>;
    })}
    {!rows.length && (current || events.length > 0) && <Empty title={events.length ? '조건에 맞는 이벤트가 없습니다' : '아직 이벤트가 없습니다'}>
      {events.length && filtered ? <button className="text-link" onClick={() => updateFilter()}>필터 초기화</button> : '주문·전략·위험관리 동작이 이곳에 기록됩니다.'}
    </Empty>}
  </Panel>;
}
export { DataStatus } from './DataInventory';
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
export function Settings() {
  const { state, act, busy, available, connection, realtime, paperRisk, refresh, server, serverNow, status } = useWorkbench();
  const [checking, setChecking] = useState(false);
  const previousCheckStart = useRef<string | null>(null);
  const [params, setParams] = useSearchParams();
  const showGuide = params.get('guide') === 'setup';
  const [refreshState, setRefreshState] = useState<'idle' | 'pending' | 'settled' | 'confirmed' | 'unavailable'>('idle');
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
  const authentication = authenticationStatus(connection.authentication, serverNow);
  const retrySeconds = authentication.retryAt ? Math.max(0, Math.ceil((Date.parse(authentication.retryAt) - serverNow) / 1000)) : 0;
  const elapsed = connection.checkStartedAt ? Math.max(0, Math.floor((serverNow - Date.parse(connection.checkStartedAt)) / 1000)) : 0;
  const loading = checking || connection.status.phase === 'loading';
  const confirmedProgress = connection.status.phase === 'loading' && connection.checkStartedAt !== null
    && (!checking || connection.checkStartedAt !== previousCheckStart.current);
  const currentBalance = available && connection.status.phase === 'ready' && connection.status.complete && Boolean(connection.balance) && !loading;
  const time = (value: string | null) => value ? new Date(value).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' }) : '없음';
  const injectionLabel = { unverified: '미확인', missing: '미주입', invalid: '설정 형식 오류', present: '필수 값 있음' }[connection.injection.phase];
  const authLabel = { unverified: '미확인', loading: '인증 중', ready: '토큰 발급됨', expired: '만료·갱신 필요', error: '인증 실패' }[authentication.phase];
  const balanceLabel = { disconnected: '미조회', loading: '조회 중', ready: '전체 조회 확인', stale: '다시 조회 필요', partial: '일부만 수신', error: '조회 실패' }[connection.status.phase];
  const injectionFailure: ConnectionFailure | null = connection.injection.phase === 'missing' || connection.injection.phase === 'invalid' ? { kind: connection.injection.phase, message: '서버 필수 환경변수와 계좌 형식을 확인하세요.' } : null;
  const setupBlocked = available && injectionFailure !== null;
  const failure = available && !loading ? injectionFailure ?? connection.failure ?? authentication.failure : null;
  const balance = connection.balance;
  const portfolio = balance ? portfolioValue(balance.cash, balance.positions) : null;
  const formatProfit = (value: number | null) => {
    if (value === null) return { text: '평가 불가', tone: undefined as 'up' | 'down' | undefined };
    const rounded = Math.round(value);
    if (rounded > 0) return { text: `+${won(rounded)}원`, tone: 'up' as const };
    if (rounded < 0) return { text: `${won(rounded)}원`, tone: 'down' as const };
    return { text: '0원', tone: undefined };
  };
  const portfolioProfit = formatProfit(portfolio ? portfolio.profit : null);
  const realtimePhaseLabels = {
    stopped: '미연결',
    connecting: '연결 중',
    reconciling: 'REST 대조 필요',
    ready: 'REST 대조 완료',
    disconnected: '수신 중단',
    error: '오류',
  } as const;
  const realtimePhaseLabel = available && realtime ? (realtimePhaseLabels[realtime.phase] ?? '상태 미확인') : '상태 미확인';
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
  const summary = overview();
  const checkDisabled = !available || setupBlocked || busy || loading || retrySeconds > 0;
  function toggleGuide() {
    const next = new URLSearchParams(params);
    if (showGuide) next.delete('guide');
    else next.set('guide', 'setup');
    setParams(next, { replace: true, preventScrollReset: true });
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
  const guideButton = <button key="guide" type="button" className={`button ${setupBlocked ? 'primary' : 'secondary'}`} aria-expanded={showGuide}
    aria-controls="connection-guide" onClick={toggleGuide}>연결 설정 방법<ChevronDown size={15} aria-hidden="true" /></button>;
  const checkButton = <button key="check" type="button" className={`button ${checkDisabled ? 'secondary' : 'primary'}`} disabled={checkDisabled}
    aria-describedby={available && retrySeconds > 0 ? 'settings-retry' : 'settings-summary-detail'} onClick={() => void check()}><Wallet size={17} aria-hidden="true" />KIS 모의 잔고 조회</button>;
  return <div className="settings-page">
    <section className="settings-overview" aria-label="모의 계좌 연결">
      <div className="settings-task">
        <header className="settings-provider"><span className="settings-provider-icon"><Landmark size={20} aria-hidden="true" /></span>
          <strong>한국투자증권</strong><Badge>모의 계좌</Badge>
        </header>
        <div className={`settings-summary ${summary.tone}`} role="status" aria-label={failure ? '연결 복구 안내' : '현재 연결 상태'}>
          <h2>{summary.title}</h2><p id="settings-summary-detail">{summary.detail}</p>
        </div>
        {available && retrySeconds > 0 && <p id="settings-retry">{retrySeconds}초 후 다시 조회할 수 있습니다.</p>}
        <div className="settings-actions">
          {setupBlocked ? guideButton : checkButton}
          <button type="button" className={`button ${!available && !initialLoad ? 'primary' : 'secondary'}`} disabled={refreshState === 'pending'}
            aria-describedby="settings-refresh-effect" onClick={() => void refreshStatus()}>
            <RefreshCw size={15} aria-hidden="true" />로컬 서버 상태 새로고침</button>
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
          <div role="group" aria-label="서버 필수 설정 상태"><span><Settings2 size={16} aria-hidden="true" />서버 키·계좌 설정</span>
            <Badge>{available ? injectionLabel : '서버 상태 확인 필요'}</Badge></div>
          <div role="group" aria-label="KIS 인증 상태"><span><ShieldCheck size={16} aria-hidden="true" />KIS 인증</span>
            <Badge tone={available && authentication.phase === 'ready' ? 'teal' : 'neutral'}>{available ? authLabel : '서버 상태 확인 필요'}</Badge></div>
          <div role="group" aria-label="모의 잔고 조회 상태"><span><Wallet size={16} aria-hidden="true" />잔고 조회</span>
            <Badge tone={currentBalance ? 'teal' : 'neutral'}>{!available ? '서버 상태 확인 필요' : loading ? '조회 중' : balanceLabel}</Badge></div>
        </div>
        {available && loading && <p className="settings-progress">{confirmedProgress
          ? `확인한 페이지: ${connection.status.pages} · 경과 ${elapsed}초`
          : '서버의 조회 진행 상태를 기다리고 있습니다.'}</p>}
      </section>
      <div id="connection-guide" className="settings-guide" hidden={!showGuide}>
        <h3>모의 계좌 연결 방법</h3>
        <ol>
          <li>한국투자증권에서 모의투자 API를 신청하고 모의 전용 키와 계좌를 준비하세요.</li>
          <li>Infisical의 <code>dev /kis</code>에 {available && missingSettings && missingFields.length > 0
            ? <>누락된 항목을 등록하세요. <code>{missingFields.join(', ')}</code>.</>
            : <>모의 계좌의 <code>KIS_APP_KEY</code>, <code>KIS_APP_SECRET</code>, <code>KIS_CANO</code>, <code>KIS_ACNT_PRDT_CD</code>를 등록하세요.</>}
            {' '}계좌번호는 앞 8자리, 상품코드는 2자리입니다.</li>
          <li>프로젝트 폴더에서 <code className="connection-command">npm run dev</code>로 서버를 다시 실행하세요. 로그인 오류가 있으면 터미널에서 Infisical에 다시 로그인하세요.</li>
        </ol>
        <p>비밀값은 Infisical에서만 관리하세요. 서버를 다시 실행한 뒤 로컬 서버 상태를 새로고침하세요.</p>
      </div>
    </section>
    {balance && <Panel title="모의 계좌 잔고" className="settings-balance" action={<Badge tone={currentBalance ? 'teal' : 'neutral'}>{currentBalance ? '조회 완료' : '이전 조회 잔고'}</Badge>}>
      <p className="settings-hint">조회 기준 (한국시간) <time dateTime={connection.status.lastSuccessAt ?? undefined}>{time(connection.status.lastSuccessAt)}</time></p>
      <dl className="settings-cash"><dt>예수금</dt><dd>{won(balance.cash)}원</dd></dl>
      <dl className="settings-balance-summary" aria-label="모의 계좌 평가 요약">
        <div>
          <dt>총 평가자산</dt>
          <dd>{portfolio && portfolio.total !== null ? <>{`${won(portfolio.total)}원`}<small className="settings-summary-note">예수금+평가</small></> : '평가 불가'}</dd>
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
      {balance.positions.length ? <>
        <h3>보유 종목 <span>{balance.positions.length}개</span></h3>
        <ul className="settings-holdings">{balance.positions.map(p => {
          const priced = p.price !== null && p.price > 0;
          const posProfit = formatProfit(priced ? p.qty * (p.price! - p.average) : null);
          return <li key={p.code}>
            <div className="settings-stock">
              <strong>{p.name}</strong>
              <small>{p.code}</small>
              <Link className="text-link settings-stock-link" to={'/paper?code=' + encodeURIComponent(p.code)}>모의 매매 ↗</Link>
            </div>
            <dl>
              <div><dt>보유 수량</dt><dd>{p.qty.toLocaleString('ko-KR')}주</dd></div>
              <div><dt>평균 매입가</dt><dd>{`${p.average.toLocaleString('ko-KR', { maximumFractionDigits: 20 })}원`}</dd></div>
              <div><dt>현재가</dt><dd>{p.price === null ? '평가 불가' : `${won(p.price)}원`}</dd></div>
              <div><dt>평가액</dt><dd>{priced ? `${won(p.qty * p.price!)}원` : '평가 불가'}</dd></div>
              <div><dt>평가손익</dt><dd className={posProfit.tone}>{posProfit.text}</dd></div>
              {p.sellable !== undefined && <div><dt>주문가능 수량</dt><dd>{p.sellable.toLocaleString('ko-KR')}주</dd></div>}
            </dl>
          </li>;
        })}</ul></> : <p className="settings-no-holdings">{currentBalance ? '보유 종목 없음' : '이전 조회 시 보유 종목 없음'}</p>}
      <div className="settings-balance-links">
        <Link className="text-link" to="/portfolio">포트폴리오 상세 ↗</Link>
        <Link className="text-link" to="/paper">KIS 주문 대조 ↗</Link>
      </div>
    </Panel>}
    <Panel title="워크스페이스 연결·운영 설정 현황" className="settings-hub">
      <div className="settings-hub-grid">
        <section className="settings-hub-card" aria-label="KIS 실시간 및 토큰 상태">
          <h3>KIS 실시간 · 인증 유효성</h3>
          <dl className="settings-hub-list">
            <div><dt>토큰 상태</dt><dd>{available ? authLabel : '서버 상태 확인 필요'}</dd></div>
            <div><dt>토큰 재확인 기한</dt><dd>{available ? time(authentication.validUntil) : '미확인'}</dd></div>
            <div><dt>실시간 WebSocket</dt><dd>{realtimePhaseLabel}</dd></div>
            <div><dt>구독 종목 / 주문 허용</dt><dd>{!available || !realtime ? '미확인' : `${realtime.code ?? '구독 없음'} · ${realtime.ordersAllowed ? '실시간 주문 허용' : '실시간 주문 차단'}`}</dd></div>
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
            <div><dt>KIS 수동 주문 상한 / 불명 건수</dt><dd>{available ? `1회 ${state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY}주 · ${paperRisk ? `불명·전송 중 ${paperRisk.unresolvedCount}건` : '불명·전송 중 미확인'}` : '미확인'}</dd></div>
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
            <div><dt>당일 KIS 주문 대조</dt><dd>{available && paperRisk?.orders ? time(paperRisk.orders.observedAt) : '미대조'}</dd></div>
          </dl>
          <div className="settings-hub-links">
            <Link className="text-link" to="/settings/trading">매매 설정 · 전용 계약 ↗</Link>
            <Link className="text-link" to="/strategies?environment=kis-paper">KIS 전략 스튜디오 ↗</Link>
            <Link className="text-link" to="/data">데이터 상태 · 동기화 ↗</Link>
          </div>
        </section>
      </div>
    </Panel>
    <details className="settings-technical">
      <summary><Server size={17} aria-hidden="true" />서버·인증 상세 정보<ChevronDown size={16} aria-hidden="true" /></summary>
      <div className="settings-technical-body">
        <div><h3>실행 서버</h3>
          <dl className="settings-server" aria-label="실행 서버 식별">
            <dt>모의 API</dt><dd><code>openapivts.koreainvestment.com</code></dd>
            <dt>비밀정보 경로</dt><dd>Infisical · dev /kis</dd>
            <dt>자동 주입·공시 경로</dt><dd>Universal Auth (.secrets/infisical-dev.json) · 공시 dev /stock</dd>
            <dt>서버 시작 (한국시간)</dt><dd>{server ? time(server.startedAt) : '미확인'}</dd>
            <dt>인스턴스</dt><dd>{server?.instanceId.slice(0, 8) ?? '미확인'}</dd>
          </dl>
          <p>필수 값과 계좌 형식만 검사합니다. 주입 출처 미확인. 키를 바꾸면 서버를 다시 실행하세요.</p>
        </div>
        <div><h3>마지막 관측 기록 (한국시간)</h3>
          <dl className="settings-server">
            <dt>토큰 발급</dt><dd>{time(authentication.lastSuccessAt)}</dd><dt>토큰 재확인</dt><dd>{time(authentication.validUntil)}</dd>
            <dt>잔고 전체 조회</dt><dd>{time(connection.status.lastSuccessAt)}</dd><dt>확인한 페이지</dt><dd>{connection.status.pages}</dd>
            <dt>최근 잔고 관측</dt><dd>{time(connection.status.observedAt)}</dd>
            <dt>잔고 신선도·제한시간</dt><dd>60초 유효 · 조회 제한 {connection.balanceSeconds ?? 120}초</dd>
          </dl>
          {available && connection.status.error && !loading && <p>{connection.status.error}</p>}
          {failure && failure.message !== connection.status.error && <p>{failure.message}</p>}
          <p>이 화면은 KIS 모의 계좌만 조회합니다. 로컬 데모 잔고와 별개이며 실전 전환은 지원하지 않습니다.</p>
        </div>
      </div>
    </details>
  </div>;
}
