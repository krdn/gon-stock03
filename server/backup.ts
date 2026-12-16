/**
 * SQLite 온라인 무블로킹 백업 · 원자적 스테이징 게시 · 보관 회전 · 사본 복원 리허설 모듈 (`server/backup.ts`).
 *
 * 핵심 불변식:
 * - Node 24 네이티브 `node:sqlite` `backup()` API 사용 + `busy_timeout` 적용.
 * - 서버(`server/index.ts`)와 백업이 동일한 공용 DB 경로 해석 함수(`resolveRuntimeDatabasePaths`)를 공유하여
 *   `STOCK_DB` 명시 파일과 `DATA_DIR` 경로를 일관되게 해석하고 충돌 조합을 즉시 거부한다(`M10`).
 * - 대상 DB: `workspace.sqlite`(또는 명시된 `STOCK_DB` 운영 원장, 필수) 및 존재 시 `research.sqlite`(미존재 시 `skipped` 기록).
 *   `account-leases.sqlite`는 어떠한 경우에도 백업·복원 대상에서 제외한다.
 * - 백업 디렉터리 `0o700`, 백업 파일 `0o600` 강제 및 전 경로 `lstat` 기반 심볼릭 링크 거부.
 * - 스냅샷 이름은 엄격한 단일 구성요소 정규식(`/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`, `.`/`..` 거부)만 허용하고,
 *   백업 루트의 직계 자식 여부 확인 및 기존 디렉터리 재사용(`EEXIST`)을 거부한다(`M6`).
 * - 비공유 스테이징 디렉터리(`.staging-<uuid>`, `0o700`) 안에서 모든 대상 DB 백업 · `ino`/`dev` 파일 정체성 검증 ·
 *   `PRAGMA integrity_check` (`ok`) · 매니페스트(`backup-manifest.json`, 크기·SHA-256·`included`/`skipped`) 작성을
 *   100% 완료한 뒤 마지막에 디렉터리 전체를 원자적 `rename`으로 게시한다(`M7`). 실패 시 스테이징 디렉터리를 즉시 삭제하고
 *   P0 알림(`backup_failed`)을 발행한다.
 * - 복원 리허설(`verifySqliteBackup`)은 `.staging-*` 디렉터리를 제외하고 게시된 매니페스트·파일 해시 일치 여부를 검증하며,
 *   `--live-data-dir` + `STOCK_DATA_DIR`/`DATA_DIR` + `STOCK_DB` 부모 + 기본 `.local` 전부의 합집합 보호 목록과
 *   정규 경로 구성요소 단위 내부 판정(`isSameOrInsidePath`)으로 운영 DB 접촉을 원천 차단한다(`M8`).
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { resolveDefaultAccountLeaseDir } from './account-lease.ts';
import {
  ACCOUNT_LEASES_DB_FILENAME,
  DatabasePathConfigError,
  RESEARCH_DB_FILENAME,
  WORKSPACE_DB_FILENAME,
  resolveAdjacentResearchDbPath,
  resolveRuntimeDatabasePathsFromEnv,
  type ResolvedRuntimeDatabasePaths,
} from './db-paths.ts';
import type { P0AlertNotifier } from './notifier.ts';

export {
  ACCOUNT_LEASES_DB_FILENAME,
  RESEARCH_DB_FILENAME,
  WORKSPACE_DB_FILENAME,
  resolveAdjacentResearchDbPath,
  type ResolvedRuntimeDatabasePaths,
};
export const SNAPSHOT_MANIFEST_FILENAME = 'backup-manifest.json';

export const SNAPSHOT_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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

/** 고정 운영 서버 영속 데이터 보호 경로(절대 개발·복원 리허설 입력/임시 경로로 사용 불가). */
export const FIXED_PROTECTED_LIVE_DATA_DIRS = [
  '/home/gon/llm-projects/gon-stock03/data',
  '/home/gon/llm-projects/gon-stock03/.local',
  '/home/gon/.local/share/gon-stock03/data',
  '/home/gon/.local/share/gon-stock03/paper-forward',
  '/home/gon/srv/gon-stock03/data',
  '/home/gon/srv/gon-stock03/paper-forward',
] as const;

/** 고정 운영 서버 백업 보관 보호 경로(절대 개발 DB·복원 리허설 임시 경로로 사용 불가). */
export const FIXED_PROTECTED_LIVE_BACKUP_DIRS = [
  '/home/gon/.local/state/gon-stock03/backups',
] as const;

/**
 * 고정 운영 서버 데이터·백업 보호 경로 합집합(절대 개발·`dev:isolated`·복원 리허설 임시 경로로 사용 불가).
 * `os.homedir()` 및 `/home/gon` 기준 경로를 모두 포함하며 존재 시 `realpath`로 정규화해 비교한다.
 */
export const FIXED_PROTECTED_LIVE_DIRS = [
  ...FIXED_PROTECTED_LIVE_DATA_DIRS,
  ...FIXED_PROTECTED_LIVE_BACKUP_DIRS,
] as const;

/**
 * `/home/gon`, `os.homedir()`, 선택적 `env.HOME`을 기준으로 보호 대상 운영 데이터·백업 경로를
 * 물리 정규 경로(`realpath` 기반) 목록으로 반환한다.
 */
