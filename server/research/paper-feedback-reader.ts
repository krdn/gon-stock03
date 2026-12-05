/**
 * `/paper` 자율 모의매매 원장 → `/strategies` 읽기 전용 체결 피드백 리더(`server/research/paper-feedback-reader.ts`).
 * - SQLite 사이드카(`-wal`/`-shm`/`-journal`) 0바이트 무생성 및 스냅샷 일관성 원자화:
 *   1) 전후 지문(`DbSnapshotFingerprint`: `main`/`-wal`/`-shm` lstat + WAL 앞 32B 헤더 + SHM 앞 136B 헤더)을 계측한다.
 *   2) 분기 A(완전 무사이드카): `?immutable=1` + `{ readOnly: true }`로 읽고 사후 지문을 대조한다.
 *      읽기 중 WAL 생성·변경이 감지되면 오래된 스냅샷을 폐기하고 최대 1회 재시도(불일치 지속 시 `DB_SNAPSHOT_CHANGED`).
 *   3) 분기 B(WAL+SHM 모두 존재): `liveDir` 경로를 `DatabaseSync`에 절대 전달하지 않고, 크기 상한(각 64 MiB) 검증 후
 *      `O_RDONLY | O_NOFOLLOW`로 `main`과 `-wal` 바이트만 private `0700` 임시 디렉터리에 복사하고 사후 지문 일치 확인 뒤
 *      임시 디렉터리 내부에서 SQLite 읽기 트랜잭션으로 집계 후 `finally`에서 임시 디렉터리를 삭제한다.
 *   4) 불완전 사이드카(`-wal` 단독, `-shm` 단독, `-journal` 존재)·심볼릭 링크·권한 오류는 SQLite 미오픈 상태로 안전 `error` 반환.
 * - 비계정 센티널 키(`'unconfigured'`, 공백)는 `accountCount`, 대표 계정 선정, 전 테이블 집계에서 일관되게 배제한다.
 * - `paper_orders.body.side`가 `'buy' | 'sell'`이 아니거나 `claim.side`와 불일치하면 `claim.side`로 보충하지 않고
 *   `paper_audit` 매칭 및 지정가 괴리 표본에서 제외한다.
 * - 체결금액(`fillAmount`) 및 실현 슬리피지는 `broker_executions` 테이블에 행이 존재하는 주문의 경우
 *   해당 주문의 최종 누적 스냅샷을 **단일 조회원**으로 사용하며(`paper_audit` 역스캔 혼합 전면 금지),
 *   `broker_executions` 미존재 구형 레거시 주문에 한해서만 `paper_audit` 유일 일치(unambiguous) 폴백을 유지한다.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  aggregateRealizedSlippageSamples,
  isTouchQuoteSourceForSide,
  type ExecutionAssetKind,
  type RealizedSlippageSample,
} from './execution-slippage.ts';

export const PAPER_FEEDBACK_RECENT_SESSIONS_LIMIT = 14 as const;
export const PAPER_FEEDBACK_EVENTS_LIMIT = 200 as const;
export const PAPER_FEEDBACK_SLIPPAGE_STATUS = 'UNAVAILABLE_NO_DECISION_REF_PRICE' as const;
export type PaperFeedbackSlippageStatus =
  | 'MEASURED'
  | 'PARTIALLY_MEASURED'
  | typeof PAPER_FEEDBACK_SLIPPAGE_STATUS;

const MAIN_HEADER_BYTES = 100; // SQLite DB 헤더 앞 100B (file change counter 24..28B, version-valid-for 92..96B 포함)
const WAL_HEADER_BYTES = 32;
const SHM_HEADER_BYTES = 136;
const MAX_SNAPSHOT_DB_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_SNAPSHOT_WAL_BYTES = 64 * 1024 * 1024; // 64 MiB
const SNAPSHOT_COPY_CHUNK_BYTES = 262_144; // 256 KiB
const MAX_SNAPSHOT_ATTEMPTS = 2;

const SAFE_EVENT_KIND_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_OFFSET_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

const MATCHABLE_ORDER_STATUSES: ReadonlySet<string> = new Set([
  'accepted',
  'partial',
  'filled',
  'cancelled',
]);

const MATCHABLE_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  'reconcile',
  'recovery-confirm',
]);

const AUTOPILOT_CORE_TABLES = [
  'autopilot_daily_close',
  'autopilot_claims',
  'autopilot_positions',
  'autopilot_loss_latch',
  'autopilot_signal_books',
  'autopilot_events',
] as const;

export type PaperFeedbackState = 'ok' | 'empty' | 'missing' | 'error';

export interface PaperFeedbackSessionDto {
  day: string;
  completeness: 'complete' | 'partial';
  closingEquity: number | null;
  pnlAmount: number | null;
  pnlPct: number | null;
  ordersCount: number;
  filledBuyCount: number;
  filledSellCount: number;
}

export interface PaperFeedbackSummaryDto {
  // 1. 주문·체결률
  claimsCount: number;
  matchedOrdersCount: number;
  filledOrdersCount: number;
  partialOrOpenOrdersCount: number;
  rejectedOrCancelledOrdersCount: number;
  totalRequestedQty: number;
  totalFilledQty: number;
  qtyFillRate: number | null;
  closeOrdersCount: number;
  closeFilledBuyCount: number;
  closeFilledSellCount: number;
  closeOrderFillRate: number | null;
  unverifiedReconcileDays: number;

  // 2. 체결가-지정가 괴리 (bps, broker_executions 단일 원천 우선 · 구형 주문 paper_audit 유일 일치 폴백)
  avgLimitDeviationBps: number | null;
  limitDeviationSampleCount: number;
  fillAmountCoverageRate: number | null;

  // 3. 터치 호가 기준 실현 슬리피지 & 중간가(Mid) 기준 B군 반스프레드 비교 (양수 = 불리/비용)
  // - realizedSlippageBps: 터치 호가(orderbook_ask1 / orderbook_bid1) 대비 순수 실행 슬리피지(quote_last 혼합 금지).
  // - bGroupFrictionComparisonBps: decisionMidPrice((ask1+bid1)/2 > 0)가 있는 체결에 한해 중간가 기준 슬리피지에서
  //   B군 기대 편도 반스프레드(주식 5bps · ETF 2bps)를 차감한 무편향 편차(시장 충격항 및 cost_source='estimated' 수수료·매도세 미포함).
  realizedSlippageBps: number | null;
  slippageStatus: PaperFeedbackSlippageStatus;
  bGroupFrictionComparisonBps: number | null;

  // 4. 일별·누적 관측 손익 및 종가 낙폭 (complete 일자 한정, 입출금 미조정 명시)
  daysObserved: number;
  completeDays: number;
  partialDays: number;
  observedDailyPnlSum: number | null;
  latestClosingEquity: number | null;
  observedPeakToTroughDrawdownPct: number | null;
  sampleFirstDay: string | null;
  sampleLastDay: string | null;
  isCashFlowAdjusted: false;

  // 5. 리스크·스튜디오 브리지·이벤트 텔레메트리
  currentPositionsCount: number;
  lossLatchTriggeredDays: number;
  studioBridgedCandidatesCount: number;
  studioBridgedReflectionsCount: number;
  studioEvidenceSymbolsCount: number;
  recentEventCountsByType: Record<string, number>;
  eventsTruncatedLimit: typeof PAPER_FEEDBACK_EVENTS_LIMIT;
}

export interface PaperFeedbackResponse {
  state: PaperFeedbackState;
  reason: string | null;
  accountCount: number;
  summary: PaperFeedbackSummaryDto | null;
  recentSessions: PaperFeedbackSessionDto[];
}

export type DbSnapshotMode = 'sidecar_free' | 'active_wal_shm';

export interface ReadPaperFeedbackOptions {
  workspaceDbPath: string;
  /** 테스트 전용 결정론 경합 재현 훅: 사전 지문 계측 직후 실행 */
  onAfterBeforeProbe?: (attempt: number, mode: DbSnapshotMode) => void;
  /** 테스트 전용 결정론 경합 재현 훅: 읽기/복사 완료 후 사후 지문 계측 직전 실행 */
  onBeforeAfterFingerprint?: (attempt: number, mode: DbSnapshotMode) => void;
  /** 테스트 전용 결정론 경합 재현 훅: 사후 지문 계측 중 -wal/-shm 확인 직후·main 확인 직전 실행 */
  onAfterAfterSidecarProbe?: (attempt: number, mode: DbSnapshotMode) => void;
}

