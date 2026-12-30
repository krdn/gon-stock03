import { isPortfolioRule, portfolioRuleSchema } from './portfolio-rules.ts';
import { strategyRuleSchema, exitOverlaySchema } from './strategy-rules.ts';
import {
  paperAutopilotSnapshotSchema,
  protectiveResumeEvaluationSchema,
} from './paper-autopilot.ts';
import { z } from 'zod';
import type { KisIntraday, KisOrderbook, Market, PaperOrder, StateSnapshot } from './model.ts';
import { masterCodeSchema, marketDate } from './market-data.ts';

export const storageErrorMessage = '요청과 이벤트 저장에 실패했습니다. 저장소 상태를 확인하세요.';

/** DEMO 주문 기본 수수료율(1.5bp = 0.015%, 원 미만 올림). */
export const DEMO_FEE_BPS = 1.5;
/** DEMO 주문 기본 수수료율 소수 표현(0.00015). */
export const DEMO_FEE_RATE = DEMO_FEE_BPS / 10_000;
/** 2026년 기준 국내주식(코스피·코스닥) 매도 증권거래세율(0.20%, ETF 면제, 원 미만 절사). */
export const KR_STOCK_REF_TAX_RATE = 0.002;

/**
 * DEMO 주문 금액 기준 수수료를 원 미만 올림으로 계산한다.
 */
export function calcDemoFee(amount: number, bps = DEMO_FEE_BPS): number {
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(bps) || bps <= 0) return 0;
  return Math.ceil((amount * bps) / 10_000);
}

/**
 * 국내주식 매도 금액 기준 증권거래세(0.20% 원 미만 절사)를 계산한다.
 * 명시적 ETF('ETF')만 면제하며, KOSPI·KOSDAQ·분류 불명확 종목은 보수적으로 과세한다.
 */
export function calcKrStockTax(amount: number, market?: Market | string | null): number {
  if (!Number.isFinite(amount) || amount <= 0 || market === 'ETF') return 0;
  return Math.floor(amount * KR_STOCK_REF_TAX_RATE);
}

export const codeSchema = z.string().regex(/^\d{6}$/);
const integer = (min: number, max: number) => z.number().int().min(min).max(max);
export const DEFAULT_PAPER_MAX_QTY = 5;
export const MAX_ORDER_QTY = 100000;
export const paperQuantitySetting = z.object({ maxQty: integer(1, MAX_ORDER_QTY) }).strict();
export const demoOrderTypeSchema = z.enum(['LIMIT', 'MARKET']);
export const limitOrderInput = z.object({ code: codeSchema, side: z.enum(['buy', 'sell']), qty: integer(1, MAX_ORDER_QTY), price: integer(1, 10000000), requestId: z.uuid() }).strict();
export const orderInput = z.union([
  limitOrderInput.extend({ orderType: z.literal('LIMIT').optional() }),
  z.object({ code: codeSchema, side: z.enum(['buy', 'sell']), qty: integer(1, MAX_ORDER_QTY), price: z.int().nonnegative().default(0), orderType: z.literal('MARKET'), requestId: z.uuid() }).strict(),
]);
export const orderReviseInput = z.object({
  id: z.string().min(1).max(80),
  qty: integer(1, MAX_ORDER_QTY),
  price: integer(1, 10_000_000),
  expectedRevisedAt: z.string().min(1).optional(),
  requestId: z.uuid().optional(),
}).strict();
export const paperOrderInput = z.union([limitOrderInput, limitOrderInput.extend({ code: z.literal('005930'), side: z.literal('buy'), qty: z.literal(1), price: z.literal(0), orderType: z.literal('market') })]);
export const configuredPaperOrderInput = z.union([limitOrderInput, limitOrderInput.extend({ side: z.literal('buy'), priceMode: z.literal('cappedCurrent') }), limitOrderInput.extend({ price: z.literal(0), orderType: z.literal('market') })]);
export type PaperOrderInput = z.infer<typeof configuredPaperOrderInput>;
export function samePaperIntent(order: PaperOrder, request: PaperOrderInput) {
  const capped = 'priceMode' in request;
  return order.requestId === request.requestId && order.code === request.code && order.side === request.side && order.qty === request.qty &&
    (order.orderType ?? 'limit') === ('orderType' in request ? request.orderType : 'limit') &&
    (capped ? order.priceCeiling === request.price : order.priceCeiling === undefined && order.price === request.price);
}
/**
 * 레거시 전략(`ma-01` 등 `revision` 필드 미지정 항목)의 리비전을 기존 화면·실시간 평가 기준과 동일하게 `1`로 정규화한다.
 */
