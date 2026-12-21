import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  assertNoSymlinkInChain,
  isSameOrInsidePath,
  RESEARCH_DB_FILENAME,
  resolveAdjacentResearchDbPath,
  resolveCanonicalPhysicalPath,
  resolveFixedProtectedLiveDirs,
  SqliteBackupError,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import { Realtime } from '../server/realtime.ts';
import {
  applyKisRecords,
  applyOptionalRecords,
  DEFAULT_STOCK_PROJECT_ID,
  DEFAULT_STOCK_SECRET_PATH,
  fetchKisSecretsViaUniversalAuth,
  kisVariables,
  optionalVariables,
  readMachineAuthConfig,
  resolveInfisicalDomain,
  secretRecordSchema,
  stripInfisicalEnv,
} from './infisical-dev.ts';

export function formatDevPortConflictMessage(
  ports: readonly number[],
  host = '127.0.0.1',
  options: { isolated?: boolean } = {},
): string {
  const uniquePorts = [...new Set(ports)];
  const portsLabel =
    uniquePorts.length === 0
      ? options.isolated
        ? '4323 또는 4324'
        : '4303 또는 4304'
      : uniquePorts.length === 1
        ? String(uniquePorts[0])
        : `${uniquePorts.slice(0, -1).join(', ')} 또는 ${uniquePorts.at(-1)}`;
  if (options.isolated) {
    return `${host}:${portsLabel} 격리 개발 포트가 이미 사용 중입니다(다른 'npm run dev:isolated' 인스턴스 또는 로컬 프로세스 실행 중 가능성). 기존 격리 개발 서버를 종료하거나 'STOCK_DEV_WEB_PORT=<웹포트> STOCK_PORT=<API포트> npm run dev:isolated'로 다른 포트를 지정하세요.`;
  }
  return `${host}:${portsLabel} 포트가 이미 사용 중입니다(상시 운영 서버 실행 중 가능성). 운영 서버와 충돌 없는 개발 실행은 'npm run dev:isolated'(웹 4323 / API 4324, DEMO 전용)를 사용하세요.`;
}

export const DEV_PORT_CONFLICT_MESSAGE = formatDevPortConflictMessage([4303, 4304]);

function resolveStockTarget(env: NodeJS.ProcessEnv) {
  return {
    projectId: env.INFISICAL_STOCK_PROJECT_ID?.trim() || DEFAULT_STOCK_PROJECT_ID,
    secretPath: env.INFISICAL_STOCK_PATH?.trim() || DEFAULT_STOCK_SECRET_PATH,
  };
}

function parsePortInRange(raw: string, label: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`유효한 ${label} 포트 번호(1~65535)를 지정하세요: ${raw}`);
  }
  return port;
}

/**
 * 비파괴 TCP 소켓 바인딩 탐침(`listen` 직후 즉시 `close`)으로 루프백 포트 가용 여부를 확인한다.
 */
export function probeLoopbackPortAvailable(
  port: number,
  host = '127.0.0.1',
): Promise<{ available: boolean; errnoCode?: string }> {
  return new Promise((resolveProbe, rejectProbe) => {
    const tester = createTcpServer();
    tester.unref();
    tester.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        resolveProbe({ available: false, errnoCode: 'EADDRINUSE' });
        return;
      }
      rejectProbe(err);
    });
    tester.once('listening', () => {
      tester.close(() => {
        resolveProbe({ available: true });
      });
    });
    tester.listen({ host, port, exclusive: true });
  });
}

/**
 * 지정된 개발 포트 목록을 차례로 탐침하여 하나라도 `EADDRINUSE`이면 즉시 한국어 격리 개발 안내 오류를 던진다.
 */
export async function assertDevPortsAvailable(
  ports: readonly number[],
  host = '127.0.0.1',
  options: { isolated?: boolean } = {},
): Promise<void> {
  const uniquePorts = [...new Set(ports)];
  for (const port of uniquePorts) {
    const res = await probeLoopbackPortAvailable(port, host);
    if (!res.available) {
      throw new Error(formatDevPortConflictMessage(uniquePorts, host, options));
    }
  }
}

/**
 * 일반 개발 모드(`npm run dev`)의 Vite 웹 자식 프로세스 환경변수를 조립한다:
 * - 민감 키(`KIS_*`, `INFISICAL_*`, `OPENDART_*`, `FRED_*`)를 제거하고,
 * - `STOCK_PORT` 변경 시에도 Vite 프록시가 정확한 백엔드 포트를 바라보도록 `STOCK_API_PROXY_TARGET`을 명시한다.
 */
