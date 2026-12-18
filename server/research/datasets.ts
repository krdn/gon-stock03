/**
 * 연구 데이터셋 로더 및 읽기 전용 요약 모듈.
 * - 허용 데이터셋 ID 화이트리스트('synthetic-regime-benchmark' | 'observed-daily-local')만 처리한다.
 * - 'observed-daily-local'은 운영 workspace.sqlite를 오직 `new DatabaseSync(path, { readOnly: true })`로만 열어
 *   일봉을 조회하며, 파일이나 테이블이 부재할 때 절대 파일을 생성·수정하지 않고 빈 요약을 반환한다.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createTrainBenchmarkUniverse } from '../../shared/quant/benchmark-data.ts';
import {
  CORPORATE_ACTION_RULE_VERSION,
  compareAsciiLex,
  computeCorporateActionEventsSha256,
  computeExDateBasePrice,
  deriveAsOfAdjustmentFactor,
  isCorporateActionCoverageSatisfied,
  isCorporateActionLedgerStatus,
  isValidIsoCalendarDate,
  normalizeToIsoDate,
  validateCorporateActionRuleVersion,
  type CorporateActionCrossCheckReport,
  type CorporateActionEventRecord,
  type CorporateActionEventType,
  type CorporateActionLedgerCoverage,
  type CorporateActionLedgerPin,
  type CorporateActionSourceKind,
  type CorporateActionSymbolCoverage,
  type RawExecutionBasePriceAuditEntry,
  type RawExecutionDiagnosticCode,
  type RawExecutionDiagnostics,
  type RawExecutionSampleFailureEntry,
} from '../../shared/quant/corporate-actions.ts';
import {
  MIN_RAW_EXECUTION_SAMPLES,
  calcSellTax,
  isPriceLimitBlocked,
  isWithinKrxPriceLimitBand,
  roundToKrxTick,
  verifyRawExecutionEvidence,
} from '../../shared/quant/friction.ts';
import { computeUniverseDatasetSha } from '../../shared/quant/guardrail-induction.ts';
import {
  BACKTEST_DATA_INTEGRITY_SOURCE_ID,
  BROKER_EXECUTION_SOURCE_ID,
  MIN_FORWARD_EXECUTION_SAMPLES,
  type AssetSeries,
  type BacktestDataIntegrityVerification,
  type Bar,
  type DatasetFamily,
  type DatasetKind,
  type ExecutionTradeRef,
  type ForwardExecutionVerification,
  type RawExecutionEvidence,
  type RawExecutionCheckSample,
  type UniverseSeries,
} from '../../shared/quant/types.ts';
import { readAlphaForwardPaperDashboardView } from '../../shared/research/alpha-forward-paper-view.ts';
import {
  assertIsolatedResearchDbPath,
  checkVerifiedLedgerEligibility,
  type CorporateActionLedgerVersionRecord,
  type ResearchStore,
} from './research-store.ts';
import {
  ALLOWED_RESEARCH_DATASET_IDS,
  ResearchHttpError,
  isPlainObject,
  type ResearchDatasetId,
} from './types.ts';

/** 합성 벤치마크 기본 고정 시드(결정론 재현성 보장). */
export const SYNTHETIC_BENCHMARK_SEED = 'krx-synth-train-v1';

/** 연구 최소 요구 거래일, 승격 최소 요구 거래일 및 승격 최소 종목 수. */
export const MIN_RESEARCH_TRADING_DAYS = 252;
export const MIN_PROMOTION_TRADING_DAYS = 756;
export const MIN_PROMOTION_ASSET_COUNT = 5;

const DEFAULT_MIN_OVERLAP_RATIO = 0.8;

/** 데이터셋 요약 메타데이터 DTO. */
export interface ResearchDatasetSummary {
  id: ResearchDatasetId;
  label: string;
  datasetKind: DatasetKind;
  /** 다중검정(DSR) 누적 시행 풀(`nCumulative`) 격리용 데이터셋 패밀리. */
  datasetFamily: DatasetFamily;
  available: boolean;
  promotable: boolean;
  tradingDays: number;
  assetCount: number;
  codes: string[];
  firstDate: string | null;
  lastDate: string | null;
  datasetSha: string | null;
  sufficiencyStatus:
    | 'SYNTHETIC_BENCHMARK'
    | 'SUFFICIENT_FOR_PROMOTION'
    | 'INSUFFICIENT_FOR_PROMOTION'
    | 'INSUFFICIENT_DATA';
}

/** 로드된 데이터셋 번들. */
export interface LoadedResearchDataset {
  summary: ResearchDatasetSummary;
  universe: UniverseSeries | null;
}

interface RawDailyRunRow {
  id: string;
  code: string;
  adjustment: 'adjusted' | 'raw';
  to?: string;
  startedAt?: string;
  coverageComplete?: boolean;
  nextDate?: string | null;
  status?: {
    phase?: string;
    complete?: boolean;
    error?: string | null;
  };
  quality?: { state?: string };
}

