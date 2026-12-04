import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

/** 계좌 배타 Lease 파일 레코드 구조. */
export interface AccountLeaseRecord {
  accountFingerprint: string;
  pid: number;
  instanceId: string;
  startedAt: string;
  heartbeatAt: string;
}

/** `AccountLeaseManager` 생성 옵션. */
export interface AccountLeaseOptions {
  /** 명시적 lease 저장 디렉터리(미지정 시 DB 경로 기준으로 안전 스코핑). */
  leaseDir?: string;
  /** 현재 서버/프로세스 인스턴스 식별자. */
  instanceId?: string;
  /** 테스트용 프로세스 PID 오버라이드(기본값 `process.pid`). */
  pid?: number;
  /** 테스트용 프로세스 생존 판정 함수 오버라이드. */
  isProcessAlive?: (pid: number) => boolean;
  /** 테스트용 시각 함수 오버라이드. */
  now?: () => number;
  /** 하트비트 갱신 주기(ms, 기본값 10,000ms). */
  heartbeatIntervalMs?: number;
}

/**
 * 살아 있는 타 프로세스·인스턴스가 동일 계좌 Lease를 점유 중일 때 발생하는 Fail-Closed 충돌 오류(HTTP 409).
 */
export class AccountLeaseConflictError extends Error {
  readonly status = 409;
  readonly reasonCode = 'ACCOUNT_LEASE_CONFLICT' as const;
  readonly code = 'ACCOUNT_LEASE_CONFLICT' as const;
  readonly holder?: Pick<AccountLeaseRecord, 'pid' | 'instanceId' | 'startedAt' | 'heartbeatAt'>;

  constructor(
    message: string,
    holder?: Pick<AccountLeaseRecord, 'pid' | 'instanceId' | 'startedAt' | 'heartbeatAt'>,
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
 * SQLite 원장 경로(`dbPath`)로부터 병렬 테스트와 격리되면서도 동일 워크스페이스(일반 + 전용 실행) 간에는 공유되는
 * 기본 계좌 Lease 디렉터리 경로를 도출한다.
 */
export function resolveDefaultAccountLeaseDir(dbPath: string): { leaseDir: string; ephemeral: boolean } {
  if (process.env.STOCK_ACCOUNT_LEASE_DIR && process.env.STOCK_ACCOUNT_LEASE_DIR.trim().length > 0) {
    return { leaseDir: resolve(process.env.STOCK_ACCOUNT_LEASE_DIR.trim()), ephemeral: false };
  }
  if (dbPath === ':memory:') {
    return {
      leaseDir: join(tmpdir(), `gon-stock03-mem-lease-${process.pid}-${randomUUID()}`),
      ephemeral: true,
    };
  }
  const absPath = resolve(dbPath);
  const fileName = basename(absPath);
  const parentDir = dirname(absPath);
  const grandParentDir = dirname(parentDir);

  // `.local/trading-runs/<folder>/<run>.sqlite` → `.local/account-leases` 공유
  if (basename(grandParentDir) === 'trading-runs') {
    return { leaseDir: join(dirname(grandParentDir), 'account-leases'), ephemeral: false };
  }
  // 표준 워크스페이스 DB(`workspace.sqlite`) → `<root>/account-leases` 공유
  if (fileName === 'workspace.sqlite') {
    return { leaseDir: join(parentDir, 'account-leases'), ephemeral: false };
  }
  // 테스트별 커스텀 파일명(`r7-1.sqlite` 등) → 동일 임시폴더 내 타 DB 테스트와 충돌하지 않도록 DB 파일 단위 격리
  return { leaseDir: `${absPath}.account-leases`, ephemeral: false };
}

/**
 * 단일 호스트 계좌 지문(`accountFingerprint`) 단위 OS 파일 배타 Lease 관리자.
 *
 * - 계좌 지문별 `.lock` 원자적 뮤텍스(`O_CREAT | O_EXCL`) 아래 `.lease.json`을 읽고 갱신한다.
 * - 죽은 PID(`!isProcessAlive(pid)`)가 남긴 stale lease는 안전하게 회수한다.
 * - 살아 있는 타 프로세스·타 서버 인스턴스가 점유 중인 경우 `409 ACCOUNT_LEASE_CONFLICT`로 Fail-Closed 차단한다.
 * - 정상 종료(`release` / `close`) 시 자신이 소유한 lease 파일과 하트비트 타이머를 안전하게 정리한다.
 */
export class AccountLeaseManager {
  readonly leaseDir: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly startedAt: string;
  private readonly ephemeralDir: boolean;
  private readonly isProcessAlive: (pid: number) => boolean;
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
    this.now = options.now ?? Date.now;
    this.heartbeatIntervalMs = Math.max(200, options.heartbeatIntervalMs ?? 10_000);
    this.startedAt = new Date(this.now()).toISOString();
  }

  private assertSafeFingerprint(accountFingerprint: string): string {
    const trimmed = accountFingerprint.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(trimmed)) {
      throw new Error('유효한 계좌 지문(SHA-256 hex)이 필요합니다.');
    }
    return trimmed;
  }

