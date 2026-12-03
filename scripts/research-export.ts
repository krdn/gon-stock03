#!/usr/bin/env node
/**
 * gon-stock03 연구용 외부 봉인 데이터셋 내보내기 CLI (`scripts/research-export.ts`).
 *
 * Node 24 네이티브 erasable TypeScript 직접 실행(`node --no-warnings scripts/research-export.ts ...`)과
 * `npm run typecheck`를 동시에 만족한다.
 *
 * 핵심 보안·위생 불변식:
 * 1. `--out-dir`이 Git 저장소·워크트리·bare Git 저장소·`.git` 관리 디렉터리 내부
 *    (기존 경로·미생성 하위 경로·dangling symlink 및 순환 링크 경유 포함)이면
 *    즉시 `FORBIDDEN_REPO_OUTPUT_DIR` 또는 `FORBIDDEN_SYMLINK_OUTPUT_DIR` 오류로 거부한다.
 * 2. 출력 디렉터리는 `0700`, 생성된 데이터·매니페스트 파일은 `0400` 읽기 전용 권한으로 생성하며,
 *    기존 봉인 파일이 있으면 `--force` 명시 없이는 덮어쓰기를 거부(`OUTPUT_ALREADY_EXISTS`)하고,
 *    `--force` 교체 시에도 기존 파일의 권한을 절대 `0600`으로 풀지 않고 임시 파일(`0400`)→POSIX `renameSync`로만 교체한다.
 * 3. `observed-export` 모드는 `node:sqlite` `DatabaseSync(..., { readOnly: true })` 전용으로
 *    `daily_runs`/`daily_bars`만 읽기 전용 조회하며 품질 실패·부분 수집 run을 `rejectedRuns[]`로 배제하고
 *    단기 종목의 교집합 절단을 방지(`skippedShortCodes[]`)하며 `--codes` 필터를 지원한다.
 */

import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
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

/** 단기 종목 교집합 절단 방지 기본 중첩 일수 비율 (정족수 기준 시계열의 80%). */
export const DEFAULT_MIN_OVERLAP_RATIO = 0.8;

const MAX_SYMLINK_DEPTH = 40;
const INSTRUMENT_CODE_RE = /^[0-9A-Z]{6}$/;

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = realpathSync(path.resolve(path.dirname(__filename), '..'));

/** 표준 오류 코드를 포함하는 내보내기 예외. */
export class ResearchExportError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ResearchExportError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

/** 품질 실패 또는 부분 수집으로 배제된 `daily_runs` 요약. */
export interface RejectedDailyRun {
  runId: string;
  code: string;
  adjustment: 'adjusted' | 'raw';
  qualityState: string | null;
  coverageComplete: boolean | null;
  reasons: string[];
}

/** 외부 봉인 매니페스트 계약. */
export interface SealedBenchmarkManifest {
  schemaVersion: typeof SEALED_MANIFEST_SCHEMA_VERSION;
  mode: 'synthetic-holdout' | 'observed-export';
  datasetKind: DatasetKind;
  datasetId: string;
  datasetSha: string;
  fullInputSha256: string;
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
  skippedShortCodes?: string[];
  rejectedRunCount?: number;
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
  fullInputSha256: string;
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
  datasetSha: string;
  fullInputSha256: string;
  sha256: string;
  assetCount: number;
  tradingDays: number;
  exportedCodes: string[];
  skippedCodes: string[];
  skippedShortCodes: string[];
  rejectedRuns: RejectedDailyRun[];
  sampleSufficiency: ObservedSampleSufficiency;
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

function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

function normalizeFullInputNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ResearchExportError(
      'FULL_INPUT_SHA_INVALID',
      `${label}에 비유한 수치(${String(value)})가 포함되어 있습니다.`,
    );
  }
  return Object.is(value, -0) ? 0 : value;
}

function normalizeOptionalStringField(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ResearchExportError(
      'FULL_INPUT_SHA_INVALID',
      `${label} 필드는 문자열·null·undefined만 허용됩니다(type=${typeof value}).`,
    );
  }
  return value;
}

