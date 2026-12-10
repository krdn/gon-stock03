import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type LineData,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  resolveCalloutLayout,
  type AnalystChartCallout,
  type AnalystChartLineStyle,
  type AnalystChartZone,
  type CalloutLayoutResult,
  type SingleSymbolAnalystChartModel,
} from '../../../shared/analyst-chart';

interface AnalystChartCanvasProps {
  model: SingleSymbolAnalystChartModel;
  height?: number;
  activeStep: number | null;
  focusRequest: { step: number; time?: string; nonce: number } | null;
  onSelectStep: (step: number, time?: string) => void;
  onHoverStep?: (step: number | null) => void;
}

interface PositionedZone {
  id: string;
  label: string;
  tone: AnalystChartZone['tone'];
  calloutStep?: number;
  left: number;
  width: number;
}

interface PositionedOverlayState {
  plotWidth: number;
  plotHeight: number;
  zones: PositionedZone[];
  callouts: Array<{ callout: AnalystChartCallout; layout: CalloutLayoutResult }>;
}

const STEP_NUMERALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'] as const;

function stepBadgeText(step: number): string {
  return STEP_NUMERALS[step - 1] ?? String(step);
}

function toChartTime(rawTime: string, timeframe: 'daily' | 'intraday'): Time {
  if (timeframe === 'daily') {
    return rawTime as Time;
  }
  const ms = Date.parse(rawTime);
  if (Number.isFinite(ms)) {
    return Math.floor(ms / 1000) as UTCTimestamp;
  }
  return rawTime as Time;
}

function toComparableTimeOrder(rawTime: string, timeframe: 'daily' | 'intraday'): number {
  if (timeframe === 'daily') {
    return Number(rawTime.replaceAll('-', '')) || 0;
  }
  return Date.parse(rawTime) || 0;
}

function toLineStyle(style: AnalystChartLineStyle | undefined): LineStyle {
  if (style === 'dashed') return LineStyle.Dashed;
  if (style === 'dotted') return LineStyle.Dotted;
  return LineStyle.Solid;
}

const KST_TIME_FORMATTER = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatChartTimeKst(time: Time): string {
  if (typeof time === 'number') {
    return KST_TIME_FORMATTER.format(new Date(time * 1000));
  }
  if (typeof time === 'string') {
    return time;
  }
  return `${time.year}-${String(time.month).padStart(2, '0')}-${String(time.day).padStart(2, '0')}`;
}

/**
 * `lightweight-charts@5.4.0` v5 멀티페인 캔버스 위에 구간 음영(`zones`)과
 * 겹침 회피 번호 말풍선(`①②③`) 어노테이션 오버레이를 동기화해 렌더링한다.
 */