interface RawStoredBarRow {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SingleFileStatFingerprint {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface WalContentFingerprint {
  /** WAL 헤더 32바이트(magic, pageSize, checkpointSeq, salt1, salt2, headerChecksum) hex. */
  headerHex: string;
  /** 마지막 유효 프레임 헤더 체크섬·SHM mxFrame 프레임 헤더·물리 파일 말미(tail bytes) 결합 지문. */
  tailChecksumHex: string;
}

export interface DbFileFingerprint {
  absDbPath: string;
  db: SingleFileStatFingerprint;
  dbHeaderHex: string;
  wal: SingleFileStatFingerprint | null;
  walContent: WalContentFingerprint | null;
  shm: SingleFileStatFingerprint | null;
  shmHeaderHex: string | null;
  journal: SingleFileStatFingerprint | null;
  stateKey: string;
}

export type ObservedDbStatSnapshot = DbFileFingerprint;

interface RawMasterInstrumentRow {
  code: string;
  name?: string;
  kind?: 'stock' | 'etf';
  sector?: string;
}

let cachedSyntheticBenchmark: LoadedResearchDataset | null = null;

const MAX_OBSERVED_CACHE_ENTRIES = 16;
const MAX_WAL_FULL_DIGEST_BYTES = 2 * 1024 * 1024;
const MAX_WAL_FRAME_SCAN_STEPS = 4096;

interface CachedObservedDatasetEntry {
  stateKey: string;
  fingerprint: DbFileFingerprint;
  dataset: LoadedResearchDataset;
}

const observedDatasetCache = new Map<string, CachedObservedDatasetEntry>();
let observedCacheHits = 0;
let observedCacheMisses = 0;
let observedCacheParses = 0;
let observedCacheRaceSkips = 0;

/**
 * 관측 일봉 요약 캐시 적중/미적중/파싱/레이스 생략 통계를 반환한다.
 */
export function getObservedDatasetCacheStats(): {
  hits: number;
  misses: number;
  parses: number;
  skippedRaceWrites: number;
  cachedPaths: number;
} {
  return {
    hits: observedCacheHits,
    misses: observedCacheMisses,
    parses: observedCacheParses,
    skippedRaceWrites: observedCacheRaceSkips,
    cachedPaths: observedDatasetCache.size,
  };
}

/**
 * 관측 일봉 요약 캐시 및 통계를 초기화한다(테스트 격리용).
 */
export function clearObservedDatasetCache(): void {
  observedDatasetCache.clear();
  observedCacheHits = 0;
  observedCacheMisses = 0;
  observedCacheParses = 0;
  observedCacheRaceSkips = 0;
}

function captureRegularFileStatNs(filePath: string): {
  exists: boolean;
  valid: boolean;
  stat: SingleFileStatFingerprint | null;
} {
  const lst = lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!lst) {
    return { exists: false, valid: true, stat: null };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { exists: true, valid: false, stat: null };
  }
  let st;
  try {
    st = statSync(filePath, { bigint: true });
  } catch {
    return { exists: true, valid: false, stat: null };
  }
  if (!st.isFile() || st.size < 0n || st.dev !== lst.dev || st.ino !== lst.ino) {
    return { exists: true, valid: false, stat: null };
  }
  return {
    exists: true,
    valid: true,
    stat: {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    },
  };
}

function isSameSingleFileStat(
  a: SingleFileStatFingerprint | null,
  b: SingleFileStatFingerprint | null,
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function readExactSliceViaFd(
  fd: number,
  offset: number,
  length: number,
): Buffer {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const buf = Buffer.alloc(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

function openVerifiedRegularFd(
  filePath: string,
  expectedStat: SingleFileStatFingerprint,
): number | null {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const fst = fstatSync(fd, { bigint: true });
    if (
      !fst.isFile() ||
      fst.dev !== expectedStat.dev ||
      fst.ino !== expectedStat.ino ||
      fst.size !== expectedStat.size
    ) {
      closeSync(fd);
      return null;
    }
    return fd;
  } catch {
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
    return null;
  }
}

function readPrefixHexForExpectedFile(
  filePath: string,
  expectedStat: SingleFileStatFingerprint,
  maxBytes: number,
): { ok: boolean; hex: string; raw: Buffer } {
  if (expectedStat.size === 0n) {
    return { ok: true, hex: '', raw: Buffer.alloc(0) };
  }
  const fd = openVerifiedRegularFd(filePath, expectedStat);
  if (fd === null) {
    return { ok: false, hex: '', raw: Buffer.alloc(0) };
  }
  try {
    const toRead = Math.min(maxBytes, Number(expectedStat.size));
    const buf = readExactSliceViaFd(fd, 0, toRead);
    return { ok: true, hex: buf.toString('hex'), raw: buf };
  } catch {
    return { ok: false, hex: '', raw: Buffer.alloc(0) };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
  }
}

function readWalContentFingerprint(
  walPath: string,
  walStat: SingleFileStatFingerprint,
  shmHeaderBuf: Buffer | null,
): WalContentFingerprint | null {
  if (walStat.size === 0n) {
    return { headerHex: '', tailChecksumHex: '' };
  }
  const fd = openVerifiedRegularFd(walPath, walStat);
  if (fd === null) {
    return null;
  }
  try {
    const fileSize = Number(walStat.size);
    const headerLen = Math.min(32, fileSize);
    const headerBuf = readExactSliceViaFd(fd, 0, headerLen);
    const headerHex = headerBuf.toString('hex');

    const tailHasher = createHash('sha256');
    tailHasher.update('wal-tail-v1:');
    tailHasher.update(headerBuf);

    // 1) 물리 WAL 파일 말미(최대 64바이트) 지문
    const eofTailLen = Math.min(64, fileSize);
    const eofTailBuf = readExactSliceViaFd(fd, Math.max(0, fileSize - eofTailLen), eofTailLen);
    tailHasher.update(':eof:');
    tailHasher.update(eofTailBuf);

    // 2) 소형/중형 WAL(<= 2 MiB)은 전체 바이트 해시까지 포함하여 프레임 재사용 덮어쓰기를 전수 포착
    if (fileSize <= MAX_WAL_FULL_DIGEST_BYTES) {
      const fullBuf = readExactSliceViaFd(fd, 0, fileSize);
      tailHasher.update(':full:');
      tailHasher.update(fullBuf);
    }

    // 3) WAL 헤더(32B) 기반 유효 salt 프레임 스캔 및 SHM mxFrame 프레임 헤더 체크섬 추출
    if (headerBuf.length === 32 && fileSize >= 56) {
      const rawPageSize = headerBuf.readUInt32BE(8);
      const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
      const salt1 = headerBuf.readUInt32BE(16);
      const salt2 = headerBuf.readUInt32BE(20);

      if (pageSize >= 512 && pageSize <= 65_536) {
        const frameStride = 24 + pageSize;
        if (shmHeaderBuf && shmHeaderBuf.length >= 48) {
          const mxFrameLe = shmHeaderBuf.readUInt32LE(16);
          if (mxFrameLe >= 1 && 32 + mxFrameLe * frameStride <= fileSize) {
            const mxFrameHdr = readExactSliceViaFd(
              fd,
              32 + (mxFrameLe - 1) * frameStride,
              24,
            );
            tailHasher.update(`:shmMx=${mxFrameLe}:`);
            tailHasher.update(mxFrameHdr);
          }
        }

        const totalFrames = Math.floor((fileSize - 32) / frameStride);
        const scanFrames = Math.min(totalFrames, MAX_WAL_FRAME_SCAN_STEPS);
        let lastValidFrameIdx = -1;
        let lastValidFrameHdr: Buffer | null = null;
        for (let idx = 0; idx < scanFrames; idx++) {
          const hdr = readExactSliceViaFd(fd, 32 + idx * frameStride, 24);
          if (hdr.length < 24) break;
          const fSalt1 = hdr.readUInt32BE(8);
          const fSalt2 = hdr.readUInt32BE(12);
          if (fSalt1 !== salt1 || fSalt2 !== salt2) {
            break;
          }
          lastValidFrameIdx = idx;
          lastValidFrameHdr = hdr;
        }
        tailHasher.update(`:lastValidIdx=${lastValidFrameIdx}:`);
        if (lastValidFrameHdr) {
          tailHasher.update(lastValidFrameHdr);
        }
      }
    }

    const postReadFst = fstatSync(fd, { bigint: true });
    if (
      postReadFst.dev !== walStat.dev ||
      postReadFst.ino !== walStat.ino ||
      postReadFst.size !== walStat.size ||
      postReadFst.mtimeNs !== walStat.mtimeNs ||
      postReadFst.ctimeNs !== walStat.ctimeNs
    ) {
      return null;
    }

    return {
      headerHex,
      tailChecksumHex: tailHasher.digest('hex'),
    };
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // 닫기 예외 무시
    }
  }
}

function serializeStatForKey(st: SingleFileStatFingerprint | null): unknown {
  if (st === null) return null;
  return [
    st.dev.toString(),
    st.ino.toString(),
    st.size.toString(),
    st.mtimeNs.toString(),
    st.ctimeNs.toString(),
  ];
}

/**
 * DB 본체 파일과 `-wal`, `-shm`, `-journal` 사이드카에 대해 `statSync(p, { bigint: true })` 나노초 단위
 * `(dev, ino, size, mtimeNs, ctimeNs)` 및 SQLite 헤더(100B)·WAL 헤더(32B)·마지막 프레임 체크섬(tail bytes)·
 * SHM `WalIndexHdr`(136B)을 수집해 불변 스냅샷 지문(`DbFileFingerprint`)을 구성한다.
 */
export function captureDbFileFingerprint(absDbPath: string): DbFileFingerprint | null {
  const dbRes = captureRegularFileStatNs(absDbPath);
  if (!dbRes.exists || !dbRes.valid || dbRes.stat === null) {
    return null;
  }
  const walPath = `${absDbPath}-wal`;
  const shmPath = `${absDbPath}-shm`;
  const journalPath = `${absDbPath}-journal`;

  const walRes = captureRegularFileStatNs(walPath);
  if (!walRes.valid) return null;

  const shmRes = captureRegularFileStatNs(shmPath);
  if (!shmRes.valid) return null;

  const journalRes = captureRegularFileStatNs(journalPath);
  if (!journalRes.valid) return null;

  const dbPrefix = readPrefixHexForExpectedFile(absDbPath, dbRes.stat, 100);
  if (!dbPrefix.ok) return null;

  let shmHeaderHex: string | null = null;
  let shmHeaderBuf: Buffer | null = null;
  if (shmRes.stat !== null) {
    const shmPrefix = readPrefixHexForExpectedFile(shmPath, shmRes.stat, 136);
    if (!shmPrefix.ok) return null;
    shmHeaderHex = shmPrefix.hex;
    shmHeaderBuf = shmPrefix.raw;
  }

  let walContent: WalContentFingerprint | null = null;
  if (walRes.stat !== null) {
    walContent = readWalContentFingerprint(walPath, walRes.stat, shmHeaderBuf);
    if (walContent === null) return null;
  }

  const stateKey = JSON.stringify([
    absDbPath,
    serializeStatForKey(dbRes.stat),
    dbPrefix.hex,
    serializeStatForKey(walRes.stat),
    walContent ? [walContent.headerHex, walContent.tailChecksumHex] : null,
    serializeStatForKey(shmRes.stat),
    shmHeaderHex,
    serializeStatForKey(journalRes.stat),
  ]);

  return {
    absDbPath,
    db: dbRes.stat,
    dbHeaderHex: dbPrefix.hex,
    wal: walRes.stat,
    walContent,
    shm: shmRes.stat,
    shmHeaderHex,
    journal: journalRes.stat,
    stateKey,
  };
}

export function isSameDbFileFingerprint(
  beforeFp: DbFileFingerprint,
  afterFp: DbFileFingerprint | null,
): boolean {
  if (afterFp === null) return false;
  if (beforeFp.stateKey !== afterFp.stateKey) return false;
  if (beforeFp.absDbPath !== afterFp.absDbPath) return false;
  if (!isSameSingleFileStat(beforeFp.db, afterFp.db)) return false;
  if (beforeFp.dbHeaderHex !== afterFp.dbHeaderHex) return false;
  if (!isSameSingleFileStat(beforeFp.wal, afterFp.wal)) return false;
  if ((beforeFp.walContent === null) !== (afterFp.walContent === null)) return false;
  if (
    beforeFp.walContent !== null &&
    afterFp.walContent !== null &&
    (beforeFp.walContent.headerHex !== afterFp.walContent.headerHex ||
      beforeFp.walContent.tailChecksumHex !== afterFp.walContent.tailChecksumHex)
  ) {
    return false;
  }
  if (!isSameSingleFileStat(beforeFp.shm, afterFp.shm)) return false;
  if (beforeFp.shmHeaderHex !== afterFp.shmHeaderHex) return false;
  if (!isSameSingleFileStat(beforeFp.journal, afterFp.journal)) return false;
  return true;
}

/**
 * 입력 문자열이 허용된 ResearchDatasetId인지 검증한다.
 */
export function parseResearchDatasetId(raw: unknown): ResearchDatasetId {
  if (
    typeof raw === 'string' &&
    (ALLOWED_RESEARCH_DATASET_IDS as readonly string[]).includes(raw)
  ) {
    return raw as ResearchDatasetId;
  }
  throw new ResearchHttpError(
    400,
    'INVALID_DATASET_ID',
    `지원하지 않는 데이터셋 ID입니다. 허용 목록: ${ALLOWED_RESEARCH_DATASET_IDS.join(', ')}`,
  );
}

/**
 * 결정론 합성 멀티레짐 벤치마크(10종목 × 1,000거래일)를 생성·캐시한다.
 */
export function loadSyntheticBenchmarkDataset(): LoadedResearchDataset {
  if (cachedSyntheticBenchmark) {
    return cachedSyntheticBenchmark;
  }
  const universe = createTrainBenchmarkUniverse(SYNTHETIC_BENCHMARK_SEED);
  const datasetSha = universe.datasetSha ?? computeUniverseDatasetSha(universe);
  const codes = universe.assets.map((a) => a.code);
  const summary: ResearchDatasetSummary = {
    id: 'synthetic-regime-benchmark',
    label: '결정론 멀티레짐 합성 벤치마크 (10종목 × 1,000거래일)',
    datasetKind: 'synthetic_regime_benchmark',
    datasetFamily: 'synthetic',
    available: true,
    promotable: false,
    tradingDays: universe.dates.length,
    assetCount: universe.assets.length,
    codes,
    firstDate: universe.dates[0] ?? null,
    lastDate: universe.dates[universe.dates.length - 1] ?? null,
    datasetSha,
    sufficiencyStatus: 'SYNTHETIC_BENCHMARK',
  };
  cachedSyntheticBenchmark = { summary, universe: { ...universe, datasetSha } };
  return cachedSyntheticBenchmark;
}

function buildEmptyObservedDataset(): LoadedResearchDataset {
  return {
    summary: {
      id: 'observed-daily-local',
      label: '로컬 관측 일봉 데이터셋 (읽기 전용)',
      datasetKind: 'observed_daily_raw',
      datasetFamily: 'observed_daily',
      available: false,
      promotable: false,
      tradingDays: 0,
      assetCount: 0,
      codes: [],
      firstDate: null,
      lastDate: null,
      datasetSha: null,
      sufficiencyStatus: 'INSUFFICIENT_DATA',
    },
    universe: null,
  };
}

function isEligibleDailyRun(run: RawDailyRunRow): boolean {
  if (run.coverageComplete !== true || run.nextDate !== null) return false;
  if (!run.status || run.status.complete !== true) return false;
  if (typeof run.status.error === 'string' && run.status.error.trim().length > 0) return false;
  if (run.quality?.state === 'failed') return false;
  const phase = typeof run.status.phase === 'string' ? run.status.phase.toLowerCase() : '';
  if (['loading', 'error', 'cancelled', 'failed'].includes(phase)) return false;
  return run.quality?.state === 'passed' || run.quality?.state === 'unverified';
}

function parseValidBar(rawBody: string, seenDates: Set<string>): Bar | null {
  try {
    const b = JSON.parse(rawBody) as RawStoredBarRow;
    if (
      typeof b.date === 'string' &&
      /^\d{8}$/.test(b.date) &&
      !seenDates.has(b.date) &&
      Number.isFinite(b.open) &&
      Number.isFinite(b.high) &&
      Number.isFinite(b.low) &&
      Number.isFinite(b.close) &&
      Number.isFinite(b.volume) &&
      b.open > 0 &&
      b.high > 0 &&
      b.low > 0 &&
      b.close > 0 &&
      b.volume >= 0
    ) {
      seenDates.add(b.date);
      return {
        date: b.date,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      };
    }
  } catch {
    // 개별 손상 봉 무시
  }
  return null;
}

/**
 * 운영 `workspace.sqlite`를 오직 `readOnly: true` 모드로 열어 관측 일봉 시리즈를 구성한다.
 * - SQLite 읽기 직전 `beforeFp(DbFileFingerprint)`를 측정해 캐시를 조회하고,
 *   SQLite 읽기 종료 직후 `afterFp`를 재측정하여 단 하나라도 다르면(외부 커밋·WAL 프레임 덮어쓰기 등)
 *   절대 캐시에 저장하지 않는다.
 * - 파일이 없거나 `:memory:`이거나 테이블/데이터가 없으면 파일을 일절 생성하지 않고 정상 빈 요약을 반환한다.
 */
export function loadObservedDailyDataset(
  workspaceDbPath: string,
  options: {
    bypassCache?: boolean;
    onBeforeAfterStatForTest?: () => void;
    onDuringReadForTest?: () => void;
  } = {},
): LoadedResearchDataset {
  if (
    typeof workspaceDbPath !== 'string' ||
    workspaceDbPath.trim().length === 0 ||
    workspaceDbPath.trim() === ':memory:'
  ) {
    return buildEmptyObservedDataset();
  }

  const absDbPath = path.resolve(workspaceDbPath.trim());
  const beforeFp = captureDbFileFingerprint(absDbPath);
  if (beforeFp === null) {
    observedDatasetCache.delete(absDbPath);
    return buildEmptyObservedDataset();
  }

  if (!options.bypassCache) {
    const cached = observedDatasetCache.get(absDbPath);
    if (cached && isSameDbFileFingerprint(cached.fingerprint, beforeFp)) {
      observedCacheHits += 1;
      observedDatasetCache.delete(absDbPath);
      observedDatasetCache.set(absDbPath, cached);
      return {
        summary: structuredClone(cached.dataset.summary),
        universe: cached.dataset.universe,
      };
    }
    observedCacheMisses += 1;
  }

  observedCacheParses += 1;

  const readObservedFromHandle = (db: DatabaseSync): LoadedResearchDataset => {
    let inReadTx = false;
    try {
      db.exec('BEGIN DEFERRED');
      inReadTx = true;
      db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
      options.onDuringReadForTest?.();

      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: unknown }>;
      const tableNames = new Set(tableRows.map((r) => String(r.name)));

      const masterMap = new Map<string, RawMasterInstrumentRow>();
      if (tableNames.has('market_instruments')) {
        const mRows = db.prepare('SELECT code, body FROM market_instruments').all() as Array<{
          code: unknown;
          body: unknown;
        }>;
        for (const row of mRows) {
          try {
            const parsed = JSON.parse(String(row.body)) as RawMasterInstrumentRow;
            if (parsed && typeof parsed.code === 'string') {
              masterMap.set(parsed.code.toUpperCase(), parsed);
            }
          } catch {
            // 손상 행 무시
          }
        }
      }

      const bestBarsByCode = new Map<string, { bars: Bar[]; qualityRank: number; to: string }>();
      let datasetKind: 'observed_daily_adjusted' | 'observed_daily_raw' = 'observed_daily_raw';

      if (tableNames.has('daily_runs') && tableNames.has('daily_bars')) {
        const runRows = db
          .prepare('SELECT id, body FROM daily_runs ORDER BY rowid DESC')
          .all() as Array<{ id: unknown; body: unknown }>;
        const runs: RawDailyRunRow[] = [];
        for (const row of runRows) {
          try {
            const parsed = JSON.parse(String(row.body)) as RawDailyRunRow;
            if (parsed && typeof parsed.id === 'string' && typeof parsed.code === 'string') {
              runs.push({ ...parsed, code: parsed.code.toUpperCase() });
            }
          } catch {
            // 손상 행 무시
          }
        }

        const eligibleRuns = runs.filter(isEligibleDailyRun);
        const hasAdjusted = eligibleRuns.some((r) => r.adjustment === 'adjusted');
        const targetAdjustment: 'adjusted' | 'raw' = hasAdjusted ? 'adjusted' : 'raw';
        datasetKind =
          targetAdjustment === 'adjusted' ? 'observed_daily_adjusted' : 'observed_daily_raw';

        const barStmt = db.prepare(
          'SELECT date, body FROM daily_bars WHERE run_id = ? ORDER BY date ASC',
        );
        for (const run of eligibleRuns.filter((r) => r.adjustment === targetAdjustment)) {
          const rawBars = barStmt.all(run.id) as Array<{ date: unknown; body: unknown }>;
          const seenDates = new Set<string>();
          const parsedBars: Bar[] = [];
          for (const br of rawBars) {
            const valid = parseValidBar(String(br.body), seenDates);
            if (valid) parsedBars.push(valid);
          }
          if (parsedBars.length === 0) continue;
          parsedBars.sort((a, b) => compareAsciiLex(a.date, b.date));

          const qualityRank = run.quality?.state === 'passed' ? 2 : 1;
          const toStr = String(run.to ?? parsedBars[parsedBars.length - 1]?.date ?? '');
          const prev = bestBarsByCode.get(run.code);
          if (
            !prev ||
            qualityRank > prev.qualityRank ||
            (qualityRank === prev.qualityRank && parsedBars.length > prev.bars.length) ||
            (qualityRank === prev.qualityRank &&
              parsedBars.length === prev.bars.length &&
              toStr > prev.to)
          ) {
            bestBarsByCode.set(run.code, { bars: parsedBars, qualityRank, to: toStr });
          }
        }
      }

      // daily_runs에 적격 수집본이 없고 morning_daily_bars가 존재하는 경우 원주가 일봉 보조 조회
      if (bestBarsByCode.size === 0 && tableNames.has('morning_daily_bars')) {
        datasetKind = 'observed_daily_raw';
        const rows = db
          .prepare('SELECT code, date, body FROM morning_daily_bars ORDER BY code ASC, date ASC')
          .all() as Array<{ code: unknown; date: unknown; body: unknown }>;
        const grouped = new Map<string, { seen: Set<string>; bars: Bar[] }>();
        for (const row of rows) {
          const code = String(row.code ?? '').toUpperCase();
          if (!/^[0-9A-Z]{6}$/.test(code)) continue;
          let bucket = grouped.get(code);
          if (!bucket) {
            bucket = { seen: new Set<string>(), bars: [] };
            grouped.set(code, bucket);
          }
          const valid = parseValidBar(String(row.body), bucket.seen);
          if (valid) bucket.bars.push(valid);
        }
        for (const [code, bucket] of grouped.entries()) {
          if (bucket.bars.length > 0) {
            bucket.bars.sort((a, b) => compareAsciiLex(a.date, b.date));
            bestBarsByCode.set(code, {
              bars: bucket.bars,
              qualityRank: 1,
              to: bucket.bars[bucket.bars.length - 1]!.date,
            });
          }
        }
      }

      if (bestBarsByCode.size === 0) {
        return buildEmptyObservedDataset();
      }

      const sortedCodes = [...bestBarsByCode.keys()].sort((a, b) => {
        const diff = bestBarsByCode.get(b)!.bars.length - bestBarsByCode.get(a)!.bars.length;
        return diff !== 0 ? diff : compareAsciiLex(a, b);
      });

      const quorumIdx = Math.floor((sortedCodes.length - 1) / 2);
      const quorumLen = bestBarsByCode.get(sortedCodes[quorumIdx]!)!.bars.length;
      const minOverlap = Math.max(1, Math.ceil(quorumLen * DEFAULT_MIN_OVERLAP_RATIO));

      const anchorCode = sortedCodes[0]!;
      let commonDatesSet = new Set<string>(bestBarsByCode.get(anchorCode)!.bars.map((b) => b.date));
      const includedCodes: string[] = [anchorCode];

      for (let i = 1; i < sortedCodes.length; i++) {
        const code = sortedCodes[i]!;
        const cDates = new Set<string>(bestBarsByCode.get(code)!.bars.map((b) => b.date));
        const overlap = [...commonDatesSet].filter((d) => cDates.has(d));
        if (overlap.length >= minOverlap) {
          commonDatesSet = new Set(overlap);
          includedCodes.push(code);
        }
      }

      includedCodes.sort();
      const commonDates = [...commonDatesSet].sort();
      if (commonDates.length === 0) {
        return buildEmptyObservedDataset();
      }

      const commonSet = new Set(commonDates);
      const assets: AssetSeries[] = includedCodes.map((code) => {
        const meta = masterMap.get(code);
        const bars = bestBarsByCode.get(code)!.bars.filter((b) => commonSet.has(b.date));
        return {
          code,
          ...(meta?.name ? { name: meta.name } : {}),
          isEtf: meta?.kind === 'etf' || code === '069500',
          ...(meta?.sector ? { sector: meta.sector } : {}),
          bars,
        };
      });

      const benchmarkCode = assets.find((a) => a.isEtf)?.code ?? assets[0]?.code;
      const draftUniverse: UniverseSeries = {
        datasetKind,
        datasetId: 'observed-daily-local',
        dates: commonDates,
        assets,
        ...(benchmarkCode ? { benchmarkCode } : {}),
      };
      const datasetSha = computeUniverseDatasetSha(draftUniverse);
      const universe: UniverseSeries = { ...draftUniverse, datasetSha };

      const tradingDays = commonDates.length;
      const allRunsQualityPassed = includedCodes.every(
        (code) => bestBarsByCode.get(code)!.qualityRank === 2,
      );
      const promotable =
        datasetKind === 'observed_daily_adjusted' &&
        tradingDays >= MIN_PROMOTION_TRADING_DAYS &&
        allRunsQualityPassed &&
        assets.length >= MIN_PROMOTION_ASSET_COUNT;
      const sufficiencyStatus: ResearchDatasetSummary['sufficiencyStatus'] = promotable
        ? 'SUFFICIENT_FOR_PROMOTION'
        : tradingDays >= MIN_RESEARCH_TRADING_DAYS
          ? 'INSUFFICIENT_FOR_PROMOTION'
          : 'INSUFFICIENT_DATA';

      return {
        summary: {
          id: 'observed-daily-local',
          label: '로컬 관측 일봉 데이터셋 (읽기 전용)',
          datasetKind,
          datasetFamily: 'observed_daily',
          available: true,
          promotable,
          tradingDays,
          assetCount: assets.length,
          codes: includedCodes,
          firstDate: commonDates[0] ?? null,
          lastDate: commonDates[commonDates.length - 1] ?? null,
          datasetSha,
          sufficiencyStatus,
        },
        universe,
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
  };

  // 사이드카(-wal/-shm/-journal)가 전혀 없는 정상 종료 DB는 immutable URI로 읽어 0바이트 사이드카 생성을 원천 방지하고,
  // 활성 사이드카가 존재하면 표준 readOnly WAL 모드로 읽는다.
  const canOpenSidecarFreeImmutable =
    beforeFp.wal === null && beforeFp.shm === null && beforeFp.journal === null;
  let taintedByRetry = false;
  let parsedDataset: LoadedResearchDataset;

  try {
    const openTarget = canOpenSidecarFreeImmutable
      ? `${pathToFileURL(absDbPath).href}?immutable=1`
      : absDbPath;
    const db = new DatabaseSync(openTarget, { readOnly: true });
    parsedDataset = readObservedFromHandle(db);
  } catch {
    if (!canOpenSidecarFreeImmutable) {
      observedDatasetCache.delete(absDbPath);
      return buildEmptyObservedDataset();
    }
    // 읽기 도중 외부 프로세스가 DB를 열거나 변경해 immutable 읽기가 실패한 경우 표준 readOnly로 1회 폴백(캐시 저장은 절대 금지)
    taintedByRetry = true;
    try {
      const retryDb = new DatabaseSync(absDbPath, { readOnly: true });
      parsedDataset = readObservedFromHandle(retryDb);
    } catch {
      observedDatasetCache.delete(absDbPath);
      return buildEmptyObservedDataset();
    }
  }

  options.onBeforeAfterStatForTest?.();
  const afterFp = captureDbFileFingerprint(absDbPath);
  if (taintedByRetry || !isSameDbFileFingerprint(beforeFp, afterFp)) {
    observedCacheRaceSkips += 1;
    observedDatasetCache.delete(absDbPath);
  } else {
    if (
      observedDatasetCache.size >= MAX_OBSERVED_CACHE_ENTRIES &&
      !observedDatasetCache.has(absDbPath)
    ) {
      const oldestKey = observedDatasetCache.keys().next().value;
      if (oldestKey !== undefined) {
        observedDatasetCache.delete(oldestKey);
      }
    }
    observedDatasetCache.delete(absDbPath);
    observedDatasetCache.set(absDbPath, {
      stateKey: beforeFp.stateKey,
      fingerprint: beforeFp,
      dataset: parsedDataset,
    });
  }

  return {
    summary: structuredClone(parsedDataset.summary),
    universe: parsedDataset.universe,
  };
}

interface VerifiedBrokerExecutionRecord {
  date: string;
  code: string;
  side: 'buy' | 'sell';
  qty: number;
  filledPrice: number;
  filledAt: string;
  brokerOrderId: string;
  executionId: string;
  reportedSellTax: number;
}

const ISO_EXECUTION_TIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function toVerifiedBrokerIdentifier(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 80 ||
    /[\s\0]/.test(trimmed) ||
    /^0+$/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function toVerifiedExecutionKstYmd(rawFilledAt: unknown): {
  filledAt: string;
  kstYmd: string;
} | null {
  if (typeof rawFilledAt !== 'string') return null;
  const trimmed = rawFilledAt.trim();
  if (!ISO_EXECUTION_TIME_RE.test(trimmed)) return null;
  const epochMs = Date.parse(trimmed);
  if (!Number.isFinite(epochMs)) return null;
  const kstYmd = new Date(epochMs + 9 * 3_600_000)
    .toISOString()
    .slice(0, 10)
    .replaceAll('-', '');
  return { filledAt: trimmed, kstYmd };
}

type BrokerExecutionExtractionOutcome =
  | { status: 'valid'; record: VerifiedBrokerExecutionRecord }
  | { status: 'corrupted_broker_exec'; tradeKey: string }
  | { status: 'not_broker_exec' };

/**
 * 실제 브로커 체결 확인 필드가 전수 존재하는 원천 레코드만 검증 추출한다.
 * - 필수 조건:
 *   1) 체결 완료 상태(`status === 'filled'`, 미전송·취소·잔량 0 초과 즉시 거부)
 *   2) 비어있지 않은 브로커 주문번호(`brokerOrderId` / `brokerId`) **및** 브로커 체결번호(`executionId` / `brokerExecutionId`)
 *   3) 검증된 실제 체결가(`filledPrice` / `fillPrice`, 주문 희망가 `price` 폴백 금지)
 *   4) 검증된 실제 체결수량(`filledQty` / `filled`, 주문 희망수량 `qty` 폴백 금지 및 주문수량 존재 시 완전 체결 일치 필수)
 *   5) 검증된 실제 체결일시(`filledAt` / `executedAt`, 주문 생성일시 `createdAt` 폴백 금지 및 KST 거래일 일치 필수)
 *   6) 기록된 세금 정수 필드(`reportedSellTax` 등 유한 비음수 정수, 매수 시 0원 필수)
 */
function inspectBrokerExecutionRecord(
  raw: Record<string, unknown>,
): BrokerExecutionExtractionOutcome {
  if (raw.status !== 'filled') return { status: 'not_broker_exec' };
  if (
    raw.notSent === true ||
    raw.not_sent === true ||
    raw.notSent === 1 ||
    raw.not_sent === 1
  ) {
    return { status: 'not_broker_exec' };
  }
  if (
    raw.cancelled === true ||
    raw.cancelled === 1 ||
    raw.cancelled === 'true'
  ) {
    return { status: 'not_broker_exec' };
  }
  if (
    raw.remaining !== undefined &&
    raw.remaining !== null &&
    (typeof raw.remaining !== 'number' || raw.remaining !== 0)
  ) {
    return { status: 'not_broker_exec' };
  }
  if (
    raw.remaining_qty !== undefined &&
    raw.remaining_qty !== null &&
    (typeof raw.remaining_qty !== 'number' || raw.remaining_qty !== 0)
  ) {
    return { status: 'not_broker_exec' };
  }

  const rawDate = raw.date ?? raw.trade_date ?? raw.tradeDate;
  if (typeof rawDate !== 'string' || !/^\d{8}$/.test(rawDate)) {
    return { status: 'not_broker_exec' };
  }

  const rawCode = raw.code;
  if (typeof rawCode !== 'string' || rawCode.trim().length === 0) {
    return { status: 'not_broker_exec' };
  }
  const code = rawCode.trim().toUpperCase();

  const side = raw.side;
  if (side !== 'buy' && side !== 'sell') {
    return { status: 'not_broker_exec' };
  }

  const brokerOrderId = toVerifiedBrokerIdentifier(
    raw.brokerOrderId ?? raw.broker_order_id ?? raw.brokerId ?? raw.broker_id,
  );
  const executionId = toVerifiedBrokerIdentifier(
    raw.executionId ??
      raw.execution_id ??
      raw.brokerExecutionId ??
      raw.broker_execution_id ??
      raw.execId ??
      raw.exec_id,
  );
  if (brokerOrderId === null || executionId === null) {
    return { status: 'not_broker_exec' };
  }

  const rawFilledPrice =
    raw.filledPrice ??
    raw.filled_price ??
    raw.fillPrice ??
    raw.fill_price ??
    raw.executedPrice ??
    raw.executed_price;
  if (
    typeof rawFilledPrice !== 'number' ||
    !Number.isFinite(rawFilledPrice) ||
    rawFilledPrice <= 0
  ) {
    return { status: 'not_broker_exec' };
  }

  const rawFilledQty =
    raw.filledQty ??
    raw.filled_qty ??
    raw.executedQty ??
    raw.executed_qty ??
    raw.filled;
  if (
    typeof rawFilledQty !== 'number' ||
    !Number.isSafeInteger(rawFilledQty) ||
    rawFilledQty <= 0
  ) {
    return { status: 'not_broker_exec' };
  }
  if (raw.qty !== undefined && raw.qty !== null) {
    if (
      typeof raw.qty !== 'number' ||
      !Number.isSafeInteger(raw.qty) ||
      raw.qty !== rawFilledQty
    ) {
      return { status: 'not_broker_exec' };
    }
  }

  const execTime = toVerifiedExecutionKstYmd(
    raw.filledAt ??
      raw.filled_at ??
      raw.executedAt ??
      raw.executed_at ??
      raw.executionTime ??
      raw.execution_time,
  );
  if (execTime === null || execTime.kstYmd !== rawDate) {
    return { status: 'not_broker_exec' };
  }

  const tradeKey = JSON.stringify([rawDate, code, side, rawFilledQty]);

  const rawFillAmount =
    raw.fillAmount ?? raw.fill_amount ?? raw.filledAmount ?? raw.filled_amount;
  if (rawFillAmount !== undefined && rawFillAmount !== null) {
    if (
      typeof rawFillAmount !== 'number' ||
      !Number.isFinite(rawFillAmount) ||
      Math.abs(rawFillAmount - rawFilledPrice * rawFilledQty) > 1e-6
    ) {
      return { status: 'corrupted_broker_exec', tradeKey };
    }
  }

  const rawTax =
    raw.reportedSellTax ??
    raw.reported_sell_tax ??
    raw.sellTax ??
    raw.sell_tax ??
    raw.tax;
  if (
    typeof rawTax !== 'number' ||
    !Number.isFinite(rawTax) ||
    !Number.isSafeInteger(rawTax) ||
    rawTax < 0
  ) {
    return { status: 'corrupted_broker_exec', tradeKey };
  }
  if (side === 'buy' && rawTax !== 0) {
    return { status: 'corrupted_broker_exec', tradeKey };
  }

  return {
    status: 'valid',
    record: {
      date: rawDate,
      code,
      side,
      qty: rawFilledQty,
      filledPrice: rawFilledPrice,
      filledAt: execTime.filledAt,
      brokerOrderId,
      executionId,
      reportedSellTax: rawTax,
    },
  };
}
/** 기준가 보정 메타가 병기된 실행일 원가격 검증 표본. */
export interface EnrichedRawExecutionCheckSample extends RawExecutionCheckSample {
  originalPrevRawClose: number;
  effectiveBasePrice: number;
  basePriceSource: 'raw' | 'ex_date_adjusted';
  appliedExDateEventIds: string[];
}

/** 원장 버전 핀 및 기준가 보정 감사가 포함된 원주가 실행 대조 증거. */
export interface EnrichedRawExecutionEvidence extends RawExecutionEvidence {
  samples: readonly EnrichedRawExecutionCheckSample[];
  ledgerVersion: number;
  eventsSha256: string;
  ruleVersion: string;
  asOf: string;
  basePriceAdjustments: readonly RawExecutionBasePriceAuditEntry[];
}

/** Stage 2 전진 실체결 대조의 후보 귀속 검증 컨텍스트. */
export interface ForwardExecutionAttribution {
  genomeId?: string;
  runId?: string;
  candidateId?: string;
  /** 후보에 귀속된 전략/원장 식별자 목록(예: `genomeId`, `pending-strategy-...`, `alpha-forward-paper` versionId). */
  strategyIds?: readonly string[];
  /** 후보가 거래하는 대상 종목 코드 집합(지정 시 귀속 VTS 체결의 종목도 이 집합에 속해야 함). */
  targetCodes?: readonly string[];
}

/** 서버 원주가·기업행위·브로커 체결 대조 도출 옵션. */
export interface DeriveRawExecutionOptions {
  /** 활성 연구 저장소 인스턴스(`promotion.ts` 등 서버 내부 호출 시 주입). */
  store?: ResearchStore;
  /** 격리 연구 SQLite 경로(직접 호출 시 지정 가능; 미지정 시 `workspaceDbPath` 인접 `research.sqlite` 읽기 전용 조회). */
  researchDbPath?: string;
  /** 명시적 `as-of` 기준일(`YYYY-MM-DD` 또는 `YYYYMMDD`; 미지정 시 `universe.dates` 마지막 거래일). */
  asOf?: string;
  /** 조회할 원장 버전 번호 고정(선택; 미지정 시 최신 버전 사용). */
  ledgerVersion?: number;
  /**
   * 18:15 무주문 전진검증 원장(`alpha-forward-paper`) 디렉터리 경로(선택).
   * 명시적으로 전달된 경우에만 읽기 전용으로 해시체인·정산 일수를 검사해 Stage 2 근거로 사용한다.
   */
  forwardPaperDir?: string;
  /**
   * Stage 2 전진 실체결의 후보 귀속 검증 컨텍스트(`promotion.ts`에서는 항상 주입).
   * 후보와 무관한 전역 `broker_executions` 행이나 미귀속 원장이 Stage 2를 통과시키지 못하도록 차단한다.
   */
  attribution?: ForwardExecutionAttribution;
}

/** 서버 원주가 실행 대조 통합 결과(Stage 1/Stage 2 분리 증거 + 구조화 진단 + 원장 핀). */
export interface DerivedRawExecutionBasis {
  /** Stage 1 + Stage 2 브로커 1:1 실체결 대조까지 모두 통과한 증거(브로커 미매칭 시 null). */
  evidence: EnrichedRawExecutionEvidence | null;
  /** Stage 1(이중 시세·기업행위 원장·B군 마찰 무결성) 통과 증거(Stage 1 실패 또는 손상 브로커 감지 시 null). */
  backtestEvidence: EnrichedRawExecutionEvidence | null;
  /** 1단계(Plane R/A 및 연구 후보 승격 조건): 백테스트 데이터 무결성 검증 결과. */
  backtestDataIntegrity: BacktestDataIntegrityVerification;
  /** 2단계(Plane P 실무장 직전 조건): 전진 실체결 대조(`alpha-forward-paper` 또는 KIS VTS `broker_executions` ≥ 10건) 결과. */
  forwardExecutionVerification: ForwardExecutionVerification;
  rawExecutionDiagnostics: RawExecutionDiagnostics;
  corporateActionLedger: CorporateActionLedgerPin;
}

const DIAGNOSTIC_PRIORITY_ORDER: readonly Exclude<RawExecutionDiagnosticCode, 'VERIFIED_OK'>[] = [
  'LEDGER_INTEGRITY_ERROR',
  'LEDGER_MISSING',
  'LEDGER_UNVERIFIED',
  'COVERAGE_INCOMPLETE',
  'EX_DATE_BASE_UNRESOLVED',
  'FACTOR_MISMATCH',
  'UNIT_MIXED',
  'PRICE_BOUNDS_OR_TICK_VIOLATION',
  'RAW_BAR_MISSING',
  'BROKER_EXECUTION_MISSING',
];

const DIAGNOSTIC_SUMMARY_MESSAGES: Readonly<Record<RawExecutionDiagnosticCode, string>> = {
  LEDGER_INTEGRITY_ERROR:
    '격리 연구 원장(.local/research.sqlite)의 물리 격리·이벤트 체인·메타데이터 또는 events_sha256 무결성 검증에 실패했습니다.',
  LEDGER_MISSING:
    '격리 연구 원장(.local/research.sqlite)에 유효한 기업행위 원장 버전이 존재하지 않거나 거부 상태입니다.',
  LEDGER_UNVERIFIED:
    "기업행위 원장 버전이 교차검증('verified')을 통과하지 않은 상태('draft' 등)이므로 원주가 대조 승격을 차단합니다.",
  COVERAGE_INCOMPLETE:
    '기업행위 원장의 종목·기간 커버리지(coverage_json)가 평가 구간 [tradeDate, asOf] 전체를 포괄하지 못했습니다.',
  EX_DATE_BASE_UNRESOLVED:
    '권리락·액면분할 기준일(ex_date)의 가격제한 판정 기준가를 결정론으로 유도하지 못했습니다.',
  FACTOR_MISMATCH:
    '원주가와 독립 기업행위 조정계수의 곱이 관측 수정주가와 허용 오차(0.1%)를 초과해 불일치합니다.',
  UNIT_MIXED:
    '평가 구간에 비단위 조정계수(ratioNum !== ratioDen) 거래가 포함되어 이중 시리즈 시뮬레이터 도입 전까지 단위 혼용이 차단됩니다.',
  PRICE_BOUNDS_OR_TICK_VIOLATION:
    '원주가 시가 또는 브로커 실체결가가 KRX 호가단위·일중 고저 범위·기준가 ±30% 가격제한폭을 위반했습니다.',
  RAW_BAR_MISSING:
    '평가 구간 거래일 또는 직전 거래일의 원주가(observed_daily_raw) 일봉 원천이 부재하거나 손상되었습니다.',
  BROKER_EXECUTION_MISSING:
    '평가 구간 체결 (date, code, side, qty) 4-튜플에 대응하는 검증된 브로커 실체결·매도세 원천이 부재합니다.',
  VERIFIED_OK:
    '독립 기업행위 원장(as-of)·원주가 일봉·브로커 실체결 증빙 대조를 모두 통과했습니다.',
};

function openReadOnlySqliteNoCreate(rawPath: string): DatabaseSync | null {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.trim() === ':memory:') {
    return null;
  }
  const absPath = path.resolve(rawPath.trim());
  const st = lstatSync(absPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  const walSt = lstatSync(`${absPath}-wal`, { throwIfNoEntry: false });
  const shmSt = lstatSync(`${absPath}-shm`, { throwIfNoEntry: false });
  const journalSt = lstatSync(`${absPath}-journal`, { throwIfNoEntry: false });
  if (
    (walSt && (walSt.isSymbolicLink() || !walSt.isFile())) ||
    (shmSt && (shmSt.isSymbolicLink() || !shmSt.isFile())) ||
    (journalSt && (journalSt.isSymbolicLink() || !journalSt.isFile()))
  ) {
    return null;
  }
  const sidecarFree = !walSt && !shmSt && !journalSt;
  try {
    const openTarget = sidecarFree
      ? `${pathToFileURL(absPath).href}?immutable=1`
      : absPath;
    return new DatabaseSync(openTarget, { readOnly: true });
  } catch {
    if (!sidecarFree) return null;
    try {
      return new DatabaseSync(absPath, { readOnly: true });
    } catch {
      return null;
    }
  }
}

function parseStrictReadOnlyCoverageJson(raw: unknown): CorporateActionLedgerCoverage {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('coverage_json이 비어 있거나 문자열이 아닙니다.');
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!isPlainObject(parsed) || !Array.isArray(parsed.symbols)) {
    throw new Error('coverage_json.symbols 배열이 누락되었습니다.');
  }
  const symbols: CorporateActionSymbolCoverage[] = [];
  const seen = new Set<string>();
  for (const item of parsed.symbols) {
    if (
      !isPlainObject(item) ||
      typeof item.code !== 'string' ||
      !/^\d{6}$/.test(item.code) ||
      typeof item.fromDate !== 'string' ||
      !isValidIsoCalendarDate(item.fromDate) ||
      typeof item.toDate !== 'string' ||
      !isValidIsoCalendarDate(item.toDate) ||
      compareAsciiLex(item.fromDate, item.toDate) > 0 ||
      seen.has(item.code)
    ) {
      throw new Error('coverage_json 항목이 손상되었습니다.');
    }
    seen.add(item.code);
    symbols.push({ code: item.code, fromDate: item.fromDate, toDate: item.toDate });
  }
  symbols.sort((a, b) => compareAsciiLex(a.code, b.code));
  return { symbols };
}

function parseStrictReadOnlyCrossCheckJson(raw: unknown): CorporateActionCrossCheckReport | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('cross_check_report_json이 유효한 문자열이 아닙니다.');
  }
  const parsed = JSON.parse(raw) as unknown;
  if (
    !isPlainObject(parsed) ||
    typeof parsed.asOf !== 'string' ||
    !isValidIsoCalendarDate(parsed.asOf) ||
    typeof parsed.tolerance !== 'number' ||
    !Number.isFinite(parsed.tolerance) ||
    typeof parsed.passed !== 'boolean' ||
    typeof parsed.totalCheckedDays !== 'number' ||
    typeof parsed.totalMismatchDays !== 'number' ||
    !Array.isArray(parsed.symbolSummaries) ||
    !Array.isArray(parsed.mismatchCandidates)
  ) {
    throw new Error('cross_check_report_json 스키마가 손상되었습니다.');
  }
  return parsed as unknown as CorporateActionCrossCheckReport;
}

function loadIsolatedCorporateActionSnapshot(
  workspaceDbPath: string,
  options: DeriveRawExecutionOptions,
): {
  version: CorporateActionLedgerVersionRecord | null;
  events: CorporateActionEventRecord[];
  integrityError: string | null;
} {
  if (options.store) {
    try {
      const ver =
        options.ledgerVersion !== undefined
          ? options.store.getCorporateActionLedgerVersion(options.ledgerVersion)
          : options.store.getLatestCorporateActionLedgerVersion();
      if (!ver) {
        return { version: null, events: [], integrityError: null };
      }
      const events = options.store.listCorporateActionEvents({
        maxLedgerVersion: ver.version,
      });
      const digest = computeCorporateActionEventsSha256(events, {
        enforceAnnounceLeExDate: true,
      });
      if (digest.sha256 !== ver.eventsSha256) {
        return {
          version: ver,
          events: [],
          integrityError: `원장 버전(${ver.version}) events_sha256 불일치가 감지되었습니다.`,
        };
      }
      return { version: ver, events, integrityError: null };
    } catch (err) {
      return {
        version: null,
        events: [],
        integrityError: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const trimmedWs = typeof workspaceDbPath === 'string' ? workspaceDbPath.trim() : '';
  const explicitRes = options.researchDbPath?.trim();
  const candidateResPath =
    explicitRes !== undefined && explicitRes.length > 0
      ? explicitRes
      : trimmedWs.length > 0 && trimmedWs !== ':memory:'
        ? path.join(path.dirname(path.resolve(trimmedWs)), 'research.sqlite')
        : '';

  if (candidateResPath.length === 0 || candidateResPath === ':memory:') {
    return { version: null, events: [], integrityError: null };
  }

  if (trimmedWs.length > 0) {
    try {
      assertIsolatedResearchDbPath(candidateResPath, trimmedWs);
    } catch (err) {
      return {
        version: null,
        events: [],
        integrityError: err instanceof Error ? err.message : '연구 DB 물리 격리 검증에 실패했습니다.',
      };
    }
  }

  const resDb = openReadOnlySqliteNoCreate(candidateResPath);
  if (!resDb) {
    return { version: null, events: [], integrityError: null };
  }

  try {
    const tableRows = resDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: unknown }>;
    const tableNames = new Set(tableRows.map((r) => String(r.name)));
    if (
      !tableNames.has('corporate_action_ledger_versions') ||
      !tableNames.has('corporate_action_events')
    ) {
      return { version: null, events: [], integrityError: null };
    }

    const verRow = (
      options.ledgerVersion !== undefined
        ? resDb
            .prepare('SELECT * FROM corporate_action_ledger_versions WHERE version = ?')
            .get(options.ledgerVersion)
        : resDb
            .prepare(
              'SELECT * FROM corporate_action_ledger_versions ORDER BY version DESC LIMIT 1',
            )
            .get()
    ) as Record<string, unknown> | undefined;

    if (!verRow) {
      const orphanCnt = Number(
        (
          resDb.prepare('SELECT COUNT(*) AS cnt FROM corporate_action_events').get() as {
            cnt: unknown;
          }
        ).cnt ?? 0,
      );
      if (orphanCnt > 0 && options.ledgerVersion === undefined) {
        return {
          version: null,
          events: [],
          integrityError: '원장 버전 레코드 없이 고아 기업행위 이벤트가 존재합니다.',
        };
      }
      return { version: null, events: [], integrityError: null };
    }

    const versionNum = Number(verRow.version);
    const storedSha = typeof verRow.events_sha256 === 'string' ? verRow.events_sha256 : '';
    if (!Number.isSafeInteger(versionNum) || versionNum < 1 || !/^[0-9a-f]{64}$/.test(storedSha)) {
      return {
        version: null,
        events: [],
        integrityError: '원장 버전 번호 또는 events_sha256 형식이 손상되었습니다.',
      };
    }
    if (!isCorporateActionLedgerStatus(verRow.status)) {
      return {
        version: null,
        events: [],
        integrityError: '원장 버전 status 값이 유효하지 않습니다.',
      };
    }

    const ruleVersion = validateCorporateActionRuleVersion(verRow.rule_version, 'rule_version');
    const parsedCoverage = parseStrictReadOnlyCoverageJson(verRow.coverage_json);
    const parsedReport = parseStrictReadOnlyCrossCheckJson(verRow.cross_check_report_json);

    const versionRecord: CorporateActionLedgerVersionRecord = {
      version: versionNum,
      eventsSha256: storedSha,
      ruleVersion,
      coverage: parsedCoverage,
      status: verRow.status,
      crossCheckReport: parsedReport,
      verifiedAt: verRow.verified_at === null ? null : String(verRow.verified_at),
      createdAt: String(verRow.created_at),
    };

    const eventRows = resDb
      .prepare(
        'SELECT * FROM corporate_action_events WHERE ledger_version <= ? ORDER BY code ASC, ex_date ASC, event_id ASC',
      )
      .all(versionRecord.version) as Array<Record<string, unknown>>;

    const events: CorporateActionEventRecord[] = eventRows
      .map((row) => ({
        eventId: String(row.event_id),
        code: String(row.code),
        eventType: String(row.event_type) as CorporateActionEventType,
        announceDate: String(row.announce_date),
        exDate: String(row.ex_date),
        ratioNum: Number(row.ratio_num),
        ratioDen: Number(row.ratio_den),
        exBasePrice: row.ex_base_price === null ? null : Number(row.ex_base_price),
        prevCloseRef: row.prev_close_ref === null ? null : Number(row.prev_close_ref),
        cashAmount: row.cash_amount === null ? null : Number(row.cash_amount),
        sourceKind: String(row.source_kind) as CorporateActionSourceKind,
        sourceUrl: String(row.source_url),
        sourceDocSha256: String(row.source_doc_sha256),
        ruleVersion: String(row.rule_version),
        supersedesEventId:
          row.supersedes_event_id === null ? null : String(row.supersedes_event_id),
        ledgerVersion: Number(row.ledger_version),
        recordedAt: String(row.recorded_at),
      }))
      .sort(
        (a, b) =>
          compareAsciiLex(a.code, b.code) ||
          compareAsciiLex(a.exDate, b.exDate) ||
          compareAsciiLex(a.eventId, b.eventId),
      );

    const recomputed = computeCorporateActionEventsSha256(events, {
      enforceAnnounceLeExDate: true,
    });
    if (recomputed.sha256 !== versionRecord.eventsSha256) {
      return {
        version: versionRecord,
        events: [],
        integrityError: `원장 버전(${versionRecord.version})의 저장된 events_sha256(${versionRecord.eventsSha256})이 전체 append-only 이벤트 재계산 해시(${recomputed.sha256})와 일치하지 않습니다.`,
      };
    }

    return { version: versionRecord, events, integrityError: null };
  } catch (err) {
    return {
      version: null,
      events: [],
      integrityError: err instanceof Error ? err.message : String(err),
    };
  } finally {
    resDb.close();
  }
}

/**
 * 후보 귀속 검증용 식별자 집합을 정규화해 구성한다.
 */
function buildAttributionTokenSet(attribution?: ForwardExecutionAttribution): Set<string> {
  const tokens = new Set<string>();
  const add = (raw?: string) => {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) tokens.add(trimmed);
    }
  };
  add(attribution?.genomeId);
  add(attribution?.runId);
  add(attribution?.candidateId);
  if (Array.isArray(attribution?.strategyIds)) {
    for (const sid of attribution.strategyIds) add(sid);
  }
  return tokens;
}

/**
 * `broker_executions` 행에서 후보/전략 귀속 식별자(`genome_id`, `strategy_id`, `candidate_id`, `run_id`)를 추출한다.
 */
function extractBrokerRowAttributionTokens(raw: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of [
    'genome_id',
    'genomeId',
    'strategy_id',
    'strategyId',
    'candidate_id',
    'candidateId',
    'run_id',
    'runId',
  ]) {
    const v = raw[key];
    if (typeof v === 'string') {
      const trimmed = v.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
  }
  return out;
}

/**
 * 18:15 무주문 전진검증 원장(`alpha-forward-paper`)의 해시체인 무결성과 정산 완료 거래일 수를 읽기 전용으로 점검한다.
 * - `forwardPaperDir`가 명시되지 않으면 호스트 기본 경로를 임의로 열지 않고 미설정 상태를 반환한다.
 * - PR #497 이월 하드닝: `attributionTokens`가 누락되거나 비어 있으면 조용히 통과하지 않고 Fail-Closed 차단한다.
 * - 원장의 `versionId`·`runId`·`sleeveA`/`sleeveB` `portfolioId` 중 하나가 후보 귀속 토큰에 포함된 경우에만 인정한다.
 * - Kill Switch 발동·해시 변조·미초기화 시 Stage 2 통과를 Fail-Closed 차단한다.
 */
export function inspectForwardPaperVerification(
  forwardPaperDir?: string,
  attributionTokens?: ReadonlySet<string>,
): {
  chainValid: boolean;
  settlementCount: number;
  failure: string | null;
} {
  if (typeof forwardPaperDir !== 'string' || forwardPaperDir.trim().length === 0) {
    return { chainValid: false, settlementCount: 0, failure: null };
  }
  try {
    const view = readAlphaForwardPaperDashboardView(forwardPaperDir.trim());
    if (!view.initialized) {
      return {
        chainValid: false,
        settlementCount: 0,
        failure: '18:15 무주문 전진검증 원장(alpha-forward-paper)이 아직 초기화되지 않았습니다.',
      };
    }
    if (!view.integrity.chainValid || view.progress.lifecycleStatus === 'corrupt_unreadable') {
      return {
        chainValid: false,
        settlementCount: 0,
        failure: '18:15 무주문 전진검증 원장(alpha-forward-paper) 해시체인 무결성 검증에 실패했습니다.',
      };
    }
    if (view.alerts.killSwitch.triggered) {
      return {
        chainValid: false,
        settlementCount: 0,
        failure: `18:15 무주문 전진검증 원장(alpha-forward-paper) Kill Switch가 발동되었습니다(${String(view.alerts.killSwitch.reason ?? 'unknown')}).`,
      };
    }
    if (!attributionTokens || attributionTokens.size === 0) {
      return {
        chainValid: true,
        settlementCount: 0,
        failure:
          '후보 귀속 식별자(attribution)가 누락되거나 비어 있어 18:15 무주문 전진검증 원장(alpha-forward-paper)을 Stage 2로 인정하지 않았습니다.',
      };
    }
    const ledgerIds = [
      view.frozenRules.versionId,
      view.progress.runId ?? '',
      view.frozenRules.sleeveA.portfolioId,
      view.frozenRules.sleeveB.portfolioId,
    ].filter((id) => typeof id === 'string' && id.trim().length > 0);
    const attributed = ledgerIds.some((id) => attributionTokens.has(id));
    if (!attributed) {
      return {
        chainValid: true,
        settlementCount: 0,
        failure: `18:15 무주문 전진검증 원장(alpha-forward-paper, versionId=${view.frozenRules.versionId})이 해당 후보 귀속 식별자와 일치하지 않아 Stage 2로 인정하지 않았습니다.`,
      };
    }
    if (
      typeof view.progress.settledTradingDays !== 'number' ||
      !Number.isInteger(view.progress.settledTradingDays) ||
      view.progress.settledTradingDays < 0
    ) {
      return {
        chainValid: true,
        settlementCount: 0,
        failure:
          '18:15 무주문 전진검증 원장(alpha-forward-paper)의 settledTradingDays 값이 유효한 음이 아닌 정수가 아니어 Fail-Closed 차단했습니다.',
      };
    }
    return { chainValid: true, settlementCount: view.progress.settledTradingDays, failure: null };
  } catch {
    return {
      chainValid: false,
      settlementCount: 0,
      failure: '18:15 무주문 전진검증 원장(alpha-forward-paper)을 읽기 전용으로 판독하지 못했습니다.',
    };
  }
}

type VtsForwardBrokerRowOutcome =
  | { status: 'valid'; tradeKey: string | null; code: string; rowLabel: string }
  | { status: 'corrupted'; tradeKey: string | null; code: string; rowLabel: string; detail: string }
  | { status: 'ignored' };

/**
 * `broker_executions` 테이블 행이 KIS VTS 실체결 원장(구형 테스트 스키마 또는 운영 `server/store.ts` 스키마)의
 * 유효한 실체결 레코드인지 판별한다(Stage 2 후보 귀속 전진 실체결 카운트 전용; `paper_orders.tax` 단독 행은 절대 허용하지 않음).
 */
function inspectVtsForwardBrokerRow(
  raw: Record<string, unknown>,
  rowIndex: number,
): VtsForwardBrokerRowOutcome {
  const rowIdPart =
    toVerifiedBrokerIdentifier(raw.execution_id ?? raw.executionId ?? raw.broker_id ?? raw.brokerId) ??
    (raw.id !== undefined && raw.id !== null ? `id=${String(raw.id)}` : `row#${rowIndex}`);
  const rawCode = typeof raw.code === 'string' ? raw.code.trim().toUpperCase() : '';
  const rawDate = raw.date ?? raw.trade_date ?? raw.tradeDate;
  const datePart = typeof rawDate === 'string' ? rawDate : 'unknown-date';
  const rowLabel = `${rowIdPart}(${datePart}/${rawCode || 'unknown-code'})`;

  const legacyOutcome = inspectBrokerExecutionRecord(raw);
  if (legacyOutcome.status === 'valid') {
    const rec = legacyOutcome.record;
    return {
      status: 'valid',
      tradeKey: JSON.stringify([rec.date, rec.code, rec.side, rec.qty]),
      code: rec.code,
      rowLabel,
    };
  }
  if (legacyOutcome.status === 'corrupted_broker_exec') {
    return {
      status: 'corrupted',
      tradeKey: legacyOutcome.tradeKey,
      code: rawCode,
      rowLabel,
      detail: '브로커 체결 금액 또는 매도세 필드가 정합성 검증에 실패했습니다.',
    };
  }

  // 운영 workspace.sqlite의 broker_executions 스키마(trade_date, broker_id, code, side, delta_filled_qty, derived_avg_price, delta_estimated_tax_won, observed_at)
  const brokerId = toVerifiedBrokerIdentifier(raw.broker_id ?? raw.brokerId);
  const tradeDate = raw.trade_date ?? raw.tradeDate;
  const side = raw.side;
  const deltaQty = raw.delta_filled_qty;
  const derivedAvgPrice = raw.derived_avg_price;
  const deltaTax = raw.delta_estimated_tax_won;
  const observedAt = raw.observed_at;

  if (
    brokerId === null ||
    typeof tradeDate !== 'string' ||
    !/^\d{8}$/.test(tradeDate) ||
    !/^\d{6}$/.test(rawCode) ||
    (side !== 'buy' && side !== 'sell')
  ) {
    return { status: 'ignored' };
  }
  const hasQty = typeof deltaQty === 'number' && Number.isSafeInteger(deltaQty) && deltaQty > 0;
  const tradeKey = hasQty ? JSON.stringify([tradeDate, rawCode, side, deltaQty]) : null;
  if (
    !hasQty ||
    typeof derivedAvgPrice !== 'number' ||
    !Number.isFinite(derivedAvgPrice) ||
    derivedAvgPrice <= 0
  ) {
    return {
      status: 'corrupted',
      tradeKey,
      code: rawCode,
      rowLabel,
      detail: `VTS 체결 수량(${String(deltaQty)}) 또는 평균 체결가(${String(derivedAvgPrice)})가 비정상입니다.`,
    };
  }
  if (
    typeof deltaTax !== 'number' ||
    !Number.isSafeInteger(deltaTax) ||
    deltaTax < 0 ||
    (side === 'buy' && deltaTax !== 0)
  ) {
    return {
      status: 'corrupted',
      tradeKey,
      code: rawCode,
      rowLabel,
      detail: `VTS 추정 세금(${String(deltaTax)})이 음수·비정수이거나 매수 건에 0이 아닌 세금이 기록되었습니다.`,
    };
  }
  const observedTime = toVerifiedExecutionKstYmd(observedAt);
  if (observedTime === null) {
    return { status: 'ignored' };
  }
  return { status: 'valid', tradeKey, code: rawCode, rowLabel };
}

/**
 * 격리 연구 DB(`.local/research.sqlite`)의 독립 기업행위 원장(`as-of` 누적 조정계수 · `ex_date` 기준가 보정)과
 * 운영 `workspace.sqlite` 읽기 전용 원주가 일봉(`observed_daily_raw`) 및 브로커 체결 증빙을 통합 검증해
 * Stage 1(`backtestDataIntegrity` · `backtestEvidence`), Stage 2(`forwardExecutionVerification` · `evidence`),
 * 구조화 진단(`rawExecutionDiagnostics`), 원장 고정 핀(`corporateActionLedger`)을 도출한다.
 * - 운영 `workspace.sqlite`의 `corporate_action_factors` 직접 조회 및 봉 body `adjustmentFactor` 무언 폴백은 전면 제거되었다.
 * - `ex_date` 당일 기준가는 단일 지점(`computeExDateBasePrice`)에서만 보정하며 `originalPrevRawClose`,
 *   `effectiveBasePrice`, `basePriceSource`를 증거 및 진단에 병기한다.
 * - `factor !== 1` 표본이 1건이라도 포함되면 이중 시리즈 시뮬레이터 도입 전까지 `UNIT_MIXED`로 즉시 Fail-Closed한다.
 * - Stage 2 전진 실체결 대조는 후보 귀속(`attribution` 또는 `evalTrades` 1:1 대조) 체결만 계수하며,
 *   후보와 무관한 전역 `broker_executions` 행은 절대 통과 근거로 사용하지 않는다.
 */
export function deriveServerRawExecutionBasis(
  workspaceDbPath: string,
  universe: UniverseSeries,
  evalTrades: readonly ExecutionTradeRef[],
  options: DeriveRawExecutionOptions = {},
): DerivedRawExecutionBasis {
  let resolvedAsOf: string | null = null;
  try {
    if (options.asOf !== undefined) {
      resolvedAsOf = normalizeToIsoDate(options.asOf, 'asOf');
    } else if (universe.dates.length > 0) {
      resolvedAsOf = normalizeToIsoDate(
        universe.dates[universe.dates.length - 1]!,
        'universe.lastDate',
      );
    }
  } catch {
    resolvedAsOf = null;
  }

  const ledgerSnapshot = loadIsolatedCorporateActionSnapshot(workspaceDbPath, options);
  const ledgerVer = ledgerSnapshot.version;
  const ledgerEvents = ledgerSnapshot.events;

  const corporateActionLedger: CorporateActionLedgerPin = {
    ledgerVersion: ledgerVer ? ledgerVer.version : null,
    eventsSha256: ledgerVer ? ledgerVer.eventsSha256 : null,
    ruleVersion: ledgerVer ? ledgerVer.ruleVersion : CORPORATE_ACTION_RULE_VERSION,
    asOf: resolvedAsOf,
  };

  const requiredSamples =
    evalTrades.length > 0
      ? Math.min(MIN_RAW_EXECUTION_SAMPLES, evalTrades.length)
      : MIN_RAW_EXECUTION_SAMPLES;

  const attributionTokens = buildAttributionTokenSet(options.attribution);
  const allowedTargetCodes = new Set<string>(
    (options.attribution?.targetCodes && options.attribution.targetCodes.length > 0
      ? options.attribution.targetCodes
      : evalTrades.map((t) => t.code)
    )
      .map((c) => c.trim().toUpperCase())
      .filter((c) => c.length > 0),
  );
  const evalTradeKeySet = new Set<string>(
    evalTrades.map((t) => JSON.stringify([t.date, t.code, t.side, t.qty])),
  );

  const fpCheck = inspectForwardPaperVerification(options.forwardPaperDir, attributionTokens);

  const reasonSet = new Set<Exclude<RawExecutionDiagnosticCode, 'VERIFIED_OK'>>();
  const stage1ReasonSet = new Set<Exclude<RawExecutionDiagnosticCode, 'VERIFIED_OK'>>();
  const sampleFailures: RawExecutionSampleFailureEntry[] = [];
  const basePriceAuditMap = new Map<string, RawExecutionBasePriceAuditEntry>();

  const recordSampleFailure = (
    tr: ExecutionTradeRef,
    reasonCode: Exclude<RawExecutionDiagnosticCode, 'VERIFIED_OK'>,
    detail: string,
    affectsStage1 = reasonCode !== 'BROKER_EXECUTION_MISSING',
  ): void => {
    reasonSet.add(reasonCode);
    if (affectsStage1) {
      stage1ReasonSet.add(reasonCode);
    }
    if (sampleFailures.length < 64) {
      sampleFailures.push({
        date: tr.date,
        code: tr.code,
        side: tr.side,
        qty: tr.qty,
        reasonCode,
        detail,
      });
    }
  };

  const buildForwardVerification = (params: {
    brokerMatchedCount: number;
    brokerCorrupted: boolean;
    extraFailure?: string | null;
  }): ForwardExecutionVerification => {
    const reqExec = MIN_FORWARD_EXECUTION_SAMPLES;
    const effectiveBrokerCount = params.brokerCorrupted ? 0 : params.brokerMatchedCount;
    const fpCount = fpCheck.chainValid ? fpCheck.settlementCount : 0;
    const vtsPassed = !params.brokerCorrupted && effectiveBrokerCount >= reqExec;
    const fpPassed = !params.brokerCorrupted && fpCheck.chainValid && fpCount >= reqExec;
    const failures: string[] = [];
    if (params.brokerCorrupted) {
      failures.push('손상되거나 정합성 검증에 실패한 브로커 체결 증빙이 감지되어 Stage 2를 Fail-Closed 차단했습니다.');
    }
    if (params.extraFailure) {
      failures.push(params.extraFailure);
    }
    if (fpCheck.failure) {
      failures.push(fpCheck.failure);
    }
    if (vtsPassed) {
      return {
        passed: true,
        source: 'kis_vts_broker_executions',
        verifiedExecutions: effectiveBrokerCount,
        requiredExecutions: reqExec,
        brokerMatchedCount: effectiveBrokerCount,
        forwardPaperSettlementCount: fpCount,
        forwardPaperChainValid: fpCheck.chainValid,
        failures: [],
      };
    }
    if (fpPassed) {
      return {
        passed: true,
        source: 'alpha_forward_paper',
        verifiedExecutions: fpCount,
        requiredExecutions: reqExec,
        brokerMatchedCount: effectiveBrokerCount,
        forwardPaperSettlementCount: fpCount,
        forwardPaperChainValid: true,
        failures: [],
      };
    }
    const bestVerified = Math.max(effectiveBrokerCount, fpCount);
    if (failures.length === 0) {
      failures.push(
        `Plane P 실무장 전 2단계 후보 귀속 전진 실체결 대조(alpha-forward-paper 또는 후보 귀속 KIS VTS broker_executions >= ${reqExec}건)가 미충족입니다(현재 후보 귀속 ${bestVerified}건).`,
      );
    }
    return {
      passed: false,
      source: 'none',
      verifiedExecutions: bestVerified,
      requiredExecutions: reqExec,
      brokerMatchedCount: effectiveBrokerCount,
      forwardPaperSettlementCount: fpCount,
      forwardPaperChainValid: fpCheck.chainValid,
      failures,
    };
  };

  const buildFailedStage1Integrity = (checkedSamples = 0, extraFailures: string[] = []): BacktestDataIntegrityVerification => {
    const orderedStage1 = DIAGNOSTIC_PRIORITY_ORDER.filter((c) => stage1ReasonSet.has(c));
    const corporateActionErrorCodes: ReadonlySet<RawExecutionDiagnosticCode> = new Set([
      'LEDGER_INTEGRITY_ERROR',
      'LEDGER_MISSING',
      'LEDGER_UNVERIFIED',
      'COVERAGE_INCOMPLETE',
      'EX_DATE_BASE_UNRESOLVED',
      'FACTOR_MISMATCH',
      'UNIT_MIXED',
    ]);
    const dualPriceErrorCodes: ReadonlySet<RawExecutionDiagnosticCode> = new Set([
      'RAW_BAR_MISSING',
      'FACTOR_MISMATCH',
      'UNIT_MIXED',
    ]);
    const frictionErrorCodes: ReadonlySet<RawExecutionDiagnosticCode> = new Set([
      'PRICE_BOUNDS_OR_TICK_VIOLATION',
      'EX_DATE_BASE_UNRESOLVED',
    ]);
    const failures = [
      ...orderedStage1.map((c) => `${c}: ${DIAGNOSTIC_SUMMARY_MESSAGES[c]}`),
      ...extraFailures,
    ];
    return {
      passed: false,
      dualPriceIntegrityPassed:
        checkedSamples >= requiredSamples &&
        checkedSamples > 0 &&
        !orderedStage1.some((c) => dualPriceErrorCodes.has(c)),
      corporateActionVerified:
        ledgerInspectable &&
        !orderedStage1.some((c) => corporateActionErrorCodes.has(c)),
      frictionAndShadowLedgerVerified:
        checkedSamples >= requiredSamples &&
        checkedSamples > 0 &&
        !orderedStage1.some((c) => frictionErrorCodes.has(c)) &&
        extraFailures.length === 0,
      checkedSamples,
      requiredSamples,
      matchedEvalTradeCount: checkedSamples,
      failures:
        failures.length > 0
          ? failures
          : ['1단계 백테스트 데이터·기업행위·B군 마찰 무결성 검증 요건을 충족하지 못했습니다.'],
    };
  };

  const buildFailedBasis = (
    checkedSamples = 0,
    opts: {
      backtestEvidence?: EnrichedRawExecutionEvidence | null;
      backtestDataIntegrity?: BacktestDataIntegrityVerification;
      forwardExecutionVerification?: ForwardExecutionVerification;
    } = {},
  ): DerivedRawExecutionBasis => {
    const orderedReasons = DIAGNOSTIC_PRIORITY_ORDER.filter((c) => reasonSet.has(c));
    const primaryStatus: Exclude<RawExecutionDiagnosticCode, 'VERIFIED_OK'> =
      orderedReasons[0] ?? 'BROKER_EXECUTION_MISSING';
    const finalReasons = orderedReasons.length > 0 ? orderedReasons : [primaryStatus];
    return {
      evidence: null,
      backtestEvidence: opts.backtestEvidence ?? null,
      backtestDataIntegrity: opts.backtestDataIntegrity ?? buildFailedStage1Integrity(0),
      forwardExecutionVerification:
        opts.forwardExecutionVerification ??
        buildForwardVerification({ brokerMatchedCount: 0, brokerCorrupted: false }),
      corporateActionLedger,
      rawExecutionDiagnostics: {
        status: primaryStatus,
        reasonCodes: finalReasons,
        passed: false,
        asOf: resolvedAsOf,
        ledgerVersion: corporateActionLedger.ledgerVersion,
        eventsSha256: corporateActionLedger.eventsSha256,
        ruleVersion: corporateActionLedger.ruleVersion,
        evalTradeCount: evalTrades.length,
        requiredSamples,
        checkedSamples,
        basePriceAdjustments: [...basePriceAuditMap.values()],
        sampleFailures,
        message: DIAGNOSTIC_SUMMARY_MESSAGES[primaryStatus],
      },
    };
  };

  let ledgerInspectable = false;
  if (ledgerSnapshot.integrityError !== null) {
    reasonSet.add('LEDGER_INTEGRITY_ERROR');
    stage1ReasonSet.add('LEDGER_INTEGRITY_ERROR');
    if (evalTrades.length > 0) {
      recordSampleFailure(evalTrades[0]!, 'LEDGER_INTEGRITY_ERROR', ledgerSnapshot.integrityError, true);
    }
  } else if (ledgerVer === null || ledgerVer.status === 'rejected') {
    reasonSet.add('LEDGER_MISSING');
    stage1ReasonSet.add('LEDGER_MISSING');
  } else {
    ledgerInspectable = true;
    const verifiedCheck =
      ledgerVer.status === 'verified'
        ? checkVerifiedLedgerEligibility(ledgerVer.crossCheckReport, ledgerVer.coverage, ledgerEvents)
        : { ok: false as const, reason: `원장 상태가 '${ledgerVer.status}'이므로 'verified' 요건을 충족하지 않았습니다.` };
    if (!verifiedCheck.ok) {
      reasonSet.add('LEDGER_UNVERIFIED');
      stage1ReasonSet.add('LEDGER_UNVERIFIED');
      if (evalTrades.length > 0) {
        recordSampleFailure(evalTrades[0]!, 'LEDGER_UNVERIFIED', verifiedCheck.reason, true);
      }
    }
  }

  if (universe.datasetKind !== 'observed_daily_adjusted') {
    reasonSet.add('RAW_BAR_MISSING');
    stage1ReasonSet.add('RAW_BAR_MISSING');
    return buildFailedBasis(0);
  }
  if (evalTrades.length === 0 || resolvedAsOf === null) {
    reasonSet.add('BROKER_EXECUTION_MISSING');
    stage1ReasonSet.add('RAW_BAR_MISSING');
    return buildFailedBasis(0);
  }

  // 원장 커버리지([tradeDate, asOf] 전체) 및 as-of 기약분수 조정계수 선행 검증
  const derivedByCodeDate = new Map<
    string,
    { factor: number; ratioNum: bigint; ratioDen: bigint }
  >();
  if (ledgerInspectable && ledgerVer) {
    for (const tr of evalTrades) {
      let covered = false;
      try {
        covered = isCorporateActionCoverageSatisfied(
          ledgerVer.coverage,
          tr.code,
          tr.date,
          resolvedAsOf,
        );
      } catch {
        covered = false;
      }
      if (!covered) {
        recordSampleFailure(
          tr,
          'COVERAGE_INCOMPLETE',
          `종목(${tr.code}) 평가 구간([${tr.date}, ${resolvedAsOf}])이 기업행위 원장 커버리지에 완전히 포함되지 않았습니다.`,
        );
        continue;
      }

      const key = `${tr.code}::${tr.date}`;
      let derived = derivedByCodeDate.get(key);
      if (derived === undefined) {
        try {
          const calc = deriveAsOfAdjustmentFactor({
            events: ledgerEvents,
            code: tr.code,
            tradeDate: tr.date,
            asOf: resolvedAsOf,
            enforceAnnounceLeExDate: true,
          });
          derived = {
            factor: calc.factor,
            ratioNum: calc.ratioNum,
            ratioDen: calc.ratioDen,
          };
          derivedByCodeDate.set(key, derived);
        } catch (err) {
          recordSampleFailure(
            tr,
            'LEDGER_INTEGRITY_ERROR',
            `기업행위 원장 무결성 또는 조정계수 도출 오류: ${err instanceof Error ? err.message : String(err)}`,
          );
          continue;
        }
      }

      if (!Number.isFinite(derived.factor) || derived.factor <= 0) {
        recordSampleFailure(tr, 'FACTOR_MISMATCH', '비정상 조정계수가 산출되었습니다.');
        continue;
      }

      if (derived.ratioNum !== derived.ratioDen) {
        recordSampleFailure(
          tr,
          'UNIT_MIXED',
          `종목(${tr.code}) 거래일(${tr.date})의 as-of 기약분수 조정계수(${derived.ratioNum.toString(10)}/${derived.ratioDen.toString(10)}, factor=${derived.factor})가 정확히 1/1이 아니므로 수량·가격 단위 혼용을 차단합니다.`,
        );
      }
    }
  }

  const db = openReadOnlySqliteNoCreate(workspaceDbPath);
  if (!db) {
    reasonSet.add('RAW_BAR_MISSING');
    stage1ReasonSet.add('RAW_BAR_MISSING');
    reasonSet.add('BROKER_EXECUTION_MISSING');
    return buildFailedBasis(0);
  }

  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: unknown }>;
    const tableNames = new Set(tableRows.map((r) => String(r.name)));

