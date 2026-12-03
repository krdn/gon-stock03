/**
 * `/paper` 자율 모의매매 원장 → `/strategies` 읽기 전용 체결 피드백 리더(`server/research/paper-feedback-reader.ts`).
 * - `workspace.sqlite`를 `datasets.ts`와 동일한 사이드카 무생성 읽기 전용 패턴(`?immutable=1` + `{ readOnly: true }`,
 *   활성 WAL/SHM 존재 시 표준 `{ readOnly: true }`, 단일 `BEGIN`~`COMMIT` 읽기 트랜잭션)으로 안전 조회한다.
 * - `:memory:` 또는 파일 미존재(`ENOENT`) 시 파일·사이드카를 0바이트도 생성하지 않고 즉시 `state: 'missing'`을 반환한다.
 * - `account` 컬럼(KIS 계좌 지문)은 절대 응답에 노출하지 않으며 대표 1개 계정 기준으로 집계하고 `accountCount`만 반환한다.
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

  // 2. 체결가-지정가 괴리 (bps, 실측 표본 한정)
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
  accountCount: number;
  summary: PaperFeedbackSummaryDto | null;
  recentSessions: PaperFeedbackSessionDto[];
}

export interface ReadPaperFeedbackOptions {
  workspaceDbPath: string;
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

function makeMissingResponse(): PaperFeedbackResponse {
  return {
    state: 'missing',
    accountCount: 0,
    summary: null,
    recentSessions: [],
  };
}

function makeEmptyResponse(accountCount = 0): PaperFeedbackResponse {
  return {
    state: 'empty',
    accountCount,
    summary: null,
    recentSessions: [],
  };
}

function makeErrorResponse(): PaperFeedbackResponse {
  return {
    state: 'error',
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

function collectAccountStats(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
): { accountCount: number; targetAccount: string | null } {
  const distinctAccounts = new Set<string>();
  for (const tableName of AUTOPILOT_CORE_TABLES) {
    if (!tables.has(tableName)) continue;
    const rows = db.prepare(`SELECT DISTINCT account FROM ${tableName}`).all() as Array<{
      account?: unknown;
    }>;
    for (const row of rows) {
      if (typeof row.account === 'string' && row.account.length > 0) {
        distinctAccounts.add(row.account);
      }
    }
  }

  let targetAccount: string | null = null;
  const candidateQueries: Array<{ table: string; sql: string }> = [
    {
      table: 'autopilot_daily_close',
      sql: 'SELECT account FROM autopilot_daily_close ORDER BY day DESC, created_at DESC, rowid DESC LIMIT 1',
    },
    {
      table: 'autopilot_claims',
      sql: 'SELECT account FROM autopilot_claims ORDER BY day DESC, created_at DESC, rowid DESC LIMIT 1',
    },
    {
      table: 'autopilot_signal_books',
      sql: 'SELECT account FROM autopilot_signal_books ORDER BY day DESC, created_at DESC, rowid DESC LIMIT 1',
    },
    {
      table: 'autopilot_events',
      sql: 'SELECT account FROM autopilot_events ORDER BY created_at DESC, rowid DESC LIMIT 1',
    },
    {
      table: 'autopilot_positions',
      sql: 'SELECT account FROM autopilot_positions ORDER BY updated_at DESC, rowid DESC LIMIT 1',
    },
    {
      table: 'autopilot_loss_latch',
      sql: 'SELECT account FROM autopilot_loss_latch ORDER BY day DESC, updated_at DESC, rowid DESC LIMIT 1',
    },
  ];

  for (const cand of candidateQueries) {
    if (!tables.has(cand.table)) continue;
    const row = db.prepare(cand.sql).get() as { account?: unknown } | undefined;
    if (row && typeof row.account === 'string' && row.account.length > 0) {
      targetAccount = row.account;
      break;
    }
  }

  return {
    accountCount: distinctAccounts.size,
    targetAccount,
  };
}

function readPaperFeedbackFromHandle(db: DatabaseSync): PaperFeedbackResponse {
  let inReadTx = false;
  try {
    db.exec('BEGIN');
    inReadTx = true;

    const tables = queryExistingTables(db);
    const hasAnyAutopilotTable = AUTOPILOT_CORE_TABLES.some((t) => tables.has(t));
    if (!hasAnyAutopilotTable) {
      return makeMissingResponse();
    }

    const { accountCount, targetAccount } = collectAccountStats(db, tables);
    if (!targetAccount || accountCount === 0) {
      return makeEmptyResponse(0);
    }

    // 1. 주문·체결률 & 2. 체결가-지정가 괴리 (bps)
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
        const qty = toNonNegNumber(order.qty);
        const filled = toNonNegNumber(order.filled);
        const orderPrice = toFiniteNumberOrNull(order.price);
        const fillAmount = toFiniteNumberOrNull(order.fillAmount);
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
          if (fillAmount !== null && fillAmount > 0) {
            filledWithFillAmountCount += 1;
            // 시장가(price === 0 또는 orderType === 'market')는 지정가 괴리 표본에서 제외
            if (
              orderPrice !== null &&
              orderPrice > 0 &&
              order.orderType !== 'market' &&
              side !== null
            ) {
              const avgFillPrice = fillAmount / filled;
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
          if (closingEquity !== null && closingEquity >= 0) {
            latestClosingEquity = closingEquity;
            if (closingEquity > 0) {
              completeClosingEquities.push(closingEquity);
            }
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

        if (typeof book.studioCandidatesUsed === 'number' && Number.isFinite(book.studioCandidatesUsed) && book.studioCandidatesUsed > 0) {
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

/**
 * `workspace.sqlite`에서 `/paper` 자율 모의매매 체결·마감 피드백을 읽기 전용으로 집계해 반환한다.
 */
export function readPaperFeedback(options: ReadPaperFeedbackOptions): PaperFeedbackResponse {
  const rawWsPath = typeof options.workspaceDbPath === 'string' ? options.workspaceDbPath.trim() : '';
  if (rawWsPath.length === 0 || rawWsPath === ':memory:') {
    return makeMissingResponse();
  }

  const absDbPath = path.resolve(rawWsPath);
  let mainStat;
  try {
    mainStat = lstatSync(absDbPath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return makeErrorResponse();
  }
  if (!mainStat) {
    return makeMissingResponse();
  }
  if (mainStat.isSymbolicLink() || !mainStat.isFile()) {
    return makeErrorResponse();
  }

  const hasWal = lstatSync(`${absDbPath}-wal`, { bigint: true, throwIfNoEntry: false }) !== undefined;
  const hasShm = lstatSync(`${absDbPath}-shm`, { bigint: true, throwIfNoEntry: false }) !== undefined;
  const hasJournal =
    lstatSync(`${absDbPath}-journal`, { bigint: true, throwIfNoEntry: false }) !== undefined;
  const canOpenSidecarFreeImmutable = !hasWal && !hasShm && !hasJournal;

  try {
    const openTarget = canOpenSidecarFreeImmutable
      ? `${pathToFileURL(absDbPath).href}?immutable=1`
      : absDbPath;
    const db = new DatabaseSync(openTarget, { readOnly: true });
    return readPaperFeedbackFromHandle(db);
  } catch {
    if (!canOpenSidecarFreeImmutable) {
      return makeErrorResponse();
    }
    // 읽기 도중 외부 프로세스가 WAL을 생성해 immutable 읽기가 실패한 경우 표준 readOnly로 1회 폴백
    try {
      const retryDb = new DatabaseSync(absDbPath, { readOnly: true });
      return readPaperFeedbackFromHandle(retryDb);
    } catch {
      return makeErrorResponse();
    }
  }
}
