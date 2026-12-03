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
import { fileURLToPath } from 'node:url';
import {
  isHistoricalCalendarYearCovered,
  isKrxHistoricalTradingDay,
} from '../shared/krx-calendar.ts';
import type { CorporateActionLedgerStatus } from '../shared/quant/corporate-actions.ts';
import {
  ResearchStore,
  assertIsolatedResearchDbPath,
  evaluateCorporateActionImportAgainstSnapshot,
  parseStrictCorporateActionImportPayload,
  readCorporateActionSnapshotReadOnly,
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
  '  --file <path>          임포트할 로컬 JSON 파일 경로 (<cwd> 하위 .json 정규 파일, 심링크 금지, 최대 2MiB)',
  '  --db <path>            대상 격리 연구 DB 경로 (<cwd>/.local 하위 전용, 기본: <cwd>/.local/research.sqlite)',
  '  --workspace-db <path>  물리 격리 대조용 운영 DB 경로 (<cwd>/.local 하위 전용, 기본: <cwd>/.local/workspace.sqlite)',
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

export interface ImportCorporateActionsBoundaryOptions {
  /** 기준 작업 디렉터리(미지정 시 `process.cwd()`). */
  cwd?: string;
  /** 테스트 DI 전용: `--file` 허용 루트 디렉터리 목록(미지정 시 `realpathSync(cwd)` 단독). */
  allowedInputRoots?: readonly string[];
  /** 테스트 DI 전용: `--db` 및 `--workspace-db` 허용 루트 디렉터리 목록(미지정 시 `realpathSync(cwd)/.local` 단독). */
  allowedDbRoots?: readonly string[];
}

export interface ImportCorporateActionsCliOptions {
  help: boolean;
  filePath: string;
  researchDbPath: string;
  workspaceDbPath: string;
  dryRun: boolean;
  json: boolean;
  allowedInputRoots?: readonly string[];
  allowedDbRoots?: readonly string[];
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

function resolveExistingAncestorRealpath(absPath: string): string {
  const trailing: string[] = [];
  let cursor = absPath;
  while (true) {
    if (existsSync(cursor)) {
      const realBase = realpathSync(cursor);
      return trailing.length > 0 ? path.join(realBase, ...trailing.reverse()) : realBase;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absPath;
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

function isStrictSubpathOfRoot(candidatePath: string, rootDir: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isInsideAnyAllowedRoot(candidatePath: string, allowedRoots: readonly string[]): boolean {
  return allowedRoots.some((root) => isStrictSubpathOfRoot(candidatePath, root));
}

function resolveAllowedRoots(
  cwd: string,
  boundary?: ImportCorporateActionsBoundaryOptions,
): { realCwd: string; inputRoots: string[]; dbRoots: string[] } {
  let realCwd: string;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    throw new ImportCorporateActionsCliError(
      'INVALID_CWD',
      `작업 디렉터리(cwd)를 해석할 수 없습니다: ${cwd}`,
      EX_USAGE,
    );
  }

  const inputRoots =
    boundary?.allowedInputRoots && boundary.allowedInputRoots.length > 0
      ? boundary.allowedInputRoots.map((r) => resolveExistingAncestorRealpath(path.resolve(r)))
      : [realCwd];

  const dbRoots =
    boundary?.allowedDbRoots && boundary.allowedDbRoots.length > 0
      ? boundary.allowedDbRoots.map((r) => resolveExistingAncestorRealpath(path.resolve(r)))
      : [path.join(realCwd, '.local')];

  return { realCwd, inputRoots, dbRoots };
}

function assertSafeLocalJsonFilePath(
  rawFile: string,
  realCwd: string,
  inputRoots: readonly string[],
): string {
  const trimmed = rawFile.trim();
  if (trimmed.length === 0 || trimmed !== rawFile || trimmed.includes('\0')) {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_PATH',
      '--file 경로가 비어 있거나 잘못된 문자를 포함하고 있습니다.',
      EX_USAGE,
    );
  }
  const absPath = path.resolve(realCwd, trimmed);
  const canonicalAncestorPath = resolveExistingAncestorRealpath(absPath);
  if (
    !isInsideAnyAllowedRoot(absPath, inputRoots) ||
    !isInsideAnyAllowedRoot(canonicalAncestorPath, inputRoots)
  ) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_FILE_PATH',
      '--file 경로는 현재 작업 디렉터리(cwd) 하위 정규 .json 파일이어야 합니다.',
      EX_USAGE,
    );
  }
  const lower = absPath.toLowerCase();
  if (!lower.endsWith('.json')) {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_EXTENSION',
      '--file은 .json 확장자 로컬 파일만 허용됩니다.',
      EX_USAGE,
    );
  }
  for (const checkTarget of [absPath, canonicalAncestorPath]) {
    const segments = checkTarget.split(path.sep).map((s) => s.toLowerCase());
    for (const token of FORBIDDEN_INPUT_FILE_TOKENS) {
      if (segments.some((seg) => seg === token || seg.endsWith(token))) {
        throw new ImportCorporateActionsCliError(
          'FORBIDDEN_FILE_PATH',
          `--file 경로에 금지된 파일/디렉터리 토큰('${token}')이 포함되어 있습니다.`,
          EX_USAGE,
        );
      }
    }
  }
  return absPath;
}

function assertSafeCliDbPath(
  rawDbPath: string,
  flagName: string,
  realCwd: string,
  dbRoots: readonly string[],
): string {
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
  const absPath = path.resolve(realCwd, trimmed);
  const canonicalAncestorPath = resolveExistingAncestorRealpath(absPath);
  if (
    !isInsideAnyAllowedRoot(absPath, dbRoots) ||
    !isInsideAnyAllowedRoot(canonicalAncestorPath, dbRoots)
  ) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_DB_PATH',
      `${flagName} 경로는 격리 연구 디렉터리(<cwd>/.local) 하위만 허용됩니다.`,
      EX_USAGE,
    );
  }
  const lst = lstatSync(absPath, { throwIfNoEntry: false });
  if (lst && (lst.isSymbolicLink() || !lst.isFile())) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_DB_PATH',
      `${flagName} 대상은 심볼릭 링크나 디렉터리일 수 없습니다.`,
      EX_USAGE,
    );
  }
  return absPath;
}

