/**
 * 컨테이너 전용 단일 PID 부트스트랩 런처 (`scripts/start-container.ts`).
 *
 * 1단계(`DEMO` Fail-Closed 선배포) 핵심 불변식 (`decision-arbiter` TIER_1 승인 조건 1~3):
 * 1. `GON_STOCK_CONTAINER_MODE`: 미지정(`undefined`)일 때만 `'demo'`로 기본화하며, `'demo'` 이외의 모든 값
 *    (`'live_paper'`, `'prod'`, 빈 문자열 `''`, 공백 등)은 즉시 Fail-Closed 거부한다.
 * 2. DB·네트워크 초기화 이전에 `KIS_*`, `INFISICAL_*`, `OPENDART_*`, `FRED_*`, `GON_STOCK_ALERT_*`, `STOCK_MORNING_*`
 *    환경변수(빈 문자열 `""` 포함) 또는 기본 경로(`~/.config/gon-stock03/infisical-auth.json`, `XDG_CONFIG_HOME`)의
 *    `infisical-auth.json` 파일이 존재하면 `DEMO_MODE_SECRET_FORBIDDEN`으로 즉시 종료하며,
 *    오류 메시지·로그에는 환경변수 값(비밀값)을 절대 출력하지 않고 키 이름과 고정 사유만 기록한다.
 * 3. 컨테이너 내부 고정 경로(`/app/data/ledger`, `/app/volumes/backups`, `/app/volumes/state`,
 *    `/app/volumes/state/account-leases`, `/app/data/ai-alpha`, `/app/data/warehouse/alpha-warehouse.sqlite`)를 강제하고,
 *    `STOCK_DB`/`DATA_DIR`/`BACKUP_DIR` 재지정·심볼릭 링크·조상/자손 경로 중첩·동일 `(dev, ino)` 디렉터리 별칭·
 *    호스트 실원장 보호 경로 재사용·UID/GID(`1000:1000`) 불일치를 부팅 선두에서 차단한다.
 * 4. 기존 SQLite 원장 존재 시 부팅 전 `PRAGMA integrity_check`로 WAL/SHM 무결성을 검증하고,
 *    단일 Node 24 PID 인프로세스로 `startConfiguredServer`(`allowContainerBind: true`)를 기동한다.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  assertNoSymlinkInChain,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import { startConfiguredServer, type ConfiguredServerHandle } from '../server/index.ts';
import { isContainerRuntime, resolveRuntimeListenerConfig } from '../server/runtime-listeners.ts';

export const DEFAULT_CONTAINER_ROOT = '/app' as const;
export const DEFAULT_CONTAINER_UID = 1000 as const;
export const DEFAULT_CONTAINER_GID = 1000 as const;

const SQLITE_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;

const FORBIDDEN_DEMO_ENV_PREFIXES = [
  'KIS_',
  'INFISICAL_',
  'OPENDART_',
  'FRED_',
  'GON_STOCK_ALERT_',
  'STOCK_MORNING_',
] as const;

const SAFE_ENV_KEY_NAME_RE = /^[A-Z0-9_]{1,80}$/;

export interface FixedContainerPaths {
  readonly containerRoot: string;
  readonly dataDir: string;
  readonly backupDir: string;
  readonly stateDir: string;
  readonly accountLeaseDir: string;
  readonly aiAlphaDir: string;
  readonly warehouseDir: string;
  readonly warehouseDbPath: string;
}

/**
 * 지정된 컨테이너 루트(기본 `/app`)로부터 고정 컨테이너 저장소 경로 집합을 계산한다.
 */
