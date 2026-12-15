import { Suspense, lazy, useState } from 'react';
import { won } from '../../../shared/model';
import type {
  DailyEquityPoint,
  PerformanceMode,
  PerformanceRange,
  PerformanceSummary,
} from '../../../shared/performance';
import { ChartErrorBoundary } from '../charts/ChartErrorBoundary';
import { Badge, Empty, Panel } from '../ui';
import type { EquityChartMetric } from './EquityCurveChartCanvas';

const LazyEquityCurveCanvas = lazy(() => import('./EquityCurveChartCanvas'));

export interface EquityCurveChartProps {
  mode: PerformanceMode;
  range: PerformanceRange;
  onRangeChange: (range: PerformanceRange) => void;
  series: readonly DailyEquityPoint[];
  summary: PerformanceSummary;
  loading?: boolean;
}

const RANGE_OPTIONS: readonly [PerformanceRange, string][] = [
  ['all', '전체'],
  ['5d', '5거래일'],
  ['20d', '20거래일'],
  ['mtd', '이번 달'],
];

const COMPLETENESS_LABELS: Record<DailyEquityPoint['completeness'], string> = {
  complete: '정상 마감',
  partial: '부분 마감',
  intraday: '장중 관측',
};

function fmtWon(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${won(value)}원`;
}

function fmtSignedWon(value: number | null): { text: string; cls: string } {
  if (value === null || !Number.isFinite(value)) return { text: '—', cls: '' };
  const r = Math.round(value);
  if (r === 0) return { text: '0원', cls: '' };
  return { text: `${r > 0 ? '+' : ''}${won(r)}원`, cls: r > 0 ? 'up' : 'down' };
}

function fmtSignedPct(value: number | null): { text: string; cls: string } {
  if (value === null || !Number.isFinite(value)) return { text: '—', cls: '' };
  const r = Math.round(value * 100) / 100;
  if (r === 0) return { text: '0.00%', cls: '' };
  return { text: `${r > 0 ? '+' : ''}${r.toFixed(2)}%`, cls: r > 0 ? 'up' : 'down' };
}

/**
 * `/portfolio?tab=performance` 계좌 누적 수익률·총평가자산 추이 차트 및 일별 마감 성과 표 패널.
 */
export function EquityCurveChart({
  mode,
  range,
  onRangeChange,
  series,
  summary,
  loading = false,
}: EquityCurveChartProps) {
  const [metric, setMetric] = useState<EquityChartMetric>('returnPct');
  const hasPlotData = series.some((pt) =>
    metric === 'returnPct' ? pt.cumulativeReturnPct !== null : pt.closingEquity !== null,
  );
  const descendingSeries = [...series].reverse();

  return (
    <div className="perf-panel-stack" data-testid="portfolio-performance-panel">
      <Panel
        title="계좌 누적 수익률 · 총평가자산 추이"
        action={
          <Badge tone={mode === 'kis' ? 'teal' : 'neutral'}>
            {mode === 'kis' ? 'KIS 모의 로컬 원장' : 'DEMO 합성 원장'} · {series.length}거래일
          </Badge>
        }
      >
        <div className="perf-chart-toolbar" role="region" aria-label="추이 차트 지표 및 기간 필터">
          <div className="perf-seg-group" role="group" aria-label="차트 지표 전환">
            <button
              type="button"
              className={`perf-seg-btn${metric === 'returnPct' ? ' active' : ''}`}
              aria-pressed={metric === 'returnPct'}
              onClick={() => setMetric('returnPct')}
            >
              누적 수익률 (%)
            </button>
            <button
              type="button"
              className={`perf-seg-btn${metric === 'equityWon' ? ' active' : ''}`}
              aria-pressed={metric === 'equityWon'}
              onClick={() => setMetric('equityWon')}
            >
              계좌 총평가자산 (원)
            </button>
          </div>

          <div className="perf-seg-group" role="group" aria-label="조회 기간 필터">
            {RANGE_OPTIONS.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`perf-seg-btn${range === id ? ' active' : ''}`}
                aria-pressed={range === id}
                onClick={() => onRangeChange(id)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {hasPlotData ? (
          <ChartErrorBoundary resetKey={`${mode}:${range}:${metric}`} symbolLabel="계좌 수익 추이">
            <Suspense fallback={<div className="perf-chart-loading">추이 차트 모듈 불러오는 중…</div>}>
              <LazyEquityCurveCanvas
                series={series}
                metric={metric}
                baselineEquity={summary.baselineEquity}
              />
            </Suspense>
          </ChartErrorBoundary>
        ) : (
          <Empty title={loading ? '계좌 추이 데이터를 불러오는 중입니다' : '관측된 일별 마감 데이터가 없습니다'}>
            {mode === 'kis'
              ? '자율 모의매매 일일 마감 기록이나 KIS 잔고 전체 조회가 완료되면 누적 수익률 추이가 표시됩니다.'
              : '로컬 DEMO 상태를 확인한 뒤 일별 추이가 표시됩니다.'}
          </Empty>
        )}

        <div className="perf-chart-meta">
          <span>
            수익일 {summary.positiveDays}일 · 손실일 {summary.negativeDays}일 · 보합 {summary.flatDays}일
            {summary.partialDays > 0 ? ` · 부분마감 ${summary.partialDays}일` : ''}
          </span>
          <span>
            기준자산 {fmtWon(summary.baselineEquity)}
            {summary.baselineDay ? ` (${summary.baselineDay})` : ''} · 현재 {fmtWon(summary.currentEquity)}
          </span>
        </div>

        {summary.notices.length > 0 && (
          <ul className="perf-notice-list" aria-label="성과 산출 안내" style={{ marginTop: 10 }}>
            {summary.notices.map((notice, idx) => (
              <li key={idx}>· {notice}</li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="일별 마감 성과 내역"
        action={<Badge>최신순 · {series.length}건</Badge>}
      >
        {descendingSeries.length > 0 ? (
          <div className="table-scroll mobile-records">
            <table role="table" aria-label="일별 마감 성과 표">
              <thead role="rowgroup">
                <tr role="row">
                  <th role="columnheader" scope="col">거래일</th>
                  <th role="columnheader" scope="col">구분</th>
                  <th role="columnheader" scope="col">기준자산</th>
                  <th role="columnheader" scope="col">마감·현재자산</th>
                  <th role="columnheader" scope="col">일 손익</th>
                  <th role="columnheader" scope="col">일 수익률</th>
                  <th role="columnheader" scope="col">누적 수익률</th>
                  <th role="columnheader" scope="col">TWR</th>
                  <th role="columnheader" scope="col">낙폭</th>
                  <th role="columnheader" scope="col">체결 (매수/매도)</th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {descendingSeries.map((pt) => {
                  const dPnl = fmtSignedWon(pt.dailyPnlWon);
                  const dPct = fmtSignedPct(pt.dailyReturnPct);
                  const cPct = fmtSignedPct(pt.cumulativeReturnPct);
                  const twr = fmtSignedPct(pt.twrReturnPct);
                  const dd = fmtSignedPct(pt.drawdownPct);
                  return (
                    <tr role="row" key={pt.day}>
                      <td role="cell" className="number" data-label="거래일">
                        <span className="record-value">{pt.day}</span>
                      </td>
                      <td role="cell" data-label="구분">
                        <span className="record-value">
                          <span className={`perf-completeness-badge ${pt.completeness}`}>
                            {COMPLETENESS_LABELS[pt.completeness]}
                          </span>
                        </span>
                      </td>
                      <td role="cell" className="number" data-label="기준자산">
                        <span className="record-value">{fmtWon(pt.baselineEquity)}</span>
                      </td>
                      <td role="cell" className="number" data-label="마감·현재자산">
                        <span className="record-value">{fmtWon(pt.closingEquity)}</span>
                      </td>
                      <td role="cell" className={`number ${dPnl.cls}`} data-label="일 손익">
                        <span className="record-value">{dPnl.text}</span>
                      </td>
                      <td role="cell" className={`number ${dPct.cls}`} data-label="일 수익률">
                        <span className="record-value">{dPct.text}</span>
                      </td>
                      <td role="cell" className={`number ${cPct.cls}`} data-label="누적 수익률">
                        <span className="record-value">{cPct.text}</span>
                      </td>
                      <td role="cell" className={`number ${twr.cls}`} data-label="TWR">
                        <span className="record-value">{twr.text}</span>
                      </td>
                      <td role="cell" className={`number ${dd.cls}`} data-label="낙폭">
                        <span className="record-value">{dd.text}</span>
                      </td>
                      <td role="cell" className="number" data-label="체결 (매수/매도)">
                        <span className="record-value">
                          {pt.ordersCount}건 ({pt.filledBuyCount}/{pt.filledSellCount})
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="일별 마감 기록이 없습니다">
            관측된 일별 자산 스냅샷이 누적되면 거래일별 손익과 낙폭이 기록됩니다.
          </Empty>
        )}
      </Panel>
    </div>
  );
}
