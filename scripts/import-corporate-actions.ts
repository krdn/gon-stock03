/**
 * 독립 기업행위(corporate_action_factors) 오프라인 로컬 JSON 검증·임포트 CLI (`scripts/import-corporate-actions.ts`).
 * - 외부 네트워크 호출(`fetch`, `node:http`, `node:https`, `node:net`) 0건 — 100% 로컬 오프라인 전용.
 * - 운영/브로커 모듈(`server/kis.ts`, `paper.ts`, `store.ts`, `http.ts`, `realtime.ts`, `engine.ts`, `trading-plans.ts`, `autopilot/**`) import 0건.
 * - `assertIsolatedResearchDbPath`를 선실행하여 운영 `workspace.sqlite`(본체·심링크·하드링크·사이드카) 충돌을 즉시 차단한다.
 * - `source_url`은 오직 `https://` 공개 도메인 메타데이터만 허용(자격증명·비표준 포트·비밀값·계좌번호 차단, 원격 요청 미실행).
 * - `ex_date`는 평일 여부 및 2022~2026 커버 연도 내 공식 KRX 거래일(`isKrxHistoricalTradingDay`)을 엄격 검증한다.
 * - Node 24 `node --no-warnings` 네이티브 erasable TypeScript 및 `npx tsx` 양쪽 실행을 지원한다.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
} from '../shared/krx-calendar.ts';
import {
  computeCorporateActionEventsSha256,
  crossCheckCorporateActionFactors,
  type CorporateActionCrossCheckReport,
  type CorporateActionEventRecord,
  type CorporateActionEventType,
  type CorporateActionLedgerCoverage,
  type CorporateActionLedgerStatus,
  type CorporateActionSourceKind,
  type CorporateActionSymbolCoverage,
} from '../shared/quant/corporate-actions.ts';
import {
  ResearchStore,
  assertIsolatedResearchDbPath,
  parseStrictCorporateActionImportPayload,
  type CorporateActionImportResult,
  type CorporateActionLedgerVersionRecord,
  type ParsedCorporateActionImportRequest,
} from '../server/research/research-store.ts';
import { ResearchHttpError } from '../server/research/types.ts';

const EX_OK = 0;
const EX_FAIL = 1;
const EX_USAGE = 2;

const MAX_IMPORT_JSON_FILE_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_INPUT_FILE_TOKENS = [
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.db',
  '.env',
  '.git',
] as const;

/** CLI `--help` / `-h` 사용법 안내 문구. */
export const IMPORT_CORPORATE_ACTIONS_HELP_TEXT = [
  '독립 기업행위(corporate_action_factors) 오프라인 로컬 임포트/검증 CLI',
  '',
  '사용법:',
  '  node --no-warnings scripts/import-corporate-actions.ts --file <json-path> [옵션]',
  '  npx tsx scripts/import-corporate-actions.ts --file <json-path> [옵션]',
  '',
  '옵션:',
  '  --file <path>          임포트할 로컬 JSON 파일 경로 (.json 정규 파일, 심링크 금지, 최대 2MiB)',
  '  --db <path>            대상 격리 연구 DB 경로 (기본: <cwd>/.local/research.sqlite)',
  '  --workspace-db <path>  물리 격리 대조용 운영 DB 경로 (기본: <cwd>/.local/workspace.sqlite, 읽기·쓰기 미수행)',
  '  --dry-run              스키마·KRX 거래일·해시·URL·멱등/충돌·교차검증만 수행 (디스크 쓰기 0건)',
  '  --json                 기계 판독 JSON 결과 출력',
  '  -h, --help             이 도움말을 출력하고 종료 (파일·DB 접근 0건)',
  '',
  '종료 코드:',
  '  0   정상 임포트 완료(IMPORTED), 멱등 재실행 스킵(IDEMPOTENT_NOOP), DRY_RUN_OK, 도움말',
  '  1   기존 원장 필드 충돌(CORPORATE_ACTION_CONFLICT), verified 교차검증 실패 또는 DB 실행 오류',
  '  2   CLI 인자·파일·스키마·KRX 거래일·비-https URL·비밀값 패턴·DB 격리 검증 실패',
].join('\n');

export type ImportCorporateActionsStatus =
  | 'IMPORTED'
  | 'IDEMPOTENT_NOOP'
  | 'DRY_RUN_OK';

