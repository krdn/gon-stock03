import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

/** 계좌 배타 Lease 파일 레코드 구조. */
export interface AccountLeaseRecord {
  accountFingerprint: string;
  pid: number;
  instanceId: string;
  processStartTime: string | null;
  startedAt: string;
  heartbeatAt: string;
}

/** `AccountLeaseManager` 생성 옵션. */
export interface AccountLeaseOptions {
  /** 명시적 lease 저장 디렉터리(미지정 시 호스트 전역 또는 테스트 격리 경로 자동 선택). */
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
}

/**
 * 현재 프로세스 내에서 활성 상태(`close()` 이전)인 `AccountLeaseManager.instanceId` 전역 레지스트리.
 * 동일 PID 재기동(컨테이너/systemd PID 1 등)으로 디스크에 남은 과거 `instanceId`와
 * 동일 프로세스 내에서 실제 동시 실행 중인 두 인스턴스를 정확히 구분한다.
 */
export const activeLeaseInstances = new Set<string>();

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
 * 프로덕션 호스트 전역 계좌 Lease 디렉터리를 우선 도출하되,
 * 단위·통합·E2E 테스트 환경(`:memory:`, `os.tmpdir()` 하위 DB, `NODE_ENV=test`, `PLAYWRIGHT_TEST`, `NODE_TEST_CONTEXT`)에서는
 * 테스트별 독립 경로로 자동 격리한다.
 */
