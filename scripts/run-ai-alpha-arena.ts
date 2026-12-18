/**
 * Phase 2 Slice PR-2B-ts: Node 24 동일 테이프 B군 마찰 Head-to-Head Arena 실행기.
 *
 * - `~/.local/share/gon-stock03/data/alpha-warehouse.sqlite`(읽기 전용) +
 *   `~/.local/share/gon-stock03/ai-alpha/artifacts/*.artifact.json` +
 *   `~/.local/share/gon-stock03/ai-alpha/wfo-oos-scores-{track}-h10.json`을 읽어
 *   `shared/research/alpha-2024-2026-engine.ts`의 `runPortfolioSimulation`에서 정면 비교한다.
 * - Holdout 292거래일(`2025-10-13 ~ 2026-12-17`) 절대 봉인:
 *   `--allow-holdout-once` 없이 `>= 2025-10-13` 평가 시 즉시 거부(종료 코드 1)하며 SQLite에서도 조회하지 않는다.
 */
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  resolveAiAlphaDirInput,
  resolveSafeAiAlphaRootDir,
} from '../server/research/ai-alpha-store.ts';
import type { MacroObservation } from '../shared/macro-history.ts';
import {
  DEFAULT_HOLDOUT_START_DATE,
  allocateAiAlphaTopK,
  assertIsoDate,
  buildAiAlphaMultiAssetAdapter,
  loadVerifiedAiAlphaArtifact,
  normalizeAdapterIsoDate,
  type AiAlphaFoldOosPeriod,
  type AiAlphaFoldOosScoresInput,
  type AiAlphaModelArtifactV1,
  type AiAlphaScoreEntry,
  type AiAlphaTrack,
} from '../shared/quant/ai-alpha/index.ts';
import {
  runPortfolioSimulation,
  type MorningDecisionContext,
  type MultiAssetStrategyDefinition,
} from '../shared/research/alpha-2024-2026-engine.ts';
import {
  buildSingleAssetBuyAndHoldStrategy,
  buildZeroSnoopingLargeCapStockHybridStrategy,
  buildZeroSnoopingMasterEtfMomentumStrategy,
} from '../shared/research/alpha-2024-2026-strategies.ts';
import type {
  AlignedAssetSeries,
  BacktestCostAndTaxConfig,
  MacroSeriesMap,
  PortfolioSimulationResult,
  ResearchDailyBar,
  TaxAccountingMode,
} from '../shared/research/alpha-2024-2026-types.ts';
import {
  ALPHA_2024_2026_CANDIDATE_SPECS,
  type AlphaUniverseCandidateSpec,
  type EtfTaxCategory,
} from '../shared/research/alpha-2024-2026-universe.ts';
import {
  FROZEN_2022_TOP40_STOCK_SPECS,
  FROZEN_FULL_1X_110_ETF_SPECS,
} from '../shared/research/alpha-forward-paper-types.ts';

const DEFAULT_FROM_ISO = '2023-02-03';
const DEFAULT_TO_ISO = '2025-07-21';
const DEFAULT_CAPITAL_WON = 100_000_000;
const DEFAULT_BUFFER_BPS_LIST = [0, 100, 200, 300, 500] as const;
const TAX_MODES: readonly TaxAccountingMode[] = [
  'pretax',
  'general_15_4',
  'general_comp_26_4',
  'isa_9_9',
];
const ARENA_SCHEMA_VERSION = 'ai-alpha-head-to-head/1' as const;
/** `--allow-holdout-once` 영속 1회성 실행 마커 파일명. */
export const HOLDOUT_ONCE_MARKER_FILENAME = '.holdout-evaluated.lock' as const;
/** 베이스라인(T-1 종가 -> T 시가) 및 AI 대칭 집행 지연 거래일 수. */
export const BASELINE_EXECUTION_LAG_DAYS = 1 as const;

interface CliArgs {
  dbPath: string;
  aiAlphaDir: string;
  outPath: string;
  fromIso: string;
  toIso: string;
  capitalWon: number;
  allowHoldoutOnce: boolean;
  buffersBps: number[];
  stockHorizon: 5 | 10 | 20;
  etfHorizon: 5 | 10 | 20;
}

interface RawWfoScoresFile {
  readonly schemaVersion: string;
  readonly track: AiAlphaTrack;
  readonly horizonDays: number;
  readonly datasetDigest: string;
  readonly rawDevEndDate: string;
  readonly holdoutSealed: boolean;
  readonly holdoutStartDate: string;
  readonly oosStartDate: string;
  readonly oosEndDate: string;
  readonly folds: readonly AiAlphaFoldOosPeriod[];
  readonly foldIdByDate: Readonly<Record<string, number>>;
  readonly scoresByDate: Readonly<Record<string, Readonly<Record<string, readonly number[]>>>>;
}

interface StrategyMetricSummary {
  readonly strategyId: string;
  readonly label: string;
  readonly category: 'benchmark' | 'human' | 'baseline' | 'ai';
  readonly track: AiAlphaTrack | 'all';
  readonly taxMode: TaxAccountingMode;
  readonly costMultiplier: 1 | 2;
  readonly noTradeBufferBps: number | null;
  readonly totalReturnPct: number;
  readonly excessTotalReturnVs069500Pct: number;
  readonly cagrPct: number;
  readonly sharpe: number;
  readonly sortino: number;
  readonly calmar: number;
  readonly maxDrawdownPct: number;
  readonly annualTurnoverRatio: number;
  readonly annualTurnoverTradesPerYear: number;
  readonly roundTripCount: number;
  readonly totalFeeWon: number;
  readonly totalSellTransactionTaxWon: number;
  readonly totalSlippageWon: number;
  readonly totalTaxWon: number;
  readonly maxExAnte20dAdvPct: number;
  readonly exceeds1PctExAnte20dAdvCount: number;
  readonly advCapTrimmedOrBlockedOrderCount: number;
  readonly cashFloorViolations: number;
}

interface BufferSensitivityRow {
  readonly track: AiAlphaTrack;
  readonly bufferBps: number;
  readonly totalReturn1xPct: number;
  readonly cagr1xPct: number;
  readonly sharpe1x: number;
  readonly calmar1x: number;
  readonly mdd1xPct: number;
  readonly annualTurnover1xRatio: number;
  readonly totalReturn2xPct: number;
  readonly excess2xVs069500Pct: number;
  readonly sharpe2x: number;
  readonly calmar2x: number;
}

interface PhaseDispersionRow {
  readonly strategyId: string;
  readonly label: string;
  readonly totalReturnsByOffsetPct: readonly number[];
  readonly medianTotalReturnPct: number;
  readonly stdTotalReturnPct: number;
  readonly rangeTotalReturnPct: number;
}

function isoToCompact(iso: string): string {
  return iso.replaceAll('-', '');
}

