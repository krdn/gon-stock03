import {isPortfolioRule,portfolioOnly} from '../shared/portfolio-rules.ts';
import { breakoutEntry, assertCloseOnly, evaluateClose, warmup, type StrategyRule, type ExitOverlay, type RuleBar } from '../shared/strategy-rules.ts';
import { randomUUID } from 'node:crypto';
import { equity, type DemoOrderType, type Market, type Order, type State, type BacktestInput, type BacktestResult, type Event } from '../shared/model.ts';
import type { DailyPrice } from '../shared/market-data.ts';
import { calcDemoFee, MAX_ORDER_QTY, type OrderInputPayload, type OrderReviseInput } from '../shared/contracts.ts';
import { instrumentSeeds } from '../shared/fixtures.ts';
import { KR_STOCK_SELL_TAX_RATE, calcSellTax } from '../shared/quant/friction.ts';
import { ALPHA_2024_2026_CANDIDATE_SPECS } from '../shared/research/alpha-2024-2026-universe.ts';
import { FROZEN_FULL_1X_110_ETF_CODES } from '../shared/research/alpha-forward-paper-types.ts';

export const fee = calcDemoFee;

/** 백테스트 순수 함수 경로에서 종목코드만으로 ETF 면세 여부를 판별하기 위한 확정 ETF 종목코드 집합. */
const KNOWN_BACKTEST_ETF_CODES: ReadonlySet<string> = new Set([
  ...instrumentSeeds.filter((i) => i.market === 'ETF').map((i) => i.code),
  ...FROZEN_FULL_1X_110_ETF_CODES,
  ...ALPHA_2024_2026_CANDIDATE_SPECS.map((s) => s.code),
  '900008', '900009', '900010', '900103', '900104',
]);

/** 명시적 `isEtf`·`market === 'ETF'` 또는 확정 ETF 종목코드만 면세하며, 미분류 종목은 보수적으로 주식 과세(`false`)로 판정한다. */
export function resolveBacktestIsEtf(opts: { code?: string | null; market?: Market | string | null; isEtf?: boolean }): boolean {
  if (typeof opts.isEtf === 'boolean') return opts.isEtf;
  if (opts.market === 'ETF') return true;
  if (opts.market === 'KOSPI' || opts.market === 'KOSDAQ') return false;
  return typeof opts.code === 'string' && opts.code.length > 0 ? KNOWN_BACKTEST_ETF_CODES.has(opts.code) : false;
}

function formatSingleBacktestTaxLabel(isEtf: boolean): string {
  const pct = (KR_STOCK_SELL_TAX_RATE * 100).toFixed(2);
  return isEtf ? `ETF 매도 증권거래세 면세(0% · 주식 ${pct}%)` : `주식 매도 증권거래세 ${pct}% 반영(ETF 면세)`;
}

/** 원장 내 정정 멱등 영수증 최대 보관 건수(메모리·SQLite 스냅샷 크기 상한). */
export const MAX_DEMO_REVISE_RECEIPTS = 500;

interface DemoOrderRevisionReceipt {
  readonly requestId: string;
  readonly orderId: string;
  readonly qty: number;
  readonly price: number;
  readonly expectedRevisedAt?: string;
  readonly revisedAt: string;
}

type TrackedDemoOrder = Order & {
  /** 첫 정정 직전에 고정 보존하는 원 접수 수량(원주문 `requestId` 재시도 대조용). */
  originalQty?: number;
  /** 첫 정정 직전에 고정 보존하는 원 접수 지정가(원주문 `requestId` 재시도 대조용). */
  originalPrice?: number;
};

type TrackedDemoState = State & {
  demoReviseReceipts?: DemoOrderRevisionReceipt[];
  /** 정정 영수증 상한(`MAX_DEMO_REVISE_RECEIPTS`) 초과로 과거 영수증이 퇴거된 이력 여부(SQLite 영속 전용). */
  demoReviseReceiptsEvicted?: boolean;
};

/**
 * HTTP 응답 직렬화용 DEMO 주문 투영:
 * 원장 영속 전용 내부 필드(`originalQty`, `originalPrice`)를 제외한 공개 `Order` 사본을 반환한다.
 */
export function sanitizeDemoOrderForResponse(order: Order): Order {
  const tracked: TrackedDemoOrder = order;
  const { originalQty: _originalQty, originalPrice: _originalPrice, ...publicOrder } = tracked;
  return publicOrder;
}

/**
 * HTTP `GET /api/state` 직렬화용 워크스페이스 상태 투영:
 * 서버 내부 멱등 영수증(`demoReviseReceipts`, `demoReviseReceiptsEvicted`)과
 * 주문별 원 접수 스냅샷(`originalQty`, `originalPrice`)을 제외한다.
 */
