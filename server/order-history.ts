import { DatabaseSync } from 'node:sqlite';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  auditTimelineEntrySchema,
  auditTimelineResponseSchema,
  paperLedgerSchema,
  unknownOrderObservationSchema,
  type AuditTimelineEntry,
  type AuditTimelineResponse,
  type OrderOrigin,
  type PaperLedger,
} from '../shared/contracts.ts';
import type { PaperOrder } from '../shared/model.ts';
import type { Store } from './store.ts';
import { planStem } from '../shared/trading-plan.ts';

const observedTime = z.iso.datetime({ offset: true });

function milliseconds(value: unknown): number {
  const at = observedTime.safeParse(value);
  return at.success ? Date.parse(at.data) : -Infinity;
}

const MATCHABLE_ORDER_STATUSES = new Set<PaperOrder['status']>([
  'accepted',
  'partial',
  'filled',
  'cancelled',
]);

const MATCHABLE_AUDIT_ACTIONS = new Set(['reconcile', 'recovery-confirm']);

const normalizeOrderId = (id: string) => id.replace(/^0+(?=\d)/, '');

/** `server/kis.ts:12` KIS 주문번호 계약(1~10자리 양의 숫자 문자열). */
function isValidKisBrokerId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,10}$/.test(value) && Number(value) > 0;
}

/** `server/kis.ts:13` KIS 기관번호 계약(1~5자리 양의 숫자 문자열). */
function isValidKisOrganization(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,5}$/.test(value) && Number(value) > 0;
}

const evidenceOrderRowSchema = z.object({
  brokerId: z.string().regex(/^\d{1,10}$/).refine(value => Number(value) > 0),
  organization: z.string().optional(),
  date: z.string(),
  code: z.string(),
  side: z.enum(['buy', 'sell']),
  qty: z.number(),
  price: z.number(),
  filled: z.number(),
  remaining: z.number(),
  orderType: z.enum(['market', 'limit']).optional(),
  fillAmount: z.unknown().optional(),
  confirmedCancelQty: z.unknown().optional(),
});

export interface EnrichedPaperOrder extends PaperOrder {
  lastMatchedAt?: string;
  fillAmount?: number;
  confirmedCancelQty?: number;
  executionObservedAt?: string;
  instrumentName?: string;
  origin?: OrderOrigin;
}

function hasTableColumns(
  db: DatabaseSync,
  table:
    | 'paper_orders_archive'
    | 'paper_order_checks'
    | 'paper_audit'
    | 'broker_executions'
    | 'morning_claim'
    | 'morning_signals'
    | 'autopilot_claims',
  columns: readonly string[],
): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)) {
    return false;
  }
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name?: unknown }[]).map(col =>
      typeof col.name === 'string' ? col.name : '',
    ),
  );
  return columns.every(col => existing.has(col));
}

function loadMorningState(db: DatabaseSync): { ids: Set<string>; complete: boolean } {
  const hasClaim = hasTableColumns(db, 'morning_claim', ['request']);
  const hasSignals = hasTableColumns(db, 'morning_signals', ['request']);
  const ids = new Set<string>();
  let complete = hasClaim && hasSignals;
  if (hasClaim) {
    try {
      for (const row of db.prepare('SELECT request FROM morning_claim WHERE request IS NOT NULL').all()) {
        if (typeof row.request === 'string' && row.request.length > 0) ids.add(row.request);
      }
    } catch {
      complete = false;
    }
  }
  if (hasSignals) {
    try {
      for (const row of db.prepare('SELECT request FROM morning_signals WHERE request IS NOT NULL').all()) {
        if (typeof row.request === 'string' && row.request.length > 0) ids.add(row.request);
      }
    } catch {
      complete = false;
    }
  }
  return { ids, complete };
}

function loadAutopilotClaimIds(db: DatabaseSync): Set<string> {
  const ids = new Set<string>();
  if (!hasTableColumns(db, 'autopilot_claims', ['request_id'])) return ids;
  try {
    for (const row of db.prepare('SELECT request_id FROM autopilot_claims WHERE request_id IS NOT NULL').all()) {
      if (typeof row.request_id === 'string' && row.request_id.length > 0) ids.add(row.request_id);
    }
  } catch {
    // 손상 시 수동 오판 없이 안전 무시
  }
  return ids;
}