export function resolveStrategyRevision(strategy: { revision?: number }): number {
  return typeof strategy.revision === 'number' &&
    Number.isInteger(strategy.revision) &&
    strategy.revision >= 1
    ? strategy.revision
    : 1;
}

const strategyFields = {
  rule: z.union([strategyRuleSchema,portfolioRuleSchema]).optional(), overlay: exitOverlaySchema.optional(),
  evidence: z.strictObject({ experimentId: z.hash('sha256'), inputHash: z.hash('sha256') }).optional(),
};
export const strategyInput = z.object({ ...strategyFields, name: z.string().trim().min(1).max(60), code: masterCodeSchema, fast: integer(2, 60), slow: integer(3, 120), qty: integer(1, 10000), environment: z.enum(['demo', 'kis-paper']).default('demo') }).strict().refine(v => v.fast < v.slow, '단기 기간은 장기 기간보다 작아야 합니다.')
  .refine(v => isPortfolioRule(v.rule) ? v.code === v.rule.assets[0] : (v.environment === 'kis-paper' ? masterCodeSchema.safeParse(v.code).success : codeSchema.safeParse(v.code).success), {path:['code'], message:'대표 종목 코드를 확인하세요.'})
  .refine(v => !isPortfolioRule(v.rule) || !v.overlay, {path:['overlay'],message:'다종목 전략은 오버레이를 사용할 수 없습니다.'})
  .refine(v => v.rule?.kind === 'ma_crossover' || v.slow <= 100, {path:['slow'],message:'장기 기간은 100 이하여야 합니다.'})
  .refine(v => v.rule?.kind !== 'ma_crossover' || (v.fast === v.rule.fast && v.slow === v.rule.slow), '호환 단기·장기 기간을 규칙과 일치시켜 주세요.');

/** 저장 전략 수정 요청 스키마 (`POST /api/strategies/update`). */
export const strategyUpdateInput = z
  .object({
    ...strategyFields,
    id: z.string().min(1).max(80),
    expectedRevision: z.int().nonnegative(),
    name: z.string().trim().min(1).max(60),
    code: masterCodeSchema,
    fast: integer(2, 60),
    slow: integer(3, 120),
    qty: integer(1, 10000),
    environment: z.enum(['demo', 'kis-paper']).optional(),
  })
  .strict()
  .refine(v => v.fast < v.slow, '단기 기간은 장기 기간보다 작아야 합니다.')
  .refine(
    v =>
      isPortfolioRule(v.rule)
        ? v.code === v.rule.assets[0]
        : v.environment === 'demo'
          ? codeSchema.safeParse(v.code).success
          : masterCodeSchema.safeParse(v.code).success,
    { path: ['code'], message: '대표 종목 코드를 확인하세요.' },
  )
  .refine(v => !isPortfolioRule(v.rule) || !v.overlay, {
    path: ['overlay'],
    message: '다종목 전략은 오버레이를 사용할 수 없습니다.',
  })
  .refine(v => v.rule?.kind === 'ma_crossover' || v.slow <= 100, {
    path: ['slow'],
    message: '장기 기간은 100 이하여야 합니다.',
  })
  .refine(
    v => v.rule?.kind !== 'ma_crossover' || (v.fast === v.rule.fast && v.slow === v.rule.slow),
    '호환 단기·장기 기간을 규칙과 일치시켜 주세요.',
  );
export type StrategyUpdateInput = z.infer<typeof strategyUpdateInput>;

/** 저장 전략 삭제 요청 스키마 (`POST /api/strategies/delete`). */
export const strategyDeleteInput = z
  .object({
    id: z.string().min(1).max(80),
    expectedRevision: z.int().nonnegative(),
  })
  .strict();