export function resolveFixedContainerPaths(
  containerRoot: string = DEFAULT_CONTAINER_ROOT,
): FixedContainerPaths {
  const root = resolve(containerRoot);
  const dataDir = join(root, 'data', 'ledger');
  const backupDir = join(root, 'volumes', 'backups');
  const stateDir = join(root, 'volumes', 'state');
  const accountLeaseDir = join(stateDir, 'account-leases');
  const aiAlphaDir = join(root, 'data', 'ai-alpha');
  const warehouseDir = join(root, 'data', 'warehouse');
  const warehouseDbPath = join(warehouseDir, 'alpha-warehouse.sqlite');
  return Object.freeze({
    containerRoot: root,
    dataDir,
    backupDir,
    stateDir,
    accountLeaseDir,
    aiAlphaDir,
    warehouseDir,
    warehouseDbPath,
  });
}

export const FIXED_CONTAINER_PATHS: FixedContainerPaths = resolveFixedContainerPaths(
  DEFAULT_CONTAINER_ROOT,
);

export type ContainerBootstrapErrorCode =
  | 'CONTAINER_MODE_FORBIDDEN'
  | 'DEMO_MODE_SECRET_FORBIDDEN'
  | 'CONTAINER_RUNTIME_REQUIRED'
  | 'CONTAINER_UID_GID_INVALID'
  | 'CONTAINER_PATH_OVERRIDE_FORBIDDEN'
  | 'CONTAINER_LIVE_DB_REUSE_FORBIDDEN'
  | 'CONTAINER_STORAGE_SYMLINK_FORBIDDEN'
  | 'CONTAINER_STORAGE_DIR_MISSING'
  | 'CONTAINER_STORAGE_PERMISSION_INVALID'
  | 'CONTAINER_STORAGE_OVERLAP_OR_ALIAS'
  | 'CONTAINER_SQLITE_INTEGRITY_FAILED'
  | 'CONTAINER_LISTENER_CONFIG_INVALID';

export class ContainerBootstrapError extends Error {
  readonly code: ContainerBootstrapErrorCode;

  constructor(code: ContainerBootstrapErrorCode, message: string) {
    super(message);
    this.name = 'ContainerBootstrapError';
    this.code = code;
  }
}

export interface DirectoryDeviceInode {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface BootstrapContainerEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  expectedUid?: number | null;
  expectedGid?: number | null;
  isContainerRuntime?: () => boolean;
  /** 단위 테스트 전용 컨테이너 루트 경로 주입(프로덕션 CLI에서는 환경변수로 오버라이드 불가, 항상 `/app` 고정). */
  containerRootForTest?: string;
  /** 단위 테스트 전용 디바이스+inode 조회 주입 콜백(바인드 마운트 중복 별칭 시뮬레이션용). */
  statIdentityForTest?: (targetPath: string) => DirectoryDeviceInode;
}

function sanitizeEnvKeyForLog(rawKey: string): string {
  return SAFE_ENV_KEY_NAME_RE.test(rawKey) ? rawKey : 'REDACTED_ENV_KEY';
}

