/**
 * 전략 스튜디오 v2 AI Alpha Lab 읽기 전용 탭 컴포넌트 (`/strategies?tab=ai-alpha`).
 *
 * - PR #506에서 병합된 순수 읽기 전용 GET API 3종만 호출한다(전략 승격·실투입·자동 발주 미연결, Shadow 전용).
 *   - `GET /api/research/ai-alpha/artifacts`
 *   - `GET /api/research/ai-alpha/head-to-head`
 *   - `GET /api/research/ai-alpha/latest-scores`
 * - API가 반환하지 않는 수치는 절대 가상/더미 값으로 생성하지 않고 `"미제공"` 또는 `"데이터 없음"`으로 표시한다.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Lock, RefreshCw, ShieldAlert } from 'lucide-react';
import { Badge, Panel } from '../ui';
import {
  AI_ALPHA_LATEST_SCORES_TRACKS,
  asFiniteNum,
  asNonEmptyString,
  formatTrackLabel,
  formatTrackStatusLabel,
  gatePillTone,
  isRecord,
  normalizeLatestScores,
  resolveArtifactGate1,
  resolveHoldoutSealState,
  summarizeRegimeInsight,
  type AiAlphaLatestScoresTrack,
  type GateVerdict,
} from './ai-alpha-helpers';
import {
  AiAlphaGlossary,
  AiAlphaQuickGuide,
  InlineHelpToggle,
  ZeroWeightReasonNotice,
} from './AiAlphaHelpWidgets';
import {
  HeadToHeadComparisonChart,
  PhaseDispersionChart,
  PortfolioAllocationChart,
  WfoFoldReturnsChart,
} from './AiAlphaVisuals';
import {
  fetchAiAlphaArtifacts,
  fetchAiAlphaHeadToHead,
  fetchAiAlphaLatestScores,
  isAbortError,
  type AiAlphaArtifactsView,
  type AiAlphaBufferSensitivityRow,
  type AiAlphaHeadToHeadMetricRow,
  type AiAlphaHeadToHeadView,
  type AiAlphaLatestScoresView,
  type AiAlphaPhaseDispersionRow,
} from './research-api';

const MISSING_VALUE = '미제공';
const HOLDOUT_RANGE_LABEL = 'Holdout 292거래일(2025-10-13~2026-12-17)';

type CostMultiplier = 1 | 2;
type ScoreTrackSelection = 'default' | AiAlphaLatestScoresTrack;

interface TrackGateSummary {
  readonly key: string;
  readonly label: string;
  readonly verdict: GateVerdict;
  readonly detail: string;
}

/** 유한 숫자 배열만 안전하게 추출한다(위상 오프셋 분산 계산용). */
function asNumArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item));
}

/** 숫자 포맷터(미제공 시 `"미제공"`). */
function fmtOptNum(value: unknown, digits = 3, suffix = ''): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  return `${num.toFixed(digits)}${suffix}`;
}

/** 정수 포맷터(미제공 시 `"미제공"`). */
function fmtOptInt(value: unknown, suffix = ''): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  return `${Math.round(num).toLocaleString('ko-KR')}${suffix}`;
}

/** 이미 % 단위인 수치를 부호 포함 백분율로 포맷한다. */
function fmtOptSignedPct(value: unknown, digits = 2): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(digits)}%`;
}

/** 이미 % 단위인 수치를 일반 백분율로 포맷한다. */
function fmtOptPct(value: unknown, digits = 2, suffix = '%'): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  return `${num.toFixed(digits)}${suffix}`;
}

/** 0~1 비율을 백분율로 포맷한다. */
function fmtOptRatioPct(value: unknown, digits = 1): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  return `${(num * 100).toFixed(digits)}%`;
}

/** 0~1 비율 수익률을 부호 포함 백분율로 포맷한다. */
function fmtOptSignedRatioPct(value: unknown, digits = 2): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  const pct = num * 100;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(digits)}%`;
}

/** 원화 금액 포맷터(미제공 시 `"미제공"`). */
function fmtOptWon(value: unknown): string {
  const num = asFiniteNum(value);
  if (num === null) return MISSING_VALUE;
  return `${Math.round(num).toLocaleString('ko-KR')}원`;
}

/** 실패 사유를 사용자 안내 문자열로 정규화한다. */
function formatErrorReason(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback;
}

/** Head-to-Head 전략 카테고리를 배지 텍스트와 톤으로 변환한다. */
function formatCategoryBadge(category: string): { label: string; tone: string } {
  switch (category) {
    case 'ai':
      return { label: 'AI', tone: 'teal' };
    case 'human':
      return { label: '인간 전략', tone: 'dark' };
    case 'benchmark':
      return { label: '벤치마크', tone: 'neutral' };
    case 'baseline':
      return { label: '베이스라인', tone: 'neutral' };
    default:
      return { label: category || '기타', tone: 'neutral' };
  }
}

/** Head-to-Head 스냅샷에서 안전한 행 배열을 추출한다. */
function extractHeadToHeadRows(view: AiAlphaHeadToHeadView | null): readonly AiAlphaHeadToHeadMetricRow[] {
  if (!view?.available || !isRecord(view.snapshot)) return [];
  const raw = view.snapshot.headToHead;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is AiAlphaHeadToHeadMetricRow => {
    return isRecord(item) && typeof item.strategyId === 'string' && typeof item.label === 'string';
  });
}

/** Head-to-Head 스냅샷에서 No-Trade Buffer 민감도 배열을 추출한다. */
function extractBufferRows(view: AiAlphaHeadToHeadView | null): readonly AiAlphaBufferSensitivityRow[] {
  if (!view?.available || !isRecord(view.snapshot)) return [];
  const raw = view.snapshot.bufferSensitivity;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is AiAlphaBufferSensitivityRow => {
    return isRecord(item) && typeof item.track === 'string' && typeof item.bufferBps === 'number';
  });
}

