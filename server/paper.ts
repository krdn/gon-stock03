import type { MorningCandidate, MorningReport } from '../shared/morning.ts';
import {
  AUTOPILOT_LEDGER_BUY_CAP,
  AUTOPILOT_LEDGER_HARD_CAP,
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  krxTickSize,
  stepDownKrxTicks,
  stepUpKrxTicks,
  type PaperAutopilotOrderIntent,
  type PaperAutopilotPolicy,
} from '../shared/paper-autopilot.ts';
import {
  hasConfirmedKrxSession,
  isCalendarSnapshotFresh,
  isoDay,
  krxSessionNotice,
  needsSessionNotice,
  resolveConfirmedKrxHours,
  resolveSessionNotice,
} from '../shared/krx-calendar.ts';
import { seoulDay } from './morning.ts';
import type { P0AlertInput, P0AlertNotifier } from './notifier.ts';
import {
  oncePolicy,
  sameExchangeNotice,
  sessionBounds,
  validOncePolicy,
  type ExchangeNotice,
  type ExchangeNoticeOrigin,
  type OncePolicy,
} from '../shared/trading-policy.ts';
import {
  DEFAULT_PAPER_MAX_QTY,
  MAX_ORDER_QTY,
  acknowledgeForeignOrdersInput,
  averageFillPrice,
  clearExecutionBuyHaltInput,
  paperRecoveryInput,
  samePaperIntent,
  type AcknowledgeForeignOrdersInput,
  type ClearExecutionBuyHaltInput,
  type PaperOrderInput,
  type PaperRecoveryInput,
} from '../shared/contracts.ts';
import type {
  PaperOrder,
  BrokerOrder,
  PaperEvidence,
  ConnectionState,
  PaperRiskOrderRow,
  PaperRiskSnapshot,
  ExecutionBuyHaltSummary,
  ForeignOrderSummary,
  KisOrderbook,
  KisQuote,
  DecisionQuoteSource,
  DecisionQuoteUnavailableReason,
} from '../shared/model.ts';
import {
  configuredExchangeNotice,
  KisClient,
  KisFailure,
  KisRejected,
  KisNotSent,
  koreaDate,
  resolveEffectiveExchangeNotice,
} from './kis.ts';
import {
  MAX_BUY_QUOTE_AGE_MS,
  MAX_ORDERBOOK_AGE_MS,
  MAX_SELL_QUOTE_AGE_MS,
  SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE,
  inspectProtectiveOrderbook,
  isPositiveSafeInteger,
  isValidQuotePriceBand,
  resolveProtectiveMarketSellCaps,
  resolveProtectiveMarketSellValuationPrice,
  validateOrderbookForExecution,
  type ProtectiveMarketSellValuationSource,
  type ResolvedProtectiveMarketSellAudit,
} from './autopilot/execution-planner.ts';
import {
  resolveAutopilotTradableCash,
  resolveAutopilotTradableCashSource,
} from './autopilot/tradable-cash.ts';
import {
  AccountLeaseBusyError,
  AccountLeaseConflictError,
  AccountLeaseLostError,
  type AccountLeaseRecord,
} from './account-lease.ts';
import {
  Store,
  type AutopilotRangeReconcileMeta,
  type BrokerExecutionContradictionCode,
  type BrokerExecutionRecord,
  type ForeignOrderRecord,
} from './store.ts';
import { halt, record } from './engine.ts';
import { assertStrategyTerms, strategyContractSchema, type StrategyContract } from './strategy-contract.ts';
import type { Strategy } from '../shared/model.ts';
import { z } from 'zod';

export const paperApprovalSchema = z.object({ date: z.iso.date(), requestId: z.uuid(), ledgerPath: z.string().min(1).optional(), accountFingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(), cancelProbe: z.literal(true).optional(), code: z.enum(['069500', '005930']).optional(), maxQty: z.int().positive().max(MAX_ORDER_QTY).optional(), maxAmount: z.number().int().positive().max(300000).optional(), orderType: z.literal('market').optional(), allowExistingHolding: z.literal(true).optional() }).strict().refine(v => Boolean(v.ledgerPath) === Boolean(v.accountFingerprint), '한정 실행의 전용 원장과 계좌 바인딩이 필요합니다.').refine(value => value.orderType !== 'market' || (value.code === '005930' && !value.cancelProbe && (value.maxQty ?? 1) === 1), '시장가는 삼성전자 매수1회·API 취소 없음 승인만 지원합니다.').refine(value => value.orderType === 'market' || (value.maxAmount ?? 100000) <= 200000, '지정가 승인 상한은 20만원입니다.');
const configuredApproval = z.object({ ...paperApprovalSchema.shape,
  ledgerPath: z.string().min(1), accountFingerprint: z.string().regex(/^[0-9a-f]{64}$/), code: z.string().regex(/^\d{6}$/),
  maxQty: z.int().positive().max(MAX_ORDER_QTY), maxAmount: z.int().positive().max(100000000),
  assetKind: z.enum(['stock', 'etf']), policy: oncePolicy,
  exchangeNoticeOrigin: z.enum(['policy', 'env']).optional(),
}).strict().refine(a => {
  const pinnedNotice = a.policy.exchangeNotice;
  return (
    a.ledgerPath !== ':memory:' &&
    (!a.exchangeNoticeOrigin || Boolean(pinnedNotice)) &&
    (!pinnedNotice || pinnedNotice.date === a.date) &&
    !!sessionBounds(a.date, a.policy.session, pinnedNotice) &&
    validOncePolicy(a.policy, a.orderType ?? 'limit', a.code, a.maxAmount, !!a.cancelProbe)
  );
}, '고정한 주문 정책·거래일·잔량 취소 범위를 확인하세요.');
export const preparedApprovalSchema = z.union([paperApprovalSchema, configuredApproval]);
export type PaperApproval = Omit<z.infer<typeof paperApprovalSchema>, 'code'> &
  { code?: string; policy?: OncePolicy; assetKind?: 'stock' | 'etf'; exchangeNoticeOrigin?: ExchangeNoticeOrigin };

// Only the isolated broker probe supplies this contract. File, JSON and draft entry points use the legacy schema.
const sessionTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const krxSession = z.object({ date: z.iso.date(), open: sessionTime, close: sessionTime }).strict();
export type PaperKrxSession = z.infer<typeof krxSession>;
const lowerLimitApprovalSchema = paperApprovalSchema.safeExtend({
  krxSession,
  lowerLimitPrice: z.int().positive(),
  ledgerPath: z.string().min(1),
  accountFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  code: z.literal('005930'),
}).refine(a => a.krxSession.date === a.date && a.krxSession.open < a.krxSession.close
  && a.krxSession.open < '15:30' && a.krxSession.close > '09:00'
  && ![0, 6].includes(new Date(a.date + 'T12:00:00+09:00').getUTCDay()),
  '승인 거래일과 KRX 정규장 시간창을 확인하세요.').refine(a => a.ledgerPath !== ':memory:' && !a.orderType && !a.cancelProbe && a.lowerLimitPrice <= (a.maxAmount ?? 100000),
  '하한가 검증에는 단가를 감당하는 삼성전자 지정가 전용 원장과 취소 없는 승인이 필요합니다.');

function kospiStockTick(price: number) {
  if (price < 2000) return 1;
  if (price < 5000) return 5;
  if (price < 20000) return 10;
  if (price < 50000) return 50;
  if (price < 200000) return 100;
  if (price < 500000) return 500;
  return 1000;
}

/**
 * 브로커 송신 호출(`kis.submit`) 진입 이전에 로컬 입력·승인·원장·위험·시세·잔고 검증에서
 * 명백히 미전송으로 사전 차단되었음을 나타내는 전용 오류 클래스.
 * - `KisNotSent`를 상속하되 `reason = 'local-validation'`으로 고정하여 큐 백프레셔(`kind === 'rate-limit'`)와 명확히 구분한다.
 * - 브로커 주문·취소 전송 진입 이후의 예외에는 절대 사용하지 않는다.
 */
export class PaperLocalRejectedError extends KisNotSent {
  readonly reason = 'local-validation' as const;
  constructor(message: string) {
    super(message, 'rejected');
    this.name = 'PaperLocalRejectedError';
  }
}

function rethrowPreDispatchDomainError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (
      err instanceof KisFailure ||
      err instanceof AccountLeaseConflictError ||
      err instanceof AccountLeaseLostError ||
      err instanceof AccountLeaseBusyError ||
      err instanceof TypeError ||
      err instanceof RangeError ||
      err instanceof ReferenceError ||
      err instanceof SyntaxError ||
      !(err instanceof Error) ||
      'code' in err
    ) {
      throw err;
    }
    throw new PaperLocalRejectedError(err.message);
  }
}

function checkApprovedLimit(price: number, quote: KisQuote, lowerLimitPrice?: number, policy?: OncePolicy, kind?: 'stock' | 'etf') {
  let tick = quote.tickSize;
  if (policy) {
    const tickFor = kind === 'etf' ? (p: number) => p < 2000 ? 1 : 5 : kospiStockTick;
    if (quote.liquidation !== false || ![quote.price, quote.lower, quote.upper].every(Number.isSafeInteger) ||
        quote.lower <= 0 || quote.price < quote.lower || quote.price > quote.upper ||
        tick !== tickFor(quote.price) || quote.price % tick !== 0) throw new PaperLocalRejectedError('재조회 시세의 가격 범위·호가단위·정리매매 상태를 확인하세요.');
    const target = policy.priceMode === 'current' || policy.priceMode === 'cappedCurrent' ? quote.price : policy.limitPrice;
    if (price !== target || (policy.priceMode === 'lower' && price !== quote.lower)) {
      throw new PaperLocalRejectedError(`승인 지정가 불일치: 주문 ${price}원, 계약 기준 ${target}원, 재조회 하한가 ${quote.lower}원.`);
    }
    tick = tickFor(price);
  } else if (lowerLimitPrice === undefined) {
    if (price !== quote.price) throw new PaperLocalRejectedError(`승인 지정가 불일치: 지정가 ${price}원, 재조회 현재가 ${quote.price}원.`);
  } else {
    if (price !== lowerLimitPrice || price !== quote.lower) throw new PaperLocalRejectedError('지정가·고정 단가·재조회 하한가가 일치해야 합니다.');
    if (quote.liquidation !== false || !Number.isSafeInteger(quote.price) || !Number.isSafeInteger(quote.upper)
      || quote.lower > quote.price || quote.price > quote.upper || quote.tickSize !== kospiStockTick(quote.price)
      || quote.price % quote.tickSize !== 0) throw new PaperLocalRejectedError('재조회 시세의 가격 범위·호가단위·정리매매 상태를 확인하세요.');
    tick = kospiStockTick(price);
  }
  if (!Number.isSafeInteger(tick) || tick <= 0 || price % tick !== 0) throw new PaperLocalRejectedError(`승인 호가 단위 오류: 지정가 ${price}원, 호가 단위 ${tick}원.`);
}

function withinApproval(approval: PaperApproval, qty: number, price: number) {
  return Number.isSafeInteger(qty) && qty >= 1 && qty <= (approval.maxQty ?? 1) &&
    Number.isSafeInteger(price) && price >= 0 && qty * price <= (approval.maxAmount ?? 100000);
}

export const paperCapabilities = {
  changeOrders: { status: 'blocked', reason: '정정취소 전 필수 가능수량 조회는 모의투자 미지원입니다. KIS 모의 앱에서 수동 처리 후 주문을 대조하세요.', source: 'https://apiportal.koreainvestment.com/apiservice-apiservice?/uapi/domestic-stock/v1/trading/inquire-psbl-rvsecncl' },
} as const;
const normalizeId = (id: string) => id.replace(/^0+(?=\d)/, '');
const sameId = (a: string, b: string) => normalizeId(a) === normalizeId(b);
const matches = (local: PaperOrder, row: BrokerOrder) => row.date === local.tradeDate && row.code === local.code && row.side === local.side && row.qty === local.qty && row.price === local.price && (local.orderType ?? 'limit') === (row.orderType ?? 'limit');

/** 브로커 주문 행의 정규화 복합키(`date:orgNo:brokerId`)를 생성한다. */
export function brokerOrderCompositeKey(row: Pick<BrokerOrder, 'date' | 'organization' | 'brokerId'>): string {
  return `${row.date}:${normalizeId(row.organization ?? '')}:${normalizeId(row.brokerId)}`;
}

/**
 * `broker_executions` 저장 규약(`normId`: 양끝 공백 및 숫자 앞 선행 0 제거)과 동일한 주문 조회 키(`normOrg:normBrokerId`)를 반환한다(`#480`).
 */
export function normalizeBrokerExecutionLookupKey(
  organization: string | undefined,
  brokerId: string,
): string {
  const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
  return `${normId(organization ?? '')}:${normId(brokerId)}`;
}

/**
 * 당일 브로커 주문(`BrokerOrder`)과 최신 정규화 체결 원장(`BrokerExecutionRecord`)을 읽기 전용 조인하여
 * `paperRisk.orders.rows`에 허용된 비민감 화이트리스트 필드만 투영한다(`#480`).
 * - 객체 스프레드(`...row`, `...exec`)를 절대 사용하지 않아 `brokerId`·`originalBrokerId`·`organization`·`requestId`·`accountFingerprint` 유출을 원천 차단한다.
 * - `quantityInconsistent === true`인 행은 7개 확장 필드를 모두 생략하며, `filled === 0`인 행은 체결금액·단가·비용 필드를 모두 생략한다.
 * - `estimatedFeeWon`·`estimatedTaxWon`·`costSource = "estimated"`는 `!row.quantityInconsistent && row.filled > 0 && exec.cumFilledQty === row.filled && exec.costSource === "estimated"`를 모두 충족하고 모순·0원 유예가 없을 때만 세 필드를 함께 출력한다.
 */
export function projectPaperRiskOrderRow(
  row: BrokerOrder,
  exec: BrokerExecutionRecord | undefined,
  options?: { contradictedOrZeroGrace?: boolean },
): PaperRiskOrderRow {
  const projected: PaperRiskOrderRow = {
    code: row.code,
    side: row.side,
    price: row.price,
    remaining: row.remaining,
    cancelled: row.cancelled,
  };
  if (row.quantityInconsistent === true) {
    return projected;
  }
  if (Number.isSafeInteger(row.qty) && row.qty > 0) {
    projected.qty = row.qty;
  }
  if (Number.isSafeInteger(row.filled) && row.filled >= 0) {
    projected.filled = row.filled;
  }
  if (!Number.isSafeInteger(row.filled) || row.filled <= 0) {
    return projected;
  }
  const hasExecutionConflict =
    options?.contradictedOrZeroGrace === true ||
    row.fillAmountProvidedZero === true ||
    (row.cancelled && row.remaining > 0) ||
    (Number.isSafeInteger(row.qty) && row.qty > 0 && row.filled > row.qty) ||
    (exec !== undefined &&
      (exec.tradeDate !== row.date ||
        exec.code !== row.code ||
        exec.side !== row.side ||
        row.filled < exec.cumFilledQty ||
        (exec.cumFilledQty === row.filled &&
          row.fillAmount !== undefined &&
          row.fillAmount !== exec.cumFilledAmtWon) ||
        (row.filled > exec.cumFilledQty &&
          row.fillAmount !== undefined &&
          (!Number.isSafeInteger(row.fillAmount) || row.fillAmount <= exec.cumFilledAmtWon))));
  if (hasExecutionConflict) {
    return projected;
  }
  const matchedExec = exec !== undefined && exec.cumFilledQty === row.filled ? exec : undefined;
  const resolvedFillAmount =
    matchedExec !== undefined &&
    Number.isSafeInteger(matchedExec.cumFilledAmtWon) &&
    matchedExec.cumFilledAmtWon > 0
      ? matchedExec.cumFilledAmtWon
      : typeof row.fillAmount === 'number' &&
          Number.isSafeInteger(row.fillAmount) &&
          row.fillAmount > 0
        ? row.fillAmount
        : undefined;
  if (resolvedFillAmount !== undefined) {
    projected.fillAmount = resolvedFillAmount;
  }

  const execAvgPrice =
    matchedExec !== undefined &&
    typeof matchedExec.derivedAvgPrice === 'number' &&
    Number.isFinite(matchedExec.derivedAvgPrice) &&
    matchedExec.derivedAvgPrice > 0
      ? matchedExec.derivedAvgPrice
      : undefined;
  const fallbackRowAvgPrice =
    averageFillPrice(row) ??
    (typeof row.avgFillPrice === 'number' &&
    Number.isFinite(row.avgFillPrice) &&
    row.avgFillPrice > 0
      ? row.avgFillPrice
      : undefined);
  const resolvedAvgFillPrice = execAvgPrice ?? fallbackRowAvgPrice;
  if (resolvedAvgFillPrice !== undefined) {
    projected.avgFillPrice = resolvedAvgFillPrice;
  }

  if (
    matchedExec !== undefined &&
    matchedExec.costSource === 'estimated' &&
    Number.isSafeInteger(matchedExec.cumEstimatedFeeWon) &&
    matchedExec.cumEstimatedFeeWon >= 0 &&
    Number.isSafeInteger(matchedExec.cumEstimatedTaxWon) &&
    matchedExec.cumEstimatedTaxWon >= 0
  ) {
    projected.estimatedFeeWon = matchedExec.cumEstimatedFeeWon;
    projected.estimatedTaxWon = matchedExec.cumEstimatedTaxWon;
    projected.costSource = 'estimated';
  }
  return projected;
}

export type ForeignOrderAlertReason = 'new' | 'relocked' | 'promoted_from_pending';

/**
 * 로컬 원장 전체(`paper_orders` + `paper_orders_archive`)와 브로커 주문 목록을 대조하여,
 * 직접 주문번호 일치 행뿐만 아니라 `originalBrokerId`(`orgn_odno`) 정정·취소 연쇄로 이어진 하위 주문 행까지
 * 루트 로컬 주문(`PaperOrder`)으로 귀속시킨 맵(`compositeKey -> PaperOrder`)을 반환한다.
 * - `organization`이 가용한 주문은 `(date, code, normOrg, normBrokerId)` 조직 포함 키로 격리 매칭하며,
 *   `organization`이 누락된 레거시 루트 로컬 주문에 한해서만 조직 미지정 폴백 키를 허용한다(`n4`).
 */
export function resolveLocalLinkedBrokerOrderMap(
  allLocalOrders: readonly PaperOrder[],
  brokerOrders: readonly BrokerOrder[],
): Map<string, PaperOrder> {
  const linkedByComposite = new Map<string, PaperOrder>();
  const linkedByDateCodeOrgBrokerId = new Map<string, PaperOrder>();
  const linkedByDateCodeBrokerIdLegacyFallback = new Map<string, PaperOrder>();

  for (const local of allLocalOrders) {
    if (!local.brokerId || local.brokerId.trim().length === 0) continue;
    const normBrk = normalizeId(local.brokerId);
    if (local.organization && local.organization.trim().length > 0) {
      linkedByDateCodeOrgBrokerId.set(
        `${local.tradeDate}:${local.code}:${normalizeId(local.organization)}:${normBrk}`,
        local,
      );
    } else {
      linkedByDateCodeBrokerIdLegacyFallback.set(
        `${local.tradeDate}:${local.code}:${normBrk}`,
        local,
      );
    }
  }

  for (const row of brokerOrders) {
    const directLocal = allLocalOrders.find(
      (loc) =>
        loc.tradeDate === row.date &&
        loc.brokerId !== undefined &&
        loc.brokerId.trim().length > 0 &&
        sameId(row.brokerId, loc.brokerId) &&
        (loc.organization && loc.organization.trim().length > 0
          ? sameId(row.organization, loc.organization)
          : loc.code === row.code && loc.side === row.side),
    );
    if (directLocal) {
      linkedByComposite.set(brokerOrderCompositeKey(row), directLocal);
      linkedByDateCodeOrgBrokerId.set(
        `${row.date}:${row.code}:${normalizeId(row.organization ?? '')}:${normalizeId(row.brokerId)}`,
        directLocal,
      );
    }
  }

  // 정정·취소 다단계 연쇄(odno1 <- odno2 <- odno3) 고정점 순회(동일 조직 우선, 레거시 무조직 폴백)
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const row of brokerOrders) {
      const comp = brokerOrderCompositeKey(row);
      if (linkedByComposite.has(comp)) continue;
      if (!row.originalBrokerId || row.originalBrokerId.trim().length === 0) continue;
      const rowOrg = normalizeId(row.organization ?? '');
      const normOrig = normalizeId(row.originalBrokerId);
      const parentLocal =
        linkedByDateCodeOrgBrokerId.get(`${row.date}:${row.code}:${rowOrg}:${normOrig}`) ??
        linkedByDateCodeBrokerIdLegacyFallback.get(`${row.date}:${row.code}:${normOrig}`);
      if (parentLocal) {
        linkedByComposite.set(comp, parentLocal);
        linkedByDateCodeOrgBrokerId.set(
          `${row.date}:${row.code}:${rowOrg}:${normalizeId(row.brokerId)}`,
          parentLocal,
        );
        progressed = true;
      }
    }
  }

  return linkedByComposite;
}

/**
 * 브로커 주문 목록 중 로컬 원장(정정·취소 연계 포함)에 속하지 않은 지정 종목의 미체결 외부 매도 잔량 합계를 계산한다.
 */
export function computeOpenExternalSellQty(
  code: string,
  brokerOrders: readonly BrokerOrder[],
  allLocalOrders: readonly PaperOrder[],
): number {
  const linked = resolveLocalLinkedBrokerOrderMap(allLocalOrders, brokerOrders);
  let sum = 0;
  for (const row of brokerOrders) {
    if (row.code !== code || row.side !== 'sell' || row.cancelled || row.remaining <= 0) continue;
    if (linked.has(brokerOrderCompositeKey(row))) continue;
    sum += Math.max(0, Math.floor(row.remaining));
  }
  return sum;
}

/**
 * 브로커 주문 목록 중 로컬 원장(정정·취소 연계 포함)에 귀속된 지정 종목의 미체결 로컬 매도 잔량 합계를 계산한다.
 */
export function computeOpenLocalSellQty(
  code: string,
  brokerOrders: readonly BrokerOrder[],
  allLocalOrders: readonly PaperOrder[],
): number {
  const linked = resolveLocalLinkedBrokerOrderMap(allLocalOrders, brokerOrders);
  let sum = 0;
  for (const row of brokerOrders) {
    if (row.code !== code || row.side !== 'sell' || row.cancelled || row.remaining <= 0) continue;
    if (!linked.has(brokerOrderCompositeKey(row))) continue;
    sum += Math.max(0, Math.floor(row.remaining));
  }
  return sum;
}

const PENDING_MATCH_SKEW_BEFORE_MS = 2 * 60_000;
const PENDING_MATCH_DELAY_AFTER_MS = 10 * 60_000;

/**
 * 아직 `brokerId`가 확정되지 않은 로컬 `sending`/`unknown` 주문과
 * 브로커 행의 `(거래일, 종목, 방향, 수량, 제출 시각 창)`이 겹쳐 `pending_match` 유예 대상인지 판별한다.
 */
