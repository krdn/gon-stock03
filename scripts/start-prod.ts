/**
 * 프로덕션 전용 단일 PID 부트스트랩 런처 (`scripts/start-prod.ts`).
 *
 * 핵심 불변식 (Carbon 4 × Claude Opus 5.5 확정 조건 #1, #6~#9):
 * 1. `STOCK_DATA_DIR` 명시 절대 경로 필수(미설정·상대 경로·코드 폴더 상대 폴백 일절 거부).
 * 2. 데이터 디렉터리 경로 체인 전체 비-심볼릭(`lstatSync`) + `0700` 권한 + 현재 프로세스 UID 일치 강제.
 * 3. `workspace.sqlite` 사전 존재 필수(운영 기동 시 암묵적 빈 DB 생성 절대 금지 — 최초 생성·이전은 `prod-ctl.ts init` 전용)
 *    및 `workspace.sqlite`·`research.sqlite`·사이드카(`-wal`/`-shm`/`-journal`) 비-심볼릭 일반 파일·`0600`·UID 일치 검증.
 * 4. `INFISICAL_AUTH_FILE`(기본 `~/.config/gon-stock03/infisical-auth.json`)을 `O_NOFOLLOW` + 일반 파일 `0600` +
 *    부모 디렉터리 `0700` + UID 일치로 읽어 제한된 타임아웃 및 최대 2회 백오프 재시도로 Universal Auth 조회 수행.
 *    실패·누락·형식 오류 시 데모 폴백 없이 즉시 Fail-Closed 비0 종료.
 * 5. KIS 키 주입 직후 모든 `INFISICAL_*` 환경변수를 `delete env[k]`로 완전 소거하고, 모든 로그·오류는 `redactSensitive`를 통과.
 * 6. 자식 프로세스 `spawn` 없이 동일 Node 24 PID에서 `startConfiguredServer`를 직접 호출해 `systemd`가 단일 PID에 `SIGTERM`을 전달.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  assertNoSymlinkInChain,
  FIXED_PROTECTED_LIVE_BACKUP_DIRS,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import { startConfiguredServer, type ConfiguredServerHandle } from '../server/index.ts';
import { KisClient } from '../server/kis.ts';
import { redactSensitive } from '../server/redact.ts';
import { resolveRuntimeListenerConfig } from '../server/runtime-listeners.ts';
import {
  applyKisRecords,
  applyOptionalRecords,
  DEFAULT_INFISICAL_DOMAIN,
  DEFAULT_STOCK_PROJECT_ID,
  DEFAULT_STOCK_SECRET_PATH,
  fetchKisSecretsViaUniversalAuth,
  resolveInfisicalDomain,
  type MachineAuthConfig,
} from './infisical-dev.ts';

const MAX_AUTH_FILE_BYTES = 16_384;
const DEFAULT_PROD_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAYS_MS = [250, 750] as const;
const SQLITE_SIDECARS = ['', '-wal', '-shm', '-journal'] as const;

export const FORBIDDEN_CONTRACT_OR_APPROVAL_ENV_KEYS = [
  'KIS_STRATEGY_CONTRACT',
  'KIS_STRATEGY_CONTRACT_FILE',
  'KIS_PAPER_APPROVAL',
  'KIS_PAPER_APPROVAL_FILE',
] as const;

export const FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS = [
  'KIS_APP_KEY',
  'KIS_APP_SECRET',
  'KIS_CANO',
  'KIS_ACNT_PRDT_CD',
  'OPENDART_API_KEY',
  'FRED_API_KEY',
  'KIS_HTS_ID',
] as const;

const TRACKED_INJECTABLE_SECRET_KEYS = FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS;

const safeSecret = z
  .string()
  .refine((v) => v.length > 0 && v === v.trim() && !/[\x00-\x1f\x7f]/.test(v));

const httpsDomain = z.string().refine((value) => {
  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
});

const strictMachineAuthSchema = z
  .object({
    clientId: safeSecret,
    clientSecret: safeSecret,
    projectId: safeSecret,
    domain: httpsDomain.optional(),
    organizationSlug: safeSecret.optional(),
  })
  .strict();

export type ProdBootstrapErrorCode =
  | 'DATA_DIR_MISSING_OR_RELATIVE'
  | 'DATA_DIR_SYMLINK_FORBIDDEN'
  | 'DATA_DIR_NOT_FOUND'
  | 'DATA_DIR_PERMISSION_INVALID'
  | 'DATA_DIR_UID_MISMATCH'
  | 'DATA_DIR_OVERLAPS_BACKUP'
  | 'STOCK_DB_CONFLICT'
  | 'CONTRACT_OR_APPROVAL_OVERRIDE_FORBIDDEN'
  | 'WORKSPACE_DB_MISSING'
  | 'DB_FILE_SYMLINK_FORBIDDEN'
  | 'DB_FILE_PERMISSION_INVALID'
  | 'DB_FILE_UID_MISMATCH'
  | 'INLINE_INFISICAL_SECRET_FORBIDDEN'
  | 'INLINE_KIS_SECRET_FORBIDDEN'
  | 'AUTH_FILE_INVALID'
  | 'AUTH_FILE_SYMLINK_FORBIDDEN'
  | 'AUTH_FILE_PERMISSION_INVALID'
  | 'AUTH_FILE_UID_MISMATCH'
  | 'INFISICAL_FETCH_FAILED'
  | 'KIS_CREDENTIALS_INVALID'
  | 'LISTENER_CONFIG_INVALID';

export class ProdBootstrapError extends Error {
  readonly code: ProdBootstrapErrorCode;

  constructor(code: ProdBootstrapErrorCode, message: string) {
    super(message);
    this.name = 'ProdBootstrapError';
    this.code = code;
  }
}

export interface ValidateProdDataDirOptions {
  env: NodeJS.ProcessEnv;
  expectedUid?: number | null;
}

export function assertNoContractOrApprovalEnvOverride(env: NodeJS.ProcessEnv): void {
  const present = FORBIDDEN_CONTRACT_OR_APPROVAL_ENV_KEYS.filter((k) => env[k] !== undefined);
  if (present.length > 0) {
    throw new ProdBootstrapError(
      'CONTRACT_OR_APPROVAL_OVERRIDE_FORBIDDEN',
      `보안 정책상 상시 운영 런처(start-prod.ts)에서는 검증된 STOCK_DATA_DIR/workspace.sqlite를 우회할 수 있는 전용 계약·승인 환경변수(${present.join(', ')})를 지정할 수 없습니다.`,
    );
  }
}

export function assertNoPreInjectedPlaintextKisEnv(env: NodeJS.ProcessEnv): void {
  const present = FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS.filter((k) => env[k] !== undefined);
  if (present.length > 0) {
    throw new ProdBootstrapError(
      'INLINE_KIS_SECRET_FORBIDDEN',
      `보안 정책상 프로덕션 환경변수(/proc/PID/environ)에 평문 KIS·외부 API 자격증명(${present.join(', ')})을 사전 주입할 수 없습니다. 0600 권한의 INFISICAL_AUTH_FILE을 통한 인프로세스 메모리 주입만 허용됩니다.`,
    );
  }
}

/**
 * 프로덕션 `STOCK_DATA_DIR` 및 기존 SQLite 원장·사이드카 파일의 경로·권한·UID·사전 존재 불변식을 검증한다.
 */
