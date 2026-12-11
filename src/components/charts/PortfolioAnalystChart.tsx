import './AnalystChartWorkbench.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  createChart,
  type IChartApi,
  type LineData,
  type Time,
} from 'lightweight-charts';
import { Layers, Maximize2 } from 'lucide-react';
import {
  resolveCalloutLayout,
  type AnalystChartCallout,
  type CalloutLayoutResult,
  type MultiAssetAllocationAnalystChartModel,
} from '../../../shared/analyst-chart';
import { AnalystChartModal } from './AnalystChartModal';

export interface PortfolioAnalystChartProps {
  model: MultiAssetAllocationAnalystChartModel;
  compact?: boolean;
  modeBadgeText?: string;
  subtitleNote?: string;
  /** 외부(리밸런싱·거래 행 클릭 등)에서 특정 리밸런싱 막대·시점으로 초점을 이동시키는 요청. */
  externalWeightFocus?: {
    weightIndex: number;
    step?: number | null;
    time?: string;
    nonce: number;
  } | null;
  /** 비중 막대 또는 단계 선택 시 리밸런싱 인덱스를 상위에 알리는 콜백. */
  onWeightSelect?: (weightIndex: number) => void;
}

const STEP_NUMERALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'] as const;

function stepNumeral(step: number): string {
  return STEP_NUMERALS[step - 1] ?? `${step}.`;
}

function resolveColorForAsset(
  code: string,
  legs: MultiAssetAllocationAnalystChartModel['multiLegSeries'],
): string {
  if (code === 'CASH') return '#94a3b8';
  return legs.find(l => l.code === code)?.color ?? '#475569';
}

interface PositionedCallout {
  callout: AnalystChartCallout;
  layout: CalloutLayoutResult;
}

interface MultiLegCanvasProps {
  model: MultiAssetAllocationAnalystChartModel;
  height: number;
  activeStep: number | null;
  focusRequest: { step: number; time?: string; nonce: number } | null;
  onSelectStep: (step: number, time?: string) => void;
  onHoverStep: (step: number | null) => void;
}