export function resolveFixedProtectedLiveDirs(options: {
  env?: NodeJS.ProcessEnv;
  includeProtectedBackupDirs?: boolean;
} = {}): string[] {
  const includeBackups = options.includeProtectedBackupDirs !== false;
  const homes = new Set<string>(['/home/gon', resolve(homedir())]);
  const envHome = options.env?.HOME?.trim();
  if (envHome && isAbsolute(envHome)) {
    homes.add(resolve(envHome));
  }

  const rawCandidates = new Set<string>([...FIXED_PROTECTED_LIVE_DATA_DIRS]);
  if (includeBackups) {
    for (const dir of FIXED_PROTECTED_LIVE_BACKUP_DIRS) {
      rawCandidates.add(dir);
    }
  }
  for (const h of homes) {
    rawCandidates.add(join(h, '.local', 'share', 'gon-stock03', 'data'));
    rawCandidates.add(join(h, '.local', 'share', 'gon-stock03', 'paper-forward'));
    rawCandidates.add(join(h, 'srv', 'gon-stock03', 'data'));
    rawCandidates.add(join(h, 'srv', 'gon-stock03', 'paper-forward'));
    if (includeBackups) {
      rawCandidates.add(join(h, '.local', 'state', 'gon-stock03', 'backups'));
    }
  }
  const xdgDataHomeRaw = options.env?.XDG_DATA_HOME?.trim();
  if (xdgDataHomeRaw) {
    const expandedXdg =
      xdgDataHomeRaw === '~' || xdgDataHomeRaw.startsWith('~/') || xdgDataHomeRaw.startsWith('~\\')
        ? (() => {
            const baseHome = envHome && isAbsolute(envHome) ? resolve(envHome) : resolve(homedir());
            return xdgDataHomeRaw === '~' ? baseHome : join(baseHome, xdgDataHomeRaw.slice(2));
          })()
        : xdgDataHomeRaw;
    if (isAbsolute(expandedXdg)) {
      const resolvedXdg = resolve(expandedXdg);
      rawCandidates.add(join(resolvedXdg, 'gon-stock03', 'data'));
      rawCandidates.add(join(resolvedXdg, 'gon-stock03', 'paper-forward'));
    }
  }

  const canonicals = new Set<string>();
  for (const candidate of rawCandidates) {
    try {
      canonicals.add(resolveCanonicalPhysicalPath(candidate));
    } catch {
      canonicals.add(resolve(candidate));
    }
  }
  return [...canonicals];
}

const SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

export type BackupErrorCode =
  | 'BACKUP_SYMLINK_FORBIDDEN'
  | 'LIVE_DB_PROTECTION_VIOLATION'
  | 'FORBIDDEN_BACKUP_TARGET'
  | 'DB_PATH_CONFIG_CONFLICT'
  | 'INVALID_SNAPSHOT_NAME'
  | 'SNAPSHOT_ALREADY_EXISTS'
  | 'WORKSPACE_DB_MISSING'
  | 'BACKUP_PERMISSION_ERROR'
  | 'BACKUP_IDENTITY_MISMATCH'
  | 'BACKUP_INTEGRITY_FAILED'
  | 'BACKUP_MANIFEST_INVALID'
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

const snapshotManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  snapshotName: z.string().regex(SNAPSHOT_NAME_REGEX),
  createdAt: z.iso.datetime(),
  included: z
    .array(
      z.strictObject({
        dbName: z.enum([WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]),
        sourceFileName: z.string().min(1),
        sizeBytes: z.int().positive(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        totalPages: z.int().nonnegative(),
      }),
    )
    .min(1),
  skipped: z.array(
    z.strictObject({
      dbName: z.literal(RESEARCH_DB_FILENAME),
      reason: z.string().min(1),
    }),
  ),
});

export type SnapshotManifest = z.infer<typeof snapshotManifestSchema>;

export interface BackupDatabaseResult {
  dbName: typeof WORKSPACE_DB_FILENAME | typeof RESEARCH_DB_FILENAME;
  status: 'backed_up' | 'skipped';
  sourcePath: string;
  backupPath: string | null;
  totalPages: number;
  sizeBytes?: number;
  sha256?: string;
  reason?: string;
}

export interface SqliteBackupOptions {
  dataDir?: string;
  stockDbPath?: string;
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
  injectFailureForTest?: (stage: 'after_backup' | 'before_rename' | 'before_publish', targetPath: string) => void;
}

export interface SqliteBackupRunSummary {
  snapshotDir: string;
  snapshotName: string;
  manifestPath: string;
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
  /** 운영 데이터 디렉터리(보호 가드 추가 기준). 환경변수 및 기본 `.local`과 합집합으로 적용된다. */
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
 * 서버 엔트리(`server/index.ts`), 연구 서비스(`server/research/routes.ts`), 백업 모듈(`server/backup.ts`)이
 * 공유하는 단일 공용 DB 경로 해석기(`M10`).
 * - `STOCK_DB`가 중첩 하위 디렉터리의 커스텀 파일을 가리키면 연구 서비스와 동일하게 그 인접 `research.sqlite`를 반환한다.
 * - `STOCK_DB`와 `STOCK_DATA_DIR`/`DATA_DIR`이 외부 경로로 충돌하면 즉시 `DB_PATH_CONFIG_CONFLICT`로 거절한다.
 */
export function resolveRuntimeDatabasePaths(options: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  explicitDataDir?: string;
  explicitStockDb?: string;
  allowMemoryDb?: boolean;
} = {}): ResolvedRuntimeDatabasePaths {
  try {
    return resolveRuntimeDatabasePathsFromEnv(options);
  } catch (err) {
    if (err instanceof DatabasePathConfigError) {
      throw new SqliteBackupError(err.code, err.message);
    }
    throw err;
  }
}

/**
 * 실행 환경에서 기본 데이터 디렉터리를 도출한다(`resolveRuntimeDatabasePaths` 위임).
 */
export function resolveConfiguredDataDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string {
  return resolveRuntimeDatabasePaths({ env, cwd, allowMemoryDb: true }).dataDir;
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
 * 스냅샷 디렉터리 이름을 엄격히 검증한다(`M6`):
 * - `.`, `..`, 경로 구분자, 공백, 선행 점(`.`) 및 비허용 특수문자 일절 거부(문자 치환 없이 즉시 에러).
 */
export function validateSnapshotName(rawName: string): string {
  const trimmed = rawName.trim();
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    !SNAPSHOT_NAME_REGEX.test(trimmed)
  ) {
    throw new SqliteBackupError(
      'INVALID_SNAPSHOT_NAME',
      `유효하지 않은 백업 스냅샷 이름입니다(${rawName}): 영숫자로 시작하는 1~64자 [A-Za-z0-9._-] 단일 이름만 허용됩니다.`,
    );
  }
  return trimmed;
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

const MAX_SYMLINK_RESOLVE_HOPS = 40;

function safeLstatForCanonicalize(targetPath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(targetPath, { throwIfNoEntry: false });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    if (code === 'ELOOP') {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `순환 심볼릭 링크 경로가 감지되어 즉시 중단했습니다: ${targetPath}`,
      );
    }
    throw err;
  }
}

/**
 * 파일·디렉터리가 아직 존재하지 않거나 끊어진 심볼릭 링크(dangling symlink · 조상 경로 심볼릭 링크 포함)를 거치는 경우에도
 * `lstatSync`/`readlinkSync` 다단 추적과 존재하는 가장 깊은 조상의 `realpathSync`를 결합해
 * 심볼릭 링크 우회를 무력화한 정규 물리 경로를 계산한다.
 * 순환 심볼릭 링크 또는 최대 추적 깊이(`MAX_SYMLINK_RESOLVE_HOPS`) 초과 시 즉시 `BACKUP_SYMLINK_FORBIDDEN`으로 거부한다.
 */
