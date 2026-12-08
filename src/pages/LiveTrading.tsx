import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowRight, RefreshCw, Star } from 'lucide-react';
import { z } from 'zod';
import { useServerNow, useWorkbench } from '../context';
import { Badge, Change, Chart, Empty } from '../components/ui';
import { TradeInlineTooltip } from '../components/TradeInlineTooltip';
import { DEFAULT_PAPER_MAX_QTY, kisIntradaySchema, kisOrderbookSchema } from '../../shared/contracts';
import { MARKET_REFRESH_MS, MARKET_STALE_MS, marketDate, marketQuoteSchema } from '../../shared/market-data';
import { won, type KisIntraday, type KisOrderbook } from '../../shared/model';
import {
  buildKisTickPriceGuide,
  calcPositionWeightPct,
  evaluateKrxMarketSession,
  explainLiveQuoteError,
  formatKstHhmmss,
  formatSignedPct,
  formatSignedWon,
  isEditableShortcutTarget,
  resolveTradeShortcutAction,
  summarizeKisIntraday,
  summarizeKisOrderbook,
} from './trade-helpers';
import './trade-v2.css';

const marketSnapshot = z.object({
  quote: marketQuoteSchema,
  bars: z.array(z.object({ date: marketDate, close: z.number().positive() })).min(2).max(100)
    .refine(bars => bars.every((bar, i) => i === 0 || bars[i - 1].date < bar.date)),
});
const dateLabel = (date: string) => `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;

const realtimePhaseLabels = {
  stopped: '실시간 미연결',
  connecting: '실시간 연결 중',
  reconciling: 'REST 대조 필요',
  ready: '실시간 정상',
  disconnected: '실시간 수신 중단',
  error: '실시간 오류',
} as const;

/** 실제 KIS 모의 시세 조회 및 종목 진단 화면 (`/trade` 기본 모드). */
export function LiveTrading({ code, compactHelp = false }: { code: string; compactHelp?: boolean }) {
  const { state, connection, available, busy, act } = useWorkbench();
  const [params, setParams] = useSearchParams();
  const [inputCode, setInputCode] = useState(code);
  const validCode = /^\d{6}$/.test(code);
  const instrument = state.instruments.find(row => row.code === code);
  const inWatchlist = state.watchlist.includes(code);
  const kisHoldings = available && connection.balance
    ? connection.balance.positions.filter(p => p.qty > 0)
    : [];
  useEffect(() => setInputCode(code), [code]);
  function choose(next: string) {
    if (next === code) return;
    const selection = new URLSearchParams(params);
    selection.set('code', next);
    setParams(selection);
  }
  return <section className="panel trade-page live-trade trade-quote-panel" aria-label="실제 시세">
    <div className="trade-stock-picker">
      <label className="field">실제 시세 종목
        <select aria-label="실제 시세 종목" value={code} onChange={e => choose(e.target.value)}>
          {!instrument && <option value={code}>{code || '종목 선택'}</option>}
          {state.instruments.map(row => <option key={row.code} value={row.code}>{row.name} · {row.code}</option>)}
        </select>
      </label>
      <details open={!validCode || undefined}>
        <summary>종목코드 직접 입력</summary>
        <form className="button-row" onSubmit={e => { e.preventDefault(); choose(inputCode.trim()); }}>
          <label className="field">종목코드<input aria-label="실제 시세 종목코드" value={inputCode} onChange={e => setInputCode(e.target.value)} pattern="[0-9]{6}" maxLength={6} required inputMode="numeric" /></label>
          <button className="button secondary" type="submit" disabled={inputCode.trim() === code}>종목 조회</button>
        </form>
      </details>
      {validCode && <button
        type="button"
        className={`button secondary small-button trade-watch-toggle${inWatchlist ? ' active' : ''}`}
        aria-pressed={inWatchlist}
        disabled={!available || busy || !validCode}
        onClick={() => { void act('watchlist', { code }).catch(() => {}); }}
      >
        <Star size={14} aria-hidden="true" />
        {inWatchlist ? '관심종목 해제' : '관심종목 등록'}
      </button>}
    </div>
    {state.watchlist.length > 0 && <div className="trade-watchlist-bar" role="group" aria-label="관심종목 빠른 선택">
      <span className="trade-watchlist-label">관심종목</span>
      <div className="trade-watchlist-chips">
        {state.watchlist.map(wCode => {
          const item = state.instruments.find(row => row.code === wCode);
          const isNumericCode = /^\d{6}$/.test(wCode);
          const active = wCode === code;
          return <button
            key={wCode}
            type="button"
            className={`trade-watch-chip${active ? ' active' : ''}`}
            aria-pressed={active}
            disabled={!isNumericCode}
            title={!isNumericCode ? '실제 시세는 숫자 6자리 종목코드만 조회할 수 있습니다.' : undefined}
            onClick={() => { if (isNumericCode) choose(wCode); }}
          >
            <span>{item ? item.name : wCode}</span>
            {item && <small>{wCode}</small>}
            {!isNumericCode && <small>숫자 코드만 조회</small>}
          </button>;
        })}
      </div>
    </div>}
    {kisHoldings.length > 0 && <div className="trade-watchlist-bar trade-holdings-bar" role="group" aria-label="KIS 보유 종목 빠른 선택">
      <span className="trade-watchlist-label">KIS 보유</span>
      <div className="trade-watchlist-chips">
        {kisHoldings.map(pos => {
          const isNumericCode = /^\d{6}$/.test(pos.code);
          const active = pos.code === code;
          const posReturn = pos.price !== null && pos.average > 0
            ? formatSignedPct(((pos.price - pos.average) / pos.average) * 100)
            : null;
          return <button
            key={pos.code}
            type="button"
            className={`trade-watch-chip trade-holding-chip${active ? ' active' : ''}`}
            aria-pressed={active}
            disabled={!isNumericCode}
            title={!isNumericCode ? '숫자 6자리 종목코드만 시세 조회를 지원합니다.' : undefined}
            onClick={() => { if (isNumericCode) choose(pos.code); }}
          >
            <span>{pos.name || pos.code}</span>
            <small>{pos.qty.toLocaleString('ko-KR')}주</small>
            {posReturn && <small className={posReturn.tone}>{posReturn.text}</small>}
          </button>;
        })}
      </div>
    </div>}
    {!validCode && <div className="trade-error-guide" role="alert">
      <p>숫자 6자리 종목코드를 입력하세요.</p>
      {!compactHelp && <p className="trade-error-solution"><strong>해결:</strong> KRX 숫자 6자리 코드(예: <code>005930</code>)를 입력하거나 상단 종목 목록·관심종목 칩에서 선택하세요.</p>}
    </div>}
    <LiveQuote key={code} code={code} validCode={validCode} compactHelp={compactHelp} />
  </section>;
}

type LiveChartRange = 20 | 60 | 100 | 'intraday';

function LiveQuote({ code, validCode, compactHelp }: { code: string; validCode: boolean; compactHelp: boolean }) {
  const { state, available, connection, realtime, paperRisk } = useWorkbench();
  const serverNow = useServerNow();
  const [params, setParams] = useSearchParams();
  const requested = params.get('range');
  const chartRange: LiveChartRange = requested === '20'
    ? 20
    : requested === '100'
      ? 100
      : requested === 'intraday'
        ? 'intraday'
        : 60;
  const dailyRange = chartRange === 'intraday' ? 60 : chartRange;
  const [data, setData] = useState<z.infer<typeof marketSnapshot> | null>(null);
  const [reading, setReading] = useState(false), [error, setError] = useState(''), [refresh, setRefresh] = useState(0);
  const [orderbookCycle, setOrderbookCycle] = useState(0);
  const [orderbookReady, setOrderbookReady] = useState(false);
  const [orderbook, setOrderbook] = useState<KisOrderbook | null>(null);
  const [orderbookLoading, setOrderbookLoading] = useState(false);
  const [orderbookError, setOrderbookError] = useState('');
  const orderbookGenRef = useRef(0);
  const [intraday, setIntraday] = useState<KisIntraday | null>(null);
  const [intradayLoading, setIntradayLoading] = useState(false);
  const [intradayError, setIntradayError] = useState('');
  const [intradayRefresh, setIntradayRefresh] = useState(0);
  const intradayGenRef = useRef(0);
  const intradayCompletedKeyRef = useRef('');
  const lastManualIntradayRefreshRef = useRef(0);
  const [visible, setVisible] = useState(document.visibilityState === 'visible');

  useEffect(() => {
    const visibility = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);

  useEffect(() => {
    setReading(false);
    setOrderbookLoading(false);
    if (!validCode || !available || !visible) return;
    const controller = new AbortController();
    let orderbookController: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout>;

    async function readOrderbook() {
      orderbookController?.abort();
      orderbookController = new AbortController();
      const gen = ++orderbookGenRef.current;
      setOrderbookLoading(true);
      setOrderbookReady(false);
      try {
        const obRes = await fetch('/api/kis/orderbook', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: JSON.stringify({ code }),
          signal: AbortSignal.any([controller.signal, orderbookController.signal, AbortSignal.timeout(12_000)]),
        });
        const obBody: unknown = await obRes.json().catch(() => null);
        if (!obRes.ok) {
          const failure = z.object({ error: z.string().min(1).max(500) }).safeParse(obBody);
          throw new Error(
            obRes.status < 500 && failure.success
              ? failure.data.error
              : '호가 잔량을 조회하지 못했습니다. 잠시 후 다시 확인하세요.',
          );
        }
        const parsedOb = kisOrderbookSchema.safeParse(obBody);
        if (!parsedOb.success || parsedOb.data.code !== code) {
          throw new Error('호가 응답 계약을 확인하지 못했습니다.');
        }
        if (controller.signal.aborted || gen !== orderbookGenRef.current) return;
        setOrderbook(parsedOb.data);
        setOrderbookError('');
      } catch (obFailure) {
        if (controller.signal.aborted || gen !== orderbookGenRef.current) return;
        setOrderbook(null);
        setOrderbookError(
          obFailure instanceof Error && obFailure.name === 'Error'
            ? obFailure.message
            : '호가 잔량을 조회하지 못했습니다. 잠시 후 다시 확인하세요.',
        );
      } finally {
        if (!controller.signal.aborted && gen === orderbookGenRef.current) {
          setOrderbookLoading(false);
          setOrderbookReady(true);
          setOrderbookCycle(value => value + 1);
        }
      }
    }

    async function read() {
      setReading(true);
      try {
        const response = await fetch('/api/kis/market', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify({ code }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(40_000)]),
        });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          const failure = z.object({ error: z.string().min(1).max(500) }).safeParse(body);
          throw new Error(response.status < 500 && failure.success ? failure.data.error : '현재가·일봉을 조회하지 못했습니다. 연결·설정을 확인한 뒤 다시 조회하세요.');
        }
        const parsed = marketSnapshot.safeParse(body);
        if (!parsed.success || parsed.data.quote.code !== code) throw new Error('시세 응답의 종목·가격·일봉을 확인하지 못했습니다. 다시 조회하세요.');
        if (controller.signal.aborted) return;
        setData(parsed.data); setError('');
        // KIS 단일 큐 포화를 막기 위해 현재가·일봉 수신 성공 직후에만 호가를 직렬 호출한다.
        void readOrderbook();
        timer = setTimeout(read, MARKET_REFRESH_MS);
      } catch (failure) {
        if (!controller.signal.aborted) setError(failure instanceof Error && failure.name === 'Error' ? failure.message : '현재가·일봉을 조회하지 못했습니다. 연결·설정을 확인한 뒤 다시 조회하세요.');
      } finally { if (!controller.signal.aborted) setReading(false); }
    }
    timer = setTimeout(read, 200);
    return () => {
      controller.abort();
      orderbookController?.abort();
      orderbookGenRef.current += 1;
      // 비행 중 호가 요청이 cleanup으로 중단된 뒤 직후 시세 재조회가 실패하더라도 로딩 상태가 잔존하지 않도록 즉시 정리한다.
      setOrderbookLoading(false);
      clearTimeout(timer);
    };
  }, [code, validCode, available, visible, refresh]);

  // 당일 분봉은 사용자가 '당일 분봉' 탭을 명시적으로 활성화한 상태에서 현재 세대 호가 조회 완료 후 직렬 호출한다.
  useEffect(() => {
    if (chartRange !== 'intraday' || !validCode || !available || !visible) {
      intradayCompletedKeyRef.current = '';
      setIntradayLoading(false);
      return;
    }
    const isManualRetry = intradayRefresh > lastManualIntradayRefreshRef.current;
    // 현재 세대 호가가 비행 중이거나 중단(orderbookReady=false)된 뒤 직후 시세가 실패한 경우
    // 이전 완료 주기로 분봉이 1회 오발사되지 않도록 차단한다(수동 재조회 버튼은 허용).
    if (orderbookCycle === 0 || orderbookLoading || (!orderbookReady && !isManualRetry)) {
      setIntradayLoading(false);
      return;
    }
    lastManualIntradayRefreshRef.current = intradayRefresh;
    const intradayTriggerKey = `${code}|${orderbookCycle}|${intradayRefresh}`;
    if (intradayCompletedKeyRef.current === intradayTriggerKey) {
      setIntradayLoading(false);
      return;
    }
    const controller = new AbortController();
    const gen = ++intradayGenRef.current;
    setIntradayError('');
    setIntradayLoading(true);
    void (async () => {
      try {
        const response = await fetch('/api/kis/intraday', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: JSON.stringify({ code }),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
        });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) {
          const failure = z.object({ error: z.string().min(1).max(500) }).safeParse(body);
          throw new Error(
            response.status < 500 && failure.success
              ? failure.data.error
              : '당일 분봉을 조회하지 못했습니다. 잠시 후 다시 확인하세요.',
          );
        }
        const parsed = kisIntradaySchema.safeParse(body);
        if (!parsed.success || parsed.data.code !== code) {
          throw new Error('당일 분봉 응답 계약을 확인하지 못했습니다.');
        }
        if (controller.signal.aborted || gen !== intradayGenRef.current) return;
        setIntraday(parsed.data);
        setIntradayError('');
      } catch (failure) {
        if (controller.signal.aborted || gen !== intradayGenRef.current) return;
        setIntraday(null);
        setIntradayError(
          failure instanceof Error && failure.name === 'Error'
            ? failure.message
            : '당일 분봉을 조회하지 못했습니다. 잠시 후 다시 확인하세요.',
        );
      } finally {
        if (!controller.signal.aborted && gen === intradayGenRef.current) {
          intradayCompletedKeyRef.current = intradayTriggerKey;
          setIntradayLoading(false);
        }
      }
    })();
    return () => {
      controller.abort();
      intradayGenRef.current += 1;
      setIntradayLoading(false);
    };
  }, [chartRange, code, validCode, available, visible, orderbookCycle, orderbookLoading, orderbookReady, intradayRefresh]);

  const stale = data && (!available || !visible || Boolean(error) || serverNow - Date.parse(data.quote.receivedAt) >= MARKET_STALE_MS);
  const status = !validCode ? '종목코드 확인 필요' : !visible ? '자동 조회 일시정지'
    : !available ? '로컬 서버 연결 대기'
    : reading ? (data ? '조회 중 · 이전 수신값' : '조회 중')
    : error && !data ? '시세 조회 실패 · 수신값 없음'
    : stale ? '이전 수신값 · 최신 아님' : data ? '수신 완료' : '수신 대기';
  const bars = data?.bars.slice(-dailyRange) ?? [];
  const orderbookSummary = orderbook ? summarizeKisOrderbook(orderbook) : null;
  const intradaySummary = intraday ? summarizeKisIntraday(intraday.bars) : null;
  function selectRange(next: LiveChartRange) {
    if (next === 'intraday') {
      if (requested === 'intraday') return;
    } else if (requested === String(next) || (requested === null && next === 60)) {
      return;
    }
    const selection = new URLSearchParams(params);
    selection.set('range', String(next));
    setParams(selection, { replace: true });
  }

  // 실제 시세 전용 키보드 단축키 (R: 시세 재조회, 1/2/3/4: 20·60·100일봉·당일 분봉) — 입력 요소·반복 키 차단 및 한글 IME 호환
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (isEditableShortcutTarget(event.target)) return;
      const action = resolveTradeShortcutAction(event);
      if (action === 'refresh') {
        if (!reading && visible && available && validCode) {
          event.preventDefault();
          setRefresh(value => value + 1);
        }
      } else if (action === 'range1') {
        event.preventDefault();
        selectRange(20);
      } else if (action === 'range2') {
        event.preventDefault();
        selectRange(60);
      } else if (action === 'range3') {
        event.preventDefault();
        selectRange(100);
      } else if (action === 'range4') {
        event.preventDefault();
        selectRange('intraday');
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [reading, visible, available, validCode, requested, params, setParams]);

  // 호가·가격제한폭 요약 계산
  const quote = data?.quote;
  const validBand = Boolean(quote && quote.lower > 0 && quote.upper > quote.lower && quote.price > 0);
  const upperRoom = validBand && quote ? formatSignedPct(((quote.upper - quote.price) / quote.price) * 100) : null;
  const lowerRoom = validBand && quote ? formatSignedPct(((quote.lower - quote.price) / quote.price) * 100) : null;
  const bandPct = validBand && quote
    ? Math.min(100, Math.max(0, Math.round(((quote.price - quote.lower) / (quote.upper - quote.lower)) * 100)))
    : null;
  const tradeStateLabel = !quote
    ? '미제공'
    : quote.stopped
      ? '거래정지'
      : quote.liquidation === true
        ? '정리매매 주의'
        : quote.liquidation === false
          ? '정상 거래'
          : '정리매매 미제공';

  // 선택 구간 일봉 추세 및 SMA 20/60 계산
  const trendSummary = (() => {
    if (!data || bars.length === 0) return null;
    const firstClose = bars[0].close;
    const lastClose = bars[bars.length - 1].close;
    const diff = formatSignedWon(lastClose - firstClose);
    const pct = firstClose > 0 ? formatSignedPct(((lastClose - firstClose) / firstClose) * 100) : { text: '0.00%', tone: '' as const };
    let maxBar = bars[0];
    let minBar = bars[0];
    for (const bar of bars) {
      if (bar.close > maxBar.close) maxBar = bar;
      if (bar.close < minBar.close) minBar = bar;
    }
    const allBars = data.bars;
    const latestClose = allBars[allBars.length - 1].close;
    const computeSma = (period: number) => {
      if (allBars.length < period) return null;
      const avg = allBars.slice(-period).reduce((sum, bar) => sum + bar.close, 0) / period;
      const disparity = avg > 0 ? formatSignedPct(((latestClose - avg) / avg) * 100) : { text: '0.00%', tone: '' as const };
      return { avg, disparity };
    };
    return { diff, pct, maxBar, minBar, sma20: computeSma(20), sma60: computeSma(60) };
  })();

  // 선택 종목 KIS 모의 보유·위험·연계 허브 계산 (DEMO 현금/가격 미사용)
  const marketSession = evaluateKrxMarketSession(available ? serverNow : NaN);
  const kisBalance = available && connection.balance ? connection.balance : undefined;
  const kisPosition = kisBalance
    ? kisBalance.positions.find(p => p.code === code && p.qty > 0)
    : undefined;
  const kisPositionProfit = kisPosition && quote
    ? formatSignedWon((quote.price - kisPosition.average) * kisPosition.qty, '평가 불가')
    : null;
  const kisPositionReturn = kisPosition && quote && kisPosition.average > 0
    ? formatSignedPct(((quote.price - kisPosition.average) / kisPosition.average) * 100)
    : null;
  const kisPositionWeight = kisPosition && quote && kisBalance
    ? calcPositionWeightPct(kisPosition.qty, quote.price, kisBalance.totalEquity)
    : null;
  const instrument = state.instruments.find(row => row.code === code);
  const manualMaxQty = state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY;
  const tickGuide = quote
    ? buildKisTickPriceGuide(quote, kisBalance?.cash, state.risk.maxOrder, manualMaxQty, {
        market: instrument?.market,
        name: instrument?.name ?? kisPosition?.name,
      })
    : null;
  const realtimeLabel = available && realtime ? realtimePhaseLabels[realtime.phase] : '실시간 미확인';
  const kisStrategies = state.strategies.filter(s => (s.environment ?? 'demo') === 'kis-paper' && s.code === code);
  const activeKisStrategies = kisStrategies.filter(s => s.active).length;
  const journalCount = state.journal.filter(j => j.code === code).length;
  const paperTarget = validCode ? `/paper?code=${encodeURIComponent(code)}` : '/paper';

  const preTradeAlerts: { id: string; level: 'high' | 'info'; text: string; link?: { to: string; label: string } }[] = [];
  if (quote?.stopped) {
    preTradeAlerts.push({ id: 'stopped', level: 'high', text: '거래정지 종목입니다. 주문이 거부되므로 해제 여부를 먼저 확인하세요.' });
  }
  if (quote?.liquidation) {
    preTradeAlerts.push({ id: 'liquidation', level: 'high', text: '정리매매 지정 종목입니다. 가격 급변과 상장폐지 일정을 반드시 확인하세요.' });
  }
  if (available && state.risk.halted) {
    preTradeAlerts.push({ id: 'halted', level: 'high', text: '긴급정지가 켜져 신규 주문이 차단됩니다.', link: { to: '/risk', label: '위험관리 확인' } });
  }
  if (available && paperRisk && paperRisk.unresolvedCount > 0) {
    preTradeAlerts.push({ id: 'unresolved', level: 'high', text: `불명·전송 중 KIS 주문 ${paperRisk.unresolvedCount}건이 남아 있습니다. 원장 대조 후 주문하세요.`, link: { to: paperTarget, label: '원장 대조' } });
  }
  if (available && !marketSession.isRegular && marketSession.phase !== 'unknown') {
    preTradeAlerts.push({ id: 'session', level: 'info', text: `${marketSession.label} · ${marketSession.detail}` });
  }
  if (available && connection.status.phase === 'stale') {
    preTradeAlerts.push({ id: 'stale-account', level: 'info', text: 'KIS 계좌 잔고가 오래된 상태입니다. 주문 전 최신 잔고를 다시 조회하세요.', link: { to: '/settings', label: '잔고 조회' } });
  }

  const quoteErrorGuide = error ? explainLiveQuoteError(error) : null;

  return <>
    <div className="trade-quote-source">
      <strong>KIS 모의 · KRX 시세</strong>
      <span role="group" aria-label="실제 시세 상태" className={stale || error ? 'trade-quote-warning' : ''}>{status}</span>
      <span
        className={`trade-session-badge phase-${marketSession.phase}`}
        role="status"
        aria-label="KRX 장 상태"
        title={marketSession.detail}
      >
        {marketSession.label}
      </span>
      <div className="trade-quote-inline-actions">
        <button className="button secondary small-button" disabled={reading || !visible || !available || !validCode} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={14} />시세 다시 조회</button>
        {validCode && <Link className="button primary small-button" to={`/paper?code=${code}`}>KIS 모의 주문 화면<ArrowRight size={14} /></Link>}
      </div>
    </div>
    <section className="trade-kpi-strip" aria-label="실제 시세 핵심 지표 요약">
      <div className="trade-kpi-card trade-kpi-primary">
        <span className="trade-kpi-label">현재가 · 전일 대비</span>
        {data && quote ? <>
          <div className="quote">
            <strong role="group" aria-label="실제 현재가">{won(quote.price)}<small>원</small></strong>
            <Change value={quote.change} />
            {stale && <Badge tone="amber">이전 수신값</Badge>}
            {quote.stopped && <Badge tone="amber">거래정지</Badge>}
            {quote.liquidation && <Badge tone="amber">정리매매 · 주의</Badge>}
          </div>
          <p className="trade-quote-time">서버 시세 수신 <time dateTime={quote.receivedAt}>{new Date(quote.receivedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })} KST</time> · 체결 시각 미제공</p>
        </> : (
          <p className="trade-kpi-placeholder">{reading ? '실제 시세 수신 중...' : '시세 미수신'}</p>
        )}
      </div>
      <div className="trade-kpi-card">
        <span className="trade-kpi-label">KIS 주문가능 현금</span>
        <strong className="trade-kpi-value">
          {!available ? '상태 미확인' : !kisBalance ? '잔고 미조회' : `${won(kisBalance.cash)}원`}
        </strong>
        <span className="trade-kpi-sub">
          {!available
            ? '로컬 연결 확인 필요'
            : !kisBalance
              ? '연결·설정에서 잔고 조회'
              : tickGuide?.estimatedOrderLimitQty !== null && tickGuide?.estimatedOrderLimitQty !== undefined
                ? `현재가 · 1회 한도·수동 상한 내 최대 ${tickGuide.estimatedOrderLimitQty.toLocaleString('ko-KR')}주`
                : '시세 수신 후 수량 참고'}
        </span>
      </div>
      <div className="trade-kpi-card">
        <span className="trade-kpi-label">선택 종목 KIS 보유 · 손익</span>
        <strong className={`trade-kpi-value ${kisPositionProfit?.tone ?? ''}`}>
          {!available
            ? '상태 미확인'
            : !kisBalance
              ? '잔고 미조회'
              : !kisPosition
                ? '미보유'
                : kisPositionProfit ? kisPositionProfit.text : `${kisPosition.qty.toLocaleString('ko-KR')}주`}
        </strong>
        <span className="trade-kpi-sub">
          {kisPosition
            ? `${kisPosition.qty.toLocaleString('ko-KR')}주 · 평단 ${won(kisPosition.average)}원${kisPositionReturn ? ` (${kisPositionReturn.text})` : ''}`
            : available && kisBalance ? '보유 수량 0주' : '계좌 잔고 확인 전'}
        </span>
      </div>
      <div className="trade-kpi-card">
        <span className="trade-kpi-label">거래 · 위험 준비</span>
        <strong className={`trade-kpi-value ${state.risk.halted || quote?.stopped || quote?.liquidation ? 'up' : ''}`}>
          {!available ? '상태 미확인' : state.risk.halted ? '긴급정지 켜짐' : tradeStateLabel}
        </strong>
        <span className="trade-kpi-sub">
          {!available
            ? '연결 복구 대기'
            : `${realtimeLabel} · ${paperRisk ? `불명 ${paperRisk.unresolvedCount}건` : '불명 미확인'}`}
        </span>
      </div>
    </section>
    {error && <div className="notice warning trade-contextual-alert" role="alert">
      <div className="trade-contextual-alert-body">
        <p className="trade-contextual-alert-main">{error} <Link className="text-link" to="/settings">연결·설정</Link></p>
        {quoteErrorGuide && (
          <dl className="trade-error-cause-solution">
            <div><dt>원인</dt><dd>{quoteErrorGuide.cause}</dd></div>
            <div>
              <dt>해결</dt>
              <dd>
                {quoteErrorGuide.solution}
                {quoteErrorGuide.actionTo && quoteErrorGuide.actionLabel && quoteErrorGuide.actionTo !== '/settings' && (
                  <> <Link className="text-link" to={quoteErrorGuide.actionTo}>{quoteErrorGuide.actionLabel} ↗</Link></>
                )}
              </dd>
            </div>
          </dl>
        )}
      </div>
    </div>}
    {preTradeAlerts.length > 0 && <div className="trade-guard-strip" role="region" aria-label="KIS 거래 전 안전 점검">
      {preTradeAlerts.map(item => (
        <div key={item.id} className={`trade-guard-item ${item.level}`}>
          <AlertTriangle size={14} aria-hidden="true" />
          <span>{item.text}</span>
          {item.link && <Link className="text-link" to={item.link.to}>{item.link.label} ↗</Link>}
        </div>
      ))}
    </div>}
    <div className="trade-live-grid">
      <div className="trade-live-main">
        {data && quote && <dl className="trade-quote-metrics" aria-label="실제 호가 및 가격제한폭 요약">
          <div>
            <dt>상한가</dt>
            <dd>{quote.upper > 0 ? <>{won(quote.upper)}원{upperRoom !== null && <small className={`trade-metric-sub ${upperRoom.tone}`}>상단 여유 {upperRoom.text}</small>}</> : '계산 불가'}</dd>
          </div>
          <div>
            <dt>하한가</dt>
            <dd>{quote.lower > 0 ? <>{won(quote.lower)}원{lowerRoom !== null && <small className={`trade-metric-sub ${lowerRoom.tone}`}>하단 여유 {lowerRoom.text}</small>}</> : '계산 불가'}</dd>
          </div>
          <div>
            <dt className="trade-label-with-tip">
              <span>호가 단위</span>
              <TradeInlineTooltip
                label="호가 단위"
                title="KRX 최소 호가 단위 (tickSize)"
                content="지정가 주문 시 허용되는 최소 가격 간격입니다. 호가 단위 배수가 아닌 가격을 입력하면 거래소에서 주문이 거부됩니다."
                compact={compactHelp}
                align="right"
              />
            </dt>
            <dd>{won(quote.tickSize)}원</dd>
          </div>
          <div>
            <dt className="trade-label-with-tip">
              <span>가격제한폭 위치</span>
              <TradeInlineTooltip
                label="가격제한폭 위치"
                title="당일 가격제한폭 내 현재 위치"
                content="당일 하한가(0%)~상한가(100%) 범위에서 현재가의 상대 위치입니다. 80% 이상·20% 이하 극단 구간은 변동성 주의가 필요합니다."
                compact={compactHelp}
              />
            </dt>
            <dd>
              {validBand && bandPct !== null ? <>
                <span>{bandPct}%</span>
                <div className="trade-band-meter" aria-hidden="true"><span style={{ width: `${bandPct}%` }} /></div>
              </> : <span>계산 불가</span>}
            </dd>
          </div>
          <div>
            <dt>누적 거래량</dt>
            <dd>{quote.volume === undefined ? '미제공' : `${won(quote.volume)}주`}</dd>
          </div>
          <div>
            <dt>업종 · 거래 상태</dt>
            <dd>{quote.sector || '미제공'} · {tradeStateLabel}</dd>
          </div>
        </dl>}
        {data ? <>
          <div className="chart-toolbar">
            <div className="tabs" role="group" aria-label="일봉 범위">
              {([20, 60, 100] as const).map(n => (
                <button key={n} type="button" className={chartRange === n ? 'active' : ''} aria-pressed={chartRange === n} onClick={() => selectRange(n)}>{n}일봉</button>
              ))}
              <button type="button" className={chartRange === 'intraday' ? 'active' : ''} aria-pressed={chartRange === 'intraday'} onClick={() => selectRange('intraday')}>당일 분봉</button>
            </div>
            {chartRange === 'intraday' ? (
              <p className="trade-bars-caption">
                {intradayLoading && !intraday
                  ? 'KIS 당일 체결 분봉을 조회하고 있습니다...'
                  : intraday && intraday.bars.length > 0
                    ? `KIS 당일 체결 분봉 · ${intraday.bars.length}개 (최대 30개 · 당일 제공) · 기준 ${dateLabel(intraday.sessionDate)} ${formatKstHhmmss(intraday.bars.at(-1)!.time)}`
                    : intradayError
                      ? '당일 분봉 조회 실패 · 일봉·현재가는 유지됩니다'
                      : 'KIS 당일 체결 분봉 · 최대 30개 · 당일 제공'}
              </p>
            ) : (
              <p className="trade-bars-caption">KIS 수정 종가 · {bars.length}개 거래일{bars.length < dailyRange && ` (선택 ${dailyRange}일)`} · 마지막 거래일 {dateLabel(bars.at(-1)!.date)}</p>
            )}
          </div>
          {chartRange === 'intraday' ? (
            intradayError ? (
              <div className="trade-intraday-error" role="status">
                <p>{intradayError}</p>
                <button
                  type="button"
                  className="button secondary small-button"
                  disabled={intradayLoading || !visible || !available || !validCode}
                  onClick={() => setIntradayRefresh(v => v + 1)}
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  당일 분봉 다시 조회
                </button>
              </div>
            ) : intradayLoading && !intraday ? (
              <Empty title="당일 분봉을 조회하고 있습니다">KIS 당일 체결 분봉(최대 30개)을 수신하면 차트를 표시합니다.</Empty>
            ) : intraday && intraday.bars.length === 0 ? (
              <Empty title="당일 분봉 미제공">당일 정규장 체결 분봉이 아직 없습니다 (최대 30개 · 당일 제공)</Empty>
            ) : intraday && intradaySummary ? (
              <>
                {intraday.bars.length >= 2 ? (
                  <Chart values={intraday.bars.map(bar => bar.close)} height={250} label={`${code} KIS 당일 분봉 종가 ${intraday.bars.length}개`} />
                ) : (
                  <Empty title="당일 분봉 1개 수신">선 차트는 2개 이상 체결 분봉부터 표시합니다 (가짜 봉을 합성하지 않습니다).</Empty>
                )}
                <div className="chart-axis">
                  <span>{intradaySummary.firstTime}</span>
                  <span>당일 체결 분봉 · 원 (최대 30개)</span>
                  <span>{intradaySummary.lastTime}</span>
                </div>
                <section className="trade-trend-summary" aria-label="당일 분봉 구간 요약">
                  <dl className="trade-trend-grid">
                    <div>
                      <dt>분봉 구간 등락</dt>
                      <dd className={intradaySummary.changePct.tone}>{intradaySummary.changePct.text} <small>({intradaySummary.changeDiff.text})</small></dd>
                    </div>
                    <div>
                      <dt>구간 시가 / 종가</dt>
                      <dd>{won(intradaySummary.open)}원 / {won(intradaySummary.close)}원</dd>
                    </div>
                    <div>
                      <dt>구간 고가 / 저가</dt>
                      <dd>고가 {won(intradaySummary.high)}원 · 저가 {won(intradaySummary.low)}원</dd>
                    </div>
                    <div>
                      <dt>구간 누적 체결량</dt>
                      <dd>{won(intradaySummary.totalVolume)}주</dd>
                    </div>
                  </dl>
                </section>
              </>
            ) : (
              <Empty title="당일 분봉 대기 중">당일 정규장 체결 분봉이 아직 없습니다 (최대 30개 · 당일 제공)</Empty>
            )
          ) : (
            <>
              <Chart values={bars.map(bar => bar.close)} height={250} label={`${code} KIS 수정 일봉 종가 ${bars.length}개`} />
              <div className="chart-axis"><span>{dateLabel(bars[0].date)}</span><span>거래일 · 원</span><span>{dateLabel(bars.at(-1)!.date)}</span></div>
              {trendSummary && <section className="trade-trend-summary" aria-label="선택 구간 일봉 추세 요약">
                <dl className="trade-trend-grid">
                  <div>
                    <dt>선택 구간 수익률</dt>
                    <dd className={trendSummary.pct.tone}>{trendSummary.pct.text} <small>({trendSummary.diff.text})</small></dd>
                  </div>
                  <div>
                    <dt>구간 최고 / 최저 종가</dt>
                    <dd>{`최고 ${won(trendSummary.maxBar.close)}원 (${dateLabel(trendSummary.maxBar.date)} 기준) · 최저 ${won(trendSummary.minBar.close)}원 (${dateLabel(trendSummary.minBar.date)} 기준)`}</dd>
                  </div>
                  <div>
                    <dt className="trade-label-with-tip">
                      <span>20일 이동평균 (SMA 20)</span>
                      <TradeInlineTooltip
                        label="20일 이동평균"
                        title="단순 이동평균과 이격도"
                        content="최근 20거래일 수정 종가의 평균과 현재 종가 대비 이격(%)입니다. 양수(+)는 평균 위, 음수(-)는 평균 아래 추세를 뜻합니다."
                        compact={compactHelp}
                      />
                    </dt>
                    <dd>{trendSummary.sma20
                      ? <>{won(trendSummary.sma20.avg)}원 <small className={trendSummary.sma20.disparity.tone}>이격 {trendSummary.sma20.disparity.text}</small></>
                      : '표본 부족 (20거래일 미만)'}</dd>
                  </div>
                  <div>
                    <dt>60일 이동평균 (SMA 60)</dt>
                    <dd>{trendSummary.sma60
                      ? <>{won(trendSummary.sma60.avg)}원 <small className={trendSummary.sma60.disparity.tone}>이격 {trendSummary.sma60.disparity.text}</small></>
                      : '표본 부족 (60거래일 미만)'}</dd>
                  </div>
                </dl>
              </section>}
            </>
          )}
        </> : <Empty title={reading ? '실제 시세를 조회하고 있습니다' : '실제 시세 미수신'}>종목의 현재가와 일봉을 함께 수신하면 표시합니다.</Empty>}
      </div>
      <div className="trade-live-rail">
        {data && quote && <section className="trade-orderbook" aria-label="실시간 10단계 호가·잔량">
          <div className="trade-orderbook-head">
            <h3 className="trade-label-with-tip">
              <span>실시간 10단계 호가·잔량</span>
              <TradeInlineTooltip
                label="실시간 10단계 호가 잔량"
                title="KIS 10단계 호가·잔량 (읽기 전용)"
                content="KIS 모의 API의 매도 10~1호가와 매수 1~10호가 잔량을 표시합니다. 장외·호가 공백·조회 실패 시 가짜 잔량을 합성하지 않습니다."
                compact={compactHelp}
                align="right"
              />
            </h3>
            <div className="trade-orderbook-meta">
              {stale && orderbook && orderbookSummary?.hasDepth && !orderbookError && (
                <Badge tone="amber">이전 수신값</Badge>
              )}
              {orderbook?.asprTime && (
                <span className="trade-orderbook-time">기준 {formatKstHhmmss(orderbook.asprTime)} KST</span>
              )}
            </div>
          </div>
          {orderbookLoading && !orderbook && !orderbookError ? (
            <p className="trade-orderbook-empty" role="status">실시간 10단계 호가·잔량을 조회하고 있습니다...</p>
          ) : orderbook && orderbookSummary && orderbookSummary.hasDepth && !orderbookError ? (
            <>
              <div className="trade-orderbook-colhead" aria-hidden="true">
                <span>구분</span>
                <span>호가 (원)</span>
                <span>잔량 (주)</span>
              </div>
              <div className="trade-orderbook-asks" role="list" aria-label="매도 호가 10단계">
                {orderbookSummary.asksDesc.map(row => {
                  const barPct = Math.max(2, Math.round((row.qty / orderbookSummary.maxQty) * 100));
                  const isCurrent = row.price === quote.price;
                  return (
                    <div key={`ask-${row.level}`} role="listitem" className={`trade-ob-row ask${isCurrent ? ' current' : ''}`}>
                      <span className="trade-ob-level">매도 {row.level}</span>
                      <strong className="trade-ob-price">{won(row.price)}</strong>
                      <span className="trade-ob-qty">
                        <span className="trade-ob-bar ask" style={{ width: `${barPct}%` }} aria-hidden="true" />
                        <span className="trade-ob-qty-text">{won(row.qty)}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="trade-orderbook-mid">
                <span>스프레드 {orderbookSummary.spread !== null ? `${won(orderbookSummary.spread)}원` : '—'}</span>
                {orderbook.expectedPrice !== undefined && (
                  <span>예상체결 <strong>{won(orderbook.expectedPrice)}원</strong></span>
                )}
              </div>
              <div className="trade-orderbook-bids" role="list" aria-label="매수 호가 10단계">
                {orderbookSummary.bidsAsc.map(row => {
                  const barPct = Math.max(2, Math.round((row.qty / orderbookSummary.maxQty) * 100));
                  const isCurrent = row.price === quote.price;
                  return (
                    <div key={`bid-${row.level}`} role="listitem" className={`trade-ob-row bid${isCurrent ? ' current' : ''}`}>
                      <span className="trade-ob-level">매수 {row.level}</span>
                      <strong className="trade-ob-price">{won(row.price)}</strong>
                      <span className="trade-ob-qty">
                        <span className="trade-ob-bar bid" style={{ width: `${barPct}%` }} aria-hidden="true" />
                        <span className="trade-ob-qty-text">{won(row.qty)}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="trade-orderbook-totals" role="group" aria-label="매도·매수 총 잔량 요약">
                <div className="trade-ob-total ask">
                  <span>총 매도 잔량</span>
                  <strong>{won(orderbook.totalAskQty)}주</strong>
                </div>
                <div className="trade-ob-total bid">
                  <span>총 매수 잔량</span>
                  <strong>{won(orderbook.totalBidQty)}주</strong>
                </div>
              </div>
              {orderbookSummary.askRatioPct !== null && orderbookSummary.bidRatioPct !== null && (
                <div className="trade-ob-balance-bar" role="img" aria-label={`총 잔량 비율 매도 ${orderbookSummary.askRatioPct}% 대 매수 ${orderbookSummary.bidRatioPct}%`}>
                  <span className="ask" style={{ width: `${orderbookSummary.askRatioPct}%` }} />
                  <span className="bid" style={{ width: `${orderbookSummary.bidRatioPct}%` }} />
                </div>
              )}
            </>
          ) : (
            <div className="trade-orderbook-fallback" role="status">
              <p>실시간 호가 잔량 미제공 (장외·호가 공백 또는 조회 실패)</p>
              {orderbookError && <small>{orderbookError}</small>}
            </div>
          )}
        </section>}
        {data && quote && tickGuide && tickGuide.levels.length > 0 && <div className="trade-tick-guide" role="group" aria-label="호가 단위 지정가 참고">
          <div className="trade-tick-guide-head">
            <span className="trade-tick-guide-title trade-label-with-tip">
              <span>호가 단위 지정가 참고</span>
              <TradeInlineTooltip
                label="호가 단위 지정가 참고"
                title="지정가 입력 전 참고 호가"
                content="현재가를 중심으로 ±1~2호가 단위 가격을 미리 계산했습니다. 실제 KIS 모의 주문 전송은 전용 /paper 화면에서 수행합니다."
                compact={compactHelp}
                align="right"
              />
            </span>
            {!compactHelp && <span className="trade-tick-guide-sub">단위 {won(quote.tickSize)}원</span>}
          </div>
          <div className="trade-tick-pills">
            {tickGuide.levels.map(level => (
              <div key={level.offset} className={`trade-tick-pill${level.isCurrent ? ' current' : level.offset > 0 ? ' ask' : ' bid'}`}>
                <span>{level.label}</span>
                <strong>{won(level.price)}원</strong>
              </div>
            ))}
          </div>
        </div>}
        <section className="trade-hub" aria-label="선택 종목 KIS 모의 매매 및 워크스페이스 현황">
          <div className="trade-hub-grid">
            <article className="trade-hub-card">
              <h3>선택 종목 KIS 모의 보유</h3>
              <dl className="trade-hub-list">
                <div>
                  <dt>보유 요약</dt>
                  <dd>{!available
                    ? '상태 미확인'
                    : !kisBalance
                      ? 'KIS 잔고 미조회 (연결·설정에서 조회)'
                      : !kisPosition
                        ? '해당 종목 KIS 모의 보유 없음'
                        : `보유 ${kisPosition.qty.toLocaleString('ko-KR')}주 · 주문가능 ${kisPosition.sellable !== undefined ? `${kisPosition.sellable.toLocaleString('ko-KR')}주` : '미확인'} · 평단 ${kisPosition.average.toLocaleString('ko-KR', { maximumFractionDigits: 20 })}원`}</dd>
                </div>
                {kisPosition && <div>
                  <dt>현재 수신가 기준 평가손익</dt>
                  <dd className={kisPositionProfit?.tone ?? ''}>
                    {kisPositionProfit ? kisPositionProfit.text : '현재가 수신 후 계산'}
                    {kisPositionReturn && <small className={`trade-metric-sub ${kisPositionReturn.tone}`}>{kisPositionReturn.text}</small>}
                    {kisPositionWeight !== null && <small className="trade-metric-sub muted">비중 {kisPositionWeight}%</small>}
                  </dd>
                </div>}
                <div>
                  <dt>KIS 주문가능 현금 · 매수 참고</dt>
                  <dd>{!available
                    ? '상태 미확인'
                    : !kisBalance
                      ? 'KIS 잔고 미조회'
                      : `${won(kisBalance.cash)}원${tickGuide?.estimatedOrderLimitQty !== null && tickGuide?.estimatedOrderLimitQty !== undefined ? ` · 1회 한도·수동 상한 내 최대 ${tickGuide.estimatedOrderLimitQty.toLocaleString('ko-KR')}주` : ''}`}</dd>
                </div>
              </dl>
            </article>
            <article className="trade-hub-card">
              <h3 className="trade-label-with-tip">
                <span>KIS 주문 · 위험 준비 상태</span>
                <TradeInlineTooltip
                  label="KIS 주문 위험 준비 상태"
                  title="주문 전 필수 안전장치"
                  content="공통 긴급정지, 1회·종목 한도, KIS 수동 수량 상한, 실시간 대조 및 불명 주문 건수를 주문 전 한눈에 확인합니다."
                  compact={compactHelp}
                  align="right"
                />
              </h3>
              <dl className="trade-hub-list">
                <div>
                  <dt>신규 주문 제어</dt>
                  <dd>{!available ? '상태 미확인' : state.risk.halted ? '긴급정지 켜짐 (신규 주문 정지)' : '긴급정지 꺼짐 (정상)'}</dd>
                </div>
                <div>
                  <dt>KIS 수동 주문 상한</dt>
                  <dd>{available ? `1회 ${state.paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY}주` : '미확인'}</dd>
                </div>
                <div>
                  <dt>공통 한도</dt>
                  <dd>{available ? `1회 ${won(state.risk.maxOrder)}원 / 종목별 ${won(state.risk.maxPosition)}원` : '미확인'}</dd>
                </div>
                <div>
                  <dt>실시간 · 불명 상태</dt>
                  <dd>{!available ? '상태 미확인' : `${realtimeLabel} · ${paperRisk ? `불명·전송 중 ${paperRisk.unresolvedCount}건` : '불명·전송 중 미확인'}`}</dd>
                </div>
              </dl>
            </article>
            <article className="trade-hub-card">
              <h3>연계 전략 · 연구 · 일지 허브</h3>
              <dl className="trade-hub-list">
                <div>
                  <dt>선택 종목 KIS 모의 전략</dt>
                  <dd>{available ? `저장 ${kisStrategies.length}개 · 실행 중 ${activeKisStrategies}개` : '미확인'}</dd>
                </div>
                <div>
                  <dt>선택 종목 매매일지</dt>
                  <dd>{available ? `기록 ${journalCount}건` : '미확인'}</dd>
                </div>
              </dl>
              <div className="trade-hub-links">
                <Link className="text-link" to={paperTarget}>KIS 모의 매매·원장 대조 ↗</Link>
                <Link className="text-link" to="/strategies?environment=kis-paper">KIS 전략 스튜디오 ↗</Link>
                <Link className="text-link" to="/backtest">일봉 백테스트 ↗</Link>
                <Link className="text-link" to="/journal">매매일지 기록 ↗</Link>
              </div>
            </article>
          </div>
        </section>
      </div>
    </div>
    {!compactHelp && (
      <aside className="trade-shortcut-hint-bar" role="note" aria-label="단축키 빠른 힌트">
        <span><kbd>?</kbd> 도움말</span>
        <span><kbd>R</kbd> 시세 재조회</span>
        <span><kbd>1</kbd>·<kbd>2</kbd>·<kbd>3</kbd>·<kbd>4</kbd> 일봉·분봉 범위</span>
      </aside>
    )}
    <details className="trade-data-details">
      <summary>시세 출처와 자동 갱신</summary>
      <p>KIS 모의 서버의 KRX 현재가·수정 일봉·10단계 호가와 당일 체결 분봉(분봉 탭 활성화 시 최대 30개)을 조회합니다. 완료 {MARKET_REFRESH_MS / 1000}초 후 직렬 갱신하며, 실패하면 직접 다시 조회할 수 있습니다. 장외에는 마지막 시세가 표시되며 빈 호가는 합성하지 않습니다.</p>
      {data && quote && <div className="trade-facts"><div><span>거래량</span><strong>{quote.volume === undefined ? '미제공' : `${won(quote.volume)}주`}</strong></div><div><span>업종</span><strong>{quote.sector || '미제공'}</strong></div></div>}
    </details>
  </>;
}
