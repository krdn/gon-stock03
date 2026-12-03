/**
 * `/paper` 자율 모의매매 원장 → `/strategies` 읽기 전용 체결 피드백 리더(`server/research/paper-feedback-reader.ts`).
 * - 엄격 사이드카 3분기 정책으로 SQLite 사이드카(`-wal`/`-shm`/`-journal`) 무단 생성을 0바이트 원천 차단한다:
 *   1) 완전 무사이드카(`-wal`, `-shm`, `-journal` 전무): 오직 `?immutable=1` + `{ readOnly: true }`로만 연다.
 *      실패 시 사이드카 재조회 결과 WAL+SHM 둘 다 새로 생긴 경우에만 `{ readOnly: true }` 1회 재시도, 그 외 `DB_UNAVAILABLE_WITHOUT_SIDECARS`.
 *   2) 활성 WAL+SHM 완비(`-wal`+`-shm` 모두 존재, `-journal` 부재): `{ readOnly: true }`로 연다.
 *   3) 불완전 사이드카(`-wal` 단독, `-shm` 단독, `-journal` 존재): 열기 거부(`INCOMPLETE_WAL_SIDECAR`).
 * - 모든 파일·사이드카 `lstatSync`를 `try/catch`로 감싸 `EACCES`/`EIO`가 HTTP 500으로 전파되지 않도록 격리한다.
 * - `account` 컬럼(KIS 계좌 지문)은 절대 응답에 노출하지 않으며, 모든 autopilot 테이블의 최신 활동 시각을 통합 비교해
 *   가장 최근 활동한 대표 1개 계정 기준으로 집계하고 `accountCount`만 반환한다.
 * - 체결금액(`fillAmount`)은 운영 쓰기 경로(`server/paper.ts` + `server/order-history.ts`)와 동일하게 오직 `paper_audit` 테이블의
 *   유일 일치(unambiguous) 대조 근거에서만 추출하며, `paper_orders.body.fillAmount`는 신뢰하지 않는다.
 * - 원천 결정가(신호 시점 기준가)가 없는 슬리피지·B군 마찰 비교는 추정하지 않고 정직하게 `null`로 고정한다.
 */
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const PAPER_FEEDBACK_RECENT_SESSIONS_LIMIT = 14 as const;
export const PAPER_FEEDBACK_EVENTS_LIMIT = 200 as const;
export const PAPER_FEEDBACK_SLIPPAGE_STATUS = 'UNAVAILABLE_NO_DECISION_REF_PRICE' as const;

const SAFE_EVENT_KIND_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_OFFSET_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const MATCHABLE_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'accepted',
  'partial',
  'filled',
  'cancelled',
]);

const MATCHABLE_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  'reconcile',
  'recovery-confirm',
]);

const AUTOPILOT_CORE_TABLES = [
  'autopilot_daily_close',
  'autopilot_claims',
  'autopilot_positions',
  'autopilot_loss_latch',
  'autopilot_signal_books',
  'autopilot_events',
] as const;

export type PaperFeedbackState = 'ok' | 'empty' | 'missing' | 'error';

export interface PaperFeedbackSessionDto {
  day: string;
  completeness: 'complete' | 'partial';
  closingEquity: number | null;
  pnlAmount: number | null;
  pnlPct: number | null;
  ordersCount: number;
  filledBuyCount: number;
  filledSellCount: number;
}

export interface PaperFeedbackSummaryDto {
  // 1. 주문·체결률
  claimsCount: number;
  matchedOrdersCount: number;
  filledOrdersCount: number;
  partialOrOpenOrdersCount: number;
  rejectedOrCancelledOrdersCount: number;
  totalRequestedQty: number;
  totalFilledQty: number;
  qtyFillRate: number | null;
  closeOrdersCount: number;
  closeFilledBuyCount: number;
  closeFilledSellCount: number;
  closeOrderFillRate: number | null;
  unverifiedReconcileDays: number;

  // 2. 체결가-지정가 괴리 (bps, paper_audit 유일 일치 실측 표본 한정)
  avgLimitDeviationBps: number | null;
  limitDeviationSampleCount: number;
  fillAmountCoverageRate: number | null;

  // 3. 신호 기준가 대비 슬리피지 & B군 마찰 비교 (원천 결정가 부재로 정직한 null 고정)
  realizedSlippageBps: null;
  slippageStatus: typeof PAPER_FEEDBACK_SLIPPAGE_STATUS;
  bGroupFrictionComparisonBps: null;

