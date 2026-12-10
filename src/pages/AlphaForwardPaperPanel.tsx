import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type {
  AlphaForwardPaperDailySeriesPoint,
  AlphaForwardPaperDashboardResponse,
  AlphaForwardPaperFrozenRulesSummary,
  AlphaForwardPaperHoldingStatus,
  AlphaForwardPaperSleeveView,
} from '../../shared/research/alpha-forward-paper-view';
import type { ForwardSlippageBps } from '../../shared/research/alpha-forward-paper-types';
import './AlphaForwardPaperPanel.css';

const VIEW_FETCH_TIMEOUT_MS = 10_000;
const TIER_ORDER: readonly ForwardSlippageBps[] = [10, 5];

function fmtPct(value: number, digits = 2): string {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  const clean = Object.is(rounded, -0) || Math.abs(rounded) === 0 ? 0 : rounded;
  return `${clean > 0 ? '+' : ''}${clean.toFixed(digits)}%`;
}

function fmtPctPt(value: number, digits = 2): string {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  const clean = Object.is(rounded, -0) || Math.abs(rounded) === 0 ? 0 : rounded;
  return `${clean > 0 ? '+' : ''}${clean.toFixed(digits)}%p`;
}

function fmtMdd(drawdownPct: number): string {
  const rounded = Math.round(Math.max(0, drawdownPct) * 100) / 100;
  return rounded === 0 ? '0.00%' : `-${rounded.toFixed(2)}%`;
}

function fmtWon(value: number): string {
  const rounded = Math.round(value);
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return `${clean.toLocaleString('ko-KR')}원`;
}

function fmtSignedWon(value: number): string {
  const rounded = Math.round(value);
  const clean = Object.is(rounded, -0) ? 0 : rounded;
  return `${clean > 0 ? '+' : ''}${clean.toLocaleString('ko-KR')}원`;
}

function toneClass(value: number): 'afp-pos' | 'afp-neg' | 'afp-neutral' {
  if (value > 1e-9) return 'afp-pos';
  if (value < -1e-9) return 'afp-neg';
  return 'afp-neutral';
}

function statusTagClass(status: AlphaForwardPaperHoldingStatus): string {
  if (status === 'CORP_ACTION_HOLD') return 'afp-status-tag afp-status-hold';
  if (status === 'HALTED') return 'afp-status-tag afp-status-halted';
  return 'afp-status-tag afp-status-normal';
}

function FrozenRulesSection({ rules }: { readonly rules: AlphaForwardPaperFrozenRulesSummary }) {
  const eokAdv = (rules.minEntry60dMedianAdvWon / 100_000_000).toFixed(0);
  return (
    <section className="afp-panel" aria-labelledby="afp-sec-frozen-rules">
      <div className="afp-panel-head">
        <div>
          <h2 id="afp-sec-frozen-rules">사전 등록 동결 규칙</h2>
          <p className="afp-panel-sub">
            버전 {rules.versionId} · 규칙 해시{' '}
            <span className="afp-code-mono">{rules.configFreezeSha256.slice(0, 16)}</span> · 계좌 간
            자금 이체 0원
          </p>
        </div>
      </div>

      <div className="afp-rules-grid">
        <article className="afp-rule-card" aria-labelledby="afp-rule-sleeve-a">
          <h3 id="afp-rule-sleeve-a">{rules.sleeveA.title}</h3>
          <ul className="afp-rule-list">
            <li>
              초기 배정 자본: <strong>{fmtWon(rules.sleeveA.initialCapitalWon)}</strong> (무이체
              독립 운용)
            </li>
            <li>
              동결 유니버스: {rules.sleeveA.universeLabel} 중 상위{' '}
              <strong>Top {rules.sleeveA.topN}</strong>
            </li>
            <li>계좌·세제: {rules.sleeveA.accountLabel}</li>
            <li>
              유동성 가드: 60일 중앙값 거래대금 {eokAdv}억 원 이상 · 일간 20일 거래대금{' '}
              {rules.maxDailyAdvPct.toFixed(1)}% 상한
            </li>
          </ul>
        </article>

        <article className="afp-rule-card" aria-labelledby="afp-rule-sleeve-b">
          <h3 id="afp-rule-sleeve-b">{rules.sleeveB.title}</h3>
          <ul className="afp-rule-list">
            <li>
              초기 배정 자본: <strong>{fmtWon(rules.sleeveB.initialCapitalWon)}</strong> (무이체
              독립 운용)
            </li>
            <li>
              동결 유니버스: {rules.sleeveB.universeLabel} 중 상위{' '}
              <strong>Top {rules.sleeveB.topN}</strong>
            </li>
            <li>계좌·세제: {rules.sleeveB.accountLabel}</li>
            <li>
              리밸런싱 주기: {rules.rebalanceEveryTradingDays}거래일 간격 · 허용 밴드{' '}
              {rules.rebalanceBandPctPt.toFixed(1)}%p
            </li>
          </ul>
        </article>

        <article className="afp-rule-card" aria-labelledby="afp-rule-gates">
          <h3 id="afp-rule-gates">244거래일 판정 및 안전장치</h3>
          <ul className="afp-rule-list">
            <li>
              검증 일정: 6개월 중간 심사 ({rules.evaluationGates.interimTradingDays}거래일) ·
              12개월 최종 판정 ({rules.evaluationGates.finalTradingDays}거래일)
            </li>
            <li>
              단일 주 지표 (10bp ΔR_244): 사전 등록 예측 밴드{' '}
              <strong>
                [{fmtPctPt(rules.evaluationGates.finalP10ExcessPctPt)},{' '}
                {fmtPctPt(rules.evaluationGates.finalP90ExcessPctPt)}]
              </strong>{' '}
              (중앙값 {fmtPctPt(rules.evaluationGates.finalMedianExcessPctPt)})
            </li>
            <li>
              최대 낙폭 킬스위치: 슬리브 A{' '}
              {rules.killSwitchThresholds.sleeveAMaxMdd10bpPct.toFixed(0)}% · 슬리브 B{' '}
              {rules.killSwitchThresholds.sleeveBPensionMaxMdd10bpPct.toFixed(0)}% · 합산{' '}
              {rules.killSwitchThresholds.combinedAbMaxMdd10bpPct.toFixed(0)}%
            </li>
          </ul>
        </article>

        <article className="afp-rule-card" aria-labelledby="afp-rule-startup">
          <h3 id="afp-rule-startup">초기 시작 안내</h3>
          <ol className="afp-rule-list">
            {rules.startupProcedure.map((step, idx) => (
              <li key={idx}>{step}</li>
            ))}
          </ol>
        </article>
      </div>
    </section>
  );
}