export function resolveCanonicalPhysicalPath(rawPath: string): string {
  let currentAbs = resolve(rawPath);
  const visited = new Set<string>();

  for (let hop = 0; hop <= MAX_SYMLINK_RESOLVE_HOPS; hop += 1) {
    if (visited.has(currentAbs)) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `순환 심볼릭 링크 경로가 감지되어 즉시 중단했습니다: ${rawPath}`,
      );
    }
    visited.add(currentAbs);

    if (existsSync(currentAbs)) {
      return realpathSync(currentAbs);
    }

    const parsed = parse(currentAbs);
    const trailing: string[] = [];
    let probe = currentAbs;
    let probeStat = safeLstatForCanonicalize(probe);
    while (probe !== parsed.root && !probeStat) {
      trailing.unshift(basename(probe));
      probe = dirname(probe);
      probeStat = safeLstatForCanonicalize(probe);
    }

    if (probeStat?.isSymbolicLink()) {
      if (existsSync(probe)) {
        const baseReal = realpathSync(probe);
        return trailing.length > 0 ? join(baseReal, ...trailing) : baseReal;
      }
      const parentDir = dirname(probe);
      const parentReal = existsSync(parentDir) ? realpathSync(parentDir) : parentDir;
      const linkTarget = readlinkSync(probe);
      const resolvedTarget = resolve(parentReal, linkTarget);
      currentAbs = trailing.length > 0 ? join(resolvedTarget, ...trailing) : resolvedTarget;
      continue;
    }

    const baseReal = existsSync(probe) ? realpathSync(probe) : probe;
    return trailing.length > 0 ? join(baseReal, ...trailing) : baseReal;
  }

  throw new SqliteBackupError(
    'BACKUP_SYMLINK_FORBIDDEN',
    `심볼릭 링크 추적 깊이(${MAX_SYMLINK_RESOLVE_HOPS})를 초과해 즉시 중단했습니다: ${rawPath}`,
  );
}

/**
 * 정규 경로 구성요소 단위로 `candidateReal`이 `baseReal`과 같거나 그 하위 경로인지 판정한다(`M8`).
 * `..name` 형태의 일반 파일/디렉터리명을 상위 이동(`../`)과 오판하지 않는다.
 */