    // 1) 원주가 일봉(observed_daily_raw) 로드 — 봉 body 내 explicitAdjustmentFactor 폴백 없음
    const rawBarsByCode = new Map<
      string,
      { entries: Bar[]; qualityRank: number; to: string }
    >();

    if (tableNames.has('daily_runs') && tableNames.has('daily_bars')) {
      const runRows = db
        .prepare('SELECT id, body FROM daily_runs ORDER BY rowid DESC')
        .all() as Array<{ id: unknown; body: unknown }>;
      const rawRuns: RawDailyRunRow[] = [];
      for (const row of runRows) {
        try {
          const parsed = JSON.parse(String(row.body)) as RawDailyRunRow;
          if (
            parsed &&
            typeof parsed.id === 'string' &&
            typeof parsed.code === 'string' &&
            parsed.adjustment === 'raw' &&
            isEligibleDailyRun(parsed)
          ) {
            rawRuns.push({ ...parsed, code: parsed.code.toUpperCase() });
          }
        } catch {
          // 손상 행 무시
        }
      }

      const barStmt = db.prepare(
        'SELECT date, body FROM daily_bars WHERE run_id = ? ORDER BY date ASC',
      );
      for (const run of rawRuns) {
        const rawBars = barStmt.all(run.id) as Array<{ date: unknown; body: unknown }>;
        const seenDates = new Set<string>();
        const parsedEntries: Bar[] = [];
        for (const br of rawBars) {
          const validBar = parseValidBar(String(br.body), seenDates);
          if (validBar) parsedEntries.push(validBar);
        }
        if (parsedEntries.length === 0) continue;
        parsedEntries.sort((a, b) => compareAsciiLex(a.date, b.date));

        const qualityRank = run.quality?.state === 'passed' ? 2 : 1;
        const toStr = String(
          run.to ?? parsedEntries[parsedEntries.length - 1]?.date ?? '',
        );
        const prev = rawBarsByCode.get(run.code);
        if (
          !prev ||
          qualityRank > prev.qualityRank ||
          (qualityRank === prev.qualityRank && parsedEntries.length > prev.entries.length) ||
          (qualityRank === prev.qualityRank &&
            parsedEntries.length === prev.entries.length &&
            toStr > prev.to)
        ) {
          rawBarsByCode.set(run.code, { entries: parsedEntries, qualityRank, to: toStr });
        }
      }
    }

