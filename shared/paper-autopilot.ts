import { z } from 'zod';
import { marketDate } from './market-data.ts';
import { krxTickSize } from './quant/friction.ts';

const stockCodeSchema = z.string().regex(/^\d{6}$/);
const etfComponentCodeSchema = z.string().regex(/^[0-9A-Z]{6}$/);
const isoDaySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const intRange = (min: number, max: number) => z.number().int().min(min).max(max);

/** 자율 모의매매(`Paper Autopilot`) 실행 모드 (`live_paper`: KIS 모의 주문 전송, `shadow`: 가상 신호·감사 기록 전용). */
export const paperAutopilotExecutionModeSchema = z.enum(['live_paper', 'shadow']);
export type PaperAutopilotExecutionMode = z.infer<typeof paperAutopilotExecutionModeSchema>;

/** 자율 모의매매 신규 매수 주문 방식 (`marketable_limit`: 호가 깊이 확인 즉시체결 지정가, `market`: 시장가). */
export const paperAutopilotBuyOrderModeSchema = z.enum(['marketable_limit', 'market']);
export type PaperAutopilotBuyOrderMode = z.infer<typeof paperAutopilotBuyOrderModeSchema>;

/** 자율 모의매매 운용 단계. */
export const paperAutopilotPhaseSchema = z.enum([
  'disarmed',
  'restricted_disabled',
  'arming',
  'pre_open_ready',
  'live_ws',
  'defense_only_rest',
  'protective_only',
  'post_close_done',
  'halted',
]);
export type PaperAutopilotPhase = z.infer<typeof paperAutopilotPhaseSchema>;

/** 자율 모의매매 실시간/방어 연결 모드. */
export const paperAutopilotWsModeSchema = z.enum([
  'idle',
  'connecting',
  'live_ws',
  'defense_only_rest',
]);
export type PaperAutopilotWsMode = z.infer<typeof paperAutopilotWsModeSchema>;

/** 자율 모의매매 강제 정지 사유 코드. */
export const paperAutopilotHaltReasonSchema = z
  .enum(['risk_halted', 'unknown_order', 'calendar_stale', 'reconcile_failed', 'auth_failed'])
  .nullable();
export type PaperAutopilotHaltReason = z.infer<typeof paperAutopilotHaltReasonSchema>;

/** 자율 모의매매 주문 의도 구분자. */
export const paperAutopilotOrderIntentSchema = z.enum([
  'entry',
  'rule_exit',
  'take_profit_exit',
  'protective_exit',
]);
export type PaperAutopilotOrderIntent = z.infer<typeof paperAutopilotOrderIntentSchema>;

/** 소유자 확정 기본 자율 모의매매 정책. */
export const DEFAULT_PAPER_AUTOPILOT_POLICY = {
  executionMode: 'live_paper',
  buyOrderMode: 'marketable_limit',
  maxOrderAmount: 1_000_000,
  maxPositionAmount: 2_500_000,
  maxPositions: 5,
  dailyLossLimit: 300_000,
  minCashReservePct: 15,
  maxSpreadBps: 50,
  maxSlippageTicks: 2,
  stopLossPct: 3.5,
  takeProfitPct: 8.0,
  useChandelierTrail: true,
  atrPeriod: 14,
  atrMultiplier: 2.5,
  useStudioCandidates: true,
  autoPostClose: true,
  protectiveResumeOnRestart: false,
} as const;