export function sanitizeDemoStateForResponse(state: State): State {
  const tracked: TrackedDemoState = state;
  const {
    demoReviseReceipts: _demoReviseReceipts,
    demoReviseReceiptsEvicted: _demoReviseReceiptsEvicted,
    ...publicState
  } = tracked;
  return {
    ...publicState,
    orders: publicState.orders.map(sanitizeDemoOrderForResponse),
  };
}

export type DemoOrderErrorCode =
  | 'demo-order-not-found'
  | 'demo-order-not-pending'
  | 'demo-order-revision-conflict'
  | 'demo-order-invalid';

/**
 * DEMO 주문 정정·처리 중 HTTP 상태 코드가 구분되는 도메인 오류.
 */
export class DemoOrderError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: DemoOrderErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function record(state: State, title: string, detail: string, level: Event['level'] = 'info', context: Pick<Event, 'environment' | 'target' | 'requestId'> = {}) {
  state.events.unshift({ id: randomUUID(), time: new Date().toISOString(), title, detail, level, read: false, ...context });
  state.events = state.events.slice(0, 1000);
}
export function halt(state: State, stopped: boolean) {
  state.risk.halted = stopped;
  if (stopped) { state.playing = false; state.strategies.forEach(s => { s.active = false; }); }
  record(state, stopped ? '신규 주문 긴급정지' : '신규 주문 허용', stopped ? '전략이 정지되었습니다. 미체결 주문은 별도 취소가 필요합니다.' : '전략은 개별 시작이 필요합니다.', stopped ? 'warning' : 'info');
}
/** DEMO 합성 계좌의 누적 손실이 공통 손실 한도(`state.risk.dailyLoss`) 이상인지 판별한다. */
export function isDemoLossLimitReached(state: State): boolean {
  return state.startingEquity - equity(state) >= state.risk.dailyLoss;
}
/**
 * DEMO 손실 한도 도달 또는 DEMO 재생 예외 시 전역 `state.risk.halted`를 변경하지 않고
 * DEMO 자동 재생(`state.playing`)과 활성 DEMO 전략(`environment !== 'kis-paper'`)만 격리 정지한다.
 */
export function stopDemoPlayback(
  state: State,
  reason: 'loss_limit' | 'playback_error' = 'loss_limit',
): void {
  const wasPlaying = state.playing;
  state.playing = false;
  let stoppedDemoStrategy = false;
  for (const s of state.strategies) {
    if (s.environment !== 'kis-paper' && s.active) {
      s.active = false;
      stoppedDemoStrategy = true;
    }
  }
  if (reason === 'playback_error') {
    record(state, '데모 재생 실패', '상태를 확인한 뒤 재개하세요.', 'error', {
      environment: 'demo',
      target: 'strategies',
    });
    return;
  }
  if (
    wasPlaying ||
    stoppedDemoStrategy ||
    state.events[0]?.title !== '데모 손실 한도 도달 · 재생 정지'
  ) {
    record(
      state,
      '데모 손실 한도 도달 · 재생 정지',
      '데모 손실 한도에 도달해 데모 자동 재생과 데모 전략을 정지했습니다. KIS 모의 전역 긴급정지에는 영향을 주지 않습니다.',
      'warning',
      { environment: 'demo', target: 'risk' },
    );
  }
}
/**
 * DEMO 주문을 접수하거나 시장가('MARKET')인 경우 현재 합성 시세로 즉시 체결한다.
 */
