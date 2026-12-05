/**
 * Ablation 콜드 스타트 순수 읽기 전용 조회(R3-M1), 비차단 async SQLite 쓰기 재시도(R3-M2),
 * DB 파일 식별자(`dev`/`ino`)·심볼릭 링크·빈 파일 생성 차단 검증(R3-M3) 공통 헬퍼(`server/research/ablation-db.ts`).
 * - `research-store.ts`를 수정하지 않고 파일 기반 `research.sqlite`에 대해:
 *   1) 콜드 스타트 `GET`: 사이드카 부재 시 `?immutable=1` 읽기 전용 URI로 `-wal`/`-shm` 생성 없이
 *      `0555` 읽기 전용 디렉터리에서도 조회하며, 읽기 직후 `stat`+사이드카 미존재 재검증 실패 시
 *      활성 WAL `readOnly: true`로 1회 안전 재시도한다.
 *   2) 파일 쓰기 재오픈: `O_RDWR | O_NOFOLLOW` + `fstatSync`로 미존재·심볼릭 링크·`dev`/`ino` 교체·
 *      물리 격리 대상 충돌을 선차단하고 `?mode=rw` URI로 빈 파일 생성을 원천 봉쇄한다.
 *   3) 잠금 경합 처리: `PRAGMA busy_timeout = 0` 즉시 try-lock + 이벤트 루프를 해방하는 async
 *      지수 백오프 재시도 루프를 사용하며 예산 소진 시 `503 DB_BUSY` + `Retry-After`를 반환한다.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compareAsciiLex } from '../../shared/quant/corporate-actions.ts';
import { validateStrategyGenome } from '../../shared/quant/genome.ts';
import type { AblationReport, GuardrailEvidence } from '../../shared/quant/types.ts';
import {
  assertIsolatedResearchDbPath,
  type ResearchStore,
} from './research-store.ts';
import { ResearchHttpError } from './types.ts';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEEDS_DIR = path.resolve(MODULE_DIR, '..', '..', 'rsi', 'seeds');
const DB_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export const DEFAULT_DB_BUSY_RETRY_BUDGET_MS = 1_500;
export const DEFAULT_DB_BUSY_INITIAL_BACKOFF_MS = 10;
export const DEFAULT_DB_BUSY_MAX_BACKOFF_MS = 120;
export const DEFAULT_DB_BUSY_RETRY_AFTER_SEC = 2;

export interface DbFileIdentity {
  readonly absPath: string;
  readonly dev: number | bigint;
  readonly ino: number | bigint;
}

export type ColdAblationLookupResult =
  | {
      found: true;
      genomeId: string;
      ablation: AblationReport | null;
      guardrailEvidence: GuardrailEvidence[];
    }
  | {
      found: false;
      genomeId: string;
    };

export interface AtomicAblationCasResult {
  persisted: boolean;
  existingAblation: AblationReport | null;
}

export interface AsyncDbWriteRetryOptions {
  retryBudgetMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  retryAfterSec?: number;
}

/** ResearchStore 인스턴스별 최초 기준 DB 파일 식별자(`dev`/`ino`) 레지스트리. */
const storeDbIdentityMap = new WeakMap<ResearchStore, DbFileIdentity>();

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
}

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
 * 지정 파일 경로의 현재 `{ absPath, dev, ino }` 식별자를 캡처한다(심볼릭 링크/비정규 파일이면 null).
 */
