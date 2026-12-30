import type { PortfolioRule } from './portfolio-rules.ts';
import type { StrategyRule, ExitOverlay } from './strategy-rules.ts';
export type Market = 'KOSPI' | 'KOSDAQ' | 'ETF';
export interface Instrument { code: string; name: string; market: Market; sector: string; price: number; change: number; volume: number; history: number[] }
export interface Position { code: string; qty: number; average: number }
export type DemoOrderType = 'LIMIT' | 'MARKET';
export interface Order { id: string; code: string; side: 'buy' | 'sell'; qty: number; price: number; filledPrice?: number; status: 'pending' | 'filled' | 'cancelled'; createdAt: string; filledAt?: string; source: string; fee: number; requestId: string; orderType?: DemoOrderType; tax?: number; revisedAt?: string }
export interface StrategyEvaluation { event: string; at: string; revision: number; signal: 'buy' | 'sell' | 'hold'; status: 'hold' | 'blocked' | 'sending' | 'accepted' | 'unknown' | 'rejected'; reason: string; requestId?: string; brokerId?: string }
export interface Strategy { rule?: StrategyRule | PortfolioRule; overlay?: ExitOverlay; evidence?: {experimentId:string; inputHash:string}; entryTick?: number; id: string; name: string; code: string; fast: number; slow: number; qty: number; active: boolean; lastSignal: 'buy' | 'sell' | 'hold'; lastTick: number; environment?: 'demo' | 'kis-paper'; revision?: number; run?: number; lastEvent?: string; evaluations?: StrategyEvaluation[] }
export interface Risk { maxOrder: number; maxPosition: number; dailyLoss: number; halted: boolean }
export interface Event { id: string; time: string; level: 'info' | 'warning' | 'error'; title: string; detail: string; read: boolean; environment?: 'demo' | 'kis-paper' | 'shared'; target?: 'orders' | 'paper' | 'settings' | 'risk' | 'strategies'; requestId?: string }
export interface Journal { id: string; date: string; code: string; text: string }
export interface State { paperManualMaxQty?: number; cash: number; startingEquity: number; instruments: Instrument[]; positions: Position[]; orders: Order[]; watchlist: string[]; strategies: Strategy[]; risk: Risk; events: Event[]; journal: Journal[]; tick: number; playing: boolean; revision: number; updatedAt: string }
export interface BacktestInput { code: string; fast: number; slow: number; capital: number; feeBps: number; slippageBps: number }
export interface BacktestResult { equity: number[]; trades: { bar: number; date?: string; signalDate?: string; side: 'buy' | 'sell'; price: number; qty: number; fee: number }[]; returnPct: number; maxDrawdown: number; finalEquity: number; fees: number; slippageCost: number; source: string }
export interface Connection { configured: boolean; mode: 'paper'; connected: boolean; checkedAt?: string; message: string; balance?: { cash: number; totalEquity: number; /** item:570 PR-A2: `prvs_rcdl_excc_amt`(D+2 가수도정산금, 음수 가능). 누락·파싱 불가 시 생략. */ settlementCash?: number; /** item:570 PR-A2: `nxdy_excc_amt`(D+1 익일정산금, 음수 가능). 누락·파싱 불가 시 생략. */ nextDayCash?: number; positions: { code: string; name: string; qty: number; sellable?: number; average: number; price: number | null }[] } }
export interface DataStatus { environment: 'demo' | 'kis-paper'; source: 'synthetic' | 'kis-rest'; phase: 'disconnected' | 'loading' | 'ready' | 'stale' | 'partial' | 'error'; observedAt: string | null; lastSuccessAt: string | null; staleAfterMs: number; complete: boolean; error: string | null; pages: number }
export interface ConnectionFailure {
  kind: 'missing' | 'invalid' | 'expired' | 'permission' | 'rate-limit' | 'network' | 'upstream' | 'contract' | 'rejected';
  message: string;
  /** HTTP 응답 상태 코드(존재하는 경우) */
  httpStatus?: number;
  /** 패턴 검증을 통과한 안전한 KIS 오류 코드(예: OPSQ0002, EGW00201) */
  code?: string;
  /** 요청에 사용된 안전한 KIS TR ID */
  trId?: string;
  /** 쿼리스트링을 제거한 요청 경로(pathname) */
  endpoint?: string;
  /** 민감정보를 제거·축약한 안전 진단 요약(최대 160자) */
  detail?: string;
}
export interface ConnectionState extends Connection {
  balanceSeconds?: number;
  checkStartedAt: string | null;
  status: DataStatus;
  injection: { phase: 'unverified' | 'missing' | 'invalid' | 'present'; missing: ('KIS_APP_KEY' | 'KIS_APP_SECRET' | 'KIS_CANO' | 'KIS_ACNT_PRDT_CD')[] };
  authentication: { phase: 'unverified' | 'loading' | 'ready' | 'expired' | 'error'; lastSuccessAt: string | null; validUntil: string | null; retryAt: string | null; failure: ConnectionFailure | null };
  failure: ConnectionFailure | null;
}
export interface InconsistentBrokerOrderSummary { brokerId: string; organization: string; code: string; side: 'buy' | 'sell' }
/** 모의매매 당일 기준자산(`paperRisk.baselineEquity`) 채택 출처. `baselineEquity === null`일 때는 생략한다. */
export type PaperRiskBaselineSource = 'autopilot_latch' | 'verified_opening' | 'paper_first_order';
/**
 * `paperRisk.orders.rows`에 노출되는 당일 브로커 주문 읽기 전용 비민감 관측 행(`#480`).
 * `brokerId`·`originalBrokerId`·`organization`·`requestId`·`accountFingerprint` 등 식별자는 일절 포함하지 않는다.
 */
