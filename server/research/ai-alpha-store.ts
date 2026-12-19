/**
 * AI Alpha Engine v1 읽기 전용 아티팩트·Arena 스냅샷·최신 스코어 로더 (`server/research/ai-alpha-store.ts`).
 *
 * - 기본 경로: `~/.local/share/gon-stock03/ai-alpha/` (테스트·서버 마운트 시 `ResearchMountOptions.aiAlphaDir`로 주입;
 *   `server/research/**` 경계 규칙상 `process` 식별자 및 `server/redact.ts` 직접 import를 사용하지 않고
 *   동일 디렉터리의 `redactSecretsAndHostPaths`를 재사용한다).
 * - 경로 탐색(`..`), 심볼릭 링크(`lstatSync` + `O_NOFOLLOW`), 라이브 SQLite(`workspace.sqlite`, `research.sqlite` 등)
 *   접근을 원천 거부한다.
 * - 아티팩트 검증은 반드시 PR #504 M7 단일 진입점 `loadVerifiedAiAlphaArtifact`를 사용한다.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SYNC_UNIVERSE_NAMES } from '../../shared/market-data.ts';
import {
  AI_ALPHA_LATEST_SCORES_SCHEMA,
  MAX_ARTIFACT_JSON_BYTES,
  loadVerifiedAiAlphaArtifact,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaLatestScoresSnapshotV1,
  type AiAlphaModelArtifactV1,
  type AiAlphaTrack,
  type PortfolioPolicyV1,
} from '../../shared/quant/ai-alpha/index.ts';
import { ALPHA_2024_2026_CANDIDATE_SPECS } from '../../shared/research/alpha-2024-2026-universe.ts';
import {
  resolveDefaultForwardPaperLedgerDir,
  resolveSafeForwardLedgerPaths,
  verifyAiAlphaLatestScoresAgainstForwardChain,
} from '../../shared/research/alpha-forward-paper-ledger.ts';
import {
  FROZEN_2022_TOP40_STOCK_SPECS,
  FROZEN_FULL_1X_110_ETF_SPECS,
  ForwardPaperError,
} from '../../shared/research/alpha-forward-paper-types.ts';
import { redactSecretsAndHostPaths } from './rsi-runs-reader.ts';

export const AI_ALPHA_ARTIFACTS_VIEW_SCHEMA = 'ai-alpha-artifacts-view/1' as const;
export const AI_ALPHA_HEAD_TO_HEAD_VIEW_SCHEMA = 'ai-alpha-head-to-head-view/1' as const;
export const AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA = 'ai-alpha-latest-scores-view/1' as const;
export const AI_ALPHA_LATEST_SCORES_FILENAME = 'latest-scores.json' as const;

const MAX_ARTIFACT_DIR_ENTRIES = 64;
const MAX_FILE_CACHE_ENTRIES = 64;
const MAX_SNAPSHOT_JSON_BYTES = MAX_ARTIFACT_JSON_BYTES;
const MAX_REPORT_JSON_BYTES = 4 * 1024 * 1024;
const SAFE_ARTIFACT_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}\.artifact\.json$/;
const FORBIDDEN_DB_SUFFIXES = ['.sqlite', '.sqlite3', '.db', '.sqlite-wal', '.sqlite-shm'];
const FORBIDDEN_DB_BASENAMES = new Set([
  'workspace.sqlite',
  'research.sqlite',
  'account-leases.sqlite',
  'alpha-warehouse.sqlite',
]);
const STRIPPED_HOST_PATH_KEYS = new Set(['artifactPath', 'goldenPath', 'reportPath', 'dbPath', 'outPath']);

/** 안전하지 않은 AI Alpha 경로·파일 접근 거부 오류. */
export class AiAlphaStorePathError extends Error {
  readonly code = 'UNSAFE_AI_ALPHA_PATH' as const;

  constructor(message: string) {
    super(message);
    this.name = 'AiAlphaStorePathError';
  }
}

export interface AiAlphaArtifactMetaEntry {
  readonly fileName: string;
  readonly verified: boolean;
  readonly verificationError: string | null;
  readonly schemaVersion: string | null;
  readonly artifactId: string | null;
  readonly track: AiAlphaTrack | null;
  readonly horizonDays: number | null;
  readonly trainedThroughDate: string | null;
  readonly datasetDigest: string | null;
  readonly featureSpecVersion: string | null;
  readonly featureCount: number | null;
  readonly gbdtBundles: readonly { readonly name: string; readonly kind: string; readonly treeCount: number }[];
  readonly ensembleComponents: readonly { readonly name: string; readonly weight: number }[];
  readonly portfolioPolicy: PortfolioPolicyV1 | null;
  readonly gate1Passed: boolean;
  readonly oosAuditSummary: Readonly<Record<string, unknown>> | null;
  readonly wfoFolds: readonly Readonly<Record<string, unknown>>[];
  readonly weekdayDispersion: Readonly<Record<string, unknown>> | null;
  readonly cpcvPathSharpes: readonly number[];
  readonly dsrDetail: Readonly<Record<string, unknown>> | null;
}

