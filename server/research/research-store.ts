/**
 * 전략 연구 전용 SQLite 영속 저장소(`server/research/research-store.ts`).
 * - 운영 `workspace.sqlite`와 물리적으로 분리된 `.local/research.sqlite`만 사용한다.
 * - 부팅 시 DB 오픈 전에 `assertIsolatedResearchDbPath` 물리 격리 가드를 선실행하여
 *   동일 경로·심볼릭 링크·부모 디렉터리 심볼릭 링크·하드링크(동일 dev/ino) 충돌을
 *   즉시 `FORBIDDEN_SHARED_WORKSPACE_DB` 예외로 차단한다.
 * - `PromotionStage` SQL CHECK 제약에 실거래 단계 리터럴을 원천 배제한다.
 */
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CORPORATE_ACTION_CROSS_CHECK_REL_TOL,
  CORPORATE_ACTION_RULE_VERSION,
  assertCorporateActionSymbolCode,
  assertStrictIsoCalendarDate,
  checkCorporateActionKrxTradingDay,
  compareAsciiLex,
  computeCorporateActionEventsSha256,
  crossCheckCorporateActionFactors,
  deriveDeterministicCorporateActionEventId,
  isCorporateActionLedgerStatus,
  isValidIsoCalendarDate,
  normalizeToIsoDate,
  resolveActiveCorporateActionEvents,
  validateCorporateActionEvent,
  validateCorporateActionRuleVersion,
  validateCorporateActionSourceUrl,
  type CorporateActionCrossCheckReport,
  type CorporateActionEventRecord,
  type CorporateActionEventType,
  type CorporateActionLedgerCoverage,
  type CorporateActionLedgerStatus,
  type CorporateActionSourceKind,
  type CorporateActionSymbolCoverage,
  type CrossCheckSymbolInput,
} from '../../shared/quant/corporate-actions.ts';
import { computeGenomeId, validateStrategyGenome } from '../../shared/quant/genome.ts';
import { resolveDatasetFamily } from '../../shared/quant/splits.ts';
import type {
  AblationArmId,
  AblationArmResult,
  AblationReport,
  BacktestDataIntegrityVerification,
  BootstrapCi,
  CpcvDiagnosticReport,
  DatasetFamily,
  DatasetKind,
  EvaluationResult,
  ForwardExecutionVerification,
  GuardrailEvidence,
  MetricVector6,
  PairedMetricDiffs,
  PromotionRejectionCode,
  PromotionStage,
  StrategyFamily,
  StrategyGenomeV1,
  WalkForwardReport,
} from '../../shared/quant/types.ts';
import {
  ALLOWED_PROMOTION_STAGES,
  BUDGET_PRESET_ITERATIONS,
  ResearchHttpError,
  assertSafeIdentifier,
  canonicalJsonSha256,
  isPlainObject,
  type ArenaEventEntry,
  type ArenaSessionState,
  type ArenaSpeedMode,
  type ArenaStandingEntry,
  type CompatibleContractDto,
  type ResearchArenaSessionRecord,
  type ResearchBudgetPreset,
  type ResearchCandidateRecord,
  type ResearchDatasetId,
  type ResearchGenomeRecord,
  type ResearchRunCheckpoint,
  type ResearchRunEventRecord,
  type ResearchRunMode,
  type ResearchRunProgress,
  type ResearchRunRecord,
  type ResearchRunState,
  type ResearchRunSummary,
  type ResearchTrialEvidenceSnapshot,
  type ResearchTrialRecord,
  type ResearchTrialStatus,
  type StressMatrixSummary,
} from './types.ts';

/** 기본 무제한 기준선 시드 ID (`rsi/seeds/seed-unconstrained-baseline.json`). */
export const DEFAULT_BASELINE_GENOME_ID =
  '6b9a193c8d0cf9eb7593169a7c1cfc260552f77062dbfd17cf1fbcd075a512dc';

/** 신규 queued 라운드가 lease 획득 전 오판 회수되지 않도록 보호하는 기본 유예 기간(ms). */
export const QUEUED_ORPHAN_GRACE_MS = 30_000;

/** 비차단 SQLite 쓰기 잠금 재시도 기본값(단일 연결 `PRAGMA busy_timeout = 0` + async 백오프). */
export const DEFAULT_DB_BUSY_RETRY_BUDGET_MS = 1_500;
export const DEFAULT_DB_BUSY_INITIAL_BACKOFF_MS = 10;
export const DEFAULT_DB_BUSY_MAX_BACKOFF_MS = 120;
export const DEFAULT_DB_BUSY_RETRY_AFTER_SEC = 2;
const DEFAULT_SYNC_BUSY_TIMEOUT_MS = 5_000;

const MAX_SYMLINK_HOPS = 40;
const SQLITE_SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;
const DB_SIDECAR_ONLY_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEEDS_DIR = path.resolve(MODULE_DIR, '..', '..', 'rsi', 'seeds');

/**
 * 존재하지 않는 하위 경로 및 깨진 심볼릭 링크를 포함해 경로의 물리적 타깃을 재귀 해석한다.
 */
function resolvePhysicalPathWithSymlinks(rawPath: string): string {
  const abs = path.resolve(rawPath);
  const parsedRoot = path.parse(abs).root;
  const queue = abs.slice(parsedRoot.length).split(path.sep).filter(Boolean);

  let current = parsedRoot;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      current = path.dirname(current);
      continue;
    }

    const next = path.join(current, seg);
    const lst = lstatSync(next, { throwIfNoEntry: false });
    if (!lst) {
      current = next;
      continue;
    }

    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new ResearchHttpError(
          500,
          'FORBIDDEN_SHARED_WORKSPACE_DB',
          `FORBIDDEN_SHARED_WORKSPACE_DB: 심볼릭 링크 순환이 감지되었습니다(${next}).`,
        );
      }
      const target = readlinkSync(next);
      const resolvedTarget = path.isAbsolute(target) ? target : path.resolve(current, target);
      const targetRoot = path.parse(resolvedTarget).root;
      const targetSegs = resolvedTarget.slice(targetRoot.length).split(path.sep).filter(Boolean);
      current = targetRoot;
      queue.unshift(...targetSegs);
      continue;
    }

    current = next;
  }

  return current;
}

/**
 * 가장 깊은 실존 조상 디렉터리의 `realpathSync`와 나머지 세그먼트를 결합해 정규화 경로를 산출한다.
 */
function resolveViaExistingAncestorRealpath(absPath: string): string {
  const trailing: string[] = [];
  let cursor = absPath;

  while (true) {
    if (existsSync(cursor)) {
      const realBase = realpathSync(cursor);
      return trailing.length > 0 ? path.join(realBase, ...trailing.reverse()) : realBase;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return absPath;
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

interface ConstituentFileIdentity {
  rawPath: string;
  canonicalPaths: Set<string>;
  inodes: Array<{ dev: number | bigint; ino: number | bigint }>;
}

function inspectConstituentFileIdentity(filePath: string): ConstituentFileIdentity {
  const absPath = path.resolve(filePath);
  const canonicalPaths = new Set<string>([absPath]);
  const inodes: Array<{ dev: number | bigint; ino: number | bigint }> = [];

  const lst = lstatSync(absPath, { throwIfNoEntry: false });
  if (lst?.isSymbolicLink()) {
    const rawTarget = readlinkSync(absPath);
    const directTarget = path.resolve(path.dirname(absPath), rawTarget);
    canonicalPaths.add(directTarget);
    canonicalPaths.add(resolveViaExistingAncestorRealpath(directTarget));
  } else if (lst) {
    inodes.push({ dev: lst.dev, ino: lst.ino });
  }

  const physPath = resolvePhysicalPathWithSymlinks(absPath);
  canonicalPaths.add(physPath);
  canonicalPaths.add(resolveViaExistingAncestorRealpath(physPath));
  canonicalPaths.add(resolveViaExistingAncestorRealpath(absPath));

  try {
    if (existsSync(absPath)) {
      const real = realpathSync(absPath);
      canonicalPaths.add(real);
      const st = statSync(absPath);
      inodes.push({ dev: st.dev, ino: st.ino });
    }
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code === 'ELOOP') {
      throw new ResearchHttpError(
        500,
        'FORBIDDEN_SHARED_WORKSPACE_DB',
        `FORBIDDEN_SHARED_WORKSPACE_DB: 심볼릭 링크 루프가 감지되었습니다(${absPath}).`,
      );
    }
  }

  return { rawPath: absPath, canonicalPaths, inodes };
}

function collectBaseAndSidecarPaths(baseAbsPath: string): string[] {
  const bases = new Set<string>([
    baseAbsPath,
    resolvePhysicalPathWithSymlinks(baseAbsPath),
    resolveViaExistingAncestorRealpath(baseAbsPath),
  ]);
  if (existsSync(baseAbsPath)) {
    try {
      bases.add(realpathSync(baseAbsPath));
    } catch {
      // 깨진 링크는 물리 해석 경로로 이미 포함됨
    }
  }
  const expanded = new Set<string>();
  for (const b of bases) {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      expanded.add(`${b}${suffix}`);
    }
  }
  return [...expanded];
}

const SQLITE_FILE_URI_PREFIX_RE = /^\s*file:/i;

/**
 * SQLite 비지원 `file:` URI 입력(선행 공백·대소문자 무관)을 거부한다.
 * `path.resolve`로 CWD 하위에 리터럴 `file:...` 파일이 생성되는 오작동을 원천 차단한다.
 */
export function assertSupportedSqliteDbPathInput(
  rawPath: string,
  fieldName = 'researchDbPath',
): void {
  if (SQLITE_FILE_URI_PREFIX_RE.test(rawPath)) {
    throw new ResearchHttpError(
      400,
      'INVALID_DB_PATH',
      `비지원 file: URI 형식 경로(${fieldName})는 사용할 수 없습니다. 정규 파일 시스템 경로 또는 ':memory:'를 지정하세요.`,
    );
  }
}

/**
 * `researchDbPath`와 운영 `workspaceDbPath`의 본체 및 모든 SQLite 사이드카(`-wal`, `-shm`, `-journal`)
 * 전체 쌍에 대해 경로 정규화(`lstatSync`/`readlinkSync`/`realpathSync`/조상 `realpathSync`) 및
 * 실존 파일 물리 식별자(`dev`, `ino`) 교차 대조를 수행한다.
 * 어느 한 쌍이라도 충돌하거나 별칭(하드링크·심링크)이면 DB 오픈 전 즉시 `FORBIDDEN_SHARED_WORKSPACE_DB`를 던진다.
 */
export function assertIsolatedResearchDbPath(
  researchDbPath: string,
  workspaceDbPath: string,
  options: { allowDistinctInMemory?: boolean } = {},
): void {
  if (typeof researchDbPath !== 'string' || researchDbPath.trim().length === 0) {
    throw new ResearchHttpError(
      500,
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      'FORBIDDEN_SHARED_WORKSPACE_DB: 유효한 researchDbPath가 필요합니다.',
    );
  }
  if (typeof workspaceDbPath !== 'string' || workspaceDbPath.trim().length === 0) {
    throw new ResearchHttpError(
      500,
      'FORBIDDEN_SHARED_WORKSPACE_DB',
      'FORBIDDEN_SHARED_WORKSPACE_DB: 유효한 workspaceDbPath가 필요합니다.',
    );
  }

  assertSupportedSqliteDbPathInput(researchDbPath, 'researchDbPath');
  assertSupportedSqliteDbPathInput(workspaceDbPath, 'workspaceDbPath');

  const trimR = researchDbPath.trim();
  const trimW = workspaceDbPath.trim();

  if (trimR === ':memory:' || trimW === ':memory:') {
    if (trimR === trimW && !options.allowDistinctInMemory) {
      throw new ResearchHttpError(
        500,
        'FORBIDDEN_SHARED_WORKSPACE_DB',
        'FORBIDDEN_SHARED_WORKSPACE_DB: researchDbPath와 workspaceDbPath가 동일한 메모리 경로를 공유할 수 없습니다.',
      );
    }
    return;
  }

  const absR = path.resolve(trimR);
  const absW = path.resolve(trimW);

  const rDescriptors = collectBaseAndSidecarPaths(absR).map((p) =>
    inspectConstituentFileIdentity(p),
  );
  const wDescriptors = collectBaseAndSidecarPaths(absW).map((p) =>
    inspectConstituentFileIdentity(p),
  );

  for (const dR of rDescriptors) {
    for (const dW of wDescriptors) {
      for (const pR of dR.canonicalPaths) {
        if (dW.canonicalPaths.has(pR)) {
          throw new ResearchHttpError(
            500,
            'FORBIDDEN_SHARED_WORKSPACE_DB',
            `FORBIDDEN_SHARED_WORKSPACE_DB: 연구 DB 또는 사이드카(${dR.rawPath})가 운영 workspace DB 또는 사이드카(${dW.rawPath})와 충돌합니다.`,
          );
        }
      }

      for (const idR of dR.inodes) {
        for (const idW of dW.inodes) {
          if (idR.dev === idW.dev && idR.ino === idW.ino) {
            throw new ResearchHttpError(
              500,
              'FORBIDDEN_SHARED_WORKSPACE_DB',
              `FORBIDDEN_SHARED_WORKSPACE_DB: 연구 DB 구성 파일(${dR.rawPath})과 운영 workspace DB 구성 파일(${dW.rawPath})이 동일한 물리 inode(dev/ino)를 공유합니다.`,
            );
          }
        }
      }
    }
  }
}

export interface DbFileIdentity {
  readonly absPath: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export interface AsyncDbWriteRetryOptions {
  retryBudgetMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  retryAfterSec?: number;
}

export const ABLATION_STORED_CORRUPT_ERROR_CODE = 'ABLATION_STORED_CORRUPT' as const;

export interface AtomicAblationCasResult {
  persisted: boolean;
  existingAblation: AblationReport | null;
  storedCorrupt: boolean;
}

export type AtomicCandidateInsertResult =
  | { kind: 'committed'; candidate: ResearchCandidateRecord }
  | { kind: 'drift'; lockedTotalTrials: number };

/**
 * SQLite 잠금 경합(`SQLITE_BUSY` / `SQLITE_LOCKED`) 예외 여부를 판별한다.
 */
export function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { errcode?: unknown; code?: unknown; errstr?: unknown; message?: unknown };
  const errcode = typeof rec.errcode === 'number' ? rec.errcode : null;
  if (errcode === 5 || errcode === 6 || errcode === 261 || errcode === 517) {
    return true;
  }
  const text = `${String(rec.errstr ?? '')} ${String(rec.message ?? '')}`.toLowerCase();
  return (
    text.includes('database is locked') ||
    text.includes('database table is locked') ||
    text.includes('sqlite_busy') ||
    text.includes('sqlite_locked')
  );
}

/**
 * 지정 파일 경로의 현재 `{ absPath, dev, ino }` 식별자를 캡처한다(심볼릭 링크·비정규 파일이면 null).
 * - raw FD를 열지 않고 `lstatSync`만 사용하여 Linux POSIX `fcntl` 잠금을 보존한다.
 */
export function captureDbFileIdentity(dbPath: string): DbFileIdentity | null {
  assertSupportedSqliteDbPathInput(dbPath, 'researchDbPath');
  const trimmed = dbPath.trim();
  if (trimmed === ':memory:') return null;
  const absPath = path.resolve(trimmed);
  const lst = lstatSync(absPath, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
    return null;
  }
  return { absPath, dev: lst.dev, ino: lst.ino };
}

/**
 * DB 본체 및 사이드카(`-wal`, `-shm`, `-journal`)의 심볼릭 링크·비정규 파일·물리 격리 위반을 검증한다.
 */
export function assertDbAndSidecarsSafe(absPath: string, workspaceDbPath?: string): void {
  assertSupportedSqliteDbPathInput(absPath, 'researchDbPath');
  if (workspaceDbPath && workspaceDbPath.trim().length > 0) {
    assertIsolatedResearchDbPath(absPath, workspaceDbPath);
  }
  const mainLst = lstatSync(absPath, { throwIfNoEntry: false });
  if (mainLst && (mainLst.isSymbolicLink() || !mainLst.isFile())) {
    throw new ResearchHttpError(
      409,
      'INVALID_DB_PATH',
      '연구 DB 경로가 심볼릭 링크이거나 정규 파일이 아닙니다.',
    );
  }
  for (const suffix of DB_SIDECAR_ONLY_SUFFIXES) {
    const sidecarPath = `${absPath}${suffix}`;
    const sLst = lstatSync(sidecarPath, { throwIfNoEntry: false });
    if (sLst && (sLst.isSymbolicLink() || !sLst.isFile())) {
      throw new ResearchHttpError(
        409,
        'INVALID_DB_PATH',
        `연구 DB 사이드카(${suffix})가 심볼릭 링크이거나 비정상 파일입니다.`,
      );
    }
  }
}

/**
 * raw `openSync`/`closeSync` 없이 `lstatSync`만으로 단일 연결 쓰기 진입 직전
 * 파일 존재·비심볼릭·`dev`/`ino` 일치·물리 격리를 검증한다.
 */
function verifyDbFileForWrite(params: {
  absPath: string;
  workspaceDbPath?: string;
  expectedIdentity: DbFileIdentity | null;
}): DbFileIdentity {
  const { absPath, workspaceDbPath, expectedIdentity } = params;
  assertDbAndSidecarsSafe(absPath, workspaceDbPath);

  const st = lstatSync(absPath, { throwIfNoEntry: false });
  if (!st) {
    throw new ResearchHttpError(
      409,
      'DB_FILE_MISSING',
      '연구 DB 파일이 존재하지 않아 쓰기 트랜잭션을 중단했습니다.',
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ResearchHttpError(
      409,
      'INVALID_DB_PATH',
      '심볼릭 링크이거나 정규 파일이 아닌 경로로는 연구 DB를 기록할 수 없습니다.',
    );
  }
  if (expectedIdentity === null) {
    throw new ResearchHttpError(
      409,
      'DB_IDENTITY_MISMATCH',
      '파일 기반 연구 DB의 기준 식별자(dev/ino)가 없어 쓰기를 거부했습니다.',
    );
  }
  if (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino) {
    throw new ResearchHttpError(
      409,
      'DB_IDENTITY_MISMATCH',
      '연구 DB 파일 식별자(dev/ino)가 초기 기준과 불일치하여 쓰기를 거부했습니다.',
    );
  }
  if (workspaceDbPath && workspaceDbPath.trim() !== ':memory:') {
    const wsStat = lstatSync(path.resolve(workspaceDbPath.trim()), { throwIfNoEntry: false });
    if (wsStat && wsStat.dev === st.dev && wsStat.ino === st.ino) {
      throw new ResearchHttpError(
        409,
        'FORBIDDEN_SHARED_WORKSPACE_DB',
        '연구 DB 파일이 운영 workspace DB와 동일한 inode를 가리킵니다.',
      );
    }
  }
  return { absPath, dev: st.dev, ino: st.ino };
}

/**
 * `BEGIN IMMEDIATE` 직후 경로의 `dev`/`ino` 및 사이드카 심볼릭 링크를 재확인한다.
 */
function assertPathMatchesVerifiedIdentity(
  absPath: string,
  verified: DbFileIdentity,
  workspaceDbPath?: string,
): void {
  assertDbAndSidecarsSafe(absPath, workspaceDbPath);
  const current = lstatSync(absPath, { throwIfNoEntry: false });
  if (
    !current ||
    current.isSymbolicLink() ||
    !current.isFile() ||
    current.dev !== verified.dev ||
    current.ino !== verified.ino
  ) {
    throw new ResearchHttpError(
      409,
      'DB_IDENTITY_MISMATCH',
      '트랜잭션 잠금 획득 시점에 연구 DB 파일이 교체되었거나 삭제되었습니다.',
    );
  }
}

function sleepAbortable(
  ms: number,
  signal?: AbortSignal,
  closeSignal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted || closeSignal?.aborted) {
    return Promise.reject(
      new ResearchHttpError(
        503,
        'SERVICE_CLOSING',
        '연구 서비스가 종료 중이어서 DB 쓰기 재시도를 중단했습니다.',
      ),
    );
  }
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
      closeSignal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(
        new ResearchHttpError(
          503,
          'SERVICE_CLOSING',
          '연구 서비스가 종료 중이어서 DB 쓰기 재시도를 중단했습니다.',
        ),
      );
    };
    // 호출자가 await하는 제한 재시도 타이머이므로 .unref()를 호출하지 않고(독립 프로세스 exit 13 방지)
    // 정상 완료·abort 모두에서 clearTimeout으로 명시 정리한다.
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
    closeSignal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * `AblationReport` 및 `research_genomes` 아티팩트 컬럼 정합성 기준 상수.
 * - 향후 `shared/quant/types.ts`의 `AblationReport`/`PairedMetricDiffs` 필수 필드를 변경하거나
 *   `research_genomes` 테이블의 `*_json` 아티팩트 컬럼을 추가·변경할 때는
 *   반드시 아래 상수, `isValidStoredAblationShape`(`parseStoredAblationRecord` / `serializeValidatedAblationInput`),
 *   그리고 `tests/phase1b-research-worker.test.ts`의 `Test 32` 대칭 검증 매트릭스를 동시에 갱신해야 한다.
 */
export const PAIRED_METRIC_DIFF_KEYS = [
  'cvar95',
  'mdd',
  'cvar95Improvement',
  'mddImprovement',
  'calmar',
  'dsr',
  'netReturn',
] as const;

export const ABLATION_REQUIRED_TOP_LEVEL_KEYS = [
  'seed',
  'bootstrapB',
  'avgBlockLength',
  'arms',
  'eMinusU',
  'eMinusH',
] as const;

export const RESEARCH_GENOMES_ARTIFACT_COLUMNS = [
  'genome_json',
  'latest_metrics_json',
  'ablation_json',
  'guardrail_evidence_json',
  'wfo_json',
  'cpcv_json',
  'stress_json',
] as const;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isValidBootstrapCiShape(value: unknown): value is BootstrapCi {
  if (!isPlainObject(value)) return false;
  if (!isFiniteNumber(value.mean)) return false;
  if (!isFiniteNumber(value.std) || value.std < 0) return false;
  if (!isFiniteNumber(value.ciLow)) return false;
  if (!isFiniteNumber(value.ciHigh)) return false;
  if (typeof value.b !== 'number' || !Number.isSafeInteger(value.b) || value.b < 0) {
    return false;
  }
  if (
    !isFiniteNumber(value.pValueOneSided) ||
    value.pValueOneSided < 0 ||
    value.pValueOneSided > 1
  ) {
    return false;
  }
  return true;
}

function isValidPairedMetricDiffsShape(value: unknown): value is PairedMetricDiffs {
  if (!isPlainObject(value)) return false;
  for (const key of PAIRED_METRIC_DIFF_KEYS) {
    if (!isValidBootstrapCiShape(value[key])) return false;
  }
  return true;
}

function isValidStoredAblationArmShape(
  value: unknown,
  expectedArm: AblationArmId,
): value is AblationArmResult {
  if (!isPlainObject(value)) return false;
  if (value.arm !== expectedArm) return false;
  if (typeof value.genomeId !== 'string' || value.genomeId.trim().length === 0) return false;
  if (
    typeof value.ruleCount !== 'number' ||
    !Number.isSafeInteger(value.ruleCount) ||
    value.ruleCount < 0
  ) {
    return false;
  }
  if (typeof value.unconstrained !== 'boolean') return false;

  if (!isPlainObject(value.simulation)) return false;
  const sim = value.simulation;
  if (typeof sim.frictionVersion !== 'string' || sim.frictionVersion.trim().length === 0) {
    return false;
  }
  if (!isFiniteNumber(sim.initialCapital) || sim.initialCapital <= 0) return false;
  if (!Array.isArray(sim.dates) || sim.dates.length === 0) return false;
  if (!sim.dates.every((d) => typeof d === 'string' && d.trim().length > 0)) return false;
  if (
    !Array.isArray(sim.equityCurve) ||
    sim.equityCurve.length !== sim.dates.length ||
    !sim.equityCurve.every(isFiniteNumber)
  ) {
    return false;
  }
  if (
    !Array.isArray(sim.dailyReturns) ||
    sim.dailyReturns.length === 0 ||
    sim.dailyReturns.length > sim.dates.length ||
    !sim.dailyReturns.every(isFiniteNumber)
  ) {
    return false;
  }
  if (sim.evalStartIndex !== undefined) {
    if (
      typeof sim.evalStartIndex !== 'number' ||
      !Number.isSafeInteger(sim.evalStartIndex) ||
      sim.evalStartIndex < 0 ||
      sim.evalStartIndex >= sim.dates.length ||
      sim.dailyReturns.length !== sim.dates.length - sim.evalStartIndex
    ) {
      return false;
    }
  }
  if (sim.evalDates !== undefined) {
    if (
      !Array.isArray(sim.evalDates) ||
      sim.evalDates.length !== sim.dailyReturns.length ||
      !sim.evalDates.every((d) => typeof d === 'string' && d.trim().length > 0)
    ) {
      return false;
    }
  }

  if (!isPlainObject(value.evaluation) || !isPlainObject(value.evaluation.metrics)) return false;
  const m = value.evaluation.metrics;
  if (
    !isFiniteNumber(m.dsrCumulative) ||
    !isFiniteNumber(m.calmar) ||
    !isFiniteNumber(m.cvar95) ||
    !isFiniteNumber(m.maxDrawdown) ||
    !isFiniteNumber(m.totalReturnPct) ||
    !isFiniteNumber(m.turnover) ||
    typeof m.independentRoundTrips !== 'number' ||
    !Number.isSafeInteger(m.independentRoundTrips) ||
    m.independentRoundTrips < 0
  ) {
    return false;
  }
  return true;
}

function isValidStoredAblationShape(value: unknown): value is AblationReport {
  if (!isPlainObject(value)) return false;
  if (typeof value.seed !== 'string' || value.seed.trim().length === 0) return false;
  if (
    typeof value.bootstrapB !== 'number' ||
    !Number.isSafeInteger(value.bootstrapB) ||
    value.bootstrapB <= 0
  ) {
    return false;
  }
  if (!isFiniteNumber(value.avgBlockLength) || value.avgBlockLength <= 0) {
    return false;
  }
  if (!isPlainObject(value.arms)) return false;
  if (
    !isValidStoredAblationArmShape(value.arms.U, 'U') ||
    !isValidStoredAblationArmShape(value.arms.H, 'H') ||
    !isValidStoredAblationArmShape(value.arms.E, 'E')
  ) {
    return false;
  }
  const simU = value.arms.U.simulation;
  const simH = value.arms.H.simulation;
  const simE = value.arms.E.simulation;
  if (
    simU.dates.length !== simE.dates.length ||
    simH.dates.length !== simE.dates.length ||
    simU.equityCurve.length !== simE.equityCurve.length ||
    simH.equityCurve.length !== simE.equityCurve.length ||
    simU.dailyReturns.length !== simE.dailyReturns.length ||
    simH.dailyReturns.length !== simE.dailyReturns.length
  ) {
    return false;
  }
  if (!isValidPairedMetricDiffsShape(value.eMinusU)) return false;
  if (!isValidPairedMetricDiffsShape(value.eMinusH)) return false;
  return true;
}

function formatUnknownThrownValue(err: unknown): string {
  try {
    if (err instanceof Error) {
      const msg: unknown = err.message;
      return typeof msg === 'string' ? msg : String(msg);
    }
    return String(err);
  } catch {
    return '[unstringifiable thrown value]';
  }
}

/**
 * DB `ablation_json` 컬럼의 단일 공유 파서(콜드 `?immutable=1` · 웜 `ResearchStore` · CAS 패배 재조회 공통).
 * 필수 구조(`seed`, 양의 안전 정수 `bootstrapB`, 유한 양수 `avgBlockLength`, `arms.{U,H,E}`의 `simulation`·`evaluation.metrics`,
 * 및 `eMinusU`/`eMinusH` `BootstrapCi` 유한 수치)를 갖춘 유효한 JSON 객체만 `AblationReport`로 인정하고,
 * SQL `NULL`·빈 문자열·파싱 불가 손상 문자열·비객체 JSON(배열·원시값·문자열 `'null'`)·필수 필드 누락 객체는
 * 일관되게 `null`로 정규화한다.
 */
export function parseStoredAblationRecord(raw: unknown): AblationReport | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidStoredAblationShape(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * DB `guardrail_evidence_json` 컬럼의 단일 공유 파서(유효한 JSON 배열만 인정하고 손상/비배열은 `null`로 정규화).
 */
export function parseStoredGuardrailEvidenceOrNull(raw: unknown): GuardrailEvidence[] | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as GuardrailEvidence[]) : null;
  } catch {
    return null;
  }
}

/**
 * `ablation` 저장 입력의 순수 객체·필수 구조 여부 및 단일 JSON 직렬화 유효성을 트랜잭션 진입 전에 검증한다.
 * 순환 참조, `BigInt`, 예외(비-`Error` 원시값 포함)를 던지는 `toJSON`/getter, 비객체 또는 필수 필드 누락 객체를
 * 반환하는 입력 모두 `400 INVALID_INPUT`으로 변환하며, 반환된 단일 직렬화 문자열을 SQL 바인딩에 재사용해
 * stateful `toJSON` TOCTOU를 원천 차단한다.
 */
function serializeValidatedAblationInput(ablation: unknown): string {
  if (!isPlainObject(ablation)) {
    throw new ResearchHttpError(
      400,
      'INVALID_INPUT',
      'ablation 저장 입력은 null·원시값·배열·비순수 인스턴스가 아닌 일반 객체여야 합니다.',
    );
  }

  let serialized: string | undefined;
  let parsedBack: unknown;
  try {
    serialized = JSON.stringify(ablation);
    if (typeof serialized === 'string') {
      parsedBack = JSON.parse(serialized);
    }
  } catch (err) {
    throw new ResearchHttpError(
      400,
      'INVALID_INPUT',
      `ablation 입력을 유효한 JSON 객체로 직렬화할 수 없습니다: ${formatUnknownThrownValue(err)}`,
    );
  }

  if (typeof serialized !== 'string' || !isValidStoredAblationShape(parsedBack)) {
    throw new ResearchHttpError(
      400,
      'INVALID_INPUT',
      'ablation 직렬화 결과는 필수 스키마(seed, bootstrapB, avgBlockLength, arms.{U,H,E}, eMinusU, eMinusH)를 갖춘 유효한 JSON 객체여야 합니다.',
    );
  }

  return serialized;
}

export interface SqliteFileModeFsOps {
  readonly lstatSync?: typeof lstatSync;
  readonly chmodSync?: typeof chmodSync;
}

/**
 * 신규 생성된 정규 SQLite DB 본체 및 사이드카(`-wal`, `-shm`, `-journal`) 파일의 권한을 `0o600`으로 강화한다.
 *
 * @remarks
 * **[POSIX `fcntl` 레코드 잠금 보존 불변식 — 향후 리팩터링 경고]**
 * Linux 커널의 POSIX `fcntl` 레코드 잠금(`/proc/locks`)은 파일 디스크립터(FD) 단위가 아니라
 * `(프로세스 PID, 물리 inode)` 쌍 단위로 귀속되며, 동일 inode를 가리키는 프로세스 내 **임의의 FD가 단 하나라도
 * `close(fd)`되는 즉시 해당 프로세스가 보유한 SQLite 잠금 전체가 해제**되는 특성이 있다.
 * 따라서 이미 열려 있는 `DatabaseSync` 연결의 잠금을 파괴하지 않도록 별도 raw FD를 여는
 * `openSync` / `fchmodSync` / `closeSync` 패턴으로 **절대 변경해서는 안 되며**, 반드시 경로 기반
 * `lstatSync` + `chmodSync(filePath, 0o600)` 조합만 유지해야 한다.
 *
 * 또한 신규 DB 생성·`DELETE → WAL` 전환 직후 일시적 `-journal` 사이드카가 이미 정리되어
 * `lstatSync` 또는 `chmodSync` 시점에 엔트리가 완전히 소멸한 순수 `ENOENT`만 안전하게 무시한다.
 * `chmodSync` `ENOENT` 직후 새 정규 파일이 재생성된 경합은 제한 횟수(`MAX_TIGHTEN_CHMOD_ENOENT_RETRIES`)만큼
 * `chmodSync(0o600)`를 재시도해 `0o644` 방치를 막고, 상한 초과 경합·심볼릭 링크(깨진 심볼릭 링크 치환 포함)·
 * 비정규 파일·권한 오류(`EACCES`/`EPERM`) 등 보안·시스템 실패는 절대 삼키지 않고 즉시 예외를 전파한다.
 */
const MAX_TIGHTEN_CHMOD_ENOENT_RETRIES = 2;

export function tightenRegularSqliteFileMode(
  filePath: string,
  fsOps?: SqliteFileModeFsOps,
): void {
  const lstatFn = fsOps?.lstatSync ?? lstatSync;
  const chmodFn = fsOps?.chmodSync ?? chmodSync;

  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatFn(filePath, { throwIfNoEntry: false });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (!lst) {
    return;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ResearchHttpError(
      409,
      'INVALID_DB_PATH',
      `연구 DB 또는 사이드카 경로(${filePath})가 심볼릭 링크이거나 정규 파일이 아닙니다.`,
    );
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      chmodFn(filePath, 0o600);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
      // chmod(2)는 심볼릭 링크를 따라가므로 깨진(dangling) 심볼릭 링크로 치환된 경우에도 ENOENT가 발생한다.
      // 재확인 시 엔트리가 완전히 사라진 경우(일시적 -journal 정리 등)만 무시하고 잔존 심볼릭 링크/비정규 파일은 차단하며,
      // 새 정규 파일이 재생성된 경합은 제한 횟수만큼 chmod(0o600)를 재시도하고 상한 초과 시 안전 예외로 차단한다.
      let afterLst: ReturnType<typeof lstatSync>;
      try {
        afterLst = lstatFn(filePath, { throwIfNoEntry: false });
      } catch (reprobeErr) {
        if ((reprobeErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return;
        }
        throw reprobeErr;
      }
      if (!afterLst) {
        return;
      }
      if (afterLst.isSymbolicLink() || !afterLst.isFile()) {
        throw new ResearchHttpError(
          409,
          'INVALID_DB_PATH',
          `연구 DB 또는 사이드카 권한 설정 중 심볼릭 링크/비정규 파일 치환이 감지되었습니다(${filePath}).`,
        );
      }
      if (attempt >= MAX_TIGHTEN_CHMOD_ENOENT_RETRIES) {
        throw new ResearchHttpError(
          409,
          'INVALID_DB_PATH',
          `연구 DB 또는 사이드카 권한(0o600) 강화 중 반복적인 파일 재생성 경합(재시도 ${MAX_TIGHTEN_CHMOD_ENOENT_RETRIES}회 초과)이 감지되어 비강화 파일 방치를 차단했습니다(${filePath}).`,
        );
      }
    }
  }
}

export interface ResearchStoreOptions {
  researchDbPath: string;
  workspaceDbPath: string;
  seedsDir?: string;
  maxConcurrentRuns?: number;
  allowDistinctInMemory?: boolean;
  leaseOwner?: string;
  queuedOrphanGraceMs?: number;
  now?: () => number;
}

/** 테스트 계측 전용 훅(프로덕션 `ResearchStoreOptions` 공개 계약에서 분리). */
export interface ResearchStoreTestHooks {
  /** 격리 검증을 통과해 오픈된 `DatabaseSync`에 `setAuthorizer`·`PRAGMA` 등을 설정하는 테스트 전용 훅. */
  readonly configureDatabase?: (db: DatabaseSync) => void;
}

const PENDING_RESEARCH_STORE_TEST_HOOKS = new WeakMap<
  ResearchStoreOptions,
  ResearchStoreTestHooks
>();

/**
 * `createResearchStoreForTesting`이 등록한 일회성 테스트 훅을 즉시 소비·제거해 반환한다.
 * - 공개 `new ResearchStore(options)` 경로로 임의 주입된 비공식 `configureDatabase` 속성은 무시되며,
 *   소비 직후 `WeakMap` 엔트리를 삭제해 동기 재진입이나 옵션 참조 재사용으로 훅이 유출되지 않도록 격리한다.
 */
function consumePendingResearchStoreTestHooks(
  options: ResearchStoreOptions,
): ResearchStoreTestHooks | undefined {
  const hooks = PENDING_RESEARCH_STORE_TEST_HOOKS.get(options);
  if (hooks !== undefined) {
    PENDING_RESEARCH_STORE_TEST_HOOKS.delete(options);
  }
  return hooks;
}

