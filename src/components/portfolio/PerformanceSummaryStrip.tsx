import { Info } from 'lucide-react';
import { won } from '../../../shared/model';
import type {
  PerformanceMode,
  PerformanceRange,
  PerformanceSummary,
} from '../../../shared/performance';

export interface PerformanceSummaryStripProps {
  mode: PerformanceMode;
  range?: PerformanceRange;
  summary: PerformanceSummary;
  loading?: boolean;
}

const RANGE_RETURN_LABEL: Record<PerformanceRange, string> = {
  all: '전체 누적 수익률 (기준 대비 · TWR)',
  '5d': '최근 5거래일 수익률 (기준 대비 · TWR)',
  '20d': '최근 20거래일 수익률 (기준 대비 · TWR)',
  mtd: '이번 달 누적 수익률 (기준 대비 · TWR)',
};

const RANGE_DISCLOSURE_PREFIX: Record<PerformanceRange, string> = {
  all: '관측 시작일',
  '5d': '최근 5거래일 시작',
  '20d': '최근 20거래일 시작',
  mtd: '이번 달 시작',
};

function formatSignedWon(value: number | null): { text: string; tone: 'up' | 'down' | '' } {
  if (value === null || !Number.isFinite(value)) return { text: '관측 전', tone: '' };
  const rounded = Math.round(value);
  if (rounded === 0) return { text: '0원', tone: '' };
  return {
    text: `${rounded > 0 ? '+' : ''}${won(rounded)}원`,
    tone: rounded > 0 ? 'up' : 'down',
  };
}

function formatSignedPct(value: number | null): { text: string; tone: 'up' | 'down' | '' } {
  if (value === null || !Number.isFinite(value)) return { text: '관측 전', tone: '' };
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0) return { text: '0.00%', tone: '' };
  return {
    text: `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}%`,
    tone: rounded > 0 ? 'up' : 'down',
  };
}

/**
 * `/portfolio` 상단에 계좌 전체 누적 수익률(관측 기준 + TWR), 실현+평가 손익 분해,
 * 매칭 승률·손익비(이월 미확인 건수 안내), 최대 낙폭(MDD)·당일 손익을 표시하는 요약 스트립.
 */
export function PerformanceSummaryStrip({
  mode,
  range = 'all',
  summary,
  loading = false,
}: PerformanceSummaryStripProps) {
  const totalPct = formatSignedPct(summary.totalReturnPct);
  const totalPnl = formatSignedWon(summary.totalPnlWon);
  const twrPct = formatSignedPct(summary.twrReturnPct);
  const realizedNet = formatSignedWon(summary.matchedRealizedNetPnlWon);
  const unrealized = formatSignedWon(summary.unrealizedPnlWon);
  const combined = formatSignedWon(summary.combinedPnlWon);
  const dailyPnl = formatSignedWon(summary.dailyPnlWon);
  const dailyPct = formatSignedPct(summary.dailyReturnPct);
  const mddPct = formatSignedPct(summary.maxDrawdownPct);

  const disclosurePrefix = RANGE_DISCLOSURE_PREFIX[range];
  const disclosureText = summary.baselineDay
    ? `${disclosurePrefix}(${summary.baselineDay}) 기준 · 입출금 미조정`
    : `${disclosurePrefix} 기준 · 입출금 미조정`;

  return (
    <section
      className="perf-summary-strip"
      aria-label="계좌 누적 성과 요약"
      aria-busy={loading || undefined}
    >
      <div className="perf-summary-head">
        <div className="perf-summary-title">
          <span>{mode === 'kis' ? 'KIS 모의 계좌 누적 성과' : '로컬 DEMO 계좌 누적 성과'}</span>
          {summary.observedDays > 0 && (
            <span className="muted">관측 {summary.observedDays}거래일</span>
          )}
        </div>
        <span className="perf-disclosure-badge" data-testid="perf-cashflow-disclosure">
          <Info size={13} aria-hidden="true" />
          {disclosureText}
        </span>
      </div>

      <div className="perf-kpi-grid">
        <article className="perf-kpi-card">
          <span className="perf-kpi-label">{RANGE_RETURN_LABEL[range]}</span>
          <strong className={`perf-kpi-value ${totalPct.tone}`}>
            {totalPct.text}
          </strong>
          <span className="perf-kpi-sub">
            누적 손익 {totalPnl.text} · TWR {twrPct.text}
          </span>
        </article>

        <article className="perf-kpi-card">
          <span className="perf-kpi-label">실현 + 평가 손익 분해</span>
          <strong
            className={`perf-kpi-value ${summary.combinedPnlWon !== null ? combined.tone : realizedNet.tone}`}
          >
            {summary.combinedPnlWon !== null ? combined.text : realizedNet.text}
          </strong>
          <span className="perf-kpi-sub">
            매칭 실현 {realizedNet.text} · 보유 평가 {summary.unrealizedPnlWon !== null ? unrealized.text : '미확인'}
          </span>
        </article>

        <article className={`perf-kpi-card${summary.unmatchedSellCount > 0 ? ' is-warn' : ''}`}>
          <span className="perf-kpi-label">매칭 승률 · 손익비 (FIFO)</span>
          <strong className="perf-kpi-value">
            {summary.winRatePct !== null ? `${summary.winRatePct.toFixed(1)}%` : '매칭 기록 없음'}
          </strong>
          <span className="perf-kpi-sub">
            {summary.closedTradesCount > 0
              ? `${summary.winCount}승 ${summary.lossCount}패${summary.flatCount > 0 ? ` ${summary.flatCount}보합` : ''} · 손익비 ${summary.profitFactor !== null ? summary.profitFactor.toFixed(2) : '—'}`
              : '매칭 완료 청산 0건'}
            {summary.unmatchedSellCount > 0
              ? ` · 이월 미확인 ${summary.unmatchedSellCount}건 제외`
              : ''}
          </span>
        </article>

        <article className="perf-kpi-card">
          <span className="perf-kpi-label">최대 낙폭(MDD) · 당일 손익</span>
          <strong className={`perf-kpi-value ${mddPct.tone}`}>
            {summary.maxDrawdownPct !== null ? mddPct.text : '관측 전'}
          </strong>
          <span className="perf-kpi-sub">
            {summary.maxDrawdownDay ? `MDD ${summary.maxDrawdownDay} · ` : ''}
            당일 {dailyPnl.text} ({dailyPct.text})
          </span>
        </article>
      </div>
    </section>
  );
}
