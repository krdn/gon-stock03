/**
 * 컨테이너 전용 단일 PID 부트스트랩 런처 (`scripts/start-container.ts`).
 *
 * 1단계(`DEMO` Fail-Closed 선배포) 및 R1·R2 감사 전수 해소 불변식:
 * 1. `GON_STOCK_CONTAINER_MODE`: 미지정(`undefined`)일 때만 `'demo'`로 기본화하며, `'demo'` 외 모든 값은 즉시 거부한다.
 * 2. DB·네트워크 초기화 이전에 `KIS_*`, `INFISICAL_*`, `OPENDART_*`, `FRED_*`, `GON_STOCK_ALERT_*`, `STOCK_MORNING_*`
 *    환경변수(빈 문자열 `""` 포함) 또는 기본 경로(`~/.config/gon-stock03/infisical-auth.json`, `XDG_CONFIG_HOME`)의
 *    `infisical-auth.json` 존재 시 값 비출력 `DEMO_MODE_SECRET_FORBIDDEN`으로 즉시 종료한다.
 * 3. 호스트 실원장 오마운트 3중 차단:
 *    - Linux `/proc/self/mountinfo`를 파싱해 5대 필수 마운트(`/app/data/ledger`, `/app/data/ai-alpha:ro`,
 *      `/app/data/warehouse:ro`, `/app/volumes/backups`, `/app/volumes/state`) 각각의 실존 여부와
 *      마운트 소스(`root`)의 실원장·백업 보호 경로 비겹침을 검증한다.
 *    - 최초 빈 `DEMO` 디렉터리 기동 시 `.gon-stock03-demo-ledger.json` 마커(`ledgerId` UUID 포함)와
 *      `workspace.sqlite` 내부 `_gon_demo_ledger_origin(ledger_id, created_at)` 테이블을 동일 `ledgerId`로 봉인한다.
 *    - 재기동 시 0바이트 DB(`DEMO_INVALID_EMPTY_DB_FORBIDDEN`), 메인 DB 없는 고아 사이드카(`DEMO_ORPHAN_SIDECAR_FORBIDDEN`),
 *      무마커 DB(`DEMO_UNMARKED_EXISTING_DB_FORBIDDEN`), 마커-DB 간 `ledgerId` 불일치(`DEMO_LEDGER_ORIGIN_MISMATCH`)를 차단한다.
 * 4. 원본 디렉터리 물리적 무변조 Phase 1:
 *    - SQLite 무결성(`PRAGMA integrity_check`) 및 `ledgerId` 대조는 원본 경로를 직접 열지 않고 `os.tmpdir()` 격리 임시 사본으로만
 *      수행하여 실패 시 원본 디렉터리에 `-shm`/`-wal` 생성이나 `mtime` 변이가 단 1건도 발생하지 않게 한다.
 * 5. `DEMO` 오프라인 다계층 송신 봉쇄:
 *    - 공용 서버 `demoOfflineOnly: true`(외부 연동 라우트 `503` 차단 + 유휴 장전 타이머·기동 보호재개 비활성화) +
 *      `globalThis.fetch`(`redirect: 'error'` 강제), `node:http`, `node:https`, `net.Socket.prototype.connect` 루프백 전용 가드.
 */
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, posix, resolve } from 'node:path';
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
export const DEMO_LEDGER_MARKER_FILENAME = '.gon-stock03-demo-ledger.json' as const;
export const DEMO_LEDGER_MARKER_SCHEMA = 'gon-stock03-demo-ledger/1' as const;
export const DEMO_LEDGER_ORIGIN_TABLE = '_gon_demo_ledger_origin' as const;

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const MAX_DEMO_MARKER_BYTES = 4_096;
const SQLITE_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;
const SQLITE_ONLY_SIDECARS = ['-wal', '-shm', '-journal'] as const;
const UUID_V4_LOWER_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const FORBIDDEN_DEMO_ENV_PREFIXES = [
  'KIS_',
  'INFISICAL_',
  'OPENDART_',
  'FRED_',
  'GON_STOCK_ALERT_',
  'STOCK_MORNING_',
] as const;

const SAFE_ENV_KEY_NAME_RE = /^[A-Z0-9_]{1,80}$/;
const ALLOWED_LOOPBACK_OUTBOUND_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
]);

export const PROTECTED_HOST_LINEAGE_SUFFIXES = [
  '/srv/gon-stock03/data',
  '/srv/gon-stock03/backups',
  '/srv/gon-stock03/paper-forward',
  '/srv/gon-stock03/active',
  '/srv/gon-stock03/previous',
  '/.local/share/gon-stock03/data',
  '/.local/share/gon-stock03/backups',
  '/.local/share/gon-stock03/paper-forward',
  '/.local/state/gon-stock03/backups',
  '/.local/state/gon-stock03/account-leases',
  '/.local/state/gon-stock03/kis-ipc',
  '/llm-projects/gon-stock03/data',
  '/llm-projects/gon-stock03/.local',
] as const;

export interface FixedContainerPaths {
  readonly containerRoot: string;
  readonly dataDir: string;
  readonly demoMarkerPath: string;
  readonly backupDir: string;
  readonly stateDir: string;
  readonly accountLeaseDir: string;
  readonly aiAlphaDir: string;
  readonly warehouseDir: string;
  readonly warehouseDbPath: string;
}