export function placeOrder(state: State, input: OrderInputPayload, source = 'manual'): Order {
  const effectiveOrderType: DemoOrderType = input.orderType ?? 'LIMIT';
  const existing = state.orders.find(o => o.requestId === input.requestId);
  if (existing) {
    const existingOrderType: DemoOrderType = existing.orderType ?? 'LIMIT';
    const trackedExisting: TrackedDemoOrder = existing;
    const hasValidOriginalQty =
      typeof trackedExisting.originalQty === 'number' &&
      Number.isSafeInteger(trackedExisting.originalQty) &&
      trackedExisting.originalQty > 0;
    const hasValidOriginalPrice =
      typeof trackedExisting.originalPrice === 'number' &&
      Number.isSafeInteger(trackedExisting.originalPrice) &&
      trackedExisting.originalPrice > 0;
    // 이미 정정된 구형 레코드에 원 접수 스냅샷(originalQty/originalPrice)이 없으면 원본 의도를 검증할 수 없으므로 fail-closed 거부한다.
    if (existing.revisedAt !== undefined && (!hasValidOriginalQty || !hasValidOriginalPrice)) {
      throw new Error('동일 요청 ID로 다른 주문을 보낼 수 없습니다.');
    }
    const originalQty = hasValidOriginalQty ? trackedExisting.originalQty! : existing.qty;
    const originalPrice = hasValidOriginalPrice ? trackedExisting.originalPrice! : existing.price;
    if (
      existing.code !== input.code ||
      originalQty !== input.qty ||
      existing.side !== input.side ||
      existingOrderType !== effectiveOrderType ||
      (effectiveOrderType === 'LIMIT' && originalPrice !== input.price)
    ) {
      throw new Error('동일 요청 ID로 다른 주문을 보낼 수 없습니다.');
    }
    return existing;
  }
  if (!Number.isSafeInteger(input.qty) || input.qty < 1 || input.qty > MAX_ORDER_QTY) {
    throw new Error('주문 수량 범위를 확인하세요.');
  }
  if (effectiveOrderType === 'MARKET') {
    if (input.price !== undefined && (!Number.isSafeInteger(input.price) || input.price < 0)) {
      throw new Error('시장가 기준 가격 형식이 올바르지 않습니다.');
    }
  } else if (input.price === undefined || !Number.isSafeInteger(input.price) || input.price < 1 || input.price > 10_000_000) {
    throw new Error('지정가 범위를 확인하세요.');
  }
  const instrument = state.instruments.find(s => s.code === input.code);
  if (!instrument) throw new Error('지원하지 않는 종목입니다.');
  if (effectiveOrderType === 'MARKET' && (!Number.isSafeInteger(instrument.price) || instrument.price <= 0)) {
    throw new Error('유효한 현재 합성 시세를 확인할 수 없어 시장가 주문을 체결할 수 없습니다.');
  }
  if (state.risk.halted) throw new Error('신규 주문 정지 상태입니다.');
  if (state.startingEquity - equity(state) >= state.risk.dailyLoss) throw new Error('손실 한도를 초과했습니다.');
  const unitPrice = effectiveOrderType === 'MARKET' ? instrument.price : input.price!;
  const amount = unitPrice * input.qty;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > state.risk.maxOrder) throw new Error('1회 주문 한도를 초과했습니다.');
  const pending = state.orders.filter(o => o.status === 'pending');
  const position = state.positions.find(p => p.code === input.code);
  const orderFee = fee(amount);
  if (input.side === 'buy') {
    const reserved = pending.filter(o => o.side === 'buy').reduce((sum, o) => sum + o.price * o.qty + fee(o.price * o.qty), 0);
    if (!Number.isSafeInteger(amount + orderFee) || amount + orderFee > state.cash - reserved) {
      throw new Error('주문 가능한 현금이 부족합니다. 미체결 예약액을 확인하세요.');
    }
    const pendingExposure = pending.filter(o => o.side === 'buy' && o.code === input.code).reduce((sum, o) => sum + o.price * o.qty, 0);
    if ((position?.qty ?? 0) * instrument.price + pendingExposure + amount > state.risk.maxPosition) {
      throw new Error('종목별 최대 투자금을 초과했습니다.');
    }
  } else {
    const reserved = pending.filter(o => o.side === 'sell' && o.code === input.code).reduce((sum, o) => sum + o.qty, 0);
    if (input.qty > (position?.qty ?? 0) - reserved) throw new Error('매도 가능한 보유 수량이 부족합니다.');
  }
  if (state.orders.length >= 10000) throw new Error('데모 주문 보관 한도에 도달했습니다.');
  const nowIso = new Date().toISOString();
  if (effectiveOrderType === 'MARKET') {
    const orderTax = input.side === 'sell' ? calcSellTax(amount, instrument.market === 'ETF') : 0;
    const nextCash = input.side === 'buy'
      ? state.cash - amount - orderFee
      : state.cash + amount - orderFee - orderTax;
    if (!Number.isFinite(nextCash) || nextCash < 0) {
      throw new Error('체결 후 현금이 부족합니다.');
    }
    let currentPos = position;
    if (input.side === 'buy') {
      state.cash = nextCash;
      if (!currentPos) {
        currentPos = { code: input.code, qty: 0, average: 0 };
        state.positions.push(currentPos);
      }
      currentPos.average = (currentPos.qty * currentPos.average + amount) / (currentPos.qty + input.qty);
      currentPos.qty += input.qty;
    } else {
      if (!currentPos || currentPos.qty < input.qty) throw new Error('보유 수량 대조가 필요합니다.');
      state.cash = nextCash;
      currentPos.qty -= input.qty;
      if (currentPos.qty === 0) {
        for (const strategy of state.strategies) {
          if (strategy.code === input.code && strategy.entryTick !== undefined) delete strategy.entryTick;
        }
      }
    }
    const order: Order = {
      id: randomUUID(),
      code: input.code,
      side: input.side,
      qty: input.qty,
      price: unitPrice,
      filledPrice: unitPrice,
      status: 'filled',
      createdAt: nowIso,
      filledAt: nowIso,
      source,
      fee: orderFee,
      tax: orderTax,
      orderType: 'MARKET',
      requestId: input.requestId,
    };
    state.orders.unshift(order);
    record(state, '데모 주문 체결', `${instrument.name} 시장가 ${input.side === 'buy' ? '매수' : '매도'} ${input.qty}주 · ${unitPrice.toLocaleString('ko-KR')}원 · 비용 ${(orderFee + orderTax).toLocaleString('ko-KR')}원`);
    if (isDemoLossLimitReached(state)) stopDemoPlayback(state, 'loss_limit');
    return order;
  }
  const order: Order = {
    id: randomUUID(),
    code: input.code,
    side: input.side,
    qty: input.qty,
    price: unitPrice,
    ...(input.orderType !== undefined ? { orderType: input.orderType } : {}),
    status: 'pending',
    createdAt: nowIso,
    source,
    fee: 0,
    requestId: input.requestId,
  };
  state.orders.unshift(order);
  record(state, '데모 주문 접수', `${instrument.name} ${input.side === 'buy' ? '매수' : '매도'} ${input.qty}주 · 아직 체결되지 않았습니다.`);
  return order;
}
/**
 * 미체결 DEMO 지정가 주문의 수량·단가를 원자적으로 정정하고,
 * 멱등 재응답 여부(`idempotent`)를 함께 반환한다(HTTP 경로의 무변이·revision 보존용).
 */