export function validateProductionDataDirectory(
  options: ValidateProdDataDirOptions,
): { dataDir: string; workspaceDbPath: string; researchDbPath: string } {
  const { env } = options;
  assertNoContractOrApprovalEnvOverride(env);
  const expectedUid =
    options.expectedUid !== undefined
      ? options.expectedUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;

  const rawDataDir = env.STOCK_DATA_DIR?.trim();
  if (!rawDataDir) {
    throw new ProdBootstrapError(
      'DATA_DIR_MISSING_OR_RELATIVE',
      '프로덕션 기동에는 명시적 절대 경로 STOCK_DATA_DIR 환경변수가 필수입니다(암묵적 상대 경로 폴백 금지).',
    );
  }
  if (!isAbsolute(rawDataDir)) {
    throw new ProdBootstrapError(
      'DATA_DIR_MISSING_OR_RELATIVE',
      `STOCK_DATA_DIR은 절대 경로여야 합니다: ${rawDataDir}`,
    );
  }

  let normalizedDataDir: string;
  try {
    normalizedDataDir = assertNoSymlinkInChain(rawDataDir);
  } catch {
    throw new ProdBootstrapError(
      'DATA_DIR_SYMLINK_FORBIDDEN',
      `STOCK_DATA_DIR 경로 체인에 심볼릭 링크가 감지되어 기동을 거부했습니다: ${rawDataDir}`,
    );
  }

  const rawStockDb = env.STOCK_DB?.trim();
  if (rawStockDb) {
    if (rawStockDb === ':memory:') {
      throw new ProdBootstrapError(
        'STOCK_DB_CONFLICT',
        '프로덕션 기동에서는 인메모리(:memory:) STOCK_DB를 사용할 수 없습니다.',
      );
    }
    if (!isAbsolute(rawStockDb) || resolve(rawStockDb) !== join(normalizedDataDir, WORKSPACE_DB_FILENAME)) {
      throw new ProdBootstrapError(
        'STOCK_DB_CONFLICT',
        '프로덕션 기동에서 STOCK_DB는 STOCK_DATA_DIR/workspace.sqlite와 일치해야 합니다.',
      );
    }
  }

  // 고정 백업 디렉터리와 데이터 디렉터리 중첩 차단
  const dataCanonical = resolveCanonicalPhysicalPath(normalizedDataDir);
  const protectedDataOnly = new Set(
    resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: false }),
  );
  const protectedBackupPaths = [
    ...FIXED_PROTECTED_LIVE_BACKUP_DIRS.map((p) => resolveCanonicalPhysicalPath(p)),
    ...resolveFixedProtectedLiveDirs({ env, includeProtectedBackupDirs: true }).filter(
      (p) => !protectedDataOnly.has(p),
    ),
  ];
  if (env.STOCK_BACKUP_DIR?.trim()) {
    protectedBackupPaths.push(resolveCanonicalPhysicalPath(env.STOCK_BACKUP_DIR.trim()));
  }
  if (env.BACKUP_DIR?.trim()) {
    protectedBackupPaths.push(resolveCanonicalPhysicalPath(env.BACKUP_DIR.trim()));
  }
  for (const backupPath of protectedBackupPaths) {
    if (
      isSameOrInsidePath(dataCanonical, backupPath) ||
      isSameOrInsidePath(backupPath, dataCanonical)
    ) {
      throw new ProdBootstrapError(
        'DATA_DIR_OVERLAPS_BACKUP',
        `STOCK_DATA_DIR(${normalizedDataDir})이 백업 보관 디렉터리(${backupPath})와 겹쳐 기동을 거부했습니다.`,
      );
    }
  }

  const dirStat = lstatSync(normalizedDataDir, { throwIfNoEntry: false });
  if (!dirStat) {
    throw new ProdBootstrapError(
      'DATA_DIR_NOT_FOUND',
      `운영 데이터 디렉터리가 존재하지 않습니다(${normalizedDataDir}). 먼저 'npm run prod:ctl -- init'을 실행하세요.`,
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new ProdBootstrapError(
      'DATA_DIR_SYMLINK_FORBIDDEN',
      `STOCK_DATA_DIR이 유효한 일반 디렉터리가 아닙니다: ${normalizedDataDir}`,
    );
  }
  if (process.platform !== 'win32' && (dirStat.mode & 0o777) !== 0o700) {
    throw new ProdBootstrapError(
      'DATA_DIR_PERMISSION_INVALID',
      `STOCK_DATA_DIR 권한은 정확히 0700이어야 합니다(현재 0${(dirStat.mode & 0o777).toString(8)}): ${normalizedDataDir}`,
    );
  }
  if (expectedUid !== null && dirStat.uid !== expectedUid) {
    throw new ProdBootstrapError(
      'DATA_DIR_UID_MISMATCH',
      `STOCK_DATA_DIR 소유자 UID(${dirStat.uid})가 실행 프로세스 UID(${expectedUid})와 일치하지 않습니다.`,
    );
  }

  const workspaceDbPath = join(normalizedDataDir, WORKSPACE_DB_FILENAME);
  const researchDbPath = join(normalizedDataDir, RESEARCH_DB_FILENAME);

  const wsStat = lstatSync(workspaceDbPath, { throwIfNoEntry: false });
  if (!wsStat) {
    throw new ProdBootstrapError(
      'WORKSPACE_DB_MISSING',
      `운영 원장(${workspaceDbPath})이 존재하지 않습니다. 운영 기동 시 빈 DB 자동 생성은 금지되므로 'npm run prod:ctl -- init --import-from <경로>'(또는 --empty)을 먼저 실행하세요.`,
    );
  }

  for (const baseDbPath of [workspaceDbPath, researchDbPath]) {
    for (const suffix of SQLITE_SIDECARS) {
      const targetFile = `${baseDbPath}${suffix}`;
      const st = lstatSync(targetFile, { throwIfNoEntry: false });
      if (!st) {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new ProdBootstrapError(
          'DB_FILE_SYMLINK_FORBIDDEN',
          `운영 SQLite 파일 또는 사이드카가 일반 파일이 아니거나 심볼릭 링크입니다: ${targetFile}`,
        );
      }
      if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o600) {
        throw new ProdBootstrapError(
          'DB_FILE_PERMISSION_INVALID',
          `운영 SQLite 파일(${basenameOrPath(targetFile)}) 권한은 정확히 0600이어야 합니다(현재 0${(st.mode & 0o777).toString(8)}).`,
        );
      }
      if (expectedUid !== null && st.uid !== expectedUid) {
        throw new ProdBootstrapError(
          'DB_FILE_UID_MISMATCH',
          `운영 SQLite 파일(${basenameOrPath(targetFile)}) 소유자 UID(${st.uid})가 실행 프로세스 UID(${expectedUid})와 일치하지 않습니다.`,
        );
      }
    }
  }

  return {
    dataDir: normalizedDataDir,
    workspaceDbPath,
    researchDbPath,
  };
}