export function parseCliArgs(
  argv: readonly string[],
  envAiAlphaDir: string | undefined = process.env.GON_AI_ALPHA_DIR,
): CliArgs {
  let dbPath = join(homedir(), '.local', 'share', 'gon-stock03', 'data', 'alpha-warehouse.sqlite');
  let explicitAiAlphaDir: string | undefined;
  let outPath = '';
  let fromIso = DEFAULT_FROM_ISO;
  let toIso = DEFAULT_TO_ISO;
  let capitalWon = DEFAULT_CAPITAL_WON;
  let allowHoldoutOnce = false;
  let buffersBps: number[] = [...DEFAULT_BUFFER_BPS_LIST];
  let stockHorizon: 5 | 10 | 20 = 10;
  let etfHorizon: 5 | 10 | 20 = 10;

  const parseHorizon = (raw: string, flag: string): 5 | 10 | 20 => {
    const n = Number(raw);
    if (n !== 5 && n !== 10 && n !== 20) {
      throw new Error(`${flag}은 5, 10, 20 중 하나여야 합니다: ${raw}`);
    }
    return n;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-holdout-once') {
      allowHoldoutOnce = true;
    } else if (arg === '--db-path' && i + 1 < argv.length) {
      dbPath = resolve(argv[++i]!);
    } else if (arg === '--ai-alpha-dir' && i + 1 < argv.length) {
      explicitAiAlphaDir = argv[++i]!;
    } else if (arg === '--out-path' && i + 1 < argv.length) {
      outPath = resolve(argv[++i]!);
    } else if (arg === '--from' && i + 1 < argv.length) {
      fromIso = assertIsoDate(argv[++i]!, '--from');
    } else if (arg === '--to' && i + 1 < argv.length) {
      toIso = assertIsoDate(argv[++i]!, '--to');
    } else if (arg === '--capital' && i + 1 < argv.length) {
      capitalWon = Number(argv[++i]!);
      if (!Number.isFinite(capitalWon) || capitalWon <= 0) {
        throw new Error(`--capital은 양수여야 합니다: ${capitalWon}`);
      }
    } else if (arg === '--buffers' && i + 1 < argv.length) {
      buffersBps = argv[++i]!
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
    } else if (arg === '--stock-horizon' && i + 1 < argv.length) {
      stockHorizon = parseHorizon(argv[++i]!, '--stock-horizon');
    } else if (arg === '--etf-horizon' && i + 1 < argv.length) {
      etfHorizon = parseHorizon(argv[++i]!, '--etf-horizon');
    } else {
      throw new Error(`알 수 없는 인자입니다: ${arg}`);
    }
  }

  // PR #508 M-4: 서버와 동일한 단일 공용 헬퍼로 해석(빈 문자열·공백·심링크·경로 탈출 Fail-Closed).
  const aiAlphaDir = resolveAiAlphaDirInput(explicitAiAlphaDir, envAiAlphaDir);

  if (!outPath) {
    outPath = join(aiAlphaDir, 'head-to-head-latest.json');
  }
  if (fromIso > toIso) {
    throw new Error(`--from(${fromIso})이 --to(${toIso})보다 늦습니다.`);
  }
  if (!allowHoldoutOnce && (fromIso >= DEFAULT_HOLDOUT_START_DATE || toIso >= DEFAULT_HOLDOUT_START_DATE)) {
    throw new Error(
      `HOLDOUT_SEALED: 평가 구간(${fromIso}..${toIso})이 봉인 Holdout(${DEFAULT_HOLDOUT_START_DATE}~)을 침범합니다. --allow-holdout-once 없이는 실행할 수 없습니다.`,
    );
  }
  return { dbPath, aiAlphaDir, outPath, fromIso, toIso, capitalWon, allowHoldoutOnce, buffersBps, stockHorizon, etfHorizon };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sampleStd(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const varSum = values.reduce((s, v) => s + (v - mean) * (v - mean), 0);
  return Math.sqrt(varSum / (values.length - 1));
}

function buildSpecLookup(): Map<string, AlphaUniverseCandidateSpec> {
  const map = new Map<string, AlphaUniverseCandidateSpec>();
  for (const s of ALPHA_2024_2026_CANDIDATE_SPECS) map.set(s.code, s);
  for (const s of FROZEN_FULL_1X_110_ETF_SPECS) {
    if (!map.has(s.code)) {
      map.set(s.code, {
        code: s.code,
        expectedName: s.name,
        tier: 'B',
        role: 'equity_long_1x',
        duplicateBenchmarkGroup: s.code,
        leveragePairFamily: null,
        leverageMultiple: 1,
        taxCategory: 'dividend_income_15_4',
        assetClassLabel: 'ETF 1x',
        instrumentKind: 'etf',
        sellTransactionTaxBps: 0,
        pensionSavingsEligible: true,
      });
    }
  }
  for (const s of FROZEN_2022_TOP40_STOCK_SPECS) {
    if (!map.has(s.code)) {
      map.set(s.code, {
        code: s.code,
        expectedName: s.name,
        tier: 'STOCK',
        role: 'kr_stock_1x',
        duplicateBenchmarkGroup: s.code,
        leveragePairFamily: null,
        leverageMultiple: 1,
        taxCategory: 'kr_equity_exempt',
        assetClassLabel: '국내주식 1x',
        instrumentKind: 'stock',
        sellTransactionTaxBps: 20,
      });
    }
  }
  return map;
}

function makeDefaultSpec(code: string, track: AiAlphaTrack): AlphaUniverseCandidateSpec {
  const isStock = track === 'krx_stock_s';
  const taxCategory: EtfTaxCategory = isStock ? 'kr_equity_exempt' : 'dividend_income_15_4';
  return {
    code,
    expectedName: code,
    tier: isStock ? 'STOCK' : 'B',
    role: isStock ? 'kr_stock_1x' : 'equity_long_1x',
    duplicateBenchmarkGroup: code,
    leveragePairFamily: null,
    leverageMultiple: 1,
    taxCategory,
    assetClassLabel: isStock ? '국내주식 1x' : 'ETF 1x',
    instrumentKind: isStock ? 'stock' : 'etf',
    sellTransactionTaxBps: isStock ? 20 : 0,
    ...(isStock ? {} : { pensionSavingsEligible: true }),
  };
}

interface LoadedWarehouseTape {
  readonly calendarDates: readonly string[];
  readonly assetsByCode: ReadonlyMap<string, AlignedAssetSeries>;
  readonly stockCodes: readonly string[];
  readonly etfCodes: readonly string[];
  readonly macro: MacroSeriesMap;
  readonly membershipByQuarterTrack: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * PR #508 M-1: Holdout 1회성 마커의 표준 절대 경로를 반환한다(`--out-path`가 아닌 정규 `aiAlphaDir` 고정).
 */
export function resolveHoldoutMarkerPath(aiAlphaDir: string): string {
  const safeRoot = resolveSafeAiAlphaRootDir(aiAlphaDir);
  return join(safeRoot, HOLDOUT_ONCE_MARKER_FILENAME);
}

/** Holdout 마커 `fsync`·POSIX 경계 단위 테스트를 위한 저수준 FS 연산 주입 인터페이스. */
export interface HoldoutMarkerFsOps {
  readonly openSync: typeof openSync;
  readonly writeSync: typeof writeSync;
  readonly fchmodSync: typeof fchmodSync;
  readonly fstatSync: typeof fstatSync;
  readonly fsyncSync: typeof fsyncSync;
  readonly closeSync: typeof closeSync;
  readonly lstatSync: typeof lstatSync;
  readonly realpathSync: typeof realpathSync;
}

const DEFAULT_HOLDOUT_MARKER_FS_OPS: HoldoutMarkerFsOps = {
  openSync,
  writeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  closeSync,
  lstatSync,
  realpathSync,
};

const TOLERATED_DIR_FSYNC_ERROR_CODES = new Set<string>([
  'EINVAL',
  'EROFS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EISDIR',
  'EPERM',
]);

/**
 * `--allow-holdout-once` 영속 1회성 마커 파일을 `O_CREAT | O_EXCL | O_NOFOLLOW`로 원자 생성하고
 * 마커 파일 `fsync` + 부모 디렉터리 엔트리 `fsync`까지 완료해 내구성을 보장한다.
 * - 이미 `aiAlphaDir`(또는 별도 출력 디렉터리 `dirname(outPath)`)에 마커가 존재하면 `HOLDOUT_ALREADY_EVALUATED`로 차단한다.
 * - 심볼릭 링크·경로 탐색·빈 경로·디렉터리 증발(`ENOENT`/`ELOOP`/`ENOTDIR`)은 Fail-Closed 거부하며,
 *   일부 파일시스템의 디렉터리 `fsync` 미지원(`EINVAL`/`ENOTSUP` 등)은 안전하게 허용한다.
 * - 범위 한계(`M4`): 본 마커는 정규화된 단일 `aiAlphaDir`(및 별도 `dirname(outPath)`) 디렉터리 범위에서 동작한다.
 *   숨김 파일(`.holdout-evaluated.lock`)을 제외하고 아티팩트·스코어를 새 `--ai-alpha-dir`로 수동 복제하면 파일시스템 마커만으로
 *   이전 소진 이력을 알 수 없으므로, 운영 규율상 Holdout 해금은 반드시 정본 단일 경로(`~/.local/share/gon-stock03/ai-alpha`)에서만 수행하고 복제를 금지한다.
 */
export function acquireHoldoutOnceMarker(
  markerDir: string,
  meta: {
    readonly fromIso: string;
    readonly toIso: string;
    readonly outPath: string;
    readonly datasetDigests?: Readonly<Record<string, string>>;
  },
  fsOps: HoldoutMarkerFsOps = DEFAULT_HOLDOUT_MARKER_FS_OPS,
): string {
  const resolvedDir = resolveSafeAiAlphaRootDir(markerDir);
  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const realDir = fsOps.realpathSync(resolvedDir);
  if (realDir !== resolvedDir) {
    throw new Error('UNSAFE_AI_ALPHA_PATH: 실제 경로가 일치하지 않는 Holdout 마커 디렉터리입니다.');
  }
  const markerPath = join(resolvedDir, HOLDOUT_ONCE_MARKER_FILENAME);

  // PR #512 §2-7: 디렉터리 범위 보완 — 출력 디렉터리가 별도 경로일 때도 해당 디렉터리에 이미 마커가 존재하면 교차 우회를 차단한다(외부 디렉터리 쓰기는 절대 수행하지 않음).
  if (typeof meta.outPath === 'string' && meta.outPath.trim().length > 0) {
    const resolvedOutDir = dirname(resolve(meta.outPath));
    const candidateOutDirs = new Set<string>([resolvedOutDir]);
    try {
      candidateOutDirs.add(fsOps.realpathSync(resolvedOutDir));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== 'ENOENT') {
        throw err;
      }
    }
    for (const outDir of candidateOutDirs) {
      if (outDir === resolvedDir) continue;
      const outExisting = fsOps.lstatSync(join(outDir, HOLDOUT_ONCE_MARKER_FILENAME), {
        throwIfNoEntry: false,
      });
      if (outExisting) {
        throw new Error(
          `HOLDOUT_ALREADY_EVALUATED: 출력 디렉터리 범위에 이미 봉인 Holdout 1회성 마커가 존재합니다(${join(outDir, HOLDOUT_ONCE_MARKER_FILENAME)}).`,
        );
      }
    }
  }

