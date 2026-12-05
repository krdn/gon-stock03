/**
 * 전략 스튜디오 전용 작업 진행과정·수동 재현 가이드·정기 자동화 UI 컴포넌트.
 * - `PlaybookGuideSection`: 개요 탭(`OverviewTab`) 최상단 첫 `<section>`에 배치된다.
 * - `PlaybookMiniBar`: 나머지 6개 탭에서 탭 바 아래 1줄 리본으로 표시되어 개요 가이드로 즉시 복귀할 수 있게 한다.
 * - 내부에 `role="tab"`/`role="tabpanel"`을 절대 사용하지 않으며, 직접 `fetch`도 0건이다.
 */
import { useId, useRef, useState, type SyntheticEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  Database,
  ListChecks,
  RefreshCw,
  Terminal,
  Trophy,
} from 'lucide-react';
import { Badge } from '../ui';
import type {
  AutopilotStatusResponse,
  ExternalRsiRunEntry,
  PaperFeedbackResponse,
  ResearchArenaSessionRecord,
  ResearchDatasetSummary,
  ResearchOverviewResponse,
  ResearchSectionErrors,
} from './research-api';
import { fmtNum, shortHash, type StudioTabId } from './research-helpers';
import {
  AUTOPILOT_CLI_PRESETS,
  AUTOPILOT_SCHEDULE_INFO,
  CAMPAIGN_BENCHMARK_SNAPSHOT,
  MANUAL_PLAYBOOK_STEPS,
  computePlaybookLiveProgress,
  describeAutopilotStatusState,
  formatCompactKstTimestamp,
  formatFeedbackBps,
  formatFeedbackRatioPct,
  formatFeedbackWon,
  type PlaybookStageStatus,
} from './playbook-guide';

/** `PlaybookGuideSection` 속성. */
export interface PlaybookGuideSectionProps {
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
  onLoadLiveFeedback?: () => void;
  onSelectTab: (tab: StudioTabId, opts?: { genomeId?: string; runId?: string; focusTab?: boolean }) => void;
}

/** `PlaybookMiniBar` 속성. */
export interface PlaybookMiniBarProps {
  overview: ResearchOverviewResponse | null;
  datasets: ResearchDatasetSummary[];
  rsiRuns: ExternalRsiRunEntry[];
  arenaSessions?: ResearchArenaSessionRecord[];
  onOpenOverviewGuide: () => void;
}

function stageTone(status: PlaybookStageStatus): 'teal' | 'amber' | 'neutral' {
  if (status === 'done') return 'teal';
  if (status === 'in_progress') return 'amber';
  return 'neutral';
}

function renderStageIcon(status: PlaybookStageStatus) {
  if (status === 'done') {
    return <CheckCircle2 size={16} className="sv2-icon-teal" aria-hidden="true" />;
  }
  if (status === 'in_progress') {
    return <Clock size={16} className="sv2-pb-icon-amber" aria-hidden="true" />;
  }
  return <Circle size={16} className="sv2-pb-icon-muted" aria-hidden="true" />;
}

