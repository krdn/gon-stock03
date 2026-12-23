/**
 * 전략 스튜디오(`/strategies`) v2 7탭 통합 컨테이너 및 기존 운영 전략 워크벤치.
 * - URL `?tab=overview|evolution|genomes|guardrails|validation|arena|operations`와 기존 `?environment=`를 무손실 동기화한다.
 * - 탭 바 WAI-ARIA roving tabindex (`ArrowLeft`/`ArrowRight`/`Home`/`End`)를 준수한다.
 * - 기존 DEMO/KIS 운영 전략 목록·편집·DEMO 봉 재생(`StrategyStudio`)을 100% 하위 호환으로 보존한다.
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent,
  type SetStateAction,
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { BookOpen, Compass, Lock, Plus, ShieldAlert, Sparkles } from 'lucide-react';
import { masterDataSchema, type MasterDataSnapshot } from '../../../shared/market-data';
import type { Strategy } from '../../../shared/model';
import { useWorkbench } from '../../context';
import {
  defaultEditorDraft,
  editorDraftFromStrategy,
  editorDraftFromTransfer,
  evaluationLabels,
  evaluationTime,
  parseTransferDraft,
  signalLabels,
  type StrategyEditorDraft,
  type StrategyEnvironment,
} from '../../pages/research-rule-form';
import { ArenaTab } from './ArenaTab';
import { EvolutionTab } from './EvolutionTab';
import { GenomesTab } from './GenomesTab';
import { GuardrailsTab } from './GuardrailsTab';
import { OverviewTab } from './OverviewTab';
import { PlaybookMiniBar } from './PlaybookGuideSection';
import {
  fetchArenaSessions,
  fetchAutopilotStatus,
  fetchLocalRsiRuns,
  fetchPaperFeedback,
  fetchResearchCandidates,
  fetchResearchDatasets,
  fetchResearchGenomes,
  fetchResearchOverview,
  fetchResearchRuns,
  isAbortError,
  type AutopilotStatusResponse,
  type ExternalRsiRunEntry,
  type PaperFeedbackResponse,
  type ResearchArenaSessionRecord,
  type ResearchCandidateRecord,
  type ResearchDatasetSummary,
  type ResearchGenomeRecord,
  type ResearchOverviewResponse,
  type ResearchRunRecord,
  type ResearchSectionErrors,
} from './research-api';

const EMPTY_SECTION_ERRORS: ResearchSectionErrors = {
  overview: '',
  datasets: '',
  genomes: '',
  runs: '',
  arenas: '',
  candidates: '',
  rsiRuns: '',
  autopilotStatus: '',
  paperFeedback: '',
};

/** 실패 사유 객체를 사용자 안내 문자열로 정규화한다. */
function formatFetchFailure(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}
import {
  STUDIO_TABS,
  buildStudioSearchParams,
  parseStudioTabFromSearch,
  type StudioTabId,
} from './research-helpers';
import { AiAlphaLabTab } from './AiAlphaLabTab';
import { ResearchHelpPanel } from './ResearchHelpPanel';
import { StrategyCard } from './StrategyCard';
import { StrategyEditor } from './StrategyEditor';
import { StudioOnboardingBanner } from './StudioOnboardingBanner';
import { StudioTabGuideStrip } from './StudioTabGuideStrip';
import { ValidationTab } from './ValidationTab';
import {
  readStudioOnboardingOpen,
  writeStudioOnboardingOpen,
} from './studio-onboarding';