export function reviseOrderWithMeta(
  state: State,
  input: OrderReviseInput,
): { order: Order; idempotent: boolean } {
  const trackedState: TrackedDemoState = state;
  const trimmedRequestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
  const revisionRequestId = trimmedRequestId.length > 0 ? trimmedRequestId : undefined;
  const receipts = Array.isArray(trackedState.demoReviseReceipts)
    ? trackedState.demoReviseReceipts
    : [];
  if (revisionRequestId !== undefined) {
    const receipt = receipts.find(r => r && typeof r === 'object' && r.requestId === revisionRequestId);
    if (receipt) {
      if (
        receipt.orderId !== input.id ||
        receipt.qty !== input.qty ||
        receipt.price !== input.price ||
        receipt.expectedRevisedAt !== input.expectedRevisedAt
      ) {
        throw new DemoOrderError(
          400,
          'demo-order-invalid',
          '동일 요청 ID로 다른 정정 요청을 보낼 수 없습니다.',
        );
      }
      const matchedOrder = state.orders.find(o => o.id === receipt.orderId);
      if (!matchedOrder) {
        throw new DemoOrderError(404, 'demo-order-not-found', '정정할 데모 주문을 찾지 못했습니다.');
      }
      // 후속 정정(R2)·체결·취소 등으로 이미 대체 또는 종료된 주문에 이전 정정(R1)이 지연 재도착하면 409 충돌로 fail-closed 거부한다.
      if (matchedOrder.status !== 'pending' || matchedOrder.revisedAt !== receipt.revisedAt) {
        throw new DemoOrderError(
          409,
          'demo-order-revision-conflict',
          '이미 후속 정정·체결 또는 취소로 변경된 주문입니다. 최신 상태를 확인하세요.',
        );
      }
      return { order: matchedOrder, idempotent: true };
    }
  }
  const target = state.orders.find(o => o.id === input.id);
  if (!target) {
    throw new DemoOrderError(404, 'demo-order-not-found', '정정할 데모 주문을 찾지 못했습니다.');
  }
  const targetOrderType: DemoOrderType = target.orderType ?? 'LIMIT';
  if (target.status !== 'pending' || targetOrderType === 'MARKET') {
    throw new DemoOrderError(409, 'demo-order-not-pending', '미체결 지정가 주문만 정정할 수 있습니다.');
  }
  // 영수증 버퍼 상한 초과 퇴거 이력이 있거나, 구형 DB처럼 퇴거 플래그 없이 상한(500건)이 가득 찬 경우
  // 무토큰(expectedRevisedAt 생략) 미적중 requestId 요청의 과거값 재적용을 보수적으로 409 차단한다.
  const isEvicted =
    trackedState.demoReviseReceiptsEvicted === true ||
    (trackedState.demoReviseReceiptsEvicted !== false && receipts.length >= MAX_DEMO_REVISE_RECEIPTS);
  if (
    revisionRequestId !== undefined &&
    input.expectedRevisedAt === undefined &&
    isEvicted
  ) {
    throw new DemoOrderError(
      409,
      'demo-order-revision-conflict',
      '정정 멱등 이력이 상한을 초과해 토큰 없는 요청을 확인할 수 없습니다. 최신 expectedRevisedAt 토큰으로 다시 정정하세요.',
    );
  }
  const currentRevisionToken = target.revisedAt ?? target.createdAt;
  if (input.expectedRevisedAt !== undefined && input.expectedRevisedAt !== currentRevisionToken) {
    throw new DemoOrderError(409, 'demo-order-revision-conflict', '주문이 이미 변경되었습니다. 최신 상태를 확인한 뒤 다시 정정하세요.');
  }
  if (
    !Number.isSafeInteger(input.qty) || input.qty < 1 || input.qty > MAX_ORDER_QTY ||
    !Number.isSafeInteger(input.price) || input.price < 1 || input.price > 10_000_000
  ) {
    throw new DemoOrderError(400, 'demo-order-invalid', '정정 수량과 지정가 범위를 확인하세요.');
  }
  if (input.price === target.price && input.qty === target.qty) {
    throw new DemoOrderError(400, 'demo-order-invalid', '기존 주문과 가격·수량이 동일합니다.');
  }
  const instrument = state.instruments.find(s => s.code === target.code);
  if (!instrument) {
    throw new DemoOrderError(400, 'demo-order-invalid', '지원하지 않는 종목입니다.');
  }
  if (state.risk.halted) {
    throw new DemoOrderError(400, 'demo-order-invalid', '신규 주문 정지 상태입니다.');
  }
  if (state.startingEquity - equity(state) >= state.risk.dailyLoss) {
    throw new DemoOrderError(400, 'demo-order-invalid', '손실 한도를 초과했습니다.');
  }
  const newAmount = input.price * input.qty;
  if (!Number.isSafeInteger(newAmount) || newAmount <= 0 || newAmount > state.risk.maxOrder) {
    throw new DemoOrderError(400, 'demo-order-invalid', '1회 주문 한도를 초과했습니다.');
  }
  const otherPending = state.orders.filter(o => o.status === 'pending' && o.id !== target.id);
  const position = state.positions.find(p => p.code === target.code);
  if (target.side === 'buy') {
    const otherReservedCash = otherPending
      .filter(o => o.side === 'buy')
      .reduce((sum, o) => sum + o.price * o.qty + fee(o.price * o.qty), 0);
    const newFee = fee(newAmount);
    if (!Number.isSafeInteger(newAmount + newFee) || newAmount + newFee > state.cash - otherReservedCash) {
      throw new DemoOrderError(400, 'demo-order-invalid', '주문 가능한 현금이 부족합니다. 미체결 예약액을 확인하세요.');
    }
    const otherExposure = otherPending
      .filter(o => o.side === 'buy' && o.code === target.code)
      .reduce((sum, o) => sum + o.price * o.qty, 0);
    if ((position?.qty ?? 0) * instrument.price + otherExposure + newAmount > state.risk.maxPosition) {
      throw new DemoOrderError(400, 'demo-order-invalid', '종목별 최대 투자금을 초과했습니다.');
    }
  } else {
    const otherReservedQty = otherPending
      .filter(o => o.side === 'sell' && o.code === target.code)
      .reduce((sum, o) => sum + o.qty, 0);
    if (input.qty > (position?.qty ?? 0) - otherReservedQty) {
      throw new DemoOrderError(400, 'demo-order-invalid', '매도 가능한 보유 수량이 부족합니다.');
    }
  }
  const prevQty = target.qty;
  const prevPrice = target.price;
  const trackedTarget: TrackedDemoOrder = target;
  // 최초 정정(`revisedAt === undefined`) 시점에만 원 접수 수량·지정가를 고정 보존한다(이미 정정된 구형 주문의 중간값 오인 방지).
  if (target.revisedAt === undefined) {
    const hasValidOriginalQty =
      typeof trackedTarget.originalQty === 'number' &&
      Number.isSafeInteger(trackedTarget.originalQty) &&
      trackedTarget.originalQty > 0;
    const hasValidOriginalPrice =
      typeof trackedTarget.originalPrice === 'number' &&
      Number.isSafeInteger(trackedTarget.originalPrice) &&
      trackedTarget.originalPrice > 0;
    if (!hasValidOriginalQty) {
      trackedTarget.originalQty = prevQty;
    }
    if (!hasValidOriginalPrice) {
      trackedTarget.originalPrice = prevPrice;
    }
  }
  const prevTokenMs = Date.parse(currentRevisionToken);
  const nowMs = Date.now();
  const nowIso = new Date(Number.isFinite(prevTokenMs) && nowMs <= prevTokenMs ? prevTokenMs + 1 : nowMs).toISOString();
  target.qty = input.qty;
  target.price = input.price;
  target.revisedAt = nowIso;
  if (revisionRequestId !== undefined) {
    const prevReceipts = Array.isArray(trackedState.demoReviseReceipts)
      ? trackedState.demoReviseReceipts
      : [];
    const willEvict =
      trackedState.demoReviseReceiptsEvicted === true ||
      prevReceipts.length >= MAX_DEMO_REVISE_RECEIPTS;
    trackedState.demoReviseReceiptsEvicted = willEvict;
    const nextReceipts = prevReceipts.slice(0, MAX_DEMO_REVISE_RECEIPTS - 1);
    nextReceipts.unshift({
      requestId: revisionRequestId,
      orderId: target.id,
      qty: input.qty,
      price: input.price,
      ...(input.expectedRevisedAt !== undefined ? { expectedRevisedAt: input.expectedRevisedAt } : {}),
      revisedAt: nowIso,
    });
    trackedState.demoReviseReceipts = nextReceipts;
  }
  record(
    state,
    '데모 주문 정정',
    `${instrument.name} ${target.side === 'buy' ? '매수' : '매도'} ${prevQty}주(${prevPrice.toLocaleString('ko-KR')}원) → ${input.qty}주(${input.price.toLocaleString('ko-KR')}원)`,
    'info',
    { environment: 'demo', target: 'orders', ...(revisionRequestId ? { requestId: revisionRequestId } : {}) },
  );
  return { order: target, idempotent: false };
}