interface FileFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  headerHex: string;
}

interface DbSnapshotFingerprint {
  main: FileFingerprint;
  wal: FileFingerprint | null;
  shm: FileFingerprint | null;
}

type RawStatResult =
  | { kind: 'missing' }
  | {
      kind: 'present';
      isFile: boolean;
      isSymlink: boolean;
      dev: bigint;
      ino: bigint;
      size: bigint;
      mtimeNs: bigint;
      ctimeNs: bigint;
    }
  | { kind: 'error' };

type FingerprintCaptureResult =
  | { kind: 'ok'; mode: DbSnapshotMode; fingerprint: DbSnapshotFingerprint }
  | { kind: 'missing'; reason: string }
  | { kind: 'error'; reason: string }
  | { kind: 'transient_race' };

type CopySnapshotFileResult =
  | { kind: 'ok' }
  | { kind: 'vanished' }
  | { kind: 'inode_mismatch' }
  | { kind: 'too_large' }
  | { kind: 'error' };

/**
 * 원장 `account` 컬럼이 실제 유효 계좌 지문 키인지 판별한다.
 * - 빈 문자열·공백·`'unconfigured'`(대소문자 무시) 센티널은 비계정 키로 일관되게 배제한다.
 */
export function isValidLedgerAccountKey(account: unknown): account is string {
  if (typeof account !== 'string') return false;
  const trimmed = account.trim();
  if (trimmed.length === 0) return false;
  return trimmed.toLowerCase() !== 'unconfigured';
}

function getErrnoCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

