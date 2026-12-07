import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** 계좌 배타 Lease 레코드 구조. */
export interface AccountLeaseRecord {
  accountFingerprint: string;
  pid: number;
  instanceId: string;
  processStartTime: string | null;
  startedAt: string;
  heartbeatAt: string;
  /** 비정상·미완료 드레인 종료(`preserveHeldLeases: true`)로 인해 소유 프로세스 실제 종료/PID 재사용 시까지 보존되는지 여부(`R4-5`). */
  preserveUntilExit?: boolean;
  /** 현재 실제 브로커 주문 HTTP 송신(`transport`) 진행 중인 건수(`> 0`이면 생존 PID 동안 TTL 회수 금지: `R11 Blocker 2`). */
  inflightOrderCount?: number;
}

/** `AccountLeaseManager` 생성 옵션. */
export interface AccountLeaseOptions {
  /** 명시적 lease 저장 디렉터리(미지정 시 호스트 전역 또는 테스트 러너 격리 경로 자동 선택). */
  leaseDir?: string;
  /** 현재 서버/프로세스 인스턴스 식별자. */
  instanceId?: string;
  /** 테스트용 프로세스 PID 오버라이드(기본값 `process.pid`). */
  pid?: number;
  /** 테스트용 프로세스 생존 판정 함수 오버라이드. */
  isProcessAlive?: (pid: number) => boolean;
  /** 테스트용 프로세스 시작시각(clock ticks 등) 조회 함수 오버라이드. */
  getProcessStartTime?: (pid: number) => string | null;
  /** 테스트용 시각 함수 오버라이드. */
  now?: () => number;
  /** 하트비트 갱신 주기(ms, 기본값 10,000ms · stale TTL은 `3 * heartbeatIntervalMs`). */
  heartbeatIntervalMs?: number;
  /** 기본 경로 판정용 환경변수 오버라이드(기본값 `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** 기본 경로 판정용 `process.argv` 오버라이드. */
  argv?: readonly string[];
  /** 기본 경로 판정용 `process.execArgv` 오버라이드. */
  execArgv?: readonly string[];
  /** 테스트용: `acquire()`의 SQLite 트랜잭션 커밋 직후·사이드카 정리 직전 지연 주입 훅(`R9 Major 4`). */
  onBeforeCleanupAfterAcquire?: (accountFingerprint: string) => void;
}

/** 계좌 배타 Lease 핸들(동일 인스턴스 내 독립 흐름별 소유권 토큰). */
export interface AccountLeaseHandle {
  readonly accountFingerprint: string;
  readonly handleId: symbol;
  readonly record: AccountLeaseRecord;
}

/** SQLite 쓰기 잠금과 무관하게 보존 소유권을 증빙하는 디스크 사이드카 마커(`R7 Major 4`). */
export interface AccountLeasePreserveSidecar {
  accountFingerprint: string;
  leaseToken: string;
  ownerPid: number;
  ownerStartedAt: string;
  ownerProcessStartTime?: string | null;
  markedAt: string;
}

/**
 * 현재 프로세스 내에서 활성 상태(`close()` 이전)인 `AccountLeaseManager.instanceId` 전역 레지스트리.
 * 동일 PID 재기동(컨테이너/systemd PID 1 등)으로 SQLite에 남은 과거 `instanceId`와
 * 동일 프로세스 내에서 실제 동시 실행 중인 두 인스턴스를 정확히 구분한다.
 */
export const activeLeaseInstances = new Set<string>();

/**
 * 미완료 드레인 종료(`close({ preserveHeldLeases: true })`)로 인해 현재 프로세스가 살아있는 동안
 * 의도적으로 디스크 Lease를 유지 중인 `instanceId` 레지스트리(`m1` R4 보강).
 */
export const preservedLiveLeaseInstances = new Set<string>();

const LEGACY_PERSISTENT_HANDLE = Symbol('legacy-persistent-account-lease');

/**
 * 살아 있는 타 프로세스·인스턴스가 동일 계좌 Lease를 점유 중일 때 발생하는 Fail-Closed 충돌 오류(HTTP 409).
 */
export class AccountLeaseConflictError extends Error {
  readonly status = 409;
  readonly reasonCode = 'ACCOUNT_LEASE_CONFLICT' as const;
  readonly code = 'ACCOUNT_LEASE_CONFLICT' as const;
  readonly holder?: Pick<
    AccountLeaseRecord,
    'pid' | 'instanceId' | 'processStartTime' | 'startedAt' | 'heartbeatAt'
  >;

  constructor(
    message: string,
    holder?: Pick<
      AccountLeaseRecord,
      'pid' | 'instanceId' | 'processStartTime' | 'startedAt' | 'heartbeatAt'
    >,
  ) {
    super(message);
    this.name = 'AccountLeaseConflictError';
    this.holder = holder;
  }
}

/**
 * 주문 전송(`transport`) 진입 직전 `beginInflightOrderDispatch`에서 디스크 Lease DB 쓰기 잠금(`SQLITE_BUSY`)이
 * 감지되었을 때 브로커 전송 전에 확정 미전송(`notSent = true`)으로 즉시 차단하는 오류(`R12 Major 2`).
 */
export class AccountLeaseBusyError extends AccountLeaseConflictError {
  readonly notSent = true as const;
  readonly busy = true as const;

  constructor(
    message = '주문 전송 직전 계좌 배타 Lease DB 잠금 경합(SQLITE_BUSY)으로 브로커 전송 전 안전 보류했습니다.',
  ) {
    super(message);
    this.name = 'AccountLeaseBusyError';
  }
}

/**
 * 주문 준비·전송 도중 본 인스턴스가 보유하던 디스크 계좌 Lease 소유권이 만료되었거나
 * 타 인스턴스로 교체되었음이 감지되었을 때 브로커 전송을 즉시 차단하는 펜싱 오류(`R10 Blocker 2`).
 */
export class AccountLeaseLostError extends Error {
  readonly status = 409;
  readonly reasonCode = 'ACCOUNT_LEASE_LOST' as const;
  readonly code = 'ACCOUNT_LEASE_LOST' as const;
  readonly holder?: Pick<
    AccountLeaseRecord,
    'pid' | 'instanceId' | 'processStartTime' | 'startedAt' | 'heartbeatAt'
  >;

  constructor(
    message: string,
    holder?: Pick<
      AccountLeaseRecord,
      'pid' | 'instanceId' | 'processStartTime' | 'startedAt' | 'heartbeatAt'
    >,
  ) {
    super(message);
    this.name = 'AccountLeaseLostError';
    this.holder = holder;
  }
}

/**
 * OS 시그널(`kill(pid, 0)`)로 대상 PID 프로세스의 생존 여부를 확인한다.
 * - `ESRCH`: 프로세스가 종료됨(`false`)
 * - `EPERM` 또는 정상 반환: 프로세스가 살아 있음(`true`)
 */
export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Linux `/proc/<pid>/stat`의 22번째 필드(`starttime`, 부팅 이후 클럭 틱)를 읽어 반환한다.
 * 비-Linux 환경이거나 프로세스가 이미 종료되어 읽을 수 없으면 `null`을 반환한다.
 */
export function defaultGetProcessStartTime(pid: number): string | null {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen < 0) return null;
    // 1: pid, 2: (comm), 3: fields[0] (state) ... 22: fields[19] (starttime)
    const fields = raw
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/);
    const startTicks = fields[19];
    return typeof startTicks === 'string' && /^\d+$/.test(startTicks) ? startTicks : null;
  } catch {
    return null;
  }
}

/**
 * 현재 프로세스가 단위·통합·E2E 테스트 러너 컨텍스트에서 실행 중인지 판정한다.
 * (`os.tmpdir()` 경로 휴리스틱을 사용하지 않으므로, 운영 서버가 `/tmp` 하위 DB를 사용해도 호스트 전역 Lease가 강제된다.)
 */
export function isTestRunnerEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = env === process.env ? process.argv : [],
  execArgv: readonly string[] = env === process.env ? process.execArgv : [],
): boolean {
  if (
    env.NODE_ENV === 'test' ||
    Boolean(env.NODE_TEST_CONTEXT) ||
    Boolean(env.PLAYWRIGHT_TEST) ||
    Boolean(env.TEST_WORKER_INDEX) ||
    Boolean(env.E2E_WORKERS) ||
    Boolean(env.E2E_PORT)
  ) {
    return true;
  }
  if (argv.includes('--test') || execArgv.includes('--test')) {
    return true;
  }
  return false;
}

/**
 * 프로덕션 호스트 전역 상태 루트 디렉터리(`${XDG_STATE_HOME || ~/.local/state}/gon-stock03`)를 도출한다.
 */
export function resolveHostStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env.XDG_STATE_HOME?.trim();
  const baseStateHome =
    xdgState && xdgState.length > 0
      ? resolve(xdgState)
      : join(env.HOME?.trim() ? resolve(env.HOME.trim()) : homedir(), '.local', 'state');
  return join(baseStateHome, 'gon-stock03');
}

/**
 * 프로덕션 호스트 전역 계좌 Lease 디렉터리(`${XDG_STATE_HOME || ~/.local/state}/gon-stock03/account-leases`)를 도출한다.
 * - `STOCK_ACCOUNT_LEASE_DIR` 환경변수가 지정되면 최우선 적용한다.
 * - 테스트 러너 실행(`NODE_ENV=test`, `NODE_TEST_CONTEXT`, `PLAYWRIGHT_TEST`, `E2E_WORKERS`, `--test` 플래그 등)에서만
 *   `:memory:` 임시 경로 또는 DB별 경로로 격리한다.
 * - 비-테스트 운영 프로세스는 `:memory:` 또는 `/tmp`(`os.tmpdir()`) 하위 DB라도 항상 동일한 호스트 전역 Lease 디렉터리로 수렴한다.
 */
