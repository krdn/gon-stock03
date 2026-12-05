/**
 * SQLite 온라인 무블로킹 백업 · 보관 회전 · 사본 복원 리허설 모듈 (`server/backup.ts`).
 *
 * 핵심 불변식:
 * - Node 24 네이티브 `node:sqlite` `backup()` API 사용 + `busy_timeout` 적용.
 * - 대상 DB: `workspace.sqlite`(필수) 및 존재 시 `research.sqlite`(미존재 시 오류 없이 `skipped` 기록).
 *   `account-leases.sqlite`는 어떠한 경우에도 백업·복원 대상에서 제외한다.
 * - 백업 디렉터리 `0o700`, 백업 파일 `0o600` 강제 및 전 경로 `lstat` 기반 심볼릭 링크 거부.
 * - 임시파일(`.tmp-...`)에 `backup()` → 단일 파일 체크포인트(`journal_mode=DELETE`) 및 `PRAGMA integrity_check` (`ok`) →
 *   원자적 `rename` → 최종 `0o600` 권한 검증. 실패 시 임시파일 즉시 삭제 + P0 알림(`backup_failed`) 발행.
 * - 복원 리허설(`verifySqliteBackup`)은 백업 원본을 별도 임시 디렉터리 사본으로 복사한 뒤 사본에서만 열기·무결성·핵심 테이블 검증을 수행하고
 *   임시 디렉터리를 정리하며, 대상 또는 임시 경로의 `realpath`가 운영 데이터 디렉터리/운영 DB 내부이면 즉시 에러 중단한다.
 */
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { resolveDefaultAccountLeaseDir } from './account-lease.ts';
import type { P0AlertNotifier } from './notifier.ts';

export const WORKSPACE_DB_FILENAME = 'workspace.sqlite';
export const RESEARCH_DB_FILENAME = 'research.sqlite';
export const ACCOUNT_LEASES_DB_FILENAME = 'account-leases.sqlite';

export const WORKSPACE_REQUIRED_TABLES = [
  'paper_orders',
  'broker_executions',
  'position_owners',
  'foreign_orders',
  'autopilot_positions',
] as const;

export const RESEARCH_REQUIRED_TABLES = [
  'research_runs',
  'research_genomes',
  'research_candidates',
  'corporate_action_events',
] as const;

/** 고정 운영 서버 데이터 보호 경로(절대 복원 리허설 입력/임시 경로로 사용 불가). */
const FIXED_PROTECTED_LIVE_DIRS = [
  '/home/gon/llm-projects/gon-stock03/data',
  '/home/gon/llm-projects/gon-stock03/.local',
] as const;

const SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

export type BackupErrorCode =
  | 'BACKUP_SYMLINK_FORBIDDEN'
  | 'LIVE_DB_PROTECTION_VIOLATION'
  | 'FORBIDDEN_BACKUP_TARGET'
  | 'WORKSPACE_DB_MISSING'
  | 'BACKUP_PERMISSION_ERROR'
  | 'BACKUP_INTEGRITY_FAILED'
  | 'BACKUP_MISSING_TABLES'
  | 'BACKUP_SNAPSHOT_NOT_FOUND'
  | 'BACKUP_FAILED';

export class SqliteBackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(code: BackupErrorCode, message: string) {
    super(message);
    this.name = 'SqliteBackupError';
    this.code = code;
  }
}

export interface BackupDatabaseResult {
  dbName: typeof WORKSPACE_DB_FILENAME | typeof RESEARCH_DB_FILENAME;
  status: 'backed_up' | 'skipped';
  sourcePath: string;
  backupPath: string | null;
  totalPages: number;
  reason?: string;
}

export interface SqliteBackupOptions {
  dataDir?: string;
  backupRootDir?: string;
  snapshotName?: string;
  busyTimeoutMs?: number;
  pagesPerStep?: number;
  retentionDays?: number;
  maxSnapshots?: number;
  now?: () => number;
  notifier?: Pick<P0AlertNotifier, 'notifyP0'>;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** 단위 테스트 전용: 원자적 백업 중간 단계 실패 주입 훅. */
  injectFailureForTest?: (stage: 'after_backup' | 'before_rename', tempFilePath: string) => void;
}

export interface SqliteBackupRunSummary {
  snapshotDir: string;
  snapshotName: string;
  createdAt: string;
  databases: BackupDatabaseResult[];
  prunedSnapshots: string[];
}

export interface VerifyDatabaseResult {
  fileName: string;
  backupFilePath: string;
  integrityOk: boolean;
  verifiedTables: string[];
}