export function resolveFixedContainerPaths(
  containerRoot: string = DEFAULT_CONTAINER_ROOT,
): FixedContainerPaths {
  const root = resolve(containerRoot);
  const dataDir = join(root, 'data', 'ledger');
  const demoMarkerPath = join(dataDir, DEMO_LEDGER_MARKER_FILENAME);
  const backupDir = join(root, 'volumes', 'backups');
  const stateDir = join(root, 'volumes', 'state');
  const accountLeaseDir = join(stateDir, 'account-leases');
  const aiAlphaDir = join(root, 'data', 'ai-alpha');
  const warehouseDir = join(root, 'data', 'warehouse');
  const warehouseDbPath = join(warehouseDir, 'alpha-warehouse.sqlite');
  return Object.freeze({
    containerRoot: root,
    dataDir,
    demoMarkerPath,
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
  | 'CONTAINER_REQUIRED_MOUNT_MISSING'
  | 'LIVE_LEDGER_MOUNT_FORBIDDEN'
  | 'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN'
  | 'DEMO_INVALID_EMPTY_DB_FORBIDDEN'
  | 'DEMO_ORPHAN_SIDECAR_FORBIDDEN'
  | 'DEMO_LEDGER_ORIGIN_MISMATCH'
  | 'CONTAINER_STORAGE_SYMLINK_FORBIDDEN'
  | 'CONTAINER_STORAGE_DIR_MISSING'
  | 'CONTAINER_STORAGE_PERMISSION_INVALID'
  | 'CONTAINER_STORAGE_HARDLINK_FORBIDDEN'
  | 'CONTAINER_STORAGE_OVERLAP_OR_ALIAS'
  | 'CONTAINER_SQLITE_INTEGRITY_FAILED'
  | 'CONTAINER_LISTENER_CONFIG_INVALID'
  | 'DEMO_OUTBOUND_NETWORK_FORBIDDEN';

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

export interface DemoLedgerMarkerV1 {
  readonly schema: typeof DEMO_LEDGER_MARKER_SCHEMA;
  readonly mode: 'demo';
  readonly createdAt: string;
  readonly ledgerId: string;
}

export interface BootstrapContainerEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  expectedUid?: number | null;
  expectedGid?: number | null;
  /** 단위 테스트 전용 프로세스 UID 조회 콜백(미지정 시 `process.getuid()`). 기본 `expectedUid=1000` 불변식은 유지한다. */
  getUid?: () => number;
  /** 단위 테스트 전용 프로세스 GID 조회 콜백(미지정 시 `process.getgid()`). 기본 `expectedGid=1000` 불변식은 유지한다. */
  getGid?: () => number;
  isContainerRuntime?: () => boolean;
  /** 단위 테스트 전용 `/proc/self/mountinfo` 원문 주입 콜백. */
  readMountInfo?: () => string;
  /** 단위 테스트에서 실제 바인드 마운트 없이 로컬 폴더만 검사할 때 명시적으로 `true`를 지정한다(프로덕션은 항상 `false`). */
  allowUnmountedTargetsForTest?: boolean;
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

function unescapeMountInfoToken(token: string): string {
  return token.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 8)),
  );
}

export interface ParsedMountInfoEntry {
  readonly mountRoot: string;
  readonly mountPoint: string;
  readonly mountOptions: readonly string[];
  readonly fsType: string;
  readonly mountSource: string;
}

/**
 * Linux `/proc/self/mountinfo` 텍스트를 파싱해 마운트 엔트리 목록을 반환한다.
 */
export function parseLinuxMountInfo(rawText: string): ParsedMountInfoEntry[] {
  const entries: ParsedMountInfoEntry[] = [];
  const lines = rawText.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(/\s+/);
    const sepIdx = fields.indexOf('-');
    if (fields.length < 7 || sepIdx < 6 || sepIdx + 2 >= fields.length) {
      throw new ContainerBootstrapError(
        'LIVE_LEDGER_MOUNT_FORBIDDEN',
        '컨테이너 /proc/self/mountinfo 형식을 안전하게 파싱할 수 없습니다.',
      );
    }
    const mountRoot = posix.normalize(unescapeMountInfoToken(fields[3]!));
    const mountPoint = posix.normalize(unescapeMountInfoToken(fields[4]!));
    const mountOptions = unescapeMountInfoToken(fields[5]!)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const fsType = unescapeMountInfoToken(fields[sepIdx + 1]!);
    const mountSource = unescapeMountInfoToken(fields[sepIdx + 2]!);
    entries.push({ mountRoot, mountPoint, mountOptions, fsType, mountSource });
  }
  return entries;
}

export function buildProtectedHostMountTargets(env: NodeJS.ProcessEnv): string[] {
  const targets = new Set<string>(
    resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: true }).map((p) =>
      posix.normalize(p),
    ),
  );
  const userPrefixes = ['', '/home/gon', '/gon'];
  const rawHome = env.HOME?.trim();
  if (rawHome && isAbsolute(rawHome)) {
    const normHome = posix.normalize(rawHome).replace(/\/+$/, '');
    if (normHome && normHome !== '/') {
      userPrefixes.push(normHome);
      if (normHome.startsWith('/home/')) {
        userPrefixes.push(normHome.slice('/home'.length));
      }
    }
  }
  for (const prefix of userPrefixes) {
    for (const suffix of PROTECTED_HOST_LINEAGE_SUFFIXES) {
      targets.add(posix.normalize(`${prefix}${suffix}`));
    }
  }
  return [...targets];
}

function isPosixSameOrInside(candidate: string, base: string): boolean {
  const normCand = posix.normalize(candidate).replace(/\/+$/, '') || '/';
  const normBase = posix.normalize(base).replace(/\/+$/, '') || '/';
  if (normBase === '/') return true;
  return normCand === normBase || normCand.startsWith(`${normBase}/`);
}

/**
 * `/proc/self/mountinfo`를 검사해:
 * 1) 5대 필수 컨테이너 타깃(`/app/data/ledger`, `/app/data/ai-alpha:ro`, `/app/data/warehouse:ro`,
 *    `/app/volumes/backups`, `/app/volumes/state`) 각각의 마운트 엔트리 존재 및 RO/RW 속성을 확인하고,
 * 2) 마운트된 호스트 소스가 실원장·백업 보호 경로(상위 또는 하위 포함)와 겹치면 즉시 `LIVE_LEDGER_MOUNT_FORBIDDEN`을 던진다.
 */