export interface AiAlphaArtifactsView {
  readonly schemaVersion: typeof AI_ALPHA_ARTIFACTS_VIEW_SCHEMA;
  readonly available: boolean;
  readonly count: number;
  readonly truncated: boolean;
  readonly artifacts: readonly AiAlphaArtifactMetaEntry[];
}

export interface AiAlphaHeadToHeadView {
  readonly schemaVersion: typeof AI_ALPHA_HEAD_TO_HEAD_VIEW_SCHEMA;
  readonly available: boolean;
  readonly reason?: string;
  readonly snapshot?: Readonly<Record<string, unknown>>;
}

export interface AiAlphaLatestScoresView {
  readonly schemaVersion: typeof AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA;
  readonly available: boolean;
  readonly reason?: string;
  readonly snapshot?: Readonly<Record<string, unknown>>;
}

/**
 * 종목코드 배열을 공식 KRX 한글 종목명 맵으로 변환하는 읽기 전용 리졸버.
 * - 서버 인프로세스 마스터 조회(`Store.lookupMasterNamesReadOnly`) 등 외부 읽기 전용 소스를 주입받는다.
 * - 호출 실패 시에도 스코어 응답을 깨뜨리지 않고 정적 폴백/코드 단독 표시로 안전 강등한다.
 */
export type AiAlphaSymbolNameResolver = (codes: readonly string[]) => ReadonlyMap<string, string>;

let cachedStaticSymbolNameMap: ReadonlyMap<string, string> | null = null;

/**
 * 저장소 내부 검증 완료 정적 매핑(`DEFAULT_SYNC_UNIVERSE_NAMES`, `FROZEN_2022_TOP40_STOCK_SPECS`,
 * `FROZEN_FULL_1X_110_ETF_SPECS`, `ALPHA_2024_2026_CANDIDATE_SPECS`)으로부터
 * 무디스크·무DB 읽기 전용 종목코드→종목명 폴백 맵을 구성한다.
 */
function getStaticSymbolNameMap(): ReadonlyMap<string, string> {
  if (cachedStaticSymbolNameMap) return cachedStaticSymbolNameMap;
  const map = new Map<string, string>();
  for (const [code, name] of Object.entries(DEFAULT_SYNC_UNIVERSE_NAMES)) {
    const trimmed = name.trim();
    if (trimmed) map.set(code.toUpperCase(), trimmed);
  }
  for (const spec of FROZEN_2022_TOP40_STOCK_SPECS) {
    const code = spec.code.trim().toUpperCase();
    const name = spec.name.trim();
    if (code && name && !map.has(code)) map.set(code, name);
  }
  for (const spec of FROZEN_FULL_1X_110_ETF_SPECS) {
    const code = spec.code.trim().toUpperCase();
    const name = spec.name.trim();
    if (code && name && !map.has(code)) map.set(code, name);
  }
  for (const spec of ALPHA_2024_2026_CANDIDATE_SPECS) {
    const code = spec.code.trim().toUpperCase();
    const name = spec.expectedName.trim();
    if (code && name && !map.has(code)) map.set(code, name);
  }
  cachedStaticSymbolNameMap = map;
  return map;
}