function resolveOrigin(
  order: Pick<PaperOrder, 'strategy' | 'requestId' | 'signalSource'>,
  morning: { ids: Set<string>; complete: boolean },
  autopilotIds: Set<string>,
): OrderOrigin | undefined {
  // 단일 출처 우선순위 규약: `strategy` > `autopilot` > `morning` > `manual`
  if (order.strategy || order.signalSource === 'strategy') return 'strategy';
  if (
    order.signalSource === 'autopilot' ||
    (typeof order.requestId === 'string' && autopilotIds.has(order.requestId))
  ) {
    return 'autopilot';
  }
  if (
    order.signalSource === 'morning' ||
    (typeof order.requestId === 'string' && morning.ids.has(order.requestId))
  ) {
    return 'morning';
  }
  if (order.signalSource === 'manual' || morning.complete) return 'manual';
  return undefined;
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

/**
 * 로컬 SQLite 원장(`db`)에서 주문을 읽기 전용으로 조회하고,
 * 주문별 대조 시각(`lastMatchedAt`), 유일 일치 체결·취소 근거(`fillAmount`, `confirmedCancelQty`, `executionObservedAt`),
 * 해당 DB 내부 장전·전략 출처(`origin`)를 보강한다.
 */
export function displayOrders(db: DatabaseSync): EnrichedPaperOrder[] {
  const hasChecks = hasTableColumns(db, 'paper_order_checks', ['request_id', 'observed_at']);
  const hasArchive = hasTableColumns(db, 'paper_orders_archive', ['seq', 'request_id', 'body']);
  const recorded = hasChecks ? '(SELECT observed_at FROM paper_order_checks WHERE request_id=o.request_id)' : 'NULL';
  const rows = hasArchive
    ? db
        .prepare(
          `SELECT o.body, ${recorded} AS checked FROM (
             SELECT request_id, body, 1 AS active, rowid AS ord FROM paper_orders
             UNION ALL
             SELECT request_id, body, 0 AS active, seq AS ord FROM paper_orders_archive
           ) o
           ORDER BY o.active DESC, o.ord DESC`,
        )
        .all()
    : db.prepare(`SELECT o.body, ${recorded} AS checked FROM paper_orders o ORDER BY o.rowid DESC`).all();
  if (rows.length === 0) return [];

  const hasBrokerExecutions = hasTableColumns(db, 'broker_executions', [
    'id',
    'request_id',
    'trade_date',
    'organization',
    'broker_id',
    'code',
    'side',
    'order_type',
    'order_price',
    'cum_filled_qty',
    'cum_filled_amt_won',
    'observed_at',
  ]);
  const selectLatestExecution = hasBrokerExecutions
    ? db.prepare(
        `SELECT organization, broker_id, trade_date, code, side, order_type, order_price, cum_filled_qty, cum_filled_amt_won, observed_at
         FROM broker_executions
         WHERE request_id = ?
         ORDER BY cum_filled_qty DESC, id DESC
         LIMIT 1`,
      )
    : undefined;
  const hasAudit = hasTableColumns(db, 'paper_audit', ['request_id', 'body']);
  const selectAudits = hasAudit
    ? db.prepare('SELECT body FROM paper_audit WHERE request_id = ? ORDER BY rowid DESC')
    : undefined;
  const morning = loadMorningState(db);
  const autopilotIds = loadAutopilotClaimIds(db);

  return rows.map(row => {
    const rawParsed: unknown = JSON.parse(String(row.body));
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new Error('유효하지 않은 주문 레코드입니다.');
    }
    const {
      fillAmount: _fa,
      confirmedCancelQty: rawConfirmedCancelQty,
      executionObservedAt: _eo,
      instrumentName: _in,
      origin: _or,
      lastMatchedAt: _lm,
      brokerId: rawBrokerId,
      organization: rawOrganization,
      notSent: rawNotSent,
      unknownObservation: rawUnknownObservation,
      ...orderBase
    } = rawParsed as PaperOrder & Record<string, unknown>;

    const hasValidBrokerId = isValidKisBrokerId(rawBrokerId);
    const hasValidOrg = rawOrganization === undefined || isValidKisOrganization(rawOrganization);
    const parsedUnknownObs =
      rawUnknownObservation !== undefined
        ? unknownOrderObservationSchema.safeParse(rawUnknownObservation)
        : undefined;
    const sanitizedOrder: PaperOrder = {
      ...(orderBase as Omit<PaperOrder, 'brokerId' | 'organization' | 'notSent' | 'unknownObservation'>),
      ...(typeof rawNotSent === 'boolean' ? { notSent: rawNotSent } : {}),
      ...(parsedUnknownObs?.success ? { unknownObservation: parsedUnknownObs.data } : {}),
      ...(hasValidBrokerId ? { brokerId: rawBrokerId } : {}),
      ...(isValidKisOrganization(rawOrganization) ? { organization: rawOrganization } : {}),
    };

    const checkedMs = milliseconds(row.checked);
    let legacyMs = -Infinity;
    const hasValidOrderType =
      sanitizedOrder.orderType === undefined || sanitizedOrder.orderType === 'market';
    const canExtractExecution =
      hasValidBrokerId &&
      hasValidOrg &&
      hasValidOrderType &&
      typeof sanitizedOrder.tradeDate === 'string' &&
      typeof sanitizedOrder.code === 'string' &&
      typeof sanitizedOrder.status === 'string' &&
      MATCHABLE_ORDER_STATUSES.has(sanitizedOrder.status);
    let execution:
      | { fillAmount?: number; confirmedCancelQty?: number; executionObservedAt: string }
      | undefined;

    let hasBrokerExecutionRow = false;
    if (
      selectLatestExecution &&
      typeof sanitizedOrder.requestId === 'string' &&
      sanitizedOrder.requestId.length > 0
    ) {
      let rawExecRow: Record<string, unknown> | undefined;
      try {
        rawExecRow = selectLatestExecution.get(sanitizedOrder.requestId) as
          | Record<string, unknown>
          | undefined;
      } catch {
        rawExecRow = undefined;
      }
      if (rawExecRow !== undefined) {
        // Phase 1A-1a: broker_executions에 행이 존재하는 주문은 broker_executions를 단일 조회원으로 사용하며 paper_audit 역스캔과 혼합하지 않는다.
        hasBrokerExecutionRow = true;
        const execObsMs = milliseconds(rawExecRow.observed_at);
        if (rawExecRow.trade_date === sanitizedOrder.tradeDate && Number.isFinite(execObsMs)) {
          legacyMs = Math.max(legacyMs, execObsMs);
        }
        if (canExtractExecution && Number.isFinite(execObsMs)) {
          const targetBrokerId = normalizeOrderId(rawBrokerId);
          const targetOrg = isValidKisOrganization(rawOrganization)
            ? normalizeOrderId(rawOrganization)
            : undefined;
          const targetOrderType = sanitizedOrder.orderType ?? 'limit';
          const execOrg = rawExecRow.organization;
          const orgMatches =
            targetOrg === undefined
              ? execOrg === '' || isValidKisOrganization(execOrg)
              : isValidKisOrganization(execOrg) && normalizeOrderId(execOrg) === targetOrg;
          const safeRejectedQty =
            typeof sanitizedOrder.rejectedQty === 'number' &&
            Number.isSafeInteger(sanitizedOrder.rejectedQty) &&
            sanitizedOrder.rejectedQty >= 0
              ? sanitizedOrder.rejectedQty
              : 0;
          const confirmedCancelQty =
            typeof rawConfirmedCancelQty === 'number' &&
            Number.isSafeInteger(rawConfirmedCancelQty) &&
            rawConfirmedCancelQty >= 0 &&
            sanitizedOrder.filled + rawConfirmedCancelQty + safeRejectedQty + sanitizedOrder.remaining ===
              sanitizedOrder.qty
              ? rawConfirmedCancelQty
              : undefined;

          if (
            orgMatches &&
            rawExecRow.trade_date === sanitizedOrder.tradeDate &&
            rawExecRow.code === sanitizedOrder.code &&
            rawExecRow.side === sanitizedOrder.side &&
            rawExecRow.order_type === targetOrderType &&
            rawExecRow.order_price === sanitizedOrder.price &&
            peekNormalizedBrokerId(rawExecRow.broker_id) === targetBrokerId &&
            rawExecRow.cum_filled_qty === sanitizedOrder.filled &&
            sanitizedOrder.filled > 0 &&
            typeof rawExecRow.cum_filled_amt_won === 'number' &&
            Number.isSafeInteger(rawExecRow.cum_filled_amt_won) &&
            rawExecRow.cum_filled_amt_won > 0
          ) {
            execution = {
              fillAmount: rawExecRow.cum_filled_amt_won,
              ...(confirmedCancelQty !== undefined ? { confirmedCancelQty } : {}),
              executionObservedAt: new Date(execObsMs).toISOString(),
            };
          }
        }
      }
    }

    if (
      !hasBrokerExecutionRow &&
      selectAudits &&
      typeof sanitizedOrder.requestId === 'string' &&
      typeof sanitizedOrder.tradeDate === 'string'
    ) {
      const targetBrokerId = hasValidBrokerId ? normalizeOrderId(rawBrokerId) : '';
      const targetOrg = isValidKisOrganization(rawOrganization)
        ? normalizeOrderId(rawOrganization)
        : undefined;
      const targetOrderType = sanitizedOrder.orderType ?? 'limit';

      for (const auditRow of selectAudits.iterate(sanitizedOrder.requestId)) {
        if (typeof auditRow.body !== 'string') continue;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(auditRow.body);
        } catch {
          continue;
        }
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) continue;
        const envelope = parsedJson as { action?: unknown; after?: unknown; evidence?: unknown };
        if (
          typeof envelope.action !== 'string' ||
          !MATCHABLE_AUDIT_ACTIONS.has(envelope.action) ||
          typeof envelope.after !== 'string' ||
          !MATCHABLE_ORDER_STATUSES.has(envelope.after as PaperOrder['status']) ||
          !envelope.evidence ||
          typeof envelope.evidence !== 'object' ||
          Array.isArray(envelope.evidence)
        ) {
          continue;
        }
        const rawEvidence = envelope.evidence as {
          tradeDate?: unknown;
          observedAt?: unknown;
          orders?: unknown;
        };
        if (rawEvidence.tradeDate !== sanitizedOrder.tradeDate) continue;
        const ms = milliseconds(rawEvidence.observedAt);
        if (!Number.isFinite(ms)) continue;

        legacyMs = Math.max(legacyMs, ms);

        // 이미 체결 근거가 확정되었거나 보강 대상이 아닌 주문은 evidence.orders 순회·Zod 검증을 생략한다.
        if (execution || !canExtractExecution || !Array.isArray(rawEvidence.orders)) continue;
        const rawOrders = rawEvidence.orders;

        let matched: z.infer<typeof evidenceOrderRowSchema> | undefined;
        let ambiguous = false;

        for (const rawCandidate of rawOrders) {
          if (!rawCandidate || typeof rawCandidate !== 'object' || Array.isArray(rawCandidate)) continue;
          const peek = rawCandidate as Record<string, unknown>;
          if (
            peek.date !== sanitizedOrder.tradeDate ||
            peek.code !== sanitizedOrder.code ||
            peekNormalizedBrokerId(peek.brokerId) !== targetBrokerId
          ) {
            continue;
          }
          // KIS 기관번호 계약(1~5자리 양의 숫자 문자열)을 만족하는 유효한 다른 기관번호일 때만 타 기관 주문으로 제외한다.
          // 'BROKEN', 빈 문자열, 공백, 비문자열, 누락 등 손상 기관번호는 모호 후보로 처리한다.
          if (
            targetOrg !== undefined &&
            isValidKisOrganization(peek.organization) &&
            normalizeOrderId(peek.organization) !== targetOrg
          ) {
            continue;
          }
          if (matched !== undefined) {
            ambiguous = true;
            break;
          }
          const candidateResult = evidenceOrderRowSchema.safeParse(rawCandidate);
          if (!candidateResult.success) {
            ambiguous = true;
            break;
          }
          const candidate = candidateResult.data;
          const orgMatches =
            targetOrg === undefined
              ? candidate.organization === undefined || isValidKisOrganization(candidate.organization)
              : isValidKisOrganization(candidate.organization) &&
                normalizeOrderId(candidate.organization) === targetOrg;
          if (
            !orgMatches ||
            candidate.side !== sanitizedOrder.side ||
            candidate.qty !== sanitizedOrder.qty ||
            candidate.filled !== sanitizedOrder.filled ||
            candidate.remaining !== sanitizedOrder.remaining ||
            candidate.price !== sanitizedOrder.price ||
            (candidate.orderType ?? 'limit') !== targetOrderType
          ) {
            ambiguous = true;
            break;
          }
          matched = candidate;
        }

        if (!ambiguous && matched !== undefined) {
          const fillAmount =
            sanitizedOrder.filled > 0 &&
            typeof matched.fillAmount === 'number' &&
            Number.isSafeInteger(matched.fillAmount) &&
            matched.fillAmount > 0
              ? matched.fillAmount
              : undefined;
          const confirmedCancelQty =
            typeof matched.confirmedCancelQty === 'number' &&
            Number.isSafeInteger(matched.confirmedCancelQty) &&
            matched.confirmedCancelQty >= 0 &&
            sanitizedOrder.filled + matched.confirmedCancelQty + sanitizedOrder.remaining ===
              sanitizedOrder.qty
              ? matched.confirmedCancelQty
              : undefined;

          if (fillAmount !== undefined || confirmedCancelQty !== undefined) {
            execution = {
              ...(fillAmount !== undefined ? { fillAmount } : {}),
              ...(confirmedCancelQty !== undefined ? { confirmedCancelQty } : {}),
              executionObservedAt: new Date(ms).toISOString(),
            };
          }
        }
      }
    }

    const at = Math.max(checkedMs, legacyMs);
    const origin = resolveOrigin(sanitizedOrder, morning, autopilotIds);
    return {
      ...sanitizedOrder,
      ...(Number.isFinite(at) ? { lastMatchedAt: new Date(at).toISOString() } : {}),
      ...(execution ?? {}),
      ...(origin !== undefined ? { origin } : {}),
    };
  });
}

