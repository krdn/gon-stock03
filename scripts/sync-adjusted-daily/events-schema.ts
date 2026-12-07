/**
 * `--events-file` 독립 공시 이벤트 JSON 로더·화이트리스트·KRX 공식 거래일 검증 (`scripts/sync-adjusted-daily/events-schema.ts`).
 * - 순수 수학·거래일·출처 URL·체인 검증은 `shared/quant/corporate-actions.ts` 단일 원천을 재사용한다.
 * - 입력 파일을 절대 수정하지 않으며 원격 네트워크 호출을 수행하지 않는다.
 */
import { lstat, readFile } from 'node:fs/promises';
import {
  KRX_HISTORICAL_MAX_YEAR,
  KRX_HISTORICAL_MIN_YEAR,
} from '../../shared/krx-calendar.ts';
import {
  checkCorporateActionKrxTradingDay,
  containsForbiddenSecretPattern,
  deriveDeterministicCorporateActionEventId,
  resolveActiveCorporateActionEvents,
  validateCorporateActionRuleVersion,
  type CorporateActionEventRecord,
  type CorporateActionEventType,
  type CorporateActionSourceKind,
} from '../../shared/quant/corporate-actions.ts';
import {
  EX_USAGE,
  MAX_EVENTS_JSON_FILE_BYTES,
  MAX_EVENTS_PER_FILE,
  SYNC_CROSS_CHECK_RULE_VERSION,
  SyncDailyCliError,
} from './types.ts';

const ALLOWED_EVENTS_FILE_ROOT_KEYS: ReadonlySet<string> = new Set([
  'events',
  'coverage',
  'crossCheck',
  'cross_check',
  'status',
  'ruleVersion',
  'rule_version',
]);

const ALLOWED_EVENTS_FILE_EVENT_KEYS: ReadonlySet<string> = new Set([
  'eventId',
  'event_id',
  'code',
  'eventType',
  'event_type',
  'announceDate',
  'announce_date',
  'exDate',
  'ex_date',
  'ratioNum',
  'ratio_num',
  'ratioDen',
  'ratio_den',
  'exBasePrice',
  'ex_base_price',
  'prevCloseRef',
  'prev_close_ref',
  'cashAmount',
  'cash_amount',
  'sourceKind',
  'source_kind',
  'sourceUrl',
  'source_url',
  'sourceDocSha256',
  'source_doc_sha256',
  'ruleVersion',
  'rule_version',
  'supersedesEventId',
  'supersedes_event_id',
]);

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedEventsFileKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  ctx: string,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowedKeys.has(key)) {
      const safeKeyLabel = containsForbiddenSecretPattern(key) ? '[redacted]' : key;
      throw new SyncDailyCliError(
        'INVALID_EVENTS_FILE',
        `${ctx}에 허용되지 않은 키('${safeKeyLabel}')가 포함되어 있습니다.`,
        EX_USAGE,
      );
    }
  }
}

function pickDualField(
  obj: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
  ctx: string,
): { present: boolean; value: unknown } {
  const hasCamel = Object.hasOwn(obj, camelKey);
  const hasSnake = Object.hasOwn(obj, snakeKey);
  if (hasCamel && hasSnake) {
    throw new SyncDailyCliError(
      'INVALID_EVENTS_FILE',
      `${ctx}에 '${camelKey}'와 '${snakeKey}'를 동시에 지정할 수 없습니다.`,
      EX_USAGE,
    );
  }
  if (hasCamel) return { present: true, value: obj[camelKey] };
  if (hasSnake) return { present: true, value: obj[snakeKey] };
  return { present: false, value: undefined };
}

/**
 * 전체 이벤트 목록의 필드·KRX 공식 거래일(`exDate`)·정정 체인 무결성을 검증하고
 * `asOfIso` 기준 활성 이벤트 목록을 `(code, exDate, eventId)` 결정론 순서로 반환한다.
 */