/** Head-to-Head 스냅샷에서 5요일/위상 오프셋 분산 배열을 추출한다. */
function extractPhaseRows(view: AiAlphaHeadToHeadView | null): readonly AiAlphaPhaseDispersionRow[] {
  if (!view?.available || !isRecord(view.snapshot)) return [];
  const raw = view.snapshot.phaseDispersion;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is AiAlphaPhaseDispersionRow => {
    return isRecord(item) && typeof item.strategyId === 'string' && typeof item.label === 'string';
  });
}

/** `artifactId` 앞 12자 축약 표시와 전체 `title` 툴팁을 렌더링한다. */
function ArtifactIdCode({ artifactId }: { artifactId: string | null }) {
  if (!artifactId) {
    return <span className="sv2-muted">{MISSING_VALUE}</span>;
  }
  const shortId = artifactId.length > 12 ? `${artifactId.slice(0, 12)}…` : artifactId;
  return (
    <code className="sv2-aialpha-id" title={artifactId}>
      {shortId}
    </code>
  );
}

/** `/strategies` AI Alpha Lab 읽기 전용 탭 본문. */
export function AiAlphaLabTab() {
  const [artifactsView, setArtifactsView] = useState<AiAlphaArtifactsView | null>(null);
  const [headToHeadView, setHeadToHeadView] = useState<AiAlphaHeadToHeadView | null>(null);
  const [latestScoresView, setLatestScoresView] = useState<AiAlphaLatestScoresView | null>(null);

  const [artifactsError, setArtifactsError] = useState('');
  const [headToHeadError, setHeadToHeadError] = useState('');
  const [latestScoresError, setLatestScoresError] = useState('');

  const [loading, setLoading] = useState(false);
  const [costMultiplier, setCostMultiplier] = useState<CostMultiplier>(1);
  const [selectedScoreTrack, setSelectedScoreTrack] = useState<ScoreTrackSelection>('default');

  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  /** AI Alpha 읽기 전용 API 3종을 병렬 조회한다. */
  const loadAll = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    setArtifactsError('');
    setHeadToHeadError('');
    setLatestScoresError('');

    const [artRes, h2hRes, scoreRes] = await Promise.allSettled([
      fetchAiAlphaArtifacts(controller.signal),
      fetchAiAlphaHeadToHead(controller.signal),
      fetchAiAlphaLatestScores(controller.signal),
    ]);

    if (controller.signal.aborted || seq !== requestSeqRef.current) {
      return;
    }

    if (artRes.status === 'fulfilled') {
      setArtifactsView(artRes.value);
    } else if (!isAbortError(artRes.reason)) {
      setArtifactsView(null);
      setArtifactsError(formatErrorReason(artRes.reason, '아티팩트 목록 조회에 실패했습니다.'));
    }

    if (h2hRes.status === 'fulfilled') {
      setHeadToHeadView(h2hRes.value);
    } else if (!isAbortError(h2hRes.reason)) {
      setHeadToHeadView(null);
      setHeadToHeadError(formatErrorReason(h2hRes.reason, '정면 스코어카드 조회에 실패했습니다.'));
    }

    if (scoreRes.status === 'fulfilled') {
      setLatestScoresView(scoreRes.value);
    } else if (!isAbortError(scoreRes.reason)) {
      setLatestScoresView(null);
      setLatestScoresError(formatErrorReason(scoreRes.reason, '최신 스코어 조회에 실패했습니다.'));
    }

    if (seq === requestSeqRef.current) {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    return () => {
      // 언마운트 시 진행 중인 요청을 중단하고 시퀀스를 증가시켜 지연 응답 덮어쓰기를 차단한다.
      requestSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadAll]);

  const holdoutSealState = useMemo(
    () => resolveHoldoutSealState(artifactsView, headToHeadView),
    [artifactsView, headToHeadView],
  );

  const trackGateSummaries = useMemo<readonly TrackGateSummary[]>(() => {
    if (!artifactsView?.available || artifactsView.artifacts.length === 0) return [];
    return artifactsView.artifacts.map(entry => {
      const resolved = resolveArtifactGate1(entry);
      const trackPart = entry.track ?? entry.fileName;
      const horizonPart = entry.horizonDays !== null ? `H=${entry.horizonDays}d` : '';
      return {
        key: `${entry.fileName}::${entry.artifactId ?? 'unverified'}`,
        label: horizonPart ? `${trackPart} (${horizonPart})` : trackPart,
        verdict: resolved.verdict,
        detail: resolved.source,
      };
    });
  }, [artifactsView]);

  const overallGate1Summary = useMemo<{ text: string; tone: 'teal' | 'danger' | 'neutral' }>(() => {
    if (artifactsError) return { text: '조회 실패', tone: 'danger' };
    if (trackGateSummaries.length === 0) return { text: '미확인', tone: 'neutral' };
    const passCount = trackGateSummaries.filter(item => item.verdict === 'PASS').length;
    const failCount = trackGateSummaries.filter(item => item.verdict === 'FAIL').length;
    if (passCount === trackGateSummaries.length) return { text: `PASS (${passCount}/${passCount})`, tone: 'teal' };
    if (failCount > 0) return { text: `FAIL (${passCount}/${trackGateSummaries.length})`, tone: 'danger' };
    return { text: '미확인', tone: 'neutral' };
  }, [artifactsError, trackGateSummaries]);

  const allHeadToHeadRows = useMemo(() => extractHeadToHeadRows(headToHeadView), [headToHeadView]);
  const visibleHeadToHeadRows = useMemo(
    () => allHeadToHeadRows.filter(row => row.costMultiplier === costMultiplier),
    [allHeadToHeadRows, costMultiplier],
  );
  const bufferRows = useMemo(() => extractBufferRows(headToHeadView), [headToHeadView]);
  const phaseRows = useMemo(() => extractPhaseRows(headToHeadView), [headToHeadView]);

  const normalizedScores = useMemo(() => {
    if (!latestScoresView?.available) return null;
    return normalizeLatestScores(latestScoresView.snapshot);
  }, [latestScoresView]);

  const availableScoreTracks = useMemo<readonly AiAlphaLatestScoresTrack[]>(() => {
    if (!normalizedScores) return [];
    return AI_ALPHA_LATEST_SCORES_TRACKS.filter(trackKey => Boolean(normalizedScores.tracks[trackKey]));
  }, [normalizedScores]);

  const effectiveScoreTrack: ScoreTrackSelection =
    selectedScoreTrack !== 'default' && availableScoreTracks.includes(selectedScoreTrack)
      ? selectedScoreTrack
      : 'default';

  const activeTrackSnapshot =
    normalizedScores && effectiveScoreTrack !== 'default'
      ? (normalizedScores.tracks[effectiveScoreTrack] ?? null)
      : null;

  const h2hSnapshot =
    headToHeadView?.available && isRecord(headToHeadView.snapshot) ? headToHeadView.snapshot : null;

  const activeErrors = [
    artifactsError ? `아티팩트: ${artifactsError}` : '',
    headToHeadError ? `스코어카드: ${headToHeadError}` : '',
    latestScoresError ? `최신 스코어: ${latestScoresError}` : '',
  ].filter(Boolean);

  return (
    <div className="sv2-stack sv2-aialpha-scope" data-testid="ai-alpha-lab-tab">
      {/* 상단 상태·안전 배너 */}
      <Panel
        eyebrow="AI ALPHA LAB · READ-ONLY"
        title="AI Alpha 연구·진단 스튜디오"
        action={
          <button
            type="button"
            className="button secondary sv2-btn-sm"
            onClick={() => void loadAll()}
            disabled={loading}
            aria-busy={loading}
            data-testid="ai-alpha-refresh-btn"
          >
            <RefreshCw size={14} aria-hidden="true" className={loading ? 'sv2-aialpha-spin' : undefined} />
            {loading ? '조회 중…' : '새로고침'}
          </button>
        }
      >
        <div className="sv2-chip-row sv2-mb-sm">
          <Badge tone="dark">연구·진단 전용 (Shadow)</Badge>
          {holdoutSealState === 'sealed' && (
            <span className="sv2-pill teal" data-testid="ai-alpha-holdout-badge">
              <Lock size={12} aria-hidden="true" className="sv2-aialpha-icon-gap" />
              {HOLDOUT_RANGE_LABEL} 봉인
            </span>
          )}
          {holdoutSealState === 'unsealed' && (
            <span className="sv2-pill warn" data-testid="ai-alpha-holdout-badge">
              <ShieldAlert size={12} aria-hidden="true" className="sv2-aialpha-icon-gap" />
              {HOLDOUT_RANGE_LABEL} 봉인 해제됨
            </span>
          )}
          {holdoutSealState === 'unknown' && (
            <span className="sv2-pill neutral" data-testid="ai-alpha-holdout-badge">
              <Lock size={12} aria-hidden="true" className="sv2-aialpha-icon-gap" />
              {HOLDOUT_RANGE_LABEL} 봉인 (미확인)
            </span>
          )}
        </div>

        <div className="sv2-status-note info" role="status">
          <span>
            이 화면은 <strong>연구·진단 전용(Shadow)</strong> 읽기 뷰입니다. 전략 승격·실투입·자동 발주 경로와
            연결되어 있지 않으며, 응답에 포함되지 않은 수치는 &ldquo;{MISSING_VALUE}&rdquo;으로 표시합니다.
          </span>
        </div>

        {loading && (
          <p className="sv2-muted sv2-mt-sm" role="status" aria-live="polite" data-testid="ai-alpha-loading">
            AI Alpha 읽기 전용 스냅샷을 불러오는 중입니다…
          </p>
        )}

        {activeErrors.length > 0 && (
          <div
            className="sv2-status-note warn sv2-error-row sv2-mt-sm"
            role="alert"
            data-testid="ai-alpha-error-banner"
          >
            <div className="sv2-stack-xs">
              <strong>일부 또는 전체 AI Alpha API 조회에 실패했습니다.</strong>
              <ul className="sv2-aialpha-error-list">
                {activeErrors.map(msg => (
                  <li key={msg}>{msg}</li>
                ))}
              </ul>
            </div>
            <button
              type="button"
              className="button secondary sv2-btn-sm"
              onClick={() => void loadAll()}
              disabled={loading}
              aria-busy={loading}
            >
              다시 시도
            </button>
          </div>
        )}

        <div className="sv2-mt-sm">
          <AiAlphaQuickGuide />
        </div>
      </Panel>

      {/* 패널 1 — 3중 진실 게이트 통과 현황 */}
      <Panel eyebrow="TRIPLE TRUTH GATES" title="3중 진실 게이트 통과 현황">
        <InlineHelpToggle
          id="ai-alpha-help-gates"
          label="3중 진실 게이트"
          summary="모델이 과적합·비용 착시 없이 검증을 통과했는지 확인하는 3단계 안전 관문입니다."
          detail="Gate 1은 과거 분할 검증(WFO)·다경로 교차검증(CPCV)·2× 비용 스트레스를 점검합니다. Gate 2는 최근 292거래일 Holdout 시험지를 봉인해 과적합을 막고, Gate 3은 장후 전진 관측(Phase 3) 단계입니다. 어느 관문도 자동 실거래 발주로 직결되지 않습니다."
          testId="ai-alpha-help-gates"
        />
        <div className="sv2-kpi-row-3 sv2-mt-sm" data-testid="ai-alpha-gates-grid">
          <div className="sv2-kpi-card" data-testid="ai-alpha-gate-1">
            <span className="sv2-kpi-label">Gate 1 (WFO / CPCV)</span>
            <div>
              <span className={`sv2-pill ${overallGate1Summary.tone}`}>{overallGate1Summary.text}</span>
            </div>
            {trackGateSummaries.length > 0 ? (
              <ul className="sv2-aialpha-gate-list">
                {trackGateSummaries.map(item => (
                  <li key={item.key} className="sv2-aialpha-gate-item">
                    <span className="sv2-aialpha-gate-track">{item.label}</span>
                    <span
                      className={`sv2-pill ${gatePillTone(item.verdict)}`}
                      aria-label={`${item.label} Gate 1 판정: ${item.verdict} (${item.detail})`}
                    >
                      {item.verdict}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <span className="sv2-kpi-sub">
                {artifactsError ? '아티팩트 조회 오류로 판정 불가' : '등록된 아티팩트 없음'}
              </span>
            )}
          </div>

          <div className="sv2-kpi-card" data-testid="ai-alpha-gate-2">
            <span className="sv2-kpi-label">Gate 2 (봉인 Holdout)</span>
            <div>
              {holdoutSealState === 'sealed' && <span className="sv2-pill teal">봉인 대기</span>}
              {holdoutSealState === 'unsealed' && <span className="sv2-pill warn">봉인 해제 (1회 평가)</span>}
              {holdoutSealState === 'unknown' && <span className="sv2-pill neutral">미확인</span>}
            </div>
            <span className="sv2-kpi-sub">
              {HOLDOUT_RANGE_LABEL} 구간은 Gate 1 통과 전까지 개발 평가에서 격리됩니다.
            </span>
          </div>

          <div className="sv2-kpi-card" data-testid="ai-alpha-gate-3">
            <span className="sv2-kpi-label">Gate 3 (18:15 전진검증)</span>
            <div>
              <span className="sv2-pill neutral">미활성 (Phase 3 예정)</span>
            </div>
            <span className="sv2-kpi-sub">장후 전진 관측 루프는 Phase 3에서 활성화 예정입니다.</span>
          </div>
        </div>
      </Panel>

      {/* 패널 2 — 인간 전략 vs AI 전략 동일 테이프 정면 스코어카드 */}
      <Panel
        eyebrow="HEAD-TO-HEAD ARENA"
        title="인간 전략 vs AI 전략 동일 테이프 정면 스코어카드"
        action={
          <div className="sv2-seg" role="group" aria-label="비용 배수 전환" data-testid="ai-alpha-cost-toggle">
            <button
              type="button"
              className={costMultiplier === 1 ? 'active' : ''}
              aria-pressed={costMultiplier === 1}
              onClick={() => setCostMultiplier(1)}
            >
              1× 기본
            </button>
            <button
              type="button"
              className={costMultiplier === 2 ? 'active' : ''}
              aria-pressed={costMultiplier === 2}
              onClick={() => setCostMultiplier(2)}
            >
              2× 스트레스
            </button>
          </div>
        }
      >
        <InlineHelpToggle
          id="ai-alpha-help-h2h"
          label="AI vs 인간 정면 승부"
          summary="동일한 과거 시장 기간과 비용 조건에서 AI 전략, 인간 전략, KODEX 200 벤치마크를 나란히 비교합니다."
          detail="오른쪽 상단 '1× 기본'은 현실 거래 비용 기준이고, '2× 스트레스'는 수수료·슬리피지를 2배로 악화시켜도 우위가 유지되는지 시험합니다. 아래 5요일 위상 분산 차트는 리밸런싱 요일(월~금)에 따른 수익률 흔들림을 보여주며, AI 5일 분할은 매일 1/5씩 분산 교체해 요일 운 편차(0%p 수준)를 억제합니다."
          testId="ai-alpha-help-h2h"
        />
        {headToHeadError ? (
          <div className="sv2-status-note warn" role="alert" data-testid="ai-alpha-h2h-error">
            정면 스코어카드 조회 실패: {headToHeadError}
          </div>
        ) : !headToHeadView?.available || !h2hSnapshot ? (
          <div className="sv2-empty-inline" data-testid="ai-alpha-h2h-empty">
            <strong>정면 스코어카드 데이터 없음</strong>
            <span className="sv2-muted">
              {headToHeadView?.reason ?? 'head-to-head-latest.json 스냅샷이 아직 생성되지 않았습니다.'}
            </span>
          </div>
        ) : (
          <div className="sv2-stack-sm">
            <div className="sv2-chip-row">
              <Badge tone="neutral">
                평가 구간: {asNonEmptyString(h2hSnapshot.evalFrom) ?? MISSING_VALUE} ~{' '}
                {asNonEmptyString(h2hSnapshot.evalTo) ?? MISSING_VALUE}
              </Badge>
              {asFiniteNum(h2hSnapshot.initialCapitalWon) !== null && (
                <Badge tone="neutral">초기 자본: {fmtOptWon(h2hSnapshot.initialCapitalWon)}</Badge>
              )}
              {asNonEmptyString(h2hSnapshot.generatedAt) && (
                <Badge tone="neutral">생성: {asNonEmptyString(h2hSnapshot.generatedAt)}</Badge>
              )}
            </div>

            {visibleHeadToHeadRows.length === 0 ? (
              <div className="sv2-empty-inline" data-testid="ai-alpha-h2h-rows-empty">
                <strong>비용 {costMultiplier}× 기준 비교 데이터 없음</strong>
              </div>
            ) : (
              <div className="sv2-stack-sm">
                <HeadToHeadComparisonChart rows={visibleHeadToHeadRows} costMultiplier={costMultiplier} />
                <div className="sv2-table-scroll">
                  <table className="sv2-table" data-testid="ai-alpha-h2h-table">
                  <caption>동일 테이프 성과 비교 (비용 {costMultiplier === 1 ? '1×' : '2× 스트레스'})</caption>
                  <thead>
                    <tr>
                      <th scope="col">전략명</th>
                      <th scope="col" className="number sv2-aialpha-num">총수익(%)</th>
                      <th scope="col" className="number sv2-aialpha-num">069500 초과(%)</th>
                      <th scope="col" className="number sv2-aialpha-num">CAGR(%)</th>
                      <th scope="col" className="number sv2-aialpha-num">Sharpe</th>
                      <th scope="col" className="number sv2-aialpha-num">Calmar</th>
                      <th scope="col" className="number sv2-aialpha-num">MDD(%)</th>
                      <th scope="col" className="number sv2-aialpha-num">연회전율</th>
                      <th scope="col" className="number sv2-aialpha-num">ADV&gt;1% 위반</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleHeadToHeadRows.map(row => {
                      const cat = formatCategoryBadge(row.category);
                      return (
                        <tr key={`${row.strategyId}-${row.costMultiplier}-${row.taxMode ?? ''}`}>
                          <td>
                            <div className="sv2-aialpha-name-cell">
                              <span>{row.label}</span>
                              <Badge tone={cat.tone}>{cat.label}</Badge>
                            </div>
                          </td>
                          <td className="number sv2-aialpha-num">{fmtOptSignedPct(row.totalReturnPct, 2)}</td>
                          <td className="number sv2-aialpha-num">
                            {fmtOptSignedPct(row.excessTotalReturnVs069500Pct, 2)}
                          </td>
                          <td className="number sv2-aialpha-num">{fmtOptSignedPct(row.cagrPct, 2)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptNum(row.sharpe, 3)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptNum(row.calmar, 3)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptPct(row.maxDrawdownPct, 2)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptNum(row.annualTurnoverRatio, 2, '×')}</td>
                          <td className="number sv2-aialpha-num">
                            {fmtOptInt(row.exceeds1PctExAnte20dAdvCount, '건')}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              </div>
            )}

            {/* 5요일/위상 오프셋 분산 요약 */}
            {phaseRows.length > 0 && (
              <div className="sv2-stack-sm sv2-mt-sm">
                <PhaseDispersionChart rows={phaseRows} />
                <div className="sv2-table-scroll">
                  <table className="sv2-table" data-testid="ai-alpha-phase-table">
                    <caption>5요일/위상 오프셋 분산 요약 (비용 1× 기준)</caption>
                    <thead>
                      <tr>
                        <th scope="col">전략명</th>
                        <th scope="col">오프셋별 수익률(%)</th>
                        <th scope="col" className="number sv2-aialpha-num">중앙값(%)</th>
                        <th scope="col" className="number sv2-aialpha-num">표준편차(%p)</th>
                        <th scope="col" className="number sv2-aialpha-num">범위(%p)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {phaseRows.map(row => {
                        const offsets = asNumArray(row.totalReturnsByOffsetPct);
                        return (
                          <tr key={row.strategyId}>
                            <td>{row.label}</td>
                            <td className="sv2-aialpha-num">
                              {offsets.length > 0
                                ? offsets.map(val => fmtOptSignedPct(val, 2)).join(' / ')
                                : MISSING_VALUE}
                            </td>
                            <td className="number sv2-aialpha-num">{fmtOptSignedPct(row.medianTotalReturnPct, 2)}</td>
                            <td className="number sv2-aialpha-num">{fmtOptPct(row.stdTotalReturnPct, 2, '%p')}</td>
                            <td className="number sv2-aialpha-num">{fmtOptPct(row.rangeTotalReturnPct, 2, '%p')}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* No-Trade Buffer 민감도 표 */}
            {bufferRows.length > 0 && (
              <div className="sv2-mt-sm">
                <div className="sv2-chip-row sv2-mb-sm">
                  <strong>No-Trade Buffer 민감도</strong>
                  <Badge tone="neutral">WFO OOS 진단 전용</Badge>
                </div>
                <div className="sv2-table-scroll">
                  <table className="sv2-table" data-testid="ai-alpha-buffer-table">
                    <caption>No-Trade Buffer 민감도 (WFO OOS 진단 전용)</caption>
                    <thead>
                      <tr>
                        <th scope="col">트랙</th>
                        <th scope="col" className="number sv2-aialpha-num">Buffer (bp)</th>
                        <th scope="col" className="number sv2-aialpha-num">1× 수익(%)</th>
                        <th scope="col" className="number sv2-aialpha-num">1× Sharpe</th>
                        <th scope="col" className="number sv2-aialpha-num">1× MDD(%)</th>
                        <th scope="col" className="number sv2-aialpha-num">연회전율</th>
                        <th scope="col" className="number sv2-aialpha-num">2× 수익(%)</th>
                        <th scope="col" className="number sv2-aialpha-num">2× 초과(%)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bufferRows.map(row => (
                        <tr key={`${row.track}-${row.bufferBps}`}>
                          <td>{formatTrackLabel(row.track)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptInt(row.bufferBps, ' bp')}</td>
                          <td className="number sv2-aialpha-num">{fmtOptSignedPct(row.totalReturn1xPct, 2)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptNum(row.sharpe1x, 3)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptPct(row.mdd1xPct, 2)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptNum(row.annualTurnover1xRatio, 2, '×')}</td>
                          <td className="number sv2-aialpha-num">{fmtOptSignedPct(row.totalReturn2xPct, 2)}</td>
                          <td className="number sv2-aialpha-num">{fmtOptSignedPct(row.excess2xVs069500Pct, 2)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </Panel>

      {/* 패널 3 — 오늘의 추천 & 시장 날씨 (최신 스코어 & 레짐 확률) */}
      <Panel eyebrow="LATEST SHADOW SCORES" title="최신 스코어 & 레짐 확률">
        <InlineHelpToggle
          id="ai-alpha-help-scores"
          label="오늘의 추천·시장 날씨"
          summary="장후 기준 AI가 진단한 시장 국면(레짐)과 오늘의 주식·현금 방어 배분, 상위 종목 스코어를 관찰합니다."
          detail="레짐 확률은 현재 시장이 상승·횡보·하락(고변동) 중 어디에 가까운지 보여줍니다. 포트폴리오 배분 차트는 선정 종목 비중 합계(주식)와 나머지 현금 방어 비중(100% − 합계)을 나타내며, 한 종목에 과도하게 쏠리지 않도록 12% 상한 기준선을 함께 표시합니다. 이 추천은 Shadow 관찰 전용이며 자동 발주되지 않습니다."
          testId="ai-alpha-help-scores"
        />
        {latestScoresError ? (
          <div className="sv2-status-note warn" role="alert" data-testid="ai-alpha-scores-error">
            최신 스코어 조회 실패: {latestScoresError}
          </div>
        ) : !latestScoresView?.available || !normalizedScores ? (
          <div className="sv2-empty-inline" data-testid="ai-alpha-scores-empty">
            <strong>최신 스코어 데이터 없음</strong>
            <span className="sv2-muted">
              {latestScoresView?.reason ?? 'latest-scores.json이 아직 생성되지 않았습니다.'} 현재 장후 최신 스코어
              미생성 상태가 정상입니다.
            </span>
          </div>
        ) : (
          <div className="sv2-stack-sm" data-testid="ai-alpha-scores-content">
            <div className="sv2-chip-row">
              <Badge tone="neutral">기준일: {normalizedScores.asOfDate ?? MISSING_VALUE}</Badge>
              {normalizedScores.track && <Badge tone="neutral">트랙: {formatTrackLabel(normalizedScores.track)}</Badge>}
              {normalizedScores.shadowOnly === true && <Badge tone="dark">Shadow 전용</Badge>}
              {normalizedScores.shadowOnly === false && (
                <span className="sv2-pill warn">Shadow 아님 (계약 불일치)</span>
              )}
              {normalizedScores.holdoutSealed === true && <Badge tone="teal">Holdout 봉인</Badge>}
              {normalizedScores.holdoutSealed === false && <span className="sv2-pill warn">Holdout 봉인 해제</span>}
              {normalizedScores.artifactId && (
                <span className="sv2-aialpha-meta-inline">
                  artifactId: <ArtifactIdCode artifactId={normalizedScores.artifactId} />
                </span>
              )}
              {normalizedScores.generatedAt && <Badge tone="neutral">생성: {normalizedScores.generatedAt}</Badge>}
            </div>

            {normalizedScores.ledgerRef && (
              <div className="sv2-aialpha-meta-line" data-testid="ai-alpha-ledger-ref">
                <span>원장 봉인: 신호일 {normalizedScores.ledgerRef.signalDate}</span>
                <span>체결예정 {normalizedScores.ledgerRef.targetExecDate}</span>
                <span>step #{normalizedScores.ledgerRef.stepIndex}</span>
                <span>
                  seal <ArtifactIdCode artifactId={normalizedScores.ledgerRef.intentSealSha256} />
                </span>
              </div>
            )}

            {availableScoreTracks.length > 0 && (
              <div className="sv2-chip-row">
                <div
                  className="sv2-seg"
                  role="group"
                  aria-label="최신 스코어 트랙 선택"
                  data-testid="ai-alpha-score-track-toggle"
                >
                  <button
                    type="button"
                    className={effectiveScoreTrack === 'default' ? 'active' : ''}
                    aria-pressed={effectiveScoreTrack === 'default'}
                    onClick={() => setSelectedScoreTrack('default')}
                  >
                    기본 스냅샷
                  </button>
                  {availableScoreTracks.map(trackKey => (
                    <button
                      key={trackKey}
                      type="button"
                      className={effectiveScoreTrack === trackKey ? 'active' : ''}
                      aria-pressed={effectiveScoreTrack === trackKey}
                      onClick={() => setSelectedScoreTrack(trackKey)}
                    >
                      {trackKey}
                    </button>
                  ))}
                </div>
                {activeTrackSnapshot && (
                  <>
                    <Badge tone="neutral">상태: {formatTrackStatusLabel(activeTrackSnapshot.status)}</Badge>
                    <span
                      className={`sv2-pill ${
                        activeTrackSnapshot.gate1Passed === true
                          ? 'teal'
                          : activeTrackSnapshot.gate1Passed === false
                            ? 'danger'
                            : 'neutral'
                      }`}
                    >
                      Gate 1:{' '}
                      {activeTrackSnapshot.gate1Passed === true
                        ? 'PASS'
                        : activeTrackSnapshot.gate1Passed === false
                          ? 'FAIL'
                          : '미확인'}
                    </span>
                    <Badge tone="neutral">
                      목표 비중:{' '}
                      {activeTrackSnapshot.targetWeights === null
                        ? '유지'
                        : Object.keys(activeTrackSnapshot.targetWeights).length === 0
                          ? '전량 현금'
                          : `${Object.keys(activeTrackSnapshot.targetWeights).length}종목`}
                    </Badge>
                  </>
                )}
              </div>
            )}

            {(() => {
              const displayRegimeProbs = activeTrackSnapshot
                ? activeTrackSnapshot.regimeProbs
                : normalizedScores.regimeProbs;
              const displayRegimeLabels = activeTrackSnapshot
                ? activeTrackSnapshot.regimeLabels
                : normalizedScores.regimeLabels;
              const displayRows = activeTrackSnapshot ? activeTrackSnapshot.scores : normalizedScores.rows;
              const defaultTrackWeights =
                normalizedScores.track !== null
                  ? (normalizedScores.tracks[normalizedScores.track]?.targetWeights ?? null)
                  : null;
              const activeTargetWeights = activeTrackSnapshot
                ? activeTrackSnapshot.targetWeights
                : defaultTrackWeights;
              const isMergedDualView =
                effectiveScoreTrack === 'dual_ab' ||
                (effectiveScoreTrack === 'default' && normalizedScores.track === 'dual_ab');
              const showRowTrack = isMergedDualView;
              const regimeInsight = summarizeRegimeInsight(displayRegimeProbs, displayRegimeLabels);
              const zeroWeightRankedCount = displayRows.filter(
                row => row.targetWeight !== null && row.targetWeight === 0,
              ).length;

              return (
                <div className="sv2-stack-sm">
                  {/* 시각화 2 — 오늘의 AI 포트폴리오 배분 차트 */}
                  <PortfolioAllocationChart
                    rows={displayRows}
                    targetWeights={activeTargetWeights}
                    isMergedDualView={isMergedDualView}
                  />

                  <div className="sv2-grid-2">
                    {/* 시각화 3 — 시장 국면(레짐) 시각화 강화 (M2 인덱스 보존 유지) */}
                    <div className="sv2-dataset-item sv2-stack-xs" data-testid="ai-alpha-regime-box">
                      <div className="sv2-aialpha-regime-box-head">
                        <strong>시장 국면(레짐) 날씨</strong>
                        {regimeInsight.dominantLabel ? (
                          <span className="sv2-pill teal" data-testid="ai-alpha-regime-dominant-badge">
                            우세: {regimeInsight.dominantLabel}
                          </span>
                        ) : (
                          <span className="sv2-pill neutral" data-testid="ai-alpha-regime-dominant-badge">
                            미확인
                          </span>
                        )}
                      </div>
                      {displayRegimeProbs.length === 0 ? (
                        <span className="sv2-muted">{MISSING_VALUE}</span>
                      ) : (
                        <div className="sv2-stack-xs">
                          {displayRegimeProbs.map((prob, idx) => {
                            const isMissing = prob === null;
                            const isDominant = !isMissing && regimeInsight.dominantIndex === idx;
                            const pct = isMissing ? 0 : Math.max(0, Math.min(100, prob * 100));
                            const label = displayRegimeLabels[idx] ?? `레짐 ${idx + 1}`;
                            return (
                              <div
                                key={`${label}-${idx}`}
                                className={`sv2-aialpha-regime-row${isMissing ? ' is-missing' : ''}${isDominant ? ' is-dominant' : ''}`}
                                data-testid={`ai-alpha-regime-row-${idx}`}
                              >
                                <div className="sv2-aialpha-regime-head">
                                  <span className="sv2-aialpha-regime-label">
                                    <span>{label}</span>
                                    {isDominant && (
                                      <span className="sv2-aialpha-dominant-tag">우세</span>
                                    )}
                                  </span>
                                  <span className={isMissing ? 'sv2-muted' : 'sv2-aialpha-num'}>
                                    {isMissing ? '미확인' : `${pct.toFixed(1)}%`}
                                  </span>
                                </div>
                                <div
                                  className={`sv2-aialpha-regime-track${isMissing ? ' is-missing' : ''}${isDominant ? ' is-dominant' : ''}`}
                                  role="meter"
                                  aria-label={`${label} 확률${isDominant ? ' (우세 국면)' : ''}`}
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-valuenow={Number(pct.toFixed(1))}
                                  aria-valuetext={isMissing ? '미확인' : `${pct.toFixed(1)}%`}
                                  aria-disabled={isMissing ? true : undefined}
                                >
                                  <div
                                    className={`sv2-aialpha-regime-fill${isDominant ? ' is-dominant' : ''}`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                          <p
                            className="sv2-aialpha-regime-insight"
                            data-testid="ai-alpha-regime-insight"
                          >
                            {regimeInsight.summaryText}
                          </p>
                        </div>
                      )}
                    </div>

                    <div className="sv2-dataset-item sv2-stack-xs">
                      <strong>상위 종목 스코어·목표 비중</strong>
                      <ZeroWeightReasonNotice zeroWeightRankedCount={zeroWeightRankedCount} />
                      {displayRows.length === 0 ? (
                        <span className="sv2-muted">데이터 없음</span>
                      ) : (
                        <div className="sv2-table-scroll">
                          <table className="sv2-table" data-testid="ai-alpha-scores-table">
                            <caption>최신 기준일 상위 종목 스코어 및 목표 비중</caption>
                            <thead>
                              <tr>
                                <th scope="col" className="number sv2-aialpha-num">순위</th>
                                <th scope="col">종목</th>
                                <th scope="col" className="number sv2-aialpha-num">스코어</th>
                                <th scope="col" className="number sv2-aialpha-num">메타 승률</th>
                                <th scope="col" className="number sv2-aialpha-num">목표 비중</th>
                              </tr>
                            </thead>
                            <tbody>
                              {displayRows.slice(0, 20).map(row => (
                                <tr key={`${row.code}-${row.rank}`}>
                                  <td className="number sv2-aialpha-num">{row.rank}</td>
                                  <td>
                                    {row.name ? `${row.name} (${row.code})` : <code>{row.code}</code>}
                                    {showRowTrack && row.track && (
                                      <span className="sv2-muted"> · {row.track === 'krx_stock_s' ? '주식' : 'ETF'}</span>
                                    )}
                                  </td>
                                  <td className="number sv2-aialpha-num">{fmtOptNum(row.alphaScore, 4)}</td>
                                  <td className="number sv2-aialpha-num">{fmtOptRatioPct(row.metaWinProb, 1)}</td>
                                  <td className="number sv2-aialpha-num">{fmtOptRatioPct(row.targetWeight, 2)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        )}
      </Panel>

      {/* 패널 4 — 10구간 과거 검증 (AI 알파 아티팩트 & 건전성 진단) */}
      <Panel eyebrow="MODEL ARTIFACTS & HEALTH" title="AI 알파 아티팩트 & 건전성 진단">
        <InlineHelpToggle
          id="ai-alpha-help-artifacts"
          label="과거 구간 검증·아티팩트"
          summary="검증 완료된 AI 모델 파일의 무결성, 예측력 지표(Rank IC·ICIR·DSR) 및 과거 WFO 구간별 수익률을 점검합니다."
          detail="과거 시장을 여러 구간(Fold)으로 나눠 '과거 학습 → 다음 구간 실전 시험'을 반복한 결과입니다. 위쪽 막대 차트에서 기준선(0%) 위 초록 막대가 많을수록 특정 장세에만 운 좋게 이긴 것이 아니라 다양한 시장 환경에서 꾸준히 수익을 냈음을 뜻합니다."
          testId="ai-alpha-help-artifacts"
        />
        {artifactsError ? (
          <div className="sv2-status-note warn" role="alert" data-testid="ai-alpha-artifacts-error">
            아티팩트 목록 조회 실패: {artifactsError}
          </div>
        ) : !artifactsView?.available || artifactsView.count === 0 ? (
          <div className="sv2-empty-inline" data-testid="ai-alpha-artifacts-empty">
            <strong>등록된 AI 알파 아티팩트 없음</strong>
            <span className="sv2-muted">
              {artifactsView?.reason ?? '아티팩트 디렉터리에 검증 가능한 `.artifact.json` 파일이 없습니다.'}
            </span>
          </div>
        ) : (
          <div className="sv2-stack-sm" data-testid="ai-alpha-artifacts-list">
            {artifactsView.truncated === true && (
              <div className="sv2-status-note warn" role="status">
                일부 아티팩트가 서버 응답 상한으로 절삭되었습니다.
              </div>
            )}

            {artifactsView.artifacts.map(entry => {
              const summary = isRecord(entry.oosAuditSummary) ? entry.oosAuditSummary : null;
              const gate = resolveArtifactGate1(entry);
              const symbolicCount = summary ? asFiniteNum(summary.symbolicAlphasSelected) : null;

              return (
                <article
                  key={`${entry.fileName}::${entry.artifactId ?? 'invalid'}`}
                  className="sv2-dataset-item sv2-stack-xs"
                  data-testid="ai-alpha-artifact-card"
                >
                  <div className="sv2-chip-row">
                    <strong>{formatTrackLabel(entry.track)}</strong>
                    <Badge tone="neutral">
                      horizon: {entry.horizonDays !== null ? `${entry.horizonDays}일` : MISSING_VALUE}
                    </Badge>
                    <Badge tone="neutral">학습 종료: {entry.trainedThroughDate ?? MISSING_VALUE}</Badge>
                    <span className={`sv2-pill ${entry.verified ? 'teal' : 'danger'}`}>
                      {entry.verified ? '무결성 검증됨' : '검증 실패'}
                    </span>
                    <span
                      className={`sv2-pill ${gatePillTone(gate.verdict)}`}
                      aria-label={`Gate 1 판정: ${gate.verdict} (${gate.source})`}
                      data-testid="ai-alpha-artifact-gate1-badge"
                    >
                      Gate 1: {gate.verdict}
                    </span>
                  </div>

                  <div className="sv2-aialpha-meta-line">
                    <span>
                      파일: <code>{entry.fileName}</code>
                    </span>
                    <span>
                      artifactId: <ArtifactIdCode artifactId={entry.artifactId} />
                    </span>
                    <span>심볼릭 알파: {symbolicCount !== null ? `${Math.round(symbolicCount)}개` : MISSING_VALUE}</span>
                  </div>

                  {!entry.verified && entry.verificationError && (
                    <div className="sv2-status-note warn" role="alert">
                      검증 오류: {entry.verificationError}
                    </div>
                  )}

                  {entry.verified && (
                    <dl className="sv2-aialpha-metric-grid">
                      <div>
                        <dt>Rank IC</dt>
                        <dd className="sv2-aialpha-num">{fmtOptNum(summary?.oosRankIc, 4)}</dd>
                      </div>
                      <div>
                        <dt>ICIR</dt>
                        <dd className="sv2-aialpha-num">{fmtOptNum(summary?.oosIcir, 3)}</dd>
                      </div>
                      <div>
                        <dt>Sharpe</dt>
                        <dd className="sv2-aialpha-num">{fmtOptNum(summary?.oosSharpe, 3)}</dd>
                      </div>
                      <div>
                        <dt>DSR</dt>
                        <dd className="sv2-aialpha-num">{fmtOptNum(summary?.dsrObserved, 3)}</dd>
                      </div>
                      <div>
                        <dt>CPCV 양(+) 경로</dt>
                        <dd className="sv2-aialpha-num">{fmtOptRatioPct(summary?.cpcvPositivePathRatio, 1)}</dd>
                      </div>
                      <div>
                        <dt>2× 초과수익</dt>
                        <dd className="sv2-aialpha-num">
                          {fmtOptSignedPct(summary?.stress2xNetExcessReturnPct, 2)}
                        </dd>
                      </div>
                    </dl>
                  )}

                  {entry.wfoFolds.length > 0 && (
                    <>
                      {/* 시각화 4 — 과거 구간 검증(WFO Fold) 수익률 막대 차트 */}
                      <WfoFoldReturnsChart fileName={entry.fileName} folds={entry.wfoFolds} />

                      <details className="sv2-details" data-testid="ai-alpha-wfo-details">
                        <summary>Walk-Forward 폴드별 성과 ({entry.wfoFolds.length}개 폴드)</summary>
                        <div className="sv2-table-scroll sv2-mt-sm">
                          <table className="sv2-table">
                            <caption>{entry.fileName} Walk-Forward OOS 폴드별 성과</caption>
                            <thead>
                              <tr>
                                <th scope="col" className="number sv2-aialpha-num">폴드</th>
                                <th scope="col">검증 시작</th>
                                <th scope="col">검증 종료</th>
                                <th scope="col" className="number sv2-aialpha-num">Rank IC</th>
                                <th scope="col" className="number sv2-aialpha-num">ICIR</th>
                                <th scope="col" className="number sv2-aialpha-num">총수익(%)</th>
                                <th scope="col" className="number sv2-aialpha-num">Sharpe</th>
                              </tr>
                            </thead>
                            <tbody>
                              {entry.wfoFolds.map((fold, idx) => (
                                <tr key={`${entry.fileName}-fold-${String(fold.foldId ?? idx)}`}>
                                  <td className="number sv2-aialpha-num">{fmtOptInt(fold.foldId ?? idx + 1)}</td>
                                  <td>{asNonEmptyString(fold.testStart) ?? MISSING_VALUE}</td>
                                  <td>{asNonEmptyString(fold.testEnd) ?? MISSING_VALUE}</td>
                                  <td className="number sv2-aialpha-num">{fmtOptNum(fold.meanIc, 4)}</td>
                                  <td className="number sv2-aialpha-num">{fmtOptNum(fold.icirDaily, 3)}</td>
                                  <td className="number sv2-aialpha-num">{fmtOptSignedRatioPct(fold.totalReturn, 2)}</td>
                                  <td className="number sv2-aialpha-num">{fmtOptNum(fold.sharpe, 3)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </details>
                    </>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </Panel>

      {/* 하단 — 접기식 쉬운 용어 사전 */}
      <AiAlphaGlossary />
    </div>
  );
}
