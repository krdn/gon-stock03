/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 1) — Append-Only JSONL 정본 해시 체인 · 절단 꼬리 검역 복구 · 파생 SQLite(`journal_mode=DELETE`) 투영기.
 *
 * 핵심 불변식:
 * 1. 정본(Single Source of Truth)은 오직 `alpha-ab-v1-chain.jsonl`과 `alpha-ab-v1-bar-snapshots.jsonl`이다.
 * 2. 비정상 종료로 마지막 줄이 개행(`\n`) 전 절단된 경우에만 미완결 바이트를 `.corrupt-tail.*`로 분리 검역 복구하고,
 *    개행으로 완결된 줄의 1바이트 변조도 `HASH_TAMPER_DETECTED`로 즉시 검출·영구 중단한다.
 * 3. 파생 조회 뷰(`alpha-ab-v1.sqlite`)는 `PRAGMA journal_mode = DELETE`로 `.tmp` 스테이징 파일에 빌드하고
 *    `PRAGMA integrity_check` 통과 후 원자적 `rename`으로 교체한다 (`-wal`/`-shm` 부수 파일 0개).
 * 4. 상시 운영 원장 디렉터리(`~/.local/share/gon-stock03/data`) 및 심볼릭 링크 경로는 즉시 `UNSAFE_LEDGER_PATH`로 차단한다.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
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
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CORPORATE_ACTION_EVENT_TYPES,
  CORPORATE_ACTION_SOURCE_KINDS,
  compareAsciiLex,
  computeCorporateActionEventsSha256,
  type CorporateActionEventRecord,
  type CorporateActionEventType,
  type CorporateActionSourceKind,
} from '../quant/corporate-actions.ts';
import {
  ArtifactValidationError,
  MAX_ARTIFACT_JSON_BYTES,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaLatestScoresSnapshotV1,
} from '../quant/ai-alpha/index.ts';
import type { ResearchDailyBar } from './alpha-2024-2026-types.ts';
import type { ResearchInstrumentKind } from './alpha-2024-2026-universe.ts';
import type { ForwardWitnessDigestPayload } from './alpha-forward-paper-batch.ts';
import {
  FORWARD_ACTUAL_PORTFOLIO_IDS,
  FORWARD_CHAIN_GENESIS_PREV_SHA256,
  ForwardPaperError,
  assertFrozenConfigMatches,
  canonicalJsonSha256,
  canonicalJsonStringify,
  type ForwardActualPortfolioId,
  type ForwardAiAlphaTrackId,
  type ForwardAiAlphaTrackLedgerState,
  type ForwardAiAlphaTrackSettlement,
  type ForwardBarSnapshotRecord,
  type ForwardChainPayloadByType,
  type ForwardChainRecord,
  type ForwardChainRecordType,
  type ForwardCorporateActionBundle,
  type ForwardGateEvaluationSummary,
  type ForwardPaperAuxEvent,
  type ForwardPortfolioLedgerState,
  type ForwardRunLifecycleStatus,
  type ForwardWitnessChannelKind,
  type FrozenAlphaForwardPaperConfig,
  type IntentSealedPayload,
  type PendingCorporateActionHold,
} from './alpha-forward-paper-types.ts';

export const FORWARD_CHAIN_FILENAME = 'alpha-ab-v1-chain.jsonl';
export const FORWARD_BAR_SNAPSHOTS_FILENAME = 'alpha-ab-v1-bar-snapshots.jsonl';
export const FORWARD_SQLITE_FILENAME = 'alpha-ab-v1.sqlite';
export const FORWARD_WITNESS_RECEIPTS_FILENAME = 'witness-receipts.jsonl';
export const FORWARD_AUX_EVENTS_FILENAME = 'aux-events.jsonl';
export const FORWARD_WRITER_LOCK_FILENAME = '.writer.lock';
export const FORWARD_DUAL_BARS_SUBDIR = 'dual-bars';
export const FORWARD_BACKUPS_SUBDIR = 'backups';
export const DEFAULT_FORWARD_BACKUP_RETENTION_COUNT = 60;

/** M-2: 콜드 패스 읽기 전용 조회 시 정본 체인 파일 최대 허용 크기 (32 MiB). */
export const MAX_FORWARD_CHAIN_READ_BYTES = 32 * 1024 * 1024;
/** M-2: 읽기 전용 JSONL 말단 절단 검사 시 단일 미완결 줄 최대 역방향 스캔 상한 (4 MiB). */
export const MAX_FORWARD_TAIL_SCAN_BYTES = 4 * 1024 * 1024;
const TAIL_SCAN_CHUNK_BYTES = 64 * 1024;
const SAFE_RDONLY_OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0) |
  (typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0);

export interface ForwardLedgerPaths {
  readonly ledgerDir: string;
  readonly chainPath: string;
  readonly barSnapshotsPath: string;
  readonly sqlitePath: string;
  readonly witnessReceiptsPath: string;
  readonly auxEventsPath: string;
  readonly writerLockPath: string;
  readonly dualBarsDir: string;
  readonly defaultBackupsDir: string;
}

export interface TailRecoveryResult {
  readonly recovered: boolean;
  readonly quarantinedBytes: number;
  readonly quarantinePath: string | null;
}

export type ReconstructedIntentWitnessStatus =
  | 'external_anchored'
  | 'external_late_reanchored'
  | 'local_only'
  | 'missing';

export interface ReconstructedIntentWitnessInfo {
  readonly status: ReconstructedIntentWitnessStatus;
  readonly receiptId: string | null;
  readonly witnessKind: ForwardWitnessChannelKind | null;
  readonly lateReanchored: boolean;
}
export interface ReconstructedForwardChainState {
  readonly runId: string;
  readonly startedDate: string;
  readonly frozenConfig: FrozenAlphaForwardPaperConfig;
  readonly configFreezeSha256: string;
  readonly headSeq: number;
  readonly headSha256: string;
  readonly status: ForwardRunLifecycleStatus;
  readonly haltReason: string | null;
  readonly latestStepIndex: number;
  readonly settledTradingDays: number;
  readonly missedSealCount: number;
  readonly consecutiveWitnessMissing: number;
  readonly totalWitnessMissing: number;
  readonly portfolios5bp: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
  readonly portfolios10bp: Readonly<Record<ForwardActualPortfolioId, ForwardPortfolioLedgerState>>;
  readonly aiAlphaPortfolios5bp?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackLedgerState>>
  >;
  readonly aiAlphaPortfolios10bp?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackLedgerState>>
  >;
  readonly latestAiAlphaSettlements?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackSettlement>>
  > | null;
  readonly latestUnsettledIntent: {
    readonly seq: number;
    readonly sealSha256: string;
    readonly payload: IntentSealedPayload;
  } | null;
  readonly settledExecDates: ReadonlySet<string>;
  readonly lastSettledExecDate: string | null;
  readonly sealedSignalDates: ReadonlySet<string>;
  readonly pendingCorporateActionHolds: ReadonlyMap<string, PendingCorporateActionHold>;
  readonly appliedCorporateActionEventIds: ReadonlySet<string>;
  readonly uncommittedPreSettlementRecords: readonly ForwardChainRecord[];
  readonly orphanPreSettlementWarnings: readonly string[];
  readonly latestGateSummary: ForwardGateEvaluationSummary | null;
  readonly witnessByIntentSeq: ReadonlyMap<number, ReconstructedIntentWitnessInfo>;
}

export interface ForwardChainVerificationReport {
  readonly valid: boolean;
  readonly errorCode: ForwardPaperError['code'] | null;
  readonly tamperedSeq: number | null;
  readonly detail: string;
  readonly recordCount: number;
  readonly headSha256: string | null;
  readonly configFreezeSha256: string | null;
  readonly chainTailRecovery: TailRecoveryResult;
  readonly snapshotTailRecovery: TailRecoveryResult;
  readonly corruptTailFiles: readonly string[];
  readonly state: ReconstructedForwardChainState | null;
  readonly records: readonly ForwardChainRecord[];
}

export interface ExternalWitnessReceiptRecord {
  readonly witnessReceiptId: string;
  readonly intentSealSha256: string;
  readonly signalDate?: string;
  readonly targetExecDate?: string;
}

export interface WitnessChainAuditReport {
  readonly valid: boolean;
  readonly missingFromChainReceipts: readonly ExternalWitnessReceiptRecord[];
  readonly corruptTailFiles: readonly string[];
  readonly detail: string;
}

function isPathInsideOrEqual(targetPath: string, baseDir: string): boolean {
  const rel = relative(resolve(baseDir), resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function assertNotSymlinkIfExists(targetPath: string, label: string): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return;
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new ForwardPaperError(
      'UNSAFE_LEDGER_PATH',
      `${label} 경로('${targetPath}')에 심볼릭 링크는 허용되지 않습니다.`,
    );
  }
}

/**
 * m-2: 루트부터 대상 경로까지 존재하는 모든 상위 조상 디렉터리 세그먼트를 순회하며
 * 끊어진 링크를 포함한 심볼릭 링크 우회를 lstatSync로 차단한다.
 */
function assertNoSymlinkAlongAncestors(targetPath: string, label: string): void {
  const abs = resolve(targetPath);
  const root = parse(abs).root;
  const rel = relative(root, abs);
  const segments = rel === '' ? [] : rel.split(/[\\/]+/).filter((seg) => seg.length > 0);
  let current = root;
  assertNotSymlinkIfExists(current, label);
  for (const seg of segments) {
    current = join(current, seg);
    let st;
    try {
      st = lstatSync(current);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new ForwardPaperError(
        'UNSAFE_LEDGER_PATH',
        `${label} 상위 또는 대상 경로('${current}')에 심볼릭 링크는 허용되지 않습니다.`,
      );
    }
  }
}

/**
 * m-2: 아직 생성되지 않은 하위 세그먼트가 있어도 가장 가까운 기존 상위 디렉터리의 realpathSync를 해석해
 * 실제 물리 경로 기준 보호 경로 침범 여부를 교차 대조한다.
 */