export function resolveActiveCrossCheckEvents(
  events: readonly CorporateActionEventRecord[],
  asOfIso: string,
): CorporateActionEventRecord[] {
  let active: CorporateActionEventRecord[];
  try {
    active = resolveActiveCorporateActionEvents(events, {
      asOf: asOfIso,
      enforceAnnounceLeExDate: true,
    });
  } catch (err) {
    throw new SyncDailyCliError(
      'INVALID_EVENTS_FILE',
      err instanceof Error ? err.message : String(err),
      EX_USAGE,
    );
  }

  for (const ev of events) {
    const tradingCheck = checkCorporateActionKrxTradingDay(ev.exDate);
    if (!tradingCheck.valid) {
      const reasonMsg =
        tradingCheck.reason === 'WEEKEND'
          ? `이벤트('${ev.eventId}') exDate(${ev.exDate})는 주말일 수 없습니다.`
          : tradingCheck.reason === 'UNCOVERED_YEAR'
            ? `이벤트('${ev.eventId}') exDate(${ev.exDate})는 공식 KRX 거래일 스냅샷 범위(${KRX_HISTORICAL_MIN_YEAR}~${KRX_HISTORICAL_MAX_YEAR}) 밖의 미검증 연도입니다.`
            : `이벤트('${ev.eventId}') exDate(${ev.exDate})는 공식 KRX 거래일 스냅샷 기준 휴장일입니다.`;
      throw new SyncDailyCliError('INVALID_EVENTS_FILE', reasonMsg, EX_USAGE);
    }
  }

  return active;
}

/**
 * 로컬 독립 공시 이벤트 JSON 파일(`{ events: [...] }`)을 읽기 전용으로 로드하고 엄격 검증한다.
 * - `scripts/import-corporate-actions.ts` 입력 JSON과 동일한 스키마(camelCase/snake_case)를 수용한다.
 * - 최상위 및 이벤트 객체의 미허용 키(`unknown key`, 프로토타입 오염 키 포함)와 비거래일 `exDate`를 사전 차단한다.
 * - 파일을 수정하거나 원격 URL을 호출하지 않는다.
 */