/**
 * 미체결 DEMO 지정가 주문의 수량·단가를 단일 트랜잭션 안에서 원자적으로 정정한다.
 */
export function reviseOrder(state: State, input: OrderReviseInput): Order {
  return reviseOrderWithMeta(state, input).order;
}
export function cancelOrder(state: State, id: string) {
  const order = state.orders.find(o => o.id === id);
  if (!order || order.status !== 'pending') throw new Error('미체결 주문만 취소할 수 있습니다.');
  order.status = 'cancelled'; record(state, '데모 주문 취소', `${order.code} ${order.qty}주 예약을 해제했습니다.`);
}
export function advanceTick(state: State) {
  state.tick += 1;
  state.instruments.forEach((instrument, index) => {
    const oldPrice = instrument.price;
    instrument.price = Math.max(10, Math.round(oldPrice * (1 + Math.sin(state.tick * .7 + index) * .008) / 10) * 10);
    instrument.change = (instrument.price / oldPrice - 1) * 100;
    instrument.history.push(instrument.price); instrument.history = instrument.history.slice(-500);
  });
  for (const order of [...state.orders].reverse()) {
    if (order.status !== 'pending') continue;
    const instrument = state.instruments.find(i => i.code === order.code)!;
    if (order.side === 'buy' ? instrument.price > order.price : instrument.price < order.price) {
      if (order.source !== 'manual') cancelOrder(state, order.id);
      continue;
    }
    const amount = instrument.price * order.qty, cost = fee(amount);
    const tax = order.side === 'sell' ? calcSellTax(amount, instrument.market === 'ETF') : 0;
    let position = state.positions.find(p => p.code === order.code);
    if (order.side === 'buy') {
      const nextCash = state.cash - amount - cost;
      if (!Number.isFinite(nextCash) || nextCash < 0) throw new Error('체결 후 현금이 부족합니다.');
      state.cash = nextCash;
      if (!position) { position = { code: order.code, qty: 0, average: 0 }; state.positions.push(position); }
      position.average = (position.qty * position.average + amount) / (position.qty + order.qty);
      position.qty += order.qty;
    } else {
      if (!position || position.qty < order.qty) throw new Error('보유 수량 대조가 필요합니다.');
      const nextCash = state.cash + amount - cost - tax;
      if (!Number.isFinite(nextCash) || nextCash < 0) throw new Error('체결 후 현금이 부족합니다.');
      state.cash = nextCash; position.qty -= order.qty;
    }
    const owner = state.strategies.find(s => s.id === order.source);
    if (owner?.rule?.kind === 'rsi2_pullback') owner.entryTick = order.side === 'buy' ? state.tick : undefined;
    if (position.qty === 0) {
      for (const strategy of state.strategies) {
        if (strategy.code === order.code && strategy.entryTick !== undefined) delete strategy.entryTick;
      }
    }
    order.status = 'filled'; order.filledPrice = instrument.price; order.filledAt = new Date().toISOString(); order.fee = cost; order.tax = tax;
    record(state, '데모 주문 체결', `${instrument.name} ${order.qty}주 · ${instrument.price.toLocaleString('ko-KR')}원 · 비용 ${cost + tax}원`);
  }
  const demoLossReached = isDemoLossLimitReached(state);
  if (demoLossReached) stopDemoPlayback(state, 'loss_limit');
  for (const strategy of state.strategies) {
    if (strategy.environment === 'kis-paper' || !strategy.active || strategy.lastTick === state.tick || state.risk.halted || demoLossReached) continue;
    if (isPortfolioRule(strategy.rule)) {
      strategy.active = false;
      strategy.lastSignal = 'hold';
      record(state,'전략 정지',portfolioOnly);
      continue;
    }
    strategy.lastTick = state.tick;
    const instrument = state.instruments.find(i => i.code === strategy.code)!;
    const position = state.positions.find(p => p.code === strategy.code);
    const positionQty = position?.qty ?? 0;
    if (!positionQty && strategy.entryTick !== undefined) delete strategy.entryTick;
    const holding = strategy.entryTick === undefined ? undefined : {entryPrice:position?.average, barsHeld:state.tick - strategy.entryTick + 1};
    strategy.lastSignal = strategy.rule ? evaluateClose(instrument.history.map(close => ({close})), strategy.rule, holding).signal
      : signal(instrument.history, strategy.fast, strategy.slow);
    if (strategy.lastSignal === 'hold') continue;
    try {
      const qty = strategy.rule?.kind === 'rsi2_pullback' && strategy.lastSignal === 'sell' ? Math.min(strategy.qty, positionQty) : strategy.qty;
      placeOrder(state, { code: strategy.code, side: strategy.lastSignal, qty, price: instrument.price, requestId: randomUUID() }, strategy.id);
    } catch (error) { record(state, '전략 주문 차단', `${strategy.name}: ${error instanceof Error ? error.message : '검증 실패'}`, 'warning'); }
  }
  state.updatedAt = new Date().toISOString();
}
function mean(prices: number[], end: number, count: number) { return prices.slice(end - count, end).reduce((a, b) => a + b, 0) / count; }
export function signal(prices: number[], fast: number, slow: number): 'buy' | 'sell' | 'hold' {
  if (prices.length < slow + 1) return 'hold';
  const end = prices.length;
  const before = mean(prices, end - 1, fast) - mean(prices, end - 1, slow);
  const now = mean(prices, end, fast) - mean(prices, end, slow);
  return before <= 0 && now > 0 ? 'buy' : before >= 0 && now < 0 ? 'sell' : 'hold';
}
export function backtest(prices: number[], input: BacktestInput & { market?: Market | string | null; isEtf?: boolean }): BacktestResult {
  const isEtf = resolveBacktestIsEtf(input);
  const result = simulate(prices, prices, input, isEtf);
  return { ...result, source: `합성 ${prices.length}봉 · 다음 봉 종가 체결 가정 · ${formatSingleBacktestTaxLabel(isEtf)}` };
}
export function backtestDaily(bars: DailyPrice[], input: BacktestInput & { market?: Market | string | null; isEtf?: boolean }): BacktestResult {
  const isEtf = resolveBacktestIsEtf(input);
  const result = simulate(bars.map(b => b.close), bars.map(b => b.open), input, isEtf);
  return { ...result, trades: result.trades.map(t => ({ ...t, date: bars[t.bar].date, signalDate: bars[t.bar - 1].date })), source: `KIS 저장 일봉 ${bars.length}봉 · 다음 봉 시가 체결 가정 · ${formatSingleBacktestTaxLabel(isEtf)}` };
}
function simulate(prices: number[], executionPrices: number[], input: BacktestInput, isEtf: boolean): BacktestResult {
  if (prices.length <= input.slow + 1 || prices.some(p => !Number.isFinite(p) || p <= 0)) throw new Error('유효한 가격 표본이 부족합니다.');
  let cash = input.capital, qty = 0, fees = 0, slippageCost = 0, peak = input.capital, drawdown = 0;
  const values: number[] = [], trades: BacktestResult['trades'] = [];
  for (let i = 0; i < prices.length; i++) {
    const direction = signal(prices.slice(0, i), input.fast, input.slow);
    const price = executionPrices[i] * (1 + (direction === 'buy' ? 1 : -1) * input.slippageBps / 10000);
    if (direction === 'buy' && qty === 0) {
      let units = Math.floor(cash / (price * (1 + input.feeBps / 10000)));
      if (units * price + fee(units * price, input.feeBps) > cash) units -= 1;
      if (units > 0) {
        const cost = fee(units * price, input.feeBps); cash -= units * price + cost; qty = units; fees += cost; slippageCost += Math.abs(price - executionPrices[i]) * units;
        trades.push({ bar: i, side: 'buy', price, qty: units, fee: cost });
      }
    } else if (direction === 'sell' && qty > 0) {
      const amount = qty * price;
      const cost = fee(amount, input.feeBps) + calcSellTax(amount, isEtf);
      cash += amount - cost; fees += cost; slippageCost += Math.abs(price - executionPrices[i]) * qty;
      trades.push({ bar: i, side: 'sell', price, qty, fee: cost }); qty = 0;
    }
    const value = cash + qty * prices[i]; values.push(value); peak = Math.max(peak, value); drawdown = Math.max(drawdown, (peak - value) / peak * 100);
  }
  const finalEquity = values.at(-1)!;
  return { equity: values, trades, finalEquity, returnPct: (finalEquity / input.capital - 1) * 100, maxDrawdown: drawdown, fees, slippageCost, source: '' };
}

