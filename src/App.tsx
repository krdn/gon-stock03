import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Activity, ArrowLeftRight, Bell, BookOpen, Boxes, ChartNoAxesCombined, Check, ChevronRight, CircleHelp, Database, FlaskConical, LayoutDashboard, Menu, Network, Search, Settings2, SlidersHorizontal, ShieldCheck, Sparkles, Square, Star, TrendingUp, Wallet, X, Zap, Link2 } from 'lucide-react';
import { initialState } from '../shared/fixtures';
import type { StateSnapshot, DataStatus as DataStatusContract } from '../shared/model';
import { stateSnapshotSchema, storageErrorMessage } from '../shared/contracts';
import { disconnectedConnection, emptyStatus } from '../shared/status';
import { easyStrategiesScreenSpec, ontologyScreenSpec, screens } from './specs';
import {
  ClockProvider,
  UNTRUSTED_CLOCK_SOURCE,
  WorkbenchContext,
  type ActJsonOptions,
  type ActJsonResult,
  type ClockSource,
  type DemoOrderFeedback,
  type Workbench,
} from './context';
import { createAppResumeController } from './lib/app-resume';
import { isDocumentVisible } from './lib/usePageVisibility';
import { Badge, DataStatusLine, phaseLabels } from './components/ui';
import { Dashboard, Market, Portfolio } from './pages/Workspace';
import { Trade } from './pages/Trading';
import { Orders } from './pages/Orders';
import {
  SYNC_AFTER_ACTION_TIMEOUT_MS,
  getOrdersTopBadgeLabel,
  parseOrderViewFromSearch,
  runSyncStateAfterAction,
  type RefreshStateOutcome,
  type SyncAfterActionOutcome,
} from './pages/orders-helpers';
import { Strategies, Backtest } from './pages/Research';
import { EasyStrategies } from './pages/EasyStrategies';
import { Risk, Journal, Alerts, DataStatus, Settings } from './pages/Operations';
import { Design } from './pages/Design';
import { TradingSettings } from './pages/TradingSettings';
import { WilliamsResearch } from './pages/WilliamsResearch';
import { Paper } from './pages/Paper';
import { Guide } from './pages/Guide';

const Ontology = lazy(() => import('./pages/Ontology'));

const icons = [LayoutDashboard, Search, Star, ChartNoAxesCombined, ArrowLeftRight, Wallet, Zap, FlaskConical, ShieldCheck, BookOpen, Bell, Database, Settings2, Network, Link2];
function WatchlistPage() { return <Market watchOnly />; }
type SuccessDeadline = { successAt: number; until: number };
const noSuccess: SuccessDeadline = { successAt: -Infinity, until: -Infinity };

function statusDeadline(status: DataStatusContract, serverAt: number, sentAt: number, prior: SuccessDeadline, restarted: boolean): SuccessDeadline {
  const successAt = Date.parse(status.lastSuccessAt ?? '');
  // A new instance has its own clock, but copying an identical timestamp cannot renew it.
  const previous = restarted && successAt !== prior.successAt ? noSuccess : prior;
  const failed = ['partial', 'error', 'stale'].includes(status.phase);
  if (!Number.isFinite(serverAt) && !failed) return previous;
  const observedAt = Date.parse(status.observedAt ?? '');
  if (!(successAt <= observedAt) || successAt < previous.successAt) return { ...previous, until: -Infinity };
  if (failed) return { successAt, until: -Infinity };
  const until = sentAt + status.staleAfterMs - Math.max(0, serverAt - successAt);
  return { successAt, until: previous.successAt === successAt ? Math.min(previous.until, until) : until };
}

function currentStatus(status: DataStatusContract, deadline: number, tick: number): DataStatusContract {
  if (status.phase !== 'ready' || (status.complete && tick < deadline)) return status;
  return { ...status, phase: status.lastSuccessAt ? 'stale' : 'disconnected' };
}