export function isSameOrInsidePath(candidateReal: string, baseReal: string): boolean {
  const rel = relative(baseReal, candidateReal);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function formatKstSnapshotStamp(nowMs: number): string {
  const kstDate = new Date(nowMs + 9 * 3_600_000);
  const iso = kstDate.toISOString();
  const ymd = iso.slice(0, 10).replaceAll('-', '');
  const hms = iso.slice(11, 19).replaceAll(':', '');
  const suffix = randomUUID().replaceAll('-', '').slice(0, 6);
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

function enforceSecureFile0600(filePath: string): { dev: number; ino: number; size: number } {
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
  if (postStat.isSymbolicLink() || !postStat.isFile()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `권한 설정 중 파일 정체성이 변경되었습니다: ${filePath}`,
    );
  }
  if (postStat.dev !== preStat.dev || postStat.ino !== preStat.ino) {
    throw new SqliteBackupError(
      'BACKUP_IDENTITY_MISMATCH',
      `파일(dev/ino) 정체성 불일치가 감지되었습니다: ${filePath}`,
    );
  }
  if ((postStat.mode & 0o777) !== 0o600) {
    throw new SqliteBackupError(
      'BACKUP_PERMISSION_ERROR',
      `백업 파일 권한(0o600) 강제에 실패했습니다: ${filePath}`,
    );
  }
  return { dev: postStat.dev, ino: postStat.ino, size: postStat.size };
}

const STREAM_HASH_CHUNK_BYTES = 64 * 1024;

/**
 * 단일 열린 파일 핸들(`openSync` + `O_NOFOLLOW`)에서 고정 크기 청크(64KB)로 스트리밍 SHA-256 해시를 계산하고,
 * 열기 전 초기 크기(`initialSize = stBefore.size`)를 고정하여 읽기 도중 파일 확장(append)·축소(truncate) 및
 * 열기·읽기 전후 `lstat`/`fstat` 정체성(`dev`/`ino`/`size`) 변조를 모두 차단한다(`N4` R4).
 */
export function computeFileSha256AndSize(
  filePath: string,
  expectedIdentity?: { dev: number; ino: number; size?: number },
  chunkBytes = STREAM_HASH_CHUNK_BYTES,
  options?: { onChunkRead?: (chunkIndex: number, bytesReadSoFar: number) => void },
): { sha256: string; sizeBytes: number; chunksRead: number } {
  const stBefore = lstatSync(filePath);
  if (!stBefore.isFile() || stBefore.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `해시 계산 대상이 단일 일반 파일이 아닙니다: ${filePath}`,
    );
  }
  if (
    expectedIdentity &&
    (stBefore.dev !== expectedIdentity.dev ||
      stBefore.ino !== expectedIdentity.ino ||
      (expectedIdentity.size !== undefined && stBefore.size !== expectedIdentity.size))
  ) {
    throw new SqliteBackupError(
      'BACKUP_IDENTITY_MISMATCH',
      `해시 계산 전 파일(dev/ino/size) 정체성 변경이 감지되었습니다: ${filePath}`,
    );
  }
  const initialSize = stBefore.size;

  const noFollowFlag = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | noFollowFlag);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ELOOP') {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `해시 계산 열기 중 심볼릭 링크 교체(ELOOP)가 감지되었습니다: ${filePath}`,
      );
    }
    throw err;
  }

  try {
    const fdStatBefore = fstatSync(fd);
    if (
      !fdStatBefore.isFile() ||
      fdStatBefore.dev !== stBefore.dev ||
      fdStatBefore.ino !== stBefore.ino ||
      fdStatBefore.size !== initialSize
    ) {
      throw new SqliteBackupError(
        'BACKUP_IDENTITY_MISMATCH',
        `열린 파일 디스크립터의(dev/ino/size) 정체성이 초기 스냅샷과 일치하지 않습니다: ${filePath}`,
      );
    }

    const safeChunkLen = Math.max(1_024, Math.min(1024 * 1024, Math.floor(chunkBytes)));
    const buf = Buffer.allocUnsafe(safeChunkLen);
    const hash = createHash('sha256');
    let totalBytes = 0;
    let chunksRead = 0;

    while (true) {
      const readLen = readSync(fd, buf, 0, safeChunkLen, totalBytes);
      if (readLen <= 0) break;
      totalBytes += readLen;
      if (totalBytes > initialSize) {
        throw new SqliteBackupError(
          'BACKUP_IDENTITY_MISMATCH',
          `해시 계산 중 파일 크기 증가(append)가 감지되었습니다(초기 ${initialSize}B -> 누적 ${totalBytes}B): ${filePath}`,
        );
      }
      hash.update(buf.subarray(0, readLen));
      chunksRead += 1;
      options?.onChunkRead?.(chunksRead, totalBytes);
    }

    const fdStatAfter = fstatSync(fd);
    const stAfter = lstatSync(filePath);
    if (
      stAfter.isSymbolicLink() ||
      !stAfter.isFile() ||
      totalBytes !== initialSize ||
      fdStatAfter.dev !== stBefore.dev ||
      fdStatAfter.ino !== stBefore.ino ||
      fdStatAfter.size !== initialSize ||
      stAfter.dev !== stBefore.dev ||
      stAfter.ino !== stBefore.ino ||
      stAfter.size !== initialSize
    ) {
      throw new SqliteBackupError(
        'BACKUP_IDENTITY_MISMATCH',
        `해시 계산 중 파일 정체성/크기 변경이 감지되었습니다(초기 ${initialSize}B, 읽음 ${totalBytes}B, 최종 ${fdStatAfter.size}B): ${filePath}`,
      );
    }

    return {
      sha256: hash.digest('hex'),
      sizeBytes: initialSize,
      chunksRead,
    };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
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

/**
 * `--live-data-dir`, `STOCK_DATA_DIR`, `DATA_DIR`, `STOCK_DB`(및 부모 디렉터리), 기본 `<cwd>/.local`,
 * 고정 운영 디렉터리, 호스트 Lease 디렉터리 **전부의 합집합**으로 운영 보호 경로를 수집한다(`M8` · `M10`).
 */
export function collectProtectedLivePaths(params: {
  liveDataDir?: string;
  additionalProtectedPaths?: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** `false`로 지정하면 읽기 전용 백업 스냅샷 루트(`~/.local/state/gon-stock03/backups`) 자체는 제외하고 운영 데이터 경로만 수집한다. */
  includeProtectedBackupDirs?: boolean;
}): string[] {
  const cwd = params.cwd ?? process.cwd();
  const candidateDirs = new Set<string>([
    resolve(cwd, '.local'),
    ...resolveFixedProtectedLiveDirs({
      env: params.env,
      includeProtectedBackupDirs: params.includeProtectedBackupDirs,
    }),
  ]);
  if (params.includeProtectedBackupDirs !== false) {
    const envBackupDir = params.env.STOCK_BACKUP_DIR?.trim() || params.env.BACKUP_DIR?.trim();
    if (envBackupDir) {
      candidateDirs.add(resolve(cwd, envBackupDir));
    }
  }

  if (params.liveDataDir && params.liveDataDir.trim().length > 0) {
    candidateDirs.add(resolve(cwd, params.liveDataDir.trim()));
  }
  if (params.env.STOCK_DATA_DIR && params.env.STOCK_DATA_DIR.trim().length > 0) {
    candidateDirs.add(resolve(cwd, params.env.STOCK_DATA_DIR.trim()));
  }
  if (params.env.DATA_DIR && params.env.DATA_DIR.trim().length > 0) {
    candidateDirs.add(resolve(cwd, params.env.DATA_DIR.trim()));
  }

  const rawList = new Set<string>([...(params.additionalProtectedPaths ?? [])]);

  const stockDb = params.env.STOCK_DB?.trim();
  if (stockDb && stockDb !== ':memory:') {
    const resolvedStockDb = resolve(cwd, stockDb);
    const stockParent = dirname(resolvedStockDb);
    const { researchDbPath: adjacentResearch } = resolveAdjacentResearchDbPath(resolvedStockDb);
    rawList.add(resolvedStockDb);
    rawList.add(adjacentResearch);
    candidateDirs.add(stockParent);
  }

  for (const dir of candidateDirs) {
    rawList.add(dir);
    rawList.add(join(dir, WORKSPACE_DB_FILENAME));
    rawList.add(join(dir, RESEARCH_DB_FILENAME));
    rawList.add(join(dir, ACCOUNT_LEASES_DB_FILENAME));
  }

  for (const dir of candidateDirs) {
    try {
      const leaseInfo = resolveDefaultAccountLeaseDir(join(dir, WORKSPACE_DB_FILENAME), params.env);
      if (!leaseInfo.ephemeral) {
        rawList.add(leaseInfo.leaseDir);
        rawList.add(join(leaseInfo.leaseDir, ACCOUNT_LEASES_DB_FILENAME));
      }
    } catch {
      // ignore lease resolution error
    }
  }

  const canonicals = new Set<string>();
  for (const item of rawList) {
    try {
      canonicals.add(resolveCanonicalPhysicalPath(item));
    } catch {
      canonicals.add(resolve(cwd, item));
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
        `운영 데이터베이스 보호 가드 위반(${params.role}): 지정 경로(${params.candidatePath})의 물리 경로(${canonical})가 운영 데이터 디렉터리 내부 또는 보호 영역(${protectedPath})에 위치해 즉시 중단했습니다.`,
      );
    }
  }
  return canonical;
}