export type StrategyDeleteInput = z.infer<typeof strategyDeleteInput>;
export const backtestInput = z.object({ code: codeSchema, fast: integer(2, 60), slow: integer(3, 100), capital: integer(100000, 100000000), feeBps: z.number().min(0).max(100), slippageBps: z.number().min(0).max(100) }).strict().refine(v => v.fast < v.slow, '단기 기간은 장기 기간보다 작아야 합니다.');
export const ruleBacktestInput = z.strictObject({
  code: codeSchema, capital: backtestInput.shape.capital, feeBps: backtestInput.shape.feeBps,
  slippageBps: backtestInput.shape.slippageBps, rule: strategyRuleSchema, overlay: exitOverlaySchema.optional(),
});
export const riskInput = z.object({ maxOrder: integer(10000, 100000000), maxPosition: integer(10000, 100000000), dailyLoss: integer(1000, 100000000) }).strict();
export const journalInput = z.object({ code: codeSchema, text: z.string().trim().min(1).max(2000) }).strict();
export const eventReadInput = z.object({ ids: z.array(z.string().min(1).max(80)).max(1000) }).strict();
export const idInput = z.object({ id: z.string().min(1).max(80) }).strict();
export const paperRecoveryInput = z
  .object({
    id: z.uuid(),
    evidenceId: z.uuid(),
    brokerId: z.string().regex(/^\d{1,10}$/),
    organization: z.string().regex(/^\d{1,5}$/),
    confirmed: z.literal(true),
    resolution: z.enum(['cancelled', 'rejected']).optional(),
    reason: z.string().trim().min(2).max(300).optional(),
  })
  .strict()
  .refine(
    v => v.resolution === undefined || (v.reason !== undefined && v.reason.length >= 2),
    '수동 종결 확정(cancelled/rejected) 시에는 브로커 대조 사유 메모(reason)가 필요합니다.',
  );
export type PaperRecoveryInput = z.infer<typeof paperRecoveryInput>;
export const clearExecutionBuyHaltInput = z
  .object({
    reason: z.string().trim().min(2, '수동 해제 확인 사유를 2자 이상 입력하세요.').max(300),
    requestId: z.uuid().optional(),
  })
  .strict();
export type ClearExecutionBuyHaltInput = z.infer<typeof clearExecutionBuyHaltInput>;
export const acknowledgeForeignOrdersInput = z
  .object({
    ids: z
      .array(
        z
          .string()
          .trim()
          .min(1, '확인 해제할 개별 외부 주문 ID를 입력하세요.')
          .max(160)
          .refine(
            (v) => v !== '*' && v.toLowerCase() !== 'all',
            '일괄 전체 해제는 허용되지 않습니다. 개별 외부 주문 ID를 지정하세요.',
          ),
      )
      .min(1, '확인 해제할 개별 외부 주문 ID 목록(ids)은 비어 있을 수 없습니다.')
      .max(200),
    snapshotDigest: z
      .string()
      .trim()
      .min(1, '현재 미확인 외부 주문 스냅샷 지문(snapshotDigest)이 필요합니다.')
      .max(256),
    reason: z
      .string()
      .trim()
      .min(2, '운영자 확인 사유를 2자 이상 입력하세요.')
      .max(300, '운영자 확인 사유는 300자 이하여야 합니다.'),
  })
  .strict();
export type AcknowledgeForeignOrdersInput = z.infer<typeof acknowledgeForeignOrdersInput>;
export const haltInput = z.object({ halted: z.boolean() }).strict();
export type OrderInput = z.infer<typeof orderInput>;
export type OrderInputPayload = z.input<typeof orderInput>;
export type OrderReviseInput = z.infer<typeof orderReviseInput>;