  const existing = fsOps.lstatSync(markerPath, { throwIfNoEntry: false });
  if (existing) {
    throw new Error(
      `HOLDOUT_ALREADY_EVALUATED: 봉인 Holdout 1회성 평가가 이미 실행되었습니다(마커 존재: ${markerPath}).`,
    );
  }
  const payload = JSON.stringify({
    acquiredAt: new Date().toISOString(),
    scope: 'ai_alpha_dir',
    markerDir: resolvedDir,
    fromIso: meta.fromIso,
    toIso: meta.toIso,
    outPath: meta.outPath,
    ...(meta.datasetDigests ? { datasetDigests: meta.datasetDigests } : {}),
    holdoutStartDate: DEFAULT_HOLDOUT_START_DATE,
  });
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = fsOps.openSync(
      markerPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o600,
    );
    if (!fsOps.fstatSync(fd).isFile()) {
      throw new Error(`UNSAFE_AI_ALPHA_PATH: Holdout 마커 대상이 일반 파일이 아닙니다(${markerPath}).`);
    }
    fsOps.fchmodSync(fd, 0o600);
    const buf = Buffer.from(`${payload}\n`, 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += fsOps.writeSync(fd, buf, offset, buf.length - offset);
    }
    fsOps.fsyncSync(fd);
    fsOps.closeSync(fd);
    fd = null;
  } catch (err) {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // 정리 오류 무시
      }
    }
    const code = (err as { code?: string } | null)?.code;
    if (code === 'EEXIST' || code === 'ELOOP') {
      throw new Error(
        `HOLDOUT_ALREADY_EVALUATED: 봉인 Holdout 1회성 평가가 이미 실행되었습니다(마커 존재: ${markerPath}).`,
      );
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(
        `UNSAFE_AI_ALPHA_PATH: Holdout 마커 디렉터리를 열 수 없습니다(${code}: ${resolvedDir}).`,
      );
    }
    throw err;
  }

  // 부모 디렉터리 엔트리(dentry) 내구성 보장: 디렉터리 fsync 수행(미지원 FS의 EINVAL 등은 허용, ENOENT/ELOOP는 Fail-Closed).
  const dirOpenFlags =
    fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | noFollow;
  let dirFd: number | null = null;
  try {
    dirFd = fsOps.openSync(resolvedDir, dirOpenFlags);
    fsOps.fsyncSync(dirFd);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (!code || !TOLERATED_DIR_FSYNC_ERROR_CODES.has(code)) {
      throw new Error(
        `UNSAFE_AI_ALPHA_PATH: Holdout 마커 부모 디렉터리 fsync 검증에 실패했습니다(${code ?? 'UNKNOWN'}: ${resolvedDir}).`,
      );
    }
  } finally {
    if (dirFd !== null) {
      try {
        fsOps.closeSync(dirFd);
      } catch {
        // 디렉터리 fd 닫기 오류 무시
      }
    }
  }

  const verifiedStat = fsOps.lstatSync(markerPath, { throwIfNoEntry: false });
  if (!verifiedStat || verifiedStat.isSymbolicLink() || !verifiedStat.isFile() || verifiedStat.size <= 0) {
    throw new Error(`UNSAFE_AI_ALPHA_PATH: 생성된 Holdout 마커 무결성 확인에 실패했습니다(${markerPath}).`);
  }
  return markerPath;
}

/**
 * PR #508 M-2: Holdout 마커 획득 전 웨어하우스 DB 존재·심링크·필수 테이블만 사전 검증한다.
 * (Holdout 구간 데이터 행은 절대 조회하지 않는다.)
 */
export function assertWarehouseDbPreflight(dbPath: string): void {
  const abs = resolve(dbPath);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) {
    throw new Error(`WAREHOUSE_DB_MISSING: 웨어하우스 SQLite 파일이 존재하지 않습니다(${abs}).`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`WAREHOUSE_DB_UNSAFE: 웨어하우스 SQLite는 일반 파일이어야 합니다(${abs}).`);
  }
  const db = new DatabaseSync(abs, { open: true, readOnly: true });
  try {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pit_daily_bars_dual', 'pit_universe_membership')")
      .all() as Array<{ name: string }>;
    const names = new Set(rows.map((r) => r.name));
    if (!names.has('pit_daily_bars_dual') || !names.has('pit_universe_membership')) {
      throw new Error('WAREHOUSE_DB_SCHEMA_INVALID: 필수 PIT 웨어하우스 테이블이 누락되었습니다.');
    }
  } finally {
    db.close();
  }
}

/**
 * 베이스라인과 각 AI 아티팩트의 `executionLagDays` 대칭성을 검증한다.
 */
export function assertSymmetricExecutionLagDays(
  artifacts: readonly { readonly track: AiAlphaTrack; readonly executionLagDays: number }[],
  baselineLagDays: number = BASELINE_EXECUTION_LAG_DAYS,
): number {
  for (const item of artifacts) {
    if (item.executionLagDays !== baselineLagDays) {
      throw new Error(
        `EXECUTION_LAG_MISMATCH: ${item.track} executionLagDays(${item.executionLagDays}) !== baseline(${baselineLagDays}).`,
      );
    }
  }
  return baselineLagDays;
}

function prevIsoDate(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d - 1));
  return dt.toISOString().slice(0, 10);
}

export function isoDateToQuarter(iso: string): string {
  const y = iso.slice(0, 4);
  const m = Number(iso.slice(5, 7));
  const q = Math.floor((m - 1) / 3) + 1;
  return `${y}Q${q}`;
}