function isForbiddenDemoEnvKey(key: string): boolean {
  return FORBIDDEN_DEMO_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * 대상 환경변수 객체에서 1단계 `DEMO` 금지 환경변수(빈 문자열 `""` 포함) 존재 여부를 검사한다.
 * 환경변수 값은 절대 읽거나 문자열에 결합하지 않고 키 이름만 검증한다.
 */
function collectForbiddenDemoEnvKeys(env: NodeJS.ProcessEnv): string[] {
  const detected: string[] = [];
  for (const key of Object.keys(env)) {
    if (!Object.prototype.hasOwnProperty.call(env, key)) continue;
    if (env[key] === undefined) continue;
    if (isForbiddenDemoEnvKey(key)) {
      detected.push(sanitizeEnvKeyForLog(key));
    }
  }
  return detected.sort();
}

/**
 * 기본 경로(`~/.config/gon-stock03/infisical-auth.json` 및 `XDG_CONFIG_HOME/gon-stock03/infisical-auth.json`)에
 * 머신 인증 파일(심볼릭 링크 포함)이 존재하는지 값 미판독(`lstatSync`)으로만 탐지한다.
 */
function assertNoInfisicalAuthFilesPresent(
  env: NodeJS.ProcessEnv,
  includeStandardContainerHomes: boolean,
): void {
  const candidateFiles = new Set<string>();
  const rawHome = env.HOME?.trim();
  const baseHome = rawHome && isAbsolute(rawHome) ? resolve(rawHome) : resolve(homedir());
  candidateFiles.add(join(baseHome, '.config', 'gon-stock03', 'infisical-auth.json'));

  if (env.XDG_CONFIG_HOME !== undefined) {
    const rawXdg = env.XDG_CONFIG_HOME.trim();
    const resolvedXdg =
      rawXdg.length > 0
        ? isAbsolute(rawXdg)
          ? resolve(rawXdg)
          : resolve(baseHome, rawXdg)
        : join(baseHome, '.config');
    candidateFiles.add(join(resolvedXdg, 'gon-stock03', 'infisical-auth.json'));
  }

  if (includeStandardContainerHomes) {
    candidateFiles.add('/home/node/.config/gon-stock03/infisical-auth.json');
  }

  for (const candidatePath of candidateFiles) {
    let found = false;
    try {
      const st = lstatSync(candidatePath, { throwIfNoEntry: false });
      found = st !== undefined;
    } catch {
      // 상위 경로 접근 예외(EACCES 등)는 우회 방지를 위해 Fail-Closed로 차단한다.
      found = true;
    }
    if (found) {
      throw new ContainerBootstrapError(
        'DEMO_MODE_SECRET_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 기본 설정 경로의 infisical-auth.json 인증 파일이 존재할 수 없습니다.',
      );
    }
  }
}

/**
 * 기존 SQLite 파일의 `PRAGMA integrity_check` 무결성을 기동 전에 검증한다.
 */
function verifyExistingSqliteIntegrity(dbFilePath: string, label: string): void {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbFilePath);
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db.prepare('PRAGMA integrity_check').get() as
      | { integrity_check?: unknown }
      | undefined;
    if (!row || row.integrity_check !== 'ok') {
      throw new ContainerBootstrapError(
        'CONTAINER_SQLITE_INTEGRITY_FAILED',
        `컨테이너 영속 SQLite 원장(${label})의 PRAGMA integrity_check 검증에 실패했습니다.`,
      );
    }
  } catch (err) {
    if (err instanceof ContainerBootstrapError) {
      throw err;
    }
    throw new ContainerBootstrapError(
      'CONTAINER_SQLITE_INTEGRITY_FAILED',
      `컨테이너 영속 SQLite 원장(${label}) 열기 또는 무결성 검증 중 오류가 발생했습니다.`,
    );
  } finally {
    try {
      db?.close();
    } catch {
      // 닫기 보조 오류 무시
    }
  }
}

/**
 * 컨테이너 실행 환경·모드·시크릿 부재·고정 저장소 경로·UID/GID·SQLite 무결성을 부팅 전에 일괄 검증한다.
 */