export const kisOrderbookInput = z.object({ code: codeSchema }).strict();
export const kisOrderbookLevelSchema = z.object({
  level: integer(1, 10),
  price: z.int().positive(),
  qty: z.int().nonnegative(),
});
export const kisOrderbookSchema = z.object({
  code: codeSchema,
  asks: z.array(kisOrderbookLevelSchema).max(10),
  bids: z.array(kisOrderbookLevelSchema).max(10),
  totalAskQty: z.int().nonnegative(),
  totalBidQty: z.int().nonnegative(),
  asprTime: z.string().regex(/^\d{6}$/).nullable(),
  observedAt: z.iso.datetime(),
  expectedPrice: z.int().positive().optional(),
}) satisfies z.ZodType<KisOrderbook>;

export const kisIntradayInput = z.object({ code: codeSchema }).strict();
export const kisIntradayBarSchema = z.object({
  date: marketDate,
  time: z.string().regex(/^\d{6}$/),
  open: z.int().positive(),
  high: z.int().positive(),
  low: z.int().positive(),
  close: z.int().positive(),
  volume: z.int().nonnegative(),
});
export const kisIntradaySchema = z.object({
  code: codeSchema,
  sessionDate: marketDate,
  clampedHour: z.string().regex(/^\d{6}$/),
  bars: z.array(kisIntradayBarSchema),
  observedAt: z.iso.datetime(),
}) satisfies z.ZodType<KisIntraday>;

const paperRunViewSchema = z.discriminatedUnion('active', [
  z.object({ active: z.literal(false) }),
  z.object({ active: z.literal(true), requestId: z.uuid(), maxQty: paperQuantitySetting.shape.maxQty.default(1), orderType: z.literal('market').optional(), code: codeSchema.optional(), policy: z.object({ side: z.enum(['buy','sell']), priceMode: z.enum(['current','fixed','lower','cappedCurrent']).optional(), limitPrice: z.int().positive().optional() }).optional() }),
]);

export const paperCancellationSchema = z.object({
  candidate: z.object({ requestId: z.uuid(), expiresAt: z.iso.datetime() }).nullable(),
  reason: z.string(),
});
export type PaperCancellation = z.infer<typeof paperCancellationSchema>;

export const paperOrderStatusSchema = z.enum(['sending', 'accepted', 'unknown', 'rejected', 'partial', 'filled', 'cancelled']);
export const orderOriginSchema = z.enum(['manual', 'strategy', 'morning', 'autopilot']);
export type OrderOrigin = z.infer<typeof orderOriginSchema>;

export const unknownOrderObservedStatusHintSchema = z.enum([
  'unreceived_suspected',
  'accepted',
  'partial',
  'filled',
  'cancelled',
  'rejected',
  'ambiguous',
  'query_failed',
]);

export const unknownUniqueExecutionAnchorSchema = z.strictObject({
  brokerId: z.string().regex(/^\d{1,10}$/),
  organization: z.string().regex(/^\d{1,5}$/),
  filledQty: z.int().positive(),
  fillAmount: z.int().positive(),
  executionObservedAt: z.iso.datetime(),
  observedAt: z.iso.datetime(),
});

export const unknownOrderObservationSchema = z
  .strictObject({
    observedAt: z.iso.datetime(),
    attempt: z.union([z.literal(1), z.literal(2)]),
    outcome: z.enum(['observed', 'error']),
    observedCandidateCount: z.int().nonnegative().optional(),
    observedBrokerId: z.string().regex(/^\d{1,10}$/).optional(),
    observedOrganization: z.string().regex(/^\d{1,5}$/).optional(),
    observedFilledQty: z.int().nonnegative().optional(),
    observedRemainingQty: z.int().nonnegative().optional(),
    observedFillAmount: z.int().positive().optional(),
    observedStatusHint: unknownOrderObservedStatusHintSchema.optional(),
    executionObservedAt: z.iso.datetime().optional(),
    firstUniqueExecution: unknownUniqueExecutionAnchorSchema.optional(),
    errorSummary: z.string().max(200).optional(),
    lastErrorAt: z.iso.datetime().optional(),
    lastErrorAttempt: z.union([z.literal(1), z.literal(2)]).optional(),
    lastErrorSummary: z.string().max(200).optional(),
  })
  .refine(
    (obs) => obs.outcome === 'observed' || obs.observedCandidateCount === undefined,
    '조회 오류(error) 상태에서는 observedCandidateCount를 기록할 수 없습니다.',
  );

