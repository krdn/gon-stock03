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
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net, { type AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assertNoSymlinkInChain,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import { startConfiguredServer, type ConfiguredServerHandle } from '../server/index.ts';
import { redactSensitive } from '../server/redact.ts';
import { isContainerRuntime, resolveRuntimeListenerConfig } from '../server/runtime-listeners.ts';
import type { MachineAuthConfig } from './infisical-dev.ts';
import {
  DOCKER_EMBEDDED_DNS_IP,
  DOCKER_EMBEDDED_DNS_PORT,
  findForbiddenProxyEnvKeys,
  FORBIDDEN_KIS_LIVE_REST_HOST,
  FORBIDDEN_KIS_LIVE_WS_PORT,
  installLivePaperOutboundGuard,
  isGloballyRoutablePublicIp,
  KIS_VTS_REST_HOST,
  KIS_VTS_REST_PORT,
  KIS_VTS_WS_HOST,
  KIS_VTS_WS_PORT,
  LIVE_PAPER_OFFICIAL_HTTPS_443_HOSTS,
  parseValidatedExternalHttpsOriginTuple,
  type AllowedOutboundTuple,
  type InstallLivePaperOutboundGuardOptions,
  type LivePaperDnsLookupFn,
  type LivePaperOutboundGuardHandle,
} from './live-paper-outbound-guard.ts';
import {
  deleteAllInfisicalEnvInPlace,
  injectVerifiedKisSecretsInProcess,
  ProdBootstrapError,
  readStrictProductionMachineAuthFile,
} from './start-prod.ts';

export {
  DOCKER_EMBEDDED_DNS_IP,
  DOCKER_EMBEDDED_DNS_PORT,
  findForbiddenProxyEnvKeys,
  FORBIDDEN_KIS_LIVE_REST_HOST,
  FORBIDDEN_KIS_LIVE_WS_PORT,
  installLivePaperOutboundGuard,
  isGloballyRoutablePublicIp,
  KIS_VTS_REST_HOST,
  KIS_VTS_REST_PORT,
  KIS_VTS_WS_HOST,
  KIS_VTS_WS_PORT,
  LIVE_PAPER_OFFICIAL_HTTPS_443_HOSTS,
  parseValidatedExternalHttpsOriginTuple,
  type AllowedOutboundTuple,
  type InstallLivePaperOutboundGuardOptions,
  type LivePaperDnsLookupFn,
  type LivePaperOutboundGuardHandle,
};

export const DEFAULT_CONTAINER_ROOT = '/app' as const;
export const DEFAULT_CONTAINER_UID = 1000 as const;
export const DEFAULT_CONTAINER_GID = 1000 as const;
export const DEMO_LEDGER_MARKER_FILENAME = '.gon-stock03-demo-ledger.json' as const;
export const DEMO_LEDGER_MARKER_SCHEMA = 'gon-stock03-demo-ledger/1' as const;
export const DEMO_LEDGER_ORIGIN_TABLE = '_gon_demo_ledger_origin' as const;
export const LIVE_PAPER_INFISICAL_AUTH_FILENAME = 'infisical-auth.json' as const;
export const LIVE_PAPER_ALERT_WEBHOOK_ENV_FILENAME = 'alert-webhook.env' as const;
export const LIVE_PAPER_BOOT_MARKER_FILENAME = '.gon-stock03-live-paper-boot.json' as const;
export const LIVE_PAPER_BOOT_MARKER_SCHEMA = 'gon-stock03-live-paper-boot/2' as const;
export const LIVE_PAPER_LEDGER_IDENTITY_TABLE = '_gon_live_paper_ledger_identity' as const;
export const ALLOWED_ALERT_WEBHOOK_ENV_KEYS = [
  'GON_STOCK_ALERT_WEBHOOK_URL',
  'GON_STOCK_ALERT_WEBHOOK_FORMAT',
] as const;
const MAX_ALERT_WEBHOOK_ENV_BYTES = 8_192;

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
const ALLOWED_STRICT_DNS_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
  '::1',
]);
const TEMP_COPY_CHUNK_BYTES = 64 * 1024;
export const CONTAINER_BOOTSTRAP_LOCK_FILENAME = 'container-bootstrap.lock.sqlite' as const;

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

export type ContainerRuntimeMode = 'demo' | 'live_paper';

export interface FixedContainerPaths {
  readonly containerRoot: string;
  readonly dataDir: string;
  readonly demoMarkerPath: string;
  readonly backupDir: string;
  readonly stateDir: string;
  readonly accountLeaseDir: string;
  readonly livePaperBootMarkerPath: string;
  readonly aiAlphaDir: string;
  readonly warehouseDir: string;
  readonly warehouseDbPath: string;
  readonly secretsDir: string;
  readonly infisicalAuthFilePath: string;
  readonly alertWebhookEnvPath: string;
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
  const livePaperBootMarkerPath = join(stateDir, LIVE_PAPER_BOOT_MARKER_FILENAME);
  const aiAlphaDir = join(root, 'data', 'ai-alpha');
  const warehouseDir = join(root, 'data', 'warehouse');
  const warehouseDbPath = join(warehouseDir, 'alpha-warehouse.sqlite');
  const secretsDir = join(root, 'secrets');
  const infisicalAuthFilePath = join(secretsDir, LIVE_PAPER_INFISICAL_AUTH_FILENAME);
  const alertWebhookEnvPath = join(secretsDir, LIVE_PAPER_ALERT_WEBHOOK_ENV_FILENAME);
  return Object.freeze({
    containerRoot: root,
    dataDir,
    demoMarkerPath,
    backupDir,
    stateDir,
    accountLeaseDir,
    livePaperBootMarkerPath,
    aiAlphaDir,
    warehouseDir,
    warehouseDbPath,
    secretsDir,
    infisicalAuthFilePath,
    alertWebhookEnvPath,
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
  | 'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN'
  | 'CONTAINER_BOOTSTRAP_LOCK_HELD'
  | 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR'
  | 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER'
  | 'CONTAINER_SQLITE_INTEGRITY_FAILED'
  | 'CONTAINER_LISTENER_CONFIG_INVALID'
  | 'DEMO_OUTBOUND_NETWORK_FORBIDDEN'
  | 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'
  | 'LIVE_PAPER_PROXY_FORBIDDEN'
  | 'LIVE_PAPER_AUTH_FILE_INVALID'
  | 'LIVE_PAPER_WEBHOOK_ENV_INVALID'
  | 'LIVE_PAPER_INFISICAL_FETCH_FAILED'
  | 'LIVE_PAPER_KIS_CREDENTIALS_INVALID'
  | 'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN'
  | 'LIVE_PAPER_WORKSPACE_DB_MISSING'
  | 'LIVE_PAPER_INVALID_EMPTY_DB_FORBIDDEN'
  | 'LIVE_PAPER_ORPHAN_SIDECAR_FORBIDDEN'
  | 'LIVE_PAPER_OUTBOUND_FORBIDDEN'
  | 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN';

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
  /** 단위 테스트 전용 메인 SQLite 복사 직후 동시 작성자 경합 시뮬레이션 훅. */
  onAfterMainDbCopyForTest?: (dbFilePath: string) => void;
  /** 단위 테스트 전용 Phase 2 커널 배타 락 보유 구간 내부 시뮬레이션 훅. */
  onDuringPhase2UnderLockForTest?: (fixedPaths: FixedContainerPaths) => void;
  /** 단위 테스트 전용 `initializeFreshDemoLedgerWithOrigin` 완료 직후 ~ 사본 검증 직전 시뮬레이션 훅. */
  onAfterFreshDemoInitBeforeVerifyForTest?: (fixedPaths: FixedContainerPaths) => void;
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
  fixedPaths?: FixedContainerPaths,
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
    candidateFiles.add('/app/secrets/infisical-auth.json');
    candidateFiles.add('/app/secrets/alert-webhook.env');
  }
  if (fixedPaths) {
    candidateFiles.add(fixedPaths.infisicalAuthFilePath);
    candidateFiles.add(fixedPaths.alertWebhookEnvPath);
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
        '1단계 DEMO 컨테이너에서는 기본 설정 경로 또는 /app/secrets에 infisical-auth.json/alert-webhook.env 시크릿 파일이 존재할 수 없습니다.',
      );
    }
  }
}

function assertNoDemoSecretsMountPresentEarly(params: {
  fixedPaths: FixedContainerPaths;
  readMountInfo?: () => string;
}): void {
  if (process.platform !== 'linux' && !params.readMountInfo) {
    return;
  }
  let rawMountInfo: string;
  try {
    rawMountInfo = params.readMountInfo
      ? params.readMountInfo()
      : readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return;
  }
  const entries = parseLinuxMountInfo(rawMountInfo);
  const normSecretsTarget = posix.normalize(params.fixedPaths.secretsDir);
  const forbiddenSecretsMount = entries.find((e) =>
    isPosixSameOrInside(e.mountPoint, normSecretsTarget),
  );
  if (forbiddenSecretsMount !== undefined) {
    throw new ContainerBootstrapError(
      'DEMO_MODE_SECRET_FORBIDDEN',
      `1단계 DEMO 컨테이너에서는 시크릿 마운트(${forbiddenSecretsMount.mountPoint})가 감지될 수 없습니다.`,
    );
  }
}

export interface VerifiedAlertWebhookEnvConfig {
  readonly webhookUrl?: string;
  readonly webhookOrigin?: string;
  readonly webhookFormat?: 'auto' | 'slack' | 'discord' | 'json';
}

/**
 * 선택 `/app/secrets/alert-webhook.env`(`0600`, `O_NOFOLLOW`, `nlink === 1`, 소유자 `1000:1000`)를 안전하게 읽어
 * 화이트리스트 2개 키(`GON_STOCK_ALERT_WEBHOOK_URL`, `GON_STOCK_ALERT_WEBHOOK_FORMAT`)만 제한 파싱·검증한다.
 */
export function readOptionalLivePaperAlertWebhookEnvFile(params: {
  filePath: string;
  expectedUid: number | null;
  expectedGid: number | null;
}): VerifiedAlertWebhookEnvConfig | null {
  const { filePath, expectedUid, expectedGid } = params;
  const preStat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!preStat) {
    return null;
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
      '선택 알림 웹훅 설정 파일(alert-webhook.env)에 심볼릭 링크 또는 비일반 파일은 허용되지 않습니다.',
    );
  }
  if (preStat.nlink !== 1) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
      '선택 알림 웹훅 설정 파일(alert-webhook.env)에 다중 하드링크(nlink !== 1)는 허용되지 않습니다.',
    );
  }
  if (
    (expectedUid !== null && preStat.uid !== expectedUid) ||
    (expectedGid !== null && preStat.gid !== expectedGid)
  ) {
    throw new ContainerBootstrapError(
      'CONTAINER_UID_GID_INVALID',
      '선택 알림 웹훅 설정 파일(alert-webhook.env)의 UID/GID가 컨테이너 실행 사용자와 일치하지 않습니다.',
    );
  }
  if (process.platform !== 'win32' && (preStat.mode & 0o777) !== 0o600) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_PERMISSION_INVALID',
      '선택 알림 웹훅 설정 파일(alert-webhook.env) 권한은 정확히 0600이어야 합니다.',
    );
  }

  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        '선택 알림 웹훅 설정 파일 열기 중 심볼릭 링크(ELOOP)가 감지되었습니다.',
      );
    }
    throw new ContainerBootstrapError(
      'LIVE_PAPER_WEBHOOK_ENV_INVALID',
      '선택 알림 웹훅 설정 파일(alert-webhook.env)을 열지 못했습니다.',
    );
  }

  let rawText: string;
  try {
    const fdStat = fstatSync(fd);
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1 ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      fdStat.size > MAX_ALERT_WEBHOOK_ENV_BYTES
    ) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        '선택 알림 웹훅 설정 파일(alert-webhook.env) 메타데이터 또는 크기 검증에 실패했습니다.',
      );
    }
    if (process.platform !== 'win32' && (fdStat.mode & 0o777) !== 0o600) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_PERMISSION_INVALID',
        '선택 알림 웹훅 설정 파일(alert-webhook.env) 권한은 정확히 0600이어야 합니다.',
      );
    }
    if (
      (expectedUid !== null && fdStat.uid !== expectedUid) ||
      (expectedGid !== null && fdStat.gid !== expectedGid)
    ) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        '선택 알림 웹훅 설정 파일(alert-webhook.env) FD 소유권(UID/GID) 검증에 실패했습니다.',
      );
    }
    rawText = readFileSync(fd, 'utf8');
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }

  const allowedSet = new Set<string>(ALLOWED_ALERT_WEBHOOK_ENV_KEYS);
  const seenKeys = new Set<string>();
  const parsedValues = new Map<string, string>();

  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/[\x00-\x1f\x7f]/.test(rawLine)) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        'alert-webhook.env에 제어문자를 포함할 수 없습니다.',
      );
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        'alert-webhook.env에 유효하지 않은 KEY=VALUE 행이 포함되어 있습니다.',
      );
    }
    const key = trimmed.slice(0, eqIdx).trim();
    if (!allowedSet.has(key)) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        `alert-webhook.env에는 허용된 화이트리스트 키(${ALLOWED_ALERT_WEBHOOK_ENV_KEYS.join(', ')}) 외의 키(${sanitizeEnvKeyForLog(key)})를 지정할 수 없습니다.`,
      );
    }
    if (seenKeys.has(key)) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        `alert-webhook.env에 중복된 키(${key})가 선언되어 있습니다.`,
      );
    }
    seenKeys.add(key);

    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim();
    }
    if (val.includes('$(') || val.includes('`') || /\s/.test(val)) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        `alert-webhook.env의 ${key} 값에 공백 또는 셸 치환 구문을 포함할 수 없습니다.`,
      );
    }
    parsedValues.set(key, val);
  }

  let webhookUrl: string | undefined;
  let webhookOrigin: string | undefined;
  const rawUrl = parsedValues.get('GON_STOCK_ALERT_WEBHOOK_URL');
  if (rawUrl !== undefined && rawUrl.length > 0) {
    const tuple = parseValidatedExternalHttpsOriginTuple(
      rawUrl,
      'GON_STOCK_ALERT_WEBHOOK_URL',
      (_code, message) => new ContainerBootstrapError('LIVE_PAPER_WEBHOOK_ENV_INVALID', message),
    );
    const parsedUrl = new URL(rawUrl);
    webhookUrl = parsedUrl.toString();
    webhookOrigin = `${tuple.scheme}//${tuple.host}:${tuple.port}`;
  }

  let webhookFormat: 'auto' | 'slack' | 'discord' | 'json' | undefined;
  const rawFmt = parsedValues.get('GON_STOCK_ALERT_WEBHOOK_FORMAT');
  if (rawFmt !== undefined && rawFmt.length > 0) {
    const lowerFmt = rawFmt.toLowerCase();
    if (
      lowerFmt !== 'auto' &&
      lowerFmt !== 'slack' &&
      lowerFmt !== 'discord' &&
      lowerFmt !== 'json'
    ) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WEBHOOK_ENV_INVALID',
        'GON_STOCK_ALERT_WEBHOOK_FORMAT은 auto, slack, discord, json 중 하나여야 합니다.',
      );
    }
    webhookFormat = lowerFmt;
  }

  return {
    ...(webhookUrl !== undefined ? { webhookUrl } : {}),
    ...(webhookOrigin !== undefined ? { webhookOrigin } : {}),
    ...(webhookFormat !== undefined ? { webhookFormat } : {}),
  };
}

function unescapeMountInfoToken(token: string): string {
  return token.replace(/\\([0-7]{3})/g, (_m, oct: string) =>
    String.fromCharCode(Number.parseInt(oct, 8)),
  );
}

export interface ParsedMountInfoEntry {
  readonly mountId: number;
  readonly parentMountId: number;
  readonly majorMinor: string;
  readonly mountRoot: string;
  readonly mountPoint: string;
  readonly mountOptions: readonly string[];
  readonly fsType: string;
  readonly mountSource: string;
  readonly superOptions: readonly string[];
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
    if (
      fields.length < 7 ||
      sepIdx < 6 ||
      sepIdx + 2 >= fields.length ||
      !/^\d+$/.test(fields[0]!) ||
      !/^\d+$/.test(fields[1]!)
    ) {
      throw new ContainerBootstrapError(
        'LIVE_LEDGER_MOUNT_FORBIDDEN',
        '컨테이너 /proc/self/mountinfo 형식을 안전하게 파싱할 수 없습니다.',
      );
    }
    const mountId = Number.parseInt(fields[0]!, 10);
    const parentMountId = Number.parseInt(fields[1]!, 10);
    const majorMinor = unescapeMountInfoToken(fields[2]!);
    const mountRoot = posix.normalize(unescapeMountInfoToken(fields[3]!));
    const mountPoint = posix.normalize(unescapeMountInfoToken(fields[4]!));
    const mountOptions = unescapeMountInfoToken(fields[5]!)
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const fsType = unescapeMountInfoToken(fields[sepIdx + 1]!);
    const mountSource = unescapeMountInfoToken(fields[sepIdx + 2]!);
    const superOptions =
      sepIdx + 3 < fields.length
        ? unescapeMountInfoToken(fields[sepIdx + 3]!)
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0)
        : [];
    entries.push({
      mountId,
      parentMountId,
      majorMinor,
      mountRoot,
      mountPoint,
      mountOptions,
      fsType,
      mountSource,
      superOptions,
    });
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

export function isPosixSameOrInside(candidate: string, base: string): boolean {
  const normCand = posix.normalize(candidate).replace(/\/+$/, '') || '/';
  const normBase = posix.normalize(base).replace(/\/+$/, '') || '/';
  if (normBase === '/') return true;
  return normCand === normBase || normCand.startsWith(`${normBase}/`);
}