function extractRowCodeForNameLookup(item: Readonly<Record<string, unknown>>): string | null {
  const raw = typeof item.code === 'string' ? item.code : typeof item.symbol === 'string' ? item.symbol : null;
  if (raw === null) return null;
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

function hasResolvedName(item: Readonly<Record<string, unknown>>): boolean {
  return typeof item.name === 'string' && item.name.trim().length > 0;
}

function collectMissingCodesFromScoreArray(rawList: unknown, missingSet: Set<string>): void {
  if (!Array.isArray(rawList)) return;
  for (const item of rawList) {
    if (!isPlainRecord(item)) continue;
    if (hasResolvedName(item)) continue;
    const code = extractRowCodeForNameLookup(item);
    if (code) missingSet.add(code);
  }
}

function applyResolvedNamesToScoreArray(
  rawList: unknown,
  resolvedNames: ReadonlyMap<string, string>,
): { readonly list: unknown; readonly changed: boolean } {
  if (!Array.isArray(rawList)) return { list: rawList, changed: false };
  let changed = false;
  const nextList = rawList.map((item) => {
    if (!isPlainRecord(item) || hasResolvedName(item)) return item;
    const code = extractRowCodeForNameLookup(item);
    if (!code) return item;
    const matched = resolvedNames.get(code);
    if (!matched) return item;
    changed = true;
    return { ...item, name: matched };
  });
  return { list: changed ? nextList : rawList, changed };
}

/**
 * `latest-scores` 스냅샷의 비어 있는 `name` 필드를 읽기 전용 종목명 맵으로 메모리 내에서만 보강한다.
 * - 디스크 파일(`latest-scores.json`) 및 캐시 원본 객체는 절대 변경하지 않는다.
 * - 조회 우선순위: 기존 `row.name` 보존 → 외부 마스터 리졸버(`resolveSymbolNames`) → 정적 KRX 유니버스 폴백.
 * - 조회 불가 코드는 가상 이름을 생성하지 않고 원본 `null`(또는 기존 값)을 그대로 유지한다.
 */
export function enrichLatestScoresSnapshotNames(
  snapshot: Readonly<Record<string, unknown>>,
  resolveSymbolNames?: AiAlphaSymbolNameResolver,
): Readonly<Record<string, unknown>> {
  const missingSet = new Set<string>();
  collectMissingCodesFromScoreArray(snapshot.scores, missingSet);
  collectMissingCodesFromScoreArray(snapshot.observations, missingSet);
  if (isPlainRecord(snapshot.tracks)) {
    for (const trackEntry of Object.values(snapshot.tracks)) {
      if (isPlainRecord(trackEntry)) {
        collectMissingCodesFromScoreArray(trackEntry.scores, missingSet);
      }
    }
  }
  if (missingSet.size === 0) return snapshot;

  const missingCodes = Array.from(missingSet);
  const resolvedNames = new Map<string, string>();
  if (resolveSymbolNames) {
    try {
      const externalMap = resolveSymbolNames(missingCodes);
      for (const code of missingCodes) {
        const candidate = externalMap.get(code) ?? externalMap.get(code.toLowerCase());
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          resolvedNames.set(code, candidate.trim());
        }
      }
    } catch {
      // 외부 읽기 전용 마스터 조회 실패 시 정적 폴백으로 안전 강등한다.
    }
  }

  const staticMap = getStaticSymbolNameMap();
  for (const code of missingCodes) {
    if (resolvedNames.has(code)) continue;
    const fallback = staticMap.get(code);
    if (fallback) {
      resolvedNames.set(code, fallback);
    }
  }

  if (resolvedNames.size === 0) return snapshot;

  let anyChanged = false;
  const nextSnapshot: Record<string, unknown> = { ...snapshot };

  const scoresPatch = applyResolvedNamesToScoreArray(snapshot.scores, resolvedNames);
  if (scoresPatch.changed) {
    nextSnapshot.scores = scoresPatch.list;
    anyChanged = true;
  }

  const obsPatch = applyResolvedNamesToScoreArray(snapshot.observations, resolvedNames);
  if (obsPatch.changed) {
    nextSnapshot.observations = obsPatch.list;
    anyChanged = true;
  }

  if (isPlainRecord(snapshot.tracks)) {
    let tracksChanged = false;
    const nextTracks: Record<string, unknown> = { ...snapshot.tracks };
    for (const [trackKey, trackEntry] of Object.entries(snapshot.tracks)) {
      if (!isPlainRecord(trackEntry)) continue;
      const trackScoresPatch = applyResolvedNamesToScoreArray(trackEntry.scores, resolvedNames);
      if (trackScoresPatch.changed) {
        nextTracks[trackKey] = { ...trackEntry, scores: trackScoresPatch.list };
        tracksChanged = true;
      }
    }
    if (tracksChanged) {
      nextSnapshot.tracks = nextTracks;
      anyChanged = true;
    }
  }

  return anyChanged ? nextSnapshot : snapshot;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** PR #508 M-3: 캐시·응답 객체의 외부 변이를 차단하기 위해 중첩 객체·배열을 재귀 동결한다. */
function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value !== 'object' || value === null) return value;
  const obj = value as unknown as object;
  if (seen.has(obj) || Object.isFrozen(obj)) return value;
  seen.add(obj);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreeze(value[i], seen);
    }
  } else {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

function hasForbiddenDbSegment(targetPath: string): boolean {
  const parts = targetPath.split(/[\\/]+/);
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (FORBIDDEN_DB_BASENAMES.has(lower)) return true;
    for (const suffix of FORBIDDEN_DB_SUFFIXES) {
      if (lower.endsWith(suffix)) return true;
    }
  }
  return false;
}

function hasRawTraversal(rawPath: string): boolean {
  if (rawPath.includes('\0')) return true;
  const segments = rawPath.split(/[\\/]+/);
  return segments.some((seg) => seg === '..');
}

function assertNoSymlinkOnExistingAncestors(absPath: string): void {
  const parsed = path.parse(absPath);
  const rel = absPath.slice(parsed.root.length);
  const parts = rel.split(path.sep).filter((p) => p.length > 0);
  let current = parsed.root;
  for (const part of parts) {
    current = path.join(current, part);
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new AiAlphaStorePathError('심볼릭 링크가 포함된 AI Alpha 경로는 허용되지 않습니다.');
    }
  }
}

/** 기본 AI Alpha 데이터 디렉터리 경로를 반환한다. */
export function resolveDefaultAiAlphaDir(): string {
  return path.join(os.homedir(), '.local', 'share', 'gon-stock03', 'ai-alpha');
}

/**
 * PR #508 M-4: 서버(`server/http.ts`)와 CLI 스크립트 간 `GON_AI_ALPHA_DIR` 해석 단일 공용 헬퍼.
 * - `explicitDir`가 전달되면 `explicitDir`를, 아니면 `envDir`를 우선 사용한다.
 * - 빈 문자열(`""`)·공백 문자열(`"   "`)은 기본값으로 폴백하지 않고 `AiAlphaStorePathError`로 Fail-Closed 거부한다.
 * - 둘 다 `undefined`일 때만 `resolveDefaultAiAlphaDir()`를 반환한다.
 */
export function resolveAiAlphaDirInput(explicitDir?: string, envDir?: string): string {
  return resolveSafeAiAlphaRootDir(explicitDir !== undefined ? explicitDir : envDir);
}