/** 자율 모의매매 운용 정책 스키마. */
export const paperAutopilotPolicySchema = z.strictObject({
  executionMode: paperAutopilotExecutionModeSchema.default(DEFAULT_PAPER_AUTOPILOT_POLICY.executionMode),
  buyOrderMode: paperAutopilotBuyOrderModeSchema.default(DEFAULT_PAPER_AUTOPILOT_POLICY.buyOrderMode),
  maxOrderAmount: intRange(10_000, 100_000_000).default(DEFAULT_PAPER_AUTOPILOT_POLICY.maxOrderAmount),
  maxPositionAmount: intRange(10_000, 100_000_000).default(DEFAULT_PAPER_AUTOPILOT_POLICY.maxPositionAmount),
  maxPositions: intRange(1, 10).default(DEFAULT_PAPER_AUTOPILOT_POLICY.maxPositions),
  dailyLossLimit: intRange(1_000, 100_000_000).default(DEFAULT_PAPER_AUTOPILOT_POLICY.dailyLossLimit),
  minCashReservePct: z.number().min(15).max(80).default(DEFAULT_PAPER_AUTOPILOT_POLICY.minCashReservePct),
  maxSpreadBps: intRange(5, 300).default(DEFAULT_PAPER_AUTOPILOT_POLICY.maxSpreadBps),
  maxSlippageTicks: intRange(0, 5).default(DEFAULT_PAPER_AUTOPILOT_POLICY.maxSlippageTicks),
  stopLossPct: z.number().min(0.5).max(30).default(DEFAULT_PAPER_AUTOPILOT_POLICY.stopLossPct),
  takeProfitPct: z.number().min(1).max(100).default(DEFAULT_PAPER_AUTOPILOT_POLICY.takeProfitPct),
  useChandelierTrail: z.boolean().default(DEFAULT_PAPER_AUTOPILOT_POLICY.useChandelierTrail),
  atrPeriod: intRange(7, 30).default(DEFAULT_PAPER_AUTOPILOT_POLICY.atrPeriod),
  atrMultiplier: z.number().min(1.5).max(5).default(DEFAULT_PAPER_AUTOPILOT_POLICY.atrMultiplier),
  useStudioCandidates: z.boolean().default(DEFAULT_PAPER_AUTOPILOT_POLICY.useStudioCandidates),
  autoPostClose: z.boolean().default(DEFAULT_PAPER_AUTOPILOT_POLICY.autoPostClose),
  protectiveResumeOnRestart: z
    .boolean()
    .default(DEFAULT_PAPER_AUTOPILOT_POLICY.protectiveResumeOnRestart),
});
export type PaperAutopilotPolicy = z.infer<typeof paperAutopilotPolicySchema>;

/** `POST /api/autopilot/policy` CAS 변경 입력 스키마. */
export const paperAutopilotPolicyPatchSchema = z.strictObject({
  executionMode: paperAutopilotExecutionModeSchema.optional(),
  buyOrderMode: paperAutopilotBuyOrderModeSchema.optional(),
  maxOrderAmount: intRange(10_000, 100_000_000).optional(),
  maxPositionAmount: intRange(10_000, 100_000_000).optional(),
  maxPositions: intRange(1, 10).optional(),
  dailyLossLimit: intRange(1_000, 100_000_000).optional(),
  minCashReservePct: z.number().min(15).max(80).optional(),
  maxSpreadBps: intRange(5, 300).optional(),
  maxSlippageTicks: intRange(0, 5).optional(),
  stopLossPct: z.number().min(0.5).max(30).optional(),
  takeProfitPct: z.number().min(1).max(100).optional(),
  useChandelierTrail: z.boolean().optional(),
  atrPeriod: intRange(7, 30).optional(),
  atrMultiplier: z.number().min(1.5).max(5).optional(),
  useStudioCandidates: z.boolean().optional(),
  autoPostClose: z.boolean().optional(),
  protectiveResumeOnRestart: z.boolean().optional(),
});

export const paperAutopilotPolicyUpdateInputSchema = z
  .strictObject({
    expectedRevision: z.int().nonnegative(),
    policy: paperAutopilotPolicyPatchSchema,
  })
  .refine((v) => Object.keys(v.policy).length > 0, '변경할 정책 항목을 1개 이상 지정하세요.');
export type PaperAutopilotPolicyUpdateInput = z.infer<typeof paperAutopilotPolicyUpdateInputSchema>;

/** `POST /api/autopilot/arm` 및 `POST /api/autopilot/disarm` 입력 스키마. */
export const paperAutopilotArmInputSchema = z
  .strictObject({
    expectedRevision: z.int().nonnegative().optional(),
    adoptExistingHoldings: z.array(stockCodeSchema).max(50).optional().default([]),
    requirePaperAccount: z.literal(true).optional(),
    expectedExecutionMode: paperAutopilotExecutionModeSchema.optional(),
    requirePreOpenWindow: z.boolean().optional(),
  })
  .default({ adoptExistingHoldings: [] });