    if (rawBarsByCode.size === 0) {
      reasonSet.add('RAW_BAR_MISSING');
      stage1ReasonSet.add('RAW_BAR_MISSING');
    }

    // 2) 검증된 브로커 실체결 멀티셋 로드(운영 workspace.sqlite의 corporate_action_factors는 일절 조회하지 않음)
    //    - Stage 2 전진 실체결 건수는 반드시 후보 귀속(`attribution` 일치 + 대상 종목 일치) 또는 `evalTrades` 1:1 대조 행만 계수한다.
    //    - 후보와 무관한 전역 `broker_executions` 행의 정상/손상 여부는 대상 후보 판정에 혼입하지 않는다.
    const verifiedExecQueueByTradeKey = new Map<string, VerifiedBrokerExecutionRecord[]>();
    const corruptedExecTradeKeys = new Set<string>();
    let attributedForwardOnlyVtsCount = 0;
    let sawCorruptedScopedBrokerRow = false;
    const corruptedBrokerDetails: string[] = [];
    const appendVerifiedExecutionRecord = (candidateObj: Record<string, unknown>) => {
      const outcome = inspectBrokerExecutionRecord(candidateObj);
      if (outcome.status === 'not_broker_exec') return;
      if (outcome.status === 'corrupted_broker_exec') {
        corruptedExecTradeKeys.add(outcome.tradeKey);
        return;
      }
      const verified = outcome.record;
      const key = JSON.stringify([
        verified.date,
        verified.code,
        verified.side,
        verified.qty,
      ]);
      const bucket = verifiedExecQueueByTradeKey.get(key);
      if (bucket) {
        bucket.push(verified);
      } else {
        verifiedExecQueueByTradeKey.set(key, [verified]);
      }
    };

