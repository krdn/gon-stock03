/**
 * 1단계 로컬 상시 운영 부트스트랩 · 장후 1명령 배포 · 무원장 코드 롤백 · 비상 원장 복원 CLI (`scripts/prod-ctl.ts`).
 *
 * 아키텍처 핵심 결정 — 심볼릭 링크 0건(`active` / `previous` 실제 디렉터리 원자적 교체):
 * - 저장소 내 `server/backup.ts:283`(`assertNoSymlinkInChain`) 및 `scripts/research-export.ts:387` 등이
 *   루트부터 대상까지의 전체 경로 체인에서 `lstatSync`로 심볼릭 링크를 즉시 거부하므로,
 *   `current -> releases/<sha>` 심볼릭 링크 대신 실제 디렉터리(`~/srv/gon-stock03/active` · `previous`, `0700`)의
 *   원자적 `rename` 교체 구조를 사용한다.
 * - 영속 SQLite 원장(`~/.local/share/gon-stock03/data`, `0700`)은 코드 릴리스 폴더 외부에 물리 분리되어
 *   배포·코드 롤백 시 라이브 SQLite 파일을 단 1바이트도 덮어쓰지 않는다.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { backup as sqliteOnlineBackup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  ACCOUNT_LEASES_DB_FILENAME,
  assertNoSymlinkInChain,
  RESEARCH_DB_FILENAME,
  RESEARCH_REQUIRED_TABLES,
  runSqliteBackup,
  validateSnapshotName,
  verifySqliteBackup,
  WORKSPACE_DB_FILENAME,
  WORKSPACE_REQUIRED_TABLES,
} from '../server/backup.ts';
import { redactSensitive } from '../server/redact.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import { Store } from '../server/store.ts';
import {
  checkCalendarFreshness,
  isCalendarSnapshotFresh,
  isKrxTradingDay,
} from '../shared/krx-calendar.ts';

export const PROD_SERVICE_UNIT = 'gon-stock03.service';
export const RELEASE_META_FILENAME = '.release-meta.json';
/**
 * 배포·롤백 기동 후 기본 헬스체크 대기 여유 (`30회 × 1,000ms = 30초`).
 * Infisical 일시 타임아웃(10초) + 백오프 재시도 + 콜드 스타트 지연 시 불필요한 자동 롤백을 방지한다.
 */
export const DEFAULT_HEALTHCHECK_RETRIES = 30;
export const DEFAULT_HEALTHCHECK_RETRY_DELAY_MS = 1_000;
const SQLITE_SIDECAR_ONLY = ['-wal', '-shm', '-journal'] as const;
const SQLITE_ALL_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

const NON_TERMINAL_ORDER_STATUSES = new Set([
  'sending',
  'unknown',
  'open',
  'submitted',
  'accepted',
  'partial',
  'cancelling',
  'revising',
]);

export const SAFE_DEPLOY_AUTOPILOT_PHASES: ReadonlySet<string> = new Set([
  'disarmed',
  'post_close_done',
  'restricted_disabled',
  'halted',
]);

const KNOWN_SYSTEMCTL_STATES: ReadonlySet<string> = new Set([
  'active',
  'reloading',
  'inactive',
  'failed',
  'activating',
  'deactivating',
  'maintenance',
]);

export type ProdCtlSubcommand = 'status' | 'init' | 'deploy' | 'rollback' | 'restore';

export type ProdCtlErrorCode =
  | 'INVALID_ARGS'
  | 'SYMLINK_FORBIDDEN'
  | 'PERMISSION_INVALID'
  | 'LOCK_CONTENTION'
  | 'CALENDAR_STALE_OR_INVALID'
  | 'KRX_TRADING_HOURS_BLOCKED'
  | 'OFFLINE_FLAG_MISMATCH'
  | 'LIVE_STATE_UNREACHABLE'
  | 'LIVE_AUTOPILOT_ARMED'
  | 'LIVE_TRADING_PHASE_ACTIVE'
  | 'LIVE_UNSETTLED_ORDERS'
  | 'LIVE_OPEN_BROKER_ORDERS'
  | 'INIT_ALREADY_EXISTS'
  | 'INIT_SOURCE_INVALID'
  | 'INIT_SERVICE_NOT_STOPPED'
  | 'GIT_TARGET_INVALID'
  | 'SECRET_FILE_DETECTED'
  | 'REHEARSAL_ROW_COUNT_MISMATCH'
  | 'STAGING_BUILD_FAILED'
  | 'RELEASE_SWAP_FAILED'
  | 'PREVIOUS_RELEASE_MISSING'
  | 'DEPLOY_METADATA_MISSING_OR_CORRUPT'
  | 'SCHEMA_INCOMPATIBLE_FOR_ROLLBACK'
  | 'HEALTHCHECK_FAILED_AUTO_ROLLED_BACK'
  | 'AUTO_ROLLBACK_HEALTHCHECK_FAILED'
  | 'HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED'
  | 'HEALTHCHECK_FAILED'
  | 'RESTORE_CONFIRMATION_REQUIRED'
  | 'RESTORE_SERVICE_NOT_STOPPED';

export class ProdCtlError extends Error {
  readonly code: ProdCtlErrorCode;
  readonly warnings?: readonly string[];

  constructor(
    code: ProdCtlErrorCode,
    message: string,
    options?: { warnings?: readonly string[]; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ProdCtlError';
    this.code = code;
    if (options?.warnings && options.warnings.length > 0) {
      this.warnings = [...options.warnings];
    }
  }
}

export interface ProdLayoutPaths {
  homeDir: string;
  srvRoot: string;
  activeDir: string;
  previousDir: string;
  lastDeployPath: string;
  dataDir: string;
  stateRoot: string;
  backupDir: string;
  rehearsalRoot: string;
  accountLeasesDir: string;
  kisIpcDir: string;
  prodOpsLockPath: string;
  kisLockPath: string;
  configDir: string;
  primaryPort: number;
  compatPort: number;
}

export interface LastDeployMetadata {
  schemaVersion: 1;
  previousSha: string | null;
  activeSha: string;
  preDeployBackupSnapshot: string;
  preSchemaUserVersion: number;
  preWorkspaceSchemaVersion?: number | null;
  preWorkspaceSchemaHash?: string;
  preResearchUserVersion?: number | null;
  preResearchSchemaHash?: string | null;
  preSchemaHash: string;
  deployedAt: string;
  rolledBackAt?: string;
  rollbackReason?: string;
  warnings?: string[];
}

export interface SqliteSchemaSignature {
  workspaceUserVersion: number;
  workspaceSchemaVersion: number | null;
  researchUserVersion: number | null;
  workspaceSchemaHash: string;
  researchSchemaHash: string | null;
  schemaHash: string;
  tableCounts: Record<string, number>;
}

export interface KrxTimeGuardEvaluation {
  allowed: boolean;
  kstIso: string;
  kstDate: string;
  kstTime: string;
  weekday: number;
  isTradingDay: boolean;
  calendarFresh: boolean;
  reasonCode?: 'CALENDAR_STALE_OR_INVALID' | 'KRX_TRADING_HOURS_BLOCKED';
  reason?: string;
}

export interface LoopbackListenerEntry {
  localAddress: string;
  port: number;
  pids: number[];
}

export interface ProdCtlSystemctlAdapter {
  isActive: () => Promise<string>;
  getMainPid: () => Promise<number | null>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export interface ProdCtlDependencies {
  now?: () => number;
  homeDir?: string;
  kisLockPath?: string;
  primaryPort?: number;
  compatPort?: number;
  systemctl?: ProdCtlSystemctlAdapter;
  fetchJson?: (url: string, timeoutMs?: number) => Promise<{ status: number; body: unknown }>;
  inspectLoopbackListeners?: (ports: readonly number[]) => Promise<LoopbackListenerEntry[]>;
  acquireExclusiveLocks?: (lockPaths: readonly string[]) => Promise<() => Promise<void> | void>;
  resolveAndVerifyGitTarget?: (params: {
    sourceRepoDir: string;
    requestedRef?: string;
  }) => Promise<{ targetSha: string; shortSha: string }>;
  buildReleaseInStaging?: (params: {
    sourceRepoDir: string;
    targetSha: string;
    stagingDir: string;
  }) => Promise<void>;
  readSchemaSignature?: (dataDir: string) => SqliteSchemaSignature;
  probeReleaseResearchSchema?: (releaseDir: string) => ResearchSchemaSignature | null;
  renameFn?: (oldPath: string, newPath: string) => void;
  trashRmFn?: (targetPath: string, options: { recursive: boolean; force: boolean }) => void;
  onWarn?: (message: string) => void;
  writeLastDeployMetadata?: (filePath: string, payload: LastDeployMetadata) => void;
  healthcheckRetries?: number;
  healthcheckRetryDelayMs?: number;
}

/**
 * 주 포트(`primaryPort`)와 호환 포트(`compatPort`)가 `1..65535` 범위의 서로 다른 정수인지 검증한다.
 */
export function validateProdCtlPortPair(primaryPort: number, compatPort: number): void {
  if (!Number.isInteger(primaryPort) || primaryPort < 1 || primaryPort > 65535) {
    throw new ProdCtlError(
      'INVALID_ARGS',
      `유효한 primaryPort 포트 번호(1~65535 정수)를 지정하세요: ${String(primaryPort)}`,
    );
  }
  if (!Number.isInteger(compatPort) || compatPort < 1 || compatPort > 65535) {
    throw new ProdCtlError(
      'INVALID_ARGS',
      `유효한 compatPort 포트 번호(1~65535 정수)를 지정하세요: ${String(compatPort)}`,
    );
  }
  if (primaryPort === compatPort) {
    throw new ProdCtlError(
      'INVALID_ARGS',
      `primaryPort(${primaryPort})와 compatPort(${compatPort})에 동일한 포트를 중복 지정할 수 없습니다.`,
    );
  }
}

export function resolveProdLayoutPaths(options: {
  homeDir?: string;
  kisLockPath?: string;
  primaryPort?: number;
  compatPort?: number;
} = {}): ProdLayoutPaths {
  const primaryPort = options.primaryPort ?? 4304;
  const compatPort = options.compatPort ?? 4303;
  validateProdCtlPortPair(primaryPort, compatPort);

  const home = resolve(options.homeDir?.trim() || homedir());
  const srvRoot = join(home, 'srv', 'gon-stock03');
  const stateRoot = join(home, '.local', 'state', 'gon-stock03');
  return {
    homeDir: home,
    srvRoot,
    activeDir: join(srvRoot, 'active'),
    previousDir: join(srvRoot, 'previous'),
    lastDeployPath: join(srvRoot, 'last-deploy.json'),
    dataDir: join(home, '.local', 'share', 'gon-stock03', 'data'),
    stateRoot,
    backupDir: join(stateRoot, 'backups'),
    rehearsalRoot: join(stateRoot, 'rehearsal'),
    accountLeasesDir: join(stateRoot, 'account-leases'),
    kisIpcDir: join(stateRoot, 'kis-ipc'),
    prodOpsLockPath: join(stateRoot, 'prod-ops.lock'),
    kisLockPath: resolve(options.kisLockPath?.trim() || '/tmp/gon-stock03-kis.lock'),
    configDir: join(home, '.config', 'gon-stock03'),
    primaryPort,
    compatPort,
  };
}

function ensureDir0700(dirPath: string): string {
  const abs = assertNoSymlinkInChain(dirPath);
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  assertNoSymlinkInChain(abs);
  chmodSync(abs, 0o700);
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProdCtlError('SYMLINK_FORBIDDEN', `유효한 일반 디렉터리가 아닙니다: ${abs}`);
  }
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
    throw new ProdCtlError(
      'PERMISSION_INVALID',
      `디렉터리 권한(0700) 설정에 실패했습니다: ${abs}`,
    );
  }
  return abs;
}

function writeAtomicJson0600(filePath: string, payload: unknown): void {
  const abs = assertNoSymlinkInChain(filePath);
  ensureDir0700(dirname(abs));
  const tmpPath = join(dirname(abs), `.tmp-${basename(abs)}-${process.pid}-${randomUUID()}`);
  assertNoSymlinkInChain(tmpPath);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, abs);
    chmodSync(abs, 0o600);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

/**
 * `Asia/Seoul` 고정 KRX 배포·롤백 시간 가드(Fail-Closed — 조건 #12):
 * - 달력 신선도 만료/파싱 오류 시 주말을 포함해 무조건 차단한다.
 * - KRX 거래일 및 평일(월~금) `08:00 ~ 16:45 KST` 구간에는 무조건 차단한다
 *   (수능일 16:30 마감 버퍼 + 15:40 시세 동기화 + 15:45 성과 평가 + 16:10 정기 백업 보호).
 */
export function evaluateKrxDeployTimeGuard(nowMs: number): KrxTimeGuardEvaluation {
  const shiftedMs = nowMs + 9 * 3_600_000;
  const kstShifted = new Date(shiftedMs);
  if (
    !Number.isFinite(nowMs) ||
    !Number.isFinite(shiftedMs) ||
    Number.isNaN(kstShifted.getTime()) ||
    kstShifted.getUTCFullYear() < 1970 ||
    kstShifted.getUTCFullYear() > 9999
  ) {
    return {
      allowed: false,
      kstIso: 'invalid',
      kstDate: 'invalid',
      kstTime: 'invalid',
      weekday: -1,
      isTradingDay: false,
      calendarFresh: false,
      reasonCode: 'CALENDAR_STALE_OR_INVALID',
      reason: '현재 시각을 판별할 수 없어 배포·재기동을 차단했습니다(Fail-Closed).',
    };
  }

  const iso = kstShifted.toISOString();
  const kstDate = iso.slice(0, 10);
  const kstTime = iso.slice(11, 16);
  const kstIso = `${iso.slice(0, 19)}+09:00`;
  const weekday = kstShifted.getUTCDay();
  const hour = kstShifted.getUTCHours();
  const minute = kstShifted.getUTCMinutes();
  const minutesOfDay = hour * 60 + minute;

  const freshness = checkCalendarFreshness(kstDate);
  const snapshotFresh = isCalendarSnapshotFresh(kstDate) && freshness.fresh;
  if (!snapshotFresh) {
    return {
      allowed: false,
      kstIso,
      kstDate,
      kstTime,
      weekday,
      isTradingDay: false,
      calendarFresh: false,
      reasonCode: 'CALENDAR_STALE_OR_INVALID',
      reason:
        freshness.warning ??
        `KRX 거래일 달력 스냅샷 신선도 검증 실패(${kstDate})로 배포·재기동을 차단했습니다(Fail-Closed).`,
    };
  }

  const isTradingDay = isKrxTradingDay(kstDate);
  const isWeekday = weekday >= 1 && weekday <= 5;
  const inProtectedWindow = minutesOfDay >= 8 * 60 && minutesOfDay <= 16 * 60 + 45;

  if ((isTradingDay || isWeekday) && inProtectedWindow) {
    return {
      allowed: false,
      kstIso,
      kstDate,
      kstTime,
      weekday,
      isTradingDay,
      calendarFresh: true,
      reasonCode: 'KRX_TRADING_HOURS_BLOCKED',
      reason: `평일·KRX 장중 및 장마감 후 보호 시간대(08:00~16:45 KST, 현재 ${kstDate} ${kstTime} KST)에는 상시 운영 서버 배포·재기동이 금지됩니다. 16:46 KST 이후에 실행하세요.`,
    };
  }

  return {
    allowed: true,
    kstIso,
    kstDate,
    kstTime,
    weekday,
    isTradingDay,
    calendarFresh: true,
  };
}

/**
 * `openSync(..., O_NOFOLLOW)` 검증을 마친 파일 서술자(FD)를 `/usr/bin/flock -n 3`에 직접 상속하여
 * 실제 커널 `flock(2)` 배타 잠금을 획득한다.
 * - 잠금 파일(`/tmp/gon-stock03-kis.lock`, `prod-ops.lock`)을 `O_CREAT | O_RDONLY | O_NOFOLLOW` + `fstatSync`로 검증하여
 *   심볼릭 링크·비일반 파일·타 UID 소유 파일을 즉시 Fail-Closed 거부한다.
 * - `fchmodSync` 권한 강제 실패는 원시 예외 대신 `ProdCtlError('PERMISSION_INVALID')`로 래핑한다.
 * - 검증이 끝난 동일 FD를 `stdio` 3번 슬롯으로 `/usr/bin/flock -n 3`에 직접 전달하므로 경로 재오픈 TOCTOU 창이 없고,
 *   `flock(2)` 잠금은 커널 open file description에 귀속되어 `flock` 프로세스 종료 후에도 부모가 `closeSync(fd)`할 때까지
 *   별도 상주 자식 프로세스 없이 안전하게 유지된다(부모 비정상 종료 시 커널이 자동 해제).
 */