export function validateContainerMountInfo(params: {
  fixedPaths: FixedContainerPaths;
  env: NodeJS.ProcessEnv;
  readMountInfo?: () => string;
  requireAllFiveMounts: boolean;
}): void {
  const { fixedPaths, env, requireAllFiveMounts } = params;
  if (process.platform !== 'linux' && !params.readMountInfo && !requireAllFiveMounts) {
    return;
  }

  let rawMountInfo: string;
  try {
    rawMountInfo = params.readMountInfo
      ? params.readMountInfo()
      : readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    if (requireAllFiveMounts || params.readMountInfo) {
      throw new ContainerBootstrapError(
        'LIVE_LEDGER_MOUNT_FORBIDDEN',
        '컨테이너 /proc/self/mountinfo를 읽지 못해 바인드 마운트 안전성을 검증할 수 없습니다.',
      );
    }
    return;
  }

  const entries = parseLinuxMountInfo(rawMountInfo);
  if (entries.length === 0 && (requireAllFiveMounts || params.readMountInfo)) {
    throw new ContainerBootstrapError(
      'LIVE_LEDGER_MOUNT_FORBIDDEN',
      '컨테이너 /proc/self/mountinfo가 비어 있어 바인드 마운트 안전성을 검증할 수 없습니다.',
    );
  }

  const protectedTargets = buildProtectedHostMountTargets(env);
  const containerWatchDirs = [
    fixedPaths.containerRoot,
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
  ].map((p) => posix.normalize(p));

  for (const entry of entries) {
    const touchesContainerTree = containerWatchDirs.some(
      (watchDir) =>
        isPosixSameOrInside(entry.mountPoint, fixedPaths.containerRoot) ||
        (entry.mountPoint !== '/' &&
          entry.fsType !== 'tmpfs' &&
          entry.fsType !== 'overlay' &&
          isPosixSameOrInside(watchDir, entry.mountPoint) &&
          entry.mountRoot !== '/'),
    );
    if (!touchesContainerTree) {
      continue;
    }

    const candidateHostPaths = [entry.mountRoot];
    if (entry.mountSource.startsWith('/') && !entry.mountSource.startsWith('/dev/')) {
      candidateHostPaths.push(posix.normalize(entry.mountSource));
    }

    for (const hostPath of candidateHostPaths) {
      if (hostPath === '/') {
        throw new ContainerBootstrapError(
          'LIVE_LEDGER_MOUNT_FORBIDDEN',
          '컨테이너 저장소 경로에 호스트 파일시스템 루트(/)를 바인드 마운트할 수 없습니다.',
        );
      }
      for (const protectedPath of protectedTargets) {
        if (
          isPosixSameOrInside(hostPath, protectedPath) ||
          isPosixSameOrInside(protectedPath, hostPath)
        ) {
          throw new ContainerBootstrapError(
            'LIVE_LEDGER_MOUNT_FORBIDDEN',
            '컨테이너 저장소 경로에 호스트 실원장·백업 보호 경로(또는 상위/하위 경로)를 마운트할 수 없습니다.',
          );
        }
      }
    }
  }

  if (requireAllFiveMounts) {
    const requiredTargets: ReadonlyArray<{
      target: string;
      readOnly: boolean;
      label: string;
    }> = [
      { target: posix.normalize(fixedPaths.dataDir), readOnly: false, label: 'STOCK_DATA_DIR' },
      { target: posix.normalize(fixedPaths.aiAlphaDir), readOnly: true, label: 'GON_AI_ALPHA_DIR' },
      {
        target: posix.normalize(fixedPaths.warehouseDir),
        readOnly: true,
        label: 'GON_ALPHA_WAREHOUSE_DIR',
      },
      { target: posix.normalize(fixedPaths.backupDir), readOnly: false, label: 'STOCK_BACKUP_DIR' },
      { target: posix.normalize(fixedPaths.stateDir), readOnly: false, label: 'XDG_STATE_HOME' },
    ];

    for (const req of requiredTargets) {
      const matched = entries.findLast((e) => e.mountPoint === req.target);
      if (!matched) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 필수 바인드 마운트 엔트리(${req.label}: ${req.target})가 /proc/self/mountinfo에서 확인되지 않았습니다.`,
        );
      }
      const isRo = matched.mountOptions.includes('ro');
      if (req.readOnly && !isRo) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 읽기 전용 필수 마운트(${req.label}: ${req.target})가 ro로 마운트되지 않았습니다.`,
        );
      }
      if (!req.readOnly && isRo) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 쓰기 필수 마운트(${req.label}: ${req.target})가 읽기 전용(ro)으로 마운트되어 있습니다.`,
        );
      }
    }
  }
}

/**
 * `.gon-stock03-demo-ledger.json` 파싱 객체가 엄격한 v1 스키마(`schema`, `mode==='demo'`, `createdAt`, `ledgerId` UUID)를 만족하는지 검증한다.
 * `start-container.ts`와 `container-preflight.ts`가 동일한 단일 검증 함수를 공유한다.
 */
export function validateDemoLedgerMarkerPayload(raw: unknown): DemoLedgerMarkerV1 | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 4) {
    return null;
  }
  for (const k of keys) {
    if (k !== 'schema' && k !== 'mode' && k !== 'createdAt' && k !== 'ledgerId') {
      return null;
    }
  }
  if (
    obj.schema !== DEMO_LEDGER_MARKER_SCHEMA ||
    obj.mode !== 'demo' ||
    typeof obj.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(obj.createdAt)) ||
    typeof obj.ledgerId !== 'string' ||
    !UUID_V4_LOWER_RE.test(obj.ledgerId)
  ) {
    return null;
  }
  return {
    schema: DEMO_LEDGER_MARKER_SCHEMA,
    mode: 'demo',
    createdAt: obj.createdAt,
    ledgerId: obj.ledgerId,
  };
}

/**
 * `.gon-stock03-demo-ledger.json` 마커 파일을 `O_NOFOLLOW` 읽기 전용으로 검증하고 파싱된 `DemoLedgerMarkerV1`을 반환한다.
 */
export function readVerifiedDemoLedgerMarkerReadOnly(params: {
  markerPath: string;
  expectedUid: number | null;
  expectedGid: number | null;
}): DemoLedgerMarkerV1 {
  const { markerPath, expectedUid, expectedGid } = params;
  const preStat = lstatSync(markerPath, { throwIfNoEntry: false });
  if (!preStat || preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      '기존 SQLite 원장에 유효한 DEMO 전용 원장 마커(.gon-stock03-demo-ledger.json)가 없어 실원장 보호를 위해 기동을 차단했습니다.',
    );
  }
  if (preStat.nlink !== 1) {
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      'DEMO 원장 마커에 다중 하드링크(nlink !== 1)는 허용되지 않습니다.',
    );
  }
  if (
    (expectedUid !== null && preStat.uid !== expectedUid) ||
    (expectedGid !== null && preStat.gid !== expectedGid)
  ) {
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      'DEMO 원장 마커의 UID/GID가 컨테이너 실행 사용자와 일치하지 않습니다.',
    );
  }
  if (process.platform !== 'win32' && (preStat.mode & 0o777) !== 0o600) {
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      'DEMO 원장 마커 권한은 정확히 0600이어야 합니다.',
    );
  }

  let fd: number;
  try {
    fd = openSync(markerPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch {
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      'DEMO 원장 마커를 안전하게 열지 못했습니다.',
    );
  }

  try {
    const fdStat = fstatSync(fd);
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1 ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      fdStat.size <= 0 ||
      fdStat.size > MAX_DEMO_MARKER_BYTES
    ) {
      throw new ContainerBootstrapError(
        'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
        'DEMO 원장 마커 파일 메타데이터 검증에 실패했습니다.',
      );
    }
    const parsed = validateDemoLedgerMarkerPayload(JSON.parse(readFileSync(fd, 'utf8')));
    if (!parsed) {
      throw new ContainerBootstrapError(
        'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
        'DEMO 원장 마커 스키마(schema/mode/createdAt/ledgerId)가 유효하지 않습니다.',
      );
    }
    return parsed;
  } catch (err) {
    if (err instanceof ContainerBootstrapError) {
      throw err;
    }
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      'DEMO 원장 마커 JSON 파싱에 실패했습니다.',
    );
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

/**
 * 원본 디렉터리를 전혀 건드리지 않고(`-shm`/`-wal` 미생성) `os.tmpdir()` 아래 `0700` 격리 임시 디렉터리에
 * SQLite 메인 파일과 기존 사이드카만 복사해 `PRAGMA integrity_check` 및(지정 시) `_gon_demo_ledger_origin.ledger_id` 일치를 검증한다.
 */
export function verifySqliteIntegrityAndOriginViaTempCopy(params: {
  dbFilePath: string;
  label: string;
  expectedLedgerId?: string;
}): void {
  const { dbFilePath, label, expectedLedgerId } = params;
  const tempDir = mkdtempSync(join(tmpdir(), 'gon-demo-db-verify-'));
  chmodSync(tempDir, 0o700);

  let db: DatabaseSync | null = null;
  try {
    const fileName = basename(dbFilePath);
    const tempDbPath = join(tempDir, fileName);

    for (const suffix of SQLITE_SIDECARS) {
      const src = `${dbFilePath}${suffix}`;
      const st = lstatSync(src, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          `검증 대상 SQLite 파일(${label}${suffix})이 단일 일반 파일이 아닙니다.`,
        );
      }
      copyFileSync(src, `${tempDbPath}${suffix}`);
      chmodSync(`${tempDbPath}${suffix}`, 0o600);
    }

    try {
      db = new DatabaseSync(tempDbPath);
      const integrityRow = db.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: unknown }
        | undefined;
      if (!integrityRow || integrityRow.integrity_check !== 'ok') {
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
    }

    if (expectedLedgerId !== undefined) {
      const hasOriginTable = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(DEMO_LEDGER_ORIGIN_TABLE) as { ok?: unknown } | undefined;
      if (!hasOriginTable) {
        throw new ContainerBootstrapError(
          'DEMO_LEDGER_ORIGIN_MISMATCH',
          '기존 workspace.sqlite 내부에 DEMO 출처 봉인 테이블(_gon_demo_ledger_origin)이 없어 외부 원장 교체로 차단했습니다.',
        );
      }
      let rows: Array<{ ledger_id?: unknown }>;
      try {
        rows = db
          .prepare(`SELECT ledger_id FROM ${DEMO_LEDGER_ORIGIN_TABLE}`)
          .all() as Array<{ ledger_id?: unknown }>;
      } catch {
        throw new ContainerBootstrapError(
          'DEMO_LEDGER_ORIGIN_MISMATCH',
          '기존 workspace.sqlite의 DEMO 출처 테이블을 읽을 수 없어 기동을 차단했습니다.',
        );
      }
      if (rows.length !== 1 || rows[0]?.ledger_id !== expectedLedgerId) {
        throw new ContainerBootstrapError(
          'DEMO_LEDGER_ORIGIN_MISMATCH',
          'DEMO 마커(ledgerId)와 workspace.sqlite 내부 출처 식별자(ledger_id)가 일치하지 않아 기동을 차단했습니다.',
        );
      }
    }
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 최초 빈 `DEMO` 디렉터리에 `workspace.sqlite`(`_gon_demo_ledger_origin`)와 `.gon-stock03-demo-ledger.json`을 동일 `ledgerId`로 봉인 생성한다.
 */
function initializeFreshDemoLedgerWithOrigin(
  workspaceDbPath: string,
  markerPath: string,
): DemoLedgerMarkerV1 {
  const ledgerId = randomUUID().toLowerCase();
  const createdAt = new Date().toISOString();
  const prevUmask = process.platform !== 'win32' ? process.umask(0o077) : null;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(workspaceDbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec(
      `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
        ledger_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );`,
    );
    db.prepare(
      `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
    ).run(ledgerId, createdAt);
    db.close();
    db = null;

    if (process.platform !== 'win32') {
      for (const suffix of SQLITE_SIDECARS) {
        const target = `${workspaceDbPath}${suffix}`;
        if (lstatSync(target, { throwIfNoEntry: false })) {
          chmodSync(target, 0o600);
        }
      }
    }

    const fd = openSync(
      markerPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG,
      0o600,
    );
    try {
      if (process.platform !== 'win32') {
        fchmodSync(fd, 0o600);
      }
      const payload: DemoLedgerMarkerV1 = {
        schema: DEMO_LEDGER_MARKER_SCHEMA,
        mode: 'demo',
        createdAt,
        ledgerId,
      };
      writeFileSync(fd, `${JSON.stringify(payload)}\n`, 'utf8');
      return payload;
    } finally {
      closeSync(fd);
    }
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
    if (prevUmask !== null) {
      process.umask(prevUmask);
    }
  }
}