export async function loadIndependentCorporateActionEvents(
  eventsFilePath: string,
): Promise<CorporateActionEventRecord[]> {
  let st;
  try {
    st = await lstat(eventsFilePath);
  } catch {
    throw new SyncDailyCliError(
      'INVALID_EVENTS_FILE',
      `--events-file 파일을 찾을 수 없습니다: ${eventsFilePath}`,
      EX_USAGE,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new SyncDailyCliError(
      'FORBIDDEN_FILE_TYPE',
      `--events-file은 심볼릭 링크가 아닌 일반 파일이어야 합니다: ${eventsFilePath}`,
      EX_USAGE,
    );
  }
  if (st.size > MAX_EVENTS_JSON_FILE_BYTES) {
    throw new SyncDailyCliError(
      'INVALID_EVENTS_FILE',
      `--events-file 파일 크기가 상한(${MAX_EVENTS_JSON_FILE_BYTES}바이트)을 초과했습니다.`,
      EX_USAGE,
    );
  }

  let parsed: unknown;
  try {
    const raw = await readFile(eventsFilePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SyncDailyCliError(
      'INVALID_EVENTS_FILE',
      `--events-file JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
      EX_USAGE,
    );
  }

  if (!isPlainJsonObject(parsed)) {
    throw new SyncDailyCliError('INVALID_EVENTS_FILE', '--events-file 최상위 구조는 JSON 객체여야 합니다.', EX_USAGE);
  }
  const root = parsed;
  assertAllowedEventsFileKeys(root, ALLOWED_EVENTS_FILE_ROOT_KEYS, 'events-file');
  pickDualField(root, 'crossCheck', 'cross_check', 'events-file');
  const ruleVerDual = pickDualField(root, 'ruleVersion', 'rule_version', 'events-file');
  let topRuleVersion = SYNC_CROSS_CHECK_RULE_VERSION;
  if (ruleVerDual.present && ruleVerDual.value !== undefined) {
    try {
      topRuleVersion = validateCorporateActionRuleVersion(ruleVerDual.value, 'events-file.ruleVersion');
    } catch {
      throw new SyncDailyCliError(
        'INVALID_EVENTS_FILE',
        'events-file 최상위 ruleVersion 형식이 올바르지 않습니다.',
        EX_USAGE,
      );
    }
  }

  const rawEvents = root.events;
  if (!Array.isArray(rawEvents)) {
    throw new SyncDailyCliError('INVALID_EVENTS_FILE', '--events-file에 events 배열이 필요합니다.', EX_USAGE);
  }
  if (rawEvents.length > MAX_EVENTS_PER_FILE) {
    throw new SyncDailyCliError(
      'INVALID_EVENTS_FILE',
      `--events-file 이벤트 개수가 상한(${MAX_EVENTS_PER_FILE}건)을 초과했습니다.`,
      EX_USAGE,
    );
  }

  const records: CorporateActionEventRecord[] = [];
  for (let i = 0; i < rawEvents.length; i += 1) {
    const item = rawEvents[i];
    const ctx = `events[${i}]`;
    if (!isPlainJsonObject(item)) {
      throw new SyncDailyCliError('INVALID_EVENTS_FILE', `${ctx}는 JSON 객체여야 합니다.`, EX_USAGE);
    }
    const obj = item;
    assertAllowedEventsFileKeys(obj, ALLOWED_EVENTS_FILE_EVENT_KEYS, ctx);
    const code = typeof obj.code === 'string' ? obj.code : '';
    const eventTypeDual = pickDualField(obj, 'eventType', 'event_type', ctx);
    const announceDual = pickDualField(obj, 'announceDate', 'announce_date', ctx);
    const exDateDual = pickDualField(obj, 'exDate', 'ex_date', ctx);
    const ratioNumDual = pickDualField(obj, 'ratioNum', 'ratio_num', ctx);
    const ratioDenDual = pickDualField(obj, 'ratioDen', 'ratio_den', ctx);
    const sourceKindDual = pickDualField(obj, 'sourceKind', 'source_kind', ctx);
    const sourceUrlDual = pickDualField(obj, 'sourceUrl', 'source_url', ctx);
    const sourceShaDual = pickDualField(obj, 'sourceDocSha256', 'source_doc_sha256', ctx);
    const evRuleDual = pickDualField(obj, 'ruleVersion', 'rule_version', ctx);
    const eventIdDual = pickDualField(obj, 'eventId', 'event_id', ctx);
    const supersedesDual = pickDualField(obj, 'supersedesEventId', 'supersedes_event_id', ctx);
    const exBasePriceDual = pickDualField(obj, 'exBasePrice', 'ex_base_price', ctx);
    const prevCloseRefDual = pickDualField(obj, 'prevCloseRef', 'prev_close_ref', ctx);
    const cashAmountDual = pickDualField(obj, 'cashAmount', 'cash_amount', ctx);

    const eventType = (typeof eventTypeDual.value === 'string' ? eventTypeDual.value : '') as CorporateActionEventType;
    const announceDate = typeof announceDual.value === 'string' ? announceDual.value : '';
    const exDate = typeof exDateDual.value === 'string' ? exDateDual.value : '';
    const sourceDocSha256 = typeof sourceShaDual.value === 'string' ? sourceShaDual.value : '';
    const sourceKind = (typeof sourceKindDual.value === 'string' ? sourceKindDual.value : '') as CorporateActionSourceKind;
    const sourceUrl = typeof sourceUrlDual.value === 'string' ? sourceUrlDual.value : '';
    const eventId =
      eventIdDual.present && eventIdDual.value !== undefined && eventIdDual.value !== null
        ? typeof eventIdDual.value === 'string'
          ? eventIdDual.value
          : ''
        : deriveDeterministicCorporateActionEventId({
            code,
            exDate,
            eventType,
            sourceDocSha256,
          });

    records.push({
      eventId,
      code,
      eventType,
      announceDate,
      exDate,
      ratioNum: ratioNumDual.value as number,
      ratioDen: ratioDenDual.value as number,
      exBasePrice:
        exBasePriceDual.present && exBasePriceDual.value !== undefined
          ? (exBasePriceDual.value as number | null)
          : null,
      prevCloseRef:
        prevCloseRefDual.present && prevCloseRefDual.value !== undefined
          ? (prevCloseRefDual.value as number | null)
          : null,
      cashAmount:
        cashAmountDual.present && cashAmountDual.value !== undefined
          ? (cashAmountDual.value as number | null)
          : null,
      sourceKind,
      sourceUrl,
      sourceDocSha256,
      ruleVersion:
        evRuleDual.present && evRuleDual.value !== undefined
          ? typeof evRuleDual.value === 'string'
            ? evRuleDual.value
            : ''
          : topRuleVersion,
      supersedesEventId:
        supersedesDual.present && supersedesDual.value !== undefined && supersedesDual.value !== null
          ? typeof supersedesDual.value === 'string'
            ? supersedesDual.value
            : ''
          : null,
    });
  }

  // 전체 체인·필드·거래일 무결성 선검증
  resolveActiveCrossCheckEvents(records, '2999-12-31');
  return records;
}
