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
  MIN_RAW_EXECUTION_SAMPLES,
  calcSellTax,
  isPriceLimitBlocked,
  isWithinKrxPriceLimitBand,
  roundToKrxTick,
  verifyRawExecutionEvidence,
} from '../../shared/quant/friction.ts';
import { computeUniverseDatasetSha } from '../../shared/quant/guardrail-induction.ts';
import type {
  AssetSeries,
  Bar,
  DatasetKind,
  ExecutionTradeRef,
  RawExecutionEvidence,
  RawExecutionCheckSample,
  UniverseSeries,
} from '../../shared/quant/types.ts';
import {
  ALLOWED_RESEARCH_DATASET_IDS,
  ResearchHttpError,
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
  adjustmentFactor?: number;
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
          parsedBars.sort((a, b) => a.date.localeCompare(b.date));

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
            bucket.bars.sort((a, b) => a.date.localeCompare(b.date));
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
        return diff !== 0 ? diff : a.localeCompare(b);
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
      const sufficiencyStatus: ResearchDatasetSummary['sufficiencyStatus'] =
        tradingDays >= MIN_PROMOTION_TRADING_DAYS
          ? 'SUFFICIENT_FOR_PROMOTION'
          : tradingDays >= MIN_RESEARCH_TRADING_DAYS
            ? 'INSUFFICIENT_FOR_PROMOTION'
            : 'INSUFFICIENT_DATA';

      return {
        summary: {
          id: 'observed-daily-local',
          label: '로컬 관측 일봉 데이터셋 (읽기 전용)',
          datasetKind,
          available: true,
          promotable:
            datasetKind === 'observed_daily_adjusted' &&
            tradingDays >= MIN_PROMOTION_TRADING_DAYS &&
            allRunsQualityPassed &&
            assets.length >= MIN_PROMOTION_ASSET_COUNT,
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

interface StoredRawBarWithFactor {
  bar: Bar;
  explicitAdjustmentFactor: number | null;
}

function parseValidRawBarWithFactor(
  rawBody: string,
  seenDates: Set<string>,
): StoredRawBarWithFactor | null {
  try {
    const parsed = JSON.parse(rawBody) as RawStoredBarRow;
    const valid = parseValidBar(rawBody, seenDates);
    if (!valid) return null;
    const explicitAdjustmentFactor =
      typeof parsed.adjustmentFactor === 'number' &&
      Number.isFinite(parsed.adjustmentFactor) &&
      parsed.adjustmentFactor > 0
        ? parsed.adjustmentFactor
        : null;
    return { bar: valid, explicitAdjustmentFactor };
  } catch {
    return null;
  }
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
/**
 * 수정주가(`observed_daily_adjusted`) 유니버스와 서버가 시뮬레이션한 `evalTrades`를 기준으로,
 * 운영 `workspace.sqlite`에 실제 독립 원천(`observed_daily_raw` 저장 원가격 + 독립 조정계수 원천 +
 * 실제 브로커 체결 증빙 필드가 완비된 원장의 세금 기록)이 모두 존재할 때만 원천 대조 증거를 생성한다.
 * - 브로커 체결 증빙(체결 완료 상태 + 브로커 주문번호/체결번호 + 실체결가·실체결수량·실체결일시) 없이
 *   `paper_orders`의 `tax` 값만으로는 절대 증거를 생성하지 않는다.
 * - ① 봉 시가(`rawOpen`) 호가단위·전일종가 ±30% 가격제한·독립 조정계수 정합성,
 *   ② 브로커 실체결가(`fillPrice`) 호가단위·전일종가 ±30% 가격제한·당일 원가격 고저(`[rawLow, rawHigh]`) 범위,
 *   ③ 실체결가 기준 매도세(`calcSellTax(fillPrice * qty, isEtf)`, 매수·ETF는 `0`원) 엄격 일치를 모두 통과해야 하며
 *   어느 하나라도 위반하면 즉시 거부(`null` / `MISSING_RAW_EXECUTION_BASIS` Fail-Closed)한다.
 * - 가격 비율(`adjustedPrice / rawPrice`)이나 검증기 자체 세금식으로 값을 합성하는 순환 생성을 일절 금지하며,
 *   독립 원가격·조정계수·브로커 실체결 원천이 하나라도 없으면 `null`(Fail-Closed `MISSING_RAW_EXECUTION_BASIS`)을 반환한다.
 */
export function deriveServerRawExecutionEvidence(
  workspaceDbPath: string,
  universe: UniverseSeries,
  evalTrades: readonly ExecutionTradeRef[],
): RawExecutionEvidence | null {
  if (
    universe.datasetKind !== 'observed_daily_adjusted' ||
    evalTrades.length === 0 ||
    typeof workspaceDbPath !== 'string' ||
    workspaceDbPath.trim().length === 0 ||
    workspaceDbPath.trim() === ':memory:'
  ) {
    return null;
  }

  const absDbPath = path.resolve(workspaceDbPath.trim());
  const st = lstatSync(absDbPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  const walSt = lstatSync(`${absDbPath}-wal`, { throwIfNoEntry: false });
  const shmSt = lstatSync(`${absDbPath}-shm`, { throwIfNoEntry: false });
  const journalSt = lstatSync(`${absDbPath}-journal`, { throwIfNoEntry: false });
  if (
    (walSt && (walSt.isSymbolicLink() || !walSt.isFile())) ||
    (shmSt && (shmSt.isSymbolicLink() || !shmSt.isFile())) ||
    (journalSt && (journalSt.isSymbolicLink() || !journalSt.isFile()))
  ) {
    return null;
  }

  const sidecarFree = !walSt && !shmSt && !journalSt;
  let db: DatabaseSync;
  try {
    const openTarget = sidecarFree
      ? `${pathToFileURL(absDbPath).href}?immutable=1`
      : absDbPath;
    db = new DatabaseSync(openTarget, { readOnly: true });
  } catch {
    if (!sidecarFree) {
      return null;
    }
    try {
      db = new DatabaseSync(absDbPath, { readOnly: true });
    } catch {
      return null;
    }
  }

  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: unknown }>;
    const tableNames = new Set(tableRows.map((r) => String(r.name)));

    if (!tableNames.has('daily_runs') || !tableNames.has('daily_bars')) {
      return null;
    }

    const rawBarsByCode = new Map<
      string,
      { entries: StoredRawBarWithFactor[]; qualityRank: number; to: string }
    >();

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
      const parsedEntries: StoredRawBarWithFactor[] = [];
      for (const br of rawBars) {
        const validEntry = parseValidRawBarWithFactor(String(br.body), seenDates);
        if (validEntry) parsedEntries.push(validEntry);
      }
      if (parsedEntries.length === 0) continue;
      parsedEntries.sort((a, b) => a.bar.date.localeCompare(b.bar.date));

      const qualityRank = run.quality?.state === 'passed' ? 2 : 1;
      const toStr = String(
        run.to ?? parsedEntries[parsedEntries.length - 1]?.bar.date ?? '',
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

    if (rawBarsByCode.size === 0) {
      return null;
    }

    // 독립 기업행위 조정계수 테이블 조회(존재 시)
    const independentFactorByCodeDate = new Map<string, number>();
    if (tableNames.has('corporate_action_factors')) {
      const factorCols = db
        .prepare('PRAGMA table_info(corporate_action_factors)')
        .all() as Array<{ name: unknown }>;
      const colSet = new Set(factorCols.map((c) => String(c.name)));
      if (colSet.has('code') && colSet.has('date') && colSet.has('adjustment_factor')) {
        const fRows = db
          .prepare('SELECT code, date, adjustment_factor FROM corporate_action_factors')
          .all() as Array<{ code: unknown; date: unknown; adjustment_factor: unknown }>;
        for (const r of fRows) {
          const factor = Number(r.adjustment_factor);
          if (
            typeof r.code === 'string' &&
            typeof r.date === 'string' &&
            Number.isFinite(factor) &&
            factor > 0
          ) {
            independentFactorByCodeDate.set(`${r.code.toUpperCase()}::${r.date}`, factor);
          }
        }
      }
    }

    // 실제 브로커 체결 확인 필드가 모두 존재하는 독립 체결 레코드 멀티셋 조회(합성 계산 및 tax 단독 수용 금지)
    const verifiedExecQueueByTradeKey = new Map<string, VerifiedBrokerExecutionRecord[]>();
    const corruptedExecTradeKeys = new Set<string>();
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
      for (const r of bRows) {
        appendVerifiedExecutionRecord(r);
      }
    }

    if (tableNames.has('paper_orders')) {
      const pRows = db
        .prepare('SELECT * FROM paper_orders ORDER BY rowid ASC')
        .all() as Array<Record<string, unknown>>;
      for (const r of pRows) {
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
    }

    if (verifiedExecQueueByTradeKey.size === 0) {
      return null;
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
      { entries: StoredRawBarWithFactor[]; idxByDate: Map<string, number> }
    >();
    for (const [code, entry] of rawBarsByCode.entries()) {
      const idxByDate = new Map<string, number>();
      for (let i = 0; i < entry.entries.length; i++) {
        idxByDate.set(entry.entries[i]!.bar.date, i);
      }
      rawLookup.set(code, { entries: entry.entries, idxByDate });
    }

    const requiredSamples = Math.min(MIN_RAW_EXECUTION_SAMPLES, evalTrades.length);
    const targetSampleCap = Math.max(requiredSamples, Math.min(32, evalTrades.length));
    const samples: RawExecutionCheckSample[] = [];

    for (const tr of evalTrades) {
      const assetInfo = assetMap.get(tr.code);
      const rawInfo = rawLookup.get(tr.code);
      if (!assetInfo || !rawInfo) return null;

      const adjBar = assetInfo.adjByDate.get(tr.date);
      const rawIdx = rawInfo.idxByDate.get(tr.date);
      if (!adjBar || rawIdx === undefined || rawIdx <= 0) return null;

      const rawEntry = rawInfo.entries[rawIdx]!;
      const prevRawEntry = rawInfo.entries[rawIdx - 1]!;
      const barRawOpen = rawEntry.bar.open;
      const barAdjustedOpen = adjBar.open;
      const prevRawClose = prevRawEntry.bar.close;
      if (
        !Number.isFinite(barRawOpen) ||
        barRawOpen <= 0 ||
        !Number.isFinite(barAdjustedOpen) ||
        barAdjustedOpen <= 0 ||
        !Number.isFinite(prevRawClose) ||
        prevRawClose <= 0
      ) {
        return null;
      }

      // 독립 원천의 조정계수만 허용(비율 나눗셈 합성 금지)
      const independentAdjustmentFactor =
        independentFactorByCodeDate.get(`${tr.code}::${tr.date}`) ??
        rawEntry.explicitAdjustmentFactor;
      if (
        typeof independentAdjustmentFactor !== 'number' ||
        !Number.isFinite(independentAdjustmentFactor) ||
        independentAdjustmentFactor <= 0
      ) {
        return null;
      }

      // ① 봉 시가(barRawOpen) 검증: KRX 호가단위 · 전일종가 ±30% 가격제한 · 실제 봉 수정시가(barAdjustedOpen) 정합성
      const barOpenTickAligned =
        Math.abs(barRawOpen - roundToKrxTick(barRawOpen, assetInfo.isEtf, 'nearest')) <= 1e-9;
      const barOpenWithinPriceLimit =
        isWithinKrxPriceLimitBand(prevRawClose, barRawOpen) &&
        !isPriceLimitBlocked(prevRawClose, barRawOpen, tr.side);
      const expectedBarAdjustedOpen = barRawOpen * independentAdjustmentFactor;
      const barAdjRelErr =
        Math.abs(expectedBarAdjustedOpen - barAdjustedOpen) / Math.max(1, barAdjustedOpen);
      if (
        !barOpenTickAligned ||
        !barOpenWithinPriceLimit ||
        !Number.isFinite(barAdjRelErr) ||
        barAdjRelErr > 1e-3
      ) {
        return null;
      }

      // ②·③ 브로커 실체결가(fillPrice) 물리 정합성 및 실체결가 기준 매도세(reportedSellTax) 엄격 대조
      const tradeKey = JSON.stringify([tr.date, tr.code, tr.side, tr.qty]);
      const execQueue = verifiedExecQueueByTradeKey.get(tradeKey);
      if (!execQueue || execQueue.length === 0) {
        if (corruptedExecTradeKeys.has(tradeKey)) {
          return null;
        }
        continue;
      }
      const rawHigh = rawEntry.bar.high;
      const rawLow = rawEntry.bar.low;
      const hasDailyRawRange =
        Number.isFinite(rawHigh) &&
        Number.isFinite(rawLow) &&
        rawHigh > 0 &&
        rawLow > 0 &&
        rawHigh >= rawLow;

      const matchIdx = execQueue.findIndex((exec) => {
        const fillPrice = exec.filledPrice;
        if (!Number.isFinite(fillPrice) || fillPrice <= 0) {
          return false;
        }
        const fillTickAligned =
          Math.abs(fillPrice - roundToKrxTick(fillPrice, assetInfo.isEtf, 'nearest')) <= 1e-9;
        const fillWithinDailyRange =
          hasDailyRawRange && rawLow <= fillPrice && fillPrice <= rawHigh;
        const fillWithinPriceLimit =
          isWithinKrxPriceLimitBand(prevRawClose, fillPrice) &&
          !isPriceLimitBlocked(prevRawClose, fillPrice, tr.side);
        if (!fillTickAligned || !fillWithinDailyRange || !fillWithinPriceLimit) {
          return false;
        }

        if (!Number.isSafeInteger(exec.reportedSellTax) || exec.reportedSellTax < 0) {
          return false;
        }
        if (tr.side === 'buy' || assetInfo.isEtf) {
          return exec.reportedSellTax === 0;
        }
        // friction.ts(verifyRawExecutionEvidence:441)의 원 미만 절사 매도세 정합 계약과 100% 결속
        const expectedFillTax = calcSellTax(fillPrice * tr.qty, false);
        return exec.reportedSellTax === expectedFillTax;
      });
      if (matchIdx < 0) {
        return null;
      }
      const [matchedExec] = execQueue.splice(matchIdx, 1);
      const fillPrice = matchedExec!.filledPrice;
      const reportedSellTax = matchedExec!.reportedSellTax;

      // ①단계에서 실제 봉 barAdjustedOpen ↔ barRawOpen * independentAdjustmentFactor 정합성을 선검증 완료했으므로,
      // 관측 봉 시가 비율(barAdjustedOpen / barRawOpen)로 실체결가 대응 수정주가를 사상한다(독립 조정계수 비합성).
      const adjustedFillPrice = (barAdjustedOpen * fillPrice) / barRawOpen;
      const fillAdjRelErr =
        Math.abs(fillPrice * independentAdjustmentFactor - adjustedFillPrice) /
        Math.max(1, adjustedFillPrice);
      if (
        !Number.isFinite(adjustedFillPrice) ||
        adjustedFillPrice <= 0 ||
        !Number.isFinite(fillAdjRelErr) ||
        fillAdjRelErr > 1e-3
      ) {
        return null;
      }

      if (samples.length < targetSampleCap) {
        samples.push({
          date: tr.date,
          code: tr.code,
          side: tr.side,
          isEtf: assetInfo.isEtf,
          rawPrice: fillPrice,
          adjustedPrice: adjustedFillPrice,
          adjustmentFactor: independentAdjustmentFactor,
          prevRawClose,
          qty: tr.qty,
          reportedSellTax,
        });
      }
    }

    if (samples.length < requiredSamples || samples.length === 0) {
      return null;
    }
    const candidateEvidence: RawExecutionEvidence = {
      samples,
      sourceId: 'independent-raw-and-broker-ledger',
    };
    const verification = verifyRawExecutionEvidence(candidateEvidence, {
      evalTradeCount: evalTrades.length,
      evalTrades,
    });
    return verification.passed ? candidateEvidence : null;
  } finally {
    db.close();
  }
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
