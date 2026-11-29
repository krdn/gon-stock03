import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  Check,
  Clock,
  Copy,
  Download,
  Search,
  ShieldCheck,
  Star,
  Zap,
} from 'lucide-react';
import { MorningPortfolio } from '../components/MorningPortfolio';
import { DashboardHelpPanel } from '../components/DashboardHelpPanel';
import { Badge, Change, Chart, DataStatusLine, Empty, PageLink, Panel, Stat, confirmedAt, phaseLabels } from '../components/ui';
import { useWorkbench } from '../context';
import { won, type Instrument } from '../../shared/model';
import { portfolioValue } from '../../shared/portfolio';
import {
  buildActionRadar,
  buildDashboardDiagnosticMarkdown,
  buildDashboardDiagnosticPayload,
  buildDashboardHud,
  buildOperatingWorkflow,
  computeAllocationSummary,
  computeDemoExposure,
  computeDemoRiskMetrics,
  computeKisExposure,
  computeMarketBreadth,
  computeMarketRangeStats,
  computeStrategySummary,
  dedupeImportantAlerts,
  evaluateOrdersFreshness,
  evaluateRealtimeGate,
  filterAndSortWatchlist,
  formatMoney,
  formatServerFileStamp,
  formatServerNowKst,
  formatSignedPct,
  formatWeight,
  getValidServerNow,
  type MarketRange,
  type WatchlistSort,
} from './dashboard-helpers';
import './dashboard-v2.css';

/** 브라우저 내부에서만 로컬 진단 백업 파일을 내려받는다(서버 쓰기 호출 0건). */
function downloadLocalFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 합성 시세 종목 목록 테이블.
 * 관심종목 토글(명시적 클릭 시)과 DEMO/KIS 보유 배지, `/trade?code=`·`/paper?code=` 바로가기를 제공한다.
 */
