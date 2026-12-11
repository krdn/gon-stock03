import './AnalystChartWorkbench.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Clock,
  Maximize2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import {
  buildPaperDailyAnalystChart,
  buildPaperIntradayAnalystChart,
} from '../../../shared/analyst-chart/builder';
import type {
  AnalystChartTimeframe,
  ChartSymbolResponse,
  SingleSymbolAnalystChartModel,
} from '../../../shared/analyst-chart/contract';
import { compactDateToBusinessDay } from '../../../shared/analyst-chart/indicators';
import type { KisIntraday } from '../../../shared/model';
import type {
  PaperAutopilotCandidate,
  PaperAutopilotPolicy,
  PaperAutopilotPositionState,
} from '../../../shared/paper-autopilot';
import { AnalystChartCanvas } from './AnalystChartCanvas';
import { AnalystChartModal } from './AnalystChartModal';

export interface DailyChartMeta {
  source: 'daily_run' | 'morning_daily_bars' | 'none';
  asOfDate: string | null;
  barScope: 'prior_confirmed' | 'confirmed_latest' | 'none';
  includesSessionDate: boolean;
  signalBookAligned: boolean;
  barCount: number;
  truncated: boolean;
  unadjustedSplitWarning: boolean;
  reason?: 'not_collected' | 'conflict';
}

export interface AnalystChartWorkbenchProps {
  model: SingleSymbolAnalystChartModel;
  timeframe: AnalystChartTimeframe;
  onSelectTimeframe?: (next: AnalystChartTimeframe) => void;
  dailyMeta: DailyChartMeta | null;
  dailyLoading: boolean;
  dailyError: string | null;
  onRetryDaily?: () => void;
  intradayLoading: boolean;
  intradayError: string | null;
  intradayCooldownActive: boolean;
  onRetryIntraday?: () => void;
  candidate: PaperAutopilotCandidate | null;
  position: PaperAutopilotPositionState | null;
  compact?: boolean;
  showTimeframeTabs?: boolean;
  showRefreshButton?: boolean;
  modeBadgeText?: string;
  subtitleNote?: string;
  hidePaperMeta?: boolean;
  /** 외부(거래 내역 행 클릭 등)에서 특정 단계·시점으로 차트 초점을 이동시키는 요청. */
  externalFocus?: { step: number | null; time?: string; nonce: number } | null;
  /** 말풍선 또는 브리핑 카드 선택 시 상위에 알리는 콜백. */
  onStepSelect?: (step: number, time?: string) => void;
  /** 백테스트 등 전용 진단 지표 라벨/값 목록(미지정 시 기본 포지션 손익비 지표 사용). */
  diagnosisMetrics?: ReadonlyArray<{ label: string; value: string }>;
}

const STEP_NUMERALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'] as const;

function stepNumeral(step: number): string {
  return STEP_NUMERALS[step - 1] ?? `${step}.`;
}

function formatWonOrDash(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '미확인';
  return `${Math.round(val).toLocaleString('ko-KR')}원`;
}