export const paperLedgerSchema = z.object({ minimumRun: paperRunViewSchema.optional(), orders: z.array(z.object({
  strategy: z.object({ id: z.string(), revision: z.number().int().positive(), event: z.string(), signalBarDate: marketDate.optional(), signal: z.enum(['buy', 'sell']) }).optional(),
  lastMatchedAt: z.iso.datetime().optional(), sourceLabel: z.string().optional(), sourceId: z.string().optional(),
  priceCeiling: z.int().positive().optional(), requestId: z.string().min(1).max(80), code: codeSchema, side: z.enum(['buy', 'sell']),
  qty: z.number().int().positive(), price: z.number().nonnegative(), orderType: z.literal('market').optional(),
  createdAt: z.string().refine(value => Number.isFinite(Date.parse(value))), tradeDate: z.string().regex(/^\d{8}$/),
  status: paperOrderStatusSchema,
  notSent: z.boolean().optional().catch(undefined),
  unknownObservation: unknownOrderObservationSchema.optional().catch(undefined),
  brokerId: z.string().regex(/^\d{1,10}$/).optional(), filled: z.number().int().nonnegative(), remaining: z.number().int().nonnegative(),
  fillAmount: z.int().positive().optional().catch(undefined),
  confirmedCancelQty: z.int().nonnegative().optional().catch(undefined),
  rejectedQty: z.int().nonnegative().optional().catch(undefined),
  executionObservedAt: z.iso.datetime().optional().catch(undefined),
  instrumentName: z.string().trim().min(1).max(100).optional().catch(undefined),
  origin: orderOriginSchema.optional().catch(undefined),
  decisionQuotePrice: z.int().positive().optional().catch(undefined),
  decisionMidPrice: z.number().positive().optional().catch(undefined),
  decisionQuoteSource: z.enum(['orderbook_ask1', 'orderbook_bid1', 'quote_last']).optional().catch(undefined),
  decisionQuoteUnavailableReason: z
    .enum(['MANUAL_ORDER', 'EXTERNAL_ORDER', 'PRE_OPEN_OR_AUCTION', 'ORDERBOOK_EMPTY', 'LEGACY_ORDER'])
    .optional()
    .catch(undefined),
  signalSource: orderOriginSchema.optional().catch(undefined),
}).refine(order => order.filled + order.remaining <= order.qty && (order.orderType === 'market' ? order.price === 0 : order.price > 0))) });
export type PaperLedger = z.infer<typeof paperLedgerSchema>;
export const orderHistorySchema = paperLedgerSchema.extend({
  sourceCount: z.int().nonnegative(), unavailable: z.array(z.string()),
});

/**
 * 확인된 누적 체결금액(`fillAmount`)과 체결수량(`filled`)으로 평균 체결단가를 계산한다.
 * 화면 표시 직전에만 반올림하도록 원시 나눗셈 값을 그대로 반환하며, 근거가 불충분하면 `undefined`를 반환한다.
 */
export function averageFillPrice(order: { filled: number; fillAmount?: number }): number | undefined {
  if (
    !Number.isSafeInteger(order.filled) ||
    order.filled <= 0 ||
    typeof order.fillAmount !== 'number' ||
    !Number.isSafeInteger(order.fillAmount) ||
    order.fillAmount <= 0
  ) {
    return undefined;
  }
  return order.fillAmount / order.filled;
}

export const paperAuditActorSchema = z.enum(['system', 'local-user']);
export const paperAuditActionSchema = z.enum([
  'cancel-attempt',
  'cancel-response',
  'sending',
  'response',
  'reconcile',
  'reconcile_contradiction',
  'buy-halt-clear',
  'owner-reanchor',
  'foreign_order',
  'foreign-order-acknowledge',
  'restart',
  'recovery-inspect',
  'recovery-confirm',
]);

export const paperAuditBeforeStatusSchema = z.enum([
  'sending',
  'accepted',
  'unknown',
  'rejected',
  'partial',
  'filled',
  'cancelled',
  'unacknowledged',
  'pending_match',
  'acknowledged',
]);