function collectInstrumentNames(target: Map<string, string>, rows: unknown): void {
  if (!Array.isArray(rows)) return;
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as { code?: unknown; name?: unknown };
    if (typeof item.code !== 'string' || typeof item.name !== 'string') continue;
    const code = item.code.trim();
    const trimmed = item.name.trim();
    if (code.length > 0 && trimmed.length >= 1 && trimmed.length <= 100 && !target.has(code)) {
      target.set(code, trimmed);
    }
  }
}

function loadInstrumentNameMap(store: Store): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const master = store.masterData() as { instruments?: unknown; removed?: unknown } | null | undefined;
    if (master && typeof master === 'object') {
      collectInstrumentNames(names, master.instruments);
      collectInstrumentNames(names, master.removed);
    }
  } catch {
    // 마스터 조회 실패 시 종목명만 생략하고 원장 조회는 정상 유지한다.
  }
  return names;
}

/**
 * 활성 `Store.masterData()`를 요청당 최대 1회 조회하여(`instruments` → `removed` 우선순위)
 * 주문 배열에 한글 종목명(`instrumentName`)을 첨부한다. 주문이 0건이면 마스터를 조회하지 않는다.
 */
export function attachInstrumentNames<T extends { code: string }>(
  store: Store,
  orders: readonly T[],
): (T & { instrumentName?: string })[] {
  if (orders.length === 0) return [];
  const names = loadInstrumentNameMap(store);
  if (names.size === 0) return [...orders];
  return orders.map(order => {
    const instrumentName = typeof order.code === 'string' ? names.get(order.code) : undefined;
    return instrumentName !== undefined ? { ...order, instrumentName } : order;
  });
}