function normalizeHostCandidate(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    return endBracket >= 0 ? trimmed.slice(0, endBracket + 1) : trimmed;
  }
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    return trimmed.split(':')[0]!;
  }
  return trimmed;
}

function assertLoopbackHttpTarget(
  protocol: string,
  hostCandidates: readonly string[],
  hasSocketOrCustomConn: boolean,
): void {
  if (hasSocketOrCustomConn || protocol !== 'http:' || hostCandidates.length === 0) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 로컬 루프백(127.0.0.1/localhost/::1) HTTP 외의 외부 아웃바운드 연결이 봉쇄되어 있습니다.',
    );
  }
  for (const raw of hostCandidates) {
    const host = normalizeHostCandidate(raw);
    if (!ALLOWED_LOOPBACK_OUTBOUND_HOSTS.has(host)) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 로컬 루프백(127.0.0.1/localhost/::1) 이외의 외부 호스트 송신이 봉쇄되어 있습니다.',
      );
    }
  }
}

function validateNodeHttpRequestArgs(defaultProtocol: 'http:' | 'https:', args: unknown[]): void {
  if (defaultProtocol !== 'http:') {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 외부 HTTPS 아웃바운드 연결이 봉쇄되어 있습니다.',
    );
  }
  const first = args[0];
  const second = args[1];
  const hosts: string[] = [];
  let protocol: string = defaultProtocol;
  let hasSocketOrCustomConn = false;

  const inspectOptionsObj = (opt: Record<string, unknown>) => {
    if (opt.socketPath !== undefined || opt.createConnection !== undefined) {
      hasSocketOrCustomConn = true;
    }
    if (typeof opt.protocol === 'string' && opt.protocol.length > 0) {
      protocol = opt.protocol;
    }
    if (typeof opt.hostname === 'string' && opt.hostname.length > 0) {
      hosts.push(opt.hostname);
    }
    if (typeof opt.host === 'string' && opt.host.length > 0) {
      hosts.push(opt.host);
    }
  };

  if (typeof first === 'string' || first instanceof URL) {
    let parsed: URL;
    try {
      parsed = first instanceof URL ? first : new URL(first);
    } catch {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 아웃바운드 요청 URL입니다.',
      );
    }
    protocol = parsed.protocol;
    hosts.push(parsed.hostname);
    if (second && typeof second === 'object' && !(second instanceof URL)) {
      inspectOptionsObj(second as Record<string, unknown>);
    }
  } else if (first && typeof first === 'object') {
    inspectOptionsObj(first as Record<string, unknown>);
    if (hosts.length === 0) {
      hosts.push('localhost');
    }
  } else {
    hasSocketOrCustomConn = true;
  }

  assertLoopbackHttpTarget(protocol, hosts, hasSocketOrCustomConn);
}