function formatSignedPctOrDash(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '미확인';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

/**
 * 애널리스트형 통합 차트 워크벤치 본체 (`lightweight-charts@5.4.0` 동적 청크).
 * - 상단 메타·시간축 전환·전체화면 확대·현재 위치/손익비 진단 스트립
 * - 좌측 캔들·지표·체결마커·오버레이 차트 + Apache-2.0 NOTICE 고지
 * - 우측 단계별 브리핑 카드 및 말풍선 양방향 하이라이트 연동
 */
export function AnalystChartWorkbench({
  model,
  timeframe,
  onSelectTimeframe,
  dailyMeta,
  dailyLoading,
  dailyError,
  onRetryDaily,
  intradayLoading,
  intradayError,
  intradayCooldownActive,
  onRetryIntraday,
  candidate,
  position,
  compact = false,
  showTimeframeTabs = true,
  showRefreshButton = true,
  modeBadgeText,
  subtitleNote,
  hidePaperMeta = false,
  externalFocus = null,
  onStepSelect,
  diagnosisMetrics,
}: AnalystChartWorkbenchProps) {
  const [selectedStep, setSelectedStep] = useState<number | null>(
    model.briefingSteps[0]?.step ?? 1,
  );
  const [hoveredStep, setHoveredStep] = useState<number | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    step: number;
    time?: string;
    nonce: number;
  } | null>(null);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  const fullscreenTriggerRef = useRef<HTMLButtonElement>(null);
  const handledExternalNonceRef = useRef(0);
  const activeStep = hoveredStep ?? selectedStep;

  const diag = model.positionDiagnosis;

  useEffect(() => {
    setSelectedStep(model.briefingSteps[0]?.step ?? 1);
  }, [model]);

  useEffect(() => {
    if (!externalFocus || externalFocus.nonce <= 0) return;
    if (externalFocus.nonce === handledExternalNonceRef.current) return;
    handledExternalNonceRef.current = externalFocus.nonce;
    setSelectedStep(externalFocus.step);
    if (externalFocus.time) {
      setFocusRequest(prev => ({
        step: externalFocus.step ?? 1,
        time: externalFocus.time,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    }
  }, [externalFocus]);

  const handleSelectStep = (step: number, time?: string) => {
    setSelectedStep(step);
    setFocusRequest(prev => ({
      step,
      time,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    onStepSelect?.(step, time);
  };

  const scopeBadgeText = useMemo(() => {
    if (modeBadgeText) return modeBadgeText;
    if (timeframe === 'intraday') return '장중 체결 분봉 (당일)';
    if (!dailyMeta || dailyMeta.barScope === 'none') return '미수집 · 대기';
    return dailyMeta.barScope === 'confirmed_latest'
      ? '장후 당일 확정봉 포함'
      : '직전 거래일 확정봉 기준';
  }, [modeBadgeText, timeframe, dailyMeta]);

  const votesSummary = useMemo(() => {
    if (!candidate) return null;
    const v = candidate.votes;
    return `추세 ${v.trend > 0 ? '+1' : v.trend} · 스퀴즈 ${v.squeeze > 0 ? '+1' : v.squeeze} · 회귀 ${v.meanReversion > 0 ? '+1' : v.meanReversion} · 돌파 ${v.breakout > 0 ? '+1' : v.breakout} · 스튜디오 ${v.studio > 0 ? '+1' : v.studio} (합산 ${v.totalScore > 0 ? `+${v.totalScore}` : v.totalScore}점)`;
  }, [candidate]);

  const renderBriefingCards = () => (
    <div
      className="ac-briefing-panel"
      role="region"
      aria-label="애널리스트 단계별 해설 브리핑"
      data-testid="analyst-briefing-panel"
    >
      <div className="ac-briefing-head">
        <h4>애널리스트 단계별 브리핑</h4>
        <span className="ac-briefing-sub">말풍선·카드 클릭 시 차트 구간 하이라이트 연동</span>
      </div>

      {model.briefingSteps.length === 0 ? (
        <div className="ac-briefing-empty">
          차트 봉이 수집되면 전략 맥락·진입/체결·손익비 3단계 해설이 표시됩니다.
        </div>
      ) : (
        <div className="ac-briefing-list">
          {model.briefingSteps.map(step => {
            const isActive = activeStep === step.step;
            return (
              <button
                key={step.step}
                type="button"
                className={`ac-briefing-card tone-${step.tone}${isActive ? ' is-active' : ''}`}
                data-testid={`analyst-briefing-step-${step.step}`}
                aria-pressed={isActive}
                onClick={() => handleSelectStep(step.step, step.targetTime)}
                onMouseEnter={() => setHoveredStep(step.step)}
                onMouseLeave={() => setHoveredStep(null)}
              >
                <div className="ac-briefing-card-top">
                  <span className="ac-step-num">{stepNumeral(step.step)}</span>
                  <strong className="ac-step-title">{step.title}</strong>
                  {step.metricBadge && (
                    <span className="ac-step-metric">{step.metricBadge}</span>
                  )}
                </div>
                <p className="ac-step-summary">{step.summary}</p>
              </button>
            );
          })}
        </div>
      )}

      {votesSummary && (
        <div className="ac-votes-box" data-testid="analyst-votes-summary">
          <span className="ac-votes-label">SignalBook 5대 투표</span>
          <span className="ac-votes-value">{votesSummary}</span>
        </div>
      )}

      {model.callouts.length > 0 && (
        <ul
          className="ac-callouts-mirror"
          aria-label="차트 주석 목록"
          data-testid="analyst-callouts-mirror"
        >
          {model.callouts.map(c => (
            <li
              key={c.id}
              className={activeStep === c.step ? 'is-active' : undefined}
              data-callout-step={c.step}
            >
              <strong>{c.shortLabel}</strong> ({c.time}) — {c.headline}
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  return (
    <div
      className={`ac-workbench${compact ? ' is-compact' : ''}`}
      data-testid="analyst-chart-workbench"
    >
      {/* 1. 상단 종목 타이틀 · 메타 배지 · 시간축 탭 · 전체화면 확대 */}
      <header className="ac-header">
        <div className="ac-title-group">
          <div className="ac-title-row">
            <BarChart3 size={17} aria-hidden="true" />
            <h3 data-testid="analyst-chart-symbol-title">
              {model.name} <span className="ac-code-chip">{model.code}</span>
            </h3>
            <span className="ac-pill tone-teal">{diag.stageLabel}</span>
            {position && (
              <span className="ac-pill tone-neutral">
                보유 {position.qty.toLocaleString('ko-KR')}주
              </span>
            )}
          </div>
          <div className="ac-meta-row" data-testid="analyst-chart-meta">
            <span className="ac-meta-badge">{scopeBadgeText}</span>
            {!hidePaperMeta && timeframe === 'daily' && (
              <span className="ac-meta-badge">raw 미보정 일봉</span>
            )}
            {timeframe === 'daily' && dailyMeta?.asOfDate && (
              <span className="ac-meta-badge">
                기준일 {compactDateToBusinessDay(dailyMeta.asOfDate)} ({dailyMeta.barCount}봉)
              </span>
            )}
            {!hidePaperMeta && timeframe === 'daily' && dailyMeta && dailyMeta.barCount > 0 && (
              <span
                className={`ac-meta-badge ${dailyMeta.signalBookAligned ? 'is-ok' : 'is-warn'}`}
              >
                {dailyMeta.signalBookAligned ? 'SignalBook 기준 정합' : 'SignalBook 시차 확인'}
              </span>
            )}
            {subtitleNote && <span className="ac-meta-badge">{subtitleNote}</span>}
          </div>
        </div>

        <div className="ac-controls">
          {showTimeframeTabs && (
            <div className="ac-tablist" role="tablist" aria-label="차트 시간축 선택">
              <button
                type="button"
                role="tab"
                aria-selected={timeframe === 'daily'}
                className={`ac-tab-btn${timeframe === 'daily' ? ' is-active' : ''}`}
                data-testid="analyst-tab-daily"
                onClick={() => onSelectTimeframe?.('daily')}
              >
                일봉
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={timeframe === 'intraday'}
                className={`ac-tab-btn${timeframe === 'intraday' ? ' is-active' : ''}`}
                data-testid="analyst-tab-intraday"
                onClick={() => onSelectTimeframe?.('intraday')}
              >
                <Clock size={14} aria-hidden="true" />
                장중 분봉
              </button>
            </div>
          )}

          {showRefreshButton && (
            <button
              type="button"
              className="button secondary small-button ac-icon-btn"
              aria-label={timeframe === 'daily' ? '일봉 다시 불러오기' : '장중 분봉 다시 조회'}
              disabled={
                timeframe === 'daily'
                  ? dailyLoading
                  : intradayLoading || intradayCooldownActive
              }
              onClick={timeframe === 'daily' ? () => onRetryDaily?.() : () => onRetryIntraday?.()}
              data-testid="analyst-refresh-btn"
            >
              <RefreshCw size={14} aria-hidden="true" />
              {timeframe === 'intraday' && intradayCooldownActive ? '대기(3초)' : '새로고침'}
            </button>
          )}

          <button
            ref={fullscreenTriggerRef}
            type="button"
            className="button secondary small-button ac-icon-btn"
            aria-label="차트 전체화면 확대"
            onClick={() => setFullscreenOpen(true)}
            data-testid="analyst-fullscreen-btn"
          >
            <Maximize2 size={14} aria-hidden="true" />
            전체화면 확대
          </button>
        </div>
      </header>

      {/* 2. 상단 현재 위치 · 손익비 진단 스트립 */}
      <section
        className="ac-diagnosis-strip"
        role="region"
        aria-label="현재 위치 및 손익비 진단"
        data-testid="analyst-position-diagnosis"
      >
        <div className="ac-diag-headline">
          <ShieldCheck size={15} aria-hidden="true" />
          <strong>{diag.headline}</strong>
          <div className="ac-strategy-tags">
            {diag.strategyTags.map(tag => (
              <span key={tag} className="ac-strategy-tag">
                {tag}
              </span>
            ))}
          </div>
        </div>
        <dl className="ac-diag-metrics">
          {diagnosisMetrics && diagnosisMetrics.length > 0 ? (
            diagnosisMetrics.map(item => (
              <div key={item.label}>
                <dt>{item.label}</dt>
                <dd>{item.value}</dd>
              </div>
            ))
          ) : (
            <>
              <div>
                <dt>현재/기준가</dt>
                <dd>{formatWonOrDash(diag.currentPrice)}</dd>
              </div>
              <div>
                <dt>진입가 거리</dt>
                <dd>
                  {formatWonOrDash(diag.entryTriggerPrice)} ({formatSignedPctOrDash(diag.distanceToEntryPct)})
                </dd>
              </div>
              <div>
                <dt>유효 손절 거리</dt>
                <dd>
                  {formatWonOrDash(diag.effectiveStopPrice)} ({formatSignedPctOrDash(diag.distanceToStopPct)})
                </dd>
              </div>
              <div>
                <dt>익절 목표 여력</dt>
                <dd>
                  {formatWonOrDash(diag.takeProfitPrice)} ({formatSignedPctOrDash(diag.distanceToTakeProfitPct)})
                </dd>
              </div>
              <div>
                <dt>예상 손익비</dt>
                <dd>
                  {diag.riskRewardRatio !== null ? `1 : ${diag.riskRewardRatio.toFixed(2)}` : '미산출'}
                </dd>
              </div>
            </>
          )}
        </dl>
      </section>

      {/* 3. 미보정 경고 · 격리 오류 · 빈 데이터 안내 배너 */}
      {timeframe === 'daily' && dailyMeta?.unadjustedSplitWarning && (
        <div className="ac-banner tone-info" role="note" data-testid="analyst-split-warning">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            장기 시계열({dailyMeta.barCount}봉 · 원시 raw 미보정) 표시 중 — 액면분할·무상증자 시 과거 봉에 단차가 보일 수 있습니다.
          </span>
        </div>
      )}

      {timeframe === 'daily' && dailyError && (
        <div className="ac-banner tone-danger" role="alert" data-testid="analyst-daily-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{dailyError}</span>
        </div>
      )}

      {timeframe === 'daily' && dailyMeta?.reason === 'conflict' && (
        <div className="ac-banner tone-danger" role="alert" data-testid="analyst-daily-conflict">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            동일 거래일에 서로 다른 OHLCV 시세 충돌이 감지되어 Fail-Closed 차단되었습니다(합성 데이터 대체 금지). 데이터 수집 상태를 확인하세요.
          </span>
        </div>
      )}

      {timeframe === 'daily' && !dailyLoading && !dailyError && dailyMeta?.reason === 'not_collected' && (
        <div className="ac-banner tone-warn" role="status" data-testid="analyst-daily-not-collected">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>
            로컬 저장소에 {model.name}({model.code}) 확정 일봉이 아직 수집되지 않았습니다. 데이터 관리(/data)에서 수집 후 확인하세요.
          </span>
        </div>
      )}

      {timeframe === 'intraday' && intradayError && (
        <div className="ac-banner tone-danger" role="alert" data-testid="analyst-intraday-error">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{intradayError}</span>
        </div>
      )}

      {/* 4. 좌측 차트 본체 + 우측 단계별 브리핑 2열 그리드 */}
      <div className="ac-body-grid">
        <div className="ac-chart-col">
          {(timeframe === 'daily' && dailyLoading) || (timeframe === 'intraday' && intradayLoading) ? (
            <div className="ac-loading-box" role="status" data-testid="analyst-chart-loading">
              {timeframe === 'daily'
                ? '로컬 확정 일봉 및 체결 마커를 불러오는 중…'
                : 'KIS 당일 체결 분봉을 온디맨드 조회하는 중…'}
            </div>
          ) : model.candles.length > 0 ? (
            <AnalystChartCanvas
              model={model}
              height={compact ? 320 : 390}
              activeStep={activeStep}
              focusRequest={focusRequest}
              onSelectStep={handleSelectStep}
              onHoverStep={setHoveredStep}
            />
          ) : (
            <div className="ac-empty-canvas" role="status" data-testid="analyst-chart-empty-canvas">
              {timeframe === 'intraday'
                ? '당일 정규장 체결 분봉이 아직 없거나 조회하지 못했습니다.'
                : '표시할 확정 일봉 데이터가 없습니다.'}
            </div>
          )}

          {/* 범례 & Apache-2.0 NOTICE */}
          <div className="ac-chart-footer">
            <div className="ac-legend-row">
              <span className="ac-legend-item">
                <i className="ac-swatch is-up" aria-hidden="true" /> 양봉·매수
              </span>
              <span className="ac-legend-item">
                <i className="ac-swatch is-down" aria-hidden="true" /> 음봉·매도·손절선
              </span>
              <span className="ac-legend-item">
                <i className="ac-swatch is-teal" aria-hidden="true" /> 진입 기준·추세선
              </span>
              <span className="ac-legend-item">
                <i className="ac-swatch is-indigo" aria-hidden="true" /> 샹들리에 추적손절
              </span>
            </div>
            <p className="ac-license-notice" data-testid="analyst-chart-notice">
              NOTICE: Charting powered by TradingView Lightweight Charts™ (Copyright 2023 TradingView, Inc., Licensed under the Apache License, Version 2.0).
            </p>
          </div>
        </div>

        <aside className="ac-briefing-col">{renderBriefingCards()}</aside>
      </div>

      {/* 5. 전체화면 확대 모달 */}
      <AnalystChartModal
        open={fullscreenOpen}
        title={`${model.name} (${model.code}) — 애널리스트 차트 확대`}
        onClose={() => setFullscreenOpen(false)}
        triggerRef={fullscreenTriggerRef}
      >
        <div className="ac-modal-grid">
          {model.candles.length > 0 ? (
            <AnalystChartCanvas
              model={model}
              height={500}
              activeStep={activeStep}
              focusRequest={focusRequest}
              onSelectStep={handleSelectStep}
              onHoverStep={setHoveredStep}
            />
          ) : (
            <div className="ac-empty-canvas">표시할 차트 봉이 없습니다.</div>
          )}
          {renderBriefingCards()}
        </div>
      </AnalystChartModal>
    </div>
  );
}

export interface PaperAnalystChartWorkbenchProps {
  selectedCode: string;
  symbolName: string;
  timeframe: AnalystChartTimeframe;
  onSelectTimeframe: (next: AnalystChartTimeframe) => void;
  dailyResponse: ChartSymbolResponse | null;
  dailyMeta: DailyChartMeta | null;
  dailyLoading: boolean;
  dailyError: string | null;
  onRetryDaily: () => void;
  intradayData: KisIntraday | null;
  intradayLoading: boolean;
  intradayError: string | null;
  intradayCooldownActive: boolean;
  onRetryIntraday: () => void;
  candidate: PaperAutopilotCandidate | null;
  position: PaperAutopilotPositionState | null;
  policy: PaperAutopilotPolicy;
}

/**
 * `/paper` 관제판 전용 동적 청크 래퍼: 차트 모델 조립(`builder`/`indicators`)과
 * `lightweight-charts` 렌더링을 모두 비동기 청크 내부에 격리한다.
 */
export default function PaperAnalystChartWorkbench({
  selectedCode,
  symbolName,
  timeframe,
  onSelectTimeframe,
  dailyResponse,
  dailyMeta,
  dailyLoading,
  dailyError,
  onRetryDaily,
  intradayData,
  intradayLoading,
  intradayError,
  intradayCooldownActive,
  onRetryIntraday,
  candidate,
  position,
  policy,
}: PaperAnalystChartWorkbenchProps) {
  const model = useMemo(() => {
    const fills =
      dailyResponse && dailyResponse.code === selectedCode ? dailyResponse.fills : [];
    if (timeframe === 'intraday') {
      const effectiveIntraday: KisIntraday =
        intradayData && intradayData.code === selectedCode
          ? intradayData
          : {
              code: selectedCode,
              sessionDate: dailyResponse?.asOfDate ?? '20261201',
              clampedHour: '090000',
              bars: [],
              observedAt: '',
            };
      return buildPaperIntradayAnalystChart({
        code: selectedCode,
        name: symbolName,
        intraday: effectiveIntraday,
        fills,
        candidate,
        position,
      });
    }
    const bars =
      dailyResponse && dailyResponse.code === selectedCode ? dailyResponse.bars : [];
    return buildPaperDailyAnalystChart({
      code: selectedCode,
      name: symbolName,
      bars,
      fills,
      candidate,
      position,
      policy,
    });
  }, [
    selectedCode,
    symbolName,
    timeframe,
    dailyResponse,
    intradayData,
    candidate,
    position,
    policy,
  ]);

  return (
    <AnalystChartWorkbench
      model={model}
      timeframe={timeframe}
      onSelectTimeframe={onSelectTimeframe}
      dailyMeta={dailyMeta}
      dailyLoading={dailyLoading}
      dailyError={dailyError}
      onRetryDaily={onRetryDaily}
      intradayLoading={intradayLoading}
      intradayError={intradayError}
      intradayCooldownActive={intradayCooldownActive}
      onRetryIntraday={onRetryIntraday}
      candidate={candidate}
      position={position}
    />
  );
}
