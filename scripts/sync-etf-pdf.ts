/**
 * 공개 ETF 구성종목(PDF) 일별 수집 및 스냅샷 점검 CLI (`scripts/sync-etf-pdf.ts`).
 * - `--db <sqlite-path>` 격리 SQLite 직접 적재 모드와 `--base-url <http://127.0.0.1:PORT>` 로컬 백엔드 위임 모드를 지원한다.
 * - KIS 주문·토큰·큐·IPC 락을 일절 점유하지 않으며, 상시 운영 보호 경로(`FIXED_PROTECTED_LIVE_DIRS`) 직접 접근을 기본 차단한다.
 * - `node --import tsx` 및 `npx tsx` 실행을 모두 지원한다.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ETF_PDF_MAX_SYNC_CODES,
  normalizeEtfAsOfDate,
} from '../shared/etf-pdf.ts';
import {
  isSameOrInsidePath,
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
} from '../server/backup.ts';
import {
  EtfPdfSyncHttpError,
  EtfPdfSyncService,
  validateAndDeduplicateExplicitEtfCodes,
  type EtfPdfSyncRunSummary,
} from '../server/etf-pdf-sync.ts';
import { seoulDay } from '../server/morning.ts';
import { redactSensitive } from '../server/redact.ts';
import { Store } from '../server/store.ts';

export const SYNC_ETF_PDF_EXIT_OK = 0;
export const SYNC_ETF_PDF_EXIT_PARTIAL_OR_REJECTED = 1;
export const SYNC_ETF_PDF_EXIT_INVALID_ARGS = 2;
/** 호스트당 최대 50종목 응답 후 페이싱(1.5~2.0s) + TIGER 3단계 확인(약 3~4분)을 수용하는 루프백 HTTP 타임아웃(5분 · #463 M-4). */
export const SYNC_ETF_PDF_HTTP_TIMEOUT_MS = 300_000;

export const SYNC_ETF_PDF_HELP_TEXT = [
  '사용법: npx tsx scripts/sync-etf-pdf.ts [옵션]',
  '',
  '옵션:',
  '  --db <sqlite-path>          대상 SQLite 파일 경로 (운영 보호 경로는 --allow-live-db 없이는 차단)',
  '  --base-url <url>            로컬 백엔드 루프백 URL (예: http://127.0.0.1:4304, --db와 상호 배타)',
  `  --codes <csv>               수집 대상 6자리 ETF 코드 CSV (중복 제거 후 최대 ${ETF_PDF_MAX_SYNC_CODES}개, 생략 시 자동 우선순위 배정)`,
  '  --date <YYYYMMDD>           조회 기준일 (생략 시 KST 오늘)',
  '  --trigger <kind>            manual | pre_open | post_close (기본: manual)',
  '  --dry-run                   외부 HTTP 호출·DB 쓰기 없이 대상 코드 및 인자만 검증',
  '  --allow-live-db             운영 보호 경로 DB 직접 열기 명시 허용',
  '  --json                      JSON 형식으로 결과 출력',
  '  --help, -h                  도움말 출력',
].join('\n');

export class SyncEtfPdfCliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  constructor(code: string, message: string, exitCode = SYNC_ETF_PDF_EXIT_INVALID_ARGS) {
    super(message);
    this.name = 'SyncEtfPdfCliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface SyncEtfPdfCliOptions {
  readonly help: boolean;
  readonly dbPath: string | null;
  readonly baseUrl: string | null;
  readonly codes: string[] | null;
  readonly targetDate: string | null;
  readonly trigger: 'manual' | 'pre_open' | 'post_close';
  readonly dryRun: boolean;
  readonly allowLiveDb: boolean;
  readonly json: boolean;
}

/**
 * `--allow-live-db`가 없는 상태에서 운영 서버 영속 데이터 보호 경로 내부 SQLite 파일을 지정하면 거부한다.
 * 다단계 미존재 하위 디렉터리가 포함된 심볼릭 링크 우회도 최근접 실존 상위 디렉터리 `realpathSync` 순회(`resolveCanonicalPhysicalPath`)로 차단한다.
 */