/** `/orders` 온디맨드 단건 감사 타임라인 항목 스키마 (`evidence`/`recovery` 원문 비노출). */
export const auditTimelineEntrySchema = z.strictObject({
  id: z.string().min(1).max(80),
  at: z.iso.datetime(),
  actor: paperAuditActorSchema,
  action: paperAuditActionSchema,
  before: paperAuditBeforeStatusSchema.nullable(),
  after: paperOrderStatusSchema,
  observedAt: z.iso.datetime().optional(),
  tradeDate: z.string().regex(/^\d{8}$/).optional(),
  recovered: z.boolean(),
});
export type AuditTimelineEntry = z.infer<typeof auditTimelineEntrySchema>;

/** `GET /api/kis/audit?requestId=...&view=timeline` 엄격 응답 스키마 (최신 20건 시간순 + 전체 건수). */
export const auditTimelineResponseSchema = z.strictObject({
  audit: z.array(auditTimelineEntrySchema).max(20),
  total: z.int().nonnegative(),
});
export type AuditTimelineResponse = z.infer<typeof auditTimelineResponseSchema>;

export const dataStatusSchema = z.object({
  environment: z.enum(['demo', 'kis-paper']), source: z.enum(['synthetic', 'kis-rest']),
  phase: z.enum(['disconnected', 'loading', 'ready', 'stale', 'partial', 'error']),
  observedAt: z.iso.datetime().nullable(), lastSuccessAt: z.iso.datetime().nullable(),
  staleAfterMs: z.number().positive(), complete: z.boolean(), error: z.string().nullable(), pages: z.number().int().nonnegative(),
});
const connectionFailureSchema = z.object({
  kind: z.enum(['missing', 'invalid', 'expired', 'permission', 'rate-limit', 'network', 'upstream', 'contract', 'rejected']),
  message: z.string(),
  httpStatus: z.int().min(100).max(599).optional(),
  code: z.string().max(40).optional(),
  trId: z.string().max(30).optional(),
  endpoint: z.string().max(200).optional(),
  detail: z.string().max(200).optional(),
});
export const connectionSchema = z.object({
  balanceSeconds: z.int().min(1).max(600).optional(),
  checkStartedAt: z.iso.datetime().nullable(),
  configured: z.boolean(), mode: z.literal('paper'), connected: z.boolean(), checkedAt: z.iso.datetime().optional(), message: z.string(),
  status: dataStatusSchema.extend({ environment: z.literal('kis-paper'), source: z.literal('kis-rest') }),
  injection: z.object({ phase: z.enum(['unverified', 'missing', 'invalid', 'present']), missing: z.array(z.enum(['KIS_APP_KEY', 'KIS_APP_SECRET', 'KIS_CANO', 'KIS_ACNT_PRDT_CD'])) }),
  authentication: z.object({ phase: z.enum(['unverified', 'loading', 'ready', 'expired', 'error']), lastSuccessAt: z.iso.datetime().nullable(), validUntil: z.iso.datetime().nullable(), retryAt: z.iso.datetime().nullable(), failure: connectionFailureSchema.nullable() }),
  failure: connectionFailureSchema.nullable(),
  balance: z.object({ cash: z.number().nonnegative(), totalEquity: z.number().nonnegative(), settlementCash: z.number().optional(), nextDayCash: z.number().optional(), positions: z.array(z.object({ code: z.string(), name: z.string(), qty: z.number().nonnegative(), sellable: z.number().int().nonnegative().optional(), average: z.number().nonnegative(), price: z.number().positive().nullable() })) }).optional(),
});
export const inconsistentBrokerOrderSummarySchema = z.object({
  brokerId: z.string().min(1),
  organization: z.string().min(1),
  code: codeSchema,
  side: z.enum(['buy', 'sell']),
});
export const paperRiskBaselineSourceSchema = z.enum([
  'autopilot_latch',
  'verified_opening',
  'paper_first_order',
]);
export const paperRiskOrderRowSchema = z.object({
  code: codeSchema,
  side: z.enum(['buy', 'sell']),
  price: z.number().nonnegative(),
  remaining: z.number().int().nonnegative(),
  cancelled: z.boolean(),
  qty: z.number().int().positive().optional(),
  filled: z.number().int().nonnegative().optional(),
  fillAmount: z.number().int().positive().optional(),
  avgFillPrice: z.number().positive().optional(),
  estimatedFeeWon: z.number().int().nonnegative().optional(),
  estimatedTaxWon: z.number().int().nonnegative().optional(),
  costSource: z.literal('estimated').optional(),
});
export const paperRiskSnapshotSchema = z.object({
  day: z.string().regex(/^\d{8}$/),
  baselineEquity: z.number().nonnegative().nullable(),
  baselineSource: paperRiskBaselineSourceSchema.optional(),
  unresolvedCount: z.number().int().nonnegative(),
  inconsistentBrokerOrderCount: z.number().int().nonnegative().optional(),
  inconsistentBrokerOrders: z.array(inconsistentBrokerOrderSummarySchema).optional(),
  warning: z.string().nullable().optional(),
  orders: z
    .object({
      observedAt: z.iso.datetime(),
      rows: z.array(paperRiskOrderRowSchema),
      inconsistentBrokerOrders: z.array(inconsistentBrokerOrderSummarySchema).optional(),
    })
    .nullable(),
});
export const executionBuyHaltSummarySchema = z.object({
  locked: z.boolean(),
  reason: z.string().nullable(),
  tradeDate: z.string().regex(/^\d{8}$/).nullable(),
  brokerId: z.string().min(1).nullable(),
  requestId: z.string().min(1).nullable(),
  lockedAt: z.string().nullable(),
});
export const foreignOrderStatusSchema = z.enum([
  'pending_match',
  'unacknowledged',
  'acknowledged',
  'expired_zero_fill',
]);
export const foreignOrderSummarySchema = z.strictObject({
  id: z.string().min(1).max(160),
  accountFingerprint: z.string().min(1).max(80),
  tradeDate: z.string().regex(/^\d{8}$/),
  organization: z.string().max(10),
  brokerId: z.string().min(1).max(20),
  originalBrokerId: z.string().min(1).max(20).nullable(),
  code: codeSchema,
  name: z.string(),
  side: z.enum(['buy', 'sell']),
  qty: z.number().int().nonnegative(),
  price: z.number().int().nonnegative(),
  cumFilledQty: z.number().int().nonnegative(),
  remainingQty: z.number().int().nonnegative(),
  status: foreignOrderStatusSchema,
  acknowledgedAt: z.string().nullable(),
  acknowledgedReason: z.string().nullable(),
  acknowledgedFilledQty: z.number().int().nonnegative().nullable(),
  firstSeenAt: z.string(),
  lastSeenAt: z.string(),
});
export const alertingStatusSummarySchema = z.strictObject({
  enabled: z.boolean(),
  configured: z.boolean(),
  format: z.enum(['auto', 'slack', 'discord', 'json']),
  maskedTarget: z.string().nullable(),
  configWarning: z.string().nullable(),
  cooldownMs: z.number().int().nonnegative(),
  queueDepth: z.number().int().nonnegative(),
  maxQueueSize: z.number().int().positive(),
  sentCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  droppedCount: z.number().int().nonnegative(),
  suppressedCount: z.number().int().nonnegative(),
  lastEventAt: z.string().nullable(),
  lastSentAt: z.string().nullable(),
  lastErrorAt: z.string().nullable(),
});
export const kisPerformanceSummarySchema = z.strictObject({
  baselineEquity: z.number().nonnegative().nullable(),
  baselineDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  currentEquity: z.number().nonnegative().nullable(),
  totalPnlWon: z.number().nullable(),
  totalReturnPct: z.number().nullable(),
  twrReturnPct: z.number().nullable(),
  dailyPnlWon: z.number().nullable(),
  dailyReturnPct: z.number().nullable(),
  observedDays: z.number().int().nonnegative(),
  isCashFlowAdjusted: z.literal(false),
});