  // 4. 일별·누적 관측 손익 및 종가 낙폭 (complete 일자 한정, 입출금 미조정 명시)
  daysObserved: number;
  completeDays: number;
  partialDays: number;
  observedDailyPnlSum: number | null;
  latestClosingEquity: number | null;
  observedPeakToTroughDrawdownPct: number | null;
  sampleFirstDay: string | null;
  sampleLastDay: string | null;
  isCashFlowAdjusted: false;

  // 5. 리스크·스튜디오 브리지·이벤트 텔레메트리
  currentPositionsCount: number;
  lossLatchTriggeredDays: number;
  studioBridgedCandidatesCount: number;
  studioBridgedReflectionsCount: number;
  studioEvidenceSymbolsCount: number;
  recentEventCountsByType: Record<string, number>;
  eventsTruncatedLimit: typeof PAPER_FEEDBACK_EVENTS_LIMIT;
}

export interface PaperFeedbackResponse {
  state: PaperFeedbackState;
  reason: string | null;
  accountCount: number;
  summary: PaperFeedbackSummaryDto | null;
  recentSessions: PaperFeedbackSessionDto[];
}

export interface ReadPaperFeedbackOptions {
  workspaceDbPath: string;
}

type FileStatProbe =
  | { kind: 'missing' }
  | { kind: 'present'; isFile: boolean; isSymlink: boolean }
  | { kind: 'error' };

function safeLstatProbe(filePath: string): FileStatProbe {
  try {
    const st = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!st) return { kind: 'missing' };
    return { kind: 'present', isFile: st.isFile(), isSymlink: st.isSymbolicLink() };
  } catch {
    return { kind: 'error' };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toNonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function toNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function normalizeOrderId(id: string): string {
  return id.replace(/^0+(?=\d)/, '');
}

/** `server/kis.ts:12` KIS 주문번호 계약(1~10자리 양의 숫자 문자열). */
function isValidKisBrokerId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,10}$/.test(value) && Number(value) > 0;
}

/** `server/kis.ts:13` KIS 기관번호 계약(1~5자리 양의 숫자 문자열). */
function isValidKisOrganization(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,5}$/.test(value) && Number(value) > 0;
}

function peekNormalizedBrokerId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 0) {
    return normalizeOrderId(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return normalizeOrderId(String(value));
  }
  return undefined;
}

function parseAuditTimestampMs(value: unknown): number {
  if (typeof value !== 'string' || !ISO_OFFSET_DATETIME_RE.test(value.trim())) {
    return -Infinity;
  }
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : -Infinity;
}

function makeMissingResponse(reason: string | null = null): PaperFeedbackResponse {
  return {
    state: 'missing',
    reason,
    accountCount: 0,
    summary: null,
    recentSessions: [],
  };
}

function makeEmptyResponse(accountCount = 0): PaperFeedbackResponse {
  return {
    state: 'empty',
    reason: null,
    accountCount,
    summary: null,
    recentSessions: [],
  };
}

function makeErrorResponse(reason: string): PaperFeedbackResponse {
  return {
    state: 'error',
    reason,
    accountCount: 0,
    summary: null,
    recentSessions: [],
  };
}

function queryExistingTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
    name?: unknown;
  }>;
  const set = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string') {
      set.add(row.name);
    }
  }
  return set;
}

function hasTableColumns(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
  tableName: string,
  requiredColumns: readonly string[],
): boolean {
  if (!tables.has(tableName)) return false;
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>).map((c) =>
      typeof c.name === 'string' ? c.name : '',
    ),
  );
  return requiredColumns.every((col) => cols.has(col));
}

function parseActivityTimestampMs(ts: unknown, day: unknown): number {
  if (typeof ts === 'string' && ts.trim().length > 0) {
    const ms = Date.parse(ts.trim());
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof day === 'string' && ISO_DAY_RE.test(day.trim())) {
    const ms = Date.parse(`${day.trim()}T00:00:00.000+09:00`);
    if (Number.isFinite(ms)) return ms;
  }
  return -Infinity;
}

/**
 * 존재하는 모든 autopilot 테이블의 계정별 최신 활동 시각을 통합 비교해
 * 가장 최근 활동한 대표 1개 계정과 전체 고유 계정 수를 산출한다.
 */
