/**
 * Ablation 콜드 스타트 순수 읽기 전용 조회(`server/research/ablation-db.ts`).
 * - 쓰기 CAS 및 승격 누적 시행 수 원자 검증은 `ResearchStore` 단일 연결(`research-store.ts`)로 통합되었다.
 * - 본 모듈은 lazy mount에서 `ResearchStore`가 아직 열리지 않은 콜드 스타트 `GET /api/research/ablation/:genomeId`
 *   경로 전용으로, DB 파일 미생성·시드 미INSERT·사이드카(`-wal`/`-shm`/`-journal`) 0개 생성·`0555` 읽기 전용 디렉터리
 *   조회 계약을 보장한다:
 *   1) 매 시도마다 `lstatSync`로 사이드카 부재 여부를 판정하고, 사이드카가 없으면 `?immutable=1` 읽기 전용 URI로
 *      `-wal`/`-shm` 생성 없이 조회한다.
 *   2) 읽기 중 변경 감지 시 제한 루프(기본 3회)로 사이드카 존재 여부를 재판정해 본체만 남았으면 다시
 *      `?immutable=1`로 재시도하고, 실제 활성 사이드카가 있을 때만 일반 `readOnly: true`로 조회한다.
 *   3) 제한 횟수 내 안정 스냅샷 미확보 시 사이드카 생성 없이 `503 DB_SNAPSHOT_UNSTABLE` + `Retry-After`를 반환한다.
 *   4) raw `fs.openSync`/`fs.closeSync`/`fs.fstatSync`를 일절 호출하지 않아 Linux POSIX `fcntl` 잠금을 보존한다.
 */
import {
  existsSync,
  lstatSync,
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
  assertDbAndSidecarsSafe,
  assertSupportedSqliteDbPathInput,
  escapeSqliteIdentifier,
  parseStoredAblationRecord,
  parseStoredGuardrailEvidenceOrNull,
  toSqliteAsciiLower,
} from './research-store.ts';
import { ResearchHttpError } from './types.ts';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEEDS_DIR = path.resolve(MODULE_DIR, '..', '..', 'rsi', 'seeds');
const DB_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export const DEFAULT_COLD_IMMUTABLE_MAX_ATTEMPTS = 3;
export const DEFAULT_COLD_READ_RETRY_AFTER_SEC = 1;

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

function areSidecarsAbsent(absPath: string): boolean {
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    if (lstatSync(`${absPath}${suffix}`, { throwIfNoEntry: false }) !== undefined) {
      return false;
    }
  }
  return true;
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
    const tableRows = db
      .prepare(
        "SELECT name AS name FROM main.sqlite_master WHERE type = 'table' AND name = 'research_genomes' COLLATE NOCASE",
      )
      .all() as Array<{ name?: unknown }>;
    const matchedTables = tableRows.filter(
      (r): r is { name: string } =>
        typeof r.name === 'string' && toSqliteAsciiLower(r.name) === 'research_genomes',
    );

    if (matchedTables.length === 0) {
      return { tableExists: false, lookup: { found: false, genomeId } };
    }
    if (matchedTables.length > 1) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA',
        'research_genomes 테이블 식별자가 중복되어 콜드 조회를 수행할 수 없습니다.',
      );
    }

    const escTable = escapeSqliteIdentifier(matchedTables[0].name);
    const pragmaCols = db.prepare(`PRAGMA main.table_info("${escTable}")`).all() as Array<{
      name?: unknown;
    }>;
    const colMap = new Map<string, string>();
    for (const col of pragmaCols) {
      if (typeof col.name === 'string') {
        const lower = toSqliteAsciiLower(col.name);
        if (!colMap.has(lower)) {
          colMap.set(lower, col.name);
        }
      }
    }

    const genomeIdCol = colMap.get('genome_id');
    const ablationCol = colMap.get('ablation_json');
    if (!genomeIdCol || !ablationCol) {
      throw new ResearchHttpError(
        500,
        'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA',
        'research_genomes 테이블에 필수 컬럼(genome_id, ablation_json)이 누락되어 콜드 조회를 수행할 수 없습니다.',
      );
    }

    const guardrailCol = colMap.get('guardrail_evidence_json');
    const escGenomeId = escapeSqliteIdentifier(genomeIdCol);
    const escAblation = escapeSqliteIdentifier(ablationCol);
    const guardrailSelectExpr = guardrailCol
      ? `"${escapeSqliteIdentifier(guardrailCol)}" AS guardrail_evidence_json`
      : 'NULL AS guardrail_evidence_json';

    const row = db
      .prepare(
        `SELECT "${escGenomeId}" AS genome_id, "${escAblation}" AS ablation_json, ${guardrailSelectExpr} FROM main."${escTable}" WHERE "${escGenomeId}" = ?`,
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
        ablation: parseStoredAblationRecord(row.ablation_json),
        guardrailEvidence:
          parseStoredGuardrailEvidenceOrNull(row.guardrail_evidence_json) ?? [],
      },
    };
  } finally {
    db.close();
  }
}

