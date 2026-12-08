/**
 * 전략 스튜디오 v2 ② 진화 랩(Evolution) 탭 컴포넌트.
 * - 원클릭 진화 라운드 제어(`POST /api/research/runs`), 실시간 진행률(`aria-live="polite"`),
 *   이벤트 스트림, CAS `expectedRevision` 일시정지/재개/중단, 인라인 SVG 파레토 산점도,
 *   WAI-ARIA 키보드 계통수(`role="tree"`/`role="treeitem"`) + 스테핑 스톤 분기(`POST /runs/:id/branch`),
 *   로컬 `bwrap` RSI 무인 등반 이력을 제공한다.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { GitBranch, Pause, Play, RefreshCw, Square, Terminal } from 'lucide-react';
import { Badge, Panel } from '../ui';
import { isDocumentVisible, usePageVisibility } from '../../lib/usePageVisibility';
import {
  ResearchApiError,
  branchResearchRun,
  cancelResearchRun,
  fetchResearchRunDetail,
  fetchResearchRunEvents,
  isAbortError,
  isRetryableResearchPollError,
  pauseResearchRun,
  resumeResearchRun,
  startResearchRun,
  type ExternalRsiRunEntry,
  type ResearchBudgetPreset,
  type ResearchDatasetId,
  type ResearchDatasetSummary,
  type ResearchGenomeRecord,
  type ResearchRunEventRecord,
  type ResearchRunMode,
  type ResearchRunRecord,
  type ResearchTrialRecord,
} from './research-api';
import {
  BUDGET_LABELS,
  RUN_MODE_LABELS,
  RUN_STATE_LABELS,
  buildLineageTree,
  fmtNum,
  shortHash,
  type LineageTreeNode,
} from './research-helpers';
import { MiniLineageSvg, ParetoScatterSvg, type ParetoPoint } from './ResearchCharts';

/** 진화 랩 탭 속성. */
export interface EvolutionTabProps {
  datasets: ResearchDatasetSummary[];
  genomes: ResearchGenomeRecord[];
  runs: ResearchRunRecord[];
  rsiRuns: ExternalRsiRunEntry[];
  runsError?: string;
  genomesError?: string;
  rsiError?: string;
  onRetryCollections?: () => void;
  selectedRunId: string | null;
  isRiskHalted: boolean;
  onSelectRunId: (runId: string | null) => void;
  onDataMutated: () => Promise<void> | void;
  onOpenGenomeInTab: (tab: 'guardrails' | 'validation', genomeId: string) => void;
}

interface VisibleTreeItem {
  node: LineageTreeNode;
  depth: number;
  parentId: string | null;
}

/** 활성(실행·대기 중) 라운드 여부 판별. */
function isRunActive(state: ResearchRunRecord['state']): boolean {
  return state === 'queued' || state === 'running';
}

/** 종료(완료·중단·실패) 라운드 여부 판별. */
function isRunTerminal(state: ResearchRunRecord['state']): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'failed';
}

/** 스냅샷 조회 결과 판별 유니온(정상 vs 일시 오류 vs 영구 4xx 오류 vs 중단·만료). */
type RunSnapshotResult =
  | { kind: 'ok'; state: ResearchRunRecord['state'] }
  | { kind: 'transient_error'; message: string }
  | { kind: 'permanent_error'; message: string }
  | { kind: 'aborted_or_stale' };

/** 미확정 시작 요청 재시도용 고정 페이로드. */
interface PendingStartPayload {
  datasetId: ResearchDatasetId;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  parentGenomeId?: string;
}

/** 미확정 시작 요청 멱등성 인텐트. */
interface PendingStartIntent {
  idempotencyKey: string;
  payload: PendingStartPayload;
}

/** 폴링 오류 상태(자동 재시도 가능 일시 오류 vs 영구 4xx 중지 오류). */
interface PollErrorState {
  message: string;
  retryable: boolean;
}