function basenameOrPath(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

export interface ReadStrictProductionMachineAuthFileOptions {
  env: NodeJS.ProcessEnv;
  expectedUid?: number | null;
  expectedGid?: number | null;
  /** 고정 경로 핀닝 시 환경변수(INFISICAL_AUTH_FILE)를 참조하지 않고 해당 절대 경로만 검증·로드한다. */
  pinnedAuthFilePath?: string;
  /** `true`이면 다중 하드링크(`nlink !== 1`)를 거부한다. */
  requireSingleHardlink?: boolean;
  /** `true`이면 `domain` 미기재 시 `INFISICAL_DOMAIN` 환경변수를 읽지 않고 `DEFAULT_INFISICAL_DOMAIN`으로 고정한다. */
  ignoreEnvDomainFallback?: boolean;
}

/**
 * 프로덕션 `INFISICAL_AUTH_FILE`을 `assertNoSymlinkInChain` + `O_NOFOLLOW` + 파일 `0600` + 부모 `0700` + UID 일치로 읽는다.
 */
export function readStrictProductionMachineAuthFile(
  options: ReadStrictProductionMachineAuthFileOptions,
): MachineAuthConfig {
  const { env } = options;
  const expectedUid =
    options.expectedUid !== undefined
      ? options.expectedUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;
  const expectedGid = options.expectedGid !== undefined ? options.expectedGid : null;

  // 유닛 Environment=에 토큰·시크릿을 직접 주입해 /proc/PID/environ에 노출되는 것을 원천 거부
  if (
    (env.INFISICAL_CLIENT_SECRET !== undefined && env.INFISICAL_CLIENT_SECRET !== '') ||
    (env.INFISICAL_TOKEN !== undefined && env.INFISICAL_TOKEN !== '')
  ) {
    throw new ProdBootstrapError(
      'INLINE_INFISICAL_SECRET_FORBIDDEN',
      '보안 정책상 프로덕션 환경변수(/proc/PID/environ)에 INFISICAL_CLIENT_SECRET 또는 INFISICAL_TOKEN을 직접 지정할 수 없습니다. 0600 권한의 INFISICAL_AUTH_FILE만 사용하세요.',
    );
  }

  let candidatePath: string;
  if (options.pinnedAuthFilePath !== undefined) {
    candidatePath = options.pinnedAuthFilePath.trim();
  } else {
    const baseHome =
      env.HOME?.trim() && isAbsolute(env.HOME.trim()) ? resolve(env.HOME.trim()) : homedir();
    const defaultAuthPath = join(baseHome, '.config', 'gon-stock03', 'infisical-auth.json');
    const rawAuthFile = env.INFISICAL_AUTH_FILE?.trim();

    if (env.INFISICAL_AUTH_FILE !== undefined && rawAuthFile === '') {
      throw new ProdBootstrapError(
        'AUTH_FILE_INVALID',
        '프로덕션 기동에서는 INFISICAL_AUTH_FILE을 빈 문자열로 비활성화할 수 없습니다.',
      );
    }
    candidatePath = rawAuthFile || defaultAuthPath;
  }

  if (!isAbsolute(candidatePath)) {
    throw new ProdBootstrapError(
      'AUTH_FILE_INVALID',
      `프로덕션 INFISICAL_AUTH_FILE은 절대 경로여야 합니다: ${candidatePath}`,
    );
  }

  let authFilePath: string;
  try {
    authFilePath = assertNoSymlinkInChain(candidatePath);
  } catch {
    throw new ProdBootstrapError(
      'AUTH_FILE_SYMLINK_FORBIDDEN',
      '머신 인증 파일 또는 상위 디렉터리 경로에 심볼릭 링크는 허용하지 않습니다.',
    );
  }

  const parentDir = dirname(authFilePath);
  const parentStat = lstatSync(parentDir, { throwIfNoEntry: false });
  if (!parentStat) {
    throw new ProdBootstrapError(
      'AUTH_FILE_INVALID',
      `머신 인증 디렉터리가 존재하지 않습니다: ${parentDir}`,
    );
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new ProdBootstrapError(
      'AUTH_FILE_SYMLINK_FORBIDDEN',
      '머신 인증 디렉터리에 심볼릭 링크는 허용하지 않습니다.',
    );
  }
  if (process.platform !== 'win32' && (parentStat.mode & 0o777) !== 0o700) {
    throw new ProdBootstrapError(
      'AUTH_FILE_PERMISSION_INVALID',
      `머신 인증 디렉터리(${parentDir}) 권한은 정확히 0700이어야 합니다(현재 0${(parentStat.mode & 0o777).toString(8)}).`,
    );
  }
  if (expectedUid !== null && parentStat.uid !== expectedUid) {
    throw new ProdBootstrapError(
      'AUTH_FILE_UID_MISMATCH',
      `머신 인증 디렉터리 소유자 UID(${parentStat.uid})가 실행 프로세스 UID(${expectedUid})와 일치하지 않습니다.`,
    );
  }
  if (expectedGid !== null && parentStat.gid !== expectedGid) {
    throw new ProdBootstrapError(
      'AUTH_FILE_UID_MISMATCH',
      `머신 인증 디렉터리 소유 그룹 GID(${parentStat.gid})가 실행 프로세스 GID(${expectedGid})와 일치하지 않습니다.`,
    );
  }

  const preOpenStat = lstatSync(authFilePath, { throwIfNoEntry: false });
  if (!preOpenStat) {
    throw new ProdBootstrapError(
      'AUTH_FILE_INVALID',
      `머신 인증 파일이 존재하지 않습니다: ${authFilePath}`,
    );
  }
  if (preOpenStat.isSymbolicLink()) {
    throw new ProdBootstrapError(
      'AUTH_FILE_SYMLINK_FORBIDDEN',
      '머신 인증 파일에 심볼릭 링크는 허용하지 않습니다.',
    );
  }
  if (options.requireSingleHardlink && preOpenStat.nlink !== 1) {
    throw new ProdBootstrapError(
      'AUTH_FILE_INVALID',
      '머신 인증 파일에 다중 하드링크(nlink !== 1)는 허용되지 않습니다.',
    );
  }

  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(authFilePath, constants.O_RDONLY | noFollow);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ELOOP') {
      throw new ProdBootstrapError(
        'AUTH_FILE_SYMLINK_FORBIDDEN',
        '머신 인증 파일 열기 중 심볼릭 링크(ELOOP)가 감지되었습니다.',
      );
    }
    throw new ProdBootstrapError('AUTH_FILE_INVALID', '머신 인증 파일을 열지 못했습니다.');
  }

  try {
    const fdStat = fstatSync(fd);
    if (
      !fdStat.isFile() ||
      fdStat.size <= 0 ||
      fdStat.size > MAX_AUTH_FILE_BYTES ||
      fdStat.dev !== preOpenStat.dev ||
      fdStat.ino !== preOpenStat.ino ||
      (options.requireSingleHardlink && fdStat.nlink !== 1)
    ) {
      throw new ProdBootstrapError(
        'AUTH_FILE_INVALID',
        '머신 인증 파일 형식 또는 크기(최대 16KB 일반 파일)가 올바르지 않습니다.',
      );
    }
    if (process.platform !== 'win32' && (fdStat.mode & 0o777) !== 0o600) {
      throw new ProdBootstrapError(
        'AUTH_FILE_PERMISSION_INVALID',
        `머신 인증 파일(${authFilePath}) 권한은 정확히 0600이어야 합니다(현재 0${(fdStat.mode & 0o777).toString(8)}).`,
      );
    }
    if (expectedUid !== null && fdStat.uid !== expectedUid) {
      throw new ProdBootstrapError(
        'AUTH_FILE_UID_MISMATCH',
        `머신 인증 파일 소유자 UID(${fdStat.uid})가 실행 프로세스 UID(${expectedUid})와 일치하지 않습니다.`,
      );
    }
    if (expectedGid !== null && fdStat.gid !== expectedGid) {
      throw new ProdBootstrapError(
        'AUTH_FILE_UID_MISMATCH',
        `머신 인증 파일 소유 그룹 GID(${fdStat.gid})가 실행 프로세스 GID(${expectedGid})와 일치하지 않습니다.`,
      );
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      throw new ProdBootstrapError(
        'AUTH_FILE_INVALID',
        '머신 인증 파일의 JSON 구문을 파싱하지 못했습니다.',
      );
    }

    const parsed = strictMachineAuthSchema.safeParse(rawJson);
    if (!parsed.success) {
      throw new ProdBootstrapError(
        'AUTH_FILE_INVALID',
        '머신 인증 파일의 필수 항목(clientId, clientSecret, projectId) 또는 https domain 형식을 확인하세요.',
      );
    }

    let resolvedDomain = parsed.data.domain?.replace(/\/+$/, '');
    if (!resolvedDomain) {
      if (options.ignoreEnvDomainFallback) {
        resolvedDomain = DEFAULT_INFISICAL_DOMAIN;
      } else {
        const envDomain = resolveInfisicalDomain(env);
        if (!envDomain) {
          throw new ProdBootstrapError(
            'AUTH_FILE_INVALID',
            'INFISICAL_DOMAIN은 인증정보·쿼리가 없는 HTTPS 주소여야 합니다.',
          );
        }
        resolvedDomain = envDomain || DEFAULT_INFISICAL_DOMAIN;
      }
    }

    return {
      clientId: parsed.data.clientId,
      clientSecret: parsed.data.clientSecret,
      projectId: parsed.data.projectId,
      domain: resolvedDomain,
      ...(parsed.data.organizationSlug ? { organizationSlug: parsed.data.organizationSlug } : {}),
    };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

export function deleteAllInfisicalEnvInPlace(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith('INFISICAL_')) {
      delete env[key];
    }
  }
}