/**
 * 저수준 `net.Socket.prototype.connect` 인자(정규화 `[options, cb]` 튜플, `options`, `(port, host)`, IPC 경로)를 검증해
 * 로컬 루프백(`127.0.0.1`/`localhost`/`::1`) TCP 이외의 모든 소켓 연결(외부 TCP/TLS/WS 및 Unix 도메인 소켓)을 차단한다.
 */
function validateNetSocketConnectArgs(rawArgs: unknown[]): void {
  const args = Array.isArray(rawArgs[0]) ? (rawArgs[0] as unknown[]) : rawArgs;
  const first = args[0];
  const second = args[1];

  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    const port = Number(first);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 소켓 포트입니다.',
      );
    }
    const rawHost = typeof second === 'string' && second.length > 0 ? second : 'localhost';
    if (!ALLOWED_LOOPBACK_OUTBOUND_HOSTS.has(normalizeHostCandidate(rawHost))) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 비-루프백 TCP 소켓 연결이 봉쇄되어 있습니다.',
      );
    }
    return;
  }

  if (typeof first === 'string') {
    // Unix domain socket / IPC pipe 경로 차단 (예: /var/run/docker.sock)
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 로컬 IPC/Unix 도메인 소켓 아웃바운드 연결이 봉쇄되어 있습니다.',
    );
  }

  if (first && typeof first === 'object') {
    const opt = first as Record<string, unknown>;
    if (opt.fd !== undefined) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 원시 소켓 FD 연결이 봉쇄되어 있습니다.',
      );
    }
    if ((opt.port === undefined || opt.port === null) && typeof opt.path === 'string') {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 Unix 도메인 소켓 연결이 봉쇄되어 있습니다.',
      );
    }
    const port = Number(opt.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 TCP 소켓 포트입니다.',
      );
    }

    const hostCandidates: string[] = [];
    if (typeof opt.host === 'string' && opt.host.length > 0) {
      hostCandidates.push(opt.host);
    }
    if (typeof opt.hostname === 'string' && opt.hostname.length > 0) {
      hostCandidates.push(opt.hostname);
    }
    if (typeof opt.servername === 'string' && opt.servername.length > 0) {
      hostCandidates.push(opt.servername);
    }
    if (hostCandidates.length === 0) {
      hostCandidates.push('localhost');
    }

    for (const raw of hostCandidates) {
      if (!ALLOWED_LOOPBACK_OUTBOUND_HOSTS.has(normalizeHostCandidate(raw))) {
        throw new ContainerBootstrapError(
          'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          '1단계 DEMO 컨테이너에서는 비-루프백 소켓 호스트 연결이 봉쇄되어 있습니다.',
        );
      }
    }
    return;
  }

  throw new ContainerBootstrapError(
    'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
    '알 수 없는 소켓 연결 형식이 봉쇄되었습니다.',
  );
}

export interface DemoOutboundNetworkGuardHandle {
  readonly uninstall: () => void;
}

/**
 * 프로세스 전역 `globalThis.fetch`(`redirect: 'error'` 강제), `node:http`, `node:https`,
 * 그리고 저수준 `net.Socket.prototype.connect`에 루프백 전용 아웃바운드 가드를 설치하고 해제 핸들을 반환한다.
 */