function resolveCanonicalTargetPath(absTarget: string): string {
  let cursor = resolve(absTarget);
  const trailing: string[] = [];
  while (true) {
    try {
      const realBase = realpathSync(cursor);
      return trailing.length === 0 ? realBase : resolve(realBase, ...trailing.reverse());
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code !== 'ENOENT') {
        throw new ForwardPaperError(
          'UNSAFE_LEDGER_PATH',
          `원장 경로('${absTarget}')의 실경로 검증에 실패했습니다.`,
        );
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolve(absTarget);
      }
      trailing.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

/**
 * 호스트 기본 모의 전진 검증 원장 디렉터리 경로(`~/.local/share/gon-stock03/paper-forward`)를 반환한다.
 * - 폴더나 파일을 생성하지 않는 순수 경로 계산 함수다.
 */
export function resolveDefaultForwardPaperLedgerDir(): string {
  return resolve(homedir(), '.local', 'share', 'gon-stock03', 'paper-forward');
}

export interface ForwardLedgerFileStatStamp {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface ForwardLedgerStatSignature {
  readonly ledgerDir: string;
  readonly cacheKey: string | null;
  readonly chainStat: ForwardLedgerFileStatStamp | null;
  readonly snapshotStat: ForwardLedgerFileStatStamp | null;
}

/**
 * S2-n1: 대시보드 뷰 경량 메모이제이션을 위해 정본 체인·일봉 스냅샷 파일의 `(dev, ino, size, mtimeMs)`(+ 나노초 `mtimeNs/ctimeNs`)와
 * 절단 꼬리 검역 파일 목록으로 구성된 읽기 전용 메타데이터 서명을 산출한다.
 * - 심볼릭 링크·보호 경로 위반(`UNSAFE_LEDGER_PATH`)은 즉시 예외를 던지며, 특수 파일(FIFO)·과대 파일(`LEDGER_FILE_OVERSIZED_OR_INVALID`)은
 *   `cacheKey: null`(캐시 우회)을 반환해 `verifyForwardPaperChain`의 무블로킹 무결성 경보 경로가 그대로 동작하게 한다.
 */
export function readForwardPaperLedgerStatSignatureReadOnly(
  ledgerDir: string,
): ForwardLedgerStatSignature {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  if (!existsSync(paths.ledgerDir)) {
    return {
      ledgerDir: paths.ledgerDir,
      cacheKey: `${paths.ledgerDir}::ABSENT`,
      chainStat: null,
      snapshotStat: null,
    };
  }

  const probeRegularStat = (
    filePath: string,
    label: string,
  ): { readonly stamp: ForwardLedgerFileStatStamp; readonly nsToken: string } | null => {
    const opened = openVerifiedRegularReadFd(filePath, label);
    if (opened === null) return null;
    try {
      const stNum = fstatSync(opened.fd);
      const stBig = fstatSync(opened.fd, { bigint: true });
      const stamp: ForwardLedgerFileStatStamp = {
        dev: Number(stNum.dev),
        ino: Number(stNum.ino),
        size: Number(stNum.size),
        mtimeMs: Number(stNum.mtimeMs),
      };
      const nsToken = `${stBig.dev.toString()}:${stBig.ino.toString()}:${stBig.size.toString()}:${stNum.mtimeMs}:${stBig.mtimeNs.toString()}:${stBig.ctimeNs.toString()}`;
      return { stamp, nsToken };
    } finally {
      closeSync(opened.fd);
    }
  };

  try {
    const chainProbe = probeRegularStat(paths.chainPath, '정본 체인 JSONL');
    const snapProbe = probeRegularStat(paths.barSnapshotsPath, '일봉 스냅샷 JSONL');
    const tails = listCorruptTailFiles(paths.ledgerDir);
    const cacheKey = `${paths.ledgerDir}::C[${chainProbe?.nsToken ?? 'NONE'}]::S[${snapProbe?.nsToken ?? 'NONE'}]::T[${tails.join(',')}]`;

    return {
      ledgerDir: paths.ledgerDir,
      cacheKey,
      chainStat: chainProbe?.stamp ?? null,
      snapshotStat: snapProbe?.stamp ?? null,
    };
  } catch (err) {
    if (
      err instanceof ForwardPaperError &&
      err.code === 'LEDGER_FILE_OVERSIZED_OR_INVALID'
    ) {
      return {
        ledgerDir: paths.ledgerDir,
        cacheKey: null,
        chainStat: null,
        snapshotStat: null,
      };
    }
    throw err;
  }
}

/**
 * 원장 디렉터리에 정본 체인(1바이트 이상), 스냅샷, 특수 파일, 또는 절단 꼬리 검역 파일이 존재하는지 완전 읽기 전용으로 확인한다.
 * - 디렉터리·파일을 단 1건도 생성하지 않는다.
 */
export function hasForwardPaperLedgerArtifactsReadOnly(ledgerDir: string): boolean {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  if (!existsSync(paths.ledgerDir)) {
    return false;
  }
  const hasFileOrSpecialArtifact = (p: string): boolean => {
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new ForwardPaperError(
          'UNSAFE_LEDGER_PATH',
          `원장 파일 경로('${p}')에 심볼릭 링크는 허용되지 않습니다.`,
        );
      }
      return !st.isFile() || st.size > 0;
    } catch (err) {
      if (err instanceof ForwardPaperError) throw err;
      const code = (err as { code?: string })?.code;
      if (code === 'ENOENT') return false;
      throw err;
    }
  };
  if (hasFileOrSpecialArtifact(paths.chainPath)) {
    return true;
  }
  if (hasFileOrSpecialArtifact(paths.barSnapshotsPath)) {
    return true;
  }
  return listCorruptTailFiles(paths.ledgerDir).length > 0;
}

/**
 * r2 & n-1: SETTLEMENT_SEALED 이전 미완결 사전 레코드의 고유 대조 키와 전체 정규화 payload 해시를 산출한다.
 */
export function computePreSettlementOrphanIdentity(rec: {
  readonly recordType: string;
  readonly payload: unknown;
}): { readonly orphanKey: string; readonly normalizedPayloadSha256: string } | null {
  if (rec.recordType === 'MISSED_SEAL_HOLD') {
    const p = rec.payload as ForwardChainPayloadByType['MISSED_SEAL_HOLD'];
    return {
      orphanKey: `MISSED_SEAL_HOLD:${p.missedTargetExecDate}`,
      normalizedPayloadSha256: canonicalJsonSha256({
        recordType: 'MISSED_SEAL_HOLD',
        payload: p,
      }),
    };
  }
  if (rec.recordType === 'CORP_ACTION_APPLIED') {
    const p = rec.payload as ForwardChainPayloadByType['CORP_ACTION_APPLIED'];
    return {
      orphanKey: `CORP_ACTION_APPLIED:${p.execDate}:${p.eventId}`,
      normalizedPayloadSha256: canonicalJsonSha256({
        recordType: 'CORP_ACTION_APPLIED',
        payload: p,
      }),
    };
  }
  if (rec.recordType === 'DIVIDEND_ACCRUED') {
    const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_ACCRUED'];
    return {
      orphanKey: `DIVIDEND_ACCRUED:${p.exDate}:${p.eventId}`,
      normalizedPayloadSha256: canonicalJsonSha256({
        recordType: 'DIVIDEND_ACCRUED',
        payload: p,
      }),
    };
  }
  if (rec.recordType === 'DIVIDEND_PAID') {
    const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_PAID'];
    return {
      orphanKey: `DIVIDEND_PAID:${p.payExecDate}:${p.eventId}:${p.code}`,
      normalizedPayloadSha256: canonicalJsonSha256({
        recordType: 'DIVIDEND_PAID',
        payload: p,
      }),
    };
  }
  return null;
}

function getProtectedLiveDirsForHome(): readonly string[] {
  const home = homedir();
  return [
    resolve(home, '.local', 'share', 'gon-stock03', 'data'),
    resolve(home, '.local', 'state', 'gon-stock03', 'backups'),
    resolve(home, '.local', 'state', 'gon-stock03', 'account-leases'),
    resolve(home, 'srv', 'gon-stock03', 'data'),
    resolve(home, 'srv', 'gon-stock03', 'active', 'data'),
  ];
}

function assertNotOverlappingProtectedLiveDirs(absPath: string, label: string): void {
  const canonicalTarget = resolveCanonicalTargetPath(absPath);
  for (const protectedDir of getProtectedLiveDirsForHome()) {
    const canonicalProtected = resolveCanonicalTargetPath(protectedDir);
    if (
      isPathInsideOrEqual(absPath, protectedDir) ||
      isPathInsideOrEqual(protectedDir, absPath) ||
      isPathInsideOrEqual(canonicalTarget, canonicalProtected) ||
      isPathInsideOrEqual(canonicalProtected, canonicalTarget)
    ) {
      throw new ForwardPaperError(
        'UNSAFE_LEDGER_PATH',
        `${label} 경로('${absPath}')가 상시 운영 보호 경로('${protectedDir}')와 중첩되어 차단되었습니다.`,
      );
    }
  }
}

/**
 * 전진 검증 원장 디렉터리가 상시 운영 원장(`~/.local/share/gon-stock03/data`) 및 KIS 락 파일과
 * 완전히 격리되어 있고 상위 조상까지 심볼릭 링크가 아닌지 검증한 뒤 표준 파일 경로 묶음을 반환한다.
 */
export function resolveSafeForwardLedgerPaths(
  ledgerDir: string,
  options?: { ensureDir?: boolean },
): ForwardLedgerPaths {
  if (typeof ledgerDir !== 'string' || ledgerDir.trim().length === 0) {
    throw new ForwardPaperError('UNSAFE_LEDGER_PATH', '유효한 원장 디렉터리 경로가 필요합니다.');
  }
  const absDir = resolve(ledgerDir.trim());
  assertNoSymlinkAlongAncestors(absDir, '원장 디렉터리');
  assertNotOverlappingProtectedLiveDirs(absDir, '원장 디렉터리');

  if (options?.ensureDir) {
    if (!existsSync(absDir)) {
      mkdirSync(absDir, { recursive: true, mode: 0o700 });
    }
    chmodSync(absDir, 0o700);
    assertNoSymlinkAlongAncestors(absDir, '원장 디렉터리');
  }

  const chainPath = join(absDir, FORWARD_CHAIN_FILENAME);
  const barSnapshotsPath = join(absDir, FORWARD_BAR_SNAPSHOTS_FILENAME);
  const sqlitePath = join(absDir, FORWARD_SQLITE_FILENAME);
  const witnessReceiptsPath = join(absDir, FORWARD_WITNESS_RECEIPTS_FILENAME);
  const auxEventsPath = join(absDir, FORWARD_AUX_EVENTS_FILENAME);
  const writerLockPath = join(absDir, FORWARD_WRITER_LOCK_FILENAME);
  const dualBarsDir = join(absDir, FORWARD_DUAL_BARS_SUBDIR);
  const defaultBackupsDir = join(absDir, FORWARD_BACKUPS_SUBDIR);

  assertNotSymlinkIfExists(chainPath, '정본 체인 JSONL');
  assertNotSymlinkIfExists(barSnapshotsPath, '일봉 스냅샷 JSONL');
  assertNotSymlinkIfExists(sqlitePath, '파생 SQLite 뷰');
  assertNotSymlinkIfExists(witnessReceiptsPath, '외부 증인 영수증 JSONL');
  assertNotSymlinkIfExists(auxEventsPath, '보조 기업행위 JSONL');
  assertNotSymlinkIfExists(writerLockPath, '원장 단일 기록자 잠금');
  assertNotSymlinkIfExists(dualBarsDir, '이중 일봉 캐시 디렉터리');
  assertNotSymlinkIfExists(defaultBackupsDir, '전용 백업 디렉터리');

  return {
    ledgerDir: absDir,
    chainPath,
    barSnapshotsPath,
    sqlitePath,
    witnessReceiptsPath,
    auxEventsPath,
    writerLockPath,
    dualBarsDir,
    defaultBackupsDir,
  };
}

/**
 * 서명 전 체인 레코드 본문으로부터 결정론적 `recordSha256` 해시를 계산한다.
 */
export function computeChainRecordSha256<T extends ForwardChainRecordType>(
  unsignedRecord: Omit<ForwardChainRecord<T>, 'recordSha256'>,
): string {
  return canonicalJsonSha256({
    seq: unsignedRecord.seq,
    runId: unsignedRecord.runId,
    recordType: unsignedRecord.recordType,
    recordedAtIso: unsignedRecord.recordedAtIso,
    configFreezeSha256: unsignedRecord.configFreezeSha256,
    prevRecordSha256: unsignedRecord.prevRecordSha256,
    payload: unsignedRecord.payload,
  });
}

/**
 * 서명 완료된 불변 체인 레코드 객체를 생성한다.
 */
export function buildSignedChainRecord<T extends ForwardChainRecordType>(params: {
  readonly seq: number;
  readonly runId: string;
  readonly recordType: T;
  readonly recordedAtIso: string;
  readonly configFreezeSha256: string;
  readonly prevRecordSha256: string;
  readonly payload: ForwardChainPayloadByType[T];
}): ForwardChainRecord<T> {
  const unsigned: Omit<ForwardChainRecord<T>, 'recordSha256'> = {
    seq: params.seq,
    runId: params.runId,
    recordType: params.recordType,
    recordedAtIso: params.recordedAtIso,
    configFreezeSha256: params.configFreezeSha256,
    prevRecordSha256: params.prevRecordSha256,
    payload: params.payload,
  };
  const recordSha256 = computeChainRecordSha256(unsigned);
  return Object.freeze({
    ...unsigned,
    recordSha256,
  });
}

function appendJsonLineFsync(filePath: string, jsonLineWithoutNewline: string): void {
  assertNotSymlinkIfExists(filePath, 'JSONL 파일');
  const openFlags =
    fsConstants.O_CREAT |
    fsConstants.O_APPEND |
    fsConstants.O_WRONLY |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(filePath, openFlags, 0o600);
  try {
    const buf = Buffer.from(`${jsonLineWithoutNewline}\n`, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 정본 체인 파일(`alpha-ab-v1-chain.jsonl`)에 단일 레코드를 `O_APPEND` + `fsync`로 영속 기록한다.
 */
export function appendForwardChainRecord<T extends ForwardChainRecordType>(
  paths: ForwardLedgerPaths,
  record: ForwardChainRecord<T>,
): void {
  appendJsonLineFsync(paths.chainPath, canonicalJsonStringify(record));
}

/**
 * 일봉 입력 스냅샷 파일(`alpha-ab-v1-bar-snapshots.jsonl`)에 단일 스냅샷 레코드를 `O_APPEND` + `fsync`로 기록한다.
 */
export function appendForwardBarSnapshotRecord(
  paths: ForwardLedgerPaths,
  snapshot: ForwardBarSnapshotRecord,
): void {
  appendJsonLineFsync(paths.barSnapshotsPath, canonicalJsonStringify(snapshot));
}

/**
 * M-2: O_RDONLY | O_NOFOLLOW | O_NONBLOCK 단일 fd로 일반 파일 여부와 inode 일치를 검증해 연다.
 * - 심볼릭 링크는 UNSAFE_LEDGER_PATH로, FIFO·소켓·디바이스·디렉터리 등 비일반 파일은 LEDGER_FILE_OVERSIZED_OR_INVALID로 즉시 차단한다.
 */
function openVerifiedRegularReadFd(
  filePath: string,
  label: string,
): { readonly fd: number; readonly size: number } | null {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOENT') return null;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new ForwardPaperError(
      'UNSAFE_LEDGER_PATH',
      `${label} 경로('${filePath}')에 심볼릭 링크는 허용되지 않습니다.`,
    );
  }
  if (!lst.isFile()) {
    throw new ForwardPaperError(
      'LEDGER_FILE_OVERSIZED_OR_INVALID',
      `${label} 경로가 일반 파일이 아닙니다(FIFO·디바이스·디렉터리 차단).`,
    );
  }

  let fd: number;
  try {
    fd = openSync(filePath, SAFE_RDONLY_OPEN_FLAGS);
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new ForwardPaperError(
        'UNSAFE_LEDGER_PATH',
        `${label} 경로에 심볼릭 링크가 감지되어 열기가 차단되었습니다.`,
      );
    }
    throw new ForwardPaperError(
      'LEDGER_FILE_OVERSIZED_OR_INVALID',
      `${label} 읽기 전용 파일 열기에 실패했습니다(${code ?? 'OPEN_FAILED'}).`,
    );
  }

  const fst = fstatSync(fd);
  if (!fst.isFile() || fst.dev !== lst.dev || fst.ino !== lst.ino) {
    closeSync(fd);
    throw new ForwardPaperError(
      'LEDGER_FILE_OVERSIZED_OR_INVALID',
      `${label} 파일 디스크립터 일반 파일·inode 검증에 실패했습니다.`,
    );
  }
  return { fd, size: fst.size };
}

/**
 * M-2: 최대 허용 바이트 상한(maxBytes)을 강제하며 단일 fd에서 일반 파일 전체를 정확히 1회 읽는다.
 */
function readBoundedRegularFileBuffer(
  filePath: string,
  maxBytes: number,
  label: string,
): Buffer | null {
  const opened = openVerifiedRegularReadFd(filePath, label);
  if (opened === null) return null;
  try {
    if (opened.size > maxBytes) {
      throw new ForwardPaperError(
        'LEDGER_FILE_OVERSIZED_OR_INVALID',
        `${label} 크기(${opened.size}B)가 허용 상한(${maxBytes}B)을 초과했습니다.`,
      );
    }
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(
      Math.min(64 * 1024, Math.max(1024, opened.size + 1)),
    );
    while (true) {
      const remainingAllowance = maxBytes + 1 - totalRead;
      if (remainingAllowance <= 0) {
        throw new ForwardPaperError(
          'LEDGER_FILE_OVERSIZED_OR_INVALID',
          `${label} 읽기 도중 허용 상한(${maxBytes}B)을 초과했습니다.`,
        );
      }
      const toRead = Math.min(chunkBuf.length, remainingAllowance);
      const bytesRead = readSync(opened.fd, chunkBuf, 0, toRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new ForwardPaperError(
          'LEDGER_FILE_OVERSIZED_OR_INVALID',
          `${label} 크기(${totalRead}B 이상)가 허용 상한(${maxBytes}B)을 초과했습니다.`,
        );
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    return chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]!
        : Buffer.concat(chunks, totalRead);
  } finally {
    closeSync(opened.fd);
  }
}

/**
 * M-2: 읽기 전용 JSONL 말단 절단 검사기.
 * - 파일 전체를 메모리에 올리지 않고 끝 1바이트(0x0a)를 먼저 확인해 정상 파일은 1바이트 읽기로 즉시 종료한다.
 * - 말단이 0x0a가 아닌 절단 상태일 때만 64 KiB 청크 단위로 역방향 스캔(최대 4 MiB)하여 미완결 꼬리 해시를 계산한다.
 */
function inspectJsonlTailReadOnly(filePath: string, label: string): TailRecoveryResult {
  const opened = openVerifiedRegularReadFd(filePath, label);
  if (opened === null) {
    return { recovered: false, quarantinedBytes: 0, quarantinePath: null };
  }
  try {
    const size = fstatSync(opened.fd).size;
    if (size === 0) {
      return { recovered: false, quarantinedBytes: 0, quarantinePath: null };
    }
    const lastByte = Buffer.allocUnsafe(1);
    const r = readSync(opened.fd, lastByte, 0, 1, size - 1);
    if (r === 1 && lastByte[0] === 0x0a) {
      return { recovered: false, quarantinedBytes: 0, quarantinePath: null };
    }

    let cursor = size;
    let scanned = 0;
    let foundNewline = false;
    const tailChunks: Buffer[] = [];
    while (cursor > 0 && scanned < MAX_FORWARD_TAIL_SCAN_BYTES) {
      const step = Math.min(
        TAIL_SCAN_CHUNK_BYTES,
        cursor,
        MAX_FORWARD_TAIL_SCAN_BYTES - scanned,
      );
      const start = cursor - step;
      const chunk = Buffer.allocUnsafe(step);
      const n = readSync(opened.fd, chunk, 0, step, start);
      if (n <= 0) break;
      const slice = n === step ? chunk : chunk.subarray(0, n);
      const nlIdx = slice.lastIndexOf(0x0a);
      if (nlIdx >= 0) {
        tailChunks.unshift(Buffer.from(slice.subarray(nlIdx + 1)));
        foundNewline = true;
        break;
      }
      tailChunks.unshift(Buffer.from(slice));
      cursor = start;
      scanned += n;
    }

    if (!foundNewline && cursor > 0) {
      throw new ForwardPaperError(
        'LEDGER_FILE_OVERSIZED_OR_INVALID',
        `${label} 말단 미완결 줄이 최대 스캔 상한(${MAX_FORWARD_TAIL_SCAN_BYTES}B)을 초과했습니다.`,
      );
    }

    const corruptTail = Buffer.concat(tailChunks);
    const sha12 = createHash('sha256').update(corruptTail).digest('hex').slice(0, 12);
    return {
      recovered: true,
      quarantinedBytes: corruptTail.length,
      quarantinePath: `${filePath}.corrupt-tail.${sha12}`,
    };
  } finally {
    closeSync(opened.fd);
  }
}

function computeTailRecoveryFromBuffer(
  filePath: string,
  buf: Buffer | null,
): TailRecoveryResult {
  if (!buf || buf.length === 0 || buf[buf.length - 1] === 0x0a) {
    return { recovered: false, quarantinedBytes: 0, quarantinePath: null };
  }
  const lastNewlineIdx = buf.lastIndexOf(0x0a);
  const validPrefixLen = lastNewlineIdx >= 0 ? lastNewlineIdx + 1 : 0;
  const corruptTail = buf.subarray(validPrefixLen);
  const sha12 = createHash('sha256').update(corruptTail).digest('hex').slice(0, 12);
  return {
    recovered: true,
    quarantinedBytes: corruptTail.length,
    quarantinePath: `${filePath}.corrupt-tail.${sha12}`,
  };
}

/**
 * 비정상 종료로 인해 JSONL 파일의 마지막 줄이 개행(`\n`, `0x0a`) 이전에 절단된 경우,
 * 미완결 꼬리 바이트를 `.corrupt-tail.<sha12>` 검역 파일로 분리 보존하고 마지막 완결 개행 지점으로 복구한다.
 * - 주의: 이미 `\n`으로 끝난 완결 줄의 손상·변조는 절대 절단 복구하지 않으며 해시 검증기가 `HASH_TAMPER_DETECTED`로 잡는다.
 */
export function recoverTruncatedJsonlTail(
  filePath: string,
  options?: { dryRunReadOnly?: boolean },
): TailRecoveryResult {
  if (options?.dryRunReadOnly) {
    return inspectJsonlTailReadOnly(filePath, 'JSONL 말단 읽기 전용 검사');
  }
  if (!existsSync(filePath)) {
    return { recovered: false, quarantinedBytes: 0, quarantinePath: null };
  }
  assertNotSymlinkIfExists(filePath, 'JSONL 복구 대상');
  const buf = readFileSync(filePath);
  if (buf.length === 0 || buf[buf.length - 1] === 0x0a) {
    return { recovered: false, quarantinedBytes: 0, quarantinePath: null };
  }

  const lastNewlineIdx = buf.lastIndexOf(0x0a);
  const validPrefixLen = lastNewlineIdx >= 0 ? lastNewlineIdx + 1 : 0;
  const corruptTail = buf.subarray(validPrefixLen);
  const sha12 = createHash('sha256').update(corruptTail).digest('hex').slice(0, 12);
  const quarantinePath = `${filePath}.corrupt-tail.${sha12}`;

  assertNotSymlinkIfExists(quarantinePath, '절단 꼬리 검역 파일');
  writeFileSync(quarantinePath, corruptTail, { mode: 0o600 });
  chmodSync(quarantinePath, 0o600);

  const openFlags =
    fsConstants.O_RDWR |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const fd = openSync(filePath, openFlags, 0o600);
  try {
    ftruncateSync(fd, validPrefixLen);
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  return {
    recovered: true,
    quarantinedBytes: corruptTail.length,
    quarantinePath,
  };
}

function listCorruptTailFiles(ledgerDirAbs: string): readonly string[] {
  if (!existsSync(ledgerDirAbs)) return [];
  const found = readdirSync(ledgerDirAbs)
    .filter((name) => /\.corrupt-tail\.[0-9a-f]{12}$/.test(name))
    .sort(compareAsciiLex);
  return Object.freeze(found);
}

/**
 * m5: 명시적 복구 명령 전용 — 정본 체인 및 일봉 스냅샷 JSONL의 미완결 절단 꼬리 바이트를 `.corrupt-tail.*`로 검역 분리한다.
 * (`verify-chain` 기본값 및 `rebuild-sqlite`는 읽기 전용을 유지하며 본 함수를 자동 호출하지 않는다.)
 */
export function recoverForwardPaperTruncatedTails(ledgerDir: string): {
  readonly chainTailRecovery: TailRecoveryResult;
  readonly snapshotTailRecovery: TailRecoveryResult;
  readonly corruptTailFiles: readonly string[];
} {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const chainTailRecovery = recoverTruncatedJsonlTail(paths.chainPath, {
    dryRunReadOnly: false,
  });
  const snapshotTailRecovery = recoverTruncatedJsonlTail(paths.barSnapshotsPath, {
    dryRunReadOnly: false,
  });
  return {
    chainTailRecovery,
    snapshotTailRecovery,
    corruptTailFiles: listCorruptTailFiles(paths.ledgerDir),
  };
}

/**
 * m5: 외부 타임스탬프 증인 영수증 목록의 모든 `intentSealSha256`이 정본 체인의 `INTENT_SEALED` 집합에 100% 포함되는지와
 * `.corrupt-tail.*` 검역 파일이 0건인지 최종 감사 대조한다(불리한 INTENT 꼬리 삭제 후 MISSED_SEAL_HOLD 유도 공격 검출).
 */
export function verifyWitnessReceiptsAgainstChain(params: {
  readonly records: readonly ForwardChainRecord[];
  readonly externalReceipts: readonly ExternalWitnessReceiptRecord[];
  readonly corruptTailFiles?: readonly string[];
}): WitnessChainAuditReport {
  const sealedIntentShas = new Set<string>();
  for (const rec of params.records) {
    if (rec.recordType === 'INTENT_SEALED') {
      sealedIntentShas.add(rec.recordSha256);
    }
  }
  const missingFromChainReceipts = params.externalReceipts.filter(
    (r) => !sealedIntentShas.has(r.intentSealSha256),
  );
  const corruptTailFiles = [...(params.corruptTailFiles ?? [])].sort(compareAsciiLex);

  if (missingFromChainReceipts.length > 0) {
    return {
      valid: false,
      missingFromChainReceipts,
      corruptTailFiles,
      detail: `외부 증인 영수증 ${missingFromChainReceipts.length}건의 intentSealSha256이 로컬 정본 체인에서 누락되었습니다(INTENT 꼬리 삭제 의심).`,
    };
  }
  if (corruptTailFiles.length > 0) {
    return {
      valid: false,
      missingFromChainReceipts: [],
      corruptTailFiles,
      detail: `원장 디렉터리에 절단 꼬리 검역 파일(${corruptTailFiles.join(', ')})이 존재하여 수동 감사가 필요합니다.`,
    };
  }
  return {
    valid: true,
    missingFromChainReceipts: [],
    corruptTailFiles: [],
    detail: 'WITNESS_AND_TAIL_AUDIT_OK',
  };
}

const VALID_RECORD_TYPES: ReadonlySet<string> = new Set<ForwardChainRecordType>([
  'RUN_BOOTSTRAPPED',
  'CORP_ACTION_APPLIED',
  'DIVIDEND_ACCRUED',
  'DIVIDEND_PAID',
  'SETTLEMENT_SEALED',
  'MISSED_SEAL_HOLD',
  'INTENT_SEALED',
  'WITNESS_ANCHORED',
  'WITNESS_MISSING',
  'PAUSED_OPS_INSPECTION',
  'HALTED_KILL_SWITCH',
  'COMPLETED_244D',
]);

/**
 * 검증 완료된 레코드 배열로부터 현재 원장 런타임 상태를 결정론적으로 복원한다.
 */
export function reconstructForwardChainState(
  records: readonly ForwardChainRecord[],
): ReconstructedForwardChainState {
  if (records.length === 0 || records[0]?.recordType !== 'RUN_BOOTSTRAPPED') {
    throw new ForwardPaperError(
      'HASH_TAMPER_DETECTED',
      '체인 최초 레코드(RUN_BOOTSTRAPPED)가 존재하지 않습니다.',
    );
  }

  const first = records[0] as ForwardChainRecord<'RUN_BOOTSTRAPPED'>;
  const runId = first.runId;
  const configFreezeSha256 = first.configFreezeSha256;
  const startedDate = first.payload.startedDate;
  const frozenConfig = first.payload.frozenConfig;

  let portfolios5bp = first.payload.initialPortfolios5bp;
  let portfolios10bp = first.payload.initialPortfolios10bp;
  let aiAlphaPortfolios5bp: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackLedgerState>> =
    {};
  let aiAlphaPortfolios10bp: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackLedgerState>> =
    {};
  let latestAiAlphaSettlements:
    | Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackSettlement>>>
    | null = null;
  let status: ForwardRunLifecycleStatus = 'active';
  let haltReason: string | null = null;
  let latestStepIndex = -1;
  let settledTradingDays = 0;
  let missedSealCount = 0;
  let consecutiveWitnessMissing = 0;
  let totalWitnessMissing = 0;
  let latestUnsettledIntent: {
    readonly seq: number;
    readonly sealSha256: string;
    readonly payload: IntentSealedPayload;
  } | null = null;
  const settledExecDates = new Set<string>();
  let lastSettledExecDate: string | null = null;
  const sealedSignalDates = new Set<string>();
  let pendingCorporateActionHolds = new Map<string, PendingCorporateActionHold>();
  const committedAppliedEventIds = new Set<string>();
  const stagedPreSettlementEventIds = new Set<string>();
  const trailingPreSettlementRecords: ForwardChainRecord[] = [];
  let latestGateSummary: ForwardGateEvaluationSummary | null = null;
  const witnessByIntentSeq = new Map<number, ReconstructedIntentWitnessInfo>();

  for (const rec of records) {
    switch (rec.recordType) {
      case 'MISSED_SEAL_HOLD': {
        // m4: SETTLEMENT_SEALED 확정 전 크래시 시 missedSealCount 이중 계상을 막기 위해
        // 카운트는 오직 SETTLEMENT_SEALED에서만 채택하고 미확정 레코드는 고아 후보 버퍼에 기록한다.
        trailingPreSettlementRecords.push(rec);
        break;
      }
      case 'CORP_ACTION_APPLIED': {
        const p = rec.payload as ForwardChainPayloadByType['CORP_ACTION_APPLIED'];
        stagedPreSettlementEventIds.add(p.eventId);
        trailingPreSettlementRecords.push(rec);
        break;
      }
      case 'DIVIDEND_ACCRUED': {
        const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_ACCRUED'];
        stagedPreSettlementEventIds.add(p.eventId);
        trailingPreSettlementRecords.push(rec);
        break;
      }
      case 'DIVIDEND_PAID': {
        trailingPreSettlementRecords.push(rec);
        break;
      }
      case 'SETTLEMENT_SEALED': {
        const p = rec.payload as ForwardChainPayloadByType['SETTLEMENT_SEALED'];
        portfolios5bp = p.portfolios5bp;
        portfolios10bp = p.portfolios10bp;
        if (p.aiAlphaSettlements) {
          const nextAi5: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackLedgerState>> = {
            ...aiAlphaPortfolios5bp,
          };
          const nextAi10: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackLedgerState>> = {
            ...aiAlphaPortfolios10bp,
          };
          for (const [tid, sett] of Object.entries(p.aiAlphaSettlements) as Array<
            [ForwardAiAlphaTrackId, ForwardAiAlphaTrackSettlement | undefined]
          >) {
            if (!sett) continue;
            if (sett.state5bp) nextAi5[tid] = sett.state5bp;
            if (sett.state10bp) nextAi10[tid] = sett.state10bp;
          }
          aiAlphaPortfolios5bp = nextAi5;
          aiAlphaPortfolios10bp = nextAi10;
          latestAiAlphaSettlements = p.aiAlphaSettlements;
        }
        settledExecDates.add(p.execDate);
        if (lastSettledExecDate === null || compareAsciiLex(lastSettledExecDate, p.execDate) < 0) {
          lastSettledExecDate = p.execDate;
        }
        settledTradingDays = settledExecDates.size;
        missedSealCount = p.missedSealCount;
        latestStepIndex = Math.max(latestStepIndex, p.stepIndex);
        latestGateSummary = p.gateSummary;

        const nextHolds = new Map<string, PendingCorporateActionHold>();
        for (const h of p.pendingCorporateActionHolds ?? []) {
          nextHolds.set(h.code, h);
        }
        pendingCorporateActionHolds = nextHolds;

        // r2: SETTLEMENT_SEALED에 확정 봉인된 appliedCorporateActionEventIds만을 정본으로 채택하여,
        // 크래시 후 대체(superseded)되거나 실제 정산에 미반영된 고아 레코드 eventId 오염을 차단한다.
        if (Array.isArray(p.appliedCorporateActionEventIds)) {
          for (const eid of p.appliedCorporateActionEventIds) {
            committedAppliedEventIds.add(eid);
          }
        } else {
          for (const eid of stagedPreSettlementEventIds) {
            committedAppliedEventIds.add(eid);
          }
        }
        stagedPreSettlementEventIds.clear();
        trailingPreSettlementRecords.length = 0;

        if (
          latestUnsettledIntent &&
          latestUnsettledIntent.payload.targetExecDate <= p.execDate
        ) {
          latestUnsettledIntent = null;
        }
        break;
      }
      case 'INTENT_SEALED': {
        const p = rec.payload as ForwardChainPayloadByType['INTENT_SEALED'];
        sealedSignalDates.add(p.signalDate);
        latestStepIndex = Math.max(latestStepIndex, p.stepIndex);
        latestUnsettledIntent = {
          seq: rec.seq,
          sealSha256: rec.recordSha256,
          payload: p,
        };
        break;
      }
      case 'WITNESS_ANCHORED': {
        const p = rec.payload as ForwardChainPayloadByType['WITNESS_ANCHORED'];
        const kind: ForwardWitnessChannelKind =
          p.witnessKind ??
          (p.witnessReceiptId.startsWith('local-') ? 'local_only' : 'external');
        const isLate = p.lateReanchored === true;
        if (kind === 'local_only') {
          witnessByIntentSeq.set(p.intentSeq, {
            status: 'local_only',
            receiptId: p.witnessReceiptId,
            witnessKind: 'local_only',
            lateReanchored: false,
          });
        } else {
          consecutiveWitnessMissing = 0;
          witnessByIntentSeq.set(p.intentSeq, {
            status: isLate ? 'external_late_reanchored' : 'external_anchored',
            receiptId: p.witnessReceiptId,
            witnessKind: 'external',
            lateReanchored: isLate,
          });
          if (status === 'paused_witness_outage') {
            status = 'active';
            haltReason = null;
          }
        }
        break;
      }
      case 'WITNESS_MISSING': {
        const p = rec.payload as ForwardChainPayloadByType['WITNESS_MISSING'];
        consecutiveWitnessMissing = p.consecutiveWitnessMissing;
        totalWitnessMissing = p.totalWitnessMissing;
        witnessByIntentSeq.set(p.intentSeq, {
          status: 'missing',
          receiptId: null,
          witnessKind: null,
          lateReanchored: false,
        });
        break;
      }
      case 'PAUSED_OPS_INSPECTION': {
        const p = rec.payload as ForwardChainPayloadByType['PAUSED_OPS_INSPECTION'];
        status =
          p.pauseKind === 'CONSECUTIVE_WITNESS_OUTAGE'
            ? 'paused_witness_outage'
            : 'paused_ops_inspection';
        haltReason = `${p.pauseKind}: ${p.detail}`;
        break;
      }
      case 'HALTED_KILL_SWITCH': {
        const p = rec.payload as ForwardChainPayloadByType['HALTED_KILL_SWITCH'];
        status = 'halted_kill_switch';
        haltReason = `${p.reason}: ${p.detail}`;
        latestGateSummary = p.gateSummary;
        break;
      }
      case 'COMPLETED_244D': {
        const p = rec.payload as ForwardChainPayloadByType['COMPLETED_244D'];
        status = 'completed_244d';
        latestGateSummary = p.gateSummary;
        break;
      }
      default:
        break;
    }
  }

  const syncedGateSummary: ForwardGateEvaluationSummary | null =
    latestGateSummary !== null
      ? {
          ...latestGateSummary,
          missedSealCount,
          consecutiveWitnessMissing,
          totalWitnessMissing,
        }
      : null;

  const orphanPreSettlementWarnings: string[] = trailingPreSettlementRecords.map((rec) => {
    if (rec.recordType === 'MISSED_SEAL_HOLD') {
      const p = rec.payload as ForwardChainPayloadByType['MISSED_SEAL_HOLD'];
      return `seq=${rec.seq} 미완결 MISSED_SEAL_HOLD(execDate=${p.missedTargetExecDate}, count=${p.missedSealCount})가 SETTLEMENT_SEALED 없이 남아 있습니다.`;
    }
    if (rec.recordType === 'CORP_ACTION_APPLIED') {
      const p = rec.payload as ForwardChainPayloadByType['CORP_ACTION_APPLIED'];
      return `seq=${rec.seq} 미완결 CORP_ACTION_APPLIED(execDate=${p.execDate}, eventId=${p.eventId})가 SETTLEMENT_SEALED 없이 남아 있습니다.`;
    }
    if (rec.recordType === 'DIVIDEND_ACCRUED') {
      const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_ACCRUED'];
      return `seq=${rec.seq} 미완결 DIVIDEND_ACCRUED(exDate=${p.exDate}, eventId=${p.eventId})가 SETTLEMENT_SEALED 없이 남아 있습니다.`;
    }
    const p = rec.payload as ForwardChainPayloadByType['DIVIDEND_PAID'];
    return `seq=${rec.seq} 미완결 DIVIDEND_PAID(payExecDate=${p.payExecDate}, eventId=${p.eventId})가 SETTLEMENT_SEALED 없이 남아 있습니다.`;
  });

  const head = records[records.length - 1]!;
  return {
    runId,
    startedDate,
    frozenConfig,
    configFreezeSha256,
    headSeq: head.seq,
    headSha256: head.recordSha256,
    status,
    haltReason,
    latestStepIndex,
    settledTradingDays,
    missedSealCount,
    consecutiveWitnessMissing,
    totalWitnessMissing,
    portfolios5bp,
    portfolios10bp,
    ...(Object.keys(aiAlphaPortfolios5bp).length > 0 ? { aiAlphaPortfolios5bp } : {}),
    ...(Object.keys(aiAlphaPortfolios10bp).length > 0 ? { aiAlphaPortfolios10bp } : {}),
    ...(latestAiAlphaSettlements !== null ? { latestAiAlphaSettlements } : {}),
    latestUnsettledIntent,
    settledExecDates,
    lastSettledExecDate,
    sealedSignalDates,
    pendingCorporateActionHolds,
    appliedCorporateActionEventIds: committedAppliedEventIds,
    uncommittedPreSettlementRecords: Object.freeze([...trailingPreSettlementRecords]),
    orphanPreSettlementWarnings: Object.freeze(orphanPreSettlementWarnings),
    latestGateSummary: syncedGateSummary,
    witnessByIntentSeq,
  };
}

/**
 * 정본 JSONL 체인을 읽고 `configFreezeSha256` 대조 및 `prevRecordSha256 -> recordSha256` 해시 체인 검증을 수행한다.
 * - `m5`: 기본값(`quarantineTruncatedTail: false`)은 정본 JSONL 파일을 단 1바이트도 수정하지 않는 완전 읽기 전용이며,
 *   미완결 절단 꼬리 발견 시 조용히 무시하지 않고 `TRUNCATED_TAIL_DETECTED`를 반환한다(명시적 `quarantineTruncatedTail: true` 또는 `recoverForwardPaperTruncatedTails`에서만 검역 복구).
 */
export function verifyForwardPaperChain(
  ledgerDir: string,
  options?: {
    expectedConfigFreezeSha256?: string;
    quarantineTruncatedTail?: boolean;
    maxChainReadBytes?: number;
  },
): ForwardChainVerificationReport {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const quarantine = options?.quarantineTruncatedTail ?? false;
  const maxChainReadBytes =
    typeof options?.maxChainReadBytes === 'number' &&
    Number.isFinite(options.maxChainReadBytes) &&
    options.maxChainReadBytes > 0
      ? Math.trunc(options.maxChainReadBytes)
      : MAX_FORWARD_CHAIN_READ_BYTES;
  const corruptTailFiles = listCorruptTailFiles(paths.ledgerDir);
  const emptyTailRecovery: TailRecoveryResult = {
    recovered: false,
    quarantinedBytes: 0,
    quarantinePath: null,
  };

  let chainTailRecovery: TailRecoveryResult = emptyTailRecovery;
  let snapshotTailRecovery: TailRecoveryResult = emptyTailRecovery;
  let chainBuffer: Buffer | null = null;

  if (!quarantine) {
    try {
      // M-2: 스냅샷은 끝 1바이트(절단 시 최대 64 KiB 역방향 청크)만 읽고, 정본 체인은 상한 검증과 함께 단 1회만 읽는다.
      snapshotTailRecovery = inspectJsonlTailReadOnly(
        paths.barSnapshotsPath,
        '일봉 스냅샷 JSONL',
      );
      chainBuffer = readBoundedRegularFileBuffer(
        paths.chainPath,
        maxChainReadBytes,
        '정본 체인 JSONL',
      );
      chainTailRecovery = computeTailRecoveryFromBuffer(paths.chainPath, chainBuffer);
    } catch (err) {
      if (
        err instanceof ForwardPaperError &&
        err.code === 'LEDGER_FILE_OVERSIZED_OR_INVALID'
      ) {
        return {
          valid: false,
          errorCode: 'LEDGER_FILE_OVERSIZED_OR_INVALID',
          tamperedSeq: null,
          detail: err.message,
          recordCount: 0,
          headSha256: null,
          configFreezeSha256: null,
          chainTailRecovery,
          snapshotTailRecovery,
          corruptTailFiles,
          state: null,
          records: [],
        };
      }
      throw err;
    }

    if (chainTailRecovery.recovered || snapshotTailRecovery.recovered) {
      return {
        valid: false,
        errorCode: 'TRUNCATED_TAIL_DETECTED',
        tamperedSeq: null,
        detail: `정본 JSONL 말단에 개행(\\n) 이전 절단된 미완결 바이트(chain=${chainTailRecovery.quarantinedBytes}B, snapshots=${snapshotTailRecovery.quarantinedBytes}B)가 존재합니다. 읽기 전용 검증에서는 정본을 수정하지 않으므로 명시적 복구(recover-tail) 후 재검증하세요.`,
        recordCount: 0,
        headSha256: null,
        configFreezeSha256: null,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: [],
      };
    }
  } else {
    chainTailRecovery = recoverTruncatedJsonlTail(paths.chainPath, {
      dryRunReadOnly: false,
    });
    snapshotTailRecovery = recoverTruncatedJsonlTail(paths.barSnapshotsPath, {
      dryRunReadOnly: false,
    });
    chainBuffer = readBoundedRegularFileBuffer(
      paths.chainPath,
      maxChainReadBytes,
      '정본 체인 JSONL',
    );
  }

  if (chainBuffer === null) {
    return {
      valid: true,
      errorCode: null,
      tamperedSeq: null,
      detail: '정본 체인 파일이 아직 생성되지 않았습니다(빈 원장).',
      recordCount: 0,
      headSha256: null,
      configFreezeSha256: null,
      chainTailRecovery,
      snapshotTailRecovery,
      corruptTailFiles,
      state: null,
      records: [],
    };
  }

  const rawContent = chainBuffer.toString('utf8');

  if (rawContent.length === 0) {
    return {
      valid: true,
      errorCode: null,
      tamperedSeq: null,
      detail: '정본 체인에 완결된 레코드가 0건입니다.',
      recordCount: 0,
      headSha256: null,
      configFreezeSha256: null,
      chainTailRecovery,
      snapshotTailRecovery,
      corruptTailFiles,
      state: null,
      records: [],
    };
  }

  const lines = rawContent.slice(0, -1).split('\n');
  const parsedRecords: ForwardChainRecord[] = [];
  let expectedPrevSha = FORWARD_CHAIN_GENESIS_PREV_SHA256;
  let chainRunId: string | null = null;
  let chainConfigSha: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const seq = i + 1;
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0) {
      return {
        valid: false,
        errorCode: 'HASH_TAMPER_DETECTED',
        tamperedSeq: seq,
        detail: `줄 #${seq}에 빈 줄이 삽입되어 정본 체인이 손상되었습니다.`,
        recordCount: parsedRecords.length,
        headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
        configFreezeSha256: chainConfigSha,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: parsedRecords,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return {
        valid: false,
        errorCode: 'HASH_TAMPER_DETECTED',
        tamperedSeq: seq,
        detail: `줄 #${seq}의 완결 JSON 구문이 손상·변조되었습니다.`,
        recordCount: parsedRecords.length,
        headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
        configFreezeSha256: chainConfigSha,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: parsedRecords,
      };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        valid: false,
        errorCode: 'HASH_TAMPER_DETECTED',
        tamperedSeq: seq,
        detail: `줄 #${seq}가 유효한 레코드 객체가 아닙니다.`,
        recordCount: parsedRecords.length,
        headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
        configFreezeSha256: chainConfigSha,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: parsedRecords,
      };
    }

    const rec = parsed as Record<string, unknown>;
    if (
      rec.seq !== seq ||
      typeof rec.runId !== 'string' ||
      rec.runId.length === 0 ||
      typeof rec.recordType !== 'string' ||
      !VALID_RECORD_TYPES.has(rec.recordType) ||
      typeof rec.recordedAtIso !== 'string' ||
      typeof rec.configFreezeSha256 !== 'string' ||
      typeof rec.prevRecordSha256 !== 'string' ||
      typeof rec.recordSha256 !== 'string' ||
      typeof rec.payload !== 'object' ||
      rec.payload === null
    ) {
      return {
        valid: false,
        errorCode: 'HASH_TAMPER_DETECTED',
        tamperedSeq: seq,
        detail: `줄 #${seq}의 필수 헤더 필드 또는 seq(${String(rec.seq)} !== ${seq})가 변조되었습니다.`,
        recordCount: parsedRecords.length,
        headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
        configFreezeSha256: chainConfigSha,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: parsedRecords,
      };
    }

    if (seq === 1) {
      if (rec.recordType !== 'RUN_BOOTSTRAPPED') {
        return {
          valid: false,
          errorCode: 'HASH_TAMPER_DETECTED',
          tamperedSeq: 1,
          detail: `최초 레코드(#1)가 RUN_BOOTSTRAPPED가 아닙니다(${rec.recordType}).`,
          recordCount: 0,
          headSha256: null,
          configFreezeSha256: null,
          chainTailRecovery,
          snapshotTailRecovery,
          corruptTailFiles,
          state: null,
          records: [],
        };
      }
      chainRunId = rec.runId;
      chainConfigSha = rec.configFreezeSha256;

      const bootPayload = rec.payload as ForwardChainPayloadByType['RUN_BOOTSTRAPPED'];
      const recomputedBootConfigSha = canonicalJsonSha256(bootPayload.frozenConfig);
      if (recomputedBootConfigSha !== chainConfigSha) {
        return {
          valid: false,
          errorCode: 'HASH_TAMPER_DETECTED',
          tamperedSeq: 1,
          detail: `RUN_BOOTSTRAPPED 내부 frozenConfig가 configFreezeSha256과 불일치합니다.`,
          recordCount: 0,
          headSha256: null,
          configFreezeSha256: chainConfigSha,
          chainTailRecovery,
          snapshotTailRecovery,
          corruptTailFiles,
          state: null,
          records: [],
        };
      }
    } else {
      if (rec.runId !== chainRunId) {
        return {
          valid: false,
          errorCode: 'HASH_TAMPER_DETECTED',
          tamperedSeq: seq,
          detail: `줄 #${seq}의 runId('${rec.runId}')가 체인 헤더('${chainRunId}')와 불일치합니다.`,
          recordCount: parsedRecords.length,
          headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
          configFreezeSha256: chainConfigSha,
          chainTailRecovery,
          snapshotTailRecovery,
          corruptTailFiles,
          state: null,
          records: parsedRecords,
        };
      }
      if (rec.configFreezeSha256 !== chainConfigSha) {
        return {
          valid: false,
          errorCode: 'HASH_TAMPER_DETECTED',
          tamperedSeq: seq,
          detail: `줄 #${seq}의 configFreezeSha256이 체인 최초 동결 해시와 불일치합니다.`,
          recordCount: parsedRecords.length,
          headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
          configFreezeSha256: chainConfigSha,
          chainTailRecovery,
          snapshotTailRecovery,
          corruptTailFiles,
          state: null,
          records: parsedRecords,
        };
      }
    }

    if (rec.prevRecordSha256 !== expectedPrevSha) {
      return {
        valid: false,
        errorCode: 'HASH_TAMPER_DETECTED',
        tamperedSeq: seq,
        detail: `줄 #${seq}의 prevRecordSha256 링크가 끊어졌습니다(expected=${expectedPrevSha.slice(0, 12)}, actual=${rec.prevRecordSha256.slice(0, 12)}).`,
        recordCount: parsedRecords.length,
        headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
        configFreezeSha256: chainConfigSha,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: parsedRecords,
      };
    }

    const typedRecord = rec as unknown as ForwardChainRecord;
    const expectedRecordSha = computeChainRecordSha256({
      seq: typedRecord.seq,
      runId: typedRecord.runId,
      recordType: typedRecord.recordType,
      recordedAtIso: typedRecord.recordedAtIso,
      configFreezeSha256: typedRecord.configFreezeSha256,
      prevRecordSha256: typedRecord.prevRecordSha256,
      payload: typedRecord.payload,
    });

    if (typedRecord.recordSha256 !== expectedRecordSha) {
      return {
        valid: false,
        errorCode: 'HASH_TAMPER_DETECTED',
        tamperedSeq: seq,
        detail: `줄 #${seq}(${typedRecord.recordType})의 recordSha256 불일치가 검출되었습니다(expected=${expectedRecordSha.slice(0, 12)}, actual=${typedRecord.recordSha256.slice(0, 12)}).`,
        recordCount: parsedRecords.length,
        headSha256: parsedRecords.at(-1)?.recordSha256 ?? null,
        configFreezeSha256: chainConfigSha,
        chainTailRecovery,
        snapshotTailRecovery,
        corruptTailFiles,
        state: null,
        records: parsedRecords,
      };
    }

    parsedRecords.push(typedRecord);
    expectedPrevSha = typedRecord.recordSha256;
  }

  if (options?.expectedConfigFreezeSha256 && chainConfigSha) {
    try {
      assertFrozenConfigMatches(chainConfigSha, options.expectedConfigFreezeSha256);
    } catch (err) {
      if (err instanceof ForwardPaperError && err.code === 'CONFIG_FREEZE_MISMATCH') {
        return {
          valid: false,
          errorCode: 'CONFIG_FREEZE_MISMATCH',
          tamperedSeq: 1,
          detail: err.message,
          recordCount: parsedRecords.length,
          headSha256: expectedPrevSha,
          configFreezeSha256: chainConfigSha,
          chainTailRecovery,
          snapshotTailRecovery,
          corruptTailFiles,
          state: null,
          records: parsedRecords,
        };
      }
      throw err;
    }
  }

  const state = reconstructForwardChainState(parsedRecords);
  return {
    valid: true,
    errorCode: null,
    tamperedSeq: null,
    detail: 'CHAIN_VERIFIED_OK',
    recordCount: parsedRecords.length,
    headSha256: state.headSha256,
    configFreezeSha256: state.configFreezeSha256,
    chainTailRecovery,
    snapshotTailRecovery,
    corruptTailFiles,
    state,
    records: parsedRecords,
  };
}

/**
 * 체인 검증 실패(`HASH_TAMPER_DETECTED` 또는 `CONFIG_FREEZE_MISMATCH`) 시 즉시 예외를 던지는 엄격 로더.
 */
export function loadVerifiedForwardChainOrThrow(
  ledgerDir: string,
  options?: {
    expectedConfigFreezeSha256?: string;
    quarantineTruncatedTail?: boolean;
  },
): ForwardChainVerificationReport {
  const report = verifyForwardPaperChain(ledgerDir, options);
  if (!report.valid && report.errorCode) {
    throw new ForwardPaperError(report.errorCode, report.detail, {
      tamperedSeq: report.tamperedSeq,
    });
  }
  return report;
}

// ============================================================================
// 파생 읽기 전용 SQLite 뷰 투영기 (PRAGMA journal_mode = DELETE · tmp -> rename)
// ============================================================================

export interface RebuildSqliteResult {
  readonly sqlitePath: string;
  readonly journalMode: string;
  readonly integrityCheck: string;
  readonly recordCount: number;
  readonly intentRowCount: number;
  readonly settlementRowCount: number;
  readonly tradeRowCount: number;
}

/**
 * 정본 `alpha-ab-v1-chain.jsonl`을 전수 검증한 뒤 100% 결정론적으로 파생 `alpha-ab-v1.sqlite` 뷰를 재생성한다.
 * - `PRAGMA journal_mode = DELETE`로 고정해 읽기 전용 오픈 시 `-wal`/`-shm` 생성 및 권한 오류를 원천 차단한다.
 * - 스테이징 파일(`alpha-ab-v1.sqlite.tmp`)에서 트랜잭션 기록과 `PRAGMA integrity_check`를 마친 뒤 원자적 `rename`으로 교체한다.
 */
export function rebuildForwardPaperSqliteView(
  ledgerDir: string,
  options?: { expectedConfigFreezeSha256?: string },
): RebuildSqliteResult {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: true });
  const verified = loadVerifiedForwardChainOrThrow(ledgerDir, {
    expectedConfigFreezeSha256: options?.expectedConfigFreezeSha256,
    quarantineTruncatedTail: false,
  });

  const tmpPath = join(dirname(paths.sqlitePath), `${FORWARD_SQLITE_FILENAME}.tmp`);
  assertNotSymlinkIfExists(tmpPath, 'SQLite 스테이징 파일');
  if (existsSync(tmpPath)) {
    unlinkSync(tmpPath);
  }
  for (const sidecar of [`${tmpPath}-wal`, `${tmpPath}-shm`, `${tmpPath}-journal`]) {
    if (existsSync(sidecar)) unlinkSync(sidecar);
  }

  let journalMode = '';
  let integrityCheck = '';
  let intentRowCount = 0;
  let settlementRowCount = 0;
  let tradeRowCount = 0;

  const db = new DatabaseSync(tmpPath);
  try {
    const jmRow = db.prepare('PRAGMA journal_mode = DELETE').get() as
      | { journal_mode?: string }
      | undefined;
    journalMode = String(jmRow?.journal_mode ?? '').toLowerCase();
    if (journalMode !== 'delete') {
      throw new ForwardPaperError(
        'SQLITE_PROJECTION_FAILED',
        `SQLite journal_mode가 DELETE로 설정되지 않았습니다(${journalMode}).`,
      );
    }
    db.exec('PRAGMA synchronous = FULL;');

    db.exec(`
      CREATE TABLE forward_run_meta (
        run_id TEXT PRIMARY KEY,
        config_freeze_sha256 TEXT NOT NULL,
        started_date TEXT NOT NULL,
        latest_step_index INTEGER NOT NULL,
        settled_trading_days INTEGER NOT NULL,
        missed_seal_count INTEGER NOT NULL,
        consecutive_witness_missing INTEGER NOT NULL,
        status TEXT NOT NULL,
        halt_reason TEXT,
        chain_head_seq INTEGER NOT NULL,
        chain_head_sha256 TEXT NOT NULL,
        gate_summary_json TEXT
      );

      CREATE TABLE forward_intents (
        seq INTEGER PRIMARY KEY,
        step_index INTEGER NOT NULL,
        signal_date TEXT NOT NULL,
        target_exec_date TEXT NOT NULL,
        is_rebalance_day INTEGER NOT NULL,
        kospi_bull_gate INTEGER NOT NULL,
        input_bars_snapshot_sha256 TEXT NOT NULL,
        targets_json TEXT NOT NULL,
        pending_exits_json TEXT NOT NULL,
        prev_seal_sha256 TEXT NOT NULL,
        seal_sha256 TEXT NOT NULL,
        witness_status TEXT NOT NULL,
        witness_receipt_id TEXT
      );

      CREATE TABLE forward_settlements (
        seq INTEGER NOT NULL,
        step_index INTEGER NOT NULL,
        exec_date TEXT NOT NULL,
        settlement_mode TEXT NOT NULL,
        intent_seal_sha256 TEXT,
        slippage_bps INTEGER NOT NULL,
        portfolio_id TEXT NOT NULL,
        cash_won INTEGER NOT NULL,
        receivable_div_won INTEGER NOT NULL,
        market_value_won INTEGER NOT NULL,
        equity_won INTEGER NOT NULL,
        drawdown_pct REAL NOT NULL,
        max_drawdown_pct REAL NOT NULL,
        cum_fee_won INTEGER NOT NULL,
        cum_tx_tax_won INTEGER NOT NULL,
        cum_income_tax_won INTEGER NOT NULL,
        max_daily_adv_pct REAL NOT NULL,
        halted_codes_json TEXT NOT NULL,
        positions_json TEXT NOT NULL,
        settlement_sha256 TEXT NOT NULL,
        PRIMARY KEY (seq, slippage_bps, portfolio_id)
      );

      CREATE TABLE forward_trades (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        seq INTEGER NOT NULL,
        exec_date TEXT NOT NULL,
        portfolio_id TEXT NOT NULL,
        slippage_bps INTEGER NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        ref_open_raw REAL NOT NULL,
        exec_price_raw REAL NOT NULL,
        qty INTEGER NOT NULL,
        gross_won INTEGER NOT NULL,
        fee_won INTEGER NOT NULL,
        sell_tx_tax_won INTEGER NOT NULL,
        withheld_tax_won INTEGER NOT NULL,
        ex_ante_20d_adv_won REAL NOT NULL,
        ex_ante_20d_adv_pct REAL NOT NULL,
        defer_reason TEXT
      );

      CREATE TABLE forward_events (
        seq INTEGER PRIMARY KEY,
        record_type TEXT NOT NULL,
        recorded_at_iso TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        prev_record_sha256 TEXT NOT NULL,
        record_sha256 TEXT NOT NULL
      );
    `);

    db.exec('BEGIN IMMEDIATE;');
    try {
      if (verified.state) {
        const st = verified.state;
        db.prepare(
          `INSERT INTO forward_run_meta (
            run_id, config_freeze_sha256, started_date, latest_step_index,
            settled_trading_days, missed_seal_count, consecutive_witness_missing,
            status, halt_reason, chain_head_seq, chain_head_sha256, gate_summary_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          st.runId,
          st.configFreezeSha256,
          st.startedDate,
          st.latestStepIndex,
          st.settledTradingDays,
          st.missedSealCount,
          st.consecutiveWitnessMissing,
          st.status,
          st.haltReason,
          st.headSeq,
          st.headSha256,
          st.latestGateSummary ? canonicalJsonStringify(st.latestGateSummary) : null,
        );

        const insertEvent = db.prepare(
          `INSERT INTO forward_events (
            seq, record_type, recorded_at_iso, payload_json, prev_record_sha256, record_sha256
          ) VALUES (?, ?, ?, ?, ?, ?)`,
        );

        const insertIntent = db.prepare(
          `INSERT INTO forward_intents (
            seq, step_index, signal_date, target_exec_date, is_rebalance_day,
            kospi_bull_gate, input_bars_snapshot_sha256, targets_json, pending_exits_json,
            prev_seal_sha256, seal_sha256, witness_status, witness_receipt_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        const insertSettlement = db.prepare(
          `INSERT INTO forward_settlements (
            seq, step_index, exec_date, settlement_mode, intent_seal_sha256,
            slippage_bps, portfolio_id, cash_won, receivable_div_won, market_value_won,
            equity_won, drawdown_pct, max_drawdown_pct, cum_fee_won, cum_tx_tax_won,
            cum_income_tax_won, max_daily_adv_pct, halted_codes_json, positions_json,
            settlement_sha256
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        const insertTrade = db.prepare(
          `INSERT INTO forward_trades (
            seq, exec_date, portfolio_id, slippage_bps, code, side,
            ref_open_raw, exec_price_raw, qty, gross_won, fee_won,
            sell_tx_tax_won, withheld_tax_won, ex_ante_20d_adv_won,
            ex_ante_20d_adv_pct, defer_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );

        const actualIdsSet = new Set<string>(FORWARD_ACTUAL_PORTFOLIO_IDS);

        for (const rec of verified.records) {
          insertEvent.run(
            rec.seq,
            rec.recordType,
            rec.recordedAtIso,
            canonicalJsonStringify(rec.payload),
            rec.prevRecordSha256,
            rec.recordSha256,
          );

          if (rec.recordType === 'INTENT_SEALED') {
            const p = rec.payload as ForwardChainPayloadByType['INTENT_SEALED'];
            const witness = st.witnessByIntentSeq.get(rec.seq);
            insertIntent.run(
              rec.seq,
              p.stepIndex,
              p.signalDate,
              p.targetExecDate,
              p.isRebalanceDay ? 1 : 0,
              p.kospiBullGate ? 1 : 0,
              p.inputBarsSnapshotSha256,
              canonicalJsonStringify(p.targets),
              canonicalJsonStringify({
                bps5: p.pendingExits5bp,
                bps10: p.pendingExits10bp,
              }),
              rec.prevRecordSha256,
              rec.recordSha256,
              witness?.status ?? 'pending',
              witness?.receiptId ?? null,
            );
            intentRowCount += 1;
          } else if (rec.recordType === 'SETTLEMENT_SEALED') {
            const p = rec.payload as ForwardChainPayloadByType['SETTLEMENT_SEALED'];
            for (const summary of [...p.summaries5bp, ...p.summaries10bp]) {
              const ledgerMap =
                summary.slippageBps === 5 ? p.portfolios5bp : p.portfolios10bp;
              const positionsObj = actualIdsSet.has(summary.portfolioId)
                ? ledgerMap[summary.portfolioId as ForwardActualPortfolioId]?.positions ?? {}
                : {};
              insertSettlement.run(
                rec.seq,
                p.stepIndex,
                p.execDate,
                p.settlementMode,
                p.intentSealSha256,
                summary.slippageBps,
                summary.portfolioId,
                summary.cashWon,
                summary.receivableDivWon,
                summary.marketValueWon,
                summary.equityWon,
                summary.drawdownPct,
                summary.maxDrawdownPct,
                summary.cumFeeWon,
                summary.cumSellTxTaxWon,
                summary.cumIncomeTaxWon,
                summary.maxDailyAdvPct,
                canonicalJsonStringify(summary.haltedCodes),
                canonicalJsonStringify(positionsObj),
                rec.recordSha256,
              );
              settlementRowCount += 1;
            }
            for (const tr of p.trades) {
              insertTrade.run(
                rec.seq,
                tr.execDate,
                tr.portfolioId,
                tr.slippageBps,
                tr.code,
                tr.side,
                tr.refOpenRaw,
                tr.execPriceRaw,
                tr.qty,
                tr.grossWon,
                tr.feeWon,
                tr.sellTxTaxWon,
                tr.withheldTaxWon,
                tr.exAnte20dAdvWon,
                tr.exAnte20dAdvPct,
                tr.deferReason,
              );
              tradeRowCount += 1;
            }
          }
        }
      }
      db.exec('COMMIT;');
    } catch (txErr) {
      db.exec('ROLLBACK;');
      throw txErr;
    }

    const icRow = db.prepare('PRAGMA integrity_check').get() as
      | { integrity_check?: string }
      | undefined;
    integrityCheck = String(icRow?.integrity_check ?? '');
    if (integrityCheck !== 'ok') {
      throw new ForwardPaperError(
        'SQLITE_PROJECTION_FAILED',
        `파생 SQLite integrity_check에 실패했습니다(${integrityCheck}).`,
      );
    }
  } finally {
    db.close();
  }

  chmodSync(tmpPath, 0o600);
  assertNotSymlinkIfExists(paths.sqlitePath, '파생 SQLite 최종 경로');
  renameSync(tmpPath, paths.sqlitePath);
  chmodSync(paths.sqlitePath, 0o600);

  for (const oldSidecar of [`${paths.sqlitePath}-wal`, `${paths.sqlitePath}-shm`]) {
    if (existsSync(oldSidecar)) {
      unlinkSync(oldSidecar);
    }
  }

  return {
    sqlitePath: paths.sqlitePath,
    journalMode,
    integrityCheck,
    recordCount: verified.recordCount,
    intentRowCount,
    settlementRowCount,
    tradeRowCount,
  };
}

// ============================================================================
// Slice 3: 외부 타임스탬프 증인 영수증 JSONL · 보조 기업행위 로더 · 이중 시세 캐시 · 60일 롤링 백업
// ============================================================================

export interface PersistedWitnessReceiptLine extends ExternalWitnessReceiptRecord {
  readonly witnessReceiptId: string;
  readonly publishedAtIso: string;
  readonly targetUrl: string;
  readonly intentSeq: number;
  readonly intentSealSha256: string;
  readonly signalDate: string;
  readonly targetExecDate: string;
  readonly digest: ForwardWitnessDigestPayload;
  readonly witnessKind?: ForwardWitnessChannelKind;
  readonly lateReanchored?: boolean;
  readonly lineSha256: string;
}

/**
 * 반환된 외부(또는 로컬 전용) 증인 영수증을 `witness-receipts.jsonl`에 append-only(`O_APPEND` + `fsync`)로 기록한다.
 */
export function appendForwardWitnessReceipt(
  ledgerDir: string,
  entry: Omit<PersistedWitnessReceiptLine, 'lineSha256'>,
): PersistedWitnessReceiptLine {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: true });
  const unsigned = {
    witnessReceiptId: entry.witnessReceiptId,
    publishedAtIso: entry.publishedAtIso,
    targetUrl: entry.targetUrl,
    intentSeq: entry.intentSeq,
    intentSealSha256: entry.intentSealSha256,
    signalDate: entry.signalDate,
    targetExecDate: entry.targetExecDate,
    digest: entry.digest,
    ...(entry.witnessKind !== undefined ? { witnessKind: entry.witnessKind } : {}),
    ...(entry.lateReanchored !== undefined
      ? { lateReanchored: entry.lateReanchored }
      : {}),
  };
  const lineSha256 = canonicalJsonSha256(unsigned);
  const signed: PersistedWitnessReceiptLine = Object.freeze({
    ...unsigned,
    lineSha256,
  });
  appendJsonLineFsync(paths.witnessReceiptsPath, canonicalJsonStringify(signed));
  return signed;
}