export interface SqliteBackupVerifyOptions {
  /** 검증할 백업 루트 디렉터리(최신 스냅샷 자동 선택) 또는 특정 스냅샷 디렉터리. */
  backupDir?: string;
  /** 검증할 개별 백업 파일 경로(`backupDir` 대신 단일 파일 지정 시). */
  backupFile?: string;
  /** 운영 데이터 디렉터리(보호 가드 기준). 미지정 시 환경변수/기본 `.local` 자동 추론. */
  liveDataDir?: string;
  /** 추가 운영 보호 경로 목록. */
  additionalProtectedPaths?: readonly string[];
  /** 복원 리허설 사본을 생성할 상위 임시 디렉터리(기본 `os.tmpdir()`). */
  tempRootDir?: string;
  busyTimeoutMs?: number;
  notifier?: Pick<P0AlertNotifier, 'notifyP0'>;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}

export interface SqliteBackupVerifySummary {
  verifiedAt: string;
  targetSnapshotOrFile: string;
  rehearsalTempCleaned: boolean;
  databases: VerifyDatabaseResult[];
}

/**
 * 실행 환경에서 기본 데이터 디렉터리(`STOCK_DATA_DIR` > `DATA_DIR` > `dirname(STOCK_DB)` > `<cwd>/.local`)를 도출한다.
 */
export function resolveConfiguredDataDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const explicitDataDir = env.STOCK_DATA_DIR?.trim() || env.DATA_DIR?.trim();
  if (explicitDataDir) {
    return resolve(cwd, explicitDataDir);
  }
  const stockDb = env.STOCK_DB?.trim();
  if (stockDb && stockDb !== ':memory:') {
    return dirname(resolve(cwd, stockDb));
  }
  return resolve(cwd, '.local');
}

/**
 * 실행 환경에서 기본 백업 루트 디렉터리(`STOCK_BACKUP_DIR` > `BACKUP_DIR` > `<cwd>/.backups`)를 도출한다.
 */
export function resolveConfiguredBackupRootDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  const explicitBackupDir = env.STOCK_BACKUP_DIR?.trim() || env.BACKUP_DIR?.trim();
  if (explicitBackupDir) {
    return resolve(cwd, explicitBackupDir);
  }
  return resolve(cwd, '.backups');
}

/**
 * 루트부터 대상 경로까지의 모든 존재하는 경로 세그먼트에 대해 `lstatSync`로 심볼릭 링크 여부를 검사한다.
 * 심볼릭 링크가 하나라도 발견되면 즉시 `BACKUP_SYMLINK_FORBIDDEN` 예외를 던진다.
 */
export function assertNoSymlinkInChain(rawPath: string): string {
  const abs = resolve(rawPath);
  const parsed = parse(abs);
  const segments = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);

  let current = parsed.root;
  const rootStat = lstatSync(current, { throwIfNoEntry: false });
  if (rootStat?.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `심볼릭 링크 경로는 허용되지 않습니다: ${current}`,
    );
  }

  for (const seg of segments) {
    current = join(current, seg);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (!st) {
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `백업/검증 경로에 심볼릭 링크가 감지되어 즉시 중단했습니다: ${current}`,
      );
    }
  }
  return abs;
}

function assertNoSymlinkSidecars(dbPath: string): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    const candidate = `${dbPath}${suffix}`;
    const st = lstatSync(candidate, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `SQLite 사이드카 경로에 심볼릭 링크가 감지되어 즉시 중단했습니다: ${candidate}`,
      );
    }
  }
}

/**
 * 파일·디렉터리가 아직 존재하지 않는 경우에도 존재하는 가장 깊은 조상의 `realpathSync`와 나머지 세그먼트를 결합해
 * 심볼릭 링크 우회를 무력화한 정규 물리 경로를 계산한다.
 */
export function resolveCanonicalPhysicalPath(rawPath: string): string {
  const abs = resolve(rawPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  const parsed = parse(abs);
  const trailing: string[] = [];
  let probe = abs;
  while (probe !== parsed.root && !existsSync(probe)) {
    trailing.unshift(basename(probe));
    probe = dirname(probe);
  }
  const baseReal = existsSync(probe) ? realpathSync(probe) : probe;
  return trailing.length > 0 ? join(baseReal, ...trailing) : baseReal;
}

export function isSameOrInsidePath(candidateReal: string, baseReal: string): boolean {
  const rel = relative(baseReal, candidateReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function formatKstSnapshotStamp(nowMs: number): string {
  const kstDate = new Date(nowMs + 9 * 3_600_000);
  const iso = kstDate.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ (shifted +9h)
  const ymd = iso.slice(0, 10).replaceAll('-', '');
  const hms = iso.slice(11, 19).replaceAll(':', '');
  const suffix = randomUUID().slice(0, 6);
  return `${ymd}-${hms}-${suffix}`;
}

function ensureSecureDirectory0700(dirPath: string): string {
  const abs = assertNoSymlinkInChain(dirPath);
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  assertNoSymlinkInChain(abs);
  chmodSync(abs, 0o700);
  const st = lstatSync(abs);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `백업 디렉터리가 유효한 일반 디렉터리가 아닙니다: ${abs}`,
    );
  }
  if ((st.mode & 0o777) !== 0o700) {
    throw new SqliteBackupError(
      'BACKUP_PERMISSION_ERROR',
      `백업 디렉터리 권한(0o700) 강제에 실패했습니다: ${abs}`,
    );
  }
  return abs;
}

function enforceSecureFile0600(filePath: string): void {
  assertNoSymlinkInChain(filePath);
  const preStat = lstatSync(filePath);
  if (!preStat.isFile() || preStat.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `백업 파일이 단일 일반 파일이 아닙니다: ${filePath}`,
    );
  }
  chmodSync(filePath, 0o600);
  const postStat = lstatSync(filePath);
  if ((postStat.mode & 0o777) !== 0o600) {
    throw new SqliteBackupError(
      'BACKUP_PERMISSION_ERROR',
      `백업 파일 권한(0o600) 강제에 실패했습니다: ${filePath}`,
    );
  }
}