export interface CreateRunRequest {
  idempotencyKey: string | null;
  requestHash: string;
  datasetId: ResearchDatasetId;
  datasetKind: DatasetKind;
  /** 다중검정(DSR) 누적 시행 풀 격리용 데이터셋 패밀리(생략 시 datasetId/datasetKind로부터 자동 결정). */
  datasetFamily?: DatasetFamily;
  datasetSha: string | null;
  seed: string;
  mode: ResearchRunMode;
  budgetPreset: ResearchBudgetPreset;
  parentGenomeId: string;
  lineageId: string;
  config: Record<string, unknown>;
}

/**
 * `research_trials` 행의 `dataset_family`를 `LEFT JOIN main.research_runs` 및 `trial_evidence_json`과
 * 단일 규칙으로 결정론 해석하는 SQL 식(이관 DB에서 구버전 프로세스가 NULL을 삽입해도 집계 일관성 보장).
 */
const RESOLVED_TRIAL_DATASET_FAMILY_SQL = `
  CASE
    WHEN t.dataset_family IN ('synthetic', 'observed_daily', 'ai_alpha_warehouse') THEN t.dataset_family
    WHEN r.dataset_family IN ('synthetic', 'observed_daily', 'ai_alpha_warehouse') THEN r.dataset_family
    WHEN lower(COALESCE(r.dataset_id, '')) LIKE 'ai-alpha-warehouse%'
      OR lower(COALESCE(r.dataset_id, '')) LIKE 'ai_alpha_warehouse%'
      OR lower(COALESCE(r.dataset_id, '')) = 'alpha-warehouse'
      THEN 'ai_alpha_warehouse'
    WHEN lower(COALESCE(r.dataset_kind, '')) IN ('observed_daily_adjusted', 'observed_daily_raw')
      OR lower(COALESCE(r.dataset_id, '')) LIKE 'observed-daily%'
      OR lower(COALESCE(r.dataset_id, '')) LIKE 'observed_daily%'
      THEN 'observed_daily'
    WHEN lower(COALESCE(r.dataset_kind, '')) IN ('synthetic_regime_benchmark', 'demo_sine_fixture')
      OR lower(COALESCE(r.dataset_id, '')) LIKE 'synthetic-%'
      OR lower(COALESCE(r.dataset_id, '')) LIKE 'synthetic_%'
      THEN 'synthetic'
    WHEN json_valid(t.trial_evidence_json)
     AND lower(COALESCE(json_extract(t.trial_evidence_json, '$.datasetFamily'), '')) IN ('synthetic', 'observed_daily', 'ai_alpha_warehouse')
      THEN lower(json_extract(t.trial_evidence_json, '$.datasetFamily'))
    WHEN json_valid(t.trial_evidence_json)
     AND lower(COALESCE(json_extract(t.trial_evidence_json, '$.datasetKind'), '')) IN ('observed_daily_adjusted', 'observed_daily_raw')
      THEN 'observed_daily'
    WHEN json_valid(t.trial_evidence_json)
     AND lower(COALESCE(json_extract(t.trial_evidence_json, '$.datasetKind'), '')) IN ('synthetic_regime_benchmark', 'demo_sine_fixture')
      THEN 'synthetic'
    ELSE NULL
  END
`;

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  return JSON.parse(raw) as T;
}

/** 영속화된 기업행위 원장 버전 레코드. */
export interface CorporateActionLedgerVersionRecord {
  version: number;
  eventsSha256: string;
  ruleVersion: string;
  coverage: CorporateActionLedgerCoverage;
  status: CorporateActionLedgerStatus;
  crossCheckReport: CorporateActionCrossCheckReport | null;
  verifiedAt: string | null;
  createdAt: string;
}

/** 파싱 검증 완료된 기업행위 임포트 요청 구조체. */
export interface ParsedCorporateActionImportRequest {
  events: Array<{
    record: CorporateActionEventRecord;
    hasExplicitEventId: boolean;
  }>;
  coverage?: CorporateActionLedgerCoverage;
  crossCheck?: {
    asOf: string;
    tolerance?: number;
    symbols: CrossCheckSymbolInput[];
  };
  status?: CorporateActionLedgerStatus;
  ruleVersion: string;
}

/** 기업행위 임포트 처리 결과. */
export interface CorporateActionImportResult {
  dryRun: boolean;
  replayed: boolean;
  insertedCount: number;
  skippedCount: number;
  activeEventCount: number;
  totalEventCount: number;
  eventsSha256: string;
  ruleVersion: string;
  status: CorporateActionLedgerStatus;
  coverage: CorporateActionLedgerCoverage;
  crossCheckReport: CorporateActionCrossCheckReport | null;
  ledgerVersion: CorporateActionLedgerVersionRecord | null;
}

const ALLOWED_CORPORATE_ACTION_PAYLOAD_KEYS: ReadonlySet<string> = new Set([
  'events',
  'coverage',
  'crossCheck',
  'cross_check',
  'status',
  'ruleVersion',
  'rule_version',
]);

const ALLOWED_CORPORATE_ACTION_EVENT_KEYS: ReadonlySet<string> = new Set([
  'eventId',
  'event_id',
  'code',
  'eventType',
  'event_type',
  'announceDate',
  'announce_date',
  'exDate',
  'ex_date',
  'ratioNum',
  'ratio_num',
  'ratioDen',
  'ratio_den',
  'exBasePrice',
  'ex_base_price',
  'prevCloseRef',
  'prev_close_ref',
  'cashAmount',
  'cash_amount',
  'sourceKind',
  'source_kind',
  'sourceUrl',
  'source_url',
  'sourceDocSha256',
  'source_doc_sha256',
  'ruleVersion',
  'rule_version',
  'supersedesEventId',
  'supersedes_event_id',
]);

const ALLOWED_COVERAGE_ROOT_KEYS: ReadonlySet<string> = new Set(['symbols']);
const ALLOWED_COVERAGE_SYMBOL_KEYS: ReadonlySet<string> = new Set([
  'code',
  'fromDate',
  'from_date',
  'toDate',
  'to_date',
]);

const ALLOWED_CROSS_CHECK_KEYS: ReadonlySet<string> = new Set([
  'asOf',
  'as_of',
  'tolerance',
  'symbols',
]);
const ALLOWED_CROSS_CHECK_SYMBOL_KEYS: ReadonlySet<string> = new Set(['code', 'observations']);
const ALLOWED_CROSS_CHECK_OBS_KEYS: ReadonlySet<string> = new Set([
  'date',
  'rawClose',
  'raw_close',
  'adjustedClose',
  'adjusted_close',
]);

const MAX_IMPORT_EVENTS_PER_BATCH = 500;
const MAX_CROSS_CHECK_OBSERVATIONS_PER_SYMBOL = 5_000;

function assertAllowedCorporateActionKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new ResearchHttpError(
        400,
        'UNKNOWN_FIELD',
        '허용되지 않은 필드가 포함되어 있습니다.',
      );
    }
  }
}

function pickDualKey(
  obj: Record<string, unknown>,
  camelKey: string,
  snakeKey: string,
  context: string,
): { present: boolean; value: unknown } {
  const hasCamel = Object.prototype.hasOwnProperty.call(obj, camelKey);
  const hasSnake = Object.prototype.hasOwnProperty.call(obj, snakeKey);
  if (hasCamel && hasSnake) {
    throw new ResearchHttpError(
      400,
      'DUPLICATE_FIELD',
      `${context}에 '${camelKey}'와 '${snakeKey}'를 동시에 지정할 수 없습니다.`,
    );
  }
  if (hasCamel) return { present: true, value: obj[camelKey] };
  if (hasSnake) return { present: true, value: obj[snakeKey] };
  return { present: false, value: undefined };
}

/**
 * 기업행위 임포트 페이로드(API 요청 본문 및 오프라인 JSON 파일 공용)를 엄격 검증한다.
 */
export function parseStrictCorporateActionImportPayload(
  rawPayload: unknown,
  context = 'corporate-actions payload',
): ParsedCorporateActionImportRequest {
  if (!isPlainObject(rawPayload)) {
    throw new ResearchHttpError(400, 'INVALID_JSON_OBJECT', `${context}는 JSON 객체여야 합니다.`);
  }
  assertAllowedCorporateActionKeys(rawPayload, ALLOWED_CORPORATE_ACTION_PAYLOAD_KEYS);

  const ruleVerDual = pickDualKey(rawPayload, 'ruleVersion', 'rule_version', context);
  let topRuleVersion = CORPORATE_ACTION_RULE_VERSION;
  if (ruleVerDual.present && ruleVerDual.value !== undefined) {
    try {
      topRuleVersion = validateCorporateActionRuleVersion(ruleVerDual.value, 'ruleVersion');
    } catch {
      throw new ResearchHttpError(400, 'INVALID_INPUT', 'ruleVersion 형식이 올바르지 않습니다.');
    }
  }

  let status: CorporateActionLedgerStatus | undefined;
  if (rawPayload.status !== undefined) {
    if (!isCorporateActionLedgerStatus(rawPayload.status)) {
      throw new ResearchHttpError(
        400,
        'INVALID_LEDGER_STATUS',
        "status는 'draft', 'verified', 'rejected' 중 하나여야 합니다.",
      );
    }
    status = rawPayload.status;
  }

  const rawEvents = rawPayload.events ?? [];
  if (!Array.isArray(rawEvents)) {
    throw new ResearchHttpError(400, 'INVALID_INPUT', 'events 필드는 배열이어야 합니다.');
  }
  if (rawEvents.length > MAX_IMPORT_EVENTS_PER_BATCH) {
    throw new ResearchHttpError(
      400,
      'PAYLOAD_TOO_LARGE',
      `단일 요청당 최대 ${MAX_IMPORT_EVENTS_PER_BATCH}건의 이벤트만 임포트할 수 있습니다.`,
    );
  }

  const parsedEvents: Array<{
    record: CorporateActionEventRecord;
    hasExplicitEventId: boolean;
  }> = [];

  for (let i = 0; i < rawEvents.length; i++) {
    const item = rawEvents[i];
    const itemCtx = `${context}.events[${i}]`;
    if (!isPlainObject(item)) {
      throw new ResearchHttpError(400, 'INVALID_INPUT', `${itemCtx}는 JSON 객체여야 합니다.`);
    }
    assertAllowedCorporateActionKeys(item, ALLOWED_CORPORATE_ACTION_EVENT_KEYS);

    let code: string;
    try {
      code = assertCorporateActionSymbolCode(item.code, `${itemCtx}.code`);
    } catch (err) {
      throw new ResearchHttpError(
        400,
        'INVALID_CORPORATE_ACTION_CODE',
        err instanceof Error ? err.message : '유효하지 않은 종목코드입니다.',
      );
    }

    const eventTypeDual = pickDualKey(item, 'eventType', 'event_type', itemCtx);
    const announceDateDual = pickDualKey(item, 'announceDate', 'announce_date', itemCtx);
    const exDateDual = pickDualKey(item, 'exDate', 'ex_date', itemCtx);
    const ratioNumDual = pickDualKey(item, 'ratioNum', 'ratio_num', itemCtx);
    const ratioDenDual = pickDualKey(item, 'ratioDen', 'ratio_den', itemCtx);
    const exBasePriceDual = pickDualKey(item, 'exBasePrice', 'ex_base_price', itemCtx);
    const prevCloseRefDual = pickDualKey(item, 'prevCloseRef', 'prev_close_ref', itemCtx);
    const cashAmountDual = pickDualKey(item, 'cashAmount', 'cash_amount', itemCtx);
    const sourceKindDual = pickDualKey(item, 'sourceKind', 'source_kind', itemCtx);
    const sourceUrlDual = pickDualKey(item, 'sourceUrl', 'source_url', itemCtx);
    const sourceShaDual = pickDualKey(item, 'sourceDocSha256', 'source_doc_sha256', itemCtx);
    const evRuleVerDual = pickDualKey(item, 'ruleVersion', 'rule_version', itemCtx);
    const supersedesDual = pickDualKey(item, 'supersedesEventId', 'supersedes_event_id', itemCtx);
    const eventIdDual = pickDualKey(item, 'eventId', 'event_id', itemCtx);

    let validatedSourceUrl: string;
    try {
      validatedSourceUrl = validateCorporateActionSourceUrl(sourceUrlDual.value, `${itemCtx}.sourceUrl`);
    } catch (err) {
      throw new ResearchHttpError(
        400,
        'INVALID_SOURCE_URL',
        err instanceof Error ? err.message : '유효하지 않은 sourceUrl입니다.',
      );
    }

    if (typeof sourceShaDual.value !== 'string' || !/^[0-9a-f]{64}$/.test(sourceShaDual.value)) {
      throw new ResearchHttpError(
        400,
        'INVALID_SOURCE_DOC_SHA256',
        `${itemCtx}.sourceDocSha256은 64자리 소문자 16진수 SHA-256이어야 합니다.`,
      );
    }

    let announceDate: string;
    let exDate: string;
    try {
      announceDate = assertStrictIsoCalendarDate(announceDateDual.value, `${itemCtx}.announceDate`);
      exDate = assertStrictIsoCalendarDate(exDateDual.value, `${itemCtx}.exDate`);
    } catch (err) {
      throw new ResearchHttpError(
        400,
        'INVALID_CORPORATE_ACTION_DATE',
        err instanceof Error ? err.message : '유효하지 않은 날짜입니다.',
      );
    }
    if (compareAsciiLex(announceDate, exDate) > 0) {
      throw new ResearchHttpError(
        400,
        'INVALID_CORPORATE_ACTION_DATE_ORDER',
        `${itemCtx}: announceDate(${announceDate})는 exDate(${exDate}) 이전이거나 같아야 합니다.`,
      );
    }

    const tradingCheck = checkCorporateActionKrxTradingDay(exDate);
    if (!tradingCheck.valid) {
      throw new ResearchHttpError(
        400,
        'INVALID_EX_DATE_TRADING_DAY',
        tradingCheck.reason === 'WEEKEND'
          ? `${itemCtx} (${code} ${exDate}): exDate는 주말일 수 없습니다.`
          : tradingCheck.reason === 'UNCOVERED_YEAR'
            ? `${itemCtx} (${code} ${exDate}): 공식 KRX 거래일 스냅샷 범위(2022~2027) 밖의 미검증 연도입니다.`
            : `${itemCtx} (${code} ${exDate}): 공식 KRX 거래일 스냅샷 기준 휴장일입니다.`,
      );
    }

    let eventRuleVersion = topRuleVersion;
    if (evRuleVerDual.present && evRuleVerDual.value !== undefined) {
      try {
        eventRuleVersion = validateCorporateActionRuleVersion(
          evRuleVerDual.value,
          `${itemCtx}.ruleVersion`,
        );
      } catch {
        throw new ResearchHttpError(
          400,
          'INVALID_INPUT',
          `${itemCtx}.ruleVersion 형식이 올바르지 않습니다.`,
        );
      }
    }

    const eventType = eventTypeDual.value as CorporateActionEventType;
    const hasExplicitEventId =
      eventIdDual.present && eventIdDual.value !== undefined && eventIdDual.value !== null;
    const eventId = hasExplicitEventId
      ? assertSafeIdentifier(eventIdDual.value, `${itemCtx}.eventId`, 120)
      : deriveDeterministicCorporateActionEventId({
          code,
          exDate,
          eventType,
          sourceDocSha256: sourceShaDual.value,
        });

    const supersedesEventId =
      supersedesDual.present && supersedesDual.value !== undefined && supersedesDual.value !== null
        ? assertSafeIdentifier(supersedesDual.value, `${itemCtx}.supersedesEventId`, 120)
        : null;

    const record: CorporateActionEventRecord = {
      eventId,
      code,
      eventType,
      announceDate,
      exDate,
      ratioNum: ratioNumDual.value as number,
      ratioDen: ratioDenDual.value as number,
      exBasePrice:
        exBasePriceDual.present && exBasePriceDual.value !== undefined
          ? (exBasePriceDual.value as number | null)
          : null,
      prevCloseRef:
        prevCloseRefDual.present && prevCloseRefDual.value !== undefined
          ? (prevCloseRefDual.value as number | null)
          : null,
      cashAmount:
        cashAmountDual.present && cashAmountDual.value !== undefined
          ? (cashAmountDual.value as number | null)
          : null,
      sourceKind: sourceKindDual.value as CorporateActionSourceKind,
      sourceUrl: validatedSourceUrl,
      sourceDocSha256: sourceShaDual.value,
      ruleVersion: eventRuleVersion,
      supersedesEventId,
    };

    try {
      validateCorporateActionEvent(record, { enforceAnnounceLeExDate: true });
    } catch (err) {
      throw new ResearchHttpError(
        400,
        'INVALID_CORPORATE_ACTION_EVENT',
        `${itemCtx}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    parsedEvents.push({ record, hasExplicitEventId });
  }

  let parsedCoverage: CorporateActionLedgerCoverage | undefined;
  if (rawPayload.coverage !== undefined) {
    if (!isPlainObject(rawPayload.coverage)) {
      throw new ResearchHttpError(400, 'INVALID_COVERAGE', 'coverage 필드는 JSON 객체여야 합니다.');
    }
    assertAllowedCorporateActionKeys(rawPayload.coverage, ALLOWED_COVERAGE_ROOT_KEYS);
    const rawSyms = rawPayload.coverage.symbols;
    if (!Array.isArray(rawSyms)) {
      throw new ResearchHttpError(
        400,
        'INVALID_COVERAGE',
        'coverage.symbols 필드는 배열이어야 합니다.',
      );
    }
    const seenCovCodes = new Set<string>();
    const symbols: CorporateActionSymbolCoverage[] = [];
    for (let i = 0; i < rawSyms.length; i++) {
      const s = rawSyms[i];
      const sCtx = `${context}.coverage.symbols[${i}]`;
      if (!isPlainObject(s)) {
        throw new ResearchHttpError(400, 'INVALID_COVERAGE', `${sCtx}는 JSON 객체여야 합니다.`);
      }
      assertAllowedCorporateActionKeys(s, ALLOWED_COVERAGE_SYMBOL_KEYS);
      let symCode: string;
      let fromDate: string;
      let toDate: string;
      try {
        symCode = assertCorporateActionSymbolCode(s.code, `${sCtx}.code`);
        const fromDual = pickDualKey(s, 'fromDate', 'from_date', sCtx);
        const toDual = pickDualKey(s, 'toDate', 'to_date', sCtx);
        fromDate = assertStrictIsoCalendarDate(fromDual.value, `${sCtx}.fromDate`);
        toDate = assertStrictIsoCalendarDate(toDual.value, `${sCtx}.toDate`);
      } catch (err) {
        throw new ResearchHttpError(
          400,
          'INVALID_COVERAGE',
          err instanceof Error ? err.message : '유효하지 않은 커버리지 항목입니다.',
        );
      }
      if (compareAsciiLex(fromDate, toDate) > 0) {
        throw new ResearchHttpError(
          400,
          'INVALID_COVERAGE',
          `${sCtx}: fromDate(${fromDate})는 toDate(${toDate}) 이전이거나 같아야 합니다.`,
        );
      }
      if (seenCovCodes.has(symCode)) {
        throw new ResearchHttpError(
          400,
          'INVALID_COVERAGE',
          `${sCtx}: 중복된 종목 커버리지('${symCode}')입니다.`,
        );
      }
      seenCovCodes.add(symCode);
      symbols.push({ code: symCode, fromDate, toDate });
    }
    symbols.sort((a, b) => compareAsciiLex(a.code, b.code));
    parsedCoverage = { symbols };
  }

  const crossDual = pickDualKey(rawPayload, 'crossCheck', 'cross_check', context);
  let parsedCrossCheck: ParsedCorporateActionImportRequest['crossCheck'];
  if (crossDual.present && crossDual.value !== undefined) {
    const rawCc = crossDual.value;
    const ccCtx = `${context}.crossCheck`;
    if (!isPlainObject(rawCc)) {
      throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', `${ccCtx}는 JSON 객체여야 합니다.`);
    }
    assertAllowedCorporateActionKeys(rawCc, ALLOWED_CROSS_CHECK_KEYS);
    const asOfDual = pickDualKey(rawCc, 'asOf', 'as_of', ccCtx);
    if (typeof asOfDual.value !== 'string') {
      throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', `${ccCtx}.asOf는 문자열이어야 합니다.`);
    }
    let asOfIso: string;
    try {
      asOfIso = normalizeToIsoDate(asOfDual.value, `${ccCtx}.asOf`);
    } catch {
      throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', '유효하지 않은 crossCheck.asOf입니다.');
    }

    let tolerance: number | undefined;
    if (rawCc.tolerance !== undefined) {
      if (
        typeof rawCc.tolerance !== 'number' ||
        !Number.isFinite(rawCc.tolerance) ||
        rawCc.tolerance <= 0 ||
        rawCc.tolerance > 0.05
      ) {
        throw new ResearchHttpError(
          400,
          'INVALID_CROSS_CHECK',
          'crossCheck.tolerance는 (0, 0.05] 범위의 양수여야 합니다.',
        );
      }
      tolerance = rawCc.tolerance;
    }

    if (!Array.isArray(rawCc.symbols) || rawCc.symbols.length === 0) {
      throw new ResearchHttpError(
        400,
        'INVALID_CROSS_CHECK',
        'crossCheck.symbols는 최소 1개 이상의 종목 배열이어야 합니다.',
      );
    }
    const ccSymbols: CrossCheckSymbolInput[] = [];
    for (let i = 0; i < rawCc.symbols.length; i++) {
      const sym = rawCc.symbols[i];
      const symCtx = `${ccCtx}.symbols[${i}]`;
      if (!isPlainObject(sym)) {
        throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', `${symCtx}는 객체여야 합니다.`);
      }
      assertAllowedCorporateActionKeys(sym, ALLOWED_CROSS_CHECK_SYMBOL_KEYS);
      let symCode: string;
      try {
        symCode = assertCorporateActionSymbolCode(sym.code, `${symCtx}.code`);
      } catch (err) {
        throw new ResearchHttpError(
          400,
          'INVALID_CROSS_CHECK',
          err instanceof Error ? err.message : '유효하지 않은 종목코드입니다.',
        );
      }
      if (
        !Array.isArray(sym.observations) ||
        sym.observations.length === 0 ||
        sym.observations.length > MAX_CROSS_CHECK_OBSERVATIONS_PER_SYMBOL
      ) {
        throw new ResearchHttpError(
          400,
          'INVALID_CROSS_CHECK',
          `${symCtx}.observations는 1~${MAX_CROSS_CHECK_OBSERVATIONS_PER_SYMBOL}개 범위의 배열이어야 합니다.`,
        );
      }
      const observations = sym.observations.map((obsItem: unknown, obsIdx: number) => {
        const obsCtx = `${symCtx}.observations[${obsIdx}]`;
        if (!isPlainObject(obsItem)) {
          throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', `${obsCtx}는 객체여야 합니다.`);
        }
        assertAllowedCorporateActionKeys(obsItem, ALLOWED_CROSS_CHECK_OBS_KEYS);
        const rawCloseDual = pickDualKey(obsItem, 'rawClose', 'raw_close', obsCtx);
        const adjCloseDual = pickDualKey(obsItem, 'adjustedClose', 'adjusted_close', obsCtx);
        if (typeof obsItem.date !== 'string') {
          throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', `${obsCtx}.date는 문자열이어야 합니다.`);
        }
        let obsDate: string;
        try {
          obsDate = normalizeToIsoDate(obsItem.date, `${obsCtx}.date`);
        } catch {
          throw new ResearchHttpError(400, 'INVALID_CROSS_CHECK', '유효하지 않은 관측 날짜입니다.');
        }
        if (compareAsciiLex(obsDate, asOfIso) > 0) {
          throw new ResearchHttpError(
            400,
            'INVALID_CROSS_CHECK',
            `${obsCtx}.date(${obsDate})는 crossCheck.asOf(${asOfIso}) 이전이거나 같아야 합니다.`,
          );
        }
        if (
          typeof rawCloseDual.value !== 'number' ||
          !Number.isFinite(rawCloseDual.value) ||
          rawCloseDual.value <= 0 ||
          typeof adjCloseDual.value !== 'number' ||
          !Number.isFinite(adjCloseDual.value) ||
          adjCloseDual.value <= 0
        ) {
          throw new ResearchHttpError(
            400,
            'INVALID_CROSS_CHECK',
            `${obsCtx}: rawClose 및 adjustedClose는 양의 유한 실수여야 합니다.`,
          );
        }
        return {
          date: obsDate,
          rawClose: rawCloseDual.value,
          adjustedClose: adjCloseDual.value,
        };
      });
      ccSymbols.push({ code: symCode, observations });
    }
    parsedCrossCheck = { asOf: asOfIso, tolerance, symbols: ccSymbols };
  }

  if (
    parsedEvents.length === 0 &&
    parsedCoverage === undefined &&
    parsedCrossCheck === undefined &&
    status === undefined
  ) {
    throw new ResearchHttpError(
      400,
      'INVALID_CORPORATE_ACTIONS_PAYLOAD',
      '임포트할 이벤트, 커버리지, 교차검증 또는 상태 입력이 비어 있습니다.',
    );
  }

  return {
    events: parsedEvents,
    coverage: parsedCoverage,
    crossCheck: parsedCrossCheck,
    status,
    ruleVersion: topRuleVersion,
  };
}

function areCorporateActionSemanticsEqual(
  a: CorporateActionEventRecord,
  b: CorporateActionEventRecord,
  requireSameEventId: boolean,
): boolean {
  if (requireSameEventId && a.eventId !== b.eventId) return false;
  return (
    a.code === b.code &&
    a.eventType === b.eventType &&
    a.announceDate === b.announceDate &&
    a.exDate === b.exDate &&
    a.ratioNum === b.ratioNum &&
    a.ratioDen === b.ratioDen &&
    (a.exBasePrice ?? null) === (b.exBasePrice ?? null) &&
    (a.prevCloseRef ?? null) === (b.prevCloseRef ?? null) &&
    (a.cashAmount ?? null) === (b.cashAmount ?? null) &&
    a.sourceKind === b.sourceKind &&
    a.sourceUrl === b.sourceUrl &&
    a.sourceDocSha256 === b.sourceDocSha256 &&
    a.ruleVersion === b.ruleVersion &&
    (a.supersedesEventId ?? null) === (b.supersedesEventId ?? null)
  );
}

function mapCorporateActionEventRowStatic(row: Record<string, unknown>): CorporateActionEventRecord {
  return {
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
    supersedesEventId: row.supersedes_event_id === null ? null : String(row.supersedes_event_id),
    ledgerVersion: Number(row.ledger_version),
    recordedAt: String(row.recorded_at),
  };
}

function parseStrictStoredLedgerCoverageJson(raw: unknown): CorporateActionLedgerCoverage {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      '원장 버전의 coverage_json이 비어 있거나 손상되었습니다.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      '원장 버전의 coverage_json 파싱에 실패했습니다.',
    );
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.symbols)) {
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      '원장 버전의 coverage_json 구조가 유효하지 않습니다.',
    );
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
      throw new ResearchHttpError(
        409,
        'LEDGER_INTEGRITY_ERROR',
        '원장 버전의 coverage_json 항목이 손상되었습니다.',
      );
    }
    seen.add(item.code);
    symbols.push({ code: item.code, fromDate: item.fromDate, toDate: item.toDate });
  }
  symbols.sort((a, b) => compareAsciiLex(a.code, b.code));
  return { symbols };
}

function parseStrictStoredCrossCheckReportJson(raw: unknown): CorporateActionCrossCheckReport | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      '원장 버전의 cross_check_report_json 타입이 유효하지 않습니다.',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      '원장 버전의 cross_check_report_json 파싱에 실패했습니다.',
    );
  }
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
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      '원장 버전의 cross_check_report_json 스키마가 손상되었습니다.',
    );
  }
  return parsed as unknown as CorporateActionCrossCheckReport;
}

function verifyAndBuildLedgerVersionRecord(
  row: Record<string, unknown>,
  eventsUpToVersion: readonly CorporateActionEventRecord[],
): CorporateActionLedgerVersionRecord {
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ResearchHttpError(409, 'LEDGER_INTEGRITY_ERROR', '유효하지 않은 원장 버전 번호입니다.');
  }
  const statusRaw = row.status;
  if (!isCorporateActionLedgerStatus(statusRaw)) {
    throw new ResearchHttpError(409, 'LEDGER_INTEGRITY_ERROR', '유효하지 않은 원장 상태 값입니다.');
  }
  const storedSha = typeof row.events_sha256 === 'string' ? row.events_sha256 : '';
  if (!/^[0-9a-f]{64}$/.test(storedSha)) {
    throw new ResearchHttpError(409, 'LEDGER_HASH_MISMATCH', '저장된 events_sha256 형식이 손상되었습니다.');
  }
  let ruleVersion: string;
  try {
    ruleVersion = validateCorporateActionRuleVersion(row.rule_version, 'rule_version');
  } catch {
    throw new ResearchHttpError(409, 'LEDGER_INTEGRITY_ERROR', '저장된 rule_version 형식이 손상되었습니다.');
  }
  const coverage = parseStrictStoredLedgerCoverageJson(row.coverage_json);
  const crossCheckReport = parseStrictStoredCrossCheckReportJson(row.cross_check_report_json);

  let recomputed: { sha256: string };
  try {
    recomputed = computeCorporateActionEventsSha256(eventsUpToVersion, {
      enforceAnnounceLeExDate: true,
    });
  } catch (err) {
    throw new ResearchHttpError(
      409,
      'LEDGER_INTEGRITY_ERROR',
      `원장 이벤트 무결성 검증에 실패했습니다: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (recomputed.sha256 !== storedSha) {
    throw new ResearchHttpError(
      409,
      'LEDGER_HASH_MISMATCH',
      `원장 버전(${version})의 저장된 events_sha256(${storedSha})이 전체 append-only 이벤트 재계산 해시(${recomputed.sha256})와 불일치합니다.`,
    );
  }

  return {
    version,
    eventsSha256: storedSha,
    ruleVersion,
    coverage,
    status: statusRaw,
    crossCheckReport,
    verifiedAt: row.verified_at === null ? null : String(row.verified_at),
    createdAt: String(row.created_at),
  };
}

/**
 * `status: 'verified'` 승격에 필요한 5대 필수 요건을 전수 검사한다.
 */
export function checkVerifiedLedgerEligibility(
  crossCheckReport: CorporateActionCrossCheckReport | null,
  coverage: CorporateActionLedgerCoverage,
  events: readonly CorporateActionEventRecord[],
): { ok: true } | { ok: false; reason: string } {
  if (!crossCheckReport) {
    return {
      ok: false,
      reason: "KIS raw/adjusted 교차검증 리포트(crossCheck) 없이는 'verified' 상태로 등록할 수 없습니다.",
    };
  }
  if (
    !Number.isFinite(crossCheckReport.tolerance) ||
    crossCheckReport.tolerance <= 0 ||
    crossCheckReport.tolerance > CORPORATE_ACTION_CROSS_CHECK_REL_TOL
  ) {
    return {
      ok: false,
      reason: `'verified' 상태는 상대 허용오차 (0, ${CORPORATE_ACTION_CROSS_CHECK_REL_TOL}] 이하의 엄격 교차검증만 허용됩니다.`,
    };
  }
  if (
    !Number.isSafeInteger(crossCheckReport.totalCheckedDays) ||
    crossCheckReport.totalCheckedDays <= 0 ||
    crossCheckReport.totalMismatchDays !== 0 ||
    !crossCheckReport.passed ||
    crossCheckReport.mismatchCandidates.length > 0
  ) {
    return {
      ok: false,
      reason: "'verified' 상태는 최소 1거래일 이상 관측되고 불일치가 0건이어야 합니다.",
    };
  }
  if (!isValidIsoCalendarDate(crossCheckReport.asOf)) {
    return {
      ok: false,
      reason: '교차검증 리포트의 asOf 기준일이 유효하지 않습니다.',
    };
  }

  const verifiedSymbols = new Set<string>();
  for (const sym of crossCheckReport.symbolSummaries) {
    if (
      sym &&
      typeof sym.code === 'string' &&
      sym.checkedDays > 0 &&
      sym.mismatchDays === 0 &&
      sym.passed === true
    ) {
      verifiedSymbols.add(sym.code);
    }
  }
  if (verifiedSymbols.size === 0) {
    return {
      ok: false,
      reason: '교차검증을 통과한 종목이 0개입니다.',
    };
  }

  for (const covSym of coverage.symbols) {
    if (!verifiedSymbols.has(covSym.code)) {
      return {
        ok: false,
        reason: `커버리지 대상 종목('${covSym.code}')에 대한 유효한 교차검증 통과 기록이 누락되었습니다.`,
      };
    }
  }
  for (const ev of events) {
    if (!verifiedSymbols.has(ev.code)) {
      return {
        ok: false,
        reason: `기업행위 이벤트 종목('${ev.code}')에 대한 유효한 교차검증 통과 기록이 누락되었습니다.`,
      };
    }
  }

  return { ok: true };
}

/** 저장소 및 오프라인 CLI `--dry-run`이 100% 공유하는 순수 임포트 평가 결과. */
export interface EvaluatedCorporateActionImport {
  replayed: boolean;
  newEventsToInsert: CorporateActionEventRecord[];
  combinedEvents: CorporateActionEventRecord[];
  skippedCount: number;
  activeEventCount: number;
  eventsSha256: string;
  ruleVersion: string;
  resolvedStatus: CorporateActionLedgerStatus;
  mergedCoverage: CorporateActionLedgerCoverage;
  crossCheckReport: CorporateActionCrossCheckReport | null;
}

/**
 * 기존 원장 스냅샷(`existingEvents`, `latestVersion`) 대비 신규 임포트 요청의 충돌·체인·교차검증·상태·멱등 여부를 평가한다.
 */
export function evaluateCorporateActionImportAgainstSnapshot(
  parsed: ParsedCorporateActionImportRequest,
  snapshot: {
    existingEvents: readonly CorporateActionEventRecord[];
    latestVersion: CorporateActionLedgerVersionRecord | null;
  },
): EvaluatedCorporateActionImport {
  const { existingEvents, latestVersion } = snapshot;
  const byNaturalKey = new Map<string, CorporateActionEventRecord>();
  const byEventId = new Map<string, CorporateActionEventRecord>();
  for (const ex of existingEvents) {
    const natKey = `${ex.code}::${ex.exDate}::${ex.eventType}::${ex.sourceDocSha256}`;
    byNaturalKey.set(natKey, ex);
    byEventId.set(ex.eventId, ex);
  }

  const newEventsToInsert: CorporateActionEventRecord[] = [];
  let skippedCount = 0;

  for (const incoming of parsed.events) {
    const cand = incoming.record;
    const natKey = `${cand.code}::${cand.exDate}::${cand.eventType}::${cand.sourceDocSha256}`;
    const existingByNat = byNaturalKey.get(natKey);
    if (existingByNat) {
      if (!areCorporateActionSemanticsEqual(existingByNat, cand, incoming.hasExplicitEventId)) {
        throw new ResearchHttpError(
          409,
          'CORPORATE_ACTION_CONFLICT',
          `동일 멱등 키(${cand.code}, ${cand.exDate}, ${cand.eventType}, ${cand.sourceDocSha256.slice(0, 12)}…)에 대해 기존 원장 레코드와 필드가 충돌합니다.`,
          {
            symbolCode: cand.code,
            exDate: cand.exDate,
            eventType: cand.eventType,
            existingEventId: existingByNat.eventId,
          },
        );
      }
      skippedCount += 1;
      continue;
    }

    const existingById = byEventId.get(cand.eventId);
    if (existingById) {
      throw new ResearchHttpError(
        409,
        'CORPORATE_ACTION_CONFLICT',
        `동일 eventId('${cand.eventId}')가 상이한 멱등 키로 이미 원장에 기록되어 있습니다.`,
        { eventId: cand.eventId },
      );
    }

    newEventsToInsert.push(cand);
    byNaturalKey.set(natKey, cand);
    byEventId.set(cand.eventId, cand);
  }

  const combinedEvents = [...existingEvents, ...newEventsToInsert];

  let eventsDigest: { canonical: string; sha256: string; activeCount: number };
  try {
    eventsDigest = computeCorporateActionEventsSha256(combinedEvents, {
      enforceAnnounceLeExDate: true,
    });
  } catch (err) {
    throw new ResearchHttpError(
      400,
      'INVALID_CORPORATE_ACTION_CHAIN',
      err instanceof Error ? err.message : '기업행위 이벤트 체인 검증에 실패했습니다.',
    );
  }

  const coverageMap = new Map<string, CorporateActionSymbolCoverage>();
  for (const prior of latestVersion?.coverage.symbols ?? []) {
    coverageMap.set(prior.code, { ...prior });
  }
  if (parsed.coverage) {
    for (const nextSym of parsed.coverage.symbols) {
      coverageMap.set(nextSym.code, { ...nextSym });
    }
  }
  const mergedCoverage: CorporateActionLedgerCoverage = {
    symbols: [...coverageMap.values()].sort((a, b) => compareAsciiLex(a.code, b.code)),
  };

  let crossCheckReport: CorporateActionCrossCheckReport | null = null;
  if (parsed.crossCheck) {
    try {
      crossCheckReport = crossCheckCorporateActionFactors({
        events: combinedEvents,
        asOf: parsed.crossCheck.asOf,
        symbols: parsed.crossCheck.symbols,
        tolerance: parsed.crossCheck.tolerance,
      });
    } catch (err) {
      throw new ResearchHttpError(
        400,
        'INVALID_CROSS_CHECK',
        err instanceof Error ? err.message : '교차검증 수행 중 오류가 발생했습니다.',
      );
    }
    if (!crossCheckReport.passed && crossCheckReport.totalMismatchDays > 0 && parsed.status === 'verified') {
      throw new ResearchHttpError(
        422,
        'CORPORATE_ACTION_CROSS_CHECK_FAILED',
        `KIS raw/adjusted 교차검증 불일치(${crossCheckReport.totalMismatchDays}거래일)가 존재하여 'verified' 상태로 등록할 수 없습니다.`,
        {
          totalMismatchDays: crossCheckReport.totalMismatchDays,
          crossCheckReport: crossCheckReport as unknown as Record<string, unknown>,
        },
      );
    }
  }

  const verifiedEligibility = checkVerifiedLedgerEligibility(
    crossCheckReport,
    mergedCoverage,
    combinedEvents,
  );
  if (parsed.status === 'verified' && !verifiedEligibility.ok) {
    throw new ResearchHttpError(400, 'INVALID_VERIFIED_STATUS', verifiedEligibility.reason);
  }

  // 직전 verified 상태를 절대 암묵 상속하지 않고 현재 임포트의 5대 조건 충족 여부만으로 결정
  const resolvedStatus: CorporateActionLedgerStatus =
    parsed.status ?? (verifiedEligibility.ok ? 'verified' : 'draft');

  const isIdempotentReplay =
    newEventsToInsert.length === 0 &&
    latestVersion !== null &&
    latestVersion.eventsSha256 === eventsDigest.sha256 &&
    latestVersion.ruleVersion === parsed.ruleVersion &&
    latestVersion.status === resolvedStatus &&
    canonicalJsonSha256(latestVersion.coverage).sha256 ===
      canonicalJsonSha256(mergedCoverage).sha256 &&
    canonicalJsonSha256(latestVersion.crossCheckReport).sha256 ===
      canonicalJsonSha256(crossCheckReport).sha256;

  return {
    replayed: isIdempotentReplay,
    newEventsToInsert,
    combinedEvents,
    skippedCount,
    activeEventCount: eventsDigest.activeCount,
    eventsSha256: eventsDigest.sha256,
    ruleVersion: parsed.ruleVersion,
    resolvedStatus,
    mergedCoverage,
    crossCheckReport,
  };
}

/**
 * 디스크 파일 생성·쓰기 없이 격리 연구 DB의 기업행위 원장 최신 스냅샷을 읽기 전용으로 로드하고 해시 무결성을 검증한다.
 */
export function readCorporateActionSnapshotReadOnly(
  researchDbPath: string,
  workspaceDbPath: string,
): {
  existingEvents: CorporateActionEventRecord[];
  latestVersion: CorporateActionLedgerVersionRecord | null;
} {
  assertIsolatedResearchDbPath(researchDbPath, workspaceDbPath);
  const absPath = path.resolve(researchDbPath.trim());
  if (!existsSync(absPath)) {
    return { existingEvents: [], latestVersion: null };
  }
  const lst = lstatSync(absPath, { throwIfNoEntry: false });
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
    throw new ResearchHttpError(400, 'INVALID_DB_PATH', '유효한 정규 연구 DB 파일이 아닙니다.');
  }
  for (const suffix of ['-wal', '-shm', '-journal'] as const) {
    const sLst = lstatSync(`${absPath}${suffix}`, { throwIfNoEntry: false });
    if (sLst && (sLst.isSymbolicLink() || !sLst.isFile())) {
      throw new ResearchHttpError(
        400,
        'INVALID_DB_PATH',
        '연구 DB 사이드카 파일이 심볼릭 링크이거나 비정상입니다.',
      );
    }
  }

  const sidecarFree =
    !existsSync(`${absPath}-wal`) &&
    !existsSync(`${absPath}-shm`) &&
    !existsSync(`${absPath}-journal`);
  const openTarget = sidecarFree ? `${pathToFileURL(absPath).href}?immutable=1` : absPath;

  const roDb = new DatabaseSync(openTarget, { readOnly: true });
  try {
    const tableRows = roDb
      .prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: unknown }>;
    const tables = new Set(tableRows.map((r) => String(r.name)));
    if (
      !tables.has('corporate_action_ledger_versions') ||
      !tables.has('corporate_action_events')
    ) {
      return { existingEvents: [], latestVersion: null };
    }

    const evRows = roDb
      .prepare('SELECT * FROM main.corporate_action_events ORDER BY ledger_version ASC, rowid ASC')
      .all() as Array<Record<string, unknown>>;
    const existingEvents = evRows.map(mapCorporateActionEventRowStatic);

    const verRow = roDb
      .prepare('SELECT * FROM main.corporate_action_ledger_versions ORDER BY version DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    if (!verRow) {
      if (existingEvents.length > 0) {
        throw new ResearchHttpError(
          409,
          'LEDGER_INTEGRITY_ERROR',
          '원장 버전 레코드 없이 고아 기업행위 이벤트가 존재합니다.',
        );
      }
      return { existingEvents: [], latestVersion: null };
    }

    const latestVersionNum = Number(verRow.version);
    const eventsUpToLatest = existingEvents.filter(
      (ev) => (ev.ledgerVersion ?? 0) <= latestVersionNum,
    );
    const latestVersion = verifyAndBuildLedgerVersionRecord(verRow, eventsUpToLatest);
    return { existingEvents, latestVersion };
  } finally {
    roDb.close();
  }
}
const CORPORATE_ACTION_APPEND_ONLY_TRIGGERS: ReadonlyArray<{
  readonly name: string;
  readonly tableName: 'corporate_action_ledger_versions' | 'corporate_action_events';
  readonly createSql: string;
}> = [
  {
    name: 'trg_corporate_action_ledger_versions_no_replace',
    tableName: 'corporate_action_ledger_versions',
    createSql: `CREATE TRIGGER trg_corporate_action_ledger_versions_no_replace
      BEFORE INSERT ON corporate_action_ledger_versions
      WHEN EXISTS (
        SELECT 1 FROM corporate_action_ledger_versions
        WHERE version = NEW.version
           OR rowid = NEW.rowid
      )
      BEGIN
        SELECT RAISE(ABORT, 'corporate_action_ledger_versions is append-only');
      END`,
  },
  {
    name: 'trg_corporate_action_ledger_versions_no_update',
    tableName: 'corporate_action_ledger_versions',
    createSql: `CREATE TRIGGER trg_corporate_action_ledger_versions_no_update
      BEFORE UPDATE ON corporate_action_ledger_versions
      BEGIN
        SELECT RAISE(ABORT, 'corporate_action_ledger_versions is append-only');
      END`,
  },
  {
    name: 'trg_corporate_action_ledger_versions_no_delete',
    tableName: 'corporate_action_ledger_versions',
    createSql: `CREATE TRIGGER trg_corporate_action_ledger_versions_no_delete
      BEFORE DELETE ON corporate_action_ledger_versions
      BEGIN
        SELECT RAISE(ABORT, 'corporate_action_ledger_versions is append-only');
      END`,
  },
  {
    name: 'trg_corporate_action_events_no_replace',
    tableName: 'corporate_action_events',
    createSql: `CREATE TRIGGER trg_corporate_action_events_no_replace
      BEFORE INSERT ON corporate_action_events
      WHEN EXISTS (
        SELECT 1 FROM corporate_action_events
        WHERE rowid = NEW.rowid
           OR event_id = NEW.event_id
           OR (
             code = NEW.code
             AND ex_date = NEW.ex_date
             AND event_type = NEW.event_type
             AND source_doc_sha256 = NEW.source_doc_sha256
           )
           OR (
             NEW.supersedes_event_id IS NOT NULL
             AND supersedes_event_id = NEW.supersedes_event_id
           )
      )
      BEGIN
        SELECT RAISE(ABORT, 'corporate_action_events is append-only');
      END`,
  },
  {
    name: 'trg_corporate_action_events_no_update',
    tableName: 'corporate_action_events',
    createSql: `CREATE TRIGGER trg_corporate_action_events_no_update
      BEFORE UPDATE ON corporate_action_events
      BEGIN
        SELECT RAISE(ABORT, 'corporate_action_events is append-only');
      END`,
  },
  {
    name: 'trg_corporate_action_events_no_delete',
    tableName: 'corporate_action_events',
    createSql: `CREATE TRIGGER trg_corporate_action_events_no_delete
      BEFORE DELETE ON corporate_action_events
      BEGIN
        SELECT RAISE(ABORT, 'corporate_action_events is append-only');
      END`,
  },
];

function normalizeSqliteTriggerDefinition(sql: string): string {
  return sql
    .trim()
    .replace(/;\s*$/, '')
    .replace(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+/i, 'CREATE TRIGGER ')
    .replace(/\s+/g, ' ');
}

/**
 * 기업행위 원장 append-only 트리거 6종의 `main.sqlite_master.sql`을 대조하여:
 * 1) 대조 `SELECT`부터 교체 `DROP TRIGGER` / `CREATE TRIGGER`까지 단일 쓰기 트랜잭션
 *    (외부 트랜잭션 부재 시 `BEGIN IMMEDIATE ... COMMIT`, 중첩 호출 시 `SAVEPOINT ... RELEASE`) 안에서 원자 수행하고,
 * 2) 이미 원하는 정의와 일치하면 불필요한 `DROP TRIGGER` / `CREATE TRIGGER` DDL을 0건으로 건너뛰며,
 * 3) 부재하거나 구버전 정의와 다를 때만 교체하고 실패 시 원자 롤백한다.
 */
export function ensureCorporateActionAppendOnlyTriggers(db: DatabaseSync): {
  reconciledCount: number;
} {
  const runReconcile = (): { reconciledCount: number } => {
    const existingRows = db
      .prepare(
        "SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND tbl_name IN ('corporate_action_ledger_versions', 'corporate_action_events')",
      )
      .all() as Array<{ name: unknown; sql: unknown }>;

    const existingNormalizedByName = new Map<string, string>();
    for (const row of existingRows) {
      if (typeof row.name === 'string' && typeof row.sql === 'string') {
        existingNormalizedByName.set(row.name, normalizeSqliteTriggerDefinition(row.sql));
      }
    }

    const staleOrMissing = CORPORATE_ACTION_APPEND_ONLY_TRIGGERS.filter(
      (spec) =>
        existingNormalizedByName.get(spec.name) !== normalizeSqliteTriggerDefinition(spec.createSql),
    );

    if (staleOrMissing.length === 0) {
      return { reconciledCount: 0 };
    }

    for (const spec of staleOrMissing) {
      db.exec(`DROP TRIGGER IF EXISTS main.${spec.name}`);
      db.exec(ensureMainQualifiedCreateSql(spec.createSql, 'trigger'));
    }
    return { reconciledCount: staleOrMissing.length };
  };

  if (db.isTransaction) {
    const savepointName = 'sp_corporate_action_append_only_triggers';
    db.exec(`SAVEPOINT ${savepointName}`);
    try {
      const result = runReconcile();
      db.exec(`RELEASE SAVEPOINT ${savepointName}`);
      return result;
    } catch (err) {
      if (db.isTransaction) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
          db.exec(`RELEASE SAVEPOINT ${savepointName}`);
        } catch (cleanupErr) {
          const origMsg = err instanceof Error ? err.message : String(err);
          const cleanupMsg =
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          const savepointErr = new ResearchHttpError(
            500,
            'TRIGGER_SAVEPOINT_CLEANUP_FAILED',
            `기업행위 append-only 트리거 세이브포인트(${savepointName}) 롤백·해제 정리에 실패해 외부 트랜잭션에 내부 세이브포인트가 잔류할 수 있습니다. 외부 트랜잭션을 즉시 ROLLBACK하세요(원인: ${origMsg}; 정리 실패: ${cleanupMsg}).`,
            {
              savepointName,
              originalError: origMsg,
              cleanupError: cleanupMsg,
            },
          );
          savepointErr.cause = err;
          throw savepointErr;
        }
      }
      throw err;
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const result = runReconcile();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // 롤백 실패 무시
      }
    }
    throw err;
  }
}

