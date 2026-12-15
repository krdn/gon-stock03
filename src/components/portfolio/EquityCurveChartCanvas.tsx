import { useEffect, useRef } from 'react';
import {
  AreaSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  createChart,
  type AreaData,
  type IChartApi,
  type LineData,
  type Time,
} from 'lightweight-charts';
import { won } from '../../../shared/model';
import type { DailyEquityPoint } from '../../../shared/performance';

export type EquityChartMetric = 'returnPct' | 'equityWon';

export interface EquityCurveChartCanvasProps {
  series: readonly DailyEquityPoint[];
  metric: EquityChartMetric;
  baselineEquity: number | null;
  height?: number;
}

/**
 * `lightweight-charts` 기반 계좌 누적 수익률(%) / 총평가자산(원) 추이 캔버스.
 * 동적 import 청크로 분리해 초기 번들 크기를 보호한다.
 */
export function EquityCurveChartCanvas({
  series,
  metric,
  baselineEquity,
  height = 290,
}: EquityCurveChartCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const validPrimary = series
      .map((pt) => {
        const value = metric === 'returnPct' ? pt.cumulativeReturnPct : pt.closingEquity;
        return value !== null && Number.isFinite(value)
          ? { time: pt.day as Time, value }
          : null;
      })
      .filter((item): item is AreaData<Time> => item !== null);

    if (validPrimary.length === 0) return;

    const initialWidth = Math.max(container.clientWidth, 260);
    const chart: IChartApi = createChart(container, {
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
        rightOffset: 3,
      },
      localization: {
        locale: 'ko-KR',
        priceFormatter: (value: number) => {
          if (!Number.isFinite(value)) return '—';
          if (metric === 'returnPct') {
            const rounded = Math.round(value * 100) / 100;
            if (rounded === 0) return '0.00%';
            return `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}%`;
          }
          return `${won(value)}원`;
        },
      },
    });

    const latestVal = validPrimary[validPrimary.length - 1]?.value ?? 0;
    const isPositive =
      metric === 'returnPct'
        ? latestVal >= 0
        : baselineEquity !== null
          ? latestVal >= baselineEquity
          : true;

    const lineColor = isPositive ? '#087d72' : '#2f62ad';
    const topColor = isPositive ? 'rgba(8, 125, 114, 0.24)' : 'rgba(47, 98, 173, 0.22)';
    const bottomColor = isPositive ? 'rgba(8, 125, 114, 0.02)' : 'rgba(47, 98, 173, 0.02)';

    const areaSeries = chart.addSeries(AreaSeries, {
      lineColor,
      topColor,
      bottomColor,
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      title: metric === 'returnPct' ? '누적 수익률' : '총평가자산',
    });
    areaSeries.setData(validPrimary);

    if (metric === 'returnPct') {
      areaSeries.createPriceLine({
        price: 0,
        color: '#64748b',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: '0% 기준선',
      });

      const twrPoints: LineData<Time>[] = series
        .filter((pt) => pt.twrReturnPct !== null && Number.isFinite(pt.twrReturnPct))
        .map((pt) => ({ time: pt.day as Time, value: pt.twrReturnPct! }));

      if (twrPoints.length > 0) {
        const twrSeries = chart.addSeries(LineSeries, {
          color: '#b6802e',
          lineWidth: 2,
          lineStyle: LineStyle.Dotted,
          priceLineVisible: false,
          lastValueVisible: true,
          title: 'TWR',
        });
        twrSeries.setData(twrPoints);
      }
    } else if (baselineEquity !== null && Number.isFinite(baselineEquity) && baselineEquity > 0) {
      areaSeries.createPriceLine({
        price: baselineEquity,
        color: '#64748b',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: '관측 기준자산',
      });
    }

    chart.timeScale().fitContent();

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width;
        if (width && width > 0) {
          chart.applyOptions({ width: Math.floor(width), height });
        }
      });
      observer.observe(container);
    }

    return () => {
      observer?.disconnect();
      chart.remove();
    };
  }, [series, metric, baselineEquity, height]);

  return (
    <div
      ref={containerRef}
      className="perf-chart-canvas-wrap"
      data-testid="equity-curve-canvas"
      aria-label={metric === 'returnPct' ? '일별 누적 수익률 추이 차트' : '일별 계좌 총평가자산 추이 차트'}
    />
  );
}

export default EquityCurveChartCanvas;
