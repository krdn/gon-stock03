/**
 * 쉬운 전략(`/strategies-easy`) 오른쪽 슬라이드 상세 패널 (Slide-over Drawer).
 * - 3단 구성:
 *   1) 언제 사고·언제 파는지 3줄 일상 한국어 번역
 *   2) 최근 매수·매도 이유 타임라인 (전략 평가 이력 + `/api/research/paper-feedback`)
 *   3) 접힘 영역 (`전문가 수치 보기`) — 기본 접힘 `<details>`, 원데이터 + `TradeInlineTooltip`,
 *      하단에 전문가 스튜디오(`/strategies?tab=...`) 직행 링크 버튼 배치
 * - `Escape` 닫기, 배경 클릭 닫기, 포커스 관리, `role="dialog"`, `aria-modal="true"` 지원.
 */
import { useEffect, useId, useRef, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  ChevronDown,
  Clock,
  Info,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import type { StrategyEnvironment } from '../../pages/research-rule-form';
import { TradeInlineTooltip } from '../TradeInlineTooltip';
import { confirmedAt } from '../ui';
import type {
  BalancedScoreResult,
  PrincipalSimulationSummary,
} from './easy-strategy-model';
import {
  EASY_EXPERT_GLOSSARY,
  type EasyThreeLineExplanation,
  type EasyTimelineEntry,
} from './easy-strategy-translator';

/** 슬라이드 패널에 표시할 통합 대상 모델. */
export interface EasyDrawerTarget {
  readonly id: string;
  readonly kind: 'my' | 'preset' | 'candidate';
  readonly title: string;
  readonly subtitle: string;
  readonly styleLabel: string;
  readonly badgeLabel?: string;
  readonly scoreResult: BalancedScoreResult | null;
  readonly simulation: PrincipalSimulationSummary | null;
  readonly threeLines: EasyThreeLineExplanation;
  readonly timeline: readonly EasyTimelineEntry[];
  readonly expertMetrics?: {
    readonly totalReturnPct: number | null;
    readonly maxDrawdownPct: number | null;
    readonly sharpe: number | null;
    readonly dsr: number | null;
    readonly psr: number | null;
    readonly wfoPositiveRatio: number | null;
    readonly winRate: number | null;
    readonly profitFactor: number | null;
    readonly roundTrips: number | null;
    readonly hardGatesPassed: boolean | null;
    readonly guardrailsCount: number;
  };
}

function formatMetricPct(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '표본 없음';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

function formatMetricRatioPct(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '표본 없음';
  return `${(value * 100).toFixed(1)}%`;
}

function formatMetricNumber(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '표본 없음';
  return value.toFixed(digits);
}

const DRAWER_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

function getVisibleDrawerFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE_SELECTOR)).filter(
    el => el.getClientRects().length > 0 && !el.hasAttribute('aria-hidden'),
  );
}