    if (tableNames.has('broker_executions')) {
      const bRows = db
        .prepare('SELECT * FROM broker_executions ORDER BY rowid ASC')
        .all() as Array<Record<string, unknown>>;
      for (let rowIdx = 0; rowIdx < bRows.length; rowIdx++) {
        const r = bRows[rowIdx]!;
        appendVerifiedExecutionRecord(r);
        const vtsRowOutcome = inspectVtsForwardBrokerRow(r, rowIdx);
        if (vtsRowOutcome.status === 'ignored') continue;

        const rowTokens = extractBrokerRowAttributionTokens(r);
        const isStrategyAttributed =
          attributionTokens.size > 0 && rowTokens.some((tok) => attributionTokens.has(tok));
        const isEvalTradeKeyMatch =
          vtsRowOutcome.tradeKey !== null && evalTradeKeySet.has(vtsRowOutcome.tradeKey);
        const codeAllowed =
          allowedTargetCodes.size === 0 || allowedTargetCodes.has(vtsRowOutcome.code);

        if (vtsRowOutcome.status === 'corrupted') {
          if (isEvalTradeKeyMatch || isStrategyAttributed) {
            sawCorruptedScopedBrokerRow = true;
            if (corruptedBrokerDetails.length < 16) {
              corruptedBrokerDetails.push(`[${vtsRowOutcome.rowLabel}] ${vtsRowOutcome.detail}`);
            }
          }
          continue;
        }

        // 유효한 VTS 전진 체결: evalTrades 1:1 매칭은 아래 루프의 samples에서 중복 없이 계수하고,
        // evalTrades 외의 전진 체결은 명시적 후보 귀속(strategy/genome/candidate/run ID + 대상 종목) 일치 시에만 계수한다.
        if (isStrategyAttributed && codeAllowed && !isEvalTradeKeyMatch) {
          attributedForwardOnlyVtsCount += 1;
        }
      }
    }