async function backupSingleDatabaseIntoStaging(params: {
  dbName: typeof WORKSPACE_DB_FILENAME | typeof RESEARCH_DB_FILENAME;
  sourcePath: string;
  stagingDir: string;
  busyTimeoutMs: number;
  pagesPerStep: number;
  injectFailureForTest?: SqliteBackupOptions['injectFailureForTest'];
}): Promise<{ stagedFilePath: string; totalPages: number; sizeBytes: number; sha256: string }> {
  const { dbName, sourcePath, stagingDir, busyTimeoutMs, pagesPerStep, injectFailureForTest } = params;

  assertNoSymlinkInChain(sourcePath);
  assertNoSymlinkSidecars(sourcePath);

  const srcStat = lstatSync(sourcePath);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new SqliteBackupError(
      'BACKUP_SYMLINK_FORBIDDEN',
      `백업 소스 DB가 단일 일반 파일이 아닙니다: ${sourcePath}`,
    );
  }

  const stagedFilePath = join(stagingDir, dbName);
  const tempFilePath = join(stagingDir, `.tmp-${dbName}-${process.pid}-${randomUUID()}`);

  assertNoSymlinkInChain(stagedFilePath);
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

    assertNoSymlinkSidecars(tempFilePath);
    const preIdentity = enforceSecureFile0600(tempFilePath);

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

    const postVerifyStat = lstatSync(tempFilePath);
    if (
      postVerifyStat.isSymbolicLink() ||
      !postVerifyStat.isFile() ||
      postVerifyStat.dev !== preIdentity.dev ||
      postVerifyStat.ino !== preIdentity.ino
    ) {
      throw new SqliteBackupError(
        'BACKUP_IDENTITY_MISMATCH',
        `임시 백업 파일 검증 후 dev/ino 정체성이 변경되었습니다: ${tempFilePath}`,
      );
    }

    injectFailureForTest?.('before_rename', tempFilePath);

    assertNoSymlinkInChain(stagedFilePath);
    assertNoSymlinkSidecars(stagedFilePath);
    if (lstatSync(stagedFilePath, { throwIfNoEntry: false })) {
      throw new SqliteBackupError(
        'SNAPSHOT_ALREADY_EXISTS',
        `스테이징 대상 파일이 이미 존재합니다: ${stagedFilePath}`,
      );
    }
    renameSync(tempFilePath, stagedFilePath);
    const finalIdentity = enforceSecureFile0600(stagedFilePath);
    if (finalIdentity.dev !== preIdentity.dev || finalIdentity.ino !== preIdentity.ino) {
      throw new SqliteBackupError(
        'BACKUP_IDENTITY_MISMATCH',
        `스테이징 이동 후 파일(dev/ino) 정체성이 불일치합니다: ${stagedFilePath}`,
      );
    }

    const { sha256, sizeBytes } = computeFileSha256AndSize(stagedFilePath, finalIdentity);
    return { stagedFilePath, totalPages, sizeBytes, sha256 };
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
    throw err instanceof SqliteBackupError
      ? err
      : new SqliteBackupError(
          'BACKUP_FAILED',
          err instanceof Error ? err.message : 'SQLite 온라인 백업 중 오류 발생',
        );
  }
}

function parseSnapshotTimestampMs(snapshotName: string, fallbackMtimeMs: number): number {
  const m = /^(\d{4})(\d{2})(\d{2})(?:-(\d{2})(\d{2})(\d{2}))?/.exec(snapshotName);
  if (!m) return fallbackMtimeMs;
  const [, y, mo, d, hh = '00', mm = '00', ss = '00'] = m;
  const parsed = Date.parse(`${y}-${mo}-${d}T${hh}:${mm}:${ss}+09:00`);
  return Number.isFinite(parsed) ? parsed : fallbackMtimeMs;
}