export function installDemoLoopbackOnlyNetworkGuard(): DemoOutboundNetworkGuardHandle {
  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  const origSocketConnect = net.Socket.prototype.connect;

  const guardedFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 fetch URL입니다.',
      );
    }
    assertLoopbackHttpTarget(parsed.protocol, [parsed.hostname], false);

    // 30x 외부 리다이렉트 우회를 원천 차단하기 위해 호출자 옵션과 무관하게 redirect: 'error'를 강제한다.
    const safeInit: RequestInit = { ...init, redirect: 'error' };
    if (typeof Request !== 'undefined' && input instanceof Request) {
      return await origFetch(new Request(input, safeInit));
    }
    return await origFetch(input, safeInit);
  }) as typeof fetch;

  const guardedHttpRequest = ((...args: unknown[]) => {
    validateNodeHttpRequestArgs('http:', args);
    return Reflect.apply(origHttpRequest, http, args);
  }) as typeof http.request;

  const guardedHttpGet = ((...args: unknown[]) => {
    validateNodeHttpRequestArgs('http:', args);
    return Reflect.apply(origHttpGet, http, args);
  }) as typeof http.get;

  const guardedHttpsRequest = ((...args: unknown[]) => {
    validateNodeHttpRequestArgs('https:', args);
    return Reflect.apply(origHttpsRequest, https, args);
  }) as typeof https.request;

  const guardedHttpsGet = ((...args: unknown[]) => {
    validateNodeHttpRequestArgs('https:', args);
    return Reflect.apply(origHttpsGet, https, args);
  }) as typeof https.get;

  const guardedSocketConnect = function (this: net.Socket, ...args: unknown[]) {
    validateNetSocketConnectArgs(args);
    return Reflect.apply(origSocketConnect, this, args) as net.Socket;
  } as typeof net.Socket.prototype.connect;

  globalThis.fetch = guardedFetch;
  http.request = guardedHttpRequest;
  http.get = guardedHttpGet;
  https.request = guardedHttpsRequest;
  https.get = guardedHttpsGet;
  net.Socket.prototype.connect = guardedSocketConnect;
  syncBuiltinESMExports();

  let uninstalled = false;
  return {
    uninstall: () => {
      if (uninstalled) return;
      uninstalled = true;
      if (globalThis.fetch === guardedFetch) globalThis.fetch = origFetch;
      if (http.request === guardedHttpRequest) http.request = origHttpRequest;
      if (http.get === guardedHttpGet) http.get = origHttpGet;
      if (https.request === guardedHttpsRequest) https.request = origHttpsRequest;
      if (https.get === guardedHttpsGet) https.get = origHttpsGet;
      if (net.Socket.prototype.connect === guardedSocketConnect) {
        net.Socket.prototype.connect = origSocketConnect;
      }
      syncBuiltinESMExports();
    },
  };
}

/**
 * 컨테이너 실행 환경·모드·시크릿 부재·고정 저장소 경로·UID/GID·`mountinfo`(5대 마운트 포함)·`DEMO` 마커/출처·SQLite 사본 무결성을
 * 엄격한 2단계(Phase 1: 100% 읽기 전용 검증 → Phase 2: 전수 통과 후 초기화)로 부트스트랩한다.
 */