export type PaperAutopilotArmInput = z.infer<typeof paperAutopilotArmInputSchema>;
export const paperAutopilotDisarmInputSchema = z
  .strictObject({
    reason: z.string().trim().min(1).max(200).optional(),
  })
  .default({});

const voteValueSchema = z.union([z.literal(-1), z.literal(0), z.literal(1)]);
export type VoteValue = z.infer<typeof voteValueSchema>;

export const paperAutopilotVotesSchema = z.strictObject({
  trend: voteValueSchema,
  squeeze: voteValueSchema,
  meanReversion: voteValueSchema,
  breakout: voteValueSchema,
  studio: voteValueSchema,
  totalScore: z.int().min(-5).max(5),
});
export type PaperAutopilotVotes = z.infer<typeof paperAutopilotVotesSchema>;

export const paperAutopilotStudioEvidenceSchema = z.strictObject({
  candidateId: z.string().min(1).max(120),
  genomeId: z.string().min(1).max(120),
  stage: z.enum(['candidate', 'paper_probation']),
  artifactHash: z.string().min(1).max(128),
  datasetSha: z.string().min(1).max(128).nullable(),
});
export type PaperAutopilotStudioEvidence = z.infer<typeof paperAutopilotStudioEvidenceSchema>;

export const paperAutopilotCandidateSchema = z.strictObject({
  code: stockCodeSchema,
  name: z.string().min(1).max(100),
  kind: z.enum(['stock', 'etf']),
  sector: z.string().max(100).optional(),
  heldQty: z.int().nonnegative(),
  asOfDate: marketDate,
  lastClose: z.number().positive(),
  entryTriggerPrice: z.number().positive(),
  breakoutOnly: z.boolean(),
  stopPrice: z.number().nonnegative(),
  takeProfitPrice: z.number().positive(),
  chandelierStop: z.number().nullable(),
  atrValue: z.number().nonnegative().nullable(),
  relativeVolume: z.number().nonnegative(),
  votes: paperAutopilotVotesSchema,
  studioEvidence: paperAutopilotStudioEvidenceSchema.nullable(),
  vetoed: z.boolean(),
  vetoReasons: z.array(z.string()),
  allocatedBudget: z.int().nonnegative(),
  /** SignalBook 최초 생성 시점의 클램프 전 원본 배정 예산(정책 완화 복원 시 절대 상한). */
  originalAllocatedBudget: z.int().nonnegative().optional(),
  exposureRoom: z.int().nonnegative(),
  subscribed: z.boolean(),
  sources: z.array(z.enum(['holding', 'morning', 'studio', 'watchlist', 'liquidity'])),
  reasons: z.array(z.string()),
});
export type PaperAutopilotCandidate = z.infer<typeof paperAutopilotCandidateSchema>;

export const paperAutopilotSignalBookSchema = z.strictObject({
  day: isoDaySchema,
  inputsHash: z.string().regex(/^[0-9a-f]{64}$/),
  generatedAt: z.iso.datetime(),
  midSession: z.boolean(),
  cautiousMacro: z.boolean(),
  studioCandidatesUsed: z.int().nonnegative(),
  subscribedCodes: z.array(stockCodeSchema).max(18),
  candidates: z.array(paperAutopilotCandidateSchema),
  warnings: z.array(z.string()),
  /** SignalBook 생성 시점의 종목별 ETF 구성비 스냅샷(신규 스냅샷 양방향 재클램프용). */
  etfBaskets: z
    .record(stockCodeSchema, z.record(etfComponentCodeSchema, z.number().positive().max(1)))
    .optional(),
  /** SignalBook 생성 시점의 ETF별 원화 현금 비중 스냅샷(0~0.20, 노출 0원 처리 및 바스켓 합계 검증용). */
  etfCashWeights: z.record(etfComponentCodeSchema, z.number().min(0).max(0.2)).optional(),
  /** SignalBook 생성 시점의 ETF별 비주식 잔여 비중 스냅샷(0~0.005, 노출 0 은닉 금지·보수 상한 차감용). */
  etfNonEquityWeights: z.record(etfComponentCodeSchema, z.number().min(0).max(0.005)).optional(),
  /** SignalBook 생성 시점의 미평가 보유 ETF 존재 여부(true 시 보수적 최대 노출 차단). */
  unvaluedHeldEtf: z.boolean().optional(),
  /** SignalBook 생성 시점의 ETF 기초자산·종목별 업종 매핑 스냅샷. */
  constituentSectors: z.record(etfComponentCodeSchema, z.string().max(100)).optional(),
});
export type PaperAutopilotSignalBook = z.infer<typeof paperAutopilotSignalBookSchema>;