function assertDirectChildOfRoot(childPath: string, rootCanonical: string): void {
  const resolvedChild = resolve(childPath);
  const parentCanonical = resolveCanonicalPhysicalPath(dirname(resolvedChild));
  if (parentCanonical !== rootCanonical) {
    throw new SqliteBackupError(
      'INVALID_SNAPSHOT_NAME',
      `스냅샷 디렉터리(${childPath})가 백업 루트(${rootCanonical})의 직계 자식이 아닙니다.`,
    );
  }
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
    // .staging-* 등 숨김/임시 항목은 절대 회전 후보에 포함하지 않는다.
    if (name.startsWith('.')) continue;
    if (!SNAPSHOT_NAME_REGEX.test(name)) continue;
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
    if (!existsSync(join(fullPath, SNAPSHOT_MANIFEST_FILENAME)) && name !== keepSnapshotName) {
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
    assertDirectChildOfRoot(cand.fullPath, rootCanonical);
    const candReal = resolveCanonicalPhysicalPath(cand.fullPath);
    if (!isSameOrInsidePath(candReal, rootCanonical) || candReal === rootCanonical) {
      return;
    }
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
 * 운영 SQLite 원장(`workspace.sqlite` 또는 명시 `STOCK_DB`) 및 존재 시 `research.sqlite` 온라인 백업을 실행한다.
 * (`account-leases.sqlite`는 백업 대상에서 무조건 제외하며, 비공유 스테이징 디렉터리 검증 완료 후 원자적 `rename`으로 게시한다.)
 */
export async function runSqliteBackup(
  options: SqliteBackupOptions = {},
): Promise<SqliteBackupRunSummary> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const now = options.now ?? Date.now;
  const nowMs = now();
  const createdAt = new Date(nowMs).toISOString();

  let currentDbLabel = 'sqlite_backup';
  let stagingDir: string | null = null;

  try {
    const runtimePaths = resolveRuntimeDatabasePaths({
      env,
      cwd,
      explicitDataDir: options.dataDir,
      explicitStockDb: options.stockDbPath,
      allowMemoryDb: false,
    });
    const { dataDir, workspaceDbPath: workspaceSource, researchDbPath: researchSource } = runtimePaths;

    const backupRootDir = options.backupRootDir
      ? resolve(cwd, options.backupRootDir)
      : resolveConfiguredBackupRootDir(env, cwd);
    const busyTimeoutMs = Math.max(100, Math.min(60_000, Math.floor(options.busyTimeoutMs ?? 5_000)));
    const pagesPerStep = Math.max(1, Math.min(1_000, Math.floor(options.pagesPerStep ?? 64)));
    const retentionDays = Math.max(0, Math.floor(options.retentionDays ?? 14));
    const maxSnapshots = Math.max(1, Math.floor(options.maxSnapshots ?? 14));

    const snapshotName = validateSnapshotName(
      options.snapshotName !== undefined ? options.snapshotName : formatKstSnapshotStamp(nowMs),
    );

    assertNoSymlinkInChain(dataDir);
    assertNoSymlinkInChain(runtimePaths.workspaceDir);
    assertNoSymlinkInChain(backupRootDir);

    // N3: 어떠한 mkdirSync / chmodSync 호출보다 앞선 최선두에서 백업 루트와 전체 운영 데이터 보호 경로 합집합의
    // 동일·포함·조상·자손 충돌을 먼저 검사하여 거절 시 운영/조상 디렉터리 권한(예: 0750)을 단 1비트도 변경하지 않는다!
    const preCreateBackupRootReal = resolveCanonicalPhysicalPath(backupRootDir);
    const preCreateDataDirReal = resolveCanonicalPhysicalPath(dataDir);
    for (const protectedBackupDir of resolveFixedProtectedLiveDirs({
      env,
      includeProtectedBackupDirs: true,
    }).filter((p) =>
      !resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: false }).includes(p),
    )) {
      if (
        isSameOrInsidePath(preCreateDataDirReal, protectedBackupDir) ||
        isSameOrInsidePath(protectedBackupDir, preCreateDataDirReal)
      ) {
        throw new SqliteBackupError(
          'LIVE_DB_PROTECTION_VIOLATION',
          `운영 데이터 디렉터리(${dataDir})는 고정 운영 백업 보관 경로(${protectedBackupDir})와 겹칠 수 없습니다.`,
        );
      }
    }
    const protectedLiveRealPaths = collectProtectedLivePaths({
      liveDataDir: dataDir,
      additionalProtectedPaths: [
        dataDir,
        runtimePaths.workspaceDir,
        workspaceSource,
        researchSource,
        dirname(researchSource),
      ],
      env,
      cwd,
      includeProtectedBackupDirs: false,
    });
    for (const protectedPath of protectedLiveRealPaths) {
      if (
        isSameOrInsidePath(preCreateBackupRootReal, protectedPath) ||
        isSameOrInsidePath(protectedPath, preCreateBackupRootReal)
      ) {
        throw new SqliteBackupError(
          'LIVE_DB_PROTECTION_VIOLATION',
          `백업 루트 디렉터리(${backupRootDir})는 운영 데이터·원장 보호 영역(${protectedPath})과 겹치거나 조상/하위 경로일 수 없습니다.`,
        );
      }
    }

    const dataDirReal = resolveCanonicalPhysicalPath(dataDir);
    const workspaceDirReal = resolveCanonicalPhysicalPath(runtimePaths.workspaceDir);
    const workspaceReal = resolveCanonicalPhysicalPath(workspaceSource);
    const researchReal = resolveCanonicalPhysicalPath(researchSource);
    ensureSecureDirectory0700(backupRootDir);
    const backupRootReal = resolveCanonicalPhysicalPath(backupRootDir);

    if (
      isSameOrInsidePath(backupRootReal, dataDirReal) ||
      isSameOrInsidePath(dataDirReal, backupRootReal) ||
      isSameOrInsidePath(backupRootReal, workspaceDirReal) ||
      isSameOrInsidePath(workspaceDirReal, backupRootReal) ||
      isSameOrInsidePath(workspaceReal, backupRootReal) ||
      isSameOrInsidePath(researchReal, backupRootReal)
    ) {
      throw new SqliteBackupError(
        'LIVE_DB_PROTECTION_VIOLATION',
        `백업 루트 디렉터리(${backupRootDir})는 운영 데이터 디렉터리(${dataDir}) 및 운영·연구 원장과 물리적으로 분리되어야 합니다.`,
      );
    }

    const snapshotDir = join(backupRootReal, snapshotName);
    assertDirectChildOfRoot(snapshotDir, backupRootReal);
    assertNoSymlinkInChain(snapshotDir);
    if (lstatSync(snapshotDir, { throwIfNoEntry: false }) !== undefined) {
      throw new SqliteBackupError(
        'SNAPSHOT_ALREADY_EXISTS',
        `동일 이름의 스냅샷 디렉터리가 이미 존재하여 재사용을 거부했습니다 (EEXIST): ${snapshotDir}`,
      );
    }

    // 비공유 스테이징 디렉터리(.staging-<uuid>, 0o700) 원자 생성
    stagingDir = join(backupRootReal, `.staging-${snapshotName}-${randomUUID()}`);
    assertDirectChildOfRoot(stagingDir, backupRootReal);
    assertNoSymlinkInChain(stagingDir);
    mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
    chmodSync(stagingDir, 0o700);
    const stagingStat = lstatSync(stagingDir);
    if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink() || (stagingStat.mode & 0o777) !== 0o700) {
      throw new SqliteBackupError(
        'BACKUP_PERMISSION_ERROR',
        `비공유 스테이징 디렉터리(0o700) 초기화에 실패했습니다: ${stagingDir}`,
      );
    }

    currentDbLabel = WORKSPACE_DB_FILENAME;
    const wsLinkStat = lstatSync(workspaceSource, { throwIfNoEntry: false });
    if (wsLinkStat?.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `심볼릭 링크가 감지되어 백업·검증을 즉시 거부했습니다: ${workspaceSource}`,
      );
    }
    if (!wsLinkStat || !wsLinkStat.isFile()) {
      throw new SqliteBackupError(
        'WORKSPACE_DB_MISSING',
        `필수 운영 원장(${workspaceSource})이 존재하지 않습니다.`,
      );
    }

    const stagedResults: Array<
      | {
          dbName: typeof WORKSPACE_DB_FILENAME | typeof RESEARCH_DB_FILENAME;
          status: 'backed_up';
          sourcePath: string;
          totalPages: number;
          sizeBytes: number;
          sha256: string;
        }
      | {
          dbName: typeof RESEARCH_DB_FILENAME;
          status: 'skipped';
          sourcePath: string;
          reason: string;
        }
    > = [];

    const wsBacked = await backupSingleDatabaseIntoStaging({
      dbName: WORKSPACE_DB_FILENAME,
      sourcePath: workspaceSource,
      stagingDir,
      busyTimeoutMs,
      pagesPerStep,
      injectFailureForTest: options.injectFailureForTest,
    });
    stagedResults.push({
      dbName: WORKSPACE_DB_FILENAME,
      status: 'backed_up',
      sourcePath: workspaceSource,
      totalPages: wsBacked.totalPages,
      sizeBytes: wsBacked.sizeBytes,
      sha256: wsBacked.sha256,
    });

    currentDbLabel = RESEARCH_DB_FILENAME;
    const researchStat = lstatSync(researchSource, { throwIfNoEntry: false });
    if (researchStat?.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `연구 DB 경로에 심볼릭 링크가 감지되어 백업·검증을 즉시 거부했습니다: ${researchSource}`,
      );
    }
    if (!researchStat) {
      stagedResults.push({
        dbName: RESEARCH_DB_FILENAME,
        status: 'skipped',
        sourcePath: researchSource,
        reason: 'research.sqlite 미존재로 건너뜀(정상)',
      });
    } else {
      const resBacked = await backupSingleDatabaseIntoStaging({
        dbName: RESEARCH_DB_FILENAME,
        sourcePath: researchSource,
        stagingDir,
        busyTimeoutMs,
        pagesPerStep,
        injectFailureForTest: options.injectFailureForTest,
      });
      stagedResults.push({
        dbName: RESEARCH_DB_FILENAME,
        status: 'backed_up',
        sourcePath: researchSource,
        totalPages: resBacked.totalPages,
        sizeBytes: resBacked.sizeBytes,
        sha256: resBacked.sha256,
      });
    }

    // account-leases.sqlite 부재 불변식 확인
    const forbiddenLeaseStage = join(stagingDir, ACCOUNT_LEASES_DB_FILENAME);
    if (existsSync(forbiddenLeaseStage)) {
      rmSync(forbiddenLeaseStage, { force: true });
      throw new SqliteBackupError(
        'FORBIDDEN_BACKUP_TARGET',
        `${ACCOUNT_LEASES_DB_FILENAME}가 스냅샷에 포함되어 백업을 중단했습니다.`,
      );
    }

    // 스냅샷 매니페스트(backup-manifest.json) 작성 및 검증
    const manifest: SnapshotManifest = snapshotManifestSchema.parse({
      schemaVersion: 1,
      snapshotName,
      createdAt,
      included: stagedResults
        .filter((r): r is Extract<(typeof stagedResults)[number], { status: 'backed_up' }> => r.status === 'backed_up')
        .map((r) => ({
          dbName: r.dbName,
          sourceFileName: basename(r.sourcePath),
          sizeBytes: r.sizeBytes,
          sha256: r.sha256,
          totalPages: r.totalPages,
        })),
      skipped: stagedResults
        .filter((r): r is Extract<(typeof stagedResults)[number], { status: 'skipped' }> => r.status === 'skipped')
        .map((r) => ({
          dbName: r.dbName,
          reason: r.reason,
        })),
    });

    const stagedManifestPath = join(stagingDir, SNAPSHOT_MANIFEST_FILENAME);
    writeFileSync(stagedManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    enforceSecureFile0600(stagedManifestPath);

    options.injectFailureForTest?.('before_publish', stagingDir);

    // 게시 직전 대상 스냅샷 디렉터리 부재 재확인 후 원자적 디렉터리 rename 게시!
    assertDirectChildOfRoot(snapshotDir, backupRootReal);
    assertNoSymlinkInChain(snapshotDir);
    if (lstatSync(snapshotDir, { throwIfNoEntry: false }) !== undefined) {
      throw new SqliteBackupError(
        'SNAPSHOT_ALREADY_EXISTS',
        `스냅샷 게시 직전 동일 디렉터리 존재가 감지되어 중단했습니다 (EEXIST): ${snapshotDir}`,
      );
    }
    renameSync(stagingDir, snapshotDir);
    stagingDir = null;

    const publishedStat = lstatSync(snapshotDir);
    if (!publishedStat.isDirectory() || publishedStat.isSymbolicLink() || (publishedStat.mode & 0o777) !== 0o700) {
      throw new SqliteBackupError(
        'BACKUP_PERMISSION_ERROR',
        `게시된 스냅샷 디렉터리 권한(0o700) 확인에 실패했습니다: ${snapshotDir}`,
      );
    }

    const databases: BackupDatabaseResult[] = stagedResults.map((r) =>
      r.status === 'backed_up'
        ? {
            dbName: r.dbName,
            status: 'backed_up',
            sourcePath: r.sourcePath,
            backupPath: join(snapshotDir, r.dbName),
            totalPages: r.totalPages,
            sizeBytes: r.sizeBytes,
            sha256: r.sha256,
          }
        : {
            dbName: r.dbName,
            status: 'skipped',
            sourcePath: r.sourcePath,
            backupPath: null,
            totalPages: 0,
            reason: r.reason,
          },
    );

    currentDbLabel = 'retention_prune';
    const prunedSnapshots = pruneOldSnapshots({
      backupRootDir: backupRootReal,
      keepSnapshotName: snapshotName,
      retentionDays,
      maxSnapshots,
      nowMs,
    });

    return {
      snapshotDir,
      snapshotName,
      manifestPath: join(snapshotDir, SNAPSHOT_MANIFEST_FILENAME),
      createdAt,
      databases,
      prunedSnapshots,
    };
  } catch (err) {
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // 스테이징 정리 부수 오류 무시
      }
      stagingDir = null;
    }
    const errMsg = err instanceof Error ? err.message : '알 수 없는 SQLite 백업 오류';
    options.notifier?.notifyP0({
      eventType: 'backup_failed',
      entityKey: currentDbLabel,
      severity: 'critical',
      title: 'SQLite 온라인 백업 실패',
      detail: errMsg,
    });
    throw err instanceof SqliteBackupError
      ? err
      : new SqliteBackupError('BACKUP_FAILED', errMsg);
  }
}

