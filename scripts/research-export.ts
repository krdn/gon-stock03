#!/usr/bin/env node
/**
 * gon-stock03 연구용 외부 봉인 데이터셋 내보내기 CLI (`scripts/research-export.ts`).
 *
 * Node 24 네이티브 erasable TypeScript 직접 실행(`node --no-warnings scripts/research-export.ts ...`)과
 * `npm run typecheck`를 동시에 만족한다.
 *
 * 핵심 보안·위생 불변식:
 * 1. `--out-dir`이 Git 저장소·워크트리 내부(기존 경로·미생성 하위 경로·심볼릭 링크 우회 포함)이면
 *    즉시 `FORBIDDEN_REPO_OUTPUT_DIR` 오류로 거부한다.
 * 2. 출력 디렉터리는 `0700`, 생성된 데이터·매니페스트 파일은 `0400` 읽기 전용 권한으로 생성하며,
 *    기존 봉인 파일이 있으면 `--force` 명시 없이는 덮어쓰기를 거부(`OUTPUT_ALREADY_EXISTS`)한다.
 * 3. `observed-export` 모드는 `node:sqlite` `DatabaseSync(..., { readOnly: true })` 전용으로
 *    `daily_runs`/`daily_bars`만 읽기 전용 조회하며 원본 원장을 절대 수정하지 않는다.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHoldoutBenchmarkUniverse } from '../shared/quant/benchmark-data.ts';
import { computeUniverseDatasetSha } from '../shared/quant/guardrail-induction.ts';
import type { AssetSeries, Bar, DatasetKind, UniverseSeries } from '../shared/quant/types.ts';

/** 외부 봉인 매니페스트 스키마 버전. */
export const SEALED_MANIFEST_SCHEMA_VERSION = 'research-sealed-manifest/1';

/** 합성 Holdout 기본 시드 및 출력 파일명. */
export const DEFAULT_HOLDOUT_SEED = 'krx-synth-holdout-v1';
export const HOLDOUT_BENCHMARK_FILE = 'holdout-benchmark.json';
export const OBSERVED_BENCHMARK_FILE = 'observed-benchmark.json';
export const SEALED_MANIFEST_FILE = 'manifest.json';

/** PromotionGuard 표본 충분성 기준 상수. */
export const PROMOTION_REQUIRED_TRADING_DAYS = 756;
export const PROMOTION_REQUIRED_TRAIN_DAYS = 630;
export const PROMOTION_REQUIRED_HOLDOUT_DAYS = 126;
export const RESEARCH_MIN_TRADING_DAYS = 252;

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = realpathSync(path.resolve(path.dirname(__filename), '..'));

/** 표준 오류 코드를 포함하는 내보내기 예외. */
export class ResearchExportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ResearchExportError';
    this.code = code;
  }
}

/** 외부 봉인 매니페스트 계약. */
export interface SealedBenchmarkManifest {
  schemaVersion: typeof SEALED_MANIFEST_SCHEMA_VERSION;
  mode: 'synthetic-holdout' | 'observed-export';
  datasetKind: DatasetKind;
  datasetId: string;
  datasetSha: string | null;
  fileName: string;
  sha256: string;
  byteLength: number;
  assetCount: number;
  tradingDays: number;
  firstDate: string | null;
  lastDate: string | null;
  codes: string[];
  benchmarkCode: string | null;
  createdAt: string;
  sampleSufficiency?: ObservedSampleSufficiency;
}

/** PromotionGuard 기준 표본 충분성 진단 요약. */
export interface ObservedSampleSufficiency {
  requiredTradingDays: number;
  requiredTrainDays: number;
  requiredHoldoutDays: number;
  minimumResearchDays: number;
  currentTradingDays: number;
  deficitToPromotion: number;
  status: 'SUFFICIENT_FOR_PROMOTION' | 'INSUFFICIENT_FOR_PROMOTION' | 'INSUFFICIENT_DATA';
  datasetKindPromotable: boolean;
  promotionEligibleBySampleSize: boolean;
}