export function resolveDefaultAccountLeaseDir(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = env === process.env ? process.argv : [],
  execArgv: readonly string[] = env === process.env ? process.execArgv : [],
): { leaseDir: string; ephemeral: boolean } {
  const explicitLeaseDir =
    env.STOCK_ACCOUNT_LEASE_DIR?.trim() || env.GON_STOCK_ACCOUNT_LEASE_DIR?.trim();
  if (explicitLeaseDir && explicitLeaseDir.length > 0) {
    return { leaseDir: resolve(explicitLeaseDir), ephemeral: false };
  }

  if (isTestRunnerEnvironment(env, argv, execArgv)) {
    if (dbPath === ':memory:') {
      return {
        leaseDir: join(tmpdir(), `gon-stock03-mem-lease-${process.pid}-${randomUUID()}`),
        ephemeral: true,
      };
    }
    return { leaseDir: `${resolve(dbPath)}.account-leases`, ephemeral: false };
  }

  return {
    leaseDir: join(resolveHostStateDir(env), 'account-leases'),
    ephemeral: false,
  };
}

/**
 * 호스트 전역 단일 SQLite(`account-leases.sqlite`, `WAL` + `PRAGMA busy_timeout = 5000` + `BEGIN IMMEDIATE`) 기반
 * 계좌 지문(`accountFingerprint`) 배타 Lease 관리자.
 *
 * - 커널 수준 SQLite `fcntl` 잠금과 `BEGIN IMMEDIATE` 단일 원자 트랜잭션으로 stale 판정·교체·획득을 수행하여
 *   커스텀 파일 락의 `rename`/`unlink` TOCTOU 경합을 원천 제거한다.
 * - 죽은 PID, 하트비트 TTL(`3 * heartbeatIntervalMs`) 만료, 프로세스 시작시각 불일치(PID 재사용),
 *   또는 동일 PID의 미등록 과거 `instanceId`가 남긴 stale lease만 안전 회수한다.
 * - 살아 있는 타 프로세스·타 활성 인스턴스가 점유 중인 경우 `409 ACCOUNT_LEASE_CONFLICT`로 Fail-Closed 차단한다.
 * - `close()` 이후에는 재획득을 명시적으로 거부한다.
 */
export class AccountLeaseManager {
  readonly leaseDir: string;
  readonly leaseDbPath: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly processStartTime: string | null;
  readonly startedAt: string;
  private readonly ephemeralDir: boolean;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly getProcessStartTime: (pid: number) => string | null;
  private readonly now: () => number;
  private readonly heartbeatIntervalMs: number;
  private readonly onBeforeCleanupAfterAcquire?: (accountFingerprint: string) => void;
  private readonly heldAccounts = new Set<string>();
  private readonly heldLeaseMeta = new Map<
    string,
    {
      leaseToken: string;
      ownerPid: number;
      ownerStartedAt: string;
      ownerProcessStartTime: string | null;
    }
  >();
  private readonly persistentAccounts = new Set<string>();
  private readonly persistentHandles = new Map<string, Set<symbol>>();
  private readonly transientCounts = new Map<string, number>();
  private readonly pendingInflightDecrements = new Map<string, number>();
  private readonly pendingTransientDeletes = new Set<string>();
  private db: DatabaseSync | null = null;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private cleanupRetryTimer?: ReturnType<typeof setInterval>;
  private preserveRetryTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private preservePendingOnClose = false;
  private cleanupPendingOnClose = false;
  private pendingPreserveTargetCount = 0;
  private lastPreservedCountOnClose = 0;
  private lastPreserveFailedCountOnClose = 0;
  private lastPreserveErrorOnClose: string | null = null;

  constructor(dbPath: string, options: AccountLeaseOptions = {}) {
    if (options.leaseDir && options.leaseDir.trim().length > 0) {
      this.leaseDir = resolve(options.leaseDir.trim());
      this.ephemeralDir = false;
    } else {
      const env = options.env ?? process.env;
      const argv = options.argv ?? (options.env === undefined ? process.argv : []);
      const execArgv = options.execArgv ?? (options.env === undefined ? process.execArgv : []);
      const resolved = resolveDefaultAccountLeaseDir(dbPath, env, argv, execArgv);
      this.leaseDir = resolved.leaseDir;
      this.ephemeralDir = resolved.ephemeral;
    }
    this.leaseDbPath = join(this.leaseDir, 'account-leases.sqlite');
    this.instanceId = options.instanceId ?? randomUUID();
    this.pid = options.pid ?? process.pid;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.getProcessStartTime = options.getProcessStartTime ?? defaultGetProcessStartTime;
    this.now = options.now ?? Date.now;
    this.heartbeatIntervalMs = Math.max(50, options.heartbeatIntervalMs ?? 10_000);
    this.onBeforeCleanupAfterAcquire = options.onBeforeCleanupAfterAcquire;
    this.processStartTime = this.getProcessStartTime(this.pid);
    this.startedAt = new Date(this.now()).toISOString();
    activeLeaseInstances.add(this.instanceId);
  }