export function EasyStrategyDrawer({
  target,
  environment,
  onClose,
  fallbackFocusRef,
}: {
  target: EasyDrawerTarget | null;
  environment: StrategyEnvironment;
  onClose: () => void;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
}) {
  const titleId = useId();
  const drawerRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const fallbackRef = useRef(fallbackFocusRef);
  onCloseRef.current = onClose;
  fallbackRef.current = fallbackFocusRef;

  const targetId = target?.id ?? null;

  useEffect(() => {
    if (!targetId) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    closeButtonRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key === 'Tab' && drawerRef.current) {
        const focusables = getVisibleDrawerFocusables(drawerRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !drawerRef.current.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !drawerRef.current.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      const prev = previousFocusRef.current;
      const canRestore = Boolean(
        prev &&
          prev.isConnected &&
          !('disabled' in prev && (prev as HTMLButtonElement).disabled) &&
          prev.getAttribute('aria-disabled') !== 'true' &&
          prev.getClientRects().length > 0,
      );
      if (canRestore && prev) {
        prev.focus();
      } else if (fallbackRef.current?.current?.isConnected) {
        fallbackRef.current.current.focus();
      } else {
        document.getElementById('main')?.focus();
      }
    };
  }, [targetId]);

  if (!target) return null;

  const envQuery = `environment=${encodeURIComponent(environment)}`;
  const metrics = target.expertMetrics;
  const hasAnyExpertMetric = Boolean(
    metrics &&
      (metrics.totalReturnPct !== null ||
        metrics.maxDrawdownPct !== null ||
        metrics.sharpe !== null ||
        metrics.dsr !== null ||
        metrics.psr !== null),
  );

  return (
    <div
      className="easy-drawer-backdrop"
      data-testid="easy-drawer-backdrop"
      onClick={event => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <aside
        ref={drawerRef}
        className="easy-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="easy-strategy-drawer"
      >
        <header className="easy-drawer-head">
          <div>
            <div className="easy-drawer-badges">
              <span className="easy-pill neutral">{target.styleLabel}</span>
              {target.badgeLabel && <span className="easy-pill teal">{target.badgeLabel}</span>}
              {target.scoreResult && (
                <span className={`easy-traffic-chip ${target.scoreResult.light}`}>
                  <span className="easy-traffic-dot" aria-hidden="true" />
                  {target.scoreResult.lightLabel}
                  {target.scoreResult.score !== null && ` · ${target.scoreResult.score}점`}
                </span>
              )}
            </div>
            <h2 id={titleId}>{target.title}</h2>
            <p className="easy-drawer-sub">{target.subtitle}</p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button easy-drawer-close"
            aria-label="상세 패널 닫기"
            data-testid="easy-drawer-close"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </header>

        <div className="easy-drawer-body">
          {target.simulation && (
            <div className="easy-drawer-sim-box">
              <strong>원금 기준 쉬운 환산</strong>
              <p>{target.simulation.sentence}</p>
            </div>
          )}

          {/* 1단: 언제 사고·언제 파는지 3줄 번역 */}
          <section className="easy-drawer-section" aria-label="언제 사고 언제 파는지 3줄 번역">
            <div className="easy-section-mini-head">
              <Sparkles size={15} aria-hidden="true" />
              <h3>언제 사고·언제 파는지 3줄 번역</h3>
            </div>
            <ol className="easy-three-lines">
              <li>
                <span className="easy-step-tag">1 · 핵심 아이디어</span>
                <p>{target.threeLines.coreIdea}</p>
              </li>
              <li>
                <span className="easy-step-tag buy">2 · 매수 조건</span>
                <p>{target.threeLines.buyCondition}</p>
              </li>
              <li>
                <span className="easy-step-tag sell">3 · 매도·안전장치</span>
                <p>{target.threeLines.sellAndSafety}</p>
              </li>
            </ol>
            <p className="easy-caution-note">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>주의할 장세: {target.threeLines.caution}</span>
            </p>
          </section>

          {/* 2단: 최근 매수·매도 이유 타임라인 */}
          <section className="easy-drawer-section" aria-label="최근 매수 매도 이유 타임라인">
            <div className="easy-section-mini-head">
              <Clock size={15} aria-hidden="true" />
              <h3>최근 매수·매도 이유 타임라인</h3>
            </div>
            {target.timeline.length === 0 ? (
              <div className="easy-timeline-empty" data-testid="easy-timeline-empty">
                <Info size={16} aria-hidden="true" />
                <div>
                  <strong>아직 이 전략의 개별 매매·평가 기록이 없습니다</strong>
                  <p>
                    이 전략이 모의 환경에서 직접 신호를 점검하면 해당 전략 고유의 판단 이유와
                    시각만 이곳에 시간순으로 표시됩니다.
                  </p>
                </div>
              </div>
            ) : (
              <ul className="easy-timeline-list" data-testid="easy-timeline-list">
                {target.timeline.map(entry => (
                  <li key={entry.id} className="easy-timeline-item">
                    <div className="easy-timeline-top">
                      <span className={`easy-pill ${entry.badgeTone}`}>{entry.badgeLabel}</span>
                      <span className="easy-timeline-time">
                        {entry.timestamp.includes('T')
                          ? confirmedAt(entry.timestamp)
                          : entry.timestamp}
                      </span>
                    </div>
                    <strong>{entry.headline}</strong>
                    <p>{entry.detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* 3단: 접힘 영역 (전문가 수치 보기) */}
          <section className="easy-drawer-section">
            <details className="easy-expert-details" data-testid="easy-expert-details">
              <summary>
                <span>전문가 수치 보기</span>
                <small>원본 지표 · 통계 신뢰도 · 스튜디오 직행</small>
                <ChevronDown size={16} className="easy-chevron" aria-hidden="true" />
              </summary>

              <div className="easy-expert-body">
                {hasAnyExpertMetric && metrics ? (
                  <>
                    <div className="easy-expert-badges">
                      <span
                        className={`easy-pill ${metrics.hardGatesPassed === true ? 'good' : metrics.hardGatesPassed === false ? 'danger' : 'neutral'}`}
                      >
                        {metrics.hardGatesPassed === true
                          ? '안전 검증 통과'
                          : metrics.hardGatesPassed === false
                            ? '안전 검증 미통과'
                            : '검증 정보 대기'}
                      </span>
                      <span className="easy-pill neutral">
                        안전장치(가드레일) {metrics.guardrailsCount}개
                        <TradeInlineTooltip
                          label={EASY_EXPERT_GLOSSARY.guardrails.label}
                          title={EASY_EXPERT_GLOSSARY.guardrails.title}
                          content={EASY_EXPERT_GLOSSARY.guardrails.content}
                        />
                      </span>
                    </div>

                    <dl className="easy-expert-grid">
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.totalReturnPct.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.totalReturnPct.label}
                            title={EASY_EXPERT_GLOSSARY.totalReturnPct.title}
                            content={EASY_EXPERT_GLOSSARY.totalReturnPct.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricPct(metrics.totalReturnPct)}</dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.maxDrawdown.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.maxDrawdown.label}
                            title={EASY_EXPERT_GLOSSARY.maxDrawdown.title}
                            content={EASY_EXPERT_GLOSSARY.maxDrawdown.content}
                          />
                        </dt>
                        <dd className="number">
                          {metrics.maxDrawdownPct !== null
                            ? `-${metrics.maxDrawdownPct.toFixed(2)}%`
                            : '표본 없음'}
                        </dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.sharpe.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.sharpe.label}
                            title={EASY_EXPERT_GLOSSARY.sharpe.title}
                            content={EASY_EXPERT_GLOSSARY.sharpe.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricNumber(metrics.sharpe)}</dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.dsr.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.dsr.label}
                            title={EASY_EXPERT_GLOSSARY.dsr.title}
                            content={EASY_EXPERT_GLOSSARY.dsr.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricRatioPct(metrics.dsr)}</dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.psr.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.psr.label}
                            title={EASY_EXPERT_GLOSSARY.psr.title}
                            content={EASY_EXPERT_GLOSSARY.psr.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricRatioPct(metrics.psr)}</dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.wfo.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.wfo.label}
                            title={EASY_EXPERT_GLOSSARY.wfo.title}
                            content={EASY_EXPERT_GLOSSARY.wfo.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricRatioPct(metrics.wfoPositiveRatio)}</dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.winRate.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.winRate.label}
                            title={EASY_EXPERT_GLOSSARY.winRate.title}
                            content={EASY_EXPERT_GLOSSARY.winRate.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricRatioPct(metrics.winRate)}</dd>
                      </div>
                      <div>
                        <dt>
                          {EASY_EXPERT_GLOSSARY.profitFactor.label}
                          <TradeInlineTooltip
                            label={EASY_EXPERT_GLOSSARY.profitFactor.label}
                            title={EASY_EXPERT_GLOSSARY.profitFactor.title}
                            content={EASY_EXPERT_GLOSSARY.profitFactor.content}
                          />
                        </dt>
                        <dd className="number">{formatMetricNumber(metrics.profitFactor)}</dd>
                      </div>
                    </dl>
                  </>
                ) : (
                  <p className="easy-expert-empty">
                    이 항목에는 연결된 연구실 원시 백테스트 지표가 아직 없습니다. 전문가
                    스튜디오나 백테스트 화면에서 과거 데이터 검증을 직접 실행할 수 있습니다.
                  </p>
                )}

                <div className="easy-expert-links" aria-label="전문가 스튜디오 탭 바로가기">
                  <Link
                    className="button secondary small-button"
                    to={`/strategies?tab=operations&${envQuery}`}
                  >
                    운영 전략 탭 <ArrowUpRight size={13} aria-hidden="true" />
                  </Link>
                  <Link
                    className="button secondary small-button"
                    to={`/strategies?tab=validation&${envQuery}`}
                  >
                    검증 랩 탭 <ArrowUpRight size={13} aria-hidden="true" />
                  </Link>
                  <Link
                    className="button secondary small-button"
                    to={`/strategies?tab=genomes&${envQuery}`}
                  >
                    게놈 빌더 탭 <ArrowUpRight size={13} aria-hidden="true" />
                  </Link>
                  <Link
                    className="button secondary small-button"
                    to={`/strategies?tab=arena&${envQuery}`}
                  >
                    아레나·승격 탭 <ArrowUpRight size={13} aria-hidden="true" />
                  </Link>
                </div>
              </div>
            </details>
          </section>
        </div>
      </aside>
    </div>
  );
}