export interface PaperRiskOrderRow {
  code: string;
  side: 'buy' | 'sell';
  price: number;
  remaining: number;
  cancelled: boolean;
  qty?: number;
  filled?: number;
  fillAmount?: number;
  avgFillPrice?: number;
  estimatedFeeWon?: number;
  estimatedTaxWon?: number;
  costSource?: 'estimated';
}
export interface PaperRiskSnapshot { day: string; baselineEquity: number | null; baselineSource?: PaperRiskBaselineSource; unresolvedCount: number; inconsistentBrokerOrderCount?: number; inconsistentBrokerOrders?: InconsistentBrokerOrderSummary[]; warning?: string | null; orders: { observedAt: string; rows: PaperRiskOrderRow[]; inconsistentBrokerOrders?: InconsistentBrokerOrderSummary[] } | null }
export interface ExecutionBuyHaltSummary {
  locked: boolean;
  reason: string | null;
  tradeDate: string | null;
  brokerId: string | null;
  requestId: string | null;
  lockedAt: string | null;
}
/**
 * 포지션 수량 소유자 구분(`position_owners.owner`).
 * - `autopilot`: 자율 모의매매(`Paper Autopilot`)가 관리·보호청산할 수 있는 수량
 * - `manual`: 수동·장전 등 자동 손절에서 제외되는 비관리 수량
 * - `probation`: 격리 검증 수량 — 프로덕션 실행기(`paper_probation`) 생성 경로는 Phase 2(`#346`)에서 연결되며,
 *   Phase 1-A(`#349`)에서는 원장 스키마·자동 매도 완전 제외·전 자동 매수 경로 Fail-Closed 차단 계약을 선구축한다.
 */
export type PositionOwnerKind = 'autopilot' | 'manual' | 'probation';
export interface PositionOwnerRecord {
  accountFingerprint: string;
  code: string;
  owner: PositionOwnerKind;
  qty: number;
  updatedAt: string;
}
export type ForeignOrderStatus =
  | 'pending_match'
  | 'unacknowledged'
  | 'acknowledged'
  | 'expired_zero_fill';
export interface ForeignOrderSummary {
  id: string;
  accountFingerprint: string;
  tradeDate: string;
  organization: string;
  brokerId: string;
  originalBrokerId: string | null;
  code: string;
  name: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  cumFilledQty: number;
  remainingQty: number;
  status: ForeignOrderStatus;
  acknowledgedAt: string | null;
  acknowledgedReason: string | null;
  acknowledgedFilledQty: number | null;
  firstSeenAt: string;
  lastSeenAt: string;
}
export interface AlertingStatusSummary {
  enabled: boolean;
  configured: boolean;
  format: 'auto' | 'slack' | 'discord' | 'json';
  maskedTarget: string | null;
  configWarning: string | null;
  cooldownMs: number;
  queueDepth: number;
  maxQueueSize: number;
  sentCount: number;
  failedCount: number;
  droppedCount: number;
  suppressedCount: number;
  lastEventAt: string | null;
  lastSentAt: string | null;
  lastErrorAt: string | null;
}
/** `/api/state`에 포함되는 경량 KIS 계좌 성과 요약(대시보드 추가 HTTP 호출 방지용). */
export interface KisPerformanceSummary {
  baselineEquity: number | null;
  baselineDay: string | null;
  currentEquity: number | null;
  totalPnlWon: number | null;
  totalReturnPct: number | null;
  twrReturnPct: number | null;
  dailyPnlWon: number | null;
  dailyReturnPct: number | null;
  observedDays: number;
  isCashFlowAdjusted: false;
}