    const seenPaperOrderReqIds = new Set<string>();
    const consumePaperOrderRows = (pRows: Array<Record<string, unknown>>) => {
      for (const r of pRows) {
        const reqKey = typeof r.request_id === 'string' && r.request_id.length > 0 ? r.request_id : null;
        if (reqKey !== null) {
          if (seenPaperOrderReqIds.has(reqKey)) continue;
          seenPaperOrderReqIds.add(reqKey);
        }
        if (typeof r.body === 'string' && r.body.trim().length > 0) {
          try {
            const parsed = JSON.parse(r.body) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const merged: Record<string, unknown> = {};
              for (const [colKey, colVal] of Object.entries(r)) {
                if (colKey !== 'body' && colVal !== null && colVal !== undefined) {
                  merged[colKey] = colVal;
                }
              }
              Object.assign(merged, parsed as Record<string, unknown>);
              appendVerifiedExecutionRecord(merged);
            }
          } catch {
            // 손상 JSON 행 무시
          }
        } else {
          appendVerifiedExecutionRecord(r);
        }
      }
    };

    if (tableNames.has('paper_orders_archive')) {
      const aRows = db
        .prepare('SELECT * FROM paper_orders_archive ORDER BY rowid ASC')
        .all() as Array<Record<string, unknown>>;
      consumePaperOrderRows(aRows);
    }

    if (tableNames.has('paper_orders')) {
      const pRows = db
        .prepare('SELECT * FROM paper_orders ORDER BY rowid ASC')
        .all() as Array<Record<string, unknown>>;
      consumePaperOrderRows(pRows);
    }

    if (verifiedExecQueueByTradeKey.size === 0) {
      reasonSet.add('BROKER_EXECUTION_MISSING');
    }

    const assetMap = new Map(
      universe.assets.map((asset) => [
        asset.code,
        {
          isEtf: Boolean(asset.isEtf),
          adjByDate: new Map(asset.bars.map((b) => [b.date, b])),
        },
      ]),
    );
    const rawLookup = new Map<
      string,
      { entries: Bar[]; idxByDate: Map<string, number> }
    >();
    for (const [code, entry] of rawBarsByCode.entries()) {
      const idxByDate = new Map<string, number>();
      for (let i = 0; i < entry.entries.length; i++) {
        idxByDate.set(entry.entries[i]!.date, i);
      }
      rawLookup.set(code, { entries: entry.entries, idxByDate });
    }

    const targetSampleCap = Math.max(requiredSamples, Math.min(32, evalTrades.length));
    const samples: EnrichedRawExecutionCheckSample[] = [];
    const backtestSamples: EnrichedRawExecutionCheckSample[] = [];
    let brokerIntegrityCorrupted = sawCorruptedScopedBrokerRow;

    for (const tr of evalTrades) {
      const assetInfo = assetMap.get(tr.code);
      const rawInfo = rawLookup.get(tr.code);
      if (!assetInfo || !rawInfo) {
        recordSampleFailure(
          tr,
          'RAW_BAR_MISSING',
          `종목(${tr.code})의 원주가 일봉 시리즈가 존재하지 않습니다.`,
        );
        continue;
      }

      const adjBar = assetInfo.adjByDate.get(tr.date);
      const rawIdx = rawInfo.idxByDate.get(tr.date);
      if (!adjBar || rawIdx === undefined || rawIdx <= 0) {
        recordSampleFailure(
          tr,
          'RAW_BAR_MISSING',
          `종목(${tr.code}) 거래일(${tr.date}) 또는 직전 거래일의 원주가 봉이 부재합니다.`,
        );
        continue;
      }

      const rawBar = rawInfo.entries[rawIdx]!;
      const prevRawBar = rawInfo.entries[rawIdx - 1]!;
      const barRawOpen = rawBar.open;
      const barAdjustedOpen = adjBar.open;
      const originalPrevRawClose = prevRawBar.close;
      const rawHigh = rawBar.high;
      const rawLow = rawBar.low;
      const hasDailyRawRange =
        Number.isFinite(rawHigh) &&
        Number.isFinite(rawLow) &&
        rawHigh > 0 &&
        rawLow > 0 &&
        rawHigh >= rawLow;

      if (
        !Number.isFinite(barRawOpen) ||
        barRawOpen <= 0 ||
        !Number.isFinite(barAdjustedOpen) ||
        barAdjustedOpen <= 0 ||
        !Number.isFinite(originalPrevRawClose) ||
        originalPrevRawClose <= 0 ||
        !hasDailyRawRange
      ) {
        recordSampleFailure(
          tr,
          'RAW_BAR_MISSING',
          `종목(${tr.code}) 거래일(${tr.date}) 원주가 봉의 시가·전일종가·고저 범위가 비정상입니다.`,
        );
        continue;
      }

      if (!ledgerInspectable || !ledgerVer) {
        continue;
      }

      const derived = derivedByCodeDate.get(`${tr.code}::${tr.date}`);
      if (derived === undefined) {
        continue;
      }
      const derivedFactor = derived.factor;

      // 단일 지점 ex_date 기준가 보정(이중 보정 없이 effectiveBasePrice 1회 산출)
      const basePriceRes = computeExDateBasePrice({
        events: ledgerEvents,
        code: tr.code,
        tradeDate: tr.date,
        asOf: resolvedAsOf,
        prevRawClose: originalPrevRawClose,
        isEtf: assetInfo.isEtf,
        enforceAnnounceLeExDate: true,
      });
      if (!basePriceRes.ok) {
        recordSampleFailure(tr, 'EX_DATE_BASE_UNRESOLVED', basePriceRes.detail);
        continue;
      }

      const effectiveBasePrice = basePriceRes.effectiveBasePrice;
      const basePriceSource = basePriceRes.basePriceSource;
      const auditKey = `${tr.code}::${tr.date}`;
      if (!basePriceAuditMap.has(auditKey) && basePriceAuditMap.size < 128) {
        basePriceAuditMap.set(auditKey, {
          date: tr.date,
          code: tr.code,
          originalPrevRawClose,
          effectiveBasePrice,
          basePriceSource,
          appliedEventIds: basePriceRes.appliedEventIds,
        });
      }

      // ① 봉 시가(barRawOpen) 정합성 검사: 원주가*독립계수 vs 수정주가 시가 · 호가단위 · 기준가 ±30%
      const expectedBarAdjustedOpen = barRawOpen * derivedFactor;
      const barAdjRelErr =
        Math.abs(expectedBarAdjustedOpen - barAdjustedOpen) / Math.max(1, barAdjustedOpen);
      if (!Number.isFinite(barAdjRelErr) || barAdjRelErr > 1e-3) {
        recordSampleFailure(
          tr,
          'FACTOR_MISMATCH',
          `종목(${tr.code}) ${tr.date}: 원주시가(${barRawOpen})×계수(${derivedFactor})=${expectedBarAdjustedOpen.toFixed(4)} vs 수정시가(${barAdjustedOpen}) 불일치.`,
        );
        continue;
      }

      const barOpenTickAligned =
        Math.abs(barRawOpen - roundToKrxTick(barRawOpen, assetInfo.isEtf, 'nearest')) <= 1e-9;
      const barOpenWithinPriceLimit =
        isWithinKrxPriceLimitBand(effectiveBasePrice, barRawOpen) &&
        !isPriceLimitBlocked(effectiveBasePrice, barRawOpen, tr.side);
      if (!barOpenTickAligned || !barOpenWithinPriceLimit) {
        recordSampleFailure(
          tr,
          'PRICE_BOUNDS_OR_TICK_VIOLATION',
          `종목(${tr.code}) ${tr.date}: 원주시가(${barRawOpen})가 호가단위 또는 기준가(${effectiveBasePrice}) ±30% 제한을 위반했습니다.`,
        );
        continue;
      }

      // 비단위 기약분수(ratioNum !== ratioDen) 표본은 이중 시리즈 시뮬레이터 도입 전까지 Fail-Closed 차단
      if (derived.ratioNum !== derived.ratioDen) {
        continue;
      }

      // Stage 1(backtest_data_integrity): 원주가 시가·독립 조정계수·기준가 ±30%·호가단위·B군 매도세 정합 표본 축적
      const barExpectedSellTax =
        tr.side === 'sell' ? calcSellTax(barRawOpen * tr.qty, assetInfo.isEtf) : 0;
      if (
        Number.isFinite(expectedBarAdjustedOpen) &&
        expectedBarAdjustedOpen > 0 &&
        backtestSamples.length < targetSampleCap
      ) {
        backtestSamples.push({
          date: tr.date,
          code: tr.code,
          side: tr.side,
          isEtf: assetInfo.isEtf,
          rawPrice: barRawOpen,
          adjustedPrice: expectedBarAdjustedOpen,
          adjustmentFactor: derivedFactor,
          prevRawClose: effectiveBasePrice,
          originalPrevRawClose,
          effectiveBasePrice,
          basePriceSource,
          appliedExDateEventIds: basePriceRes.appliedEventIds,
          qty: tr.qty,
          reportedSellTax: barExpectedSellTax,
        });
      }

      // ②·③ 브로커 실체결가(fillPrice) 물리 정합성 및 실체결가 기준 매도세(reportedSellTax) 엄격 대조
      const tradeKey = JSON.stringify([tr.date, tr.code, tr.side, tr.qty]);
      const execQueue = verifiedExecQueueByTradeKey.get(tradeKey);
      if (!execQueue || execQueue.length === 0) {
        if (corruptedExecTradeKeys.has(tradeKey)) {
          brokerIntegrityCorrupted = true;
          const detail = `종목(${tr.code}) ${tr.date}: 손상된 브로커 체결 증빙 레코드가 감지되었습니다.`;
          if (corruptedBrokerDetails.length < 16) {
            corruptedBrokerDetails.push(`[${tr.date}/${tr.code}/${tr.side}/qty=${tr.qty}] ${detail}`);
          }
          recordSampleFailure(tr, 'BROKER_EXECUTION_MISSING', detail, true);
        }
        continue;
      }

      let sawPriceOrTickViolation = false;
      const matchIdx = execQueue.findIndex((exec) => {
        const fillPrice = exec.filledPrice;
        if (!Number.isFinite(fillPrice) || fillPrice <= 0) {
          return false;
        }
        const taxValid =
          Number.isSafeInteger(exec.reportedSellTax) &&
          exec.reportedSellTax >= 0 &&
          (tr.side === 'buy' || assetInfo.isEtf
            ? exec.reportedSellTax === 0
            : exec.reportedSellTax === calcSellTax(fillPrice * tr.qty, false));

        const fillTickAligned =
          Math.abs(fillPrice - roundToKrxTick(fillPrice, assetInfo.isEtf, 'nearest')) <= 1e-9;
        const fillWithinDailyRange = rawLow <= fillPrice && fillPrice <= rawHigh;
        const fillWithinPriceLimit =
          isWithinKrxPriceLimitBand(effectiveBasePrice, fillPrice) &&
          !isPriceLimitBlocked(effectiveBasePrice, fillPrice, tr.side);

        if (!fillTickAligned || !fillWithinDailyRange || !fillWithinPriceLimit) {
          if (taxValid) {
            sawPriceOrTickViolation = true;
          }
          return false;
        }

        return taxValid;
      });

      if (matchIdx < 0) {
        brokerIntegrityCorrupted = true;
        const detail = sawPriceOrTickViolation
          ? `종목(${tr.code}) ${tr.date}: 브로커 실체결가가 일중 고저·호가단위 또는 기준가(${effectiveBasePrice}) ±30% 제한을 위반했습니다.`
          : `종목(${tr.code}) ${tr.date}: 브로커 체결 레코드가 부재하거나 매도세 정합성을 위반했습니다.`;
        if (corruptedBrokerDetails.length < 16) {
          corruptedBrokerDetails.push(`[${tr.date}/${tr.code}/${tr.side}/qty=${tr.qty}] ${detail}`);
        }
        recordSampleFailure(
          tr,
          sawPriceOrTickViolation ? 'PRICE_BOUNDS_OR_TICK_VIOLATION' : 'BROKER_EXECUTION_MISSING',
          detail,
          true,
        );
        continue;
      }

      const [matchedExec] = execQueue.splice(matchIdx, 1);
      const fillPrice = matchedExec!.filledPrice;
      const reportedSellTax = matchedExec!.reportedSellTax;

      // 시세 비율(barAdjustedOpen / barRawOpen) 동어반복 없이 독립 조정계수로 직접 산출
      const adjustedFillPrice = fillPrice * derivedFactor;
      if (!Number.isFinite(adjustedFillPrice) || adjustedFillPrice <= 0) {
        recordSampleFailure(
          tr,
          'FACTOR_MISMATCH',
          `종목(${tr.code}) ${tr.date}: 실체결가(${fillPrice})×독립계수(${derivedFactor}) 산출값(${String(adjustedFillPrice)})이 비유한·비양수입니다.`,
        );
        continue;
      }

      if (samples.length < targetSampleCap) {
        samples.push({
          date: tr.date,
          code: tr.code,
          side: tr.side,
          isEtf: assetInfo.isEtf,
          rawPrice: fillPrice,
          adjustedPrice: adjustedFillPrice,
          adjustmentFactor: derivedFactor,
          prevRawClose: effectiveBasePrice,
          originalPrevRawClose,
          effectiveBasePrice,
          basePriceSource,
          appliedExDateEventIds: basePriceRes.appliedEventIds,
          qty: tr.qty,
          reportedSellTax,
        });
      }
    }

    // Stage 1(backtest_data_integrity) 독립 판정: raw+adjusted 이중 시세 · 검증된 기업행위 원장 · B군 마찰
    let backtestEvidence: EnrichedRawExecutionEvidence | null = null;
    let backtestDataIntegrity: BacktestDataIntegrityVerification;
    if (
      stage1ReasonSet.size === 0 &&
      !brokerIntegrityCorrupted &&
      ledgerVer !== null &&
      backtestSamples.length >= requiredSamples &&
      backtestSamples.length > 0
    ) {
      const candidateBacktestEvidence: EnrichedRawExecutionEvidence = {
        samples: backtestSamples,
        sourceId: BACKTEST_DATA_INTEGRITY_SOURCE_ID,
        ledgerVersion: ledgerVer.version,
        eventsSha256: ledgerVer.eventsSha256,
        ruleVersion: ledgerVer.ruleVersion,
        asOf: resolvedAsOf,
        basePriceAdjustments: [...basePriceAuditMap.values()],
      };
      const btVerification = verifyRawExecutionEvidence(candidateBacktestEvidence, {
        evalTradeCount: evalTrades.length,
        evalTrades,
      });
      if (btVerification.passed) {
        backtestEvidence = candidateBacktestEvidence;
        backtestDataIntegrity = {
          passed: true,
          dualPriceIntegrityPassed: true,
          corporateActionVerified: true,
          frictionAndShadowLedgerVerified: true,
          checkedSamples: btVerification.checkedSamples,
          requiredSamples: btVerification.requiredSamples,
          matchedEvalTradeCount: btVerification.matchedEvalTradeCount,
          failures: [],
        };
      } else {
        backtestDataIntegrity = buildFailedStage1Integrity(
          btVerification.matchedEvalTradeCount,
          btVerification.failures,
        );
      }
    } else {
      backtestDataIntegrity = buildFailedStage1Integrity(
        backtestSamples.length,
        brokerIntegrityCorrupted
          ? [
              '후보 귀속·대조 대상 브로커 실체결·매도세 증빙 손상이 감지되어 Stage 1을 Fail-Closed 거부했습니다.',
              ...corruptedBrokerDetails,
            ]
          : [],
      );
    }

    // Stage 2(forward_execution_verification) 독립 판정:
    // 오직 해당 후보에 귀속된(evalTrades 1:1 대조 또는 strategy/genome/candidate/run ID + 대상 종목 일치)
    // KIS VTS broker_executions >= 10건 또는 후보 귀속 alpha-forward-paper >= 10일만 인정한다.
    const brokerVerifiedCount = samples.length + attributedForwardOnlyVtsCount;
    const forwardExecutionVerification = buildForwardVerification({
      brokerMatchedCount: brokerVerifiedCount,
      brokerCorrupted: brokerIntegrityCorrupted,
      extraFailure:
        brokerIntegrityCorrupted && corruptedBrokerDetails.length > 0
          ? `손상된 후보 귀속 브로커 체결: ${corruptedBrokerDetails.join('; ')}`
          : null,
    });

    if (reasonSet.size > 0) {
      return buildFailedBasis(samples.length, {
        backtestEvidence,
        backtestDataIntegrity,
        forwardExecutionVerification,
      });
    }

    if (samples.length < requiredSamples || samples.length === 0) {
      reasonSet.add('BROKER_EXECUTION_MISSING');
      return buildFailedBasis(samples.length, {
        backtestEvidence,
        backtestDataIntegrity,
        forwardExecutionVerification,
      });
    }

    const candidateEvidence: EnrichedRawExecutionEvidence = {
      samples,
      sourceId: BROKER_EXECUTION_SOURCE_ID,
      ledgerVersion: ledgerVer!.version,
      eventsSha256: ledgerVer!.eventsSha256,
      ruleVersion: ledgerVer!.ruleVersion,
      asOf: resolvedAsOf,
      basePriceAdjustments: [...basePriceAuditMap.values()],
    };

    const verification = verifyRawExecutionEvidence(candidateEvidence, {
      evalTradeCount: evalTrades.length,
      evalTrades,
    });
    if (!verification.passed) {
      reasonSet.add('BROKER_EXECUTION_MISSING');
      return buildFailedBasis(samples.length, {
        backtestEvidence,
        backtestDataIntegrity,
        forwardExecutionVerification,
      });
    }

    return {
      evidence: candidateEvidence,
      backtestEvidence: backtestEvidence ?? candidateEvidence,
      backtestDataIntegrity,
      forwardExecutionVerification,
      corporateActionLedger,
      rawExecutionDiagnostics: {
        status: 'VERIFIED_OK',
        reasonCodes: ['VERIFIED_OK'],
        passed: true,
        asOf: resolvedAsOf,
        ledgerVersion: corporateActionLedger.ledgerVersion,
        eventsSha256: corporateActionLedger.eventsSha256,
        ruleVersion: corporateActionLedger.ruleVersion,
        evalTradeCount: evalTrades.length,
        requiredSamples,
        checkedSamples: samples.length,
        basePriceAdjustments: [...basePriceAuditMap.values()],
        sampleFailures: [],
        message: DIAGNOSTIC_SUMMARY_MESSAGES.VERIFIED_OK,
      },
    };
  } finally {
    db.close();
  }
}