export interface ImportCorporateActionsCliOptions {
  help: boolean;
  filePath: string;
  researchDbPath: string;
  workspaceDbPath: string;
  dryRun: boolean;
  json: boolean;
}

export interface ImportCorporateActionsCliReport {
  ok: true;
  status: ImportCorporateActionsStatus;
  exitCode: number;
  dryRun: boolean;
  replayed: boolean;
  researchDbPath: string;
  insertedCount: number;
  skippedCount: number;
  activeEventCount: number;
  totalEventCount: number;
  eventsSha256: string;
  ruleVersion: string;
  ledgerStatus: CorporateActionLedgerStatus;
  ledgerVersion: number | null;
  coverageSymbolCount: number;
  crossCheckPassed: boolean | null;
}

/** CLI 전용 구조화 예외. */
export class ImportCorporateActionsCliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(code: string, message: string, exitCode = EX_USAGE) {
    super(message);
    this.name = 'ImportCorporateActionsCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

function assertSafeLocalJsonFilePath(rawFile: string, cwd: string): string {
  const trimmed = rawFile.trim();
  if (trimmed.length === 0 || trimmed !== rawFile || trimmed.includes('\0')) {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_PATH',
      '--file 경로가 비어 있거나 잘못된 문자를 포함하고 있습니다.',
      EX_USAGE,
    );
  }
  const absPath = path.resolve(cwd, trimmed);
  const lower = absPath.toLowerCase();
  if (!lower.endsWith('.json')) {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_EXTENSION',
      '--file은 .json 확장자 로컬 파일만 허용됩니다.',
      EX_USAGE,
    );
  }
  const segments = absPath.split(path.sep).map((s) => s.toLowerCase());
  for (const token of FORBIDDEN_INPUT_FILE_TOKENS) {
    if (segments.some((seg) => seg === token || seg.endsWith(token))) {
      throw new ImportCorporateActionsCliError(
        'FORBIDDEN_FILE_PATH',
        `--file 경로에 금지된 파일/디렉터리 토큰('${token}')이 포함되어 있습니다.`,
        EX_USAGE,
      );
    }
  }
  return absPath;
}

function assertSafeCliDbPath(rawDbPath: string, flagName: string, cwd: string): string {
  const trimmed = rawDbPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed !== rawDbPath ||
    trimmed === ':memory:' ||
    trimmed.includes('\0')
  ) {
    throw new ImportCorporateActionsCliError(
      'INVALID_DB_PATH',
      `${flagName} 경로는 비어 있지 않은 로컬 파일 경로여야 합니다(':memory:' 불가).`,
      EX_USAGE,
    );
  }
  return path.resolve(cwd, trimmed);
}

/**
 * CLI 인자를 엄격 검증·파싱한다.
 */
export function parseImportCorporateActionsArgs(
  argv: readonly string[],
  cwd = process.cwd(),
): ImportCorporateActionsCliOptions {
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      return {
        help: true,
        filePath: '',
        researchDbPath: '',
        workspaceDbPath: '',
        dryRun: false,
        json: false,
      };
    }
  }

  let rawFile: string | null = null;
  let rawResearchDb: string | null = null;
  let rawWorkspaceDb: string | null = null;
  let dryRun = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--file' || arg === '--db' || arg === '--workspace-db') {
      const nextVal = argv[i + 1];
      if (nextVal === undefined || nextVal.startsWith('-')) {
        throw new ImportCorporateActionsCliError(
          'MISSING_OPTION_VALUE',
          `${arg} 옵션에 경로 값이 필요합니다.`,
          EX_USAGE,
        );
      }
      i += 1;
      if (arg === '--file') {
        if (rawFile !== null) {
          throw new ImportCorporateActionsCliError(
            'DUPLICATE_OPTION',
            '--file 옵션이 중복 지정되었습니다.',
            EX_USAGE,
          );
        }
        rawFile = nextVal;
      } else if (arg === '--db') {
        if (rawResearchDb !== null) {
          throw new ImportCorporateActionsCliError(
            'DUPLICATE_OPTION',
            '--db 옵션이 중복 지정되었습니다.',
            EX_USAGE,
          );
        }
        rawResearchDb = nextVal;
      } else {
        if (rawWorkspaceDb !== null) {
          throw new ImportCorporateActionsCliError(
            'DUPLICATE_OPTION',
            '--workspace-db 옵션이 중복 지정되었습니다.',
            EX_USAGE,
          );
        }
        rawWorkspaceDb = nextVal;
      }
      continue;
    }
    throw new ImportCorporateActionsCliError(
      'UNKNOWN_OPTION',
      `지원하지 않는 CLI 인자입니다('${arg}'). --help를 참고하세요.`,
      EX_USAGE,
    );
  }

  if (rawFile === null) {
    throw new ImportCorporateActionsCliError(
      'MISSING_FILE_OPTION',
      '필수 옵션 --file <json-path>가 지정되지 않았습니다.',
      EX_USAGE,
    );
  }

  const filePath = assertSafeLocalJsonFilePath(rawFile, cwd);
  const researchDbPath = assertSafeCliDbPath(
    rawResearchDb ?? '.local/research.sqlite',
    '--db',
    cwd,
  );
  const workspaceDbPath = assertSafeCliDbPath(
    rawWorkspaceDb ?? '.local/workspace.sqlite',
    '--workspace-db',
    cwd,
  );

  if (path.basename(researchDbPath).toLowerCase().startsWith('workspace.sqlite')) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      '운영 workspace.sqlite 파일명은 연구 기업행위 원장(--db) 대상이 될 수 없습니다.',
      EX_USAGE,
    );
  }

  try {
    assertIsolatedResearchDbPath(researchDbPath, workspaceDbPath);
  } catch (err) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      err instanceof Error ? err.message : '연구 DB 물리 격리 검증에 실패했습니다.',
      EX_USAGE,
    );
  }

  return {
    help: false,
    filePath,
    researchDbPath,
    workspaceDbPath,
    dryRun,
    json,
  };
}