/**
 * `witness-receipts.jsonl`의 모든 영수증을 말단 절단 및 `lineSha256` 무결성 검증과 함께 읽어 반환한다.
 * - 반환 배열은 `verifyWitnessReceiptsAgainstChain({ records, externalReceipts })`에 그대로 전달할 수 있다.
 */
export function readForwardWitnessReceipts(
  ledgerDir: string,
): readonly PersistedWitnessReceiptLine[] {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const tail = inspectJsonlTailReadOnly(paths.witnessReceiptsPath, '외부 증인 영수증 JSONL');
  if (tail.recovered) {
    throw new ForwardPaperError(
      'TRUNCATED_TAIL_DETECTED',
      `외부 증인 영수증 파일('${paths.witnessReceiptsPath}') 말단에 절단된 바이트(${tail.quarantinedBytes}B)가 존재합니다.`,
    );
  }
  const buf = readBoundedRegularFileBuffer(
    paths.witnessReceiptsPath,
    MAX_FORWARD_CHAIN_READ_BYTES,
    '외부 증인 영수증 JSONL',
  );
  if (!buf || buf.length === 0) {
    return Object.freeze([]);
  }
  const lines = buf.toString('utf8').slice(0, -1).split('\n');
  const out: PersistedWitnessReceiptLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0) {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `witness-receipts.jsonl 줄 #${i + 1}이 비어 있습니다.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `witness-receipts.jsonl 줄 #${i + 1}의 JSON 구문이 손상되었습니다.`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `witness-receipts.jsonl 줄 #${i + 1}이 유효한 객체가 아닙니다.`,
      );
    }
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.witnessReceiptId !== 'string' ||
      rec.witnessReceiptId.trim().length === 0 ||
      typeof rec.publishedAtIso !== 'string' ||
      typeof rec.targetUrl !== 'string' ||
      typeof rec.intentSeq !== 'number' ||
      !Number.isSafeInteger(rec.intentSeq) ||
      typeof rec.intentSealSha256 !== 'string' ||
      typeof rec.signalDate !== 'string' ||
      typeof rec.targetExecDate !== 'string' ||
      typeof rec.lineSha256 !== 'string' ||
      !rec.digest ||
      typeof rec.digest !== 'object'
    ) {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `witness-receipts.jsonl 줄 #${i + 1}의 필수 필드가 누락·변조되었습니다.`,
      );
    }
    const expectedLineSha = canonicalJsonSha256({
      witnessReceiptId: rec.witnessReceiptId,
      publishedAtIso: rec.publishedAtIso,
      targetUrl: rec.targetUrl,
      intentSeq: rec.intentSeq,
      intentSealSha256: rec.intentSealSha256,
      signalDate: rec.signalDate,
      targetExecDate: rec.targetExecDate,
      digest: rec.digest,
      ...(rec.witnessKind !== undefined ? { witnessKind: rec.witnessKind } : {}),
      ...(rec.lateReanchored !== undefined
        ? { lateReanchored: rec.lateReanchored }
        : {}),
    });
    if (rec.lineSha256 !== expectedLineSha) {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `witness-receipts.jsonl 줄 #${i + 1}의 lineSha256 해시가 불일치합니다.`,
      );
    }
    out.push(Object.freeze(rec as unknown as PersistedWitnessReceiptLine));
  }
  return Object.freeze(out);
}