function cleanupTempArtifacts(tempFilePath: string): void {
  for (const suffix of SIDECAR_SUFFIXES) {
    try {
      rmSync(`${tempFilePath}${suffix}`, { force: true });
    } catch {
      // 임시파일 정리 중 부수 오류 무시
    }
  }
}

function collectProtectedLivePaths(params: {
  liveDataDir: string;
  additionalProtectedPaths?: readonly string[];
  env: NodeJS.ProcessEnv;
}): string[] {
  const rawList = new Set<string>([
    resolve(params.liveDataDir),
    join(resolve(params.liveDataDir), WORKSPACE_DB_FILENAME),
    join(resolve(params.liveDataDir), RESEARCH_DB_FILENAME),
    join(resolve(params.liveDataDir), ACCOUNT_LEASES_DB_FILENAME),
    ...FIXED_PROTECTED_LIVE_DIRS,
    ...(params.additionalProtectedPaths ?? []),
  ]);

  const stockDb = params.env.STOCK_DB?.trim();
  if (stockDb && stockDb !== ':memory:') {
    const resolvedStockDb = resolve(stockDb);
    rawList.add(resolvedStockDb);
    rawList.add(dirname(resolvedStockDb));
  }

  try {
    const leaseInfo = resolveDefaultAccountLeaseDir(
      join(resolve(params.liveDataDir), WORKSPACE_DB_FILENAME),
      params.env,
    );
    if (!leaseInfo.ephemeral) {
      rawList.add(leaseInfo.leaseDir);
      rawList.add(join(leaseInfo.leaseDir, ACCOUNT_LEASES_DB_FILENAME));
    }
  } catch {
    // ignore lease resolution error
  }

  const canonicals = new Set<string>();
  for (const item of rawList) {
    try {
      canonicals.add(resolveCanonicalPhysicalPath(item));
    } catch {
      canonicals.add(resolve(item));
    }
  }
  return [...canonicals];
}

/**
 * 복원 리허설 대상 파일 또는 임시 디렉터리가 운영 데이터 디렉터리/운영 DB 내부와 겹치는지 검증한다.
 * 겹치면 즉시 `LIVE_DB_PROTECTION_VIOLATION` 예외를 던진다.
 */
export function assertProtectedLiveDbIsolated(params: {
  candidatePath: string;
  role: 'target' | 'temp';
  protectedRealPaths: readonly string[];
}): string {
  const canonical = resolveCanonicalPhysicalPath(params.candidatePath);
  const name = basename(canonical);
  if (name === ACCOUNT_LEASES_DB_FILENAME) {
    throw new SqliteBackupError(
      'FORBIDDEN_BACKUP_TARGET',
      `계좌 배타 점유 원장(${ACCOUNT_LEASES_DB_FILENAME})은 백업·복원 검증 대상이 될 수 없습니다.`,
    );
  }
  for (const protectedPath of params.protectedRealPaths) {
    if (isSameOrInsidePath(canonical, protectedPath)) {
      throw new SqliteBackupError(
        'LIVE_DB_PROTECTION_VIOLATION',
        `운영 DB 보호 가드 위반(${params.role}): 지정 경로(${params.candidatePath})의 물리 경로(${canonical})가 운영 데이터/DB 보호 영역(${protectedPath})과 같거나 내부에 있어 즉시 중단했습니다.`,
      );
    }
  }
  return canonical;
}