export function buildNormalDevWebEnv(
  env: NodeJS.ProcessEnv,
  apiPort: number,
  webPort?: number,
): NodeJS.ProcessEnv {
  const sanitized = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !name.startsWith('KIS_') &&
        !name.startsWith('INFISICAL_') &&
        !name.startsWith('OPENDART_') &&
        !name.startsWith('FRED_'),
    ),
  );
  return {
    ...sanitized,
    ...(webPort !== undefined ? { STOCK_DEV_WEB_PORT: String(webPort) } : {}),
    STOCK_API_PROXY_TARGET: `http://127.0.0.1:${apiPort}`,
  };
}

function stripAllSensitiveAndAlertEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        !name.startsWith('KIS_') &&
        !name.startsWith('INFISICAL_') &&
        !name.startsWith('OPENDART_') &&
        !name.startsWith('FRED_') &&
        !name.startsWith('GON_STOCK_ALERT_WEBHOOK_') &&
        !name.startsWith('GON_STOCK_ALERT_'),
    ),
  );
}

/**
 * 환경변수 경로 문자열의 선행 `~`(`~` 또는 `~/...`)를 유효 홈 디렉터리(`env.HOME` 또는 `os.homedir()`)로 전개한다.
 */
function expandLeadingTilde(rawPath: string, env: NodeJS.ProcessEnv): string {
  if (rawPath !== '~' && !rawPath.startsWith('~/') && !rawPath.startsWith('~\\')) {
    return rawPath;
  }
  const envHome = env.HOME?.trim();
  const baseHome = envHome && isAbsolute(envHome) ? resolve(envHome) : resolve(homedir());
  return rawPath === '~' ? baseHome : join(baseHome, rawPath.slice(2));
}

interface ExplicitCandidateRuntimePath {
  envVar: string;
  resolvedPath: string;
  /** 디렉터리 지정 변수인 경우 보호 경로를 하위에 포함하는 상위 디렉터리 지정도 함께 차단한다. */
  checkParentContainment: boolean;
  /** 심볼릭 링크 체인 검증 대상 여부(`STOCK_DB(parent)` 중복 검사 생략). */
  checkSymlinkChain: boolean;
  /** SQLite DB 파일 경로인 경우 본체·사이드카 및 인접 `research.sqlite`(사이드카 포함) 심볼릭 링크를 함께 검사한다. */
  checkSqliteDbFile?: boolean;
  /** 데이터 디렉터리 경로인 경우 내부 `workspace.sqlite`·`research.sqlite` 및 각 사이드카 심볼릭 링크를 함께 검사한다. */
  checkDataDirDbFiles?: boolean;
}

const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

function collectExplicitCandidateDbPaths(env: NodeJS.ProcessEnv, cwd: string): ExplicitCandidateRuntimePath[] {
  const out: ExplicitCandidateRuntimePath[] = [];
  if (env.STOCK_DATA_DIR?.trim()) {
    const resolvedPath = resolve(cwd, expandLeadingTilde(env.STOCK_DATA_DIR.trim(), env));
    out.push({ envVar: 'STOCK_DATA_DIR', resolvedPath, checkParentContainment: true, checkSymlinkChain: true, checkDataDirDbFiles: true });
  }
  if (env.DATA_DIR?.trim()) {
    const resolvedPath = resolve(cwd, expandLeadingTilde(env.DATA_DIR.trim(), env));
    out.push({ envVar: 'DATA_DIR', resolvedPath, checkParentContainment: true, checkSymlinkChain: true, checkDataDirDbFiles: true });
  }
  const stockDb = env.STOCK_DB?.trim();
  if (stockDb && stockDb !== ':memory:') {
    const resolvedDb = resolve(cwd, expandLeadingTilde(stockDb, env));
    out.push({ envVar: 'STOCK_DB', resolvedPath: resolvedDb, checkParentContainment: false, checkSymlinkChain: true, checkSqliteDbFile: true });
    out.push({ envVar: 'STOCK_DB(parent)', resolvedPath: dirname(resolvedDb), checkParentContainment: false, checkSymlinkChain: false });
  }
  return out;
}