const RESEARCH_GENOMES_ALL_COLUMNS = [
  'genome_id', 'parent_genome_id', 'lineage_id', 'stage', 'family', 'unconstrained', 'genome_json',
  'latest_metrics_json', 'ablation_json', 'guardrail_evidence_json', 'wfo_json', 'cpcv_json',
  'stress_json', 'created_at', 'updated_at',
] as const;

const RESEARCH_GENOMES_EXPECTED_TAIL_SPECS: ReadonlyArray<{
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
}> = [
  { name: 'parent_genome_id', type: 'TEXT', notnull: 0 },
  { name: 'lineage_id', type: 'TEXT', notnull: 1 },
  { name: 'stage', type: 'TEXT', notnull: 1 },
  { name: 'family', type: 'TEXT', notnull: 1 },
  { name: 'unconstrained', type: 'INTEGER', notnull: 1 },
  { name: 'genome_json', type: 'TEXT', notnull: 1 },
  { name: 'latest_metrics_json', type: 'TEXT', notnull: 0 },
  { name: 'ablation_json', type: 'TEXT', notnull: 0 },
  { name: 'guardrail_evidence_json', type: 'TEXT', notnull: 0 },
  { name: 'wfo_json', type: 'TEXT', notnull: 0 },
  { name: 'cpcv_json', type: 'TEXT', notnull: 0 },
  { name: 'stress_json', type: 'TEXT', notnull: 0 },
  { name: 'created_at', type: 'TEXT', notnull: 1 },
  { name: 'updated_at', type: 'TEXT', notnull: 1 },
];

function formatResearchGenomesIdentifier(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${escapeSqliteIdentifier(name)}"`;
}

function buildTargetResearchGenomesColumnsSql(colNames: readonly string[]): string {
  const id = formatResearchGenomesIdentifier(colNames[0]);
  const parentId = formatResearchGenomesIdentifier(colNames[1]);
  const lineageId = formatResearchGenomesIdentifier(colNames[2]);
  const stage = formatResearchGenomesIdentifier(colNames[3]);
  const family = formatResearchGenomesIdentifier(colNames[4]);
  const unconstrained = formatResearchGenomesIdentifier(colNames[5]);
  const genomeJson = formatResearchGenomesIdentifier(colNames[6]);
  const latestMetricsJson = formatResearchGenomesIdentifier(colNames[7]);
  const ablationJson = formatResearchGenomesIdentifier(colNames[8]);
  const guardrailEvidenceJson = formatResearchGenomesIdentifier(colNames[9]);
  const wfoJson = formatResearchGenomesIdentifier(colNames[10]);
  const cpcvJson = formatResearchGenomesIdentifier(colNames[11]);
  const stressJson = formatResearchGenomesIdentifier(colNames[12]);
  const createdAt = formatResearchGenomesIdentifier(colNames[13]);
  const updatedAt = formatResearchGenomesIdentifier(colNames[14]);
  return `
  ${id} TEXT PRIMARY KEY NOT NULL CHECK(typeof(${id}) = 'text' AND length(trim(${id}, ' ' || char(9) || char(10) || char(13))) > 0),
  ${parentId} TEXT,
  ${lineageId} TEXT NOT NULL,
  ${stage} TEXT NOT NULL CHECK(${stage} IN ('research','arena','candidate','paper_probation')),
  ${family} TEXT NOT NULL,
  ${unconstrained} INTEGER NOT NULL CHECK(${unconstrained} IN (0, 1)),
  ${genomeJson} TEXT NOT NULL,
  ${latestMetricsJson} TEXT,
  ${ablationJson} TEXT,
  ${guardrailEvidenceJson} TEXT,
  ${wfoJson} TEXT,
  ${cpcvJson} TEXT,
  ${stressJson} TEXT,
  ${createdAt} TEXT NOT NULL,
  ${updatedAt} TEXT NOT NULL
`;
}

const RESEARCH_GENOMES_TARGET_COLUMNS_SQL = buildTargetResearchGenomesColumnsSql(
  RESEARCH_GENOMES_ALL_COLUMNS,
);

export interface SqliteLexToken {
  readonly kind: 'ident' | 'string' | 'blob' | 'number' | 'punct' | 'unknown';
  readonly value: string;
  readonly quoted: boolean;
  readonly start: number;
  readonly end: number;
}

const SQLITE_IDENT_START_RE = /[A-Za-z_\u0080-\uffff]/;
const SQLITE_IDENT_CONT_RE = /[A-Za-z0-9_$\u0080-\uffff]/;
const SQLITE_HEX_DIGIT_RE = /[0-9a-fA-F]/;
const SQLITE_SINGLE_PUNCT_CHARS = '(),;=<>+-*/.~%&|?:@!';

/**
 * SQLite DDL/트리거 헤더 토큰 분석기.
 * 비인용 키워드/식별자 스캔 시 공백뿐 아니라 인용 식별자 여는 문자(`[`, `"`, `` ` ``, `'`),
 * 주석 시작(`--`, `/*`), 모든 SQL 구두점/연산자 앞에서 즉시 단어 토큰을 종료해
 * `ON[signal]`, `TRIGGER[t]ON[signal]`, `ON"signal"`, ``ON`signal` `` 등 공백 생략 유효 DDL을 정밀 분리한다.
 */
export function tokenizeSqliteSql(sql: string): SqliteLexToken[] {
  const tokens: SqliteLexToken[] = [];
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === '\f'
    ) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < len && sql[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const commentStart = i;
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      if (i >= len) {
        tokens.push({
          kind: 'unknown',
          value: sql.slice(commentStart),
          quoted: false,
          start: commentStart,
          end: len,
        });
        break;
      }
      i += 2;
      continue;
    }
    if ((ch === 'X' || ch === 'x') && sql[i + 1] === "'") {
      const start = i;
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      const raw = sql.slice(start, i);
      const hexBody = closed ? raw.slice(2, -1) : '';
      const validHex =
        closed && hexBody.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hexBody);
      tokens.push({
        kind: validHex ? 'blob' : 'unknown',
        value: raw,
        quoted: false,
        start,
        end: i,
      });
      continue;
    }
    if (ch === "'") {
      const start = i;
      i += 1;
      let closed = false;
      while (i < len) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      tokens.push({
        kind: closed ? 'string' : 'unknown',
        value: sql.slice(start, i),
        quoted: true,
        start,
        end: i,
      });
      continue;
    }
    if (ch === '"' || ch === '`') {
      const tokStart = i;
      const quote = ch;
      i += 1;
      let unescaped = '';
      let closed = false;
      while (i < len) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            unescaped += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        unescaped += sql[i];
        i += 1;
      }
      tokens.push({
        kind: closed ? 'ident' : 'unknown',
        value: closed ? unescaped : sql.slice(tokStart, i),
        quoted: true,
        start: tokStart,
        end: i,
      });
      continue;
    }
    if (ch === '[') {
      const tokStart = i;
      i += 1;
      const innerStart = i;
      while (i < len && sql[i] !== ']') i += 1;
      if (i >= len) {
        tokens.push({
          kind: 'unknown',
          value: sql.slice(tokStart),
          quoted: true,
          start: tokStart,
          end: len,
        });
        break;
      }
      const ident = sql.slice(innerStart, i);
      i += 1;
      tokens.push({ kind: 'ident', value: ident, quoted: true, start: tokStart, end: i });
      continue;
    }
    if (
      (ch >= '0' && ch <= '9') ||
      (ch === '.' && i + 1 < len && sql[i + 1] >= '0' && sql[i + 1] <= '9')
    ) {
      const start = i;
      if (ch === '0' && (sql[i + 1] === 'x' || sql[i + 1] === 'X')) {
        i += 2;
        const hexStart = i;
        while (i < len && SQLITE_HEX_DIGIT_RE.test(sql[i])) i += 1;
        tokens.push({
          kind: i > hexStart ? 'number' : 'unknown',
          value: sql.slice(start, i),
          quoted: false,
          start,
          end: i,
        });
        continue;
      }
      let sawDot = ch === '.';
      let sawExp = false;
      i += 1;
      while (i < len) {
        const c = sql[i];
        if (c >= '0' && c <= '9') {
          i += 1;
          continue;
        }
        if (c === '.' && !sawDot && !sawExp) {
          sawDot = true;
          i += 1;
          continue;
        }
        if ((c === 'e' || c === 'E') && !sawExp) {
          const next = sql[i + 1];
          const expDigit =
            next === '+' || next === '-' ? sql[i + 2] : next;
          if (expDigit !== undefined && expDigit >= '0' && expDigit <= '9') {
            sawExp = true;
            i += next === '+' || next === '-' ? 2 : 1;
            continue;
          }
        }
        break;
      }
      tokens.push({ kind: 'number', value: sql.slice(start, i), quoted: false, start, end: i });
      continue;
    }
    if (SQLITE_IDENT_START_RE.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && SQLITE_IDENT_CONT_RE.test(sql[i])) i += 1;
      tokens.push({ kind: 'ident', value: sql.slice(start, i), quoted: false, start, end: i });
      continue;
    }
    const three = sql.slice(i, i + 3);
    if (three === '->>') {
      tokens.push({ kind: 'punct', value: three, quoted: false, start: i, end: i + 3 });
      i += 3;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (
      two === '<>' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '||' ||
      two === '==' ||
      two === '<<' ||
      two === '>>' ||
      two === '->'
    ) {
      tokens.push({ kind: 'punct', value: two, quoted: false, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (SQLITE_SINGLE_PUNCT_CHARS.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch, quoted: false, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    tokens.push({ kind: 'unknown', value: ch, quoted: false, start: i, end: i + 1 });
    i += 1;
  }
  return tokens;
}

const ASCII_UPPER_TO_LOWER: Readonly<Record<string, string>> = {
  A: 'a', B: 'b', C: 'c', D: 'd', E: 'e', F: 'f', G: 'g', H: 'h', I: 'i', J: 'j',
  K: 'k', L: 'l', M: 'm', N: 'n', O: 'o', P: 'p', Q: 'q', R: 'r', S: 's', T: 't',
  U: 'u', V: 'v', W: 'w', X: 'x', Y: 'y', Z: 'z',
};

/**
 * SQLite `COLLATE NOCASE` 규약과 동일하게 ASCII 영문 대문자(`A-Z`)만 소문자로 변환한다.
 */
export function toSqliteAsciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => ASCII_UPPER_TO_LOWER[ch] ?? ch);
}

/**
 * SQLite 큰따옴표(`"`) 식별자 리터럴 내부용으로 `"`를 이스케이프한다.
 */
export function escapeSqliteIdentifier(name: string): string {
  return name.replaceAll('"', '""');
}

function readDdlIdentifierValue(tok: SqliteLexToken | undefined): string | null {
  if (!tok) return null;
  if (tok.kind === 'ident') return tok.value;
  if (tok.kind === 'string') return tok.value.slice(1, -1).replaceAll("''", "'");
  return null;
}

function isUnquotedKeyword(tok: SqliteLexToken | undefined, keywordLower: string): boolean {
  return Boolean(tok && tok.kind === 'ident' && !tok.quoted && toSqliteAsciiLower(tok.value) === keywordLower);
}

const COLUMN_CONSTRAINT_STARTERS: ReadonlySet<string> = new Set([
  'constraint', 'primary', 'not', 'null', 'unique', 'check', 'default', 'collate', 'references', 'generated', 'as',
]);

const TABLE_CONSTRAINT_STARTERS: ReadonlySet<string> = new Set([
  'constraint', 'primary', 'unique', 'check', 'foreign',
]);

function normalizeCheckExprTokens(exprTokens: readonly SqliteLexToken[]): string {
  return exprTokens
    .map((t) => (t.kind === 'ident' ? toSqliteAsciiLower(t.value) : t.value))
    .join(' ');
}

const TARGET_GENOME_ID_CHECK_NORM =
  "typeof ( genome_id ) = 'text' and length ( trim ( genome_id , ' ' || char ( 9 ) || char ( 10 ) || char ( 13 ) ) ) > 0";
const LEGACY_GENOME_ID_CHECK_1ARG_NORM =
  "typeof ( genome_id ) = 'text' and length ( trim ( genome_id ) ) > 0";
const EXPECTED_STAGE_CHECK_NORM =
  "stage in ( 'research' , 'arena' , 'candidate' , 'paper_probation' )";
const EXPECTED_UNCONSTRAINED_CHECK_NORM = 'unconstrained in ( 0 , 1 )';

interface ParsedColumnSpec {
  readonly rawName: string;
  readonly lowerName: string;
  readonly declaredTypeLower: string;
  readonly hasPrimaryKey: boolean;
  readonly hasNotNull: boolean;
  readonly checks: readonly string[];
}

function parseSingleColumnDef(colTokens: readonly SqliteLexToken[]): ParsedColumnSpec | null {
  if (colTokens.length === 0) return null;
  if (!colTokens[0].quoted && colTokens[0].kind === 'ident' && TABLE_CONSTRAINT_STARTERS.has(toSqliteAsciiLower(colTokens[0].value))) {
    return null;
  }
  const rawName = readDdlIdentifierValue(colTokens[0]);
  if (!rawName) return null;
  const lowerName = toSqliteAsciiLower(rawName);

  let pos = 1;
  let declaredTypeLower = '';
  if (
    pos < colTokens.length &&
    !(colTokens[pos].kind === 'ident' && !colTokens[pos].quoted && COLUMN_CONSTRAINT_STARTERS.has(toSqliteAsciiLower(colTokens[pos].value)))
  ) {
    const rawType = readDdlIdentifierValue(colTokens[pos]);
    if (!rawType) return null;
    declaredTypeLower = toSqliteAsciiLower(rawType);
    pos += 1;
  }

  let hasPrimaryKey = false;
  let hasNotNull = false;
  const checks: string[] = [];

  while (pos < colTokens.length) {
    if (isUnquotedKeyword(colTokens[pos], 'constraint')) {
      if (pos + 1 >= colTokens.length || readDdlIdentifierValue(colTokens[pos + 1]) === null) return null;
      pos += 2;
      if (pos >= colTokens.length) return null;
    }

    if (isUnquotedKeyword(colTokens[pos], 'primary') && isUnquotedKeyword(colTokens[pos + 1], 'key')) {
      if (hasPrimaryKey) return null;
      hasPrimaryKey = true;
      pos += 2;
      if (isUnquotedKeyword(colTokens[pos], 'asc')) pos += 1;
      continue;
    }

    if (isUnquotedKeyword(colTokens[pos], 'not') && isUnquotedKeyword(colTokens[pos + 1], 'null')) {
      if (hasNotNull) return null;
      hasNotNull = true;
      pos += 2;
      continue;
    }

    if (isUnquotedKeyword(colTokens[pos], 'null')) {
      if (hasNotNull) return null;
      pos += 1;
      continue;
    }

    if (isUnquotedKeyword(colTokens[pos], 'check') && colTokens[pos + 1]?.kind === 'punct' && colTokens[pos + 1].value === '(') {
      pos += 2;
      const exprStart = pos;
      let depth = 1;
      while (pos < colTokens.length && depth > 0) {
        if (colTokens[pos].kind === 'punct' && colTokens[pos].value === '(') depth += 1;
        else if (colTokens[pos].kind === 'punct' && colTokens[pos].value === ')') depth -= 1;
        pos += 1;
      }
      if (depth !== 0) return null;
      const exprSlice = colTokens.slice(exprStart, pos - 1);
      if (exprSlice.length === 0) return null;
      checks.push(normalizeCheckExprTokens(exprSlice));
      continue;
    }

    return null;
  }

  return { rawName, lowerName, declaredTypeLower, hasPrimaryKey, hasNotNull, checks };
}

function parseTableLevelGenomePkOnly(itemTokens: readonly SqliteLexToken[]): boolean {
  let pos = 0;
  if (isUnquotedKeyword(itemTokens[pos], 'constraint')) {
    if (pos + 1 >= itemTokens.length || readDdlIdentifierValue(itemTokens[pos + 1]) === null) return false;
    pos += 2;
  }
  if (!isUnquotedKeyword(itemTokens[pos], 'primary') || !isUnquotedKeyword(itemTokens[pos + 1], 'key')) {
    return false;
  }
  pos += 2;
  if (itemTokens[pos]?.kind !== 'punct' || itemTokens[pos].value !== '(') return false;
  pos += 1;
  const pkCol = readDdlIdentifierValue(itemTokens[pos]);
  if (!pkCol || toSqliteAsciiLower(pkCol) !== 'genome_id') return false;
  pos += 1;
  if (isUnquotedKeyword(itemTokens[pos], 'asc')) pos += 1;
  if (itemTokens[pos]?.kind !== 'punct' || itemTokens[pos].value !== ')') return false;
  return pos + 1 === itemTokens.length;
}

function classifyResearchGenomesCreateSql(sql: string): 'target' | 'legacy' | 'unsupported' {
  const tokens = tokenizeSqliteSql(sql);
  while (tokens.length > 0 && tokens[tokens.length - 1].kind === 'punct' && tokens[tokens.length - 1].value === ';') {
    tokens.pop();
  }
  if (tokens.some((t) => t.kind === 'unknown')) return 'unsupported';

  let idx = 0;
  if (!isUnquotedKeyword(tokens[idx], 'create')) return 'unsupported';
  idx += 1;
  if (!isUnquotedKeyword(tokens[idx], 'table')) return 'unsupported';
  idx += 1;
  if (isUnquotedKeyword(tokens[idx], 'if') && isUnquotedKeyword(tokens[idx + 1], 'not') && isUnquotedKeyword(tokens[idx + 2], 'exists')) {
    idx += 3;
  }
  if (tokens[idx + 1]?.kind === 'punct' && tokens[idx + 1].value === '.') {
    const schemaName = readDdlIdentifierValue(tokens[idx]);
    if (!schemaName || toSqliteAsciiLower(schemaName) !== 'main') return 'unsupported';
    idx += 2;
  }
  const rawTableName = readDdlIdentifierValue(tokens[idx]);
  if (!rawTableName || toSqliteAsciiLower(rawTableName) !== 'research_genomes') return 'unsupported';
  idx += 1;

  if (tokens[idx]?.kind !== 'punct' || tokens[idx].value !== '(') return 'unsupported';
  if (tokens[tokens.length - 1]?.kind !== 'punct' || tokens[tokens.length - 1].value !== ')') return 'unsupported';

  const bodyTokens = tokens.slice(idx + 1, tokens.length - 1);
  const items: SqliteLexToken[][] = [];
  let current: SqliteLexToken[] = [];
  let depth = 0;
  for (const tok of bodyTokens) {
    if (tok.kind === 'punct' && tok.value === '(') {
      depth += 1;
      current.push(tok);
    } else if (tok.kind === 'punct' && tok.value === ')') {
      depth -= 1;
      if (depth < 0) return 'unsupported';
      current.push(tok);
    } else if (depth === 0 && tok.kind === 'punct' && tok.value === ',') {
      items.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (depth !== 0) return 'unsupported';
  if (current.length > 0) items.push(current);

  let hasTableLevelPk = false;
  let colItems = items;
  if (items.length === RESEARCH_GENOMES_ALL_COLUMNS.length + 1) {
    if (!parseTableLevelGenomePkOnly(items[items.length - 1])) return 'unsupported';
    hasTableLevelPk = true;
    colItems = items.slice(0, RESEARCH_GENOMES_ALL_COLUMNS.length);
  } else if (items.length !== RESEARCH_GENOMES_ALL_COLUMNS.length) {
    return 'unsupported';
  }

  const parsedCols: ParsedColumnSpec[] = [];
  for (let i = 0; i < RESEARCH_GENOMES_ALL_COLUMNS.length; i++) {
    const parsed = parseSingleColumnDef(colItems[i]);
    if (!parsed || parsed.lowerName !== RESEARCH_GENOMES_ALL_COLUMNS[i]) return 'unsupported';
    parsedCols.push(parsed);
  }

  for (let tIdx = 0; tIdx < RESEARCH_GENOMES_EXPECTED_TAIL_SPECS.length; tIdx++) {
    const spec = RESEARCH_GENOMES_EXPECTED_TAIL_SPECS[tIdx];
    const col = parsedCols[tIdx + 1];
    if (col.hasPrimaryKey) return 'unsupported';
    if (col.declaredTypeLower !== toSqliteAsciiLower(spec.type)) return 'unsupported';
    if (col.hasNotNull !== (spec.notnull === 1)) return 'unsupported';
    if (spec.name === 'stage') {
      if (col.checks.length !== 1 || col.checks[0] !== EXPECTED_STAGE_CHECK_NORM) return 'unsupported';
    } else if (spec.name === 'unconstrained') {
      if (col.checks.length !== 1 || col.checks[0] !== EXPECTED_UNCONSTRAINED_CHECK_NORM) return 'unsupported';
    } else if (col.checks.length !== 0) {
      return 'unsupported';
    }
  }

  const pkCol = parsedCols[0];
  if (pkCol.hasPrimaryKey === hasTableLevelPk) return 'unsupported';
  if (pkCol.declaredTypeLower !== '' && pkCol.declaredTypeLower !== 'text') return 'unsupported';
  if (pkCol.checks.length > 1) return 'unsupported';
  if (
    pkCol.checks.length === 1 &&
    pkCol.checks[0] !== TARGET_GENOME_ID_CHECK_NORM &&
    pkCol.checks[0] !== LEGACY_GENOME_ID_CHECK_1ARG_NORM
  ) {
    return 'unsupported';
  }

  if (
    !hasTableLevelPk &&
    pkCol.declaredTypeLower === 'text' &&
    pkCol.hasNotNull &&
    pkCol.checks.length === 1 &&
    pkCol.checks[0] === TARGET_GENOME_ID_CHECK_NORM
  ) {
    return 'target';
  }
  return 'legacy';
}

function isUnregisteredSqliteExtensionError(message: string): boolean {
  return /\bno such (?:function|module|collation sequence):\s*\S+/i.test(message);
}

// SQLite 3 lexer(sqlite3Isspace: ' ', '\t', '\n', '\f', '\r')와 일치하도록 수직 탭(\u000B, \v)도 제어문자로 차단한다.
const DISALLOWED_DDL_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000E-\u001F\u007F]/;

const VIEW_BODY_STATEMENT_STARTERS: ReadonlySet<string> = new Set(['select', 'with', 'values']);

const TRIGGER_BODY_STATEMENT_STARTERS: ReadonlySet<string> = new Set([
  'select',
  'values',
  'insert',
  'replace',
  'update',
  'delete',
  'with',
]);

function tokenizeValidatedCreateDdl(
  sql: string,
  contextLabel: string,
  expectedKind: 'view' | 'trigger' | 'index',
): SqliteLexToken[] {
  if (
    typeof sql !== 'string' ||
    sql.trim().length === 0 ||
    DISALLOWED_DDL_CONTROL_CHAR_RE.test(sql)
  ) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} DDL 입력에 빈 값 또는 허용되지 않는 제어문자(NUL/수직 탭 등)가 포함되었습니다(${expectedKind}).`,
    );
  }
  const tokens = tokenizeSqliteSql(sql);
  if (tokens.length === 0 || tokens.some((t) => t.kind === 'unknown')) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} DDL 토큰 검증 실패(${expectedKind}).`,
    );
  }
  return tokens;
}