const STD_CA_EVENT_TYPE_SET: ReadonlySet<string> = new Set(CORPORATE_ACTION_EVENT_TYPES);
const STD_CA_SOURCE_KIND_SET: ReadonlySet<string> = new Set(CORPORATE_ACTION_SOURCE_KINDS);
const AUX_CA_EVENT_TYPE_SET: ReadonlySet<string> = new Set([
  'etf_distribution',
  'delisting',
  'merger_terms',
  'share_listing_or_pay_schedule',
  'no_corporate_action_verified',
  'data_anomaly_cleared',
]);

/**
 * `paper-forward/aux-events.jsonl`을 읽기 전용으로 파싱하여 verified 보조 기업행위(`auxEvents`)와
 * (포함된 경우) verified 표준 기업행위(`verifiedEvents`)를 추출한다.
 */
export function readForwardAuxEventsJsonl(ledgerDir: string): ForwardCorporateActionBundle {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const tail = inspectJsonlTailReadOnly(paths.auxEventsPath, '보조 기업행위 JSONL');
  if (tail.recovered) {
    throw new ForwardPaperError(
      'TRUNCATED_TAIL_DETECTED',
      `보조 기업행위 파일('${paths.auxEventsPath}') 말단에 절단된 바이트(${tail.quarantinedBytes}B)가 존재합니다.`,
    );
  }
  const buf = readBoundedRegularFileBuffer(
    paths.auxEventsPath,
    MAX_FORWARD_CHAIN_READ_BYTES,
    '보조 기업행위 JSONL',
  );
  if (!buf || buf.length === 0) {
    return { verifiedEvents: [], auxEvents: [] };
  }

  const lines = buf.toString('utf8').slice(0, -1).split('\n');
  const verifiedEvents: CorporateActionEventRecord[] = [];
  const auxEvents: ForwardPaperAuxEvent[] = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.trim();
    if (raw.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `aux-events.jsonl 줄 #${i + 1}의 JSON 파싱에 실패했습니다.`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `aux-events.jsonl 줄 #${i + 1}이 유효한 이벤트 객체가 아닙니다.`,
      );
    }
    const obj = parsed as Record<string, unknown>;
    const eventType = typeof obj.eventType === 'string' ? obj.eventType : '';
    if (AUX_CA_EVENT_TYPE_SET.has(eventType)) {
      if (obj.verified === true) {
        auxEvents.push(obj as unknown as ForwardPaperAuxEvent);
      }
    } else if (STD_CA_EVENT_TYPE_SET.has(eventType)) {
      if (obj.verified !== false && obj.status !== 'draft' && obj.status !== 'rejected') {
        verifiedEvents.push(obj as unknown as CorporateActionEventRecord);
      }
    } else {
      throw new ForwardPaperError(
        'HASH_TAMPER_DETECTED',
        `aux-events.jsonl 줄 #${i + 1}의 알 수 없는 eventType('${eventType}')입니다.`,
      );
    }
  }

  return { verifiedEvents, auxEvents };
}