function readAndParseLocalImportJson(filePath: string): unknown {
  const lst = lstatSync(filePath, { throwIfNoEntry: false });
  if (!lst) {
    throw new ImportCorporateActionsCliError(
      'FILE_NOT_FOUND',
      `입력 JSON 파일을 찾을 수 없습니다: ${filePath}`,
      EX_USAGE,
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_TYPE',
      '입력 --file은 심볼릭 링크가 아닌 일반 정규 파일이어야 합니다.',
      EX_USAGE,
    );
  }
  if (lst.size <= 0 || lst.size > MAX_IMPORT_JSON_FILE_BYTES) {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_SIZE',
      `입력 JSON 파일 크기는 1B ~ ${MAX_IMPORT_JSON_FILE_BYTES}B 범위여야 합니다.`,
      EX_USAGE,
    );
  }

  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch {
    throw new ImportCorporateActionsCliError(
      'FILE_READ_ERROR',
      '입력 JSON 파일을 읽지 못했습니다.',
      EX_USAGE,
    );
  }

  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    throw new ImportCorporateActionsCliError(
      'INVALID_JSON',
      '입력 파일이 올바른 UTF-8 JSON 형식이 아닙니다.',
      EX_USAGE,
    );
  }
}

/**
 * `exDate`가 주말이 아닌지 및 2022~2026 커버 연도일 경우 공식 KRX 거래일인지 검증한다.
 */