function resolveSingleStatementEndWithoutInnerSemicolons(
  tokens: readonly SqliteLexToken[],
  contextLabel: string,
  expectedKind: 'view' | 'index',
): number {
  const lastTok = tokens[tokens.length - 1];
  const stmtEnd =
    lastTok?.kind === 'punct' && lastTok.value === ';' ? tokens.length - 1 : tokens.length;
  if (stmtEnd <= 0) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} DDL 문장이 비어 있습니다(${expectedKind}).`,
    );
  }
  for (let i = 0; i < stmtEnd; i += 1) {
    if (tokens[i].kind === 'punct' && tokens[i].value === ';') {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `${contextLabel} DDL에 최상위 다중 문장 세미콜론이 포함되었습니다(${expectedKind}).`,
      );
    }
  }
  return stmtEnd;
}

function assertBalancedParensAndCaseInSlice(
  tokens: readonly SqliteLexToken[],
  startIdx: number,
  endIdx: number,
  contextLabel: string,
  expectedKind: 'view' | 'index',
): void {
  let parenDepth = 0;
  let caseDepth = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const tok = tokens[i];
    const prevTok = i > 0 ? tokens[i - 1] : undefined;
    const precededByDot = prevTok?.kind === 'punct' && prevTok.value === '.';
    if (tok.kind === 'punct' && tok.value === '(') {
      parenDepth += 1;
    } else if (tok.kind === 'punct' && tok.value === ')') {
      parenDepth -= 1;
      if (parenDepth < 0) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `${contextLabel} ${expectedKind.toUpperCase()} 괄호 균형 검증 실패.`,
        );
      }
    } else if (isUnquotedKeyword(tok, 'case') && !precededByDot) {
      caseDepth += 1;
    } else if (caseDepth > 0 && isUnquotedKeyword(tok, 'end') && !precededByDot) {
      caseDepth -= 1;
    }
  }
  if (parenDepth !== 0 || caseDepth !== 0) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} ${expectedKind.toUpperCase()} 미종결 괄호 또는 CASE...END 블록이 감지되었습니다.`,
    );
  }
}

function assertValidViewBodyAfterIdentifier(
  tokens: readonly SqliteLexToken[],
  afterNameIdx: number,
  contextLabel: string,
): void {
  const stmtEnd = resolveSingleStatementEndWithoutInnerSemicolons(tokens, contextLabel, 'view');
  let cursor = afterNameIdx;
  if (cursor < stmtEnd && tokens[cursor]?.kind === 'punct' && tokens[cursor].value === '(') {
    cursor += 1;
    const firstCol = cursor < stmtEnd ? readDdlIdentifierValue(tokens[cursor]) : null;
    if (!firstCol) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `${contextLabel} VIEW 컬럼 목록 검증 실패.`,
      );
    }
    cursor += 1;
    while (cursor < stmtEnd && tokens[cursor]?.kind === 'punct' && tokens[cursor].value === ',') {
      cursor += 1;
      const nextCol = cursor < stmtEnd ? readDdlIdentifierValue(tokens[cursor]) : null;
      if (!nextCol) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `${contextLabel} VIEW 컬럼 목록 검증 실패.`,
        );
      }
      cursor += 1;
    }
    if (cursor >= stmtEnd || tokens[cursor]?.kind !== 'punct' || tokens[cursor].value !== ')') {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `${contextLabel} VIEW 컬럼 목록 닫는 괄호 검증 실패.`,
      );
    }
    cursor += 1;
  }

  const bodyStart = cursor + 1;
  if (cursor >= stmtEnd || !isUnquotedKeyword(tokens[cursor], 'as') || bodyStart >= stmtEnd) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} VIEW AS 본문 검증 실패.`,
    );
  }
  const starterTok = tokens[bodyStart];
  if (
    !starterTok ||
    starterTok.kind !== 'ident' ||
    starterTok.quoted ||
    !VIEW_BODY_STATEMENT_STARTERS.has(toSqliteAsciiLower(starterTok.value))
  ) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} VIEW AS 뒤 SELECT/WITH/VALUES 시작 키워드 검증 실패.`,
    );
  }
  assertBalancedParensAndCaseInSlice(tokens, bodyStart, stmtEnd, contextLabel, 'view');
}

function assertValidIndexBodyAfterIdentifier(
  tokens: readonly SqliteLexToken[],
  afterNameIdx: number,
  contextLabel: string,
): void {
  const stmtEnd = resolveSingleStatementEndWithoutInnerSemicolons(tokens, contextLabel, 'index');
  const tblIdent = afterNameIdx + 1 < stmtEnd ? readDdlIdentifierValue(tokens[afterNameIdx + 1]) : null;
  const openParenIdx = afterNameIdx + 2;
  // SQLite CREATE [UNIQUE] INDEX ... ON table(...)에서 ON 대상 테이블은 스키마 한정자(main. 등)를 사용할 수 없으며 즉시 '('가 뒤따라야 한다.
  if (
    afterNameIdx >= stmtEnd ||
    !isUnquotedKeyword(tokens[afterNameIdx], 'on') ||
    !tblIdent ||
    openParenIdx >= stmtEnd ||
    tokens[openParenIdx]?.kind !== 'punct' ||
    tokens[openParenIdx].value !== '('
  ) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} INDEX ON 비한정 대상 테이블 및 컬럼 목록('(') 검증 실패.`,
    );
  }

  let depth = 0;
  let closeParenIdx = -1;
  for (let i = openParenIdx; i < stmtEnd; i += 1) {
    if (tokens[i].kind === 'punct' && tokens[i].value === '(') {
      depth += 1;
    } else if (tokens[i].kind === 'punct' && tokens[i].value === ')') {
      depth -= 1;
      if (depth === 0) {
        closeParenIdx = i;
        break;
      }
    }
  }
  if (closeParenIdx === -1 || closeParenIdx <= openParenIdx + 1) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} INDEX 컬럼 목록 괄호 검증 실패.`,
    );
  }
  assertBalancedParensAndCaseInSlice(tokens, openParenIdx + 1, closeParenIdx, contextLabel, 'index');

  if (closeParenIdx + 1 < stmtEnd) {
    const whereIdx = closeParenIdx + 1;
    if (!isUnquotedKeyword(tokens[whereIdx], 'where') || whereIdx + 1 >= stmtEnd) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `${contextLabel} INDEX WHERE 조건절 또는 후행 토큰 검증 실패.`,
      );
    }
    assertBalancedParensAndCaseInSlice(tokens, whereIdx + 1, stmtEnd, contextLabel, 'index');
  }
}

export function ensureMainQualifiedCreateSql(
  sql: string,
  expectedKind: 'view' | 'trigger' | 'index',
): string {
  const tokens = tokenizeValidatedCreateDdl(sql, '재생성', expectedKind);
  let idx = 0;
  if (!isUnquotedKeyword(tokens[idx], 'create')) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `재생성 DDL 시작 키워드 검증 실패(${expectedKind}).`,
    );
  }
  idx += 1;
  if (expectedKind === 'index' && isUnquotedKeyword(tokens[idx], 'unique')) {
    idx += 1;
  }
  if (!isUnquotedKeyword(tokens[idx], expectedKind)) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `재생성 DDL 객체 유형 검증 실패(${expectedKind}).`,
    );
  }
  idx += 1;
  if (
    isUnquotedKeyword(tokens[idx], 'if') &&
    isUnquotedKeyword(tokens[idx + 1], 'not') &&
    isUnquotedKeyword(tokens[idx + 2], 'exists')
  ) {
    idx += 3;
  }
  const targetTok = tokens[idx];
  const firstIdent = readDdlIdentifierValue(targetTok);
  if (!targetTok || firstIdent === null || firstIdent.length === 0) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `재생성 DDL 객체 식별자 검증 실패(${expectedKind}).`,
    );
  }
  let afterNameIdx: number;
  let alreadyMainQualified = false;
  if (tokens[idx + 1]?.kind === 'punct' && tokens[idx + 1].value === '.') {
    const nameTok = readDdlIdentifierValue(tokens[idx + 2]);
    if (toSqliteAsciiLower(firstIdent) !== 'main' || !nameTok) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `재생성 DDL 스키마 한정자 검증 실패(${expectedKind}).`,
      );
    }
    afterNameIdx = idx + 3;
    alreadyMainQualified = true;
  } else {
    afterNameIdx = idx + 1;
  }

  if (expectedKind === 'view') {
    assertValidViewBodyAfterIdentifier(tokens, afterNameIdx, '재생성');
  } else if (expectedKind === 'trigger') {
    assertValidTriggerDdlTokens(tokens, 'main', '재생성');
  } else {
    assertValidIndexBodyAfterIdentifier(tokens, afterNameIdx, '재생성');
  }

  if (alreadyMainQualified) {
    return sql;
  }
  const prevChar = targetTok.start > 0 ? sql[targetTok.start - 1] : '';
  const leadingSep =
    prevChar.length > 0 && SQLITE_IDENT_CONT_RE.test(prevChar) ? ' ' : '';
  return `${sql.slice(0, targetTok.start)}${leadingSep}main.${sql.slice(targetTok.start)}`;
}

export function ensureTempCreateSql(sql: string, expectedKind: 'view' | 'trigger'): string {
  const tokens = tokenizeValidatedCreateDdl(sql, '임시 객체 재생성', expectedKind);
  let idx = 0;
  if (!isUnquotedKeyword(tokens[idx], 'create')) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `임시 객체 재생성 DDL 시작 키워드 검증 실패(${expectedKind}).`,
    );
  }
  const createEnd = tokens[idx].end;
  idx += 1;
  const hasTempKeyword =
    isUnquotedKeyword(tokens[idx], 'temp') || isUnquotedKeyword(tokens[idx], 'temporary');
  if (hasTempKeyword) {
    idx += 1;
  }
  if (!isUnquotedKeyword(tokens[idx], expectedKind)) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `임시 객체 재생성 DDL 유형 검증 실패(${expectedKind}).`,
    );
  }
  let nameIdx = idx + 1;
  if (
    isUnquotedKeyword(tokens[nameIdx], 'if') &&
    isUnquotedKeyword(tokens[nameIdx + 1], 'not') &&
    isUnquotedKeyword(tokens[nameIdx + 2], 'exists')
  ) {
    nameIdx += 3;
  }
  const targetTok = tokens[nameIdx];
  const firstIdent = readDdlIdentifierValue(targetTok);
  if (!targetTok || firstIdent === null || firstIdent.length === 0) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `임시 객체 재생성 DDL 객체 식별자 검증 실패(${expectedKind}).`,
    );
  }
  let afterNameIdx: number;
  let alreadyTempQualified = false;
  if (tokens[nameIdx + 1]?.kind === 'punct' && tokens[nameIdx + 1].value === '.') {
    // SQLite는 CREATE TEMP TRIGGER temp.tr 구문을 거부한다(temporary trigger may not have qualified name).
    if (hasTempKeyword && expectedKind === 'trigger') {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        '임시 트리거(CREATE TEMP TRIGGER)는 스키마 한정자(schema.trigger)를 함께 사용할 수 없습니다.',
      );
    }
    const objName = readDdlIdentifierValue(tokens[nameIdx + 2]);
    if (toSqliteAsciiLower(firstIdent) !== 'temp' || !objName) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `임시 객체 재생성 DDL 스키마 한정자 검증 실패(${expectedKind}).`,
      );
    }
    afterNameIdx = nameIdx + 3;
    alreadyTempQualified = true;
  } else {
    afterNameIdx = nameIdx + 1;
  }

  if (expectedKind === 'view') {
    assertValidViewBodyAfterIdentifier(tokens, afterNameIdx, '임시 객체 재생성');
  } else {
    assertValidTriggerDdlTokens(tokens, 'temp', '임시 객체 재생성');
  }

  if (hasTempKeyword || alreadyTempQualified) {
    return sql;
  }
  const nextChar = createEnd < sql.length ? sql[createEnd] : '';
  const trailingSep =
    nextChar.length > 0 && SQLITE_IDENT_CONT_RE.test(nextChar) ? ' ' : '';
  return `${sql.slice(0, createEnd)} TEMP${trailingSep}${sql.slice(createEnd)}`;
}

interface ParsedTriggerHeader {
  readonly targetSchema: string | null;
  readonly targetTable: string;
  readonly timing: 'before' | 'after' | 'instead_of';
  readonly event: 'insert' | 'update' | 'delete';
  readonly updateOfColumns: readonly string[] | null;
}

/**
 * SQLite `CREATE [TEMP|TEMPORARY] TRIGGER` 헤더를 토큰 단위로 해석해
 * 타이밍(`BEFORE`/`AFTER`/`INSTEAD OF`), 이벤트(`INSERT`/`UPDATE [OF ...]`/`DELETE`)와
 * `ON [target_schema.]target_table` 대상 스키마·테이블(또는 뷰) 식별자를 추출한다.
 * 빈 문자열 `ATTACH` 스키마 별칭(`""`), 공백 생략 인용 식별자(`ON[signal]`, `ON"signal"` 등),
 * 주석·문자열 리터럴·`UPDATE OF col1, col2` 및 `WHEN`/`BEGIN...END` 본문의 오인식을 방지하며,
 * 비표준 헤더나 닫히지 않은 토큰(`unknown`)은 `null`을 반환해 Fail-Closed 처리한다.
 */
function parseTriggerHeaderFromTokens(
  tokens: readonly SqliteLexToken[],
): { readonly header: ParsedTriggerHeader; readonly afterTargetIdx: number } | null {
  if (tokens.some((t) => t.kind === 'unknown')) return null;
  let idx = 0;
  if (!isUnquotedKeyword(tokens[idx], 'create')) return null;
  idx += 1;
  if (isUnquotedKeyword(tokens[idx], 'temp') || isUnquotedKeyword(tokens[idx], 'temporary')) {
    idx += 1;
  }
  if (!isUnquotedKeyword(tokens[idx], 'trigger')) return null;
  idx += 1;
  if (
    isUnquotedKeyword(tokens[idx], 'if') &&
    isUnquotedKeyword(tokens[idx + 1], 'not') &&
    isUnquotedKeyword(tokens[idx + 2], 'exists')
  ) {
    idx += 3;
  }
  // [schema.]trigger_name (빈 문자열 스키마 별칭 "" 허용)
  const trigFirst = readDdlIdentifierValue(tokens[idx]);
  if (trigFirst === null) return null;
  if (tokens[idx + 1]?.kind === 'punct' && tokens[idx + 1].value === '.') {
    const trigSecond = readDdlIdentifierValue(tokens[idx + 2]);
    if (!trigSecond) return null;
    idx += 3;
  } else {
    if (!trigFirst) return null;
    idx += 1;
  }
  // 선택 타이밍: BEFORE | AFTER | INSTEAD OF (생략 시 BEFORE)
  let timing: 'before' | 'after' | 'instead_of' = 'before';
  if (isUnquotedKeyword(tokens[idx], 'before')) {
    timing = 'before';
    idx += 1;
  } else if (isUnquotedKeyword(tokens[idx], 'after')) {
    timing = 'after';
    idx += 1;
  } else if (isUnquotedKeyword(tokens[idx], 'instead') && isUnquotedKeyword(tokens[idx + 1], 'of')) {
    timing = 'instead_of';
    idx += 2;
  }
  // 이벤트: DELETE | INSERT | UPDATE [OF col1, col2, ...]
  let event: 'insert' | 'update' | 'delete';
  let updateOfColumns: string[] | null = null;
  if (isUnquotedKeyword(tokens[idx], 'delete')) {
    event = 'delete';
    idx += 1;
  } else if (isUnquotedKeyword(tokens[idx], 'insert')) {
    event = 'insert';
    idx += 1;
  } else if (isUnquotedKeyword(tokens[idx], 'update')) {
    event = 'update';
    idx += 1;
    if (isUnquotedKeyword(tokens[idx], 'of')) {
      idx += 1;
      const firstCol = readDdlIdentifierValue(tokens[idx]);
      if (!firstCol) return null;
      updateOfColumns = [firstCol];
      idx += 1;
      while (tokens[idx]?.kind === 'punct' && tokens[idx].value === ',') {
        idx += 1;
        const nextCol = readDdlIdentifierValue(tokens[idx]);
        if (!nextCol) return null;
        updateOfColumns.push(nextCol);
        idx += 1;
      }
    }
  } else {
    return null;
  }
  // ON [target_schema.]target_table (빈 문자열 스키마 별칭 "" 허용)
  if (!isUnquotedKeyword(tokens[idx], 'on')) return null;
  idx += 1;
  const targetFirst = readDdlIdentifierValue(tokens[idx]);
  if (targetFirst === null) return null;
  if (tokens[idx + 1]?.kind === 'punct' && tokens[idx + 1].value === '.') {
    const targetSecond = readDdlIdentifierValue(tokens[idx + 2]);
    if (!targetSecond) return null;
    return {
      header: {
        targetSchema: targetFirst,
        targetTable: targetSecond,
        timing,
        event,
        updateOfColumns,
      },
      afterTargetIdx: idx + 3,
    };
  }
  if (!targetFirst) return null;
  return {
    header: { targetSchema: null, targetTable: targetFirst, timing, event, updateOfColumns },
    afterTargetIdx: idx + 1,
  };
}

function parseTriggerHeaderFromCreateSql(sql: string): ParsedTriggerHeader | null {
  return parseTriggerHeaderFromTokens(tokenizeSqliteSql(sql))?.header ?? null;
}

/**
 * `CREATE [TEMP|TEMPORARY] TRIGGER` 토큰 스트림의 헤더·`ON` 대상·`FOR EACH ROW`·`WHEN`·`BEGIN ... END` 본문
 * (`CASE ... END` 중첩 깊이 및 세미콜론 종결 포함) 및 최상위 단일 문장 불변식을 검증한다.
 * - 영속(`main`) 트리거는 SQLite 문법에 따라 `ON` 대상 테이블이 비한정(`targetSchema === null`)이어야 한다(`ON aux.t`·`ON temp.t`·`ON main.t` 모두 차단).
 * - 임시(`temp`) 트리거는 SQLite 교차 스키마 TEMP 트리거 규약(`ON [schema.]table`)을 지원하되 다단계 점(`ON a.b.c`) 등은 후속 절 검증에서 차단한다.
 */
function assertValidTriggerDdlTokens(
  tokens: readonly SqliteLexToken[],
  mode: 'main' | 'temp',
  contextLabel: string,
): void {
  const parsed = parseTriggerHeaderFromTokens(tokens);
  if (parsed === null) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} TRIGGER 헤더 검증 실패.`,
    );
  }
  if (mode === 'main' && parsed.header.targetSchema !== null) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} TRIGGER ON 대상 테이블은 스키마 한정자 없이 비한정 식별자여야 합니다.`,
    );
  }

  let idx = parsed.afterTargetIdx;
  if (isUnquotedKeyword(tokens[idx], 'for')) {
    if (
      !isUnquotedKeyword(tokens[idx + 1], 'each') ||
      !isUnquotedKeyword(tokens[idx + 2], 'row')
    ) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `${contextLabel} TRIGGER FOR EACH ROW 절 검증 실패.`,
      );
    }
    idx += 3;
  }

  if (isUnquotedKeyword(tokens[idx], 'when')) {
    idx += 1;
    let whenParenDepth = 0;
    let whenCaseDepth = 0;
    let whenExprTokens = 0;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      const prevTok = tokens[idx - 1];
      const precededByDot = prevTok?.kind === 'punct' && prevTok.value === '.';
      if (tok.kind === 'punct' && tok.value === ';') {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `${contextLabel} TRIGGER WHEN 절 내부 세미콜론은 허용되지 않습니다.`,
        );
      }
      if (tok.kind === 'punct' && tok.value === '(') {
        whenParenDepth += 1;
        whenExprTokens += 1;
        idx += 1;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        whenParenDepth -= 1;
        if (whenParenDepth < 0) {
          throw new ResearchHttpError(
            500,
            'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
            `${contextLabel} TRIGGER WHEN 절 괄호 균형 검증 실패.`,
          );
        }
        whenExprTokens += 1;
        idx += 1;
        continue;
      }
      if (isUnquotedKeyword(tok, 'case') && !precededByDot) {
        whenCaseDepth += 1;
        whenExprTokens += 1;
        idx += 1;
        continue;
      }
      if (isUnquotedKeyword(tok, 'end') && !precededByDot) {
        if (whenCaseDepth <= 0) {
          throw new ResearchHttpError(
            500,
            'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
            `${contextLabel} TRIGGER WHEN 절 CASE...END 균형 검증 실패.`,
          );
        }
        whenCaseDepth -= 1;
        whenExprTokens += 1;
        idx += 1;
        continue;
      }
      if (
        whenParenDepth === 0 &&
        whenCaseDepth === 0 &&
        isUnquotedKeyword(tok, 'begin') &&
        !precededByDot
      ) {
        break;
      }
      whenExprTokens += 1;
      idx += 1;
    }
    if (whenExprTokens === 0 || whenParenDepth !== 0 || whenCaseDepth !== 0) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `${contextLabel} TRIGGER WHEN 조건식 검증 실패.`,
      );
    }
  }

  if (!isUnquotedKeyword(tokens[idx], 'begin')) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} TRIGGER BEGIN...END 본문 시작 키워드가 누락되었습니다.`,
    );
  }
  idx += 1;

  let bodyParenDepth = 0;
  let bodyCaseDepth = 0;
  let completedStatements = 0;
  let currentStmtTokens = 0;
  let triggerEndIdx = -1;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    const prevTok = tokens[idx - 1];
    const precededByDot = prevTok?.kind === 'punct' && prevTok.value === '.';

    if (currentStmtTokens === 0) {
      if (
        bodyParenDepth === 0 &&
        bodyCaseDepth === 0 &&
        isUnquotedKeyword(tok, 'end') &&
        !precededByDot
      ) {
        if (completedStatements < 1) {
          throw new ResearchHttpError(
            500,
            'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
            `${contextLabel} TRIGGER BEGIN...END 본문이 비어 있습니다.`,
          );
        }
        triggerEndIdx = idx;
        break;
      }
      if (
        tok.kind !== 'ident' ||
        tok.quoted ||
        !TRIGGER_BODY_STATEMENT_STARTERS.has(toSqliteAsciiLower(tok.value))
      ) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `${contextLabel} TRIGGER BEGIN...END 내부 허용 문장 검증 실패.`,
        );
      }
      currentStmtTokens = 1;
      idx += 1;
      continue;
    }

    if (tok.kind === 'punct' && tok.value === '(') {
      bodyParenDepth += 1;
      currentStmtTokens += 1;
      idx += 1;
      continue;
    }
    if (tok.kind === 'punct' && tok.value === ')') {
      bodyParenDepth -= 1;
      if (bodyParenDepth < 0) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `${contextLabel} TRIGGER 본문 괄호 균형 검증 실패.`,
        );
      }
      currentStmtTokens += 1;
      idx += 1;
      continue;
    }
    if (isUnquotedKeyword(tok, 'case') && !precededByDot) {
      bodyCaseDepth += 1;
      currentStmtTokens += 1;
      idx += 1;
      continue;
    }
    if (bodyCaseDepth > 0 && isUnquotedKeyword(tok, 'end') && !precededByDot) {
      bodyCaseDepth -= 1;
      currentStmtTokens += 1;
      idx += 1;
      continue;
    }
    if (tok.kind === 'punct' && tok.value === ';') {
      if (bodyParenDepth !== 0 || bodyCaseDepth !== 0) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `${contextLabel} TRIGGER 본문 내부 미종결 괄호/CASE 상태의 세미콜론이 감지되었습니다.`,
        );
      }
      completedStatements += 1;
      currentStmtTokens = 0;
      idx += 1;
      continue;
    }

    currentStmtTokens += 1;
    idx += 1;
  }

  if (triggerEndIdx === -1) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} TRIGGER BEGIN...END 종결 키워드(END) 검증 실패.`,
    );
  }

  const hasSingleTrailingSemicolon =
    triggerEndIdx === tokens.length - 2 &&
    tokens[tokens.length - 1]?.kind === 'punct' &&
    tokens[tokens.length - 1].value === ';';
  if (triggerEndIdx !== tokens.length - 1 && !hasSingleTrailingSemicolon) {
    throw new ResearchHttpError(
      500,
      'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `${contextLabel} TRIGGER END 이후 최상위 다중 문장 또는 후행 토큰은 허용되지 않습니다.`,
    );
  }
}

function pickGenomeRowField(row: Record<string, unknown>, lowerColName: string): unknown {
  if (lowerColName in row) {
    return row[lowerColName];
  }
  for (const key of Object.keys(row)) {
    if (toSqliteAsciiLower(key) === lowerColName) {
      return row[key];
    }
  }
  return undefined;
}

interface ViewValidationSnapshot {
  readonly verifiedColumns: ReadonlyMap<string, readonly string[]>;
  readonly deferredExtensionErrors: ReadonlyMap<string, string>;
}

function assertNoSymlinkInPathChain(targetAbsPath: string): void {
  const parsed = path.parse(targetAbsPath);
  let cursor = parsed.root;
  for (const seg of targetAbsPath.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    if (lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_BACKUP_SYMLINK',
        `연구 DB 마이그레이션 경로 체인에 심볼릭 링크가 감지되어 중단했습니다(${cursor}).`,
      );
    }
  }
}

/**
 * 연구 전용 SQLite 원장(`ResearchStore`).
 */
export class ResearchStore {
  readonly researchDbPath: string;
  readonly workspaceDbPath: string;
  readonly instanceId: string;
  readonly maxConcurrentRuns: number;
  readonly queuedOrphanGraceMs: number;
  preMigrationBackupPath: string | null = null;
  private readonly nowFn: () => number;
  private readonly db: DatabaseSync;
  private readonly dbIdentity: DbFileIdentity | null;
  private readonly closeController = new AbortController();
  private inTx = false;
  private closed = false;