function collectExplicitCandidateBackupPaths(env: NodeJS.ProcessEnv, cwd: string): ExplicitCandidateRuntimePath[] {
  const out: ExplicitCandidateRuntimePath[] = [];
  if (env.STOCK_BACKUP_DIR?.trim()) {
    const resolvedPath = resolve(cwd, expandLeadingTilde(env.STOCK_BACKUP_DIR.trim(), env));
    out.push({ envVar: 'STOCK_BACKUP_DIR', resolvedPath, checkParentContainment: true, checkSymlinkChain: true });
  }
  if (env.BACKUP_DIR?.trim()) {
    const resolvedPath = resolve(cwd, expandLeadingTilde(env.BACKUP_DIR.trim(), env));
    out.push({ envVar: 'BACKUP_DIR', resolvedPath, checkParentContainment: true, checkSymlinkChain: true });
  }
  return out;
}

/**
 * 격리 개발 모드(`dev:isolated`) 기동 검증 단계에서 대상 경로 및 조상 체인·SQLite 사이드카에
 * 심볼릭 링크(끊어진 심볼릭 링크 포함)가 존재하면 런타임 조회 시점까지 미루지 않고 즉시 Fail-Closed 거부한다.
 */
function assertIsolatedPathFreeOfSymlinks(
  label: string,
  targetPath: string,
  checkSqliteSidecars = false,
): void {
  try {
    assertNoSymlinkInChain(targetPath);
  } catch (err) {
    if (err instanceof SqliteBackupError && err.code === 'BACKUP_SYMLINK_FORBIDDEN') {
      throw new SqliteBackupError(
        'BACKUP_SYMLINK_FORBIDDEN',
        `격리 개발 모드에서는 심볼릭 링크(끊어진 심볼릭 링크 및 조상 경로 심볼릭 링크 포함)를 ${label}(${targetPath})로 사용할 수 없습니다: ${err.message}`,
      );
    }
    throw err;
  }

  if (checkSqliteSidecars) {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecarPath = `${targetPath}${suffix}`;
      const st = lstatSync(sidecarPath, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) {
        throw new SqliteBackupError(
          'BACKUP_SYMLINK_FORBIDDEN',
          `격리 개발 모드에서는 SQLite 사이드카 심볼릭 링크 경로를 ${label}(${sidecarPath})로 사용할 수 없습니다.`,
        );
      }
    }
  }
}

function assertIsolatedDataDirDbFilesFreeOfSymlinks(label: string, dirPath: string): void {
  assertIsolatedPathFreeOfSymlinks(label, dirPath);
  for (const dbFilename of [WORKSPACE_DB_FILENAME, RESEARCH_DB_FILENAME]) {
    assertIsolatedPathFreeOfSymlinks(`${label}(${dbFilename})`, join(dirPath, dbFilename), true);
  }
}

function assertIsolatedCandidateFreeOfSymlinks(candidate: ExplicitCandidateRuntimePath): void {
  if (candidate.checkDataDirDbFiles) {
    assertIsolatedDataDirDbFilesFreeOfSymlinks(candidate.envVar, candidate.resolvedPath);
    return;
  }
  if (candidate.checkSqliteDbFile) {
    assertIsolatedPathFreeOfSymlinks(candidate.envVar, candidate.resolvedPath, true);
    const { researchDbPath } = resolveAdjacentResearchDbPath(candidate.resolvedPath);
    if (researchDbPath !== ':memory:' && researchDbPath !== candidate.resolvedPath) {
      assertIsolatedPathFreeOfSymlinks(`${candidate.envVar}(${RESEARCH_DB_FILENAME})`, researchDbPath, true);
    }
    return;
  }
  assertIsolatedPathFreeOfSymlinks(candidate.envVar, candidate.resolvedPath);
}
/**
 * 일반 개발 실행(`npm run dev`)에서 `resolveFixedProtectedLiveDirs`(`XDG_DATA_HOME` 반영 포함)에 정의된
 * 모든 외부 상시 운영 데이터·백업·전진검증 디렉터리를 가리키는 설정을 `dev:isolated`와 대칭으로 즉시 차단한다.
 */
export function assertNormalDevNotTargetingExternalProdDirs(options: {
  env: NodeJS.ProcessEnv;
  cwd?: string;
}): void {
  const cwd = options.cwd ?? process.cwd();
  const externalProdProtected = resolveFixedProtectedLiveDirs({
    env: options.env,
    includeProtectedBackupDirs: true,
  });

  const candidates = [
    ...collectExplicitCandidateDbPaths(options.env, cwd),
    ...collectExplicitCandidateBackupPaths(options.env, cwd),
  ];
  for (const candidate of candidates) {
    const canonical = resolveCanonicalPhysicalPath(candidate.resolvedPath);
    for (const protectedPath of externalProdProtected) {
      if (
        isSameOrInsidePath(canonical, protectedPath) ||
        (candidate.checkParentContainment && isSameOrInsidePath(protectedPath, canonical))
      ) {
        throw new Error(
          `개발 모드에서 보호된 운영 데이터·백업 경로(${protectedPath})를 ${candidate.envVar}(${candidate.resolvedPath})로 지정할 수 없습니다.`,
        );
      }
    }
  }
}