export const paperAutopilotPositionStateSchema = z.strictObject({
  code: stockCodeSchema,
  name: z.string().min(1).max(100),
  kind: z.enum(['stock', 'etf']),
  qty: z.int().positive(),
  sellableQty: z.int().nonnegative(),
  averagePrice: z.number().nonnegative(),
  currentPrice: z.number().positive().nullable(),
  highestPrice: z.number().positive(),
  atrValue: z.number().nonnegative().nullable(),
  stopLossPrice: z.number().nonnegative(),
  chandelierStopPrice: z.number().nullable(),
  effectiveStopPrice: z.number().nonnegative(),
  takeProfitPrice: z.number().positive(),
  distanceToStopPct: z.number().nullable(),
  entryDay: isoDaySchema,
  carriedOver: z.boolean(),
  managedByAutopilot: z.boolean().default(true),
  managedQty: z.int().nonnegative().optional(),
  lastPriceObservedAt: z.iso.datetime().optional(),
  priceObsSeq: z.int().nonnegative().optional(),
  positionGeneration: z.int().positive().optional(),
  lastWsExchangeAtMs: z.number().finite().optional(),
  lastWsExchangeDay: isoDaySchema.optional(),
  lastWsVolume: z.int().nonnegative().optional(),
  lastConfirmedVolume: z.int().nonnegative().optional(),
  lastConfirmedVolumeDay: isoDaySchema.optional(),
  priorObservedPrices: z.array(z.number().positive()).max(16).optional(),
  updatedAt: z.iso.datetime(),
});
export type PaperAutopilotPositionState = z.infer<typeof paperAutopilotPositionStateSchema>;

export const paperAutopilotEventKindSchema = z.enum([
  'armed',
  'disarmed',
  'policy_updated',
  'signal_book',
  'order_submitted',
  'order_blocked',
  'shadow_signal',
  'loss_latched',
  'ws_mode',
  'halted',
  'daily_close',
  'foreign_order',
  'protective_resume',
]);
export type PaperAutopilotEventKind = z.infer<typeof paperAutopilotEventKindSchema>;

export const paperAutopilotEventSchema = z.strictObject({
  id: z.string().min(1).max(80),
  at: z.iso.datetime(),
  day: isoDaySchema,
  level: z.enum(['info', 'warning', 'error']),
  kind: paperAutopilotEventKindSchema,
  code: stockCodeSchema.optional(),
  title: z.string().min(1).max(160),
  detail: z.string().max(600),
});
export type PaperAutopilotEvent = z.infer<typeof paperAutopilotEventSchema>;

