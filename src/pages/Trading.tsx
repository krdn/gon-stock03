import { LiveTrading } from './LiveTrading';
import { TradeHelpPanel } from '../components/TradeHelpPanel';
import { TradeInlineTooltip } from '../components/TradeInlineTooltip';
import { useEffect, useId, useRef, useState } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, BookOpen, Pencil, SlidersHorizontal, X } from 'lucide-react';
import { useWorkbench } from '../context';
import { Badge, Change, Chart, Empty, Panel } from '../components/ui';
import { orderInput, type OrderInput } from '../../shared/contracts';
import { orderStatus, won, equity, type DemoOrderType, type Instrument, type Order } from '../../shared/model';
import {
  DEMO_QTY_RATIOS,
  calcDemoFee,
  calcDemoSettlement,
  calcMaxBuyableQtyWithFee,
  calcRatioQty,
  evaluateDemoOrderGuards,
  explainDemoCancelError,
  explainDemoReviseError,
  explainDemoValidation,
  formatSignedPct,
  formatSignedWon,
  isEditableShortcutTarget,
  readCompactHelpPreference,
  resolveTradeShortcutAction,
  writeCompactHelpPreference,
} from './trade-helpers';

export function Trade() {
  const [params, setParams] = useSearchParams();
  const code = params.get('code') ?? '005930';
  const demo = params.get('mode') === 'demo';
  const [helpOpen, setHelpOpen] = useState(false);
  const [compactHelp, setCompactHelp] = useState<boolean>(() => readCompactHelpPreference());
  const helpPanelId = useId();
  const helpToggleRef = useRef<HTMLButtonElement>(null);

  function closeHelp() {
    setHelpOpen(false);
    helpToggleRef.current?.focus();
  }

  function toggleCompactHelp() {
    setCompactHelp(prev => {
      const next = !prev;
      writeCompactHelpPreference(next);
      return next;
    });
  }

  // 공통 키보드 단축키 (? 도움말 토글, Esc 도움말 닫기) — 입력 요소·반복 키 차단 및 한글 IME 호환
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const action = resolveTradeShortcutAction(event);
      if (action === 'escape' && helpOpen) {
        if (document.querySelector('dialog[open]')) return;
        event.preventDefault();
        closeHelp();
        return;
      }
      if (isEditableShortcutTarget(event.target)) return;
      if (action === 'help') {
        event.preventDefault();
        setHelpOpen(open => !open);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [helpOpen]);

  return <>
    <div className="trade-top-bar">
      <div className="tabs trade-mode" role="group" aria-label="트레이딩 환경">
        <button className={!demo ? 'active' : ''} aria-pressed={!demo} onClick={() => { if (demo) setParams({ code }); }}>실제 시세</button>
        <button className={demo ? 'active' : ''} aria-pressed={demo} onClick={() => { if (!demo) setParams({ code, mode: 'demo' }); }}>DEMO 연습</button>
      </div>
      <div className="trade-top-actions">
        <button
          type="button"
          className={`button small-button secondary trade-compact-toggle${compactHelp ? ' active' : ''}`}
          aria-pressed={compactHelp}
          title={compactHelp ? '간소화 모드 켜짐: 인라인 툴팁과 보조 힌트를 숨깁니다.' : '간소화 모드 꺼짐: 인라인 툴팁과 보조 힌트를 표시합니다.'}
          onClick={toggleCompactHelp}
        >
          <SlidersHorizontal size={13} aria-hidden="true" />
          힌트 간소화 {compactHelp ? 'ON' : 'OFF'}
        </button>
        <button
          ref={helpToggleRef}
          type="button"
          className={`button small-button ${helpOpen ? 'primary' : 'secondary'} trade-help-toggle`}
          aria-expanded={helpOpen}
          aria-controls={helpOpen ? helpPanelId : undefined}
          onClick={() => setHelpOpen(open => !open)}
        >
          <BookOpen size={14} aria-hidden="true" />
          사용방법 도움말
        </button>
      </div>
    </div>
    {helpOpen && (
      <TradeHelpPanel
        panelId={helpPanelId}
        onClose={closeHelp}
        compactHelp={compactHelp}
        onToggleCompactHelp={toggleCompactHelp}
      />
    )}
    {demo ? <DemoTrade compactHelp={compactHelp} /> : <LiveTrading code={code} compactHelp={compactHelp} />}
  </>;
}

function DemoTrade({ compactHelp }: { compactHelp: boolean }) {
  const { state, server, status } = useWorkbench();
  const [params] = useSearchParams();
  const code = params.get('code') ?? '005930';
  const instrument = state.instruments.find(s => s.code === code);
  if (!server) return <Panel><Empty title={status.phase === 'loading' ? 'DEMO 상태를 확인하고 있습니다' : 'DEMO 상태를 확인하지 못했습니다'}>로컬 서버 상태 확인 후 시세·자산과 주문 입력을 표시합니다.</Empty></Panel>;
  if (!instrument) return <Panel><Empty title={state.instruments.length ? '지원하지 않는 DEMO 종목입니다' : 'DEMO 종목이 없습니다'}>요청 종목: {code || '미입력'}. 다른 종목으로 자동 변경하지 않습니다.</Empty><div className="button-row">{state.instruments.map(s => <Link className="button secondary" key={s.code} to={`/trade?mode=demo&code=${s.code}`}>{s.name} · {s.code}</Link>)}{/^\d{6}$/.test(code) && <Link className="button secondary" to={`/paper?code=${code}`}>선택 종목 KIS 모의 매매<ArrowRight size={16} /></Link>}</div></Panel>;
  return <TradeForm instrument={instrument} compactHelp={compactHelp} />;
}