/**
 * AI Alpha 루트 디렉터리를 검증 후 정규화한다.
 * 경로 탐색(`..`), 심볼릭 링크, SQLite DB 파일/경로를 즉시 거부한다.
 */
export function resolveSafeAiAlphaRootDir(overrideDir?: string): string {
  const raw = overrideDir === undefined ? resolveDefaultAiAlphaDir() : overrideDir.trim();
  if (raw.length === 0) {
    throw new AiAlphaStorePathError('AI Alpha 디렉터리 경로가 비어 있습니다.');
  }
  if (hasRawTraversal(raw)) {
    throw new AiAlphaStorePathError('경로 탐색(..) 또는 널 문자는 허용되지 않습니다.');
  }
  const abs = path.resolve(raw);
  if (hasForbiddenDbSegment(abs)) {
    throw new AiAlphaStorePathError('라이브 SQLite 데이터베이스 경로는 허용되지 않습니다.');
  }
  assertNoSymlinkOnExistingAncestors(abs);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AiAlphaStorePathError('AI Alpha 루트 경로는 일반 디렉터리여야 합니다.');
    }
    const real = realpathSync(abs);
    if (real !== abs) {
      throw new AiAlphaStorePathError('실제 경로가 일치하지 않는 AI Alpha 루트는 거부됩니다.');
    }
  }
  return abs;
}

function isStrictlyInsideDir(targetPath: string, baseDir: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const fileCache = new Map<string, unknown>();
let fileCacheHits = 0;
let fileCacheMisses = 0;

/** 테스트·진단용 AI Alpha 스토어 인메모리 캐시 통계를 반환한다. */
export function getAiAlphaStoreCacheStats(): {
  readonly size: number;
  readonly hits: number;
  readonly misses: number;
} {
  return { size: fileCache.size, hits: fileCacheHits, misses: fileCacheMisses };
}

/** 테스트·진단용 AI Alpha 스토어 인메모리 캐시를 초기화한다. */
export function clearAiAlphaStoreCache(): void {
  fileCache.clear();
  fileCacheHits = 0;
  fileCacheMisses = 0;
}

function setFileCacheEntry(key: string, value: unknown): void {
  if (fileCache.has(key)) {
    fileCache.delete(key);
  } else if (fileCache.size >= MAX_FILE_CACHE_ENTRIES) {
    const oldest = fileCache.keys().next().value;
    if (oldest !== undefined) {
      fileCache.delete(oldest);
    }
  }
  fileCache.set(key, value);
}

function statSafeRegularFile(
  baseDir: string,
  fileName: string,
  maxBytes: number,
): { readonly candidate: string; readonly size: number; readonly mtimeMs: number } | null {
  if (
    fileName.length === 0 ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('\0') ||
    fileName === '.' ||
    fileName === '..' ||
    hasForbiddenDbSegment(fileName)
  ) {
    throw new AiAlphaStorePathError('유효하지 않은 파일명입니다.');
  }
  const candidate = path.resolve(baseDir, fileName);
  if (!isStrictlyInsideDir(candidate, baseDir)) {
    throw new AiAlphaStorePathError('디렉터리 경계를 벗어난 파일 접근입니다.');
  }
  const st = lstatSync(candidate, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) {
    throw new AiAlphaStorePathError('심볼릭 링크 파일은 읽을 수 없습니다.');
  }
  if (!st.isFile()) {
    throw new AiAlphaStorePathError('일반 파일만 읽을 수 있습니다.');
  }
  if (st.size > maxBytes) {
    throw new AiAlphaStorePathError(`파일 크기가 상한(${maxBytes} bytes)을 초과했습니다.`);
  }
  return { candidate, size: st.size, mtimeMs: st.mtimeMs };
}

/**
 * 단일 파일 디스크립터(`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`)로 UTF-8 텍스트와 `fstat` 메타를 안전하게 읽는다.
 * 파일이 없으면 `null`을 반환하고, 심볼릭 링크·비정규 파일·크기 초과·경로 이탈은 `AiAlphaStorePathError`를 던진다.
 */
function readSafeRegularFileUtf8WithStat(
  candidate: string,
  maxBytes: number,
): { readonly content: string; readonly size: number; readonly mtimeMs: number } | null {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const flags = fsConstants.O_RDONLY | noFollow | nonBlock;
  let fd: number;
  try {
    fd = openSync(candidate, flags);
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new AiAlphaStorePathError('심볼릭 링크 파일은 읽을 수 없습니다.');
    }
    throw new AiAlphaStorePathError('파일을 안전하게 열 수 없습니다.');
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.isSymbolicLink()) {
      throw new AiAlphaStorePathError('일반 파일만 읽을 수 있습니다.');
    }
    if (fst.size > maxBytes) {
      throw new AiAlphaStorePathError(`파일 크기가 상한(${maxBytes} bytes)을 초과했습니다.`);
    }
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    // 파일이 읽는 도중 커졌는지 1바이트 프로브
    const probe = Buffer.allocUnsafe(1);
    const extra = readSync(fd, probe, 0, 1, null);
    if (extra > 0 && offset >= maxBytes) {
      throw new AiAlphaStorePathError(`파일 크기가 상한(${maxBytes} bytes)을 초과했습니다.`);
    }
    return {
      content: buf.subarray(0, offset).toString('utf8'),
      size: fst.size,
      mtimeMs: fst.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * 경로 + `size` + `mtimeMs` 기반 LRU 캐시(상한 64엔트리)를 거쳐 안전하게 파일을 읽고 파싱한다.
 * 캐시 조회 전 매번 `lstatSync`로 심볼릭 링크·비정규 파일·크기 상한을 검증한다.
 */
function readCachedSafeRegularFile<T>(
  kind: string,
  baseDir: string,
  fileName: string,
  maxBytes: number,
  parse: (raw: string) => T,
): T | null {
  const st = statSafeRegularFile(baseDir, fileName, maxBytes);
  if (!st) return null;
  const statKey = `${kind}\0${st.candidate}\0${st.size}\0${st.mtimeMs}`;
  if (fileCache.has(statKey)) {
    const cached = fileCache.get(statKey) as T;
    setFileCacheEntry(statKey, cached);
    fileCacheHits += 1;
    return cached;
  }
  fileCacheMisses += 1;
  const loaded = readSafeRegularFileUtf8WithStat(st.candidate, maxBytes);
  if (!loaded) return null;
  const parsed = deepFreeze(parse(loaded.content));
  const fdKey = `${kind}\0${st.candidate}\0${loaded.size}\0${loaded.mtimeMs}`;
  setFileCacheEntry(fdKey, parsed);
  return parsed;
}

function sanitizeJsonValue(value: unknown, extraDirs: readonly string[], depth = 0): unknown {
  if (depth > 32) return '[TRUNCATED]';
  if (typeof value === 'string') {
    return redactSecretsAndHostPaths(value, extraDirs);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, extraDirs, depth + 1));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (STRIPPED_HOST_PATH_KEYS.has(key)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = sanitizeJsonValue(value[key], extraDirs, depth + 1);
    }
    return out;
  }
  return null;
}