interface RuleSimulation { code?:string; market?:Market | string | null; isEtf?:boolean; capital:number; feeBps:number; slippageBps:number; rule:StrategyRule; overlay?:ExitOverlay }
function allocationWeight(prior: readonly RuleBar[], parity: NonNullable<ExitOverlay['volatilityParity']>) {
  const window = prior.slice(-parity.volLookback - 1);
  const returns = window.slice(1).map((b,i) => b.close / window[i].close - 1);
  const mean = returns.reduce((sum,r) => sum + r, 0) / returns.length;
  const variance = returns.reduce((sum,r) => sum + (r - mean) ** 2, 0) / returns.length;
  const annualVolPct = Math.sqrt(variance) * Math.sqrt(252) * 100;
  const cap = parity.maxAllocationPct / 100;
  return annualVolPct > 0 ? Math.min(cap, parity.targetAnnualVolPct / annualVolPct) : cap;
}
export function unitsAt(cash:number,price:number,feeBps:number) {
  const units = Math.floor(cash / (price * (1 + feeBps / 10000)));
  return units * price + fee(units * price,feeBps) > cash ? units - 1 : units;
}
export function backtestRules(bars: RuleBar[], executions: number[], input: RuleSimulation, environment:'demo'|'daily') {
  if (environment === 'demo') assertCloseOnly(input.rule,input.overlay);
  const required = warmup(input.rule,input.overlay) + 1;
  if (bars.length < required) throw new Error(`판정과 다음 봉 체결에 최소 ${required}봉이 필요합니다.`);
  const barCode = (bars[0] as { code?: string } | undefined)?.code;
  const isEtf = resolveBacktestIsEtf({ code: input.code ?? barCode, market: input.market, isEtf: input.isEtf });
  const taxLabel = formatSingleBacktestTaxLabel(isEtf);
  const benchPrice = executions[0] * (1 + input.slippageBps / 10000);
  const benchQty = unitsAt(input.capital,benchPrice,input.feeBps);
  const benchCash = input.capital - (benchQty * benchPrice + fee(benchQty * benchPrice,input.feeBps));
  let benchPeak = input.capital, benchDrawdown = 0, benchValue = input.capital;
  let cash = input.capital, qty = 0, fees = 0, slippageCost = 0, peak = cash, maxDrawdown = 0, entry = 0;
  let entryPrice: number | undefined;
  let trailStop: number | undefined;
  const equity:number[] = [], trades:(BacktestResult['trades'][number] & {reason:string})[] = [];
  for (let i = 0; i < bars.length; i++) {
    const holding = qty ? {barsHeld:i-entry, entryPrice, trailStop} : undefined;
    const prior = bars.slice(0,i);
    const target = input.rule.kind === 'volatility_breakout' && !holding && i >= required - 1
      ? breakoutEntry(prior,bars[i],input.rule) : undefined;
    const decision = target === undefined ? evaluateClose(prior,input.rule,holding,input.overlay)
      : {signal:'buy' as const,reason:'전일 변동폭 기준 당일 목표가 상향 돌파',trailStop:undefined};
    trailStop = decision.trailStop;
    const {signal:side, reason} = decision;
    if ((side === 'buy' && !qty) || (side === 'sell' && qty)) {
      const reference = target ?? executions[i];
      const price = reference * (1 + (side === 'buy' ? 1 : -1) * input.slippageBps / 10000);
      let units = side === 'buy' ? unitsAt(cash,price,input.feeBps) : qty;
      if (side === 'buy' && input.overlay?.volatilityParity) {
        const budget = cash * allocationWeight(prior,input.overlay.volatilityParity);
        units = Math.min(units,unitsAt(budget,price,input.feeBps));
      }
      if (units > 0) {
        const amount = units * price;
        const cost = fee(amount,input.feeBps) + (side === 'sell' ? calcSellTax(amount,isEtf) : 0);
        if (side === 'buy') {cash -= amount + cost; qty = units; entry = i; entryPrice = price;}
        else {cash += amount - cost; qty = 0;}
        trailStop = undefined;
        fees += cost; slippageCost += Math.abs(price-reference) * units;
        trades.push({bar:i,side,price,qty:units,fee:cost,...(environment === 'daily' && {date:bars[i].date,signalDate:bars[i-1].date}),reason});
      }
    }
    const value = cash + qty * bars[i].close;
    equity.push(value); peak = Math.max(peak,value); maxDrawdown = Math.max(maxDrawdown,(peak-value)/peak*100);
    benchValue = benchCash + benchQty * bars[i].close;
    benchPeak = Math.max(benchPeak,benchValue); benchDrawdown = Math.max(benchDrawdown,(benchPeak-benchValue)/benchPeak*100);
  }
  const finalEquity = equity.at(-1)!;
  return {equity,trades,finalEquity,returnPct:(finalEquity/input.capital-1)*100,maxDrawdown,fees,slippageCost,
    source:input.rule.kind === 'volatility_breakout' ? `KIS 저장 일봉 ${bars.length}봉 · 당일 목표가 매수·이후 시가 청산 가정 · ${taxLabel}` : environment === 'daily' ? `KIS 저장 일봉 ${bars.length}봉 · 다음 봉 시가 체결 가정 · ${taxLabel}` : `합성 ${bars.length}봉 · 다음 봉 종가 체결 가정 · ${taxLabel}`,
    benchmark:{returnPct:(benchValue/input.capital-1)*100,maxDrawdown:benchDrawdown,finalEquity:benchValue}};
}