export const paperAutopilotDailyCloseSchema = z.strictObject({
  day: isoDaySchema,
  completedAt: z.iso.datetime(),
  completeness: z.enum(['complete', 'partial']),
  completenessNote: z.string().nullable(),
  /** 개장·전일 마감 기준자산 미검증 여부(`true`면 신규 매수 보류 · 보호매도 전용). 구 행 호환을 위해 optional. */
  baselineUnverified: z.boolean().optional(),
  baselineEquity: z.number().nonnegative().nullable(),
  closingEquity: z.number().nonnegative().nullable(),
  closingCash: z.number().nonnegative().nullable(),
  /** D+2 가수도정산금(`prvs_rcdl_excc_amt`, 미수·정산 차감 시 음수 가능 — nonnegative 금지). 누락 시 null, 구 행 호환 optional. */
  closingSettlementCash: z.number().nullable().optional(),
  /** D+1 익일정산금(`nxdy_excc_amt`, 미수·정산 차감 시 음수 가능 — nonnegative 금지). 누락·비유한 시 폴백 없이 null, 구 행 호환 optional(`#480`). */
  closingNextDayCash: z.number().nullable().optional(),
  /** 당일 계좌 전체 체결 주문의 정규화 원장(`broker_executions`) 주문별 최신 누적 추정비용(`수수료 + 거래세`) 합계(원). 체결 0건이면 0, 불완전·모순 1건 이상 시 null(`#480`). */
  estimatedCostWon: z.number().int().nonnegative().nullable().optional(),
  /** 당일 계좌 전체 기준 장전 기보유 포트폴리오(개장 정산현금 + 기보유 종목×당일 확정 종가)를 무거래 보유했을 때의 벤치마크 평가액(원). 정산 차감 음수 가능성을 고려해 nonnegative 미적용, 미검증·종가 결측 시 null, 구 행 호환 optional(`#572`). */
  holdEquity: z.number().nullable().optional(),
  /** 당일 계좌 전체 기준 거래 순기여(`closingEquity - holdEquity`, 원). `closingEquity`(`tot_evlu_amt`)의 D+2 가수도정산금(`prvs_rcdl_excc_amt`)에 이미 KIS 실정산 수수료·거래세가 차감되어 있으므로 `estimatedCostWon`을 절대 이중 차감하지 않는다. `closingEquity` 또는 `holdEquity`가 null이면 null, 구 행 호환 optional(`#572`). */
  tradingContribution: z.number().nullable().optional(),
  pnlAmount: z.number().nullable(),
  pnlPct: z.number().nullable(),
  ordersCount: z.int().nonnegative(),
  filledBuyCount: z.int().nonnegative(),
  filledSellCount: z.int().nonnegative(),
  carriedPositions: z.array(
    z.strictObject({
      code: stockCodeSchema,
      qty: z.int().positive(),
      highestPrice: z.number().positive(),
      effectiveStopPrice: z.number().nonnegative(),
    }),
  ),
  syncTriggered: z.boolean(),
  syncStatus: z.string().nullable(),
  syncRunId: z.string().min(1).max(80).nullable().optional(),
  syncCompletedAt: z.iso.datetime().nullable().optional(),
  syncReasonCode: z.string().max(80).nullable().optional(),
  journalId: z.string().nullable(),
});
export type PaperAutopilotDailyClose = z.infer<typeof paperAutopilotDailyCloseSchema>;

export const protectiveResumeEvaluationSchema = z.strictObject({
  evaluatedAt: z.iso.datetime(),
  outcome: z.enum(['entered_protective_only', 'remained_disarmed']),
  resumed: z.boolean(),
  blockReasons: z.array(z.string()),
  recentRestartCount10m: z.int().nonnegative(),
  priorArmed: z.boolean(),
  priorArmedDay: isoDaySchema.nullable(),
  currentDay: isoDaySchema,
});
export type ProtectiveResumeEvaluation = z.infer<typeof protectiveResumeEvaluationSchema>;

export const autoReconcileStateSchema = z.enum([
  'idle',
  'scheduled',
  'running',
  'retrying',
  'completed',
  'incomplete',
  'cancelled',
]);
export type AutoReconcileState = z.infer<typeof autoReconcileStateSchema>;

export const autoReconcileStatusSummarySchema = z.strictObject({
  state: autoReconcileStateSchema,
  attemptsCompleted: z.int().min(0).max(2),
  maxAttempts: z.literal(2),
  nextScheduledAt: z.iso.datetime().nullable(),
  lastObservedAt: z.iso.datetime().nullable(),
  allUniqueTerminal: z.boolean(),
  summary: z.string().max(400),
});
export type AutoReconcileStatusSummary = z.infer<typeof autoReconcileStatusSummarySchema>;