/**
 * 외부 읽기 전용 SQLite 파일에 `corporate_action_events` 및 `corporate_action_ledger_versions`가 존재하면
 * 최신 `status = 'verified'` 버전의 해시 무결성을 대조한 뒤 verified 표준 기업행위 레코드만 추출한다.
 * - 상시 운영 보호 경로(`~/.local/share/gon-stock03/data` 등)는 `UNSAFE_LEDGER_PATH`로 원천 차단한다.
 */
export function readVerifiedCorporateActionsFromSqliteReadOnly(
  sqliteFilePath: string,
): readonly CorporateActionEventRecord[] {
  const absPath = resolve(sqliteFilePath.trim());
  assertNoSymlinkAlongAncestors(absPath, '기업행위 읽기 전용 SQLite');
  assertNotOverlappingProtectedLiveDirs(absPath, '기업행위 읽기 전용 SQLite');

  const opened = openVerifiedRegularReadFd(absPath, '기업행위 읽기 전용 SQLite');
  if (opened === null) {
    return Object.freeze([]);
  }
  closeSync(opened.fd);

  const db = new DatabaseSync(absPath, { readOnly: true });
  try {
    const tables = new Set(
      (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
          name: unknown;
        }>
      ).map((r) => String(r.name)),
    );
    if (!tables.has('corporate_action_events')) {
      return Object.freeze([]);
    }

    if (tables.has('corporate_action_ledger_versions')) {
      const verRow = db
        .prepare(
          "SELECT version, events_sha256 FROM corporate_action_ledger_versions WHERE status = 'verified' ORDER BY version DESC LIMIT 1",
        )
        .get() as { version?: unknown; events_sha256?: unknown } | undefined;
      if (!verRow) {
        return Object.freeze([]);
      }
      const verNum = Number(verRow.version);
      const storedSha =
        typeof verRow.events_sha256 === 'string' ? verRow.events_sha256 : '';
      if (!Number.isSafeInteger(verNum) || verNum < 1 || !/^[0-9a-f]{64}$/.test(storedSha)) {
        throw new ForwardPaperError(
          'HASH_TAMPER_DETECTED',
          `corporate_action_ledger_versions(version=${String(verRow.version)}) 헤더가 손상되었습니다.`,
        );
      }
      const rows = db
        .prepare(
          'SELECT * FROM corporate_action_events WHERE ledger_version <= ? ORDER BY code ASC, ex_date ASC, event_id ASC',
        )
        .all(verNum) as Array<Record<string, unknown>>;

      const events: CorporateActionEventRecord[] = rows.map((row) => {
        const eventType = String(row.event_type);
        const sourceKind = String(row.source_kind);
        if (!STD_CA_EVENT_TYPE_SET.has(eventType) || !STD_CA_SOURCE_KIND_SET.has(sourceKind)) {
          throw new ForwardPaperError(
            'HASH_TAMPER_DETECTED',
            `corporate_action_events 레코드('${String(row.event_id)}')의 event_type 또는 source_kind가 유효하지 않습니다.`,
          );
        }
        return {
          eventId: String(row.event_id),
          code: String(row.code),
          eventType: eventType as CorporateActionEventType,
          announceDate: String(row.announce_date),
          exDate: String(row.ex_date),
          ratioNum: Number(row.ratio_num),
          ratioDen: Number(row.ratio_den),
          exBasePrice: row.ex_base_price === null ? null : Number(row.ex_base_price),
          prevCloseRef: row.prev_close_ref === null ? null : Number(row.prev_close_ref),
          cashAmount: row.cash_amount === null ? null : Number(row.cash_amount),
          sourceKind: sourceKind as CorporateActionSourceKind,
          sourceUrl: String(row.source_url),
          sourceDocSha256: String(row.source_doc_sha256),
          ruleVersion: String(row.rule_version),
          supersedesEventId:
            row.supersedes_event_id === null ? null : String(row.supersedes_event_id),
          ledgerVersion: Number(row.ledger_version),
          recordedAt: String(row.recorded_at),
        };
      });

      const recomputed = computeCorporateActionEventsSha256(events, {
        enforceAnnounceLeExDate: true,
      });
      if (recomputed.sha256 !== storedSha) {
        throw new ForwardPaperError(
          'HASH_TAMPER_DETECTED',
          `corporate_action_events verified 해시(${recomputed.sha256.slice(0, 12)})가 버전 헤더(${storedSha.slice(0, 12)})와 불일치합니다.`,
        );
      }
      return Object.freeze(events);
    }

    return Object.freeze([]);
  } finally {
    db.close();
  }
}