function loadAndValidateSnapshotManifest(snapshotDir: string): SnapshotManifest {
  const manifestPath = join(snapshotDir, SNAPSHOT_MANIFEST_FILENAME);
  assertNoSymlinkInChain(manifestPath);
  const st = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `스냅샷 매니페스트(${SNAPSHOT_MANIFEST_FILENAME})가 없거나 일반 파일이 아닙니다(불완전 스냅샷 거부): ${snapshotDir}`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `스냅샷 매니페스트(${manifestPath}) JSON 파싱에 실패했습니다.`,
    );
  }
  const parsed = snapshotManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `스냅샷 매니페스트(${manifestPath}) 스키마 검증에 실패했습니다.`,
    );
  }
  const manifest = parsed.data;
  if (manifest.snapshotName !== basename(snapshotDir)) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `스냅샷 디렉터리명(${basename(snapshotDir)})과 매니페스트 이름(${manifest.snapshotName})이 일치하지 않습니다.`,
    );
  }
  if (!manifest.included.some((item) => item.dbName === WORKSPACE_DB_FILENAME)) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `매니페스트에 필수 ${WORKSPACE_DB_FILENAME} 항목이 누락되었습니다: ${snapshotDir}`,
    );
  }
  const researchIncluded = manifest.included.some((item) => item.dbName === RESEARCH_DB_FILENAME);
  const researchSkipped = manifest.skipped.some((item) => item.dbName === RESEARCH_DB_FILENAME);
  if (researchIncluded === researchSkipped) {
    throw new SqliteBackupError(
      'BACKUP_MANIFEST_INVALID',
      `매니페스트에서 ${RESEARCH_DB_FILENAME}는 included 또는 skipped 중 정확히 한쪽에만 기록되어야 합니다: ${snapshotDir}`,
    );
  }

  // 디렉터리 내 실제 파일 목록과 매니페스트 일치 검증
  const expectedFiles = new Set<string>([
    SNAPSHOT_MANIFEST_FILENAME,
    ...manifest.included.map((i) => i.dbName),
  ]);
  for (const entryName of readdirSync(snapshotDir)) {
    const entryPath = join(snapshotDir, entryName);
    const entryStat = lstatSync(entryPath);
    if (entryStat.isSymbolicLink()) {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `스냅샷 내부에 심볼릭 링크가 감지되었습니다: ${entryPath}`,
      );
    }
    if (entryName === ACCOUNT_LEASES_DB_FILENAME) {
      throw new SqliteBackupError(
        'FORBIDDEN_BACKUP_TARGET',
        `스냅샷 내부에 금지된 ${ACCOUNT_LEASES_DB_FILENAME}가 존재합니다: ${entryPath}`,
      );
    }
    if (!expectedFiles.has(entryName)) {
      throw new SqliteBackupError(
        'BACKUP_MANIFEST_INVALID',
        `스냅샷 내부에 매니페스트 미등록 항목(${entryName})이 존재합니다: ${snapshotDir}`,
      );
    }
  }

  for (const item of manifest.included) {
    const dbFilePath = join(snapshotDir, item.dbName);
    const dbStat = lstatSync(dbFilePath, { throwIfNoEntry: false });
    if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) {
      throw new SqliteBackupError(
        'BACKUP_MANIFEST_INVALID',
        `매니페스트에 등록된 백업 파일(${item.dbName})이 존재하지 않습니다: ${snapshotDir}`,
      );
    }
    const { sha256, sizeBytes } = computeFileSha256AndSize(dbFilePath);
    if (sizeBytes !== item.sizeBytes || sha256 !== item.sha256) {
      throw new SqliteBackupError(
        'BACKUP_INTEGRITY_FAILED',
        `백업 파일(${item.dbName})의 크기 또는 SHA-256 해시가 매니페스트와 일치하지 않습니다.`,
      );
    }
  }

  return manifest;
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

  // 직접 스냅샷 디렉터리인지(매니페스트 또는 workspace.sqlite 직접 보유), 아니면 백업 루트인지 판별
  const directManifest = join(rootOrSnapshot, SNAPSHOT_MANIFEST_FILENAME);
  const directWorkspace = join(rootOrSnapshot, WORKSPACE_DB_FILENAME);
  let snapshotDir = rootOrSnapshot;

  if (!existsSync(directManifest) && !existsSync(directWorkspace)) {
    const subDirs = readdirSync(rootOrSnapshot)
      // .staging-* 등 미완성 스테이징 디렉터리는 철저히 제외!
      .filter((name) => !name.startsWith('.') && SNAPSHOT_NAME_REGEX.test(name))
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

    if (subDirs.length === 0) {
      throw new SqliteBackupError(
        'BACKUP_SNAPSHOT_NOT_FOUND',
        `백업 디렉터리(${rootOrSnapshot})에서 게시 완료된 스냅샷을 찾지 못했습니다.`,
      );
    }
    // 가장 최신 스냅샷 디렉터리를 선택하여 매니페스트 무결성을 엄격 검증한다(불완전 최신 디렉터리가 있으면 건너뛰지 않고 즉시 실패!).
    snapshotDir = subDirs[0]!.full;
  }

  assertProtectedLiveDbIsolated({
    candidatePath: snapshotDir,
    role: 'target',
    protectedRealPaths,
  });
  assertNoSymlinkInChain(snapshotDir);

  const manifest = loadAndValidateSnapshotManifest(snapshotDir);
  const files = manifest.included.map((item) => join(snapshotDir, item.dbName));

  return { targetLabel: snapshotDir, files };
}