export async function defaultAcquireExclusiveFlocks(
  lockPaths: readonly string[],
  options: {
    expectedUid?: number | null;
    fchmodFn?: (fd: number, mode: number) => void;
    flockRunner?: (fd: number) => {
      status: number | null;
      signal?: NodeJS.Signals | null;
      stderr?: string | null;
      error?: Error;
    };
  } = {},
): Promise<() => Promise<void>> {
  const heldFds: number[] = [];
  const fchmodFn = options.fchmodFn ?? fchmodSync;
  const flockRunner =
    options.flockRunner ??
    ((fd: number) =>
      spawnSync('/usr/bin/flock', ['-n', '3'], {
        stdio: ['ignore', 'ignore', 'pipe', fd],
        encoding: 'utf8',
        timeout: 5_000,
      }));
  const expectedUid =
    options.expectedUid !== undefined
      ? options.expectedUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;

  const releaseAll = async () => {
    for (const fd of heldFds.splice(0).reverse()) {
      try {
        closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  };

  try {
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    for (const rawLockPath of lockPaths) {
      let lockPath: string;
      try {
        lockPath = assertNoSymlinkInChain(rawLockPath);
      } catch {
        throw new ProdCtlError(
          'SYMLINK_FORBIDDEN',
          `잠금 파일 또는 상위 경로에 심볼릭 링크가 감지되었습니다: ${rawLockPath}`,
        );
      }
      const lockParent = dirname(lockPath);
      if (!existsSync(lockParent)) {
        ensureDir0700(lockParent);
      }

      let fd: number;
      try {
        fd = openSync(lockPath, constants.O_CREAT | constants.O_RDONLY | noFollow, 0o600);
      } catch (openErr) {
        const errCode = (openErr as NodeJS.ErrnoException | undefined)?.code;
        if (errCode === 'ELOOP') {
          throw new ProdCtlError(
            'SYMLINK_FORBIDDEN',
            `잠금 파일 열기 중 심볼릭 링크(ELOOP)가 감지되었습니다: ${lockPath}`,
          );
        }
        throw new ProdCtlError(
          'PERMISSION_INVALID',
          `잠금 파일을 안전하게 열거나 생성할 수 없습니다(${lockPath}${errCode ? `, ${errCode}` : ''}).`,
        );
      }

      let fdHeld = false;
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) {
          throw new ProdCtlError(
            'SYMLINK_FORBIDDEN',
            `잠금 파일이 단일 일반 파일이 아닙니다: ${lockPath}`,
          );
        }
        if (expectedUid !== null && st.uid !== expectedUid) {
          throw new ProdCtlError(
            'PERMISSION_INVALID',
            `잠금 파일(${lockPath}) 소유자 UID(${st.uid})가 현재 프로세스 UID(${expectedUid})와 일치하지 않아 거부했습니다.`,
          );
        }
        if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
          try {
            fchmodFn(fd, 0o600);
          } catch (chmodErr) {
            const chmodCode = (chmodErr as NodeJS.ErrnoException | undefined)?.code;
            throw new ProdCtlError(
              'PERMISSION_INVALID',
              `잠금 파일(${lockPath}) 권한(0600) 설정에 실패했습니다${chmodCode ? `(${chmodCode})` : ''}.`,
            );
          }
          const afterSt = fstatSync(fd);
          if ((afterSt.mode & 0o777) !== 0o600) {
            throw new ProdCtlError(
              'PERMISSION_INVALID',
              `잠금 파일(${lockPath}) 권한(0600) 강제에 실패했습니다.`,
            );
          }
        }

        const flockRes = flockRunner(fd);
        if (flockRes.error) {
          throw new ProdCtlError(
            'LOCK_CONTENTION',
            `잠금 프로세스 실행 실패(${lockPath}): ${redactSensitive(flockRes.error.message)}`,
          );
        }
        if (flockRes.status === 1) {
          throw new ProdCtlError(
            'LOCK_CONTENTION',
            `이미 다른 운영 작업(정기 백업·배포·KIS 작업)이 배타 잠금(${lockPath}, exit=1)을 보유 중입니다(Fail-Closed).`,
          );
        }
        if (flockRes.status !== 0) {
          const safeStderr = redactSensitive((flockRes.stderr ?? '').trim()).slice(0, 200);
          const detailParts = [
            `exit=${String(flockRes.status)}`,
            ...(flockRes.signal ? [`signal=${flockRes.signal}`] : []),
            ...(safeStderr ? [`stderr=${safeStderr}`] : []),
          ];
          throw new ProdCtlError(
            'LOCK_CONTENTION',
            `배타 잠금 획득(/usr/bin/flock -n 3) 중 비정상 종료가 발생했습니다(${lockPath}, ${detailParts.join(', ')} · Fail-Closed).`,
          );
        }

        heldFds.push(fd);
        fdHeld = true;
      } finally {
        if (!fdHeld) {
          try {
            closeSync(fd);
          } catch {
            /* ignore close error */
          }
        }
      }
    }
    return releaseAll;
  } catch (err) {
    await releaseAll();
    throw err;
  }
}

/**
 * `systemctl --user is-active` 실행 결과를 안전하게 분류한다(Fail-Closed):
 * - 정지 또는 미설치 유닛이 stdout에 `'inactive'`/`'failed'`를 출력하고 비0 종료(exit 3/4)하는 것은 정상 정지 상태다.
 * - 반면 D-Bus 연결 실패·프로세스 오류 등으로 stdout이 비어 있거나 알 수 없는 문자열이면 `'unknown'`을 반환해
 *   `--offline-service`, `init --import-from`, `restore`, 온라인 `deploy`/`rollback`을 모두 Fail-Closed 차단한다.
 */
export function classifySystemctlIsActiveResult(res: {
  status: number | null;
  stdout?: string | null;
  error?: Error;
}): string {
  if (res.error) {
    return 'unknown';
  }
  const out = (res.stdout ?? '').trim();
  if (!out || !KNOWN_SYSTEMCTL_STATES.has(out)) {
    return 'unknown';
  }
  if (out === 'active') {
    return res.status === 0 ? 'active' : 'unknown';
  }
  return out;
}

export function parseSystemctlMainPidResult(res: {
  status: number | null;
  stdout?: string | null;
  error?: Error;
}): number | null {
  if (res.error || res.status !== 0) {
    return null;
  }
  const raw = (res.stdout ?? '').trim();
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export function createDefaultSystemctlAdapter(
  unitName = PROD_SERVICE_UNIT,
): ProdCtlSystemctlAdapter {
  return {
    async isActive(): Promise<string> {
      const res = spawnSync('systemctl', ['--user', 'is-active', unitName], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      return classifySystemctlIsActiveResult(res);
    },
    async getMainPid(): Promise<number | null> {
      const res = spawnSync(
        'systemctl',
        ['--user', 'show', '-p', 'MainPID', '--value', unitName],
        {
          encoding: 'utf8',
          timeout: 10_000,
        },
      );
      return parseSystemctlMainPidResult(res);
    },
    async start(): Promise<void> {
      const res = spawnSync('systemctl', ['--user', 'start', unitName], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      if (res.status !== 0) {
        throw new ProdCtlError(
          'HEALTHCHECK_FAILED',
          `systemctl --user start ${unitName} 실패: ${(res.stderr || res.stdout || '').trim()}`,
        );
      }
    },
    async stop(): Promise<void> {
      const res = spawnSync('systemctl', ['--user', 'stop', unitName], {
        encoding: 'utf8',
        timeout: 45_000,
      });
      if (res.status !== 0) {
        throw new ProdCtlError(
          'HEALTHCHECK_FAILED',
          `systemctl --user stop ${unitName} 실패: ${(res.stderr || res.stdout || '').trim()}`,
        );
      }
    },
  };
}

export async function defaultFetchJson(
  url: string,
  timeoutMs = 5_000,
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { Accept: 'application/json' },
  });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

export function parseSsListenersOutput(
  stdout: string,
  targetPorts: readonly number[],
): LoopbackListenerEntry[] {
  const portSet = new Set(targetPorts);
  const entries: LoopbackListenerEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    const localCol = cols[3];
    if (!localCol) continue;
    const lastColon = localCol.lastIndexOf(':');
    if (lastColon <= 0) continue;
    const rawAddr = localCol.slice(0, lastColon);
    const port = Number(localCol.slice(lastColon + 1));
    if (!Number.isInteger(port) || !portSet.has(port)) continue;
    const cleanAddr = rawAddr.replace(/^\[|\]$/g, '').split('%')[0] ?? rawAddr;
    const pids: number[] = [];
    const usersIdx = line.indexOf('users:((');
    if (usersIdx >= 0) {
      const usersSection = line.slice(usersIdx);
      for (const match of usersSection.matchAll(/\bpid=(\d+)\b/g)) {
        const pid = Number(match[1]);
        if (Number.isSafeInteger(pid) && pid > 0 && !pids.includes(pid)) {
          pids.push(pid);
        }
      }
    }
    entries.push({ localAddress: cleanAddr, port, pids });
  }
  return entries;
}

export async function defaultInspectLoopbackListeners(
  ports: readonly number[],
  runSs: (args: readonly string[]) => {
    status: number | null;
    stdout?: string | null;
    stderr?: string | null;
    error?: Error;
  } = (args) =>
    spawnSync('/usr/bin/ss', args, {
      encoding: 'utf8',
      timeout: 5_000,
    }),
): Promise<LoopbackListenerEntry[]> {
  if (ports.length === 0) return [];
  for (const p of ports) {
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new ProdCtlError(
        'INVALID_ARGS',
        `루프백 리스너 조회 포트 번호는 1~65535 범위의 정수여야 합니다: ${String(p)}`,
      );
    }
  }
  const expr = `( ${ports.map((p) => `sport = :${p}`).join(' or ')} )`;
  const res = runSs(['-H', '-ltnp', expr]);
  if (res.error || res.status !== 0) {
    throw new ProdCtlError(
      'LIVE_STATE_UNREACHABLE',
      `루프백 리스너 조회(/usr/bin/ss -H -ltnp) 실패(status=${String(res.status)}): ${res.error?.message ?? (res.stderr || '').trim()}`,
    );
  }
  return parseSsListenersOutput(res.stdout ?? '', ports);
}

let cachedStandardInitialResearchSchema: {
  researchUserVersion: number;
  researchSchemaHash: string;
} | null = null;

function inspectSingleSqliteDatabaseSignature(params: {
  dbPath: string;
  prefix: 'workspace' | 'research';
  requiredTables: readonly string[];
}): {
  userVersion: number;
  workspaceSchemaVersion: number | null;
  parts: string[];
  tableCounts: Record<string, number>;
  partHash: string;
} {
  const { dbPath, prefix, requiredTables } = params;
  const db = new DatabaseSync(dbPath, { open: true, readOnly: true, timeout: 5_000 });
  try {
    const uvRow = db.prepare('PRAGMA user_version').get() as
      | Record<string, unknown>
      | undefined;
    const rawUv = uvRow ? Number(Object.values(uvRow)[0] ?? 0) : 0;
    const userVersion = Number.isFinite(rawUv) ? Math.trunc(rawUv) : 0;

    const ddlRows = db
      .prepare(
        "SELECT type, name, COALESCE(sql, '') AS sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as Array<{ type?: unknown; name?: unknown; sql?: unknown }>;

    const parts: string[] = [`${prefix}:pragma_user_version:${userVersion}`];
    for (const r of ddlRows) {
      parts.push(`${prefix}:${String(r.type)}:${String(r.name)}:${String(r.sql)}`);
    }

    const existingTables = new Set(
      ddlRows.filter((r) => r.type === 'table').map((r) => String(r.name ?? '')),
    );
    let workspaceSchemaVersion: number | null = null;
    if (prefix === 'workspace' && existingTables.has('workspace')) {
      const wsCols = new Set(
        (
          db.prepare('PRAGMA table_info(workspace)').all() as Array<{ name?: unknown }>
        ).map((c) => String(c.name ?? '')),
      );
      if (wsCols.has('schema_version')) {
        const svRow = db
          .prepare('SELECT schema_version FROM workspace ORDER BY id ASC LIMIT 1')
          .get() as { schema_version?: unknown } | undefined;
        if (svRow && typeof svRow.schema_version === 'number' && Number.isFinite(svRow.schema_version)) {
          workspaceSchemaVersion = Math.trunc(svRow.schema_version);
        }
      }
      parts.push(`workspace:table_schema_version:${String(workspaceSchemaVersion)}`);
    }

    const tableCounts: Record<string, number> = {};
    for (const tbl of requiredTables) {
      if (existingTables.has(tbl)) {
        const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`).get() as {
          cnt?: unknown;
        };
        tableCounts[`${prefix}.${tbl}`] = Number(cntRow?.cnt ?? 0);
      }
    }

    const partHash = createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex');
    return {
      userVersion,
      workspaceSchemaVersion,
      parts,
      tableCounts,
      partHash,
    };
  } finally {
    db.close();
  }
}

/**
 * `ResearchStore`가 최초 `GET /api/research/overview` 시점에 지연 생성하는 표준 초기 `research.sqlite` 스키마 시그니처를 계산·캐시한다.
 */
export function getStandardInitialResearchSchemaSignature(): {
  researchUserVersion: number;
  researchSchemaHash: string;
} {
  if (cachedStandardInitialResearchSchema !== null) {
    return cachedStandardInitialResearchSchema;
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-std-research-schema-'));
  chmodSync(tmpDir, 0o700);
  try {
    const resPath = join(tmpDir, RESEARCH_DB_FILENAME);
    const wsPath = join(tmpDir, WORKSPACE_DB_FILENAME);
    const store = new ResearchStore({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
    });
    store.close();
    const inspected = inspectSingleSqliteDatabaseSignature({
      dbPath: resPath,
      prefix: 'research',
      requiredTables: RESEARCH_REQUIRED_TABLES,
    });
    cachedStandardInitialResearchSchema = {
      researchUserVersion: inspected.userVersion,
      researchSchemaHash: inspected.partHash,
    };
    return cachedStandardInitialResearchSchema;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * 데이터 디렉터리의 `workspace.sqlite`(및 존재 시 `research.sqlite`)에서
 * `PRAGMA user_version`, `workspace.schema_version`, 스키마 DDL SHA-256 해시, 핵심 테이블 행 수를 읽기 전용으로 측정한다.
 */
export function readSqliteSchemaSignature(dataDir: string): SqliteSchemaSignature {
  const wsPath = join(dataDir, WORKSPACE_DB_FILENAME);
  const resPath = join(dataDir, RESEARCH_DB_FILENAME);

  const schemaParts: string[] = [];
  const tableCounts: Record<string, number> = {};
  let workspaceUserVersion = 0;
  let workspaceSchemaVersion: number | null = null;
  let workspaceSchemaHash = createHash('sha256').update('workspace:absent', 'utf8').digest('hex');
  let researchUserVersion: number | null = null;
  let researchSchemaHash: string | null = null;

  if (existsSync(wsPath)) {
    const ws = inspectSingleSqliteDatabaseSignature({
      dbPath: wsPath,
      prefix: 'workspace',
      requiredTables: WORKSPACE_REQUIRED_TABLES,
    });
    workspaceUserVersion = ws.userVersion;
    workspaceSchemaVersion = ws.workspaceSchemaVersion;
    workspaceSchemaHash = ws.partHash;
    schemaParts.push(...ws.parts);
    Object.assign(tableCounts, ws.tableCounts);
  } else {
    schemaParts.push('workspace:absent');
  }

  if (existsSync(resPath)) {
    const res = inspectSingleSqliteDatabaseSignature({
      dbPath: resPath,
      prefix: 'research',
      requiredTables: RESEARCH_REQUIRED_TABLES,
    });
    researchUserVersion = res.userVersion;
    researchSchemaHash = res.partHash;
    schemaParts.push(...res.parts);
    Object.assign(tableCounts, res.tableCounts);
  } else {
    schemaParts.push('research:absent');
  }

  const schemaHash = createHash('sha256').update(schemaParts.join('\n'), 'utf8').digest('hex');
  return {
    workspaceUserVersion,
    workspaceSchemaVersion,
    researchUserVersion,
    workspaceSchemaHash,
    researchSchemaHash,
    schemaHash,
    tableCounts,
  };
}

export interface SqliteSchemaBaseline {
  workspaceUserVersion: number;
  workspaceSchemaVersion?: number | null;
  workspaceSchemaHash?: string;
  researchUserVersion?: number | null;
  researchSchemaHash?: string | null;
  schemaHash: string;
}

export interface ResearchSchemaSignature {
  researchUserVersion: number;
  researchSchemaHash: string;
}

export interface RollbackSchemaCompatibilityOptions {
  /**
   * 롤백 대상(`previous` 릴리스)이 기대하는 표준 초기 `research.sqlite` 스키마 시그니처(또는 지연 평가 함수).
   * - `research.sqlite`가 `absent -> created`로 최초 지연 생성된 경우에만 평가되며, 신규 릴리스(`active`)가 아니라
   *   롤백 대상(`previous`)의 초기 `ResearchStore` 스키마와 정확히 일치할 때만 호환(`true`)으로 판정한다.
   * - `null`을 반환/명시하면 롤백 대상 릴리스의 초기 연구 스키마 기준을 검증할 수 없는 상태로 간주하여
   *   `absent -> created` 전환을 Fail-Closed(`false`)로 차단한다.
   * - 생략(`undefined`) 시에는 현재 프로세스의 표준 초기 `ResearchStore` 스키마를 기본 기준으로 사용한다.
   */
  targetReleaseInitialResearchSchema?:
    | ResearchSchemaSignature
    | null
    | (() => ResearchSchemaSignature | null);
}

/**
 * `workspace.sqlite` 스키마(`workspaceUserVersion`·`workspaceSchemaVersion`·`workspaceSchemaHash`)는
 * 100% 불변인 상태에서 `research.sqlite`만 `absent -> created`로 최초 지연 생성된 전환인지 판별한다.
 */
export function isResearchLazyCreatedTransition(
  pre: SqliteSchemaBaseline,
  current: SqliteSchemaSignature,
): boolean {
  return (
    current.schemaHash !== pre.schemaHash &&
    current.workspaceUserVersion === pre.workspaceUserVersion &&
    (pre.workspaceSchemaVersion === undefined ||
      current.workspaceSchemaVersion === pre.workspaceSchemaVersion) &&
    pre.workspaceSchemaHash !== undefined &&
    current.workspaceSchemaHash === pre.workspaceSchemaHash &&
    pre.researchUserVersion === null &&
    pre.researchSchemaHash === null &&
    current.researchUserVersion !== null &&
    current.researchSchemaHash !== null
  );
}

/**
 * 배포 전 기록된 기준 스키마(`pre`)와 현재 라이브 DB 스키마(`current`)의 코드 롤백 호환성을 판정한다.
 *
 * 호환 판정 기준(Fail-Closed):
 * 1. `workspace.sqlite`는 `workspaceUserVersion`, `workspaceSchemaVersion`, `workspaceSchemaHash`가
 *    단 하나라도 달라지면 무조건 비호환(`false`)이다.
 * 2. 전체 `schemaHash`가 동일하고 `researchUserVersion`·`researchSchemaHash`도 일치하면 호환(`true`)이다.
 * 3. `research.sqlite`가 배포 전 미존재(`pre.researchUserVersion === null && pre.researchSchemaHash === null`)였다가
 *    배포 후 최초 지연 생성(`absent -> created`)된 경우:
 *    - `workspace.sqlite` 스키마가 100% 불변이고,
 *    - 롤백 대상(`previous` 릴리스)의 표준 초기 `ResearchStore` 스키마(`targetReleaseInitialResearchSchema`)가
 *      확정(non-null)되어 있으며,
 *    - 새로 생성된 `current.researchUserVersion` 및 `current.researchSchemaHash`가 해당 대상 릴리스 기준과
 *      완전히 일치할 때만 코드 롤백 호환(`true`)으로 인정한다.
 *    - 신규 릴리스에서 `ResearchStore` DDL·`user_version`이 변경되어 생성되었거나, `previous` 릴리스의
 *      기준 스키마를 확인할 수 없는 경우(`null`), 또는 `created -> absent` 삭제·스키마 변경은 모두 Fail-Closed(`false`)로 차단한다.
 */
export function isSqliteSchemaCompatibleForRollback(
  pre: SqliteSchemaBaseline,
  current: SqliteSchemaSignature,
  options: RollbackSchemaCompatibilityOptions = {},
): boolean {
  if (current.workspaceUserVersion !== pre.workspaceUserVersion) {
    return false;
  }
  if (
    pre.workspaceSchemaVersion !== undefined &&
    current.workspaceSchemaVersion !== pre.workspaceSchemaVersion
  ) {
    return false;
  }
  if (
    pre.workspaceSchemaHash !== undefined &&
    current.workspaceSchemaHash !== pre.workspaceSchemaHash
  ) {
    return false;
  }

  if (current.schemaHash === pre.schemaHash) {
    if (
      pre.researchUserVersion !== undefined &&
      current.researchUserVersion !== pre.researchUserVersion
    ) {
      return false;
    }
    if (
      pre.researchSchemaHash !== undefined &&
      current.researchSchemaHash !== pre.researchSchemaHash
    ) {
      return false;
    }
    return true;
  }

  // research.sqlite가 배포 전 absent였다가 롤백 대상(previous)과 동일한 표준 초기 스키마로 최초 지연 생성된 경우만 지연 평가 후 예외 허용
  if (isResearchLazyCreatedTransition(pre, current)) {
    const expectedResearch =
      typeof options.targetReleaseInitialResearchSchema === 'function'
        ? options.targetReleaseInitialResearchSchema()
        : options.targetReleaseInitialResearchSchema !== undefined
          ? options.targetReleaseInitialResearchSchema
          : getStandardInitialResearchSchemaSignature();
    if (expectedResearch === null) {
      return false;
    }
    return (
      current.researchUserVersion === expectedResearch.researchUserVersion &&
      current.researchSchemaHash === expectedResearch.researchSchemaHash
    );
  }

  return false;
}

/**
 * `0700` 격리 리허설 디렉터리 아래에 스냅샷 사본을 복사하여 `PRAGMA integrity_check === 'ok'`,
 * 핵심 테이블 존재, 원본 대비 핵심 테이블 행 수 정합(`preCounts <= backupCounts <= postCounts`)을 검증하고
 * `finally`에서 리허설 임시 사본을 즉시 삭제한다.
 */
export function rehearseSnapshotWithRowCountCheck(params: {
  snapshotDir: string;
  liveDataDir: string;
  rehearsalRoot: string;
  preCounts?: Record<string, number>;
  postCounts?: Record<string, number>;
}): {
  verifiedAt: string;
  rehearsalTempCleaned: boolean;
  snapshotTableCounts: Record<string, number>;
} {
  ensureDir0700(params.rehearsalRoot);

  // 1) 기존 백업 매니페스트 · SHA-256 해시 · 보호 경로 격리 선검증
  const verifySummary = verifySqliteBackup({
    backupDir: params.snapshotDir,
    liveDataDir: params.liveDataDir,
    tempRootDir: params.rehearsalRoot,
  });

  // 2) 별도 0700 rehearsal-XXXXXX 사본에서 PRAGMA integrity_check 및 핵심 테이블 행 수 대조 후 finally 즉시 삭제
  const rehearsalTempDir = mkdtempSync(join(params.rehearsalRoot, 'rehearsal-'));
  chmodSync(rehearsalTempDir, 0o700);
  const snapshotTableCounts: Record<string, number> = {};

  try {
    for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME] as const) {
      const srcPath = join(params.snapshotDir, dbName);
      if (!existsSync(srcPath)) continue;

      const copyPath = join(rehearsalTempDir, dbName);
      copyFileSync(srcPath, copyPath);
      chmodSync(copyPath, 0o600);

      const db = new DatabaseSync(copyPath, { open: true, readOnly: true, timeout: 5_000 });
      try {
        const icRows = db.prepare('PRAGMA integrity_check').all() as Array<{
          integrity_check?: unknown;
        }>;
        const ok =
          icRows.length === 1 && String(icRows[0]?.integrity_check ?? '').toLowerCase() === 'ok';
        if (!ok) {
          throw new ProdCtlError(
            'INIT_SOURCE_INVALID',
            `복원 리허설 사본(${dbName})의 PRAGMA integrity_check가 ok가 아닙니다.`,
          );
        }

        const prefix = dbName === WORKSPACE_DB_FILENAME ? 'workspace' : 'research';
        const reqTables =
          dbName === WORKSPACE_DB_FILENAME ? WORKSPACE_REQUIRED_TABLES : RESEARCH_REQUIRED_TABLES;
        const existing = new Set(
          (
            db
              .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
              .all() as Array<{ name?: unknown }>
          ).map((r) => String(r.name ?? '')),
        );

        for (const tbl of reqTables) {
          if (!existing.has(tbl)) {
            throw new ProdCtlError(
              'INIT_SOURCE_INVALID',
              `복원 리허설 사본(${dbName})에 필수 핵심 테이블(${tbl})이 누락되었습니다.`,
            );
          }
          const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`).get() as {
            cnt?: unknown;
          };
          const count = Number(cntRow?.cnt ?? 0);
          const key = `${prefix}.${tbl}`;
          snapshotTableCounts[key] = count;

          if (params.preCounts && key in params.preCounts) {
            const pre = params.preCounts[key]!;
            const post = params.postCounts?.[key] ?? pre;
            const low = Math.min(pre, post);
            const high = Math.max(pre, post);
            if (count < low || count > high) {
              throw new ProdCtlError(
                'REHEARSAL_ROW_COUNT_MISMATCH',
                `복원 리허설 핵심 테이블(${key}) 행 수 불일치: 원본 [${low}..${high}] vs 백업 사본 ${count}`,
              );
            }
          }
        }
      } finally {
        db.close();
      }
    }
  } finally {
    rmSync(rehearsalTempDir, { recursive: true, force: true });
  }

  return {
    verifiedAt: verifySummary.verifiedAt,
    rehearsalTempCleaned: verifySummary.rehearsalTempCleaned && !existsSync(rehearsalTempDir),
    snapshotTableCounts,
  };
}