function TradeForm({ instrument, compactHelp }: { instrument: Instrument; compactHelp: boolean }) {
  const { state, act, busy, available, refresh } = useWorkbench();
  const [, setParams] = useSearchParams();
  const [side, setSide] = useState<'buy' | 'sell'>('buy'), [orderType, setOrderType] = useState<DemoOrderType>('LIMIT'), [qty, setQty] = useState('1'), [price, setPrice] = useState(String(instrument.price)), [range, setRange] = useState(60);
  const [confirm, setConfirm] = useState(false), [requestId, setRequestId] = useState(''); const dialog = useRef<HTMLDialogElement>(null);
  const [priceEdited, setPriceEdited] = useState(false);
  const [reviewedQuote, setReviewedQuote] = useState(0);
  const [riskAck, setRiskAck] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null);
  const [editExpectedRevisedAt, setEditExpectedRevisedAt] = useState<string | undefined>(undefined);
  const [revisePrice, setRevisePrice] = useState('');
  const [reviseQty, setReviseQty] = useState('');
  const [revisingId, setRevisingId] = useState<string | null>(null);
  const [reviseError, setReviseError] = useState<{ message: string; code?: string; status?: number } | null>(null);
  const pendingQuickSellCode = useRef<string | null>(null);
  const sending = useRef(false);
  const isMarket = orderType === 'MARKET';
  const [savedRequest] = useState(() => {
    try {
      const raw = sessionStorage.getItem('demo-order-pending');
      return { pending: raw === null ? null : orderInput.parse(JSON.parse(raw)), error: false };
    } catch { return { pending: null, error: true }; }
  });
  const [unresolved, setUnresolved] = useState<OrderInput | null>(savedRequest.pending);
  const [storageError, setStorageError] = useState(savedRequest.error);
  function clearPending() {
    try { sessionStorage.removeItem('demo-order-pending'); setUnresolved(null); }
    catch { setStorageError(true); }
  }
  const [orderNotice, setOrderNotice] = useState('');
  const [orderNoticeKind, setOrderNoticeKind] = useState<'idle' | 'success' | 'order-error' | 'cancel-error'>('idle');
  const [retryQuote, setRetryQuote] = useState<number | null>(null);
  const retryInstrument = state.instruments.find(i => i.code === unresolved?.code);
  const reconciled = unresolved && available ? state.orders.find(o => o.requestId === unresolved.requestId) : undefined;
  useEffect(() => {
    if (reconciled && !storageError) {
      clearPending();
      setOrderNotice(orderStatus[reconciled.status]);
      setOrderNoticeKind('success');
    }
  }, [reconciled, storageError]);
  useEffect(() => {
    setPriceEdited(false);
    setPrice(String(instrument.price));
    setConfirm(false);
    setRiskAck(false);
    setEditingOrderId(null);
    setEditExpectedRevisedAt(undefined);
    setReviseError(null);
    if (pendingQuickSellCode.current === instrument.code) {
      pendingQuickSellCode.current = null;
      const posQty = state.positions.find(p => p.code === instrument.code)?.qty ?? 0;
      const reservedSell = state.orders
        .filter(o => o.status === 'pending' && o.side === 'sell' && o.code === instrument.code)
        .reduce((sum, o) => sum + o.qty, 0);
      const nextSellable = Math.max(0, posQty - reservedSell);
      setSide('sell');
      if (nextSellable > 0) {
        const byMaxOrder = instrument.price > 0 ? Math.floor(state.risk.maxOrder / instrument.price) : nextSellable;
        setQty(String(Math.max(1, Math.min(nextSellable, byMaxOrder || nextSellable))));
      }
    }
  }, [instrument.code]);
  useEffect(() => { if (!priceEdited && !confirm) setPrice(String(instrument.price)); }, [instrument.price, priceEdited, confirm]);
  useEffect(() => { if (confirm) dialog.current?.showModal(); else dialog.current?.close(); }, [confirm]);
  useEffect(() => { setRiskAck(false); }, [side, orderType, qty, price, confirm]);
  useEffect(() => {
    if (editingOrderId && !revisingId && !state.orders.some(o => o.id === editingOrderId && o.status === 'pending' && o.code === instrument.code)) {
      setEditingOrderId(null);
      setEditExpectedRevisedAt(undefined);
    }
  }, [editingOrderId, revisingId, state.orders, instrument.code]);

  // DEMO 전용 키보드 단축키 (B 매수, S 매도, 1/2/3 봉 범위) — 입력창·모달·반복 키 차단 및 한글 IME 호환
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (confirm || isEditableShortcutTarget(event.target)) return;
      const action = resolveTradeShortcutAction(event);
      if (action === 'buy') {
        event.preventDefault();
        setSide('buy');
      } else if (action === 'sell') {
        event.preventDefault();
        setSide('sell');
      } else if (action === 'range1') {
        event.preventDefault();
        setRange(30);
      } else if (action === 'range2') {
        event.preventDefault();
        setRange(60);
      } else if (action === 'range3') {
        event.preventDefault();
        setRange(120);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirm]);
  const numQty = Number(qty);
  const numPrice = isMarket ? instrument.price : Number(price);
  const amount = numQty * numPrice;
  const position = state.positions.find(p => p.code === instrument.code);
  const holding = position?.qty ?? 0;
  const holdingAvg = position?.average ?? 0;
  const pendingBuy = state.orders.filter(o => o.status === 'pending' && o.side === 'buy').reduce((a, o) => a + o.qty * o.price + calcDemoFee(o.qty * o.price), 0);
  const sellable = holding - state.orders.filter(o => o.status === 'pending' && o.side === 'sell' && o.code === instrument.code).reduce((sum, o) => sum + o.qty, 0);
  const validPrice = Number.isSafeInteger(numPrice) && numPrice >= 1 && numPrice <= 10_000_000;
  const validNumbers = Number.isSafeInteger(numQty) && numQty >= 1 && numQty <= 100_000 && validPrice;
  const settlement = validNumbers
    ? calcDemoSettlement({
        side,
        qty: numQty,
        price: numPrice,
        market: instrument.market,
        averageCost: holding > 0 ? holdingAvg : undefined,
      })
    : null;
  const estimatedFee = settlement?.estimatedFee ?? 0;
  const estimatedTax = settlement?.estimatedTax ?? 0;
  const pendingExposure = state.orders.filter(o => o.status === 'pending' && o.side === 'buy' && o.code === instrument.code).reduce((sum, o) => sum + o.qty * o.price, 0);
  const currentDailyLoss = Math.max(0, state.startingEquity - equity(state));
  const dailyLossRemaining = Math.max(0, state.risk.dailyLoss - currentDailyLoss);
  const lossLimitHit = currentDailyLoss >= state.risk.dailyLoss;
  const inputError = !validNumbers
    ? (isMarket ? '수량은 1~100,000주의 정수로 입력하세요. 유효한 현재 합성 시세가 필요합니다.' : '가격은 1~10,000,000원, 수량은 1~100,000주의 정수로 입력하세요.')
    : lossLimitHit ? '손실 한도를 초과했습니다.'
    : amount > state.risk.maxOrder ? '1회 주문 한도를 초과합니다.'
    : side === 'buy' && amount + estimatedFee > state.cash - pendingBuy ? '수수료를 포함한 주문 금액이 예약 제외 현금을 초과합니다.'
    : side === 'buy' && holding * instrument.price + pendingExposure + amount > state.risk.maxPosition ? '종목별 최대 투자금을 초과합니다.'
    : side === 'sell' && numQty > sellable ? '예약 제외 매도 가능 수량을 초과합니다.' : '';
  const quoteChanged = instrument.price !== reviewedQuote;
  const blocked = !available || state.risk.halted || storageError;

  // 현재 입력가 및 위험 한도·수수료 기준 최대 가능 수량 계산
  const maxOrderableQty = (() => {
    if (!available || state.risk.halted || !validPrice || lossLimitHit) return 0;
    const byMaxOrder = Math.floor(state.risk.maxOrder / numPrice);
    if (side === 'sell') return Math.max(0, Math.min(100_000, sellable, byMaxOrder));
    const remPosition = Math.max(0, state.risk.maxPosition - holding * instrument.price - pendingExposure);
    const byPosition = Math.floor(remPosition / numPrice);
    const availCash = Math.max(0, state.cash - pendingBuy);
    const byCash = calcMaxBuyableQtyWithFee(availCash, numPrice, 100_000);
    return Math.max(0, Math.min(100_000, byMaxOrder, byPosition, byCash));
  })();

  function adjustPrice(factor: number) {
    if (isMarket) return;
    const base = Number.isFinite(numPrice) && numPrice > 0 ? numPrice : instrument.price;
    const next = Math.min(10_000_000, Math.max(1, Math.round(base * factor)));
    setPriceEdited(true);
    setPrice(String(next));
  }

  // 주문 영향 사전 시뮬레이션
  const projectedHolding = holding + (validNumbers ? numQty : 0);
  const projectedBuyAvg = side === 'buy' && validNumbers && projectedHolding > 0
    ? Math.round(((holding * holdingAvg + amount) / projectedHolding) * 100) / 100
    : null;
  const projectedSellPnl = side === 'sell'
    ? (holding <= 0 ? { text: '보유 없음', tone: '' as const }
      : settlement && settlement.expectedRealizedPnl !== null ? formatSignedWon(settlement.expectedRealizedPnl)
      : { text: '—', tone: '' as const })
    : null;
  const nextHolding = side === 'sell' ? Math.max(0, holding - (validNumbers ? numQty : 0)) : holding;
  const projectedExposure = side === 'sell'
    ? nextHolding * instrument.price + pendingExposure
    : holding * instrument.price + pendingExposure + (validNumbers ? amount : 0);
  const exposurePct = state.risk.maxPosition > 0
    ? Math.round((projectedExposure / state.risk.maxPosition) * 100)
    : 0;

  // 주문 전 오입력·실수 방지 가드 판정
  const orderGuards = validNumbers
    ? evaluateDemoOrderGuards({
        side,
        qty: numQty,
        price: numPrice,
        currentPrice: instrument.price,
        holding,
        sellable,
        maxOrder: state.risk.maxOrder,
        maxPosition: state.risk.maxPosition,
        projectedExposure,
      })
    : { priceDiffPct: null, warnings: [], requiresExplicitAck: false };

  function review(e: React.FormEvent) {
    e.preventDefault(); if (blocked || busy || unresolved || sending.current || inputError) return;
    setRequestId(crypto.randomUUID()); setReviewedQuote(instrument.price); setRiskAck(false); setConfirm(true); setOrderNotice(''); setOrderNoticeKind('idle');
  }
  async function send(input: OrderInput) {
    if (sending.current || busy || blocked) return;
    sending.current = true;
    const retry = unresolved?.requestId === input.requestId;
    try { sessionStorage.setItem('demo-order-pending', JSON.stringify(input)); }
    catch { setStorageError(true); setConfirm(false); sending.current = false; return; }
    try {
      setUnresolved(input); setRetryQuote(null); setConfirm(false);
      const result = await act<{ order: { status: keyof typeof orderStatus; orderType?: DemoOrderType; filledPrice?: number } }>('orders', input);
      clearPending();
      setOrderNotice(
        result.order.orderType === 'MARKET' && result.order.status === 'filled'
          ? `시장가 즉시 체결 (${won(result.order.filledPrice ?? instrument.price)}원)`
          : orderStatus[result.order.status],
      );
      setOrderNoticeKind('success');
    } catch (error) {
      if (error instanceof Error && 'definitive' in error && error.definitive === true && !(retry && 'notSent' in error && error.notSent === true)) {
        clearPending();
      }
      setOrderNotice(error instanceof Error ? error.message : '주문 결과를 확인하지 못했습니다.');
      setOrderNoticeKind('order-error');
    } finally { sending.current = false; }
  }
  async function submit() {
    if (!confirm || quoteChanged || unresolved || inputError || (orderGuards.requiresExplicitAck && !riskAck)) return;
    const payload: OrderInput = isMarket
      ? { code: instrument.code, side, qty: numQty, price: 0, orderType: 'MARKET', requestId }
      : { code: instrument.code, side, qty: numQty, price: numPrice, requestId };
    await send(payload);
  }
  async function cancelPendingOrder(order: Order) {
    if (cancellingId || revisingId || busy || !available) return;
    setCancellingId(order.id);
    setReviseError(null);
    try {
      await act('orders/cancel', { id: order.id });
      if (editingOrderId === order.id) {
        setEditingOrderId(null);
        setEditExpectedRevisedAt(undefined);
      }
      setOrderNotice('선택한 미체결 주문을 취소했습니다.');
      setOrderNoticeKind('success');
    } catch (error) {
      setOrderNotice(error instanceof Error ? error.message : '미체결 주문을 취소하지 못했습니다.');
      setOrderNoticeKind('cancel-error');
    } finally {
      setCancellingId(null);
    }
  }
  function startEditOrder(order: Order) {
    setEditingOrderId(order.id);
    // 편집 시작 시점의 주문 버전 토큰을 고정 캡처해 백그라운드 갱신으로 인한 무경고 덮어쓰기를 차단한다.
    setEditExpectedRevisedAt(order.revisedAt ?? (order.createdAt || undefined));
    setRevisePrice(String(order.price));
    setReviseQty(String(order.qty));
    setReviseError(null);
  }
  function cancelEditOrder() {
    setEditingOrderId(null);
    setEditExpectedRevisedAt(undefined);
    setReviseError(null);
  }
  async function revisePendingOrder(order: Order, event: React.FormEvent) {
    event.preventDefault();
    if (revisingId || cancellingId || busy || !available) return;
    const nextPrice = Number(revisePrice);
    const nextQty = Number(reviseQty);
    if (
      !Number.isSafeInteger(nextPrice) || nextPrice < 1 || nextPrice > 10_000_000 ||
      !Number.isSafeInteger(nextQty) || nextQty < 1 || nextQty > 100_000
    ) {
      setReviseError({
        message: '정정 수량과 지정가 범위를 확인하세요.',
        code: 'demo-order-invalid',
        status: 400,
      });
      return;
    }
    setRevisingId(order.id);
    setReviseError(null);
    const expectedToken = editExpectedRevisedAt;
    try {
      const response = await fetch('/api/orders/revise', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify({
          id: order.id,
          qty: nextQty,
          price: nextPrice,
          ...(expectedToken ? { expectedRevisedAt: expectedToken } : {}),
          requestId: crypto.randomUUID(),
        }),
      });
      const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown; message?: unknown } | null;
      if (!response.ok) {
        const errorMessage = response.status < 500 && typeof body?.error === 'string' && body.error.trim()
          ? body.error
          : '미체결 주문을 정정하지 못했습니다. 잠시 후 다시 확인하세요.';
        const errorCode = typeof body?.code === 'string' ? body.code : undefined;
        setReviseError({ message: errorMessage, code: errorCode, status: response.status });
        if (response.status === 404 || response.status === 409) {
          setEditingOrderId(null);
          setEditExpectedRevisedAt(undefined);
        }
        await refresh();
        return;
      }
      await refresh();
      setEditingOrderId(null);
      setEditExpectedRevisedAt(undefined);
      setReviseError(null);
      setOrderNotice(typeof body?.message === 'string' ? body.message : '미체결 데모 주문을 정정했습니다.');
      setOrderNoticeKind('success');
    } catch {
      setReviseError({ message: '미체결 주문을 정정하지 못했습니다. 로컬 연결을 확인한 뒤 다시 시도하세요.' });
      await refresh();
    } finally {
      setRevisingId(null);
    }
  }
  function prepareQuickSell(targetCode: string) {
    if (targetCode === instrument.code) {
      setSide('sell');
      setPriceEdited(false);
      setPrice(String(instrument.price));
      if (sellable > 0) {
        const byMaxOrder = instrument.price > 0 ? Math.floor(state.risk.maxOrder / instrument.price) : sellable;
        setQty(String(Math.max(1, Math.min(sellable, byMaxOrder || sellable))));
      }
      return;
    }
    pendingQuickSellCode.current = targetCode;
    setParams({ code: targetCode, mode: 'demo' });
  }
  const history = instrument.history.slice(-range);
  const historyStats = (() => {
    if (history.length === 0) return null;
    const high = Math.max(...history);
    const low = Math.min(...history);
    const avg = history.reduce((sum, v) => sum + v, 0) / history.length;
    const first = history[0];
    const last = history[history.length - 1];
    const changePct = first > 0 ? formatSignedPct(((last - first) / first) * 100) : { text: '0.00%', tone: '' as const };
    return { high, low, avg, changePct };
  })();
  const selectedPendingOrders = state.orders.filter(o => o.status === 'pending' && o.code === instrument.code);
  const selectedFilledOrders = state.orders.filter(o => o.status === 'filled' && o.code === instrument.code);
  const buyPendingCount = selectedPendingOrders.filter(o => o.side === 'buy').length;
  const sellPendingCount = selectedPendingOrders.filter(o => o.side === 'sell').length;
  const holdingEval = holding * instrument.price;
  const holdingProfit = holding > 0 ? formatSignedWon((instrument.price - holdingAvg) * holding) : null;
  const heldPositions = state.positions
    .filter(p => p.qty > 0)
    .map(p => {
      const target = state.instruments.find(item => item.code === p.code);
      const currentPrice = target?.price ?? p.average;
      const profit = formatSignedWon((currentPrice - p.average) * p.qty);
      const returnPct = p.average > 0 ? formatSignedPct(((currentPrice - p.average) / p.average) * 100) : { text: '0.00%', tone: '' as const };
      const reservedSell = state.orders
        .filter(o => o.status === 'pending' && o.side === 'sell' && o.code === p.code)
        .reduce((sum, o) => sum + o.qty, 0);
      return {
        code: p.code,
        name: target?.name ?? p.code,
        qty: p.qty,
        sellable: Math.max(0, p.qty - reservedSell),
        profit,
        returnPct,
      };
    });

  const blockedReason = !available ? '최신 로컬 상태 확인 전 주문을 차단합니다.'
    : state.risk.halted ? '신규 주문 정지 상태입니다.'
    : storageError ? '요청 보존 저장소를 확인한 뒤 주문할 수 있습니다.'
    : unresolved ? '미확인 DEMO 요청을 원장과 대조하세요.'
    : busy ? '진행 중인 요청을 처리하고 있습니다.' : inputError;
  const validationGuide = blockedReason ? explainDemoValidation(blockedReason) : null;
  const orderErrorGuide = orderNoticeKind === 'cancel-error'
    ? explainDemoCancelError(orderNotice)
    : orderNoticeKind === 'order-error'
      ? explainDemoValidation(orderNotice)
      : null;
  const reviseErrorGuide = reviseError
    ? explainDemoReviseError(reviseError.message, reviseError.code, reviseError.status)
    : null;
  return <div className="trade-page">{storageError && <div className="notice warning" role="alert">요청 보존 저장소를 확인할 수 없어 신규 주문을 차단했습니다. 저장소 접근 실패 또는 저장값 손상을 해결하기 전에 <Link className="text-link" to="/orders?view=demo">원장 확인</Link>에서 보존 요청을 대조하세요. 접근을 복구한 경우 새로고침하세요. 저장값을 임의로 삭제하거나 새 요청으로 재전송하지 마세요.</div>}{unresolved && <Panel title={storageError ? "DEMO 요청 보존 확인 필요" : "DEMO 주문 응답 미확인"}><p>{storageError ? '저장된 요청을 보존했습니다. DEMO 주문 대조로 원장을 확인하세요. 저장소 문제를 해결하기 전에는 같은 요청 재시도도 차단합니다.' : '새 요청을 차단했습니다. 로컬 원장을 대조하세요. 같은 요청 재시도는 기존 접수를 돌려주거나 미접수 요청을 접수하며 KIS에는 전송하지 않습니다.'}</p><p>{unresolved.code} · {unresolved.side === 'buy' ? '매수' : '매도'} · {unresolved.orderType === 'MARKET' ? `시장가 · ${unresolved.qty}주` : `${unresolved.qty}주 × ${won(unresolved.price)}원`}</p>{!storageError && <p>현재 DEMO 합성 시세: {retryInstrument ? won(retryInstrument.price) + '원' : '미확인'} · {unresolved.orderType === 'MARKET' ? '시장가 주문은 현재 시세로 즉시 체결됩니다.' : '원래 지정가와 현재 시세를 확인한 뒤 같은 요청을 재시도하세요.'}</p>}<div className="button-row"><button className="button secondary" disabled={busy} onClick={() => void refresh()}>DEMO 주문 대조</button><button className="button secondary" disabled={busy || blocked || !retryInstrument} onClick={() => setRetryQuote(retryInstrument!.price)}>재시도 시세 확인</button><button className="button secondary" disabled={busy || blocked || !retryInstrument || retryQuote !== retryInstrument.price} onClick={() => { if (retryInstrument && retryQuote === retryInstrument.price) void send(unresolved); }}>같은 DEMO 요청 재시도</button></div></Panel>}
    <div className="demo-trade-layout">
      <section className="panel demo-ticket" data-side={side} data-order-type={orderType} aria-label="DEMO 지정가·시장가 주문">
        <div className="stock-heading">
          <label className="field">트레이딩 종목
            <select aria-label="트레이딩 종목" value={instrument.code} onChange={e => setParams({ code: e.target.value, mode: 'demo' })}>
              {state.instruments.map(s => <option value={s.code} key={s.code}>{s.name} · {s.code}</option>)}
            </select>
          </label>
          <Badge>{instrument.market}</Badge>
        </div>
        <div className="quote"><strong>{won(instrument.price)}<small>원</small></strong><Change value={instrument.change} /><span className="muted">DEMO 합성 시세 · 봉 #{state.tick}</span></div>
        {!compactHelp && (
          <p className="trade-ticket-note trade-label-with-tip">
            <span>{isMarket ? '현재 합성 시세 기준 즉시 체결(지정가 미체결 대기 없음)' : '로컬 DEMO 지정가 주문 · 다음 데모 봉에서 체결을 평가합니다.'}</span>
            <TradeInlineTooltip
              label="DEMO 지정가·시장가 주문 유형"
              title={isMarket ? '시장가 즉시 체결 기준' : '지정가 주문 체결 기준'}
              content={isMarket
                ? '시장가 주문은 현재 합성 시세 기준으로 즉시 체결되며 미체결 대기 없이 보유·현금·세금 정산에 바로 반영됩니다. KIS로 전송되지 않습니다.'
                : '지정가 주문은 다음 데모 봉 가격이 매수는 지정가 이하, 매도는 지정가 이상일 때 체결되며 KIS로 전송되지 않습니다.'}
              compact={compactHelp}
            />
          </p>
        )}
        <form onSubmit={review}>
          <div className="demo-ticket-switches">
            <div className="side-tabs" role="group" aria-label="DEMO 매매 방향">{(['buy', 'sell'] as const).map(value =>
              <button type="button" key={value} className={side === value ? value + ' active' : ''} aria-pressed={side === value} onClick={() => setSide(value)}>{value === 'buy' ? '매수' : '매도'}</button>
            )}</div>
            <div className="order-type-tabs" role="group" aria-label="DEMO 주문 유형">{(['LIMIT', 'MARKET'] as const).map(value =>
              <button type="button" key={value} className={orderType === value ? 'active' : ''} aria-pressed={orderType === value} onClick={() => setOrderType(value)}>{value === 'LIMIT' ? '지정가' : '시장가'}</button>
            )}</div>
          </div>
          {isMarket && (
            <p className="trade-market-hint" role="note">현재 합성 시세 기준 즉시 체결(지정가 미체결 대기 없음)</p>
          )}
          <div className="demo-ticket-inputs">
            <label className={`field${isMarket ? ' field-readonly' : ''}`}>주문 가격 (원)
              <input
                required={!isMarket}
                type="number"
                min="1"
                max="10000000"
                step="1"
                readOnly={isMarket}
                aria-readonly={isMarket || undefined}
                value={isMarket ? String(instrument.price) : price}
                onChange={e => { if (!isMarket) { setPriceEdited(true); setPrice(e.target.value); } }}
              />
            </label>
            <label className="field">주문 수량 (주)<input required type="number" min="1" max="100000" step="1" value={qty} onChange={e => setQty(e.target.value)} /></label>
          </div>
          <div className="trade-price-adjust" role="group" aria-label="주문 가격 빠른 조정">
            <button type="button" disabled={isMarket} onClick={() => adjustPrice(0.99)}>-1%</button>
            <button type="button" disabled={isMarket} onClick={() => { setPrice(String(instrument.price)); setPriceEdited(false); }}>현재가 적용</button>
            <button type="button" disabled={isMarket} onClick={() => adjustPrice(1.01)}>+1%</button>
          </div>
          <div className="quantity-buttons">
            {[1, 5, 10].map(n => <button key={n} type="button" onClick={() => setQty(String(n))}>{n}주</button>)}
            <button type="button" className="trade-max-qty" disabled={maxOrderableQty < 1} onClick={() => setQty(String(maxOrderableQty))}>최대 가능 ({maxOrderableQty.toLocaleString('ko-KR')}주)</button>
          </div>
          <div className="trade-ratio-buttons" role="group" aria-label="주문 수량 비중 빠른 선택">
            {DEMO_QTY_RATIOS.map(pct => {
              const ratioQty = calcRatioQty(maxOrderableQty, pct);
              return (
                <button
                  key={pct}
                  type="button"
                  disabled={ratioQty < 1}
                  title={ratioQty < 1 ? '최대 가능 수량이 부족합니다.' : `${pct}% (${ratioQty.toLocaleString('ko-KR')}주)`}
                  onClick={() => setQty(String(ratioQty))}
                >
                  {pct}%<small>{ratioQty > 0 ? `${ratioQty.toLocaleString('ko-KR')}주` : '—'}</small>
                </button>
              );
            })}
          </div>
          <div className="order-total"><span>주문 금액</span><strong>{validNumbers ? won(amount) : '—'}<small>원</small></strong></div>
          <div className="check-row">
            <span className="trade-label-with-tip">
              <span>{isMarket ? '현재가 기준 예상 수수료' : '지정가 기준 예상 수수료'}</span>
              <TradeInlineTooltip
                label="예상 수수료"
                title="DEMO 체결 수수료 기준"
                content="체결 금액의 0.015%를 원 단위 올림으로 계산합니다. 실제 증권사 수수료·유관기관 수수료와 다를 수 있습니다."
                compact={compactHelp}
              />
            </span>
            <strong>{validNumbers ? won(estimatedFee) : '—'}원</strong>
          </div>
          <div className="check-row trade-settlement-row">
            <span>{side === 'buy' ? '예상 총 필요금액 (수수료 포함)' : instrument.market === 'ETF' ? '예상 실수령액 (수수료 차감 · ETF 비과세)' : '예상 실수령액 (수수료·거래세 차감)'}</span>
            <strong>{settlement ? `${won(settlement.netAmount)}원` : '—'}</strong>
          </div>
          {side === 'sell' && (
            <div className="check-row trade-tax-ref">
              <span>{instrument.market === 'ETF' ? 'ETF 매도 거래세 (면제 · 0원)' : '국내주식 매도 거래세 (2026년 기준 0.20% · DEMO 정산 반영)'}</span>
              <strong>{settlement ? `${won(settlement.estimatedTax)}원` : '—'}</strong>
            </div>
          )}
          <div className="check-row">
            <span className="trade-label-with-tip">
              <span>예약 제외 현금</span>
              <TradeInlineTooltip
                label="예약 제외 현금"
                title="미체결 예약 차감 가용 현금"
                content="총 현금에서 대기 중인 매수 미체결 금액과 예상 수수료를 먼저 제외한 실질 주문 가능 현금입니다."
                compact={compactHelp}
              />
            </span>
            <strong>{won(state.cash - pendingBuy)}원</strong>
          </div>
          <div className="check-row" role="group" aria-label="매도 가능 수량"><span>예약 제외 매도 가능 수량</span><strong>{sellable}주</strong></div>
          <dl className="demo-order-impact" aria-label="DEMO 주문 영향 및 한도 진단">
            {side === 'buy' ? <>
              <div>
                <dt>체결 후 예상 보유</dt>
                <dd>{holding.toLocaleString('ko-KR')}주 → {projectedHolding.toLocaleString('ko-KR')}주</dd>
              </div>
              <div>
                <dt>체결 후 예상 평균 매입가</dt>
                <dd>{projectedBuyAvg !== null ? `${projectedBuyAvg.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}원` : '—'}</dd>
              </div>
            </> : <div className="demo-impact-wide">
              <dt>예상 실현손익 (수수료·세금 반영)</dt>
              <dd className={projectedSellPnl?.tone ?? ''}>{projectedSellPnl?.text ?? '—'}</dd>
            </div>}
            <div>
              <dt className="trade-label-with-tip">
                <span>종목별 최대 투자금 노출</span>
                <TradeInlineTooltip
                  label="종목별 최대 투자금 노출"
                  title="단일 종목 집중 투자 한도"
                  content="현재 보유 평가액 + 대기 중인 매수 주문 + 이번 주문 금액의 합계입니다. 설정된 종목별 상한을 넘으면 접수되지 않습니다."
                  compact={compactHelp}
                />
              </dt>
              <dd className={projectedExposure > state.risk.maxPosition ? 'trade-limit-over' : ''}>{won(projectedExposure)}원 / {won(state.risk.maxPosition)}원 ({exposurePct}%)</dd>
            </div>
            <div>
              <dt className="trade-label-with-tip">
                <span>일일 손실 한도 여유액</span>
                <TradeInlineTooltip
                  label="일일 손실 한도 여유액"
                  title="당일 누적 손실 차단선"
                  content="시작 자산 대비 현재 평가손실이 일일 손실 한도에 도달하면 신규 주문이 자동 차단됩니다."
                  compact={compactHelp}
                  align="right"
                />
              </dt>
              <dd className={lossLimitHit ? 'trade-limit-over' : ''}>{won(dailyLossRemaining)}원 / {won(state.risk.dailyLoss)}원</dd>
            </div>
          </dl>
          {orderGuards.warnings.length > 0 && (
            <section className="trade-order-guards" aria-label="주문 전 위험 경고">
              {orderGuards.warnings.map(w => (
                <div key={w.id} className={`trade-guard-card ${w.severity}`}>
                  <AlertTriangle size={14} aria-hidden="true" />
                  <div>
                    <strong>{w.title}</strong>
                    <p>{w.detail}</p>
                  </div>
                </div>
              ))}
            </section>
          )}
          <details className="trade-data-details">
            <summary>보유수량·주문 한도·비용 기준</summary>
            <div className="check-row"><span>보유수량</span><strong>{holding}주</strong></div>
            <div className="check-row"><span>1회 주문 한도</span><strong>{won(state.risk.maxOrder)}원</strong></div>
            <p>서버에서 잔고와 위험 한도를 검사합니다. 데모 수수료는 체결 금액의 0.015%를 올림하며, 국내주식(코스피·코스닥) 매도 시 2026년 기준 증권거래세 0.20%(원 미만 절사, ETF 면제)를 정산에 반영합니다.</p>
          </details>
          <p id="demo-order-validation" role="status" className="trade-validation">{blockedReason}</p>
          {validationGuide && (
            <dl className="trade-error-cause-solution trade-validation-guide" aria-label="입력 검증 원인 및 해결 안내">
              <div><dt>원인</dt><dd>{validationGuide.cause}</dd></div>
              <div>
                <dt>해결</dt>
                <dd>
                  {validationGuide.solution}
                  {validationGuide.actionTo && validationGuide.actionLabel && (
                    <> <Link className="text-link" to={validationGuide.actionTo}>{validationGuide.actionLabel} ↗</Link></>
                  )}
                </dd>
              </div>
            </dl>
          )}
          <button aria-describedby="demo-order-validation" className={`button wide ${side === 'buy' ? 'buy-button' : 'sell-button'}`} disabled={blocked || busy || Boolean(unresolved) || Boolean(inputError)} type="submit">{side === 'buy' ? '매수' : '매도'} 주문 확인<ArrowRight size={16} /></button>
        </form>
        <div className="demo-ticket-result">
          {orderNotice && <p role="status">{orderNotice}</p>}
          <Link className="text-link" to="/orders?view=demo">DEMO 주문 원장<ArrowRight size={15} /></Link>
        </div>
        {orderErrorGuide && (
          <dl className="trade-error-cause-solution trade-validation-guide" aria-label="주문 오류 원인 및 해결 안내">
            <div><dt>원인</dt><dd>{orderErrorGuide.cause}</dd></div>
            <div>
              <dt>해결</dt>
              <dd>
                {orderErrorGuide.solution}
                {orderErrorGuide.actionTo && orderErrorGuide.actionLabel && (
                  <> <Link className="text-link" to={orderErrorGuide.actionTo}>{orderErrorGuide.actionLabel} ↗</Link></>
                )}
              </dd>
            </div>
          </dl>
        )}
      </section>
      <Panel title="DEMO 합성 차트">
        <div className="chart-toolbar"><div className="tabs" role="group" aria-label="합성 차트 범위">{[30, 60, 120].map(n => <button key={n} className={range === n ? 'active' : ''} aria-pressed={range === n} onClick={() => setRange(n)}>{n}봉</button>)}</div><span className="muted">합성 종가 · {history.length}개 봉</span></div>
        {history.length >= 2
          ? <Chart values={history} height={240} label={`${instrument.name} 합성 ${history.length}봉 종가`} />
          : <Empty title="합성 종가 표본이 부족합니다">차트를 그리려면 2개 이상의 봉이 필요합니다.</Empty>}
        <div className="chart-axis"><span>과거 표본</span><span>원 · 실제 거래일 미부여</span><span>현재 데모 봉</span></div>
        {historyStats && <dl className="demo-chart-stats" aria-label="합성 차트 구간 통계">
          <div><dt>구간 최고가</dt><dd>{won(historyStats.high)}원</dd></div>
          <div><dt>구간 최저가</dt><dd>{won(historyStats.low)}원</dd></div>
          <div><dt>구간 등락률</dt><dd className={historyStats.changePct.tone}>{historyStats.changePct.text}</dd></div>
          <div><dt>구간 평균가</dt><dd>{won(historyStats.avg)}원</dd></div>
        </dl>}
        <section className="demo-position-summary" aria-label="선택 종목 DEMO 보유 및 미체결 현황">
          <div className="demo-position-head">
            <h3>선택 종목 DEMO 보유 · 미체결</h3>
            <div className="demo-position-actions">
              {sellable > 0 && (
                <button
                  type="button"
                  className="button secondary small-button"
                  onClick={() => prepareQuickSell(instrument.code)}
                >
                  보유 매도 전환 ({sellable.toLocaleString('ko-KR')}주)
                </button>
              )}
              <button type="button" className="button secondary small-button" disabled={busy || !available} onClick={() => { void act('tick').catch(() => {}); }}>다음 데모 봉 재생</button>
            </div>
          </div>
          <dl className="demo-position-grid">
            <div>
              <dt>보유 수량</dt>
              <dd>{holding.toLocaleString('ko-KR')}주</dd>
            </div>
            <div>
              <dt>평균 매입가</dt>
              <dd>{holding > 0 ? `${holdingAvg.toLocaleString('ko-KR', { maximumFractionDigits: 20 })}원` : '미보유'}</dd>
            </div>
            <div>
              <dt>현재 평가액 · 손익</dt>
              <dd>{holding > 0 && holdingProfit
                ? <>{won(holdingEval)}원 <small className={holdingProfit.tone}>({holdingProfit.text})</small></>
                : '미보유'}</dd>
            </div>
            <div>
              <dt>미체결 대기 현황</dt>
              <dd>매수 대기 {buyPendingCount}건 · 매도 대기 {sellPendingCount}건</dd>
            </div>
          </dl>
        </section>
        <section className="demo-pending-orders" aria-label="선택 종목 DEMO 미체결 빠른 관리">
          <div className="demo-sub-head">
            <h3>선택 종목 미체결 빠른 관리 ({selectedPendingOrders.length}건)</h3>
            <span className="muted">정정·취소 시 예약 현금·수량 원자적 반영</span>
          </div>
          {selectedPendingOrders.length === 0 ? (
            <p className="demo-empty-inline">선택 종목에 대기 중인 DEMO 미체결 주문이 없습니다.</p>
          ) : (
            <ul className="demo-pending-list">
              {selectedPendingOrders.map(order => {
                const isCancelling = cancellingId === order.id;
                const isEditing = editingOrderId === order.id;
                const isRevising = revisingId === order.id;
                const canRevise = (order.orderType ?? 'LIMIT') === 'LIMIT';
                const currentOrderToken = order.revisedAt ?? (order.createdAt || undefined);
                const orderChangedWhileEditing = isEditing && currentOrderToken !== editExpectedRevisedAt;
                return (
                  <li key={order.id} className={`demo-pending-row${isEditing ? ' editing' : ''}`}>
                    <div className="demo-pending-top">
                      <div className="demo-pending-info">
                        <span className={`demo-side-pill ${order.side}`}>{order.side === 'buy' ? '매수' : '매도'}</span>
                        {order.revisedAt && <Badge tone="neutral">정정됨</Badge>}
                        <strong>{order.qty.toLocaleString('ko-KR')}주 × {won(order.price)}원</strong>
                        <small>{order.source === 'manual' ? '수동' : '전략'} · 총 {won(order.qty * order.price)}원</small>
                      </div>
                      <div className="demo-pending-actions">
                        {canRevise && !isEditing && (
                          <button
                            type="button"
                            className="button secondary small-button"
                            disabled={busy || !available || state.risk.halted || Boolean(cancellingId) || Boolean(revisingId)}
                            onClick={() => startEditOrder(order)}
                          >
                            <Pencil size={12} aria-hidden="true" />
                            정정
                          </button>
                        )}
                        <button
                          type="button"
                          className="button quiet small-button"
                          disabled={busy || !available || Boolean(cancellingId) || Boolean(revisingId)}
                          onClick={() => void cancelPendingOrder(order)}
                        >
                          {isCancelling ? '취소 중...' : '주문 취소'}
                        </button>
                      </div>
                    </div>
                    {isEditing && (
                      <form className="demo-revise-form" aria-label="미체결 주문 인라인 정정" onSubmit={e => void revisePendingOrder(order, e)}>
                        {orderChangedWhileEditing && (
                          <div className="demo-revise-stale-warn" role="status">
                            <p>다른 경로에서 주문이 변경되었습니다. 최신 조건으로 다시 열거나 제출 시 충돌(409)이 확인됩니다.</p>
                            <button
                              type="button"
                              className="button secondary small-button"
                              disabled={isRevising}
                              onClick={() => startEditOrder(order)}
                            >
                              최신값으로 다시 불러오기
                            </button>
                          </div>
                        )}
                        <div className="demo-revise-inputs">
                          <label className="field">정정 가격 (원)
                            <input
                              type="number"
                              min="1"
                              max="10000000"
                              step="1"
                              required
                              disabled={isRevising}
                              value={revisePrice}
                              onChange={e => setRevisePrice(e.target.value)}
                            />
                          </label>
                          <label className="field">정정 수량 (주)
                            <input
                              type="number"
                              min="1"
                              max="100000"
                              step="1"
                              required
                              disabled={isRevising}
                              value={reviseQty}
                              onChange={e => setReviseQty(e.target.value)}
                            />
                          </label>
                        </div>
                        <div className="demo-revise-actions">
                          <button
                            type="submit"
                            className="button primary small-button"
                            disabled={busy || !available || Boolean(revisingId)}
                          >
                            {isRevising ? '정정 중...' : '정정 확인'}
                          </button>
                          <button
                            type="button"
                            className="button secondary small-button"
                            disabled={Boolean(revisingId)}
                            onClick={cancelEditOrder}
                          >
                            정정 취소
                          </button>
                        </div>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {reviseError && (
            <div className="demo-revise-error" role="alert">
              <p className="trade-contextual-alert-main">{reviseError.message}</p>
              {reviseErrorGuide && (
                <dl className="trade-error-cause-solution trade-validation-guide" aria-label="주문 정정 오류 원인 및 해결 안내">
                  <div><dt>원인</dt><dd>{reviseErrorGuide.cause}</dd></div>
                  <div>
                    <dt>해결</dt>
                    <dd>
                      {reviseErrorGuide.solution}
                      {reviseErrorGuide.actionTo && reviseErrorGuide.actionLabel && (
                        <> <Link className="text-link" to={reviseErrorGuide.actionTo}>{reviseErrorGuide.actionLabel} ↗</Link></>
                      )}
                    </dd>
                  </div>
                </dl>
              )}
            </div>
          )}
          {!compactHelp && <p className="demo-inline-footnote">미체결 지정가 주문의 가격·수량은 단일 트랜잭션으로 원자적 정정됩니다. 정정 중 체결·변경이 발생하면 충돌(409)을 안내하고 최신 상태를 다시 불러옵니다.</p>}
        </section>
        {selectedFilledOrders.length > 0 && (
          <section className="demo-filled-orders" aria-label="선택 종목 최근 DEMO 체결 내역">
            <div className="demo-sub-head">
              <h3>선택 종목 최근 DEMO 체결 ({selectedFilledOrders.length}건)</h3>
              <Link className="text-link" to="/orders?view=demo&status=filled">전체 원장 ↗</Link>
            </div>
            <ul className="demo-pending-list">
              {selectedFilledOrders.slice(0, 5).map(order => (
                <li key={order.id} className="demo-pending-row">
                  <div className="demo-pending-info">
                    <span className={`demo-side-pill ${order.side}`}>{order.side === 'buy' ? '매수' : '매도'}</span>
                    {order.orderType === 'MARKET' && <Badge tone="teal">시장가</Badge>}
                    {order.revisedAt && <Badge tone="neutral">정정됨</Badge>}
                    <strong>{order.qty.toLocaleString('ko-KR')}주 × {won(order.filledPrice ?? order.price)}원</strong>
                    <small>
                      수수료 {won(order.fee)}원
                      {(order.tax ?? 0) > 0 && ` · 거래세 ${won(order.tax!)}원`}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        {heldPositions.length > 0 && (
          <section className="demo-holdings-list" aria-label="DEMO 보유 종목 빠른 전환">
            <div className="demo-sub-head">
              <h3>DEMO 보유 포지션 빠른 전환 ({heldPositions.length}종목)</h3>
              <span className="muted">클릭 시 매도 준비</span>
            </div>
            <ul>
              {heldPositions.map(pos => (
                <li key={pos.code} className={`demo-holding-row${pos.code === instrument.code ? ' current' : ''}`}>
                  <div className="demo-holding-info">
                    <strong>{pos.name}</strong>
                    <small>{pos.code} · 보유 {pos.qty.toLocaleString('ko-KR')}주 · 가능 {pos.sellable.toLocaleString('ko-KR')}주</small>
                  </div>
                  <div className={`demo-holding-pnl ${pos.profit.tone}`}>
                    <strong>{pos.profit.text}</strong>
                    <small>{pos.returnPct.text}</small>
                  </div>
                  <button
                    type="button"
                    className="button secondary small-button"
                    disabled={pos.sellable < 1}
                    onClick={() => prepareQuickSell(pos.code)}
                  >
                    매도 전환
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <details className="trade-data-details">
          <summary>종목 정보와 DEMO 체결 기준</summary>
          <div className="trade-facts"><div><span>구분</span><strong>{instrument.sector}</strong></div><div><span>데모 거래량</span><strong>{won(instrument.volume)}</strong></div></div>
          <p>지정가는 다음 가격이 매수 시 이하·매도 시 이상일 때 체결하며, 시장가는 현재 합성 시세로 즉시 체결합니다. 국내주식 매도 시 거래세 0.20%(ETF 면제)가 정산에 반영되며 합성 주문은 KIS로 전송되지 않습니다.</p>
        </details>
        <Link className="text-link demo-paper-link" to={`/paper?code=${instrument.code}`}>선택 종목 KIS 모의 매매<ArrowRight size={15} /></Link>
        {!compactHelp && (
          <aside className="trade-shortcut-hint-bar" role="note" aria-label="DEMO 단축키 빠른 힌트">
            <span><kbd>B</kbd> 매수</span>
            <span><kbd>S</kbd> 매도</span>
            <span><kbd>1</kbd>·<kbd>2</kbd>·<kbd>3</kbd> 차트 범위</span>
            <span><kbd>?</kbd> 도움말</span>
          </aside>
        )}
      </Panel>
    </div>
    <dialog ref={dialog} className="order-dialog" aria-labelledby="demo-order-confirm-title" onCancel={event => { event.preventDefault(); setConfirm(false); }}>
      <div className="panel-head">
        <h2 id="demo-order-confirm-title">로컬 데모 주문 확인</h2>
        <button className="icon-button" aria-label="주문 확인 닫기" onClick={() => setConfirm(false)}><X size={18} /></button>
      </div>
      <p>환경: DEMO · {isMarket ? '시장가 즉시 체결' : '지정가'} · 합성 시세 {won(instrument.price)}원</p>
      <p>{instrument.name} · {side === 'buy' ? '매수' : '매도'}</p>
      <h3>{isMarket ? `시장가 · ${qty}주 (현재 기준 ${won(instrument.price)}원)` : `${qty}주 × ${won(numPrice)}원`}</h3>
      <p>주문 금액 {won(amount)}원 · 예상 수수료 {won(estimatedFee)}원{side === 'sell' ? ` · 거래세 ${won(estimatedTax)}원` : ''} · {side === 'buy' ? '총 필요액' : '예상 실수령액'} {settlement ? won(settlement.netAmount) : '—'}원. KIS로 전송되지 않습니다.</p>
      {isMarket && <p className="trade-dialog-market-note">현재 합성 시세 기준으로 즉시 체결되며 미체결 대기 없이 보유·현금에 바로 반영됩니다.</p>}
      {orderGuards.warnings.length > 0 && (
        <div className="trade-dialog-guards" role="region" aria-label="주문 확인 위험 점검">
          {orderGuards.warnings.map(w => (
            <p key={w.id} className={`trade-dialog-guard-line ${w.severity}`}>
              <strong>{w.title}:</strong> {w.detail}
            </p>
          ))}
        </div>
      )}
      {orderGuards.requiresExplicitAck && (
        <label className="trade-ack-check">
          <input type="checkbox" checked={riskAck} onChange={e => setRiskAck(e.target.checked)} />
          <span>위 고위험 조건(가격 괴리·고액 주문)을 확인했으며 이 조건으로 접수합니다.</span>
        </label>
      )}
      {quoteChanged && <div className="notice warning"><p>{isMarket ? '시세가 변경되었습니다. 시장가 주문은 변경된 현재 시세로 즉시 체결됩니다. 현재 시세를 다시 확인하세요.' : '시세가 변경되었습니다. 지정가는 유지됩니다. 현재 시세와 주문 가격을 다시 확인하세요.'}</p><button onClick={() => setReviewedQuote(instrument.price)}>변경된 시세 재확인</button></div>}
      {inputError && <p role="status">{inputError}</p>}
      {blocked && <p role="status">{state.risk.halted ? '신규 주문 정지 상태입니다.' : '최신 로컬 상태 확인 전 접수를 차단합니다.'}</p>}
      <div className="button-row">
        <button className="button secondary" onClick={() => setConfirm(false)}>돌아가기</button>
        <button
          className="button primary"
          disabled={busy || blocked || quoteChanged || Boolean(unresolved) || Boolean(inputError) || (orderGuards.requiresExplicitAck && !riskAck)}
          onClick={() => void submit()}
        >
          {isMarket ? '데모 시장가 즉시 체결' : '데모 주문 접수'}
        </button>
      </div>
    </dialog></div>;
}