  private ensureLeaseDir(): void {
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

  private withFileMutex<T>(fp: string, fn: () => T): T {
    this.ensureLeaseDir();
    const lockPath = this.mutexLockPath(fp);
    let acquiredFd: number | null = null;
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        acquiredFd = openSync(
          lockPath,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
          0o600,
        );
        writeFileSync(acquiredFd, JSON.stringify({ pid: this.pid, at: this.now() }), 'utf8');
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }
        try {
          const raw = readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown };
          const lockPid = typeof parsed.pid === 'number' ? parsed.pid : -1;
          const lockAt = typeof parsed.at === 'number' ? parsed.at : 0;
          const lockAge = this.now() - lockAt;
          if (!this.isProcessAlive(lockPid) || lockAge > 5_000) {
            rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          try {
            const st = statSync(lockPath);
            if (this.now() - st.mtimeMs > 5_000) {
              rmSync(lockPath, { force: true });
              continue;
            }
          } catch {
            continue;
          }
        }
        // 매우 짧은 스핀 후 재시도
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
        unlinkSync(lockPath);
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
        return raw as AccountLeaseRecord;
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
    this.closed = false;
    const nowIso = new Date(this.now()).toISOString();

    const record = this.withFileMutex(fp, () => {
      const leasePath = this.leaseFilePath(fp);
      const existing = this.readLeaseRecordUnlocked(leasePath);

      if (existing) {
        if (existing.pid === this.pid && existing.instanceId === this.instanceId) {
          const refreshed: AccountLeaseRecord = {
            ...existing,
            heartbeatAt: nowIso,
          };
          this.writeLeaseRecordUnlocked(leasePath, refreshed);
          return refreshed;
        }

        if (this.isProcessAlive(existing.pid)) {
          throw new AccountLeaseConflictError(
            `동일 KIS 모의 계좌를 다른 실행 중인 프로세스(PID ${existing.pid})가 배타 점유(Lease) 중이어서 주문·자율운용 가동을 차단했습니다.`,
            {
              pid: existing.pid,
              instanceId: existing.instanceId,
              startedAt: existing.startedAt,
              heartbeatAt: existing.heartbeatAt,
            },
          );
        }
        // 죽은 PID의 stale lease 안전 회수
      }

      const created: AccountLeaseRecord = {
        accountFingerprint: fp,
        pid: this.pid,
        instanceId: this.instanceId,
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
   * - 이미 본 인스턴스가 소유 중이면 하트비트만 갱신하고 즉시 성공한다.
   * - 죽은 프로세스(stale PID)의 Lease는 안전하게 회수해 본 인스턴스 소유로 전환한다.
   * - 살아 있는 다른 프로세스·인스턴스가 점유 중이면 `AccountLeaseConflictError`(409)를 던진다.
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
   * 서버·저장소 종료 시 본 인스턴스가 보유한 모든 계좌 Lease와 타이머를 해제한다.
   */
  close(): void {
    this.closed = true;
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