export function bootstrapContainerEnvironment(
  options: BootstrapContainerEnvironmentOptions = {},
): FixedContainerPaths {
  const env = options.env ?? process.env;

  // =========================================================================
  // PHASE 1: 100% 읽기 전용 검증 (원본 디렉터리에 어떠한 mkdir / chmod / 파일 생성 / DB 직접 열기도 금지!)
  // =========================================================================

  // 1) GON_STOCK_CONTAINER_MODE 엄격 검증
  const rawMode = env.GON_STOCK_CONTAINER_MODE;
  if (rawMode !== undefined && rawMode !== 'demo') {
    throw new ContainerBootstrapError(
      'CONTAINER_MODE_FORBIDDEN',
      '1단계 컨테이너 기동은 GON_STOCK_CONTAINER_MODE=demo(또는 미지정 기본값)만 허용됩니다.',
    );
  }

  // 2) 금지 환경변수(빈 문자열 "" 포함) 및 infisical-auth.json 존재 차단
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

  // 3) 실행 프로세스 UID/GID(기본 1000:1000 불변) 검증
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

  const getuidFn = process.getuid;
  const readActualUid =
    options.getUid ??
    (typeof getuidFn === 'function' ? () => getuidFn.call(process) : undefined);
  const getgidFn = process.getgid;
  const readActualGid =
    options.getGid ??
    (typeof getgidFn === 'function' ? () => getgidFn.call(process) : undefined);

  if (expectedUid !== null && readActualUid !== undefined) {
    const actualUid = readActualUid();
    if (actualUid !== expectedUid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 프로세스 UID(${actualUid})가 허용된 비루트 UID(${expectedUid})와 일치하지 않습니다.`,
      );
    }
  }
  if (expectedGid !== null && readActualGid !== undefined) {
    const actualGid = readActualGid();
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

  // 6) 리스너 설정 선검증 (env 무변이 사본)
  try {
    resolveRuntimeListenerConfig(
      { ...env, NODE_ENV: 'production' },
      {
        strictProductionLoopback: true,
        disallowZeroPort: true,
        allowContainerBind: true,
        isContainerRuntime: () => insideContainer,
      },
    );
  } catch (err) {
    throw new ContainerBootstrapError(
      'CONTAINER_LISTENER_CONFIG_INVALID',
      err instanceof Error ? err.message : '컨테이너 리스너 설정이 유효하지 않습니다.',
    );
  }

  // 7) 심볼릭 링크 체인 검증
  for (const targetPath of [
    fixedPaths.containerRoot,
    fixedPaths.dataDir,
    fixedPaths.demoMarkerPath,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
    fixedPaths.warehouseDbPath,
  ]) {
    try {
      assertNoSymlinkInChain(targetPath);
    } catch {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        '컨테이너 저장소 경로 또는 상위 디렉터리 체인에 심볼릭 링크는 허용되지 않습니다.',
      );
    }
  }

  // 8) /proc/self/mountinfo 기반 5대 필수 마운트 확인 및 호스트 실원장 바인드 소스 차단
  const requireAllFiveMounts = options.allowUnmountedTargetsForTest !== true;
  validateContainerMountInfo({
    fixedPaths,
    env,
    readMountInfo: options.readMountInfo,
    requireAllFiveMounts,
  });

  // 9) 호스트 고정 실원장 보호 경로(FIXED_PROTECTED_LIVE_DIRS) 직접 경로 중첩 차단
  const protectedLiveDirs = resolveFixedProtectedLiveDirs({
    env,
    includeProtectedBackupDirs: true,
  });
  for (const storageDir of [
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
  ]) {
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

  // 10) 5대 마운트 디렉터리(및 기존 account-leases) 읽기 전용 검사 — 자동 chmod / mkdir 절대 금지!
  const inspectDirReadOnly = (dirPath: string, label: string, mustExist: boolean): boolean => {
    const st = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!st) {
      if (mustExist) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_DIR_MISSING',
          `컨테이너 필수 바인드 마운트 디렉터리(${label})가 존재하지 않습니다.`,
        );
      }
      return false;
    }
    if (st.isSymbolicLink()) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        `컨테이너 디렉터리(${label})에 심볼릭 링크는 허용되지 않습니다.`,
      );
    }
    if (!st.isDirectory()) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_DIR_MISSING',
        `컨테이너 마운트 경로(${label})가 디렉터리가 아닙니다.`,
      );
    }
    if (expectedUid !== null && st.uid !== expectedUid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 디렉터리(${label}) 소유자 UID(${st.uid})가 ${expectedUid}와 일치하지 않습니다.`,
      );
    }
    if (expectedGid !== null && st.gid !== expectedGid) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        `컨테이너 디렉터리(${label}) 소유 그룹 GID(${st.gid})가 ${expectedGid}와 일치하지 않습니다.`,
      );
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_PERMISSION_INVALID',
        `컨테이너 디렉터리(${label})에 그룹 또는 타인 접근 권한(0${(st.mode & 0o777).toString(8)})이 허용되어 있습니다(0700 필수).`,
      );
    }
    return true;
  };

  for (const entry of [
    { path: fixedPaths.dataDir, label: 'STOCK_DATA_DIR' },
    { path: fixedPaths.backupDir, label: 'STOCK_BACKUP_DIR' },
    { path: fixedPaths.stateDir, label: 'XDG_STATE_HOME' },
    { path: fixedPaths.aiAlphaDir, label: 'GON_AI_ALPHA_DIR' },
    { path: fixedPaths.warehouseDir, label: 'GON_ALPHA_WAREHOUSE_DIR' },
  ]) {
    inspectDirReadOnly(entry.path, entry.label, true);
  }
  const accountLeaseAlreadyExists = inspectDirReadOnly(
    fixedPaths.accountLeaseDir,
    'STOCK_ACCOUNT_LEASE_DIR',
    false,
  );

  // 11) 조상/자손 경로 중첩 및 동일 디렉터리 별칭(realpathSync + dev:ino) 읽기 전용 검증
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
    ...disjointTopDirs,
    ...(accountLeaseAlreadyExists ? [fixedPaths.accountLeaseDir] : []),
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

  // 12) 기존 SQLite 파일·사이드카 비-심볼릭·nlink===1·0600·0바이트·고아 사이드카·DEMO 마커·임시 사본 무결성/ledgerId 대조
  const workspaceDbPath = join(fixedPaths.dataDir, WORKSPACE_DB_FILENAME);
  const researchDbPath = join(fixedPaths.dataDir, RESEARCH_DB_FILENAME);

  const inspectDbFamilyReadOnly = (
    basePath: string,
    label: string,
    writable: boolean,
  ): { mainStat: ReturnType<typeof lstatSync> | undefined; sidecarCount: number } => {
    let mainStat: ReturnType<typeof lstatSync> | undefined;
    let sidecarCount = 0;

    for (const suffix of SQLITE_SIDECARS) {
      const target = `${basePath}${suffix}`;
      const st = lstatSync(target, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          `SQLite 파일 또는 사이드카(${label}${suffix})가 일반 파일이 아니거나 심볼릭 링크입니다.`,
        );
      }
      if (st.nlink !== 1) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
          `SQLite 파일 또는 사이드카(${label}${suffix})에 다중 하드링크(nlink=${st.nlink})는 허용되지 않습니다.`,
        );
      }
      if (
        (expectedUid !== null && st.uid !== expectedUid) ||
        (expectedGid !== null && st.gid !== expectedGid)
      ) {
        throw new ContainerBootstrapError(
          'CONTAINER_UID_GID_INVALID',
          `SQLite 파일(${label}${suffix})의 UID/GID가 컨테이너 실행 사용자와 일치하지 않습니다.`,
        );
      }
      if (process.platform !== 'win32') {
        if (writable && (st.mode & 0o777) !== 0o600) {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_PERMISSION_INVALID',
            `컨테이너 SQLite 파일(${label}${suffix}) 권한은 정확히 0600이어야 합니다(현재 0${(st.mode & 0o777).toString(8)}).`,
          );
        }
        if (!writable && (st.mode & 0o077) !== 0) {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_PERMISSION_INVALID',
            `읽기 전용 SQLite 파일(${label}${suffix})에 그룹/타인 권한이 허용되어 있습니다.`,
          );
        }
      }
      if (suffix === '') {
        mainStat = st;
      } else if ((SQLITE_ONLY_SIDECARS as readonly string[]).includes(suffix)) {
        sidecarCount += 1;
      }
    }
    return { mainStat, sidecarCount };
  };

  const wsFamily = inspectDbFamilyReadOnly(workspaceDbPath, WORKSPACE_DB_FILENAME, true);
  const resFamily = inspectDbFamilyReadOnly(researchDbPath, RESEARCH_DB_FILENAME, true);
  inspectDbFamilyReadOnly(fixedPaths.warehouseDbPath, 'alpha-warehouse.sqlite', false);

  // 메인 DB 없이 -wal/-shm/-journal 사이드카만 단독 존재하면 즉시 차단
  if (
    (!wsFamily.mainStat && wsFamily.sidecarCount > 0) ||
    (!resFamily.mainStat && resFamily.sidecarCount > 0)
  ) {
    throw new ContainerBootstrapError(
      'DEMO_ORPHAN_SIDECAR_FORBIDDEN',
      '메인 SQLite 원장 없이 -wal/-shm/-journal 사이드카만 단독으로 존재하여 기동을 차단했습니다.',
    );
  }

  // 0바이트 빈 SQLite 파일 즉시 차단
  if (
    (wsFamily.mainStat && wsFamily.mainStat.size <= 0) ||
    (resFamily.mainStat && resFamily.mainStat.size <= 0)
  ) {
    throw new ContainerBootstrapError(
      'DEMO_INVALID_EMPTY_DB_FORBIDDEN',
      '0바이트 빈 SQLite 파일이 감지되어 기동을 차단했습니다.',
    );
  }

  const existingMarkerStat = lstatSync(fixedPaths.demoMarkerPath, { throwIfNoEntry: false });
  if ((wsFamily.mainStat || resFamily.mainStat) && !existingMarkerStat) {
    throw new ContainerBootstrapError(
      'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
      '기존 SQLite 원장에 유효한 DEMO 전용 원장 마커(.gon-stock03-demo-ledger.json)가 없어 실원장 보호를 위해 기동을 차단했습니다.',
    );
  }

  if (existingMarkerStat) {
    const verifiedMarker = readVerifiedDemoLedgerMarkerReadOnly({
      markerPath: fixedPaths.demoMarkerPath,
      expectedUid,
      expectedGid,
    });
    if (!wsFamily.mainStat) {
      throw new ContainerBootstrapError(
        'DEMO_INVALID_EMPTY_DB_FORBIDDEN',
        'DEMO 원장 마커만 존재하고 workspace.sqlite 원장이 누락되어 비정상 상태로 기동을 차단했습니다.',
      );
    }

    // 원본 디렉터리를 열지 않고 os.tmpdir() 임시 사본에서만 무결성 + ledgerId 출처 일치 검증!
    verifySqliteIntegrityAndOriginViaTempCopy({
      dbFilePath: workspaceDbPath,
      label: WORKSPACE_DB_FILENAME,
      expectedLedgerId: verifiedMarker.ledgerId,
    });

    if (resFamily.mainStat) {
      verifySqliteIntegrityAndOriginViaTempCopy({
        dbFilePath: researchDbPath,
        label: RESEARCH_DB_FILENAME,
      });
    }
  }

  // =========================================================================
  // PHASE 2: 모든 읽기 전용 검증 통과 후 초기화(하위 디렉터리 생성 · 최초 DEMO 원장/마커 봉인 · 환경 고정)
  // =========================================================================

  if (!accountLeaseAlreadyExists) {
    mkdirSync(fixedPaths.accountLeaseDir, { mode: 0o700 });
    const createdLeaseStat = lstatSync(fixedPaths.accountLeaseDir, { throwIfNoEntry: false });
    if (!createdLeaseStat || createdLeaseStat.isSymbolicLink() || !createdLeaseStat.isDirectory()) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_DIR_MISSING',
        '컨테이너 계좌 Lease 디렉터리를 안전하게 생성하지 못했습니다.',
      );
    }
    const leaseId = readIdentity(fixedPaths.accountLeaseDir);
    const leaseKey = `${leaseId.dev.toString()}:${leaseId.ino.toString()}`;
    if (seenInodes.has(leaseKey)) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_OVERLAP_OR_ALIAS',
        '생성된 계좌 Lease 디렉터리 inode가 기존 마운트와 중복됩니다.',
      );
    }
  }

  if (!existingMarkerStat && !wsFamily.mainStat) {
    initializeFreshDemoLedgerWithOrigin(workspaceDbPath, fixedPaths.demoMarkerPath);
  }

  env.NODE_ENV = 'production';
  env.GON_STOCK_CONTAINER_MODE = 'demo';
  for (const [envKey, fixedVal] of pinnedEnvPairs) {
    env[envKey] = fixedVal;
  }

  return fixedPaths;
}