/**
 * 백업 스냅샷 복원 리허설(`npm run backup:verify`):
 * - 합집합 운영 DB 보호 가드 선검사 및 매니페스트 검증 후 별도 임시 디렉터리에 사본을 복사하고,
 * - 오직 그 사본에서만 SQLite 열기 · `PRAGMA integrity_check` · 필수 핵심 테이블 존재 검증을 수행한 뒤 임시 디렉터리를 정리한다.
 */
export function verifySqliteBackup(
  options: SqliteBackupVerifyOptions = {},
): SqliteBackupVerifySummary {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const busyTimeoutMs = Math.max(100, Math.min(60_000, Math.floor(options.busyTimeoutMs ?? 5_000)));

  const protectedRealPaths = collectProtectedLivePaths({
    liveDataDir: options.liveDataDir,
    additionalProtectedPaths: options.additionalProtectedPaths,
    env,
    cwd,
    includeProtectedBackupDirs: true,
  });
  const protectedLiveDataOnlyRealPaths = collectProtectedLivePaths({
    liveDataDir: options.liveDataDir,
    additionalProtectedPaths: options.additionalProtectedPaths,
    env,
    cwd,
    includeProtectedBackupDirs: false,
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
      protectedRealPaths: protectedLiveDataOnlyRealPaths,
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
        protectedRealPaths: protectedLiveDataOnlyRealPaths,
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
    throw err instanceof SqliteBackupError
      ? err
      : new SqliteBackupError('BACKUP_FAILED', errMsg);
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
  const execArgv = ['--import', 'tsx'];

  try {
    return await new Promise<SqliteBackupRunSummary>((resolvePromise, rejectPromise) => {
      const worker = new Worker(scriptUrl, {
        execArgv,
        workerData: {
          mode: 'worker_backup',
          options: {
            dataDir: options.dataDir,
            stockDbPath: options.stockDbPath,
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
      worker.once(
        'message',
        (msg: { ok?: boolean; summary?: SqliteBackupRunSummary; error?: string; code?: BackupErrorCode }) => {
          if (settled) return;
          settled = true;
          if (msg?.ok && msg.summary) {
            resolvePromise(msg.summary);
          } else {
            rejectPromise(
              new SqliteBackupError(msg?.code ?? 'BACKUP_FAILED', msg?.error ?? '워커 백업 실행 실패'),
            );
          }
        },
      );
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
    throw err instanceof SqliteBackupError
      ? err
      : new SqliteBackupError('BACKUP_FAILED', errMsg);
  }
}