/**
 * 읽기 전용 `corporate_action_events` SQLite(선택)와 `paper-forward/aux-events.jsonl`을 병합해 중복 없는 기업행위 번들을 반환한다.
 */
export function loadMergedForwardCorporateActionsReadOnly(params: {
  readonly ledgerDir: string;
  readonly corporateActionsSqlitePath?: string;
}): ForwardCorporateActionBundle {
  const fromAuxFile = readForwardAuxEventsJsonl(params.ledgerDir);
  const fromSqlite =
    params.corporateActionsSqlitePath && params.corporateActionsSqlitePath.trim().length > 0
      ? readVerifiedCorporateActionsFromSqliteReadOnly(params.corporateActionsSqlitePath)
      : [];

  const stdById = new Map<string, CorporateActionEventRecord>();
  for (const ev of fromSqlite) {
    stdById.set(ev.eventId, ev);
  }
  for (const ev of fromAuxFile.verifiedEvents ?? []) {
    stdById.set(ev.eventId, ev);
  }
  const auxById = new Map<string, ForwardPaperAuxEvent>();
  for (const ev of fromAuxFile.auxEvents ?? []) {
    auxById.set(ev.eventId, ev);
  }

  const verifiedEvents = Array.from(stdById.values()).sort(
    (a, b) =>
      compareAsciiLex(a.code, b.code) ||
      compareAsciiLex(a.exDate, b.exDate) ||
      compareAsciiLex(a.eventId, b.eventId),
  );
  const auxEvents = Array.from(auxById.values()).sort(
    (a, b) =>
      compareAsciiLex(a.code, b.code) ||
      compareAsciiLex(a.exDate, b.exDate) ||
      compareAsciiLex(a.eventId, b.eventId),
  );

  return { verifiedEvents, auxEvents };
}

