/**
 * 전략 스튜디오 v2 ① 개요(Overview) 탭 컴포넌트.
 * - 전역 긴급정지 카드, 데이터 가용성·표본 충분성 진단, KPI 3-2-1,
 *   최근 챔피언 3종, 로컬 bwrap RSI 무인 등반 최신 성적표 하이라이트를 표시한다.
 * - 기존 `/strategies` 하위 호환 운영 전략 섹션 슬롯을 함께 제공한다.
 */
import type { ReactNode } from 'react';
import { ArrowRight, RefreshCw, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-react';
import { Badge, Panel } from '../ui';
import type {
  AutopilotStatusResponse,
  ExternalRsiRunEntry,
  PaperFeedbackResponse,
  ResearchArenaSessionRecord,
  ResearchDatasetSummary,
  ResearchOverviewResponse,
  ResearchSectionErrors,
} from './research-api';
import {
  FAMILY_LABELS,
  RUN_STATE_LABELS,
  SIGNAL_KIND_LABELS,
  describeDatasetBadge,
  fmtNum,
  fmtPctFromRatio,
  shortHash,
  type StudioTabId,
} from './research-helpers';
import { PlaybookGuideSection } from './PlaybookGuideSection';

/** 개요 탭 속성. */
export interface OverviewTabProps {
  overview: ResearchOverviewResponse | null;
  datasets: ResearchDatasetSummary[];
  rsiRuns: ExternalRsiRunEntry[];
  arenaSessions?: ResearchArenaSessionRecord[];
  autopilotStatus?: AutopilotStatusResponse | null;
  paperFeedback?: PaperFeedbackResponse | null;
  feedbackLoading?: boolean;
  feedbackLoaded?: boolean;
  loading: boolean;
  sectionErrors: ResearchSectionErrors;
  isRiskHalted: boolean;
  onRefresh: () => void;
  onLoadLiveFeedback?: () => void;
  onSelectTab: (tab: StudioTabId, opts?: { genomeId?: string; runId?: string; focusTab?: boolean }) => void;
  operationsSlot?: ReactNode;
}

/** ① 개요 탭 본문. */
export function OverviewTab({
  overview,
  datasets,
  rsiRuns,
  arenaSessions,
  autopilotStatus,
  paperFeedback,
  feedbackLoading,
  feedbackLoaded,
  loading,
  sectionErrors,
  isRiskHalted,
  onRefresh,
  onLoadLiveFeedback,
  onSelectTab,
  operationsSlot,
}: OverviewTabProps) {
  const effectiveDatasets = datasets.length > 0 ? datasets : (overview?.datasets ?? []);
  const topChampions = (overview?.topGenomes ?? []).slice(0, 3);
  const latestRsi = rsiRuns[0] ?? null;
  const counts = overview?.counts;

  return (
    <div className="sv2-stack">
      <div className="sv2-stack sv2-research-scope">
        {/* 전용 작업 진행과정·수동 재현 가이드·정기 자동화 영역 (개요 최상단 첫 <section>) */}
        <PlaybookGuideSection
          overview={overview}
          datasets={effectiveDatasets}
          rsiRuns={rsiRuns}
          arenaSessions={arenaSessions}
          autopilotStatus={autopilotStatus}
          paperFeedback={paperFeedback}
          feedbackLoading={feedbackLoading}
          feedbackLoaded={feedbackLoaded}
          loading={loading}
          sectionErrors={sectionErrors}
          isRiskHalted={isRiskHalted}
          onLoadLiveFeedback={onLoadLiveFeedback}
          onSelectTab={onSelectTab}
        />

        {/* 상단 진단 제어 및 전역 긴급정지 상태 카드 */}
        <div className="sv2-overview-top-grid">
        <Panel
          eyebrow="FAIL-CLOSED SAFETY"
          title="전역 긴급정지 · 실행 격리 상태"
          className={isRiskHalted ? 'sv2-card-halted' : ''}
          action={
            <button type="button" className="button secondary sv2-btn" onClick={onRefresh} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              {loading ? '조회 중' : '연구 상태 새로고침'}
            </button>
          }
        >
          <div className="sv2-halt-card-body">
            <div className="sv2-halt-indicator">
              {isRiskHalted ? (
                <ShieldAlert size={20} className="sv2-icon-danger" aria-hidden="true" />
              ) : (
                <ShieldCheck size={20} className="sv2-icon-teal" aria-hidden="true" />
              )}
              <div>
                <strong>{isRiskHalted ? '긴급정지 켜짐 (Fail-Closed 활성)' : '긴급정지 꺼짐 (정상 연구·아레나 가능)'}</strong>
                <p className="sv2-muted">
                  {isRiskHalted
                    ? '오프라인 연구(Plane R)만 허용되며 Shadow Arena, 승격 판정, 모든 신규 주문은 즉시 차단됩니다.'
                    : 'Plane R 무제한 탐색과 Plane A DEMO Shadow Arena를 안전하게 실행할 수 있습니다. Plane L 실거래는 코드 경로 부재로 영구 잠금입니다.'}
                </p>
              </div>
            </div>
            <div className="sv2-chip-row">
              <Badge tone={isRiskHalted ? 'amber' : 'teal'}>
                {isRiskHalted ? 'RISK HALTED' : 'SAFE · RESEARCH READY'}
              </Badge>
              <Badge tone="neutral">승격 상한: paper_probation</Badge>
              <Badge tone="neutral">실거래 주문 경로: 0건</Badge>
            </div>
          </div>
          {sectionErrors.overview && (
            <div className="sv2-status-note warn sv2-error-row" role="alert" data-testid="overview-fetch-error">
              <span>연구 개요 조회 실패: {sectionErrors.overview}</span>
              <button type="button" className="button secondary sv2-btn-sm" onClick={onRefresh} disabled={loading}>
                다시 시도
              </button>
            </div>
          )}
        </Panel>

        <Panel eyebrow="DATA SUFFICIENCY" title="데이터 가용성 & 표본 진단">
          {sectionErrors.datasets ? (
            <div className="sv2-status-note warn sv2-error-row" role="alert" data-testid="datasets-fetch-error">
              <span>데이터셋 조회 실패: {sectionErrors.datasets}</span>
              <button type="button" className="button secondary sv2-btn-sm" onClick={onRefresh} disabled={loading}>
                다시 시도
              </button>
            </div>
          ) : effectiveDatasets.length === 0 ? (
            <p className="sv2-muted" role="status">
              {loading ? '데이터셋 요약을 불러오는 중입니다.' : '조회된 연구 데이터셋이 없습니다.'}
            </p>
          ) : (
            <div className="sv2-dataset-list" aria-label="연구 데이터셋 표본 진단">
              {effectiveDatasets.map(ds => {
                const badge = describeDatasetBadge(ds);
                return (
                  <article key={ds.id} className="sv2-dataset-item" data-dataset-id={ds.id}>
                    <div className="sv2-dataset-head">
                      <strong>{ds.label}</strong>
                      <span className={`sv2-pill ${badge.tone}`}>{badge.text}</span>
                    </div>
                    <div className="sv2-dataset-meta">
                      <span>ID: <code>{ds.id}</code></span>
                      <span>등급: <code>{ds.datasetKind}</code></span>
                      <span className="number">
                        거래일: {ds.available ? `${ds.tradingDays.toLocaleString()}일` : `0일 (미확보)`}
                      </span>
                      <span className="number">종목: {ds.assetCount}개</span>
                      {ds.firstDate && ds.lastDate && (
                        <span>기간: {ds.firstDate} ~ {ds.lastDate}</span>
                      )}
                      {ds.datasetSha && <span>SHA: <code>{shortHash(ds.datasetSha, 12)}</code></span>}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </Panel>
      </div>

      {/* KPI 3-2-1 진단 레이어: 3대 핵심 지표 */}
      <section className="sv2-kpi-row-3" aria-label="핵심 연구 지표">
        <div className="sv2-kpi-card">
          <span className="sv2-kpi-label">누적 시행 수 (N_cumulative)</span>
          <strong className="sv2-kpi-value number">
            {overview ? overview.nCumulative.toLocaleString() : '—'}
          </strong>
          <span className="sv2-kpi-sub">실패·중단 포함 전체 사전등록 시행 · 이중 DSR 기준</span>
        </div>
        <div className="sv2-kpi-card">
          <span className="sv2-kpi-label">등록 전략 게놈</span>
          <strong className="sv2-kpi-value number">
            {counts ? counts.genomes.toLocaleString() : '—'}
          </strong>
          <span className="sv2-kpi-sub">
            {counts ? `공개 동결 시드 ${counts.seeds}종 · 승격 후보 ${counts.candidates}건` : '연구 원장 집계 대기'}
          </span>
        </div>
        <div className="sv2-kpi-card">
          <span className="sv2-kpi-label">진화 라운드 (진행 / 완료)</span>
          <strong className="sv2-kpi-value number">
            {counts ? `${counts.activeRuns} / ${counts.completedRuns}` : '—'}
          </strong>
          <span className="sv2-kpi-sub">
            {counts ? `총 라운드 ${counts.runs}건 · Arena 세션 ${counts.arenaSessions}건` : '연구 원장 집계 대기'}
          </span>
        </div>
      </section>

      {/* KPI 3-2-1 중단: 2열 (최근 챔피언 3종 + 로컬 bwrap RSI 무인 등반 하이라이트) */}
      <div className="sv2-grid-2">
        <Panel
          eyebrow="TOP CHAMPIONS"
          title="최근 챔피언 · 대표 게놈 3종"
          action={
            <button
              type="button"
              className="text-link"
              onClick={() => onSelectTab('genomes')}
            >
              전체 카탈로그 <ArrowRight size={14} aria-hidden="true" />
            </button>
          }
        >
          {topChampions.length === 0 ? (
            <p className="sv2-muted">등록된 게놈이 아직 없습니다.</p>
          ) : (
            <ul className="sv2-champion-list">
              {topChampions.map(g => (
                <li key={g.genomeId} className="sv2-champion-item">
                  <div className="sv2-champion-main">
                    <div className="sv2-chip-row">
                      <code>{shortHash(g.genomeId, 12)}</code>
                      <Badge tone="teal">{FAMILY_LABELS[g.family]}</Badge>
                      <Badge tone={g.unconstrained ? 'amber' : 'neutral'}>
                        {g.unconstrained ? '무제한(U)' : `가드레일 ${g.genome.risk.rules.length}종`}
                      </Badge>
                    </div>
                    <p className="sv2-muted">
                      {SIGNAL_KIND_LABELS[g.genome.signal.kind]} · 점수{' '}
                      <strong className="number">{fmtNum(g.latestMetrics?.totalScore, 3)}</strong>
                      {g.latestMetrics && (
                        <>
                          {' '}· DSR(누적) {fmtPctFromRatio(g.latestMetrics.metrics.dsrCumulative, 1)} · MDD{' '}
                          {fmtPctFromRatio(g.latestMetrics.metrics.maxDrawdown, 1)}
                        </>
                      )}
                    </p>
                  </div>
                  <div className="sv2-inline-actions">
                    <button
                      type="button"
                      className="button secondary sv2-btn-sm"
                      onClick={() => onSelectTab('guardrails', { genomeId: g.genomeId })}
                    >
                      Ablation
                    </button>
                    <button
                      type="button"
                      className="button secondary sv2-btn-sm"
                      onClick={() => onSelectTab('validation', { genomeId: g.genomeId })}
                    >
                      검증
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel
          eyebrow="LOCAL BWRAP RSI"
          title="로컬 bwrap RSI 무인 등반 최신 성적표"
          action={
            <button
              type="button"
              className="text-link"
              onClick={() => onSelectTab('evolution')}
            >
              진화 랩 상세 <ArrowRight size={14} aria-hidden="true" />
            </button>
          }
        >
          {sectionErrors.rsiRuns ? (
            <div className="sv2-status-note warn sv2-error-row" role="alert" data-testid="overview-rsi-error">
              <span>로컬 bwrap RSI 기록 조회 실패: {sectionErrors.rsiRuns}</span>
              <button type="button" className="button secondary sv2-btn-sm" onClick={onRefresh} disabled={loading}>
                다시 시도
              </button>
            </div>
          ) : !latestRsi ? (
            <div className="sv2-empty-inline">
              <p>로컬 bwrap 커널 샌드박스 RSI 무인 등반 기록이 아직 없습니다.</p>
              <p className="sv2-muted">
                샌드박스 RSI 실행이 완료되면 Train/Holdout 점수 변화와 KEEP/REVERT 집계, 6대 지표 델타가 자동 반영됩니다.
              </p>
            </div>
          ) : (
            <div className="sv2-rsi-highlight">
              <div className="sv2-chip-row">
                <code>{latestRsi.runId}</code>
                <Badge tone={latestRsi.verified ? 'teal' : 'neutral'}>{latestRsi.status}</Badge>
                {latestRsi.verified && <Badge tone="teal">검증 완료</Badge>}
              </div>
              <dl className="sv2-dl-grid">
                <div>
                  <dt>Train 점수</dt>
                  <dd className="number">
                    {fmtNum(latestRsi.baselineTrainScore, 3)} → {fmtNum(latestRsi.bestTrainScore, 3)}
                  </dd>
                </div>
                <div>
                  <dt>Holdout 점수</dt>
                  <dd className="number">
                    {fmtNum(latestRsi.baselineHoldoutScore, 3)} → {fmtNum(latestRsi.bestHoldoutScore, 3)}
                  </dd>
                </div>
                <div>
                  <dt>KEEP / REVERT / ERROR</dt>
                  <dd className="number">
                    {latestRsi.keptCount} / {latestRsi.revertedCount} / {latestRsi.errorCount}
                  </dd>
                </div>
              </dl>
            </div>
          )}

          {overview && overview.recentRuns.length > 0 && (
            <div className="sv2-recent-runs-mini">
              <h3>최근 연구 라운드</h3>
              <ul>
                {overview.recentRuns.slice(0, 3).map(r => (
                  <li key={r.id}>
                    <button
                      type="button"
                      className="text-link"
                      onClick={() => onSelectTab('evolution', { runId: r.id })}
                    >
                      <code>{shortHash(r.id, 14)}</code> · {RUN_STATE_LABELS[r.state]} (seed:{r.seed})
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Panel>
      </div>

      {/* KPI 3-2-1 하단: 1개 집중 워크플로 런처 */}
      <section className="sv2-quick-launcher" aria-label="전략 스튜디오 빠른 시작">
        <div>
          <span className="sv2-launcher-title">
            <Sparkles size={16} aria-hidden="true" />
            자율 전략·적응형 가드레일 진화 워크플로
          </span>
          <p className="sv2-muted">
            Plane R에서 무제한 탐색 후 실패 부검으로 가드레일을 유도하고, U/H/E Paired Ablation과 Shadow Arena를 거쳐 승격 적격성을 심사합니다.
          </p>
        </div>
        <div className="sv2-inline-actions">
          <button type="button" className="button primary sv2-btn" onClick={() => onSelectTab('evolution')}>
            진화 랩 열기
          </button>
          <button type="button" className="button secondary sv2-btn" onClick={() => onSelectTab('guardrails')}>
            가드레일 Ablation
          </button>
          <button type="button" className="button secondary sv2-btn" onClick={() => onSelectTab('arena')}>
            아레나·승격
          </button>
        </div>
      </section>
      </div>

      {/* 하위 호환 운영 전략 워크벤치 (기본 /strategies 진입 시 즉시 사용 가능 — 기존 CSS 스코프 보존) */}
      {operationsSlot && (
        <section className="sv2-ops-bridge" aria-label="운영 전략 즉시 작업">
          <header className="sv2-ops-bridge-head sv2-research-scope">
            <div>
              <span className="eyebrow">OPERATIONS WORKBENCH</span>
              <h2>운영 전략 관리 · DEMO 합성 / KIS 모의</h2>
            </div>
            <button type="button" className="text-link" onClick={() => onSelectTab('operations')}>
              운영 전략 전용 탭으로 보기 <ArrowRight size={14} aria-hidden="true" />
            </button>
          </header>
          {operationsSlot}
        </section>
      )}
    </div>
  );
}