function collectAccountStats(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
): { accountCount: number; targetAccount: string | null } {
  const accountActivity = new Map<string, { latestMs: number; latestDay: string }>();

  const recordActivity = (accountRaw: unknown, tsRaw: unknown, dayRaw: unknown): void => {
    if (typeof accountRaw !== 'string' || accountRaw.length === 0) return;
    const ms = parseActivityTimestampMs(tsRaw, dayRaw);
    const dayStr = typeof dayRaw === 'string' && ISO_DAY_RE.test(dayRaw) ? dayRaw : '';
    const prev = accountActivity.get(accountRaw);
    if (!prev) {
      accountActivity.set(accountRaw, { latestMs: ms, latestDay: dayStr });
      return;
    }
    if (ms > prev.latestMs || (ms === prev.latestMs && dayStr > prev.latestDay)) {
      accountActivity.set(accountRaw, { latestMs: ms, latestDay: dayStr });
    }
  };

  const activityQueries: Array<{ table: string; sql: string }> = [
    {
      table: 'autopilot_daily_close',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_daily_close GROUP BY account',
    },
    {
      table: 'autopilot_claims',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_claims GROUP BY account',
    },
    {
      table: 'autopilot_positions',
      sql: 'SELECT account, MAX(updated_at) AS ts, NULL AS max_day FROM autopilot_positions GROUP BY account',
    },
    {
      table: 'autopilot_signal_books',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_signal_books GROUP BY account',
    },
    {
      table: 'autopilot_loss_latch',
      sql: 'SELECT account, MAX(updated_at) AS ts, MAX(day) AS max_day FROM autopilot_loss_latch GROUP BY account',
    },
    {
      table: 'autopilot_events',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_events GROUP BY account',
    },
  ];

  for (const q of activityQueries) {
    if (!tables.has(q.table)) continue;
    const rows = db.prepare(q.sql).all() as Array<{
      account?: unknown;
      ts?: unknown;
      max_day?: unknown;
    }>;
    for (const row of rows) {
      recordActivity(row.account, row.ts, row.max_day);
    }
  }

  let targetAccount: string | null = null;
  let bestMs = -Infinity;
  let bestDay = '';

  for (const [account, info] of accountActivity.entries()) {
    if (
      targetAccount === null ||
      info.latestMs > bestMs ||
      (info.latestMs === bestMs && info.latestDay > bestDay) ||
      (info.latestMs === bestMs && info.latestDay === bestDay && account > targetAccount)
    ) {
      targetAccount = account;
      bestMs = info.latestMs;
      bestDay = info.latestDay;
    }
  }

  return {
    accountCount: accountActivity.size,
    targetAccount,
  };
}

/**
 * `server/order-history.ts:195-331`과 동일한 유일 일치(unambiguous) 규칙으로
 * `paper_audit` 대조 근거에서 체결금액(`fillAmount`)을 추출한다.
 * - 복수 일치, 손상 필드, 미일치, `paper_orders.body.fillAmount` 단독 값은 모두 배제한다.
 */