export interface PersistedDualSymbolBarCache {
  readonly schemaVersion: 1;
  readonly code: string;
  readonly name: string;
  readonly instrumentKind: ResearchInstrumentKind;
  readonly updatedAsOfDate: string;
  readonly rawBars: readonly ResearchDailyBar[];
  readonly adjustedBars: readonly ResearchDailyBar[];
}

/**
 * 종목별 로컬 이중 시세(`raw` + `adjusted`) 캐시를 안전하게 읽는다(미존재·손상 시 `null` 반환으로 자동 260봉 재동기화 유도).
 */
export function readDualSymbolBarCache(
  ledgerDir: string,
  code: string,
): PersistedDualSymbolBarCache | null {
  if (!/^\d{6}$/.test(code)) return null;
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const filePath = join(paths.dualBarsDir, `${code}.json`);
  const buf = readBoundedRegularFileBuffer(
    filePath,
    16 * 1024 * 1024,
    `이중 일봉 캐시(${code})`,
  );
  if (!buf || buf.length === 0) return null;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as PersistedDualSymbolBarCache;
    if (
      parsed.schemaVersion !== 1 ||
      parsed.code !== code ||
      !Array.isArray(parsed.rawBars) ||
      !Array.isArray(parsed.adjustedBars)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 종목별 로컬 이중 시세(`raw` + `adjusted`) 캐시를 `0700`/`0600` 원자적 `tmp -> rename`으로 저장한다.
 */
export function writeDualSymbolBarCacheAtomic(
  ledgerDir: string,
  payload: PersistedDualSymbolBarCache,
): void {
  if (!/^\d{6}$/.test(payload.code)) {
    throw new ForwardPaperError(
      'ENGINE_INVARIANT_BUG_OR_TAMPER',
      `유효하지 않은 캐시 종목코드('${payload.code}')입니다.`,
    );
  }
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: true });
  assertNoSymlinkAlongAncestors(paths.dualBarsDir, '이중 일봉 캐시 디렉터리');
  if (!existsSync(paths.dualBarsDir)) {
    mkdirSync(paths.dualBarsDir, { recursive: true, mode: 0o700 });
  }
  chmodSync(paths.dualBarsDir, 0o700);

  const finalPath = join(paths.dualBarsDir, `${payload.code}.json`);
  const tmpPath = join(
    paths.dualBarsDir,
    `.${payload.code}.json.tmp-${randomUUID().slice(0, 12)}`,
  );
  assertNotSymlinkIfExists(finalPath, '이중 일봉 캐시 파일');
  assertNotSymlinkIfExists(tmpPath, '이중 일봉 캐시 임시 파일');

  const rawText = `${canonicalJsonStringify(payload)}\n`;
  writeFileSync(tmpPath, rawText, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, finalPath);
  chmodSync(finalPath, 0o600);
}