/**
 * 전체 평가 입력 정규화 SHA-256 해시를 계산한다.
 * - `datasetKind`, `benchmarkCode`, `dates`, 그리고 자산 배열 순서·봉 배열 순서를 보존한
 *   `assets[].{ code, name, sector, isEtf, bars[{ date, open, high, low, close, volume }] }`를
 *   고정 키 순서로 결정론 JSON 직렬화해 SHA-256(64자리 소문자 16진수)을 산출한다.
 * - `rsi/eval/scorer.mjs`의 `computeFullEvaluationInputSha256`와 100% 동일한 정규화 규칙을 유지한다.
 */
export function computeFullEvaluationInputSha256(universe: UniverseSeries): string {
  if (!universe || typeof universe !== 'object' || Array.isArray(universe)) {
    throw new ResearchExportError('FULL_INPUT_SHA_INVALID', '유효한 UniverseSeries 객체가 필요합니다.');
  }
  if (typeof universe.datasetKind !== 'string' || !universe.datasetKind) {
    throw new ResearchExportError('FULL_INPUT_SHA_INVALID', 'universe.datasetKind가 유효하지 않습니다.');
  }
  if (!Array.isArray(universe.dates)) {
    throw new ResearchExportError('FULL_INPUT_SHA_INVALID', 'universe.dates 배열이 필요합니다.');
  }
  if (!Array.isArray(universe.assets)) {
    throw new ResearchExportError('FULL_INPUT_SHA_INVALID', 'universe.assets 배열이 필요합니다.');
  }

  const normalized = {
    datasetKind: universe.datasetKind,
    benchmarkCode: normalizeOptionalStringField(universe.benchmarkCode, 'universe.benchmarkCode'),
    dates: universe.dates.map((d, idx) => {
      if (typeof d !== 'string') {
        throw new ResearchExportError(
          'FULL_INPUT_SHA_INVALID',
          `universe.dates[${idx}]는 문자열이어야 합니다.`,
        );
      }
      return d;
    }),
    assets: universe.assets.map((asset, assetIdx) => {
      if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
        throw new ResearchExportError(
          'FULL_INPUT_SHA_INVALID',
          `universe.assets[${assetIdx}]가 객체가 아닙니다.`,
        );
      }
      if (typeof asset.code !== 'string' || !asset.code) {
        throw new ResearchExportError(
          'FULL_INPUT_SHA_INVALID',
          `universe.assets[${assetIdx}].code가 유효하지 않습니다.`,
        );
      }
      if (typeof asset.isEtf !== 'boolean') {
        throw new ResearchExportError(
          'FULL_INPUT_SHA_INVALID',
          `universe.assets[${assetIdx}].isEtf는 boolean이어야 합니다.`,
        );
      }
      if (!Array.isArray(asset.bars)) {
        throw new ResearchExportError(
          'FULL_INPUT_SHA_INVALID',
          `universe.assets[${assetIdx}].bars 배열이 필요합니다.`,
        );
      }
      return {
        code: asset.code,
        name: normalizeOptionalStringField(asset.name, `universe.assets[${assetIdx}].name`),
        sector: normalizeOptionalStringField(asset.sector, `universe.assets[${assetIdx}].sector`),
        isEtf: asset.isEtf,
        bars: asset.bars.map((bar: Bar, barIdx: number) => {
          const tag = `universe.assets[${assetIdx}](${asset.code}).bars[${barIdx}]`;
          if (!bar || typeof bar !== 'object' || Array.isArray(bar) || typeof bar.date !== 'string') {
            throw new ResearchExportError('FULL_INPUT_SHA_INVALID', `${tag} 형식이 유효하지 않습니다.`);
          }
          return {
            date: bar.date,
            open: normalizeFullInputNumber(bar.open, `${tag}.open`),
            high: normalizeFullInputNumber(bar.high, `${tag}.high`),
            low: normalizeFullInputNumber(bar.low, `${tag}.low`),
            close: normalizeFullInputNumber(bar.close, `${tag}.close`),
            volume: normalizeFullInputNumber(bar.volume, `${tag}.volume`),
          };
        }),
      };
    }),
  };

  return sha256Hex(JSON.stringify(normalized));
}