export function overlapsUnresolvedNumberlessLocalOrder(
  row: BrokerOrder,
  unresolvedNumberlessLocals: readonly PaperOrder[],
): boolean {
  let rowOrderMs = NaN;
  if (row.orderTime && /^(?:[01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(row.orderTime) && /^\d{8}$/.test(row.date)) {
    const iso = `${row.date.slice(0, 4)}-${row.date.slice(4, 6)}-${row.date.slice(6, 8)}T${row.orderTime.slice(0, 2)}:${row.orderTime.slice(2, 4)}:${row.orderTime.slice(4, 6)}+09:00`;
    rowOrderMs = Date.parse(iso);
  }
  for (const loc of unresolvedNumberlessLocals) {
    if (
      loc.tradeDate !== row.date ||
      loc.code !== row.code ||
      loc.side !== row.side ||
      loc.qty !== row.qty
    ) {
      continue;
    }
    if (!Number.isFinite(rowOrderMs)) {
      return true;
    }
    const locCreatedMs = Date.parse(loc.createdAt);
    if (!Number.isFinite(locCreatedMs)) {
      return true;
    }
    if (
      rowOrderMs >= locCreatedMs - PENDING_MATCH_SKEW_BEFORE_MS &&
      rowOrderMs <= locCreatedMs + PENDING_MATCH_DELAY_AFTER_MS
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Autopilot 보호매도 수량 상한을 단일 공식
 * `Math.min(position_owners[autopilot].qty, Math.max(0, brokerHeldQty - openExternalSellQty), brokerSellableQty)`
 * 으로 산출한다(외부 매도 보유 감소 및 미체결 외부 매도 간섭 이중 방어).
 */
export function computeAutopilotProtectiveSellQty(params: {
  autopilotOwnerQty: number;
  brokerHeldQty: number;
  openExternalSellQty: number;
  brokerSellableQty: number;
}): number {
  const safeOwner = Math.max(0, Math.floor(params.autopilotOwnerQty));
  const safeHeld = Math.max(0, Math.floor(params.brokerHeldQty));
  const safeOpenExtSell = Math.max(0, Math.floor(params.openExternalSellQty));
  const safeSellable = Math.max(0, Math.floor(params.brokerSellableQty));
  return Math.max(
    0,
    Math.min(safeOwner, Math.max(0, safeHeld - safeOpenExtSell), safeSellable),
  );
}

/**
 * `filled < qty && remaining === 0`인 브로커 주문 행에 대해
 * 명시적인 취소 확인 증거(`confirmedCancelQty` 수량 보존식 또는 확정 취소 플래그 `row.cancelled === true`)가 있는지 검증한다.
 */
export function hasConfirmedCancellation(qty: number, row: BrokerOrder): boolean {
  if (row.quantityInconsistent || row.remaining !== 0 || row.filled >= qty) return false;
  const rejPart =
    row.rejectedQty !== undefined && Number.isSafeInteger(row.rejectedQty) && row.rejectedQty > 0
      ? row.rejectedQty
      : 0;
  if (rejPart > 0) return false;
  if (row.confirmedCancelQty !== undefined) {
    return (
      Number.isSafeInteger(row.confirmedCancelQty) &&
      row.confirmedCancelQty > 0 &&
      row.filled + row.confirmedCancelQty + row.remaining === qty
    );
  }
  return row.cancelled === true;
}

/**
 * `filled < qty && remaining === 0`인 브로커 주문 행에 대해
 * 브로커 거부 수량(`rejectedQty > 0`)이 수량 보존식(`filled + confirmedCancelQty + rejectedQty + remaining === qty`)을
 * 정확히 만족하여 미체결 잔량이 전부 거부로 설명되는지 검증한다.
 */
export function hasConfirmedRejection(qty: number, row: BrokerOrder): boolean {
  if (row.quantityInconsistent || row.remaining !== 0 || row.filled >= qty) return false;
  if (row.rejectedQty === undefined || !Number.isSafeInteger(row.rejectedQty) || row.rejectedQty <= 0) {
    return false;
  }
  const cancelPart =
    row.confirmedCancelQty !== undefined &&
    Number.isSafeInteger(row.confirmedCancelQty) &&
    row.confirmedCancelQty >= 0
      ? row.confirmedCancelQty
      : 0;
  // 취소 수량과 거부 수량이 동시에 양수(>0)로 혼재된 행은 자동 단일 분류하지 않고 운영자 확인 대상으로 유지
  if (cancelPart > 0) return false;
  return row.filled + cancelPart + row.rejectedQty + row.remaining === qty;
}

/**
 * 당일 선행 조회(`earlierRows`)와 후속 범위 조회(`laterRows`)의 브로커 주문 스냅샷을 병합한다.
 * - 동일 주문 복합키(`date:orgNo:brokerId`) 충돌 시 더 진행된 체결 상태(`filled` 증가 또는 동일 `filled`에서 `remaining` 감소)를 우선 채택하며,
 *   체결 진행도가 동일할 때는 나중에 호출된 최신 응답(`later`) 및 풍부한 메타 필드(`fillAmount`·`orderTime`·`confirmedCancelQty`·`rejectedQty`)를 우선 보존한다.
 * - 어느 한쪽이라도 `quantityInconsistent === true`가 감지된 행은 불일치를 숨기지 않고 항상 `quantityInconsistent: true, cancelled: false`로 보존한다.
 */
export function mergeBrokerOrderSnapshots(
  earlierRows: readonly BrokerOrder[],
  laterRows: readonly BrokerOrder[],
): BrokerOrder[] {
  const merged = new Map<string, BrokerOrder>();
  const keyOf = (r: BrokerOrder) =>
    `${r.date}:${normalizeId(r.organization)}:${normalizeId(r.brokerId)}`;

  const combineTwo = (earlier: BrokerOrder, later: BrokerOrder): BrokerOrder => {
    const headerConflict =
      earlier.qty !== later.qty ||
      earlier.price !== later.price ||
      earlier.side !== later.side ||
      earlier.code !== later.code ||
      (earlier.orderType ?? 'limit') !== (later.orderType ?? 'limit');
    const eitherInconsistent =
      headerConflict ||
      earlier.quantityInconsistent === true ||
      later.quantityInconsistent === true;
    if (eitherInconsistent) {
      const clean =
        later.quantityInconsistent !== true
          ? later
          : earlier.quantityInconsistent !== true
            ? earlier
            : later;
      return {
        ...clean,
        quantityInconsistent: true,
        cancelled: false,
      };
    }

    const laterProgressed =
      later.filled > earlier.filled ||
      (later.filled === earlier.filled && later.remaining < earlier.remaining);
    const earlierProgressed =
      earlier.filled > later.filled ||
      (earlier.filled === later.filled && earlier.remaining < later.remaining);
    const primary = laterProgressed ? later : earlierProgressed ? earlier : later;
    const secondary = primary === later ? earlier : later;
    const sameFillRem =
      primary.filled === secondary.filled && primary.remaining === secondary.remaining;

    const fillAmount =
      primary.fillAmount !== undefined
        ? primary.fillAmount
        : secondary.filled === primary.filled
          ? secondary.fillAmount
          : undefined;
    const confirmedCancelQty =
      sameFillRem &&
      primary.confirmedCancelQty !== undefined &&
      secondary.confirmedCancelQty !== undefined
        ? Math.max(primary.confirmedCancelQty, secondary.confirmedCancelQty)
        : primary.confirmedCancelQty !== undefined
          ? primary.confirmedCancelQty
          : sameFillRem
            ? secondary.confirmedCancelQty
            : undefined;
    const rejectedQty =
      sameFillRem && primary.rejectedQty !== undefined && secondary.rejectedQty !== undefined
        ? Math.max(primary.rejectedQty, secondary.rejectedQty)
        : primary.rejectedQty !== undefined
          ? primary.rejectedQty
          : sameFillRem
            ? secondary.rejectedQty
            : undefined;
    const orderTime = primary.orderTime ?? secondary.orderTime;
    const originalBrokerId = primary.originalBrokerId ?? secondary.originalBrokerId;
    const avgFillPrice =
      primary.avgFillPrice !== undefined
        ? primary.avgFillPrice
        : secondary.filled === primary.filled
          ? secondary.avgFillPrice
          : undefined;
    const fillAmountProvidedZero =
      fillAmount === undefined &&
      (primary.fillAmountProvidedZero === true ||
        (sameFillRem && secondary.fillAmountProvidedZero === true));
    const cancelled = primary.cancelled || (sameFillRem && secondary.cancelled);

    const {
      fillAmount: _fa,
      fillAmountProvidedZero: _faz,
      avgFillPrice: _afp,
      originalBrokerId: _obi,
      confirmedCancelQty: _cc,
      rejectedQty: _rj,
      orderTime: _ot,
      ...base
    } = primary;

    const mergedCandidate: BrokerOrder = {
      ...base,
      cancelled,
      ...(originalBrokerId !== undefined ? { originalBrokerId } : {}),
      ...(avgFillPrice !== undefined ? { avgFillPrice } : {}),
      ...(fillAmountProvidedZero ? { fillAmountProvidedZero: true } : {}),
      ...(fillAmount !== undefined ? { fillAmount } : {}),
      ...(confirmedCancelQty !== undefined ? { confirmedCancelQty } : {}),
      ...(rejectedQty !== undefined ? { rejectedQty } : {}),
      ...(orderTime !== undefined ? { orderTime } : {}),
    };

    const sumWithExtras =
      mergedCandidate.filled +
      mergedCandidate.remaining +
      (mergedCandidate.confirmedCancelQty ?? 0) +
      (mergedCandidate.rejectedQty ?? 0);
    const maxFilledAcross = Math.max(earlier.filled, later.filled);
    const maxCancelAcross = Math.max(
      earlier.confirmedCancelQty ?? 0,
      later.confirmedCancelQty ?? 0,
    );
    const maxRejectAcross = Math.max(earlier.rejectedQty ?? 0, later.rejectedQty ?? 0);
    const baseQtyOverflow = mergedCandidate.filled + mergedCandidate.remaining > mergedCandidate.qty;
    const crossSnapshotOverflow =
      maxFilledAcross + maxCancelAcross + maxRejectAcross > mergedCandidate.qty;
    const openOrderMismatch =
      mergedCandidate.remaining > 0 && sumWithExtras !== mergedCandidate.qty;
    const settledPartialMismatch =
      mergedCandidate.remaining === 0 &&
      mergedCandidate.filled < mergedCandidate.qty &&
      ((mergedCandidate.cancelled &&
        mergedCandidate.confirmedCancelQty !== undefined &&
        sumWithExtras !== mergedCandidate.qty) ||
        (((mergedCandidate.confirmedCancelQty ?? 0) > 0 ||
          (mergedCandidate.rejectedQty ?? 0) > 0) &&
          sumWithExtras !== mergedCandidate.qty));
    const zeroFillWithAmount =
      mergedCandidate.filled === 0 &&
      mergedCandidate.fillAmount !== undefined &&
      mergedCandidate.fillAmount > 0;
    const fillAmountConflict =
      sameFillRem &&
      ((earlier.fillAmount !== undefined &&
        later.fillAmount !== undefined &&
        earlier.fillAmount !== later.fillAmount) ||
        (earlier.fillAmountProvidedZero === true && later.fillAmount !== undefined) ||
        (later.fillAmountProvidedZero === true && earlier.fillAmount !== undefined));

    if (
      baseQtyOverflow ||
      sumWithExtras > mergedCandidate.qty ||
      crossSnapshotOverflow ||
      openOrderMismatch ||
      settledPartialMismatch ||
      zeroFillWithAmount ||
      fillAmountConflict
    ) {
      return {
        ...mergedCandidate,
        quantityInconsistent: true,
        cancelled: false,
      };
    }

    return mergedCandidate;
  };

  for (const r of earlierRows) {
    const k = keyOf(r);
    const prev = merged.get(k);
    merged.set(k, prev ? combineTwo(prev, r) : r);
  }
  for (const r of laterRows) {
    const k = keyOf(r);
    const prev = merged.get(k);
    merged.set(k, prev ? combineTwo(prev, r) : r);
  }
  return [...merged.values()];
}

/**
 * 수동 확정 시점 브로커 행의 수량·상태 서명을 결정론적으로 직렬화한다.
 * 이후 `refreshInsideQueue`에서 수량 변화 없는 동일 브로커 행에 대한 허위 `reconcile_contradiction` 경보를 억제한다.
 */
function brokerResolutionSignature(row: BrokerOrder): string {
  return JSON.stringify([
    row.qty,
    row.price,
    row.orderType ?? 'limit',
    row.filled,
    row.remaining,
    row.cancelled,
    row.confirmedCancelQty ?? null,
    row.rejectedQty ?? null,
    row.quantityInconsistent ?? false,
  ]);
}

/**
 * 목표 체결량(`targetFilled`)과 정확히 일치하는 출처(`liveRow` -> `inspectedRow` -> `local`)에서만 `fillAmount`를 선택한다.
 * 체결량이 변동(`targetFilled !== local.filled`)되었는데 최신 `fillAmount`가 누락된 경우 옛 수량의 `local.fillAmount`는 절대 복사하지 않는다.
 */
function resolveConsistentFillAmount(
  targetFilled: number,
  liveRow: BrokerOrder,
  inspectedRow: BrokerOrder | undefined,
  local: PaperOrder,
): number | undefined {
  if (!Number.isSafeInteger(targetFilled) || targetFilled <= 0) {
    return undefined;
  }
  if (
    liveRow.filled === targetFilled &&
    typeof liveRow.fillAmount === 'number' &&
    Number.isSafeInteger(liveRow.fillAmount) &&
    liveRow.fillAmount > 0
  ) {
    return liveRow.fillAmount;
  }
  if (
    inspectedRow !== undefined &&
    inspectedRow.filled === targetFilled &&
    typeof inspectedRow.fillAmount === 'number' &&
    Number.isSafeInteger(inspectedRow.fillAmount) &&
    inspectedRow.fillAmount > 0
  ) {
    return inspectedRow.fillAmount;
  }
  if (
    local.filled === targetFilled &&
    typeof local.fillAmount === 'number' &&
    Number.isSafeInteger(local.fillAmount) &&
    local.fillAmount > 0
  ) {
    return local.fillAmount;
  }
  return undefined;
}

/**
 * `recovery/inspect` 시점 브로커 행에 관측된 동일 체결량의 `fillAmount`·`confirmedCancelQty`·`rejectedQty`를
 * 후속 `recovery/confirm` 대조 기준에 병합하되, 체결량이 달라진 경우 옛 `local.fillAmount` 잔존을 원천 차단한다.
 */
function mergeBrokerObservationBaseline(
  local: PaperOrder,
  priorRow: BrokerOrder | undefined,
  liveRow: BrokerOrder,
): PaperOrder {
  const { fillAmount: _oldFa, confirmedCancelQty: _oldCc, rejectedQty: _oldRj, ...base } = local;
  const merged: PaperOrder = { ...base };
  const cleanPriorRow = priorRow && !priorRow.quantityInconsistent ? priorRow : undefined;
  const targetFilled =
    !liveRow.quantityInconsistent &&
    liveRow.filled >= local.filled &&
    liveRow.filled + liveRow.remaining <= local.qty
      ? liveRow.filled
      : local.filled;
  const targetRemaining = targetFilled === liveRow.filled ? liveRow.remaining : local.remaining;
  merged.filled = targetFilled;
  merged.remaining = targetRemaining;

  if (liveRow.quantityInconsistent) {
    const localSum =
      local.filled + local.remaining + (local.confirmedCancelQty ?? 0) + (local.rejectedQty ?? 0);
    if (local.fillAmount !== undefined && local.filled > 0) {
      merged.fillAmount = local.fillAmount;
    }
    if (localSum <= local.qty) {
      if (local.confirmedCancelQty !== undefined) {
        merged.confirmedCancelQty = local.confirmedCancelQty;
      }
      if (local.rejectedQty !== undefined) {
        merged.rejectedQty = local.rejectedQty;
      }
    }
    return merged;
  }

  const nextFillAmount = resolveConsistentFillAmount(targetFilled, liveRow, cleanPriorRow, local);
  if (nextFillAmount !== undefined) {
    merged.fillAmount = nextFillAmount;
  }

  if (
    cleanPriorRow !== undefined &&
    liveRow.confirmedCancelQty === undefined &&
    liveRow.filled === cleanPriorRow.filled &&
    liveRow.remaining === cleanPriorRow.remaining &&
    typeof cleanPriorRow.confirmedCancelQty === 'number' &&
    Number.isSafeInteger(cleanPriorRow.confirmedCancelQty) &&
    cleanPriorRow.confirmedCancelQty >= 0
  ) {
    merged.confirmedCancelQty = cleanPriorRow.confirmedCancelQty;
  } else if (
    liveRow.filled === local.filled &&
    liveRow.remaining === local.remaining &&
    local.confirmedCancelQty !== undefined
  ) {
    merged.confirmedCancelQty = local.confirmedCancelQty;
  }

  if (
    cleanPriorRow !== undefined &&
    liveRow.rejectedQty === undefined &&
    liveRow.filled === cleanPriorRow.filled &&
    liveRow.remaining === cleanPriorRow.remaining &&
    typeof cleanPriorRow.rejectedQty === 'number' &&
    Number.isSafeInteger(cleanPriorRow.rejectedQty) &&
    cleanPriorRow.rejectedQty >= 0
  ) {
    merged.rejectedQty = cleanPriorRow.rejectedQty;
  } else if (
    liveRow.filled === local.filled &&
    liveRow.remaining === local.remaining &&
    local.rejectedQty !== undefined
  ) {
    merged.rejectedQty = local.rejectedQty;
  }

  const mergedSum =
    merged.filled +
    merged.remaining +
    (merged.confirmedCancelQty ?? 0) +
    (merged.rejectedQty ?? 0);
  const hasPositiveMergedDisposition =
    (merged.confirmedCancelQty ?? 0) > 0 || (merged.rejectedQty ?? 0) > 0;
  const settledDispositionMismatch =
    merged.remaining === 0 &&
    merged.filled < merged.qty &&
    hasPositiveMergedDisposition &&
    mergedSum !== merged.qty;
  if (mergedSum > merged.qty || settledDispositionMismatch) {
    delete merged.confirmedCancelQty;
    delete merged.rejectedQty;
  }

  return merged;
}

export interface UniqueBrokerRowLookup {
  row: BrokerOrder | undefined;
  ambiguous: boolean;
  invalidMatch: boolean;
}

/**
 * `inspectRecovery`와 `confirmRecovery`가 단일 진실 소스로 공유하는 브로커 행 유일 식별 순수 함수.
 * - `local.organization`이 이미 저장된 경우에만 `brokerId && organization`으로 식별하고,
 *   `local.organization`이 없으면 오직 `brokerId`만으로 매칭하여 동일 `brokerId`가 타 조직(예: 12·13)에
 *   2건 이상 공존할 때 요청 파라미터(`organization`)로 모호성을 우회하는 것을 원천 차단한다.
 */
export function findUniqueManualResolutionBrokerRow(
  local: PaperOrder,
  brokerRows: readonly BrokerOrder[],
): UniqueBrokerRowLookup {
  if (!local.brokerId) {
    return { row: undefined, ambiguous: false, invalidMatch: false };
  }
  const hasLocalOrg = Boolean(local.organization && local.organization.trim().length > 0);
  const matchedById = brokerRows.filter(
    row =>
      sameId(row.brokerId, local.brokerId!) &&
      (!hasLocalOrg || sameId(row.organization, local.organization!)),
  );
  if (matchedById.length === 0) {
    return { row: undefined, ambiguous: false, invalidMatch: false };
  }
  if (matchedById.length > 1) {
    return { row: undefined, ambiguous: true, invalidMatch: false };
  }
  const candidate = matchedById[0]!;
  if (
    !matches(local, candidate) ||
    Boolean(candidate.quantityInconsistent) ||
    candidate.filled < local.filled ||
    (candidate.cancelled && candidate.remaining > 0)
  ) {
    return { row: undefined, ambiguous: false, invalidMatch: true };
  }
  return { row: candidate, ambiguous: false, invalidMatch: false };
}

export interface ManualResolutionEligibility {
  eligible: boolean;
  allowedOutcomes: ('cancelled' | 'rejected')[];
  reason?: string;
}

/**
 * `inspectRecovery`와 `confirmRecovery`가 단일 진실 소스로 공유하는
 * 수동 종결(`cancelled` / `rejected`) 적합성 및 허용 결과 판정 순수 함수.
 */
export function evaluateManualResolutionEligibility(
  local: PaperOrder,
  row: BrokerOrder | undefined,
): ManualResolutionEligibility {
  if (!local.brokerId) {
    return {
      eligible: false,
      allowedOutcomes: [],
      reason:
        '주문번호(brokerId)가 없는 응답 불명 주문은 수동 종결(cancelled/rejected)을 사용할 수 없습니다. 유일 복구 후보 연결만 허용됩니다.',
    };
  }
  if (!row) {
    return {
      eligible: false,
      allowedOutcomes: [],
      reason:
        '최신 브로커 조회에서 해당 주문번호 행이 확인되지 않아 복구 또는 수동 종결할 수 없습니다. 불명을 유지합니다.',
    };
  }
  if (row.quantityInconsistent || !matches(local, row)) {
    return {
      eligible: false,
      allowedOutcomes: [],
      reason: '브로커 주문번호 대조 결과가 유일하지 않거나 주문 속성·수량이 모순됩니다. 불명을 유지합니다.',
    };
  }
  if (row.filled < local.filled || (row.cancelled && row.remaining > 0)) {
    return {
      eligible: false,
      allowedOutcomes: [],
      reason: '최신 조회가 복구 근거 또는 기존 체결수량과 모순됩니다. 불명을 유지합니다.',
    };
  }
  if (row.remaining !== 0 || row.filled >= local.qty) {
    return {
      eligible: false,
      allowedOutcomes: [],
      reason:
        '브로커에 전량 체결 또는 미체결 잔량(remaining > 0)이 확인되어 수동 취소·거부로 종결할 수 없습니다.',
    };
  }

  const cancelQty = row.confirmedCancelQty ?? 0;
  const rejectQty = row.rejectedQty ?? 0;
  const hasPosCancel = cancelQty > 0;
  const hasPosReject = rejectQty > 0;
  const sum = row.filled + row.remaining + cancelQty + rejectQty;

  if (
    sum > local.qty ||
    ((hasPosCancel || hasPosReject) && sum !== local.qty) ||
    (row.cancelled && row.confirmedCancelQty !== undefined && !hasPosReject && sum !== local.qty)
  ) {
    return {
      eligible: false,
      allowedOutcomes: [],
      reason: '브로커 주문 수량 보존식이 일치하지 않아 수동 종결할 수 없습니다. 불명을 유지합니다.',
    };
  }

  // 취소·거부 양수 혼재(예: 주문 5·체결 1·취소 2·거부 2, cncl_yn='Y' 여부 무관) 시 자동 종결 불가하므로 양쪽 수동 종결 모두 허용
  if (hasPosCancel && hasPosReject) {
    return {
      eligible: true,
      allowedOutcomes: ['cancelled', 'rejected'],
    };
  }
  if (hasPosCancel || hasConfirmedCancellation(local.qty, row)) {
    return {
      eligible: true,
      allowedOutcomes: ['cancelled'],
    };
  }
  if (hasPosReject || hasConfirmedRejection(local.qty, row)) {
    return {
      eligible: true,
      allowedOutcomes: ['rejected'],
    };
  }
  return {
    eligible: true,
    allowedOutcomes: ['cancelled', 'rejected'],
  };
}

function recoveryCandidates(local: PaperOrder, rows: BrokerOrder[]) {
  const candidates = rows.filter(row => matches(local, row));
  if (candidates.length === 1) {
    const [row] = candidates;
    if (
      row.quantityInconsistent ||
      row.filled < local.filled ||
      (row.cancelled && row.remaining > 0) ||
      (row.filled < local.qty &&
        row.remaining === 0 &&
        !hasConfirmedCancellation(local.qty, row) &&
        !hasConfirmedRejection(local.qty, row))
    ) {
      return [];
    }
  }
  return candidates;
}

function extractReusableExecutionAnchor(
  obs?: import('../shared/model.ts').UnknownOrderObservation,
): import('../shared/model.ts').UnknownUniqueExecutionAnchor | undefined {
  if (!obs) return undefined;
  if (
    obs.outcome === 'observed' &&
    obs.observedCandidateCount === 1 &&
    typeof obs.observedBrokerId === 'string' &&
    typeof obs.observedOrganization === 'string' &&
    typeof obs.observedFilledQty === 'number' &&
    Number.isSafeInteger(obs.observedFilledQty) &&
    obs.observedFilledQty > 0 &&
    typeof obs.observedFillAmount === 'number' &&
    Number.isSafeInteger(obs.observedFillAmount) &&
    obs.observedFillAmount > 0 &&
    typeof obs.executionObservedAt === 'string'
  ) {
    return {
      brokerId: obs.observedBrokerId,
      organization: obs.observedOrganization,
      filledQty: obs.observedFilledQty,
      fillAmount: obs.observedFillAmount,
      executionObservedAt: obs.executionObservedAt,
      observedAt: obs.observedAt,
    };
  }
  return obs.firstUniqueExecution;
}

/**
 * 수동 `confirmRecovery` 확정 시, 자동 읽기 전용 대조(`unknownObservation` 또는 보존된 `firstUniqueExecution`)에서
 * 이미 동일한 `(brokerId, organization, filled, fillAmount)`가 관측되었고
 * `createdAt <= unknownObservedAt <= confirmObservedAt` 단조 시간 순서가 성립하면
 * 최초 체결 관측 시각(`executionObservedAt`)을 보존한다(`#531` Q2 · M4).
 */
export function resolveConfirmExecutionObservedAt(
  order: PaperOrder,
  targetRow: BrokerOrder,
  confirmObservedAt: string,
): string {
  const anchor = extractReusableExecutionAnchor(order.unknownObservation);
  if (!anchor) {
    return confirmObservedAt;
  }
  if (
    !sameId(anchor.brokerId, targetRow.brokerId) ||
    !sameId(anchor.organization, targetRow.organization)
  ) {
    return confirmObservedAt;
  }
  if (anchor.filledQty !== targetRow.filled) {
    return confirmObservedAt;
  }
  const liveFillAmount =
    typeof targetRow.fillAmount === 'number' &&
    Number.isSafeInteger(targetRow.fillAmount) &&
    targetRow.fillAmount > 0
      ? targetRow.fillAmount
      : undefined;
  if (
    liveFillAmount === undefined ||
    !Number.isSafeInteger(anchor.fillAmount) ||
    anchor.fillAmount <= 0 ||
    liveFillAmount !== anchor.fillAmount
  ) {
    return confirmObservedAt;
  }
  const createdMs = Date.parse(order.createdAt);
  const anchorObsMs = Date.parse(anchor.observedAt);
  const execObsMs = Date.parse(anchor.executionObservedAt);
  const confirmObsMs = Date.parse(confirmObservedAt);
  if (
    !Number.isFinite(createdMs) ||
    !Number.isFinite(anchorObsMs) ||
    !Number.isFinite(execObsMs) ||
    !Number.isFinite(confirmObsMs)
  ) {
    return confirmObservedAt;
  }
  if (
    createdMs <= execObsMs &&
    execObsMs <= anchorObsMs &&
    createdMs <= anchorObsMs &&
    anchorObsMs <= confirmObsMs
  ) {
    return anchor.executionObservedAt;
  }
  return confirmObservedAt;
}

export interface ObserveUnknownOrdersOptions {
  attempt: 1 | 2;
  signal?: AbortSignal;
  expectedAccountFingerprint: string;
  now?: () => number;
  /** 큐 진입·각 await 직후·트랜잭션 커밋 직전 정지 세대(haltSequenceId) 및 활성 상태를 재검증한다. */
  isStillValid: () => boolean;
}

export interface ObserveUnknownOrdersResult {
  aborted: boolean;
  querySucceeded: boolean;
  activeUnknownCount: number;
  allUniqueTerminal: boolean;
  summary: string;
  errorMessage?: string;
  observedOrders: Array<{
    requestId: string;
    code: string;
    side: 'buy' | 'sell';
    qty: number;
    observation: import('../shared/model.ts').UnknownOrderObservation;
  }>;
}

const reconciled = (local: PaperOrder, row: BrokerOrder): PaperOrder => {
  const validFillAmount =
    row.filled > 0 &&
    typeof row.fillAmount === 'number' &&
    Number.isSafeInteger(row.fillAmount) &&
    row.fillAmount > 0
      ? row.fillAmount
      : row.filled > 0 && row.filled === local.filled && local.fillAmount !== undefined
        ? local.fillAmount
        : undefined;

  if (row.quantityInconsistent) {
    const localConsistent =
      local.filled +
        local.remaining +
        (local.confirmedCancelQty ?? 0) +
        (local.rejectedQty ?? 0) <=
      local.qty;
    const { fillAmount: _prevFa, confirmedCancelQty: _prevCc, rejectedQty: _prevRj, ...base } = local;
    return {
      ...base,
      brokerId: row.brokerId,
      organization: row.organization,
      filled: local.filled,
      remaining: local.remaining,
      ...(local.filled > 0 && local.fillAmount !== undefined ? { fillAmount: local.fillAmount } : {}),
      ...(localConsistent && local.confirmedCancelQty !== undefined
        ? { confirmedCancelQty: local.confirmedCancelQty }
        : {}),
      ...(localConsistent && local.rejectedQty !== undefined
        ? { rejectedQty: local.rejectedQty }
        : {}),
      status: 'unknown',
      message: `KIS 주문 수량 합계 불일치·모순(주문 ${local.qty}주 / 체결 ${row.filled} · 취소확인 ${row.confirmedCancelQty ?? '-'} · 거부 ${row.rejectedQty ?? '-'} · 잔량 ${row.remaining})이 감지되어 자동 종결을 차단하고 불명(unknown)을 유지합니다.`,
    };
  }

  const candidateRej =
    typeof row.rejectedQty === 'number' &&
    Number.isSafeInteger(row.rejectedQty) &&
    row.rejectedQty > 0
      ? row.rejectedQty
      : local.rejectedQty !== undefined && Number.isSafeInteger(local.rejectedQty) && local.rejectedQty > 0
        ? local.rejectedQty
        : undefined;
  const candidateCancel =
    typeof row.confirmedCancelQty === 'number' &&
    Number.isSafeInteger(row.confirmedCancelQty) &&
    row.confirmedCancelQty >= 0
      ? row.confirmedCancelQty
      : local.confirmedCancelQty;
  const validConfirmedCancelQty =
    candidateCancel !== undefined &&
    row.filled + candidateCancel + (candidateRej ?? 0) + row.remaining === local.qty
      ? candidateCancel
      : undefined;
  const validRejectedQty =
    candidateRej !== undefined &&
    row.filled + (validConfirmedCancelQty ?? 0) + candidateRej + row.remaining === local.qty
      ? candidateRej
      : undefined;

  let status: PaperOrder['status'];
  let message = 'KIS 주문 조회와 대조했습니다.';
  if (row.filled === local.qty) {
    status = 'filled';
  } else if (row.remaining === 0) {
    if (hasConfirmedRejection(local.qty, row)) {
      status = 'rejected';
      message =
        row.filled > 0
          ? `KIS 부분체결(${row.filled}주) 후 잔량(${row.rejectedQty}주) 거부 확인되어 거부 종결했습니다.`
          : `KIS 주문 거부 수량(${row.rejectedQty}주)이 확인되어 거부 종결했습니다.`;
    } else if (hasConfirmedCancellation(local.qty, row)) {
      status = 'cancelled';
    } else {
      status = 'unknown';
      message = 'KIS 잔량이 0이나 취소 확인 근거가 없어 재대조 대기(불명) 상태를 유지합니다.';
    }
  } else if (row.filled > 0) {
    status = 'partial';
  } else {
    status = 'accepted';
  }

  const { fillAmount: _prevFa, confirmedCancelQty: _prevCc, rejectedQty: _prevRj, ...base } = local;
  return {
    ...base,
    brokerId: row.brokerId,
    organization: row.organization,
    filled: row.filled,
    remaining: row.remaining,
    ...(validFillAmount !== undefined ? { fillAmount: validFillAmount } : {}),
    ...(validConfirmedCancelQty !== undefined ? { confirmedCancelQty: validConfirmedCancelQty } : {}),
    ...(validRejectedQty !== undefined ? { rejectedQty: validRejectedQty } : {}),
    status,
    message,
  };
};
const evidence = (tradeDate: string, orders: BrokerOrder[], connection: ConnectionState): PaperEvidence => ({ observedAt: new Date().toISOString(), tradeDate, orders,
  balance: { cash: connection.balance!.cash, totalEquity: connection.balance!.totalEquity, positions: connection.balance!.positions.map(({ code, qty }) => ({ code, qty })) } });

/** 주문 전송 전 KIS 사전 조회 단계 식별자. */
export type PaperPreflightStage = 'balance' | 'quote' | 'buying-power' | 'orderbook';

const preflightErrorStage = new WeakMap<object, PaperPreflightStage>();

/**
 * 주문 사전 조회 단계에서 발생한 예외에 단계 식별자를 비파괴적으로 기록한다.
 */
async function runPreflightStep<T>(stage: PaperPreflightStage, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error && typeof error === 'object') {
      preflightErrorStage.set(error, stage);
    }
    throw error;
  }
}

/**
 * 예외에 기록된 주문 사전 조회 단계 식별자를 조회한다.
 */
export function readPaperPreflightStage(error: unknown): PaperPreflightStage | undefined {
  return error && typeof error === 'object' ? preflightErrorStage.get(error) : undefined;
}

/** 서버 내부 `PaperAutopilot` 감독자만 주입할 수 있는 위조 불가 실행 토큰. */
export const AUTOPILOT_SUBMIT_CAPABILITY = Symbol('PaperAutopilotSubmitCapability');

/**
 * 자율 운용 주문 신호가 가격 회복·포지션 세대 전환·보유 청산 등 정상 상태 변화로 취소되었음을 나타내는 예외.
 * 브로커 전송 전에 안전 중단(`KisNotSent`)하되, 로컬 미전송 백오프·쿨다운(`recordAutopilotLocalUnsentBackoffInTx`)을 부과하지 않는다.
 */
export class AutopilotSignalInvalidatedNotSent extends KisNotSent {}

/** `PaperBroker.submit` 각 검증 단계에서 `checkSignal` 콜백으로 전달되는 최신 시세·단계 컨텍스트. */
export interface AutopilotSignalCheckContext {
  readonly stage: 'pre' | 'pre_reserve' | 'after_quote' | 'reserve' | 'dispatch';
  readonly latestBrokerQuote?: KisQuote;
  readonly markSignalInvalidatedWithoutPenalty: () => void;
}

/** 매수 호가창(`orderbook`) 조회 직전 사전 시세 만료 검사에서 KIS 페이싱 대기 외에 가산하는 보수적 예상 HTTP RTT 여유(ms). */
export const BUY_ORDERBOOK_RTT_MARGIN_MS = 1_500;

/** `service.ts` `executeEntrySignal`에서 1차 `quote -> orderbook` 조회 직후 시세 만료 임박으로 쌍 갱신을 수행하는 안전 여유(ms). */
export const BUY_ENTRY_QUOTE_PAIR_REFRESH_MARGIN_MS = 1_500;

/**
 * 구매력 프리페치 재사용 판정 전용 당일 매수 체결 확정 스냅샷.
 * 추정 체결액(`claim.reservedAmount`, 지정가×수량, 평균체결가×수량)에 의존하는 체결 주문이 1건이라도 존재하면
 * 스냅샷을 생성하지 않고 `null`을 반환해 실시간 `kis.buyingPower` 폴백을 강제한다.
 */
export interface TodayFilledBuySnapshot {
  /** 확정 `fillAmount` 기준 당일 매수 체결 누적액(체결 0건이면 `0`). */
  readonly totalAmount: number;
  /** 정렬된 주문별 정규화 체결 지문(`canonicalKey:code:filled:fillAmount`를 `;`로 결합, 체결 0건이면 `""`). */
  readonly fingerprint: string;
}

/**
 * `service.ts` 매수 계획(`planAutopilotBuyOrder`) 단계에서 선행 조회한 KIS 매수 가능 수량·현금(`VTTC8908R`) 스냅샷.
 * `PaperBroker.submit` 내부 `refreshInsideQueue(true)` 이후 추가 잔고 재조회 미발생(`postOrderBalanceRefetched === false`),
 * 확정 D+2 정산현금(`settlement`) 출처 유지, 가용현금·원천 현금·미체결 매수 예약금·확정 매수 체결 누적액 및 주문별 지문 불변,
 * 동일 종목, 보수적 조회 단가(`queriedPrice >= requiredUnitPrice`), 응답 수신 직후 기준 단기 TTL(`<= MAX_BUY_QUOTE_AGE_MS`),
 * 미해결 로컬 주문 0건을 모두 충족할 때만 중복 REST 호출을 생략하며, 1건이라도 미충족 시 실시간 `kis.buyingPower`로 즉시 폴백한다.
 */
export interface AutopilotPrefetchedBuyingPower {
  /** 조회 대상 종목코드. */
  readonly code: string;
  /** `kis.buyingPower(code, price)` 호출 시 전달한 기준 주문단가(원). */
  readonly queriedPrice: number;
  /** KIS 응답 `nrcvb_buy_qty` (미수 없는 매수 가능 수량). */
  readonly qty: number;
  /** KIS 응답 `Math.min(nrcvb_buy_amt, ord_psbl_cash)` (미수 없는 매수 가능 현금). */
  readonly cash: number;
  /** `kis.buyingPower` 응답 수신 직후 캡처한 시각(epoch ms, `kis.currentTimeMs()` 기준). */
  readonly observedAtMs: number;
  /** 프리페치 시점 로컬 잔고의 자율 가용현금(`resolveAutopilotTradableCash(balance)`). */
  readonly snapshotTradableCash: number;
  /** 프리페치 시점 자율 가용현금 출처(`'settlement'` 확정 시에만 재사용 허용). */
  readonly snapshotTradableCashSource: 'settlement';
  /** 프리페치 시점 `balance.cash`(`dnca_tot_amt`) 유한 원천값(필수). */
  readonly snapshotBalanceCash: number;
  /** 프리페치 시점 `balance.settlementCash`(`prvs_rcdl_excc_amt`) 유한 확정 원천값(필수). */
  readonly snapshotSettlementCash: number;
  /** 프리페치 시점 계좌 전체 미체결 매수 예약금 합계(원). */
  readonly snapshotOpenBuyReserve: number;
  /** 프리페치 시점 확정 `fillAmount` 기반 당일 매수 체결 누적액(원, 필수). */
  readonly snapshotFilledBuyAmount: number;
  /** 프리페치 시점 정렬된 주문별 정규화 매수 체결 지문(필수). */
  readonly snapshotFilledBuyFingerprint: string;
}

/**
 * 당일(`dayCompact`) 브로커 주문 스냅샷과 로컬 주문으로부터 확정 `fillAmount` 전용 매수 체결 스냅샷(총액 + 주문별 지문)을 산출한다.
 * - 당일 브로커 주문 스냅샷이 미관측(`brokerOrders === undefined`)이거나, 수량 손상(`quantityInconsistent`)·0원 금액 모순 매수 주문이 있거나,
 *   로컬·브로커 간 체결 수량·확정 금액이 수렴하지 않았거나,
 *   확정 `fillAmount` 없이 추정액(`claim.reservedAmount`, 지정가×수량, 평균가×수량)에 의존하는 체결 매수(`filled > 0`)가 1건이라도 있으면
 *   즉시 `null`(Fail-Closed)을 반환해 프리페치 재사용에서 제외한다.
 */
export function computeTodayFilledBuyAmountSnapshot(params: {
  readonly dayCompact: string;
  readonly brokerOrders: readonly BrokerOrder[] | undefined;
  readonly localOrders: readonly PaperOrder[];
  readonly claimsByReq?: ReadonlyMap<string, { readonly reservedAmount: number }>;
}): TodayFilledBuySnapshot | null {
  const { dayCompact, brokerOrders, localOrders } = params;
  if (!brokerOrders) return null;
  const todayBrokerOrders = brokerOrders.filter((row) => row.date === dayCompact);
  const todayLocalOrders = localOrders.filter((o) => !o.notSent && o.tradeDate === dayCompact);

  for (const row of todayBrokerOrders) {
    if (row.side !== 'buy') continue;
    if (row.quantityInconsistent === true || row.fillAmountProvidedZero === true) {
      return null;
    }
    if (!Number.isSafeInteger(row.filled) || row.filled < 0) {
      return null;
    }
    if (row.filled === 0) {
      if (row.fillAmount !== undefined && row.fillAmount !== 0) {
        return null;
      }
      continue;
    }
    if (
      typeof row.fillAmount !== 'number' ||
      !Number.isSafeInteger(row.fillAmount) ||
      row.fillAmount <= 0
    ) {
      return null;
    }
  }

  const localLinkedByComposite = resolveLocalLinkedBrokerOrderMap(
    todayLocalOrders,
    todayBrokerOrders,
  );
  const linkedBrokerRowsByReq = new Map<string, BrokerOrder[]>();
  for (const row of todayBrokerOrders) {
    const linked = localLinkedByComposite.get(brokerOrderCompositeKey(row));
    if (!linked) continue;
    const list = linkedBrokerRowsByReq.get(linked.requestId) ?? [];
    list.push(row);
    linkedBrokerRowsByReq.set(linked.requestId, list);
  }

  const entries: string[] = [];
  let totalAmount = 0;

  for (const row of todayBrokerOrders) {
    if (row.side !== 'buy' || row.filled <= 0) continue;
    const confirmedAmt = row.fillAmount!;
    const compKey = brokerOrderCompositeKey(row);
    const linked = localLinkedByComposite.get(compKey);
    const canonicalKey = linked ? `req:${linked.requestId}|brk:${compKey}` : `brk:${compKey}`;
    entries.push(`${canonicalKey}:${row.code}:${row.filled}:${confirmedAmt}`);
    totalAmount += confirmedAmt;
    if (!Number.isSafeInteger(totalAmount)) {
      return null;
    }
  }

  for (const o of todayLocalOrders) {
    if (o.side !== 'buy') continue;
    if (o.status === 'unknown' || !Number.isSafeInteger(o.filled) || o.filled < 0) {
      return null;
    }
    const linkedRows = linkedBrokerRowsByReq.get(o.requestId);
    if (linkedRows && linkedRows.length > 0) {
      const linkedFilled = linkedRows.reduce((sum, r) => sum + r.filled, 0);
      const linkedAmt = linkedRows.reduce((sum, r) => sum + (r.fillAmount ?? 0), 0);
      if (o.filled !== linkedFilled) {
        return null;
      }
      if (o.filled === 0) {
        if (o.fillAmount !== undefined && o.fillAmount !== 0) {
          return null;
        }
        continue;
      }
      if (
        typeof o.fillAmount !== 'number' ||
        !Number.isSafeInteger(o.fillAmount) ||
        o.fillAmount <= 0 ||
        o.fillAmount !== linkedAmt
      ) {
        return null;
      }
      continue;
    }
    if (o.filled === 0) {
      if (o.fillAmount !== undefined && o.fillAmount !== 0) {
        return null;
      }
      continue;
    }
    if (
      typeof o.fillAmount !== 'number' ||
      !Number.isSafeInteger(o.fillAmount) ||
      o.fillAmount <= 0
    ) {
      return null;
    }
    entries.push(`req:${o.requestId}:${o.code}:${o.filled}:${o.fillAmount}`);
    totalAmount += o.fillAmount;
    if (!Number.isSafeInteger(totalAmount)) {
      return null;
    }
  }

  entries.sort();
  return {
    totalAmount,
    fingerprint: entries.join(';'),
  };
}

/**
 * `executeEntrySignal`에서 1차 `quote -> orderbook` 조회 직후 `planAutopilotBuyOrder` 호출 전
 * `quote -> orderbook` 쌍을 1회 갱신해야 하는지 판정한다.
 * - `quote` 경과가 `MAX_BUY_QUOTE_AGE_MS`(8초)에 근접(`+ BUY_ENTRY_QUOTE_PAIR_REFRESH_MARGIN_MS` 또는 `+ minimumRequestWaitMs`)·초과했거나,
 * - `orderbook` 경과가 `MAX_ORDERBOOK_AGE_MS`(2초)를 초과한 경우 `true`를 반환한다.
 *
 * @param params 시세·호가창 수신 시각 및 현재 시각·페이싱 대기 시간
 * @returns 쌍 갱신이 필요하면 `true`
 */
export function shouldRefreshEntryQuoteOrderbookPair(params: {
  readonly quote: Pick<KisQuote, 'receivedAt'>;
  readonly orderbook: Pick<KisOrderbook, 'observedAt'>;
  readonly nowMs: number;
  readonly minimumRequestWaitMs: number;
}): boolean {
  const quoteAgeMs = params.nowMs - Date.parse(params.quote.receivedAt);
  if (!Number.isFinite(quoteAgeMs) || quoteAgeMs < -500) {
    return true;
  }
  const waitMs =
    Number.isFinite(params.minimumRequestWaitMs) && params.minimumRequestWaitMs > 0
      ? params.minimumRequestWaitMs
      : 0;
  if (
    quoteAgeMs > MAX_BUY_QUOTE_AGE_MS ||
    quoteAgeMs + Math.max(BUY_ENTRY_QUOTE_PAIR_REFRESH_MARGIN_MS, waitMs) > MAX_BUY_QUOTE_AGE_MS
  ) {
    return true;
  }
  const bookAgeMs = params.nowMs - Date.parse(params.orderbook.observedAt);
  if (!Number.isFinite(bookAgeMs) || bookAgeMs < -500 || bookAgeMs > MAX_ORDERBOOK_AGE_MS) {
    return true;
  }
  return false;
}

/**
 * `PaperBroker.submit`에서 계획 단계의 `prefetchedBuyingPower`를 중복 REST 호출 없이 재사용할 수 있는지 판정한다.
 * `refreshInsideQueue(true)` 이후 추가 잔고 재조회 미발생(`!postOrderBalanceRefetched`), 확정 `settlement` 출처 유지(`dnca_fallback` 전면 차단),
 * 가용현금·원천 현금·미체결 매수 예약금·확정 매수 체결 스냅샷(총액 및 주문별 지문) 불변, 동일 종목, 보수적 단가(`queriedPrice >= requiredUnitPrice`),
 * 응답 수신 시각 기준 단기 TTL(`<= MAX_BUY_QUOTE_AGE_MS`), 미해결 로컬 주문(`unknown`/`sending`) 0건 중 1건이라도 위반하면 `false`를 반환해
 * 브로커 직전 실시간 `kis.buyingPower` 폴백을 강제한다.
 *
 * @param params 프리페치 스냅샷 및 최신 대조 잔고·예약금·확정 체결 스냅샷·주문 조건
 * @returns 안전하게 재사용 가능하면 `true`
 */
export function canReusePrefetchedBuyingPower(params: {
  readonly prefetched: AutopilotPrefetchedBuyingPower | undefined;
  readonly code: string;
  readonly requiredUnitPrice: number;
  readonly orderQty: number;
  readonly orderAmount: number;
  readonly nowMs: number;
  readonly refreshedBalance: ConnectionState['balance'];
  readonly postOrderBalanceRefetched: boolean;
  readonly refreshedOpenBuyReserve: number;
  readonly refreshedFilledBuySnapshot: TodayFilledBuySnapshot | null;
  readonly hasUnresolvedLocalOrder: boolean;
}): params is typeof params & { readonly prefetched: AutopilotPrefetchedBuyingPower } {
  const {
    prefetched,
    code,
    requiredUnitPrice,
    orderQty,
    orderAmount,
    nowMs,
    refreshedBalance,
    postOrderBalanceRefetched,
    refreshedOpenBuyReserve,
    refreshedFilledBuySnapshot,
    hasUnresolvedLocalOrder,
  } = params;
  if (!prefetched || !refreshedBalance || hasUnresolvedLocalOrder || postOrderBalanceRefetched) {
    return false;
  }
  if (
    !Number.isSafeInteger(orderQty) ||
    orderQty <= 0 ||
    !Number.isSafeInteger(orderAmount) ||
    orderAmount <= 0
  ) {
    return false;
  }
  if (prefetched.code !== code) return false;
  if (
    !Number.isSafeInteger(prefetched.queriedPrice) ||
    prefetched.queriedPrice <= 0 ||
    !Number.isSafeInteger(requiredUnitPrice) ||
    requiredUnitPrice <= 0 ||
    prefetched.queriedPrice < requiredUnitPrice
  ) {
    return false;
  }
  if (
    !Number.isSafeInteger(prefetched.qty) ||
    prefetched.qty < 0 ||
    !Number.isFinite(prefetched.cash) ||
    prefetched.cash < 0
  ) {
    return false;
  }
  const ageMs = nowMs - prefetched.observedAtMs;
  if (!Number.isFinite(ageMs) || ageMs < -500 || ageMs > MAX_BUY_QUOTE_AGE_MS) {
    return false;
  }
  const refreshedTradableCash = resolveAutopilotTradableCash(refreshedBalance);
  const refreshedTradableCashSource = resolveAutopilotTradableCashSource(refreshedBalance);
  if (
    prefetched.snapshotTradableCashSource !== 'settlement' ||
    refreshedTradableCashSource !== 'settlement'
  ) {
    return false;
  }
  if (
    typeof prefetched.snapshotSettlementCash !== 'number' ||
    !Number.isFinite(prefetched.snapshotSettlementCash) ||
    typeof refreshedBalance.settlementCash !== 'number' ||
    !Number.isFinite(refreshedBalance.settlementCash) ||
    refreshedBalance.settlementCash !== prefetched.snapshotSettlementCash
  ) {
    return false;
  }
  if (
    typeof prefetched.snapshotBalanceCash !== 'number' ||
    !Number.isFinite(prefetched.snapshotBalanceCash) ||
    !Number.isFinite(refreshedBalance.cash) ||
    refreshedBalance.cash !== prefetched.snapshotBalanceCash
  ) {
    return false;
  }
  if (
    !Number.isFinite(prefetched.snapshotTradableCash) ||
    refreshedTradableCash !== prefetched.snapshotTradableCash
  ) {
    return false;
  }
  if (
    !Number.isSafeInteger(prefetched.snapshotOpenBuyReserve) ||
    prefetched.snapshotOpenBuyReserve < 0 ||
    refreshedOpenBuyReserve !== prefetched.snapshotOpenBuyReserve
  ) {
    return false;
  }
  if (
    refreshedFilledBuySnapshot === null ||
    !Number.isSafeInteger(refreshedFilledBuySnapshot.totalAmount) ||
    refreshedFilledBuySnapshot.totalAmount < 0 ||
    typeof refreshedFilledBuySnapshot.fingerprint !== 'string' ||
    typeof prefetched.snapshotFilledBuyAmount !== 'number' ||
    !Number.isSafeInteger(prefetched.snapshotFilledBuyAmount) ||
    prefetched.snapshotFilledBuyAmount < 0 ||
    typeof prefetched.snapshotFilledBuyFingerprint !== 'string' ||
    (prefetched.snapshotFilledBuyAmount === 0) !== (prefetched.snapshotFilledBuyFingerprint === '') ||
    (refreshedFilledBuySnapshot.totalAmount === 0) !== (refreshedFilledBuySnapshot.fingerprint === '') ||
    refreshedFilledBuySnapshot.totalAmount !== prefetched.snapshotFilledBuyAmount ||
    refreshedFilledBuySnapshot.fingerprint !== prefetched.snapshotFilledBuyFingerprint
  ) {
    return false;
  }
  // 조회 단가가 현재 필요 단가보다 더 높았던 경우(보수적 상단 조회), 프리페치 한도 이내일 때만 생략하고
  // 초과 시에는 오거절 방지를 위해 현재 필요 단가 기준 실시간 buyingPower 조회로 폴백한다.
  if (
    prefetched.queriedPrice > requiredUnitPrice &&
    (orderQty > prefetched.qty || orderAmount > prefetched.cash)
  ) {
    return false;
  }
  return true;
}

export interface AutopilotSubmitContext {
  readonly capability: typeof AUTOPILOT_SUBMIT_CAPABILITY;
  readonly account: string;
  readonly day: string;
  readonly signalKey: string;
  readonly intent: PaperAutopilotOrderIntent;
  readonly assetKind: 'stock' | 'etf';
  readonly policy: PaperAutopilotPolicy;
  readonly expectedPolicyRevision: number;
  readonly managedSellCap?: number;
  readonly baselineSellFills?: Readonly<Record<string, number>>;
  /**
   * 1주 단가가 `effectiveMaxOrder`를 초과하여 분할 매도가 불가능한 보유 포지션 청산 매도(`side === 'sell' && qty === 1`)에 한해
   * 1회 주문 상한 교착 해소를 요청하는 명시적 opt-in 플래그(`=== true`일 때만 허용, `undefined` 또는 `false`면 한도 초과 거부).
   * 매수·다수량·비청산 주문에는 절대 허용되지 않으며 런타임에서 이중 검증된다.
   */
  readonly singleShareLiquidationOverride?: boolean;
  readonly exchangeNotice?: ExchangeNotice;
  /** `service.ts`에서 선행 조회한 매수 시세(`MAX_BUY_QUOTE_AGE_MS` 유효 수명 이내일 때 불필요한 중복 시세 재조회 방지용). */
  readonly prefetchedQuote?: KisQuote;
  /** `service.ts` 계획 단계에서 선행 조회한 조건부 매수 가능 수량·현금 스냅샷(불변·단가·TTL 전 조건 일치 시에만 재사용). */
  readonly prefetchedBuyingPower?: AutopilotPrefetchedBuyingPower;
  /** 8초 `prefetchedQuote` 재사용 창 내 실시간 WS(`H0STCNT0` `TRHT_YN='Y'`) 거래정지·VI 감지 콜백(`#453 MN-2`). */
  readonly isRealtimeHalted?: () => boolean;
  readonly bestAsk1?: number;
  readonly bestBid1?: number;
  readonly bestMidPrice?: number;
  readonly exposureRoom?: number;
  readonly entryTriggerPrice?: number;
  readonly breakoutOnly?: boolean;
  readonly candidateLastClose?: number;
  readonly stopPrice?: number;
  readonly expectedPositionGeneration?: number;
  readonly signalPriceObsSeq?: number;
  /** 브로커 재검증 시 확정된 보호매도 평가 단가·출처·적용 한도·1주 예외 적용 여부를 호출자에 동기 전달한다. */
  readonly onProtectiveValuationResolved?: (audit: ResolvedProtectiveMarketSellAudit) => void;
  readonly onRiskHalted?: () => void;
  readonly onUnknownOrder?: () => void;
  readonly onLossLatched?: () => void;
  readonly onLeaseLost?: (reason: string) => void;
}

export class PaperBroker {
  private realtimeGuard?: (code: string) => () => void;
  private realtimeNow?: () => number;
  private autopilotBalanceObserver?: (
    connection: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
    rangeMeta?: AutopilotRangeReconcileMeta,
    contradictedCodes?: ReadonlySet<string>,
    options?: { preserveAutopilotPrices?: boolean },
  ) => void;
  private autopilotContradictionObserver?: (local: PaperOrder, row: BrokerOrder) => void;
  private autopilotForeignOrderObserver?: (
    record: ForeignOrderRecord,
    relocked: boolean,
    promotedFromPending?: boolean,
  ) => void;
  private autopilotIsArmedGetter?: () => boolean;
  private autopilotProtectiveOnlyGetter?: () => boolean;
  private notifier?: P0AlertNotifier;
  private latestDayBrokerOrders: { day: string; rows: BrokerOrder[] } | null = null;
  private lastContradictionByRequest = new Map<string, string>();
  private lastExternalInconsistentSig: string | null = null;
  private envNotice?: ExchangeNotice;
  private debugReconcileStepHook?: (
    stage:
      | 'after_paper_orders'
      | 'after_broker_executions'
      | 'after_position_owners'
      | 'after_autopilot_positions',
  ) => void;
  /** 테스트 전용: 단일 대조 트랜잭션 중간 단계에서 결정론적 예외를 주입해 전체 롤백을 검증한다. */
  setDebugReconcileStepHookForTest(
    hook?: (
      stage:
        | 'after_paper_orders'
        | 'after_broker_executions'
        | 'after_position_owners'
        | 'after_autopilot_positions',
    ) => void,
  ) {
    this.debugReconcileStepHook = hook;
  }
  private ledgerAccountFingerprint(): string {
    return this.kis.configured() ? this.kis.accountFingerprint() : 'local-paper';
  }
  /**
   * `/api/state` 노출용 계좌 신규 매수 Fail-Closed 잠금 상태 요약을 반환한다.
   */
  executionBuyHaltSnapshot(): ExecutionBuyHaltSummary {
    const info = this.store.executionContradictionBuyHalt(this.ledgerAccountFingerprint());
    if (!info || !info.locked) {
      return {
        locked: false,
        reason: null,
        tradeDate: null,
        brokerId: null,
        requestId: null,
        lockedAt: null,
      };
    }
    return {
      locked: true,
      reason: info.reason || null,
      tradeDate: /^\d{8}$/.test(info.tradeDate) ? info.tradeDate : null,
      brokerId: info.brokerId || null,
      requestId: info.requestId,
      lockedAt: info.lockedAt || null,
    };
  }
  /**
   * 운영자 확인 사유와 함께 체결 원장 모순 신규 매수 잠금을 수동 해제하고 `paper_audit`에 영구 기록한다(멱등).
   */
  clearExecutionBuyHalt(rawInput: unknown): Promise<{
    cleared: boolean;
    alreadyUnlocked: boolean;
    executionBuyHalt: ExecutionBuyHaltSummary;
  }> {
    const parsed: ClearExecutionBuyHaltInput = clearExecutionBuyHaltInput.parse(rawInput);
    return this.enqueue(async () => {
      const accountFingerprint = this.ledgerAccountFingerprint();
      const nowIso = new Date().toISOString();
      const sanitizedClearReason = this.kis.redactSensitive(parsed.reason);
      const clearedResult = this.store.runInImmediateTx(() => {
        const res = this.store.clearExecutionContradictionBuyHaltInTx({
          accountFingerprint,
          nowIso,
        });
        if (res.cleared) {
          const auditRequestId =
            res.prior?.requestId ?? parsed.requestId ?? `buy-halt:${accountFingerprint}`;
          const linkedOrder = res.prior?.requestId
            ? this.store.findPaperOrder(res.prior.requestId)
            : undefined;
          const preservedStatus: PaperOrder['status'] = linkedOrder?.status ?? 'accepted';
          this.store.appendPaperAudit({
            requestId: auditRequestId,
            actor: 'local-user',
            action: 'buy-halt-clear',
            before: linkedOrder?.status ?? null,
            after: preservedStatus,
            recovery: {
              evidenceId: 'execution-buy-halt-clear',
              brokerId: res.prior?.brokerId || '0',
              organization: '0',
              reason: sanitizedClearReason,
            },
          });
          this.store.update((state) =>
            record(
              state,
              '체결 원장 모순 신규 매수 잠금 해제',
              `운영자 확인(${sanitizedClearReason})으로 체결 원장 모순 신규 매수 차단을 해제했습니다.`,
              'warning',
              {
                environment: 'kis-paper',
                target: 'paper',
                ...(linkedOrder ? { requestId: linkedOrder.requestId } : {}),
              },
            ),
          );
        }
        return res;
      });
      if (clearedResult.cleared) {
        this.lastContradictionByRequest.clear();
      }
      return {
        cleared: clearedResult.cleared,
        alreadyUnlocked: !clearedResult.cleared,
        executionBuyHalt: this.executionBuyHaltSnapshot(),
      };
    });
  }
  setRealtimeGuard(guard: (code: string) => () => void, now?: () => number) {
    this.realtimeGuard = guard;
    this.realtimeNow = now;
  }
  setAutopilotBalanceObserver(
    observer?: (
      connection: ConnectionState,
      brokerOrders?: readonly BrokerOrder[],
      rangeMeta?: AutopilotRangeReconcileMeta,
      contradictedCodes?: ReadonlySet<string>,
      options?: { preserveAutopilotPrices?: boolean },
    ) => void,
  ) {
    this.autopilotBalanceObserver = observer;
  }
  setAutopilotContradictionObserver(observer?: (local: PaperOrder, row: BrokerOrder) => void) {
    this.autopilotContradictionObserver = observer;
  }
  setAutopilotForeignOrderObserver(
    observer?: (
      record: ForeignOrderRecord,
      relocked: boolean,
      promotedFromPending?: boolean,
    ) => void,
  ) {
    this.autopilotForeignOrderObserver = observer;
  }
  setAutopilotIsArmedGetter(getter?: () => boolean) {
    this.autopilotIsArmedGetter = getter;
  }
  setAutopilotProtectiveOnlyGetter(getter?: () => boolean) {
    this.autopilotProtectiveOnlyGetter = getter;
  }
  setNotifier(notifier?: P0AlertNotifier) {
    this.notifier = notifier;
  }
  /**
   * `/api/state` 노출용 외부 주문(`foreign_orders`) 요약 목록, 미확인 스냅샷 지문, 매수 차단 여부를 반환한다.
   */
  foreignOrdersSnapshot(): {
    foreignOrders: ForeignOrderSummary[];
    foreignOrdersDigest: string;
    foreignOrderBuyBlocked: boolean;
  } {
    const fp = this.ledgerAccountFingerprint();
    const redactFn = (text: string) => this.kis.redactSensitive(text);
    const rows = this.store
      .foreignOrders(fp, { limit: 200 })
      .map(({ body: _b, priorDateVerifiedOn: _pv, ...summary }) => ({
        ...summary,
        name: summary.name ? redactFn(summary.name) : summary.name,
        acknowledgedReason: summary.acknowledgedReason
          ? redactFn(summary.acknowledgedReason)
          : summary.acknowledgedReason,
      }));
    return {
      foreignOrders: rows,
      foreignOrdersDigest: this.store.foreignOrdersDigest(fp),
      foreignOrderBuyBlocked: this.store.hasUnacknowledgedForeignOrders(fp),
    };
  }
  /**
   * 최신 관측된 당일 브로커 주문(미관측 시 `foreign_orders` 원장)을 기준으로 지정 종목의 미체결 외부 매도 잔량 합계를 반환한다.
   */
  openExternalSellQty(code: string, dayCompact = this.kis.currentKstDate()): number {
    if (this.latestDayBrokerOrders && this.latestDayBrokerOrders.day === dayCompact) {
      return computeOpenExternalSellQty(
        code,
        this.latestDayBrokerOrders.rows,
        this.store.paperOrdersAll(),
      );
    }
    return this.store.openForeignSellQty(this.ledgerAccountFingerprint(), dayCompact, code);
  }
  /**
   * 지정 거래일(`dayCompact`)에 마지막으로 대조·확정된 당일 브로커 주문 목록을 읽기 전용으로 반환한다.
   * 당일 관측 이력이 없으면 `undefined`를 반환해 호출자가 Fail-Closed 폴백하도록 한다.
   */
  peekLatestDayBrokerOrders(
    dayCompact = this.kis.currentKstDate(),
  ): readonly BrokerOrder[] | undefined {
    if (this.latestDayBrokerOrders && this.latestDayBrokerOrders.day === dayCompact) {
      return this.latestDayBrokerOrders.rows;
    }
    return undefined;
  }
  /**
   * `POST /api/kis/foreign-orders/acknowledge`:
   * 개별 외부 주문 ID 목록(`ids`), 미확인 스냅샷 지문(`snapshotDigest`), 확인 사유(`reason`)를 검증하여
   * 개별 확인 해제를 수행하고 `paper_audit`에 영구 기록한다(멱등 지원 · 지문 불일치 시 409).
   */
  acknowledgeForeignOrders(rawInput: unknown): Promise<{
    acknowledged: boolean;
    alreadyAcknowledged: boolean;
    acknowledgedIds: string[];
    alreadyAcknowledgedIds: string[];
    foreignOrders: ForeignOrderSummary[];
    foreignOrdersDigest: string;
    foreignOrderBuyBlocked: boolean;
  }> {
    const parsed: AcknowledgeForeignOrdersInput = acknowledgeForeignOrdersInput.parse(rawInput);
    return this.enqueue(async () => {
      const accountFingerprint = this.ledgerAccountFingerprint();
      const nowIso = new Date().toISOString();
      const uniqueRequestedIds = [...new Set(parsed.ids.map((id) => id.trim()))];
      const sanitizedReason = this.kis.redactSensitive(parsed.reason);

      const txRes = this.store.runInImmediateTx(() => {
        const ack = this.store.acknowledgeForeignOrdersInTx({
          accountFingerprint,
          ids: uniqueRequestedIds,
          snapshotDigest: parsed.snapshotDigest,
          reason: sanitizedReason,
          nowIso,
        });
        if (ack.acknowledgedIds.length > 0) {
          const newlyAckSet = new Set(ack.acknowledgedIds);
          for (const rec of ack.updatedRecords) {
            if (!newlyAckSet.has(rec.id)) continue;
            const afterStatus: PaperOrder['status'] =
              rec.cumFilledQty >= rec.qty && rec.qty > 0
                ? 'filled'
                : rec.cumFilledQty > 0
                  ? 'partial'
                  : 'accepted';
            const prevStatus = ack.previousStatusById[rec.id] ?? 'unacknowledged';
            this.store.appendPaperAudit({
              requestId: rec.id,
              actor: 'local-user',
              action: 'foreign-order-acknowledge',
              before:
                prevStatus === 'unacknowledged' ||
                prevStatus === 'pending_match' ||
                prevStatus === 'acknowledged'
                  ? prevStatus
                  : 'unacknowledged',
              after: afterStatus,
              recovery: {
                evidenceId: parsed.snapshotDigest,
                brokerId: rec.brokerId || '0',
                organization: rec.organization || '0',
                reason: sanitizedReason,
              },
              foreignAcknowledge: {
                ids: uniqueRequestedIds,
                acknowledgedIds: ack.acknowledgedIds,
                snapshotDigest: parsed.snapshotDigest,
                reason: sanitizedReason,
              },
            });
          }
          this.store.update((state) =>
            record(
              state,
              '외부 주문 개별 확인 해제',
              `운영자 확인(${sanitizedReason})으로 외부 주문 ${ack.acknowledgedIds.length}건의 매수 차단을 확인 처리했습니다.`,
              'warning',
              { environment: 'kis-paper', target: 'paper' },
            ),
          );
        }
        return ack;
      });

      return {
        acknowledged: txRes.acknowledgedIds.length > 0,
        alreadyAcknowledged: txRes.acknowledgedIds.length === 0,
        acknowledgedIds: txRes.acknowledgedIds,
        alreadyAcknowledgedIds: txRes.alreadyAcknowledgedIds,
        ...this.foreignOrdersSnapshot(),
      };
    });
  }
  setEnvExchangeNotice(notice?: ExchangeNotice) { this.envNotice = notice; }
  isDedicatedRun(): boolean {
    return Boolean(this.approval || this.contract);
  }
  private pinnedApprovalNotice(): ExchangeNotice | undefined {
    return this.approval?.policy?.exchangeNotice;
  }
  pinnedRunNotice(): ExchangeNotice | undefined {
    if (this.approval) return this.pinnedApprovalNotice();
    if (this.contract) return this.contract.policy?.exchangeNotice;
    return undefined;
  }
  private currentRuntimeEnvNotice(): ExchangeNotice | undefined {
    if (process.env.KRX_EXCHANGE_NOTICE !== undefined) {
      return configuredExchangeNotice();
    }
    return this.envNotice;
  }
  private assertApprovalNoticeConsistent() {
    if (!this.approval) return;
    const pinned = this.pinnedApprovalNotice();
    const origin: ExchangeNoticeOrigin | undefined = pinned
      ? (this.approval.exchangeNoticeOrigin ?? 'policy')
      : undefined;
    if (origin === 'policy') {
      return;
    }
    let runtimeEnvNotice: ExchangeNotice | undefined;
    try {
      runtimeEnvNotice = this.currentRuntimeEnvNotice();
    } catch {
      throw new KisNotSent('현재 실행 환경의 KRX_EXCHANGE_NOTICE 설정이 유효하지 않아 승인 주문을 차단했습니다.');
    }
    if (!runtimeEnvNotice) return;
    if (origin === 'env' && pinned) {
      if (runtimeEnvNotice.date === pinned.date && !sameExchangeNotice(pinned, runtimeEnvNotice)) {
        throw new KisNotSent(
          '승인 고정 당시 특별 개장일 공지와 현재 실행 환경의 공지가 일치하지 않습니다. 새 승인을 고정하세요.',
        );
      }
      return;
    }
    if (runtimeEnvNotice.date === this.approval.date) {
      const builtin = krxSessionNotice(this.approval.date);
      if (!builtin || !sameExchangeNotice(builtin, runtimeEnvNotice)) {
        throw new KisNotSent(
          '승인 고정 당시 없던 특별 개장일 공지가 실행 환경에 설정되어 주문을 차단했습니다. 새 승인을 고정하세요.',
        );
      }
    }
  }
  private assertContractNoticeConsistent() {
    if (!this.contract) return;
    const pinned = this.contract.policy?.exchangeNotice;
    const origin: ExchangeNoticeOrigin | undefined = pinned
      ? (this.contract.exchangeNoticeOrigin ?? 'policy')
      : undefined;
    if (origin !== 'env' || !pinned) {
      return;
    }
    let runtimeEnvNotice: ExchangeNotice | undefined;
    try {
      runtimeEnvNotice = this.currentRuntimeEnvNotice();
    } catch {
      throw new KisNotSent('현재 실행 환경의 KRX_EXCHANGE_NOTICE 설정이 유효하지 않아 전략 주문을 차단했습니다.');
    }
    if (runtimeEnvNotice && runtimeEnvNotice.date === pinned.date && !sameExchangeNotice(pinned, runtimeEnvNotice)) {
      throw new KisNotSent(
        '전략 계약 고정 당시 특별 개장일 공지와 현재 실행 환경의 공지가 일치하지 않습니다. 새 계약을 고정하세요.',
      );
    }
  }
  effectiveNoticeFor(day: string, explicit?: ExchangeNotice): ExchangeNotice | undefined {
    if (this.isDedicatedRun()) {
      return resolveSessionNotice(day, explicit, this.pinnedRunNotice());
    }
    return resolveEffectiveExchangeNotice(day, {
      explicit,
      policyNotice: this.timingPolicy?.exchangeNotice,
      envNotice: this.envNotice,
    });
  }
  morningAccount() { return !this.approval && !this.contract && this.kis.configured() ? this.kis.accountFingerprint() : null; }
  private restoredApproval = false;
  private queue: Promise<unknown> = Promise.resolve();
  private riskOrders: (NonNullable<PaperRiskSnapshot['orders']> & { day: string }) | null = null;
  constructor(private store: Store, private kis: KisClient, private approval?: PaperApproval & { lowerLimitPrice?: number; krxSession?: PaperKrxSession }, private contract?: StrategyContract, private checkInstrument?: () => void, envNotice?: ExchangeNotice) {
    this.envNotice = envNotice;
    if (contract) {
      this.contract = strategyContractSchema.parse(contract);
      if (approval || store.path !== contract.ledgerPath || kis.accountFingerprint() !== contract.accountFingerprint) throw new Error('전략 계약의 승인·원장·계좌 설정이 다릅니다.');
      store.bindStrategyContract(this.contract);
    } else if (store.strategyContract()) throw new Error('원장에 고정된 전략 계약이 필요합니다.');
    if (!approval && store.hasPaperRun()) throw new Error('저장된 1회 승인 설정이 필요합니다. 제한 없이 재시작할 수 없습니다.');
    if (approval) {
      this.approval = 'lowerLimitPrice' in approval ? lowerLimitApprovalSchema.parse(approval) : preparedApprovalSchema.parse(approval);
    }
    if (approval?.ledgerPath && (approval.ledgerPath !== store.path || approval.accountFingerprint !== kis.accountFingerprint())) throw new Error('승인된 전용 원장·계좌가 아닙니다.');
    if (this.approval && store.configurePaperRun(this.approval, this.approval.lowerLimitPrice !== undefined || !!this.approval.policy)) {
      this.restoredApproval = true;
      const order = this.approval.policy && store.findPaperOrder(this.approval.requestId);
      const elapsed = order ? Date.now() - Date.parse(order.createdAt) : -1;
      const remaining = elapsed >= 0 ? this.approval.policy!.observationSeconds * 1000 - elapsed : 0;
      kis.limitRequestsFor(Math.max(0, remaining));
      store.update(state => halt(state, true));
    }
    if (this.timingPolicy) kis.configureTiming(this.timingPolicy);
  }
  strategyBudget() {
    if (!this.contract) return undefined;
    const { maxAttempts, maxTotalAmount } = this.contract;
    return { ...this.store.strategyUsage(), maxAttempts, maxTotalAmount };
  }
  checkStrategyStart(strategy: Strategy) {
    if (!this.contract) throw new Error('저장 전략을 시작하려면 별도 전략 계약이 필요합니다.');
    assertStrategyTerms(this.contract, strategy);
    if (this.store.paperOrders().some(o => o.status === 'unknown' || o.status === 'sending')) throw new Error('응답 불명 또는 전송 중 주문을 먼저 대조하세요.');
    if (this.budgetExhausted()) throw new Error('전략 계약 한도가 소진됐습니다.');
  }
  budgetExhausted() {
    const b = this.strategyBudget();
    return b !== undefined && (b.attempts >= b.maxAttempts || b.amount >= b.maxTotalAmount);
  }
  contractExpired() { return this.contract !== undefined && Date.now() >= Date.parse(this.contract.endsAt); }
  approvalStatus() {
    if (!this.approval) return { active: false };
    const {
      ledgerPath,
      accountFingerprint,
      exchangeNoticeOrigin: _noticeOrigin,
      ...publicTerms
    } = this.approval;
    return { active: true, ...publicTerms };
  }
  /**
   * 당일 KST 기준 모의매매 위험 스냅샷을 읽기 전용(외부 KIS 호출 0건 · DB 쓰기 0건)으로 반환한다.
   * - 기준자산은 설정된 현재 계좌의 1순위 `autopilotLossLatch`, 2순위 `verifiedOpeningBaselineEquity`,
   *   부재하거나 KIS 미설정일 때 3순위 `paperBaselineValue(day)` 순으로 모두 유효 양수(`Number.isFinite(v) && v > 0`)일 때만 채택한다(`#467 Minor-1`).
   */
  riskSnapshot(): PaperRiskSnapshot {
    const day = this.kis.currentKstDate();
    const activeOrders = this.riskOrders?.day === day ? this.riskOrders : null;
    const inconsistent = activeOrders?.inconsistentBrokerOrders;
    let baselineEquity: number | null = null;
    let baselineSource: PaperRiskSnapshot['baselineSource'];
    if (this.kis.configured()) {
      const account = this.kis.accountFingerprint();
      const dayIso = isoDay(day);
      const latchBaseline = this.store.autopilotLossLatch(account, dayIso)?.baselineEquity ?? null;
      if (latchBaseline !== null && Number.isFinite(latchBaseline) && latchBaseline > 0) {
        baselineEquity = latchBaseline;
        baselineSource = 'autopilot_latch';
      } else {
        const verifiedOpening = this.store.verifiedOpeningBaselineEquity(account, dayIso);
        if (verifiedOpening !== null && Number.isFinite(verifiedOpening) && verifiedOpening > 0) {
          baselineEquity = verifiedOpening;
          baselineSource = 'verified_opening';
        }
      }
    }
    if (baselineEquity === null) {
      const paperBaseline = this.store.paperBaselineValue(day);
      if (paperBaseline !== null && Number.isFinite(paperBaseline) && paperBaseline > 0) {
        baselineEquity = paperBaseline;
        baselineSource = 'paper_first_order';
      }
    }
    return {
      day,
      baselineEquity,
      ...(baselineEquity !== null && baselineSource ? { baselineSource } : {}),
      unresolvedCount: this.store.paperOrders().filter(o => o.status === 'unknown' || o.status === 'sending').length,
      orders: activeOrders
        ? {
            observedAt: activeOrders.observedAt,
            rows: activeOrders.rows,
            ...(inconsistent && inconsistent.length > 0 ? { inconsistentBrokerOrders: inconsistent } : {}),
          }
        : null,
      ...(inconsistent && inconsistent.length > 0
        ? {
            inconsistentBrokerOrderCount: inconsistent.length,
            inconsistentBrokerOrders: inconsistent,
            warning: `KIS 주문 조회에서 수량 계약이 손상·불명인 브로커 주문 ${inconsistent.length}건이 감지되어 신규 주문을 차단합니다.`,
          }
        : {}),
    };
  }
  get strategyOrderType() { return this.contract?.policy?.orderType ?? 'limit'; }
  get timingPolicy() { return this.contract?.policy ?? this.approval?.policy; }
  private checkWindow() {
    if (!this.approval) return;
    this.assertApprovalNoticeConsistent();
    const { date, krxSession, policy } = this.approval;
    const pinnedNotice = this.pinnedApprovalNotice() ?? krxSessionNotice(date);
    if (policy) {
      const bounds = sessionBounds(date, policy.session, pinnedNotice), now = Date.now();
      if (!bounds || now < bounds.start || now >= bounds.end) throw new KisNotSent('고정한 KRX 실행 시간창 밖입니다.');
      return;
    }
    if (needsSessionNotice(date) && !krxSession && !pinnedNotice) {
      throw new KisNotSent('특별 개장일 공식 정규장 공지 확인이 필요합니다.');
    }
    const appliedSession = krxSession ?? pinnedNotice;
    const open = appliedSession && appliedSession.open > '09:00' ? appliedSession.open : '09:00';
    const close = appliedSession && appliedSession.close < '15:30' ? appliedSession.close : '15:30';
    const now = Date.now();
    if (now < Date.parse(`${date}T${open}:00+09:00`) || now >= Date.parse(`${date}T${close}:00+09:00`)) throw new KisNotSent('승인된 수동 실행 시간창 밖입니다.');
  }
  /**
   * 일반 수동 주문(`!approval && !contract`) 경로에서도 캘린더 신선도 및 공지 필수 특수일(`2027-01-04`, `2027-11-18` 등)의
   * 확정 세션(`hasConfirmedKrxSession` · `resolveConfirmedKrxHours`)을 Fail-Closed로 검증한다.
   */
  private checkManualSessionNotice() {
    if (this.approval || this.contract) return;
    const nowMs = this.kis.currentTimeMs();
    const dayIso = seoulDay(nowMs);
    if (!isCalendarSnapshotFresh(dayIso)) {
      throw new KisNotSent('KRX 거래일 달력 스냅샷 유효기간이 만료되어 수동 주문을 차단했습니다.');
    }
    if (!needsSessionNotice(dayIso)) return;
    const effectiveNotice = this.effectiveNoticeFor(dayIso);
    const hours = resolveConfirmedKrxHours(dayIso, effectiveNotice);
    if (!hours || !hasConfirmedKrxSession(dayIso, effectiveNotice)) {
      throw new KisNotSent('특별 개장일 공식 정규장 공지 확인이 필요합니다.');
    }
    const startMs = Date.parse(`${dayIso}T${hours.open}:00+09:00`);
    const endMs = Date.parse(`${dayIso}T${hours.close}:00+09:00`);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || nowMs < startMs || nowMs >= endMs) {
      throw new KisNotSent(`특별 개장일(${dayIso}) 공식 정규장(${hours.open}~${hours.close}) 시간창 밖입니다.`);
    }
  }
  private inFlightQueueCount = 0;
  private readonly queueIdleWaiters = new Set<() => void>();

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    this.inFlightQueueCount += 1;
    const job = this.queue
      .catch(() => {})
      .then(run)
      .finally(() => {
        this.inFlightQueueCount = Math.max(0, this.inFlightQueueCount - 1);
        if (this.inFlightQueueCount === 0) {
          for (const notify of [...this.queueIdleWaiters]) {
            notify();
          }
        }
      });
    this.queue = job;
    return job;
  }

  /**
   * 진행 중인 직렬 큐 작업(대조 `refresh`, 주문 `submit`, 취소·복구 등)이 모두 종료될 때까지 대기한다(`R4-3`).
   */
  async drain(timeoutMs?: number): Promise<{ drained: boolean }> {
    if (this.inFlightQueueCount === 0) {
      return { drained: true };
    }
    const waitIdle = new Promise<true>((resolveIdle) => {
      if (this.inFlightQueueCount === 0) {
        resolveIdle(true);
        return;
      }
      const onIdle = () => {
        if (this.inFlightQueueCount === 0) {
          this.queueIdleWaiters.delete(onIdle);
          resolveIdle(true);
        }
      };
      this.queueIdleWaiters.add(onIdle);
    });
    if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
      await waitIdle;
      return { drained: true };
    }
    const boundedMs = Math.max(1, Math.floor(timeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        waitIdle,
        new Promise<false>((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout(false), boundedMs);
          timer.unref?.();
        }),
      ]);
      return { drained: outcome };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  refresh(freshBalance = false) { return this.enqueue(() => this.refreshInsideQueue(freshBalance)); }
  private async refreshInsideQueue(
    freshBalance = false,
    options?: { preserveAutopilotPrices?: boolean },
  ) {
    this.riskOrders = null;
    const day = this.kis.currentKstDate();
    let connection = await this.kis.balance(freshBalance);
    const initialTodayOrders = await this.kis.dailyOrders(day);
    let orders: BrokerOrder[] = initialTodayOrders;
    let autopilotBrokerOrders: BrokerOrder[] = initialTodayOrders;
    let autopilotRangeMeta: AutopilotRangeReconcileMeta = {
      todayCompact: day,
      coveredFromCompact: day,
      rangeQueryFailed: false,
      hasInconsistentHistoricalRows: initialTodayOrders.some(o => o.quantityInconsistent === true),
    };
    const apAccount = this.morningAccount();
    if (apAccount) {
      const obsPlan = this.store.earliestManagedObservationPlan(apAccount, day, 14);
      if (obsPlan.queryFromCompact && obsPlan.queryFromCompact < day) {
        try {
          const rangeOrders = await this.kis.dailyOrders(obsPlan.queryFromCompact, day);
          autopilotBrokerOrders = mergeBrokerOrderSnapshots(initialTodayOrders, rangeOrders);
          orders = mergeBrokerOrderSnapshots(
            initialTodayOrders,
            rangeOrders.filter(r => r.date === day),
          );
          autopilotRangeMeta = {
            todayCompact: day,
            coveredFromCompact: obsPlan.queryFromCompact,
            rangeQueryFailed: false,
            hasInconsistentHistoricalRows: autopilotBrokerOrders.some(
              r => r.quantityInconsistent === true,
            ),
          };
        } catch {
          autopilotRangeMeta = {
            todayCompact: day,
            coveredFromCompact: day,
            rangeQueryFailed: true,
            hasInconsistentHistoricalRows: initialTodayOrders.some(
              o => o.quantityInconsistent === true,
            ),
          };
        }
      }
    }
    const byDay = new Map([[day, { rows: orders, observedAt: new Date().toISOString() }]]);
    const activeById = new Set(this.store.paperOrders().map(o => o.requestId));
    const settled = (local: PaperOrder) => ['filled', 'cancelled', 'rejected'].includes(local.status);
    const localOrders = this.store
      .paperOrdersAll()
      .filter(local => local.brokerId && (activeById.has(local.requestId) || local.tradeDate === day));
    for (const local of localOrders) {
      if (!settled(local) && !byDay.has(local.tradeDate)) {
        const rows = await this.kis.dailyOrders(local.tradeDate);
        byDay.set(local.tradeDate, { rows, observedAt: new Date().toISOString() });
      }
    }
    const accountFingerprint = this.ledgerAccountFingerprint();
    const todayObservation = byDay.get(day)!;

    // N2 + M5 + R4-B(cross-sale) + #489(매수 Read-Skew):
    // 미초기화 첫 시드·재앵커링·미검증 시드 매도 종목 또는 신규 자율 매수 체결이 선행 잔고를 초과한 종목(첫 진입 0주 포함)만
    // dailyOrders 조회 직후 최신 잔고(balanceAfterOrders)를 1회 재확인하여 해당 종목(postOrderVerificationCodes)에만 선택 적용하고,
    // 기존 정상 보유 타 종목(S_existing)은 첫 번째 dailyOrders와 시점 쌍이 일치하는 초기 connection.balance.positions를 100% 그대로 유지한다.
    // 재조회 실패·불완전 응답 시에는 초기 스냅샷을 유지한 채 워터마크 보류·모순 잠금(Fail-Closed) 방향으로 동작한다.
    let balanceVerifiedAfterOrders = false;
    let postOrderBalanceRefetched = false;
    let verifiedAfterOrdersCodes: Set<string> | undefined = undefined;
    let ownerReconcileConnection: ConnectionState = connection;
    if (
      this.kis.configured() &&
      connection.balance &&
      connection.status.complete &&
      connection.status.phase === 'ready'
    ) {
      const postOrderVerificationCodes = this.store.getPostOrderBalanceVerificationCodes(
        accountFingerprint,
        connection.balance.positions,
        autopilotBrokerOrders,
      );
      if (postOrderVerificationCodes.size > 0) {
        postOrderBalanceRefetched = true;
        try {
          const postOrderConnection = await this.kis.balance(true);
          if (
            postOrderConnection.balance &&
            postOrderConnection.status.complete &&
            postOrderConnection.status.phase === 'ready'
          ) {
            const postPosByCode = new Map(
              postOrderConnection.balance.positions.map((p) => [p.code, p]),
            );
            const mergedPositions = connection.balance.positions
              .filter((p) => !postOrderVerificationCodes.has(p.code))
              .concat(
                [...postOrderVerificationCodes]
                  .map((code) => postPosByCode.get(code))
                  .filter((p): p is NonNullable<typeof p> => p !== undefined),
              );
            ownerReconcileConnection = {
              ...connection,
              balance: {
                ...connection.balance,
                positions: mergedPositions,
              },
            };
            balanceVerifiedAfterOrders = true;
            verifiedAfterOrdersCodes = postOrderVerificationCodes;
          }
        } catch {
          balanceVerifiedAfterOrders = false;
        }
      } else {
        balanceVerifiedAfterOrders = true;
      }
    }

    // 익일 거래일 전환 외부 주문 점검 대상 과거일 브로커 주문 수집(rangeQueryFailed와 분리하여 개별 조회 시도 · 실패 시 자동 만료 차단)
    const priorForeignDates = this.kis.configured()
      ? this.store.priorForeignOrderDatesNeedingCheck(accountFingerprint, day)
      : [];
    const priorOrdersByDay = new Map<string, BrokerOrder[]>();
    let priorForeignQueryFailed = false;
    for (const priorDate of priorForeignDates) {
      const cachedDay = byDay.get(priorDate);
      if (cachedDay) {
        priorOrdersByDay.set(priorDate, cachedDay.rows);
        continue;
      }
      if (
        !autopilotRangeMeta.rangeQueryFailed &&
        priorDate >= autopilotRangeMeta.coveredFromCompact &&
        autopilotRangeMeta.coveredFromCompact < day
      ) {
        priorOrdersByDay.set(
          priorDate,
          autopilotBrokerOrders.filter((r) => r.date === priorDate),
        );
        continue;
      }
      try {
        const priorRows = await this.kis.dailyOrders(priorDate);
        priorOrdersByDay.set(priorDate, priorRows);
      } catch {
        priorForeignQueryFailed = true;
      }
    }

    // 단일 SQLite BEGIN IMMEDIATE 트랜잭션: paper_orders 상태 전이 + broker_executions 기록 + position_owners·autopilot_positions 갱신 원자 실행
    // m1 보강: 메모리 중복방지 맵(lastContradictionByRequest)과 외부 콜백은 트랜잭션 커밋 성공 직후에만 반영한다.
    const postCommitMemorySignatures: Array<{ key: string; signature: string }> = [];
    const postCommitContradictionObservers: Array<{ local: PaperOrder; row: BrokerOrder }> = [];
    const postCommitForeignOrderObservers: Array<{
      record: ForeignOrderRecord;
      relocked: boolean;
      promotedFromPending: boolean;
    }> = [];
    const postCommitP0Alerts: P0AlertInput[] = [];
    const blockedRiskRowExecKeys = new Set<string>();
    let postCommitExternalInconsistentSig: string | null | undefined = undefined;
    const hasSeenContradictionSig = (key: string, sig: string): boolean =>
      this.lastContradictionByRequest.get(key) === sig ||
      postCommitMemorySignatures.some((item) => item.key === key && item.signature === sig);

    this.store.runInImmediateTx(() => {
      blockedRiskRowExecKeys.clear();
      const checks: { id: string; at: string }[] = [];
      const matchedBrokerKeys = new Set<string>();
      const brokerKeyOf = (r: BrokerOrder) =>
        `${r.date}:${normalizeId(r.organization)}:${normalizeId(r.brokerId)}`;

      const recordPendingZeroAmtWarningInTx = (
        targetLocal: PaperOrder | undefined,
        targetRow: BrokerOrder,
        detail: string,
      ) => {
        if (targetRow.date === day) {
          blockedRiskRowExecKeys.add(
            normalizeBrokerExecutionLookupKey(targetRow.organization, targetRow.brokerId),
          );
        }
        this.store.update((state) =>
          record(
            state,
            '브로커 체결금액 0원 응답 1회 유예',
            `${detail} · 다음 대조에서 정상 금액 수렴 여부를 재확인합니다.`,
            'warning',
            {
              environment: 'kis-paper',
              target: 'orders',
              ...(targetLocal ? { requestId: targetLocal.requestId } : {}),
            },
          ),
        );
      };

      const recordExecutionContradictionInTx = (params: {
        local?: PaperOrder;
        row: BrokerOrder;
        reasonCode: BrokerExecutionContradictionCode;
        detail: string;
        evidenceRows: BrokerOrder[];
        observedAt: string;
        afterStatus: PaperOrder['status'];
      }) => {
        const { local: targetLocal, row: targetRow, reasonCode, detail, evidenceRows, observedAt: obsAt, afterStatus } = params;
        if (targetRow.date === day) {
          blockedRiskRowExecKeys.add(
            normalizeBrokerExecutionLookupKey(targetRow.organization, targetRow.brokerId),
          );
        }
        const { newlyLocked } = this.store.latchExecutionContradictionBuyHaltInTx({
          accountFingerprint,
          reason: detail,
          tradeDate: targetRow.date,
          brokerId: normalizeId(targetRow.brokerId),
          requestId: targetLocal?.requestId ?? null,
          nowIso: obsAt,
        });
        const guardKey =
          targetLocal?.requestId ??
          `exec:${targetRow.date}:${normalizeId(targetRow.organization)}:${normalizeId(targetRow.brokerId)}`;
        const signature = JSON.stringify([
          'exec_contradiction',
          reasonCode,
          targetRow.filled,
          targetRow.fillAmount ?? (targetRow.fillAmountProvidedZero ? 0 : null),
          targetRow.remaining,
          targetRow.cancelled,
        ]);
        if (newlyLocked || !hasSeenContradictionSig(guardKey, signature)) {
          postCommitMemorySignatures.push({ key: guardKey, signature });
          if (
            this.store.recordContradictionSignatureIfChanged(guardKey, signature, obsAt, {
              accountFingerprint,
              forceEmit: newlyLocked,
            })
          ) {
            this.store.appendPaperAudit({
              requestId: guardKey,
              actor: 'system',
              action: 'reconcile_contradiction',
              before: targetLocal?.status ?? null,
              after: afterStatus,
              evidence: { ...evidence(targetRow.date, evidenceRows, connection), observedAt: obsAt },
            });
            this.store.update((state) =>
              record(
                state,
                '체결 원장 누적·차분 모순 감지',
                `${detail} · 계좌 신규 매수를 Fail-Closed 차단했습니다.`,
                'error',
                {
                  environment: 'kis-paper',
                  target: 'orders',
                  ...(targetLocal ? { requestId: targetLocal.requestId } : {}),
                },
              ),
            );
            if (targetLocal) {
              postCommitContradictionObservers.push({ local: targetLocal, row: targetRow });
            }
            postCommitP0Alerts.push({
              eventType: 'reconcile_contradiction',
              entityKey: guardKey,
              title: '체결 원장 누적·차분 모순 감지',
              detail: `${detail} · 계좌 신규 매수를 Fail-Closed 차단했습니다.`,
              severity: 'critical',
              occurredAt: obsAt,
            });
          }
        }
      };

      for (const local of localOrders) {
        const observation = byDay.get(local.tradeDate);
        if (!observation) continue;
        const { rows, observedAt } = observation;
        const byBrokerId = rows.filter(
          row =>
            sameId(row.brokerId, local.brokerId!) &&
            (!local.organization || sameId(row.organization, local.organization)),
        );
        const found = byBrokerId.filter(row => matches(local, row));
        const row = found.length === 1 ? found[0] : undefined;
        for (const sameKeyRow of byBrokerId) {
          if (sameKeyRow.date === local.tradeDate) {
            matchedBrokerKeys.add(brokerKeyOf(sameKeyRow));
          }
        }
        const matched = Boolean(row && row.filled >= local.filled && !(row.cancelled && row.remaining > 0));
        const next: PaperOrder = matched && row
          ? reconciled(local, row)
          : { ...local, status: 'unknown', message: '저장한 주문과 KIS 조회가 일치하지 않습니다. 추가 주문을 차단합니다.' };
        const statusOrQtyChanged =
          next.status !== local.status || next.filled !== local.filled || next.remaining !== local.remaining;
        const changed =
          statusOrQtyChanged ||
          next.fillAmount !== local.fillAmount ||
          next.confirmedCancelQty !== local.confirmedCancelQty ||
          next.rejectedQty !== local.rejectedQty ||
          (next.status === 'unknown' && next.message !== local.message);
        if (settled(local)) {
          // M1 보강: matches() 통과 행 또는 유일하게 (date, brokerId, org, code, side)가 일치하는 정규 행만 귀속하며,
          // 종결 주문 사후 모순 검사에서는 broker_executions에 절대 INSERT/UPDATE하지 않는 순수 읽기 전용 검사만 수행한다.
          const settledAttributedRow =
            row ??
            (byBrokerId.length === 1 &&
            byBrokerId[0]!.date === local.tradeDate &&
            byBrokerId[0]!.code === local.code &&
            byBrokerId[0]!.side === local.side
              ? byBrokerId[0]
              : undefined);

          const recordSettledContradiction = (
            precomputedInspect?: { contradicted: boolean; pendingZeroAmt: boolean; detail: string },
          ) => {
            for (const candRow of byBrokerId) {
              if (candRow.date === day) {
                blockedRiskRowExecKeys.add(
                  normalizeBrokerExecutionLookupKey(candRow.organization, candRow.brokerId),
                );
              }
            }
            let newlyLocked = false;
            if (settledAttributedRow) {
              const inspectRes =
                precomputedInspect ??
                this.store.inspectSettledExecutionContradictionInTx({
                  accountFingerprint,
                  local,
                  row: settledAttributedRow,
                  observedAt,
                });
              if (inspectRes.pendingZeroAmt) {
                recordPendingZeroAmtWarningInTx(local, settledAttributedRow, inspectRes.detail);
                return;
              }
              if (inspectRes.contradicted) {
                ({ newlyLocked } = this.store.latchExecutionContradictionBuyHaltInTx({
                  accountFingerprint,
                  reason: inspectRes.detail,
                  tradeDate: local.tradeDate,
                  brokerId: normalizeId(settledAttributedRow.brokerId),
                  requestId: local.requestId,
                  nowIso: observedAt,
                }));
              }
            }
            const contradictionSignature = JSON.stringify(
              byBrokerId.map(r => [
                r.qty,
                r.price,
                r.filled,
                r.remaining,
                r.cancelled,
                r.confirmedCancelQty ?? null,
                r.rejectedQty ?? null,
                r.fillAmount ?? (r.fillAmountProvidedZero ? 0 : null),
                r.quantityInconsistent ?? false,
              ]),
            );
            if (newlyLocked || !hasSeenContradictionSig(local.requestId, contradictionSignature)) {
              const recorded = this.store.recordPaperContradictionAtomic({
                requestId: local.requestId,
                signature: contradictionSignature,
                observedAt,
                accountFingerprint,
                forceEmit: newlyLocked,
                audit: {
                  requestId: local.requestId,
                  actor: 'system',
                  action: 'reconcile_contradiction',
                  before: local.status,
                  after: local.status,
                  evidence: { ...evidence(local.tradeDate, rows, connection), observedAt },
                },
                mutateState: (state) => {
                  record(
                    state,
                    '종결 주문 사후 대조 모순 감지',
                    `종결(${local.status})된 주문(${local.code}, 요청 ${local.requestId.slice(0, 8)})에 대해 브로커 사후 응답 수량·상태 모순이 감지되어 로컬 종결 상태를 보존했습니다.`,
                    'error',
                  );
                },
              });
              postCommitMemorySignatures.push({
                key: local.requestId,
                signature: contradictionSignature,
              });
              if (recorded) {
                if (settledAttributedRow) {
                  postCommitContradictionObservers.push({ local, row: settledAttributedRow });
                }
                postCommitP0Alerts.push({
                  eventType: 'reconcile_contradiction',
                  entityKey: local.requestId,
                  title: '종결 주문 사후 대조 모순 감지',
                  detail: `종결(${local.status})된 주문(${local.code}, 요청 ${local.requestId.slice(0, 8)})에 대해 브로커 사후 응답 수량·상태 모순이 감지되었습니다.`,
                  severity: 'critical',
                  occurredAt: observedAt,
                });
              }
            }
          };

          const fillAmountContradicted = Boolean(
            (local.fillAmount !== undefined &&
              ((row?.fillAmount !== undefined && row.fillAmount !== local.fillAmount) ||
                row?.fillAmountProvidedZero === true ||
                (matched && next.fillAmount !== undefined && next.fillAmount !== local.fillAmount))) ||
              (local.filled > 0 && row?.fillAmountProvidedZero === true),
          );
          const cancelQtyContradicted =
            matched &&
            local.confirmedCancelQty !== undefined &&
            row?.confirmedCancelQty !== undefined &&
            row.confirmedCancelQty !== local.confirmedCancelQty;
          const rejectQtyContradicted =
            matched &&
            local.rejectedQty !== undefined &&
            row?.rejectedQty !== undefined &&
            row.rejectedQty !== local.rejectedQty;

          if (local.resolvedBrokerSignature !== undefined) {
            const matchesManualResolution = Boolean(
              matched &&
                row &&
                !row.quantityInconsistent &&
                row.filled === local.filled &&
                row.remaining === local.remaining &&
                brokerResolutionSignature(row) === local.resolvedBrokerSignature &&
                !fillAmountContradicted &&
                !cancelQtyContradicted &&
                !rejectQtyContradicted,
            );
            if (matchesManualResolution) {
              let effectiveSettledLocal = local;
              if (
                local.filled > 0 &&
                local.fillAmount === undefined &&
                row &&
                typeof row.fillAmount === 'number' &&
                Number.isSafeInteger(row.fillAmount) &&
                row.fillAmount > 0
              ) {
                // 활성 원장(paper_orders) 및 회전 아카이브(paper_orders_archive) 모두 원수량·종결 상태·서명을 100% 불변 유지하면서 최초 도착한 동일 체결수량 fillAmount만 안전 보강 저장
                this.store.backfillSettledPaperOrderFillAmount(local.requestId, row.fillAmount);
                effectiveSettledLocal = { ...local, fillAmount: row.fillAmount };
              }
              if (row) {
                const execRes = this.store.reconcileBrokerExecutionInTx({
                  accountFingerprint,
                  local: effectiveSettledLocal,
                  row,
                  observedAt,
                });
                if (execRes.status === 'pending_zero_amt') {
                  recordPendingZeroAmtWarningInTx(effectiveSettledLocal, row, execRes.detail);
                  continue;
                }
                if (execRes.status === 'contradiction') {
                  recordExecutionContradictionInTx({
                    local: effectiveSettledLocal,
                    row,
                    reasonCode: execRes.reasonCode,
                    detail: execRes.detail,
                    evidenceRows: rows,
                    observedAt,
                    afterStatus: local.status,
                  });
                  continue;
                }
              }
              checks.push({ id: local.requestId, at: observedAt });
              continue;
            }
            // 수동 확정 종결 주문은 서명·수량 변화 또는 fillAmount 불일치 시 절대 덮어쓰지 않고 사후 대조 모순 경보를 기록한다.
            if (byBrokerId.length > 0) {
              recordSettledContradiction();
            }
            continue;
          }

          if (
            (byBrokerId.length > 0 && (!matched || statusOrQtyChanged)) ||
            fillAmountContradicted ||
            cancelQtyContradicted ||
            rejectQtyContradicted
          ) {
            recordSettledContradiction();
          } else {
            if (row && matched && !statusOrQtyChanged) {
              const execRes = this.store.reconcileBrokerExecutionInTx({
                accountFingerprint,
                local: next,
                row,
                observedAt,
              });
              if (execRes.status === 'pending_zero_amt') {
                recordPendingZeroAmtWarningInTx(local, row, execRes.detail);
                continue;
              }
              if (execRes.status === 'contradiction') {
                recordExecutionContradictionInTx({
                  local,
                  row,
                  reasonCode: execRes.reasonCode,
                  detail: execRes.detail,
                  evidenceRows: rows,
                  observedAt,
                  afterStatus: local.status,
                });
                continue;
              }
            }
            if (
              matched &&
              !statusOrQtyChanged &&
              activeById.has(local.requestId) &&
              ((local.fillAmount === undefined && next.fillAmount !== undefined) ||
                (local.confirmedCancelQty === undefined && next.confirmedCancelQty !== undefined) ||
                (local.rejectedQty === undefined && next.rejectedQty !== undefined))
            ) {
              this.store.savePaper(next);
            }
            if (matched && !statusOrQtyChanged && next.status !== 'unknown') {
              checks.push({ id: local.requestId, at: observedAt });
            }
          }
          continue;
        }

        // 미결(!settled) 로컬 주문: broker_executions 누적·차분 무결성을 먼저 검증하여 모순 시 오염 전이를 차단
        if (!matched || byBrokerId.filter((candRow) => candRow.date === day).length > 1) {
          for (const candRow of byBrokerId) {
            if (candRow.date === day) {
              blockedRiskRowExecKeys.add(
                normalizeBrokerExecutionLookupKey(candRow.organization, candRow.brokerId),
              );
            }
          }
        }
        if (matched && row && !row.quantityInconsistent) {
          const execRes = this.store.reconcileBrokerExecutionInTx({
            accountFingerprint,
            local: next,
            row,
            observedAt,
          });
          if (execRes.status === 'pending_zero_amt') {
            // M3 보강: 1회차 tot_ccld_amt="0" 응답은 영구 잠금이나 원장 기록 없이 경고 후 다음 대조로 유예한다.
            recordPendingZeroAmtWarningInTx(local, row, execRes.detail);
            continue;
          }
          if (execRes.status === 'contradiction') {
            // 오염된 브로커 체결 스냅샷으로 로컬 주문이나 체결 원장을 덮어쓰지 않고 직전 검증 상태를 보존한 채 경보·신규 매수 잠금을 기록한다.
            recordExecutionContradictionInTx({
              local,
              row,
              reasonCode: execRes.reasonCode,
              detail: execRes.detail,
              evidenceRows: rows,
              observedAt,
              afterStatus: local.status,
            });
            continue;
          }
        } else if (!matched && row !== undefined && row.filled < local.filled) {
          // 미결 부분체결 주문에서 브로커 누적 체결수량이 감소(row.filled < local.filled)한 경우에도 체결 원장 모순 및 신규 매수 Fail-Closed 설정
          const probeRes = this.store.reconcileBrokerExecutionInTx({
            accountFingerprint,
            local,
            row,
            observedAt,
          });
          const reasonDetail =
            probeRes.status === 'contradiction'
              ? probeRes.detail
              : `브로커 체결 누적 수량 감소 모순 감지(${row.code} #${normalizeId(row.brokerId)}: 로컬 ${local.filled}주 → 응답 ${row.filled}주)`;
          const reasonCode =
            probeRes.status === 'contradiction' ? probeRes.reasonCode : 'CUM_QTY_DECREASED';
          if (changed) {
            this.store.savePaper(next, {
              actor: 'system',
              action: 'reconcile',
              before: local.status,
              evidence: { ...evidence(local.tradeDate, rows, connection), observedAt },
            });
          }
          recordExecutionContradictionInTx({
            local,
            row,
            reasonCode,
            detail: reasonDetail,
            evidenceRows: rows,
            observedAt,
            afterStatus: 'unknown',
          });
          continue;
        }

        if (changed) {
          this.store.savePaper(next, { actor: 'system', action: 'reconcile', before: local.status, evidence: { ...evidence(local.tradeDate, rows, connection), observedAt } });
        }
        if (matched && next.status !== 'unknown') checks.push({ id: local.requestId, at: observedAt });
      }

      this.debugReconcileStepHook?.('after_paper_orders');

      // 전체 로컬 원장(활성 + 아카이브) 및 orgn_odno(originalBrokerId) 정정·취소 연쇄 귀속 맵 산출
      const allLocalOrders = this.store.paperOrdersAll();
      const localLinkedMap = resolveLocalLinkedBrokerOrderMap(allLocalOrders, orders);

      // brokerId 미확정 로컬 sending/unknown 주문 목록(종목·방향·수량·시각 창 겹침 시 pending_match 유예)
      const unresolvedNumberlessLocals = this.store
        .paperOrders()
        .filter((loc) => !loc.brokerId && (loc.status === 'sending' || loc.status === 'unknown'));

      const emitForeignOrderAlertInTx = (
        fo: ForeignOrderRecord,
        alertReason: ForeignOrderAlertReason,
      ) => {
        const isRelocked = alertReason === 'relocked';
        const isPromoted = alertReason === 'promoted_from_pending';
        const auditBefore = isRelocked
          ? ('acknowledged' as const)
          : isPromoted
            ? ('pending_match' as const)
            : null;
        const eventTitle = isRelocked
          ? '확인된 외부 주문 추가 체결 감지(재잠금)'
          : isPromoted
            ? '유예 외부 브로커 주문 미확인 확정'
            : '미확인 외부 브로커 주문 감지';
        const eventDetail = isRelocked
          ? `개별 확인 해제했던 외부 주문(${fo.code} #${fo.brokerId})에 추가 체결(누적 ${fo.cumFilledQty}주)이 감지되어 자동 경로 신규 매수를 재차단했습니다.`
          : isPromoted
            ? `복구 매칭 유예(pending_match) 중이던 브로커 주문(${fo.code} ${fo.side === 'buy' ? '매수' : '매도'} ${fo.qty}주, #${fo.brokerId})이 로컬 주문과 연결되지 않아 미확인 외부 주문으로 확정하고 자동 경로 신규 매수를 차단했습니다.`
            : `로컬 원장에 없는 외부 브로커 주문(${fo.code} ${fo.side === 'buy' ? '매수' : '매도'} ${fo.qty}주, #${fo.brokerId})이 감지되어 자동 경로 신규 매수를 차단했습니다.`;

        this.store.appendPaperAudit({
          requestId: fo.id,
          actor: 'system',
          action: 'foreign_order',
          before: auditBefore,
          after: 'unknown',
          evidence: { ...evidence(fo.tradeDate, orders, connection), observedAt: todayObservation.observedAt },
        });
        this.store.update((state) =>
          record(
            state,
            eventTitle,
            eventDetail,
            'error',
            { environment: 'kis-paper', target: 'orders' },
          ),
        );
        postCommitForeignOrderObservers.push({
          record: fo,
          relocked: isRelocked,
          promotedFromPending: isPromoted,
        });
        postCommitP0Alerts.push({
          eventType: 'foreign_order',
          entityKey: fo.id,
          title: eventTitle,
          detail: eventDetail,
          severity: 'critical',
          occurredAt: todayObservation.observedAt,
        });
      };

      // 1) 로컬 원장(또는 orgn_odno 정정·취소 하위 행)에 귀속된 브로커 행: pending_match 즉시 해소 + 정정·취소 하위 체결 귀속 기록
      for (const row of orders) {
        const compKey = brokerOrderCompositeKey(row);
        const linkedLocal = localLinkedMap.get(compKey);
        if (!linkedLocal) continue;
        this.store.resolvePendingForeignOrderMatchInTx({
          accountFingerprint,
          tradeDate: row.date,
          organization: row.organization,
          brokerId: row.brokerId,
        });
        if (!matchedBrokerKeys.has(brokerKeyOf(row)) && !row.quantityInconsistent) {
          const childExecRes = this.store.reconcileBrokerExecutionInTx({
            accountFingerprint,
            local: linkedLocal,
            row,
            observedAt: todayObservation.observedAt,
          });
          if (childExecRes.status === 'pending_zero_amt') {
            recordPendingZeroAmtWarningInTx(linkedLocal, row, childExecRes.detail);
          } else if (childExecRes.status === 'contradiction') {
            recordExecutionContradictionInTx({
              local: linkedLocal,
              row,
              reasonCode: childExecRes.reasonCode,
              detail: childExecRes.detail,
              evidenceRows: orders,
              observedAt: todayObservation.observedAt,
              afterStatus: linkedLocal.status,
            });
          }
        }
      }

      // 2) 로컬 원장과 연결되지 않은 당일 외부 브로커 주문:
      // M1 보강: 오늘자 initialTodayOrders는 완전 조회된 스냅샷이므로 과거 구간 조회 실패(rangeQueryFailed)와 분리해 항상 판정·재잠금한다!
      for (const extRow of orders) {
        if (localLinkedMap.has(brokerOrderCompositeKey(extRow))) continue;
        const isPendingMatch = overlapsUnresolvedNumberlessLocalOrder(
          extRow,
          unresolvedNumberlessLocals,
        );
        if (this.kis.configured() && !extRow.quantityInconsistent) {
          const foRes = this.store.upsertForeignOrderObservationInTx({
            accountFingerprint,
            row: extRow,
            pendingMatch: isPendingMatch,
            observedAt: todayObservation.observedAt,
          });
          if (foRes.newlyUnacknowledged) {
            emitForeignOrderAlertInTx(
              foRes.record,
              foRes.relockedFromAcknowledged
                ? 'relocked'
                : foRes.promotedFromPending
                  ? 'promoted_from_pending'
                  : 'new',
            );
          }
        }
        if (isPendingMatch || extRow.quantityInconsistent) {
          continue;
        }
        const extRes = this.store.reconcileBrokerExecutionInTx({
          accountFingerprint,
          local: undefined,
          row: extRow,
          observedAt: todayObservation.observedAt,
        });
        if (extRes.status === 'pending_zero_amt') {
          recordPendingZeroAmtWarningInTx(undefined, extRow, extRes.detail);
          continue;
        }
        if (extRes.status === 'contradiction') {
          recordExecutionContradictionInTx({
            local: undefined,
            row: extRow,
            reasonCode: extRes.reasonCode,
            detail: extRes.detail,
            evidenceRows: orders,
            observedAt: todayObservation.observedAt,
            afterStatus: 'unknown',
          });
        }
      }

      this.debugReconcileStepHook?.('after_broker_executions');

      // 3) position_owners 단일 진실원 불변식 사전 검증(위반 시 reconcile_contradiction 경보 + 신규 매수 Fail-Closed)
      const contradictedOwnerCodes = new Set<string>();
      const deferredGraceItems: Array<{ code: string; detail: string }> = [];
      const balanceReadyForOwners =
        this.kis.configured() &&
        Boolean(
          connection.balance &&
            connection.status.complete &&
            connection.status.phase === 'ready',
        );
      if (balanceReadyForOwners && ownerReconcileConnection.balance) {
        const reanchoredEntries = this.store.consumePendingPositionOwnerReanchorInTx({
          accountFingerprint,
          heldPositions: ownerReconcileConnection.balance.positions,
          brokerOrders: autopilotBrokerOrders,
          balanceVerifiedAfterOrders,
          verifiedAfterOrdersCodes,
          nowIso: todayObservation.observedAt,
        });
        const justReanchoredCodes = new Set<string>(reanchoredEntries.map((entry) => entry.code));
        if (reanchoredEntries.length > 0) {
          for (const entry of reanchoredEntries) {
            this.store.appendPaperAudit({
              requestId: `owner-reanchor:${accountFingerprint}:${entry.code}`,
              actor: 'system',
              action: 'owner-reanchor',
              before: null,
              after: entry.heldQty > 0 ? 'filled' : 'cancelled',
              ownerReanchor: entry,
              evidence: {
                ...evidence(day, orders, ownerReconcileConnection),
                observedAt: todayObservation.observedAt,
              },
            });
          }
          const summaryText = reanchoredEntries
            .map(
              (e) =>
                `${e.code}(실보유 ${e.heldQty}주 · 관리 ${e.beforeManagedQty}→${e.afterManagedQty}주 · 소유자 합계 ${e.beforeOwners.total}→${e.afterOwners.total}주)`,
            )
            .join(', ');
          this.store.update((state) =>
            record(
              state,
              '포지션 소유자 원장 재앵커링 반영',
              `수동 모순 해제 후 브로커 실잔고 기준으로 소유자·관리 수량을 재정렬했습니다: ${summaryText}`,
              'warning',
              { environment: 'kis-paper', target: 'paper' },
            ),
          );
        }
        const restartCtxForOwners = this.store.autopilotRestartContext();
        const priorSessionArmedToday =
          restartCtxForOwners.priorArmed &&
          restartCtxForOwners.priorArmedDay !== null &&
          restartCtxForOwners.priorArmedDay.replaceAll('-', '') === day;
        const ownerIssues = this.store.inspectPositionOwnerContradictionsInTx({
          accountFingerprint,
          heldPositions: ownerReconcileConnection.balance.positions,
          brokerOrders: autopilotBrokerOrders,
          rangeMeta: autopilotRangeMeta,
          autopilotArmed: Boolean(this.autopilotIsArmedGetter?.()) || priorSessionArmedToday,
          balanceVerifiedAfterOrders,
          verifiedAfterOrdersCodes,
          justReanchoredCodes,
          outDeferredGrace: deferredGraceItems,
        });
        for (const graceItem of deferredGraceItems) {
          this.store.update((state) =>
            record(
              state,
              '포지션 소유자 합계 초과 1회 유예',
              graceItem.detail,
              'warning',
              { environment: 'kis-paper', target: 'paper' },
            ),
          );
        }
        for (const issue of ownerIssues) {
          contradictedOwnerCodes.add(issue.code);
          const { newlyLocked } = this.store.latchExecutionContradictionBuyHaltInTx({
            accountFingerprint,
            reason: issue.detail,
            tradeDate: day,
            brokerId: `owner:${issue.code}`,
            requestId: null,
            nowIso: todayObservation.observedAt,
          });
          const guardKey = `owner:${accountFingerprint}:${issue.code}`;
          const signature = JSON.stringify(['owner_contradiction', issue.reasonCode, issue.detail]);
          if (newlyLocked || !hasSeenContradictionSig(guardKey, signature)) {
            postCommitMemorySignatures.push({ key: guardKey, signature });
            if (
              this.store.recordContradictionSignatureIfChanged(
                guardKey,
                signature,
                todayObservation.observedAt,
                { accountFingerprint, forceEmit: newlyLocked },
              )
            ) {
              this.store.appendPaperAudit({
                requestId: guardKey,
                actor: 'system',
                action: 'reconcile_contradiction',
                before: null,
                after: 'unknown',
                evidence: { ...evidence(day, orders, connection), observedAt: todayObservation.observedAt },
              });
              this.store.update((state) =>
                record(
                  state,
                  '포지션 소유자 원장 불변식 모순 감지',
                  `${issue.detail} · 계좌 신규 매수를 Fail-Closed 차단했습니다.`,
                  'error',
                  { environment: 'kis-paper', target: 'paper' },
                ),
              );
              postCommitP0Alerts.push({
                eventType: 'reconcile_contradiction',
                entityKey: guardKey,
                title: '포지션 소유자 원장 불변식 모순 감지',
                detail: `${issue.detail} · 계좌 신규 매수를 Fail-Closed 차단했습니다.`,
                severity: 'critical',
                occurredAt: todayObservation.observedAt,
              });
            }
          }
        }
      }

      const frozenOwnerCodes = new Set<string>([
        ...contradictedOwnerCodes,
        ...deferredGraceItems.map((item) => item.code),
      ]);

      const preReconcileOwnerState =
        balanceReadyForOwners && connection.balance
          ? this.store.capturePositionOwnerSyncPreState(accountFingerprint)
          : undefined;

      this.observeManualLoss(connection);
      this.observeMorningLoss(connection);
      this.observeAutopilotLoss(
        ownerReconcileConnection,
        autopilotBrokerOrders,
        autopilotRangeMeta,
        frozenOwnerCodes,
        options,
      );
      if (balanceReadyForOwners && ownerReconcileConnection.balance) {
        if (!this.autopilotBalanceObserver) {
          this.store.reconcileDisarmedAutopilotPositions(
            accountFingerprint,
            ownerReconcileConnection.balance.positions,
            todayObservation.observedAt,
            autopilotBrokerOrders,
            autopilotRangeMeta,
            frozenOwnerCodes,
          );
        }
        this.store.syncPositionOwnersWithBalanceInTx({
          accountFingerprint,
          heldPositions: ownerReconcileConnection.balance.positions,
          brokerOrders: autopilotBrokerOrders,
          balanceVerifiedAfterOrders,
          verifiedAfterOrdersCodes,
          contradictedCodes: frozenOwnerCodes,
          seedUntrackedHoldings: Boolean(this.autopilotBalanceObserver),
          preReconcileState: preReconcileOwnerState,
          nowIso: todayObservation.observedAt,
        });
      }

      this.debugReconcileStepHook?.('after_position_owners');
      this.debugReconcileStepHook?.('after_autopilot_positions');

      // 4) 익일 거래일 전환 외부 주문 점검: 체결 0건 + 시초 계좌·포지션·미결 대조 100% 통과 시에만 expired_zero_fill 자동 복귀
      // (과거일 일부 조회 실패 시 canAutoExpire=false로 자동 만료는 차단하되, 조회된 날짜의 추가 체결 재잠금은 즉시 반영)
      if (
        this.kis.configured() &&
        priorForeignDates.length > 0 &&
        (!priorForeignQueryFailed || priorOrdersByDay.size > 0)
      ) {
        const hasUnresolvedLocal = this.store
          .paperOrders()
          .some((o) => o.status === 'unknown' || o.status === 'sending');
        const hasInconsistentToday = orders.some((o) => o.quantityInconsistent === true);
        const canAutoExpire =
          balanceReadyForOwners &&
          !priorForeignQueryFailed &&
          !autopilotRangeMeta.rangeQueryFailed &&
          !autopilotRangeMeta.hasInconsistentHistoricalRows &&
          !hasInconsistentToday &&
          !hasUnresolvedLocal &&
          !this.store.isExecutionContradictionBuyHalted(accountFingerprint) &&
          contradictedOwnerCodes.size === 0 &&
          deferredGraceItems.length === 0;
        const priorRes = this.store.reconcilePriorDayForeignOrdersInTx({
          accountFingerprint,
          currentTradeDate: day,
          priorOrdersByDay,
          canAutoExpire,
          observedAt: todayObservation.observedAt,
        });
        for (const relockedRec of priorRes.relockedRecords) {
          emitForeignOrderAlertInTx(relockedRec, 'relocked');
        }
        for (const promotedRec of priorRes.promotedRecords) {
          emitForeignOrderAlertInTx(promotedRec, 'promoted_from_pending');
        }
      }

      this.store.recordOrderChecks(checks);
      const unmatchedExternalInconsistent = orders.filter(
        (o) =>
          o.quantityInconsistent === true &&
          !localLinkedMap.has(brokerOrderCompositeKey(o)),
      );
      if (unmatchedExternalInconsistent.length > 0) {
        const extSig = JSON.stringify(
          unmatchedExternalInconsistent.map(o => [o.date, o.organization, o.brokerId, o.code, o.side]),
        );
        if (this.lastExternalInconsistentSig !== extSig) {
          postCommitExternalInconsistentSig = extSig;
          const summary = unmatchedExternalInconsistent
            .map(o => `${o.code}(#${o.brokerId})`)
            .join(', ');
          this.store.update(state =>
            record(
              state,
              '외부 브로커 주문 수량 손상 감지',
              `원장 외 외부 브로커 주문(${summary})의 수량 계약이 손상·불명 상태여서 미체결 확인 전까지 신규 주문을 차단합니다.`,
              'error',
            ),
          );
        }
      } else {
        postCommitExternalInconsistentSig = null;
      }
    });

    // 트랜잭션 커밋 성공 직후에만 메모리 서명 및 외부 옵저버 부수효과 반영(롤백 시 오염 0건)
    this.latestDayBrokerOrders = { day, rows: orders };
    for (const item of postCommitMemorySignatures) {
      this.lastContradictionByRequest.set(item.key, item.signature);
    }
    if (postCommitExternalInconsistentSig !== undefined) {
      this.lastExternalInconsistentSig = postCommitExternalInconsistentSig;
    }
    for (const cb of postCommitContradictionObservers) {
      this.autopilotContradictionObserver?.(cb.local, cb.row);
    }
    for (const foItem of postCommitForeignOrderObservers) {
      this.autopilotForeignOrderObserver?.(
        foItem.record,
        foItem.relocked,
        foItem.promotedFromPending,
      );
    }
    for (const alertItem of postCommitP0Alerts) {
      this.notifier?.notifyP0(alertItem);
    }

    const latestExecByKey = new Map<string, BrokerExecutionRecord>();
    for (const exec of this.store.listLatestBrokerExecutionsByDay(accountFingerprint, day)) {
      latestExecByKey.set(
        normalizeBrokerExecutionLookupKey(exec.organization, exec.brokerId),
        exec,
      );
    }
    const inconsistentBrokerOrders = orders
      .filter(o => o.quantityInconsistent === true)
      .map(({ brokerId, organization, code, side }) => ({ brokerId, organization, code, side }));
    this.riskOrders = {
      day,
      observedAt: new Date().toISOString(),
      rows: orders.map((o) => {
        if (o.date !== day) {
          return projectPaperRiskOrderRow(o, undefined, {
            contradictedOrZeroGrace: true,
          });
        }
        const execKey = normalizeBrokerExecutionLookupKey(o.organization, o.brokerId);
        const blocked = blockedRiskRowExecKeys.has(execKey);
        return projectPaperRiskOrderRow(o, blocked ? undefined : latestExecByKey.get(execKey), {
          contradictedOrZeroGrace: blocked,
        });
      }),
      ...(inconsistentBrokerOrders.length > 0 ? { inconsistentBrokerOrders } : {}),
    };
    return {
      connection: ownerReconcileConnection,
      postOrderBalanceRefetched,
      brokerOrders: orders,
      autopilotBrokerOrders,
      autopilotRangeMeta,
      priorForeignQueryFailed,
      orders: this.store.paperOrders(),
    };
  }
  observeManualLoss(connection: ConnectionState) {
    if (!this.kis.configured() || !connection.balance || !connection.status.complete || connection.status.phase !== 'ready') {
      return;
    }
    const dayCompact = this.kis.currentKstDate();
    const baseline = this.store.paperBaselineValue(dayCompact);
    if (baseline === null || !Number.isFinite(baseline)) return;
    const dailyLoss = this.store.read().risk.dailyLoss;
    if (baseline - connection.balance.totalEquity >= dailyLoss) {
      const dayIso = `${dayCompact.slice(0, 4)}-${dayCompact.slice(4, 6)}-${dayCompact.slice(6, 8)}`;
      const account = this.kis.accountFingerprint();
      const { newlyLocked } = this.store.latchAccountLoss({
        account,
        day: dayIso,
        source: this.contract ? 'strategy' : 'manual',
        baselineEquity: baseline,
        observedEquity: connection.balance.totalEquity,
        lossLimit: dailyLoss,
      });
      if (newlyLocked) {
        this.notifier?.notifyP0({
          eventType: 'halted',
          entityKey: `loss-latch:${account}:${dayIso}`,
          title: '계좌 일일 손실 한도 도달(손실 래치 발동)',
          detail: `당일 손실(${Math.round(baseline - connection.balance.totalEquity).toLocaleString('ko-KR')}원)이 한도(${Math.round(dailyLoss).toLocaleString('ko-KR')}원)에 도달해 계좌 손실 래치가 잠겼습니다.`,
          severity: 'critical',
        });
      }
    }
  }
  observeMorningLoss(connection: ConnectionState) {
    const account = this.morningAccount();
    if (!account || !connection.balance || !connection.status.complete || connection.status.phase !== 'ready')
      return;
    const day = seoulDay(Date.now()),
      report = this.store.morning(account, day);
    if (
      report?.approvedAt &&
      report.day === day &&
      report.equity &&
      report.equity - connection.balance.totalEquity >=
        Math.min(report.dailyLoss, this.store.read().risk.dailyLoss)
    ) {
      const wasLatched = this.store.isAccountLossLatched(account, day);
      this.store.morningStopped(account, day, true);
      if (!wasLatched) {
        this.notifier?.notifyP0({
          eventType: 'halted',
          entityKey: `morning-loss:${account}:${day}`,
          title: '아침 실행 일일 손실 한도 도달(정지)',
          detail: `당일 아침 실행 손실 한도에 도달하여 계좌(${day}) 신규 진입이 정지되었습니다.`,
          severity: 'critical',
        });
      }
    }
  }
  observeAutopilotLoss(
    connection: ConnectionState,
    brokerOrders?: readonly BrokerOrder[],
    rangeMeta?: AutopilotRangeReconcileMeta,
    contradictedCodes?: ReadonlySet<string>,
    options?: { preserveAutopilotPrices?: boolean },
  ) {
    if (this.autopilotBalanceObserver) {
      this.autopilotBalanceObserver(
        connection,
        brokerOrders,
        rangeMeta,
        contradictedCodes,
        options,
      );
      return;
    }
    const account = this.morningAccount();
    if (!account || !connection.balance || !connection.status.complete || connection.status.phase !== 'ready')
      return;
    const nowMs = Date.now();
    const day = seoulDay(nowMs);
    const cfg = this.store.autopilotConfig();
    const effectiveLimit = Math.min(cfg.policy.dailyLossLimit, this.store.read().risk.dailyLoss);
    this.store.observeAutopilotLossLatch(
      account,
      day,
      connection.balance.totalEquity,
      effectiveLimit,
      new Date(nowMs).toISOString(),
      false,
    );
  }
  cancelProbeEnabled() { return this.approval?.cancelProbe === true; }
  private probeOrder(orders: PaperOrder[]) {
    const order = orders.find(row => row.requestId === this.approval?.requestId);
    if (!this.approval || !order || !order.brokerId || !order.organization || order.code !== (this.approval.code ?? '069500') || order.side !== 'buy' || order.price <= 0 || !withinApproval(this.approval, order.qty, order.price) || !['accepted', 'partial'].includes(order.status) || order.remaining <= 0) return undefined;
    return { ...order, brokerId: order.brokerId, organization: order.organization };
  }
  private probeExpiry(order: PaperOrder) {
    const approval = this.approval!;
    const close = approval.policy
      ? sessionBounds(approval.date, approval.policy.session, this.effectiveNoticeFor(approval.date))?.end ?? 0
      : Date.parse(approval.date + 'T15:30:00+09:00');
    return Math.min(Date.parse(order.createdAt) + (approval.policy?.observationSeconds ?? 120) * 1000, close);
  }
  private checkProbeWindow(order: PaperOrder) {
    this.checkWindow();
    const now = Date.now(), created = Date.parse(order.createdAt);
    if (order.tradeDate !== koreaDate() || order.tradeDate !== this.approval!.date.replaceAll('-', '') || !Number.isFinite(created) || now < created || now >= this.probeExpiry(order)) throw new KisNotSent('전량취소 검증 시간이 종료되었습니다.');
  }
  cancellation(orders: PaperOrder[]) {
    if (!this.cancelProbeEnabled()) return { candidate: null, reason: paperCapabilities.changeOrders.reason };
    const order = this.probeOrder(orders);
    if (!order || this.restoredApproval || this.store.paperAudit(order.requestId).some(a => a.action === 'cancel-attempt')) {
      return { candidate: null, reason: '이 실행에서 취소할 수 있는 승인 원주문이 없습니다.' };
    }
    try { this.checkProbeWindow(order); }
    catch { return { candidate: null, reason: '한정 전량취소 유효시간이 종료되었습니다.' }; }
    return { candidate: { requestId: order.requestId, expiresAt: new Date(this.probeExpiry(order)).toISOString() }, reason: '승인된 원주문의 미체결 잔량만 한 번 취소할 수 있습니다.' };
  }
  cancelProbe(id: string, reconcileFirst = false) {
    return this.enqueue(async () => {
      if ((this.restoredApproval && this.approval?.policy) || !this.cancelProbeEnabled() || id !== this.approval!.requestId) throw new Error('전량취소 검증 승인이 없습니다.');
      if (reconcileFirst) {
        if (this.cancellation(this.store.paperOrders()).candidate?.requestId !== id) throw new Error('현재 취소할 수 있는 승인 원주문이 없습니다.');
        await this.refreshInsideQueue(true);
      }
      const order = this.probeOrder(this.store.paperOrders());
      if (!order) throw new Error('승인된 미체결 원주문을 확인할 수 없습니다.');
      const check = () => this.checkProbeWindow(order);
      check();
      const pending: PaperOrder = { ...order, status: 'unknown', message: '전량취소 검증 시도. 최종 상태는 주문 조회로 확인하세요.' };
      this.store.claimPaperCancel(pending);
      this.riskOrders = null;
      try {
        await this.kis.cancelAll(order.brokerId, order.organization, check, {
          requestId: order.requestId,
        });
        pending.message = '전량취소 요청 접수. 취소 완료는 아직 확인되지 않았습니다.';
      } catch (error) {
        pending.message = error instanceof Error ? error.message : '전량취소 응답 불명';
      }
      this.store.savePaper(pending, { actor: 'system', action: 'cancel-response', before: 'unknown' });
      return pending;
    });
  }
  /**
   * `unknown_order` 강제 정지 직후 `PaperBroker.enqueue` 직렬 큐 내부에서 실행되는 제한된 읽기 전용 관측(`#531` Gap 1).
   * - `refreshInsideQueue`를 절대 호출하지 않고 `balance(true)` P2 + `dailyOrders` 전 페이지 P2(`AbortSignal`)만 직접 호출한다.
   * - `paper_orders.status === 'unknown'`을 유지하며 `broker_executions`·`position_owners`·`autopilot_claims`를 일절 변경하지 않는다.
   * - 부분 실패·타임아웃·미완료 시 절대 `observedCandidateCount: 0`으로 기록하지 않고 오류 상태로 분리 기록한다.
   */
  observeUnknownOrdersReadOnly(
    options: ObserveUnknownOrdersOptions,
  ): Promise<ObserveUnknownOrdersResult> {
    const readNowMs = options.now ?? (() => this.kis.currentTimeMs());
    const checkStillActive = (): boolean =>
      !options.signal?.aborted &&
      !this.kis.isShuttingDown() &&
      options.isStillValid() &&
      this.ledgerAccountFingerprint() === options.expectedAccountFingerprint;
    const abortedResult = (): ObserveUnknownOrdersResult => ({
      aborted: true,
      querySucceeded: false,
      activeUnknownCount: 0,
      allUniqueTerminal: false,
      summary: '자동 읽기 전용 대조가 취소되었습니다.',
      observedOrders: [],
    });

    return this.enqueue(async () => {
      if (!checkStillActive()) {
        return abortedResult();
      }
      const initialOrders = this.store.paperOrders();
      const initialUnknowns = initialOrders.filter((o) => o.status === 'unknown');
      const initialSendingCount = initialOrders.filter((o) => o.status === 'sending').length;
      if (initialUnknowns.length === 0) {
        if (initialSendingCount > 0) {
          return {
            aborted: false,
            querySucceeded: true,
            activeUnknownCount: 0,
            allUniqueTerminal: false,
            summary: `전송 중(sending) 미확정 주문 ${initialSendingCount}건 잔존 · 응답 확정 또는 재시작 대조 필요`,
            observedOrders: [],
          };
        }
        return {
          aborted: false,
          querySucceeded: true,
          activeUnknownCount: 0,
          allUniqueTerminal: true,
          summary: '미해결 응답 불명 주문 0건 (수동 복구 완료)',
          observedOrders: [],
        };
      }

      // Track A 경합 방어: KIS 조회(balance / dailyOrders) 착수 직전에 확인된 활성 unknown 주문 집합(queriedRequestIds)만 고정하여,
      // 비동기 HTTP 왕복 도중 다른 연결·요청에서 새로 sending -> unknown으로 전이된 주문이 조회 이전 스냅샷(0건 등)으로 오염되지 않도록 차단한다.
      const queriedRequestIds = new Set(initialUnknowns.map((o) => o.requestId));

      const rowsByDate = new Map<string, BrokerOrder[]>();
      try {
        const connection = await this.kis.balance(true, { signal: options.signal });
        if (!checkStillActive()) {
          return abortedResult();
        }
        if (
          !connection.balance ||
          !connection.status.complete ||
          connection.status.phase !== 'ready'
        ) {
          throw new Error(
            connection.status.error ?? 'KIS 잔고 전체 페이지 조회가 완료되지 않았습니다.',
          );
        }

        const postBalanceOrders = this.store.paperOrders();
        const postBalanceAllUnknowns = postBalanceOrders.filter((o) => o.status === 'unknown');
        const postBalanceUnknowns = postBalanceAllUnknowns.filter((o) =>
          queriedRequestIds.has(o.requestId),
        );
        const postBalanceUnqueriedCount =
          postBalanceAllUnknowns.length - postBalanceUnknowns.length;
        const postBalanceSendingCount = postBalanceOrders.filter((o) => o.status === 'sending').length;
        if (postBalanceUnknowns.length === 0) {
          if (postBalanceUnqueriedCount > 0) {
            return {
              aborted: false,
              querySucceeded: true,
              activeUnknownCount: postBalanceUnqueriedCount,
              allUniqueTerminal: false,
              summary: `조회 시작 후 신규 전환된 응답 불명 주문 ${postBalanceUnqueriedCount}건 잔존 · 후속 대조 필요`,
              observedOrders: [],
            };
          }
          if (postBalanceSendingCount > 0) {
            return {
              aborted: false,
              querySucceeded: true,
              activeUnknownCount: 0,
              allUniqueTerminal: false,
              summary: `전송 중(sending) 미확정 주문 ${postBalanceSendingCount}건 잔존 · 응답 확정 또는 재시작 대조 필요`,
              observedOrders: [],
            };
          }
          return {
            aborted: false,
            querySucceeded: true,
            activeUnknownCount: 0,
            allUniqueTerminal: true,
            summary: '미해결 응답 불명 주문 0건 (수동 복구 완료)',
            observedOrders: [],
          };
        }

        const uniqueTradeDates = [...new Set(postBalanceUnknowns.map((o) => o.tradeDate))].sort();
        for (const tradeDate of uniqueTradeDates) {
          const rows = await this.kis.dailyOrders(tradeDate, tradeDate, {
            priority: 'P2',
            signal: options.signal,
          });
          if (!checkStillActive()) {
            return abortedResult();
          }
          rowsByDate.set(tradeDate, rows);
        }
      } catch (err) {
        if (!checkStillActive()) {
          return abortedResult();
        }
        const failedAtIso = new Date(readNowMs()).toISOString();
        const rawErrMsg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message.trim()
            : 'KIS 읽기 전용 대조 조회 실패';
        const safeErrSummary = this.kis.redactSensitive(rawErrMsg).slice(0, 160);

        const errorObserved = this.store.runInImmediateTx(() => {
          if (!checkStillActive()) {
            return null;
          }
          const allTxUnknowns = this.store.paperOrders().filter((o) => o.status === 'unknown');
          const txUnknowns = allTxUnknowns.filter((o) => queriedRequestIds.has(o.requestId));
          const out: ObserveUnknownOrdersResult['observedOrders'] = [];
          for (const ord of txUnknowns) {
            // M2 & M4: 현재 시도의 실패 감사 레코드(auditObs)는 항상 순수한 실패 결과(attempt, outcome='error', 후보수 없음)로 기록하고,
            // 이전 시도에서 확보한 유일 양수 체결 기준점(firstUniqueExecution)이 있으면 주문 메타에만 비파괴 보존한다.
            const priorAnchor = extractReusableExecutionAnchor(ord.unknownObservation);
            const auditObs: import('../shared/model.ts').UnknownOrderObservation = {
              observedAt: failedAtIso,
              attempt: options.attempt,
              outcome: 'error',
              observedStatusHint: 'query_failed',
              errorSummary: safeErrSummary,
            };
            const orderObs: import('../shared/model.ts').UnknownOrderObservation = priorAnchor
              ? { ...auditObs, firstUniqueExecution: priorAnchor }
              : auditObs;
            const saved = this.store.recordUnknownOrderObservationInTx(
              ord.requestId,
              orderObs,
              auditObs,
            );
            if (saved) {
              out.push({
                requestId: saved.requestId,
                code: saved.code,
                side: saved.side,
                qty: saved.qty,
                observation: orderObs,
              });
            }
          }
          return { count: allTxUnknowns.length, out };
        });

        if (errorObserved === null) {
          return abortedResult();
        }
        return {
          aborted: false,
          querySucceeded: false,
          activeUnknownCount: errorObserved.count,
          allUniqueTerminal: false,
          summary: `${options.attempt}차 자동 읽기 전용 대조 미완료 (${safeErrSummary})`,
          errorMessage: safeErrSummary,
          observedOrders: errorObserved.out,
        };
      }

      const observedAtIso = new Date(readNowMs()).toISOString();
      const txOutcome = this.store.runInImmediateTx(() => {
        if (!checkStillActive()) {
          return null;
        }
        const allLocalOrders = this.store.paperOrdersAll();
        const txActiveOrders = this.store.paperOrders();
        const allTxUnknowns = txActiveOrders.filter((o) => o.status === 'unknown');
        const txUnknowns = allTxUnknowns.filter((o) => queriedRequestIds.has(o.requestId));
        const txUnqueriedUnknownCount = allTxUnknowns.length - txUnknowns.length;
        const txSendingCount = txActiveOrders.filter((o) => o.status === 'sending').length;
        if (txUnknowns.length === 0) {
          return {
            activeUnknownCount: allTxUnknowns.length,
            unqueriedUnknownCount: txUnqueriedUnknownCount,
            sendingCount: txSendingCount,
            allUniqueTerminal: txSendingCount === 0 && txUnqueriedUnknownCount === 0,
            missingDate: false,
            observedOrders: [] as ObserveUnknownOrdersResult['observedOrders'],
          };
        }
        if (txUnknowns.some((o) => !rowsByDate.has(o.tradeDate))) {
          return {
            activeUnknownCount: allTxUnknowns.length,
            unqueriedUnknownCount: txUnqueriedUnknownCount,
            sendingCount: txSendingCount,
            allUniqueTerminal: false,
            missingDate: true,
            observedOrders: [] as ObserveUnknownOrdersResult['observedOrders'],
          };
        }

        type PreMatch = {
          order: PaperOrder;
          kind: 'unique' | 'zero' | 'ambiguous' | 'inconsistent';
          rawCount?: number;
          uniqueRow?: BrokerOrder;
          brokerKey?: string;
        };
        const preMatches: PreMatch[] = [];
        const brokerKeyClaimCounts = new Map<string, number>();
        // R3 Major 1 보완: 관측·감사 레코드 쓰기는 조회 시작 시점 대상(txUnknowns / queriedRequestIds)에만 한정하되,
        // 브로커 행 경합 집계(brokerKeyClaimCounts)는 조회 도중 새로 전환된 미조회 unknown 및 전송 중(sending) 주문을 모두 포함해
        // 동일 조건 신규 주문이 공존할 때 기존 주문에 잘못된 유일 체결 지문(firstUniqueExecution)이 부여되지 않도록 Fail-Closed 차단한다.
        const txContendingOrders = txActiveOrders.filter(
          (o) => o.status === 'unknown' || o.status === 'sending',
        );

        for (const order of txContendingOrders) {
          const isQueriedTarget =
            order.status === 'unknown' && queriedRequestIds.has(order.requestId);
          const dateRows = rowsByDate.get(order.tradeDate);
          if (!dateRows) {
            continue;
          }
          if (order.brokerId) {
            const claimedByOther = allLocalOrders.some(
              (other) =>
                other.requestId !== order.requestId &&
                other.tradeDate === order.tradeDate &&
                other.brokerId &&
                sameId(other.brokerId, order.brokerId!) &&
                (!other.organization ||
                  !order.organization ||
                  sameId(other.organization, order.organization)),
            );
            const lookup = findUniqueManualResolutionBrokerRow(order, dateRows);
            if (lookup.invalidMatch) {
              if (isQueriedTarget) {
                preMatches.push({
                  order,
                  kind: 'inconsistent',
                });
              }
            } else if (claimedByOther || lookup.ambiguous) {
              if (isQueriedTarget) {
                preMatches.push({
                  order,
                  kind: 'ambiguous',
                  ...(lookup.ambiguous ? { rawCount: 2 } : {}),
                });
              }
            } else if (!lookup.row) {
              if (isQueriedTarget) {
                preMatches.push({ order, kind: 'zero', rawCount: 0 });
              }
            } else {
              const bKey = `${lookup.row.date}:${normalizeId(lookup.row.organization)}:${normalizeId(lookup.row.brokerId)}`;
              brokerKeyClaimCounts.set(bKey, (brokerKeyClaimCounts.get(bKey) ?? 0) + 1);
              if (isQueriedTarget) {
                preMatches.push({
                  order,
                  kind: 'unique',
                  rawCount: 1,
                  uniqueRow: lookup.row,
                  brokerKey: bKey,
                });
              }
            }
          } else {
            const unlinkedRows = dateRows.filter(
              (row) =>
                !allLocalOrders.some(
                  (other) =>
                    other.requestId !== order.requestId &&
                    other.tradeDate === row.date &&
                    other.brokerId &&
                    sameId(other.brokerId, row.brokerId) &&
                    (!other.organization || sameId(other.organization, row.organization)),
                ),
            );
            // M3: 동일 거래일·종목·방향의 미귀속 브로커 행 중 필수 수량·단가 등이 손상(quantityInconsistent === true)된 행이 있으면
            // 수량 동등 비교(matches)가 이를 배제해 미접수(0건)로 오분류하지 못하도록 즉시 손상·모호 상태로 Fail-Closed 분리한다.
            const hasInconsistentSameSymbolSide = unlinkedRows.some(
              (row) =>
                row.quantityInconsistent === true &&
                row.date === order.tradeDate &&
                row.code === order.code &&
                row.side === order.side,
            );
            const rawMatches = unlinkedRows.filter((row) => matches(order, row));
            const validMatches = recoveryCandidates(order, unlinkedRows);
            if (!hasInconsistentSameSymbolSide) {
              for (const vRow of validMatches) {
                const vKey = `${vRow.date}:${normalizeId(vRow.organization)}:${normalizeId(vRow.brokerId)}`;
                brokerKeyClaimCounts.set(vKey, (brokerKeyClaimCounts.get(vKey) ?? 0) + 1);
              }
            }
            if (!isQueriedTarget) {
              continue;
            }
            if (hasInconsistentSameSymbolSide) {
              preMatches.push({
                order,
                kind: 'inconsistent',
              });
            } else if (rawMatches.length === 0) {
              preMatches.push({ order, kind: 'zero', rawCount: 0 });
            } else if (rawMatches.length === 1 && validMatches.length === 1) {
              const uRow = validMatches[0]!;
              const bKey = `${uRow.date}:${normalizeId(uRow.organization)}:${normalizeId(uRow.brokerId)}`;
              preMatches.push({
                order,
                kind: 'unique',
                rawCount: 1,
                uniqueRow: uRow,
                brokerKey: bKey,
              });
            } else {
              preMatches.push({
                order,
                kind: 'ambiguous',
                ...(rawMatches.length >= 2 ? { rawCount: rawMatches.length } : {}),
              });
            }
          }
        }

        let allUniqueTerminal = txSendingCount === 0 && txUnqueriedUnknownCount === 0;
        const observedOrders: ObserveUnknownOrdersResult['observedOrders'] = [];

        for (const item of preMatches) {
          const isContended =
            item.kind === 'unique' &&
            item.brokerKey !== undefined &&
            (brokerKeyClaimCounts.get(item.brokerKey) ?? 0) > 1;
          const priorAnchor = extractReusableExecutionAnchor(item.order.unknownObservation);
          let auditObs: import('../shared/model.ts').UnknownOrderObservation;
          let orderObs: import('../shared/model.ts').UnknownOrderObservation;

          if (item.kind === 'unique' && item.uniqueRow && !isContended) {
            const uRow = item.uniqueRow;
            const validFillAmount =
              uRow.filled > 0 &&
              typeof uRow.fillAmount === 'number' &&
              Number.isSafeInteger(uRow.fillAmount) &&
              uRow.fillAmount > 0
                ? uRow.fillAmount
                : undefined;
            const hasPosReject = typeof uRow.rejectedQty === 'number' && uRow.rejectedQty > 0;
            const statusHint: import('../shared/model.ts').UnknownOrderObservedStatusHint =
              uRow.filled === item.order.qty
                ? 'filled'
                : uRow.cancelled ||
                    (typeof uRow.confirmedCancelQty === 'number' &&
                      uRow.confirmedCancelQty > 0 &&
                      uRow.remaining === 0)
                  ? 'cancelled'
                  : hasPosReject && uRow.remaining === 0
                    ? 'rejected'
                    : uRow.filled > 0
                      ? 'partial'
                      : 'accepted';
            const isTerminal =
              !uRow.quantityInconsistent &&
              (uRow.filled === item.order.qty || uRow.cancelled || hasPosReject);
            if (!isTerminal) {
              allUniqueTerminal = false;
            }

            let executionObservedAt: string | undefined;
            let nextAnchor = priorAnchor;
            if (uRow.filled > 0) {
              const sameAsPriorAnchor =
                priorAnchor !== undefined &&
                sameId(priorAnchor.brokerId, uRow.brokerId) &&
                sameId(priorAnchor.organization, uRow.organization) &&
                priorAnchor.filledQty === uRow.filled &&
                validFillAmount !== undefined &&
                priorAnchor.fillAmount === validFillAmount;
              executionObservedAt = sameAsPriorAnchor
                ? priorAnchor.executionObservedAt
                : observedAtIso;
              if (validFillAmount !== undefined) {
                nextAnchor = sameAsPriorAnchor
                  ? priorAnchor
                  : {
                      brokerId: uRow.brokerId,
                      organization: uRow.organization,
                      filledQty: uRow.filled,
                      fillAmount: validFillAmount,
                      executionObservedAt,
                      observedAt: observedAtIso,
                    };
              }
            }

            auditObs = {
              observedAt: observedAtIso,
              attempt: options.attempt,
              outcome: 'observed',
              observedCandidateCount: 1,
              observedBrokerId: uRow.brokerId,
              observedOrganization: uRow.organization,
              observedFilledQty: uRow.filled,
              observedRemainingQty: uRow.remaining,
              ...(validFillAmount !== undefined ? { observedFillAmount: validFillAmount } : {}),
              observedStatusHint: statusHint,
              ...(executionObservedAt !== undefined ? { executionObservedAt } : {}),
            };
            orderObs = nextAnchor ? { ...auditObs, firstUniqueExecution: nextAnchor } : auditObs;
          } else if (item.kind === 'inconsistent') {
            allUniqueTerminal = false;
            auditObs = {
              observedAt: observedAtIso,
              attempt: options.attempt,
              outcome: 'observed',
              observedStatusHint: 'ambiguous',
              errorSummary: '동일 거래일·종목·방향 브로커 주문 수량·필드 손상(quantityInconsistent) 감지',
            };
            orderObs = priorAnchor ? { ...auditObs, firstUniqueExecution: priorAnchor } : auditObs;
          } else if (item.kind === 'zero') {
            allUniqueTerminal = false;
            const hadPriorPositiveFill =
              priorAnchor !== undefined ||
              (item.order.unknownObservation?.outcome === 'observed' &&
                item.order.unknownObservation.observedCandidateCount === 1 &&
                (item.order.unknownObservation.observedFilledQty ?? 0) > 0);
            auditObs = {
              observedAt: observedAtIso,
              attempt: options.attempt,
              outcome: 'observed',
              observedCandidateCount: 0,
              observedStatusHint: hadPriorPositiveFill ? 'ambiguous' : 'unreceived_suspected',
              ...(hadPriorPositiveFill
                ? { errorSummary: '선행 체결 관측 후 재조회 불일치 · 수동 확인 필요' }
                : {}),
            };
            orderObs = priorAnchor ? { ...auditObs, firstUniqueExecution: priorAnchor } : auditObs;
          } else {
            allUniqueTerminal = false;
            auditObs = {
              observedAt: observedAtIso,
              attempt: options.attempt,
              outcome: 'observed',
              ...(item.rawCount !== undefined ? { observedCandidateCount: item.rawCount } : {}),
              observedStatusHint: 'ambiguous',
            };
            orderObs = priorAnchor ? { ...auditObs, firstUniqueExecution: priorAnchor } : auditObs;
          }

          const saved = this.store.recordUnknownOrderObservationInTx(
            item.order.requestId,
            orderObs,
            auditObs,
          );
          if (saved) {
            observedOrders.push({
              requestId: saved.requestId,
              code: saved.code,
              side: saved.side,
              qty: saved.qty,
              observation: orderObs,
            });
          }
        }

        return {
          activeUnknownCount: allTxUnknowns.length,
          unqueriedUnknownCount: txUnqueriedUnknownCount,
          sendingCount: txSendingCount,
          allUniqueTerminal: observedOrders.length > 0 && allUniqueTerminal,
          missingDate: false,
          observedOrders,
        };
      });

      if (txOutcome === null) {
        return abortedResult();
      }
      if (txOutcome.missingDate) {
        return {
          aborted: false,
          querySucceeded: false,
          activeUnknownCount: txOutcome.activeUnknownCount,
          allUniqueTerminal: false,
          summary: `${options.attempt}차 자동 읽기 전용 대조 미완료 (미조회 거래일 불명 주문 존재)`,
          errorMessage: '미조회 거래일 불명 주문 존재',
          observedOrders: [],
        };
      }
      if (txOutcome.observedOrders.length === 0) {
        if (txOutcome.unqueriedUnknownCount > 0) {
          return {
            aborted: false,
            querySucceeded: true,
            activeUnknownCount: txOutcome.activeUnknownCount,
            allUniqueTerminal: false,
            summary: `조회 시작 후 신규 전환된 응답 불명 주문 ${txOutcome.unqueriedUnknownCount}건 잔존 · 후속 대조 필요`,
            observedOrders: [],
          };
        }
        if (txOutcome.sendingCount > 0) {
          return {
            aborted: false,
            querySucceeded: true,
            activeUnknownCount: 0,
            allUniqueTerminal: false,
            summary: `전송 중(sending) 미확정 주문 ${txOutcome.sendingCount}건 잔존 · 응답 확정 또는 재시작 대조 필요`,
            observedOrders: [],
          };
        }
        return {
          aborted: false,
          querySucceeded: true,
          activeUnknownCount: 0,
          allUniqueTerminal: true,
          summary: '미해결 응답 불명 주문 0건 (수동 복구 완료)',
          observedOrders: [],
        };
      }

      const detailParts = txOutcome.observedOrders.map((entry) => {
        const o = entry.observation;
        const sideKo = entry.side === 'buy' ? '매수' : '매도';
        if (o.observedCandidateCount === 1 && o.observedBrokerId) {
          const hintKo =
            o.observedStatusHint === 'filled'
              ? `전량 체결(${o.observedFilledQty ?? entry.qty}주)`
              : o.observedStatusHint === 'partial'
                ? `부분 체결(${o.observedFilledQty ?? 0}/${entry.qty}주)`
                : o.observedStatusHint === 'cancelled'
                  ? '취소 확인'
                  : o.observedStatusHint === 'rejected'
                    ? '거부 확인'
                    : `접수 확인(잔량 ${o.observedRemainingQty ?? entry.qty}주)`;
          return `${entry.code} ${sideKo} ${entry.qty}주 → 유일 후보 1건(${hintKo})`;
        }
        if (o.observedCandidateCount === 0) {
          if (o.firstUniqueExecution !== undefined || o.observedStatusHint === 'ambiguous') {
            return `${entry.code} ${sideKo} ${entry.qty}주 → 선행 체결 관측 후 재조회 불일치 · 수동 확인 필요`;
          }
          return `${entry.code} ${sideKo} ${entry.qty}주 → 브로커 일치 후보 0건(미접수 의심·추가 확인 필요)`;
        }
        if (o.errorSummary) {
          return `${entry.code} ${sideKo} ${entry.qty}주 → 브로커 손상·불일치 행 감지(미접수 판정 보류)`;
        }
        return `${entry.code} ${sideKo} ${entry.qty}주 → 다중/모호 후보(${o.observedCandidateCount ?? '모호'}건)`;
      });
      const unqueriedNote =
        txOutcome.unqueriedUnknownCount > 0
          ? ` · 조회 중 신규 불명 주문 ${txOutcome.unqueriedUnknownCount}건 후속 확인 필요`
          : '';
      const sendingNote =
        txOutcome.sendingCount > 0 ? ` · 전송 중(sending) ${txOutcome.sendingCount}건 잔존` : '';
      const summary = `${options.attempt}차 자동 읽기 전용 대조 완료 (${detailParts.join('; ')}${unqueriedNote}${sendingNote}) · 수동 복구 확정 필요`;
      return {
        aborted: false,
        querySucceeded: true,
        activeUnknownCount: txOutcome.activeUnknownCount,
        allUniqueTerminal: txOutcome.allUniqueTerminal,
        summary,
        observedOrders: txOutcome.observedOrders,
      };
    });
  }

  inspectRecovery(id: string) {
    return this.enqueue(async () => {
      const order = this.recoverableUnknown(id);
      const connection = await this.kis.balance(true); const rows = await this.kis.dailyOrders(order.tradeDate);
      const snapshot = evidence(order.tradeDate, rows, connection);
      const audit = this.store.appendPaperAudit({ requestId: id, actor: 'local-user', action: 'recovery-inspect', before: 'unknown', after: 'unknown', evidence: snapshot });
      if (!order.brokerId) {
        const numberlessElig = evaluateManualResolutionEligibility(order, undefined);
        return {
          order,
          evidenceId: audit.id,
          evidence: snapshot,
          candidates: recoveryCandidates(order, rows),
          manualResolutionRequired: false,
          allowedOutcomes: numberlessElig.allowedOutcomes,
          message: '주문번호·거래일·종목·방향·수량·가격을 확인하세요. 조회에 없다는 이유로 불명을 해제하지 않습니다.',
        };
      }
      const { row: exactRow } = findUniqueManualResolutionBrokerRow(order, rows);
      const previewReconciled = exactRow ? reconciled(order, exactRow) : undefined;
      const autoResolvable = previewReconciled !== undefined && previewReconciled.status !== 'unknown';
      const manualElig = evaluateManualResolutionEligibility(order, exactRow);
      const manualResolutionAllowed = !autoResolvable && manualElig.eligible;
      const previewOrder: PaperOrder =
        previewReconciled !== undefined
          ? {
              ...previewReconciled,
              status: 'unknown',
              message: order.message,
            }
          : order;
      return {
        order: previewOrder,
        evidenceId: audit.id,
        evidence: snapshot,
        candidates: exactRow ? [exactRow] : [],
        manualResolutionRequired: manualResolutionAllowed,
        allowedOutcomes: manualElig.allowedOutcomes,
        message: autoResolvable
          ? '브로커 대조 근거가 확인되었습니다. 확인 후 상태를 복구하세요.'
          : manualResolutionAllowed
            ? `주문번호가 있는 불명 주문(브로커 실존 행 확인 · 잔량 0 · 미체결 사유 수동 대조 필요)입니다. KIS 모의 앱·HTS 대조 후 확정 결과(${manualElig.allowedOutcomes.join(' 또는 ')})와 사유 메모를 지정해 안전 종결할 수 있습니다.`
            : '주문번호에 해당하는 유효 브로커 주문 행이 없거나 수량이 모순되어 불명을 유지합니다.',
      };
    });
  }
  confirmRecovery(raw: PaperRecoveryInput) {
    const input = paperRecoveryInput.parse(raw);
    return this.enqueue(async () => {
      const audit = this.store.paperAudit(input.id);
      const prior = audit.find(row => row.action === 'recovery-confirm' && row.recovery?.evidenceId === input.evidenceId);
      if (prior) {
        if (
          !sameId(prior.recovery!.brokerId, input.brokerId) ||
          !sameId(prior.recovery!.organization, input.organization) ||
          prior.recovery!.resolution !== input.resolution
        ) {
          throw new Error('동일 복구 근거의 주문번호·조직번호 또는 확정 상태가 다릅니다.');
        }
        return this.store.findPaperOrder(input.id)!;
      }
      const order = this.recoverableUnknown(input.id);
      const inspected = audit.find(
        row => row.id === input.evidenceId && row.action === 'recovery-inspect' && row.actor === 'local-user',
      );
      const validity = this.timingPolicy?.recoverySeconds ?? 300;
      if (!inspected?.evidence || Date.now() - Date.parse(inspected.at) > validity * 1000 || Date.now() < Date.parse(inspected.at)) throw new Error(`복구 근거가 없거나 ${validity === 300 ? '5분' : validity + '초'} 유효기간이 지났습니다. 다시 조회하세요.`);

      // m2 보강: confirmRecovery 3경로에서 broker_executions 모순 감지 시 예외로 롤백하지 않고 reconcile_contradiction 경보 + buyHalt 래치를 먼저 영속 커밋한 뒤 예외를 던진다.
      const runConfirmTxWithContradictionPersistence = (params: {
        accountFingerprint: string;
        nextOrder: PaperOrder;
        targetRow: BrokerOrder;
        observation: PaperEvidence;
        evidenceRows: BrokerOrder[];
        connection: ConnectionState;
        recoveryMeta: NonNullable<import('../shared/model.ts').PaperAudit['recovery']>;
      }): PaperOrder => {
        const {
          accountFingerprint,
          nextOrder,
          targetRow,
          observation,
          evidenceRows,
          connection,
          recoveryMeta,
        } = params;
        let postCommitSig: { key: string; signature: string } | null = null;
        let postCommitObserver = false;

        const executionObservedAt = resolveConfirmExecutionObservedAt(
          order,
          targetRow,
          observation.observedAt,
        );

        const txResult = this.store.runInImmediateTx(() => {
          const execRes = this.store.reconcileBrokerExecutionInTx({
            accountFingerprint,
            local: nextOrder,
            row: targetRow,
            observedAt: executionObservedAt,
          });
          if (execRes.status === 'pending_zero_amt') {
            this.store.update((state) =>
              record(
                state,
                '브로커 체결금액 0원 응답 1회 유예',
                `${execRes.detail} · 복구 확정을 보류하고 다음 조회 후 다시 시도하세요.`,
                'warning',
                { environment: 'kis-paper', target: 'orders', requestId: order.requestId },
              ),
            );
            return { ok: false as const, detail: execRes.detail };
          }
          if (execRes.status === 'contradiction') {
            const { newlyLocked } = this.store.latchExecutionContradictionBuyHaltInTx({
              accountFingerprint,
              reason: execRes.detail,
              tradeDate: targetRow.date,
              brokerId: normalizeId(targetRow.brokerId),
              requestId: order.requestId,
              nowIso: observation.observedAt,
            });
            const signature = JSON.stringify([
              'exec_contradiction',
              execRes.reasonCode,
              targetRow.filled,
              targetRow.fillAmount ?? (targetRow.fillAmountProvidedZero ? 0 : null),
              targetRow.remaining,
              targetRow.cancelled,
            ]);
            if (newlyLocked || this.lastContradictionByRequest.get(order.requestId) !== signature) {
              postCommitSig = { key: order.requestId, signature };
              if (
                this.store.recordContradictionSignatureIfChanged(
                  order.requestId,
                  signature,
                  observation.observedAt,
                  { accountFingerprint, forceEmit: newlyLocked },
                )
              ) {
                this.store.appendPaperAudit({
                  requestId: order.requestId,
                  actor: 'system',
                  action: 'reconcile_contradiction',
                  before: 'unknown',
                  after: 'unknown',
                  evidence: observation,
                });
                this.store.update((state) =>
                  record(
                    state,
                    '체결 원장 누적·차분 모순 감지',
                    `${execRes.detail} · 복구 확정을 차단하고 계좌 신규 매수를 Fail-Closed 잠금했습니다.`,
                    'error',
                    { environment: 'kis-paper', target: 'orders', requestId: order.requestId },
                  ),
                );
                postCommitObserver = true;
              }
            }
            return { ok: false as const, detail: execRes.detail };
          }
          this.store.savePaper(nextOrder, {
            actor: 'local-user',
            action: 'recovery-confirm',
            before: 'unknown',
            evidence: observation,
            recovery: recoveryMeta,
          });
          this.store.resolvePendingForeignOrderMatchInTx({
            accountFingerprint,
            tradeDate: targetRow.date,
            organization: targetRow.organization,
            brokerId: targetRow.brokerId,
          });
          this.debugReconcileStepHook?.('after_broker_executions');
          this.observeAutopilotLoss(connection, evidenceRows);
          if (
            this.kis.configured() &&
            connection.balance &&
            connection.status.complete &&
            connection.status.phase === 'ready'
          ) {
            if (!this.autopilotBalanceObserver) {
              this.store.reconcileDisarmedAutopilotPositions(
                accountFingerprint,
                connection.balance.positions,
                observation.observedAt,
                evidenceRows,
              );
            }
            this.store.syncPositionOwnersWithBalanceInTx({
              accountFingerprint,
              heldPositions: connection.balance.positions,
              brokerOrders: evidenceRows,
              seedUntrackedHoldings: Boolean(this.autopilotBalanceObserver),
              nowIso: observation.observedAt,
            });
          }
          this.debugReconcileStepHook?.('after_position_owners');
          this.debugReconcileStepHook?.('after_autopilot_positions');
          return { ok: true as const };
        });

        if (postCommitSig !== null) {
          const committedSig: { key: string; signature: string } = postCommitSig;
          this.lastContradictionByRequest.set(committedSig.key, committedSig.signature);
        }
        if (postCommitObserver) {
          this.autopilotContradictionObserver?.(order, targetRow);
          if (!txResult.ok) {
            this.notifier?.notifyP0({
              eventType: 'reconcile_contradiction',
              entityKey: order.requestId,
              title: '체결 원장 누적·차분 모순 감지(복구 차단)',
              detail: `${txResult.detail} · 복구 확정을 차단하고 계좌 신규 매수를 Fail-Closed 잠금했습니다.`,
              severity: 'critical',
            });
          }
        }
        if (!txResult.ok) {
          throw new Error(txResult.detail);
        }
        return nextOrder;
      };

      // ① brokerId가 없는 numberlessUnknown 주문은 기존 유일 후보·최신 브로커 근거 계약만 허용하며 수동 종결 진입을 원천 차단
      if (!order.brokerId) {
        if (input.resolution !== undefined) {
          throw new Error('주문번호(brokerId)가 없는 응답 불명 주문은 수동 종결(cancelled/rejected)을 사용할 수 없습니다. 유일 복구 후보 연결만 허용됩니다.');
        }
        const selected = recoveryCandidates(order, inspected.evidence.orders);
        if (selected.length !== 1 || !sameId(selected[0].brokerId, input.brokerId) || !sameId(selected[0].organization, input.organization)) throw new Error('일치하는 복구 후보가 유일하지 않거나 선택한 주문이 다릅니다. 불명을 유지합니다.');
        const connection = await this.kis.balance(true); const rows = await this.kis.dailyOrders(order.tradeDate);
        const candidates = recoveryCandidates(order, rows);
        const row = candidates.length === 1 ? candidates[0] : undefined;
        if (!row || !sameId(row.brokerId, input.brokerId) || !sameId(row.organization, input.organization) || row.filled < selected[0].filled) throw new Error('최신 조회가 복구 근거와 일치하지 않습니다. 불명을 유지합니다.');
        if (this.store.paperOrdersAll().some(other => other.requestId !== input.id && other.tradeDate === row.date && other.brokerId && sameId(other.brokerId, row.brokerId) && (!other.organization || sameId(other.organization, row.organization)))) throw new Error('이미 다른 로컬 주문에 연결된 주문번호입니다.');
        const observation = evidence(order.tradeDate, rows, connection);
        const seededOrder = mergeBrokerObservationBaseline(order, selected[0], row);
        const next = reconciled(seededOrder, row);
        const accountFingerprint = this.ledgerAccountFingerprint();
        return runConfirmTxWithContradictionPersistence({
          accountFingerprint,
          nextOrder: next,
          targetRow: row,
          observation,
          evidenceRows: rows,
          connection,
          recoveryMeta: {
            evidenceId: input.evidenceId,
            brokerId: row.brokerId,
            organization: row.organization,
          },
        });
      }

      if (!sameId(order.brokerId, input.brokerId) || (order.organization && !sameId(order.organization, input.organization))) {
        throw new Error('저장된 주문번호·조직번호와 요청 입력이 일치하지 않습니다. 불명을 유지합니다.');
      }
      if (
        this.store.paperOrdersAll().some(
          other =>
            other.requestId !== input.id &&
            other.tradeDate === order.tradeDate &&
            other.brokerId &&
            sameId(other.brokerId, input.brokerId) &&
            (!other.organization || sameId(other.organization, input.organization)),
        )
      ) {
        throw new Error('이미 다른 로컬 주문에 연결된 주문번호입니다.');
      }

      const connection = await this.kis.balance(true);
      const rows = await this.kis.dailyOrders(order.tradeDate);
      const observation = evidence(order.tradeDate, rows, connection);

      // inspectRecovery와 동일한 단일 후보 식별 함수(findUniqueManualResolutionBrokerRow)로 유일성 검증
      const inspectedLookup = findUniqueManualResolutionBrokerRow(order, inspected.evidence.orders);
      const liveLookup = findUniqueManualResolutionBrokerRow(order, rows);
      if (
        inspectedLookup.ambiguous ||
        liveLookup.ambiguous ||
        inspectedLookup.invalidMatch ||
        liveLookup.invalidMatch
      ) {
        throw new Error('브로커 주문번호 대조 결과가 유일하지 않거나 주문 속성·수량이 모순됩니다. 불명을 유지합니다.');
      }

      const inspectedRow = inspectedLookup.row;
      const liveRow = liveLookup.row;
      // ② 최신 브로커 조회(dailyOrders) 및 inspect 스냅샷에 유일한 해당 brokerId 행이 실제로 존재해야 함
      if (!liveRow || !inspectedRow) {
        throw new Error('최신 브로커 조회에서 해당 주문번호 행이 확인되지 않아 복구 또는 수동 종결할 수 없습니다. 불명을 유지합니다.');
      }
      if (
        !sameId(inspectedRow.organization, input.organization) ||
        !sameId(liveRow.organization, input.organization) ||
        liveRow.filled < inspectedRow.filled
      ) {
        throw new Error('최신 조회가 복구 근거 또는 기존 체결수량과 모순됩니다. 불명을 유지합니다.');
      }

      if (input.resolution === undefined) {
        const seededOrder = mergeBrokerObservationBaseline(order, inspectedRow, liveRow);
        const autoNext = reconciled(seededOrder, liveRow);
        if (autoNext.status === 'unknown') {
          throw new Error('잔량 0·취소 근거 미비 주문입니다. 브로커 앱 대조 후 확정 결과(resolution: cancelled 또는 rejected)와 사유(reason)를 함께 지정하세요.');
        }
        const accountFingerprint = this.ledgerAccountFingerprint();
        return runConfirmTxWithContradictionPersistence({
          accountFingerprint,
          nextOrder: autoNext,
          targetRow: liveRow,
          observation,
          evidenceRows: rows,
          connection,
          recoveryMeta: {
            evidenceId: input.evidenceId,
            brokerId: liveRow.brokerId,
            organization: liveRow.organization,
          },
        });
      }

      // ③·④ inspectRecovery와 동일한 단일 판정 함수(evaluateManualResolutionEligibility)로 적합성 및 허용 결과 검증
      const inspectedElig = evaluateManualResolutionEligibility(order, inspectedRow);
      const liveElig = evaluateManualResolutionEligibility(order, liveRow);
      if (!inspectedElig.eligible) {
        throw new Error(
          inspectedElig.reason ??
            '브로커에 전량 체결 또는 미체결 잔량(remaining > 0)이 확인되어 수동 취소·거부로 종결할 수 없습니다.',
        );
      }
      if (!liveElig.eligible) {
        throw new Error(
          liveElig.reason ??
            '브로커에 전량 체결 또는 미체결 잔량(remaining > 0)이 확인되어 수동 취소·거부로 종결할 수 없습니다.',
        );
      }
      const allowedOutcomes = liveElig.allowedOutcomes.filter(outcome =>
        inspectedElig.allowedOutcomes.includes(outcome),
      );
      if (!allowedOutcomes.includes(input.resolution)) {
        if (input.resolution === 'rejected') {
          throw new Error('브로커 조회에 취소 확인 근거가 존재하여 거부(rejected)로 모순 종결할 수 없습니다.');
        }
        throw new Error('브로커 조회에 거부 수량 근거가 존재하여 취소(cancelled)로 모순 종결할 수 없습니다.');
      }

      // 부분체결(filled, fillAmount, remaining) 및 브로커 원수량(confirmedCancelQty, rejectedQty) 무손상 보존
      const seededManualOrder = mergeBrokerObservationBaseline(order, inspectedRow, liveRow);
      const finalFilled = liveRow.filled;
      const unresolvedRemainder = order.qty - finalFilled;
      const preservedFillAmount = resolveConsistentFillAmount(
        finalFilled,
        liveRow,
        inspectedRow,
        order,
      );
      const brokerSuppliesDisposition =
        liveRow.confirmedCancelQty !== undefined ||
        liveRow.rejectedQty !== undefined ||
        inspectedRow.confirmedCancelQty !== undefined ||
        inspectedRow.rejectedQty !== undefined;
      const candidateCancelQty =
        liveRow.confirmedCancelQty !== undefined
          ? liveRow.confirmedCancelQty
          : liveRow.filled === seededManualOrder.filled && liveRow.remaining === seededManualOrder.remaining
            ? seededManualOrder.confirmedCancelQty
            : undefined;
      const candidateRejectQty =
        liveRow.rejectedQty !== undefined
          ? liveRow.rejectedQty
          : liveRow.filled === seededManualOrder.filled && liveRow.remaining === seededManualOrder.remaining
            ? seededManualOrder.rejectedQty
            : undefined;
      const candidateSum =
        finalFilled +
        liveRow.remaining +
        (candidateCancelQty ?? 0) +
        (candidateRejectQty ?? 0);
      const hasPositiveCandidateDisposition =
        (candidateCancelQty ?? 0) > 0 || (candidateRejectQty ?? 0) > 0;
      const localOnlyContradictsResolution =
        !brokerSuppliesDisposition &&
        ((input.resolution === 'rejected' &&
          (candidateCancelQty ?? 0) > 0 &&
          (candidateRejectQty ?? 0) === 0) ||
          (input.resolution === 'cancelled' &&
            (candidateRejectQty ?? 0) > 0 &&
            (candidateCancelQty ?? 0) === 0));
      const candidateDispositionValid =
        !localOnlyContradictsResolution &&
        candidateSum <= order.qty &&
        (!hasPositiveCandidateDisposition || candidateSum === order.qty);
      const rawCancelQty = candidateDispositionValid ? candidateCancelQty : liveRow.confirmedCancelQty;
      const rawRejectQty = candidateDispositionValid ? candidateRejectQty : liveRow.rejectedQty;
      const hasAnyBrokerDispositionField = rawCancelQty !== undefined || rawRejectQty !== undefined;

      const {
        fillAmount: _fa,
        confirmedCancelQty: _cc,
        rejectedQty: _rj,
        resolvedBrokerSignature: _rbs,
        ...baseOrder
      } = order;
      const resolvedOrg = liveRow.organization;
      const resolvedBrokerId = liveRow.brokerId;
      const next: PaperOrder = {
        ...baseOrder,
        brokerId: resolvedBrokerId,
        organization: resolvedOrg,
        filled: finalFilled,
        remaining: liveRow.remaining,
        resolvedBrokerSignature: brokerResolutionSignature(liveRow),
        ...(preservedFillAmount !== undefined ? { fillAmount: preservedFillAmount } : {}),
        ...(hasAnyBrokerDispositionField
          ? {
              ...(rawCancelQty !== undefined ? { confirmedCancelQty: rawCancelQty } : {}),
              ...(rawRejectQty !== undefined ? { rejectedQty: rawRejectQty } : {}),
            }
          : input.resolution === 'cancelled'
            ? { confirmedCancelQty: unresolvedRemainder }
            : { rejectedQty: unresolvedRemainder }),
        status: input.resolution,
        message: `운영자 브로커 대조 확정(${input.resolution === 'cancelled' ? '취소' : '거부'}): ${input.reason}`,
      };
      const finalPositiveDisposition =
        (next.confirmedCancelQty ?? 0) > 0 || (next.rejectedQty ?? 0) > 0;
      const finalTotalQty =
        next.filled +
        next.remaining +
        (next.confirmedCancelQty ?? 0) +
        (next.rejectedQty ?? 0);
      if (
        finalTotalQty > next.qty ||
        (finalPositiveDisposition && finalTotalQty !== next.qty)
      ) {
        throw new Error('수동 종결 주문의 수량 보존식(체결+잔량+취소+거부<=주문수량)을 위반하여 저장을 차단합니다.');
      }
      const accountFingerprint = this.ledgerAccountFingerprint();
      return runConfirmTxWithContradictionPersistence({
        accountFingerprint,
        nextOrder: next,
        targetRow: liveRow,
        observation,
        evidenceRows: rows,
        connection,
        recoveryMeta: {
          evidenceId: input.evidenceId,
          brokerId: resolvedBrokerId,
          organization: resolvedOrg,
          resolution: input.resolution,
          reason: input.reason,
        },
      });
    });
  }
  private recoverableUnknown(id: string) {
    const order = this.store.paperOrders().find(row => row.requestId === id);
    if (!order || order.status !== 'unknown') throw new Error('응답 불명 상태의 주문만 명시적 복구할 수 있습니다.');
    return order;
  }
  async submit(request: PaperOrderInput, checkSignal?: (minimumWaitMs?: number, signalCtx?: AutopilotSignalCheckContext) => void, strategy?: PaperOrder['strategy'], morning?: { report:MorningReport; candidate:MorningCandidate; account:string }, autopilot?: AutopilotSubmitContext): Promise<PaperOrder> {
    return this.enqueue(async () => {
      let input = request;
      const policy = this.approval?.policy;
      const ceiling = 'priceMode' in request ? request.price : undefined;
      if ((ceiling !== undefined) !== (policy?.priceMode === 'cappedCurrent') ||
          (ceiling !== undefined && (ceiling !== policy?.limitPrice || request.side !== 'buy')))
        throw new KisNotSent('재조회 현재가 주문은 계약과 동일한 매수 단가 상한을 명시해야 합니다.');
      const market = 'orderType' in input && input.orderType === 'market';
      if (this.contract && (!strategy || market !== (this.strategyOrderType === 'market'))) throw new KisNotSent('고정한 주문 방식의 전략 계약 주문만 허용됩니다.');
      const isAutopilotRegularSessionOpen = (ctx: AutopilotSubmitContext): boolean => {
        const nowMs = this.kis.currentTimeMs();
        if (seoulDay(nowMs) !== ctx.day) return false;
        const hours = resolveConfirmedKrxHours(
          ctx.day,
          this.effectiveNoticeFor(ctx.day, ctx.exchangeNotice),
        );
        if (!hours) return false;
        const startMs = Date.parse(`${ctx.day}T${hours.open}:00+09:00`);
        const endMs = Date.parse(`${ctx.day}T${hours.close}:00+09:00`);
        return Number.isFinite(startMs) && Number.isFinite(endMs) && nowMs >= startMs && nowMs < endMs;
      };
      let riskHaltedDuringReserve = false;
      let signalInvalidatedWithoutPenalty = false;
      let assertLeaseOwnershipStillValid: (() => void) | undefined;
      const markSignalInvalidatedWithoutPenalty = () => {
        signalInvalidatedWithoutPenalty = true;
      };
      const runSignalCheck = (
        minimumWaitMs?: number,
        stage: AutopilotSignalCheckContext['stage'] = 'pre',
        latestBrokerQuote?: KisQuote,
      ) => {
        assertLeaseOwnershipStillValid?.();
        if (!checkSignal) return;
        try {
          checkSignal(minimumWaitMs, {
            stage,
            ...(latestBrokerQuote !== undefined ? { latestBrokerQuote } : {}),
            markSignalInvalidatedWithoutPenalty,
          });
        } catch (err) {
          if (err instanceof AccountLeaseLostError) {
            autopilot?.onLeaseLost?.(err.message);
            throw err;
          }
          if (err instanceof AutopilotSignalInvalidatedNotSent) {
            signalInvalidatedWithoutPenalty = true;
          }
          if (autopilot && !(err instanceof KisFailure)) {
            throw new KisNotSent(err instanceof Error ? err.message : '자율 운용 신호 검증 중단');
          }
          throw err;
        }
      };
      const isAutopilotExitIntent = (
        intent: PaperAutopilotOrderIntent,
      ): intent is Exclude<PaperAutopilotOrderIntent, 'entry'> =>
        intent === 'protective_exit' || intent === 'take_profit_exit' || intent === 'rule_exit';
      const checkAutopilotPre = (stage: 'pre' | 'reserve' | 'dispatch' = 'pre') => {
        if (!autopilot) return;
        if (autopilot.capability !== AUTOPILOT_SUBMIT_CAPABILITY) {
          throw new KisNotSent('자율 모의매매 내부 권한 검증에 실패했습니다.');
        }
        if (this.approval || this.contract || strategy || morning || autopilot.account !== this.morningAccount()) {
          throw new KisNotSent('전용 실행 모드 또는 타 실행 경로에서는 자율 모의매매 주문을 전송할 수 없습니다.');
        }
        if (!checkSignal) {
          throw new KisNotSent('자율 모의매매 신호 검증 콜백이 필요합니다.');
        }
        if (this.store.read().risk.halted) {
          if (stage === 'reserve') {
            riskHaltedDuringReserve = true;
          }
          autopilot.onRiskHalted?.();
          throw new KisNotSent('신규 주문 정지 상태입니다.');
        }
        if (!isAutopilotRegularSessionOpen(autopilot)) {
          throw new KisNotSent('KRX 정규장 개장 시간창 밖이어서 자율 주문을 미전송 종결합니다.');
        }
        const latestAutopilotCfg = this.store.autopilotConfig();
        if (
          autopilot.policy.executionMode !== 'live_paper' ||
          latestAutopilotCfg.policy.executionMode !== 'live_paper'
        ) {
          throw new KisNotSent('자율 모의매매가 shadow 모드로 전환되어 주문을 미전송 종결합니다.');
        }
        if (latestAutopilotCfg.revision !== autopilot.expectedPolicyRevision) {
          throw new KisNotSent('주문 준비 중 자율 운용 정책 리비전이 변경되어 주문을 미전송 종결합니다.');
        }
        if (stage !== 'dispatch') {
          const guard = this.store.checkAutopilotOrderGuard(
            autopilot.account,
            autopilot.day,
            input.code,
            autopilot.intent,
            this.kis.currentTimeMs(),
          );
          if (!guard.ok) {
            throw new KisNotSent(guard.reason);
          }
        }
        if (input.side === 'buy' && autopilot.intent !== 'entry') {
          throw new KisNotSent('자율 모의매매 매수 의도 계약이 일치하지 않습니다.');
        }
        if (input.side === 'buy' && autopilot.isRealtimeHalted?.() === true) {
          throw new KisNotSent('실시간 거래정지·변동성완화장치(VI)가 감지되어 자율 신규 매수를 보류합니다.');
        }
        if (input.side === 'sell' && !isAutopilotExitIntent(autopilot.intent)) {
          throw new KisNotSent('자율 모의매매 매도 의도 계약이 일치하지 않습니다.');
        }
        if (
          autopilot.singleShareLiquidationOverride === true &&
          (input.side !== 'sell' || input.qty !== 1 || !isAutopilotExitIntent(autopilot.intent))
        ) {
          throw new KisNotSent('1주 보유 청산 한도 예외 계약이 주문 조건과 일치하지 않습니다.');
        }
        if (
          input.side === 'sell' &&
          (autopilot.signalPriceObsSeq !== undefined ||
            autopilot.expectedPositionGeneration !== undefined)
        ) {
          const latestSellPos = this.store.autopilotPosition(autopilot.account, input.code);
          if (
            !latestSellPos ||
            !latestSellPos.managedByAutopilot ||
            latestSellPos.qty <= 0 ||
            (latestSellPos.managedQty ?? 0) <= 0
          ) {
            signalInvalidatedWithoutPenalty = true;
            throw new KisNotSent(
              '전송 직전 자율 관리 보유 포지션이 이미 청산·해제되어 매도 전송을 취소합니다.',
            );
          }
          if (
            autopilot.expectedPositionGeneration !== undefined &&
            latestSellPos.positionGeneration !== autopilot.expectedPositionGeneration
          ) {
            signalInvalidatedWithoutPenalty = true;
            throw new KisNotSent(
              '전송 직전 포지션 세대가 변경되어 이전 세대의 매도 전송을 취소합니다.',
            );
          }
          if (
            autopilot.intent === 'protective_exit' &&
            autopilot.signalPriceObsSeq !== undefined &&
            (latestSellPos.priceObsSeq ?? 0) > autopilot.signalPriceObsSeq &&
            latestSellPos.currentPrice !== null &&
            latestSellPos.currentPrice > latestSellPos.effectiveStopPrice
          ) {
            signalInvalidatedWithoutPenalty = true;
            throw new KisNotSent(
              `전송 직전 최신 관측가(${latestSellPos.currentPrice}원)가 유효 손절선(${latestSellPos.effectiveStopPrice}원) 위로 회복되어 보호매도를 취소합니다.`,
            );
          }
        }
        if (market) {
          const validMarketBuy = input.side === 'buy' && autopilot.policy.buyOrderMode === 'market';
          const validMarketSell = input.side === 'sell' && autopilot.intent === 'protective_exit';
          if (!validMarketBuy && !validMarketSell) {
            throw new KisNotSent('자율 모의매매 시장가 허용 조건과 일치하지 않습니다.');
          }
          if (input.price !== 0) {
            throw new KisNotSent('시장가 주문 단가는 0원이어야 합니다.');
          }
        } else if (!Number.isSafeInteger(input.price) || input.price <= 0) {
          throw new KisNotSent('지정가 주문 단가를 확인하세요.');
        }
      };
      checkAutopilotPre('pre');
      const existing = this.store.findPaperOrder(input.requestId);
      if (existing) {
        if (existing.strategy?.id !== strategy?.id || existing.strategy?.revision !== strategy?.revision
          || existing.strategy?.event !== strategy?.event || existing.strategy?.signal !== strategy?.signal) throw new PaperLocalRejectedError('동일 요청 ID의 전략 출처가 다릅니다.');
        if (!samePaperIntent(existing, request)) throw new PaperLocalRejectedError('동일 요청 ID의 주문 내용이 다릅니다.');
        return existing;
      }
      const isAutomatedOrder = Boolean(autopilot || morning || strategy || this.contract);
      /**
       * 계좌 신규 매수 Fail-Closed 게이트:
       * - 체결·소유자 모순(`executionBuyHalt`): 모든 매수 차단
       * - 미확인 외부 주문(`foreign_order`) 및 미해소 격리 수량(`probation`, `m2`):
       *   `autopilot`·`morning`·`strategy`·`contract` 전 자동 매수 경로 일관 차단(수동 매수 제외 · 보호매도 허용).
       *   (`probation`의 프로덕션 생성 경로인 `paper_probation` 실행기는 Phase 2 `#346`에서 연결된다.)
       */
      const assertBuyGates = () => {
        if (input.side !== 'buy') return;
        const gateAccount = this.kis.configured()
          ? this.kis.accountFingerprint()
          : (autopilot?.account ?? morning?.account ?? this.contract?.accountFingerprint ?? null);
        if (!gateAccount) return;
        if (this.store.isExecutionContradictionBuyHalted(gateAccount)) {
          throw new KisNotSent(
            '체결 원장 누적·차분 모순(reconcile_contradiction)이 감지되어 계좌 신규 매수가 Fail-Closed 차단되었습니다.',
          );
        }
        if (this.store.hasPendingPositionOwnerSeedGraceStrike(gateAccount)) {
          throw new KisNotSent(
            '포지션 소유자 첫 시드·재앵커링 직후 합계 초과 동결 검증 중이어서 계좌 신규 매수가 임시 보류되었습니다.',
          );
        }
        if (isAutomatedOrder && this.autopilotProtectiveOnlyGetter?.()) {
          throw new KisNotSent(
            '자율 모의매매가 조건부 보호 전용(protective_only) 모드로 동작 중이어서 자동 경로 신규 매수가 전면 차단되었습니다.',
          );
        }
        if (isAutomatedOrder && this.store.hasUnacknowledgedForeignOrders(gateAccount)) {
          throw new KisNotSent(
            '미확인 외부 브로커 주문(foreign_order)이 존재하여 자동 경로 신규 매수가 Fail-Closed 차단되었습니다.',
          );
        }
        if (isAutomatedOrder && this.store.hasUnresolvedProbationPositions(gateAccount)) {
          throw new KisNotSent(
            '계좌에 미해소 격리(probation) 보유 수량이 존재하여 자동 경로 신규 매수가 Fail-Closed 차단되었습니다.',
          );
        }
      };
      assertBuyGates();
      let leaseGuard: { record: AccountLeaseRecord; release: () => void } | null = null;
      if (this.kis.configured()) {
        try {
          leaseGuard = this.store.accountLease.acquireTransient(this.kis.accountFingerprint());
        } catch (leaseErr) {
          if (leaseErr instanceof AccountLeaseLostError) {
            autopilot?.onLeaseLost?.(leaseErr.message);
          }
          throw leaseErr;
        }
      }
      assertLeaseOwnershipStillValid = () => {
        if (!leaseGuard) return;
        try {
          this.store.accountLease.assertActiveOwnershipOnDisk(
            leaseGuard.record.accountFingerprint,
            leaseGuard.record.instanceId,
          );
        } catch (leaseErr) {
          if (leaseErr instanceof AccountLeaseLostError) {
            autopilot?.onLeaseLost?.(leaseErr.message);
          }
          throw leaseErr;
        }
      };
      try {
      if (autopilot && this.store.hasAutopilotClaim(autopilot.signalKey)) {
        throw new KisNotSent('동일 자율 신호가 이미 예약되었거나 집행되었습니다.');
      }
      const checkMorning = () => {
        if (!morning) return;
        const day = seoulDay(Date.now()),
          { report, candidate, account } = morning;
        if (
          !report.approvedAt ||
          account !== this.morningAccount() ||
          !checkSignal ||
          !this.store.realtimeRequired() ||
          candidate.code !== input.code ||
          input.qty !== 1 ||
          market ||
          (input.side === 'buy' && (report.day !== day || this.store.morningStopped(account, day)))
        )
          throw new KisNotSent('포트폴리오 승인 범위를 벗어났습니다.');
      };
      checkMorning();
      const checkManualQuantity = () => {
        if (!strategy && !checkSignal && !autopilot && input.qty > (this.store.read().paperManualMaxQty ?? DEFAULT_PAPER_MAX_QTY)) {
          throw new KisNotSent('KIS 수동 주문 한도(수량)를 초과했습니다.');
        }
      };
      checkManualQuantity();
      if (this.checkInstrument) rethrowPreDispatchDomainError(() => this.checkInstrument!());
      const checkContract = () => {
        if (!this.contract) {
          if (strategy) throw new KisNotSent(this.approval ? '전략은 1회 승인 범위 밖입니다.' : '저장 전략 전송에 별도 계약이 필요합니다.');
          return;
        }
        this.assertContractNoticeConsistent();
        const c = this.contract;
        if (!strategy || strategy.id !== c.strategyId || strategy.revision !== c.revision
          || strategy.signal !== input.side || input.code !== c.code || input.qty !== c.qty
          || !Number.isSafeInteger(input.price) || (market ? input.price !== 0 : input.price <= 0) || (input.side === 'sell' && c.sellPolicy === 'deny')) throw new KisNotSent('전략 계약의 주문 조건이 다릅니다.');
        const saved = this.store.read().strategies.find(s => s.id === c.strategyId);
        if (!saved?.active || !checkSignal || !this.realtimeGuard || !this.store.realtimeRequired()) throw new KisNotSent('실행 중인 승인 전략과 실시간 대조가 필요합니다.');
        try { assertStrategyTerms(c, saved); }
        catch (error) { throw new KisNotSent((error as Error).message); }
        const evalNowMs = this.realtimeNow ? this.realtimeNow() : this.kis.currentTimeMs();
        const dayIso = seoulDay(evalNowMs);
        const pinnedNotice = c.policy?.exchangeNotice;
        const confirmedHours = resolveConfirmedKrxHours(dayIso, pinnedNotice);
        if (!confirmedHours) {
          throw new KisNotSent('고정한 전략 계약에 확인된 당일 KRX 정규장 세션 공지가 없어 주문을 차단했습니다.');
        }
        if (c.policy) {
          const bounds = sessionBounds(dayIso, c.policy.session, pinnedNotice);
          if (!bounds || evalNowMs < bounds.start || evalNowMs >= bounds.end) {
            throw new KisNotSent('고정한 전략 계약의 KRX 실행 시간창 밖입니다.');
          }
        } else {
          const startMs = Date.parse(`${dayIso}T${confirmedHours.open}:00+09:00`);
          const endMs = Date.parse(`${dayIso}T${confirmedHours.close}:00+09:00`);
          if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || evalNowMs < startMs || evalNowMs >= endMs) {
            throw new KisNotSent('전략 계약의 KRX 정규장 실행 시간창 밖입니다.');
          }
        }
      };
      if (!autopilot && market && !this.contract && (this.approval?.orderType !== 'market' || strategy)) throw new PaperLocalRejectedError('시장가 1회 승인이 없습니다.');
      if (!autopilot && this.store.realtimeRequired() && !this.realtimeGuard) throw new KisNotSent('실시간 대조 안전장치 없이 신규 주문을 실행할 수 없습니다.');
      runSignalCheck();
      const checkRealtime = morning || autopilot ? runSignalCheck : this.realtimeGuard?.(input.code);
      checkContract();
      if (!autopilot && !morning) this.checkManualSessionNotice();
      if (this.contract && !market) rethrowPreDispatchDomainError(() => this.store.checkStrategyAmount(this.contract!, input.price * input.qty));
      const quoteMs = (this.timingPolicy?.quoteSeconds ?? 5) * 1000;
      let claimed = false;
      if (this.approval) {
        if ((this.approval.orderType === 'market') !== market || input.requestId !== this.approval.requestId || input.code !== (this.approval.code ?? '069500') || input.side !== (policy?.side ?? 'buy') || !withinApproval(this.approval, input.qty, input.price) || (market ? input.price !== 0 : input.price <= 0)) throw new PaperLocalRejectedError('조건부 1회 승인 범위와 주문이 다릅니다.');
        this.checkWindow();
        if (policy?.consumeAt !== 'validated') { rethrowPreDispatchDomainError(() => this.store.claimPaperRun()); claimed = true; }
      }
      try {
      this.store.rotateSettledPaperOrders(autopilot ? this.kis.currentKstDate() : koreaDate());
      const preOrders = this.store.paperOrders();
      if (preOrders.some(o => ['unknown', 'sending'].includes(o.status))) {
        autopilot?.onUnknownOrder?.();
        throw new PaperLocalRejectedError('응답 불명 주문이 있습니다. KIS 계좌 대조 전 추가 주문을 차단합니다.');
      }
      const isProtectiveExit = Boolean(autopilot && input.side === 'sell' && autopilot.intent === 'protective_exit');
      const preCapacityCount = preOrders.filter(o => !o.notSent).length;
      if (!isProtectiveExit && preCapacityCount >= AUTOPILOT_LEDGER_HARD_CAP) {
        throw new PaperLocalRejectedError('KIS 주문 기록 한도에 도달했습니다.');
      }
      if (autopilot && !isProtectiveExit && preCapacityCount >= AUTOPILOT_LEDGER_BUY_CAP) {
        throw new KisNotSent('KIS 원장 용량 보호(950건 도달)로 보호매도 외 자율 주문을 차단했습니다.');
      }
      if (this.approval && this.store.read().risk.halted) throw new PaperLocalRejectedError('신규 주문 정지 상태입니다.');
      const preflightRefreshStartedMs = this.kis.currentTimeMs();
      const {
        connection,
        postOrderBalanceRefetched,
        brokerOrders,
        autopilotRangeMeta,
        priorForeignQueryFailed,
      } = await runPreflightStep('balance', () =>
        this.refreshInsideQueue(true, { preserveAutopilotPrices: Boolean(autopilot) }),
      );
      const balance = connection.balance!;
      assertBuyGates();
      if (
        input.side === 'buy' &&
        isAutomatedOrder &&
        (autopilotRangeMeta.rangeQueryFailed || priorForeignQueryFailed)
      ) {
        throw new KisNotSent(
          '과거 구간 브로커 체결·외부 주문 조회가 미완료되어 자동 경로 신규 매수를 Fail-Closed 차단했습니다.',
        );
      }
      if (autopilot && this.store.read().risk.halted) {
        autopilot.onRiskHalted?.();
        throw new KisNotSent('신규 주문 정지 상태입니다.');
      }
      runSignalCheck();
      if (this.store.paperOrders().some(o => o.status === 'unknown')) {
        autopilot?.onUnknownOrder?.();
        throw new PaperLocalRejectedError('계좌 대조 중 응답 불명 주문이 확인되었습니다.');
      }
      const hasAnyInconsistentBrokerOrder = brokerOrders.some(o => o.quantityInconsistent === true);
      const hasSameSymbolInconsistentBrokerOrder = brokerOrders.some(
        o => o.code === input.code && o.quantityInconsistent === true,
      );
      if (hasAnyInconsistentBrokerOrder && (!isProtectiveExit || hasSameSymbolInconsistentBrokerOrder)) {
        if (autopilot) {
          throw new KisNotSent(
            'KIS 주문 조회에서 수량 계약이 손상된 미확정 브로커 주문이 감지되어 자율 주문을 안전 차단합니다.',
          );
        }
        throw new PaperLocalRejectedError(
          'KIS 주문 조회에서 수량 계약이 손상된 미확정 브로커 주문이 감지되어 추가 주문을 차단합니다.',
        );
      }
      if (policy?.allowPending && brokerOrders.some(o => o.cancelled && o.remaining > 0)) throw new PaperLocalRejectedError('취소 상태와 잔량이 모순되어 계좌 대조가 필요합니다.');
      if (this.approval) {
        if (!policy?.allowPending && brokerOrders.some(o => o.remaining > 0)) throw new PaperLocalRejectedError('승인 조건에 따라 기존 미체결 주문을 먼저 대조하세요.');
        if (input.side === 'buy' && !this.approval.allowExistingHolding && balance.positions.some(p => p.code === input.code && p.qty > 0))
          throw new PaperLocalRejectedError('현재 승인 조건에서 기존 보유 종목의 추가 매수를 차단했습니다.');
        if (ceiling === undefined && input.side === 'buy' && balance.cash - input.price < (policy?.cashReserve ?? 1)) throw new PaperLocalRejectedError('승인 조건의 현금 여유가 부족합니다.');
      }
      const quoteStarted = performance.now(), quoteStartedAt = Date.now();
      const candidatePrefetchedBuyQuote =
        autopilot &&
        input.side === 'buy' &&
        autopilot.intent === 'entry' &&
        autopilot.prefetchedQuote?.code === input.code
          ? autopilot.prefetchedQuote
          : undefined;
      const prefetchedBuyQuoteAgeMs =
        candidatePrefetchedBuyQuote !== undefined
          ? this.kis.currentTimeMs() - Date.parse(candidatePrefetchedBuyQuote.receivedAt)
          : Number.POSITIVE_INFINITY;
      let usedPrefetchedBuyQuote = false;
      let quote: KisQuote;
      if (
        candidatePrefetchedBuyQuote !== undefined &&
        candidatePrefetchedBuyQuote.liquidation === false &&
        !candidatePrefetchedBuyQuote.stopped &&
        Number.isSafeInteger(candidatePrefetchedBuyQuote.tickSize) &&
        candidatePrefetchedBuyQuote.tickSize > 0 &&
        candidatePrefetchedBuyQuote.lower > 0 &&
        candidatePrefetchedBuyQuote.price >= candidatePrefetchedBuyQuote.lower &&
        candidatePrefetchedBuyQuote.price <= candidatePrefetchedBuyQuote.upper &&
        Number.isFinite(prefetchedBuyQuoteAgeMs) &&
        prefetchedBuyQuoteAgeMs >= -500 &&
        prefetchedBuyQuoteAgeMs + this.kis.minimumRequestWaitMs() <= MAX_BUY_QUOTE_AGE_MS
      ) {
        quote = candidatePrefetchedBuyQuote;
        usedPrefetchedBuyQuote = true;
      } else {
        quote = await runPreflightStep('quote', () => this.kis.quote(input.code, morning || autopilot || this.approval?.lowerLimitPrice !== undefined || this.timingPolicy ? 'identified' : true));
      }
      runSignalCheck(undefined, 'after_quote', quote);
      const quoteReceived = performance.now();
      if (ceiling !== undefined) {
        if (quote.price > ceiling) throw new KisNotSent(`재조회 현재가 ${quote.price}원이 승인 단가 상한 ${ceiling}원을 초과했습니다.`);
        input = { code: request.code, qty: request.qty, side: 'buy', price: quote.price, requestId: request.requestId };
      }
      if (this.approval || this.contract?.policy) {
        if (quoteReceived - quoteStarted > quoteMs || Date.now() - quoteStartedAt > quoteMs) throw new PaperLocalRejectedError(`승인 시세 조회 지연: ${quoteMs / 1000}초를 초과했습니다.`);
        if (!market && this.approval) checkApprovedLimit(input.price, quote, this.approval.lowerLimitPrice, policy, this.approval.assetKind);
      }
      const risk = this.store.read().risk;
      if (risk.halted) {
        autopilot?.onRiskHalted?.();
        if (autopilot) throw new KisNotSent('신규 주문 정지 상태입니다.');
        throw new PaperLocalRejectedError('신규 주문 정지 상태입니다.');
      }
      const computeAutopilotRemainingManagedSellCap = (): number => {
        if (!autopilot) return 0;
        const holdingForCap = balance.positions.find((p) => p.code === input.code);
        const reservedForCap = brokerOrders
          .filter((o) => o.code === input.code && o.side === 'sell' && !o.cancelled)
          .reduce((a, o) => a + o.remaining, 0);
        const allLocalForSell = this.store.paperOrdersAll();
        const openExtSellQty = computeOpenExternalSellQty(input.code, brokerOrders, allLocalForSell);
        const openLocalSellQty = computeOpenLocalSellQty(input.code, brokerOrders, allLocalForSell);
        const brokerHeldQty = holdingForCap?.qty ?? 0;
        const rawBrokerSellableQty =
          holdingForCap?.sellable !== undefined
            ? holdingForCap.sellable
            : Math.max(0, brokerHeldQty - reservedForCap);
        const symbolOwners = this.store.symbolPositionOwners(autopilot.account, input.code);
        const refreshedPos = this.store
          .autopilotPositions(autopilot.account)
          .find((p) => p.code === input.code);
        const effectiveOwnerQty = refreshedPos
          ? refreshedPos.managedByAutopilot
            ? Math.min(
                symbolOwners.hasRows
                  ? symbolOwners.autopilot
                  : (refreshedPos.managedQty ?? refreshedPos.qty),
                Math.max(0, refreshedPos.managedQty ?? refreshedPos.qty),
              )
            : 0
          : symbolOwners.hasRows
            ? symbolOwners.autopilot
            : (autopilot.managedSellCap ?? brokerHeldQty);
        const protectiveFormulaCap = Math.max(
          0,
          computeAutopilotProtectiveSellQty({
            autopilotOwnerQty: effectiveOwnerQty,
            brokerHeldQty,
            openExternalSellQty: openExtSellQty,
            brokerSellableQty: rawBrokerSellableQty,
          }) - openLocalSellQty,
        );
        let deltaManagedCap: number | undefined;
        if (autopilot.managedSellCap !== undefined) {
          const newlyFilledSellQty = this.store.computeIncrementalSellFilledQty(
            autopilot.account,
            input.code,
            autopilot.baselineSellFills ?? {},
            brokerOrders,
          );
          const deltaOwnerQty = Math.max(0, autopilot.managedSellCap - newlyFilledSellQty);
          deltaManagedCap = Math.max(
            0,
            computeAutopilotProtectiveSellQty({
              autopilotOwnerQty: deltaOwnerQty,
              brokerHeldQty,
              openExternalSellQty: openExtSellQty,
              brokerSellableQty: rawBrokerSellableQty,
            }) - openLocalSellQty,
          );
        }
        return deltaManagedCap !== undefined
          ? Math.min(protectiveFormulaCap, deltaManagedCap)
          : protectiveFormulaCap;
      };
      const isProtectiveMarketSell = Boolean(
        autopilot && input.side === 'sell' && market && autopilot.intent === 'protective_exit',
      );
      const hasSingleShareExitPreconditions = (evalRisk = risk): boolean => {
        if (
          !autopilot ||
          this.approval ||
          this.contract ||
          strategy ||
          morning ||
          autopilot.singleShareLiquidationOverride !== true ||
          input.side !== 'sell' ||
          input.qty !== 1 ||
          !isAutopilotExitIntent(autopilot.intent) ||
          evalRisk.halted
        ) {
          return false;
        }
        const pos = balance.positions.find((p) => p.code === input.code);
        if (!pos || pos.qty < 1) return false;
        const openReservedSell = brokerOrders
          .filter((o) => o.code === input.code && o.side === 'sell' && !o.cancelled)
          .reduce((sum, o) => sum + o.remaining, 0);
        const availableSellable =
          pos.sellable !== undefined
            ? Math.min(pos.sellable, pos.qty - openReservedSell)
            : pos.qty - openReservedSell;
        if (availableSellable < 1) return false;
        return computeAutopilotRemainingManagedSellCap() >= 1;
      };
      const canExemptSingleShareExitCap = (
        unitValuationPrice: number,
        cap: number,
        evalRisk = risk,
      ): boolean => {
        if (
          !isPositiveSafeInteger(unitValuationPrice) ||
          !Number.isFinite(cap) ||
          cap <= 0 ||
          unitValuationPrice <= cap
        ) {
          return false;
        }
        return hasSingleShareExitPreconditions(evalRisk);
      };
      let singleShareCapExemptionApplied = false;
      let valuationPrice = market ? quote.upper : input.price;
      let lastProtectiveValuationSource: ProtectiveMarketSellValuationSource | undefined;
      const computeProtectiveMarketSellEvaluation = (
        evalRisk = risk,
      ): ResolvedProtectiveMarketSellAudit & { readonly policyOrderAmount: number } => {
        if (!autopilot) {
          throw new KisNotSent('자율 모의매매 내부 컨텍스트를 확인할 수 없습니다.');
        }
        if (quote.stopped) {
          throw new KisNotSent('거래정지 종목은 주문할 수 없습니다.');
        }
        if (quote.liquidation !== false || !isValidQuotePriceBand(quote)) {
          throw new KisNotSent('자율 운용 종목의 실시간 거래·호가 상태를 확인할 수 없습니다.');
        }
        const bookInspection = inspectProtectiveOrderbook({
          code: input.code,
          quote,
          orderbook: this.kis.peekFreshOrderbook(input.code, MAX_ORDERBOOK_AGE_MS),
          nowMs: this.kis.currentTimeMs(),
          fallbackBestBid1: autopilot.bestBid1,
        });
        const protVal = resolveProtectiveMarketSellValuationPrice(
          quote,
          bookInspection.valuationBid1Input,
        );
        const protCaps = resolveProtectiveMarketSellCaps(autopilot.policy, evalRisk);
        if (
          !isPositiveSafeInteger(protVal.valuationPrice) ||
          protVal.valuationPrice < quote.price ||
          !isPositiveSafeInteger(quote.upper) ||
          !Number.isFinite(protCaps.effectiveMaxOrder) ||
          protCaps.effectiveMaxOrder <= 0 ||
          !Number.isFinite(protCaps.effectiveMaxPosition) ||
          protCaps.effectiveMaxPosition <= 0 ||
          !Number.isFinite(protCaps.effectiveProtectiveMaxOrder) ||
          protCaps.effectiveProtectiveMaxOrder <= 0 ||
          !Number.isFinite(protCaps.globalUpperOrderCap) ||
          protCaps.globalUpperOrderCap <= 0
        ) {
          throw new KisNotSent('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
        }
        const policyOrderAmount = protVal.valuationPrice * input.qty;
        const globalUpperAmount = quote.upper * input.qty;
        const exceedsPolicyCap =
          !Number.isSafeInteger(policyOrderAmount) ||
          policyOrderAmount <= 0 ||
          policyOrderAmount > protCaps.effectiveProtectiveMaxOrder;
        const exceedsGlobalUpperCap =
          !Number.isSafeInteger(globalUpperAmount) ||
          globalUpperAmount <= 0 ||
          globalUpperAmount > protCaps.globalUpperOrderCap;

        let nextExemptionApplied = false;
        if (!exceedsPolicyCap && !exceedsGlobalUpperCap) {
          nextExemptionApplied = false;
        } else {
          const unitExceedsAtLeastOneCap =
            protVal.valuationPrice > protCaps.effectiveProtectiveMaxOrder ||
            quote.upper > protCaps.globalUpperOrderCap;
          const canExempt =
            Number.isSafeInteger(policyOrderAmount) &&
            policyOrderAmount > 0 &&
            Number.isSafeInteger(globalUpperAmount) &&
            globalUpperAmount > 0 &&
            unitExceedsAtLeastOneCap &&
            hasSingleShareExitPreconditions(evalRisk);
          if (canExempt) {
            nextExemptionApplied = true;
          } else if (exceedsGlobalUpperCap) {
            throw new KisNotSent('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
          } else {
            throw new KisNotSent('1회 주문 한도를 초과했습니다.');
          }
        }
        return {
          policyOrderAmount,
          valuationPrice: protVal.valuationPrice,
          valuationSource: protVal.source,
          effectiveProtectiveMaxOrder: protCaps.effectiveProtectiveMaxOrder,
          globalUpperOrderCap: protCaps.globalUpperOrderCap,
          quoteUpperPrice: quote.upper,
          singleShareCapExemptionApplied: nextExemptionApplied,
        };
      };
      const applyProtectiveMarketSellEvaluation = (
        evalRes: ResolvedProtectiveMarketSellAudit & { readonly policyOrderAmount: number },
      ): void => {
        singleShareCapExemptionApplied = evalRes.singleShareCapExemptionApplied;
        valuationPrice = evalRes.valuationPrice;
        lastProtectiveValuationSource = evalRes.valuationSource;
        autopilot?.onProtectiveValuationResolved?.({
          valuationPrice: evalRes.valuationPrice,
          valuationSource: evalRes.valuationSource,
          effectiveProtectiveMaxOrder: evalRes.effectiveProtectiveMaxOrder,
          globalUpperOrderCap: evalRes.globalUpperOrderCap,
          quoteUpperPrice: evalRes.quoteUpperPrice,
          singleShareCapExemptionApplied: evalRes.singleShareCapExemptionApplied,
        });
      };
      const evaluateProtectiveMarketSellAndEnforceCaps = (evalRisk = risk): number => {
        const evalRes = computeProtectiveMarketSellEvaluation(evalRisk);
        applyProtectiveMarketSellEvaluation(evalRes);
        return evalRes.policyOrderAmount;
      };
      const effectiveMarketCap = autopilot
        ? Math.min(autopilot.policy.maxOrderAmount, risk.maxOrder)
        : (this.contract?.maxOrderAmount ?? this.approval?.maxAmount ?? 100000);
      if (isProtectiveMarketSell) {
        evaluateProtectiveMarketSellAndEnforceCaps(risk);
      } else if (market) {
        const marketValuationInvalid =
          !isPositiveSafeInteger(quote.price) ||
          !isPositiveSafeInteger(valuationPrice) ||
          valuationPrice < quote.price;
        const marketOrderAmount = valuationPrice * input.qty;
        const marketExceedsCap =
          !Number.isSafeInteger(marketOrderAmount) || marketOrderAmount > effectiveMarketCap;
        if (marketValuationInvalid) {
          if (autopilot) throw new KisNotSent('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
          throw new PaperLocalRejectedError('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
        }
        if (marketExceedsCap) {
          if (
            Number.isSafeInteger(marketOrderAmount) &&
            canExemptSingleShareExitCap(valuationPrice, effectiveMarketCap)
          ) {
            singleShareCapExemptionApplied = true;
          } else {
            if (autopilot) throw new KisNotSent('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
            throw new PaperLocalRejectedError('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
          }
        }
      }
      const value = balance.totalEquity;
      const todayCompact = autopilot ? this.kis.currentKstDate() : koreaDate();
      const todayIso = autopilot ? autopilot.day : seoulDay(Date.now());
      const latchAccount = this.kis.configured() ? this.kis.accountFingerprint() : 'default';
      const baseline = this.store.paperBaseline(todayCompact, value);
      if (!morning && !autopilot && baseline - value >= risk.dailyLoss) {
        this.store.latchAccountLoss({
          account: latchAccount,
          day: todayIso,
          source: this.contract ? 'strategy' : 'manual',
          baselineEquity: baseline,
          observedEquity: value,
          lossLimit: risk.dailyLoss,
        });
      }
      if (morning) {
        if (
          quote.liquidation !== false ||
          !Number.isSafeInteger(quote.tickSize) ||
          quote.tickSize <= 0 ||
          input.price % quote.tickSize ||
          Date.now() - Date.parse(quote.receivedAt) > 5000 ||
          (input.side === 'buy' && !morning.report.exposureComplete)
        )
          throw new KisNotSent('종목 거래 상태 또는 승인 근거 확인 필요');
        const limit = Math.min(risk.dailyLoss, morning.report.dailyLoss);
        const start = morning.report.day === seoulDay(Date.now()) ? (morning.report.equity ?? baseline) : baseline;
        const stopped = this.store.morningStopped(morning.account, seoulDay(Date.now()), start - value >= limit);
        if (stopped && input.side === 'buy') throw new PaperLocalRejectedError('오늘은 손실 한도로 새 매수를 중단했습니다.');
        if (brokerOrders.some((o) => o.code === input.code && o.remaining > 0 && !o.cancelled))
          throw new PaperLocalRejectedError('이 종목의 기존 미체결 주문을 먼저 대조하세요.');
        if (input.side === 'buy') {
          const qty = balance.positions.find((p) => p.code === input.code)?.qty ?? 0;
          const released = this.store
            .additions(morning.report.id)
            .filter((a) => a.approved)
            .reduce((sum, a) => sum + a.candidate.limit, 0);
          if (
            (Math.max(0, qty - morning.candidate.held) + input.qty) * valuationPrice > morning.candidate.limit ||
            balance.cash - valuationPrice * input.qty < (morning.report.retainedCash ?? balance.cash) - released
          )
            throw new PaperLocalRejectedError('승인한 종목별 투자금 또는 보유 현금 한도입니다.');
        } else if (input.qty > (balance.positions.find((p) => p.code === input.code)?.sellable ?? 0))
          throw new PaperLocalRejectedError('매도 가능 수량이 없습니다.');
      }
      if (autopilot) {
        const maxInitialQuoteAgeMs = input.side === 'sell' ? MAX_SELL_QUOTE_AGE_MS : MAX_BUY_QUOTE_AGE_MS;
        const initialQuoteAgeMs = this.kis.currentTimeMs() - Date.parse(quote.receivedAt);
        if (
          quote.liquidation !== false ||
          !Number.isSafeInteger(quote.tickSize) ||
          quote.tickSize <= 0 ||
          !isValidQuotePriceBand(quote) ||
          !Number.isFinite(initialQuoteAgeMs) ||
          initialQuoteAgeMs < -500 ||
          initialQuoteAgeMs > maxInitialQuoteAgeMs
        ) {
          throw new KisNotSent('자율 운용 종목의 실시간 거래·호가 상태를 확인할 수 없습니다.');
        }
        if (!market) {
          const expectedTick = krxTickSize(input.price, autopilot.assetKind);
          if (input.price % expectedTick !== 0) {
            throw new KisNotSent(`자율 주문 지정가(${input.price}원)가 KRX 호가단위(${expectedTick}원)와 일치하지 않습니다.`);
          }
          if (input.side === 'buy' && input.price >= quote.upper - quote.tickSize) {
            throw new KisNotSent('상한가 근접 종목의 자율 신규 매수를 보류합니다.');
          }
        }
        if (input.side === 'buy' && autopilot.bestAsk1 !== undefined && autopilot.bestAsk1 >= quote.upper - quote.tickSize) {
          throw new KisNotSent('상한가 근접 매도1호가로 자율 신규 매수를 보류합니다.');
        }
        const localLinkedOnSubmit = resolveLocalLinkedBrokerOrderMap(
          this.store.paperOrdersAll(),
          brokerOrders,
        );
        if (
          brokerOrders.some(
            (o) =>
              o.code === input.code &&
              (o.quantityInconsistent === true ||
                (o.remaining > 0 &&
                  !o.cancelled &&
                  (!isProtectiveExit || localLinkedOnSubmit.has(brokerOrderCompositeKey(o))))),
          ) ||
          (!isProtectiveExit && brokerOrders.some((o) => o.quantityInconsistent === true)) ||
          this.store.paperOrders().some((o) => o.code === input.code && ['sending', 'accepted', 'partial', 'unknown'].includes(o.status))
        ) {
          throw new KisNotSent('해당 종목 또는 계좌에 미체결·수량미확정 주문이 남아 있어 자율 주문을 차단합니다.');
        }
        const effectiveDailyLoss = Math.min(autopilot.policy.dailyLossLimit, risk.dailyLoss);
        const latch = this.store.observeAutopilotLossLatch(
          autopilot.account,
          autopilot.day,
          value,
          effectiveDailyLoss,
          new Date().toISOString(),
          true,
        )!;
        if (latch.newlyLocked) autopilot.onLossLatched?.();
        if (input.side === 'buy' && (latch.locked || this.store.isAccountLossLatched(autopilot.account, autopilot.day))) {
          throw new KisNotSent('일일 손실 한도 영속 래치가 작동하여 신규 매수를 차단했습니다.');
        }
        if (input.side === 'buy' && this.store.isAutopilotBaselineUnverified(autopilot.account, autopilot.day)) {
          throw new KisNotSent('개장 기준자산 미검증(baselineUnverified) 상태여서 신규 매수를 보류합니다.');
        }
      }
      if (!morning && !autopilot && input.side === 'buy' && this.store.isAccountLossLatched(latchAccount, todayIso)) {
        throw new PaperLocalRejectedError('KIS 모의 계좌 손실 한도에 도달했습니다.');
      }
      if (this.contract?.policy && (quote.liquidation !== false || quote.lower <= 0 || quote.price < quote.lower || quote.price > quote.upper)) throw new PaperLocalRejectedError('전략 시세 범위·정리매매 상태를 확인하세요.');
      if (policy && market && (quote.liquidation !== false || !Number.isSafeInteger(quote.price) || quote.lower <= 0 || quote.lower > quote.price)) throw new PaperLocalRejectedError('시장가 시세·정리매매 상태를 확인하세요.');
      if (quote.stopped) {
        if (autopilot) throw new KisNotSent('거래정지 종목은 주문할 수 없습니다.');
        throw new PaperLocalRejectedError('거래정지 종목은 주문할 수 없습니다.');
      }
      if (!market && (input.price < quote.lower || input.price > quote.upper)) {
        if (autopilot) throw new KisNotSent('지정가가 KIS 가격 제한 범위를 벗어났습니다.');
        throw new PaperLocalRejectedError('지정가가 KIS 가격 제한 범위를 벗어났습니다.');
      }
      let amount = isProtectiveMarketSell
        ? evaluateProtectiveMarketSellAndEnforceCaps(risk)
        : valuationPrice * input.qty;
      const effectiveMaxOrder = autopilot ? Math.min(autopilot.policy.maxOrderAmount, risk.maxOrder) : risk.maxOrder;
      if (this.approval && input.side === 'buy' && balance.cash - amount < (policy?.cashReserve ?? 1)) throw new PaperLocalRejectedError('승인 조건의 현금 여유가 부족합니다.');
      if (!isProtectiveMarketSell && (!Number.isSafeInteger(amount) || amount <= 0 || amount > effectiveMaxOrder)) {
        if (
          Number.isSafeInteger(amount) &&
          amount > 0 &&
          canExemptSingleShareExitCap(valuationPrice, effectiveMaxOrder)
        ) {
          singleShareCapExemptionApplied = true;
        } else {
          if (autopilot) throw new KisNotSent('1회 주문 한도를 초과했습니다.');
          throw new PaperLocalRejectedError('1회 주문 한도를 초과했습니다.');
        }
      }
      if (market && this.contract) rethrowPreDispatchDomainError(() => this.store.checkStrategyAmount(this.contract!, amount));
      const holding = balance.positions.find(p => p.code === input.code);
      let freshAutopilotBook: KisOrderbook | undefined;
      let verifiedBuyPower: { qty: number; cash: number } | undefined;
      let verifiedBuyUnitPrice: number | undefined;
      let verifiedAutopilotOpenBuyReserve = 0;
      let verifiedAutopilotFilledBuySnapshot: TodayFilledBuySnapshot | null = null;
      let verifiedAutopilotMinCashReserve = 0;
      if (input.side === 'buy') {
        if ((policy?.allowPending || this.contract?.policy) && brokerOrders.some(o => o.code === input.code && o.side === 'buy' && o.remaining > 0 && (o.price <= 0 || o.cancelled))) throw new PaperLocalRejectedError('기존 미체결 매수의 예약 금액을 확정할 수 없습니다.');
        const pendingMarketPrice = Math.max(quote.upper, valuationPrice);
        const pending = brokerOrders.filter(o => o.code === input.code && o.side === 'buy' && !o.cancelled).reduce((a, o) => a + o.remaining * (o.price > 0 ? o.price : pendingMarketPrice), 0);
        const effectiveMaxPosition = autopilot ? Math.min(autopilot.policy.maxPositionAmount, risk.maxPosition) : risk.maxPosition;
        if ((holding?.qty ?? 0) * quote.price + pending + amount > effectiveMaxPosition) {
          if (autopilot) throw new KisNotSent('KIS 종목별 투자 한도를 초과했습니다.');
          throw new PaperLocalRejectedError('KIS 종목별 투자 한도를 초과했습니다.');
        }
        if (autopilot) {
          if (autopilot.exposureRoom !== undefined && amount > autopilot.exposureRoom) {
            throw new KisNotSent('업종·기초자산 합산 노출 한도를 초과하여 신규 매수를 보류합니다.');
          }
          const activePositionCodes = new Set([
            ...balance.positions.filter((p) => p.qty > 0).map((p) => p.code),
            ...brokerOrders.filter((o) => o.side === 'buy' && o.remaining > 0 && !o.cancelled).map((o) => o.code),
          ]);
          if (!activePositionCodes.has(input.code) && activePositionCodes.size >= autopilot.policy.maxPositions) {
            throw new KisNotSent('동시 보유 종목 수 상한에 도달하여 신규 매수를 보류합니다.');
          }
          const latchRow = this.store.autopilotLossLatch(autopilot.account, autopilot.day);
          const refBaseline = latchRow?.baselineEquity ?? value;
          const allLocalOrders = this.store.paperOrders();
          const claimsByReq = this.store.autopilotClaimsByRequestId(autopilot.account);
          let totalOpenBuyReserve = 0;
          for (const o of brokerOrders) {
            if (o.side !== 'buy' || o.remaining <= 0 || o.cancelled) continue;
            if (o.price > 0) {
              totalOpenBuyReserve += o.remaining * o.price;
            } else {
              const matchedLocal = allLocalOrders.find(
                (loc) =>
                  loc.brokerId !== undefined &&
                  sameId(loc.brokerId, o.brokerId) &&
                  (!loc.organization || sameId(loc.organization, o.organization)) &&
                  matches(loc, o),
              );
              const claim = matchedLocal ? claimsByReq.get(matchedLocal.requestId) : undefined;
              if (!matchedLocal || !claim || !Number.isFinite(claim.reservedAmount) || claim.reservedAmount <= 0) {
                throw new KisNotSent(
                  '예약 금액을 확정할 수 없는 외부 미체결 시장가 매수 주문이 존재하여 신규 매수를 안전 보류합니다.',
                );
              }
              totalOpenBuyReserve += Math.ceil(
                claim.reservedAmount * (o.remaining / Math.max(1, matchedLocal.qty)),
              );
            }
          }
          const effectiveMinCashReservePct = Math.max(
            AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
            autopilot.policy.minCashReservePct,
          );
          const minCashReserve = Math.ceil(refBaseline * (effectiveMinCashReservePct / 100));
          verifiedAutopilotOpenBuyReserve = totalOpenBuyReserve;
          verifiedAutopilotFilledBuySnapshot = computeTodayFilledBuyAmountSnapshot({
            dayCompact: todayCompact,
            brokerOrders,
            localOrders: this.store.paperOrdersAll(),
            claimsByReq,
          });
          verifiedAutopilotMinCashReserve = minCashReserve;
          // item:570 PR-A2 설계 B: 자율 사전검사 예비현금도 단일 가용현금 헬퍼(D+2 settlementCash 우선)로 정합화
          if (resolveAutopilotTradableCash(balance) - totalOpenBuyReserve - amount < minCashReserve) {
            throw new KisNotSent('최소 예비현금 비율을 유지하기 위해 신규 매수를 보류합니다.');
          }
        }
        const requiredBuyPowerPrice = market ? (autopilot ? quote.upper : quote.price) : input.price;
        const hasUnresolvedLocalOrderNow = this.store
          .paperOrders()
          .some((o) => o.status === 'unknown' || o.status === 'sending');
        const canReusePower =
          Boolean(
            autopilot &&
              autopilot.intent === 'entry' &&
              !this.approval &&
              !this.contract &&
              !morning &&
              !strategy,
          ) &&
          canReusePrefetchedBuyingPower({
            prefetched: autopilot?.prefetchedBuyingPower,
            code: input.code,
            requiredUnitPrice: requiredBuyPowerPrice,
            orderQty: input.qty,
            orderAmount: amount,
            nowMs: this.kis.currentTimeMs(),
            refreshedBalance: balance,
            postOrderBalanceRefetched,
            refreshedOpenBuyReserve: verifiedAutopilotOpenBuyReserve,
            refreshedFilledBuySnapshot: verifiedAutopilotFilledBuySnapshot,
            hasUnresolvedLocalOrder: hasUnresolvedLocalOrderNow,
          });
        const power = canReusePower
          ? {
              qty: autopilot!.prefetchedBuyingPower!.qty,
              cash: autopilot!.prefetchedBuyingPower!.cash,
            }
          : await runPreflightStep('buying-power', () =>
              this.kis.buyingPower(input.code, requiredBuyPowerPrice),
            );
        verifiedBuyPower = power;
        verifiedBuyUnitPrice = requiredBuyPowerPrice;
        if (this.approval && power.cash - amount < (policy?.cashReserve ?? 1)) throw new PaperLocalRejectedError('승인 조건의 미수 없는 현금 여유가 부족합니다.');
        if (input.qty > power.qty || amount > power.cash) {
          if (autopilot) throw new KisNotSent('KIS 미수 없는 매수 가능 수량 또는 현금이 부족합니다.');
          throw new PaperLocalRejectedError('KIS 미수 없는 매수 가능 수량 또는 현금이 부족합니다.');
        }
      } else {
        const reserved = brokerOrders.filter(o => o.code === input.code && o.side === 'sell' && !o.cancelled).reduce((a, o) => a + o.remaining, 0);
        const sellableCap = holding?.sellable !== undefined ? Math.min(holding.sellable, (holding.qty ?? 0) - reserved) : (holding?.qty ?? 0) - reserved;
        if (((this.contract || policy) && input.qty > (holding?.sellable ?? 0)) || input.qty > sellableCap) {
          if (autopilot) throw new KisNotSent('KIS 매도 가능 보유 수량이 부족합니다.');
          throw new PaperLocalRejectedError('KIS 매도 가능 보유 수량이 부족합니다.');
        }
        if (autopilot) {
          const remainingManagedCap = computeAutopilotRemainingManagedSellCap();
          if (remainingManagedCap <= 0 || input.qty > remainingManagedCap) {
            throw new KisNotSent(
              `최신 대조 결과 자율 관리 가능 수량(${Math.max(0, remainingManagedCap)}주)이 주문 수량(${input.qty}주)보다 적어 매도를 차단했습니다.`,
            );
          }
        }
      }
      if (autopilot && (input.side === 'buy' || !market)) {
        checkAutopilotPre('pre');
        runSignalCheck(undefined, 'pre', quote);
        // 조건 5: submit당 매수 시세 복구 재조회를 최대 1회로 엄격 상한(사전 검사 + 사후 검사 합산 1회, 무한 루프 원천 차단)
        let buyQuoteRecoveryAttempted = false;
        const revalidateAutopilotBuyQuoteAfterRefetch = (nextQuote: KisQuote) => {
          if (nextQuote.stopped) {
            throw new KisNotSent('거래정지 종목은 주문할 수 없습니다.');
          }
          if (nextQuote.liquidation !== false) {
            throw new KisNotSent('정리매매 종목은 주문할 수 없습니다.');
          }
          if (
            !Number.isSafeInteger(nextQuote.tickSize) ||
            nextQuote.tickSize <= 0 ||
            !isValidQuotePriceBand(nextQuote)
          ) {
            throw new KisNotSent('자율 운용 종목의 실시간 거래·호가 상태를 확인할 수 없습니다.');
          }
          if (market) {
            // 시장가 매수 quote.upper 평가 불변식 보존: 상한가 기준 평가액 및 선행 buyingPower 검증 단가 일치 확인
            valuationPrice = nextQuote.upper;
            if (
              !isPositiveSafeInteger(nextQuote.price) ||
              !isPositiveSafeInteger(valuationPrice) ||
              valuationPrice < nextQuote.price ||
              (verifiedBuyUnitPrice !== undefined && nextQuote.upper !== verifiedBuyUnitPrice)
            ) {
              throw new KisNotSent('시장가 상한가가 승인 금액을 초과하거나 유효하지 않습니다.');
            }
          } else {
            valuationPrice = input.price;
            if (input.price < nextQuote.lower || input.price > nextQuote.upper) {
              throw new KisNotSent('지정가가 KIS 가격 제한 범위를 벗어났습니다.');
            }
            if (input.price >= nextQuote.upper - nextQuote.tickSize) {
              throw new KisNotSent('상한가 근접 종목의 자율 신규 매수를 보류합니다.');
            }
          }
          amount = valuationPrice * input.qty;
          if (!Number.isSafeInteger(amount) || amount <= 0 || amount > effectiveMaxOrder) {
            throw new KisNotSent('재검증된 1회 주문 한도를 초과하여 자율 주문을 보류합니다.');
          }
          const refreshedPendingMarketPrice = Math.max(nextQuote.upper, valuationPrice);
          const refreshedPending = brokerOrders
            .filter((o) => o.code === input.code && o.side === 'buy' && !o.cancelled)
            .reduce(
              (a, o) => a + o.remaining * (o.price > 0 ? o.price : refreshedPendingMarketPrice),
              0,
            );
          const refreshedEffectiveMaxPosition = Math.min(
            autopilot.policy.maxPositionAmount,
            risk.maxPosition,
          );
          if (
            (holding?.qty ?? 0) * nextQuote.price + refreshedPending + amount >
            refreshedEffectiveMaxPosition
          ) {
            throw new KisNotSent('KIS 종목별 투자 한도를 초과했습니다.');
          }
          if (autopilot.exposureRoom !== undefined && amount > autopilot.exposureRoom) {
            throw new KisNotSent('업종·기초자산 합산 노출 한도를 초과하여 신규 매수를 보류합니다.');
          }
          if (
            resolveAutopilotTradableCash(balance) - verifiedAutopilotOpenBuyReserve - amount <
            verifiedAutopilotMinCashReserve
          ) {
            throw new KisNotSent('최소 예비현금 비율을 유지하기 위해 신규 매수를 보류합니다.');
          }
          if (
            verifiedBuyPower !== undefined &&
            (input.qty > verifiedBuyPower.qty || amount > verifiedBuyPower.cash)
          ) {
            throw new KisNotSent('KIS 미수 없는 매수 가능 수량 또는 현금이 부족합니다.');
          }
        };
        const preBookMaxQuoteAgeMs =
          input.side === 'buy' ? MAX_BUY_QUOTE_AGE_MS : MAX_ORDERBOOK_AGE_MS;
        const preBookQuoteAgeMs = this.kis.currentTimeMs() - Date.parse(quote.receivedAt);
        const estimatedOrderbookRttMs =
          input.side === 'buy' &&
          (this.kis.minimumRequestWaitMs() > 0 ||
            this.kis.currentTimeMs() > preflightRefreshStartedMs)
            ? BUY_ORDERBOOK_RTT_MARGIN_MS
            : 0;
        if (
          !Number.isFinite(preBookQuoteAgeMs) ||
          preBookQuoteAgeMs < -500 ||
          preBookQuoteAgeMs > preBookMaxQuoteAgeMs ||
          (input.side === 'buy' &&
            preBookQuoteAgeMs + this.kis.minimumRequestWaitMs() + estimatedOrderbookRttMs >
              MAX_BUY_QUOTE_AGE_MS)
        ) {
          if (input.side === 'buy') {
            buyQuoteRecoveryAttempted = true;
          }
          quote = await runPreflightStep('quote', () => this.kis.quote(input.code, 'identified'));
          usedPrefetchedBuyQuote = false;
          runSignalCheck(undefined, 'after_quote', quote);
          if (input.side === 'buy') {
            revalidateAutopilotBuyQuoteAfterRefetch(quote);
          }
        }
        freshAutopilotBook = await runPreflightStep('orderbook', () => this.kis.orderbook(input.code, true));
        if (input.side === 'buy' && autopilot.isRealtimeHalted?.() === true) {
          throw new KisNotSent('실시간 거래정지·변동성완화장치(VI)가 감지되어 자율 신규 매수를 보류합니다.');
        }
        if (input.side === 'buy' && !buyQuoteRecoveryAttempted) {
          const postBookQuoteAgeMs = this.kis.currentTimeMs() - Date.parse(quote.receivedAt);
          const quoteExpired =
            !Number.isFinite(postBookQuoteAgeMs) ||
            postBookQuoteAgeMs < -500 ||
            postBookQuoteAgeMs > MAX_BUY_QUOTE_AGE_MS;
          // #453 MN-2: KIS FHKST01010200의 output2.antc_cnpr은 정규장 연속매매 중에도 시초 예상체결가가 상시 잔류하므로 차단 신호로 쓰지 않고,
          // 8초 prefetchedQuote 창 내 실제 거래정지·VI 단일가 진입으로 호가 공백·잔량 0·단일가 호가 교차(bid1 >= ask1)가 관측될 때만
          // 즉시 현재가를 재조회해 거래정지(quote.stopped)·정리매매 여부를 확정한다.
          const structuralHaltOrViSuspected =
            usedPrefetchedBuyQuote &&
            (freshAutopilotBook.asks.length === 0 ||
              freshAutopilotBook.bids.length === 0 ||
              (freshAutopilotBook.asks[0]?.qty ?? 0) <= 0 ||
              (freshAutopilotBook.bids[0]?.qty ?? 0) <= 0 ||
              (freshAutopilotBook.bids[0]?.price ?? 0) >=
                (freshAutopilotBook.asks[0]?.price ?? Number.POSITIVE_INFINITY));
          if (quoteExpired || structuralHaltOrViSuspected) {
            buyQuoteRecoveryAttempted = true;
            quote = await runPreflightStep('quote', () => this.kis.quote(input.code, 'identified'));
            usedPrefetchedBuyQuote = false;
            runSignalCheck(undefined, 'after_quote', quote);
            revalidateAutopilotBuyQuoteAfterRefetch(quote);
            if (quoteExpired) {
              freshAutopilotBook = await runPreflightStep('orderbook', () => this.kis.orderbook(input.code, true));
              if (autopilot.isRealtimeHalted?.() === true) {
                throw new KisNotSent(
                  '실시간 거래정지·변동성완화장치(VI)가 감지되어 자율 신규 매수를 보류합니다.',
                );
              }
            }
          }
        }
        const freshBookCheck = validateOrderbookForExecution({
          orderbook: freshAutopilotBook,
          quote,
          kind: autopilot.assetKind,
          policy: autopilot.policy,
          nowMs: this.kis.currentTimeMs(),
          side: input.side,
          maxQuoteAgeMs: input.side === 'sell' ? MAX_SELL_QUOTE_AGE_MS : MAX_BUY_QUOTE_AGE_MS,
        });
        if (!freshBookCheck.ok) {
          throw new KisNotSent(freshBookCheck.reason);
        }
        if (isProtectiveMarketSell) {
          amount = evaluateProtectiveMarketSellAndEnforceCaps(risk);
        } else {
          valuationPrice = market ? quote.upper : input.price;
          amount = valuationPrice * input.qty;
          if (!Number.isSafeInteger(amount) || amount <= 0 || amount > effectiveMaxOrder) {
            if (
              Number.isSafeInteger(amount) &&
              amount > 0 &&
              canExemptSingleShareExitCap(valuationPrice, effectiveMaxOrder)
            ) {
              singleShareCapExemptionApplied = true;
            } else {
              throw new KisNotSent('재검증된 1회 주문 한도를 초과하여 자율 주문을 보류합니다.');
            }
          } else {
            singleShareCapExemptionApplied = false;
          }
        }
        if (input.side === 'buy') {
          if (!market) {
            const maxSlip = stepUpKrxTicks(
              freshBookCheck.ask1.price,
              autopilot.policy.maxSlippageTicks,
              autopilot.assetKind,
            );
            const upperCap = quote.upper - quote.tickSize - 1;
            const maxAllowed = Math.min(maxSlip, upperCap);
            const coverDepth = freshAutopilotBook.asks
              .filter((l) => l.price <= input.price && l.qty > 0)
              .reduce((s, l) => s + l.qty, 0);
            if (
              input.price > maxAllowed ||
              freshBookCheck.ask1.price > input.price ||
              coverDepth < input.qty
            ) {
              throw new KisNotSent(
                '전송 직전 매도 호가가 허용 슬리피지 밖으로 이동했거나 호가 깊이가 부족하여 신규 매수를 보류합니다.',
              );
            }
          }
        } else if (!market) {
          const minSlip = stepDownKrxTicks(
            freshBookCheck.bid1.price,
            autopilot.policy.maxSlippageTicks,
            autopilot.assetKind,
          );
          const minAllowed = Math.max(quote.lower, minSlip);
          const coverBidDepth = freshAutopilotBook.bids
            .filter((l) => l.price >= input.price && l.qty > 0)
            .reduce((s, l) => s + l.qty, 0);
          if (
            input.price < minAllowed ||
            freshBookCheck.bid1.price < input.price ||
            coverBidDepth < input.qty
          ) {
            throw new KisNotSent(
              '전송 직전 매수 호가가 허용 슬리피지 밖으로 이동했거나 호가 깊이가 부족하여 지정가 매도를 보류합니다.',
            );
          }
        }
      }
      const latestRisk = this.store.read().risk;
      if (latestRisk.halted || JSON.stringify(risk) !== JSON.stringify(latestRisk)) {
        if (latestRisk.halted) autopilot?.onRiskHalted?.();
        if (autopilot) throw new KisNotSent('검증 중 위험 설정이 바뀌어 주문을 미전송 종결합니다.');
        throw new PaperLocalRejectedError('검증 중 위험 설정이 바뀌었습니다. 다시 확인하세요.');
      }
      const signalSource = autopilot
        ? 'autopilot'
        : morning
          ? 'morning'
          : strategy
            ? 'strategy'
            : 'manual';
      const decisionNowMs = autopilot
        ? this.kis.currentTimeMs()
        : this.realtimeNow
          ? this.realtimeNow()
          : this.kis.currentTimeMs();
      const decisionDayIso = autopilot ? autopilot.day : seoulDay(decisionNowMs);
      const confirmedDecisionHours = resolveConfirmedKrxHours(
        decisionDayIso,
        this.effectiveNoticeFor(decisionDayIso, autopilot?.exchangeNotice),
      );
      const cachedOrFetchedBook =
        freshAutopilotBook ?? this.kis.peekFreshOrderbook(input.code, MAX_ORDERBOOK_AGE_MS);
      const topAsk = cachedOrFetchedBook?.asks[0];
      const topBid = cachedOrFetchedBook?.bids[0];
      const isCrossedOrLockedBook =
        cachedOrFetchedBook !== undefined &&
        cachedOrFetchedBook.code === input.code &&
        topAsk !== undefined &&
        topBid !== undefined &&
        Number.isFinite(topAsk.price) &&
        Number.isFinite(topBid.price) &&
        topAsk.price > 0 &&
        topBid.price > 0 &&
        topBid.price >= topAsk.price;
      let isAuctionWindow =
        autopilot?.isRealtimeHalted?.() === true ||
        Boolean(quote.stopped) ||
        isCrossedOrLockedBook;
      let isOutsideContinuousSession = !confirmedDecisionHours;
      if (confirmedDecisionHours) {
        const openMs = Date.parse(`${decisionDayIso}T${confirmedDecisionHours.open}:00+09:00`);
        const closeMs = Date.parse(`${decisionDayIso}T${confirmedDecisionHours.close}:00+09:00`);
        const closingAuctionStartMs =
          closeMs - openMs >= 20 * 60_000 ? closeMs - 10 * 60_000 : closeMs;
        if (
          decisionNowMs < openMs ||
          (decisionNowMs >= closingAuctionStartMs && decisionNowMs < closeMs)
        ) {
          isAuctionWindow = true;
        }
        if (decisionNowMs < openMs || decisionNowMs >= closeMs) {
          isOutsideContinuousSession = true;
        }
      }

      let decisionQuotePrice: number | undefined;
      let decisionMidPrice: number | undefined;
      let decisionQuoteSource: DecisionQuoteSource | undefined;
      let decisionQuoteUnavailableReason: DecisionQuoteUnavailableReason | undefined;

      if (isAuctionWindow) {
        decisionQuoteUnavailableReason = 'PRE_OPEN_OR_AUCTION';
      } else if (signalSource === 'manual') {
        decisionQuoteUnavailableReason = 'MANUAL_ORDER';
      } else if (isOutsideContinuousSession) {
        decisionQuoteUnavailableReason = 'PRE_OPEN_OR_AUCTION';
      } else if (autopilot) {
        const hasValidUncrossedTopOfBook =
          cachedOrFetchedBook !== undefined &&
          cachedOrFetchedBook.code === input.code &&
          topAsk !== undefined &&
          topAsk.level === 1 &&
          Number.isSafeInteger(topAsk.qty) &&
          topAsk.qty > 0 &&
          Number.isSafeInteger(topAsk.price) &&
          topAsk.price > 0 &&
          topBid !== undefined &&
          topBid.level === 1 &&
          Number.isSafeInteger(topBid.qty) &&
          topBid.qty > 0 &&
          Number.isSafeInteger(topBid.price) &&
          topBid.price > 0 &&
          topAsk.price > topBid.price;
        const resolveAutopilotMidPrice = (): number | undefined => {
          if (
            autopilot.bestMidPrice !== undefined &&
            Number.isFinite(autopilot.bestMidPrice) &&
            autopilot.bestMidPrice > 0
          ) {
            return autopilot.bestMidPrice;
          }
          if (hasValidUncrossedTopOfBook) {
            return (topAsk.price + topBid.price) / 2;
          }
          return undefined;
        };

        if (input.side === 'buy') {
          const candidateAsk1 =
            autopilot.bestAsk1 !== undefined &&
            Number.isSafeInteger(autopilot.bestAsk1) &&
            autopilot.bestAsk1 > 0
              ? autopilot.bestAsk1
              : hasValidUncrossedTopOfBook
                ? topAsk.price
                : undefined;
          if (candidateAsk1 !== undefined) {
            decisionQuotePrice = candidateAsk1;
            decisionMidPrice = resolveAutopilotMidPrice();
            decisionQuoteSource = 'orderbook_ask1';
          } else {
            decisionQuoteUnavailableReason = 'ORDERBOOK_EMPTY';
          }
        } else {
          const candidateBid1 =
            autopilot.bestBid1 !== undefined &&
            Number.isSafeInteger(autopilot.bestBid1) &&
            autopilot.bestBid1 > 0
              ? autopilot.bestBid1
              : hasValidUncrossedTopOfBook
                ? topBid.price
                : undefined;
          if (candidateBid1 !== undefined) {
            decisionQuotePrice = candidateBid1;
            decisionMidPrice = resolveAutopilotMidPrice();
            decisionQuoteSource = 'orderbook_bid1';
          } else {
            decisionQuoteUnavailableReason = 'ORDERBOOK_EMPTY';
          }
        }
      } else if (!quote.stopped && Number.isSafeInteger(quote.price) && quote.price > 0) {
        decisionQuotePrice = quote.price;
        decisionQuoteSource = 'quote_last';
      } else {
        decisionQuoteUnavailableReason = 'ORDERBOOK_EMPTY';
      }

      if (isProtectiveMarketSell) {
        amount = evaluateProtectiveMarketSellAndEnforceCaps(latestRisk);
      }

      const local: PaperOrder = {
        ...input,
        ...(ceiling !== undefined && { priceCeiling: ceiling }),
        ...(strategy ? { strategy } : {}),
        ...(decisionQuotePrice !== undefined ? { decisionQuotePrice } : {}),
        ...(decisionMidPrice !== undefined ? { decisionMidPrice } : {}),
        ...(decisionQuoteSource !== undefined ? { decisionQuoteSource } : {}),
        ...(decisionQuoteUnavailableReason !== undefined ? { decisionQuoteUnavailableReason } : {}),
        signalSource,
        createdAt: new Date(autopilot ? this.kis.currentTimeMs() : Date.now()).toISOString(),
        tradeDate: autopilot ? this.kis.currentKstDate() : koreaDate(),
        status: 'sending',
        filled: 0,
        remaining: input.qty,
        message: singleShareCapExemptionApplied
          ? `KIS 모의 전송 중 · ${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE}`
          : 'KIS 모의 전송 중',
      };
      if (!this.contract) runSignalCheck(this.kis.minimumRequestWaitMs(), 'pre_reserve', quote);
      if (this.approval && !claimed) {
        this.checkWindow();
        rethrowPreDispatchDomainError(() => this.store.claimPaperRun());
        claimed = true;
      }
      try {
        rethrowPreDispatchDomainError(() =>
          this.store.savePaper(local, { actor: 'system', action: 'sending', before: null }, this.contract, morning ? () => {
          assertLeaseOwnershipStillValid();
          assertBuyGates();
          checkMorning();runSignalCheck(this.kis.minimumRequestWaitMs(), 'reserve', quote);this.store.reserveMorning(morning.report,morning.account,seoulDay(Date.now()),local);
        } : autopilot ? () => {
          assertLeaseOwnershipStillValid();
          checkAutopilotPre('reserve');
          runSignalCheck(this.kis.minimumRequestWaitMs(), 'reserve', quote);
          if (isProtectiveMarketSell) {
            const reserveQuoteAgeMs = this.kis.currentTimeMs() - Date.parse(quote.receivedAt);
            if (
              !Number.isFinite(reserveQuoteAgeMs) ||
              reserveQuoteAgeMs < -500 ||
              reserveQuoteAgeMs > MAX_SELL_QUOTE_AGE_MS
            ) {
              throw new KisNotSent(
                `예약 직전 현재가 유효기간(${MAX_SELL_QUOTE_AGE_MS / 1_000}초)이 만료되어 자율 주문을 미전송 종결합니다.`,
              );
            }
            amount = evaluateProtectiveMarketSellAndEnforceCaps(this.store.read().risk);
            local.message = singleShareCapExemptionApplied
              ? `KIS 모의 전송 중 · ${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE}`
              : 'KIS 모의 전송 중';
          }
          this.store.rotateSettledPaperOrders(local.tradeDate);
          const latestOrders = this.store.paperOrders();
          if (this.store.hasPaperOrder(local.requestId) || latestOrders.some(o => ['unknown', 'sending'].includes(o.status))) {
            throw new KisNotSent('중복 또는 미해결 주문이 존재하여 자율 예약을 차단했습니다.');
          }
          const isProtectiveExitReserve = local.side === 'sell' && autopilot.intent === 'protective_exit';
          const latestCapacityCount = latestOrders.filter(o => !o.notSent).length;
          if (!isProtectiveExitReserve && latestCapacityCount >= AUTOPILOT_LEDGER_HARD_CAP) {
            throw new KisNotSent('KIS 주문 기록 한도에 도달했습니다.');
          }
          if (!isProtectiveExitReserve && latestCapacityCount >= AUTOPILOT_LEDGER_BUY_CAP) {
            throw new KisNotSent('KIS 원장 용량 보호(950건 도달)로 보호매도 외 자율 주문을 차단했습니다.');
          }
          if (latestOrders.some(o => o.code === local.code && ['accepted', 'partial'].includes(o.status))) {
            throw new KisNotSent('동일 종목 미체결 주문이 남아 있어 자율 예약을 차단했습니다.');
          }
          if (local.side === 'buy') {
            assertBuyGates();
            const latch = this.store.autopilotLossLatch(autopilot.account, autopilot.day);
            if (latch?.locked || this.store.isAccountLossLatched(autopilot.account, autopilot.day)) {
              throw new KisNotSent('일일 손실 한도 영속 래치가 작동하여 신규 매수를 차단했습니다.');
            }
            if (this.store.isAutopilotBaselineUnverified(autopilot.account, autopilot.day)) {
              throw new KisNotSent('개장 기준자산 미검증(baselineUnverified) 상태여서 신규 매수를 보류합니다.');
            }
          } else {
            const txOwners = this.store.symbolPositionOwners(autopilot.account, local.code);
            const latestPosInTx = this.store.autopilotPositions(autopilot.account).find(p => p.code === local.code);
            if (latestPosInTx) {
              const txManagedCap = latestPosInTx.managedByAutopilot
                ? Math.min(
                    txOwners.hasRows ? txOwners.autopilot : (latestPosInTx.managedQty ?? latestPosInTx.qty),
                    Math.max(0, latestPosInTx.managedQty ?? latestPosInTx.qty),
                  )
                : 0;
              if (txManagedCap <= 0 || local.qty > txManagedCap) {
                throw new KisNotSent(
                  `예약 직전 자율 관리 가능 수량(${txManagedCap}주)이 주문 수량(${local.qty}주)보다 적어 매도를 차단했습니다.`,
                );
              }
            } else if (txOwners.hasRows && (txOwners.autopilot <= 0 || local.qty > txOwners.autopilot)) {
              throw new KisNotSent('자율 관리 가능 수량이 부족하여 매도를 차단했습니다.');
            } else if (autopilot.managedSellCap !== undefined && local.qty > autopilot.managedSellCap) {
              throw new KisNotSent('자율 관리 가능 수량이 부족하여 매도를 차단했습니다.');
            }
          }
          try {
            this.store.incrementAutopilotDailyAttempt(
              autopilot.account,
              autopilot.day,
              local.createdAt,
              autopilot.intent,
            );
          } catch (err) {
            throw new KisNotSent(err instanceof Error ? err.message : '일일 자율 발주 상한 초과');
          }
          try {
            this.store.reserveAutopilotClaim({
              signalKey: autopilot.signalKey,
              requestId: local.requestId,
              account: autopilot.account,
              day: autopilot.day,
              code: local.code,
              side: local.side,
              intent: autopilot.intent,
              reservedAmount: amount,
              createdAt: local.createdAt,
            });
          } catch {
            throw new KisNotSent('동일 자율 신호가 이미 예약되었거나 중복 요청입니다.');
          }
        } : this.contract && (() => {
          assertLeaseOwnershipStillValid();
          assertBuyGates();
          runSignalCheck(this.kis.minimumRequestWaitMs(), 'reserve', quote);
          checkRealtime?.();
          checkContract();
        }), amount),
        );
      } catch (err) {
        if (riskHaltedDuringReserve) {
          autopilot?.onRiskHalted?.();
        }
        if (err instanceof AccountLeaseLostError) {
          autopilot?.onLeaseLost?.(err.message);
        }
        throw err;
      }
      this.riskOrders = null;
      let unsentPreSend=false;
      let definitelyUnsent=false;
      let rejectedByBroker=false;
      let rateLimitTriggered=false;
      let leaseLostError: AccountLeaseLostError | null = null;
      let inflightDispatchStarted = false;
      try {
        const beforeDispatch = () => {
          assertLeaseOwnershipStillValid();
          try { this.checkInstrument?.(); } catch (err) { throw new KisNotSent((err as Error).message); }
          checkAutopilotPre('dispatch');
          assertBuyGates();
          if (autopilot && input.side === 'buy') {
            const latestLatch = this.store.autopilotLossLatch(autopilot.account, autopilot.day);
            if (latestLatch?.locked || this.store.isAccountLossLatched(autopilot.account, autopilot.day)) {
              throw new KisNotSent('전송 직전 일일 손실 한도 영속 래치 잠금이 감지되어 신규 매수를 미전송 종결합니다.');
            }
            if (this.store.isAutopilotBaselineUnverified(autopilot.account, autopilot.day)) {
              throw new KisNotSent('전송 직전 개장 기준자산 미검증(baselineUnverified) 상태여서 신규 매수를 미전송 종결합니다.');
            }
          }
          checkMorning();
          checkManualQuantity();
          const currentRisk = this.store.read().risk;
          if (currentRisk.halted || JSON.stringify(currentRisk) !== JSON.stringify(risk)) {
            if (currentRisk.halted) autopilot?.onRiskHalted?.();
            throw new KisNotSent('전송 직전 위험 설정 변경으로 주문을 보내지 않았습니다.');
          }
          runSignalCheck(undefined, 'dispatch', quote);
          checkRealtime?.();
          checkContract();
          if (!autopilot && !morning) this.checkManualSessionNotice();
          this.checkWindow();
          if (autopilot && freshAutopilotBook) {
            const bookAgeAtDispatch = this.kis.currentTimeMs() - Date.parse(freshAutopilotBook.observedAt);
            if (!Number.isFinite(bookAgeAtDispatch) || bookAgeAtDispatch < -500 || bookAgeAtDispatch > MAX_ORDERBOOK_AGE_MS) {
              throw new KisNotSent('전송 직전 호가창 유효기간(2초)이 만료되어 자율 주문을 미전송 종결합니다.');
            }
          }
          if (autopilot && input.side === 'buy') {
            const buyQuoteAgeAtDispatch = this.kis.currentTimeMs() - Date.parse(quote.receivedAt);
            if (
              !Number.isFinite(buyQuoteAgeAtDispatch) ||
              buyQuoteAgeAtDispatch < -500 ||
              buyQuoteAgeAtDispatch > MAX_BUY_QUOTE_AGE_MS
            ) {
              throw new KisNotSent(
                `전송 직전 현재가 유효기간(${MAX_BUY_QUOTE_AGE_MS / 1_000}초)이 만료되어 자율 신규 매수를 미전송 종결합니다.`,
              );
            }
          }
          if (isProtectiveMarketSell && autopilot) {
            const quoteAgeAtDispatch = this.kis.currentTimeMs() - Date.parse(quote.receivedAt);
            if (
              !Number.isFinite(quoteAgeAtDispatch) ||
              quoteAgeAtDispatch < -500 ||
              quoteAgeAtDispatch > MAX_SELL_QUOTE_AGE_MS
            ) {
              throw new KisNotSent(
                `전송 직전 현재가 유효기간(${MAX_SELL_QUOTE_AGE_MS / 1_000}초)이 만료되어 자율 주문을 미전송 종결합니다.`,
              );
            }
            const dispatchEval = computeProtectiveMarketSellEvaluation(currentRisk);
            const reservationNeedsSync =
              dispatchEval.policyOrderAmount !== amount ||
              dispatchEval.valuationPrice !== valuationPrice ||
              dispatchEval.valuationSource !== lastProtectiveValuationSource ||
              dispatchEval.singleShareCapExemptionApplied !== singleShareCapExemptionApplied;
            if (reservationNeedsSync) {
              const nextSendingMessage = dispatchEval.singleShareCapExemptionApplied
                ? `KIS 모의 전송 중 · ${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE}`
                : 'KIS 모의 전송 중';
              try {
                this.store.syncSendingProtectiveAutopilotReservation({
                  signalKey: autopilot.signalKey,
                  requestId: local.requestId,
                  account: autopilot.account,
                  code: local.code,
                  qty: local.qty,
                  reservedAmount: dispatchEval.policyOrderAmount,
                  sendingMessage: nextSendingMessage,
                  managedSellCap: autopilot.managedSellCap,
                  assertBeforeCommit: () => {
                    assertLeaseOwnershipStillValid();
                    const txRisk = this.store.read().risk;
                    if (txRisk.halted || JSON.stringify(txRisk) !== JSON.stringify(risk)) {
                      if (txRisk.halted) autopilot.onRiskHalted?.();
                      throw new KisNotSent('전송 직전 위험 설정 변경으로 주문을 보내지 않았습니다.');
                    }
                  },
                });
              } catch (syncErr) {
                if (
                  syncErr instanceof AccountLeaseLostError ||
                  syncErr instanceof AccountLeaseBusyError ||
                  syncErr instanceof AccountLeaseConflictError ||
                  syncErr instanceof KisNotSent
                ) {
                  throw syncErr;
                }
                throw new KisNotSent(
                  syncErr instanceof Error
                    ? syncErr.message
                    : '전송 직전 보호매도 예약 동기화에 실패하여 주문을 미전송 종결합니다.',
                );
              }
              local.message = nextSendingMessage;
              amount = dispatchEval.policyOrderAmount;
              applyProtectiveMarketSellEvaluation(dispatchEval);
            }
          }
          if ((this.approval || this.contract?.policy) && (performance.now() - quoteReceived > quoteMs || Date.now() - Date.parse(quote.receivedAt) > quoteMs || Date.now() < Date.parse(quote.receivedAt))) throw new KisNotSent(`승인된 시세의 ${quoteMs / 1000}초 유효기간이 지났습니다.`);
          assertLeaseOwnershipStillValid();
        };
        const startInflightDispatchFence = () => {
          if (!leaseGuard || inflightDispatchStarted) return;
          this.store.accountLease.beginInflightOrderDispatch(
            leaseGuard.record.accountFingerprint,
            leaseGuard.record.instanceId,
          );
          inflightDispatchStarted = true;
        };
        try {
          const receipt = await this.kis.submit(
            input,
            checkRequestWindow => {
              if (!this.contract) {
                beforeDispatch();
                checkRequestWindow();
                startInflightDispatchFence();
              } else if (!this.store.markStrategyDispatch(local, () => {
                beforeDispatch();
                checkRequestWindow();
                assertLeaseOwnershipStillValid();
                startInflightDispatchFence();
              })) throw new KisNotSent('전송 직전 계약 예약이 없거나 이미 사용됐습니다.');
            },
            isProtectiveExit ? { priority: 'P0' } : undefined,
          );
          Object.assign(local, receipt, {
            status: 'accepted',
            message: singleShareCapExemptionApplied
              ? `KIS 모의 주문 접수 (${SINGLE_SHARE_LIQUIDATION_CAP_EXEMPTION_NOTE}). 체결은 조회·대조로 확인하세요.`
              : 'KIS 모의 주문 접수. 체결은 조회·대조로 확인하세요.',
          });
        } finally {
          if (inflightDispatchStarted && leaseGuard) {
            this.store.accountLease.endInflightOrderDispatch(
              leaseGuard.record.accountFingerprint,
              leaseGuard.record.instanceId,
            );
          }
        }
      } catch (error) {
        if (error instanceof AccountLeaseLostError) {
          leaseLostError = error;
          signalInvalidatedWithoutPenalty = true;
          unsentPreSend = true;
          definitelyUnsent = true;
          local.notSent = true;
          local.status = 'rejected';
          local.message = error.message;
          autopilot?.onLeaseLost?.(error.message);
        } else if (
          error instanceof AccountLeaseBusyError ||
          (!inflightDispatchStarted && error instanceof AccountLeaseConflictError)
        ) {
          unsentPreSend = true;
          definitelyUnsent = true;
          local.notSent = true;
          local.status = 'rejected';
          local.message = error.message;
        } else {
          unsentPreSend=error instanceof KisNotSent;
          definitelyUnsent=unsentPreSend || error instanceof KisRejected;
          rejectedByBroker=error instanceof KisRejected;
          rateLimitTriggered=error instanceof KisFailure && error.kind === 'rate-limit';
          if(unsentPreSend) local.notSent=true;
          local.status = error instanceof KisRejected || unsentPreSend ? 'rejected' : 'unknown';
          local.message = error instanceof Error ? error.message : '주문 응답 불명';
          if (autopilot && local.status === 'unknown') {
            autopilot.onUnknownOrder?.();
          }
        }
      }
      this.store.savePaper(local, { actor: 'system', action: 'response', before: 'sending' }, undefined, morning && definitelyUnsent ? ()=>this.store.releaseUnsentMorning(local.requestId,morning.account,local.tradeDate.replace(/^(....)(..)(..)$/, '$1-$2-$3'),morning.report,local.code) : autopilot ? () => {
        if (definitelyUnsent) {
          const responseNowMs = this.kis.currentTimeMs();
          const responseNowIso = new Date(responseNowMs).toISOString();
          if (rejectedByBroker) {
            this.store.recordAutopilotOrderRejectionInTx({
              account: autopilot.account,
              day: autopilot.day,
              code: local.code,
              intent: autopilot.intent,
              isRateLimit: rateLimitTriggered,
              reason: local.message,
              nowMs: responseNowMs,
            });
            this.store.releaseUnsentAutopilotClaim(local.requestId, autopilot.signalKey);
          } else {
            if (rateLimitTriggered) {
              this.store.recordAutopilotRateLimitCooldownInTx(
                autopilot.account,
                autopilot.day,
                responseNowMs,
              );
            }
            if (!signalInvalidatedWithoutPenalty) {
              this.store.recordAutopilotLocalUnsentBackoffInTx({
                account: autopilot.account,
                day: autopilot.day,
                code: local.code,
                intent: autopilot.intent,
                reason: local.message,
                nowMs: responseNowMs,
              });
            }
            const released = this.store.releaseUnsentAutopilotClaim(local.requestId, autopilot.signalKey);
            if (released && unsentPreSend) {
              const refunded = this.store.refundAutopilotDailyAttemptInTx({
                requestId: local.requestId,
                account: autopilot.account,
                day: autopilot.day,
                intent: autopilot.intent,
                nowIso: responseNowIso,
              });
              if (refunded) {
                local.quotaRefunded = true;
              }
            }
          }
        } else {
          this.store.updateAutopilotClaimStatus(local.requestId, local.status);
        }
      } : undefined);
      if (leaseLostError) {
        throw leaseLostError;
      }
      return local;
      } finally {
        if (claimed) {
          this.kis.limitRequestsFor((policy?.observationSeconds ?? 120) * 1000);
          this.store.update(state => halt(state, true));
        }
      }
      } finally {
        leaseGuard?.release();
      }
    });
  }
}