/** 전략 스튜디오 v2 최상위 페이지 (`/strategies`). */
export function Strategies() {
  const [params, setParams] = useSearchParams();
  const { state, busy, available } = useWorkbench();
  const environment: StrategyEnvironment = params.get('environment') === 'kis-paper' ? 'kis-paper' : 'demo';
  const activeTab: StudioTabId = parseStudioTabFromSearch(params);
  const urlRunId = params.get('run');
  const location = useLocation();
  const routerDraft = parseTransferDraft((location.state as { backtestDraft?: unknown } | null)?.backtestDraft);

  const [editorDraft, setEditorDraft] = useState<StrategyEditorDraft>(() =>
    routerDraft ? editorDraftFromTransfer(routerDraft) : defaultEditorDraft(),
  );
  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(() => readStudioOnboardingOpen());
  const onboardingPanelId = useId();
  const onboardingToggleRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const consumedDraftKey = useRef(routerDraft ? location.key : '');

  // 연구 백엔드 상태 (`/api/research/*`)
  const [overview, setOverview] = useState<ResearchOverviewResponse | null>(null);
  const [datasets, setDatasets] = useState<ResearchDatasetSummary[]>([]);
  const [genomes, setGenomes] = useState<ResearchGenomeRecord[]>([]);
  const [runs, setRuns] = useState<ResearchRunRecord[]>([]);
  const [rsiRuns, setRsiRuns] = useState<ExternalRsiRunEntry[]>([]);
  const [arenaSessions, setArenaSessions] = useState<ResearchArenaSessionRecord[]>([]);
  const [candidates, setCandidates] = useState<ResearchCandidateRecord[]>([]);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [candidatesLoaded, setCandidatesLoaded] = useState(false);
  const [autopilotStatus, setAutopilotStatus] = useState<AutopilotStatusResponse | null>(null);
  const [paperFeedback, setPaperFeedback] = useState<PaperFeedbackResponse | null>(null);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackLoaded, setFeedbackLoaded] = useState(false);
  const [researchLoading, setResearchLoading] = useState(false);
  const [researchSettledCount, setResearchSettledCount] = useState(0);
  const [sectionErrors, setSectionErrors] = useState<ResearchSectionErrors>(EMPTY_SECTION_ERRORS);

  // 개요·상세 조회가 공유하는 컬렉션별 단일 단조 세대 카운터 + AbortController (역전 덮어쓰기 원천 차단)
  const collectionSeqRef = useRef<Record<keyof ResearchSectionErrors, number>>({
    overview: 0,
    datasets: 0,
    genomes: 0,
    runs: 0,
    arenas: 0,
    candidates: 0,
    rsiRuns: 0,
    autopilotStatus: 0,
    paperFeedback: 0,
  });
  const coreGenerationRef = useRef(0);
  const feedbackGenerationRef = useRef(0);
  const coreAbortRef = useRef<AbortController | null>(null);
  const detailedAbortRef = useRef<AbortController | null>(null);
  const feedbackAbortRef = useRef<AbortController | null>(null);

  const [selectedRunId, setSelectedRunId] = useState<string | null>(urlRunId);
  const [selectedGenomeId, setSelectedGenomeId] = useState<string | null>(null);

  useEffect(() => {
    if (urlRunId) setSelectedRunId(urlRunId);
  }, [urlRunId]);

  useEffect(() => {
    if (!routerDraft || consumedDraftKey.current === location.key) return;
    consumedDraftKey.current = location.key;
    setEditorDraft(editorDraftFromTransfer(routerDraft));
  }, [routerDraft, location.key]);

  /** 개요·데이터셋·RSI 기록을 컬렉션 공용 세대 카운터 및 AbortController와 함께 조회한다. */
  const loadCoreResearch = useCallback(async () => {
    coreAbortRef.current?.abort();
    const controller = new AbortController();
    coreAbortRef.current = controller;
    const coreGen = ++coreGenerationRef.current;

    const ovSeq = ++collectionSeqRef.current.overview;
    const dsSeq = ++collectionSeqRef.current.datasets;
    const rsiSeq = ++collectionSeqRef.current.rsiRuns;

    setResearchLoading(true);
    const [ovRes, dsRes, rsiRes] = await Promise.allSettled([
      fetchResearchOverview(controller.signal),
      fetchResearchDatasets(controller.signal),
      fetchLocalRsiRuns(controller.signal),
    ]);
    if (controller.signal.aborted) return;

    const nextErrors: Partial<ResearchSectionErrors> = {};

    if (ovSeq === collectionSeqRef.current.overview) {
      if (ovRes.status === 'fulfilled') {
        setOverview(ovRes.value);
        nextErrors.overview = '';
        setRuns(prev => (prev.length === 0 ? ovRes.value.recentRuns : prev));
        setGenomes(prev => (prev.length === 0 ? ovRes.value.topGenomes : prev));
      } else if (!isAbortError(ovRes.reason)) {
        nextErrors.overview = formatFetchFailure(ovRes.reason, '연구 개요를 불러오지 못했습니다.');
      }
    }

    if (dsSeq === collectionSeqRef.current.datasets) {
      if (dsRes.status === 'fulfilled') {
        setDatasets(dsRes.value);
        nextErrors.datasets = '';
      } else if (!isAbortError(dsRes.reason)) {
        if (ovRes.status === 'fulfilled') {
          setDatasets(prev => (prev.length === 0 ? (ovRes.value.datasets ?? prev) : prev));
        }
        nextErrors.datasets = formatFetchFailure(dsRes.reason, '데이터셋 표본 진단을 불러오지 못했습니다.');
      }
    }

    if (rsiSeq === collectionSeqRef.current.rsiRuns) {
      if (rsiRes.status === 'fulfilled') {
        setRsiRuns(rsiRes.value);
        nextErrors.rsiRuns = '';
      } else if (!isAbortError(rsiRes.reason)) {
        nextErrors.rsiRuns = formatFetchFailure(rsiRes.reason, '로컬 bwrap RSI 기록을 불러오지 못했습니다.');
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setSectionErrors(prev => ({ ...prev, ...nextErrors }));
    }
    if (coreGen === coreGenerationRef.current) {
      setResearchLoading(false);
      setResearchSettledCount(c => c + 1);
    }
  }, []);

  /** 진화·게놈·Ablation·검증·아레나 전용 상세 컬렉션을 컬렉션 공용 세대 카운터 및 AbortController와 함께 최신화한다. */
  const loadDetailedResearch = useCallback(async () => {
    detailedAbortRef.current?.abort();
    const controller = new AbortController();
    detailedAbortRef.current = controller;

    const ovSeq = ++collectionSeqRef.current.overview;
    const dsSeq = ++collectionSeqRef.current.datasets;
    const gSeq = ++collectionSeqRef.current.genomes;
    const rSeq = ++collectionSeqRef.current.runs;
    const aSeq = ++collectionSeqRef.current.arenas;
    const cSeq = ++collectionSeqRef.current.candidates;
    const rsiSeq = ++collectionSeqRef.current.rsiRuns;

    setCandidatesLoading(true);
    const [ovRes, gRes, rRes, aRes, cRes, rsiRes] = await Promise.allSettled([
      fetchResearchOverview(controller.signal),
      fetchResearchGenomes({ limit: 200 }, controller.signal),
      fetchResearchRuns({ limit: 50 }, controller.signal),
      fetchArenaSessions({ limit: 30 }, controller.signal),
      fetchResearchCandidates({ limit: 50 }, controller.signal),
      fetchLocalRsiRuns(controller.signal),
    ]);
    if (controller.signal.aborted) {
      if (cSeq === collectionSeqRef.current.candidates) {
        setCandidatesLoading(false);
      }
      return;
    }

    const nextErrors: Partial<ResearchSectionErrors> = {};

    if (ovSeq === collectionSeqRef.current.overview) {
      if (ovRes.status === 'fulfilled') {
        setOverview(ovRes.value);
        nextErrors.overview = '';
      } else if (!isAbortError(ovRes.reason)) {
        nextErrors.overview = formatFetchFailure(ovRes.reason, '연구 개요를 불러오지 못했습니다.');
      }
    }

    if (dsSeq === collectionSeqRef.current.datasets && ovRes.status === 'fulfilled') {
      setDatasets(ovRes.value.datasets);
      nextErrors.datasets = '';
    }

    if (gSeq === collectionSeqRef.current.genomes) {
      if (gRes.status === 'fulfilled') {
        setGenomes(gRes.value);
        nextErrors.genomes = '';
      } else if (!isAbortError(gRes.reason)) {
        nextErrors.genomes = formatFetchFailure(gRes.reason, '게놈 카탈로그를 불러오지 못했습니다.');
      }
    }

    if (rSeq === collectionSeqRef.current.runs) {
      if (rRes.status === 'fulfilled') {
        setRuns(rRes.value);
        nextErrors.runs = '';
      } else if (!isAbortError(rRes.reason)) {
        nextErrors.runs = formatFetchFailure(rRes.reason, '연구 라운드 목록을 불러오지 못했습니다.');
      }
    }

    if (aSeq === collectionSeqRef.current.arenas) {
      if (aRes.status === 'fulfilled') {
        setArenaSessions(aRes.value);
        nextErrors.arenas = '';
      } else if (!isAbortError(aRes.reason)) {
        nextErrors.arenas = formatFetchFailure(aRes.reason, 'Shadow Arena 세션을 불러오지 못했습니다.');
      }
    }

    if (cSeq === collectionSeqRef.current.candidates) {
      setCandidatesLoading(false);
      if (cRes.status === 'fulfilled') {
        setCandidates(cRes.value);
        setCandidatesLoaded(true);
        nextErrors.candidates = '';
      } else if (!isAbortError(cRes.reason)) {
        nextErrors.candidates = formatFetchFailure(cRes.reason, '승격 후보(Candidate) 목록을 불러오지 못했습니다.');
      }
    }

    if (rsiSeq === collectionSeqRef.current.rsiRuns) {
      if (rsiRes.status === 'fulfilled') {
        setRsiRuns(rsiRes.value);
        nextErrors.rsiRuns = '';
      } else if (!isAbortError(rsiRes.reason)) {
        nextErrors.rsiRuns = formatFetchFailure(rsiRes.reason, '로컬 bwrap RSI 기록을 불러오지 못했습니다.');
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setSectionErrors(prev => ({ ...prev, ...nextErrors }));
    }
  }, []);

  /** 정기 자동화 리포트와 `/paper` 체결 피드백을 온디맨드로 독립 조회한다(초기 3-GET 불변 보장). */
  const loadLiveFeedback = useCallback(async () => {
    feedbackAbortRef.current?.abort();
    const controller = new AbortController();
    feedbackAbortRef.current = controller;
    const fbGen = ++feedbackGenerationRef.current;

    const autoSeq = ++collectionSeqRef.current.autopilotStatus;
    const pfSeq = ++collectionSeqRef.current.paperFeedback;

    setFeedbackLoading(true);
    const [autoRes, pfRes] = await Promise.allSettled([
      fetchAutopilotStatus(controller.signal),
      fetchPaperFeedback(controller.signal),
    ]);
    if (controller.signal.aborted) {
      if (fbGen === feedbackGenerationRef.current) {
        setFeedbackLoading(false);
      }
      return;
    }

    const nextErrors: Partial<ResearchSectionErrors> = {};

    if (autoSeq === collectionSeqRef.current.autopilotStatus) {
      if (autoRes.status === 'fulfilled') {
        setAutopilotStatus(autoRes.value);
        nextErrors.autopilotStatus = '';
      } else if (!isAbortError(autoRes.reason)) {
        nextErrors.autopilotStatus = formatFetchFailure(
          autoRes.reason,
          '정기 자동화 리포트 상태를 불러오지 못했습니다.',
        );
      }
    }

    if (pfSeq === collectionSeqRef.current.paperFeedback) {
      if (pfRes.status === 'fulfilled') {
        setPaperFeedback(pfRes.value);
        nextErrors.paperFeedback = '';
      } else if (!isAbortError(pfRes.reason)) {
        nextErrors.paperFeedback = formatFetchFailure(
          pfRes.reason,
          '/paper 모의 체결 피드백을 불러오지 못했습니다.',
        );
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setSectionErrors(prev => ({ ...prev, ...nextErrors }));
    }
    if (fbGen === feedbackGenerationRef.current) {
      setFeedbackLoading(false);
      setFeedbackLoaded(true);
    }
  }, []);

  // 언마운트 시 진행 중인 온디맨드 피드백 조회 취소
  useEffect(() => {
    return () => {
      feedbackAbortRef.current?.abort();
    };
  }, []);

  // 마운트 및 전역 긴급정지 상태 전환 시 연구 개요 동기화
  useEffect(() => {
    void loadCoreResearch();
    return () => {
      coreAbortRef.current?.abort();
    };
  }, [loadCoreResearch, state.risk.halted]);

  // 연구 전용 탭 진입 시 전체 카탈로그·라운드·아레나·후보 데이터 동기화
  useEffect(() => {
    if (activeTab === 'overview' || activeTab === 'operations' || activeTab === 'ai-alpha') return;
    void loadDetailedResearch();
    return () => {
      detailedAbortRef.current?.abort();
    };
  }, [activeTab, loadDetailedResearch]);

  /** 참조가 고정된 연구 상태 갱신 콜백(하위 탭 effect 무한 재조회 방지). */
  const handleDataMutated = useCallback(async () => {
    await loadDetailedResearch();
  }, [loadDetailedResearch]);

  const handleRefreshCore = useCallback(() => {
    void loadCoreResearch();
  }, [loadCoreResearch]);

  const handleRefreshDetailed = useCallback(() => {
    void loadDetailedResearch();
  }, [loadDetailedResearch]);

  const handleGenomeSaved = useCallback(
    async (saved: ResearchGenomeRecord) => {
      setSelectedGenomeId(saved.genomeId);
      await loadDetailedResearch();
    },
    [loadDetailedResearch],
  );

  const isRiskHalted = Boolean(state.risk.halted || overview?.riskHalted);

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  /** 탭 전환 + URL 쿼리(`?tab=`) 동기화(기존 `?environment=` 무손실 유지). */
  function selectTab(nextTab: StudioTabId, opts?: { genomeId?: string; runId?: string; focusTab?: boolean }) {
    if (opts?.genomeId) setSelectedGenomeId(opts.genomeId);
    if (opts?.runId) setSelectedRunId(opts.runId);
    const nextRun =
      nextTab === 'evolution' ? (opts?.runId ?? selectedRunId ?? null) : null;
    const nextParams = buildStudioSearchParams(params, {
      tab: nextTab,
      run: nextRun,
    });
    setParams(nextParams);
    if (opts?.focusTab) {
      const targetIdx = STUDIO_TABS.findIndex(t => t.id === nextTab);
      window.requestAnimationFrame(() => {
        if (targetIdx >= 0) {
          tabRefs.current[targetIdx]?.focus();
        }
        if (nextTab === 'overview') {
          const guideEl = document.querySelector('[data-testid="playbook-guide"]');
          if (guideEl && typeof guideEl.scrollIntoView === 'function') {
            guideEl.scrollIntoView({ block: 'start', behavior: 'smooth' });
          }
        }
      });
    }
  }

  function handleSelectRunId(runId: string | null) {
    setSelectedRunId(runId);
    if (activeTab === 'evolution') {
      const nextParams = buildStudioSearchParams(params, { tab: 'evolution', run: runId });
      setParams(nextParams, { replace: true });
    }
  }

  /** WAI-ARIA roving tabindex 키보드 탭 전환(`ArrowLeft`/`ArrowRight`/`Home`/`End`). */
  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    const total = STUDIO_TABS.length;
    let nextIndex = -1;
    if (e.key === 'ArrowRight') nextIndex = (index + 1) % total;
    else if (e.key === 'ArrowLeft') nextIndex = (index - 1 + total) % total;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = total - 1;
    if (nextIndex === -1) return;

    e.preventDefault();
    const target = STUDIO_TABS[nextIndex];
    selectTab(target.id);
    window.requestAnimationFrame(() => {
      tabRefs.current[nextIndex]?.focus();
    });
  }

  /** 기존 DEMO/KIS 운영 전략 제어 바 + `StrategyStudio` 묶음(overview·operations 공유). */
  const operationsWorkbench = (
    <div className="sv2-operations-wrap">
      <div className="studio-tools">
        <label className="field">
          전략 환경
          <select
            value={environment}
            disabled={!available || busy}
            onChange={e => {
              const next = buildStudioSearchParams(params, {
                environment: e.target.value as StrategyEnvironment,
              });
              setEditorDraft(prev => ({ ...prev, attempted: false, formError: '' }));
              setParams(next);
            }}
          >
            <option value="demo">DEMO 합성 봉</option>
            <option value="kis-paper">KIS 모의 체결가 이벤트</option>
          </select>
        </label>
        <div className="studio-tools-actions">
          <Link
            className="button secondary"
            to={{ search: location.search, hash: '#strategy-editor' }}
            onClick={() => {
              if (editorDraft.editingId) setEditorDraft(defaultEditorDraft());
            }}
          >
            <Plus size={15} />새 전략 만들기
          </Link>
        </div>
      </div>
      <StrategyStudio
        key={environment}
        environment={environment}
        editorDraft={editorDraft}
        setEditorDraft={setEditorDraft}
        layoutSyncToken={researchSettledCount}
      />
    </div>
  );

  return (
    <section className="strategy-studio sv2-root" aria-label="전략 작업">
      {/* v2 상단 헤더 · 전역 긴급정지 배너 · 4평면 상태 필 */}
      <header className="sv2-header-card sv2-research-scope">
        <div className="sv2-header-top">
          <div className="sv2-header-title">
            <span className="eyebrow">STRATEGY STUDIO V2 · AUTONOMOUS EVOLUTION</span>
            <h2>RSI 무인 등반 · 자율 전략·적응형 가드레일 전략 스튜디오</h2>
            <p>
              Plane R 무제한 탐색에서 실패 부검으로 가드레일을 유도하고, U/H/E Paired Ablation과 Shadow Arena를 거쳐 승격 적격성을 검증합니다.
            </p>
          </div>
          <div className="sv2-header-actions">
            <Link
              className="button secondary"
              to={`/strategies-easy?environment=${encodeURIComponent(environment)}`}
              data-testid="strategies-open-easy-link"
            >
              <Sparkles size={15} aria-hidden="true" />
              쉬운 전략 보기
            </Link>
            <button
              ref={onboardingToggleRef}
              type="button"
              className={'button ' + (onboardingOpen ? 'primary' : 'secondary')}
              aria-expanded={onboardingOpen}
              aria-controls={onboardingOpen ? onboardingPanelId : undefined}
              data-testid="studio-onboarding-toggle"
              onClick={() => {
                setOnboardingOpen(prev => {
                  const next = !prev;
                  writeStudioOnboardingOpen(next);
                  return next;
                });
              }}
            >
              <Compass size={15} aria-hidden="true" />
              처음 안내 보기
            </button>
            <button
              ref={helpToggleRef}
              type="button"
              className={'button ' + (helpOpen ? 'primary' : 'secondary')}
              aria-expanded={helpOpen}
              aria-controls={helpOpen ? helpPanelId : undefined}
              onClick={() => setHelpOpen(open => !open)}
            >
              <BookOpen size={15} aria-hidden="true" />
              사용방법 도움말
            </button>
          </div>
        </div>

        {isRiskHalted && (
          <div className="sv2-halt-banner" role="status" data-testid="global-halt-banner">
            <ShieldAlert size={18} aria-hidden="true" />
            <span>전역 긴급정지 활성 중 — 오프라인 연구만 허용, 아레나·승격·주문 차단됨</span>
          </div>
        )}

        <div className="sv2-planes" role="group" aria-label="4평면 격리 실행 상태">
          <div className="sv2-plane-pill plane-r">
            <strong>Plane R · Research Sandbox</strong>
            <span>무제한 탐색 · 돈 0 · 오프라인 연구 상시 허용</span>
          </div>
          <div className="sv2-plane-pill plane-a">
            <strong>Plane A · DEMO Shadow Arena</strong>
            <span>{isRiskHalted ? '긴급정지로 아레나 일시 차단' : '최대 6전략 동일 테이프 토너먼트'}</span>
          </div>
          <div className="sv2-plane-pill plane-p">
            <strong>Plane P · KIS Paper Probation</strong>
            <span>소유자 Arm 필수 · /settings/trading 별도 계약</span>
          </div>
          <div
            className="sv2-plane-pill plane-l"
            aria-disabled="true"
            data-testid="plane-l-locked"
          >
            <strong>
              <Lock size={13} aria-hidden="true" />
              Plane L · Live 🔒
            </strong>
            <span>영구 잠금 — 실거래 주문 코드 경로 부재</span>
          </div>
        </div>
      </header>

      {helpOpen && <ResearchHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

      {onboardingOpen && (
        <StudioOnboardingBanner
          panelId={onboardingPanelId}
          environment={environment}
          activeTab={activeTab}
          onSelectTab={nextTab => selectTab(nextTab)}
          onDismiss={() => {
            setOnboardingOpen(false);
            writeStudioOnboardingOpen(false);
            onboardingToggleRef.current?.focus();
          }}
        />
      )}

      {/* 8개 탭 내비게이션 바 (WAI-ARIA roving tabindex) */}
      <div className="sv2-tablist-wrap sv2-research-scope">
        <div className="sv2-tablist" role="tablist" aria-label="전략 스튜디오 영역">
          {STUDIO_TABS.map((tab, idx) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={el => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                id={`sv2-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`sv2-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                className={`sv2-tab ${selected ? 'active' : ''}`}
                onClick={() => selectTab(tab.id)}
                onKeyDown={e => handleTabKeyDown(e, idx)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 나머지 7개 탭: 작업 진행과정·수동 가이드 콤팩트 1줄 리본 */}
      {activeTab !== 'overview' && (
        <PlaybookMiniBar
          overview={overview}
          datasets={datasets}
          rsiRuns={rsiRuns}
          arenaSessions={arenaSessions}
          onOpenOverviewGuide={() => selectTab('overview', { focusTab: true })}
        />
      )}

      {/* 8개 탭패널 (모든 aria-controls 대상이 DOM에 상시 존재하며 비활성 7개는 hidden) */}
      {STUDIO_TABS.map(tab => {
        const isCurrent = activeTab === tab.id;
        return (
          <div
            key={tab.id}
            id={`sv2-panel-${tab.id}`}
            role="tabpanel"
            aria-labelledby={`sv2-tab-${tab.id}`}
            hidden={!isCurrent}
            className="sv2-tabpanel"
          >
            {isCurrent && <StudioTabGuideStrip tabId={tab.id} />}
            {isCurrent && tab.id === 'overview' && (
              <OverviewTab
                overview={overview}
                datasets={datasets}
                rsiRuns={rsiRuns}
                arenaSessions={arenaSessions}
                autopilotStatus={autopilotStatus}
                paperFeedback={paperFeedback}
                feedbackLoading={feedbackLoading}
                feedbackLoaded={feedbackLoaded}
                loading={researchLoading}
                sectionErrors={sectionErrors}
                isRiskHalted={isRiskHalted}
                onRefresh={handleRefreshCore}
                onLoadLiveFeedback={loadLiveFeedback}
                onSelectTab={selectTab}
                operationsSlot={operationsWorkbench}
              />
            )}

            {isCurrent && tab.id === 'evolution' && (
              <div className="sv2-research-scope">
                <EvolutionTab
                  datasets={datasets}
                  genomes={genomes}
                  runs={runs}
                  rsiRuns={rsiRuns}
                  runsError={sectionErrors.runs}
                  genomesError={sectionErrors.genomes}
                  rsiError={sectionErrors.rsiRuns}
                  onRetryCollections={handleRefreshDetailed}
                  selectedRunId={selectedRunId}
                  isRiskHalted={isRiskHalted}
                  onSelectRunId={handleSelectRunId}
                  onDataMutated={handleDataMutated}
                  onOpenGenomeInTab={(target, genomeId) => selectTab(target, { genomeId })}
                />
              </div>
            )}

            {isCurrent && tab.id === 'genomes' && (
              <div className="sv2-research-scope">
                <GenomesTab
                  genomes={genomes}
                  genomesError={sectionErrors.genomes}
                  onRetryCollections={handleRefreshDetailed}
                  onGenomeSaved={handleGenomeSaved}
                  onInspectGenome={(target, genomeId) => selectTab(target, { genomeId })}
                />
              </div>
            )}

            {isCurrent && tab.id === 'guardrails' && (
              <div className="sv2-research-scope">
                <GuardrailsTab
                  genomes={genomes}
                  genomesError={sectionErrors.genomes}
                  onRetryCollections={handleRefreshDetailed}
                  selectedGenomeId={selectedGenomeId}
                  onSelectGenomeId={setSelectedGenomeId}
                />
              </div>
            )}

            {isCurrent && tab.id === 'validation' && (
              <div className="sv2-research-scope">
                <ValidationTab
                  genomes={genomes}
                  genomesError={sectionErrors.genomes}
                  onRetryCollections={handleRefreshDetailed}
                  selectedGenomeId={selectedGenomeId}
                  onSelectGenomeId={setSelectedGenomeId}
                />
              </div>
            )}

            {isCurrent && tab.id === 'arena' && (
              <div className="sv2-research-scope">
                <ArenaTab
                  datasets={datasets}
                  genomes={genomes}
                  runs={runs}
                  arenaSessions={arenaSessions}
                  candidates={candidates}
                  candidatesLoading={candidatesLoading}
                  candidatesLoaded={candidatesLoaded}
                  arenasError={sectionErrors.arenas}
                  candidatesError={sectionErrors.candidates}
                  runsError={sectionErrors.runs}
                  genomesError={sectionErrors.genomes}
                  onRetryCollections={handleRefreshDetailed}
                  isRiskHalted={isRiskHalted}
                  onDataMutated={handleDataMutated}
                />
              </div>
            )}

            {isCurrent && tab.id === 'ai-alpha' && (
              <div className="sv2-research-scope">
                <AiAlphaLabTab />
              </div>
            )}

            {isCurrent && tab.id === 'operations' && operationsWorkbench}
          </div>
        );
      })}
    </section>
  );
}

/** 환경별 저장 전략 목록·최근 평가·DEMO 재생과 전략 에디터를 조합하는 스튜디오 본문 (100% 하위 호환 보존). */
export function StrategyStudio({
  environment,
  editorDraft,
  setEditorDraft,
  layoutSyncToken = 0,
}: {
  environment: StrategyEnvironment;
  editorDraft: StrategyEditorDraft;
  setEditorDraft: Dispatch<SetStateAction<StrategyEditorDraft>>;
  layoutSyncToken?: number;
}) {
  const kis = environment === 'kis-paper';
  const { state, act, busy, available, server, status } = useWorkbench();
  const { search, hash, key } = useLocation();
  const navigate = useNavigate();
  const strategies = server ? state.strategies.filter(s => (s.environment ?? 'demo') === environment) : [];
  const latest = strategies
    .filter(s => s.evaluations?.length)
    .sort((a, b) => Date.parse(b.evaluations![0].at) - Date.parse(a.evaluations![0].at))[0];
  const evaluation = latest?.evaluations?.[0];
  const [savedId, setSavedId] = useState('');
  const [masterData, setMasterData] = useState<MasterDataSnapshot | null>(null);
  const [masterLoading, setMasterLoading] = useState(false);
  const masterLoadedRef = useRef(false);
  const masterInFlightRef = useRef(false);

  useEffect(() => {
    if (!kis || !available || masterLoadedRef.current || masterInFlightRef.current) return;
    masterInFlightRef.current = true;
    const controller = new AbortController();
    setMasterLoading(true);
    fetch('/api/data/master', { signal: controller.signal })
      .then(res => (res.ok ? res.json() : null))
      .then(raw => {
        if (controller.signal.aborted) return;
        if (!raw) {
          masterInFlightRef.current = false;
          return;
        }
        const parsed = masterDataSchema.safeParse(raw);
        if (parsed.success) {
          masterLoadedRef.current = true;
          masterInFlightRef.current = false;
          setMasterData(parsed.data);
        } else {
          masterInFlightRef.current = false;
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          masterInFlightRef.current = false;
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setMasterLoading(false);
        }
      });
    return () => {
      controller.abort();
      masterInFlightRef.current = false;
    };
  }, [kis, available]);

  const handleEditStrategy = useCallback(
    (strategy: Strategy) => {
      setEditorDraft(editorDraftFromStrategy(strategy));
      navigate({ search, hash: '#strategy-editor' }, { replace: true });
      requestAnimationFrame(() => {
        const heading = document.getElementById('strategy-editor');
        heading?.focus({ preventScroll: true });
        heading?.scrollIntoView({ block: 'start' });
      });
    },
    [setEditorDraft, navigate, search],
  );

  const handleDeletedStrategy = useCallback(
    (deletedId: string) => {
      setEditorDraft(prev => (prev.editingId === deletedId ? defaultEditorDraft() : prev));
    },
    [setEditorDraft],
  );

  useEffect(() => {
    if (savedId) {
      setSavedId('');
      navigate({ search, hash: '#strategy-' + savedId }, { replace: true });
    }
  }, [savedId, navigate, search]);
  const loading = status.phase === 'loading';
  const rechecking = loading && Boolean(server);
  let emptyList = '새 규칙을 저장하면 여기에 표시합니다.';
  let evaluationNotice = '';
  let replayStatus = `합성 봉 #${state.tick} · ${state.playing ? '3초마다 자동 평가 중' : state.risk.halted ? '긴급정지로 재생 시작 차단' : '재생 정지'}`;
  if (!available) {
    if (loading) emptyList = rechecking ? '저장 전략 재확인 중 · 마지막 조회는 0건입니다.' : '저장 전략을 불러오는 중입니다.';
    else emptyList = server ? '마지막 조회는 0건입니다. 최신 목록은 미확인입니다.' : '로컬 조회 실패 · 저장 전략 미확인';
    if (server) {
      const previous = evaluation ? '마지막 조회 기록' : '마지막 조회에서 평가 기록 없음';
      evaluationNotice = (rechecking ? '최신 평가 재확인 중' : '최신 평가 미확인') + ' · ' + previous;
    } else {
      evaluationNotice = loading ? '저장된 평가 불러오는 중' : '로컬 조회 실패 · 평가 미확인';
    }
    replayStatus = rechecking ? '재생 상태 재확인 중' : loading ? '재생 상태 조회 중' : '재생 상태 미확인';
  }
  const targetId = hash.slice(1);
  const targetExists =
    targetId === 'strategy-editor' ||
    (kis && targetId === 'strategy-evaluations') ||
    strategies.some(s => targetId === 'strategy-' + s.id);
  useEffect(() => {
    if (!targetExists) return;
    const target = document.getElementById(targetId);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'start' });
  }, [targetId, targetExists, key]);
  // 상단 비동기 연구 개요 카드 로드 완료 후 포커스된 해시 대상이 뷰포트 밖으로 밀리지 않도록 위치 재보정
  useEffect(() => {
    if (!targetExists || layoutSyncToken === 0) return;
    const target = document.getElementById(targetId);
    if (!target) return;
    if (document.activeElement === target || document.activeElement === document.body) {
      target.scrollIntoView({ block: 'start' });
    }
  }, [layoutSyncToken, targetExists, targetId]);
  return (
    <div className="studio-grid">
      <div className="studio-results">
        {kis ? (
          <section className="panel studio-recent" aria-labelledby="strategy-evaluations">
            <h2 id="strategy-evaluations" tabIndex={-1}>
              최근 KIS 평가
            </h2>
            {evaluationNotice && <p className={loading ? 'studio-meta' : 'studio-warning'}>{evaluationNotice}</p>}
            {latest && evaluation ? (
              <>
                <div className="studio-result-line">
                  <span className={'studio-outcome ' + evaluation.status}>{evaluationLabels[evaluation.status]}</span>
                  <strong>{evaluation.reason}</strong>
                </div>
                <p className="studio-meta">
                  {latest.name} · revision {evaluation.revision} · {signalLabels[evaluation.signal]}
                </p>
                <p className="studio-meta">
                  <time dateTime={evaluation.at}>{evaluationTime.format(new Date(evaluation.at))} KST</time> · 로컬 저장 기록
                </p>
                <Link className="text-link" to={{ search, hash: '#strategy-' + latest.id }}>
                  해당 전략 보기
                </Link>
              </>
            ) : (
              available && (
                <p>
                  {strategies.length
                    ? '평가 기록 없음 · 시작 후 새 체결가 이벤트가 필요합니다.'
                    : '저장된 KIS 전략이 없습니다.'}
                </p>
              )
            )}
          </section>
        ) : (
          <div className="studio-replay">
            <div>
              <strong>DEMO 봉 재생</strong>
              <p className="studio-meta">{replayStatus}</p>
            </div>
            <button
              className="button secondary"
              disabled={busy || !available || (!state.playing && state.risk.halted)}
              onClick={() => void act('playback').catch(() => {})}
            >
              {!available ? '자동 재생 제어' : state.playing ? '자동 재생 정지' : '자동 재생 시작'}
            </button>
          </div>
        )}
        <div className="studio-list-title">
          <h2>저장 전략</h2>
          <span className="studio-meta">
            {server ? `${strategies.length}개${available ? '' : ' · 이전 조회'}` : loading ? '조회 중' : '미확인'}
          </span>
        </div>
        {!strategies.length && <p className="studio-meta">{emptyList}</p>}
        {strategies.map(strategy => (
          <StrategyCard
            key={strategy.id}
            strategy={strategy}
            kis={kis}
            masterInstruments={masterData?.instruments}
            isEditing={editorDraft.editingId === strategy.id}
            onEdit={handleEditStrategy}
            onDeleted={handleDeletedStrategy}
          />
        ))}
        <details className="panel studio-rules">
          <summary>실행 규칙</summary>
          {kis ? (
            <>
              <p>
                검증된 KRX 체결가 이벤트의 이동평균 교차를 평가합니다. 분봉·일봉 계산과 단위가 다릅니다. 표본 부족과
                교차 없음도 기록합니다.
              </p>
              <p>
                계좌 보유 매도가 계약에서 허용되면 수동 보유분도 매도 가능 수량에 포함됩니다. 공통 금액·종목·손실 한도와
                승인 검사를 거치며, 거절된 주문의 예약 횟수와 금액도 사용량에 남습니다. 응답 불명은 재전송하지 말고
                원장을 대조하세요.
              </p>
              <p>
                정지·재시작·연결 중단 후에는 직접 다시 시작해야 합니다. 시작 전에 받은 이벤트는 다시 실행하지 않습니다.
              </p>
            </>
          ) : (
            <p>
              이동평균의 상향 교차는 매수, 하향 교차는 보유 범위의 매도입니다. 수동 매수 보유분도 포함합니다. 같은 봉을
              두 번 평가하지 않습니다. 신규 주문은 다음 봉에서 체결 여부를 판단하며 미체결분은 그 봉에서 만료됩니다.
              서버 재시작 시 전략은 정지합니다.
            </p>
          )}
        </details>
      </div>
      <StrategyEditor
        environment={environment}
        onSaved={setSavedId}
        draft={editorDraft}
        setDraft={setEditorDraft}
        masterData={masterData}
        masterLoading={masterLoading}
      />
    </div>
  );
}