export function captureDbFileIdentity(dbPath: string): DbFileIdentity | null {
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
 * `ResearchStore` 생성 직후 기준 DB 파일 식별자(`dev`/`ino`)를 기록한다.
 */
export function registerStoreDbIdentity(store: ResearchStore): DbFileIdentity | null {
  if (store.researchDbPath === ':memory:') return null;
  const existing = storeDbIdentityMap.get(store);
  if (existing) return existing;
  const captured = captureDbFileIdentity(store.researchDbPath);
  if (captured) {
    storeDbIdentityMap.set(store, captured);
  }
  return captured;
}

/**
 * `ResearchStore`의 기준 DB 파일 식별자를 조회(미등록 시 최초 1회 캡처)한다.
 */
export function getStoreDbIdentity(store: ResearchStore): DbFileIdentity | null {
  if (store.researchDbPath === ':memory:') return null;
  return storeDbIdentityMap.get(store) ?? registerStoreDbIdentity(store);
}

/**
 * DB 본체 및 사이드카(`-wal`, `-shm`, `-journal`)의 심볼릭 링크·비정규 파일·물리 격리 위반을 검증한다.
 */
export function assertDbAndSidecarsSafe(absPath: string, workspaceDbPath?: string): void {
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
  for (const suffix of DB_SIDECAR_SUFFIXES) {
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
 * `O_RDWR | O_NOFOLLOW` + `fstatSync`로 쓰기 재오픈 직전 파일 존재·비심볼릭·`dev`/`ino` 일치·물리 격리를 검증한다.
 * - 파일이 삭제된 경우 빈 파일을 절대 생성하지 않고 `DB_FILE_MISSING`으로 즉시 거절한다.
 */
export function verifyDbFileForWriteOpen(params: {
  absPath: string;
  workspaceDbPath?: string;
  expectedIdentity: DbFileIdentity | null;
}): DbFileIdentity {
  const { absPath, workspaceDbPath, expectedIdentity } = params;
  assertDbAndSidecarsSafe(absPath, workspaceDbPath);

  const openFlags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(absPath, openFlags);
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === 'ENOENT') {
      throw new ResearchHttpError(
        409,
        'DB_FILE_MISSING',
        '연구 DB 파일이 존재하지 않아 쓰기 재오픈을 중단했습니다.',
      );
    }
    if (code === 'ELOOP') {
      throw new ResearchHttpError(
        409,
        'INVALID_DB_PATH',
        '심볼릭 링크 경로로는 연구 DB를 열 수 없습니다.',
      );
    }
    throw new ResearchHttpError(
      500,
      'DB_OPEN_FAILED',
      `연구 DB 파일 검증 열기에 실패했습니다: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new ResearchHttpError(
        409,
        'INVALID_DB_PATH',
        '연구 DB 경로가 정규 파일이 아닙니다.',
      );
    }
    if (
      expectedIdentity !== null &&
      (fst.dev !== expectedIdentity.dev || fst.ino !== expectedIdentity.ino)
    ) {
      throw new ResearchHttpError(
        409,
        'DB_IDENTITY_MISMATCH',
        '연구 DB 파일 식별자(dev/ino)가 초기 기준과 불일치하여 쓰기를 거부했습니다.',
      );
    }
    if (workspaceDbPath && workspaceDbPath.trim() !== ':memory:') {
      const wsStat = lstatSync(path.resolve(workspaceDbPath.trim()), { throwIfNoEntry: false });
      if (wsStat && wsStat.dev === fst.dev && wsStat.ino === fst.ino) {
        throw new ResearchHttpError(
          409,
          'FORBIDDEN_SHARED_WORKSPACE_DB',
          '연구 DB 파일이 운영 workspace DB와 동일한 inode를 가리킵니다.',
        );
      }
    }
    return { absPath, dev: fst.dev, ino: fst.ino };
  } finally {
    closeSync(fd);
  }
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

/**
 * 파일 기반 `research.sqlite`에 대해:
 * 1) `O_NOFOLLOW`·`dev`/`ino`·물리 격리 검증 및 `?mode=rw`(빈 파일 생성 차단) 오픈,
 * 2) `PRAGMA busy_timeout = 0` 즉시 try-lock `BEGIN IMMEDIATE`,
 * 3) 잠금 경합(`SQLITE_BUSY`/`SQLITE_LOCKED`) 시 커넥션을 닫고 이벤트 루프에 제어를 돌려주는
 *    async 지수 백오프 재시도(예산 소진 시 `503 DB_BUSY` + `Retry-After`)
 * 를 일관 수행한다.
 */
export async function runVerifiedImmediateWriteTx<T>(params: {
  dbPath: string;
  workspaceDbPath?: string;
  expectedIdentity: DbFileIdentity | null;
  retry?: AsyncDbWriteRetryOptions;
  execute: (db: DatabaseSync) => { commit: boolean; value: T };
}): Promise<T> {
  const absPath = path.resolve(params.dbPath.trim());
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

  while (true) {
    const verified = verifyDbFileForWriteOpen({
      absPath,
      workspaceDbPath: params.workspaceDbPath,
      expectedIdentity: params.expectedIdentity,
    });
    const rwUri = `${pathToFileURL(absPath).href}?mode=rw`;

    let db: DatabaseSync | null = null;
    let txStarted = false;
    try {
      db = new DatabaseSync(rwUri);
      db.exec('PRAGMA busy_timeout = 0;');
      db.exec('PRAGMA foreign_keys = ON;');
      db.exec('BEGIN IMMEDIATE;');
      txStarted = true;

      assertPathMatchesVerifiedIdentity(absPath, verified, params.workspaceDbPath);

      const outcome = params.execute(db);
      if (outcome.commit) {
        db.exec('COMMIT;');
        txStarted = false;
      } else {
        db.exec('ROLLBACK;');
        txStarted = false;
      }
      return outcome.value;
    } catch (err) {
      if (db && txStarted) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // 롤백 중 이중 예외 무시
        }
        txStarted = false;
      }

      if (isSqliteBusyError(err)) {
        if (db) {
          try {
            db.close();
          } catch {
            // 닫기 예외 무시
          }
          db = null;
        }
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
        const waitMs = Math.min(remainingMs, backoffMs + jitter);
        backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
        await sleepAsync(waitMs);
        continue;
      }

      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // 닫기 예외 무시
        }
      }
    }
  }
}

/**
 * `rsi/seeds/*.json`에서 시드 게놈 ID 집합을 순수 읽기 전용으로 로드한다.
 * DB 파일 생성이나 쓰기를 전혀 수행하지 않으며, 손상된 시드 파일은 `ResearchStore`와 동일하게 503을 던진다.
 */
export function readFrozenSeedGenomeIdsReadOnly(seedsDir?: string): ReadonlySet<string> {
  const targetDir = seedsDir ?? DEFAULT_SEEDS_DIR;
  const ids = new Set<string>();
  if (!existsSync(targetDir)) return ids;

  let files: string[];
  try {
    files = readdirSync(targetDir)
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

  for (const fileName of files) {
    const fullPath = path.join(targetDir, fileName);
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

    ids.add(validated.genome.id);
  }

  return ids;
}

function queryGenomeAblationFromReadOnlyDb(
  openTarget: string,
  genomeId: string,
): { tableExists: boolean; lookup: ColdAblationLookupResult } {
  const db = new DatabaseSync(openTarget, { readOnly: true });
  try {
    const tableRow = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'research_genomes'",
      )
      .get() as { name?: unknown } | undefined;

    if (!tableRow || tableRow.name !== 'research_genomes') {
      return { tableExists: false, lookup: { found: false, genomeId } };
    }

    const row = db
      .prepare(
        'SELECT genome_id, ablation_json, guardrail_evidence_json FROM research_genomes WHERE genome_id = ?',
      )
      .get(genomeId) as
      | {
          genome_id?: unknown;
          ablation_json?: unknown;
          guardrail_evidence_json?: unknown;
        }
      | undefined;

    if (!row) {
      return { tableExists: true, lookup: { found: false, genomeId } };
    }

    return {
      tableExists: true,
      lookup: {
        found: true,
        genomeId: String(row.genome_id ?? genomeId),
        ablation: parseJsonOrNull<AblationReport>(row.ablation_json),
        guardrailEvidence:
          parseJsonOrNull<GuardrailEvidence[]>(row.guardrail_evidence_json) ?? [],
      },
    };
  } finally {
    db.close();
  }
}

function areSidecarsAbsent(absPath: string): boolean {
  return (
    !existsSync(`${absPath}-wal`) &&
    !existsSync(`${absPath}-shm`) &&
    !existsSync(`${absPath}-journal`)
  );
}

/**
 * 미초기화 lazy mount에서 `GET /api/research/ablation/:genomeId`를 DB 쓰기·생성·복구·사이드카 생성 0건으로 조회한다.
 * - 사이드카(`-wal`/`-shm`/`-journal`)가 없는 정상 종료 WAL DB는 `?immutable=1` URI로 열어
 *   쓰기 가능 디렉터리와 `0555` 읽기 전용 디렉터리 모두에서 사이드카를 전혀 생성하지 않고 조회한다.
 * - 조회 직후 `stat` + 사이드카 부재를 재검증해, 도중 writer가 DB를 변경했으면 결과를 폐기하고
 *   활성 WAL `readOnly: true` 조회로 1회 안전 재시도한다.
 */
export function lookupGenomeAblationColdReadOnly(params: {
  researchDbPath: string;
  workspaceDbPath?: string;
  genomeId: string;
  seedsDir?: string;
}): ColdAblationLookupResult {
  const trimmedPath = params.researchDbPath.trim();
  const isFileDb = trimmedPath !== ':memory:';

  if (isFileDb) {
    const absPath = path.resolve(trimmedPath);
    assertDbAndSidecarsSafe(absPath, params.workspaceDbPath);

    const beforeStat = lstatSync(absPath, { throwIfNoEntry: false });
    if (beforeStat) {
      const sidecarFreeBefore = areSidecarsAbsent(absPath);

      if (sidecarFreeBefore) {
        const immutableUri = `${pathToFileURL(absPath).href}?immutable=1`;
        const immRes = queryGenomeAblationFromReadOnlyDb(immutableUri, params.genomeId);

        const afterStat = lstatSync(absPath, { throwIfNoEntry: false });
        const sidecarFreeAfter = areSidecarsAbsent(absPath);
        const unchanged =
          afterStat !== undefined &&
          !afterStat.isSymbolicLink() &&
          afterStat.isFile() &&
          afterStat.dev === beforeStat.dev &&
          afterStat.ino === beforeStat.ino &&
          afterStat.size === beforeStat.size &&
          afterStat.mtimeMs === beforeStat.mtimeMs &&
          sidecarFreeAfter;

        if (unchanged) {
          if (immRes.tableExists) {
            return immRes.lookup;
          }
          // 빈 파일 등 테이블 미생성 시 시드 메타 폴백
        } else {
          // 읽는 도중 writer가 DB를 변경하거나 사이드카를 생성함 → 결과 폐기 후 활성 WAL 1회 안전 재시도
          assertDbAndSidecarsSafe(absPath, params.workspaceDbPath);
          if (existsSync(absPath)) {
            const activeRes = queryGenomeAblationFromReadOnlyDb(absPath, params.genomeId);
            if (activeRes.tableExists) {
              return activeRes.lookup;
            }
          }
        }
      } else {
        // 이미 `-wal`/`-shm`이 존재하는 활성 WAL DB: 최신 커밋까지 일반 readOnly 조회
        const activeRes = queryGenomeAblationFromReadOnlyDb(absPath, params.genomeId);
        if (activeRes.tableExists) {
          return activeRes.lookup;
        }
      }
    }
  }

  // DB 파일 미존재 또는 미초기화 `:memory:` → 디스크 파일 생성 없이 시드 메타만 조회
  const seedIds = readFrozenSeedGenomeIdsReadOnly(params.seedsDir);
  if (seedIds.has(params.genomeId)) {
    return {
      found: true,
      genomeId: params.genomeId,
      ablation: null,
      guardrailEvidence: [],
    };
  }
  return { found: false, genomeId: params.genomeId };
}

/**
 * 비차단 async 재시도(`PRAGMA busy_timeout = 0`) + 파일 식별자(`dev`/`ino`)·심볼릭 링크 검증 하에
 * `BEGIN IMMEDIATE` 내 `WHERE genome_id = ? AND ablation_json IS NULL` 원자적 CAS UPDATE를 수행한다.
 */
export async function saveGenomeAblationAtomicCas(params: {
  store: ResearchStore;
  genomeId: string;
  ablation: AblationReport;
  expectedIdentity?: DbFileIdentity | null;
  retry?: AsyncDbWriteRetryOptions;
  beforeCommitHook?: (genomeId: string) => void | Promise<void>;
}): Promise<AtomicAblationCasResult> {
  if (params.store.isClosed()) {
    return { persisted: false, existingAblation: null };
  }

  if (params.beforeCommitHook) {
    await params.beforeCommitHook(params.genomeId);
  }

  if (params.store.isClosed()) {
    return { persisted: false, existingAblation: null };
  }

  const dbPath = params.store.researchDbPath;
  if (dbPath === ':memory:') {
    const latest = params.store.getGenome(params.genomeId);
    if (latest !== null && latest.ablation === null) {
      params.store.saveGenomeAblation(params.genomeId, params.ablation);
      return { persisted: true, existingAblation: null };
    }
    return { persisted: false, existingAblation: latest?.ablation ?? null };
  }

  const expectedIdentity =
    params.expectedIdentity !== undefined
      ? params.expectedIdentity
      : getStoreDbIdentity(params.store);

  return runVerifiedImmediateWriteTx<AtomicAblationCasResult>({
    dbPath,
    workspaceDbPath: params.store.workspaceDbPath,
    expectedIdentity,
    retry: params.retry,
    execute: (db) => {
      const now = new Date().toISOString();
      const updateResult = db
        .prepare(
          'UPDATE research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ? AND ablation_json IS NULL',
        )
        .run(JSON.stringify(params.ablation), now, params.genomeId);

      if (Number(updateResult.changes ?? 0) === 1) {
        return {
          commit: true,
          value: { persisted: true, existingAblation: null },
        };
      }

      const existingRow = db
        .prepare('SELECT ablation_json FROM research_genomes WHERE genome_id = ?')
        .get(params.genomeId) as { ablation_json?: unknown } | undefined;
      return {
        commit: true,
        value: {
          persisted: false,
          existingAblation: parseJsonOrNull<AblationReport>(existingRow?.ablation_json),
        },
      };
    },
  });
}