/**
 * 단건 주문의 감사 기록 배열을 `requestId` 정확 일치 기준으로 필터링하고,
 * 화이트리스트 필드만 새 객체로 투영해 최신 20건을 시간순으로 정렬한 `view=timeline` 응답을 생성한다.
 */
export function projectAuditTimeline(rawAudit: readonly unknown[], requestId: string): AuditTimelineResponse {
  const filtered: AuditTimelineEntry[] = [];
  for (const item of rawAudit) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('유효하지 않은 감사 레코드입니다.');
    }
    const row = item as Record<string, unknown>;
    if (row.requestId !== requestId) continue;

    const atMs = milliseconds(row.at);
    if (!Number.isFinite(atMs)) {
      throw new Error('유효하지 않은 감사 시각입니다.');
    }

    let observedAt: string | undefined;
    let tradeDate: string | undefined;
    if (row.evidence && typeof row.evidence === 'object' && !Array.isArray(row.evidence)) {
      const ev = row.evidence as Record<string, unknown>;
      const obsMs = milliseconds(ev.observedAt);
      if (Number.isFinite(obsMs)) {
        observedAt = new Date(obsMs).toISOString();
      }
      if (typeof ev.tradeDate === 'string' && /^\d{8}$/.test(ev.tradeDate)) {
        tradeDate = ev.tradeDate;
      }
    }

    let recovered = false;
    if (row.recovery && typeof row.recovery === 'object' && !Array.isArray(row.recovery)) {
      const rec = row.recovery as Record<string, unknown>;
      recovered = Boolean(rec.evidenceId || rec.brokerId || rec.organization);
    }

    const entry = auditTimelineEntrySchema.parse({
      id: row.id,
      at: new Date(atMs).toISOString(),
      actor: row.actor,
      action: row.action,
      before: row.before ?? null,
      after: row.after,
      ...(observedAt !== undefined ? { observedAt } : {}),
      ...(tradeDate !== undefined ? { tradeDate } : {}),
      recovered,
    });
    filtered.push(entry);
  }

  filtered.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const total = filtered.length;
  const audit = total > 20 ? filtered.slice(-20) : filtered;
  return auditTimelineResponseSchema.parse({ audit, total });
}