export function bootstrapContainerEnvironment(
  options: BootstrapContainerEnvironmentOptions = {},
): FixedContainerPaths {
  const env = options.env ?? process.env;

  // 1) GON_STOCK_CONTAINER_MODE 엄격 검증 (미지정 시에만 'demo' 기본화, 그 외 즉시 거부)
  const rawMode = env.GON_STOCK_CONTAINER_MODE;
  if (rawMode !== undefined && rawMode !== 'demo') {
    throw new ContainerBootstrapError(
      'CONTAINER_MODE_FORBIDDEN',
      '1단계 컨테이너 기동은 GON_STOCK_CONTAINER_MODE=demo(또는 미지정 기본값)만 허용됩니다.',
    );
  }

  // 2) DB·네트워크 초기화 이전 금지 환경변수(빈 문자열 "" 포함) 및 infisical-auth.json 존재 차단
  const forbiddenKeys = collectForbiddenDemoEnvKeys(env);
  if (forbiddenKeys.length > 0) {
    throw new ContainerBootstrapError(
      'DEMO_MODE_SECRET_FORBIDDEN',
      `1단계 DEMO 컨테이너에서는 시크릿·외부 연동 환경변수(${forbiddenKeys.join(', ')})를 설정할 수 없습니다.`,
    );
  }
  if (env !== process.env) {
    const processForbiddenKeys = collectForbiddenDemoEnvKeys(process.env);
    if (processForbiddenKeys.length > 0) {
      throw new ContainerBootstrapError(
        'DEMO_MODE_SECRET_FORBIDDEN',
        `1단계 DEMO 컨테이너 실행 프로세스(process.env)에 금지된 환경변수(${processForbiddenKeys.join(', ')})가 남아 있습니다.`,
      );
    }
  }
  assertNoInfisicalAuthFilesPresent(env, options.containerRootForTest === undefined);

  // 3) 실행 프로세스 UID/GID(기본 1000:1000) 검증
  const expectedUid =
    options.expectedUid !== undefined
      ? options.expectedUid
      : process.platform !== 'win32'
        ? DEFAULT_CONTAINER_UID
        : null;
  const expectedGid =
    options.expectedGid !== undefined
      ? options.expectedGid
      : process.platform !== 'win32'
        ? DEFAULT_CONTAINER_GID
        : null;

  if (expectedUid !== null && typeof process.getuid === 'function') {
    const actualUid = process.getuid();
    if (actualUid !== expectedUid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 프로세스 UID(${actualUid})가 허용된 비루트 UID(${expectedUid})와 일치하지 않습니다.`,
      );
    }
  }
  if (expectedGid !== null && typeof process.getgid === 'function') {
    const actualGid = process.getgid();
    if (actualGid !== expectedGid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 프로세스 GID(${actualGid})가 허용된 비루트 GID(${expectedGid})와 일치하지 않습니다.`,
      );
    }
  }

  // 4) 컨테이너 커널 마커 검증
  const containerProbe = options.isContainerRuntime ?? (() => isContainerRuntime());
  let insideContainer = false;
  try {
    insideContainer = containerProbe() === true;
  } catch {
    insideContainer = false;
  }
  if (!insideContainer) {
    throw new ContainerBootstrapError(
      'CONTAINER_RUNTIME_REQUIRED',
      '컨테이너 전용 런처(start-container.ts)는 검증된 컨테이너 런타임 내부에서만 실행할 수 있습니다.',
    );
  }

  // 5) 고정 컨테이너 경로 불변식 및 임의 경로 오버라이드 차단
  const fixedPaths =
    options.containerRootForTest !== undefined
      ? resolveFixedContainerPaths(options.containerRootForTest)
      : FIXED_CONTAINER_PATHS;

  const forbiddenPathAliasKeys = [
    'STOCK_DB',
    'DATA_DIR',
    'BACKUP_DIR',
    'GON_STOCK_ACCOUNT_LEASE_DIR',
  ] as const;
  const presentAliasOverrides = forbiddenPathAliasKeys.filter((k) => env[k] !== undefined);
  if (presentAliasOverrides.length > 0) {
    throw new ContainerBootstrapError(
      'CONTAINER_PATH_OVERRIDE_FORBIDDEN',
      `컨테이너에서는 고정 저장소 경로를 우회하는 환경변수(${presentAliasOverrides.join(', ')})를 지정할 수 없습니다.`,
    );
  }

  const pinnedEnvPairs: ReadonlyArray<readonly [string, string]> = [
    ['STOCK_DATA_DIR', fixedPaths.dataDir],
    ['STOCK_BACKUP_DIR', fixedPaths.backupDir],
    ['XDG_STATE_HOME', fixedPaths.stateDir],
    ['STOCK_ACCOUNT_LEASE_DIR', fixedPaths.accountLeaseDir],
    ['GON_AI_ALPHA_DIR', fixedPaths.aiAlphaDir],
    ['GON_ALPHA_WAREHOUSE_DB_PATH', fixedPaths.warehouseDbPath],
  ];
  for (const [envKey, fixedVal] of pinnedEnvPairs) {
    if (env[envKey] !== undefined && env[envKey] !== fixedVal) {
      throw new ContainerBootstrapError(
        'CONTAINER_PATH_OVERRIDE_FORBIDDEN',
        `컨테이너 고정 경로 환경변수(${envKey})는 '${fixedVal}'에서 변경할 수 없습니다.`,
      );
    }
  }

  // 6) 심볼릭 링크 체인 검증 (모든 마운트 루트 및 하위 경로)
  const pathsForSymlinkCheck = [
    fixedPaths.containerRoot,
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
    fixedPaths.warehouseDbPath,
  ];
  for (const targetPath of pathsForSymlinkCheck) {
    try {
      assertNoSymlinkInChain(targetPath);
    } catch {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        '컨테이너 저장소 경로 또는 상위 디렉터리 체인에 심볼릭 링크는 허용되지 않습니다.',
      );
    }
  }

  // 7) 호스트 고정 실원장 보호 경로(FIXED_PROTECTED_LIVE_DIRS) 재사용·중첩 원천 차단
  const protectedLiveDirs = resolveFixedProtectedLiveDirs({
    env,
    includeProtectedBackupDirs: true,
  });
  const storageCandidateDirs = [
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
  ];
  for (const storageDir of storageCandidateDirs) {
    const canonicalDir = resolveCanonicalPhysicalPath(storageDir);
    for (const protectedDir of protectedLiveDirs) {
      if (
        isSameOrInsidePath(canonicalDir, protectedDir) ||
        isSameOrInsidePath(protectedDir, canonicalDir)
      ) {
        throw new ContainerBootstrapError(
          'CONTAINER_LIVE_DB_REUSE_FORBIDDEN',
          '컨테이너 저장소 경로가 호스트 실원장·백업 보호 경로와 겹치거나 재사용될 수 없습니다.',
        );
      }
    }
  }

  // 8) 5대 마운트 디렉터리 존재·비-심볼릭·소유권 검증 및 쓰기 디렉터리 권한(0700) 고정
  const requiredMountDirs: ReadonlyArray<{ path: string; writable: boolean; label: string }> = [
    { path: fixedPaths.dataDir, writable: true, label: 'STOCK_DATA_DIR' },
    { path: fixedPaths.backupDir, writable: true, label: 'STOCK_BACKUP_DIR' },
    { path: fixedPaths.stateDir, writable: true, label: 'XDG_STATE_HOME' },
    { path: fixedPaths.aiAlphaDir, writable: false, label: 'GON_AI_ALPHA_DIR' },
    { path: fixedPaths.warehouseDir, writable: false, label: 'GON_ALPHA_WAREHOUSE_DIR' },
  ];

  for (const entry of requiredMountDirs) {
    const st = lstatSync(entry.path, { throwIfNoEntry: false });
    if (!st) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_DIR_MISSING',
        `컨테이너 필수 바인드 마운트 디렉터리(${entry.label})가 존재하지 않습니다.`,
      );
    }
    if (st.isSymbolicLink()) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        `컨테이너 마운트 디렉터리(${entry.label})에 심볼릭 링크는 허용되지 않습니다.`,
      );
    }
    if (!st.isDirectory()) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_DIR_MISSING',
        `컨테이너 마운트 경로(${entry.label})가 디렉터리가 아닙니다.`,
      );
    }
    if (expectedUid !== null && st.uid !== expectedUid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 디렉터리(${entry.label}) 소유자 UID(${st.uid})가 ${expectedUid}와 일치하지 않습니다.`,
      );
    }
    if (expectedGid !== null && st.gid !== expectedGid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 디렉터리(${entry.label}) 소유 그룹 GID(${st.gid})가 ${expectedGid}와 일치하지 않습니다.`,
      );
    }
    if (process.platform !== 'win32') {
      if ((st.mode & 0o022) !== 0) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_PERMISSION_INVALID',
          `컨테이너 디렉터리(${entry.label})에 그룹/타인 쓰기 권한이 허용되어 있습니다.`,
        );
      }
      if (entry.writable && (st.mode & 0o777) !== 0o700) {
        chmodSync(entry.path, 0o700);
      }
    }
  }

  // stateDir 하위의 account-leases 전용 디렉터리(0700) 준비 및 검증
  if (!existsSync(fixedPaths.accountLeaseDir)) {
    mkdirSync(fixedPaths.accountLeaseDir, { recursive: true, mode: 0o700 });
  }
  try {
    assertNoSymlinkInChain(fixedPaths.accountLeaseDir);
  } catch {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
      '컨테이너 계좌 Lease 디렉터리에 심볼릭 링크는 허용되지 않습니다.',
    );
  }
  const leaseStat = lstatSync(fixedPaths.accountLeaseDir, { throwIfNoEntry: false });
  if (!leaseStat || leaseStat.isSymbolicLink() || !leaseStat.isDirectory()) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_DIR_MISSING',
      '컨테이너 계좌 Lease 디렉터리가 유효하지 않습니다.',
    );
  }
  if (
    (expectedUid !== null && leaseStat.uid !== expectedUid) ||
    (expectedGid !== null && leaseStat.gid !== expectedGid)
  ) {
    throw new ContainerBootstrapError(
      'CONTAINER_UID_GID_INVALID',
      '컨테이너 계좌 Lease 디렉터리 UID/GID가 일치하지 않습니다.',
    );
  }
  if (process.platform !== 'win32' && (leaseStat.mode & 0o777) !== 0o700) {
    chmodSync(fixedPaths.accountLeaseDir, 0o700);
  }

  // 9) 조상/자손 경로 중첩 및 동일 디렉터리 별칭(realpathSync + dev:ino) 차단
  const disjointTopDirs = [
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
  ];
  const resolvedTopRealPaths = disjointTopDirs.map((d) => realpathSync(d));
  for (let i = 0; i < resolvedTopRealPaths.length; i += 1) {
    for (let j = i + 1; j < resolvedTopRealPaths.length; j += 1) {
      const a = resolvedTopRealPaths[i]!;
      const b = resolvedTopRealPaths[j]!;
      if (isSameOrInsidePath(a, b) || isSameOrInsidePath(b, a)) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_OVERLAP_OR_ALIAS',
          '컨테이너 마운트 디렉터리 간 경로 중첩 또는 동일 경로 별칭이 감지되었습니다.',
        );
      }
    }
  }

  const readIdentity =
    options.statIdentityForTest ??
    ((targetPath: string): DirectoryDeviceInode => {
      const st = lstatSync(targetPath, { bigint: true });
      return { dev: st.dev, ino: st.ino };
    });
  const seenInodes = new Map<string, string>();
  for (const dirPath of [
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
  ]) {
    const id = readIdentity(dirPath);
    const key = `${id.dev.toString()}:${id.ino.toString()}`;
    if (seenInodes.has(key)) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_OVERLAP_OR_ALIAS',
        '서로 다른 컨테이너 저장소 마운트가 동일한 디바이스·inode를 가리키고 있습니다.',
      );
    }
    seenInodes.set(key, dirPath);
  }

  // 10) 기존 SQLite 파일·사이드카 비-심볼릭·UID/GID·권한 및 PRAGMA integrity_check 검증
  const workspaceDbPath = join(fixedPaths.dataDir, WORKSPACE_DB_FILENAME);
  const researchDbPath = join(fixedPaths.dataDir, RESEARCH_DB_FILENAME);
  for (const dbSpec of [
    { path: workspaceDbPath, writable: true, label: WORKSPACE_DB_FILENAME },
    { path: researchDbPath, writable: true, label: RESEARCH_DB_FILENAME },
    { path: fixedPaths.warehouseDbPath, writable: false, label: 'alpha-warehouse.sqlite' },
  ]) {
    let mainDbExists = false;
    for (const suffix of SQLITE_SIDECARS) {
      const target = `${dbSpec.path}${suffix}`;
      const st = lstatSync(target, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          `SQLite 파일 또는 사이드카(${dbSpec.label}${suffix})가 일반 파일이 아니거나 심볼릭 링크입니다.`,
        );
      }
      if (
        (expectedUid !== null && st.uid !== expectedUid) ||
        (expectedGid !== null && st.gid !== expectedGid)
      ) {
        throw new ContainerBootstrapError(
          'CONTAINER_UID_GID_INVALID',
          `SQLite 파일(${dbSpec.label}${suffix})의 UID/GID가 컨테이너 실행 사용자와 일치하지 않습니다.`,
        );
      }
      if (dbSpec.writable && process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
        chmodSync(target, 0o600);
      }
      if (suffix === '') {
        mainDbExists = true;
      }
    }
    if (dbSpec.writable && mainDbExists) {
      verifyExistingSqliteIntegrity(dbSpec.path, dbSpec.label);
    }
  }

  // 11) 리스너 설정 선검증 (4중 컨테이너 가드 또는 127.0.0.1 루프백)
  env.NODE_ENV = 'production';
  env.GON_STOCK_CONTAINER_MODE = 'demo';
  for (const [envKey, fixedVal] of pinnedEnvPairs) {
    env[envKey] = fixedVal;
  }

  try {
    resolveRuntimeListenerConfig(env, {
      strictProductionLoopback: true,
      disallowZeroPort: true,
      allowContainerBind: true,
      isContainerRuntime: () => insideContainer,
    });
  } catch (err) {
    throw new ContainerBootstrapError(
      'CONTAINER_LISTENER_CONFIG_INVALID',
      err instanceof Error ? err.message : '컨테이너 리스너 설정이 유효하지 않습니다.',
    );
  }

  return fixedPaths;
}