export function assertSafeEtfPdfDbPath(
  rawDbPath: string,
  allowLiveDb: boolean,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const trimmed = rawDbPath.trim();
  if (!trimmed) {
    throw new SyncEtfPdfCliError('INVALID_DB_PATH', '--db 경로가 비어 있습니다.');
  }
  if (trimmed === ':memory:') return trimmed;
  const resolved = path.resolve(trimmed);
  const canonicalTarget = resolveCanonicalPhysicalPath(resolved);

  if (!allowLiveDb) {
    const protectedDirs = resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: true });
    for (const prot of protectedDirs) {
      if (isSameOrInsidePath(canonicalTarget, prot)) {
        throw new SyncEtfPdfCliError(
          'PROTECTED_LIVE_DB_BLOCKED',
          '운영 서버 보호 데이터 경로의 DB는 --allow-live-db 없이 직접 열 수 없습니다.',
        );
      }
    }
  }
  return resolved;
}

/**
 * `--base-url`이 로컬 루프백(`127.0.0.1` 또는 `localhost`) HTTP 출처인지 검증한다.
 */
export function validateLoopbackEtfPdfBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SyncEtfPdfCliError('INVALID_BASE_URL', '--base-url 형식이 올바르지 않습니다.');
  }
  if (
    parsed.protocol !== 'http:' ||
    (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') ||
    !parsed.port ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    throw new SyncEtfPdfCliError(
      'NON_LOOPBACK_BASE_URL',
      '--base-url은 자격증명과 하위 경로가 없는 로컬 루프백(http://127.0.0.1:<port>)이어야 합니다.',
    );
  }
  return parsed.origin;
}

export function parseSyncEtfPdfArgs(argv: readonly string[]): SyncEtfPdfCliOptions {
  let help = false;
  let dbPath: string | null = null;
  let baseUrl: string | null = null;
  let codes: string[] | null = null;
  let targetDate: string | null = null;
  let trigger: 'manual' | 'pre_open' | 'post_close' = 'manual';
  let dryRun = false;
  let allowLiveDb = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--allow-live-db') {
      allowLiveDb = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    const nextVal = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new SyncEtfPdfCliError('MISSING_OPTION_VALUE', `${arg} 옵션에 값이 필요합니다.`);
      }
      i += 1;
      return next;
    };
    if (arg === '--db') {
      dbPath = nextVal();
    } else if (arg === '--base-url') {
      baseUrl = validateLoopbackEtfPdfBaseUrl(nextVal());
    } else if (arg === '--codes') {
      const rawCsv = nextVal();
      const parts = rawCsv
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parts.length === 0) {
        throw new SyncEtfPdfCliError('EMPTY_CODES', '--codes에 최소 1개 이상의 6자리 코드를 지정하세요.');
      }
      try {
        codes = validateAndDeduplicateExplicitEtfCodes(parts);
      } catch (err) {
        if (err instanceof EtfPdfSyncHttpError) {
          throw new SyncEtfPdfCliError(err.reasonCode, err.message);
        }
        throw err;
      }
    } else if (arg === '--date') {
      const normalized = normalizeEtfAsOfDate(nextVal());
      if (!normalized) {
        throw new SyncEtfPdfCliError('INVALID_TARGET_DATE', '--date는 실존하는 YYYYMMDD 날짜여야 합니다.');
      }
      targetDate = normalized;
    } else if (arg === '--trigger') {
      const val = nextVal();
      if (val !== 'manual' && val !== 'pre_open' && val !== 'post_close') {
        throw new SyncEtfPdfCliError(
          'INVALID_TRIGGER',
          '--trigger는 manual, pre_open, post_close 중 하나여야 합니다.',
        );
      }
      trigger = val;
    } else {
      throw new SyncEtfPdfCliError('UNKNOWN_OPTION', `알 수 없는 옵션입니다: ${arg}`);
    }
  }

  if (help) {
    return { help, dbPath, baseUrl, codes, targetDate, trigger, dryRun, allowLiveDb, json };
  }

  if (dbPath !== null && baseUrl !== null) {
    throw new SyncEtfPdfCliError(
      'MUTUALLY_EXCLUSIVE_TARGET',
      '--db와 --base-url은 동시에 지정할 수 없습니다.',
    );
  }

  if (dbPath !== null) {
    dbPath = assertSafeEtfPdfDbPath(dbPath, allowLiveDb);
  } else if (baseUrl === null && !dryRun) {
    throw new SyncEtfPdfCliError(
      'MISSING_TARGET',
      '실행을 위해 --db <sqlite-path> 또는 --base-url <http://127.0.0.1:PORT> 중 하나를 명시하세요.',
    );
  }

  return { help, dbPath, baseUrl, codes, targetDate, trigger, dryRun, allowLiveDb, json };
}

export interface SyncEtfPdfCliExecutionResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly mode: 'dry_run' | 'direct_db' | 'http_loopback';
  readonly targetDate: string;
  readonly trigger: 'manual' | 'pre_open' | 'post_close';
  readonly plannedCodes?: readonly string[];
  readonly summary?: EtfPdfSyncRunSummary;
  readonly exitCode: number;
}

export async function runSyncEtfPdfCli(
  options: SyncEtfPdfCliOptions,
  deps?: {
    transport?: typeof fetch;
    now?: () => number;
  },
): Promise<SyncEtfPdfCliExecutionResult> {
  const nowFn = deps?.now ?? (() => Date.now());
  const todayCompact = seoulDay(nowFn()).replaceAll('-', '');
  const effectiveDate = options.targetDate ?? todayCompact;
  if (effectiveDate > todayCompact) {
    throw new SyncEtfPdfCliError('FUTURE_TARGET_DATE', '미래 기준일의 ETF 구성종목을 수집할 수 없습니다.');
  }

  if (options.dryRun) {
    let plannedCodes: string[] = options.codes ? [...options.codes] : [];
    if (!options.codes && options.dbPath) {
      // #424: 기존 WAL DB 직접 readOnly 열람 시 원본 디렉터리에 빈 `-wal`/`-shm` 사이드카가 생성되는 것을 원천 차단하기 위해
      // 격리 임시 디렉터리 사본(기존 `-wal` 동반 복사)에서만 메모리 미러링한 뒤 즉시 정리한다.
      let tempDir: string | null = null;
      let store: Store | null = null;
      try {
        let snapshotSource = ':memory:';
        if (options.dbPath !== ':memory:' && existsSync(options.dbPath)) {
          tempDir = mkdtempSync(path.join(os.tmpdir(), 'gon-etf-pdf-dryrun-'));
          snapshotSource = path.join(tempDir, 'snapshot.sqlite');
          copyFileSync(options.dbPath, snapshotSource);
          if (existsSync(`${options.dbPath}-wal`)) {
            copyFileSync(`${options.dbPath}-wal`, `${snapshotSource}-wal`);
          }
        }
        store = Store.openInMemoryDryRunSnapshot(snapshotSource);
        const svc = new EtfPdfSyncService({ store, now: nowFn });
        plannedCodes = svc.selectAutoSyncEtfCodes(effectiveDate);
      } finally {
        store?.close();
        if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      }
    }
    return {
      ok: true,
      dryRun: true,
      mode: 'dry_run',
      targetDate: effectiveDate,
      trigger: options.trigger,
      plannedCodes,
      exitCode: SYNC_ETF_PDF_EXIT_OK,
    };
  }

  if (options.baseUrl) {
    const httpFetch = deps?.transport ?? fetch;
    const endpoint = `${options.baseUrl}/api/data/etf-pdf/sync`;
    const res = await httpFetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(SYNC_ETF_PDF_HTTP_TIMEOUT_MS),
      headers: {
        Origin: options.baseUrl,
        'Content-Type': 'application/json',
        'x-workbench': 'local',
      },
      body: JSON.stringify({
        ...(options.codes ? { codes: options.codes } : {}),
        targetDate: effectiveDate,
        trigger: options.trigger,
      }),
    });
    const payload = (await res.json()) as Record<string, unknown>;
    if (!res.ok) {
      const errMsg = redactSensitive(
        String(payload?.error ?? `HTTP ${res.status}`),
        [],
        process.env,
        160,
      );
      throw new SyncEtfPdfCliError(
        String(payload?.reasonCode ?? payload?.code ?? 'HTTP_SYNC_FAILED'),
        errMsg,
        res.status === 400 ? SYNC_ETF_PDF_EXIT_INVALID_ARGS : SYNC_ETF_PDF_EXIT_PARTIAL_OR_REJECTED,
      );
    }
    const summary = payload as unknown as EtfPdfSyncRunSummary;
    const allClean = summary.rejectedCount === 0;
    return {
      ok: allClean,
      dryRun: false,
      mode: 'http_loopback',
      targetDate: summary.targetDate,
      trigger: summary.trigger,
      summary,
      exitCode: allClean ? SYNC_ETF_PDF_EXIT_OK : SYNC_ETF_PDF_EXIT_PARTIAL_OR_REJECTED,
    };
  }

  const store = new Store(options.dbPath!);
  const svc = new EtfPdfSyncService({
    store,
    transport: deps?.transport,
    now: nowFn,
  });
  try {
    const summary = await svc.sync({
      ...(options.codes ? { codes: options.codes } : {}),
      targetDate: effectiveDate,
      trigger: options.trigger,
    });
    const allClean = summary.rejectedCount === 0;
    return {
      ok: allClean,
      dryRun: false,
      mode: 'direct_db',
      targetDate: summary.targetDate,
      trigger: summary.trigger,
      summary,
      exitCode: allClean ? SYNC_ETF_PDF_EXIT_OK : SYNC_ETF_PDF_EXIT_PARTIAL_OR_REJECTED,
    };
  } finally {
    svc.close();
    store.close();
  }
}

