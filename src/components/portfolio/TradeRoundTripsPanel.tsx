import { useMemo, useRef, useState } from 'react';
import { Download } from 'lucide-react';
import { won } from '../../../shared/model';
import type {
  PerformanceMode,
  PerformanceSummary,
  TradeRoundTrip,
} from '../../../shared/performance';
import { escapeCsvCell } from '../../pages/paper-helpers';
import { Badge, Empty, Panel } from '../ui';

export interface TradeRoundTripsPanelProps {
  mode: PerformanceMode;
  summary: PerformanceSummary;
  roundTrips: readonly TradeRoundTrip[];
  loading?: boolean;
}

type TradeFilter = 'all' | 'win' | 'loss' | 'carryover';
type TradeSort = 'newest' | 'net-desc' | 'net-asc' | 'return-desc' | 'holding-desc';

const MATCH_STATUS_LABELS: Record<TradeRoundTrip['matchStatus'], string> = {
  matched: '매칭 완료',
  partial: '부분 매칭',
  unmatched_carryover: '원가 미확인(이월)',
};

function fmtWon(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '원가 미확인';
  return `${won(value)}원`;
}

function fmtSignedWon(value: number | null): { text: string; cls: string } {
  if (value === null || !Number.isFinite(value)) return { text: '미산출', cls: '' };
  const r = Math.round(value);
  if (r === 0) return { text: '0원', cls: '' };
  return { text: `${r > 0 ? '+' : ''}${won(r)}원`, cls: r > 0 ? 'up' : 'down' };
}

function fmtSignedPct(value: number | null): { text: string; cls: string } {
  if (value === null || !Number.isFinite(value)) return { text: '미산출', cls: '' };
  const r = Math.round(value * 100) / 100;
  if (r === 0) return { text: '0.00%', cls: '' };
  return { text: `${r > 0 ? '+' : ''}${r.toFixed(2)}%`, cls: r > 0 ? 'up' : 'down' };
}

function compareNullableDesc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