function CumulativeReturnSvgChart({
  series,
  slippageBps,
}: {
  readonly series: readonly AlphaForwardPaperDailySeriesPoint[];
  readonly slippageBps: ForwardSlippageBps;
}) {
  const width = 820;
  const height = 240;
  const padLeft = 58;
  const padRight = 24;
  const padTop = 18;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  if (series.length < 2) {
    const midY = padTop + plotH / 2;
    return (
      <div className="afp-chart-wrap">
        <svg
          className="afp-chart-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-labelledby="afp-svg-empty-title afp-svg-empty-desc"
        >
          <title id="afp-svg-empty-title">일별 누적 수익률 추이 대기 화면</title>
          <desc id="afp-svg-empty-desc">
            첫 거래일 장후 정산 이후 누적 수익률 곡선을 그립니다.
          </desc>
          <line
            x1={padLeft}
            y1={midY}
            x2={width - padRight}
            y2={midY}
            stroke="#cbd8df"
            strokeDasharray="4 4"
          />
          <text x={width / 2} y={midY - 10} textAnchor="middle" fill="#364d59" fontSize="12.5">
            첫 거래일 장후 정산 이후 누적 수익률 곡선을 그립니다.
          </text>
        </svg>
      </div>
    );
  }

  let minVal = 0;
  let maxVal = 0;
  for (const pt of series) {
    minVal = Math.min(minVal, pt.combinedReturnPct, pt.bm3ReturnPct);
    maxVal = Math.max(maxVal, pt.combinedReturnPct, pt.bm3ReturnPct);
  }
  const span = Math.max(1, maxVal - minVal);
  const yMin = minVal - span * 0.12;
  const yMax = maxVal + span * 0.12;
  const yRange = Math.max(1e-6, yMax - yMin);

  const toX = (idx: number): number =>
    padLeft + (idx / Math.max(1, series.length - 1)) * plotW;
  const toY = (pct: number): number =>
    padTop + ((yMax - pct) / yRange) * plotH;

  const combinedPoints = series
    .map((pt, i) => `${toX(i).toFixed(1)},${toY(pt.combinedReturnPct).toFixed(1)}`)
    .join(' ');
  const bm3Points = series
    .map((pt, i) => `${toX(i).toFixed(1)},${toY(pt.bm3ReturnPct).toFixed(1)}`)
    .join(' ');

  const yTicks = [yMax, (yMax + yMin) / 2, yMin];
  const zeroY = toY(0);
  const firstPt = series[0]!;
  const midPt = series[Math.floor((series.length - 1) / 2)]!;
  const lastPt = series[series.length - 1]!;

  return (
    <div className="afp-chart-wrap">
      <svg
        className="afp-chart-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-labelledby="afp-svg-title afp-svg-desc"
      >
        <title id="afp-svg-title">
          {slippageBps}bp 기준 2계좌 합산 및 무이체 BM-3 누적 수익률 추이
        </title>
        <desc id="afp-svg-desc">
          {firstPt.date}부터 {lastPt.date}까지 2계좌 합산 {fmtPct(lastPt.combinedReturnPct)}, 무이체
          BM-3 {fmtPct(lastPt.bm3ReturnPct)} 누적 수익률 비교 차트입니다.
        </desc>

        {yTicks.map((tick, idx) => {
          const y = toY(tick);
          return (
            <g key={idx}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="#e6eef2"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                fill="#425864"
                fontSize="11"
              >
                {fmtPct(tick, 1)}
              </text>
            </g>
          );
        })}

        {zeroY >= padTop && zeroY <= padTop + plotH && (
          <line
            x1={padLeft}
            y1={zeroY}
            x2={width - padRight}
            y2={zeroY}
            stroke="#9fb5c2"
            strokeWidth="1.2"
          />
        )}

        <polyline
          fill="none"
          stroke="#475c68"
          strokeWidth="2.1"
          strokeDasharray="6 4"
          points={bm3Points}
        />
        <polyline
          fill="none"
          stroke="#076e63"
          strokeWidth="2.6"
          points={combinedPoints}
        />

        <circle
          cx={toX(series.length - 1)}
          cy={toY(lastPt.bm3ReturnPct)}
          r="3.5"
          fill="#475c68"
        />
        <circle
          cx={toX(series.length - 1)}
          cy={toY(lastPt.combinedReturnPct)}
          r="4"
          fill="#076e63"
        />

        <text x={padLeft} y={height - 10} textAnchor="start" fill="#425864" fontSize="11">
          {firstPt.date}
        </text>
        {series.length > 2 && (
          <text
            x={toX(Math.floor((series.length - 1) / 2))}
            y={height - 10}
            textAnchor="middle"
            fill="#425864"
            fontSize="11"
          >
            {midPt.date}
          </text>
        )}
        <text
          x={width - padRight}
          y={height - 10}
          textAnchor="end"
          fill="#425864"
          fontSize="11"
        >
          {lastPt.date}
        </text>
      </svg>
    </div>
  );
}