function extractUniqueAuditFillAmount(
  selectAuditsStmt: ReturnType<DatabaseSync['prepare']> | null,
  requestId: string,
  order: Record<string, unknown>,
  orderQty: number,
  orderFilled: number,
  orderPrice: number | null,
  orderSide: 'buy' | 'sell' | null,
): number | null {
  if (!selectAuditsStmt || orderFilled <= 0 || orderPrice === null || orderSide === null) {
    return null;
  }

  const rawBrokerId = order.brokerId;
  const rawOrganization = order.organization;
  const tradeDate = typeof order.tradeDate === 'string' ? order.tradeDate : '';
  const code = typeof order.code === 'string' ? order.code : '';
  const status = typeof order.status === 'string' ? order.status : '';
  const remaining = toFiniteNumberOrNull(order.remaining);
  const rawOrderType = order.orderType;

  const hasValidBrokerId = isValidKisBrokerId(rawBrokerId);
  const hasValidOrg = rawOrganization === undefined || isValidKisOrganization(rawOrganization);
  const hasValidOrderType = rawOrderType === undefined || rawOrderType === 'market';

  if (
    !hasValidBrokerId ||
    !hasValidOrg ||
    !hasValidOrderType ||
    tradeDate.length === 0 ||
    code.length === 0 ||
    remaining === null ||
    !MATCHABLE_ORDER_STATUSES.has(status)
  ) {
    return null;
  }

  const targetBrokerId = normalizeOrderId(rawBrokerId);
  const targetOrg = isValidKisOrganization(rawOrganization)
    ? normalizeOrderId(rawOrganization)
    : undefined;
  const targetOrderType = rawOrderType === 'market' ? 'market' : 'limit';

  const auditRows = selectAuditsStmt.all(requestId) as Array<{ body?: unknown }>;
  for (const auditRow of auditRows) {
    const envelope = parseJsonObjectSafe(auditRow.body);
    if (!envelope) continue;

    if (
      typeof envelope.action !== 'string' ||
      !MATCHABLE_AUDIT_ACTIONS.has(envelope.action) ||
      typeof envelope.after !== 'string' ||
      !MATCHABLE_ORDER_STATUSES.has(envelope.after) ||
      !isPlainRecord(envelope.evidence)
    ) {
      continue;
    }

    const evidence = envelope.evidence;
    if (evidence.tradeDate !== tradeDate) continue;
    if (!Number.isFinite(parseAuditTimestampMs(evidence.observedAt))) continue;
    if (!Array.isArray(evidence.orders)) continue;

    let matched: Record<string, unknown> | undefined;
    let ambiguous = false;

    for (const rawCand of evidence.orders) {
      if (!isPlainRecord(rawCand)) continue;
      if (
        rawCand.date !== tradeDate ||
        rawCand.code !== code ||
        peekNormalizedBrokerId(rawCand.brokerId) !== targetBrokerId
      ) {
        continue;
      }

      if (
        targetOrg !== undefined &&
        isValidKisOrganization(rawCand.organization) &&
        normalizeOrderId(rawCand.organization) !== targetOrg
      ) {
        continue;
      }

      if (matched !== undefined) {
        ambiguous = true;
        break;
      }

      if (!isValidKisBrokerId(rawCand.brokerId)) {
        ambiguous = true;
        break;
      }

      const candOrg = rawCand.organization;
      const orgMatches =
        targetOrg === undefined
          ? candOrg === undefined || isValidKisOrganization(candOrg)
          : isValidKisOrganization(candOrg) && normalizeOrderId(candOrg) === targetOrg;

      const candOrderType =
        rawCand.orderType === undefined
          ? 'limit'
          : rawCand.orderType === 'market' || rawCand.orderType === 'limit'
            ? rawCand.orderType
            : '__invalid__';

      if (
        !orgMatches ||
        rawCand.side !== orderSide ||
        rawCand.qty !== orderQty ||
        rawCand.filled !== orderFilled ||
        rawCand.remaining !== remaining ||
        rawCand.price !== orderPrice ||
        candOrderType !== targetOrderType
      ) {
        ambiguous = true;
        break;
      }

      matched = rawCand;
    }

    if (!ambiguous && matched !== undefined) {
      const fillAmount = matched.fillAmount;
      if (
        typeof fillAmount === 'number' &&
        Number.isSafeInteger(fillAmount) &&
        fillAmount > 0
      ) {
        return fillAmount;
      }
    }
  }

  return null;
}