export function resolveDefaultAccountLeaseDir(
  dbPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { leaseDir: string; ephemeral: boolean } {
  if (env.STOCK_ACCOUNT_LEASE_DIR && env.STOCK_ACCOUNT_LEASE_DIR.trim().length > 0) {
    return { leaseDir: resolve(env.STOCK_ACCOUNT_LEASE_DIR.trim()), ephemeral: false };
  }
  if (dbPath === ':memory:') {
    return {
      leaseDir: join(tmpdir(), `gon-stock03-mem-lease-${process.pid}-${randomUUID()}`),
      ephemeral: true,
    };
  }

  const absPath = resolve(dbPath);
  const tmpRoot = resolve(tmpdir());
  const inTmpDir = absPath === tmpRoot || absPath.startsWith(tmpRoot + sep);
  const isTestEnv =
    inTmpDir ||
    env.NODE_ENV === 'test' ||
    Boolean(env.PLAYWRIGHT_TEST) ||
    Boolean(env.TEST_WORKER_INDEX) ||
    Boolean(env.NODE_TEST_CONTEXT);

  if (isTestEnv) {
    return { leaseDir: `${absPath}.account-leases`, ephemeral: false };
  }

  const xdgState = env.XDG_STATE_HOME?.trim();
  const baseStateHome =
    xdgState && xdgState.length > 0
      ? resolve(xdgState)
      : join(env.HOME?.trim() ? resolve(env.HOME.trim()) : homedir(), '.local', 'state');

  return {
    leaseDir: join(baseStateHome, 'gon-stock03', 'account-leases'),
    ephemeral: false,
  };
}

/**
 * 단일 호스트 계좌 지문(`accountFingerprint`) 단위 OS 파일 배타 Lease 관리자.
 *
 * - 계좌 지문별 `.lease.lock` 원자적 뮤텍스(`O_CREAT | O_EXCL` + inode 검증 TOCTOU 방어) 아래 `.lease.json`을 관리한다.
 * - 죽은 PID, 하트비트 TTL(`3 * heartbeatIntervalMs`) 만료, 프로세스 시작시각 불일치(PID 재사용),
 *   또는 동일 PID의 미등록 과거 `instanceId`가 남긴 stale lease를 안전하게 회수한다.
 * - 살아 있는 타 프로세스·타 활성 인스턴스가 점유 중인 경우 `409 ACCOUNT_LEASE_CONFLICT`로 Fail-Closed 차단한다.
 * - `close()` 이후에는 재획득을 명시적으로 거부한다.
 */
export class AccountLeaseManager {
  readonly leaseDir: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly processStartTime: string | null;
  readonly startedAt: string;
  private readonly ephemeralDir: boolean;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly getProcessStartTime: (pid: number) => string | null;
  private readonly now: () => number;
  private readonly heartbeatIntervalMs: number;
  private readonly heldAccounts = new Set<string>();
  private readonly persistentAccounts = new Set<string>();
  private readonly transientCounts = new Map<string, number>();
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(dbPath: string, options: AccountLeaseOptions = {}) {
    if (options.leaseDir && options.leaseDir.trim().length > 0) {
      this.leaseDir = resolve(options.leaseDir.trim());
      this.ephemeralDir = false;
    } else {
      const resolved = resolveDefaultAccountLeaseDir(dbPath);
      this.leaseDir = resolved.leaseDir;
      this.ephemeralDir = resolved.ephemeral;
    }
    this.instanceId = options.instanceId ?? randomUUID();
    this.pid = options.pid ?? process.pid;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.getProcessStartTime = options.getProcessStartTime ?? defaultGetProcessStartTime;
    this.now = options.now ?? Date.now;
    this.heartbeatIntervalMs = Math.max(50, options.heartbeatIntervalMs ?? 10_000);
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

  private ensureLeaseDir(): void {
    mkdirSync(dirname(this.leaseDir), { recursive: true });
    mkdirSync(this.leaseDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.leaseDir, 0o700);
    } catch {
      // 일부 파일시스템 권한 제한 무시
    }
  }

  private leaseFilePath(fp: string): string {
    return join(this.leaseDir, `${fp}.lease.json`);
  }

  private mutexLockPath(fp: string): string {
    return join(this.leaseDir, `${fp}.lease.lock`);
  }

  /**
   * Stale `.lease.lock` 회수 시 타 프로세스가 방금 생성한 새 락을 삭제하지 않도록
   * `(ino, mtimeNs)` 대조 + 원자적 `rename -> inode 재검증(불일치 시 link 복원) -> unlink`로 TOCTOU를 방어한다.
   */
  private tryReclaimStaleMutexLock(lockPath: string): boolean {
    const st1 = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
    if (!st1) return true;

    let isStale = false;
    try {
      const raw = readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown };
      const lockPid = typeof parsed.pid === 'number' ? parsed.pid : -1;
      const lockAt = typeof parsed.at === 'number' ? parsed.at : 0;
      const lockAge = this.now() - lockAt;
      isStale = !this.isProcessAlive(lockPid) || lockAge > 5_000;
    } catch {
      isStale = this.now() - Number(st1.mtimeMs) > 5_000;
    }

    if (!isStale) return false;

    const st2 = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
    if (!st2) return true;
    if (st2.ino !== st1.ino || st2.mtimeNs !== st1.mtimeNs) {
      // 읽는 도중 타 프로세스가 새 락으로 교체함 → 건드리지 않고 재시도
      return true;
    }

    const claimTmp = `${lockPath}.reclaim.${this.pid}.${randomUUID()}`;
    try {
      renameSync(lockPath, claimTmp);
    } catch {
      return true;
    }

    try {
      const claimedSt = lstatSync(claimTmp, { bigint: true, throwIfNoEntry: false });
      if (claimedSt && claimedSt.ino !== st1.ino) {
        // 극미세 창에서 새 락이 이동된 경우 즉시 원래 경로로 무손실 하드링크 복원
        try {
          linkSync(claimTmp, lockPath);
        } catch {
          // 이미 또 다른 락이 생성된 경우 무시
        }
      }
    } finally {
      try {
        unlinkSync(claimTmp);
      } catch {
        /* ignore */
      }
    }
    return true;
  }

  private withFileMutex<T>(fp: string, fn: () => T): T {
    this.ensureLeaseDir();
    const lockPath = this.mutexLockPath(fp);
    const lockToken = randomUUID();
    let acquiredFd: number | null = null;
    let acquiredIno: bigint | null = null;

    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        acquiredFd = openSync(
          lockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        writeFileSync(
          acquiredFd,
          JSON.stringify({ pid: this.pid, at: this.now(), token: lockToken }),
          'utf8',
        );
        acquiredIno = fstatSync(acquiredFd, { bigint: true }).ino;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }
        if (this.tryReclaimStaleMutexLock(lockPath)) {
          continue;
        }
        const deadline = Date.now() + 5;
        while (Date.now() < deadline) {
          /* short busy wait */
        }
      }
    }

    if (acquiredFd === null) {
      throw new AccountLeaseConflictError(
        '동일 계좌 배타 잠금(.lock) 경합으로 계좌 소유권을 확인할 수 없어 요청을 차단했습니다.',
      );
    }

    try {
      return fn();
    } finally {
      try {
        closeSync(acquiredFd);
      } catch {
        /* ignore */
      }
      try {
        const curSt = lstatSync(lockPath, { bigint: true, throwIfNoEntry: false });
        if (curSt && (acquiredIno === null || curSt.ino === acquiredIno)) {
          unlinkSync(lockPath);
        }
      } catch {
        /* ignore */
      }
    }
  }

  private readLeaseRecordUnlocked(leasePath: string): AccountLeaseRecord | null {
    if (!existsSync(leasePath)) return null;
    try {
      const raw = JSON.parse(readFileSync(leasePath, 'utf8')) as Partial<AccountLeaseRecord>;
      if (
        typeof raw.accountFingerprint === 'string' &&
        typeof raw.pid === 'number' &&
        Number.isInteger(raw.pid) &&
        raw.pid > 0 &&
        typeof raw.instanceId === 'string' &&
        raw.instanceId.length > 0 &&
        typeof raw.startedAt === 'string' &&
        typeof raw.heartbeatAt === 'string'
      ) {
        return {
          accountFingerprint: raw.accountFingerprint,
          pid: raw.pid,
          instanceId: raw.instanceId,
          processStartTime:
            typeof raw.processStartTime === 'string' && raw.processStartTime.length > 0
              ? raw.processStartTime
              : null,
          startedAt: raw.startedAt,
          heartbeatAt: raw.heartbeatAt,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private writeLeaseRecordUnlocked(leasePath: string, record: AccountLeaseRecord): void {
    const tmpPath = `${leasePath}.${this.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, leasePath);
  }

  /**
   * 타 점유자의 Lease 레코드가 회수 가능한 stale 상태인지 판정한다.
   * 1) PID가 종료된 경우
   * 2) 하트비트 시각이 `3 * heartbeatIntervalMs`를 초과해 만료된 경우
   * 3) Linux 프로세스 시작시각(`processStartTime`)이 현재 PID의 시작시각과 불일치(PID 재사용)하는 경우
   * 4) 현재 프로세스(`process.pid`)와 동일 PID이면서 `activeLeaseInstances` 레지스트리에 없는 과거 `instanceId`인 경우
   */
  private isForeignLeaseStale(existing: AccountLeaseRecord, nowMs: number): boolean {
    if (!this.isProcessAlive(existing.pid)) {
      return true;
    }
    const hbMs = Date.parse(existing.heartbeatAt);
    if (!Number.isFinite(hbMs) || nowMs - hbMs > 3 * this.heartbeatIntervalMs) {
      return true;
    }
    if (existing.processStartTime !== null) {
      const currentStartTime = this.getProcessStartTime(existing.pid);
      if (currentStartTime !== null && currentStartTime !== existing.processStartTime) {
        return true;
      }
    }
    if (existing.pid === process.pid && this.pid === process.pid) {
      if (!activeLeaseInstances.has(existing.instanceId)) {
        return true;
      }
    }
    return false;
  }

  private ensureHeartbeatTimer(): void {
    if (this.closed || this.heartbeatTimer !== undefined || this.heldAccounts.size === 0) {
      return;
    }
    this.heartbeatTimer = setInterval(() => {
      this.refreshHeartbeats();
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeatTimerIfIdle(): void {
    if (this.heldAccounts.size === 0 && this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /**
   * 현재 인스턴스가 점유 중인 계좌 Lease의 하트비트 시각을 갱신한다.
   */
  refreshHeartbeats(): void {
    if (this.closed || this.heldAccounts.size === 0) return;
    const nowIso = new Date(this.now()).toISOString();
    for (const fp of [...this.heldAccounts]) {
      try {
        this.withFileMutex(fp, () => {
          const leasePath = this.leaseFilePath(fp);
          const existing = this.readLeaseRecordUnlocked(leasePath);
          if (existing && existing.pid === this.pid && existing.instanceId === this.instanceId) {
            this.writeLeaseRecordUnlocked(leasePath, {
              ...existing,
              heartbeatAt: nowIso,
            });
          } else {
            this.heldAccounts.delete(fp);
          }
        });
      } catch {
        // 일시적 FS 경합은 다음 하트비트에서 재시도
      }
    }
    this.stopHeartbeatTimerIfIdle();
  }

  private acquireInternal(fp: string): AccountLeaseRecord {
    if (this.closed) {
      throw new Error('이미 종료(close)된 AccountLeaseManager에서는 계좌 Lease를 획득할 수 없습니다.');
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const record = this.withFileMutex(fp, () => {
      const leasePath = this.leaseFilePath(fp);
      const existing = this.readLeaseRecordUnlocked(leasePath);

      if (existing) {
        if (existing.pid === this.pid && existing.instanceId === this.instanceId) {
          const refreshed: AccountLeaseRecord = {
            ...existing,
            processStartTime: this.processStartTime,
            heartbeatAt: nowIso,
          };
          this.writeLeaseRecordUnlocked(leasePath, refreshed);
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
        // 죽은 PID · 하트비트 TTL 만료 · PID 재사용 · 미등록 과거 인스턴스의 stale lease 안전 회수
      }

      const created: AccountLeaseRecord = {
        accountFingerprint: fp,
        pid: this.pid,
        instanceId: this.instanceId,
        processStartTime: this.processStartTime,
        startedAt: this.startedAt,
        heartbeatAt: nowIso,
      };
      this.writeLeaseRecordUnlocked(leasePath, created);
      return created;
    });

    this.heldAccounts.add(fp);
    this.ensureHeartbeatTimer();
    return record;
  }

  private releaseDiskIfUnreferenced(fp: string): boolean {
    if (this.persistentAccounts.has(fp) || (this.transientCounts.get(fp) ?? 0) > 0) {
      return false;
    }
    let released = false;
    try {
      if (existsSync(this.leaseDir)) {
        this.withFileMutex(fp, () => {
          const leasePath = this.leaseFilePath(fp);
          const existing = this.readLeaseRecordUnlocked(leasePath);
          if (existing && existing.pid === this.pid && existing.instanceId === this.instanceId) {
            rmSync(leasePath, { force: true });
            released = true;
          }
        });
      }
    } catch {
      // 종료 정리 중 파일시스템 오류 무시
    } finally {
      this.heldAccounts.delete(fp);
      this.stopHeartbeatTimerIfIdle();
    }
    return released;
  }

  /**
   * 대상 `accountFingerprint`에 대한 영구(세션·가동 단위) 단일 호스트 배타 Lease를 검증·획득한다.
   */
  acquire(accountFingerprint: string): AccountLeaseRecord {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const record = this.acquireInternal(fp);
    this.persistentAccounts.add(fp);
    return record;
  }

  /**
   * 단일 KIS 주문 제출 구간 동안 배타 Lease를 검증·유지하고 완료 시(영구 점유가 없을 경우) 자동 해제하는 가드를 반환한다.
   */
  acquireTransient(accountFingerprint: string): { record: AccountLeaseRecord; release: () => void } {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    const record = this.acquireInternal(fp);
    this.transientCounts.set(fp, (this.transientCounts.get(fp) ?? 0) + 1);
    let done = false;
    return {
      record,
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
   * 특정 계좌 지문에 대해 본 인스턴스의 영구 점유를 해제한다(진행 중 일시 주문이 없으면 디스크 Lease도 즉시 해제).
   */
  release(accountFingerprint: string): boolean {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    this.persistentAccounts.delete(fp);
    return this.releaseDiskIfUnreferenced(fp);
  }

  /**
   * 현재 디스크에 기록된 계좌 Lease 정보를 읽기 전용으로 조회한다(테스트·진단용).
   */
  inspect(accountFingerprint: string): AccountLeaseRecord | null {
    const fp = this.assertSafeFingerprint(accountFingerprint);
    return this.readLeaseRecordUnlocked(this.leaseFilePath(fp));
  }

  /**
   * 서버·저장소 종료 시 본 인스턴스가 보유한 모든 계좌 Lease와 타이머, 인프로세스 레지스트리를 해제한다.
   */
  close(): void {
    this.closed = true;
    activeLeaseInstances.delete(this.instanceId);
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.persistentAccounts.clear();
    this.transientCounts.clear();
    for (const fp of [...this.heldAccounts]) {
      this.releaseDiskIfUnreferenced(fp);
    }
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
