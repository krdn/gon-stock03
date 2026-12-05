/**
 * 서버 엔트리(`server/index.ts`), 백업(`server/backup.ts`), 연구 라우트(`server/research/routes.ts`)를 잇는
 * 공용 운영·연구 SQLite 경로 해석기(`M10`).
 */
import {
  ACCOUNT_LEASES_DB_FILENAME,
  RESEARCH_DB_FILENAME,
  WORKSPACE_DB_FILENAME,
  isSameOrInsideNormalizedPath,
  resolveAdjacentResearchDbPath,
  resolveRuntimeDatabasePathsPure,
  type DbPathResolutionFailureCode,
  type ResolvedRuntimeDatabasePaths,
} from './research/db-paths.ts';

export {
  ACCOUNT_LEASES_DB_FILENAME,
  RESEARCH_DB_FILENAME,
  WORKSPACE_DB_FILENAME,
  isSameOrInsideNormalizedPath,
  resolveAdjacentResearchDbPath,
  resolveRuntimeDatabasePathsPure,
  type DbPathResolutionFailureCode,
  type ResolvedRuntimeDatabasePaths,
};

export class DatabasePathConfigError extends Error {
  readonly code: DbPathResolutionFailureCode;

  constructor(code: DbPathResolutionFailureCode, message: string) {
    super(message);
    this.name = 'DatabasePathConfigError';
    this.code = code;
  }
}

export function resolveRuntimeDatabasePathsFromEnv(options: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  explicitDataDir?: string;
  explicitStockDb?: string;
  allowMemoryDb?: boolean;
} = {}): ResolvedRuntimeDatabasePaths {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const rawStockDb =
    options.explicitStockDb !== undefined ? options.explicitStockDb : env.STOCK_DB;
  const rawDataDir =
    options.explicitDataDir !== undefined
      ? options.explicitDataDir
      : env.STOCK_DATA_DIR?.trim() || env.DATA_DIR;

  const outcome = resolveRuntimeDatabasePathsPure({
    cwd,
    rawStockDb,
    rawDataDir,
    allowMemoryDb: options.allowMemoryDb,
  });
  if (!outcome.ok) {
    throw new DatabasePathConfigError(outcome.code, outcome.message);
  }
  return outcome.value;
}