function createTimeoutWrappedTransport(
  baseTransport: typeof fetch,
  timeoutMs: number,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const signal = AbortSignal.timeout(Math.max(50, Math.floor(timeoutMs)));
    return await baseTransport(input, { ...init, signal });
  }) as typeof fetch;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

export interface InjectVerifiedKisSecretsOptions {
  env: NodeJS.ProcessEnv;
  machineAuth: MachineAuthConfig;
  transport?: typeof fetch;
  requestTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
  stockTarget?: {
    projectId: string;
    secretPath: string;
  };
}

/**
 * 검증된 `MachineAuthConfig`로 Universal Auth 조회·KIS 필수 4대 키 및 선택 키 인프로세스 주입·`KisClient.configured()` 형식 검증·
 * 모든 `INFISICAL_*` 환경변수 소거를 단일 공통 계약으로 수행한다(`start-prod.ts` · `start-container.ts` `live_paper` 공유).
 * 실패 시 주입된 부분 키를 전량 회수하고 `INFISICAL_*` 변수를 소거한 뒤 `ProdBootstrapError`를 던진다.
 */
export async function injectVerifiedKisSecretsInProcess(
  options: InjectVerifiedKisSecretsOptions,
): Promise<{ attemptsUsed: number; injectedSecretKeys: readonly string[] }> {
  const { env, machineAuth } = options;
  const transport = createTimeoutWrappedTransport(
    options.transport ?? fetch,
    options.requestTimeoutMs ?? DEFAULT_PROD_REQUEST_TIMEOUT_MS,
  );
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const maxRetries = Math.min(2, retryDelays.length);
  const stockTarget = options.stockTarget ?? {
    projectId: env.INFISICAL_STOCK_PROJECT_ID?.trim() || DEFAULT_STOCK_PROJECT_ID,
    secretPath: env.INFISICAL_STOCK_PATH?.trim() || DEFAULT_STOCK_SECRET_PATH,
  };
  const injectedSecretKeys: string[] = [];

  try {
    let attemptsUsed = 0;
    let lastFailReason = '알 수 없는 Infisical 조회 오류';
    let fetchedRecords: Awaited<ReturnType<typeof fetchKisSecretsViaUniversalAuth>> | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attemptsUsed = attempt + 1;
      const outcome = await fetchKisSecretsViaUniversalAuth(machineAuth, transport);
      if (outcome.ok) {
        fetchedRecords = outcome;
        break;
      }
      lastFailReason = outcome.reason;
      if (attempt < maxRetries) {
        await sleepMs(retryDelays[attempt] ?? 250);
      }
    }

    if (!fetchedRecords || !fetchedRecords.ok) {
      throw new ProdBootstrapError(
        'INFISICAL_FETCH_FAILED',
        `프로덕션 KIS 자격증명 조회 실패(${attemptsUsed}회 시도 · ${lastFailReason}). 프로덕션에서는 KIS 미주입 데모 기동을 허용하지 않습니다.`,
      );
    }

    const absentBeforeInject = TRACKED_INJECTABLE_SECRET_KEYS.filter((k) => env[k] === undefined);

    const applied = applyKisRecords(env, fetchedRecords.records);
    for (const k of absentBeforeInject) {
      if (env[k] !== undefined && !injectedSecretKeys.includes(k)) {
        injectedSecretKeys.push(k);
      }
    }
    if (!applied.ok) {
      throw new ProdBootstrapError(
        'KIS_CREDENTIALS_INVALID',
        `프로덕션 KIS 필수 4대 키 검증 실패${applied.diagnosis}. 프로덕션에서는 부분/미주입 기동을 허용하지 않습니다.`,
      );
    }

    // 선택 키(OPENDART_API_KEY, FRED_API_KEY, KIS_HTS_ID) 보조 조회(실패해도 필수 KIS 4키 유지)
    if (!env.OPENDART_API_KEY?.trim() || !env.FRED_API_KEY?.trim() || !env.KIS_HTS_ID?.trim()) {
      try {
        const stockOutcome = await fetchKisSecretsViaUniversalAuth(
          machineAuth,
          transport,
          stockTarget,
        );
        if (stockOutcome.ok) {
          applyOptionalRecords(env, stockOutcome.records);
          for (const k of absentBeforeInject) {
            if (env[k] !== undefined && !injectedSecretKeys.includes(k)) {
              injectedSecretKeys.push(k);
            }
          }
        }
      } catch {
        // 선택 비밀 조회 실패 격리(시크릿 비노출)
      }
    }

    // KIS 형식 최종 검증 (8자리 계좌번호, 2자리 상품코드, 제어문자 없는 앱키/시크릿)
    const verifyClient = new KisClient(
      {
        key: env.KIS_APP_KEY ?? '',
        secret: env.KIS_APP_SECRET ?? '',
        account: env.KIS_CANO ?? '',
        product: env.KIS_ACNT_PRDT_CD ?? '',
      },
      fetch,
      1100,
      undefined,
      Date.now,
      { ipc: false },
    );
    if (!verifyClient.configured()) {
      throw new ProdBootstrapError(
        'KIS_CREDENTIALS_INVALID',
        '주입된 KIS 모의투자 자격증명(계좌번호 8자리·상품코드 2자리·앱키 형식)이 유효하지 않아 프로덕션 기동을 차단했습니다.',
      );
    }

    deleteAllInfisicalEnvInPlace(env);

    return {
      attemptsUsed,
      injectedSecretKeys,
    };
  } catch (err) {
    for (const key of injectedSecretKeys) {
      delete env[key];
    }
    deleteAllInfisicalEnvInPlace(env);
    throw err;
  }
}