export interface IsolatedDevEnvironmentPlan {
  webPort: number;
  apiPort: number;
  serverEnv: NodeJS.ProcessEnv;
  webEnv: NodeJS.ProcessEnv;
  isolatedRuntimeRoot: string;
  accountLeaseDir: string;
  kisIpcDir: string;
}

/**
 * `npm run dev:isolated`(`--isolated` 또는 `STOCK_DEV_DEMO_ONLY=1`) 실행 환경을 검증·조립한다:
 * - 기본 웹 `4323` / API `4324`, 운영 포트(`4303`/`4304`) 지정 즉시 거부
 * - 모든 `KIS_*` · `INFISICAL_*` · `OPENDART_*` · `GON_STOCK_ALERT_WEBHOOK_*` 변수 완전 제거(순수 로컬 DEMO 강제)
 * - `FIXED_PROTECTED_LIVE_DIRS` 전 경로 접촉 차단
 * - `STOCK_ACCOUNT_LEASE_DIR` 및 `GON_STOCK_KIS_IPC_DIR`을 `<cwd>/.local/isolated-runtime/{account-leases,kis-ipc}`(`0700`)로 격리
 */
export function prepareIsolatedDevEnvironment(options: {
  env: NodeJS.ProcessEnv;
  cwd?: string;
  ensureDirectories?: boolean;
}): IsolatedDevEnvironmentPlan {
  const cwd = options.cwd ?? process.cwd();
  const webPort = parsePortInRange(
    options.env.STOCK_DEV_WEB_PORT?.trim() || '4323',
    'STOCK_DEV_WEB_PORT',
  );
  const apiPort = parsePortInRange(options.env.STOCK_PORT?.trim() || '4324', 'STOCK_PORT');

  if (webPort === 4303 || webPort === 4304 || apiPort === 4303 || apiPort === 4304) {
    throw new Error(
      '격리 개발 모드(--isolated / STOCK_DEV_DEMO_ONLY=1)에서는 상시 운영 포트(4303/4304)를 사용할 수 없습니다.',
    );
  }
  if (webPort === apiPort) {
    throw new Error(
      `격리 개발 모드의 웹 포트(${webPort})와 API 포트(${apiPort})는 서로 달라야 합니다.`,
    );
  }

  const protectedDirs = resolveFixedProtectedLiveDirs({
    env: options.env,
    includeProtectedBackupDirs: true,
  });
  const explicitCandidates = collectExplicitCandidateDbPaths(options.env, cwd);
  const explicitBackupCandidates = collectExplicitCandidateBackupPaths(options.env, cwd);

  const isolatedRuntimeRoot = resolve(cwd, '.local', 'isolated-runtime');
  const accountLeaseDir = join(isolatedRuntimeRoot, 'account-leases');
  const kisIpcDir = join(isolatedRuntimeRoot, 'kis-ipc');
  const defaultIsolatedDataDir = join(isolatedRuntimeRoot, 'data');
  const defaultIsolatedForwardPaperDir = join(isolatedRuntimeRoot, 'paper-forward');
  const explicitForwardPaperRaw = options.env.GON_ALPHA_FORWARD_PAPER_DIR?.trim();
  const effectiveForwardPaperDir = explicitForwardPaperRaw
    ? resolve(cwd, expandLeadingTilde(explicitForwardPaperRaw, options.env))
    : defaultIsolatedForwardPaperDir;

  // 기본 저장소(/home/gon/llm-projects/gon-stock03)의 FIXED_PROTECTED_LIVE_DATA_DIRS(.local)와
  // 미지정 기본 격리 경로(<cwd>/.local/isolated-runtime/paper-forward)가 충돌하지 않도록
  // GON_ALPHA_FORWARD_PAPER_DIR는 외부에서 명시된 경우에만 protectedDirs 대조를 수행한다.
  const allProtectedCheckCandidates: ExplicitCandidateRuntimePath[] = [
    ...explicitCandidates,
    ...explicitBackupCandidates,
    ...(explicitForwardPaperRaw
      ? [
          {
            envVar: 'GON_ALPHA_FORWARD_PAPER_DIR',
            resolvedPath: effectiveForwardPaperDir,
            checkParentContainment: true,
            checkSymlinkChain: true,
          },
        ]
      : []),
  ];

  for (const candidate of allProtectedCheckCandidates) {
    const canonical = resolveCanonicalPhysicalPath(candidate.resolvedPath);
    for (const protectedDir of protectedDirs) {
      if (
        isSameOrInsidePath(canonical, protectedDir) ||
        (candidate.checkParentContainment && isSameOrInsidePath(protectedDir, canonical))
      ) {
        throw new Error(
          `격리 개발 모드에서는 보호된 운영 데이터·백업 경로(${protectedDir})를 ${candidate.envVar}(${candidate.resolvedPath})로 사용할 수 없습니다.`,
        );
      }
    }
  }

  const hasExplicitDb = explicitCandidates.length > 0 || options.env.STOCK_DB?.trim() === ':memory:';

  // 기동 검증 단계에서 모든 지정·기본 격리 경로(DB 파일·사이드카 포함)의 심볼릭 링크를 조기 Fail-Closed 거부한다.
  for (const candidate of allProtectedCheckCandidates) {
    if (candidate.checkSymlinkChain) {
      assertIsolatedCandidateFreeOfSymlinks(candidate);
    }
  }
  if (!explicitForwardPaperRaw) {
    assertIsolatedPathFreeOfSymlinks('GON_ALPHA_FORWARD_PAPER_DIR(default)', defaultIsolatedForwardPaperDir);
  }
  const isolatedInternalDirs: Array<{ label: string; dir: string; checkDataDirDbFiles?: boolean }> = [
    { label: 'isolatedRuntimeRoot', dir: isolatedRuntimeRoot },
    { label: 'STOCK_ACCOUNT_LEASE_DIR', dir: accountLeaseDir },
    { label: 'GON_STOCK_KIS_IPC_DIR', dir: kisIpcDir },
    ...(hasExplicitDb
      ? []
      : [{ label: 'STOCK_DATA_DIR(default)', dir: defaultIsolatedDataDir, checkDataDirDbFiles: true }]),
  ];
  for (const item of isolatedInternalDirs) {
    if (item.checkDataDirDbFiles) {
      assertIsolatedDataDirDbFilesFreeOfSymlinks(item.label, item.dir);
    } else {
      assertIsolatedPathFreeOfSymlinks(item.label, item.dir);
    }
  }

  if (options.ensureDirectories !== false) {
    for (const item of isolatedInternalDirs) {
      mkdirSync(item.dir, { recursive: true, mode: 0o700 });
      if (item.checkDataDirDbFiles) {
        assertIsolatedDataDirDbFilesFreeOfSymlinks(item.label, item.dir);
      } else {
        assertIsolatedPathFreeOfSymlinks(item.label, item.dir);
      }
      chmodSync(item.dir, 0o700);
    }
  }

  const sanitizedBase = stripAllSensitiveAndAlertEnv(options.env);
  delete sanitizedBase.KIS_STRATEGY_CONTRACT;
  delete sanitizedBase.KIS_STRATEGY_CONTRACT_FILE;
  delete sanitizedBase.KIS_PAPER_APPROVAL;
  delete sanitizedBase.KIS_PAPER_APPROVAL_FILE;
  delete sanitizedBase.STOCK_MORNING_REPORT;

  const proxyTarget = `http://127.0.0.1:${apiPort}`;

  const serverEnv: NodeJS.ProcessEnv = {
    ...sanitizedBase,
    HOST: '127.0.0.1',
    STOCK_DEV_DEMO_ONLY: '1',
    STOCK_PORT: String(apiPort),
    PORT: String(apiPort),
    STOCK_DEV_WEB_PORT: String(webPort),
    STOCK_API_PROXY_TARGET: proxyTarget,
    STOCK_ACCOUNT_LEASE_DIR: accountLeaseDir,
    GON_STOCK_KIS_IPC_DIR: kisIpcDir,
    GON_ALPHA_FORWARD_PAPER_DIR: effectiveForwardPaperDir,
    ...(hasExplicitDb ? {} : { STOCK_DATA_DIR: defaultIsolatedDataDir }),
  };
  delete serverEnv.STOCK_COMPAT_PORT;

  const webEnv: NodeJS.ProcessEnv = {
    ...sanitizedBase,
    STOCK_DEV_DEMO_ONLY: '1',
    STOCK_DEV_WEB_PORT: String(webPort),
    STOCK_API_PROXY_TARGET: proxyTarget,
  };

  return {
    webPort,
    apiPort,
    serverEnv,
    webEnv,
    isolatedRuntimeRoot,
    accountLeaseDir,
    kisIpcDir,
  };
}