function extractGate1Passed(artifact: AiAlphaModelArtifactV1): boolean {
  const summary = artifact.oosAuditSummary;
  if (summary.gate1Passed === true) return true;
  const kc = summary.killCriteria;
  if (isPlainRecord(kc) && kc.overallGate1 === 'PASS') return true;
  return false;
}

function readSiblingReportSummary(
  artifactsDir: string,
  artifactFileName: string,
  extraDirs: readonly string[],
): {
  wfoFolds: readonly Readonly<Record<string, unknown>>[];
  weekdayDispersion: Readonly<Record<string, unknown>> | null;
  cpcvPathSharpes: readonly number[];
  dsrDetail: Readonly<Record<string, unknown>> | null;
} {
  const reportFileName = artifactFileName.replace(/\.artifact\.json$/, '.report.json');
  const empty = EMPTY_REPORT_SUMMARY;
  try {
    const cached = readCachedSafeRegularFile(
      'report',
      artifactsDir,
      reportFileName,
      MAX_REPORT_JSON_BYTES,
      (raw) => {
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainRecord(parsed)) {
          return empty;
        }
        const wfoFolds = Array.isArray(parsed.wfoFolds)
          ? parsed.wfoFolds
              .filter((item): item is Record<string, unknown> => isPlainRecord(item))
              .map((item) => sanitizeJsonValue(item, extraDirs) as Readonly<Record<string, unknown>>)
          : [];
        const weekdayDispersion = isPlainRecord(parsed.weekdayDispersion)
          ? (sanitizeJsonValue(parsed.weekdayDispersion, extraDirs) as Readonly<Record<string, unknown>>)
          : null;
        const cpcvPathSharpes = Array.isArray(parsed.cpcvPathSharpes)
          ? parsed.cpcvPathSharpes.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
          : [];
        const dsrDetail = isPlainRecord(parsed.dsrDetail)
          ? (sanitizeJsonValue(parsed.dsrDetail, extraDirs) as Readonly<Record<string, unknown>>)
          : null;
        return { wfoFolds, weekdayDispersion, cpcvPathSharpes, dsrDetail };
      },
    );
    return cached ?? empty;
  } catch {
    return empty;
  }
}

/**
 * 등록된 AI Alpha 아티팩트 목록·무결성 검증 상태·경량 메타·WFO 폴드 요약을 반환한다.
 * (수만 개 트리 배열·선형 가중치·심볼릭 AST는 응답에서 제외한다.)
 */
