import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { uptime as osUptime } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strategyPolicy } from '../shared/trading-policy.ts';
import {
  defaultGetProcessStartTime,
  defaultIsProcessAlive,
  isTestRunnerEnvironment,
  resolveHostStateDir,
} from './account-lease.ts';

/** 공유 토큰 캐시 JSON 파일 최대 허용 크기(16 KiB). */
export const MAX_KIS_IPC_TOKEN_FILE_BYTES = 16_384;
/** 비정상 과대 TTL 방어를 위한 공유 토큰 수명 상한(26시간). */
export const MAX_KIS_IPC_TOKEN_TTL_MS = 26 * 60 * 60 * 1_000;
/** 공유 토큰 만료 판정 시 차감하는 안전 여유 스큐(60초). */
export const KIS_IPC_TOKEN_EXPIRY_SKEW_MS = 60_000;
/** `/oauth2/tokenP` 프로세스 간 최소 재발급 간격 및 `EGW00133` 공유 쿨다운(60초). */
export const KIS_IPC_TOKEN_COOLDOWN_MS = 60_000;
/** 토큰 발급 배타 락 기본 임대 TTL(20초). */
export const DEFAULT_KIS_IPC_TOKEN_LOCK_LEASE_MS = 20_000;
/** 타 프로세스 토큰 발급 락 대기 최대 시간(15초). */
export const DEFAULT_KIS_IPC_TOKEN_LOCK_WAIT_MS = 15_000;
/** `PRAGMA busy_timeout = 0` 논블로킹 비동기 재시도 기본 상한(600ms). */
export const DEFAULT_KIS_IPC_BUSY_RETRY_MS = 600;
/** 하위 우선순위(`P2`/`P3`) 프로세스 간 동시 대기·진행 슬롯 기본 상한. */
export const DEFAULT_KIS_IPC_LOW_PRIO_MAX_SLOTS = 3;
/** 하위 우선순위(`P2`/`P3`) 선행 예약 창 기본 상한(ms). */
export const DEFAULT_KIS_IPC_LOW_PRIO_LOOKAHEAD_MS = 4_000;
/** 상위 우선순위(`P0`/`P1`) 보호 예약 시 하위 요청 최대 양보 대기 상한(ms). */
export const DEFAULT_KIS_IPC_LOW_PRIO_MAX_WAIT_MS = 6_000;
/** 상위 우선순위(`AUTH`/`P0`/`P1`) 슬롯 대기 루프의 단조 시각 기본 상한(ms). */
export const DEFAULT_KIS_IPC_HIGH_PRIO_MAX_WAIT_MS = 15_000;
/** `P0`/`P1` 대기 시 활성화하는 예약 보호 TTL(ms). */
export const DEFAULT_KIS_IPC_HIGH_PRIO_RESERVE_TTL_MS = 5_000;
/** 비정상 종료(SIGKILL) 대비 대기열 레코드 자동 만료 TTL(ms). */
export const DEFAULT_KIS_IPC_WAITER_TTL_MS = 30_000;
/** `EGW00201` 동적 추가 쿨다운 상한(`PR-1A` 상수 일치: 2,500ms). */
export const MAX_KIS_IPC_RATE_LIMIT_COOLDOWN_MS = 2_500;
/** `EGW00201` 공유 동적 쿨다운 최대 허용 잔여 TTL 상한(ms). */
export const DEFAULT_KIS_IPC_MAX_RATE_LIMIT_COOLDOWN_TTL_MS = 30_000;
/** 기본 KIS 최소 호출 간격(ms). */
export const POLICY_BASE_KIS_SPACING_MS = 1_100;
/** `shared/trading-policy.ts:34`의 정책 최대 허용 요청 시간(`requestSeconds <= 120s` = 120,000ms). */
export const POLICY_MAX_REQUEST_MS =
  (typeof strategyPolicy.shape.requestSeconds.maxValue === 'number'
    ? strategyPolicy.shape.requestSeconds.maxValue
    : 120) * 1_000;
/**
 * 토큰 발급 배타 락 임대(`lease_expires_mono_ms` / `lease_expires_at_ms`)의 전역 정책 최대 허용 잔여 상한(150,000ms).
 * - 정책 최대 요청 시간(120,000ms) + 하트비트·스케줄링 여유(30,000ms) = 150,000ms(`R4-M2`).
 */
export const POLICY_MAX_TOKEN_LOCK_LEASE_MS = POLICY_MAX_REQUEST_MS + 30_000;
/** `shared/trading-policy.ts:36`의 정책 최대 허용 추가 호출 간격(`extraSpacingMs <= 30,000ms`). */
export const POLICY_MAX_EXTRA_SPACING_MS =
  typeof strategyPolicy.shape.extraSpacingMs.maxValue === 'number'
    ? strategyPolicy.shape.extraSpacingMs.maxValue
    : 30_000;
/**
 * 공유 호출 슬롯(`next_slot_at_ms` / `high_prio_next_slot_at_ms`)의 전역 정책 최대 허용 미래 잔여 창(ms).
 * - 기본 간격(1,100ms) + 정책 최대 추가 간격(30,000ms) + 최대 `EGW00201` 쿨다운(2,500ms) + 하위 선행 예약 창(4,000ms) = 37,600ms.
 */
export const DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS =
  POLICY_BASE_KIS_SPACING_MS +
  POLICY_MAX_EXTRA_SPACING_MS +
  MAX_KIS_IPC_RATE_LIMIT_COOLDOWN_MS +
  DEFAULT_KIS_IPC_LOW_PRIO_LOOKAHEAD_MS;
/** 토큰 발급 배타 락 최대 하트비트 연장 수명 상한(150초). */
export const MAX_KIS_IPC_TOKEN_HEARTBEAT_LIFETIME_MS = POLICY_MAX_TOKEN_LOCK_LEASE_MS;

/** 토큰 게시 고유 식별자(`publishId`) 16자리 소문자 16진수 정규식(`R5-M1`). */
export const KIS_IPC_PUBLISH_ID_PATTERN = /^[0-9a-f]{16}$/;

/** 암호학적 랜덤 8바이트(16자리 hex) 토큰 게시 고유 식별자(`publishId`)를 생성한다(`R5-M1`). */
export function generateKisTokenPublishId(): string {
  const id = randomBytes(8).toString('hex');
  if (!KIS_IPC_PUBLISH_ID_PATTERN.test(id)) {
    throw new Error('유효한 KIS 토큰 publishId 생성에 실패했습니다.');
  }
  return id;
}

let cachedHostBootId: string | null = null;

/**
 * 동일 호스트 다중 프로세스가 공유하는 단조 부팅 경과 시각(ms)을 읽는다(`R3-M2`).
 * - Linux에서는 `/proc/uptime` 첫 필드(`CLOCK_BOOTTIME`, 약 10ms 해상도)를 사용하며 벽시계(`Date.now()`) 점프에 불변이다.
 * - 비-Linux 환경에서는 `os.uptime() * 1000`으로 폴백한다.
 */
export function readHostMonotonicMs(): number {
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync('/proc/uptime', 'utf8');
      const firstToken = raw.trim().split(/\s+/)[0] ?? '';
      const seconds = Number.parseFloat(firstToken);
      if (Number.isFinite(seconds) && seconds >= 0) {
        return Math.floor(seconds * 1_000);
      }
    } catch {
      /* fallback below */
    }
  }
  const fallbackSec = osUptime();
  return Number.isFinite(fallbackSec) && fallbackSec >= 0
    ? Math.floor(fallbackSec * 1_000)
    : Math.floor(performance.now());
}

/**
 * 현재 커널 부팅 세션 식별자(`boot_id`)를 1회 캐시하여 반환한다(`R3-M2`).
 */
export function readHostBootId(): string {
  if (cachedHostBootId !== null) {
    return cachedHostBootId;
  }
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (raw.length > 0) {
        cachedHostBootId = raw;
        return raw;
      }
    } catch {
      /* fallback below */
    }
  }
  cachedHostBootId = `boot-fallback-${Math.floor((Date.now() - osUptime() * 1_000) / 10_000)}`;
  return cachedHostBootId;
}

export type KisIpcPriority = 'P0' | 'P1' | 'P2' | 'P3';
type KisIpcWaiterClass = 'AUTH' | 'P0' | 'P1' | 'LOW';

/** 디스크 공유 토큰 캐시 파일(`0600`) 직렬화 스키마. */
export interface KisSharedTokenFileRecord {
  readonly version: 1;
  readonly namespace: string;
  readonly token: string;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
}

/** 검증을 통과한 공유 토큰 캐시 적중 결과. */
export interface KisValidSharedTokenHit {
  readonly token: string;
  readonly tokenHash: string;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly remainingMs: number;
  readonly validUntilWallMs: number;
}

/** 공유 토큰 캐시 읽기 판정 결과. */
export type KisTokenCacheReadResult =
  | { readonly status: 'hit'; readonly hit: KisValidSharedTokenHit }
  | { readonly status: 'expired'; readonly tokenHash: string }
  | { readonly status: 'missing' }
  | { readonly status: 'invalid'; readonly reason: string };

/** IPC 경고 관측 이벤트(민감정보 0 포함). */
export interface KisIpcWarningEvent {
  readonly reason: string;
  readonly detail: string;
  readonly namespacePrefix: string;
}

/** `KisIpcCoordinator` 설정 옵션. */
export interface KisIpcCoordinatorOptions {
  readonly ipcDir: string;
  readonly kisEnv?: string;
  readonly baseOrigin: string;
  readonly appKey: string;
  readonly instanceId?: string;
  readonly pid?: number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly getProcessStartTime?: (pid: number) => string | null;
  readonly wallNow?: () => number;
  readonly monotonicNow?: () => number;
  readonly hostMonotonicNowMs?: () => number;
  readonly bootId?: string;
  readonly random?: () => number;
  readonly tokenLockLeaseMs?: number;
  readonly tokenLockWaitMs?: number;
  readonly busyRetryBudgetMs?: number;
  readonly maxLowPrioritySlots?: number;
  readonly maxLowPriorityLookaheadMs?: number;
  readonly maxLowPriorityWaitMs?: number;
  readonly maxHighPriorityWaitMs?: number;
  readonly highPriorityReserveTtlMs?: number;
  readonly maxPacingHorizonMs?: number;
  readonly maxRateLimitCooldownTtlMs?: number;
  readonly waiterTtlMs?: number;
  readonly onWarning?: (warning: KisIpcWarningEvent) => void;
  /** 테스트용: `completeSuccess` DB 트랜잭션 내부 파일 교체 직전/직후 오류 주입 훅(`R2-M1`). */
  readonly onBeforeTokenCommitInTx?: () => void;
  /** 테스트용: DB `COMMIT` 직후·버전 파일 사후 정리 직전 경합 재현 훅(`R4-M1`). */
  readonly onBeforePostCommitCleanup?: (info: {
    readonly kind: 'publish' | 'invalidate';
    readonly version: number;
    readonly publishId?: string;
  }) => void;
  /** 테스트용: 롤백 정리의 마지막 포인터 확인 직후·`unlinkSync` 직전 경합 재현 훅(`R5-M1`). */
  readonly onBeforeRollbackUnlink?: (info: {
    readonly version: number;
    readonly publishId: string;
    readonly path: string;
  }) => void;
}

/** IPC 디렉터리·파일 보안 정책 위반 오류(symlink, 권한 초과, 소유자 불일치 등). */
export class KisIpcSecurityError extends Error {
  readonly reasonCode: string;
  constructor(reasonCode: string, message: string) {
    super(message);
    this.name = 'KisIpcSecurityError';
    this.reasonCode = reasonCode;
  }
}

/** IPC SQLite 상태 저장소 사용 불가 오류(`SQLITE_CORRUPT`, `SQLITE_BUSY`, 쓰기 불가, 종료됨 등). */
export class KisIpcUnavailableError extends Error {
  readonly reasonCode: string;
  constructor(reasonCode: string, message: string) {
    super(message);
    this.name = 'KisIpcUnavailableError';
    this.reasonCode = reasonCode;
  }
}

/** 프로세스 간 `EGW00133` / 1분 재발급 쿨다운 차단 오류. */
export class KisIpcTokenCooldownError extends Error {
  readonly cooldownUntilMs: number;
  constructor(cooldownUntilMs: number, message = 'KIS 인증 갱신 대기 중입니다. 1분 후 다시 확인하세요.') {
    super(message);
    this.name = 'KisIpcTokenCooldownError';
    this.cooldownUntilMs = cooldownUntilMs;
  }
}

/**
 * 살아 있는 타 프로세스·인스턴스가 정상적으로 `/oauth2/tokenP` 발급 임대를 보유 중일 때
 * 호출자의 대기 기한이 먼저 만료된 경우 발생하는 오류(`R2-M2`: `IPC_UNAVAILABLE`과 엄격 분리).
 * - 저장소는 정상이므로 `P0`라도 절대 로컬 중복 `tokenP`를 발사해서는 안 된다.
 */
export class KisIpcLockHeldTimeoutError extends Error {
  readonly reasonCode = 'LOCK_HELD_ACTIVE' as const;
  constructor(message = '타 프로세스가 KIS 인증 토큰을 발급 중이어서 대기 기한 내에 완료되지 않았습니다.') {
    super(message);
    this.name = 'KisIpcLockHeldTimeoutError';
  }
}

/** 프로세스 간 하위 우선순위(`P2`/`P3`) 선행 예약 상한 초과 또는 상위 예약 양보 거절 오류. */
export class KisIpcLowPriorityRejectedError extends Error {
  readonly reasonCode: 'lookahead_exceeded' | 'high_priority_reserved';
  constructor(reasonCode: 'lookahead_exceeded' | 'high_priority_reserved', message: string) {
    super(message);
    this.name = 'KisIpcLowPriorityRejectedError';
    this.reasonCode = reasonCode;
  }
}

/** 상위 우선순위(`AUTH`/`P0`/`P1`) 슬롯 대기 루프 단조 기한 초과 오류(`R2-M3` · `R2-M4`). */
export class KisIpcSlotWaitTimeoutError extends Error {
  readonly reasonCode = 'slot_wait_timeout' as const;
  readonly priorityClass: KisIpcWaiterClass;
  constructor(
    priorityClass: KisIpcWaiterClass,
    message = 'KIS 프로세스 간 슬롯 대기 상한을 초과하여 요청을 안전 보류했습니다.',
  ) {
    super(message);
    this.name = 'KisIpcSlotWaitTimeoutError';
    this.priorityClass = priorityClass;
  }
}

/** 토큰 발급 배타 권한 획득 결과. */
export type KisTokenIssueRight =
  | {
      readonly kind: 'cached';
      readonly hit: KisValidSharedTokenHit;
    }
  | {
      readonly kind: 'acquired';
      readonly completeSuccess: (
        token: string,
        expiresInSeconds: number,
        attemptWallMs: number,
      ) => Promise<{ publishedToSharedCache: boolean }>;
      readonly completeFailure: (info: {
        transportStarted: boolean;
        isRateLimited133: boolean;
        attemptWallMs?: number;
      }) => Promise<void>;
      readonly dispose: () => void;
    };

/** 프로세스 간 호출 예산(pacing) 입장 티켓. */
export interface KisIpcPacingTicket {
  readonly waiterId: string | null;
  readonly mode: 'ipc' | 'local_p0_fallback';
  readonly rearmWaiting?: () => Promise<void>;
  readonly markInflight?: () => Promise<void>;
  readonly release: () => Promise<void>;
}

const O_NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidTokenString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 8_192 &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code;
}

function isSqliteBusyError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const sqliteErr = err as { errcode?: unknown; message?: unknown; errstr?: unknown };
  if (typeof sqliteErr.errcode === 'number') {
    const baseCode = sqliteErr.errcode & 0xff;
    if (baseCode === 5 || baseCode === 6 || baseCode === 17) return true;
  }
  const msg = `${typeof sqliteErr.message === 'string' ? sqliteErr.message : ''} ${typeof sqliteErr.errstr === 'string' ? sqliteErr.errstr : ''}`;
  return /SQLITE_BUSY|SQLITE_LOCKED|SQLITE_SCHEMA|database is locked|database table is locked|database schema has changed/i.test(
    msg,
  );
}

interface SqliteTableInfoRow {
  readonly name?: unknown;
  readonly type?: unknown;
  readonly notnull?: unknown;
  readonly dflt_value?: unknown;
  readonly pk?: unknown;
}

interface IpcColumnSpec {
  readonly name: string;
  readonly type: 'TEXT' | 'INTEGER';
  readonly notnull: 0 | 1;
  readonly pk: 0 | 1 | 2;
  readonly defaultSql: string | null;
  /** 구 버전(R1~R5) DB 업그레이드 대상 컬럼일 때만 지정하는 `ADD COLUMN` 구문. */
  readonly migrationDdl?: string;
}

const REQUIRED_IPC_TABLES = [
  'kis_ipc_token_locks',
  'kis_ipc_pacing',
  'kis_ipc_waiters',
  'kis_ipc_client_markers',
] as const;

type IpcTableName = (typeof REQUIRED_IPC_TABLES)[number];

/**
 * 전 IPC 테이블의 기본 컬럼 + 마이그레이션 컬럼 단일 선언적 스키마 정의표(`R7`).
 * - `CREATE TABLE` DDL 및 SQLite `PRAGMA main.table_info` 실측 `(name, type, notnull, pk, dflt_value)`와 1:1 일치한다.
 */