export function AnalystChartCanvas({
  model,
  height = 380,
  activeStep,
  focusRequest,
  onSelectStep,
  onHoverStep,
}: AnalystChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick', Time> | null>(null);
  const syncFnRef = useRef<(() => void) | null>(null);

  const [overlay, setOverlay] = useState<PositionedOverlayState>({
    plotWidth: 0,
    plotHeight: 0,
    zones: [],
    callouts: [],
  });

  const sortedCandles = useMemo(() => {
    const seen = new Set<string | number>();
    const items = [...model.candles]
      .sort(
        (a, b) =>
          toComparableTimeOrder(a.time, model.timeframe) -
          toComparableTimeOrder(b.time, model.timeframe),
      )
      .filter(c => {
        const key = model.timeframe === 'daily' ? c.time : Math.floor(Date.parse(c.time) / 1000);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    return items;
  }, [model.candles, model.timeframe]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || sortedCandles.length === 0) {
      setOverlay({ plotWidth: 0, plotHeight: 0, zones: [], callouts: [] });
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
        timeVisible: model.timeframe === 'intraday',
        secondsVisible: false,
        rightOffset: 4,
        tickMarkFormatter:
          model.timeframe === 'intraday'
            ? (time: Time) => formatChartTimeKst(time)
            : undefined,
      },
      localization: {
        locale: 'ko-KR',
        priceFormatter: (price: number) => `${Math.round(price).toLocaleString('ko-KR')}원`,
        timeFormatter:
          model.timeframe === 'intraday'
            ? (time: Time) => formatChartTimeKst(time)
            : undefined,
      },
    });
    chartRef.current = chart;

    const candleSeries = chart.addSeries(
      CandlestickSeries,
      {
        upColor: '#dc2626',
        downColor: '#2563eb',
        borderUpColor: '#dc2626',
        borderDownColor: '#2563eb',
        wickUpColor: '#dc2626',
        wickDownColor: '#2563eb',
        priceFormat: { type: 'price', precision: 0, minMove: 1 },
      },
      0,
    );
    candleSeriesRef.current = candleSeries;

    const candleData: CandlestickData<Time>[] = sortedCandles.map(c => ({
      time: toChartTime(c.time, model.timeframe),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    candleSeries.setData(candleData);

    for (const pl of model.priceLines) {
      candleSeries.createPriceLine({
        price: pl.price,
        color: pl.color,
        lineWidth: pl.role === 'stop_loss' || pl.role === 'chandelier_stop' ? 2 : 1,
        lineStyle: toLineStyle(pl.lineStyle),
        axisLabelVisible: true,
        title: pl.label,
      });
    }

    let markersPlugin: ISeriesMarkersPluginApi<Time> | null = null;
    if (model.markers.length > 0) {
      const sortedMarkers: SeriesMarker<Time>[] = [...model.markers]
        .sort(
          (a, b) =>
            toComparableTimeOrder(a.time, model.timeframe) -
            toComparableTimeOrder(b.time, model.timeframe),
        )
        .map(m => ({
          time: toChartTime(m.time, model.timeframe),
          position: m.position,
          shape: m.shape,
          color: m.color,
          text: m.text,
        }));
      markersPlugin = createSeriesMarkers(candleSeries, sortedMarkers);
    }

    const priceOverlaySeries = model.lineSeries.filter(s => s.pane === 'price');
    const volumeSeriesList = model.lineSeries.filter(s => s.pane === 'volume');
    const oscSeriesList = model.lineSeries.filter(s => s.pane === 'oscillator');

    const attachSeriesList = (
      list: typeof model.lineSeries,
      paneIndex: number,
      isVolumePane: boolean,
    ) => {
      for (const s of list) {
        if (s.points.length === 0) continue;
        const sortedPoints = [...s.points].sort(
          (a, b) =>
            toComparableTimeOrder(a.time, model.timeframe) -
            toComparableTimeOrder(b.time, model.timeframe),
        );
        const deduped: typeof sortedPoints = [];
        const seenTime = new Set<string | number>();
        for (const p of sortedPoints) {
          const key =
            model.timeframe === 'daily' ? p.time : Math.floor(Date.parse(p.time) / 1000);
          if (seenTime.has(key)) continue;
          seenTime.add(key);
          deduped.push(p);
        }

        if (s.kind === 'histogram') {
          const hist = chart.addSeries(
            HistogramSeries,
            {
              color: s.color,
              priceFormat: isVolumePane
                ? { type: 'volume' }
                : { type: 'price', precision: 2, minMove: 0.01 },
              priceLineVisible: false,
              lastValueVisible: !isVolumePane,
            },
            paneIndex,
          );
          const histData: HistogramData<Time>[] = deduped.map(p => ({
            time: toChartTime(p.time, model.timeframe),
            value: p.value,
            color: p.color ?? s.color,
          }));
          hist.setData(histData);
        } else {
          const line = chart.addSeries(
            LineSeries,
            {
              color: s.color,
              lineWidth: (s.lineWidth ?? 1) as 1 | 2 | 3 | 4,
              lineStyle: toLineStyle(s.lineStyle),
              priceFormat: isVolumePane
                ? { type: 'volume' }
                : paneIndex === 0
                  ? { type: 'price', precision: 0, minMove: 1 }
                  : { type: 'price', precision: 2, minMove: 0.01 },
              priceLineVisible: false,
              lastValueVisible: paneIndex === 2,
            },
            paneIndex,
          );
          const lineData: LineData<Time>[] = deduped.map(p => ({
            time: toChartTime(p.time, model.timeframe),
            value: p.value,
          }));
          line.setData(lineData);
        }
      }
    };

    attachSeriesList(priceOverlaySeries, 0, false);
    if (volumeSeriesList.length > 0) {
      attachSeriesList(volumeSeriesList, 1, true);
    }
    if (oscSeriesList.length > 0) {
      const oscPaneIndex = volumeSeriesList.length > 0 ? 2 : 1;
      attachSeriesList(oscSeriesList, oscPaneIndex, false);
    }

    const panes = chart.panes();
    if (panes.length >= 3) {
      panes[0]?.setStretchFactor(0.62);
      panes[1]?.setStretchFactor(0.16);
      panes[2]?.setStretchFactor(0.22);
    } else if (panes.length === 2) {
      panes[0]?.setStretchFactor(0.76);
      panes[1]?.setStretchFactor(0.24);
    }

    // 최근 90봉 기본 포커스(90봉 미만이면 전체 fitContent)
    if (sortedCandles.length > 90) {
      chart.timeScale().setVisibleLogicalRange({
        from: sortedCandles.length - 90,
        to: sortedCandles.length + 2,
      });
    } else {
      chart.timeScale().fitContent();
    }

    const syncOverlay = () => {
      if (disposed) return;
      const paneSize = chart.paneSize(0);
      const plotWidth = paneSize.width;
      const plotHeight = paneSize.height;
      if (plotWidth <= 0 || plotHeight <= 0) {
        setOverlay({ plotWidth: 0, plotHeight: 0, zones: [], callouts: [] });
        return;
      }

      const nextZones: PositionedZone[] = [];
      for (const zone of model.zones) {
        const x1 = chart.timeScale().timeToCoordinate(toChartTime(zone.startTime, model.timeframe));
        const x2 = chart.timeScale().timeToCoordinate(toChartTime(zone.endTime, model.timeframe));
        if (x1 === null || x2 === null) continue;
        const left = Math.max(0, Math.min(x1, x2));
        const right = Math.min(plotWidth, Math.max(x1, x2));
        const width = right - left;
        if (width < 4) continue;
        nextZones.push({
          id: zone.id,
          label: zone.label,
          tone: zone.tone,
          calloutStep: zone.calloutStep,
          left,
          width,
        });
      }

      const isNarrow = plotWidth <= 560;
      const chipWidth = isNarrow ? 102 : 112;
      const chipHeight = isNarrow ? 44 : 28;
      const layoutInputs = model.callouts.map(c => {
        const x = chart.timeScale().timeToCoordinate(toChartTime(c.time, model.timeframe));
        const y = candleSeries.priceToCoordinate(c.price);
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

      setOverlay({
        plotWidth,
        plotHeight,
        zones: nextZones,
        callouts: paired,
      });
    };

    const scheduleOverlaySync = () => {
      if (disposed || rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncOverlay();
      });
    };
    syncFnRef.current = scheduleOverlaySync;

    chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleOverlaySync);

    const resizeObserver = new ResizeObserver(entries => {
      if (disposed) return;
      const width = entries[0]?.contentRect.width ?? container.clientWidth;
      if (width > 0) {
        chart.applyOptions({ width: Math.floor(width), height });
      }
      scheduleOverlaySync();
    });
    resizeObserver.observe(container);

    scheduleOverlaySync();

    return () => {
      disposed = true;
      syncFnRef.current = null;
      chartRef.current = null;
      candleSeriesRef.current = null;
      if (rafId !== 0) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(scheduleOverlaySync);
      resizeObserver.disconnect();
      markersPlugin?.detach();
      chart.remove();
    };
  }, [model, sortedCandles, height]);

  // 브리핑 카드 클릭 시 대상 시점이 가시 범위를 벗어나면 스크롤 포커스 이동
  useEffect(() => {
    if (!focusRequest?.time || !chartRef.current || sortedCandles.length === 0) return;
    const chart = chartRef.current;
    const targetIdx = sortedCandles.findIndex(c => c.time === focusRequest.time);
    if (targetIdx < 0) return;
    const range = chart.timeScale().getVisibleLogicalRange();
    if (!range || targetIdx < range.from + 1 || targetIdx > range.to - 1) {
      const halfSpan = Math.max(15, Math.floor(((range ? range.to - range.from : 60) || 60) / 2));
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, targetIdx - halfSpan),
        to: Math.min(sortedCandles.length - 1, targetIdx + halfSpan),
      });
    }
    syncFnRef.current?.();
  }, [focusRequest, sortedCandles]);

  return (
    <div
      className="ac-canvas-shell"
      style={{ height: `${height}px` }}
      role="region"
      aria-label={`${model.name} (${model.code}) ${model.timeframe === 'daily' ? '일봉' : '장중 분봉'} 차트`}
      data-testid="analyst-chart-canvas"
    >
      <div ref={containerRef} className="ac-canvas-host" />
      {overlay.plotWidth > 0 && overlay.plotHeight > 0 && (
        <div
          className="ac-overlay-layer"
          style={{
            width: `${overlay.plotWidth}px`,
            height: `${overlay.plotHeight}px`,
          }}
          aria-hidden={overlay.callouts.length === 0 && overlay.zones.length === 0}
        >
          {overlay.zones.map(zone => {
            const isHighlighted =
              activeStep !== null && zone.calloutStep === activeStep;
            return (
              <div
                key={zone.id}
                className={`ac-zone-band tone-${zone.tone}${isHighlighted ? ' is-active' : ''}`}
                style={{ left: `${zone.left}px`, width: `${zone.width}px` }}
                data-testid={`analyst-zone-${zone.id}`}
              >
                <span className="ac-zone-label">{zone.label}</span>
              </div>
            );
          })}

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
                  aria-label={`${stepBadgeText(callout.step)} ${callout.headline}`}
                  aria-pressed={isActive}
                  onClick={() => onSelectStep(callout.step, callout.time)}
                  onMouseEnter={() => onHoverStep?.(callout.step)}
                  onMouseLeave={() => onHoverStep?.(null)}
                >
                  <span className="ac-callout-badge">{stepBadgeText(callout.step)}</span>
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