function MultiLegNormalizedCanvas({
  model,
  height,
  activeStep,
  focusRequest,
  onSelectStep,
  onHoverStep,
}: MultiLegCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const syncFnRef = useRef<(() => void) | null>(null);
  const [overlay, setOverlay] = useState<{
    plotWidth: number;
    plotHeight: number;
    callouts: PositionedCallout[];
  }>({ plotWidth: 0, plotHeight: 0, callouts: [] });

  useEffect(() => {
    const container = containerRef.current;
    if (!container || model.dates.length === 0 || model.multiLegSeries.length === 0) {
      setOverlay({ plotWidth: 0, plotHeight: 0, callouts: [] });
      return;
    }

    let disposed = false;
    let rafId = 0;

    const initialWidth = Math.max(container.clientWidth, 280);
    const chart = createChart(container, {
      width: initialWidth,
      height,
      layout: {
        attributionLogo: false,
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#334155',
      },
      grid: {
        vertLines: { color: '#eef2f6' },
        horzLines: { color: '#eef2f6' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
      },
      rightPriceScale: {
        borderColor: '#dce5ec',
      },
      timeScale: {
        borderColor: '#dce5ec',
        rightOffset: 4,
      },
      localization: {
        locale: 'ko-KR',
        priceFormatter: (v: number) => `${v.toFixed(1)}`,
      },
    });
    chartRef.current = chart;

    let primarySeries: ReturnType<IChartApi['addSeries']> | null = null;
    for (const [idx, leg] of model.multiLegSeries.entries()) {
      const series = chart.addSeries(LineSeries, {
        color: leg.color,
        lineWidth: idx === 0 ? 2 : 2,
        lineStyle: leg.code.includes('채') || leg.name.includes('안전자산') ? LineStyle.Dashed : LineStyle.Solid,
        priceLineVisible: false,
        lastValueVisible: true,
        title: leg.code,
      });
      const data: LineData<Time>[] = leg.normalizedValues.map(pt => ({
        time: pt.time as Time,
        value: pt.value,
      }));
      series.setData(data);
      if (idx === 0) {
        primarySeries = series;
        series.createPriceLine({
          price: 100,
          color: '#64748b',
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: '기준 100',
        });
      }
    }

    chart.timeScale().fitContent();

    const syncOverlay = () => {
      if (disposed || !primarySeries) return;
      const paneSize = chart.paneSize(0);
      const plotWidth = paneSize.width;
      const plotHeight = paneSize.height;
      if (plotWidth <= 0 || plotHeight <= 0) {
        setOverlay({ plotWidth: 0, plotHeight: 0, callouts: [] });
        return;
      }
      const isNarrow = plotWidth <= 560;
      const chipWidth = isNarrow ? 104 : 120;
      const chipHeight = isNarrow ? 42 : 28;
      const layoutInputs = model.callouts.map(c => {
        const x = chart.timeScale().timeToCoordinate(c.time as Time);
        const y = primarySeries!.priceToCoordinate(c.price);
        return {
          id: c.id,
          step: c.step,
          x: x === null ? null : Number(x),
          y: y === null ? null : Number(y),
          width: chipWidth,
          height: chipHeight,
          anchor: c.anchor,
        };
      });
      const resolved = resolveCalloutLayout(layoutInputs, {
        plotWidth,
        plotHeight,
        paddingX: 6,
        paddingY: 6,
        gap: 6,
        anchorOffset: 12,
      });
      const paired = model.callouts
        .map((callout, idx) => ({ callout, layout: resolved[idx]! }))
        .filter(item => item.layout.visible);
      setOverlay({ plotWidth, plotHeight, callouts: paired });
    };

    const scheduleSync = () => {
      if (disposed || rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncOverlay();
      });
    };
    syncFnRef.current = scheduleSync;

    chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleSync);
    const resizeObserver = new ResizeObserver(entries => {
      if (disposed) return;
      const width = entries[0]?.contentRect.width ?? container.clientWidth;
      if (width > 0) {
        chart.applyOptions({ width: Math.floor(width), height });
      }
      scheduleSync();
    });
    resizeObserver.observe(container);
    scheduleSync();

    return () => {
      disposed = true;
      syncFnRef.current = null;
      chartRef.current = null;
      if (rafId !== 0) cancelAnimationFrame(rafId);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(scheduleSync);
      resizeObserver.disconnect();
      chart.remove();
    };
  }, [model, height]);

  useEffect(() => {
    if (!focusRequest?.time || !chartRef.current || model.dates.length === 0) return;
    const chart = chartRef.current;
    const targetIdx = model.dates.indexOf(focusRequest.time);
    if (targetIdx < 0) return;
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range || targetIdx < range.from + 1 || targetIdx > range.to - 1) {
      const halfSpan = Math.max(15, Math.floor(((range ? range.to - range.from : 60) || 60) / 2));
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, targetIdx - halfSpan),
        to: Math.min(model.dates.length - 1, targetIdx + halfSpan),
      });
    }
    syncFnRef.current?.();
  }, [focusRequest, model.dates]);

  return (
    <div
      className="ac-canvas-shell"
      style={{ height: `${height}px` }}
      role="region"
      aria-label={`${model.title} 정규화 상대수익률 차트`}
      data-testid="analyst-chart-canvas"
    >
      <div ref={containerRef} className="ac-canvas-host" />
      {overlay.plotWidth > 0 && overlay.plotHeight > 0 && (
        <div
          className="ac-overlay-layer"
          style={{ width: `${overlay.plotWidth}px`, height: `${overlay.plotHeight}px` }}
          aria-hidden={overlay.callouts.length === 0}
        >
          {overlay.callouts.map(({ callout, layout }) => {
            const isActive = activeStep === callout.step;
            const stemHeight = Math.max(
              0,
              Math.abs(layout.anchorY - (layout.top + layout.height / 2)) - layout.height / 2,
            );
            const stemTop =
              layout.top + layout.height / 2 < layout.anchorY
                ? layout.top + layout.height
                : layout.anchorY;
            return (
              <div key={callout.id} className="ac-callout-group">
                {stemHeight > 2 && (
                  <span
                    className={`ac-callout-stem tone-${callout.tone}${isActive ? ' is-active' : ''}`}
                    style={{
                      left: `${Math.round(layout.anchorX)}px`,
                      top: `${Math.round(stemTop)}px`,
                      height: `${Math.round(stemHeight)}px`,
                    }}
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  className={`ac-callout-chip tone-${callout.tone}${isActive ? ' is-active' : ''}`}
                  style={{
                    left: `${layout.left}px`,
                    top: `${layout.top}px`,
                    width: `${layout.width}px`,
                    height: `${layout.height}px`,
                  }}
                  data-testid={`analyst-callout-step-${callout.step}`}
                  aria-label={`${stepNumeral(callout.step)} ${callout.headline}`}
                  aria-pressed={isActive}
                  onClick={() => onSelectStep(callout.step, callout.time)}
                  onMouseEnter={() => onHoverStep(callout.step)}
                  onMouseLeave={() => onHoverStep(null)}
                >
                  <span className="ac-callout-badge">{stepNumeral(callout.step)}</span>
                  <span className="ac-callout-text">
                    {callout.shortLabel.replace(/^[①②③④⑤⑥⑦⑧⑨]\s*/, '')}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 다종목 자산배분 5종 전용 애널리스트 차트 렌더러 (`MultiAssetAllocationAnalystChartModel`).
 * - 상단: 정규화 상대수익률(기준 100) 멀티라인 + 리밸런싱 시점 번호 말풍선(`①②③`)
 * - 하단: 리밸런싱 시점별 비중 전환 누적 막대 차트(양방향 클릭/호버 하이라이트 연동)
 * - 우측/하단: 단계별 애널리스트 브리핑 카드 및 전체화면 확대 모달
 */
export function PortfolioAnalystChart({
  model,
  compact = false,
  modeBadgeText,
  subtitleNote,
  externalWeightFocus = null,
  onWeightSelect,
}: PortfolioAnalystChartProps) {
  const [selectedStep, setSelectedStep] = useState<number | null>(
    model.briefingSteps[0]?.step ?? 1,
  );
  const [hoveredStep, setHoveredStep] = useState<number | null>(null);
  const [selectedWeightIdx, setSelectedWeightIdx] = useState<number>(0);
  const [hoveredWeightIdx, setHoveredWeightIdx] = useState<number | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    step: number;
    time?: string;
    nonce: number;
  } | null>(null);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);

  const fullscreenTriggerRef = useRef<HTMLButtonElement>(null);
  const handledExternalNonceRef = useRef(0);
  const activeStep = hoveredStep ?? selectedStep;
  const activeWeightIdx =
    hoveredWeightIdx ??
    Math.min(Math.max(0, selectedWeightIdx), Math.max(0, model.weightSteps.length - 1));

  useEffect(() => {
    setSelectedStep(model.briefingSteps[0]?.step ?? 1);
    setSelectedWeightIdx(0);
  }, [model]);

  const findWeightIndexForTime = (time?: string): number => {
    if (!time || model.weightSteps.length === 0) return 0;
    const exact = model.weightSteps.findIndex(w => w.date === time);
    if (exact >= 0) return exact;
    const nearest = model.weightSteps.findIndex(w => w.date >= time);
    return nearest >= 0 ? nearest : model.weightSteps.length - 1;
  };

  const findStepForDate = (date: string): number | null => {
    const exact = model.briefingSteps.find(b => b.targetTime === date);
    if (exact) return exact.step;
    let bestStep: number | null = model.briefingSteps[0]?.step ?? null;
    for (const b of model.briefingSteps) {
      if (b.targetTime && b.targetTime <= date) bestStep = b.step;
    }
    return bestStep;
  };

  useEffect(() => {
    if (!externalWeightFocus || externalWeightFocus.nonce <= 0) return;
    if (externalWeightFocus.nonce === handledExternalNonceRef.current) return;
    handledExternalNonceRef.current = externalWeightFocus.nonce;
    if (model.weightSteps.length === 0) return;

    const clampedIdx = Math.min(
      Math.max(0, externalWeightFocus.weightIndex),
      model.weightSteps.length - 1,
    );
    setSelectedWeightIdx(clampedIdx);
    const ws = model.weightSteps[clampedIdx];
    const targetTime = externalWeightFocus.time ?? ws?.date;
    const resolvedStep =
      externalWeightFocus.step !== undefined
        ? externalWeightFocus.step
        : targetTime
          ? findStepForDate(targetTime)
          : null;
    if (resolvedStep !== null) {
      setSelectedStep(resolvedStep);
    }
    if (targetTime) {
      setFocusRequest(prev => ({
        step: resolvedStep ?? 1,
        time: targetTime,
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    }
  }, [externalWeightFocus, model]);

  const handleSelectStep = (step: number, time?: string) => {
    setSelectedStep(step);
    const wIdx = findWeightIndexForTime(time);
    setSelectedWeightIdx(wIdx);
    setFocusRequest(prev => ({
      step,
      time,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    if (model.weightSteps.length > 0) {
      onWeightSelect?.(wIdx);
    }
  };

  const handleSelectWeightBar = (idx: number) => {
    setSelectedWeightIdx(idx);
    const ws = model.weightSteps[idx];
    if (!ws) return;
    const matchedStep = findStepForDate(ws.date);
    if (matchedStep !== null) {
      setSelectedStep(matchedStep);
    }
    setFocusRequest(prev => ({
      step: matchedStep ?? 1,
      time: ws.date,
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    onWeightSelect?.(idx);
  };

  const activeWeightStep = model.weightSteps[activeWeightIdx] ?? null;

  const assetLegendItems = useMemo(() => {
    const items = model.multiLegSeries.map(l => ({
      code: l.code,
      name: l.name,
      color: l.color,
    }));
    const hasCash = model.weightSteps.some(ws => ws.weights.some(w => w.code === 'CASH'));
    if (hasCash) {
      items.push({ code: 'CASH', name: '현금 대피', color: '#94a3b8' });
    }
    return items;
  }, [model.multiLegSeries, model.weightSteps]);

  const renderWeightChart = () => {
    if (model.weightSteps.length === 0) {
      return (
        <div className="ac-portfolio-weights-empty" data-testid="portfolio-weight-chart">
          충분한 공통 거래일이 확보되면 리밸런싱 시점별 비중 전환 누적 막대가 표시됩니다.
        </div>
      );
    }
    return (
      <section
        className="ac-portfolio-weights"
        aria-label="리밸런싱 시점별 비중 전환 차트"
        data-testid="portfolio-weight-chart"
      >
        <div className="ac-portfolio-weights-head">
          <strong>리밸런싱 비중 전환 타임라인 ({model.weightSteps.length}회)</strong>
          <span>막대 클릭 시 상단 수익률 차트와 브리핑 단계가 함께 동기화됩니다</span>
        </div>

        <div className="ac-portfolio-bars-scroll">
          <div className="ac-portfolio-bars-row" role="list">
            {model.weightSteps.map((ws, idx) => {
              const isSelected = activeWeightIdx === idx;
              const matchedCallout = model.callouts.find(c => c.time === ws.date);
              return (
                <div key={ws.date} role="listitem" className="ac-weight-bar-item">
                  <button
                    type="button"
                    className={`ac-weight-bar-btn${isSelected ? ' is-active' : ''}`}
                    data-testid={`portfolio-weight-step-${idx}`}
                    data-step-date={ws.date}
                    aria-pressed={isSelected}
                    aria-label={`${ws.date} 리밸런싱: ${ws.reason}`}
                    onClick={() => handleSelectWeightBar(idx)}
                    onMouseEnter={() => {
                      setHoveredWeightIdx(idx);
                      const s = findStepForDate(ws.date);
                      if (s !== null) setHoveredStep(s);
                    }}
                    onMouseLeave={() => {
                      setHoveredWeightIdx(null);
                      setHoveredStep(null);
                    }}
                  >
                    <span className="ac-weight-stack" aria-hidden="true">
                      {ws.weights
                        .filter(w => w.weight > 0.001)
                        .map(w => (
                          <span
                            key={w.code}
                            className="ac-weight-seg"
                            style={{
                              height: `${Math.max(3, Math.round(w.weight * 100))}%`,
                              backgroundColor: resolveColorForAsset(w.code, model.multiLegSeries),
                            }}
                            title={`${w.name} ${(w.weight * 100).toFixed(0)}%`}
                          />
                        ))}
                    </span>
                    <span className="ac-weight-date">
                      {matchedCallout ? `${stepNumeral(matchedCallout.step)} ` : ''}
                      {ws.date.slice(5)}
                    </span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {activeWeightStep && (
          <div className="ac-weight-detail" data-testid="portfolio-weight-detail">
            <div className="ac-weight-detail-head">
              <strong>
                {activeWeightStep.date} 리밸런싱
                {activeWeightStep.signalDate ? ` (신호 기준 ${activeWeightStep.signalDate})` : ''}
              </strong>
              <span className="ac-weight-reason">{activeWeightStep.reason}</span>
            </div>
            <div className="ac-weight-chips">
              {activeWeightStep.weights.map(w => (
                <span key={w.code} className="ac-weight-chip">
                  <i
                    className="ac-swatch"
                    style={{ backgroundColor: resolveColorForAsset(w.code, model.multiLegSeries) }}
                    aria-hidden="true"
                  />
                  {w.name} <b>{(w.weight * 100).toFixed(0)}%</b>
                </span>
              ))}
            </div>
          </div>
        )}
      </section>
    );
  };

  const renderBriefingCards = () => (
    <div
      className="ac-briefing-panel"
      role="region"
      aria-label="애널리스트 단계별 해설 브리핑"
      data-testid="analyst-briefing-panel"
    >
      <div className="ac-briefing-head">
        <h4>자산배분 비중 전환 브리핑</h4>
        <span className="ac-briefing-sub">말풍선·비중 막대·카드 클릭 시 양방향 하이라이트 연동</span>
      </div>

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
              onMouseEnter={() => {
                setHoveredStep(step.step);
                setHoveredWeightIdx(findWeightIndexForTime(step.targetTime));
              }}
              onMouseLeave={() => {
                setHoveredStep(null);
                setHoveredWeightIdx(null);
              }}
            >
              <div className="ac-briefing-card-top">
                <span className="ac-step-num">{stepNumeral(step.step)}</span>
                <strong className="ac-step-title">{step.title}</strong>
                {step.metricBadge && <span className="ac-step-metric">{step.metricBadge}</span>}
              </div>
              <p className="ac-step-summary">{step.summary}</p>
            </button>
          );
        })}
      </div>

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
      data-testid="portfolio-analyst-chart"
    >
      <header className="ac-header">
        <div className="ac-title-group">
          <div className="ac-title-row">
            <Layers size={17} aria-hidden="true" />
            <h3 data-testid="analyst-chart-symbol-title">{model.title}</h3>
            <span className="ac-pill tone-teal">다종목 비중 전환</span>
            <span className="ac-pill tone-neutral">
              리밸런싱 {model.weightSteps.length}회
            </span>
          </div>
          <div className="ac-meta-row" data-testid="analyst-chart-meta">
            <span className="ac-meta-badge">
              {modeBadgeText ??
                (model.sourceMode === 'textbook_synthetic'
                  ? '원리 도해 (결정론 바스켓)'
                  : '실제 KRX 바스켓 미리보기')}
            </span>
            <span className="ac-meta-badge">정규화 상대수익률 (첫 날 = 100)</span>
            {subtitleNote && <span className="ac-meta-badge">{subtitleNote}</span>}
          </div>
        </div>

        <div className="ac-controls">
          <button
            ref={fullscreenTriggerRef}
            type="button"
            className="button secondary small-button ac-icon-btn"
            aria-label="다종목 차트 전체화면 확대"
            onClick={() => setFullscreenOpen(true)}
            data-testid="analyst-fullscreen-btn"
          >
            <Maximize2 size={14} aria-hidden="true" />
            전체화면 확대
          </button>
        </div>
      </header>

      <div className="ac-body-grid">
        <div className="ac-chart-col">
          {model.dates.length > 0 ? (
            <MultiLegNormalizedCanvas
              model={model}
              height={compact ? 290 : 340}
              activeStep={activeStep}
              focusRequest={focusRequest}
              onSelectStep={handleSelectStep}
              onHoverStep={setHoveredStep}
            />
          ) : (
            <div className="ac-empty-canvas" role="status" data-testid="analyst-chart-empty-canvas">
              공통 거래일 시계열이 확보되면 정규화 수익률과 비중 전환 막대가 표시됩니다.
            </div>
          )}

          {renderWeightChart()}

          <div className="ac-chart-footer">
            <div className="ac-legend-row">
              {assetLegendItems.map(item => (
                <span key={item.code} className="ac-legend-item">
                  <i
                    className="ac-swatch"
                    style={{ backgroundColor: item.color }}
                    aria-hidden="true"
                  />
                  {item.name}
                </span>
              ))}
            </div>
            <p className="ac-license-notice" data-testid="analyst-chart-notice">
              NOTICE: Charting powered by TradingView Lightweight Charts™ (Copyright 2023 TradingView, Inc., Licensed under the Apache License, Version 2.0).
            </p>
          </div>
        </div>

        <aside className="ac-briefing-col">{renderBriefingCards()}</aside>
      </div>

      <AnalystChartModal
        open={fullscreenOpen}
        title={`${model.title} — 전체화면 확대`}
        onClose={() => setFullscreenOpen(false)}
        triggerRef={fullscreenTriggerRef}
      >
        <div className="ac-modal-grid">
          <div className="ac-chart-col">
            {model.dates.length > 0 ? (
              <MultiLegNormalizedCanvas
                model={model}
                height={440}
                activeStep={activeStep}
                focusRequest={focusRequest}
                onSelectStep={handleSelectStep}
                onHoverStep={setHoveredStep}
              />
            ) : (
              <div className="ac-empty-canvas">표시할 공통 거래일이 없습니다.</div>
            )}
            {renderWeightChart()}
          </div>
          {renderBriefingCards()}
        </div>
      </AnalystChartModal>
    </div>
  );
}