export function inspectOfflineWorkspaceDbUnsettled(dataDir: string): {
  unsettledOrderCount: number;
  unacknowledgedForeignCount: number;
} {
  const wsPath = join(dataDir, WORKSPACE_DB_FILENAME);
  if (!existsSync(wsPath)) {
    return { unsettledOrderCount: 0, unacknowledgedForeignCount: 0 };
  }
  const db = new DatabaseSync(wsPath, { open: true, readOnly: true, timeout: 5_000 });
  try {
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name?: unknown;
        }>
      ).map((r) => String(r.name ?? '')),
    );
    let unsettledOrderCount = 0;
    if (tables.has('paper_orders')) {
      const rows = db.prepare('SELECT body FROM paper_orders').all() as Array<{ body?: unknown }>;
      for (const row of rows) {
        if (typeof row.body !== 'string') {
          unsettledOrderCount += 1;
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(row.body);
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            unsettledOrderCount += 1;
            continue;
          }
          const st = (parsed as { status?: unknown }).status;
          if (
            typeof st !== 'string' ||
            st.trim().length === 0 ||
            NON_TERMINAL_ORDER_STATUSES.has(st)
          ) {
            unsettledOrderCount += 1;
          }
        } catch {
          unsettledOrderCount += 1;
        }
      }
    }
    let unacknowledgedForeignCount = 0;
    if (tables.has('foreign_orders')) {
      const cols = new Set(
        (
          db.prepare('PRAGMA table_info(foreign_orders)').all() as Array<{ name?: unknown }>
        ).map((c) => String(c.name ?? '')),
      );
      if (cols.has('status')) {
        const r = db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM foreign_orders WHERE status IS NULL OR typeof(status) != 'text' OR status NOT IN ('acknowledged', 'expired_zero_fill')",
          )
          .get() as { cnt?: unknown };
        unacknowledgedForeignCount = Number(r?.cnt ?? 0);
      } else if (cols.has('acknowledged_at')) {
        const r = db
          .prepare('SELECT COUNT(*) AS cnt FROM foreign_orders WHERE acknowledged_at IS NULL')
          .get() as { cnt?: unknown };
        unacknowledgedForeignCount = Number(r?.cnt ?? 0);
      }
    }
    return { unsettledOrderCount, unacknowledgedForeignCount };
  } finally {
    db.close();
  }
}

function verifyLoopbackListenersOwnedByMainPid(params: {
  listeners: readonly LoopbackListenerEntry[];
  requiredPorts: readonly number[];
  mainPid: number;
}): string | null {
  const { listeners, requiredPorts, mainPid } = params;
  const nonLoopback = listeners.filter((l) => l.localAddress !== '127.0.0.1');
  if (nonLoopback.length > 0) {
    return `비루프백 바인딩 감지(${nonLoopback.map((l) => `${l.localAddress}:${l.port}`).join(', ')})`;
  }
  for (const requiredPort of requiredPorts) {
    const portListeners = listeners.filter(
      (l) => l.localAddress === '127.0.0.1' && l.port === requiredPort,
    );
    if (portListeners.length === 0) {
      const foundPorts = [...new Set(listeners.map((l) => l.port))].join(',');
      return `필수 포트(127.0.0.1:${requiredPort}) 리스너 미확인(감지: ${foundPorts || '없음'})`;
    }
    for (const entry of portListeners) {
      if (!Array.isArray(entry.pids) || entry.pids.length === 0) {
        return `포트 127.0.0.1:${requiredPort} 리스너의 소유 PID(pid=)가 누락되었습니다(MainPID=${mainPid}).`;
      }
      if (entry.pids.some((pid) => pid !== mainPid)) {
        return `포트 127.0.0.1:${requiredPort} 리스너 소유 PID(${entry.pids.join(',')})가 서비스 MainPID(${mainPid})와 일치하지 않습니다.`;
      }
    }
  }
  return null;
}

async function assertServiceStoppedAndPortsFree(params: {
  paths: ProdLayoutPaths;
  systemctl: ProdCtlSystemctlAdapter;
  inspectLoopbackListeners: (ports: readonly number[]) => Promise<LoopbackListenerEntry[]>;
  errorCode: ProdCtlErrorCode;
  operationLabel: string;
}): Promise<{ serviceState: string }> {
  const { paths, systemctl, inspectLoopbackListeners, errorCode, operationLabel } = params;
  const serviceState = await systemctl.isActive();
  const listeners = await inspectLoopbackListeners([paths.compatPort, paths.primaryPort]);
  const trulyStopped =
    (serviceState === 'inactive' || serviceState === 'failed') && listeners.length === 0;
  if (!trulyStopped) {
    throw new ProdCtlError(
      errorCode,
      `${operationLabel}은(는) ${PROD_SERVICE_UNIT}가 실제 정지(inactive/failed) 상태이고 ${paths.compatPort}/${paths.primaryPort} 리스너가 0개일 때만 허용됩니다(현재 service=${serviceState}, listeners=${listeners.length}).`,
    );
  }
  return { serviceState };
}

async function verifyLiveServiceDeploySafe(params: {
  paths: ProdLayoutPaths;
  offlineService: boolean;
  systemctl: ProdCtlSystemctlAdapter;
  fetchJson: (url: string, timeoutMs?: number) => Promise<{ status: number; body: unknown }>;
  inspectLoopbackListeners: (ports: readonly number[]) => Promise<LoopbackListenerEntry[]>;
}): Promise<{
  serviceState: string;
  onlineVerified: boolean;
}> {
  const { paths, offlineService, systemctl, fetchJson, inspectLoopbackListeners } = params;
  const serviceState = await systemctl.isActive();
  const listeners = await inspectLoopbackListeners([paths.compatPort, paths.primaryPort]);

  if (offlineService) {
    const trulyStopped =
      (serviceState === 'inactive' || serviceState === 'failed') && listeners.length === 0;
    if (!trulyStopped) {
      throw new ProdCtlError(
        'OFFLINE_FLAG_MISMATCH',
        `--offline-service는 서비스가 실제 정지(inactive/failed)이고 ${paths.compatPort}/${paths.primaryPort} 리스너가 0개일 때만 허용됩니다(현재 service=${serviceState}, listeners=${listeners.length}).`,
      );
    }
    const offlineCheck = inspectOfflineWorkspaceDbUnsettled(paths.dataDir);
    if (offlineCheck.unsettledOrderCount > 0) {
      throw new ProdCtlError(
        'LIVE_UNSETTLED_ORDERS',
        `오프라인 원장에 비종결 주문(${offlineCheck.unsettledOrderCount}건)이 남아 있어 배포·롤백을 거부했습니다. 먼저 서버를 기동해 /paper 화면에서 원장을 대조·정리하세요.`,
      );
    }
    if (offlineCheck.unacknowledgedForeignCount > 0) {
      throw new ProdCtlError(
        'LIVE_OPEN_BROKER_ORDERS',
        `오프라인 원장에 미확인 외부 주문(${offlineCheck.unacknowledgedForeignCount}건)이 남아 있어 배포·롤백을 거부했습니다. 먼저 서버를 기동해 /paper 화면에서 원장을 대조·정리하세요.`,
      );
    }
    return { serviceState, onlineVerified: false };
  }

  if (serviceState !== 'active') {
    throw new ProdCtlError(
      'OFFLINE_FLAG_MISMATCH',
      `온라인 배포·롤백은 ${PROD_SERVICE_UNIT}가 active 상태일 때만 허용됩니다(현재 service=${serviceState}). 비관리 외부 프로세스 응답 오인(split-brain)을 막기 위해 차단했습니다. 서비스가 실제 정지된 상태라면 리스너 종료 확인 후 --offline-service를 명시하세요.`,
    );
  }

  const mainPid = await systemctl.getMainPid();
  if (mainPid === null || !Number.isSafeInteger(mainPid) || mainPid <= 0) {
    throw new ProdCtlError(
      'OFFLINE_FLAG_MISMATCH',
      `${PROD_SERVICE_UNIT}의 MainPID(${String(mainPid)})를 확인할 수 없어 온라인 배포·롤백을 차단했습니다(Fail-Closed).`,
    );
  }
  const ownerErr = verifyLoopbackListenersOwnedByMainPid({
    listeners,
    requiredPorts: [paths.compatPort, paths.primaryPort],
    mainPid,
  });
  if (ownerErr) {
    throw new ProdCtlError(
      'OFFLINE_FLAG_MISMATCH',
      `${PROD_SERVICE_UNIT} 리스너 PID 소유권 검증 실패로 온라인 배포·롤백을 차단했습니다: ${ownerErr}`,
    );
  }

  let stateResp: { status: number; body: unknown };
  try {
    stateResp = await fetchJson(`http://127.0.0.1:${paths.primaryPort}/api/state`, 5_000);
  } catch {
    throw new ProdCtlError(
      'LIVE_STATE_UNREACHABLE',
      `실행 중인 운영 서버(http://127.0.0.1:${paths.primaryPort}/api/state) 상태 조회에 실패하여 임의 정지를 거부했습니다. 서비스가 이미 내려간 상태라면 systemctl --user status 확인 후 --offline-service를 명시하세요.`,
    );
  }

  if (stateResp.status !== 200 || typeof stateResp.body !== 'object' || stateResp.body === null) {
    throw new ProdCtlError(
      'LIVE_STATE_UNREACHABLE',
      `운영 서버 /api/state 응답이 비정상(HTTP ${stateResp.status})이어서 임의 정지를 거부했습니다.`,
    );
  }

  const stateObj = stateResp.body as Record<string, unknown>;
  const autopilot =
    typeof stateObj.autopilot === 'object' && stateObj.autopilot !== null
      ? (stateObj.autopilot as Record<string, unknown>)
      : null;

  if (!autopilot || autopilot.armed !== false) {
    throw new ProdCtlError(
      'LIVE_AUTOPILOT_ARMED',
      '자율 모의매매(autopilot.armed)가 가동 중입니다. 먼저 http://127.0.0.1:4303/paper 화면에서 [즉시 해제(disarm)]를 실행하고 미체결 주문이 0건인지 확인한 뒤 다시 배포하세요.',
    );
  }

  const phase = typeof autopilot.phase === 'string' ? autopilot.phase : '';
  if (!SAFE_DEPLOY_AUTOPILOT_PHASES.has(phase)) {
    throw new ProdCtlError(
      'LIVE_TRADING_PHASE_ACTIVE',
      `자율 운용 단계(${phase || 'unknown'})가 안전 정지 허용 단계(disarmed/post_close_done/restricted_disabled/halted)가 아니어서 배포·재기동을 거부했습니다(Fail-Closed). 먼저 수동 disarm 및 대기열 종료를 확인하세요.`,
    );
  }

  // 비종결 로컬 주문 및 미확인 외부/브로커 주문 확인 (/api/state + /api/kis/ledger + 로컬 DB 읽기 전용 3중 확인)
  if (stateObj.foreignOrderBuyBlocked === true) {
    throw new ProdCtlError(
      'LIVE_OPEN_BROKER_ORDERS',
      '미확인 브로커/외부 주문으로 매수 차단(foreignOrderBuyBlocked=true) 상태여서 배포·롤백을 거부했습니다. /paper 화면에서 원장 대조 및 외부 주문 확인을 먼저 완료하세요.',
    );
  }

  const unackForeignCount =
    typeof stateObj.unacknowledgedForeignOrderCount === 'number'
      ? stateObj.unacknowledgedForeignOrderCount
      : typeof stateObj.unacknowledgedForeignOrdersCount === 'number'
        ? stateObj.unacknowledgedForeignOrdersCount
        : stateObj.hasUnacknowledgedForeignOrders === true
          ? 1
          : Array.isArray(stateObj.foreignOrders)
            ? stateObj.foreignOrders.filter((item) => {
                if (typeof item !== 'object' || item === null) return false;
                const rec = item as {
                  status?: unknown;
                  acknowledgedAt?: unknown;
                };
                if (rec.status === 'unacknowledged' || rec.status === 'pending_match') return true;
                return rec.status === undefined && !rec.acknowledgedAt;
              }).length
            : 0;
  if (unackForeignCount > 0) {
    throw new ProdCtlError(
      'LIVE_OPEN_BROKER_ORDERS',
      `미확인 브로커/외부 주문(${unackForeignCount}건)이 존재하여 배포를 거부했습니다. /paper 화면에서 원장 대조 및 미체결 정리를 먼저 완료하세요.`,
    );
  }

  let ledgerResp: { status: number; body: unknown };
  try {
    ledgerResp = await fetchJson(
      `http://127.0.0.1:${paths.primaryPort}/api/kis/ledger`,
      5_000,
    );
  } catch {
    throw new ProdCtlError(
      'LIVE_STATE_UNREACHABLE',
      `실행 중인 운영 서버(http://127.0.0.1:${paths.primaryPort}/api/kis/ledger) 주문 원장 조회에 실패하여 임의 정지를 거부했습니다(Fail-Closed).`,
    );
  }

  if (
    ledgerResp.status !== 200 ||
    typeof ledgerResp.body !== 'object' ||
    ledgerResp.body === null ||
    !Array.isArray((ledgerResp.body as { orders?: unknown }).orders)
  ) {
    throw new ProdCtlError(
      'LIVE_STATE_UNREACHABLE',
      `운영 서버 /api/kis/ledger 응답이 비정상(HTTP ${ledgerResp.status})이어서 임의 정지를 거부했습니다(Fail-Closed).`,
    );
  }

  const ledgerOrders = (ledgerResp.body as { orders: unknown[] }).orders;
  const unsettled = ledgerOrders.filter((o) => {
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return true;
    const st = (o as { status?: unknown }).status;
    return typeof st !== 'string' || st.trim().length === 0 || NON_TERMINAL_ORDER_STATUSES.has(st);
  });
  if (unsettled.length > 0) {
    throw new ProdCtlError(
      'LIVE_UNSETTLED_ORDERS',
      `로컬 원장에 비종결 주문(${unsettled.length}건, sending/unknown/accepted/partial)이 존재하여 배포를 거부했습니다. 수동 취소·대조 정리 후 재시도하세요.`,
    );
  }

  const dbCheck = inspectOfflineWorkspaceDbUnsettled(paths.dataDir);
  if (dbCheck.unsettledOrderCount > 0) {
    throw new ProdCtlError(
      'LIVE_UNSETTLED_ORDERS',
      `SQLite 원장에 비종결 주문(${dbCheck.unsettledOrderCount}건)이 남아 있어 배포를 거부했습니다. /paper 화면에서 미체결·불명 주문을 먼저 정리하세요.`,
    );
  }
  if (dbCheck.unacknowledgedForeignCount > 0) {
    throw new ProdCtlError(
      'LIVE_OPEN_BROKER_ORDERS',
      `SQLite 원장에 미확인 외부 주문(${dbCheck.unacknowledgedForeignCount}건)이 남아 있어 배포를 거부했습니다.`,
    );
  }

  return { serviceState, onlineVerified: true };
}