/** 합성 Holdout 내보내기 반환 요약. */
export interface SyntheticHoldoutExportSummary {
  ok: true;
  mode: 'synthetic-holdout';
  outDir: string;
  dataPath: string;
  manifestPath: string;
  datasetKind: 'synthetic_regime_benchmark';
  datasetSha: string;
  sha256: string;
  assetCount: number;
  tradingDays: number;
  unseenCodes: string[];
}

/** 관측 데이터 내보내기 반환 요약. */
export interface ObservedExportSummary {
  ok: true;
  mode: 'observed-export';
  dbPath: string;
  outDir: string;
  dataPath: string;
  manifestPath: string;
  datasetKind: 'observed_daily_adjusted' | 'observed_daily_raw';
  datasetSha: string | null;
  sha256: string;
  assetCount: number;
  tradingDays: number;
  exportedCodes: string[];
  skippedCodes: string[];
  sampleSufficiency: ObservedSampleSufficiency;
}

interface RawDailyRunRow {
  id: string;
  code: string;
  adjustment: 'adjusted' | 'raw';
  to?: string;
  startedAt?: string;
  coverageComplete?: boolean;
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

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function isSameOrInside(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 아직 생성되지 않은 하위 경로까지 포함해, 존재하는 가장 가까운 조상의 `realpathSync` 기준으로
 * 실제 물리 경로를 해석한다.
 */
export function resolvePathAllowingNonExistent(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;

  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }

  const realBase = existsSync(cursor) ? realpathSync(cursor) : cursor;
  return trailing.length > 0 ? path.join(realBase, ...trailing) : realBase;
}

/**
 * 지정된 경로 및 모든 조상 디렉터리에 `.git` 엔트리(일반 저장소 디렉터리 또는 링크 워크트리 파일)가
 * 존재하는지 탐색한다.
 */
function findNearestGitContainer(startPath: string): string | null {
  let cursor = startPath;
  while (true) {
    const dotGit = path.join(cursor, '.git');
    if (existsSync(dotGit)) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return null;
    }
    cursor = parent;
  }
}

/**
 * 출력 디렉터리가 Git 저장소/워크트리 내부(또는 그 하위 경로·심볼릭 링크 경유)가 아님을 강제 검증한다.
 * 저장소 내부 경로는 즉시 `FORBIDDEN_REPO_OUTPUT_DIR` 오류로 거부한다.
 */
export function assertOutsideGitRepository(rawOutDir: string): string {
  if (typeof rawOutDir !== 'string' || !rawOutDir.trim()) {
    throw new ResearchExportError('INVALID_OUTPUT_DIR', '--out-dir 경로가 비어 있습니다.');
  }

  const absLogical = path.resolve(rawOutDir.trim());
  const absPhysical = resolvePathAllowingNonExistent(absLogical);

  if (isSameOrInside(absPhysical, REPO_ROOT) || isSameOrInside(absLogical, REPO_ROOT)) {
    throw new ResearchExportError(
      'FORBIDDEN_REPO_OUTPUT_DIR',
      `보안 차단: 출력 경로('${rawOutDir}')가 Git 저장소 내부('${REPO_ROOT}')에 위치해 내보낼 수 없습니다.`,
    );
  }

  const gitOwnerPhysical = findNearestGitContainer(absPhysical);
  if (gitOwnerPhysical !== null) {
    throw new ResearchExportError(
      'FORBIDDEN_REPO_OUTPUT_DIR',
      `보안 차단: 출력 경로('${absPhysical}')가 Git 저장소/워크트리('${gitOwnerPhysical}') 하위에 있어 내보낼 수 없습니다.`,
    );
  }

  const gitOwnerLogical = findNearestGitContainer(absLogical);
  if (gitOwnerLogical !== null) {
    throw new ResearchExportError(
      'FORBIDDEN_REPO_OUTPUT_DIR',
      `보안 차단: 출력 경로('${absLogical}')가 Git 저장소/워크트리('${gitOwnerLogical}') 하위에 있어 내보낼 수 없습니다.`,
    );
  }

  if (existsSync(absLogical)) {
    const lst = lstatSync(absLogical);
    if (lst.isSymbolicLink()) {
      throw new ResearchExportError(
        'FORBIDDEN_SYMLINK_OUTPUT_DIR',
        `보안 차단: 심볼릭 링크 출력 디렉터리는 허용되지 않습니다: ${absLogical}`,
      );
    }
    if (!lst.isDirectory()) {
      throw new ResearchExportError(
        'INVALID_OUTPUT_DIR',
        `출력 경로가 디렉터리가 아닙니다: ${absLogical}`,
      );
    }
  }

  return absPhysical;
}