const IPC_TABLE_SCHEMA_SPECS: Readonly<Record<IpcTableName, readonly IpcColumnSpec[]>> = {
  kis_ipc_token_locks: [
    { name: 'namespace', type: 'TEXT', notnull: 0, pk: 1, defaultSql: null },
    { name: 'owner_id', type: 'TEXT', notnull: 0, pk: 0, defaultSql: null },
    { name: 'pid', type: 'INTEGER', notnull: 0, pk: 0, defaultSql: null },
    { name: 'process_start_time', type: 'TEXT', notnull: 0, pk: 0, defaultSql: null },
    {
      name: 'boot_id',
      type: 'TEXT',
      notnull: 0,
      pk: 0,
      defaultSql: null,
      migrationDdl: 'boot_id TEXT',
    },
    {
      name: 'lease_expires_mono_ms',
      type: 'INTEGER',
      notnull: 1,
      pk: 0,
      defaultSql: '0',
      migrationDdl: 'lease_expires_mono_ms INTEGER NOT NULL DEFAULT 0',
    },
    { name: 'lease_expires_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'last_issue_attempt_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'cooldown_until_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    {
      name: 'token_seq',
      type: 'INTEGER',
      notnull: 1,
      pk: 0,
      defaultSql: '0',
      migrationDdl: 'token_seq INTEGER NOT NULL DEFAULT 0',
    },
    {
      name: 'published_token_version',
      type: 'INTEGER',
      notnull: 1,
      pk: 0,
      defaultSql: '0',
      migrationDdl: 'published_token_version INTEGER NOT NULL DEFAULT 0',
    },
    {
      name: 'published_token_id',
      type: 'TEXT',
      notnull: 0,
      pk: 0,
      defaultSql: null,
      migrationDdl: 'published_token_id TEXT',
    },
    {
      name: 'published_token_hash',
      type: 'TEXT',
      notnull: 0,
      pk: 0,
      defaultSql: null,
      migrationDdl: 'published_token_hash TEXT',
    },
    {
      name: 'token_hash',
      type: 'TEXT',
      notnull: 0,
      pk: 0,
      defaultSql: null,
      migrationDdl: 'token_hash TEXT',
    },
    {
      name: 'token_version',
      type: 'INTEGER',
      notnull: 1,
      pk: 0,
      defaultSql: '0',
      migrationDdl: 'token_version INTEGER NOT NULL DEFAULT 0',
    },
    { name: 'updated_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
  ],
  kis_ipc_pacing: [
    { name: 'namespace', type: 'TEXT', notnull: 0, pk: 1, defaultSql: null },
    { name: 'next_slot_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'high_prio_next_slot_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'p0_p1_reserved_until_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'high_priority_waiters', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'p2_p3_pending_count', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'cooldown_until_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'cooldown_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'updated_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
  ],
  kis_ipc_waiters: [
    { name: 'waiter_id', type: 'TEXT', notnull: 0, pk: 1, defaultSql: null },
    { name: 'namespace', type: 'TEXT', notnull: 1, pk: 0, defaultSql: null },
    {
      name: 'owner_id',
      type: 'TEXT',
      notnull: 1,
      pk: 0,
      defaultSql: "''",
      migrationDdl: "owner_id TEXT NOT NULL DEFAULT ''",
    },
    { name: 'priority_class', type: 'TEXT', notnull: 1, pk: 0, defaultSql: null },
    { name: 'state', type: 'TEXT', notnull: 1, pk: 0, defaultSql: null },
    { name: 'pid', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: null },
    { name: 'process_start_time', type: 'TEXT', notnull: 0, pk: 0, defaultSql: null },
    { name: 'created_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: null },
    { name: 'expires_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: null },
  ],
  kis_ipc_client_markers: [
    { name: 'namespace', type: 'TEXT', notnull: 1, pk: 1, defaultSql: null },
    { name: 'client_id', type: 'TEXT', notnull: 1, pk: 2, defaultSql: null },
    { name: 'priority', type: 'TEXT', notnull: 1, pk: 0, defaultSql: null },
    { name: 'pid', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: null },
    { name: 'process_start_time', type: 'TEXT', notnull: 0, pk: 0, defaultSql: null },
    { name: 'expires_mono_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
    { name: 'expires_at_ms', type: 'INTEGER', notnull: 1, pk: 0, defaultSql: '0' },
  ],
};

function assertColumnMatchesSpec(
  tableName: IpcTableName,
  row: SqliteTableInfoRow | undefined,
  spec: IpcColumnSpec,
): void {
  if (!row || row.name !== spec.name) {
    throw new KisIpcUnavailableError(
      'sqlite_schema_mismatch',
      `KIS IPC SQLite 필수 컬럼(${tableName}.${spec.name})이 누락되었습니다.`,
    );
  }
  const actualType =
    typeof row.type === 'string' ? row.type.trim().replace(/^[a-z]+/i, (m) => m.toUpperCase()).toUpperCase() : '';
  const actualNotNull: 0 | 1 = Number(row.notnull ?? 0) !== 0 ? 1 : 0;
  const actualPk = Number(row.pk ?? 0);
  const rawDefault =
    row.dflt_value === null || row.dflt_value === undefined ? null : String(row.dflt_value).trim();
  const normalizedDefault =
    rawDefault !== null && rawDefault.toUpperCase() === 'NULL' ? null : rawDefault;

  if (
    actualType !== spec.type ||
    actualNotNull !== spec.notnull ||
    !Number.isInteger(actualPk) ||
    actualPk !== spec.pk ||
    normalizedDefault !== spec.defaultSql
  ) {
    throw new KisIpcUnavailableError(
      'sqlite_schema_mismatch',
      `KIS IPC SQLite 컬럼(${tableName}.${spec.name}) 스키마 규격(type/notnull/pk/default)이 일치하지 않습니다.`,
    );
  }
}

function assertNoUnexpectedPrimaryKeyColumns(
  tableName: IpcTableName,
  cols: readonly SqliteTableInfoRow[],
  specs: readonly IpcColumnSpec[],
): void {
  const expectedPkNames = new Set(specs.filter((s) => s.pk > 0).map((s) => s.name));
  for (const col of cols) {
    const pkVal = Number(col.pk ?? 0);
    const colName = typeof col.name === 'string' ? col.name : '';
    if (pkVal > 0 && !expectedPkNames.has(colName)) {
      throw new KisIpcUnavailableError(
        'sqlite_schema_mismatch',
        `KIS IPC SQLite 테이블(${tableName})에 허용되지 않은 기본키 컬럼(${colName})이 감지되었습니다.`,
      );
    }
  }
}

function isSqliteCorruptOrIoError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const sqliteErr = err as { errcode?: unknown; message?: unknown; errstr?: unknown };
  const code = typeof sqliteErr.errcode === 'number' ? sqliteErr.errcode : -1;
  if (code === 8 || code === 10 || code === 11 || code === 13 || code === 14 || code === 26) {
    return true;
  }
  const msg = `${typeof sqliteErr.message === 'string' ? sqliteErr.message : ''} ${typeof sqliteErr.errstr === 'string' ? sqliteErr.errstr : ''}`;
  return /SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_IOERR|SQLITE_READONLY|SQLITE_CANTOPEN|SQLITE_FULL|malformed|not a database|disk I\/O|readonly database|unable to open/i.test(
    msg,
  );
}

/**
 * KIS 프로세스 간 IPC 네임스페이스(32-hex SHA-256 접두어)를 계산한다.
 * - `sha256(env + '\n' + normalizedBaseURL + '\n' + appKey)`의 앞 32 hex만 사용하여
 *   `appKey` 원문이 파일명·경로·SQLite 행·로그에 절대 포함되지 않게 한다.
 */
export function computeKisIpcNamespace(
  kisEnv: string,
  baseOrigin: string,
  appKey: string,
): string {
  const normalizedEnv = kisEnv.trim().toLowerCase();
  const normalizedOrigin = new URL(baseOrigin).origin.toLowerCase();
  const normalizedKey = appKey.trim();
  return createHash('sha256')
    .update(`${normalizedEnv}\n${normalizedOrigin}\n${normalizedKey}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/**
 * Bearer 액세스 토큰의 SHA-256 해시(64-hex)를 계산한다(CAS 비교 전용).
 */
export function computeKisTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * KIS 프로세스 간 IPC 디렉터리 경로와 기본 활성화 여부를 결정한다.
 * - `explicitIpcDir` 또는 `GON_STOCK_KIS_IPC_DIR` 환경변수가 지정되면 최우선 활성화한다.
 * - `enabled === false`이면 비활성화한다.
 * - 단위·E2E 테스트 러너 컨텍스트에서는 명시적 디렉터리 지정이 없을 때 기본 비활성화하여
 *   호스트 전역 상태 디렉터리 오염과 픽스처 키 충돌을 원천 방지한다.
 * - 비-테스트 운영·CLI 프로세스는 `account-lease.ts`와 동일한 호스트 `stateDir` 하위 `kis-ipc`를 사용한다.
 */
export function resolveKisIpcConfig(options: {
  enabled?: boolean;
  ipcDir?: string;
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  execArgv?: readonly string[];
} = {}): { enabled: boolean; ipcDir: string } {
  if (options.enabled === false) {
    return { enabled: false, ipcDir: '' };
  }
  if (options.ipcDir && options.ipcDir.trim().length > 0) {
    return { enabled: true, ipcDir: resolve(options.ipcDir.trim()) };
  }
  const env = options.env ?? process.env;
  const envDir = env.GON_STOCK_KIS_IPC_DIR?.trim();
  if (envDir && envDir.length > 0) {
    return { enabled: true, ipcDir: resolve(envDir) };
  }
  const argv = options.argv ?? (options.env === undefined ? process.argv : []);
  const execArgv = options.execArgv ?? (options.env === undefined ? process.execArgv : []);
  if (options.enabled !== true && isTestRunnerEnvironment(env, argv, execArgv)) {
    return { enabled: false, ipcDir: '' };
  }
  return {
    enabled: true,
    ipcDir: join(resolveHostStateDir(env), 'kis-ipc'),
  };
}

function toWaiterClass(priority: KisIpcPriority | 'AUTH'): KisIpcWaiterClass {
  if (priority === 'AUTH') return 'AUTH';
  if (priority === 'P0') return 'P0';
  if (priority === 'P1') return 'P1';
  return 'LOW';
}

function withRestrictedUmask<T>(fn: () => T): T {
  const prev = process.umask(0o077);
  try {
    return fn();
  } finally {
    process.umask(prev);
  }
}

/**
 * 호스트 전역 KIS 프로세스 간 IPC 코디네이터.
 * - `0600` 원자적 공유 토큰 캐시 파일(`O_NOFOLLOW` + `fsyncSync` + `renameSync` + CAS 무효화)과
 *   `node:sqlite` WAL (`PRAGMA busy_timeout = 0` + 비동기 지터 재시도 + `BEGIN IMMEDIATE`)을 결합한다.
 * - SQLite 본체 및 `-wal`/`-shm` 사이드카에 대해 절대 raw `fs.openSync`/`fs.closeSync`를 호출하지 않고
 *   오직 `lstatSync`와 `DatabaseSync`만 사용하여 POSIX `fcntl` 잠금 해제 함정(SQLite §2.2)을 원천 차단한다.
 */
export class KisIpcCoordinator {
  readonly ipcDir: string;
  readonly dbPath: string;
  readonly namespace: string;
  readonly instanceId: string;
  readonly pid: number;
  readonly processStartTime: string | null;
  readonly bootId: string;

  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly getProcessStartTime: (pid: number) => string | null;
  private readonly wallNow: () => number;
  private readonly monotonicNow: () => number;
  private readonly hostMonotonicNow: () => number;
  private readonly random: () => number;
  private readonly tokenLockLeaseMs: number;
  private readonly tokenLockWaitMs: number;
  private readonly busyRetryBudgetMs: number;
  private readonly maxLowPrioritySlots: number;
  private readonly maxLowPriorityLookaheadMs: number;
  private readonly maxLowPriorityWaitMs: number;
  private readonly explicitLowWaitConfigured: boolean;
  private readonly maxHighPriorityWaitMs: number;
  private readonly explicitHighWaitConfigured: boolean;
  private readonly highPriorityReserveTtlMs: number;
  private readonly maxPacingHorizonMs: number | undefined;
  private readonly maxRateLimitCooldownTtlMs: number;
  private readonly waiterTtlMs: number;
  private readonly onWarning?: (warning: KisIpcWarningEvent) => void;
  private readonly onBeforeTokenCommitInTx?: () => void;
  private readonly onBeforePostCommitCleanup?: (info: {
    readonly kind: 'publish' | 'invalidate';
    readonly version: number;
    readonly publishId?: string;
  }) => void;
  private readonly onBeforeRollbackUnlink?: (info: {
    readonly version: number;
    readonly publishId: string;
    readonly path: string;
  }) => void;

  private db: DatabaseSync | null = null;
  private schemaInitialized = false;
  private closed = false;
  private holdingTokenLock = false;
  private tokenCacheDisabledByViolation = false;
  private lastKnownPublishedVersion = 1;
  private lastKnownPublishedId: string | null = null;
  private lastObservedCooldownMs = 0;
  private lastObservedCooldownUntilWallMs = 0;
  private readonly shutdownController = new AbortController();
  private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly activeHeartbeatStoppers = new Set<() => void>();
  private readonly activeWaiterIds = new Set<string>();
  private readonly emittedWarningKeys = new Set<string>();

  constructor(options: KisIpcCoordinatorOptions) {
    this.ipcDir = resolve(options.ipcDir);
    this.namespace = computeKisIpcNamespace(
      options.kisEnv ?? 'paper',
      options.baseOrigin,
      options.appKey,
    );
    this.dbPath = join(this.ipcDir, 'kis-ipc.sqlite');
    this.instanceId = options.instanceId ?? randomUUID();
    this.pid = options.pid ?? process.pid;
    this.isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
    this.getProcessStartTime = options.getProcessStartTime ?? defaultGetProcessStartTime;
    this.processStartTime = this.getProcessStartTime(this.pid);
    this.bootId = options.bootId?.trim() ? options.bootId.trim() : readHostBootId();
    this.wallNow = options.wallNow ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.hostMonotonicNow =
      options.hostMonotonicNowMs ?? options.monotonicNow ?? readHostMonotonicMs;
    this.random = options.random ?? Math.random;
    const rawLeaseMs =
      typeof options.tokenLockLeaseMs === 'number' && Number.isFinite(options.tokenLockLeaseMs)
        ? Math.floor(options.tokenLockLeaseMs)
        : DEFAULT_KIS_IPC_TOKEN_LOCK_LEASE_MS;
    this.tokenLockLeaseMs = Math.min(POLICY_MAX_TOKEN_LOCK_LEASE_MS, Math.max(50, rawLeaseMs));
    this.tokenLockWaitMs = Math.max(40, Math.floor(options.tokenLockWaitMs ?? DEFAULT_KIS_IPC_TOKEN_LOCK_WAIT_MS));
    this.busyRetryBudgetMs = Math.max(30, Math.floor(options.busyRetryBudgetMs ?? DEFAULT_KIS_IPC_BUSY_RETRY_MS));
    this.maxLowPrioritySlots = Math.max(1, Math.floor(options.maxLowPrioritySlots ?? DEFAULT_KIS_IPC_LOW_PRIO_MAX_SLOTS));
    const effectiveLookaheadMs =
      options.maxLowPriorityLookaheadMs ?? DEFAULT_KIS_IPC_LOW_PRIO_LOOKAHEAD_MS;
    this.maxLowPriorityLookaheadMs = Math.max(100, Math.floor(effectiveLookaheadMs));
    this.explicitLowWaitConfigured = typeof options.maxLowPriorityWaitMs === 'number';
    this.maxLowPriorityWaitMs = Math.max(
      50,
      Math.floor(options.maxLowPriorityWaitMs ?? DEFAULT_KIS_IPC_LOW_PRIO_MAX_WAIT_MS),
    );
    this.explicitHighWaitConfigured = typeof options.maxHighPriorityWaitMs === 'number';
    this.maxHighPriorityWaitMs = Math.max(
      50,
      Math.floor(options.maxHighPriorityWaitMs ?? DEFAULT_KIS_IPC_HIGH_PRIO_MAX_WAIT_MS),
    );
    this.highPriorityReserveTtlMs = Math.max(
      100,
      Math.floor(options.highPriorityReserveTtlMs ?? DEFAULT_KIS_IPC_HIGH_PRIO_RESERVE_TTL_MS),
    );
    this.maxPacingHorizonMs =
      typeof options.maxPacingHorizonMs === 'number' &&
      Number.isFinite(options.maxPacingHorizonMs) &&
      options.maxPacingHorizonMs >= 0
        ? Math.floor(options.maxPacingHorizonMs)
        : undefined;
    this.maxRateLimitCooldownTtlMs = Math.max(
      100,
      Math.floor(options.maxRateLimitCooldownTtlMs ?? DEFAULT_KIS_IPC_MAX_RATE_LIMIT_COOLDOWN_TTL_MS),
    );
    this.waiterTtlMs = Math.max(500, Math.floor(options.waiterTtlMs ?? DEFAULT_KIS_IPC_WAITER_TTL_MS));
    this.onWarning = options.onWarning;
    this.onBeforeTokenCommitInTx = options.onBeforeTokenCommitInTx;
    this.onBeforePostCommitCleanup = options.onBeforePostCommitCleanup;
    this.onBeforeRollbackUnlink = options.onBeforeRollbackUnlink;
  }

  /** 지정 `(version, publishId)`의 고유 공유 토큰 캐시 파일 경로(`token-<ns>-v<version>-<publishId>.json`)를 반환한다(`R5-M1`). */
  tokenFilePathForPublish(version: number, publishId: string): string {
    const safeVer = Math.floor(version);
    if (!Number.isInteger(safeVer) || safeVer <= 0 || !KIS_IPC_PUBLISH_ID_PATTERN.test(publishId)) {
      throw new KisIpcSecurityError(
        'token_publish_id_invalid',
        '공유 토큰 캐시 버전 또는 publishId 형식이 유효하지 않습니다.',
      );
    }
    return join(this.ipcDir, `token-${this.namespace}-v${safeVer}-${publishId}.json`);
  }

  /** 현재 SQLite에 커밋된 `(published_token_version, published_token_id)`의 토큰 캐시 파일 경로를 반환한다(`R5-M1`). */
  committedTokenFilePath(): string | null {
    const pointer = this.readCommittedTokenPointer();
    if (pointer.status !== 'ready') return null;
    return this.tokenFilePathForPublish(pointer.version, pointer.publishId);
  }

  /** 최근 커밋·관측된 버전의 공유 토큰 캐시 파일 경로를 반환한다. */
  get tokenCachePath(): string {
    const committed = this.committedTokenFilePath();
    if (committed) return committed;
    if (this.lastKnownPublishedId && KIS_IPC_PUBLISH_ID_PATTERN.test(this.lastKnownPublishedId)) {
      return this.tokenFilePathForPublish(this.lastKnownPublishedVersion, this.lastKnownPublishedId);
    }
    return join(this.ipcDir, `token-${this.namespace}-v${this.lastKnownPublishedVersion}-0000000000000000.json`);
  }

  /** 현재 활성 대기·하트비트 타이머 개수를 반환한다(진단·테스트 검증용). */
  activeTimerCount(): number {
    return this.activeTimers.size;
  }

  /** 현재 활성 하트비트 개수를 반환한다(진단·테스트 검증용). */
  activeHeartbeatCount(): number {
    return this.activeHeartbeatStoppers.size;
  }

  private safeWallNow(): number {
    const raw = this.wallNow();
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.floor(raw);
    }
    return Date.now();
  }

  private safeHostMonoNow(): number {
    const raw = this.hostMonotonicNow();
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
      return Math.floor(raw);
    }
    return readHostMonotonicMs();
  }

  /** 코디네이터가 종료(`close()`)되었는지 반환한다. */
  isClosed(): boolean {
    return this.closed;
  }

  private emitWarningOnce(reason: string, detail: string): void {
    if (this.closed) return;
    const key = `${reason}:${detail}`;
    if (this.emittedWarningKeys.has(key)) return;
    if (this.emittedWarningKeys.size >= 64) {
      this.emittedWarningKeys.clear();
    }
    this.emittedWarningKeys.add(key);
    this.onWarning?.({
      reason,
      detail,
      namespacePrefix: this.namespace.slice(0, 8),
    });
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new KisIpcUnavailableError('ipc_closed', '종료된 KIS IPC 코디네이터입니다.');
    }
  }

  /**
   * `.unref()`를 사용하지 않고 명시적 `clearTimeout` 및 `AbortSignal`/`close()` 연동으로
   * 이벤트 루프 잔류 타이머가 남지 않는 비동기 지터 슬립을 수행한다.
   */
  private sleepWithAbort(ms: number, callerSignal?: AbortSignal): Promise<void> {
    if (this.closed) {
      return Promise.reject(new KisIpcUnavailableError('ipc_closed', '종료된 KIS IPC 코디네이터입니다.'));
    }
    if (callerSignal?.aborted) {
      return Promise.reject(callerSignal.reason);
    }
    if (ms <= 0) {
      return Promise.resolve();
    }
    const effectiveSignal = callerSignal
      ? AbortSignal.any([this.shutdownController.signal, callerSignal])
      : this.shutdownController.signal;
    if (effectiveSignal.aborted) {
      return Promise.reject(
        this.closed
          ? new KisIpcUnavailableError('ipc_closed', '종료된 KIS IPC 코디네이터입니다.')
          : effectiveSignal.reason,
      );
    }
    return new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const cleanup = () => {
        this.activeTimers.delete(timer);
        effectiveSignal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        rejectPromise(
          this.closed
            ? new KisIpcUnavailableError('ipc_closed', '종료된 KIS IPC 코디네이터입니다.')
            : effectiveSignal.reason,
        );
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise();
      }, ms);
      this.activeTimers.add(timer);
      effectiveSignal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private computeJitterDelayMs(attempt: number, remainingMs: number, minMs = 3, capMs = 25): number {
    const exp = Math.min(capMs, minMs * Math.pow(1.5, Math.min(8, attempt)));
    const r = this.random();
    const norm = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
    const raw = Math.max(1, Math.floor(minMs + norm * Math.max(1, exp - minMs + 1)));
    return Math.max(1, Math.min(Math.floor(remainingMs), raw));
  }

  /**
   * 부모 및 IPC 디렉터리의 symlink·비디렉터리·소유자·권한(`0700` 초과 거부)을 검증하고,
   * 부재 시 `0700`으로 생성한다.
   */
  private validateAndEnsureIpcDir(createIfMissing: boolean): boolean {
    const uid = currentUid();
    const parentDir = dirname(this.ipcDir);
    try {
      const parentStat = lstatSync(parentDir);
      if (parentStat.isSymbolicLink()) {
        throw new KisIpcSecurityError(
          'parent_dir_symlink',
          'KIS IPC 상위 디렉터리에 심볼릭 링크를 허용하지 않습니다.',
        );
      }
      if (!parentStat.isDirectory()) {
        throw new KisIpcSecurityError(
          'parent_not_directory',
          'KIS IPC 상위 경로가 디렉터리가 아닙니다.',
        );
      }
    } catch (err) {
      if (err instanceof KisIpcSecurityError) throw err;
      if (!isErrno(err, 'ENOENT')) {
        throw new KisIpcUnavailableError(
          'parent_dir_inaccessible',
          'KIS IPC 상위 디렉터리 상태를 확인할 수 없습니다.',
        );
      }
      if (!createIfMissing) return false;
      try {
        mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      } catch {
        throw new KisIpcUnavailableError(
          'ipc_dir_unwritable',
          'KIS IPC 상위 디렉터리를 생성할 수 없습니다.',
        );
      }
    }

    let createdFresh = false;
    try {
      lstatSync(this.ipcDir);
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) {
        throw new KisIpcUnavailableError(
          'ipc_dir_inaccessible',
          'KIS IPC 디렉터리 상태를 확인할 수 없습니다.',
        );
      }
      if (!createIfMissing) return false;
      try {
        withRestrictedUmask(() => {
          mkdirSync(this.ipcDir, { mode: 0o700 });
        });
        createdFresh = true;
      } catch (mkErr) {
        if (!isErrno(mkErr, 'EEXIST')) {
          throw new KisIpcUnavailableError(
            'ipc_dir_unwritable',
            'KIS IPC 디렉터리를 생성할 수 없습니다.',
          );
        }
      }
    }

    let dirStat;
    try {
      dirStat = lstatSync(this.ipcDir);
    } catch {
      throw new KisIpcUnavailableError(
        'ipc_dir_inaccessible',
        'KIS IPC 디렉터리 메타데이터를 확인할 수 없습니다.',
      );
    }

    if (dirStat.isSymbolicLink()) {
      throw new KisIpcSecurityError(
        'ipc_dir_symlink',
        'KIS IPC 디렉터리 경로에 심볼릭 링크를 허용하지 않습니다.',
      );
    }
    if (!dirStat.isDirectory()) {
      throw new KisIpcSecurityError(
        'ipc_dir_not_directory',
        'KIS IPC 경로가 디렉터리가 아닙니다.',
      );
    }
    if (uid !== null && dirStat.uid !== uid) {
      throw new KisIpcSecurityError(
        'ipc_dir_uid_mismatch',
        'KIS IPC 디렉터리 소유자(UID)가 현재 프로세스와 일치하지 않습니다.',
      );
    }
    if (createdFresh) {
      try {
        chmodSync(this.ipcDir, 0o700);
        dirStat = lstatSync(this.ipcDir);
      } catch {
        throw new KisIpcUnavailableError(
          'ipc_dir_chmod_failed',
          'KIS IPC 디렉터리 권한(0700)을 설정할 수 없습니다.',
        );
      }
    }
    if ((dirStat.mode & 0o077) !== 0) {
      throw new KisIpcSecurityError(
        'ipc_dir_over_permissive',
        'KIS IPC 디렉터리 권한이 0700을 초과하여 접근을 거부합니다.',
      );
    }
    if ((dirStat.mode & 0o700) !== 0o700 && createIfMissing) {
      throw new KisIpcUnavailableError(
        'ipc_dir_unwritable',
        'KIS IPC 디렉터리에 읽기·쓰기·실행 권한(0700)이 없습니다.',
      );
    }
    return true;
  }

  /**
   * SQLite DB 본체 및 `-wal`/`-shm` 사이드카를 **오직 `lstatSync`만으로** 검증한다.
   * (`fs.openSync`/`fs.closeSync`를 절대 호출하지 않으므로 기존 연결의 POSIX `fcntl` 잠금이 보존된다.)
   */
  private validateSqliteFilesLstatOnly(): void {
    const uid = currentUid();
    const candidates = [
      { path: this.dbPath, label: 'db' },
      { path: `${this.dbPath}-wal`, label: 'wal' },
      { path: `${this.dbPath}-shm`, label: 'shm' },
    ] as const;

    for (const item of candidates) {
      let st;
      try {
        st = lstatSync(item.path);
      } catch (err) {
        if (isErrno(err, 'ENOENT')) continue;
        throw new KisIpcUnavailableError(
          `sqlite_${item.label}_stat_failed`,
          'KIS IPC SQLite 파일 상태를 확인할 수 없습니다.',
        );
      }
      if (st.isSymbolicLink()) {
        throw new KisIpcSecurityError(
          `sqlite_${item.label}_symlink`,
          'KIS IPC SQLite 경로 또는 사이드카에 심볼릭 링크를 허용하지 않습니다.',
        );
      }
      if (!st.isFile()) {
        throw new KisIpcSecurityError(
          `sqlite_${item.label}_not_regular`,
          'KIS IPC SQLite 경로가 일반 파일이 아닙니다.',
        );
      }
      if (uid !== null && st.uid !== uid) {
        throw new KisIpcSecurityError(
          `sqlite_${item.label}_uid_mismatch`,
          'KIS IPC SQLite 파일 소유자(UID)가 현재 프로세스와 일치하지 않습니다.',
        );
      }
      if ((st.mode & 0o077) !== 0) {
        throw new KisIpcSecurityError(
          `sqlite_${item.label}_over_permissive`,
          'KIS IPC SQLite 파일 권한이 0600을 초과하여 접근을 거부합니다.',
        );
      }
    }
  }

  private enforceOwnSqliteFileModes(): void {
    const uid = currentUid();
    for (const p of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        const st = lstatSync(p);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        if (uid !== null && st.uid !== uid) continue;
        if ((st.mode & 0o777) !== 0o600) {
          chmodSync(p, 0o600);
        }
      } catch {
        // 부재 파일 무시
      }
    }
  }

  private closeDbInternal(): void {
    if (!this.db) return;
    const handle = this.db;
    this.db = null;
    this.schemaInitialized = false;
    try {
      handle.close();
    } catch {
      /* ignore close error */
    }
  }

  /**
   * 쓰기 잠금 없이 현재 스키마가 필요한 모든 테이블·인덱스 및 전 기본·마이그레이션 컬럼의
   * `(name, type, notnull, pk, default)` 규격을 갖췄는지 단일 정의표로 빠르게 검사한다(`R6`, `R7`).
   * - 단 1개 기본/마이그레이션 컬럼이라도 변조되어 있거나 기본 컬럼이 누락되면 즉시 fail-closed(`sqlite_schema_mismatch`)한다.
   */
  private checkSchemaReadyFast(conn: DatabaseSync): {
    ready: boolean;
    hadLegacyTables: boolean;
  } {
    const objects = conn
      .prepare(
        `SELECT type, name
           FROM main.sqlite_master
          WHERE (type = 'table' AND name IN ('kis_ipc_token_locks', 'kis_ipc_pacing', 'kis_ipc_waiters', 'kis_ipc_client_markers'))
             OR (type = 'index' AND name = 'idx_kis_ipc_waiters_ns')`,
      )
      .all() as Array<{ type?: unknown; name?: unknown }>;

    const tableSet = new Set<string>();
    let hasWaitersIndex = false;
    for (const obj of objects) {
      if (obj.type === 'table' && typeof obj.name === 'string') {
        tableSet.add(obj.name);
      } else if (obj.type === 'index' && obj.name === 'idx_kis_ipc_waiters_ns') {
        hasWaitersIndex = true;
      }
    }

    const hadLegacyTables = tableSet.size > 0;
    let missingMigrationColumn = false;

    // 이미 존재하는 모든 IPC 테이블은 (일부 테이블·마이그레이션 컬럼이 아직 없더라도) 즉시 전 컬럼 규격을 검증해 변조를 차단한다!
    for (const tableName of REQUIRED_IPC_TABLES) {
      if (!tableSet.has(tableName)) {
        continue;
      }
      const specs = IPC_TABLE_SCHEMA_SPECS[tableName];
      const cols = conn
        .prepare(`PRAGMA main.table_info(${tableName})`)
        .all() as SqliteTableInfoRow[];
      assertNoUnexpectedPrimaryKeyColumns(tableName, cols, specs);
      const colMap = new Map<string, SqliteTableInfoRow>();
      for (const col of cols) {
        if (typeof col.name === 'string') {
          colMap.set(col.name, col);
        }
      }
      for (const spec of specs) {
        const found = colMap.get(spec.name);
        if (!found) {
          if (spec.migrationDdl !== undefined) {
            missingMigrationColumn = true;
            continue;
          }
          throw new KisIpcUnavailableError(
            'sqlite_schema_mismatch',
            `KIS IPC SQLite 필수 기본 컬럼(${tableName}.${spec.name})이 누락되었습니다.`,
          );
        }
        assertColumnMatchesSpec(tableName, found, spec);
      }
    }

    if (tableSet.size < REQUIRED_IPC_TABLES.length || !hasWaitersIndex || missingMigrationColumn) {
      return { ready: false, hadLegacyTables };
    }

    return { ready: true, hadLegacyTables };
  }

  /**
   * `BEGIN IMMEDIATE` 배타 잠금 내부에서 `PRAGMA main.table_info`를 재조회(double-check)하여
   * 전 IPC 테이블의 모든 기본·마이그레이션 컬럼 `(name, type, notnull, pk, default)`을 검증하고,
   * 누락된 마이그레이션 컬럼만 `ALTER TABLE main.<table> ADD COLUMN` 실행 후 동일 헬퍼로 재검증한다(`R6`, `R7`).
   */
  private validateAndMigrateTableInTx(conn: DatabaseSync, tableName: IpcTableName): void {
    const specs = IPC_TABLE_SCHEMA_SPECS[tableName];
    const cols = conn
      .prepare(`PRAGMA main.table_info(${tableName})`)
      .all() as SqliteTableInfoRow[];
    assertNoUnexpectedPrimaryKeyColumns(tableName, cols, specs);
    const colMap = new Map<string, SqliteTableInfoRow>();
    for (const col of cols) {
      if (typeof col.name === 'string') {
        colMap.set(col.name, col);
      }
    }

    for (const spec of specs) {
      const existing = colMap.get(spec.name);
      if (existing) {
        assertColumnMatchesSpec(tableName, existing, spec);
        continue;
      }
      if (!spec.migrationDdl) {
        throw new KisIpcUnavailableError(
          'sqlite_schema_mismatch',
          `KIS IPC SQLite 필수 기본 컬럼(${tableName}.${spec.name})이 누락되었습니다.`,
        );
      }

      try {
        conn.exec(`ALTER TABLE main.${tableName} ADD COLUMN ${spec.migrationDdl};`);
      } catch (alterErr) {
        const msg =
          typeof alterErr === 'object' && alterErr !== null && 'message' in alterErr
            ? String((alterErr as { message?: unknown }).message ?? '')
            : '';
        if (!/duplicate column name/i.test(msg)) {
          throw alterErr;
        }
      }

      const rechecked = conn
        .prepare(`PRAGMA main.table_info(${tableName})`)
        .all() as SqliteTableInfoRow[];
      assertNoUnexpectedPrimaryKeyColumns(tableName, rechecked, specs);
      const verified = rechecked.find((c) => c.name === spec.name);
      assertColumnMatchesSpec(tableName, verified, spec);
    }
  }

  private ensureDbSync(): DatabaseSync {
    this.assertNotClosed();
    this.validateAndEnsureIpcDir(true);
    this.validateSqliteFilesLstatOnly();

    let dbExistedBefore = true;
    try {
      lstatSync(this.dbPath);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) dbExistedBefore = false;
    }

    if (!dbExistedBefore && this.db) {
      this.closeDbInternal();
    }

    if (!this.db) {
      let opened: DatabaseSync | null = null;
      try {
        opened = withRestrictedUmask(() => {
          const conn = new DatabaseSync(this.dbPath);
          conn.exec('PRAGMA busy_timeout = 0;');
          return conn;
        });
        this.db = opened;
      } catch (err) {
        if (opened) {
          if (isSqliteBusyError(err)) {
            this.db = opened;
            throw err;
          }
          try {
            opened.close();
          } catch {
            /* ignore */
          }
        }
        if (err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError) {
          throw err;
        }
        if (isSqliteBusyError(err)) {
          throw err;
        }
        if (isSqliteCorruptOrIoError(err)) {
          throw new KisIpcUnavailableError(
            'sqlite_corrupt_or_io',
            'KIS IPC SQLite 상태 DB가 손상되었거나 입출력에 실패했습니다.',
          );
        }
        throw new KisIpcUnavailableError(
          'sqlite_open_failed',
          'KIS IPC SQLite 상태 DB를 초기화하지 못했습니다.',
        );
      }
    }

    const conn = this.db;
    if (!this.schemaInitialized) {
      try {
        conn.exec('PRAGMA busy_timeout = 0;');
        const fastCheck = this.checkSchemaReadyFast(conn);
        if (fastCheck.ready) {
          conn.exec('PRAGMA synchronous = NORMAL;');
          this.validateSqliteFilesLstatOnly();
          this.schemaInitialized = true;
          return conn;
        }

        withRestrictedUmask(() => {
          if (!fastCheck.hadLegacyTables) {
            conn.exec('PRAGMA journal_mode = WAL;');
          }
          conn.exec('PRAGMA synchronous = NORMAL;');
          conn.exec('BEGIN IMMEDIATE');
          try {
            conn.exec(`
              CREATE TABLE IF NOT EXISTS main.kis_ipc_token_locks (
                namespace TEXT PRIMARY KEY,
                owner_id TEXT,
                pid INTEGER,
                process_start_time TEXT,
                boot_id TEXT,
                lease_expires_mono_ms INTEGER NOT NULL DEFAULT 0,
                lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
                last_issue_attempt_at_ms INTEGER NOT NULL DEFAULT 0,
                cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
                token_seq INTEGER NOT NULL DEFAULT 0,
                published_token_version INTEGER NOT NULL DEFAULT 0,
                published_token_id TEXT,
                published_token_hash TEXT,
                token_hash TEXT,
                token_version INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL DEFAULT 0
              );
              CREATE TABLE IF NOT EXISTS main.kis_ipc_pacing (
                namespace TEXT PRIMARY KEY,
                next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
                high_prio_next_slot_at_ms INTEGER NOT NULL DEFAULT 0,
                p0_p1_reserved_until_ms INTEGER NOT NULL DEFAULT 0,
                high_priority_waiters INTEGER NOT NULL DEFAULT 0,
                p2_p3_pending_count INTEGER NOT NULL DEFAULT 0,
                cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
                cooldown_ms INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL DEFAULT 0
              );
              CREATE TABLE IF NOT EXISTS main.kis_ipc_waiters (
                waiter_id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL,
                owner_id TEXT NOT NULL DEFAULT '',
                priority_class TEXT NOT NULL,
                state TEXT NOT NULL,
                pid INTEGER NOT NULL,
                process_start_time TEXT,
                created_at_ms INTEGER NOT NULL,
                expires_at_ms INTEGER NOT NULL
              );
              CREATE INDEX IF NOT EXISTS main.idx_kis_ipc_waiters_ns
                ON kis_ipc_waiters (namespace, priority_class, state);
              CREATE TABLE IF NOT EXISTS main.kis_ipc_client_markers (
                namespace TEXT NOT NULL,
                client_id TEXT NOT NULL,
                priority TEXT NOT NULL,
                pid INTEGER NOT NULL,
                process_start_time TEXT,
                expires_mono_ms INTEGER NOT NULL DEFAULT 0,
                expires_at_ms INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (namespace, client_id)
              );
            `);

            for (const tableName of REQUIRED_IPC_TABLES) {
              this.validateAndMigrateTableInTx(conn, tableName);
            }

            conn.exec('COMMIT');
          } catch (ddlErr) {
            try {
              if (conn.isTransaction) {
                conn.exec('ROLLBACK');
              }
            } catch {
              /* ignore rollback failure */
            }
            throw ddlErr;
          }
        });

        if (!dbExistedBefore) {
          this.enforceOwnSqliteFileModes();
        }
        this.validateSqliteFilesLstatOnly();
        this.schemaInitialized = true;
      } catch (err) {
        if (err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError) {
          throw err;
        }
        // 중요: SQLITE_BUSY / SQLITE_LOCKED / SQLITE_SCHEMA 발생 시 동일 프로세스 타 연결의 POSIX fcntl 잠금을 보존하기 위해
        // 열린 DatabaseSync 핸들(this.db)을 절대 close()하지 않고 비동기 제한 재시도로 넘긴다(R6).
        if (isSqliteBusyError(err)) {
          throw err;
        }
        if (isSqliteCorruptOrIoError(err)) {
          this.closeDbInternal();
          throw new KisIpcUnavailableError(
            'sqlite_corrupt_or_io',
            'KIS IPC SQLite 상태 DB가 손상되었거나 입출력에 실패했습니다.',
          );
        }
        throw new KisIpcUnavailableError(
          'sqlite_open_failed',
          'KIS IPC SQLite 상태 DB 스키마를 초기화하지 못했습니다.',
        );
      }
    }

    return conn;
  }

  /**
   * `PRAGMA busy_timeout = 0` + 비동기 제한 지터 백오프로 `BEGIN IMMEDIATE` 트랜잭션을 실행한다.
   * - 동기 대기를 수행하지 않으므로 메인 이벤트 루프를 블로킹하지 않는다.
   * - `COMMIT` 자체가 실패(예: `DELETE` 모드 읽기 잠금 경합 등)하면 `rollbackCleanups`를 즉시 실행하고,
   *   `COMMIT`이 성공한 직후에만 `postCommitHooks`를 실행한다(`R3-M1`).
   */
  private async runImmediateTxAsync<T>(
    fn: (
      db: DatabaseSync,
      hooks: {
        onRollback: (cb: () => void) => void;
        onAfterCommit: (cb: () => void) => void;
      },
    ) => T,
    options?: { signal?: AbortSignal; maxWaitMs?: number },
  ): Promise<T> {
    this.assertNotClosed();
    options?.signal?.throwIfAborted();
    const budgetMs = Math.max(10, Math.floor(options?.maxWaitMs ?? this.busyRetryBudgetMs));
    const deadlineMono = this.monotonicNow() + budgetMs;

    for (let attempt = 0; ; attempt += 1) {
      this.assertNotClosed();
      options?.signal?.throwIfAborted();

      const rollbackCleanups: Array<() => void> = [];
      const postCommitHooks: Array<() => void> = [];

      try {
        const db = this.ensureDbSync();
        db.exec('PRAGMA busy_timeout = 0;');
        db.exec('BEGIN IMMEDIATE');
        let out: T;
        try {
          out = fn(db, {
            onRollback: (cb) => rollbackCleanups.push(cb),
            onAfterCommit: (cb) => postCommitHooks.push(cb),
          });
          db.exec('COMMIT');
        } catch (txErr) {
          try {
            if (db.isTransaction) {
              db.exec('ROLLBACK');
            }
          } catch {
            /* ignore rollback failure */
          }
          for (const rb of rollbackCleanups) {
            try {
              rb();
            } catch {
              /* ignore */
            }
          }
          throw txErr;
        }
        for (const afterCb of postCommitHooks) {
          try {
            afterCb();
          } catch {
            /* ignore post-commit cleanup error */
          }
        }
        return out;
      } catch (err) {
        if (
          err instanceof KisIpcSecurityError ||
          err instanceof KisIpcTokenCooldownError ||
          err instanceof KisIpcLockHeldTimeoutError ||
          err instanceof KisIpcLowPriorityRejectedError ||
          err instanceof KisIpcSlotWaitTimeoutError
        ) {
          if (err instanceof KisIpcSecurityError) {
            this.emitWarningOnce(err.reasonCode, err.message);
          }
          throw err;
        }
        if (err instanceof KisIpcUnavailableError) {
          if (err.reasonCode !== 'ipc_closed') {
            this.emitWarningOnce(err.reasonCode, err.message);
          }
          throw err;
        }
        if (isSqliteBusyError(err)) {
          const remainingMs = deadlineMono - this.monotonicNow();
          if (remainingMs <= 0) {
            const busyErr = new KisIpcUnavailableError(
              'sqlite_busy_timeout',
              'KIS IPC SQLite 배타 잠금 대기 상한을 초과했습니다.',
            );
            this.emitWarningOnce(busyErr.reasonCode, busyErr.message);
            throw busyErr;
          }
          const sleepMs = this.computeJitterDelayMs(attempt, remainingMs, 2, 20);
          await this.sleepWithAbort(sleepMs, options?.signal);
          continue;
        }
        if (isSqliteCorruptOrIoError(err)) {
          this.closeDbInternal();
          const corruptErr = new KisIpcUnavailableError(
            'sqlite_corrupt',
            'KIS IPC SQLite DB 손상 또는 쓰기 불가 상태가 감지되었습니다.',
          );
          this.emitWarningOnce(corruptErr.reasonCode, corruptErr.message);
          throw corruptErr;
        }
        const genericErr = new KisIpcUnavailableError(
          'sqlite_unexpected_error',
          'KIS IPC SQLite 트랜잭션 처리에 실패했습니다.',
        );
        this.emitWarningOnce(genericErr.reasonCode, genericErr.message);
        throw genericErr;
      }
    }
  }

  private readCommittedTokenPointer(inTxDb?: DatabaseSync):
    | { status: 'ready'; version: number; publishId: string; tokenHash: string }
    | { status: 'none' }
    | { status: 'invalid'; reason: string } {
    try {
      if (!inTxDb) {
        try {
          lstatSync(this.dbPath);
        } catch (err) {
          if (isErrno(err, 'ENOENT')) {
            return { status: 'none' };
          }
          throw err;
        }
      }
      const db = inTxDb ?? this.ensureDbSync();
      if (!inTxDb && !db.isTransaction) {
        db.exec('PRAGMA busy_timeout = 0;');
      }
      const row = db
        .prepare(
          `SELECT published_token_version AS ver,
                  published_token_id AS pub_id,
                  published_token_hash AS hash
             FROM kis_ipc_token_locks
            WHERE namespace = ?`,
        )
        .get(this.namespace) as { ver?: unknown; pub_id?: unknown; hash?: unknown } | undefined;
      if (!row) {
        return { status: 'none' };
      }
      const ver = Number(row.ver ?? 0);
      const pubId = typeof row.pub_id === 'string' ? row.pub_id : '';
      const hash = typeof row.hash === 'string' ? row.hash : '';
      if (!Number.isInteger(ver) || ver <= 0 || pubId.length === 0 || hash.length === 0) {
        return { status: 'none' };
      }
      if (!KIS_IPC_PUBLISH_ID_PATTERN.test(pubId) || !/^[0-9a-f]{64}$/.test(hash)) {
        this.emitWarningOnce(
          'token_pointer_invalid',
          '공유 토큰 메타데이터 publishId 또는 해시 형식 불일치로 인메모리 캐시로 폴백합니다.',
        );
        return { status: 'invalid', reason: 'token_pointer_invalid' };
      }
      this.lastKnownPublishedVersion = ver;
      this.lastKnownPublishedId = pubId;
      return { status: 'ready', version: ver, publishId: pubId, tokenHash: hash };
    } catch (err) {
      if (err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError) {
        this.emitWarningOnce(
          err.reasonCode,
          '공유 토큰 메타데이터 SQLite 검증 실패로 인메모리 캐시로 폴백합니다.',
        );
        return { status: 'invalid', reason: err.reasonCode };
      }
      if (isSqliteBusyError(err)) {
        return { status: 'none' };
      }
      if (isSqliteCorruptOrIoError(err)) {
        this.closeDbInternal();
        this.emitWarningOnce(
          'sqlite_corrupt',
          '공유 토큰 메타데이터 SQLite 손상 감지로 인메모리 캐시로 폴백합니다.',
        );
        return { status: 'invalid', reason: 'sqlite_corrupt' };
      }
      return { status: 'none' };
    }
  }

  /**
   * SQLite에 커밋된 `(published_token_version, published_token_hash)`에 대응하는 버전 파일(`token-<ns>-v<ver>.json`, `0600`)만 검증 후 읽어 반환한다(`R3-M1`).
   * - `published_token_version === 0`이거나 해시 불일치이면 미커밋·고아 파일을 절대 읽지 않는다.
   * - symlink, 비정규 파일, UID 불일치, `0600` 초과 권한, 크기 초과, 스키마 손상, 26시간 초과 과대 TTL 시
   *   원본 파일을 삭제하지 않고 안전 경고를 남긴 뒤 인메모리 폴백(`invalid`)으로 전환한다.
   */
  readSharedTokenCache(
    wallNowMs = this.safeWallNow(),
    inTxDb?: DatabaseSync,
  ): KisTokenCacheReadResult {
    if (this.closed) return { status: 'missing' };
    if (this.tokenCacheDisabledByViolation) {
      return { status: 'invalid', reason: 'token_cache_degraded' };
    }
    const safeWall =
      Number.isFinite(wallNowMs) && wallNowMs > 0 ? Math.floor(wallNowMs) : this.safeWallNow();

    try {
      const exists = this.validateAndEnsureIpcDir(false);
      if (!exists) return { status: 'missing' };
    } catch (err) {
      const reason =
        err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError
          ? err.reasonCode
          : 'ipc_dir_invalid';
      this.emitWarningOnce(reason, '공유 토큰 캐시 디렉터리 검증 실패로 인메모리 캐시로 폴백합니다.');
      return { status: 'invalid', reason };
    }

    const pointer = this.readCommittedTokenPointer(inTxDb);
    if (pointer.status === 'invalid') {
      return { status: 'invalid', reason: pointer.reason };
    }
    if (pointer.status === 'none') {
      return { status: 'missing' };
    }

    const versionedPath = this.tokenFilePathForPublish(pointer.version, pointer.publishId);
    const uid = currentUid();
    let st;
    try {
      st = lstatSync(versionedPath);
    } catch (err) {
      if (isErrno(err, 'ENOENT')) return { status: 'missing' };
      this.emitWarningOnce(
        'token_file_lstat_failed',
        '공유 토큰 캐시 파일 상태를 읽지 못해 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_lstat_failed' };
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_symlink_or_non_regular',
        '공유 토큰 캐시 경로의 심볼릭 링크 또는 비정규 파일을 거부하고 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_symlink_or_non_regular' };
    }
    if (uid !== null && st.uid !== uid) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_uid_mismatch',
        '공유 토큰 캐시 파일 소유자(UID) 불일치를 거부하고 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_uid_mismatch' };
    }
    if ((st.mode & 0o077) !== 0) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_over_permissive',
        '공유 토큰 캐시 파일 권한이 0600을 초과하여 거부하고 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_over_permissive' };
    }
    if (st.size <= 0 || st.size > MAX_KIS_IPC_TOKEN_FILE_BYTES) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_invalid_size',
        '공유 토큰 캐시 파일 크기가 허용 범위를 벗어나 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_invalid_size' };
    }

    let fd: number | null = null;
    let rawText = '';
    try {
      fd = openSync(versionedPath, fsConstants.O_RDONLY | O_NOFOLLOW_FLAG);
      const fst = fstatSync(fd);
      if (
        !fst.isFile() ||
        fst.ino !== st.ino ||
        (uid !== null && fst.uid !== uid) ||
        (fst.mode & 0o077) !== 0 ||
        fst.size <= 0 ||
        fst.size > MAX_KIS_IPC_TOKEN_FILE_BYTES
      ) {
        this.tokenCacheDisabledByViolation = true;
        this.emitWarningOnce(
          'token_file_fd_verification_failed',
          '공유 토큰 캐시 열린 디스크립터 검증 실패로 인메모리 캐시로 폴백합니다.',
        );
        return { status: 'invalid', reason: 'token_file_fd_verification_failed' };
      }
      const buf = Buffer.allocUnsafe(fst.size);
      let bytesRead = 0;
      while (bytesRead < fst.size) {
        const chunk = readSync(fd, buf, bytesRead, fst.size - bytesRead, bytesRead);
        if (chunk <= 0) break;
        bytesRead += chunk;
      }
      rawText = buf.subarray(0, bytesRead).toString('utf8');
    } catch {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_open_read_failed',
        '공유 토큰 캐시 파일 읽기에 실패하여 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_open_read_failed' };
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }

    let parsed: unknown;
    try {
      // V8 SyntaxError 원문에는 손상된 토큰 조각이 포함될 수 있으므로 예외 메시지를 절대 외부/로그로 전파하지 않는다.
      parsed = JSON.parse(rawText);
    } catch {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_corrupt_json',
        '공유 토큰 캐시 JSON 파싱 실패로 기존 파일을 유지한 채 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_corrupt_json' };
    }

    if (!isPlainObject(parsed)) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_schema_invalid',
        '공유 토큰 캐시 스키마가 객체 형식이 아니어서 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_schema_invalid' };
    }

    const { version, namespace, token, tokenHash, issuedAtMs, expiresAtMs } = parsed;
    if (
      (version !== undefined && version !== 1) ||
      namespace !== this.namespace ||
      !isValidTokenString(token) ||
      typeof tokenHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(tokenHash) ||
      tokenHash !== computeKisTokenHash(token) ||
      tokenHash !== pointer.tokenHash ||
      typeof issuedAtMs !== 'number' ||
      !Number.isFinite(issuedAtMs) ||
      issuedAtMs <= 0 ||
      typeof expiresAtMs !== 'number' ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= 0 ||
      expiresAtMs < issuedAtMs
    ) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_schema_invalid',
        '공유 토큰 캐시 필수 필드 또는 커밋 해시 정합성 검증 실패로 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_schema_invalid' };
    }

    // R2-m1: +10년 등 최대 허용 TTL(26시간)을 초과하는 비정상 expiresAtMs/issuedAtMs 토큰 파일은
    // 조용히 클램프해 재사용하지 않고 안전 경고 기록 후 비정상 캐시로 거부(원본 파일 보존 + 인메모리 폴백)한다.
    if (
      expiresAtMs - issuedAtMs > MAX_KIS_IPC_TOKEN_TTL_MS ||
      expiresAtMs > safeWall + MAX_KIS_IPC_TOKEN_TTL_MS + KIS_IPC_TOKEN_EXPIRY_SKEW_MS ||
      issuedAtMs > safeWall + KIS_IPC_TOKEN_EXPIRY_SKEW_MS
    ) {
      this.tokenCacheDisabledByViolation = true;
      this.emitWarningOnce(
        'token_file_excessive_ttl',
        '공유 토큰 캐시 유효기간(TTL)이 최대 허용 상한(26시간)을 초과하여 거부하고 인메모리 캐시로 폴백합니다.',
      );
      return { status: 'invalid', reason: 'token_file_excessive_ttl' };
    }

    const effectiveExpiresAtMs = expiresAtMs - KIS_IPC_TOKEN_EXPIRY_SKEW_MS;
    const maxRemainingAfterSkew = Math.max(
      0,
      MAX_KIS_IPC_TOKEN_TTL_MS - KIS_IPC_TOKEN_EXPIRY_SKEW_MS,
    );
    const remainingMs = Math.min(
      maxRemainingAfterSkew,
      Math.max(0, Math.floor(effectiveExpiresAtMs - safeWall)),
    );
    if (remainingMs <= 0) {
      return { status: 'expired', tokenHash };
    }

    return {
      status: 'hit',
      hit: {
        token,
        tokenHash,
        issuedAtMs,
        expiresAtMs,
        remainingMs,
        validUntilWallMs: safeWall + remainingMs,
      },
    };
  }

  /**
   * R4-M1 & R5-M1: 무효화된 단일 고유 게시 파일(`token-<ns>-v<invalidatedVersion>-<invalidatedPublishId>.json`) 1개만 안전 제거한다.
   * - 디렉터리 전체 순회 삭제(`keepVersion = 0`)를 원천 배제하여 무효화 직후 커밋된 후임 버전(`v2` 이상)을 절대 건드리지 않는다.
   */
  private unlinkSingleTokenPublishFileBestEffort(
    invalidatedVersion: number,
    invalidatedPublishId: string,
  ): void {
    if (
      !Number.isInteger(invalidatedVersion) ||
      invalidatedVersion <= 0 ||
      !KIS_IPC_PUBLISH_ID_PATTERN.test(invalidatedPublishId)
    ) {
      return;
    }
    const uid = currentUid();
    const targetPath = this.tokenFilePathForPublish(invalidatedVersion, invalidatedPublishId);
    try {
      const st = lstatSync(targetPath);
      if (
        !st.isSymbolicLink() &&
        st.isFile() &&
        (uid === null || st.uid === uid) &&
        (st.mode & 0o077) === 0
      ) {
        unlinkSync(targetPath);
      }
    } catch {
      /* ignore best-effort single version cleanup */
    }
  }

  /**
   * R4-M1 & R5-M1: 게시 완료된 `publishedVersion`보다 엄격히 작은 구 버전 파일(`0 < ver < publishedVersion`)만 정리한다.
   * - 동일 버전(`ver === publishedVersion`)의 타 `publishId` 파일 및 동시 후임(`ver > publishedVersion`)은 절대 삭제하지 않는다.
   */
  private cleanupOlderTokenVersionFilesBestEffort(publishedVersion: number): void {
    if (!Number.isInteger(publishedVersion) || publishedVersion <= 1) return;
    const uid = currentUid();
    const prefix = `token-${this.namespace}-v`;
    let entries: string[];
    try {
      entries = readdirSync(this.ipcDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
      const rest = name.slice(prefix.length, -'.json'.length);
      const match = /^(\d+)(?:-[0-9a-f]{16})?$/.exec(rest);
      if (!match) continue;
      const ver = Number(match[1]);
      if (!(Number.isInteger(ver) && ver > 0 && ver < publishedVersion)) continue;
      const fullPath = join(this.ipcDir, name);
      try {
        const st = lstatSync(fullPath);
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          (uid === null || st.uid === uid) &&
          (st.mode & 0o077) === 0
        ) {
          unlinkSync(fullPath);
        }
      } catch {
        /* ignore best-effort old version cleanup */
      }
    }
  }

  /**
   * 공유 토큰 캐시 고유 버전 파일(`token-<ns>-v<nextVer>-<publishId>.json`, `0600`)을 스테이징하고 SQLite 메타와 원자적으로 커밋한다(`R3-M1`, `R4-M1`, `R5-M1`).
   */
  writeSharedTokenCache(
    token: string,
    expiresInSeconds: number,
    issuedAtWallMs = this.safeWallNow(),
  ): boolean {
    if (this.closed || this.tokenCacheDisabledByViolation) {
      return false;
    }
    let staged: {
      version: number;
      publishId: string;
      path: string;
      rollbackUnlink: () => void;
    } | null = null;
    try {
      const db = this.ensureDbSync();
      db.exec('PRAGMA busy_timeout = 0;');
      db.exec('BEGIN IMMEDIATE');
      let nextVersion = 1;
      try {
        const nowWall = this.safeWallNow();
        const nowHostMono = this.safeHostMonoNow();
        const current = this.readAndNormalizeTokenLockRowInTx(db, nowWall, nowHostMono);
        nextVersion = Math.max(current?.tokenSeq ?? 0, current?.publishedVersion ?? 0) + 1;
        const tokenHash = computeKisTokenHash(token);

        staged = this.stageTokenVersionFile(
          nextVersion,
          token,
          expiresInSeconds,
          issuedAtWallMs,
          true,
        );
        if (!staged) {
          db.exec('ROLLBACK');
          return false;
        }

        db.prepare(
          `INSERT INTO kis_ipc_token_locks
             (namespace, owner_id, pid, process_start_time, boot_id, lease_expires_mono_ms, lease_expires_at_ms,
              last_issue_attempt_at_ms, cooldown_until_ms, token_seq, published_token_version, published_token_id,
              published_token_hash, token_hash, token_version, updated_at_ms)
           VALUES (?, NULL, NULL, NULL, NULL, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(namespace) DO UPDATE SET
             token_seq = MAX(kis_ipc_token_locks.token_seq, excluded.token_seq),
             published_token_version = excluded.published_token_version,
             published_token_id = excluded.published_token_id,
             published_token_hash = excluded.published_token_hash,
             token_hash = excluded.token_hash,
             token_version = excluded.token_version,
             updated_at_ms = excluded.updated_at_ms`,
        ).run(
          this.namespace,
          nextVersion,
          nextVersion,
          staged.publishId,
          tokenHash,
          tokenHash,
          nextVersion,
          nowWall,
        );
        db.exec('COMMIT');
      } catch (txErr) {
        try {
          if (db.isTransaction) db.exec('ROLLBACK');
        } catch {
          /* ignore */
        }
        staged?.rollbackUnlink();
        throw txErr;
      }
      this.lastKnownPublishedVersion = nextVersion;
      this.lastKnownPublishedId = staged.publishId;
      this.onBeforePostCommitCleanup?.({
        kind: 'publish',
        version: nextVersion,
        publishId: staged.publishId,
      });
      this.cleanupOlderTokenVersionFilesBestEffort(nextVersion);
      return true;
    } catch {
      return false;
    }
  }

  private stageTokenVersionFile(
    targetVersion: number,
    token: string,
    expiresInSeconds: number,
    issuedAtWallMs: number,
    throwOnWriteFailure: boolean,
  ): { version: number; publishId: string; path: string; rollbackUnlink: () => void } | null {
    if (this.closed || this.tokenCacheDisabledByViolation) {
      return null;
    }
    if (!isValidTokenString(token) || !Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) {
      if (throwOnWriteFailure) {
        throw new KisIpcUnavailableError(
          'token_file_invalid_input',
          '공유 토큰 캐시 입력값이 유효하지 않습니다.',
        );
      }
      return null;
    }

    try {
      this.validateAndEnsureIpcDir(true);
    } catch (err) {
      const reason =
        err instanceof KisIpcSecurityError || err instanceof KisIpcUnavailableError
          ? err.reasonCode
          : 'ipc_dir_invalid';
      this.emitWarningOnce(
        reason,
        '공유 토큰 캐시 디렉터리 검증 실패로 토큰 파일 저장을 건너뛰고 인메모리 캐시를 사용합니다.',
      );
      if (throwOnWriteFailure) throw err;
      return null;
    }

    const publishId = generateKisTokenPublishId();
    const targetPath = this.tokenFilePathForPublish(targetVersion, publishId);
    const uid = currentUid();
    try {
      const existing = lstatSync(targetPath);
      if (
        existing.isSymbolicLink() ||
        !existing.isFile() ||
        (uid !== null && existing.uid !== uid) ||
        (existing.mode & 0o077) !== 0
      ) {
        this.tokenCacheDisabledByViolation = true;
        this.emitWarningOnce(
          'token_file_target_unsafe',
          '대상 공유 토큰 버전 경로의 보안 속성 위반으로 쓰기를 거부하고 인메모리 캐시로 폴백합니다.',
        );
        return null;
      }
    } catch (err) {
      if (!isErrno(err, 'ENOENT')) {
        this.emitWarningOnce(
          'token_file_target_stat_failed',
          '대상 공유 토큰 버전 파일 확인 실패로 인메모리 캐시로 폴백합니다.',
        );
        if (throwOnWriteFailure) {
          throw new KisIpcUnavailableError(
            'token_file_target_stat_failed',
            '대상 공유 토큰 버전 파일 상태를 확인할 수 없습니다.',
          );
        }
        return null;
      }
    }

    const rawTtlMs = Math.min(
      MAX_KIS_IPC_TOKEN_TTL_MS,
      Math.max(1, Math.floor(expiresInSeconds * 1_000)),
    );
    const safeIssuedAt =
      Number.isFinite(issuedAtWallMs) && issuedAtWallMs > 0
        ? Math.floor(issuedAtWallMs)
        : this.safeWallNow();
    const record: KisSharedTokenFileRecord = {
      version: 1,
      namespace: this.namespace,
      token,
      tokenHash: computeKisTokenHash(token),
      issuedAtMs: safeIssuedAt,
      expiresAtMs: safeIssuedAt + rawTtlMs,
    };
    const payload = Buffer.from(JSON.stringify(record), 'utf8');
    if (payload.byteLength > MAX_KIS_IPC_TOKEN_FILE_BYTES) {
      if (throwOnWriteFailure) {
        throw new KisIpcUnavailableError(
          'token_file_oversize',
          '공유 토큰 캐시 직렬화 크기가 상한을 초과했습니다.',
        );
      }
      return null;
    }

    const tmpPath = join(
      this.ipcDir,
      `.token-${this.namespace}-v${targetVersion}-${publishId}.${this.pid}.${randomUUID()}.tmp`,
    );
    const openFlags =
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW_FLAG;

    let fd: number | null = null;
    try {
      fd = withRestrictedUmask(() => openSync(tmpPath, openFlags, 0o600));
      let offset = 0;
      while (offset < payload.byteLength) {
        offset += writeSync(fd, payload, offset, payload.byteLength - offset);
      }
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, targetPath);
    } catch {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      this.emitWarningOnce(
        'token_file_atomic_write_failed',
        '공유 토큰 버전 파일 원자적 저장에 실패하여 인메모리 캐시를 유지합니다.',
      );
      if (throwOnWriteFailure) {
        throw new KisIpcUnavailableError(
          'token_file_atomic_write_failed',
          '공유 토큰 버전 파일 준비에 실패했습니다.',
        );
      }
      return null;
    }

    let unlinked = false;
    const rollbackUnlink = () => {
      if (unlinked) return;
      unlinked = true;
      // R5-M1: 각 게시 시도마다 암호학적 고유 publishId(token-<ns>-v<targetVersion>-<publishId>.json)를 사용하므로
      // 마지막 포인터 확인 직후·unlink 직전에 자식 프로세스가 동일 번호(v5)를 커밋하더라도
      // 자식의 v5-<childPublishId> 경로와 물리적으로 겹치지 않아 후임 파일이 절대 삭제되지 않는다.
      const recheckCommitted = this.readCommittedTokenPointer();
      if (
        recheckCommitted.status === 'ready' &&
        recheckCommitted.version === targetVersion &&
        recheckCommitted.publishId === publishId
      ) {
        return;
      }
      this.onBeforeRollbackUnlink?.({
        version: targetVersion,
        publishId,
        path: targetPath,
      });
      try {
        const st = lstatSync(targetPath);
        if (
          !st.isSymbolicLink() &&
          st.isFile() &&
          (uid === null || st.uid !== undefined) &&
          (uid === null || st.uid === uid) &&
          (st.mode & 0o077) === 0
        ) {
          unlinkSync(targetPath);
        }
      } catch {
        /* ignore best-effort rollback unlink of own publishId file */
      }
    };

    return { version: targetVersion, publishId, path: targetPath, rollbackUnlink };
  }

  /**
   * 업스트림 `401`/`EGW00123` 수신 시 SQLite `BEGIN IMMEDIATE` 배타 구간 내에서
   * 현재 커밋된 `published_token_hash === failedTokenHash`일 때만 안전하게 무효화한다(CAS, `R3-M1`, `R4-M1`, `R5-M1`).
   * - 타 프로세스가 이미 새 토큰(`T2`)을 커밋했다면 절대 지우지 않고 `replacement`로 반환한다.
   * - 무효화 시 `token_seq`는 단조 증가 상태를 보존하여 다음 게시는 항상 `invalidatedVersion + 1` 이상을 사용하며,
   *   `COMMIT` 성공 후에는 오직 자신이 폐기한 `(invalidatedVersion, invalidatedPublishId)` 단일 파일 1개만 삭제한다.
   */
  async invalidateSharedTokenIfMatch(
    failedToken: string,
    signal?: AbortSignal,
  ): Promise<{ invalidated: boolean; replacement?: KisValidSharedTokenHit }> {
    if (this.closed || !isValidTokenString(failedToken) || this.tokenCacheDisabledByViolation) {
      return { invalidated: false };
    }
    const failedHash = computeKisTokenHash(failedToken);

    try {
      return await this.runImmediateTxAsync(
        (db, hooks) => {
          const nowWall = this.safeWallNow();
          const pointer = this.readCommittedTokenPointer(db);
          if (pointer.status !== 'ready') {
            return { invalidated: false };
          }
          const current = this.readSharedTokenCache(nowWall, db);
          if (current.status === 'hit') {
            if (current.hit.tokenHash !== failedHash) {
              return { invalidated: false, replacement: current.hit };
            }
          } else if (current.status === 'expired') {
            if (current.tokenHash !== failedHash) {
              return { invalidated: false };
            }
          } else {
            return { invalidated: false };
          }

          const invalidatedVersion = pointer.version;
          const invalidatedPublishId = pointer.publishId;
          const upd = db
            .prepare(
              `UPDATE kis_ipc_token_locks
                  SET token_seq = MAX(token_seq, published_token_version, token_version, ?),
                      published_token_version = 0,
                      published_token_id = NULL,
                      published_token_hash = NULL,
                      token_version = 0,
                      token_hash = NULL,
                      updated_at_ms = ?
                WHERE namespace = ?
                  AND published_token_version = ?
                  AND published_token_id = ?
                  AND published_token_hash = ?`,
            )
            .run(
              invalidatedVersion,
              nowWall,
              this.namespace,
              invalidatedVersion,
              invalidatedPublishId,
              failedHash,
            );
          if (upd.changes > 0) {
            hooks.onAfterCommit(() => {
              this.onBeforePostCommitCleanup?.({
                kind: 'invalidate',
                version: invalidatedVersion,
                publishId: invalidatedPublishId,
              });
              this.unlinkSingleTokenPublishFileBestEffort(
                invalidatedVersion,
                invalidatedPublishId,
              );
            });
            return { invalidated: true };
          }
          return { invalidated: false };
        },
        { signal },
      );
    } catch {
      // IPC 잠금/DB 장애 시 기존 공유 파일을 무단 삭제하지 않고 로컬 상태만 무효화하도록 안전 반환
      return { invalidated: false };
    }
  }

  private clampFutureField(
    raw: unknown,
    nowWall: number,
    maxFutureHorizonMs: number,
  ): { value: number; dirty: boolean } {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return { value: 0, dirty: raw !== 0 };
    }
    const floored = Math.floor(raw);
    const maxAllowed = nowWall + Math.max(0, Math.floor(maxFutureHorizonMs));
    if (floored > maxAllowed) {
      return { value: maxAllowed, dirty: true };
    }
    return { value: floored, dirty: floored !== raw };
  }

  private clampPastOrNowField(
    raw: unknown,
    nowWall: number,
  ): { value: number; dirty: boolean } {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return { value: 0, dirty: raw !== 0 };
    }
    const floored = Math.floor(raw);
    if (floored > nowWall) {
      return { value: nowWall, dirty: true };
    }
    return { value: floored, dirty: floored !== raw };
  }

  private readAndNormalizeTokenLockRowInTx(
    db: DatabaseSync,
    nowWall: number,
    nowHostMono = this.safeHostMonoNow(),
  ): {
    ownerId: string | null;
    ownerPid: number;
    ownerStart: string | null;
    bootId: string | null;
    leaseExpiresMonoMs: number;
    leaseExpiresAtMs: number;
    lastIssueAttemptAtMs: number;
    cooldownUntilMs: number;
    tokenSeq: number;
    publishedVersion: number;
    publishedId: string | null;
    publishedHash: string | null;
  } | null {
    const row = db
      .prepare(
        `SELECT owner_id, pid, process_start_time, boot_id, lease_expires_mono_ms, lease_expires_at_ms,
                last_issue_attempt_at_ms, cooldown_until_ms, token_seq,
                published_token_version, published_token_id, published_token_hash, token_hash, token_version, updated_at_ms
           FROM kis_ipc_token_locks
          WHERE namespace = ?`,
      )
      .get(this.namespace) as Record<string, unknown> | undefined;
    if (!row) return null;

    const ownerId =
      typeof row.owner_id === 'string' && row.owner_id.length > 0 ? row.owner_id : null;
    const rawPid = Number(row.pid ?? 0);
    const ownerPid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : 0;
    const ownerStart =
      typeof row.process_start_time === 'string' && row.process_start_time.length > 0
        ? row.process_start_time
        : null;
    const bootId =
      typeof row.boot_id === 'string' && row.boot_id.length > 0 ? row.boot_id : null;
    const sameBoot = bootId !== null && bootId === this.bootId;

    // R3-M2, R4-M2 & R5-m1: 동일 boot_id에서는 호스트 단조 시각(lease_expires_mono_ms) 기준으로만 임대 만료를 판정하며,
    // 오염 보정 상한은 항상 전역 정책 최대 임대 상한(POLICY_MAX_TOKEN_LOCK_LEASE_MS = 150,000ms)으로 일관 고정한다.
    const leaseMonoClamped = sameBoot
      ? this.clampFutureField(row.lease_expires_mono_ms, nowHostMono, POLICY_MAX_TOKEN_LOCK_LEASE_MS)
      : { value: 0, dirty: row.lease_expires_mono_ms !== 0 };
    const leaseWallClamped = this.clampFutureField(
      row.lease_expires_at_ms,
      nowWall,
      POLICY_MAX_TOKEN_LOCK_LEASE_MS,
    );
    const attemptClamped = this.clampPastOrNowField(row.last_issue_attempt_at_ms, nowWall);
    const cooldownClamped = this.clampFutureField(
      row.cooldown_until_ms,
      nowWall,
      KIS_IPC_TOKEN_COOLDOWN_MS,
    );
    const updatedClamped = this.clampPastOrNowField(row.updated_at_ms, nowWall);

    const rawPubVer = Number(row.published_token_version ?? row.token_version ?? 0);
    const publishedVersion =
      Number.isFinite(rawPubVer) && rawPubVer >= 0 ? Math.floor(rawPubVer) : 0;
    const rawSeq = Number(row.token_seq ?? 0);
    const tokenSeq = Math.max(
      publishedVersion,
      Number.isFinite(rawSeq) && rawSeq >= 0 ? Math.floor(rawSeq) : 0,
    );
    const rawPubId =
      typeof row.published_token_id === 'string' &&
      KIS_IPC_PUBLISH_ID_PATTERN.test(row.published_token_id)
        ? row.published_token_id
        : null;
    const rawHash = row.published_token_hash ?? row.token_hash;
    const validHash =
      publishedVersion > 0 && typeof rawHash === 'string' && /^[0-9a-f]{64}$/.test(rawHash)
        ? rawHash
        : null;
    const effectivePubVer = validHash && rawPubId ? publishedVersion : 0;
    const publishedId = effectivePubVer > 0 ? rawPubId : null;
    const publishedHash = effectivePubVer > 0 ? validHash : null;

    const needsRepair =
      leaseMonoClamped.dirty ||
      leaseWallClamped.dirty ||
      attemptClamped.dirty ||
      cooldownClamped.dirty ||
      updatedClamped.dirty ||
      tokenSeq !== row.token_seq ||
      effectivePubVer !== row.published_token_version ||
      effectivePubVer !== row.token_version ||
      publishedId !== (row.published_token_id ?? null) ||
      publishedHash !== (row.published_token_hash ?? null);

    if (needsRepair) {
      db.prepare(
        `UPDATE kis_ipc_token_locks
            SET lease_expires_mono_ms = ?,
                lease_expires_at_ms = ?,
                last_issue_attempt_at_ms = ?,
                cooldown_until_ms = ?,
                token_seq = ?,
                published_token_version = ?,
                published_token_id = ?,
                published_token_hash = ?,
                token_version = ?,
                token_hash = ?,
                updated_at_ms = ?
          WHERE namespace = ?`,
      ).run(
        leaseMonoClamped.value,
        leaseWallClamped.value,
        attemptClamped.value,
        cooldownClamped.value,
        tokenSeq,
        effectivePubVer,
        publishedId,
        publishedHash,
        effectivePubVer,
        publishedHash,
        nowWall,
        this.namespace,
      );
    }

    if (effectivePubVer > 0 && publishedId) {
      this.lastKnownPublishedVersion = effectivePubVer;
      this.lastKnownPublishedId = publishedId;
    }

    return {
      ownerId,
      ownerPid,
      ownerStart,
      bootId,
      leaseExpiresMonoMs: leaseMonoClamped.value,
      leaseExpiresAtMs: leaseWallClamped.value,
      lastIssueAttemptAtMs: attemptClamped.value,
      cooldownUntilMs: cooldownClamped.value,
      tokenSeq,
      publishedVersion: effectivePubVer,
      publishedId,
      publishedHash,
    };
  }

  private startTokenLockHeartbeat(maxLifetimeMs: number): () => void {
    const intervalMs = Math.max(20, Math.floor(this.tokenLockLeaseMs / 3));
    const hardDeadlineMono =
      this.monotonicNow() +
      Math.min(MAX_KIS_IPC_TOKEN_HEARTBEAT_LIFETIME_MS, Math.max(intervalMs * 2, maxLifetimeMs));
    let stopped = false;
    let currentTimer: ReturnType<typeof setTimeout> | null = null;

    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (currentTimer !== null) {
        clearTimeout(currentTimer);
        this.activeTimers.delete(currentTimer);
        currentTimer = null;
      }
      this.activeHeartbeatStoppers.delete(stop);
    };

    const scheduleNext = () => {
      if (stopped || this.closed || !this.holdingTokenLock) {
        stop();
        return;
      }
      if (this.monotonicNow() >= hardDeadlineMono) {
        stop();
        return;
      }
      // 주의: .unref()를 절대 사용하지 않고 activeTimers와 stop()으로 명시 해제한다.
      const timer = setTimeout(() => {
        this.activeTimers.delete(timer);
        if (currentTimer === timer) currentTimer = null;
        if (stopped || this.closed || !this.holdingTokenLock) {
          stop();
          return;
        }
        void this.runImmediateTxAsync(
          (db) => {
            if (stopped || this.closed || !this.holdingTokenLock) return;
            const nowWall = this.safeWallNow();
            const nowHostMono = this.safeHostMonoNow();
            this.readAndNormalizeTokenLockRowInTx(db, nowWall, nowHostMono);
            const res = db
              .prepare(
                `UPDATE kis_ipc_token_locks
                    SET lease_expires_mono_ms = ?,
                        lease_expires_at_ms = ?,
                        updated_at_ms = ?
                  WHERE namespace = ?
                    AND owner_id = ?
                    AND boot_id = ?
                    AND lease_expires_mono_ms > ?`,
              )
              .run(
                nowHostMono + this.tokenLockLeaseMs,
                nowWall + this.tokenLockLeaseMs,
                nowWall,
                this.namespace,
                this.instanceId,
                this.bootId,
                nowHostMono,
              );
            if (res.changes === 0) {
              stop();
            }
          },
          { maxWaitMs: Math.min(80, this.busyRetryBudgetMs) },
        )
          .catch(() => {
            /* ignore transient heartbeat contention */
          })
          .finally(() => {
            if (!stopped && !this.closed && this.holdingTokenLock) {
              scheduleNext();
            }
          });
      }, intervalMs);
      currentTimer = timer;
      this.activeTimers.add(timer);
    };

    this.activeHeartbeatStoppers.add(stop);
    scheduleNext();
    return stop;
  }

  private isLockOwnerAlive(pid: number, recordedStartTime: string | null): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    if (!this.isProcessAlive(pid)) return false;
    if (recordedStartTime !== null && recordedStartTime.length > 0) {
      const liveStart = this.getProcessStartTime(pid);
      if (liveStart !== null && liveStart !== recordedStartTime) {
        return false;
      }
    }
    return true;
  }

  /**
   * 프로세스 간 `/oauth2/tokenP` 배타 발급 권한을 획득한다.
   * - 락 획득 직전·직후 공유 토큰 캐시 버전 파일을 재확인(Double-check)하여 이미 커밋된 유효 토큰이 있으면 즉시 반환한다.
   * - 재부팅 전(`boot_id` 불일치), 호스트 단조 임대 만료(`lease_expires_mono_ms <= hostMonotonicNow`), 또는 사망/재사용된 PID가 보유한 락을 자동 회수한다(`R3-M2`).
   * - 타 생존 프로세스가 발급 중(`LOCK_HELD_ACTIVE`)이면 벽시계가 급전진(+1h)해도 중복 소유권을 내주지 않고 기한까지 대기하며,
   *   기한 만료 시 `KisIpcLockHeldTimeoutError`를 던져 `P0` 중복 발급을 원천 차단한다.
   */
  async acquireTokenIssueRight(options?: {
    signal?: AbortSignal;
    maxWaitMs?: number;
    maxIssueDurationMs?: number;
    shouldContinueWaiting?: () => boolean;
  }): Promise<KisTokenIssueRight> {
    this.assertNotClosed();
    options?.signal?.throwIfAborted();

    const preCheck = this.readSharedTokenCache(this.safeWallNow());
    if (preCheck.status === 'hit') {
      return { kind: 'cached', hit: preCheck.hit };
    }

    const effectiveWaitMs =
      typeof options?.maxWaitMs === 'number' && Number.isFinite(options.maxWaitMs)
        ? Math.max(20, Math.floor(options.maxWaitMs))
        : this.tokenLockWaitMs;
    const waitDeadlineMono = this.monotonicNow() + effectiveWaitMs;

    for (let pollAttempt = 0; ; pollAttempt += 1) {
      this.assertNotClosed();
      options?.signal?.throwIfAborted();
      if (options?.shouldContinueWaiting && !options.shouldContinueWaiting()) {
        throw new KisIpcUnavailableError('waiters_cancelled', '토큰 대기 호출자가 모두 취소되었습니다.');
      }

      const stepOutcome = await this.runImmediateTxAsync<
        | { state: 'cached'; hit: KisValidSharedTokenHit }
        | { state: 'acquired' }
        | { state: 'wait_peer'; leaseExpiresMonoMs: number }
        | { state: 'cooldown'; cooldownUntilMs: number }
      >(
        (db) => {
          const nowWall = this.safeWallNow();
          const nowHostMono = this.safeHostMonoNow();
          const insideCheck = this.readSharedTokenCache(nowWall, db);
          if (insideCheck.status === 'hit') {
            return { state: 'cached', hit: insideCheck.hit };
          }

          const row = this.readAndNormalizeTokenLockRowInTx(db, nowWall, nowHostMono);
          if (row) {
            const heldByLivePeer =
              row.ownerId !== null &&
              row.ownerId !== this.instanceId &&
              row.bootId === this.bootId &&
              row.leaseExpiresMonoMs > nowHostMono &&
              this.isLockOwnerAlive(row.ownerPid, row.ownerStart);

            if (heldByLivePeer) {
              return { state: 'wait_peer', leaseExpiresMonoMs: row.leaseExpiresMonoMs };
            }

            if (row.cooldownUntilMs > nowWall) {
              return { state: 'cooldown', cooldownUntilMs: row.cooldownUntilMs };
            }
          }

          const leaseUntilMono = nowHostMono + this.tokenLockLeaseMs;
          const leaseUntilWall = nowWall + this.tokenLockLeaseMs;
          db.prepare(
            `INSERT INTO kis_ipc_token_locks
               (namespace, owner_id, pid, process_start_time, boot_id, lease_expires_mono_ms, lease_expires_at_ms,
                last_issue_attempt_at_ms, cooldown_until_ms, token_seq, published_token_version, published_token_id,
                published_token_hash, token_hash, token_version, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL, NULL, NULL, 0, ?)
             ON CONFLICT(namespace) DO UPDATE SET
               owner_id = excluded.owner_id,
               pid = excluded.pid,
               process_start_time = excluded.process_start_time,
               boot_id = excluded.boot_id,
               lease_expires_mono_ms = excluded.lease_expires_mono_ms,
               lease_expires_at_ms = excluded.lease_expires_at_ms,
               updated_at_ms = excluded.updated_at_ms`,
          ).run(
            this.namespace,
            this.instanceId,
            this.pid,
            this.processStartTime,
            this.bootId,
            leaseUntilMono,
            leaseUntilWall,
            nowWall,
          );
          this.holdingTokenLock = true;
          return { state: 'acquired' };
        },
        { signal: options?.signal },
      );

      if (stepOutcome.state === 'cached') {
        return { kind: 'cached', hit: stepOutcome.hit };
      }

      if (stepOutcome.state === 'cooldown') {
        throw new KisIpcTokenCooldownError(stepOutcome.cooldownUntilMs);
      }

      if (stepOutcome.state === 'acquired') {
        // 락 획득 직후 2차 Double-check: 간발의 차로 직전 프로세스가 커밋한 토큰이 있는지 재확인
        const postLockCheck = this.readSharedTokenCache(this.safeWallNow());
        if (postLockCheck.status === 'hit') {
          await this.releaseTokenLockOnlyBestEffort();
          return { kind: 'cached', hit: postLockCheck.hit };
        }

        const maxHeartbeatMs =
          typeof options?.maxIssueDurationMs === 'number' && Number.isFinite(options.maxIssueDurationMs)
            ? Math.max(this.tokenLockLeaseMs * 2, Math.floor(options.maxIssueDurationMs) + 5_000)
            : Math.max(this.tokenLockLeaseMs * 2, 30_000);
        const stopHeartbeat = this.startTokenLockHeartbeat(maxHeartbeatMs);

        let settled = false;
        const dispose = () => {
          stopHeartbeat();
        };

        return {
          kind: 'acquired',
          dispose,
          completeSuccess: async (
            token: string,
            expiresInSeconds: number,
            attemptWallMs: number,
          ): Promise<{ publishedToSharedCache: boolean }> => {
            stopHeartbeat();
            if (settled || this.closed) {
              this.holdingTokenLock = false;
              return { publishedToSharedCache: false };
            }
            settled = true;
            try {
              const txResult = await this.runImmediateTxAsync((db, hooks) => {
                const nowWall = this.safeWallNow();
                const nowHostMono = this.safeHostMonoNow();
                const currentLock = this.readAndNormalizeTokenLockRowInTx(
                  db,
                  nowWall,
                  nowHostMono,
                );
                // R2-M1 & R3-M2: BEGIN IMMEDIATE 안에서 호스트 단조 임대(boot_id + lease_expires_mono_ms) 소유권 유효성을 먼저 확인!
                if (
                  !currentLock ||
                  currentLock.ownerId !== this.instanceId ||
                  currentLock.bootId !== this.bootId ||
                  currentLock.leaseExpiresMonoMs <= nowHostMono
                ) {
                  return { publishedToSharedCache: false };
                }

                const nextVersion =
                  Math.max(currentLock.tokenSeq, currentLock.publishedVersion) + 1;
                const safeAttemptWall = Math.min(
                  nowWall,
                  Number.isFinite(attemptWallMs) && attemptWallMs > 0
                    ? Math.floor(attemptWallMs)
                    : nowWall,
                );
                const cooldownUntil = Math.min(
                  nowWall + KIS_IPC_TOKEN_COOLDOWN_MS,
                  safeAttemptWall + KIS_IPC_TOKEN_COOLDOWN_MS,
                );
                const tokenHash = computeKisTokenHash(token);

                // R3-M1: 기존 v<current> 파일은 보존한 채 새 버전 파일 token-<ns>-v<nextVersion>.json을 0600 스테이징
                const stagedVerFile = this.stageTokenVersionFile(
                  nextVersion,
                  token,
                  expiresInSeconds,
                  nowWall,
                  !this.tokenCacheDisabledByViolation,
                );
                if (stagedVerFile) {
                  // COMMIT 실패(예: DELETE 모드 SQLITE_BUSY / 트리거 실패) 시 미커밋 v<nextVersion> 즉시 삭제!
                  hooks.onRollback(() => {
                    stagedVerFile.rollbackUnlink();
                  });
                }

                // 테스트 오류 주입 훅(DB 커밋 실패 시 기존 버전 보존 & 미커밋 버전 무노출 검증용)
                this.onBeforeTokenCommitInTx?.();

                const pubVerToStore = stagedVerFile ? nextVersion : currentLock.publishedVersion;
                const pubIdToStore = stagedVerFile ? stagedVerFile.publishId : currentLock.publishedId;
                const pubHashToStore = stagedVerFile ? tokenHash : currentLock.publishedHash;
                const nextSeqToStore = stagedVerFile ? nextVersion : currentLock.tokenSeq;

                const upd = db
                  .prepare(
                    `UPDATE kis_ipc_token_locks
                        SET owner_id = NULL,
                            pid = NULL,
                            process_start_time = NULL,
                            boot_id = NULL,
                            lease_expires_mono_ms = 0,
                            lease_expires_at_ms = 0,
                            token_seq = MAX(token_seq, ?),
                            published_token_version = ?,
                            published_token_id = ?,
                            published_token_hash = ?,
                            token_version = ?,
                            token_hash = ?,
                            last_issue_attempt_at_ms = MAX(last_issue_attempt_at_ms, ?),
                            cooldown_until_ms = MAX(cooldown_until_ms, ?),
                            updated_at_ms = ?
                      WHERE namespace = ?
                        AND owner_id = ?
                        AND boot_id = ?
                        AND lease_expires_mono_ms > ?`,
                  )
                  .run(
                    nextSeqToStore,
                    pubVerToStore,
                    pubIdToStore,
                    pubHashToStore,
                    pubVerToStore,
                    pubHashToStore,
                    safeAttemptWall,
                    cooldownUntil,
                    nowWall,
                    this.namespace,
                    this.instanceId,
                    this.bootId,
                    nowHostMono,
                  );

                if (upd.changes !== 1) {
                  throw new KisIpcUnavailableError(
                    'token_lock_ownership_lost',
                    '토큰 커밋 직전 임대 소유권이 변경되어 롤백합니다.',
                  );
                }

                if (stagedVerFile) {
                  hooks.onAfterCommit(() => {
                    this.lastKnownPublishedVersion = nextVersion;
                    this.lastKnownPublishedId = stagedVerFile.publishId;
                    this.onBeforePostCommitCleanup?.({
                      kind: 'publish',
                      version: nextVersion,
                      publishId: stagedVerFile.publishId,
                    });
                    this.cleanupOlderTokenVersionFilesBestEffort(nextVersion);
                  });
                }

                return { publishedToSharedCache: Boolean(stagedVerFile) };
              });
              return txResult;
            } catch {
              // R3-M1: 소유권 상실 또는 DB COMMIT 실패 시 미커밋 파일은 롤백 훅에서 이미 삭제되었고 기존 버전은 온전히 보존됨!
              return { publishedToSharedCache: false };
            } finally {
              this.holdingTokenLock = false;
            }
          },
          completeFailure: async (info) => {
            stopHeartbeat();
            if (settled || this.closed) {
              this.holdingTokenLock = false;
              return;
            }
            settled = true;
            try {
              await this.runImmediateTxAsync((db) => {
                const nowWall = this.safeWallNow();
                const nowHostMono = this.safeHostMonoNow();
                const currentLock = this.readAndNormalizeTokenLockRowInTx(
                  db,
                  nowWall,
                  nowHostMono,
                );
                if (!currentLock || currentLock.ownerId !== this.instanceId) {
                  return;
                }
                const recordCooldown = info.transportStarted || info.isRateLimited133;
                const rawBase = info.attemptWallMs ?? nowWall;
                const safeBase = Math.min(
                  nowWall,
                  Number.isFinite(rawBase) && rawBase > 0 ? Math.floor(rawBase) : nowWall,
                );
                if (recordCooldown) {
                  const cooldownUntil = Math.min(
                    nowWall + KIS_IPC_TOKEN_COOLDOWN_MS,
                    safeBase + KIS_IPC_TOKEN_COOLDOWN_MS,
                  );
                  db.prepare(
                    `UPDATE kis_ipc_token_locks
                        SET owner_id = NULL,
                            pid = NULL,
                            process_start_time = NULL,
                            boot_id = NULL,
                            lease_expires_mono_ms = 0,
                            lease_expires_at_ms = 0,
                            last_issue_attempt_at_ms = MAX(last_issue_attempt_at_ms, ?),
                            cooldown_until_ms = MAX(cooldown_until_ms, ?),
                            updated_at_ms = ?
                      WHERE namespace = ? AND owner_id = ?`,
                  ).run(safeBase, cooldownUntil, nowWall, this.namespace, this.instanceId);
                } else {
                  db.prepare(
                    `UPDATE kis_ipc_token_locks
                        SET owner_id = NULL,
                            pid = NULL,
                            process_start_time = NULL,
                            boot_id = NULL,
                            lease_expires_mono_ms = 0,
                            lease_expires_at_ms = 0,
                            updated_at_ms = ?
                      WHERE namespace = ? AND owner_id = ?`,
                  ).run(nowWall, this.namespace, this.instanceId);
                }
              });
            } catch {
              /* ignore best-effort lock release error */
            } finally {
              this.holdingTokenLock = false;
            }
          },
        };
      }

      const remainingWaitMs = waitDeadlineMono - this.monotonicNow();
      if (remainingWaitMs <= 0) {
        // R2-M2: 타 생존 프로세스가 정상 발급 중인 상태(LOCK_HELD_ACTIVE)는 저장소 장애(IPC_UNAVAILABLE)가 아니다!
        throw new KisIpcLockHeldTimeoutError();
      }
      const sleepMs = this.computeJitterDelayMs(pollAttempt, remainingWaitMs, 10, 35);
      await this.sleepWithAbort(sleepMs, options?.signal);

      const wokeCheck = this.readSharedTokenCache(this.safeWallNow());
      if (wokeCheck.status === 'hit') {
        return { kind: 'cached', hit: wokeCheck.hit };
      }
    }
  }

  private async releaseTokenLockOnlyBestEffort(): Promise<void> {
    this.holdingTokenLock = false;
    if (this.closed) return;
    try {
      await this.runImmediateTxAsync((db) => {
        const nowWall = this.safeWallNow();
        db.prepare(
          `UPDATE kis_ipc_token_locks
              SET owner_id = NULL,
                  pid = NULL,
                  process_start_time = NULL,
                  boot_id = NULL,
                  lease_expires_mono_ms = 0,
                  lease_expires_at_ms = 0,
                  updated_at_ms = ?
            WHERE namespace = ? AND owner_id = ?`,
        ).run(nowWall, this.namespace, this.instanceId);
      });
    } catch {
      /* ignore */
    }
  }

  private syncOwnClientMarkerInTx(
    db: DatabaseSync,
    nowWall: number,
    nowHostMono: number,
  ): void {
    const ownRows = db
      .prepare(
        `SELECT priority_class
           FROM kis_ipc_waiters
          WHERE namespace = ?
            AND owner_id = ?
            AND state = 'waiting'
            AND priority_class IN ('AUTH', 'P0', 'P1')`,
      )
      .all(this.namespace, this.instanceId) as Array<{ priority_class?: unknown }>;

    let topPriority: 'AUTH' | 'P0' | 'P1' | null = null;
    for (const r of ownRows) {
      const cls = r.priority_class;
      if (cls === 'AUTH') {
        topPriority = 'AUTH';
        break;
      }
      if (cls === 'P0') {
        topPriority = 'P0';
      } else if (cls === 'P1' && topPriority === null) {
        topPriority = 'P1';
      }
    }

    if (topPriority === null) {
      db.prepare(
        'DELETE FROM kis_ipc_client_markers WHERE namespace = ? AND client_id = ?',
      ).run(this.namespace, this.instanceId);
    } else {
      db.prepare(
        `INSERT INTO kis_ipc_client_markers
           (namespace, client_id, priority, pid, process_start_time, expires_mono_ms, expires_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(namespace, client_id) DO UPDATE SET
           priority = excluded.priority,
           pid = excluded.pid,
           process_start_time = excluded.process_start_time,
           expires_mono_ms = excluded.expires_mono_ms,
           expires_at_ms = excluded.expires_at_ms`,
      ).run(
        this.namespace,
        this.instanceId,
        topPriority,
        this.pid,
        this.processStartTime,
        nowHostMono + this.waiterTtlMs,
        nowWall + this.waiterTtlMs,
      );
    }
  }

  private gcAndSummarizeWaitersInTx(
    db: DatabaseSync,
    nowWall: number,
    nowHostMono = this.safeHostMonoNow(),
  ): {
    waitingAuth: number;
    waitingP0: number;
    waitingP1: number;
    waitingLow: number;
    totalLow: number;
    peerWaitingAuth: number;
    peerWaitingP0: number;
    peerWaitingP1: number;
  } {
    db.prepare('DELETE FROM kis_ipc_waiters WHERE namespace = ? AND expires_at_ms <= ?').run(
      this.namespace,
      nowWall,
    );
    db.prepare(
      'DELETE FROM kis_ipc_client_markers WHERE namespace = ? AND (expires_at_ms <= ? OR (expires_mono_ms > 0 AND expires_mono_ms <= ?))',
    ).run(this.namespace, nowWall, nowHostMono);

    const rows = db
      .prepare(
        'SELECT waiter_id, owner_id, priority_class, state, pid, process_start_time, created_at_ms, expires_at_ms FROM kis_ipc_waiters WHERE namespace = ?',
      )
      .all(this.namespace) as Array<Record<string, unknown>>;

    let waitingAuth = 0;
    let waitingP0 = 0;
    let waitingP1 = 0;
    let waitingLow = 0;
    let totalLow = 0;
    let peerWaitingAuth = 0;
    let peerWaitingP0 = 0;
    let peerWaitingP1 = 0;
    const countedPeerIds = new Set<string>();

    for (const row of rows) {
      const waiterId = String(row.waiter_id ?? '');
      const ownerId = typeof row.owner_id === 'string' ? row.owner_id : '';
      const pid = Number(row.pid ?? 0);
      const pst =
        typeof row.process_start_time === 'string' && row.process_start_time.length > 0
          ? row.process_start_time
          : null;
      const rawExp = Number(row.expires_at_ms);
      if (!Number.isFinite(rawExp) || rawExp <= nowWall || !this.isLockOwnerAlive(pid, pst)) {
        db.prepare('DELETE FROM kis_ipc_waiters WHERE waiter_id = ?').run(waiterId);
        continue;
      }
      // R2-M3: 벽시계 역행으로 과도한 미래 expires_at_ms / created_at_ms가 남은 경우 즉시 상한 보정
      const clampedExp = this.clampFutureField(rawExp, nowWall, this.waiterTtlMs);
      const clampedCreated = this.clampPastOrNowField(row.created_at_ms, nowWall);
      if (clampedExp.dirty || clampedCreated.dirty) {
        db.prepare(
          'UPDATE kis_ipc_waiters SET created_at_ms = ?, expires_at_ms = ? WHERE waiter_id = ?',
        ).run(clampedCreated.value, clampedExp.value, waiterId);
      }

      const cls = String(row.priority_class ?? '');
      const state = String(row.state ?? '');
      const isPeer = ownerId !== this.instanceId;
      if (cls === 'LOW') {
        totalLow += 1;
        if (state === 'waiting') waitingLow += 1;
      } else if (state === 'waiting') {
        if (cls === 'AUTH') {
          waitingAuth += 1;
          if (isPeer) {
            peerWaitingAuth += 1;
            if (ownerId) countedPeerIds.add(ownerId);
          }
        } else if (cls === 'P0') {
          waitingP0 += 1;
          if (isPeer) {
            peerWaitingP0 += 1;
            if (ownerId) countedPeerIds.add(ownerId);
          }
        } else if (cls === 'P1') {
          waitingP1 += 1;
          if (isPeer) {
            peerWaitingP1 += 1;
            if (ownerId) countedPeerIds.add(ownerId);
          }
        }
      }
    }

    this.syncOwnClientMarkerInTx(db, nowWall, nowHostMono);

    // R3-M4: kis_ipc_client_markers(namespace, client_id PRIMARY KEY) 정리 및 타 클라이언트 마커 반영
    const markerRows = db
      .prepare(
        'SELECT client_id, priority, pid, process_start_time, expires_mono_ms, expires_at_ms FROM kis_ipc_client_markers WHERE namespace = ?',
      )
      .all(this.namespace) as Array<Record<string, unknown>>;

    for (const m of markerRows) {
      const cid = String(m.client_id ?? '');
      const mPid = Number(m.pid ?? 0);
      const mPst =
        typeof m.process_start_time === 'string' && m.process_start_time.length > 0
          ? m.process_start_time
          : null;
      const mExpWall = Number(m.expires_at_ms);
      const mExpMono = Number(m.expires_mono_ms);
      if (
        !Number.isFinite(mExpWall) ||
        mExpWall <= nowWall ||
        (Number.isFinite(mExpMono) && mExpMono > 0 && mExpMono <= nowHostMono) ||
        !this.isLockOwnerAlive(mPid, mPst)
      ) {
        db.prepare(
          'DELETE FROM kis_ipc_client_markers WHERE namespace = ? AND client_id = ?',
        ).run(this.namespace, cid);
        continue;
      }
      const clampedWall = this.clampFutureField(mExpWall, nowWall, this.waiterTtlMs);
      const clampedMono = this.clampFutureField(mExpMono, nowHostMono, this.waiterTtlMs);
      if (clampedWall.dirty || clampedMono.dirty) {
        db.prepare(
          'UPDATE kis_ipc_client_markers SET expires_mono_ms = ?, expires_at_ms = ? WHERE namespace = ? AND client_id = ?',
        ).run(clampedMono.value, clampedWall.value, this.namespace, cid);
      }

      if (cid !== this.instanceId && !countedPeerIds.has(cid)) {
        const prio = String(m.priority ?? '');
        if (prio === 'AUTH') {
          waitingAuth += 1;
          peerWaitingAuth += 1;
        } else if (prio === 'P0') {
          waitingP0 += 1;
          peerWaitingP0 += 1;
        } else if (prio === 'P1') {
          waitingP1 += 1;
          peerWaitingP1 += 1;
        }
      }
    }

    return {
      waitingAuth,
      waitingP0,
      waitingP1,
      waitingLow,
      totalLow,
      peerWaitingAuth,
      peerWaitingP0,
      peerWaitingP1,
    };
  }

  /**
   * R3-M3: 공유 슬롯(`next_slot_at_ms` / `high_prio_next_slot_at_ms`) clamp 상한을
   * 읽는 쪽 인스턴스의 `localSpacingMs`가 아니라 제품 전역 허용 정책 상한(`DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS = 37,600ms`,
   * `shared/trading-policy.ts:36` `extraSpacingMs <= 30,000ms` 반영)과 작성자 설정치의 최댓값으로 산출한다.
   */
  private resolveEffectiveMaxPacingHorizonMs(safeSpacing: number, activeCooldownMs: number): number {
    if (this.maxPacingHorizonMs !== undefined) {
      return this.maxPacingHorizonMs;
    }
    return Math.max(
      DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS,
      Math.max(safeSpacing, POLICY_BASE_KIS_SPACING_MS) + activeCooldownMs,
    );
  }

  private ensurePacingRowInTx(
    db: DatabaseSync,
    nowWall: number,
    localSpacingMs = POLICY_BASE_KIS_SPACING_MS,
  ): {
    nextSlotAtMs: number;
    highPrioNextSlotAtMs: number;
    p0P1ReservedUntilMs: number;
    highPriorityWaiters: number;
    p2P3PendingCount: number;
    cooldownUntilMs: number;
    cooldownMs: number;
  } {
    const existing = db
      .prepare('SELECT * FROM kis_ipc_pacing WHERE namespace = ?')
      .get(this.namespace) as Record<string, unknown> | undefined;

    if (!existing) {
      db.prepare(
        `INSERT INTO kis_ipc_pacing
           (namespace, next_slot_at_ms, high_prio_next_slot_at_ms, p0_p1_reserved_until_ms,
            high_priority_waiters, p2_p3_pending_count, cooldown_until_ms, cooldown_ms, updated_at_ms)
         VALUES (?, 0, 0, 0, 0, 0, 0, 0, ?)`,
      ).run(this.namespace, nowWall);
      return {
        nextSlotAtMs: 0,
        highPrioNextSlotAtMs: 0,
        p0P1ReservedUntilMs: 0,
        highPriorityWaiters: 0,
        p2P3PendingCount: 0,
        cooldownUntilMs: 0,
        cooldownMs: 0,
      };
    }

    // R2-M3 & R3-M3: 모든 공유 절대 시각 및 카운터 필드를 전역 정책 상한으로 1회 클램프하고 변질 시 DB 행 자체도 즉시 보정한다.
    const rawCooldownMs = Number(existing.cooldown_ms);
    const sanitizedCooldownMs =
      Number.isFinite(rawCooldownMs) && rawCooldownMs > 0
        ? Math.min(MAX_KIS_IPC_RATE_LIMIT_COOLDOWN_MS, Math.floor(rawCooldownMs))
        : 0;
    const cooldownUntilClamped = this.clampFutureField(
      existing.cooldown_until_ms,
      nowWall,
      this.maxRateLimitCooldownTtlMs,
    );
    const activeCooldownMs =
      cooldownUntilClamped.value > nowWall && sanitizedCooldownMs > 0 ? sanitizedCooldownMs : 0;
    const effectiveCooldownUntilMs = activeCooldownMs > 0 ? cooldownUntilClamped.value : 0;

    const safeSpacing = Math.max(0, Math.floor(localSpacingMs));
    const maxHorizonMs = this.resolveEffectiveMaxPacingHorizonMs(safeSpacing, activeCooldownMs);

    const nextSlotClamped = this.clampFutureField(existing.next_slot_at_ms, nowWall, maxHorizonMs);
    const highNextSlotClamped = this.clampFutureField(
      existing.high_prio_next_slot_at_ms,
      nowWall,
      maxHorizonMs,
    );
    const reservedClamped = this.clampFutureField(
      existing.p0_p1_reserved_until_ms,
      nowWall,
      this.highPriorityReserveTtlMs,
    );
    const updatedClamped = this.clampPastOrNowField(existing.updated_at_ms, nowWall);

    const rawHighWaiters = Number(existing.high_priority_waiters);
    const highPriorityWaiters =
      Number.isFinite(rawHighWaiters) && rawHighWaiters > 0 ? Math.floor(rawHighWaiters) : 0;
    const rawLowPending = Number(existing.p2_p3_pending_count);
    const p2P3PendingCount =
      Number.isFinite(rawLowPending) && rawLowPending > 0 ? Math.floor(rawLowPending) : 0;

    const needsRepair =
      nextSlotClamped.dirty ||
      highNextSlotClamped.dirty ||
      reservedClamped.dirty ||
      cooldownUntilClamped.dirty ||
      updatedClamped.dirty ||
      activeCooldownMs !== existing.cooldown_ms ||
      effectiveCooldownUntilMs !== existing.cooldown_until_ms ||
      highPriorityWaiters !== existing.high_priority_waiters ||
      p2P3PendingCount !== existing.p2_p3_pending_count;

    if (needsRepair) {
      db.prepare(
        `UPDATE kis_ipc_pacing
            SET next_slot_at_ms = ?,
                high_prio_next_slot_at_ms = ?,
                p0_p1_reserved_until_ms = ?,
                high_priority_waiters = ?,
                p2_p3_pending_count = ?,
                cooldown_until_ms = ?,
                cooldown_ms = ?,
                updated_at_ms = ?
          WHERE namespace = ?`,
      ).run(
        nextSlotClamped.value,
        highNextSlotClamped.value,
        reservedClamped.value,
        highPriorityWaiters,
        p2P3PendingCount,
        effectiveCooldownUntilMs,
        activeCooldownMs,
        nowWall,
        this.namespace,
      );
    }

    this.lastObservedCooldownMs = activeCooldownMs;
    this.lastObservedCooldownUntilWallMs = effectiveCooldownUntilMs;

    return {
      nextSlotAtMs: nextSlotClamped.value,
      highPrioNextSlotAtMs: highNextSlotClamped.value,
      p0P1ReservedUntilMs: reservedClamped.value,
      highPriorityWaiters,
      p2P3PendingCount,
      cooldownUntilMs: effectiveCooldownUntilMs,
      cooldownMs: activeCooldownMs,
    };
  }

  /**
   * 프로세스 간 호출 예산(pacing) 대열에 요청을 등록한다.
   * - `P2`/`P3`는 동시 대기·진행 슬롯 상한 및 선행 예약 시간창(`maxLowPriorityLookaheadMs`) 초과 시 즉시 거절된다.
   * - `P0`/`P1`은 클라이언트별 대기 마커(`kis_ipc_client_markers`)와 `p0_p1_reserved_until_ms`를 활성화하여 타 프로세스 하위 요청보다 앞단 슬롯을 예약한다(`R3-M4`).
   */
  async admitPacingRequest(
    priority: KisIpcPriority,
    localSpacingMs: number,
    signal?: AbortSignal,
  ): Promise<KisIpcPacingTicket> {
    this.assertNotClosed();
    signal?.throwIfAborted();

    const waiterId = randomUUID();
    const cls = toWaiterClass(priority);
    const safeSpacing = Math.max(0, Math.floor(localSpacingMs));

    const admitOutcome = await this.runImmediateTxAsync<
      | { admitted: true }
      | {
          admitted: false;
          reasonCode: 'lookahead_exceeded' | 'high_priority_reserved';
          message: string;
        }
    >(
      (db) => {
        const nowWall = this.safeWallNow();
        const nowHostMono = this.safeHostMonoNow();
        const counts = this.gcAndSummarizeWaitersInTx(db, nowWall, nowHostMono);
        const pacing = this.ensurePacingRowInTx(db, nowWall, safeSpacing);
        const stepMs = safeSpacing + pacing.cooldownMs;

        if (cls === 'LOW') {
          if (counts.totalLow >= this.maxLowPrioritySlots) {
            return {
              admitted: false,
              reasonCode: 'lookahead_exceeded',
              message: 'KIS 하위 우선순위(P2/P3) 프로세스 간 동시 대기 슬롯 상한을 초과했습니다.',
            };
          }
          // R3-M4 & R4-M3: 동일 클라이언트 내부 상위 대기 항목은 로컬 펌프가 aging/선점을 조율하므로 타 클라이언트 상위 마커만 합산하며,
          // 기본값과 명시값 구분 없이 총 예상 대기(이미 예약된 next_slot_at_ms 포함)가 maxLowPriorityLookaheadMs를 초과하면 즉시 거절한다.
          const peerActiveHighCount =
            counts.peerWaitingAuth + counts.peerWaitingP0 + counts.peerWaitingP1;
          const baseWaitMs = Math.max(0, pacing.nextSlotAtMs - nowWall);
          const backlogWaitMs = (counts.totalLow + peerActiveHighCount) * stepMs;
          const projectedWaitMs = baseWaitMs + backlogWaitMs;
          if (projectedWaitMs > this.maxLowPriorityLookaheadMs) {
            return {
              admitted: false,
              reasonCode: 'lookahead_exceeded',
              message: 'KIS 하위 우선순위(P2/P3) 선행 예약 허용 창을 초과하여 요청을 차단했습니다.',
            };
          }
        }

        db.prepare(
          `INSERT INTO kis_ipc_waiters
             (waiter_id, namespace, owner_id, priority_class, state, pid, process_start_time, created_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`,
        ).run(
          waiterId,
          this.namespace,
          this.instanceId,
          cls,
          this.pid,
          this.processStartTime,
          nowWall,
          nowWall + this.waiterTtlMs,
        );
        this.syncOwnClientMarkerInTx(db, nowWall, nowHostMono);

        const nextHighWaiters =
          counts.waitingAuth +
          counts.waitingP0 +
          counts.waitingP1 +
          (cls === 'P0' || cls === 'P1' ? 1 : 0);
        const nextLowTotal = counts.totalLow + (cls === 'LOW' ? 1 : 0);
        const nextReservedUntil =
          cls === 'P0' || cls === 'P1'
            ? Math.min(
                nowWall + this.highPriorityReserveTtlMs,
                Math.max(pacing.p0P1ReservedUntilMs, nowWall + this.highPriorityReserveTtlMs),
              )
            : pacing.p0P1ReservedUntilMs;

        db.prepare(
          `UPDATE kis_ipc_pacing
              SET p0_p1_reserved_until_ms = ?,
                  high_priority_waiters = ?,
                  p2_p3_pending_count = ?,
                  updated_at_ms = ?
            WHERE namespace = ?`,
        ).run(nextReservedUntil, nextHighWaiters, nextLowTotal, nowWall, this.namespace);

        this.activeWaiterIds.add(waiterId);
        return { admitted: true };
      },
      { signal },
    );

    if (!admitOutcome.admitted) {
      throw new KisIpcLowPriorityRejectedError(admitOutcome.reasonCode, admitOutcome.message);
    }

    let released = false;
    const setWaiterStateBestEffort = async (targetState: 'waiting' | 'inflight') => {
      if (released || this.closed) return;
      try {
        await this.runImmediateTxAsync(
          (db) => {
            const nowWall = this.safeWallNow();
            const nowHostMono = this.safeHostMonoNow();
            db.prepare(
              `UPDATE kis_ipc_waiters
                  SET state = ?, expires_at_ms = ?
                WHERE waiter_id = ? AND owner_id = ?`,
            ).run(targetState, nowWall + this.waiterTtlMs, waiterId, this.instanceId);
            const counts = this.gcAndSummarizeWaitersInTx(db, nowWall, nowHostMono);
            const highWaiters = counts.waitingAuth + counts.waitingP0 + counts.waitingP1;
            const nextReserved =
              highWaiters > 0 ? nowWall + this.highPriorityReserveTtlMs : 0;
            db.prepare(
              `UPDATE kis_ipc_pacing
                  SET p0_p1_reserved_until_ms = ?,
                      high_priority_waiters = ?,
                      p2_p3_pending_count = ?,
                      updated_at_ms = ?
                WHERE namespace = ?`,
            ).run(nextReserved, highWaiters, counts.totalLow, nowWall, this.namespace);
          },
          { maxWaitMs: Math.min(100, this.busyRetryBudgetMs) },
        );
      } catch {
        /* ignore best-effort state sync error */
      }
    };

    return {
      waiterId,
      mode: 'ipc',
      rearmWaiting: () => setWaiterStateBestEffort('waiting'),
      markInflight: () => setWaiterStateBestEffort('inflight'),
      release: async () => {
        if (released) return;
        released = true;
        this.activeWaiterIds.delete(waiterId);
        if (this.closed) return;
        try {
          await this.runImmediateTxAsync(
            (db) => {
              const nowWall = this.safeWallNow();
              const nowHostMono = this.safeHostMonoNow();
              db.prepare('DELETE FROM kis_ipc_waiters WHERE waiter_id = ? AND owner_id = ?').run(
                waiterId,
                this.instanceId,
              );
              const counts = this.gcAndSummarizeWaitersInTx(db, nowWall, nowHostMono);
              const highWaiters = counts.waitingAuth + counts.waitingP0 + counts.waitingP1;
              const nextReserved =
                highWaiters > 0 ? nowWall + this.highPriorityReserveTtlMs : 0;
              db.prepare(
                `UPDATE kis_ipc_pacing
                    SET p0_p1_reserved_until_ms = ?,
                        high_priority_waiters = ?,
                        p2_p3_pending_count = ?,
                        updated_at_ms = ?
                  WHERE namespace = ?`,
              ).run(nextReserved, highWaiters, counts.totalLow, nowWall, this.namespace);
            },
            { maxWaitMs: Math.min(150, this.busyRetryBudgetMs) },
          );
        } catch {
          // 송신 이후 정리 오류는 업무 응답을 덮어쓰지 않도록 안전 무시(TTL로도 자동 정리됨)
        }
      },
    };
  }

  /**
   * 실제 HTTP transport 직전에 프로세스 간 공유 슬롯(`next_slot_at_ms` + 타 프로세스 우선순위 선점)을 확보한다.
   * - `R3-M4`: 양보·거절 검사는 오직 타 클라이언트(`client_id <> this.instanceId`)의 활성 상위 마커만 대상으로 하여
   *   동일 클라이언트 내 `P0` burst / aging 승격 항목(`P1`/`P3`)이 자기 클라이언트의 대기 마커에 의해 차단되지 않게 보장한다.
   */
  async waitForTransmitSlot(
    priority: KisIpcPriority | 'AUTH',
    localSpacingMs: number,
    ticket: KisIpcPacingTicket | null,
    signal?: AbortSignal,
    maxWaitOverrideMs?: number,
  ): Promise<void> {
    if (ticket?.mode === 'local_p0_fallback') {
      return;
    }
    this.assertNotClosed();
    signal?.throwIfAborted();

    const cls = toWaiterClass(priority);
    const safeSpacing = Math.max(0, Math.floor(localSpacingMs));
    const startedMono = this.monotonicNow();
    const defaultPolicySlotCap = Math.max(
      DEFAULT_KIS_IPC_MAX_PACING_HORIZON_MS + 2_000,
      safeSpacing + 2_000,
    );
    const maxLoopWaitMs =
      typeof maxWaitOverrideMs === 'number' && Number.isFinite(maxWaitOverrideMs) && maxWaitOverrideMs > 0
        ? Math.max(30, Math.floor(maxWaitOverrideMs))
        : cls === 'LOW'
          ? this.explicitLowWaitConfigured
            ? this.maxLowPriorityWaitMs
            : Math.max(this.maxLowPriorityWaitMs, defaultPolicySlotCap)
          : this.explicitHighWaitConfigured
            ? this.maxHighPriorityWaitMs
            : Math.max(this.maxHighPriorityWaitMs, defaultPolicySlotCap);
    let rearmedForRetry = false;
    let yieldedToPeer = false;

    for (let poll = 0; ; poll += 1) {
      this.assertNotClosed();
      signal?.throwIfAborted();

      const elapsedMono = this.monotonicNow() - startedMono;
      const effectiveBoundMs =
        cls === 'LOW' && yieldedToPeer && !this.explicitLowWaitConfigured
          ? this.maxLowPriorityWaitMs
          : maxLoopWaitMs;
      if (elapsedMono > effectiveBoundMs) {
        if (cls === 'LOW') {
          throw new KisIpcLowPriorityRejectedError(
            'high_priority_reserved',
            'KIS 상위 우선순위(P0/P1) 예약 보호로 하위 요청 대기가 제한 시간을 초과해 차단했습니다.',
          );
        }
        throw new KisIpcSlotWaitTimeoutError(cls);
      }

      const decision = await this.runImmediateTxAsync<
        { granted: true } | { granted: false; waitMs: number; peerYield: boolean }
      >(
        (db) => {
          const nowWall = this.safeWallNow();
          const nowHostMono = this.safeHostMonoNow();
          if (ticket?.waiterId) {
            if (!rearmedForRetry) {
              rearmedForRetry = true;
              db.prepare(
                `UPDATE kis_ipc_waiters
                    SET state = 'waiting', expires_at_ms = ?
                  WHERE waiter_id = ? AND owner_id = ?`,
              ).run(nowWall + this.waiterTtlMs, ticket.waiterId, this.instanceId);
            } else {
              db.prepare(
                'UPDATE kis_ipc_waiters SET expires_at_ms = ? WHERE waiter_id = ? AND owner_id = ?',
              ).run(nowWall + this.waiterTtlMs, ticket.waiterId, this.instanceId);
            }
          }

          const counts = this.gcAndSummarizeWaitersInTx(db, nowWall, nowHostMono);
          const pacing = this.ensurePacingRowInTx(db, nowWall, safeSpacing);
          const stepMs = safeSpacing + pacing.cooldownMs;

          // R3-M4: 오직 타 클라이언트(peer)의 상위 우선순위 대기 마커에만 양보한다!
          const peerHigherWaiting =
            cls === 'AUTH'
              ? 0
              : cls === 'P0'
                ? counts.peerWaitingAuth
                : cls === 'P1'
                  ? counts.peerWaitingAuth + counts.peerWaitingP0
                  : counts.peerWaitingAuth + counts.peerWaitingP0 + counts.peerWaitingP1;

          const peerTotalHigh =
            counts.peerWaitingAuth + counts.peerWaitingP0 + counts.peerWaitingP1;
          const activeReservedByPeerHigh =
            cls === 'LOW' &&
            (peerHigherWaiting > 0 || (pacing.p0P1ReservedUntilMs > nowWall && peerTotalHigh > 0));

          if (peerHigherWaiting > 0 || activeReservedByPeerHigh) {
            const yieldWait = Math.max(10, Math.min(35, stepMs > 0 ? Math.floor(stepMs / 4) : 15));
            return { granted: false, waitMs: yieldWait, peerYield: true };
          }

          const targetSlotMs =
            cls === 'AUTH' || cls === 'P0' || cls === 'P1'
              ? Math.max(pacing.nextSlotAtMs, pacing.highPrioNextSlotAtMs)
              : pacing.nextSlotAtMs;

          if (nowWall < targetSlotMs) {
            return {
              granted: false,
              waitMs: Math.max(4, Math.min(50, targetSlotMs - nowWall)),
              peerYield: false,
            };
          }

          const maxHorizon = this.resolveEffectiveMaxPacingHorizonMs(safeSpacing, pacing.cooldownMs);
          const nextSlotAt = Math.min(nowWall + maxHorizon, nowWall + stepMs);
          const nextHighSlotAt =
            cls === 'AUTH' || cls === 'P0' || cls === 'P1'
              ? nextSlotAt
              : pacing.highPrioNextSlotAtMs;

          if (ticket?.waiterId) {
            db.prepare(
              "UPDATE kis_ipc_waiters SET state = 'inflight' WHERE waiter_id = ? AND owner_id = ?",
            ).run(ticket.waiterId, this.instanceId);
          }

          const postCounts = this.gcAndSummarizeWaitersInTx(db, nowWall, nowHostMono);
          const remainingHighWaiters =
            postCounts.waitingAuth + postCounts.waitingP0 + postCounts.waitingP1;
          const nextReservedUntil =
            remainingHighWaiters > 0 ? nowWall + this.highPriorityReserveTtlMs : 0;

          db.prepare(
            `UPDATE kis_ipc_pacing
                SET next_slot_at_ms = ?,
                    high_prio_next_slot_at_ms = ?,
                    p0_p1_reserved_until_ms = ?,
                    high_priority_waiters = ?,
                    p2_p3_pending_count = ?,
                    updated_at_ms = ?
              WHERE namespace = ?`,
          ).run(
            nextSlotAt,
            nextHighSlotAt,
            nextReservedUntil,
            remainingHighWaiters,
            postCounts.totalLow,
            nowWall,
            this.namespace,
          );

          return { granted: true };
        },
        { signal },
      );

      if (decision.granted) {
        return;
      }

      if (decision.peerYield) {
        yieldedToPeer = true;
      }
      const currentBoundMs =
        cls === 'LOW' && yieldedToPeer && !this.explicitLowWaitConfigured
          ? this.maxLowPriorityWaitMs
          : maxLoopWaitMs;
      const remainingMono = Math.max(4, currentBoundMs - (this.monotonicNow() - startedMono));
      const sleepMs = Math.min(decision.waitMs, remainingMono);
      await this.sleepWithAbort(Math.max(2, Math.floor(sleepMs)), signal);
    }
  }

  /**
   * `EGW00201` 수신 시 프로세스 간 공유 동적 쿨다운 단계 증가(상한 2,500ms) 및 TTL을 SQLite에 반영한다.
   */
  async recordRateLimitCooldown(
    baseCooldownMs: number,
    ttlMs: number,
    localSpacingMs: number,
  ): Promise<void> {
    if (this.closed || baseCooldownMs <= 0) return;
    const clampedBase = Math.min(MAX_KIS_IPC_RATE_LIMIT_COOLDOWN_MS, Math.max(1, Math.floor(baseCooldownMs)));
    const safeTtl = Math.min(this.maxRateLimitCooldownTtlMs, Math.max(100, Math.floor(ttlMs)));
    const safeSpacing = Math.max(0, Math.floor(localSpacingMs));

    try {
      await this.runImmediateTxAsync(
        (db) => {
          const nowWall = this.safeWallNow();
          const pacing = this.ensurePacingRowInTx(db, nowWall, safeSpacing);
          const stepped =
            pacing.cooldownMs > 0
              ? Math.max(clampedBase, pacing.cooldownMs * 2)
              : clampedBase;
          const nextCooldownMs = Math.min(MAX_KIS_IPC_RATE_LIMIT_COOLDOWN_MS, stepped);
          const nextUntilMs = nowWall + safeTtl;
          const maxHorizon = this.resolveEffectiveMaxPacingHorizonMs(safeSpacing, nextCooldownMs);
          const pushedNextSlot = Math.min(
            nowWall + maxHorizon,
            Math.max(pacing.nextSlotAtMs, nowWall + safeSpacing + nextCooldownMs),
          );

          db.prepare(
            `UPDATE kis_ipc_pacing
                SET next_slot_at_ms = ?,
                    cooldown_until_ms = ?,
                    cooldown_ms = ?,
                    updated_at_ms = ?
              WHERE namespace = ?`,
          ).run(pushedNextSlot, nextUntilMs, nextCooldownMs, nowWall, this.namespace);

          this.lastObservedCooldownMs = nextCooldownMs;
          this.lastObservedCooldownUntilWallMs = nextUntilMs;
        },
        { maxWaitMs: Math.min(200, this.busyRetryBudgetMs) },
      );
    } catch {
      // 응답 수신 이후 IPC 기록 실패는 업무 결과를 덮어쓰지 않는다.
    }
  }

  /**
   * 정상 응답 수신 시 프로세스 간 공유 `EGW00201` 동적 쿨다운을 절반씩 점진 감쇠한다.
   */
  async decayRateLimitCooldown(baseCooldownMs: number): Promise<void> {
    if (this.closed || baseCooldownMs <= 0) return;
    const minFloor = Math.min(250, Math.max(1, Math.floor(baseCooldownMs / 4)));

    try {
      await this.runImmediateTxAsync(
        (db) => {
          const nowWall = this.safeWallNow();
          const pacing = this.ensurePacingRowInTx(db, nowWall);
          if (pacing.cooldownMs <= 0) return;
          const next = Math.floor(pacing.cooldownMs / 2);
          const finalCooldown = next < minFloor ? 0 : next;
          const finalUntil = finalCooldown > 0 ? pacing.cooldownUntilMs : 0;

          db.prepare(
            `UPDATE kis_ipc_pacing
                SET cooldown_ms = ?,
                    cooldown_until_ms = ?,
                    updated_at_ms = ?
              WHERE namespace = ?`,
          ).run(finalCooldown, finalUntil, nowWall, this.namespace);

          this.lastObservedCooldownMs = finalCooldown;
          this.lastObservedCooldownUntilWallMs = finalUntil;
        },
        { maxWaitMs: Math.min(150, this.busyRetryBudgetMs) },
      );
    } catch {
      /* ignore best-effort decay error */
    }
  }

  /**
   * 공유 SQLite에서 현재 유효한 `EGW00201` 동적 쿨다운(ms)을 논블로킹 조회한다(관측·최소 대기 시각 보정용).
   */
  peekActiveCooldownMs(): number {
    if (this.closed) return 0;
    const nowWall = this.safeWallNow();
    if (this.db && !this.db.isTransaction) {
      try {
        this.validateSqliteFilesLstatOnly();
        const row = this.db
          .prepare('SELECT cooldown_ms, cooldown_until_ms FROM kis_ipc_pacing WHERE namespace = ?')
          .get(this.namespace) as Record<string, unknown> | undefined;
        if (row) {
          const clampedUntil = this.clampFutureField(
            row.cooldown_until_ms,
            nowWall,
            this.maxRateLimitCooldownTtlMs,
          ).value;
          const ms = Number(row.cooldown_ms ?? 0);
          if (nowWall < clampedUntil && Number.isFinite(ms) && ms > 0) {
            const clamped = Math.min(MAX_KIS_IPC_RATE_LIMIT_COOLDOWN_MS, Math.floor(ms));
            this.lastObservedCooldownMs = clamped;
            this.lastObservedCooldownUntilWallMs = clampedUntil;
            return clamped;
          }
          this.lastObservedCooldownMs = 0;
          this.lastObservedCooldownUntilWallMs = 0;
          return 0;
        }
      } catch {
        // 읽기 경합 시 마지막 관측값으로 안전 폴백
      }
    }
    const clampedLastUntil = Math.min(
      nowWall + this.maxRateLimitCooldownTtlMs,
      this.lastObservedCooldownUntilWallMs,
    );
    if (this.lastObservedCooldownMs > 0 && nowWall < clampedLastUntil) {
      return this.lastObservedCooldownMs;
    }
    return 0;
  }

  /**
   * 코디네이터를 즉시 종료한다.
   * - 진행 중인 모든 임대 하트비트·대기·재시도 타이머를 `clearTimeout` + `shutdownController.abort()`로 즉시 해제한다.
   * - 보유 중인 토큰 락 또는 대기열 레코드가 있을 때만 `busy_timeout = 0` 즉시 반납을 시도하고,
   *   유휴 상태에서는 잠금 대기 없이 곧바로 SQLite 핸들을 닫는다.
   * - `close()` 반환 이후 IPC 쓰기·타이머·콜백 잔류는 0건이다.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;

    for (const stopHb of [...this.activeHeartbeatStoppers]) {
      try {
        stopHb();
      } catch {
        /* ignore */
      }
    }
    this.activeHeartbeatStoppers.clear();

    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.shutdownController.abort(
      new KisIpcUnavailableError('ipc_closed', 'KIS IPC 코디네이터가 종료되었습니다.'),
    );

    const db = this.db;
    this.db = null;
    if (!db) {
      this.holdingTokenLock = false;
      this.activeWaiterIds.clear();
      return;
    }

    const needCleanup = this.holdingTokenLock || this.activeWaiterIds.size > 0;
    const waiterIds = [...this.activeWaiterIds];
    this.holdingTokenLock = false;
    this.activeWaiterIds.clear();

    if (needCleanup) {
      try {
        db.exec('PRAGMA busy_timeout = 0;');
        db.exec('BEGIN IMMEDIATE');
        try {
          const nowWall = this.safeWallNow();
          const nowHostMono = this.safeHostMonoNow();
          db.prepare(
            `UPDATE kis_ipc_token_locks
                SET owner_id = NULL,
                    pid = NULL,
                    process_start_time = NULL,
                    boot_id = NULL,
                    lease_expires_mono_ms = 0,
                    lease_expires_at_ms = 0,
                    updated_at_ms = ?
              WHERE namespace = ? AND owner_id = ?`,
          ).run(nowWall, this.namespace, this.instanceId);

          db.prepare('DELETE FROM kis_ipc_waiters WHERE namespace = ? AND owner_id = ?').run(
            this.namespace,
            this.instanceId,
          );
          db.prepare(
            'DELETE FROM kis_ipc_client_markers WHERE namespace = ? AND client_id = ?',
          ).run(this.namespace, this.instanceId);
          for (const wid of waiterIds) {
            db.prepare('DELETE FROM kis_ipc_waiters WHERE waiter_id = ?').run(wid);
          }
          const counts = this.gcAndSummarizeWaitersInTx(db, nowWall, nowHostMono);
          const highWaiters = counts.waitingAuth + counts.waitingP0 + counts.waitingP1;
          const nextReserved =
            highWaiters > 0 ? nowWall + this.highPriorityReserveTtlMs : 0;
          db.prepare(
            `UPDATE kis_ipc_pacing
                SET p0_p1_reserved_until_ms = ?,
                    high_priority_waiters = ?,
                    p2_p3_pending_count = ?,
                    updated_at_ms = ?
              WHERE namespace = ?`,
          ).run(nextReserved, highWaiters, counts.totalLow, nowWall, this.namespace);
          db.exec('COMMIT');
        } catch {
          try {
            if (db.isTransaction) db.exec('ROLLBACK');
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore non-blocking cleanup contention */
      }
    }

    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}