/**
 * CLI 인자를 엄격 검증·파싱한다.
 */
export function parseImportCorporateActionsArgs(
  argv: readonly string[],
  cwd = process.cwd(),
  boundary?: ImportCorporateActionsBoundaryOptions,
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

  const { realCwd, inputRoots, dbRoots } = resolveAllowedRoots(cwd, boundary);
  const filePath = assertSafeLocalJsonFilePath(rawFile, realCwd, inputRoots);
  const researchDbPath = assertSafeCliDbPath(
    rawResearchDb ?? '.local/research.sqlite',
    '--db',
    realCwd,
    dbRoots,
  );
  const workspaceDbPath = assertSafeCliDbPath(
    rawWorkspaceDb ?? '.local/workspace.sqlite',
    '--workspace-db',
    realCwd,
    dbRoots,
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
    allowedInputRoots: inputRoots,
    allowedDbRoots: dbRoots,
  };
}

function readAndParseLocalImportJson(
  filePath: string,
  allowedInputRoots?: readonly string[],
): unknown {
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
  let realFilePath: string;
  try {
    realFilePath = realpathSync(filePath);
  } catch {
    throw new ImportCorporateActionsCliError(
      'INVALID_FILE_PATH',
      '입력 --file의 실제 경로를 해석하지 못했습니다.',
      EX_USAGE,
    );
  }
  if (
    allowedInputRoots &&
    allowedInputRoots.length > 0 &&
    !isInsideAnyAllowedRoot(realFilePath, allowedInputRoots)
  ) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_FILE_PATH',
      '입력 --file이 허용된 작업 디렉터리 경계를 벗어났습니다(심볼릭 링크 탈출 차단).',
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
    rawText = readFileSync(realFilePath, 'utf8');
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

/**
 * 파싱된 옵션으로 기업행위 오프라인 검증·임포트를 실행한다.
 */
export function runImportCorporateActions(
  options: ImportCorporateActionsCliOptions,
  boundary?: ImportCorporateActionsBoundaryOptions,
): ImportCorporateActionsCliReport {
  const effectiveRoots = resolveAllowedRoots(boundary?.cwd ?? process.cwd(), {
    allowedInputRoots: boundary?.allowedInputRoots ?? options.allowedInputRoots,
    allowedDbRoots: boundary?.allowedDbRoots ?? options.allowedDbRoots,
  });

  const absResDb = assertSafeCliDbPath(
    options.researchDbPath,
    '--db',
    effectiveRoots.realCwd,
    effectiveRoots.dbRoots,
  );
  const absWsDb = assertSafeCliDbPath(
    options.workspaceDbPath,
    '--workspace-db',
    effectiveRoots.realCwd,
    effectiveRoots.dbRoots,
  );

  try {
    assertIsolatedResearchDbPath(absResDb, absWsDb);
  } catch (err) {
    throw new ImportCorporateActionsCliError(
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      err instanceof Error ? err.message : '연구 DB 물리 격리 검증에 실패했습니다.',
      EX_USAGE,
    );
  }

  const checkedFile = assertSafeLocalJsonFilePath(
    options.filePath,
    effectiveRoots.realCwd,
    effectiveRoots.inputRoots,
  );
  const rawPayload = readAndParseLocalImportJson(checkedFile, effectiveRoots.inputRoots);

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
    try {
      const snapshot = readCorporateActionSnapshotReadOnly(absResDb, absWsDb);
      const evaluated = evaluateCorporateActionImportAgainstSnapshot(parsed, snapshot);
      const effectiveVer = evaluated.replayed ? snapshot.latestVersion : null;
      return {
        ok: true,
        status: 'DRY_RUN_OK',
        exitCode: EX_OK,
        dryRun: true,
        replayed: evaluated.replayed,
        researchDbPath: absResDb,
        insertedCount: evaluated.replayed ? 0 : evaluated.newEventsToInsert.length,
        skippedCount: evaluated.skippedCount,
        activeEventCount: evaluated.activeEventCount,
        totalEventCount: evaluated.combinedEvents.length,
        eventsSha256: evaluated.replayed && snapshot.latestVersion
          ? snapshot.latestVersion.eventsSha256
          : evaluated.eventsSha256,
        ruleVersion: evaluated.replayed && snapshot.latestVersion
          ? snapshot.latestVersion.ruleVersion
          : evaluated.ruleVersion,
        ledgerStatus: evaluated.replayed && snapshot.latestVersion
          ? snapshot.latestVersion.status
          : evaluated.resolvedStatus,
        ledgerVersion: effectiveVer ? effectiveVer.version : snapshot.latestVersion?.version ?? null,
        coverageSymbolCount: (
          evaluated.replayed && snapshot.latestVersion
            ? snapshot.latestVersion.coverage
            : evaluated.mergedCoverage
        ).symbols.length,
        crossCheckPassed: evaluated.replayed && snapshot.latestVersion
          ? (snapshot.latestVersion.crossCheckReport?.passed ?? null)
          : (evaluated.crossCheckReport?.passed ?? null),
      };
    } catch (err) {
      if (err instanceof ResearchHttpError) {
        const exitCode = err.status >= 409 ? EX_FAIL : EX_USAGE;
        throw new ImportCorporateActionsCliError(err.code, err.message, exitCode);
      }
      throw err;
    }
  }

  const store = new ResearchStore({
    researchDbPath: absResDb,
    workspaceDbPath: absWsDb,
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
      researchDbPath: absResDb,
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