export function readAiAlphaArtifactsView(overrideDir?: string): AiAlphaArtifactsView {
  const rootDir = resolveSafeAiAlphaRootDir(overrideDir);
  const artifactsDir = path.resolve(rootDir, 'artifacts');
  if (!isStrictlyInsideDir(artifactsDir, rootDir)) {
    throw new AiAlphaStorePathError('artifacts 디렉터리 경계가 유효하지 않습니다.');
  }
  const st = lstatSync(artifactsDir, { throwIfNoEntry: false });
  if (!st) {
    return {
      schemaVersion: AI_ALPHA_ARTIFACTS_VIEW_SCHEMA,
      available: false,
      count: 0,
      truncated: false,
      artifacts: [],
    };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new AiAlphaStorePathError('artifacts 경로는 심볼릭 링크가 아닌 일반 디렉터리여야 합니다.');
  }

  const fileNames: string[] = [];
  const dir = opendirSync(artifactsDir);
  let enumerated = 0;
  let truncated = false;
  try {
    while (true) {
      const entry = dir.readSync();
      if (!entry) break;
      if (enumerated >= MAX_ARTIFACT_DIR_ENTRIES) {
        truncated = true;
        break;
      }
      enumerated += 1;
      if (SAFE_ARTIFACT_FILENAME_RE.test(entry.name)) {
        fileNames.push(entry.name);
      }
    }
  } finally {
    dir.closeSync();
  }
  fileNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const extraDirs = [rootDir, artifactsDir];
  const entries: AiAlphaArtifactMetaEntry[] = [];

  for (const fileName of fileNames) {
    try {
      const core = readCachedSafeRegularFile(
        'artifact',
        artifactsDir,
        fileName,
        MAX_ARTIFACT_JSON_BYTES,
        (raw) => {
          const artifact = loadVerifiedAiAlphaArtifact(raw);
          return {
            fileName,
            verified: true as const,
            verificationError: null,
            schemaVersion: artifact.schemaVersion,
            artifactId: artifact.artifactId,
            track: artifact.track,
            horizonDays: artifact.horizonDays,
            trainedThroughDate: artifact.trainedThroughDate,
            datasetDigest: artifact.datasetDigest,
            featureSpecVersion: artifact.featureSpecVersion,
            featureCount: artifact.featureNames.length,
            gbdtBundles: artifact.gbdtTrees.map((b) => ({
              name: b.name,
              kind: b.kind,
              treeCount: b.trees.length,
            })),
            ensembleComponents: artifact.ensemblePolicy.components.map((c) => ({
              name: c.name,
              weight: c.weight,
            })),
            portfolioPolicy: artifact.portfolioPolicy,
            gate1Passed: extractGate1Passed(artifact),
            oosAuditSummary: sanitizeJsonValue(artifact.oosAuditSummary, extraDirs) as Readonly<
              Record<string, unknown>
            >,
          };
        },
      );
      if (core === null) continue;
      const sibling = readSiblingReportSummary(artifactsDir, fileName, extraDirs);
      entries.push({
        ...core,
        wfoFolds: sibling.wfoFolds,
        weekdayDispersion: sibling.weekdayDispersion,
        cpcvPathSharpes: sibling.cpcvPathSharpes,
        dsrDetail: sibling.dsrDetail,
      });
    } catch (err) {
      if (err instanceof AiAlphaStorePathError) {
        // 심볼릭 링크 등 위험 파일은 무결성 실패로 노출하되 절대 읽지 않는다.
        entries.push({
          fileName,
          verified: false,
          verificationError: redactSecretsAndHostPaths(err.message, extraDirs),
          schemaVersion: null,
          artifactId: null,
          track: null,
          horizonDays: null,
          trainedThroughDate: null,
          datasetDigest: null,
          featureSpecVersion: null,
          featureCount: null,
          gbdtBundles: [],
          ensembleComponents: [],
          portfolioPolicy: null,
          gate1Passed: false,
          oosAuditSummary: null,
          wfoFolds: [],
          weekdayDispersion: null,
          cpcvPathSharpes: [],
          dsrDetail: null,
        });
        continue;
      }
      const msg = err instanceof Error ? err.message : '아티팩트 검증 실패';
      entries.push({
        fileName,
        verified: false,
        verificationError: redactSecretsAndHostPaths(msg, extraDirs),
        schemaVersion: null,
        artifactId: null,
        track: null,
        horizonDays: null,
        trainedThroughDate: null,
        datasetDigest: null,
        featureSpecVersion: null,
        featureCount: null,
        gbdtBundles: [],
        ensembleComponents: [],
        portfolioPolicy: null,
        gate1Passed: false,
        oosAuditSummary: null,
        wfoFolds: [],
        weekdayDispersion: null,
        cpcvPathSharpes: [],
        dsrDetail: null,
      });
    }
  }

  return deepFreeze({
    schemaVersion: AI_ALPHA_ARTIFACTS_VIEW_SCHEMA,
    available: entries.length > 0,
    count: entries.length,
    truncated,
    artifacts: entries,
  });
}

/**
 * 최신 Head-to-Head Arena 스냅샷(`head-to-head-latest.json`)을 읽기 전용으로 반환한다.
 */
