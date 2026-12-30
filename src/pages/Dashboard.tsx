import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeftRight,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  Clock,
  Copy,
  Download,
  Radar,
  Star,
} from 'lucide-react';
import { DashboardHelpPanel } from '../components/DashboardHelpPanel';
import {
  AccountAllocationMiniBar,
  PerformanceMiniCurveSvg,
  WatchlistSparklineSvg,
} from '../components/DashboardMiniVisuals';
import { Badge, Change, Chart, DataStatusLine, PageLink, Stat, confirmedAt, phaseLabels } from '../components/ui';
import {
  AUTOPILOT_HALT_GUIDANCE,
  formatAutopilotHaltElapsedLabel,
  isAlertingChannelExplicitlyDisabled,
} from '../components/paper-autopilot-helpers';
import { useServerNow, useWorkbench } from '../context';
import { copyToClipboard } from '../lib/clipboard';
import { downloadLocalFile } from '../lib/download';
import { usePageVisibility } from '../lib/usePageVisibility';
import { masterDataSchema } from '../../shared/market-data';
import { won, type Instrument } from '../../shared/model';
import { performanceSnapshotSchema, type DailyEquityPoint } from '../../shared/performance';
import {
  applyKisLiveWsPrices,
  portfolioValue,
  resolveKisCashBreakdown,
} from '../../shared/portfolio';
import {
  buildAccountAllocationBar,
  buildActionRadar,
  buildDashboardDiagnosticMarkdown,
  buildDashboardDiagnosticPayload,
  buildDemoBaselineSummary,
  buildMasterWatchlistLookup,
  buildPerformanceMiniCurve,
  buildTodayTodoItems,
  buildWatchlistSparkline,
  computeAllocationSummary,
  computeDemoExposure,
  computeDemoRiskMetrics,
  computeKisExposure,
  computeKisPendingBuyReserved,
  computeStrategySummary,
  dedupeImportantAlerts,
  evaluateOrdersFreshness,
  evaluateRealtimeGate,
  filterAndSortWatchlist,
  formatAccountMoneyState,
  formatMoney,
  formatServerFileStamp,
  formatServerNowKst,
  formatTodayTodoOverflowSummary,
  formatWeight,
  getValidServerNow,
  isMasterSnapshotReady,
  resolveMasterWatchlistEntries,
  selectTopHoldings,
  summarizeMorningPlan,
  type DashboardPrimaryEnv,
  type MasterWatchlistMeta,
  type MorningSummaryResponse,
} from './dashboard-helpers';
import './dashboard-v2.css';
import '../components/portfolio/portfolio-performance.css';

/** 마스터 관심종목 미준비(loading·빈 sources·일시 오류) 시 무한 루프 없는 제한 백오프 간격(ms). */
const MASTER_RETRY_DELAYS_MS = [1500, 3000, 6000] as const;

/**
 * 합성 시세 종목 목록 테이블 (타 화면/호환 re-export용 유지).
 */