export interface StartContainerServerOptions extends BootstrapContainerEnvironmentOptions {
  registerProcessSignals?: boolean;
  exitOnSignal?: boolean;
  silent?: boolean;
  /** `false`로 지정하면 `stop()` 이후에도 프로세스 아웃바운드 가드를 유지한다(기본 `true`: 테스트 격리용 종료 시 복원). */
  restoreNetworkGuardOnStop?: boolean;
}

export interface ContainerServerHandle extends ConfiguredServerHandle {
  readonly uninstallOutboundGuard: () => void;
}

/**
 * 컨테이너 단일 Node 24 PID 내에서 `DEMO` 부트스트랩 검증 및 프로세스 저수준 소켓 봉쇄를 적용한 뒤 서버를 기동한다.
 */
export async function startContainerServerInProcess(
  options: StartContainerServerOptions = {},
): Promise<ContainerServerHandle> {
  const env = options.env ?? process.env;
  const fixedPaths = bootstrapContainerEnvironment({ ...options, env });
  const containerProbe = options.isContainerRuntime ?? (() => isContainerRuntime());

  const preExistingFiles = new Set<string>();
  for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]) {
    for (const suffix of SQLITE_SIDECARS) {
      const candidate = join(fixedPaths.dataDir, `${dbName}${suffix}`);
      if (lstatSync(candidate, { throwIfNoEntry: false })) {
        preExistingFiles.add(candidate);
      }
    }
  }

  const outboundGuard = installDemoLoopbackOnlyNetworkGuard();
  const prevUmask = process.platform !== 'win32' ? process.umask(0o077) : null;
  let handle: ConfiguredServerHandle;
  try {
    handle = await startConfiguredServer({
      env,
      strictProductionLoopback: true,
      disallowZeroPort: true,
      allowContainerBind: true,
      isContainerRuntime: containerProbe,
      demoOfflineOnly: true,
      requireExistingPersistentDb: false,
      registerProcessSignals: options.registerProcessSignals,
      exitOnSignal: options.exitOnSignal,
      silent: options.silent,
    });
  } catch (err) {
    if (prevUmask !== null) {
      process.umask(prevUmask);
    }
    outboundGuard.uninstall();
    throw err;
  }

  if (process.platform !== 'win32') {
    for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]) {
      for (const suffix of SQLITE_SIDECARS) {
        const candidate = join(fixedPaths.dataDir, `${dbName}${suffix}`);
        if (preExistingFiles.has(candidate)) continue;
        const st = lstatSync(candidate, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink() && st.isFile() && (st.mode & 0o777) !== 0o600) {
          chmodSync(candidate, 0o600);
        }
      }
    }
  }

  const restoreOnStop = options.restoreNetworkGuardOnStop !== false;
  const rawStop = handle.stop;
  const wrappedStop: ConfiguredServerHandle['stop'] = async () => {
    try {
      return await rawStop();
    } finally {
      if (restoreOnStop) {
        if (prevUmask !== null) {
          process.umask(prevUmask);
        }
        outboundGuard.uninstall();
      }
    }
  };

  return {
    ...handle,
    stop: wrappedStop,
    uninstallOutboundGuard: outboundGuard.uninstall,
  };
}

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
    await startContainerServerInProcess({ restoreNetworkGuardOnStop: false });
  } catch (err) {
    console.error(formatSafeContainerStartupError(err));
    process.exitCode = 1;
    process.exit(1);
  }
}