export function readAiAlphaHeadToHeadView(overrideDir?: string): AiAlphaHeadToHeadView {
  const rootDir = resolveSafeAiAlphaRootDir(overrideDir);
  try {
    const snapshot = readCachedSafeRegularFile(
      'head-to-head',
      rootDir,
      'head-to-head-latest.json',
      MAX_SNAPSHOT_JSON_BYTES,
      (raw) => {
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainRecord(parsed)) {
          return { invalid: true as const };
        }
        return {
          invalid: false as const,
          value: sanitizeJsonValue(parsed, [rootDir]) as Readonly<Record<string, unknown>>,
        };
      },
    );
    if (snapshot === null) {
      return {
        schemaVersion: AI_ALPHA_HEAD_TO_HEAD_VIEW_SCHEMA,
        available: false,
        reason: 'head-to-head-latest.json이 아직 생성되지 않았습니다.',
      };
    }
    if (snapshot.invalid) {
      return {
        schemaVersion: AI_ALPHA_HEAD_TO_HEAD_VIEW_SCHEMA,
        available: false,
        reason: 'head-to-head-latest.json 형식이 올바르지 않습니다.',
      };
    }
    return deepFreeze({
      schemaVersion: AI_ALPHA_HEAD_TO_HEAD_VIEW_SCHEMA,
      available: true,
      snapshot: snapshot.value,
    });
  } catch (err) {
    if (err instanceof AiAlphaStorePathError) throw err;
    if (err instanceof ForwardPaperError && err.code === 'UNSAFE_LEDGER_PATH') {
      throw new AiAlphaStorePathError(err.message);
    }
    return {
      schemaVersion: AI_ALPHA_HEAD_TO_HEAD_VIEW_SCHEMA,
      available: false,
      reason: 'head-to-head-latest.json 파싱에 실패했습니다.',
    };
  }
}

/**
 * 최신 장후 기준 AI 스코어(`latest-scores.json`)를 읽기 전용으로 반환한다.
 * - PR #512 M2 / PR #518 R2 M-1:
 *   1. `forwardPaperDir` 미지정(`undefined`/공백) 시 대시보드 조회(`readAlphaForwardPaperDashboardView`)와 동일하게
 *      `resolveDefaultForwardPaperLedgerDir()`를 읽기 전용 기본 원장 경로로 사용한다(디렉터리·파일 생성 0건).
 *   2. 비-V1 `schemaVersion` 명시 변조는 항상 Fail-Closed 차단하며, 원장 체인이 존재하거나 `ledgerRef`가 존재하는 환경에서는
 *      `schemaVersion` 누락(무버전 레거시 위장) 또한 Fail-Closed 차단한다.
 *   3. 체인 파일이 존재하면 `hasLedgerRef` 여부와 무관하게 모든 V1 파일에 `verifyAiAlphaLatestScoresAgainstForwardChain`을 실행해
 *      `ledgerRef` 키 삭제 우회(`LATEST_SCORES_LEDGER_REF_MISSING`)와 본문 해시 불일치(`LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH`)를 차단한다.
 *   4. `ledgerRef`가 존재하는데 대상 원장 체인 파일이 부재한 경우에도 Fail-Closed(`available: false`)로 차단한다.
 */
export function readAiAlphaLatestScoresView(
  overrideDir?: string,
  forwardPaperDir?: string,
  resolveSymbolNames?: AiAlphaSymbolNameResolver,
): AiAlphaLatestScoresView {
  const rootDir = resolveSafeAiAlphaRootDir(overrideDir);
  const effectiveForwardPaperDir =
    typeof forwardPaperDir === 'string' && forwardPaperDir.trim().length > 0
      ? forwardPaperDir.trim()
      : resolveDefaultForwardPaperLedgerDir();

  try {
    type CachedLatestScoresParseResult =
      | { readonly kind: 'invalid'; readonly reason: string }
      | {
          readonly kind: 'v1';
          readonly hasLedgerRef: boolean;
          readonly value: Readonly<Record<string, unknown>>;
        }
      | {
          readonly kind: 'legacy_unversioned';
          readonly hasLedgerRef: boolean;
          readonly value: Readonly<Record<string, unknown>>;
        };

    const snapshot = readCachedSafeRegularFile<CachedLatestScoresParseResult>(
      'latest-scores',
      rootDir,
      'latest-scores.json',
      MAX_SNAPSHOT_JSON_BYTES,
      (raw) => {
        const parsed: unknown = JSON.parse(raw);
        if (!isPlainRecord(parsed)) {
          return {
            kind: 'invalid',
            reason: 'latest-scores.json 형식이 올바르지 않습니다.',
          };
        }
        if (parsed.schemaVersion !== undefined) {
          if (parsed.schemaVersion !== AI_ALPHA_LATEST_SCORES_SCHEMA) {
            return {
              kind: 'invalid',
              reason: `latest-scores.json schemaVersion이 '${AI_ALPHA_LATEST_SCORES_SCHEMA}'과 일치하지 않습니다.`,
            };
          }
          try {
            const validated = validateAiAlphaLatestScoresSnapshot(parsed);
            return {
              kind: 'v1',
              hasLedgerRef: validated.ledgerRef !== undefined && validated.ledgerRef !== null,
              value: sanitizeJsonValue(parsed, [rootDir]) as Readonly<Record<string, unknown>>,
            };
          } catch {
            return {
              kind: 'invalid',
              reason: 'latest-scores.json 형식이 올바르지 않습니다.',
            };
          }
        }
        return {
          kind: 'legacy_unversioned',
          hasLedgerRef: parsed.ledgerRef !== undefined && parsed.ledgerRef !== null,
          value: sanitizeJsonValue(parsed, [rootDir]) as Readonly<Record<string, unknown>>,
        };
      },
    );
    if (snapshot === null) {
      return {
        schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
        available: false,
        reason: 'latest-scores.json이 아직 생성되지 않았습니다.',
      };
    }
    if (snapshot.kind === 'invalid') {
      return {
        schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
        available: false,
        reason: snapshot.reason,
      };
    }

    const ledgerPaths = resolveSafeForwardLedgerPaths(effectiveForwardPaperDir, {
      ensureDir: false,
    });
    const chainStat = lstatSync(ledgerPaths.chainPath, { throwIfNoEntry: false });
    if (chainStat && (chainStat.isSymbolicLink() || !chainStat.isFile())) {
      throw new AiAlphaStorePathError('전진검증 해시체인 파일이 일반 파일이 아닙니다.');
    }
    const chainExists = Boolean(chainStat);

    if (snapshot.kind === 'legacy_unversioned') {
      if (chainExists || snapshot.hasLedgerRef) {
        return {
          schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
          available: false,
          reason: `전진검증 해시체인 또는 원장 참조(ledgerRef)가 존재하는 환경에서는 '${AI_ALPHA_LATEST_SCORES_SCHEMA}' 정본 스키마 검증이 필수입니다.`,
        };
      }
      return deepFreeze({
        schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
        available: true,
        snapshot: enrichLatestScoresSnapshotNames(snapshot.value, resolveSymbolNames),
      });
    }

    if (chainExists) {
      const verifyRes = verifyAiAlphaLatestScoresAgainstForwardChain({
        ledgerDir: effectiveForwardPaperDir,
        latestScoresFilePath: path.resolve(rootDir, AI_ALPHA_LATEST_SCORES_FILENAME),
      });
      if (!verifyRes.valid) {
        return {
          schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
          available: false,
          reason: `latest-scores.json 해시(snapshotSha256) 또는 원장 참조(ledgerRef)가 전진검증 해시체인과 일치하지 않습니다(${verifyRes.errorCode ?? 'CHAIN_MISMATCH'}).`,
        };
      }
    } else if (snapshot.hasLedgerRef) {
      return {
        schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
        available: false,
        reason:
          'latest-scores.json에 원장 참조(ledgerRef)가 존재하나 전진검증 해시체인 파일을 찾을 수 없습니다.',
      };
    }

    return deepFreeze({
      schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
      available: true,
      snapshot: enrichLatestScoresSnapshotNames(snapshot.value, resolveSymbolNames),
    });
  } catch (err) {
    if (err instanceof AiAlphaStorePathError) throw err;
    if (err instanceof ForwardPaperError && err.code === 'UNSAFE_LEDGER_PATH') {
      throw new AiAlphaStorePathError(err.message);
    }
    return {
      schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
      available: false,
      reason: 'latest-scores.json 파싱에 실패했습니다.',
    };
  }
}