async function runMain(argv: readonly string[]): Promise<void> {
  const wantsJson = argv.includes('--json');
  try {
    const opts = parseSyncEtfPdfArgs(argv);
    if (opts.help) {
      process.stdout.write(`${SYNC_ETF_PDF_HELP_TEXT}\n`);
      process.exitCode = SYNC_ETF_PDF_EXIT_OK;
      return;
    }
    const result = await runSyncEtfPdfCli(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.dryRun) {
      process.stdout.write(
        `[sync-etf-pdf] dry-run ok date=${result.targetDate} trigger=${result.trigger} codes=${(result.plannedCodes ?? []).join(',') || '(auto)'}\n`,
      );
    } else if (result.summary) {
      const s = result.summary;
      process.stdout.write(
        `[sync-etf-pdf] date=${s.targetDate} trigger=${s.trigger} total=${s.totalRequested} verified=${s.verifiedCount} rejected=${s.rejectedCount} unsupported=${s.unsupportedCount}\n`,
      );
    }
    process.exitCode = result.exitCode;
  } catch (err) {
    const exitCode =
      err instanceof SyncEtfPdfCliError ? err.exitCode : SYNC_ETF_PDF_EXIT_PARTIAL_OR_REJECTED;
    const code = err instanceof SyncEtfPdfCliError ? err.code : 'SYNC_ETF_PDF_ERROR';
    const message = redactSensitive(
      err instanceof Error ? err.message : String(err),
      [],
      process.env,
      160,
    );
    if (wantsJson) {
      process.stdout.write(`${JSON.stringify({ ok: false, code, error: message, exitCode }, null, 2)}\n`);
    } else {
      process.stderr.write(`[sync-etf-pdf] ERROR (${code}): ${message}\n`);
    }
    process.exitCode = exitCode;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  void runMain(process.argv.slice(2));
}