function assertKrxTradingExDates(parsed: ParsedCorporateActionImportRequest): void {
  for (let i = 0; i < parsed.events.length; i++) {
    const ev = parsed.events[i]!.record;
    const exDate = ev.exDate;
    const year = Number(exDate.slice(0, 4));
    const weekday = new Date(`${exDate}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) {
      throw new ImportCorporateActionsCliError(
        'INVALID_EX_DATE_TRADING_DAY',
        `events[${i}] (${ev.code} ${exDate}): exDate는 주말일 수 없습니다.`,
        EX_USAGE,
      );
    }
    if (isHistoricalCalendarYearCovered(year) && !isKrxHistoricalTradingDay(exDate)) {
      throw new ImportCorporateActionsCliError(
        'INVALID_EX_DATE_TRADING_DAY',
        `events[${i}] (${ev.code} ${exDate}): 공식 KRX 거래일 스냅샷 기준 휴장일입니다.`,
        EX_USAGE,
      );
    }
  }
}

function evaluateOfflineDryRunWithoutMutation(
  researchDbPath: string,
  parsed: ParsedCorporateActionImportRequest,
): CorporateActionImportResult {
  let existingEvents: CorporateActionEventRecord[] = [];
  let latestVersion: CorporateActionLedgerVersionRecord | null = null;

  if (existsSync(researchDbPath)) {
    const lst = lstatSync(researchDbPath, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      throw new ImportCorporateActionsCliError(
        'INVALID_DB_PATH',
        '--db 경로가 유효한 정규 파일이 아닙니다.',
        EX_USAGE,
      );
    }
    const walExists = existsSync(`${researchDbPath}-wal`);
    const shmExists = existsSync(`${researchDbPath}-shm`);
    const journalExists = existsSync(`${researchDbPath}-journal`);
    const sidecarFree = !walExists && !shmExists && !journalExists;
    const openTarget = sidecarFree
      ? `${pathToFileURL(researchDbPath).href}?immutable=1`
      : researchDbPath;

    const roDb = new DatabaseSync(openTarget, { readOnly: true });
    try {
      const tableRows = roDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: unknown }>;
      const tables = new Set(tableRows.map((r) => String(r.name)));

      if (tables.has('corporate_action_ledger_versions')) {
        const verRow = roDb
          .prepare('SELECT * FROM corporate_action_ledger_versions ORDER BY version DESC LIMIT 1')
          .get() as Record<string, unknown> | undefined;
        if (verRow) {
          const cov =
            typeof verRow.coverage_json === 'string' && verRow.coverage_json.length > 0
              ? (JSON.parse(verRow.coverage_json) as CorporateActionLedgerCoverage)
              : { symbols: [] };
          const cc =
            typeof verRow.cross_check_report_json === 'string' &&
            verRow.cross_check_report_json.length > 0
              ? (JSON.parse(verRow.cross_check_report_json) as CorporateActionCrossCheckReport)
              : null;
          latestVersion = {
            version: Number(verRow.version),
            eventsSha256: String(verRow.events_sha256),
            ruleVersion: String(verRow.rule_version),
            coverage: cov,
            status: String(verRow.status) as CorporateActionLedgerStatus,
            crossCheckReport: cc,
            verifiedAt: verRow.verified_at === null ? null : String(verRow.verified_at),
            createdAt: String(verRow.created_at),
          };
        }
      }

      if (tables.has('corporate_action_events')) {
        const evRows = roDb
          .prepare('SELECT * FROM corporate_action_events ORDER BY ledger_version ASC, rowid ASC')
          .all() as Array<Record<string, unknown>>;
        existingEvents = evRows.map((row) => ({
          eventId: String(row.event_id),
          code: String(row.code),
          eventType: String(row.event_type) as CorporateActionEventType,
          announceDate: String(row.announce_date),
          exDate: String(row.ex_date),
          ratioNum: Number(row.ratio_num),
          ratioDen: Number(row.ratio_den),
          exBasePrice: row.ex_base_price === null ? null : Number(row.ex_base_price),
          prevCloseRef: row.prev_close_ref === null ? null : Number(row.prev_close_ref),
          cashAmount: row.cash_amount === null ? null : Number(row.cash_amount),
          sourceKind: String(row.source_kind) as CorporateActionSourceKind,
          sourceUrl: String(row.source_url),
          sourceDocSha256: String(row.source_doc_sha256),
          ruleVersion: String(row.rule_version),
          supersedesEventId:
            row.supersedes_event_id === null ? null : String(row.supersedes_event_id),
          ledgerVersion: Number(row.ledger_version),
          recordedAt: String(row.recorded_at),
        }));
      }
    } finally {
      roDb.close();
    }
  }

  const byNaturalKey = new Map<string, CorporateActionEventRecord>();
  const byEventId = new Map<string, CorporateActionEventRecord>();
  for (const ex of existingEvents) {
    byNaturalKey.set(`${ex.code}::${ex.exDate}::${ex.eventType}::${ex.sourceDocSha256}`, ex);
    byEventId.set(ex.eventId, ex);
  }

  const newEvents: CorporateActionEventRecord[] = [];
  let skippedCount = 0;

  for (const incoming of parsed.events) {
    const cand = incoming.record;
    const natKey = `${cand.code}::${cand.exDate}::${cand.eventType}::${cand.sourceDocSha256}`;
    const existingByNat = byNaturalKey.get(natKey);
    if (existingByNat) {
      const sameSemantics =
        (!incoming.hasExplicitEventId || existingByNat.eventId === cand.eventId) &&
        existingByNat.code === cand.code &&
        existingByNat.eventType === cand.eventType &&
        existingByNat.announceDate === cand.announceDate &&
        existingByNat.exDate === cand.exDate &&
        existingByNat.ratioNum === cand.ratioNum &&
        existingByNat.ratioDen === cand.ratioDen &&
        (existingByNat.exBasePrice ?? null) === (cand.exBasePrice ?? null) &&
        (existingByNat.prevCloseRef ?? null) === (cand.prevCloseRef ?? null) &&
        (existingByNat.cashAmount ?? null) === (cand.cashAmount ?? null) &&
        existingByNat.sourceKind === cand.sourceKind &&
        existingByNat.sourceUrl === cand.sourceUrl &&
        existingByNat.sourceDocSha256 === cand.sourceDocSha256 &&
        existingByNat.ruleVersion === cand.ruleVersion &&
        (existingByNat.supersedesEventId ?? null) === (cand.supersedesEventId ?? null);
      if (!sameSemantics) {
        throw new ImportCorporateActionsCliError(
          'CORPORATE_ACTION_CONFLICT',
          `동일 멱등 키(${cand.code}, ${cand.exDate}, ${cand.eventType})에 대해 기존 원장 레코드와 필드가 충돌합니다.`,
          EX_FAIL,
        );
      }
      skippedCount += 1;
      continue;
    }

    if (byEventId.has(cand.eventId)) {
      throw new ImportCorporateActionsCliError(
        'CORPORATE_ACTION_CONFLICT',
        `동일 eventId('${cand.eventId}')가 상이한 멱등 키로 이미 원장에 기록되어 있습니다.`,
        EX_FAIL,
      );
    }
    newEvents.push(cand);
    byNaturalKey.set(natKey, cand);
    byEventId.set(cand.eventId, cand);
  }

  const combined = [...existingEvents, ...newEvents];
  let digest: { canonical: string; sha256: string; activeCount: number };
  try {
    digest = computeCorporateActionEventsSha256(combined, { enforceAnnounceLeExDate: true });
  } catch (err) {
    throw new ImportCorporateActionsCliError(
      'INVALID_CORPORATE_ACTION_CHAIN',
      err instanceof Error ? err.message : '기업행위 이벤트 체인 검증에 실패했습니다.',
      EX_USAGE,
    );
  }

  const covMap = new Map<string, CorporateActionSymbolCoverage>();
  for (const prior of latestVersion?.coverage.symbols ?? []) {
    covMap.set(prior.code, { ...prior });
  }
  for (const nextSym of parsed.coverage?.symbols ?? []) {
    covMap.set(nextSym.code, { ...nextSym });
  }
  const mergedCoverage: CorporateActionLedgerCoverage = {
    symbols: [...covMap.values()].sort((a, b) => a.code.localeCompare(b.code)),
  };

  let crossCheckReport: CorporateActionCrossCheckReport | null = null;
  if (parsed.crossCheck) {
    crossCheckReport = crossCheckCorporateActionFactors({
      events: combined,
      asOf: parsed.crossCheck.asOf,
      symbols: parsed.crossCheck.symbols,
      tolerance: parsed.crossCheck.tolerance,
    });
    if (!crossCheckReport.passed && parsed.status === 'verified') {
      throw new ImportCorporateActionsCliError(
        'CORPORATE_ACTION_CROSS_CHECK_FAILED',
        `교차검증 불일치(${crossCheckReport.totalMismatchDays}거래일)가 존재하여 verified 상태를 부여할 수 없습니다.`,
        EX_FAIL,
      );
    }
  }

  const resolvedStatus: CorporateActionLedgerStatus =
    parsed.status ??
    (crossCheckReport !== null
      ? crossCheckReport.passed
        ? 'verified'
        : 'draft'
      : latestVersion && newEvents.length === 0
        ? latestVersion.status
        : 'draft');

  return {
    dryRun: true,
    replayed: false,
    insertedCount: newEvents.length,
    skippedCount,
    activeEventCount: digest.activeCount,
    totalEventCount: combined.length,
    eventsSha256: digest.sha256,
    ruleVersion: parsed.ruleVersion,
    status: resolvedStatus,
    coverage: mergedCoverage,
    crossCheckReport,
    ledgerVersion: latestVersion,
  };
}

/**
 * 파싱된 옵션으로 기업행위 오프라인 검증·임포트를 실행한다.
 */
export function runImportCorporateActions(
  options: ImportCorporateActionsCliOptions,
): ImportCorporateActionsCliReport {
  assertIsolatedResearchDbPath(options.researchDbPath, options.workspaceDbPath);

  const rawPayload = readAndParseLocalImportJson(options.filePath);

  let parsed: ParsedCorporateActionImportRequest;
  try {
    parsed = parseStrictCorporateActionImportPayload(rawPayload, 'import file');
  } catch (err) {
    if (err instanceof ResearchHttpError) {
      throw new ImportCorporateActionsCliError(err.code, err.message, EX_USAGE);
    }
    throw err;
  }

  assertKrxTradingExDates(parsed);

  if (options.dryRun) {
    const dryRes = evaluateOfflineDryRunWithoutMutation(options.researchDbPath, parsed);
    return {
      ok: true,
      status: 'DRY_RUN_OK',
      exitCode: EX_OK,
      dryRun: true,
      replayed: dryRes.replayed,
      researchDbPath: options.researchDbPath,
      insertedCount: dryRes.insertedCount,
      skippedCount: dryRes.skippedCount,
      activeEventCount: dryRes.activeEventCount,
      totalEventCount: dryRes.totalEventCount,
      eventsSha256: dryRes.eventsSha256,
      ruleVersion: dryRes.ruleVersion,
      ledgerStatus: dryRes.status,
      ledgerVersion: dryRes.ledgerVersion ? dryRes.ledgerVersion.version : null,
      coverageSymbolCount: dryRes.coverage.symbols.length,
      crossCheckPassed: dryRes.crossCheckReport ? dryRes.crossCheckReport.passed : null,
    };
  }

  const store = new ResearchStore({
    researchDbPath: options.researchDbPath,
    workspaceDbPath: options.workspaceDbPath,
  });

  try {
    const persisted = store.importCorporateActions(rawPayload, { dryRun: false });
    const status: ImportCorporateActionsStatus = persisted.replayed
      ? 'IDEMPOTENT_NOOP'
      : 'IMPORTED';
    return {
      ok: true,
      status,
      exitCode: EX_OK,
      dryRun: false,
      replayed: persisted.replayed,
      researchDbPath: options.researchDbPath,
      insertedCount: persisted.insertedCount,
      skippedCount: persisted.skippedCount,
      activeEventCount: persisted.activeEventCount,
      totalEventCount: persisted.totalEventCount,
      eventsSha256: persisted.eventsSha256,
      ruleVersion: persisted.ruleVersion,
      ledgerStatus: persisted.status,
      ledgerVersion: persisted.ledgerVersion ? persisted.ledgerVersion.version : null,
      coverageSymbolCount: persisted.coverage.symbols.length,
      crossCheckPassed: persisted.crossCheckReport ? persisted.crossCheckReport.passed : null,
    };
  } catch (err) {
    if (err instanceof ResearchHttpError) {
      const exitCode = err.status >= 409 ? EX_FAIL : EX_USAGE;
      throw new ImportCorporateActionsCliError(err.code, err.message, exitCode);
    }
    throw err;
  } finally {
    store.close();
  }
}

function runCliMain(argv: readonly string[]): void {
  const wantsJson = argv.includes('--json');
  try {
    const opts = parseImportCorporateActionsArgs(argv);
    if (opts.help) {
      process.stdout.write(`${IMPORT_CORPORATE_ACTIONS_HELP_TEXT}\n`);
      process.exitCode = EX_OK;
      return;
    }

    const report = runImportCorporateActions(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[import-corporate-actions] status=${report.status} version=${String(report.ledgerVersion ?? 'none')} ` +
          `inserted=${report.insertedCount} skipped=${report.skippedCount} active=${report.activeEventCount} ` +
          `sha256=${report.eventsSha256.slice(0, 16)}... ledgerStatus=${report.ledgerStatus}\n`,
      );
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    const exitCode = err instanceof ImportCorporateActionsCliError ? err.exitCode : EX_FAIL;
    const code =
      err instanceof ImportCorporateActionsCliError ? err.code : 'IMPORT_CORPORATE_ACTIONS_ERROR';
    const message = err instanceof Error ? err.message : '오프라인 기업행위 임포트 중 오류가 발생했습니다.';
    if (wantsJson) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, code, error: message, exitCode }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`[import-corporate-actions] ERROR (${code}): ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

function isExecutedDirectly(): boolean {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) {
    return false;
  }
  const argResolved = path.resolve(process.argv[1]);
  const selfPath = fileURLToPath(import.meta.url);
  if (argResolved === selfPath) {
    return true;
  }
  try {
    return realpathSync(argResolved) === realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runCliMain(process.argv.slice(2));
}