function SleeveHoldingsSection({
  sleeve,
  headingId,
  headingText,
  captionText,
}: {
  readonly sleeve: AlphaForwardPaperSleeveView;
  readonly headingId: string;
  readonly headingText: string;
  readonly captionText: string;
}) {
  return (
    <section className="afp-panel" aria-labelledby={headingId}>
      <div className="afp-panel-head">
        <div>
          <h2 id={headingId}>{headingText}</h2>
          <p className="afp-panel-sub">{sleeve.accountLabel}</p>
        </div>
        <span className={`afp-pill ${toneClass(sleeve.totalReturnPct)}`}>
          {fmtPct(sleeve.totalReturnPct)} · {fmtWon(sleeve.equityWon)}
        </span>
      </div>

      <div className="afp-sleeve-metrics">
        <span>
          현금 <strong>{fmtWon(sleeve.cashWon)}</strong> ({sleeve.cashWeightPct.toFixed(1)}%)
        </span>
        <span>
          미수배당 <strong>{fmtWon(sleeve.receivableDivWon)}</strong>
        </span>
        <span>
          종목 평가액 <strong>{fmtWon(sleeve.marketValueWon)}</strong>
        </span>
        <span>
          최대 낙폭 <strong>{fmtMdd(sleeve.maxDrawdownPct)}</strong> (한도{' '}
          {sleeve.mddKillLimitPct.toFixed(0)}%)
        </span>
      </div>

      <div className="afp-table-wrap">
        <table className="afp-table">
          <caption>{captionText}</caption>
          <thead>
            <tr>
              <th scope="col">종목</th>
              <th scope="col" className="num">
                보유 수량
              </th>
              <th scope="col" className="num">
                미상장 잠금
              </th>
              <th scope="col" className="num">
                원시 평가가
              </th>
              <th scope="col" className="num">
                평가 금액
              </th>
              <th scope="col" className="num">
                비중
              </th>
              <th scope="col">상태</th>
            </tr>
          </thead>
          <tbody>
            {sleeve.holdings.length === 0 ? (
              <tr>
                <td colSpan={7}>현재 보유 종목이 없습니다 (전액 현금 대기).</td>
              </tr>
            ) : (
              sleeve.holdings.map((row) => (
                <tr key={row.code}>
                  <td>
                    <span className="afp-code-mono">{row.code}</span> {row.name}
                  </td>
                  <td className="num">{row.qty.toLocaleString('ko-KR')}</td>
                  <td className="num">{row.unlistedLockedQty.toLocaleString('ko-KR')}</td>
                  <td className="num">{fmtWon(row.rawMarkPriceWon)}</td>
                  <td className="num">{fmtWon(row.marketValueWon)}</td>
                  <td className="num">{row.weightPct.toFixed(1)}%</td>
                  <td>
                    <span className={statusTagClass(row.status)}>{row.statusLabel}</span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function AlphaForwardPaperPanel({ isActive = true }: { readonly isActive?: boolean }) {
  const [data, setData] = useState<AlphaForwardPaperDashboardResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [selectedBps, setSelectedBps] = useState<ForwardSlippageBps>(10);
  const fetchSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadForwardPaperView = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++fetchSeqRef.current;

    setLoading(true);
    setErrorMsg('');
    try {
      const timeout = AbortSignal.timeout(VIEW_FETCH_TIMEOUT_MS);
      const res = await fetch('/api/research/alpha-forward-paper', {
        method: 'GET',
        signal: AbortSignal.any([controller.signal, timeout]),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const parsed = (await res.json()) as AlphaForwardPaperDashboardResponse;
      if (seq !== fetchSeqRef.current || controller.signal.aborted) return;
      setData(parsed);
    } catch {
      if (seq !== fetchSeqRef.current || controller.signal.aborted) return;
      setErrorMsg('전진 검증 원장을 읽지 못했습니다. 잠시 뒤 다시 시도하십시오.');
    } finally {
      if (seq === fetchSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    void loadForwardPaperView();
    return () => {
      abortRef.current?.abort();
    };
  }, [isActive, loadForwardPaperView]);

  function handleTierTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx = idx;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % TIER_ORDER.length;
    else if (event.key === 'ArrowLeft')
      nextIdx = (idx - 1 + TIER_ORDER.length) % TIER_ORDER.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = TIER_ORDER.length - 1;
    else return;
    event.preventDefault();
    const nextBps = TIER_ORDER[nextIdx]!;
    setSelectedBps(nextBps);
    document.getElementById(`afp-tier-tab-${nextBps}`)?.focus();
  }

  const chainHealthy =
    data?.initialized === true &&
    data.integrity.chainValid &&
    data.integrity.corruptTailFiles.length === 0;

  const isCorruptUnreadable =
    data?.initialized === true &&
    (!data.integrity.chainValid || data.progress.lifecycleStatus === 'corrupt_unreadable') &&
    data.progress.runId === null;

  const topStatusPill: { readonly className: string; readonly label: string } | null = (() => {
    if (!data) return null;
    if (!data.initialized) {
      return { className: 'afp-pill', label: '원장 미개시' };
    }
    if (!chainHealthy) {
      return { className: 'afp-pill afp-pill-danger', label: '해시 체인 경보' };
    }
    if (
      data.alerts.killSwitch.triggered ||
      data.progress.lifecycleStatus === 'halted_kill_switch'
    ) {
      return { className: 'afp-pill afp-pill-danger', label: '킬스위치 정지' };
    }
    if (data.progress.lifecycleStatus === 'paused_ops_inspection') {
      return { className: 'afp-pill afp-pill-warn', label: '운영 점검 보류' };
    }
    if (data.progress.lifecycleStatus === 'paused_witness_outage') {
      return { className: 'afp-pill afp-pill-warn', label: '증인 누락 보류' };
    }
    if (data.integrity.orphanWarnings.length > 0) {
      return { className: 'afp-pill afp-pill-warn', label: '미완결 레코드 주의' };
    }
    if (data.progress.lifecycleStatus === 'completed_244d') {
      return {
        className: 'afp-pill afp-pill-ok',
        label: `244일 검증 완주 (#${data.integrity.recordCount})`,
      };
    }
    return {
      className: 'afp-pill afp-pill-ok',
      label: `해시 체인 정상 (#${data.integrity.recordCount})`,
    };
  })();

  const hasActiveAlerts =
    data?.initialized === true &&
    (!data.integrity.chainValid ||
      data.integrity.corruptTailFiles.length > 0 ||
      data.alerts.killSwitch.triggered ||
      data.progress.lifecycleStatus === 'paused_ops_inspection' ||
      data.progress.lifecycleStatus === 'paused_witness_outage' ||
      data.progress.lifecycleStatus === 'completed_244d' ||
      data.integrity.orphanWarnings.length > 0 ||
      data.alerts.interim122dTriggered ||
      data.alerts.overheatedThemeP90Warning ||
      data.alerts.pendingCorporateActionHolds.length > 0 ||
      data.alerts.quarantinedUniverseSuspects.length > 0);

  return (
    <div className="afp-root" aria-busy={loading}>
      {/* 최상단 고정 안전 배너 (<main> 하위 유효 region 랜드마크 · 실거래 계좌 혼동 원천 차단) */}
      <section className="afp-safety-header" aria-label="모의 전진 검증 안전 경계 안내">
        <div className="afp-safety-main">
          <div className="afp-safety-badge-row">
            <span className="afp-safety-badge">모의 전진 검증 · 실거래 미연결</span>
            {topStatusPill && (
              <span className={topStatusPill.className}>{topStatusPill.label}</span>
            )}
            {data && data.initialized && (
              <span
                className={
                  data.progress.latestWitnessStatus === 'external_anchored'
                    ? 'afp-pill afp-pill-ok'
                    : data.progress.latestWitnessStatus === 'local_only'
                      ? 'afp-pill afp-pill-neutral'
                      : 'afp-pill afp-pill-warn'
                }
              >
                {data.progress.latestWitnessStatusLabel}
              </span>
            )}
            {data && (
              <span className="afp-pill afp-code-mono">
                동결 해시 {data.frozenRules.configFreezeSha256.slice(0, 12)}
              </span>
            )}
          </div>
          <p className="afp-safety-notice">
            주문 API를 호출하지 않는 장후 그림자 원장입니다. 실거래 계좌 잔고는 변하지 않습니다.
          </p>
        </div>

        <div className="afp-safety-actions">
          <button
            type="button"
            className="afp-refresh-btn"
            disabled={loading}
            onClick={() => void loadForwardPaperView()}
          >
            원장 다시 읽기
          </button>
        </div>
      </section>

      {errorMsg && (
        <div className="afp-alert afp-alert-danger" role="alert">
          <h2>원장 조회 오류</h2>
          <p>{errorMsg}</p>
        </div>
      )}

      {data && !data.initialized && (
        <>
          <div className="afp-empty-banner" role="status">
            <h2>사전 등록 전진 검증 대기</h2>
            <p>
              봉인된 원장이 아직 없습니다. 장후 배치 실행 뒤 정산을 표시합니다.
            </p>
          </div>
          <FrozenRulesSection rules={data.frozenRules} />
        </>
      )}

      {data && data.initialized && (
        <>
          {/* 활성 경보 영역: 해시 변조 · 킬스위치 · 운영/증인 보류 · 고아 레코드 · 기업행위 보류 */}
          {hasActiveAlerts && (
            <div className="afp-alerts-stack">
              {(!data.integrity.chainValid || data.integrity.corruptTailFiles.length > 0) && (
                <div className="afp-alert afp-alert-danger" role="alert">
                  <h2>해시 체인 무결성 경보</h2>
                  <p>
                    {data.integrity.tamperError ??
                      `절단 꼬리 검역 파일(${data.integrity.corruptTailFiles.join(', ')})을 수동 점검하십시오.`}
                  </p>
                </div>
              )}

              {data.alerts.killSwitch.triggered && (
                <div className="afp-alert afp-alert-danger" role="alert">
                  <h2>자동 중단 킬스위치 발동</h2>
                  <p>
                    {data.alerts.killSwitch.reasonLabel ?? '한도 초과 정지'} ·{' '}
                    {data.alerts.killSwitch.detail ??
                      '사전 등록 임계치 초과로 원장을 정지했습니다.'}
                  </p>
                </div>
              )}

              {data.progress.lifecycleStatus === 'paused_ops_inspection' && (
                <div className="afp-alert afp-alert-warn" role="alert">
                  <h2>운영 점검 보류 경보</h2>
                  <p>
                    {data.progress.haltReason ??
                      '봉인 누락 한도를 초과해 수동 운영 점검 전까지 정산을 보류합니다.'}
                  </p>
                </div>
              )}

              {data.progress.lifecycleStatus === 'paused_witness_outage' && (
                <div className="afp-alert afp-alert-warn" role="alert">
                  <h2>외부 증인 연속 누락 보류</h2>
                  <p>
                    {data.progress.haltReason ??
                      '외부 증인 영수증이 연속 누락되어 채널 복구 전까지 정산을 보류합니다.'}
                  </p>
                </div>
              )}

              {data.integrity.orphanWarnings.length > 0 && (
                <div className="afp-alert afp-alert-warn" role="alert">
                  <h2>미완결 사전 레코드 감지</h2>
                  <ul>
                    {data.integrity.orphanWarnings.map((warning, idx) => (
                      <li key={idx}>{warning}</li>
                    ))}
                  </ul>
                </div>
              )}

              {data.alerts.interim122dTriggered && (
                <div className="afp-alert afp-alert-warn" role="alert">
                  <h2>122거래일 중간 심사 경보</h2>
                  <p>6개월 중간 심사 임계치를 이탈하여 조기 모형 점검이 필요합니다.</p>
                </div>
              )}

              {data.alerts.pendingCorporateActionHolds.length > 0 && (
                <div className="afp-alert afp-alert-warn" role="alert">
                  <h2>미검증 기업행위 보류 경보</h2>
                  <ul>
                    {data.alerts.pendingCorporateActionHolds.map((hold) => (
                      <li key={hold.code}>
                        <strong>
                          {hold.code} {hold.name}
                        </strong>{' '}
                        (감지일 {hold.detectedDate} · 동결 원시 종가 {fmtWon(hold.frozenRawClose)}) —{' '}
                        {hold.reason}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {data.progress.lifecycleStatus === 'completed_244d' && (
                <div className="afp-alert afp-alert-info" role="status">
                  <h2>244거래일 전진 검증 완주</h2>
                  <p>최종 판정 결과: {data.alerts.verdictLabel}</p>
                </div>
              )}

              {data.alerts.overheatedThemeP90Warning && (
                <div className="afp-alert afp-alert-info" role="status">
                  <h2>예측 밴드 상단 과열 주의</h2>
                  <p>초과수익률이 상단(+33.80%p)을 넘어 특정 테마 편중 점검이 필요합니다.</p>
                </div>
              )}

              {data.alerts.quarantinedUniverseSuspects.length > 0 && (
                <div className="afp-alert afp-alert-info" role="status">
                  <h2>비보유 후보 이상치 격리</h2>
                  <p>
                    당일 신규 매수 후보에서 자동 격리된 비보유 이상치 종목:{' '}
                    {data.alerts.quarantinedUniverseSuspects
                      .map((s) => `${s.code} ${s.name}`)
                      .join(', ')}
                  </p>
                </div>
              )}
            </div>
          )}

          {isCorruptUnreadable ? (
            <section className="afp-panel" aria-labelledby="afp-sec-recovery">
              <div className="afp-panel-head">
                <div>
                  <h2 id="afp-sec-recovery">정본 체인 복구 안내</h2>
                  <p className="afp-panel-sub">
                    정본 체인 무결성이 깨져 자산 요약을 숨겼습니다. 복구 명령으로 원장을 먼저
                    점검하십시오.
                  </p>
                </div>
              </div>
            </section>
          ) : (
            <>
              {/* 10bp 판정 기준 / 5bp 참고 기준 전환 탭 */}
          <div className="afp-tier-bar">
            <div className="afp-tier-tablist" role="tablist" aria-label="슬리피지 기준 선택">
              <button
                id="afp-tier-tab-10"
                type="button"
                role="tab"
                aria-selected={selectedBps === 10}
                aria-controls="afp-tier-tabpanel"
                tabIndex={selectedBps === 10 ? 0 : -1}
                className={selectedBps === 10 ? 'afp-tier-tab active' : 'afp-tier-tab'}
                onClick={() => setSelectedBps(10)}
                onKeyDown={(e) => handleTierTabKeyDown(e, 0)}
              >
                10bp 판정 기준
              </button>
              <button
                id="afp-tier-tab-5"
                type="button"
                role="tab"
                aria-selected={selectedBps === 5}
                aria-controls="afp-tier-tabpanel"
                tabIndex={selectedBps === 5 ? 0 : -1}
                className={selectedBps === 5 ? 'afp-tier-tab active' : 'afp-tier-tab'}
                onClick={() => setSelectedBps(5)}
                onKeyDown={(e) => handleTierTabKeyDown(e, 1)}
              >
                5bp 참고 기준
              </button>
            </div>
            <span className="afp-tier-caption">
              런 ID <span className="afp-code-mono">{data.progress.runId ?? '-'}</span> · 편도
              수수료 {data.frozenRules.feeBps}bp · 매도 거래세 주식{' '}
              {data.frozenRules.stockSellTransactionTaxBps}bp / 상장지수펀드{' '}
              {data.frozenRules.etfSellTransactionTaxBps}bp
            </span>
          </div>

          {(() => {
            const activeTier = selectedBps === 10 ? data.tiers.bps10 : data.tiers.bps5;
            return (
              <div
                id="afp-tier-tabpanel"
                className="afp-tier-tabpanel"
                role="tabpanel"
                aria-labelledby={`afp-tier-tab-${selectedBps}`}
              >
                {/* 4대 핵심 요약 카드 */}
                <div className="afp-kpi-grid">
                  <article className="afp-kpi-card" aria-label="검증 진행 거래일">
                    <span className="afp-kpi-label">검증 진행 거래일</span>
                    <strong className="afp-kpi-value">
                      {data.progress.settledTradingDays} / {data.progress.targetTradingDays}일
                    </strong>
                    <span className="afp-kpi-sub">
                      {data.progress.pendingRebalanceTargetExecDate
                        ? `정기 리밸런싱 봉인 완료 (체결일 ${data.progress.pendingRebalanceTargetExecDate})`
                        : `다음 리밸런싱 스텝 #${data.progress.nextRebalanceStepIndex} (${data.progress.tradingDaysUntilNextRebalance}거래일 남음)`}
                    </span>
                    <span className="afp-kpi-sub">
                      시작일 {data.progress.startedDate ?? '-'} · 누락 이월{' '}
                      {data.progress.missedSealCount}/{data.progress.maxMissedSealCount}회
                    </span>
                  </article>

                  <article className="afp-kpi-card" aria-label="2계좌 합산 누적 수익률">
                    <span className="afp-kpi-label">2계좌 합산 누적 수익률</span>
                    <strong
                      className={`afp-kpi-value ${toneClass(activeTier.combined.totalReturnPct)}`}
                    >
                      {fmtPct(activeTier.combined.totalReturnPct)}
                    </strong>
                    <span className="afp-kpi-sub">
                      합산 평가액 {fmtWon(activeTier.combined.equityWon)} · BM-3 대비{' '}
                      <strong className={toneClass(activeTier.predictionBand.deltaRPctPt)}>
                        {fmtPctPt(activeTier.predictionBand.deltaRPctPt)}
                      </strong>
                    </span>
                    <span className="afp-kpi-sub">{activeTier.predictionBand.positionLabel}</span>
                  </article>

                  <article className="afp-kpi-card" aria-label="최대 낙폭 및 여유폭">
                    <span className="afp-kpi-label">최대 낙폭 및 여유폭</span>
                    <strong className="afp-kpi-value">
                      {fmtMdd(activeTier.combined.maxDrawdownPct)}
                    </strong>
                    <span className="afp-kpi-sub">
                      합산 킬스위치 여유{' '}
                      <strong>{activeTier.combined.mddHeadroomPctPt.toFixed(2)}%p</strong> (상한{' '}
                      {activeTier.combined.mddKillLimitPct.toFixed(0)}%)
                    </span>
                    <span className="afp-kpi-sub">
                      슬리브 A {fmtMdd(activeTier.sleeveA.maxDrawdownPct)} · 슬리브 B{' '}
                      {fmtMdd(activeTier.sleeveB.maxDrawdownPct)}
                    </span>
                  </article>

                  <article className="afp-kpi-card" aria-label="절세 효과 및 무결성">
                    <span className="afp-kpi-label">절세 효과 및 무결성</span>
                    <strong
                      className={`afp-kpi-value ${toneClass(
                        activeTier.comparisons.singleGeneral385.taxSavedWon,
                      )}`}
                    >
                      {fmtSignedWon(activeTier.comparisons.singleGeneral385.taxSavedWon)}
                    </strong>
                    <span className="afp-kpi-sub">
                      38.5% 단일 일반계좌 대비 절세 · 체인{' '}
                      <strong>{chainHealthy ? '무결성 정상' : '무결성 경보'}</strong>
                    </span>
                    <span className="afp-kpi-sub">
                      IRP 70% 대조군 {fmtPct(activeTier.comparisons.irp70Cap.totalReturnPct)} (
                      {fmtWon(activeTier.comparisons.irp70Cap.equityWon)})
                    </span>
                  </article>
                </div>

                {/* 패시브 기준선 3종 및 단일 일반계좌 대조 스트립 */}
                <div className="afp-bm-strip" role="region" aria-label="패시브 기준선 및 세제 대조군 비교">
                  <div className="afp-bm-item">
                    <span className="afp-bm-title">
                      BM-1 {activeTier.benchmarks.bm1Kodex200.name}
                    </span>
                    <span className="afp-bm-val">
                      {fmtPct(activeTier.benchmarks.bm1Kodex200.totalReturnPct)} · 초과{' '}
                      {fmtPctPt(activeTier.benchmarks.bm1Kodex200.excessReturnPctPt)}
                    </span>
                  </div>
                  <div className="afp-bm-item">
                    <span className="afp-bm-title">
                      BM-2 {activeTier.benchmarks.bm2TigerSpx.name}
                    </span>
                    <span className="afp-bm-val">
                      {fmtPct(activeTier.benchmarks.bm2TigerSpx.totalReturnPct)} · 초과{' '}
                      {fmtPctPt(activeTier.benchmarks.bm2TigerSpx.excessReturnPctPt)}
                    </span>
                  </div>
                  <div className="afp-bm-item">
                    <span className="afp-bm-title">BM-3 무이체 합산 기준선</span>
                    <span className="afp-bm-val">
                      {fmtPct(activeTier.benchmarks.bm3NoTransfer.totalReturnPct)} · 초과{' '}
                      {fmtPctPt(activeTier.benchmarks.bm3NoTransfer.excessReturnPctPt)}
                    </span>
                  </div>
                  <div className="afp-bm-item">
                    <span className="afp-bm-title">38.5% 단일 일반계좌 대조군</span>
                    <span className="afp-bm-val">
                      {fmtPct(activeTier.comparisons.singleGeneral385.totalReturnPct)} · 세금{' '}
                      {fmtWon(activeTier.comparisons.singleGeneral385.cumIncomeTaxWon)}
                    </span>
                  </div>
                </div>

                {/* 일별 누적 수익률 추이 순수 SVG 차트 */}
                <section className="afp-panel" aria-labelledby="afp-sec-chart">
                  <div className="afp-panel-head">
                    <div>
                      <h2 id="afp-sec-chart">일별 누적 수익률 추이</h2>
                      <p className="afp-panel-sub">
                        {selectedBps}bp 마찰 반영 세후 순자산 기준 · 예측 밴드 [
                        {fmtPctPt(activeTier.predictionBand.p10PctPt)},{' '}
                        {fmtPctPt(activeTier.predictionBand.p90PctPt)}]
                      </p>
                    </div>
                    <div className="afp-chart-legend">
                      <span className="afp-legend-item">
                        <span className="afp-legend-line" aria-hidden="true" />
                        2계좌 합산 ({selectedBps}bp)
                      </span>
                      <span className="afp-legend-item">
                        <span className="afp-legend-line dashed" aria-hidden="true" />
                        무이체 BM-3 패시브 ({selectedBps}bp)
                      </span>
                    </div>
                  </div>
                  <CumulativeReturnSvgChart
                    series={activeTier.dailySeries}
                    slippageBps={selectedBps}
                  />
                </section>

                {/* 슬리브 A · 슬리브 B 보유 종목 상세 표 */}
                <div className="afp-sleeves-grid">
                  <SleeveHoldingsSection
                    sleeve={activeTier.sleeveA}
                    headingId="afp-sec-sleeve-a"
                    headingText="슬리브 A 보유 종목"
                    captionText="슬리브 A 일반계좌 비과세 대형주 보유 종목 상세"
                  />
                  <SleeveHoldingsSection
                    sleeve={activeTier.sleeveB}
                    headingId="afp-sec-sleeve-b"
                    headingText="슬리브 B 보유 종목"
                    captionText="슬리브 B 연금저축 실물 1x 상장지수펀드 보유 종목 상세"
                  />
                </div>
              </div>
            );
          })()}

          {/* 최근 정산 및 봉인 이력 표 */}
          <section className="afp-panel" aria-labelledby="afp-sec-timeline">
            <div className="afp-panel-head">
              <div>
                <h2 id="afp-sec-timeline">최근 정산 및 봉인 이력</h2>
                <p className="afp-panel-sub">
                  최근 {data.recentTimeline.length}건 체인 레코드 (최신순 · 정본 SHA-256 앞 12자리)
                </p>
              </div>
            </div>

            <div className="afp-table-wrap">
              <table className="afp-table">
                <caption>최근 정산 및 봉인 해시 체인 이력</caption>
                <thead>
                  <tr>
                    <th scope="col" className="num">
                      순번
                    </th>
                    <th scope="col">기록 유형</th>
                    <th scope="col">기준일</th>
                    <th scope="col" className="num">
                      스텝
                    </th>
                    <th scope="col">요약 내역</th>
                    <th scope="col">레코드 해시</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recentTimeline.length === 0 ? (
                    <tr>
                      <td colSpan={6}>기록된 해시 체인 이력이 없습니다.</td>
                    </tr>
                  ) : (
                    data.recentTimeline.map((item) => (
                      <tr key={item.seq}>
                        <td className="num">#{item.seq}</td>
                        <td>{item.eventLabel}</td>
                        <td>{item.asOfDate}</td>
                        <td className="num">
                          {item.stepIndex !== null ? `#${item.stepIndex}` : '-'}
                        </td>
                        <td className="wrap-cell">{item.summary}</td>
                        <td className="afp-code-mono">{item.recordSha12}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