/** 요청별 고유 idempotencyKey를 생성한다. */
function createRunIdempotencyKey(prefix: 'ui-run' | 'ui-branch' = 'ui-run'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** ② 진화 랩 본문. */
export function EvolutionTab({
  datasets,
  genomes,
  runs,
  rsiRuns,
  runsError = '',
  genomesError = '',
  rsiError = '',
  onRetryCollections,
  selectedRunId,
  isRiskHalted,
  onSelectRunId,
  onDataMutated,
  onOpenGenomeInTab,
}: EvolutionTabProps) {
  const [datasetId, setDatasetId] = useState<ResearchDatasetId>('synthetic-regime-benchmark');
  const [mode, setMode] = useState<ResearchRunMode>('evolution');
  const [budgetPreset, setBudgetPreset] = useState<ResearchBudgetPreset>('quick');
  const [seedInput, setSeedInput] = useState('42');
  const [parentGenomeId, setParentGenomeId] = useState('');

  const [activeRun, setActiveRun] = useState<ResearchRunRecord | null>(null);
  const [trials, setTrials] = useState<ResearchTrialRecord[]>([]);
  const [events, setEvents] = useState<ResearchRunEventRecord[]>([]);
  const lastSeqRef = useRef(0);

  const [yMetric, setYMetric] = useState<'dsrQuality' | 'netEdgeQuality'>('dsrQuality');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [focusedTreeId, setFocusedTreeId] = useState<string | null>(null);
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const treeRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const [submitting, setSubmitting] = useState(false);
  const [controlBusy, setControlBusy] = useState<'pause' | 'resume' | 'cancel' | 'branch' | null>(null);
  const [feedback, setFeedback] = useState('');
  const [pollError, setPollError] = useState<PollErrorState | null>(null);

  // 선택된 run이 없으면 가장 최근 run을 자동 복원(새로고침 시 동일 run/결과 유지)
  const effectiveRunId = selectedRunId ?? runs[0]?.id ?? null;

  // 마운트 생명주기·최신 선택 run ID·선택 세대·제어 연산 ID·미확정 멱등키·상태 전이·영구 폴링 중단 추적용 ref
  const mountedRef = useRef(true);
  const selectedRunIdRef = useRef<string | null>(effectiveRunId);
  const selectionGenRef = useRef(0);
  if (selectedRunIdRef.current !== effectiveRunId) {
    selectedRunIdRef.current = effectiveRunId;
    selectionGenRef.current += 1;
  }
  const activeControlOpIdRef = useRef(0);
  const userTouchedParentRef = useRef(false);
  const pendingStartIntentRef = useRef<PendingStartIntent | null>(null);
  const pendingBranchIntentRef = useRef<{
    signature: string;
    idempotencyKey: string;
    branchSeed: string;
  } | null>(null);
  const permanentPollErrorRunIdsRef = useRef<Set<string>>(new Set());
  const onDataMutatedRef = useRef(onDataMutated);
  onDataMutatedRef.current = onDataMutated;
  const prevRunStateByIdRef = useRef<Map<string, ResearchRunRecord['state']>>(new Map());
  const notifiedTerminalRunIdsRef = useRef<Set<string>>(new Set());
  const manualRefreshAbortRef = useRef<AbortController | null>(null);

  // 부모 게놈 기본값: 하드코딩 해시 없이 게놈 목록의 unconstrained 루트 시드에서 동적 선택
  // 단, 미확정 시작 인텐트가 살아 있거나 사용자가 직접 선택을 바꾼 뒤에는 지연 도착한 genomes가 parentGenomeId/payload를 덮어쓰지 못하게 차단
  useEffect(() => {
    if (
      pendingStartIntentRef.current !== null ||
      userTouchedParentRef.current ||
      parentGenomeId ||
      genomes.length === 0
    ) {
      return;
    }
    const unconstrainedSeed =
      genomes.find(
        g =>
          g.unconstrained &&
          g.parentGenomeId === null &&
          g.genome.provenance?.origin === 'seed_catalog' &&
          g.genome.signal.kind === 'ma_crossover',
      ) ??
      genomes.find(g => g.unconstrained && g.parentGenomeId === null) ??
      genomes.find(g => g.unconstrained) ??
      genomes[0];
    setParentGenomeId(unconstrainedSeed.genomeId);
  }, [genomes, parentGenomeId]);

  const loadRunSnapshot = useCallback(
    async (
      requestedRunId: string,
      resetEvents = false,
      signal?: AbortSignal,
    ): Promise<RunSnapshotResult> => {
      const capturedGen = selectionGenRef.current;
      try {
        const detail = await fetchResearchRunDetail(requestedRunId, signal);
        if (
          !mountedRef.current ||
          signal?.aborted ||
          requestedRunId !== selectedRunIdRef.current ||
          capturedGen !== selectionGenRef.current
        ) {
          return { kind: 'aborted_or_stale' };
        }

        const afterSeq = resetEvents ? 0 : lastSeqRef.current;
        const evRes = await fetchResearchRunEvents(requestedRunId, afterSeq, signal);
        if (
          !mountedRef.current ||
          signal?.aborted ||
          requestedRunId !== selectedRunIdRef.current ||
          capturedGen !== selectionGenRef.current
        ) {
          return { kind: 'aborted_or_stale' };
        }

        const filteredEvents = evRes.events.filter(ev => ev.runId === requestedRunId);
        const prevState = prevRunStateByIdRef.current.get(requestedRunId);
        prevRunStateByIdRef.current.set(requestedRunId, detail.run.state);

        permanentPollErrorRunIdsRef.current.delete(requestedRunId);
        setPollError(null);
        setActiveRun(detail.run);
        setTrials(detail.trials);
        if (resetEvents) {
          setEvents(filteredEvents.slice(-80));
        } else if (filteredEvents.length > 0) {
          setEvents(prev => {
            const base = prev.filter(e => e.runId === requestedRunId);
            const seen = new Set(base.map(e => e.seq));
            const merged = [...base];
            for (const item of filteredEvents) {
              if (!seen.has(item.seq)) merged.push(item);
            }
            return merged.slice(-80);
          });
        }
        lastSeqRef.current = evRes.lastSeq;

        // 오직 활성(queued/running)에서 종료(completed/cancelled/failed)로 최초 전이할 때만 상위 1회 통지
        if (
          prevState !== undefined &&
          isRunActive(prevState) &&
          isRunTerminal(detail.run.state) &&
          !notifiedTerminalRunIdsRef.current.has(requestedRunId)
        ) {
          notifiedTerminalRunIdsRef.current.add(requestedRunId);
          void onDataMutatedRef.current();
        }
        return { kind: 'ok', state: detail.run.state };
      } catch (err) {
        if (
          !mountedRef.current ||
          signal?.aborted ||
          isAbortError(err) ||
          requestedRunId !== selectedRunIdRef.current ||
          capturedGen !== selectionGenRef.current
        ) {
          return { kind: 'aborted_or_stale' };
        }
        const retryable = isRetryableResearchPollError(err);
        const message =
          err instanceof Error
            ? err.message
            : retryable
              ? '라운드 상세를 일시적으로 불러오지 못했습니다.'
              : '라운드 정보를 찾을 수 없거나 조회할 수 없습니다.';
        if (!retryable) {
          permanentPollErrorRunIdsRef.current.add(requestedRunId);
          setPollError({ message, retryable: false });
          return { kind: 'permanent_error', message };
        }
        setPollError({ message, retryable: true });
        return { kind: 'transient_error', message };
      }
    },
    [],
  );

  // 선택 라운드 변경 시 즉시 이벤트·시퀀스·오류·제어잠금 초기화 후 AbortController로 초기 스냅샷 1회 조회
  useEffect(() => {
    setEvents([]);
    setPollError(null);
    setControlBusy(null);
    activeControlOpIdRef.current += 1;
    lastSeqRef.current = 0;
    if (!effectiveRunId) {
      setActiveRun(null);
      setTrials([]);
      return;
    }
    permanentPollErrorRunIdsRef.current.delete(effectiveRunId);
    setActiveRun(prev => (prev?.id === effectiveRunId ? prev : null));
    setTrials(prev => (prev.length > 0 && prev[0]?.runId === effectiveRunId ? prev : []));

    const controller = new AbortController();
    void loadRunSnapshot(effectiveRunId, true, controller.signal);
    return () => {
      controller.abort();
    };
  }, [effectiveRunId, loadRunSnapshot]);

  // 활성(queued/running) 라운드에 한해 직렬 setTimeout 체인으로 폴링
  // - 일시 오류(5xx/408/429/네트워크): 600ms 후 자동 재시도·복구
  // - 영구 4xx 오류(예: 404 RUN_NOT_FOUND): 즉시 폴링 중지(추가 요청 0건) 및 알림 배너 유지
  const isVisible = usePageVisibility();
  const wasHiddenRef = useRef(false);
  const listedRunState = effectiveRunId ? (runs.find(r => r.id === effectiveRunId)?.state ?? null) : null;
  const activeRunState =
    activeRun && activeRun.id === effectiveRunId ? activeRun.state : listedRunState;
  const pollStoppedPermanent = Boolean(pollError && !pollError.retryable);

  useEffect(() => {
    if (!isVisible) {
      wasHiddenRef.current = true;
      return;
    }
    if (
      !effectiveRunId ||
      !activeRunState ||
      !isRunActive(activeRunState) ||
      pollStoppedPermanent ||
      permanentPollErrorRunIdsRef.current.has(effectiveRunId)
    ) {
      wasHiddenRef.current = false;
      return;
    }
    const resumedFromHidden = wasHiddenRef.current;
    wasHiddenRef.current = false;
    let cancelled = false;
    let timerId: number | null = null;
    const controller = new AbortController();

    const pollOnce = async () => {
      if (
        !mountedRef.current ||
        cancelled ||
        controller.signal.aborted ||
        !isDocumentVisible() ||
        permanentPollErrorRunIdsRef.current.has(effectiveRunId)
      ) {
        return;
      }
      const result = await loadRunSnapshot(effectiveRunId, false, controller.signal);
      if (
        !mountedRef.current ||
        cancelled ||
        controller.signal.aborted ||
        !isDocumentVisible() ||
        result.kind === 'aborted_or_stale' ||
        result.kind === 'permanent_error'
      ) {
        return;
      }
      if (result.kind === 'ok') {
        if (isRunActive(result.state)) {
          timerId = window.setTimeout(() => {
            void pollOnce();
          }, 350);
        }
        return;
      }
      // 일시 5xx/408/429/네트워크 오류: 선택된 활성 라운드가 유지되는 동안 자동 복구 재시도 예약
      const lastKnown = prevRunStateByIdRef.current.get(effectiveRunId) ?? activeRunState;
      if (
        mountedRef.current &&
        selectedRunIdRef.current === effectiveRunId &&
        !isRunTerminal(lastKnown) &&
        !permanentPollErrorRunIdsRef.current.has(effectiveRunId)
      ) {
        timerId = window.setTimeout(() => {
          void pollOnce();
        }, 600);
      }
    };

    if (resumedFromHidden) {
      void pollOnce();
    } else {
      timerId = window.setTimeout(() => {
        void pollOnce();
      }, 350);
    }

    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      controller.abort();
    };
  }, [isVisible, effectiveRunId, activeRunState, pollStoppedPermanent, loadRunSnapshot]);

  // 마운트 생명주기 추적(React StrictMode 더블 마운트 호환) 및 언마운트 시 지연 응답·수동 새로고침 차단
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      selectionGenRef.current += 1;
      manualRefreshAbortRef.current?.abort();
    };
  }, []);

  /** 원클릭 진화 라운드 시작 (`POST /api/research/runs`) — 실패·응답 유실 재시도 시 동일 멱등키·동일 페이로드 재사용 및 언마운트·세대 가드 적용. */
  async function handleStartRun() {
    let payload: PendingStartPayload;
    let idempotencyKey: string;
    if (pendingStartIntentRef.current !== null) {
      payload = pendingStartIntentRef.current.payload;
      idempotencyKey = pendingStartIntentRef.current.idempotencyKey;
    } else {
      const cleanSeed = seedInput.trim();
      if (!/^[A-Za-z0-9._:-]{1,80}$/.test(cleanSeed)) {
        setFeedback('시드는 영문·숫자·._:- 조합 1~80자로 입력하세요 (예: 42).');
        return;
      }
      payload = {
        datasetId,
        seed: cleanSeed,
        mode,
        budgetPreset,
        parentGenomeId: parentGenomeId || undefined,
      };
      idempotencyKey = createRunIdempotencyKey('ui-run');
      pendingStartIntentRef.current = { idempotencyKey, payload };
    }
    const usedKey = idempotencyKey;
    const capturedGen = selectionGenRef.current;
    const capturedSelectedRunId = selectedRunIdRef.current;

    setSubmitting(true);
    setFeedback('');
    setPollError(null);
    try {
      const res = await startResearchRun({
        ...payload,
        idempotencyKey: usedKey,
      });
      // 본 요청이 사용한 멱등키(usedKey)와 일치할 때만 미확정 시작 인텐트를 폐기한다
      if (pendingStartIntentRef.current?.idempotencyKey === usedKey) {
        pendingStartIntentRef.current = null;
      }
      // 언마운트되었거나 시작 응답 대기 중 사용자가 다른 라운드로 전환했다면 선택창·URL·로컬 상태를 덮어쓰지 않고 목록만 동기화한다
      if (
        !mountedRef.current ||
        selectionGenRef.current !== capturedGen ||
        selectedRunIdRef.current !== capturedSelectedRunId
      ) {
        void onDataMutatedRef.current();
        return;
      }
      permanentPollErrorRunIdsRef.current.delete(res.run.id);
      prevRunStateByIdRef.current.set(res.run.id, res.run.state);
      if (isRunTerminal(res.run.state)) {
        notifiedTerminalRunIdsRef.current.add(res.run.id);
      }
      selectedRunIdRef.current = res.run.id;
      selectionGenRef.current += 1;
      const switchedGen = selectionGenRef.current;
      setActiveRun(res.run);
      setTrials([]);
      setEvents([]);
      lastSeqRef.current = 0;
      onSelectRunId(res.run.id);
      await onDataMutatedRef.current();
      if (
        mountedRef.current &&
        selectedRunIdRef.current === res.run.id &&
        selectionGenRef.current === switchedGen
      ) {
        setFeedback(`진화 라운드 ${shortHash(res.run.id, 14)} 시작됨 (seed=${res.run.seed})`);
      }
    } catch (err) {
      if (
        mountedRef.current &&
        selectionGenRef.current === capturedGen &&
        selectedRunIdRef.current === capturedSelectedRunId
      ) {
        setFeedback(err instanceof Error ? err.message : '진화 라운드 시작에 실패했습니다.');
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  /** CAS expectedRevision 충돌(409) 시 최신 revision으로 1회 안전 재시도한다. */
  async function runWithCasRetry<T>(
    runId: string,
    capturedGen: number,
    currentRev: number,
    action: (rev: number) => Promise<T>,
    canRetryState: (state: ResearchRunRecord['state']) => boolean,
  ): Promise<{ value: T; retried: boolean; fromRevision: number; toRevision: number }> {
    try {
      const value = await action(currentRev);
      return { value, retried: false, fromRevision: currentRev, toRevision: currentRev };
    } catch (err) {
      if (err instanceof ResearchApiError && err.status === 409 && err.code === 'REVISION_CONFLICT') {
        if (!mountedRef.current || runId !== selectedRunIdRef.current || capturedGen !== selectionGenRef.current) {
          throw err;
        }
        const fresh = await fetchResearchRunDetail(runId);
        if (!mountedRef.current || runId !== selectedRunIdRef.current || capturedGen !== selectionGenRef.current) {
          throw err;
        }
        setActiveRun(fresh.run);
        setTrials(fresh.trials);
        if (canRetryState(fresh.run.state)) {
          const value = await action(fresh.run.revision);
          return { value, retried: true, fromRevision: currentRev, toRevision: fresh.run.revision };
        }
      }
      throw err;
    }
  }

  async function handlePause() {
    if (!activeRun || !effectiveRunId || activeRun.id !== effectiveRunId) return;
    const targetRunId = activeRun.id;
    const capturedGen = selectionGenRef.current;
    const opId = ++activeControlOpIdRef.current;
    setControlBusy('pause');
    setFeedback('');
    try {
      const outcome = await runWithCasRetry(
        targetRunId,
        capturedGen,
        activeRun.revision,
        rev => pauseResearchRun(targetRunId, rev),
        s => s === 'queued' || s === 'running',
      );
      const res = outcome.value;
      // 언마운트되었거나 선택된 run이 바뀌었으면 로컬 상태·선택창은 건드리지 않고 목록만 안전 동기화한다
      if (!mountedRef.current || targetRunId !== selectedRunIdRef.current || capturedGen !== selectionGenRef.current) {
        void onDataMutatedRef.current();
        return;
      }
      prevRunStateByIdRef.current.set(res.run.id, res.run.state);
      setActiveRun(res.run);
      await loadRunSnapshot(res.run.id, false);
      if (!mountedRef.current) {
        void onDataMutatedRef.current();
        return;
      }
      await onDataMutatedRef.current();
      if (mountedRef.current && targetRunId === selectedRunIdRef.current && capturedGen === selectionGenRef.current) {
        setFeedback(
          outcome.retried
            ? `CAS 충돌(409, rev.${outcome.fromRevision}→${outcome.toRevision}) 감지 후 최신 revision으로 자동 재시도하여 라운드 일시정지 완료 (revision ${res.run.revision}).`
            : `라운드 일시정지 완료 (revision ${res.run.revision}).`,
        );
      }
    } catch (err) {
      if (mountedRef.current && targetRunId === selectedRunIdRef.current && capturedGen === selectionGenRef.current) {
        setFeedback(err instanceof Error ? err.message : '일시정지에 실패했습니다.');
      }
    } finally {
      if (mountedRef.current && opId === activeControlOpIdRef.current) {
        setControlBusy(null);
      }
    }
  }

  async function handleResume() {
    if (!activeRun || !effectiveRunId || activeRun.id !== effectiveRunId) return;
    const targetRunId = activeRun.id;
    const capturedGen = selectionGenRef.current;
    const opId = ++activeControlOpIdRef.current;
    setControlBusy('resume');
    setFeedback('');
    try {
      const outcome = await runWithCasRetry(
        targetRunId,
        capturedGen,
        activeRun.revision,
        rev => resumeResearchRun(targetRunId, rev),
        s => s === 'paused',
      );
      const res = outcome.value;
      if (!mountedRef.current || targetRunId !== selectedRunIdRef.current || capturedGen !== selectionGenRef.current) {
        void onDataMutatedRef.current();
        return;
      }
      prevRunStateByIdRef.current.set(res.run.id, res.run.state);
      notifiedTerminalRunIdsRef.current.delete(res.run.id);
      setActiveRun(res.run);
      await loadRunSnapshot(res.run.id, false);
      if (!mountedRef.current) {
        void onDataMutatedRef.current();
        return;
      }
      await onDataMutatedRef.current();
      if (mountedRef.current && targetRunId === selectedRunIdRef.current && capturedGen === selectionGenRef.current) {
        setFeedback(
          outcome.retried
            ? `CAS 충돌(409, rev.${outcome.fromRevision}→${outcome.toRevision}) 감지 후 최신 revision으로 자동 재시도하여 라운드 재개 완료 (revision ${res.run.revision}).`
            : `라운드 재개 완료 (revision ${res.run.revision}).`,
        );
      }
    } catch (err) {
      if (mountedRef.current && targetRunId === selectedRunIdRef.current && capturedGen === selectionGenRef.current) {
        setFeedback(err instanceof Error ? err.message : '재개에 실패했습니다.');
      }
    } finally {
      if (mountedRef.current && opId === activeControlOpIdRef.current) {
        setControlBusy(null);
      }
    }
  }

  async function handleCancel() {
    if (!activeRun || !effectiveRunId || activeRun.id !== effectiveRunId) return;
    const targetRunId = activeRun.id;
    const capturedGen = selectionGenRef.current;
    const opId = ++activeControlOpIdRef.current;
    setControlBusy('cancel');
    setFeedback('');
    try {
      const outcome = await runWithCasRetry(
        targetRunId,
        capturedGen,
        activeRun.revision,
        rev => cancelResearchRun(targetRunId, rev),
        s => s === 'queued' || s === 'running' || s === 'paused',
      );
      const res = outcome.value;
      if (!mountedRef.current || targetRunId !== selectedRunIdRef.current || capturedGen !== selectionGenRef.current) {
        void onDataMutatedRef.current();
        return;
      }
      prevRunStateByIdRef.current.set(res.run.id, res.run.state);
      if (isRunTerminal(res.run.state)) {
        notifiedTerminalRunIdsRef.current.add(res.run.id);
      }
      setActiveRun(res.run);
      await loadRunSnapshot(res.run.id, false);
      if (!mountedRef.current) {
        void onDataMutatedRef.current();
        return;
      }
      await onDataMutatedRef.current();
      if (mountedRef.current && targetRunId === selectedRunIdRef.current && capturedGen === selectionGenRef.current) {
        setFeedback(
          outcome.retried
            ? `CAS 충돌(409, rev.${outcome.fromRevision}→${outcome.toRevision}) 감지 후 최신 revision으로 자동 재시도하여 라운드 중단 완료 · 채점된 부분 결과가 보존되었습니다.`
            : `라운드 중단 완료 · 채점된 부분 결과가 보존되었습니다.`,
        );
      }
    } catch (err) {
      if (mountedRef.current && targetRunId === selectedRunIdRef.current && capturedGen === selectionGenRef.current) {
        setFeedback(err instanceof Error ? err.message : '중단에 실패했습니다.');
      }
    } finally {
      if (mountedRef.current && opId === activeControlOpIdRef.current) {
        setControlBusy(null);
      }
    }
  }

  // 현재 선택된 run과 일치하는 스냅샷만 화면/계통수/제어 버튼에 반영(지연 응답 오표시 차단)
  const isCurrentActiveRun = Boolean(activeRun && effectiveRunId && activeRun.id === effectiveRunId);
  const displayedRun = isCurrentActiveRun ? activeRun : null;

  // 계통수 및 파레토 데이터 구성
  const championId = displayedRun?.summary?.championGenomeId ?? displayedRun?.progress.championGenomeId ?? null;
  const treeRoots = useMemo(
    () => buildLineageTree(genomes, trials, championId),
    [genomes, trials, championId],
  );

  const visibleItems = useMemo<VisibleTreeItem[]>(() => {
    const out: VisibleTreeItem[] = [];
    const walk = (nodes: readonly LineageTreeNode[], depth: number, parentId: string | null) => {
      for (const node of nodes) {
        out.push({ node, depth, parentId });
        if (node.children.length > 0 && !collapsedIds.has(node.genomeId)) {
          walk(node.children, depth + 1, node.genomeId);
        }
      }
    };
    walk(treeRoots, 1, null);
    return out;
  }, [treeRoots, collapsedIds]);

  useEffect(() => {
    if (visibleItems.length === 0) return;
    if (!selectedNodeId || !visibleItems.some(i => i.node.genomeId === selectedNodeId)) {
      const preferred = championId && visibleItems.some(i => i.node.genomeId === championId)
        ? championId
        : visibleItems[0].node.genomeId;
      setSelectedNodeId(preferred);
    }
    if (!focusedTreeId || !visibleItems.some(i => i.node.genomeId === focusedTreeId)) {
      setFocusedTreeId(visibleItems[0].node.genomeId);
    }
  }, [visibleItems, selectedNodeId, focusedTreeId, championId]);

  const focusTreeNode = (id: string) => {
    setFocusedTreeId(id);
    setSelectedNodeId(id);
    window.requestAnimationFrame(() => {
      if (mountedRef.current) {
        treeRefs.current.get(id)?.focus();
      }
    });
  };

  /** WAI-ARIA 계통수 키보드 탐색 핸들러. */
  function handleTreeKeyDown(e: KeyboardEvent<HTMLDivElement>, idx: number, item: VisibleTreeItem) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = visibleItems[Math.min(visibleItems.length - 1, idx + 1)];
      if (next) focusTreeNode(next.node.genomeId);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = visibleItems[Math.max(0, idx - 1)];
      if (prev) focusTreeNode(prev.node.genomeId);
    } else if (e.key === 'Home') {
      e.preventDefault();
      if (visibleItems[0]) focusTreeNode(visibleItems[0].node.genomeId);
    } else if (e.key === 'End') {
      e.preventDefault();
      const last = visibleItems[visibleItems.length - 1];
      if (last) focusTreeNode(last.node.genomeId);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (item.node.children.length > 0) {
        if (collapsedIds.has(item.node.genomeId)) {
          setCollapsedIds(prev => {
            const next = new Set(prev);
            next.delete(item.node.genomeId);
            return next;
          });
        } else {
          focusTreeNode(item.node.children[0].genomeId);
        }
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (item.node.children.length > 0 && !collapsedIds.has(item.node.genomeId)) {
        setCollapsedIds(prev => new Set(prev).add(item.node.genomeId));
      } else if (item.parentId) {
        focusTreeNode(item.parentId);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setSelectedNodeId(item.node.genomeId);
    }
  }

  /** 스테핑 스톤에서 자식 분기 라운드 시작 (`POST /api/research/runs/:id/branch`) — 실패·응답 유실 재시도 시 동일 멱등키·시드 재사용 및 언마운트·타 라운드 선택 보호. */
  async function handleBranchFromSteppingStone() {
    const targetRunId = (activeRun?.id === effectiveRunId ? activeRun?.id : effectiveRunId) ?? runs[0]?.id;
    if (!targetRunId || !selectedNodeId) {
      setFeedback('분기 기준 라운드와 스테핑 스톤 노드를 먼저 선택하세요.');
      return;
    }
    const capturedGen = selectionGenRef.current;
    const capturedSelectedRunId = selectedRunIdRef.current;
    const baseSeed = seedInput.trim().slice(0, 48) || '42';
    const branchSignature = `${targetRunId}|${selectedNodeId}|${datasetId}|${mode}|quick|${baseSeed}`;
    let idempotencyKey: string;
    let branchSeed: string;
    if (pendingBranchIntentRef.current?.signature === branchSignature) {
      idempotencyKey = pendingBranchIntentRef.current.idempotencyKey;
      branchSeed = pendingBranchIntentRef.current.branchSeed;
    } else {
      idempotencyKey = createRunIdempotencyKey('ui-branch');
      const suffix = Date.now().toString(36).slice(-4);
      branchSeed = `${baseSeed}-br-${suffix}`;
      pendingBranchIntentRef.current = { signature: branchSignature, idempotencyKey, branchSeed };
    }
    const usedKey = idempotencyKey;

    const opId = ++activeControlOpIdRef.current;
    setControlBusy('branch');
    setFeedback('');
    setPollError(null);
    try {
      const res = await branchResearchRun(targetRunId, {
        genomeId: selectedNodeId,
        datasetId,
        mode,
        budgetPreset: 'quick',
        seed: branchSeed,
        idempotencyKey: usedKey,
      });
      // 본 요청이 사용한 멱등키(usedKey)와 일치할 때만 미확정 분기 인텐트를 폐기한다 (후속 타 라운드 분기 키 보호)
      if (pendingBranchIntentRef.current?.idempotencyKey === usedKey) {
        pendingBranchIntentRef.current = null;
      }
      // 언마운트되었거나 분기 대기 중 사용자가 다른 라운드(run B)로 전환했다면 현재 선택·URL·activeRun·피드백을 덮어쓰지 않고 목록만 안전 동기화한다
      if (
        !mountedRef.current ||
        selectionGenRef.current !== capturedGen ||
        selectedRunIdRef.current !== capturedSelectedRunId
      ) {
        void onDataMutatedRef.current();
        return;
      }
      permanentPollErrorRunIdsRef.current.delete(res.run.id);
      prevRunStateByIdRef.current.set(res.run.id, res.run.state);
      if (isRunTerminal(res.run.state)) {
        notifiedTerminalRunIdsRef.current.add(res.run.id);
      }
      selectedRunIdRef.current = res.run.id;
      selectionGenRef.current += 1;
      const switchedGen = selectionGenRef.current;
      setActiveRun(res.run);
      setTrials([]);
      setEvents([]);
      lastSeqRef.current = 0;
      onSelectRunId(res.run.id);
      await onDataMutatedRef.current();
      if (
        mountedRef.current &&
        selectedRunIdRef.current === res.run.id &&
        selectionGenRef.current === switchedGen
      ) {
        setFeedback(`스테핑 스톤 ${shortHash(selectedNodeId, 10)}에서 자식 분기 라운드(${shortHash(res.run.id, 12)})를 시작했습니다.`);
      }
    } catch (err) {
      if (
        mountedRef.current &&
        selectionGenRef.current === capturedGen &&
        selectedRunIdRef.current === capturedSelectedRunId
      ) {
        setFeedback(err instanceof Error ? err.message : '스테핑 스톤 분기에 실패했습니다.');
      }
    } finally {
      if (mountedRef.current && opId === activeControlOpIdRef.current) {
        setControlBusy(null);
      }
    }
  }

  const paretoPoints = useMemo<ParetoPoint[]>(() => {
    const scoredTrials = trials.filter(t => t.metricVector !== null);
    if (scoredTrials.length > 0) {
      return scoredTrials.map(t => ({
        id: t.trialId,
        genomeId: t.genomeId,
        x: t.metricVector!.tailRiskQuality,
        y: yMetric === 'dsrQuality' ? t.metricVector!.dsrQuality : t.metricVector!.netEdgeQuality,
        score: t.trainScore,
        kind: t.genomeId === championId ? 'champion' : t.hardGatesPassed ? 'keep' : 'revert',
        label: `${shortHash(t.genomeId, 10)} (${t.hardGatesPassed ? '통과' : '미통과'})`,
      }));
    }
    return genomes
      .filter(g => g.latestMetrics?.metricVector)
      .slice(0, 24)
      .map(g => ({
        id: g.genomeId,
        genomeId: g.genomeId,
        x: g.latestMetrics!.metricVector.tailRiskQuality,
        y:
          yMetric === 'dsrQuality'
            ? g.latestMetrics!.metricVector.dsrQuality
            : g.latestMetrics!.metricVector.netEdgeQuality,
        score: g.latestMetrics!.totalScore,
        kind: g.genomeId === championId ? 'champion' : g.latestMetrics!.hardGatesPassed ? 'keep' : 'revert',
        label: shortHash(g.genomeId, 10),
      }));
  }, [trials, genomes, yMetric, championId]);

  const progressPct =
    displayedRun && displayedRun.progress.totalIterations > 0
      ? Math.min(100, Math.round((displayedRun.progress.completedIterations / displayedRun.progress.totalIterations) * 100))
      : 0;
  const canPause = Boolean(displayedRun && (displayedRun.state === 'queued' || displayedRun.state === 'running'));
  const canResume = Boolean(displayedRun && displayedRun.state === 'paused');
  const canCancel = Boolean(
    displayedRun &&
      (displayedRun.state === 'queued' || displayedRun.state === 'running' || displayedRun.state === 'paused'),
  );
  const championHash =
    displayedRun?.summary?.championHash ?? displayedRun?.progress.championDeterministicHash ?? null;

  return (
    <div className="sv2-stack">
      {/* 원클릭 진화 라운드 제어 패널 */}
      <Panel
        eyebrow="PLANE R · EVOLUTION RUNNER"
        title="원클릭 진화 라운드 제어"
        action={
          runs.length > 0 && (
            <label className="sv2-inline-select">
              <span>라운드 선택</span>
              <select
                aria-label="조회할 진화 라운드"
                value={effectiveRunId ?? ''}
                onChange={e => onSelectRunId(e.target.value || null)}
              >
                {runs.map(r => (
                  <option key={r.id} value={r.id}>
                    {shortHash(r.id, 12)} · {RUN_STATE_LABELS[r.state]} (seed:{r.seed})
                  </option>
                ))}
              </select>
            </label>
          )
        }
      >
        {isRiskHalted && (
          <p className="sv2-status-note info" role="status">
            전역 긴급정지 활성 중에도 오프라인 연구(Plane R) 진화 라운드는 허용됩니다(자본 노출 0).
          </p>
        )}

        {(runsError || genomesError) && (
          <div className="sv2-status-note warn sv2-error-row" role="alert" data-testid="evolution-collection-error">
            <span>
              연구 데이터 조회 오류: {[runsError, genomesError].filter(Boolean).join(' · ')}
            </span>
            {onRetryCollections && (
              <button
                type="button"
                className="button secondary sv2-btn-sm"
                onClick={onRetryCollections}
              >
                다시 시도
              </button>
            )}
          </div>
        )}

        <div className="sv2-form-grid-5">
          <label className="field">
            연구 데이터셋
            <select
              aria-label="연구 데이터셋"
              value={datasetId}
              onChange={e => {
                pendingStartIntentRef.current = null;
                setDatasetId(e.target.value as ResearchDatasetId);
              }}
            >
              {datasets.length > 0 ? (
                datasets.map(ds => (
                  <option key={ds.id} value={ds.id}>
                    {ds.id} ({ds.tradingDays}일)
                  </option>
                ))
              ) : (
                <>
                  <option value="synthetic-regime-benchmark">synthetic-regime-benchmark</option>
                  <option value="observed-daily-local">observed-daily-local</option>
                </>
              )}
            </select>
          </label>
          <label className="field">
            탐색 모드
            <select
              aria-label="탐색 모드"
              value={mode}
              onChange={e => {
                pendingStartIntentRef.current = null;
                setMode(e.target.value as ResearchRunMode);
              }}
            >
              {(Object.keys(RUN_MODE_LABELS) as ResearchRunMode[]).map(k => (
                <option key={k} value={k}>
                  {RUN_MODE_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            예산 프리셋
            <select
              aria-label="예산 프리셋"
              value={budgetPreset}
              onChange={e => {
                pendingStartIntentRef.current = null;
                setBudgetPreset(e.target.value as ResearchBudgetPreset);
              }}
            >
              {(Object.keys(BUDGET_LABELS) as ResearchBudgetPreset[]).map(k => (
                <option key={k} value={k}>
                  {BUDGET_LABELS[k]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            결정론 시드
            <input
              aria-label="결정론 시드"
              type="text"
              value={seedInput}
              onChange={e => {
                pendingStartIntentRef.current = null;
                setSeedInput(e.target.value);
              }}
              placeholder="42"
            />
          </label>
          <label className="field">
            부모 게놈
            <select
              aria-label="부모 게놈"
              value={parentGenomeId}
              onChange={e => {
                pendingStartIntentRef.current = null;
                userTouchedParentRef.current = true;
                setParentGenomeId(e.target.value);
              }}
            >
              <option value="">자동 선택 (기본 시드)</option>
              {genomes.map(g => (
                <option key={g.genomeId} value={g.genomeId}>
                  {shortHash(g.genomeId, 10)} · {g.genome.signal.kind}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="sv2-action-bar">
          <button
            type="button"
            className="button primary sv2-btn"
            onClick={() => void handleStartRun()}
            disabled={submitting}
          >
            <Play size={14} aria-hidden="true" />
            {submitting ? '라운드 시작 중...' : '진화 라운드 시작'}
          </button>
          <button
            type="button"
            className="button secondary sv2-btn"
            onClick={() => void handlePause()}
            disabled={!canPause || controlBusy !== null}
          >
            <Pause size={14} aria-hidden="true" />
            일시정지
          </button>
          <button
            type="button"
            className="button secondary sv2-btn"
            onClick={() => void handleResume()}
            disabled={!canResume || controlBusy !== null}
          >
            <Play size={14} aria-hidden="true" />
            재개
          </button>
          <button
            type="button"
            className="button danger sv2-btn"
            onClick={() => void handleCancel()}
            disabled={!canCancel || controlBusy !== null}
          >
            <Square size={14} aria-hidden="true" />
            라운드 중단
          </button>
          {effectiveRunId && (
            <button
              type="button"
              className="button secondary sv2-btn"
              onClick={() => {
                manualRefreshAbortRef.current?.abort();
                const controller = new AbortController();
                manualRefreshAbortRef.current = controller;
                void loadRunSnapshot(effectiveRunId, false, controller.signal);
              }}
            >
              <RefreshCw size={14} aria-hidden="true" />
              새로고침
            </button>
          )}
        </div>

        {pollError && (
          <div className="sv2-status-note warn sv2-error-row" role="alert" data-testid="evolution-poll-error">
            <span>
              {pollError.retryable
                ? `라운드 상태 조회 일시 오류: ${pollError.message}${activeRunState && isRunActive(activeRunState) ? ' (자동 재시도 중...)' : ''}`
                : `라운드 상태 조회 영구 오류(자동 폴링 중지됨): ${pollError.message}`}
            </span>
            {effectiveRunId && (
              <button
                type="button"
                className="button secondary sv2-btn-sm"
                onClick={() => {
                  manualRefreshAbortRef.current?.abort();
                  const controller = new AbortController();
                  manualRefreshAbortRef.current = controller;
                  void loadRunSnapshot(effectiveRunId, false, controller.signal);
                }}
              >
                {pollError.retryable ? '지금 재시도' : '수동 다시 조회'}
              </button>
            )}
          </div>
        )}

        {feedback && (
          <p className="sv2-status-note info" role="status">
            {feedback}
          </p>
        )}

        {/* 실시간 진행률 (aria-live="polite") */}
        <div className="sv2-run-live" aria-live="polite" data-testid="evolution-run-status">
          {!displayedRun ? (
            <p className="sv2-muted">
              {effectiveRunId
                ? '선택된 진화 라운드 상세 정보를 불러오는 중입니다…'
                : '진화 라운드를 시작하면 워커 스레드에서 Purged WFO·CPCV·비용 스트레스·U/H/E Ablation을 결정론적으로 실행합니다.'}
            </p>
          ) : (
            <>
              <div className="sv2-run-live-head">
                <div className="sv2-chip-row">
                  <strong data-testid="active-run-id">{displayedRun.id}</strong>
                  <Badge
                    tone={
                      displayedRun.state === 'completed'
                        ? 'teal'
                        : displayedRun.state === 'paused' || displayedRun.state === 'cancelled'
                          ? 'amber'
                          : 'neutral'
                    }
                  >
                    {RUN_STATE_LABELS[displayedRun.state]}
                  </Badge>
                  <Badge tone="neutral">rev.{displayedRun.revision}</Badge>
                  <Badge tone="neutral">seed: {displayedRun.seed}</Badge>
                  {displayedRun.errorCode && <Badge tone="amber">{displayedRun.errorCode}</Badge>}
                </div>
                <span className="number">
                  {displayedRun.progress.completedIterations} / {displayedRun.progress.totalIterations} 회 ({progressPct}%)
                </span>
              </div>

              <div
                className="sv2-progress-track"
                role="progressbar"
                aria-label="진화 라운드 진행률"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPct}
              >
                <div className="sv2-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>

              <dl className="sv2-dl-grid">
                <div>
                  <dt>챔피언 게놈 ID</dt>
                  <dd>
                    <code data-testid="champion-genome-id">
                      {displayedRun.summary?.championGenomeId ?? displayedRun.progress.championGenomeId}
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>결정론 챔피언 해시</dt>
                  <dd>
                    <code data-testid="champion-hash">{championHash ?? '계산 대기 중'}</code>
                  </dd>
                </div>
                <div>
                  <dt>챔피언 점수 (Train / Holdout)</dt>
                  <dd className="number">
                    {fmtNum(displayedRun.summary?.championScore ?? displayedRun.progress.championScore, 4)} /{' '}
                    {fmtNum(displayedRun.summary?.championHoldoutScore, 4)}
                  </dd>
                </div>
                <div>
                  <dt>시행 원장 (채점 시행 수)</dt>
                  <dd className="number">
                    {trials.filter(t => t.status === 'scored').length}건 채점 / 전체 {trials.length}건
                    {displayedRun.summary && ` · N_cum ${displayedRun.summary.nCumulative}`}
                  </dd>
                </div>
              </dl>

              {displayedRun.state === 'cancelled' && (
                <p className="sv2-status-note warn" data-testid="cancelled-partial-notice">
                  중단 시점까지의 부분 결과가 보존되었습니다(완료 반복 {displayedRun.progress.completedIterations}회, 보존 시행 {trials.length}건, 챔피언 {shortHash(displayedRun.progress.championGenomeId, 12)}).
                </p>
              )}
            </>
          )}
        </div>
      </Panel>

      {/* 파레토 산점도 + 계통수 & 스테핑 스톤 분기 */}
      <div className="sv2-grid-2">
        <Panel
          eyebrow="PARETO FRONTIER"
          title="파레토 산점도 (꼬리위험 vs 수익·DSR)"
          action={
            <div className="sv2-seg" role="group" aria-label="파레토 Y축 지표">
              <button
                type="button"
                className={yMetric === 'dsrQuality' ? 'active' : ''}
                onClick={() => setYMetric('dsrQuality')}
              >
                DSR 품질
              </button>
              <button
                type="button"
                className={yMetric === 'netEdgeQuality' ? 'active' : ''}
                onClick={() => setYMetric('netEdgeQuality')}
              >
                순엣지 품질
              </button>
            </div>
          }
        >
          <ParetoScatterSvg
            points={paretoPoints}
            selectedGenomeId={selectedNodeId}
            yAxisLabel={yMetric === 'dsrQuality' ? 'DSR 품질 (dsrQuality)' : '순엣지 품질 (netEdgeQuality)'}
            onSelect={gid => setSelectedNodeId(gid)}
          />
          {selectedNodeId && (
            <div className="sv2-inline-actions sv2-mt-sm">
              <button
                type="button"
                className="button secondary sv2-btn-sm"
                onClick={() => onOpenGenomeInTab('guardrails', selectedNodeId)}
              >
                선택 노드 Ablation 보기
              </button>
              <button
                type="button"
                className="button secondary sv2-btn-sm"
                onClick={() => onOpenGenomeInTab('validation', selectedNodeId)}
              >
                선택 노드 검증 랩 보기
              </button>
            </div>
          )}
        </Panel>

        <Panel
          eyebrow="LINEAGE TREE & STEPPING STONE"
          title="전략 계통수 (키보드 탐색 · 스테핑 스톤 분기)"
          action={
            <button
              type="button"
              className="button primary sv2-btn-sm"
              onClick={() => void handleBranchFromSteppingStone()}
              disabled={!selectedNodeId || (!activeRun && runs.length === 0) || controlBusy !== null}
            >
              <GitBranch size={14} aria-hidden="true" />
              스테핑 스톤에서 분기
            </button>
          }
        >
          <MiniLineageSvg
            roots={treeRoots}
            selectedGenomeId={selectedNodeId}
            onSelect={gid => focusTreeNode(gid)}
          />

          <div
            className="sv2-lineage-tree"
            role="tree"
            aria-label="전략 계통수"
          >
            {visibleItems.length === 0 ? (
              <p className="sv2-muted">표시할 계통 노드가 없습니다.</p>
            ) : (
              visibleItems.map((item, idx) => {
                const { node, depth } = item;
                const hasChildren = node.children.length > 0;
                const expanded = hasChildren && !collapsedIds.has(node.genomeId);
                const selected = node.genomeId === selectedNodeId;
                const focused = node.genomeId === focusedTreeId;
                return (
                  <div
                    key={node.genomeId}
                    ref={el => {
                      if (el) treeRefs.current.set(node.genomeId, el);
                      else treeRefs.current.delete(node.genomeId);
                    }}
                    role="treeitem"
                    aria-level={depth}
                    aria-selected={selected}
                    aria-expanded={hasChildren ? expanded : undefined}
                    tabIndex={focused ? 0 : -1}
                    className={`sv2-tree-item ${selected ? 'selected' : ''}`}
                    style={{ paddingLeft: `${(depth - 1) * 18 + 10}px` }}
                    data-genome-id={node.genomeId}
                    data-depth={depth}
                    onClick={() => focusTreeNode(node.genomeId)}
                    onKeyDown={e => handleTreeKeyDown(e, idx, item)}
                  >
                    <span className="sv2-tree-caret" aria-hidden="true">
                      {hasChildren ? (expanded ? '▾' : '▸') : '•'}
                    </span>
                    <code>{shortHash(node.genomeId, 10)}</code>
                    <span className="sv2-tree-meta">
                      {node.signalKind} · {node.unconstrained ? '무제한' : `규칙 ${node.ruleCount}`}
                      {node.trainScore !== null ? ` · ${node.trainScore.toFixed(3)}` : ''}
                    </span>
                    {node.isChampion && <Badge tone="teal">챔피언</Badge>}
                    {depth > 1 && <Badge tone="neutral">자식 Lv.{depth}</Badge>}
                  </div>
                );
              })
            )}
          </div>
          {runs.length === 0 && (
            <p className="sv2-muted sv2-mt-xs">
              먼저 진화 라운드를 1회 이상 실행하면 선택한 계통 노드에서 스테핑 스톤 분기를 시작할 수 있습니다.
            </p>
          )}
        </Panel>
      </div>

      {/* 실시간 이벤트 스트림 & 로컬 bwrap RSI 무인 등반 이력 */}
      <div className="sv2-grid-2">
        <Panel eyebrow="EVENT STREAM" title={`실시간 라운드 이벤트 (${events.length}건)`}>
          {events.length === 0 ? (
            <p className="sv2-muted">수신된 라운드 이벤트가 없습니다.</p>
          ) : (
            <ol className="sv2-event-list">
              {[...events].reverse().slice(0, 20).map(ev => (
                <li key={`${ev.runId}-${ev.seq}`}>
                  <span className="sv2-event-seq">#{ev.seq}</span>
                  <strong>{ev.eventType}</strong>
                  <span className="sv2-muted">
                    {typeof ev.payload.hypothesis === 'string'
                      ? ev.payload.hypothesis
                      : typeof ev.payload.genomeId === 'string'
                        ? `genome ${shortHash(ev.payload.genomeId, 10)}`
                        : typeof ev.payload.code === 'string'
                          ? ev.payload.code
                          : ''}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </Panel>

        <Panel eyebrow="KERNEL SANDBOX RSI" title={`로컬 bwrap RSI 무인 등반 이력 (${rsiError ? '조회 실패' : `${rsiRuns.length}건`})`}>
          {rsiError ? (
            <div className="sv2-status-note warn sv2-error-row" role="alert" data-testid="evolution-rsi-error">
              <span>로컬 bwrap RSI 이력 조회 실패: {rsiError}</span>
              {onRetryCollections && (
                <button
                  type="button"
                  className="button secondary sv2-btn-sm"
                  onClick={onRetryCollections}
                >
                  다시 시도
                </button>
              )}
            </div>
          ) : rsiRuns.length === 0 ? (
            <div className="sv2-empty-inline">
              <Terminal size={18} aria-hidden="true" />
              <p>로컬 bwrap RSI 무인 등반 기록이 비어 있습니다.</p>
              <p className="sv2-muted">
                `rsi-runner` 실행 완료 시 Train/Holdout 점수 변화, KEEP/REVERT/ERROR 건수, 6대 지표 델타 및 회차별 표가 여기에 표시됩니다.
              </p>
            </div>
          ) : (
            <div className="sv2-stack-sm">
              {rsiRuns.slice(0, 3).map(run => (
                <article key={run.runId} className="sv2-rsi-card">
                  <div className="sv2-chip-row">
                    <strong><code>{run.runId}</code></strong>
                    <Badge tone={run.verified ? 'teal' : 'neutral'}>{run.status}</Badge>
                    <span className="number">
                      KEEP {run.keptCount} · REVERT {run.revertedCount} · ERR {run.errorCount}
                    </span>
                  </div>
                  <p className="sv2-muted">
                    Train {fmtNum(run.baselineTrainScore, 3)} → {fmtNum(run.bestTrainScore, 3)} · Holdout{' '}
                    {fmtNum(run.baselineHoldoutScore, 3)} → {fmtNum(run.bestHoldoutScore, 3)}
                  </p>
                  {Object.keys(run.metricDeltas).length > 0 && (
                    <div className="sv2-chip-row">
                      {Object.entries(run.metricDeltas).map(([k, v]) => (
                        <Badge key={k} tone={v >= 0 ? 'teal' : 'amber'}>
                          {k}: {v >= 0 ? '+' : ''}
                          {v.toFixed(4)}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {run.steps.length > 0 && (
                    <div className="sv2-table-scroll">
                      <table className="sv2-table">
                        <caption>RSI 무인 등반 회차별 단계 ({run.runId})</caption>
                        <thead>
                          <tr>
                            <th scope="col">회차</th>
                            <th scope="col">판정</th>
                            <th scope="col">사유</th>
                            <th scope="col">Train</th>
                            <th scope="col">Holdout</th>
                          </tr>
                        </thead>
                        <tbody>
                          {run.steps.slice(0, 12).map(s => (
                            <tr key={`${run.runId}-${s.iteration}`}>
                              <td className="number">{s.iteration}</td>
                              <td>{s.action}</td>
                              <td><code>{s.reasonCode ?? '—'}</code></td>
                              <td className="number">{fmtNum(s.trainScore, 4)}</td>
                              <td className="number">{fmtNum(s.holdoutScore, 4)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}