async function loadDevCredentials(env: NodeJS.ProcessEnv, realtime = false) {
  const hasAllKis = kisVariables.every((key) => env[key]?.trim());
  const needsRealtimeHts = realtime && !env.KIS_HTS_ID?.trim();
  const machineAuth = readMachineAuthConfig(env);

  if (hasAllKis) {
    if (machineAuth.kind === 'ok') {
      const needsStockOptional = !env.OPENDART_API_KEY?.trim() || !env.FRED_API_KEY?.trim();
      if (!needsRealtimeHts && !needsStockOptional) return;
      if (needsRealtimeHts) {
        try {
          const primary = await fetchKisSecretsViaUniversalAuth(machineAuth.config);
          if (primary.ok) {
            applyOptionalRecords(env, primary.records);
          }
        } catch {
          /* Optional /kis lookup failure must not block independent /stock lookup or leak secrets. */
        }
      }
      if (
        !env.OPENDART_API_KEY?.trim() ||
        !env.FRED_API_KEY?.trim() ||
        (realtime && !env.KIS_HTS_ID?.trim())
      ) {
        try {
          const stock = await fetchKisSecretsViaUniversalAuth(
            machineAuth.config,
            fetch,
            resolveStockTarget(env),
          );
          if (stock.ok) applyOptionalRecords(env, stock.records);
        } catch {
          /* Optional /stock lookup failure must not block local startup or leak secrets. */
        }
      }
      return;
    }
    if (!needsRealtimeHts || machineAuth.kind === 'error') {
      return;
    }
    try {
      const primaryCli = spawnSync(
        'infisical',
        [
          'secrets-manager',
          'secrets',
          'get',
          ...kisVariables,
          'KIS_HTS_ID',
          '--env',
          'dev',
          '--path',
          '/kis',
          '-o',
          'json',
          '--silent',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 },
      );
      if (primaryCli.status === 0 && primaryCli.stdout) {
        const records = z.array(secretRecordSchema).parse(JSON.parse(primaryCli.stdout));
        applyOptionalRecords(
          env,
          records.filter((record) => record.secretValue !== '*not found*'),
        );
      }
    } catch {
      /* Optional /kis lookup failure must not block independent /stock lookup or leak secrets. */
    }
    if (!env.KIS_HTS_ID?.trim()) {
      try {
        const target = resolveStockTarget(env);
        const stock = spawnSync(
          'infisical',
          [
            'secrets-manager',
            'secrets',
            'get',
            ...optionalVariables,
            '--projectId',
            target.projectId,
            '--env',
            'dev',
            '--path',
            target.secretPath,
            '-o',
            'json',
            '--silent',
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 },
        );
        if (stock.status === 0 && stock.stdout) {
          const stockRecords = z.array(secretRecordSchema).parse(JSON.parse(stock.stdout));
          applyOptionalRecords(
            env,
            stockRecords.filter((record) => record.secretValue !== '*not found*'),
          );
        }
      } catch {
        /* Optional KIS_HTS_ID lookup failure falls back to non-WS local startup warning below. */
      }
    }
    return;
  }
  if (machineAuth.kind === 'error') {
    console.warn(
      `Infisical 머신 인증 설정을 사용할 수 없습니다: ${machineAuth.reason} 로컬 데모를 시작합니다.`,
    );
    return;
  }
  if (machineAuth.kind === 'ok') {
    console.info('Infisical 머신 인증으로 KIS 모의 계좌 설정을 불러오는 중입니다.');
    const fetched = await fetchKisSecretsViaUniversalAuth(machineAuth.config);
    if (!fetched.ok) {
      console.warn(
        `Infisical 머신 인증에 실패했습니다 (${fetched.reason}). Client ID/Secret·프로젝트 ID·dev /kis 읽기 권한을 확인한 뒤 npm run dev를 다시 실행하세요. 로컬 데모를 시작합니다.`,
      );
      return;
    }
    const applied = applyKisRecords(env, fetched.records);
    if (applied.ok) {
      if (
        !env.OPENDART_API_KEY?.trim() ||
        !env.FRED_API_KEY?.trim() ||
        (realtime && !env.KIS_HTS_ID?.trim())
      ) {
        const stock = await fetchKisSecretsViaUniversalAuth(
          machineAuth.config,
          fetch,
          resolveStockTarget(env),
        );
        if (stock.ok) applyOptionalRecords(env, stock.records);
      }
      return;
    }
    console.warn(
      `Infisical 머신 인증으로 KIS 설정을 불러오지 못했습니다${applied.diagnosis}. dev /kis 읽기 권한과 기존 환경변수를 확인한 뒤 npm run dev를 다시 실행하세요. 로컬 데모를 시작합니다.`,
    );
    return;
  }

  console.info('Infisical에서 KIS 모의 계좌 설정을 불러오는 중입니다.');
  const cliArgs = [
    'secrets-manager',
    'secrets',
    'get',
    ...kisVariables,
    'KIS_HTS_ID',
    '--env',
    'dev',
    '--path',
    '/kis',
    '-o',
    'json',
    '--silent',
  ];
  let result = spawnSync('infisical', cliArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 15_000,
  });
  const isTimeout = (res: typeof result) =>
    (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  const primarySucceeded = result.status === 0;
  if (isTimeout(result) && process.stdin.isTTY && process.stdout.isTTY) {
    const loginDomain = resolveInfisicalDomain(env);
    if (!loginDomain) {
      console.warn('INFISICAL_DOMAIN 형식이 올바르지 않아 대화형 로그인을 시작하지 못했습니다.');
    } else {
      console.info(
        'Infisical CLI 응답이 시간 초과되었습니다(로그인 세션 만료 가능). 대화형 로그인을 시작합니다.',
      );
      const login = spawnSync('infisical', ['login', '--domain', loginDomain], { stdio: 'inherit' });
      if (login.status === 0) {
        result = spawnSync('infisical', cliArgs, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 15_000,
        });
      }
    }
  }
  let diagnosis = '';
  if (result.status === 0) {
    try {
      const records = z.array(secretRecordSchema).parse(JSON.parse(result.stdout));
      const applied = applyKisRecords(
        env,
        records.filter(
          (record) =>
            !optionalVariables.some((k) => k === record.secretKey) ||
            record.secretValue !== '*not found*',
        ),
      );
      if (applied.ok) {
        if (primarySucceeded && optionalVariables.some((key) => !env[key]?.trim())) {
          const target = resolveStockTarget(env);
          try {
            const stock = spawnSync(
              'infisical',
              [
                'secrets-manager',
                'secrets',
                'get',
                ...optionalVariables,
                '--projectId',
                target.projectId,
                '--env',
                'dev',
                '--path',
                target.secretPath,
                '-o',
                'json',
                '--silent',
              ],
              { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 },
            );
            if (stock.status === 0 && stock.stdout) {
              const stockRecords = z.array(secretRecordSchema).parse(JSON.parse(stock.stdout));
              applyOptionalRecords(
                env,
                stockRecords.filter((record) => record.secretValue !== '*not found*'),
              );
            }
          } catch {
            /* Optional lookup failures must not affect KIS startup or expose CLI output. */
          }
        }
        return;
      }
      diagnosis = applied.diagnosis;
    } catch {
      /* CLI output may contain secrets. Report only the recovery steps below. */
    }
  } else if (isTimeout(result)) {
    diagnosis = ' (CLI 응답 시간 초과 · Infisical 로그인 세션 만료 가능)';
  }
  console.warn(
    `KIS 설정을 불러오지 못했습니다${diagnosis}. Infisical CLI 설치·로그인, dev /kis 읽기 권한과 기존 환경변수를 확인한 뒤 npm run dev를 다시 실행하세요. 로컬 데모를 시작합니다.`,
  );
}