export function isForbiddenSecretRelativePath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\.?\//, '');
  if (!normalized) return false;
  const segments = normalized.split('/').filter((seg) => seg.length > 0);
  if (segments.length === 0) return false;
  if (segments.includes('.secrets')) {
    return true;
  }
  const fileName = segments.at(-1)!;
  if (fileName === '.env.example') {
    return false;
  }
  if (fileName === '.env' || fileName.startsWith('.env.')) {
    return true;
  }
  if (/\.(pem|key|p12|pfx)$/i.test(fileName)) {
    return true;
  }
  if (/infisical-(?:auth|dev).*\.json$/i.test(fileName)) {
    return true;
  }
  return false;
}

export function assertNoSecretFilesInDirectory(rootDir: string): void {
  const walk = (dirPath: string, relPrefix: string): void => {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (name === '.git' || name === 'node_modules') continue;
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      if (entry.isSymbolicLink()) {
        throw new ProdCtlError(
          'SYMLINK_FORBIDDEN',
          `스테이징 디렉터리 내에 심볼릭 링크(${relPath})가 감지되어 배포를 차단했습니다.`,
        );
      }
      if (isForbiddenSecretRelativePath(relPath)) {
        throw new ProdCtlError(
          'SECRET_FILE_DETECTED',
          `스테이징 디렉터리에 평문 시크릿·환경 파일(${relPath})이 감지되어 배포를 차단했습니다.`,
        );
      }
      if (entry.isDirectory()) {
        walk(join(dirPath, name), relPath);
      }
    }
  };
  walk(rootDir, '');
}

function assertNoTrackedOrCommittedSecretPaths(repoDir: string, targetSha: string): void {
  const lsFiles = spawnSync('git', ['-C', repoDir, 'ls-files', '-z'], {
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (lsFiles.error || lsFiles.status !== 0) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      `소스 저장소 추적 파일 목록 조회(git ls-files)에 실패했습니다: ${lsFiles.error?.message ?? (lsFiles.stderr || '').trim()}`,
    );
  }
  for (const trackedPath of (lsFiles.stdout ?? '').split('\0')) {
    if (!trackedPath) continue;
    if (isForbiddenSecretRelativePath(trackedPath)) {
      throw new ProdCtlError(
        'SECRET_FILE_DETECTED',
        `Git 추적 인덱스에 평문 시크릿·환경 파일(${trackedPath})이 포함되어 배포를 차단했습니다.`,
      );
    }
  }

  const lsTree = spawnSync(
    'git',
    ['-C', repoDir, 'ls-tree', '-r', '-z', '--name-only', targetSha],
    {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (lsTree.error || lsTree.status !== 0) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      `대상 커밋(${targetSha.slice(0, 12)}) 트리 파일 조회(git ls-tree)에 실패했습니다: ${lsTree.error?.message ?? (lsTree.stderr || '').trim()}`,
    );
  }
  for (const committedPath of (lsTree.stdout ?? '').split('\0')) {
    if (!committedPath) continue;
    if (isForbiddenSecretRelativePath(committedPath)) {
      throw new ProdCtlError(
        'SECRET_FILE_DETECTED',
        `대상 커밋(${targetSha.slice(0, 12)})에 평문 시크릿·환경 파일(${committedPath})이 커밋되어 배포를 차단했습니다.`,
      );
    }
  }
}

export async function defaultResolveAndVerifyGitTarget(params: {
  sourceRepoDir: string;
  requestedRef?: string;
}): Promise<{ targetSha: string; shortSha: string }> {
  const repoDir = assertNoSymlinkInChain(params.sourceRepoDir);

  const ref = params.requestedRef?.trim() || 'HEAD';
  if (ref.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(ref)) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      `유효하지 않은 Git 참조 형식입니다(선행 '-' 및 공백·제어문자 금지): ${ref}`,
    );
  }
  const rev = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${ref}^{commit}`], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (rev.status !== 0 || !rev.stdout?.trim()) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      `대상 Git 커밋(${ref})을 확인할 수 없습니다: ${(rev.stderr || '').trim()}`,
    );
  }
  const targetSha = rev.stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(targetSha)) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      `해석된 커밋 해시(${targetSha})가 40자 소문자 16진수 SHA-1 형식이 아닙니다.`,
    );
  }

  // 미추적 로컬 .gitignore 디렉터리(.secrets/ 등)는 허용하되, Git에 추적/커밋된 시크릿 경로는 즉시 거부한다.
  assertNoTrackedOrCommittedSecretPaths(repoDir, targetSha);

  // origin/main 유효 조상/헤드 검증
  const originRef = spawnSync(
    'git',
    ['-C', repoDir, 'rev-parse', '--verify', 'origin/main^{commit}'],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (originRef.status !== 0 || !originRef.stdout?.trim()) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      '소스 저장소에 origin/main 참조가 없어 검증되지 않은 커밋 배포를 차단했습니다.',
    );
  }
  const ancestorCheck = spawnSync(
    'git',
    ['-C', repoDir, 'merge-base', '--is-ancestor', targetSha, 'origin/main'],
    { encoding: 'utf8', timeout: 10_000 },
  );
  if (ancestorCheck.status !== 0) {
    throw new ProdCtlError(
      'GIT_TARGET_INVALID',
      `대상 커밋(${targetSha.slice(0, 12)})이 origin/main에 병합된 유효 커밋이 아니어서 배포를 거부했습니다.`,
    );
  }

  return {
    targetSha,
    shortSha: targetSha.slice(0, 12),
  };
}

export async function defaultBuildReleaseInStaging(params: {
  sourceRepoDir: string;
  targetSha: string;
  stagingDir: string;
}): Promise<void> {
  ensureDir0700(params.stagingDir);
  const tarPath = join(dirname(params.stagingDir), `.archive-${process.pid}-${randomUUID()}.tar`);
  try {
    const arch = spawnSync(
      'git',
      ['-C', params.sourceRepoDir, 'archive', '--format=tar', '-o', tarPath, params.targetSha],
      { encoding: 'utf8', timeout: 30_000 },
    );
    if (arch.status !== 0) {
      throw new ProdCtlError(
        'STAGING_BUILD_FAILED',
        `git archive 추출 실패: ${(arch.stderr || '').trim()}`,
      );
    }
    const untar = spawnSync('tar', ['-xf', tarPath, '-C', params.stagingDir], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    if (untar.status !== 0) {
      throw new ProdCtlError(
        'STAGING_BUILD_FAILED',
        `스테이징 아카이브 해제 실패: ${(untar.stderr || '').trim()}`,
      );
    }
  } finally {
    rmSync(tarPath, { force: true });
  }

  assertNoSecretFilesInDirectory(params.stagingDir);

  const cleanBuildEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? homedir(),
  };

  const npmCi = spawnSync('npm', ['ci'], {
    cwd: params.stagingDir,
    env: cleanBuildEnv,
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (npmCi.status !== 0) {
    throw new ProdCtlError(
      'STAGING_BUILD_FAILED',
      `스테이징 npm ci 실패: ${(npmCi.stderr || npmCi.stdout || '').slice(-400)}`,
    );
  }

  const npmBuild = spawnSync('npm', ['run', 'build'], {
    cwd: params.stagingDir,
    env: cleanBuildEnv,
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (npmBuild.status !== 0) {
    throw new ProdCtlError(
      'STAGING_BUILD_FAILED',
      `스테이징 npm run build 실패: ${(npmBuild.stderr || npmBuild.stdout || '').slice(-400)}`,
    );
  }

  if (!existsSync(join(params.stagingDir, 'dist', 'index.html'))) {
    throw new ProdCtlError(
      'STAGING_BUILD_FAILED',
      '스테이징 빌드 완료 후 dist/index.html 산출물이 존재하지 않습니다.',
    );
  }

  assertNoSecretFilesInDirectory(params.stagingDir);
}

interface ReleaseMetadata {
  sha: string;
  builtAt?: string;
  initialResearchSchema?: ResearchSchemaSignature;
}

function parseResearchSchemaSignature(raw: unknown): ResearchSchemaSignature | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.researchUserVersion !== 'number' ||
    !Number.isInteger(obj.researchUserVersion) ||
    obj.researchUserVersion < 0
  ) {
    return null;
  }
  if (
    typeof obj.researchSchemaHash !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(obj.researchSchemaHash)
  ) {
    return null;
  }
  return {
    researchUserVersion: obj.researchUserVersion,
    researchSchemaHash: obj.researchSchemaHash.toLowerCase(),
  };
}

function readReleaseMetadata(releaseDir: string): ReleaseMetadata | null {
  let metaPath: string;
  try {
    metaPath = assertNoSymlinkInChain(join(releaseDir, RELEASE_META_FILENAME));
  } catch {
    return null;
  }
  const st = lstatSync(metaPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as {
      sha?: unknown;
      builtAt?: unknown;
      initialResearchSchema?: unknown;
    };
    if (typeof parsed.sha !== 'string' || parsed.sha.trim().length === 0) {
      return null;
    }
    const initialResearchSchema = parseResearchSchemaSignature(parsed.initialResearchSchema);
    return {
      sha: parsed.sha.trim(),
      ...(typeof parsed.builtAt === 'string' ? { builtAt: parsed.builtAt } : {}),
      ...(initialResearchSchema ? { initialResearchSchema } : {}),
    };
  } catch {
    return null;
  }
}

function readReleaseSha(releaseDir: string): string | null {
  return readReleaseMetadata(releaseDir)?.sha ?? null;
}

const RELEASE_RESEARCH_PROBE_SCRIPT = `
const [moduleUrl, resPath, wsPath] = process.argv.slice(1);
if (!moduleUrl || !resPath || !wsPath) {
  process.exit(2);
}
const { ResearchStore } = await import(moduleUrl);
const store = new ResearchStore({
  researchDbPath: resPath,
  workspaceDbPath: wsPath,
});
store.close();
`;

/**
 * 지정된 릴리스 디렉터리 자체의 `server/research/research-store.ts`를 격리 임시 디렉터리에서 초기화해
 * 해당 릴리스의 표준 초기 `research.sqlite` 스키마 시그니처를 측정한다.
 * - `assertNoSymlinkInChain`으로 중간 디렉터리·모듈 파일 심볼릭 링크를 즉시 거부한다.
 * - `cwd: releaseDir` 및 최소 화이트리스트 환경(`PATH`, `HOME`, 격리 `TMPDIR`, `TSX_DISABLE_CACHE=1`, `TZ`, `LANG`
 *   — `NODE_OPTIONS`·시크릿·DB 경로 제외)으로 서브프로세스를 격리 실행하며,
 *   자식 `tsx`가 전역 `/tmp/tsx-<uid>`에 쓰기 시도하지 않도록 막는다.
 * - 경로 인자는 코드 보간 대신 `process.argv`로 전달한다.
 * - 임시 디렉터리 생성/권한 설정을 포함한 모든 측정 불가·오류 시 `null`을 반환하여 상위 호출자가 Fail-Closed 판정하도록 한다.
 */
export function probeReleaseInitialResearchSchema(
  releaseDir: string,
): ResearchSchemaSignature | null {
  let safeReleaseDir: string;
  let storeModulePath: string;
  try {
    safeReleaseDir = assertNoSymlinkInChain(releaseDir);
    storeModulePath = assertNoSymlinkInChain(
      join(safeReleaseDir, 'server', 'research', 'research-store.ts'),
    );
  } catch {
    return null;
  }

  const st = lstatSync(storeModulePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null;
  }

  let tmpDir: string | null = null;
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'gon-rel-research-schema-'));
    chmodSync(tmpDir, 0o700);
    const resPath = join(tmpDir, RESEARCH_DB_FILENAME);
    const wsPath = join(tmpDir, WORKSPACE_DB_FILENAME);
    const moduleUrl = pathToFileURL(storeModulePath).href;
    const cleanProbeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? homedir(),
      TMPDIR: tmpDir,
      TSX_DISABLE_CACHE: '1',
      TZ: 'Asia/Seoul',
      ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    };
    const res = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        RELEASE_RESEARCH_PROBE_SCRIPT,
        '--',
        moduleUrl,
        resPath,
        wsPath,
      ],
      {
        cwd: safeReleaseDir,
        env: cleanProbeEnv,
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    if (res.error || res.status !== 0 || !existsSync(resPath)) {
      return null;
    }
    const inspected = inspectSingleSqliteDatabaseSignature({
      dbPath: resPath,
      prefix: 'research',
      requiredTables: RESEARCH_REQUIRED_TABLES,
    });
    return {
      researchUserVersion: inspected.userVersion,
      researchSchemaHash: inspected.partHash,
    };
  } catch {
    return null;
  } finally {
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

/**
 * 롤백 대상(`previous` 등) 릴리스 디렉터리가 기대하는 표준 초기 `research.sqlite` 스키마 시그니처를 해석한다:
 * 0) 진입 시 `assertNoSymlinkInChain(releaseDir)`으로 심볼릭 링크 체인을 선검사해 커스텀 `probeFn` 주입 시에도 심볼릭 링크를 즉시 거부한다.
 * 1) `.release-meta.json`의 `initialResearchSchema`를 우선 사용한다(심볼릭 링크 체인 거부 포함).
 * 2) 메타데이터에 없으면 해당 릴리스 디렉터리의 `server/research/research-store.ts`를 격리 프로브한다.
 * 3) 둘 다 확인할 수 없으면 `null`을 반환해 `absent -> created` 전환을 Fail-Closed 차단한다.
 */
export function resolveReleaseInitialResearchSchema(
  releaseDir: string,
  probeFn: (dir: string) => ResearchSchemaSignature | null = probeReleaseInitialResearchSchema,
): ResearchSchemaSignature | null {
  let safeReleaseDir: string;
  try {
    safeReleaseDir = assertNoSymlinkInChain(releaseDir);
  } catch {
    return null;
  }
  const meta = readReleaseMetadata(safeReleaseDir);
  if (meta?.initialResearchSchema) {
    return meta.initialResearchSchema;
  }
  return probeFn(safeReleaseDir);
}

function readLastDeployMetadata(lastDeployPath: string): LastDeployMetadata | null {
  const st = lstatSync(lastDeployPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(lastDeployPath, 'utf8'));
    if (typeof raw !== 'object' || raw === null) return null;
    const obj = raw as Record<string, unknown>;
    if (obj.schemaVersion !== 1) return null;
    if (typeof obj.activeSha !== 'string' || obj.activeSha.trim().length === 0) return null;
    if (obj.previousSha !== null && typeof obj.previousSha !== 'string') return null;
    if (
      typeof obj.preDeployBackupSnapshot !== 'string' ||
      obj.preDeployBackupSnapshot.trim().length === 0
    ) {
      return null;
    }
    if (
      typeof obj.preSchemaUserVersion !== 'number' ||
      !Number.isInteger(obj.preSchemaUserVersion) ||
      obj.preSchemaUserVersion < 0
    ) {
      return null;
    }
    if (typeof obj.preSchemaHash !== 'string' || !/^[0-9a-f]{64}$/i.test(obj.preSchemaHash)) {
      return null;
    }
    if (
      obj.preWorkspaceSchemaVersion !== undefined &&
      obj.preWorkspaceSchemaVersion !== null &&
      (typeof obj.preWorkspaceSchemaVersion !== 'number' ||
        !Number.isInteger(obj.preWorkspaceSchemaVersion))
    ) {
      return null;
    }
    if (
      obj.preWorkspaceSchemaHash !== undefined &&
      (typeof obj.preWorkspaceSchemaHash !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(obj.preWorkspaceSchemaHash))
    ) {
      return null;
    }
    if (
      obj.preResearchUserVersion !== undefined &&
      obj.preResearchUserVersion !== null &&
      (typeof obj.preResearchUserVersion !== 'number' ||
        !Number.isInteger(obj.preResearchUserVersion) ||
        obj.preResearchUserVersion < 0)
    ) {
      return null;
    }
    if (
      obj.preResearchSchemaHash !== undefined &&
      obj.preResearchSchemaHash !== null &&
      (typeof obj.preResearchSchemaHash !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(obj.preResearchSchemaHash))
    ) {
      return null;
    }
    if (typeof obj.deployedAt !== 'string' || obj.deployedAt.trim().length === 0) return null;
    if (obj.rolledBackAt !== undefined && typeof obj.rolledBackAt !== 'string') return null;
    if (obj.rollbackReason !== undefined && typeof obj.rollbackReason !== 'string') return null;
    if (
      obj.warnings !== undefined &&
      (!Array.isArray(obj.warnings) || !obj.warnings.every((w) => typeof w === 'string'))
    ) {
      return null;
    }
    return obj as unknown as LastDeployMetadata;
  } catch {
    return null;
  }
}

async function verifyPostStartHealth(params: {
  paths: ProdLayoutPaths;
  systemctl: ProdCtlSystemctlAdapter;
  fetchJson: (url: string, timeoutMs?: number) => Promise<{ status: number; body: unknown }>;
  inspectLoopbackListeners: (ports: readonly number[]) => Promise<LoopbackListenerEntry[]>;
  retries: number;
  retryDelayMs: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { paths, systemctl, fetchJson, inspectLoopbackListeners, retries, retryDelayMs } = params;
  let lastReason = '헬스체크 미수행';

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const [serviceState, mainPid] = await Promise.all([
        systemctl.isActive(),
        systemctl.getMainPid(),
      ]);

      if (serviceState !== 'active') {
        lastReason = `${PROD_SERVICE_UNIT} 상태가 active가 아닙니다(현재: ${serviceState})`;
      } else if (mainPid === null || !Number.isSafeInteger(mainPid) || mainPid <= 0) {
        lastReason = `${PROD_SERVICE_UNIT} 유효한 MainPID 조회 실패(MainPID=${String(mainPid)})`;
      } else {
        const [primaryState, compatState, researchOverview, listeners] = await Promise.all([
          fetchJson(`http://127.0.0.1:${paths.primaryPort}/api/state`, 3_000),
          fetchJson(`http://127.0.0.1:${paths.compatPort}/api/state`, 3_000),
          fetchJson(`http://127.0.0.1:${paths.primaryPort}/api/research/overview`, 3_000),
          inspectLoopbackListeners([paths.compatPort, paths.primaryPort]),
        ]);

        const checkDisarmed = (
          resp: { status: number; body: unknown },
          label: string,
        ): string | null => {
          if (resp.status !== 200 || typeof resp.body !== 'object' || resp.body === null) {
            return `${label} HTTP ${resp.status}`;
          }
          const ap = (resp.body as { autopilot?: { armed?: unknown } }).autopilot;
          if (!ap || ap.armed !== false) {
            return `${label} autopilot.armed !== false`;
          }
          return null;
        };

        const errListeners = verifyLoopbackListenersOwnedByMainPid({
          listeners,
          requiredPorts: [paths.compatPort, paths.primaryPort],
          mainPid,
        });
        const errPrimary = checkDisarmed(primaryState, `${paths.primaryPort}/api/state`);
        const errCompat = checkDisarmed(compatState, `${paths.compatPort}/api/state`);
        const errResearch =
          researchOverview.status !== 200
            ? `${paths.primaryPort}/api/research/overview HTTP ${researchOverview.status}`
            : null;

        const firstErr = errListeners ?? errPrimary ?? errCompat ?? errResearch;
        if (!firstErr) {
          return { ok: true };
        }
        lastReason = firstErr;
      }
    } catch (err) {
      lastReason = err instanceof Error ? err.message : '헬스체크 연결 실패';
    }

    if (attempt < retries && retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  return { ok: false, reason: lastReason };
}