function readPaperFeedbackFromHandle(db: DatabaseSync): PaperFeedbackResponse {
  let inReadTx = false;
  try {
    db.exec('BEGIN');
    inReadTx = true;

    const tables = queryExistingTables(db);
    const hasAnyAutopilotTable = AUTOPILOT_CORE_TABLES.some((t) => tables.has(t));
    if (!hasAnyAutopilotTable) {
      return makeMissingResponse('AUTOPILOT_TABLES_MISSING');
    }

    const { accountCount, targetAccount } = collectAccountStats(db, tables);
    if (!targetAccount || accountCount === 0) {
      return makeEmptyResponse(0);
    }

    const hasPaperAudit = hasTableColumns(db, tables, 'paper_audit', ['request_id', 'body']);
    const selectAuditsStmt = hasPaperAudit
      ? db.prepare('SELECT body FROM paper_audit WHERE request_id = ? ORDER BY rowid DESC')
      : null;

    // 1. 주문·체결률 & 2. 체결가-지정가 괴리 (bps, paper_audit 유일 일치 원천 전용)
    let claimsCount = 0;
    let matchedOrdersCount = 0;
    let filledOrdersCount = 0;
    let partialOrOpenOrdersCount = 0;
    let rejectedOrCancelledOrdersCount = 0;
    let totalRequestedQty = 0;
    let totalFilledQty = 0;

    let limitDeviationBpsSum = 0;
    let limitDeviationSampleCount = 0;
    let filledWithPositiveQtyCount = 0;
    let filledWithFillAmountCount = 0;

    if (tables.has('autopilot_claims')) {
      const hasPaperOrders = tables.has('paper_orders');
      const sql = hasPaperOrders
        ? `SELECT c.request_id, c.side, c.intent, c.status AS claim_status, p.body AS order_body
           FROM autopilot_claims c
           LEFT JOIN paper_orders p ON p.request_id = c.request_id
           WHERE c.account = ?`
        : `SELECT c.request_id, c.side, c.intent, c.status AS claim_status, NULL AS order_body
           FROM autopilot_claims c
           WHERE c.account = ?`;

      const rows = db.prepare(sql).all(targetAccount) as Array<{
        request_id?: unknown;
        side?: unknown;
        intent?: unknown;
        claim_status?: unknown;
        order_body?: unknown;
      }>;

      claimsCount = rows.length;
      for (const row of rows) {
        const order = parseJsonObjectSafe(row.order_body);
        if (!order) continue;

        matchedOrdersCount += 1;
        const requestId =
          typeof order.requestId === 'string' && order.requestId.length > 0
            ? order.requestId
            : typeof row.request_id === 'string'
              ? row.request_id
              : '';
        const qty = toNonNegNumber(order.qty);
        const filled = toNonNegNumber(order.filled);
        const orderPrice = toFiniteNumberOrNull(order.price);
        const status =
          typeof order.status === 'string'
            ? order.status
            : typeof row.claim_status === 'string'
              ? row.claim_status
              : '';
        const side =
          order.side === 'buy' || order.side === 'sell'
            ? order.side
            : row.side === 'buy' || row.side === 'sell'
              ? row.side
              : null;

        totalRequestedQty += qty;
        totalFilledQty += filled;

        const isFilled = status === 'filled' || (qty > 0 && filled >= qty);
        if (isFilled) {
          filledOrdersCount += 1;
        } else if (status === 'rejected' || status === 'cancelled') {
          rejectedOrCancelledOrdersCount += 1;
        } else if (
          status === 'partial' ||
          status === 'accepted' ||
          status === 'sending' ||
          status === 'unknown'
        ) {
          partialOrOpenOrdersCount += 1;
        }

        if (filled > 0) {
          filledWithPositiveQtyCount += 1;
          // 운영 쓰기 경로와 동일하게 paper_audit 유일 일치 대조 근거에서만 fillAmount 추출 (paper_orders.body.fillAmount 미신뢰)
          const auditFillAmount =
            requestId.length > 0
              ? extractUniqueAuditFillAmount(
                  selectAuditsStmt,
                  requestId,
                  order,
                  qty,
                  filled,
                  orderPrice,
                  side,
                )
              : null;

          if (auditFillAmount !== null && auditFillAmount > 0) {
            filledWithFillAmountCount += 1;
            // 시장가(price === 0 또는 orderType === 'market')는 지정가 괴리 표본에서 제외
            if (
              orderPrice !== null &&
              orderPrice > 0 &&
              order.orderType !== 'market' &&
              side !== null
            ) {
              const avgFillPrice = auditFillAmount / filled;
              if (Number.isFinite(avgFillPrice) && avgFillPrice > 0) {
                const deviationBps =
                  side === 'buy'
                    ? ((avgFillPrice - orderPrice) / orderPrice) * 10_000
                    : ((orderPrice - avgFillPrice) / orderPrice) * 10_000;
                if (Number.isFinite(deviationBps)) {
                  limitDeviationBpsSum += deviationBps;
                  limitDeviationSampleCount += 1;
                }
              }
            }
          }
        }
      }
    }

    const qtyFillRate =
      totalRequestedQty > 0 ? roundTo(totalFilledQty / totalRequestedQty, 4) : null;
    const avgLimitDeviationBps =
      limitDeviationSampleCount > 0
        ? roundTo(limitDeviationBpsSum / limitDeviationSampleCount, 2)
        : null;
    const fillAmountCoverageRate =
      filledWithPositiveQtyCount > 0
        ? roundTo(filledWithFillAmountCount / filledWithPositiveQtyCount, 4)
        : null;

    // 4. 일별 마감 집계 (`autopilot_daily_close`)
    let daysObserved = 0;
    let completeDays = 0;
    let unverifiedReconcileDays = 0;
    let closeOrdersCount = 0;
    let closeFilledBuyCount = 0;
    let closeFilledSellCount = 0;
    let observedPnlSum = 0;
    let completePnlDaysCount = 0;
    let latestClosingEquity: number | null = null;
    const completeClosingEquities: number[] = [];
    const parsedSessions: PaperFeedbackSessionDto[] = [];

    if (tables.has('autopilot_daily_close')) {
      const closeRows = db
        .prepare(
          'SELECT day, body FROM autopilot_daily_close WHERE account = ? ORDER BY day ASC, created_at ASC, rowid ASC',
        )
        .all(targetAccount) as Array<{ day?: unknown; body?: unknown }>;

      for (const row of closeRows) {
        const body = parseJsonObjectSafe(row.body);
        if (!body) continue;

        const dayStr =
          typeof body.day === 'string' && ISO_DAY_RE.test(body.day)
            ? body.day
            : typeof row.day === 'string' && ISO_DAY_RE.test(row.day)
              ? row.day
              : null;
        if (!dayStr) continue;

        const completeness: 'complete' | 'partial' =
          body.completeness === 'complete' ? 'complete' : 'partial';
        const closingEquity = toFiniteNumberOrNull(body.closingEquity);
        const pnlAmount = toFiniteNumberOrNull(body.pnlAmount);
        const pnlPct = toFiniteNumberOrNull(body.pnlPct);
        const ordersCount = toNonNegInt(body.ordersCount);
        const filledBuyCount = toNonNegInt(body.filledBuyCount);
        const filledSellCount = toNonNegInt(body.filledSellCount);

        daysObserved += 1;
        closeOrdersCount += ordersCount;
        closeFilledBuyCount += filledBuyCount;
        closeFilledSellCount += filledSellCount;

        if (completeness === 'complete') {
          completeDays += 1;
          if (pnlAmount !== null) {
            observedPnlSum += pnlAmount;
            completePnlDaysCount += 1;
          }
          // 0원 종가(전액 손실 100% 낙폭)를 포함하도록 closingEquity >= 0 허용
          if (closingEquity !== null && closingEquity >= 0) {
            latestClosingEquity = closingEquity;
            completeClosingEquities.push(closingEquity);
          } else {
            unverifiedReconcileDays += 1;
          }
        } else {
          unverifiedReconcileDays += 1;
        }

        parsedSessions.push({
          day: dayStr,
          completeness,
          closingEquity,
          pnlAmount,
          pnlPct,
          ordersCount,
          filledBuyCount,
          filledSellCount,
        });
      }
    }

    const partialDays = Math.max(0, daysObserved - completeDays);
    const closeOrderFillRate =
      closeOrdersCount > 0
        ? roundTo((closeFilledBuyCount + closeFilledSellCount) / closeOrdersCount, 4)
        : null;
    const observedDailyPnlSum =
      completePnlDaysCount > 0 ? roundTo(observedPnlSum, 2) : null;

    let observedPeakToTroughDrawdownPct: number | null = null;
    if (completeClosingEquities.length >= 2) {
      let peak = completeClosingEquities[0]!;
      let maxDdPct = 0;
      for (const eq of completeClosingEquities) {
        if (eq > peak) {
          peak = eq;
        } else if (peak > 0) {
          const ddPct = ((peak - eq) / peak) * 100;
          if (ddPct > maxDdPct) {
            maxDdPct = ddPct;
          }
        }
      }
      observedPeakToTroughDrawdownPct = roundTo(maxDdPct, 4);
    }

    const sampleFirstDay = parsedSessions.length > 0 ? parsedSessions[0]!.day : null;
    const sampleLastDay =
      parsedSessions.length > 0 ? parsedSessions[parsedSessions.length - 1]!.day : null;
    const recentSessions = parsedSessions
      .slice(-PAPER_FEEDBACK_RECENT_SESSIONS_LIMIT)
      .reverse();

    // 5. 리스크·스튜디오 브리지·이벤트 텔레메트리
    let currentPositionsCount = 0;
    if (tables.has('autopilot_positions')) {
      const posRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM autopilot_positions WHERE account = ?')
        .get(targetAccount) as { cnt?: unknown } | undefined;
      currentPositionsCount = toNonNegInt(posRow?.cnt);
    }

    let lossLatchTriggeredDays = 0;
    if (tables.has('autopilot_loss_latch')) {
      const latchRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM autopilot_loss_latch WHERE account = ? AND locked = 1')
        .get(targetAccount) as { cnt?: unknown } | undefined;
      lossLatchTriggeredDays = toNonNegInt(latchRow?.cnt);
    }

    const uniqueStudioCandidateIds = new Set<string>();
    const uniqueStudioEvidenceSymbols = new Set<string>();
    let studioBridgedReflectionsCount = 0;
    let maxDailyStudioCandidatesUsed = 0;

    if (tables.has('autopilot_signal_books')) {
      const bookRows = db
        .prepare('SELECT body FROM autopilot_signal_books WHERE account = ?')
        .all(targetAccount) as Array<{ body?: unknown }>;

      for (const row of bookRows) {
        const book = parseJsonObjectSafe(row.body);
        if (!book) continue;

        if (
          typeof book.studioCandidatesUsed === 'number' &&
          Number.isFinite(book.studioCandidatesUsed) &&
          book.studioCandidatesUsed > 0
        ) {
          const cnt = Math.floor(book.studioCandidatesUsed);
          studioBridgedReflectionsCount += cnt;
          if (cnt > maxDailyStudioCandidatesUsed) {
            maxDailyStudioCandidatesUsed = cnt;
          }
        } else if (Array.isArray(book.studioCandidatesUsed)) {
          let dailyCount = 0;
          for (const item of book.studioCandidatesUsed) {
            if (typeof item === 'string' && item.trim().length > 0) {
              uniqueStudioCandidateIds.add(item.trim());
              dailyCount += 1;
            }
          }
          studioBridgedReflectionsCount += dailyCount;
          if (dailyCount > maxDailyStudioCandidatesUsed) {
            maxDailyStudioCandidatesUsed = dailyCount;
          }
        }

        if (Array.isArray(book.candidates)) {
          for (const cand of book.candidates) {
            if (!isPlainRecord(cand)) continue;
            const evidence = isPlainRecord(cand.studioEvidence) ? cand.studioEvidence : null;
            if (!evidence) continue;
            if (typeof evidence.candidateId === 'string' && evidence.candidateId.trim().length > 0) {
              uniqueStudioCandidateIds.add(evidence.candidateId.trim());
            }
            if (typeof cand.code === 'string' && /^\d{6}$/.test(cand.code)) {
              uniqueStudioEvidenceSymbols.add(cand.code);
            }
          }
        }
      }
    }

    const studioBridgedCandidatesCount =
      uniqueStudioCandidateIds.size > 0
        ? uniqueStudioCandidateIds.size
        : maxDailyStudioCandidatesUsed;
    const studioEvidenceSymbolsCount = uniqueStudioEvidenceSymbols.size;

    const recentEventCountsByType: Record<string, number> = {};
    if (tables.has('autopilot_events')) {
      const eventRows = db
        .prepare(
          'SELECT body FROM autopilot_events WHERE account = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        )
        .all(targetAccount, PAPER_FEEDBACK_EVENTS_LIMIT) as Array<{ body?: unknown }>;

      for (const row of eventRows) {
        const ev = parseJsonObjectSafe(row.body);
        if (!ev) continue;
        const kind = typeof ev.kind === 'string' ? ev.kind.trim() : '';
        if (SAFE_EVENT_KIND_RE.test(kind)) {
          recentEventCountsByType[kind] = (recentEventCountsByType[kind] ?? 0) + 1;
        }
      }
    }

    return {
      state: 'ok',
      reason: null,
      accountCount,
      summary: {
        claimsCount,
        matchedOrdersCount,
        filledOrdersCount,
        partialOrOpenOrdersCount,
        rejectedOrCancelledOrdersCount,
        totalRequestedQty,
        totalFilledQty,
        qtyFillRate,
        closeOrdersCount,
        closeFilledBuyCount,
        closeFilledSellCount,
        closeOrderFillRate,
        unverifiedReconcileDays,
        avgLimitDeviationBps,
        limitDeviationSampleCount,
        fillAmountCoverageRate,
        realizedSlippageBps: null,
        slippageStatus: PAPER_FEEDBACK_SLIPPAGE_STATUS,
        bGroupFrictionComparisonBps: null,
        daysObserved,
        completeDays,
        partialDays,
        observedDailyPnlSum,
        latestClosingEquity,
        observedPeakToTroughDrawdownPct,
        sampleFirstDay,
        sampleLastDay,
        isCashFlowAdjusted: false,
        currentPositionsCount,
        lossLatchTriggeredDays,
        studioBridgedCandidatesCount,
        studioBridgedReflectionsCount,
        studioEvidenceSymbolsCount,
        recentEventCountsByType,
        eventsTruncatedLimit: PAPER_FEEDBACK_EVENTS_LIMIT,
      },
      recentSessions,
    };
  } finally {
    if (inReadTx) {
      try {
        db.exec('COMMIT');
      } catch {
        // 읽기 전용 트랜잭션 종료 예외 무시
      }
    }
    db.close();
  }
}

type SidecarClassification =
  | { mode: 'sidecar_free' }
  | { mode: 'active_wal_shm' }
  | { mode: 'incomplete' }
  | { mode: 'stat_error' }
  | { mode: 'unsafe_sidecar' };

function classifyDbSidecars(absDbPath: string): SidecarClassification {
  const wal = safeLstatProbe(`${absDbPath}-wal`);
  const shm = safeLstatProbe(`${absDbPath}-shm`);
  const journal = safeLstatProbe(`${absDbPath}-journal`);

  if (wal.kind === 'error' || shm.kind === 'error' || journal.kind === 'error') {
    return { mode: 'stat_error' };
  }
  if (
    (wal.kind === 'present' && (wal.isSymlink || !wal.isFile)) ||
    (shm.kind === 'present' && (shm.isSymlink || !shm.isFile)) ||
    (journal.kind === 'present' && (journal.isSymlink || !journal.isFile))
  ) {
    return { mode: 'unsafe_sidecar' };
  }

  const hasWal = wal.kind === 'present';
  const hasShm = shm.kind === 'present';
  const hasJournal = journal.kind === 'present';

  if (!hasWal && !hasShm && !hasJournal) {
    return { mode: 'sidecar_free' };
  }
  if (hasWal && hasShm && !hasJournal) {
    return { mode: 'active_wal_shm' };
  }
  return { mode: 'incomplete' };
}

/**
 * `workspace.sqlite`에서 `/paper` 자율 모의매매 체결·마감 피드백을 사이드카 무생성 읽기 전용으로 집계해 반환한다.
 */
export function readPaperFeedback(options: ReadPaperFeedbackOptions): PaperFeedbackResponse {
  const rawWsPath = typeof options.workspaceDbPath === 'string' ? options.workspaceDbPath.trim() : '';
  if (rawWsPath.length === 0 || rawWsPath === ':memory:') {
    return makeMissingResponse('IN_MEMORY_WORKSPACE');
  }

  const absDbPath = path.resolve(rawWsPath);
  const mainProbe = safeLstatProbe(absDbPath);
  if (mainProbe.kind === 'error') {
    return makeErrorResponse('DB_STAT_FAILED');
  }
  if (mainProbe.kind === 'missing') {
    return makeMissingResponse('DB_NOT_FOUND');
  }
  if (mainProbe.isSymlink || !mainProbe.isFile) {
    return makeErrorResponse('UNSAFE_DB_FILE');
  }

  const sidecars = classifyDbSidecars(absDbPath);
  if (sidecars.mode === 'stat_error') {
    return makeErrorResponse('DB_STAT_FAILED');
  }
  if (sidecars.mode === 'unsafe_sidecar') {
    return makeErrorResponse('UNSAFE_SIDECAR_FILE');
  }
  if (sidecars.mode === 'incomplete') {
    return makeErrorResponse('INCOMPLETE_WAL_SIDECAR');
  }

  if (sidecars.mode === 'sidecar_free') {
    // 완전 무사이드카 DB: 오직 ?immutable=1 + readOnly로만 열어 0바이트 사이드카 생성을 강제 차단
    try {
      const immutableUri = `${pathToFileURL(absDbPath).href}?immutable=1`;
      const db = new DatabaseSync(immutableUri, { readOnly: true });
      return readPaperFeedbackFromHandle(db);
    } catch {
      // 실패 시 무단 readOnly 폴백 금지! 사이드카 재조회 결과 WAL+SHM 둘 다 새로 생긴 경우에만 1회 재시도
      const recheck = classifyDbSidecars(absDbPath);
      if (recheck.mode === 'active_wal_shm') {
        try {
          const retryDb = new DatabaseSync(absDbPath, { readOnly: true });
          return readPaperFeedbackFromHandle(retryDb);
        } catch {
          return makeErrorResponse('DB_READ_FAILED');
        }
      }
      if (recheck.mode === 'stat_error') {
        return makeErrorResponse('DB_STAT_FAILED');
      }
      if (recheck.mode === 'incomplete') {
        return makeErrorResponse('INCOMPLETE_WAL_SIDECAR');
      }
      return makeErrorResponse('DB_UNAVAILABLE_WITHOUT_SIDECARS');
    }
  }

  // active_wal_shm: WAL+SHM 둘 다 완비된 활성 DB만 표준 readOnly 열기 허용
  try {
    const db = new DatabaseSync(absDbPath, { readOnly: true });
    return readPaperFeedbackFromHandle(db);
  } catch {
    return makeErrorResponse('DB_READ_FAILED');
  }
}