const EMPTY_REPORT_SUMMARY = deepFreeze({
  wfoFolds: [] as readonly Readonly<Record<string, unknown>>[],
  weekdayDispersion: null as Readonly<Record<string, unknown>> | null,
  cpcvPathSharpes: [] as readonly number[],
  dsrDetail: null as Readonly<Record<string, unknown>> | null,
});

/**
 * 확정된 `latest-scores.json` 스냅샷(`ai-alpha-latest-scores/1`)을 검증 후 원자적(temp + fsync + rename)으로 기록한다.
 * - 심볼릭 링크·경로 탐색(`..`)·빈 경로·라이브 DB 경로·비정규 대상 파일을 거부한다.
 * - `NaN`/`Infinity`, 비중 합 초과, `shadowOnly !== true`, 필수 메타데이터 누락 시 Fail-Closed 예외를 던진다.
 */
export function writeAiAlphaLatestScoresAtomic(
  overrideDir: string | undefined,
  snapshot: AiAlphaLatestScoresSnapshotV1,
): { readonly filePath: string; readonly bytes: number; readonly snapshot: AiAlphaLatestScoresSnapshotV1 } {
  const validated = validateAiAlphaLatestScoresSnapshot(snapshot);
  const rootDir = resolveSafeAiAlphaRootDir(overrideDir);
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  const realRoot = realpathSync(rootDir);
  if (realRoot !== rootDir) {
    throw new AiAlphaStorePathError('실제 경로가 일치하지 않는 AI Alpha 루트는 거부됩니다.');
  }

  const targetPath = path.resolve(rootDir, AI_ALPHA_LATEST_SCORES_FILENAME);
  if (!isStrictlyInsideDir(targetPath, rootDir)) {
    throw new AiAlphaStorePathError('latest-scores.json 경로가 AI Alpha 루트를 벗어났습니다.');
  }
  const existing = lstatSync(targetPath, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new AiAlphaStorePathError('심볼릭 링크 또는 비정규 latest-scores.json에는 쓸 수 없습니다.');
  }

  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > MAX_SNAPSHOT_JSON_BYTES) {
    throw new AiAlphaStorePathError(
      `latest-scores.json 크기가 상한(${MAX_SNAPSHOT_JSON_BYTES} bytes)을 초과했습니다.`,
    );
  }

  const tmpName = `.${AI_ALPHA_LATEST_SCORES_FILENAME}.${randomBytes(8).toString('hex')}.tmp`;
  const tmpPath = path.resolve(rootDir, tmpName);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow, 0o600);
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 정리 오류 무시
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // 임시 파일 미존재 시 무시
    }
    throw err;
  }

  return { filePath: targetPath, bytes, snapshot: deepFreeze(validated) };
}