export interface StateSnapshot extends State {
  realtime?: import('./realtime.ts').RealtimeStatus;
  instanceId: string;
  startedAt: string;
  /** `STOCK_DEV_DEMO_ONLY=1` 격리 개발 환경 여부(`dev:isolated`에서만 `true` 직렬화, 일반 운영·E2E에서는 생략). */
  isolated?: boolean;
  status: DataStatus;
  connection: ConnectionState;
  paperRisk?: PaperRiskSnapshot;
  executionBuyHalt?: ExecutionBuyHaltSummary;
  foreignOrders?: ForeignOrderSummary[];
  foreignOrdersDigest?: string;
  foreignOrderBuyBlocked?: boolean;
  alerting?: AlertingStatusSummary;
  protectiveResumeOnRestart?: boolean;
  protectiveOnlyLatch?: boolean;
  lastProtectiveResumeEvaluation?: import('./paper-autopilot.ts').ProtectiveResumeEvaluation | null;
  autopilot?: import('./paper-autopilot.ts').PaperAutopilotSnapshot;
  performanceSummary?: KisPerformanceSummary;
}
export interface KisQuote {
  code: string;
  price: number;
  change: number;
  upper: number;
  lower: number;
  tickSize: number;
  stopped: boolean;
  receivedAt: string;
  volume?: number;
  sector?: string;
  liquidation?: boolean;
  /** `hts_avls`: HTS 시가총액 원문 수치 (**억 원** 단위, 1억 원 = 100,000,000원; 결측·비수치 시 `null`) */
  marketCapEok?: number | null;
  /** `per`: 주가수익비율 (배, 음수·소수 가능; 결측·비수치 시 `null`) */
  per?: number | null;
  /** `pbr`: 주가순자산비율 (배, 음수·소수 가능; 결측·비수치 시 `null`) */
  pbr?: number | null;
  /** `eps`: 주당순이익 (원, 음수·소수 가능; 결측·비수치 시 `null`) */
  eps?: number | null;
  /** `bps`: 주당순자산가치 (원, 음수·소수 가능; 결측·비수치 시 `null`) */
  bps?: number | null;
  /** `hts_frgn_ehrt`: HTS 외국인 한도 소진율 (%, 결측·비수치 시 `null`) */
  foreignExhaustionPct?: number | null;
  /** `frgn_ntby_qty`: 당일 외국인 순매수 수량 (주, 부호 정수; 결측·비수치 시 `null`) */
  foreignNetBuyQty?: number | null;
  /** `pgtr_ntby_qty`: 당일 프로그램매매 순매수 수량 (주, 부호 정수; 결측·비수치 시 `null`) */
  programNetBuyQty?: number | null;
  /** `w52_hgpr`: 52주 최고가 (원, 양수; 결측·0·비수치 시 `null`) */
  w52High?: number | null;
  /** `w52_lwpr`: 52주 최저가 (원, 양수; 결측·0·비수치 시 `null`) */
  w52Low?: number | null;
  /** `vol_tnrt`: 거래량 회전율 (%, 존재 시; 결측·비수치 시 `null`) */
  volumeTurnoverPct?: number | null;
}
export interface KisBar { date: string; close: number }
export interface KisOrderbookLevel { level: number; price: number; qty: number }
export interface KisOrderbook { code: string; asks: KisOrderbookLevel[]; bids: KisOrderbookLevel[]; totalAskQty: number; totalBidQty: number; asprTime: string | null; observedAt: string; expectedPrice?: number }
export interface KisIntradayBar { date: string; time: string; open: number; high: number; low: number; close: number; volume: number }
export interface KisIntraday { code: string; sessionDate: string; clampedHour: string; bars: KisIntradayBar[]; observedAt: string }
export type DecisionQuoteSource = 'orderbook_ask1' | 'orderbook_bid1' | 'quote_last';
export type DecisionQuoteUnavailableReason =
  | 'MANUAL_ORDER'
  | 'EXTERNAL_ORDER'
  | 'PRE_OPEN_OR_AUCTION'
  | 'ORDERBOOK_EMPTY'
  | 'LEGACY_ORDER';
export type UnknownOrderObservedStatusHint =
  | 'unreceived_suspected'
  | 'accepted'
  | 'partial'
  | 'filled'
  | 'cancelled'
  | 'rejected'
  | 'ambiguous'
  | 'query_failed';