export function loadWarehouseTape(
  dbPath: string,
  maxDateExclusiveIso: string,
  options?: { readonly toIso?: string; readonly allowHoldout?: boolean },
): LoadedWarehouseTape {
  const normalizedMaxExclusive = assertIsoDate(maxDateExclusiveIso, 'maxDateExclusiveIso');
  const allowHoldout = options?.allowHoldout === true;
  if (!allowHoldout && normalizedMaxExclusive > DEFAULT_HOLDOUT_START_DATE) {
    throw new Error(
      `HOLDOUT_SEALED: 조회 상한(${normalizedMaxExclusive})이 봉인 Holdout 시작일(${DEFAULT_HOLDOUT_START_DATE})을 초과합니다.`,
    );
  }
  const prevExclusiveIso = prevIsoDate(normalizedMaxExclusive);
  const normalizedToIso =
    options?.toIso !== undefined ? assertIsoDate(options.toIso, 'toIso') : prevExclusiveIso;
  const effectiveCutoffIso = normalizedToIso < prevExclusiveIso ? normalizedToIso : prevExclusiveIso;
  const maxQuarterInclusive = isoDateToQuarter(effectiveCutoffIso);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const calRows = db
      .prepare(
        `SELECT DISTINCT date FROM pit_daily_bars_dual WHERE date < ? ORDER BY date ASC`,
      )
      .all(normalizedMaxExclusive) as { date: string }[];
    const calendarDates = calRows.map((r) => isoToCompact(r.date));
    const dateToIdx = new Map<string, number>();
    for (let i = 0; i < calendarDates.length; i += 1) {
      dateToIdx.set(calendarDates[i], i);
    }

    // PIT 계약: is_delisted는 현재 시점 정적 플래그(미래 정보)이므로 과거 분기 멤버십 필터에 사용하지 않는다
    // (ml/alpha-factory/src/alpha_factory/data.py의 load_universe_membership과 동일 계약).
    const memRows = db
      .prepare(
        `SELECT as_of_quarter, code, track
         FROM pit_universe_membership
         WHERE as_of_quarter <= ?
         ORDER BY as_of_quarter ASC, code ASC`,
      )
      .all(maxQuarterInclusive) as { as_of_quarter: string; code: string; track: AiAlphaTrack }[];
    const codeTrack = new Map<string, AiAlphaTrack>();
    const membershipByQuarterTrack = new Map<string, Set<string>>();
    for (const r of memRows) {
      if (!codeTrack.has(r.code)) codeTrack.set(r.code, r.track);
      const key = `${r.as_of_quarter}|${r.track}`;
      let set = membershipByQuarterTrack.get(key);
      if (!set) {
        set = new Set<string>();
        membershipByQuarterTrack.set(key, set);
      }
      set.add(r.code);
    }

    const barRows = db
      .prepare(
        `SELECT code, date, raw_c, raw_v, adj_o, adj_h, adj_l, adj_c, adj_v
         FROM pit_daily_bars_dual
         WHERE date < ? AND halted = 0 AND adj_o > 0 AND adj_c > 0
         ORDER BY code ASC, date ASC`,
      )
      .all(normalizedMaxExclusive) as {
      code: string;
      date: string;
      raw_c: number | null;
      raw_v: number | null;
      adj_o: number;
      adj_h: number;
      adj_l: number;
      adj_c: number;
      adj_v: number;
    }[];

    const grouped = new Map<string, { bars: ResearchDailyBar[]; first: string; last: string }>();
    for (const r of barRows) {
      const ymd = isoToCompact(r.date);
      const tv =
        r.raw_c !== null && r.raw_v !== null && r.raw_c > 0 && r.raw_v > 0
          ? r.raw_c * r.raw_v
          : r.adj_c * r.adj_v;
      const bar: ResearchDailyBar = {
        date: ymd,
        open: r.adj_o,
        high: Math.max(r.adj_h, r.adj_o, r.adj_c),
        low: Math.min(r.adj_l, r.adj_o, r.adj_c),
        close: r.adj_c,
        volume: r.adj_v,
        tradingValue: tv,
      };
      let g = grouped.get(r.code);
      if (!g) {
        g = { bars: [], first: ymd, last: ymd };
        grouped.set(r.code, g);
      }
      g.bars.push(bar);
      g.last = ymd;
    }

    const specLookup = buildSpecLookup();
    const assetsByCode = new Map<string, AlignedAssetSeries>();
    const stockCodes: string[] = [];
    const etfCodes: string[] = [];

    for (const [code, g] of grouped) {
      const track = codeTrack.get(code) ?? (code === '069500' ? 'krx_etf_e' : null);
      if (!track) continue;
      const aligned: (ResearchDailyBar | null)[] = new Array(calendarDates.length).fill(null);
      const tv2022: number[] = [];
      const tv2023: number[] = [];
      let warmup2023 = 0;
      let warmup2024 = 0;
      for (const b of g.bars) {
        const idx = dateToIdx.get(b.date);
        if (idx === undefined) continue;
        aligned[idx] = b;
        if (b.date < '20230101') {
          warmup2023 += 1;
          if (b.date >= '20220101') tv2022.push(b.tradingValue);
        }
        if (b.date < '20240101') {
          warmup2024 += 1;
          if (b.date >= '20230101') tv2023.push(b.tradingValue);
        }
      }
      const existingSpec = specLookup.get(code);
      const spec = existingSpec ?? makeDefaultSpec(code, track);
      const med2023 = median(tv2023);
      const mean2023 = tv2023.length > 0 ? tv2023.reduce((s, v) => s + v, 0) / tv2023.length : 0;
      const med2022 = median(tv2022);
      assetsByCode.set(code, {
        spec,
        actualName: spec.expectedName,
        firstBarDate: g.first,
        lastBarDate: g.last,
        median2022TradingValueWon: med2022,
        median2023TradingValueWon: med2023,
        mean2023TradingValueWon: mean2023,
        warmupBarsBefore2023: warmup2023,
        warmupBarsBefore2024: warmup2024,
        alignedBars: aligned,
      });
      if (track === 'krx_stock_s') stockCodes.push(code);
      else etfCodes.push(code);
    }

    stockCodes.sort();
    etfCodes.sort();

    const macroRows = db
      .prepare(
        `SELECT series_id, date, value FROM pit_macro_daily WHERE date < ? ORDER BY series_id ASC, date ASC`,
      )
      .all(normalizedMaxExclusive) as { series_id: string; date: string; value: number }[];
    const macroBuckets: Record<'SP500' | 'NASDAQCOM' | 'VIXCLS' | 'DGS10', MacroObservation[]> = {
      SP500: [],
      NASDAQCOM: [],
      VIXCLS: [],
      DGS10: [],
    };
    for (const r of macroRows) {
      if (
        r.series_id === 'SP500' ||
        r.series_id === 'NASDAQCOM' ||
        r.series_id === 'VIXCLS' ||
        r.series_id === 'DGS10'
      ) {
        macroBuckets[r.series_id].push({ date: isoToCompact(r.date), value: r.value });
      }
    }

    return {
      calendarDates,
      assetsByCode,
      stockCodes,
      etfCodes,
      macro: macroBuckets,
      membershipByQuarterTrack,
    };
  } finally {
    db.close();
  }
}

export interface ExpectedWfoScoresMeta {
  readonly track: AiAlphaTrack;
  readonly horizonDays: number;
  readonly datasetDigest: string;
}

export function loadFoldOosScores(
  filePath: string,
  expected: ExpectedWfoScoresMeta,
): AiAlphaFoldOosScoresInput {
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`WFO_SCORES_META_MISMATCH: WFO OOS 스코어 파일 형식이 올바르지 않습니다(${filePath}).`);
  }
  const raw = parsed as Partial<RawWfoScoresFile>;
  if (raw.track !== expected.track) {
    throw new Error(
      `WFO_SCORES_META_MISMATCH: track 불일치(expected=${expected.track}, actual=${String(raw.track)}).`,
    );
  }
  if (raw.horizonDays !== expected.horizonDays) {
    throw new Error(
      `WFO_SCORES_META_MISMATCH: horizonDays 불일치(expected=${expected.horizonDays}, actual=${String(raw.horizonDays)}).`,
    );
  }
  if (raw.datasetDigest !== expected.datasetDigest) {
    throw new Error(
      `WFO_SCORES_META_MISMATCH: datasetDigest 불일치(expected=${expected.datasetDigest}, actual=${String(raw.datasetDigest)}).`,
    );
  }
  if (raw.holdoutSealed !== true) {
    throw new Error(
      `WFO_SCORES_HOLDOUT_UNSEALED: holdoutSealed가 true가 아닌 WFO OOS 스코어 파일은 거부됩니다(actual=${String(raw.holdoutSealed)}).`,
    );
  }
  if (
    !Array.isArray(raw.folds) ||
    typeof raw.foldIdByDate !== 'object' ||
    raw.foldIdByDate === null ||
    typeof raw.scoresByDate !== 'object' ||
    raw.scoresByDate === null
  ) {
    throw new Error(`WFO_SCORES_META_MISMATCH: folds/foldIdByDate/scoresByDate 필드가 누락되었습니다(${filePath}).`);
  }
  const scoresByDate: Record<string, Record<string, AiAlphaScoreEntry>> = {};
  for (const [dateIso, dayMap] of Object.entries(raw.scoresByDate)) {
    const outDay: Record<string, AiAlphaScoreEntry> = {};
    for (const [code, tup] of Object.entries(dayMap)) {
      outDay[code] = {
        alphaScore: tup[0],
        metaWinProb: tup[1],
        regimeProbs: [tup[2], tup[3], tup[4]],
      };
    }
    scoresByDate[dateIso] = outDay;
  }
  return {
    mode: 'foldOosScores',
    folds: raw.folds,
    foldIdByDate: raw.foldIdByDate,
    scoresByDate,
  };
}