  constructor(options: ResearchStoreOptions) {
    assertIsolatedResearchDbPath(options.researchDbPath, options.workspaceDbPath, {
      allowDistinctInMemory: options.allowDistinctInMemory,
    });

    this.researchDbPath =
      options.researchDbPath.trim() === ':memory:'
        ? ':memory:'
        : path.resolve(options.researchDbPath.trim());
    this.workspaceDbPath =
      options.workspaceDbPath.trim() === ':memory:'
        ? ':memory:'
        : path.resolve(options.workspaceDbPath.trim());
    this.instanceId =
      options.leaseOwner && options.leaseOwner.trim().length > 0
        ? options.leaseOwner.trim()
        : `research-store-${randomUUID()}`;
    this.maxConcurrentRuns = Math.max(1, Math.floor(options.maxConcurrentRuns ?? 2));
    this.queuedOrphanGraceMs = Math.max(
      0,
      Math.floor(options.queuedOrphanGraceMs ?? QUEUED_ORPHAN_GRACE_MS),
    );
    this.nowFn = options.now ?? (() => Date.now());

    let shouldTightenFreshFileMode = false;
    if (this.researchDbPath !== ':memory:') {
      mkdirSync(path.dirname(this.researchDbPath), { recursive: true, mode: 0o700 });
      // 디렉터리 생성 후 물리 격리 및 심볼릭 링크/비정규 파일 여부 재확인
      assertIsolatedResearchDbPath(this.researchDbPath, this.workspaceDbPath);
      assertDbAndSidecarsSafe(this.researchDbPath, this.workspaceDbPath);
      shouldTightenFreshFileMode =
        lstatSync(this.researchDbPath, { throwIfNoEntry: false }) === undefined;
    }

    const testHooks = consumePendingResearchStoreTestHooks(options);
    this.db = new DatabaseSync(this.researchDbPath);
    try {
      if (shouldTightenFreshFileMode) {
        tightenRegularSqliteFileMode(this.researchDbPath);
      }
      testHooks?.configureDatabase?.(this.db);
      this.initSchema();
      if (shouldTightenFreshFileMode) {
        for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
          tightenRegularSqliteFileMode(`${this.researchDbPath}${suffix}`);
        }
      }
      this.loadFrozenSeedsIdempotent(options.seedsDir ?? DEFAULT_SEEDS_DIR);
      this.recoverInterruptedRunsOnBoot();
      if (this.researchDbPath === ':memory:') {
        this.dbIdentity = null;
      } else {
        const identity = captureDbFileIdentity(this.researchDbPath);
        if (identity === null) {
          throw new ResearchHttpError(
            409,
            'DB_IDENTITY_MISMATCH',
            '연구 DB 초기화 직후 파일 식별자(dev/ino)를 캡처할 수 없어 기동을 중단했습니다.',
          );
        }
        this.dbIdentity = identity;
      }
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // 부차 close() 예외가 원본 초기화 실패 원인(err)을 덮어쓰지 않도록 보존
      } finally {
        this.closed = true;
        this.closeController.abort();
      }
      throw err;
    }
  }

  /**
   * 초기화 시점 캡처된 파일 기반 DB의 기준 `{ absPath, dev, ino }` 식별자를 반환한다(`:memory:`는 null).
   */
  getDbFileIdentity(): DbFileIdentity | null {
    return this.dbIdentity;
  }

  private queryScalarNumber(sql: string, key = 'cnt'): number {
    const row = this.db.prepare(sql).get() as Record<string, unknown> | undefined;
    return Number(row?.[key] ?? 0);
  }

  private inspectResearchGenomesSchema(): {
    state: 'absent' | 'target' | 'legacy' | 'unsupported';
    actualTableName: string;
    actualColumnNames: string[];
  } {
    const defaultCols = [...RESEARCH_GENOMES_ALL_COLUMNS];
    const tableRows = this.db
      .prepare(
        "SELECT name, sql FROM main.sqlite_master WHERE type = 'table' AND name = 'research_genomes' COLLATE NOCASE",
      )
      .all() as Array<{ name?: unknown; sql?: unknown }>;
    const matched = tableRows.filter(
      (r) => typeof r.name === 'string' && toSqliteAsciiLower(r.name) === 'research_genomes',
    );
    if (matched.length === 0) {
      return { state: 'absent', actualTableName: 'research_genomes', actualColumnNames: defaultCols };
    }
    if (matched.length > 1 || typeof matched[0].sql !== 'string') {
      return { state: 'unsupported', actualTableName: 'research_genomes', actualColumnNames: defaultCols };
    }

    const actualTableName = String(matched[0].name);
    const escTable = escapeSqliteIdentifier(actualTableName);

    const xCols = this.db.prepare(`PRAGMA main.table_xinfo("${escTable}")`).all() as Array<{
      cid?: unknown;
      name?: unknown;
      type?: unknown;
      notnull?: unknown;
      dflt_value?: unknown;
      pk?: unknown;
      hidden?: unknown;
    }>;
    if (xCols.length !== RESEARCH_GENOMES_ALL_COLUMNS.length) {
      return { state: 'unsupported', actualTableName, actualColumnNames: defaultCols };
    }
    for (const col of xCols) {
      if (Number(col.hidden ?? 0) !== 0 || col.dflt_value !== null || typeof col.name !== 'string') {
        return { state: 'unsupported', actualTableName, actualColumnNames: defaultCols };
      }
    }

    const actualColumnNames = xCols.map((c) => String(c.name));
    const pkCol = xCols[0];
    const pkTypeLower = toSqliteAsciiLower(String(pkCol.type ?? '').trim());
    const pkNotNull = Number(pkCol.notnull ?? 0);
    if (
      toSqliteAsciiLower(actualColumnNames[0]) !== 'genome_id' ||
      Number(pkCol.pk ?? 0) !== 1 ||
      (pkTypeLower !== '' && pkTypeLower !== 'text') ||
      (pkNotNull !== 0 && pkNotNull !== 1)
    ) {
      return { state: 'unsupported', actualTableName, actualColumnNames };
    }

    for (let idx = 0; idx < RESEARCH_GENOMES_EXPECTED_TAIL_SPECS.length; idx++) {
      const spec = RESEARCH_GENOMES_EXPECTED_TAIL_SPECS[idx];
      const actual = xCols[idx + 1];
      if (
        toSqliteAsciiLower(actualColumnNames[idx + 1]) !== spec.name ||
        toSqliteAsciiLower(String(actual.type ?? '').trim()) !== toSqliteAsciiLower(spec.type) ||
        Number(actual.notnull ?? 0) !== spec.notnull ||
        Number(actual.pk ?? 0) !== 0
      ) {
        return { state: 'unsupported', actualTableName, actualColumnNames };
      }
    }

    const fkRows = this.db.prepare(`PRAGMA main.foreign_key_list("${escTable}")`).all();
    if (fkRows.length > 0) {
      return { state: 'unsupported', actualTableName, actualColumnNames };
    }

    const idxRows = this.db.prepare(`PRAGMA main.index_list("${escTable}")`).all() as Array<{
      name?: unknown;
      origin?: unknown;
    }>;
    let pkAutoIndexCount = 0;
    for (const idxRow of idxRows) {
      const origin = String(idxRow.origin ?? '');
      if (origin === 'u') {
        return { state: 'unsupported', actualTableName, actualColumnNames };
      }
      if (origin === 'pk') {
        pkAutoIndexCount += 1;
        const idxName = escapeSqliteIdentifier(String(idxRow.name ?? ''));
        const infoRows = this.db.prepare(`PRAGMA main.index_xinfo("${idxName}")`).all() as Array<{
          key?: unknown;
          name?: unknown;
          desc?: unknown;
          coll?: unknown;
        }>;
        const keyCols = infoRows.filter((r) => Number(r.key ?? 0) === 1);
        if (
          keyCols.length !== 1 ||
          toSqliteAsciiLower(String(keyCols[0].name ?? '')) !== 'genome_id' ||
          Number(keyCols[0].desc ?? 0) !== 0 ||
          toSqliteAsciiLower(String(keyCols[0].coll ?? '')) !== 'binary'
        ) {
          return { state: 'unsupported', actualTableName, actualColumnNames };
        }
      } else if (origin !== 'c') {
        return { state: 'unsupported', actualTableName, actualColumnNames };
      }
    }
    if (pkAutoIndexCount !== 1) {
      return { state: 'unsupported', actualTableName, actualColumnNames };
    }

    const ddlClass = classifyResearchGenomesCreateSql(matched[0].sql);
    if (ddlClass === 'target') {
      const isRuntimeTarget = pkTypeLower === 'text' && pkNotNull === 1;
      return { state: isRuntimeTarget ? 'target' : 'legacy', actualTableName, actualColumnNames };
    }
    return { state: ddlClass, actualTableName, actualColumnNames };
  }

  private assertResearchGenomesDataCompatible(
    actualTableName: string,
    actualPkColumnName: string,
  ): void {
    const escTable = escapeSqliteIdentifier(actualTableName);
    const escPk = escapeSqliteIdentifier(actualPkColumnName);
    const nonTextCount = this.queryScalarNumber(
      `SELECT COUNT(*) AS cnt FROM main."${escTable}" WHERE "${escPk}" IS NULL OR typeof("${escPk}") <> 'text'`,
    );
    if (nonTextCount > 0) {
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_NON_TEXT_GENOME_ID',
        `research_genomes.genome_id에 NULL 또는 비문자열 행(${nonTextCount}건)이 존재하여 무손실 TEXT PRIMARY KEY 마이그레이션을 Fail-Closed 중단했습니다.`,
      );
    }
    const emptyIdCount = this.queryScalarNumber(
      `SELECT COUNT(*) AS cnt FROM main."${escTable}" WHERE length(trim("${escPk}")) = 0 OR length(trim("${escPk}", ' ' || char(9) || char(10) || char(13))) = 0`,
    );
    if (emptyIdCount > 0) {
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_EMPTY_GENOME_ID',
        `research_genomes.genome_id에 빈 문자열 또는 공백 전용 행(${emptyIdCount}건)이 존재하여 Fail-Closed 중단했습니다.`,
      );
    }
    const dupCount = this.queryScalarNumber(
      `SELECT COUNT(*) - COUNT(DISTINCT CAST("${escPk}" AS TEXT)) AS cnt FROM main."${escTable}"`,
    );
    if (dupCount > 0) {
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_DUPLICATE_GENOME_ID',
        `research_genomes.genome_id TEXT 정규화 시 중복 PK 충돌(${dupCount}건)이 감지되어 Fail-Closed 중단했습니다.`,
      );
    }
  }

  private collectCatalogObjectsFromMaster(
    masterTable: 'main.sqlite_master' | 'sqlite_temp_master',
    objectType: 'view' | 'trigger',
  ): Array<{ name: string; tblName: string; sql: string }> {
    const rows = this.db
      .prepare(`SELECT name, tbl_name, sql FROM ${masterTable} WHERE type = '${objectType}' ORDER BY rowid ASC`)
      .all() as Array<{ name: unknown; tbl_name: unknown; sql: unknown }>;
    const list: Array<{ name: string; tblName: string; sql: string }> = [];
    for (const r of rows) {
      const name = typeof r.name === 'string' ? r.name : '';
      const tblName = typeof r.tbl_name === 'string' ? r.tbl_name : '';
      const sql = typeof r.sql === 'string' ? r.sql : '';
      if (!name || !tblName || !sql.trim()) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `재구성 불가능한 ${objectType} 정의가 감지되었습니다(${masterTable}).`,
        );
      }
      list.push({ name, tblName, sql });
    }
    return list;
  }

  private collectPersistentCatalogPlan(): {
    ownIndexesSql: string[];
    allViews: Array<{ name: string; tblName: string; sql: string }>;
    allTriggers: Array<{ name: string; tblName: string; sql: string }>;
    tempViews: Array<{ name: string; tblName: string; sql: string }>;
    tempTriggers: Array<{ name: string; tblName: string; sql: string }>;
  } {
    const ownIndexRows = this.db
      .prepare(
        `SELECT tbl_name, sql FROM main.sqlite_master
         WHERE type = 'index' AND tbl_name = 'research_genomes' COLLATE NOCASE AND sql IS NOT NULL
         ORDER BY rowid ASC`,
      )
      .all() as Array<{ tbl_name: unknown; sql: unknown }>;
    const ownIndexesSql: string[] = [];
    for (const r of ownIndexRows) {
      if (typeof r.tbl_name !== 'string' || toSqliteAsciiLower(r.tbl_name) !== 'research_genomes') continue;
      const sql = typeof r.sql === 'string' ? r.sql : '';
      if (!sql.trim()) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY', '재구성 불가능한 인덱스 정의가 감지되었습니다.');
      }
      ownIndexesSql.push(sql);
    }

    const allViews = this.collectCatalogObjectsFromMaster('main.sqlite_master', 'view');
    const allTriggers = this.collectCatalogObjectsFromMaster('main.sqlite_master', 'trigger');
    const tempViews = this.collectCatalogObjectsFromMaster('sqlite_temp_master', 'view');
    const tempTriggers = this.collectCatalogObjectsFromMaster('sqlite_temp_master', 'trigger');

    return { ownIndexesSql, allViews, allTriggers, tempViews, tempTriggers };
  }

  /**
   * 데이터 변이가 전혀 없는 읽기 전용 `EXPLAIN` 바이트코드로 `TEMP` 트리거가 실제로
   * `resolvedSchema.targetTable`에 현재 바인딩되어 있는지 확인한다.
   * `ATTACH` 후 `DETACH`되어 비발화 상태로 남은 고아 `TEMP` 트리거(스키마 생략 및 스키마 명시·재`ATTACH` 포함)가
   * 마이그레이션 재생성 중 의도치 않게 재활성화(`0 → 1`)되는 사고를 Fail-Closed 차단한다.
   */
  private verifyTempTriggerCurrentlyBound(
    trg: { name: string; tblName: string; sql: string },
    parsed: ParsedTriggerHeader,
    resolvedSchema: string,
    targetKind: 'table' | 'view',
  ): void {
    const escSchema = escapeSqliteIdentifier(resolvedSchema);
    const escTable = escapeSqliteIdentifier(parsed.targetTable);
    const displaySchema = resolvedSchema === '' ? '""' : resolvedSchema;

    if (targetKind === 'view' && parsed.timing !== 'instead_of') {
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
        `임시 트리거(${trg.name})가 뷰(${displaySchema}.${parsed.targetTable})를 대상으로 하지만 INSTEAD OF 트리거가 아니어서 사전 검증에서 마이그레이션을 Fail-Closed 중단했습니다.`,
      );
    }
    if (targetKind === 'table' && parsed.timing === 'instead_of') {
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
        `임시 트리거(${trg.name})가 일반 테이블(${displaySchema}.${parsed.targetTable})에 INSTEAD OF로 선언되어 사전 검증에서 마이그레이션을 Fail-Closed 중단했습니다.`,
      );
    }

    let explainSql: string;
    let probedUpdateCol: string | null = null;
    if (parsed.event === 'insert') {
      // OR ABORT로 테이블/컬럼의 ON CONFLICT REPLACE 부수 DELETE 트리거 발화를 원천 배제(뷰 INSTEAD OF INSERT 호환 확인)
      explainSql = `EXPLAIN INSERT OR ABORT INTO "${escSchema}"."${escTable}" DEFAULT VALUES`;
    } else if (parsed.event === 'delete') {
      explainSql = `EXPLAIN DELETE FROM "${escSchema}"."${escTable}" WHERE 0`;
    } else {
      const xCols = this.db
        .prepare(`PRAGMA "${escSchema}".table_xinfo("${escTable}")`)
        .all() as Array<{ name?: unknown; hidden?: unknown }>;
      const allColNamesLower = new Set(
        xCols
          .filter((c) => typeof c.name === 'string' && c.name.length > 0)
          .map((c) => toSqliteAsciiLower(String(c.name))),
      );
      const writableCols = xCols
        .filter((c) => typeof c.name === 'string' && c.name.length > 0 && Number(c.hidden ?? 0) === 0)
        .map((c) => String(c.name));
      const writableColByLower = new Map<string, string>();
      for (const col of writableCols) {
        const lower = toSqliteAsciiLower(col);
        if (!writableColByLower.has(lower)) {
          writableColByLower.set(lower, col);
        }
      }
      const isValidRowidAlias = (lower: string): boolean =>
        targetKind === 'table' &&
        (lower === 'rowid' || lower === '_rowid_' || lower === 'oid') &&
        !allColNamesLower.has(lower);

      if (parsed.updateOfColumns !== null) {
        // UPDATE OF 목록의 모든 컬럼이 대상 객체에 실존하는지 백업 전에 전수 조기 검증
        for (const wantedCol of parsed.updateOfColumns) {
          const lower = toSqliteAsciiLower(wantedCol);
          if (!writableColByLower.has(lower) && !isValidRowidAlias(lower)) {
            throw new ResearchHttpError(
              409,
              'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
              `임시 트리거(${trg.name})의 UPDATE OF 대상 컬럼(${wantedCol})이 현재 객체(${displaySchema}.${parsed.targetTable})에 존재하지 않거나 쓰기 불가하여 백업 전 마이그레이션을 Fail-Closed 중단했습니다.`,
            );
          }
        }
        const lowerWanted = new Set(parsed.updateOfColumns.map((c) => toSqliteAsciiLower(c)));
        probedUpdateCol = writableCols.find((c) => lowerWanted.has(toSqliteAsciiLower(c))) ?? null;
        // 일반 rowid 테이블의 암시 별칭(rowid/_rowid_/oid)이 사용자 컬럼으로 가려지지 않은 경우 그대로 프로브
        if (probedUpdateCol === null && targetKind === 'table') {
          const rowidAlias = parsed.updateOfColumns.find((col) =>
            isValidRowidAlias(toSqliteAsciiLower(col)),
          );
          probedUpdateCol = rowidAlias ?? null;
        }
      } else {
        probedUpdateCol = writableCols[0] ?? null;
      }
      if (probedUpdateCol === null) {
        throw new ResearchHttpError(
          409,
          'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
          `임시 트리거(${trg.name})의 UPDATE 대상(${displaySchema}.${parsed.targetTable})에서 바인딩 검증용 쓰기 가능 컬럼을 확인할 수 없어 마이그레이션을 Fail-Closed 중단했습니다.`,
        );
      }
      const escCol = escapeSqliteIdentifier(probedUpdateCol);
      // OR ABORT로 ON CONFLICT REPLACE 부수 DELETE 트리거 발화를 원천 배제(뷰 INSTEAD OF UPDATE 호환 확인)
      explainSql = `EXPLAIN UPDATE OR ABORT "${escSchema}"."${escTable}" SET "${escCol}" = NULL WHERE 0`;
    }

    let explainRows: Array<{ addr?: unknown; opcode?: unknown; p4?: unknown }>;
    try {
      explainRows = this.db.prepare(explainSql).all() as Array<{
        addr?: unknown;
        opcode?: unknown;
        p4?: unknown;
      }>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
        `임시 트리거(${trg.name})의 실제 바인딩 상태를 읽기 전용 EXPLAIN으로 검증하지 못해 마이그레이션을 Fail-Closed 중단했습니다(${displaySchema}.${parsed.targetTable}: ${msg}).`,
      );
    }

    // EXPLAIN VDBE 출력은 BFS 순서이므로 최상위 문장(subprogs[0])의 Program opcode 개수만큼
    // 바로 뒤따르는 직계 서브프로그램(subprogs[1 .. directProgramCount]) 헤더('-- TRIGGER <name>')만 검사한다.
    const subprogs: Array<Array<{ addr?: unknown; opcode?: unknown; p4?: unknown }>> = [];
    for (const row of explainRows) {
      if (Number(row.addr) === 0) {
        subprogs.push([row]);
      } else if (subprogs.length > 0) {
        subprogs[subprogs.length - 1].push(row);
      }
    }
    const rootSubprog = subprogs[0] ?? [];
    const directProgramCount = rootSubprog.filter((r) => r.opcode === 'Program').length;
    const directChildren = subprogs.slice(1, 1 + directProgramCount);

    const lowerTrigName = toSqliteAsciiLower(trg.name);
    let observedDirectCount = 0;
    for (const child of directChildren) {
      const initRow = child[0];
      if (
        initRow?.opcode === 'Init' &&
        typeof initRow.p4 === 'string' &&
        initRow.p4.startsWith('-- TRIGGER ')
      ) {
        const emittedName = initRow.p4.slice('-- TRIGGER '.length);
        if (toSqliteAsciiLower(emittedName) === lowerTrigName) {
          observedDirectCount += 1;
        }
      }
    }

    // 대상 스키마(temp 제외)에 동명 영속 트리거가 동일 테이블·이벤트로 공존하면 EXPLAIN에 2회 나타나야
    // temp 트리거까지 실제 바인딩된 것이다(1회만 나타나면 temp 트리거는 DETACH 고아 상태).
    let expectedDirectCount = 1;
    if (toSqliteAsciiLower(resolvedSchema) !== 'temp') {
      const sameSchemaRows = this.db
        .prepare(
          `SELECT name, tbl_name, sql FROM "${escSchema}".sqlite_master
           WHERE type = 'trigger' AND name = ? COLLATE NOCASE`,
        )
        .all(trg.name) as Array<{ name?: unknown; tbl_name?: unknown; sql?: unknown }>;
      for (const sRow of sameSchemaRows) {
        if (
          typeof sRow.name !== 'string' ||
          typeof sRow.tbl_name !== 'string' ||
          typeof sRow.sql !== 'string' ||
          toSqliteAsciiLower(sRow.name) !== lowerTrigName ||
          toSqliteAsciiLower(sRow.tbl_name) !== toSqliteAsciiLower(parsed.targetTable)
        ) {
          continue;
        }
        const sParsed = parseTriggerHeaderFromCreateSql(sRow.sql);
        if (!sParsed) {
          throw new ResearchHttpError(
            500,
            'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
            `동명 영속 트리거(${displaySchema}.${sRow.name})의 DDL을 안전하게 해석할 수 없어 마이그레이션을 중단했습니다.`,
          );
        }
        const firesOnProbe =
          sParsed.event === parsed.event &&
          (parsed.event !== 'update' ||
            sParsed.updateOfColumns === null ||
            (probedUpdateCol !== null &&
              sParsed.updateOfColumns.some(
                (c) => toSqliteAsciiLower(c) === toSqliteAsciiLower(probedUpdateCol!),
              )));
        if (firesOnProbe) {
          expectedDirectCount += 1;
        }
      }
    }

    if (observedDirectCount < expectedDirectCount) {
      throw new ResearchHttpError(
        409,
        'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
        `임시 트리거(${trg.name})가 현재 대상(${displaySchema}.${parsed.targetTable})에 실제 바인딩되어 있지 않아(DETACH 고아 트리거 등) 재생성 시 재활성화 위험으로 마이그레이션을 Fail-Closed 중단했습니다.`,
      );
    }
  }

  /**
   * `TEMP` 트리거 재생성 전에:
   * 1) `PRAGMA database_list`의 모든 스키마(빈 문자열 `ATTACH` 별칭 `""` 포함)를 순회해
   *    스키마를 생략한 `ON <tbl>` 대상이 복수 스키마에 동명 테이블/뷰로 공존하면 재바인딩 위험으로 Fail-Closed 중단하고,
   * 2) 스키마 생략·명시 여부와 무관하게 읽기 전용 `EXPLAIN`으로 현재 대상 테이블/뷰에 실제 바인딩되어 있는지 확인해
   *    `DETACH`된 고아 `TEMP` 트리거의 재활성화(`0 → 1`)를 Fail-Closed 차단한다.
   */
  private assertTempTriggersSafeToRecreate(
    tempTriggers: ReadonlyArray<{ name: string; tblName: string; sql: string }>,
  ): void {
    if (tempTriggers.length === 0) return;

    const dbListRows = this.db.prepare('PRAGMA database_list').all() as Array<{ name?: unknown }>;
    const attachedSchemaByLowerName = new Map<string, string>();
    const schemasByLowerTarget = new Map<string, string[]>();
    const objectKindBySchemaAndLowerTarget = new Map<string, Map<string, 'table' | 'view'>>();
    for (const row of dbListRows) {
      if (typeof row.name !== 'string') continue;
      const schemaName = row.name;
      attachedSchemaByLowerName.set(toSqliteAsciiLower(schemaName), schemaName);
      const escSchema = escapeSqliteIdentifier(schemaName);
      const objRows = this.db
        .prepare(
          `SELECT name, type FROM "${escSchema}".sqlite_master WHERE type IN ('table', 'view')`,
        )
        .all() as Array<{ name?: unknown; type?: unknown }>;
      const kindMap = new Map<string, 'table' | 'view'>();
      objectKindBySchemaAndLowerTarget.set(schemaName, kindMap);
      for (const obj of objRows) {
        if (typeof obj.name !== 'string' || obj.name.length === 0) continue;
        const lowerName = toSqliteAsciiLower(obj.name);
        kindMap.set(lowerName, obj.type === 'view' ? 'view' : 'table');
        const list = schemasByLowerTarget.get(lowerName);
        if (list) {
          if (!list.includes(schemaName)) list.push(schemaName);
        } else {
          schemasByLowerTarget.set(lowerName, [schemaName]);
        }
      }
    }

    for (const trg of tempTriggers) {
      const parsed = parseTriggerHeaderFromCreateSql(trg.sql);
      if (!parsed || toSqliteAsciiLower(parsed.targetTable) !== toSqliteAsciiLower(trg.tblName)) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
          `임시 트리거(${trg.name})의 ON 대상 DDL을 안전하게 해석할 수 없어 마이그레이션을 중단했습니다.`,
        );
      }

      const matchingSchemas = schemasByLowerTarget.get(toSqliteAsciiLower(parsed.targetTable)) ?? [];
      let resolvedSchema: string;
      if (parsed.targetSchema !== null) {
        const matchedSchema = attachedSchemaByLowerName.get(toSqliteAsciiLower(parsed.targetSchema));
        if (matchedSchema === undefined || !matchingSchemas.includes(matchedSchema)) {
          const displaySchema = parsed.targetSchema === '' ? '""' : parsed.targetSchema;
          throw new ResearchHttpError(
            409,
            'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
            `임시 트리거(${trg.name})의 명시 대상(${displaySchema}.${parsed.targetTable})이 현재 연결된 카탈로그에 존재하지 않아(DETACH 고아 트리거 등) 마이그레이션을 Fail-Closed 중단했습니다.`,
          );
        }
        resolvedSchema = matchedSchema;
      } else {
        if (matchingSchemas.length > 1) {
          const displaySchemas = matchingSchemas.map((s) => (s === '' ? '""' : s)).join(', ');
          throw new ResearchHttpError(
            409,
            'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
            `임시 트리거(${trg.name})의 대상(${parsed.targetTable})에 스키마가 생략되어 있고 복수 스키마(${displaySchemas})에 동명 객체가 존재해 재바인딩 위험으로 마이그레이션을 Fail-Closed 중단했습니다.`,
          );
        }
        if (matchingSchemas.length === 0) {
          throw new ResearchHttpError(
            409,
            'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
            `임시 트리거(${trg.name})의 대상 객체(${parsed.targetTable})가 현재 연결된 카탈로그에 존재하지 않아(DETACH 고아 트리거 등) 마이그레이션을 Fail-Closed 중단했습니다.`,
          );
        }
        resolvedSchema = matchingSchemas[0];
      }

      const targetKind =
        objectKindBySchemaAndLowerTarget
          .get(resolvedSchema)
          ?.get(toSqliteAsciiLower(parsed.targetTable)) ?? 'table';
      this.verifyTempTriggerCurrentlyBound(trg, parsed, resolvedSchema, targetKind);
    }
  }

  private inspectViewsBeforeMigration(
    schema: 'main' | 'temp',
    views: ReadonlyArray<{ name: string }>,
  ): ViewValidationSnapshot {
    const verifiedColumns = new Map<string, readonly string[]>();
    const deferredExtensionErrors = new Map<string, string>();

    for (const view of views) {
      try {
        const stmt = this.db.prepare(
          `SELECT * FROM ${schema}."${escapeSqliteIdentifier(view.name)}" LIMIT 0`,
        );
        stmt.all();
        const colNames = stmt.columns().map((c) => String(c.name ?? ''));
        verifiedColumns.set(view.name, colNames);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/circularly defined/i.test(msg)) {
          throw new ResearchHttpError(
            409,
            'SCHEMA_MIGRATION_DEPENDENCY_CYCLE',
            `뷰 순환 참조가 감지되어 원본 보존을 위해 마이그레이션을 중단했습니다(${schema}.${view.name}): ${msg}`,
          );
        }
        if (isUnregisteredSqliteExtensionError(msg)) {
          deferredExtensionErrors.set(view.name, msg);
          continue;
        }
        throw err;
      }
    }

    return { verifiedColumns, deferredExtensionErrors };
  }

  private verifyViewsAndTriggersAfterMigration(
    schema: 'main' | 'temp',
    expectedViews: ReadonlyArray<{ name: string; sql: string }>,
    expectedTriggers: ReadonlyArray<{ name: string; tblName: string; sql: string }>,
    preSnapshot: ViewValidationSnapshot,
  ): void {
    const masterTable = schema === 'main' ? 'main.sqlite_master' : 'sqlite_temp_master';
    const actualViews = this.collectCatalogObjectsFromMaster(masterTable, 'view');
    if (
      actualViews.length !== expectedViews.length ||
      actualViews.some((v, i) => v.name !== expectedViews[i].name || v.sql !== expectedViews[i].sql)
    ) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_VIEW_VERIFY_FAILED',
        `마이그레이션 후 ${schema} 뷰 카탈로그 정의가 원본 SQL과 일치하지 않습니다.`,
      );
    }

    const actualTriggers = this.collectCatalogObjectsFromMaster(masterTable, 'trigger');
    if (
      actualTriggers.length !== expectedTriggers.length ||
      actualTriggers.some(
        (t, i) =>
          t.name !== expectedTriggers[i].name ||
          t.tblName !== expectedTriggers[i].tblName ||
          t.sql !== expectedTriggers[i].sql,
      )
    ) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_TRIGGER_VERIFY_FAILED',
        `마이그레이션 후 ${schema} 트리거 카탈로그 정의가 원본 SQL과 일치하지 않습니다.`,
      );
    }

    for (const view of expectedViews) {
      const expectedExtErr = preSnapshot.deferredExtensionErrors.get(view.name);
      if (expectedExtErr !== undefined) {
        let actualErrMsg: string | null = null;
        try {
          const stmt = this.db.prepare(
            `SELECT * FROM ${schema}."${escapeSqliteIdentifier(view.name)}" LIMIT 0`,
          );
          stmt.all();
        } catch (err) {
          actualErrMsg = err instanceof Error ? err.message : String(err);
        }
        if (actualErrMsg !== expectedExtErr) {
          throw new ResearchHttpError(
            500,
            'SCHEMA_MIGRATION_VIEW_VERIFY_FAILED',
            `마이그레이션 후 미등록 확장 뷰(${schema}.${view.name})의 검증 상태가 변경되었습니다(before=${expectedExtErr}, after=${String(actualErrMsg)}).`,
          );
        }
        continue;
      }

      const expectedCols = preSnapshot.verifiedColumns.get(view.name);
      if (!expectedCols) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_VIEW_VERIFY_FAILED',
          `마이그레이션 전 뷰 컬럼 스냅샷이 누락되었습니다(${schema}.${view.name}).`,
        );
      }
      const stmt = this.db.prepare(
        `SELECT * FROM ${schema}."${escapeSqliteIdentifier(view.name)}" LIMIT 0`,
      );
      stmt.all();
      const actualCols = stmt.columns().map((c) => String(c.name ?? ''));
      if (
        actualCols.length !== expectedCols.length ||
        actualCols.some((colName, idx) => colName !== expectedCols[idx])
      ) {
        throw new ResearchHttpError(
          500,
          'SCHEMA_MIGRATION_VIEW_COLUMN_MISMATCH',
          `마이그레이션 전후 뷰 반환 컬럼명이 달라졌습니다(${schema}.${view.name}: before=[${expectedCols.join(',')}], after=[${actualCols.join(',')}]).`,
        );
      }
    }
  }

  private stagePreMigrationBackup(): {
    targetBackupPath: string;
    stagingDir: string;
    stagingFilePath: string;
  } {
    assertNoSymlinkInPathChain(this.researchDbPath);
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      if (lstatSync(`${this.researchDbPath}${suffix}`, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_BACKUP_SYMLINK', `연구 DB 사이드카 심볼릭 링크 감지(${this.researchDbPath}${suffix}).`);
      }
    }

    const defaultCandidate = `${this.researchDbPath}.pre-text-pk.bak`;
    const defaultLst = lstatSync(defaultCandidate, { throwIfNoEntry: false });
    if (defaultLst?.isSymbolicLink()) {
      throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_BACKUP_SYMLINK', `기존 백업 경로 심볼릭 링크 감지(${defaultCandidate}).`);
    }
    const targetBackupPath = defaultLst
      ? `${this.researchDbPath}.pre-text-pk.${this.nowFn()}-${randomUUID().slice(0, 8)}.bak`
      : defaultCandidate;

    assertNoSymlinkInPathChain(targetBackupPath);
    assertIsolatedResearchDbPath(targetBackupPath, this.workspaceDbPath);

    const stagingDir = `${targetBackupPath}.stage-${randomUUID()}`;
    assertNoSymlinkInPathChain(stagingDir);
    mkdirSync(stagingDir, { mode: 0o700 });
    const stagingFilePath = path.join(stagingDir, 'backup.sqlite');

    try {
      chmodSync(stagingDir, 0o700);
      const dirStat = lstatSync(stagingDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || (dirStat.mode & 0o777) !== 0o700) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_BACKUP_FAILED', '백업 스테이징 디렉터리 권한(0o700) 검증 실패.');
      }

      // Node 24.0+ 표준 동기 백업: BEGIN IMMEDIATE 보유 중(쓰기 DML 실행 전) 읽기 전용 연결에서 일관 VACUUM INTO 수행
      const roDb = new DatabaseSync(this.researchDbPath, { readOnly: true });
      try {
        roDb.exec('PRAGMA busy_timeout = 5000');
        roDb.prepare('VACUUM INTO ?').run(stagingFilePath);
      } finally {
        roDb.close();
      }

      const noFollowFlag = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
      const fd = openSync(stagingFilePath, fsConstants.O_RDWR | noFollowFlag);
      try {
        fchmodSync(fd, 0o600);
        if (!fstatSync(fd).isFile()) {
          throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_BACKUP_FAILED', '마이그레이션 백업 스테이징 대상이 일반 파일이 아닙니다.');
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }

      return { targetBackupPath, stagingDir, stagingFilePath };
    } catch (err) {
      try {
        if (lstatSync(stagingFilePath, { throwIfNoEntry: false })) unlinkSync(stagingFilePath);
      } catch { /* ignore */ }
      try {
        if (lstatSync(stagingDir, { throwIfNoEntry: false })) rmdirSync(stagingDir);
      } catch { /* ignore */ }
      throw err;
    }
  }

  private publishStagedBackup(staged: {
    targetBackupPath: string;
    stagingDir: string;
    stagingFilePath: string;
  }): string {
    if (lstatSync(staged.targetBackupPath, { throwIfNoEntry: false })) {
      throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_BACKUP_FAILED', `마이그레이션 백업 대상 경로가 이미 존재합니다(${staged.targetBackupPath}).`);
    }
    renameSync(staged.stagingFilePath, staged.targetBackupPath);
    try {
      const dirFd = openSync(path.dirname(staged.targetBackupPath), fsConstants.O_RDONLY);
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch { /* 일부 FS 디렉터리 fsync 미지원 무시 */ }

    const finalStat = lstatSync(staged.targetBackupPath);
    if (!finalStat.isFile() || finalStat.isSymbolicLink() || (finalStat.mode & 0o777) !== 0o600) {
      throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_BACKUP_FAILED', `마이그레이션 백업 권한(0o600) 검증 실패(${staged.targetBackupPath}).`);
    }
    try {
      if (lstatSync(staged.stagingDir, { throwIfNoEntry: false })) rmdirSync(staged.stagingDir);
    } catch { /* ignore */ }
    return staged.targetBackupPath;
  }

  /**
   * 구버전 또는 약한 `research_genomes` 스키마를 감지하면 `BEGIN IMMEDIATE` 쓰기 잠금 하에서
   * 정규화 DDL·데이터·종속 뷰/트리거를 재검증하고 `0o600` 일관 백업 후
   * `genome_id TEXT PRIMARY KEY NOT NULL CHECK(...)` 목표 스키마로 무손실 재구축한다.
   */
  private migrateResearchGenomesPrimaryKeyIfNeeded(): void {
    const preInspected = this.inspectResearchGenomesSchema();
    if (preInspected.state === 'absent' || preInspected.state === 'target') {
      return;
    }

    if (this.db.isTransaction) {
      throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_ACTIVE_TX', '활성 트랜잭션 내부에서는 PRAGMA foreign_keys 제어가 불가합니다.');
    }

    const priorForeignKeysOn = this.queryScalarNumber('PRAGMA foreign_keys', 'foreign_keys') !== 0;
    this.db.exec('PRAGMA foreign_keys = OFF');

    let stagedBackup: { targetBackupPath: string; stagingDir: string; stagingFilePath: string } | null = null;
    let publishedBackupPath: string | null = null;

    try {
      if (this.queryScalarNumber('PRAGMA foreign_keys', 'foreign_keys') !== 0) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_FK_TOGGLE_FAILED', 'PRAGMA foreign_keys = OFF 전환에 실패했습니다.');
      }

      // [B1] 최우선 BEGIN IMMEDIATE 쓰기 잠금 획득 후 스키마·종속 객체 재조회(Double-Check)
      this.db.exec('BEGIN IMMEDIATE');

      const lockedInspected = this.inspectResearchGenomesSchema();
      if (lockedInspected.state === 'absent' || lockedInspected.state === 'target') {
        this.db.exec('COMMIT');
        return;
      }
      if (lockedInspected.state === 'unsupported') {
        throw new ResearchHttpError(
          409,
          'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA',
          'UNSUPPORTED_SCHEMA: 공식 지원 구버전 스키마가 아닌 커스텀 컬럼·인라인 제약·인덱스가 감지되어 원본 보존을 위해 마이그레이션을 중단했습니다.',
        );
      }

      const escActualTable = escapeSqliteIdentifier(lockedInspected.actualTableName);
      this.assertResearchGenomesDataCompatible(
        lockedInspected.actualTableName,
        lockedInspected.actualColumnNames[0],
      );

      const conflictRows = this.db
        .prepare(
          "SELECT name FROM main.sqlite_master WHERE type IN ('table', 'view') AND name = 'research_genomes_new' COLLATE NOCASE",
        )
        .all() as Array<{ name?: unknown }>;
      if (conflictRows.some((r) => typeof r.name === 'string' && toSqliteAsciiLower(r.name) === 'research_genomes_new')) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_TEMP_TABLE_CONFLICT', '임시 테이블(research_genomes_new)이 이미 존재합니다.');
      }

      const preFkViolations = this.db.prepare('PRAGMA main.foreign_key_check').all();
      if (preFkViolations.length > 0) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_FK_VIOLATION', `마이그레이션 전 기존 외래키 위반(${preFkViolations.length}건)이 감지되었습니다.`);
      }

      // [R3-2 / R4-M1 / R4-M2 / R4-m1 / #357 / #372] 백업 전 main·temp 뷰/트리거 수집, DDL 재작성 가능성, 명시·생략 스키마 TEMP 트리거 실존/모호성 및 뷰 스냅샷 사전 조기 검증
      const plan = this.collectPersistentCatalogPlan();
      for (const idxSql of plan.ownIndexesSql) {
        ensureMainQualifiedCreateSql(idxSql, 'index');
      }
      for (const view of plan.allViews) {
        ensureMainQualifiedCreateSql(view.sql, 'view');
      }
      for (const trg of plan.allTriggers) {
        ensureMainQualifiedCreateSql(trg.sql, 'trigger');
      }
      for (const view of plan.tempViews) {
        ensureTempCreateSql(view.sql, 'view');
      }
      for (const trg of plan.tempTriggers) {
        ensureTempCreateSql(trg.sql, 'trigger');
      }
      this.assertTempTriggersSafeToRecreate(plan.tempTriggers);
      const preMainViewSnapshot = this.inspectViewsBeforeMigration('main', plan.allViews);
      const preTempViewSnapshot = this.inspectViewsBeforeMigration('temp', plan.tempViews);

      const beforeCount = this.queryScalarNumber(`SELECT COUNT(*) AS cnt FROM main."${escActualTable}"`);

      if (this.researchDbPath !== ':memory:') {
        stagedBackup = this.stagePreMigrationBackup();
      }

      // [R4-M2 / R4-m1] 구 테이블 실제 컬럼 철자 보존 + main 스키마 명시 임시 테이블 생성으로 파일/VFS 쓰기 가능성 확정
      const targetColumnsSql = buildTargetResearchGenomesColumnsSql(lockedInspected.actualColumnNames);
      this.db.exec(`CREATE TABLE main.research_genomes_new (${targetColumnsSql})`);

      if (stagedBackup) {
        publishedBackupPath = this.publishStagedBackup(stagedBackup);
        stagedBackup = null;
      }

      // [R3-1 / R4-M2 / R4-m1] rowid 및 원본 컬럼 철자 명시 보존 복사
      const quotedColsSql = lockedInspected.actualColumnNames
        .map((col) => `"${escapeSqliteIdentifier(col)}"`)
        .join(', ');
      this.db.exec(
        `INSERT INTO main.research_genomes_new (rowid, ${quotedColsSql}) SELECT rowid, ${quotedColsSql} FROM main."${escActualTable}" ORDER BY rowid ASC`,
      );

      // [R3-2 / R4-m1] temp·main 트리거·뷰 일괄 임시 해제 후 테이블 교체 및 main/TEMP 스키마 명시 복원
      for (const trg of plan.tempTriggers) {
        this.db.exec(`DROP TRIGGER IF EXISTS temp."${escapeSqliteIdentifier(trg.name)}"`);
      }
      for (const view of plan.tempViews) {
        this.db.exec(`DROP VIEW IF EXISTS temp."${escapeSqliteIdentifier(view.name)}"`);
      }
      for (const trg of plan.allTriggers) {
        this.db.exec(`DROP TRIGGER IF EXISTS main."${escapeSqliteIdentifier(trg.name)}"`);
      }
      for (const view of plan.allViews) {
        this.db.exec(`DROP VIEW IF EXISTS main."${escapeSqliteIdentifier(view.name)}"`);
      }

      const renameTargetSql = formatResearchGenomesIdentifier(lockedInspected.actualTableName);
      this.db.exec(`DROP TABLE main."${escActualTable}"`);
      this.db.exec(`ALTER TABLE main.research_genomes_new RENAME TO ${renameTargetSql}`);

      for (const idxSql of plan.ownIndexesSql) {
        this.db.exec(ensureMainQualifiedCreateSql(idxSql, 'index'));
      }
      const lineageColSql = formatResearchGenomesIdentifier(lockedInspected.actualColumnNames[2]);
      const createdAtColSql = formatResearchGenomesIdentifier(lockedInspected.actualColumnNames[13]);
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS main.idx_research_genomes_lineage ON ${renameTargetSql}(${lineageColSql}, ${createdAtColSql} ASC)`,
      );

      for (const view of plan.allViews) {
        this.db.exec(ensureMainQualifiedCreateSql(view.sql, 'view'));
      }
      for (const trg of plan.allTriggers) {
        this.db.exec(ensureMainQualifiedCreateSql(trg.sql, 'trigger'));
      }
      for (const view of plan.tempViews) {
        this.db.exec(ensureTempCreateSql(view.sql, 'view'));
      }
      for (const trg of plan.tempTriggers) {
        this.db.exec(ensureTempCreateSql(trg.sql, 'trigger'));
      }

      // [R4-M1 / R4-M2 / R4-m1] 복원 직후 main·temp 카탈로그 원본 SQL 일치, 정상 뷰 컬럼명 대소문자 일치, 미등록 확장 에러 동등성 검증
      this.verifyViewsAndTriggersAfterMigration(
        'main',
        plan.allViews,
        plan.allTriggers,
        preMainViewSnapshot,
      );
      this.verifyViewsAndTriggersAfterMigration(
        'temp',
        plan.tempViews,
        plan.tempTriggers,
        preTempViewSnapshot,
      );

      const postFkViolations = this.db.prepare('PRAGMA main.foreign_key_check').all();
      if (postFkViolations.length > 0) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_FK_VIOLATION', `마이그레이션 후 PRAGMA foreign_key_check 위반(${postFkViolations.length}건)이 감지되었습니다.`);
      }

      const afterCount = this.queryScalarNumber(`SELECT COUNT(*) AS cnt FROM main."${escActualTable}"`);
      if (afterCount !== beforeCount) {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_ROW_COUNT_MISMATCH', `마이그레이션 전후 행 수 불일치(before=${beforeCount}, after=${afterCount}).`);
      }

      if (this.inspectResearchGenomesSchema().state !== 'target') {
        throw new ResearchHttpError(500, 'SCHEMA_MIGRATION_TYPE_VERIFY_FAILED', 'research_genomes 목표 스키마 검증에 실패했습니다.');
      }

      this.db.exec('COMMIT');
      this.preMigrationBackupPath = publishedBackupPath;
    } catch (err) {
      let rollbackSucceeded = false;
      if (this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK');
          rollbackSucceeded = true;
        } catch { /* ignore */ }
      } else {
        rollbackSucceeded = true;
      }
      if (rollbackSucceeded && publishedBackupPath) {
        try {
          if (lstatSync(publishedBackupPath, { throwIfNoEntry: false })) unlinkSync(publishedBackupPath);
        } catch { /* ignore */ }
        publishedBackupPath = null;
      }
      throw err;
    } finally {
      if (stagedBackup) {
        try {
          if (lstatSync(stagedBackup.stagingFilePath, { throwIfNoEntry: false })) unlinkSync(stagedBackup.stagingFilePath);
        } catch { /* ignore */ }
        try {
          if (lstatSync(stagedBackup.stagingDir, { throwIfNoEntry: false })) rmdirSync(stagedBackup.stagingDir);
        } catch { /* ignore */ }
      }
      try {
        this.db.exec(`PRAGMA foreign_keys = ${priorForeignKeysOn ? 'ON' : 'OFF'}`);
      } catch { /* ignore */ }
    }
  }

  /**
   * 파일 기반 DB의 `DELETE → WAL` 저널 모드 전환 시 다중 프로세스 동시 기동 경합을 안전하게 흡수한다.
   * - SQLite에서 `PRAGMA main.journal_mode = WAL`은 내부적으로 `SHARED` 읽기 잠금 획득 후 `RESERVED/EXCLUSIVE`
   *   쓰기 잠금 업그레이드를 시도하므로, 타 프로세스가 `BEGIN IMMEDIATE`(`RESERVED` 잠금)를 쥐고 있는 찰나와 겹치면
   *   데드락 회피 규칙에 따라 `busy_timeout = 5000ms` 대기 없이 즉시 `SQLITE_BUSY`(`errcode: 5`)를 반환할 수 있다.
   * - 이를 해결하기 위해 단일 `this.db` 연결을 유지한 채(raw FD 오픈 `0`건 → POSIX `/proc/locks` 보존)
   *   단조 시계(`performance.now()`) 기반 `budgetMs` 예산 내에서 `Atomics.wait` 지터 백오프로 재시도해
   *   시스템 벽시계(NTP 등) 역행 영향을 원천 배제하고, 완료 후 `busy_timeout = 5000`을 복원한다.
   */
  private ensureWalJournalMode(
    budgetMs = DEFAULT_SYNC_BUSY_TIMEOUT_MS,
    monotonicNow: () => number = () => performance.now(),
  ): void {
    if (this.researchDbPath === ':memory:') {
      this.db.exec('PRAGMA main.journal_mode = WAL;');
      return;
    }

    const sab = new Int32Array(new SharedArrayBuffer(4));
    const safeBudgetMs = Number.isFinite(budgetMs)
      ? Math.max(0, Math.floor(budgetMs))
      : DEFAULT_SYNC_BUSY_TIMEOUT_MS;
    const readValidMonotonicSample = (floorMs: number): number => {
      let sample: number;
      try {
        sample = monotonicNow();
      } catch {
        return Number.NaN;
      }
      if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0 || sample < floorMs) {
        return Number.NaN;
      }
      return sample;
    };

    const startMs = readValidMonotonicSample(0);
    let lastSampleMs = startMs;
    let prevWaitSampleMs: number | null = null;
    let accumulatedWaitMs = 0;
    let backoffMs = 5;

    try {
      while (true) {
        if (this.db.isTransaction) {
          throw new ResearchHttpError(
            500,
            'SCHEMA_MIGRATION_ACTIVE_TX',
            '활성 트랜잭션 내부에서는 PRAGMA main.journal_mode = WAL 전환을 수행할 수 없습니다.',
          );
        }

        const nowBefore = Number.isFinite(lastSampleMs)
          ? readValidMonotonicSample(lastSampleMs)
          : Number.NaN;
        lastSampleMs = nowBefore;
        const effectiveElapsedBefore =
          Number.isFinite(startMs) && Number.isFinite(nowBefore)
            ? Math.max(nowBefore - startMs, accumulatedWaitMs)
            : Number.NaN;
        const rawRemainingBefore = Number.isFinite(effectiveElapsedBefore)
          ? safeBudgetMs - effectiveElapsedBefore
          : 0;
        const remainingBeforeAttempt = Math.max(1, Math.ceil(rawRemainingBefore));
        this.db.exec(
          `PRAGMA busy_timeout = ${Math.min(DEFAULT_SYNC_BUSY_TIMEOUT_MS, remainingBeforeAttempt)};`,
        );

        try {
          const modeRow = this.db.prepare('PRAGMA main.journal_mode = WAL').get() as
            | { journal_mode?: unknown }
            | undefined;
          const appliedMode = toSqliteAsciiLower(String(modeRow?.journal_mode ?? ''));
          if (appliedMode !== 'wal') {
            throw new ResearchHttpError(
              500,
              'WAL_JOURNAL_MODE_FAILED',
              `연구 DB WAL 저널 모드 전환에 실패했습니다(journal_mode=${String(modeRow?.journal_mode ?? '')}).`,
            );
          }
          return;
        } catch (err) {
          const nowAfter = Number.isFinite(lastSampleMs)
            ? readValidMonotonicSample(lastSampleMs)
            : Number.NaN;
          lastSampleMs = nowAfter;
          // [#393 n5] 테스트 시계 주입 시 Atomics.wait(>=1ms) 이후에도 증가하지 않는 고정 상수 시계나
          // NaN/음수/역행 시계가 들어오면 무한 대기 루프에 빠지지 않도록 즉시 예산을 만료시켜 Fail-Closed 탈출한다.
          const clockStalledAcrossWait =
            prevWaitSampleMs !== null && (!Number.isFinite(nowAfter) || nowAfter <= prevWaitSampleMs);
          const effectiveElapsedAfter =
            !clockStalledAcrossWait && Number.isFinite(startMs) && Number.isFinite(nowAfter)
              ? Math.max(nowAfter - startMs, accumulatedWaitMs)
              : Number.NaN;
          const remainingAfterErr = Number.isFinite(effectiveElapsedAfter)
            ? safeBudgetMs - effectiveElapsedAfter
            : 0;
          if (!isSqliteBusyError(err) || !Number.isFinite(remainingAfterErr) || remainingAfterErr <= 0) {
            throw err;
          }
          const jitter = Math.floor(Math.random() * 4);
          const waitMs = Math.max(1, Math.min(Math.ceil(remainingAfterErr), backoffMs + jitter));
          prevWaitSampleMs = nowAfter;
          Atomics.wait(sab, 0, 0, waitMs);
          accumulatedWaitMs += waitMs;
          backoffMs = Math.min(50, backoffMs * 2);
        }
      }
    } finally {
      try {
        this.db.exec(`PRAGMA busy_timeout = ${DEFAULT_SYNC_BUSY_TIMEOUT_MS};`);
      } catch {
        // 연결 손상 시 원본 예외 보존
      }
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.migrateResearchGenomesPrimaryKeyIfNeeded();

    this.ensureWalJournalMode(DEFAULT_SYNC_BUSY_TIMEOUT_MS);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
    `);

    // 신규 빈 테이블 생성부터 append-only 트리거·보조 컬럼·인덱스 초기화까지 단일 BEGIN IMMEDIATE 트랜잭션으로 원자화(전 구간 main 스키마 명시)
    this.inTransaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS main.research_runs (
          id TEXT PRIMARY KEY,
          idempotency_key TEXT UNIQUE,
          request_hash TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','running','paused','completed','cancelled','failed')),
          revision INTEGER NOT NULL DEFAULT 1,
          lease_owner TEXT,
          lease_expires_at TEXT,
          fencing_token INTEGER NOT NULL DEFAULT 0,
          dataset_id TEXT NOT NULL,
          dataset_kind TEXT NOT NULL,
          dataset_family TEXT NOT NULL DEFAULT 'synthetic' CHECK(dataset_family IN ('synthetic','observed_daily','ai_alpha_warehouse')),
          dataset_sha TEXT,
          seed TEXT NOT NULL,
          mode TEXT NOT NULL CHECK(mode IN ('evolution','guardrail_induction','ablation')),
          budget_preset TEXT NOT NULL CHECK(budget_preset IN ('quick','standard','deep')),
          parent_genome_id TEXT,
          config_json TEXT NOT NULL,
          progress_json TEXT NOT NULL,
          checkpoint_json TEXT,
          summary_json TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS main.idx_research_runs_state ON research_runs(state, created_at DESC);

        CREATE TABLE IF NOT EXISTS main.research_run_events (
          run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE(run_id, seq)
        );

        CREATE INDEX IF NOT EXISTS main.idx_research_run_events_lookup ON research_run_events(run_id, seq ASC);

        CREATE TABLE IF NOT EXISTS main.research_trials (
          trial_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES research_runs(id) ON DELETE CASCADE,
          trial_key TEXT,
          dataset_family TEXT NOT NULL DEFAULT 'synthetic' CHECK(dataset_family IN ('synthetic','observed_daily','ai_alpha_warehouse')),
          lineage_id TEXT NOT NULL,
          genome_id TEXT NOT NULL,
          parent_genome_id TEXT,
          family TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          status TEXT NOT NULL CHECK(status IN ('registered','scored','failed','cancelled')),
          train_score REAL,
          holdout_score REAL,
          metric_vector_json TEXT,
          hard_gates_passed INTEGER,
          gate_failures_json TEXT,
          genome_json TEXT,
          trial_evidence_json TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS main.idx_research_trials_run ON research_trials(run_id, created_at ASC);

        CREATE TABLE IF NOT EXISTS main.research_genomes (${RESEARCH_GENOMES_TARGET_COLUMNS_SQL});

        CREATE INDEX IF NOT EXISTS main.idx_research_genomes_lineage ON research_genomes(lineage_id, created_at ASC);

        CREATE TABLE IF NOT EXISTS main.research_arena_sessions (
          id TEXT PRIMARY KEY,
          dataset_id TEXT NOT NULL,
          dataset_kind TEXT NOT NULL,
          dataset_sha TEXT NOT NULL,
          speed_mode TEXT NOT NULL CHECK(speed_mode IN ('realtime','accelerated','batch')),
          state TEXT NOT NULL CHECK(state IN ('ready','running','paused','completed','halted','cancelled')),
          revision INTEGER NOT NULL DEFAULT 1,
          tape_cursor INTEGER NOT NULL DEFAULT 0,
          total_bars INTEGER NOT NULL,
          halted_at_seq INTEGER,
          final_ledger_hash TEXT,
          genome_ids_json TEXT NOT NULL,
          standings_json TEXT NOT NULL,
          telemetry_json TEXT NOT NULL,
          events_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS main.research_candidates (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES research_runs(id),
          genome_id TEXT NOT NULL REFERENCES research_genomes(genome_id),
          artifact_hash TEXT NOT NULL,
          eligible INTEGER NOT NULL CHECK(eligible IN (0, 1)),
          recommended_stage TEXT NOT NULL CHECK(recommended_stage IN ('research','arena','candidate','paper_probation')),
          primary_reason TEXT,
          reasons_json TEXT NOT NULL,
          compatible_contract_dto_json TEXT,
          evidence_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS main.idx_research_candidates_run ON research_candidates(run_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS main.corporate_action_ledger_versions (
          version INTEGER PRIMARY KEY AUTOINCREMENT,
          events_sha256 TEXT NOT NULL CHECK (
            length(events_sha256) = 64 AND
            events_sha256 GLOB '[0-9a-f]*' AND
            NOT (events_sha256 GLOB '*[^0-9a-f]*')
          ),
          rule_version TEXT NOT NULL CHECK (length(rule_version) >= 1 AND length(rule_version) <= 64),
          coverage_json TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('draft','verified','rejected')),
          cross_check_report_json TEXT,
          verified_at TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS main.corporate_action_events (
          event_id TEXT PRIMARY KEY,
          code TEXT NOT NULL CHECK (code GLOB '[0-9][0-9][0-9][0-9][0-9][0-9]'),
          event_type TEXT NOT NULL CHECK (
            event_type IN (
              'split',
              'reverse_split',
              'bonus_issue',
              'rights_issue',
              'stock_dividend',
              'capital_reduction',
              'merger',
              'spinoff',
              'cash_dividend'
            )
          ),
          announce_date TEXT NOT NULL CHECK (
            announce_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND
            date(announce_date) IS NOT NULL AND
            date(announce_date) = announce_date
          ),
          ex_date TEXT NOT NULL CHECK (
            ex_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND
            date(ex_date) IS NOT NULL AND
            date(ex_date) = ex_date AND
            announce_date <= ex_date
          ),
          ratio_num INTEGER NOT NULL CHECK (typeof(ratio_num) = 'integer' AND ratio_num > 0),
          ratio_den INTEGER NOT NULL CHECK (typeof(ratio_den) = 'integer' AND ratio_den > 0),
          ex_base_price REAL CHECK (ex_base_price IS NULL OR ex_base_price > 0),
          prev_close_ref REAL CHECK (prev_close_ref IS NULL OR prev_close_ref > 0),
          cash_amount REAL CHECK (cash_amount IS NULL OR cash_amount >= 0),
          source_kind TEXT NOT NULL CHECK (source_kind IN ('dart','kind','ksd','manual')),
          source_url TEXT NOT NULL CHECK (source_url GLOB 'https://*'),
          source_doc_sha256 TEXT NOT NULL CHECK (
            length(source_doc_sha256) = 64 AND
            source_doc_sha256 GLOB '[0-9a-f]*' AND
            NOT (source_doc_sha256 GLOB '*[^0-9a-f]*')
          ),
          rule_version TEXT NOT NULL CHECK (length(rule_version) >= 1 AND length(rule_version) <= 64),
          supersedes_event_id TEXT CHECK (
            supersedes_event_id IS NULL OR supersedes_event_id <> event_id
          ),
          ledger_version INTEGER NOT NULL REFERENCES corporate_action_ledger_versions(version),
          recorded_at TEXT NOT NULL,
          UNIQUE(code, ex_date, event_type, source_doc_sha256)
        );

        CREATE INDEX IF NOT EXISTS main.idx_corporate_action_events_code_ex
        ON corporate_action_events(code, ex_date, event_id);

        CREATE UNIQUE INDEX IF NOT EXISTS main.idx_corporate_action_events_supersedes_unique
        ON corporate_action_events(supersedes_event_id)
        WHERE supersedes_event_id IS NOT NULL;
      `);

      ensureCorporateActionAppendOnlyTriggers(this.db);

      const ensureColumn = (table: string, column: string, definition: string) => {
        const cols = this.db.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{ name: unknown }>;
        if (!cols.some((c) => toSqliteAsciiLower(String(c.name ?? '')) === toSqliteAsciiLower(column))) {
          this.db.exec(`ALTER TABLE main.${table} ADD COLUMN ${column} ${definition}`);
        }
      };
      ensureColumn('research_runs', 'checkpoint_json', 'TEXT');
      ensureColumn('research_runs', 'dataset_family', 'TEXT');
      ensureColumn('research_trials', 'trial_key', 'TEXT');
      ensureColumn('research_trials', 'dataset_family', 'TEXT');
      ensureColumn('research_trials', 'genome_json', 'TEXT');
      ensureColumn('research_trials', 'trial_evidence_json', 'TEXT');

      // 기존 레코드의 dataset_family 멱등 백필(synthetic vs observed_daily vs ai_alpha_warehouse)
      this.db.exec(`
        UPDATE main.research_runs
        SET dataset_family = CASE
          WHEN lower(COALESCE(dataset_id, '')) LIKE 'ai-alpha-warehouse%'
            OR lower(COALESCE(dataset_id, '')) LIKE 'ai_alpha_warehouse%'
            OR lower(COALESCE(dataset_id, '')) = 'alpha-warehouse'
            THEN 'ai_alpha_warehouse'
          WHEN lower(COALESCE(dataset_kind, '')) IN ('observed_daily_adjusted', 'observed_daily_raw')
            OR lower(COALESCE(dataset_id, '')) LIKE 'observed-daily%'
            OR lower(COALESCE(dataset_id, '')) LIKE 'observed_daily%'
            THEN 'observed_daily'
          ELSE 'synthetic'
        END
        WHERE dataset_family IS NULL
           OR dataset_family NOT IN ('synthetic', 'observed_daily', 'ai_alpha_warehouse');

        UPDATE main.research_trials
        SET dataset_family = COALESCE(
          (
            SELECT r.dataset_family
            FROM main.research_runs r
            WHERE r.id = main.research_trials.run_id
          ),
          CASE
            WHEN json_valid(trial_evidence_json)
             AND lower(COALESCE(json_extract(trial_evidence_json, '$.datasetFamily'), '')) IN ('synthetic', 'observed_daily', 'ai_alpha_warehouse')
              THEN lower(json_extract(trial_evidence_json, '$.datasetFamily'))
            WHEN json_valid(trial_evidence_json)
             AND lower(COALESCE(json_extract(trial_evidence_json, '$.datasetKind'), '')) IN ('observed_daily_adjusted', 'observed_daily_raw')
              THEN 'observed_daily'
            ELSE 'synthetic'
          END
        )
        WHERE dataset_family IS NULL
           OR dataset_family NOT IN ('synthetic', 'observed_daily', 'ai_alpha_warehouse');

        CREATE UNIQUE INDEX IF NOT EXISTS main.idx_research_trials_run_trial_key
        ON research_trials(run_id, trial_key)
        WHERE trial_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS main.idx_research_trials_dataset_family
        ON research_trials(dataset_family);
      `);
    });
  }

  /**
   * `rsi/seeds/*.json` 공개 합성 시드 7종을 `research_genomes`에 `INSERT OR IGNORE`로 멱등 등록한다.
   * 시드 파일 읽기 또는 `JSON.parse`/스키마 검증 실패 시 비보안 `RESEARCH_SERVICE_UNAVAILABLE`(503) 예외를 던진다.
   */
  private loadFrozenSeedsIdempotent(seedsDir: string): void {
    if (!existsSync(seedsDir)) return;
    let files: string[];
    try {
      files = readdirSync(seedsDir)
        .filter((f) => f.endsWith('.json'))
        .sort(compareAsciiLex);
    } catch (err) {
      throw new ResearchHttpError(
        503,
        'RESEARCH_SERVICE_UNAVAILABLE',
        `연구 시드 디렉터리를 읽지 못했습니다: ${err instanceof Error ? err.message : String(err)}`,
        { causeCode: 'SEED_DIR_READ_ERROR' },
      );
    }

    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO main.research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, latest_metrics_json, ablation_json, guardrail_evidence_json,
        wfo_json, cpcv_json, stress_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'research', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
    `);

    this.inTransaction(() => {
      for (const fileName of files) {
        const fullPath = path.join(seedsDir, fileName);
        const lst = lstatSync(fullPath, { throwIfNoEntry: false });
        if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;

        let raw: unknown;
        try {
          raw = JSON.parse(readFileSync(fullPath, 'utf8')) as unknown;
        } catch (err) {
          throw new ResearchHttpError(
            503,
            'RESEARCH_SERVICE_UNAVAILABLE',
            `연구 시드 JSON 파싱에 실패했습니다(${fileName}): ${err instanceof Error ? err.message : String(err)}`,
            { causeCode: 'SEED_JSON_PARSE_ERROR', fileName },
          );
        }

        const validated = validateStrategyGenome(raw);
        if (!validated.ok) {
          throw new ResearchHttpError(
            503,
            'RESEARCH_SERVICE_UNAVAILABLE',
            `연구 시드 게놈 검증에 실패했습니다(${fileName}): ${validated.errors.join('; ')}`,
            { causeCode: 'SEED_VALIDATION_ERROR', fileName },
          );
        }

        const genome = validated.genome;
        const lineageId = `lin-seed-${genome.id.slice(0, 12)}`;
        stmt.run(
          genome.id,
          genome.parentId,
          lineageId,
          genome.family,
          genome.risk.unconstrained ? 1 : 0,
          JSON.stringify(genome),
          now,
          now,
        );
      }
    });
  }

  /**
   * 미만료(`lease_expires_at > now`) lease 및 유예 기간(`QUEUED_ORPHAN_GRACE_MS`) 이내 신규 `queued` run은 보존하고,
   * 만료된 `running` run(`lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now`)과
   * 만료/유예 경과 고아 `queued` run(`updated_at < now - queuedOrphanGraceMs`)만
   * 자동 재개 없이 `failed`(`INTERRUPTED_REQUIRES_VERIFY`)로 즉시 회수한다.
   */
  reclaimExpiredAndOrphanRuns(nowOverrideMs?: number): number {
    if (this.closed) return 0;
    const nowMs = nowOverrideMs ?? this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const queuedCutoffMs = nowMs - this.queuedOrphanGraceMs;

    return this.inTransaction(() => {
      const activeRows = this.db
        .prepare(
          `SELECT id, state, revision, lease_owner, lease_expires_at, updated_at
           FROM main.research_runs
           WHERE state IN ('running', 'queued')`,
        )
        .all() as Array<{
        id: unknown;
        state: unknown;
        revision: unknown;
        lease_owner: unknown;
        lease_expires_at: unknown;
        updated_at: unknown;
      }>;

      let recovered = 0;
      for (const row of activeRows) {
        const runId = String(row.id);
        const state = String(row.state);
        const revision = Number(row.revision);
        const leaseOwner = row.lease_owner === null ? null : String(row.lease_owner);
        const leaseExpiresAt = row.lease_expires_at === null ? null : String(row.lease_expires_at);
        const updatedAt = String(row.updated_at ?? '');

        let shouldReclaim = false;
        if (state === 'running') {
          if (leaseOwner === null || leaseExpiresAt === null) {
            shouldReclaim = true;
          } else {
            const expMs = Date.parse(leaseExpiresAt);
            if (!Number.isFinite(expMs) || expMs <= nowMs) {
              shouldReclaim = true;
            }
          }
        } else if (state === 'queued') {
          if (leaseExpiresAt !== null) {
            const expMs = Date.parse(leaseExpiresAt);
            if (!Number.isFinite(expMs) || expMs <= nowMs) {
              shouldReclaim = true;
            }
          } else {
            const updatedMs = Date.parse(updatedAt);
            if (!Number.isFinite(updatedMs) || updatedMs < queuedCutoffMs) {
              shouldReclaim = true;
            }
          }
        }

        if (!shouldReclaim) {
          continue;
        }

        const updateRes = this.db
          .prepare(
            `UPDATE main.research_runs
             SET state = 'failed',
                 error_code = 'INTERRUPTED_REQUIRES_VERIFY',
                 lease_owner = NULL,
                 lease_expires_at = NULL,
                 fencing_token = fencing_token + 1,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ?
               AND state = ?
               AND revision = ?`,
          )
          .run(nowIso, runId, state, revision);

        if (Number(updateRes.changes ?? 0) === 0) {
          continue;
        }

        this.db
          .prepare(
            `UPDATE main.research_trials
             SET status = 'failed', gate_failures_json = ?
             WHERE run_id = ? AND status = 'registered'`,
          )
          .run(JSON.stringify(['INTERRUPTED_REQUIRES_VERIFY']), runId);

        this.appendEventInternal(
          runId,
          'RUN_INTERRUPTED_RECOVERY',
          {
            errorCode: 'INTERRUPTED_REQUIRES_VERIFY',
            message:
              '이전 실행 프로세스 중단, 고아 대기열 유예 경과 또는 lease 만료가 감지되어 자동 재개 없이 검증 필요 상태로 전환했습니다.',
          },
          nowIso,
        );
        recovered += 1;
      }
      return recovered;
    });
  }

  /**
   * 부팅 시 만료된 `running` run과 유예 경과 고아 `queued` run만 회수한다.
   */
  recoverInterruptedRunsOnBoot(): number {
    return this.reclaimExpiredAndOrphanRuns();
  }

  private inTransaction<T>(fn: () => T): T {
    if (this.inTx) {
      return fn();
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 롤백 실패 무시
      }
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  private appendEventInternal(
    runId: string,
    eventType: string,
    payload: Record<string, unknown>,
    now = new Date(this.nowFn()).toISOString(),
  ): ResearchRunEventRecord {
    const seqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM main.research_run_events WHERE run_id = ?')
      .get(runId) as { max_seq: unknown } | undefined;
    const nextSeq = Number(seqRow?.max_seq ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO main.research_run_events (run_id, seq, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId, nextSeq, eventType, JSON.stringify(payload), now);
    return {
      runId,
      seq: nextSeq,
      eventType,
      payload,
      createdAt: now,
    };
  }

  appendRunEvent(runId: string, eventType: string, payload: Record<string, unknown>): ResearchRunEventRecord {
    return this.inTransaction(() => this.appendEventInternal(runId, eventType, payload));
  }

  private mapRunRow(row: Record<string, unknown>): ResearchRunRecord {
    return {
      id: String(row.id),
      idempotencyKey: row.idempotency_key === null ? null : String(row.idempotency_key),
      requestHash: String(row.request_hash),
      state: String(row.state) as ResearchRunState,
      revision: Number(row.revision),
      leaseOwner: row.lease_owner === null ? null : String(row.lease_owner),
      leaseExpiresAt: row.lease_expires_at === null ? null : String(row.lease_expires_at),
      fencingToken: Number(row.fencing_token),
      datasetId: String(row.dataset_id) as ResearchDatasetId,
      datasetKind: String(row.dataset_kind) as DatasetKind,
      datasetFamily: resolveDatasetFamily({
        datasetFamily: typeof row.dataset_family === 'string' ? row.dataset_family : null,
        datasetId: String(row.dataset_id),
        datasetKind: String(row.dataset_kind),
      }),
      datasetSha: row.dataset_sha === null ? null : String(row.dataset_sha),
      seed: String(row.seed),
      mode: String(row.mode) as ResearchRunMode,
      budgetPreset: String(row.budget_preset) as ResearchBudgetPreset,
      parentGenomeId: row.parent_genome_id === null ? null : String(row.parent_genome_id),
      config: JSON.parse(String(row.config_json)) as Record<string, unknown>,
      progress: JSON.parse(String(row.progress_json)) as ResearchRunProgress,
      checkpoint: parseJsonOrNull<ResearchRunCheckpoint>(row.checkpoint_json),
      summary: parseJsonOrNull<ResearchRunSummary>(row.summary_json),
      errorCode: row.error_code === null ? null : String(row.error_code),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapGenomeRow(row: Record<string, unknown>): ResearchGenomeRecord {
    const parentRaw = pickGenomeRowField(row, 'parent_genome_id');
    return {
      genomeId: String(pickGenomeRowField(row, 'genome_id')),
      parentGenomeId: parentRaw === null || parentRaw === undefined ? null : String(parentRaw),
      lineageId: String(pickGenomeRowField(row, 'lineage_id')),
      stage: String(pickGenomeRowField(row, 'stage')) as PromotionStage,
      family: String(pickGenomeRowField(row, 'family')) as StrategyFamily,
      unconstrained: Number(pickGenomeRowField(row, 'unconstrained')) === 1,
      genome: JSON.parse(String(pickGenomeRowField(row, 'genome_json'))) as StrategyGenomeV1,
      latestMetrics: parseJsonOrNull<EvaluationResult>(pickGenomeRowField(row, 'latest_metrics_json')),
      ablation: parseStoredAblationRecord(pickGenomeRowField(row, 'ablation_json')),
      guardrailEvidence: parseStoredGuardrailEvidenceOrNull(
        pickGenomeRowField(row, 'guardrail_evidence_json'),
      ),
      wfo: parseJsonOrNull<WalkForwardReport>(pickGenomeRowField(row, 'wfo_json')),
      cpcv: parseJsonOrNull<CpcvDiagnosticReport>(pickGenomeRowField(row, 'cpcv_json')),
      stress: parseJsonOrNull<StressMatrixSummary>(pickGenomeRowField(row, 'stress_json')),
      createdAt: String(pickGenomeRowField(row, 'created_at')),
      updatedAt: String(pickGenomeRowField(row, 'updated_at')),
    };
  }

  private mapTrialRow(row: Record<string, unknown>): ResearchTrialRecord {
    const trialEvidence = parseJsonOrNull<ResearchTrialEvidenceSnapshot>(row.trial_evidence_json);
    const rawTrialFamily =
      typeof row.dataset_family === 'string' && row.dataset_family.trim().length > 0
        ? row.dataset_family
        : (trialEvidence?.datasetFamily ?? null);
    let datasetFamily: DatasetFamily;
    if (rawTrialFamily !== null || trialEvidence?.datasetKind) {
      datasetFamily = resolveDatasetFamily({
        datasetFamily: rawTrialFamily,
        datasetKind: trialEvidence?.datasetKind ?? null,
      });
    } else {
      const parentRun = this.db
        .prepare('SELECT dataset_id, dataset_kind, dataset_family FROM main.research_runs WHERE id = ?')
        .get(String(row.run_id)) as
        | { dataset_id?: unknown; dataset_kind?: unknown; dataset_family?: unknown }
        | undefined;
      datasetFamily = parentRun
        ? resolveDatasetFamily({
            datasetFamily:
              typeof parentRun.dataset_family === 'string' ? parentRun.dataset_family : null,
            datasetId: typeof parentRun.dataset_id === 'string' ? parentRun.dataset_id : null,
            datasetKind: typeof parentRun.dataset_kind === 'string' ? parentRun.dataset_kind : null,
          })
        : 'synthetic';
    }
    return {
      trialId: String(row.trial_id),
      runId: String(row.run_id),
      trialKey:
        row.trial_key === null || row.trial_key === undefined ? null : String(row.trial_key),
      datasetFamily,
      lineageId: String(row.lineage_id),
      genomeId: String(row.genome_id),
      parentGenomeId: row.parent_genome_id === null ? null : String(row.parent_genome_id),
      family: String(row.family) as StrategyFamily,
      unconstrained: Number(row.unconstrained) === 1,
      status: String(row.status) as ResearchTrialStatus,
      trainScore: row.train_score === null ? null : Number(row.train_score),
      holdoutScore: row.holdout_score === null ? null : Number(row.holdout_score),
      metricVector: parseJsonOrNull<MetricVector6>(row.metric_vector_json),
      hardGatesPassed:
        row.hard_gates_passed === null ? null : Number(row.hard_gates_passed) === 1,
      gateFailures: parseJsonOrNull<string[]>(row.gate_failures_json) ?? [],
      genome: parseJsonOrNull<StrategyGenomeV1>(row.genome_json),
      trialEvidence,
      createdAt: String(row.created_at),
    };
  }

  private mapArenaRow(row: Record<string, unknown>): ResearchArenaSessionRecord {
    return {
      id: String(row.id),
      datasetId: String(row.dataset_id) as ResearchDatasetId,
      datasetKind: String(row.dataset_kind) as DatasetKind,
      datasetSha: String(row.dataset_sha),
      speedMode: String(row.speed_mode) as ArenaSpeedMode,
      state: String(row.state) as ArenaSessionState,
      revision: Number(row.revision),
      tapeCursor: Number(row.tape_cursor),
      totalBars: Number(row.total_bars),
      haltedAtSeq: row.halted_at_seq === null ? null : Number(row.halted_at_seq),
      finalLedgerHash: row.final_ledger_hash === null ? null : String(row.final_ledger_hash),
      genomeIds: JSON.parse(String(row.genome_ids_json)) as string[],
      standings: JSON.parse(String(row.standings_json)) as ArenaStandingEntry[],
      telemetry: JSON.parse(String(row.telemetry_json)) as Record<string, unknown>,
      events: JSON.parse(String(row.events_json)) as ArenaEventEntry[],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private mapCandidateRow(row: Record<string, unknown>): ResearchCandidateRecord {
    const eligible = Number(row.eligible) === 1;
    const recommendedStage = String(row.recommended_stage) as PromotionStage;
    const evidence = JSON.parse(String(row.evidence_json)) as Record<string, unknown>;
    const backtestDataIntegrity =
      evidence.backtestDataIntegrity && typeof evidence.backtestDataIntegrity === 'object'
        ? (evidence.backtestDataIntegrity as BacktestDataIntegrityVerification)
        : undefined;
    const forwardExecutionVerification =
      evidence.forwardExecutionVerification &&
      typeof evidence.forwardExecutionVerification === 'object'
        ? (evidence.forwardExecutionVerification as ForwardExecutionVerification)
        : undefined;
    const armingEligible =
      typeof evidence.armingEligible === 'boolean'
        ? evidence.armingEligible
        : eligible && recommendedStage === 'paper_probation';
    const stage2RequiredForArming =
      typeof evidence.stage2RequiredForArming === 'boolean'
        ? evidence.stage2RequiredForArming
        : eligible && !armingEligible;

    return {
      id: String(row.id),
      runId: String(row.run_id),
      genomeId: String(row.genome_id),
      artifactHash: String(row.artifact_hash),
      eligible,
      recommendedStage,
      armingEligible,
      stage2RequiredForArming,
      ...(backtestDataIntegrity !== undefined ? { backtestDataIntegrity } : {}),
      ...(forwardExecutionVerification !== undefined ? { forwardExecutionVerification } : {}),
      primaryReason:
        row.primary_reason === null ? null : (String(row.primary_reason) as PromotionRejectionCode),
      reasons: JSON.parse(String(row.reasons_json)) as PromotionRejectionCode[],
      compatibleContractDto: parseJsonOrNull<CompatibleContractDto>(
        row.compatible_contract_dto_json,
      ),
      evidence,
      createdAt: String(row.created_at),
    };
  }

  /**
   * 실패·취소·등록 상태를 모두 포함한 누적 시행 횟수(`N_cumulative`)를 반환한다.
   * - `datasetFamily`를 지정하면 해당 데이터셋 패밀리 풀 내부 시행만 집계한다(합성↔관측 오염 차단).
   * - 이관 DB에서 `dataset_family`가 NULL인 레거시 삽입 행은 `research_runs` 조인으로 정확히 귀속시키고,
   *   끝내 분류 불가한 고아 NULL 행은 Fail-Closed 보수 집계(`IS NULL` 포함)하여 과소 보정을 차단한다.
   * - `datasetFamily`를 생략하면 전체 시행 합계를 반환한다(개요 통계·하위 호환용).
   */
  countCumulativeTrials(datasetFamily?: DatasetFamily): number {
    if (datasetFamily !== undefined) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM main.research_trials t
           LEFT JOIN main.research_runs r ON r.id = t.run_id
           WHERE (${RESOLVED_TRIAL_DATASET_FAMILY_SQL}) = ?
              OR (${RESOLVED_TRIAL_DATASET_FAMILY_SQL}) IS NULL`,
        )
        .get(datasetFamily) as { cnt: unknown };
      return Number(row.cnt ?? 0);
    }
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM main.research_trials')
      .get() as { cnt: unknown };
    return Number(row.cnt ?? 0);
  }

  /**
   * `dataset_family`별 독립 누적 시행 횟수 맵을 반환한다.
   * - `countCumulativeTrials(family)`와 동일한 `RESOLVED_TRIAL_DATASET_FAMILY_SQL` 규칙을 공유하여
   *   이관 DB의 NULL 행 처리까지 100% 일관된 값을 반환한다.
   */
  countCumulativeTrialsByFamily(): Record<DatasetFamily, number> {
    const counts: Record<DatasetFamily, number> = {
      synthetic: 0,
      observed_daily: 0,
      ai_alpha_warehouse: 0,
    };
    const rows = this.db
      .prepare(
        `SELECT (${RESOLVED_TRIAL_DATASET_FAMILY_SQL}) AS resolved_family, COUNT(*) AS cnt
         FROM main.research_trials t
         LEFT JOIN main.research_runs r ON r.id = t.run_id
         GROUP BY resolved_family`,
      )
      .all() as Array<{ resolved_family: unknown; cnt: unknown }>;
    for (const r of rows) {
      const cnt = Number(r.cnt ?? 0);
      if (
        r.resolved_family === 'synthetic' ||
        r.resolved_family === 'observed_daily' ||
        r.resolved_family === 'ai_alpha_warehouse'
      ) {
        counts[r.resolved_family] += cnt;
      } else {
        // 분류 불가 고아 NULL 행은 countCumulativeTrials(family)와 동일하게 전 풀에 보수 가산(Fail-Closed)
        counts.synthetic += cnt;
        counts.observed_daily += cnt;
        counts.ai_alpha_warehouse += cnt;
      }
    }
    return counts;
  }

  /**
   * 현재 라운드(`run_id != currentRunId`)를 제외한 동일 `dataset_family` 내 타 라운드 누적 시행 횟수를 반환한다.
   * 구형 체크포인트 재개 폴백 시 현재 라운드의 기등록 시행을 중복 합산하지 않고 타 패밀리 시행도 혼입하지 않는다.
   */
  countPriorTrialsExcludingRun(runId: string, datasetFamily?: DatasetFamily): number {
    const resolvedFamily =
      datasetFamily ??
      (() => {
        const runRow = this.db
          .prepare('SELECT dataset_id, dataset_kind, dataset_family FROM main.research_runs WHERE id = ?')
          .get(runId) as
          | { dataset_id?: unknown; dataset_kind?: unknown; dataset_family?: unknown }
          | undefined;
        if (!runRow) return null;
        return resolveDatasetFamily({
          datasetFamily: typeof runRow.dataset_family === 'string' ? runRow.dataset_family : null,
          datasetId: typeof runRow.dataset_id === 'string' ? runRow.dataset_id : null,
          datasetKind: typeof runRow.dataset_kind === 'string' ? runRow.dataset_kind : null,
        });
      })();

    if (resolvedFamily !== null) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM main.research_trials t
           LEFT JOIN main.research_runs r ON r.id = t.run_id
           WHERE t.run_id != ?
             AND ((${RESOLVED_TRIAL_DATASET_FAMILY_SQL}) = ?
               OR (${RESOLVED_TRIAL_DATASET_FAMILY_SQL}) IS NULL)`,
        )
        .get(runId, resolvedFamily) as { cnt: unknown };
      return Number(row.cnt ?? 0);
    }
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM main.research_trials WHERE run_id != ?')
      .get(runId) as { cnt: unknown };
    return Number(row.cnt ?? 0);
  }

  countActiveRuns(): number {
    this.reclaimExpiredAndOrphanRuns();
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM main.research_runs WHERE state IN ('queued','running')")
      .get() as { cnt: unknown };
    return Number(row.cnt ?? 0);
  }

  /**
   * 신규 연구 라운드를 생성하거나 멱등 재응답한다.
   * - `idempotencyKey` 동일 + `requestHash` 동일 → `{ run, replayed: true }`
   *   (단, `state === 'failed'` · `errorCode === 'SPAWN_FAILED'` · `checkpoint === null` ·
   *    `completedIterations === 0` · 등록된 `research_trials === 0건`인 순수 워커 스폰 실패행에 한해
   *    DSR 시행 예산 오염이 0건이므로 감사 기록을 남긴 채 `idempotency_key`를 해제하고 신규 라운드로 안전 재시도한다.)
   * - `idempotencyKey` 동일 + `requestHash` 상이 → `409 IDEMPOTENCY_HASH_MISMATCH`
   * - 활성(`queued`/`running`) 상한 초과 → `429 CONCURRENCY_LIMIT_EXCEEDED`
   */
  createOrReplayRun(req: CreateRunRequest): { run: ResearchRunRecord; replayed: boolean } {
    return this.inTransaction(() => {
      let retryableSpawnFailedRun: ResearchRunRecord | null = null;

      if (req.idempotencyKey !== null) {
        const existingRow = this.db
          .prepare('SELECT * FROM main.research_runs WHERE idempotency_key = ?')
          .get(req.idempotencyKey) as Record<string, unknown> | undefined;
        if (existingRow) {
          const existing = this.mapRunRow(existingRow);
          if (existing.requestHash !== req.requestHash) {
            throw new ResearchHttpError(
              409,
              'IDEMPOTENCY_HASH_MISMATCH',
              '동일한 idempotencyKey에 서로 다른 요청 본문이 전달되었습니다.',
            );
          }

          let canRecoverSpawnFailed = false;
          if (
            existing.state === 'failed' &&
            existing.errorCode === 'SPAWN_FAILED' &&
            existing.checkpoint === null &&
            existing.summary === null &&
            existing.progress.completedIterations === 0
          ) {
            const trialRow = this.db
              .prepare('SELECT COUNT(*) AS cnt FROM main.research_trials WHERE run_id = ?')
              .get(existing.id) as { cnt: unknown };
            if (Number(trialRow.cnt ?? 0) === 0) {
              canRecoverSpawnFailed = true;
            }
          }

          if (!canRecoverSpawnFailed) {
            return { run: existing, replayed: true };
          }
          retryableSpawnFailedRun = existing;
        }
      }

      const activeCount = this.countActiveRuns();
      if (activeCount >= this.maxConcurrentRuns) {
        throw new ResearchHttpError(
          429,
          'CONCURRENCY_LIMIT_EXCEEDED',
          `동시 실행 상한(${this.maxConcurrentRuns}건)을 초과했습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      const id = `run-${randomUUID()}`;

      if (retryableSpawnFailedRun !== null && req.idempotencyKey !== null) {
        this.db
          .prepare(
            `UPDATE main.research_runs
             SET idempotency_key = NULL,
                 revision = revision + 1,
                 updated_at = ?
             WHERE id = ? AND state = 'failed' AND error_code = 'SPAWN_FAILED'`,
          )
          .run(now, retryableSpawnFailedRun.id);

        this.appendEventInternal(
          retryableSpawnFailedRun.id,
          'RUN_IDEMPOTENCY_RELEASED',
          {
            releasedIdempotencyKey: req.idempotencyKey,
            supersededByRunId: id,
            reason: 'SPAWN_FAILED_ZERO_TRIALS_RETRY',
          },
          now,
        );
      }
      const totalIterations = BUDGET_PRESET_ITERATIONS[req.budgetPreset];
      const initialProgress: ResearchRunProgress = {
        completedIterations: 0,
        totalIterations,
        currentGenomeId: req.parentGenomeId,
        championGenomeId: req.parentGenomeId,
        championScore: null,
        championDeterministicHash: null,
        lastTrialId: null,
      };
      const configWithLineage = {
        ...req.config,
        lineageId: req.lineageId,
      };

      let resolvedDatasetFamily: DatasetFamily;
      try {
        resolvedDatasetFamily = resolveDatasetFamily({
          datasetFamily: req.datasetFamily ?? null,
          datasetId: req.datasetId,
          datasetKind: req.datasetKind,
        });
      } catch (err) {
        throw new ResearchHttpError(
          400,
          'DATASET_FAMILY_MISMATCH',
          err instanceof Error ? err.message : '유효하지 않은 datasetFamily 조합입니다.',
        );
      }

      this.db
        .prepare(
          `INSERT INTO main.research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_family, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'queued', 1, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          req.idempotencyKey,
          req.requestHash,
          req.datasetId,
          req.datasetKind,
          resolvedDatasetFamily,
          req.datasetSha,
          req.seed,
          req.mode,
          req.budgetPreset,
          req.parentGenomeId,
          JSON.stringify(configWithLineage),
          JSON.stringify(initialProgress),
          now,
          now,
        );

      this.appendEventInternal(
        id,
        'RUN_QUEUED',
        {
          datasetId: req.datasetId,
          seed: req.seed,
          mode: req.mode,
          budgetPreset: req.budgetPreset,
          parentGenomeId: req.parentGenomeId,
          lineageId: req.lineageId,
          totalIterations,
        },
        now,
      );

      const created = this.getRun(id)!;
      return { run: created, replayed: false };
    });
  }

  /**
   * `queued` 상태의 run에 lease 및 fencingToken을 부여하고 `running`으로 전이한다.
   */
  acquireRunLease(runId: string, leaseMs = 60_000): ResearchRunRecord | null {
    return this.inTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM main.research_runs WHERE id = ?')
        .get(runId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const run = this.mapRunRow(row);
      if (run.state !== 'queued') return null;

      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + leaseMs).toISOString();
      const nextFencing = run.fencingToken + 1;

      this.db
        .prepare(
          `UPDATE main.research_runs
           SET state = 'running',
               lease_owner = ?,
               lease_expires_at = ?,
               fencing_token = ?,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND state = 'queued'`,
        )
        .run(this.instanceId, expiresIso, nextFencing, nowIso, runId);

      this.appendEventInternal(
        runId,
        'RUN_STARTED',
        { fencingToken: nextFencing, leaseExpiresAt: expiresIso },
        nowIso,
      );
      return this.getRun(runId);
    });
  }

  /**
   * 활성 실행 중인 run의 `lease_owner`와 `fencing_token` 소유권을 검증한 뒤 `lease_expires_at`을 연장한다.
   */
  renewRunLease(params: {
    runId: string;
    fencingToken: number;
    leaseOwner?: string;
    leaseMs?: number;
  }): boolean {
    if (this.closed) return false;
    return this.inTransaction(() => {
      const owner = params.leaseOwner ?? this.instanceId;
      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + (params.leaseMs ?? 60_000)).toISOString();
      const res = this.db
        .prepare(
          `UPDATE main.research_runs
           SET lease_expires_at = ?,
               updated_at = ?
           WHERE id = ?
             AND state = 'running'
             AND lease_owner = ?
             AND fencing_token = ?`,
        )
        .run(expiresIso, nowIso, params.runId, owner, params.fencingToken);
      return Number(res.changes ?? 0) > 0;
    });
  }

  /**
   * 평가/결과 열람 전 시행(trial)을 `status='registered'`로 사전 등록하고 누적 시행 수를 반환한다.
   * - 동일 `(run_id, trial_key)`가 이미 `status='scored'` 상태이면 재등록·재평가를 생략하고 기존 채점 레코드를 반환한다.
   * - 직전 `pause`로 중단된 동일 `(run_id, trial_key)` 미완성 행(`status='cancelled' | 'registered'`)이 있으면
   *   중복 행을 추가하지 않고 해당 행을 `registered`로 재활성화한다.
   */
  registerTrialBeforeEval(params: {
    runId: string;
    fencingToken: number;
    iteration: number;
    trialKey?: string;
    lineageId: string;
    genome: StrategyGenomeV1;
    genomeId: string;
    parentGenomeId: string | null;
    family: StrategyFamily;
    unconstrained: boolean;
    leaseMs?: number;
  }): {
    allowed: boolean;
    trialId: string | null;
    cumulativeTrials: number;
    runState: ResearchRunState;
    reusedScoredTrial?: ResearchTrialRecord | null;
  } {
    return this.inTransaction(() => {
      const check = validateStrategyGenome(params.genome);
      if (!check.ok || check.genome.id !== params.genomeId) {
        throw new ResearchHttpError(
          400,
          'INVALID_TRIAL_GENOME',
          `사전 등록 게놈 검증 실패(genomeId=${params.genomeId}).`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM main.research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) {
        return {
          allowed: false,
          trialId: null,
          cumulativeTrials: this.countCumulativeTrials(),
          runState: 'failed',
          reusedScoredTrial: null,
        };
      }
      const run = this.mapRunRow(row);
      const runDatasetFamily = run.datasetFamily;
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        return {
          allowed: false,
          trialId: null,
          cumulativeTrials: this.countCumulativeTrials(runDatasetFamily),
          runState: run.state,
          reusedScoredTrial: null,
        };
      }

      const nowMs = this.nowFn();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + (params.leaseMs ?? 60_000)).toISOString();
      const normalizedTrialKey =
        typeof params.trialKey === 'string' && params.trialKey.trim().length > 0
          ? params.trialKey.trim()
          : null;

      if (normalizedTrialKey !== null) {
        const existingTrialRow = this.db
          .prepare('SELECT * FROM main.research_trials WHERE run_id = ? AND trial_key = ?')
          .get(params.runId, normalizedTrialKey) as Record<string, unknown> | undefined;

        if (existingTrialRow) {
          const existingTrial = this.mapTrialRow(existingTrialRow);
          if (existingTrial.genomeId !== check.genome.id) {
            throw new ResearchHttpError(
              500,
              'TRIAL_GENOME_ID_MISMATCH',
              `결정론 trial_key(${normalizedTrialKey})의 기존 genome_id(${existingTrial.genomeId})와 요청 genomeId(${check.genome.id})가 일치하지 않습니다.`,
            );
          }

          this.db
            .prepare(
              `UPDATE main.research_runs
               SET lease_expires_at = ?, updated_at = ?
               WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
            )
            .run(expiresIso, nowIso, params.runId, this.instanceId, params.fencingToken);

          if (existingTrial.status === 'scored') {
            return {
              allowed: true,
              trialId: existingTrial.trialId,
              cumulativeTrials:
                existingTrial.trialEvidence?.nCumulative ??
                this.countCumulativeTrials(runDatasetFamily),
              runState: 'running',
              reusedScoredTrial: existingTrial,
            };
          }

          this.db
            .prepare(
              `UPDATE main.research_trials
               SET status = 'registered',
                   dataset_family = ?,
                   parent_genome_id = ?,
                   family = ?,
                   unconstrained = ?,
                   genome_json = ?
               WHERE trial_id = ? AND run_id = ?`,
            )
            .run(
              runDatasetFamily,
              params.parentGenomeId,
              params.family,
              params.unconstrained ? 1 : 0,
              JSON.stringify(check.genome),
              existingTrial.trialId,
              params.runId,
            );

          return {
            allowed: true,
            trialId: existingTrial.trialId,
            cumulativeTrials: this.countCumulativeTrials(runDatasetFamily),
            runState: 'running',
            reusedScoredTrial: null,
          };
        }
      }

      const trialId = `trial-${params.runId}-${params.iteration}-${randomUUID().slice(0, 8)}`;

      this.db
        .prepare(
          `INSERT INTO main.research_trials (
            trial_id, run_id, trial_key, dataset_family, lineage_id, genome_id, parent_genome_id,
            family, unconstrained, status,
            train_score, holdout_score, metric_vector_json, hard_gates_passed, gate_failures_json,
            genome_json, trial_evidence_json,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered', NULL, NULL, NULL, NULL, NULL, ?, NULL, ?)`,
        )
        .run(
          trialId,
          params.runId,
          normalizedTrialKey,
          runDatasetFamily,
          params.lineageId,
          check.genome.id,
          params.parentGenomeId,
          params.family,
          params.unconstrained ? 1 : 0,
          JSON.stringify(check.genome),
          nowIso,
        );

      this.db
        .prepare(
          `UPDATE main.research_runs
           SET lease_expires_at = ?, updated_at = ?
           WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
        )
        .run(expiresIso, nowIso, params.runId, this.instanceId, params.fencingToken);

      const cumulativeTrials = this.countCumulativeTrials(runDatasetFamily);
      this.appendEventInternal(
        params.runId,
        'TRIAL_REGISTERED',
        {
          trialId,
          trialKey: normalizedTrialKey,
          datasetFamily: runDatasetFamily,
          iteration: params.iteration,
          genomeId: check.genome.id,
          parentGenomeId: params.parentGenomeId,
          nCumulative: cumulativeTrials,
        },
        nowIso,
      );

      return {
        allowed: true,
        trialId,
        cumulativeTrials,
        runState: 'running',
        reusedScoredTrial: null,
      };
    });
  }

  /**
   * 사전 등록된 개별 시행(기준선 `iteration=0` 또는 가드레일 유도 내부 시행 포함)을 채점 완료(`status='scored'`)로 기록한다.
   * 등록 당시 `genome_id`와 채점 대상 `genome.id`가 100% 일치하지 않으면 즉시 예외를 던진다.
   */
  scoreRegisteredTrial(params: {
    runId: string;
    fencingToken: number;
    trialId: string;
    lineageId: string;
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    trainScore: number;
    holdoutScore: number | null;
    evaluation: EvaluationResult;
    ablation: AblationReport | null;
    guardrailEvidence: GuardrailEvidence[];
    wfo: WalkForwardReport;
    cpcv: CpcvDiagnosticReport | null;
    stress: StressMatrixSummary;
    trialEvidence: ResearchTrialEvidenceSnapshot;
    checkpoint?: ResearchRunCheckpoint;
  }): boolean {
    return this.inTransaction(() => {
      const check = validateStrategyGenome(params.genome);
      if (!check.ok) {
        throw new ResearchHttpError(
          500,
          'INVALID_SCORED_GENOME',
          `채점 게놈 검증 실패: ${check.errors.join('; ')}`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM main.research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return false;
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        this.db
          .prepare("UPDATE main.research_trials SET status = 'cancelled' WHERE trial_id = ? AND status = 'registered'")
          .run(params.trialId);
        return false;
      }

      const trialRow = this.db
        .prepare('SELECT genome_id, status FROM main.research_trials WHERE trial_id = ? AND run_id = ?')
        .get(params.trialId, params.runId) as { genome_id: unknown; status: unknown } | undefined;
      if (!trialRow) {
        throw new ResearchHttpError(
          500,
          'UNREGISTERED_TRIAL_SCORING_FORBIDDEN',
          `사전 등록되지 않은 trial(${params.trialId})은 채점할 수 없습니다.`,
        );
      }
      if (String(trialRow.genome_id) !== check.genome.id) {
        throw new ResearchHttpError(
          500,
          'TRIAL_GENOME_ID_MISMATCH',
          `사전 등록된 genome_id(${String(trialRow.genome_id)})와 채점된 genome.id(${check.genome.id})가 일치하지 않습니다.`,
        );
      }
      if (String(trialRow.status) !== 'registered') {
        throw new ResearchHttpError(
          500,
          'INVALID_TRIAL_STATE_FOR_SCORING',
          `trial(${params.trialId}) 상태('${String(trialRow.status)}')에서는 채점할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();

      this.upsertGenomeInternal({
        genome: check.genome,
        parentGenomeId: params.parentGenomeId,
        lineageId: params.lineageId,
        stage: 'research',
        latestMetrics: params.evaluation,
        ablation: params.ablation,
        guardrailEvidence: params.guardrailEvidence,
        wfo: params.wfo,
        cpcv: params.cpcv,
        stress: params.stress,
        now,
      });

      this.db
        .prepare(
          `UPDATE main.research_trials
           SET status = 'scored',
               train_score = ?,
               holdout_score = ?,
               metric_vector_json = ?,
               hard_gates_passed = ?,
               gate_failures_json = ?,
               genome_json = ?,
               trial_evidence_json = ?
           WHERE trial_id = ? AND run_id = ? AND genome_id = ? AND status = 'registered'`,
        )
        .run(
          params.trainScore,
          params.holdoutScore,
          JSON.stringify(params.evaluation.metricVector),
          params.evaluation.hardGatesPassed ? 1 : 0,
          JSON.stringify(params.evaluation.gateFailures),
          JSON.stringify(check.genome),
          JSON.stringify(params.trialEvidence),
          params.trialId,
          params.runId,
          check.genome.id,
        );

      if (params.checkpoint) {
        this.db
          .prepare(
            `UPDATE main.research_runs
             SET checkpoint_json = ?, updated_at = ?
             WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
          )
          .run(
            JSON.stringify(params.checkpoint),
            now,
            params.runId,
            this.instanceId,
            params.fencingToken,
          );
      }

      return true;
    });
  }

  /**
   * 단일 iteration 채점 완료 시 게놈·계통수 노드·trial 점수·진행률·체크포인트·이벤트를 원자적으로 영속 기록한다.
   * 등록된 `genome_id`와 채점된 `genome.id`의 100% 일치를 강제 검증한다.
   */
  recordScoredIteration(params: {
    runId: string;
    fencingToken: number;
    trialId: string;
    iteration: number;
    hypothesis: string;
    lineageId: string;
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    trainScore: number;
    holdoutScore: number | null;
    evaluation: EvaluationResult;
    ablation: AblationReport | null;
    guardrailEvidence: GuardrailEvidence[];
    wfo: WalkForwardReport;
    cpcv: CpcvDiagnosticReport;
    stress: StressMatrixSummary;
    trialEvidence: ResearchTrialEvidenceSnapshot;
    checkpoint: ResearchRunCheckpoint;
    acceptedAsChampion: boolean;
    championGenomeId: string;
    championScore: number;
    championDeterministicHash: string;
  }): boolean {
    return this.inTransaction(() => {
      const check = validateStrategyGenome(params.genome);
      if (!check.ok) {
        throw new ResearchHttpError(
          500,
          'INVALID_SCORED_GENOME',
          `채점 게놈 검증 실패: ${check.errors.join('; ')}`,
        );
      }

      const row = this.db
        .prepare('SELECT * FROM main.research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return false;
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        this.db
          .prepare("UPDATE main.research_trials SET status = 'cancelled' WHERE trial_id = ? AND status = 'registered'")
          .run(params.trialId);
        return false;
      }

      const trialRow = this.db
        .prepare('SELECT genome_id, status FROM main.research_trials WHERE trial_id = ? AND run_id = ?')
        .get(params.trialId, params.runId) as { genome_id: unknown; status: unknown } | undefined;
      if (!trialRow) {
        throw new ResearchHttpError(
          500,
          'UNREGISTERED_TRIAL_SCORING_FORBIDDEN',
          `사전 등록되지 않은 trial(${params.trialId})은 채점할 수 없습니다.`,
        );
      }
      if (String(trialRow.genome_id) !== check.genome.id) {
        throw new ResearchHttpError(
          500,
          'TRIAL_GENOME_ID_MISMATCH',
          `사전 등록된 genome_id(${String(trialRow.genome_id)})와 채점된 genome.id(${check.genome.id})가 일치하지 않습니다.`,
        );
      }
      const prevStatus = String(trialRow.status);
      if (prevStatus !== 'registered' && prevStatus !== 'scored') {
        throw new ResearchHttpError(
          500,
          'INVALID_TRIAL_STATE_FOR_SCORING',
          `trial(${params.trialId}) 상태('${prevStatus}')에서는 채점할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();

      this.upsertGenomeInternal({
        genome: check.genome,
        parentGenomeId: params.parentGenomeId,
        lineageId: params.lineageId,
        stage: 'research',
        latestMetrics: params.evaluation,
        ablation: params.ablation,
        guardrailEvidence: params.guardrailEvidence,
        wfo: params.wfo,
        cpcv: params.cpcv,
        stress: params.stress,
        now,
      });

      this.db
        .prepare(
          `UPDATE main.research_trials
           SET status = 'scored',
               train_score = ?,
               holdout_score = ?,
               metric_vector_json = ?,
               hard_gates_passed = ?,
               gate_failures_json = ?,
               genome_json = ?,
               trial_evidence_json = ?
           WHERE trial_id = ? AND run_id = ? AND genome_id = ?`,
        )
        .run(
          params.trainScore,
          params.holdoutScore,
          JSON.stringify(params.evaluation.metricVector),
          params.evaluation.hardGatesPassed ? 1 : 0,
          JSON.stringify(params.evaluation.gateFailures),
          JSON.stringify(check.genome),
          JSON.stringify(params.trialEvidence),
          params.trialId,
          params.runId,
          check.genome.id,
        );

      const nextProgress: ResearchRunProgress = {
        completedIterations: params.iteration,
        totalIterations: run.progress.totalIterations,
        currentGenomeId: check.genome.id,
        championGenomeId: params.championGenomeId,
        championScore: params.championScore,
        championDeterministicHash: params.championDeterministicHash,
        lastTrialId: params.trialId,
      };

      this.db
        .prepare(
          `UPDATE main.research_runs
           SET progress_json = ?,
               checkpoint_json = ?,
               updated_at = ?
           WHERE id = ? AND state = 'running' AND lease_owner = ? AND fencing_token = ?`,
        )
        .run(
          JSON.stringify(nextProgress),
          JSON.stringify(params.checkpoint),
          now,
          params.runId,
          this.instanceId,
          params.fencingToken,
        );

      this.appendEventInternal(
        params.runId,
        'ITERATION_SCORED',
        {
          iteration: params.iteration,
          trialId: params.trialId,
          genomeId: check.genome.id,
          parentGenomeId: params.parentGenomeId,
          hypothesis: params.hypothesis,
          trainScore: params.trainScore,
          holdoutScore: params.holdoutScore,
          hardGatesPassed: params.evaluation.hardGatesPassed,
          acceptedAsChampion: params.acceptedAsChampion,
          championGenomeId: params.championGenomeId,
          nCumulative: params.evaluation.nCumulative,
        },
        now,
      );

      return true;
    });
  }

  /**
   * 연구 라운드를 정상 완료(또는 표본 부족 진단 완료) 상태로 전환한다.
   */
  completeRun(params: {
    runId: string;
    fencingToken: number;
    datasetSha: string | null;
    summary: ResearchRunSummary;
    errorCode?: string | null;
    diagnosticEvent?: { eventType: string; payload: Record<string, unknown> };
  }): ResearchRunRecord | null {
    return this.inTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM main.research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const run = this.mapRunRow(row);
      if (
        run.state !== 'running' ||
        run.leaseOwner !== this.instanceId ||
        run.fencingToken !== params.fencingToken
      ) {
        return run;
      }

      const now = new Date(this.nowFn()).toISOString();
      const nextProgress: ResearchRunProgress = {
        ...run.progress,
        completedIterations: params.summary.completedIterations,
        championGenomeId: params.summary.championGenomeId,
        championScore: params.summary.championScore,
        championDeterministicHash: params.summary.championHash,
      };

      if (params.diagnosticEvent) {
        this.appendEventInternal(
          params.runId,
          params.diagnosticEvent.eventType,
          params.diagnosticEvent.payload,
          now,
        );
      }

      this.db
        .prepare(
          `UPDATE main.research_runs
           SET state = 'completed',
               dataset_sha = COALESCE(?, dataset_sha),
               progress_json = ?,
               summary_json = ?,
               error_code = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          params.datasetSha,
          JSON.stringify(nextProgress),
          JSON.stringify(params.summary),
          params.errorCode ?? null,
          now,
          params.runId,
        );

      this.appendEventInternal(
        params.runId,
        'RUN_COMPLETED',
        {
          status: params.summary.status,
          reasonCode: params.summary.reasonCode ?? null,
          championGenomeId: params.summary.championGenomeId,
          championHash: params.summary.championHash,
          championScore: params.summary.championScore,
          nCumulative: params.summary.nCumulative,
        },
        now,
      );

      return this.getRun(params.runId);
    });
  }

  /**
   * 연구 라운드를 실패(`TIMEOUT` 등) 상태로 전환하고 lease를 해제한다.
   */
  failRun(params: {
    runId: string;
    fencingToken?: number;
    errorCode: string;
    message: string;
  }): ResearchRunRecord | null {
    return this.inTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM main.research_runs WHERE id = ?')
        .get(params.runId) as Record<string, unknown> | undefined;
      if (!row) return null;
      const run = this.mapRunRow(row);
      if (
        params.fencingToken !== undefined &&
        run.fencingToken !== params.fencingToken
      ) {
        return run;
      }
      if (run.state === 'completed' || run.state === 'cancelled' || run.state === 'failed') {
        return run;
      }

      const now = new Date(this.nowFn()).toISOString();
      this.db
        .prepare(
          `UPDATE main.research_trials
           SET status = 'failed', gate_failures_json = ?
           WHERE run_id = ? AND status = 'registered'`,
        )
        .run(JSON.stringify([params.errorCode]), params.runId);

      this.db
        .prepare(
          `UPDATE main.research_runs
           SET state = 'failed',
               error_code = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(params.errorCode, now, params.runId);

      this.appendEventInternal(
        params.runId,
        'RUN_FAILED',
        { errorCode: params.errorCode, message: params.message },
        now,
      );
      return this.getRun(params.runId);
    });
  }

  /**
   * CAS(`expectedRevision`) 검증을 거쳐 실행 중인 라운드를 `paused`로 전환한다.
   */
  pauseRun(runId: string, expectedRevision?: number): ResearchRunRecord {
    return this.inTransaction(() => {
      const run = this.getRunOrThrow(runId);
      if (expectedRevision !== undefined && expectedRevision !== run.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${run.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: run.revision },
        );
      }
      if (run.state !== 'queued' && run.state !== 'running') {
        throw new ResearchHttpError(
          409,
          'INVALID_RUN_STATE_TRANSITION',
          `현재 상태('${run.state}')에서는 일시정지할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      this.db
        .prepare("UPDATE main.research_trials SET status = 'cancelled' WHERE run_id = ? AND status = 'registered'")
        .run(runId);

      const pauseRes = this.db
        .prepare(
          `UPDATE main.research_runs
           SET state = 'paused',
               lease_owner = NULL,
               lease_expires_at = NULL,
               fencing_token = fencing_token + 1,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(now, runId, run.revision);

      if (Number(pauseRes.changes ?? 0) === 0) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `일시정지 중 동시 revision 충돌이 발생했습니다(${runId}).`,
        );
      }

      this.appendEventInternal(
        runId,
        'RUN_PAUSED',
        { completedIterations: run.progress.completedIterations },
        now,
      );
      return this.getRun(runId)!;
    });
  }

  /**
   * CAS(`expectedRevision`) 및 동시 실행 상한을 검증한 뒤 `paused` 라운드를 `queued`로 전환한다.
   */
  resumeRun(runId: string, expectedRevision?: number): ResearchRunRecord {
    return this.inTransaction(() => {
      const run = this.getRunOrThrow(runId);
      if (expectedRevision !== undefined && expectedRevision !== run.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${run.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: run.revision },
        );
      }
      if (run.state !== 'paused') {
        throw new ResearchHttpError(
          409,
          'INVALID_RUN_STATE_TRANSITION',
          `현재 상태('${run.state}')에서는 재개할 수 없습니다.`,
        );
      }
      if (this.countActiveRuns() >= this.maxConcurrentRuns) {
        throw new ResearchHttpError(
          429,
          'CONCURRENCY_LIMIT_EXCEEDED',
          `동시 실행 상한(${this.maxConcurrentRuns}건)을 초과했습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      const resumeRes = this.db
        .prepare(
          `UPDATE main.research_runs
           SET state = 'queued',
               fencing_token = fencing_token + 1,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND revision = ? AND state = 'paused'`,
        )
        .run(now, runId, run.revision);

      if (Number(resumeRes.changes ?? 0) === 0) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `재개 중 동시 revision 충돌이 발생했습니다(${runId}).`,
        );
      }

      this.appendEventInternal(
        runId,
        'RUN_RESUMED',
        { resumeFromIteration: run.progress.completedIterations },
        now,
      );
      return this.getRun(runId)!;
    });
  }

  /**
   * 연구 라운드를 취소하고 이미 채점된 부분 결과(trials/genomes/events)를 보존한다.
   * 이미 `cancelled` 상태인 run에 대한 재취소 요청은 멱등 `200 OK`(`replayed: true`)를 반환한다.
   */
  cancelRun(
    runId: string,
    expectedRevision?: number,
  ): { run: ResearchRunRecord; replayed: boolean } {
    return this.inTransaction(() => {
      const run = this.getRunOrThrow(runId);

      if (run.state === 'cancelled') {
        if (
          expectedRevision !== undefined &&
          expectedRevision !== run.revision &&
          expectedRevision !== run.revision - 1
        ) {
          throw new ResearchHttpError(
            409,
            'REVISION_CONFLICT',
            `expectedRevision(${expectedRevision})이 취소된 라운드 revision(${run.revision})과 일치하지 않습니다.`,
            { expectedRevision, currentRevision: run.revision },
          );
        }
        return { run, replayed: true };
      }

      if (expectedRevision !== undefined && expectedRevision !== run.revision) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${run.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: run.revision },
        );
      }

      if (run.state === 'completed' || run.state === 'failed') {
        throw new ResearchHttpError(
          409,
          'INVALID_RUN_STATE_TRANSITION',
          `이미 종료된 상태('${run.state}')의 라운드는 취소할 수 없습니다.`,
        );
      }

      const now = new Date(this.nowFn()).toISOString();
      this.db
        .prepare("UPDATE main.research_trials SET status = 'cancelled' WHERE run_id = ? AND status = 'registered'")
        .run(runId);

      const partialSummary: ResearchRunSummary = run.summary ?? {
        status: 'cancelled',
        reasonCode: 'USER_CANCELLED',
        datasetId: run.datasetId,
        datasetKind: run.datasetKind,
        datasetFamily: run.datasetFamily,
        datasetSha: run.datasetSha,
        tradingDays: 0,
        trainDays: 0,
        holdoutDays: 0,
        completedIterations: run.progress.completedIterations,
        totalIterations: run.progress.totalIterations,
        championGenomeId: run.progress.championGenomeId,
        championHash: run.progress.championDeterministicHash ?? run.progress.championGenomeId,
        championScore: run.progress.championScore,
        championHoldoutScore: null,
        nBudget: Math.max(1, run.progress.completedIterations),
        nCumulative: Math.max(1, this.countCumulativeTrials(run.datasetFamily)),
      };

      const cancelRes = this.db
        .prepare(
          `UPDATE main.research_runs
           SET state = 'cancelled',
               summary_json = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               fencing_token = fencing_token + 1,
               revision = revision + 1,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(JSON.stringify(partialSummary), now, runId, run.revision);

      if (Number(cancelRes.changes ?? 0) === 0) {
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `취소 중 동시 revision 충돌이 발생했습니다(${runId}).`,
        );
      }

      this.appendEventInternal(
        runId,
        'RUN_CANCELLED',
        {
          completedIterations: run.progress.completedIterations,
          preservedChampionGenomeId: run.progress.championGenomeId,
        },
        now,
      );

      return { run: this.getRun(runId)!, replayed: false };
    });
  }

  getRun(runId: string): ResearchRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM main.research_runs WHERE id = ?')
      .get(runId) as Record<string, unknown> | undefined;
    return row ? this.mapRunRow(row) : null;
  }

  getRunOrThrow(runId: string): ResearchRunRecord {
    const run = this.getRun(runId);
    if (!run) {
      throw new ResearchHttpError(404, 'RUN_NOT_FOUND', `연구 라운드를 찾을 수 없습니다(${runId}).`);
    }
    return run;
  }

  listRuns(options: { limit?: number; state?: ResearchRunState } = {}): ResearchRunRecord[] {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const rows = options.state
      ? (this.db
          .prepare('SELECT * FROM main.research_runs WHERE state = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(options.state, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM main.research_runs ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapRunRow(r));
  }

  listRunEventsAfter(runId: string, afterSeq = 0): {
    run: ResearchRunRecord;
    lastSeq: number;
    events: ResearchRunEventRecord[];
  } {
    const run = this.getRunOrThrow(runId);
    const rows = this.db
      .prepare(
        `SELECT run_id, seq, event_type, payload_json, created_at
         FROM main.research_run_events
         WHERE run_id = ? AND seq > ?
         ORDER BY seq ASC`,
      )
      .all(runId, afterSeq) as Array<Record<string, unknown>>;

    const maxRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM main.research_run_events WHERE run_id = ?')
      .get(runId) as { max_seq: unknown };

    const events = rows.map((r) => ({
      runId: String(r.run_id),
      seq: Number(r.seq),
      eventType: String(r.event_type),
      payload: JSON.parse(String(r.payload_json)) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));

    return {
      run,
      lastSeq: Number(maxRow.max_seq ?? 0),
      events,
    };
  }

  listTrialsForRun(runId: string): ResearchTrialRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM main.research_trials WHERE run_id = ? ORDER BY rowid ASC')
      .all(runId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTrialRow(r));
  }

  /**
   * 특정 `run_id` 내에서 `status = 'scored'`로 채점 완료된 해당 `genome_id`의 시행 레코드를 조회한다.
   */
  getScoredTrialForRunAndGenome(runId: string, genomeId: string): ResearchTrialRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM main.research_trials
         WHERE run_id = ? AND genome_id = ? AND status = 'scored'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(runId, genomeId) as Record<string, unknown> | undefined;
    return row ? this.mapTrialRow(row) : null;
  }

  /**
   * 게놈 메타데이터 및 채점 산출물(`latest_metrics_json`, `ablation_json`, `wfo_json` 등)을 내부 UPSERT한다.
   *
   * 원본 보존 불변식 설계 의도 (`COALESCE` 경로 vs `saveGenomeAblationAtomicCas` CAS 경로):
   * 1) 불변 식별·계보·단계 컬럼(`genome_id`, `parent_genome_id`, `lineage_id`, `stage`, `family`,
   *    `unconstrained`, `genome_json`, `created_at`)은 `ON CONFLICT DO UPDATE` 대상에서 제외하여 최초 등록 원본을
   *    영구 보존한다(`stage` 전이는 별도 승격 심사 게이트에서만 허용).
   * 2) 본 메서드의 `COALESCE(excluded.ablation_json, research_genomes.ablation_json)` 경로는
   *    - `saveGenome` 등 산출물 미지정(`NULL`) 호출 시에는 기존 저장 산출물을 그대로 보존하고,
   *    - `recordScoredTrial*` 등 권위 있는 신규 시행 채점 커밋이 `serializeValidatedAblationInput` 검증을 통과한
   *      산출물 묶음을 명시 전달할 때만 최신 채점 아티팩트로 일괄 갱신한다.
   * 3) 반면 HTTP 온디맨드 계산 경로(`POST /api/research/ablation/:genomeId` → `saveGenomeAblationAtomicCas`)는
   *    `WHERE genome_id = ? AND ablation_json IS NULL` Write-Once CAS 불변식을 적용하여, 기존 유효 산출물뿐 아니라
   *    외부 훼손된 비-`NULL` `ablation_json` 레코드까지 단 1바이트도 덮어쓰지 않고 포렌식 원본 보존(`ABLATION_STORED_CORRUPT`)한다.
   */
  private upsertGenomeInternal(params: {
    genome: StrategyGenomeV1;
    parentGenomeId: string | null;
    lineageId: string;
    stage: PromotionStage;
    latestMetrics?: EvaluationResult | null;
    ablation?: AblationReport | null;
    guardrailEvidence?: GuardrailEvidence[] | null;
    wfo?: WalkForwardReport | null;
    cpcv?: CpcvDiagnosticReport | null;
    stress?: StressMatrixSummary | null;
    now?: string;
  }): void {
    if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(params.stage)) {
      throw new ResearchHttpError(400, 'INVALID_STAGE', '허용되지 않는 승격 단계입니다.');
    }
    // [#393 n4] 향후 AblationReport 스키마 또는 research_genomes 아티팩트 컬럼 변경 시
    // RESEARCH_GENOMES_ARTIFACT_COLUMNS · isValidStoredAblationShape · serializeValidatedAblationInput과
    // tests/phase1b-research-worker.test.ts Test 32 대칭 검증을 반드시 함께 갱신한다.
    const serializedAblation =
      params.ablation !== undefined && params.ablation !== null
        ? serializeValidatedAblationInput(params.ablation)
        : null;
    const now = params.now ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO main.research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, latest_metrics_json, ablation_json, guardrail_evidence_json,
          wfo_json, cpcv_json, stress_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        -- [#393 n2] 권위 채점 UPSERT(COALESCE: NULL이면 기존 보존, 검증된 비-NULL이면 갱신).
        -- 온디맨드 HTTP CAS(WHERE ablation_json IS NULL: 비-NULL 손상 행 덮어쓰기 금지)와 역할이 분리됨.
        ON CONFLICT(genome_id) DO UPDATE SET
          latest_metrics_json = COALESCE(excluded.latest_metrics_json, research_genomes.latest_metrics_json),
          ablation_json = COALESCE(excluded.ablation_json, research_genomes.ablation_json),
          guardrail_evidence_json = COALESCE(excluded.guardrail_evidence_json, research_genomes.guardrail_evidence_json),
          wfo_json = COALESCE(excluded.wfo_json, research_genomes.wfo_json),
          cpcv_json = COALESCE(excluded.cpcv_json, research_genomes.cpcv_json),
          stress_json = COALESCE(excluded.stress_json, research_genomes.stress_json),
          updated_at = excluded.updated_at`,
      )
      .run(
        params.genome.id,
        params.parentGenomeId,
        params.lineageId,
        params.stage,
        params.genome.family,
        params.genome.risk.unconstrained ? 1 : 0,
        JSON.stringify(params.genome),
        params.latestMetrics ? JSON.stringify(params.latestMetrics) : null,
        serializedAblation,
        params.guardrailEvidence ? JSON.stringify(params.guardrailEvidence) : null,
        params.wfo ? JSON.stringify(params.wfo) : null,
        params.cpcv ? JSON.stringify(params.cpcv) : null,
        params.stress ? JSON.stringify(params.stress) : null,
        now,
        now,
      );
  }

  /**
   * 외부 요청으로 전달된 게놈을 엄격 검증 후 등록한다.
   */
  saveGenome(input: {
    rawGenome: unknown;
    parentGenomeId?: string | null;
    lineageId?: string;
  }): ResearchGenomeRecord {
    let candidateObj = input.rawGenome;
    if (
      typeof candidateObj === 'object' &&
      candidateObj !== null &&
      !Array.isArray(candidateObj) &&
      (candidateObj as Record<string, unknown>).id === undefined
    ) {
      const draft = candidateObj as Omit<StrategyGenomeV1, 'id'>;
      candidateObj = { ...draft, id: computeGenomeId(draft) };
    }

    const check = validateStrategyGenome(candidateObj);
    if (!check.ok) {
      throw new ResearchHttpError(
        400,
        'INVALID_GENOME',
        `전략 게놈 스키마 검증 실패: ${check.errors.join('; ')}`,
      );
    }

    const genome = check.genome;
    const parentGenomeId =
      input.parentGenomeId !== undefined ? input.parentGenomeId : genome.parentId;
    let lineageId = input.lineageId;
    if (!lineageId) {
      if (parentGenomeId) {
        const parentRec = this.getGenome(parentGenomeId);
        lineageId = parentRec ? parentRec.lineageId : `lin-${genome.id.slice(0, 12)}`;
      } else {
        lineageId = `lin-${genome.id.slice(0, 12)}`;
      }
    }

    this.inTransaction(() => {
      this.upsertGenomeInternal({
        genome,
        parentGenomeId,
        lineageId: lineageId!,
        stage: 'research',
      });
    });

    return this.getGenome(genome.id)!;
  }

  /**
   * 단일 `this.db` 연결을 재사용하여(별도 FD 재오픈 0건 — POSIX `fcntl` 잠금 보존):
   * 1) 파일 DB의 `lstatSync` 존재·비심볼릭·`dev`/`ino`·물리 격리 검증,
   * 2) `PRAGMA busy_timeout = 0` 즉시 try-lock `BEGIN IMMEDIATE` 및 `finally` 원복,
   * 3) 잠금 경합(`SQLITE_BUSY`/`SQLITE_LOCKED`) 시 이벤트 루프를 블로킹하지 않는
   *    abortable async 지수 백오프 재시도(예산 소진 시 `503 DB_BUSY` + `Retry-After`,
   *    `signal` 또는 `store.close()` 시 `503 SERVICE_CLOSING` 즉시 중단)
   * 를 수행한다.
   */
  private async runVerifiedImmediateWriteTx<T>(params: {
    expectedIdentity?: DbFileIdentity | null;
    retry?: AsyncDbWriteRetryOptions;
    signal?: AbortSignal;
    execute: () => { commit: boolean; value: T };
  }): Promise<T> {
    const isFileDb = this.researchDbPath !== ':memory:';
    const effectiveExpectedIdentity =
      params.expectedIdentity !== undefined ? params.expectedIdentity : this.dbIdentity;

    const retryBudgetMs = Math.max(
      0,
      Math.floor(params.retry?.retryBudgetMs ?? DEFAULT_DB_BUSY_RETRY_BUDGET_MS),
    );
    const initialBackoffMs = Math.max(
      1,
      Math.floor(params.retry?.initialBackoffMs ?? DEFAULT_DB_BUSY_INITIAL_BACKOFF_MS),
    );
    const maxBackoffMs = Math.max(
      initialBackoffMs,
      Math.floor(params.retry?.maxBackoffMs ?? DEFAULT_DB_BUSY_MAX_BACKOFF_MS),
    );
    const retryAfterSec = Math.max(
      1,
      Math.floor(params.retry?.retryAfterSec ?? DEFAULT_DB_BUSY_RETRY_AFTER_SEC),
    );

    const deadlineMs = Date.now() + retryBudgetMs;
    let backoffMs = initialBackoffMs;

    const throwIfClosedOrAborted = (): void => {
      if (this.closed || this.closeController.signal.aborted || params.signal?.aborted) {
        throw new ResearchHttpError(
          503,
          'SERVICE_CLOSING',
          '연구 서비스가 종료 중이어서 DB 쓰기를 중단했습니다.',
        );
      }
    };

    while (true) {
      throwIfClosedOrAborted();

      let verified: DbFileIdentity | null = null;
      if (isFileDb) {
        verified = verifyDbFileForWrite({
          absPath: this.researchDbPath,
          workspaceDbPath: this.workspaceDbPath,
          expectedIdentity: effectiveExpectedIdentity,
        });
      }

      throwIfClosedOrAborted();

      const prevBusyTimeoutRow = this.db.prepare('PRAGMA busy_timeout').get() as
        | { timeout?: unknown }
        | undefined;
      const prevBusyTimeout =
        typeof prevBusyTimeoutRow?.timeout === 'number' &&
        Number.isFinite(prevBusyTimeoutRow.timeout) &&
        prevBusyTimeoutRow.timeout >= 0
          ? Math.floor(prevBusyTimeoutRow.timeout)
          : DEFAULT_SYNC_BUSY_TIMEOUT_MS;

      let retryWaitMs: number | null = null;
      let txStarted = false;
      try {
        this.db.exec('PRAGMA busy_timeout = 0;');
        this.db.exec('PRAGMA foreign_keys = ON;');
        throwIfClosedOrAborted();

        if (this.inTx) {
          throw new ResearchHttpError(
            503,
            'DB_BUSY',
            '연구 DB 단일 연결이 이미 트랜잭션을 수행 중입니다. 잠시 후 다시 시도하세요.',
            { retryAfterSec },
          );
        }

        this.db.exec('BEGIN IMMEDIATE;');
        txStarted = true;
        this.inTx = true;

        throwIfClosedOrAborted();
        if (isFileDb && verified !== null) {
          assertPathMatchesVerifiedIdentity(this.researchDbPath, verified, this.workspaceDbPath);
        }

        const outcome = params.execute();
        throwIfClosedOrAborted();
        if (outcome.commit) {
          this.db.exec('COMMIT;');
        } else {
          this.db.exec('ROLLBACK;');
        }
        txStarted = false;
        this.inTx = false;
        return outcome.value;
      } catch (err) {
        if (txStarted) {
          try {
            if (!this.closed) {
              this.db.exec('ROLLBACK;');
            }
          } catch {
            // 롤백 중 이중 예외 무시
          }
          txStarted = false;
          this.inTx = false;
        }

        if (isSqliteBusyError(err)) {
          throwIfClosedOrAborted();
          const remainingMs = deadlineMs - Date.now();
          if (remainingMs <= 0) {
            throw new ResearchHttpError(
              503,
              'DB_BUSY',
              '연구 DB 쓰기 잠금 경합이 지속되어 저장에 실패했습니다. 잠시 후 다시 시도하세요.',
              { retryAfterSec },
            );
          }
          const jitterMax = Math.min(10, Math.max(2, Math.floor(backoffMs * 0.25)));
          const jitter = Math.floor(Math.random() * jitterMax);
          retryWaitMs = Math.min(remainingMs, backoffMs + jitter);
          backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
        } else {
          throw err;
        }
      } finally {
        if (!this.closed) {
          try {
            this.db.exec(`PRAGMA busy_timeout = ${prevBusyTimeout};`);
          } catch {
            // 원복 예외 무시
          }
        }
      }

      if (retryWaitMs !== null) {
        await sleepAbortable(retryWaitMs, params.signal, this.closeController.signal);
      }
    }
  }

  saveGenomeAblation(genomeId: string, ablation: AblationReport): void {
    const serializedAblation = serializeValidatedAblationInput(ablation);
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE main.research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?')
      .run(serializedAblation, now, genomeId);
  }

  /**
   * 단일 연결(`this.db`)에서 비차단 async 재시도(`PRAGMA busy_timeout = 0`) +
   * 파일 식별자(`dev`/`ino`)·심볼릭 링크 검증 하에
   * `BEGIN IMMEDIATE` 내 `WHERE genome_id = ? AND ablation_json IS NULL` 원자적 CAS UPDATE를 수행한다.
   */
  async saveGenomeAblationAtomicCas(params: {
    genomeId: string;
    ablation: AblationReport;
    expectedIdentity?: DbFileIdentity | null;
    retry?: AsyncDbWriteRetryOptions;
    signal?: AbortSignal;
    beforeCommitHook?: (genomeId: string) => void | Promise<void>;
  }): Promise<AtomicAblationCasResult> {
    // busy_timeout 변경·beforeCommitHook·트랜잭션 진입 이전에 순수 객체 검증 및 단일 직렬화 수행
    // (순환 참조·BigInt·throwing toJSON -> 400 INVALID_INPUT 균일 래핑 및 stateful toJSON TOCTOU 원천 차단)
    const serializedAblation = serializeValidatedAblationInput(params.ablation);

    if (this.closed || this.closeController.signal.aborted || params.signal?.aborted) {
      return { persisted: false, existingAblation: null, storedCorrupt: false };
    }

    if (params.beforeCommitHook) {
      await params.beforeCommitHook(params.genomeId);
    }

    if (this.closed || this.closeController.signal.aborted || params.signal?.aborted) {
      return { persisted: false, existingAblation: null, storedCorrupt: false };
    }

    return this.runVerifiedImmediateWriteTx<AtomicAblationCasResult>({
      expectedIdentity: params.expectedIdentity,
      retry: params.retry,
      signal: params.signal,
      execute: () => {
        if (this.closed || this.closeController.signal.aborted || params.signal?.aborted) {
          return {
            commit: false,
            value: { persisted: false, existingAblation: null, storedCorrupt: false },
          };
        }
        const now = new Date().toISOString();
        const updateResult = this.db
          .prepare(
            'UPDATE main.research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ? AND ablation_json IS NULL',
          )
          .run(serializedAblation, now, params.genomeId);

        if (Number(updateResult.changes ?? 0) === 1) {
          return {
            commit: true,
            value: { persisted: true, existingAblation: null, storedCorrupt: false },
          };
        }

        const existingRow = this.db
          .prepare(
            'SELECT ablation_json AS ablation_json FROM main.research_genomes WHERE genome_id = ?',
          )
          .get(params.genomeId) as Record<string, unknown> | undefined;
        const rawStored = existingRow
          ? pickGenomeRowField(existingRow, 'ablation_json')
          : undefined;
        const parsedExisting = parseStoredAblationRecord(rawStored);
        const storedCorrupt =
          existingRow !== undefined &&
          rawStored !== null &&
          rawStored !== undefined &&
          parsedExisting === null;
        return {
          commit: false,
          value: {
            persisted: false,
            existingAblation: parsedExisting,
            storedCorrupt,
          },
        };
      },
    });
  }

  getGenome(genomeId: string): ResearchGenomeRecord | null {
    const row = this.db
      .prepare('SELECT * FROM main.research_genomes WHERE genome_id = ?')
      .get(genomeId) as Record<string, unknown> | undefined;
    return row ? this.mapGenomeRow(row) : null;
  }

  getGenomeOrThrow(genomeId: string): ResearchGenomeRecord {
    const rec = this.getGenome(genomeId);
    if (!rec) {
      throw new ResearchHttpError(
        404,
        'GENOME_NOT_FOUND',
        `전략 게놈을 찾을 수 없습니다(${genomeId}).`,
      );
    }
    return rec;
  }

  /**
   * `POST /api/research/ablation/:genomeId` 연산 진입 전 조기 무결성·손상 판정(`[#393 n1]`).
   * - `computePool` 워커 permit 획득 및 3팔 시뮬레이션 선행 전에 원시 `ablation_json`·`genome_json`·부속 JSON 컬럼의
   *   비-`NULL` 손상 여부를 단일 조회로 판별하여 불필요한 무거운 백그라운드 연산을 차단한다.
   */
  inspectGenomeForAblationOrThrow(genomeId: string): {
    genomeId: string;
    record: ResearchGenomeRecord | null;
    ablationStoredCorrupt: boolean;
    genomeStoredCorrupt: boolean;
  } {
    const row = this.db
      .prepare('SELECT * FROM main.research_genomes WHERE genome_id = ?')
      .get(genomeId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new ResearchHttpError(
        404,
        'GENOME_NOT_FOUND',
        `전략 게놈을 찾을 수 없습니다(${genomeId}).`,
      );
    }

    const resolvedGenomeId = String(pickGenomeRowField(row, 'genome_id') ?? genomeId);
    const rawAblation = pickGenomeRowField(row, 'ablation_json');
    const parsedAblation = parseStoredAblationRecord(rawAblation);
    const ablationStoredCorrupt =
      rawAblation !== null && rawAblation !== undefined && parsedAblation === null;

    let record: ResearchGenomeRecord | null = null;
    let genomeStoredCorrupt = false;
    try {
      const mapped = this.mapGenomeRow(row);
      const genomeCheck = validateStrategyGenome(mapped.genome);
      if (!genomeCheck.ok) {
        genomeStoredCorrupt = true;
      } else {
        record = mapped;
      }
    } catch {
      genomeStoredCorrupt = true;
    }

    return {
      genomeId: resolvedGenomeId,
      record,
      ablationStoredCorrupt,
      genomeStoredCorrupt,
    };
  }

  listChildGenomes(parentGenomeId: string): ResearchGenomeRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM main.research_genomes WHERE parent_genome_id = ? ORDER BY created_at ASC')
      .all(parentGenomeId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGenomeRow(r));
  }

  listGenomes(options: {
    stage?: PromotionStage;
    lineageId?: string;
    family?: StrategyFamily;
    limit?: number;
  } = {}): ResearchGenomeRecord[] {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)));
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (options.stage) {
      clauses.push('stage = ?');
      args.push(options.stage);
    }
    if (options.lineageId) {
      clauses.push('lineage_id = ?');
      args.push(options.lineageId);
    }
    if (options.family) {
      clauses.push('family = ?');
      args.push(options.family);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    args.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM main.research_genomes ${whereSql} ORDER BY updated_at DESC, rowid DESC LIMIT ?`)
      .all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapGenomeRow(r));
  }

  /**
   * Arena 세션을 생성한다.
   */
  createArenaSession(session: ResearchArenaSessionRecord): ResearchArenaSessionRecord {
    this.db
      .prepare(
        `INSERT INTO main.research_arena_sessions (
          id, dataset_id, dataset_kind, dataset_sha, speed_mode, state,
          revision, tape_cursor, total_bars, halted_at_seq, final_ledger_hash,
          genome_ids_json, standings_json, telemetry_json, events_json,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.datasetId,
        session.datasetKind,
        session.datasetSha,
        session.speedMode,
        session.state,
        session.revision,
        session.tapeCursor,
        session.totalBars,
        session.haltedAtSeq,
        session.finalLedgerHash,
        JSON.stringify(session.genomeIds),
        JSON.stringify(session.standings),
        JSON.stringify(session.telemetry),
        JSON.stringify(session.events),
        session.createdAt,
        session.updatedAt,
      );
    return this.getArenaSession(session.id)!;
  }

  /**
   * Arena 세션 상태·커서를 SQL CAS(`WHERE id = ? AND revision = ?`, `revision = revision + 1`)로 원자 갱신한다.
   * `changes === 0`이면 즉시 `409 Conflict` (`REVISION_CONFLICT`) 예외를 던진다.
   */
  updateArenaSession(
    session: Omit<ResearchArenaSessionRecord, 'revision'>,
    expectedRevision: number,
  ): ResearchArenaSessionRecord {
    return this.inTransaction(() => {
      const result = this.db
        .prepare(
          `UPDATE main.research_arena_sessions
           SET state = ?,
               revision = revision + 1,
               tape_cursor = ?,
               halted_at_seq = ?,
               final_ledger_hash = ?,
               standings_json = ?,
               telemetry_json = ?,
               events_json = ?,
               updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(
          session.state,
          session.tapeCursor,
          session.haltedAtSeq,
          session.finalLedgerHash,
          JSON.stringify(session.standings),
          JSON.stringify(session.telemetry),
          JSON.stringify(session.events),
          session.updatedAt,
          session.id,
          expectedRevision,
        );

      if (Number(result.changes ?? 0) === 0) {
        const current = this.getArenaSession(session.id);
        if (!current) {
          throw new ResearchHttpError(
            404,
            'ARENA_NOT_FOUND',
            `Arena 세션을 찾을 수 없습니다(${session.id}).`,
          );
        }
        throw new ResearchHttpError(
          409,
          'REVISION_CONFLICT',
          `expectedRevision(${expectedRevision})이 현재 revision(${current.revision})과 일치하지 않습니다.`,
          { expectedRevision, currentRevision: current.revision },
        );
      }

      return this.getArenaSession(session.id)!;
    });
  }

  getArenaSession(arenaId: string): ResearchArenaSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM main.research_arena_sessions WHERE id = ?')
      .get(arenaId) as Record<string, unknown> | undefined;
    return row ? this.mapArenaRow(row) : null;
  }

  getArenaSessionOrThrow(arenaId: string): ResearchArenaSessionRecord {
    const session = this.getArenaSession(arenaId);
    if (!session) {
      throw new ResearchHttpError(
        404,
        'ARENA_NOT_FOUND',
        `Arena 세션을 찾을 수 없습니다(${arenaId}).`,
      );
    }
    return session;
  }

  listArenaSessions(options: { limit?: number; state?: ArenaSessionState } = {}): ResearchArenaSessionRecord[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows = options.state
      ? (this.db
          .prepare(
            'SELECT * FROM main.research_arena_sessions WHERE state = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
          )
          .all(options.state, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM main.research_arena_sessions ORDER BY created_at DESC, rowid DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapArenaRow(r));
  }

  private insertCandidateRow(candidate: ResearchCandidateRecord): ResearchCandidateRecord {
    this.db
      .prepare(
        `INSERT INTO main.research_candidates (
          id, run_id, genome_id, artifact_hash, eligible, recommended_stage,
          primary_reason, reasons_json, compatible_contract_dto_json, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        candidate.id,
        candidate.runId,
        candidate.genomeId,
        candidate.artifactHash,
        candidate.eligible ? 1 : 0,
        candidate.recommendedStage,
        candidate.primaryReason,
        JSON.stringify(candidate.reasons),
        candidate.compatibleContractDto ? JSON.stringify(candidate.compatibleContractDto) : null,
        JSON.stringify(candidate.evidence),
        candidate.createdAt,
      );
    return this.getCandidate(candidate.id)!;
  }

  /**
   * 불변 승격 후보(Candidate) 레코드를 생성한다.
   */
  insertCandidate(candidate: ResearchCandidateRecord): ResearchCandidateRecord {
    if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(candidate.recommendedStage)) {
      throw new ResearchHttpError(400, 'INVALID_STAGE', '허용되지 않는 추천 승격 단계입니다.');
    }
    return this.insertCandidateRow(candidate);
  }

  /**
   * 단일 연결(`this.db`)의 `BEGIN IMMEDIATE` 쓰기 잠금 하에서 위험 정지 재검사·
   * 최신 누적 시행 수(`totalTrials`) 일치 검증·Candidate INSERT를 원자적으로 결합한다.
   */
  async insertCandidateIfTrialsMatch(params: {
    candidate: ResearchCandidateRecord;
    nBudget: number;
    expectedEffectiveNCumulative: number;
    /** 대상 누적 시행 풀 격리용 데이터셋 패밀리(미지정 시 candidate.runId의 run.datasetFamily 자동 조회). */
    datasetFamily?: DatasetFamily;
    assertNotHalted?: () => void;
    expectedIdentity?: DbFileIdentity | null;
    retry?: AsyncDbWriteRetryOptions;
    signal?: AbortSignal;
  }): Promise<AtomicCandidateInsertResult> {
    if (!(ALLOWED_PROMOTION_STAGES as readonly string[]).includes(params.candidate.recommendedStage)) {
      throw new ResearchHttpError(400, 'INVALID_STAGE', '허용되지 않는 추천 승격 단계입니다.');
    }
    return this.runVerifiedImmediateWriteTx<AtomicCandidateInsertResult>({
      expectedIdentity: params.expectedIdentity,
      retry: params.retry,
      signal: params.signal,
      execute: () => {
        params.assertNotHalted?.();
        const targetFamily =
          params.datasetFamily ?? this.getRun(params.candidate.runId)?.datasetFamily;
        const lockedTotalTrials = this.countCumulativeTrials(targetFamily);
        if (Math.max(params.nBudget, lockedTotalTrials) !== params.expectedEffectiveNCumulative) {
          return {
            commit: false,
            value: { kind: 'drift', lockedTotalTrials },
          };
        }
        const inserted = this.insertCandidateRow(params.candidate);
        return {
          commit: true,
          value: { kind: 'committed', candidate: inserted },
        };
      },
    });
  }

  getCandidate(candidateId: string): ResearchCandidateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM main.research_candidates WHERE id = ?')
      .get(candidateId) as Record<string, unknown> | undefined;
    return row ? this.mapCandidateRow(row) : null;
  }

  listCandidates(options: { limit?: number; eligible?: boolean } = {}): ResearchCandidateRecord[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
    const rows =
      options.eligible !== undefined
        ? (this.db
            .prepare(
              'SELECT * FROM main.research_candidates WHERE eligible = ? ORDER BY created_at DESC, rowid DESC LIMIT ?',
            )
            .all(options.eligible ? 1 : 0, limit) as Array<Record<string, unknown>>)
        : (this.db
            .prepare('SELECT * FROM main.research_candidates ORDER BY created_at DESC, rowid DESC LIMIT ?')
            .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapCandidateRow(r));
  }

  private mapCorporateActionEventRow(row: Record<string, unknown>): CorporateActionEventRecord {
    return mapCorporateActionEventRowStatic(row);
  }

  private mapAndVerifyCorporateActionLedgerVersionRow(
    row: Record<string, unknown>,
  ): CorporateActionLedgerVersionRecord {
    const versionNum = Number(row.version);
    const evRows = this.db
      .prepare(
        'SELECT * FROM main.corporate_action_events WHERE ledger_version <= ? ORDER BY ledger_version ASC, rowid ASC',
      )
      .all(versionNum) as Array<Record<string, unknown>>;
    const eventsUpToVersion = evRows.map((r) => this.mapCorporateActionEventRow(r));
    return verifyAndBuildLedgerVersionRecord(row, eventsUpToVersion);
  }

  /**
   * 최신 기업행위 원장 버전 레코드를 반환한다(미구축 시 `null`, 변조 감지 시 `LEDGER_HASH_MISMATCH` throw).
   */
  getLatestCorporateActionLedgerVersion(): CorporateActionLedgerVersionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM main.corporate_action_ledger_versions ORDER BY version DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;
    if (!row) {
      if (this.countCorporateActionEvents() > 0) {
        throw new ResearchHttpError(
          409,
          'LEDGER_INTEGRITY_ERROR',
          '원장 버전 레코드 없이 고아 기업행위 이벤트가 존재합니다.',
        );
      }
      return null;
    }
    return this.mapAndVerifyCorporateActionLedgerVersionRow(row);
  }

  /**
   * 지정 번호의 기업행위 원장 버전을 반환한다(변조 감지 시 `LEDGER_HASH_MISMATCH` throw).
   */
  getCorporateActionLedgerVersion(version: number): CorporateActionLedgerVersionRecord | null {
    if (!Number.isSafeInteger(version) || version < 1) return null;
    const row = this.db
      .prepare('SELECT * FROM main.corporate_action_ledger_versions WHERE version = ?')
      .get(version) as Record<string, unknown> | undefined;
    return row ? this.mapAndVerifyCorporateActionLedgerVersionRow(row) : null;
  }

  /**
   * 최근 기업행위 원장 버전 목록을 최신순으로 조회한다(변조 감지 시 `LEDGER_HASH_MISMATCH` throw).
   */
  listCorporateActionLedgerVersions(limit = 50): CorporateActionLedgerVersionRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare('SELECT * FROM main.corporate_action_ledger_versions ORDER BY version DESC LIMIT ?')
      .all(safeLimit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAndVerifyCorporateActionLedgerVersionRow(r));
  }

  /**
   * 기업행위 이벤트 목록을 결정론 순서(`code, ex_date, event_id`)로 조회한다.
   */
  listCorporateActionEvents(
    options: {
      code?: string;
      maxLedgerVersion?: number;
      asOf?: string;
      activeOnly?: boolean;
      limit?: number;
    } = {},
  ): CorporateActionEventRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (options.code !== undefined) {
      let cleanCode: string;
      try {
        cleanCode = assertCorporateActionSymbolCode(options.code, 'code');
      } catch (err) {
        throw new ResearchHttpError(
          400,
          'INVALID_CORPORATE_ACTION_CODE',
          err instanceof Error ? err.message : '유효하지 않은 종목코드입니다.',
        );
      }
      clauses.push('code = ?');
      args.push(cleanCode);
    }

    if (options.maxLedgerVersion !== undefined) {
      if (!Number.isSafeInteger(options.maxLedgerVersion) || options.maxLedgerVersion < 1) {
        throw new ResearchHttpError(
          400,
          'INVALID_INPUT',
          'maxLedgerVersion은 1 이상의 정수여야 합니다.',
        );
      }
      clauses.push('ledger_version <= ?');
      args.push(options.maxLedgerVersion);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT * FROM main.corporate_action_events ${whereSql} ORDER BY code ASC, ex_date ASC, event_id ASC`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    const mapped = rows
      .map((r) => this.mapCorporateActionEventRow(r))
      .sort(
        (a, b) =>
          compareAsciiLex(a.code, b.code) ||
          compareAsciiLex(a.exDate, b.exDate) ||
          compareAsciiLex(a.eventId, b.eventId),
      );
    const resolved =
      options.activeOnly || options.asOf !== undefined
        ? resolveActiveCorporateActionEvents(mapped, {
            asOf: options.asOf,
            code: options.code,
            enforceAnnounceLeExDate: true,
          })
        : mapped;

    if (options.limit !== undefined) {
      const cap = Math.max(1, Math.min(2_000, Math.floor(options.limit)));
      return resolved.slice(0, cap);
    }
    return resolved;
  }

  /**
   * 전체 원장 이벤트 총 건수를 반환한다.
   */
  countCorporateActionEvents(): number {
    return Number(
      (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM main.corporate_action_events').get() as {
          cnt: unknown;
        }
      ).cnt ?? 0,
    );
  }

  /**
   * 기업행위 이벤트 및 커버리지·교차검증 리포트를 append-only 트랜잭션으로 멱등 임포트한다.
   * - 동일 `(code, ex_date, event_type, source_doc_sha256)` 재임포트 시 모든 필드가 일치하면 멱등 스킵하고,
   *   단 하나의 필드라도 충돌하면 `409 CORPORATE_ACTION_CONFLICT`로 즉시 거부한다.
   */
  importCorporateActions(
    rawPayload: unknown,
    options: { dryRun?: boolean } = {},
  ): CorporateActionImportResult {
    const parsed = parseStrictCorporateActionImportPayload(rawPayload);
    const dryRun = options.dryRun === true;
    const nowIso = new Date(this.nowFn()).toISOString();

    const evaluateAndPersist = (): CorporateActionImportResult => {
      const latestVersion = this.getLatestCorporateActionLedgerVersion();
      const existingRows = this.db
        .prepare(
          'SELECT * FROM main.corporate_action_events ORDER BY ledger_version ASC, rowid ASC',
        )
        .all() as Array<Record<string, unknown>>;
      const existingEvents = existingRows.map((r) => this.mapCorporateActionEventRow(r));

      const evaluated = evaluateCorporateActionImportAgainstSnapshot(parsed, {
        existingEvents,
        latestVersion,
      });

      if (evaluated.replayed && latestVersion !== null) {
        return {
          dryRun,
          replayed: true,
          insertedCount: 0,
          skippedCount: evaluated.skippedCount,
          activeEventCount: evaluated.activeEventCount,
          totalEventCount: evaluated.combinedEvents.length,
          eventsSha256: latestVersion.eventsSha256,
          ruleVersion: latestVersion.ruleVersion,
          status: latestVersion.status,
          coverage: latestVersion.coverage,
          crossCheckReport: latestVersion.crossCheckReport,
          ledgerVersion: latestVersion,
        };
      }

      if (dryRun) {
        return {
          dryRun: true,
          replayed: false,
          insertedCount: evaluated.newEventsToInsert.length,
          skippedCount: evaluated.skippedCount,
          activeEventCount: evaluated.activeEventCount,
          totalEventCount: evaluated.combinedEvents.length,
          eventsSha256: evaluated.eventsSha256,
          ruleVersion: evaluated.ruleVersion,
          status: evaluated.resolvedStatus,
          coverage: evaluated.mergedCoverage,
          crossCheckReport: evaluated.crossCheckReport,
          ledgerVersion: null,
        };
      }

      const verifiedAt = evaluated.resolvedStatus === 'verified' ? nowIso : null;
      const verRes = this.db
        .prepare(
          `INSERT INTO main.corporate_action_ledger_versions (
            events_sha256, rule_version, coverage_json, status,
            cross_check_report_json, verified_at, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          evaluated.eventsSha256,
          evaluated.ruleVersion,
          JSON.stringify(evaluated.mergedCoverage),
          evaluated.resolvedStatus,
          evaluated.crossCheckReport ? JSON.stringify(evaluated.crossCheckReport) : null,
          verifiedAt,
          nowIso,
        );

      const newVersionNum = Number(verRes.lastInsertRowid);
      const insEventStmt = this.db.prepare(
        `INSERT INTO main.corporate_action_events (
          event_id, code, event_type, announce_date, ex_date,
          ratio_num, ratio_den, ex_base_price, prev_close_ref, cash_amount,
          source_kind, source_url, source_doc_sha256, rule_version,
          supersedes_event_id, ledger_version, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const ev of evaluated.newEventsToInsert) {
        insEventStmt.run(
          ev.eventId,
          ev.code,
          ev.eventType,
          ev.announceDate,
          ev.exDate,
          ev.ratioNum,
          ev.ratioDen,
          ev.exBasePrice ?? null,
          ev.prevCloseRef ?? null,
          ev.cashAmount ?? null,
          ev.sourceKind,
          ev.sourceUrl,
          ev.sourceDocSha256,
          ev.ruleVersion,
          ev.supersedesEventId ?? null,
          newVersionNum,
          nowIso,
        );
      }

      const persistedVersion = this.getCorporateActionLedgerVersion(newVersionNum)!;
      return {
        dryRun: false,
        replayed: false,
        insertedCount: evaluated.newEventsToInsert.length,
        skippedCount: evaluated.skippedCount,
        activeEventCount: evaluated.activeEventCount,
        totalEventCount: evaluated.combinedEvents.length,
        eventsSha256: persistedVersion.eventsSha256,
        ruleVersion: persistedVersion.ruleVersion,
        status: persistedVersion.status,
        coverage: persistedVersion.coverage,
        crossCheckReport: persistedVersion.crossCheckReport,
        ledgerVersion: persistedVersion,
      };
    };

    if (dryRun) {
      return evaluateAndPersist();
    }
    return this.inTransaction(evaluateAndPersist);
  }

  getOverviewCounts(): {
    genomes: number;
    seeds: number;
    runs: number;
    activeRuns: number;
    completedRuns: number;
    trialsCumulative: number;
    trialsCumulativeByFamily: Record<DatasetFamily, number>;
    arenaSessions: number;
    candidates: number;
  } {
    this.reclaimExpiredAndOrphanRuns();
    const countQuery = (sql: string) =>
      Number((this.db.prepare(sql).get() as { cnt: unknown }).cnt ?? 0);
    const trialsCumulativeByFamily = this.countCumulativeTrialsByFamily();
    return {
      genomes: countQuery('SELECT COUNT(*) AS cnt FROM main.research_genomes'),
      seeds: countQuery("SELECT COUNT(*) AS cnt FROM main.research_genomes WHERE lineage_id LIKE 'lin-seed-%'"),
      runs: countQuery('SELECT COUNT(*) AS cnt FROM main.research_runs'),
      activeRuns: countQuery("SELECT COUNT(*) AS cnt FROM main.research_runs WHERE state IN ('queued','running')"),
      completedRuns: countQuery("SELECT COUNT(*) AS cnt FROM main.research_runs WHERE state = 'completed'"),
      trialsCumulative: countQuery('SELECT COUNT(*) AS cnt FROM main.research_trials'),
      trialsCumulativeByFamily,
      arenaSessions: countQuery('SELECT COUNT(*) AS cnt FROM main.research_arena_sessions'),
      candidates: countQuery('SELECT COUNT(*) AS cnt FROM main.research_candidates'),
    };
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeController.abort();
    this.db.close();
  }
}

/**
 * 테스트 계측 전용 `ResearchStore` 생성 헬퍼.
 * 프로덕션 코드에서는 `new ResearchStore(options)`를 사용하고, `DatabaseSync` 레벨
 * `setAuthorizer`·`PRAGMA`·임시 객체 주입이 필요한 단위 테스트에서만 본 헬퍼를 사용한다.
 */
export function createResearchStoreForTesting(
  options: ResearchStoreOptions,
  hooks: ResearchStoreTestHooks = {},
): ResearchStore {
  if (hooks.configureDatabase !== undefined && typeof hooks.configureDatabase !== 'function') {
    throw new TypeError('ResearchStoreTestHooks.configureDatabase는 함수여야 합니다.');
  }
  const {
    researchDbPath,
    workspaceDbPath,
    seedsDir,
    maxConcurrentRuns,
    allowDistinctInMemory,
    leaseOwner,
    queuedOrphanGraceMs,
    now,
  } = options;
  const scopedOptions: ResearchStoreOptions = {
    researchDbPath,
    workspaceDbPath,
    ...(seedsDir !== undefined && { seedsDir }),
    ...(maxConcurrentRuns !== undefined && { maxConcurrentRuns }),
    ...(allowDistinctInMemory !== undefined && { allowDistinctInMemory }),
    ...(leaseOwner !== undefined && { leaseOwner }),
    ...(queuedOrphanGraceMs !== undefined && { queuedOrphanGraceMs }),
    ...(now !== undefined && { now }),
  };
  PENDING_RESEARCH_STORE_TEST_HOOKS.set(
    scopedOptions,
    Object.freeze({ configureDatabase: hooks.configureDatabase }),
  );
  try {
    return new ResearchStore(scopedOptions);
  } finally {
    PENDING_RESEARCH_STORE_TEST_HOOKS.delete(scopedOptions);
  }
}