export const stateSnapshotSchema = z.object({
  cash: z.number(), startingEquity: z.number(),
  instruments: z.array(z.object({ code: codeSchema, name: z.string(), market: z.enum(['KOSPI', 'KOSDAQ', 'ETF']), sector: z.string(), price: z.number(), change: z.number(), volume: z.number(), history: z.array(z.number()) })),
  positions: z.array(z.object({ code: codeSchema, qty: z.number(), average: z.number() })),
  orders: z.array(z.object({ id: z.string(), code: codeSchema, side: z.enum(['buy', 'sell']), qty: z.number(), price: z.number(), filledPrice: z.number().optional(), status: z.enum(['pending', 'filled', 'cancelled']), createdAt: z.string(), filledAt: z.string().optional(), source: z.string(), fee: z.number(), requestId: z.string(), orderType: demoOrderTypeSchema.optional(), tax: z.number().nonnegative().optional(), revisedAt: z.string().optional() })),
  watchlist: z.array(masterCodeSchema),
  strategies: z.array(z.object({ ...strategyFields, entryTick: z.int().nonnegative().optional(), id: z.string(), name: z.string(), code: masterCodeSchema, fast: z.number(), slow: z.number(), qty: z.number(), active: z.boolean(), lastSignal: z.enum(['buy', 'sell', 'hold']), lastTick: z.number(), environment: z.enum(['demo', 'kis-paper']).optional(), revision: z.number().int().positive().optional(), run: z.number().int().nonnegative().optional(), lastEvent: z.string().optional(), evaluations: z.array(z.object({ event: z.string(), at: z.iso.datetime(), revision: z.number().int().positive(), signal: z.enum(['buy', 'sell', 'hold']), status: z.enum(['hold', 'blocked', 'sending', 'accepted', 'unknown', 'rejected']), reason: z.string(), requestId: z.uuid().optional(), brokerId: z.string().optional() })).optional() })),
  paperManualMaxQty: paperQuantitySetting.shape.maxQty.default(DEFAULT_PAPER_MAX_QTY),
  risk: riskInput.extend({ halted: z.boolean() }),
  events: z.array(z.object({ id: z.string(), time: z.string(), level: z.enum(['info', 'warning', 'error']), title: z.string(), detail: z.string(), read: z.boolean(), environment: z.enum(['demo', 'kis-paper', 'shared']).optional(), target: z.enum(['orders', 'paper', 'settings', 'risk', 'strategies']).optional(), requestId: z.uuid().optional() })),
  journal: z.array(z.object({ id: z.string(), date: z.string(), code: codeSchema, text: z.string() })),
  tick: z.number(), playing: z.boolean(), revision: z.number().int().nonnegative(), updatedAt: z.string(), instanceId: z.string().min(1), startedAt: z.iso.datetime(), isolated: z.boolean().optional(),
  status: dataStatusSchema.extend({ environment: z.literal('demo'), source: z.literal('synthetic') }), connection: connectionSchema,
  realtime: z.object({ quoteSeconds: z.int().positive().max(600).optional(), phase: z.enum(['stopped', 'connecting', 'reconciling', 'ready', 'disconnected', 'error']), required: z.boolean(), ordersAllowed: z.boolean(), message: z.string(), code: codeSchema.nullable(), lastQuoteAt: z.iso.datetime().nullable(), lastNoticeAt: z.iso.datetime().nullable(), reconciledAt: z.iso.datetime().nullable(), price: z.number().positive().nullable(), fresh: z.boolean() }).optional(),
  paperRisk: paperRiskSnapshotSchema.optional(),
  executionBuyHalt: executionBuyHaltSummarySchema.optional(),
  foreignOrders: z.array(foreignOrderSummarySchema).optional(),
  foreignOrdersDigest: z.string().min(1).optional(),
  foreignOrderBuyBlocked: z.boolean().optional(),
  alerting: alertingStatusSummarySchema.optional(),
  protectiveResumeOnRestart: z.boolean().optional(),
  protectiveOnlyLatch: z.boolean().optional(),
  lastProtectiveResumeEvaluation: protectiveResumeEvaluationSchema.nullable().optional(),
  autopilot: paperAutopilotSnapshotSchema.optional(),
  performanceSummary: kisPerformanceSummarySchema.optional(),
}) satisfies z.ZodType<StateSnapshot>;
