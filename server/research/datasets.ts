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
  calcSellTax,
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

/**
 * 관측 일봉 요약 캐시 적중/미적중/파싱 통계를 반환한다.
 */
export function getObservedDatasetCacheStats(): {
  hits: number;
  misses: number;
  parses: number;
  cachedPaths: number;
} {
  return {
    hits: observedCacheHits,
    misses: observedCacheMisses,
    parses: observedCacheParses,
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
}

function buildObservedFileStateKey(
  absDbPath: string,
  dbMtimeMs: number,
  dbSize: number,
): string | null {
  const walStat = lstatSync(`${absDbPath}-wal`, { throwIfNoEntry: false });
  if (walStat?.isSymbolicLink()) {
    return null;
  }
  const walMtimeMs = walStat && walStat.isFile() ? walStat.mtimeMs : -1;
  const walSize = walStat && walStat.isFile() ? walStat.size : -1;
  return JSON.stringify([absDbPath, dbMtimeMs, dbSize, walMtimeMs, walSize]);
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
 * - `(workspaceDbPath, mtimeMs, size, walMtimeMs, walSize)` 키 기반 캐시로 동일 상태 재파싱을 방지한다.
 * - 파일이 없거나 `:memory:`이거나 테이블/데이터가 없으면 파일을 일절 생성하지 않고 정상 빈 요약을 반환한다.
 */
export function loadObservedDailyDataset(
  workspaceDbPath: string,
  options: { bypassCache?: boolean } = {},
): LoadedResearchDataset {
  if (
    typeof workspaceDbPath !== 'string' ||
    workspaceDbPath.trim().length === 0 ||
    workspaceDbPath.trim() === ':memory:'
  ) {
    return buildEmptyObservedDataset();
  }

  const absDbPath = path.resolve(workspaceDbPath.trim());
  const st = lstatSync(absDbPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    observedDatasetCache.delete(absDbPath);
    return buildEmptyObservedDataset();
  }

  const stateKey = buildObservedFileStateKey(absDbPath, st.mtimeMs, st.size);
  if (stateKey === null) {
    observedDatasetCache.delete(absDbPath);
    return buildEmptyObservedDataset();
  }

  if (!options.bypassCache) {
    const cached = observedDatasetCache.get(absDbPath);
    if (cached && cached.stateKey === stateKey) {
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

  const storeInCacheAndClone = (loaded: LoadedResearchDataset): LoadedResearchDataset => {
    const postSt = lstatSync(absDbPath, { throwIfNoEntry: false });
    const settledKey =
      postSt && !postSt.isSymbolicLink() && postSt.isFile()
        ? (buildObservedFileStateKey(absDbPath, postSt.mtimeMs, postSt.size) ?? stateKey)
        : stateKey;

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
    observedDatasetCache.set(absDbPath, { stateKey: settledKey, dataset: loaded });
    return {
      summary: structuredClone(loaded.summary),
      universe: loaded.universe,
    };
  };

  let parsedDataset: LoadedResearchDataset | null = null;
  try {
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
    db.close();
    if (parsedDataset !== null) {
      storeInCacheAndClone(parsedDataset);
    }
  }
}

/**
 * 수정주가(`observed_daily_adjusted`) 유니버스와 서버가 시뮬레이션한 `evalTrades`를 기준으로,
 * 운영 `workspace.sqlite`에 저장된 읽기 전용 원주가(`raw`) 일봉 원장에서만 실행일 대조 증거를 직접 도출한다.
 * 클라이언트 입력은 일절 사용하지 않으며, 원주가 원장이 부재하면 `undefined`를 반환한다.
 */
export function deriveServerRawExecutionEvidence(
  workspaceDbPath: string,
  universe: UniverseSeries,
  evalTrades: readonly ExecutionTradeRef[],
): RawExecutionEvidence | undefined {
  if (
    universe.datasetKind !== 'observed_daily_adjusted' ||
    evalTrades.length === 0 ||
    typeof workspaceDbPath !== 'string' ||
    workspaceDbPath.trim().length === 0 ||
    workspaceDbPath.trim() === ':memory:'
  ) {
    return undefined;
  }

  const absDbPath = path.resolve(workspaceDbPath.trim());
  const st = lstatSync(absDbPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return undefined;
  }
  const walSt = lstatSync(`${absDbPath}-wal`, { throwIfNoEntry: false });
  if (walSt?.isSymbolicLink()) {
    return undefined;
  }

  let db: DatabaseSync;
  try {
    db = new DatabaseSync(absDbPath, { readOnly: true });
  } catch {
    return undefined;
  }

  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: unknown }>;
    const tableNames = new Set(tableRows.map((r) => String(r.name)));

    const rawBarsByCode = new Map<string, { bars: Bar[]; qualityRank: number; to: string }>();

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
        const parsedBars: Bar[] = [];
        for (const br of rawBars) {
          const valid = parseValidBar(String(br.body), seenDates);
          if (valid) parsedBars.push(valid);
        }
        if (parsedBars.length === 0) continue;
        parsedBars.sort((a, b) => a.date.localeCompare(b.date));

        const qualityRank = run.quality?.state === 'passed' ? 2 : 1;
        const toStr = String(run.to ?? parsedBars[parsedBars.length - 1]?.date ?? '');
        const prev = rawBarsByCode.get(run.code);
        if (
          !prev ||
          qualityRank > prev.qualityRank ||
          (qualityRank === prev.qualityRank && parsedBars.length > prev.bars.length) ||
          (qualityRank === prev.qualityRank &&
            parsedBars.length === prev.bars.length &&
            toStr > prev.to)
        ) {
          rawBarsByCode.set(run.code, { bars: parsedBars, qualityRank, to: toStr });
        }
      }
    }

    if (rawBarsByCode.size === 0 && tableNames.has('morning_daily_bars')) {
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
          rawBarsByCode.set(code, {
            bars: bucket.bars,
            qualityRank: 1,
            to: bucket.bars[bucket.bars.length - 1]!.date,
          });
        }
      }
    }

    if (rawBarsByCode.size === 0) {
      return undefined;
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
      { bars: Bar[]; idxByDate: Map<string, number> }
    >();
    for (const [code, entry] of rawBarsByCode.entries()) {
      const idxByDate = new Map<string, number>();
      for (let i = 0; i < entry.bars.length; i++) {
        idxByDate.set(entry.bars[i]!.date, i);
      }
      rawLookup.set(code, { bars: entry.bars, idxByDate });
    }

    const targetSampleCap = Math.max(
      MIN_RAW_EXECUTION_SAMPLES,
      Math.min(32, evalTrades.length),
    );
    const samples: RawExecutionCheckSample[] = [];

    for (const tr of evalTrades) {
      if (samples.length >= targetSampleCap) break;
      const assetInfo = assetMap.get(tr.code);
      const rawInfo = rawLookup.get(tr.code);
      if (!assetInfo || !rawInfo) continue;

      const adjBar = assetInfo.adjByDate.get(tr.date);
      const rawIdx = rawInfo.idxByDate.get(tr.date);
      if (!adjBar || rawIdx === undefined || rawIdx <= 0) continue;

      const rawBar = rawInfo.bars[rawIdx]!;
      const prevRawBar = rawInfo.bars[rawIdx - 1]!;
      const rawPrice = rawBar.open;
      const adjustedPrice = adjBar.open;
      const prevRawClose = prevRawBar.close;
      if (rawPrice <= 0 || adjustedPrice <= 0 || prevRawClose <= 0) continue;

      const adjustmentFactor = adjustedPrice / rawPrice;
      const reportedSellTax =
        tr.side === 'sell' ? calcSellTax(rawPrice * tr.qty, assetInfo.isEtf) : 0;

      samples.push({
        date: tr.date,
        code: tr.code,
        side: tr.side,
        isEtf: assetInfo.isEtf,
        rawPrice,
        adjustedPrice,
        adjustmentFactor,
        prevRawClose,
        qty: tr.qty,
        reportedSellTax,
      });
    }

    return samples.length > 0 ? { samples } : undefined;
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