async function backupSingleDatabase(params: {
  dbName: typeof WORKSPACE_DB_FILENAME | typeof RESEARCH_DB_FILENAME;
  sourcePath: string;
  snapshotDir: string;
  busyTimeoutMs: number;
  pagesPerStep: number;
  injectFailureForTest?: SqliteBackupOptions['injectFailureForTest'];
}): Promise<{ finalPath: string; totalPages: number }> {
  const { dbName, sourcePath, snapshotDir, busyTimeoutMs, pagesPerStep, injectFailureForTest } = params;

  assertNoSymlinkInChain(sourcePath);
  assertNoSymlinkSidecars(sourcePath);

  const srcStat = lstatSync(sourcePath);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `백업 소스 DB가 단일 일반 파일이 아닙니다: ${sourcePath}`,
    );
  }

  const finalPath = join(snapshotDir, dbName);
  const tempFilePath = join(snapshotDir, `.tmp-${dbName}-${process.pid}-${randomUUID()}`);

  assertNoSymlinkInChain(finalPath);
  assertNoSymlinkInChain(tempFilePath);
  assertNoSymlinkSidecars(tempFilePath);

  let sourceDb: DatabaseSync | null = null;
  let verifyDb: DatabaseSync | null = null;

  try {
    sourceDb = new DatabaseSync(sourcePath, {
      open: true,
      readOnly: true,
      timeout: busyTimeoutMs,
    });
    sourceDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);

    const totalPages = await backup(sourceDb, tempFilePath, {
      rate: pagesPerStep,
    });

    sourceDb.close();
    sourceDb = null;

    assertNoSymlinkInChain(tempFilePath);
    assertNoSymlinkSidecars(tempFilePath);
    enforceSecureFile0600(tempFilePath);

    injectFailureForTest?.('after_backup', tempFilePath);

    // 임시 백업 사본을 단일 롤백 저널 모드로 정규화(사이드카 제거)하고 PRAGMA integrity_check('ok')를 검증한다.
    verifyDb = new DatabaseSync(tempFilePath, { timeout: busyTimeoutMs });
    verifyDb.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    verifyDb.exec('PRAGMA journal_mode = DELETE;');
    const icRows = verifyDb.prepare('PRAGMA integrity_check').all() as Array<{
      integrity_check?: unknown;
    }>;
    verifyDb.close();
    verifyDb = null;

    const integrityOk =
      icRows.length === 1 && String(icRows[0]?.integrity_check ?? '').toLowerCase() === 'ok';
    if (!integrityOk) {
      throw new SqliteBackupError(
        'BACKUP_INTEGRITY_FAILED',
        `임시 백업 파일(${dbName})의 PRAGMA integrity_check 결과가 ok가 아닙니다.`,
      );
    }

    for (const suffix of ['-wal', '-shm', '-journal'] as const) {
      rmSync(`${tempFilePath}${suffix}`, { force: true });
    }

    injectFailureForTest?.('before_rename', tempFilePath);

    assertNoSymlinkInChain(finalPath);
    assertNoSymlinkSidecars(finalPath);
    renameSync(tempFilePath, finalPath);
    enforceSecureFile0600(finalPath);

    return { finalPath, totalPages };
  } catch (err) {
    try {
      verifyDb?.close();
    } catch {
      /* ignore */
    }
    try {
      sourceDb?.close();
    } catch {
      /* ignore */
    }
    cleanupTempArtifacts(tempFilePath);
    throw err;
  }
}

function parseSnapshotTimestampMs(snapshotName: string, fallbackMtimeMs: number): number {
  const m = /^(\d{4})(\d{2})(\d{2})(?:-(\d{2})(\d{2})(\d{2}))?/.exec(snapshotName);
  if (!m) return fallbackMtimeMs;
  const [, y, mo, d, hh = '00', mm = '00', ss = '00'] = m;
  const parsed = Date.parse(`${y}-${mo}-${d}T${hh}:${mm}:${ss}+09:00`);
  return Number.isFinite(parsed) ? parsed : fallbackMtimeMs;
}

function pruneOldSnapshots(params: {
  backupRootDir: string;
  keepSnapshotName: string;
  retentionDays: number;
  maxSnapshots: number;
  nowMs: number;
}): string[] {
  const { backupRootDir, keepSnapshotName, retentionDays, maxSnapshots, nowMs } = params;
  const rootCanonical = resolveCanonicalPhysicalPath(backupRootDir);
  const entries = readdirSync(backupRootDir);
  const candidates: Array<{ name: string; fullPath: string; tsMs: number }> = [];

  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const fullPath = join(backupRootDir, name);
    const st = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `백업 보관 루트 내부에 심볼릭 링크 항목이 감지되었습니다: ${fullPath}`,
      );
    }
    if (!st.isDirectory()) continue;
    if (!/^\d{8}(?:[-_][A-Za-z0-9_-]+)?$/.test(name) && name !== keepSnapshotName) {
      continue;
    }
    candidates.push({
      name,
      fullPath,
      tsMs: parseSnapshotTimestampMs(name, st.mtimeMs),
    });
  }

  candidates.sort((a, b) => b.tsMs - a.tsMs || b.name.localeCompare(a.name));

  const cutoffMs = retentionDays > 0 ? nowMs - retentionDays * 86_400_000 : -Infinity;
  const pruned: string[] = [];

  candidates.forEach((cand, idx) => {
    if (cand.name === keepSnapshotName) return;
    const exceedsCount = maxSnapshots > 0 && idx >= maxSnapshots;
    const exceedsAge = cand.tsMs < cutoffMs;
    if (!exceedsCount && !exceedsAge) return;

    assertNoSymlinkInChain(cand.fullPath);
    const candReal = resolveCanonicalPhysicalPath(cand.fullPath);
    if (!isSameOrInsidePath(candReal, rootCanonical) || candReal === rootCanonical) {
      return;
    }
    // 삭제 전 하위 항목 심볼릭 링크 유무 점검
    for (const child of readdirSync(cand.fullPath)) {
      const childPath = join(cand.fullPath, child);
      if (lstatSync(childPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new SqliteBackupError(
          'BACKUP_SYMLINK_FORBIDDEN',
          `회전 삭제 대상 스냅샷 내부에 심볼릭 링크가 감지되었습니다: ${childPath}`,
        );
      }
    }
    rmSync(cand.fullPath, { recursive: true, force: true });
    pruned.push(cand.name);
  });

  return pruned;
}