/**
 * 호환 래퍼: `deriveServerRawExecutionBasis`를 호출하여 통과 시에만 `RawExecutionEvidence`를 반환하고,
 * 원장 부재·커버리지 미달·단위 혼용(`factor !== 1`)·기준가 미해결·원주가/브로커 체결 부재 시 `null`을 반환한다.
 */
export function deriveServerRawExecutionEvidence(
  workspaceDbPath: string,
  universe: UniverseSeries,
  evalTrades: readonly ExecutionTradeRef[],
  options: DeriveRawExecutionOptions = {},
): RawExecutionEvidence | null {
  return deriveServerRawExecutionBasis(workspaceDbPath, universe, evalTrades, options).evidence;
}

/**
 * 허용된 데이터셋 ID에 해당하는 데이터셋 번들을 로드한다.
 */
export function loadResearchDatasetById(
  datasetId: ResearchDatasetId,
  workspaceDbPath: string,
  options: { bypassCache?: boolean } = {},
): LoadedResearchDataset {
  if (datasetId === 'synthetic-regime-benchmark') {
    const synth = loadSyntheticBenchmarkDataset();
    return {
      summary: structuredClone(synth.summary),
      universe: synth.universe,
    };
  }
  if (datasetId === 'observed-daily-local') {
    return loadObservedDailyDataset(workspaceDbPath, options);
  }
  throw new ResearchHttpError(400, 'INVALID_DATASET_ID', '지원하지 않는 데이터셋 ID입니다.');
}

/**
 * 전체 허용 데이터셋 요약 목록을 반환한다.
 */
export function listResearchDatasetSummaries(workspaceDbPath: string): ResearchDatasetSummary[] {
  return [
    structuredClone(loadSyntheticBenchmarkDataset().summary),
    loadObservedDailyDataset(workspaceDbPath).summary,
  ];
}