async function runDevCliMain(): Promise<void> {
  const isolated =
    process.argv.includes('--isolated') || process.env.STOCK_DEV_DEMO_ONLY?.trim() === '1';
  const realtime = process.argv.includes('--realtime');

  if (isolated) {
    if (realtime) {
      console.error(
        '격리 개발 모드(--isolated / STOCK_DEV_DEMO_ONLY=1)에서는 KIS 실시간 WebSocket(--realtime)을 사용할 수 없습니다.',
      );
      process.exit(1);
    }
    let plan: IsolatedDevEnvironmentPlan;
    try {
      plan = prepareIsolatedDevEnvironment({ env: process.env, cwd: process.cwd() });
      await assertDevPortsAvailable([plan.webPort, plan.apiPort], '127.0.0.1', { isolated: true });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    console.info(
      `격리 개발 모드(DEMO 전용) 기동: 웹 http://127.0.0.1:${plan.webPort}/dashboard → API http://127.0.0.1:${plan.apiPort}`,
    );
    const children = [
      spawn('npm', ['run', 'dev:server'], { stdio: 'inherit', env: plan.serverEnv }),
      spawn(
        'npm',
        ['run', 'dev:web', '--', '--port', String(plan.webPort), '--strictPort'],
        { stdio: 'inherit', env: plan.webEnv },
      ),
    ];
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      children.forEach((child) => child.kill('SIGTERM'));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    children.forEach((child) =>
      child.on('exit', (code) => {
        stop();
        process.exitCode = code ?? 0;
      }),
    );
    return;
  }

  let webPort: number;
  let apiPort: number;
  try {
    webPort = parsePortInRange(
      process.env.STOCK_DEV_WEB_PORT?.trim() || '4303',
      'STOCK_DEV_WEB_PORT',
    );
    apiPort = parsePortInRange(
      process.env.STOCK_PORT?.trim() || process.env.PORT?.trim() || '4304',
      'STOCK_PORT',
    );
    if (webPort === apiPort) {
      throw new Error(`개발 웹 포트(${webPort})와 API 포트(${apiPort})는 서로 달라야 합니다.`);
    }
    assertNormalDevNotTargetingExternalProdDirs({ env: process.env, cwd: process.cwd() });
    // 자식 프로세스 기동 및 KIS 자격증명 조회 전에 포트 점유 여부를 먼저 비파괴 탐침한다.
    await assertDevPortsAvailable([webPort, apiPort], '127.0.0.1');
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const rawServerEnv: NodeJS.ProcessEnv = { ...process.env };
  delete rawServerEnv.KIS_WS_APPROVAL_KEY;
  await loadDevCredentials(rawServerEnv, realtime);
  if (realtime) {
    const rawHtsId = rawServerEnv.KIS_HTS_ID?.trim() ?? '';
    const rawWsSession = rawServerEnv.KIS_WS_SESSION?.trim() ?? '';
    if (!rawHtsId || !rawWsSession) {
      console.warn(
        '실시간 초기 설정(KIS_HTS_ID 또는 KIS_WS_SESSION)이 없어 초기 WebSocket 접속키 발급을 건너뜁니다. 로컬 서버를 시작합니다.',
      );
    } else {
      try {
        const config = Realtime.configuration(undefined, rawServerEnv);
        const appkey = rawServerEnv.KIS_APP_KEY;
        const secretkey = rawServerEnv.KIS_APP_SECRET;
        if (!appkey?.trim() || !secretkey?.trim() || !config?.htsId.trim()) throw new Error();
        const response = await fetch('https://openapivts.koreainvestment.com:29443/oauth2/Approval', {
          method: 'POST',
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grant_type: 'client_credentials', appkey, secretkey }),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error();
        const result: unknown = await response.json();
        if (
          !result ||
          typeof result !== 'object' ||
          !('approval_key' in result) ||
          typeof result.approval_key !== 'string' ||
          !result.approval_key.trim()
        ) {
          throw new Error();
        }
        rawServerEnv.KIS_WS_APPROVAL_KEY = result.approval_key;
        console.log('WebSocket 접속키 발급 성공 · 서버에만 전달 · 실제 구독은 별도 시작');
      } catch {
        console.error(
          'WebSocket 준비 실패 · Infisical 인증값·HTS ID·세션 설정·네트워크를 확인하세요. 앱을 시작하지 않습니다.',
        );
        process.exit(1);
      }
    }
  }

  rawServerEnv.STOCK_PORT = String(apiPort);
  rawServerEnv.PORT = String(apiPort);
  const serverEnv = stripInfisicalEnv(rawServerEnv);
  const webEnv = buildNormalDevWebEnv(process.env, apiPort, webPort);
  const children = [
    spawn('npm', ['run', 'dev:server'], { stdio: 'inherit', env: serverEnv }),
    spawn(
      'npm',
      ['run', 'dev:web', '--', '--port', String(webPort), '--strictPort'],
      { stdio: 'inherit', env: webEnv },
    ),
  ];
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    children.forEach((child) => child.kill('SIGTERM'));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  children.forEach((child) =>
    child.on('exit', (code) => {
      stop();
      process.exitCode = code ?? 0;
    }),
  );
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
  void runDevCliMain();
}
