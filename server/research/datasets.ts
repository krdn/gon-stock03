/**
 * 연구 데이터셋 로더 및 읽기 전용 요약 모듈.
 * - 허용 데이터셋 ID 화이트리스트('synthetic-regime-benchmark' | 'observed-daily-local')만 처리한다.
 * - 'observed-daily-local'은 운영 workspace.sqlite를 오직 `new DatabaseSync(path, { readOnly: true })`로만 열어
 *   일봉을 조회하며, 파일이나 테이블이 부재할 때 절대 파일을 생성·수정하지 않고 빈 요약을 반환한다.
 */
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTrainBenchmarkUniverse } from '../../shared/quant/benchmark-data.ts';
import {
  MIN_RAW_EXECUTION_SAMPLES,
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

/** 연구 최소 요구 거래일 및 승격 최소 요구 거래일. */
export const MIN_RESEARCH_TRADING_DAYS = 252;
export const MIN_PROMOTION_TRADING_DAYS = 756;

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

export interface ObservedDbStatSnapshot {
  mtimeMs: number;
  size: number;
  walMtimeMs: number;
  walSize: number;
  stateKey: string;
}

interface RawMasterInstrumentRow {
  code: string;
  name?: string;
  kind?: 'stock' | 'etf';
  sector?: string;
}

let cachedSyntheticBenchmark: LoadedResearchDataset | null = null;

const MAX_OBSERVED_CACHE_ENTRIES = 16;

interface CachedObservedDatasetEntry {
  stateKey: string;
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

function captureObservedDbStatSnapshot(absDbPath: string): ObservedDbStatSnapshot | null {
  const dbStat = lstatSync(absDbPath, { throwIfNoEntry: false });
  if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) {
    return null;
  }
  const walStat = lstatSync(`${absDbPath}-wal`, { throwIfNoEntry: false });
  if (walStat && (walStat.isSymbolicLink() || !walStat.isFile())) {
    return null;
  }
  const walMtimeMs = walStat ? walStat.mtimeMs : -1;
  const walSize = walStat ? walStat.size : -1;
  const stateKey = JSON.stringify([
    absDbPath,
    dbStat.mtimeMs,
    dbStat.size,
    walMtimeMs,
    walSize,
  ]);
  return {
    mtimeMs: dbStat.mtimeMs,
    size: dbStat.size,
    walMtimeMs,
    walSize,
    stateKey,
  };
}

function isSameObservedStatSnapshot(
  beforeStat: ObservedDbStatSnapshot,
  afterStat: ObservedDbStatSnapshot | null,
): boolean {
  return (
    afterStat !== null &&
    beforeStat.mtimeMs === afterStat.mtimeMs &&
    beforeStat.size === afterStat.size &&
    beforeStat.walMtimeMs === afterStat.walMtimeMs &&
    beforeStat.walSize === afterStat.walSize
  );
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
 * - 읽기 직전 `beforeStat(mtimeMs, size, walMtimeMs, walSize)`과 읽기 직후 `afterStat`을 대조하여
 *   읽기 도중 외부 커밋이 발생한 경우 stale 데이터를 새 WAL 키로 캐싱하지 않고 캐시 저장을 생략한다.
 * - 파일이 없거나 `:memory:`이거나 테이블/데이터가 없으면 파일을 일절 생성하지 않고 정상 빈 요약을 반환한다.
 */
export function loadObservedDailyDataset(
  workspaceDbPath: string,
  options: { bypassCache?: boolean; onBeforeAfterStatForTest?: () => void } = {},
): LoadedResearchDataset {
  if (
    typeof workspaceDbPath !== 'string' ||
    workspaceDbPath.trim().length === 0 ||
    workspaceDbPath.trim() === ':memory:'
  ) {
    return buildEmptyObservedDataset();
  }

  const absDbPath = path.resolve(workspaceDbPath.trim());
  const lookupStat = captureObservedDbStatSnapshot(absDbPath);
  if (lookupStat === null) {
    observedDatasetCache.delete(absDbPath);
    return buildEmptyObservedDataset();
  }

  if (!options.bypassCache) {
    const cached = observedDatasetCache.get(absDbPath);
    if (cached && cached.stateKey === lookupStat.stateKey) {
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
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(absDbPath, { readOnly: true });
  } catch {
    observedDatasetCache.delete(absDbPath);
    return buildEmptyObservedDataset();
  }

  let beforeStat: ObservedDbStatSnapshot | null = null;

  const maybeCacheAfterRead = (loaded: LoadedResearchDataset): void => {
    options.onBeforeAfterStatForTest?.();
    const afterStat = captureObservedDbStatSnapshot(absDbPath);
    if (beforeStat === null || !isSameObservedStatSnapshot(beforeStat, afterStat)) {
      observedCacheRaceSkips += 1;
      observedDatasetCache.delete(absDbPath);
      return;
    }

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
    observedDatasetCache.set(absDbPath, { stateKey: beforeStat.stateKey, dataset: loaded });
  };

  let parsedDataset: LoadedResearchDataset | null = null;
  let inReadTx = false;
  try {
    db.exec('BEGIN DEFERRED');
    inReadTx = true;
    // 읽기 트랜잭션 스냅샷(WAL read-mark) 획득 직후 · 실제 테이블 조회 직전 스냅샷 측정
    db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    beforeStat = captureObservedDbStatSnapshot(absDbPath);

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
      parsedDataset = buildEmptyObservedDataset();
      return parsedDataset;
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
      parsedDataset = buildEmptyObservedDataset();
      return parsedDataset;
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
    const sufficiencyStatus: ResearchDatasetSummary['sufficiencyStatus'] =
      tradingDays >= MIN_PROMOTION_TRADING_DAYS
        ? 'SUFFICIENT_FOR_PROMOTION'
        : tradingDays >= MIN_RESEARCH_TRADING_DAYS
          ? 'INSUFFICIENT_FOR_PROMOTION'
          : 'INSUFFICIENT_DATA';

    parsedDataset = {
      summary: {
        id: 'observed-daily-local',
        label: '로컬 관측 일봉 데이터셋 (읽기 전용)',
        datasetKind,
        available: true,
        promotable:
          datasetKind === 'observed_daily_adjusted' && tradingDays >= MIN_PROMOTION_TRADING_DAYS,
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
    return {
      summary: structuredClone(parsedDataset.summary),
      universe: parsedDataset.universe,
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
    if (parsedDataset !== null) {
      maybeCacheAfterRead(parsedDataset);
    }
  }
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

/**
 * 수정주가(`observed_daily_adjusted`) 유니버스와 서버가 시뮬레이션한 `evalTrades`를 기준으로,
 * 운영 `workspace.sqlite`에 실제 독립 원천(`observed_daily_raw` 저장 원가격 + 독립 조정계수 원천 +
 * 별도 브로커 체결 원장의 명시적 세금 기록)이 모두 존재할 때만 원천 대조 증거를 생성한다.
 * - 가격 비율(`adjustedPrice / rawPrice`)이나 검증기 자체 세금식으로 값을 합성하는 순환 생성을 일절 금지하며,
 *   독립 원가격·조정계수·브로커 세금 원천이 하나라도 없으면 `null`(Fail-Closed `MISSING_RAW_EXECUTION_BASIS`)을 반환한다.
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
  if (walSt?.isSymbolicLink()) {
    return null;
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(absDbPath, { readOnly: true });
  } catch {
    return null;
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

    // 별도 브로커 체결·세금 원장 멀티셋 조회(합성 계산 금지, 기록된 세금 숫자 필드만 인정)
    const brokerTaxQueueByTradeKey = new Map<string, number[]>();
    const appendBrokerTaxRecord = (
      date: unknown,
      code: unknown,
      side: unknown,
      qty: unknown,
      recordedTax: unknown,
    ) => {
      if (
        typeof date !== 'string' ||
        !/^\d{8}$/.test(date) ||
        typeof code !== 'string' ||
        code.trim().length === 0 ||
        (side !== 'buy' && side !== 'sell') ||
        typeof qty !== 'number' ||
        !Number.isSafeInteger(qty) ||
        qty <= 0 ||
        typeof recordedTax !== 'number' ||
        !Number.isFinite(recordedTax) ||
        recordedTax < 0
      ) {
        return;
      }
      const key = JSON.stringify([date, code.trim().toUpperCase(), side, qty]);
      const bucket = brokerTaxQueueByTradeKey.get(key);
      if (bucket) {
        bucket.push(recordedTax);
      } else {
        brokerTaxQueueByTradeKey.set(key, [recordedTax]);
      }
    };

    if (tableNames.has('broker_executions')) {
      const bCols = db
        .prepare('PRAGMA table_info(broker_executions)')
        .all() as Array<{ name: unknown }>;
      const bColSet = new Set(bCols.map((c) => String(c.name)));
      if (
        bColSet.has('date') &&
        bColSet.has('code') &&
        bColSet.has('side') &&
        bColSet.has('qty') &&
        bColSet.has('reported_sell_tax')
      ) {
        const bRows = db
          .prepare(
            'SELECT date, code, side, qty, reported_sell_tax FROM broker_executions ORDER BY rowid ASC',
          )
          .all() as Array<{
          date: unknown;
          code: unknown;
          side: unknown;
          qty: unknown;
          reported_sell_tax: unknown;
        }>;
        for (const r of bRows) {
          appendBrokerTaxRecord(r.date, r.code, r.side, r.qty, r.reported_sell_tax);
        }
      }
    }

    if (tableNames.has('paper_orders')) {
      const pRows = db
        .prepare('SELECT body FROM paper_orders ORDER BY rowid ASC')
        .all() as Array<{ body: unknown }>;
      for (const r of pRows) {
        try {
          const parsed = JSON.parse(String(r.body)) as Record<string, unknown>;
          if (!parsed || parsed.status !== 'filled') continue;
          const recordedTax =
            parsed.reportedSellTax ?? parsed.sellTax ?? parsed.tax;
          const filledQty =
            typeof parsed.filled === 'number' && parsed.filled > 0
              ? parsed.filled
              : parsed.qty;
          appendBrokerTaxRecord(
            parsed.tradeDate,
            parsed.code,
            parsed.side,
            filledQty,
            recordedTax,
          );
        } catch {
          // 손상 행 무시
        }
      }
    }

    if (brokerTaxQueueByTradeKey.size === 0) {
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
      if (samples.length >= targetSampleCap) break;
      const assetInfo = assetMap.get(tr.code);
      const rawInfo = rawLookup.get(tr.code);
      if (!assetInfo || !rawInfo) continue;

      const adjBar = assetInfo.adjByDate.get(tr.date);
      const rawIdx = rawInfo.idxByDate.get(tr.date);
      if (!adjBar || rawIdx === undefined || rawIdx <= 0) continue;

      const rawEntry = rawInfo.entries[rawIdx]!;
      const prevRawEntry = rawInfo.entries[rawIdx - 1]!;
      const rawPrice = rawEntry.bar.open;
      const adjustedPrice = adjBar.open;
      const prevRawClose = prevRawEntry.bar.close;
      if (rawPrice <= 0 || adjustedPrice <= 0 || prevRawClose <= 0) continue;

      // 독립 원천의 조정계수만 허용(비율 나눗셈 합성 금지)
      const independentAdjustmentFactor =
        independentFactorByCodeDate.get(`${tr.code}::${tr.date}`) ??
        rawEntry.explicitAdjustmentFactor;
      if (
        typeof independentAdjustmentFactor !== 'number' ||
        !Number.isFinite(independentAdjustmentFactor) ||
        independentAdjustmentFactor <= 0
      ) {
        continue;
      }

      // 별도 브로커 원장에 기록된 독립 세금 값만 소비(calcSellTax 합성 금지)
      const tradeKey = JSON.stringify([tr.date, tr.code, tr.side, tr.qty]);
      const taxQueue = brokerTaxQueueByTradeKey.get(tradeKey);
      if (!taxQueue || taxQueue.length === 0) {
        continue;
      }
      const reportedSellTax = taxQueue.shift()!;

      samples.push({
        date: tr.date,
        code: tr.code,
        side: tr.side,
        isEtf: assetInfo.isEtf,
        rawPrice,
        adjustedPrice,
        adjustmentFactor: independentAdjustmentFactor,
        prevRawClose,
        qty: tr.qty,
        reportedSellTax,
      });
    }

    return samples.length >= requiredSamples && samples.length > 0
      ? { samples, sourceId: 'independent-raw-and-broker-ledger' }
      : null;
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