export function InstrumentTable({ instruments }: { instruments: Instrument[] }) {
  const { state, connection, act, busy, available } = useWorkbench();
  const currentBalance = available && connection.connected && connection.status.phase === 'ready' && connection.status.complete;
  const demoHeld = useMemo(
    () => new Set(state.positions.filter(p => p.qty > 0).map(p => p.code)),
    [state.positions],
  );
  const kisHeld = useMemo(
    () => new Set((connection.balance?.positions ?? []).filter(p => p.qty > 0).map(p => p.code)),
    [connection.balance],
  );

  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            <th>관심</th>
            <th>종목명 / 코드</th>
            <th>현재가</th>
            <th>등락률</th>
            <th className="spark-header">가격 흐름 <span className="muted">· 합성</span></th>
            <th>거래량</th>
            <th><span className="sr-only">종목 열기</span></th>
          </tr>
        </thead>
        <tbody>
          {instruments.map(s => {
            const hasDemo = demoHeld.has(s.code);
            const hasKis = available && kisHeld.has(s.code);
            const hasKisCurrent = hasKis && currentBalance;
            const hasKisStale = hasKis && !currentBalance;
            return (
              <tr key={s.code}>
                <td>
                  <button
                    type="button"
                    className={`star-button ${state.watchlist.includes(s.code) ? 'selected' : ''}`}
                    aria-label={`${s.name} 관심 ${state.watchlist.includes(s.code) ? '해제' : '등록'}`}
                    disabled={busy || !available}
                    onClick={() => void act('watchlist', { code: s.code }).catch(() => {})}
                  >
                    <Star size={17} />
                  </button>
                </td>
                <td>
                  <Link className="stock-name" to={`/trade?code=${s.code}`}>
                    {s.name}
                    <small>
                      {s.code}
                      <span>{s.market}</span>
                    </small>
                  </Link>
                  {(hasDemo || hasKisCurrent || hasKisStale) && (
                    <div className="dash-held-row">
                      {hasDemo && <span className="dash-held-badge demo">DEMO 보유</span>}
                      {hasKisCurrent && <span className="dash-held-badge kis">KIS 보유</span>}
                      {hasKisStale && (
                        <span className="dash-held-badge kis-stale" title="이전 전체 성공 KIS 잔고 기준 · 최신 아님">
                          KIS 이전 보유
                        </span>
                      )}
                    </div>
                  )}
                </td>
                <td className="number">{won(s.price)}</td>
                <td><Change value={s.change} /></td>
                <td className="spark-cell">
                  <Chart
                    values={s.history.slice(-30)}
                    height={35}
                    color={s.change >= 0 ? 'var(--red)' : 'var(--blue)'}
                    area={false}
                    label={`${s.name} 합성 가격 추이`}
                  />
                </td>
                <td className="number muted">{(s.volume / 10000).toFixed(1)}만</td>
                <td>
                  <div className="dash-table-links">
                    <Link className="table-action" to={`/trade?code=${s.code}`} aria-label={`${s.name} 트레이딩`}>
                      <ArrowUpRight size={17} />
                    </Link>
                    <Link className="dash-paper-link" to={`/paper?code=${s.code}`} aria-label={`${s.name} KIS 모의 매매`}>
                      모의
                    </Link>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * `/dashboard` 16개 화면 통합 금융 컨트롤 타워.
 * 진입·폴링·도움말·빠른 이동·탐색·로컬 백업은 `GET /api/state` 기반 읽기 전용(POST 0건)으로 동작하며,
 * 관심종목 별표 토글(`POST /api/watchlist`)과 `MorningPortfolio` 명시적 버튼만 사용자 클릭 시 서버 상태를 변경한다.
 * 첫 뷰포트 계좌 요약 불변식과 오프라인·미대조 `미확인` 정직 분리 원칙을 준수한다.
 */
export function Dashboard() {
  const { state, status, connection, paperRisk, available, realtime, server, serverNow } = useWorkbench();

  // 순수 React 로컬 UI 상태 (URL·서버 쓰기 없음)
  const [helpOpen, setHelpOpen] = useState(false);
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);
  const backupDetailsRef = useRef<HTMLDetailsElement>(null);

  const [selectedMarketCode, setSelectedMarketCode] = useState<string>('069500');
  const [marketRange, setMarketRange] = useState<MarketRange>('all');

  const [watchQuery, setWatchQuery] = useState('');
  const [watchSort, setWatchSort] = useState<WatchlistSort>('default');
  const watchSearchRef = useRef<HTMLInputElement>(null);

  const [backupFeedback, setBackupFeedback] = useState('');

  useEffect(() => {
    if (!backupFeedback) return;
    const timer = window.setTimeout(() => setBackupFeedback(''), 5000);
    return () => window.clearTimeout(timer);
  }, [backupFeedback]);

  // 엄격한 serverNow 단조 시계 가드 (기기 시계 호출 0회)
  const validServerNow = getValidServerNow(serverNow);
  const realtimeGate = evaluateRealtimeGate(available, realtime, validServerNow);
  const ordersFresh = evaluateOrdersFreshness(available, paperRisk, validServerNow);

  const demo = useMemo(
    () => portfolioValue(
      state.cash,
      state.positions.map(p => ({ ...p, name: state.instruments.find(s => s.code === p.code)?.name ?? p.code, price: state.instruments.find(s => s.code === p.code)?.price ?? null })),
    ),
    [state.cash, state.positions, state.instruments],
  );
  const kis = useMemo(
    () => (connection.balance ? portfolioValue(connection.balance.cash, connection.balance.positions) : null),
    [connection.balance],
  );

  const money = (value: number | null) => (value === null ? '평가 불가' : `${won(value)}원`);
  const profit = (value: number | null) => (value === null ? '평가 불가' : `${value >= 0 ? '+' : ''}${won(value)}원`);

  // 중요 알림 중복 압축 (error 우선 + 최신순)
  const totalImportantCount = useMemo(
    () => state.events.filter(e => e.level !== 'info').length,
    [state.events],
  );
  const dedupedAlerts = useMemo(
    () => dedupeImportantAlerts(state.events),
    [state.events],
  );
  const visibleAlerts = dedupedAlerts.slice(0, 3);

  const demoStrategies = useMemo(() => state.strategies.filter(s => s.environment !== 'kis-paper'), [state.strategies]);
  const kisStrategies = useMemo(() => state.strategies.filter(s => s.environment === 'kis-paper'), [state.strategies]);
  const strategySummary = useMemo(() => computeStrategySummary(state), [state]);

  const hasLocalSnapshot = available || Boolean(status.lastSuccessAt);
  const localNotice = status.lastSuccessAt
    ? '이전 DEMO 확인값 · 최신 아님'
    : status.phase === 'loading'
      ? 'DEMO 조회 중 · 서버 확인 전'
      : 'DEMO 서버 미확인';
  const currentBalance = available && connection.connected && connection.status.phase === 'ready' && connection.status.complete;

  const hasObservedSnapshot = Boolean(
    server
    || status.lastSuccessAt !== null
    || connection.status.lastSuccessAt !== null
    || connection.status.observedAt !== null
    || connection.balance !== undefined
    || connection.authentication.lastSuccessAt !== null,
  );

  // 위험·노출·HUD·액션 레이더·워크플로 집계
  const demoRisk = useMemo(() => computeDemoRiskMetrics(available, state), [available, state]);
  const demoExposure = useMemo(() => computeDemoExposure(available, state, demo), [available, state, demo]);
  const kisExposure = useMemo(
    () => computeKisExposure(available, state, connection, kis, paperRisk, ordersFresh.ordersKnown),
    [available, state, connection, kis, paperRisk, ordersFresh.ordersKnown],
  );

  const hudInput = useMemo(
    () => ({
      available,
      validServerNow,
      state,
      status,
      connection,
      realtime,
      paperRisk,
      realtimeGate,
      ordersFresh,
      demoRisk,
      demoExposure,
      kisExposure,
      strategySummary,
      dedupedAlerts,
      totalImportantCount,
    }),
    [
      available,
      validServerNow,
      state,
      status,
      connection,
      realtime,
      paperRisk,
      realtimeGate,
      ordersFresh,
      demoRisk,
      demoExposure,
      kisExposure,
      strategySummary,
      dedupedAlerts,
      totalImportantCount,
    ],
  );

  const hudCards = useMemo(() => buildDashboardHud(hudInput), [hudInput]);
  const radarItems = useMemo(() => buildActionRadar(hudInput), [hudInput]);
  const workflowSteps = useMemo(() => buildOperatingWorkflow(hudInput), [hudInput]);

  // 시장 관찰: 기본 069500, 미존재 시 첫 번째 합성 종목 폴백
  const selectedMarket = useMemo(() => {
    if (state.instruments.length === 0) return undefined;
    return (
      state.instruments.find(s => s.code === selectedMarketCode)
      ?? state.instruments.find(s => s.code === '069500')
      ?? state.instruments[0]
    );
  }, [state.instruments, selectedMarketCode]);

  const marketStats = useMemo(
    () => (selectedMarket ? computeMarketRangeStats(selectedMarket.history, marketRange) : null),
    [selectedMarket, marketRange],
  );
  const marketBreadth = useMemo(() => computeMarketBreadth(state.instruments), [state.instruments]);

  // 관심종목 검색·정렬 및 합성 미수록 분류
  const watchResult = useMemo(
    () => filterAndSortWatchlist(state.watchlist, state.instruments, watchQuery, watchSort),
    [state.watchlist, state.instruments, watchQuery, watchSort],
  );
  const watchControlsActive = watchQuery.trim().length > 0 || watchSort !== 'default';

  // 통합 계좌 자산 배분 대조 (진단 허브 전용)
  const demoAlloc = useMemo(() => computeAllocationSummary(available, demo), [available, demo]);
  const kisAlloc = useMemo(() => computeAllocationSummary(available, kis), [available, kis]);
  const kisBalanceStale = available && Boolean(connection.balance) && !currentBalance;

  const kisEquityDiff = useMemo(() => {
    if (!available || !connection.balance || kis?.total === null || !kis) return null;
    return connection.balance.totalEquity - kis.total;
  }, [available, connection.balance, kis]);

  const kisDailyLoss = useMemo(() => {
    if (!available || !currentBalance || !ordersFresh.ordersKnown || paperRisk?.unresolvedCount !== 0) return null;
    if (paperRisk?.baselineEquity == null || connection.balance?.totalEquity == null) return null;
    return Math.max(0, paperRisk.baselineEquity - connection.balance.totalEquity);
  }, [available, currentBalance, ordersFresh.ordersKnown, paperRisk, connection.balance]);

  // 데드 #id 0건 보장: 오프라인 시 렌더링되지 않는 시장·관심종목 칩 숨김
  const quickNavItems = useMemo(() => {
    const items: [string, string][] = [
      ['dash-hud', '관제 HUD'],
      ['dash-radar', '액션 레이더'],
    ];
    if (available) {
      items.push(['dash-market', '시장·준비 상태']);
      items.push(['dash-watchlist', '관심종목·워크플로']);
    }
    items.push(['dash-diagnostics', '진단 허브']);
    items.push(['dash-backup', '진단 백업']);
    return items;
  }, [available]);

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function handleQuickNavClick(event: React.MouseEvent<HTMLAnchorElement>, id: string) {
    event.preventDefault();
    if (id === 'dash-backup' && backupDetailsRef.current) {
      backupDetailsRef.current.open = true;
    }
    const target = document.getElementById(id);
    if (target) {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
      target.focus({ preventScroll: true });
    }
  }

  function clearWatchControls() {
    setWatchQuery('');
    setWatchSort('default');
    watchSearchRef.current?.focus();
  }

  function buildCurrentDiagnostic() {
    return buildDashboardDiagnosticPayload({
      available,
      hasObservedSnapshot,
      validServerNow,
      state,
      status,
      connection,
      realtime,
      paperRisk,
      demoPortfolio: demo,
      kisPortfolio: kis,
      realtimeGate,
      ordersFresh,
      demoRisk,
      demoExposure,
      kisExposure,
      strategySummary,
      dedupedAlerts,
      totalImportantCount,
      radarItems,
      missingSyntheticWatchlistCount: watchResult.missingSyntheticCodes.length,
    });
  }

  async function handleCopyMarkdown() {
    const markdown = buildDashboardDiagnosticMarkdown(buildCurrentDiagnostic());
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(markdown);
      setBackupFeedback('진단 요약(Markdown)을 클립보드에 복사했습니다. 비밀값·계좌번호·주문번호 0바이트.');
    } catch {
      setBackupFeedback('클립보드 복사에 실패했습니다. 브라우저 권한을 확인하거나 파일 저장을 이용하세요.');
    }
  }

  function handleExportJson() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-dashboard-diagnostic-${stamp}.json`;
    const payload = buildCurrentDiagnostic();
    downloadLocalFile(filename, `${JSON.stringify(payload, null, 2)}\n`, 'application/json;charset=utf-8');
    setBackupFeedback(`진단 JSON(${filename})을 로컬로 저장했습니다. 비밀값·계좌번호·주문번호 0바이트 · 서버 전송 없음.`);
  }

  function handleExportMarkdown() {
    const stamp = formatServerFileStamp(validServerNow);
    const filename = `gon-stock03-dashboard-diagnostic-${stamp}.md`;
    const markdown = buildDashboardDiagnosticMarkdown(buildCurrentDiagnostic());
    downloadLocalFile(filename, `${markdown}\n`, 'text/markdown;charset=utf-8');
    setBackupFeedback(`진단 Markdown(${filename})을 로컬로 저장했습니다. 비밀값·계좌번호·주문번호 0바이트 · 서버 전송 없음.`);
  }

  return (
    <>
      {visibleAlerts.length > 0 && (
        <section className="dash-alerts" aria-label="중요 알림">
          {visibleAlerts.map(item => (
            <div className="dash-alert" key={item.key}>
              <strong>{item.levelLabel} · {item.envLabel}</strong>
              <Link to={item.targetPath}>{item.event.title} · 원인 화면</Link>
              {item.count > 1 && (
                <span className="dash-alert-repeat" aria-label={`${item.count}회 반복`}>
                  ×{item.count}
                </span>
              )}
              <span>{item.event.detail}</span>
              {confirmedAt(item.event.time)}
            </div>
          ))}
          {dedupedAlerts.length > 3 && (
            <div className="dash-alert dash-alert-more">
              <span>외 {dedupedAlerts.length - 3}종 경보 더 있음</span>
              <Link to="/alerts">전체 알림 보기</Link>
            </div>
          )}
          {!available && <strong>알림 최신 상태 미확인</strong>}
        </section>
      )}

      <MorningPortfolio hideEmpty />

      <div className="dash-accounts">
        <section className="dash-account" aria-label="DEMO 계좌 요약">
          <header><h2>DEMO 계좌</h2><span>합성 시나리오</span></header>
          <div className="dash-value"><span>총 평가자산</span><strong>{hasLocalSnapshot ? money(demo.total) : '미확인'}</strong></div>
          {!available && <p className="dash-warning">{localNotice}{status.error && ` · ${status.error}`}</p>}
          {hasLocalSnapshot && demo.unpriced > 0 && <p className="dash-warning">현재가 누락 {demo.unpriced}종목 · 전체 합계 평가 불가</p>}
          <p className="dash-time">로컬 확인 {confirmedAt(status.lastSuccessAt)}</p>
          <div className="dash-actions"><PageLink to="/orders">DEMO 주문 확인</PageLink><PageLink to="/strategies?environment=demo">DEMO 전략 확인</PageLink></div>
          <p>미체결 {available ? `${demoRisk.pendingCount}건` : '미확인'}</p>
          <details>
            <summary>DEMO 잔고와 전략 상세</summary>
            <DataStatusLine label="대시보드 DEMO 조회 상태" status={status} />
            <div className="stats-grid">
              <Stat label="보유 평가손익" value={hasLocalSnapshot ? profit(demo.profit) : '미확인'} sub="수수료 차감 전 평가손익" />
              <Stat label="보유 현금" value={hasLocalSnapshot ? money(demo.cash) : '미확인'} sub="예약액은 현금에서 아직 차감되지 않음" />
              <Stat label="실행 전략" value={available ? `${demoStrategies.filter(s => s.active).length} / ${demoStrategies.length}` : '미확인'} sub="로컬 봉 재생 시 평가" />
            </div>
            <p>DEMO 주문 가능액은 보유 현금에서 미체결 매수 예약액(지정가 × 수량 + 예상 수수료)을 제외합니다. 현금은 체결 시 차감됩니다.</p>
          </details>
        </section>

        <section className="dash-account" aria-label="KIS 계좌 요약">
          <header><h2>KIS 모의 계좌</h2><span>REST · {available ? phaseLabels[connection.status.phase] : '로컬 상태 미확인'}</span></header>
          <div className="dash-value"><span>총 평가자산</span><strong>{kis ? money(kis.total) : '잔고 미확인'}</strong></div>
          {kis && !currentBalance && <p className="dash-warning">이전 전체 성공값 · 최신 아님</p>}
          {connection.status.error && <p className="dash-warning">{connection.status.error}</p>}
          {kis && kis.unpriced > 0 && <p className="dash-warning">현재가 누락 {kis.unpriced}종목 · 전체 합계 평가 불가</p>}
          <p className="dash-time">잔고 최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)}</p>
          <div className="dash-actions"><PageLink to="/paper">KIS 주문 대조</PageLink><PageLink to="/strategies?environment=kis-paper">KIS 전략 평가 확인</PageLink></div>
          <p>{ordersFresh.ordersKnown ? `미체결 ${ordersFresh.pendingCount}건` : '미체결 미확인'} · <strong className={paperRisk?.unresolvedCount ? 'dash-warning' : undefined}>{available && paperRisk ? `불명·전송 중 ${paperRisk.unresolvedCount}건` : '불명·전송 중 미확인'}</strong></p>
          <p className="dash-time">주문 최종 전체 성공 {confirmedAt(paperRisk?.orders?.observedAt)}</p>
          {!currentBalance && <PageLink to="/settings">{available ? 'KIS 연결 원인 확인' : '연결·설정 확인'}</PageLink>}
          <details>
            <summary>KIS 잔고와 전략 상세</summary>
            <DataStatusLine label="대시보드 KIS 조회 상태" status={connection.status} showPages />
            {kis ? (
              <div className="stats-grid">
                <Stat label="보유 평가손익" value={profit(kis.profit)} sub="원본 평균가 기준 · 비용 전" />
                <Stat label="KIS 모의 예수금" value={money(kis.cash)} sub="주문 가능 금액이 아닙니다" />
                <Stat label="주식·ETF 평가액" value={money(kis.invested)} sub="양수 보유수량 × 현재가" />
              </div>
            ) : (
              <p>전체 잔고 조회 전에는 금액을 표시하지 않습니다.</p>
            )}
            <p>주문 전체 대조 후 60초가 지나면 미체결 여부는 미확인입니다. 불명·전송 중 건수는 로컬 원장을 기준으로 합니다.</p>
            <section aria-label="KIS 전략 현황">
              <h3>KIS 실행 전략</h3>
              <p>{available ? `${kisStrategies.filter(s => s.active).length} / ${kisStrategies.length}` : '미확인'} · {!available ? '상태 미확인' : realtimeGate.ready ? '실시간 입력 준비' : '실시간 입력 차단 · ' + (realtime?.message ?? '실시간 미확인')}</p>
              {available && !kisStrategies.length && <p>저장된 KIS 전략 없음</p>}
              {hasLocalSnapshot && kisStrategies.map(s => (
                <p key={s.id}>
                  {s.name} · {available ? (s.active ? '실행 중' : '정지') : '이전 확인값'} · revision {s.revision ?? 1} · {s.evaluations?.[0] ? `${{ buy: '매수', sell: '매도', hold: '관망' }[s.evaluations[0].signal]} · ${s.evaluations[0].reason}` : '평가 기록 없음'}{s.evaluations?.[0] && <> · 평가 {confirmedAt(s.evaluations[0].at)}</>}
                </p>
              ))}
            </section>
            <div className="dash-actions">{currentBalance && <PageLink to="/settings">KIS 연결 설정</PageLink>}<PageLink to="/portfolio">계좌 상세</PageLink></div>
          </details>
        </section>
      </div>

      <section aria-label="대시보드 거래 상태" className="dash-status">
        <strong>{!available ? '상태 미확인 · 신규 작업 차단' : state.risk.halted ? '신규 주문 정지' : '긴급정지 꺼짐'}</strong>
        <PageLink to="/risk">위험·정지 원인 확인</PageLink>
        {!dedupedAlerts.length && <span>{available ? '현재 표시할 중요 알림 없음' : '중요 알림 미확인'}</span>}
        <PageLink to="/alerts">전체 알림</PageLink>
      </section>

      <div className="dash-tools" role="group" aria-label="대시보드 섹션 이동 및 도움말">
        <nav className="dash-quick-nav" aria-label="대시보드 빠른 이동">
          {quickNavItems.map(([id, label]) => (
            <a key={id} href={`#${id}`} onClick={event => handleQuickNavClick(event, id)}>
              {label}
            </a>
          ))}
        </nav>
        <button
          ref={helpToggleRef}
          type="button"
          className={`button small-button ${helpOpen ? 'primary' : 'secondary'} dash-help-toggle`}
          aria-expanded={helpOpen}
          aria-controls={helpOpen ? helpPanelId : undefined}
          onClick={() => setHelpOpen(open => !open)}
        >
          <BookOpen size={14} aria-hidden="true" />
          사용방법 도움말
        </button>
      </div>

      {helpOpen && <DashboardHelpPanel panelId={helpPanelId} onClose={closeHelp} />}

      <section id="dash-hud" className="dash-anchor dash-hud" aria-label="통합 관제 HUD" tabIndex={-1}>
        {hudCards.map(card => (
          <article key={card.id} className={`dash-hud-card tone-${card.tone}`} aria-label={`${card.label} 카드`}>
            <div className="dash-hud-top">
              <span className="dash-hud-label">{card.label}</span>
              <span className="dash-source-tag">{card.sourceLabel}</span>
            </div>
            <strong className="dash-hud-value">{card.value}</strong>
            <p className="dash-hud-sub">{card.sub}</p>
            {card.barPct !== undefined && card.barPct !== null && (
              <div
                className="dash-meter"
                role="progressbar"
                aria-label={card.barLabel ?? card.label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={card.barPct}
              >
                <span className={`tone-${card.tone}`} style={{ width: `${card.barPct}%` }} />
              </div>
            )}
          </article>
        ))}
      </section>

      <section id="dash-radar" className="dash-anchor panel dash-radar" aria-label="우선순위 액션 레이더" tabIndex={-1}>
        <header className="panel-head dash-radar-head">
          <div>
            <span className="eyebrow">NEXT BEST ACTION</span>
            <h2>우선순위 액션 레이더</h2>
          </div>
          <Badge tone={!available ? 'neutral' : radarItems.some(i => i.severity === 'urgent') ? 'neutral' : 'teal'}>
            {!available
              ? '상태 미확인'
              : `긴급 ${radarItems.filter(i => i.severity === 'urgent').length} · 주의 ${radarItems.filter(i => i.severity === 'warn').length}`}
          </Badge>
        </header>
        <ol className="dash-radar-list">
          {radarItems.map(item => (
            <li key={item.id} className={`dash-radar-item sev-${item.severity}`}>
              <div className="dash-radar-tags">
                <span className={`dash-radar-sev sev-${item.severity}`}>{item.severityLabel}</span>
                <span className="dash-radar-env">{item.envLabel}</span>
              </div>
              <div className="dash-radar-content">
                <strong>{item.title}</strong>
                <p>{item.detail}</p>
              </div>
              <Link className="text-link dash-radar-link" to={item.to}>
                {item.linkLabel}
                <ArrowRight size={14} aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ol>
      </section>

      {available ? (
        <>
          <div id="dash-market" className="dash-anchor grid-main" role="region" aria-label="시장 관찰 및 매매 준비 상태" tabIndex={-1}>
            <Panel title="시장 관찰" eyebrow="MARKET PULSE" action={<Badge>합성 시나리오</Badge>}>
              {selectedMarket && marketStats ? (
                <>
                  <div className="dash-symbol-chips" role="group" aria-label="합성 종목 선택">
                    {state.instruments.map(inst => {
                      const active = inst.code === selectedMarket.code;
                      return (
                        <button
                          key={inst.code}
                          type="button"
                          className={`dash-chip${active ? ' active' : ''}`}
                          aria-pressed={active}
                          onClick={() => setSelectedMarketCode(inst.code)}
                        >
                          {inst.name}
                        </button>
                      );
                    })}
                  </div>
                  <div className="market-highlight">
                    <div>
                      <span className="muted">{selectedMarket.name} · {selectedMarket.code} ({selectedMarket.market} · {selectedMarket.sector})</span>
                      <h3>{won(selectedMarket.price)}<small>KRW</small></h3>
                      <Change value={selectedMarket.change} />
                    </div>
                    <div className="segment dash-range-group" role="group" aria-label="시장 차트 구간 선택">
                      {([
                        [30, '30봉'],
                        [100, '100봉'],
                        ['all', '전체'],
                      ] as const).map(([value, label]) => (
                        <button
                          key={String(value)}
                          type="button"
                          className={marketRange === value ? 'active' : undefined}
                          aria-pressed={marketRange === value}
                          onClick={() => setMarketRange(value)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <Chart values={marketStats.sliced} height={205} label={`${selectedMarket.name} 합성 가격 추이`} />
                  <div className="chart-axis">
                    <span>표본 1</span>
                    <span>표시 {marketStats.sampleCount}봉 / 전체 {marketStats.totalCount}봉</span>
                  </div>
                  <dl className="dash-market-stats">
                    <div>
                      <dt>구간 최고</dt>
                      <dd>{won(marketStats.high)}원</dd>
                    </div>
                    <div>
                      <dt>구간 최저</dt>
                      <dd>{won(marketStats.low)}원</dd>
                    </div>
                    <div>
                      <dt>구간 수익률</dt>
                      <dd className={marketStats.periodReturn.tone}>{marketStats.periodReturn.text}</dd>
                    </div>
                    <div>
                      <dt>SMA20/60 추세</dt>
                      <dd>
                        {marketStats.trendLabel}
                        {marketStats.sma20 !== null && marketStats.sma60 !== null && (
                          <small> · 20일 {won(marketStats.sma20)} / 60일 {won(marketStats.sma60)}</small>
                        )}
                      </dd>
                    </div>
                  </dl>
                  <div className="dash-breadth" role="group" aria-label="합성 시장 브레드스">
                    <span>브레드스: 상승 <strong>{marketBreadth.rising}</strong> · 하락 <strong>{marketBreadth.falling}</strong> · 보합 <strong>{marketBreadth.flat}</strong></span>
                    {marketBreadth.topGainer && (
                      <span>최고 상승: <strong>{marketBreadth.topGainer.name}</strong> ({formatSignedPct(marketBreadth.topGainer.change).text})</span>
                    )}
                    {marketBreadth.topLoser && (
                      <span>최고 하락: <strong>{marketBreadth.topLoser.name}</strong> ({formatSignedPct(marketBreadth.topLoser.change).text})</span>
                    )}
                  </div>
                </>
              ) : (
                <Empty title="합성 시세 없음">KODEX 200의 합성 데이터가 없습니다.</Empty>
              )}
              <div className="market-mini">
                {state.instruments.slice(0, 3).map(s => (
                  <Link key={s.code} to={`/trade?mode=demo&code=${s.code}`}>
                    <span>{s.name}</span>
                    <strong>{won(s.price)}</strong>
                    <Change value={s.change} />
                  </Link>
                ))}
              </div>
            </Panel>

            <Panel title="매매 준비 상태" eyebrow="PRE-FLIGHT">
              <div className={`ready-visual${state.risk.halted || demoRisk.dailyLossHit ? ' dash-ready-warn' : ''}`}>
                <ShieldCheck size={37} aria-hidden="true" />
                <div>
                  <h3>
                    {state.risk.halted
                      ? '신규 주문 정지'
                      : demoRisk.dailyLossHit
                        ? 'DEMO 일일 손실 도달'
                        : '로컬 데모 준비'}
                  </h3>
                  <p>DEMO 연습과 KIS 모의투자 실행 조건을 병렬 대조합니다</p>
                </div>
              </div>

              <div className="dash-preflight-block">
                <div className="dash-preflight-head">
                  <strong>DEMO 연습 환경</strong>
                  <Badge tone={state.risk.halted || demoRisk.dailyLossHit ? 'neutral' : 'teal'}>
                    {state.risk.halted ? '정지' : demoRisk.dailyLossHit ? '한도 도달' : '로컬 데모'}
                  </Badge>
                </div>
                <div className="check-row"><span>예약 제외 가용 현금</span><strong>{won(demoRisk.availableCash)}원</strong></div>
                <div className="check-row"><span>1회 주문 한도</span><strong>{won(state.risk.maxOrder)}원</strong></div>
                <div className="check-row"><span>미체결 주문</span><strong>{demoRisk.pendingCount}건</strong></div>
              </div>

              <div className="dash-preflight-block">
                <div className="dash-preflight-head">
                  <strong>KIS 모의 환경</strong>
                  <Badge tone={currentBalance && ordersFresh.ordersKnown && ordersFresh.unresolvedCount === 0 ? 'teal' : 'neutral'}>
                    {phaseLabels[connection.status.phase]}
                  </Badge>
                </div>
                <div className="check-row"><span>잔고 신선도</span><strong>{currentBalance ? '최신 전체 성공' : `${phaseLabels[connection.status.phase]} · 재확인 필요`}</strong></div>
                <div className="check-row">
                  <span>주문 대조 (60초)</span>
                  <strong>
                    {ordersFresh.ordersKnown
                      ? `유효 · 미체결 ${ordersFresh.pendingCount}건`
                      : ordersFresh.clockMissing
                        ? '신선도 미확인'
                        : '만료·미확인'}
                  </strong>
                </div>
                <div className="check-row">
                  <span>불명·전송 중</span>
                  <strong className={ordersFresh.unresolvedCount ? 'dash-warning' : undefined}>
                    {ordersFresh.unresolvedCount !== null ? `${ordersFresh.unresolvedCount}건` : '미확인'}
                  </strong>
                </div>
                <div className="check-row">
                  <span>실시간 입력</span>
                  <strong>
                    {realtimeGate.clockMissing
                      ? '신선도 미확인'
                      : realtimeGate.ready
                        ? '실시간 입력 준비'
                        : realtimeGate.phaseLabel}
                  </strong>
                </div>
              </div>

              <Link to="/trade?mode=demo" className="button primary wide">DEMO 트레이딩 열기<ArrowRight size={16} aria-hidden="true" /></Link>
              <Link to="/paper" className="button secondary wide dash-paper-cta">KIS 모의 매매 열기<ArrowRight size={16} aria-hidden="true" /></Link>
              <Link to="/settings" className="subtle-link">KIS 모의 계좌 연결 확인 ↗</Link>
            </Panel>
          </div>

          <div id="dash-watchlist" className="dash-anchor grid-main" role="region" aria-label="관심종목 탐색 및 통합 운영 워크플로" tabIndex={-1}>
            <Panel title="나의 관심종목" action={<PageLink to="/watchlist">전체 보기</PageLink>}>
              {state.watchlist.length > 0 ? (
                <>
                  <div className="dash-watch-controls" role="group" aria-label="관심종목 검색 및 정렬">
                    <label className="dash-watch-search">
                      <Search size={14} aria-hidden="true" />
                      <span className="sr-only">관심종목 검색</span>
                      <input
                        ref={watchSearchRef}
                        name="watchlist-search"
                        type="search"
                        autoComplete="off"
                        aria-label="관심종목 검색"
                        placeholder="종목명·코드·섹터 검색"
                        value={watchQuery}
                        onChange={e => setWatchQuery(e.target.value)}
                      />
                    </label>
                    <label className="dash-watch-sort">
                      <span className="sr-only">관심종목 정렬</span>
                      <select
                        aria-label="관심종목 정렬"
                        value={watchSort}
                        onChange={e => setWatchSort(e.target.value as WatchlistSort)}
                      >
                        <option value="default">기본</option>
                        <option value="change-desc">등락률 높은 순</option>
                        <option value="change-asc">등락률 낮은 순</option>
                        <option value="price-desc">현재가 높은 순</option>
                        <option value="volume-desc">거래량 많은 순</option>
                      </select>
                    </label>
                    {watchControlsActive && (
                      <div className="dash-watch-summary">
                        <span>표시 {watchResult.filteredSynthetic.length + watchResult.filteredMissingCodes.length} / 전체 {watchResult.totalWatchlistCount}</span>
                        <button type="button" className="text-link" onClick={clearWatchControls}>조건 지우기</button>
                      </div>
                    )}
                  </div>

                  {watchResult.filteredSynthetic.length > 0 ? (
                    <InstrumentTable instruments={watchResult.filteredSynthetic} />
                  ) : watchResult.syntheticTotalCount > 0 && watchResult.filteredMissingCodes.length === 0 ? (
                    <Empty title="조건에 맞는 관심종목이 없습니다">
                      <button type="button" className="text-link" onClick={clearWatchControls}>조건 지우기</button>
                    </Empty>
                  ) : null}

                  {watchResult.filteredMissingCodes.length > 0 && (
                    <div className="dash-missing-watch" role="group" aria-label="합성 미수록 관심종목">
                      <div className="dash-missing-head">
                        <strong>합성 미수록 관심종목 ({watchResult.filteredMissingCodes.length}종목)</strong>
                        <span>합성 8종목에 없는 저장 종목은 실제 시세·모의 매매에서 확인합니다.</span>
                      </div>
                      <ul className="dash-missing-list">
                        {watchResult.filteredMissingCodes.map(code => (
                          <li key={code}>
                            <code>{code}</code>
                            <div className="dash-missing-links">
                              <Link className="text-link" to="/watchlist">관심목록</Link>
                              <Link className="text-link" to={`/trade?code=${encodeURIComponent(code)}`}>시세·트레이딩</Link>
                              <Link className="text-link" to={`/paper?code=${encodeURIComponent(code)}`}>KIS 모의</Link>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              ) : (
                <p>등록된 관심종목 없음</p>
              )}
            </Panel>

            <Panel title="통합 운영 워크플로" eyebrow="OPERATIONS FLOW" action={<Zap size={18} className="muted" />}>
              <ol className="workflow-list dash-workflow">
                {workflowSteps.map(step => (
                  <li key={step.step}>
                    <span>{step.step}</span>
                    <div className="dash-workflow-body">
                      <div className="dash-workflow-head">
                        <strong>{step.title}</strong>
                        <span className={`dash-step-pill tone-${step.tone}`}>{step.statusLabel}</span>
                      </div>
                      <p>{step.description}</p>
                      <Link className="text-link dash-workflow-link" to={step.to}>
                        {step.linkLabel}
                        <ArrowRight size={13} aria-hidden="true" />
                      </Link>
                    </div>
                  </li>
                ))}
              </ol>
              <PageLink to="/strategies?environment=demo">DEMO 전략 스튜디오 열기</PageLink>
            </Panel>
          </div>
        </>
      ) : (
        <Panel title="시장 관찰 · 관심종목">
          <p>{localNotice} · 합성 시세와 관심종목을 확인할 수 없습니다.</p>
        </Panel>
      )}

      <section id="dash-diagnostics" className="dash-anchor dash-diagnostics" aria-label="통합 계좌·위험·전략 진단 허브" tabIndex={-1}>
        <article className="dash-diag-card" aria-label="계좌 자산 배분 대조 카드">
          <h3>계좌 자산 배분 대조 (DEMO vs KIS)</h3>
          <div className="dash-alloc-block">
            <div className="dash-alloc-head">
              <strong>DEMO 배분</strong>
              <span>{demoAlloc.available ? `현금 ${formatWeight(demoAlloc.cashWeight)} · 주식·ETF ${formatWeight(demoAlloc.investedWeight)}` : demoAlloc.allocReason}</span>
            </div>
            {demoAlloc.segments && (
              <div className="dash-alloc-bar" role="group" aria-label="DEMO 자산 구성 비율 바">
                {demoAlloc.segments.map(seg => seg.weight > 0 && (
                  <div
                    key={seg.key}
                    className="dash-alloc-seg"
                    style={{ width: `${Math.min(100, Math.max(0, seg.weight))}%`, backgroundColor: seg.color }}
                    title={`${seg.label} ${formatWeight(seg.weight)}`}
                  />
                ))}
              </div>
            )}
            <p className="dash-diag-meta">
              {available
                ? `수익 ${demoAlloc.gainCount} · 손실 ${demoAlloc.lossCount} · 보합·미평가 ${demoAlloc.flatCount} · 최대 집중 ${demoAlloc.topHolding ? `${demoAlloc.topHolding.name} (${formatWeight(demoAlloc.topHolding.weight)})` : '없음'}`
                : '미확인'}
            </p>
          </div>

          <div className="dash-alloc-block">
            <div className="dash-alloc-head">
              <strong>
                KIS 모의 배분
                {kisBalanceStale && <span className="dash-stale-tag">이전 전체 성공값 · 최신 아님</span>}
              </strong>
              <span>{kisAlloc.available ? `현금 ${formatWeight(kisAlloc.cashWeight)} · 주식·ETF ${formatWeight(kisAlloc.investedWeight)}` : kisAlloc.allocReason}</span>
            </div>
            {kisAlloc.segments && (
              <div className="dash-alloc-bar" role="group" aria-label="KIS 자산 구성 비율 바">
                {kisAlloc.segments.map(seg => seg.weight > 0 && (
                  <div
                    key={seg.key}
                    className="dash-alloc-seg"
                    style={{ width: `${Math.min(100, Math.max(0, seg.weight))}%`, backgroundColor: seg.color }}
                    title={`${seg.label} ${formatWeight(seg.weight)}`}
                  />
                ))}
              </div>
            )}
            <p className="dash-diag-meta">
              {available && kis
                ? `수익 ${kisAlloc.gainCount} · 손실 ${kisAlloc.lossCount} · 보합·미평가 ${kisAlloc.flatCount} · 최대 집중 ${kisAlloc.topHolding ? `${kisAlloc.topHolding.name} (${formatWeight(kisAlloc.topHolding.weight)})` : '없음'}`
                : '미확인'}
            </p>
            {kisBalanceStale && (
              <p className="dash-stale-note">
                이전 전체 성공값 · 최신 아님 · 잔고 최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)}
              </p>
            )}
          </div>

          <dl className="dash-diag-list">
            <div>
              <dt>KIS API 총평가(totalEquity) 참고 대조</dt>
              <dd>
                {available && connection.balance ? (
                  <>
                    화면 합계 {formatMoney(kis?.total)} · API 총평가 {won(connection.balance.totalEquity)}원
                    {kisEquityDiff !== null ? ` (차이 ${kisEquityDiff >= 0 ? '+' : ''}${won(kisEquityDiff)}원)` : ''}
                    {kisBalanceStale && (
                      <span className="dash-stale-note">
                        {' '}· 이전 전체 성공값 · 최신 아님 (최종 전체 성공 {confirmedAt(connection.status.lastSuccessAt)})
                      </span>
                    )}
                  </>
                ) : '미확인'}
              </dd>
            </div>
          </dl>
        </article>

        <article className="dash-diag-card" aria-label="공통 위험 한도 및 종목별 최대 노출 카드">
          <h3>공통 위험 한도 · 종목별 최대 노출</h3>
          <dl className="dash-diag-list">
            <div>
              <dt>공통 주문·손실 한도</dt>
              <dd>
                {available
                  ? `1회 ${won(state.risk.maxOrder)}원 · 종목별 ${won(state.risk.maxPosition)}원 · 일일 손실 ${won(state.risk.dailyLoss)}원`
                  : '미확인'}
              </dd>
            </div>
            <div>
              <dt>DEMO 종목별 최대 노출 (보유 + 미체결 매수)</dt>
              <dd>{demoExposure.text}</dd>
            </div>
            <div>
              <dt>KIS 종목별 최대 노출 (보유 + 미체결 매수)</dt>
              <dd>{kisExposure.text}</dd>
            </div>
            <div>
              <dt>당일 손실 추적 (DEMO vs KIS)</dt>
              <dd>
                {!available
                  ? '미확인'
                  : `DEMO ${won(demoRisk.dailyLossUsed)}원 (${demoRisk.dailyLossPct !== null ? `${demoRisk.dailyLossPct}%` : '한도 미설정'}) · KIS ${kisDailyLoss !== null ? `${won(kisDailyLoss)}원` : '미확인'}`}
              </dd>
            </div>
          </dl>
        </article>

        <article className="dash-diag-card" aria-label="전략·주문·원장·장전 계획 연계 허브 카드">
          <h3>전략 · 주문 · 원장 · 장전 계획 연계</h3>
          <dl className="dash-diag-list">
            <div>
              <dt>전략 실행 및 평가 상태</dt>
              <dd>
                {available
                  ? `DEMO ${strategySummary.demoActive}/${strategySummary.demoTotal} · KIS ${strategySummary.kisActive}/${strategySummary.kisTotal} · 차단 ${strategySummary.blockedLatestCount} · 불명 ${strategySummary.unknownLatestCount}`
                  : '미확인'}
              </dd>
            </div>
            <div>
              <dt>주문 원장 및 대조 상태</dt>
              <dd>
                {available
                  ? `DEMO 체결 ${demoRisk.filledCount}·미체결 ${demoRisk.pendingCount} · KIS ${ordersFresh.ordersKnown ? `미체결 ${ordersFresh.pendingCount}건` : '미체결 미확인'} · 불명 ${ordersFresh.unresolvedCount !== null ? `${ordersFresh.unresolvedCount}건` : '미확인'}`
                  : '미확인'}
              </dd>
            </div>
            <div>
              <dt>데이터 기준 시각 (KST)</dt>
              <dd>{available ? formatServerNowKst(validServerNow) : '미확인'}</dd>
            </div>
          </dl>
          <div className="dash-hub-links">
            <Link className="text-link" to="/portfolio">포트폴리오 상세</Link>
            <Link className="text-link" to="/orders?view=kis">KIS 모의 원장</Link>
            <Link className="text-link" to="/settings/trading">매매 설정</Link>
            <Link className="text-link" to="/data">데이터 상태</Link>
            <Link className="text-link" to="/backtest">백테스트</Link>
            <Link className="text-link" to="/journal">매매일지</Link>
          </div>
        </article>
      </section>

      <section id="dash-backup" className="dash-anchor panel dash-backup" aria-label="로컬 진단 스냅샷 백업" tabIndex={-1}>
        <details ref={backupDetailsRef} className="dash-backup-details">
          <summary>로컬 진단 스냅샷 백업 (비밀값·계좌번호·주문번호 0바이트)</summary>
          <div className="dash-backup-body">
            <p className="muted tiny">
              <Clock size={12} aria-hidden="true" /> 기준 시각 (KST):{' '}
              {validServerNow !== null ? formatServerNowKst(validServerNow) : '기준 시각 미확인 (파일명 undated)'}
              {' · '}비밀값·토큰·계좌번호·주문번호(<code>brokerId</code>·<code>requestId</code>)·자유 오류 문자열은 0바이트 제외됩니다.
            </p>
            <div className="dash-backup-actions" role="group" aria-label="로컬 진단 백업 실행">
              <button type="button" className="button secondary small-button" onClick={() => void handleCopyMarkdown()}>
                <Copy size={13} aria-hidden="true" />
                진단 요약 복사 (Markdown)
              </button>
              <button type="button" className="button secondary small-button" onClick={handleExportJson}>
                <Download size={13} aria-hidden="true" />
                진단 JSON 저장
              </button>
              <button type="button" className="button secondary small-button" onClick={handleExportMarkdown}>
                <Download size={13} aria-hidden="true" />
                진단 Markdown 저장
              </button>
            </div>
            <div role="status" aria-live="polite" className="dash-live-region">
              {backupFeedback && (
                <p className="dash-live-note">
                  <Check size={13} aria-hidden="true" />
                  {backupFeedback}
                </p>
              )}
            </div>
          </div>
        </details>
      </section>
    </>
  );
}