export const paperAutopilotSnapshotSchema = z.strictObject({
  revision: z.int().positive(),
  armed: z.boolean(),
  armedAt: z.iso.datetime().nullable(),
  phase: paperAutopilotPhaseSchema,
  wsMode: paperAutopilotWsModeSchema,
  haltReason: paperAutopilotHaltReasonSchema,
  /** 활성 강제 정지(`phase === 'halted'`) 최초 진입 시각(ISO-8601). 하위 호환 optional. */
  haltedSince: z.iso.datetime().nullable().optional(),
  /** 활성 강제 정지 경과 시간(분 단위 정수). 정지 상태가 아니거나 시각 미상 시 null. 하위 호환 optional. */
  staleHaltMinutes: z.int().nonnegative().nullable().optional(),
  /** KRX 영업일 정규장 시간대 내 장기 정지 임계(5분 이상) 도달 여부. 하위 호환 optional. */
  isProlongedHalt: z.boolean().optional(),
  /** `unknown_order` 정지 직후 제한된 자동 읽기 전용 대조 실행 상태 요약. 하위 호환 optional. */
  autoReconcileStatus: autoReconcileStatusSummarySchema.nullable().optional(),
  /** 당일 개장·전일 마감 기준자산 미검증 여부(`true`면 신규 매수 보류 · 보호매도 전용). 하위 호환 optional. */
  baselineUnverified: z.boolean().optional(),
  protectiveResumeOnRestart: z.boolean().optional(),
  protectiveOnlyLatch: z.boolean().optional(),
  lastProtectiveResumeEvaluation: protectiveResumeEvaluationSchema.nullable().optional(),
  day: isoDaySchema,
  calendarFresh: z.boolean(),
  calendarWarning: z.string().nullable(),
  policy: paperAutopilotPolicySchema,
  effectiveLimits: z.strictObject({
    maxOrderAmount: z.int().positive(),
    maxPositionAmount: z.int().positive(),
    dailyLossLimit: z.int().positive(),
    minCashReservePct: z.number().min(15).max(80),
    maxPositions: z.int().min(1).max(10),
    ledgerOrderCount: z.int().nonnegative(),
    ledgerBuyAllowed: z.boolean(),
    ledgerProtectiveExitSlotsRemaining: z.int().nonnegative(),
  }),
  lossLatch: z.strictObject({
    day: isoDaySchema,
    baselineEquity: z.number().nonnegative().nullable(),
    currentEquity: z.number().nonnegative().nullable(),
    drawdown: z.number().nullable(),
    dailyLossLimit: z.int().positive(),
    locked: z.boolean(),
  }),
  session: z.strictObject({
    hasKisCredentials: z.boolean(),
    hasHtsId: z.boolean(),
    wsOwned: z.boolean(),
    socketOwner: z.enum(['manual', 'morning', 'autopilot']).nullable(),
    subscribedCodes: z.array(stockCodeSchema).max(18),
    reconciledAt: z.iso.datetime().nullable(),
    lastDefensePollAt: z.iso.datetime().nullable(),
  }),
  signalBook: paperAutopilotSignalBookSchema.nullable(),
  positions: z.array(paperAutopilotPositionStateSchema),
  dailyClose: paperAutopilotDailyCloseSchema.nullable(),
  events: z.array(paperAutopilotEventSchema).max(200),
  message: z.string(),
});
export type PaperAutopilotSnapshot = z.infer<typeof paperAutopilotSnapshotSchema>;