export interface BootstrapProdEnvironmentOptions {
  env?: NodeJS.ProcessEnv;
  expectedUid?: number | null;
  transport?: typeof fetch;
  requestTimeoutMs?: number;
  retryDelaysMs?: readonly number[];
}

/**
 * 프로덕션 환경·원장·머신 인증을 검증하고 인프로세스로 KIS 비밀을 주입한 뒤 모든 `INFISICAL_*` 변수를 소거한다.
 * 어떠한 단계라도 실패하면 `INFISICAL_*` 변수를 먼저 소거하고 Fail-Closed `ProdBootstrapError`를 던진다.
 */
export async function bootstrapProductionEnvironment(
  options: BootstrapProdEnvironmentOptions = {},
): Promise<{
  dataDir: string;
  workspaceDbPath: string;
  researchDbPath: string;
  attemptsUsed: number;
}> {
  const env = options.env ?? process.env;

  try {
    env.NODE_ENV = 'production';

    // 0) 전용 계약/승인 파일(STOCK_DATA_DIR 우회) 및 사전 평문 KIS_* 환경변수(/proc/PID/environ 노출) 즉시 거부
    assertNoContractOrApprovalEnvOverride(env);
    assertNoPreInjectedPlaintextKisEnv(env);

    // 1) 리스너 설정 선검증 (HOST=127.0.0.1 단독, 포트 1..65535, 중복 포트 차단)
    try {
      resolveRuntimeListenerConfig(env, {
        strictProductionLoopback: true,
        disallowZeroPort: true,
      });
    } catch (err) {
      throw new ProdBootstrapError(
        'LISTENER_CONFIG_INVALID',
        err instanceof Error ? err.message : '리스너 포트/호스트 설정이 유효하지 않습니다.',
      );
    }

    // 2) 데이터 디렉터리(0700) 및 기존 workspace.sqlite(0600) 존재·권한·비-심볼릭·UID 검증
    const dbPaths = validateProductionDataDirectory({
      env,
      expectedUid: options.expectedUid,
    });

    // 3) 머신 인증 파일(0600, 부모 0700, O_NOFOLLOW, UID 일치) 로드
    const machineAuth = readStrictProductionMachineAuthFile({
      env,
      expectedUid: options.expectedUid,
    });
    const stockTarget = {
      projectId: env.INFISICAL_STOCK_PROJECT_ID?.trim() || DEFAULT_STOCK_PROJECT_ID,
      secretPath: env.INFISICAL_STOCK_PATH?.trim() || DEFAULT_STOCK_SECRET_PATH,
    };

    // 4) 제한 타임아웃 + 최대 2회 짧은 백오프 재시도로 Universal Auth 조회 및 INFISICAL_* 소거
    const { attemptsUsed } = await injectVerifiedKisSecretsInProcess({
      env,
      machineAuth,
      transport: options.transport,
      requestTimeoutMs: options.requestTimeoutMs,
      retryDelaysMs: options.retryDelaysMs,
      stockTarget,
    });

    return {
      ...dbPaths,
      attemptsUsed,
    };
  } catch (err) {
    deleteAllInfisicalEnvInPlace(env);
    throw err;
  }
}

