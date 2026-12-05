/**
 * 서버 엔트리(`server/index.ts`), 연구 서비스(`server/research/routes.ts`), 온라인 백업(`server/backup.ts`)이
 * 공유하는 순수 DB 경로 해석 코어(`M10`).
 *
 * - 연구 서버 경계(`tests/research-boundary.test.ts`)를 100% 준수하기 위해 `node:path`만 사용하며
 *   전역 `process`나 외부 실행·원장 모듈을 일절 참조하지 않는다.
 * - `workspaceDbPath`가 파일 경로일 때 인접 연구 원장(`research.sqlite`)은 항상 `dirname(resolve(workspaceDbPath))`에 위치한다.
 */
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WORKSPACE_DB_FILENAME = 'workspace.sqlite';
export const RESEARCH_DB_FILENAME = 'research.sqlite';
export const ACCOUNT_LEASES_DB_FILENAME = 'account-leases.sqlite';

export interface ResolvedRuntimeDatabasePaths {
  workspaceDbPath: string;
  workspaceDir: string;
  dataDir: string;
  researchDbPath: string;
  isCustomStockDb: boolean;
}

export type DbPathResolutionFailureCode =
  | 'WORKSPACE_DB_MISSING'
  | 'FORBIDDEN_BACKUP_TARGET'
  | 'DB_PATH_CONFIG_CONFLICT';

export type DbPathResolutionOutcome =
  | { ok: true; value: ResolvedRuntimeDatabasePaths }
  | { ok: false; code: DbPathResolutionFailureCode; message: string };

/**
 * 정규화된 경로 구성요소 기준으로 `candidatePath`가 `basePath`와 동일하거나 그 내부 하위 경로인지 판정한다(`M8`).
 * (`..foo`처럼 `..`으로 시작하는 일반 디렉터리/파일명을 상위 경로 `../`로 오판하지 않는다.)
 */
export function isSameOrInsideNormalizedPath(candidatePath: string, basePath: string): boolean {
  const rel = relative(resolve(basePath), resolve(candidatePath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * `workspaceDbPath`로부터 연구 전용 원장(`research.sqlite`) 경로를 결정론적으로 도출한다(`M10`).
 * `server/research/routes.ts`와 `server/backup.ts`가 정확히 이 단일 함수를 공유하여 중첩 커스텀 `STOCK_DB`에서도
 * 항상 동일한 인접 `research.sqlite`를 가리키도록 보장한다.
 */
export function resolveAdjacentResearchDbPath(
  workspaceDbPath: string,
  explicitResearchDbPath?: string,
  baseCwd?: string,
): { researchDbPath: string; usingDefaultInMemory: boolean } {
  if (explicitResearchDbPath !== undefined) {
    return {
      researchDbPath: explicitResearchDbPath,
      usingDefaultInMemory: false,
    };
  }
  if (workspaceDbPath.trim() === ':memory:') {
    return {
      researchDbPath: ':memory:',
      usingDefaultInMemory: true,
    };
  }
  const resolvedWs = baseCwd !== undefined ? resolve(baseCwd, workspaceDbPath) : resolve(workspaceDbPath);
  return {
    researchDbPath: join(dirname(resolvedWs), RESEARCH_DB_FILENAME),
    usingDefaultInMemory: false,
  };
}

/**
 * `STOCK_DB` 및 `STOCK_DATA_DIR`/`DATA_DIR` 입력으로부터 운영 원장·데이터 디렉터리·인접 연구 원장 경로를 해석한다.
 */
export function resolveRuntimeDatabasePathsPure(options: {
  cwd: string;
  rawStockDb?: string;
  rawDataDir?: string;
  allowMemoryDb?: boolean;
}): DbPathResolutionOutcome {
  const { cwd } = options;
  const trimmedStockDb = options.rawStockDb?.trim();
  const trimmedDataDir = options.rawDataDir?.trim();
  const resolvedExplicitDataDir =
    trimmedDataDir && trimmedDataDir.length > 0 ? resolve(cwd, trimmedDataDir) : undefined;

  if (trimmedStockDb === ':memory:') {
    if (!options.allowMemoryDb) {
      return {
        ok: false,
        code: 'WORKSPACE_DB_MISSING',
        message: '인메모리(:memory:) DB 설정에서는 파일 기반 SQLite 백업을 실행할 수 없습니다.',
      };
    }
    const baseDir = resolvedExplicitDataDir ?? resolve(cwd, '.local');
    return {
      ok: true,
      value: {
        workspaceDbPath: ':memory:',
        workspaceDir: baseDir,
        dataDir: baseDir,
        researchDbPath: join(baseDir, RESEARCH_DB_FILENAME),
        isCustomStockDb: false,
      },
    };
  }

  if (trimmedStockDb && trimmedStockDb.length > 0) {
    const resolvedStockDb = resolve(cwd, trimmedStockDb);
    const stockDbParent = dirname(resolvedStockDb);
    const stockDbBase = basename(resolvedStockDb);

    if (stockDbBase === ACCOUNT_LEASES_DB_FILENAME) {
      return {
        ok: false,
        code: 'FORBIDDEN_BACKUP_TARGET',
        message: `계좌 배타 점유 원장(${ACCOUNT_LEASES_DB_FILENAME})은 STOCK_DB 원장으로 사용할 수 없습니다.`,
      };
    }
    if (stockDbBase === RESEARCH_DB_FILENAME) {
      return {
        ok: false,
        code: 'DB_PATH_CONFIG_CONFLICT',
        message: `연구 전용 DB(${RESEARCH_DB_FILENAME})는 운영 STOCK_DB 원장으로 지정할 수 없습니다.`,
      };
    }
    if (
      resolvedExplicitDataDir &&
      !isSameOrInsideNormalizedPath(resolvedStockDb, resolvedExplicitDataDir)
    ) {
      return {
        ok: false,
        code: 'DB_PATH_CONFIG_CONFLICT',
        message: `STOCK_DB(${resolvedStockDb})의 경로가 DATA_DIR(${resolvedExplicitDataDir}) 외부에 위치하여 설정이 충돌합니다.`,
      };
    }

    const { researchDbPath } = resolveAdjacentResearchDbPath(resolvedStockDb);
    return {
      ok: true,
      value: {
        workspaceDbPath: resolvedStockDb,
        workspaceDir: stockDbParent,
        dataDir: resolvedExplicitDataDir ?? stockDbParent,
        researchDbPath,
        isCustomStockDb: stockDbBase !== WORKSPACE_DB_FILENAME,
      },
    };
  }

  const effectiveDataDir = resolvedExplicitDataDir ?? resolve(cwd, '.local');
  const defaultWorkspaceDbPath = join(effectiveDataDir, WORKSPACE_DB_FILENAME);
  const { researchDbPath } = resolveAdjacentResearchDbPath(defaultWorkspaceDbPath);
  return {
    ok: true,
    value: {
      workspaceDbPath: defaultWorkspaceDbPath,
      workspaceDir: effectiveDataDir,
      dataDir: effectiveDataDir,
      researchDbPath,
      isCustomStockDb: false,
    },
  };
}