export function swapActiveAndPreviousDirectories(
  paths: ProdLayoutPaths,
  renameFn: (oldPath: string, newPath: string) => void = renameSync,
): void {
  assertNoSymlinkInChain(paths.activeDir);
  assertNoSymlinkInChain(paths.previousDir);
  const swapTemp = join(paths.srvRoot, `.swap-${process.pid}-${randomUUID()}`);
  assertNoSymlinkInChain(swapTemp);

  const hasActive = existsSync(paths.activeDir);
  const hasPrev = existsSync(paths.previousDir);
  if (!hasPrev) {
    throw new ProdCtlError(
      'PREVIOUS_RELEASE_MISSING',
      `롤백할 직전 릴리스 디렉터리(${paths.previousDir})가 존재하지 않습니다.`,
    );
  }

  if (hasActive) {
    let step = 0;
    try {
      renameFn(paths.activeDir, swapTemp);
      step = 1;
      renameFn(paths.previousDir, paths.activeDir);
      step = 2;
      renameFn(swapTemp, paths.previousDir);
      step = 3;
      chmodSync(paths.activeDir, 0o700);
      chmodSync(paths.previousDir, 0o700);
    } catch (swapErr) {
      if (step === 3) {
        try {
          if (existsSync(paths.previousDir) && !existsSync(swapTemp)) {
            renameSync(paths.previousDir, swapTemp);
            step = 2;
          }
        } catch {
          /* best-effort compensating restore */
        }
      }
      if (step === 2) {
        try {
          if (existsSync(paths.activeDir) && !existsSync(paths.previousDir)) {
            renameSync(paths.activeDir, paths.previousDir);
            step = 1;
          }
        } catch {
          /* activeDir은 이미 존재하므로 유지 */
        }
      }
      if (step === 1) {
        try {
          if (!existsSync(paths.activeDir) && existsSync(swapTemp)) {
            renameSync(swapTemp, paths.activeDir);
          }
        } catch {
          /* best-effort compensating restore */
        }
      }
      throw swapErr;
    }
  } else {
    renameFn(paths.previousDir, paths.activeDir);
    chmodSync(paths.activeDir, 0o700);
  }
}

/**
 * 승격 완료된 구 `previous` 임시 디렉터리(`.trash-prev-*`)를 물리 삭제하고, 삭제 실패 시 예외를 격리해 경고로 반환한다(#417).
 * `deploy` 경로에서는 `writeLastDeployMetadata`가 성공한 이후에만 호출해 메타 기록(`ENOSPC` 등) 실패 시 `previous` 복구 능력을 보존한다(`Opus m1`).
 */
export function cleanupPromotedTrashDirectory(params: {
  trashPrevPath: string | undefined;
  rmFn?: (targetPath: string, options: { recursive: boolean; force: boolean }) => void;
  onWarn?: (message: string) => void;
}): { trashCleanupWarning?: string; trashPrevPath?: string } {
  const { trashPrevPath } = params;
  if (!trashPrevPath || !existsSync(trashPrevPath)) {
    return {};
  }
  const rmFn = params.rmFn ?? rmSync;
  const onWarn = params.onWarn ?? ((msg: string) => console.warn(msg));
  try {
    rmFn(trashPrevPath, { recursive: true, force: true });
    return {};
  } catch (cleanupErr) {
    const detail = redactSensitive(
      cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
    );
    const trashCleanupWarning = `[prod-ctl] 구 previous 임시 디렉터리(${trashPrevPath}) 정리에 실패했으나 디렉터리 교체는 완료되어 배포를 계속 진행합니다: ${detail}`;
    try {
      onWarn(trashCleanupWarning);
    } catch {
      /* 경고 출력기 오류 격리 */
    }
    return {
      trashCleanupWarning,
      ...(existsSync(trashPrevPath) ? { trashPrevPath } : {}),
    };
  }
}

/**
 * 스테이징 디렉터리(`stagingDir`)를 `active`로 승격하고 기존 `active`를 `previous`로 보존한다.
 * 중간 `renameSync` 단계가 실패할 경우 역순 보상 복구(compensating rollback)를 수행하여
 * 어떤 경우에도 기존 `active` 디렉터리가 사라진 채로 끝나지 않도록 보호한다.
 * `deferTrashCleanup: true` 지정 시 구 `previous` 임시 폴더(`.trash-prev-*`) 물리 삭제를 지연하고 경로만 반환하여
 * 후속 `last-deploy.json` 기록 실패 시에도 직전 `previous`를 완벽히 원상 복구할 수 있게 한다(`Opus m1`).
 */
export function promoteStagingToActiveDirectory(params: {
  paths: ProdLayoutPaths;
  stagingDir: string;
  renameFn?: (oldPath: string, newPath: string) => void;
  rmFn?: (targetPath: string, options: { recursive: boolean; force: boolean }) => void;
  onWarn?: (message: string) => void;
  deferTrashCleanup?: boolean;
}): { trashCleanupWarning?: string; trashPrevPath?: string } {
  const { paths, stagingDir } = params;
  const renameFn = params.renameFn ?? renameSync;

  assertNoSymlinkInChain(paths.activeDir);
  assertNoSymlinkInChain(paths.previousDir);
  const trashPrev = join(paths.srvRoot, `.trash-prev-${process.pid}-${randomUUID()}`);
  assertNoSymlinkInChain(trashPrev);

  const hadPrev = existsSync(paths.previousDir);
  const hadActive = existsSync(paths.activeDir);
  let movedPrevToTrash = false;
  let movedActiveToPrev = false;
  let movedStagingToActive = false;

  try {
    if (hadPrev) {
      renameFn(paths.previousDir, trashPrev);
      movedPrevToTrash = true;
    }
    if (hadActive) {
      renameFn(paths.activeDir, paths.previousDir);
      movedActiveToPrev = true;
      chmodSync(paths.previousDir, 0o700);
    }
    renameFn(stagingDir, paths.activeDir);
    movedStagingToActive = true;
    chmodSync(paths.activeDir, 0o700);
  } catch (swapErr) {
    if (movedStagingToActive) {
      try {
        if (existsSync(paths.activeDir) && !existsSync(stagingDir)) {
          renameSync(paths.activeDir, stagingDir);
          movedStagingToActive = false;
        }
      } catch {
        /* activeDir 이미 존재 */
      }
    }
    if (!movedStagingToActive && movedActiveToPrev) {
      try {
        if (!existsSync(paths.activeDir) && existsSync(paths.previousDir)) {
          renameSync(paths.previousDir, paths.activeDir);
          movedActiveToPrev = false;
        }
      } catch {
        /* best-effort compensating restore */
      }
    }
    if (!movedActiveToPrev && movedPrevToTrash) {
      try {
        if (!existsSync(paths.previousDir) && existsSync(trashPrev)) {
          renameSync(trashPrev, paths.previousDir);
          movedPrevToTrash = false;
        }
      } catch {
        /* best-effort compensating restore */
      }
    }
    throw swapErr;
  }

  if (params.deferTrashCleanup === true) {
    return hadPrev && existsSync(trashPrev) ? { trashPrevPath: trashPrev } : {};
  }

  return cleanupPromotedTrashDirectory({
    trashPrevPath: hadPrev ? trashPrev : undefined,
    rmFn: params.rmFn,
    onWarn: params.onWarn,
  });
}