export function buildBaselineMomentum20dStrategy(
  track: AiAlphaTrack,
  topK: number,
  maxWeight: number,
  tranchesCount: number,
  noTradeBufferBps: number,
  membershipByQuarterTrack: ReadonlyMap<string, ReadonlySet<string>>,
  minPitAdv20Won = 0,
): MultiAssetStrategyDefinition {
  const bufferAbs = noTradeBufferBps * 1e-4;
  const advSuffix = minPitAdv20Won > 0 ? `_adv${Math.round(minPitAdv20Won / 100_000_000)}` : '';
  const advLabel =
    minPitAdv20Won > 0
      ? `, PIT ADV20>=${Math.round(minPitAdv20Won / 100_000_000)}억`
      : ', 무필터 참고(생존편향 유의)';
  return {
    id: `baseline_mom20d_${track}${advSuffix}`,
    label: `baselineMomentum20d (${track}, top${topK}, tr${tranchesCount}${advLabel})`,
    axis: track === 'krx_stock_s' ? 'expB_stock_hybrid' : 'expA_etf_master',
    tierScope: track === 'krx_stock_s' ? 'STOCK' : 'B',
    allowsLeverageAndInverse: false,
    createRunner: () => {
      const tranches: Record<string, number>[] = Array.from({ length: tranchesCount }, () => ({}));
      let prevWeights: Record<string, number> = {};
      let dayCounter = 0;

      return (ctx: MorningDecisionContext) => {
        if (!ctx.prevDate) return { openTargetWeights: null };
        const prevIso = normalizeAdapterIsoDate(ctx.prevDate, 'ctx.prevDate');
        const quarterKey = `${isoDateToQuarter(prevIso)}|${track}`;
        const activeMembers = membershipByQuarterTrack.get(quarterKey);
        if (!activeMembers || activeMembers.size === 0) {
          return { openTargetWeights: null };
        }

        const entries: { code: string; score: number }[] = [];
        for (const code of ctx.eligibleCodes) {
          if (!activeMembers.has(code)) continue;
          const h = ctx.history(code);
          if (minPitAdv20Won > 0) {
            const adv20 = h?.medianTradingValue(20) ?? null;
            if (adv20 === null || adv20 < minPitAdv20Won) continue;
          }
          const ret20 = h?.returnPct(20) ?? null;
          if (ret20 !== null && Number.isFinite(ret20)) {
            entries.push({ code, score: ret20 });
          }
        }
        const desired = allocateAiAlphaTopK(entries, topK, maxWeight, 1.0);
        tranches[dayCounter % tranchesCount] = desired;
        dayCounter += 1;

        const wTarget: Record<string, number> = {};
        const invT = 1.0 / tranchesCount;
        for (const tr of tranches) {
          for (const [c, w] of Object.entries(tr)) {
            wTarget[c] = (wTarget[c] ?? 0) + w * invT;
          }
        }
        const allCodes = new Set([...Object.keys(prevWeights), ...Object.keys(wTarget)]);
        const wNew: Record<string, number> = {};
        let total = 0;
        for (const c of allCodes) {
          const pw = prevWeights[c] ?? 0;
          const tw = wTarget[c] ?? 0;
          const nw = Math.abs(tw - pw) < bufferAbs ? pw : tw;
          if (nw > 1e-12) {
            wNew[c] = nw;
            total += nw;
          }
        }
        if (total > 1.0) {
          for (const c of Object.keys(wNew)) wNew[c] /= total;
        }
        prevWeights = wNew;
        return { openTargetWeights: wNew };
      };
    },
  };
}

function makeCostConfig(
  capitalWon: number,
  costMultiplier: 1 | 2,
  taxMode: TaxAccountingMode,
): BacktestCostAndTaxConfig {
  return {
    initialCapitalWon: capitalWon,
    feeBps: 2 * costMultiplier,
    slippageBps: 5 * costMultiplier,
    adverseEtfTickRounding: true,
    taxMode,
    enforceAdvCapacityCap: true,
    maxOrderPctOf20dMedianAdv: 1.0,
    minEntry60dMedianAdvWon: 2_000_000_000,
    signalLagDays: 0, // T-1 close signal -> T open execution (executionLagDays = 1)
  };
}

function computeAnnualTurnoverRatio(res: PortfolioSimulationResult): number {
  const nDays = res.equityCurve.length;
  if (nDays === 0) return 0;
  const avgEquity =
    res.equityCurve.reduce((s, p) => s + p.equityWon, 0) / nDays;
  if (avgEquity <= 0) return 0;
  const totalTradedNotional = res.trades
    .filter((t) => t.executionTiming === 'open')
    .reduce((s, t) => s + t.grossNotionalWon, 0);
  // 편도 기준 연환산 (buy + sell) / 2 / avgEquity * (252 / nDays)
  return (totalTradedNotional / (2 * avgEquity)) * (252 / nDays);
}

function summarizeResult(
  res: PortfolioSimulationResult,
  meta: {
    category: StrategyMetricSummary['category'];
    track: AiAlphaTrack | 'all';
    taxMode: TaxAccountingMode;
    costMultiplier: 1 | 2;
    noTradeBufferBps: number | null;
    bmTotalReturnPct: number;
  },
): StrategyMetricSummary {
  return {
    strategyId: res.strategyId,
    label: res.label,
    category: meta.category,
    track: meta.track,
    taxMode: meta.taxMode,
    costMultiplier: meta.costMultiplier,
    noTradeBufferBps: meta.noTradeBufferBps,
    totalReturnPct: Number(res.totalReturnPct.toFixed(4)),
    excessTotalReturnVs069500Pct: Number((res.totalReturnPct - meta.bmTotalReturnPct).toFixed(4)),
    cagrPct: Number(res.cagrPct.toFixed(4)),
    sharpe: Number(res.sharpe.toFixed(4)),
    sortino: Number(res.sortino.toFixed(4)),
    calmar: Number(res.calmar.toFixed(4)),
    maxDrawdownPct: Number(res.maxDrawdownPct.toFixed(4)),
    annualTurnoverRatio: Number(computeAnnualTurnoverRatio(res).toFixed(4)),
    annualTurnoverTradesPerYear: Number(res.annualTurnoverTradesPerYear.toFixed(2)),
    roundTripCount: res.roundTripCount,
    totalFeeWon: Math.round(res.totalFeeWon),
    totalSellTransactionTaxWon: Math.round(res.totalSellTransactionTaxWon),
    totalSlippageWon: Math.round(res.totalSlippageWon),
    totalTaxWon: Math.round(res.totalTaxWon),
    maxExAnte20dAdvPct: Number(res.capacityAudit.maxExAnte20dAdvPct.toFixed(4)),
    exceeds1PctExAnte20dAdvCount: res.capacityAudit.exceeds1PctExAnte20dAdvCount,
    advCapTrimmedOrBlockedOrderCount: res.capacityAudit.advCapTrimmedOrBlockedOrderCount,
    cashFloorViolations: res.cashFloorViolations,
  };
}

