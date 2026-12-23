/**
 * 쉬운 전략(`/strategies-easy`) 메인 뷰 컴포넌트.
 * - 자동차 계기판 + 일상 한국어 한 줄 해설 콘셉트로 전략 현황·초보용 프리셋·연구실 검증 통과 추천 후보를 제공한다.
 * - 기존 검증 API(`GET /api/state`, `GET /api/research/overview`, `/candidates`, `/genomes`,
 *   `/paper-feedback`, `/ai-alpha/head-to-head`, `POST /api/strategies/toggle`, `POST /api/strategies`)만 사용한다.
 * - 실거래(Live) 조작은 영구 잠금 배지로 차단하며, 긴급정지 시 모든 토글·추가 버튼을 즉시 잠근다.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Calculator,
  CheckCircle2,
  Clock,
  Compass,
  Lock,
  Plus,
  Power,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { masterDataSchema, type MasterDataSnapshot } from '../../../shared/market-data';
import { useWorkbench } from '../../context';
import type { StrategyEnvironment } from '../../pages/research-rule-form';
import {
  fetchAiAlphaHeadToHead,
  fetchPaperFeedback,
  fetchResearchCandidates,
  fetchResearchGenomes,
  fetchResearchOverview,
  type AiAlphaHeadToHeadView,
  type PaperFeedbackResponse,
  type ResearchCandidateRecord,
  type ResearchGenomeRecord,
  type ResearchOverviewResponse,
} from './research-api';
import {
  DEFAULT_PRINCIPAL_MANWON,
  EASY_BEGINNER_PRESETS,
  MAX_PRINCIPAL_MANWON,
  MIN_PRINCIPAL_MANWON,
  PRINCIPAL_PRESETS_MANWON,
  buildCandidateCreatePayload,
  buildEasyCandidateCardModels,
  buildMyStrategyCardModels,
  buildPresetStrategyPayload,
  clampPrincipalManwon,
  computeOverallDashboardStatus,
  evaluateSafeOrderQty,
  formatKoreanMoney,
  parseLiveStateSnapshot,
  resolvePostToggleBanner,
  summarizeHeadToHeadEasy,
  validateToggleSnapshotFreshness,
  type EasyCandidateCardModel,
  type EasyMyStrategyCardModel,
  type EasyPresetItem,
  type LiveStateToggleCheckSnapshot,
  type MasterLoadStatus,
} from './easy-strategy-model';
import {
  EASY_STYLE_LABELS,
  buildPaperFeedbackTimeline,
  buildStrategyEvaluationTimeline,
  type EasyStrategyStyle,
} from './easy-strategy-translator';
import { EasyConfirmModal, type EasyConfirmRequest } from './EasyConfirmModal';
import { EasyStrategyDrawer, type EasyDrawerTarget } from './EasyStrategyDrawer';

type StyleFilter = 'all' | EasyStrategyStyle;

const STYLE_FILTER_OPTIONS: readonly { id: StyleFilter; label: string }[] = [
  { id: 'all', label: '전체' },
  { id: 'stable', label: EASY_STYLE_LABELS.stable },
  { id: 'balanced', label: EASY_STYLE_LABELS.balanced },
  { id: 'aggressive', label: EASY_STYLE_LABELS.aggressive },
];

export function EasyStrategiesView() {
  const [params, setParams] = useSearchParams();
  const { state, act, refresh, available, busy, server } = useWorkbench();

  const environment: StrategyEnvironment =
    params.get('environment') === 'kis-paper' ? 'kis-paper' : 'demo';
  const isKis = environment === 'kis-paper';
  const isRiskHalted = state.risk.halted === true;

  // 즉시 반응형 원금 시뮬레이터 상태(단위: 만 원)
  const [principalManwon, setPrincipalManwon] = useState<number>(DEFAULT_PRINCIPAL_MANWON);
  const [principalInput, setPrincipalInput] = useState<string>(String(DEFAULT_PRINCIPAL_MANWON));

  // 추천 후보 성격 필터
  const [styleFilter, setStyleFilter] = useState<StyleFilter>('all');

  // 연구실 데이터(`/api/research/*`)
  const [overview, setOverview] = useState<ResearchOverviewResponse | null>(null);
  const [candidates, setCandidates] = useState<ResearchCandidateRecord[]>([]);
  const [genomes, setGenomes] = useState<ResearchGenomeRecord[]>([]);
  const [paperFeedback, setPaperFeedback] = useState<PaperFeedbackResponse | null>(null);
  const [headToHead, setHeadToHead] = useState<AiAlphaHeadToHeadView | null>(null);
  const [researchLoading, setResearchLoading] = useState<boolean>(false);
  const [researchNotice, setResearchNotice] = useState<string | null>(null);
  const [masterData, setMasterData] = useState<MasterDataSnapshot | null>(null);
  const [masterStatus, setMasterStatus] = useState<MasterLoadStatus>('idle');
  const masterStatusRef = useRef<MasterLoadStatus>('idle');
  masterStatusRef.current = masterStatus;
  const masterAbortRef = useRef<AbortController | null>(null);
  const masterGenRef = useRef(0);

  // 2단계 확인 모달 & 상세 슬라이드 패널 상태
  const [confirmRequest, setConfirmRequest] = useState<EasyConfirmRequest | null>(null);
  const [confirmSubmitting, setConfirmSubmitting] = useState<boolean>(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [drawerTarget, setDrawerTarget] = useState<EasyDrawerTarget | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    tone: 'good' | 'danger';
    text: string;
  } | null>(null);

  const presetsSectionRef = useRef<HTMLElement>(null);
  const feedbackBannerRef = useRef<HTMLDivElement>(null);
  const safeFocusHeadingRef = useRef<HTMLHeadingElement>(null);
  const fetchGenRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const liveStateAbortRef = useRef<AbortController | null>(null);

  /** 환경 전환 (URL `?environment=demo|kis-paper` 동기화). */
  const handleSelectEnvironment = useCallback(
    (nextEnv: StrategyEnvironment) => {
      if (nextEnv === environment) return;
      const next = new URLSearchParams(params);
      next.set('environment', nextEnv);
      setParams(next, { replace: false });
      setFeedbackBanner(null);
    },
    [environment, params, setParams],
  );

  /** 원금 프리셋 선택. */
  const handlePrincipalPreset = useCallback((manwon: number) => {
    const safe = clampPrincipalManwon(manwon);
    setPrincipalManwon(safe);
    setPrincipalInput(String(safe));
  }, []);

  /** 원금 직접 입력 즉시 반영(범위 클램핑). */
  const handlePrincipalInputChange = useCallback((rawValue: string) => {
    setPrincipalInput(rawValue);
    const trimmed = rawValue.replaceAll(',', '').trim();
    if (!trimmed) return;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      setPrincipalManwon(clampPrincipalManwon(numeric));
    }
  }, []);

  const handlePrincipalInputBlur = useCallback(() => {
    const safe = clampPrincipalManwon(principalInput);
    setPrincipalManwon(safe);
    setPrincipalInput(String(safe));
  }, [principalInput]);

  /** 연구실 읽기 전용 데이터를 병렬 조회한다. */
  const loadResearchData = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const gen = ++fetchGenRef.current;

    setResearchLoading(true);
    setResearchNotice(null);

    const [ovRes, candRes, genRes, fbRes, h2hRes] = await Promise.allSettled([
      fetchResearchOverview(controller.signal),
      fetchResearchCandidates({ limit: 40 }, controller.signal),
      fetchResearchGenomes({ limit: 60 }, controller.signal),
      fetchPaperFeedback(controller.signal),
      fetchAiAlphaHeadToHead(controller.signal),
    ]);

    if (controller.signal.aborted || gen !== fetchGenRef.current) return;

    let failedCount = 0;
    if (ovRes.status === 'fulfilled') setOverview(ovRes.value);
    else failedCount++;

    if (candRes.status === 'fulfilled') setCandidates(candRes.value);
    else failedCount++;

    if (genRes.status === 'fulfilled') setGenomes(genRes.value);
    else failedCount++;

    if (fbRes.status === 'fulfilled') setPaperFeedback(fbRes.value);
    if (h2hRes.status === 'fulfilled') setHeadToHead(h2hRes.value);

    if (failedCount >= 3) {
      setResearchNotice(
        '연구실 추천 목록을 잠시 불러오지 못했습니다. 내 전략과 초보용 추천 프리셋은 그대로 이용할 수 있습니다.',
      );
    }
    setResearchLoading(false);
  }, []);

  /** KRX 종목 마스터를 조회·재시도한다 (`server/http.ts`와 동일 적격 판정 기준). */
  const loadMasterData = useCallback(async () => {
    masterAbortRef.current?.abort();
    const controller = new AbortController();
    masterAbortRef.current = controller;
    const gen = ++masterGenRef.current;

    setMasterStatus('loading');
    try {
      const response = await fetch('/api/data/master', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        if (!controller.signal.aborted && gen === masterGenRef.current) {
          setMasterStatus('error');
        }
        return;
      }
      const raw = await response.json().catch(() => null);
      if (controller.signal.aborted || gen !== masterGenRef.current) return;
      const parsed = raw ? masterDataSchema.safeParse(raw) : null;
      if (parsed?.success) {
        setMasterData(parsed.data);
        setMasterStatus('ready');
      } else {
        setMasterStatus('error');
      }
    } catch {
      if (!controller.signal.aborted && gen === masterGenRef.current) {
        setMasterStatus('error');
      }
    }
  }, []);

  /** 실시간 `GET /api/state`를 캐시 없이 직접 조회한다 (토글 사전·사후 상태 검증용, 언마운트 시 즉시 abort). */
  const fetchLiveStateSnapshot = useCallback(async (): Promise<LiveStateToggleCheckSnapshot | null> => {
    liveStateAbortRef.current?.abort();
    const controller = new AbortController();
    liveStateAbortRef.current = controller;
    try {
      const response = await fetch('/api/state', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (controller.signal.aborted || !mountedRef.current || !response.ok) return null;
      const raw = await response.json().catch(() => null);
      if (controller.signal.aborted || !mountedRef.current) return null;
      return parseLiveStateSnapshot(raw);
    } catch {
      return null;
    } finally {
      if (liveStateAbortRef.current === controller) {
        liveStateAbortRef.current = null;
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      liveStateAbortRef.current?.abort();
      liveStateAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    void loadResearchData();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadResearchData]);

  // 초기 연결 시 및 KIS 모의 전환 시 실패한 마스터 자동 재시도
  useEffect(() => {
    if (!available) return;
    if (masterStatusRef.current === 'idle' || (isKis && masterStatusRef.current === 'error')) {
      void loadMasterData();
    }
  }, [available, isKis, loadMasterData]);

  useEffect(() => {
    return () => {
      masterAbortRef.current?.abort();
    };
  }, []);

  const instruments = server ? state.instruments : [];
  const availableDemoCodes = useMemo(
    () => new Set(instruments.map(inst => inst.code)),
    [instruments],
  );

  // 섹션 1: 현재 환경의 내 전략 카드 모델
  const myStrategyCards = useMemo(
    () =>
      buildMyStrategyCardModels({
        strategies: server ? state.strategies : [],
        environment,
        instruments,
        principalManwon,
        riskHalted: isRiskHalted,
      }),
    [server, state.strategies, environment, instruments, principalManwon, isRiskHalted],
  );

  // 섹션 2-2: 연구실 검증 통과 추천 후보 카드 모델 (균형형 100점 점수 순)
  const candidateCards = useMemo(
    () =>
      buildEasyCandidateCardModels({
        candidates,
        genomes: genomes.length > 0 ? genomes : (overview?.topGenomes ?? []),
        principalManwon,
        environment,
        availableDemoCodes,
        riskHalted: isRiskHalted,
        masterData,
        masterStatus,
      }),
    [
      candidates,
      genomes,
      overview,
      principalManwon,
      environment,
      availableDemoCodes,
      isRiskHalted,
      masterData,
      masterStatus,
    ],
  );

  const filteredCandidateCards = useMemo(
    () =>
      styleFilter === 'all'
        ? candidateCards
        : candidateCards.filter(card => card.style === styleFilter),
    [candidateCards, styleFilter],
  );

  const activeCount = useMemo(
    () => myStrategyCards.filter(c => c.strategy.active).length,
    [myStrategyCards],
  );

  const overallStatus = useMemo(
    () =>
      computeOverallDashboardStatus({
        riskHalted: isRiskHalted,
        available,
        environment,
        activeCount,
        totalMyCount: myStrategyCards.length,
        verifiedCandidateCount: candidateCards.length,
      }),
    [isRiskHalted, available, environment, activeCount, myStrategyCards.length, candidateCards.length],
  );

  const headToHeadSummary = useMemo(
    () => summarizeHeadToHeadEasy(headToHead, principalManwon),
    [headToHead, principalManwon],
  );

  const paperFeedbackTimeline = useMemo(
    () => buildPaperFeedbackTimeline(paperFeedback),
    [paperFeedback],
  );

  /** 내 전략 상세 패널 열기 (전략 고유 평가 기록만 표시, 계좌 전체 피드백 미혼입). */
  const openMyStrategyDrawer = useCallback(
    (card: EasyMyStrategyCardModel) => {
      const evalTimeline = buildStrategyEvaluationTimeline(card.strategy.evaluations);
      setDrawerTarget({
        id: card.strategy.id,
        kind: 'my',
        title: card.strategy.name,
        subtitle: `${isKis ? 'KIS 모의계좌' : '연습용 DEMO'} · ${card.instrumentName} (${card.strategy.code}) · 1회 ${card.strategy.qty}주`,
        styleLabel: card.styleLabel,
        badgeLabel: card.strategy.active ? '지금 켜져 있음' : '꺼짐(대기)',
        scoreResult: card.scoreResult,
        simulation: card.simulation,
        threeLines: card.threeLines,
        timeline: evalTimeline,
      });
    },
    [isKis],
  );

  /** 초보용 프리셋 상세 패널 열기. */
  const openPresetDrawer = useCallback(
    (preset: EasyPresetItem) => {
      const built = buildPresetStrategyPayload({
        preset,
        environment,
        principalManwon,
        instruments,
        maxOrderWon: state.risk.maxOrder,
      });
      setDrawerTarget({
        id: preset.id,
        kind: 'preset',
        title: preset.name,
        subtitle: `초보용 추천 프리셋 · 대표 종목 ${built.instrumentName} (${built.payload.code}) · 권장 1회 ${built.payload.qty}주`,
        styleLabel: preset.styleLabel,
        badgeLabel: '입문 추천',
        scoreResult: null,
        simulation: null,
        threeLines: preset.threeLines,
        timeline: [],
      });
    },
    [environment, principalManwon, instruments, state.risk.maxOrder],
  );

  /** 연구실 추천 후보 상세 패널 열기 (미실행 후보이므로 개별 매매 기록은 빈 상태로 정직 표시). */
  const openCandidateDrawer = useCallback((card: EasyCandidateCardModel) => {
    setDrawerTarget({
      id: card.id,
      kind: 'candidate',
      title: card.displayName,
      subtitle: `${card.verifiedLabel} · ${card.registration.reason}`,
      styleLabel: card.styleLabel,
      badgeLabel: card.verifiedLabel,
      scoreResult: card.scoreResult,
      simulation: card.simulation,
      threeLines: card.threeLines,
      timeline: [],
      expertMetrics: card.expertMetrics,
    });
  }, []);

  /** DEMO 내 전략 2단계 토글 확인창 열기. */
  const openToggleConfirm = useCallback(
    (card: EasyMyStrategyCardModel) => {
      if (isRiskHalted || !available || busy) return;
      setConfirmError(null);
      setConfirmRequest({
        kind: 'toggle',
        strategyId: card.strategy.id,
        strategyName: card.strategy.name,
        environment: card.strategy.environment ?? 'demo',
        currentActive: card.strategy.active,
        instrumentLabel: `${card.instrumentName} (${card.strategy.code})`,
      });
    },
    [isRiskHalted, available, busy],
  );

  /** 초보용 프리셋 2단계 추가 확인창 열기. */
  const openPresetConfirm = useCallback(
    (preset: EasyPresetItem) => {
      if (isRiskHalted || !available || busy) return;
      const built = buildPresetStrategyPayload({
        preset,
        environment,
        principalManwon,
        instruments,
        maxOrderWon: state.risk.maxOrder,
      });
      setConfirmError(null);
      setConfirmRequest({
        kind: 'register',
        strategyName: built.payload.name,
        environment,
        instrumentLabel: `${built.instrumentName} (${built.payload.code})`,
        code: built.payload.code,
        qty: built.payload.qty,
        principalManwon,
        estimatedSliceWon: built.qtyEvaluation.estimatedOrderWon,
        priceExceedsSliceWarning: built.qtyEvaluation.warningMessage,
        threeLines: preset.threeLines,
        payload: built.payload as unknown as Record<string, unknown>,
      });
    },
    [isRiskHalted, available, busy, environment, principalManwon, instruments, state.risk.maxOrder],
  );

  /** 연구실 검증 후보 2단계 추가 확인창 열기. */
  const openCandidateConfirm = useCallback(
    (card: EasyCandidateCardModel) => {
      if (isRiskHalted || !available || busy) return;
      const dto = card.candidate?.compatibleContractDto;
      if (!dto || !card.registration.canRegister) return;
      const payload = buildCandidateCreatePayload(
        dto,
        environment,
        principalManwon,
        instruments,
        state.risk.maxOrder,
      );
      const code = String(payload.code ?? dto.code);
      const qty = Number(payload.qty ?? 1);
      const matched = instruments.find(inst => inst.code === code);
      const qtyEval = matched
        ? evaluateSafeOrderQty(principalManwon, matched.price, state.risk.maxOrder)
        : null;
      setConfirmError(null);
      setConfirmRequest({
        kind: 'register',
        strategyName: String(payload.name ?? card.displayName),
        environment,
        instrumentLabel: matched ? `${matched.name} (${code})` : code,
        code,
        qty,
        principalManwon,
        estimatedSliceWon: matched ? matched.price * qty : null,
        priceExceedsSliceWarning: qtyEval?.warningMessage ?? null,
        threeLines: card.threeLines,
        payload,
      });
    },
    [isRiskHalted, available, busy, environment, principalManwon, instruments, state.risk.maxOrder],
  );

  /** 2단계 확인 모달 최종 승인 실행. */
  const handleConfirmSubmit = useCallback(async () => {
    if (!confirmRequest || isRiskHalted || confirmSubmitting) return;
    setConfirmSubmitting(true);
    setConfirmError(null);

    try {
      if (confirmRequest.kind === 'toggle') {
        // 1) 제출 직전 실시간 GET /api/state로 서버 최신 상태 직접 재검증 (3초 폴링 캐시 틈새 제거)
        const liveBefore = await fetchLiveStateSnapshot();
        if (!mountedRef.current) return;
        if (!liveBefore) {
          setConfirmError(
            '최신 서버 상태를 확인하지 못해 토글 요청을 보내지 않았습니다. 잠시 후 다시 시도해 주세요.',
          );
          return;
        }
        if (liveBefore.halted) {
          await refresh();
          if (!mountedRef.current) return;
          setFeedbackBanner({
            tone: 'danger',
            text: '전역 긴급정지가 활성화되어 요청을 취소했습니다. 위험관리 화면에서 상태를 확인해 주세요.',
          });
          setConfirmError(null);
          setConfirmRequest(null);
          return;
        }
        const freshness = validateToggleSnapshotFreshness(
          liveBefore.strategies,
          confirmRequest.strategyId,
          confirmRequest.currentActive,
        );
        if (!freshness.ok) {
          await refresh();
          if (!mountedRef.current) return;
          setFeedbackBanner({
            tone: 'danger',
            text: freshness.message,
          });
          setConfirmError(null);
          setConfirmRequest(null);
          return;
        }

        // 2) 실시간 사전 검증 통과 및 마운트 유지 시에만 DEMO 토글 요청 전송
        if (!mountedRef.current) return;
        await act('strategies/toggle', { id: confirmRequest.strategyId });
        if (!mountedRef.current) return;

        // 3) 토글 직후 실시간 GET /api/state로 실제 서버 상태와 승인 목표 방향을 대조해 안내 표시
        const liveAfter = await fetchLiveStateSnapshot();
        if (!mountedRef.current) return;
        void refresh();
        setFeedbackBanner(
          resolvePostToggleBanner({
            strategyId: confirmRequest.strategyId,
            strategyName: confirmRequest.strategyName,
            expectedActive: !confirmRequest.currentActive,
            postState: liveAfter,
          }),
        );
        setConfirmRequest(null);
      } else {
        await act('strategies', confirmRequest.payload);
        if (!mountedRef.current) return;
        await refresh();
        if (!mountedRef.current) return;
        const envLabel = confirmRequest.environment === 'kis-paper' ? 'KIS 모의계좌' : '연습용 DEMO';
        setFeedbackBanner({
          tone: 'good',
          text: `'${confirmRequest.strategyName}' 전략을 ${envLabel}에 추가했습니다. 위 '지금 돌고 있는 내 전략'에서 바로 확인할 수 있습니다.`,
        });
        setConfirmRequest(null);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      const message =
        error instanceof Error && error.message
          ? error.message
          : '요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.';
      setConfirmError(message);
    } finally {
      if (mountedRef.current) {
        setConfirmSubmitting(false);
      }
    }
  }, [
    confirmRequest,
    isRiskHalted,
    confirmSubmitting,
    fetchLiveStateSnapshot,
    act,
    refresh,
  ]);

  const scrollToPresets = useCallback(() => {
    presetsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setDrawerTarget(null);
  }, []);

  const handleCancelConfirm = useCallback(() => {
    if (!confirmSubmitting) {
      setConfirmRequest(null);
      setConfirmError(null);
    }
  }, [confirmSubmitting]);

  const studioUrl = `/strategies?tab=overview&environment=${encodeURIComponent(environment)}`;
  const arenaUrl = `/strategies?tab=arena&environment=${encodeURIComponent(environment)}`;
  const operationsUrl = `/strategies?tab=operations&environment=${encodeURIComponent(environment)}`;
  const actionsLocked = isRiskHalted || !available || busy;

  return (
    <div className="easy-root" data-testid="easy-strategies-page">
      {/* 상단 전환 헤더 */}
      <header className="easy-top-bar">
        <div className="easy-top-copy">
          <span className="eyebrow">EASY STRATEGY DASHBOARD · 모의 전용</span>
          <h2 ref={safeFocusHeadingRef} tabIndex={-1} data-testid="easy-safe-focus-heading">
            자동차 계기판처럼 한눈에 보는 쉬운 전략
          </h2>
          <p>
            어려운 통계 용어 대신 신호등과 원금 기준 금액으로 전략을 비교하고, 2단계 확인을
            거쳐 연습용 DEMO 또는 KIS 모의계좌에 안전하게 담아 보세요.
          </p>
        </div>
        <div className="easy-top-actions">
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              void loadResearchData();
              if (available && masterStatus !== 'ready') {
                void loadMasterData();
              }
            }}
            disabled={researchLoading}
          >
            <RefreshCw size={15} className={researchLoading ? 'easy-spin' : ''} aria-hidden="true" />
            추천 새로고침
          </button>
          <Link
            className="button secondary"
            to={studioUrl}
            data-testid="easy-open-studio-link"
          >
            <SlidersHorizontal size={15} aria-hidden="true" />
            전문가 스튜디오 열기
          </Link>
        </div>
      </header>

      {/* 전역 긴급정지 경고 배너 */}
      {isRiskHalted && (
        <div className="easy-halt-banner" role="alert" data-testid="easy-risk-halt-banner">
          <ShieldAlert size={20} aria-hidden="true" />
          <div className="easy-halt-text">
            <strong>전역 긴급정지가 켜져 있어 모든 조작이 잠겼습니다</strong>
            <p>
              안전 보호를 위해 전략 켜기·끄기와 모의 계좌 추가 버튼을 모두 비활성화했습니다.
              위험관리 화면에서 상태를 확인하고 해제한 뒤 이용해 주세요.
            </p>
          </div>
          <Link className="button danger small-button" to="/risk">
            위험관리 확인 <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      )}

      {/* 작업 완료·충돌 피드백 배너 */}
      {feedbackBanner && (
        <div
          ref={feedbackBannerRef}
          tabIndex={-1}
          className={`easy-feedback-banner ${feedbackBanner.tone}`}
          role={feedbackBanner.tone === 'danger' ? 'alert' : 'status'}
          data-testid="easy-feedback-banner"
        >
          <CheckCircle2 size={16} aria-hidden="true" />
          <span>{feedbackBanner.text}</span>
          <button
            type="button"
            className="easy-banner-close"
            onClick={() => setFeedbackBanner(null)}
          >
            닫기
          </button>
        </div>
      )}

      {/* KIS 종목 마스터 조회 실패 복구 배너 */}
      {isKis && masterStatus === 'error' && (
        <div className="easy-master-error-banner" role="alert" data-testid="easy-master-error-banner">
          <AlertTriangle size={16} aria-hidden="true" />
          <span>
            종목 목록을 불러오지 못했습니다. KIS 모의 추천 후보 등록은 종목 마스터 확인 후 열립니다.
          </span>
          <button
            type="button"
            className="button secondary small-button"
            onClick={() => void loadMasterData()}
            data-testid="easy-master-retry-btn"
          >
            종목 마스터 조회 실패 — 다시 불러오기
          </button>
        </div>
      )}

      {/* A. 상단 안전 계기판 & 즉시 원금 시뮬레이터 */}
      <section className="easy-cockpit" aria-label="상단 안전 계기판과 원금 시뮬레이터">
        {/* 환경 전환 대형 스위치 + 실거래 잠금 배지 */}
        <div className="easy-env-row">
          <div className="easy-env-switch" role="group" aria-label="모의 실행 환경 선택">
            <button
              type="button"
              className={`easy-env-btn ${!isKis ? 'active' : ''}`}
              aria-pressed={!isKis}
              data-testid="easy-env-demo"
              onClick={() => handleSelectEnvironment('demo')}
            >
              <strong>연습용 DEMO</strong>
              <small>가상 데이터로 바로 켜고 끄며 연습</small>
            </button>
            <button
              type="button"
              className={`easy-env-btn ${isKis ? 'active' : ''}`}
              aria-pressed={isKis}
              data-testid="easy-env-kis-paper"
              onClick={() => handleSelectEnvironment('kis-paper')}
            >
              <strong>KIS 모의계좌</strong>
              <small>한국투자증권 모의투자 계좌에 등록</small>
            </button>
          </div>

          <div
            className="easy-live-lock"
            aria-disabled="true"
            data-testid="easy-live-locked"
          >
            <div className="easy-live-lock-head">
              <Lock size={15} aria-hidden="true" />
              <strong>실거래 승격 잠금 (전문가 스튜디오 전용)</strong>
            </div>
            <p>이 화면에서는 실제 돈으로 주문되지 않습니다.</p>
            <Link className="text-link" to={arenaUrl} data-testid="easy-live-arena-link">
              전문가 스튜디오 아레나 보기 <ArrowUpRight size={13} aria-hidden="true" />
            </Link>
          </div>
        </div>

        {/* 전체 상태 신호등 + 1문장 요약 + 즉시 원금 시뮬레이터 */}
        <div className="easy-dashboard-grid">
          <div
            className={`easy-status-card ${overallStatus.light}`}
            data-testid="easy-overall-status"
          >
            <div className="easy-status-head">
              <span className={`easy-traffic-chip large ${overallStatus.light}`}>
                <span className="easy-traffic-dot" aria-hidden="true" />
                {overallStatus.lightLabel}
              </span>
              <div className="easy-status-counters">
                <span>
                  켜진 전략 <b>{activeCount}</b>개
                </span>
                <span>
                  검증 후보 <b>{candidateCards.length}</b>개
                </span>
                <span>
                  긴급정지 <b>{isRiskHalted ? '켜짐' : '꺼짐'}</b>
                </span>
              </div>
            </div>
            <p className="easy-status-headline">{overallStatus.headline}</p>
            <p className="easy-status-detail">{overallStatus.detail}</p>
            {headToHeadSummary && (
              <p className="easy-status-bench" data-testid="easy-h2h-summary">
                <Sparkles size={13} aria-hidden="true" />
                {headToHeadSummary}
              </p>
            )}
          </div>

          <div className="easy-simulator-card" data-testid="easy-principal-simulator">
            <div className="easy-sim-head">
              <div>
                <span className="eyebrow">INSTANT PRINCIPAL SIMULATOR</span>
                <h3>
                  <Calculator size={16} aria-hidden="true" /> 내 원금으로 바로 계산해 보기
                </h3>
              </div>
              <strong className="easy-sim-current number" data-testid="easy-principal-display">
                {formatKoreanMoney(principalManwon * 10_000)}
              </strong>
            </div>

            <div className="easy-sim-controls">
              <div className="easy-preset-pills" role="group" aria-label="원금 빠른 선택">
                {PRINCIPAL_PRESETS_MANWON.map(manwon => (
                  <button
                    key={manwon}
                    type="button"
                    className={`easy-sim-pill ${principalManwon === manwon ? 'active' : ''}`}
                    aria-pressed={principalManwon === manwon}
                    data-testid={`easy-principal-preset-${manwon}`}
                    onClick={() => handlePrincipalPreset(manwon)}
                  >
                    {manwon.toLocaleString('ko-KR')}만 원
                  </button>
                ))}
              </div>

              <label className="easy-sim-input-label">
                <span>직접 입력 (만 원 단위)</span>
                <div className="easy-sim-input-wrap">
                  <input
                    type="number"
                    min={MIN_PRINCIPAL_MANWON}
                    max={MAX_PRINCIPAL_MANWON}
                    step={100}
                    inputMode="numeric"
                    value={principalInput}
                    aria-label="시뮬레이터 원금 (만 원)"
                    data-testid="easy-principal-input"
                    onChange={e => handlePrincipalInputChange(e.target.value)}
                    onBlur={handlePrincipalInputBlur}
                  />
                  <span>만 원</span>
                </div>
              </label>
            </div>
            <p className="easy-sim-note">
              원금을 바꾸면 아래 모든 전략 카드의 예상 수익·최대 하락 금액과 권장 수량이 즉시
              다시 계산됩니다.
            </p>
          </div>
        </div>
      </section>

      {/* KIS 모의계좌 전체 최근 체결 요약 (계좌 전체 합산 · 개별 전략 타임라인과 명확히 분리) */}
      {isKis && paperFeedbackTimeline.length > 0 && (
        <section
          className="easy-account-feedback-card"
          aria-label="KIS 모의계좌 전체 최근 체결 요약"
          data-testid="easy-kis-account-feedback"
        >
          <div className="easy-account-feedback-head">
            <div>
              <span className="eyebrow">KIS PAPER ACCOUNT SUMMARY</span>
              <h3>
                <Clock size={15} aria-hidden="true" /> KIS 모의계좌 전체 최근 체결 요약
              </h3>
            </div>
            <span className="easy-pill caution">계좌 전체 합산 · 개별 전략 기록 아님</span>
          </div>
          <ul className="easy-account-feedback-list">
            {paperFeedbackTimeline.slice(0, 5).map(entry => (
              <li key={entry.id}>
                <span className={`easy-pill ${entry.badgeTone}`}>{entry.badgeLabel}</span>
                <strong>{entry.headline}</strong>
                <span>{entry.detail}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* B. 섹션 1 — 지금 돌고 있는 내 전략 */}
      <section className="easy-section" aria-label="지금 돌고 있는 내 전략">
        <header className="easy-section-head">
          <div>
            <span className="eyebrow">SECTION 1 · MY STRATEGIES</span>
            <h2>
              지금 돌고 있는 내 전략 ({isKis ? 'KIS 모의계좌' : '연습용 DEMO'})
            </h2>
            <p>
              {isKis
                ? 'KIS 모의계좌에 등록된 전략입니다. 실제 모의 주문 시작은 실시간 연결 확인 후 전문가 스튜디오에서 안전하게 제어합니다.'
                : '연습용 DEMO에 등록된 전략입니다. 켜기/끄기는 2단계 확인을 거쳐 안전하게 반영됩니다.'}
            </p>
          </div>
          <span className="easy-count-pill">총 {myStrategyCards.length}개</span>
        </header>

        {myStrategyCards.length === 0 ? (
          <div className="easy-empty-box" data-testid="easy-my-empty">
            <Compass size={26} aria-hidden="true" />
            <h3>
              아직 {isKis ? 'KIS 모의계좌' : '연습용 DEMO'}에 등록된 전략이 없습니다
            </h3>
            <p>
              복잡하게 직접 만들지 않아도 됩니다. 아래 초보용 추천 프리셋이나 연구실 검증 통과
              전략을 골라 모의 계좌에 바로 담아 보세요.
            </p>
            <button
              type="button"
              className="button primary"
              onClick={scrollToPresets}
              data-testid="easy-empty-scroll-presets"
            >
              추천 프리셋 보러 가기 <ArrowRight size={15} aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div className="easy-card-grid" data-testid="easy-my-strategies-list">
            {myStrategyCards.map(card => {
              const s = card.strategy;
              const isStrategyKis = (s.environment ?? 'demo') === 'kis-paper';
              return (
                <article
                  key={s.id}
                  className={`easy-card ${s.active ? 'is-active' : ''}`}
                  data-testid={`easy-my-card-${s.id}`}
                >
                  <div className="easy-card-top">
                    <div className="easy-card-badges">
                      <span className={`easy-traffic-chip ${card.scoreResult.light}`}>
                        <span className="easy-traffic-dot" aria-hidden="true" />
                        {card.scoreResult.lightLabel}
                      </span>
                      <span className="easy-pill neutral">{card.styleLabel}</span>
                      <span className={`easy-pill ${s.active ? 'teal' : 'neutral'}`}>
                        {s.active ? '실행 중' : '꺼짐(대기)'}
                      </span>
                    </div>
                    <div className="easy-score-box" aria-label="균형형 점수">
                      {card.scoreResult.score !== null ? (
                        <>
                          <strong className="number">{card.scoreResult.score}</strong>
                          <span>/100점</span>
                        </>
                      ) : (
                        <span className="easy-score-pending">표본 수집 중</span>
                      )}
                    </div>
                  </div>

                  <h3 className="easy-card-title">{s.name}</h3>
                  <p className="easy-card-sub">
                    {card.instrumentName} ({s.code}) · {card.easyTitle} · 1회 {s.qty}주
                  </p>

                  <div className="easy-money-box">
                    <p>{card.simulation.sentence}</p>
                  </div>

                  <p className="easy-conclusion">{card.scoreResult.conclusion}</p>

                  <div className="easy-card-actions">
                    {isStrategyKis ? (
                      <Link
                        className={`button secondary ${actionsLocked ? 'easy-link-disabled' : ''}`}
                        to={operationsUrl}
                        aria-disabled={actionsLocked || undefined}
                        tabIndex={actionsLocked ? -1 : undefined}
                        data-testid={`easy-my-kis-control-${s.id}`}
                        onClick={event => {
                          if (actionsLocked) event.preventDefault();
                        }}
                      >
                        <Power size={14} aria-hidden="true" />
                        {isRiskHalted
                          ? '긴급정지로 잠김'
                          : '스튜디오에서 시작·정지'}
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className={`button ${s.active ? 'secondary' : 'primary'}`}
                        disabled={actionsLocked}
                        data-testid={`easy-my-toggle-${s.id}`}
                        onClick={() => openToggleConfirm(card)}
                      >
                        <Power size={14} aria-hidden="true" />
                        {s.active ? '전략 끄기' : '전략 켜기'}
                      </button>
                    )}

                    <button
                      type="button"
                      className="button quiet"
                      data-testid={`easy-my-detail-${s.id}`}
                      onClick={() => openMyStrategyDrawer(card)}
                    >
                      <BookOpen size={14} aria-hidden="true" />
                      원리·매매 이유 보기
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* C. 섹션 2 — 검증 통과 추천 전략 TOP & 추천 프리셋 */}
      <section
        ref={presetsSectionRef}
        className="easy-section"
        aria-label="초보용 추천 프리셋"
      >
        <header className="easy-section-head">
          <div>
            <span className="eyebrow">SECTION 2-1 · BEGINNER PRESETS</span>
            <h2>초보용 추천 프리셋 ({EASY_BEGINNER_PRESETS.length}종)</h2>
            <p>
              연습용 DEMO와 KIS 모의계좌 모두 바로 담아 테스트할 수 있는 검증된 기본 전략입니다.
            </p>
          </div>
        </header>

        <div className="easy-preset-grid" data-testid="easy-presets-list">
          {EASY_BEGINNER_PRESETS.map(preset => {
            const built = buildPresetStrategyPayload({
              preset,
              environment,
              principalManwon,
              instruments,
              maxOrderWon: state.risk.maxOrder,
            });
            const estSlice =
              built.referencePrice !== null
                ? formatKoreanMoney(built.referencePrice * built.payload.qty)
                : `${built.payload.qty}주 기준`;
            return (
              <article
                key={preset.id}
                className="easy-card easy-preset-card"
                data-testid={`easy-preset-card-${preset.id}`}
              >
                <div className="easy-card-top">
                  <div className="easy-card-badges">
                    <span className={`easy-style-tag ${preset.style}`}>{preset.styleLabel}</span>
                    <span className="easy-pill neutral">
                      {built.instrumentName} ({built.payload.code})
                    </span>
                  </div>
                </div>

                <h3 className="easy-card-title">{preset.name}</h3>
                <p className="easy-conclusion">{preset.oneLiner}</p>

                <div className="easy-money-box subtle">
                  <p>
                    {formatKoreanMoney(principalManwon * 10_000)} 기준 권장 1회{' '}
                    <strong>{built.payload.qty}주</strong> (약 {estSlice})
                  </p>
                </div>

                {built.qtyEvaluation.warningMessage && (
                  <p
                    className="easy-price-warning compact"
                    data-testid={`easy-preset-price-warning-${preset.id}`}
                  >
                    <AlertTriangle size={14} aria-hidden="true" />
                    <span>{built.qtyEvaluation.warningMessage}</span>
                  </p>
                )}

                <div className="easy-card-actions">
                  <button
                    type="button"
                    className="button primary"
                    disabled={actionsLocked}
                    data-testid={`easy-preset-add-${preset.id}`}
                    onClick={() => openPresetConfirm(preset)}
                  >
                    <Plus size={14} aria-hidden="true" />
                    모의 계좌에 추가
                  </button>
                  <button
                    type="button"
                    className="button quiet"
                    data-testid={`easy-preset-detail-${preset.id}`}
                    onClick={() => openPresetDrawer(preset)}
                  >
                    <BookOpen size={14} aria-hidden="true" />
                    원리 보기
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* C-2. 연구실 검증 통과 추천 후보 TOP */}
      <section className="easy-section" aria-label="연구실 검증 통과 추천 전략">
        <header className="easy-section-head">
          <div>
            <span className="eyebrow">SECTION 2-2 · VERIFIED TOP CANDIDATES</span>
            <h2>연구실 검증 통과 추천 전략 TOP</h2>
            <p>
              과거 검증에서 수익률과 손실 방어, 건전성을 종합한 균형형 100점 점수 순으로
              정렬했습니다.
            </p>
          </div>
          <div className="easy-filter-row" role="group" aria-label="전략 성격 필터">
            {STYLE_FILTER_OPTIONS.map(opt => (
              <button
                key={opt.id}
                type="button"
                className={`easy-filter-chip ${styleFilter === opt.id ? 'active' : ''}`}
                aria-pressed={styleFilter === opt.id}
                data-testid={`easy-style-filter-${opt.id}`}
                onClick={() => setStyleFilter(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </header>

        {researchNotice && (
          <div className="notice warning" role="status">
            {researchNotice}
          </div>
        )}

        {filteredCandidateCards.length === 0 ? (
          <div className="easy-empty-box" data-testid="easy-candidates-empty">
            <Sparkles size={24} aria-hidden="true" />
            <h3>
              {candidateCards.length === 0
                ? '아직 연구실 검증을 통과한 추천 후보가 없습니다'
                : '선택한 성격에 맞는 추천 후보가 없습니다'}
            </h3>
            <p>
              {candidateCards.length === 0
                ? '위 초보용 추천 프리셋으로 먼저 연습하거나, 전문가 스튜디오에서 연구 탐색을 실행해 새 후보를 찾아 보세요.'
                : '다른 성격 필터(전체)를 선택하면 모든 검증 통과 추천 후보를 볼 수 있습니다.'}
            </p>
            <div className="easy-empty-actions">
              {styleFilter !== 'all' && (
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => setStyleFilter('all')}
                >
                  전체 후보 보기
                </button>
              )}
              <Link className="button secondary" to={`/strategies?tab=evolution&environment=${environment}`}>
                전문가 스튜디오에서 전략 찾기 <ArrowUpRight size={14} aria-hidden="true" />
              </Link>
            </div>
          </div>
        ) : (
          <div className="easy-card-grid" data-testid="easy-candidates-list">
            {filteredCandidateCards.map((card, index) => (
              <article
                key={card.id}
                className="easy-card easy-candidate-card"
                data-testid={`easy-candidate-card-${card.id}`}
              >
                <div className="easy-card-top">
                  <div className="easy-card-badges">
                    <span className="easy-rank-pill">TOP {index + 1}</span>
                    <span className={`easy-traffic-chip ${card.scoreResult.light}`}>
                      <span className="easy-traffic-dot" aria-hidden="true" />
                      {card.scoreResult.lightLabel}
                    </span>
                    <span className={`easy-style-tag ${card.style}`}>{card.styleLabel}</span>
                    <span className="easy-pill teal">{card.verifiedLabel}</span>
                  </div>
                  <div className="easy-score-box" aria-label="균형형 100점 점수">
                    {card.scoreResult.score !== null ? (
                      <>
                        <strong className="number">{card.scoreResult.score}</strong>
                        <span>/100점</span>
                      </>
                    ) : (
                      <span className="easy-score-pending">표본 수집 중</span>
                    )}
                  </div>
                </div>

                <h3 className="easy-card-title">{card.displayName}</h3>
                <p className="easy-card-sub">{card.oneLiner}</p>

                <div className="easy-money-box">
                  <p>{card.simulation.sentence}</p>
                </div>

                <p className="easy-conclusion">{card.scoreResult.conclusion}</p>

                <div className="easy-card-actions">
                  {card.registration.canRegister ? (
                    <button
                      type="button"
                      className="button primary"
                      disabled={actionsLocked}
                      data-testid={`easy-candidate-add-${card.id}`}
                      onClick={() => openCandidateConfirm(card)}
                    >
                      <Plus size={14} aria-hidden="true" />
                      모의 계좌에 추가
                    </button>
                  ) : card.registration.switchToKisSuggested ? (
                    <button
                      type="button"
                      className="button secondary"
                      disabled={isRiskHalted}
                      data-testid={`easy-candidate-switch-kis-${card.id}`}
                      onClick={() => handleSelectEnvironment('kis-paper')}
                    >
                      KIS 모의계좌로 전환해 추가
                    </button>
                  ) : (
                    <Link
                      className="button secondary"
                      to={`/strategies?tab=${card.targetTab}&environment=${encodeURIComponent(environment)}`}
                      data-testid={`easy-candidate-studio-link-${card.id}`}
                    >
                      전문가 스튜디오에서 세부 설정 <ArrowUpRight size={14} aria-hidden="true" />
                    </Link>
                  )}

                  <button
                    type="button"
                    className="button quiet"
                    data-testid={`easy-candidate-detail-${card.id}`}
                    onClick={() => openCandidateDrawer(card)}
                  >
                    <BookOpen size={14} aria-hidden="true" />
                    원리·매매 이유 보기
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* 오른쪽 슬라이드 상세 패널 */}
      <EasyStrategyDrawer
        target={drawerTarget}
        environment={environment}
        onClose={handleCloseDrawer}
        fallbackFocusRef={safeFocusHeadingRef}
      />

      {/* 2단계 안전 확인 모달 */}
      <EasyConfirmModal
        request={confirmRequest}
        riskHalted={isRiskHalted}
        submitting={confirmSubmitting}
        errorText={confirmError}
        onCancel={handleCancelConfirm}
        onConfirm={() => void handleConfirmSubmit()}
        fallbackFocusRef={feedbackBannerRef}
        secondaryFallbackFocusRef={safeFocusHeadingRef}
      />
    </div>
  );
}