function createProdCtlErrorWithWarnings(
  code: ProdCtlErrorCode,
  message: string,
  extraWarnings?: string | readonly (string | undefined)[],
  cause?: unknown,
): ProdCtlError {
  const list =
    typeof extraWarnings === 'string'
      ? [extraWarnings]
      : Array.isArray(extraWarnings)
        ? extraWarnings.filter((w): w is string => typeof w === 'string' && w.length > 0)
        : [];
  if (list.length === 0) {
    return new ProdCtlError(code, message, cause !== undefined ? { cause } : undefined);
  }
  return new ProdCtlError(code, `${message} [부차 경고: ${list.join(' | ')}]`, {
    warnings: list,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function toBaselineFromMetadata(meta: LastDeployMetadata): SqliteSchemaBaseline {
  return {
    workspaceUserVersion: meta.preSchemaUserVersion,
    workspaceSchemaVersion: meta.preWorkspaceSchemaVersion,
    workspaceSchemaHash: meta.preWorkspaceSchemaHash,
    researchUserVersion: meta.preResearchUserVersion,
    researchSchemaHash: meta.preResearchSchemaHash,
    schemaHash: meta.preSchemaHash,
  };
}

export interface ProdCtlCliOptions {
  subcommand: ProdCtlSubcommand;
  dryRun?: boolean;
  sourceRepoDir?: string;
  targetRef?: string;
  importFromDir?: string;
  emptyInit?: boolean;
  offlineService?: boolean;
  snapshotName?: string;
  confirmRestore?: boolean;
}

export interface RunProdCtlOptions extends ProdCtlCliOptions {
  deps?: ProdCtlDependencies;
}

/**
 * `prod-ctl.ts` 핵심 오케스트레이션 진입 함수(CLI 및 단위·통합 테스트 공용).
 * 시각(`now`), 잠금 경로(`kisLockPath`), 홈 경로(`homeDir`), 포트 오버라이드는 CLI 플래그로 노출하지 않으며
 * 오직 프로그래밍 테스트 진입점의 `deps`를 통해서만 주입 가능하다.
 */
export async function runProdCtl(
  options: RunProdCtlOptions,
  injectedDeps?: ProdCtlDependencies,
): Promise<Record<string, unknown>> {
  const dryRun = options.dryRun === true;
  const deps = injectedDeps ?? options.deps ?? {};
  const paths = resolveProdLayoutPaths({
    homeDir: deps.homeDir,
    kisLockPath: deps.kisLockPath,
    primaryPort: deps.primaryPort,
    compatPort: deps.compatPort,
  });
  const nowFn = deps.now ?? Date.now;
  const systemctl = deps.systemctl ?? createDefaultSystemctlAdapter();
  const fetchJson = deps.fetchJson ?? defaultFetchJson;
  const inspectLoopbackListeners =
    deps.inspectLoopbackListeners ?? defaultInspectLoopbackListeners;
  const acquireExclusiveLocks = deps.acquireExclusiveLocks ?? defaultAcquireExclusiveFlocks;
  const resolveAndVerifyGitTarget =
    deps.resolveAndVerifyGitTarget ?? defaultResolveAndVerifyGitTarget;
  const buildReleaseInStaging = deps.buildReleaseInStaging ?? defaultBuildReleaseInStaging;
  const readSchemaSignature = deps.readSchemaSignature ?? readSqliteSchemaSignature;
  const probeReleaseResearchSchema =
    deps.probeReleaseResearchSchema ?? probeReleaseInitialResearchSchema;
  const writeLastDeployMetadata = deps.writeLastDeployMetadata ?? writeAtomicJson0600;
  const healthRetries = deps.healthcheckRetries ?? DEFAULT_HEALTHCHECK_RETRIES;
  const healthRetryDelayMs = deps.healthcheckRetryDelayMs ?? DEFAULT_HEALTHCHECK_RETRY_DELAY_MS;

  // 1) status
  if (options.subcommand === 'status') {
    const serviceState = await systemctl.isActive();
    const listeners = await inspectLoopbackListeners([paths.compatPort, paths.primaryPort]);
    const allLoopbackOnly =
      listeners.length > 0 && listeners.every((l) => l.localAddress === '127.0.0.1');
    let runtimeState: { reachable: boolean; armed: boolean | null; phase: string | null } = {
      reachable: false,
      armed: null,
      phase: null,
    };
    try {
      const resp = await fetchJson(`http://127.0.0.1:${paths.primaryPort}/api/state`, 2_500);
      if (resp.status === 200 && typeof resp.body === 'object' && resp.body !== null) {
        const ap = (resp.body as { autopilot?: { armed?: unknown; phase?: unknown } }).autopilot;
        runtimeState = {
          reachable: true,
          armed: typeof ap?.armed === 'boolean' ? ap.armed : null,
          phase: typeof ap?.phase === 'string' ? ap.phase : null,
        };
      }
    } catch {
      /* offline */
    }

    let latestSnapshot: string | null = null;
    if (existsSync(paths.backupDir)) {
      const snaps = readdirSync(paths.backupDir)
        .filter((n) => !n.startsWith('.'))
        .sort();
      latestSnapshot = snaps.at(-1) ?? null;
    }

    return {
      command: 'status',
      dryRun,
      serviceState,
      activeReleaseSha: existsSync(paths.activeDir) ? readReleaseSha(paths.activeDir) : null,
      previousReleaseSha: existsSync(paths.previousDir) ? readReleaseSha(paths.previousDir) : null,
      lastDeploy: readLastDeployMetadata(paths.lastDeployPath),
      listeners,
      allLoopbackOnly,
      runtimeState,
      latestBackupSnapshot: latestSnapshot,
    };
  }

  // 2) init (최초 1회 부트스트랩)
  if (options.subcommand === 'init') {
    const hasImport = Boolean(options.importFromDir?.trim());
    const hasEmpty = options.emptyInit === true;
    if (hasImport === hasEmpty) {
      throw new ProdCtlError(
        'INVALID_ARGS',
        "init 서브커맨드는 '--import-from <기존_데이터_디렉터리>' 또는 '--empty' 중 정확히 하나를 명시해야 합니다.",
      );
    }

    const destWorkspace = join(paths.dataDir, WORKSPACE_DB_FILENAME);
    if (existsSync(destWorkspace)) {
      throw new ProdCtlError(
        'INIT_ALREADY_EXISTS',
        `운영 원장(${destWorkspace})이 이미 존재합니다. 기존 원장 보호를 위해 재초기화를 거부했습니다.`,
      );
    }

    if (hasImport) {
      await assertServiceStoppedAndPortsFree({
        paths,
        systemctl,
        inspectLoopbackListeners,
        errorCode: 'INIT_SERVICE_NOT_STOPPED',
        operationLabel: '원장 초기 이관(init --import-from)',
      });
      const srcDirPreview = assertNoSymlinkInChain(resolve(options.importFromDir!.trim()));
      const srcWsPreview = join(srcDirPreview, WORKSPACE_DB_FILENAME);
      const srcWsStatPreview = lstatSync(srcWsPreview, { throwIfNoEntry: false });
      if (!srcWsStatPreview || srcWsStatPreview.isSymbolicLink() || !srcWsStatPreview.isFile()) {
        throw new ProdCtlError(
          'INIT_SOURCE_INVALID',
          `이관할 원본 workspace.sqlite가 존재하지 않거나 일반 파일이 아닙니다: ${srcWsPreview}`,
        );
      }
    }

    if (dryRun) {
      return {
        command: 'init',
        dryRun: true,
        mode: hasImport ? 'import' : 'empty',
        importFromDir: hasImport ? resolve(options.importFromDir!.trim()) : null,
        plannedDirectories: [
          paths.srvRoot,
          paths.dataDir,
          paths.backupDir,
          paths.rehearsalRoot,
          paths.accountLeasesDir,
          paths.kisIpcDir,
          paths.configDir,
        ],
      };
    }

    for (const dir of [
      paths.srvRoot,
      paths.dataDir,
      paths.stateRoot,
      paths.backupDir,
      paths.rehearsalRoot,
      paths.accountLeasesDir,
      paths.kisIpcDir,
      paths.configDir,
    ]) {
      ensureDir0700(dir);
    }

    const releaseLocks = await acquireExclusiveLocks([paths.kisLockPath, paths.prodOpsLockPath]);
    const cleanupInitTempFiles = (): void => {
      if (!existsSync(paths.dataDir)) return;
      for (const entryName of readdirSync(paths.dataDir)) {
        if (entryName.startsWith('.init-tmp-')) {
          rmSync(join(paths.dataDir, entryName), { force: true });
        }
      }
    };

    try {
      if (existsSync(destWorkspace)) {
        throw new ProdCtlError(
          'INIT_ALREADY_EXISTS',
          `운영 원장(${destWorkspace})이 이미 존재합니다. 기존 원장 보호를 위해 재초기화를 거부했습니다.`,
        );
      }

      let sourceSignature: SqliteSchemaSignature | undefined;
      if (hasImport) {
        await assertServiceStoppedAndPortsFree({
          paths,
          systemctl,
          inspectLoopbackListeners,
          errorCode: 'INIT_SERVICE_NOT_STOPPED',
          operationLabel: '원장 초기 이관(init --import-from)',
        });

        const srcDir = assertNoSymlinkInChain(resolve(options.importFromDir!.trim()));
        const srcWs = join(srcDir, WORKSPACE_DB_FILENAME);
        const srcWsStat = lstatSync(srcWs, { throwIfNoEntry: false });
        if (!srcWsStat || srcWsStat.isSymbolicLink() || !srcWsStat.isFile()) {
          throw new ProdCtlError(
            'INIT_SOURCE_INVALID',
            `이관할 원본 workspace.sqlite가 존재하지 않거나 일반 파일이 아닙니다: ${srcWs}`,
          );
        }

        sourceSignature = readSqliteSchemaSignature(srcDir);

        // account-leases.sqlite 및 잔존 -wal/-shm은 절대 복사하지 않고,
        // .init-tmp-<uuid>.sqlite(0600)에 백업 · integrity_check · 행 수 검증을 모두 통과한 뒤 원자적 renameSync로 게시한다.
        const stagedImports: Array<{ dbName: string; tmpPath: string; destPath: string }> = [];
        try {
          const stagedCounts: Record<string, number> = {};
          for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME] as const) {
            const srcDbPath = join(srcDir, dbName);
            const st = lstatSync(srcDbPath, { throwIfNoEntry: false });
            if (!st) continue;
            if (st.isSymbolicLink() || !st.isFile()) {
              throw new ProdCtlError(
                'SYMLINK_FORBIDDEN',
                `원본 SQLite 파일이 심볼릭 링크이거나 일반 파일이 아닙니다: ${srcDbPath}`,
              );
            }
            const destDbPath = join(paths.dataDir, dbName);
            const tmpDbPath = join(paths.dataDir, `.init-tmp-${randomUUID()}.sqlite`);
            assertNoSymlinkInChain(tmpDbPath);
            stagedImports.push({ dbName, tmpPath: tmpDbPath, destPath: destDbPath });

            const srcDb = new DatabaseSync(srcDbPath, {
              open: true,
              readOnly: true,
              timeout: 5_000,
            });
            try {
              await sqliteOnlineBackup(srcDb, tmpDbPath, { rate: 128 });
            } finally {
              srcDb.close();
            }
            chmodSync(tmpDbPath, 0o600);

            const verifyTmp = new DatabaseSync(tmpDbPath, { timeout: 5_000 });
            try {
              verifyTmp.exec('PRAGMA journal_mode = DELETE;');
              const ic = verifyTmp.prepare('PRAGMA integrity_check').all() as Array<{
                integrity_check?: unknown;
              }>;
              if (
                ic.length !== 1 ||
                String(ic[0]?.integrity_check ?? '').toLowerCase() !== 'ok'
              ) {
                throw new ProdCtlError(
                  'INIT_SOURCE_INVALID',
                  `이관 사본(${dbName})의 PRAGMA integrity_check 검증에 실패했습니다.`,
                );
              }

              const prefix = dbName === WORKSPACE_DB_FILENAME ? 'workspace' : 'research';
              const reqTables =
                dbName === WORKSPACE_DB_FILENAME
                  ? WORKSPACE_REQUIRED_TABLES
                  : RESEARCH_REQUIRED_TABLES;
              const existingTables = new Set(
                (
                  verifyTmp
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                    .all() as Array<{ name?: unknown }>
                ).map((r) => String(r.name ?? '')),
              );
              for (const tbl of reqTables) {
                if (!existingTables.has(tbl)) {
                  throw new ProdCtlError(
                    'INIT_SOURCE_INVALID',
                    `이관 사본(${dbName})에 필수 핵심 테이블(${tbl})이 누락되었습니다.`,
                  );
                }
                const cntRow = verifyTmp
                  .prepare(`SELECT COUNT(*) AS cnt FROM "${tbl}"`)
                  .get() as { cnt?: unknown };
                stagedCounts[`${prefix}.${tbl}`] = Number(cntRow?.cnt ?? 0);
              }
            } finally {
              verifyTmp.close();
            }
            for (const sidecar of SQLITE_SIDECAR_ONLY) {
              rmSync(`${tmpDbPath}${sidecar}`, { force: true });
            }
            chmodSync(tmpDbPath, 0o600);
          }

          for (const [tblKey, srcCnt] of Object.entries(sourceSignature.tableCounts)) {
            if (stagedCounts[tblKey] !== srcCnt) {
              throw new ProdCtlError(
                'REHEARSAL_ROW_COUNT_MISMATCH',
                `초기 이관 핵심 테이블(${tblKey}) 행 수 불일치: 원본 ${srcCnt} vs 이관 사본 ${String(stagedCounts[tblKey])}`,
              );
            }
          }

          for (const item of stagedImports) {
            assertNoSymlinkInChain(item.destPath);
            renameSync(item.tmpPath, item.destPath);
            chmodSync(item.destPath, 0o600);
          }
        } finally {
          for (const item of stagedImports) {
            for (const suffix of SQLITE_ALL_SUFFIXES) {
              rmSync(`${item.tmpPath}${suffix}`, { force: true });
            }
          }
          cleanupInitTempFiles();
        }
      } else {
        // --empty 명시 신규 빈 원장 부트스트랩 (임시 파일 생성 후 원자적 게시)
        const tmpEmptyPath = join(paths.dataDir, `.init-tmp-${randomUUID()}.sqlite`);
        assertNoSymlinkInChain(tmpEmptyPath);
        try {
          const store = new Store(tmpEmptyPath, {
            leaseOptions: { leaseDir: paths.accountLeasesDir },
          });
          store.close();
          const normalizeDb = new DatabaseSync(tmpEmptyPath, { timeout: 5_000 });
          try {
            normalizeDb.exec('PRAGMA journal_mode = DELETE;');
            const ic = normalizeDb.prepare('PRAGMA integrity_check').all() as Array<{
              integrity_check?: unknown;
            }>;
            if (
              ic.length !== 1 ||
              String(ic[0]?.integrity_check ?? '').toLowerCase() !== 'ok'
            ) {
              throw new ProdCtlError(
                'INIT_SOURCE_INVALID',
                '빈 원장 초기화 임시 파일의 PRAGMA integrity_check에 실패했습니다.',
              );
            }
          } finally {
            normalizeDb.close();
          }
          for (const sidecar of SQLITE_SIDECAR_ONLY) {
            rmSync(`${tmpEmptyPath}${sidecar}`, { force: true });
          }
          chmodSync(tmpEmptyPath, 0o600);
          assertNoSymlinkInChain(destWorkspace);
          renameSync(tmpEmptyPath, destWorkspace);
          chmodSync(destWorkspace, 0o600);
          rmSync(join(paths.dataDir, ACCOUNT_LEASES_DB_FILENAME), { force: true });
          sourceSignature = readSqliteSchemaSignature(paths.dataDir);
        } finally {
          for (const suffix of SQLITE_ALL_SUFFIXES) {
            rmSync(`${tmpEmptyPath}${suffix}`, { force: true });
          }
          cleanupInitTempFiles();
        }
      }

      const initialBackup = await runSqliteBackup({
        dataDir: paths.dataDir,
        backupRootDir: paths.backupDir,
        now: nowFn,
        env: {
          HOME: paths.homeDir,
          STOCK_DATA_DIR: paths.dataDir,
          STOCK_BACKUP_DIR: paths.backupDir,
        },
      });
      const rehearsal = rehearseSnapshotWithRowCountCheck({
        snapshotDir: initialBackup.snapshotDir,
        liveDataDir: paths.dataDir,
        rehearsalRoot: paths.rehearsalRoot,
        preCounts: sourceSignature.tableCounts,
        postCounts: sourceSignature.tableCounts,
      });

      return {
        command: 'init',
        dryRun: false,
        mode: hasImport ? 'import' : 'empty',
        dataDir: paths.dataDir,
        initialSnapshotName: initialBackup.snapshotName,
        rehearsalTempCleaned: rehearsal.rehearsalTempCleaned,
        tableCounts: rehearsal.snapshotTableCounts,
      };
    } finally {
      cleanupInitTempFiles();
      await releaseLocks();
    }
  }

  // 3) deploy
  if (options.subcommand === 'deploy') {
    const timeGuard = evaluateKrxDeployTimeGuard(nowFn());
    if (!timeGuard.allowed) {
      throw new ProdCtlError(
        timeGuard.reasonCode ?? 'KRX_TRADING_HOURS_BLOCKED',
        timeGuard.reason ?? '배포 차단 시간대입니다.',
      );
    }

    const sourceRepoDir = resolve(options.sourceRepoDir?.trim() || process.cwd());
    const livePrecheck = await verifyLiveServiceDeploySafe({
      paths,
      offlineService: options.offlineService === true,
      systemctl,
      fetchJson,
      inspectLoopbackListeners,
    });
    const gitTarget = await resolveAndVerifyGitTarget({
      sourceRepoDir,
      requestedRef: options.targetRef,
    });

    if (dryRun) {
      return {
        command: 'deploy',
        dryRun: true,
        timeGuard,
        livePrecheck,
        targetSha: gitTarget.targetSha,
        plannedActions: [
          'acquire_exclusive_flocks',
          'online_sqlite_backup_and_0700_rehearsal',
          'staging_build_before_stop',
          'toctou_recheck_and_short_stop',
          'atomic_active_previous_swap',
          'start_and_4point_healthcheck',
        ],
      };
    }

    const releaseLocks = await acquireExclusiveLocks([paths.kisLockPath, paths.prodOpsLockPath]);
    let stagingDir: string | null = null;
    try {
      for (const dir of [paths.srvRoot, paths.stateRoot, paths.backupDir, paths.rehearsalRoot]) {
        ensureDir0700(dir);
      }
      if (!existsSync(join(paths.dataDir, WORKSPACE_DB_FILENAME))) {
        throw new ProdCtlError(
          'INIT_SOURCE_INVALID',
          `운영 원장(${join(paths.dataDir, WORKSPACE_DB_FILENAME)})이 존재하지 않습니다. 먼저 'prod:ctl -- init'을 수행하세요.`,
        );
      }

      // 정지 전 스키마 측정 + 온라인 백업 + 0700 사본 복원 리허설(행 수 일치 검증)
      const preSchema = readSchemaSignature(paths.dataDir);
      const backupSummary = await runSqliteBackup({
        dataDir: paths.dataDir,
        backupRootDir: paths.backupDir,
        now: nowFn,
        env: {
          HOME: paths.homeDir,
          STOCK_DATA_DIR: paths.dataDir,
          STOCK_BACKUP_DIR: paths.backupDir,
        },
      });
      const postBackupSchema = readSchemaSignature(paths.dataDir);
      const rehearsal = rehearseSnapshotWithRowCountCheck({
        snapshotDir: backupSummary.snapshotDir,
        liveDataDir: paths.dataDir,
        rehearsalRoot: paths.rehearsalRoot,
        preCounts: preSchema.tableCounts,
        postCounts: postBackupSchema.tableCounts,
      });

      // 서비스 정지 전 스테이징 빌드 완료
      stagingDir = join(
        paths.srvRoot,
        `.staging-${gitTarget.shortSha}-${randomUUID().slice(0, 8)}`,
      );
      await buildReleaseInStaging({
        sourceRepoDir,
        targetSha: gitTarget.targetSha,
        stagingDir,
      });
      const stagingResearchSchema = probeReleaseResearchSchema(stagingDir);
      writeAtomicJson0600(join(stagingDir, RELEASE_META_FILENAME), {
        sha: gitTarget.targetSha,
        builtAt: new Date(nowFn()).toISOString(),
        ...(stagingResearchSchema ? { initialResearchSchema: stagingResearchSchema } : {}),
      });
      chmodSync(stagingDir, 0o700);

      // 정지 직전 TOCTOU 재검증 (빌드 도중 08:00 KST 장전 차단창 진입 여부 및 서비스 무장·미결 상태)
      const preStopTimeGuard = evaluateKrxDeployTimeGuard(nowFn());
      if (!preStopTimeGuard.allowed) {
        throw new ProdCtlError(
          preStopTimeGuard.reasonCode ?? 'KRX_TRADING_HOURS_BLOCKED',
          preStopTimeGuard.reason ??
            '스테이징 빌드 중 KRX 배포 차단 시간대에 진입하여 서비스 정지 없이 배포를 중단했습니다.',
        );
      }
      await verifyLiveServiceDeploySafe({
        paths,
        offlineService: options.offlineService === true,
        systemctl,
        fetchJson,
        inspectLoopbackListeners,
      });

      const previousActiveSha = existsSync(paths.activeDir)
        ? readReleaseSha(paths.activeDir)
        : null;
      const hadActiveBeforeStop = existsSync(paths.activeDir);
      const hadPreviousBeforeStop = existsSync(paths.previousDir);
      const stagingPathToPromote = stagingDir;
      let promoteResult: { trashCleanupWarning?: string; trashPrevPath?: string } = {};
      let promotedToActive = false;

      await systemctl.stop();

      const deployMeta: LastDeployMetadata = {
        schemaVersion: 1,
        previousSha: previousActiveSha,
        activeSha: gitTarget.targetSha,
        preDeployBackupSnapshot: backupSummary.snapshotName,
        preSchemaUserVersion: preSchema.workspaceUserVersion,
        preWorkspaceSchemaVersion: preSchema.workspaceSchemaVersion,
        preWorkspaceSchemaHash: preSchema.workspaceSchemaHash,
        preResearchUserVersion: preSchema.researchUserVersion,
        preResearchSchemaHash: preSchema.researchSchemaHash,
        preSchemaHash: preSchema.schemaHash,
        deployedAt: new Date(nowFn()).toISOString(),
      };

      try {
        // 원자적 실디렉터리 교체: old previous -> trash(삭제 지연), active -> previous, staging -> active (부분 실패 보상 복구)
        // Opus m1(#417): writeLastDeployMetadata가 성공하기 전까지 trashPrev 물리 삭제를 지연하여
        // ENOSPC 등으로 메타 기록이 실패해도 직전 previous를 100% 원상 복구하고 롤백 능력을 보존한다.
        promoteResult = promoteStagingToActiveDirectory({
          paths,
          stagingDir: stagingPathToPromote,
          renameFn: deps.renameFn,
          rmFn: deps.trashRmFn,
          onWarn: deps.onWarn,
          deferTrashCleanup: true,
        });
        stagingDir = null;
        promotedToActive = true;

        writeLastDeployMetadata(paths.lastDeployPath, deployMeta);
      } catch (swapOrMetaErr) {
        let prevRestoreWarning: string | undefined;
        if (promotedToActive) {
          try {
            if (existsSync(paths.activeDir) && !existsSync(stagingPathToPromote)) {
              renameSync(paths.activeDir, stagingPathToPromote);
              stagingDir = stagingPathToPromote;
            }
          } catch {
            /* best-effort staging 복귀 */
          }
          if (hadActiveBeforeStop) {
            try {
              if (!existsSync(paths.activeDir) && existsSync(paths.previousDir)) {
                renameSync(paths.previousDir, paths.activeDir);
                chmodSync(paths.activeDir, 0o700);
              }
            } catch {
              /* best-effort active 원상 복구 */
            }
          }
          if (hadPreviousBeforeStop && promoteResult.trashPrevPath) {
            const residualTrashPrevPath = promoteResult.trashPrevPath;
            try {
              if (!existsSync(paths.previousDir) && existsSync(residualTrashPrevPath)) {
                (deps.renameFn ?? renameSync)(residualTrashPrevPath, paths.previousDir);
                chmodSync(paths.previousDir, 0o700);
                promoteResult = { ...promoteResult, trashPrevPath: undefined };
              }
            } catch (prevRestoreErr) {
              const prevRestoreDetail = redactSensitive(
                prevRestoreErr instanceof Error ? prevRestoreErr.message : String(prevRestoreErr),
              );
              prevRestoreWarning = `[prod-ctl] 직전 previous 원상 복구(rename)에 실패해 기존 previous 사본이 임시 경로(${residualTrashPrevPath})에 보존되어 있습니다(${prevRestoreDetail}). 수동 복구 단서: '${paths.previousDir}' 경로 상태를 점검한 뒤 '${residualTrashPrevPath}' 디렉터리를 previous로 수동 복원하세요.`;
              try {
                (deps.onWarn ?? ((msg: string) => console.warn(msg)))(prevRestoreWarning);
              } catch {
                /* 경고 출력기 오류 격리 */
              }
            }
          }
        }

        const activeRestored = hadActiveBeforeStop
          ? existsSync(paths.activeDir) &&
            (!previousActiveSha || readReleaseSha(paths.activeDir) === previousActiveSha)
          : !existsSync(paths.activeDir);
        const restoreSummary = activeRestored
          ? hadActiveBeforeStop
            ? hadPreviousBeforeStop && !existsSync(paths.previousDir)
              ? promoteResult.trashPrevPath
                ? `active 원상 복구 완료(구 previous 복구 미확인 — 임시 보존 경로: ${promoteResult.trashPrevPath})`
                : 'active 원상 복구 완료(구 previous 복구 미확인)'
              : 'active 원상 복구 완료'
            : '초기 미배치 상태 복구 완료'
          : 'active 원상 복구 미확인';

        let restartSummary: string;
        if (options.offlineService === true) {
          restartSummary = '재기동 생략(--offline-service 정지 상태 유지)';
        } else if (!hadActiveBeforeStop || !activeRestored) {
          restartSummary = '재기동 생략(기존 active 디렉터리 복구 미확인)';
        } else {
          try {
            await systemctl.start();
            restartSummary = '직전 active 릴리스 best-effort 재기동 1회 성공';
          } catch (restartErr) {
            const restartDetail = redactSensitive(
              restartErr instanceof Error ? restartErr.message : String(restartErr),
            );
            restartSummary = `직전 active 릴리스 best-effort 재기동 1회 실패(${restartDetail})`;
          }
        }

        const errCode: ProdCtlErrorCode =
          swapOrMetaErr instanceof ProdCtlError ? swapOrMetaErr.code : 'RELEASE_SWAP_FAILED';
        const rawErrMsg = redactSensitive(
          swapOrMetaErr instanceof Error ? swapOrMetaErr.message : String(swapOrMetaErr),
        );
        throw createProdCtlErrorWithWarnings(
          errCode,
          `서비스 정지 후 릴리스 디렉터리 승격·last-deploy.json 기록 중 오류가 발생했습니다(${rawErrMsg}; 보상 복구=${restoreSummary}; 재기동=${restartSummary}). 수동 복구 점검: 'systemctl --user status ${PROD_SERVICE_UNIT}', 'journalctl --user -u ${PROD_SERVICE_UNIT} -n 100 --no-pager', 'npm run prod:ctl -- status'로 서비스·디렉터리 상태를 확인하고, 필요 시 'npm run prod:ctl -- deploy${options.offlineService ? ' --offline-service' : ''}' 또는 'npm run prod:ctl -- rollback --offline-service'로 복구하세요.`,
          [promoteResult.trashCleanupWarning, prevRestoreWarning],
          swapOrMetaErr,
        );
      }

      // writeLastDeployMetadata 성공 이후에만 지연된 trashPrev 물리 삭제를 수행한다(Opus m1).
      if (promoteResult.trashPrevPath) {
        promoteResult = cleanupPromotedTrashDirectory({
          trashPrevPath: promoteResult.trashPrevPath,
          rmFn: deps.trashRmFn,
          onWarn: deps.onWarn,
        });
        if (promoteResult.trashCleanupWarning) {
          deployMeta.warnings = [promoteResult.trashCleanupWarning];
          try {
            writeLastDeployMetadata(paths.lastDeployPath, deployMeta);
          } catch {
            /* 이미 커밋된 last-deploy.json 메타데이터는 그대로 보존 */
          }
        }
      }

      const trashWarning = promoteResult.trashCleanupWarning;
      const stopVerifyManualHint = `수동 복구 점검: 'systemctl --user status ${PROD_SERVICE_UNIT}', 'journalctl --user -u ${PROD_SERVICE_UNIT} -n 100 --no-pager' 및 ${paths.compatPort}/${paths.primaryPort} 포트 리스너 종료를 먼저 확인한 뒤, DB 스키마 변경이 없으면 'npm run prod:ctl -- rollback --offline-service'(원장 복원이 필요하면 'npm run prod:ctl -- restore --snapshot ${backupSummary.snapshotName} --confirm-restore' 후 롤백)를 실행하세요.`;

      let health: { ok: true } | { ok: false; reason: string };
      try {
        await systemctl.start();
        health = await verifyPostStartHealth({
          paths,
          systemctl,
          fetchJson,
          inspectLoopbackListeners,
          retries: healthRetries,
          retryDelayMs: healthRetryDelayMs,
        });
      } catch (startErr) {
        health = {
          ok: false,
          reason: startErr instanceof Error ? startErr.message : String(startErr),
        };
      }

      if (!health.ok) {
        // R2-m1: WAL·기동 중 스키마 변경 경합을 차단하기 위해 반드시 서비스 정지 및 정지 상태 확인을
        // 먼저 완료한 뒤 DB 스키마를 판독한다.
        let stopErrMessage: string | null = null;
        try {
          await systemctl.stop();
        } catch (stopErr) {
          stopErrMessage = stopErr instanceof Error ? stopErr.message : String(stopErr);
        }
        let stoppedState: string;
        try {
          stoppedState = await systemctl.isActive();
        } catch (stateErr) {
          const detail = stateErr instanceof Error ? stateErr.message : String(stateErr);
          throw createProdCtlErrorWithWarnings(
            'HEALTHCHECK_FAILED',
            `배포 후 헬스체크 실패(${health.reason}) 후 ${PROD_SERVICE_UNIT} 정지 상태 조회에 실패해 스키마 판독·자동 롤백을 중단했습니다(${detail}${stopErrMessage ? `; stop 오류: ${stopErrMessage}` : ''}). ${stopVerifyManualHint}`,
            trashWarning,
          );
        }
        let remainingListeners: LoopbackListenerEntry[];
        try {
          remainingListeners = await inspectLoopbackListeners([paths.compatPort, paths.primaryPort]);
        } catch (listenerErr) {
          const detail = listenerErr instanceof Error ? listenerErr.message : String(listenerErr);
          throw createProdCtlErrorWithWarnings(
            'HEALTHCHECK_FAILED',
            `배포 후 헬스체크 실패(${health.reason}) 후 정지 상태 루프백 리스너 확인에 실패해 스키마 판독·자동 롤백을 중단했습니다(${detail}${stopErrMessage ? `; stop 오류: ${stopErrMessage}` : ''}). ${stopVerifyManualHint}`,
            trashWarning,
          );
        }
        const confirmedStopped =
          (stoppedState === 'inactive' || stoppedState === 'failed') &&
          remainingListeners.length === 0;
        if (!confirmedStopped) {
          throw createProdCtlErrorWithWarnings(
            'HEALTHCHECK_FAILED',
            `배포 후 헬스체크 실패(${health.reason}) 후 ${PROD_SERVICE_UNIT} 정지 확인에 실패해(service=${stoppedState}, listeners=${remainingListeners.length}${stopErrMessage ? `, stop 오류: ${stopErrMessage}` : ''}) 스키마 판독 및 자동 롤백을 중단했습니다(Fail-Closed). ${stopVerifyManualHint}`,
            trashWarning,
          );
        }

        let postFailSchema: SqliteSchemaSignature;
        let hasPreviousRelease: boolean;
        let schemaUnchanged: boolean;
        try {
          postFailSchema = readSchemaSignature(paths.dataDir);
          hasPreviousRelease = existsSync(paths.previousDir);
          schemaUnchanged = isSqliteSchemaCompatibleForRollback(preSchema, postFailSchema, {
            targetReleaseInitialResearchSchema: hasPreviousRelease
              ? () =>
                  resolveReleaseInitialResearchSchema(paths.previousDir, probeReleaseResearchSchema)
              : () => getStandardInitialResearchSchemaSignature(),
          });
        } catch (schemaInspectErr) {
          const schemaErrDetail = redactSensitive(
            schemaInspectErr instanceof Error ? schemaInspectErr.message : String(schemaInspectErr),
          );
          throw createProdCtlErrorWithWarnings(
            'HEALTHCHECK_FAILED',
            `배포 후 헬스체크 실패(${health.reason})로 서비스를 안전 정지했으나, 자동 롤백 전 DB 스키마 호환성 판독 중 추가 예외가 발생해 자동 코드 롤백을 중단했습니다(${schemaErrDetail}). ${stopVerifyManualHint}`,
            trashWarning,
            schemaInspectErr,
          );
        }

        if (!schemaUnchanged) {
          throw createProdCtlErrorWithWarnings(
            'HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED',
            `배포 후 헬스체크 실패(${health.reason}) 및 DB 스키마 변경(workspace user_version ${preSchema.workspaceUserVersion}->${postFailSchema.workspaceUserVersion}, schema_version ${String(preSchema.workspaceSchemaVersion)}->${String(postFailSchema.workspaceSchemaVersion)}, research user_version ${String(preSchema.researchUserVersion)}->${String(postFailSchema.researchUserVersion)})이 감지되어 자동 코드 롤백을 중단했습니다. 수동 복구: npm run prod:ctl -- restore --snapshot ${backupSummary.snapshotName} --confirm-restore`,
            trashWarning,
          );
        }

        if (hasPreviousRelease) {
          try {
            swapActiveAndPreviousDirectories(paths, deps.renameFn);
          } catch (autoSwapErr) {
            const swapErrCode: ProdCtlErrorCode =
              autoSwapErr instanceof ProdCtlError ? autoSwapErr.code : 'RELEASE_SWAP_FAILED';
            const swapErrDetail = redactSensitive(
              autoSwapErr instanceof Error ? autoSwapErr.message : String(autoSwapErr),
            );
            let curActiveDesc = 'missing';
            let curPrevDesc = 'missing';
            try {
              if (existsSync(paths.activeDir)) {
                curActiveDesc = readReleaseSha(paths.activeDir) ?? 'present(sha-unreadable)';
              }
            } catch {
              curActiveDesc = 'inspect-failed';
            }
            try {
              if (existsSync(paths.previousDir)) {
                curPrevDesc = readReleaseSha(paths.previousDir) ?? 'present(sha-unreadable)';
              }
            } catch {
              curPrevDesc = 'inspect-failed';
            }
            throw createProdCtlErrorWithWarnings(
              swapErrCode,
              `신규 릴리스 헬스체크 실패(${health.reason})로 서비스를 정지하고 자동 코드 롤백 디렉터리 교체(active<->previous)를 시도했으나 스왑 중 추가 예외가 발생해 서비스를 정지 상태로 유지했습니다(${swapErrDetail}; 현재 active=${curActiveDesc}, previous=${curPrevDesc}). ${stopVerifyManualHint}`,
              trashWarning,
              autoSwapErr,
            );
          }

          let autoRollbackMetaWarning: string | undefined;
          try {
            writeLastDeployMetadata(paths.lastDeployPath, {
              ...deployMeta,
              activeSha: previousActiveSha ?? 'rolled-back',
              previousSha: gitTarget.targetSha,
              rolledBackAt: new Date(nowFn()).toISOString(),
              rollbackReason: health.reason,
            });
          } catch (autoMetaErr) {
            const metaErrDetail = redactSensitive(
              autoMetaErr instanceof Error ? autoMetaErr.message : String(autoMetaErr),
            );
            autoRollbackMetaWarning = `[prod-ctl] 자동 코드 롤백 디렉터리 교체(active 복구)는 완료되었으나 last-deploy.json 롤백 메타데이터 기록에 실패해 실제 디렉터리와 last-deploy.json 불일치 가능성이 있습니다(${metaErrDetail}). 주의: 이미 active/previous가 자동 롤백으로 교체된 상태이므로 수동 rollback 금지(실패한 신규 릴리스로 역교체 위험) — 디스크 여유 공간 확보 후 'npm run prod:ctl -- status' 및 active 디렉터리(.release-meta.json)를 먼저 확인하세요.`;
            try {
              (deps.onWarn ?? ((msg: string) => console.warn(msg)))(autoRollbackMetaWarning);
            } catch {
              /* 경고 출력기 오류 격리 */
            }
          }
          const rollbackWarnings = [trashWarning, autoRollbackMetaWarning];

          let rollbackHealth: { ok: true } | { ok: false; reason: string };
          try {
            await systemctl.start();
            rollbackHealth = await verifyPostStartHealth({
              paths,
              systemctl,
              fetchJson,
              inspectLoopbackListeners,
              retries: healthRetries,
              retryDelayMs: healthRetryDelayMs,
            });
          } catch (rollbackStartErr) {
            rollbackHealth = {
              ok: false,
              reason:
                rollbackStartErr instanceof Error
                  ? rollbackStartErr.message
                  : String(rollbackStartErr),
            };
          }
          if (!rollbackHealth.ok) {
            let stopDetail = '';
            try {
              await systemctl.stop();
            } catch (stopErr) {
              stopDetail = ` (정지 중 추가 오류: ${stopErr instanceof Error ? stopErr.message : String(stopErr)})`;
            }
            throw createProdCtlErrorWithWarnings(
              'AUTO_ROLLBACK_HEALTHCHECK_FAILED',
              `신규 릴리스 헬스체크 실패(${health.reason}) 후 직전 릴리스 자동 코드 롤백마저 헬스체크에 실패(${rollbackHealth.reason})하여 서비스를 안전 정지했습니다${stopDetail}. 수동 복구: 'systemctl --user status ${PROD_SERVICE_UNIT}', 'journalctl --user -u ${PROD_SERVICE_UNIT} -n 100 --no-pager'를 점검하거나(현재 active/previous가 이미 자동 롤백으로 교체된 상태이므로 수동 rollback 재실행 주의), 원장 복원이 필요하면 'npm run prod:ctl -- restore --snapshot ${backupSummary.snapshotName} --confirm-restore'를 실행하세요.`,
              rollbackWarnings,
            );
          }
          throw createProdCtlErrorWithWarnings(
            'HEALTHCHECK_FAILED_AUTO_ROLLED_BACK',
            `신규 릴리스 헬스체크 실패(${health.reason})로 라이브 SQLite 원장은 유지한 채 직전 릴리스로 자동 코드 롤백했습니다.`,
            rollbackWarnings,
          );
        }

        throw createProdCtlErrorWithWarnings(
          'HEALTHCHECK_FAILED',
          `배포 후 헬스체크 실패(${health.reason}) 및 롤백 가능한 previous 릴리스가 없습니다. 수동 복구 점검: 'systemctl --user status ${PROD_SERVICE_UNIT}', 'journalctl --user -u ${PROD_SERVICE_UNIT} -n 100 --no-pager'를 확인하고, 필요 시 'npm run prod:ctl -- restore --snapshot ${backupSummary.snapshotName} --confirm-restore'를 검토하세요.`,
          trashWarning,
        );
      }

      return {
        command: 'deploy',
        dryRun: false,
        activeSha: gitTarget.targetSha,
        previousSha: previousActiveSha,
        preDeployBackupSnapshot: backupSummary.snapshotName,
        rehearsalTempCleaned: rehearsal.rehearsalTempCleaned,
        healthOk: true,
        ...(trashWarning ? { warnings: [trashWarning] } : {}),
      };
    } finally {
      if (stagingDir && existsSync(stagingDir)) {
        rmSync(stagingDir, { recursive: true, force: true });
      }
      await releaseLocks();
    }
  }

  // 4) rollback (라이브 SQLite 불변 1명령 코드 롤백)
  if (options.subcommand === 'rollback') {
    const timeGuard = evaluateKrxDeployTimeGuard(nowFn());
    if (!timeGuard.allowed) {
      throw new ProdCtlError(
        timeGuard.reasonCode ?? 'KRX_TRADING_HOURS_BLOCKED',
        timeGuard.reason ?? '롤백 차단 시간대입니다.',
      );
    }

    if (!existsSync(paths.previousDir)) {
      throw new ProdCtlError(
        'PREVIOUS_RELEASE_MISSING',
        `보존된 직전 릴리스 디렉터리(${paths.previousDir})가 존재하지 않습니다.`,
      );
    }
    assertNoSymlinkInChain(paths.previousDir);
    if (
      !existsSync(join(paths.previousDir, 'dist', 'index.html')) ||
      !existsSync(join(paths.previousDir, 'node_modules'))
    ) {
      throw new ProdCtlError(
        'PREVIOUS_RELEASE_MISSING',
        `직전 릴리스 디렉터리(${paths.previousDir})에 오프라인 롤백 필수 산출물(dist/index.html 또는 node_modules)이 누락되었습니다.`,
      );
    }

    const lastDeploy = readLastDeployMetadata(paths.lastDeployPath);
    if (!lastDeploy) {
      throw new ProdCtlError(
        'DEPLOY_METADATA_MISSING_OR_CORRUPT',
        `배포 메타데이터(${paths.lastDeployPath})가 존재하지 않거나 손상되어 스키마 호환성을 검증할 수 없으므로 코드 롤백을 차단했습니다(Fail-Closed).`,
      );
    }
    const currentSchema = readSchemaSignature(paths.dataDir);
    if (
      !isSqliteSchemaCompatibleForRollback(toBaselineFromMetadata(lastDeploy), currentSchema, {
        targetReleaseInitialResearchSchema: () =>
          resolveReleaseInitialResearchSchema(paths.previousDir, probeReleaseResearchSchema),
      })
    ) {
      throw new ProdCtlError(
        'SCHEMA_INCOMPATIBLE_FOR_ROLLBACK',
        `현재 라이브 DB 스키마(workspace user_version=${currentSchema.workspaceUserVersion}, schema_version=${String(currentSchema.workspaceSchemaVersion)}, research user_version=${String(currentSchema.researchUserVersion)})가 직전 배포 전 스키마(user_version=${lastDeploy.preSchemaUserVersion})와 달라 코드 단독 롤백을 차단했습니다. 스냅샷 복원이 필요하면 'npm run prod:ctl -- restore --snapshot ${lastDeploy.preDeployBackupSnapshot} --confirm-restore'를 사용하세요.`,
      );
    }

    const livePrecheck = await verifyLiveServiceDeploySafe({
      paths,
      offlineService: options.offlineService === true,
      systemctl,
      fetchJson,
      inspectLoopbackListeners,
    });

    if (dryRun) {
      return {
        command: 'rollback',
        dryRun: true,
        timeGuard,
        livePrecheck,
        targetPreviousSha: readReleaseSha(paths.previousDir),
      };
    }

    const releaseLocks = await acquireExclusiveLocks([paths.kisLockPath, paths.prodOpsLockPath]);
    try {
      const preStopTimeGuard = evaluateKrxDeployTimeGuard(nowFn());
      if (!preStopTimeGuard.allowed) {
        throw new ProdCtlError(
          preStopTimeGuard.reasonCode ?? 'KRX_TRADING_HOURS_BLOCKED',
          preStopTimeGuard.reason ??
            '잠금 대기 중 KRX 롤백 차단 시간대에 진입하여 서비스 정지 없이 롤백을 중단했습니다.',
        );
      }

      const lockedLastDeploy = readLastDeployMetadata(paths.lastDeployPath);
      if (!lockedLastDeploy) {
        throw new ProdCtlError(
          'DEPLOY_METADATA_MISSING_OR_CORRUPT',
          `배포 메타데이터(${paths.lastDeployPath})가 존재하지 않거나 손상되어 코드 롤백을 차단했습니다(Fail-Closed).`,
        );
      }
      const lockedSchema = readSchemaSignature(paths.dataDir);
      if (
        !isSqliteSchemaCompatibleForRollback(
          toBaselineFromMetadata(lockedLastDeploy),
          lockedSchema,
          {
            targetReleaseInitialResearchSchema: () =>
              resolveReleaseInitialResearchSchema(paths.previousDir, probeReleaseResearchSchema),
          },
        )
      ) {
        throw new ProdCtlError(
          'SCHEMA_INCOMPATIBLE_FOR_ROLLBACK',
          `현재 라이브 DB 스키마(workspace user_version=${lockedSchema.workspaceUserVersion}, schema_version=${String(lockedSchema.workspaceSchemaVersion)}, research user_version=${String(lockedSchema.researchUserVersion)})가 직전 배포 전 스키마(user_version=${lockedLastDeploy.preSchemaUserVersion})와 달라 코드 단독 롤백을 차단했습니다.`,
        );
      }

      await verifyLiveServiceDeploySafe({
        paths,
        offlineService: options.offlineService === true,
        systemctl,
        fetchJson,
        inspectLoopbackListeners,
      });

      const beforeActiveSha = existsSync(paths.activeDir) ? readReleaseSha(paths.activeDir) : null;
      const targetPrevSha = readReleaseSha(paths.previousDir);
      const hadActiveBeforeStop = existsSync(paths.activeDir);
      let swappedDirectories = false;

      await systemctl.stop();
      try {
        swapActiveAndPreviousDirectories(paths, deps.renameFn);
        swappedDirectories = true;

        writeLastDeployMetadata(paths.lastDeployPath, {
          ...lockedLastDeploy,
          activeSha: targetPrevSha ?? lockedLastDeploy.previousSha ?? 'previous',
          previousSha: beforeActiveSha,
          rolledBackAt: new Date(nowFn()).toISOString(),
          rollbackReason: 'manual_rollback',
        });
      } catch (swapOrMetaErr) {
        if (swappedDirectories) {
          try {
            if (hadActiveBeforeStop) {
              swapActiveAndPreviousDirectories(paths);
            } else if (existsSync(paths.activeDir) && !existsSync(paths.previousDir)) {
              renameSync(paths.activeDir, paths.previousDir);
              chmodSync(paths.previousDir, 0o700);
            }
          } catch {
            /* best-effort 디렉터리 원상 복구 */
          }
        }

        const activeRestored = hadActiveBeforeStop
          ? existsSync(paths.activeDir) &&
            (!beforeActiveSha || readReleaseSha(paths.activeDir) === beforeActiveSha)
          : !existsSync(paths.activeDir) && existsSync(paths.previousDir);
        const restoreSummary = activeRestored
          ? 'active/previous 원상 복구 완료'
          : '디렉터리 원상 복구 미확인';

        let restartSummary: string;
        if (options.offlineService === true) {
          restartSummary = '재기동 생략(--offline-service 정지 상태 유지)';
        } else if (!hadActiveBeforeStop || !activeRestored) {
          restartSummary = '재기동 생략(기존 active 디렉터리 복구 미확인)';
        } else {
          try {
            await systemctl.start();
            restartSummary = '기존 active 릴리스 best-effort 재기동 1회 성공';
          } catch (restartErr) {
            const restartDetail = redactSensitive(
              restartErr instanceof Error ? restartErr.message : String(restartErr),
            );
            restartSummary = `기존 active 릴리스 best-effort 재기동 1회 실패(${restartDetail})`;
          }
        }

        const errCode: ProdCtlErrorCode =
          swapOrMetaErr instanceof ProdCtlError ? swapOrMetaErr.code : 'RELEASE_SWAP_FAILED';
        const rawErrMsg = redactSensitive(
          swapOrMetaErr instanceof Error ? swapOrMetaErr.message : String(swapOrMetaErr),
        );
        throw new ProdCtlError(
          errCode,
          `서비스 정지 후 롤백 디렉터리 교체·last-deploy.json 기록 중 오류가 발생했습니다(${rawErrMsg}; 보상 복구=${restoreSummary}; 재기동=${restartSummary}). 수동 복구 점검: 'systemctl --user status ${PROD_SERVICE_UNIT}', 'journalctl --user -u ${PROD_SERVICE_UNIT} -n 100 --no-pager', 'npm run prod:ctl -- status'로 서비스·디렉터리 상태를 확인하고, 필요 시 'npm run prod:ctl -- rollback${options.offlineService ? ' --offline-service' : ''}'로 재시도하세요.`,
          { cause: swapOrMetaErr },
        );
      }

      let health: { ok: true } | { ok: false; reason: string };
      try {
        await systemctl.start();
        health = await verifyPostStartHealth({
          paths,
          systemctl,
          fetchJson,
          inspectLoopbackListeners,
          retries: healthRetries,
          retryDelayMs: healthRetryDelayMs,
        });
      } catch (startErr) {
        health = {
          ok: false,
          reason: startErr instanceof Error ? startErr.message : String(startErr),
        };
      }
      if (!health.ok) {
        let stopDetail = '';
        try {
          await systemctl.stop();
        } catch (stopErr) {
          stopDetail = ` (정지 중 추가 오류: ${stopErr instanceof Error ? stopErr.message : String(stopErr)})`;
        }
        throw new ProdCtlError(
          'HEALTHCHECK_FAILED',
          `롤백 후 헬스체크 실패(${health.reason})로 서비스를 안전 정지했습니다${stopDetail}. 수동 복구 점검: 'systemctl --user status ${PROD_SERVICE_UNIT}', 'journalctl --user -u ${PROD_SERVICE_UNIT} -n 100 --no-pager', 'npm run prod:ctl -- status'로 기동 실패 원인을 확인하고(현재 active/previous가 이미 교체된 상태임에 유의), 원장 복원이 필요하면 'npm run prod:ctl -- restore --snapshot ${lockedLastDeploy.preDeployBackupSnapshot} --confirm-restore'를 검토하세요.`,
        );
      }

      return {
        command: 'rollback',
        dryRun: false,
        activeSha: targetPrevSha,
        previousSha: beforeActiveSha,
        healthOk: true,
      };
    } finally {
      await releaseLocks();
    }
  }

  // 5) restore (명시적 원장 복원)
  if (options.subcommand === 'restore') {
    const rawSnap = options.snapshotName?.trim();
    if (!rawSnap || options.confirmRestore !== true) {
      throw new ProdCtlError(
        'RESTORE_CONFIRMATION_REQUIRED',
        "원장 복원(restore)에는 반드시 '--snapshot <스냅샷이름>'과 '--confirm-restore' 플래그를 모두 명시해야 합니다.",
      );
    }
    const snapshotName = validateSnapshotName(rawSnap);
    const snapshotDir = join(paths.backupDir, snapshotName);

    const { serviceState } = await assertServiceStoppedAndPortsFree({
      paths,
      systemctl,
      inspectLoopbackListeners,
      errorCode: 'RESTORE_SERVICE_NOT_STOPPED',
      operationLabel: '원장 복원(restore)',
    });

    if (!existsSync(snapshotDir)) {
      throw new ProdCtlError(
        'INIT_SOURCE_INVALID',
        `복원할 스냅샷 디렉터리가 존재하지 않습니다: ${snapshotDir}`,
      );
    }

    if (dryRun) {
      return {
        command: 'restore',
        dryRun: true,
        snapshotName,
        snapshotDir,
        serviceState,
        plannedActions: [
          'verify_snapshot_in_0700_rehearsal',
          'evacuate_current_live_db_to_pre_restore_dir',
          'remove_residual_wal_shm_journal',
          'atomic_copy_0600_sqlite_files',
        ],
      };
    }

    const releaseLocks = await acquireExclusiveLocks([paths.kisLockPath, paths.prodOpsLockPath]);
    const cleanupRestoreTempFiles = (): void => {
      if (!existsSync(paths.dataDir)) return;
      for (const entryName of readdirSync(paths.dataDir)) {
        if (entryName.startsWith('.restore-')) {
          rmSync(join(paths.dataDir, entryName), { force: true });
        }
      }
    };
    try {
      await assertServiceStoppedAndPortsFree({
        paths,
        systemctl,
        inspectLoopbackListeners,
        errorCode: 'RESTORE_SERVICE_NOT_STOPPED',
        operationLabel: '원장 복원(restore)',
      });

      ensureDir0700(paths.dataDir);
      ensureDir0700(paths.rehearsalRoot);

      // 1) 스냅샷 무결성 · SHA-256 매니페스트 · 핵심 테이블 선검증
      const rehearsal = rehearseSnapshotWithRowCountCheck({
        snapshotDir,
        liveDataDir: paths.dataDir,
        rehearsalRoot: paths.rehearsalRoot,
      });

      // 실제 라이브 DB 대피·교체 직전 정지 및 리스너 0개 재검증(TOCTOU 차단)
      await assertServiceStoppedAndPortsFree({
        paths,
        systemctl,
        inspectLoopbackListeners,
        errorCode: 'RESTORE_SERVICE_NOT_STOPPED',
        operationLabel: '원장 복원(restore)',
      });

      // 2) 기존 라이브 DB(+ -wal/-shm/-journal) pre-restore-<timestamp> 대피 보존
      const stamp = new Date(nowFn() + 9 * 3_600_000)
        .toISOString()
        .replace(/[-:T.Z]/g, '')
        .slice(0, 14);
      const evacuateDir = ensureDir0700(
        join(paths.stateRoot, `pre-restore-${stamp}-${randomUUID().slice(0, 6)}`),
      );
      const evacuatedFiles: string[] = [];

      for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME] as const) {
        for (const suffix of SQLITE_ALL_SUFFIXES) {
          const liveCandidate = join(paths.dataDir, `${dbName}${suffix}`);
          const st = lstatSync(liveCandidate, { throwIfNoEntry: false });
          if (!st) continue;
          if (st.isSymbolicLink()) {
            throw new ProdCtlError(
              'SYMLINK_FORBIDDEN',
              `라이브 데이터 디렉터리에 심볼릭 링크가 감지되었습니다: ${liveCandidate}`,
            );
          }
          const destEvac = join(evacuateDir, `${dbName}${suffix}`);
          copyFileSync(liveCandidate, destEvac);
          chmodSync(destEvac, 0o600);
          evacuatedFiles.push(`${dbName}${suffix}`);
        }
      }

      // 3) 구 WAL 재생 손상 방지를 위해 라이브 디렉터리의 잔존 -wal/-shm/-journal 완전 삭제
      const removedSidecars: string[] = [];
      for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME] as const) {
        for (const suffix of SQLITE_SIDECAR_ONLY) {
          const sidecarPath = join(paths.dataDir, `${dbName}${suffix}`);
          if (existsSync(sidecarPath)) {
            rmSync(sidecarPath, { force: true });
            removedSidecars.push(`${dbName}${suffix}`);
          }
        }
      }

      // 4) 검증된 스냅샷 .sqlite 원자적 복사 + 0600 강제 (account-leases.sqlite 제외)
      const restoredDatabases: string[] = [];
      for (const dbName of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME] as const) {
        const snapDbPath = join(snapshotDir, dbName);
        if (!existsSync(snapDbPath)) {
          if (dbName === RESEARCH_DB_FILENAME && existsSync(join(paths.dataDir, dbName))) {
            // 스냅샷 시점에 research.sqlite가 없었으면 대피본에만 남기고 라이브에서 제거해 일관성 유지
            rmSync(join(paths.dataDir, dbName), { force: true });
          }
          continue;
        }
        const destPath = join(paths.dataDir, dbName);
        const tmpDest = join(paths.dataDir, `.restore-${dbName}-${process.pid}-${randomUUID()}`);
        try {
          copyFileSync(snapDbPath, tmpDest);
          chmodSync(tmpDest, 0o600);
          renameSync(tmpDest, destPath);
          chmodSync(destPath, 0o600);
        } finally {
          rmSync(tmpDest, { force: true });
        }

        const checkDb = new DatabaseSync(destPath, { open: true, readOnly: true, timeout: 5_000 });
        try {
          const ic = checkDb.prepare('PRAGMA integrity_check').all() as Array<{
            integrity_check?: unknown;
          }>;
          if (ic.length !== 1 || String(ic[0]?.integrity_check ?? '').toLowerCase() !== 'ok') {
            throw new ProdCtlError(
              'INIT_SOURCE_INVALID',
              `복원된 ${dbName}의 최종 PRAGMA integrity_check에 실패했습니다.`,
            );
          }
        } finally {
          checkDb.close();
        }
        restoredDatabases.push(dbName);
      }

      return {
        command: 'restore',
        dryRun: false,
        snapshotName,
        evacuateDir,
        evacuatedFiles,
        removedSidecars,
        restoredDatabases,
        tableCounts: rehearsal.snapshotTableCounts,
        rehearsalTempCleaned: rehearsal.rehearsalTempCleaned,
      };
    } finally {
      cleanupRestoreTempFiles();
      await releaseLocks();
    }
  }

  throw new ProdCtlError('INVALID_ARGS', `지원하지 않는 서브커맨드입니다: ${String(options.subcommand)}`);
}