function isSameOrInside(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * `lstatSync(p, { throwIfNoEntry: false })`와 `readlinkSync` 재귀 해석(순환 링크 감지 포함)으로
 * 아직 생성되지 않은 하위 경로 및 깨진 심볼릭 링크(dangling symlink)까지 실제 물리 대상 경로로 해석한다.
 */
export function resolvePathAllowingNonExistent(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const root = path.parse(abs).root;
  const queue = abs.slice(root.length).split(path.sep).filter(Boolean);

  let current = root;
  let symlinkHops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      current = path.dirname(current);
      continue;
    }

    const candidate = path.join(current, seg);
    let lst;
    try {
      lst = lstatSync(candidate, { throwIfNoEntry: false });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOTDIR') {
        throw new ResearchExportError(
          'INVALID_OUTPUT_DIR',
          `출력 경로의 상위 구성 요소가 디렉터리가 아닙니다: ${candidate}`,
        );
      }
      throw err;
    }

    if (!lst) {
      current = candidate;
      continue;
    }

    if (lst.isSymbolicLink()) {
      symlinkHops += 1;
      if (symlinkHops > MAX_SYMLINK_DEPTH) {
        throw new ResearchExportError(
          'FORBIDDEN_SYMLINK_OUTPUT_DIR',
          `보안 차단: 순환 심볼릭 링크가 감지되었습니다: ${candidate}`,
        );
      }
      const linkTarget = readlinkSync(candidate);
      const resolvedTarget = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.resolve(current, linkTarget);
      const targetRoot = path.parse(resolvedTarget).root;
      const targetSegs = resolvedTarget.slice(targetRoot.length).split(path.sep).filter(Boolean);
      current = targetRoot;
      queue.unshift(...targetSegs);
      continue;
    }

    if (queue.length > 0 && !lst.isDirectory()) {
      throw new ResearchExportError(
        'INVALID_OUTPUT_DIR',
        `출력 경로의 상위 구성 요소가 디렉터리가 아닙니다: ${candidate}`,
      );
    }

    current = candidate;
  }

  return current;
}

/**
 * 경로의 구성 요소 중 타깃이 존재하지 않는 깨진 심볼릭 링크(dangling symlink)가 있는지 검사한다.
 */
function findDanglingSymlinkInPath(absLogicalPath: string): string | null {
  const root = path.parse(absLogicalPath).root;
  const segs = absLogicalPath.slice(root.length).split(path.sep).filter(Boolean);
  let cursor = root;
  for (const seg of segs) {
    cursor = path.join(cursor, seg);
    const lst = lstatSync(cursor, { throwIfNoEntry: false });
    if (!lst) return null;
    if (lst.isSymbolicLink()) {
      const resolved = resolvePathAllowingNonExistent(cursor);
      const targetStat = lstatSync(resolved, { throwIfNoEntry: false });
      if (!targetStat) {
        return cursor;
      }
    }
  }
  return null;
}

/**
 * 디렉터리가 bare Git 저장소(`HEAD` 파일 + `objects/` + `refs/` + `config` 파일) 또는
 * `.git` 관리 디렉터리(워크트리 gitdir 포함)인지 판별한다.
 */
function isBareOrGitAdminDirectory(dirPath: string): boolean {
  const dirStat = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory()) {
    return false;
  }
  if (path.basename(dirPath) === '.git') {
    return true;
  }
  const headStat = lstatSync(path.join(dirPath, 'HEAD'), { throwIfNoEntry: false });
  if (!headStat || !headStat.isFile()) {
    return false;
  }
  const objectsStat = lstatSync(path.join(dirPath, 'objects'), { throwIfNoEntry: false });
  const refsStat = lstatSync(path.join(dirPath, 'refs'), { throwIfNoEntry: false });
  const configStat = lstatSync(path.join(dirPath, 'config'), { throwIfNoEntry: false });
  if (objectsStat?.isDirectory() && refsStat?.isDirectory() && configStat?.isFile()) {
    return true;
  }
  const commonDirStat = lstatSync(path.join(dirPath, 'commondir'), { throwIfNoEntry: false });
  const gitDirStat = lstatSync(path.join(dirPath, 'gitdir'), { throwIfNoEntry: false });
  return Boolean(commonDirStat?.isFile() && gitDirStat?.isFile());
}

