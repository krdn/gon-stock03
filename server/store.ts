import { addDays, type DailyRun, type MasterInstrument, type MasterSnapshot, type MasterState, type RemovedInstrument, type StoredBar, type SyncRun } from '../shared/market-data.ts';
import {
  ETF_PDF_MAX_SYNC_CODES,
  ETF_SYMBOL_CODE_REGEX,
  KODEX_FID_REGEX,
  TIGER_KR7_ISIN_REGEX,
  normalizeEtfAsOfDate,
  verifyEtfBasketInvariants,
  type EtfPdfAdapterSourceKind,
  type EtfPdfSnapshotStatus,
  type EtfPdfSourceKind,
  type VerifiedEtfConstituent,
} from '../shared/etf-pdf.ts';
import { redactSensitive } from './redact.ts';
import { checkCalendarFreshness, isKrxTradingDay, isoDay } from '../shared/krx-calendar.ts';
import { AFTER_OPEN_BLOCK_REASON, type MorningReport } from '../shared/morning.ts';
import {
  AUTOPILOT_DAILY_ATTEMPT_CAP,
  AUTOPILOT_LEDGER_BUY_CAP,
  AUTOPILOT_LOCAL_UNSENT_BACKOFF_MS,
  AUTOPILOT_MAX_REJECTS_PER_INTENT,
  AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT,
  AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP,
  AUTOPILOT_REJECT_BACKOFF_MS,
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  MAX_AUTOPILOT_EVENTS,
  paperAutopilotDailyCloseSchema,
  paperAutopilotEventSchema,
  paperAutopilotPolicySchema,
  paperAutopilotPositionStateSchema,
  paperAutopilotSignalBookSchema,
  type PaperAutopilotDailyClose,
  type PaperAutopilotEvent,
  type PaperAutopilotOrderIntent,
  type PaperAutopilotPolicy,
  type PaperAutopilotPositionState,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import {
  approvalBinding,
  captureWindowPriority,
  resolveEffectiveDailyRunCaptureWindow,
  type ExchangeNoticeOrigin,
  type OncePolicy,
} from '../shared/trading-policy.ts';
import { calcDemoFee, calcKrStockTax } from '../shared/contracts.ts';
import type { PaperKrxSession } from './paper.ts';
import type { PlanKind, PlanRecord } from '../shared/trading-plan.ts';
import { DatabaseSync } from 'node:sqlite';
import { displayOrders } from './order-history.ts';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, openSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { initialState } from '../shared/fixtures.ts';
import type {
  State,
  PaperOrder,
  PaperAudit,
  BrokerOrder,
  DecisionQuoteSource,
  DecisionQuoteUnavailableReason,
  PositionOwnerKind,
  PositionOwnerRecord,
  ForeignOrderStatus,
  ForeignOrderSummary,
} from '../shared/model.ts';
import type { Experiment } from '../shared/backtest.ts';
import { paperEvent, presentEvent } from './events.ts';
import { record } from './engine.ts';

import { assertStrategyIdentity, type StrategyContract } from './strategy-contract.ts';
import { AccountLeaseManager, type AccountLeaseOptions } from './account-lease.ts';
import { koreaDate } from './kis.ts';

/** `paper_orders` 활성 테이블 회전 발동 임계치 및 목표 잔여 건수. */
const PAPER_ORDERS_ROTATION_THRESHOLD = AUTOPILOT_LEDGER_BUY_CAP - 50; // 900
const PAPER_ORDERS_ROTATION_TARGET = AUTOPILOT_LEDGER_BUY_CAP - 150; // 800

export interface AutopilotRangeReconcileMeta {
  readonly todayCompact: string;
  readonly coveredFromCompact: string;
  readonly rangeQueryFailed: boolean;
  readonly hasInconsistentHistoricalRows: boolean;
}

/** 정규화 체결 원장(`broker_executions`) 단건 스냅샷 레코드. */
export interface BrokerExecutionRecord {
  readonly id: number;
  readonly accountFingerprint: string;
  readonly requestId: string | null;
  readonly tradeDate: string;
  readonly organization: string;
  readonly brokerId: string;
  readonly originalBrokerId: string | null;
  readonly code: string;
  readonly side: 'buy' | 'sell';
  readonly assetKind: 'stock' | 'etf' | 'unknown';
  readonly orderType: 'limit' | 'market';
  readonly orderPrice: number;
  readonly cumFilledQty: number;
  readonly deltaFilledQty: number;
  readonly cumFilledAmtWon: number;
  readonly deltaFilledAmtWon: number;
  readonly derivedAvgPrice: number;
  readonly priceSource: string;
  readonly cumEstimatedFeeWon: number;
  readonly deltaEstimatedFeeWon: number;
  readonly cumEstimatedTaxWon: number;
  readonly deltaEstimatedTaxWon: number;
  readonly costSource: string;
  readonly decisionQuotePrice: number | null;
  readonly decisionMidPrice: number | null;
  readonly decisionQuoteSource: DecisionQuoteSource | null;
  readonly decisionQuoteUnavailableReason: DecisionQuoteUnavailableReason | null;
  readonly strategyId: string | null;
  readonly signalSource: string | null;
  readonly observedAt: string;
  /** 동일 주문 분할 체결 묶음의 최초 체결 관측 시각(`listBrokerExecutions` 조회 시 채워짐 · 기존 호출자 하위 호환용 선택 필드). */
  readonly firstObservedAt?: string;
}

export type BrokerExecutionContradictionCode =
  | 'CUM_QTY_DECREASED'
  | 'CUM_AMT_DECREASED'
  | 'CUM_AMT_MISMATCH_AT_SAME_QTY'
  | 'NON_POSITIVE_DELTA_AMT'
  | 'MISSING_CUM_AMT_ON_INCREMENT'
  | 'POSITION_OWNER_MANAGED_QTY_MISMATCH'
  | 'POSITION_OWNER_SUM_EXCEEDS_HELD'
  | 'BROKER_HELD_BELOW_AUTOPILOT_MANAGED';

/** 종목별 소유자(`autopilot` / `manual` / `probation`) 수량 스냅샷 요약. */
export interface SymbolPositionOwners {
  readonly autopilot: number;
  readonly manual: number;
  readonly probation: number;
  readonly total: number;
  readonly hasRows: boolean;
  readonly latestUpdatedAt: string | null;
}

/** 외부 주문(`foreign_orders`) 영속 원장 레코드. */
export interface ForeignOrderRecord extends ForeignOrderSummary {
  readonly priorDateVerifiedOn?: string | null;
  readonly body: string;
}

/** `POST /api/kis/foreign-orders/acknowledge` 비즈니스 규칙 오류(404 / 409). */
export class ForeignOrderAcknowledgeError extends Error {
  constructor(
    readonly status: 404 | 409,
    readonly reasonCode: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ForeignOrderAcknowledgeError';
  }
}

/**
 * 현재 미확인(`status === 'unacknowledged'`) 외부 주문 목록의 결정론적 SHA-256 스냅샷 지문을 계산한다.
 */
export function computeUnacknowledgedForeignOrdersDigest(
  rows: readonly Pick<
    ForeignOrderSummary,
    | 'id'
    | 'tradeDate'
    | 'organization'
    | 'brokerId'
    | 'code'
    | 'side'
    | 'qty'
    | 'price'
    | 'cumFilledQty'
    | 'remainingQty'
    | 'status'
  >[],
): string {
  const canonical = rows
    .filter((r) => r.status === 'unacknowledged')
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((r) => [
      r.id,
      r.tradeDate,
      r.organization,
      r.brokerId,
      r.code,
      r.side,
      r.qty,
      r.price,
      r.cumFilledQty,
      r.remainingQty,
    ]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export type BrokerExecutionReconcileResult =
  | { status: 'recorded'; record: BrokerExecutionRecord }
  | { status: 'idempotent'; latest: BrokerExecutionRecord }
  | { status: 'pending_zero_amt'; strikeCount: number; detail: string }
  | { status: 'skipped_unfilled' }
  | { status: 'skipped_no_amount' }
  | { status: 'skipped_inconsistent_broker_row' }
  | {
      status: 'contradiction';
      reasonCode: BrokerExecutionContradictionCode;
      detail: string;
    };
const SETTLED_PAPER_STATUSES = new Set<PaperOrder['status']>(['filled', 'cancelled', 'rejected']);

const SAVE_SYNC_ATTEMPT_BUSY_CAP_MS = 200;
const SAVE_SYNC_MAX_BUSY_ELAPSED_MS = 1_200;
const SAVE_SYNC_RETRY_DELAYS_MS = [15, 35, 70] as const;
const DAILY_CLOSE_ALLOWED_TOP_KEYS: ReadonlySet<string> = new Set(
  Object.keys(paperAutopilotDailyCloseSchema.shape),
);
const DAILY_CLOSE_ALLOWED_CARRIED_KEYS: ReadonlySet<string> = new Set(
  Object.keys(paperAutopilotDailyCloseSchema.shape.carriedPositions.element.shape),
);

/**
 * SQLite 잠금 경합(`SQLITE_BUSY` / `SQLITE_LOCKED` / `database is locked`) 예외 여부를 판별한다.
 */
export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybe = err as { errcode?: unknown; errstr?: unknown; message?: unknown };
  if (typeof maybe.errcode === 'number') {
    const baseCode = maybe.errcode & 0xff;
    if (baseCode === 5 || baseCode === 6) return true;
  }
  const text = `${typeof maybe.errstr === 'string' ? maybe.errstr : ''} ${typeof maybe.message === 'string' ? maybe.message : ''}`.toLowerCase();
  return (
    text.includes('database is locked') ||
    text.includes('database table is locked') ||
    text.includes('sqlite_busy') ||
    text.includes('sqlite_locked')
  );
}

/**
 * KRX 개장일 캘린더 기준으로 `currentDay`(`YYYY-MM-DD` 또는 `YYYYMMDD`)의 정확히 직전 1영업일(`YYYY-MM-DD`)을 반환한다.
 * 기준일 또는 탐색 중 지나는 과거 날짜의 KRX 달력 스냅샷이 미검증(stale)이면 보수적으로 `null`을 반환한다.
 */
export function previousKrxTradingDay(currentDay: string): string | null {
  const iso = isoDay(currentDay);
  if (!checkCalendarFreshness(iso).fresh) {
    return null;
  }
  let cursorCompact = iso.replaceAll('-', '');
  for (let step = 0; step < 30; step++) {
    cursorCompact = addDays(cursorCompact, -1);
    const candidateIso = isoDay(cursorCompact);
    if (!checkCalendarFreshness(candidateIso).fresh) {
      return null;
    }
    if (isKrxTradingDay(candidateIso)) {
      return candidateIso;
    }
  }
  return null;
}

/** 직전 프로세스 세션의 자율 운용 재기동 컨텍스트(`Store` 생성자가 읽기 전용 캡처, 재개 판단은 절대 수행하지 않음). */
export interface AutopilotRestartContext {
  readonly priorArmed: boolean;
  readonly priorArmedAt: string | null;
  readonly priorArmedDay: string | null;
  readonly priorSessionId: string | null;
  readonly priorHalted: boolean;
  readonly priorHaltReason: string | null;
  readonly capturedAt: string;
}

/** `r3-m2`: `consumePendingPositionOwnerReanchorInTx`가 반환하는 종목별 소유자·관리수량 재정렬 내역. */
export interface PositionOwnerReanchorEntry {
  readonly code: string;
  readonly heldQty: number;
  readonly beforeManagedQty: number;
  readonly afterManagedQty: number;
  readonly beforeOwners: {
    readonly autopilot: number;
    readonly manual: number;
    readonly probation: number;
    readonly total: number;
  };
  readonly afterOwners: {
    readonly autopilot: number;
    readonly manual: number;
    readonly probation: number;
    readonly total: number;
  };
}

/** SQLite `etf_constituent_snapshots` 메타데이터 DTO (#415). */
export interface StoredEtfConstituentSnapshotMeta {
  readonly id: number;
  readonly etfCode: string;
  readonly asOfDate: string;
  readonly sourceKind: EtfPdfSourceKind;
  readonly status: EtfPdfSnapshotStatus;
  readonly constituentCount: number;
  readonly excludedZeroRowCount: number;
  readonly equityWeight: number;
  readonly cashWeight: number;
  readonly nonEquityWeight: number;
  readonly totalEvalAmount: number | null;
  readonly reportedRatioSum: number | null;
  readonly payloadSha256: string;
  readonly rejectReason: string | null;
  readonly syncRunId: string | null;
  readonly fetchedAt: string;
}

/** 구성종목 배열까지 포함한 SQLite `verified` ETF 스냅샷 DTO (#415). */
export interface StoredEtfConstituentSnapshot extends StoredEtfConstituentSnapshotMeta {
  readonly constituents: readonly VerifiedEtfConstituent[];
}

/** SQLite `etf_source_mappings` 원천 식별자(`fId` / `ISIN`) 매핑 DTO (#415). */
export interface StoredEtfSourceMapping {
  readonly etfCode: string;
  readonly sourceKind: EtfPdfAdapterSourceKind;
  readonly externalId: string;
  readonly isin: string | null;
  readonly etfName: string | null;
  readonly verifiedAt: string;
  readonly updatedAt: string;
}

/** `Store.saveEtfConstituentSnapshot` 원자 적재 입력 DTO (#415). */
export type SaveEtfConstituentSnapshotInput =
  | {
      readonly status: 'verified';
      readonly etfCode: string;
      readonly asOfDate: string;
      readonly sourceKind: EtfPdfSourceKind;
      readonly constituents: readonly VerifiedEtfConstituent[];
      readonly excludedZeroRowCount?: number;
      readonly equityWeight: number;
      readonly cashWeight: number;
      readonly nonEquityWeight: number;
      readonly totalEvalAmount?: number | null;
      readonly reportedRatioSum?: number | null;
      readonly payloadSha256: string;
      readonly syncRunId?: string | null;
      readonly fetchedAt: string;
    }
  | {
      readonly status: 'rejected';
      readonly etfCode: string;
      readonly asOfDate: string;
      readonly sourceKind: EtfPdfSourceKind;
      readonly excludedZeroRowCount?: number;
      readonly equityWeight?: number;
      readonly cashWeight?: number;
      readonly nonEquityWeight?: number;
      readonly totalEvalAmount?: number | null;
      readonly reportedRatioSum?: number | null;
      readonly payloadSha256: string;
      readonly rejectReason: string;
      readonly syncRunId?: string | null;
      readonly fetchedAt: string;
    };

interface PositionOwnerSyncCursorSnapshot {
  readonly sellFills: Record<string, number>;
  readonly buyFills: Record<string, number>;
  readonly updatedAt: string;
  readonly seedGraceArmed: boolean;
  readonly seedSellAllowance: number;
  readonly contradictionStrike: number;
}

function isoTimestampToKstDay(iso: string | null | undefined): string | null {
  if (!iso || typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(new Date(ms));
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      deepFreeze(value[i]);
    }
  } else {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export class AutopilotHaltedConflictError extends Error {
  readonly reasonCode = 'AUTOPILOT_HALTED' as const;
  constructor(readonly haltReason: string | null) {
    super(
      '자율 모의매매가 강제 정지(halted) 상태이므로 운영자 수동 점검·재가동 전에는 장전 자동 무장을 실행할 수 없습니다.',
    );
    this.name = 'AutopilotHaltedConflictError';
  }
}

export class Store {
  private db: DatabaseSync;
  readonly accountLease: AccountLeaseManager;
  private closed = false;
  private pendingRotationWarnings: string[] = [];
  private flushingRotationWarnings = false;
  private commitGeneration = 0;
  private pendingTxWorkspaceWrite = false;
  private inManagedImmediateTx = false;
  private workspaceCache: {
    dataVersion: number;
    commitGeneration: number;
    state: State;
  } | null = null;
  /**
   * 당일(`todayCompact`) 신규 자율 매수 체결의 일시 잔고 미반영(Read-Skew) 관측 상태를 종목별로 추적한다(무DDL).
   * - 1회차 일시 지연은 워터마크 보류로 허용하되, 연속 2회차 대조에서도 직전 회차 요구 수량 대비 잔고 부족이 해소되지 않으면
   *   실손실·영구 불일치로 판정해 즉시 Fail-Closed `executionBuyHalt`로 승격한다.
   */
  private pendingBuyShortfallBySymbol = new Map<
    string,
    {
      dayCompact: string;
      requiredManagedQty: number;
      sellFillsSnapshot: Record<string, number>;
    }
  >();
  private checkStrategyStartup(contract?: StrategyContract) {
    const has = (name: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const pinned = has('strategy_contract') && this.db.prepare('SELECT body FROM strategy_contract WHERE id=1').get()?.body;
    if (pinned && pinned !== JSON.stringify(contract)) throw new Error('원장에 고정된 전략 계약이 필요합니다.');
    if (contract && (has('paper_run') || !has('workspace'))) throw new Error('전략 전용 원장을 확인하세요.');
    if (contract && !pinned) {
      const row = this.db.prepare('SELECT body FROM workspace WHERE id=1').get();
      const state: State = JSON.parse(String(row?.body));
      const strategy = state.strategies.find(s => s.id === contract.strategyId);
      assertStrategyIdentity(contract, strategy);
    }
  }
  constructor(
    readonly path: string,
    startup?: { contract?: StrategyContract; leaseOptions?: AccountLeaseOptions; now?: () => number },
  ) {
    const startupNowMs = startup?.now ? startup.now() : Date.now();
    const startupNowIso = new Date(startupNowMs).toISOString();
    if (path !== ':memory:') for (const suffix of ['', '-wal', '-shm']) {
      let fd: number;
      try {
        fd = openSync(path + suffix, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (suffix ? 0 : constants.O_CREAT), 0o600);
      } catch (error) {
        if (suffix && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) throw new Error('DB는 현재 사용자가 소유한 단일 일반 파일이어야 합니다. 원본을 보존하세요.');
        fchmodSync(fd, 0o600);
      } finally { closeSync(fd); }
    }
    this.db = new DatabaseSync(path);
    try { if (startup) this.checkStrategyStartup(startup.contract); }
    catch (error) { this.db.close(); throw error; }
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL, body TEXT NOT NULL);');
    this.db.exec(`CREATE TABLE IF NOT EXISTS paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_orders_archive (seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, archived_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_baseline (day TEXT PRIMARY KEY, equity REAL NOT NULL);`);
    this.db.exec('CREATE TABLE IF NOT EXISTS trading_plans (kind TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS trading_pins (run_id TEXT PRIMARY KEY, draft_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL);');
    this.db.exec('CREATE TABLE IF NOT EXISTS strategy_contract (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS strategy_claim (request_id TEXT PRIMARY KEY, event TEXT NOT NULL UNIQUE, amount INTEGER NOT NULL CHECK(amount>0), dispatched INTEGER NOT NULL DEFAULT 0);');
    this.db.exec('CREATE TABLE IF NOT EXISTS paper_order_checks (request_id TEXT PRIMARY KEY, observed_at TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS paper_order_meta (request_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS realtime_guard (id INTEGER PRIMARY KEY CHECK(id=1));');
    this.db.exec('CREATE TABLE IF NOT EXISTS paper_event_read (id TEXT PRIMARY KEY);');
    this.db.exec('CREATE TABLE IF NOT EXISTS paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL); CREATE INDEX IF NOT EXISTS paper_audit_request ON paper_audit(request_id);');
    this.db.exec('CREATE TABLE IF NOT EXISTS paper_contradiction_guard (request_id TEXT PRIMARY KEY, signature TEXT NOT NULL, updated_at TEXT NOT NULL, account_fingerprint TEXT);');
    const contradictionGuardCols = this.db
      .prepare('PRAGMA table_info(paper_contradiction_guard)')
      .all() as { name?: unknown }[];
    if (!contradictionGuardCols.some((c) => c.name === 'account_fingerprint')) {
      this.db.exec('ALTER TABLE paper_contradiction_guard ADD COLUMN account_fingerprint TEXT');
    }
    // position_owners: 포지션 수량 단일 진실원 (probation 프로덕션 생성 경로인 paper_probation 실행기는 Phase 2 #346에서 연결됨)
    this.db.exec(`CREATE TABLE IF NOT EXISTS position_owners (
        account_fingerprint TEXT NOT NULL,
        code TEXT NOT NULL,
        owner TEXT NOT NULL CHECK(owner IN ('autopilot', 'manual', 'probation')),
        qty INTEGER NOT NULL CHECK(qty >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY(account_fingerprint, code, owner)
      );
      CREATE INDEX IF NOT EXISTS idx_position_owners_account_code ON position_owners(account_fingerprint, code);
      CREATE TABLE IF NOT EXISTS position_owner_sync_cursors (
        account_fingerprint TEXT NOT NULL,
        code TEXT NOT NULL,
        sell_fills_json TEXT NOT NULL,
        buy_fills_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL,
        seed_grace_armed INTEGER NOT NULL DEFAULT 0,
        seed_sell_allowance INTEGER NOT NULL DEFAULT 0,
        contradiction_strike INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(account_fingerprint, code)
      );
      CREATE TABLE IF NOT EXISTS foreign_orders (
        id TEXT PRIMARY KEY,
        account_fingerprint TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        organization TEXT NOT NULL,
        broker_id TEXT NOT NULL,
        original_broker_id TEXT,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
        qty INTEGER NOT NULL,
        price INTEGER NOT NULL,
        cum_filled_qty INTEGER NOT NULL,
        remaining_qty INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending_match', 'unacknowledged', 'acknowledged', 'expired_zero_fill')),
        acknowledged_at TEXT,
        acknowledged_reason TEXT,
        acknowledged_filled_qty INTEGER,
        prior_date_verified_on TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_foreign_orders_account_status ON foreign_orders(account_fingerprint, status, trade_date);`);
    const ownerCursorCols = this.db
      .prepare('PRAGMA table_info(position_owner_sync_cursors)')
      .all() as { name?: unknown }[];
    if (!ownerCursorCols.some((c) => c.name === 'buy_fills_json')) {
      this.db.exec(
        "ALTER TABLE position_owner_sync_cursors ADD COLUMN buy_fills_json TEXT NOT NULL DEFAULT '{}'",
      );
    }
    if (!ownerCursorCols.some((c) => c.name === 'seed_grace_armed')) {
      this.db.exec(
        'ALTER TABLE position_owner_sync_cursors ADD COLUMN seed_grace_armed INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!ownerCursorCols.some((c) => c.name === 'seed_sell_allowance')) {
      this.db.exec(
        'ALTER TABLE position_owner_sync_cursors ADD COLUMN seed_sell_allowance INTEGER NOT NULL DEFAULT 0',
      );
    }
    if (!ownerCursorCols.some((c) => c.name === 'contradiction_strike')) {
      this.db.exec(
        'ALTER TABLE position_owner_sync_cursors ADD COLUMN contradiction_strike INTEGER NOT NULL DEFAULT 0',
      );
    }
    const foreignOrderCols = this.db
      .prepare('PRAGMA table_info(foreign_orders)')
      .all() as { name?: unknown }[];
    if (!foreignOrderCols.some((c) => c.name === 'prior_date_verified_on')) {
      this.db.exec('ALTER TABLE foreign_orders ADD COLUMN prior_date_verified_on TEXT');
    }
    this.db.exec(`CREATE TABLE IF NOT EXISTS broker_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_fingerprint TEXT NOT NULL,
        request_id TEXT,
        trade_date TEXT NOT NULL,
        organization TEXT NOT NULL DEFAULT '',
        broker_id TEXT NOT NULL,
        original_broker_id TEXT,
        code TEXT NOT NULL,
        side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
        asset_kind TEXT NOT NULL CHECK(asset_kind IN ('stock', 'etf', 'unknown')),
        order_type TEXT NOT NULL CHECK(order_type IN ('limit', 'market')),
        order_price INTEGER NOT NULL,
        cum_filled_qty INTEGER NOT NULL CHECK(cum_filled_qty > 0),
        delta_filled_qty INTEGER NOT NULL CHECK(delta_filled_qty > 0),
        cum_filled_amt_won INTEGER NOT NULL CHECK(cum_filled_amt_won > 0),
        delta_filled_amt_won INTEGER NOT NULL CHECK(delta_filled_amt_won > 0),
        derived_avg_price REAL NOT NULL,
        price_source TEXT NOT NULL DEFAULT 'derived_avg',
        cum_estimated_fee_won INTEGER NOT NULL CHECK(cum_estimated_fee_won >= 0),
        delta_estimated_fee_won INTEGER NOT NULL CHECK(delta_estimated_fee_won >= 0),
        cum_estimated_tax_won INTEGER NOT NULL CHECK(cum_estimated_tax_won >= 0),
        delta_estimated_tax_won INTEGER NOT NULL CHECK(delta_estimated_tax_won >= 0),
        cost_source TEXT NOT NULL DEFAULT 'estimated',
        decision_quote_price INTEGER,
        decision_mid_price REAL,
        decision_quote_source TEXT,
        decision_quote_unavailable_reason TEXT,
        strategy_id TEXT,
        signal_source TEXT,
        observed_at TEXT NOT NULL,
        UNIQUE(account_fingerprint, trade_date, organization, broker_id, cum_filled_qty)
      );
      CREATE INDEX IF NOT EXISTS idx_broker_executions_request_id ON broker_executions(request_id);
      CREATE INDEX IF NOT EXISTS idx_broker_executions_account_date_code ON broker_executions(account_fingerprint, trade_date, code);
      CREATE TABLE IF NOT EXISTS broker_execution_buy_halt (
        account_fingerprint TEXT PRIMARY KEY,
        locked INTEGER NOT NULL DEFAULT 1 CHECK(locked IN (0, 1)),
        reason TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        broker_id TEXT NOT NULL,
        request_id TEXT,
        locked_at TEXT NOT NULL,
        owner_reanchor_pending INTEGER NOT NULL DEFAULT 0 CHECK(owner_reanchor_pending IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS broker_execution_zero_amt_grace (
        account_fingerprint TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        organization TEXT NOT NULL DEFAULT '',
        broker_id TEXT NOT NULL,
        strike_count INTEGER NOT NULL DEFAULT 1,
        last_filled_qty INTEGER NOT NULL,
        first_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_fingerprint, trade_date, organization, broker_id)
      );`);
    const brokerExecCols = this.db.prepare('PRAGMA table_info(broker_executions)').all() as { name?: unknown }[];
    if (!brokerExecCols.some((c) => c.name === 'decision_mid_price')) {
      this.db.exec('ALTER TABLE broker_executions ADD COLUMN decision_mid_price REAL');
    }
    const buyHaltCols = this.db.prepare('PRAGMA table_info(broker_execution_buy_halt)').all() as { name?: unknown }[];
    if (!buyHaltCols.some((c) => c.name === 'owner_reanchor_pending')) {
      this.db.exec(
        'ALTER TABLE broker_execution_buy_halt ADD COLUMN owner_reanchor_pending INTEGER NOT NULL DEFAULT 0',
      );
    }
    this.db.exec('CREATE TABLE IF NOT EXISTS market_master (exchange TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS market_instruments (code TEXT PRIMARY KEY, exchange TEXT NOT NULL, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS daily_runs (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS daily_bars (run_id TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(run_id,date));');
    this.db.exec(`CREATE TABLE IF NOT EXISTS morning_reports (id TEXT PRIMARY KEY, account TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, approved TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS morning_approved ON morning_reports(account,day) WHERE approved IS NOT NULL;
      CREATE TABLE IF NOT EXISTS morning_signals (report TEXT NOT NULL, event TEXT NOT NULL, code TEXT NOT NULL, side TEXT NOT NULL, price INTEGER NOT NULL, at TEXT NOT NULL, outcome TEXT NOT NULL, request TEXT, PRIMARY KEY(report,event,code));
      CREATE TABLE IF NOT EXISTS morning_additions (report TEXT NOT NULL,code TEXT NOT NULL,body TEXT NOT NULL,expires INTEGER NOT NULL,approved TEXT,PRIMARY KEY(report,code));
      CREATE TABLE IF NOT EXISTS morning_claim (request TEXT PRIMARY KEY,report TEXT NOT NULL,code TEXT NOT NULL,buy_amount INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS morning_carry (account TEXT NOT NULL, day TEXT NOT NULL, code TEXT NOT NULL, report TEXT NOT NULL, qty INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account,day,code));
      CREATE TABLE IF NOT EXISTS morning_close (report TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS morning_stops (account TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY(account,day));
      CREATE TABLE IF NOT EXISTS morning_daily_bars (code TEXT NOT NULL, date TEXT NOT NULL, body TEXT NOT NULL, collected_at TEXT NOT NULL, PRIMARY KEY(code,date));
      CREATE INDEX IF NOT EXISTS morning_daily_bars_date ON morning_daily_bars(date);
      CREATE TABLE IF NOT EXISTS morning_scan_meta (code TEXT PRIMARY KEY, to_date TEXT NOT NULL, calendar_hash TEXT NOT NULL, status TEXT NOT NULL, checked_at TEXT NOT NULL);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS market_sync_runs (
        id TEXT PRIMARY KEY,
        trigger TEXT NOT NULL CHECK(trigger IN ('post_close', 'manual')),
        source_label TEXT NOT NULL CHECK(source_label IN ('장후 동기화', '수동 실행')),
        target_date TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'partial', 'skipped', 'failed', 'interrupted')),
        reason_code TEXT,
        calendar_source TEXT,
        calendar_verified INTEGER NOT NULL DEFAULT 0 CHECK(calendar_verified IN (0, 1)),
        scope_limit INTEGER NOT NULL CHECK(scope_limit BETWEEN 1 AND 50),
        total_symbols INTEGER NOT NULL DEFAULT 0,
        succeeded_symbols INTEGER NOT NULL DEFAULT 0,
        failed_symbols INTEGER NOT NULL DEFAULT 0,
        master_refreshed INTEGER NOT NULL DEFAULT 0 CHECK(master_refreshed IN (0, 1)),
        started_at TEXT NOT NULL,
        finished_at TEXT,
        summary_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS market_sync_runs_started ON market_sync_runs(started_at DESC);
      CREATE INDEX IF NOT EXISTS market_sync_runs_target ON market_sync_runs(target_date, started_at DESC);`);
    if (!this.db.prepare('PRAGMA table_info(morning_scan_meta)').all().some(row => row.name === 'source'))
      this.db.exec("ALTER TABLE morning_scan_meta ADD COLUMN source TEXT NOT NULL DEFAULT 'morning_scan' CHECK(source IN ('morning_scan','post_close_sync','manual_sync'))");
    this.db.exec('CREATE TABLE IF NOT EXISTS backtest_experiments (id TEXT PRIMARY KEY, body TEXT NOT NULL);');
    this.db.exec(`CREATE INDEX IF NOT EXISTS daily_sync_group
      ON daily_runs(body->>'$.code', body->>'$.adjustment')
      WHERE body->>'$.triggerSource' IN ('manual_sync','post_close_sync');
      CREATE INDEX IF NOT EXISTS experiment_input_run ON backtest_experiments(body->>'$.snapshot.input.runId');
      CREATE INDEX IF NOT EXISTS experiment_collection_run ON backtest_experiments(body->>'$.snapshot.collection.id');`);
    this.db.exec('CREATE TABLE IF NOT EXISTS market_removed (code TEXT PRIMARY KEY, body TEXT NOT NULL);');
    this.db.exec(`CREATE TABLE IF NOT EXISTS autopilot_config (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS autopilot_signal_books (account TEXT NOT NULL, day TEXT NOT NULL, inputs_hash TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_claims (signal_key TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, account TEXT NOT NULL, day TEXT NOT NULL, code TEXT NOT NULL, side TEXT NOT NULL, intent TEXT NOT NULL, reserved_amount INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS autopilot_positions (account TEXT NOT NULL, code TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account, code));
      CREATE TABLE IF NOT EXISTS autopilot_monotonic_counters (counter_key TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS autopilot_position_closures (account TEXT NOT NULL, code TEXT NOT NULL, closed_after_claim_rowid INTEGER NOT NULL DEFAULT 0, closed_at TEXT NOT NULL, PRIMARY KEY(account, code));
      CREATE TABLE IF NOT EXISTS autopilot_position_tracking (account TEXT NOT NULL, code TEXT NOT NULL, managed_qty INTEGER NOT NULL, sell_fills_json TEXT NOT NULL, ap_buy_fills_json TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account, code));
      CREATE TABLE IF NOT EXISTS autopilot_loss_latch (account TEXT NOT NULL, day TEXT NOT NULL, baseline_equity REAL NOT NULL, locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)), updated_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_events (id TEXT PRIMARY KEY, account TEXT NOT NULL, day TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS autopilot_events_account_created ON autopilot_events(account, created_at DESC);
      CREATE TABLE IF NOT EXISTS autopilot_daily_close (account TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_reject_guard (account TEXT NOT NULL, day TEXT NOT NULL, code TEXT NOT NULL, intent TEXT NOT NULL, reject_count INTEGER NOT NULL DEFAULT 0, cooldown_until_ms INTEGER NOT NULL DEFAULT 0, last_reason TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(account, day, code, intent));
      CREATE TABLE IF NOT EXISTS autopilot_daily_quota (account TEXT NOT NULL, day TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, rate_limit_until_ms INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_protective_quota (account TEXT NOT NULL, day TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_quota_refunds (request_id TEXT PRIMARY KEY, account TEXT NOT NULL, day TEXT NOT NULL, intent TEXT NOT NULL, refunded_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS account_loss_latch (account TEXT NOT NULL, day TEXT NOT NULL, locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)), source TEXT NOT NULL, baseline_equity REAL, observed_equity REAL, loss_limit REAL, locked_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_baseline_state (account TEXT NOT NULL, day TEXT NOT NULL, unverified INTEGER NOT NULL DEFAULT 0 CHECK(unverified IN (0,1)), pre_open_verified INTEGER NOT NULL DEFAULT 0 CHECK(pre_open_verified IN (0,1)), reason TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(account, day));
      CREATE TABLE IF NOT EXISTS autopilot_restart_context (
        id INTEGER PRIMARY KEY CHECK(id=1),
        prior_armed INTEGER NOT NULL DEFAULT 0 CHECK(prior_armed IN (0, 1)),
        prior_armed_at TEXT,
        prior_armed_day TEXT,
        prior_session_id TEXT,
        prior_halted INTEGER NOT NULL DEFAULT 0 CHECK(prior_halted IN (0, 1)),
        prior_halt_reason TEXT,
        captured_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS process_restart_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        restarted_at_ms INTEGER NOT NULL,
        restarted_at TEXT NOT NULL,
        session_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_process_restart_log_ms ON process_restart_log(restarted_at_ms DESC);
      CREATE TABLE IF NOT EXISTS etf_constituent_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        etf_code TEXT NOT NULL,
        as_of_date TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('kodex_api', 'tiger_ajax', 'kis_api')),
        status TEXT NOT NULL CHECK(status IN ('verified', 'rejected')),
        constituent_count INTEGER NOT NULL CHECK(constituent_count >= 0),
        excluded_zero_row_count INTEGER NOT NULL DEFAULT 0 CHECK(excluded_zero_row_count >= 0),
        equity_weight REAL NOT NULL DEFAULT 0,
        cash_weight REAL NOT NULL DEFAULT 0,
        non_equity_weight REAL NOT NULL DEFAULT 0,
        total_eval_amount REAL,
        reported_ratio_sum REAL,
        payload_sha256 TEXT NOT NULL,
        reject_reason TEXT,
        sync_run_id TEXT,
        fetched_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_etf_snapshots_verified_unique
        ON etf_constituent_snapshots(etf_code, as_of_date, source_kind)
        WHERE status = 'verified';
      CREATE INDEX IF NOT EXISTS idx_etf_snapshots_lookup
        ON etf_constituent_snapshots(etf_code, status, as_of_date DESC, fetched_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_etf_snapshots_prune
        ON etf_constituent_snapshots(etf_code, source_kind, status, as_of_date DESC, fetched_at DESC, id DESC);
      CREATE TABLE IF NOT EXISTS etf_constituents (
        snapshot_id INTEGER NOT NULL,
        constituent_code TEXT NOT NULL,
        constituent_name TEXT NOT NULL,
        weight REAL NOT NULL CHECK(weight > 0 AND weight <= 1),
        shares REAL,
        eval_amount REAL,
        reported_ratio REAL,
        PRIMARY KEY(snapshot_id, constituent_code),
        FOREIGN KEY(snapshot_id) REFERENCES etf_constituent_snapshots(id)
      );
      CREATE INDEX IF NOT EXISTS idx_etf_constituents_code
        ON etf_constituents(constituent_code);
      CREATE TABLE IF NOT EXISTS etf_source_mappings (
        etf_code TEXT NOT NULL,
        source_kind TEXT NOT NULL CHECK(source_kind IN ('kodex_api', 'tiger_ajax')),
        external_id TEXT NOT NULL,
        isin TEXT,
        etf_name TEXT,
        verified_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(etf_code, source_kind)
      );`);
    this.backfillLegacyContradictionGuardAccounts();
    this.migrateLegacyPositionOwners();
    this.accountLease = new AccountLeaseManager(path, startup?.leaseOptions);
    const hadExistingWorkspace = Boolean(this.db.prepare('SELECT 1 FROM workspace WHERE id=1').get());
    const initWorkspaceRes = this.db
      .prepare('INSERT OR IGNORE INTO workspace VALUES (1, 1, ?)')
      .run(JSON.stringify(initialState()));
    if (Number(initWorkspaceRes.changes ?? 0) > 0) {
      this.recordCommittedWorkspaceWrite();
    }
    const row = this.db.prepare('SELECT schema_version FROM workspace WHERE id=1').get();
    if (row?.schema_version !== 1) throw new Error('지원하지 않는 저장 형식입니다. 원본 DB를 보존하세요.');
    let autopilotWasArmed = false;
    let capturedPriorArmedAt: string | null = null;
    let capturedPriorArmedDay: string | null = null;
    let capturedPriorSessionId: string | null = null;
    let capturedPriorHalted = false;
    let capturedPriorHaltReason: string | null = null;
    const rawAutopilotCfg = this.db.prepare('SELECT revision, body FROM autopilot_config WHERE id=1').get();
    if (rawAutopilotCfg?.body) {
      try {
        const parsedCfg = JSON.parse(String(rawAutopilotCfg.body)) as {
          policy?: unknown;
          armed?: unknown;
          armedAt?: unknown;
          armedDay?: unknown;
          sessionId?: unknown;
          halted?: unknown;
          haltReason?: unknown;
          haltedAt?: unknown;
          haltedAccount?: unknown;
        };
        const migratedPolicy = this.migrateStoredAutopilotPolicy(parsedCfg.policy);
        autopilotWasArmed = parsedCfg.armed === true;
        capturedPriorArmedAt = typeof parsedCfg.armedAt === 'string' ? parsedCfg.armedAt : null;
        capturedPriorArmedDay =
          typeof parsedCfg.armedDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsedCfg.armedDay)
            ? parsedCfg.armedDay
            : isoTimestampToKstDay(capturedPriorArmedAt);
        capturedPriorSessionId = typeof parsedCfg.sessionId === 'string' ? parsedCfg.sessionId : null;
        capturedPriorHalted = parsedCfg.halted === true;
        capturedPriorHaltReason =
          capturedPriorHalted && typeof parsedCfg.haltReason === 'string' ? parsedCfg.haltReason : null;
        const capturedPriorHaltedAt =
          capturedPriorHalted &&
          typeof parsedCfg.haltedAt === 'string' &&
          Number.isFinite(Date.parse(parsedCfg.haltedAt))
            ? parsedCfg.haltedAt
            : null;
        const capturedPriorHaltedAccount =
          capturedPriorHalted &&
          typeof parsedCfg.haltedAccount === 'string' &&
          parsedCfg.haltedAccount.trim().length > 0
            ? parsedCfg.haltedAccount.trim()
            : null;
        if (autopilotWasArmed) {
          // Store 생성자는 DB armed만 안전 해제하고 직전 컨텍스트/halted/haltedAt은 영속 보존한다(재개 판단은 절대 수행하지 않음).
          this.db
            .prepare('UPDATE autopilot_config SET body=? WHERE id=1')
            .run(
              JSON.stringify({
                policy: migratedPolicy,
                armed: false,
                armedAt: null,
                armedDay: null,
                sessionId: null,
                halted: capturedPriorHalted,
                haltReason: capturedPriorHaltReason,
                haltedAt: capturedPriorHaltedAt,
                haltedAccount: capturedPriorHaltedAccount,
              }),
            );
        }
      } catch {
        this.db
          .prepare('UPDATE autopilot_config SET body=? WHERE id=1')
          .run(
            JSON.stringify({
              policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY },
              armed: false,
              armedAt: null,
              armedDay: null,
              sessionId: null,
              halted: false,
              haltReason: null,
              haltedAt: null,
              haltedAccount: null,
            }),
          );
      }
    }
    this.db
      .prepare(
        `INSERT INTO autopilot_restart_context
           (id, prior_armed, prior_armed_at, prior_armed_day, prior_session_id, prior_halted, prior_halt_reason, captured_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           prior_armed = excluded.prior_armed,
           prior_armed_at = excluded.prior_armed_at,
           prior_armed_day = excluded.prior_armed_day,
           prior_session_id = excluded.prior_session_id,
           prior_halted = excluded.prior_halted,
           prior_halt_reason = excluded.prior_halt_reason,
           captured_at = excluded.captured_at`,
      )
      .run(
        autopilotWasArmed ? 1 : 0,
        capturedPriorArmedAt,
        capturedPriorArmedDay,
        capturedPriorSessionId,
        capturedPriorHalted ? 1 : 0,
        capturedPriorHaltReason,
        startupNowIso,
      );
    if (hadExistingWorkspace) {
      this.recordProcessRestartTimestamp(startupNowMs, capturedPriorSessionId);
    }
    this.update(state => {
      state.playing = false;
      const active = state.strategies.filter(s => s.active);
      active.forEach(s => { s.active = false; s.run = (s.run ?? 0) + 1; });
      for (const strategy of state.strategies) for (const evaluation of strategy.evaluations ?? []) if (evaluation.status === 'sending') { evaluation.status = 'unknown'; evaluation.reason = '평가 중 서버 재시작 · 주문 원장 대조 필요 · 자동 재전송 없음'; }
      if (active.length) record(state, '서버 재시작으로 전략 정지', '주문과 잔고를 확인한 뒤 개별 재개하세요.', 'warning');
      if (autopilotWasArmed) record(state, '서버 재시작으로 자율 모의매매 해제', '계좌와 주문을 대조한 뒤 명시적으로 다시 가동하세요.', 'warning', { environment: 'kis-paper', target: 'paper' });
    });
    for (const order of this.paperOrders()) if (order.status === 'sending') this.savePaper({ ...order, status: 'unknown', message: '전송 중 서버가 재시작되었습니다. KIS 계좌 대조가 필요합니다.' }, { actor: 'system', action: 'restart', before: 'sending' });
    this.db.exec("UPDATE autopilot_claims SET status='unknown' WHERE status='sending'");
    this.db.exec(`UPDATE morning_signals SET outcome=COALESCE(
      (SELECT json_extract(body,'$.status') FROM paper_orders WHERE request_id=morning_signals.request),
      (SELECT json_extract(body,'$.status') FROM paper_orders_archive WHERE request_id=morning_signals.request),
      '서버 중단 · 원장 재확인'
    ) WHERE outcome='검사 중'`);
    this.rotateSettledPaperOrders(koreaDate());
    for (const run of this.dailyRuns()) if (run.status.phase === 'loading') this.saveDaily({ ...run, status: { ...run.status, phase: 'partial', complete: false, error: '수집 중 서버가 재시작되었습니다. 마지막 저장 구간부터 재개하세요.' } });
    this.saveMasterStates(this.masterData().sources.filter(state => state.phase === 'loading').map(state => ({ ...state, phase: 'error', error: '마스터 수집 중 서버가 재시작되었습니다. 다시 수집하세요.' })));
    const bootNowIso = new Date().toISOString();
    this.db.prepare(`UPDATE market_sync_runs SET status=CASE WHEN succeeded_symbols>0 OR master_refreshed=1 THEN 'partial' ELSE 'interrupted' END,
      reason_code='SERVER_RESTART', finished_at=?, summary_json=json_set(summary_json,'$.message','동기화 중 서버가 재시작됐습니다. 완료 종목만 보존했습니다.') WHERE status='running'`).run(bootNowIso);
    this.recoverRunningAutopilotDailyCloseSync(bootNowIso);
  }
  private mapSyncRunRow(r: Record<string, unknown>): SyncRun {
    return {
      runId: String(r.id),
      trigger: r.trigger as SyncRun['trigger'],
      sourceLabel: String(r.source_label),
      targetDate: String(r.target_date),
      status: r.status as SyncRun['status'],
      reasonCode: (r.reason_code as string | null) ?? null,
      calendarSource: String(r.calendar_source),
      calendarVerified: !!r.calendar_verified,
      scopeLimit: Number(r.scope_limit),
      totalSymbols: Number(r.total_symbols),
      succeededSymbols: Number(r.succeeded_symbols),
      failedSymbols: Number(r.failed_symbols),
      masterRefreshed: !!r.master_refreshed,
      startedAt: String(r.started_at),
      finishedAt: (r.finished_at as string | null) ?? null,
      summary: JSON.parse(String(r.summary_json)),
    };
  }
  /**
   * `market_sync_runs` 진행·확정 상태 및 연동된 `autopilot_daily_close` 마감 동기화 메타데이터를 원자적으로 저장한다.
   * - 최외곽 호출(`!this.db.isTransaction`)에서 쓰기 잠금 경합(`SQLITE_BUSY`)이 발생하면 시도당 `PRAGMA busy_timeout`을
   *   짧은 상한(`200ms`, 호출자가 더 낮게 설정한 경우 그 값 유지)으로 캡핑하고 단조 시계 총 경과 상한(`1,200ms`) 안에서만
   *   짧은 지터 백오프(`15ms → 35ms → 70ms`)로 재시도한 뒤 `finally`에서 기존 `busy_timeout`(`5,000ms`)을 복원한다(`#417 n9`, `PR #418 m1`).
   */
  saveSync(r: SyncRun) {
    const apply = () => {
      this.db.prepare(`INSERT INTO market_sync_runs
        (id,trigger,source_label,target_date,status,reason_code,calendar_source,calendar_verified,scope_limit,total_symbols,
         succeeded_symbols,failed_symbols,master_refreshed,started_at,finished_at,summary_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,reason_code=excluded.reason_code,calendar_verified=excluded.calendar_verified,
         scope_limit=excluded.scope_limit,total_symbols=excluded.total_symbols,succeeded_symbols=excluded.succeeded_symbols,failed_symbols=excluded.failed_symbols,
         master_refreshed=excluded.master_refreshed,finished_at=excluded.finished_at,summary_json=excluded.summary_json`)
        .run(r.runId,r.trigger,r.sourceLabel,r.targetDate,r.status,r.reasonCode,r.calendarSource,+r.calendarVerified,r.scopeLimit,
          r.totalSymbols,r.succeededSymbols,r.failedSymbols,+r.masterRefreshed,r.startedAt,r.finishedAt,JSON.stringify(r.summary));
      if (r.status !== 'running') {
        const sp = `sp_sync_daily_close_${randomUUID().replaceAll('-', '')}`;
        this.db.exec(`SAVEPOINT ${sp}`);
        try {
          this.reconcileAutopilotDailyCloseForSyncRun(r);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        }
      }
    };
    if (this.db.isTransaction) {
      this.runInImmediateTx(apply);
      return;
    }
    let prevTimeoutMs = 5_000;
    let mutatedBusyTimeout = false;
    try {
      const row = this.db.prepare('PRAGMA busy_timeout').get() as { timeout?: unknown } | undefined;
      if (typeof row?.timeout === 'number' && Number.isFinite(row.timeout)) {
        prevTimeoutMs = Math.max(0, Math.trunc(row.timeout));
      }
    } catch {
      prevTimeoutMs = 5_000;
    }
    const baseAttemptCapMs = Math.min(prevTimeoutMs, SAVE_SYNC_ATTEMPT_BUSY_CAP_MS);
    const startedMs = performance.now();
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    try {
      for (let attempt = 0; ; attempt++) {
        const elapsedBeforeMs = Math.max(0, performance.now() - startedMs);
        const remainingBeforeMs = SAVE_SYNC_MAX_BUSY_ELAPSED_MS - elapsedBeforeMs;
        const attemptCapMs =
          attempt === 0
            ? baseAttemptCapMs
            : Math.min(baseAttemptCapMs, Math.max(1, Math.floor(remainingBeforeMs)));
        if (prevTimeoutMs > attemptCapMs) {
          try {
            this.db.exec(`PRAGMA busy_timeout = ${attemptCapMs}`);
            mutatedBusyTimeout = true;
          } catch {
            // PRAGMA 적용 실패 시 기존 설정으로 계속 진행한다.
          }
        }
        try {
          this.runInImmediateTx(apply);
          if (attempt > 0) {
            const recoveredElapsedMs = Math.round(Math.max(0, performance.now() - startedMs));
            console.warn(
              JSON.stringify({
                event: 'store_save_sync_busy',
                outcome: 'recovered',
                runId: r.runId,
                trigger: r.trigger,
                status: r.status,
                attempts: attempt + 1,
                elapsedMs: recoveredElapsedMs,
                attemptBusyCapMs: baseAttemptCapMs,
                maxBusyElapsedMs: SAVE_SYNC_MAX_BUSY_ELAPSED_MS,
              }),
            );
          }
          return;
        } catch (err) {
          const elapsedAfterMs = Math.max(0, performance.now() - startedMs);
          const remainingAfterMs = SAVE_SYNC_MAX_BUSY_ELAPSED_MS - elapsedAfterMs;
          const busyErr = isSqliteBusyError(err);
          if (
            this.closed ||
            !busyErr ||
            attempt >= SAVE_SYNC_RETRY_DELAYS_MS.length ||
            remainingAfterMs <= 0
          ) {
            if (busyErr && !this.closed) {
              console.warn(
                JSON.stringify({
                  event: 'store_save_sync_busy',
                  outcome: 'fast_fail',
                  runId: r.runId,
                  trigger: r.trigger,
                  status: r.status,
                  attempts: attempt + 1,
                  elapsedMs: Math.round(elapsedAfterMs),
                  attemptBusyCapMs: baseAttemptCapMs,
                  maxBusyElapsedMs: SAVE_SYNC_MAX_BUSY_ELAPSED_MS,
                }),
              );
            }
            throw err;
          }
          const jitterMs = Math.floor(Math.random() * 6);
          const waitMs = Math.min(
            Math.ceil(remainingAfterMs),
            SAVE_SYNC_RETRY_DELAYS_MS[attempt]! + jitterMs,
          );
          if (waitMs > 0) {
            Atomics.wait(waitBuf, 0, 0, waitMs);
          }
        }
      }
    } finally {
      if (mutatedBusyTimeout && !this.closed) {
        try {
          this.db.exec(`PRAGMA busy_timeout = ${prevTimeoutMs}`);
        } catch {
          // 연결이 이미 닫힌 경우 복원 오류는 무시한다.
        }
      }
    }
  }
  syncRunById(runId: string): SyncRun | null {
    const row = this.db
      .prepare('SELECT * FROM market_sync_runs WHERE id = ?')
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapSyncRunRow(row) : null;
  }
  latestSyncRunForTargetDate(targetDate: string): SyncRun | null {
    const row = this.db
      .prepare('SELECT * FROM market_sync_runs WHERE target_date = ? ORDER BY started_at DESC, rowid DESC LIMIT 1')
      .get(targetDate) as Record<string, unknown> | undefined;
    return row ? this.mapSyncRunRow(row) : null;
  }
  /**
   * `syncRunId`가 없는 레거시 `autopilot_daily_close`(`syncStatus === 'running'`) 대조용(`#417 n8`):
   * - `KIS_UNCONFIGURED`·`BEFORE_CLOSE_BUFFER` 등 처음부터 `running`에 진입하지 않은 `skipped` 실행은 제외한다.
   * - `closeCompletedAt`이 유효할 때는 ① 마감 시각 구간에 실행·기동된 `trigger = 'post_close'` 실행 →
   *   ② 마감 시각에 실제 진행 중이던 중복 결합(`manual`) 실행 → ③ 동일 `targetDate`의 최근접 `trigger = 'post_close'` 실행
   *   순으로 결정론적 우선순위 정렬하여, 후행 무관 실행에 의한 오매칭을 차단하고 `post_close` 우선권을 보장한다.
   */
  findLegacyPostCloseSyncRun(targetDate: string, closeCompletedAt?: string | null): SyncRun | null {
    const parsedCloseMs =
      typeof closeCompletedAt === 'string' && closeCompletedAt.length > 0
        ? Date.parse(closeCompletedAt)
        : Number.NaN;
    if (Number.isFinite(parsedCloseMs)) {
      const closeIso = new Date(parsedCloseMs).toISOString();
      const closeLaunchCeilingIso = new Date(parsedCloseMs + 5_000).toISOString();
      const row = this.db
        .prepare(
          `SELECT * FROM market_sync_runs
           WHERE target_date = ? AND status != 'skipped'
             AND (
               trigger = 'post_close'
               OR (started_at <= ? AND (finished_at IS NULL OR finished_at >= ?))
             )
           ORDER BY
             CASE
               WHEN trigger = 'post_close'
                 AND started_at <= ?
                 AND (finished_at IS NULL OR finished_at >= ?) THEN 0
               WHEN started_at <= ?
                 AND (finished_at IS NULL OR finished_at >= ?) THEN 1
               ELSE 2
             END ASC,
             CASE WHEN trigger = 'post_close' THEN 0 ELSE 1 END ASC,
             ABS(COALESCE(julianday(started_at) - julianday(?), 0)) ASC,
             started_at DESC,
             rowid DESC
           LIMIT 1`,
        )
        .get(
          targetDate,
          closeIso,
          closeIso,
          closeLaunchCeilingIso,
          closeIso,
          closeIso,
          closeIso,
          closeIso,
        ) as Record<string, unknown> | undefined;
      return row ? this.mapSyncRunRow(row) : null;
    }
    const postCloseRow = this.db
      .prepare(
        `SELECT * FROM market_sync_runs
         WHERE target_date = ? AND trigger = 'post_close' AND status != 'skipped'
         ORDER BY started_at DESC, rowid DESC LIMIT 1`,
      )
      .get(targetDate) as Record<string, unknown> | undefined;
    return postCloseRow ? this.mapSyncRunRow(postCloseRow) : null;
  }
  syncRuns(limit:number, finishedOnly=false): SyncRun[] {
    return (
      this.db
        .prepare(`SELECT * FROM market_sync_runs WHERE (?=0 OR status!='running') ORDER BY started_at DESC,rowid DESC LIMIT ?`)
        .all(+finishedOnly, limit) as Record<string, unknown>[]
    ).map((r) => this.mapSyncRunRow(r));
  }
  syncCandidateCodes(account: string, days: string[]): string[] {
    return this.db.prepare(`SELECT DISTINCT json_extract(candidate.value,'$.code') AS code
      FROM morning_reports r, json_each(r.body,'$.candidates') candidate
      WHERE r.account=? AND r.day IN (SELECT value FROM json_each(?))
      ORDER BY r.day DESC,r.rowid DESC,CAST(candidate.key AS INTEGER)`)
      .all(account, JSON.stringify(days)).map(row => String(row.code));
  }
  saveMorning(account: string, report: MorningReport) {
    this.db
      .prepare('INSERT INTO morning_reports(id,account,day,body) SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM morning_reports WHERE account=? AND day=? AND approved IS NOT NULL)')
      .run(report.id, account, report.day, JSON.stringify(report),account,report.day);
  }
  morning(account: string, day: string): MorningReport | null {
    const row = this.db
      .prepare(
        'SELECT body,approved FROM morning_reports WHERE account=? AND day=? ORDER BY approved IS NOT NULL DESC,rowid DESC LIMIT 1',
      )
      .get(account, day);
    return row ? { ...JSON.parse(String(row.body)), approvedAt: row.approved } : null;
  }
  /**
   * 당일(`day`) KST 구간 `[day 00:00:00.000 +09:00, day 09:00:00.000 +09:00)` 안(장전)에
   * 생성된 것이 타임스탬프(`createdAt`)로 입증된 `morning_reports` 행들의 유효 평가자산(`equity > 0`) 중 최댓값을 반환한다.
   */
  verifiedPreOpenMorningEquity(account: string, day: string): number | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const dayStartKstMs = Date.parse(`${day}T00:00:00.000+09:00`);
    const dayOpenKstMs = Date.parse(`${day}T09:00:00.000+09:00`);
    if (
      !Number.isFinite(dayStartKstMs) ||
      !Number.isFinite(dayOpenKstMs) ||
      new Date(dayStartKstMs + 9 * 3_600_000).toISOString().slice(0, 10) !== day
    ) {
      return null;
    }
    const rows = this.db
      .prepare('SELECT body FROM morning_reports WHERE account=? AND day=? ORDER BY rowid DESC')
      .all(account, day);
    let best: number | null = null;
    for (const row of rows) {
      try {
        const parsed = JSON.parse(String(row.body)) as Partial<MorningReport>;
        if (parsed.day !== day || typeof parsed.createdAt !== 'string') continue;
        if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(parsed.createdAt.trim())) continue;
        const tsMs = Date.parse(parsed.createdAt);
        if (!Number.isFinite(tsMs) || tsMs < dayStartKstMs || tsMs >= dayOpenKstMs) continue;
        const tsKstDay = new Date(tsMs + 9 * 3_600_000).toISOString().slice(0, 10);
        if (tsKstDay !== day) continue;
        if (
          Array.isArray(parsed.approvalBlockReasons) &&
          parsed.approvalBlockReasons.includes(AFTER_OPEN_BLOCK_REASON)
        ) {
          continue;
        }
        if (Array.isArray(parsed.gaps) && parsed.gaps.includes(AFTER_OPEN_BLOCK_REASON)) {
          continue;
        }
        if (typeof parsed.equity === 'number' && Number.isFinite(parsed.equity) && parsed.equity > 0) {
          best = best === null ? parsed.equity : Math.max(best, parsed.equity);
        }
      } catch {
        continue;
      }
    }
    return best;
  }
  morningOrders(account:string,day:string):PaperOrder[]{
    return this.db.prepare(`SELECT p.body FROM morning_claim c
      JOIN (SELECT request_id, body FROM paper_orders UNION ALL SELECT request_id, body FROM paper_orders_archive) p ON p.request_id=c.request
      JOIN morning_reports r ON r.id=c.report WHERE r.account=? AND json_extract(p.body,'$.tradeDate')=?`)
      .all(account,day.replaceAll('-','')).map(row=>JSON.parse(String(row.body)) as PaperOrder);
  }
  saveMorningClose(report: string, result: import('./morning-close.ts').MorningClose) {
    this.db
      .prepare(
        "INSERT INTO morning_close VALUES (?,?) ON CONFLICT(report) DO UPDATE SET body=excluded.body WHERE json_extract(morning_close.body,'$.hold') IS NULL",
      )
      .run(report, JSON.stringify(result));
  }
  morningClose(report: string): import('./morning-close.ts').MorningClose | null {
    const row = this.db.prepare('SELECT body FROM morning_close WHERE report=?').get(report);
    return row ? JSON.parse(String(row.body)) : null;
  }
  morningDays(account: string) {
    return this.db
      .prepare('SELECT DISTINCT day FROM morning_reports WHERE account=? ORDER BY day DESC LIMIT 60')
      .all(account)
      .map((r) => String(r.day));
  }
  additions(report: string) {
    return this.db
      .prepare('SELECT body,expires,approved FROM morning_additions WHERE report=? ORDER BY rowid')
      .all(report)
      .map((r) => ({
        candidate: JSON.parse(String(r.body)) as MorningReport['candidates'][number],
        expires: Number(r.expires),
        approved: r.approved as string | null,
      }));
  }
  proposeMorning(report: string, candidate: MorningReport['candidates'][number], expires: number) {
    this.db
      .prepare(
        `INSERT INTO morning_additions VALUES (?,?,?,?,NULL) ON CONFLICT(report,code)
  DO UPDATE SET body=excluded.body,expires=excluded.expires WHERE morning_additions.approved IS NULL`,
      )
      .run(report, candidate.code, JSON.stringify(candidate), expires);
  }
  approveAddition(report: MorningReport, code: string, expires: number, now: number) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const conditions = this.additions(report.id),
        proposed = conditions.find((p) => p.candidate.code === code);
      if (!report.approvedAt || !proposed || proposed.approved || proposed.expires !== expires || expires <= now)
        throw new Error('편입 제안을 다시 확인하세요.');
      const total = conditions
        .filter((p) => p.approved)
        .reduce((sum, p) => sum + p.candidate.limit, proposed.candidate.limit);
      const proposedSector = proposed.candidate.sector;
      if (proposedSector) {
        const reserved = conditions
          .filter((a) => a.approved && a.candidate.sector === proposedSector)
          .reduce((v, a) => v + a.candidate.limit, 0);
        if (reserved + proposed.candidate.limit > (proposed.candidate.sectorRoom ?? 0))
          throw new Error('해당 업종의 편입 한도를 초과합니다.');
      }
      if (total > (report.retainedCash ?? 0)) throw new Error('새 후보에 배분할 현금이 부족합니다.');
      this.db
        .prepare('UPDATE morning_additions SET approved=? WHERE report=? AND code=?')
        .run(new Date(now).toISOString(), report.id, code);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  reserveMorning(report: MorningReport, account: string, day: string, order: PaperOrder) {
    const stored = this.morning(account, report.day);
    if (
      !stored?.approvedAt ||
      stored.id !== report.id ||
      this.hasPaperOrder(order.requestId) ||
      this.paperOrders().some((o) => ['sending', 'unknown'].includes(o.status))
    )
      throw new Error('보고서 승인 또는 이전 주문 대조 필요');
    const terms =
      stored.candidates.find((p) => p.code === order.code) ??
      this.additions(report.id).find((a) => a.approved && a.candidate.code === order.code)?.candidate;
    if (!terms || order.qty !== 1) throw new Error('승인하지 않은 포트폴리오 주문');
    const buyAmount = order.side === 'buy' ? order.qty * order.price : 0;
    if (buyAmount) {
      const used = Number(
        this.db
          .prepare('SELECT COALESCE(SUM(buy_amount),0) AS n FROM morning_claim WHERE report=? AND code=?')
          .get(report.id, order.code)?.n,
      );
      if (
        report.day !== day ||
        order.price <= terms.reference ||
        this.morningStopped(account, day) ||
        used + buyAmount > terms.limit
      )
        throw new Error('당일 매수 조건 또는 누적 한도 초과');
    } else if (
      order.price >= terms.exit ||
      (report.day !== day && !this.claimCarry(account, day, report.id, order.code))
    )
      throw new Error('당일 또는 이월 매도 조건 초과');
    this.db
      .prepare('INSERT INTO morning_claim VALUES (?,?,?,?)')
      .run(order.requestId, report.id, order.code, buyAmount);
  }
  releaseUnsentMorning(request: string, account: string, day: string, report: MorningReport, code: string) {
    // Called inside the broker response transaction, only for a proven pre-transmission rejection.
    const deleted = this.db
      .prepare('DELETE FROM morning_claim WHERE request=? AND report=? AND code=?')
      .run(request, report.id, code);
    if (deleted.changes && report.day !== day)
      this.db
        .prepare(
          'UPDATE morning_carry SET claimed=claimed-1 WHERE account=? AND day=? AND code=? AND report=? AND claimed>0',
        )
        .run(account, day, code, report.id);
  }
  saveCarry(account: string, day: string, report: string, positions: { code: string; qty: number }[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of positions)
        this.db
          .prepare('INSERT OR IGNORE INTO morning_carry(account,day,code,report,qty) VALUES (?,?,?,?,?)')
          .run(account, day, p.code, report, p.qty);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  pendingCarry(account: string) {
    return Boolean(
      this.db.prepare("SELECT 1 FROM morning_carry WHERE account=? AND day LIKE 'next:%' LIMIT 1").get(account),
    );
  }
  carryPreviewCodes(account: string, day: string, nextDay: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT c.code, r.body
         FROM morning_carry c
         JOIN morning_reports r ON c.report = r.id AND c.account = r.account
         WHERE c.account = ?
           AND c.day IN (?, ?)
           AND c.claimed < c.qty
           AND r.approved IS NOT NULL`,
      )
      .all(account, day, nextDay);
    const codes = new Set<string>();
    for (const row of rows) {
      JSON.parse(String(row.body));
      codes.add(String(row.code));
    }
    return [...codes];
  }
  bindNextSession(account: string, previous: string, today: string) {
    this.db.prepare("UPDATE morning_carry SET day='expired:'||substr(day,6) WHERE account=? AND day LIKE 'next:%' AND substr(day,6)<?").run(account,previous);
    this.db
      .prepare('UPDATE morning_carry SET day=? WHERE account=? AND day=?')
      .run(today, account, 'next:' + previous);
  }
  carry(account: string, day: string) {
    return this.db
      .prepare(
        `SELECT c.code,c.qty,c.claimed,r.body,r.approved FROM morning_carry c JOIN morning_reports r ON c.report=r.id AND c.account=r.account
  WHERE c.account=? AND c.day=? AND c.claimed<c.qty AND r.approved IS NOT NULL`,
      )
      .all(account, day)
      .map((row) => ({
        code: String(row.code),
        report: { ...JSON.parse(String(row.body)), approvedAt: row.approved } as MorningReport,
        remaining: Number(row.qty) - Number(row.claimed),
      }));
  }
  claimCarry(account: string, day: string, report: string, code: string) {
    return (
      this.db
        .prepare(
          'UPDATE morning_carry SET claimed=claimed+1 WHERE account=? AND day=? AND report=? AND code=? AND claimed<qty',
        )
        .run(account, day, report, code).changes === 1
    );
  }
  approveMorning(account: string, day: string, id: string, at: string) {
    const result = this.db
      .prepare(
        `UPDATE morning_reports SET approved=? WHERE id=? AND account=? AND day=? AND approved IS NULL AND id=(
  SELECT id FROM morning_reports WHERE account=? AND day=? ORDER BY approved IS NOT NULL DESC,rowid DESC LIMIT 1)`,
      )
      .run(at, id, account, day, account, day);
    if (!result.changes && this.morning(account, day)?.approvedAt && this.morning(account, day)?.id === id) return;
    if (!result.changes) throw new Error('현재 보고서를 다시 확인하세요.');
  }
  morningSignal(
    report: string,
    event: string,
    code: string,
    side: string,
    price: number,
    at: string,
    outcome: string,
    request:string|null=null,
  ) {
    return (
      this.db
        .prepare('INSERT OR IGNORE INTO morning_signals(report,event,code,side,price,at,outcome,request) VALUES (?,?,?,?,?,?,?,?)')
        .run(report, event, code, side, price, at, outcome,request).changes === 1
    );
  }
  finishMorningSignal(report: string, event: string, code: string, outcome: string) {
    this.db
      .prepare('UPDATE morning_signals SET outcome=? WHERE report=? AND event=? AND code=?')
      .run(outcome, report, event, code);
  }
  morningSignals(report: string) {
    return this.db
      .prepare(
        'SELECT at,code,side,price,outcome FROM morning_signals WHERE report=? ORDER BY rowid DESC LIMIT 100',
      )
      .all(report);
  }
  morningStopped(account: string, day: string, reached = false) {
    const normalizedDay = isoDay(day);
    if (reached) {
      this.latchAccountLoss({ account, day: normalizedDay, source: 'morning' });
    }
    return this.isAccountLossLatched(account, normalizedDay);
  }
  saveMorningScanSymbol(code: string, toDate: string, calendarHash: string, status: 'passed' | 'incomplete', bars: StoredBar[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.writeMorningBars(code,toDate,calendarHash,status,bars,'morning_scan');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private writeMorningBars(code:string,toDate:string,calendarHash:string,status:'passed'|'incomplete',bars:StoredBar[],source:'morning_scan'|'manual_sync'|'post_close_sync') {
    this.db.prepare('DELETE FROM morning_daily_bars WHERE code=?').run(code);
    if (status === 'passed') {
      const insert = this.db.prepare('INSERT INTO morning_daily_bars (code,date,body,collected_at) VALUES (?,?,?,?)');
      for (const bar of bars) insert.run(code, bar.date, JSON.stringify(bar), bar.collectedAt);
    }
    this.db.prepare('INSERT OR REPLACE INTO morning_scan_meta (code,to_date,calendar_hash,status,checked_at,source) VALUES (?,?,?,?,?,?)')
      .run(code, toDate, calendarHash, status, new Date().toISOString(), source);
  }
  latestMorningScan() {
    const row = this.db.prepare(`SELECT to_date, MAX(checked_at) AS checked_at, COUNT(*) AS total,
        SUM(status='passed') AS passed, SUM(status='incomplete') AS incomplete
      FROM morning_scan_meta WHERE source='morning_scan'
      GROUP BY to_date ORDER BY to_date DESC LIMIT 1`).get();
    return row ? {
      source: 'morning_scan' as const, targetDate: String(row.to_date), checkedAt: String(row.checked_at),
      targetCount: Number(row.total), passedCount: Number(row.passed), incompleteCount: Number(row.incomplete),
    } : null;
  }
  morningScannedCodes(toDate: string, calendarHash: string): Set<string> {
    return new Set(
      this.db
        .prepare('SELECT code FROM morning_scan_meta WHERE to_date=? AND calendar_hash=?')
        .all(toDate, calendarHash)
        .map((row) => String(row.code)),
    );
  }
  morningRecentBars(fromDate: string, beforeDate: string, cutoffIso: string): Map<string, StoredBar[]> {
    const withMeta = this.morningRecentBarsWithMeta(fromDate, beforeDate, cutoffIso);
    const result = new Map<string, StoredBar[]>();
    for (const [code, entry] of withMeta) {
      result.set(code, entry.bars);
    }
    return result;
  }
  morningRecentBarsWithMeta(
    fromDate: string,
    beforeDate: string,
    cutoffIso: string,
  ): Map<
    string,
    {
      bars: StoredBar[];
      meta: { toDate: string; checkedAt: string; source: 'morning_scan' | 'post_close_sync' | 'manual_sync' };
    }
  > {
    const rows = this.db
      .prepare(
        `SELECT b.code, b.body, m.to_date, m.checked_at, m.source
         FROM morning_daily_bars b
         JOIN morning_scan_meta m ON m.code = b.code
         WHERE m.status = 'passed'
           AND m.to_date < ?
           AND m.checked_at <= ?
           AND b.date >= ?
           AND b.date < ?
           AND b.collected_at <= ?
         ORDER BY b.code, b.date`,
      )
      .all(beforeDate, cutoffIso, fromDate, beforeDate, cutoffIso);
    const result = new Map<
      string,
      {
        bars: StoredBar[];
        meta: { toDate: string; checkedAt: string; source: 'morning_scan' | 'post_close_sync' | 'manual_sync' };
      }
    >();
    for (const row of rows) {
      const code = String(row.code);
      const bar = JSON.parse(String(row.body)) as StoredBar;
      const rawSource = String(row.source);
      const source: 'morning_scan' | 'post_close_sync' | 'manual_sync' =
        rawSource === 'post_close_sync' || rawSource === 'manual_sync' ? rawSource : 'morning_scan';
      const entry = result.get(code);
      if (entry) entry.bars.push(bar);
      else {
        result.set(code, {
          bars: [bar],
          meta: {
            toDate: String(row.to_date),
            checkedAt: String(row.checked_at),
            source,
          },
        });
      }
    }
    return result;
  }
  morningIncompleteMeta(beforeDate: string, cutoffIso: string): Map<string, { toDate: string; checkedAt: string }> {
    const rows = this.db
      .prepare(
        `SELECT code, to_date, checked_at
         FROM morning_scan_meta
         WHERE status = 'incomplete'
           AND to_date < ?
           AND checked_at <= ?`,
      )
      .all(beforeDate, cutoffIso);
    const result = new Map<string, { toDate: string; checkedAt: string }>();
    for (const row of rows) {
      result.set(String(row.code), { toDate: String(row.to_date), checkedAt: String(row.checked_at) });
    }
    return result;
  }
  realtimeRequired() { return Boolean(this.db.prepare('SELECT id FROM realtime_guard WHERE id=1').get()); }
  requireRealtime() { this.db.prepare('INSERT OR IGNORE INTO realtime_guard VALUES (1)').run(); }
  masterData() {
    return {
      sources: this.db.prepare('SELECT body FROM market_master ORDER BY exchange').all().map(row => JSON.parse(row.body as string) as MasterState),
      instruments: this.db.prepare('SELECT body FROM market_instruments ORDER BY code').all().map(row => JSON.parse(row.body as string) as MasterInstrument),
      removed: this.db.prepare('SELECT body FROM market_removed ORDER BY code').all().map(row => JSON.parse(row.body as string) as RemovedInstrument),
    };
  }
  /**
   * 이미 열려 있는 저장소의 종목 마스터(`market_instruments` → `market_removed`)에서
   * 요청된 종목코드들의 한글 종목명을 읽기 전용(SELECT)으로 조회한다.
   * 조회 불가 또는 저장소 종료 상태에서는 예외를 전파하지 않고 빈 맵(또는 부분 결과)을 반환한다.
   */
  lookupMasterNamesReadOnly(codes: readonly string[]): ReadonlyMap<string, string> {
    const names = new Map<string, string>();
    const uniqueCodes: string[] = [];
    const seen = new Set<string>();
    for (const raw of codes) {
      if (typeof raw !== 'string') continue;
      const code = raw.trim().toUpperCase();
      if (!code || seen.has(code)) continue;
      seen.add(code);
      uniqueCodes.push(code);
      if (uniqueCodes.length >= 256) break;
    }
    if (uniqueCodes.length === 0) return names;
    try {
      const placeholders = uniqueCodes.map(() => '?').join(',');
      const activeRows = this.db
        .prepare(`SELECT code, body FROM market_instruments WHERE code IN (${placeholders})`)
        .all(...uniqueCodes) as Array<{ code: unknown; body: unknown }>;
      for (const row of activeRows) {
        try {
          const parsed = JSON.parse(String(row.body)) as { name?: unknown };
          const code = typeof row.code === 'string' ? row.code.trim().toUpperCase() : '';
          const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
          if (code && name) names.set(code, name);
        } catch {
          // 손상 행은 무시하고 폴백한다.
        }
      }
      const missingCodes = uniqueCodes.filter(code => !names.has(code));
      if (missingCodes.length > 0) {
        const missingPlaceholders = missingCodes.map(() => '?').join(',');
        const removedRows = this.db
          .prepare(`SELECT code, body FROM market_removed WHERE code IN (${missingPlaceholders})`)
          .all(...missingCodes) as Array<{ code: unknown; body: unknown }>;
        for (const row of removedRows) {
          try {
            const parsed = JSON.parse(String(row.body)) as { name?: unknown };
            const code = typeof row.code === 'string' ? row.code.trim().toUpperCase() : '';
            const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
            if (code && name && !names.has(code)) names.set(code, name);
          } catch {
            // 손상 행은 무시하고 폴백한다.
          }
        }
      }
    } catch {
      // 읽기 전용 표시 보강 실패 시 예외를 전파하지 않는다.
    }
    return names;
  }
  saveMasters(snapshots: MasterSnapshot[], syncId?:string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const nextCodes = new Set(snapshots.flatMap(snapshot => snapshot.rows.map(row => row.code)));
      const removed = this.db.prepare('INSERT OR REPLACE INTO market_removed VALUES (?,?)');
      for (const row of this.masterData().instruments) if (!nextCodes.has(row.code)) removed.run(row.code, JSON.stringify({ ...row, removedAt: new Date().toISOString() }));
      this.db.exec('DELETE FROM market_instruments');
      const insert = this.db.prepare('INSERT INTO market_instruments VALUES (?,?,?)');
      const reappeared = this.db.prepare('DELETE FROM market_removed WHERE code=?');
      for (const snapshot of snapshots) {
        for (const row of snapshot.rows) { insert.run(row.code, row.exchange, JSON.stringify(row)); reappeared.run(row.code); }
        const state: MasterState = { exchange: snapshot.exchange, source: snapshot.source, phase: 'ready', observedAt: snapshot.collectedAt, lastSuccessAt: snapshot.collectedAt, error: null, sha256: snapshot.sha256, count: snapshot.rows.length };
        this.db.prepare('INSERT INTO market_master VALUES (?,?) ON CONFLICT(exchange) DO UPDATE SET body=excluded.body').run(state.exchange, JSON.stringify(state));
      }
      if (syncId) this.db.prepare('UPDATE market_sync_runs SET master_refreshed=1 WHERE id=?').run(syncId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  saveMasterStates(states: MasterState[]) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = this.db.prepare('INSERT INTO market_master VALUES (?,?) ON CONFLICT(exchange) DO UPDATE SET body=excluded.body');
      for (const state of states) insert.run(state.exchange, JSON.stringify(state));
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  dailyRuns(limit?: number): DailyRun[] {
    const rows = limit === undefined
      ? this.db.prepare('SELECT body FROM daily_runs ORDER BY rowid DESC').all()
      : this.db.prepare('SELECT body FROM daily_runs ORDER BY rowid DESC LIMIT ?').all(limit);
    return rows.map(row => JSON.parse(row.body as string) as DailyRun);
  }
  dailyRun(id: string): DailyRun | undefined { const row = this.db.prepare('SELECT body FROM daily_runs WHERE id=?').get(id); return row ? JSON.parse(row.body as string) as DailyRun : undefined; }
  dailyBars(id: string): StoredBar[] { return this.db.prepare('SELECT body FROM daily_bars WHERE run_id=? ORDER BY date').all(id).map(row => JSON.parse(row.body as string) as StoredBar); }
  private pruneCompletedSyncDaily(run: DailyRun) {
    // 최신 시도(recency=1), 최고 활용도(usability=1, captureWindow 우선순위 반영), 그리고 최고 확정본(confirmed)은 절대 프루닝하지 않는다.
    const obsolete = this.db.prepare(`WITH completed AS (
      SELECT id, ROW_NUMBER() OVER (ORDER BY body->>'$.startedAt' DESC, rowid DESC) AS recency,
        ROW_NUMBER() OVER (ORDER BY
          CASE WHEN EXISTS (SELECT 1 FROM daily_bars WHERE run_id=daily_runs.id)
            THEN CASE body->>'$.quality.state' WHEN 'passed' THEN 2 WHEN 'unverified' THEN 1 ELSE 0 END
            ELSE 0 END DESC,
          body->>'$.to' DESC,
          CASE body->>'$.captureWindow'
            WHEN 'next_day_confirmed' THEN 3
            WHEN 'regular_post_close' THEN 2
            WHEN 'after_market_provisional' THEN 0
            ELSE 1
          END DESC,
          body->>'$.startedAt' DESC, rowid DESC) AS usability
      FROM daily_runs WHERE body->>'$.triggerSource' IN ('manual_sync','post_close_sync')
        AND body->>'$.code'=? AND body->>'$.adjustment'=?
        AND body->>'$.coverageComplete'=1 AND body->>'$.nextDate' IS NULL
        AND body->>'$.status.phase'!='loading'
    ) SELECT id FROM completed WHERE recency>1 AND usability>1
      AND NOT EXISTS (SELECT 1 FROM backtest_experiments
        WHERE body->>'$.snapshot.input.runId'=completed.id OR body->>'$.snapshot.collection.id'=completed.id
          OR EXISTS (SELECT 1 FROM json_each(body,'$.snapshot.input.runs') r WHERE r.value->>'$.runId'=completed.id)
          OR EXISTS (SELECT 1 FROM json_each(body,'$.snapshot.legs') l WHERE l.value->>'$.collection.id'=completed.id))`)
      .all(run.code, run.adjustment) as { id: string }[];
    if (obsolete.length === 0) return;

    // 무표기 레거시(captureDate===to, >= close+30분) 포함 확정본 중 최우선 1건은 provisional 실행에 의해 삭제되지 않도록 추가 보호한다.
    const allCompleted = this.db.prepare(`SELECT id, body FROM daily_runs
      WHERE body->>'$.triggerSource' IN ('manual_sync','post_close_sync')
        AND body->>'$.code'=? AND body->>'$.adjustment'=?
        AND body->>'$.coverageComplete'=1 AND body->>'$.nextDate' IS NULL
        AND body->>'$.status.phase'!='loading'
        AND EXISTS (SELECT 1 FROM daily_bars WHERE run_id=daily_runs.id)
      ORDER BY rowid DESC`)
      .all(run.code, run.adjustment) as { id: string; body: string }[];
    let bestConfirmedId: string | null = null;
    let bestConfirmedKey: { quality: number; to: string; pri: number; startedAt: string } | null = null;
    for (const row of allCompleted) {
      const parsed = JSON.parse(row.body) as DailyRun;
      const effectiveWindow = resolveEffectiveDailyRunCaptureWindow(parsed);
      if (effectiveWindow === 'after_market_provisional') continue;
      const quality =
        parsed.quality.state === 'passed' ? 2 : parsed.quality.state === 'unverified' ? 1 : 0;
      const pri = captureWindowPriority(effectiveWindow);
      if (
        !bestConfirmedKey ||
        quality > bestConfirmedKey.quality ||
        (quality === bestConfirmedKey.quality && parsed.to > bestConfirmedKey.to) ||
        (quality === bestConfirmedKey.quality &&
          parsed.to === bestConfirmedKey.to &&
          pri > bestConfirmedKey.pri) ||
        (quality === bestConfirmedKey.quality &&
          parsed.to === bestConfirmedKey.to &&
          pri === bestConfirmedKey.pri &&
          parsed.startedAt > bestConfirmedKey.startedAt)
      ) {
        bestConfirmedId = row.id;
        bestConfirmedKey = { quality, to: parsed.to, pri, startedAt: parsed.startedAt };
      }
    }

    const removeBars = this.db.prepare('DELETE FROM daily_bars WHERE run_id=?');
    const removeRun = this.db.prepare('DELETE FROM daily_runs WHERE id=?');
    for (const { id } of obsolete) {
      if (bestConfirmedId !== null && id === bestConfirmedId) continue;
      removeBars.run(id);
      removeRun.run(id);
    }
  }
  saveDaily(run: DailyRun, bars: StoredBar[] = [], projection?: {syncId:string;source:"manual_sync"|"post_close_sync";hash:string}, options?: { preserveHistory: true }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const insert = this.db.prepare('INSERT INTO daily_bars VALUES (?,?,?)');
      for (const bar of bars) insert.run(run.id, bar.date, JSON.stringify(bar));
      this.db.prepare('INSERT INTO daily_runs VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(run.id, JSON.stringify(run));
      if (!options?.preserveHistory && (run.triggerSource === 'post_close_sync' || run.triggerSource === 'manual_sync') &&
          run.coverageComplete && run.nextDate === null && run.status.phase !== 'loading') {
        this.pruneCompletedSyncDaily(run);
      }
      if (projection && run.quality.state === 'passed') {
        this.db.prepare('UPDATE market_sync_runs SET succeeded_symbols=succeeded_symbols+1 WHERE id=?').run(projection.syncId);
        // 애프터마켓 이후 임시 수집본(after_market_provisional)은 morning_daily_bars 투영을 금지해 확정 일봉 오염을 차단한다.
        if (resolveEffectiveDailyRunCaptureWindow(run) !== 'after_market_provisional') {
          const existing = this.db.prepare('SELECT to_date FROM morning_scan_meta WHERE code=?').get(run.code);
          if (!existing || String(existing.to_date) <= run.to) this.writeMorningBars(run.code,run.to,projection.hash,'passed',this.dailyBars(run.id),projection.source);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  experiments() { return this.db.prepare('SELECT body FROM backtest_experiments ORDER BY rowid DESC').all().map(row => {
    const experiment = JSON.parse(row.body as string) as Experiment;
    return { id: experiment.id, createdAt: experiment.createdAt, input: experiment.snapshot.input, bars: 'legs' in experiment.snapshot ? experiment.snapshot.legs[0].bars.length : experiment.snapshot.bars.length };
  }); }
  experiment(id: string): Experiment | undefined { const row = this.db.prepare('SELECT body FROM backtest_experiments WHERE id=?').get(id); return row ? JSON.parse(row.body as string) as Experiment : undefined; }
  saveExperiment(experiment: Experiment) { this.db.prepare('INSERT OR IGNORE INTO backtest_experiments VALUES (?,?)').run(experiment.id, JSON.stringify(experiment)); }
  tradingPlan(kind: PlanKind): PlanRecord | undefined {
    const row = this.db.prepare('SELECT body FROM trading_plans WHERE kind=?').get(kind);
    return row ? JSON.parse(String(row.body)) : undefined;
  }
  changeTradingPlan(kind: PlanKind, expectedId: string | null, change: (old?: PlanRecord) => PlanRecord) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.tradingPlan(kind);
      if ((old?.draft.id ?? null) !== expectedId) throw new Error('다른 화면에서 설정이 변경됐습니다. 저장본을 다시 확인하세요.');
      const next = change(old);
      if (next.draft.fixed && !old?.draft.fixed) this.db.prepare('INSERT INTO trading_pins VALUES(?,?,?)').run(next.draft.runId!,next.draft.id,kind);
      this.db.prepare('INSERT INTO trading_plans VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET body=excluded.body').run(kind, JSON.stringify(next));
      this.db.exec('COMMIT');
      return next;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  recordOrderChecks(checks: { id: string; at: string }[]) {
    if (!checks.length) return;
    this.runInImmediateTx(() => {
      const put = this.db.prepare(`INSERT INTO paper_order_checks VALUES (?,?)
        ON CONFLICT(request_id) DO UPDATE SET observed_at = max(observed_at, excluded.observed_at)`);
      for (const check of checks) put.run(check.id, check.at);
    });
  }
  displayPaperOrders() { return displayOrders(this.db); }
  pinnedRuns() {
    return this.db.prepare('SELECT kind, draft_id AS draftId, run_id AS runId FROM trading_pins ORDER BY rowid').all() as
      { kind: PlanKind; draftId: string; runId: string }[];
  }
  paperOrders(): PaperOrder[] { return this.db.prepare('SELECT body FROM paper_orders ORDER BY rowid DESC').all().map(row => JSON.parse(row.body as string) as PaperOrder); }
  /**
   * 아카이브 테이블(`paper_orders_archive`)에 회전된 종결 주문 목록을 최신순으로 반환한다.
   */
  archivedPaperOrders(): PaperOrder[] {
    return this.db
      .prepare('SELECT body FROM paper_orders_archive ORDER BY seq DESC')
      .all()
      .map((row) => JSON.parse(String(row.body)) as PaperOrder);
  }
  /**
   * 회전 아카이브(`paper_orders_archive`)에서 지정 거래일(`YYYYMMDD`)의 종결 주문만 SQLite 내부 조건으로 선필터링해 반환한다(`DDL 0건`).
   * 과거 거래일 아카이브 전량의 V8 문자열 복사·`JSON.parse`를 방지해 장기 누적 시 CPU·GC 부담을 완화한다(`#455 Minor-3`).
   */
  archivedPaperOrdersByTradeDate(tradeDateCompact: string): PaperOrder[] {
    return this.db
      .prepare(
        `SELECT body FROM paper_orders_archive
         WHERE CASE WHEN json_valid(body) THEN json_extract(body, '$.tradeDate') ELSE NULL END = ?
         ORDER BY seq DESC`,
      )
      .all(tradeDateCompact)
      .map((row) => JSON.parse(String(row.body)) as PaperOrder);
  }
  /**
   * 활성 원장(`paper_orders`)과 회전 아카이브(`paper_orders_archive`)를 통합(UNION ALL)하여 최신순으로 반환한다.
   */
  paperOrdersAll(): PaperOrder[] {
    return this.db
      .prepare(
        `SELECT body FROM (
           SELECT body, 1 AS active, rowid AS ord FROM paper_orders
           UNION ALL
           SELECT body, 0 AS active, seq AS ord FROM paper_orders_archive
         )
         ORDER BY active DESC, ord DESC`,
      )
      .all()
      .map((row) => JSON.parse(String(row.body)) as PaperOrder);
  }
  /**
   * 활성 원장 또는 아카이브 원장에서 `requestId`로 단건 주문을 조회한다.
   */
  findPaperOrder(requestId: string): PaperOrder | undefined {
    const active = this.db.prepare('SELECT body FROM paper_orders WHERE request_id=?').get(requestId);
    if (active) return JSON.parse(String(active.body)) as PaperOrder;
    const archived = this.db.prepare('SELECT body FROM paper_orders_archive WHERE request_id=?').get(requestId);
    if (archived) return JSON.parse(String(archived.body)) as PaperOrder;
    return undefined;
  }
  /**
   * 활성 원장(`paper_orders`) 또는 아카이브(`paper_orders_archive`)에 `requestId`가 이미 존재하는지 확인한다.
   */
  hasPaperOrder(requestId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM paper_orders WHERE request_id=?
           UNION ALL
           SELECT 1 FROM paper_orders_archive WHERE request_id=?
           LIMIT 1`,
        )
        .get(requestId, requestId),
    );
  }
  /**
   * 미전송(`notSent === true`) 로컬 사전 차단 행을 제외한 활성 원장 용량 집계 건수를 반환한다.
   */
  paperOrdersCapacityCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM paper_orders WHERE COALESCE(json_extract(body, '$.notSent'), 0) != 1")
      .get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
  }
  /**
   * 종결(`filled`/`cancelled`/`rejected`)이면서 대조 완료된 이전 거래일 행(또는 용량 임계치 근접 시 오래된 종결 행)만
   * 원자적 트랜잭션으로 `paper_orders_archive`로 회전한다.
   * - 빠른 사전 집계 쿼리로 회전 대상이 없으면 JSON 풀파싱 없이 즉시 `0`을 반환한다.
   * - 미결(`sending`/`unknown`/`accepted`/`partial`) 행 및 대조 미완료 체결/취소 행은 절대 회전하지 않는다.
   * - 예기치 않은 DB 제약 오류 발생 시 SAVEPOINT/트랜잭션으로 격리하고 경보 이벤트를 남긴 뒤 `0`을 반환하여
   *   주문 제출 및 보호매도 경로 자체를 차단하지 않는다.
   */
  rotateSettledPaperOrders(currentTradeDate = koreaDate()): number {
    if (this.hasPaperRun()) return 0;
    const todayCompact = currentTradeDate.replaceAll('-', '');

    try {
      const preCheck = this.db
        .prepare(
          `SELECT
             COUNT(*) AS totalCnt,
             COALESCE(SUM(CASE
               WHEN json_extract(body, '$.status') IN ('filled', 'cancelled', 'rejected')
                AND json_extract(body, '$.tradeDate') < ?
               THEN 1 ELSE 0 END), 0) AS priorSettledCnt
           FROM paper_orders`,
        )
        .get(todayCompact) as { totalCnt?: unknown; priorSettledCnt?: unknown } | undefined;
      const preTotal = Number(preCheck?.totalCnt ?? 0);
      const prePriorSettled = Number(preCheck?.priorSettledCnt ?? 0);
      if (prePriorSettled === 0 && preTotal < PAPER_ORDERS_ROTATION_THRESHOLD) {
        return 0;
      }
    } catch {
      // 손상된 JSON 행 등이 있어 json_extract 사전 쿼리가 실패하면 아래 안전 파싱 경로로 진입
    }

    const executeRotationBody = (): number => {
      const rows = this.db
        .prepare(
          `SELECT o.rowid AS rid, o.request_id AS requestId, o.body AS body,
             EXISTS (SELECT 1 FROM paper_order_checks c WHERE c.request_id = o.request_id) AS hasCheck,
             EXISTS (
               SELECT 1 FROM paper_audit a
               WHERE a.request_id = o.request_id
                 AND json_extract(a.body, '$.action') IN ('reconcile', 'recovery-confirm')
             ) AS hasReconcileAudit
           FROM paper_orders o
           ORDER BY o.rowid ASC`,
        )
        .all() as Array<{
        rid: unknown;
        requestId: unknown;
        body: unknown;
        hasCheck: unknown;
        hasReconcileAudit: unknown;
      }>;

      if (rows.length === 0) return 0;

      interface CandidateRow {
        requestId: string;
        body: string;
        tradeDate: string;
        notSent: boolean;
        eligible: boolean;
      }

      const parsedRows: CandidateRow[] = [];
      let totalRows = 0;
      let activeCapacityCount = 0;

      for (const raw of rows) {
        totalRows += 1;
        const requestId = String(raw.requestId);
        const bodyStr = String(raw.body);
        let parsed: PaperOrder;
        try {
          parsed = JSON.parse(bodyStr) as PaperOrder;
        } catch {
          continue;
        }
        const notSent = parsed.notSent === true;
        if (!notSent) {
          activeCapacityCount += 1;
        }
        if (!SETTLED_PAPER_STATUSES.has(parsed.status)) {
          // sending / unknown / accepted / partial 미결 주문은 어떠한 경우에도 회전 금지
          continue;
        }
        const hasBrokerId = typeof parsed.brokerId === 'string' && parsed.brokerId.trim().length > 0;
        const reconciled = hasBrokerId
          ? Number(raw.hasCheck) === 1 || Number(raw.hasReconcileAudit) === 1
          : parsed.status === 'rejected';
        if (!reconciled) {
          continue;
        }
        parsedRows.push({
          requestId,
          body: bodyStr,
          tradeDate: String(parsed.tradeDate ?? ''),
          notSent,
          eligible: true,
        });
      }

      if (parsedRows.length === 0) return 0;

      const toArchive: CandidateRow[] = [];
      const sameDayRemaining: CandidateRow[] = [];

      // 1) 이전 거래일(tradeDate < todayCompact)의 대조 완료 종결 행 회전
      for (const cand of parsedRows) {
        if (cand.eligible && /^\d{8}$/.test(cand.tradeDate) && cand.tradeDate < todayCompact) {
          toArchive.push(cand);
          totalRows -= 1;
          if (!cand.notSent) {
            activeCapacityCount -= 1;
          }
        } else {
          sameDayRemaining.push(cand);
        }
      }

      // 2) 용량 임계치 근접 시 오래된 대조 완료 종결 행(당일 포함)을 목표치 이하까지 추가 회전
      if (
        activeCapacityCount >= PAPER_ORDERS_ROTATION_THRESHOLD ||
        totalRows >= PAPER_ORDERS_ROTATION_THRESHOLD
      ) {
        for (const cand of sameDayRemaining) {
          if (
            activeCapacityCount <= PAPER_ORDERS_ROTATION_TARGET &&
            totalRows <= PAPER_ORDERS_ROTATION_TARGET
          ) {
            break;
          }
          toArchive.push(cand);
          totalRows -= 1;
          if (!cand.notSent) {
            activeCapacityCount -= 1;
          }
        }
      }

      if (toArchive.length === 0) return 0;

      const archivedAt = new Date().toISOString();
      const insertArchive = this.db.prepare(
        'INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)',
      );
      const deleteActive = this.db.prepare('DELETE FROM paper_orders WHERE request_id = ?');

      for (const item of toArchive) {
        insertArchive.run(item.requestId, item.body, archivedAt);
        deleteActive.run(item.requestId);
      }

      return toArchive.length;
    };

    try {
      if (this.db.isTransaction) {
        this.db.exec('SAVEPOINT rotate_paper_orders');
        try {
          const rotated = executeRotationBody();
          this.db.exec('RELEASE SAVEPOINT rotate_paper_orders');
          return rotated;
        } catch (innerErr) {
          this.db.exec('ROLLBACK TO SAVEPOINT rotate_paper_orders; RELEASE SAVEPOINT rotate_paper_orders');
          throw innerErr;
        }
      }
      return this.runInImmediateTx(executeRotationBody);
    } catch (err) {
      const errDetail = err instanceof Error ? err.message.slice(0, 160) : '알 수 없는 원장 회전 오류';
      this.enqueueRotationWarning(errDetail);
      return 0;
    }
  }
  private enqueueRotationWarning(errDetail: string): void {
    if (!this.pendingRotationWarnings.includes(errDetail)) {
      this.pendingRotationWarnings.push(errDetail);
    }
    if (!this.closed && !this.db.isTransaction) {
      this.flushPendingRotationWarnings();
      return;
    }
    queueMicrotask(() => {
      this.flushPendingRotationWarnings();
    });
  }
  private flushPendingRotationWarnings(): void {
    if (
      this.closed ||
      this.flushingRotationWarnings ||
      this.pendingRotationWarnings.length === 0 ||
      this.db.isTransaction
    ) {
      return;
    }
    this.flushingRotationWarnings = true;
    const details = [...this.pendingRotationWarnings];
    let mutatedWorkspace = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const row = this.db.prepare('SELECT body FROM workspace WHERE id=1').get();
        if (row?.body) {
          const state = JSON.parse(String(row.body)) as State;
          let mutated = false;
          const title = '주문 원장 아카이브 회전 예외 격리';
          for (const errDetail of details) {
            if (!state.events.slice(0, 10).some(e => e.title === title && e.detail.includes(errDetail))) {
              state.events.unshift({
                id: randomUUID(),
                time: new Date().toISOString(),
                level: 'warning',
                title,
                detail: `아카이브 회전 중 예외(${errDetail})가 감지되어 회전을 건너뛰고 주문·보호매도 경로를 계속 유지합니다.`,
                read: false,
                environment: 'kis-paper',
                target: 'orders',
              });
              mutated = true;
            }
          }
          if (mutated) {
            if (state.events.length > 200) state.events.length = 200;
            state.revision += 1;
            this.db.prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(state));
            mutatedWorkspace = true;
          }
        }
        this.db.exec('COMMIT');
        if (mutatedWorkspace) {
          this.recordCommittedWorkspaceWrite();
        }
        // 저장 트랜잭션이 실제로 COMMIT 성공한 뒤에만 대기열에서 제거하여 1차 flush 실패 시 유실 방지
        const committedSet = new Set(details);
        this.pendingRotationWarnings = this.pendingRotationWarnings.filter((item) => !committedSet.has(item));
      } catch {
        this.workspaceCache = null;
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      }
    } catch {
      // 경보 기록 실패 시 pendingRotationWarnings에 보존되어 다음 flush에서 재시도됨
    } finally {
      this.flushingRotationWarnings = false;
    }
  }
  hasPaperRun() { return Boolean(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='paper_run'").get()); }
  strategyContract() {
    return this.db.prepare('SELECT body FROM strategy_contract WHERE id=1').get()?.body;
  }
  bindStrategyContract(contract: StrategyContract) {
    this.db.exec('PRAGMA synchronous = FULL; BEGIN IMMEDIATE');
    try {
      if (this.hasPaperRun()) throw new Error('1회 승인 원장과 전략 계약을 혼용할 수 없습니다.');
      const body = JSON.stringify(contract);
      if (!this.strategyContract() && !contract.policy && !this.read().instruments.some(row => row.code === contract.code))
        throw new Error('확장 종목은 매매설정의 새 전략 정책을 고정해야 합니다.');
      if (!this.strategyContract() && this.paperOrders().some(o => !['filled', 'cancelled', 'rejected'].includes(o.status))) throw new Error('미해결 주문이 있는 원장입니다.');
      this.db.prepare('INSERT OR IGNORE INTO strategy_contract VALUES (1,?)').run(body);
      if (this.strategyContract() !== body) throw new Error('원장에 고정된 전략 계약과 다릅니다.');
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  markStrategyDispatch(order: PaperOrder, beforeDispatch?: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      beforeDispatch?.();
      const result = this.db.prepare(`UPDATE strategy_claim SET dispatched=1
        WHERE request_id=? AND event=? AND dispatched=0
        AND EXISTS (SELECT 1 FROM paper_orders WHERE request_id=? AND body=?)`)
        .run(order.requestId, order.strategy!.event, order.requestId, JSON.stringify(order));
      this.db.exec('COMMIT');
      return result.changes === 1;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  strategyAvailableShares(code: string) {
    const rows = this.db.prepare(`SELECT p.body FROM (
        SELECT request_id, body FROM paper_orders
        UNION ALL
        SELECT request_id, body FROM paper_orders_archive
      ) p JOIN strategy_claim c ON c.request_id=p.request_id WHERE c.dispatched=1`).all();
    let shares = 0;
    for (const row of rows) {
      const order: PaperOrder = JSON.parse(String(row.body));
      if (order.code !== code) continue;
      shares += order.side === 'buy' ? order.filled : -order.filled;
      if (order.side === 'sell' && ['accepted', 'partial'].includes(order.status)) shares -= order.remaining;
    }
    return shares;
  }
  strategyUsage() {
    return this.db.prepare('SELECT COUNT(*) AS attempts, COALESCE(SUM(amount),0) AS amount FROM strategy_claim').get() as { attempts: number; amount: number };
  }
  checkStrategyAmount(contract: StrategyContract, amount: number) {
    const used = this.strategyUsage();
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > contract.maxOrderAmount
      || used.attempts >= contract.maxAttempts || amount > contract.maxTotalAmount - used.amount) throw new Error('전략 계약의 횟수 또는 주문대금 한도를 초과했습니다.');
  }
  configurePaperRun(approval: { policy?: OncePolicy; exchangeNoticeOrigin?: ExchangeNoticeOrigin; assetKind?: 'stock' | 'etf'; lowerLimitPrice?: number; krxSession?: PaperKrxSession; ledgerPath?: string; accountFingerprint?: string; cancelProbe?: true; date: string; requestId: string; code?: string; maxQty?: number; maxAmount?: number; allowExistingHolding?: true; orderType?: 'market' }, existingOnly = false) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (existingOnly && (!this.hasPaperRun() || !this.db.prepare('SELECT 1 FROM paper_run WHERE id=1').get())) {
        throw new Error('하한가 후보는 미리 고정한 새 승인 원장이 필요합니다.');
      }
      if (this.strategyContract()) throw new Error('전략 계약과 1회 승인 원장을 혼용할 수 없습니다.');
      this.db.exec('CREATE TABLE IF NOT EXISTS paper_run (id INTEGER PRIMARY KEY CHECK(id=1), day TEXT NOT NULL, request_id TEXT NOT NULL, attempted INTEGER NOT NULL DEFAULT 0);');
      const columns = this.db.prepare('PRAGMA table_info(paper_run)').all();
      if (!columns.some(column => column.name === 'binding')) this.db.exec('ALTER TABLE paper_run ADD COLUMN binding TEXT;');
      const binding = approvalBinding(approval);
      if (!columns.some(column => column.name === 'code')) this.db.exec("ALTER TABLE paper_run ADD COLUMN code TEXT NOT NULL DEFAULT '069500';");
      if (!columns.some(column => column.name === 'max_qty')) this.db.exec('ALTER TABLE paper_run ADD COLUMN max_qty INTEGER NOT NULL DEFAULT 1;');
      if (!columns.some(column => column.name === 'max_amount')) this.db.exec('ALTER TABLE paper_run ADD COLUMN max_amount INTEGER NOT NULL DEFAULT 100000;');
      if (!columns.some(column => column.name === 'allow_holding')) this.db.exec('ALTER TABLE paper_run ADD COLUMN allow_holding INTEGER NOT NULL DEFAULT 0;');
      if (!columns.some(column => column.name === 'order_type')) this.db.exec("ALTER TABLE paper_run ADD COLUMN order_type TEXT NOT NULL DEFAULT 'limit';");
      this.db.prepare('INSERT OR IGNORE INTO paper_run (id,day,request_id,code,max_qty,max_amount,allow_holding,order_type,binding) VALUES (1,?,?,?,?,?,?,?,?)').run(approval.date, approval.requestId, approval.code ?? '069500', approval.maxQty ?? 1, approval.maxAmount ?? 100000, Number(approval.allowExistingHolding === true), approval.orderType ?? 'limit', binding);
      const row = this.db.prepare('SELECT day,request_id,attempted,code,max_qty,max_amount,allow_holding,order_type,binding FROM paper_run WHERE id=1').get()!;
      if (row.binding !== binding || row.day !== approval.date || row.request_id !== approval.requestId || row.code !== (approval.code ?? '069500') || row.max_qty !== (approval.maxQty ?? 1) || row.max_amount !== (approval.maxAmount ?? 100000) || row.allow_holding !== Number(approval.allowExistingHolding === true) || row.order_type !== (approval.orderType ?? 'limit')) throw new Error('저장된 1회 승인과 실행 설정이 다릅니다. 원장을 초기화하지 마세요.');
      this.db.exec('COMMIT');
      return Boolean(row.attempted);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  claimPaperRun() {
    const result = this.db.prepare('UPDATE paper_run SET attempted=1 WHERE id=1 AND attempted=0').run();
    if (result.changes !== 1) throw new Error('1회 실행 승인을 이미 사용했습니다. 재전송하지 마세요.');
  }
  claimPaperCancel(order: PaperOrder) {
    this.db.exec('CREATE TABLE IF NOT EXISTS paper_cancel_attempt (request_id TEXT PRIMARY KEY);');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const run = this.db.prepare('SELECT request_id,attempted FROM paper_run WHERE id=1').get();
      if (run?.request_id !== order.requestId || run.attempted !== 1) throw new Error('사용된 원주문 승인이 없습니다.');
      const result = this.db.prepare('INSERT OR IGNORE INTO paper_cancel_attempt VALUES (?)').run(order.requestId);
      if (result.changes !== 1) throw new Error('전량취소를 이미 시도했습니다. 재전송하지 마세요.');
      this.db.prepare('UPDATE paper_orders SET body=? WHERE request_id=?').run(JSON.stringify(order), order.requestId);
      this.appendPaperAudit({ requestId: order.requestId, actor: 'local-user', action: 'cancel-attempt', before: null, after: 'unknown' });
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  savePaper(order: PaperOrder, audit?: Omit<PaperAudit, 'id' | 'at' | 'requestId' | 'after'>, contract?: StrategyContract, checkReservation?: () => void, marketAmount?: number) {
    this.runInImmediateTx(() => {
      if (this.db.prepare('SELECT 1 FROM paper_orders_archive WHERE request_id=?').get(order.requestId)) {
        throw new Error('이미 아카이브된 주문 요청 ID는 수정하거나 재전송할 수 없습니다.');
      }
      if (audit?.action === 'sending') {
        const bound = this.strategyContract();
        if (bound !== (contract && JSON.stringify(contract))) throw new Error('원장에 고정된 전략 계약과 전송 설정이 다릅니다.');
        checkReservation?.();
        if (contract) {
          const amount = order.orderType === 'market' && contract.policy?.orderType === 'market' ? marketAmount ?? 0 : order.qty * order.price;
          if (!order.strategy) throw new Error('전략 주문 출처가 필요합니다.');
          this.checkStrategyAmount(contract, amount);
          if (contract.sellPolicy === 'contract' && order.side === 'sell' && order.qty > this.strategyAvailableShares(order.code))
            throw new Error('이 전략 계약의 확인된 매수 잔량이 부족합니다.');
          if (this.hasPaperOrder(order.requestId) || this.paperOrders().some(o => o.status === 'sending' || o.status === 'unknown')) throw new Error('중복 또는 대조되지 않은 전략 주문입니다.');
          this.db.prepare('INSERT INTO strategy_claim(request_id,event,amount) VALUES (?,?,?)').run(order.requestId, order.strategy.event, amount);
        }
      }
      const priorPaperRow = this.db
        .prepare('SELECT body FROM paper_orders WHERE request_id=?')
        .get(order.requestId) as { body?: unknown } | undefined;
      let metaUpdatedAt: string | undefined;
      if (!priorPaperRow?.body) {
        if (audit && (audit.action === 'reconcile' || audit.action === 'recovery-confirm')) {
          metaUpdatedAt = audit.evidence?.observedAt ?? new Date().toISOString();
        }
      } else {
        const prevParsed = JSON.parse(String(priorPaperRow.body)) as PaperOrder;
        const stateProgressed =
          prevParsed.status !== order.status ||
          prevParsed.filled !== order.filled ||
          prevParsed.remaining !== order.remaining;
        if (stateProgressed || audit) {
          metaUpdatedAt = audit?.evidence?.observedAt ?? new Date().toISOString();
        }
      }
      this.db.prepare('INSERT INTO paper_orders (request_id,body) VALUES (?,?) ON CONFLICT(request_id) DO UPDATE SET body=excluded.body').run(order.requestId, JSON.stringify(order));
      if (metaUpdatedAt !== undefined) {
        this.db
          .prepare(
            'INSERT INTO paper_order_meta (request_id, updated_at) VALUES (?, ?) ON CONFLICT(request_id) DO UPDATE SET updated_at=excluded.updated_at',
          )
          .run(order.requestId, metaUpdatedAt);
      }
      if (audit?.action === 'reconcile' || audit?.action === 'recovery-confirm') {
        this.updateAutopilotClaimStatus(order.requestId, order.status);
      }
      if (audit?.action === 'response') {
        checkReservation?.();
        this.db.prepare('UPDATE paper_orders SET body=? WHERE request_id=?').run(JSON.stringify(order), order.requestId);
      }
      if (audit) this.appendPaperAudit({ ...audit, requestId: order.requestId, after: order.status });
    });
  }
  /**
   * 활성 원장(`paper_orders`) 또는 회전 아카이브(`paper_orders_archive`)에 저장된 종결 주문에 대해,
   * 기존 `fillAmount === undefined`이고 `filled > 0`일 때 원수량·종결 상태·서명을 100% 불변 유지하면서
   * 최초 확인된 양수 안전정수 `fillAmount`만 원자적으로 1회 보강 저장한다.
   */
  backfillSettledPaperOrderFillAmount(requestId: string, fillAmount: number): boolean {
    if (!Number.isSafeInteger(fillAmount) || fillAmount <= 0) return false;
    return this.runInImmediateTx(() => {
      const activeRow = this.db
        .prepare('SELECT body FROM paper_orders WHERE request_id=?')
        .get(requestId) as { body?: unknown } | undefined;
      if (activeRow?.body) {
        const parsed = JSON.parse(String(activeRow.body)) as PaperOrder;
        if (parsed.fillAmount !== undefined || parsed.filled <= 0 || !SETTLED_PAPER_STATUSES.has(parsed.status)) {
          return false;
        }
        const updated: PaperOrder = { ...parsed, fillAmount };
        this.db
          .prepare('UPDATE paper_orders SET body=? WHERE request_id=?')
          .run(JSON.stringify(updated), requestId);
        return true;
      }

      const archivedRow = this.db
        .prepare('SELECT body FROM paper_orders_archive WHERE request_id=?')
        .get(requestId) as { body?: unknown } | undefined;
      if (archivedRow?.body) {
        const parsed = JSON.parse(String(archivedRow.body)) as PaperOrder;
        if (parsed.fillAmount !== undefined || parsed.filled <= 0 || !SETTLED_PAPER_STATUSES.has(parsed.status)) {
          return false;
        }
        const updated: PaperOrder = { ...parsed, fillAmount };
        this.db
          .prepare('UPDATE paper_orders_archive SET body=? WHERE request_id=?')
          .run(JSON.stringify(updated), requestId);
        return true;
      }
      return false;
    });
  }
  appendPaperAudit(audit: Omit<PaperAudit, 'id' | 'at'>): PaperAudit {
    const entry = { ...audit, id: randomUUID(), at: new Date().toISOString() };
    this.db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(entry.id, entry.requestId, JSON.stringify(entry)); return entry;
  }
  /**
   * 활성 `paper_orders` 행을 트랜잭션 내에서 다시 읽어 여전히 `status === 'unknown'`일 때만
   * 다른 원장 필드·체결 원장·포지션 소유자를 일절 건드리지 않고 `unknownObservation` 메타와
   * `actor: 'system', action: 'recovery-inspect'` 감사 요약(`evidence` 비포함)만 원자적으로 기록한다.
   */
  recordUnknownOrderObservationInTx(
    requestId: string,
    orderObservation: import('../shared/model.ts').UnknownOrderObservation,
    auditObservation: import('../shared/model.ts').UnknownOrderObservation = orderObservation,
  ): PaperOrder | null {
    const apply = (): PaperOrder | null => {
      if (this.db.prepare('SELECT 1 FROM paper_orders_archive WHERE request_id=?').get(requestId)) {
        return null;
      }
      const row = this.db
        .prepare('SELECT body FROM paper_orders WHERE request_id=?')
        .get(requestId) as { body?: unknown } | undefined;
      if (!row?.body) return null;
      const latest = JSON.parse(String(row.body)) as PaperOrder;
      if (latest.status !== 'unknown') {
        return null;
      }
      const updated: PaperOrder = {
        ...latest,
        unknownObservation: orderObservation,
      };
      this.db
        .prepare('UPDATE paper_orders SET body=? WHERE request_id=?')
        .run(JSON.stringify(updated), requestId);
      this.appendPaperAudit({
        requestId,
        actor: 'system',
        action: 'recovery-inspect',
        before: 'unknown',
        after: 'unknown',
        autoObservation: auditObservation,
      });
      return updated;
    };
    if (this.db.isTransaction) {
      return apply();
    }
    return this.runInImmediateTx(apply);
  }
  /**
   * 종결 주문에 대한 사후 브로커 응답 모순(`reconcile_contradiction`) 서명을 영속 저장하고,
   * 서버 재시작 이후에도 동일 요청·동일 모순 서명에 대한 경보·감사 중복 폭주를 차단한다.
   */
  /**
   * 종결 주문에 대한 사후 브로커 응답 모순(`reconcile_contradiction`) 서명 저장과
   * `paper_audit` 감사 기록 및 워크스페이스 경보 이벤트 저장을 단일 SQLite 트랜잭션으로 원자 실행한다.
   */
  recordPaperContradictionAtomic(params: {
    requestId: string;
    signature: string;
    observedAt: string;
    accountFingerprint?: string;
    forceEmit?: boolean;
    audit: Omit<PaperAudit, 'id' | 'at'>;
    mutateState: (state: State) => void;
  }): boolean {
    return this.runInImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT signature FROM paper_contradiction_guard WHERE request_id=?')
        .get(params.requestId) as { signature?: unknown } | undefined;
      if (!params.forceEmit && existing && String(existing.signature) === params.signature) {
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO paper_contradiction_guard (request_id, signature, updated_at, account_fingerprint)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(request_id) DO UPDATE SET
             signature=excluded.signature,
             updated_at=excluded.updated_at,
             account_fingerprint=COALESCE(excluded.account_fingerprint, paper_contradiction_guard.account_fingerprint)`,
        )
        .run(params.requestId, params.signature, params.observedAt, params.accountFingerprint ?? null);
      this.appendPaperAudit(params.audit);
      const row = this.db.prepare('SELECT body FROM workspace WHERE id=1').get();
      const state = JSON.parse(String(row!.body)) as State;
      params.mutateState(state);
      state.revision += 1;
      this.db.prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(state));
      this.markWorkspaceWrittenInTx();
      return true;
    });
  }
  recordContradictionSignatureIfChanged(
    requestId: string,
    signature: string,
    nowIso: string,
    options?: { accountFingerprint?: string; forceEmit?: boolean },
  ): boolean {
    const apply = () => {
      const existing = this.db
        .prepare('SELECT signature FROM paper_contradiction_guard WHERE request_id=?')
        .get(requestId) as { signature?: unknown } | undefined;
      if (!options?.forceEmit && existing && String(existing.signature) === signature) {
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO paper_contradiction_guard (request_id, signature, updated_at, account_fingerprint)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(request_id) DO UPDATE SET
             signature=excluded.signature,
             updated_at=excluded.updated_at,
             account_fingerprint=COALESCE(excluded.account_fingerprint, paper_contradiction_guard.account_fingerprint)`,
        )
        .run(requestId, signature, nowIso, options?.accountFingerprint ?? null);
      return true;
    };
    return this.db.isTransaction ? apply() : this.runInImmediateTx(apply);
  }
  paperAudit(requestId: string): PaperAudit[] { return this.db.prepare('SELECT body FROM paper_audit WHERE request_id=? ORDER BY rowid').all(requestId).map(row => JSON.parse(row.body as string) as PaperAudit); }
  events() {
    this.flushPendingRotationWarnings();
    const read = new Set(this.db.prepare('SELECT id FROM paper_event_read').all().map(row => row.id));
    const audits = this.db.prepare('SELECT body FROM paper_audit ORDER BY rowid DESC LIMIT 1000').all().map(row => {
      const audit = JSON.parse(row.body as string) as PaperAudit;
      return paperEvent(audit, read.has(audit.id));
    });
    const workspaceEvents = this.db.isTransaction
      ? this.readWorkspaceUncached().events
      : structuredClone(this.getWorkspaceCachedRef().events);
    return [...audits, ...workspaceEvents.filter(e => !/^KIS 모의 주문 (accepted|unknown|rejected)$/.test(e.title)).map(presentEvent)].sort((a, b) => b.time.localeCompare(a.time)).slice(0, 1000);
  }
  markPaperEventsRead(ids: string[]) {
    const mark = this.db.prepare('INSERT OR IGNORE INTO paper_event_read SELECT id FROM paper_audit WHERE id=?');
    for (const id of ids) if (id.startsWith('paper:')) mark.run(id.slice(6));
  }
  paperBaseline(day: string, value: number) {
    this.db.prepare('INSERT OR IGNORE INTO paper_baseline (day,equity) VALUES (?,?)').run(day, value);
    return Number(this.db.prepare('SELECT equity FROM paper_baseline WHERE day=?').get(day)!.equity);
  }
  paperBaselineValue(day: string) {
    const row = this.db.prepare('SELECT equity FROM paper_baseline WHERE day=?').get(day);
    return row ? Number(row.equity) : null;
  }
  private migrateStoredAutopilotPolicy(rawPolicy: unknown): PaperAutopilotPolicy {
    if (!rawPolicy || typeof rawPolicy !== 'object' || Array.isArray(rawPolicy)) {
      return paperAutopilotPolicySchema.parse({});
    }
    const rawObj: Record<string, unknown> = { ...(rawPolicy as Record<string, unknown>) };
    if (typeof rawObj.minCashReservePct === 'number' && Number.isFinite(rawObj.minCashReservePct)) {
      rawObj.minCashReservePct = Math.min(
        80,
        Math.max(AUTOPILOT_MIN_CASH_RESERVE_FLOOR_PCT, rawObj.minCashReservePct),
      );
    }
    const direct = paperAutopilotPolicySchema.safeParse(rawObj);
    if (direct.success) {
      return direct.data;
    }
    const salvaged: Record<string, unknown> = {};
    const shape = paperAutopilotPolicySchema.shape as Record<string, { safeParse: (v: unknown) => { success: boolean; data?: unknown } }>;
    for (const [key, fieldSchema] of Object.entries(shape)) {
      if (key in rawObj) {
        const parsedField = fieldSchema.safeParse(rawObj[key]);
        if (parsedField.success) {
          salvaged[key] = parsedField.data;
        }
      }
    }
    return paperAutopilotPolicySchema.parse(salvaged);
  }
  /**
   * 단일 SQLite `BEGIN IMMEDIATE` 트랜잭션(이미 트랜잭션 진행 중일 때는 중첩 `SAVEPOINT`) 안에서 작업을 원자적으로 실행한다.
   * 중첩 실행 중 예외가 발생하면 `SAVEPOINT`를 롤백한 뒤 예외를 재전파하여 최외곽 트랜잭션 전체가 원자적으로 롤백되게 보장한다.
   */
  runInImmediateTx<T>(fn: () => T): T {
    if (this.db.isTransaction) {
      const priorPendingWrite = this.pendingTxWorkspaceWrite;
      const priorPendingBuyShortfall = new Map(this.pendingBuyShortfallBySymbol);
      const sp = `sp_autopilot_${randomUUID().replaceAll('-', '')}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        const out = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        if (!this.inManagedImmediateTx && this.pendingTxWorkspaceWrite) {
          this.workspaceCache = null;
        }
        return out;
      } catch (error) {
        this.pendingTxWorkspaceWrite = priorPendingWrite;
        this.pendingBuyShortfallBySymbol = priorPendingBuyShortfall;
        this.workspaceCache = null;
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw error;
      }
    }
    this.pendingTxWorkspaceWrite = false;
    const priorPendingBuyShortfall = new Map(this.pendingBuyShortfallBySymbol);
    this.db.exec('BEGIN IMMEDIATE');
    this.inManagedImmediateTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      if (this.pendingTxWorkspaceWrite) {
        this.pendingTxWorkspaceWrite = false;
        this.recordCommittedWorkspaceWrite();
      }
      return out;
    } catch (error) {
      this.pendingTxWorkspaceWrite = false;
      this.pendingBuyShortfallBySymbol = priorPendingBuyShortfall;
      this.workspaceCache = null;
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.inManagedImmediateTx = false;
      this.flushPendingRotationWarnings();
    }
  }
  autopilotConfig(): {
    revision: number;
    policy: PaperAutopilotPolicy;
    armed: boolean;
    armedAt: string | null;
    armedDay: string | null;
    sessionId: string | null;
    halted: boolean;
    haltReason: string | null;
    haltedAt: string | null;
    haltedAccount: string | null;
  } {
    const row = this.db.prepare('SELECT revision, body FROM autopilot_config WHERE id=1').get();
    if (!row) {
      return {
        revision: 1,
        policy: paperAutopilotPolicySchema.parse({}),
        armed: false,
        armedAt: null,
        armedDay: null,
        sessionId: null,
        halted: false,
        haltReason: null,
        haltedAt: null,
        haltedAccount: null,
      };
    }
    const parsed = JSON.parse(String(row.body)) as {
      policy?: unknown;
      armed?: unknown;
      armedAt?: unknown;
      armedDay?: unknown;
      sessionId?: unknown;
      halted?: unknown;
      haltReason?: unknown;
      haltedAt?: unknown;
      haltedAccount?: unknown;
    };
    const policy = this.migrateStoredAutopilotPolicy(parsed.policy);
    const armedAt = typeof parsed.armedAt === 'string' ? parsed.armedAt : null;
    const armedDay =
      typeof parsed.armedDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.armedDay)
        ? parsed.armedDay
        : isoTimestampToKstDay(armedAt);
    const halted = parsed.halted === true;
    const haltedAt =
      halted &&
      typeof parsed.haltedAt === 'string' &&
      Number.isFinite(Date.parse(parsed.haltedAt))
        ? parsed.haltedAt
        : null;
    const haltedAccount =
      halted &&
      typeof parsed.haltedAccount === 'string' &&
      parsed.haltedAccount.trim().length > 0
        ? parsed.haltedAccount.trim()
        : null;
    return {
      revision: Number(row.revision),
      policy,
      armed: parsed.armed === true,
      armedAt,
      armedDay,
      sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : null,
      halted,
      haltReason: halted && typeof parsed.haltReason === 'string' ? parsed.haltReason : null,
      haltedAt,
      haltedAccount,
    };
  }
  updateAutopilotPolicy(
    expectedRevision: number,
    patch: Partial<PaperAutopilotPolicy>,
  ): { revision: number; policy: PaperAutopilotPolicy } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.autopilotConfig();
      if (current.armed && patch.executionMode !== undefined && patch.executionMode !== current.policy.executionMode) {
        const err = new Error('자율 모의매매 가동 중에는 실행 모드를 변경할 수 없습니다. 해제 후 모드를 변경하고 재가동하세요.') as Error & {
          status?: number;
          reasonCode?: string;
          currentRevision?: number;
        };
        err.status = 409;
        err.reasonCode = 'EXECUTION_MODE_LOCKED';
        err.currentRevision = current.revision;
        throw err;
      }
      if (current.revision !== expectedRevision) {
        const err = new Error('다른 요청에서 자율 운용 정책이 변경되었습니다. 최신 리비전을 확인하세요.') as Error & {
          status?: number;
          reasonCode?: string;
          currentRevision?: number;
        };
        err.status = 409;
        err.reasonCode = 'REVISION_CONFLICT';
        err.currentRevision = current.revision;
        throw err;
      }
      const nextPolicy = paperAutopilotPolicySchema.parse({ ...current.policy, ...patch });
      const nextRevision = current.revision + 1;
      const body = JSON.stringify({
        policy: nextPolicy,
        armed: current.armed,
        armedAt: current.armedAt,
        armedDay: current.armedDay,
        sessionId: current.sessionId,
        halted: current.halted,
        haltReason: current.haltReason,
        haltedAt: current.haltedAt,
        haltedAccount: current.haltedAccount,
      });
      this.db
        .prepare(
          'INSERT INTO autopilot_config (id, revision, body) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, body=excluded.body',
        )
        .run(nextRevision, body);
      this.db.exec('COMMIT');
      return { revision: nextRevision, policy: nextPolicy };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  setAutopilotArmedStateInTx(
    armed: boolean,
    armedAt: string | null,
    extra?: {
      armedDay?: string | null;
      sessionId?: string | null;
      clearHalt?: boolean;
      forbidClearHaltIfHalted?: boolean;
      clearPriorRestartContext?: boolean;
    },
  ) {
    const current = this.autopilotConfig();
    if (armed && extra?.forbidClearHaltIfHalted && current.halted) {
      throw new AutopilotHaltedConflictError(current.haltReason);
    }
    const resolvedArmedAt = armed ? armedAt : null;
    const resolvedArmedDay = armed
      ? (extra?.armedDay !== undefined ? extra.armedDay : isoTimestampToKstDay(resolvedArmedAt))
      : null;
    const resolvedSessionId = armed ? (extra?.sessionId ?? current.sessionId) : null;
    const nextHalted = extra?.clearHalt ? false : current.halted;
    const nextHaltReason = nextHalted ? current.haltReason : null;
    const nextHaltedAt = nextHalted ? current.haltedAt : null;
    const nextHaltedAccount = nextHalted ? current.haltedAccount : null;
    const body = JSON.stringify({
      policy: current.policy,
      armed,
      armedAt: resolvedArmedAt,
      armedDay: resolvedArmedDay,
      sessionId: resolvedSessionId,
      halted: nextHalted,
      haltReason: nextHaltReason,
      haltedAt: nextHaltedAt,
      haltedAccount: nextHaltedAccount,
    });
    this.db
      .prepare(
        'INSERT INTO autopilot_config (id, revision, body) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      )
      .run(current.revision, body);
    if (!armed && extra?.clearPriorRestartContext) {
      this.db
        .prepare('UPDATE autopilot_restart_context SET prior_armed = 0 WHERE id = 1')
        .run();
    }
  }
  setAutopilotArmedState(
    armed: boolean,
    armedAt: string | null,
    extra?: {
      armedDay?: string | null;
      sessionId?: string | null;
      clearHalt?: boolean;
      forbidClearHaltIfHalted?: boolean;
      clearPriorRestartContext?: boolean;
    },
  ) {
    if (this.db.isTransaction) {
      this.setAutopilotArmedStateInTx(armed, armedAt, extra);
      return;
    }
    this.runInImmediateTx(() => {
      this.setAutopilotArmedStateInTx(armed, armedAt, extra);
    });
  }
  /**
   * 자율 모의매매 자체 긴급 정지(`halted` / `haltReason` / `haltedAt` / `haltedAccount`) 상태를 `autopilot_config`에 영속 저장한다.
   * 동일 계좌의 연속 정지 회차(`current.halted === true`)에서는 기존 최초 `haltedAt`을 덮어쓰지 않고 보존한다.
   */
  setAutopilotHaltedState(
    halted: boolean,
    haltReason: string | null,
    options?: { haltedAt?: string | null; haltedAccount?: string | null },
  ): string | null {
    let persistedHaltedAt: string | null = null;
    const apply = () => {
      const current = this.autopilotConfig();
      const requestedAccount =
        typeof options?.haltedAccount === 'string' && options.haltedAccount.trim().length > 0
          ? options.haltedAccount.trim()
          : null;
      let resolvedHaltedAt: string | null = null;
      let resolvedHaltedAccount: string | null = null;
      if (halted) {
        const sameAccount =
          requestedAccount === null ||
          current.haltedAccount === null ||
          current.haltedAccount === requestedAccount;
        const preserveExisting = current.halted && sameAccount && current.haltedAt !== null;
        const candidateAt =
          typeof options?.haltedAt === 'string' && Number.isFinite(Date.parse(options.haltedAt))
            ? options.haltedAt
            : new Date().toISOString();
        resolvedHaltedAt = preserveExisting ? current.haltedAt : candidateAt;
        resolvedHaltedAccount =
          requestedAccount ?? (sameAccount ? current.haltedAccount : null);
      }
      persistedHaltedAt = resolvedHaltedAt;
      const body = JSON.stringify({
        policy: current.policy,
        armed: halted ? false : current.armed,
        armedAt: halted ? null : current.armedAt,
        armedDay: halted ? null : current.armedDay,
        sessionId: halted ? null : current.sessionId,
        halted,
        haltReason: halted ? haltReason : null,
        haltedAt: resolvedHaltedAt,
        haltedAccount: resolvedHaltedAccount,
      });
      this.db
        .prepare(
          'INSERT INTO autopilot_config (id, revision, body) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
        )
        .run(current.revision, body);
    };
    if (this.db.isTransaction) {
      apply();
    } else {
      this.runInImmediateTx(apply);
    }
    return persistedHaltedAt;
  }
  /**
   * `Store` 생성자 시점에 캡처된 직전 세션 자율 운용 컨텍스트를 조회한다.
   */
  autopilotRestartContext(): AutopilotRestartContext {
    const row = this.db
      .prepare('SELECT * FROM autopilot_restart_context WHERE id=1')
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      return {
        priorArmed: false,
        priorArmedAt: null,
        priorArmedDay: null,
        priorSessionId: null,
        priorHalted: false,
        priorHaltReason: null,
        capturedAt: new Date(0).toISOString(),
      };
    }
    return {
      priorArmed: Number(row.prior_armed ?? 0) === 1,
      priorArmedAt: typeof row.prior_armed_at === 'string' ? row.prior_armed_at : null,
      priorArmedDay: typeof row.prior_armed_day === 'string' ? row.prior_armed_day : null,
      priorSessionId: typeof row.prior_session_id === 'string' ? row.prior_session_id : null,
      priorHalted: Number(row.prior_halted ?? 0) === 1,
      priorHaltReason: typeof row.prior_halt_reason === 'string' ? row.prior_halt_reason : null,
      capturedAt: typeof row.captured_at === 'string' ? row.captured_at : new Date(0).toISOString(),
    };
  }
  /**
   * 프로세스 재시작 시각을 `process_restart_log`에 영속 기록하고 오래된 이력(최근 100건 초과)을 정리한다.
   */
  recordProcessRestartTimestamp(atMs: number, sessionId: string | null = null): void {
    const safeMs = Math.max(0, Math.floor(atMs));
    const apply = () => {
      this.db
        .prepare(
          'INSERT INTO process_restart_log (restarted_at_ms, restarted_at, session_id) VALUES (?, ?, ?)',
        )
        .run(safeMs, new Date(safeMs).toISOString(), sessionId);
      this.db.exec(
        'DELETE FROM process_restart_log WHERE id NOT IN (SELECT id FROM process_restart_log ORDER BY restarted_at_ms DESC, id DESC LIMIT 100)',
      );
    };
    if (this.db.isTransaction) {
      apply();
    } else {
      this.runInImmediateTx(apply);
    }
  }
  /**
   * 최근 `windowMs`(예: 10분 = 600,000ms) 이내에 기록된 프로세스 재시작 횟수를 반환한다.
   */
  recentProcessRestartCount(windowMs: number, nowMs = Date.now()): number {
    const cutoff = Math.floor(nowMs) - Math.max(0, Math.floor(windowMs));
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM process_restart_log WHERE restarted_at_ms >= ? AND restarted_at_ms <= ?')
      .get(cutoff, Math.floor(nowMs) + 60_000) as { cnt?: unknown } | undefined;
    return Math.max(0, Math.trunc(Number(row?.cnt ?? 0)));
  }
  saveAutopilotSignalBook(
    account: string,
    day: string,
    inputsHash: string,
    book: PaperAutopilotSignalBook,
    createdAt: string,
  ) {
    const validated = paperAutopilotSignalBookSchema.parse(book);
    this.db
      .prepare(
        `INSERT INTO autopilot_signal_books (account, day, inputs_hash, body, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account, day) DO UPDATE SET inputs_hash=excluded.inputs_hash, body=excluded.body, created_at=excluded.created_at`,
      )
      .run(account, day, inputsHash, JSON.stringify(validated), createdAt);
  }
  autopilotSignalBook(
    account: string,
    day: string,
  ): { inputsHash: string; book: PaperAutopilotSignalBook; createdAt: string } | null {
    const row = this.db
      .prepare('SELECT inputs_hash, body, created_at FROM autopilot_signal_books WHERE account=? AND day=?')
      .get(account, day);
    if (!row) return null;
    return {
      inputsHash: String(row.inputs_hash),
      book: paperAutopilotSignalBookSchema.parse(JSON.parse(String(row.body))),
      createdAt: String(row.created_at),
    };
  }
  reserveAutopilotClaim(claim: {
    signalKey: string;
    requestId: string;
    account: string;
    day: string;
    code: string;
    side: 'buy' | 'sell';
    intent: PaperAutopilotOrderIntent;
    reservedAmount: number;
    createdAt: string;
  }) {
    // 반드시 savePaper의 BEGIN IMMEDIATE 트랜잭션 내부에서 호출된다.
    this.db
      .prepare(
        `INSERT INTO autopilot_claims
         (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?)`,
      )
      .run(
        claim.signalKey,
        claim.requestId,
        claim.account,
        claim.day,
        claim.code,
        claim.side,
        claim.intent,
        claim.reservedAmount,
        claim.createdAt,
      );
  }
  hasAutopilotClaim(signalKey: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM autopilot_claims WHERE signal_key=?').get(signalKey));
  }
  updateAutopilotClaimStatus(requestId: string, status: string) {
    this.db.prepare('UPDATE autopilot_claims SET status=? WHERE request_id=?').run(status, requestId);
  }
  releaseUnsentAutopilotClaim(requestId: string, signalKey: string): boolean {
    // 확정 미전송(KisNotSent / KisRejected) 응답 트랜잭션 내부에서만 청구를 해제한다.
    const res = this.db
      .prepare('DELETE FROM autopilot_claims WHERE request_id=? AND signal_key=?')
      .run(requestId, signalKey);
    return res.changes === 1;
  }
  /**
   * 전송 펜스 진입 직전(`beforeDispatch`) 시장가 보호매도(`side === 'sell' && intent === 'protective_exit'`)의
   * 최신 시세·호가 재평가 결과(`reservedAmount` 및 `sending` 메시지)를 `autopilot_claims`와 `paper_orders`에
   * 단일 `BEGIN IMMEDIATE` 트랜잭션으로 원자적 동기화한다(`#540` Major 3).
   * - `status === 'sending'`인 활성 로컬 주문과 클레임이 정확히 1건씩 일치할 때만 갱신하며,
   *   아카이브·종결 상태·관리 수량 부족·선행 불변식(`assertBeforeCommit`) 실패 시 예외를 던져 발주를 차단한다.
   */
  syncSendingProtectiveAutopilotReservation(params: {
    signalKey: string;
    requestId: string;
    account: string;
    code: string;
    qty: number;
    reservedAmount: number;
    sendingMessage: string;
    managedSellCap?: number;
    assertBeforeCommit?: () => void;
  }): void {
    if (!Number.isSafeInteger(params.reservedAmount) || params.reservedAmount <= 0) {
      throw new Error('보호매도 예약 갱신 금액이 유효한 양의 안전정수가 아닙니다.');
    }
    this.runInImmediateTx(() => {
      params.assertBeforeCommit?.();
      if (
        this.db
          .prepare('SELECT 1 FROM paper_orders_archive WHERE request_id=?')
          .get(params.requestId)
      ) {
        throw new Error('이미 아카이브된 주문 요청 ID의 예약을 갱신할 수 없습니다.');
      }
      const txOwners = this.symbolPositionOwners(params.account, params.code);
      const latestPosInTx = this.autopilotPositions(params.account).find(
        (p) => p.code === params.code,
      );
      if (latestPosInTx) {
        const txManagedCap = latestPosInTx.managedByAutopilot
          ? Math.min(
              txOwners.hasRows
                ? txOwners.autopilot
                : (latestPosInTx.managedQty ?? latestPosInTx.qty),
              Math.max(0, latestPosInTx.managedQty ?? latestPosInTx.qty),
            )
          : 0;
        if (txManagedCap <= 0 || params.qty > txManagedCap) {
          throw new Error(
            `전송 직전 자율 관리 가능 수량(${txManagedCap}주)이 주문 수량(${params.qty}주)보다 적어 매도를 차단했습니다.`,
          );
        }
      } else if (txOwners.hasRows && (txOwners.autopilot <= 0 || params.qty > txOwners.autopilot)) {
        throw new Error('전송 직전 자율 관리 가능 수량이 부족하여 매도를 차단했습니다.');
      } else if (params.managedSellCap !== undefined && params.qty > params.managedSellCap) {
        throw new Error('전송 직전 자율 관리 가능 수량이 부족하여 매도를 차단했습니다.');
      }

      const paperRow = this.db
        .prepare('SELECT body FROM paper_orders WHERE request_id=?')
        .get(params.requestId) as { body?: unknown } | undefined;
      if (!paperRow?.body) {
        throw new Error('전송 대기 중인 로컬 보호매도 주문 행을 찾을 수 없습니다.');
      }
      const parsedOrder = JSON.parse(String(paperRow.body)) as PaperOrder;
      if (
        parsedOrder.status !== 'sending' ||
        parsedOrder.side !== 'sell' ||
        parsedOrder.code !== params.code ||
        parsedOrder.qty !== params.qty
      ) {
        throw new Error('로컬 보호매도 주문 상태가 sending이 아니어서 예약 동기화를 차단했습니다.');
      }

      const claimUpdate = this.db
        .prepare(
          `UPDATE autopilot_claims
           SET reserved_amount = ?
           WHERE signal_key = ?
             AND request_id = ?
             AND account = ?
             AND code = ?
             AND side = 'sell'
             AND intent = 'protective_exit'
             AND status = 'sending'`,
        )
        .run(
          params.reservedAmount,
          params.signalKey,
          params.requestId,
          params.account,
          params.code,
        );
      if (claimUpdate.changes !== 1) {
        throw new Error('전송 대기 중인 보호매도 예약 클레임을 확정할 수 없어 전송을 차단했습니다.');
      }

      const updatedOrder: PaperOrder = {
        ...parsedOrder,
        message: params.sendingMessage,
      };
      const orderUpdate = this.db
        .prepare('UPDATE paper_orders SET body = ? WHERE request_id = ?')
        .run(JSON.stringify(updatedOrder), params.requestId);
      if (orderUpdate.changes !== 1) {
        throw new Error('로컬 보호매도 주문 메시지 동기화에 실패했습니다.');
      }
    });
  }
  private markAutopilotPositionClosedInTx(account: string, code: string, closedAt: string): void {
    const earliestOpenBuy = this.db
      .prepare(
        `SELECT MIN(c.rowid) AS min_open_rowid
         FROM autopilot_claims c
         LEFT JOIN paper_orders p ON p.request_id = c.request_id
         WHERE c.account = ? AND c.code = ? AND c.side = 'buy'
           AND (
             c.status IN ('sending', 'accepted', 'partial', 'unknown')
             OR json_extract(p.body, '$.status') IN ('sending', 'accepted', 'partial', 'unknown')
           )`,
      )
      .get(account, code) as { min_open_rowid?: unknown } | undefined;

    let sealUpToRowId: number;
    if (earliestOpenBuy?.min_open_rowid !== null && earliestOpenBuy?.min_open_rowid !== undefined) {
      // 현재 미결(sending/accepted/partial/unknown) 자체 매수 주문이 존재하면 해당 미결 주문은 절대 봉인하지 않음
      sealUpToRowId = Math.max(0, Number(earliestOpenBuy.min_open_rowid) - 1);
    } else {
      const maxRow = this.db
        .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM autopilot_claims WHERE account=? AND code=?')
        .get(account, code) as { max_rowid?: unknown } | undefined;
      sealUpToRowId = Number(maxRow?.max_rowid ?? 0);
    }

    this.db
      .prepare(
        `INSERT INTO autopilot_position_closures (account, code, closed_after_claim_rowid, closed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(account, code) DO UPDATE SET
           closed_after_claim_rowid = MAX(autopilot_position_closures.closed_after_claim_rowid, excluded.closed_after_claim_rowid),
           closed_at = excluded.closed_at`,
      )
      .run(account, code, sealUpToRowId, closedAt);
    this.db
      .prepare('DELETE FROM autopilot_position_tracking WHERE account=? AND code=?')
      .run(account, code);
    this.pendingBuyShortfallBySymbol.delete(`${account}:${code}`);
  }
  sealLiquidatedAutopilotSymbol(account: string, code: string, closedAt: string): void {
    if (this.db.isTransaction) {
      this.markAutopilotPositionClosedInTx(account, code, closedAt);
      return;
    }
    this.runInImmediateTx(() => {
      this.markAutopilotPositionClosedInTx(account, code, closedAt);
    });
  }
  autopilotPositionTracking(
    account: string,
    code: string,
  ): {
    managedQty: number;
    sellFills: Record<string, number>;
    apBuyFills: Record<string, number>;
    updatedAt: string;
  } | null {
    const row = this.db
      .prepare(
        'SELECT managed_qty, sell_fills_json, ap_buy_fills_json, updated_at FROM autopilot_position_tracking WHERE account=? AND code=?',
      )
      .get(account, code) as
      | {
          managed_qty?: unknown;
          sell_fills_json?: unknown;
          ap_buy_fills_json?: unknown;
          updated_at?: unknown;
        }
      | undefined;
    if (!row) return null;
    try {
      const sellFills = JSON.parse(String(row.sell_fills_json ?? '{}')) as Record<string, number>;
      const apBuyFills = JSON.parse(String(row.ap_buy_fills_json ?? '{}')) as Record<string, number>;
      return {
        managedQty: Math.max(0, Math.trunc(Number(row.managed_qty ?? 0))),
        sellFills: sellFills && typeof sellFills === 'object' ? sellFills : {},
        apBuyFills: apBuyFills && typeof apBuyFills === 'object' ? apBuyFills : {},
        updatedAt: String(row.updated_at ?? ''),
      };
    } catch {
      return null;
    }
  }
  /**
   * 특정 종목의 누적 매도 체결 수량 맵(`paper_orders` + `paper_orders_archive` + `brokerOrders` 중복 제거)과
   * 마지막 청산 봉인 이후 자율 매수 claim별 체결 수량 맵을 산출한다.
   */
  computeSymbolOrderFillSnapshot(
    account: string,
    code: string,
    brokerOrders?: readonly BrokerOrder[],
  ): {
    sellFills: Record<string, number>;
    sellDetails: Record<
      string,
      {
        qty: number;
        date: string;
        orgNo: string | null;
        brokerIdNorm: string | null;
      }
    >;
    buyFills: Record<string, number>;
    buyDetails: Record<
      string,
      {
        qty: number;
        date: string;
        orgNo: string | null;
        brokerIdNorm: string | null;
      }
    >;
    apBuyFills: Record<string, number>;
    apBuyDetails: Record<
      string,
      {
        qty: number;
        date: string;
        claimRowId?: number;
      }
    >;
    earliestBuyDate: string | null;
    unsealedBuyFilledTotal: number;
    sellsAfterUnsealedBuyTotal: number;
  } {
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const sellFills: Record<string, number> = {};
    const sellDetails: Record<
      string,
      {
        qty: number;
        date: string;
        orgNo: string | null;
        brokerIdNorm: string | null;
      }
    > = {};
    const buyFills: Record<string, number> = {};
    const buyDetails: Record<
      string,
      {
        qty: number;
        date: string;
        orgNo: string | null;
        brokerIdNorm: string | null;
      }
    > = {};

    const allLocal = this.paperOrdersAll();
    const localByReq = new Map<string, PaperOrder>();
    // 로컬 원장 주문과 브로커 행의 동일 주문 매핑(tradeDate:orgNo:brokerId -> requestId)
    const localSellReqByComposite = new Map<string, string>();
    const unorgLocalSellsByDateBroker = new Map<string, string[]>();
    const localBuyReqByComposite = new Map<string, string>();
    const unorgLocalBuysByDateBroker = new Map<string, string[]>();

    for (const o of allLocal) {
      localByReq.set(o.requestId, o);
      if (o.code !== code) continue;
      const orgNorm = o.organization && o.organization.trim().length > 0 ? normId(o.organization) : null;
      const brkNorm = o.brokerId && o.brokerId.trim().length > 0 ? normId(o.brokerId) : null;
      if (o.side === 'buy') {
        if (brkNorm) {
          if (orgNorm) {
            const comp = `${o.tradeDate}:${orgNorm}:${brkNorm}`;
            if (!localBuyReqByComposite.has(comp)) {
              localBuyReqByComposite.set(comp, o.requestId);
            }
          } else {
            const fb = `${o.tradeDate}:${brkNorm}`;
            const arr = unorgLocalBuysByDateBroker.get(fb) ?? [];
            arr.push(o.requestId);
            unorgLocalBuysByDateBroker.set(fb, arr);
          }
        }
        if (o.filled > 0) {
          const bKey = `r:${o.requestId}`;
          const nextBuyQty = Math.max(buyFills[bKey] ?? 0, o.filled);
          buyFills[bKey] = nextBuyQty;
          buyDetails[bKey] = {
            qty: nextBuyQty,
            date: o.tradeDate,
            orgNo: orgNorm,
            brokerIdNorm: brkNorm,
          };
        }
        continue;
      }
      if (brkNorm) {
        if (orgNorm) {
          const comp = `${o.tradeDate}:${orgNorm}:${brkNorm}`;
          if (!localSellReqByComposite.has(comp)) {
            localSellReqByComposite.set(comp, o.requestId);
          }
        } else {
          const fb = `${o.tradeDate}:${brkNorm}`;
          const arr = unorgLocalSellsByDateBroker.get(fb) ?? [];
          arr.push(o.requestId);
          unorgLocalSellsByDateBroker.set(fb, arr);
        }
      }
      if (o.filled <= 0) continue;
      const key = `r:${o.requestId}`;
      const nextQty = Math.max(sellFills[key] ?? 0, o.filled);
      sellFills[key] = nextQty;
      sellDetails[key] = {
        qty: nextQty,
        date: o.tradeDate,
        orgNo: orgNorm,
        brokerIdNorm: brkNorm,
      };
    }

    if (brokerOrders) {
      const brokerSellCountByDateBroker = new Map<string, number>();
      const brokerBuyCountByDateBroker = new Map<string, number>();
      for (const r of brokerOrders) {
        if (r.quantityInconsistent || r.code !== code || r.filled <= 0) continue;
        const fb = `${r.date}:${normId(r.brokerId)}`;
        if (r.side === 'sell') {
          brokerSellCountByDateBroker.set(fb, (brokerSellCountByDateBroker.get(fb) ?? 0) + 1);
        } else if (r.side === 'buy') {
          brokerBuyCountByDateBroker.set(fb, (brokerBuyCountByDateBroker.get(fb) ?? 0) + 1);
        }
      }
      for (const r of brokerOrders) {
        if (r.quantityInconsistent || r.code !== code || r.filled <= 0) continue;
        const orgNorm = normId(r.organization);
        const brkNorm = normId(r.brokerId);
        const composite = `${r.date}:${orgNorm}:${brkNorm}`;
        if (r.side === 'buy') {
          let linkedBuyReq = localBuyReqByComposite.get(composite);
          if (!linkedBuyReq) {
            const fb = `${r.date}:${brkNorm}`;
            const cands = unorgLocalBuysByDateBroker.get(fb);
            if (cands && cands.length === 1 && (brokerBuyCountByDateBroker.get(fb) ?? 0) === 1) {
              linkedBuyReq = cands[0];
            }
          }
          const bKey = linkedBuyReq ? `r:${linkedBuyReq}` : `b:${composite}`;
          const nextBuyQty = Math.max(buyFills[bKey] ?? 0, r.filled);
          buyFills[bKey] = nextBuyQty;
          const prevBuyDetail = buyDetails[bKey];
          buyDetails[bKey] = {
            qty: nextBuyQty,
            date: prevBuyDetail?.date ?? r.date,
            orgNo: prevBuyDetail?.orgNo ?? orgNorm,
            brokerIdNorm: prevBuyDetail?.brokerIdNorm ?? brkNorm,
          };
          continue;
        }
        let linkedReq = localSellReqByComposite.get(composite);
        if (!linkedReq) {
          const fb = `${r.date}:${brkNorm}`;
          const cands = unorgLocalSellsByDateBroker.get(fb);
          if (cands && cands.length === 1 && (brokerSellCountByDateBroker.get(fb) ?? 0) === 1) {
            linkedReq = cands[0];
          }
        }
        const key = linkedReq ? `r:${linkedReq}` : `b:${composite}`;
        const nextQty = Math.max(sellFills[key] ?? 0, r.filled);
        sellFills[key] = nextQty;
        const prevDetail = sellDetails[key];
        sellDetails[key] = {
          qty: nextQty,
          date: prevDetail?.date ?? r.date,
          orgNo: prevDetail?.orgNo ?? orgNorm,
          brokerIdNorm: prevDetail?.brokerIdNorm ?? brkNorm,
        };
      }
    }

    const closureRow = this.db
      .prepare('SELECT closed_after_claim_rowid FROM autopilot_position_closures WHERE account=? AND code=?')
      .get(account, code) as { closed_after_claim_rowid?: unknown } | undefined;
    const minRowId = Number(closureRow?.closed_after_claim_rowid ?? 0);

    const unsealedBuyClaims = this.db
      .prepare(
        "SELECT rowid, request_id, day, status, created_at FROM autopilot_claims WHERE account=? AND code=? AND side='buy' AND status!='rejected' AND rowid>? ORDER BY rowid",
      )
      .all(account, code, minRowId) as Array<{
      rowid?: unknown;
      request_id: string;
      day: string;
      status: string;
      created_at: string;
    }>;

    const brokerBuyByComposite = new Map<string, number>();
    const brokerBuyUniqueByDateBroker = new Map<string, number | null>();
    if (brokerOrders) {
      for (const r of brokerOrders) {
        if (r.quantityInconsistent || r.code !== code || r.side !== 'buy' || r.filled <= 0) continue;
        const comp = `${r.date}:${normId(r.organization)}:${normId(r.brokerId)}`;
        brokerBuyByComposite.set(comp, Math.max(brokerBuyByComposite.get(comp) ?? 0, r.filled));
        const fb = `${r.date}:${normId(r.brokerId)}`;
        brokerBuyUniqueByDateBroker.set(fb, brokerBuyUniqueByDateBroker.has(fb) ? null : r.filled);
      }
    }

    const apBuyFills: Record<string, number> = {};
    const apBuyDetails: Record<
      string,
      {
        qty: number;
        date: string;
        claimRowId?: number;
      }
    > = {};
    let unsealedBuyFilledTotal = 0;
    let earliestBuyDate: string | null = null;

    for (const claim of unsealedBuyClaims) {
      const reqId = String(claim.request_id);
      const claimRowId = Math.max(0, Math.trunc(Number(claim.rowid ?? 0)));
      const localOrder = localByReq.get(reqId);
      let filled = localOrder?.filled ?? 0;
      if (localOrder?.brokerId) {
        if (localOrder.organization && localOrder.organization.trim().length > 0) {
          const comp = `${localOrder.tradeDate}:${normId(localOrder.organization)}:${normId(localOrder.brokerId)}`;
          filled = Math.max(filled, brokerBuyByComposite.get(comp) ?? 0);
        } else {
          const fb = `${localOrder.tradeDate}:${normId(localOrder.brokerId)}`;
          const uniq = brokerBuyUniqueByDateBroker.get(fb);
          if (typeof uniq === 'number') {
            filled = Math.max(filled, uniq);
          }
        }
      }
      if (filled > 0) {
        apBuyFills[reqId] = filled;
        unsealedBuyFilledTotal += filled;
        const bDate = localOrder?.tradeDate ?? String(claim.day).replaceAll('-', '');
        apBuyDetails[reqId] = {
          qty: filled,
          date: bDate,
          claimRowId,
        };
        if (earliestBuyDate === null || bDate < earliestBuyDate) {
          earliestBuyDate = bDate;
        }
      }
    }

    let sellsAfterUnsealedBuyTotal = 0;
    if (earliestBuyDate !== null) {
      for (const detail of Object.values(sellDetails)) {
        // KIS ord_tmd·odno는 주문 제출 순번일 뿐 체결 시각이 아니므로 동일 거래일(>= earliestBuyDate) 매도는 항상 Fail-Closed로 차감한다.
        if (detail.date >= earliestBuyDate) {
          sellsAfterUnsealedBuyTotal += detail.qty;
        }
      }
    }

    return {
      sellFills,
      sellDetails,
      buyFills,
      buyDetails,
      apBuyFills,
      apBuyDetails,
      earliestBuyDate,
      unsealedBuyFilledTotal,
      sellsAfterUnsealedBuyTotal,
    };
  }
  /**
   * 체결 상세 맵(`sellDetails` 또는 `buyDetails`)과 직전 반영 커서(`priorFills`)를 대조해
   * 키별 기적용 수량(`alreadyApplied`)과 순증분(`delta > 0`) 목록을 날짜·키 순 결정론적으로 반환한다.
   */
  private resolveIncrementalFillMapDeltas(
    details: Readonly<
      Record<
        string,
        {
          qty: number;
          date: string;
          orgNo: string | null;
          brokerIdNorm: string | null;
        }
      >
    >,
    priorFills: Readonly<Record<string, number>>,
  ): Array<{ key: string; alreadyApplied: number; delta: number; date: string }> {
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const priorByReq = new Map<string, number>();
    const priorByComposite = new Map<string, number>();
    const legacyBrokerCredits = new Map<string, number>();

    for (const [rawKey, rawVal] of Object.entries(priorFills)) {
      const val = Number(rawVal);
      if (!Number.isFinite(val) || val <= 0) continue;
      if (rawKey.startsWith('r:')) {
        const reqId = rawKey.slice(2);
        priorByReq.set(reqId, Math.max(priorByReq.get(reqId) ?? 0, val));
      } else if (rawKey.startsWith('req:')) {
        const reqId = rawKey.slice(4);
        priorByReq.set(reqId, Math.max(priorByReq.get(reqId) ?? 0, val));
      } else if (rawKey.startsWith('brk:')) {
        const parts = rawKey.slice(4).split('::');
        if (parts.length === 3) {
          const comp = `${parts[0]}:${normId(parts[1]!)}:${normId(parts[2]!)}`;
          priorByComposite.set(comp, Math.max(priorByComposite.get(comp) ?? 0, val));
        }
      } else if (rawKey.startsWith('b:')) {
        const parts = rawKey.split(':');
        if (parts.length === 4) {
          const comp = `${parts[1]}:${normId(parts[2]!)}:${normId(parts[3]!)}`;
          priorByComposite.set(comp, Math.max(priorByComposite.get(comp) ?? 0, val));
        } else if (parts.length === 3) {
          const lk = `${parts[1]}:${normId(parts[2]!)}`;
          legacyBrokerCredits.set(lk, (legacyBrokerCredits.get(lk) ?? 0) + val);
        }
      }
    }

    const sortedEntries = Object.entries(details).sort(
      ([ka, da], [kb, db]) => da.date.localeCompare(db.date) || ka.localeCompare(kb),
    );
    const out: Array<{ key: string; alreadyApplied: number; delta: number; date: string }> = [];
    for (const [key, detail] of sortedEntries) {
      let exact = 0;
      if (key.startsWith('r:')) {
        const reqId = key.slice(2);
        exact = priorByReq.get(reqId) ?? 0;
        if (detail.orgNo && detail.brokerIdNorm) {
          exact = Math.max(
            exact,
            priorByComposite.get(`${detail.date}:${detail.orgNo}:${detail.brokerIdNorm}`) ?? 0,
          );
        }
      } else if (detail.orgNo !== null && detail.brokerIdNorm !== null) {
        exact = priorByComposite.get(`${detail.date}:${detail.orgNo}:${detail.brokerIdNorm}`) ?? 0;
      }

      const unexplained = Math.max(0, detail.qty - exact);
      let usedLegacy = 0;
      if (unexplained > 0 && detail.brokerIdNorm !== null) {
        const lk = `${detail.date}:${detail.brokerIdNorm}`;
        const avail = legacyBrokerCredits.get(lk) ?? 0;
        if (avail > 0) {
          usedLegacy = Math.min(unexplained, avail);
          legacyBrokerCredits.set(lk, avail - usedLegacy);
        }
      }
      const alreadyApplied = Math.min(detail.qty, exact + usedLegacy);
      const delta = Math.max(0, detail.qty - alreadyApplied);
      if (delta > 0) {
        out.push({
          key,
          alreadyApplied,
          delta,
          date: detail.date,
        });
      }
    }
    return out;
  }
  /**
   * 신 매도 체결키(`b:날짜:orgNo:번호` · `r:requestId`), R5 키(`brk:...` · `req:...`),
   * 그리고 R4 이전 레거시 키(`b:날짜:번호`)를 모두 대조하여 이미 차감 반영된 매도 수량을 제외한
   * 순증가 매도 체결 이벤트 목록을 산출한다(레거시 키 중복 차감 원천 차단).
   */
  resolveIncrementalSellEvents(
    sellDetails: Readonly<
      Record<
        string,
        {
          qty: number;
          date: string;
          orgNo: string | null;
          brokerIdNorm: string | null;
        }
      >
    >,
    priorSellFills: Readonly<Record<string, number>>,
  ): Array<{ qty: number; date: string }> {
    return this.resolveIncrementalFillMapDeltas(sellDetails, priorSellFills).map((d) => ({
      qty: d.delta,
      date: d.date,
    }));
  }
  /**
   * 기준 스냅샷(`baselineSellFills`) 이후 새로 확인된 매도 체결 수량 합계를 반환한다.
   */
  computeIncrementalSellFilledQty(
    account: string,
    code: string,
    baselineSellFills: Readonly<Record<string, number>>,
    brokerOrders?: readonly BrokerOrder[],
  ): number {
    const snap = this.computeSymbolOrderFillSnapshot(account, code, brokerOrders);
    return this.resolveIncrementalSellEvents(snap.sellDetails, baselineSellFills).reduce(
      (sum, ev) => sum + ev.qty,
      0,
    );
  }
  /**
   * 추적 테이블(`autopilot_position_tracking`)이 도입되기 전 저장된 구형 원장 포지션(`prior` 존재 · `tracking === null`)을
   * 최초 마이그레이션 대조할 때, `priorUpdatedAt` 시점까지 이미 로컬 원장에 반영되어 있던 과거 자체 매수·매도 체결 키들을
   * 사전 반영 완료(baseline)로 산출하여 `prior.managedQty`에 이미 포함된 수량의 중복 가산·차감을 차단한다.
   */
  resolveLegacyMigrationBaseline(
    account: string,
    code: string,
    priorUpdatedAt: string,
    fillSnap: ReturnType<Store['computeSymbolOrderFillSnapshot']>,
  ): {
    sellFills: Record<string, number>;
    apBuyFills: Record<string, number>;
    allBuyFills: Record<string, number>;
  } {
    const apBuyFills: Record<string, number> = {};
    const allBuyFills: Record<string, number> = {};
    const sellFills: Record<string, number> = {};
    const priorMs = Date.parse(priorUpdatedAt);
    const priorObsCompact = Number.isFinite(priorMs)
      ? new Date(priorMs + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '')
      : null;

    const localByReq = new Map<string, PaperOrder>();
    for (const o of this.paperOrdersAll()) {
      localByReq.set(o.requestId, o);
    }

    const claimCreatedByReq = new Map<string, string>();
    const claimRows = this.db
      .prepare(
        "SELECT request_id, created_at FROM autopilot_claims WHERE account=? AND code=? AND side='buy'",
      )
      .all(account, code) as Array<{ request_id: string; created_at: string }>;
    for (const c of claimRows) {
      claimCreatedByReq.set(String(c.request_id), String(c.created_at));
    }

    const metaUpdatedByReq = new Map<string, string>();
    const metaRows = this.db
      .prepare('SELECT request_id, updated_at FROM paper_order_meta')
      .all() as Array<{ request_id: string; updated_at: string }>;
    for (const m of metaRows) {
      metaUpdatedByReq.set(String(m.request_id), String(m.updated_at));
    }

    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');

    const provenSellBaselineQty = (reqId: string, order: PaperOrder): number => {
      if (!Number.isFinite(priorMs)) return 0;
      const inlineUpdated = (order as { updatedAt?: unknown }).updatedAt;
      if (typeof inlineUpdated === 'string') {
        const inlineUpdatedMs = Date.parse(inlineUpdated);
        if (!Number.isFinite(inlineUpdatedMs) || inlineUpdatedMs > priorMs) return 0;
      }
      const metaIso = metaUpdatedByReq.get(reqId);
      if (metaIso !== undefined) {
        const metaMs = Date.parse(metaIso);
        if (!Number.isFinite(metaMs) || metaMs > priorMs) return 0;
      }

      // 주의: paper_order_checks.observed_at 및 수량(reconciledFilled) 없는 단순 reconciledAt은
      // 부분체결 시점 기록과 구분되지 않아 종결 체결 수량을 입증하지 못하므로 절대 기준량 근거로 쓰지 않는다.
      let provenQty = 0;

      const inlineReconciled = (order as { reconciledAt?: unknown }).reconciledAt;
      const inlineReconciledFilled = (order as { reconciledFilled?: unknown }).reconciledFilled;
      if (typeof inlineReconciled === 'string') {
        const recMs = Date.parse(inlineReconciled);
        if (!Number.isFinite(recMs) || recMs > priorMs) return 0;
        if (
          typeof inlineReconciledFilled === 'number' &&
          Number.isSafeInteger(inlineReconciledFilled) &&
          inlineReconciledFilled > 0
        ) {
          provenQty = Math.max(provenQty, Math.min(order.filled, inlineReconciledFilled));
        }
      }

      const audits = this.paperAudit(reqId);
      for (const a of audits) {
        if (
          a.action === 'reconcile' ||
          a.action === 'recovery-confirm' ||
          a.action === 'response' ||
          a.action === 'cancel-response'
        ) {
          const evMs = a.evidence?.observedAt ? Date.parse(a.evidence.observedAt) : NaN;
          const atMs = Date.parse(a.at);
          if ((Number.isFinite(evMs) && evMs > priorMs) || (Number.isFinite(atMs) && atMs > priorMs)) {
            return 0;
          }
          if (
            (a.action === 'reconcile' || a.action === 'recovery-confirm') &&
            SETTLED_PAPER_STATUSES.has(a.after)
          ) {
            const proofMs = Number.isFinite(evMs) ? evMs : atMs;
            const evOrders = a.evidence?.orders;
            if (Number.isFinite(proofMs) && proofMs <= priorMs && Array.isArray(evOrders) && order.brokerId) {
              const ordOrgNorm =
                order.organization && order.organization.trim().length > 0
                  ? normId(order.organization)
                  : null;
              const ordBrkNorm = normId(order.brokerId);
              const matchedEvRows = evOrders.filter(
                (r) =>
                  normId(r.brokerId) === ordBrkNorm &&
                  (ordOrgNorm === null || normId(r.organization) === ordOrgNorm),
              );
              if (
                matchedEvRows.length === 1 &&
                !matchedEvRows[0]!.quantityInconsistent &&
                Number.isSafeInteger(matchedEvRows[0]!.filled) &&
                matchedEvRows[0]!.filled > 0
              ) {
                provenQty = Math.max(provenQty, Math.min(order.filled, matchedEvRows[0]!.filled));
              }
            }
          }
        }
      }

      return provenQty;
    };

    for (const [reqId, detail] of Object.entries(fillSnap.apBuyDetails)) {
      const localOrder = localByReq.get(reqId);
      const createdIso = localOrder?.createdAt ?? claimCreatedByReq.get(reqId);
      const createdMs = createdIso ? Date.parse(createdIso) : NaN;
      const existedOnOrBeforePrior =
        !Number.isFinite(priorMs) || !Number.isFinite(createdMs) || createdMs <= priorMs;
      if (existedOnOrBeforePrior) {
        // 비대칭 Fail-Closed(가산 방향): createdAt <= prior.updatedAt인 구형 자체 매수는 사후 상태 변이(unknown -> partial 등)와 무관하게 이미 반영 완료로 간주
        const baselineQty = Math.max(detail.qty, localOrder?.filled ?? 0);
        if (baselineQty > 0) {
          apBuyFills[reqId] = baselineQty;
        }
      }
    }

    for (const [key, detail] of Object.entries(fillSnap.sellDetails)) {
      if (key.startsWith('r:')) {
        const reqId = key.slice(2);
        const localOrder = localByReq.get(reqId);
        if (!localOrder || !SETTLED_PAPER_STATUSES.has(localOrder.status)) {
          continue;
        }
        const createdMs = Date.parse(localOrder.createdAt);
        const createdOnOrBeforePrior =
          Number.isFinite(priorMs) && Number.isFinite(createdMs) && createdMs <= priorMs;
        if (
          createdOnOrBeforePrior &&
          localOrder.filled > 0 &&
          detail.qty <= localOrder.filled
        ) {
          const provenBaseline = provenSellBaselineQty(reqId, localOrder);
          if (provenBaseline > 0) {
            sellFills[key] = provenBaseline;
          }
        }
      } else if (priorObsCompact !== null && detail.date < priorObsCompact) {
        sellFills[key] = detail.qty;
      }
    }

    for (const [key, detail] of Object.entries(fillSnap.buyDetails)) {
      if (key.startsWith('r:')) {
        const reqId = key.slice(2);
        const localOrder = localByReq.get(reqId);
        const createdIso = localOrder?.createdAt ?? claimCreatedByReq.get(reqId);
        const createdMs = createdIso ? Date.parse(createdIso) : NaN;
        const existedOnOrBeforePrior =
          !Number.isFinite(priorMs) || !Number.isFinite(createdMs) || createdMs <= priorMs;
        if (existedOnOrBeforePrior) {
          const baselineQty = Math.max(detail.qty, localOrder?.filled ?? 0);
          if (baselineQty > 0) {
            allBuyFills[key] = baselineQty;
          }
        }
      } else if (priorObsCompact !== null && detail.date < priorObsCompact) {
        allBuyFills[key] = detail.qty;
      }
    }

    return { sellFills, apBuyFills, allBuyFills };
  }
  /**
   * 관측 사이의 신규 자체 매수 체결(`+newBuy`)과 신규 매도 체결(`-newSell`)을 적용하여
   * `0 <= managedQty <= heldQty` 불변식을 만족하는 최신 관리 수량을 산출한다.
   * - 서로 다른 거래일(`dateA < dateB`) 간에는 거래일 순(전일 체결 완결 → 익일 체결)으로 시뮬레이션한다.
   * - 같은 거래일(`tradeDate`) 내부에서는 KIS `ord_tmd`(주문 제출 시각 ≠ 체결 시각)로 실제 체결 선후를
   *   증명할 수 없으므로, 항상 Fail-Closed 보수적 하한 `Math.max(0, curManaged + sameDayAutopilotBuy - sameDaySell)`을 적용한다.
   */
  computeNextAutopilotManagedQty(params: {
    heldQty: number;
    priorAccountQty?: number;
    baseManagedQty: number;
    priorSellFills?: Readonly<Record<string, number>>;
    priorApBuyFills?: Readonly<Record<string, number>>;
    account?: string;
    code?: string;
    legacyPriorUpdatedAt?: string;
    todayCompact?: string;
    fillSnap: ReturnType<Store['computeSymbolOrderFillSnapshot']>;
  }): {
    nextManagedQty: number;
    unclampedManagedQty: number;
    expectedSettledManagedQty: number;
    hasNewApBuy: boolean;
    deltaNewBuy: number;
    todayDeltaNewBuy: number;
  } {
    const {
      heldQty,
      baseManagedQty,
      account,
      code,
      legacyPriorUpdatedAt,
      todayCompact,
      fillSnap,
    } = params;
    const legacyBaseline =
      params.priorSellFills === undefined &&
      params.priorApBuyFills === undefined &&
      account !== undefined &&
      code !== undefined &&
      legacyPriorUpdatedAt !== undefined
        ? this.resolveLegacyMigrationBaseline(account, code, legacyPriorUpdatedAt, fillSnap)
        : null;
    const priorSellFills = params.priorSellFills ?? legacyBaseline?.sellFills ?? {};
    const priorApBuyFills = params.priorApBuyFills ?? legacyBaseline?.apBuyFills ?? {};
    const safeHeldQty = Math.max(0, Math.floor(heldQty));
    const safeBaseManaged = Math.max(0, Math.floor(baseManagedQty));

    const byDate = new Map<
      string,
      {
        apBuyQty: number;
        sellQty: number;
      }
    >();
    const ensureDayBucket = (d: string) => {
      let bucket = byDate.get(d);
      if (!bucket) {
        bucket = { apBuyQty: 0, sellQty: 0 };
        byDate.set(d, bucket);
      }
      return bucket;
    };

    let hasNewApBuy = false;
    let deltaNewBuy = 0;
    let todayDeltaNewBuy = 0;
    for (const [reqId, detail] of Object.entries(fillSnap.apBuyDetails)) {
      const rawPrev = Number(priorApBuyFills[reqId] ?? 0);
      const prev = Number.isFinite(rawPrev) && rawPrev > 0 ? Math.trunc(rawPrev) : 0;
      const delta = Math.max(0, detail.qty - prev);
      if (delta > 0) {
        hasNewApBuy = true;
        deltaNewBuy += delta;
        if (todayCompact !== undefined && detail.date === todayCompact) {
          todayDeltaNewBuy += delta;
        }
        ensureDayBucket(detail.date).apBuyQty += delta;
      }
    }

    const sellEvents = this.resolveIncrementalSellEvents(fillSnap.sellDetails, priorSellFills);
    for (const s of sellEvents) {
      ensureDayBucket(s.date).sellQty += s.qty;
    }

    const sortedDates = [...byDate.keys()].sort();
    let curManaged = safeBaseManaged;
    let settledManaged = safeBaseManaged;

    for (const d of sortedDates) {
      const b = byDate.get(d)!;
      curManaged = Math.max(0, curManaged + b.apBuyQty - b.sellQty);
      const settledApBuyForDay =
        todayCompact !== undefined && d === todayCompact ? 0 : b.apBuyQty;
      settledManaged = Math.max(0, settledManaged + settledApBuyForDay - b.sellQty);
    }

    const clamped = Math.max(0, Math.min(safeHeldQty, curManaged));
    return {
      nextManagedQty: clamped,
      unclampedManagedQty: curManaged,
      expectedSettledManagedQty: settledManaged,
      hasNewApBuy,
      deltaNewBuy,
      todayDeltaNewBuy,
    };
  }

  /**
   * 당해 회차 신규 자율 매수 증분(`deltaNewBuy`) 중 브로커 실보유 잔고(`heldQty - probationQty`) 미반영 부족분(`shortfall`)을
   * 결정론적 최신 주문 우선(LIFO: `date DESC -> claimRowId DESC -> requestId DESC`)으로 보류하여
   * 단조 비감소(`next[req] >= prior[req]`) 및 `detail.qty` 이하 불변식을 만족하는 `apBuyFills` 커서를 반환한다(`#489`).
   */
  private computeLifoHeldApBuyFills(params: {
    priorApBuyFills: Readonly<Record<string, number>>;
    apBuyDetails: ReturnType<Store['computeSymbolOrderFillSnapshot']>['apBuyDetails'];
    unclampedManagedQty: number;
    effectiveNextManagedQty: number;
    deltaNewBuy: number;
  }): { nextApBuyFills: Record<string, number>; shortfallHeldQty: number } {
    const shortfall = Math.min(
      Math.max(0, Math.trunc(params.deltaNewBuy)),
      Math.max(0, Math.trunc(params.unclampedManagedQty) - Math.trunc(params.effectiveNextManagedQty)),
    );
    const nextApBuyFills: Record<string, number> = {};
    for (const [reqId, rawVal] of Object.entries(params.priorApBuyFills)) {
      const val = Number(rawVal);
      if (Number.isFinite(val) && val > 0) {
        nextApBuyFills[reqId] = Math.trunc(val);
      }
    }

    const incCandidates: Array<{
      reqId: string;
      prior: number;
      delta: number;
      detailQty: number;
      date: string;
      claimRowId: number;
    }> = [];
    for (const [reqId, detail] of Object.entries(params.apBuyDetails)) {
      const prior = nextApBuyFills[reqId] ?? 0;
      const detailQty = Math.max(0, Math.trunc(detail.qty));
      const delta = Math.max(0, detailQty - prior);
      if (delta > 0) {
        incCandidates.push({
          reqId,
          prior,
          delta,
          detailQty,
          date: detail.date,
          claimRowId: detail.claimRowId ?? 0,
        });
      }
    }

    // 최신 주문 우선(LIFO): date DESC -> claimRowId DESC -> requestId DESC
    incCandidates.sort((a, b) => {
      const dateCmp = b.date.localeCompare(a.date);
      if (dateCmp !== 0) return dateCmp;
      if (b.claimRowId !== a.claimRowId) return b.claimRowId - a.claimRowId;
      return b.reqId.localeCompare(a.reqId);
    });

    let remainingHold = shortfall;
    for (const item of incCandidates) {
      const hold = remainingHold > 0 ? Math.min(item.delta, remainingHold) : 0;
      remainingHold -= hold;
      const nextCursor = Math.min(item.detailQty, Math.max(item.prior, item.prior + item.delta - hold));
      if (nextCursor > 0) {
        nextApBuyFills[item.reqId] = nextCursor;
      } else {
        delete nextApBuyFills[item.reqId];
      }
    }

    return { nextApBuyFills, shortfallHeldQty: shortfall };
  }

  /**
   * 현재 스냅샷의 `sellFills`를 기준으로 하되, 직전 `tracking.sellFills`에만 존재하던 과거·외부 매도 키가
   * 조회 창 이동으로 유실되지 않도록 동일 주문 중복 없이 단조 병합한다(`#489`).
   */
  private mergeMonotonicSellFills(
    sellDetails: ReturnType<Store['computeSymbolOrderFillSnapshot']>['sellDetails'],
    currentSellFills: Readonly<Record<string, number>>,
    priorSellFills: Readonly<Record<string, number>>,
  ): Record<string, number> {
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const coveredComposites = new Set<string>();
    const coveredReqs = new Set<string>();
    const coveredDateBrokers = new Set<string>();
    for (const [k, d] of Object.entries(sellDetails)) {
      if (k.startsWith('r:')) {
        coveredReqs.add(k.slice(2));
      }
      if (d.orgNo !== null && d.brokerIdNorm !== null) {
        coveredComposites.add(`${d.date}:${d.orgNo}:${d.brokerIdNorm}`);
      }
      if (d.brokerIdNorm !== null) {
        coveredDateBrokers.add(`${d.date}:${d.brokerIdNorm}`);
      }
    }

    const merged: Record<string, number> = {};
    for (const [k, v] of Object.entries(currentSellFills)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        merged[k] = Math.trunc(v);
      }
    }
    for (const [rawKey, rawVal] of Object.entries(priorSellFills)) {
      const val = Math.trunc(Number(rawVal));
      if (!Number.isFinite(val) || val <= 0) continue;
      if (merged[rawKey] !== undefined) {
        merged[rawKey] = Math.max(merged[rawKey]!, val);
        continue;
      }
      if (rawKey.startsWith('r:') || rawKey.startsWith('req:')) {
        const reqId = rawKey.startsWith('r:') ? rawKey.slice(2) : rawKey.slice(4);
        if (coveredReqs.has(reqId)) {
          const canonKey = `r:${reqId}`;
          merged[canonKey] = Math.max(merged[canonKey] ?? 0, val);
          continue;
        }
      } else if (rawKey.startsWith('brk:')) {
        const parts = rawKey.slice(4).split('::');
        if (parts.length === 3) {
          const comp = `${parts[0]}:${normId(parts[1]!)}:${normId(parts[2]!)}`;
          if (coveredComposites.has(comp)) continue;
        }
      } else if (rawKey.startsWith('b:')) {
        const parts = rawKey.split(':');
        if (parts.length === 4) {
          const comp = `${parts[1]}:${normId(parts[2]!)}:${normId(parts[3]!)}`;
          if (coveredComposites.has(comp)) continue;
        } else if (parts.length === 3) {
          const dbk = `${parts[1]}:${normId(parts[2]!)}`;
          if (coveredDateBrokers.has(dbk)) continue;
        }
      }
      merged[rawKey] = val;
    }
    return merged;
  }

  /**
   * `resolveIncrementalFillMapDeltas`와 동일한 키 정규화(`r:`, `req:`, `b:날짜:조직:번호`, `brk:날짜::조직::번호`, 레거시 `b:날짜:번호`)로
   * `sellDetails`와 `tracking.sellFills`의 중복 없는 최대치 합집합을 산출하고,
   * `earliestBuyDate` 이후(동일일 포함) 매도 및 날짜 미식별 키를 Fail-Closed로 전액 합산한다(`#489 Guard iv`).
   */
  private computeNormalizedSellUnionSinceDate(params: {
    code: string;
    earliestBuyDate: string;
    sellDetails: ReturnType<Store['computeSymbolOrderFillSnapshot']>['sellDetails'];
    trackingSellFills: Readonly<Record<string, number>>;
    localByReq: ReadonlyMap<string, PaperOrder>;
  }): number {
    const { code, earliestBuyDate, sellDetails, trackingSellFills, localByReq } = params;
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const reqByComposite = new Map<string, string>();
    const unorgReqByDateBroker = new Map<string, string | null>();

    for (const o of localByReq.values()) {
      if (o.code !== code || o.side !== 'sell' || !o.brokerId || o.brokerId.trim().length === 0) {
        continue;
      }
      const brkNorm = normId(o.brokerId);
      const orgNorm = o.organization && o.organization.trim().length > 0 ? normId(o.organization) : null;
      if (orgNorm !== null) {
        const comp = `${o.tradeDate}:${orgNorm}:${brkNorm}`;
        if (!reqByComposite.has(comp)) {
          reqByComposite.set(comp, o.requestId);
        }
      } else {
        const fb = `${o.tradeDate}:${brkNorm}`;
        unorgReqByDateBroker.set(fb, unorgReqByDateBroker.has(fb) ? null : o.requestId);
      }
    }
    for (const [k, d] of Object.entries(sellDetails)) {
      if (k.startsWith('r:') && d.orgNo !== null && d.brokerIdNorm !== null) {
        const comp = `${d.date}:${d.orgNo}:${d.brokerIdNorm}`;
        if (!reqByComposite.has(comp)) {
          reqByComposite.set(comp, k.slice(2));
        }
      }
    }

    const canonicalSells = new Map<
      string,
      { qty: number; date: string | null; dateBrokerKey: string | null }
    >();
    const upsertCanonical = (
      canonKey: string,
      qty: number,
      date: string | null,
      dateBrokerKey: string | null,
    ) => {
      const prev = canonicalSells.get(canonKey);
      canonicalSells.set(canonKey, {
        qty: Math.max(prev?.qty ?? 0, qty),
        date: prev?.date ?? date,
        dateBrokerKey: prev?.dateBrokerKey ?? dateBrokerKey,
      });
    };

    for (const [key, detail] of Object.entries(sellDetails)) {
      const validDate = /^\d{8}$/.test(detail.date) ? detail.date : null;
      const dbk = validDate && detail.brokerIdNorm ? `${validDate}:${detail.brokerIdNorm}` : null;
      if (key.startsWith('r:')) {
        upsertCanonical(`req:${key.slice(2)}`, detail.qty, validDate, dbk);
      } else {
        const comp =
          detail.orgNo !== null && detail.brokerIdNorm !== null
            ? `${detail.date}:${detail.orgNo}:${detail.brokerIdNorm}`
            : key;
        const linkedReq = reqByComposite.get(comp);
        upsertCanonical(linkedReq ? `req:${linkedReq}` : `comp:${comp}`, detail.qty, validDate, dbk);
      }
    }

    const legacy3Part = new Map<string, { qty: number; date: string }>();
    for (const [rawKey, rawVal] of Object.entries(trackingSellFills)) {
      const val = Math.trunc(Number(rawVal));
      if (!Number.isFinite(val) || val <= 0) continue;
      if (rawKey.startsWith('r:') || rawKey.startsWith('req:')) {
        const reqId = rawKey.startsWith('r:') ? rawKey.slice(2) : rawKey.slice(4);
        const detail = sellDetails[`r:${reqId}`];
        const localOrd = localByReq.get(reqId);
        const rawDate = detail?.date ?? localOrd?.tradeDate ?? null;
        const validDate = rawDate && /^\d{8}$/.test(rawDate) ? rawDate : null;
        const brkNorm =
          detail?.brokerIdNorm ??
          (localOrd?.brokerId && localOrd.brokerId.trim().length > 0
            ? normId(localOrd.brokerId)
            : null);
        const dbk = validDate && brkNorm ? `${validDate}:${brkNorm}` : null;
        upsertCanonical(`req:${reqId}`, val, validDate, dbk);
      } else if (rawKey.startsWith('brk:')) {
        const parts = rawKey.slice(4).split('::');
        if (parts.length === 3 && /^\d{8}$/.test(parts[0]!)) {
          const date = parts[0]!;
          const orgNorm = normId(parts[1]!);
          const brkNorm = normId(parts[2]!);
          const comp = `${date}:${orgNorm}:${brkNorm}`;
          const linkedReq =
            reqByComposite.get(comp) ??
            (orgNorm === '' ? (unorgReqByDateBroker.get(`${date}:${brkNorm}`) ?? undefined) : undefined);
          upsertCanonical(linkedReq ? `req:${linkedReq}` : `comp:${comp}`, val, date, `${date}:${brkNorm}`);
        } else {
          upsertCanonical(`unknown:${rawKey}`, val, null, null);
        }
      } else if (rawKey.startsWith('b:')) {
        const parts = rawKey.split(':');
        if (parts.length === 4 && /^\d{8}$/.test(parts[1]!)) {
          const date = parts[1]!;
          const orgNorm = normId(parts[2]!);
          const brkNorm = normId(parts[3]!);
          const comp = `${date}:${orgNorm}:${brkNorm}`;
          const linkedReq =
            reqByComposite.get(comp) ??
            (orgNorm === '' ? (unorgReqByDateBroker.get(`${date}:${brkNorm}`) ?? undefined) : undefined);
          upsertCanonical(linkedReq ? `req:${linkedReq}` : `comp:${comp}`, val, date, `${date}:${brkNorm}`);
        } else if (parts.length === 3 && /^\d{8}$/.test(parts[1]!)) {
          const date = parts[1]!;
          const brkNorm = normId(parts[2]!);
          const lk = `${date}:${brkNorm}`;
          legacy3Part.set(lk, { qty: (legacy3Part.get(lk)?.qty ?? 0) + val, date });
        } else {
          upsertCanonical(`unknown:${rawKey}`, val, null, null);
        }
      } else {
        // 날짜 미식별 키는 Fail-Closed로 전액 차감
        upsertCanonical(`unknown:${rawKey}`, val, null, null);
      }
    }

    if (legacy3Part.size > 0) {
      const coveredByDateBroker = new Map<string, number>();
      for (const entry of canonicalSells.values()) {
        if (entry.dateBrokerKey) {
          coveredByDateBroker.set(
            entry.dateBrokerKey,
            (coveredByDateBroker.get(entry.dateBrokerKey) ?? 0) + entry.qty,
          );
        }
      }
      for (const [lk, leg] of legacy3Part.entries()) {
        const uncovered = Math.max(0, leg.qty - (coveredByDateBroker.get(lk) ?? 0));
        if (uncovered > 0) {
          upsertCanonical(`legacy:${lk}`, uncovered, leg.date, lk);
        }
      }
    }

    let allSellsSinceEarliestBuy = 0;
    for (const entry of canonicalSells.values()) {
      if (entry.date === null || entry.date >= earliestBuyDate) {
        allSellsSinceEarliestBuy += entry.qty;
      }
    }
    return allSellsSinceEarliestBuy;
  }

  /**
   * 기존 Read-Skew로 고착된 활성 관리 포지션(`baseManagedQty > 0`)에 대해
   * 5중+α 안전 가드(이력 무결성 · 조회 공백 0일 · 미해결/손상 주문 0건 · 매도 합집합 전액 차감 ·
   * 브로커 실보유/probation 상한 · 매도 Read-Skew 보류 · 하향 재앵커링 우회 차단)를 전수 통과할 때만
   * 입증 가능한 최소 자율 관리 수량 하한(`provenMinAutopilotQty`)을 반환한다(`#489`, 무DDL).
   */
  private computeProvenMinAutopilotFloorQty(params: {
    account: string;
    code: string;
    safeHeldQty: number;
    maxAutopilotClaimableQty: number;
    baseManagedQty: number;
    priorAccountQty?: number;
    deltaNewBuy: number;
    effectivePriorSellFills: Readonly<Record<string, number>>;
    brokerOrders?: readonly BrokerOrder[];
    rangeMeta?: AutopilotRangeReconcileMeta;
    fillSnap: ReturnType<Store['computeSymbolOrderFillSnapshot']>;
  }): number | null {
    const {
      account,
      code,
      safeHeldQty,
      maxAutopilotClaimableQty,
      baseManagedQty,
      priorAccountQty,
      deltaNewBuy,
      effectivePriorSellFills,
      brokerOrders,
      rangeMeta,
      fillSnap,
    } = params;
    const safeBaseManaged = Math.max(0, Math.floor(baseManagedQty));
    // (a) 필수 입력 검증
    if (safeBaseManaged <= 0 || brokerOrders === undefined || rangeMeta === undefined) {
      return null;
    }
    // (b) Guard i: 이력 무결성
    if (rangeMeta.rangeQueryFailed || rangeMeta.hasInconsistentHistoricalRows) {
      return null;
    }
    // (d) Guard iii 전반부: 브로커 손상 행 및 활성 원장 미해결(unknown/sending) 주문 전수 차단
    if (brokerOrders.some((o) => o.quantityInconsistent === true)) {
      return null;
    }
    if (this.paperOrders().some((o) => o.status === 'unknown' || o.status === 'sending')) {
      return null;
    }

    const closureRow = this.db
      .prepare(
        'SELECT closed_after_claim_rowid, closed_at FROM autopilot_position_closures WHERE account=? AND code=?',
      )
      .get(account, code) as { closed_after_claim_rowid?: unknown; closed_at?: unknown } | undefined;
    const minRowId = Number(closureRow?.closed_after_claim_rowid ?? 0);
    const closedAtIso =
      typeof closureRow?.closed_at === 'string' && closureRow.closed_at.length > 0
        ? closureRow.closed_at
        : null;

    const unsealedBuyClaims = this.db
      .prepare(
        "SELECT rowid, request_id, day, status, created_at FROM autopilot_claims WHERE account=? AND code=? AND side='buy' AND status!='rejected' AND rowid>? ORDER BY rowid",
      )
      .all(account, code, minRowId) as Array<{
      rowid?: unknown;
      request_id: string;
      day: string;
      status: string;
      created_at: string;
    }>;
    if (unsealedBuyClaims.length === 0 || fillSnap.unsealedBuyFilledTotal <= 0) {
      return null;
    }

    const localByReq = new Map<string, PaperOrder>();
    for (const o of this.paperOrdersAll()) {
      localByReq.set(o.requestId, o);
    }

    // (d) Guard iii 후반부: 해당 종목 미봉인 매수 claim의 sending/unknown·로컬주문 부재·비자율 출처 차단
    for (const claim of unsealedBuyClaims) {
      if (claim.status === 'sending' || claim.status === 'unknown') {
        return null;
      }
      const localOrder = localByReq.get(String(claim.request_id));
      if (!localOrder) {
        return null;
      }
      if (localOrder.status === 'sending' || localOrder.status === 'unknown') {
        return null;
      }
      if (
        localOrder.strategy !== undefined ||
        (localOrder.signalSource !== undefined && localOrder.signalSource !== 'autopilot')
      ) {
        return null;
      }
    }

    // (c) Guard ii: 조회 공백 0일 검증
    const earliestBuyDate = fillSnap.earliestBuyDate;
    if (
      earliestBuyDate === null ||
      !/^\d{8}$/.test(earliestBuyDate) ||
      earliestBuyDate < rangeMeta.coveredFromCompact
    ) {
      return null;
    }

    // (g) 매도 Read-Skew 보류: 비종결(open/partial) 매도 주문 존재 또는 잔고 감소 != 주문조회 신규 매도 체결 합 시 보류
    for (const o of localByReq.values()) {
      if (o.code !== code || o.side !== 'sell' || o.notSent) continue;
      if (
        !['filled', 'cancelled', 'rejected'].includes(o.status) ||
        (o.remaining > 0 && o.status !== 'cancelled' && o.status !== 'rejected')
      ) {
        return null;
      }
    }
    for (const bo of brokerOrders) {
      if (bo.code !== code || bo.side !== 'sell') continue;
      if (!bo.cancelled && (bo.remaining > 0 || bo.filled < bo.qty)) {
        return null;
      }
    }

    const owners = this.symbolPositionOwners(account, code);
    const pos = this.autopilotPosition(account, code);
    const ownerCursor = this.positionOwnerSyncCursor(account, code);
    const priorHeldQty = owners.hasRows
      ? owners.total
      : Math.max(0, Math.floor(priorAccountQty ?? pos?.qty ?? safeHeldQty));

    const baseSellForSkew: Record<string, number> = {};
    for (const [k, v] of Object.entries(effectivePriorSellFills)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        baseSellForSkew[k] = Math.trunc(v);
      }
    }
    if (ownerCursor !== null) {
      for (const [k, v] of Object.entries(ownerCursor.sellFills)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          baseSellForSkew[k] = Math.max(baseSellForSkew[k] ?? 0, Math.trunc(v));
        }
      }
    }
    const incBuyForSkew =
      ownerCursor !== null
        ? this.resolveIncrementalFillMapDeltas(fillSnap.buyDetails, ownerCursor.buyFills).reduce(
            (sum, d) => sum + d.delta,
            0,
          )
        : deltaNewBuy;
    const incSellForSkew = this.resolveIncrementalFillMapDeltas(
      fillSnap.sellDetails,
      baseSellForSkew,
    ).reduce((sum, d) => sum + d.delta, 0);
    const effectiveBalanceDecrease = Math.max(0, priorHeldQty + incBuyForSkew - safeHeldQty);
    if (effectiveBalanceDecrease !== incSellForSkew) {
      return null;
    }

    // (h) 하향 재앵커링 우회 차단: earliestBuyDate 이후(현재 미봉인 생애주기 내) afterManagedQty < beforeManagedQty 이력 존재 시 차단
    const isoToKstCompact = (iso?: string | null): string | null => {
      if (!iso) return null;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return null;
      return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
    };
    const reanchorAudits = this.paperAudit(`owner-reanchor:${account}:${code}`);
    for (const audit of reanchorAudits) {
      if (audit.action !== 'owner-reanchor' || !audit.ownerReanchor) continue;
      if (audit.ownerReanchor.afterManagedQty >= audit.ownerReanchor.beforeManagedQty) {
        continue;
      }
      const auditIso = audit.evidence?.observedAt ?? audit.at;
      if (closedAtIso !== null) {
        const auditMs = Date.parse(auditIso);
        const closedMs = Date.parse(closedAtIso);
        if (Number.isFinite(auditMs) && Number.isFinite(closedMs) && auditMs <= closedMs) {
          continue;
        }
      }
      const auditDateCompact =
        audit.evidence?.tradeDate && /^\d{8}$/.test(audit.evidence.tradeDate)
          ? audit.evidence.tradeDate
          : isoToKstCompact(auditIso);
      if (auditDateCompact === null || auditDateCompact >= earliestBuyDate) {
        return null;
      }
    }

    // (e) Guard iv: 정규화 매도 합집합 전액 차감
    const allSellsSinceEarliestBuy = this.computeNormalizedSellUnionSinceDate({
      code,
      earliestBuyDate,
      sellDetails: fillSnap.sellDetails,
      trackingSellFills: effectivePriorSellFills,
      localByReq,
    });
    const netAp = Math.max(0, fillSnap.unsealedBuyFilledTotal - allSellsSinceEarliestBuy);

    // (f) Guard v: 브로커 실보유 및 probation 상한
    return Math.min(maxAutopilotClaimableQty, netAp);
  }

  /**
   * 비가동(`reconcileDisarmedAutopilotPositions`) 및 가동(`syncPositionsFromConnection`) 양쪽 경로가 공유하는
   * 단일 Store 자율 관리 수량·워터마크 대조 헬퍼(`#489`).
   * - `probation` 비침범 상한(`maxAutopilotClaimableQty = max(0, heldQty - probationQty)`) 적용
   * - 당해 회차 신규 매수 Read-Skew 발생 시 결정론적 LIFO 워터마크 보류(`nextApBuyFills`)
   * - `survivingManagedQty <= 0` 봉인 판정 이전에 5중+α 안전 가드 기반 무DDL 멱등 하한 복구 적용
   */
  resolveAutopilotManagedReconcile(params: {
    account: string;
    code: string;
    heldQty: number;
    probationQty?: number;
    priorAccountQty?: number;
    baseManagedQty: number;
    priorSellFills?: Readonly<Record<string, number>>;
    priorApBuyFills?: Readonly<Record<string, number>>;
    legacyPriorUpdatedAt?: string;
    todayCompact?: string;
    brokerOrders?: readonly BrokerOrder[];
    rangeMeta?: AutopilotRangeReconcileMeta;
    fillSnap?: ReturnType<Store['computeSymbolOrderFillSnapshot']>;
  }): {
    nextManagedQty: number;
    cappedComputedQty: number;
    unclampedManagedQty: number;
    maxAutopilotClaimableQty: number;
    provenMinAutopilotQty: number | null;
    floorRecovered: boolean;
    hasNewApBuy: boolean;
    deltaNewBuy: number;
    shortfallHeldQty: number;
    nextApBuyFills: Record<string, number>;
    nextSellFills: Record<string, number>;
  } {
    const safeHeldQty = Math.max(0, Math.floor(params.heldQty));
    const probationQty =
      params.probationQty !== undefined
        ? Math.max(0, Math.floor(params.probationQty))
        : this.positionOwnerQty(params.account, params.code, 'probation');
    const maxAutopilotClaimableQty = Math.max(0, safeHeldQty - probationQty);
    const fillSnap =
      params.fillSnap ??
      this.computeSymbolOrderFillSnapshot(params.account, params.code, params.brokerOrders);

    const legacyBaseline =
      params.priorSellFills === undefined &&
      params.priorApBuyFills === undefined &&
      params.legacyPriorUpdatedAt !== undefined
        ? this.resolveLegacyMigrationBaseline(
            params.account,
            params.code,
            params.legacyPriorUpdatedAt,
            fillSnap,
          )
        : null;
    const effectivePriorSellFills = params.priorSellFills ?? legacyBaseline?.sellFills ?? {};
    const effectivePriorApBuyFills = params.priorApBuyFills ?? legacyBaseline?.apBuyFills ?? {};

    const {
      nextManagedQty: computedManagedQty,
      unclampedManagedQty,
      hasNewApBuy,
      deltaNewBuy,
    } = this.computeNextAutopilotManagedQty({
      heldQty: safeHeldQty,
      priorAccountQty: params.priorAccountQty,
      baseManagedQty: params.baseManagedQty,
      priorSellFills: effectivePriorSellFills,
      priorApBuyFills: effectivePriorApBuyFills,
      account: params.account,
      code: params.code,
      todayCompact: params.todayCompact ?? params.rangeMeta?.todayCompact,
      fillSnap,
    });

    const effectiveNextManagedQty = Math.min(unclampedManagedQty, maxAutopilotClaimableQty);
    const cappedComputedQty = Math.min(computedManagedQty, maxAutopilotClaimableQty);

    const { nextApBuyFills, shortfallHeldQty } = this.computeLifoHeldApBuyFills({
      priorApBuyFills: effectivePriorApBuyFills,
      apBuyDetails: fillSnap.apBuyDetails,
      unclampedManagedQty,
      effectiveNextManagedQty,
      deltaNewBuy,
    });

    const provenMinAutopilotQty = this.computeProvenMinAutopilotFloorQty({
      account: params.account,
      code: params.code,
      safeHeldQty,
      maxAutopilotClaimableQty,
      baseManagedQty: params.baseManagedQty,
      priorAccountQty: params.priorAccountQty,
      deltaNewBuy,
      effectivePriorSellFills,
      brokerOrders: params.brokerOrders,
      rangeMeta: params.rangeMeta,
      fillSnap,
    });

    const nextManagedQty =
      provenMinAutopilotQty !== null
        ? Math.max(cappedComputedQty, provenMinAutopilotQty)
        : cappedComputedQty;
    const floorRecovered = nextManagedQty > cappedComputedQty;
    const nextSellFills = this.mergeMonotonicSellFills(
      fillSnap.sellDetails,
      fillSnap.sellFills,
      effectivePriorSellFills,
    );

    return {
      nextManagedQty,
      cappedComputedQty,
      unclampedManagedQty,
      maxAutopilotClaimableQty,
      provenMinAutopilotQty,
      floorRecovered,
      hasNewApBuy,
      deltaNewBuy,
      shortfallHeldQty,
      nextApBuyFills,
      nextSellFills,
    };
  }
  /**
   * 개별 포지션의 마지막 검증 완료 체결 대조일(`YYYYMMDD`, KST)을 반환한다.
   * `tracking` 행이 있으면 오직 검증된 대조 시점에만 갱신되는 `tracking.updatedAt`을 기준으로 삼는다.
   */
  lastVerifiedPositionObsDateCompact(
    pos: Pick<PaperAutopilotPositionState, 'updatedAt' | 'entryDay'>,
    tracking: { updatedAt: string } | null,
  ): string | null {
    const isoToKstCompact = (iso?: string | null): string | null => {
      if (!iso) return null;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return null;
      return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
    };
    if (tracking) {
      return isoToKstCompact(tracking.updatedAt);
    }
    const posComp = isoToKstCompact(pos.updatedAt);
    const entryComp = pos.entryDay.replaceAll('-', '');
    if (posComp && /^\d{8}$/.test(entryComp)) {
      return posComp < entryComp ? posComp : entryComp;
    }
    return posComp ?? (/^\d{8}$/.test(entryComp) ? entryComp : null);
  }
  /**
   * 이월·유지 중인 관리 포지션 및 손상 범위 조회로 동결된 추적 행(`autopilot_position_tracking`)의
   * 가장 이른 직전 관측일(`earliestRawCompact`)과 최대 조회 창(`maxLookbackDays`) 클램프 시작일(`queryFromCompact`)을 반환한다.
   * - `Q3-b` 관찰 창 한계: `tracking` 행이 존재하는 포지션은 `lastVerifiedPositionObsDateCompact`에 의해 최초 진입일(`entryDay`)이 아닌
   *   마지막 검증 완료 대조일(`tracking.updatedAt`)을 기준으로 `queryFromCompact`가 전진하며, 최대 `maxLookbackDays`(기본 14일)로 클램프된다.
   *   따라서 당일 고착 후 익일 장전(`08:40`) 대조처럼 `coveredFromCompact <= earliestBuyDate`가 유지되는 구간에서만 무DDL 하한 복구(`Guard ii`)가
   *   작동하며, `tracking.updatedAt`이 진입일 이후 거래일로 전진했거나 14일 초과 장기 보유 포지션은 조회 공백 Fail-Closed 원칙에 따라 자동 복구 비대상이다.
   */
  earliestManagedObservationPlan(
    account: string,
    todayCompact: string,
    maxLookbackDays = 14,
  ): { earliestRawCompact: string | null; queryFromCompact: string | null } {
    if (!/^\d{8}$/.test(todayCompact)) {
      return { earliestRawCompact: null, queryFromCompact: null };
    }
    const isoToKstCompact = (iso?: string | null): string | null => {
      if (!iso) return null;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return null;
      return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
    };
    const candidates: string[] = [];
    const consider = (cand: string | null) => {
      if (cand && /^\d{8}$/.test(cand) && cand < todayCompact) {
        candidates.push(cand);
      }
    };

    for (const pos of this.autopilotPositions(account)) {
      const tracking = this.autopilotPositionTracking(account, pos.code);
      if (!pos.managedByAutopilot && !(tracking && tracking.managedQty > 0)) continue;
      consider(this.lastVerifiedPositionObsDateCompact(pos, tracking));
    }

    const rawTrackingRows = this.db
      .prepare('SELECT managed_qty, updated_at FROM autopilot_position_tracking WHERE account=?')
      .all(account) as Array<{ managed_qty?: unknown; updated_at?: unknown }>;
    for (const tr of rawTrackingRows) {
      if (Number(tr.managed_qty ?? 0) > 0 && typeof tr.updated_at === 'string') {
        consider(isoToKstCompact(tr.updated_at));
      }
    }

    if (candidates.length === 0) {
      return { earliestRawCompact: null, queryFromCompact: null };
    }
    candidates.sort();
    const earliest = candidates[0]!;
    const todayUtcMs = Date.parse(
      `${todayCompact.slice(0, 4)}-${todayCompact.slice(4, 6)}-${todayCompact.slice(6, 8)}T00:00:00Z`,
    );
    const minAllowedCompact = new Date(todayUtcMs - Math.max(1, maxLookbackDays) * 86_400_000)
      .toISOString()
      .slice(0, 10)
      .replaceAll('-', '');
    return {
      earliestRawCompact: earliest,
      queryFromCompact: earliest < minAllowedCompact ? minAllowedCompact : earliest,
    };
  }
  earliestManagedObservationDateCompact(
    account: string,
    todayCompact: string,
    maxLookbackDays = 14,
  ): string | null {
    return this.earliestManagedObservationPlan(account, todayCompact, maxLookbackDays).queryFromCompact;
  }
  /**
   * 마지막 전량 청산 이후 현재까지 열린 자율 모의매매 신규 진입(`side='buy'`, `status != 'rejected'`) 이력이 있는지 확인한다.
   */
  hasAutopilotEntryForSymbol(account: string, code: string, sinceIso?: string | null): boolean {
    const closureRow = this.db
      .prepare('SELECT closed_after_claim_rowid FROM autopilot_position_closures WHERE account=? AND code=?')
      .get(account, code) as { closed_after_claim_rowid?: unknown } | undefined;
    const minRowId = Number(closureRow?.closed_after_claim_rowid ?? 0);
    if (sinceIso) {
      return Boolean(
        this.db
          .prepare(
            "SELECT 1 FROM autopilot_claims WHERE account=? AND code=? AND side='buy' AND status!='rejected' AND rowid>? AND created_at>=? LIMIT 1",
          )
          .get(account, code, minRowId, sinceIso),
      );
    }
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM autopilot_claims WHERE account=? AND code=? AND side='buy' AND status!='rejected' AND rowid>? LIMIT 1",
        )
        .get(account, code, minRowId),
    );
  }
  autopilotDayClaimedRequestIds(account: string, day: string): string[] {
    return this.db
      .prepare('SELECT request_id FROM autopilot_claims WHERE account=? AND day=? ORDER BY rowid')
      .all(account, day)
      .map((r) => String(r.request_id));
  }
  autopilotClaimsByRequestId(
    account: string,
  ): Map<string, { reservedAmount: number; status: string; code: string; side: string }> {
    const rows = this.db
      .prepare('SELECT request_id, reserved_amount, status, code, side FROM autopilot_claims WHERE account=?')
      .all(account);
    const out = new Map<string, { reservedAmount: number; status: string; code: string; side: string }>();
    for (const row of rows) {
      out.set(String(row.request_id), {
        reservedAmount: Number(row.reserved_amount),
        status: String(row.status),
        code: String(row.code),
        side: String(row.side),
      });
    }
    return out;
  }
  checkAutopilotOrderGuard(
    account: string,
    day: string,
    code: string,
    intent: PaperAutopilotOrderIntent,
    nowMs: number,
  ):
    | { ok: true }
    | {
        ok: false;
        reasonCode: 'RATE_LIMIT_COOLDOWN' | 'DAILY_ATTEMPT_CAP' | 'MAX_REJECTS_REACHED' | 'REJECT_COOLDOWN';
        reason: string;
      } {
    const quotaRow = this.db
      .prepare('SELECT attempt_count, rate_limit_until_ms FROM autopilot_daily_quota WHERE account=? AND day=?')
      .get(account, day);
    if (quotaRow) {
      const rateLimitUntil = Number(quotaRow.rate_limit_until_ms ?? 0);
      if (nowMs < rateLimitUntil) {
        const remainSec = Math.max(1, Math.ceil((rateLimitUntil - nowMs) / 1_000));
        return {
          ok: false,
          reasonCode: 'RATE_LIMIT_COOLDOWN',
          reason: `KIS 호출 제한 공용 쿨다운(${remainSec}초 남음) 동안 자율 재발주를 보류합니다.`,
        };
      }
    }
    if (intent === 'protective_exit') {
      const protRow = this.db
        .prepare('SELECT attempt_count FROM autopilot_protective_quota WHERE account=? AND day=?')
        .get(account, day);
      const protAttempts = protRow ? Number(protRow.attempt_count ?? 0) : 0;
      if (protAttempts >= AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP) {
        return {
          ok: false,
          reasonCode: 'DAILY_ATTEMPT_CAP',
          reason: `당일 보호청산 발주 시도 상한(${AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP}회)에 도달하여 원장 보호를 위해 추가 발주를 차단합니다.`,
        };
      }
    } else if (quotaRow) {
      const attempts = Number(quotaRow.attempt_count ?? 0);
      if (attempts >= AUTOPILOT_DAILY_ATTEMPT_CAP) {
        return {
          ok: false,
          reasonCode: 'DAILY_ATTEMPT_CAP',
          reason: `당일 자율 발주 시도 상한(${AUTOPILOT_DAILY_ATTEMPT_CAP}회)에 도달하여 원장 보호를 위해 추가 발주를 차단합니다.`,
        };
      }
    }
    const rejectRow = this.db
      .prepare(
        'SELECT reject_count, cooldown_until_ms FROM autopilot_reject_guard WHERE account=? AND day=? AND code=? AND intent=?',
      )
      .get(account, day, code, intent);
    if (rejectRow) {
      const rejectCount = Number(rejectRow.reject_count ?? 0);
      const cooldownUntil = Number(rejectRow.cooldown_until_ms ?? 0);
      if (rejectCount >= AUTOPILOT_MAX_REJECTS_PER_INTENT) {
        return {
          ok: false,
          reasonCode: 'MAX_REJECTS_REACHED',
          reason: `당일 동일 종목·의도(${code}/${intent}) 거부 상한(${AUTOPILOT_MAX_REJECTS_PER_INTENT}회) 도달로 자동 재발주를 차단했습니다.`,
        };
      }
      if (nowMs < cooldownUntil) {
        const remainSec = Math.max(1, Math.ceil((cooldownUntil - nowMs) / 1_000));
        return {
          ok: false,
          reasonCode: 'REJECT_COOLDOWN',
          reason:
            rejectCount > 0
              ? `직전 주문 거부 백오프 쿨다운(${remainSec}초 남음 · 누적 ${rejectCount}회) 동안 자동 재발주를 보류합니다.`
              : `직전 미전송 중단 재시도 백오프(${remainSec}초 남음) 동안 자동 재발주를 보류합니다.`,
        };
      }
    }
    return { ok: true };
  }
  incrementAutopilotDailyAttempt(
    account: string,
    day: string,
    nowIso: string,
    intent: PaperAutopilotOrderIntent = 'entry',
  ): number {
    // savePaper('sending')의 BEGIN IMMEDIATE 트랜잭션 내부에서 호출된다.
    if (intent === 'protective_exit') {
      const existingProt = this.db
        .prepare('SELECT attempt_count FROM autopilot_protective_quota WHERE account=? AND day=?')
        .get(account, day);
      const prevProt = existingProt ? Number(existingProt.attempt_count) : 0;
      if (prevProt >= AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP) {
        throw new Error(`당일 보호청산 발주 시도 상한(${AUTOPILOT_PROTECTIVE_EXIT_DAILY_CAP}회)에 도달했습니다.`);
      }
      const nextProt = prevProt + 1;
      this.db
        .prepare(
          `INSERT INTO autopilot_protective_quota (account, day, attempt_count, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(account, day) DO UPDATE SET attempt_count=excluded.attempt_count, updated_at=excluded.updated_at`,
        )
        .run(account, day, nextProt, nowIso);
      return nextProt;
    }
    const existing = this.db
      .prepare('SELECT attempt_count FROM autopilot_daily_quota WHERE account=? AND day=?')
      .get(account, day);
    const prev = existing ? Number(existing.attempt_count) : 0;
    if (prev >= AUTOPILOT_DAILY_ATTEMPT_CAP) {
      throw new Error(`당일 자율 발주 시도 상한(${AUTOPILOT_DAILY_ATTEMPT_CAP}회)에 도달했습니다.`);
    }
    const next = prev + 1;
    this.db
      .prepare(
        `INSERT INTO autopilot_daily_quota (account, day, attempt_count, rate_limit_until_ms, updated_at)
         VALUES (?, ?, ?, 0, ?)
         ON CONFLICT(account, day) DO UPDATE SET attempt_count=excluded.attempt_count, updated_at=excluded.updated_at`,
      )
      .run(account, day, next, nowIso);
    return next;
  }
  /**
   * 계좌·거래일별 일반 또는 보호청산(`protective_exit`) 일일 발주 시도 누적 횟수를 반환한다.
   */
  autopilotDailyAttemptCount(
    account: string,
    day: string,
    intent: PaperAutopilotOrderIntent = 'entry',
  ): number {
    if (intent === 'protective_exit') {
      const prot = this.db
        .prepare('SELECT attempt_count FROM autopilot_protective_quota WHERE account=? AND day=?')
        .get(account, day);
      return prot ? Number(prot.attempt_count ?? 0) : 0;
    }
    const row = this.db
      .prepare('SELECT attempt_count FROM autopilot_daily_quota WHERE account=? AND day=?')
      .get(account, day);
    return row ? Number(row.attempt_count ?? 0) : 0;
  }
  /**
   * 명백한 pre-send(`KisNotSent`) 미전송 중단 시 동일 SQLite 트랜잭션 안에서
   * `requestId`당 최대 1회만 해당 버킷(`autopilot_daily_quota` 또는 `autopilot_protective_quota`)의
   * `attempt_count = MAX(0, attempt_count - 1)` 보상 감소를 수행한다.
   */
  refundAutopilotDailyAttemptInTx(params: {
    requestId: string;
    account: string;
    day: string;
    intent: PaperAutopilotOrderIntent;
    nowIso: string;
  }): boolean {
    const guard = this.db
      .prepare(
        `INSERT OR IGNORE INTO autopilot_quota_refunds (request_id, account, day, intent, refunded_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(params.requestId, params.account, params.day, params.intent, params.nowIso);
    if (guard.changes !== 1) {
      return false;
    }
    if (params.intent === 'protective_exit') {
      this.db
        .prepare(
          `UPDATE autopilot_protective_quota
           SET attempt_count = MAX(0, attempt_count - 1), updated_at = ?
           WHERE account = ? AND day = ?`,
        )
        .run(params.nowIso, params.account, params.day);
    } else {
      this.db
        .prepare(
          `UPDATE autopilot_daily_quota
           SET attempt_count = MAX(0, attempt_count - 1), updated_at = ?
           WHERE account = ? AND day = ?`,
        )
        .run(params.nowIso, params.account, params.day);
    }
    return true;
  }
  recordAutopilotOrderRejectionInTx(params: {
    account: string;
    day: string;
    code: string;
    intent: PaperAutopilotOrderIntent;
    isRateLimit: boolean;
    reason: string;
    nowMs: number;
  }): { rejectCount: number; cooldownUntilMs: number } {
    const nowIso = new Date(params.nowMs).toISOString();
    const existing = this.db
      .prepare(
        'SELECT reject_count, cooldown_until_ms FROM autopilot_reject_guard WHERE account=? AND day=? AND code=? AND intent=?',
      )
      .get(params.account, params.day, params.code, params.intent);
    const nextCount = (existing ? Number(existing.reject_count) : 0) + 1;
    const backoffIdx = Math.min(nextCount - 1, AUTOPILOT_REJECT_BACKOFF_MS.length - 1);
    const backoffMs = AUTOPILOT_REJECT_BACKOFF_MS[backoffIdx];
    const nextCooldown = Math.max(
      existing ? Number(existing.cooldown_until_ms) : 0,
      params.nowMs + backoffMs,
    );
    this.db
      .prepare(
        `INSERT INTO autopilot_reject_guard
         (account, day, code, intent, reject_count, cooldown_until_ms, last_reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, day, code, intent) DO UPDATE SET
           reject_count=excluded.reject_count,
           cooldown_until_ms=excluded.cooldown_until_ms,
           last_reason=excluded.last_reason,
           updated_at=excluded.updated_at`,
      )
      .run(
        params.account,
        params.day,
        params.code,
        params.intent,
        nextCount,
        nextCooldown,
        params.reason.slice(0, 300),
        nowIso,
      );
    if (params.isRateLimit) {
      this.recordAutopilotRateLimitCooldownInTx(params.account, params.day, params.nowMs, backoffMs);
    }
    return { rejectCount: nextCount, cooldownUntilMs: nextCooldown };
  }
  recordAutopilotOrderRejection(params: {
    account: string;
    day: string;
    code: string;
    intent: PaperAutopilotOrderIntent;
    isRateLimit: boolean;
    reason: string;
    nowMs: number;
  }): { rejectCount: number; cooldownUntilMs: number } {
    if (this.db.isTransaction) {
      return this.recordAutopilotOrderRejectionInTx(params);
    }
    return this.runInImmediateTx(() => this.recordAutopilotOrderRejectionInTx(params));
  }
  recordAutopilotLocalUnsentBackoffInTx(params: {
    account: string;
    day: string;
    code: string;
    intent: PaperAutopilotOrderIntent;
    reason: string;
    nowMs: number;
    backoffMs?: number;
  }): number {
    const nowIso = new Date(params.nowMs).toISOString();
    const durationMs = params.backoffMs ?? AUTOPILOT_LOCAL_UNSENT_BACKOFF_MS;
    const existing = this.db
      .prepare(
        'SELECT reject_count, cooldown_until_ms FROM autopilot_reject_guard WHERE account=? AND day=? AND code=? AND intent=?',
      )
      .get(params.account, params.day, params.code, params.intent);
    const preservedRejectCount = existing ? Number(existing.reject_count) : 0;
    const nextCooldown = Math.max(
      existing ? Number(existing.cooldown_until_ms) : 0,
      params.nowMs + durationMs,
    );
    this.db
      .prepare(
        `INSERT INTO autopilot_reject_guard
         (account, day, code, intent, reject_count, cooldown_until_ms, last_reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account, day, code, intent) DO UPDATE SET
           cooldown_until_ms=excluded.cooldown_until_ms,
           last_reason=excluded.last_reason,
           updated_at=excluded.updated_at`,
      )
      .run(
        params.account,
        params.day,
        params.code,
        params.intent,
        preservedRejectCount,
        nextCooldown,
        params.reason.slice(0, 300),
        nowIso,
      );
    return nextCooldown;
  }
  recordAutopilotRateLimitCooldownInTx(
    account: string,
    day: string,
    nowMs: number,
    durationMs: number = AUTOPILOT_REJECT_BACKOFF_MS[0],
  ) {
    const nowIso = new Date(nowMs).toISOString();
    const existingQuota = this.db
      .prepare('SELECT rate_limit_until_ms FROM autopilot_daily_quota WHERE account=? AND day=?')
      .get(account, day);
    const nextUntil = Math.max(
      existingQuota ? Number(existingQuota.rate_limit_until_ms) : 0,
      nowMs + durationMs,
    );
    this.db
      .prepare(
        `INSERT INTO autopilot_daily_quota (account, day, attempt_count, rate_limit_until_ms, updated_at)
         VALUES (?, ?, 0, ?, ?)
         ON CONFLICT(account, day) DO UPDATE SET rate_limit_until_ms=excluded.rate_limit_until_ms, updated_at=excluded.updated_at`,
      )
      .run(account, day, nextUntil, nowIso);
  }
  recordAutopilotRateLimitCooldown(
    account: string,
    day: string,
    nowMs: number,
    durationMs: number = AUTOPILOT_REJECT_BACKOFF_MS[0],
  ) {
    if (this.db.isTransaction) {
      this.recordAutopilotRateLimitCooldownInTx(account, day, nowMs, durationMs);
      return;
    }
    this.runInImmediateTx(() => {
      this.recordAutopilotRateLimitCooldownInTx(account, day, nowMs, durationMs);
    });
  }
  isAutopilotRateLimitActive(account: string, day: string, nowMs: number): boolean {
    const row = this.db
      .prepare('SELECT rate_limit_until_ms FROM autopilot_daily_quota WHERE account=? AND day=?')
      .get(account, isoDay(day)) as { rate_limit_until_ms?: unknown } | undefined;
    return Boolean(row && Number(row.rate_limit_until_ms ?? 0) > nowMs);
  }
  /**
   * 단일 계좌·거래일(`account_loss_latch` + `morning_stops` + `autopilot_loss_latch`) 기준으로
   * 일일 손실 한도 도달 래치가 잠겨 있는지 통합 판정한다.
   */
  isAccountLossLatched(account: string, day: string): boolean {
    const normalizedDay = isoDay(day);
    const unified = this.db
      .prepare('SELECT locked FROM account_loss_latch WHERE account=? AND day=?')
      .get(account, normalizedDay);
    if (unified && Number(unified.locked) === 1) {
      return true;
    }
    if (this.db.prepare('SELECT 1 FROM morning_stops WHERE account=? AND day=?').get(account, normalizedDay)) {
      return true;
    }
    const ap = this.db
      .prepare('SELECT locked FROM autopilot_loss_latch WHERE account=? AND day=?')
      .get(account, normalizedDay);
    return Boolean(ap && Number(ap.locked) === 1);
  }
  private latchAccountLossInTx(params: {
    account: string;
    day: string;
    source: 'manual' | 'morning' | 'autopilot' | 'strategy';
    baselineEquity?: number;
    observedEquity?: number;
    lossLimit?: number;
    nowIso?: string;
  }): { newlyLocked: boolean } {
    const normalizedDay = isoDay(params.day);
    const nowIso = params.nowIso ?? new Date().toISOString();
    const wasLocked = this.isAccountLossLatched(params.account, normalizedDay);
    this.db
      .prepare(
        `INSERT INTO account_loss_latch
         (account, day, locked, source, baseline_equity, observed_equity, loss_limit, locked_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(account, day) DO UPDATE SET
           locked = 1,
           baseline_equity = COALESCE(account_loss_latch.baseline_equity, excluded.baseline_equity),
           observed_equity = COALESCE(excluded.observed_equity, account_loss_latch.observed_equity),
           loss_limit = COALESCE(excluded.loss_limit, account_loss_latch.loss_limit)`,
      )
      .run(
        params.account,
        normalizedDay,
        params.source,
        params.baselineEquity ?? null,
        params.observedEquity ?? null,
        params.lossLimit ?? null,
        nowIso,
      );
    this.db.prepare('INSERT OR IGNORE INTO morning_stops VALUES (?, ?)').run(params.account, normalizedDay);
    this.db
      .prepare('UPDATE autopilot_loss_latch SET locked=1, updated_at=? WHERE account=? AND day=? AND locked=0')
      .run(nowIso, params.account, normalizedDay);
    return { newlyLocked: !wasLocked };
  }
  /**
   * 수동·장전·자율·전략 어느 경로에서든 일일 손실 한도에 도달하면
   * 단일 계좌·거래일 손실 래치(`account_loss_latch`)를 즉시 영속 잠금하고 타 경로 상태와 동기화한다.
   */
  latchAccountLoss(params: {
    account: string;
    day: string;
    source: 'manual' | 'morning' | 'autopilot' | 'strategy';
    baselineEquity?: number;
    observedEquity?: number;
    lossLimit?: number;
    nowIso?: string;
  }): { newlyLocked: boolean } {
    if (this.db.isTransaction) {
      return this.latchAccountLossInTx(params);
    }
    return this.runInImmediateTx(() => this.latchAccountLossInTx(params));
  }
  autopilotLossLatch(
    account: string,
    day: string,
  ): { baselineEquity: number; locked: boolean; updatedAt: string } | null {
    const normalizedDay = isoDay(day);
    const row = this.db
      .prepare('SELECT baseline_equity, locked, updated_at FROM autopilot_loss_latch WHERE account=? AND day=?')
      .get(account, normalizedDay);
    if (!row) {
      const unified = this.db
        .prepare('SELECT baseline_equity, locked, locked_at FROM account_loss_latch WHERE account=? AND day=?')
        .get(account, normalizedDay);
      if (unified && Number(unified.locked) === 1 && typeof unified.baseline_equity === 'number' && unified.baseline_equity > 0) {
        return {
          baselineEquity: Number(unified.baseline_equity),
          locked: true,
          updatedAt: String(unified.locked_at),
        };
      }
      return null;
    }
    return {
      baselineEquity: Number(row.baseline_equity),
      locked: Number(row.locked) === 1 || this.isAccountLossLatched(account, normalizedDay),
      updatedAt: String(row.updated_at),
    };
  }
  observeAutopilotLossLatch(
    account: string,
    day: string,
    currentEquity: number,
    dailyLossLimit: number,
    nowIso: string,
    initIfMissing = false,
    initialBaselineEquity?: number,
  ): { baselineEquity: number; locked: boolean; newlyLocked: boolean } | null {
    return this.runInImmediateTx(() => {
      const normalizedDay = isoDay(day);
      const alreadyUnifiedLocked = this.isAccountLossLatched(account, normalizedDay);
      const rawRow = this.db
        .prepare('SELECT baseline_equity, locked, updated_at FROM autopilot_loss_latch WHERE account=? AND day=?')
        .get(account, normalizedDay);
      let existing = rawRow
        ? {
            baselineEquity: Number(rawRow.baseline_equity),
            locked: Number(rawRow.locked) === 1 || alreadyUnifiedLocked,
            updatedAt: String(rawRow.updated_at),
          }
        : null;
      if (!existing) {
        if (!initIfMissing) {
          return null;
        }
        const seedBaseline =
          initialBaselineEquity !== undefined &&
          Number.isFinite(initialBaselineEquity) &&
          initialBaselineEquity > 0
            ? initialBaselineEquity
            : currentEquity;
        this.db
          .prepare(
            'INSERT INTO autopilot_loss_latch (account, day, baseline_equity, locked, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(account, normalizedDay, seedBaseline, alreadyUnifiedLocked ? 1 : 0, nowIso);
        existing = { baselineEquity: seedBaseline, locked: alreadyUnifiedLocked, updatedAt: nowIso };
      } else if (alreadyUnifiedLocked && Number(rawRow?.locked ?? 0) === 0) {
        this.db
          .prepare('UPDATE autopilot_loss_latch SET locked=1, updated_at=? WHERE account=? AND day=?')
          .run(nowIso, account, normalizedDay);
      }
      const breached = existing.baselineEquity - currentEquity >= dailyLossLimit;
      const nextLocked = existing.locked || breached;
      const newlyLocked = !existing.locked && nextLocked;
      if (newlyLocked) {
        this.db
          .prepare('UPDATE autopilot_loss_latch SET locked=1, updated_at=? WHERE account=? AND day=?')
          .run(nowIso, account, normalizedDay);
      }
      if (nextLocked) {
        this.latchAccountLossInTx({
          account,
          day: normalizedDay,
          source: 'autopilot',
          baselineEquity: existing.baselineEquity,
          observedEquity: currentEquity,
          lossLimit: dailyLossLimit,
          nowIso,
        });
      }
      return { baselineEquity: existing.baselineEquity, locked: nextLocked, newlyLocked };
    });
  }
  seedOrRaiseAutopilotBaseline(params: {
    account: string;
    day: string;
    currentEquity: number;
    candidateBaselineEquity: number;
    dailyLossLimit: number;
    nowIso: string;
  }): { baselineEquity: number; locked: boolean; newlyLocked: boolean } {
    return this.runInImmediateTx(() => {
      const normalizedDay = isoDay(params.day);
      const validCandidate =
        Number.isFinite(params.candidateBaselineEquity) && params.candidateBaselineEquity > 0
          ? params.candidateBaselineEquity
          : params.currentEquity;
      const alreadyUnifiedLocked = this.isAccountLossLatched(params.account, normalizedDay);
      const rawRow = this.db
        .prepare('SELECT baseline_equity, locked, updated_at FROM autopilot_loss_latch WHERE account=? AND day=?')
        .get(params.account, normalizedDay);
      let nextBaseline: number;
      let prevLocked = alreadyUnifiedLocked;
      if (!rawRow) {
        nextBaseline = validCandidate;
        this.db
          .prepare(
            'INSERT INTO autopilot_loss_latch (account, day, baseline_equity, locked, updated_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(params.account, normalizedDay, nextBaseline, alreadyUnifiedLocked ? 1 : 0, params.nowIso);
      } else {
        prevLocked = Number(rawRow.locked) === 1 || alreadyUnifiedLocked;
        const prevBaseline = Number(rawRow.baseline_equity);
        nextBaseline = Math.max(prevBaseline, validCandidate);
        if (nextBaseline > prevBaseline || (alreadyUnifiedLocked && Number(rawRow.locked) === 0)) {
          this.db
            .prepare('UPDATE autopilot_loss_latch SET baseline_equity=?, locked=?, updated_at=? WHERE account=? AND day=?')
            .run(nextBaseline, prevLocked ? 1 : 0, params.nowIso, params.account, normalizedDay);
        }
      }
      const breached = nextBaseline - params.currentEquity >= params.dailyLossLimit;
      const nextLocked = prevLocked || breached;
      const newlyLocked = !prevLocked && nextLocked;
      if (newlyLocked) {
        this.db
          .prepare('UPDATE autopilot_loss_latch SET locked=1, updated_at=? WHERE account=? AND day=?')
          .run(params.nowIso, params.account, normalizedDay);
      }
      if (nextLocked) {
        this.latchAccountLossInTx({
          account: params.account,
          day: normalizedDay,
          source: 'autopilot',
          baselineEquity: nextBaseline,
          observedEquity: params.currentEquity,
          lossLimit: params.dailyLossLimit,
          nowIso: params.nowIso,
        });
      }
      return { baselineEquity: nextBaseline, locked: nextLocked, newlyLocked };
    });
  }
  autopilotBaselineState(
    account: string,
    day: string,
  ): { unverified: boolean; preOpenVerified: boolean; reason: string | null; updatedAt: string } | null {
    const row = this.db
      .prepare(
        'SELECT unverified, pre_open_verified, reason, updated_at FROM autopilot_baseline_state WHERE account=? AND day=?',
      )
      .get(account, day);
    if (!row) return null;
    return {
      unverified: Number(row.unverified) === 1,
      preOpenVerified: Number(row.pre_open_verified) === 1,
      reason: typeof row.reason === 'string' ? row.reason : null,
      updatedAt: String(row.updated_at),
    };
  }
  /**
   * 개장 후 매수 허용의 유일 근거인 3대 검증 기준자산 출처(유효 양수 `> 0`)만 조회하여 최댓값을 반환한다(없으면 `null`).
   * - 일단 `(account, day)`에 `autopilot_baseline_state.unverified === 1`이 영속 기록되면 당일 내 지연 보고서 등 어떠한 후보가 추가되어도 무조건 `null`(완전 Sticky)을 반환한다.
   * - 출처 A: 당일 `[00:00:00.000+09:00, 09:00:00.000+09:00)` 생성이 입증된 `morning_reports.equity`
   * - 출처 B: `(account, day)`의 `autopilot_baseline_state.pre_open_verified === 1`(`!unverified`)인 `autopilot_loss_latch.baseline_equity`
   * - 출처 C: `day === previousKrxTradingDay(day)`(직전 KRX 1영업일, 달력 신선)이고 `completeness === 'complete'`인 `autopilot_daily_close.closing_equity`
   */
  verifiedOpeningBaselineEquity(account: string, day: string): number | null {
    const baselineState = this.autopilotBaselineState(account, day);
    if (baselineState?.unverified === true) {
      return null;
    }

    const candidates: number[] = [];

    const preOpenMorningEquity = this.verifiedPreOpenMorningEquity(account, day);
    if (
      preOpenMorningEquity !== null &&
      Number.isFinite(preOpenMorningEquity) &&
      preOpenMorningEquity > 0
    ) {
      candidates.push(preOpenMorningEquity);
    }

    const latchRow = this.db
      .prepare('SELECT baseline_equity FROM autopilot_loss_latch WHERE account=? AND day=?')
      .get(account, isoDay(day));
    const latchBaseline = latchRow ? Number(latchRow.baseline_equity) : null;
    if (
      baselineState?.preOpenVerified === true &&
      !baselineState.unverified &&
      latchBaseline !== null &&
      Number.isFinite(latchBaseline) &&
      latchBaseline > 0
    ) {
      candidates.push(latchBaseline);
    }

    const priorClose = this.latestPriorAutopilotDailyClose(account, day);
    if (
      priorClose !== null &&
      priorClose.completeness === 'complete' &&
      priorClose.closingEquity !== null &&
      priorClose.closingEquity !== undefined &&
      Number.isFinite(priorClose.closingEquity) &&
      priorClose.closingEquity > 0
    ) {
      candidates.push(priorClose.closingEquity);
    }

    return candidates.length > 0 ? Math.max(...candidates) : null;
  }
  isAutopilotBaselineUnverified(account: string, day: string): boolean {
    const state = this.autopilotBaselineState(account, day);
    if (state?.unverified === true) return true;
    return this.verifiedOpeningBaselineEquity(account, day) === null;
  }
  saveAutopilotBaselineState(
    account: string,
    day: string,
    state: { unverified: boolean; preOpenVerified: boolean; reason: string | null; updatedAt: string },
  ) {
    this.runInImmediateTx(() => {
      const existing = this.autopilotBaselineState(account, day);
      const nextUnverified = Boolean(existing?.unverified || state.unverified);
      const nextPreOpen = nextUnverified ? false : Boolean(existing?.preOpenVerified || state.preOpenVerified);
      const nextReason = nextUnverified
        ? existing?.unverified
          ? (existing.reason ?? state.reason ?? null)
          : (state.reason ?? existing?.reason ?? null)
        : null;
      this.db
        .prepare(
          `INSERT INTO autopilot_baseline_state (account, day, unverified, pre_open_verified, reason, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(account, day) DO UPDATE SET
             unverified = CASE WHEN autopilot_baseline_state.unverified = 1 THEN 1 ELSE excluded.unverified END,
             pre_open_verified = CASE WHEN autopilot_baseline_state.unverified = 1 OR excluded.unverified = 1 THEN 0 ELSE excluded.pre_open_verified END,
             reason = CASE
               WHEN autopilot_baseline_state.unverified = 1 THEN COALESCE(autopilot_baseline_state.reason, excluded.reason)
               WHEN excluded.unverified = 1 THEN COALESCE(excluded.reason, autopilot_baseline_state.reason)
               ELSE NULL
             END,
             updated_at = excluded.updated_at`,
        )
        .run(account, day, nextUnverified ? 1 : 0, nextPreOpen ? 1 : 0, nextReason, state.updatedAt);
    });
  }
  /**
   * 레거시 `paper_contradiction_guard` 행 중 `account_fingerprint IS NULL`인 항목에 대해
   * `owner:<fp>:...`, `broker_executions`, `autopilot_claims`, `broker_execution_buy_halt` 근거로
   * 계좌 지문을 역추적·백필하여 다중 계좌 간 서명 가드 격리(`n2`)를 보장한다.
   */
  private backfillLegacyContradictionGuardAccounts(): void {
    const nullRows = this.db
      .prepare('SELECT request_id FROM paper_contradiction_guard WHERE account_fingerprint IS NULL')
      .all() as Array<{ request_id?: unknown }>;
    if (nullRows.length === 0) return;

    const updateStmt = this.db.prepare(
      'UPDATE paper_contradiction_guard SET account_fingerprint = ? WHERE request_id = ? AND account_fingerprint IS NULL',
    );
    const findExecFp = this.db.prepare(
      'SELECT account_fingerprint FROM broker_executions WHERE request_id = ? LIMIT 1',
    );
    const findClaimFp = this.db.prepare(
      'SELECT account FROM autopilot_claims WHERE request_id = ? LIMIT 1',
    );
    const findHaltFp = this.db.prepare(
      'SELECT account_fingerprint FROM broker_execution_buy_halt WHERE request_id = ? LIMIT 1',
    );

    this.runInImmediateTx(() => {
      for (const raw of nullRows) {
        const reqId = String(raw.request_id ?? '');
        if (!reqId) continue;
        const ownerMatch = /^owner:([0-9a-f]{64}):/.exec(reqId);
        if (ownerMatch?.[1]) {
          updateStmt.run(ownerMatch[1], reqId);
          continue;
        }
        const execHit = findExecFp.get(reqId) as { account_fingerprint?: unknown } | undefined;
        if (typeof execHit?.account_fingerprint === 'string' && execHit.account_fingerprint.length > 0) {
          updateStmt.run(execHit.account_fingerprint, reqId);
          continue;
        }
        const claimHit = findClaimFp.get(reqId) as { account?: unknown } | undefined;
        if (typeof claimHit?.account === 'string' && claimHit.account.length > 0) {
          updateStmt.run(claimHit.account, reqId);
          continue;
        }
        const haltHit = findHaltFp.get(reqId) as { account_fingerprint?: unknown } | undefined;
        if (typeof haltHit?.account_fingerprint === 'string' && haltHit.account_fingerprint.length > 0) {
          updateStmt.run(haltHit.account_fingerprint, reqId);
        }
      }
    });
  }

  /**
   * 기존 `autopilot_positions.managedQty` 및 `autopilot_position_tracking` 데이터를 손실 없이
   * `position_owners` 원장(`owner='autopilot'` 및 잔여 비관리 보유 `owner='manual'`)으로 멱등 마이그레이션·시드한다.
   * 이미 `position_owners`에 행이 존재하는 `(account, code)`는 덮어쓰지 않아 `probation` 및 불변식 상태를 보존한다.
   * (`owner='probation'`의 프로덕션 생성 경로인 `paper_probation` 실행기는 Phase 2 `#346`에서 연결된다.)
   */
  migrateLegacyPositionOwners(accountFingerprint?: string): number {
    const apply = (): number => {
      const posRows = (
        accountFingerprint !== undefined
          ? this.db
              .prepare('SELECT account, code, body, updated_at FROM autopilot_positions WHERE account = ?')
              .all(accountFingerprint)
          : this.db.prepare('SELECT account, code, body, updated_at FROM autopilot_positions').all()
      ) as Array<{ account?: unknown; code?: unknown; body?: unknown; updated_at?: unknown }>;

      let migratedCount = 0;
      const hasOwnerStmt = this.db.prepare(
        'SELECT 1 FROM position_owners WHERE account_fingerprint = ? AND code = ? LIMIT 1',
      );
      const upsertOwnerStmt = this.db.prepare(
        `INSERT INTO position_owners (account_fingerprint, code, owner, qty, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_fingerprint, code, owner) DO UPDATE SET
           qty = excluded.qty,
           updated_at = excluded.updated_at`,
      );
      const updatePosStmt = this.db.prepare(
        'UPDATE autopilot_positions SET body = ?, updated_at = ? WHERE account = ? AND code = ?',
      );

      for (const raw of posRows) {
        const account = String(raw.account ?? '');
        const code = String(raw.code ?? '');
        if (!account || !/^\d{6}$/.test(code)) continue;
        if (hasOwnerStmt.get(account, code)) continue;

        let parsed: PaperAutopilotPositionState;
        try {
          parsed = paperAutopilotPositionStateSchema.parse(JSON.parse(String(raw.body)));
        } catch {
          continue;
        }
        const tracking = this.autopilotPositionTracking(account, code);
        const totalHeldQty = Math.max(0, Math.trunc(parsed.qty));
        const autopilotQty = !parsed.managedByAutopilot
          ? 0
          : parsed.managedQty !== undefined
            ? Math.min(totalHeldQty, Math.max(0, Math.trunc(parsed.managedQty)))
            : tracking !== null
              ? Math.min(totalHeldQty, Math.max(0, Math.trunc(tracking.managedQty)))
              : totalHeldQty;
        const manualQty = Math.max(0, totalHeldQty - autopilotQty);
        const updatedAt = parsed.updatedAt || String(raw.updated_at ?? new Date().toISOString());

        if (parsed.managedQty !== autopilotQty || parsed.managedByAutopilot !== (autopilotQty > 0)) {
          const normalizedPos: PaperAutopilotPositionState = {
            ...parsed,
            managedByAutopilot: autopilotQty > 0,
            managedQty: autopilotQty,
          };
          updatePosStmt.run(JSON.stringify(normalizedPos), updatedAt, account, code);
        }

        upsertOwnerStmt.run(account, code, 'autopilot', autopilotQty, updatedAt);
        upsertOwnerStmt.run(account, code, 'manual', manualQty, updatedAt);
        const legacyBase = this.resolveLegacyMigrationBaseline(
          account,
          code,
          updatedAt,
          this.computeSymbolOrderFillSnapshot(account, code),
        );
        const initialSellFills = tracking?.sellFills ?? legacyBase.sellFills;
        const initialBuyFills = legacyBase.allBuyFills;
        this.savePositionOwnerSyncCursorInTx(
          account,
          code,
          initialSellFills,
          initialBuyFills,
          updatedAt,
        );
        migratedCount += 1;
      }
      return migratedCount;
    };
    return this.db.isTransaction ? apply() : this.runInImmediateTx(apply);
  }

  positionOwnerSyncCursor(
    accountFingerprint: string,
    code: string,
  ): PositionOwnerSyncCursorSnapshot | null {
    const row = this.db
      .prepare(
        'SELECT sell_fills_json, buy_fills_json, updated_at, seed_grace_armed, seed_sell_allowance, contradiction_strike FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?',
      )
      .get(accountFingerprint, code) as
      | {
          sell_fills_json?: unknown;
          buy_fills_json?: unknown;
          updated_at?: unknown;
          seed_grace_armed?: unknown;
          seed_sell_allowance?: unknown;
          contradiction_strike?: unknown;
        }
      | undefined;
    if (!row) return null;
    const parseFills = (raw: unknown): Record<string, number> => {
      const out: Record<string, number> = {};
      try {
        const parsed = JSON.parse(String(raw ?? '{}')) as Record<string, unknown>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            out[k] = v;
          }
        }
      } catch {
        return {};
      }
      return out;
    };
    return {
      sellFills: parseFills(row.sell_fills_json),
      buyFills: parseFills(row.buy_fills_json),
      updatedAt: String(row.updated_at ?? ''),
      seedGraceArmed: Number(row.seed_grace_armed ?? 0) === 1,
      seedSellAllowance: Math.max(0, Math.trunc(Number(row.seed_sell_allowance ?? 0))),
      contradictionStrike: Math.max(0, Math.trunc(Number(row.contradiction_strike ?? 0))),
    };
  }

  private savePositionOwnerSyncCursorInTx(
    accountFingerprint: string,
    code: string,
    sellFills: Readonly<Record<string, number>>,
    buyFills: Readonly<Record<string, number>>,
    updatedAt: string,
    seedGrace?: {
      armed: boolean;
      sellAllowance: number;
      contradictionStrike: number;
    },
  ): void {
    if (seedGrace !== undefined) {
      this.db
        .prepare(
          `INSERT INTO position_owner_sync_cursors
             (account_fingerprint, code, sell_fills_json, buy_fills_json, updated_at, seed_grace_armed, seed_sell_allowance, contradiction_strike)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(account_fingerprint, code) DO UPDATE SET
             sell_fills_json = excluded.sell_fills_json,
             buy_fills_json = excluded.buy_fills_json,
             updated_at = excluded.updated_at,
             seed_grace_armed = excluded.seed_grace_armed,
             seed_sell_allowance = excluded.seed_sell_allowance,
             contradiction_strike = excluded.contradiction_strike`,
        )
        .run(
          accountFingerprint,
          code,
          JSON.stringify(sellFills),
          JSON.stringify(buyFills),
          updatedAt,
          seedGrace.armed ? 1 : 0,
          Math.max(0, Math.trunc(seedGrace.sellAllowance)),
          Math.max(0, Math.trunc(seedGrace.contradictionStrike)),
        );
      return;
    }
    this.db
      .prepare(
        `INSERT INTO position_owner_sync_cursors (account_fingerprint, code, sell_fills_json, buy_fills_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(account_fingerprint, code) DO UPDATE SET
           sell_fills_json = excluded.sell_fills_json,
           buy_fills_json = excluded.buy_fills_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        accountFingerprint,
        code,
        JSON.stringify(sellFills),
        JSON.stringify(buyFills),
        updatedAt,
      );
  }

  private updatePositionOwnerSeedGraceInTx(
    accountFingerprint: string,
    code: string,
    state: { armed: boolean; sellAllowance: number; contradictionStrike: number },
  ): void {
    this.db
      .prepare(
        `UPDATE position_owner_sync_cursors
         SET seed_grace_armed = ?, seed_sell_allowance = ?, contradiction_strike = ?
         WHERE account_fingerprint = ? AND code = ?`,
      )
      .run(
        state.armed ? 1 : 0,
        Math.max(0, Math.trunc(state.sellAllowance)),
        Math.max(0, Math.trunc(state.contradictionStrike)),
        accountFingerprint,
        code,
      );
  }

  private deletePositionOwnerSyncCursorInTx(accountFingerprint: string, code: string): void {
    this.db
      .prepare('DELETE FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND code = ?')
      .run(accountFingerprint, code);
  }

  private advanceFillCursorWithCap(
    priorFills: Readonly<Record<string, number>>,
    increments: ReadonlyArray<{ key: string; alreadyApplied: number; delta: number; date: string }>,
    capacity: number,
  ): Record<string, number> {
    // 기존 반영 키(외부 매도·매수 포함)는 절대 삭제·감소시키지 않고 100% 단조 보존한다(m-a).
    const next: Record<string, number> = {};
    for (const [k, v] of Object.entries(priorFills)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        next[k] = v;
      }
    }
    let remainingCap = Math.max(0, Math.trunc(capacity));
    for (const inc of increments) {
      if (remainingCap <= 0) break;
      const grant = Math.min(inc.delta, remainingCap);
      if (grant > 0) {
        next[inc.key] = Math.max(next[inc.key] ?? 0, inc.alreadyApplied + grant);
        remainingCap -= grant;
      }
    }
    return next;
  }

  /**
   * 잔고 반영 확인(`confirmedSellCapacity = max(0, prevOwnerSum + newBuyDelta - nextHeldQty)`)을 기반으로
   * 실제로 잔고 차감이 입증된 수량만큼만 매도·매수 동기화 커서를 단조 전진시킨다(`MJ-1` + `m-a`):
   * - `balance()`와 `dailyOrders()` 호출 시차 사이에 체결된 미반영 매도는 커서에 앞질러 기록하지 않아 다음 회차 오탐을 원천 차단한다.
   * - 프로덕션 대조에서 해당 종목에 대해 `dailyOrders` 이후 사후 잔고 재확인(`codeVerifiedAfterOrders === true`)이 완료된 경우,
   *   시드 잔고와 매도 커서의 인과 정합성이 100% 확정되었으므로 `unverifiedSeedSellQty(sellAllowance) = 0`으로 기록한다.
   * - 저수준 직접 호출 또는 사후 잔고 재확인이 실패한 구간(`codeVerifiedAfterOrders !== true`)에서
   *   당일 매도 체결이 공존하면 해당 수량을 `unverified_seed`(`sellAllowance`)로 기록해 영구 오탐 잠금과 무검증 덮어쓰기를 모두 차단한다.
   */
  private advancePositionOwnerSyncCursorInTx(params: {
    accountFingerprint: string;
    code: string;
    prevOwners: SymbolPositionOwners;
    priorCursorOverride?: PositionOwnerSyncCursorSnapshot | null;
    nextHeldQty: number;
    brokerOrders?: readonly BrokerOrder[];
    balanceVerifiedAfterOrders?: boolean;
    verifiedAfterOrdersCodes?: ReadonlySet<string>;
    nowIso: string;
  }): void {
    const existingCursor =
      params.priorCursorOverride !== undefined
        ? params.priorCursorOverride
        : this.positionOwnerSyncCursor(params.accountFingerprint, params.code);

    // m-a: 브로커 주문 스냅샷 없는 무수량변동 호출(실시간 틱 가격·고점 저장 등)은 기존 커서를 100% 그대로 보존
    if (
      params.brokerOrders === undefined &&
      existingCursor !== null &&
      params.prevOwners.total === params.nextHeldQty
    ) {
      return;
    }

    const snap = this.computeSymbolOrderFillSnapshot(
      params.accountFingerprint,
      params.code,
      params.brokerOrders,
    );

    if (existingCursor === null && !params.prevOwners.hasRows) {
      const codeVerifiedAfterOrders = Boolean(
        params.balanceVerifiedAfterOrders &&
          (!params.verifiedAfterOrdersCodes || params.verifiedAfterOrdersCodes.has(params.code)),
      );
      const totalInitialSellFills = Object.values(snap.sellFills).reduce((sum, v) => sum + v, 0);
      const unverifiedSeedSellQty =
        params.brokerOrders !== undefined && !codeVerifiedAfterOrders
          ? totalInitialSellFills
          : 0;
      this.savePositionOwnerSyncCursorInTx(
        params.accountFingerprint,
        params.code,
        snap.sellFills,
        snap.buyFills,
        params.nowIso,
        {
          armed: params.brokerOrders !== undefined,
          sellAllowance: unverifiedSeedSellQty,
          contradictionStrike: 0,
        },
      );
      return;
    }

    const legacyBase =
      existingCursor === null && params.prevOwners.latestUpdatedAt
        ? this.resolveLegacyMigrationBaseline(
            params.accountFingerprint,
            params.code,
            params.prevOwners.latestUpdatedAt,
            snap,
          )
        : null;
    const baseSell = existingCursor?.sellFills ?? legacyBase?.sellFills ?? {};
    const baseBuy = existingCursor?.buyFills ?? legacyBase?.allBuyFills ?? {};

    const buyIncs = this.resolveIncrementalFillMapDeltas(snap.buyDetails, baseBuy);
    const sellIncs = this.resolveIncrementalFillMapDeltas(snap.sellDetails, baseSell);
    const newBuyDelta = buyIncs.reduce((sum, d) => sum + d.delta, 0);
    const newSellDelta = sellIncs.reduce((sum, d) => sum + d.delta, 0);

    const prevOwnerSum = Math.max(0, Math.trunc(params.prevOwners.total));
    const safeNextHeld = Math.max(0, Math.trunc(params.nextHeldQty));
    const confirmedSellCapacity = Math.max(0, prevOwnerSum + newBuyDelta - safeNextHeld);
    const appliedSellDelta = Math.min(newSellDelta, confirmedSellCapacity);
    const confirmedBuyCapacity = Math.max(0, safeNextHeld - prevOwnerSum + appliedSellDelta);
    const appliedBuyDelta = Math.min(newBuyDelta, confirmedBuyCapacity);

    const nextSell = this.advanceFillCursorWithCap(baseSell, sellIncs, appliedSellDelta);
    const nextBuy = this.advanceFillCursorWithCap(baseBuy, buyIncs, appliedBuyDelta);
    this.savePositionOwnerSyncCursorInTx(
      params.accountFingerprint,
      params.code,
      nextSell,
      nextBuy,
      params.nowIso,
    );
  }

  /**
   * 대조 트랜잭션에서 `observeAutopilotLoss` / `reconcileDisarmedAutopilotPositions`가
   * `position_owners`를 변경하기 직전 시점의 소유자 합계·커서 스냅샷을 캡처한다(`MJ-1`).
   */
  capturePositionOwnerSyncPreState(accountFingerprint: string): ReadonlyMap<
    string,
    {
      owners: SymbolPositionOwners;
      cursor: PositionOwnerSyncCursorSnapshot | null;
    }
  > {
    const out = new Map<
      string,
      {
        owners: SymbolPositionOwners;
        cursor: PositionOwnerSyncCursorSnapshot | null;
      }
    >();
    const codes = new Set<string>([
      ...this.positionOwners(accountFingerprint).map((r) => r.code),
      ...this.autopilotPositions(accountFingerprint).map((p) => p.code),
    ]);
    for (const code of codes) {
      out.set(code, {
        owners: this.symbolPositionOwners(accountFingerprint, code),
        cursor: this.positionOwnerSyncCursor(accountFingerprint, code),
      });
    }
    return out;
  }

  /**
   * 지정 계좌(및 선택 종목)의 `position_owners` 원장 레코드 목록을 반환한다.
   */
  positionOwners(accountFingerprint: string, code?: string): PositionOwnerRecord[] {
    const rows = (
      code !== undefined
        ? this.db
            .prepare(
              'SELECT * FROM position_owners WHERE account_fingerprint = ? AND code = ? ORDER BY code ASC, owner ASC',
            )
            .all(accountFingerprint, code)
        : this.db
            .prepare('SELECT * FROM position_owners WHERE account_fingerprint = ? ORDER BY code ASC, owner ASC')
            .all(accountFingerprint)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      accountFingerprint: String(r.account_fingerprint),
      code: String(r.code),
      owner:
        r.owner === 'autopilot'
          ? 'autopilot'
          : r.owner === 'probation'
            ? 'probation'
            : 'manual',
      qty: Math.max(0, Math.trunc(Number(r.qty ?? 0))),
      updatedAt: String(r.updated_at ?? ''),
    }));
  }

  /**
   * 특정 계좌·종목·소유자(`autopilot` / `manual` / `probation`)의 보유 수량을 반환한다(행 부재 시 `0`).
   */
  positionOwnerQty(accountFingerprint: string, code: string, owner: PositionOwnerKind): number {
    const row = this.db
      .prepare(
        'SELECT qty FROM position_owners WHERE account_fingerprint = ? AND code = ? AND owner = ?',
      )
      .get(accountFingerprint, code, owner) as { qty?: unknown } | undefined;
    if (!row) return 0;
    return Math.max(0, Math.trunc(Number(row.qty ?? 0)));
  }

  /**
   * 특정 계좌·종목의 세 소유자(`autopilot` / `manual` / `probation`) 수량 및 합계를 반환한다.
   */
  symbolPositionOwners(accountFingerprint: string, code: string): SymbolPositionOwners {
    const rows = this.positionOwners(accountFingerprint, code);
    let autopilot = 0;
    let manual = 0;
    let probation = 0;
    let latestUpdatedAt: string | null = null;
    for (const r of rows) {
      if (r.owner === 'autopilot') autopilot = r.qty;
      else if (r.owner === 'manual') manual = r.qty;
      else if (r.owner === 'probation') probation = r.qty;
      if (latestUpdatedAt === null || r.updatedAt > latestUpdatedAt) {
        latestUpdatedAt = r.updatedAt;
      }
    }
    return {
      autopilot,
      manual,
      probation,
      total: autopilot + manual + probation,
      hasRows: rows.length > 0,
      latestUpdatedAt,
    };
  }

  /**
   * 특정 계좌·종목·소유자(`autopilot` / `manual` / `probation`) 수량을 원자적으로 설정한다(`qty >= 0`).
   * - `probation`의 프로덕션 런타임 생성(`paper_probation` 실행기)은 Phase 2(`#346`)에서 연결되며,
   *   본 단계(`#349`)에서는 원장 스키마·자동 매도 완전 격리·전 자동 매수 경로 차단 계약을 제공한다.
   */
  setPositionOwnerQty(
    accountFingerprint: string,
    code: string,
    owner: PositionOwnerKind,
    qty: number,
    updatedAt = new Date().toISOString(),
  ): void {
    if (!Number.isSafeInteger(qty) || qty < 0) {
      throw new Error('position_owners 수량은 0 이상의 안전 정수여야 합니다.');
    }
    const apply = () => {
      const prevOwners = this.symbolPositionOwners(accountFingerprint, code);
      this.db
        .prepare(
          `INSERT INTO position_owners (account_fingerprint, code, owner, qty, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(account_fingerprint, code, owner) DO UPDATE SET
             qty = excluded.qty,
             updated_at = excluded.updated_at`,
        )
        .run(accountFingerprint, code, owner, qty, updatedAt);
      const nextOwners = this.symbolPositionOwners(accountFingerprint, code);
      if (nextOwners.total <= 0) {
        this.deletePositionOwnerSyncCursorInTx(accountFingerprint, code);
      } else {
        this.advancePositionOwnerSyncCursorInTx({
          accountFingerprint,
          code,
          prevOwners,
          nextHeldQty: nextOwners.total,
          brokerOrders: undefined,
          nowIso: updatedAt,
        });
      }
    };
    if (this.db.isTransaction) {
      apply();
    } else {
      this.runInImmediateTx(apply);
    }
  }

  /**
   * 계좌에 미해소 `probation` 포지션 수량(`qty > 0`)이 1주라도 남아 있는지 확인한다.
   * (미해소 `probation` 존재 시 `autopilot`·`morning`·`strategy`·`contract` 모든 자동 경로 신규 매수가 Fail-Closed 차단된다.)
   */
  hasUnresolvedProbationPositions(accountFingerprint: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM position_owners WHERE account_fingerprint = ? AND owner = 'probation' AND qty > 0 LIMIT 1",
        )
        .get(accountFingerprint),
    );
  }

  /**
   * 첫 시드·재앵커링 직후 1회차에 모호한 `SUM(owners) > held` 감소가 관측되어 소유자 수량이 동결 보류(`contradiction_strike > 0`) 중인 종목이 있는지 확인한다(`M5`).
   * 보류 중인 동안 신규 매수를 임시 차단하며, 2회차 대조에서 새 체결 차분으로 해소되면 자동 해제되고 미해소 시 즉시 `locked=true`로 확정된다.
   */
  /**
   * 미해소 포지션 소유자 원장 불변식 모순(`owner:*`)이 계좌에 잠겨 있는지 확인한다(`M1`).
   * 보유 수량 귀속 자체가 브로커 실잔고와 불일치하는 상태이므로 해소(`clearExecutionBuyHalt`) 전까지 정식 `arm`을 차단한다.
   */
  hasUnresolvedOwnerContradiction(accountFingerprint: string): boolean {
    const halt = this.executionContradictionBuyHalt(accountFingerprint);
    if (halt?.locked && halt.brokerId.startsWith('owner:')) {
      return true;
    }
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM paper_contradiction_guard WHERE account_fingerprint = ? AND request_id LIKE 'owner:%' LIMIT 1",
        )
        .get(accountFingerprint),
    );
  }

  hasPendingPositionOwnerSeedGraceStrike(accountFingerprint: string): boolean {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM position_owner_sync_cursors WHERE account_fingerprint = ? AND contradiction_strike > 0 LIMIT 1',
        )
        .get(accountFingerprint),
    );
  }

  /**
   * 프로덕션 `PaperBroker.refresh`에서 `dailyOrders` 조회 직후 최신 잔고 재확인(`balanceAfterOrders`)이 필요한
   * 대상 종목 코드 집합을 반환한다(`N2` + `M5` + `R4-B cross-sale` + `#489 매수 Read-Skew`).
   * - 기존 분기: 이번 대조에서 처음 시드될 미초기화 보유 종목, `owner_reanchor_pending = 1` 재앵커링 대기 종목,
   *   또는 이전 미검증 시드(`seed_sell_allowance > 0`) 종목 중 당일/구간 매도 체결이 존재하는 종목만 포함한다.
   * - `#489` 독립 분기: 당일/구간 신규 자율 매수 증분(`deltaNewBuy > 0`)이 존재하고
   *   `unclampedManagedQty + owners.probation > heldQty`인 매수 초과 종목(첫 진입 잔고 0주 포함)만 선택 추가하여,
   *   이미 초기화된 타 정상 보유 종목의 교차 매도 시차 오잠금(`R4-B`) 격리를 100% 유지한다.
   */
  getPostOrderBalanceVerificationCodes(
    accountFingerprint: string,
    heldPositions: readonly { code: string; qty: number }[],
    brokerOrders: readonly BrokerOrder[],
  ): Set<string> {
    const reanchorRow = this.db
      .prepare(
        'SELECT owner_reanchor_pending FROM broker_execution_buy_halt WHERE account_fingerprint = ?',
      )
      .get(accountFingerprint) as { owner_reanchor_pending?: unknown } | undefined;
    const isReanchorPending = Number(reanchorRow?.owner_reanchor_pending ?? 0) === 1;

    const heldByCode = new Map<string, number>();
    const candidateCodes = new Set<string>();
    for (const p of heldPositions) {
      if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
        heldByCode.set(p.code, Math.max(0, Math.floor(p.qty)));
        candidateCodes.add(p.code);
      }
    }
    for (const r of this.positionOwners(accountFingerprint)) {
      if (/^\d{6}$/.test(r.code)) {
        candidateCodes.add(r.code);
      }
    }
    const posByCode = new Map<string, PaperAutopilotPositionState>();
    for (const pos of this.autopilotPositions(accountFingerprint)) {
      if (/^\d{6}$/.test(pos.code)) {
        posByCode.set(pos.code, pos);
        candidateCodes.add(pos.code);
      }
    }
    for (const bo of brokerOrders) {
      if (bo.side === 'buy' && bo.filled > 0 && !bo.quantityInconsistent && /^\d{6}$/.test(bo.code)) {
        candidateCodes.add(bo.code);
      }
    }

    const targetCodes = new Set<string>();
    for (const code of candidateCodes) {
      const heldQty = heldByCode.get(code) ?? 0;
      const owners = this.symbolPositionOwners(accountFingerprint, code);
      const cursor = this.positionOwnerSyncCursor(accountFingerprint, code);
      const snap = this.computeSymbolOrderFillSnapshot(accountFingerprint, code, brokerOrders);

      // 1) 기존 시드·재앵커링 매도 검증 분기 (타 종목 R4-B 격리 유지)
      const inSeedCandidateSet = heldQty > 0 || owners.hasRows;
      const isFreshSeed = !owners.hasRows && cursor === null;
      const hasUnverifiedSeed = cursor !== null && cursor.seedSellAllowance > 0;
      if (inSeedCandidateSet && (isFreshSeed || isReanchorPending || hasUnverifiedSeed)) {
        const totalSold = Object.values(snap.sellFills).reduce((sum, v) => sum + v, 0);
        if (totalSold > 0) {
          targetCodes.add(code);
        }
      }

      // 2) #489 독립 분기: 신규 자율 매수 체결이 선행 잔고 스냅샷을 초과한 Read-Skew 종목만 선택 재조회
      const pos = posByCode.get(code);
      const tracking = this.autopilotPositionTracking(accountFingerprint, code);
      const expectedPosManagedQty = pos
        ? pos.managedByAutopilot
          ? Math.max(0, Math.trunc(pos.managedQty ?? pos.qty))
          : 0
        : 0;
      const baseManagedQty =
        tracking && tracking.managedQty > 0 ? tracking.managedQty : expectedPosManagedQty;
      const { unclampedManagedQty, deltaNewBuy } = this.computeNextAutopilotManagedQty({
        heldQty,
        priorAccountQty: pos?.qty ?? baseManagedQty,
        baseManagedQty,
        priorSellFills: tracking?.sellFills,
        priorApBuyFills: tracking?.apBuyFills,
        account: accountFingerprint,
        code,
        legacyPriorUpdatedAt: tracking ? undefined : pos?.updatedAt,
        fillSnap: snap,
      });
      if (deltaNewBuy > 0 && unclampedManagedQty + owners.probation > heldQty) {
        targetCodes.add(code);
      }
    }
    return targetCodes;
  }

  needsPostOrderBalanceVerification(
    accountFingerprint: string,
    heldPositions: readonly { code: string; qty: number }[],
    brokerOrders: readonly BrokerOrder[],
  ): boolean {
    return (
      this.getPostOrderBalanceVerificationCodes(accountFingerprint, heldPositions, brokerOrders)
        .size > 0
    );
  }

  private syncSymbolPositionOwnersFromAutopilotInTx(
    account: string,
    code: string,
    heldQty: number,
    autopilotQty: number,
    updatedAt: string,
  ): void {
    const safeHeld = Math.max(0, Math.trunc(heldQty));
    const safeAp = Math.max(0, Math.trunc(autopilotQty));
    if (safeHeld <= 0 && safeAp <= 0) {
      this.db
        .prepare(
          "DELETE FROM position_owners WHERE account_fingerprint = ? AND code = ? AND owner IN ('autopilot', 'manual')",
        )
        .run(account, code);
      return;
    }
    const probationQty = this.positionOwnerQty(account, code, 'probation');
    const manualQty = Math.max(0, safeHeld - safeAp - probationQty);
    const upsert = this.db.prepare(
      `INSERT INTO position_owners (account_fingerprint, code, owner, qty, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(account_fingerprint, code, owner) DO UPDATE SET
         qty = excluded.qty,
         updated_at = excluded.updated_at`,
    );
    upsert.run(account, code, 'autopilot', safeAp, updatedAt);
    upsert.run(account, code, 'manual', manualQty, updatedAt);
  }

  /**
   * 대조 트랜잭션에서 포지션 갱신 전에 `position_owners` 단일 진실원 불변식을 검증한다:
   * 1) `position_owners[autopilot].qty === autopilot_positions.managedQty`
   * 2) `SUM(owner.qty) <= brokerHeldQty` 및 `brokerHeldQty >= expectedAutopilotManagedQty`
   */
  inspectPositionOwnerContradictionsInTx(params: {
    accountFingerprint: string;
    heldPositions: readonly { code: string; qty: number }[];
    brokerOrders?: readonly BrokerOrder[];
    rangeMeta?: AutopilotRangeReconcileMeta;
    autopilotArmed?: boolean;
    /** `N2`: `dailyOrders` 조회 직후 최신 `balanceAfterOrders`로 잔고가 재확인된 확정 대조 여부. */
    balanceVerifiedAfterOrders?: boolean;
    /** `R4-B`: 종목별로 `balanceAfterOrders`가 검증 적용된 코드 집합(미지정 시 `balanceVerifiedAfterOrders`를 전체 종목에 적용). */
    verifiedAfterOrdersCodes?: ReadonlySet<string>;
    /** `r3-m1`: 당해 대조 트랜잭션 직전에 재앵커링된 종목 코드 집합(이번 회차에서는 1회 유예 플래그를 소멸시키지 않음). */
    justReanchoredCodes?: ReadonlySet<string>;
    /** `r3-m1`: 첫 시드/재앵커링 직후 1회차 유예가 발동되어 이번 회차 소유자 덮어쓰기를 동결할 종목 목록 출력 버퍼. */
    outDeferredGrace?: Array<{ code: string; detail: string }>;
  }): Array<{
    code: string;
    reasonCode: BrokerExecutionContradictionCode;
    detail: string;
  }> {
    const {
      accountFingerprint,
      heldPositions,
      brokerOrders,
      rangeMeta,
      autopilotArmed = false,
      balanceVerifiedAfterOrders = false,
      verifiedAfterOrdersCodes,
      justReanchoredCodes,
      outDeferredGrace,
    } = params;
    const heldByCode = new Map<string, number>();
    for (const p of heldPositions) {
      if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
        heldByCode.set(p.code, Math.max(0, Math.floor(p.qty)));
      }
    }
    const isoToKstCompact = (iso?: string | null): string | null => {
      if (!iso) return null;
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return null;
      return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
    };
    const todayCompact = rangeMeta?.todayCompact ?? koreaDate();
    const coveredFromCompact = rangeMeta?.coveredFromCompact ?? todayCompact;

    const posByCode = new Map(this.autopilotPositions(accountFingerprint).map((p) => [p.code, p]));
    const ownerCodes = new Set(this.positionOwners(accountFingerprint).map((r) => r.code));
    const allCodes = new Set<string>([...heldByCode.keys(), ...posByCode.keys(), ...ownerCodes]);
    if (brokerOrders) {
      for (const bo of brokerOrders) {
        if (bo.side === 'buy' && bo.filled > 0 && !bo.quantityInconsistent && /^\d{6}$/.test(bo.code)) {
          allCodes.add(bo.code);
        }
      }
    }
    const todayIso =
      todayCompact.length === 8
        ? `${todayCompact.slice(0, 4)}-${todayCompact.slice(4, 6)}-${todayCompact.slice(6, 8)}`
        : todayCompact;
    const unsealedTodayBuyClaimRows = this.db
      .prepare(
        `SELECT DISTINCT c.code AS code
         FROM autopilot_claims c
         LEFT JOIN autopilot_position_closures cl
           ON cl.account = c.account AND cl.code = c.code
         WHERE c.account = ?
           AND c.side = 'buy'
           AND c.status != 'rejected'
           AND (c.day = ? OR REPLACE(c.day, '-', '') = ?)
           AND c.rowid > COALESCE(cl.closed_after_claim_rowid, 0)`,
      )
      .all(accountFingerprint, todayIso, todayCompact) as Array<{ code: string }>;
    for (const r of unsealedTodayBuyClaimRows) {
      if (/^\d{6}$/.test(r.code)) {
        allCodes.add(r.code);
      }
    }
    const pendingShortfallPrefix = `${accountFingerprint}:`;
    for (const key of this.pendingBuyShortfallBySymbol.keys()) {
      if (key.startsWith(pendingShortfallPrefix)) {
        const pendingCode = key.slice(pendingShortfallPrefix.length);
        if (/^\d{6}$/.test(pendingCode)) {
          allCodes.add(pendingCode);
        }
      }
    }

    const issues: Array<{
      code: string;
      reasonCode: BrokerExecutionContradictionCode;
      detail: string;
    }> = [];

    for (const code of [...allCodes].sort()) {
      const brokerHeldQty = heldByCode.get(code) ?? 0;
      const pos = posByCode.get(code);
      const expectedPosManagedQty = pos
        ? pos.managedByAutopilot
          ? Math.max(0, Math.trunc(pos.managedQty ?? pos.qty))
          : 0
        : 0;
      const owners = this.symbolPositionOwners(accountFingerprint, code);

      // 불변식 #1: position_owners[autopilot].qty === autopilot_positions.managedQty
      if ((owners.hasRows || pos !== undefined) && owners.autopilot !== expectedPosManagedQty) {
        issues.push({
          code,
          reasonCode: 'POSITION_OWNER_MANAGED_QTY_MISMATCH',
          detail: `포지션 소유자 불변식 위반(${code}): position_owners[autopilot](${owners.autopilot}주) !== autopilot_positions.managedQty(${expectedPosManagedQty}주)`,
        });
        continue;
      }

      // 불변식 #2-a: probation 수량 단독으로도 브로커 실보유를 초과할 수 없음
      if (owners.probation > brokerHeldQty) {
        issues.push({
          code,
          reasonCode: 'POSITION_OWNER_SUM_EXCEEDS_HELD',
          detail: `포지션 소유자 합계 초과(${code}): probation 수량(${owners.probation}주) > 브로커 실보유(${brokerHeldQty}주)`,
        });
        continue;
      }

      const codeVerifiedAfterOrders = Boolean(
        balanceVerifiedAfterOrders &&
          (!verifiedAfterOrdersCodes || verifiedAfterOrdersCodes.has(code)),
      );

      // 불변식 #2-b: 로컬 소유자 합계가 직전 autopilot_positions.qty 자체를 초과하고 브로커 실보유도 초과한 경우(테이블 수량 팽창 모순)
      if (pos !== undefined && owners.total > pos.qty && owners.total > brokerHeldQty) {
        issues.push({
          code,
          reasonCode: 'POSITION_OWNER_SUM_EXCEEDS_HELD',
          detail: `포지션 소유자 합계 초과(${code}): 로컬 소유자 합계(${owners.total}주) > 브로커 실보유(${brokerHeldQty}주)`,
        });
        continue;
      }
      if (pos === undefined && owners.hasRows && owners.total > brokerHeldQty) {
        const fillSnapNoPos = this.computeSymbolOrderFillSnapshot(accountFingerprint, code, brokerOrders);
        const ownerDay = isoToKstCompact(owners.latestUpdatedAt);
        const coveredOk =
          ownerDay === null || (!rangeMeta?.rangeQueryFailed && ownerDay >= coveredFromCompact);
        if (coveredOk) {
          const ownerCursor = this.positionOwnerSyncCursor(accountFingerprint, code);
          const appliedSellFillsNoPos =
            ownerCursor !== null
              ? ownerCursor.sellFills
              : owners.latestUpdatedAt
                ? this.resolveLegacyMigrationBaseline(
                    accountFingerprint,
                    code,
                    owners.latestUpdatedAt,
                    fillSnapNoPos,
                  ).sellFills
                : {};
          const unappliedSellsNoPos = this.resolveIncrementalSellEvents(
            fillSnapNoPos.sellDetails,
            appliedSellFillsNoPos,
          ).reduce((s, ev) => s + ev.qty, 0);
          const excessNoPos = owners.total - unappliedSellsNoPos - brokerHeldQty;
          if (excessNoPos > 0 && (brokerHeldQty > 0 || autopilotArmed || unappliedSellsNoPos > 0)) {
            if (
              ownerCursor !== null &&
              !justReanchoredCodes?.has(code) &&
              !codeVerifiedAfterOrders &&
              ownerCursor.seedSellAllowance > 0 &&
              excessNoPos <= ownerCursor.seedSellAllowance
            ) {
              this.updatePositionOwnerSeedGraceInTx(accountFingerprint, code, {
                armed: false,
                sellAllowance: ownerCursor.seedSellAllowance,
                contradictionStrike: 1,
              });
              outDeferredGrace?.push({
                code,
                detail: `사후 잔고 미검증 시드 대조 필요(reconcile_required / unverified_seed, ${code}): 로컬 소유자 합계(${owners.total}주) > 브로커 실보유(${brokerHeldQty}주) · 확정 대조 전까지 소유자 동결 및 신규 매수 보류`,
              });
              continue;
            }
            if (
              brokerHeldQty > 0 &&
              ownerCursor !== null &&
              !justReanchoredCodes?.has(code) &&
              ownerCursor.seedGraceArmed &&
              ownerCursor.contradictionStrike === 0
            ) {
              this.updatePositionOwnerSeedGraceInTx(accountFingerprint, code, {
                armed: false,
                sellAllowance: 0,
                contradictionStrike: 1,
              });
              outDeferredGrace?.push({
                code,
                detail: `첫 시드·재앵커링 직후 1회차 소유자 합계 초과 동결·유예(${code}): 로컬 소유자 합계(${owners.total}주) > 브로커 실보유(${brokerHeldQty}주) · 신규 매수 임시 보류 및 연속 2회차 미해소 시 즉시 잠금`,
              });
              continue;
            }
            issues.push({
              code,
              reasonCode: 'POSITION_OWNER_SUM_EXCEEDS_HELD',
              detail: `포지션 소유자 합계 초과(${code}): 로컬 소유자 합계(${owners.total}주) > 브로커 실보유(${brokerHeldQty}주)`,
            });
            continue;
          }
        }
      }

      // 불변식 #2-c (M1 R4 강화 + #489 당일 신규 매수 Read-Skew 분리):
      // 체결 차감 후 생존해야 할 기반영 autopilot 관리 수량 대비 브로커 실보유 부족을 Fail-Closed 차단하되,
      // 오직 당일(`detail.date === todayCompact`) 신규 `apBuy` 증분(`todayDeltaNewBuy`) 범위 내 1회차 일시 지연만 허용하고
      // 과거 거래일 매수·기반영 수량 소실 또는 연속 2회 이상 지속 불일치는 즉시 `executionBuyHalt`를 발동한다.
      const tracking = this.autopilotPositionTracking(accountFingerprint, code);
      const baseManagedQty =
        tracking && tracking.managedQty > 0 ? tracking.managedQty : expectedPosManagedQty;
      const fillSnap = this.computeSymbolOrderFillSnapshot(accountFingerprint, code, brokerOrders);
      const pendingShortfallKey = `${accountFingerprint}:${code}`;
      const prevPendingShortfall = this.pendingBuyShortfallBySymbol.get(pendingShortfallKey);
      let pastDayUnabsorbedApBuyForOwnerSum = 0;

      if (baseManagedQty > 0) {
        const lastObsCompact = pos
          ? this.lastVerifiedPositionObsDateCompact(pos, tracking)
          : tracking
            ? isoToKstCompact(tracking.updatedAt)
            : null;
        const isGapOrCorruptRange =
          lastObsCompact !== null &&
          lastObsCompact < todayCompact &&
          Boolean(
            rangeMeta?.rangeQueryFailed ||
              lastObsCompact < coveredFromCompact ||
              rangeMeta?.hasInconsistentHistoricalRows,
          );
        if (!isGapOrCorruptRange) {
          const priorSellFillsForCheck =
            tracking?.sellFills ??
            (pos?.updatedAt
              ? this.resolveLegacyMigrationBaseline(
                  accountFingerprint,
                  code,
                  pos.updatedAt,
                  fillSnap,
                ).sellFills
              : {});
          const incrementalSellQty = this.resolveIncrementalSellEvents(
            fillSnap.sellDetails,
            priorSellFillsForCheck,
          ).reduce((s, ev) => s + ev.qty, 0);
          const {
            unclampedManagedQty,
            expectedSettledManagedQty,
            todayDeltaNewBuy,
          } = this.computeNextAutopilotManagedQty({
            heldQty: brokerHeldQty,
            priorAccountQty: pos?.qty ?? baseManagedQty,
            baseManagedQty,
            priorSellFills: tracking?.sellFills,
            priorApBuyFills: tracking?.apBuyFills,
            account: accountFingerprint,
            code,
            legacyPriorUpdatedAt: tracking ? undefined : pos?.updatedAt,
            todayCompact,
            fillSnap,
          });
          pastDayUnabsorbedApBuyForOwnerSum = Math.max(
            0,
            expectedSettledManagedQty - Math.max(0, owners.autopilot - incrementalSellQty),
          );

          const totalShortfallWithProbation =
            unclampedManagedQty + owners.probation - brokerHeldQty;
          const immediateSettledLoss =
            expectedSettledManagedQty + owners.probation > brokerHeldQty ||
            totalShortfallWithProbation > todayDeltaNewBuy;

          let persistentTodayBuyLoss = false;
          if (totalShortfallWithProbation <= 0) {
            this.pendingBuyShortfallBySymbol.delete(pendingShortfallKey);
          } else if (!immediateSettledLoss) {
            if (prevPendingShortfall && prevPendingShortfall.dayCompact === todayCompact) {
              const sellsSincePrev = this.resolveIncrementalSellEvents(
                fillSnap.sellDetails,
                prevPendingShortfall.sellFillsSnapshot,
              ).reduce((s, ev) => s + ev.qty, 0);
              const requiredFromPrev = Math.max(
                0,
                prevPendingShortfall.requiredManagedQty - sellsSincePrev,
              );
              if (requiredFromPrev + owners.probation > brokerHeldQty) {
                persistentTodayBuyLoss = true;
              } else {
                this.pendingBuyShortfallBySymbol.set(pendingShortfallKey, {
                  dayCompact: todayCompact,
                  requiredManagedQty: unclampedManagedQty,
                  sellFillsSnapshot: { ...fillSnap.sellFills },
                });
              }
            } else {
              this.pendingBuyShortfallBySymbol.set(pendingShortfallKey, {
                dayCompact: todayCompact,
                requiredManagedQty: unclampedManagedQty,
                sellFillsSnapshot: { ...fillSnap.sellFills },
              });
            }
          }

          if (immediateSettledLoss || persistentTodayBuyLoss) {
            const effectiveViolatingManagedQty = immediateSettledLoss
              ? Math.max(expectedSettledManagedQty, unclampedManagedQty - todayDeltaNewBuy)
              : unclampedManagedQty;
            if (
              unclampedManagedQty > brokerHeldQty &&
              effectiveViolatingManagedQty > brokerHeldQty &&
              (brokerHeldQty > 0 || autopilotArmed || incrementalSellQty > 0)
            ) {
              issues.push({
                code,
                reasonCode:
                  brokerHeldQty === 0
                    ? 'POSITION_OWNER_SUM_EXCEEDS_HELD'
                    : 'BROKER_HELD_BELOW_AUTOPILOT_MANAGED',
                detail: `포지션 소유자 불변식 위반(${code}): 브로커 실보유(${brokerHeldQty}주) < autopilot 관리 수량(${effectiveViolatingManagedQty}주)`,
              });
              continue;
            }
            // #2-c 검사 1과 대칭인 Fail-Closed 방어 가드: 무장 해제 상태의 전량 외부 청산(held=0·probation=0·매도증분=0·!armed)만 예외로 두고,
            // 무장 중(autopilotArmed)이거나 일부 매도 체결만 존재하는(incrementalSellQty > 0) 미설명 잔고 부족·소실은 누락 없이 차단한다.
            if (
              unclampedManagedQty + owners.probation > brokerHeldQty &&
              (brokerHeldQty > 0 || owners.probation > 0 || autopilotArmed || incrementalSellQty > 0)
            ) {
              issues.push({
                code,
                reasonCode: 'POSITION_OWNER_SUM_EXCEEDS_HELD',
                detail: `포지션 소유자 합계 초과(${code}): autopilot(${effectiveViolatingManagedQty}주)+probation(${owners.probation}주) > 브로커 실보유(${brokerHeldQty}주)`,
              });
              continue;
            }
          }
        }
      } else {
        // 첫 진입(baseManagedQty === 0, 잔고 0주 포함)에서 당일 신규 자율 매수가 연속 2회 이상 잔고에 전혀 반영되지 않는 지속 불일치 차단
        let todayOnlyBuyQty = 0;
        for (const detail of Object.values(fillSnap.apBuyDetails)) {
          if (detail.date === todayCompact) {
            todayOnlyBuyQty += detail.qty;
          }
        }
        let todayOnlySellQty = 0;
        for (const detail of Object.values(fillSnap.sellDetails)) {
          if (detail.date === todayCompact) {
            todayOnlySellQty += detail.qty;
          }
        }
        const todayNetApQty = Math.max(0, todayOnlyBuyQty - todayOnlySellQty);
        if (todayNetApQty + owners.probation <= brokerHeldQty) {
          if (prevPendingShortfall) {
            this.pendingBuyShortfallBySymbol.delete(pendingShortfallKey);
          }
        } else if (todayOnlyBuyQty > 0) {
          if (prevPendingShortfall && prevPendingShortfall.dayCompact === todayCompact) {
            const sellsSincePrev = this.resolveIncrementalSellEvents(
              fillSnap.sellDetails,
              prevPendingShortfall.sellFillsSnapshot,
            ).reduce((s, ev) => s + ev.qty, 0);
            const requiredFromPrev = Math.max(
              0,
              prevPendingShortfall.requiredManagedQty - sellsSincePrev,
            );
            if (
              requiredFromPrev + owners.probation > brokerHeldQty &&
              (brokerHeldQty > 0 || owners.probation > 0 || autopilotArmed || todayOnlySellQty > 0)
            ) {
              issues.push({
                code,
                reasonCode:
                  brokerHeldQty === 0 || requiredFromPrev <= brokerHeldQty
                    ? 'POSITION_OWNER_SUM_EXCEEDS_HELD'
                    : 'BROKER_HELD_BELOW_AUTOPILOT_MANAGED',
                detail:
                  brokerHeldQty > 0 && requiredFromPrev > brokerHeldQty
                    ? `포지션 소유자 불변식 위반(${code}): 브로커 실보유(${brokerHeldQty}주) < autopilot 관리 수량(${requiredFromPrev}주)`
                    : `포지션 소유자 합계 초과(${code}): autopilot(${requiredFromPrev}주)+probation(${owners.probation}주) > 브로커 실보유(${brokerHeldQty}주)`,
              });
              continue;
            }
          }
          this.pendingBuyShortfallBySymbol.set(pendingShortfallKey, {
            dayCompact: todayCompact,
            requiredManagedQty: todayNetApQty,
            sellFillsSnapshot: { ...fillSnap.sellFills },
          });
        }
      }

      // 불변식 #2-d: 기반영 매도 커서 이후 미반영 매도만 차감한 뒤(과거 거래일 미흡수 자율 매수 포함, 당일 일시 매수 지연 제외)
      // SUM(owner.qty) > brokerHeldQty인 경우(brokerHeldQty === 0 부분 매도 소실 포함)
      if (owners.total + pastDayUnabsorbedApBuyForOwnerSum > brokerHeldQty) {
        const ownerDay = isoToKstCompact(owners.latestUpdatedAt);
        const coveredOk =
          ownerDay === null || (!rangeMeta?.rangeQueryFailed && ownerDay >= coveredFromCompact);
        if (coveredOk) {
          const ownerCursor = this.positionOwnerSyncCursor(accountFingerprint, code);
          const appliedSellFills =
            ownerCursor !== null
              ? ownerCursor.sellFills
              : owners.latestUpdatedAt
                ? this.resolveLegacyMigrationBaseline(
                    accountFingerprint,
                    code,
                    owners.latestUpdatedAt,
                    fillSnap,
                  ).sellFills
                : {};
          const unappliedSells = this.resolveIncrementalSellEvents(
            fillSnap.sellDetails,
            appliedSellFills,
          ).reduce((s, ev) => s + ev.qty, 0);
          const excess =
            owners.total + pastDayUnabsorbedApBuyForOwnerSum - unappliedSells - brokerHeldQty;
          if (excess > 0 && (brokerHeldQty > 0 || autopilotArmed || unappliedSells > 0)) {
            if (
              ownerCursor !== null &&
              !justReanchoredCodes?.has(code) &&
              !codeVerifiedAfterOrders &&
              ownerCursor.seedSellAllowance > 0 &&
              excess <= ownerCursor.seedSellAllowance
            ) {
              this.updatePositionOwnerSeedGraceInTx(accountFingerprint, code, {
                armed: false,
                sellAllowance: ownerCursor.seedSellAllowance,
                contradictionStrike: 1,
              });
              outDeferredGrace?.push({
                code,
                detail: `사후 잔고 미검증 시드 대조 필요(reconcile_required / unverified_seed, ${code}): 로컬 소유자 합계(${owners.total}주) > 브로커 실보유(${brokerHeldQty}주) · 확정 대조 전까지 소유자 동결 및 신규 매수 보류`,
              });
              continue;
            }
            if (
              brokerHeldQty > 0 &&
              ownerCursor !== null &&
              !justReanchoredCodes?.has(code) &&
              ownerCursor.seedGraceArmed &&
              ownerCursor.contradictionStrike === 0
            ) {
              this.updatePositionOwnerSeedGraceInTx(accountFingerprint, code, {
                armed: false,
                sellAllowance: 0,
                contradictionStrike: 1,
              });
              outDeferredGrace?.push({
                code,
                detail: `첫 시드·재앵커링 직후 1회차 소유자 합계 초과 동결·유예(${code}): 로컬 소유자 합계(${owners.total}주) > 브로커 실보유(${brokerHeldQty}주) · 신규 매수 임시 보류 및 연속 2회차 미해소 시 즉시 잠금`,
              });
              continue;
            }
            issues.push({
              code,
              reasonCode: 'POSITION_OWNER_SUM_EXCEEDS_HELD',
              detail: `포지션 소유자 합계 초과(${code}): 로컬 소유자 합계(${owners.total}주) - 입증 매도 차분(${unappliedSells}주) > 브로커 실보유(${brokerHeldQty}주)`,
            });
            continue;
          }
        }
      }

      if (!justReanchoredCodes?.has(code)) {
        const currentCursor = this.positionOwnerSyncCursor(accountFingerprint, code);
        if (
          currentCursor !== null &&
          (currentCursor.seedGraceArmed ||
            currentCursor.seedSellAllowance > 0 ||
            currentCursor.contradictionStrike > 0)
        ) {
          this.updatePositionOwnerSeedGraceInTx(accountFingerprint, code, {
            armed: false,
            sellAllowance: 0,
            contradictionStrike: 0,
          });
        }
      }
    }

    return issues;
  }

  /**
   * 단일 대조 트랜잭션 안에서 모순이 없는 종목들의 `position_owners`(`autopilot` / `manual` / `probation`) 및
   * 매도 반영 커서(`position_owner_sync_cursors`)를 최신 브로커 잔고·체결과 100% 동치 상태로 원자 동기화한다.
   */
  syncPositionOwnersWithBalanceInTx(params: {
    accountFingerprint: string;
    heldPositions: readonly { code: string; qty: number }[];
    brokerOrders?: readonly BrokerOrder[];
    balanceVerifiedAfterOrders?: boolean;
    verifiedAfterOrdersCodes?: ReadonlySet<string>;
    contradictedCodes?: ReadonlySet<string>;
    seedUntrackedHoldings?: boolean;
    preReconcileState?: ReadonlyMap<
      string,
      {
        owners: SymbolPositionOwners;
        cursor: PositionOwnerSyncCursorSnapshot | null;
      }
    >;
    nowIso: string;
  }): void {
    const {
      accountFingerprint,
      heldPositions,
      brokerOrders,
      balanceVerifiedAfterOrders = false,
      verifiedAfterOrdersCodes,
      contradictedCodes,
      seedUntrackedHoldings = true,
      preReconcileState,
      nowIso,
    } = params;
    const heldByCode = new Map<string, number>();
    for (const p of heldPositions) {
      if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
        heldByCode.set(p.code, Math.max(0, Math.floor(p.qty)));
      }
    }
    const posByCode = new Map(this.autopilotPositions(accountFingerprint).map((p) => [p.code, p]));
    const existingOwnerCodes = new Set(this.positionOwners(accountFingerprint).map((r) => r.code));
    const allCodes = new Set<string>([
      ...(seedUntrackedHoldings ? heldByCode.keys() : []),
      ...posByCode.keys(),
      ...existingOwnerCodes,
      ...(preReconcileState ? preReconcileState.keys() : []),
    ]);

    for (const code of allCodes) {
      if (contradictedCodes?.has(code)) continue;
      const preEntry = preReconcileState?.get(code);
      const prevOwners = preEntry
        ? preEntry.owners
        : this.symbolPositionOwners(accountFingerprint, code);
      const priorCursor = preEntry
        ? preEntry.cursor
        : this.positionOwnerSyncCursor(accountFingerprint, code);
      const heldQty = heldByCode.get(code) ?? 0;
      const pos = posByCode.get(code);
      const apQty = pos
        ? pos.managedByAutopilot
          ? Math.min(heldQty, Math.max(0, Math.trunc(pos.managedQty ?? pos.qty)))
          : 0
        : 0;
      this.syncSymbolPositionOwnersFromAutopilotInTx(accountFingerprint, code, heldQty, apQty, nowIso);
      const probationQty = this.positionOwnerQty(accountFingerprint, code, 'probation');
      if (heldQty <= 0 && apQty <= 0 && probationQty <= 0) {
        this.deletePositionOwnerSyncCursorInTx(accountFingerprint, code);
      } else {
        this.advancePositionOwnerSyncCursorInTx({
          accountFingerprint,
          code,
          prevOwners,
          priorCursorOverride: priorCursor,
          nextHeldQty: Math.max(heldQty, apQty + probationQty),
          brokerOrders,
          balanceVerifiedAfterOrders,
          verifiedAfterOrdersCodes,
          nowIso,
        });
      }
    }
  }

  private nextAutopilotSeqInTx(counterKey: 'price_obs_seq' | 'position_generation'): number {
    this.db
      .prepare(
        `INSERT INTO autopilot_monotonic_counters (counter_key, seq)
         VALUES (?, 1)
         ON CONFLICT(counter_key) DO UPDATE SET seq = autopilot_monotonic_counters.seq + 1`,
      )
      .run(counterKey);
    const row = this.db
      .prepare('SELECT seq FROM autopilot_monotonic_counters WHERE counter_key = ?')
      .get(counterKey) as { seq?: unknown } | undefined;
    return Math.max(1, Math.trunc(Number(row?.seq ?? 1)));
  }

  currentAutopilotPriceObsSeq(): number {
    const row = this.db
      .prepare("SELECT seq FROM autopilot_monotonic_counters WHERE counter_key = 'price_obs_seq'")
      .get() as { seq?: unknown } | undefined;
    const n = Number(row?.seq ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }

  autopilotPosition(account: string, code: string): PaperAutopilotPositionState | null {
    const row = this.db
      .prepare('SELECT body FROM autopilot_positions WHERE account=? AND code=?')
      .get(account, code) as { body?: unknown } | undefined;
    if (!row?.body) return null;
    return paperAutopilotPositionStateSchema.parse(JSON.parse(String(row.body)));
  }

  autopilotPositions(account: string): PaperAutopilotPositionState[] {
    return this.db
      .prepare('SELECT body FROM autopilot_positions WHERE account=? ORDER BY code')
      .all(account)
      .map((row) => paperAutopilotPositionStateSchema.parse(JSON.parse(String(row.body))));
  }
  saveAutopilotPosition(
    account: string,
    position: PaperAutopilotPositionState,
    options?: { syncOwners?: boolean; bumpPriceObsSeq?: boolean },
  ): PaperAutopilotPositionState {
    const validated = paperAutopilotPositionStateSchema.parse(position);
    const normalizedManagedQty = validated.managedByAutopilot
      ? Math.min(validated.qty, Math.max(0, Math.trunc(validated.managedQty ?? validated.qty)))
      : 0;
    const effectiveManaged = normalizedManagedQty > 0 && validated.managedByAutopilot;
    let saved!: PaperAutopilotPositionState;
    const apply = () => {
      const existingPos = this.autopilotPosition(account, validated.code);
      const wasActiveManaged =
        existingPos !== null &&
        existingPos.qty > 0 &&
        existingPos.managedByAutopilot &&
        (existingPos.managedQty ?? existingPos.qty) > 0;
      const wasActiveAny = existingPos !== null && existingPos.qty > 0;
      const positionGeneration = effectiveManaged
        ? wasActiveManaged && existingPos.positionGeneration !== undefined
          ? existingPos.positionGeneration
          : this.nextAutopilotSeqInTx('position_generation')
        : wasActiveAny && existingPos.positionGeneration !== undefined
          ? existingPos.positionGeneration
          : this.nextAutopilotSeqInTx('position_generation');
      const priceObsSeq =
        options?.bumpPriceObsSeq === false && existingPos?.priceObsSeq !== undefined
          ? existingPos.priceObsSeq
          : this.nextAutopilotSeqInTx('price_obs_seq');
      const persisted: PaperAutopilotPositionState = {
        ...validated,
        managedByAutopilot: effectiveManaged,
        managedQty: effectiveManaged ? normalizedManagedQty : 0,
        positionGeneration,
        priceObsSeq,
      };
      this.db
        .prepare(
          `INSERT INTO autopilot_positions (account, code, body, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(account, code) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at`,
        )
        .run(account, persisted.code, JSON.stringify(persisted), persisted.updatedAt);
      if (options?.syncOwners !== false) {
        const prevOwners = this.symbolPositionOwners(account, persisted.code);
        this.syncSymbolPositionOwnersFromAutopilotInTx(
          account,
          persisted.code,
          persisted.qty,
          persisted.managedQty ?? 0,
          persisted.updatedAt,
        );
        const nextOwners = this.symbolPositionOwners(account, persisted.code);
        if (nextOwners.total <= 0) {
          this.deletePositionOwnerSyncCursorInTx(account, persisted.code);
        } else {
          this.advancePositionOwnerSyncCursorInTx({
            accountFingerprint: account,
            code: persisted.code,
            prevOwners,
            nextHeldQty: nextOwners.total,
            brokerOrders: undefined,
            nowIso: persisted.updatedAt,
          });
        }
      }
      saved = persisted;
    };
    if (this.db.isTransaction) {
      apply();
    } else {
      this.runInImmediateTx(apply);
    }
    return saved;
  }

  /**
   * 기존 활성 `autopilot_positions` 행에 대해서만 가격·고가·손절선·시세 관측 메타를 조건부 갱신한다(`R7 Major 3` + `Blocker 2`).
   * - 행이 삭제되었거나 수량(`qty` / `managedQty` / `position_owners[autopilot]`)이 0주인 경우 절대 재생성(`INSERT`)하지 않고 `null`을 반환한다.
   * - `checkGeneration`이 활성화된 경우 포지션 개설 세대(`positionGeneration`)가 불일치하면(청산 후 재개설 등) 갱신을 건너뛰고 `null`을 반환한다.
   * - `expectedMaxPriceObsSeq`가 지정된 경우 시세 조회 도중 더 최신 원장 관측이 반영되었으면(`priceObsSeq > expectedMaxPriceObsSeq`) `null`을 반환한다.
   * - 수량·소유자 원장(`position_owners`)은 단 1주도 다시 쓰지 않아 전량 매도 포지션 부활을 구조적으로 불가능하게 만든다.
   */
  updateExistingAutopilotPositionMarketState(params: {
    account: string;
    code: string;
    checkGeneration?: boolean;
    expectedGeneration?: number;
    expectedMaxPriceObsSeq?: number;
    requireManaged?: boolean;
    computeNext: (latestDbPos: PaperAutopilotPositionState) => PaperAutopilotPositionState | null;
  }): PaperAutopilotPositionState | null {
    const {
      account,
      code,
      checkGeneration = false,
      expectedGeneration,
      expectedMaxPriceObsSeq,
      requireManaged = true,
      computeNext,
    } = params;

    let result: PaperAutopilotPositionState | null = null;
    const apply = () => {
      const latestDbPos = this.autopilotPosition(account, code);
      if (!latestDbPos || latestDbPos.qty <= 0) {
        return;
      }
      const latestManagedQty = latestDbPos.managedByAutopilot
        ? Math.min(latestDbPos.qty, Math.max(0, Math.trunc(latestDbPos.managedQty ?? latestDbPos.qty)))
        : 0;
      if (requireManaged) {
        if (
          !latestDbPos.managedByAutopilot ||
          latestManagedQty <= 0 ||
          this.positionOwnerQty(account, code, 'autopilot') <= 0
        ) {
          return;
        }
      }
      if (checkGeneration && latestDbPos.positionGeneration !== expectedGeneration) {
        return;
      }
      if (
        expectedMaxPriceObsSeq !== undefined &&
        (latestDbPos.priceObsSeq ?? 0) > expectedMaxPriceObsSeq
      ) {
        return;
      }
      const candidate = computeNext(latestDbPos);
      if (!candidate) {
        return;
      }
      const validated = paperAutopilotPositionStateSchema.parse(candidate);
      const nextPriceObsSeq = this.nextAutopilotSeqInTx('price_obs_seq');
      const persisted: PaperAutopilotPositionState = {
        ...validated,
        code: latestDbPos.code,
        qty: latestDbPos.qty,
        sellableQty: latestDbPos.sellableQty,
        managedByAutopilot: latestDbPos.managedByAutopilot,
        managedQty: latestManagedQty,
        ...(latestDbPos.positionGeneration !== undefined
          ? { positionGeneration: latestDbPos.positionGeneration }
          : {}),
        priceObsSeq: nextPriceObsSeq,
      };
      const updateRes = this.db
        .prepare('UPDATE autopilot_positions SET body=?, updated_at=? WHERE account=? AND code=?')
        .run(JSON.stringify(persisted), persisted.updatedAt, account, latestDbPos.code);
      if (Number(updateRes.changes ?? 0) > 0) {
        result = persisted;
      }
    };
    if (this.db.isTransaction) {
      apply();
    } else {
      this.runInImmediateTx(apply);
    }
    return result;
  }
  replaceAutopilotPositions(
    account: string,
    positions: PaperAutopilotPositionState[],
    options?: {
      sealUnheldHistoricalClaims?: boolean;
      preserveAllTracking?: boolean;
      preserveFrozenTrackingCodes?: ReadonlySet<string>;
      contradictedCodes?: ReadonlySet<string>;
      bumpPriceObsSeq?: boolean;
      trackingByCode?: ReadonlyMap<
        string,
        {
          managedQty: number;
          sellFills: Record<string, number>;
          apBuyFills: Record<string, number>;
        }
      >;
    },
  ) {
    const nowIso = new Date().toISOString();
    this.runInImmediateTx(() => {
      const priorList = this.autopilotPositions(account);
      const keep = new Set(positions.map((p) => p.code));
      for (const existing of priorList) {
        if (options?.contradictedCodes?.has(existing.code)) continue;
        if (!keep.has(existing.code)) {
          const prevOwners = this.symbolPositionOwners(account, existing.code);
          this.db.prepare('DELETE FROM autopilot_positions WHERE account=? AND code=?').run(account, existing.code);
          this.syncSymbolPositionOwnersFromAutopilotInTx(account, existing.code, 0, 0, nowIso);
          const probationRem = this.positionOwnerQty(account, existing.code, 'probation');
          if (probationRem <= 0) {
            this.deletePositionOwnerSyncCursorInTx(account, existing.code);
          } else {
            this.advancePositionOwnerSyncCursorInTx({
              accountFingerprint: account,
              code: existing.code,
              prevOwners,
              nextHeldQty: probationRem,
              brokerOrders: undefined,
              nowIso,
            });
          }
          if (!options?.preserveAllTracking) {
            this.markAutopilotPositionClosedInTx(account, existing.code, nowIso);
          }
        }
      }
      if (options?.sealUnheldHistoricalClaims && !options?.preserveAllTracking) {
        const claimCodes = this.db
          .prepare("SELECT DISTINCT code FROM autopilot_claims WHERE account=? AND side='buy'")
          .all(account)
          .map((r) => String(r.code));
        for (const claimCode of claimCodes) {
          if (options?.contradictedCodes?.has(claimCode)) continue;
          if (!keep.has(claimCode)) {
            this.markAutopilotPositionClosedInTx(account, claimCode, nowIso);
          }
        }
      }
      for (const pos of positions) {
        if (options?.contradictedCodes?.has(pos.code)) continue;
        const preserveCheckpoint =
          Boolean(options?.preserveAllTracking) ||
          Boolean(options?.preserveFrozenTrackingCodes?.has(pos.code)) ||
          !options?.trackingByCode;
        if (preserveCheckpoint) {
          // 정책 수정 등 비-관측 경로에서는 빈 체결 기준 행을 새로 시드하지 않고, 기존 추적 행이 있을 때만 그 동결·체크포인트 메타를 불변 보존한다.
          this.saveAutopilotPosition(account, pos, { bumpPriceObsSeq: options?.bumpPriceObsSeq });
          continue;
        }
        this.saveAutopilotPosition(account, pos, { bumpPriceObsSeq: options?.bumpPriceObsSeq });
        if (options.trackingByCode?.has(pos.code)) {
          const tr = options.trackingByCode.get(pos.code)!;
          this.db
            .prepare(
              `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(account, code) DO UPDATE SET
                 managed_qty = excluded.managed_qty,
                 sell_fills_json = excluded.sell_fills_json,
                 ap_buy_fills_json = excluded.ap_buy_fills_json,
                 updated_at = excluded.updated_at`,
            )
            .run(
              account,
              pos.code,
              pos.managedByAutopilot ? Math.max(0, Math.trunc(tr.managedQty)) : 0,
              JSON.stringify(tr.sellFills),
              JSON.stringify(tr.apBuyFills),
              pos.updatedAt,
            );
        }
      }
    });
  }
  /**
   * 비가동(disarmed) 상태에서 계좌 잔고·당일/구간 주문 대조 시
   * 보유 0이 된 포지션을 제거하고, 관측 공백 초과·범위 손상·전량 매도 후 외부 재매수 포지션을 Fail-Closed 처리한다.
   */
  reconcileDisarmedAutopilotPositions(
    account: string,
    heldPositions: readonly { code: string; qty: number }[],
    nowIso: string,
    brokerOrders?: readonly BrokerOrder[],
    rangeMeta?: AutopilotRangeReconcileMeta,
    contradictedCodes?: ReadonlySet<string>,
  ): { gapReleasedCodes: string[]; frozenIncompleteCodes: string[] } {
    const gapReleasedCodes: string[] = [];
    const frozenIncompleteCodes: string[] = [];
    const activeHeld = new Map<string, number>();
    for (const p of heldPositions) {
      if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
        activeHeld.set(p.code, Math.floor(p.qty));
      }
    }
    const existing = this.autopilotPositions(account);
    if (existing.length === 0) {
      return { gapReleasedCodes, frozenIncompleteCodes };
    }

    const nowMs = Date.parse(nowIso);
    const todayCompact =
      rangeMeta?.todayCompact ??
      (Number.isFinite(nowMs)
        ? new Date(nowMs + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '')
        : koreaDate());

    this.runInImmediateTx(() => {
      for (const pos of existing) {
        if (contradictedCodes?.has(pos.code)) continue;
        const heldQty = activeHeld.get(pos.code) ?? 0;
        if (heldQty <= 0) {
          const prevOwners = this.symbolPositionOwners(account, pos.code);
          this.db.prepare('DELETE FROM autopilot_positions WHERE account=? AND code=?').run(account, pos.code);
          this.syncSymbolPositionOwnersFromAutopilotInTx(account, pos.code, 0, 0, nowIso);
          const probationRem = this.positionOwnerQty(account, pos.code, 'probation');
          if (probationRem <= 0) {
            this.deletePositionOwnerSyncCursorInTx(account, pos.code);
          } else {
            this.advancePositionOwnerSyncCursorInTx({
              accountFingerprint: account,
              code: pos.code,
              prevOwners,
              nextHeldQty: probationRem,
              brokerOrders,
              nowIso,
            });
          }
          this.markAutopilotPositionClosedInTx(account, pos.code, nowIso);
          continue;
        }
        const tracking = this.autopilotPositionTracking(account, pos.code);
        const hasPendingOrActiveManaged =
          pos.managedByAutopilot || (tracking !== null && tracking.managedQty > 0);
        if (!hasPendingOrActiveManaged) {
          this.saveAutopilotPosition(account, {
            ...pos,
            qty: heldQty,
            managedQty: 0,
            managedByAutopilot: false,
            updatedAt: nowIso,
          });
          continue;
        }

        const lastObsCompact = this.lastVerifiedPositionObsDateCompact(pos, tracking);
        if (lastObsCompact !== null && lastObsCompact < todayCompact) {
          const coveredFrom = rangeMeta?.coveredFromCompact ?? todayCompact;
          if (rangeMeta?.rangeQueryFailed || lastObsCompact < coveredFrom) {
            // 결함 A: 조회 창 초과 미조회 공백 또는 범위 조회 실패 시 Fail-Closed 안전 해제
            this.markAutopilotPositionClosedInTx(account, pos.code, nowIso);
            this.saveAutopilotPosition(account, {
              ...pos,
              qty: heldQty,
              managedQty: 0,
              managedByAutopilot: false,
              updatedAt: nowIso,
            });
            gapReleasedCodes.push(pos.code);
            continue;
          }
          if (rangeMeta?.hasInconsistentHistoricalRows) {
            // 결함 B: 범위 조회에 손상(quantityInconsistent) 행이 포함되면 tracking(lastObservedDate)은 전진시키지 않고 포지션만 Fail-Closed 일시 해제
            if (!tracking) {
              const fallbackManaged = pos.managedQty ?? pos.qty;
              const lastIso = `${lastObsCompact.slice(0, 4)}-${lastObsCompact.slice(4, 6)}-${lastObsCompact.slice(6, 8)}T06:00:00.000Z`;
              const legacyBase = this.resolveLegacyMigrationBaseline(
                account,
                pos.code,
                pos.updatedAt,
                this.computeSymbolOrderFillSnapshot(account, pos.code, brokerOrders),
              );
              this.db
                .prepare(
                  `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(account, code) DO NOTHING`,
                )
                .run(
                  account,
                  pos.code,
                  Math.max(0, Math.trunc(fallbackManaged)),
                  JSON.stringify(legacyBase.sellFills),
                  JSON.stringify(legacyBase.apBuyFills),
                  lastIso,
                );
            }
            this.saveAutopilotPosition(account, {
              ...pos,
              qty: heldQty,
              managedQty: 0,
              managedByAutopilot: false,
              updatedAt: nowIso,
            });
            frozenIncompleteCodes.push(pos.code);
            continue;
          }
        }

        const snap = this.computeSymbolOrderFillSnapshot(account, pos.code, brokerOrders);
        const baseManagedQty = tracking
          ? tracking.managedQty
          : pos.managedQty !== undefined
            ? pos.managedQty
            : pos.qty;
        const {
          nextManagedQty: survivingManagedQty,
          nextApBuyFills,
          nextSellFills,
        } = this.resolveAutopilotManagedReconcile({
          account,
          code: pos.code,
          heldQty,
          priorAccountQty: pos.qty,
          baseManagedQty,
          priorSellFills: tracking?.sellFills,
          priorApBuyFills: tracking?.apBuyFills,
          legacyPriorUpdatedAt: tracking ? undefined : pos.updatedAt,
          todayCompact,
          brokerOrders,
          rangeMeta,
          fillSnap: snap,
        });
        if (survivingManagedQty <= 0) {
          this.markAutopilotPositionClosedInTx(account, pos.code, nowIso);
          this.saveAutopilotPosition(account, {
            ...pos,
            qty: heldQty,
            managedQty: 0,
            managedByAutopilot: false,
            updatedAt: nowIso,
          });
        } else {
          this.saveAutopilotPosition(account, {
            ...pos,
            qty: heldQty,
            managedQty: survivingManagedQty,
            managedByAutopilot: true,
            updatedAt: nowIso,
          });
          this.db
            .prepare(
              `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(account, code) DO UPDATE SET
                 managed_qty = excluded.managed_qty,
                 sell_fills_json = excluded.sell_fills_json,
                 ap_buy_fills_json = excluded.ap_buy_fills_json,
                 updated_at = excluded.updated_at`,
            )
            .run(
              account,
              pos.code,
              survivingManagedQty,
              JSON.stringify(nextSellFills),
              JSON.stringify(nextApBuyFills),
              nowIso,
            );
        }
      }
    });
    if (gapReleasedCodes.length > 0) {
      this.update((state) =>
        record(
          state,
          '이월 포지션 관측 공백 안전 해제',
          `직전 관측일 이후 브로커 체결 조회 공백이 확인된 종목(${gapReleasedCodes.join(', ')})을 Fail-Closed 원칙에 따라 자동 손절 관리에서 해제했습니다. 계속 관리하려면 재가동 시 명시 재인수하세요.`,
          'warning',
        ),
      );
    }
    return { gapReleasedCodes, frozenIncompleteCodes };
  }
  /**
   * 비가동(disarmed) 상태에서도 계좌 잔고 대조 시 보유 수량이 0이 된 과거 포지션을 즉시 닫아
   * 이후 외부 수동 재매수가 과거 관리 상태로 오인되는 것을 차단한다.
   */
  pruneClosedAutopilotPositions(account: string, activeHeldCodes: ReadonlySet<string>, nowIso: string): void {
    const existing = this.autopilotPositions(account);
    const toRemove = existing.filter((p) => !activeHeldCodes.has(p.code));
    if (toRemove.length === 0) return;
    this.runInImmediateTx(() => {
      for (const closedPos of toRemove) {
        const prevOwners = this.symbolPositionOwners(account, closedPos.code);
        this.db.prepare('DELETE FROM autopilot_positions WHERE account=? AND code=?').run(account, closedPos.code);
        this.syncSymbolPositionOwnersFromAutopilotInTx(account, closedPos.code, 0, 0, nowIso);
        const probationRem = this.positionOwnerQty(account, closedPos.code, 'probation');
        if (probationRem <= 0) {
          this.deletePositionOwnerSyncCursorInTx(account, closedPos.code);
        } else {
          this.advancePositionOwnerSyncCursorInTx({
            accountFingerprint: account,
            code: closedPos.code,
            prevOwners,
            nextHeldQty: probationRem,
            brokerOrders: undefined,
            nowIso,
          });
        }
        this.markAutopilotPositionClosedInTx(account, closedPos.code, nowIso);
      }
    });
  }
  appendAutopilotEventInTx(account: string, event: PaperAutopilotEvent) {
    const validated = paperAutopilotEventSchema.parse(event);
    this.db
      .prepare('INSERT OR REPLACE INTO autopilot_events (id, account, day, created_at, body) VALUES (?, ?, ?, ?, ?)')
      .run(validated.id, account, validated.day, validated.at, JSON.stringify(validated));

    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM autopilot_events WHERE account=?')
      .get(account) as { cnt: number } | undefined;
    if (!countRow || countRow.cnt <= MAX_AUTOPILOT_EVENTS) {
      return;
    }

    // 200건 상한 초과 정리 시 저중요도 경고 스팸(`order_blocked`)이 `order_submitted`·`halted`·`loss_latched`·`ws_mode`·`armed`·`disarmed` 등
    // 핵심 감사·상태 전환 이벤트를 밀어내 증발시키지 않도록 핵심 이벤트 보존 쿼터(180건) + 최근 차단 이벤트 최소 창(20건) 양방향 공유 정책을 적용한다.
    // (`#453 N-2`: `workspaceSchemaHash` DDL 불변식을 깨지 않도록 신규 표현식 인덱스 추가 없이 기존 `autopilot_events_account_created` 인덱스를 타고
    //  SQLite 내부에서 `json_extract(body, '$.kind')` 스칼라만 추출해 201건 전체 JSON 문자열 V8 복사·역직렬화 비용을 제거한다.)
    const PROTECTED_EVENT_MIN_QUOTA = 180;
    const LOW_PRIORITY_EVENT_MIN_QUOTA = MAX_AUTOPILOT_EVENTS - PROTECTED_EVENT_MIN_QUOTA;
    const rows = this.db
      .prepare(
        `SELECT id,
                CASE WHEN json_valid(body) THEN json_extract(body, '$.kind') ELSE NULL END AS kind
         FROM autopilot_events
         WHERE account = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(account) as Array<{ id: string; kind: unknown }>;

    const protectedIds: string[] = [];
    const lowPriorityIds: string[] = [];
    for (const row of rows) {
      const kind = typeof row.kind === 'string' ? row.kind : 'order_blocked';
      if (kind === 'order_blocked') {
        lowPriorityIds.push(String(row.id));
      } else {
        protectedIds.push(String(row.id));
      }
    }

    let keepProtected: number;
    let keepLowPriority: number;
    if (protectedIds.length <= PROTECTED_EVENT_MIN_QUOTA) {
      keepProtected = protectedIds.length;
      keepLowPriority = MAX_AUTOPILOT_EVENTS - keepProtected;
    } else if (lowPriorityIds.length <= LOW_PRIORITY_EVENT_MIN_QUOTA) {
      keepLowPriority = lowPriorityIds.length;
      keepProtected = MAX_AUTOPILOT_EVENTS - keepLowPriority;
    } else {
      keepProtected = PROTECTED_EVENT_MIN_QUOTA;
      keepLowPriority = LOW_PRIORITY_EVENT_MIN_QUOTA;
    }

    const idsToDelete = [
      ...protectedIds.slice(keepProtected),
      ...lowPriorityIds.slice(keepLowPriority),
    ];
    if (idsToDelete.length > 0) {
      const delStmt = this.db.prepare('DELETE FROM autopilot_events WHERE account=? AND id=?');
      for (const delId of idsToDelete) {
        delStmt.run(account, delId);
      }
    }
  }
  appendAutopilotEvent(account: string, event: PaperAutopilotEvent) {
    if (this.db.isTransaction) {
      this.appendAutopilotEventInTx(account, event);
      return;
    }
    this.runInImmediateTx(() => {
      this.appendAutopilotEventInTx(account, event);
    });
  }
  autopilotEvents(account: string, limit = MAX_AUTOPILOT_EVENTS): PaperAutopilotEvent[] {
    const capped = Math.max(1, Math.min(MAX_AUTOPILOT_EVENTS, limit));
    return this.db
      .prepare('SELECT body FROM autopilot_events WHERE account=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(account, capped)
      .map((row) => paperAutopilotEventSchema.parse(JSON.parse(String(row.body))));
  }
  /**
   * SQLite `autopilot_daily_close.body` JSON을 역직렬화하고 `paperAutopilotDailyCloseSchema`(`z.strictObject`)로 검증한다.
   *
   * [롤백 시 `strictObject` 호환 메모 (`#417 n3` · `PR #418 m3, n2`)]
   * - 쓰기·외부 계약 경계(`saveAutopilotDailyClose*`, `updateAutopilotDailyCloseSync`, `paperAutopilotSnapshotSchema`)는
   *   `z.strictObject`를 그대로 유지하여 미선언 키 유입을 Fail-Closed로 거부한다.
   * - 저장소 읽기 경계에서는 `shared/paper-autopilot.ts`의 `paperAutopilotDailyCloseSchema.shape` 및
   *   `carriedPositions.element.shape`에서 직접 파생한 선언 키 집합만 투영한 뒤 엄격 타입 검증을 수행하여,
   *   스키마 드리프트 없이 코드 롤백(`prod:ctl rollback`) 후 `unrecognized_keys` 기동·조회 실패를 방지한다.
   * - 투영 읽기를 거친 레코드가 이후 동기화 상태 갱신(`updateAutopilotDailyCloseSync`, `saveSync` 대조, 기동 복구)으로
   *   재저장(`UPDATE autopilot_daily_close`)될 때는 현행 선언 필드만 직렬화되어 저장되고 차기 버전의 미선언 선택 필드는 함께 정리된다.
   * - 단, PR #411(`37ad38db`) 이전 구 바이너리는 읽기 투영 없이 구 `z.strictObject`를 직접 호출하므로,
   *   `syncRunId`·`syncCompletedAt`·`syncReasonCode`가 영속화된 뒤 `#411` 이전 릴리스로 되돌릴 때는 사전 백업 스냅샷 복원(`prod:ctl restore`)을 병행한다.
   */
  private parseStoredAutopilotDailyClose(rawBody: string): PaperAutopilotDailyClose {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return paperAutopilotDailyCloseSchema.parse(parsed);
    }
    const direct = paperAutopilotDailyCloseSchema.safeParse(parsed);
    if (direct.success) {
      return direct.data;
    }
    const projected: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!DAILY_CLOSE_ALLOWED_TOP_KEYS.has(key)) continue;
      if (key === 'carriedPositions' && Array.isArray(value)) {
        projected[key] = value.map((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
          const cleanItem: Record<string, unknown> = {};
          for (const [itemKey, itemVal] of Object.entries(item as Record<string, unknown>)) {
            if (DAILY_CLOSE_ALLOWED_CARRIED_KEYS.has(itemKey)) cleanItem[itemKey] = itemVal;
          }
          return cleanItem;
        });
      } else {
        projected[key] = value;
      }
    }
    return paperAutopilotDailyCloseSchema.parse(projected);
  }
  autopilotDailyClose(account: string, day: string): PaperAutopilotDailyClose | null {
    const row = this.db
      .prepare('SELECT body FROM autopilot_daily_close WHERE account=? AND day=?')
      .get(account, day);
    return row ? this.parseStoredAutopilotDailyClose(String(row.body)) : null;
  }
  /**
   * 지정 계좌의 일별 마감 스냅샷(`autopilot_daily_close`) 전체를 거래일 오름차순(`ORDER BY day ASC`)으로 읽기 전용 조회한다.
   */
  listAutopilotDailyCloses(account: string): PaperAutopilotDailyClose[] {
    const rows = this.db
      .prepare('SELECT body FROM autopilot_daily_close WHERE account = ? ORDER BY day ASC')
      .all(account) as { body: unknown }[];
    const parsed: PaperAutopilotDailyClose[] = [];
    for (const row of rows) {
      try {
        parsed.push(this.parseStoredAutopilotDailyClose(String(row.body)));
      } catch {
        // 손상된 단일 레코드가 전체 조회를 중단시키지 않도록 건너뛴다.
      }
    }
    return parsed;
  }
  latestPriorAutopilotDailyClose(account: string, currentDay: string): PaperAutopilotDailyClose | null {
    const prevTradingDay = previousKrxTradingDay(currentDay);
    if (!prevTradingDay) return null;
    const row = this.db
      .prepare('SELECT body FROM autopilot_daily_close WHERE account=? AND day=?')
      .get(account, prevTradingDay);
    if (!row) return null;
    const parsed = this.parseStoredAutopilotDailyClose(String(row.body));
    return parsed.completeness === 'complete' ? parsed : null;
  }
  saveAutopilotDailyClose(account: string, day: string, close: PaperAutopilotDailyClose, createdAt: string): boolean {
    const validated = paperAutopilotDailyCloseSchema.parse(close);
    const res = this.db
      .prepare('INSERT OR IGNORE INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
      .run(account, day, JSON.stringify(validated), createdAt);
    return res.changes === 1;
  }
  saveAutopilotDailyCloseWithJournal(params: {
    account: string;
    day: string;
    closeWithoutJournal: Omit<PaperAutopilotDailyClose, 'journalId'>;
    journalCode: string;
    journalText: string;
    createdAt: string;
  }): { inserted: boolean; record: PaperAutopilotDailyClose } {
    let mutatedWorkspace = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.autopilotDailyClose(params.account, params.day);
      if (existing) {
        this.db.exec('COMMIT');
        return { inserted: false, record: existing };
      }
      const state = this.read();
      const deterministicJournalId = `autopilot-close:${params.account.slice(0, 12)}:${params.day}`;
      const existingJournal = state.journal.find((j) => j.id === deterministicJournalId);
      let journalId: string | null = existingJournal ? existingJournal.id : null;
      if (!existingJournal && state.journal.length < 2_000) {
        state.journal.unshift({
          id: deterministicJournalId,
          date: params.createdAt,
          code: params.journalCode,
          text: params.journalText,
        });
        state.revision += 1;
        this.db.prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(state));
        mutatedWorkspace = true;
        journalId = deterministicJournalId;
      }
      const validated = paperAutopilotDailyCloseSchema.parse({
        ...params.closeWithoutJournal,
        journalId,
      });
      this.db
        .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
        .run(params.account, params.day, JSON.stringify(validated), params.createdAt);
      this.db.exec('COMMIT');
      if (mutatedWorkspace) {
        this.recordCommittedWorkspaceWrite();
      }
      return { inserted: true, record: validated };
    } catch (error) {
      this.workspaceCache = null;
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /**
   * `autopilot_daily_close` 레코드의 장후 시세 동기화 상태·완료 시각·사유 메타데이터만 원자적으로 갱신한다.
   * 평가손익·이월 포지션·일지 연결(`journalId`) 등 기존 마감 본문 필드는 불변 보존한다.
   */
  updateAutopilotDailyCloseSync(params: {
    account: string;
    day: string;
    syncTriggered?: boolean;
    syncStatus: string | null;
    syncRunId?: string | null;
    syncCompletedAt?: string | null;
    syncReasonCode?: string | null;
  }): PaperAutopilotDailyClose | null {
    return this.runInImmediateTx(() => {
      const existing = this.autopilotDailyClose(params.account, params.day);
      if (!existing) return null;
      const updated = paperAutopilotDailyCloseSchema.parse({
        ...existing,
        ...(params.syncTriggered !== undefined ? { syncTriggered: params.syncTriggered } : {}),
        syncStatus: params.syncStatus,
        ...(params.syncRunId !== undefined ? { syncRunId: params.syncRunId } : {}),
        ...(params.syncCompletedAt !== undefined ? { syncCompletedAt: params.syncCompletedAt } : {}),
        ...(params.syncReasonCode !== undefined ? { syncReasonCode: params.syncReasonCode } : {}),
      });
      this.db
        .prepare('UPDATE autopilot_daily_close SET body = ? WHERE account = ? AND day = ?')
        .run(JSON.stringify(updated), params.account, params.day);
      return updated;
    });
  }
  private reconcileAutopilotDailyCloseForSyncRun(r: SyncRun): void {
    if (r.status === 'running') return;
    const targetIsoDay = /^\d{8}$/.test(r.targetDate) ? isoDay(r.targetDate) : '';
    const rows = this.db
      .prepare(
        `SELECT account, day, body FROM autopilot_daily_close
         WHERE json_extract(body, '$.syncRunId') = ?
            OR (day = ? AND json_extract(body, '$.syncStatus') = 'running')`,
      )
      .all(r.runId, targetIsoDay) as Array<{ account: string; day: string; body: string }>;
    const fallbackIso = new Date().toISOString();
    for (const row of rows) {
      const rowSp = `sp_reconcile_close_row_${randomUUID().replaceAll('-', '')}`;
      this.db.exec(`SAVEPOINT ${rowSp}`);
      try {
        const existing = this.parseStoredAutopilotDailyClose(String(row.body));
        const exactRunMatch = existing.syncRunId === r.runId;
        if (exactRunMatch && existing.syncStatus !== 'running' && existing.syncCompletedAt) {
          this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
          continue;
        }
        let resolvedRun: SyncRun | null = null;
        if (exactRunMatch) {
          resolvedRun = r;
        } else if (
          !existing.syncRunId &&
          existing.day === targetIsoDay &&
          existing.syncStatus === 'running'
        ) {
          // [PR #418 m2] 레거시 행(syncRunId == null)은 findLegacyPostCloseSyncRun과 동일한 0 > 1 > 2 버킷 우선순위로 확정 대상을 선택한다.
          const preferred = this.findLegacyPostCloseSyncRun(r.targetDate, existing.completedAt);
          if (preferred && preferred.status !== 'running') {
            resolvedRun = preferred;
          }
        }
        if (!resolvedRun) {
          this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
          continue;
        }
        const safeCompletedAt =
          typeof resolvedRun.finishedAt === 'string' && !Number.isNaN(Date.parse(resolvedRun.finishedAt))
            ? new Date(Date.parse(resolvedRun.finishedAt)).toISOString()
            : fallbackIso;
        const safeRunId = (existing.syncRunId ?? resolvedRun.runId).slice(0, 80) || null;
        const safeReason = resolvedRun.reasonCode ? resolvedRun.reasonCode.slice(0, 80) : null;
        const updated = paperAutopilotDailyCloseSchema.parse({
          ...existing,
          syncStatus: resolvedRun.status,
          syncRunId: safeRunId,
          syncCompletedAt: safeCompletedAt,
          syncReasonCode: safeReason,
        });
        this.db
          .prepare('UPDATE autopilot_daily_close SET body = ? WHERE account = ? AND day = ?')
          .run(JSON.stringify(updated), String(row.account), String(row.day));
        this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
      } catch {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${rowSp}`);
        this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
      }
    }
  }
  private recoverRunningAutopilotDailyCloseSync(bootNowIso: string): void {
    let rows: Array<{ account: string; day: string; body: string }>;
    try {
      rows = this.db
        .prepare(
          `SELECT account, day, body FROM autopilot_daily_close
           WHERE json_extract(body, '$.syncStatus') = 'running'`,
        )
        .all() as Array<{ account: string; day: string; body: string }>;
    } catch {
      return;
    }
    if (rows.length === 0) return;
    try {
      this.runInImmediateTx(() => {
        for (const row of rows) {
          const rowSp = `sp_recover_close_row_${randomUUID().replaceAll('-', '')}`;
          this.db.exec(`SAVEPOINT ${rowSp}`);
          try {
            const existing = this.parseStoredAutopilotDailyClose(String(row.body));
            if (existing.syncStatus !== 'running') {
              this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
              continue;
            }
            let matchedRun: SyncRun | null = null;
            try {
              matchedRun = existing.syncRunId
                ? this.syncRunById(existing.syncRunId)
                : this.findLegacyPostCloseSyncRun(
                    existing.day.replaceAll('-', ''),
                    existing.completedAt,
                  );
            } catch {
              matchedRun = null;
            }
            const nextStatus =
              matchedRun && matchedRun.status !== 'running' ? matchedRun.status : 'interrupted';
            const rawReason =
              matchedRun && matchedRun.status !== 'running'
                ? (matchedRun.reasonCode ?? null)
                : 'SERVER_RESTART';
            const nextReason = rawReason ? rawReason.slice(0, 80) : null;
            const rawFinished =
              matchedRun && matchedRun.status !== 'running' ? matchedRun.finishedAt : null;
            const nextCompletedAt =
              typeof rawFinished === 'string' && !Number.isNaN(Date.parse(rawFinished))
                ? new Date(Date.parse(rawFinished)).toISOString()
                : bootNowIso;
            const rawRunId = existing.syncRunId ?? matchedRun?.runId ?? null;
            const safeRunId = rawRunId ? rawRunId.slice(0, 80) : null;
            const updated = paperAutopilotDailyCloseSchema.parse({
              ...existing,
              syncStatus: nextStatus,
              syncRunId: safeRunId,
              syncCompletedAt: nextCompletedAt,
              syncReasonCode: nextReason,
            });
            this.db
              .prepare('UPDATE autopilot_daily_close SET body = ? WHERE account = ? AND day = ?')
              .run(JSON.stringify(updated), String(row.account), String(row.day));
            this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
          } catch {
            this.db.exec(`ROLLBACK TO SAVEPOINT ${rowSp}`);
            this.db.exec(`RELEASE SAVEPOINT ${rowSp}`);
          }
        }
      });
    } catch {
      // 비정상 레거시 행이 존재하더라도 Store 생성자(서버 기동)는 절대 중단되지 않아야 한다.
    }
  }
  /**
   * 로컬 종목 마스터(`market_instruments` → `market_removed` → 워크스페이스 기본 `instruments`)에서
   * 동기적으로 주식(`'stock'`) 대 ETF·ETN(`'etf'`) 과세 구분을 판별한다.
   * 로컬 마스터 어디에서도 식별되지 않으면 `'unknown'`을 반환한다(세금 계산 시 보수적 주식 세율 적용).
   */
  resolveInstrumentAssetKind(code: string): 'stock' | 'etf' | 'unknown' {
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) return 'unknown';

    const parseMasterBody = (rawBody: unknown): 'stock' | 'etf' | null => {
      if (typeof rawBody !== 'string' || !rawBody) return null;
      try {
        const parsed = JSON.parse(rawBody) as { kind?: unknown; group?: unknown };
        if (parsed.kind === 'etf' || parsed.group === 'EF') return 'etf';
        if (parsed.kind === 'stock') return 'stock';
      } catch {
        // 손상된 마스터 행은 무시하고 폴백 탐색 계속
      }
      return null;
    };

    const masterRow = this.db
      .prepare('SELECT body FROM market_instruments WHERE code = ?')
      .get(cleanCode) as { body?: unknown } | undefined;
    const fromMaster = parseMasterBody(masterRow?.body);
    if (fromMaster) return fromMaster;

    const removedRow = this.db
      .prepare('SELECT body FROM market_removed WHERE code = ?')
      .get(cleanCode) as { body?: unknown } | undefined;
    const fromRemoved = parseMasterBody(removedRow?.body);
    if (fromRemoved) return fromRemoved;

    try {
      const state = this.db.isTransaction
        ? this.readWorkspaceUncached()
        : this.getWorkspaceCachedRef();
      const inst = state.instruments?.find((i) => i.code === cleanCode);
      if (inst?.market === 'ETF') return 'etf';
      if (inst?.market === 'KOSPI' || inst?.market === 'KOSDAQ') return 'stock';
    } catch {
      // 워크스페이스 파싱 실패 무시
    }

    return 'unknown';
  }

  private inferOrderSignalSourceInTx(
    requestId: string,
    strategyId?: string | null,
    hintedSignalSource?: unknown,
  ): 'strategy' | 'autopilot' | 'morning' | 'manual' {
    // 단일 출처 우선순위 규약(`server/order-history.ts` resolveOrigin과 완전 일치, `#472`):
    // `strategy` > `autopilot` > `morning` > `manual` (손상된 레거시 행의 하위 힌트가 상위 DB 청구 근거를 가리지 않도록 단계별 평가)
    if (strategyId || hintedSignalSource === 'strategy') return 'strategy';
    if (
      hintedSignalSource === 'autopilot' ||
      this.db.prepare('SELECT 1 FROM autopilot_claims WHERE request_id = ? LIMIT 1').get(requestId)
    ) {
      return 'autopilot';
    }
    if (
      hintedSignalSource === 'morning' ||
      this.db.prepare('SELECT 1 FROM morning_claim WHERE request = ? LIMIT 1').get(requestId) ||
      this.db.prepare('SELECT 1 FROM morning_signals WHERE request = ? LIMIT 1').get(requestId)
    ) {
      return 'morning';
    }
    return 'manual';
  }

  private mapBrokerExecutionRow(raw: Record<string, unknown>): BrokerExecutionRecord {
    return {
      id: Number(raw.id),
      accountFingerprint: String(raw.account_fingerprint),
      requestId: typeof raw.request_id === 'string' ? raw.request_id : null,
      tradeDate: String(raw.trade_date),
      organization: String(raw.organization ?? ''),
      brokerId: String(raw.broker_id),
      originalBrokerId: typeof raw.original_broker_id === 'string' ? raw.original_broker_id : null,
      code: String(raw.code),
      side: raw.side === 'sell' ? 'sell' : 'buy',
      assetKind:
        raw.asset_kind === 'etf'
          ? 'etf'
          : raw.asset_kind === 'stock'
            ? 'stock'
            : 'unknown',
      orderType: raw.order_type === 'market' ? 'market' : 'limit',
      orderPrice: Number(raw.order_price),
      cumFilledQty: Number(raw.cum_filled_qty),
      deltaFilledQty: Number(raw.delta_filled_qty),
      cumFilledAmtWon: Number(raw.cum_filled_amt_won),
      deltaFilledAmtWon: Number(raw.delta_filled_amt_won),
      derivedAvgPrice: Number(raw.derived_avg_price),
      priceSource: String(raw.price_source ?? 'derived_avg'),
      cumEstimatedFeeWon: Number(raw.cum_estimated_fee_won),
      deltaEstimatedFeeWon: Number(raw.delta_estimated_fee_won),
      cumEstimatedTaxWon: Number(raw.cum_estimated_tax_won),
      deltaEstimatedTaxWon: Number(raw.delta_estimated_tax_won),
      costSource: String(raw.cost_source ?? 'estimated'),
      decisionQuotePrice:
        typeof raw.decision_quote_price === 'number' && Number.isSafeInteger(raw.decision_quote_price)
          ? raw.decision_quote_price
          : null,
      decisionMidPrice:
        typeof raw.decision_mid_price === 'number' &&
        Number.isFinite(raw.decision_mid_price) &&
        raw.decision_mid_price > 0
          ? raw.decision_mid_price
          : null,
      decisionQuoteSource:
        raw.decision_quote_source === 'orderbook_ask1' ||
        raw.decision_quote_source === 'orderbook_bid1' ||
        raw.decision_quote_source === 'quote_last'
          ? raw.decision_quote_source
          : null,
      decisionQuoteUnavailableReason:
        raw.decision_quote_unavailable_reason === 'MANUAL_ORDER' ||
        raw.decision_quote_unavailable_reason === 'EXTERNAL_ORDER' ||
        raw.decision_quote_unavailable_reason === 'PRE_OPEN_OR_AUCTION' ||
        raw.decision_quote_unavailable_reason === 'ORDERBOOK_EMPTY' ||
        raw.decision_quote_unavailable_reason === 'LEGACY_ORDER'
          ? raw.decision_quote_unavailable_reason
          : null,
      strategyId: typeof raw.strategy_id === 'string' ? raw.strategy_id : null,
      signalSource: typeof raw.signal_source === 'string' ? raw.signal_source : null,
      observedAt: String(raw.observed_at),
      ...(typeof raw.first_observed_at === 'string' && raw.first_observed_at.length > 0
        ? { firstObservedAt: raw.first_observed_at }
        : {}),
    };
  }

  /**
   * 지정 계좌(생략 시 전체)의 정규화 체결 원장(`broker_executions`) 행들을 조회한다.
   */
  brokerExecutions(accountFingerprint?: string): BrokerExecutionRecord[] {
    const rows =
      accountFingerprint !== undefined
        ? (this.db
            .prepare(
              'SELECT * FROM broker_executions WHERE account_fingerprint = ? ORDER BY trade_date ASC, id ASC',
            )
            .all(accountFingerprint) as Record<string, unknown>[])
        : (this.db
            .prepare('SELECT * FROM broker_executions ORDER BY trade_date ASC, id ASC')
            .all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapBrokerExecutionRow(r));
  }

  /**
   * 지정 계좌(생략 시 전체)의 정규화 체결 원장(`broker_executions`)에서
   * 주문(`account_fingerprint`, `trade_date`, `organization`, `broker_id`)별 최신 누적 체결 스냅샷 1건씩만
   * 거래일·최초 체결 관측시각(`first_observed_at`) 오름차순으로 읽기 전용 조회한다.
   */
  listBrokerExecutions(accountFingerprint?: string): BrokerExecutionRecord[] {
    const rows =
      accountFingerprint !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *,
                   ROW_NUMBER() OVER (
                     PARTITION BY account_fingerprint, trade_date, organization, broker_id
                     ORDER BY cum_filled_qty DESC, id DESC
                   ) AS rn,
                   MIN(observed_at) OVER (
                     PARTITION BY account_fingerprint, trade_date, organization, broker_id
                   ) AS first_observed_at
                 FROM broker_executions
                 WHERE account_fingerprint = ?
               )
               WHERE rn = 1
               ORDER BY trade_date ASC, first_observed_at ASC, id ASC`,
            )
            .all(accountFingerprint) as Record<string, unknown>[])
        : (this.db
            .prepare(
              `SELECT * FROM (
                 SELECT *,
                   ROW_NUMBER() OVER (
                     PARTITION BY account_fingerprint, trade_date, organization, broker_id
                     ORDER BY cum_filled_qty DESC, id DESC
                   ) AS rn,
                   MIN(observed_at) OVER (
                     PARTITION BY account_fingerprint, trade_date, organization, broker_id
                   ) AS first_observed_at
                 FROM broker_executions
               )
               WHERE rn = 1
               ORDER BY trade_date ASC, first_observed_at ASC, id ASC`,
            )
            .all() as Record<string, unknown>[]);
    return rows.map((r) => this.mapBrokerExecutionRow(r));
  }

  /**
   * 로컬 주문(`requestId`)에 귀속된 `broker_executions` 행 중 최종 누적 스냅샷(`cum_filled_qty` 최댓값)을 반환한다.
   * 행이 존재하지 않으면 `null`을 반환한다.
   */
  latestBrokerExecutionForOrder(requestId: string): BrokerExecutionRecord | null {
    const row = this.db
      .prepare(
        'SELECT * FROM broker_executions WHERE request_id = ? ORDER BY cum_filled_qty DESC, id DESC LIMIT 1',
      )
      .get(requestId) as Record<string, unknown> | undefined;
    return row ? this.mapBrokerExecutionRow(row) : null;
  }

  /**
   * 지정 계좌·거래일(`YYYYMMDD`)의 정규화 체결 원장(`broker_executions`)에서
   * 주문(`organization`, `broker_id`)별 최신 누적 체결 스냅샷(`rn = 1`)만 읽기 전용 조회한다(`#480`).
   * `UNIQUE(account_fingerprint, trade_date, organization, broker_id, cum_filled_qty)` 제약으로 생성되는
   * `sqlite_autoindex_broker_executions_1` 선두 프리픽스를 활용하며 DDL 변경이 없다.
   */
  listLatestBrokerExecutionsByDay(
    accountFingerprint: string,
    tradeDate: string,
  ): BrokerExecutionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT *,
             ROW_NUMBER() OVER (
               PARTITION BY organization, broker_id
               ORDER BY cum_filled_qty DESC, id DESC
             ) AS rn
           FROM broker_executions
           WHERE account_fingerprint = ? AND trade_date = ?
         )
         WHERE rn = 1
         ORDER BY id ASC`,
      )
      .all(accountFingerprint, tradeDate) as Record<string, unknown>[];
    return rows.map((r) => this.mapBrokerExecutionRow(r));
  }

  /**
   * 체결 원장 누적·차분 모순 또는 포지션 소유자 모순(`reconcile_contradiction`) 감지 시
   * 계좌 신규 매수 Fail-Closed 플래그를 영속 잠금하고 신규 잠금 전이(`unlocked -> locked`) 여부를 반환한다.
   */
  latchExecutionContradictionBuyHaltInTx(params: {
    accountFingerprint: string;
    reason: string;
    tradeDate: string;
    brokerId: string;
    requestId?: string | null;
    nowIso: string;
  }): { newlyLocked: boolean } {
    const wasLocked = this.isExecutionContradictionBuyHalted(params.accountFingerprint);
    this.db
      .prepare(
        `INSERT INTO broker_execution_buy_halt
         (account_fingerprint, locked, reason, trade_date, broker_id, request_id, locked_at)
         VALUES (?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(account_fingerprint) DO UPDATE SET
           locked = 1,
           reason = excluded.reason,
           trade_date = excluded.trade_date,
           broker_id = excluded.broker_id,
           request_id = COALESCE(excluded.request_id, broker_execution_buy_halt.request_id),
           locked_at = excluded.locked_at`,
      )
      .run(
        params.accountFingerprint,
        params.reason,
        params.tradeDate,
        params.brokerId,
        params.requestId ?? null,
        params.nowIso,
      );
    return { newlyLocked: !wasLocked };
  }

  /**
   * 해당 계좌에 `paper_contradiction_guard`(체결·원장 모순 서명 가드) 활성 행이 남아 있는지 확인한다.
   */
  hasActivePaperContradictionGuard(accountFingerprint: string): boolean {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM paper_contradiction_guard WHERE account_fingerprint = ? OR account_fingerprint IS NULL LIMIT 1',
        )
        .get(accountFingerprint),
    );
  }

  /**
   * 해당 계좌에 체결 원장 누적·차분 모순으로 인한 신규 매수 Fail-Closed 잠금이 걸려 있는지 확인한다.
   */
  isExecutionContradictionBuyHalted(accountFingerprint: string): boolean {
    const row = this.db
      .prepare('SELECT locked FROM broker_execution_buy_halt WHERE account_fingerprint = ?')
      .get(accountFingerprint) as { locked?: unknown } | undefined;
    return Boolean(row && Number(row.locked) === 1);
  }

  /**
   * 체결 원장 모순으로 인한 계좌 신규 매수 차단 상세 정보를 조회한다.
   */
  executionContradictionBuyHalt(
    accountFingerprint: string,
  ): {
    locked: boolean;
    reason: string;
    tradeDate: string;
    brokerId: string;
    requestId: string | null;
    lockedAt: string;
  } | null {
    const row = this.db
      .prepare('SELECT * FROM broker_execution_buy_halt WHERE account_fingerprint = ?')
      .get(accountFingerprint) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      locked: Number(row.locked) === 1,
      reason: String(row.reason ?? ''),
      tradeDate: String(row.trade_date ?? ''),
      brokerId: String(row.broker_id ?? ''),
      requestId: typeof row.request_id === 'string' && row.request_id.length > 0 ? row.request_id : null,
      lockedAt: String(row.locked_at ?? ''),
    };
  }

  /**
   * 운영자 확인 사유와 함께 계좌 신규 매수 Fail-Closed 잠금을 수동 해제하고,
   * PR #348 Minor r1 보강으로서 해당 계좌의 DB 모순 서명 가드(`paper_contradiction_guard`)를 초기화하여
   * 이후 동일 모순 재발 시 경보·감사가 억제되지 않도록 보장한다(멱등).
   */
  clearExecutionContradictionBuyHaltInTx(params: {
    accountFingerprint: string;
    nowIso: string;
  }): {
    cleared: boolean;
    prior: {
      reason: string;
      tradeDate: string;
      brokerId: string;
      requestId: string | null;
      lockedAt: string;
    } | null;
  } {
    const existing = this.executionContradictionBuyHalt(params.accountFingerprint);
    for (const k of this.pendingBuyShortfallBySymbol.keys()) {
      if (k.startsWith(`${params.accountFingerprint}:`)) {
        this.pendingBuyShortfallBySymbol.delete(k);
      }
    }
    this.db
      .prepare('DELETE FROM broker_execution_zero_amt_grace WHERE account_fingerprint = ?')
      .run(params.accountFingerprint);
    if (!existing || !existing.locked) {
      return { cleared: false, prior: existing };
    }
    const hasOwnerGuard = Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM paper_contradiction_guard WHERE account_fingerprint = ? AND request_id LIKE 'owner:%' LIMIT 1",
        )
        .get(params.accountFingerprint),
    );
    const shouldReanchorOwners = existing.brokerId.startsWith('owner:') || hasOwnerGuard;
    this.db
      .prepare(
        'UPDATE broker_execution_buy_halt SET locked = 0, owner_reanchor_pending = ? WHERE account_fingerprint = ?',
      )
      .run(shouldReanchorOwners ? 1 : 0, params.accountFingerprint);
    this.db
      .prepare(
        'UPDATE position_owner_sync_cursors SET seed_grace_armed = 0, seed_sell_allowance = 0, contradiction_strike = 0 WHERE account_fingerprint = ?',
      )
      .run(params.accountFingerprint);
    this.db
      .prepare('DELETE FROM paper_contradiction_guard WHERE account_fingerprint = ?')
      .run(params.accountFingerprint);
    if (existing.requestId) {
      // 타 계좌의 레거시(account_fingerprint IS NULL) 가드는 건드리지 않고 현재 계좌 잠금을 유발한 requestId만 정밀 정리(n2)
      this.db
        .prepare(
          'DELETE FROM paper_contradiction_guard WHERE request_id = ? AND account_fingerprint IS NULL',
        )
        .run(existing.requestId);
    }
      return {
        cleared: true,
        prior: {
          reason: existing.reason,
          tradeDate: existing.tradeDate,
          brokerId: existing.brokerId,
          requestId: existing.requestId,
          lockedAt: existing.lockedAt,
        },
      };
  }

  /**
   * 운영자가 포지션 소유자 불변식 모순(`owner:*`)에 대해 `clearExecutionBuyHalt` 수동 해제를 수행한 직후
   * 첫 대조 회차에서 단 1회, 브로커 실보유 잔고(`heldPositions`)와 현재 체결 스냅샷 기준으로
   * 모순 종목의 `autopilot_positions`·`position_owners`·동기화 커서를 안전 재정렬해 영구 고착을 방지한다(`MJ-1`).
   */
  consumePendingPositionOwnerReanchorInTx(params: {
    accountFingerprint: string;
    heldPositions: readonly { code: string; qty: number }[];
    brokerOrders?: readonly BrokerOrder[];
    balanceVerifiedAfterOrders?: boolean;
    verifiedAfterOrdersCodes?: ReadonlySet<string>;
    nowIso: string;
  }): PositionOwnerReanchorEntry[] {
    const row = this.db
      .prepare(
        'SELECT owner_reanchor_pending FROM broker_execution_buy_halt WHERE account_fingerprint = ?',
      )
      .get(params.accountFingerprint) as { owner_reanchor_pending?: unknown } | undefined;
    if (!row || Number(row.owner_reanchor_pending ?? 0) !== 1) {
      return [];
    }
    this.db
      .prepare(
        'UPDATE broker_execution_buy_halt SET owner_reanchor_pending = 0 WHERE account_fingerprint = ?',
      )
      .run(params.accountFingerprint);
    for (const k of this.pendingBuyShortfallBySymbol.keys()) {
      if (k.startsWith(`${params.accountFingerprint}:`)) {
        this.pendingBuyShortfallBySymbol.delete(k);
      }
    }

    const heldByCode = new Map<string, number>();
    for (const p of params.heldPositions) {
      if (p.qty > 0 && /^\d{6}$/.test(p.code)) {
        heldByCode.set(p.code, Math.max(0, Math.floor(p.qty)));
      }
    }
    const posByCode = new Map(
      this.autopilotPositions(params.accountFingerprint).map((p) => [p.code, p]),
    );
    const ownerCodes = new Set(
      this.positionOwners(params.accountFingerprint).map((r) => r.code),
    );
    const allCodes = [...new Set<string>([
      ...heldByCode.keys(),
      ...posByCode.keys(),
      ...ownerCodes,
    ])].sort();
    const reanchoredEntries: PositionOwnerReanchorEntry[] = [];

    for (const code of allCodes) {
      const heldQty = heldByCode.get(code) ?? 0;
      const pos = posByCode.get(code);
      const owners = this.symbolPositionOwners(params.accountFingerprint, code);
      const beforeManagedQty = pos?.managedByAutopilot
        ? Math.max(0, Math.trunc(pos.managedQty ?? pos.qty))
        : owners.autopilot;
      const beforeOwners = {
        autopilot: owners.autopilot,
        manual: owners.manual,
        probation: owners.probation,
        total: owners.total,
      };
      const clampedProbation = Math.min(owners.probation, heldQty);
      if (clampedProbation !== owners.probation) {
        this.db
          .prepare(
            'UPDATE position_owners SET qty = ?, updated_at = ? WHERE account_fingerprint = ? AND code = ? AND owner = ?',
          )
          .run(clampedProbation, params.nowIso, params.accountFingerprint, code, 'probation');
      }
      const availForNonProbation = Math.max(0, heldQty - clampedProbation);
      const desiredAp = pos?.managedByAutopilot
        ? Math.min(availForNonProbation, Math.max(0, Math.trunc(pos.managedQty ?? pos.qty)))
        : Math.min(availForNonProbation, owners.autopilot);

      if (heldQty <= 0) {
        if (pos) {
          this.db
            .prepare('DELETE FROM autopilot_positions WHERE account = ? AND code = ?')
            .run(params.accountFingerprint, code);
          this.markAutopilotPositionClosedInTx(params.accountFingerprint, code, params.nowIso);
        }
        this.db
          .prepare('DELETE FROM position_owners WHERE account_fingerprint = ? AND code = ?')
          .run(params.accountFingerprint, code);
        this.deletePositionOwnerSyncCursorInTx(params.accountFingerprint, code);
        reanchoredEntries.push({
          code,
          heldQty: 0,
          beforeManagedQty,
          afterManagedQty: 0,
          beforeOwners,
          afterOwners: { autopilot: 0, manual: 0, probation: 0, total: 0 },
        });
        continue;
      }

      if (pos) {
        const nextPos: PaperAutopilotPositionState = {
          ...pos,
          qty: heldQty,
          managedByAutopilot: desiredAp > 0,
          managedQty: desiredAp,
          updatedAt: params.nowIso,
        };
        this.db
          .prepare(
            'UPDATE autopilot_positions SET body = ?, updated_at = ? WHERE account = ? AND code = ?',
          )
          .run(JSON.stringify(nextPos), params.nowIso, params.accountFingerprint, code);
        if (desiredAp <= 0) {
          this.markAutopilotPositionClosedInTx(params.accountFingerprint, code, params.nowIso);
        } else {
          const snap = this.computeSymbolOrderFillSnapshot(
            params.accountFingerprint,
            code,
            params.brokerOrders,
          );
          this.db
            .prepare(
              `INSERT INTO autopilot_position_tracking (account, code, managed_qty, sell_fills_json, ap_buy_fills_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(account, code) DO UPDATE SET
                 managed_qty = excluded.managed_qty,
                 sell_fills_json = excluded.sell_fills_json,
                 ap_buy_fills_json = excluded.ap_buy_fills_json,
                 updated_at = excluded.updated_at`,
            )
            .run(
              params.accountFingerprint,
              code,
              desiredAp,
              JSON.stringify(snap.sellFills),
              JSON.stringify(snap.apBuyFills),
              params.nowIso,
            );
        }
      }

      this.syncSymbolPositionOwnersFromAutopilotInTx(
        params.accountFingerprint,
        code,
        heldQty,
        pos ? desiredAp : 0,
        params.nowIso,
      );
      const snap = this.computeSymbolOrderFillSnapshot(
        params.accountFingerprint,
        code,
        params.brokerOrders,
      );
      const codeVerifiedAfterOrders = Boolean(
        params.balanceVerifiedAfterOrders &&
          (!params.verifiedAfterOrdersCodes || params.verifiedAfterOrdersCodes.has(code)),
      );
      const totalInitialSellFills = Object.values(snap.sellFills).reduce((sum, v) => sum + v, 0);
      const unverifiedSeedSellQty =
        params.brokerOrders !== undefined && !codeVerifiedAfterOrders
          ? totalInitialSellFills
          : 0;
      this.savePositionOwnerSyncCursorInTx(
        params.accountFingerprint,
        code,
        snap.sellFills,
        snap.buyFills,
        params.nowIso,
        {
          armed: params.brokerOrders !== undefined,
          sellAllowance: unverifiedSeedSellQty,
          contradictionStrike: 0,
        },
      );
      const nextOwners = this.symbolPositionOwners(params.accountFingerprint, code);
      reanchoredEntries.push({
        code,
        heldQty,
        beforeManagedQty,
        afterManagedQty: pos ? desiredAp : nextOwners.autopilot,
        beforeOwners,
        afterOwners: {
          autopilot: nextOwners.autopilot,
          manual: nextOwners.manual,
          probation: nextOwners.probation,
          total: nextOwners.total,
        },
      });
    }

    return reanchoredEntries;
  }

  private mapForeignOrderRow(raw: Record<string, unknown>): ForeignOrderRecord {
    const statusRaw = String(raw.status ?? 'unacknowledged');
    const status: ForeignOrderStatus =
      statusRaw === 'pending_match' ||
      statusRaw === 'acknowledged' ||
      statusRaw === 'expired_zero_fill'
        ? statusRaw
        : 'unacknowledged';
    return {
      id: String(raw.id),
      accountFingerprint: String(raw.account_fingerprint),
      tradeDate: String(raw.trade_date),
      organization: String(raw.organization ?? ''),
      brokerId: String(raw.broker_id),
      originalBrokerId:
        typeof raw.original_broker_id === 'string' && raw.original_broker_id.length > 0
          ? raw.original_broker_id
          : null,
      code: String(raw.code),
      name: String(raw.name ?? raw.code),
      side: raw.side === 'sell' ? 'sell' : 'buy',
      qty: Math.max(0, Math.trunc(Number(raw.qty ?? 0))),
      price: Math.max(0, Math.trunc(Number(raw.price ?? 0))),
      cumFilledQty: Math.max(0, Math.trunc(Number(raw.cum_filled_qty ?? 0))),
      remainingQty: Math.max(0, Math.trunc(Number(raw.remaining_qty ?? 0))),
      status,
      acknowledgedAt:
        typeof raw.acknowledged_at === 'string' && raw.acknowledged_at.length > 0
          ? raw.acknowledged_at
          : null,
      acknowledgedReason:
        typeof raw.acknowledged_reason === 'string' && raw.acknowledged_reason.length > 0
          ? raw.acknowledged_reason
          : null,
      acknowledgedFilledQty:
        typeof raw.acknowledged_filled_qty === 'number' &&
        Number.isSafeInteger(raw.acknowledged_filled_qty)
          ? raw.acknowledged_filled_qty
          : null,
      priorDateVerifiedOn:
        typeof raw.prior_date_verified_on === 'string' && raw.prior_date_verified_on.length > 0
          ? raw.prior_date_verified_on
          : null,
      firstSeenAt: String(raw.first_seen_at),
      lastSeenAt: String(raw.last_seen_at),
      body: String(raw.body ?? '{}'),
    };
  }

  /**
   * 지정 계좌의 외부 주문(`foreign_orders`) 원장 목록을 최신순으로 조회한다.
   */
  foreignOrders(
    accountFingerprint: string,
    filter?: { status?: ForeignOrderStatus; tradeDate?: string; limit?: number },
  ): ForeignOrderRecord[] {
    const limit = Math.max(1, Math.min(1_000, filter?.limit ?? 200));
    const clauses = ['account_fingerprint = ?'];
    const args: Array<string | number> = [accountFingerprint];
    if (filter?.status !== undefined) {
      clauses.push('status = ?');
      args.push(filter.status);
    }
    if (filter?.tradeDate !== undefined) {
      clauses.push('trade_date = ?');
      args.push(filter.tradeDate);
    }
    args.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM foreign_orders
         WHERE ${clauses.join(' AND ')}
         ORDER BY
           CASE status WHEN 'unacknowledged' THEN 0 WHEN 'pending_match' THEN 1 WHEN 'acknowledged' THEN 2 ELSE 3 END ASC,
           trade_date DESC,
           first_seen_at DESC,
           id ASC
         LIMIT ?`,
      )
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapForeignOrderRow(r));
  }

  /**
   * 지정 계좌의 미확인(`status === 'unacknowledged'`) 외부 주문 전체 목록을 반환한다.
   */
  unacknowledgedForeignOrders(accountFingerprint: string): ForeignOrderRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM foreign_orders WHERE account_fingerprint = ? AND status = 'unacknowledged' ORDER BY id ASC",
      )
      .all(accountFingerprint) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapForeignOrderRow(r));
  }

  /**
   * 지정 계좌에 신규 매수·재개 차단 사유가 되는 미확인(`unacknowledged`) 또는 복구 매칭 유예(`pending_match`) 외부 주문이 있는지 확인한다.
   */
  hasBlockingForeignOrders(accountFingerprint: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM foreign_orders WHERE account_fingerprint = ? AND status IN ('unacknowledged', 'pending_match') LIMIT 1",
        )
        .get(accountFingerprint),
    );
  }

  /**
   * 지정 계좌에 미확인(`status === 'unacknowledged'`) 외부 주문이 1건이라도 존재하는지 확인한다.
   */
  hasUnacknowledgedForeignOrders(accountFingerprint: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM foreign_orders WHERE account_fingerprint = ? AND status = 'unacknowledged' LIMIT 1",
        )
        .get(accountFingerprint),
    );
  }

  /**
   * 지정 계좌의 현재 미확인(`unacknowledged`) 외부 주문 목록 스냅샷 SHA-256 지문을 반환한다.
   */
  foreignOrdersDigest(accountFingerprint: string): string {
    return computeUnacknowledgedForeignOrdersDigest(
      this.unacknowledgedForeignOrders(accountFingerprint),
    );
  }

  /**
   * 지정 계좌·거래일·종목의 브로커 미체결 외부 매도(`side = 'sell'`, `remaining_qty > 0`) 잔량 합계를 반환한다.
   */
  openForeignSellQty(accountFingerprint: string, tradeDate: string, code: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(remaining_qty), 0) AS total_rem
         FROM foreign_orders
         WHERE account_fingerprint = ?
           AND trade_date = ?
           AND code = ?
           AND side = 'sell'
           AND remaining_qty > 0
           AND status IN ('unacknowledged', 'acknowledged', 'pending_match')`,
      )
      .get(accountFingerprint, tradeDate, code) as { total_rem?: unknown } | undefined;
    return Math.max(0, Math.trunc(Number(row?.total_rem ?? 0)));
  }

  /**
   * 로컬 주문이 브로커 주문번호(`brokerId`)와 정상 연결·복구되었을 때,
   * 단일 경로로 계좌(`account_fingerprint`)·거래일(`trade_date`)·정규화 조직(`organization`)·주문번호(`broker_id`)가
   * 모두 정확히 일치하는 `pending_match` 행만 제거한다(`m3`: 교차 계좌·교차 조직 오삭제 차단).
   */
  resolvePendingForeignOrderMatchInTx(params: {
    accountFingerprint: string;
    tradeDate: string;
    organization: string;
    brokerId: string;
  }): number {
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const normBrk = normId(params.brokerId);
    const normOrg = normId(params.organization ?? '');
    const res = this.db
      .prepare(
        `DELETE FROM foreign_orders
         WHERE account_fingerprint = ?
           AND trade_date = ?
           AND organization = ?
           AND broker_id = ?
           AND status = 'pending_match'`,
      )
      .run(params.accountFingerprint, params.tradeDate, normOrg, normBrk);
    return Number(res.changes ?? 0);
  }

  /**
   * 당일(또는 과거) 미매칭 외부 브로커 주문 행을 `foreign_orders` 원장에 기록·갱신한다.
   * - `pendingMatch === true`일 때는 확정 `unacknowledged` 대신 `pending_match`로 유예한다.
   * - 이미 `acknowledged`된 주문에서 `cum_filled_qty > acknowledged_filled_qty` 추가 체결이 감지되면
   *   즉시 `status = 'unacknowledged'`로 재잠금하고 `relockedFromAcknowledged: true`를 반환한다.
   * - `pending_match -> unacknowledged` 승격은 `promotedFromPending: true`(`relockedFromAcknowledged: false`)로 분리 반환한다(`n3`).
   */
  upsertForeignOrderObservationInTx(params: {
    accountFingerprint: string;
    row: BrokerOrder;
    pendingMatch: boolean;
    observedAt: string;
  }): {
    record: ForeignOrderRecord;
    newlyUnacknowledged: boolean;
    relockedFromAcknowledged: boolean;
    promotedFromPending: boolean;
    previousStatus: ForeignOrderStatus | null;
  } {
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const normOrg = normId(params.row.organization ?? '');
    const normBrk = normId(params.row.brokerId);
    const normOrigBrk =
      params.row.originalBrokerId && params.row.originalBrokerId.trim().length > 0
        ? normId(params.row.originalBrokerId)
        : null;
    const id = `${params.accountFingerprint}:${params.row.date}:${normOrg}:${normBrk}`;
    const safeQty = Math.max(0, Math.trunc(params.row.qty));
    const safePrice = Math.max(0, Math.trunc(params.row.price));
    const safeCumFilled = Math.max(0, Math.trunc(params.row.filled));
    const safeRemaining =
      params.row.cancelled && !params.row.quantityInconsistent
        ? 0
        : Math.max(0, Math.trunc(params.row.remaining));
    const serializedBody = JSON.stringify(params.row);

    const rawExisting = this.db
      .prepare('SELECT * FROM foreign_orders WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    if (!rawExisting) {
      const initialStatus: ForeignOrderStatus = params.pendingMatch
        ? 'pending_match'
        : 'unacknowledged';
      this.db
        .prepare(
          `INSERT INTO foreign_orders (
             id, account_fingerprint, trade_date, organization, broker_id, original_broker_id,
             code, name, side, qty, price, cum_filled_qty, remaining_qty,
             status, acknowledged_at, acknowledged_reason, acknowledged_filled_qty,
             first_seen_at, last_seen_at, body
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          id,
          params.accountFingerprint,
          params.row.date,
          normOrg,
          normBrk,
          normOrigBrk,
          params.row.code,
          params.row.name || params.row.code,
          params.row.side,
          safeQty,
          safePrice,
          safeCumFilled,
          safeRemaining,
          initialStatus,
          params.observedAt,
          params.observedAt,
          serializedBody,
        );
      const inserted = this.db
        .prepare('SELECT * FROM foreign_orders WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return {
        record: this.mapForeignOrderRow(inserted),
        newlyUnacknowledged: initialStatus === 'unacknowledged',
        relockedFromAcknowledged: false,
        promotedFromPending: false,
        previousStatus: null,
      };
    }

    const existing = this.mapForeignOrderRow(rawExisting);
    const nextCumFilled = Math.max(existing.cumFilledQty, safeCumFilled);

    if (existing.status === 'acknowledged') {
      const ackFilled = existing.acknowledgedFilledQty ?? 0;
      if (nextCumFilled > ackFilled) {
        this.db
          .prepare(
            `UPDATE foreign_orders
             SET cum_filled_qty = ?,
                 remaining_qty = ?,
                 status = 'unacknowledged',
                 acknowledged_at = NULL,
                 acknowledged_reason = NULL,
                 acknowledged_filled_qty = NULL,
                 last_seen_at = ?,
                 body = ?
             WHERE id = ?`,
          )
          .run(nextCumFilled, safeRemaining, params.observedAt, serializedBody, id);
        const relocked = this.db
          .prepare('SELECT * FROM foreign_orders WHERE id = ?')
          .get(id) as Record<string, unknown>;
        return {
          record: this.mapForeignOrderRow(relocked),
          newlyUnacknowledged: true,
          relockedFromAcknowledged: true,
          promotedFromPending: false,
          previousStatus: 'acknowledged',
        };
      }
      this.db
        .prepare(
          `UPDATE foreign_orders
           SET cum_filled_qty = ?,
               remaining_qty = ?,
               last_seen_at = ?,
               body = ?
           WHERE id = ?`,
        )
        .run(nextCumFilled, safeRemaining, params.observedAt, serializedBody, id);
      const updatedAck = this.db
        .prepare('SELECT * FROM foreign_orders WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return {
        record: this.mapForeignOrderRow(updatedAck),
        newlyUnacknowledged: false,
        relockedFromAcknowledged: false,
        promotedFromPending: false,
        previousStatus: 'acknowledged',
      };
    }

    if (existing.status === 'pending_match') {
      const nextStatus: ForeignOrderStatus = params.pendingMatch
        ? 'pending_match'
        : 'unacknowledged';
      this.db
        .prepare(
          `UPDATE foreign_orders
           SET cum_filled_qty = ?,
               remaining_qty = ?,
               status = ?,
               last_seen_at = ?,
               body = ?
           WHERE id = ?`,
        )
        .run(nextCumFilled, safeRemaining, nextStatus, params.observedAt, serializedBody, id);
      const updatedPending = this.db
        .prepare('SELECT * FROM foreign_orders WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return {
        record: this.mapForeignOrderRow(updatedPending),
        newlyUnacknowledged: nextStatus === 'unacknowledged',
        relockedFromAcknowledged: false,
        promotedFromPending: nextStatus === 'unacknowledged',
        previousStatus: 'pending_match',
      };
    }

    if (existing.status === 'expired_zero_fill') {
      if (nextCumFilled > 0 || safeRemaining > 0) {
        this.db
          .prepare(
            `UPDATE foreign_orders
             SET cum_filled_qty = ?,
                 remaining_qty = ?,
                 status = 'unacknowledged',
                 last_seen_at = ?,
                 body = ?
             WHERE id = ?`,
          )
          .run(nextCumFilled, safeRemaining, params.observedAt, serializedBody, id);
        const reopened = this.db
          .prepare('SELECT * FROM foreign_orders WHERE id = ?')
          .get(id) as Record<string, unknown>;
        return {
          record: this.mapForeignOrderRow(reopened),
          newlyUnacknowledged: true,
          relockedFromAcknowledged: false,
          promotedFromPending: false,
          previousStatus: 'expired_zero_fill',
        };
      }
      return {
        record: existing,
        newlyUnacknowledged: false,
        relockedFromAcknowledged: false,
        promotedFromPending: false,
        previousStatus: 'expired_zero_fill',
      };
    }

    this.db
      .prepare(
        `UPDATE foreign_orders
         SET cum_filled_qty = ?,
             remaining_qty = ?,
             last_seen_at = ?,
             body = ?
         WHERE id = ?`,
      )
      .run(nextCumFilled, safeRemaining, params.observedAt, serializedBody, id);
    const updatedUnack = this.db
      .prepare('SELECT * FROM foreign_orders WHERE id = ?')
      .get(id) as Record<string, unknown>;
    return {
      record: this.mapForeignOrderRow(updatedUnack),
      newlyUnacknowledged: false,
      relockedFromAcknowledged: false,
      promotedFromPending: false,
      previousStatus: 'unacknowledged',
    };
  }

  /**
   * 익일 거래일 전환(`trade_date < currentTradeDate`) 시 이전 거래일 외부 주문을 점검한다:
   * - 이전 거래일 `acknowledged` 행에 미확인 추가 체결이 발생했으면 즉시 `unacknowledged`로 재잠금한다.
   * - 이전 거래일 미확인(`unacknowledged` / `pending_match`) 행은 **`cum_filled_qty === 0` AND `remaining_qty === 0`**이 확인되고
   *   익일 시초 계좌·포지션·미결 대조(`canAutoExpire === true`)가 100% 통과했을 때만 `expired_zero_fill`로 자동 해소한다.
   * - 1주라도 체결(`cum_filled_qty > 0`)되었거나 대조 불일치가 남은 행은 절대 자동 해제하지 않는다.
   */
  reconcilePriorDayForeignOrdersInTx(params: {
    accountFingerprint: string;
    currentTradeDate: string;
    priorOrdersByDay: ReadonlyMap<string, readonly BrokerOrder[]>;
    canAutoExpire: boolean;
    observedAt: string;
  }): {
    expiredIds: string[];
    relockedRecords: ForeignOrderRecord[];
    promotedRecords: ForeignOrderRecord[];
  } {
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const expiredIds: string[] = [];
    const relockedRecords: ForeignOrderRecord[] = [];
    const promotedRecords: ForeignOrderRecord[] = [];

    const rawPriorRows = this.db
      .prepare(
        `SELECT * FROM foreign_orders
         WHERE account_fingerprint = ?
           AND trade_date < ?
           AND status IN ('unacknowledged', 'pending_match', 'acknowledged')
         ORDER BY trade_date ASC, id ASC`,
      )
      .all(params.accountFingerprint, params.currentTradeDate) as Array<Record<string, unknown>>;

    for (const raw of rawPriorRows) {
      const fo = this.mapForeignOrderRow(raw);
      const dayOrders = params.priorOrdersByDay.get(fo.tradeDate);
      const matchedBrokerRow = dayOrders?.find(
        (r) =>
          normId(r.organization ?? '') === fo.organization &&
          normId(r.brokerId) === fo.brokerId,
      );

      if (matchedBrokerRow) {
        const safeFilled = Math.max(fo.cumFilledQty, Math.max(0, Math.trunc(matchedBrokerRow.filled)));
        const safeRem =
          matchedBrokerRow.cancelled && !matchedBrokerRow.quantityInconsistent
            ? 0
            : Math.max(0, Math.trunc(matchedBrokerRow.remaining));
        const bodyJson = JSON.stringify(matchedBrokerRow);

        if (fo.status === 'acknowledged') {
          const ackFilled = fo.acknowledgedFilledQty ?? 0;
          if (safeFilled > ackFilled) {
            this.db
              .prepare(
                `UPDATE foreign_orders
                 SET cum_filled_qty = ?,
                     remaining_qty = ?,
                     status = 'unacknowledged',
                     acknowledged_at = NULL,
                     acknowledged_reason = NULL,
                     acknowledged_filled_qty = NULL,
                     last_seen_at = ?,
                     body = ?
                 WHERE id = ?`,
              )
              .run(safeFilled, safeRem, params.observedAt, bodyJson, fo.id);
            const relocked = this.db
              .prepare('SELECT * FROM foreign_orders WHERE id = ?')
              .get(fo.id) as Record<string, unknown>;
            relockedRecords.push(this.mapForeignOrderRow(relocked));
          } else if (safeRem !== fo.remainingQty || safeFilled !== fo.cumFilledQty) {
            this.db
              .prepare(
                `UPDATE foreign_orders
                 SET cum_filled_qty = ?, remaining_qty = ?, last_seen_at = ?, body = ?
                 WHERE id = ?`,
              )
              .run(safeFilled, safeRem, params.observedAt, bodyJson, fo.id);
          }
          continue;
        }

        if (
          params.canAutoExpire &&
          !matchedBrokerRow.quantityInconsistent &&
          safeFilled === 0 &&
          safeRem === 0
        ) {
          this.db
            .prepare(
              `UPDATE foreign_orders
               SET cum_filled_qty = 0,
                   remaining_qty = 0,
                   status = 'expired_zero_fill',
                   prior_date_verified_on = ?,
                   last_seen_at = ?,
                   body = ?
               WHERE id = ?`,
            )
            .run(params.currentTradeDate, params.observedAt, bodyJson, fo.id);
          expiredIds.push(fo.id);
        } else {
          const promotedStatus: ForeignOrderStatus =
            fo.status === 'pending_match' && params.canAutoExpire
              ? 'unacknowledged'
              : fo.status;
          // m-b: 과거일 조회가 손상 행 없이 완전 성공하고 시초 대조가 통과한 상태에서 KIS가 과거 만료 주문의 rmn_qty > 0을 유지하더라도,
          // 보수적으로 unacknowledged 차단은 유지하되 prior_date_verified_on을 기록해 동일 과거일 무한 반복 조회 루프를 차단한다.
          const verifiedOn =
            params.canAutoExpire && !matchedBrokerRow.quantityInconsistent
              ? params.currentTradeDate
              : (fo.priorDateVerifiedOn ?? null);
          this.db
            .prepare(
              `UPDATE foreign_orders
               SET cum_filled_qty = ?,
                   remaining_qty = ?,
                   status = ?,
                   prior_date_verified_on = ?,
                   last_seen_at = ?,
                   body = ?
               WHERE id = ?`,
            )
            .run(safeFilled, safeRem, promotedStatus, verifiedOn, params.observedAt, bodyJson, fo.id);
          if (fo.status === 'pending_match' && promotedStatus === 'unacknowledged') {
            const promoted = this.db
              .prepare('SELECT * FROM foreign_orders WHERE id = ?')
              .get(fo.id) as Record<string, unknown>;
            promotedRecords.push(this.mapForeignOrderRow(promoted));
          }
        }
        continue;
      }

      // 브로커 과거일 조회는 성공했으나 해당 행이 반환되지 않은 경우:
      // 전일에 이미 cum_filled_qty === 0 && remaining_qty === 0이 확정된 미확인 행만 시초 대조 통과 시 만료 처리하고,
      // remaining_qty > 0이었던 미확인 0체결 행은 보수적으로 unacknowledged를 유지하되 prior_date_verified_on을 기록해 반복 조회를 멈춘다(m-b).
      if (
        fo.status !== 'acknowledged' &&
        params.canAutoExpire &&
        dayOrders !== undefined &&
        fo.cumFilledQty === 0 &&
        fo.remainingQty === 0
      ) {
        this.db
          .prepare(
            "UPDATE foreign_orders SET status = 'expired_zero_fill', prior_date_verified_on = ?, last_seen_at = ? WHERE id = ?",
          )
          .run(params.currentTradeDate, params.observedAt, fo.id);
        expiredIds.push(fo.id);
      } else if (fo.status === 'pending_match' && params.canAutoExpire && dayOrders !== undefined) {
        this.db
          .prepare(
            "UPDATE foreign_orders SET status = 'unacknowledged', prior_date_verified_on = ?, last_seen_at = ? WHERE id = ?",
          )
          .run(params.currentTradeDate, params.observedAt, fo.id);
        const promotedMissing = this.db
          .prepare('SELECT * FROM foreign_orders WHERE id = ?')
          .get(fo.id) as Record<string, unknown>;
        promotedRecords.push(this.mapForeignOrderRow(promotedMissing));
      } else if (
        fo.status === 'unacknowledged' &&
        params.canAutoExpire &&
        dayOrders !== undefined &&
        fo.cumFilledQty === 0 &&
        fo.priorDateVerifiedOn === null
      ) {
        this.db
          .prepare(
            'UPDATE foreign_orders SET prior_date_verified_on = ?, last_seen_at = ? WHERE id = ?',
          )
          .run(params.currentTradeDate, params.observedAt, fo.id);
      }
    }

    return { expiredIds, relockedRecords, promotedRecords };
  }

  /**
   * 이전 거래일(`trade_date < currentTradeDate`) 중 실제로 과거일 브로커 재조회가 필요한 거래일(`YYYYMMDD`)만 반환한다(`m4` + `m-b`):
   * - 복구 매칭 유예(`status = 'pending_match'`)
   * - 아직 과거일 완전 조회 확인(`prior_date_verified_on`)을 거치지 않은 0체결 자동 만료 후보(`status = 'unacknowledged' AND cum_filled_qty = 0 AND prior_date_verified_on IS NULL`)
   * - KRX 현물 당일 유효 원칙에 따라 과거 거래일 `acknowledged` 행(`remaining_qty > 0` 포함)과
   *   과거 거래일 `unacknowledged` & `cum_filled_qty > 0` 행(`remaining_qty > 0` 포함, 매수 차단 자체는 유지)은 제외한다.
   */
  priorForeignOrderDatesNeedingCheck(accountFingerprint: string, currentTradeDate: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT trade_date FROM foreign_orders
         WHERE account_fingerprint = ?
           AND trade_date < ?
           AND (
             status = 'pending_match'
             OR (
               status = 'unacknowledged'
               AND cum_filled_qty = 0
               AND prior_date_verified_on IS NULL
             )
           )
         ORDER BY trade_date ASC`,
      )
      .all(accountFingerprint, currentTradeDate) as Array<{ trade_date?: unknown }>;
    return rows.map((r) => String(r.trade_date)).filter((d) => /^\d{8}$/.test(d));
  }

  /**
   * 운영자의 개별 ID 목록(`ids`)과 현재 미확인 스냅샷 지문(`snapshotDigest`), 확인 사유(`reason`)를 검증하여
   * 지정 외부 주문을 `acknowledged` 상태로 전환한다(멱등 지원 · 불일치 시 409 예외).
   */
  acknowledgeForeignOrdersInTx(params: {
    accountFingerprint: string;
    ids: readonly string[];
    snapshotDigest: string;
    reason: string;
    nowIso: string;
  }): {
    acknowledgedIds: string[];
    alreadyAcknowledgedIds: string[];
    updatedRecords: ForeignOrderRecord[];
    previousStatusById: Record<string, ForeignOrderStatus>;
  } {
    const uniqueIds = [...new Set(params.ids.map((id) => id.trim()))];
    const allRows = (
      this.db
        .prepare('SELECT * FROM foreign_orders WHERE account_fingerprint = ? ORDER BY id ASC')
        .all(params.accountFingerprint) as Array<Record<string, unknown>>
    ).map((r) => this.mapForeignOrderRow(r));
    const byId = new Map(allRows.map((r) => [r.id, r]));

    const toAcknowledge: ForeignOrderRecord[] = [];
    const alreadyAcknowledged: ForeignOrderRecord[] = [];

    for (const id of uniqueIds) {
      const row = byId.get(id);
      if (!row) {
        throw new ForeignOrderAcknowledgeError(
          404,
          'FOREIGN_ORDER_NOT_FOUND',
          `지정한 외부 주문(${id})을 현재 계좌 원장에서 찾을 수 없습니다.`,
        );
      }
      if (row.status === 'pending_match') {
        throw new ForeignOrderAcknowledgeError(
          409,
          'FOREIGN_ORDER_PENDING_MATCH',
          `로컬 주문 복구 매칭 유예(pending_match) 상태인 주문(${row.code} #${row.brokerId})은 개별 확인 해제할 수 없습니다.`,
        );
      }
      if (row.status === 'expired_zero_fill') {
        throw new ForeignOrderAcknowledgeError(
          409,
          'FOREIGN_ORDER_EXPIRED',
          `이미 체결 0건 만료 해소(expired_zero_fill)된 외부 주문(${row.code} #${row.brokerId})입니다.`,
        );
      }
      if (row.status === 'acknowledged') {
        alreadyAcknowledged.push(row);
      } else {
        toAcknowledge.push(row);
      }
    }

    const currentDigest = computeUnacknowledgedForeignOrdersDigest(allRows);

    if (toAcknowledge.length > 0) {
      if (params.snapshotDigest !== currentDigest) {
        throw new ForeignOrderAcknowledgeError(
          409,
          'SNAPSHOT_DIGEST_MISMATCH',
          '현재 미확인 외부 주문 스냅샷 지문(snapshotDigest)이 최신 상태와 일치하지 않습니다. 최신 목록을 확인한 뒤 다시 요청하세요.',
          { currentDigest },
        );
      }
    } else {
      // 모든 대상 ID가 이미 acknowledged인 멱등 재요청: 현재 지문 또는 직전 확인 당시 지문과 일치해야 통과
      const currentUnack = allRows.filter((r) => r.status === 'unacknowledged');
      const reconstructedPreAck = [
        ...currentUnack,
        ...alreadyAcknowledged.map((r) => ({
          ...r,
          status: 'unacknowledged' as const,
          cumFilledQty: r.acknowledgedFilledQty ?? r.cumFilledQty,
        })),
      ];
      const priorDigest = computeUnacknowledgedForeignOrdersDigest(reconstructedPreAck);
      if (params.snapshotDigest !== currentDigest && params.snapshotDigest !== priorDigest) {
        throw new ForeignOrderAcknowledgeError(
          409,
          'SNAPSHOT_DIGEST_MISMATCH',
          '현재 미확인 외부 주문 스냅샷 지문(snapshotDigest)이 최신 상태와 일치하지 않습니다.',
          { currentDigest },
        );
      }
      return {
        acknowledgedIds: [],
        alreadyAcknowledgedIds: alreadyAcknowledged.map((r) => r.id),
        updatedRecords: alreadyAcknowledged,
        previousStatusById: Object.fromEntries(alreadyAcknowledged.map((r) => [r.id, r.status])),
      };
    }

    const previousStatusById: Record<string, ForeignOrderStatus> = {};
    const updateStmt = this.db.prepare(
      `UPDATE foreign_orders
       SET status = 'acknowledged',
           acknowledged_at = ?,
           acknowledged_reason = ?,
           acknowledged_filled_qty = cum_filled_qty,
           last_seen_at = ?
       WHERE id = ? AND account_fingerprint = ?`,
    );
    for (const target of toAcknowledge) {
      previousStatusById[target.id] = target.status;
      updateStmt.run(
        params.nowIso,
        params.reason,
        params.nowIso,
        target.id,
        params.accountFingerprint,
      );
    }

    const updatedRecords = uniqueIds.map((id) => {
      const fresh = this.db
        .prepare('SELECT * FROM foreign_orders WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return this.mapForeignOrderRow(fresh);
    });

    return {
      acknowledgedIds: toAcknowledge.map((r) => r.id),
      alreadyAcknowledgedIds: alreadyAcknowledged.map((r) => r.id),
      updatedRecords,
      previousStatusById,
    };
  }

  private clearZeroAmtGraceInTx(
    accountFingerprint: string,
    tradeDate: string,
    normOrg: string,
    normBrk: string,
  ): void {
    this.db
      .prepare(
        `DELETE FROM broker_execution_zero_amt_grace
         WHERE account_fingerprint = ? AND trade_date = ? AND organization = ? AND broker_id = ?`,
      )
      .run(accountFingerprint, tradeDate, normOrg, normBrk);
  }

  private recordOrEscalateZeroAmtStrikeInTx(params: {
    accountFingerprint: string;
    tradeDate: string;
    normOrg: string;
    normBrk: string;
    code: string;
    filledQty: number;
    observedAt: string;
  }): { escalated: boolean; strikeCount: number; detail: string } {
    const existing = this.db
      .prepare(
        `SELECT strike_count FROM broker_execution_zero_amt_grace
         WHERE account_fingerprint = ? AND trade_date = ? AND organization = ? AND broker_id = ?`,
      )
      .get(
        params.accountFingerprint,
        params.tradeDate,
        params.normOrg,
        params.normBrk,
      ) as { strike_count?: unknown } | undefined;

    if (!existing || Number(existing.strike_count ?? 0) < 1) {
      this.db
        .prepare(
          `INSERT INTO broker_execution_zero_amt_grace
           (account_fingerprint, trade_date, organization, broker_id, strike_count, last_filled_qty, first_seen_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(account_fingerprint, trade_date, organization, broker_id) DO UPDATE SET
             strike_count = 1,
             last_filled_qty = excluded.last_filled_qty,
             first_seen_at = excluded.first_seen_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.accountFingerprint,
          params.tradeDate,
          params.normOrg,
          params.normBrk,
          params.filledQty,
          params.observedAt,
          params.observedAt,
        );
      return {
        escalated: false,
        strikeCount: 1,
        detail: `브로커 체결 수량(${params.filledQty}주) 대비 누적 체결금액이 0원으로 1회 관측되어 기록을 유예했습니다(${params.code} #${params.normBrk}).`,
      };
    }

    const nextStrike = Number(existing.strike_count) + 1;
    this.db
      .prepare(
        `UPDATE broker_execution_zero_amt_grace
         SET strike_count = ?, last_filled_qty = ?, updated_at = ?
         WHERE account_fingerprint = ? AND trade_date = ? AND organization = ? AND broker_id = ?`,
      )
      .run(
        nextStrike,
        params.filledQty,
        params.observedAt,
        params.accountFingerprint,
        params.tradeDate,
        params.normOrg,
        params.normBrk,
      );
    return {
      escalated: true,
      strikeCount: nextStrike,
      detail: `브로커 체결 수량(${params.filledQty}주) 대비 누적 체결금액 0원 응답이 연속 ${nextStrike}회 지속되어 모순 차단했습니다(${params.code} #${params.normBrk}).`,
    };
  }

  /**
   * 이미 종결(`filled` / `cancelled` / `rejected`)된 로컬 주문에 대한 사후 브로커 응답을
   * **`broker_executions`에 일절 INSERT/UPDATE하지 않고** 읽기 전용으로 대조해 모순 여부를 판별한다.
   */
  inspectSettledExecutionContradictionInTx(params: {
    accountFingerprint: string;
    local: PaperOrder;
    row: BrokerOrder;
    observedAt: string;
  }): { contradicted: boolean; pendingZeroAmt: boolean; detail: string } {
    const { accountFingerprint, local, row, observedAt } = params;
    const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
    const normOrg = normId(row.organization ?? '');
    const normBrk = normId(row.brokerId);

    const rawExisting = this.db
      .prepare(
        `SELECT * FROM broker_executions
         WHERE account_fingerprint = ? AND trade_date = ? AND organization = ? AND broker_id = ?
         ORDER BY cum_filled_qty ASC, id ASC`,
      )
      .all(accountFingerprint, row.date, normOrg, normBrk) as Record<string, unknown>[];
    const existingRows = rawExisting.map((r) => this.mapBrokerExecutionRow(r));
    const latestRow = existingRows.at(-1);

    if (row.quantityInconsistent === true) {
      return {
        contradicted: true,
        pendingZeroAmt: false,
        detail: `종결 주문(${local.code} #${normBrk})에 수량 보존식 불일치 브로커 행이 관측되었습니다.`,
      };
    }

    if (row.filled !== local.filled || row.remaining !== local.remaining) {
      return {
        contradicted: true,
        pendingZeroAmt: false,
        detail: `종결 주문(${local.code} #${normBrk}, 상태 ${local.status}) 사후 체결·잔량 변조 감지(로컬 체결 ${local.filled}/잔량 ${local.remaining} ≠ 브로커 체결 ${row.filled}/잔량 ${row.remaining})`,
      };
    }

    if (latestRow !== undefined && row.filled !== latestRow.cumFilledQty) {
      return {
        contradicted: true,
        pendingZeroAmt: false,
        detail: `종결 주문(${local.code} #${normBrk}) 사후 응답 체결수량(${row.filled}주)이 체결 원장 확정 수량(${latestRow.cumFilledQty}주)과 불일치합니다.`,
      };
    }

    if (row.filled > 0 && row.fillAmountProvidedZero === true) {
      const strike = this.recordOrEscalateZeroAmtStrikeInTx({
        accountFingerprint,
        tradeDate: row.date,
        normOrg,
        normBrk,
        code: row.code,
        filledQty: row.filled,
        observedAt,
      });
      if (!strike.escalated) {
        return {
          contradicted: false,
          pendingZeroAmt: true,
          detail: strike.detail,
        };
      }
      return {
        contradicted: true,
        pendingZeroAmt: false,
        detail: strike.detail,
      };
    }

    if (
      typeof row.fillAmount === 'number' &&
      Number.isSafeInteger(row.fillAmount) &&
      row.fillAmount > 0
    ) {
      this.clearZeroAmtGraceInTx(accountFingerprint, row.date, normOrg, normBrk);
      if (local.fillAmount !== undefined && row.fillAmount !== local.fillAmount) {
        return {
          contradicted: true,
          pendingZeroAmt: false,
          detail: `종결 주문(${local.code} #${normBrk}) 사후 체결금액 불일치(로컬 ${local.fillAmount.toLocaleString('ko-KR')}원 ≠ 응답 ${row.fillAmount.toLocaleString('ko-KR')}원)`,
        };
      }
      if (latestRow !== undefined && row.fillAmount !== latestRow.cumFilledAmtWon) {
        return {
          contradicted: true,
          pendingZeroAmt: false,
          detail: `종결 주문(${local.code} #${normBrk}) 사후 체결금액 불일치(원장 ${latestRow.cumFilledAmtWon.toLocaleString('ko-KR')}원 ≠ 응답 ${row.fillAmount.toLocaleString('ko-KR')}원)`,
        };
      }
    }

    return {
      contradicted: false,
      pendingZeroAmt: false,
      detail: `종결 주문(${local.code} #${normBrk}) 사후 상태·처분 수량 모순 감지`,
    };
  }

  /**
   * 브로커 주문 스냅샷(`row`)을 정규화 체결 원장(`broker_executions`)의 누적·차분 불변식에 따라 검증하고 기록한다.
   * - 단순 `INSERT OR IGNORE`를 사용하지 않고 직전 누적 수량·금액·수수료·세금과 엄격히 대조한다.
   * - 동일 `cum_filled_qty`에서 `cum_filled_amt_won` 일치 시 멱등 무시, 불일치 시 모순(`contradiction`)을 반환한다.
   * - 누적 수량 감소, 누적 금액 감소, `delta_qty > 0`인데 `delta_amt <= 0`인 경우 기록을 차단하고 모순(`contradiction`)을 반환한다.
   * - 부분체결 반올림 누적 오차를 막기 위해 수수료·매도세를 누적 추정액 차분으로 산출한다.
   * - 배포 당일 기존 체결 주문이 처음 관측될 때는 중복 차분 없이 단일 기준선 행(`cum_filled_qty = row.filled`)으로 정규화한다.
   */
  reconcileBrokerExecutionInTx(params: {
    accountFingerprint: string;
    local?: PaperOrder;
    row: BrokerOrder;
    observedAt: string;
  }): BrokerExecutionReconcileResult {
    const runBody = (): BrokerExecutionReconcileResult => {
      const { accountFingerprint, local, row, observedAt } = params;
      const normId = (v: string) => v.trim().replace(/^0+(?=\d)/, '');
      const normOrg = normId(row.organization ?? '');
      const normBrk = normId(row.brokerId);
      const normOrigBrk =
        row.originalBrokerId && row.originalBrokerId.trim().length > 0
          ? normId(row.originalBrokerId)
          : null;

      const rawExisting = this.db
        .prepare(
          `SELECT * FROM broker_executions
           WHERE account_fingerprint = ? AND trade_date = ? AND organization = ? AND broker_id = ?
           ORDER BY cum_filled_qty ASC, id ASC`,
        )
        .all(accountFingerprint, row.date, normOrg, normBrk) as Record<string, unknown>[];
      const existingRows = rawExisting.map((r) => this.mapBrokerExecutionRow(r));
      const latestRow = existingRows.at(-1);

      if (row.quantityInconsistent === true) {
        return { status: 'skipped_inconsistent_broker_row' };
      }

      // 불변식 #3-a: 직전 최고 cum_filled_qty 대비 누적 수량 감소 시 즉시 모순 차단
      if (latestRow !== undefined && row.filled < latestRow.cumFilledQty) {
        return {
          status: 'contradiction',
          reasonCode: 'CUM_QTY_DECREASED',
          detail: `브로커 체결 누적 수량 감소 모순 감지(${row.code} #${normBrk}: 기존 ${latestRow.cumFilledQty}주 → 응답 ${row.filled}주)`,
        };
      }

      // 불변식 #1: cum_filled_qty <= 0인 미체결 행은 기록하지 않음
      if (!Number.isSafeInteger(row.filled) || row.filled <= 0) {
        this.clearZeroAmtGraceInTx(accountFingerprint, row.date, normOrg, normBrk);
        return { status: 'skipped_unfilled' };
      }

      // KIS 응답에 tot_ccld_amt="0"이 명시된 경우: 1회차는 pending_zero_amt 유예, 연속 2회 이상 지속 시 NON_POSITIVE_DELTA_AMT 모순 차단!
      if (row.fillAmountProvidedZero === true) {
        const strike = this.recordOrEscalateZeroAmtStrikeInTx({
          accountFingerprint,
          tradeDate: row.date,
          normOrg,
          normBrk,
          code: row.code,
          filledQty: row.filled,
          observedAt,
        });
        if (!strike.escalated) {
          return {
            status: 'pending_zero_amt',
            strikeCount: strike.strikeCount,
            detail: strike.detail,
          };
        }
        return {
          status: 'contradiction',
          reasonCode: 'NON_POSITIVE_DELTA_AMT',
          detail: strike.detail,
        };
      }

      const resolveAttribution = () => {
        if (!local) {
          return {
            requestId: null as string | null,
            decisionQuotePrice: null as number | null,
            decisionMidPrice: null as number | null,
            decisionQuoteSource: null as DecisionQuoteSource | null,
            decisionQuoteUnavailableReason: 'EXTERNAL_ORDER' as DecisionQuoteUnavailableReason,
            strategyId: null as string | null,
            signalSource: 'external',
          };
        }
        const hasValidDecisionPrice =
          typeof local.decisionQuotePrice === 'number' &&
          Number.isSafeInteger(local.decisionQuotePrice) &&
          local.decisionQuotePrice > 0;
        const hasValidMidPrice =
          hasValidDecisionPrice &&
          typeof local.decisionMidPrice === 'number' &&
          Number.isFinite(local.decisionMidPrice) &&
          local.decisionMidPrice > 0;
        const strategyId = local.strategy?.id ?? null;
        // 단일 출처 우선순위 규약(`order-history.ts` resolveOrigin과 동일): `strategy` > `autopilot` > `morning` > `manual`
        const signalSource = this.inferOrderSignalSourceInTx(
          local.requestId,
          strategyId,
          local.strategy ? 'strategy' : local.signalSource,
        );
        return {
          requestId: local.requestId,
          decisionQuotePrice: hasValidDecisionPrice ? local.decisionQuotePrice! : null,
          decisionMidPrice: hasValidMidPrice ? local.decisionMidPrice! : null,
          decisionQuoteSource: hasValidDecisionPrice
            ? (local.decisionQuoteSource ??
              (row.side === 'buy' ? 'orderbook_ask1' : 'orderbook_bid1'))
            : null,
          decisionQuoteUnavailableReason: hasValidDecisionPrice
            ? null
            : (local.decisionQuoteUnavailableReason ?? 'LEGACY_ORDER'),
          strategyId,
          signalSource,
        };
      };

      const backfillOrphanAttributionIfNeeded = () => {
        if (!local || !existingRows.some((r) => r.requestId === null)) return;
        const attr = resolveAttribution();
        this.db
          .prepare(
            `UPDATE broker_executions
             SET request_id = ?,
                 decision_quote_price = ?,
                 decision_mid_price = ?,
                 decision_quote_source = ?,
                 decision_quote_unavailable_reason = ?,
                 strategy_id = ?,
                 signal_source = ?
             WHERE account_fingerprint = ? AND trade_date = ? AND organization = ? AND broker_id = ?
               AND request_id IS NULL`,
          )
          .run(
            attr.requestId,
            attr.decisionQuotePrice,
            attr.decisionMidPrice,
            attr.decisionQuoteSource,
            attr.decisionQuoteUnavailableReason,
            attr.strategyId,
            attr.signalSource,
            accountFingerprint,
            row.date,
            normOrg,
            normBrk,
          );
      };

      const candidateAmt =
        typeof row.fillAmount === 'number' &&
        Number.isSafeInteger(row.fillAmount) &&
        row.fillAmount > 0
          ? row.fillAmount
          : latestRow === undefined &&
              local !== undefined &&
              local.filled === row.filled &&
              typeof local.fillAmount === 'number' &&
              Number.isSafeInteger(local.fillAmount) &&
              local.fillAmount > 0
            ? local.fillAmount
            : undefined;

      if (candidateAmt === undefined) {
        if (latestRow === undefined) {
          return { status: 'skipped_no_amount' };
        }
        if (row.filled === latestRow.cumFilledQty) {
          backfillOrphanAttributionIfNeeded();
          return { status: 'idempotent', latest: latestRow };
        }
        return {
          status: 'contradiction',
          reasonCode: 'MISSING_CUM_AMT_ON_INCREMENT',
          detail: `브로커 추가 체결(${latestRow.cumFilledQty}주 → ${row.filled}주)에 누적 체결금액(tot_ccld_amt)이 누락되어 기록을 차단했습니다(${row.code} #${normBrk}).`,
        };
      }

      // 유효 양수 체결금액이 확인되었으므로 이전 0원 응답 1회 유예 스트라이크가 있으면 즉시 해제한다.
      this.clearZeroAmtGraceInTx(accountFingerprint, row.date, normOrg, normBrk);

      // 불변식 #2: 동일 cum_filled_qty 스냅샷이 이미 존재할 때 금액 일치 시 멱등 무시, 불일치 시 모순 차단
      const exactRow = existingRows.find((r) => r.cumFilledQty === row.filled);
      if (exactRow !== undefined) {
        if (exactRow.cumFilledAmtWon !== candidateAmt) {
          return {
            status: 'contradiction',
            reasonCode: 'CUM_AMT_MISMATCH_AT_SAME_QTY',
            detail: `동일 누적 체결수량(${row.filled}주)에 서로 다른 누적 체결금액(기존 ${exactRow.cumFilledAmtWon.toLocaleString('ko-KR')}원 ≠ 응답 ${candidateAmt.toLocaleString('ko-KR')}원)이 관측되어 차단했습니다(${row.code} #${normBrk}).`,
          };
        }
        backfillOrphanAttributionIfNeeded();
        return { status: 'idempotent', latest: exactRow };
      }

      // 불변식 #3-b: 직전 최고 스냅샷 대비 누적 금액 감소 또는 delta_qty > 0인데 delta_amt <= 0이면 즉시 차단
      if (latestRow !== undefined) {
        if (candidateAmt < latestRow.cumFilledAmtWon) {
          return {
            status: 'contradiction',
            reasonCode: 'CUM_AMT_DECREASED',
            detail: `브로커 누적 체결금액 감소 모순 감지(${row.code} #${normBrk}: 기존 ${latestRow.cumFilledAmtWon.toLocaleString('ko-KR')}원 → 응답 ${candidateAmt.toLocaleString('ko-KR')}원)`,
          };
        }
        const deltaCheck = candidateAmt - latestRow.cumFilledAmtWon;
        if (deltaCheck <= 0) {
          return {
            status: 'contradiction',
            reasonCode: 'NON_POSITIVE_DELTA_AMT',
            detail: `브로커 체결수량 증가(${latestRow.cumFilledQty}주 → ${row.filled}주)에도 체결금액 증분이 0원 이하(${deltaCheck}원)여서 차단했습니다(${row.code} #${normBrk}).`,
          };
        }
      }

      backfillOrphanAttributionIfNeeded();

      // 불변식 #4 & #5 (M2 보강): 동일 주문 부분체결 도중 마스터 갱신으로 자산군이 바뀌어도 첫 행 asset_kind를 고정 재사용하고,
      // 비음수 단조 클램핑(Math.max)으로 SQLite CHECK 예외(Fail-Stuck)가 보호매도를 막지 않도록 심층 방어한다.
      const prevCumQty = latestRow ? latestRow.cumFilledQty : 0;
      const prevCumAmt = latestRow ? latestRow.cumFilledAmtWon : 0;
      const prevCumFee = latestRow ? Math.max(0, latestRow.cumEstimatedFeeWon) : 0;
      const prevCumTax = latestRow ? Math.max(0, latestRow.cumEstimatedTaxWon) : 0;

      const deltaFilledQty = row.filled - prevCumQty;
      const deltaFilledAmtWon = candidateAmt - prevCumAmt;
      const derivedAvgPrice = candidateAmt / row.filled;

      const firstExistingRow = existingRows[0];
      const assetKind: 'stock' | 'etf' | 'unknown' =
        firstExistingRow !== undefined
          ? firstExistingRow.assetKind
          : this.resolveInstrumentAssetKind(row.code);

      const rawCumFee = Math.max(0, calcDemoFee(candidateAmt));
      const cumEstimatedFeeWon = Math.max(prevCumFee, rawCumFee);
      const deltaEstimatedFeeWon = Math.max(0, cumEstimatedFeeWon - prevCumFee);

      const rawCumTax =
        row.side === 'sell'
          ? Math.max(0, calcKrStockTax(candidateAmt, assetKind === 'etf' ? 'ETF' : 'KOSPI'))
          : 0;
      const cumEstimatedTaxWon = row.side === 'sell' ? Math.max(prevCumTax, rawCumTax) : 0;
      const deltaEstimatedTaxWon = Math.max(0, cumEstimatedTaxWon - prevCumTax);

      const orderType: 'limit' | 'market' =
        (row.orderType ?? local?.orderType) === 'market' ? 'market' : 'limit';
      const orderPrice = Number.isSafeInteger(row.price) ? row.price : (local?.price ?? 0);
      const attr = resolveAttribution();

      const insertRes = this.db
        .prepare(
          `INSERT INTO broker_executions (
             account_fingerprint, request_id, trade_date, organization, broker_id, original_broker_id,
             code, side, asset_kind, order_type, order_price,
             cum_filled_qty, delta_filled_qty, cum_filled_amt_won, delta_filled_amt_won,
             derived_avg_price, price_source,
             cum_estimated_fee_won, delta_estimated_fee_won,
             cum_estimated_tax_won, delta_estimated_tax_won, cost_source,
             decision_quote_price, decision_mid_price, decision_quote_source, decision_quote_unavailable_reason,
             strategy_id, signal_source, observed_at
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, 'derived_avg',
             ?, ?,
             ?, ?, 'estimated',
             ?, ?, ?, ?,
             ?, ?, ?
           )`,
        )
        .run(
          accountFingerprint,
          attr.requestId,
          row.date,
          normOrg,
          normBrk,
          normOrigBrk,
          row.code,
          row.side,
          assetKind,
          orderType,
          orderPrice,
          row.filled,
          deltaFilledQty,
          candidateAmt,
          deltaFilledAmtWon,
          derivedAvgPrice,
          cumEstimatedFeeWon,
          deltaEstimatedFeeWon,
          cumEstimatedTaxWon,
          deltaEstimatedTaxWon,
          attr.decisionQuotePrice,
          attr.decisionMidPrice,
          attr.decisionQuoteSource,
          attr.decisionQuoteUnavailableReason,
          attr.strategyId,
          attr.signalSource,
          observedAt,
        );

      const insertedRow = this.db
        .prepare('SELECT * FROM broker_executions WHERE id = ?')
        .get(Number(insertRes.lastInsertRowid)) as Record<string, unknown>;
      return {
        status: 'recorded',
        record: this.mapBrokerExecutionRow(insertedRow),
      };
    };

    return this.db.isTransaction ? runBody() : this.runInImmediateTx(runBody);
  }

  private mapEtfSnapshotMetaRow(row: Record<string, unknown>): StoredEtfConstituentSnapshotMeta {
    return {
      id: Number(row.id),
      etfCode: String(row.etf_code),
      asOfDate: String(row.as_of_date),
      sourceKind: String(row.source_kind) as EtfPdfSourceKind,
      status: String(row.status) as EtfPdfSnapshotStatus,
      constituentCount: Number(row.constituent_count),
      excludedZeroRowCount: Number(row.excluded_zero_row_count ?? 0),
      equityWeight: Number(row.equity_weight),
      cashWeight: Number(row.cash_weight),
      nonEquityWeight: Number(row.non_equity_weight),
      totalEvalAmount:
        row.total_eval_amount === null || row.total_eval_amount === undefined
          ? null
          : Number(row.total_eval_amount),
      reportedRatioSum:
        row.reported_ratio_sum === null || row.reported_ratio_sum === undefined
          ? null
          : Number(row.reported_ratio_sum),
      payloadSha256: String(row.payload_sha256),
      rejectReason:
        row.reject_reason === null || row.reject_reason === undefined
          ? null
          : String(row.reject_reason),
      syncRunId:
        row.sync_run_id === null || row.sync_run_id === undefined ? null : String(row.sync_run_id),
      fetchedAt: String(row.fetched_at),
    };
  }

  /**
   * `PRAGMA foreign_keys` 설정값에 의존하지 않고 항상
   * ① `etf_constituents` 자식 `DELETE` → ② `etf_constituent_snapshots` 부모 `DELETE` 순서로 삭제한다.
   */
  private deleteEtfSnapshotsByIdsInTx(ids: readonly number[]): void {
    if (ids.length === 0) return;
    const deleteChildren = this.db.prepare('DELETE FROM etf_constituents WHERE snapshot_id = ?');
    const deleteParent = this.db.prepare('DELETE FROM etf_constituent_snapshots WHERE id = ?');
    for (const id of ids) {
      deleteChildren.run(id);
      deleteParent.run(id);
    }
  }

  private selectLatestVerifiedEtfSnapshotRow(
    etfCode: string,
  ): Record<string, unknown> | undefined {
    return this.db
      .prepare(
        `SELECT *
         FROM etf_constituent_snapshots
         WHERE etf_code = ? AND status = 'verified'
         ORDER BY
           as_of_date DESC,
           CASE source_kind
             WHEN 'kodex_api' THEN 0
             WHEN 'tiger_ajax' THEN 0
             WHEN 'kis_api' THEN 1
             ELSE 2
           END ASC,
           fetched_at DESC,
           id DESC
         LIMIT 1`,
      )
      .get(etfCode) as Record<string, unknown> | undefined;
  }

  /**
   * `(etf_code, source_kind)` 단위로 `verified` 최대 10건 · `rejected` 최대 5건을 보존하고 초과분을 정리한다.
   * 현재 결정론적 최신 선택되는 `verified` 스냅샷(`selectedId`)은 어떠한 경우에도 삭제하지 않는다.
   */
  private pruneEtfSnapshotsInTx(
    etfCode: string,
    sourceKind: EtfPdfSourceKind,
  ): { deletedVerified: number; deletedRejected: number } {
    const selectedRow = this.selectLatestVerifiedEtfSnapshotRow(etfCode);
    const selectedId = selectedRow ? Number(selectedRow.id) : null;

    const verifiedRows = this.db
      .prepare(
        `SELECT id
         FROM etf_constituent_snapshots
         WHERE etf_code = ? AND source_kind = ? AND status = 'verified'
         ORDER BY as_of_date DESC, fetched_at DESC, id DESC`,
      )
      .all(etfCode, sourceKind) as Array<{ id: number | bigint }>;

    const keptVerifiedIds = new Set<number>();
    if (selectedId !== null && verifiedRows.some((r) => Number(r.id) === selectedId)) {
      keptVerifiedIds.add(selectedId);
    }
    for (const row of verifiedRows) {
      if (keptVerifiedIds.size >= 10) break;
      keptVerifiedIds.add(Number(row.id));
    }
    const verifiedIdsToDelete = verifiedRows
      .map((r) => Number(r.id))
      .filter((id) => !keptVerifiedIds.has(id));

    const rejectedRows = this.db
      .prepare(
        `SELECT id
         FROM etf_constituent_snapshots
         WHERE etf_code = ? AND source_kind = ? AND status = 'rejected'
         ORDER BY fetched_at DESC, id DESC`,
      )
      .all(etfCode, sourceKind) as Array<{ id: number | bigint }>;

    const rejectedIdsToDelete = rejectedRows.slice(5).map((r) => Number(r.id));

    this.deleteEtfSnapshotsByIdsInTx(verifiedIdsToDelete);
    this.deleteEtfSnapshotsByIdsInTx(rejectedIdsToDelete);

    return {
      deletedVerified: verifiedIdsToDelete.length,
      deletedRejected: rejectedIdsToDelete.length,
    };
  }

  /**
   * 외부 HTTP·파싱·검증이 완료된 단일 ETF 구성종목 스냅샷을 짧은 독립 `BEGIN IMMEDIATE`로 원자 적재한다.
   * - `status = 'rejected'` 기록 시 직전 `verified` 스냅샷은 절대 삭제·훼손하지 않는다.
   * - 동일 `(etf_code, as_of_date, source_kind)` `verified` 재적재 시 `payload_sha256`이 같으면
   *   `etf_constituents` 재기록 없이 `fetched_at`·`sync_run_id`만 원자 갱신한다.
   */
  saveEtfConstituentSnapshot(input: SaveEtfConstituentSnapshotInput): {
    action: 'inserted' | 'refreshed_unchanged' | 'replaced_verified' | 'recorded_rejected';
    snapshot: StoredEtfConstituentSnapshotMeta;
  } {
    if (!ETF_SYMBOL_CODE_REGEX.test(input.etfCode)) {
      throw new Error('유효하지 않은 ETF 종목코드입니다.');
    }
    const normalizedAsOf = normalizeEtfAsOfDate(input.asOfDate);
    if (!normalizedAsOf) {
      throw new Error('유효하지 않은 ETF 스냅샷 기준일(as_of_date)입니다.');
    }
    if (!/^[0-9a-f]{64}$/.test(input.payloadSha256)) {
      throw new Error('유효하지 않은 ETF 스냅샷 payload_sha256입니다.');
    }
    const parsedFetchedAtMs = Date.parse(input.fetchedAt);
    if (!Number.isFinite(parsedFetchedAtMs)) {
      throw new Error('유효하지 않은 ETF 스냅샷 수집 시각(fetched_at)입니다.');
    }
    const canonicalFetchedAt = new Date(parsedFetchedAtMs).toISOString();

    if (input.status === 'verified') {
      const check = verifyEtfBasketInvariants({
        constituents: input.constituents,
        equityWeight: input.equityWeight,
        cashWeight: input.cashWeight,
        nonEquityWeight: input.nonEquityWeight,
      });
      if (!check.ok) {
        throw new Error(`검증 미통과 ETF 바스켓은 verified로 저장할 수 없습니다(${check.reasonCode}).`);
      }
    }

    const runBody = (): {
      action: 'inserted' | 'refreshed_unchanged' | 'replaced_verified' | 'recorded_rejected';
      snapshot: StoredEtfConstituentSnapshotMeta;
    } => {
      if (input.status === 'rejected') {
        const safeReason = redactSensitive(input.rejectReason.trim() || 'REJECTED', [], process.env, 160);
        const res = this.db
          .prepare(
            `INSERT INTO etf_constituent_snapshots (
               etf_code, as_of_date, source_kind, status,
               constituent_count, excluded_zero_row_count,
               equity_weight, cash_weight, non_equity_weight,
               total_eval_amount, reported_ratio_sum,
               payload_sha256, reject_reason, sync_run_id, fetched_at
             ) VALUES (?, ?, ?, 'rejected', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.etfCode,
            normalizedAsOf,
            input.sourceKind,
            Math.max(0, Math.trunc(input.excludedZeroRowCount ?? 0)),
            Number.isFinite(input.equityWeight ?? 0) ? (input.equityWeight ?? 0) : 0,
            Number.isFinite(input.cashWeight ?? 0) ? (input.cashWeight ?? 0) : 0,
            Number.isFinite(input.nonEquityWeight ?? 0) ? (input.nonEquityWeight ?? 0) : 0,
            input.totalEvalAmount ?? null,
            input.reportedRatioSum ?? null,
            input.payloadSha256,
            safeReason,
            input.syncRunId ?? null,
            canonicalFetchedAt,
          );
        const insertedId = Number(res.lastInsertRowid);
        const row = this.db
          .prepare('SELECT * FROM etf_constituent_snapshots WHERE id = ?')
          .get(insertedId) as Record<string, unknown>;
        const snapshotMeta = this.mapEtfSnapshotMetaRow(row);
        this.pruneEtfSnapshotsInTx(input.etfCode, input.sourceKind);
        return {
          action: 'recorded_rejected',
          snapshot: snapshotMeta,
        };
      }

      const existing = this.db
        .prepare(
          `SELECT id, payload_sha256
           FROM etf_constituent_snapshots
           WHERE etf_code = ? AND as_of_date = ? AND source_kind = ? AND status = 'verified'`,
        )
        .get(input.etfCode, normalizedAsOf, input.sourceKind) as
        | { id: number | bigint; payload_sha256: string }
        | undefined;

      if (existing && String(existing.payload_sha256) === input.payloadSha256) {
        const existingId = Number(existing.id);
        this.db
          .prepare(
            `UPDATE etf_constituent_snapshots
             SET fetched_at = ?, sync_run_id = COALESCE(?, sync_run_id)
             WHERE id = ?`,
          )
          .run(canonicalFetchedAt, input.syncRunId ?? null, existingId);
        const updatedRow = this.db
          .prepare('SELECT * FROM etf_constituent_snapshots WHERE id = ?')
          .get(existingId) as Record<string, unknown>;
        const snapshotMeta = this.mapEtfSnapshotMetaRow(updatedRow);
        this.pruneEtfSnapshotsInTx(input.etfCode, input.sourceKind);
        return {
          action: 'refreshed_unchanged',
          snapshot: snapshotMeta,
        };
      }

      let action: 'inserted' | 'replaced_verified' = 'inserted';
      if (existing) {
        this.deleteEtfSnapshotsByIdsInTx([Number(existing.id)]);
        action = 'replaced_verified';
      }

      const res = this.db
        .prepare(
          `INSERT INTO etf_constituent_snapshots (
             etf_code, as_of_date, source_kind, status,
             constituent_count, excluded_zero_row_count,
             equity_weight, cash_weight, non_equity_weight,
             total_eval_amount, reported_ratio_sum,
             payload_sha256, reject_reason, sync_run_id, fetched_at
           ) VALUES (?, ?, ?, 'verified', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          input.etfCode,
          normalizedAsOf,
          input.sourceKind,
          input.constituents.length,
          Math.max(0, Math.trunc(input.excludedZeroRowCount ?? 0)),
          input.equityWeight,
          input.cashWeight,
          input.nonEquityWeight,
          input.totalEvalAmount ?? null,
          input.reportedRatioSum ?? null,
          input.payloadSha256,
          input.syncRunId ?? null,
          canonicalFetchedAt,
        );
      const snapshotId = Number(res.lastInsertRowid);
      const insertConstituent = this.db.prepare(
        `INSERT INTO etf_constituents (
           snapshot_id, constituent_code, constituent_name, weight, shares, eval_amount, reported_ratio
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of input.constituents) {
        insertConstituent.run(
          snapshotId,
          c.code,
          c.name,
          c.weight,
          c.shares,
          c.evalAmount,
          c.reportedRatio,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM etf_constituent_snapshots WHERE id = ?')
        .get(snapshotId) as Record<string, unknown>;
      const snapshotMeta = this.mapEtfSnapshotMetaRow(row);
      this.pruneEtfSnapshotsInTx(input.etfCode, input.sourceKind);
      return {
        action,
        snapshot: snapshotMeta,
      };
    };

    return this.db.isTransaction ? runBody() : this.runInImmediateTx(runBody);
  }

  /** `(etf_code, source_kind)` 단위로 `verified 10`·`rejected 5` 보관 상한을 수동 강제한다. */
  pruneEtfSnapshots(
    etfCode: string,
    sourceKind: EtfPdfSourceKind,
  ): { deletedVerified: number; deletedRejected: number } {
    return this.db.isTransaction
      ? this.pruneEtfSnapshotsInTx(etfCode, sourceKind)
      : this.runInImmediateTx(() => this.pruneEtfSnapshotsInTx(etfCode, sourceKind));
  }

  /** 지정 스냅샷 ID의 구성종목 목록을 코드 오름차순으로 동기 조회한다. */
  getEtfConstituents(snapshotId: number): VerifiedEtfConstituent[] {
    const rows = this.db
      .prepare(
        `SELECT constituent_code, constituent_name, weight, shares, eval_amount, reported_ratio
         FROM etf_constituents
         WHERE snapshot_id = ?
         ORDER BY constituent_code ASC`,
      )
      .all(snapshotId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      code: String(r.constituent_code),
      name: String(r.constituent_name),
      weight: Number(r.weight),
      shares: r.shares === null || r.shares === undefined ? null : Number(r.shares),
      evalAmount:
        r.eval_amount === null || r.eval_amount === undefined ? null : Number(r.eval_amount),
      reportedRatio:
        r.reported_ratio === null || r.reported_ratio === undefined
          ? null
          : Number(r.reported_ratio),
    }));
  }

  /**
   * 지정 ETF의 결정론적 최신 `verified` 스냅샷(`as_of_date DESC` → 공식 원천 우선 → `fetched_at DESC` → `id DESC`)과
   * 전체 구성종목을 동기 조회한다.
   */
  getLatestVerifiedEtfSnapshot(etfCode: string): StoredEtfConstituentSnapshot | null {
    if (!ETF_SYMBOL_CODE_REGEX.test(etfCode)) return null;
    const row = this.selectLatestVerifiedEtfSnapshotRow(etfCode);
    if (!row) return null;
    const meta = this.mapEtfSnapshotMetaRow(row);
    return {
      ...meta,
      constituents: this.getEtfConstituents(meta.id),
    };
  }

  /** 지정 ETF의 최신 `rejected` 스냅샷 메타데이터를 동기 조회한다. */
  getLatestRejectedEtfSnapshotMeta(etfCode: string): StoredEtfConstituentSnapshotMeta | null {
    if (!ETF_SYMBOL_CODE_REGEX.test(etfCode)) return null;
    const row = this.db
      .prepare(
        `SELECT *
         FROM etf_constituent_snapshots
         WHERE etf_code = ? AND status = 'rejected'
         ORDER BY fetched_at DESC, id DESC
         LIMIT 1`,
      )
      .get(etfCode) as Record<string, unknown> | undefined;
    return row ? this.mapEtfSnapshotMetaRow(row) : null;
  }

  /**
   * 지정 `verified` 스냅샷보다 `as_of_date`가 더 최신이거나, 동일 `as_of_date`에서 더 뒤에 적재된
   * 모든 `rejected` 스냅샷 메타데이터를 최신순으로 동기 조회한다(내용 검증 거부에 의한 과거 `verified` 무효화 판정용).
   */
  listEtfRejectedSnapshotsNewerThan(params: {
    readonly etfCode: string;
    readonly asOfDate: string;
    readonly fetchedAt: string;
    readonly id: number;
  }): StoredEtfConstituentSnapshotMeta[] {
    if (!ETF_SYMBOL_CODE_REGEX.test(params.etfCode)) return [];
    const rows = this.db
      .prepare(
        `SELECT *
         FROM etf_constituent_snapshots
         WHERE etf_code = ?
           AND status = 'rejected'
           AND (
             as_of_date > ?
             OR (
               as_of_date = ?
               AND (
                 fetched_at > ?
                 OR (fetched_at = ? AND id > ?)
               )
             )
           )
         ORDER BY as_of_date DESC, fetched_at DESC, id DESC`,
      )
      .all(
        params.etfCode,
        params.asOfDate,
        params.asOfDate,
        params.fetchedAt,
        params.fetchedAt,
        params.id,
      ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEtfSnapshotMetaRow(r));
  }

  /**
   * 저장된 ETF별 최신 `verified`·`rejected` 스냅샷 요약을 조회한다 (`GET /api/data/etf-pdf`용).
   * - `codes`가 명시되면(`[]` 포함) 해당 코드만 조회하고, 생략(`undefined`) 시 `defaultLimit`(기본 `50`)까지만 조회한다.
   */
  listEtfSnapshotSummaries(
    codes?: readonly string[],
    defaultLimit = ETF_PDF_MAX_SYNC_CODES,
  ): Array<{
    etfCode: string;
    latestVerified: StoredEtfConstituentSnapshotMeta | null;
    latestRejected: StoredEtfConstituentSnapshotMeta | null;
  }> {
    let targetCodes: string[];
    if (codes !== undefined) {
      targetCodes = [...new Set(codes.filter((c) => ETF_SYMBOL_CODE_REGEX.test(c)))];
    } else {
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(defaultLimit)));
      const rows = this.db
        .prepare(
          'SELECT DISTINCT etf_code FROM etf_constituent_snapshots ORDER BY etf_code ASC LIMIT ?',
        )
        .all(safeLimit) as Array<{ etf_code: string }>;
      targetCodes = rows.map((r) => String(r.etf_code));
    }
    return targetCodes.map((etfCode) => {
      const vRow = this.selectLatestVerifiedEtfSnapshotRow(etfCode);
      return {
        etfCode,
        latestVerified: vRow ? this.mapEtfSnapshotMetaRow(vRow) : null,
        latestRejected: this.getLatestRejectedEtfSnapshotMeta(etfCode),
      };
    });
  }

  /** 부모 스냅샷이 없는 고아 `etf_constituents` 행 수를 반환한다(불변식 검증용 · 항상 `0`). */
  countOrphanEtfConstituents(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM etf_constituents c
         WHERE NOT EXISTS (
           SELECT 1 FROM etf_constituent_snapshots s WHERE s.id = c.snapshot_id
         )`,
      )
      .get() as { cnt?: number | bigint } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** 원천 식별자(`fId` / `ISIN`) 캐시 매핑을 조회한다. */
  getEtfSourceMapping(
    etfCode: string,
    sourceKind: EtfPdfAdapterSourceKind,
  ): StoredEtfSourceMapping | null {
    if (!ETF_SYMBOL_CODE_REGEX.test(etfCode)) return null;
    const row = this.db
      .prepare('SELECT * FROM etf_source_mappings WHERE etf_code = ? AND source_kind = ?')
      .get(etfCode, sourceKind) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      etfCode: String(row.etf_code),
      sourceKind: String(row.source_kind) as EtfPdfAdapterSourceKind,
      externalId: String(row.external_id),
      isin: row.isin === null || row.isin === undefined ? null : String(row.isin),
      etfName: row.etf_name === null || row.etf_name === undefined ? null : String(row.etf_name),
      verifiedAt: String(row.verified_at),
      updatedAt: String(row.updated_at),
    };
  }

  /** 원천 식별자(`fId` / `ISIN`) 캐시 매핑을 검증 후 원자 업서트한다. */
  saveEtfSourceMapping(input: {
    etfCode: string;
    sourceKind: EtfPdfAdapterSourceKind;
    externalId: string;
    isin?: string | null;
    etfName?: string | null;
    nowIso: string;
  }): StoredEtfSourceMapping {
    if (!ETF_SYMBOL_CODE_REGEX.test(input.etfCode)) {
      throw new Error('유효하지 않은 ETF 종목코드입니다.');
    }
    if (input.sourceKind === 'kodex_api' && !KODEX_FID_REGEX.test(input.externalId)) {
      throw new Error('유효하지 않은 KODEX fId 형식입니다.');
    }
    if (input.sourceKind === 'tiger_ajax' && !TIGER_KR7_ISIN_REGEX.test(input.externalId)) {
      throw new Error('유효하지 않은 TIGER KR7 ISIN 형식입니다.');
    }
    const runBody = (): StoredEtfSourceMapping => {
      this.db
        .prepare(
          `INSERT INTO etf_source_mappings (
             etf_code, source_kind, external_id, isin, etf_name, verified_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(etf_code, source_kind) DO UPDATE SET
             external_id = excluded.external_id,
             isin = excluded.isin,
             etf_name = excluded.etf_name,
             verified_at = excluded.verified_at,
             updated_at = excluded.updated_at`,
        )
        .run(
          input.etfCode,
          input.sourceKind,
          input.externalId,
          input.isin ?? null,
          input.etfName ?? null,
          input.nowIso,
          input.nowIso,
        );
      return this.getEtfSourceMapping(input.etfCode, input.sourceKind)!;
    };
    return this.db.isTransaction ? runBody() : this.runInImmediateTx(runBody);
  }

  /** 원천 매핑이 무효(`404` 또는 결속 불일치)일 때 캐시 행을 즉시 삭제한다. */
  deleteEtfSourceMapping(etfCode: string, sourceKind: EtfPdfAdapterSourceKind): boolean {
    const runBody = (): boolean => {
      const res = this.db
        .prepare('DELETE FROM etf_source_mappings WHERE etf_code = ? AND source_kind = ?')
        .run(etfCode, sourceKind);
      return Number(res.changes ?? 0) > 0;
    };
    return this.db.isTransaction ? runBody() : this.runInImmediateTx(runBody);
  }

  /**
   * `--dry-run` 전용 비변이 메모리 스냅샷 로더:
   * - 대상 DB 파일이 존재하지 않으면 디스크에 빈 파일·디렉터리·WAL/SHM을 일절 생성하지 않고 순수 `:memory:` `Store`를 반환한다.
   * - 대상 DB 파일이 존재하면 `SQLITE_OPEN_READONLY`로만 열어 DDL·재시작 상태 변이 없이 자동 수집 대상 선정에 필요한 읽기 전용 테이블만 `:memory:`로 복제한다.
   */
  static openInMemoryDryRunSnapshot(sourceDbPath: string): Store {
    const memStore = new Store(':memory:');
    if (sourceDbPath === ':memory:' || !existsSync(sourceDbPath)) {
      return memStore;
    }
    const roDb = new DatabaseSync(sourceDbPath, { open: true, readOnly: true });
    try {
      const tablesToMirror = [
        'workspace',
        'market_master',
        'market_instruments',
        'market_removed',
        'morning_reports',
        'morning_carry',
      ] as const;
      for (const tbl of tablesToMirror) {
        const hasTable = roDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(tbl);
        if (!hasTable) continue;
        const srcCols = new Set(
          (roDb.prepare(`PRAGMA table_info(${tbl})`).all() as Array<{ name?: unknown }>).map((c) =>
            String(c.name),
          ),
        );
        const dstCols = (
          memStore.db.prepare(`PRAGMA table_info(${tbl})`).all() as Array<{ name?: unknown }>
        )
          .map((c) => String(c.name))
          .filter((name) => srcCols.has(name));
        if (dstCols.length === 0) continue;
        const colCsv = dstCols.join(', ');
        const placeholders = dstCols.map(() => '?').join(', ');
        const rows = roDb.prepare(`SELECT ${colCsv} FROM ${tbl}`).all() as Array<
          Record<string, unknown>
        >;
        memStore.db.exec(`DELETE FROM ${tbl}`);
        const ins = memStore.db.prepare(
          `INSERT INTO ${tbl} (${colCsv}) VALUES (${placeholders})`,
        );
        for (const r of rows) {
          const vals = dstCols.map((col) => {
            const v = r[col];
            return v === undefined ? null : (v as string | number | bigint | Uint8Array | null);
          });
          ins.run(...vals);
        }
      }
      memStore.workspaceCache = null;
      return memStore;
    } finally {
      roDb.close();
    }
  }

  private readDataVersion(): number {
    const row = this.db.prepare('PRAGMA data_version').get() as
      | { data_version?: unknown }
      | undefined;
    return Number(row?.data_version ?? 0);
  }
  private readWorkspaceUncached(): State {
    const row = this.db.prepare('SELECT body FROM workspace WHERE id=1').get();
    return JSON.parse(row!.body as string) as State;
  }
  private markWorkspaceWrittenInTx(): void {
    this.pendingTxWorkspaceWrite = true;
    this.workspaceCache = null;
  }
  private recordCommittedWorkspaceWrite(): void {
    this.commitGeneration += 1;
    this.workspaceCache = null;
  }
  /**
   * `PRAGMA data_version`(외부 커넥션·프로세스 쓰기 감지)과 로컬 `commitGeneration`(동일 커넥션 COMMIT 세대)을
   * 결합해 동결(`Object.freeze`)된 캐시 원본 `State`를 반환한다. 트랜잭션 내부에서는 항상 캐시를 우회한다.
   */
  private getWorkspaceCachedRef(): State {
    if (this.db.isTransaction) {
      return this.readWorkspaceUncached();
    }
    const dataVersionBefore = this.readDataVersion();
    if (
      this.workspaceCache !== null &&
      this.workspaceCache.dataVersion === dataVersionBefore &&
      this.workspaceCache.commitGeneration === this.commitGeneration
    ) {
      return this.workspaceCache.state;
    }
    const parsed = deepFreeze(this.readWorkspaceUncached());
    const dataVersionAfter = this.readDataVersion();
    if (dataVersionBefore === dataVersionAfter) {
      this.workspaceCache = {
        dataVersion: dataVersionBefore,
        commitGeneration: this.commitGeneration,
        state: parsed,
      };
    } else {
      this.workspaceCache = null;
    }
    return parsed;
  }
  read(): State {
    this.flushPendingRotationWarnings();
    if (this.db.isTransaction) {
      return this.readWorkspaceUncached();
    }
    return structuredClone(this.getWorkspaceCachedRef());
  }
  update<T>(fn: (state: State) => T): T {
    if (!this.db.isTransaction) {
      this.flushPendingRotationWarnings();
    }
    return this.runInImmediateTx(() => {
      const row = this.db.prepare('SELECT body FROM workspace WHERE id=1').get();
      const state = JSON.parse(row!.body as string) as State;
      const result = fn(state);
      state.revision += 1;
      this.db.prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(state));
      this.markWorkspaceWrittenInTx();
      return result;
    });
  }
  /**
   * 현재 SQLite 연결의 `PRAGMA busy_timeout`(밀리초)을 설정한다.
   */
  setBusyTimeout(timeoutMs: number): void {
    const safeMs = Math.max(0, Math.min(60_000, Math.trunc(timeoutMs)));
    this.db.exec(`PRAGMA busy_timeout = ${safeMs}`);
  }
  /**
   * 정지·보류 플러시 등 이벤트 루프를 길게 블로킹하면 안 되는 경로에서
   * 일시적으로 `busy_timeout` 상한을 낮춰 실행한 뒤 원래 설정값을 복원한다.
   */
  withBusyTimeoutCap<T>(maxTimeoutMs: number, fn: () => T): T {
    if (this.db.isTransaction) {
      return fn();
    }
    const cappedMs = Math.max(0, Math.min(60_000, Math.trunc(maxTimeoutMs)));
    let prevTimeout = 5_000;
    let changed = false;
    try {
      const row = this.db.prepare('PRAGMA busy_timeout').get() as { timeout?: unknown } | undefined;
      if (typeof row?.timeout === 'number' && Number.isFinite(row.timeout)) {
        prevTimeout = Math.max(0, Math.trunc(row.timeout));
      }
      if (prevTimeout > cappedMs) {
        this.db.exec(`PRAGMA busy_timeout = ${cappedMs}`);
        changed = true;
      }
    } catch {
      changed = false;
    }
    try {
      return fn();
    } finally {
      if (changed) {
        try {
          this.db.exec(`PRAGMA busy_timeout = ${prevTimeout}`);
        } catch {
          // 연결이 이미 닫힌 경우 복원 오류는 무시한다.
        }
      }
    }
  }
  /** 저장소 SQLite 연결 열림 여부(쓰기·외부 I/O 없음). */
  get isOpen(): boolean {
    return !this.closed;
  }
  /**
   * 무부하 readiness 점검용 극경량 읽기 프로브(`SELECT 1`).
   * DB 쓰기나 테이블 스캔 없이 SQLite 연결이 실제로 열려 있고 읽기 가능한지만 확인한다.
   */
  checkReady(): { ok: true } | { ok: false; reason: 'store_closed' | 'store_unreadable' } {
    if (this.closed) {
      return { ok: false, reason: 'store_closed' };
    }
    try {
      const row = this.db.prepare('SELECT 1 AS ok').get() as { ok?: unknown } | undefined;
      if (row?.ok === 1) {
        return { ok: true };
      }
      return { ok: false, reason: 'store_unreadable' };
    } catch {
      return { ok: false, reason: 'store_unreadable' };
    }
  }
  /**
   * 2단계 `live_paper` 컨테이너 첫 기동 시 영속 `workspace.sqlite` 내부에 고유 원장 인스턴스 ID를 봉인·조회하고
   * 현재 `workspace.schema_version`과 함께 반환한다(`.gon-stock03-live-paper-boot.json` 원장 정체성 결합용).
   */
  ensureLivePaperLedgerIdentity(): {
    readonly ledgerInstanceId: string;
    readonly schemaVersion: number;
  } {
    if (this.closed) {
      throw new Error('닫힌 Store에서는 live_paper 원장 정체성을 봉인할 수 없습니다.');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _gon_live_paper_ledger_identity (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        instance_id TEXT NOT NULL,
        sealed_at TEXT NOT NULL
      )
    `);
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const existing = this.db
      .prepare('SELECT instance_id FROM _gon_live_paper_ledger_identity WHERE id = 1')
      .get() as { instance_id?: unknown } | undefined;
    let ledgerInstanceId: string;
    if (typeof existing?.instance_id === 'string' && uuidRe.test(existing.instance_id)) {
      ledgerInstanceId = existing.instance_id;
    } else {
      ledgerInstanceId = randomUUID().toLowerCase();
      this.db
        .prepare(
          `INSERT INTO _gon_live_paper_ledger_identity (id, instance_id, sealed_at)
           VALUES (1, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             instance_id = excluded.instance_id,
             sealed_at = excluded.sealed_at`,
        )
        .run(ledgerInstanceId, new Date().toISOString());
    }
    const wsRow = this.db
      .prepare('SELECT schema_version FROM workspace WHERE id = 1')
      .get() as { schema_version?: unknown } | undefined;
    const schemaVersion =
      typeof wsRow?.schema_version === 'number' && Number.isInteger(wsRow.schema_version)
        ? wsRow.schema_version
        : 1;
    return { ledgerInstanceId, schemaVersion };
  }
  close(options?: { preserveHeldLeases?: boolean }): void {
    if (this.closed) return;
    this.closed = true;
    this.workspaceCache = null;
    this.accountLease.close(options);
    this.db.close();
  }
}