export function parseProdCtlCliArgs(argv: readonly string[]): ProdCtlCliOptions {
  const first = argv[0];
  if (
    first !== 'status' &&
    first !== 'init' &&
    first !== 'deploy' &&
    first !== 'rollback' &&
    first !== 'restore'
  ) {
    throw new ProdCtlError(
      'INVALID_ARGS',
      '사용법: npm run prod:ctl -- <status|init|deploy|rollback|restore> [--dry-run] [옵션]',
    );
  }

  const out: ProdCtlCliOptions = { subcommand: first };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    const nextVal = () => {
      const v = argv[++i];
      if (!v || v.startsWith('-')) {
        throw new ProdCtlError('INVALID_ARGS', `옵션 ${arg}의 인자 값이 필요합니다.`);
      }
      return v;
    };

    if (arg === '--dry-run') {
      out.dryRun = true;
    } else if (arg === '--repo') {
      out.sourceRepoDir = nextVal();
    } else if (arg === '--target-sha' || arg === '--ref') {
      out.targetRef = nextVal();
    } else if (arg === '--import-from') {
      out.importFromDir = nextVal();
    } else if (arg === '--empty') {
      out.emptyInit = true;
    } else if (arg === '--offline-service') {
      out.offlineService = true;
    } else if (arg === '--snapshot') {
      out.snapshotName = nextVal();
    } else if (arg === '--confirm-restore') {
      out.confirmRestore = true;
    } else {
      throw new ProdCtlError('INVALID_ARGS', `알 수 없는 옵션입니다: ${arg}`);
    }
  }

  return out;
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
  (async () => {
    try {
      const parsed = parseProdCtlCliArgs(process.argv.slice(2));
      const summary = await runProdCtl(parsed);
      console.log(redactSensitive(JSON.stringify({ ok: true, ...summary }, null, 2)));
    } catch (err) {
      const code = err instanceof ProdCtlError ? err.code : 'PROD_CTL_FAILED';
      const msg = redactSensitive(
        err instanceof Error ? err.message : 'prod-ctl 실행 중 오류가 발생했습니다.',
      );
      const warnings =
        err instanceof ProdCtlError && err.warnings && err.warnings.length > 0
          ? err.warnings.map((w) => redactSensitive(w))
          : undefined;
      console.error(
        JSON.stringify(
          {
            ok: false,
            code,
            error: msg,
            ...(warnings ? { warnings } : {}),
          },
          null,
          2,
        ),
      );
      process.exitCode = 1;
      process.exit(1);
    }
  })();
}