function summarizeCombinedAB(
  simA: PortfolioSimulationResult,
  simB: PortfolioSimulationResult,
  taxMode: TaxAccountingMode,
  costMultiplier: 1 | 2,
  bmTotalReturnPct: number,
): StrategyMetricSummary {
  const n = Math.min(simA.equityCurve.length, simB.equityCurve.length);
  const startEq = simA.startEquityWon + simB.startEquityWon;
  let peak = startEq;
  let mdd = 0;
  const dailyRets: number[] = [];
  let prevEq = startEq;
  for (let i = 0; i < n; i += 1) {
    const eq = simA.equityCurve[i].equityWon + simB.equityCurve[i].equityWon;
    if (eq > peak) peak = eq;
    const dd = (1 - eq / peak) * 100;
    if (dd > mdd) mdd = dd;
    if (i > 0 && prevEq > 0) dailyRets.push(eq / prevEq - 1);
    prevEq = eq;
  }
  const finalEq = n > 0 ? simA.equityCurve[n - 1].equityWon + simB.equityCurve[n - 1].equityWon : startEq;
  const totalReturnPct = (finalEq / startEq - 1) * 100;
  const cagrPct = n > 0 ? (Math.pow(finalEq / startEq, 252 / n) - 1) * 100 : 0;
  const meanR = dailyRets.length > 0 ? dailyRets.reduce((s, v) => s + v, 0) / dailyRets.length : 0;
  const sd = sampleStd(dailyRets);
  const down = dailyRets.filter((r) => r < 0);
  const downSd = down.length > 0 ? Math.sqrt(down.reduce((s, v) => s + v * v, 0) / dailyRets.length) : 0;
  const sharpe = sd > 1e-12 ? (meanR / sd) * Math.sqrt(252) : 0;
  const sortino = downSd > 1e-12 ? (meanR / downSd) * Math.sqrt(252) : 0;
  const calmar = Math.abs(mdd) > 1e-12 ? cagrPct / Math.abs(mdd) : 0;
  const turn = (computeAnnualTurnoverRatio(simA) + computeAnnualTurnoverRatio(simB)) / 2;

  return {
    strategyId: 'human_ab_50_50',
    label: '실험 AB-50:50 (50% B-5a + 50% A-1B-Pension)',
    category: 'human',
    track: 'all',
    taxMode,
    costMultiplier,
    noTradeBufferBps: null,
    totalReturnPct: Number(totalReturnPct.toFixed(4)),
    excessTotalReturnVs069500Pct: Number((totalReturnPct - bmTotalReturnPct).toFixed(4)),
    cagrPct: Number(cagrPct.toFixed(4)),
    sharpe: Number(sharpe.toFixed(4)),
    sortino: Number(sortino.toFixed(4)),
    calmar: Number(calmar.toFixed(4)),
    maxDrawdownPct: Number(mdd.toFixed(4)),
    annualTurnoverRatio: Number(turn.toFixed(4)),
    annualTurnoverTradesPerYear: Number(
      ((simA.annualTurnoverTradesPerYear + simB.annualTurnoverTradesPerYear) / 2).toFixed(2),
    ),
    roundTripCount: simA.roundTripCount + simB.roundTripCount,
    totalFeeWon: Math.round(simA.totalFeeWon + simB.totalFeeWon),
    totalSellTransactionTaxWon: Math.round(
      simA.totalSellTransactionTaxWon + simB.totalSellTransactionTaxWon,
    ),
    totalSlippageWon: Math.round(simA.totalSlippageWon + simB.totalSlippageWon),
    totalTaxWon: Math.round(simA.totalTaxWon + simB.totalTaxWon),
    maxExAnte20dAdvPct: Number(
      Math.max(simA.capacityAudit.maxExAnte20dAdvPct, simB.capacityAudit.maxExAnte20dAdvPct).toFixed(4),
    ),
    exceeds1PctExAnte20dAdvCount:
      simA.capacityAudit.exceeds1PctExAnte20dAdvCount +
      simB.capacityAudit.exceeds1PctExAnte20dAdvCount,
    advCapTrimmedOrBlockedOrderCount:
      simA.capacityAudit.advCapTrimmedOrBlockedOrderCount +
      simB.capacityAudit.advCapTrimmedOrBlockedOrderCount,
    cashFloorViolations: simA.cashFloorViolations + simB.cashFloorViolations,
  };
}