/**
 * 출력 디렉터리를 `0700` 권한으로 안전하게 준비한다.
 */
function ensureSealedOutputDir(outDirAbs: string): void {
  mkdirSync(outDirAbs, { recursive: true, mode: 0o700 });
  chmodSync(outDirAbs, 0o700);
}

/**
 * 봉인 파일(`0400`)을 원자적으로 작성한다.
 * 이미 파일이 존재하면 `force === true`일 때만 기존 정규 파일의 권한을 잠시 해제해 교체하고,
 * 기본값(`force === false`)에서는 `OUTPUT_ALREADY_EXISTS`로 덮어쓰기를 거부한다.
 */
function writeSealedReadOnlyFile(filePath: string, content: string, force: boolean): number {
  const dir = path.dirname(filePath);
  if (existsSync(filePath)) {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new ResearchExportError(
        'FORBIDDEN_TARGET_FILE',
        `기존 대상 경로가 일반 정규 파일이 아닙니다: ${filePath}`,
      );
    }
    if (!force) {
      throw new ResearchExportError(
        'OUTPUT_ALREADY_EXISTS',
        `봉인 출력 파일이 이미 존재합니다('${filePath}'). 덮어쓰려면 --force를 명시하세요.`,
      );
    }
    chmodSync(filePath, 0o600);
  }

  const buf = Buffer.from(content, 'utf8');
  const tmpPath = path.join(dir, `.tmp-sealed-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    writeFileSync(tmpPath, buf, { mode: 0o400 });
    chmodSync(tmpPath, 0o400);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o400);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        chmodSync(tmpPath, 0o600);
        rmSync(tmpPath, { force: true });
      }
    } catch {
      // 임시 파일 정리 실패 무시
    }
    throw err;
  }
  return buf.byteLength;
}

/**
 * 모드 1: 독립 시드 합성 Holdout 벤치마크(`holdout-benchmark.json` + `manifest.json`)를
 * Git 저장소 외부 봉인 디렉터리(`0700` / `0400`)에 생성한다.
 */
export function exportSyntheticHoldout(options: {
  outDir: string;
  seed?: string;
  force?: boolean;
}): SyntheticHoldoutExportSummary {
  const safeOutDir = assertOutsideGitRepository(options.outDir);
  const seed = options.seed?.trim() || DEFAULT_HOLDOUT_SEED;
  const force = Boolean(options.force);

  const dataPath = path.join(safeOutDir, HOLDOUT_BENCHMARK_FILE);
  const manifestPath = path.join(safeOutDir, SEALED_MANIFEST_FILE);

  if (!force && (existsSync(dataPath) || existsSync(manifestPath))) {
    throw new ResearchExportError(
      'OUTPUT_ALREADY_EXISTS',
      `외부 봉인 디렉터리('${safeOutDir}')에 기존 파일이 존재합니다. 재실행하려면 --force를 지정하세요.`,
    );
  }

  const universe = createHoldoutBenchmarkUniverse(seed);
  const datasetSha = computeUniverseDatasetSha(universe);
  const serialized = `${JSON.stringify(universe, null, 2)}\n`;
  const dataSha256 = sha256Hex(serialized);

  ensureSealedOutputDir(safeOutDir);
  const byteLength = writeSealedReadOnlyFile(dataPath, serialized, force);

  const codes = universe.assets.map((a) => a.code);
  const unseenCodes = codes.filter((c) => c.startsWith('9001'));

  const manifest: SealedBenchmarkManifest = {
    schemaVersion: SEALED_MANIFEST_SCHEMA_VERSION,
    mode: 'synthetic-holdout',
    datasetKind: 'synthetic_regime_benchmark',
    datasetId: universe.datasetId ?? `holdout:${seed}`,
    datasetSha,
    fileName: HOLDOUT_BENCHMARK_FILE,
    sha256: dataSha256,
    byteLength,
    assetCount: universe.assets.length,
    tradingDays: universe.dates.length,
    firstDate: universe.dates[0] ?? null,
    lastDate: universe.dates[universe.dates.length - 1] ?? null,
    codes,
    benchmarkCode: universe.benchmarkCode ?? null,
    createdAt: new Date().toISOString(),
  };

  writeSealedReadOnlyFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, force);

  return {
    ok: true,
    mode: 'synthetic-holdout',
    outDir: safeOutDir,
    dataPath,
    manifestPath,
    datasetKind: 'synthetic_regime_benchmark',
    datasetSha,
    sha256: dataSha256,
    assetCount: universe.assets.length,
    tradingDays: universe.dates.length,
    unseenCodes,
  };
}

/**
 * PromotionGuard 기준(756거래일, train >= 630, holdout >= 126) 대비 표본 충분성 진단 요약을 산출한다.
 */
export function evaluateObservedSampleSufficiency(
  tradingDays: number,
  datasetKind: 'observed_daily_adjusted' | 'observed_daily_raw',
): ObservedSampleSufficiency {
  const safeDays = Number.isInteger(tradingDays) && tradingDays > 0 ? tradingDays : 0;
  const deficitToPromotion = Math.max(0, PROMOTION_REQUIRED_TRADING_DAYS - safeDays);
  const status: ObservedSampleSufficiency['status'] =
    safeDays >= PROMOTION_REQUIRED_TRADING_DAYS
      ? 'SUFFICIENT_FOR_PROMOTION'
      : safeDays >= RESEARCH_MIN_TRADING_DAYS
        ? 'INSUFFICIENT_FOR_PROMOTION'
        : 'INSUFFICIENT_DATA';
  const datasetKindPromotable = datasetKind === 'observed_daily_adjusted';
  return {
    requiredTradingDays: PROMOTION_REQUIRED_TRADING_DAYS,
    requiredTrainDays: PROMOTION_REQUIRED_TRAIN_DAYS,
    requiredHoldoutDays: PROMOTION_REQUIRED_HOLDOUT_DAYS,
    minimumResearchDays: RESEARCH_MIN_TRADING_DAYS,
    currentTradingDays: safeDays,
    deficitToPromotion,
    status,
    datasetKindPromotable,
    promotionEligibleBySampleSize:
      status === 'SUFFICIENT_FOR_PROMOTION' && datasetKindPromotable,
  };
}

function qualityRank(state?: string): number {
  if (state === 'passed') return 2;
  if (state === 'unverified') return 1;
  return 0;
}

/**
 * 모드 2: `workspace.sqlite`에서 `DatabaseSync(..., { readOnly: true })`로만 `daily_runs`/`daily_bars`를
 * 읽어 외부 봉인 디렉터리로 내보내고, `manifest.json` SHA-256과 표본 충분성 진단을 생성한다.
 */
export function exportObservedFromSqlite(options: {
  dbPath: string;
  outDir: string;
  adjustment?: 'adjusted' | 'raw';
  force?: boolean;
}): ObservedExportSummary {
  const safeOutDir = assertOutsideGitRepository(options.outDir);
  const force = Boolean(options.force);

  if (typeof options.dbPath !== 'string' || !options.dbPath.trim()) {
    throw new ResearchExportError('MISSING_DB_PATH', '--db <workspace.sqlite> 경로가 필수입니다.');
  }
  const absDbPath = path.resolve(options.dbPath.trim());
  if (!existsSync(absDbPath)) {
    throw new ResearchExportError('DB_NOT_FOUND', `SQLite 원장 파일을 찾을 수 없습니다: ${absDbPath}`);
  }
  const dbStat = lstatSync(absDbPath);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new ResearchExportError(
      'DB_NOT_REGULAR_FILE',
      `SQLite 원장 경로는 심볼릭 링크가 아닌 일반 파일이어야 합니다: ${absDbPath}`,
    );
  }

  const dataPath = path.join(safeOutDir, OBSERVED_BENCHMARK_FILE);
  const manifestPath = path.join(safeOutDir, SEALED_MANIFEST_FILE);
  if (!force && (existsSync(dataPath) || existsSync(manifestPath))) {
    throw new ResearchExportError(
      'OUTPUT_ALREADY_EXISTS',
      `외부 봉인 디렉터리('${safeOutDir}')에 기존 파일이 존재합니다. 재실행하려면 --force를 지정하세요.`,
    );
  }

  const db = new DatabaseSync(absDbPath, { readOnly: true });
  try {
    const tableNames = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: unknown }>)
        .map((r) => String(r.name)),
    );
    if (!tableNames.has('daily_runs') || !tableNames.has('daily_bars')) {
      throw new ResearchExportError(
        'MISSING_DAILY_TABLES',
        'SQLite 원장에 daily_runs 또는 daily_bars 테이블이 존재하지 않습니다.',
      );
    }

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
            masterMap.set(parsed.code, parsed);
          }
        } catch {
          // 개별 손상 행 무시
        }
      }
    }

    const runRows = db.prepare('SELECT id, body FROM daily_runs ORDER BY rowid DESC').all() as Array<{
      id: unknown;
      body: unknown;
    }>;
    const runs: RawDailyRunRow[] = [];
    for (const row of runRows) {
      try {
        const parsed = JSON.parse(String(row.body)) as RawDailyRunRow;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.code === 'string') {
          runs.push(parsed);
        }
      } catch {
        // 개별 손상 행 무시
      }
    }

    const hasAdjusted = runs.some((r) => r.adjustment === 'adjusted');
    const selectedAdjustment: 'adjusted' | 'raw' =
      options.adjustment ?? (hasAdjusted ? 'adjusted' : 'raw');
    const datasetKind: 'observed_daily_adjusted' | 'observed_daily_raw' =
      selectedAdjustment === 'adjusted' ? 'observed_daily_adjusted' : 'observed_daily_raw';

    const matchingRuns = runs.filter((r) => r.adjustment === selectedAdjustment);
    const barStmt = db.prepare('SELECT date, body FROM daily_bars WHERE run_id = ? ORDER BY date ASC');

    // 종목별 가장 품질 높고 최신이며 봉 데이터가 존재하는 실행 1건 선택
    const bestRunByCode = new Map<string, { run: RawDailyRunRow; bars: Bar[] }>();
    for (const run of matchingRuns) {
      const rawBars = barStmt.all(run.id) as Array<{ date: unknown; body: unknown }>;
      if (rawBars.length === 0) continue;

      const parsedBars: Bar[] = [];
      const seenDates = new Set<string>();
      for (const br of rawBars) {
        try {
          const b = JSON.parse(String(br.body)) as RawStoredBarRow;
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
            parsedBars.push({
              date: b.date,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
            });
          }
        } catch {
          // 손상 봉 무시
        }
      }
      if (parsedBars.length === 0) continue;
      parsedBars.sort((a, b) => a.date.localeCompare(b.date));

      const existing = bestRunByCode.get(run.code);
      if (!existing) {
        bestRunByCode.set(run.code, { run, bars: parsedBars });
        continue;
      }

      const prevQ = qualityRank(existing.run.quality?.state);
      const nextQ = qualityRank(run.quality?.state);
      const isBetter =
        nextQ > prevQ ||
        (nextQ === prevQ && parsedBars.length > existing.bars.length) ||
        (nextQ === prevQ &&
          parsedBars.length === existing.bars.length &&
          String(run.to ?? '') > String(existing.run.to ?? ''));
      if (isBetter) {
        bestRunByCode.set(run.code, { run, bars: parsedBars });
      }
    }

    const sortedCodes = [...bestRunByCode.keys()].sort();
    const skippedCodes: string[] = [];

    // 공통 거래일 교집합 정렬 (종목 간 날짜 축이 어긋나면 가장 긴 봉 시계열을 기준으로 교집합 유지)
    let commonDates: string[] = [];
    let includedCodes: string[] = [];

    if (sortedCodes.length > 0) {
      let intersection = new Set<string>(bestRunByCode.get(sortedCodes[0])!.bars.map((b) => b.date));
      for (let i = 1; i < sortedCodes.length; i += 1) {
        const codeDates = new Set<string>(bestRunByCode.get(sortedCodes[i])!.bars.map((b) => b.date));
        intersection = new Set([...intersection].filter((d) => codeDates.has(d)));
      }

      if (intersection.size > 0) {
        commonDates = [...intersection].sort();
        includedCodes = sortedCodes;
      } else {
        // 교집합이 비면 가장 긴 시계열 종목을 기준으로 교집합 > 0인 종목만 편입
        const byLenDesc = [...sortedCodes].sort(
          (a, b) => bestRunByCode.get(b)!.bars.length - bestRunByCode.get(a)!.bars.length,
        );
        const anchorCode = byLenDesc[0];
        let anchorDates = new Set<string>(bestRunByCode.get(anchorCode)!.bars.map((b) => b.date));
        includedCodes = [anchorCode];
        for (let i = 1; i < byLenDesc.length; i += 1) {
          const code = byLenDesc[i];
          const cDates = new Set<string>(bestRunByCode.get(code)!.bars.map((b) => b.date));
          const overlap = [...anchorDates].filter((d) => cDates.has(d));
          if (overlap.length > 0) {
            anchorDates = new Set(overlap);
            includedCodes.push(code);
          } else {
            skippedCodes.push(code);
          }
        }
        includedCodes.sort();
        skippedCodes.sort();
        commonDates = [...anchorDates].sort();
      }
    }

    const dateSet = new Set(commonDates);
    const assets: AssetSeries[] = includedCodes.map((code) => {
      const entry = bestRunByCode.get(code)!;
      const meta = masterMap.get(code);
      const alignedBars = entry.bars.filter((b) => dateSet.has(b.date));
      return {
        code,
        ...(meta?.name ? { name: meta.name } : {}),
        isEtf: meta?.kind === 'etf',
        ...(meta?.sector ? { sector: meta.sector } : {}),
        bars: alignedBars,
      };
    });

    const benchmarkCode = assets.find((a) => a.isEtf)?.code ?? assets[0]?.code ?? undefined;
    const draftUniverse: UniverseSeries = {
      datasetKind,
      datasetId: `observed:${selectedAdjustment}:${commonDates[0] ?? 'empty'}:${commonDates[commonDates.length - 1] ?? 'empty'}`,
      dates: commonDates,
      assets,
      ...(benchmarkCode ? { benchmarkCode } : {}),
    };

    const datasetSha =
      assets.length > 0 && commonDates.length > 0
        ? computeUniverseDatasetSha(draftUniverse)
        : null;
    const finalUniverse: UniverseSeries = datasetSha
      ? { ...draftUniverse, datasetSha }
      : draftUniverse;

    const sampleSufficiency = evaluateObservedSampleSufficiency(commonDates.length, datasetKind);
    const serialized = `${JSON.stringify(finalUniverse, null, 2)}\n`;
    const dataSha256 = sha256Hex(serialized);

    ensureSealedOutputDir(safeOutDir);
    const byteLength = writeSealedReadOnlyFile(dataPath, serialized, force);

    const manifest: SealedBenchmarkManifest = {
      schemaVersion: SEALED_MANIFEST_SCHEMA_VERSION,
      mode: 'observed-export',
      datasetKind,
      datasetId: finalUniverse.datasetId ?? `observed:${selectedAdjustment}`,
      datasetSha,
      fileName: OBSERVED_BENCHMARK_FILE,
      sha256: dataSha256,
      byteLength,
      assetCount: assets.length,
      tradingDays: commonDates.length,
      firstDate: commonDates[0] ?? null,
      lastDate: commonDates[commonDates.length - 1] ?? null,
      codes: includedCodes,
      benchmarkCode: benchmarkCode ?? null,
      createdAt: new Date().toISOString(),
      sampleSufficiency,
    };

    writeSealedReadOnlyFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, force);

    return {
      ok: true,
      mode: 'observed-export',
      dbPath: absDbPath,
      outDir: safeOutDir,
      dataPath,
      manifestPath,
      datasetKind,
      datasetSha,
      sha256: dataSha256,
      assetCount: assets.length,
      tradingDays: commonDates.length,
      exportedCodes: includedCodes,
      skippedCodes,
      sampleSufficiency,
    };
  } finally {
    db.close();
  }
}

function getOpt(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const val = args[idx + 1];
  return val && !val.startsWith('--') ? val : undefined;
}

/**
 * CLI 진입점.
 */
export function runCli(argv: readonly string[] = process.argv.slice(2)): number {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    console.log(
      [
        '사용법:',
        '  node --no-warnings scripts/research-export.ts --mode synthetic-holdout --out-dir <외부절대경로> [--seed <시드>] [--force]',
        '  node --no-warnings scripts/research-export.ts --mode observed-export --db <workspace.sqlite> --out-dir <외부절대경로> [--adjustment adjusted|raw] [--force]',
      ].join('\n'),
    );
    return 0;
  }

  const mode = getOpt(argv, '--mode');
  const outDir = getOpt(argv, '--out-dir');
  const force = argv.includes('--force');

  try {
    if (!outDir) {
      throw new ResearchExportError('MISSING_OUT_DIR', '--out-dir <외부절대경로> 옵션이 필수입니다.');
    }

    if (mode === 'synthetic-holdout') {
      const summary = exportSyntheticHoldout({
        outDir,
        seed: getOpt(argv, '--seed'),
        force,
      });
      console.log(JSON.stringify(summary, null, 2));
      return 0;
    }

    if (mode === 'observed-export') {
      const dbPath = getOpt(argv, '--db');
      const rawAdj = getOpt(argv, '--adjustment');
      if (rawAdj !== undefined && rawAdj !== 'adjusted' && rawAdj !== 'raw') {
        throw new ResearchExportError(
          'INVALID_ADJUSTMENT',
          `--adjustment는 'adjusted' 또는 'raw'만 허용됩니다: '${rawAdj}'`,
        );
      }
      const summary = exportObservedFromSqlite({
        dbPath: dbPath ?? '',
        outDir,
        adjustment: rawAdj,
        force,
      });
      console.log(JSON.stringify(summary, null, 2));
      return 0;
    }

    throw new ResearchExportError(
      'INVALID_MODE',
      `지원하지 않는 --mode 입니다: '${String(mode)}' ('synthetic-holdout' | 'observed-export' 필요)`,
    );
  } catch (err) {
    const code = err instanceof ResearchExportError ? err.code : 'RESEARCH_EXPORT_FAILED';
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ ok: false, code, error: message }));
    return 2;
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })(),
  ).href === import.meta.url;

if (isDirectRun) {
  process.exitCode = runCli();
}