export function InstrumentTable({ instruments }: { instruments: Instrument[] }) {
  const { state, connection, act, busy, available } = useWorkbench();
  const currentBalance = available && connection.connected && connection.status.phase === 'ready' && connection.status.complete;
  const demoHeld = useMemo(
    () => new Set(state.positions.filter(p => p.qty > 0).map(p => p.code)),
    [state.positions],
  );
  const kisHeld = useMemo(
    () => new Set((connection.balance?.positions ?? []).filter(p => p.qty > 0).map(p => p.code)),
    [connection.balance],
  );

  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>관심</th>
            <th>종목명 / 코드</th>
            <th>현재가</th>
            <th>등락률</th>
            <th className="spark-header">가격 흐름 <span className="muted">· 합성</span></th>
            <th>거래량</th>
            <th><span className="sr-only">종목 열기</span></th>
          </tr>
        </thead>
        <tbody>
          {instruments.map(s => {
            const hasDemo = demoHeld.has(s.code);
            const hasKis = available && kisHeld.has(s.code);
            const hasKisCurrent = hasKis && currentBalance;
            const hasKisStale = hasKis && !currentBalance;
            return (
              <tr key={s.code}>
                <td>
                  <button
                    type="button"
                    className={`star-button ${state.watchlist.includes(s.code) ? 'selected' : ''}`}
                    aria-label={`${s.name} 관심 ${state.watchlist.includes(s.code) ? '해제' : '등록'}`}
                    disabled={busy || !available}
                    onClick={() => void act('watchlist', { code: s.code }).catch(() => {})}
                  >
                    <Star size={17} />
                  </button>
                </td>
                <td>
                  <Link className="stock-name" to={`/trade?code=${s.code}`}>
                    {s.name}
                    <small>
                      {s.code}
                      <span>{s.market}</span>
                    </small>
                  </Link>
                  {(hasDemo || hasKisCurrent || hasKisStale) && (
                    <div className="dash-held-row">
                      {hasDemo && <span className="dash-held-badge demo">DEMO 보유</span>}
                      {hasKisCurrent && <span className="dash-held-badge kis">KIS 보유</span>}
                      {hasKisStale && (
                        <span className="dash-held-badge kis-stale" title="이전 전체 성공 KIS 잔고 기준 · 최신 아님">
                          KIS 이전 보유
                        </span>
                      )}
                    </div>
                  )}
                </td>
                <td className="number">{won(s.price)}</td>
                <td><Change value={s.change} /></td>
                <td className="spark-cell">
                  <Chart
                    values={s.history.slice(-30)}
                    height={35}
                    color={s.change >= 0 ? 'var(--red)' : 'var(--blue)'}
                    area={false}
                    label={`${s.name} 합성 가격 추이`}
                  />
                </td>
                <td className="number muted">{(s.volume / 10000).toFixed(1)}만</td>
                <td>
                  <div className="dash-table-links">
                    <Link className="table-action" to={`/trade?code=${s.code}`} aria-label={`${s.name} 트레이딩`}>
                      <ArrowUpRight size={17} />
                    </Link>
                    <Link className="dash-paper-link" to={`/paper?code=${s.code}`} aria-label={`${s.name} KIS 모의 매매`}>
                      모의
                    </Link>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * `/dashboard` Phase 1 모던 핀테크 클린 라이트 실전 홈.
 *
 * - 기본 주 환경은 KIS 모의(65:35 비대칭 히어로)이며 단절·오프라인 시 DEMO로 자동 승격하지 않는다.
 * - 우측 35% `오늘 할 일` 레일에 중요 알림·거래 상태·장전 계획 승격·액션 레이더를 중복 제거 통합(최대 3건)한다.
 * - 보조 환경은 금액을 노출하지 않는 저채도 1줄 스트립으로 대칭 유지하며, 클릭 시 `KIS 모의 ↔ DEMO 합성`을 전환한다.
 * - 진입·새로고침·폴링·환경 전환·도움말·진단 백업 전 과정이 `POST` 0건(100% 읽기 전용)으로 동작한다.
 */
export function Dashboard() {
  const { state, status, connection, paperRisk, performanceSummary, available, realtime, autopilot, server } = useWorkbench();
  const serverNow = useServerNow();
  const isVisible = usePageVisibility();

  // 순수 React 세션 메모리 UI 상태 (서버 쓰기 0건, 재진입·새로고침 시 항상 KIS 모의 기본 복귀)
  const [primaryEnv, setPrimaryEnv] = useState<DashboardPrimaryEnv>('kis');
  // 반응형(<=1040px) 여부에 따라 시각 순서와 DOM/Tab 포커스 순서를 100% 일치시킨다.
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 1040px)').matches
      : false,
  );
  // 모바일(<=700px)에서는 첫 화면 가독성(>=11px · 링크 >=24px)과 히어로 동시 노출을 위해 오늘 할 일을 상위 2건으로 압축한다.
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 700px)').matches
      : false,
  );
  const [helpOpen, setHelpOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mqCompact = window.matchMedia('(max-width: 1040px)');
    const mqMobile = window.matchMedia('(max-width: 700px)');
    const sync = () => {
      setIsCompactViewport(mqCompact.matches);
      setIsMobileViewport(mqMobile.matches);
    };
    sync();
    mqCompact.addEventListener('change', sync);
    mqMobile.addEventListener('change', sync);
    return () => {
      mqCompact.removeEventListener('change', sync);
      mqMobile.removeEventListener('change', sync);
    };
  }, []);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const backupDetailsRef = useRef<HTMLDetailsElement>(null);
  const [backupFeedback, setBackupFeedback] = useState('');

  // 장전 운용 계획 1줄 요약용 읽기 전용 GET /api/morning 상태 (승인 POST 0건)
  const [morningView, setMorningView] = useState<MorningSummaryResponse>({ report: null });
  const [morningLoaded, setMorningLoaded] = useState(false);
  const [morningLoadError, setMorningLoadError] = useState(false);
  const [morningVersion, setMorningVersion] = useState(0);

  useEffect(() => {
    if (!available || !isVisible) return;
    const controller = new AbortController();
    void fetch('/api/morning', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const data: MorningSummaryResponse = await response.json();
        if (!controller.signal.aborted) {
          setMorningView(data);
          setMorningLoaded(true);
          setMorningLoadError(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setMorningLoadError(true);
          setMorningLoaded(true);
        }
      });
    const timer = window.setTimeout(() => setMorningVersion(v => v + 1), 10000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [available, isVisible, server?.instanceId, morningVersion]);

  useEffect(() => {
    if (!backupFeedback) return;
    const timer = window.setTimeout(() => setBackupFeedback(''), 5000);
    return () => window.clearTimeout(timer);
  }, [backupFeedback]);

  function handleSwitchEnv(nextEnv: DashboardPrimaryEnv) {
    setPrimaryEnv(nextEnv);
    if (window.scrollY > 0) {
      window.scrollTo(0, 0);
    }
  }

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  // 엄격한 serverNow 단조 시계 가드 (기기 시계 호출 0회)
  const validServerNow = getValidServerNow(serverNow);
  const realtimeGate = evaluateRealtimeGate(available, realtime, validServerNow);
  const ordersFresh = evaluateOrdersFreshness(available, paperRisk, validServerNow);

  const demo = useMemo(
    () => portfolioValue(
      state.cash,
      state.positions.map(p => ({
        ...p,
        name: state.instruments.find(s => s.code === p.code)?.name ?? p.code,
        price: state.instruments.find(s => s.code === p.code)?.price ?? null,
      })),
    ),
    [state.cash, state.positions, state.instruments],
  );
  const kisCash = useMemo(
    () => (connection.balance ? resolveKisCashBreakdown(connection.balance) : null),
    [connection.balance],
  );
  const kisWsOverlay = useMemo(
    () => (connection.balance
      ? applyKisLiveWsPrices(
          connection.balance.positions,
          autopilot,
          validServerNow ?? NaN,
          connection.status.lastSuccessAt,
        )
      : null),
    [connection.balance, autopilot, validServerNow, connection.status.lastSuccessAt],
  );
  const kis = useMemo(
    () => (connection.balance && kisCash && kisWsOverlay
      ? portfolioValue(kisCash.effectiveCash, kisWsOverlay.positions)
      : null),
    [connection.balance, kisCash, kisWsOverlay],
  );

  // 중요 알림 중복 압축 (error 우선 + 최신순)
  const totalImportantCount = useMemo(
    () => state.events.filter(e => e.level !== 'info').length,
    [state.events],
  );
  const dedupedAlerts = useMemo(
    () => dedupeImportantAlerts(state.events),
    [state.events],
  );

  const demoStrategies = useMemo(() => state.strategies.filter(s => s.environment !== 'kis-paper'), [state.strategies]);
  const kisStrategies = useMemo(() => state.strategies.filter(s => s.environment === 'kis-paper'), [state.strategies]);
  const strategySummary = useMemo(() => computeStrategySummary(state), [state]);

  const hasLocalSnapshot = available || Boolean(status.lastSuccessAt);
  const localNotice = status.lastSuccessAt
    ? '이전 DEMO 확인값 · 최신 아님'
    : status.phase === 'loading'
      ? 'DEMO 조회 중 · 서버 확인 전'
      : 'DEMO 서버 미확인';
  const currentBalance = available && connection.connected && connection.status.phase === 'ready' && connection.status.complete;

  const hasObservedSnapshot = Boolean(
    server
    || status.lastSuccessAt !== null
    || connection.status.lastSuccessAt !== null
    || connection.status.observedAt !== null
    || connection.balance !== undefined
    || connection.authentication.lastSuccessAt !== null,
  );

  // 위험·노출·액션 레이더·장전 계획·오늘 할 일 집계
  const demoRisk = useMemo(() => computeDemoRiskMetrics(available, state), [available, state]);
  const demoExposure = useMemo(() => computeDemoExposure(available, state, demo), [available, state, demo]);
  const kisExposure = useMemo(
    () => computeKisExposure(available, state, connection, kis, paperRisk, ordersFresh.ordersKnown),
    [available, state, connection, kis, paperRisk, ordersFresh.ordersKnown],
  );

  const hudInput = useMemo(
    () => ({
      available,
      validServerNow,
      state,
      status,
      connection,
      realtime,
      paperRisk,
      realtimeGate,
      ordersFresh,
      demoRisk,
      demoExposure,
      kisExposure,
      strategySummary,
      dedupedAlerts,
      totalImportantCount,
    }),
    [
      available,
      validServerNow,
      state,
      status,
      connection,
      realtime,
      paperRisk,
      realtimeGate,
      ordersFresh,
      demoRisk,
      demoExposure,
      kisExposure,
      strategySummary,
      dedupedAlerts,
      totalImportantCount,
    ],
  );

  const radarItems = useMemo(() => buildActionRadar(hudInput), [hudInput]);
  const morningPlan = useMemo(
    () => summarizeMorningPlan({
      available,
      loaded: morningLoaded,
      loadError: morningLoadError,
      view: morningView,
      validServerNow,
    }),
    [available, morningLoaded, morningLoadError, morningView, validServerNow],
  );
  const todayTodo = useMemo(
    () => buildTodayTodoItems({
      available,
      radarItems,
      dedupedAlerts,
      morningPlan,
      maxItems: isMobileViewport ? 2 : 3,
    }),
    [available, radarItems, dedupedAlerts, morningPlan, isMobileViewport],
  );

  // 3상태 분리 금액 모델 ('0원' / '미확인' / '평가 불가')
  const kisTotalDisplay = formatAccountMoneyState(Boolean(kis), kis?.total, { unconfirmedLabel: '잔고 미확인' });
  const kisProfitDisplay = formatAccountMoneyState(Boolean(kis), kis?.profit, { unconfirmedLabel: '미확인', signed: true });
  const kisCashDisplay = formatAccountMoneyState(Boolean(kis), kis?.cash, { unconfirmedLabel: '미확인' });

  const demoTotalDisplay = formatAccountMoneyState(hasLocalSnapshot, demo.total, { unconfirmedLabel: '미확인' });
  const demoProfitDisplay = formatAccountMoneyState(hasLocalSnapshot, demo.profit, { unconfirmedLabel: '미확인', signed: true });
  const demoAvailableCashDisplay = formatAccountMoneyState(hasLocalSnapshot, demoRisk.availableCash, { unconfirmedLabel: '미확인' });

  // 보유 상위 3행 (모바일 2행은 CSS 미디어쿼리로 제어)
  const kisTopHoldings = useMemo(() => selectTopHoldings(kis, 3), [kis]);
  const demoTopHoldings = useMemo(() => selectTopHoldings(hasLocalSnapshot ? demo : null, 3), [hasLocalSnapshot, demo]);

  // 관심종목 읽기 전용 요약 (보유 배지 포함)
  const watchResult = useMemo(
    () => filterAndSortWatchlist(state.watchlist, state.instruments, '', 'default'),
    [state.watchlist, state.instruments],
  );
  const demoHeld = useMemo(
    () => new Set(state.positions.filter(p => p.qty > 0).map(p => p.code)),
    [state.positions],
  );
  const demoPosByCode = useMemo(() => {
    const map = new Map<string, { qty: number; average: number }>();
    for (const p of state.positions) {
      if (p.qty > 0 && Number.isFinite(p.average) && p.average > 0) {
        map.set(p.code, { qty: p.qty, average: p.average });
      }
    }
    return map;
  }, [state.positions]);
  const kisHeld = useMemo(
    () => new Set((connection.balance?.positions ?? []).filter(p => p.qty > 0).map(p => p.code)),
    [connection.balance],
  );

  // KIS 관측 누적 성과 미니 2D 곡선용 읽기 전용 GET /api/performance?mode=kis&range=all (2거래일 이상 관측 시에만 조건부 조회)
  const serverInstanceKey = server?.instanceId ?? 'local';
  const kisPerfObservedDays = performanceSummary?.observedDays ?? 0;
  const kisPerfFetchKey = available && kisPerfObservedDays >= 2
    ? `${serverInstanceKey}|${kisPerfObservedDays}|${performanceSummary?.currentEquity ?? ''}|${performanceSummary?.baselineDay ?? ''}`
    : '';
  const [kisPerfState, setKisPerfState] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    queryKey: string | null;
    series: DailyEquityPoint[];
  }>({ status: 'idle', queryKey: null, series: [] });

  useEffect(() => {
    if (!kisPerfFetchKey) {
      setKisPerfState({ status: 'idle', queryKey: null, series: [] });
      return;
    }
    if (!isVisible) return;
    const reqKey = kisPerfFetchKey;
    const controller = new AbortController();
    // 조회 키(인스턴스·관측일·현재 평가자산·기준일)가 달라지면 직전 곡선·MDD 잔상을 즉시 숨긴다.
    setKisPerfState(prev =>
      prev.queryKey === reqKey && prev.status === 'ready'
        ? prev
        : { status: 'loading', queryKey: null, series: [] },
    );
    void fetch('/api/performance?mode=kis&range=all', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const parsed = performanceSnapshotSchema.safeParse(await response.json());
        if (!controller.signal.aborted) {
          if (parsed.success && parsed.data.mode === 'kis') {
            setKisPerfState({
              status: 'ready',
              queryKey: reqKey,
              series: parsed.data.series,
            });
          } else {
            setKisPerfState({
              status: 'error',
              queryKey: reqKey,
              series: [],
            });
          }
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setKisPerfState({
            status: 'error',
            queryKey: reqKey,
            series: [],
          });
        }
      });
    return () => {
      controller.abort();
    };
  }, [kisPerfFetchKey, isVisible]);

  // 실제 마스터 관심종목(합성 미수록 코드) 한글 종목명·시장 배지 복원용 읽기 전용 GET /api/data/master
  // - 모든 거래소 출처가 `ready`이고 유효 항목이 준비된 응답만 완료로 래치한다.
  // - `loading`·빈 `sources`·일시 오류 시 무한 루프 없이 제한 백오프(최대 3회)로 재조회해 복구한다.
  const hasMissingSyntheticWatchlist = watchResult.missingSyntheticCodes.length > 0;
  const [masterLookupState, setMasterLookupState] = useState<{
    instanceKey: string | null;
    lookup: ReadonlyMap<string, MasterWatchlistMeta>;
  }>(() => ({ instanceKey: null, lookup: new Map() }));
  const [masterRetryTick, setMasterRetryTick] = useState(0);
  const masterReadyInstanceRef = useRef<string | null>(null);
  const masterRetryCountRef = useRef(0);

  useEffect(() => {
    if (masterLookupState.instanceKey !== null && masterLookupState.instanceKey !== serverInstanceKey) {
      masterReadyInstanceRef.current = null;
      masterRetryCountRef.current = 0;
      setMasterLookupState({ instanceKey: null, lookup: new Map() });
      setMasterRetryTick(0);
    }
  }, [masterLookupState.instanceKey, serverInstanceKey]);

  useEffect(() => {
    if (isVisible && masterReadyInstanceRef.current !== serverInstanceKey) {
      masterRetryCountRef.current = 0;
    }
  }, [isVisible, serverInstanceKey]);

  useEffect(() => {
    if (!available || !isVisible || !hasMissingSyntheticWatchlist) return;
    if (masterReadyInstanceRef.current === serverInstanceKey) return;
    const controller = new AbortController();
    let retryTimer: number | null = null;

    const scheduleBoundedRetry = () => {
      if (controller.signal.aborted) return;
      const attempt = masterRetryCountRef.current;
      if (attempt >= MASTER_RETRY_DELAYS_MS.length) return;
      masterRetryCountRef.current = attempt + 1;
      retryTimer = window.setTimeout(() => {
        if (!controller.signal.aborted) {
          setMasterRetryTick(tick => tick + 1);
        }
      }, MASTER_RETRY_DELAYS_MS[attempt]);
    };

    void fetch('/api/data/master', { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error();
        const parsed = masterDataSchema.safeParse(await response.json());
        if (controller.signal.aborted) return;
        if (!parsed.success) {
          scheduleBoundedRetry();
          return;
        }
        const nextLookup = buildMasterWatchlistLookup(parsed.data);
        setMasterLookupState(prev => ({
          instanceKey: serverInstanceKey,
          lookup:
            nextLookup.size > 0 || prev.instanceKey !== serverInstanceKey
              ? nextLookup
              : prev.lookup,
        }));
        if (isMasterSnapshotReady(parsed.data)) {
          masterReadyInstanceRef.current = serverInstanceKey;
          masterRetryCountRef.current = 0;
        } else {
          scheduleBoundedRetry();
        }
      })
      .catch(() => {
        scheduleBoundedRetry();
      });
    return () => {
      controller.abort();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [available, isVisible, hasMissingSyntheticWatchlist, serverInstanceKey, masterRetryTick]);

  const activeMasterLookup = masterLookupState.instanceKey === serverInstanceKey
    ? masterLookupState.lookup
    : null;
  const resolvedMissingWatchlist = useMemo(
    () => resolveMasterWatchlistEntries(watchResult.filteredMissingCodes, activeMasterLookup),
    [watchResult.filteredMissingCodes, activeMasterLookup],
  );

  // 계좌 자산 구성 비중 미니 바 & KIS/DEMO 경량 성과 시각화 모델
  const kisPendingBuyReserved = useMemo(
    () => computeKisPendingBuyReserved(ordersFresh.ordersKnown, paperRisk),
    [ordersFresh.ordersKnown, paperRisk],
  );
  const kisAllocationBar = useMemo(
    () => buildAccountAllocationBar({
      env: 'kis',
      confirmed: currentBalance,
      hasSnapshot: Boolean(kis),
      totalEquity: kis?.total,
      cash: kis?.cash,
      invested: kis?.invested,
      reservedCash: kisPendingBuyReserved,
      unpricedCount: kis?.unpriced ?? 0,
      hasSettlementCash: Boolean(kisCash?.hasSettlementCash),
    }),
    [currentBalance, kis, kisPendingBuyReserved, kisCash?.hasSettlementCash],
  );
  const isKisPerfCurrent =
    available
    && kisPerfObservedDays >= 2
    && kisPerfState.status === 'ready'
    && kisPerfState.queryKey === kisPerfFetchKey;
  const kisPerfCurve = useMemo(
    () => buildPerformanceMiniCurve(isKisPerfCurrent ? kisPerfState.series : []),
    [isKisPerfCurrent, kisPerfState.series],
  );
  const kisPerfStatusLabel = useMemo(() => {
    if (!available || (kisPerfState.status === 'error' && kisPerfState.queryKey === kisPerfFetchKey)) {
      return '시계열 미확인';
    }
    if (kisPerfObservedDays === 0) return '시계열 관측 전';
    if (kisPerfObservedDays === 1 || (isKisPerfCurrent && kisPerfCurve.reason === 'single_point')) {
      return '단일 시점 · 2거래일부터 곡선';
    }
    if (kisPerfState.status === 'loading' || kisPerfState.queryKey !== kisPerfFetchKey) {
      return '성과 추이 갱신 중';
    }
    return '시계열 관측 전';
  }, [
    available,
    kisPerfObservedDays,
    kisPerfState.status,
    kisPerfState.queryKey,
    kisPerfFetchKey,
    isKisPerfCurrent,
    kisPerfCurve.reason,
  ]);
  const demoAllocationBar = useMemo(
    () => buildAccountAllocationBar({
      env: 'demo',
      confirmed: hasLocalSnapshot,
      hasSnapshot: hasLocalSnapshot,
      totalEquity: demo.total,
      cash: demo.cash,
      invested: demo.invested,
      reservedCash: demoRisk.pendingBuyReserved,
      unpricedCount: demo.unpriced,
    }),
    [hasLocalSnapshot, demo, demoRisk.pendingBuyReserved],
  );
  const demoBaselineSummary = useMemo(
    () => buildDemoBaselineSummary({
      confirmed: hasLocalSnapshot,
      currentEquity: demo.total,
      startingEquity: state.startingEquity,
      unpricedCount: demo.unpriced,
    }),
    [hasLocalSnapshot, demo.total, state.startingEquity, demo.unpriced],
  );

  // 진단·백업 상세 (단일 접힘 <details> 전용)
  const demoAlloc = useMemo(() => computeAllocationSummary(available, demo), [available, demo]);
  const kisAlloc = useMemo(() => computeAllocationSummary(available, kis), [available, kis]);
  const kisBalanceStale = available && Boolean(connection.balance) && !currentBalance;
  const kisEquityDiff = useMemo(() => {
    if (!available || !connection.balance || kis?.total === null || !kis) return null;
    return connection.balance.totalEquity - kis.total;
  }, [available, connection.balance, kis]);
  const kisDailyLoss = useMemo(() => {
    if (!available || !currentBalance || !ordersFresh.ordersKnown || paperRisk?.unresolvedCount !== 0) return null;
    if (paperRisk?.baselineEquity == null || connection.balance?.totalEquity == null) return null;
    return Math.max(0, paperRisk.baselineEquity - connection.balance.totalEquity);
  }, [available, currentBalance, ordersFresh.ordersKnown, paperRisk, connection.balance]);

  function buildCurrentDiagnostic() {
    return buildDashboardDiagnosticPayload({
      available,
      hasObservedSnapshot,
      validServerNow,
      state,
      status,
      connection,
      realtime,
      paperRisk,
      demoPortfolio: demo,
      kisPortfolio: kis,
      realtimeGate,
      ordersFresh,
      demoRisk,
      demoExposure,
      kisExposure,
      strategySummary,
      dedupedAlerts,
      totalImportantCount,
      radarItems,
      missingSyntheticWatchlistCount: watchResult.missingSyntheticCodes.length,
    });
  }

  async function handleCopyMarkdown() {
    const markdown = buildDashboardDiagnosticMarkdown(buildCurrentDiagnostic());
    const copied = await copyToClipboard(markdown);
    if (copied) {
      setBackupFeedback('진단 요약(Markdown)을 클립보드에 복사했습니다. 비밀값·계좌번호·주문번호 0바이트.');
    } else {
      setBackupFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 파일 저장을 이용하세요.');
    }
  }

  function handleExportJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-dashboard-diagnostic-${stamp}.json`;
    const payload = buildCurrentDiagnostic();
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setBackupFeedback(`진단 JSON(${filename})을 로컬로 저장했습니다. 비밀값·계좌번호·주문번호 0바이트 · 서버 전송 없음.`);
  }

  function handleExportMarkdown() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-dashboard-diagnostic-${stamp}.md`;
    const markdown = buildDashboardDiagnosticMarkdown(buildCurrentDiagnostic());
    downloadLocalFile(filename, `${markdown}\n`, 'text/markdown;charset=utf-8');
    setBackupFeedback(`진단 Markdown(${filename})을 로컬로 저장했습니다. 비밀값·계좌번호·주문번호 0바이트 · 서버 전송 없음.`);
  }

  const isKisPrimary = primaryEnv === 'kis';
  const kisHasUnresolved = Boolean(paperRisk && paperRisk.unresolvedCount > 0);
  const autopilotHalted = Boolean(available && autopilot?.phase === 'halted');
  const autopilotHaltGuide =
    autopilotHalted && autopilot?.haltReason
      ? AUTOPILOT_HALT_GUIDANCE[autopilot.haltReason]
      : null;
  const autopilotHaltElapsedLabel =
    autopilotHalted && autopilot ? formatAutopilotHaltElapsedLabel(autopilot) : null;
  const alertingExplicitlyDisabled = autopilotHalted
    ? isAlertingChannelExplicitlyDisabled(state, available)
    : false;
  const activeHoldings = isKisPrimary ? kisTopHoldings : demoTopHoldings;
  // N1: 알림 0건이어도 긴급·주의 레이더(KIS 당일 손실 한도 도달·전략 불명·자율 강제정지 등) 발생 시 모바일 최상단 승격
  const hasMobileSafetyPriority = (
    !available
    || state.risk.halted
    || autopilotHalted
    || dedupedAlerts.length > 0
    || kisHasUnresolved
    || todayTodo.urgentCount > 0
    || todayTodo.items.some(item => item.severity === 'urgent' || item.severity === 'warn')
  );
  const isDemoKisWarn = !isKisPrimary && (kisHasUnresolved || !currentBalance || !ordersFresh.ordersKnown);

  // N2·R3: 잘린 경보·비-알림 긴급 레이더·기타 주의 항목을 이중계산·누락 없이 단일 문구로 요약
  const overflowSummaryText = formatTodayTodoOverflowSummary(todayTodo);

  const heroCard = isKisPrimary ? (
    <section key="dash-hero" className="dash-hero-card" aria-label="KIS 계좌 요약">
      <header className="dash-hero-head">
        <div className="dash-hero-title">
          <h2>KIS 모의 계좌</h2>
          <span className={`dash-env-pill ${currentBalance ? 'ok' : 'warn'}`}>
            REST · {available ? phaseLabels[connection.status.phase] : '로컬 상태 미확인'}
          </span>
        </div>
        <div className="dash-hero-links">
          <PageLink to="/paper">KIS 주문 대조</PageLink>
          <PageLink to="/strategies?environment=kis-paper">KIS 전략 평가 확인</PageLink>
        </div>
      </header>

      <div className="dash-hero-balance">
        <span className="dash-hero-label">
          총 평가자산 <small>{kisCash?.hasSettlementCash ? 'D+2 정산 기준' : '화면 합계'}</small>
          {kisWsOverlay && (
            <Badge tone={kisWsOverlay.feedMode === 'rest' ? 'neutral' : 'teal'}>
              {kisWsOverlay.feedMode === 'ws_all'
                ? 'WS 실시간'
                : kisWsOverlay.feedMode === 'ws_partial'
                  ? `WS 실시간 (${kisWsOverlay.wsAppliedCount}/${kisWsOverlay.activePositionCount}) · REST 병행`
                  : 'REST 스냅샷'}
            </Badge>
          )}
        </span>
        <strong className={`dash-hero-figure${kisTotalDisplay.kind !== 'confirmed' ? ' is-muted' : ''}`}>
          {kisTotalDisplay.text}
        </strong>
        {kisCash?.hasSettlementCash && connection.balance && (
          <span className="dash-cash-breakdown">
            예수금(D+0) {won(kisCash.depositCash)}원
            {kisCash.nextDayCash !== undefined ? ` · D+1 ${won(kisCash.nextDayCash)}원` : ''}
            {' · '}D+2 정산 {won(kisCash.settlementCash!)}원 · API 총평가 {won(connection.balance.totalEquity)}원
          </span>
        )}
      </div>

      <dl className="dash-hero-metrics">
        <div>
          <dt>평가손익</dt>
          <dd className={`number ${kisProfitDisplay.tone}`}>{kisProfitDisplay.text}</dd>
        </div>
        <div>
          {kisCash?.hasSettlementCash ? (
            <>
              <dt title="D+2 가수도정산금 기준">D+2 정산예정금 <small>주문가용 {won(kisCash.tradableCash)}원</small></dt>
              <dd className={`number${kisCash.isSettlementDeficit ? ' down' : ''}`}>{kisCashDisplay.text}</dd>
            </>
          ) : (
            <>
              <dt title="KIS 예수금 기준">주문가능현금 <small>예수금</small></dt>
              <dd className="number">{kisCashDisplay.text}</dd>
            </>
          )}
        </div>
        <div>
          <dt>당일 주문</dt>
          <dd className="number">
            {ordersFresh.ordersKnown ? `미체결 ${ordersFresh.pendingCount}건` : '미체결 미확인'}
            {' · '}
            <strong className={kisHasUnresolved ? 'dash-warn-strong' : undefined}>
              {available && paperRisk ? `불명·전송 중 ${paperRisk.unresolvedCount}건` : '불명·전송 중 미확인'}
            </strong>
          </dd>
        </div>
      </dl>

      {(kis && !currentBalance) || connection.status.error || (kis && kis.unpriced > 0) || Boolean(kisCash?.isSettlementDeficit) || !currentBalance ? (
        <div className="dash-hero-notices" role="status">
          {kisCash?.isSettlementDeficit && (
            <p className="dash-inline-warn">
              D+2 정산예정금 음수({won(kisCash.settlementCash!)}원 · 미수·정산 부족) · 주문 가용 현금 0원
            </p>
          )}
          {kis && !currentBalance && <p className="dash-inline-warn">이전 전체 성공값 · 최신 아님</p>}
          {connection.status.error && <p className="dash-inline-warn">{connection.status.error}</p>}
          {kis && kis.unpriced > 0 && (
            <p className="dash-inline-warn">현재가 누락 {kis.unpriced}종목 · 전체 합계 평가 불가</p>
          )}
          {!currentBalance && (
            <PageLink to="/settings">{available ? 'KIS 연결 점검' : '연결·설정 확인'}</PageLink>
          )}
        </div>
      ) : null}

      <div className="dash-hero-stamps">
        <span>잔고 최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)}</span>
        <span>주문 최종 전체 성공 {confirmedAt(paperRisk?.orders?.observedAt)}</span>
      </div>

      <div className="dash-holdings">
        <div className="dash-subhead">
          <h3>보유 종목 상위 {activeHoldings.totalCount > 0 ? `(${activeHoldings.totalCount}종목)` : ''}</h3>
          <Link className="text-link dash-safe-link" to="/portfolio?environment=kis-paper">
            전체 보유 보기
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
        {activeHoldings.rows.length > 0 ? (
          <ul className="dash-holding-list" aria-label="KIS 보유 종목 상위">
            {activeHoldings.rows.map(row => (
              <li key={row.code} className="dash-holding-row">
                <Link className="dash-holding-name" to={`/paper?code=${encodeURIComponent(row.code)}`}>
                  <strong>{row.name}</strong>
                  <small>
                    {row.code} · {row.qty.toLocaleString('ko-KR')}주
                    {kisWsOverlay?.feedMode === 'ws_partial'
                      ? ` · ${kisWsOverlay.sourceByCode.get(row.code) === 'ws' ? 'WS 실시간' : 'REST 스냅샷'}`
                      : ''}
                  </small>
                </Link>
                <div className="dash-holding-nums">
                  <span className="number">{formatMoney(row.value)}</span>
                  <span className={`number dash-holding-rate ${row.returnTone}`}>{row.returnRateText}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="dash-holding-empty">
            {kis ? '보유 종목이 없습니다.' : '전체 잔고 확인 후 보유 상위 종목을 표시합니다.'}
          </p>
        )}
      </div>

      <AccountAllocationMiniBar model={kisAllocationBar} testId="kis-allocation-mini-bar" />

      <div
        className={`dash-perf-bar${kisPerfCurve.renderable ? ' has-curve' : ''}`}
        role="group"
        aria-label="KIS 관측 누적 성과 요약"
      >
        <div className="dash-perf-bar-top">
          <div className="dash-perf-metrics">
            <span>
              관측 누적{' '}
              {performanceSummary && performanceSummary.totalReturnPct !== null ? (
                <strong
                  className={
                    performanceSummary.totalReturnPct > 0
                      ? 'up'
                      : performanceSummary.totalReturnPct < 0
                        ? 'down'
                        : ''
                  }
                >
                  {performanceSummary.totalReturnPct > 0 ? '+' : ''}
                  {performanceSummary.totalReturnPct.toFixed(2)}%
                </strong>
              ) : (
                <strong>관측 전</strong>
              )}
            </span>
            <span>
              당일 손익{' '}
              {(() => {
                const dailyWon =
                  performanceSummary?.dailyPnlWon ??
                  (paperRisk?.baselineEquity != null && connection.balance?.totalEquity != null
                    ? Math.round(connection.balance.totalEquity - paperRisk.baselineEquity)
                    : null);
                if (dailyWon === null) return <strong>미확인</strong>;
                const tone = dailyWon > 0 ? 'up' : dailyWon < 0 ? 'down' : '';
                return (
                  <strong className={tone}>
                    {dailyWon > 0 ? '+' : ''}
                    {won(dailyWon)}원
                  </strong>
                );
              })()}
            </span>
            {performanceSummary && performanceSummary.observedDays > 0 && (
              <span className="muted">({performanceSummary.observedDays}거래일 · 입출금 미조정)</span>
            )}
            {!kisPerfCurve.renderable && (
              <span className="dash-perf-status-badge" data-testid="kis-performance-curve-status">
                {kisPerfStatusLabel}
              </span>
            )}
          </div>
          <Link className="dash-perf-link" to="/portfolio?tab=performance">
            수익·추이
            <ArrowRight size={13} aria-hidden="true" />
          </Link>
        </div>
        <PerformanceMiniCurveSvg curve={kisPerfCurve} testId="kis-performance-mini-curve" />
      </div>

      <details className="dash-hero-details">
        <summary>KIS 잔고와 전략 상세</summary>
        <DataStatusLine label="대시보드 KIS 조회 상태" status={connection.status} showPages />
        {kis ? (
          <div className="dash-detail-stats">
            <Stat label="보유 평가손익" value={kisProfitDisplay.text} tone={kisProfitDisplay.tone || undefined} sub="원본 평균가 기준 · 비용 전" />
            {kisCash?.hasSettlementCash ? (
              <Stat
                label="D+2 정산예정금"
                value={kisCashDisplay.text}
                tone={kisCash.isSettlementDeficit ? 'down' : undefined}
                sub={`예수금(D+0) ${won(kisCash.depositCash)}원 · 주문가용 ${won(kisCash.tradableCash)}원`}
              />
            ) : (
              <Stat label="KIS 모의 예수금" value={kisCashDisplay.text} sub="주문 가능 금액이 아닙니다" />
            )}
            <Stat label="주식·ETF 평가액" value={formatMoney(kis.invested)} sub="양수 보유수량 × 현재가" />
          </div>
        ) : (
          <p className="dash-detail-note">전체 잔고 조회 전에는 금액을 표시하지 않습니다.</p>
        )}
        <p className="dash-detail-note">
          주문 전체 대조 후 60초가 지나면 미체결 여부는 미확인입니다. 불명·전송 중 건수는 로컬 원장을 기준으로 합니다.
        </p>
        <section className="dash-strategy-box" aria-label="KIS 전략 현황">
          <h4>KIS 실행 전략</h4>
          <p>
            {available ? `${kisStrategies.filter(s => s.active).length} / ${kisStrategies.length}` : '미확인'}
            {' · '}
            {!available
              ? '상태 미확인'
              : realtimeGate.ready
                ? '실시간 입력 준비'
                : `실시간 입력 차단 · ${realtime?.message ?? '실시간 미확인'}`}
          </p>
          {available && !kisStrategies.length && <p>저장된 KIS 전략 없음</p>}
          {hasLocalSnapshot && kisStrategies.map(s => (
            <p key={s.id}>
              {s.name} · {available ? (s.active ? '실행 중' : '정지') : '이전 확인값'} · revision {s.revision ?? 1} ·{' '}
              {s.evaluations?.[0]
                ? `${{ buy: '매수', sell: '매도', hold: '관망' }[s.evaluations[0].signal]} · ${s.evaluations[0].reason}`
                : '평가 기록 없음'}
              {s.evaluations?.[0] && <> · 평가 {confirmedAt(s.evaluations[0].at)}</>}
            </p>
          ))}
        </section>
        <div className="dash-detail-links">
          {currentBalance && <PageLink to="/settings">KIS 연결 설정</PageLink>}
          <PageLink to="/portfolio?environment=kis-paper">계좌 상세</PageLink>
        </div>
      </details>
    </section>
  ) : (
    <section key="dash-hero" className="dash-hero-card is-demo" aria-label="DEMO 계좌 요약">
      <header className="dash-hero-head">
        <div className="dash-hero-title">
          <h2>DEMO 계좌</h2>
          <span className="dash-env-pill demo-fixed">DEMO 합성</span>
        </div>
        <div className="dash-hero-links">
          <PageLink to="/orders?view=demo">DEMO 주문 확인</PageLink>
          <PageLink to="/strategies?environment=demo">DEMO 전략 확인</PageLink>
        </div>
      </header>

      <div className="dash-hero-balance">
        <span className="dash-hero-label">총 평가자산 <small>합성 시나리오 · 로컬 원장</small></span>
        <strong className={`dash-hero-figure${demoTotalDisplay.kind !== 'confirmed' ? ' is-muted' : ''}`}>
          {demoTotalDisplay.text}
        </strong>
      </div>

      <dl className="dash-hero-metrics">
        <div>
          <dt>평가손익</dt>
          <dd className={`number ${demoProfitDisplay.tone}`}>{demoProfitDisplay.text}</dd>
        </div>
        <div>
          <dt>주문가능현금 <small>예약액 제외</small></dt>
          <dd className="number">{demoAvailableCashDisplay.text}</dd>
        </div>
        <div>
          <dt>미체결 주문</dt>
          <dd className="number">미체결 {available ? `${demoRisk.pendingCount}건` : '미확인'}</dd>
        </div>
      </dl>

      {(!available || (hasLocalSnapshot && demo.unpriced > 0)) && (
        <div className="dash-hero-notices" role="status">
          {!available && <p className="dash-inline-warn">{localNotice}{status.error && ` · ${status.error}`}</p>}
          {hasLocalSnapshot && demo.unpriced > 0 && (
            <p className="dash-inline-warn">현재가 누락 {demo.unpriced}종목 · 전체 합계 평가 불가</p>
          )}
        </div>
      )}

      <div className="dash-hero-stamps">
        <span>로컬 확인 {confirmedAt(status.lastSuccessAt)}</span>
      </div>

      <div className="dash-holdings">
        <div className="dash-subhead">
          <h3>보유 종목 상위 {activeHoldings.totalCount > 0 ? `(${activeHoldings.totalCount}종목)` : ''}</h3>
          <Link className="text-link dash-safe-link" to="/portfolio?environment=demo">
            전체 보유 보기
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
        {activeHoldings.rows.length > 0 ? (
          <ul className="dash-holding-list" aria-label="DEMO 보유 종목 상위">
            {activeHoldings.rows.map(row => (
              <li key={row.code} className="dash-holding-row">
                <Link className="dash-holding-name" to={`/trade?mode=demo&code=${encodeURIComponent(row.code)}`}>
                  <strong>{row.name}</strong>
                  <small>{row.code} · {row.qty.toLocaleString('ko-KR')}주</small>
                </Link>
                <div className="dash-holding-nums">
                  <span className="number">{formatMoney(row.value)}</span>
                  <span className={`number dash-holding-rate ${row.returnTone}`}>{row.returnRateText}</span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="dash-holding-empty">
            {hasLocalSnapshot ? 'DEMO 보유 종목이 없습니다.' : '로컬 상태 확인 후 보유 상위 종목을 표시합니다.'}
          </p>
        )}
      </div>

      <AccountAllocationMiniBar model={demoAllocationBar} testId="demo-allocation-mini-bar" />

      <div
        className="dash-perf-bar is-demo-baseline"
        role="group"
        aria-label="DEMO 기준자산 대비 손익 요약"
        data-testid="demo-baseline-summary"
      >
        <div className="dash-perf-metrics">
          <span>
            기준자산 대비{' '}
            <strong className={demoBaselineSummary.tone || undefined}>
              {demoBaselineSummary.returnPctText}
            </strong>
          </span>
          {demoBaselineSummary.available && demoBaselineSummary.startingEquity !== null && (
            <>
              <span>
                누적 손익{' '}
                <strong className={demoBaselineSummary.tone || undefined}>
                  {demoBaselineSummary.deltaWonText}
                </strong>
              </span>
              <span className="muted">(기준 {won(demoBaselineSummary.startingEquity)}원)</span>
            </>
          )}
        </div>
        <Link className="dash-perf-link" to="/portfolio?environment=demo&tab=performance">
          성과·추이
          <ArrowRight size={13} aria-hidden="true" />
        </Link>
      </div>

      <details className="dash-hero-details">
        <summary>DEMO 잔고와 전략 상세</summary>
        <DataStatusLine label="대시보드 DEMO 조회 상태" status={status} />
        <div className="stats-grid three dash-detail-stats">
          <Stat label="보유 평가손익" value={demoProfitDisplay.text} tone={demoProfitDisplay.tone || undefined} sub="수수료 차감 전 평가손익" />
          <Stat label="보유 현금" value={hasLocalSnapshot ? formatMoney(demo.cash) : '미확인'} sub="예약액은 현금에서 아직 차감되지 않음" />
          <Stat label="실행 전략" value={available ? `${demoStrategies.filter(s => s.active).length} / ${demoStrategies.length}` : '미확인'} sub="로컬 봉 재생 시 평가" />
        </div>
        <p className="dash-detail-note">
          DEMO 주문 가능액은 보유 현금에서 미체결 매수 예약액(지정가 × 수량 + 예상 수수료)을 제외합니다. 현금은 체결 시 차감됩니다.
        </p>
      </details>
    </section>
  );

  // 금액 미노출 저채도 보조 환경 1줄 스트립 (KIS ↔ DEMO 대칭 안전·시각·복구 근거 유지)
  const envStrip = isKisPrimary ? (
    <section key="dash-strip" className="dash-env-strip" aria-label="DEMO 계좌 요약">
      <div className="dash-env-strip-main">
        <span className="dash-strip-pill">[DEMO 합성]</span>
        <span className="dash-strip-status">
          {!available
            ? `${localNotice} · 미체결 미확인`
            : demo.unpriced > 0
              ? `현재가 누락 ${demo.unpriced}종목 · 미체결 ${demoRisk.pendingCount}건`
              : demoRisk.pendingCount > 0
                ? `정상 · 미체결 ${demoRisk.pendingCount}건`
                : '정상 · 미체결 0건'}
        </span>
      </div>
      <div className="dash-env-strip-actions">
        <Link className="text-link dash-safe-link" to="/orders?view=demo">DEMO 주문 확인</Link>
        <Link className="text-link dash-safe-link" to="/strategies?environment=demo">DEMO 전략 확인</Link>
        <button
          type="button"
          className="button secondary dash-env-switch"
          onClick={() => handleSwitchEnv('demo')}
        >
          <ArrowLeftRight size={14} aria-hidden="true" />
          DEMO로 전환
        </button>
      </div>
    </section>
  ) : (
    <section
      key="dash-strip"
      className={`dash-env-strip${kisHasUnresolved || !currentBalance || !ordersFresh.ordersKnown ? ' is-warn' : ''}`}
      aria-label="KIS 계좌 요약"
    >
      <div className="dash-env-strip-main">
        <div className="dash-strip-primary-line">
          <span className="dash-strip-pill kis">[KIS 모의]</span>
          <span className="dash-strip-status">
            REST · {available ? phaseLabels[connection.status.phase] : '로컬 상태 미확인'}
            {!kis ? ' · 잔고 미확인' : !currentBalance ? ' · 이전 전체 성공값 · 최신 아님' : ''}
            {' · '}
            {ordersFresh.ordersKnown ? `미체결 ${ordersFresh.pendingCount}건` : '미체결 미확인'}
            {' · '}
            <strong className={kisHasUnresolved ? 'dash-warn-strong' : undefined}>
              {available && paperRisk ? `불명·전송 중 ${paperRisk.unresolvedCount}건` : '불명·전송 중 미확인'}
            </strong>
            {(!currentBalance || !ordersFresh.ordersKnown || kisHasUnresolved) && (
              <span className="dash-strip-alert"> · 주문 대조 필요</span>
            )}
          </span>
        </div>
        <div className="dash-strip-stamps">
          <span>잔고 최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)}</span>
          <span>주문 최종 전체 성공 {confirmedAt(paperRisk?.orders?.observedAt)}</span>
        </div>
      </div>
      <div className="dash-env-strip-actions">
        <Link className="text-link dash-safe-link" to="/paper">KIS 주문 대조</Link>
        <Link className="text-link dash-safe-link" to="/strategies?environment=kis-paper">KIS 전략 평가 확인</Link>
        <Link className="text-link dash-safe-link" to="/settings">
          {!currentBalance ? (available ? 'KIS 연결 점검' : '연결·설정 확인') : 'KIS 연결 설정'}
        </Link>
        <button
          type="button"
          className="button primary dash-env-switch"
          onClick={() => handleSwitchEnv('kis')}
        >
          <ArrowLeftRight size={14} aria-hidden="true" />
          KIS로 돌아가기
        </button>
      </div>
    </section>
  );

  // 오늘 할 일 (거래 상태 + 중복 제거 중요 알림·레이더 최대 3건)
  const railTop = (
    <aside key="dash-rail-top" className="dash-rail" aria-label="오늘 할 일">
      <div className="dash-rail-bar">
        <header className="dash-rail-head">
          <h2>오늘 할 일</h2>
          <Badge tone={!available ? 'neutral' : todayTodo.urgentCount > 0 || todayTodo.warnCount > 0 ? 'neutral' : 'teal'}>
            {!available
              ? '상태 미확인'
              : todayTodo.urgentCount > 0
                ? `긴급 ${todayTodo.urgentCount}`
                : todayTodo.warnCount > 0
                  ? `주의 ${todayTodo.warnCount}`
                  : '정상'}
          </Badge>
        </header>

        <section className="dash-rail-status" aria-label="대시보드 거래 상태">
          <strong className={!available || state.risk.halted ? 'dash-warn-strong' : undefined}>
            {!available ? '상태 미확인 · 신규 작업 차단' : state.risk.halted ? '신규 주문 정지' : '긴급정지 꺼짐'}
          </strong>
          <div className="dash-rail-status-links">
            <PageLink to="/risk">위험·정지 원인 확인</PageLink>
            <PageLink to="/alerts">전체 알림</PageLink>
          </div>
          {!dedupedAlerts.length && (
            <span className="dash-rail-no-alerts">
              {available ? '현재 표시할 중요 알림 없음' : '중요 알림 미확인'}
            </span>
          )}
        </section>
        {autopilotHalted && autopilot && (
          <div className="dash-inline-warn" data-testid="dashboard-autopilot-halt-strip">
            <strong>
              자율 운용 강제 정지 ({autopilotHaltGuide ? autopilotHaltGuide.title : '안전 정지'})
              {autopilot.isProlongedHalt ? ' · 장기 정지 지속 중' : ''}
            </strong>
            {autopilotHaltElapsedLabel ? ` · ${autopilotHaltElapsedLabel}` : ''}
            {autopilot.autoReconcileStatus?.summary
              ? ` · ${autopilot.autoReconcileStatus.summary}`
              : ''}
            {alertingExplicitlyDisabled && (
              <>
                {' · '}
                <span data-testid="dashboard-alerting-disabled-badge">외부 웹훅 알림 비활성</span>
              </>
            )}
            {' · '}
            <PageLink to="/paper#paper-ledger">불명·정지 복구(/paper)</PageLink>
          </div>
        )}
      </div>

      <section
        className="dash-todo-section"
        aria-label={dedupedAlerts.length > 0 ? '중요 알림' : '오늘 할 일 목록'}
      >
        <ol className="dash-todo-list">
          {todayTodo.items.map(item => (
            <li
              key={item.id}
              className={`dash-todo-item sev-${item.severity}${item.kind === 'alert' ? ' dash-alert' : ''}`}
            >
              <div className="dash-todo-top">
                <span className={`dash-todo-sev sev-${item.severity}`}>{item.severityLabel}</span>
                <span className="dash-todo-env">{item.envLabel}</span>
                {item.kind === 'alert' && item.alertCount && item.alertCount > 1 && (
                  <span className="dash-alert-repeat" aria-label={`${item.alertCount}회 반복`}>
                    ×{item.alertCount}
                  </span>
                )}
                {item.kind === 'alert' && item.alertTime && (
                  <span className="dash-todo-time">{confirmedAt(item.alertTime)}</span>
                )}
              </div>
              {item.kind === 'alert' ? (
                <div className="dash-todo-body">
                  <Link className="dash-todo-alert-link dash-safe-link" to={item.to}>{item.linkLabel}</Link>
                  <p>{item.detail}</p>
                </div>
              ) : (
                <div className="dash-todo-body">
                  <strong>{item.title}</strong>
                  <p>{item.detail}</p>
                  <Link className="text-link dash-todo-link dash-safe-link" to={item.to}>
                    {item.linkLabel}
                    <ArrowRight size={13} aria-hidden="true" />
                  </Link>
                </div>
              )}
            </li>
          ))}
        </ol>
        {overflowSummaryText && (
          <div className="dash-todo-more">
            <span>{overflowSummaryText}</span>
            <Link className="text-link dash-safe-link" to="/alerts">전체 알림 보기</Link>
          </div>
        )}
        {!available && dedupedAlerts.length > 0 && (
          <strong className="dash-inline-warn">알림 최신 상태 미확인</strong>
        )}
      </section>
    </aside>
  );

  // 장전 운용 계획 1줄 요약 + 빠른 진입 2버튼
  const railBottom = (
    <div key="dash-rail-bottom" className="dash-rail-bottom">
      <section className={`dash-morning-line tone-${morningPlan.tone}`} aria-label="장전 운용 계획 요약">
        <div className="dash-morning-meta">
          <span className="dash-morning-tag">장전 계획</span>
          <span className={`dash-morning-badge tone-${morningPlan.tone}`}>{morningPlan.badgeLabel}</span>
        </div>
        <p className="dash-morning-text">{morningPlan.summaryText}</p>
        <Link className="text-link dash-morning-link dash-safe-link" to={morningPlan.to}>
          {morningPlan.linkLabel}
          <ArrowRight size={13} aria-hidden="true" />
        </Link>
      </section>

      <div className="dash-quick-cta" role="group" aria-label="빠른 진입">
        {isKisPrimary ? (
          <>
            <Link to="/trade" className="button primary">
              트레이딩
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
            <Link to="/paper" className="button secondary">
              KIS 모의 매매
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
          </>
        ) : (
          <>
            <Link to="/trade?mode=demo" className="button primary">
              DEMO 트레이딩
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
            <Link to="/paper" className="button secondary">
              KIS 모의 매매
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
          </>
        )}
      </div>
    </div>
  );

  // R2: 3분기 전환 시 동일 key 기반 배열 렌더링으로 하위 트리 재마운트·<details>/포커스 소실 방지
  const compactStackBlocks = isDemoKisWarn
    ? [railTop, envStrip, heroCard, railBottom]
    : hasMobileSafetyPriority
      ? [railTop, heroCard, envStrip, railBottom]
      : [heroCard, envStrip, railTop, railBottom];

  const visualControlShortcut = (
    <div className="dash-visual-control-bar">
      <Link
        to="/ontology?lens=dashboard"
        className="button secondary dash-visual-control-link"
        data-testid="dashboard-visual-control-link"
      >
        <Radar size={14} aria-hidden="true" />
        <span>대시보드 시각 관제 지도</span>
        <ArrowRight size={13} aria-hidden="true" />
      </Link>
    </div>
  );

  return (
    <div className="dash-home">
      {/* N7(데스크톱 좌/우 독립 2열 비결합) · N6(모바일 시각=DOM=Tab 순서 일치) · R2(명시적 key 보존) */}
      {isCompactViewport ? (
        <>
          {visualControlShortcut}
          <div className="dash-hero-stack">
            {compactStackBlocks}
          </div>
        </>
      ) : (
        <div className="dash-hero-grid">
          <div className="dash-col-left">
            {heroCard}
            {envStrip}
          </div>
          <div className="dash-col-right">
            {visualControlShortcut}
            {railTop}
            {railBottom}
          </div>
        </div>
      )}

      {/* 2단 보조 영역: 읽기 전용 관심종목 요약 + 4탭 WAI-ARIA 도움말 소형 토글 */}
      <section id="dash-watchlist" className="dash-anchor dash-watch-panel" aria-label="관심종목 요약">
        <header className="dash-watch-head">
          <div>
            <h2>관심종목 요약</h2>
            <p className="muted tiny">전체 검색·정렬·편집은 관심종목 화면에서 수행합니다 (홈 읽기 전용)</p>
          </div>
          <div className="dash-watch-head-actions">
            <PageLink to="/watchlist">관심종목 전체 보기</PageLink>
            <button
              ref={helpToggleRef}
              type="button"
              className={`button small-button ${helpOpen ? 'primary' : 'secondary'} dash-help-toggle`}
              aria-expanded={helpOpen}
              aria-controls={helpOpen ? helpPanelId : undefined}
              onClick={() => setHelpOpen(open => !open)}
            >
              <BookOpen size={14} aria-hidden="true" />
              사용방법 도움말
            </button>
          </div>
        </header>

        {helpOpen && <DashboardHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

        {available ? (
          state.watchlist.length > 0 ? (
            <>
              {watchResult.filteredSynthetic.length > 0 && (
                <ul className="dash-watch-list" aria-label="관심종목 시세 요약">
                  {watchResult.filteredSynthetic.map(s => {
                    const hasDemo = demoHeld.has(s.code);
                    const hasKis = kisHeld.has(s.code);
                    const hasKisCurrent = hasKis && currentBalance;
                    const hasKisStale = hasKis && !currentBalance;
                    const demoPos = demoPosByCode.get(s.code);
                    const sparkline = buildWatchlistSparkline(s.history, {
                      avgPrice: demoPos?.average ?? null,
                    });
                    const avgLabel = demoPos ? `DEMO 평단 ${won(demoPos.average)}원` : null;
                    return (
                      <li key={s.code} className="dash-watch-row">
                        <div className="dash-watch-id">
                          <Link className="dash-watch-name" to={`/trade?code=${encodeURIComponent(s.code)}`}>
                            <strong>{s.name}</strong>
                            <small>{s.code} · {s.market}</small>
                          </Link>
                          {(hasDemo || hasKisCurrent || hasKisStale) && (
                            <div className="dash-held-row">
                              {hasDemo && <span className="dash-held-badge demo">DEMO 보유</span>}
                              {hasKisCurrent && <span className="dash-held-badge kis">KIS 보유</span>}
                              {hasKisStale && (
                                <span
                                  className="dash-held-badge kis-stale"
                                  title="이전 전체 성공 KIS 잔고 기준 · 최신 아님"
                                >
                                  KIS 이전 보유
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <WatchlistSparklineSvg
                          model={sparkline}
                          avgLabel={avgLabel}
                          code={s.code}
                        />
                        <div className="dash-watch-quote">
                          <span className="number">{won(s.price)}원</span>
                          <Change value={s.change} />
                        </div>
                        <div className="dash-watch-links">
                          <Link className="text-link" to={`/trade?code=${encodeURIComponent(s.code)}`}>트레이딩</Link>
                          <Link className="dash-paper-link" to={`/paper?code=${encodeURIComponent(s.code)}`}>모의</Link>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {resolvedMissingWatchlist.length > 0 && (
                <div className="dash-missing-watch" role="group" aria-label="합성 미수록 관심종목">
                  <div className="dash-missing-head">
                    <strong>실제 마스터 관심종목 ({resolvedMissingWatchlist.length}종목)</strong>
                    <span>합성 8종목 외 저장 종목은 관심종목·모의 매매에서 실제 시세를 확인합니다.</span>
                  </div>
                  <ul className="dash-missing-list">
                    {resolvedMissingWatchlist.map(item => (
                      <li key={item.code} data-testid={`missing-watch-item-${item.code}`}>
                        <div className="dash-missing-identity">
                          {item.resolved && item.name && (
                            <strong className="dash-missing-name">{item.name}</strong>
                          )}
                          <code>{item.code}</code>
                          {item.resolved && item.marketBadge && (
                            <span
                              className={`dash-market-badge is-${item.marketBadge.toLowerCase()}`}
                              title={item.kind === 'etf' && item.exchange ? `${item.exchange} ETF` : undefined}
                            >
                              {item.marketBadge}
                            </span>
                          )}
                          {item.resolved && item.removed && (
                            <span className="dash-market-badge is-removed">마스터 제외</span>
                          )}
                          {item.resolved && item.tradingHalted && (
                            <span className="dash-market-badge is-danger">거래정지</span>
                          )}
                          {item.resolved && item.liquidation && (
                            <span className="dash-market-badge is-removed">정리매매</span>
                          )}
                        </div>
                        <div className="dash-missing-links">
                          <Link className="text-link" to="/watchlist">관심목록</Link>
                          <Link className="text-link" to={`/trade?code=${encodeURIComponent(item.code)}`}>시세·트레이딩</Link>
                          <Link className="text-link" to={`/paper?code=${encodeURIComponent(item.code)}`}>KIS 모의</Link>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          ) : (
            <p className="dash-holding-empty">
              등록된 관심종목이 없습니다. <Link className="text-link" to="/watchlist">관심종목에서 추가하기</Link>
            </p>
          )
        ) : (
          <p className="dash-holding-empty">{localNotice} · 합성 시세와 관심종목을 확인할 수 없습니다.</p>
        )}
      </section>

      {/* 단일 접힘 <details>: 진단·백업 상세 (totalEquity 대조 · 이전 성공값 표기 · 로컬 백업) */}
      <section id="dash-backup" className="dash-anchor panel dash-backup" aria-label="진단·백업 상세" tabIndex={-1}>
        <details ref={backupDetailsRef} className="dash-backup-details">
          <summary>진단·백업 상세 (API totalEquity 대조 · 위험 노출 · 로컬 진단 JSON 백업)</summary>
          <div className="dash-backup-body">
            <div className="dash-diag-grid">
              <article className="dash-diag-section" aria-label="계좌 자산 배분 대조 카드">
                <h3>계좌 대조 · 자산 배분</h3>
                <dl className="dash-diag-list">
                  <div>
                    <dt>KIS API 총평가(totalEquity) 참고 대조</dt>
                    <dd>
                      {available && connection.balance ? (
                        <>
                          화면 합계 {formatMoney(kis?.total)} · API 총평가 {won(connection.balance.totalEquity)}원
                          {kisCash?.hasSettlementCash
                            ? ` (D+0 예수금 ${won(kisCash.depositCash)}원 · D+2 정산 ${won(kisCash.settlementCash!)}원)`
                            : ''}
                          {kisEquityDiff !== null ? ` (차이 ${kisEquityDiff >= 0 ? '+' : ''}${won(kisEquityDiff)}원)` : ''}
                          {kisBalanceStale && (
                            <span className="dash-stale-note">
                              {' '}· 이전 전체 성공값 · 최신 아님 (최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)})
                            </span>
                          )}
                        </>
                      ) : '미확인'}
                    </dd>
                  </div>
                  <div>
                    <dt>
                      KIS 모의 배분
                      {kisBalanceStale && <span className="dash-stale-tag">이전 전체 성공값 · 최신 아님</span>}
                    </dt>
                    <dd>
                      {kisAlloc.available
                        ? `현금 ${formatWeight(kisAlloc.cashWeight)} · 주식·ETF ${formatWeight(kisAlloc.investedWeight)}`
                        : kisAlloc.allocReason}
                      {kisBalanceStale && (
                        <span className="dash-stale-note">
                          {' '}· 잔고 최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)}
                        </span>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>DEMO 배분</dt>
                    <dd>
                      {demoAlloc.available
                        ? `현금 ${formatWeight(demoAlloc.cashWeight)} · 주식·ETF ${formatWeight(demoAlloc.investedWeight)}`
                        : demoAlloc.allocReason}
                    </dd>
                  </div>
                </dl>
              </article>

              <article className="dash-diag-section" aria-label="공통 위험 한도 및 종목별 최대 노출 카드">
                <h3>공통 위험 한도 · 종목별 최대 노출</h3>
                <dl className="dash-diag-list">
                  <div>
                    <dt>공통 주문·손실 한도</dt>
                    <dd>
                      {available
                        ? `1회 ${won(state.risk.maxOrder)}원 · 종목별 ${won(state.risk.maxPosition)}원 · 일일 손실 ${won(state.risk.dailyLoss)}원`
                        : '미확인'}
                    </dd>
                  </div>
                  <div>
                    <dt>KIS 종목별 최대 노출 (보유 + 미체결 매수)</dt>
                    <dd>{kisExposure.text}</dd>
                  </div>
                  <div>
                    <dt>DEMO 종목별 최대 노출 (보유 + 미체결 매수)</dt>
                    <dd>{demoExposure.text}</dd>
                  </div>
                  <div>
                    <dt>당일 손실 추적 (DEMO vs KIS)</dt>
                    <dd>
                      {!available
                        ? '미확인'
                        : `DEMO ${won(demoRisk.dailyLossUsed)}원 (${demoRisk.dailyLossPct !== null ? `${demoRisk.dailyLossPct}%` : '한도 미설정'}) · KIS ${kisDailyLoss !== null ? `${won(kisDailyLoss)}원` : '미확인'}`}
                    </dd>
                  </div>
                </dl>
              </article>
            </div>

            <div className="dash-diag-footer-links">
              <Link className="text-link" to="/market">시장 탐색</Link>
              <Link className="text-link" to="/portfolio">포트폴리오 상세</Link>
              <Link className="text-link" to="/orders?view=kis">KIS 모의 원장</Link>
              <Link className="text-link" to="/settings/trading">매매 설정</Link>
              <Link className="text-link" to="/data">데이터 상태</Link>
              <Link className="text-link" to="/backtest">백테스트</Link>
              <Link className="text-link" to="/journal">매매일지</Link>
            </div>

            <div className="dash-backup-box">
              <p className="muted tiny">
                <Clock size={12} aria-hidden="true" /> 기준 시각 (KST):{' '}
                {validServerNow !== null ? formatServerNowKst(validServerNow) : '기준 시각 미확인 (파일명 undated)'}
                {' · '}비밀값·토큰·계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)·자유 오류 문자열은 0바이트 제외됩니다.
              </p>
              <div className="dash-backup-actions" role="group" aria-label="로컬 진단 백업 실행">
                <button type="button" className="button secondary small-button" onClick={() => void handleCopyMarkdown()}>
                  <Copy size={13} aria-hidden="true" />
                  진단 요약 복사 (Markdown)
                </button>
                <button type="button" className="button secondary small-button" onClick={handleExportJson}>
                  <Download size={13} aria-hidden="true" />
                  진단 JSON 저장
                </button>
                <button type="button" className="button secondary small-button" onClick={handleExportMarkdown}>
                  <Download size={13} aria-hidden="true" />
                  진단 Markdown 저장
                </button>
              </div>
              <div role="status" aria-live="polite" className="dash-live-region">
                {backupFeedback && (
                  <p className="dash-live-note">
                    <Check size={13} aria-hidden="true" />
                    {backupFeedback}
                  </p>
                )}
              </div>
            </div>
          </div>
        </details>
      </section>
    </div>
  );
}
