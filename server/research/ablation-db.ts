/**
 * Ablation 콜드 스타트 순수 읽기 전용 조회(M1) 및 원자적 SQL CAS 저장(M2) 헬퍼(`server/research/ablation-db.ts`).
 * - `research-store.ts`를 수정하지 않고 파일 기반 `research.sqlite`에 대해:
 *   1) 미초기화 lazy mount에서 DB 파일 미존재 시 디스크 생성·시드 INSERT·중단 run 복구 없이 시드 메타만 순수 조회한다.
 *   2) DB 파일 기존재 시 `DatabaseSync(dbPath, { readOnly: true })`로 `research_genomes`만 조회하고 즉시 닫는다.
 *   3) Ablation 영속화 시 `BEGIN IMMEDIATE` 트랜잭션 내 `WHERE genome_id = ? AND ablation_json IS NULL`
 *      원자적 CAS UPDATE를 수행해 동시 커밋(sentinel 등) 덮어쓰기를 원천 차단한다.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { compareAsciiLex } from '../../shared/quant/corporate-actions.ts';
import { validateStrategyGenome } from '../../shared/quant/genome.ts';
import type { AblationReport, GuardrailEvidence } from '../../shared/quant/types.ts';
import type { ResearchStore } from './research-store.ts';
import { ResearchHttpError } from './types.ts';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEEDS_DIR = path.resolve(MODULE_DIR, '..', '..', 'rsi', 'seeds');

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

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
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

/**
 * 미초기화 lazy mount에서 `GET /api/research/ablation/:genomeId`를 DB 쓰기·생성·복구 0건으로 조회한다.
 */
export function lookupGenomeAblationColdReadOnly(params: {
  researchDbPath: string;
  genomeId: string;
  seedsDir?: string;
}): ColdAblationLookupResult {
  const trimmedPath = params.researchDbPath.trim();
  const isFileDb = trimmedPath !== ':memory:';

  if (isFileDb && existsSync(trimmedPath)) {
    const db = new DatabaseSync(trimmedPath, { readOnly: true });
    try {
      const tableRow = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'research_genomes'",
        )
        .get() as { name?: unknown } | undefined;

      if (tableRow && tableRow.name === 'research_genomes') {
        const row = db
          .prepare(
            'SELECT genome_id, ablation_json, guardrail_evidence_json FROM research_genomes WHERE genome_id = ?',
          )
          .get(params.genomeId) as
          | {
              genome_id?: unknown;
              ablation_json?: unknown;
              guardrail_evidence_json?: unknown;
            }
          | undefined;

        if (!row) {
          return { found: false, genomeId: params.genomeId };
        }

        return {
          found: true,
          genomeId: String(row.genome_id ?? params.genomeId),
          ablation: parseJsonOrNull<AblationReport>(row.ablation_json),
          guardrailEvidence:
            parseJsonOrNull<GuardrailEvidence[]>(row.guardrail_evidence_json) ?? [],
        };
      }
      // 빈 DB 파일 등 `research_genomes` 테이블 미생성 상태는 시드 메타 순수 조회로 폴백
    } finally {
      db.close();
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
 * `BEGIN IMMEDIATE` 트랜잭션 내 `WHERE genome_id = ? AND ablation_json IS NULL` 원자적 CAS UPDATE를 수행한다.
 * - 파일 기반 DB: 별도 커넥션(`PRAGMA busy_timeout = 5000`)으로 원자적 CAS를 보장한다.
 *   `changes === 0`이면 타 커넥션/워커가 먼저 커밋한 기존 `ablation_json`을 덮어쓰지 않고 반환한다.
 * - `:memory:` DB: 단일 프로세스 내 동일 스레드에서 `getGenome` + `saveGenomeAblation`으로 조건부 갱신한다.
 */
export function saveGenomeAblationAtomicCas(params: {
  store: ResearchStore;
  genomeId: string;
  ablation: AblationReport;
  beforeCommitHook?: (genomeId: string) => void;
}): AtomicAblationCasResult {
  if (params.store.isClosed()) {
    return { persisted: false, existingAblation: null };
  }

  params.beforeCommitHook?.(params.genomeId);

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

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE;');
    try {
      const now = new Date().toISOString();
      const updateResult = db
        .prepare(
          'UPDATE research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ? AND ablation_json IS NULL',
        )
        .run(JSON.stringify(params.ablation), now, params.genomeId);

      if (Number(updateResult.changes ?? 0) === 1) {
        db.exec('COMMIT;');
        return { persisted: true, existingAblation: null };
      }

      const existingRow = db
        .prepare('SELECT ablation_json FROM research_genomes WHERE genome_id = ?')
        .get(params.genomeId) as { ablation_json?: unknown } | undefined;
      db.exec('COMMIT;');
      return {
        persisted: false,
        existingAblation: parseJsonOrNull<AblationReport>(existingRow?.ablation_json),
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // 롤백 중 이중 예외 무시
      }
      throw err;
    }
  } finally {
    db.close();
  }
}