export interface StartContainerServerOptions extends BootstrapContainerEnvironmentOptions {
  registerProcessSignals?: boolean;
  exitOnSignal?: boolean;
  silent?: boolean;
}

/**
 * 컨테이너 단일 Node 24 PID 내에서 `DEMO` 부트스트랩 검증을 마친 뒤 서버를 기동하고 생성된 SQLite 파일 권한(`0600`)을 확정한다.
 */
export async function startContainerServerInProcess(
  options: StartContainerServerOptions = {},
): Promise<ConfiguredServerHandle> {
  const env = options.env ?? process.env;
  const fixedPaths = bootstrapContainerEnvironment({ ...options, env });
  const containerProbe = options.isContainerRuntime ?? (() => isContainerRuntime());

  const handle = await startConfiguredServer({
    env,
    strictProductionLoopback: true,
    disallowZeroPort: true,
    allowContainerBind: true,
    isContainerRuntime: containerProbe,
    requireExistingPersistentDb: false,
    registerProcessSignals: options.registerProcessSignals,
    exitOnSignal: options.exitOnSignal,
    silent: options.silent,
  });

  if (process.platform !== 'win32') {
    for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]) {
      for (const suffix of SQLITE_SIDECARS) {
        const candidate = join(fixedPaths.dataDir, `${dbName}${suffix}`);
        const st = lstatSync(candidate, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile() && (st.mode & 0o777) !== 0o600) {
          chmodSync(candidate, 0o600);
        }
      }
    }
  }

  return handle;
}

/**
 * 부트스트랩 실패 예외를 비밀값 노출 위험이 없는 고정 형식 로그 문자열로 직렬화한다.
 */
export function formatSafeContainerStartupError(err: unknown): string {
  if (err instanceof ContainerBootstrapError) {
    return `[ContainerStartupBlocked:${err.code}] ${err.message}`;
  }
  return '[ContainerStartupFailed] 컨테이너 서버 기동 중 내부 오류가 발생했습니다.';
}

const isDirectEntry = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return resolve(entryArg) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  try {
    await startContainerServerInProcess();
  } catch (err) {
    console.error(formatSafeContainerStartupError(err));
    process.exitCode = 1;
    process.exit(1);
  }
}