  private assertSafeFingerprint(accountFingerprint: string): string {
    const trimmed = accountFingerprint.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(trimmed)) {
      throw new Error('유효한 계좌 지문(SHA-256 hex)이 필요합니다.');
    }
    return trimmed;
  }

  private static leaseTokenDigest(leaseToken: string): string {
    return createHash('sha256').update(leaseToken, 'utf8').digest('hex').slice(0, 16);
  }

  /**
   * 소유권 토큰(`leaseToken`)별 불변 디스크 사이드카 보존 마커 파일 경로
   * (`<leaseDir>/preserve-<accountFingerprint>-<sha256(leaseToken).slice(0, 16)>.lock.json`)를 반환한다(`R8 Major 3`).
   */
  preserveSidecarPath(
    accountFingerprint: string,
    leaseToken: string = this.instanceId,
  ): string {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    if (typeof leaseToken !== 'string' || leaseToken.length === 0) {
      throw new Error('유효한 leaseToken이 필요합니다.');
    }
    const digest = AccountLeaseManager.leaseTokenDigest(leaseToken);
    return join(this.leaseDir, `preserve-${fp}-${digest}.lock.json`);
  }

  private parsePreserveSidecarFileAt(
    sidecarPath: string,
    expectedFp: string,
    expectedLeaseToken?: string,
  ): AccountLeasePreserveSidecar | null {
    if (!existsSync(sidecarPath)) return null;
    const oNofollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    let fd: number | null = null;
    try {
      const st = lstatSync(sidecarPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        return null;
      }
      fd = openSync(sidecarPath, fsConstants.O_RDONLY | oNofollow);
      const text = readFileSync(fd, 'utf8');
      const raw = JSON.parse(text) as Record<string, unknown>;
      if (
        typeof raw !== 'object' ||
        raw === null ||
        raw.accountFingerprint !== expectedFp ||
        typeof raw.leaseToken !== 'string' ||
        raw.leaseToken.length === 0 ||
        (expectedLeaseToken !== undefined && raw.leaseToken !== expectedLeaseToken) ||
        typeof raw.ownerPid !== 'number' ||
        !Number.isInteger(raw.ownerPid) ||
        raw.ownerPid <= 0 ||
        typeof raw.ownerStartedAt !== 'string' ||
        raw.ownerStartedAt.length === 0 ||
        typeof raw.markedAt !== 'string'
      ) {
        return null;
      }
      const ownerProcessStartTime =
        typeof raw.ownerProcessStartTime === 'string' && raw.ownerProcessStartTime.length > 0
          ? raw.ownerProcessStartTime
          : raw.ownerProcessStartTime === null
            ? null
            : undefined;
      return {
        accountFingerprint: expectedFp,
        leaseToken: raw.leaseToken,
        ownerPid: raw.ownerPid,
        ownerStartedAt: raw.ownerStartedAt,
        ...(ownerProcessStartTime !== undefined ? { ownerProcessStartTime } : {}),
        markedAt: raw.markedAt,
      };
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  /**
   * 지정된 `(accountFingerprint, leaseToken)`에 대응하는 디스크 사이드카 보존 마커를 읽어 검증 후 반환한다(없거나 손상 시 `null`).
   */
  readPreserveSidecar(
    accountFingerprint: string,
    leaseToken: string = this.instanceId,
  ): AccountLeasePreserveSidecar | null {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    if (typeof leaseToken !== 'string' || leaseToken.length === 0) {
      return null;
    }
    const sidecarPath = this.preserveSidecarPath(fp, leaseToken);
    return this.parsePreserveSidecarFileAt(sidecarPath, fp, leaseToken);
  }

  private writePreserveSidecar(fp: string): void {
    this.ensureLeaseDir();
    // 각 인스턴스는 오직 자기 자신의 leaseToken(this.instanceId)에 해당하는 불변 마커 파일만 생성할 수 있다(타 세대 덮어쓰기 원천 불가).
    const ownToken = this.instanceId;
    const meta = this.heldLeaseMeta.get(fp);
    const payload: AccountLeasePreserveSidecar = {
      accountFingerprint: fp,
      leaseToken: ownToken,
      ownerPid: this.pid,
      ownerStartedAt: meta && meta.leaseToken === ownToken ? meta.ownerStartedAt : this.startedAt,
      ownerProcessStartTime:
        meta && meta.leaseToken === ownToken ? meta.ownerProcessStartTime : this.processStartTime,
      markedAt: new Date(this.now()).toISOString(),
    };
    const finalPath = this.preserveSidecarPath(fp, ownToken);
    if (existsSync(finalPath)) {
      const existingStat = lstatSync(finalPath);
      if (existingStat.isSymbolicLink()) {
        throw new Error('사이드카 보존 마커 경로에 심볼릭 링크를 허용하지 않습니다.');
      }
    }
    const digest = AccountLeaseManager.leaseTokenDigest(ownToken);
    const tmpPath = join(this.leaseDir, `.preserve-${fp}-${digest}.${this.pid}.${randomUUID()}.tmp`);
    const oNofollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    const openFlags =
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | oNofollow;
    let fd: number | null = null;
    try {
      fd = openSync(tmpPath, openFlags, 0o600);
      writeSync(fd, Buffer.from(JSON.stringify(payload), 'utf8'));
      closeSync(fd);
      fd = null;
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // 일부 파일시스템 권한 제한 무시
      }
      renameSync(tmpPath, finalPath);
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  private removeOwnPreserveSidecar(fp: string): void {
    const ownPath = this.preserveSidecarPath(fp, this.instanceId);
    if (!existsSync(ownPath)) return;
    const existing = this.parsePreserveSidecarFileAt(ownPath, fp, this.instanceId);
    if (!existing || (existing.leaseToken === this.instanceId && existing.ownerPid === this.pid)) {
      try {
        rmSync(ownPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * `acquireInternal`의 `BEGIN IMMEDIATE` 트랜잭션에서 본 인스턴스가 직접 교체·회수한
   * 단일 구소유자(`replacedRecord.instanceId`)의 불변 사이드카 마커 파일만 정밀 삭제한다(`R9 Major 4`).
   * - 와일드카드 스캔·타 토큰 일괄 삭제를 수행하지 않으므로, 커밋 이후 정리 지연 중 새로 소유권을 획득한
   *   후속 소유자의 마커 파일을 절대 침범할 수 없다.
   */
  private removeReplacedStalePreserveSidecar(fp: string, replacedRecord: AccountLeaseRecord): void {
    const replacedToken = replacedRecord.instanceId;
    if (!replacedToken || replacedToken === this.instanceId) {
      return;
    }
    const targetPath = this.preserveSidecarPath(fp, replacedToken);
    if (!existsSync(targetPath)) {
      return;
    }
    const currentDbRecord = this.inspect(fp);
    if (currentDbRecord && currentDbRecord.instanceId === replacedToken) {
      return;
    }
    const parsed = this.parsePreserveSidecarFileAt(targetPath, fp, replacedToken);
    if (
      parsed === null ||
      (parsed.leaseToken === replacedToken &&
        parsed.ownerPid === replacedRecord.pid &&
        parsed.ownerStartedAt === replacedRecord.startedAt)
    ) {
      try {
        rmSync(targetPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * **반드시 `BEGIN IMMEDIATE` 배타 트랜잭션 내부에서만 호출**되는 사망 고아 마커 GC(`R9 Major 4`).
   * - 현재 SQLite 행의 `activeLeaseToken`과 다르고,
   * - 마커 내부 `ownerPid`·`ownerProcessStartTime` 기준으로 **프로세스 사망 또는 시작 시각 불일치(PID 재사용)가 확인된 파일만** 삭제한다.
   * - 살아 있는 PID(시작 시각 일치)의 타 세대 마커는 어떤 경우에도 절대 삭제하지 않는다.
   */
  private gcDeadOrphanPreserveSidecarsInTx(fp: string, activeLeaseToken: string): void {
    if (!existsSync(this.leaseDir)) return;
    const prefix = `preserve-${fp}-`;
    const suffix = '.lock.json';
    let entries: string[] = [];
    try {
      entries = readdirSync(this.leaseDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
      const candidatePath = join(this.leaseDir, name);
      const parsed = this.parsePreserveSidecarFileAt(candidatePath, fp);
      if (!parsed || parsed.leaseToken === activeLeaseToken) {
        continue;
      }
      const pidDead = !this.isProcessAlive(parsed.ownerPid);
      const pidStartMismatch =
        !pidDead &&
        parsed.ownerProcessStartTime !== undefined &&
        parsed.ownerProcessStartTime !== null &&
        (() => {
          const liveStart = this.getProcessStartTime(parsed.ownerPid);
          return liveStart !== null && liveStart !== parsed.ownerProcessStartTime;
        })();
      if (!pidDead && !pidStartMismatch) {
        continue;
      }
      try {
        rmSync(candidatePath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private doesPreserveSidecarMatch(existing: AccountLeaseRecord): boolean {
    const sidecar = this.readPreserveSidecar(existing.accountFingerprint, existing.instanceId);
    if (!sidecar) return false;
    if (
      sidecar.leaseToken !== existing.instanceId ||
      sidecar.ownerPid !== existing.pid ||
      sidecar.ownerStartedAt !== existing.startedAt
    ) {
      return false;
    }
    if (
      sidecar.ownerProcessStartTime !== undefined &&
      sidecar.ownerProcessStartTime !== existing.processStartTime
    ) {
      return false;
    }
    return true;
  }

  private ensureLeaseDir(): void {
    mkdirSync(dirname(this.leaseDir), { recursive: true });
    mkdirSync(this.leaseDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.leaseDir, 0o700);
    } catch {
      // 일부 파일시스템 권한 제한 무시
    }
  }

  private initDbSchema(db: DatabaseSync): void {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS account_leases (
        account_fingerprint TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        instance_id TEXT NOT NULL,
        process_start_time TEXT,
        started_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL,
        preserve_until_exit INTEGER NOT NULL DEFAULT 0,
        inflight_order_count INTEGER NOT NULL DEFAULT 0
      );
    `);
    const cols = db.prepare('PRAGMA table_info(account_leases)').all() as Array<{ name?: unknown }>;
    if (!cols.some((c) => c.name === 'preserve_until_exit')) {
      db.exec(
        'ALTER TABLE account_leases ADD COLUMN preserve_until_exit INTEGER NOT NULL DEFAULT 0;',
      );
    }
    if (!cols.some((c) => c.name === 'inflight_order_count')) {
      db.exec(
        'ALTER TABLE account_leases ADD COLUMN inflight_order_count INTEGER NOT NULL DEFAULT 0;',
      );
    }
    try {
      chmodSync(this.leaseDbPath, 0o600);
    } catch {
      // 권한 조정 실패 무시
    }
  }

  private ensureDb(): DatabaseSync {
    if (this.closed) {
      throw new Error('이미 종료(close)된 AccountLeaseManager에서는 계좌 Lease를 획득할 수 없습니다.');
    }
    if (this.db) {
      return this.db;
    }
    this.ensureLeaseDir();
    const db = new DatabaseSync(this.leaseDbPath);
    try {
      this.initDbSchema(db);
      this.db = db;
      return db;
    } catch (err) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      if (err instanceof Error && /SQLITE_BUSY|database is locked/i.test(err.message)) {
        throw new AccountLeaseConflictError(
          '동일 계좌 배타 Lease DB 초기화 잠금 경합(SQLITE_BUSY)으로 요청을 차단했습니다.',
        );
      }
      throw err;
    }
  }

  private runImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (err instanceof Error && /SQLITE_BUSY|database is locked/i.test(err.message)) {
        throw new AccountLeaseConflictError(
          '동일 계좌 배타 Lease DB 잠금 경합(SQLITE_BUSY)으로 소유권을 확인할 수 없어 요청을 차단했습니다.',
        );
      }
      throw err;
    }
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        if (db.isTransaction) {
          db.exec('ROLLBACK');
        }
      } catch {
        /* ignore */
      }
      if (
        !(err instanceof AccountLeaseConflictError) &&
        err instanceof Error &&
        /SQLITE_BUSY|database is locked/i.test(err.message)
      ) {
        throw new AccountLeaseConflictError(
          '동일 계좌 배타 Lease DB 잠금 경합(SQLITE_BUSY)으로 소유권을 확인할 수 없어 요청을 차단했습니다.',
        );
      }
      throw err;
    }
  }

  private withBusyTimeout<T>(db: DatabaseSync, timeoutMs: number, fn: () => T): T {
    let prevBusyTimeout = 5_000;
    let changed = false;
    try {
      const row = db.prepare('PRAGMA busy_timeout').get() as
        | Record<string, unknown>
        | undefined;
      const parsed = row ? Number(Object.values(row)[0]) : Number.NaN;
      if (Number.isFinite(parsed) && parsed >= 0) {
        prevBusyTimeout = parsed;
      }
      const clamped = Math.max(0, Math.trunc(timeoutMs));
      if (prevBusyTimeout !== clamped) {
        db.exec(`PRAGMA busy_timeout = ${clamped};`);
        changed = true;
      }
    } catch {
      changed = false;
    }
    try {
      return fn();
    } finally {
      if (changed) {
        try {
          db.exec(`PRAGMA busy_timeout = ${prevBusyTimeout};`);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private rowToRecord(row: Record<string, unknown> | undefined): AccountLeaseRecord | null {
    if (!row) return null;
    const fp = row.account_fingerprint;
    const pid = Number(row.pid);
    const instanceId = row.instance_id;
    const pst = row.process_start_time;
    const startedAt = row.started_at;
    const heartbeatAt = row.heartbeat_at;
    if (
      typeof fp !== 'string' ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof instanceId !== 'string' ||
      instanceId.length === 0 ||
      typeof startedAt !== 'string' ||
      typeof heartbeatAt !== 'string'
    ) {
      return null;
    }
    const preserveUntilExit = Number(row.preserve_until_exit ?? 0) === 1;
    const rawInflight = Number(row.inflight_order_count ?? 0);
    const inflightOrderCount =
      Number.isFinite(rawInflight) && rawInflight > 0 ? Math.trunc(rawInflight) : 0;
    return {
      accountFingerprint: fp,
      pid,
      instanceId,
      processStartTime: typeof pst === 'string' && pst.length > 0 ? pst : null,
      startedAt,
      heartbeatAt,
      preserveUntilExit,
      inflightOrderCount,
    };
  }

  private readRecordFromDb(db: DatabaseSync, fp: string): AccountLeaseRecord | null {
    const row = db
      .prepare('SELECT * FROM account_leases WHERE account_fingerprint = ?')
      .get(fp) as Record<string, unknown> | undefined;
    return this.rowToRecord(row);
  }

  private upsertRecordInDb(db: DatabaseSync, record: AccountLeaseRecord): void {
    const inflightCount = Math.max(0, Math.trunc(record.inflightOrderCount ?? 0));
    db.prepare(
      `INSERT INTO account_leases
         (account_fingerprint, pid, instance_id, process_start_time, started_at, heartbeat_at, preserve_until_exit, inflight_order_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(account_fingerprint) DO UPDATE SET
         pid = excluded.pid,
         instance_id = excluded.instance_id,
         process_start_time = excluded.process_start_time,
         started_at = excluded.started_at,
         heartbeat_at = excluded.heartbeat_at,
         preserve_until_exit = excluded.preserve_until_exit,
         inflight_order_count = excluded.inflight_order_count`,
    ).run(
      record.accountFingerprint,
      record.pid,
      record.instanceId,
      record.processStartTime,
      record.startedAt,
      record.heartbeatAt,
      record.preserveUntilExit ? 1 : 0,
      inflightCount,
    );
  }

  /**
   * 타 점유자의 Lease 레코드가 회수 가능한 stale 상태인지 판정한다.
   * 1) PID가 종료된 경우
   * 2) Linux 프로세스 시작시각(`processStartTime`)이 현재 PID의 시작시각과 불일치(PID 재사용)하는 경우
   * 3) `inflight_order_count === 0`이고 `preserve_until_exit === 0`(및 보존 사이드카 불일치)인 유휴 Lease에서 하트비트 시각이 `3 * heartbeatIntervalMs`를 초과해 만료된 경우
   *    (`inflight_order_count > 0`인 브로커 주문 송신 중 행과 `preserve_until_exit === 1`인 보존 행은 소유 PID 생존·시작시각 일치 동안 단순 TTL 경과로 절대 회수하지 않음: `R4-5` · `R11 Blocker 2`)
   * 4) 현재 프로세스(`process.pid`)와 동일 PID이면서 활성/보존 레지스트리에 없고 송신 중이 아닌 과거 `instanceId`인 경우
   */
  private isForeignLeaseStale(existing: AccountLeaseRecord, nowMs: number): boolean {
    if (!this.isProcessAlive(existing.pid)) {
      return true;
    }
    if (existing.processStartTime !== null) {
      const currentStartTime = this.getProcessStartTime(existing.pid);
      if (currentStartTime !== null && currentStartTime !== existing.processStartTime) {
        return true;
      }
    }
    const hasInflightOrder = (existing.inflightOrderCount ?? 0) > 0;
    const protectedWhileAlive =
      hasInflightOrder ||
      Boolean(existing.preserveUntilExit) ||
      this.doesPreserveSidecarMatch(existing);
    if (!protectedWhileAlive) {
      const hbMs = Date.parse(existing.heartbeatAt);
      if (!Number.isFinite(hbMs) || nowMs - hbMs > 3 * this.heartbeatIntervalMs) {
        return true;
      }
    }
    if (existing.pid === process.pid && this.pid === process.pid) {
      if (
        !protectedWhileAlive &&
        !activeLeaseInstances.has(existing.instanceId) &&
        !preservedLiveLeaseInstances.has(existing.instanceId)
      ) {
        return true;
      }
    }
    return false;
  }

  private hasPendingCleanupWork(): boolean {
    return this.pendingInflightDecrements.size > 0 || this.pendingTransientDeletes.size > 0;
  }

  private hasActiveOrPendingLeaseWork(): boolean {
    return this.heldAccounts.size > 0 || this.hasPendingCleanupWork();
  }

  private ensureHeartbeatTimer(): void {
    if (
      (this.closed && !this.preservePendingOnClose && !this.cleanupPendingOnClose) ||
      this.heartbeatTimer !== undefined ||
      !this.hasActiveOrPendingLeaseWork()
    ) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      this.refreshHeartbeats();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopCleanupRetryTimer(): void {
    if (this.cleanupRetryTimer !== undefined) {
      clearInterval(this.cleanupRetryTimer);
      this.cleanupRetryTimer = undefined;
    }
  }

  private ensureCleanupRetryTimer(): void {
    if (
      (this.closed && !this.cleanupPendingOnClose) ||
      !this.hasPendingCleanupWork() ||
      this.cleanupRetryTimer !== undefined ||
      !this.db
    ) {
      return;
    }
    const retryMs = Math.min(50, this.heartbeatIntervalMs);
    this.cleanupRetryTimer = setInterval(() => {
      this.refreshHeartbeats();
    }, retryMs);
    this.cleanupRetryTimer.unref?.();
  }

  private stopHeartbeatTimerIfIdle(): void {
    if (!this.hasPendingCleanupWork()) {
      this.stopCleanupRetryTimer();
    }
    if (!this.hasActiveOrPendingLeaseWork() && this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private stopPreserveRetryTimer(): void {
    if (this.preserveRetryTimer !== undefined) {
      clearInterval(this.preserveRetryTimer);
      this.preserveRetryTimer = undefined;
    }
  }

  private ensurePreserveRetryTimer(): void {
    if (!this.preservePendingOnClose || this.preserveRetryTimer !== undefined || !this.db) {
      return;
    }
    this.preserveRetryTimer = setInterval(() => {
      this.retryPreserveHeldLeases();
    }, 100);
    this.preserveRetryTimer.unref?.();
  }

  private preparePendingLeaseCleanupInTx(db: DatabaseSync): {
    committedDecrements: Array<[string, number]>;
    committedDeletes: Array<{ fp: string; removeHeld: boolean }>;
  } {
    const committedDecrements: Array<[string, number]> = [];
    const committedDeletes: Array<{ fp: string; removeHeld: boolean }> = [];
    if (this.pendingInflightDecrements.size > 0) {
      const stmt = db.prepare(
        `UPDATE account_leases
         SET inflight_order_count = MAX(0, inflight_order_count - ?)
         WHERE account_fingerprint = ? AND pid = ? AND instance_id = ?`,
      );
      for (const [fp, count] of [...this.pendingInflightDecrements.entries()]) {
        if (count > 0) {
          stmt.run(count, fp, this.pid, this.instanceId);
        }
        committedDecrements.push([fp, count]);
      }
    }
    if (this.pendingTransientDeletes.size > 0) {
      const delStmt = db.prepare(
        `DELETE FROM account_leases
         WHERE account_fingerprint = ? AND pid = ? AND instance_id = ? AND inflight_order_count <= 0`,
      );
      for (const fp of [...this.pendingTransientDeletes]) {
        if (this.persistentAccounts.has(fp) || (this.transientCounts.get(fp) ?? 0) > 0) {
          committedDeletes.push({ fp, removeHeld: false });
          continue;
        }
        const delRes = delStmt.run(fp, this.pid, this.instanceId);
        if (delRes.changes > 0) {
          committedDeletes.push({ fp, removeHeld: true });
          continue;
        }
        const stillThere = this.readRecordFromDb(db, fp);
        const stillOwnedWithInflight = Boolean(
          stillThere &&
            stillThere.pid === this.pid &&
            stillThere.instanceId === this.instanceId &&
            (stillThere.inflightOrderCount ?? 0) > 0,
        );
        if (!stillOwnedWithInflight) {
          committedDeletes.push({ fp, removeHeld: true });
        }
      }
    }
    return { committedDecrements, committedDeletes };
  }

  private applyCommittedLeaseCleanup(plan: {
    committedDecrements: Array<[string, number]>;
    committedDeletes: Array<{ fp: string; removeHeld: boolean }>;
  }): void {
    for (const [fp, count] of plan.committedDecrements) {
      const remaining = (this.pendingInflightDecrements.get(fp) ?? 0) - count;
      if (remaining <= 0) {
        this.pendingInflightDecrements.delete(fp);
      } else {
        this.pendingInflightDecrements.set(fp, remaining);
      }
    }
    for (const { fp, removeHeld } of plan.committedDeletes) {
      this.pendingTransientDeletes.delete(fp);
      if (removeHeld) {
        this.removeOwnPreserveSidecar(fp);
        this.heldAccounts.delete(fp);
        this.heldLeaseMeta.delete(fp);
      }
    }
  }

  private finalizeDeferredCloseCleanupIfComplete(): void {
    if (!this.cleanupPendingOnClose || this.hasPendingCleanupWork()) {
      return;
    }
    this.cleanupPendingOnClose = false;
    this.stopCleanupRetryTimer();
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    }
    this.heldLeaseMeta.clear();
    this.heldAccounts.clear();
    if (this.ephemeralDir) {
      try {
        rmSync(this.leaseDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 현재 인스턴스가 점유 중인 계좌 Lease의 하트비트 시각 및 대기 중인 송신 카운트 차감·일시 행 정리를
   * 비차단(`PRAGMA busy_timeout = 0`) 트랜잭션으로 갱신한다(`R11 Major 3` · `R12 Major 3` · `R13 Major 2/Minor 3`).
   * - 타 연결이 `BEGIN IMMEDIATE` 쓰기 잠금을 보유 중이면 메인 이벤트 루프를 5초 동안 블로킹하지 않고 즉시 반환하여 다음 주기에 재시도한다.
   */
  refreshHeartbeats(): void {
    if (
      (this.closed && !this.preservePendingOnClose && !this.cleanupPendingOnClose) ||
      !this.hasActiveOrPendingLeaseWork() ||
      !this.db
    ) {
      return;
    }
    if (this.preservePendingOnClose) {
      const retryRes = this.retryPreserveHeldLeases();
      if (retryRes.ok) {
        return;
      }
    }
    const db = this.db;
    const nowIso = new Date(this.now()).toISOString();
    try {
      let cleanupPlan: ReturnType<AccountLeaseManager['preparePendingLeaseCleanupInTx']> | null =
        null;
      const staleHeld: string[] = [];
      this.withBusyTimeout(db, 0, () => {
        this.runImmediateTx(db, () => {
          cleanupPlan = this.preparePendingLeaseCleanupInTx(db);
          if (!this.closed) {
            const stmt = db.prepare(
              `UPDATE account_leases
               SET heartbeat_at = ?
               WHERE account_fingerprint = ? AND pid = ? AND instance_id = ?`,
            );
            for (const fp of [...this.heldAccounts]) {
              const res = stmt.run(nowIso, fp, this.pid, this.instanceId);
              if (res.changes === 0) {
                staleHeld.push(fp);
              }
            }
          }
        });
      });
      if (cleanupPlan) {
        this.applyCommittedLeaseCleanup(cleanupPlan);
      }
      for (const fp of staleHeld) {
        this.heldAccounts.delete(fp);
      }
    } catch {
      // 일시적 잠금 경합(SQLITE_BUSY) 또는 롤백 시 메모리 pending 상태를 보존하고 다음 주기에서 재시도
    }
    this.finalizeDeferredCloseCleanupIfComplete();
    this.stopHeartbeatTimerIfIdle();
  }

  private acquireInternal(fp: string): AccountLeaseRecord {
    if (this.closed) {
      throw new Error('이미 종료(close)된 AccountLeaseManager에서는 계좌 Lease를 획득할 수 없습니다.');
    }
    const db = this.ensureDb();
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    let reacquiredSameInstance = false;
    let consumedPendingDec = 0;
    let replacedStaleRecord: AccountLeaseRecord | null = null;
    const record = this.runImmediateTx(db, () => {
      const existing = this.readRecordFromDb(db, fp);

      if (existing) {
        if (existing.pid === this.pid && existing.instanceId === this.instanceId) {
          const pendingDec = this.pendingInflightDecrements.get(fp) ?? 0;
          consumedPendingDec = pendingDec;
          const refreshed: AccountLeaseRecord = {
            ...existing,
            processStartTime: this.processStartTime,
            heartbeatAt: nowIso,
            preserveUntilExit: false,
            inflightOrderCount: Math.max(0, (existing.inflightOrderCount ?? 0) - pendingDec),
          };
          this.upsertRecordInDb(db, refreshed);
          reacquiredSameInstance = true;
          this.gcDeadOrphanPreserveSidecarsInTx(fp, refreshed.instanceId);
          return refreshed;
        }

        if (!this.isForeignLeaseStale(existing, nowMs)) {
          throw new AccountLeaseConflictError(
            `동일 KIS 모의 계좌를 다른 실행 중인 프로세스(PID ${existing.pid})가 배타 점유(Lease) 중이어서 주문·자율운용 가동을 차단했습니다.`,
            {
              pid: existing.pid,
              instanceId: existing.instanceId,
              processStartTime: existing.processStartTime,
              startedAt: existing.startedAt,
              heartbeatAt: existing.heartbeatAt,
            },
          );
        }
        // 죽은 PID · 하트비트 TTL 만료 · PID 재사용 · 미등록 과거 인스턴스의 stale lease 원자적 회수
        replacedStaleRecord = existing;
      }

      const created: AccountLeaseRecord = {
        accountFingerprint: fp,
        pid: this.pid,
        instanceId: this.instanceId,
        processStartTime: this.processStartTime,
        startedAt: this.startedAt,
        heartbeatAt: nowIso,
        preserveUntilExit: false,
        inflightOrderCount: 0,
      };
      this.upsertRecordInDb(db, created);
      this.gcDeadOrphanPreserveSidecarsInTx(fp, created.instanceId);
      return created;
    });

    if (consumedPendingDec > 0) {
      const rem = (this.pendingInflightDecrements.get(fp) ?? 0) - consumedPendingDec;
      if (rem <= 0) {
        this.pendingInflightDecrements.delete(fp);
      } else {
        this.pendingInflightDecrements.set(fp, rem);
      }
    }
    this.pendingTransientDeletes.delete(fp);
    this.heldAccounts.add(fp);
    this.heldLeaseMeta.set(fp, {
      leaseToken: record.instanceId,
      ownerPid: record.pid,
      ownerStartedAt: record.startedAt,
      ownerProcessStartTime: record.processStartTime,
    });
    this.onBeforeCleanupAfterAcquire?.(fp);
    if (reacquiredSameInstance) {
      this.removeOwnPreserveSidecar(fp);
    }
    if (replacedStaleRecord !== null) {
      this.removeReplacedStalePreserveSidecar(fp, replacedStaleRecord);
    }
    this.ensureHeartbeatTimer();
    return record;
  }

  private releaseDiskIfUnreferenced(fp: string): boolean {
    if (this.persistentAccounts.has(fp) || (this.transientCounts.get(fp) ?? 0) > 0) {
      return false;
    }
    const wasHeldBySelf = this.heldAccounts.has(fp) || this.heldLeaseMeta.has(fp);
    let released = false;
    let keptForInflight = false;
    let deferTransientDelete = false;
    try {
      if (this.db) {
        const db = this.db;
        const currentOnDisk = this.readRecordFromDb(db, fp);
        if (
          currentOnDisk &&
          currentOnDisk.pid === this.pid &&
          currentOnDisk.instanceId === this.instanceId
        ) {
          let cleanupPlan: ReturnType<AccountLeaseManager['preparePendingLeaseCleanupInTx']> | null =
            null;
          this.withBusyTimeout(db, 25, () => {
            this.runImmediateTx(db, () => {
              cleanupPlan = this.preparePendingLeaseCleanupInTx(db);
              const res = db
                .prepare(
                  `DELETE FROM account_leases
                   WHERE account_fingerprint = ? AND pid = ? AND instance_id = ? AND inflight_order_count <= 0`,
                )
                .run(fp, this.pid, this.instanceId);
              released = res.changes > 0;
              if (!released) {
                const stillThere = this.readRecordFromDb(db, fp);
                keptForInflight = Boolean(
                  stillThere &&
                    stillThere.pid === this.pid &&
                    stillThere.instanceId === this.instanceId &&
                    (stillThere.inflightOrderCount ?? 0) > 0,
                );
              }
            });
          });
          if (cleanupPlan) {
            this.applyCommittedLeaseCleanup(cleanupPlan);
          }
        }
      }
    } catch {
      if (wasHeldBySelf) {
        deferTransientDelete = true;
      }
    } finally {
      if (deferTransientDelete || keptForInflight) {
        this.pendingTransientDeletes.add(fp);
        if (!keptForInflight) {
          this.heldAccounts.delete(fp);
        }
        this.ensureHeartbeatTimer();
        this.ensureCleanupRetryTimer();
      } else {
        this.pendingTransientDeletes.delete(fp);
        this.removeOwnPreserveSidecar(fp);
        this.heldAccounts.delete(fp);
        this.heldLeaseMeta.delete(fp);
        this.stopHeartbeatTimerIfIdle();
      }
    }
    return released;
  }

  /**
   * 디스크 SQLite에서 현재 계좌 Lease 행을 읽기 전용(`SELECT`)으로 즉시 조회하여 본 인스턴스(`expectedTokenOrHandle`)가
   * 유효 소유권을 실제로 보유 중인지 펜싱 검증한다(`R10 Blocker 2` · `R11 Major 3`).
   * - WAL 모드에서 타 연결이 `BEGIN IMMEDIATE` 쓰기 잠금을 보유 중이어도 절대 블로킹되지 않는다.
   * - `options.enforceTtl !== false`(기본값 `true`)이면 비보존·비송신 상태에서 하트비트 TTL(`3 * heartbeatIntervalMs`) 만료 여부까지 엄격 검사한다.
   */
  verifyActiveOwnershipOnDisk(
    accountFingerprint: string,
    expectedTokenOrHandle?: string | symbol,
    options?: { enforceTtl?: boolean },
  ): boolean {
    if (this.closed) return false;
    const fp = this.assertSafeFingerprint(accountFingerprint);
    if (typeof expectedTokenOrHandle === 'symbol') {
      const handles = this.persistentHandles.get(fp);
      if (!handles || !handles.has(expectedTokenOrHandle)) {
        return false;
      }
    }
    const expectedToken =
      typeof expectedTokenOrHandle === 'string' ? expectedTokenOrHandle : this.instanceId;
    if (!expectedToken || expectedToken !== this.instanceId) {
      return false;
    }
    const onDisk = this.inspect(fp);
    if (!onDisk) {
      return false;
    }
    if (onDisk.pid !== this.pid || onDisk.instanceId !== expectedToken) {
      return false;
    }
    if (
      onDisk.processStartTime !== null &&
      this.processStartTime !== null &&
      onDisk.processStartTime !== this.processStartTime
    ) {
      return false;
    }
    if (options?.enforceTtl !== false) {
      const protectedWhileAlive =
        (onDisk.inflightOrderCount ?? 0) > 0 ||
        Boolean(onDisk.preserveUntilExit) ||
        this.doesPreserveSidecarMatch(onDisk);
      if (!protectedWhileAlive) {
        const nowMs = this.now();
        const hbMs = Date.parse(onDisk.heartbeatAt);
        if (!Number.isFinite(hbMs) || nowMs - hbMs > 3 * this.heartbeatIntervalMs) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * 실제 브로커 주문 HTTP `transport` 송신 직전 `BEGIN IMMEDIATE` 단일 원자 트랜잭션으로
   * 소유권·TTL 유효성을 확인하고 `inflight_order_count = inflight_order_count + 1` 펜스를 설정한다(`R11 Blocker 2`).
   * - `inflight_order_count > 0`인 동안에는 `SIGSTOP` 등으로 프로세스가 일시 정지되어 TTL이 경과하더라도
   *   소유 PID가 살아 있고 시작시각이 일치하는 한 타 프로세스가 절대 Lease를 회수할 수 없다.
   * - 이미 만료되었거나 타 소유자로 교체된 경우(`changes === 0`) 타 소유자 디스크·마커를 건드리지 않고 즉시 `AccountLeaseLostError`를 던진다.
   */
  beginInflightOrderDispatch(
    accountFingerprint: string,
    expectedTokenOrHandle?: string | symbol,
  ): AccountLeaseRecord {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    if (this.closed) {
      throw new AccountLeaseLostError(
        '종료된 AccountLeaseManager에서는 브로커 주문을 전송할 수 없습니다.',
      );
    }
    if (typeof expectedTokenOrHandle === 'symbol') {
      const handles = this.persistentHandles.get(fp);
      if (!handles || !handles.has(expectedTokenOrHandle)) {
        throw new AccountLeaseLostError(
          '주문 전송 직전 계좌 Lease 핸들이 해제되어 브로커 전송을 즉시 차단했습니다.',
        );
      }
    }
    const expectedToken =
      typeof expectedTokenOrHandle === 'string' ? expectedTokenOrHandle : this.instanceId;
    if (!expectedToken || expectedToken !== this.instanceId) {
      throw new AccountLeaseLostError(
        '주문 전송 직전 계좌 Lease 토큰이 불일치하여 브로커 전송을 즉시 차단했습니다.',
      );
    }

    let db: DatabaseSync;
    try {
      db = this.ensureDb();
    } catch (err) {
      if (
        err instanceof AccountLeaseConflictError ||
        (err instanceof Error && /SQLITE_BUSY|database is locked/i.test(err.message))
      ) {
        throw new AccountLeaseBusyError();
      }
      throw err;
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = 3 * this.heartbeatIntervalMs;
    const minValidHeartbeatIso = new Date(nowMs - ttlMs).toISOString();

    let txResult:
      | { ok: false; holder: AccountLeaseRecord | null }
      | { ok: true; updated: AccountLeaseRecord };
    let cleanupPlanInBegin: ReturnType<AccountLeaseManager['preparePendingLeaseCleanupInTx']> | null =
      null;
    try {
      txResult = this.withBusyTimeout(db, 30, () =>
        this.runImmediateTx(db, () => {
          cleanupPlanInBegin = this.preparePendingLeaseCleanupInTx(db);
          const current = this.readRecordFromDb(db, fp);
          if (!current || current.pid !== this.pid || current.instanceId !== expectedToken) {
            return { ok: false as const, holder: current };
          }
          if (
            current.processStartTime !== null &&
            this.processStartTime !== null &&
            current.processStartTime !== this.processStartTime
          ) {
            return { ok: false as const, holder: current };
          }
          const hasSidecarMatch = this.doesPreserveSidecarMatch(current);
          const hbMs = Date.parse(current.heartbeatAt);
          const ttlValid =
            (current.inflightOrderCount ?? 0) > 0 ||
            Boolean(current.preserveUntilExit) ||
            hasSidecarMatch ||
            (Number.isFinite(hbMs) && nowMs - hbMs <= ttlMs);
          if (!ttlValid) {
            return { ok: false as const, holder: current };
          }

          const res = hasSidecarMatch
            ? db
                .prepare(
                  `UPDATE account_leases
                   SET inflight_order_count = inflight_order_count + 1,
                       heartbeat_at = ?
                   WHERE account_fingerprint = ?
                     AND pid = ?
                     AND instance_id = ?`,
                )
                .run(nowIso, fp, this.pid, expectedToken)
            : db
                .prepare(
                  `UPDATE account_leases
                   SET inflight_order_count = inflight_order_count + 1,
                       heartbeat_at = ?
                   WHERE account_fingerprint = ?
                     AND pid = ?
                     AND instance_id = ?
                     AND (preserve_until_exit = 1 OR inflight_order_count > 0 OR heartbeat_at >= ?)`,
                )
                .run(nowIso, fp, this.pid, expectedToken, minValidHeartbeatIso);

          if (Number(res.changes ?? 0) !== 1) {
            return { ok: false as const, holder: this.readRecordFromDb(db, fp) };
          }
          return { ok: true as const, updated: this.readRecordFromDb(db, fp)! };
        }),
      );
    } catch (err) {
      if (
        err instanceof AccountLeaseConflictError ||
        (err instanceof Error && /SQLITE_BUSY|database is locked/i.test(err.message))
      ) {
        throw new AccountLeaseBusyError();
      }
      throw err;
    }
    if (cleanupPlanInBegin) {
      this.applyCommittedLeaseCleanup(cleanupPlanInBegin);
    }

    if (!txResult.ok) {
      this.heldAccounts.delete(fp);
      this.heldLeaseMeta.delete(fp);
      this.stopHeartbeatTimerIfIdle();
      const holder = txResult.holder;
      const holderSummary =
        holder && holder.instanceId !== this.instanceId
          ? `현재 소유자 PID ${holder.pid}`
          : '하트비트 TTL 만료 또는 소유권 해제';
      throw new AccountLeaseLostError(
        `주문 전송 직전 계좌 배타 Lease 소유권 상실(${holderSummary})이 감지되어 브로커 전송을 즉시 차단했습니다.`,
        holder
          ? {
              pid: holder.pid,
              instanceId: holder.instanceId,
              processStartTime: holder.processStartTime,
              startedAt: holder.startedAt,
              heartbeatAt: holder.heartbeatAt,
            }
          : undefined,
      );
    }

    return txResult.updated;
  }

  /**
   * 브로커 주문 HTTP `transport` 호출 종료 후 `finally`에서 `inflight_order_count`를 1 차감한다(`R11 Blocker 2`).
   * - 일시적 `SQLITE_BUSY` 발생 시 예외를 삼켜 원래 주문 응답을 보존하고, 미차감분을 큐에 남겨 다음 하트비트·해제 시 자동 정리한다.
   */
  endInflightOrderDispatch(
    accountFingerprint: string,
    expectedTokenOrHandle?: string | symbol,
  ): void {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const expectedToken =
      typeof expectedTokenOrHandle === 'string' ? expectedTokenOrHandle : this.instanceId;
    if (!expectedToken || expectedToken !== this.instanceId) {
      return;
    }
    if (!this.db) {
      return;
    }
    const db = this.db;
    try {
      let consumedPriorPending = 0;
      this.withBusyTimeout(db, 25, () => {
        this.runImmediateTx(db, () => {
          const priorPending = this.pendingInflightDecrements.get(fp) ?? 0;
          consumedPriorPending = priorPending;
          const totalDecrement = priorPending + 1;
          db.prepare(
            `UPDATE account_leases
             SET inflight_order_count = MAX(0, inflight_order_count - ?)
             WHERE account_fingerprint = ? AND pid = ? AND instance_id = ?`,
          ).run(totalDecrement, fp, this.pid, expectedToken);
        });
      });
      if (consumedPriorPending > 0) {
        const rem = (this.pendingInflightDecrements.get(fp) ?? 0) - consumedPriorPending;
        if (rem <= 0) {
          this.pendingInflightDecrements.delete(fp);
        } else {
          this.pendingInflightDecrements.set(fp, rem);
        }
      }
    } catch {
      this.pendingInflightDecrements.set(
        fp,
        (this.pendingInflightDecrements.get(fp) ?? 0) + 1,
      );
      this.ensureHeartbeatTimer();
      this.ensureCleanupRetryTimer();
    }
  }

  /**
   * 디스크 SQLite의 현 소유권을 검증하고, 만료·타 소유자 교체가 감지되면 타 소유자의 디스크 행·마커를
   * 단 1바이트도 건드리지 않은 채 `AccountLeaseLostError`(`ACCOUNT_LEASE_LOST`)를 던진다(`R10 Blocker 2`).
   */
  assertActiveOwnershipOnDisk(
    accountFingerprint: string,
    expectedTokenOrHandle?: string | symbol,
  ): AccountLeaseRecord {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    if (this.verifyActiveOwnershipOnDisk(fp, expectedTokenOrHandle)) {
      const onDisk = this.readRecordFromDb(this.ensureDb(), fp);
      if (onDisk && onDisk.pid === this.pid && onDisk.instanceId === this.instanceId) {
        return onDisk;
      }
    }
    let currentHolder: AccountLeaseRecord | null = null;
    try {
      currentHolder = this.readRecordFromDb(this.ensureDb(), fp);
    } catch {
      currentHolder = null;
    }
    this.heldAccounts.delete(fp);
    this.heldLeaseMeta.delete(fp);
    this.stopHeartbeatTimerIfIdle();
    const holderSummary =
      currentHolder && currentHolder.instanceId !== this.instanceId
        ? `현재 소유자 PID ${currentHolder.pid}`
        : '하트비트 TTL 만료 또는 소유권 해제';
    throw new AccountLeaseLostError(
      `주문 전송 직전 계좌 배타 Lease 소유권 상실(${holderSummary})이 감지되어 브로커 전송을 즉시 차단했습니다.`,
      currentHolder
        ? {
            pid: currentHolder.pid,
            instanceId: currentHolder.instanceId,
            processStartTime: currentHolder.processStartTime,
            startedAt: currentHolder.startedAt,
            heartbeatAt: currentHolder.heartbeatAt,
          }
        : undefined,
    );
  }

  /**
   * 소유권 상실 감지 시 디스크 SQLite 행이나 타 세대 사이드카 마커에는 일절 접근하지 않고
   * 본 인스턴스의 로컬 메모리 점유 상태만 안전 정리한다(`R10 Blocker 2`).
   */
  dropLocalOwnershipWithoutDiskTouch(accountFingerprint: string): void {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    this.persistentHandles.delete(fp);
    this.persistentAccounts.delete(fp);
    this.heldAccounts.delete(fp);
    this.heldLeaseMeta.delete(fp);
    this.stopHeartbeatTimerIfIdle();
  }

  private syncPersistentAccountFlag(fp: string): void {
    const handles = this.persistentHandles.get(fp);
    if (handles && handles.size > 0) {
      this.persistentAccounts.add(fp);
    } else {
      this.persistentHandles.delete(fp);
      this.persistentAccounts.delete(fp);
    }
  }

  /**
   * 대상 `accountFingerprint`에 대한 영구(세션·가동 단위) 호스트 배타 Lease를 검증·획득한다.
   */
  acquire(accountFingerprint: string): AccountLeaseRecord {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const record = this.acquireInternal(fp);
    let handles = this.persistentHandles.get(fp);
    if (!handles) {
      handles = new Set<symbol>();
      this.persistentHandles.set(fp, handles);
    }
    handles.add(LEGACY_PERSISTENT_HANDLE);
    this.syncPersistentAccountFlag(fp);
    return record;
  }

  /**
   * 독립 제어 흐름(기동 `protective_only` 평가, 정식 `arm` 사전 검증 등) 단위로 고유 핸들을 발급해 배타 Lease를 획득한다(`B1` R4).
   * 사전 검증에 실패한 호출자가 `releaseHandle`을 호출하더라도 다른 활성 핸들(예: 진행 중 기동 평가)이 남아 있으면
   * 디스크 SQLite Lease는 절대 해제되지 않는다.
   */
  acquireHandle(accountFingerprint: string): AccountLeaseHandle {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const record = this.acquireInternal(fp);
    let handles = this.persistentHandles.get(fp);
    if (!handles) {
      handles = new Set<symbol>();
      this.persistentHandles.set(fp, handles);
    }
    const handleId = Symbol('account-lease-handle');
    handles.add(handleId);
    this.syncPersistentAccountFlag(fp);
    return { accountFingerprint: fp, handleId, record };
  }

  /**
   * 정식 `arm`이 모든 사전 검사를 통과해 새 제어 세대로 진입할 때, 이전 세대 핸들들을 무효화하고
   * 지정 `handleId`를 유일한 배타 영구 핸들로 원자 승격한다(`B1` R4).
   */
  transferExclusiveHandle(accountFingerprint: string, handleId: symbol): boolean {
    if (this.closed) return false;
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const handles = this.persistentHandles.get(fp);
    if (!handles || !handles.has(handleId)) {
      return false;
    }
    const onDisk = this.inspect(fp);
    if (!onDisk || onDisk.pid !== this.pid || onDisk.instanceId !== this.instanceId) {
      return false;
    }
    handles.clear();
    handles.add(handleId);
    this.syncPersistentAccountFlag(fp);
    return true;
  }

  /**
   * 특정 `handleId`가 현재 인스턴스의 활성 영구 핸들이며 디스크 SQLite에도 본 인스턴스 소유 Lease 행이 실존하는지 검증한다(`B1` R4).
   */
  isHandleActive(accountFingerprint: string, handleId: symbol): boolean {
    if (this.closed) return false;
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const handles = this.persistentHandles.get(fp);
    if (!handles || !handles.has(handleId)) {
      return false;
    }
    const onDisk = this.inspect(fp);
    if (!onDisk || onDisk.pid !== this.pid || onDisk.instanceId !== this.instanceId) {
      return false;
    }
    if (
      onDisk.processStartTime !== null &&
      this.processStartTime !== null &&
      onDisk.processStartTime !== this.processStartTime
    ) {
      return false;
    }
    return true;
  }

  /**
   * 특정 흐름이 발급받은 `handleId`만 선택 해제한다(`B1` R4).
   * 동일 인스턴스 내 다른 활성 핸들이나 일시 주문 가드가 남아 있으면 디스크 Lease 행을 유지한다.
   */
  releaseHandle(accountFingerprint: string, handleId: symbol): boolean {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const handles = this.persistentHandles.get(fp);
    if (!handles || !handles.delete(handleId)) {
      return false;
    }
    this.syncPersistentAccountFlag(fp);
    return this.releaseDiskIfUnreferenced(fp);
  }

  /**
   * 단일 KIS 주문 제출 구간 동안 배타 Lease를 검증·유지하고 완료 시(영구 점유가 없을 경우) 자동 해제하는 가드를 반환한다.
   * - 커밋 후 지연·정리 직후 반환 경계에서 디스크 소유권을 즉시 재검증하여 이미 만료·회수된 Lease로는 가드를 발급하지 않는다(`R10 Blocker 2`).
   */
  acquireTransient(accountFingerprint: string): { record: AccountLeaseRecord; release: () => void } {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const record = this.acquireInternal(fp);
    const verifiedRecord = this.assertActiveOwnershipOnDisk(fp, record.instanceId);
    this.transientCounts.set(fp, (this.transientCounts.get(fp) ?? 0) + 1);
    let done = false;
    return {
      record: verifiedRecord,
      release: () => {
        if (done) return;
        done = true;
        const remaining = (this.transientCounts.get(fp) ?? 1) - 1;
        if (remaining <= 0) {
          this.transientCounts.delete(fp);
        } else {
          this.transientCounts.set(fp, remaining);
        }
        this.releaseDiskIfUnreferenced(fp);
      },
    };
  }

  /**
   * 핸들 기반(`acquireHandle`)이 아닌 직접 `acquire()` 호출로 등록된 레거시 영구 점유가 존재하는지 반환한다.
   */
  hasDirectAcquire(accountFingerprint: string): boolean {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    return this.persistentHandles.get(fp)?.has(LEGACY_PERSISTENT_HANDLE) ?? false;
  }

  /**
   * 특정 계좌 지문에 대해 본 인스턴스의 영구 점유를 해제한다(진행 중 일시 주문이 없으면 SQLite Lease 행도 즉시 삭제).
   */
  release(accountFingerprint: string): boolean {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    this.persistentHandles.delete(fp);
    this.persistentAccounts.delete(fp);
    return this.releaseDiskIfUnreferenced(fp);
  }

  /**
   * 현재 `account-leases.sqlite`에 기록된 계좌 Lease 정보를 읽기 전용으로 조회한다(테스트·진단용).
   */
  inspect(accountFingerprint: string): AccountLeaseRecord | null {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    if (this.db) {
      return this.readRecordFromDb(this.db, fp);
    }
    if (!existsSync(this.leaseDbPath)) {
      return null;
    }
    let tmpDb: DatabaseSync | null = null;
    try {
      tmpDb = new DatabaseSync(this.leaseDbPath);
      tmpDb.exec('PRAGMA busy_timeout = 5000;');
      const hasTable = tmpDb
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_leases'")
        .get();
      if (!hasTable) return null;
      return this.readRecordFromDb(tmpDb, fp);
    } catch {
      return null;
    } finally {
      try {
        tmpDb?.close();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 테스트·진단 시뮬레이션용으로 `account-leases.sqlite`에 임의 Lease 레코드를 원자적으로 기록한다.
   */
  seedRawLeaseRecord(record: AccountLeaseRecord): void {
    const fp = this.assertSafeFingerprint(record.accountFingerprint);
    const normalized: AccountLeaseRecord = { ...record, accountFingerprint: fp };
    if (this.db) {
      const db = this.db;
      this.runImmediateTx(db, () => {
        this.upsertRecordInDb(db, normalized);
      });
      return;
    }
    this.ensureLeaseDir();
    const tmpDb = new DatabaseSync(this.leaseDbPath);
    try {
      this.initDbSchema(tmpDb);
      this.runImmediateTx(tmpDb, () => {
        this.upsertRecordInDb(tmpDb, normalized);
      });
    } finally {
      tmpDb.close();
    }
  }

  /**
   * 직전 `close({ preserveHeldLeases: true })` 또는 `retryPreserveHeldLeases()` 실행 시
   * 실제로 디스크에 `preserve_until_exit = 1`이 반영 확인된 Lease 레코드 수를 반환한다(`R6 Major 3`).
   */
  lastPreservedLeaseCount(): number {
    return this.lastPreservedCountOnClose;
  }

  /**
   * 직전 `close({ preserveHeldLeases: true })` 실행에서 쓰기 잠금 등으로 `preserve_until_exit = 1`
   * 디스크 마킹에 실패해 미확정 상태로 남은 Lease 레코드 수를 반환한다(`R6 Major 3`).
   */
  lastPreserveFailedLeaseCount(): number {
    return this.lastPreserveFailedCountOnClose;
  }

  /**
   * 직전 `close({ preserveHeldLeases: true })`의 디스크 마킹 실패 오류 메시지를 반환한다(성공 시 `null`).
   */
  lastPreserveLeaseError(): string | null {
    return this.lastPreserveErrorOnClose;
  }

  private tryMarkPreserveUntilExitOnDisk(db: DatabaseSync): {
    confirmedCount: number;
    writeError: string | null;
  } {
    let prevBusyTimeout = 5_000;
    let changedBusyTimeout = false;
    try {
      const row = db.prepare('PRAGMA busy_timeout').get() as
        | Record<string, unknown>
        | undefined;
      const parsed = row ? Number(Object.values(row)[0]) : Number.NaN;
      if (Number.isFinite(parsed) && parsed >= 0) {
        prevBusyTimeout = parsed;
      }
      if (prevBusyTimeout > 50) {
        db.exec('PRAGMA busy_timeout = 50;');
        changedBusyTimeout = true;
      }
    } catch {
      changedBusyTimeout = false;
    }

    let writeError: string | null = null;
    let updatedChanges = 0;
    try {
      const nowIso = new Date(this.now()).toISOString();
      this.runImmediateTx(db, () => {
        const res = db
          .prepare(
            `UPDATE account_leases
             SET preserve_until_exit = 1, heartbeat_at = ?
             WHERE pid = ? AND instance_id = ?`,
          )
          .run(nowIso, this.pid, this.instanceId);
        updatedChanges = Number(res.changes ?? 0);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      writeError = `ACCOUNT_LEASE_PRESERVE_MARK_FAILED: ${msg}`;
    } finally {
      if (changedBusyTimeout) {
        try {
          db.exec(`PRAGMA busy_timeout = ${prevBusyTimeout};`);
        } catch {
          // ignore pragma restore failure
        }
      }
    }

    if (writeError !== null) {
      // 쓰기 트랜잭션 실패 시에는 절대 미반영 행을 성공으로 오집계하지 않고 실제 preserve_until_exit = 1 행만 확인한다.
      try {
        const cntRow = db
          .prepare(
            'SELECT COUNT(*) AS cnt FROM account_leases WHERE pid = ? AND instance_id = ? AND preserve_until_exit = 1',
          )
          .get(this.pid, this.instanceId) as { cnt?: unknown } | undefined;
        return { confirmedCount: Number(cntRow?.cnt ?? 0), writeError };
      } catch {
        return { confirmedCount: 0, writeError };
      }
    }

    try {
      const cntRow = db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM account_leases WHERE pid = ? AND instance_id = ? AND preserve_until_exit = 1',
        )
        .get(this.pid, this.instanceId) as { cnt?: unknown } | undefined;
      return {
        confirmedCount: Math.min(updatedChanges, Number(cntRow?.cnt ?? 0)),
        writeError: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        confirmedCount: 0,
        writeError: `ACCOUNT_LEASE_PRESERVE_MARK_FAILED: ${msg}`,
      };
    }
  }

  private finalizePreservedCloseCleanup(): void {
    this.preservePendingOnClose = false;
    this.stopPreserveRetryTimer();
    this.stopCleanupRetryTimer();
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    }
    this.heldAccounts.clear();
  }

  /**
   * `close({ preserveHeldLeases: true })` 당시 SQLite 쓰기 잠금으로 지연되었던 `preserve_until_exit = 1`
   * 디스크 마킹을 재시도하고, 확정 성공 시 하트비트·재시도 타이머와 DB 연결을 최종 정리한다(`R6 Major 3`).
   */
  retryPreserveHeldLeases(): {
    ok: boolean;
    preservedCount: number;
    failedCount: number;
    error: string | null;
  } {
    if (!this.preservePendingOnClose || !this.db) {
      return {
        ok: this.lastPreserveFailedCountOnClose === 0 && this.lastPreserveErrorOnClose === null,
        preservedCount: this.lastPreservedCountOnClose,
        failedCount: this.lastPreserveFailedCountOnClose,
        error: this.lastPreserveErrorOnClose,
      };
    }

    const targetCount = Math.max(this.pendingPreserveTargetCount, this.heldAccounts.size);
    const { confirmedCount, writeError } = this.tryMarkPreserveUntilExitOnDisk(this.db);
    if (writeError === null && confirmedCount >= targetCount) {
      this.lastPreservedCountOnClose = confirmedCount;
      this.lastPreserveFailedCountOnClose = 0;
      this.lastPreserveErrorOnClose = null;
      if (confirmedCount > 0) {
        preservedLiveLeaseInstances.add(this.instanceId);
      }
      this.finalizePreservedCloseCleanup();
      return {
        ok: true,
        preservedCount: confirmedCount,
        failedCount: 0,
        error: null,
      };
    }

    const failedCount = Math.max(1, targetCount - confirmedCount);
    const errText =
      writeError ??
      `ACCOUNT_LEASE_PRESERVE_MARK_FAILED: expected ${targetCount} preserved row(s), confirmed ${confirmedCount}`;
    this.lastPreservedCountOnClose = confirmedCount;
    this.lastPreserveFailedCountOnClose = failedCount;
    this.lastPreserveErrorOnClose = errText;
    return {
      ok: false,
      preservedCount: confirmedCount,
      failedCount,
      error: errText,
    };
  }

  /**
   * 서버·저장소 종료 시 타이머, SQLite 핸들, 인프로세스 레지스트리를 해제한다.
   * - 기본값(`preserveHeldLeases !== true`): 본 인스턴스가 보유한 모든 계좌 Lease 행을 삭제한다.
   * - `preserveHeldLeases === true` (`m1` + `R4-5` + `R6 Major 3`):
   *   본 인스턴스가 보유한 디스크 Lease 행에 `preserve_until_exit = 1`이 실제로 커밋된 건수만 `lastPreservedLeaseCount()`로 집계한다.
   *   만약 SQLite 쓰기 잠금 등으로 마킹에 실패하면 거짓 성공을 절대 반환하지 않고 오류를 기록하며,
   *   하트비트와 `.unref()` 백그라운드 재시도(`retryPreserveHeldLeases`)를 유지해 잠금 해제 즉시 마킹 및 닫기를 완료한다.
   */
  close(options?: { preserveHeldLeases?: boolean }): void {
    if (this.closed) {
      if (options?.preserveHeldLeases === true && this.preservePendingOnClose) {
        this.retryPreserveHeldLeases();
      } else if (this.cleanupPendingOnClose) {
        this.refreshHeartbeats();
      }
      return;
    }
    this.closed = true;
    const targetCount = this.heldAccounts.size;
    const requestedPreserve = options?.preserveHeldLeases === true && targetCount > 0;
    activeLeaseInstances.delete(this.instanceId);
    this.persistentHandles.clear();
    this.persistentAccounts.clear();
    this.transientCounts.clear();

    if (requestedPreserve && this.db) {
      this.pendingPreserveTargetCount = targetCount;
      preservedLiveLeaseInstances.add(this.instanceId);
      // R7 Major 4 (retry-race):
      // SQLite 쓰기 잠금 유무와 무관하게 계좌별 디스크 사이드카 보존 마커(preserve-<fp>.lock.json, 0o600, temp+rename)를
      // 가장 먼저 원자 기록하여, 장기 잠금 해제 직후 원소유자 재시도보다 경쟁자 acquire()가 먼저 실행되더라도
      // 소유 PID 생존·시작시각 일치 동안 TTL 회수를 100% 차단한다.
      let sidecarError: string | null = null;
      for (const fp of this.heldAccounts) {
        try {
          this.writePreserveSidecar(fp);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          sidecarError = `ACCOUNT_LEASE_PRESERVE_SIDECAR_FAILED: ${msg}`;
        }
      }

      const { confirmedCount, writeError } = this.tryMarkPreserveUntilExitOnDisk(this.db);
      if (sidecarError === null && writeError === null && confirmedCount >= targetCount) {
        this.lastPreservedCountOnClose = confirmedCount;
        this.lastPreserveFailedCountOnClose = 0;
        this.lastPreserveErrorOnClose = null;
        this.finalizePreservedCloseCleanup();
        return;
      }

      // SQLite preserve_until_exit=1 마킹 미확정: 거짓 성공 집계 금지(R5-3/R6-3 계약 유지) + 사이드카 보호 + 재시도 유지
      const failedCount = Math.max(1, targetCount - confirmedCount);
      this.lastPreservedCountOnClose = confirmedCount;
      this.lastPreserveFailedCountOnClose = failedCount;
      this.lastPreserveErrorOnClose =
        writeError ??
        sidecarError ??
        `ACCOUNT_LEASE_PRESERVE_MARK_FAILED: expected ${targetCount} preserved row(s), confirmed ${confirmedCount}`;
      this.preservePendingOnClose = true;
      this.ensureHeartbeatTimer();
      this.ensurePreserveRetryTimer();
      return;
    }

    const ownedToCleanup = new Set<string>([
      ...this.heldAccounts,
      ...this.heldLeaseMeta.keys(),
    ]);
    for (const fp of ownedToCleanup) {
      this.removeOwnPreserveSidecar(fp);
      this.pendingTransientDeletes.add(fp);
    }

    this.preservePendingOnClose = false;
    this.stopPreserveRetryTimer();
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.lastPreservedCountOnClose = 0;
    this.lastPreserveFailedCountOnClose = 0;
    this.lastPreserveErrorOnClose = null;
    preservedLiveLeaseInstances.delete(this.instanceId);

    if (this.db) {
      if (ownedToCleanup.size > 0 || this.hasPendingCleanupWork()) {
        try {
          const db = this.db;
          let cleanupPlan: ReturnType<AccountLeaseManager['preparePendingLeaseCleanupInTx']> | null =
            null;
          this.runImmediateTx(db, () => {
            cleanupPlan = this.preparePendingLeaseCleanupInTx(db);
            db.prepare(
              'DELETE FROM account_leases WHERE pid = ? AND instance_id = ? AND inflight_order_count <= 0',
            ).run(
              this.pid,
              this.instanceId,
            );
          });
          if (cleanupPlan) {
            this.applyCommittedLeaseCleanup(cleanupPlan);
          }
        } catch {
          // 종료 정리 중 잠금/트리거 예외 시 pending 항목과 DB 핸들·재시도 타이머를 유지해 후속 완결 보장(R13 Major 2)
        }
      }
      if (this.hasPendingCleanupWork()) {
        this.cleanupPendingOnClose = true;
        this.ensureCleanupRetryTimer();
        return;
      }
      this.cleanupPendingOnClose = false;
      this.stopCleanupRetryTimer();
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    } else {
      this.cleanupPendingOnClose = false;
      this.stopCleanupRetryTimer();
    }
    this.heldLeaseMeta.clear();
    this.heldAccounts.clear();
    if (this.ephemeralDir) {
      try {
        rmSync(this.leaseDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}