export interface ForwardBackupFileEntry {
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ForwardBackupManifest {
  readonly schemaVersion: 1;
  readonly snapshotDate: string;
  readonly createdAtIso: string;
  readonly ledgerDir: string;
  readonly retentionLimit: number;
  readonly files: readonly ForwardBackupFileEntry[];
  readonly manifestPayloadSha256: string;
}

export interface ForwardRollingBackupResult {
  readonly backupRootDir: string;
  readonly snapshotDir: string;
  readonly manifestPath: string;
  readonly manifest: ForwardBackupManifest;
  readonly retainedSnapshots: readonly string[];
  readonly prunedSnapshots: readonly string[];
}

const SNAPSHOT_DIR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function normalizeBackupSnapshotIsoDate(raw: string): string {
  const trimmed = raw.trim();
  const iso = /^\d{8}$/.test(trimmed)
    ? `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`
    : trimmed;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `백업 스냅샷 날짜 형식('${raw}')이 올바르지 않습니다(YYYY-MM-DD 필수).`,
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  if (month < 1 || month > 12 || day < 1 || day > maxDay) {
    throw new ForwardPaperError(
      'INVALID_CALENDAR_DAY',
      `백업 스냅샷 달력 날짜('${raw}')가 유효하지 않습니다.`,
    );
  }
  return iso;
}

/**
 * `m3`: 정산 성공 직후 `paper-forward/backups/YYYY-MM-DD/`(또는 지정 전용 백업 루트)에
 * 정본 JSONL·보조 이벤트·증인 영수증·파생 SQLite와 SHA-256 매니페스트를 원자적으로 백업하고,
 * 최근 `60`개(기본값) 스냅샷을 초과하는 오래된 백업만 로테이션 정리한다(운영 `--data-dir` 백업과 100% 독립).
 */
export function createForwardPaperRollingBackup(params: {
  readonly ledgerDir: string;
  readonly snapshotDate: string; // 'YYYY-MM-DD'
  readonly createdAtIso: string;
  readonly backupRootDir?: string;
  readonly retentionCount?: number;
}): ForwardRollingBackupResult {
  const snapshotIso = normalizeBackupSnapshotIsoDate(params.snapshotDate);
  const retentionLimit = Math.max(
    1,
    Math.trunc(params.retentionCount ?? DEFAULT_FORWARD_BACKUP_RETENTION_COUNT),
  );
  const paths = resolveSafeForwardLedgerPaths(params.ledgerDir, { ensureDir: false });
  const backupRootDir = resolve(
    params.backupRootDir && params.backupRootDir.trim().length > 0
      ? params.backupRootDir.trim()
      : paths.defaultBackupsDir,
  );

  assertNoSymlinkAlongAncestors(backupRootDir, '전진 검증 전용 백업 루트');
  assertNotOverlappingProtectedLiveDirs(backupRootDir, '전진 검증 전용 백업 루트');
  if (
    isPathInsideOrEqual(paths.ledgerDir, backupRootDir) ||
    isPathInsideOrEqual(backupRootDir, paths.dualBarsDir) ||
    isPathInsideOrEqual(paths.dualBarsDir, backupRootDir)
  ) {
    throw new ForwardPaperError(
      'UNSAFE_LEDGER_PATH',
      `전용 백업 루트('${backupRootDir}')는 원장 상위 디렉터리이거나 이중 일봉 캐시 디렉터리와 중첩될 수 없습니다.`,
    );
  }

  if (!existsSync(backupRootDir)) {
    mkdirSync(backupRootDir, { recursive: true, mode: 0o700 });
  }
  chmodSync(backupRootDir, 0o700);

  const candidateFiles: ReadonlyArray<{ readonly fileName: string; readonly srcPath: string; readonly required: boolean }> = [
    { fileName: FORWARD_CHAIN_FILENAME, srcPath: paths.chainPath, required: true },
    { fileName: FORWARD_BAR_SNAPSHOTS_FILENAME, srcPath: paths.barSnapshotsPath, required: true },
    { fileName: FORWARD_AUX_EVENTS_FILENAME, srcPath: paths.auxEventsPath, required: false },
    { fileName: FORWARD_WITNESS_RECEIPTS_FILENAME, srcPath: paths.witnessReceiptsPath, required: false },
    { fileName: FORWARD_SQLITE_FILENAME, srcPath: paths.sqlitePath, required: false },
  ];

  const stagingDir = join(
    backupRootDir,
    `.staging-${snapshotIso}-${randomUUID().slice(0, 12)}`,
  );
  assertNotSymlinkIfExists(stagingDir, '백업 스테이징 디렉터리');
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
  chmodSync(stagingDir, 0o700);

  try {
    const backedUpFiles: ForwardBackupFileEntry[] = [];
    for (const item of candidateFiles) {
      const buf = readBoundedRegularFileBuffer(
        item.srcPath,
        64 * 1024 * 1024,
        `백업 원본(${item.fileName})`,
      );
      if (buf === null) {
        if (item.required) {
          throw new ForwardPaperError(
            'ENGINE_INVARIANT_BUG_OR_TAMPER',
            `필수 정본 파일('${item.srcPath}')이 존재하지 않아 백업을 생성할 수 없습니다.`,
          );
        }
        continue;
      }
      const expectedSha = createHash('sha256').update(buf).digest('hex');
      const dstPath = join(stagingDir, item.fileName);
      writeFileSync(dstPath, buf, { mode: 0o600 });
      chmodSync(dstPath, 0o600);

      // 복사 직후 디스크 바이트를 재읽기해 SHA-256 일치 검증
      const verifyBuf = readBoundedRegularFileBuffer(
        dstPath,
        64 * 1024 * 1024,
        `백업 검증(${item.fileName})`,
      );
      const actualSha = verifyBuf
        ? createHash('sha256').update(verifyBuf).digest('hex')
        : '';
      if (actualSha !== expectedSha || !verifyBuf || verifyBuf.length !== buf.length) {
        throw new ForwardPaperError(
          'ENGINE_INVARIANT_BUG_OR_TAMPER',
          `백업 파일('${item.fileName}') SHA-256 사후 대조 검증에 실패했습니다.`,
        );
      }
      backedUpFiles.push({
        fileName: item.fileName,
        sizeBytes: buf.length,
        sha256: expectedSha,
      });
    }

    const unsignedManifest = {
      schemaVersion: 1 as const,
      snapshotDate: snapshotIso,
      createdAtIso: params.createdAtIso,
      ledgerDir: paths.ledgerDir,
      retentionLimit,
      files: backedUpFiles,
    };
    const manifestPayloadSha256 = canonicalJsonSha256(unsignedManifest);
    const manifest: ForwardBackupManifest = Object.freeze({
      ...unsignedManifest,
      manifestPayloadSha256,
    });

    const stagingManifestPath = join(stagingDir, 'manifest.json');
    writeFileSync(
      stagingManifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
    chmodSync(stagingManifestPath, 0o600);

    const targetSnapshotDir = join(backupRootDir, snapshotIso);
    assertNotSymlinkIfExists(targetSnapshotDir, '백업 스냅샷 디렉터리');
    if (existsSync(targetSnapshotDir)) {
      const oldTrash = join(
        backupRootDir,
        `.old-${snapshotIso}-${randomUUID().slice(0, 12)}`,
      );
      renameSync(targetSnapshotDir, oldTrash);
      try {
        renameSync(stagingDir, targetSnapshotDir);
      } catch (swapErr) {
        if (!existsSync(targetSnapshotDir) && existsSync(oldTrash)) {
          renameSync(oldTrash, targetSnapshotDir);
        }
        throw swapErr;
      }
      rmSync(oldTrash, { recursive: true, force: true });
    } else {
      renameSync(stagingDir, targetSnapshotDir);
    }
    chmodSync(targetSnapshotDir, 0o700);

    // 60개 초과 오래된 YYYY-MM-DD 스냅샷 로테이션 정리
    const allSnapshotNames = readdirSync(backupRootDir)
      .filter((name) => {
        if (!SNAPSHOT_DIR_DATE_PATTERN.test(name)) return false;
        const full = join(backupRootDir, name);
        const st = lstatSync(full);
        return !st.isSymbolicLink() && st.isDirectory();
      })
      .sort(compareAsciiLex);

    const prunedSnapshots: string[] = [];
    while (allSnapshotNames.length > retentionLimit) {
      const oldest = allSnapshotNames.shift()!;
      const oldestPath = join(backupRootDir, oldest);
      assertNotSymlinkIfExists(oldestPath, '오래된 백업 삭제 대상');
      rmSync(oldestPath, { recursive: true, force: true });
      prunedSnapshots.push(oldest);
    }

    return {
      backupRootDir,
      snapshotDir: targetSnapshotDir,
      manifestPath: join(targetSnapshotDir, 'manifest.json'),
      manifest,
      retainedSnapshots: Object.freeze([...allSnapshotNames]),
      prunedSnapshots: Object.freeze(prunedSnapshots),
    };
  } finally {
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

// ============================================================================
// PR #512 MN-1b & M2: 디스크 `latest-scores.json` 재해시(`snapshotSha256`) ↔ 해시체인 교차 검증
// ============================================================================

/**
 * 검증된 `latest-scores.json` 스냅샷의 전체 내용(`ledgerRef` 사후 역참조 제외 정본)에 대해
 * 해시 체인 규약(`canonicalJsonSha256`)과 동일한 64자리 소문자 SHA-256 해시를 산출한다.
 */
export function computeAiAlphaLatestScoresSnapshotSha256(
  snapshot: AiAlphaLatestScoresSnapshotV1,
): string {
  const validated = validateAiAlphaLatestScoresSnapshot(snapshot);
  const { ledgerRef: _ignoredLedgerRef, ...producerPayload } = validated;
  return canonicalJsonSha256(producerPayload);
}

export type AiAlphaLatestScoresVerificationErrorCode =
  | ForwardPaperError['code']
  | 'LATEST_SCORES_PATH_INVALID'
  | 'LATEST_SCORES_SCHEMA_INVALID'
  | 'LATEST_SCORES_DATE_MISMATCH'
  | 'LATEST_SCORES_LEDGER_REF_MISSING'
  | 'LATEST_SCORES_INTENT_SEAL_NOT_FOUND'
  | 'LATEST_SCORES_LEDGER_REF_MISMATCH'
  | 'LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH';

export interface AiAlphaLatestScoresChainVerificationResult {
  readonly valid: boolean;
  readonly linked: boolean;
  readonly filePath: string;
  readonly asOfDate: string | null;
  readonly recomputedSnapshotSha256: string | null;
  readonly sealedSnapshotSha256: string | null;
  readonly matchedIntentSeq: number | null;
  readonly errorCode: AiAlphaLatestScoresVerificationErrorCode | null;
  readonly detail: string;
}

/**
 * PR #512 M2: 디스크의 `latest-scores.json`을 실제로 읽어 스키마 검증 및 `snapshotSha256` 재해시를 수행하고,
 * 전진검증 정본 해시체인(`INTENT_SEALED`)의 `aiAlphaSnapshotSha256`·트랙별 `snapshotSha256`·`ledgerRef`와 양방향 교차 검증한다.
 */
export function verifyAiAlphaLatestScoresAgainstForwardChain(params: {
  readonly ledgerDir: string;
  readonly latestScoresFilePath: string;
}): AiAlphaLatestScoresChainVerificationResult {
  const rawFile = typeof params.latestScoresFilePath === 'string' ? params.latestScoresFilePath.trim() : '';
  if (rawFile.length === 0 || rawFile.includes('\0')) {
    return {
      valid: false,
      linked: false,
      filePath: rawFile,
      asOfDate: null,
      recomputedSnapshotSha256: null,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: 'LATEST_SCORES_PATH_INVALID',
      detail: 'latest-scores.json 파일 경로가 비어 있거나 유효하지 않습니다.',
    };
  }
  const absFile = resolve(rawFile);
  const st = lstatSync(absFile, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_ARTIFACT_JSON_BYTES) {
    return {
      valid: false,
      linked: false,
      filePath: absFile,
      asOfDate: null,
      recomputedSnapshotSha256: null,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: 'LATEST_SCORES_PATH_INVALID',
      detail: `latest-scores.json 대상이 크기 상한 이하의 일반 파일이 아닙니다(${absFile}).`,
    };
  }

  let validated: AiAlphaLatestScoresSnapshotV1;
  try {
    const parsed: unknown = JSON.parse(readFileSync(absFile, 'utf8'));
    validated = validateAiAlphaLatestScoresSnapshot(parsed);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code: AiAlphaLatestScoresVerificationErrorCode =
      err instanceof ArtifactValidationError
        ? 'LATEST_SCORES_SCHEMA_INVALID'
        : 'LATEST_SCORES_SCHEMA_INVALID';
    return {
      valid: false,
      linked: false,
      filePath: absFile,
      asOfDate: null,
      recomputedSnapshotSha256: null,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: code,
      detail: `latest-scores.json 스키마 검증 실패: ${msg}`,
    };
  }

  const recomputedSha = computeAiAlphaLatestScoresSnapshotSha256(validated);
  const chainReport = verifyForwardPaperChain(params.ledgerDir);
  if (!chainReport.valid) {
    return {
      valid: false,
      linked: false,
      filePath: absFile,
      asOfDate: validated.asOfDate,
      recomputedSnapshotSha256: recomputedSha,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: chainReport.errorCode ?? 'HASH_TAMPER_DETECTED',
      detail: `전진검증 해시체인 무결성 검증 실패: ${chainReport.detail}`,
    };
  }

  const ref = validated.ledgerRef ?? null;
  if (ref === null) {
    const hasRegisteredAiTracksInChain = Boolean(
      chainReport.state?.frozenConfig.aiAlphaTracks &&
        chainReport.state.frozenConfig.aiAlphaTracks.length > 0,
    );
    const hasSealedAiSnapshotInChain = chainReport.records.some(
      (r) =>
        r.recordType === 'INTENT_SEALED' &&
        (typeof (r.payload as IntentSealedPayload).aiAlphaSnapshotSha256 === 'string' ||
          (r.payload as IntentSealedPayload).aiAlphaIntents !== undefined),
    );
    if (hasRegisteredAiTracksInChain || hasSealedAiSnapshotInChain) {
      return {
        valid: false,
        linked: false,
        filePath: absFile,
        asOfDate: validated.asOfDate,
        recomputedSnapshotSha256: recomputedSha,
        sealedSnapshotSha256: null,
        matchedIntentSeq: null,
        errorCode: 'LATEST_SCORES_LEDGER_REF_MISSING',
        detail:
          '전진검증 체인에 AI Alpha 트랙 또는 봉인 스냅샷이 존재하나 디스크 latest-scores.json에 ledgerRef 역참조가 누락되었습니다.',
      };
    }
    return {
      valid: true,
      linked: false,
      filePath: absFile,
      asOfDate: validated.asOfDate,
      recomputedSnapshotSha256: recomputedSha,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: null,
      detail: 'AI 트랙 미등록 원장이므로 스냅샷 정본 해시만 검증되었습니다(ledgerRef=null).',
    };
  }

  if (ref.signalDate !== validated.asOfDate) {
    return {
      valid: false,
      linked: false,
      filePath: absFile,
      asOfDate: validated.asOfDate,
      recomputedSnapshotSha256: recomputedSha,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: 'LATEST_SCORES_DATE_MISMATCH',
      detail: `latest-scores asOfDate(${validated.asOfDate})와 ledgerRef.signalDate(${ref.signalDate})가 불일치합니다.`,
    };
  }

  const matchedIntent = chainReport.records.find(
    (r): r is ForwardChainRecord<'INTENT_SEALED'> =>
      r.recordType === 'INTENT_SEALED' && r.recordSha256 === ref.intentSealSha256,
  );
  if (!matchedIntent) {
    return {
      valid: false,
      linked: false,
      filePath: absFile,
      asOfDate: validated.asOfDate,
      recomputedSnapshotSha256: recomputedSha,
      sealedSnapshotSha256: null,
      matchedIntentSeq: null,
      errorCode: 'LATEST_SCORES_INTENT_SEAL_NOT_FOUND',
      detail: `체인에서 ledgerRef.intentSealSha256(${ref.intentSealSha256})에 해당하는 INTENT_SEALED 레코드를 찾을 수 없습니다.`,
    };
  }

  const p = matchedIntent.payload;
  if (
    matchedIntent.runId !== ref.runId ||
    p.signalDate !== ref.signalDate ||
    p.targetExecDate !== ref.targetExecDate ||
    p.stepIndex !== ref.stepIndex ||
    p.inputBarsSnapshotSha256 !== ref.inputBarsSnapshotSha256
  ) {
    return {
      valid: false,
      linked: false,
      filePath: absFile,
      asOfDate: validated.asOfDate,
      recomputedSnapshotSha256: recomputedSha,
      sealedSnapshotSha256: p.aiAlphaSnapshotSha256 ?? null,
      matchedIntentSeq: matchedIntent.seq,
      errorCode: 'LATEST_SCORES_LEDGER_REF_MISMATCH',
      detail: `ledgerRef 메타데이터(runId/signalDate/targetExecDate/stepIndex/inputBarsSnapshotSha256)가 INTENT_SEALED(seq=${matchedIntent.seq})와 불일치합니다.`,
    };
  }

  const sealedTopSha = p.aiAlphaSnapshotSha256 ?? null;
  if (!sealedTopSha || sealedTopSha !== recomputedSha) {
    return {
      valid: false,
      linked: true,
      filePath: absFile,
      asOfDate: validated.asOfDate,
      recomputedSnapshotSha256: recomputedSha,
      sealedSnapshotSha256: sealedTopSha,
      matchedIntentSeq: matchedIntent.seq,
      errorCode: 'LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH',
      detail: `디스크 latest-scores.json 재해시(${recomputedSha})가 INTENT_SEALED(seq=${matchedIntent.seq})의 봉인 해시(${String(sealedTopSha)})와 불일치합니다.`,
    };
  }

  if (p.aiAlphaIntents) {
    for (const [tid, trackIntent] of Object.entries(p.aiAlphaIntents)) {
      if (!trackIntent) continue;
      if (trackIntent.snapshotSha256 !== recomputedSha) {
        return {
          valid: false,
          linked: true,
          filePath: absFile,
          asOfDate: validated.asOfDate,
          recomputedSnapshotSha256: recomputedSha,
          sealedSnapshotSha256: trackIntent.snapshotSha256 ?? null,
          matchedIntentSeq: matchedIntent.seq,
          errorCode: 'LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH',
          detail: `트랙(${tid}) 인텐트의 봉인 snapshotSha256(${String(trackIntent.snapshotSha256)})이 디스크 재해시(${recomputedSha})와 불일치합니다.`,
        };
      }
    }
  }

  return {
    valid: true,
    linked: true,
    filePath: absFile,
    asOfDate: validated.asOfDate,
    recomputedSnapshotSha256: recomputedSha,
    sealedSnapshotSha256: sealedTopSha,
    matchedIntentSeq: matchedIntent.seq,
    errorCode: null,
    detail: `latest-scores.json 재해시(${recomputedSha.slice(0, 12)})가 INTENT_SEALED(seq=${matchedIntent.seq})와 일치합니다.`,
  };
}