/**
 * `workspace.sqlite` 및 존재 시 `research.sqlite` 온라인 백업을 실행한다(`account-leases.sqlite` 무조건 제외).
 */
export async function runSqliteBackup(
  options: SqliteBackupOptions = {},
): Promise<SqliteBackupRunSummary> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? Date.now;
  const nowMs = now();
  const createdAt = new Date(nowMs).toISOString();

  const dataDir = options.dataDir ? resolve(cwd, options.dataDir) : resolveConfiguredDataDir(env, cwd);
  const backupRootDir = options.backupRootDir
    ? resolve(cwd, options.backupRootDir)
    : resolveConfiguredBackupRootDir(env, cwd);
  const busyTimeoutMs = Math.max(100, Math.min(60_000, Math.floor(options.busyTimeoutMs ?? 5_000)));
  const pagesPerStep = Math.max(1, Math.min(1_000, Math.floor(options.pagesPerStep ?? 64)));
  const retentionDays = Math.max(0, Math.floor(options.retentionDays ?? 14));
  const maxSnapshots = Math.max(1, Math.floor(options.maxSnapshots ?? 14));

  let currentDbLabel = 'sqlite_backup';
  let createdSnapshotDir: string | null = null;

  try {
    assertNoSymlinkInChain(dataDir);
    assertNoSymlinkInChain(backupRootDir);

    const dataDirReal = resolveCanonicalPhysicalPath(dataDir);
    const backupRootReal = resolveCanonicalPhysicalPath(backupRootDir);
    if (isSameOrInsidePath(backupRootReal, dataDirReal) || isSameOrInsidePath(dataDirReal, backupRootReal)) {
      throw new SqliteBackupError(
        'LIVE_DB_PROTECTION_VIOLATION',
        `백업 루트 디렉터리(${backupRootDir})는 운영 데이터 디렉터리(${dataDir})와 물리적으로 분리되어야 합니다.`,
      );
    }

    ensureSecureDirectory0700(backupRootDir);

    const snapshotName = (options.snapshotName?.trim() || formatKstSnapshotStamp(nowMs)).replace(
      /[^A-Za-z0-9._-]/g,
      '-',
    );
    const snapshotDir = join(backupRootDir, snapshotName);
    ensureSecureDirectory0700(snapshotDir);
    createdSnapshotDir = snapshotDir;

    const workspaceSource = join(dataDir, WORKSPACE_DB_FILENAME);
    const researchSource = join(dataDir, RESEARCH_DB_FILENAME);
    // account-leases.sqlite는 백업 대상 목록에서 원천 배제한다.

    currentDbLabel = WORKSPACE_DB_FILENAME;
    if (!existsSync(workspaceSource)) {
      const wsLinkStat = lstatSync(workspaceSource, { throwIfNoEntry: false });
      if (wsLinkStat?.isSymbolicLink()) {
        throw new SqliteBackupError(
          'BACKUP_SYMLINK_FORBIDDEN',
          `깨진 심볼릭 링크가 감지되었습니다: ${workspaceSource}`,
        );
      }
      throw new SqliteBackupError(
        'WORKSPACE_DB_MISSING',
        `필수 운영 원장(${workspaceSource})이 존재하지 않습니다.`,
      );
    }

    const databases: BackupDatabaseResult[] = [];

    const wsBacked = await backupSingleDatabase({
      dbName: WORKSPACE_DB_FILENAME,
      sourcePath: workspaceSource,
      snapshotDir,
      busyTimeoutMs,
      pagesPerStep,
      injectFailureForTest: options.injectFailureForTest,
    });
    databases.push({
      dbName: WORKSPACE_DB_FILENAME,
      status: 'backed_up',
      sourcePath: workspaceSource,
      backupPath: wsBacked.finalPath,
      totalPages: wsBacked.totalPages,
    });

    currentDbLabel = RESEARCH_DB_FILENAME;
    const researchStat = lstatSync(researchSource, { throwIfNoEntry: false });
    if (researchStat?.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `연구 DB 경로에 심볼릭 링크가 감지되었습니다: ${researchSource}`,
      );
    }
    if (!researchStat) {
      databases.push({
        dbName: RESEARCH_DB_FILENAME,
        status: 'skipped',
        sourcePath: researchSource,
        backupPath: null,
        totalPages: 0,
        reason: 'research.sqlite 미존재로 건너뜀(정상)',
      });
    } else {
      const resBacked = await backupSingleDatabase({
        dbName: RESEARCH_DB_FILENAME,
        sourcePath: researchSource,
        snapshotDir,
        busyTimeoutMs,
        pagesPerStep,
        injectFailureForTest: options.injectFailureForTest,
      });
      databases.push({
        dbName: RESEARCH_DB_FILENAME,
        status: 'backed_up',
        sourcePath: researchSource,
        backupPath: resBacked.finalPath,
        totalPages: resBacked.totalPages,
      });
    }

    // account-leases.sqlite가 스냅샷 디렉터리에 절대 생성되지 않았음을 사후 불변식으로 확인
    const forbiddenLeaseBackup = join(snapshotDir, ACCOUNT_LEASES_DB_FILENAME);
    if (existsSync(forbiddenLeaseBackup)) {
      rmSync(forbiddenLeaseBackup, { force: true });
      throw new SqliteBackupError(
        'FORBIDDEN_BACKUP_TARGET',
        `${ACCOUNT_LEASES_DB_FILENAME}가 스냅샷에 포함되어 백업을 중단했습니다.`,
      );
    }

    currentDbLabel = 'retention_prune';
    const prunedSnapshots = pruneOldSnapshots({
      backupRootDir,
      keepSnapshotName: snapshotName,
      retentionDays,
      maxSnapshots,
      nowMs,
    });

    return {
      snapshotDir,
      snapshotName,
      createdAt,
      databases,
      prunedSnapshots,
    };
  } catch (err) {
    if (createdSnapshotDir && existsSync(createdSnapshotDir)) {
      try {
        const remaining = readdirSync(createdSnapshotDir);
        for (const item of remaining) {
          if (item.startsWith('.tmp-')) {
            rmSync(join(createdSnapshotDir, item), { force: true });
          }
        }
        if (readdirSync(createdSnapshotDir).length === 0) {
          rmSync(createdSnapshotDir, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup error
      }
    }
    const errMsg = err instanceof Error ? err.message : '알 수 없는 SQLite 백업 오류';
    options.notifier?.notifyP0({
      eventType: 'backup_failed',
      entityKey: currentDbLabel,
      severity: 'critical',
      title: 'SQLite 온라인 백업 실패',
      detail: errMsg,
    });
    throw err;
  }
}

function resolveBackupFilesToVerify(params: {
  backupDir?: string;
  backupFile?: string;
  protectedRealPaths: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
}): { targetLabel: string; files: string[] } {
  const { backupDir, backupFile, protectedRealPaths, env, cwd } = params;

  if (backupFile) {
    const resolvedFile = resolve(cwd, backupFile);
    assertProtectedLiveDbIsolated({
      candidatePath: resolvedFile,
      role: 'target',
      protectedRealPaths,
    });
    assertNoSymlinkInChain(resolvedFile);
    if (!existsSync(resolvedFile) || !lstatSync(resolvedFile).isFile()) {
      throw new SqliteBackupError(
        'BACKUP_SNAPSHOT_NOT_FOUND',
        `검증할 백업 파일이 존재하지 않습니다: ${resolvedFile}`,
      );
    }
    return { targetLabel: resolvedFile, files: [resolvedFile] };
  }

  const rootOrSnapshot = backupDir
    ? resolve(cwd, backupDir)
    : resolveConfiguredBackupRootDir(env, cwd);

  assertProtectedLiveDbIsolated({
    candidatePath: rootOrSnapshot,
    role: 'target',
    protectedRealPaths,
  });
  assertNoSymlinkInChain(rootOrSnapshot);

  if (!existsSync(rootOrSnapshot) || !lstatSync(rootOrSnapshot).isDirectory()) {
    throw new SqliteBackupError(
      'BACKUP_SNAPSHOT_NOT_FOUND',
      `백업 디렉터리가 존재하지 않습니다: ${rootOrSnapshot}`,
    );
  }

  // 직접 스냅샷 디렉터리(내부에 workspace.sqlite 보유)인지, 아니면 백업 루트인지 판별
  const directWorkspace = join(rootOrSnapshot, WORKSPACE_DB_FILENAME);
  let snapshotDir = rootOrSnapshot;
  if (!existsSync(directWorkspace)) {
    const subDirs = readdirSync(rootOrSnapshot)
      .filter((name) => !name.startsWith('.'))
      .map((name) => {
        const full = join(rootOrSnapshot, name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (st?.isSymbolicLink()) {
          throw new SqliteBackupError(
            'BACKUP_SYMLINK_FORBIDDEN',
            `백업 루트 내 심볼릭 링크가 감지되었습니다: ${full}`,
          );
        }
        return st?.isDirectory()
          ? { name, full, tsMs: parseSnapshotTimestampMs(name, st.mtimeMs) }
          : null;
      })
      .filter((item): item is { name: string; full: string; tsMs: number } => item !== null)
      .sort((a, b) => b.tsMs - a.tsMs || b.name.localeCompare(a.name));

    const latestWithWorkspace = subDirs.find((d) => existsSync(join(d.full, WORKSPACE_DB_FILENAME)));
    if (!latestWithWorkspace) {
      throw new SqliteBackupError(
        'BACKUP_SNAPSHOT_NOT_FOUND',
        `백업 디렉터리(${rootOrSnapshot})에서 검증할 스냅샷(${WORKSPACE_DB_FILENAME})을 찾지 못했습니다.`,
      );
    }
    snapshotDir = latestWithWorkspace.full;
  }

  assertProtectedLiveDbIsolated({
    candidatePath: snapshotDir,
    role: 'target',
    protectedRealPaths,
  });
  assertNoSymlinkInChain(snapshotDir);

  const files: string[] = [];
  const wsFile = join(snapshotDir, WORKSPACE_DB_FILENAME);
  assertNoSymlinkInChain(wsFile);
  if (!existsSync(wsFile) || !lstatSync(wsFile).isFile()) {
    throw new SqliteBackupError(
      'WORKSPACE_DB_MISSING',
      `스냅샷에 ${WORKSPACE_DB_FILENAME} 파일이 없습니다: ${snapshotDir}`,
    );
  }
  files.push(wsFile);

  const resFile = join(snapshotDir, RESEARCH_DB_FILENAME);
  const resStat = lstatSync(resFile, { throwIfNoEntry: false });
  if (resStat?.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `스냅샷 내 심볼릭 링크가 감지되었습니다: ${resFile}`,
    );
  }
  if (resStat?.isFile()) {
    files.push(resFile);
  }

  return { targetLabel: snapshotDir, files };
}

/**
 * 백업 스냅샷 복원 리허설(`npm run backup:verify`):
 * - 운영 DB 보호 가드 선검사 후 별도 임시 디렉터리에 사본을 복사하고,
 * - 오직 그 사본에서만 SQLite 열기 · `PRAGMA integrity_check` · 필수 핵심 테이블 존재 검증을 수행한 뒤 임시 디렉터리를 정리한다.
 */
export function verifySqliteBackup(
  options: SqliteBackupVerifyOptions = {},
): SqliteBackupVerifySummary {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const busyTimeoutMs = Math.max(100, Math.min(60_000, Math.floor(options.busyTimeoutMs ?? 5_000)));
  const liveDataDir = options.liveDataDir
    ? resolve(cwd, options.liveDataDir)
    : resolveConfiguredDataDir(env, cwd);

  const protectedRealPaths = collectProtectedLivePaths({
    liveDataDir,
    additionalProtectedPaths: options.additionalProtectedPaths,
    env,
  });

  let rehearsalDir: string | null = null;
  let rehearsalTempCleaned = false;

  try {
    const tempRoot = options.tempRootDir ? resolve(cwd, options.tempRootDir) : tmpdir();
    assertProtectedLiveDbIsolated({
      candidatePath: tempRoot,
      role: 'temp',
      protectedRealPaths,
    });
    assertNoSymlinkInChain(tempRoot);
    mkdirSync(tempRoot, { recursive: true, mode: 0o700 });

    const { targetLabel, files } = resolveBackupFilesToVerify({
      backupDir: options.backupDir,
      backupFile: options.backupFile,
      protectedRealPaths,
      env,
      cwd,
    });

    rehearsalDir = mkdtempSync(join(tempRoot, 'gon-stock03-backup-verify-'));
    chmodSync(rehearsalDir, 0o700);
    assertProtectedLiveDbIsolated({
      candidatePath: rehearsalDir,
      role: 'temp',
      protectedRealPaths,
    });
    assertNoSymlinkInChain(rehearsalDir);

    const verifiedDatabases: VerifyDatabaseResult[] = [];

    for (const srcBackupFile of files) {
      assertProtectedLiveDbIsolated({
        candidatePath: srcBackupFile,
        role: 'target',
        protectedRealPaths,
      });
      assertNoSymlinkInChain(srcBackupFile);

      const fileName = basename(srcBackupFile);
      const rehearsalCopyPath = join(rehearsalDir, `rehearsal-${randomUUID().slice(0, 8)}-${fileName}`);
      copyFileSync(srcBackupFile, rehearsalCopyPath);
      enforceSecureFile0600(rehearsalCopyPath);

      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(rehearsalCopyPath, {
          open: true,
          readOnly: true,
          timeout: busyTimeoutMs,
        });
        const icRows = db.prepare('PRAGMA integrity_check').all() as Array<{
          integrity_check?: unknown;
        }>;
        const integrityOk =
          icRows.length === 1 && String(icRows[0]?.integrity_check ?? '').toLowerCase() === 'ok';
        if (!integrityOk) {
          throw new SqliteBackupError(
            'BACKUP_INTEGRITY_FAILED',
            `복원 리허설 사본(${fileName})의 PRAGMA integrity_check 검증에 실패했습니다.`,
          );
        }

        const existingTables = new Set(
          (
            db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
              .all() as Array<{ name?: unknown }>
          ).map((r) => String(r.name ?? '')),
        );

        const requiredTables: readonly string[] =
          fileName === RESEARCH_DB_FILENAME ? RESEARCH_REQUIRED_TABLES : WORKSPACE_REQUIRED_TABLES;
        const missing = requiredTables.filter((tbl) => !existingTables.has(tbl));
        if (missing.length > 0) {
          throw new SqliteBackupError(
            'BACKUP_MISSING_TABLES',
            `복원 리허설 사본(${fileName})에 필수 핵심 테이블이 누락되었습니다: ${missing.join(', ')}`,
          );
        }

        verifiedDatabases.push({
          fileName,
          backupFilePath: srcBackupFile,
          integrityOk: true,
          verifiedTables: [...requiredTables],
        });
      } finally {
        try {
          db?.close();
        } catch {
          /* ignore */
        }
      }
    }

    rmSync(rehearsalDir, { recursive: true, force: true });
    rehearsalTempCleaned = !existsSync(rehearsalDir);
    rehearsalDir = null;

    return {
      verifiedAt: new Date().toISOString(),
      targetSnapshotOrFile: targetLabel,
      rehearsalTempCleaned,
      databases: verifiedDatabases,
    };
  } catch (err) {
    if (rehearsalDir) {
      try {
        rmSync(rehearsalDir, { recursive: true, force: true });
        rehearsalTempCleaned = !existsSync(rehearsalDir);
      } catch {
        /* ignore */
      }
      rehearsalDir = null;
    }
    const errMsg = err instanceof Error ? err.message : '알 수 없는 백업 복원 리허설 오류';
    options.notifier?.notifyP0({
      eventType: 'backup_failed',
      entityKey: 'backup_verify',
      severity: 'critical',
      title: 'SQLite 백업 복원 리허설 검증 실패',
      detail: errMsg,
    });
    throw err;
  }
}