function safeLstatRaw(filePath: string): RawStatResult {
  try {
    const st = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
    if (!st) return { kind: 'missing' };
    return {
      kind: 'present',
      isFile: st.isFile(),
      isSymlink: st.isSymbolicLink(),
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch {
    return { kind: 'error' };
  }
}

/**
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 단일 fd로 파일 앞부분 헤더 바이트(`WAL 32B` / `SHM 136B`)를 읽는다.
 */
function readBoundedHeaderHex(
  filePath: string,
  expectedDev: bigint,
  expectedIno: bigint,
  maxBytes: number,
): { kind: 'ok'; hex: string } | { kind: 'transient_race' } | { kind: 'error' } {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return { kind: 'transient_race' };
    return { kind: 'error' };
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { kind: 'error' };
    if (st.dev !== expectedDev || st.ino !== expectedIno) {
      return { kind: 'transient_race' };
    }
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const n = readSync(fd, buf, offset, maxBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { kind: 'ok', hex: buf.subarray(0, offset).toString('hex') };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return { kind: 'transient_race' };
    return { kind: 'error' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
  }
}

type MainFingerprintCaptureResult =
  | { kind: 'ok'; main: FileFingerprint }
  | { kind: 'missing'; reason: string }
  | { kind: 'error'; reason: string }
  | { kind: 'transient_race' };

type SidecarFingerprintCaptureResult =
  | { kind: 'ok'; mode: DbSnapshotMode; wal: FileFingerprint | null; shm: FileFingerprint | null }
  | { kind: 'error'; reason: string }
  | { kind: 'transient_race' };

function captureMainFingerprint(absDbPath: string): MainFingerprintCaptureResult {
  const mainSt = safeLstatRaw(absDbPath);
  if (mainSt.kind === 'error') {
    return { kind: 'error', reason: 'DB_STAT_FAILED' };
  }
  if (mainSt.kind === 'missing') {
    return { kind: 'missing', reason: 'DB_NOT_FOUND' };
  }
  if (mainSt.isSymlink || !mainSt.isFile) {
    return { kind: 'error', reason: 'UNSAFE_DB_FILE' };
  }

  // SQLite DB 헤더 앞 100B(file change counter 24..28B, version-valid-for 92..96B 포함)를 읽어 지문에 포함
  const mainHeader = readBoundedHeaderHex(absDbPath, mainSt.dev, mainSt.ino, MAIN_HEADER_BYTES);
  if (mainHeader.kind === 'transient_race') return { kind: 'transient_race' };
  if (mainHeader.kind === 'error') return { kind: 'error', reason: 'DB_STAT_FAILED' };

  return {
    kind: 'ok',
    main: {
      dev: mainSt.dev,
      ino: mainSt.ino,
      size: mainSt.size,
      mtimeNs: mainSt.mtimeNs,
      ctimeNs: mainSt.ctimeNs,
      headerHex: mainHeader.hex,
    },
  };
}

function captureSidecarFingerprints(absDbPath: string): SidecarFingerprintCaptureResult {
  const walPath = `${absDbPath}-wal`;
  const shmPath = `${absDbPath}-shm`;
  const journalPath = `${absDbPath}-journal`;

  const walSt = safeLstatRaw(walPath);
  const shmSt = safeLstatRaw(shmPath);
  const journalSt = safeLstatRaw(journalPath);

  if (walSt.kind === 'error' || shmSt.kind === 'error' || journalSt.kind === 'error') {
    return { kind: 'error', reason: 'DB_STAT_FAILED' };
  }
  if (
    (walSt.kind === 'present' && (walSt.isSymlink || !walSt.isFile)) ||
    (shmSt.kind === 'present' && (shmSt.isSymlink || !shmSt.isFile)) ||
    (journalSt.kind === 'present' && (journalSt.isSymlink || !journalSt.isFile))
  ) {
    return { kind: 'error', reason: 'UNSAFE_SIDECAR_FILE' };
  }

  const hasWal = walSt.kind === 'present';
  const hasShm = shmSt.kind === 'present';
  const hasJournal = journalSt.kind === 'present';

  if (hasJournal || hasWal !== hasShm) {
    return { kind: 'error', reason: 'INCOMPLETE_WAL_SIDECAR' };
  }

  if (walSt.kind !== 'present' || shmSt.kind !== 'present') {
    return { kind: 'ok', mode: 'sidecar_free', wal: null, shm: null };
  }

  // 활성 WAL+SHM 완비: WAL 앞 32B 및 SHM 앞 136B 헤더를 읽어 지문에 포함(프레임 재사용 쓰기도 탐지)
  const walHeader = readBoundedHeaderHex(walPath, walSt.dev, walSt.ino, WAL_HEADER_BYTES);
  if (walHeader.kind === 'transient_race') return { kind: 'transient_race' };
  if (walHeader.kind === 'error') return { kind: 'error', reason: 'DB_STAT_FAILED' };

  const shmHeader = readBoundedHeaderHex(shmPath, shmSt.dev, shmSt.ino, SHM_HEADER_BYTES);
  if (shmHeader.kind === 'transient_race') return { kind: 'transient_race' };
  if (shmHeader.kind === 'error') return { kind: 'error', reason: 'DB_STAT_FAILED' };

  return {
    kind: 'ok',
    mode: 'active_wal_shm',
    wal: {
      dev: walSt.dev,
      ino: walSt.ino,
      size: walSt.size,
      mtimeNs: walSt.mtimeNs,
      ctimeNs: walSt.ctimeNs,
      headerHex: walHeader.hex,
    },
    shm: {
      dev: shmSt.dev,
      ino: shmSt.ino,
      size: shmSt.size,
      mtimeNs: shmSt.mtimeNs,
      ctimeNs: shmSt.ctimeNs,
      headerHex: shmHeader.hex,
    },
  };
}

/**
 * `main`(+SQLite 100B 헤더), `-wal`(+32B 헤더), `-shm`(+136B 헤더), `-journal`의 스냅샷 지문을 계측한다.
 * - `order === 'before'`: `main` → `-wal` → `-shm` 순서
 * - `order === 'after'`: `-wal` → `-shm` → `main` 역순 샌드위치로 체크포인트+종료 경합을 100% 탐지한다.
 */
function captureDbFingerprint(
  absDbPath: string,
  options: {
    order: 'before' | 'after';
    onAfterSidecarProbeForTest?: () => void;
  },
): FingerprintCaptureResult {
  if (options.order === 'before') {
    const mainRes = captureMainFingerprint(absDbPath);
    if (mainRes.kind !== 'ok') return mainRes;

    const sidecarRes = captureSidecarFingerprints(absDbPath);
    if (sidecarRes.kind !== 'ok') return sidecarRes;

    return {
      kind: 'ok',
      mode: sidecarRes.mode,
      fingerprint: {
        main: mainRes.main,
        wal: sidecarRes.wal,
        shm: sidecarRes.shm,
      },
    };
  }

  // order === 'after': 반드시 -wal → -shm → main 역순 계측
  const sidecarRes = captureSidecarFingerprints(absDbPath);
  if (sidecarRes.kind !== 'ok') return sidecarRes;

  options.onAfterSidecarProbeForTest?.();

  const mainRes = captureMainFingerprint(absDbPath);
  if (mainRes.kind !== 'ok') return mainRes;

  return {
    kind: 'ok',
    mode: sidecarRes.mode,
    fingerprint: {
      main: mainRes.main,
      wal: sidecarRes.wal,
      shm: sidecarRes.shm,
    },
  };
}

function isSameFileFingerprint(a: FileFingerprint | null, b: FileFingerprint | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.headerHex === b.headerHex
  );
}

function isSameDbFingerprint(a: DbSnapshotFingerprint, b: DbSnapshotFingerprint): boolean {
  return (
    isSameFileFingerprint(a.main, b.main) &&
    isSameFileFingerprint(a.wal, b.wal) &&
    isSameFileFingerprint(a.shm, b.shm)
  );
}

/**
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` fd로 `srcPath`를 크기 상한 내에서 읽어 private 임시 경로 `dstPath`에 복사한다.
 */
function copyFileBoundedNoFollow(
  srcPath: string,
  dstPath: string,
  expected: FileFingerprint,
  maxBytes: number,
): CopySnapshotFileResult {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(srcPath, flags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return { kind: 'vanished' };
    return { kind: 'error' };
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { kind: 'error' };
    if (st.dev !== expected.dev || st.ino !== expected.ino) {
      return { kind: 'inode_mismatch' };
    }
    if (st.size < 0n || st.size > BigInt(maxBytes)) {
      return { kind: 'too_large' };
    }

    const maxReadable = maxBytes + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const scratch = Buffer.allocUnsafe(SNAPSHOT_COPY_CHUNK_BYTES);
    while (totalRead < maxReadable) {
      const toRead = Math.min(SNAPSHOT_COPY_CHUNK_BYTES, maxReadable - totalRead);
      const n = readSync(fd, scratch, 0, toRead, totalRead);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        return { kind: 'too_large' };
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }

    const combined = totalRead === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, totalRead);
    writeFileSync(dstPath, combined, { mode: 0o600 });
    return { kind: 'ok' };
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') return { kind: 'vanished' };
    return { kind: 'error' };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function toFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toNonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function toNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function normalizeOrderId(id: string): string {
  return id.replace(/^0+(?=\d)/, '');
}

/** `server/kis.ts:12` KIS 주문번호 계약(1~10자리 양의 숫자 문자열). */
function isValidKisBrokerId(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,10}$/.test(value) && Number(value) > 0;
}

/** `server/kis.ts:13` KIS 기관번호 계약(1~5자리 양의 숫자 문자열). */
function isValidKisOrganization(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,5}$/.test(value) && Number(value) > 0;
}

function peekNormalizedBrokerId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value) && Number(value) > 0) {
    return normalizeOrderId(value);
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return normalizeOrderId(String(value));
  }
  return undefined;
}

function parseAuditTimestampMs(value: unknown): number {
  if (typeof value !== 'string' || !ISO_OFFSET_DATETIME_RE.test(value.trim())) {
    return -Infinity;
  }
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : -Infinity;
}

function makeMissingResponse(reason: string | null = null): PaperFeedbackResponse {
  return {
    state: 'missing',
    reason,
    accountCount: 0,
    summary: null,
    recentSessions: [],
  };
}

function makeEmptyResponse(accountCount = 0): PaperFeedbackResponse {
  return {
    state: 'empty',
    reason: null,
    accountCount,
    summary: null,
    recentSessions: [],
  };
}

function makeErrorResponse(reason: string): PaperFeedbackResponse {
  return {
    state: 'error',
    reason,
    accountCount: 0,
    summary: null,
    recentSessions: [],
  };
}

function queryExistingTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
    name?: unknown;
  }>;
  const set = new Set<string>();
  for (const row of rows) {
    if (typeof row.name === 'string') {
      set.add(row.name);
    }
  }
  return set;
}

function hasTableColumns(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
  tableName: string,
  requiredColumns: readonly string[],
): boolean {
  if (!tables.has(tableName)) return false;
  const cols = new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name?: unknown }>).map((c) =>
      typeof c.name === 'string' ? c.name : '',
    ),
  );
  return requiredColumns.every((col) => cols.has(col));
}

function parseActivityTimestampMs(ts: unknown, day: unknown): number {
  if (typeof ts === 'string' && ts.trim().length > 0) {
    const ms = Date.parse(ts.trim());
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof day === 'string' && ISO_DAY_RE.test(day.trim())) {
    const ms = Date.parse(`${day.trim()}T00:00:00.000+09:00`);
    if (Number.isFinite(ms)) return ms;
  }
  return -Infinity;
}

/**
 * 존재하는 모든 autopilot 테이블에서 비계정 센티널(`'unconfigured'` 등)을 배제한 뒤
 * 계정별 최신 활동 시각을 통합 비교해 가장 최근 활동한 대표 1개 계정과 유효 고유 계정 수를 산출한다.
 */