const archiveEntry = z.object({ label: z.string().trim().min(1).max(100), file: z.string().min(1) });

function registeredArchives(active: string) {
  try {
    return z.array(archiveEntry).parse(JSON.parse(readFileSync(active + '.history.json', 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error('지난 실행 등록 목록을 읽지 못했습니다.');
  }
}

function hasSidecarFile(sidecarPath: string): boolean {
  try {
    lstatSync(sidecarPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

function immutableSqliteUri(filePath: string): string {
  const fileUrl = pathToFileURL(filePath);
  fileUrl.search = '?immutable=1';
  return fileUrl.href;
}

export function orderHistory(store: Store) {
  const orders: PaperLedger['orders'] = [];
  const unavailable: string[] = [];
  if (store.path === ':memory:') return { orders, unavailable, sourceCount: 0 };
  const active = realpathSync(store.path), root = dirname(active);
  const entries = registeredArchives(active);
  for (const pin of store.pinnedRuns()) {
    const folder = planStem(pin.kind, pin.draftId), run = planStem(pin.kind, pin.runId);
    entries.push({ label: `${pin.kind === 'once' ? '한정 실행' : '전략 실행'} · ${pin.runId.slice(0, 8)}`, file: `trading-runs/${folder}/${run}.sqlite` });
  }
  const seen = new Set<string>();
  let sourceCount = 0;
  let names: Map<string, string> | undefined;
  const getNames = () => {
    if (names === undefined) names = loadInstrumentNameMap(store);
    return names;
  };
  for (const [index, { label, file }] of entries.entries()) {
    const path = resolve(root, file), child = relative(root, path);
    if (path === active || seen.has(path)) continue;
    let db: DatabaseSync | undefined;
    try {
      if (isAbsolute(file) || child.startsWith('..' + sep) || !file.endsWith('.sqlite') ||
          realpathSync(path) !== path) throw new Error('invalid archive');
      const fileStat = statSync(path);
      if (!fileStat.isFile() || fileStat.nlink !== 1 || (process.getuid && fileStat.uid !== process.getuid())) throw new Error('invalid archive');
      const hasWal = hasSidecarFile(`${path}-wal`);
      if (hasSidecarFile(`${path}-journal`) || (hasWal && !hasSidecarFile(`${path}-shm`))) {
        throw new Error('archive journal sidecar present');
      }
      db = new DatabaseSync(hasWal ? path : immutableSqliteUri(path), { readOnly: true });
      const rawOrders = displayOrders(db);
      const namedOrders = rawOrders.length > 0
        ? rawOrders.map(order => {
            const instrumentName = typeof order.code === 'string' ? getNames().get(order.code) : undefined;
            return instrumentName !== undefined ? { ...order, instrumentName } : order;
          })
        : rawOrders;
      const safe = paperLedgerSchema.parse({ orders: namedOrders });
      for (const order of safe.orders) orders.push({ ...order, sourceLabel: label, sourceId: String(index) });
      seen.add(path);
      sourceCount++;
    } catch {
      unavailable.push(label);
    } finally { db?.close(); }
  }
  orders.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return { orders, unavailable, sourceCount };
}