export default function App() {
  const [state, setState] = useState(initialState);
  const [localStatus, setLocalStatus] = useState<DataStatusContract>({ ...emptyStatus('demo'), phase: 'loading' });
  const [connectionState, setConnection] = useState(disconnectedConnection);
  const [, setDeadlineTick] = useState(0);
  const snapshot = useRef<StateSnapshot | null>(null);
  const clock = useRef({ observedAt: -Infinity, receivedAt: 0, displayFloor: 0, local: noSuccess, account: noSuccess, needsObservation: false });
  const [clockSource, setClockSource] = useState<ClockSource>(UNTRUSTED_CLOCK_SOURCE);
  const retiredServers = useRef(new Set<string>());
  const instanceId = snapshot.current?.instanceId;
  const tick = performance.now();
  const trustedClock = !clock.current.needsObservation && Number.isFinite(clock.current.observedAt);
  const requests = useRef({ issued: 0, applied: 0 });
  const refreshTracker = useRef({
    appliedSeq: 0,
    appliedOutcome: null as SyncAfterActionOutcome | null,
    inFlight: new Map<number, Promise<RefreshStateOutcome>>(),
  });
  const resumeInFlightSeqRef = useRef<number | null>(null);
  const resumeAbortRef = useRef<AbortController | null>(null);
  const localExpired = localStatus.phase === 'ready' && (!trustedClock || !localStatus.complete || tick >= clock.current.local.until);
  const status = useMemo<DataStatusContract>(
    () => (localExpired ? { ...localStatus, phase: localStatus.lastSuccessAt ? 'stale' : 'disconnected' } : localStatus),
    [localStatus, localExpired],
  );
  const accountExpired = connectionState.status.phase === 'ready' && (!trustedClock || !connectionState.status.complete || tick >= clock.current.account.until);
  const accountStatus = useMemo<DataStatusContract>(
    () => (accountExpired ? { ...connectionState.status, phase: connectionState.status.lastSuccessAt ? 'stale' : 'disconnected' } : connectionState.status),
    [connectionState.status, accountExpired],
  );
  const connection = useMemo(
    () => ({ ...connectionState, status: accountStatus, connected: connectionState.connected && accountStatus.phase === 'ready' }),
    [connectionState, accountStatus],
  );
  const hasSnapshot = snapshot.current !== null;
  const serverStartedAt = snapshot.current?.startedAt;
  const serverIsolated = snapshot.current?.isolated === true;
  const server = useMemo(
    () => (hasSnapshot && instanceId !== undefined && serverStartedAt !== undefined
      ? { instanceId, startedAt: serverStartedAt, ...(serverIsolated ? { isolated: true } : {}) }
      : undefined),
    [hasSnapshot, instanceId, serverStartedAt, serverIsolated],
  );
  const available = status.phase === 'ready';
  const [pendingActions, setPendingActions] = useState(0);
  const pendingActionsRef = useRef(0);
  const busy = pendingActions > 0;
  const [notice, setNotice] = useState<{ text: string; error: boolean; source?: 'orders-action' } | null>(null);
  const [demoOrderFeedback, setDemoOrderFeedback] = useState<DemoOrderFeedback | null>(null);
  const [menu, setMenu] = useState(false);
  const location = useLocation();
  const locationRef = useRef(location);
  locationRef.current = location;
  const clearOrdersToast = useCallback(() => {
    setNotice(prev => (prev?.source === 'orders-action' ? null : prev));
  }, []);
  const isGuide = location.pathname === '/guide';
  const isOntology = /^\/ontology(?:\/|$)/.test(location.pathname);
  const easyStrategies = /^\/strategies-easy(?:\/|$)/.test(location.pathname);
  const trading = /^\/settings\/trading(?:\/|$)/.test(location.pathname);
  const williamsLab = /^\/backtest\/williams(?:\/|$)/.test(location.pathname);
  const [, , , tradingSection, step] = location.pathname.split('/');
  const tradingTitle = ({ general:'일반 주문·위험', once:'다음 한정 실행', strategy:'다음 전략 계약' } as Record<string,string>)[tradingSection] ?? '매매 설정';
  const current = isGuide
    ? { ...screens[0], id: 'guide', group: '안내', title: '사용 가이드', subtitle: '6단계 실전 흐름 · Fail-Closed 안전장치 · 16개 화면 안내 (읽기 전용)' }
    : isOntology
      ? ontologyScreenSpec
      : easyStrategies
      ? easyStrategiesScreenSpec
      : williamsLab
        ? { ...screens.find(s => s.id === 'backtest')!, title: '윌리엄스 돌파 리서치', subtitle: 'KODEX 200 등 저장 일봉 기반 4자 전략 비교 · 마찰비용 · 민감도 실증' }
        : trading
          ? { ...screens.find(s=>s.id==='settings')!, title:tradingTitle, subtitle:tradingSection==='once'||tradingSection==='strategy' ? `${step??1}/3 · 대상, 한도, 검토` : '일반 한도와 다음 전용 실행 조건' }
          : screens.find(s => location.pathname === '/' + s.id) ?? screens[0];
  const invalidate = useCallback((reason: 'failure' | 'regression' | 'resume' = 'failure') => {
    const waiting = reason === 'resume';
    clock.current.needsObservation = true;
    setClockSource(prev => (prev.trusted ? { ...prev, trusted: false } : prev));
    setLocalStatus(old => ({ ...old, phase: waiting ? 'loading' : reason === 'regression' ? 'error' : old.lastSuccessAt ? 'stale' : 'disconnected', complete: false,
      error: waiting ? null : reason === 'regression' ? '저장 상태가 이전 버전으로 바뀌었습니다. 페이지를 새로고침해 다시 확인하세요.' : '로컬 상태를 확인하지 못했습니다. 연결과 서버 버전을 확인하세요.' }));
    setConnection(old => ({ ...old, connected: false, status: { ...old.status, phase: waiting ? 'loading' : old.status.lastSuccessAt ? 'stale' : 'disconnected', complete: false, error: waiting ? null : '로컬 상태를 신뢰할 수 없어 KIS 상태를 다시 확인해야 합니다.' } }));
  }, []);
  const refreshState = useCallback((externalSignal?: AbortSignal): Promise<RefreshStateOutcome> => {
    const sentAt = performance.now();
    const sequence = ++requests.current.issued;
    const atStart = snapshot.current;
    const run = (async (): Promise<RefreshStateOutcome> => {
      try {
        const timeoutSignal = AbortSignal.timeout(8000);
        const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
        const response = await fetch('/api/state', { signal });
        if (!response.ok) throw new Error('서버를 연결하지 못했습니다.');
        const result = stateSnapshotSchema.parse(await response.json());
        if (sequence < requests.current.applied) return 'ignored';
        const previous = snapshot.current;
        if (previous && previous.instanceId === result.instanceId && result.revision < previous.revision) {
          // 더 높은 revision GET이 먼저 반영된 뒤 이전 시점 응답이 늦게 도착한 경우 회귀 경보나 applied 전진 없이 안전하게 무시한다.
          if (atStart !== previous) return 'ignored';
          requests.current.applied = sequence;
          invalidate('regression');
          refreshTracker.current.appliedSeq = sequence;
          refreshTracker.current.appliedOutcome = 'failed';
          return 'failed';
        }
        requests.current.applied = sequence;
        const restarted = previous !== null && previous.instanceId !== result.instanceId;
        const bodyTime = Date.parse(result.status.observedAt ?? '');
        const httpDate = Date.parse(response.headers.get('Date') ?? '');
        // HTTP Date is truncated to seconds. A body from after the response cannot establish time.
        const observedAt = bodyTime >= httpDate + 1000 ? NaN : bodyTime;
        const last = clock.current;
        if (retiredServers.current.has(result.instanceId)) {
          invalidate();
          refreshTracker.current.appliedSeq = sequence;
          refreshTracker.current.appliedOutcome = 'failed';
          return 'failed';
        }
        if (restarted) {
          retiredServers.current.add(previous.instanceId);
          setNotice({ text: '서버가 다시 시작되었습니다. 주문과 한도를 다시 확인하세요.', error: true });
        }
        const sameObservation = !restarted && observedAt === last.observedAt;
        const keepAnchor = sameObservation || (!restarted && !Number.isFinite(observedAt));
        const replayAfterFailure = sameObservation && last.needsObservation && result.status.phase === 'ready' && result.status.complete;
        if ((!restarted && observedAt < last.observedAt) || replayAfterFailure) {
          invalidate();
          refreshTracker.current.appliedSeq = sequence;
          refreshTracker.current.appliedOutcome = 'failed';
          return 'failed';
        }
        const receivedAt = performance.now();
        const serverAt = Math.max(observedAt, Number.isFinite(httpDate) ? httpDate : observedAt,
          sameObservation ? observedAt + Math.max(0, sentAt - last.receivedAt) : observedAt);
        const nextClock = {
          observedAt: keepAnchor ? last.observedAt : Number.isFinite(observedAt) ? observedAt : -Infinity,
          receivedAt: keepAnchor ? last.receivedAt : receivedAt,
          // Hold a previously reached expiry while a newer, delayed sample catches up.
          displayFloor: restarted ? 0 : Math.max(last.displayFloor, last.observedAt + (receivedAt - last.receivedAt)),
          local: statusDeadline(result.status, serverAt, sentAt, last.local, restarted),
          account: statusDeadline(result.connection.status, serverAt, sentAt, last.account, restarted),
          needsObservation: !Number.isFinite(observedAt) || result.status.phase !== 'ready' || !result.status.complete || !result.status.lastSuccessAt,
        };
        clock.current = nextClock;
        const nextTrusted = !nextClock.needsObservation && Number.isFinite(nextClock.observedAt);
        setClockSource(prev => {
          if (
            prev.trusted === nextTrusted
            && prev.observedAt === nextClock.observedAt
            && prev.receivedAt === nextClock.receivedAt
            && prev.displayFloor === nextClock.displayFloor
          ) {
            return prev;
          }
          return {
            trusted: nextTrusted,
            observedAt: nextClock.observedAt,
            receivedAt: nextClock.receivedAt,
            displayFloor: nextClock.displayFloor,
          };
        });
        snapshot.current = result; setState(result); setLocalStatus(result.status); setConnection(result.connection);
        const outcome = restarted ? 'restarted' : 'ok';
        refreshTracker.current.appliedSeq = sequence;
        refreshTracker.current.appliedOutcome = outcome;
        return outcome;
      } catch {
        if (sequence < requests.current.applied) return 'ignored';
        requests.current.applied = sequence;
        invalidate();
        refreshTracker.current.appliedSeq = sequence;
        refreshTracker.current.appliedOutcome = 'failed';
        return 'failed';
      } finally {
        refreshTracker.current.inFlight.delete(sequence);
        if (resumeInFlightSeqRef.current === sequence) {
          resumeInFlightSeqRef.current = null;
          if (resumeAbortRef.current && externalSignal === resumeAbortRef.current.signal) {
            resumeAbortRef.current = null;
          }
        }
      }
    })();
    refreshTracker.current.inFlight.set(sequence, run);
    return run;
  }, [invalidate]);
  /** 변경 요청 직후 상태 재조회가 후속 폴링/복귀 요청에 추월되어 ignored 되거나 조기 실패했을 때, 총량 상한(15초)·최대 3회 내에서 최신 관측 결과를 반환한다. */
  const syncStateAfterAction = useCallback((): Promise<SyncAfterActionOutcome> => {
    return runSyncStateAfterAction({
      getIssuedSeq: () => requests.current.issued,
      tracker: refreshTracker.current,
      refreshState,
      timeoutMs: SYNC_AFTER_ACTION_TIMEOUT_MS,
      maxFollowUpWaits: 3,
      scheduleTimeout: (cb, ms) => window.setTimeout(cb, ms),
      cancelTimeout: id => window.clearTimeout(Number(id)),
    });
  }, [refreshState]);
  const refresh = useCallback(async () => { await refreshState(); }, [refreshState]);
  useEffect(() => {
    let timer: number | null = null;
    const stopPolling = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const pollTick = () => {
      if (!isDocumentVisible()) return;
      void refresh();
    };
    const startPolling = () => {
      stopPolling();
      if (!isDocumentVisible()) return;
      timer = window.setInterval(pollTick, 3000);
    };

    if (isDocumentVisible()) {
      void refresh();
      startPolling();
    }

    // A suspended browser may pause its monotonic clock. Require a new GET before accepting actions on return.
    const resumeController = createAppResumeController({
      requests: requests.current,
      tracker: refreshTracker.current,
      resumeInFlightSeqRef,
      resumeAbortRef,
      invalidateResume: () => invalidate('resume'),
      refreshState,
      startPolling,
      stopPolling,
    });
    const onVisibilityChange = () => {
      if (!isDocumentVisible()) {
        resumeController.onHide();
        return;
      }
      resumeController.resume();
    };
    const restored = (event: PageTransitionEvent) => { if (event.persisted) resumeController.resume(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', restored);
    return () => {
      resumeController.dispose();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', restored);
    };
  }, [invalidate, refresh, refreshState]);
  const nextDeadline = Math.min(status.phase === 'ready' ? clock.current.local.until : Infinity, accountStatus.phase === 'ready' ? clock.current.account.until : Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const timer = window.setTimeout(() => setDeadlineTick(value => value + 1), Math.max(0, Math.ceil(nextDeadline - performance.now())));
    return () => window.clearTimeout(timer);
  }, [nextDeadline]);
  useEffect(() => { setMenu(false); document.title = `${current.title} · GON Stock`; window.scrollTo(0, 0); }, [location.pathname, current.title]);
  const balanceSeconds = connectionState.balanceSeconds;
  const act = useCallback(async <T,>(path: string, body?: unknown): Promise<T> => {
    if (instanceId !== snapshot.current?.instanceId || clock.current.needsObservation || currentStatus(localStatus, clock.current.local.until, performance.now()).phase !== 'ready') {
      const message = '최신 로컬 상태를 확인한 뒤 다시 시도하세요.';
      setNotice({ text: message, error: true }); throw Object.assign(new Error(message), { definitive: true, notSent: true });
    }
    pendingActionsRef.current += 1;
    setPendingActions(count => count + 1);
    if (path === 'kis/check' || path === 'kis/orders') setConnection(old => ({ ...old, connected: false, checkStartedAt: null, status: { ...old.status, phase: 'loading', complete: false, error: null, pages: 0 } }));
    let message = '요청을 처리하지 못했습니다. 잠시 후 다시 확인하세요.';
    let definitive = false;
    const controller = path === 'kis/check' ? new AbortController() : undefined;
    const timer = controller ? window.setTimeout(() => controller.abort(), ((balanceSeconds ?? 120) + 5) * 1000) : undefined;
    try {
      const response = await fetch('/api/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(body ?? {}), ...(controller ? { signal: controller.signal } : {}) });
      const result = await response.json();
      if (!result || typeof result !== 'object') throw new Error(message);
      if (!response.ok) { definitive = response.status >= 400 && response.status < 500; if ((response.status < 500 || result.error === storageErrorMessage) && typeof result.error === 'string') message = result.error; throw new Error(message); }
      const synced = await syncStateAfterAction();
      if (synced === 'ok') setNotice({ text: result.message ?? '변경 사항을 저장했습니다.', error: Boolean(result.warning) });
      else if (synced === 'failed') setNotice({ text: '요청 응답을 받았지만 최신 로컬 상태를 확인하지 못했습니다. 상태를 새로고침하세요.', error: true });
      return result as T;
    } catch { if (controller?.signal.aborted) message = '응답 확인 지연: 브라우저 대기를 종료했습니다. 서버 취소를 보장하지 않습니다. 연결 상태를 새로고침하세요.'; setNotice({ text: message, error: true }); await refreshState(); throw Object.assign(new Error(message), { definitive }); }
    finally { window.clearTimeout(timer); pendingActionsRef.current = Math.max(0, pendingActionsRef.current - 1); setPendingActions(count => Math.max(0, count - 1)); }
  }, [balanceSeconds, instanceId, localStatus, refreshState, syncStateAfterAction]);
  const actJson = useCallback(async (path: string, body?: unknown, options?: ActJsonOptions): Promise<ActJsonResult> => {
    const emitOutcome = (result: ActJsonResult) => {
      if (!options?.interpretOutcome) return;
      const interpreted = options.interpretOutcome(result);
      setDemoOrderFeedback(interpreted.feedback);
      const onDemoOrders = locationRef.current.pathname === '/orders' && parseOrderViewFromSearch(locationRef.current.search) === 'demo';
      if (!onDemoOrders) {
        setNotice({ text: interpreted.toastText, error: interpreted.toastError, source: 'orders-action' });
      } else {
        setNotice(prev => (prev?.source === 'orders-action' ? null : prev));
      }
    };

    if (pendingActionsRef.current > 0) {
      return { ok: false, status: null, body: null, notSent: true, busyBlocked: true, networkError: false, timedOut: false, refreshFailed: false };
    }
    if (instanceId !== snapshot.current?.instanceId || clock.current.needsObservation || currentStatus(localStatus, clock.current.local.until, performance.now()).phase !== 'ready') {
      const blockedResult: ActJsonResult = { ok: false, status: null, body: null, notSent: true, busyBlocked: false, networkError: false, timedOut: false, refreshFailed: false };
      emitOutcome(blockedResult);
      return blockedResult;
    }

    pendingActionsRef.current += 1;
    setPendingActions(count => count + 1);
    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = options?.timeoutMs ?? 15_000;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      let response: Response;
      let parsedBody: unknown;
      try {
        response = await fetch('/api/' + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: JSON.stringify(body ?? {}),
          signal: controller.signal,
        });
        parsedBody = await response.json().catch(() => null);
        if (timedOut) throw new Error('timeout');
      } finally {
        window.clearTimeout(timer);
      }
      const code = parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody) && typeof (parsedBody as { code?: unknown }).code === 'string'
        ? (parsedBody as { code: string }).code
        : undefined;
      const synced = await syncStateAfterAction();
      const result: ActJsonResult = {
        ok: response.status === 200,
        status: response.status,
        body: parsedBody,
        code,
        notSent: false,
        busyBlocked: false,
        networkError: false,
        timedOut: false,
        refreshFailed: synced === 'failed',
      };
      if (synced !== 'restarted') {
        emitOutcome(result);
      } else if (options?.interpretOutcome) {
        setDemoOrderFeedback(options.interpretOutcome(result).feedback);
      }
      return result;
    } catch {
      const synced = await syncStateAfterAction();
      const result: ActJsonResult = {
        ok: false,
        status: null,
        body: null,
        notSent: false,
        busyBlocked: false,
        networkError: !timedOut,
        timedOut,
        refreshFailed: synced === 'failed',
      };
      if (synced !== 'restarted') {
        emitOutcome(result);
      } else if (options?.interpretOutcome) {
        setDemoOrderFeedback(options.interpretOutcome(result).feedback);
      }
      return result;
    } finally {
      window.clearTimeout(timer);
      pendingActionsRef.current = Math.max(0, pendingActionsRef.current - 1);
      setPendingActions(count => Math.max(0, count - 1));
    }
  }, [instanceId, localStatus, syncStateAfterAction]);
  const routes = [Dashboard, Market, WatchlistPage, Trade, Orders, Portfolio, Strategies, Backtest, Risk, Journal, Alerts, DataStatus, Settings, Design, Paper];
  const environmentStatus = <section className="status-strip" aria-label="환경과 데이터 상태"><DataStatusLine label="로컬 상태" status={status} /><DataStatusLine label="KIS 계좌 상태" status={connection.status} showPages /></section>;
  const haltStatus = <div className={`notice ${state.risk.halted || !available ? 'warning' : ''}`} role="status" aria-label="긴급정지 상태">{!available ? '긴급정지 상태 미확인 · 신규 작업 차단' : state.risk.halted ? '긴급정지 켜짐 · DEMO·KIS 모의 신규 주문 정지' : '긴급정지 꺼짐 · DEMO·KIS 모의 공통 적용'} · 이미 접수한 주문은 별도로 취소해야 합니다.</div>;
  const ordersView = current.id === 'orders' ? parseOrderViewFromSearch(location.search) : null;
  const compactOrders = current.id === 'orders';
  const environmentWarning = [status.phase, connection.status.phase].some(phase => phase === 'partial' || phase === 'error');
  const statusDetails = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (statusDetails.current) statusDetails.current.open = environmentWarning;
  }, [compactOrders, environmentWarning]);
  const paperRisk = snapshot.current?.paperRisk;
  const realtime = snapshot.current?.realtime;
  const autopilot = snapshot.current?.autopilot;
  const performanceSummary = snapshot.current?.performanceSummary;
  const workbenchValue = useMemo<Workbench>(
    () => ({
      state,
      status,
      connection,
      server,
      paperRisk,
      performanceSummary,
      realtime,
      autopilot,
      busy,
      available,
      act,
      actJson,
      demoOrderFeedback,
      setDemoOrderFeedback,
      clearOrdersToast,
      refresh,
      syncStateAfterAction,
    }),
    [
      state,
      status,
      connection,
      server,
      paperRisk,
      performanceSummary,
      realtime,
      autopilot,
      busy,
      available,
      act,
      actJson,
      demoOrderFeedback,
      clearOrdersToast,
      refresh,
      syncStateAfterAction,
    ],
  );
  const deferHaltStatus = current.id === 'settings' && available && !state.risk.halted;
  return <WorkbenchContext.Provider value={workbenchValue}><ClockProvider source={clockSource}><a className="skip-link" href="#main">본문으로 이동</a><div className={compactOrders ? 'app-shell orders-route' : 'app-shell'}>
    {menu && <button className="scrim" aria-label="메뉴 닫기" onClick={() => setMenu(false)} />}
    <aside className={`sidebar ${menu ? 'open' : ''}`}><Link to="/dashboard" className="brand"><span className="brand-symbol"><Activity size={22} /></span><div>GON<span className="brand-light"> STOCK</span><small>PERSONAL TRADING WORKSPACE</small></div></Link><div className="workspace-label"><span className="avatar">G</span><div>나의 워크스페이스<small>국내 주식 · ETF</small></div><Badge tone="dark">LOCAL</Badge></div><nav aria-label="주 메뉴">{screens.map((screen, i) => { const Icon = icons[i]; return <div key={screen.id}>{(i === 0 || screen.group !== screens[i - 1].group) && <p className="nav-group">{screen.group}</p>}{screen.id === 'strategies' && <NavLink to="/strategies-easy"><Sparkles size={18} /><span>쉬운 전략</span></NavLink>}<NavLink end={screen.id==='settings' || screen.id==='backtest' || screen.id==='strategies'} to={'/' + screen.id}><Icon size={18} /><span>{screen.title}</span>{screen.id === 'alerts' && <small className="nav-count">{state.events.filter(e => !e.read).length}</small>}</NavLink>{screen.id === 'backtest' && <NavLink to="/backtest/williams"><TrendingUp size={18}/><span>윌리엄스 돌파 리서치</span></NavLink>}{screen.id === 'settings' && <NavLink to="/settings/trading"><SlidersHorizontal size={18}/><span>매매 설정</span></NavLink>}{screen.id === 'design' && <NavLink to="/ontology"><Boxes size={18}/><span>온톨로지 3D/4D</span></NavLink>}</div>; })}</nav><div className="sidebar-bottom"><span className={`status-dot ${server?.isolated ? 'amber' : ''}`} /><div>{server?.isolated ? '격리 개발 환경 (DEMO)' : '로컬 데모 환경'}<small>{server?.isolated ? 'KIS 운영 4303 별도 가동 중' : 'KIS 모의투자 별도 연결'}</small></div><CircleHelp size={17} /></div></aside>
    <div className="workspace"><header className="topbar"><div className="breadcrumb"><button className="icon-button mobile-menu" aria-label="메뉴 열기" onClick={() => setMenu(!menu)}><Menu size={20} /></button><span>워크스페이스</span><ChevronRight size={14} /><strong>{current.title}</strong></div><div className="top-actions"><Badge tone={current.id === 'paper' ? 'neutral' : 'teal'}>{current.id === 'guide' ? '읽기 전용 · 실시간 상태' : current.id === 'ontology' ? '읽기 전용 · 라이브 3D/4D 트윈' : current.id === 'trade' && new URLSearchParams(location.search).get('mode') !== 'demo' ? 'KIS 실제 시세 · REST' : current.id === 'settings' ? 'KIS 모의 계좌 · REST' : current.id === 'paper' ? 'KIS 실제 모의 계좌' : current.id === 'dashboard' ? 'DEMO / KIS 모의 · 계좌 요약' : current.id === 'orders' && ordersView ? getOrdersTopBadgeLabel(ordersView) : current.id === 'alerts' ? 'DEMO / KIS 모의 · 운영 이벤트' : current.id === 'risk' ? 'DEMO / KIS 모의 · 공통 한도' : current.id === 'portfolio' ? 'DEMO / KIS 모의 · 환경 선택' : current.id === 'strategies' ? 'DEMO / KIS 모의 · 전략 환경 선택' : current.id === 'strategies-easy' ? 'DEMO / KIS 모의 · 쉬운 전략' : current.id === 'backtest' ? 'KIS 저장 일봉 / DEMO 실험' : current.id === 'data' ? '공개 마스터 / KIS 일봉 / 합성' : current.id === 'market' || current.id === 'watchlist' ? '종목 목록 · KIS 모의 시세' : '합성 데이터 · 로컬 데모'}</Badge><NavLink to="/guide" className={({ isActive }) => isActive ? 'guide-nav-link active' : 'guide-nav-link'} aria-label="사용 가이드" title="사용 가이드"><BookOpen size={15} aria-hidden="true" /><span className="guide-nav-link-label">사용 가이드</span></NavLink><Link to="/settings" className="connection-link"><span className={`status-dot ${available ? '' : 'amber'}`} />{available ? '로컬 서버 연결' : '화면 미리보기'}</Link><Link className="icon-button" to="/alerts" aria-label="알림 열기"><Bell size={18} /></Link><span className="avatar small">G</span></div></header>
      <main id="main" className={compactOrders ? 'compact-orders' : undefined} tabIndex={-1}>{server?.isolated === true && <div className="isolated-dev-banner" role="status" aria-label="격리 개발 환경 안내"><strong>격리 개발 환경</strong><span>DEMO 전용 · KIS 운영 4303 별도 가동 중</span></div>}<div className="page-title"><div>{current.id !== 'settings' && current.id !== 'orders' && <span className="eyebrow">{current.group === '프로젝트' ? 'BUILD WITH UNDERSTANDING' : 'YOUR EDGE, YOUR RULES'}</span>}<h1>{current.title}<span className="title-dot">.</span></h1>{!compactOrders && <p>{current.subtitle}</p>}</div><div className="title-actions">{current.id === 'backtest' && !williamsLab && <Link className="button secondary" to="/backtest/williams">윌리엄스 돌파 리서치</Link>}{current.id === 'backtest' && williamsLab && <Link className="button secondary" to="/backtest">일반 백테스트</Link>}{current.id === 'settings' && !trading && <Link className="button secondary" to="/settings/trading">매매 설정</Link>}<Link to="/risk" className={`button risk-shortcut ${state.risk.halted ? 'danger' : 'quiet'}`}><Square size={13} aria-hidden="true" />{state.risk.halted ? '신규 주문 정지 중' : '긴급정지 관리'}</Link></div></div>
      {compactOrders ? <details className="order-system-status" ref={statusDetails}><summary>
        로컬 {phaseLabels[status.phase]} · KIS 계좌 {phaseLabels[connection.status.phase]}
        {available && !state.risk.halted && ' · 긴급정지 꺼짐'}
      </summary>{environmentStatus}{available && !state.risk.halted && haltStatus}</details> : current.id !== 'settings' && environmentStatus}
      {!available && <div className={`notice ${status.phase === 'loading' ? '' : 'warning'}`} role="status">{status.phase === 'loading' ? '로컬 서버 상태를 확인하고 있습니다.' : status.lastSuccessAt ? '마지막 확인값입니다. 최신 상태 확인 전에는 새 작업을 진행할 수 없습니다.' : '화면 미리보기입니다. 로컬 서버가 연결되면 저장·주문·전략 기능을 사용할 수 있습니다.'}{status.phase !== 'loading' && <> <button onClick={() => void refresh()}>다시 확인</button></>}</div>}
      {!deferHaltStatus && (!compactOrders || !available || state.risk.halted) && haltStatus}
      <Routes key={snapshot.current?.instanceId ?? 'preview'}><Route path="/" element={<Navigate replace to="/dashboard" />} />{screens.map((s, i) => { const Page = routes[i]; return <Route key={s.id} path={'/' + s.id} element={<Page />} />; })}<Route path="/strategies-easy/*" element={<EasyStrategies />} /><Route path="/ontology/*" element={<Suspense fallback={<div className="panel">온톨로지 3D/4D 화면을 불러오는 중입니다…</div>}><Ontology /></Suspense>} /><Route path="/backtest/williams/*" element={<WilliamsResearch />} /><Route path="/settings/trading/*" element={<TradingSettings />} /><Route path="/guide" element={<Guide />} /><Route path="*" element={<div className="empty"><h2>페이지를 찾을 수 없습니다</h2><Link to="/dashboard">대시보드로 돌아가기</Link></div>} /></Routes>
      {deferHaltStatus && haltStatus}
      {current.id === 'settings' && environmentStatus}
      <footer className="footer"><span>GON Stock · 개인 트레이딩 연구실</span><span>로컬 데모는 합성 데이터 · KIS 모의 매매는 실제 모의 API</span><Link to="/design?tab=sources">조사 근거 ↗</Link></footer></main>
    </div>{notice && <div className={`toast ${notice.error ? 'error' : ''}`} role={notice.error ? 'alert' : 'status'}>{notice.error ? <CircleHelp size={18} /> : <Check size={18} />}<span>{notice.text}</span><button className="icon-button" aria-label="알림 닫기" onClick={() => setNotice(null)}><X size={16} /></button></div>}
  </div></ClockProvider></WorkbenchContext.Provider>;
}