function collectAccountStats(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
): { accountCount: number; targetAccount: string | null } {
  const accountActivity = new Map<string, { latestMs: number; latestDay: string }>();

  const recordActivity = (accountRaw: unknown, tsRaw: unknown, dayRaw: unknown): void => {
    if (!isValidLedgerAccountKey(accountRaw)) return;
    const ms = parseActivityTimestampMs(tsRaw, dayRaw);
    const dayStr = typeof dayRaw === 'string' && ISO_DAY_RE.test(dayRaw) ? dayRaw : '';
    const prev = accountActivity.get(accountRaw);
    if (!prev) {
      accountActivity.set(accountRaw, { latestMs: ms, latestDay: dayStr });
      return;
    }
    if (ms > prev.latestMs || (ms === prev.latestMs && dayStr > prev.latestDay)) {
      accountActivity.set(accountRaw, { latestMs: ms, latestDay: dayStr });
    }
  };

  const activityQueries: Array<{ table: string; sql: string }> = [
    {
      table: 'autopilot_daily_close',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_daily_close GROUP BY account',
    },
    {
      table: 'autopilot_claims',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_claims GROUP BY account',
    },
    {
      table: 'autopilot_positions',
      sql: 'SELECT account, MAX(updated_at) AS ts, NULL AS max_day FROM autopilot_positions GROUP BY account',
    },
    {
      table: 'autopilot_signal_books',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_signal_books GROUP BY account',
    },
    {
      table: 'autopilot_loss_latch',
      sql: 'SELECT account, MAX(updated_at) AS ts, MAX(day) AS max_day FROM autopilot_loss_latch GROUP BY account',
    },
    {
      table: 'autopilot_events',
      sql: 'SELECT account, MAX(created_at) AS ts, MAX(day) AS max_day FROM autopilot_events GROUP BY account',
    },
  ];

  for (const q of activityQueries) {
    if (!tables.has(q.table)) continue;
    const rows = db.prepare(q.sql).all() as Array<{
      account?: unknown;
      ts?: unknown;
      max_day?: unknown;
    }>;
    for (const row of rows) {
      recordActivity(row.account, row.ts, row.max_day);
    }
  }

  let targetAccount: string | null = null;
  let bestMs = -Infinity;
  let bestDay = '';

  for (const [account, info] of accountActivity.entries()) {
    if (
      targetAccount === null ||
      info.latestMs > bestMs ||
      (info.latestMs === bestMs && info.latestDay > bestDay) ||
      (info.latestMs === bestMs && info.latestDay === bestDay && account > targetAccount)
    ) {
      targetAccount = account;
      bestMs = info.latestMs;
      bestDay = info.latestDay;
    }
  }

  return {
    accountCount: accountActivity.size,
    targetAccount,
  };
}

/**
 * `server/order-history.ts:195-331`과 동일한 유일 일치(unambiguous) 규칙으로
 * `paper_audit` 대조 근거에서 체결금액(`fillAmount`)을 추출한다.
 * - `order.side` 누락/손상, `claim.side` 불일치, 복수 일치, 미일치, `paper_orders.body.fillAmount` 단독 값은 모두 배제한다.
 */
function extractUniqueAuditFillAmount(
  selectAuditsStmt: ReturnType<DatabaseSync['prepare']> | null,
  requestId: string,
  order: Record<string, unknown>,
  orderQty: number,
  orderFilled: number,
  orderPrice: number | null,
  orderSide: 'buy' | 'sell' | null,
): number | null {
  if (!selectAuditsStmt || orderFilled <= 0 || orderPrice === null || orderSide === null) {
    return null;
  }

  const rawBrokerId = order.brokerId;
  const rawOrganization = order.organization;
  const tradeDate = typeof order.tradeDate === 'string' ? order.tradeDate : '';
  const code = typeof order.code === 'string' ? order.code : '';
  const status = typeof order.status === 'string' ? order.status : '';
  const remaining = toFiniteNumberOrNull(order.remaining);
  const rawOrderType = order.orderType;

  const hasValidBrokerId = isValidKisBrokerId(rawBrokerId);
  const hasValidOrg = rawOrganization === undefined || isValidKisOrganization(rawOrganization);
  const hasValidOrderType = rawOrderType === undefined || rawOrderType === 'market';

  if (
    !hasValidBrokerId ||
    !hasValidOrg ||
    !hasValidOrderType ||
    tradeDate.length === 0 ||
    code.length === 0 ||
    remaining === null ||
    !MATCHABLE_ORDER_STATUSES.has(status)
  ) {
    return null;
  }

  const targetBrokerId = normalizeOrderId(rawBrokerId);
  const targetOrg = isValidKisOrganization(rawOrganization)
    ? normalizeOrderId(rawOrganization)
    : undefined;
  const targetOrderType = rawOrderType === 'market' ? 'market' : 'limit';

  const auditRows = selectAuditsStmt.all(requestId) as Array<{ body?: unknown }>;
  for (const auditRow of auditRows) {
    const envelope = parseJsonObjectSafe(auditRow.body);
    if (!envelope) continue;

    if (
      typeof envelope.action !== 'string' ||
      !MATCHABLE_AUDIT_ACTIONS.has(envelope.action) ||
      typeof envelope.after !== 'string' ||
      !MATCHABLE_ORDER_STATUSES.has(envelope.after) ||
      !isPlainRecord(envelope.evidence)
    ) {
      continue;
    }

    const evidence = envelope.evidence;
    if (evidence.tradeDate !== tradeDate) continue;
    if (!Number.isFinite(parseAuditTimestampMs(evidence.observedAt))) continue;
    if (!Array.isArray(evidence.orders)) continue;

    let matched: Record<string, unknown> | undefined;
    let ambiguous = false;

    for (const rawCand of evidence.orders) {
      if (!isPlainRecord(rawCand)) continue;
      if (
        rawCand.date !== tradeDate ||
        rawCand.code !== code ||
        peekNormalizedBrokerId(rawCand.brokerId) !== targetBrokerId
      ) {
        continue;
      }

      if (
        targetOrg !== undefined &&
        isValidKisOrganization(rawCand.organization) &&
        normalizeOrderId(rawCand.organization) !== targetOrg
      ) {
        continue;
      }

      if (matched !== undefined) {
        ambiguous = true;
        break;
      }

      if (!isValidKisBrokerId(rawCand.brokerId)) {
        ambiguous = true;
        break;
      }

      const candOrg = rawCand.organization;
      const orgMatches =
        targetOrg === undefined
          ? candOrg === undefined || isValidKisOrganization(candOrg)
          : isValidKisOrganization(candOrg) && normalizeOrderId(candOrg) === targetOrg;

      const candOrderType =
        rawCand.orderType === undefined
          ? 'limit'
          : rawCand.orderType === 'market' || rawCand.orderType === 'limit'
            ? rawCand.orderType
            : '__invalid__';

      if (
        !orgMatches ||
        rawCand.side !== orderSide ||
        rawCand.qty !== orderQty ||
        rawCand.filled !== orderFilled ||
        rawCand.remaining !== remaining ||
        rawCand.price !== orderPrice ||
        candOrderType !== targetOrderType
      ) {
        ambiguous = true;
        break;
      }

      matched = rawCand;
    }

    if (!ambiguous && matched !== undefined) {
      const fillAmount = matched.fillAmount;
      if (
        typeof fillAmount === 'number' &&
        Number.isSafeInteger(fillAmount) &&
        fillAmount > 0
      ) {
        return fillAmount;
      }
    }
  }

  return null;
}