export function runArena(
  argv: readonly string[] = process.argv.slice(2),
  envAiAlphaDir: string | undefined = process.env.GON_AI_ALPHA_DIR,
): void {
  const args = parseCliArgs(argv, envAiAlphaDir);
  const maxDateExclusiveIso = args.allowHoldoutOnce ? '9999-12-31' : DEFAULT_HOLDOUT_START_DATE;

  console.log(
    `[ai-alpha-arena] 시작: 구간=${args.fromIso}..${args.toIso}, 자본=${args.capitalWon.toLocaleString()}원, Holdout봉인=${!args.allowHoldoutOnce}`,
  );

  // PR #508 M-2: 아티팩트·SHA-256·대칭 lag·WFO 메타·웨어하우스 사전 검증을 모두 통과한 뒤에만 Holdout 마커를 획득한다.
  const artifactsDir = join(args.aiAlphaDir, 'artifacts');
  const stockArtifact: AiAlphaModelArtifactV1 = loadVerifiedAiAlphaArtifact(
    readFileSync(join(artifactsDir, `ai-alpha-v1-krx_stock_s-h${args.stockHorizon}.artifact.json`), 'utf8'),
  );
  const etfArtifact: AiAlphaModelArtifactV1 = loadVerifiedAiAlphaArtifact(
    readFileSync(join(artifactsDir, `ai-alpha-v1-krx_etf_e-h${args.etfHorizon}.artifact.json`), 'utf8'),
  );
  const executionLagDays = assertSymmetricExecutionLagDays([
    { track: stockArtifact.track, executionLagDays: stockArtifact.portfolioPolicy.executionLagDays },
    { track: etfArtifact.track, executionLagDays: etfArtifact.portfolioPolicy.executionLagDays },
  ]);

  const stockScores = loadFoldOosScores(join(args.aiAlphaDir, `wfo-oos-scores-krx_stock_s-h${args.stockHorizon}.json`), {
    track: stockArtifact.track,
    horizonDays: stockArtifact.horizonDays,
    datasetDigest: stockArtifact.datasetDigest,
  });
  const etfScores = loadFoldOosScores(join(args.aiAlphaDir, `wfo-oos-scores-krx_etf_e-h${args.etfHorizon}.json`), {
    track: etfArtifact.track,
    horizonDays: etfArtifact.horizonDays,
    datasetDigest: etfArtifact.datasetDigest,
  });

  assertWarehouseDbPreflight(args.dbPath);

  // PR #508 M-1: 마커를 `--out-path`가 아닌 정규 `args.aiAlphaDir` 고정 경로에 원자 생성한다.
  if (args.allowHoldoutOnce) {
    acquireHoldoutOnceMarker(args.aiAlphaDir, {
      fromIso: args.fromIso,
      toIso: args.toIso,
      outPath: args.outPath,
      datasetDigests: {
        krx_stock_s: stockArtifact.datasetDigest,
        krx_etf_e: etfArtifact.datasetDigest,
      },
    });
  }

  const tape = loadWarehouseTape(args.dbPath, maxDateExclusiveIso, {
    toIso: args.toIso,
    allowHoldout: args.allowHoldoutOnce,
  });
  console.log(
    `[ai-alpha-arena] 웨어하우스 적재: 달력=${tape.calendarDates.length}일, 주식=${tape.stockCodes.length}종, ETF=${tape.etfCodes.length}종`,
  );

  const evalFrom = isoToCompact(args.fromIso);
  const evalTo = isoToCompact(args.toIso);
  const allCodes = [...tape.stockCodes, ...tape.etfCodes];
  const top40StockCodes = FROZEN_2022_TOP40_STOCK_SPECS.map((s) => s.code).filter((c) =>
    tape.assetsByCode.has(c),
  );
  const pensionEtfCodes = tape.etfCodes;

  const bmStrategy = buildSingleAssetBuyAndHoldStrategy('069500', '069500 B&H (KODEX 200)', 'A');
  const makeExpB5a = (phaseOffset = 0) =>
    buildZeroSnoopingLargeCapStockHybridStrategy(
      phaseOffset === 0 ? 'human_exp_b5a' : `human_exp_b5a_p${phaseOffset}`,
      '실험 B-5a (069500>SMA60 · Top40 대형주 · Top4 · 주간5일)',
      tape.assetsByCode,
      top40StockCodes,
      [],
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 4,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        defensiveMode: 'cash_only',
        concentrateAvailableWinners: false,
        requireDomesticIndexBullForStocks: true,
        rebalancePhaseOffset: phaseOffset,
      },
    );
  const makeExpA1b = (phaseOffset = 0) =>
    buildZeroSnoopingMasterEtfMomentumStrategy(
      phaseOffset === 0 ? 'human_exp_a1b_pension' : `human_exp_a1b_pension_p${phaseOffset}`,
      '실험 A-1B-Pension (실물1x ETF · 20/60/120 · SMA60 · Top2 · 주간5일)',
      tape.assetsByCode,
      pensionEtfCodes,
      {
        baseLookbackDays: 20,
        trendSmaDays: 60,
        topN: 2,
        rebalanceEveryDays: 5,
        rolling60dMinAdvWon: 2_000_000_000,
        tierScope: 'AB',
        allowLeverageAndInverse: false,
        concentrateAvailableWinners: true,
        rebalancePhaseOffset: phaseOffset,
      },
    );

  const momStock = buildBaselineMomentum20dStrategy(
    'krx_stock_s',
    stockArtifact.portfolioPolicy.topK,
    stockArtifact.portfolioPolicy.maxWeight,
    stockArtifact.portfolioPolicy.tranches,
    stockArtifact.portfolioPolicy.noTradeBufferBps,
    tape.membershipByQuarterTrack,
  );
  const momStockAdv50 = buildBaselineMomentum20dStrategy(
    'krx_stock_s',
    stockArtifact.portfolioPolicy.topK,
    stockArtifact.portfolioPolicy.maxWeight,
    stockArtifact.portfolioPolicy.tranches,
    stockArtifact.portfolioPolicy.noTradeBufferBps,
    tape.membershipByQuarterTrack,
    5_000_000_000,
  );
  const momEtf = buildBaselineMomentum20dStrategy(
    'krx_etf_e',
    etfArtifact.portfolioPolicy.topK,
    etfArtifact.portfolioPolicy.maxWeight,
    etfArtifact.portfolioPolicy.tranches,
    etfArtifact.portfolioPolicy.noTradeBufferBps,
    tape.membershipByQuarterTrack,
  );

  const makeAiStock = (bufferBps: number, phaseOffset = 0) =>
    buildAiAlphaMultiAssetAdapter(stockArtifact, stockScores, {
      id: `ai_alpha_krx_stock_s_b${bufferBps}_p${phaseOffset}`,
      label: `AI Alpha (krx_stock_s, buf=${bufferBps}bp)`,
      noTradeBufferBps: bufferBps,
      phaseOffset,
      allowHoldout: args.allowHoldoutOnce,
    }) as MultiAssetStrategyDefinition;

  const makeAiEtf = (bufferBps: number, phaseOffset = 0) =>
    buildAiAlphaMultiAssetAdapter(etfArtifact, etfScores, {
      id: `ai_alpha_krx_etf_e_b${bufferBps}_p${phaseOffset}`,
      label: `AI Alpha (krx_etf_e, buf=${bufferBps}bp)`,
      noTradeBufferBps: bufferBps,
      phaseOffset,
      allowHoldout: args.allowHoldoutOnce,
    }) as MultiAssetStrategyDefinition;

  const runSim = (
    strategy: MultiAssetStrategyDefinition,
    eligibleCodes: readonly string[],
    costMultiplier: 1 | 2,
    taxMode: TaxAccountingMode,
    capitalWon = args.capitalWon,
  ) =>
    runPortfolioSimulation({
      calendarDates: tape.calendarDates,
      assetsByCode: tape.assetsByCode,
      eligibleCodes,
      macro: tape.macro,
      strategy,
      evalFrom,
      evalTo,
      costAndTax: makeCostConfig(capitalWon, costMultiplier, taxMode),
      liquidateAtEnd: true,
    });

  // 1. 기본 1x / 2x Head-to-Head (pretax 기준 + 세제 4모드)
  const headToHead: StrategyMetricSummary[] = [];
  const taxModeMatrix: StrategyMetricSummary[] = [];

  for (const costMult of [1, 2] as const) {
    const bmRes = runSim(bmStrategy, ['069500'], costMult, 'pretax');
    const bmRet = bmRes.totalReturnPct;
    headToHead.push(
      summarizeResult(bmRes, {
        category: 'benchmark',
        track: 'all',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: null,
        bmTotalReturnPct: bmRet,
      }),
    );

    const expBRes = runSim(makeExpB5a(0), allCodes, costMult, 'pretax');
    headToHead.push(
      summarizeResult(expBRes, {
        category: 'human',
        track: 'krx_stock_s',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: null,
        bmTotalReturnPct: bmRet,
      }),
    );

    const expARes = runSim(makeExpA1b(0), allCodes, costMult, 'pretax');
    headToHead.push(
      summarizeResult(expARes, {
        category: 'human',
        track: 'krx_etf_e',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: null,
        bmTotalReturnPct: bmRet,
      }),
    );

    const halfB = runSim(makeExpB5a(0), allCodes, costMult, 'pretax', args.capitalWon / 2);
    const halfA = runSim(makeExpA1b(0), allCodes, costMult, 'pretax', args.capitalWon / 2);
    headToHead.push(summarizeCombinedAB(halfB, halfA, 'pretax', costMult, bmRet));

    const momSRes = runSim(momStock, tape.stockCodes, costMult, 'pretax');
    headToHead.push(
      summarizeResult(momSRes, {
        category: 'baseline',
        track: 'krx_stock_s',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: stockArtifact.portfolioPolicy.noTradeBufferBps,
        bmTotalReturnPct: bmRet,
      }),
    );

    const momSAdv50Res = runSim(momStockAdv50, tape.stockCodes, costMult, 'pretax');
    headToHead.push(
      summarizeResult(momSAdv50Res, {
        category: 'baseline',
        track: 'krx_stock_s',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: stockArtifact.portfolioPolicy.noTradeBufferBps,
        bmTotalReturnPct: bmRet,
      }),
    );

    const momERes = runSim(momEtf, tape.etfCodes, costMult, 'pretax');
    headToHead.push(
      summarizeResult(momERes, {
        category: 'baseline',
        track: 'krx_etf_e',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: etfArtifact.portfolioPolicy.noTradeBufferBps,
        bmTotalReturnPct: bmRet,
      }),
    );

    const aiSRes = runSim(
      makeAiStock(stockArtifact.portfolioPolicy.noTradeBufferBps, 0),
      tape.stockCodes,
      costMult,
      'pretax',
    );
    headToHead.push(
      summarizeResult(aiSRes, {
        category: 'ai',
        track: 'krx_stock_s',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: stockArtifact.portfolioPolicy.noTradeBufferBps,
        bmTotalReturnPct: bmRet,
      }),
    );

    const aiERes = runSim(
      makeAiEtf(etfArtifact.portfolioPolicy.noTradeBufferBps, 0),
      tape.etfCodes,
      costMult,
      'pretax',
    );
    headToHead.push(
      summarizeResult(aiERes, {
        category: 'ai',
        track: 'krx_etf_e',
        taxMode: 'pretax',
        costMultiplier: costMult,
        noTradeBufferBps: etfArtifact.portfolioPolicy.noTradeBufferBps,
        bmTotalReturnPct: bmRet,
      }),
    );
  }

  // 2. 세제 4모드 비교 (1x 마찰)
  const bm1xPretax = headToHead.find((r) => r.strategyId === 'bh_069500' && r.costMultiplier === 1)!;
  for (const taxMode of TAX_MODES) {
    const bmT = runSim(bmStrategy, ['069500'], 1, taxMode);
    taxModeMatrix.push(
      summarizeResult(bmT, {
        category: 'benchmark',
        track: 'all',
        taxMode,
        costMultiplier: 1,
        noTradeBufferBps: null,
        bmTotalReturnPct: bmT.totalReturnPct,
      }),
    );
    for (const [id, strat, codes, cat, trk, buf] of [
      ['human_exp_b5a', makeExpB5a(0), allCodes, 'human', 'krx_stock_s', null],
      ['human_exp_a1b_pension', makeExpA1b(0), allCodes, 'human', 'krx_etf_e', null],
      [
        'ai_alpha_krx_stock_s',
        makeAiStock(stockArtifact.portfolioPolicy.noTradeBufferBps, 0),
        tape.stockCodes,
        'ai',
        'krx_stock_s',
        stockArtifact.portfolioPolicy.noTradeBufferBps,
      ],
      [
        'ai_alpha_krx_etf_e',
        makeAiEtf(etfArtifact.portfolioPolicy.noTradeBufferBps, 0),
        tape.etfCodes,
        'ai',
        'krx_etf_e',
        etfArtifact.portfolioPolicy.noTradeBufferBps,
      ],
    ] as const) {
      const r = runSim(strat, codes, 1, taxMode);
      taxModeMatrix.push({
        ...summarizeResult(r, {
          category: cat,
          track: trk,
          taxMode,
          costMultiplier: 1,
          noTradeBufferBps: buf,
          bmTotalReturnPct: bmT.totalReturnPct,
        }),
        strategyId: id,
      });
    }
  }

  // 3. No-Trade Buffer 민감도 (0, 100, 200, 300, 500 bp)
  const bm2xPretax = headToHead.find((r) => r.strategyId === 'bh_069500' && r.costMultiplier === 2)!;
  const bufferSensitivity: BufferSensitivityRow[] = [];
  for (const track of ['krx_stock_s', 'krx_etf_e'] as const) {
    const codes = track === 'krx_stock_s' ? tape.stockCodes : tape.etfCodes;
    const makeAi = track === 'krx_stock_s' ? makeAiStock : makeAiEtf;
    for (const buf of args.buffersBps) {
      const r1 = runSim(makeAi(buf, 0), codes, 1, 'pretax');
      const r2 = runSim(makeAi(buf, 0), codes, 2, 'pretax');
      bufferSensitivity.push({
        track,
        bufferBps: buf,
        totalReturn1xPct: Number(r1.totalReturnPct.toFixed(4)),
        cagr1xPct: Number(r1.cagrPct.toFixed(4)),
        sharpe1x: Number(r1.sharpe.toFixed(4)),
        calmar1x: Number(r1.calmar.toFixed(4)),
        mdd1xPct: Number(r1.maxDrawdownPct.toFixed(4)),
        annualTurnover1xRatio: Number(computeAnnualTurnoverRatio(r1).toFixed(4)),
        totalReturn2xPct: Number(r2.totalReturnPct.toFixed(4)),
        excess2xVs069500Pct: Number((r2.totalReturnPct - bm2xPretax.totalReturnPct).toFixed(4)),
        sharpe2x: Number(r2.sharpe.toFixed(4)),
        calmar2x: Number(r2.calmar.toFixed(4)),
      });
    }
  }

  // 4. 5요일/위상 오프셋(0..4) 분포
  const phaseDispersion: PhaseDispersionRow[] = [];
  for (const [id, label, builder, codes] of [
    ['human_exp_b5a', '실험 B-5a', makeExpB5a, allCodes],
    ['human_exp_a1b_pension', '실험 A-1B-Pension', makeExpA1b, allCodes],
    [
      'ai_alpha_krx_stock_s',
      'AI Alpha (krx_stock_s, 5d tranche)',
      (o: number) => makeAiStock(stockArtifact.portfolioPolicy.noTradeBufferBps, o),
      tape.stockCodes,
    ],
    [
      'ai_alpha_krx_etf_e',
      'AI Alpha (krx_etf_e, 5d tranche)',
      (o: number) => makeAiEtf(etfArtifact.portfolioPolicy.noTradeBufferBps, o),
      tape.etfCodes,
    ],
  ] as const) {
    const rets: number[] = [];
    for (let o = 0; o < 5; o += 1) {
      rets.push(Number(runSim(builder(o), codes, 1, 'pretax').totalReturnPct.toFixed(4)));
    }
    const minR = Math.min(...rets);
    const maxR = Math.max(...rets);
    phaseDispersion.push({
      strategyId: id,
      label,
      totalReturnsByOffsetPct: rets,
      medianTotalReturnPct: Number(median(rets).toFixed(4)),
      stdTotalReturnPct: Number(sampleStd(rets).toFixed(4)),
      rangeTotalReturnPct: Number((maxR - minR).toFixed(4)),
    });
  }

  const snapshot = {
    schemaVersion: ARENA_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    engine: 'shared/research/alpha-2024-2026-engine.ts (B-group friction)',
    evalFrom: args.fromIso,
    evalTo: args.toIso,
    holdoutSealed: !args.allowHoldoutOnce,
    holdoutStartDate: DEFAULT_HOLDOUT_START_DATE,
    trackPolicy: {
      krx_stock_s: {
        status: 'active',
        promotionEligible: true,
        holdoutEligible: true,
        primaryMomentumBaseline: 'baseline_mom20d_krx_stock_s_adv50',
        gate1aMinIcirDaily: 0.30,
      },
      krx_etf_e: {
        status: 'suspended',
        promotionEligible: false,
        holdoutEligible: false,
        reason: '소유자 item:783 (2026-12-18) 공식 보류: 승격·Holdout 대상 제외',
      },
    },
    initialCapitalWon: args.capitalWon,
    frictionSpec: {
      baseFeeBps: 2,
      baseSlippageBps: 5,
      stockSellTaxBps: 20,
      etfSellTaxBps: 0,
      adverseKrxTickRounding: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 2_000_000_000,
      executionLagDays,
    },
    artifacts: {
      krx_stock_s: {
        artifactId: stockArtifact.artifactId,
        datasetDigest: stockArtifact.datasetDigest,
        trainedThroughDate: stockArtifact.trainedThroughDate,
        wfoFolds: stockScores.folds.length,
        oosScoreDates: Object.keys(stockScores.scoresByDate).length,
      },
      krx_etf_e: {
        artifactId: etfArtifact.artifactId,
        datasetDigest: etfArtifact.datasetDigest,
        trainedThroughDate: etfArtifact.trainedThroughDate,
        wfoFolds: etfScores.folds.length,
        oosScoreDates: Object.keys(etfScores.scoresByDate).length,
      },
    },
    benchmark069500TotalReturn1xPct: bm1xPretax.totalReturnPct,
    benchmark069500TotalReturn2xPct: bm2xPretax.totalReturnPct,
    headToHead,
    taxModeMatrix,
    bufferSensitivity,
    phaseDispersion,
  };

  mkdirSync(dirname(args.outPath), { recursive: true });
  const tmpPath = `${args.outPath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
  renameSync(tmpPath, args.outPath);

  console.log(`\n[ai-alpha-arena] 저장 완료: ${args.outPath}`);
  console.log('\n=== B군 마찰 Head-to-Head (pretax, 1x / 2x) ===');
  for (const costMult of [1, 2] as const) {
    console.log(`\n--- 비용 ${costMult}x (fee=${2 * costMult}bp, slip=${5 * costMult}bp, 주식매도세=20bp) ---`);
    console.log('| 전략 | 총수익(%) | 초과vs069500(%) | CAGR(%) | Sharpe | Calmar | MDD(%) | 연회전율 | ADV>1%위반 |');
    console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const r of headToHead.filter((x) => x.costMultiplier === costMult)) {
      console.log(
        `| ${r.label} | ${r.totalReturnPct.toFixed(2)} | ${r.excessTotalReturnVs069500Pct.toFixed(2)} | ${r.cagrPct.toFixed(2)} | ${r.sharpe.toFixed(3)} | ${r.calmar.toFixed(3)} | ${r.maxDrawdownPct.toFixed(2)} | ${r.annualTurnoverRatio.toFixed(2)}x | ${r.exceeds1PctExAnte20dAdvCount} |`,
      );
    }
  }
  console.log('\n=== No-Trade Buffer 민감도 (pretax) ===');
  console.log('| 트랙 | Buffer(bp) | 1x 수익(%) | 1x Sharpe | 1x MDD(%) | 연회전율 | 2x 수익(%) | 2x 초과vs069500(%) |');
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of bufferSensitivity) {
    console.log(
      `| ${r.track} | ${r.bufferBps} | ${r.totalReturn1xPct.toFixed(2)} | ${r.sharpe1x.toFixed(3)} | ${r.mdd1xPct.toFixed(2)} | ${r.annualTurnover1xRatio.toFixed(2)}x | ${r.totalReturn2xPct.toFixed(2)} | ${r.excess2xVs069500Pct.toFixed(2)} |`,
    );
  }
}

if (
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  runArena();
}