/** 원장 전체 용량(1,000건) 및 보호매도 전용 예비 슬롯 경계(950건). */
export const AUTOPILOT_LEDGER_BUY_CAP = 950;
export const AUTOPILOT_LEDGER_HARD_CAP = 1_000;
export const MAX_AUTOPILOT_WS_SUBSCRIPTIONS = 18;
export const MAX_AUTOPILOT_EVENTS = 200;
export const AUTOPILOT_REJECT_BACKOFF_MS = [30_000, 120_000, 300_000] as const;
export const AUTOPILOT_LOCAL_UNSENT_BACKOFF_MS = 10_000;
export const AUTOPILOT_MAX_REJECTS_PER_INTENT = 3;
export const AUTOPILOT_DAILY_ATTEMPT_CAP = 40;
export const AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP = AUTOPILOT_LEDGER_HARD_CAP - AUTOPILOT_LEDGER_BUY_CAP;
export const AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT = 15;
/** 당일 유효 `approval_key`를 재사용할 수 있는 1차 일시 WS 단절(정각 세션 리셋 등) 시 빠른 재연결 대기 하한·상한 및 조건부 양보 한도(ms/%). */
export const AUTOPILOT_WS_INITIAL_RECONNECT_MS = 1_000;
export const AUTOPILOT_WS_INITIAL_RECONNECT_MAX_MS = 2_500;
export const AUTOPILOT_WS_INITIAL_YIELD_MAX_MS = 3_000;
export const AUTOPILOT_WS_YIELD_QUOTE_FRESH_MS = 5_000;
export const AUTOPILOT_WS_YIELD_STOP_BUFFER_PCT = 1.0;
/** 2차 이상 연속 WS 실패 또는 접속키 재발급이 필요한 재연결의 지수 백오프 기본값(ms). */
export const AUTOPILOT_WS_RETRY_BASE_MS = 5_000;
/** `live_ws` 상태에서도 관리 보유 종목의 실시간 틱이 이 시간(ms) 이상 갱신되지 않으면 REST 손절 방어 폴링을 병행한다. */
export const AUTOPILOT_LIVE_WS_STALE_HOLDING_MS = 30_000;
/** `unknown_order` 강제 정지 직후 자동 읽기 전용 대조 백오프 오프셋(`[+5초, +25초]` 최대 2회, `#531` Q1 확정). */
export const UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS = [5_000, 25_000] as const;
/** 장기 정지 로컬 무-KIS 워치독 주기(60초). */
export const PROLONGED_HALT_WATCHDOG_INTERVAL_MS = 60_000;
/** KRX 정규장 내 장기 정지 경보 마일스톤(`[5, 15, 30, 60, 120]`분, 이후 60분 간격, `#531` Q3 확정). */
export const PROLONGED_HALT_MILESTONES_MINUTES = [5, 15, 30, 60, 120] as const;
export const PROLONGED_HALT_REPEAT_MINUTES = 60;

/**
 * 경과 분(`elapsedMinutes`)에 대해 현재 도달한 최고 장기 정지 마일스톤(분)을 반환한다.
 * - `5분` 미만이면 `null`을 반환한다.
 * - `120분` 이후에는 `60분` 간격(`120, 180, 240, ...`)을 반환하며, 프로세스 재시작 시에도 통과한 최고 단계 1개만 결정한다.
 */
export function computeHighestProlongedHaltMilestone(elapsedMinutes: number): number | null {
  if (!Number.isFinite(elapsedMinutes) || elapsedMinutes < PROLONGED_HALT_MILESTONES_MINUTES[0]) {
    return null;
  }
  const whole = Math.floor(elapsedMinutes);
  if (whole >= 120) {
    return 120 + Math.floor((whole - 120) / PROLONGED_HALT_REPEAT_MINUTES) * PROLONGED_HALT_REPEAT_MINUTES;
  }
  for (let i = PROLONGED_HALT_MILESTONES_MINUTES.length - 1; i >= 0; i--) {
    const m = PROLONGED_HALT_MILESTONES_MINUTES[i]!;
    if (whole >= m) return m;
  }
  return null;
}

/**
 * 2023년 이후 통합 KRX 호가단위(코스피·코스닥 공통 주식 / 국내 상장 ETF) 단일 진실 원천(`shared/quant/friction.ts`) 재노출.
 */
export { krxTickSize };

/**
 * 기준 가격에서 KRX 호가단위 경계를 따라 `ticks` 틱만큼 상향 이동한 가격을 반환한다.
 */
export function stepUpKrxTicks(price: number, ticks: number, kind: 'stock' | 'etf' = 'stock'): number {
  let current = price;
  for (let i = 0; i < ticks; i++) {
    current += krxTickSize(current, kind);
  }
  return current;
}

/**
 * 기준 가격에서 KRX 호가단위 경계를 따라 `ticks` 틱만큼 하향 이동한 가격을 반환한다.
 */
export function stepDownKrxTicks(price: number, ticks: number, kind: 'stock' | 'etf' = 'stock'): number {
  let current = price;
  for (let i = 0; i < ticks; i++) {
    if (current <= 1) break;
    const step = krxTickSize(current - 1, kind);
    current = Math.max(1, current - step);
  }
  return current;
}