function readPaperFeedbackFromHandle(db: DatabaseSync): PaperFeedbackResponse {
  let inReadTx = false;
  try {
    db.exec('BEGIN');
    inReadTx = true;

    const tables = queryExistingTables(db);
    const hasAnyAutopilotTable = AUTOPILOT_CORE_TABLES.some((t) => tables.has(t));
    if (!hasAnyAutopilotTable) {
      return makeMissingResponse('AUTOPILOT_TABLES_MISSING');
    }

    const { accountCount, targetAccount } = collectAccountStats(db, tables);
    if (!targetAccount || accountCount === 0) {
      return makeEmptyResponse(0);
    }

    const hasPaperAudit = hasTableColumns(db, tables, 'paper_audit', ['request_id', 'body']);
    const selectAuditsStmt = hasPaperAudit
      ? db.prepare('SELECT body FROM paper_audit WHERE request_id = ? ORDER BY rowid DESC')
      : null;

    const hasBrokerExecutions = hasTableColumns(db, tables, 'broker_executions', [
      'id',
      'account_fingerprint',
      'request_id',
      'trade_date',
      'organization',
      'broker_id',
      'code',
      'side',
      'asset_kind',
      'order_type',
      'order_price',
      'cum_filled_qty',
      'cum_filled_amt_won',
      'decision_quote_price',
      'decision_quote_source',
      'observed_at',
    ]);
    const hasBrokerExecMidCol =
      hasBrokerExecutions &&
      hasTableColumns(db, tables, 'broker_executions', ['decision_mid_price']);
    const selectLatestExecutionStmt = hasBrokerExecutions
      ? db.prepare(
          `SELECT account_fingerprint, trade_date, organization, broker_id, code, side, asset_kind,
                  order_type, order_price, cum_filled_qty, cum_filled_amt_won,
                  decision_quote_price, decision_quote_source,
                  ${hasBrokerExecMidCol ? 'decision_mid_price' : 'NULL AS decision_mid_price'}
           FROM broker_executions
           WHERE request_id = ?
           ORDER BY cum_filled_qty DESC, id DESC
           LIMIT 1`,
        )
      : null;

    // 1. 주문·체결률 & 2. 체결가-지정가 괴리 & 3. 실현 슬리피지·B군 마찰 비교
    let claimsCount = 0;
    let matchedOrdersCount = 0;
    let filledOrdersCount = 0;
    let partialOrOpenOrdersCount = 0;
    let rejectedOrCancelledOrdersCount = 0;
    let totalRequestedQty = 0;
    let totalFilledQty = 0;

    let limitDeviationBpsSum = 0;
    let limitDeviationSampleCount = 0;
    let filledWithPositiveQtyCount = 0;
    let filledWithFillAmountCount = 0;
    let unmeasuredFilledOrdersCount = 0;
    const slippageSamples: RealizedSlippageSample[] = [];

    if (tables.has('autopilot_claims')) {
      const hasPaperOrders = tables.has('paper_orders');
      const hasPaperOrdersArchive = tables.has('paper_orders_archive');
      const ordersSubquery =
        hasPaperOrders && hasPaperOrdersArchive
          ? '(SELECT request_id, body FROM paper_orders UNION ALL SELECT request_id, body FROM paper_orders_archive)'
          : hasPaperOrders
            ? 'paper_orders'
            : hasPaperOrdersArchive
              ? 'paper_orders_archive'
              : null;
      const sql = ordersSubquery
        ? `SELECT c.request_id, c.side, c.intent, c.status AS claim_status, p.body AS order_body
           FROM autopilot_claims c
           LEFT JOIN ${ordersSubquery} p ON p.request_id = c.request_id
           WHERE c.account = ?`
        : `SELECT c.request_id, c.side, c.intent, c.status AS claim_status, NULL AS order_body
           FROM autopilot_claims c
           WHERE c.account = ?`;

      const rows = db.prepare(sql).all(targetAccount) as Array<{
        request_id?: unknown;
        side?: unknown;
        intent?: unknown;
        claim_status?: unknown;
        order_body?: unknown;
      }>;

      claimsCount = rows.length;
      for (const row of rows) {
        const order = parseJsonObjectSafe(row.order_body);
        if (!order) continue;

        matchedOrdersCount += 1;
        const requestId =
          typeof order.requestId === 'string' && order.requestId.length > 0
            ? order.requestId
            : typeof row.request_id === 'string'
              ? row.request_id
              : '';
        const qty = toNonNegNumber(order.qty);
        const filled = toNonNegNumber(order.filled);
        const orderPrice = toFiniteNumberOrNull(order.price);
        const status =
          typeof order.status === 'string'
            ? order.status
            : typeof row.claim_status === 'string'
              ? row.claim_status
              : '';

        // 엄격 side 검증: paper_orders.body.side와 autopilot_claims.side가 모두 'buy'|'sell'이고 일치할 때만 허용
        const strictOrderSide: 'buy' | 'sell' | null =
          order.side === 'buy' || order.side === 'sell' ? order.side : null;
        const strictClaimSide: 'buy' | 'sell' | null =
          row.side === 'buy' || row.side === 'sell' ? row.side : null;
        const validConsistentSide: 'buy' | 'sell' | null =
          strictOrderSide !== null &&
          strictClaimSide !== null &&
          strictOrderSide === strictClaimSide
            ? strictOrderSide
            : null;

        totalRequestedQty += qty;
        totalFilledQty += filled;

        const isFilled = status === 'filled' || (qty > 0 && filled >= qty);
        if (isFilled) {
          filledOrdersCount += 1;
        } else if (status === 'rejected' || status === 'cancelled') {
          rejectedOrCancelledOrdersCount += 1;
        } else if (
          status === 'partial' ||
          status === 'accepted' ||
          status === 'sending' ||
          status === 'unknown'
        ) {
          partialOrOpenOrdersCount += 1;
        }

        if (filled > 0) {
          filledWithPositiveQtyCount += 1;

          // broker_executions에 행이 존재하는 주문은 broker_executions 최종 누적 스냅샷만 단일 조회원으로 사용 (paper_audit 역스캔 혼합 금지)
          const latestExecRow =
            selectLatestExecutionStmt && requestId.length > 0
              ? (selectLatestExecutionStmt.get(requestId) as Record<string, unknown> | undefined)
              : undefined;

          if (latestExecRow !== undefined) {
            const execAccount =
              typeof latestExecRow.account_fingerprint === 'string'
                ? latestExecRow.account_fingerprint
                : '';
            const execCode = typeof latestExecRow.code === 'string' ? latestExecRow.code : '';
            const execSide: 'buy' | 'sell' | null =
              latestExecRow.side === 'buy' || latestExecRow.side === 'sell'
                ? latestExecRow.side
                : null;
            const execAssetKind: ExecutionAssetKind =
              latestExecRow.asset_kind === 'etf'
                ? 'etf'
                : latestExecRow.asset_kind === 'stock'
                  ? 'stock'
                  : 'unknown';
            const execOrderType =
              latestExecRow.order_type === 'market'
                ? 'market'
                : latestExecRow.order_type === 'limit'
                  ? 'limit'
                  : null;
            const execOrderPrice = toFiniteNumberOrNull(latestExecRow.order_price);
            const execCumQty =
              typeof latestExecRow.cum_filled_qty === 'number' &&
              Number.isSafeInteger(latestExecRow.cum_filled_qty) &&
              latestExecRow.cum_filled_qty > 0
                ? latestExecRow.cum_filled_qty
                : null;
            const execCumAmt =
              typeof latestExecRow.cum_filled_amt_won === 'number' &&
              Number.isSafeInteger(latestExecRow.cum_filled_amt_won) &&
              latestExecRow.cum_filled_amt_won > 0
                ? latestExecRow.cum_filled_amt_won
                : null;
            const execDecisionPrice =
              typeof latestExecRow.decision_quote_price === 'number' &&
              Number.isSafeInteger(latestExecRow.decision_quote_price) &&
              latestExecRow.decision_quote_price > 0
                ? latestExecRow.decision_quote_price
                : null;
            const execDecisionSource =
              typeof latestExecRow.decision_quote_source === 'string'
                ? latestExecRow.decision_quote_source
                : null;
            const execDecisionMidPrice =
              typeof latestExecRow.decision_mid_price === 'number' &&
              Number.isFinite(latestExecRow.decision_mid_price) &&
              latestExecRow.decision_mid_price > 0
                ? latestExecRow.decision_mid_price
                : typeof order.decisionMidPrice === 'number' &&
                    Number.isFinite(order.decisionMidPrice) &&
                    order.decisionMidPrice > 0
                  ? order.decisionMidPrice
                  : null;

            const orderCode = typeof order.code === 'string' ? order.code : '';
            const expectedOrderType = order.orderType === 'market' ? 'market' : 'limit';
            const isConsistentExecRow =
              validConsistentSide !== null &&
              execAccount === targetAccount &&
              execSide === validConsistentSide &&
              execCode === orderCode &&
              execOrderType === expectedOrderType &&
              execCumQty !== null &&
              execCumAmt !== null &&
              execCumQty === filled &&
              status !== 'unknown';

            if (isConsistentExecRow && execCumQty !== null && execCumAmt !== null && validConsistentSide !== null) {
              filledWithFillAmountCount += 1;

              if (
                orderPrice !== null &&
                orderPrice > 0 &&
                expectedOrderType === 'limit' &&
                (execOrderPrice === null || execOrderPrice === orderPrice)
              ) {
                const avgFillPrice = execCumAmt / execCumQty;
                if (Number.isFinite(avgFillPrice) && avgFillPrice > 0) {
                  const deviationBps =
                    validConsistentSide === 'buy'
                      ? ((avgFillPrice - orderPrice) / orderPrice) * 10_000
                      : ((orderPrice - avgFillPrice) / orderPrice) * 10_000;
                  if (Number.isFinite(deviationBps)) {
                    limitDeviationBpsSum += deviationBps;
                    limitDeviationSampleCount += 1;
                  }
                }
              }

              if (
                execDecisionPrice !== null &&
                isTouchQuoteSourceForSide(validConsistentSide, execDecisionSource)
              ) {
                slippageSamples.push({
                  side: validConsistentSide,
                  assetKind: execAssetKind,
                  filledQty: execCumQty,
                  filledAmtWon: execCumAmt,
                  decisionQuotePrice: execDecisionPrice,
                  decisionQuoteSource: execDecisionSource,
                  decisionMidPrice: execDecisionMidPrice,
                });
              } else {
                unmeasuredFilledOrdersCount += 1;
              }
            } else {
              unmeasuredFilledOrdersCount += 1;
            }
          } else {
            // broker_executions 미존재 구형 레거시 주문에 한해서만 paper_audit 유일 일치 폴백 사용
            const auditFillAmount =
              requestId.length > 0 && validConsistentSide !== null
                ? extractUniqueAuditFillAmount(
                    selectAuditsStmt,
                    requestId,
                    order,
                    qty,
                    filled,
                    orderPrice,
                    validConsistentSide,
                  )
                : null;

            if (auditFillAmount !== null && auditFillAmount > 0 && validConsistentSide !== null) {
              filledWithFillAmountCount += 1;
              // 시장가(price === 0 또는 orderType === 'market')는 지정가 괴리 표본에서 제외
              if (orderPrice !== null && orderPrice > 0 && order.orderType !== 'market') {
                const avgFillPrice = auditFillAmount / filled;
                if (Number.isFinite(avgFillPrice) && avgFillPrice > 0) {
                  const deviationBps =
                    validConsistentSide === 'buy'
                      ? ((avgFillPrice - orderPrice) / orderPrice) * 10_000
                      : ((orderPrice - avgFillPrice) / orderPrice) * 10_000;
                  if (Number.isFinite(deviationBps)) {
                    limitDeviationBpsSum += deviationBps;
                    limitDeviationSampleCount += 1;
                  }
                }
              }
            }
            unmeasuredFilledOrdersCount += 1;
          }
        }
      }
    }

    const qtyFillRate =
      totalRequestedQty > 0 ? roundTo(totalFilledQty / totalRequestedQty, 4) : null;
    const avgLimitDeviationBps =
      limitDeviationSampleCount > 0
        ? roundTo(limitDeviationBpsSum / limitDeviationSampleCount, 2)
        : null;
    const fillAmountCoverageRate =
      filledWithPositiveQtyCount > 0
        ? roundTo(filledWithFillAmountCount / filledWithPositiveQtyCount, 4)
        : null;

    const slippageAgg = aggregateRealizedSlippageSamples(slippageSamples);
    const hasMeasuredSlippage =
      slippageAgg.sampleCount > 0 && slippageAgg.realizedSlippageBps !== null;
    const realizedSlippageBps = hasMeasuredSlippage
      ? roundTo(slippageAgg.realizedSlippageBps!, 2)
      : null;
    const bGroupFrictionComparisonBps =
      hasMeasuredSlippage && slippageAgg.bGroupFrictionComparisonBps !== null
        ? roundTo(slippageAgg.bGroupFrictionComparisonBps, 2)
        : null;
    const slippageStatus: PaperFeedbackSlippageStatus = hasMeasuredSlippage
      ? unmeasuredFilledOrdersCount > 0
        ? 'PARTIALLY_MEASURED'
        : 'MEASURED'
      : PAPER_FEEDBACK_SLIPPAGE_STATUS;

    // 4. 일별 마감 집계 (`autopilot_daily_close`)
    let daysObserved = 0;
    let completeDays = 0;
    let unverifiedReconcileDays = 0;
    let closeOrdersCount = 0;
    let closeFilledBuyCount = 0;
    let closeFilledSellCount = 0;
    let observedPnlSum = 0;
    let completePnlDaysCount = 0;
    let latestClosingEquity: number | null = null;
    const completeClosingEquities: number[] = [];
    const parsedSessions: PaperFeedbackSessionDto[] = [];

    if (tables.has('autopilot_daily_close')) {
      const closeRows = db
        .prepare(
          'SELECT day, body FROM autopilot_daily_close WHERE account = ? ORDER BY day ASC, created_at ASC, rowid ASC',
        )
        .all(targetAccount) as Array<{ day?: unknown; body?: unknown }>;

      for (const row of closeRows) {
        const body = parseJsonObjectSafe(row.body);
        if (!body) continue;

        const dayStr =
          typeof body.day === 'string' && ISO_DAY_RE.test(body.day)
            ? body.day
            : typeof row.day === 'string' && ISO_DAY_RE.test(row.day)
              ? row.day
              : null;
        if (!dayStr) continue;

        const completeness: 'complete' | 'partial' =
          body.completeness === 'complete' ? 'complete' : 'partial';
        const closingEquity = toFiniteNumberOrNull(body.closingEquity);
        const pnlAmount = toFiniteNumberOrNull(body.pnlAmount);
        const pnlPct = toFiniteNumberOrNull(body.pnlPct);
        const ordersCount = toNonNegInt(body.ordersCount);
        const filledBuyCount = toNonNegInt(body.filledBuyCount);
        const filledSellCount = toNonNegInt(body.filledSellCount);

        daysObserved += 1;
        closeOrdersCount += ordersCount;
        closeFilledBuyCount += filledBuyCount;
        closeFilledSellCount += filledSellCount;

        if (completeness === 'complete') {
          completeDays += 1;
          if (pnlAmount !== null) {
            observedPnlSum += pnlAmount;
            completePnlDaysCount += 1;
          }
          // 0원 종가(전액 손실 100% 낙폭)를 포함하도록 closingEquity >= 0 허용
          if (closingEquity !== null && closingEquity >= 0) {
            latestClosingEquity = closingEquity;
            completeClosingEquities.push(closingEquity);
          } else {
            unverifiedReconcileDays += 1;
          }
        } else {
          unverifiedReconcileDays += 1;
        }

        parsedSessions.push({
          day: dayStr,
          completeness,
          closingEquity,
          pnlAmount,
          pnlPct,
          ordersCount,
          filledBuyCount,
          filledSellCount,
        });
      }
    }

    const partialDays = Math.max(0, daysObserved - completeDays);
    const closeOrderFillRate =
      closeOrdersCount > 0
        ? roundTo((closeFilledBuyCount + closeFilledSellCount) / closeOrdersCount, 4)
        : null;
    const observedDailyPnlSum =
      completePnlDaysCount > 0 ? roundTo(observedPnlSum, 2) : null;

    let observedPeakToTroughDrawdownPct: number | null = null;
    if (completeClosingEquities.length >= 2) {
      let peak = completeClosingEquities[0]!;
      let maxDdPct = 0;
      for (const eq of completeClosingEquities) {
        if (eq > peak) {
          peak = eq;
        } else if (peak > 0) {
          const ddPct = ((peak - eq) / peak) * 100;
          if (ddPct > maxDdPct) {
            maxDdPct = ddPct;
          }
        }
      }
      observedPeakToTroughDrawdownPct = roundTo(maxDdPct, 4);
    }

    const sampleFirstDay = parsedSessions.length > 0 ? parsedSessions[0]!.day : null;
    const sampleLastDay =
      parsedSessions.length > 0 ? parsedSessions[parsedSessions.length - 1]!.day : null;
    const recentSessions = parsedSessions
      .slice(-PAPER_FEEDBACK_RECENT_SESSIONS_LIMIT)
      .reverse();

    // 5. 리스크·스튜디오 브리지·이벤트 텔레메트리
    let currentPositionsCount = 0;
    if (tables.has('autopilot_positions')) {
      const posRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM autopilot_positions WHERE account = ?')
        .get(targetAccount) as { cnt?: unknown } | undefined;
      currentPositionsCount = toNonNegInt(posRow?.cnt);
    }

    let lossLatchTriggeredDays = 0;
    if (tables.has('autopilot_loss_latch')) {
      const latchRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM autopilot_loss_latch WHERE account = ? AND locked = 1')
        .get(targetAccount) as { cnt?: unknown } | undefined;
      lossLatchTriggeredDays = toNonNegInt(latchRow?.cnt);
    }

    const uniqueStudioCandidateIds = new Set<string>();
    const uniqueStudioEvidenceSymbols = new Set<string>();
    let studioBridgedReflectionsCount = 0;
    let maxDailyStudioCandidatesUsed = 0;

    if (tables.has('autopilot_signal_books')) {
      const bookRows = db
        .prepare('SELECT body FROM autopilot_signal_books WHERE account = ?')
        .all(targetAccount) as Array<{ body?: unknown }>;

      for (const row of bookRows) {
        const book = parseJsonObjectSafe(row.body);
        if (!book) continue;

        if (
          typeof book.studioCandidatesUsed === 'number' &&
          Number.isFinite(book.studioCandidatesUsed) &&
          book.studioCandidatesUsed > 0
        ) {
          const cnt = Math.floor(book.studioCandidatesUsed);
          studioBridgedReflectionsCount += cnt;
          if (cnt > maxDailyStudioCandidatesUsed) {
            maxDailyStudioCandidatesUsed = cnt;
          }
        } else if (Array.isArray(book.studioCandidatesUsed)) {
          let dailyCount = 0;
          for (const item of book.studioCandidatesUsed) {
            if (typeof item === 'string' && item.trim().length > 0) {
              uniqueStudioCandidateIds.add(item.trim());
              dailyCount += 1;
            }
          }
          studioBridgedReflectionsCount += dailyCount;
          if (dailyCount > maxDailyStudioCandidatesUsed) {
            maxDailyStudioCandidatesUsed = dailyCount;
          }
        }

        if (Array.isArray(book.candidates)) {
          for (const cand of book.candidates) {
            if (!isPlainRecord(cand)) continue;
            const evidence = isPlainRecord(cand.studioEvidence) ? cand.studioEvidence : null;
            if (!evidence) continue;
            if (typeof evidence.candidateId === 'string' && evidence.candidateId.trim().length > 0) {
              uniqueStudioCandidateIds.add(evidence.candidateId.trim());
            }
            if (typeof cand.code === 'string' && /^\d{6}$/.test(cand.code)) {
              uniqueStudioEvidenceSymbols.add(cand.code);
            }
          }
        }
      }
    }

    const studioBridgedCandidatesCount =
      uniqueStudioCandidateIds.size > 0
        ? uniqueStudioCandidateIds.size
        : maxDailyStudioCandidatesUsed;
    const studioEvidenceSymbolsCount = uniqueStudioEvidenceSymbols.size;

    const recentEventCountsByType: Record<string, number> = {};
    if (tables.has('autopilot_events')) {
      const eventRows = db
        .prepare(
          'SELECT body FROM autopilot_events WHERE account = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
        )
        .all(targetAccount, PAPER_FEEDBACK_EVENTS_LIMIT) as Array<{ body?: unknown }>;

      for (const row of eventRows) {
        const ev = parseJsonObjectSafe(row.body);
        if (!ev) continue;
        const kind = typeof ev.kind === 'string' ? ev.kind.trim() : '';
        if (SAFE_EVENT_KIND_RE.test(kind)) {
          recentEventCountsByType[kind] = (recentEventCountsByType[kind] ?? 0) + 1;
        }
      }
    }

    return {
      state: 'ok',
      reason: null,
      accountCount,
      summary: {
        claimsCount,
        matchedOrdersCount,
        filledOrdersCount,
        partialOrOpenOrdersCount,
        rejectedOrCancelledOrdersCount,
        totalRequestedQty,
        totalFilledQty,
        qtyFillRate,
        closeOrdersCount,
        closeFilledBuyCount,
        closeFilledSellCount,
        closeOrderFillRate,
        unverifiedReconcileDays,
        avgLimitDeviationBps,
        limitDeviationSampleCount,
        fillAmountCoverageRate,
        realizedSlippageBps,
        slippageStatus,
        bGroupFrictionComparisonBps,
        daysObserved,
        completeDays,
        partialDays,
        observedDailyPnlSum,
        latestClosingEquity,
        observedPeakToTroughDrawdownPct,
        sampleFirstDay,
        sampleLastDay,
        isCashFlowAdjusted: false,
        currentPositionsCount,
        lossLatchTriggeredDays,
        studioBridgedCandidatesCount,
        studioBridgedReflectionsCount,
        studioEvidenceSymbolsCount,
        recentEventCountsByType,
        eventsTruncatedLimit: PAPER_FEEDBACK_EVENTS_LIMIT,
      },
      recentSessions,
    };
  } finally {
    if (inReadTx) {
      try {
        db.exec('COMMIT');
      } catch {
        // 읽기 전용 트랜잭션 종료 예외 무시
      }
    }
    db.close();
  }
}