function compareNullableAsc(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

function triggerDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * `/portfolio?tab=trades` FIFO 라운드트립 매매 손익·승률 분석 패널.
 * - `unmatched_carryover`(이월 기보유 매도)는 원가 0원 왜곡 없이 별도 분리·고지한다.
 */
export function TradeRoundTripsPanel({
  mode,
  summary,
  roundTrips,
  loading = false,
}: TradeRoundTripsPanelProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<TradeFilter>('all');
  const [sortBy, setSortBy] = useState<TradeSort>('newest');
  const searchRef = useRef<HTMLInputElement>(null);

  const normalizedQuery = query.trim().toLowerCase();

  const visibleRows = useMemo(() => {
    const filtered = roundTrips.filter((rt) => {
      if (
        normalizedQuery &&
        !rt.name.toLowerCase().includes(normalizedQuery) &&
        !rt.code.toLowerCase().includes(normalizedQuery)
      ) {
        return false;
      }
      if (filter === 'win') {
        return rt.matchStatus !== 'unmatched_carryover' && rt.netPnlWon !== null && rt.netPnlWon > 0;
      }
      if (filter === 'loss') {
        return rt.matchStatus !== 'unmatched_carryover' && rt.netPnlWon !== null && rt.netPnlWon < 0;
      }
      if (filter === 'carryover') {
        return rt.matchStatus === 'unmatched_carryover';
      }
      return true;
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === 'newest') {
        const sellDiff = b.sellAt.localeCompare(a.sellAt);
        return sellDiff !== 0 ? sellDiff : b.id.localeCompare(a.id);
      }
      if (sortBy === 'net-desc') return compareNullableDesc(a.netPnlWon, b.netPnlWon);
      if (sortBy === 'net-asc') return compareNullableAsc(a.netPnlWon, b.netPnlWon);
      if (sortBy === 'return-desc') return compareNullableDesc(a.netReturnPct, b.netReturnPct);
      return compareNullableDesc(a.holdingDays, b.holdingDays);
    });
  }, [roundTrips, normalizedQuery, filter, sortBy]);

  const controlsActive = normalizedQuery !== '' || filter !== 'all' || sortBy !== 'newest';

  function resetControls() {
    setQuery('');
    setFilter('all');
    setSortBy('newest');
    searchRef.current?.focus();
  }

  function exportCsv() {
    const headers = [
      '종목코드',
      '종목명',
      '자산구분',
      '매수일',
      '매도일',
      '보유일수',
      '수량',
      '매수평균가',
      '매도평균가',
      '매수금액',
      '매도금액',
      '총손익',
      '추정수수료',
      '추정세금',
      '순손익',
      '순수익률(%)',
      '비용출처',
      '매칭상태',
    ];
    const lines = [
      headers.map(escapeCsvCell).join(','),
      ...visibleRows.map((rt) =>
        [
          rt.code,
          rt.name,
          rt.assetKind,
          rt.buyDay ?? '',
          rt.sellDay,
          rt.holdingDays ?? '',
          rt.qty,
          rt.buyAvgPrice ?? '',
          rt.sellAvgPrice,
          rt.buyAmount ?? '',
          rt.sellAmount,
          rt.grossPnlWon ?? '',
          rt.estimatedFeeWon,
          rt.estimatedTaxWon,
          rt.netPnlWon ?? '',
          rt.netReturnPct ?? '',
          rt.costSource,
          MATCH_STATUS_LABELS[rt.matchStatus],
        ]
          .map((cell) => escapeCsvCell(String(cell)))
          .join(','),
      ),
    ];
    triggerDownload(
      `gon-stock03-trades-${mode}.csv`,
      `\uFEFF${lines.join('\r\n')}`,
      'text/csv;charset=utf-8',
    );
  }

  function exportJson() {
    const payload = {
      mode,
      exportedCount: visibleRows.length,
      summary: {
        closedTradesCount: summary.closedTradesCount,
        winCount: summary.winCount,
        lossCount: summary.lossCount,
        flatCount: summary.flatCount,
        winRatePct: summary.winRatePct,
        profitFactor: summary.profitFactor,
        matchedRealizedGrossPnlWon: summary.matchedRealizedGrossPnlWon,
        matchedRealizedNetPnlWon: summary.matchedRealizedNetPnlWon,
        estimatedTotalCostWon: summary.estimatedTotalCostWon,
        unmatchedSellCount: summary.unmatchedSellCount,
        unmatchedSellQty: summary.unmatchedSellQty,
        unmatchedSellAmountWon: summary.unmatchedSellAmountWon,
        isCashFlowAdjusted: summary.isCashFlowAdjusted,
      },
      roundTrips: visibleRows.map(({ buyRequestIds: _b, sellRequestId: _s, sellOrderId: _o, ...safe }) => safe),
    };
    triggerDownload(
      `gon-stock03-trades-${mode}.json`,
      JSON.stringify(payload, null, 2),
      'application/json;charset=utf-8',
    );
  }

  const realizedNet = fmtSignedWon(summary.matchedRealizedNetPnlWon);
  const realizedGross = fmtSignedWon(summary.matchedRealizedGrossPnlWon);

  return (
    <div className="perf-panel-stack" data-testid="portfolio-trades-panel">
      <section className="perf-kpi-grid" aria-label="FIFO 매매 손익 요약 지표">
        <article className="perf-kpi-card">
          <span className="perf-kpi-label">매칭 실현 순손익 (비용 차감 후)</span>
          <strong className={`perf-kpi-value ${realizedNet.cls}`}>{realizedNet.text}</strong>
          <span className="perf-kpi-sub">
            총손익 {realizedGross.text} · 비용 {won(summary.estimatedTotalCostWon)}원
          </span>
        </article>

        <article className="perf-kpi-card">
          <span className="perf-kpi-label">매칭 승률 (FIFO 완결 기준)</span>
          <strong className="perf-kpi-value">
            {summary.winRatePct !== null ? `${summary.winRatePct.toFixed(1)}%` : '기록 없음'}
          </strong>
          <span className="perf-kpi-sub">
            청산 {summary.closedTradesCount}건 ({summary.winCount}승 · {summary.lossCount}패
            {summary.flatCount > 0 ? ` · ${summary.flatCount}보합` : ''})
          </span>
        </article>

        <article className="perf-kpi-card">
          <span className="perf-kpi-label">손익비 · 평균 익절/손절</span>
          <strong className="perf-kpi-value">
            {summary.profitFactor !== null ? summary.profitFactor.toFixed(2) : '—'}
          </strong>
          <span className="perf-kpi-sub">
            평균 익절 {summary.avgWinWon !== null ? `+${won(summary.avgWinWon)}원` : '—'} · 평균 손절{' '}
            {summary.avgLossWon !== null ? `${won(summary.avgLossWon)}원` : '—'}
          </span>
        </article>

        <article className={`perf-kpi-card${summary.unmatchedSellCount > 0 ? ' is-warn' : ''}`}>
          <span className="perf-kpi-label">이월·원가 미확인 매도 (제외)</span>
          <strong className="perf-kpi-value">{summary.unmatchedSellCount}건</strong>
          <span className="perf-kpi-sub">
            {summary.unmatchedSellQty.toLocaleString('ko-KR')}주 · {won(summary.unmatchedSellAmountWon)}원
          </span>
        </article>
      </section>

      <Panel
        title="FIFO 라운드트립 매매 손익 내역"
        action={<Badge>{mode === 'kis' ? 'KIS 모의' : 'DEMO'} · 전체 {roundTrips.length}건</Badge>}
      >
        {summary.unmatchedSellCount > 0 && (
          <div className="perf-carryover-box" role="status" data-testid="carryover-notice-box">
            <strong>이월 기보유 매도 {summary.unmatchedSellCount}건 원가 미확인 분리 (Fail-Closed)</strong>
            <span>
              로컬 매수 체결 기록이 없는 매도 {summary.unmatchedSellQty.toLocaleString('ko-KR')}주
              (매도금액 {won(summary.unmatchedSellAmountWon)}원)는 매입원가를 0원으로 임의 왜곡하지 않고
              별도 표시합니다. 해당 건은 매칭 실현손익 합계 및 승률 분모에서 제외됩니다.
            </span>
          </div>
        )}

        <div className="perf-trades-controls" role="region" aria-label="매매 손익 검색 및 필터 제어">
          <label className="portfolio-search">
            <span className="sr-only">매매 종목 검색</span>
            <input
              ref={searchRef}
              type="search"
              aria-label="매매 종목 검색"
              placeholder="종목명 또는 코드"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>

          <div className="portfolio-filter-group" role="group" aria-label="매매 결과 필터">
            {([
              ['all', '전체'],
              ['win', '익절'],
              ['loss', '손절'],
              ['carryover', '원가 미확인(이월)'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`portfolio-chip${filter === id ? ' active' : ''}`}
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>

          <label className="portfolio-sort">
            <span className="sr-only">매매 손익 정렬</span>
            <select
              aria-label="매매 손익 정렬"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as TradeSort)}
            >
              <option value="newest">최신 청산순</option>
              <option value="net-desc">순손익 높은 순</option>
              <option value="net-asc">순손익 낮은 순</option>
              <option value="return-desc">수익률 높은 순</option>
              <option value="holding-desc">보유기간 긴 순</option>
            </select>
          </label>

          <div className="perf-trades-export">
            <button
              type="button"
              className="button secondary small-button"
              disabled={visibleRows.length === 0}
              onClick={exportCsv}
            >
              <Download size={13} aria-hidden="true" />
              CSV 내보내기
            </button>
            <button
              type="button"
              className="button secondary small-button"
              disabled={visibleRows.length === 0}
              onClick={exportJson}
            >
              <Download size={13} aria-hidden="true" />
              JSON 내보내기
            </button>
          </div>

          {controlsActive && (
            <div className="portfolio-controls-summary">
              <span>표시 {visibleRows.length}건 / 전체 {roundTrips.length}건</span>
              <button type="button" className="text-link" onClick={resetControls}>
                조건 지우기
              </button>
            </div>
          )}
        </div>

        {roundTrips.length > 0 ? (
          visibleRows.length > 0 ? (
            <div className="table-scroll mobile-records">
              <table role="table" aria-label="FIFO 라운드트립 매매 손익 표">
                <thead role="rowgroup">
                  <tr role="row">
                    <th role="columnheader" scope="col">종목</th>
                    <th role="columnheader" scope="col">매수 → 매도 (보유)</th>
                    <th role="columnheader" scope="col">수량</th>
                    <th role="columnheader" scope="col">매수 / 매도 단가</th>
                    <th role="columnheader" scope="col">총손익</th>
                    <th role="columnheader" scope="col">비용 (수수료+세금)</th>
                    <th role="columnheader" scope="col">순손익</th>
                    <th role="columnheader" scope="col">순수익률</th>
                    <th role="columnheader" scope="col">상태</th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {visibleRows.map((rt) => {
                    const gross = fmtSignedWon(rt.grossPnlWon);
                    const net = fmtSignedWon(rt.netPnlWon);
                    const pct = fmtSignedPct(rt.netReturnPct);
                    const totalCost = rt.estimatedFeeWon + rt.estimatedTaxWon;
                    return (
                      <tr role="row" key={rt.id}>
                        <td role="cell" data-label="종목">
                          <span className="record-value">
                            <span className="stock-name">
                              {rt.name}
                              <small>
                                {rt.code}
                                {rt.assetKind === 'etf' && <span>ETF 면세</span>}
                              </small>
                            </span>
                          </span>
                        </td>
                        <td role="cell" className="number" data-label="매수 → 매도 (보유)">
                          <span className="record-value">
                            {rt.buyDay ? `${rt.buyDay} → ${rt.sellDay}` : `이월 → ${rt.sellDay}`}
                            <span className="cell-small">
                              {rt.holdingDays !== null ? `${rt.holdingDays}일 보유` : '매수일 미확인'}
                            </span>
                          </span>
                        </td>
                        <td role="cell" className="number" data-label="수량">
                          <span className="record-value">{rt.qty.toLocaleString('ko-KR')}주</span>
                        </td>
                        <td role="cell" className="number" data-label="매수 / 매도 단가">
                          <span className="record-value">
                            {rt.buyAvgPrice !== null ? `${won(rt.buyAvgPrice)}원` : '원가 미확인'} /{' '}
                            {won(rt.sellAvgPrice)}원
                            <span className="cell-small">
                              매도 {fmtWon(rt.sellAmount)}
                            </span>
                          </span>
                        </td>
                        <td role="cell" className={`number ${gross.cls}`} data-label="총손익">
                          <span className="record-value">{gross.text}</span>
                        </td>
                        <td role="cell" className="number" data-label="비용 (수수료+세금)">
                          <span className="record-value">
                            {won(totalCost)}원
                            <span className="cell-small">
                              수수료 {won(rt.estimatedFeeWon)} · 세금 {won(rt.estimatedTaxWon)}
                              {rt.costSource === 'estimated' ? ' (추정)' : ''}
                            </span>
                          </span>
                        </td>
                        <td role="cell" className={`number ${net.cls}`} data-label="순손익">
                          <span className="record-value">{net.text}</span>
                        </td>
                        <td role="cell" className={`number ${pct.cls}`} data-label="순수익률">
                          <span className="record-value">{pct.text}</span>
                        </td>
                        <td role="cell" data-label="상태">
                          <span className="record-value">
                            <span className={`perf-status-chip ${rt.matchStatus}`}>
                              {MATCH_STATUS_LABELS[rt.matchStatus]}
                            </span>
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="조건에 맞는 매매 기록이 없습니다">
              <button type="button" className="text-link" onClick={resetControls}>
                조건 지우기
              </button>
            </Empty>
          )
        ) : (
          <Empty title={loading ? '매매 손익 기록을 불러오는 중입니다' : '청산된 매도 체결 기록이 없습니다'}>
            매도 체결이 발생하면 FIFO 선입선출 기준으로 실현손익·비용·승률이 자동 계산됩니다.
          </Empty>
        )}
      </Panel>
    </div>
  );
}