export interface StartProductionServerOptions extends BootstrapProdEnvironmentOptions {
  registerProcessSignals?: boolean;
  exitOnSignal?: boolean;
  silent?: boolean;
}

/**
 * 자식 `spawn` 없이 동일 단일 Node 24 프로세스에서 프로덕션 부트스트랩 검증·비밀 주입·서버 바인딩까지 수행한다.
 */
export async function startProductionServerInProcess(
  options: StartProductionServerOptions = {},
): Promise<ConfiguredServerHandle> {
  const env = options.env ?? process.env;
  await bootstrapProductionEnvironment({ ...options, env });
  return await startConfiguredServer({
    env,
    strictProductionLoopback: true,
    disallowZeroPort: true,
    requireExistingPersistentDb: true,
    registerProcessSignals: options.registerProcessSignals,
    exitOnSignal: options.exitOnSignal,
    silent: options.silent,
  });
}

const isDirectEntry = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return resolve(entryArg) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  startProductionServerInProcess().catch((err) => {
    const rawMsg = err instanceof Error ? err.message : '프로덕션 부트스트랩 실패';
    const safeMsg = redactSensitive(rawMsg, [], process.env);
    console.error(`[ProdBootstrapFailed] ${safeMsg}`);
    deleteAllInfisicalEnvInPlace(process.env);
    process.exitCode = 1;
    process.exit(1);
  });
}