/**
 * 장중 메인 서버 이벤트루프를 단 1ms도 블로킹하지 않도록 별도 `worker_threads` 워커 스레드에서 백업을 수행한다.
 */
export async function runSqliteBackupInWorker(
  options: Omit<SqliteBackupOptions, 'notifier' | 'now' | 'injectFailureForTest' | 'env'> & {
    notifier?: Pick<P0AlertNotifier, 'notifyP0'>;
  } = {},
): Promise<SqliteBackupRunSummary> {
  const scriptUrl = new URL('../scripts/backup-sqlite.ts', import.meta.url);
  // 부모 프로세스의 --stack-trace-limit / --node-snapshot 등 Worker 금지 V8 플래그를 상속하지 않고 순수 tsx 로더만 전달한다.
  const execArgv = ['--import', 'tsx'];

  try {
    return await new Promise<SqliteBackupRunSummary>((resolvePromise, rejectPromise) => {
      const worker = new Worker(scriptUrl, {
        execArgv,
        workerData: {
          mode: 'worker_backup',
          options: {
            dataDir: options.dataDir,
            backupRootDir: options.backupRootDir,
            snapshotName: options.snapshotName,
            busyTimeoutMs: options.busyTimeoutMs,
            pagesPerStep: options.pagesPerStep,
            retentionDays: options.retentionDays,
            maxSnapshots: options.maxSnapshots,
            cwd: options.cwd,
          },
        },
      });

      let settled = false;
      worker.once('message', (msg: { ok?: boolean; summary?: SqliteBackupRunSummary; error?: string; code?: BackupErrorCode }) => {
        if (settled) return;
        settled = true;
        if (msg?.ok && msg.summary) {
          resolvePromise(msg.summary);
        } else {
          rejectPromise(
            new SqliteBackupError(msg?.code ?? 'BACKUP_FAILED', msg?.error ?? '워커 백업 실행 실패'),
          );
        }
      });
      worker.once('error', (err) => {
        if (settled) return;
        settled = true;
        rejectPromise(err);
      });
      worker.once('exit', (code) => {
        if (settled) return;
        settled = true;
        if (code !== 0) {
          rejectPromise(new SqliteBackupError('BACKUP_FAILED', `백업 워커가 비정상 종료되었습니다(exit ${code}).`));
        }
      });
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : '알 수 없는 워커 백업 오류';
    options.notifier?.notifyP0({
      eventType: 'backup_failed',
      entityKey: 'sqlite_backup_worker',
      severity: 'critical',
      title: 'SQLite 백그라운드 워커 백업 실패',
      detail: errMsg,
    });
    throw err;
  }
}