/**
 * 지정된 경로 및 모든 조상 디렉터리에서 `.git` 엔트리(일반 저장소/링크 워크트리),
 * bare Git 저장소, `.git` 관리 디렉터리 내부 여부를 탐색한다.
 */
function findNearestGitContainer(startPath: string): string | null {
  let cursor = startPath;
  while (true) {
    const dotGit = path.join(cursor, '.git');
    if (lstatSync(dotGit, { throwIfNoEntry: false }) !== undefined) {
      return cursor;
    }
    if (isBareOrGitAdminDirectory(cursor)) {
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
 * 출력 디렉터리가 Git 저장소/워크트리/bare 저장소/`.git` 내부(또는 그 하위 경로·심볼릭/dangling 링크 경유)가
 * 아님을 강제 검증한다. 저장소 내부 경로는 즉시 `FORBIDDEN_REPO_OUTPUT_DIR`,
 * 심볼릭/깨진 링크 자체는 `FORBIDDEN_SYMLINK_OUTPUT_DIR` 오류로 거부한다.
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

  const danglingLink = findDanglingSymlinkInPath(absLogical);
  if (danglingLink !== null) {
    throw new ResearchExportError(
      'FORBIDDEN_SYMLINK_OUTPUT_DIR',
      `보안 차단: 깨진 심볼릭 링크(dangling symlink) 출력 경로는 허용되지 않습니다: ${danglingLink}`,
    );
  }

  const logicalStat = lstatSync(absLogical, { throwIfNoEntry: false });
  if (logicalStat) {
    if (logicalStat.isSymbolicLink()) {
      throw new ResearchExportError(
        'FORBIDDEN_SYMLINK_OUTPUT_DIR',
        `보안 차단: 심볼릭 링크 출력 디렉터리는 허용되지 않습니다: ${absLogical}`,
      );
    }
    if (!logicalStat.isDirectory()) {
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
 * 봉인 출력 대상 파일의 기존 상태를 `lstatSync(..., { throwIfNoEntry: false })`로 사전 검증한다.
 */
function assertSealedTargetPathReady(filePath: string, force: boolean): void {
  const existingStat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!existingStat) return;
  if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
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
}

/** `writeSealedReadOnlyFile` 파일 시스템 연산 주입 인터페이스(테스트 전용). */
export interface SealedWriteFsOps {
  writeFile?: typeof writeFileSync;
  rename?: typeof renameSync;
}

/**
 * 봉인 파일(`0400`)을 원자적으로 작성한다.
 * - 기존 파일의 퍼미션(`0400`)은 절대 `0600`으로 완화하지 않는다.
 * - 같은 디렉터리에 배타적(`wx`) 임시 파일 작성 → `0400` 권한 설정 → POSIX `renameSync` 원자적 교체만 수행한다.
 * - 임시 파일 작성 또는 교체 실패 시 임시 파일만 `unlinkSync`로 정리하고 기존 봉인 파일은 온전히 보존한다.
 */
export function writeSealedReadOnlyFile(
  filePath: string,
  content: string,
  force: boolean,
  ops: SealedWriteFsOps = {},
): number {
  assertSealedTargetPathReady(filePath, force);

  const dir = path.dirname(filePath);
  const buf = Buffer.from(content, 'utf8');
  const tmpPath = path.join(
    dir,
    `.tmp-sealed-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const writeFn = ops.writeFile ?? writeFileSync;
  const renameFn = ops.rename ?? renameSync;

  try {
    writeFn(tmpPath, buf, { mode: 0o400, flag: 'wx' });
    chmodSync(tmpPath, 0o400);
    renameFn(tmpPath, filePath);
  } catch (err) {
    try {
      const tmpStat = lstatSync(tmpPath, { throwIfNoEntry: false });
      if (tmpStat) {
        unlinkSync(tmpPath);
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

  assertSealedTargetPathReady(dataPath, force);
  assertSealedTargetPathReady(manifestPath, force);

  const universe = createHoldoutBenchmarkUniverse(seed);
  const datasetSha = computeUniverseDatasetSha(universe);
  const fullInputSha256 = computeFullEvaluationInputSha256(universe);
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
    fullInputSha256,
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
    fullInputSha256,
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

/**
 * `--codes` 필터 입력(쉼표 구분 문자열 또는 문자열 배열)을 정규화·검증한다.
 */
export function parseCodesFilter(raw?: string | readonly string[]): string[] | null {
  if (raw === undefined) return null;
  const items = Array.isArray(raw)
    ? raw.flatMap((v) => String(v).split(','))
    : String(raw).split(',');
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const code = item.trim().toUpperCase();
    if (!code) continue;
    if (!INSTRUMENT_CODE_RE.test(code)) {
      throw new ResearchExportError(
        'INVALID_CODES_FILTER',
        `--codes에 유효하지 않은 6자리 종목 코드가 포함되어 있습니다: '${item.trim()}'`,
      );
    }
    if (!seen.has(code)) {
      seen.add(code);
      normalized.push(code);
    }
  }
  if (normalized.length === 0) {
    throw new ResearchExportError(
      'INVALID_CODES_FILTER',
      '--codes 옵션이 비어 있습니다. 쉼표로 구분된 6자리 종목 코드를 지정하세요.',
    );
  }
  return normalized;
}

/**
 * `daily_runs` 행이 품질 통과(`quality.state === 'passed'`) 및 완전 수집 상태
 * (`coverageComplete === true`, `nextDate === null`, `status?.complete === true`)인지 엄격 검증한다.
 */
function inspectRunEligibility(run: RawDailyRunRow): string[] {
  const reasons: string[] = [];
  if (run.quality?.state !== 'passed') {
    reasons.push(`quality_state:${String(run.quality?.state ?? 'missing')}`);
  }
  if (run.coverageComplete !== true) {
    reasons.push('coverage_incomplete');
  }
  if (run.nextDate !== null) {
    reasons.push(run.nextDate === undefined ? 'next_date_missing' : 'partial_next_date_pending');
  }
  if (!run.status || typeof run.status !== 'object' || Array.isArray(run.status)) {
    reasons.push('status_missing');
  } else {
    if (run.status.complete !== true) {
      reasons.push('status_incomplete');
    }
    if (typeof run.status.error === 'string' && run.status.error.trim().length > 0) {
      reasons.push('status_error');
    } else if (run.status.error && typeof run.status.error !== 'string') {
      reasons.push('status_error');
    }
    if (
      typeof run.status.phase === 'string' &&
      ['loading', 'error', 'cancelled', 'failed'].includes(run.status.phase.toLowerCase())
    ) {
      reasons.push(`status_phase:${run.status.phase}`);
    }
  }
  return reasons;
}

/**
 * 모드 2: `workspace.sqlite`에서 `DatabaseSync(..., { readOnly: true })`로만 `daily_runs`/`daily_bars`를
 * 읽어 외부 봉인 디렉터리로 내보내고, `manifest.json` SHA-256과 표본 충분성 진단을 생성한다.
 * - `quality.state !== 'passed'`이거나 부분 수집/미완료 상태인 run은 유일 후보라도 절대 포함하지 않고
 *   `rejectedRuns[]`로 격리하며, 통과 run이 0건이면 `NO_ELIGIBLE_OBSERVED_RUNS` 오류로 실패한다.
 * - 정족수(상위 중앙값) 기준 시계열 대비 중첩 일수가 `minOverlapRatio`(기본 0.8) 미만인 단기 종목은
 *   `skippedShortCodes[]`로 분리해 주력 장기 종목 교집합 급감을 방지한다.
 */
export function exportObservedFromSqlite(options: {
  dbPath: string;
  outDir: string;
  adjustment?: 'adjusted' | 'raw';
  codes?: string | readonly string[];
  minOverlapRatio?: number;
  force?: boolean;
}): ObservedExportSummary {
  const safeOutDir = assertOutsideGitRepository(options.outDir);
  const force = Boolean(options.force);
  const codesList = parseCodesFilter(options.codes);
  const codesFilter = codesList ? new Set(codesList) : null;

  const minOverlapRatio = options.minOverlapRatio ?? DEFAULT_MIN_OVERLAP_RATIO;
  if (
    typeof minOverlapRatio !== 'number' ||
    !Number.isFinite(minOverlapRatio) ||
    minOverlapRatio <= 0 ||
    minOverlapRatio > 1
  ) {
    throw new ResearchExportError(
      'INVALID_MIN_OVERLAP_RATIO',
      `minOverlapRatio는 (0, 1] 범위의 유한 숫자여야 합니다(actual=${String(minOverlapRatio)}).`,
    );
  }

  if (typeof options.dbPath !== 'string' || !options.dbPath.trim()) {
    throw new ResearchExportError('MISSING_DB_PATH', '--db <workspace.sqlite> 경로가 필수입니다.');
  }
  const absDbPath = path.resolve(options.dbPath.trim());
  const dbStat = lstatSync(absDbPath, { throwIfNoEntry: false });
  if (!dbStat) {
    throw new ResearchExportError('DB_NOT_FOUND', `SQLite 원장 파일을 찾을 수 없습니다: ${absDbPath}`);
  }
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new ResearchExportError(
      'DB_NOT_REGULAR_FILE',
      `SQLite 원장 경로는 심볼릭 링크가 아닌 일반 파일이어야 합니다: ${absDbPath}`,
    );
  }

  const dataPath = path.join(safeOutDir, OBSERVED_BENCHMARK_FILE);
  const manifestPath = path.join(safeOutDir, SEALED_MANIFEST_FILE);
  assertSealedTargetPathReady(dataPath, force);
  assertSealedTargetPathReady(manifestPath, force);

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
            masterMap.set(parsed.code.toUpperCase(), parsed);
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
          runs.push({ ...parsed, code: parsed.code.toUpperCase() });
        }
      } catch {
        // 개별 손상 행 무시
      }
    }

    const scopedRuns = codesFilter ? runs.filter((r) => codesFilter.has(r.code)) : runs;
    const hasPassedAdjusted = scopedRuns.some(
      (r) => r.adjustment === 'adjusted' && inspectRunEligibility(r).length === 0,
    );
    const hasAnyAdjusted = scopedRuns.some((r) => r.adjustment === 'adjusted');
    const selectedAdjustment: 'adjusted' | 'raw' =
      options.adjustment ?? (hasPassedAdjusted || hasAnyAdjusted ? 'adjusted' : 'raw');
    const datasetKind: 'observed_daily_adjusted' | 'observed_daily_raw' =
      selectedAdjustment === 'adjusted' ? 'observed_daily_adjusted' : 'observed_daily_raw';

    const matchingRuns = scopedRuns.filter((r) => r.adjustment === selectedAdjustment);
    const barStmt = db.prepare('SELECT date, body FROM daily_bars WHERE run_id = ? ORDER BY date ASC');

    // 품질 통과 + 완전 수집 run만 후보로 수용하고, 미통과·부분 수집 run은 rejectedRuns[]로 격리
    const rejectedRuns: RejectedDailyRun[] = [];
    const bestRunByCode = new Map<string, { run: RawDailyRunRow; bars: Bar[] }>();

    for (const run of matchingRuns) {
      const rejectReasons = inspectRunEligibility(run);
      if (rejectReasons.length > 0) {
        rejectedRuns.push({
          runId: run.id,
          code: run.code,
          adjustment: run.adjustment,
          qualityState: typeof run.quality?.state === 'string' ? run.quality.state : null,
          coverageComplete: typeof run.coverageComplete === 'boolean' ? run.coverageComplete : null,
          reasons: rejectReasons,
        });
        continue;
      }

      const rawBars = barStmt.all(run.id) as Array<{ date: unknown; body: unknown }>;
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

      if (parsedBars.length === 0) {
        rejectedRuns.push({
          runId: run.id,
          code: run.code,
          adjustment: run.adjustment,
          qualityState: run.quality?.state ?? null,
          coverageComplete: run.coverageComplete ?? null,
          reasons: ['no_valid_bars'],
        });
        continue;
      }

      parsedBars.sort((a, b) => a.date.localeCompare(b.date));

      const existing = bestRunByCode.get(run.code);
      if (!existing) {
        bestRunByCode.set(run.code, { run, bars: parsedBars });
        continue;
      }

      const isBetter =
        parsedBars.length > existing.bars.length ||
        (parsedBars.length === existing.bars.length &&
          String(run.to ?? '') > String(existing.run.to ?? '')) ||
        (parsedBars.length === existing.bars.length &&
          String(run.to ?? '') === String(existing.run.to ?? '') &&
          String(run.startedAt ?? '') > String(existing.run.startedAt ?? ''));
      if (isBetter) {
        bestRunByCode.set(run.code, { run, bars: parsedBars });
      }
    }

    if (bestRunByCode.size === 0) {
      throw new ResearchExportError(
        'NO_ELIGIBLE_OBSERVED_RUNS',
        `품질 통과(quality.state === 'passed') 및 완전 수집된 daily_runs 후보가 0건입니다(배제 ${rejectedRuns.length}건, adjustment=${selectedAdjustment}).`,
        { rejectedRuns, adjustment: selectedAdjustment, requestedCodes: codesList },
      );
    }

    // 정족수(상위 중앙값) 기준 시계열 대비 중첩 일수가 기준 미만인 단기 종목은 skippedShortCodes[]로 분리
    const byLenDesc = [...bestRunByCode.keys()].sort((a, b) => {
      const diff = bestRunByCode.get(b)!.bars.length - bestRunByCode.get(a)!.bars.length;
      return diff !== 0 ? diff : a.localeCompare(b);
    });

    const quorumIdx = Math.floor((byLenDesc.length - 1) / 2);
    const quorumLen = bestRunByCode.get(byLenDesc[quorumIdx])!.bars.length;
    const minRequiredOverlapDays = Math.max(1, Math.ceil(quorumLen * minOverlapRatio));

    const anchorCode = byLenDesc[0];
    let commonDateSet = new Set<string>(bestRunByCode.get(anchorCode)!.bars.map((b) => b.date));
    const includedCodes: string[] = [anchorCode];
    const skippedShortCodes: string[] = [];
    const skippedDisjointCodes: string[] = [];

    for (let i = 1; i < byLenDesc.length; i += 1) {
      const code = byLenDesc[i];
      const cDates = new Set<string>(bestRunByCode.get(code)!.bars.map((b) => b.date));
      const overlap = [...commonDateSet].filter((d) => cDates.has(d));
      if (overlap.length === 0) {
        skippedDisjointCodes.push(code);
      } else if (overlap.length < minRequiredOverlapDays) {
        skippedShortCodes.push(code);
      } else {
        commonDateSet = new Set(overlap);
        includedCodes.push(code);
      }
    }

    includedCodes.sort();
    skippedShortCodes.sort();
    skippedDisjointCodes.sort();
    const skippedCodes = [...new Set([...skippedShortCodes, ...skippedDisjointCodes])].sort();
    const commonDates = [...commonDateSet].sort();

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

    const datasetSha = computeUniverseDatasetSha(draftUniverse);
    const finalUniverse: UniverseSeries = { ...draftUniverse, datasetSha };
    const fullInputSha256 = computeFullEvaluationInputSha256(finalUniverse);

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
      fullInputSha256,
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
      skippedShortCodes,
      rejectedRunCount: rejectedRuns.length,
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
      fullInputSha256,
      sha256: dataSha256,
      assetCount: assets.length,
      tradingDays: commonDates.length,
      exportedCodes: includedCodes,
      skippedCodes,
      skippedShortCodes,
      rejectedRuns,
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
        '  node --no-warnings scripts/research-export.ts --mode observed-export --db <workspace.sqlite> --out-dir <외부절대경로> [--adjustment adjusted|raw] [--codes 005930,000660] [--force]',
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
      const hasCodesFlag = argv.includes('--codes');
      const rawCodes = hasCodesFlag ? (getOpt(argv, '--codes') ?? '') : undefined;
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
        codes: rawCodes,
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
    const details = err instanceof ResearchExportError ? err.details : undefined;
    console.error(
      JSON.stringify({
        ok: false,
        code,
        error: message,
        ...(details !== undefined ? { details } : {}),
      }),
    );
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