export function isPosixStrictDescendant(candidate: string, base: string): boolean {
  const normCand = posix.normalize(candidate).replace(/\/+$/, '') || '/';
  const normBase = posix.normalize(base).replace(/\/+$/, '') || '/';
  if (normBase === '/') return normCand !== '/';
  return normCand !== normBase && normCand.startsWith(`${normBase}/`);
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
  mode?: ContainerRuntimeMode;
}): void {
  const { fixedPaths, env, requireAllFiveMounts } = params;
  const mode: ContainerRuntimeMode = params.mode ?? 'demo';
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

  const normSecretsTarget = posix.normalize(fixedPaths.secretsDir);
  if (mode === 'demo') {
    const forbiddenSecretsMount = entries.find((e) =>
      isPosixSameOrInside(e.mountPoint, normSecretsTarget),
    );
    if (forbiddenSecretsMount !== undefined) {
      throw new ContainerBootstrapError(
        'DEMO_MODE_SECRET_FORBIDDEN',
        `1단계 DEMO 컨테이너에서는 시크릿 마운트(${forbiddenSecretsMount.mountPoint})가 감지될 수 없습니다.`,
      );
    }
  }

  const requiredTargetPaths = [
    posix.normalize(fixedPaths.dataDir),
    posix.normalize(fixedPaths.aiAlphaDir),
    posix.normalize(fixedPaths.warehouseDir),
    posix.normalize(fixedPaths.backupDir),
    posix.normalize(fixedPaths.stateDir),
    ...(mode === 'live_paper' ? [normSecretsTarget] : []),
  ];
  if (requireAllFiveMounts) {
    for (const reqTarget of requiredTargetPaths) {
      const subMount = entries.find((e) => isPosixStrictDescendant(e.mountPoint, reqTarget));
      if (subMount !== undefined) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 필수 마운트(${reqTarget}) 하위에 추가 서브마운트(${subMount.mountPoint})가 존재하여 기동을 차단했습니다.`,
        );
      }
    }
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
    fixedPaths.secretsDir,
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
      ...(mode === 'live_paper'
        ? [{ target: normSecretsTarget, readOnly: true, label: 'CONTAINER_SECRETS_DIR' }]
        : []),
    ];

    for (const req of requiredTargets) {
      const matchingEntries = entries.filter((e) => e.mountPoint === req.target);
      if (matchingEntries.length === 0) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 필수 바인드 마운트 엔트리(${req.label}: ${req.target})가 /proc/self/mountinfo에서 확인되지 않았습니다.`,
        );
      }
      if (matchingEntries.length !== 1) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 필수 바인드 마운트(${req.label}: ${req.target})에 중복·중첩 마운트 엔트리(${matchingEntries.length}개)가 감지되어 기동을 차단했습니다.`,
        );
      }
      const subMount = entries.find((e) => isPosixStrictDescendant(e.mountPoint, req.target));
      if (subMount !== undefined) {
        throw new ContainerBootstrapError(
          'CONTAINER_REQUIRED_MOUNT_MISSING',
          `컨테이너 필수 마운트(${req.label}: ${req.target}) 하위에 추가 서브마운트(${subMount.mountPoint})가 존재하여 기동을 차단했습니다.`,
        );
      }
      const matched = matchingEntries[0]!;
      const hasRo = matched.mountOptions.includes('ro');
      const hasRw = matched.mountOptions.includes('rw');
      const hasSuperRo = matched.superOptions.includes('ro');

      if (req.readOnly) {
        if (!hasRo || hasRw) {
          throw new ContainerBootstrapError(
            'CONTAINER_REQUIRED_MOUNT_MISSING',
            `컨테이너 읽기 전용 필수 마운트(${req.label}: ${req.target})가 명시적 ro(비-rw)로 마운트되지 않았습니다.`,
          );
        }
      } else {
        if (!hasRw || hasRo || hasSuperRo) {
          throw new ContainerBootstrapError(
            'CONTAINER_REQUIRED_MOUNT_MISSING',
            `컨테이너 쓰기 필수 마운트(${req.label}: ${req.target})에 명시적 rw 옵션이 없거나 읽기 전용(ro) 속성이 포함되어 있습니다.`,
          );
        }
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

function resolveEffectiveRawTmpDir(env: NodeJS.ProcessEnv): string {
  for (const key of ['TMPDIR', 'TMP', 'TEMP'] as const) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return tmpdir();
}

/**
 * `mkdtempSync` 호출 전에 임시 디렉터리 기반(`os.tmpdir()` / `TMPDIR`)의 정규 물리 경로(`realpathSync`)가
 * 컨테이너 저장소 5대 마운트(`ledgerDir`, `backupDir`, `stateDir`, `aiAlphaDir`, `warehouseDir`) 및
 * 호스트 보호 경로와 동일·상위·하위로 중첩되지 않는지 검증한다.
 */
export function assertSafeContainerTmpDir(params: {
  env?: NodeJS.ProcessEnv;
  forbiddenDirs: readonly string[];
  boundaryRoot?: string;
}): string {
  const env = params.env ?? process.env;
  const rawTmp = resolveEffectiveRawTmpDir(env).trim();
  if (!rawTmp || !isAbsolute(rawTmp)) {
    throw new ContainerBootstrapError(
      'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
      '임시 디렉터리(TMPDIR)는 비어 있지 않은 절대 경로여야 합니다.',
    );
  }

  let normalizedBoundaryRoot: string | null = null;
  if (params.boundaryRoot) {
    try {
      normalizedBoundaryRoot = posix.normalize(resolveCanonicalPhysicalPath(params.boundaryRoot));
    } catch {
      normalizedBoundaryRoot = posix.normalize(resolve(params.boundaryRoot));
    }
  }

  const normalizedForbidden: string[] = [];
  for (const dir of params.forbiddenDirs) {
    if (!dir) continue;
    try {
      normalizedForbidden.push(posix.normalize(resolveCanonicalPhysicalPath(dir)));
    } catch {
      normalizedForbidden.push(posix.normalize(resolve(dir)));
    }
  }

  const checkNoOverlap = (candidateNorm: string) => {
    if (!candidateNorm || candidateNorm === '/') {
      throw new ContainerBootstrapError(
        'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
        '루트 디렉터리(/)는 컨테이너 임시 검증 디렉터리(TMPDIR)로 사용할 수 없습니다.',
      );
    }
    if (
      normalizedBoundaryRoot !== null &&
      (isSameOrInsidePath(candidateNorm, normalizedBoundaryRoot) ||
        isSameOrInsidePath(normalizedBoundaryRoot, candidateNorm))
    ) {
      throw new ContainerBootstrapError(
        'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
        `임시 검증 디렉터리(TMPDIR: ${candidateNorm})가 컨테이너/저장소 루트(${normalizedBoundaryRoot})와 동일·상위·하위로 중첩될 수 없습니다.`,
      );
    }
    for (const forbidden of normalizedForbidden) {
      if (
        isSameOrInsidePath(candidateNorm, forbidden) ||
        isSameOrInsidePath(forbidden, candidateNorm)
      ) {
        throw new ContainerBootstrapError(
          'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
          `임시 검증 디렉터리(TMPDIR: ${candidateNorm})가 컨테이너 저장소 또는 보호 경로(${forbidden})와 동일·상위·하위로 중첩될 수 없습니다.`,
        );
      }
    }
  };

  let preCanonicalTmp: string;
  try {
    preCanonicalTmp = posix.normalize(resolveCanonicalPhysicalPath(rawTmp));
  } catch {
    throw new ContainerBootstrapError(
      'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
      '임시 검증 디렉터리(TMPDIR)의 정규 물리 경로를 안전하게 확인할 수 없습니다.',
    );
  }
  checkNoOverlap(preCanonicalTmp);

  let realTmp: string;
  try {
    realTmp = realpathSync(rawTmp);
    const st = lstatSync(realTmp, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('TMPDIR is not a real directory');
    }
  } catch (err) {
    if (err instanceof ContainerBootstrapError) {
      throw err;
    }
    throw new ContainerBootstrapError(
      'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
      '임시 검증 디렉터리(TMPDIR)가 실존하는 유효한 디렉터리가 아닙니다.',
    );
  }
  checkNoOverlap(posix.normalize(realTmp));
  return realTmp;
}

export interface SqliteFileGenerationEntry {
  readonly suffix: (typeof SQLITE_SIDECARS)[number];
  readonly exists: boolean;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export interface LivePaperLedgerIdentitySnapshot {
  readonly ledgerInstanceId: string | null;
  readonly workspaceDbDevIno: string;
  readonly schemaVersion: number | null;
}

export interface SqliteFamilyGenerationFingerprint {
  readonly dbFilePath: string;
  readonly label: string;
  readonly files: Readonly<Record<(typeof SQLITE_SIDECARS)[number], SqliteFileGenerationEntry>>;
  readonly livePaperIdentity: LivePaperLedgerIdentitySnapshot;
}

function buildAbsentGenerationEntry(
  suffix: (typeof SQLITE_SIDECARS)[number],
): SqliteFileGenerationEntry {
  return {
    suffix,
    exists: false,
    dev: 0n,
    ino: 0n,
    size: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    mtimeMs: 0,
    ctimeMs: 0,
  };
}

function buildPresentGenerationEntry(
  suffix: (typeof SQLITE_SIDECARS)[number],
  st: {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    mtimeMs: bigint;
    ctimeMs: bigint;
  },
): SqliteFileGenerationEntry {
  return {
    suffix,
    exists: true,
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeNs: st.mtimeNs,
    ctimeNs: st.ctimeNs,
    mtimeMs: Number(st.mtimeMs),
    ctimeMs: Number(st.ctimeMs),
  };
}

function isSameBigIntStatGeneration(
  expected: SqliteFileGenerationEntry,
  actual: {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    mtimeMs: bigint;
  },
): boolean {
  return (
    expected.exists &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.size === expected.size &&
    actual.mtimeNs === expected.mtimeNs &&
    actual.ctimeNs === expected.ctimeNs &&
    Number(actual.mtimeMs) === expected.mtimeMs
  );
}

/**
 * 검증 완료된 SQLite 메인 파일 + 사이드카(`-wal`, `-shm`, `-journal`)의 세대 지문이
 * 실제 `Store`를 열기 직전 디스크 상태와 100% 동일한지(`dev`, `ino`, `size`, `mtime`, `ctime`, 신규/소실 사이드카 0건) 재검증한다.
 */
export function assertSqliteFamilyMatchesGenerationFingerprint(
  fingerprint: SqliteFamilyGenerationFingerprint,
): void {
  for (const suffix of SQLITE_SIDECARS) {
    const targetPath = `${fingerprint.dbFilePath}${suffix}`;
    const expected = fingerprint.files[suffix];
    const lst = lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });

    if (!expected.exists) {
      if (lst !== undefined) {
        throw new ContainerBootstrapError(
          'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
          `SQLite 원장(${fingerprint.label}${suffix}) 검증 이후 신규 사이드카 출현이 감지되어 기동을 차단했습니다.`,
        );
      }
      continue;
    }

    if (
      !lst ||
      lst.isSymbolicLink() ||
      !lst.isFile() ||
      lst.nlink !== 1n ||
      !isSameBigIntStatGeneration(expected, lst)
    ) {
      throw new ContainerBootstrapError(
        'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
        `SQLite 원장(${fingerprint.label}${suffix}) 검증 이후 파일 교체·크기·mtime 변이가 감지되어 기동을 차단했습니다.`,
      );
    }

    let fd: number;
    try {
      fd = openSync(targetPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
    } catch {
      throw new ContainerBootstrapError(
        'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
        `SQLite 원장(${fingerprint.label}${suffix}) 세대 재검증 중 FD 열기에 실패했습니다.`,
      );
    }
    try {
      const fst = fstatSync(fd, { bigint: true });
      if (!fst.isFile() || fst.nlink !== 1n || !isSameBigIntStatGeneration(expected, fst)) {
        throw new ContainerBootstrapError(
          'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
          `SQLite 원장(${fingerprint.label}${suffix}) FD 세대 재검증에서 동시 변경이 감지되어 기동을 차단했습니다.`,
        );
      }
    } finally {
      closeSync(fd);
    }
  }
}

function streamOpenFdToTempDestination(params: {
  srcFd: number;
  dstPath: string;
  expectedSize: bigint;
  label: string;
}): void {
  const { srcFd, dstPath, expectedSize, label } = params;
  const dstFd = openSync(
    dstPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG,
    0o600,
  );
  try {
    if (process.platform !== 'win32') {
      fchmodSync(dstFd, 0o600);
    }
    const chunk = Buffer.allocUnsafe(TEMP_COPY_CHUNK_BYTES);
    let readPos = 0;
    let totalCopied = 0n;
    while (true) {
      const bytesRead = readSync(srcFd, chunk, 0, chunk.length, readPos);
      if (bytesRead <= 0) break;
      readPos += bytesRead;
      totalCopied += BigInt(bytesRead);
      let written = 0;
      while (written < bytesRead) {
        written += writeSync(dstFd, chunk, written, bytesRead - written);
      }
    }
    if (totalCopied !== expectedSize) {
      throw new ContainerBootstrapError(
        'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
        `SQLite 원장(${label}) 복사 바이트 수(${totalCopied.toString()})가 사전 스냅샷 크기(${expectedSize.toString()})와 일치하지 않습니다.`,
      );
    }
  } finally {
    closeSync(dstFd);
  }
}

interface SqlitePragmaTableInfoRow {
  cid?: unknown;
  name?: unknown;
  type?: unknown;
  notnull?: unknown;
  dflt_value?: unknown;
  pk?: unknown;
  hidden?: unknown;
}

function assertValidDemoLedgerOriginTableAndRow(
  db: DatabaseSync,
  expectedLedgerId: string,
  expectedCreatedAt: string,
): void {
  const hasOriginTable = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(DEMO_LEDGER_ORIGIN_TABLE) as { ok?: unknown } | undefined;
  if (!hasOriginTable) {
    throw new ContainerBootstrapError(
      'DEMO_LEDGER_ORIGIN_MISMATCH',
      '기존 workspace.sqlite 내부에 DEMO 출처 봉인 테이블(_gon_demo_ledger_origin)이 없어 외부 원장 교체로 차단했습니다.',
    );
  }

  let tableInfo: SqlitePragmaTableInfoRow[];
  let tableXInfo: SqlitePragmaTableInfoRow[];
  try {
    tableInfo = db
      .prepare(`PRAGMA table_info(${DEMO_LEDGER_ORIGIN_TABLE})`)
      .all() as SqlitePragmaTableInfoRow[];
    tableXInfo = db
      .prepare(`PRAGMA table_xinfo(${DEMO_LEDGER_ORIGIN_TABLE})`)
      .all() as SqlitePragmaTableInfoRow[];
  } catch {
    throw new ContainerBootstrapError(
      'DEMO_LEDGER_ORIGIN_MISMATCH',
      '기존 workspace.sqlite의 DEMO 출처 테이블 스키마를 조회할 수 없어 기동을 차단했습니다.',
    );
  }

  if (
    tableInfo.length !== 2 ||
    tableXInfo.length !== 2 ||
    tableXInfo.some((col) => Number(col.hidden ?? 0) !== 0)
  ) {
    throw new ContainerBootstrapError(
      'DEMO_LEDGER_ORIGIN_MISMATCH',
      'DEMO 출처 봉인 테이블(_gon_demo_ledger_origin)의 컬럼 집합이 정준 2개(ledger_id, created_at)와 일치하지 않습니다.',
    );
  }

  const ledgerIdCol = tableInfo.find((col) => col.name === 'ledger_id');
  const createdAtCol = tableInfo.find((col) => col.name === 'created_at');
  if (
    !ledgerIdCol ||
    !createdAtCol ||
    ledgerIdCol.type !== 'TEXT' ||
    Number(ledgerIdCol.pk) !== 1 ||
    Number(ledgerIdCol.notnull) !== 0 ||
    ledgerIdCol.dflt_value !== null ||
    createdAtCol.type !== 'TEXT' ||
    Number(createdAtCol.notnull) !== 1 ||
    Number(createdAtCol.pk) !== 0 ||
    createdAtCol.dflt_value !== null
  ) {
    throw new ContainerBootstrapError(
      'DEMO_LEDGER_ORIGIN_MISMATCH',
      'DEMO 출처 봉인 테이블(_gon_demo_ledger_origin)의 컬럼 타입 또는 PK/NOT NULL 제약이 변조되었습니다.',
    );
  }

  let rows: Array<{ ledger_id?: unknown; created_at?: unknown }>;
  try {
    rows = db
      .prepare(`SELECT ledger_id, created_at FROM ${DEMO_LEDGER_ORIGIN_TABLE}`)
      .all() as Array<{ ledger_id?: unknown; created_at?: unknown }>;
  } catch {
    throw new ContainerBootstrapError(
      'DEMO_LEDGER_ORIGIN_MISMATCH',
      '기존 workspace.sqlite의 DEMO 출처 테이블을 읽을 수 없어 기동을 차단했습니다.',
    );
  }

  if (
    rows.length !== 1 ||
    typeof rows[0]?.ledger_id !== 'string' ||
    typeof rows[0]?.created_at !== 'string' ||
    rows[0].ledger_id !== expectedLedgerId ||
    rows[0].created_at !== expectedCreatedAt
  ) {
    throw new ContainerBootstrapError(
      'DEMO_LEDGER_ORIGIN_MISMATCH',
      'DEMO 마커(ledgerId/createdAt)와 workspace.sqlite 내부 단일 출처 행이 일치하지 않아 기동을 차단했습니다.',
    );
  }
}

/**
 * 원본 디렉터리를 전혀 건드리지 않고(`-shm`/`-wal` 미생성) 검증된 `os.tmpdir()` 아래 `0700` 격리 임시 디렉터리에
 * 메인 DB 및 모든 실존 사이드카 FD를 `O_RDONLY | O_NOFOLLOW`로 동시에 열어 둔 상태에서 복사하고,
 * 복사 전후 세대 스냅샷(`dev`, `ino`, `size`, `mtime`, `ctime`, 신규/소실 사이드카 0건) 일치 확인 후
 * `PRAGMA integrity_check` 및 `_gon_demo_ledger_origin` 전체 스키마·단일 행 일치를 검증해 세대 지문을 반환한다.
 */
export function verifySqliteIntegrityAndOriginViaTempCopy(params: {
  dbFilePath: string;
  label: string;
  expectedLedgerId?: string;
  expectedCreatedAt?: string;
  /** `true`이면 `sqlite_master`에 `_gon_demo_ledger_origin`이 존재할 때 즉시 `LIVE_PAPER_DEMO_LEDGER_FORBIDDEN`을 던진다. */
  forbidDemoOriginTable?: boolean;
  /**
   * [PR #539 R5 잔여 1건 해소] `true`이면 방금 생성된 단일 메인 SQLite 파일만 `O_RDONLY`로 열어 검증하고,
   * `ledgerDir`의 미검증 사이드카(`-wal`/`-shm`/`-journal`)는 단 한 번도 `openSync(O_RDONLY)`로 열지 않은 채 존재 자체를 즉시 차단한다.
   */
  forbidExistingSidecars?: boolean;
  expectedUid?: number | null;
  expectedGid?: number | null;
  env?: NodeJS.ProcessEnv;
  forbiddenDirs?: readonly string[];
  boundaryRoot?: string;
  onAfterMainDbCopyForTest?: (dbFilePath: string) => void;
}): SqliteFamilyGenerationFingerprint {
  const { dbFilePath, label, expectedLedgerId, expectedCreatedAt } = params;
  const forbidExistingSidecars = params.forbidExistingSidecars === true;
  const forbidDemoOriginTable = params.forbidDemoOriginTable === true;
  const env = params.env ?? process.env;
  const expectedUid = params.expectedUid !== undefined ? params.expectedUid : null;
  const expectedGid = params.expectedGid !== undefined ? params.expectedGid : null;
  const forbiddenDirs =
    params.forbiddenDirs ?? [dirname(resolve(dbFilePath)), ...buildProtectedHostMountTargets(env)];

  const verifiedTmpRoot = assertSafeContainerTmpDir({
    env,
    forbiddenDirs,
    boundaryRoot: params.boundaryRoot,
  });
  const tempDir = mkdtempSync(join(verifiedTmpRoot, 'gon-demo-db-verify-'));

  let db: DatabaseSync | null = null;
  try {
    if (process.platform !== 'win32') {
      chmodSync(tempDir, 0o700);
    }
    const fileName = basename(dbFilePath);
    const tempDbPath = join(tempDir, fileName);

    const openFds = new Map<(typeof SQLITE_SIDECARS)[number], number>();
    const preGeneration = {} as Record<(typeof SQLITE_SIDECARS)[number], SqliteFileGenerationEntry>;

    try {
      // 1) 복사 직전 메인 DB + 사이드카의 세대 스냅샷 수집
      //    forbidExistingSidecars === true이면 사이드카는 lstatSync 존재 즉시 거부하고 O_RDONLY로 절대 열지 않는다.
      for (const suffix of SQLITE_SIDECARS) {
        const srcPath = `${dbFilePath}${suffix}`;
        const preLstat = lstatSync(srcPath, { bigint: true, throwIfNoEntry: false });
        if (suffix !== '' && forbidExistingSidecars) {
          if (preLstat !== undefined) {
            throw new ContainerBootstrapError(
              'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
              `신규 단일 파일 원장(${label}) 검증 중 미검증 사이드카(${label}${suffix})가 감지되어 열지 않고 즉시 차단했습니다.`,
            );
          }
          preGeneration[suffix] = buildAbsentGenerationEntry(suffix);
          continue;
        }
        if (!preLstat) {
          if (suffix === '') {
            throw new ContainerBootstrapError(
              'CONTAINER_SQLITE_INTEGRITY_FAILED',
              `검증 대상 SQLite 메인 파일(${label})이 존재하지 않습니다.`,
            );
          }
          preGeneration[suffix] = buildAbsentGenerationEntry(suffix);
          continue;
        }
        if (preLstat.isSymbolicLink() || !preLstat.isFile()) {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
            `검증 대상 SQLite 파일(${label}${suffix})이 단일 일반 파일이 아닙니다.`,
          );
        }
        if (preLstat.nlink !== 1n) {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
            `검증 대상 SQLite 파일(${label}${suffix})에 다중 하드링크(nlink=${preLstat.nlink.toString()})는 허용되지 않습니다.`,
          );
        }
        if (
          (expectedUid !== null && Number(preLstat.uid) !== expectedUid) ||
          (expectedGid !== null && Number(preLstat.gid) !== expectedGid)
        ) {
          throw new ContainerBootstrapError(
            'CONTAINER_UID_GID_INVALID',
            `검증 대상 SQLite 파일(${label}${suffix})의 UID/GID가 기대값과 일치하지 않습니다.`,
          );
        }

        let srcFd: number;
        try {
          srcFd = openSync(srcPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'ELOOP') {
            throw new ContainerBootstrapError(
              'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
              `검증 대상 SQLite 파일(${label}${suffix}) 열기 시 심볼릭 링크(ELOOP)가 감지되었습니다.`,
            );
          }
          throw new ContainerBootstrapError(
            'CONTAINER_SQLITE_INTEGRITY_FAILED',
            `검증 대상 SQLite 파일(${label}${suffix})을 읽기 전용 FD로 열지 못했습니다.`,
          );
        }
        openFds.set(suffix, srcFd);

        const preFstat = fstatSync(srcFd, { bigint: true });
        if (!preFstat.isFile()) {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
            `검증 대상 SQLite 파일(${label}${suffix}) FD가 일반 파일이 아닙니다.`,
          );
        }
        if (preFstat.nlink !== 1n) {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
            `검증 대상 SQLite 파일(${label}${suffix})에 다중 하드링크가 감지되었습니다.`,
          );
        }
        if (
          preFstat.uid !== preLstat.uid ||
          preFstat.gid !== preLstat.gid ||
          (expectedUid !== null && Number(preFstat.uid) !== expectedUid) ||
          (expectedGid !== null && Number(preFstat.gid) !== expectedGid)
        ) {
          throw new ContainerBootstrapError(
            'CONTAINER_UID_GID_INVALID',
            `검증 대상 SQLite 파일(${label}${suffix})의 FD 소유자(UID/GID) 검증에 실패했습니다.`,
          );
        }

        const entry = buildPresentGenerationEntry(suffix, preFstat);
        if (!isSameBigIntStatGeneration(entry, preLstat)) {
          throw new ContainerBootstrapError(
            'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
            `검증 대상 SQLite 파일(${label}${suffix}) 열기 중 동시 쓰기·교체가 감지되어 중단했습니다.`,
          );
        }
        preGeneration[suffix] = entry;
      }

      // 모든 FD 오픈 직후 복사 시작 전 부재 사이드카의 신규 출현 여부 1차 재점검
      for (const suffix of SQLITE_SIDECARS) {
        const checkSt = lstatSync(`${dbFilePath}${suffix}`, { bigint: true, throwIfNoEntry: false });
        const expected = preGeneration[suffix];
        if (!expected.exists && checkSt !== undefined) {
          throw new ContainerBootstrapError(
            'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
            `SQLite 원장(${label}${suffix}) 스냅샷 수집 중 신규 사이드카가 생성되어 중단했습니다.`,
          );
        }
      }

      // 2) 모든 실존 FD를 동시에 열어 둔 상태에서 임시 디렉터리로 스트리밍 복사
      for (const suffix of SQLITE_SIDECARS) {
        const srcFd = openFds.get(suffix);
        if (srcFd === undefined) continue;
        streamOpenFdToTempDestination({
          srcFd,
          dstPath: `${tempDbPath}${suffix}`,
          expectedSize: preGeneration[suffix].size,
          label: `${label}${suffix}`,
        });
        if (suffix === '' && params.onAfterMainDbCopyForTest) {
          params.onAfterMainDbCopyForTest(dbFilePath);
        }
      }

      // 3) 복사 직후 모든 열린 FD의 fstatSync 및 디렉터리 lstatSync를 사전 세대 스냅샷과 대조
      for (const suffix of SQLITE_SIDECARS) {
        const srcPath = `${dbFilePath}${suffix}`;
        const expected = preGeneration[suffix];
        const postLstat = lstatSync(srcPath, { bigint: true, throwIfNoEntry: false });
        const openedFd = openFds.get(suffix);

        if (!expected.exists) {
          if (postLstat !== undefined) {
            throw new ContainerBootstrapError(
              'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
              `SQLite 원장(${label}${suffix}) 임시 사본 복사 중 신규 사이드카가 출현해 세대 불일치로 차단했습니다.`,
            );
          }
          continue;
        }

        if (
          openedFd === undefined ||
          !postLstat ||
          postLstat.isSymbolicLink() ||
          !postLstat.isFile() ||
          postLstat.nlink !== 1n
        ) {
          throw new ContainerBootstrapError(
            'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
            `SQLite 원장(${label}${suffix}) 임시 사본 복사 중 파일 소실 또는 교체가 감지되어 차단했습니다.`,
          );
        }

        const postFstat = fstatSync(openedFd, { bigint: true });
        if (
          !postFstat.isFile() ||
          postFstat.nlink !== 1n ||
          !isSameBigIntStatGeneration(expected, postFstat) ||
          !isSameBigIntStatGeneration(expected, postLstat)
        ) {
          throw new ContainerBootstrapError(
            'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
            `SQLite 원장(${label}${suffix}) 임시 사본 복사 중 크기·mtime·세대 변화(활성 작성자 경합)가 감지되어 차단했습니다.`,
          );
        }
      }
    } finally {
      for (const fd of openFds.values()) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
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

    if (forbidDemoOriginTable) {
      const hasDemoOriginArtifact = db
        .prepare('SELECT 1 AS found FROM sqlite_master WHERE name = ?')
        .get(DEMO_LEDGER_ORIGIN_TABLE) as { found?: unknown } | undefined;
      if (hasDemoOriginArtifact) {
        throw new ContainerBootstrapError(
          'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN',
          `SQLite 원장(${label}) 내부에 DEMO 전용 출처 테이블(${DEMO_LEDGER_ORIGIN_TABLE})이 존재하여 live_paper 기동을 즉시 차단했습니다.`,
        );
      }
    }

    if (expectedLedgerId !== undefined || expectedCreatedAt !== undefined) {
      if (typeof expectedLedgerId !== 'string' || typeof expectedCreatedAt !== 'string') {
        throw new ContainerBootstrapError(
          'DEMO_LEDGER_ORIGIN_MISMATCH',
          'DEMO 출처 대조를 위한 expectedLedgerId 및 expectedCreatedAt 값이 모두 필요합니다.',
        );
      }
      assertValidDemoLedgerOriginTableAndRow(db, expectedLedgerId, expectedCreatedAt);
    }

    let ledgerInstanceId: string | null = null;
    try {
      const hasIdentityTable = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(LIVE_PAPER_LEDGER_IDENTITY_TABLE) as { ok?: unknown } | undefined;
      if (hasIdentityTable) {
        const idRow = db
          .prepare(`SELECT instance_id FROM ${LIVE_PAPER_LEDGER_IDENTITY_TABLE} WHERE id = 1`)
          .get() as { instance_id?: unknown } | undefined;
        if (
          typeof idRow?.instance_id === 'string' &&
          UUID_V4_LOWER_RE.test(idRow.instance_id)
        ) {
          ledgerInstanceId = idRow.instance_id;
        }
      }
    } catch {
      ledgerInstanceId = null;
    }

    let schemaVersion: number | null = null;
    try {
      const hasWorkspaceTable = db
        .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'workspace'")
        .get() as { ok?: unknown } | undefined;
      if (hasWorkspaceTable) {
        const wsRow = db
          .prepare('SELECT schema_version FROM workspace WHERE id = 1')
          .get() as { schema_version?: unknown } | undefined;
        if (
          typeof wsRow?.schema_version === 'number' &&
          Number.isInteger(wsRow.schema_version) &&
          wsRow.schema_version >= 1
        ) {
          schemaVersion = wsRow.schema_version;
        }
      }
    } catch {
      schemaVersion = null;
    }

    const mainDbEntry = preGeneration[''];
    const workspaceDbDevIno = `${mainDbEntry.dev.toString()}:${mainDbEntry.ino.toString()}`;

    return {
      dbFilePath,
      label,
      files: Object.freeze({ ...preGeneration }),
      livePaperIdentity: Object.freeze({
        ledgerInstanceId,
        workspaceDbDevIno,
        schemaVersion,
      }),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface InitializeFreshDemoLedgerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly forbiddenDirs?: readonly string[];
  readonly boundaryRoot?: string;
  readonly onBeforeMarkerCreateForTest?: () => void;
}

/**
 * 최초 빈 `DEMO` 디렉터리에 `workspace.sqlite`(`_gon_demo_ledger_origin`)와 `.gon-stock03-demo-ledger.json`을 동일 `ledgerId`로 봉인 생성한다.
 * `ledgerDir`에서 `DatabaseSync`를 직접 열거나 사이드카(`-wal`/`-shm`/`-journal`)를 건드리지 않고,
 * `assertSafeContainerTmpDir`로 검증된 `0700` 격리 임시 디렉터리에서 `journal_mode = DELETE` 단일 파일 `init.sqlite`를 완성한 뒤
 * `workspace.sqlite`와 마커 파일을 각각 `O_CREAT | O_EXCL | O_NOFOLLOW`(`0600`, `fsyncSync`)로 원자적 커밋한다.
 * 실패 롤백 시 오직 자신이 `O_EXCL`로 생성한 `(dev, ino)` 일치 단일 파일만 정리하며 `ledgerDir` 내 사이드카는 절대 변경·삭제하지 않는다.
 */
export function initializeFreshDemoLedgerWithOrigin(
  workspaceDbPath: string,
  markerPath: string,
  optionsOrHook?: InitializeFreshDemoLedgerOptions | (() => void),
): DemoLedgerMarkerV1 {
  const opts: InitializeFreshDemoLedgerOptions =
    typeof optionsOrHook === 'function'
      ? { onBeforeMarkerCreateForTest: optionsOrHook }
      : (optionsOrHook ?? {});
  const env = opts.env ?? process.env;
  const forbiddenDirs = opts.forbiddenDirs ?? [
    dirname(resolve(workspaceDbPath)),
    dirname(resolve(markerPath)),
    ...buildProtectedHostMountTargets(env),
  ];

  const verifiedTmpRoot = assertSafeContainerTmpDir({
    env,
    forbiddenDirs,
    boundaryRoot: opts.boundaryRoot,
  });

  const ledgerId = randomUUID().toLowerCase();
  const createdAt = new Date().toISOString();
  const prevUmask = process.platform !== 'win32' ? process.umask(0o077) : null;

  let dbCreatedId: DirectoryDeviceInode | null = null;
  let markerCreatedId: DirectoryDeviceInode | null = null;
  let committed = false;

  try {
    const tempDir = mkdtempSync(join(verifiedTmpRoot, 'gon-demo-db-init-'));
    let tempDb: DatabaseSync | null = null;
    let initBytes: Buffer;

    try {
      if (process.platform !== 'win32') {
        chmodSync(tempDir, 0o700);
      }

      const initDbPath = join(tempDir, 'init.sqlite');
      tempDb = new DatabaseSync(initDbPath);
      tempDb.exec('PRAGMA journal_mode = DELETE;');
      tempDb.exec(
        `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
          ledger_id TEXT PRIMARY KEY,
          created_at TEXT NOT NULL
        );`,
      );
      tempDb
        .prepare(`INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`)
        .run(ledgerId, createdAt);

      const integrityRow = tempDb.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: unknown }
        | undefined;
      if (!integrityRow || integrityRow.integrity_check !== 'ok') {
        throw new ContainerBootstrapError(
          'CONTAINER_SQLITE_INTEGRITY_FAILED',
          '격리 임시 디렉터리에서 초기화한 DEMO 원장(init.sqlite)의 PRAGMA integrity_check 검증에 실패했습니다.',
        );
      }
      tempDb.close();
      tempDb = null;

      for (const suffix of SQLITE_ONLY_SIDECARS) {
        if (lstatSync(`${initDbPath}${suffix}`, { throwIfNoEntry: false })) {
          throw new ContainerBootstrapError(
            'CONTAINER_SQLITE_INTEGRITY_FAILED',
            `격리 임시 디렉터리의 DEMO 원장 초기화 직후 잔여 사이드카(init.sqlite${suffix})가 감지되어 중단했습니다.`,
          );
        }
      }
      const tempEntries = readdirSync(tempDir);
      if (tempEntries.length !== 1 || tempEntries[0] !== 'init.sqlite') {
        throw new ContainerBootstrapError(
          'CONTAINER_SQLITE_INTEGRITY_FAILED',
          '격리 임시 디렉터리의 DEMO 원장 초기화 직후 예상치 못한 부수 파일이 감지되어 중단했습니다.',
        );
      }

      const initReadFd = openSync(initDbPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      try {
        const initSt = fstatSync(initReadFd);
        if (!initSt.isFile() || initSt.size <= 0) {
          throw new ContainerBootstrapError(
            'CONTAINER_SQLITE_INTEGRITY_FAILED',
            '격리 임시 디렉터리에서 생성된 DEMO 원장(init.sqlite)이 유효한 비공백 일반 파일이 아닙니다.',
          );
        }
        initBytes = readFileSync(initReadFd);
      } finally {
        closeSync(initReadFd);
      }
      if (initBytes.length <= 0) {
        throw new ContainerBootstrapError(
          'CONTAINER_SQLITE_INTEGRITY_FAILED',
          '격리 임시 디렉터리에서 읽은 DEMO 원장(init.sqlite) 바이트가 비어 있습니다.',
        );
      }
    } finally {
      try {
        tempDb?.close();
      } catch {
        // ignore close error
      }
      rmSync(tempDir, { recursive: true, force: true });
    }

    let dbFd: number;
    try {
      dbFd = openSync(
        workspaceDbPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG,
        0o600,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ELOOP') {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          '초기 DEMO 원장 파일(workspace.sqlite) 경로에 심볼릭 링크가 감지되어 초기화를 중단했습니다.',
        );
      }
      throw new ContainerBootstrapError(
        'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
        '초기 DEMO 원장 파일(workspace.sqlite)이 이미 존재하거나 배타적(O_EXCL) 커밋에 실패해 초기화를 중단했습니다.',
      );
    }
    try {
      const dbSt = fstatSync(dbFd, { bigint: true });
      dbCreatedId = { dev: dbSt.dev, ino: dbSt.ino };
      if (process.platform !== 'win32') {
        fchmodSync(dbFd, 0o600);
      }
      let dbWritten = 0;
      while (dbWritten < initBytes.length) {
        dbWritten += writeSync(dbFd, initBytes, dbWritten, initBytes.length - dbWritten);
      }
      fsyncSync(dbFd);
    } finally {
      closeSync(dbFd);
    }

    opts.onBeforeMarkerCreateForTest?.();

    const payload: DemoLedgerMarkerV1 = {
      schema: DEMO_LEDGER_MARKER_SCHEMA,
      mode: 'demo',
      createdAt,
      ledgerId,
    };
    const markerBytes = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');

    let markerFd: number;
    try {
      markerFd = openSync(
        markerPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG,
        0o600,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ELOOP') {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          '초기 DEMO 마커 파일(.gon-stock03-demo-ledger.json) 경로에 심볼릭 링크가 감지되어 중단했습니다.',
        );
      }
      throw new ContainerBootstrapError(
        'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
        '초기 DEMO 마커 파일(.gon-stock03-demo-ledger.json)이 이미 존재하거나 배타 생성(O_EXCL)에 실패해 중단했습니다.',
      );
    }
    try {
      const markerSt = fstatSync(markerFd, { bigint: true });
      markerCreatedId = { dev: markerSt.dev, ino: markerSt.ino };
      if (process.platform !== 'win32') {
        fchmodSync(markerFd, 0o600);
      }
      let markerWritten = 0;
      while (markerWritten < markerBytes.length) {
        markerWritten += writeSync(
          markerFd,
          markerBytes,
          markerWritten,
          markerBytes.length - markerWritten,
        );
      }
      fsyncSync(markerFd);
      committed = true;
      return payload;
    } finally {
      closeSync(markerFd);
    }
  } finally {
    if (!committed) {
      if (markerCreatedId !== null) {
        try {
          const curMarker = lstatSync(markerPath, { bigint: true, throwIfNoEntry: false });
          if (
            curMarker &&
            !curMarker.isSymbolicLink() &&
            curMarker.dev === markerCreatedId.dev &&
            curMarker.ino === markerCreatedId.ino
          ) {
            unlinkSync(markerPath);
          }
        } catch {
          // ignore rollback cleanup
        }
      }
      if (dbCreatedId !== null) {
        try {
          const curDb = lstatSync(workspaceDbPath, { bigint: true, throwIfNoEntry: false });
          if (
            curDb &&
            !curDb.isSymbolicLink() &&
            curDb.dev === dbCreatedId.dev &&
            curDb.ino === dbCreatedId.ino
          ) {
            unlinkSync(workspaceDbPath);
          }
        } catch {
          // ignore rollback cleanup
        }
      }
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

function stripOptionalIpv6Brackets(rawHost: string): string {
  const trimmed = rawHost.trim();
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isStrictLoopbackResolvedIp(rawAddress: unknown): boolean {
  if (typeof rawAddress !== 'string') return false;
  const cleaned = stripOptionalIpv6Brackets(rawAddress).toLowerCase();
  if (net.isIP(cleaned) === 0) return false;
  return cleaned === '127.0.0.1' || cleaned === '::1' || cleaned === '::ffff:127.0.0.1';
}

function assertStrictAllowedDnsHostname(hostname: unknown): string {
  if (typeof hostname !== 'string' || hostname !== hostname.trim()) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 비-루프백 DNS 호스트 조회가 봉쇄되어 있습니다.',
    );
  }
  const normalized = hostname.toLowerCase();
  if (!ALLOWED_STRICT_DNS_HOSTS.has(normalized)) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      `1단계 DEMO 컨테이너에서는 루프백(localhost/127.0.0.1/::1) 외 도메인 조회(${normalized})가 봉쇄되어 있습니다.`,
    );
  }
  return normalized;
}

type NodeLookupFn = (
  hostname: string,
  optionsOrCb: unknown,
  maybeCb?: unknown,
) => void;

function wrapSafeLoopbackLookup(delegateLookup: NodeLookupFn): NodeLookupFn {
  return function guardedLookupImpl(
    this: unknown,
    hostname: string,
    optionsOrCb: unknown,
    maybeCb?: unknown,
  ): void {
    assertStrictAllowedDnsHostname(hostname);
    const hasOptions = typeof optionsOrCb !== 'function';
    const rawCb = (hasOptions ? maybeCb : optionsOrCb) as
      | ((err: Error | null, address?: unknown, family?: number) => void)
      | undefined;
    if (typeof rawCb !== 'function') {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        'DNS lookup 콜백 형식이 유효하지 않습니다.',
      );
    }

    const safeCb = (err: Error | null, addressOrList?: unknown, family?: number) => {
      if (err) {
        rawCb(err);
        return;
      }
      if (Array.isArray(addressOrList)) {
        if (
          addressOrList.length === 0 ||
          addressOrList.some(
            (item) =>
              !item ||
              typeof item !== 'object' ||
              !isStrictLoopbackResolvedIp((item as { address?: unknown }).address),
          )
        ) {
          rawCb(
            new ContainerBootstrapError(
              'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
              'DNS lookup 최종 반환 주소에 비-루프백 IP가 포함되어 연결을 차단했습니다.',
            ),
          );
          return;
        }
        rawCb(null, addressOrList);
        return;
      }
      if (!isStrictLoopbackResolvedIp(addressOrList)) {
        rawCb(
          new ContainerBootstrapError(
            'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            'DNS lookup 최종 반환 주소가 루프백 IP(127.0.0.1/::1)가 아니어서 연결을 차단했습니다.',
          ),
        );
        return;
      }
      rawCb(null, addressOrList, family);
    };

    if (hasOptions) {
      Reflect.apply(delegateLookup, this, [hostname, optionsOrCb, safeCb]);
    } else {
      Reflect.apply(delegateLookup, this, [hostname, safeCb]);
    }
  };
}

function parseSyntheticLookupOptions(rawOptions: unknown): {
  family: 0 | 4 | 6;
  all: boolean;
} {
  if (rawOptions === undefined || rawOptions === null) {
    return { family: 0, all: false };
  }
  if (typeof rawOptions === 'number') {
    if (rawOptions === 0 || rawOptions === 4 || rawOptions === 6) {
      return { family: rawOptions, all: false };
    }
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      `유효하지 않은 DNS lookup family 옵션(${rawOptions})입니다.`,
    );
  }
  if (typeof rawOptions === 'object') {
    const opt = rawOptions as { family?: unknown; all?: unknown };
    let family: 0 | 4 | 6 = 0;
    if (opt.family === undefined || opt.family === 0) {
      family = 0;
    } else if (opt.family === 4 || opt.family === 'IPv4') {
      family = 4;
    } else if (opt.family === 6 || opt.family === 'IPv6') {
      family = 6;
    } else {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 DNS lookup family 옵션입니다.',
      );
    }
    return { family, all: opt.all === true };
  }
  throw new ContainerBootstrapError(
    'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
    '유효하지 않은 DNS lookup 옵션 형식입니다.',
  );
}

/**
 * 원본 DNS/NSS 리졸버를 단 1회도 호출하지 않고 허용된 루프백 호스트(`localhost`, `127.0.0.1`, `::1`,
 * 또는 인바운드 `Server.listen` 문맥의 `0.0.0.0`)를 순수 로컬 상수로 해결한다.
 */
function resolveSyntheticDemoLoopbackHost(
  hostname: unknown,
  rawOptions: unknown,
  allowScopedInaddrAny: boolean,
):
  | { all: true; entries: Array<{ address: string; family: 4 | 6 }> }
  | { all: false; address: string; family: 4 | 6 } {
  const { family, all } = parseSyntheticLookupOptions(rawOptions);

  if (allowScopedInaddrAny && hostname === '0.0.0.0') {
    if (family === 6) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        'IPv4 바인딩 주소(0.0.0.0)는 IPv6 family로 조회할 수 없습니다.',
      );
    }
    return all
      ? { all: true, entries: [{ address: '0.0.0.0', family: 4 }] }
      : { all: false, address: '0.0.0.0', family: 4 };
  }

  const normalized = assertStrictAllowedDnsHostname(hostname);
  if (normalized === '127.0.0.1') {
    if (family === 6) {
      const notFound = new Error('getaddrinfo ENOTFOUND 127.0.0.1') as NodeJS.ErrnoException;
      notFound.code = 'ENOTFOUND';
      throw notFound;
    }
    return all
      ? { all: true, entries: [{ address: '127.0.0.1', family: 4 }] }
      : { all: false, address: '127.0.0.1', family: 4 };
  }

  if (normalized === '::1') {
    if (family === 4) {
      const notFound = new Error('getaddrinfo ENOTFOUND ::1') as NodeJS.ErrnoException;
      notFound.code = 'ENOTFOUND';
      throw notFound;
    }
    return all
      ? { all: true, entries: [{ address: '::1', family: 6 }] }
      : { all: false, address: '::1', family: 6 };
  }

  // normalized === 'localhost'
  if (family === 6) {
    return all
      ? { all: true, entries: [{ address: '::1', family: 6 }] }
      : { all: false, address: '::1', family: 6 };
  }
  return all
    ? { all: true, entries: [{ address: '127.0.0.1', family: 4 }] }
    : { all: false, address: '127.0.0.1', family: 4 };
}

const syntheticLocalLoopbackLookup: NodeLookupFn = function syntheticLocalLookupImpl(
  hostname: string,
  optionsOrCb: unknown,
  maybeCb?: unknown,
): void {
  const hasOptions = typeof optionsOrCb !== 'function';
  const rawOptions = hasOptions ? optionsOrCb : undefined;
  const rawCb = (hasOptions ? maybeCb : optionsOrCb) as
    | ((err: Error | null, address?: unknown, family?: number) => void)
    | undefined;
  if (typeof rawCb !== 'function') {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      'DNS lookup 콜백 형식이 유효하지 않습니다.',
    );
  }
  let resolved: ReturnType<typeof resolveSyntheticDemoLoopbackHost>;
  try {
    resolved = resolveSyntheticDemoLoopbackHost(hostname, rawOptions, false);
  } catch (err) {
    if (err instanceof ContainerBootstrapError) {
      throw err;
    }
    process.nextTick(() => rawCb(err as Error));
    return;
  }
  process.nextTick(() => {
    if (resolved.all) {
      rawCb(null, resolved.entries);
    } else {
      rawCb(null, resolved.address, resolved.family);
    }
  });
};

/**
 * 저수준 `net.Socket.prototype.connect` 인자(정규화 `[options, cb]` 튜플, `options`, `(port, host)`, IPC 경로)를 검증·정규화해
 * 로컬 루프백(`127.0.0.1`/`localhost`/`::1`) TCP 이외의 모든 소켓 연결 및 사용자 정의 `lookup` 우회를 원천 차단한다.
 */
function normalizeAndValidateNetSocketConnectArgs(
  rawArgs: unknown[],
  fallbackLookup: NodeLookupFn,
): { options: net.TcpSocketConnectOpts; connectListener?: () => void } {
  const isTuple = Array.isArray(rawArgs[0]);
  const args = isTuple ? (rawArgs[0] as unknown[]) : rawArgs;
  const first = args[0];
  const second = args[1];
  const third = args[2];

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
    const cb =
      typeof second === 'function'
        ? (second as () => void)
        : typeof third === 'function'
          ? (third as () => void)
          : undefined;
    return {
      options: {
        port,
        host: stripOptionalIpv6Brackets(rawHost),
        lookup: wrapSafeLoopbackLookup(fallbackLookup) as net.LookupFunction,
      },
      connectListener: cb,
    };
  }

  if (typeof first === 'string') {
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
    if (typeof opt.path === 'string') {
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

    if (opt.lookup !== undefined && typeof opt.lookup !== 'function') {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 소켓 lookup 옵션입니다.',
      );
    }

    const resolvedHost = stripOptionalIpv6Brackets(
      typeof opt.host === 'string' && opt.host.length > 0
        ? opt.host
        : typeof opt.hostname === 'string' && opt.hostname.length > 0
          ? opt.hostname
          : 'localhost',
    );
    const delegateLookup =
      typeof opt.lookup === 'function' ? (opt.lookup as NodeLookupFn) : fallbackLookup;
    const safeOptions: net.TcpSocketConnectOpts = {
      ...(opt as unknown as net.TcpSocketConnectOpts),
      port,
      host: resolvedHost,
      lookup: wrapSafeLoopbackLookup(delegateLookup) as net.LookupFunction,
    };
    const cb = typeof second === 'function' ? (second as () => void) : undefined;
    return { options: safeOptions, connectListener: cb };
  }

  throw new ContainerBootstrapError(
    'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
    '알 수 없는 소켓 연결 형식이 봉쇄되었습니다.',
  );
}

function normalizeAndValidateTlsConnectArgs(
  rawArgs: unknown[],
  fallbackLookup: NodeLookupFn,
): { options: tls.ConnectionOptions; callback?: () => void } {
  const first = rawArgs[0];
  const second = rawArgs[1];
  const third = rawArgs[2];
  const fourth = rawArgs[3];

  let port: number | undefined;
  let explicitHost: string | undefined;
  let optObj: Record<string, unknown> = {};
  let cb: (() => void) | undefined;

  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    port = Number(first);
    if (typeof second === 'string') {
      explicitHost = second;
      if (third && typeof third === 'object') {
        optObj = third as Record<string, unknown>;
        if (typeof fourth === 'function') cb = fourth as () => void;
      } else if (typeof third === 'function') {
        cb = third as () => void;
      }
    } else if (second && typeof second === 'object') {
      optObj = second as Record<string, unknown>;
      if (typeof third === 'function') cb = third as () => void;
    } else if (typeof second === 'function') {
      cb = second as () => void;
    }
  } else if (typeof first === 'string') {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 Unix 도메인 TLS 소켓 연결이 봉쇄되어 있습니다.',
    );
  } else if (first && typeof first === 'object') {
    optObj = first as Record<string, unknown>;
    if (typeof second === 'function') cb = second as () => void;
  } else {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '알 수 없는 tls.connect 인자 형식이 봉쇄되었습니다.',
    );
  }

  if (optObj.path !== undefined || optObj.fd !== undefined) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 IPC/FD 기반 TLS 연결이 봉쇄되어 있습니다.',
    );
  }

  const hostCandidates: string[] = [];
  if (explicitHost !== undefined && explicitHost.length > 0) hostCandidates.push(explicitHost);
  if (typeof optObj.host === 'string' && optObj.host.length > 0) hostCandidates.push(optObj.host);
  if (typeof optObj.hostname === 'string' && optObj.hostname.length > 0) {
    hostCandidates.push(optObj.hostname);
  }
  if (typeof optObj.servername === 'string' && optObj.servername.length > 0) {
    hostCandidates.push(optObj.servername);
  }

  for (const raw of hostCandidates) {
    if (!ALLOWED_LOOPBACK_OUTBOUND_HOSTS.has(normalizeHostCandidate(raw))) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 비-루프백 TLS 연결이 봉쇄되어 있습니다.',
      );
    }
  }

  if (optObj.socket !== undefined) {
    const sock = optObj.socket as { remoteAddress?: unknown } | null;
    if (
      !sock ||
      !(sock instanceof net.Socket) ||
      !isStrictLoopbackResolvedIp(sock.remoteAddress)
    ) {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '1단계 DEMO 컨테이너에서는 루프백이 검증되지 않은 사용자 정의 스트림 TLS 업그레이드가 봉쇄되어 있습니다.',
      );
    }
    return {
      options: { ...(optObj as tls.ConnectionOptions) },
      callback: cb,
    };
  }

  const finalPort = port !== undefined ? port : Number(optObj.port);
  if (!Number.isInteger(finalPort) || finalPort < 1 || finalPort > 65535) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '유효하지 않은 TLS 소켓 포트입니다.',
    );
  }

  if (optObj.lookup !== undefined && typeof optObj.lookup !== 'function') {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '유효하지 않은 TLS lookup 옵션입니다.',
    );
  }

  const resolvedHost = stripOptionalIpv6Brackets(
    explicitHost ??
      (typeof optObj.host === 'string' && optObj.host.length > 0
        ? optObj.host
        : typeof optObj.hostname === 'string' && optObj.hostname.length > 0
          ? optObj.hostname
          : 'localhost'),
  );
  const delegateLookup =
    typeof optObj.lookup === 'function' ? (optObj.lookup as NodeLookupFn) : fallbackLookup;

  return {
    options: {
      ...(optObj as tls.ConnectionOptions),
      port: finalPort,
      host: resolvedHost,
      lookup: wrapSafeLoopbackLookup(delegateLookup) as net.LookupFunction,
    },
    callback: cb,
  };
}

function validateDgramPort(rawPort: unknown): void {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '유효하지 않은 UDP 대상 포트입니다.',
    );
  }
}

function validateDgramAddress(rawAddress: unknown): void {
  if (rawAddress === undefined) return;
  if (typeof rawAddress !== 'string' || rawAddress.trim() !== rawAddress || rawAddress.length === 0) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 비-루프백 UDP 송신이 봉쇄되어 있습니다.',
    );
  }
  const cleaned = stripOptionalIpv6Brackets(rawAddress).toLowerCase();
  if (!ALLOWED_STRICT_DNS_HOSTS.has(cleaned)) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 루프백(localhost/127.0.0.1/::1) 이외의 UDP 송신이 봉쇄되어 있습니다.',
    );
  }
}

function assertConnectedDgramSocketIsLoopback(sock: dgram.Socket): void {
  let remote: AddressInfo;
  try {
    remote = sock.remoteAddress();
  } catch {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '대상 주소가 지정되지 않은 비연결 UDP 송신이 봉쇄되어 있습니다.',
    );
  }
  if (!isStrictLoopbackResolvedIp(remote.address)) {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '비-루프백 원격 주소로 연결된 UDP 소켓 송신이 봉쇄되어 있습니다.',
    );
  }
}

const DNS_RESOLVE_METHODS = [
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTlsa',
  'resolveTxt',
] as const;

export interface DemoOutboundNetworkGuardHandle {
  readonly uninstall: () => void;
  readonly restore: () => void;
}

/**
 * 프로세스 전역 `globalThis.fetch`(`redirect: 'error'` 강제), `node:http`, `node:https`,
 * `net.Socket.prototype.connect`(`lookup` 우회 방지 포함), `tls.connect`, `dns`(`lookup`/`promises.lookup`/`resolve*`),
 * `dgram`(`createSocket`/`Socket.prototype.send`/`connect`)에 루프백 전용 아웃바운드 가드를 설치하고 원복 핸들을 반환한다.
 */
export function installDemoOutboundNetworkGuard(): DemoOutboundNetworkGuardHandle {
  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  const origSocketConnect = net.Socket.prototype.connect;
  const origServerListen = net.Server.prototype.listen;
  const origTlsConnect = tls.connect;
  let inServerListenInaddrAnyDepth = 0;

  const origDnsLookup = dns.lookup;
  const origDnsLookupService = dns.lookupService;
  const origDnsReverse = dns.reverse;
  const origDnsSetServers = dns.setServers;
  const origDnsPromisesLookup = dnsPromises.lookup;
  const origDnsPromisesLookupService = dnsPromises.lookupService;
  const origDnsPromisesReverse = dnsPromises.reverse;
  const origDnsPromisesSetServers = dnsPromises.setServers;

  const origDnsResolves = new Map<string, (...args: unknown[]) => unknown>();
  const origDnsPromiseResolves = new Map<string, (...args: unknown[]) => unknown>();
  const origResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();
  const origPromiseResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();

  const dnsCallbackTarget = dns as unknown as Record<string, (...args: unknown[]) => unknown>;
  const dnsPromisesTarget = dnsPromises as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const resolverProtoTarget = dns.Resolver.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;
  const promiseResolverProtoTarget = dnsPromises.Resolver.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;

  for (const method of DNS_RESOLVE_METHODS) {
    origDnsResolves.set(method, dnsCallbackTarget[method]!);
    origDnsPromiseResolves.set(method, dnsPromisesTarget[method]!);
    origResolverProtoMethods.set(method, resolverProtoTarget[method]!);
    origPromiseResolverProtoMethods.set(method, promiseResolverProtoTarget[method]!);
  }
  origResolverProtoMethods.set('reverse', resolverProtoTarget.reverse!);
  origPromiseResolverProtoMethods.set('reverse', promiseResolverProtoTarget.reverse!);
  origResolverProtoMethods.set('setServers', resolverProtoTarget.setServers!);
  origPromiseResolverProtoMethods.set('setServers', promiseResolverProtoTarget.setServers!);

  const origDgramCreateSocket = dgram.createSocket;
  const origDgramSend = dgram.Socket.prototype.send;
  const origDgramConnect = dgram.Socket.prototype.connect;
  const origDgramAddMembership = dgram.Socket.prototype.addMembership;
  const origDgramAddSourceSpecificMembership = dgram.Socket.prototype.addSourceSpecificMembership;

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

  // [Major 2] DEMO 폐쇄 모드 DNS 완전 무송신:
  // - lookup / promises.lookup은 원본 리졸버를 절대 호출하지 않고 허용 루프백(localhost/127.0.0.1/::1)만 즉시 로컬 상수로 반환한다.
  // - resolve* / reverse / lookupService / setServers / Resolver 메서드는 허용 호스트명을 포함한 모든 호출을 원본 위임 없이 즉시 차단한다.
  const guardedDnsPromisesLookup = (async (hostname: string, options?: unknown) => {
    const resolved = resolveSyntheticDemoLoopbackHost(hostname, options, false);
    if (resolved.all) {
      return resolved.entries;
    }
    return { address: resolved.address, family: resolved.family };
  }) as typeof dnsPromises.lookup;

  const guardedDnsLookup = (function (
    this: unknown,
    hostname: string,
    optionsOrCb: unknown,
    maybeCb?: unknown,
  ) {
    const hasOptions = typeof optionsOrCb !== 'function';
    const rawOptions = hasOptions ? optionsOrCb : undefined;
    const rawCb = (hasOptions ? maybeCb : optionsOrCb) as
      | ((err: Error | null, address?: unknown, family?: number) => void)
      | undefined;
    if (typeof rawCb !== 'function') {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        'DNS lookup 콜백 형식이 유효하지 않습니다.',
      );
    }
    let resolved: ReturnType<typeof resolveSyntheticDemoLoopbackHost>;
    try {
      resolved = resolveSyntheticDemoLoopbackHost(
        hostname,
        rawOptions,
        inServerListenInaddrAnyDepth > 0,
      );
    } catch (err) {
      if (err instanceof ContainerBootstrapError) {
        throw err;
      }
      process.nextTick(() => rawCb(err as Error));
      return;
    }
    process.nextTick(() => {
      if (resolved.all) {
        rawCb(null, resolved.entries);
      } else {
        rawCb(null, resolved.address, resolved.family);
      }
    });
  }) as unknown as typeof dns.lookup;
  Object.defineProperty(guardedDnsLookup, promisify.custom, {
    value: guardedDnsPromisesLookup,
    configurable: true,
  });

  const throwSyncDnsPacketForbidden = (apiLabel: string): never => {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      `1단계 DEMO 오프라인 컨테이너에서는 외부 DNS 패킷 송신 API(${apiLabel}) 호출이 원천 봉쇄되어 있습니다.`,
    );
  };

  const guardedDnsLookupService = (() => {
    return throwSyncDnsPacketForbidden('dns.lookupService');
  }) as unknown as typeof dns.lookupService;

  const guardedDnsPromisesLookupService = (async () => {
    return throwSyncDnsPacketForbidden('dns.promises.lookupService');
  }) as unknown as typeof dnsPromises.lookupService;

  const guardedDnsSetServers = (() => {
    return throwSyncDnsPacketForbidden('dns.setServers');
  }) as unknown as typeof dns.setServers;

  const guardedDnsPromisesSetServers = (() => {
    return throwSyncDnsPacketForbidden('dns.promises.setServers');
  }) as unknown as typeof dnsPromises.setServers;

  const guardedDnsReverse = (() => {
    return throwSyncDnsPacketForbidden('dns.reverse');
  }) as unknown as typeof dns.reverse;

  const guardedDnsPromisesReverse = (async () => {
    return throwSyncDnsPacketForbidden('dns.promises.reverse');
  }) as unknown as typeof dnsPromises.reverse;

  const guardedDnsResolves = new Map<string, (...args: unknown[]) => unknown>();
  const guardedDnsPromiseResolves = new Map<string, (...args: unknown[]) => unknown>();
  const guardedResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();
  const guardedPromiseResolverProtoMethods = new Map<string, (...args: unknown[]) => unknown>();

  for (const method of DNS_RESOLVE_METHODS) {
    guardedDnsResolves.set(method, () => throwSyncDnsPacketForbidden(`dns.${method}`));
    guardedDnsPromiseResolves.set(method, async () =>
      throwSyncDnsPacketForbidden(`dns.promises.${method}`),
    );
    guardedResolverProtoMethods.set(method, () =>
      throwSyncDnsPacketForbidden(`dns.Resolver.prototype.${method}`),
    );
    guardedPromiseResolverProtoMethods.set(method, async () =>
      throwSyncDnsPacketForbidden(`dns.promises.Resolver.prototype.${method}`),
    );
  }
  const guardedResolverProtoReverse = () =>
    throwSyncDnsPacketForbidden('dns.Resolver.prototype.reverse');
  const guardedPromiseResolverProtoReverse = async () =>
    throwSyncDnsPacketForbidden('dns.promises.Resolver.prototype.reverse');
  const guardedResolverProtoSetServers = () =>
    throwSyncDnsPacketForbidden('dns.Resolver.prototype.setServers');
  const guardedPromiseResolverProtoSetServers = () =>
    throwSyncDnsPacketForbidden('dns.promises.Resolver.prototype.setServers');

  guardedResolverProtoMethods.set('reverse', guardedResolverProtoReverse);
  guardedPromiseResolverProtoMethods.set('reverse', guardedPromiseResolverProtoReverse);
  guardedResolverProtoMethods.set('setServers', guardedResolverProtoSetServers);
  guardedPromiseResolverProtoMethods.set('setServers', guardedPromiseResolverProtoSetServers);

  const guardedSocketConnect = function (this: net.Socket, ...args: unknown[]) {
    const normalized = normalizeAndValidateNetSocketConnectArgs(
      args,
      syntheticLocalLoopbackLookup,
    );
    const callArgs = normalized.connectListener
      ? [normalized.options, normalized.connectListener]
      : [normalized.options];
    return Reflect.apply(origSocketConnect, this, callArgs) as net.Socket;
  } as typeof net.Socket.prototype.connect;

  const guardedServerListen = function (this: net.Server, ...args: unknown[]) {
    const requestsInaddrAny =
      args.some((a) => a === '0.0.0.0') ||
      (args[0] !== null &&
        typeof args[0] === 'object' &&
        (args[0] as { host?: unknown }).host === '0.0.0.0');
    if (!requestsInaddrAny) {
      return Reflect.apply(origServerListen, this, args) as net.Server;
    }
    inServerListenInaddrAnyDepth += 1;
    try {
      return Reflect.apply(origServerListen, this, args) as net.Server;
    } finally {
      inServerListenInaddrAnyDepth -= 1;
    }
  } as typeof net.Server.prototype.listen;

  const guardedTlsConnect = function (...args: unknown[]) {
    const normalized = normalizeAndValidateTlsConnectArgs(args, syntheticLocalLoopbackLookup);
    const callArgs = normalized.callback
      ? [normalized.options, normalized.callback]
      : [normalized.options];
    return Reflect.apply(origTlsConnect, tls, callArgs) as tls.TLSSocket;
  } as typeof tls.connect;

  const guardedDgramCreateSocket = ((typeOrOptions: unknown, callback?: unknown) => {
    let safeOptions: dgram.SocketOptions;
    if (typeof typeOrOptions === 'string') {
      if (typeOrOptions !== 'udp4' && typeOrOptions !== 'udp6') {
        throw new ContainerBootstrapError(
          'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          '지원되지 않는 UDP 소켓 타입입니다.',
        );
      }
      safeOptions = {
        type: typeOrOptions,
        lookup: wrapSafeLoopbackLookup(syntheticLocalLoopbackLookup) as (
          hostname: string,
          options: dns.LookupOneOptions,
          callback: (err: NodeJS.ErrnoException | null, address: string, family: number) => void,
        ) => void,
      };
    } else if (typeOrOptions && typeof typeOrOptions === 'object') {
      const rawOpt = typeOrOptions as Record<string, unknown>;
      if (rawOpt.lookup !== undefined && typeof rawOpt.lookup !== 'function') {
        throw new ContainerBootstrapError(
          'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          '유효하지 않은 dgram lookup 옵션입니다.',
        );
      }
      const delegateLookup =
        typeof rawOpt.lookup === 'function'
          ? (rawOpt.lookup as NodeLookupFn)
          : syntheticLocalLoopbackLookup;
      safeOptions = {
        ...(rawOpt as unknown as dgram.SocketOptions),
        lookup: wrapSafeLoopbackLookup(delegateLookup) as dgram.SocketOptions['lookup'],
      };
    } else {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 dgram.createSocket 인자입니다.',
      );
    }

    const callArgs =
      typeof callback === 'function' ? [safeOptions, callback] : [safeOptions];
    return Reflect.apply(origDgramCreateSocket, dgram, callArgs) as dgram.Socket;
  }) as typeof dgram.createSocket;

  const guardedDgramConnect = function (
    this: dgram.Socket,
    port: number,
    addressOrCb?: unknown,
    maybeCb?: unknown,
  ) {
    validateDgramPort(port);
    if (typeof addressOrCb !== 'function') {
      validateDgramAddress(addressOrCb);
    }
    const callArgs: unknown[] = [port];
    if (addressOrCb !== undefined) callArgs.push(addressOrCb);
    if (maybeCb !== undefined) callArgs.push(maybeCb);
    return Reflect.apply(origDgramConnect, this, callArgs);
  } as typeof dgram.Socket.prototype.connect;

  const guardedDgramSend = function (this: dgram.Socket, ...args: unknown[]) {
    const hasCb = args.length > 0 && typeof args[args.length - 1] === 'function';
    const nonCb = hasCb ? args.slice(0, -1) : args;

    if (nonCb.length === 1) {
      assertConnectedDgramSocketIsLoopback(this);
    } else if (nonCb.length === 2) {
      validateDgramPort(nonCb[1]);
    } else if (nonCb.length === 3) {
      if (typeof nonCb[2] === 'string' || nonCb[2] === undefined) {
        validateDgramPort(nonCb[1]);
        validateDgramAddress(nonCb[2]);
      } else if (typeof nonCb[1] === 'number' && typeof nonCb[2] === 'number') {
        assertConnectedDgramSocketIsLoopback(this);
      } else {
        throw new ContainerBootstrapError(
          'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          '알 수 없는 UDP send 인자 조합이 봉쇄되었습니다.',
        );
      }
    } else if (nonCb.length === 4) {
      validateDgramPort(nonCb[3]);
    } else if (nonCb.length === 5) {
      validateDgramPort(nonCb[3]);
      validateDgramAddress(nonCb[4]);
    } else {
      throw new ContainerBootstrapError(
        'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
        '유효하지 않은 UDP send 인자 개수입니다.',
      );
    }
    return Reflect.apply(origDgramSend, this, args);
  } as typeof dgram.Socket.prototype.send;

  const guardedDgramAddMembership = function () {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 UDP 멀티캐스트 그룹 가입이 봉쇄되어 있습니다.',
    );
  } as typeof dgram.Socket.prototype.addMembership;

  const guardedDgramAddSourceSpecificMembership = function () {
    throw new ContainerBootstrapError(
      'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
      '1단계 DEMO 컨테이너에서는 UDP 소스 멀티캐스트 그룹 가입이 봉쇄되어 있습니다.',
    );
  } as typeof dgram.Socket.prototype.addSourceSpecificMembership;

  globalThis.fetch = guardedFetch;
  http.request = guardedHttpRequest;
  http.get = guardedHttpGet;
  https.request = guardedHttpsRequest;
  https.get = guardedHttpsGet;
  net.Socket.prototype.connect = guardedSocketConnect;
  net.Server.prototype.listen = guardedServerListen;
  tls.connect = guardedTlsConnect;

  dns.lookup = guardedDnsLookup;
  dns.lookupService = guardedDnsLookupService;
  dns.reverse = guardedDnsReverse;
  dns.setServers = guardedDnsSetServers;
  dnsPromises.lookup = guardedDnsPromisesLookup;
  dnsPromises.lookupService = guardedDnsPromisesLookupService;
  dnsPromises.reverse = guardedDnsPromisesReverse;
  dnsPromises.setServers = guardedDnsPromisesSetServers;

  for (const method of DNS_RESOLVE_METHODS) {
    dnsCallbackTarget[method] = guardedDnsResolves.get(method)!;
    dnsPromisesTarget[method] = guardedDnsPromiseResolves.get(method)!;
    resolverProtoTarget[method] = guardedResolverProtoMethods.get(method)!;
    promiseResolverProtoTarget[method] = guardedPromiseResolverProtoMethods.get(method)!;
  }
  resolverProtoTarget.reverse = guardedResolverProtoReverse;
  promiseResolverProtoTarget.reverse = guardedPromiseResolverProtoReverse;
  resolverProtoTarget.setServers = guardedResolverProtoSetServers;
  promiseResolverProtoTarget.setServers = guardedPromiseResolverProtoSetServers;

  dgram.createSocket = guardedDgramCreateSocket;
  dgram.Socket.prototype.send = guardedDgramSend;
  dgram.Socket.prototype.connect = guardedDgramConnect;
  dgram.Socket.prototype.addMembership = guardedDgramAddMembership;
  dgram.Socket.prototype.addSourceSpecificMembership = guardedDgramAddSourceSpecificMembership;
  syncBuiltinESMExports();

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    if (globalThis.fetch === guardedFetch) globalThis.fetch = origFetch;
    if (http.request === guardedHttpRequest) http.request = origHttpRequest;
    if (http.get === guardedHttpGet) http.get = origHttpGet;
    if (https.request === guardedHttpsRequest) https.request = origHttpsRequest;
    if (https.get === guardedHttpsGet) https.get = origHttpsGet;
    if (net.Socket.prototype.connect === guardedSocketConnect) {
      net.Socket.prototype.connect = origSocketConnect;
    }
    if (net.Server.prototype.listen === guardedServerListen) {
      net.Server.prototype.listen = origServerListen;
    }
    if (tls.connect === guardedTlsConnect) tls.connect = origTlsConnect;

    if (dns.lookup === guardedDnsLookup) dns.lookup = origDnsLookup;
    if (dns.lookupService === guardedDnsLookupService) dns.lookupService = origDnsLookupService;
    if (dns.reverse === guardedDnsReverse) dns.reverse = origDnsReverse;
    if (dns.setServers === guardedDnsSetServers) dns.setServers = origDnsSetServers;
    if (dnsPromises.lookup === guardedDnsPromisesLookup) {
      dnsPromises.lookup = origDnsPromisesLookup;
    }
    if (dnsPromises.lookupService === guardedDnsPromisesLookupService) {
      dnsPromises.lookupService = origDnsPromisesLookupService;
    }
    if (dnsPromises.reverse === guardedDnsPromisesReverse) {
      dnsPromises.reverse = origDnsPromisesReverse;
    }
    if (dnsPromises.setServers === guardedDnsPromisesSetServers) {
      dnsPromises.setServers = origDnsPromisesSetServers;
    }

    for (const method of DNS_RESOLVE_METHODS) {
      if (dnsCallbackTarget[method] === guardedDnsResolves.get(method)) {
        dnsCallbackTarget[method] = origDnsResolves.get(method)!;
      }
      if (dnsPromisesTarget[method] === guardedDnsPromiseResolves.get(method)) {
        dnsPromisesTarget[method] = origDnsPromiseResolves.get(method)!;
      }
      if (resolverProtoTarget[method] === guardedResolverProtoMethods.get(method)) {
        resolverProtoTarget[method] = origResolverProtoMethods.get(method)!;
      }
      if (promiseResolverProtoTarget[method] === guardedPromiseResolverProtoMethods.get(method)) {
        promiseResolverProtoTarget[method] = origPromiseResolverProtoMethods.get(method)!;
      }
    }
    if (resolverProtoTarget.reverse === guardedResolverProtoReverse) {
      resolverProtoTarget.reverse = origResolverProtoMethods.get('reverse')!;
    }
    if (promiseResolverProtoTarget.reverse === guardedPromiseResolverProtoReverse) {
      promiseResolverProtoTarget.reverse = origPromiseResolverProtoMethods.get('reverse')!;
    }
    if (resolverProtoTarget.setServers === guardedResolverProtoSetServers) {
      resolverProtoTarget.setServers = origResolverProtoMethods.get('setServers')!;
    }
    if (promiseResolverProtoTarget.setServers === guardedPromiseResolverProtoSetServers) {
      promiseResolverProtoTarget.setServers = origPromiseResolverProtoMethods.get('setServers')!;
    }

    if (dgram.createSocket === guardedDgramCreateSocket) {
      dgram.createSocket = origDgramCreateSocket;
    }
    if (dgram.Socket.prototype.send === guardedDgramSend) {
      dgram.Socket.prototype.send = origDgramSend;
    }
    if (dgram.Socket.prototype.connect === guardedDgramConnect) {
      dgram.Socket.prototype.connect = origDgramConnect;
    }
    if (dgram.Socket.prototype.addMembership === guardedDgramAddMembership) {
      dgram.Socket.prototype.addMembership = origDgramAddMembership;
    }
    if (
      dgram.Socket.prototype.addSourceSpecificMembership ===
      guardedDgramAddSourceSpecificMembership
    ) {
      dgram.Socket.prototype.addSourceSpecificMembership = origDgramAddSourceSpecificMembership;
    }
    syncBuiltinESMExports();
  };

  return {
    uninstall: restore,
    restore,
  };
}

export const installDemoLoopbackOnlyNetworkGuard = installDemoOutboundNetworkGuard;

export interface ExclusiveContainerBootstrapLockHandle {
  readonly lockPath: string;
  readonly release: () => void;
}

/**
 * [PR #539 R5 잔여 2건 해소]
 * OS 파일시스템 예외(`err.code === 'EACCES'` 등)의 경로 문자열(`err.path`)에 `SQLITE_BUSY`나 `database is locked`가
 * 포함되어 있어도 `CONTAINER_BOOTSTRAP_LOCK_HELD`로 오분류하지 않고 `err.errcode`/`err.code` 및 경로 제거 메시지 기준으로
 * 실제 SQLite 배타 락 경합(`SQLITE_BUSY` / `SQLITE_LOCKED`)과 파일시스템 I/O·권한 오류를 정확히 구분한다.
 */
export function isSqliteBusyOrLockedError(
  err: unknown,
  stripPaths: readonly string[] = [],
): boolean {
  if (!err || typeof err !== 'object') return false;
  const errObj = err as {
    code?: unknown;
    errcode?: unknown;
    errno?: unknown;
    syscall?: unknown;
    path?: unknown;
    dest?: unknown;
    errstr?: unknown;
    message?: unknown;
  };
  if (typeof errObj.errcode === 'number' && Number.isFinite(errObj.errcode)) {
    const primary = errObj.errcode & 0xff;
    return primary === 5 || primary === 6;
  }
  if (typeof errObj.code === 'string') {
    if (errObj.code === 'SQLITE_BUSY' || errObj.code === 'SQLITE_LOCKED') {
      return true;
    }
    if (errObj.code !== 'ERR_SQLITE_ERROR') {
      return false;
    }
  }
  if (typeof errObj.syscall === 'string' || typeof errObj.errno === 'number') {
    return false;
  }

  const candidatePaths = [
    typeof errObj.path === 'string' ? errObj.path : '',
    typeof errObj.dest === 'string' ? errObj.dest : '',
    ...stripPaths,
  ]
    .filter((p) => p.length > 0)
    .sort((a, b) => b.length - a.length);

  let sanitizedMsg = `${typeof errObj.errstr === 'string' ? errObj.errstr : ''} ${
    typeof errObj.message === 'string' ? errObj.message : ''
  }`;
  for (const p of candidatePaths) {
    sanitizedMsg = sanitizedMsg.split(p).join('');
  }
  return /\b(?:database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED)\b/i.test(
    sanitizedMsg,
  );
}

const ACTIVE_BOOTSTRAP_LOCK_DBS = new Set<DatabaseSync>();

/**
 * Node 24 내장 `node:sqlite`(`DatabaseSync`)의 OS 커널 파일 잠금(`PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;` + 실제 쓰기 잠금 고정)을 사용해
 * `stateDir/container-bootstrap.lock.sqlite`에 PID 네임스페이스와 무관하고 `SIGKILL` 시 커널이 자동 회수하는 배타 락을 획득한다.
 * 다른 프로세스·커넥션이 이미 락을 보유 중이면 즉시(`busy_timeout = 0`) `CONTAINER_BOOTSTRAP_LOCK_HELD`로 Fail-Closed 중단한다.
 */
export function acquireExclusiveContainerBootstrapLock(
  stateDir: string,
  expectedUid: number | null = null,
  expectedGid: number | null = null,
): ExclusiveContainerBootstrapLockHandle {
  const lockPath = join(stateDir, CONTAINER_BOOTSTRAP_LOCK_FILENAME);
  const prevUmask = process.platform !== 'win32' ? process.umask(0o077) : null;
  let lockDb: DatabaseSync | null = null;
  try {
    for (const suffix of SQLITE_SIDECARS) {
      const candidate = `${lockPath}${suffix}`;
      const st = lstatSync(candidate, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          '부트스트랩 커널 배타 락 파일(container-bootstrap.lock.sqlite) 또는 저널이 일반 파일이 아니거나 심볼릭 링크입니다.',
        );
      }
      if (st.nlink !== 1) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
          '부트스트랩 커널 배타 락 파일(container-bootstrap.lock.sqlite)에 다중 하드링크는 허용되지 않습니다.',
        );
      }
      if (
        (expectedUid !== null && st.uid !== expectedUid) ||
        (expectedGid !== null && st.gid !== expectedGid)
      ) {
        throw new ContainerBootstrapError(
          'CONTAINER_UID_GID_INVALID',
          '부트스트랩 커널 배타 락 파일(container-bootstrap.lock.sqlite)의 UID/GID가 실행 사용자와 일치하지 않습니다.',
        );
      }
      if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_PERMISSION_INVALID',
          '부트스트랩 커널 배타 락 파일(container-bootstrap.lock.sqlite)에 그룹/타인 접근 권한이 허용되어 있습니다(0600 필수).',
        );
      }
    }

    lockDb = new DatabaseSync(lockPath);
    lockDb.exec('PRAGMA busy_timeout = 0;');
    lockDb.exec('PRAGMA journal_mode = DELETE;');
    lockDb.exec('PRAGMA locking_mode = EXCLUSIVE;');
    lockDb.exec(
      "BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS _gon_bootstrap_lock (id INTEGER PRIMARY KEY, acquired_at TEXT NOT NULL); REPLACE INTO _gon_bootstrap_lock (id, acquired_at) VALUES (1, datetime('now'));",
    );

    for (const suffix of ['', '-journal'] as const) {
      const target = `${lockPath}${suffix}`;
      const postStat = lstatSync(target, { throwIfNoEntry: false });
      if (!postStat) {
        if (suffix === '') {
          throw new ContainerBootstrapError(
            'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
            '부트스트랩 커널 배타 락 파일 획득 직후 메타데이터 검증에 실패했습니다.',
          );
        }
        continue;
      }
      if (postStat.isSymbolicLink() || !postStat.isFile() || postStat.nlink !== 1) {
        throw new ContainerBootstrapError(
          'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
          '부트스트랩 커널 배타 락 파일 또는 저널 메타데이터 검증에 실패했습니다.',
        );
      }
      if (process.platform !== 'win32' && (postStat.mode & 0o777) !== 0o600) {
        chmodSync(target, 0o600);
      }
    }
  } catch (err) {
    if (lockDb !== null) {
      try {
        lockDb.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      try {
        lockDb.close();
      } catch {
        // ignore close error
      }
      lockDb = null;
    }
    if (err instanceof ContainerBootstrapError) {
      throw err;
    }
    if (
      isSqliteBusyOrLockedError(err, [
        lockPath,
        ...SQLITE_ONLY_SIDECARS.map((s) => `${lockPath}${s}`),
        stateDir,
      ])
    ) {
      throw new ContainerBootstrapError(
        'CONTAINER_BOOTSTRAP_LOCK_HELD',
        '동일 stateDir에서 다른 컨테이너 부트스트랩 커널 배타 락(container-bootstrap.lock.sqlite)이 보유 중이어서 기동을 차단했습니다.',
      );
    }
    throw new ContainerBootstrapError(
      'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
      '부트스트랩 커널 배타 락(container-bootstrap.lock.sqlite) 파일시스템·권한 또는 I/O 오류가 발생해 기동을 차단했습니다.',
    );
  } finally {
    if (prevUmask !== null) {
      process.umask(prevUmask);
    }
  }

  const activeLockDb = lockDb;
  // 비동기 await 구간 중 V8 GC가 DatabaseSync 핸들을 조기 회수해 커널 fcntl 잠금이 풀리는 것을 원천 차단
  ACTIVE_BOOTSTRAP_LOCK_DBS.add(activeLockDb);
  let released = false;
  return {
    lockPath,
    release: () => {
      if (released) return;
      released = true;
      ACTIVE_BOOTSTRAP_LOCK_DBS.delete(activeLockDb);
      try {
        activeLockDb.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      try {
        activeLockDb.close();
      } catch {
        // ignore close error
      }
    },
  };
}

interface InternalBootstrapResult {
  readonly mode: ContainerRuntimeMode;
  readonly fixedPaths: FixedContainerPaths;
  readonly verifiedFingerprints: readonly SqliteFamilyGenerationFingerprint[];
  readonly bootstrapLock: ExclusiveContainerBootstrapLockHandle | null;
  readonly livePaperMachineAuth: MachineAuthConfig | null;
  readonly livePaperWebhookConfig: VerifiedAlertWebhookEnvConfig | null;
  readonly isFirstLivePaperBoot: boolean;
}

function mapProdAuthErrorToContainerError(err: unknown): ContainerBootstrapError {
  if (err instanceof ContainerBootstrapError) {
    return err;
  }
  if (err instanceof ProdBootstrapError) {
    if (err.code === 'AUTH_FILE_SYMLINK_FORBIDDEN') {
      return new ContainerBootstrapError('CONTAINER_STORAGE_SYMLINK_FORBIDDEN', err.message);
    }
    if (err.code === 'AUTH_FILE_PERMISSION_INVALID') {
      return new ContainerBootstrapError('CONTAINER_STORAGE_PERMISSION_INVALID', err.message);
    }
    if (err.code === 'AUTH_FILE_UID_MISMATCH') {
      return new ContainerBootstrapError('CONTAINER_UID_GID_INVALID', err.message);
    }
    if (err.code === 'INLINE_INFISICAL_SECRET_FORBIDDEN') {
      return new ContainerBootstrapError('LIVE_PAPER_SECRET_ENV_FORBIDDEN', err.message);
    }
    return new ContainerBootstrapError('LIVE_PAPER_AUTH_FILE_INVALID', err.message);
  }
  return new ContainerBootstrapError(
    'LIVE_PAPER_AUTH_FILE_INVALID',
    '컨테이너 머신 인증 파일(/app/secrets/infisical-auth.json) 검증에 실패했습니다.',
  );
}

function verifyExistingLivePaperBootMarkerReadOnly(params: {
  markerPath: string;
  expectedUid: number | null;
  expectedGid: number | null;
  expectedIdentity: LivePaperLedgerIdentitySnapshot;
}): boolean {
  const { markerPath, expectedUid, expectedGid, expectedIdentity } = params;
  const st = lstatSync(markerPath, { bigint: true, throwIfNoEntry: false });
  if (!st) {
    return false;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
      'live_paper 부팅 마커 파일(.gon-stock03-live-paper-boot.json)이 일반 파일이 아니거나 심볼릭 링크입니다.',
    );
  }
  if (st.nlink !== 1n) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
      'live_paper 부팅 마커 파일에 다중 하드링크(nlink !== 1)는 허용되지 않습니다.',
    );
  }
  if (
    (expectedUid !== null && Number(st.uid) !== expectedUid) ||
    (expectedGid !== null && Number(st.gid) !== expectedGid)
  ) {
    throw new ContainerBootstrapError(
      'CONTAINER_UID_GID_INVALID',
      'live_paper 부팅 마커 파일의 UID/GID가 컨테이너 실행 사용자와 일치하지 않습니다.',
    );
  }
  if (process.platform !== 'win32' && Number(st.mode & 0o777n) !== 0o600) {
    throw new ContainerBootstrapError(
      'CONTAINER_STORAGE_PERMISSION_INVALID',
      'live_paper 부팅 마커 파일 권한은 정확히 0600이어야 합니다.',
    );
  }
  if (st.size <= 0n || st.size > BigInt(MAX_DEMO_MARKER_BYTES)) {
    // 0바이트 부분 파일 또는 비정상 크기는 완료로 인정하지 않고 첫 기동 disarm을 강제한다.
    return false;
  }

  let fd: number;
  try {
    fd = openSync(markerPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        'live_paper 부팅 마커 파일 열기 시 심볼릭 링크(ELOOP)가 감지되었습니다.',
      );
    }
    return false;
  }

  let rawContent: string;
  try {
    const fdSt = fstatSync(fd, { bigint: true });
    if (!fdSt.isFile() || fdSt.dev !== st.dev || fdSt.ino !== st.ino) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        'live_paper 부팅 마커 파일 열기 중 파일 교체가 감지되었습니다.',
      );
    }
    if (fdSt.nlink !== 1n) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
        'live_paper 부팅 마커 파일에 다중 하드링크가 감지되었습니다.',
      );
    }
    if (
      (expectedUid !== null && Number(fdSt.uid) !== expectedUid) ||
      (expectedGid !== null && Number(fdSt.gid) !== expectedGid)
    ) {
      throw new ContainerBootstrapError(
        'CONTAINER_UID_GID_INVALID',
        'live_paper 부팅 마커 파일 FD 소유자(UID/GID)가 컨테이너 실행 사용자와 일치하지 않습니다.',
      );
    }
    if (process.platform !== 'win32' && Number(fdSt.mode & 0o777n) !== 0o600) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_PERMISSION_INVALID',
        'live_paper 부팅 마커 파일 FD 권한은 정확히 0600이어야 합니다.',
      );
    }
    if (fdSt.size <= 0n || fdSt.size > BigInt(MAX_DEMO_MARKER_BYTES)) {
      return false;
    }
    const buf = Buffer.alloc(Number(fdSt.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    rawContent = buf.subarray(0, offset).toString('utf8');
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    // 손상·부분 JSON 마커는 절대 완료로 인정하지 않는다(첫 기동 disarm 재적용).
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.schema !== LIVE_PAPER_BOOT_MARKER_SCHEMA ||
    obj.mode !== 'live_paper' ||
    obj.completed !== true ||
    typeof obj.ledgerInstanceId !== 'string' ||
    !UUID_V4_LOWER_RE.test(obj.ledgerInstanceId) ||
    typeof obj.workspaceDbDevIno !== 'string' ||
    obj.workspaceDbDevIno.length === 0 ||
    typeof obj.schemaVersion !== 'number' ||
    !Number.isInteger(obj.schemaVersion) ||
    obj.schemaVersion < 1 ||
    typeof obj.initializedAt !== 'string' ||
    !Number.isFinite(Date.parse(obj.initializedAt))
  ) {
    return false;
  }

  if (
    expectedIdentity.ledgerInstanceId === null ||
    expectedIdentity.schemaVersion === null ||
    obj.ledgerInstanceId !== expectedIdentity.ledgerInstanceId ||
    obj.workspaceDbDevIno !== expectedIdentity.workspaceDbDevIno ||
    obj.schemaVersion !== expectedIdentity.schemaVersion
  ) {
    // 기존 stateDir을 유지한 채 다른 원장으로 재이관된 경우 첫 기동 disarm을 재강제한다.
    return false;
  }

  return true;
}

function commitLivePaperFirstBootMarkerAtomic(params: {
  markerPath: string;
  ledgerInstanceId: string;
  workspaceDbDevIno: string;
  schemaVersion: number;
}): void {
  const { markerPath, ledgerInstanceId, workspaceDbDevIno, schemaVersion } = params;
  const existing = lstatSync(markerPath, { bigint: true, throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        'live_paper 부팅 마커 대상 경로가 일반 파일이 아니거나 심볼릭 링크입니다.',
      );
    }
    if (existing.nlink !== 1n) {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
        '기존 live_paper 부팅 마커 파일에 다중 하드링크가 감지되어 교체를 차단했습니다.',
      );
    }
  }

  const payload = `${JSON.stringify({
    schema: LIVE_PAPER_BOOT_MARKER_SCHEMA,
    mode: 'live_paper',
    completed: true,
    ledgerInstanceId,
    workspaceDbDevIno,
    schemaVersion,
    initializedAt: new Date().toISOString(),
  })}\n`;
  const bytes = Buffer.from(payload, 'utf8');
  const tempPath = `${markerPath}.tmp-${process.pid}-${randomUUID().toLowerCase()}`;
  let committed = false;

  const fd = openSync(
    tempPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG,
    0o600,
  );
  try {
    try {
      if (process.platform !== 'win32') {
        fchmodSync(fd, 0o600);
      }
      let written = 0;
      while (written < bytes.length) {
        written += writeSync(fd, bytes, written, bytes.length - written);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, markerPath);
    committed = true;
    try {
      const dirFd = openSync(dirname(markerPath), fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // 디렉터리 fsync 미지원 파일시스템에서는 파일 fsync + 원자적 rename으로 보장
    }
  } finally {
    if (!committed) {
      try {
        unlinkSync(tempPath);
      } catch {
        // ignore temp cleanup error
      }
    }
  }
}

function bootstrapContainerEnvironmentInternal(
  options: BootstrapContainerEnvironmentOptions = {},
  keepBootstrapLockHeld = false,
): InternalBootstrapResult {
  const env = options.env ?? process.env;

  // =========================================================================
  // PHASE 1: 100% 읽기 전용 검증 (원본 디렉터리에 어떠한 mkdir / chmod / 파일 생성 / DB 직접 열기 / 외부 네트워크 호출도 금지!)
  // =========================================================================

  // 1) GON_STOCK_CONTAINER_MODE 엄격 검증 ('demo' 기본값 또는 명시적 'live_paper'만 허용)
  const rawMode = env.GON_STOCK_CONTAINER_MODE;
  let mode: ContainerRuntimeMode;
  if (rawMode === undefined || rawMode === 'demo') {
    mode = 'demo';
  } else if (rawMode === 'live_paper') {
    mode = 'live_paper';
  } else {
    throw new ContainerBootstrapError(
      'CONTAINER_MODE_FORBIDDEN',
      '컨테이너 기동은 GON_STOCK_CONTAINER_MODE=demo(기본값) 또는 live_paper만 허용됩니다.',
    );
  }

  const fixedPaths =
    options.containerRootForTest !== undefined
      ? resolveFixedContainerPaths(options.containerRootForTest)
      : FIXED_CONTAINER_PATHS;

  // 2) 시작 환경변수 내 사전 주입 시크릿·오버라이드·비인가 프록시 전면 차단 (/proc/PID/environ 0건 보장)
  const forbiddenKeys = collectForbiddenDemoEnvKeys(env);
  if (forbiddenKeys.length > 0) {
    throw new ContainerBootstrapError(
      mode === 'demo' ? 'DEMO_MODE_SECRET_FORBIDDEN' : 'LIVE_PAPER_SECRET_ENV_FORBIDDEN',
      mode === 'demo'
        ? `1단계 DEMO 컨테이너에서는 시크릿·외부 연동 환경변수(${forbiddenKeys.join(', ')})를 설정할 수 없습니다.`
        : `2단계 live_paper 컨테이너 시작 환경(/proc/PID/environ)에는 INFISICAL_*·KIS_*·외부 API/장전 오버라이드 환경변수(${forbiddenKeys.join(', ')})를 사전 주입할 수 없습니다(/app/secrets/infisical-auth.json 고정 경로 인프로세스 주입 전용).`,
    );
  }
  if (mode === 'demo' && env !== process.env) {
    const processForbiddenKeys = collectForbiddenDemoEnvKeys(process.env);
    if (processForbiddenKeys.length > 0) {
      throw new ContainerBootstrapError(
        'DEMO_MODE_SECRET_FORBIDDEN',
        `1단계 DEMO 컨테이너 실행 프로세스(process.env)에 금지된 환경변수(${processForbiddenKeys.join(', ')})가 남아 있습니다.`,
      );
    }
  }
  if (mode === 'live_paper') {
    const proxyKeys = findForbiddenProxyEnvKeys(env);
    if (proxyKeys.length > 0) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_PROXY_FORBIDDEN',
        `2단계 live_paper 컨테이너에서는 외부 프록시 환경변수(${proxyKeys.map(sanitizeEnvKeyForLog).join(', ')})를 사용할 수 없습니다.`,
      );
    }
    if (env === process.env) {
      const procProxyKeys = findForbiddenProxyEnvKeys(process.env);
      if (procProxyKeys.length > 0) {
        throw new ContainerBootstrapError(
          'LIVE_PAPER_PROXY_FORBIDDEN',
          `2단계 live_paper 컨테이너 실행 프로세스에 외부 프록시 환경변수(${procProxyKeys.map(sanitizeEnvKeyForLog).join(', ')})가 존재합니다.`,
        );
      }
    }
  } else {
    assertNoInfisicalAuthFilesPresent(
      env,
      options.containerRootForTest === undefined,
      fixedPaths,
    );
    assertNoDemoSecretsMountPresentEarly({
      fixedPaths,
      readMountInfo: options.readMountInfo,
    });
  }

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
  const symlinkCheckPaths = [
    fixedPaths.containerRoot,
    fixedPaths.dataDir,
    fixedPaths.demoMarkerPath,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.livePaperBootMarkerPath,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
    fixedPaths.warehouseDbPath,
    fixedPaths.secretsDir,
    fixedPaths.infisicalAuthFilePath,
    fixedPaths.alertWebhookEnvPath,
  ];
  for (const targetPath of symlinkCheckPaths) {
    try {
      assertNoSymlinkInChain(targetPath);
    } catch {
      throw new ContainerBootstrapError(
        'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
        '컨테이너 저장소 경로 또는 상위 디렉터리 체인에 심볼릭 링크는 허용되지 않습니다.',
      );
    }
  }

  // 8) /proc/self/mountinfo 기반 필수 마운트(DEMO 5대 + /app/secrets 금지, live_paper 6대 + /app/secrets:ro 필수) 확인 및 호스트 실원장 바인드 소스 차단
  const requireAllMounts = options.allowUnmountedTargetsForTest !== true;
  validateContainerMountInfo({
    fixedPaths,
    env,
    readMountInfo: options.readMountInfo,
    requireAllFiveMounts: requireAllMounts,
    mode,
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
    ...(mode === 'live_paper' ? [fixedPaths.secretsDir] : []),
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

  // 10) 필수 마운트 디렉터리(DEMO 5대 / live_paper 6대 및 기존 account-leases) 읽기 전용 검사 — 자동 chmod / mkdir 절대 금지!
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
    ...(mode === 'live_paper'
      ? [{ path: fixedPaths.secretsDir, label: 'CONTAINER_SECRETS_DIR' }]
      : []),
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
    ...(mode === 'live_paper' ? [fixedPaths.secretsDir] : []),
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

  // 12) TMPDIR 비중첩 선검증 및 SQLite 원장 양방향 격리·무결성 검사
  const tmpForbiddenDirs = [
    fixedPaths.dataDir,
    fixedPaths.backupDir,
    fixedPaths.stateDir,
    fixedPaths.accountLeaseDir,
    fixedPaths.aiAlphaDir,
    fixedPaths.warehouseDir,
    fixedPaths.secretsDir,
    ...buildProtectedHostMountTargets(env),
  ];
  assertSafeContainerTmpDir({
    env,
    forbiddenDirs: tmpForbiddenDirs,
    boundaryRoot: fixedPaths.containerRoot,
  });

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

  const existingMarkerStat = lstatSync(fixedPaths.demoMarkerPath, { throwIfNoEntry: false });
  if (mode === 'live_paper' && existingMarkerStat) {
    throw new ContainerBootstrapError(
      'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN',
      '2단계 live_paper 컨테이너에 DEMO 원장 마커(.gon-stock03-demo-ledger.json)가 존재하여 인증·쓰기·리스너 기동 전 즉시 차단했습니다.',
    );
  }

  const wsFamily = inspectDbFamilyReadOnly(workspaceDbPath, WORKSPACE_DB_FILENAME, true);
  const resFamily = inspectDbFamilyReadOnly(researchDbPath, RESEARCH_DB_FILENAME, true);
  inspectDbFamilyReadOnly(fixedPaths.warehouseDbPath, 'alpha-warehouse.sqlite', false);

  if (
    (!wsFamily.mainStat && wsFamily.sidecarCount > 0) ||
    (!resFamily.mainStat && resFamily.sidecarCount > 0)
  ) {
    throw new ContainerBootstrapError(
      mode === 'demo' ? 'DEMO_ORPHAN_SIDECAR_FORBIDDEN' : 'LIVE_PAPER_ORPHAN_SIDECAR_FORBIDDEN',
      '메인 SQLite 원장 없이 -wal/-shm/-journal 사이드카만 단독으로 존재하여 기동을 차단했습니다.',
    );
  }

  if (
    (wsFamily.mainStat && wsFamily.mainStat.size <= 0) ||
    (resFamily.mainStat && resFamily.mainStat.size <= 0)
  ) {
    throw new ContainerBootstrapError(
      mode === 'demo'
        ? 'DEMO_INVALID_EMPTY_DB_FORBIDDEN'
        : 'LIVE_PAPER_INVALID_EMPTY_DB_FORBIDDEN',
      '0바이트 빈 SQLite 파일이 감지되어 기동을 차단했습니다.',
    );
  }

  const verifiedFingerprints: SqliteFamilyGenerationFingerprint[] = [];
  let livePaperMachineAuth: MachineAuthConfig | null = null;
  let livePaperWebhookConfig: VerifiedAlertWebhookEnvConfig | null = null;
  let hasPriorLivePaperBootMarker = false;

  if (mode === 'demo') {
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

      verifiedFingerprints.push(
        verifySqliteIntegrityAndOriginViaTempCopy({
          dbFilePath: workspaceDbPath,
          label: WORKSPACE_DB_FILENAME,
          expectedLedgerId: verifiedMarker.ledgerId,
          expectedCreatedAt: verifiedMarker.createdAt,
          expectedUid,
          expectedGid,
          env,
          forbiddenDirs: tmpForbiddenDirs,
          boundaryRoot: fixedPaths.containerRoot,
          onAfterMainDbCopyForTest: options.onAfterMainDbCopyForTest,
        }),
      );

      if (resFamily.mainStat) {
        verifiedFingerprints.push(
          verifySqliteIntegrityAndOriginViaTempCopy({
            dbFilePath: researchDbPath,
            label: RESEARCH_DB_FILENAME,
            expectedUid,
            expectedGid,
            env,
            forbiddenDirs: tmpForbiddenDirs,
            boundaryRoot: fixedPaths.containerRoot,
            onAfterMainDbCopyForTest: options.onAfterMainDbCopyForTest,
          }),
        );
      }
    }
  } else {
    // mode === 'live_paper'
    if (!wsFamily.mainStat) {
      throw new ContainerBootstrapError(
        'LIVE_PAPER_WORKSPACE_DB_MISSING',
        '2단계 live_paper 컨테이너 기동에는 사전 이관·검증된 기존 workspace.sqlite 원장이 필수입니다(빈 DB 자동 생성 금지).',
      );
    }

    // 원본 무변조 TMPDIR 사본에서 PRAGMA integrity_check 및 _gon_demo_ledger_origin 테이블 부재 확인
    const workspaceFp = verifySqliteIntegrityAndOriginViaTempCopy({
      dbFilePath: workspaceDbPath,
      label: WORKSPACE_DB_FILENAME,
      forbidDemoOriginTable: true,
      expectedUid,
      expectedGid,
      env,
      forbiddenDirs: tmpForbiddenDirs,
      boundaryRoot: fixedPaths.containerRoot,
      onAfterMainDbCopyForTest: options.onAfterMainDbCopyForTest,
    });
    verifiedFingerprints.push(workspaceFp);

    if (resFamily.mainStat) {
      verifiedFingerprints.push(
        verifySqliteIntegrityAndOriginViaTempCopy({
          dbFilePath: researchDbPath,
          label: RESEARCH_DB_FILENAME,
          forbidDemoOriginTable: true,
          expectedUid,
          expectedGid,
          env,
          forbiddenDirs: tmpForbiddenDirs,
          boundaryRoot: fixedPaths.containerRoot,
          onAfterMainDbCopyForTest: options.onAfterMainDbCopyForTest,
        }),
      );
    }

    hasPriorLivePaperBootMarker = verifyExistingLivePaperBootMarkerReadOnly({
      markerPath: fixedPaths.livePaperBootMarkerPath,
      expectedUid,
      expectedGid,
      expectedIdentity: workspaceFp.livePaperIdentity,
    });

    // 고정 상수 경로(/app/secrets/infisical-auth.json) 인프로세스 인증 파일 검증 (네트워크 호출 없음)
    try {
      livePaperMachineAuth = readStrictProductionMachineAuthFile({
        env,
        expectedUid,
        expectedGid,
        pinnedAuthFilePath: fixedPaths.infisicalAuthFilePath,
        requireSingleHardlink: true,
        ignoreEnvDomainFallback: true,
      });
    } catch (err) {
      throw mapProdAuthErrorToContainerError(err);
    }

    parseValidatedExternalHttpsOriginTuple(
      livePaperMachineAuth.domain,
      'Infisical domain',
      (_code, message) => new ContainerBootstrapError('LIVE_PAPER_AUTH_FILE_INVALID', message),
    );

    livePaperWebhookConfig = readOptionalLivePaperAlertWebhookEnvFile({
      filePath: fixedPaths.alertWebhookEnvPath,
      expectedUid,
      expectedGid,
    });
  }

  // =========================================================================
  // PHASE 2: 모든 읽기 전용 검증 통과 직후 최선두에서 커널 배타 락 획득 → 전 구간(초기화 · 세대 재확인 · Store 오픈) 보호
  // =========================================================================

  const bootstrapLock = acquireExclusiveContainerBootstrapLock(
    fixedPaths.stateDir,
    expectedUid,
    expectedGid,
  );
  let transferLockToCaller = false;
  try {
    if (mode === 'demo') {
      if (existingMarkerStat) {
        for (const fp of verifiedFingerprints) {
          assertSqliteFamilyMatchesGenerationFingerprint(fp);
        }
        if (!resFamily.mainStat) {
          for (const suffix of SQLITE_SIDECARS) {
            if (lstatSync(`${researchDbPath}${suffix}`, { throwIfNoEntry: false })) {
              throw new ContainerBootstrapError(
                'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
                '부트스트랩 락 획득 전 research.sqlite 파일군이 동시 생성되어 기동을 차단했습니다.',
              );
            }
          }
        }
      } else {
        if (lstatSync(fixedPaths.demoMarkerPath, { throwIfNoEntry: false })) {
          throw new ContainerBootstrapError(
            'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
            '부트스트랩 락 획득 전 DEMO 마커가 동시 생성되어 기동을 차단했습니다.',
          );
        }
        for (const basePath of [workspaceDbPath, researchDbPath]) {
          for (const suffix of SQLITE_SIDECARS) {
            if (lstatSync(`${basePath}${suffix}`, { throwIfNoEntry: false })) {
              throw new ContainerBootstrapError(
                'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
                '부트스트랩 락 획득 전 원장 디렉터리에 SQLite 파일이 동시 생성되어 기동을 차단했습니다.',
              );
            }
          }
        }
      }
    } else {
      if (lstatSync(fixedPaths.demoMarkerPath, { throwIfNoEntry: false })) {
        throw new ContainerBootstrapError(
          'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN',
          '부트스트랩 락 획득 시점에 DEMO 원장 마커가 감지되어 기동을 차단했습니다.',
        );
      }
      for (const fp of verifiedFingerprints) {
        assertSqliteFamilyMatchesGenerationFingerprint(fp);
      }
      if (!resFamily.mainStat) {
        for (const suffix of SQLITE_SIDECARS) {
          if (lstatSync(`${researchDbPath}${suffix}`, { throwIfNoEntry: false })) {
            throw new ContainerBootstrapError(
              'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
              '부트스트랩 락 획득 전 research.sqlite 파일군이 동시 생성되어 기동을 차단했습니다.',
            );
          }
        }
      }
      const lockedWorkspaceFp = verifiedFingerprints[0]!;
      hasPriorLivePaperBootMarker = verifyExistingLivePaperBootMarkerReadOnly({
        markerPath: fixedPaths.livePaperBootMarkerPath,
        expectedUid,
        expectedGid,
        expectedIdentity: lockedWorkspaceFp.livePaperIdentity,
      });
    }

    if (!accountLeaseAlreadyExists) {
      mkdirSync(fixedPaths.accountLeaseDir, { mode: 0o700 });
      const createdLeaseStat = lstatSync(fixedPaths.accountLeaseDir, { throwIfNoEntry: false });
      if (
        !createdLeaseStat ||
        createdLeaseStat.isSymbolicLink() ||
        !createdLeaseStat.isDirectory()
      ) {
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

    if (mode === 'demo' && !existingMarkerStat && !wsFamily.mainStat) {
      const sealedMarker = initializeFreshDemoLedgerWithOrigin(
        workspaceDbPath,
        fixedPaths.demoMarkerPath,
        {
          env,
          forbiddenDirs: tmpForbiddenDirs,
          boundaryRoot: fixedPaths.containerRoot,
        },
      );
      options.onAfterFreshDemoInitBeforeVerifyForTest?.(fixedPaths);
      verifiedFingerprints.push(
        verifySqliteIntegrityAndOriginViaTempCopy({
          dbFilePath: workspaceDbPath,
          label: WORKSPACE_DB_FILENAME,
          expectedLedgerId: sealedMarker.ledgerId,
          expectedCreatedAt: sealedMarker.createdAt,
          forbidExistingSidecars: true,
          expectedUid,
          expectedGid,
          env,
          forbiddenDirs: tmpForbiddenDirs,
          boundaryRoot: fixedPaths.containerRoot,
        }),
      );
    }

    options.onDuringPhase2UnderLockForTest?.(fixedPaths);

    for (const fp of verifiedFingerprints) {
      assertSqliteFamilyMatchesGenerationFingerprint(fp);
    }

    env.NODE_ENV = 'production';
    env.GON_STOCK_CONTAINER_MODE = mode;
    for (const [envKey, fixedVal] of pinnedEnvPairs) {
      env[envKey] = fixedVal;
    }

    const isFirstLivePaperBoot = mode === 'live_paper' && !hasPriorLivePaperBootMarker;

    if (keepBootstrapLockHeld) {
      transferLockToCaller = true;
      return {
        mode,
        fixedPaths,
        verifiedFingerprints,
        bootstrapLock,
        livePaperMachineAuth,
        livePaperWebhookConfig,
        isFirstLivePaperBoot,
      };
    }
    return {
      mode,
      fixedPaths,
      verifiedFingerprints,
      bootstrapLock: null,
      livePaperMachineAuth,
      livePaperWebhookConfig,
      isFirstLivePaperBoot,
    };
  } finally {
    if (!transferLockToCaller) {
      bootstrapLock.release();
    }
  }
}

/**
 * 컨테이너 실행 환경·모드·시크릿/마운트 격리·고정 저장소 경로·UID/GID·`mountinfo`·원장 출처·SQLite 사본 무결성을
 * 엄격한 2단계(Phase 1: 100% 읽기 전용 검증 → Phase 2: 커널 배타 락 하 초기화)로 부트스트랩한다.
 */
export function bootstrapContainerEnvironment(
  options: BootstrapContainerEnvironmentOptions = {},
): FixedContainerPaths {
  return bootstrapContainerEnvironmentInternal(options, false).fixedPaths;
}

export interface StartContainerServerOptions extends BootstrapContainerEnvironmentOptions {
  registerProcessSignals?: boolean;
  exitOnSignal?: boolean;
  silent?: boolean;
  /** `false`로 지정하면 `stop()` 이후에도 프로세스 아웃바운드 가드를 유지한다(기본 `true`: 테스트 격리용 종료 시 복원). */
  restoreNetworkGuardOnStop?: boolean;
  /** 단위 테스트 전용: 부트스트랩 사본 검증 직후 ~ 실제 `Store` 열기 직전 동시 변경 경합 시뮬레이션 훅. */
  onBeforeServerStoreOpenForTest?: (fixedPaths: FixedContainerPaths) => void;
  /** 단위 테스트 전용: `startConfiguredServer` 직후(트래픽 게이트 개방 전) 첫 기동 마커 커밋 실패 주입 훅. */
  onBeforeCommitLivePaperBootMarkerForTest?: (ctx: {
    readonly fixedPaths: FixedContainerPaths;
    readonly handle: ConfiguredServerHandle;
  }) => void;
  /** 단위 테스트 전용: `live_paper` Universal Auth 요청 타임아웃(ms). */
  livePaperRequestTimeoutMs?: number;
  /** 단위 테스트 전용: `live_paper` Universal Auth 재시도 지연 배열(ms). */
  livePaperRetryDelaysMs?: readonly number[];
  /** 단위 테스트 전용: `live_paper` 송신 가드의 DNS 리졸버 주입(공인 IP 검증은 100% 동일 실행). */
  livePaperDnsLookupForTest?: LivePaperDnsLookupFn;
  /** 단위 테스트 전용: `live_paper` 송신 가드의 커널 `connect` 직전 로컬 모의 서버 포트 매핑. */
  livePaperKernelConnectRewriteForTest?: InstallLivePaperOutboundGuardOptions['kernelConnectRewriteForTest'];
}

export interface ContainerServerHandle extends ConfiguredServerHandle {
  readonly uninstallOutboundGuard: () => void;
}

/**
 * 컨테이너 단일 Node 24 PID 내에서 `DEMO` 또는 `live_paper` 부트스트랩 검증·Phase 2 전 구간 커널 배타 락·
 * 송신 가드 선설치(transport 캡처 이전)·Universal Auth 인프로세스 비밀 주입·SQLite 세대 고정 확인을 수행한 뒤 서버를 기동한다.
 */
export async function startContainerServerInProcess(
  options: StartContainerServerOptions = {},
): Promise<ContainerServerHandle> {
  const env = options.env ?? process.env;
  const {
    mode,
    fixedPaths,
    verifiedFingerprints,
    bootstrapLock,
    livePaperMachineAuth,
    livePaperWebhookConfig,
    isFirstLivePaperBoot,
  } = bootstrapContainerEnvironmentInternal({ ...options, env }, true);
  const containerProbe = options.isContainerRuntime ?? (() => isContainerRuntime());

  let outboundGuard: { readonly uninstall: () => void } | null = null;
  let prevUmask: number | null = null;
  let handle: ConfiguredServerHandle | null = null;
  let trafficGateOpen = !(mode === 'live_paper' && isFirstLivePaperBoot);
  const preExistingFiles = new Set<string>();
  const allInjectedEnvKeys: string[] = [];

  try {
    const listenerConfig = resolveRuntimeListenerConfig(env, {
      strictProductionLoopback: true,
      disallowZeroPort: true,
      allowContainerBind: true,
      isContainerRuntime: containerProbe,
    });

    // transport 참조 캡처(fetchKisSecretsViaUniversalAuth · KisClient · Notifier · EtfPdf · Macro · WS) 이전에 송신 가드를 최우선 선설치!
    if (mode === 'demo') {
      outboundGuard = installDemoOutboundNetworkGuard();
    } else {
      outboundGuard = installLivePaperOutboundGuard({
        infisicalOrigin: livePaperMachineAuth?.domain,
        alertWebhookOrigin: livePaperWebhookConfig?.webhookOrigin ?? null,
        allowedLoopbackHttpPorts: listenerConfig.allowedPorts,
        dnsLookupForTest: options.livePaperDnsLookupForTest,
        kernelConnectRewriteForTest: options.livePaperKernelConnectRewriteForTest,
        createError: (code, message) => new ContainerBootstrapError(code, message),
      });

      if (livePaperWebhookConfig?.webhookUrl !== undefined) {
        env.GON_STOCK_ALERT_WEBHOOK_URL = livePaperWebhookConfig.webhookUrl;
        allInjectedEnvKeys.push('GON_STOCK_ALERT_WEBHOOK_URL');
      }
      if (livePaperWebhookConfig?.webhookFormat !== undefined) {
        env.GON_STOCK_ALERT_WEBHOOK_FORMAT = livePaperWebhookConfig.webhookFormat;
        allInjectedEnvKeys.push('GON_STOCK_ALERT_WEBHOOK_FORMAT');
      }

      try {
        const { injectedSecretKeys } = await injectVerifiedKisSecretsInProcess({
          env,
          machineAuth: livePaperMachineAuth!,
          // 가드 설치 직후의 globalThis.fetch를 그대로 전달하여 Infisical 통신까지 가드 하에서 수행
          transport: globalThis.fetch,
          requestTimeoutMs: options.livePaperRequestTimeoutMs,
          retryDelaysMs: options.livePaperRetryDelaysMs,
        });
        for (const k of injectedSecretKeys) {
          if (!allInjectedEnvKeys.includes(k)) {
            allInjectedEnvKeys.push(k);
          }
        }
      } catch (err) {
        if (err instanceof ContainerBootstrapError) {
          throw err;
        }
        if (err instanceof ProdBootstrapError) {
          const mappedCode: ContainerBootstrapErrorCode =
            err.code === 'KIS_CREDENTIALS_INVALID'
              ? 'LIVE_PAPER_KIS_CREDENTIALS_INVALID'
              : 'LIVE_PAPER_INFISICAL_FETCH_FAILED';
          throw new ContainerBootstrapError(mappedCode, redactSensitive(err.message, [], env));
        }
        throw new ContainerBootstrapError(
          'LIVE_PAPER_INFISICAL_FETCH_FAILED',
          'live_paper Infisical KIS 자격증명 조회 중 오류가 발생했습니다.',
        );
      }
      deleteAllInfisicalEnvInPlace(env);
    }

    options.onBeforeServerStoreOpenForTest?.(fixedPaths);
    for (const fp of verifiedFingerprints) {
      assertSqliteFamilyMatchesGenerationFingerprint(fp);
    }

    for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]) {
      for (const suffix of SQLITE_SIDECARS) {
        const candidate = join(fixedPaths.dataDir, `${dbName}${suffix}`);
        if (lstatSync(candidate, { throwIfNoEntry: false })) {
          preExistingFiles.add(candidate);
        }
      }
    }

    prevUmask = process.platform !== 'win32' ? process.umask(0o077) : null;
    handle = await startConfiguredServer({
      env,
      strictProductionLoopback: true,
      disallowZeroPort: true,
      allowContainerBind: true,
      isContainerRuntime: containerProbe,
      demoOfflineOnly: mode === 'demo',
      requireExistingPersistentDb: mode === 'live_paper',
      forceDisarmOnStartup: mode === 'live_paper' && isFirstLivePaperBoot,
      disableExternalCliSubprocess: true,
      isTrafficGateOpen: () => trafficGateOpen,
      registerProcessSignals: options.registerProcessSignals,
      exitOnSignal: options.exitOnSignal,
      silent: options.silent,
    });

    if (mode === 'live_paper' && isFirstLivePaperBoot) {
      const { ledgerInstanceId, schemaVersion } = handle.store.ensureLivePaperLedgerIdentity();
      const wsStatNow = lstatSync(join(fixedPaths.dataDir, WORKSPACE_DB_FILENAME), {
        bigint: true,
      });
      const workspaceDbDevIno = `${wsStatNow.dev.toString()}:${wsStatNow.ino.toString()}`;
      options.onBeforeCommitLivePaperBootMarkerForTest?.({ fixedPaths, handle });
      commitLivePaperFirstBootMarkerAtomic({
        markerPath: fixedPaths.livePaperBootMarkerPath,
        ledgerInstanceId,
        workspaceDbDevIno,
        schemaVersion,
      });
      trafficGateOpen = true;
    }
  } catch (err) {
    if (handle !== null) {
      const startedHandle = handle;
      handle = null;
      try {
        await startedHandle.stop();
      } catch {
        // 1차 부트스트랩 오류 보존을 위해 정리 중 2차 종료 오류는 삼킨다
      }
    }
    for (const key of allInjectedEnvKeys) {
      delete env[key];
    }
    deleteAllInfisicalEnvInPlace(env);
    if (prevUmask !== null) {
      process.umask(prevUmask);
    }
    outboundGuard?.uninstall();
    throw err;
  } finally {
    bootstrapLock?.release();
  }

  const startedServerHandle = handle!;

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

  const guardToRestore = outboundGuard!;
  const umaskToRestore = prevUmask;
  const restoreOnStop = options.restoreNetworkGuardOnStop !== false;
  const rawStop = startedServerHandle.stop;
  const wrappedStop: ConfiguredServerHandle['stop'] = async () => {
    try {
      return await rawStop();
    } finally {
      if (restoreOnStop) {
        for (const key of allInjectedEnvKeys) {
          delete env[key];
        }
        deleteAllInfisicalEnvInPlace(env);
        if (umaskToRestore !== null) {
          process.umask(umaskToRestore);
        }
        guardToRestore.uninstall();
      }
    }
  };

  return {
    ...startedServerHandle,
    stop: wrappedStop,
    uninstallOutboundGuard: guardToRestore.uninstall,
  };
}

export interface InspectContainerAppProcEnvironOptions {
  /** 검사할 `/proc` 루트 디렉터리(기본 `'/proc'`, 테스트용 모의 proc 트리 주입 지원). */
  readonly procRoot?: string;
  /** 현재 검사기 프로세스 자신의 PID(기본 `process.pid`, 앱 PID 후보에서 제외). */
  readonly selfPid?: number;
  /** 앱 엔트리포인트 스크립트 매칭 정규식(기본 `/(?:^|\/)scripts\/start-container\.ts$/`). */
  readonly appEntrypointPattern?: RegExp;
}

export interface InspectContainerAppProcEnvironResult {
  readonly appPids: readonly number[];
  readonly inspectedEnvironPaths: readonly string[];
}

/**
 * `init: true` 컨테이너(`PID 1` = `tini` / `docker-init`) 환경에서 `/proc/[0-9]* /cmdline`을 전수 순회해
 * 실제 실행 중인 Node 앱 프로세스(`scripts/start-container.ts`) PID를 식별하고,
 * `/proc/<app_pid>/environ`(및 `/proc/1/environ`, `/proc/self/environ`) 내 시크릿 환경변수 키가 `0건`인지 검증한다.
 * - 실제 앱 PID를 1개도 찾지 못하면 즉시 Fail-Closed(`APP_PID_NOT_FOUND`) 예외를 던진다.
 * - 환경변수 값은 절대 파싱·출력하지 않고 오직 키 이름만 대조한다.
 */
export function assertZeroSecretsInContainerAppProcEnviron(
  options: InspectContainerAppProcEnvironOptions = {},
): InspectContainerAppProcEnvironResult {
  const procRoot = resolve(options.procRoot ?? '/proc');
  const selfPid = options.selfPid ?? process.pid;
  const appPattern = options.appEntrypointPattern ?? /(?:^|\/)scripts\/start-container\.ts$/;

  let procEntries: string[];
  try {
    procEntries = readdirSync(procRoot);
  } catch {
    throw new Error(`[PROC_UNREADABLE] ${procRoot} 디렉터리를 읽을 수 없습니다.`);
  }

  const appPids: number[] = [];
  for (const name of procEntries) {
    if (!/^[1-9]\d*$/.test(name)) continue;
    const pid = Number(name);
    // init: true 컨테이너의 PID 1(docker-init / tini 슈퍼바이저) 및 검사 프로세스 자신은 앱 후보에서 제외한다.
    if (!Number.isSafeInteger(pid) || pid === 1 || pid === selfPid) continue;
    let rawCmdline: string;
    try {
      rawCmdline = readFileSync(join(procRoot, name, 'cmdline'), 'utf8');
    } catch {
      continue;
    }
    const argv = rawCmdline.split('\0').filter((tok) => tok.length > 0);
    if (argv.length === 0) continue;
    const exeBase = posix.basename(argv[0]!.replace(/\\/g, '/')).toLowerCase();
    if (
      exeBase === 'docker-init' ||
      exeBase === 'tini' ||
      exeBase.startsWith('docker-init-') ||
      exeBase.startsWith('tini-') ||
      (exeBase !== 'node' && exeBase !== 'nodejs')
    ) {
      continue;
    }
    const isEvalOneLiner =
      argv.includes('-e') ||
      argv.includes('--eval') ||
      argv.includes('-p') ||
      argv.includes('--print');
    if (isEvalOneLiner) continue;
    if (argv.slice(1).some((tok) => appPattern.test(tok))) {
      appPids.push(pid);
    }
  }
  appPids.sort((a, b) => a - b);

  if (appPids.length === 0) {
    throw new Error(
      `[APP_PID_NOT_FOUND] ${procRoot}/[0-9]*/cmdline에서 실행 중인 scripts/start-container.ts 앱 프로세스 PID를 찾지 못했습니다.`,
    );
  }

  const targetEnvironPaths: Array<{ path: string; required: boolean }> = [
    { path: join(procRoot, '1', 'environ'), required: false },
    { path: join(procRoot, 'self', 'environ'), required: false },
    ...appPids.map((pid) => ({ path: join(procRoot, String(pid), 'environ'), required: true })),
  ];

  const seenPaths = new Set<string>();
  const inspectedEnvironPaths: string[] = [];

  for (const item of targetEnvironPaths) {
    if (seenPaths.has(item.path)) continue;
    seenPaths.add(item.path);

    let rawEnv: string;
    try {
      rawEnv = readFileSync(item.path, 'utf8');
    } catch {
      if (item.required) {
        throw new Error(
          `[APP_ENVIRON_UNREADABLE] 앱 프로세스 환경 파일(${item.path})을 읽지 못해 Fail-Closed 중단했습니다.`,
        );
      }
      continue;
    }
    inspectedEnvironPaths.push(item.path);

    const leakedKeys: string[] = [];
    for (const entry of rawEnv.split('\0')) {
      if (!entry) continue;
      const eqIdx = entry.indexOf('=');
      const rawKey = eqIdx >= 0 ? entry.slice(0, eqIdx) : entry;
      if (isForbiddenDemoEnvKey(rawKey)) {
        leakedKeys.push(sanitizeEnvKeyForLog(rawKey));
      }
    }
    if (leakedKeys.length > 0) {
      const uniqueSorted = [...new Set(leakedKeys)].sort();
      throw new Error(
        `[ENVIRON_SECRET_KEY_LEAKED] ${item.path}에서 금지된 시크릿·오버라이드 키(${uniqueSorted.join(', ')})가 감지되었습니다.`,
      );
    }
  }

  return {
    appPids,
    inspectedEnvironPaths,
  };
}

export function formatSafeContainerStartupError(
  err: unknown,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (err instanceof ContainerBootstrapError) {
    return `[ContainerStartupBlocked:${err.code}] ${redactSensitive(err.message, [], env)}`;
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
    const formatted = formatSafeContainerStartupError(err, process.env);
    deleteAllInfisicalEnvInPlace(process.env);
    console.error(formatted);
    process.exitCode = 1;
    process.exit(1);
  }
}