/**
 * `workspace.sqlite`에서 `/paper` 자율 모의매매 체결·마감 피드백을
 * 사이드카 0바이트 무생성 + 스냅샷 전후 지문 대조로 안전하게 집계해 반환한다.
 */
export function readPaperFeedback(options: ReadPaperFeedbackOptions): PaperFeedbackResponse {
  const rawWsPath = typeof options.workspaceDbPath === 'string' ? options.workspaceDbPath.trim() : '';
  if (rawWsPath.length === 0 || rawWsPath === ':memory:') {
    return makeMissingResponse('IN_MEMORY_WORKSPACE');
  }

  const absDbPath = path.resolve(rawWsPath);

  for (let attempt = 1; attempt <= MAX_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const before = captureDbFingerprint(absDbPath, { order: 'before' });
    if (before.kind === 'missing') {
      return makeMissingResponse(before.reason);
    }
    if (before.kind === 'error') {
      return makeErrorResponse(before.reason);
    }
    if (before.kind === 'transient_race') {
      if (attempt < MAX_SNAPSHOT_ATTEMPTS) continue;
      return makeErrorResponse('DB_SNAPSHOT_CHANGED');
    }

    options.onAfterBeforeProbe?.(attempt, before.mode);

    // 분기 A: 완전 무사이드카 DB → ?immutable=1 + readOnly로 읽고 사후 역순 지문(-wal → -shm → main) 일치 확인
    if (before.mode === 'sidecar_free') {
      let result: PaperFeedbackResponse;
      try {
        const immutableUri = `${pathToFileURL(absDbPath).href}?immutable=1`;
        const db = new DatabaseSync(immutableUri, { readOnly: true });
        result = readPaperFeedbackFromHandle(db);
      } catch {
        const recheck = captureDbFingerprint(absDbPath, { order: 'after' });
        if (
          attempt < MAX_SNAPSHOT_ATTEMPTS &&
          (recheck.kind === 'transient_race' ||
            (recheck.kind === 'ok' &&
              (recheck.mode !== 'sidecar_free' ||
                !isSameDbFingerprint(before.fingerprint, recheck.fingerprint))))
        ) {
          continue;
        }
        if (recheck.kind === 'error') {
          return makeErrorResponse(recheck.reason);
        }
        return makeErrorResponse('DB_SNAPSHOT_CHANGED');
      }

      options.onBeforeAfterFingerprint?.(attempt, 'sidecar_free');
      const after = captureDbFingerprint(absDbPath, {
        order: 'after',
        onAfterSidecarProbeForTest: () =>
          options.onAfterAfterSidecarProbe?.(attempt, 'sidecar_free'),
      });
      if (
        after.kind === 'ok' &&
        after.mode === 'sidecar_free' &&
        isSameDbFingerprint(before.fingerprint, after.fingerprint)
      ) {
        return result;
      }
      // 읽기 도중 writer가 WAL 생성·커밋·체크포인트 → 오래된 스냅샷 폐기 후 1회 재시도
      if (attempt < MAX_SNAPSHOT_ATTEMPTS) {
        continue;
      }
      return makeErrorResponse('DB_SNAPSHOT_CHANGED');
    }

    // 분기 B: WAL+SHM 완비 활성 DB → liveDir에 SQLite를 직접 열지 않고 private 임시 디렉터리에 격리 복사 후 조회
    const walFp = before.fingerprint.wal;
    if (!walFp) {
      return makeErrorResponse('INCOMPLETE_WAL_SIDECAR');
    }
    if (
      before.fingerprint.main.size > BigInt(MAX_SNAPSHOT_DB_BYTES) ||
      walFp.size > BigInt(MAX_SNAPSHOT_WAL_BYTES)
    ) {
      return makeErrorResponse('DB_SNAPSHOT_TOO_LARGE');
    }

    let snapDir: string;
    try {
      snapDir = mkdtempSync(path.join(tmpdir(), 'gon-stock03-paper-fb-'));
    } catch {
      return makeErrorResponse('DB_SNAPSHOT_TMP_FAILED');
    }

    let shouldRetry = false;
    try {
      const snapDbPath = path.join(snapDir, 'snapshot.sqlite');
      const snapWalPath = `${snapDbPath}-wal`;

      const mainCopy = copyFileBoundedNoFollow(
        absDbPath,
        snapDbPath,
        before.fingerprint.main,
        MAX_SNAPSHOT_DB_BYTES,
      );
      if (mainCopy.kind === 'too_large') {
        return makeErrorResponse('DB_SNAPSHOT_TOO_LARGE');
      }
      if (mainCopy.kind === 'vanished' || mainCopy.kind === 'inode_mismatch') {
        shouldRetry = true;
      } else if (mainCopy.kind !== 'ok') {
        return makeErrorResponse('DB_SNAPSHOT_COPY_FAILED');
      }

      if (!shouldRetry) {
        const walCopy = copyFileBoundedNoFollow(
          `${absDbPath}-wal`,
          snapWalPath,
          walFp,
          MAX_SNAPSHOT_WAL_BYTES,
        );
        if (walCopy.kind === 'too_large') {
          return makeErrorResponse('DB_SNAPSHOT_TOO_LARGE');
        }
        if (walCopy.kind === 'vanished' || walCopy.kind === 'inode_mismatch') {
          // 마지막 writer가 정상 종료해 -wal이 사라진 경합 → 임시 디렉터리 정리 후 분기 A(?immutable=1)로 재시도
          shouldRetry = true;
        } else if (walCopy.kind !== 'ok') {
          return makeErrorResponse('DB_SNAPSHOT_COPY_FAILED');
        }
      }

      if (!shouldRetry) {
        options.onBeforeAfterFingerprint?.(attempt, 'active_wal_shm');
        const after = captureDbFingerprint(absDbPath, {
          order: 'after',
          onAfterSidecarProbeForTest: () =>
            options.onAfterAfterSidecarProbe?.(attempt, 'active_wal_shm'),
        });
        if (
          after.kind !== 'ok' ||
          after.mode !== 'active_wal_shm' ||
          !isSameDbFingerprint(before.fingerprint, after.fingerprint)
        ) {
          shouldRetry = true;
        } else {
          // before === after 완전 일치: 임시 디렉터리의 격리 스냅샷을 열어 읽기 전용 쿼리 수행 (-shm은 임시 디렉터리 내부에서만 생성)
          try {
            const snapDb = new DatabaseSync(snapDbPath);
            return readPaperFeedbackFromHandle(snapDb);
          } catch {
            return makeErrorResponse('DB_READ_FAILED');
          }
        }
      }
    } finally {
      try {
        rmSync(snapDir, { recursive: true, force: true });
      } catch {
        // 임시 디렉터리 정리 예외 무시
      }
    }

    if (shouldRetry && attempt < MAX_SNAPSHOT_ATTEMPTS) {
      continue;
    }
    return makeErrorResponse('DB_SNAPSHOT_CHANGED');
  }

  return makeErrorResponse('DB_SNAPSHOT_CHANGED');
}