/**
 * 미초기화 lazy mount에서 `GET /api/research/ablation/:genomeId`를 DB 쓰기·생성·복구·사이드카 생성 0건으로 조회한다.
 * - 매 시도마다 `lstatSync`로 `-wal`/`-shm`/`-journal` 사이드카 부재 여부를 판정한다.
 * - 사이드카가 없는 정상 종료 WAL DB는 `?immutable=1` URI로 열어 쓰기 가능 디렉터리와 `0555` 읽기 전용 디렉터리
 *   모두에서 사이드카를 전혀 생성하지 않고 조회한다.
 * - 읽기 직후 나노초 `lstatSync` + 사이드카 부재를 재검증하고, 변경이 감지되면 제한 루프(기본 3회) 내에서
 *   사이드카 상태를 재판정한다: 본체만 남았으면 다시 `?immutable=1`로 재시도(`-wal`/`-shm` 생성 0건),
 *   실제 활성 사이드카가 있을 때만 일반 `readOnly: true`로 조회한다.
 * - 제한 횟수 내 안정 스냅샷을 얻지 못하면 사이드카를 만들지 않고 `503 DB_SNAPSHOT_UNSTABLE` + `Retry-After`를 던진다.
 */
export function lookupGenomeAblationColdReadOnly(params: {
  researchDbPath: string;
  workspaceDbPath?: string;
  genomeId: string;
  seedsDir?: string;
  maxAttempts?: number;
  afterImmutableReadHook?: (attempt: number) => void;
}): ColdAblationLookupResult {
  assertSupportedSqliteDbPathInput(params.researchDbPath, 'researchDbPath');
  if (params.workspaceDbPath !== undefined && params.workspaceDbPath.trim().length > 0) {
    assertSupportedSqliteDbPathInput(params.workspaceDbPath, 'workspaceDbPath');
  }
  const trimmedPath = params.researchDbPath.trim();
  const isFileDb = trimmedPath !== ':memory:';
  const maxAttempts = Math.max(
    1,
    Math.floor(params.maxAttempts ?? DEFAULT_COLD_IMMUTABLE_MAX_ATTEMPTS),
  );

  if (isFileDb) {
    const absPath = path.resolve(trimmedPath);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      assertDbAndSidecarsSafe(absPath, params.workspaceDbPath);

      const beforeStat = lstatSync(absPath, { throwIfNoEntry: false, bigint: true });
      if (!beforeStat) {
        break;
      }

      if (areSidecarsAbsent(absPath)) {
        const immutableUri = `${pathToFileURL(absPath).href}?immutable=1`;
        let immRes: { tableExists: boolean; lookup: ColdAblationLookupResult } | null = null;
        let readErr: unknown = null;
        try {
          immRes = queryGenomeAblationFromReadOnlyDb(immutableUri, params.genomeId);
        } catch (err) {
          readErr = err;
        }

        params.afterImmutableReadHook?.(attempt);

        const afterStat = lstatSync(absPath, { throwIfNoEntry: false, bigint: true });
        const sidecarFreeAfter = areSidecarsAbsent(absPath);
        const unchanged =
          afterStat !== undefined &&
          !afterStat.isSymbolicLink() &&
          afterStat.isFile() &&
          afterStat.dev === beforeStat.dev &&
          afterStat.ino === beforeStat.ino &&
          afterStat.size === beforeStat.size &&
          afterStat.mtimeNs === beforeStat.mtimeNs &&
          afterStat.ctimeNs === beforeStat.ctimeNs &&
          sidecarFreeAfter;

        if (readErr !== null) {
          if (unchanged) {
            throw readErr;
          }
          // 동시 변경으로 인한 immutable 읽기 실패 → 아래 재판정/재시도 흐름으로 수렴
        } else if (unchanged && immRes !== null) {
          if (immRes.tableExists) {
            return immRes.lookup;
          }
          // 빈 파일 등 테이블 미생성 시 시드 메타 폴백
          break;
        }

        if (attempt < maxAttempts) {
          continue;
        }

        // 최종 회차에서도 변경됨: 실제 활성 사이드카가 생긴 경우에만 일반 readOnly: true로 1회 조회
        assertDbAndSidecarsSafe(absPath, params.workspaceDbPath);
        if (!areSidecarsAbsent(absPath)) {
          const finalStat = lstatSync(absPath, { throwIfNoEntry: false });
          if (finalStat && !finalStat.isSymbolicLink() && finalStat.isFile()) {
            const activeRes = queryGenomeAblationFromReadOnlyDb(absPath, params.genomeId);
            if (activeRes.tableExists) {
              return activeRes.lookup;
            }
          }
          break;
        }

        // 사이드카가 없는 상태에서 연속 변경됨 → 사이드카 생성 없이 재시도 가능한 503 + Retry-After 반환
        throw new ResearchHttpError(
          503,
          'DB_SNAPSHOT_UNSTABLE',
          '연구 DB 스냅샷이 동시 변경되어 일관된 콜드 읽기 결과를 얻지 못했습니다. 잠시 후 다시 시도하세요.',
          {
            retryAfterSec: DEFAULT_COLD_READ_RETRY_AFTER_SEC,
            attempts: maxAttempts,
          },
        );
      } else {
        // 이미 `-wal`/`-shm`/`-journal`이 존재하는 실제 활성 DB: 최신 커밋까지 일반 readOnly 조회
        const activeRes = queryGenomeAblationFromReadOnlyDb(absPath, params.genomeId);
        if (activeRes.tableExists) {
          return activeRes.lookup;
        }
        break;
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