export interface UnknownUniqueExecutionAnchor {
  brokerId: string;
  organization: string;
  filledQty: number;
  fillAmount: number;
  executionObservedAt: string;
  observedAt: string;
}

export interface UnknownOrderObservation {
  observedAt: string;
  attempt: 1 | 2;
  outcome: 'observed' | 'error';
  /** `outcome === 'observed'`이고 손상 행 없이 후보 수를 확정할 수 있을 때만 매칭 후보 수(0, 1, 2+)를 기록하며, 조회 실패·미완료·수량손상 시 절대 `0`으로 기록하지 않는다. */
  observedCandidateCount?: number;
  observedBrokerId?: string;
  observedOrganization?: string;
  observedFilledQty?: number;
  observedRemainingQty?: number;
  observedFillAmount?: number;
  observedStatusHint?: UnknownOrderObservedStatusHint;
  /** 일대일 귀속 유일 후보(`observedCandidateCount === 1`)의 양수 체결(`observedFilledQty > 0`) 최초 관측 시각. */
  executionObservedAt?: string;
  /** 후속 재조회(2차)에서 일시 공백·모호·오류가 발생하더라도 Q2 확정 시 대조할 수 있도록 보존하는 최초 유일 양수 체결 지문. */
  firstUniqueExecution?: UnknownUniqueExecutionAnchor;
  errorSummary?: string;
  lastErrorAt?: string;
  lastErrorAttempt?: 1 | 2;
  lastErrorSummary?: string;
}

export interface BrokerOrder { originalBrokerId?: string; avgFillPrice?: number; fillAmountProvidedZero?: boolean; fillAmount?: number; rejectedQty?: number; quantityInconsistent?: boolean; orderType?: 'market'; orderTime?: string; brokerId: string; date: string; code: string; name: string; side: 'buy' | 'sell'; qty: number; price: number; filled: number; remaining: number; cancelled: boolean; confirmedCancelQty?: number; organization: string }
export interface PaperOrder { unknownObservation?: UnknownOrderObservation; notSent?: boolean; quotaRefunded?: boolean; resolvedBrokerSignature?: string; fillAmount?: number; confirmedCancelQty?: number; rejectedQty?: number; priceCeiling?: number; orderType?: 'market'; decisionQuotePrice?: number; decisionMidPrice?: number; decisionQuoteSource?: DecisionQuoteSource; decisionQuoteUnavailableReason?: DecisionQuoteUnavailableReason; signalSource?: string; strategy?: { id: string; revision: number; event: string; signalBarDate?: string; signal: 'buy' | 'sell' }; requestId: string; code: string; side: 'buy' | 'sell'; qty: number; price: number; createdAt: string; tradeDate: string; status: 'sending' | 'accepted' | 'unknown' | 'rejected' | 'partial' | 'filled' | 'cancelled'; brokerId?: string; organization?: string; filled: number; remaining: number; message: string }
export interface PaperEvidence { observedAt: string; tradeDate: string; orders: BrokerOrder[]; balance: { cash: number; totalEquity: number; positions: { code: string; qty: number }[] } }
export type PaperAuditBeforeStatus =
  | PaperOrder['status']
  | 'unacknowledged'
  | 'pending_match'
  | 'acknowledged';
export interface PaperAudit { id: string; requestId: string; at: string; actor: 'system' | 'local-user'; action: 'cancel-attempt' | 'cancel-response' | 'sending' | 'response' | 'reconcile' | 'reconcile_contradiction' | 'buy-halt-clear' | 'owner-reanchor' | 'foreign_order' | 'foreign-order-acknowledge' | 'restart' | 'recovery-inspect' | 'recovery-confirm'; before: PaperAuditBeforeStatus | null; after: PaperOrder['status']; evidence?: PaperEvidence; autoObservation?: UnknownOrderObservation; recovery?: { evidenceId: string; brokerId: string; organization: string; resolution?: 'cancelled' | 'rejected'; reason?: string }; foreignAcknowledge?: { ids: string[]; acknowledgedIds: string[]; snapshotDigest: string; reason: string }; ownerReanchor?: { code: string; heldQty: number; beforeManagedQty: number; afterManagedQty: number; beforeOwners: { autopilot: number; manual: number; probation: number; total: number }; afterOwners: { autopilot: number; manual: number; probation: number; total: number } } }
export const won = (value: number) => Math.round(value).toLocaleString('ko-KR');
export const equity = (state: State) => state.cash + state.positions.reduce((total, p) => total + p.qty * (state.instruments.find(s => s.code === p.code)?.price ?? p.average), 0);
export const orderStatus = { pending: '접수 · 미체결', filled: '체결', cancelled: '취소' };