/** 개요 탭 최상단 전용 작업 진행과정·수동 재현 가이드·정기 자동화 섹션. */
export function PlaybookGuideSection({
  overview,
  datasets,
  rsiRuns,
  arenaSessions,
  autopilotStatus = null,
  paperFeedback = null,
  feedbackLoading = false,
  feedbackLoaded = false,
  loading,
  sectionErrors,
  isRiskHalted,
  onLoadLiveFeedback,
  onSelectTab,
}: PlaybookGuideSectionProps) {
  const headingId = useId();
  const [copiedPresetId, setCopiedPresetId] = useState<string | null>(null);
  const [copyFallbackMessage, setCopyFallbackMessage] = useState<string>('');
  const feedbackAutoRequestedRef = useRef(false);

  const progress = computePlaybookLiveProgress({ overview, datasets, rsiRuns, arenaSessions });

  function handleLiveFeedbackToggle(e: SyntheticEvent<HTMLDetailsElement>) {
    if (
      e.currentTarget.open &&
      !feedbackLoaded &&
      !feedbackLoading &&
      !feedbackAutoRequestedRef.current
    ) {
      feedbackAutoRequestedRef.current = true;
      onLoadLiveFeedback?.();
    }
  }

  async function handleCopyCommand(presetId: string, command: string) {
    setCopyFallbackMessage('');
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(command);
        setCopiedPresetId(presetId);
        window.setTimeout(() => {
          setCopiedPresetId(prev => (prev === presetId ? null : prev));
        }, 2500);
        return;
      }
      throw new Error('CLIPBOARD_UNAVAILABLE');
    } catch {
      setCopiedPresetId(null);
      setCopyFallbackMessage(`자동 복사가 제한된 환경입니다. 아래 명령을 직접 선택해 복사하세요: ${command}`);
    }
  }

  return (
    <section
      className="panel sv2-playbook-guide"
      data-testid="playbook-guide"
      aria-labelledby={headingId}
    >
      <header className="sv2-pb-header">
        <div className="sv2-pb-title-group">
          <span className="eyebrow">PLAYBOOK · PROGRESS · REPRODUCIBILITY · AUTOPILOT</span>
          <h2 id={headingId}>작업 진행과정 · 수동 재현 가이드 · 정기 자동화</h2>
          <p className="sv2-muted">{progress.summaryLine}</p>
        </div>
        <div className="sv2-chip-row">
          <span data-testid="playbook-progress-badge">
            <Badge tone={progress.completedCount === 5 ? 'teal' : 'neutral'}>
              {progress.completedCount} / {progress.totalCount} 단계 완료
            </Badge>
          </span>
          <Badge tone={isRiskHalted ? 'amber' : 'teal'}>
            {isRiskHalted ? '긴급정지 · 오프라인 연구만 허용' : '권장 주간 구성 토 09:00 KST'}
          </Badge>
        </div>
      </header>

      {/* 섹션 A: 실시간 5단계 작업 진행과정 + 원장 지표 + 자동화 실행 감지 */}
      <div className="sv2-pb-block" aria-label="실시간 5단계 작업 진행과정">
        <div className="sv2-pb-block-head">
          <h3>
            <ListChecks size={15} aria-hidden="true" />
            실시간 작업 진행과정 (5단계 라이브 진도)
          </h3>
          {loading && <span className="sv2-muted">원장 동기화 중</span>}
        </div>

        <ol className="sv2-pb-stages" data-testid="playbook-stages-list">
          {progress.stages.map(stage => (
            <li key={stage.id} className={`sv2-pb-stage-card status-${stage.status}`} data-stage-step={stage.step}>
              <div className="sv2-pb-stage-top">
                <span className="sv2-pb-stage-title">
                  {renderStageIcon(stage.status)}
                  <strong>{stage.title}</strong>
                </span>
                <Badge tone={stageTone(stage.status)}>{stage.statusLabel}</Badge>
              </div>
              <p className="sv2-muted">{stage.evidence}</p>
            </li>
          ))}
        </ol>

        <dl className="sv2-pb-live-metrics" aria-label="현재 로컬 연구 원장 집계">
          <div>
            <dt>완료 라운드</dt>
            <dd className="number">{overview ? progress.metrics.completedRuns.toLocaleString() : '—'}</dd>
          </div>
          <div>
            <dt>누적 시행 (nCumulative)</dt>
            <dd className="number">{overview ? progress.metrics.trialsCumulative.toLocaleString() : '—'}</dd>
          </div>
          <div>
            <dt>아레나 세션</dt>
            <dd className="number">{overview ? progress.metrics.arenaSessions.toLocaleString() : '—'}</dd>
          </div>
          <div>
            <dt>후보 진단</dt>
            <dd className="number">{overview ? progress.metrics.candidates.toLocaleString() : '—'}</dd>
          </div>
          <div>
            <dt>bwrap RSI 등반</dt>
            <dd className="number">{sectionErrors.rsiRuns ? '조회 실패' : progress.metrics.rsiRunsCount.toLocaleString()}</dd>
          </div>
        </dl>

        <div className="sv2-pb-autopilot-status" data-testid="playbook-autopilot-detection">
          <CalendarClock size={15} className="sv2-icon-teal" aria-hidden="true" />
          <div className="sv2-pb-autopilot-status-text">
            <strong>최근 정기 자동화 감지 (최근 10건 기준)</strong>
            <p className="sv2-muted">{progress.latestAutopilot.summaryText}</p>
          </div>
          {progress.latestAutopilot.detected && progress.latestAutopilot.runId && (
            <button
              type="button"
              className="button secondary sv2-pb-btn"
              onClick={() =>
                onSelectTab('evolution', {
                  runId: progress.latestAutopilot.runId ?? undefined,
                  focusTab: true,
                })
              }
            >
              자동화 라운드 보기
              <ArrowRight size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        <div
          className={`sv2-status-note ${progress.observedReadiness.tone === 'warn' ? 'warn' : 'info'}`}
          data-testid="playbook-observed-readiness"
          role="status"
        >
          <AlertTriangle size={16} aria-hidden="true" className="sv2-pb-note-icon" />
          <span>{progress.observedReadiness.message}</span>
        </div>
      </div>

      {/* 섹션 C 핵심: 소유자 수동 재현 5단계 액션 카드 (기본 노출 + 상세 조작/기준 접기·펼치기) */}
      <div className="sv2-pb-block" aria-label="소유자 수동 재현 5단계 따라하기">
        <div className="sv2-pb-block-head">
          <h3>소유자 수동 재현 5단계 따라하기</h3>
          <span className="sv2-muted">각 단계 버튼으로 해당 탭에 즉시 이동해 동일 절차를 재현할 수 있습니다.</span>
        </div>

        <ol className="sv2-pb-manual-grid" data-testid="playbook-manual-steps">
          {MANUAL_PLAYBOOK_STEPS.map(item => (
            <li key={item.step} className="sv2-pb-manual-card">
              <div className="sv2-pb-manual-head">
                <strong>{item.title}</strong>
                <p className="sv2-muted">{item.goal}</p>
              </div>
              <details className="sv2-pb-step-details">
                <summary className="sv2-pb-summary">입력값·합격/중단 기준 펼치기</summary>
                <ul className="sv2-pb-action-list">
                  {item.uiActions.map((act, idx) => (
                    <li key={idx}>{act}</li>
                  ))}
                </ul>
                <p className="sv2-pb-criteria">{item.passStopCriteria}</p>
              </details>
              <button
                type="button"
                className="button secondary sv2-pb-btn"
                data-testid={`playbook-jump-${item.targetTab}`}
                onClick={() => onSelectTab(item.targetTab, { focusTab: true })}
              >
                {item.actionLabel}
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol>
      </div>

      {/* 섹션 B: 실전 기준 캠페인 성과 대조표 (접기/펼치기) */}
      <details className="sv2-pb-collapsible" data-testid="playbook-benchmark-details">
        <summary className="sv2-pb-summary sv2-pb-collapsible-summary">
          <span className="sv2-pb-summary-label">
            <Trophy size={15} className="sv2-icon-teal" aria-hidden="true" />
            <strong>실전 기준 캠페인 성과 대조표 (2026-12-03 실측 스냅샷)</strong>
          </span>
          <span className="sv2-muted">Arena 1위 89.01 (+31.31p) · 외부 미노출 1위 50.09</span>
        </summary>

        <div className="sv2-pb-collapsible-body">
          <p className="sv2-status-note info" data-testid="playbook-benchmark-disclaimer">
            {CAMPAIGN_BENCHMARK_SNAPSHOT.disclaimer}
          </p>

          <div className="sv2-table-scroll">
            <table className="sv2-table sv2-pb-bench-table">
              <caption>2026-12-03 합성 벤치마크 기준선 대비 상위 전략 5종 실측 대조표</caption>
              <thead>
                <tr>
                  <th scope="col">구분</th>
                  <th scope="col">전략 · 게놈</th>
                  <th scope="col" className="number">Arena 점수</th>
                  <th scope="col" className="number">수익률</th>
                  <th scope="col" className="number">Sharpe</th>
                  <th scope="col" className="number">MDD</th>
                  <th scope="col">외부 미노출 HO</th>
                </tr>
              </thead>
              <tbody>
                {CAMPAIGN_BENCHMARK_SNAPSHOT.rows.map(row => (
                  <tr key={row.id}>
                    <td><strong>{row.rankLabel}</strong></td>
                    <td>
                      <div>{row.strategyLabel}</div>
                      <small className="sv2-muted">
                        <code>{row.genomeShortId}</code>
                        {row.note ? ` · ${row.note}` : ''}
                      </small>
                    </td>
                    <td className="number"><strong>{row.arenaScore}</strong></td>
                    <td className="number">{row.totalReturn}</td>
                    <td className="number">{row.sharpe}</td>
                    <td className="number">{row.maxDrawdown}</td>
                    <td>{row.externalHoldout}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="sv2-pb-lessons">
            <h4>핵심 실증 교훈 3줄</h4>
            <ol>
              {CAMPAIGN_BENCHMARK_SNAPSHOT.lessons.map((lesson, idx) => (
                <li key={idx}>{lesson}</li>
              ))}
            </ol>
          </div>
        </div>
      </details>

      {/* 섹션 C-2: 정기 자동화 스케줄 및 수동 CLI 실행 3종 (접기/펼치기) */}
      <details className="sv2-pb-collapsible" data-testid="playbook-autopilot-details">
        <summary className="sv2-pb-summary sv2-pb-collapsible-summary">
          <span className="sv2-pb-summary-label">
            <Terminal size={15} className="sv2-icon-teal" aria-hidden="true" />
            <strong>정기 자동화 ({AUTOPILOT_SCHEDULE_INFO.botName}) · 수동 CLI 3종</strong>
          </span>
          <span className="sv2-muted">{AUTOPILOT_SCHEDULE_INFO.scheduleLabel} · {AUTOPILOT_SCHEDULE_INFO.planesLabel}</span>
        </summary>

        <div className="sv2-pb-collapsible-body">
          <div className="sv2-pb-schedule-card">
            <div className="sv2-chip-row">
              <Badge tone="teal">{AUTOPILOT_SCHEDULE_INFO.botName}</Badge>
              <Badge tone="neutral">{AUTOPILOT_SCHEDULE_INFO.scheduleLabel}</Badge>
              <Badge tone="neutral">{AUTOPILOT_SCHEDULE_INFO.planesLabel}</Badge>
            </div>
            <p className="sv2-muted" data-testid="playbook-schedule-registration-note">
              {AUTOPILOT_SCHEDULE_INFO.registrationNote}
            </p>
            <ul className="sv2-pb-action-list">
              {AUTOPILOT_SCHEDULE_INFO.safetyRules.map((rule, idx) => (
                <li key={idx}>{rule}</li>
              ))}
            </ul>
          </div>

          {copyFallbackMessage && (
            <div className="sv2-status-note info" role="status" data-testid="playbook-copy-fallback">
              {copyFallbackMessage}
            </div>
          )}

          <div className="sv2-pb-cli-list">
            {AUTOPILOT_CLI_PRESETS.map(preset => {
              const copied = copiedPresetId === preset.id;
              return (
                <article key={preset.id} className="sv2-pb-cli-card">
                  <div className="sv2-pb-cli-head">
                    <div>
                      <strong>{preset.title}</strong>
                      <p className="sv2-muted">{preset.description}</p>
                    </div>
                    <button
                      type="button"
                      className="button secondary sv2-pb-btn"
                      data-testid={`playbook-copy-${preset.id}`}
                      onClick={() => void handleCopyCommand(preset.id, preset.command)}
                    >
                      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                      {copied ? '복사됨' : '명령 복사'}
                    </button>
                  </div>
                  <div className="sv2-code-scroll">
                    <pre className="sv2-pb-cli-code"><code>{preset.command}</code></pre>
                  </div>
                  {preset.warning && (
                    <p
                      className="sv2-status-note warn"
                      data-testid={`playbook-cli-warning-${preset.id}`}
                    >
                      {preset.warning}
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        </div>
      </details>

      {/* 섹션 D: 정기 자동화 & /paper 모의 체결 피드백 (최초 펼침 시 온디맨드 조회 — 초기 3-GET 불변 보장) */}
      <details
        className="sv2-pb-collapsible"
        data-testid="playbook-live-feedback-details"
        onToggle={handleLiveFeedbackToggle}
      >
        <summary className="sv2-pb-summary sv2-pb-collapsible-summary">
          <span className="sv2-pb-summary-label">
            <Activity size={15} className="sv2-icon-teal" aria-hidden="true" />
            <strong>정기 자동화 &amp; /paper 모의 체결 피드백</strong>
          </span>
          <span className="sv2-muted">
            {feedbackLoaded
              ? '온디맨드 조회 완료 · 주간 자동화 리포트 · 모의 체결 지표'
              : '펼치면 최신 주간 자동화 리포트와 /paper 체결 피드백을 조회합니다'}
          </span>
        </summary>

        <div className="sv2-pb-collapsible-body">
          <div className="sv2-pb-refresh-row">
            <span className="sv2-muted">
              읽기 전용 온디맨드 조회 (`research.sqlite` 미생성 · 주문 경로 0건)
            </span>
            <button
              type="button"
              className="button secondary sv2-pb-btn"
              data-testid="playbook-refresh-live-feedback"
              disabled={feedbackLoading}
              onClick={() => onLoadLiveFeedback?.()}
            >
              <RefreshCw size={14} aria-hidden="true" />
              {feedbackLoading ? '실시간 상태 조회 중' : '실시간 상태 새로고침'}
            </button>
          </div>

          <div className="sv2-pb-feedback-grid">
            {/* 카드 1: 주간 자동화 최신 리포트 */}
            <article
              className="sv2-pb-feedback-card"
              data-testid="playbook-autopilot-report-card"
            >
              <div className="sv2-pb-feedback-head">
                <h4>주간 자동화 최신 리포트</h4>
                {autopilotStatus && (
                  <span data-testid="playbook-autopilot-state-badge">
                    <Badge tone={describeAutopilotStatusState(autopilotStatus.state).tone}>
                      {describeAutopilotStatusState(autopilotStatus.state).label}
                    </Badge>
                  </span>
                )}
              </div>

              {sectionErrors.autopilotStatus ? (
                <div
                  className="sv2-status-note warn sv2-error-row"
                  role="alert"
                  data-testid="playbook-autopilot-status-error"
                >
                  <span>주간 자동화 리포트 조회 실패: {sectionErrors.autopilotStatus}</span>
                  <button
                    type="button"
                    className="button secondary sv2-pb-btn"
                    onClick={() => onLoadLiveFeedback?.()}
                    disabled={feedbackLoading}
                  >
                    다시 시도
                  </button>
                </div>
              ) : feedbackLoading && !autopilotStatus ? (
                <p className="sv2-muted" role="status">
                  주간 자동화 최신 리포트를 확인하고 있습니다.
                </p>
              ) : autopilotStatus?.report ? (
                <>
                  <dl className="sv2-pb-feedback-dl">
                    <div>
                      <dt>실행 주차 · 시각</dt>
                      <dd>
                        <code>{autopilotStatus.report.weekKey}</code> ·{' '}
                        {formatCompactKstTimestamp(autopilotStatus.report.generatedAt)}
                      </dd>
                    </div>
                    <div>
                      <dt>자동화 결과 · 예산</dt>
                      <dd>
                        <code>{autopilotStatus.report.status}</code> · {autopilotStatus.report.budget}
                        {autopilotStatus.report.dryRun ? ' (사전 점검)' : ''}
                      </dd>
                    </div>
                    <div>
                      <dt>관측 일봉 준비도</dt>
                      <dd className="number">
                        {autopilotStatus.report.observedReadiness
                          ? `${autopilotStatus.report.observedReadiness.tradingDays} / ${autopilotStatus.report.observedReadiness.requiredForResearch} 연구 · ${autopilotStatus.report.observedReadiness.requiredForPromotion} 승격`
                          : '미기록'}
                      </dd>
                    </div>
                    <div>
                      <dt>시행 증가 · 누적 시행</dt>
                      <dd className="number">
                        {autopilotStatus.report.actualTrialsDelta !== null
                          ? `+${autopilotStatus.report.actualTrialsDelta}회`
                          : '—'}{' '}
                        ({autopilotStatus.report.nCumulativeBefore ?? '—'} →{' '}
                        {autopilotStatus.report.nCumulativeAfter ?? '—'})
                      </dd>
                    </div>
                    <div>
                      <dt>아레나 우승 전략</dt>
                      <dd>
                        {autopilotStatus.report.championSummary.arenaWinnerGenomeId ? (
                          <>
                            <code>
                              {shortHash(autopilotStatus.report.championSummary.arenaWinnerGenomeId, 12)}
                            </code>
                            {autopilotStatus.report.championSummary.arenaWinnerScore !== null
                              ? ` (${fmtNum(autopilotStatus.report.championSummary.arenaWinnerScore, 2)}점)`
                              : ''}
                          </>
                        ) : (
                          '없음'
                        )}
                      </dd>
                    </div>
                  </dl>
                  {autopilotStatus.report.summaryMessage && (
                    <p
                      className="sv2-status-note info sv2-pb-summary-msg"
                      data-testid="playbook-autopilot-summary-msg"
                    >
                      {autopilotStatus.report.summaryMessage}
                    </p>
                  )}
                </>
              ) : (
                <p className="sv2-muted" data-testid="playbook-autopilot-empty-msg">
                  {autopilotStatus?.state === 'error'
                    ? `리포트 파일을 검증하지 못했습니다 (${autopilotStatus.reason ?? 'INVALID_REPORT'}).`
                    : '기본 리포트 경로에서 주간 자동화 실행 기록이 아직 감지되지 않았습니다.'}
                </p>
              )}

              <p className="sv2-pb-footnote">
                안내: <code>--report-path</code>로 커스텀 경로를 지정하거나 <code>STOCK_DB</code>로 기본 <code>.local</code>과 다른 DB 경로를 사용하는 경우 기본 경로 리포트가 자동 감지되지 않을 수 있습니다.
              </p>
            </article>

            {/* 카드 2: 실전 모의 체결 피드백 */}
            <article
              className="sv2-pb-feedback-card"
              data-testid="playbook-paper-feedback-card"
            >
              <div className="sv2-pb-feedback-head">
                <h4>실전 모의 체결 피드백 (/paper)</h4>
                {paperFeedback && (
                  <Badge
                    tone={
                      paperFeedback.state === 'ok'
                        ? 'teal'
                        : paperFeedback.state === 'error'
                          ? 'amber'
                          : 'neutral'
                    }
                  >
                    {paperFeedback.state === 'ok'
                      ? `계정 ${paperFeedback.accountCount}개 중 최신 기준`
                      : paperFeedback.state === 'error'
                        ? '조회 오류'
                        : '체결 기록 없음'}
                  </Badge>
                )}
              </div>

              {sectionErrors.paperFeedback ? (
                <div
                  className="sv2-status-note warn sv2-error-row"
                  role="alert"
                  data-testid="playbook-paper-feedback-error"
                >
                  <span>/paper 체결 피드백 조회 실패: {sectionErrors.paperFeedback}</span>
                  <button
                    type="button"
                    className="button secondary sv2-pb-btn"
                    onClick={() => onLoadLiveFeedback?.()}
                    disabled={feedbackLoading}
                  >
                    다시 시도
                  </button>
                </div>
              ) : feedbackLoading && !paperFeedback ? (
                <p className="sv2-muted" role="status">
                  /paper 자율 모의매매 체결 기록을 집계하고 있습니다.
                </p>
              ) : paperFeedback?.state === 'error' ? (
                <div
                  className="sv2-status-note warn sv2-error-row"
                  role="alert"
                  data-testid="playbook-paper-feedback-state-error"
                >
                  <span>
                    /paper 원장을 안전하게 읽지 못했습니다 (사유:{' '}
                    <code>{paperFeedback.reason ?? 'DB_READ_ERROR'}</code>).
                  </span>
                  <button
                    type="button"
                    className="button secondary sv2-pb-btn"
                    onClick={() => onLoadLiveFeedback?.()}
                    disabled={feedbackLoading}
                  >
                    다시 시도
                  </button>
                </div>
              ) : paperFeedback?.state === 'ok' && paperFeedback.summary ? (
                <>
                  <dl className="sv2-pb-feedback-dl">
                    <div>
                      <dt>관측일 (완전 / 부분)</dt>
                      <dd className="number">
                        완전 {paperFeedback.summary.completeDays}일 / 부분{' '}
                        {paperFeedback.summary.partialDays}일 (총 {paperFeedback.summary.daysObserved}일)
                      </dd>
                    </div>
                    <div>
                      <dt>주문 체결률</dt>
                      <dd className="number">
                        {paperFeedback.summary.filledOrdersCount} /{' '}
                        {paperFeedback.summary.matchedOrdersCount}건 (수량{' '}
                        {formatFeedbackRatioPct(paperFeedback.summary.qtyFillRate, 1)})
                      </dd>
                    </div>
                    <div>
                      <dt>지정가 대비 괴리 (bps · paper_audit 유일 일치)</dt>
                      <dd className="number">
                        {paperFeedback.summary.avgLimitDeviationBps !== null
                          ? `${formatFeedbackBps(paperFeedback.summary.avgLimitDeviationBps)} (표본 ${paperFeedback.summary.limitDeviationSampleCount}건)`
                          : '측정 표본 없음'}
                      </dd>
                    </div>
                    <div>
                      <dt>완전일 관측 손익 · 종가 낙폭</dt>
                      <dd className="number">
                        {formatFeedbackWon(paperFeedback.summary.observedDailyPnlSum, true)} · 낙폭{' '}
                        {paperFeedback.summary.observedPeakToTroughDrawdownPct !== null
                          ? `${paperFeedback.summary.observedPeakToTroughDrawdownPct.toFixed(2)}%`
                          : '—'}
                      </dd>
                    </div>
                    <div>
                      <dt>손실잠금 일수 · 보유 포지션</dt>
                      <dd className="number">
                        잠금 {paperFeedback.summary.lossLatchTriggeredDays}일 · 보유{' '}
                        {paperFeedback.summary.currentPositionsCount}종목
                      </dd>
                    </div>
                    <div>
                      <dt>스튜디오 후보 브리지</dt>
                      <dd className="number">
                        후보 {paperFeedback.summary.studioBridgedCandidatesCount}건 · 근거 종목{' '}
                        {paperFeedback.summary.studioEvidenceSymbolsCount}개
                      </dd>
                    </div>
                  </dl>

                  <p className="sv2-pb-footnote">
                    완전 마감일 종가 기반 집계 (입출금 미조정 · isCashFlowAdjusted: false)
                  </p>

                  <div
                    className="sv2-status-note info"
                    data-testid="playbook-slippage-honest-notice"
                  >
                    {paperFeedback.summary.slippageStatus !== 'UNAVAILABLE_NO_DECISION_REF_PRICE' &&
                    paperFeedback.summary.realizedSlippageBps !== null
                      ? `터치 호가 기준 실현 슬리피지(양수=불리): ${formatFeedbackBps(paperFeedback.summary.realizedSlippageBps)} · 중간가(Mid) 기준 B군 반스프레드 비교(충격항 미포함): ${paperFeedback.summary.bGroupFrictionComparisonBps !== null ? formatFeedbackBps(paperFeedback.summary.bGroupFrictionComparisonBps) : '중간가 미기록'}${paperFeedback.summary.slippageStatus === 'PARTIALLY_MEASURED' ? ' (일부 구형·비터치 주문 제외 부분 측정)' : ' (추정 수수료·매도세 별도)'}`
                      : '신호 기준가 대비 슬리피지·B군 마찰 비교: 미측정(원천 결정가 미기록)'}
                  </div>

                  {paperFeedback.recentSessions.length > 0 && (
                    <div className="sv2-table-scroll">
                      <table className="sv2-table sv2-pb-bench-table" data-testid="playbook-paper-sessions-table">
                        <caption>
                          최근 {paperFeedback.recentSessions.length}일 /paper 마감 요약 (최대 14일 집계)
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col">일자</th>
                            <th scope="col">완전성</th>
                            <th scope="col" className="number">주문/체결</th>
                            <th scope="col" className="number">관측 손익</th>
                          </tr>
                        </thead>
                        <tbody>
                          {paperFeedback.recentSessions.map(sess => (
                            <tr key={sess.day}>
                              <td><code>{sess.day}</code></td>
                              <td>{sess.completeness === 'complete' ? '완전' : '부분'}</td>
                              <td className="number">
                                {sess.ordersCount}건 ({sess.filledBuyCount + sess.filledSellCount}체결)
                              </td>
                              <td className="number">
                                {sess.completeness === 'complete' ? (
                                  formatFeedbackWon(sess.pnlAmount, true)
                                ) : (
                                  <>
                                    {formatFeedbackWon(sess.pnlAmount, true)}{' '}
                                    <span className="sv2-pb-partial-tag">(부분·집계 제외)</span>
                                  </>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              ) : (
                <div className="sv2-pb-empty-feedback" data-testid="playbook-paper-feedback-empty">
                  <p className="sv2-muted">
                    /paper 자율 모의매매 체결 기록 없음 — 평일 장중 /paper shadow 무주문 리허설 실행 후 자동 집계됩니다
                  </p>
                  <Link
                    to="/paper"
                    className="button secondary sv2-pb-btn"
                    data-testid="playbook-go-paper-link"
                  >
                    /paper 모의매매로 이동
                    <ArrowRight size={14} aria-hidden="true" />
                  </Link>
                </div>
              )}
            </article>
          </div>

          {/* 카드 3: 현재 저장소 기준 정기 자동화 사전 점검 CLI 안내 (scripts/research-autopilot.ts) */}
          <div className="sv2-pb-sync-block" data-testid="playbook-autopilot-check-card">
            <div className="sv2-pb-feedback-head">
              <h4>
                <Database size={14} className="sv2-icon-teal" aria-hidden="true" />
                정기 자동화 사전 점검 · 주간 실행 CLI 안내 (Plane R + Plane A 전용 · 주문 0건)
              </h4>
              <Badge tone="teal">주문 0건 · 쓰기 경계 준수</Badge>
            </div>
            <p className="sv2-muted">
              실측 일봉 252일(연구)·756일(승격) 충족 여부와 주간 자동화 준비 상태를 아래 CLI로 즉시 점검하거나 실행할 수 있습니다.
            </p>
            {copyFallbackMessage && (
              <div className="sv2-status-note info" role="status">
                {copyFallbackMessage}
              </div>
            )}
            <div className="sv2-pb-cli-list">
              {AUTOPILOT_CLI_PRESETS.slice(0, 2).map(preset => {
                const livePresetId = `live-${preset.id}`;
                const copied = copiedPresetId === livePresetId;
                return (
                  <article key={livePresetId} className="sv2-pb-cli-card">
                    <div className="sv2-pb-cli-head">
                      <div>
                        <strong>{preset.title}</strong>
                        <p className="sv2-muted">{preset.description}</p>
                      </div>
                      <button
                        type="button"
                        className="button secondary sv2-pb-btn"
                        data-testid={`playbook-copy-${livePresetId}`}
                        onClick={() => void handleCopyCommand(livePresetId, preset.command)}
                      >
                        {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                        {copied ? '복사됨' : '명령 복사'}
                      </button>
                    </div>
                    <div className="sv2-code-scroll">
                      <pre className="sv2-pb-cli-code"><code>{preset.command}</code></pre>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </div>
      </details>
    </section>
  );
}

/** 나머지 6개 탭 상단(탭 바 아래)에 표시되는 콤팩트 1줄 작업 진행과정 리본. */
export function PlaybookMiniBar({
  overview,
  datasets,
  rsiRuns,
  arenaSessions,
  onOpenOverviewGuide,
}: PlaybookMiniBarProps) {
  const progress = computePlaybookLiveProgress({ overview, datasets, rsiRuns, arenaSessions });

  return (
    <div
      className="sv2-playbook-mini-bar sv2-research-scope"
      data-testid="playbook-mini-bar"
      role="region"
      aria-label="작업 진행과정 요약 리본"
    >
      <div className="sv2-pb-mini-summary">
        <Badge tone={progress.completedCount === 5 ? 'teal' : 'neutral'}>
          진도 {progress.completedCount}/{progress.totalCount}
        </Badge>
        <span className="sv2-pb-mini-text">{progress.summaryLine}</span>
        {!progress.observedReadiness.readyForResearch && (
          <Badge tone="amber">관측 일봉 {progress.observedReadiness.tradingDays}/252일</Badge>
        )}
      </div>
      <button
        type="button"
        className="button secondary sv2-pb-mini-btn"
        onClick={onOpenOverviewGuide}
      >
        작업 과정·수동 가이드 보기
        <ArrowRight size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
