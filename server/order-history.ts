import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  auditTimelineEntrySchema,
  auditTimelineResponseSchema,
  paperLedgerSchema,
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

const normalizeOrderId = (id: string) => id.replace(/^0+(?=\d)/, '');

const auditEnvelopeSchema = z.object({
  action: z.enum(['reconcile', 'recovery-confirm']),
  after: z.enum(['accepted', 'partial', 'filled', 'cancelled']),
  evidence: z.object({
    tradeDate: z.string(),
    observedAt: observedTime,
    orders: z.unknown().optional(),
  }),
});

const evidenceOrderRowSchema = z.object({
  brokerId: z.string().min(1),
  organization: z.string().optional(),
  date: z.string(),
  code: z.string(),
  side: z.enum(['buy', 'sell']),
  qty: z.number(),
  price: z.number(),
  filled: z.number(),
  remaining: z.number(),
  orderType: z.string().optional(),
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
  table: 'paper_order_checks' | 'paper_audit' | 'morning_claim' | 'morning_signals',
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

function resolveOrigin(
  order: PaperOrder,
  morning: { ids: Set<string>; complete: boolean },
): OrderOrigin | undefined {
  if (order.strategy) return 'strategy';
  if (morning.ids.has(order.requestId)) return 'morning';
  if (morning.complete) return 'manual';
  return undefined;
}

/**
 * 로컬 SQLite 원장(`db`)에서 주문을 읽기 전용으로 조회하고,
 * 주문별 대조 시각(`lastMatchedAt`), 유일 일치 체결·취소 근거(`fillAmount`, `confirmedCancelQty`, `executionObservedAt`),
 * 해당 DB 내부 장전·전략 출처(`origin`)를 보강한다.
 */
export function displayOrders(db: DatabaseSync): EnrichedPaperOrder[] {
  const hasChecks = hasTableColumns(db, 'paper_order_checks', ['request_id', 'observed_at']);
  const recorded = hasChecks ? '(SELECT observed_at FROM paper_order_checks WHERE request_id=o.request_id)' : 'NULL';
  const rows = db.prepare(`SELECT o.body, ${recorded} AS checked FROM paper_orders o ORDER BY o.rowid DESC`).all();
  if (rows.length === 0) return [];

  const hasAudit = hasTableColumns(db, 'paper_audit', ['request_id', 'body']);
  const selectAudits = hasAudit
    ? db.prepare('SELECT body FROM paper_audit WHERE request_id = ? ORDER BY rowid DESC')
    : undefined;
  const morning = loadMorningState(db);

  return rows.map(row => {
    const rawParsed: unknown = JSON.parse(String(row.body));
    if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
      throw new Error('유효하지 않은 주문 레코드입니다.');
    }
    const {
      fillAmount: _fa,
      confirmedCancelQty: _cc,
      executionObservedAt: _eo,
      instrumentName: _in,
      origin: _or,
      lastMatchedAt: _lm,
      ...order
    } = rawParsed as PaperOrder & Record<string, unknown>;

    const checkedMs = milliseconds(row.checked);
    let legacyMs = -Infinity;
    const canExtractExecution = Boolean(order.brokerId) && MATCHABLE_ORDER_STATUSES.has(order.status);
    let execution:
      | { fillAmount?: number; confirmedCancelQty?: number; executionObservedAt: string }
      | undefined;

    if (selectAudits) {
      const targetBrokerId = order.brokerId ? normalizeOrderId(order.brokerId) : '';
      const targetOrg = order.organization ? normalizeOrderId(order.organization) : undefined;
      const targetOrderType = order.orderType ?? 'limit';

      for (const auditRow of selectAudits.iterate(order.requestId)) {
        if (typeof auditRow.body !== 'string') continue;
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(auditRow.body);
        } catch {
          continue;
        }
        const envResult = auditEnvelopeSchema.safeParse(parsedJson);
        if (!envResult.success) continue;
        const { evidence } = envResult.data;
        if (evidence.tradeDate !== order.tradeDate) continue;
        const ms = Date.parse(evidence.observedAt);
        if (!Number.isFinite(ms)) continue;

        legacyMs = Math.max(legacyMs, ms);

        if (!execution && canExtractExecution && Array.isArray(evidence.orders)) {
          const matchedRows: z.infer<typeof evidenceOrderRowSchema>[] = [];
          for (const rawCandidate of evidence.orders) {
            if (!rawCandidate || typeof rawCandidate !== 'object' || Array.isArray(rawCandidate)) continue;
            const peek = rawCandidate as Record<string, unknown>;
            if (
              peek.date !== order.tradeDate ||
              peek.code !== order.code ||
              typeof peek.brokerId !== 'string' ||
              normalizeOrderId(peek.brokerId) !== targetBrokerId
            ) {
              continue;
            }
            const candidateResult = evidenceOrderRowSchema.safeParse(rawCandidate);
            if (!candidateResult.success) continue;
            const candidate = candidateResult.data;
            if (
              (!targetOrg ||
                (candidate.organization !== undefined &&
                  normalizeOrderId(candidate.organization) === targetOrg)) &&
              candidate.side === order.side &&
              candidate.qty === order.qty &&
              candidate.filled === order.filled &&
              candidate.remaining === order.remaining &&
              candidate.price === order.price &&
              (candidate.orderType ?? 'limit') === targetOrderType
            ) {
              matchedRows.push(candidate);
              if (matchedRows.length > 1) break;
            }
          }

          if (matchedRows.length === 1) {
            const matched = matchedRows[0];
            const fillAmount =
              order.filled > 0 &&
              typeof matched.fillAmount === 'number' &&
              Number.isSafeInteger(matched.fillAmount) &&
              matched.fillAmount > 0
                ? matched.fillAmount
                : undefined;
            const confirmedCancelQty =
              typeof matched.confirmedCancelQty === 'number' &&
              Number.isSafeInteger(matched.confirmedCancelQty) &&
              matched.confirmedCancelQty >= 0 &&
              order.filled + matched.confirmedCancelQty + order.remaining === order.qty
                ? matched.confirmedCancelQty
                : undefined;

            if (fillAmount !== undefined || confirmedCancelQty !== undefined) {
              execution = {
                ...(fillAmount !== undefined ? { fillAmount } : {}),
                ...(confirmedCancelQty !== undefined ? { confirmedCancelQty } : {}),
                executionObservedAt: new Date(ms).toISOString(),
              };
              break;
            }
          }
        } else if (!canExtractExecution) {
          break;
        }
      }
    }

    const at = Math.max(checkedMs, legacyMs);
    const origin = resolveOrigin(order, morning);
    return {
      ...order,
      ...(Number.isFinite(at) ? { lastMatchedAt: new Date(at).toISOString() } : {}),
      ...(execution ?? {}),
      ...(origin !== undefined ? { origin } : {}),
    };
  });
}

function loadInstrumentNameMap(store: Store): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const master = store.masterData();
    for (const item of master.instruments) {
      const trimmed = typeof item.name === 'string' ? item.name.trim() : '';
      if (item.code && trimmed.length >= 1 && trimmed.length <= 100 && !names.has(item.code)) {
        names.set(item.code, trimmed);
      }
    }
    for (const item of master.removed) {
      const trimmed = typeof item.name === 'string' ? item.name.trim() : '';
      if (item.code && trimmed.length >= 1 && trimmed.length <= 100 && !names.has(item.code)) {
        names.set(item.code, trimmed);
      }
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
    const instrumentName = names.get(order.code);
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
      const openTarget = existsSync(path + '-wal') ? path : `${pathToFileURL(path).href}?immutable=1`;
      db = new DatabaseSync(openTarget, { readOnly: true });
      const rawOrders = displayOrders(db);
      const namedOrders = rawOrders.length > 0
        ? rawOrders.map(order => {
            const instrumentName = getNames().get(order.code);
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
