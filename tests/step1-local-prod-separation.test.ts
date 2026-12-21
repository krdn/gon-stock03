import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertNormalDevNotTargetingExternalProdDirs,
  assertDevPortsAvailable,
  buildNormalDevWebEnv,
  DEV_PORT_CONFLICT_MESSAGE,
  formatDevPortConflictMessage,
  prepareIsolatedDevEnvironment,
} from '../scripts/dev.ts';
import { parseBackupCliArgs, runBackupCli } from '../scripts/backup-sqlite.ts';
import {
  assertNoSecretFilesInDirectory,
  classifySystemctlIsActiveResult,
  DEFAULT_HEALTHCHECK_RETRIES,
  DEFAULT_HEALTHCHECK_RETRY_DELAY_MS,
  defaultAcquireExclusiveFlocks,
  defaultInspectLoopbackListeners,
  defaultResolveAndVerifyGitTarget,
  evaluateKrxDeployTimeGuard,
  getStandardInitialResearchSchemaSignature,
  inspectOfflineWorkspaceDbUnsettled,
  isResearchLazyCreatedTransition,
  isSqliteSchemaCompatibleForRollback,
  parseProdCtlCliArgs,
  parseSsListenersOutput,
  probeReleaseInitialResearchSchema,
  ProdCtlError,
  promoteStagingToActiveDirectory,
  readSqliteSchemaSignature,
  RELEASE_META_FILENAME,
  resolveProdLayoutPaths,
  resolveReleaseInitialResearchSchema,
  runProdCtl,
  SAFE_DEPLOY_AUTOPILOT_PHASES,
  swapActiveAndPreviousDirectories,
  validateProdCtlPortPair,
} from '../scripts/prod-ctl.ts';
import {
  bootstrapProductionEnvironment,
  FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS,
  ProdBootstrapError,
  startProductionServerInProcess,
  validateProductionDataDirectory,
} from '../scripts/start-prod.ts';
import {
  collectProtectedLivePaths,
  FIXED_PROTECTED_LIVE_DIRS,
  RESEARCH_DB_FILENAME,
  resolveFixedProtectedLiveDirs,
  runSqliteBackup,
  SqliteBackupError,
  verifySqliteBackup,
  WORKSPACE_DB_FILENAME,
} from '../server/backup.ts';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import {
  bindDualLoopbackRuntime,
  resolveRuntimeListenerConfig,
  RuntimeListenerBindError,
} from '../server/runtime-listeners.ts';
import { Store } from '../server/store.ts';
import { buildViteUserConfig, resolveViteApiProxyTarget } from '../vite.config.ts';

async function reserveEphemeralPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolvePort(p));
    });
  });
}

async function reserveDistinctPortPair(): Promise<[number, number]> {
  const first = await reserveEphemeralPort();
  let second = await reserveEphemeralPort();
  while (second === first || second === 4303 || second === 4304) {
    second = await reserveEphemeralPort();
  }
  return [first, second];
}

function createSampleWorkspaceAndResearchDbs(dataDir: string, leaseDir: string): {
  workspacePath: string;
  researchPath: string;
} {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  chmodSync(dataDir, 0o700);
  mkdirSync(leaseDir, { recursive: true, mode: 0o700 });
  chmodSync(leaseDir, 0o700);

  const workspacePath = join(dataDir, WORKSPACE_DB_FILENAME);
  const store = new Store(workspacePath, { leaseOptions: { leaseDir } });
  store.savePaper({
    requestId: '11111111-1111-4111-8111-111111111111',
    code: '005930',
    side: 'buy',
    qty: 5,
    price: 71_000,
    createdAt: '2026-12-07T01:00:00.000Z',
    tradeDate: '2026-12-07',
    status: 'filled',
    brokerId: 'ORD-001',
    organization: '00001',
    filled: 5,
    remaining: 0,
    message: '체결 완료',
  });
  store.close();

  // 단일 파일 0600 정규화 (사이드카 제거)
  const wsNorm = new DatabaseSync(workspacePath);
  wsNorm.exec('PRAGMA journal_mode = DELETE;');
  wsNorm.close();
  for (const s of ['-wal', '-shm', '-journal']) {
    rmSync(`${workspacePath}${s}`, { force: true });
  }
  chmodSync(workspacePath, 0o600);

  const researchPath = join(dataDir, RESEARCH_DB_FILENAME);
  const rdb = new DatabaseSync(researchPath);
  rdb.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE IF NOT EXISTS research_runs (id TEXT PRIMARY KEY, dataset_sha TEXT);
    CREATE TABLE IF NOT EXISTS research_genomes (genome_id TEXT PRIMARY KEY, stage TEXT, genome_json TEXT);
    CREATE TABLE IF NOT EXISTS research_candidates (id TEXT PRIMARY KEY, run_id TEXT, genome_id TEXT, artifact_hash TEXT, eligible INTEGER, recommended_stage TEXT, evidence_json TEXT, created_at TEXT);
    CREATE TABLE IF NOT EXISTS corporate_action_events (id TEXT PRIMARY KEY, code TEXT);
    INSERT INTO research_runs (id, dataset_sha) VALUES ('run-step1', 'sha-step1');
    INSERT INTO research_genomes (genome_id, stage, genome_json) VALUES ('gen-step1', 'research_only', '{}');
  `);
  rdb.close();
  chmodSync(researchPath, 0o600);

  return { workspacePath, researchPath };
}

function snapshotDirectoryTreeState(rootDir: string): string {
  if (!existsSync(rootDir)) return 'MISSING';
  const lines: string[] = [];
  const walk = (cur: string, relPrefix: string) => {
    const names = readdirSync(cur).sort();
    for (const name of names) {
      const full = join(cur, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isDirectory()) {
        lines.push(`D:${rel}:${(st.mode & 0o777).toString(8)}`);
        walk(full, rel);
      } else {
        const hash = createHash('sha256').update(readFileSync(full)).digest('hex');
        lines.push(`F:${rel}:${(st.mode & 0o777).toString(8)}:${st.size}:${hash}`);
      }
    }
  };
  walk(rootDir, '');
  return lines.join('\n');
}

test('1. FIXED_PROTECTED_LIVE_DIRS 확장: 신규 운영 데이터·백업 경로 보호 및 개발·리허설 임시 경로 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-protected-'));
  try {
    const fakeHome = join(root, 'fake-home');
    const prodData = join(fakeHome, '.local', 'share', 'gon-stock03', 'data');
    const prodBackups = join(fakeHome, '.local', 'state', 'gon-stock03', 'backups');
    const prodRehearsal = join(fakeHome, '.local', 'state', 'gon-stock03', 'rehearsal');
    const srvData = join(fakeHome, 'srv', 'gon-stock03', 'data');
    const leaseDir = join(fakeHome, '.local', 'state', 'gon-stock03', 'account-leases');

    for (const d of [prodData, prodBackups, prodRehearsal, srvData, leaseDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    assert.ok(FIXED_PROTECTED_LIVE_DIRS.includes('/home/gon/.local/share/gon-stock03/data'));
    assert.ok(FIXED_PROTECTED_LIVE_DIRS.includes('/home/gon/.local/state/gon-stock03/backups'));
    assert.ok(FIXED_PROTECTED_LIVE_DIRS.includes('/home/gon/srv/gon-stock03/data'));

    const env: NodeJS.ProcessEnv = { HOME: fakeHome };
    const resolvedDirs = resolveFixedProtectedLiveDirs({ env });
    assert.ok(resolvedDirs.includes(prodData));
    assert.ok(resolvedDirs.includes(prodBackups));
    assert.ok(resolvedDirs.includes(srvData));

    const collected = collectProtectedLivePaths({ env, cwd: root });
    assert.ok(collected.includes(prodData));
    assert.ok(collected.includes(prodBackups));
    assert.ok(collected.includes(srvData));

    // (1-a) 일반 dev 및 dev:isolated가 보호 경로(또는 하위 경로)를 가리키면 즉시 실패
    for (const forbidden of [prodData, join(prodData, 'sub'), prodBackups, srvData]) {
      assert.throws(
        () =>
          assertNormalDevNotTargetingExternalProdDirs({
            env: { HOME: fakeHome, STOCK_DATA_DIR: forbidden },
            cwd: root,
          }),
        /보호된 운영 데이터·백업 경로/,
      );
      assert.throws(
        () =>
          prepareIsolatedDevEnvironment({
            env: { HOME: fakeHome, STOCK_DATA_DIR: forbidden },
            cwd: root,
            ensureDirectories: false,
          }),
        /격리 개발 모드에서는 보호된 운영 데이터·백업 경로/,
      );
    }

    // (1-b) 온라인 백업이 표준 백업 경로(prodBackups)에 정상 게시되고, 복원 리허설 임시 경로가 보호 경로를 가리키면 즉시 차단
    createSampleWorkspaceAndResearchDbs(prodData, leaseDir);
    const backupRun = await runSqliteBackup({
      dataDir: prodData,
      backupRootDir: prodBackups,
      env,
      cwd: root,
    });
    assert.ok(existsSync(backupRun.manifestPath));

    for (const badTemp of [prodData, prodBackups, srvData]) {
      assert.throws(
        () =>
          verifySqliteBackup({
            backupDir: prodBackups,
            liveDataDir: prodData,
            tempRootDir: badTemp,
            env,
            cwd: root,
          }),
        (err: unknown) =>
          err instanceof SqliteBackupError && err.code === 'LIVE_DB_PROTECTION_VIOLATION',
      );
    }

    // 전용 0700 rehearsal 경로에서는 정상 통과 및 임시 폴더 정리 완료
    const okVerify = verifySqliteBackup({
      backupDir: prodBackups,
      liveDataDir: prodData,
      tempRootDir: prodRehearsal,
      env,
      cwd: root,
    });
    assert.equal(okVerify.rehearsalTempCleaned, true);
    assert.equal(okVerify.databases.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2. start-prod.ts: 데이터 경로·권한·심볼릭 링크·빈 DB 금지·Infisical Fail-Closed 및 INFISICAL_* 소거 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-startprod-'));
  try {
    const dataDir = join(root, 'data');
    const leaseDir = join(root, 'leases');
    const configDir = join(root, '.config', 'gon-stock03');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    chmodSync(configDir, 0o700);
    const authFile = join(configDir, 'infisical-auth.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        clientId: 'prod-cid-secret',
        clientSecret: 'prod-csec-secret',
        projectId: 'prod-proj-id',
        domain: 'https://app.infisical.com',
      }),
      { mode: 0o600 },
    );

    // (2-a) STOCK_DATA_DIR 누락 / 상대 경로 거부
    assert.throws(
      () => validateProductionDataDirectory({ env: {} }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'DATA_DIR_MISSING_OR_RELATIVE',
    );
    assert.throws(
      () => validateProductionDataDirectory({ env: { STOCK_DATA_DIR: './relative-data' } }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'DATA_DIR_MISSING_OR_RELATIVE',
    );

    // (2-b) 빈 디렉터리만 있고 workspace.sqlite가 없을 때 암묵적 빈 DB 생성 거부
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700);
    assert.throws(
      () => validateProductionDataDirectory({ env: { STOCK_DATA_DIR: dataDir } }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'WORKSPACE_DB_MISSING',
    );

    // 정상 DB 생성 후 권한(0755 디렉터리, 0644 파일) 및 심볼릭 링크 거부 확인
    const { workspacePath } = createSampleWorkspaceAndResearchDbs(dataDir, leaseDir);
    chmodSync(dataDir, 0o755);
    assert.throws(
      () => validateProductionDataDirectory({ env: { STOCK_DATA_DIR: dataDir } }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'DATA_DIR_PERMISSION_INVALID',
    );
    chmodSync(dataDir, 0o700);

    chmodSync(workspacePath, 0o644);
    assert.throws(
      () => validateProductionDataDirectory({ env: { STOCK_DATA_DIR: dataDir } }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'DB_FILE_PERMISSION_INVALID',
    );
    chmodSync(workspacePath, 0o600);

    const symlinkDataDir = join(root, 'symlink-data');
    symlinkSync(dataDir, symlinkDataDir);
    assert.throws(
      () => validateProductionDataDirectory({ env: { STOCK_DATA_DIR: symlinkDataDir } }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'DATA_DIR_SYMLINK_FORBIDDEN',
    );

    // (2-c) 인라인 INFISICAL_CLIENT_SECRET 환경변수 지정 거부 (/proc/PID/environ 노출 방지)
    await assert.rejects(
      () =>
        bootstrapProductionEnvironment({
          env: {
            STOCK_DATA_DIR: dataDir,
            INFISICAL_AUTH_FILE: authFile,
            INFISICAL_CLIENT_SECRET: 'inline-secret-forbidden',
          },
        }),
      (e: unknown) =>
        e instanceof ProdBootstrapError && e.code === 'INLINE_INFISICAL_SECRET_FORBIDDEN',
    );

    // (2-d) infisical-auth.json 권한 위반(0644) 및 심볼릭 링크 거부 + 실패 시에도 INFISICAL_* 소거 확인
    chmodSync(authFile, 0o644);
    const failPermEnv: NodeJS.ProcessEnv = {
      STOCK_DATA_DIR: dataDir,
      INFISICAL_AUTH_FILE: authFile,
      INFISICAL_DOMAIN: 'https://app.infisical.com',
    };
    await assert.rejects(
      () => bootstrapProductionEnvironment({ env: failPermEnv }),
      (e: unknown) =>
        e instanceof ProdBootstrapError && e.code === 'AUTH_FILE_PERMISSION_INVALID',
    );
    assert.equal(
      Object.keys(failPermEnv).some((k) => k.startsWith('INFISICAL_')),
      false,
      '실패 경로에서도 INFISICAL_* 변수가 모두 소거되어야 한다',
    );
    chmodSync(authFile, 0o600);

    const authSymlink = join(configDir, 'link-auth.json');
    symlinkSync(authFile, authSymlink);
    await assert.rejects(
      () =>
        bootstrapProductionEnvironment({
          env: { STOCK_DATA_DIR: dataDir, INFISICAL_AUTH_FILE: authSymlink },
        }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'AUTH_FILE_SYMLINK_FORBIDDEN',
    );

    // (2-e) Infisical 조회 연속 실패 시 데모 폴백 없이 Fail-Closed 거부
    let failCalls = 0;
    await assert.rejects(
      () =>
        bootstrapProductionEnvironment({
          env: { STOCK_DATA_DIR: dataDir, INFISICAL_AUTH_FILE: authFile },
          retryDelaysMs: [5, 5],
          transport: (async () => {
            failCalls += 1;
            return new Response('unauthorized', { status: 401 });
          }) as typeof fetch,
        }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'INFISICAL_FETCH_FAILED',
    );
    assert.equal(failCalls, 3, '초기 1회 + 최대 2회 재시도 후 Fail-Closed 종료해야 한다');

    // (2-f) 1차 일시 장애 후 재시도 성공 + 단일 PID 인프로세스 서버 바인딩 + INFISICAL_* 완전 소거 검증
    const [primaryPort, compatPort] = await reserveDistinctPortPair();
    let loginAttempt = 0;
    const prodEnv: NodeJS.ProcessEnv = {
      HOME: root,
      HOST: '127.0.0.1',
      STOCK_PORT: String(primaryPort),
      STOCK_COMPAT_PORT: String(compatPort),
      STOCK_DATA_DIR: dataDir,
      STOCK_ACCOUNT_LEASE_DIR: leaseDir,
      GON_STOCK_KIS_IPC_DIR: join(root, 'kis-ipc'),
      INFISICAL_AUTH_FILE: authFile,
      INFISICAL_PROJECT_ID: 'leftover-meta',
    };

    const handle = await startProductionServerInProcess({
      env: prodEnv,
      retryDelaysMs: [5, 5],
      registerProcessSignals: false,
      exitOnSignal: false,
      silent: true,
      transport: (async (url) => {
        const u = String(url);
        if (u.endsWith('/api/v1/auth/universal-auth/login')) {
          loginAttempt += 1;
          if (loginAttempt === 1) {
            return new Response('temporary 503', { status: 503 });
          }
          return Response.json({ accessToken: 'ephemeral-jwt-token' });
        }
        return Response.json({
          secrets: [
            { secretKey: 'KIS_APP_KEY', secretValue: 'MockPaperAppKey12345' },
            { secretKey: 'KIS_APP_SECRET', secretValue: 'MockPaperAppSecret67890' },
            { secretKey: 'KIS_CANO', secretValue: '50123456' },
            { secretKey: 'KIS_ACNT_PRDT_CD', secretValue: '01' },
          ],
        });
      }) as typeof fetch,
    });

    try {
      assert.equal(
        Object.keys(prodEnv).some((k) => k.startsWith('INFISICAL_')),
        false,
        '주입 직후 모든 INFISICAL_* 환경변수가 완전 삭제되어야 한다',
      );
      assert.equal(handle.kis.configured(), true);
      const r1 = await fetch(`http://127.0.0.1:${handle.primaryPort}/api/state`);
      const r2 = await fetch(`http://127.0.0.1:${handle.compatPort!}/api/state`);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
    } finally {
      const stopRes = await handle.stop();
      assert.equal(stopRes.ok, true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('3. 듀얼 루프백 리스너: 비루프백/중복 거부, EADDRINUSE 롤백, dist/·API 응답 일치, 4323 Origin 403 차단, 멱등·타임아웃 종료 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-listeners-'));
  const prevCwd = process.cwd();
  try {
    // (3-a) 0.0.0.0, ::, 프로덕션 localhost, 동일 포트 중복 거부
    for (const badHost of ['0.0.0.0', '::', '192.168.0.5', 'localhost', '::1']) {
      assert.throws(
        () =>
          resolveRuntimeListenerConfig(
            { NODE_ENV: 'production', HOST: badHost, STOCK_PORT: '4404' },
            { strictProductionLoopback: true },
          ),
        /127\.0\.0\.1/,
      );
    }
    assert.throws(
      () =>
        resolveRuntimeListenerConfig({
          NODE_ENV: 'production',
          HOST: '127.0.0.1',
          STOCK_PORT: '4404',
          STOCK_COMPAT_PORT: '4404',
        }),
      /동일한 포트를 중복 지정할 수 없습니다/,
    );

    // (3-b) 보조 포트가 이미 점유(EADDRINUSE)된 경우 주 소켓 및 Store 즉시 롤백 정리
    const blocker = createNetServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const occupiedCompatPort = (blocker.address() as AddressInfo).port;
    let freePrimaryPort = await reserveEphemeralPort();
    while (freePrimaryPort === occupiedCompatPort) {
      freePrimaryPort = await reserveEphemeralPort();
    }

    const rollbackDbPath = join(root, 'rollback-workspace.sqlite');
    const rollbackLeaseDir = join(root, 'rollback-leases');
    const rollbackStore = new Store(rollbackDbPath, {
      leaseOptions: { leaseDir: rollbackLeaseDir },
    });
    const unconfKis = new KisClient(
      { key: '', secret: '', account: '', product: '' },
      fetch,
      0,
      undefined,
      Date.now,
      { ipc: false },
    );
    const rollbackServer = makeServer(rollbackStore, unconfKis, [
      occupiedCompatPort,
      freePrimaryPort,
    ]);

    try {
      await assert.rejects(
        () =>
          bindDualLoopbackRuntime({
            primaryServer: rollbackServer,
            config: {
              host: '127.0.0.1',
              primaryPort: freePrimaryPort,
              compatPort: occupiedCompatPort,
              allowedPorts: [occupiedCompatPort, freePrimaryPort],
              shutdownTimeoutMs: 1_500,
              forceExitTimeoutMs: 3_000,
            },
            redactSensitive: (s) => s,
            registerProcessSignals: false,
            exitOnSignal: false,
            silent: true,
          }),
        (err: unknown) =>
          err instanceof RuntimeListenerBindError && err.errnoCode === 'EADDRINUSE',
      );
      assert.equal(
        rollbackServer.listening,
        false,
        '보조 포트 바인딩 실패 시 이미 열렸던 주 서버 소켓이 즉시 닫혀야 한다',
      );
      assert.throws(
        () => rollbackStore.read(),
        /closed|not open/i,
        '보조 포트 바인딩 실패 시 Store까지 롤백 종료되어야 한다',
      );
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }

    // (3-c) 정상 듀얼 바인딩 시 두 포트 모두 /api/state 및 정적 dist/ 응답 일치 + 4323 Origin 403 차단 + 중복 stop() 멱등성
    const fakeCheckout = join(root, 'fake-checkout');
    mkdirSync(join(fakeCheckout, 'dist'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(fakeCheckout, 'dist', 'index.html'),
      '<!doctype html><title>GON-STEP1-DIST</title>',
      { mode: 0o600 },
    );
    process.chdir(fakeCheckout);

    const [pPort, cPort] = await reserveDistinctPortPair();
    const dualStore = new Store(join(root, 'dual-workspace.sqlite'), {
      leaseOptions: { leaseDir: join(root, 'dual-leases') },
    });
    const dualServer = makeServer(dualStore, unconfKis, [cPort, pPort]);
    const runtime = await bindDualLoopbackRuntime({
      primaryServer: dualServer,
      config: {
        host: '127.0.0.1',
        primaryPort: pPort,
        compatPort: cPort,
        allowedPorts: [cPort, pPort],
        shutdownTimeoutMs: 2_000,
        forceExitTimeoutMs: 4_000,
      },
      redactSensitive: (s) => s,
      registerProcessSignals: false,
      exitOnSignal: false,
      silent: true,
    });

    const [apiPrimary, apiCompat, htmlPrimary, htmlCompat, crossOrigin4323] = await Promise.all([
      fetch(`http://127.0.0.1:${pPort}/api/state`),
      fetch(`http://127.0.0.1:${cPort}/api/state`),
      fetch(`http://127.0.0.1:${pPort}/dashboard`),
      fetch(`http://127.0.0.1:${cPort}/dashboard`),
      fetch(`http://127.0.0.1:${pPort}/api/state`, {
        headers: { Origin: 'http://127.0.0.1:4323' },
      }),
    ]);

    assert.equal(apiPrimary.status, 200);
    assert.equal(apiCompat.status, 200);
    const bodyP = (await apiPrimary.json()) as { instanceId: string };
    const bodyC = (await apiCompat.json()) as { instanceId: string };
    assert.equal(bodyP.instanceId, bodyC.instanceId, '두 포트가 동일 서버 인스턴스를 공유해야 한다');

    assert.equal(htmlPrimary.status, 200);
    assert.equal(htmlCompat.status, 200);
    assert.equal(await htmlPrimary.text(), await htmlCompat.text());
    assert.equal(
      crossOrigin4323.status,
      403,
      '격리 개발(4323) Origin의 운영 서버 API 요청은 403으로 차단되어야 한다',
    );

    // 중복 stop() 동시 호출 시 직렬·멱등 종료 확인
    const [stop1, stop2] = await Promise.all([runtime.stop(), runtime.stop()]);
    assert.equal(stop1.ok, true);
    assert.deepEqual(stop1, stop2);

    // (3-c2) 한쪽 서버만 기동된 단일 포트 모드 및 부트스트랩 직후 중복 시그널(SIGINT/SIGTERM) 멱등 직렬 종료 확인
    const singlePort = await reserveEphemeralPort();
    const singleStore = new Store(join(root, 'single-workspace.sqlite'), {
      leaseOptions: { leaseDir: join(root, 'single-leases') },
    });
    const singleServer = makeServer(singleStore, unconfKis, [4303, singlePort]);
    const singleRuntime = await bindDualLoopbackRuntime({
      primaryServer: singleServer,
      config: {
        host: '127.0.0.1',
        primaryPort: singlePort,
        compatPort: null,
        allowedPorts: [4303, singlePort],
        shutdownTimeoutMs: 1_500,
        forceExitTimeoutMs: 3_000,
      },
      redactSensitive: (s) => s,
      registerProcessSignals: true,
      exitOnSignal: false,
      silent: true,
    });
    assert.equal(singleRuntime.compatServer, null);
    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGINT', 'SIGINT');
    const singleStop = await singleRuntime.stop();
    assert.equal(singleStop.ok, true);
    assert.equal(singleServer.listening, false);

    // (3-d) compatServer 드레인 타임아웃 시 store.close({ preserveHeldLeases: true }) 보존 경로 연동 검증
    const [pTimeoutPort, cTimeoutPort] = await reserveDistinctPortPair();
    const preserveLeaseDir = join(root, 'preserve-leases');
    const preserveStore = new Store(join(root, 'preserve-workspace.sqlite'), {
      leaseOptions: { leaseDir: preserveLeaseDir },
    });
    const configuredKis = new KisClient(
      {
        key: 'MockKeyPreserve123',
        secret: 'MockSecPreserve456',
        account: '50987654',
        product: '01',
      },
      fetch,
      0,
      undefined,
      Date.now,
      { ipc: false },
    );
    const fp = configuredKis.accountFingerprint();
    preserveStore.accountLease.acquire(fp);

    const preservePrimary = makeServer(preserveStore, configuredKis, [
      cTimeoutPort,
      pTimeoutPort,
    ]);
    // compatServer 요청에 대해 의도적으로 응답을 끝내지 않는 지연 경로 추가
    preservePrimary.on('request', (req, res) => {
      if (req.url === '/__hang_for_drain_test') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('partial');
      }
    });

    const timeoutRuntime = await bindDualLoopbackRuntime({
      primaryServer: preservePrimary,
      config: {
        host: '127.0.0.1',
        primaryPort: pTimeoutPort,
        compatPort: cTimeoutPort,
        allowedPorts: [cTimeoutPort, pTimeoutPort],
        shutdownTimeoutMs: 180,
        forceExitTimeoutMs: 2_000,
      },
      redactSensitive: (s) => s,
      registerProcessSignals: false,
      exitOnSignal: false,
      silent: true,
    });

    // compatServer에 미완료 스트리밍 연결을 열어 closeCompat 타임아웃 유발
    const hungReq = httpRequest({
      host: '127.0.0.1',
      port: cTimeoutPort,
      path: '/api/events/read',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${cTimeoutPort}`,
        Origin: `http://127.0.0.1:${cTimeoutPort}`,
        'X-Workbench': 'local',
        'Content-Type': 'application/json',
        'Content-Length': '500',
      },
    });
    hungReq.on('error', () => {
      /* closeAllConnections 강제 종료 시 ECONNRESET 정상 */
    });
    hungReq.write('{"ids":[');
    await new Promise((r) => setTimeout(r, 40));

    const timedOutStop = await timeoutRuntime.stop();
    hungReq.destroy();

    assert.equal(timedOutStop.compatTimedOut, true);
    assert.equal(timedOutStop.ok, false);
    assert.equal(
      timedOutStop.leasePreserved,
      true,
      'compatServer 드레인 타임아웃 시 계좌 배타 Lease가 디스크에 preserve_until_exit=1로 보존되어야 한다',
    );
    assert.ok(timedOutStop.steps.includes('retain_account_lease_on_unconfirmed_drain'));
  } finally {
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test('4. dev.ts & vite.config.ts: 포트 점유 한국어 차단 및 --isolated(STOCK_DEV_DEMO_ONLY=1) 완전 격리 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-dev-isolated-'));
  try {
    // (4-a) 포트 점유 시 KIS 조회 시도 없이 즉시 한국어 안내 출력 및 비0 종료
    const occupiedServer = createNetServer();
    await new Promise<void>((r) => occupiedServer.listen(0, '127.0.0.1', r));
    const busyPort = (occupiedServer.address() as AddressInfo).port;
    let companionPort = await reserveEphemeralPort();
    while (companionPort === busyPort) {
      companionPort = await reserveEphemeralPort();
    }

    try {
      assert.equal(formatDevPortConflictMessage([4303, 4304], '127.0.0.1'), DEV_PORT_CONFLICT_MESSAGE);
      await assert.rejects(
        () => assertDevPortsAvailable([busyPort, companionPort], '127.0.0.1'),
        (err: unknown) =>
          err instanceof Error &&
          err.message === formatDevPortConflictMessage([busyPort, companionPort], '127.0.0.1') &&
          err.message.includes(String(busyPort)) &&
          err.message.includes(String(companionPort)),
      );

      const cliRes = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/dev.ts'], {
        cwd: resolve('.'),
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          STOCK_DEV_WEB_PORT: String(busyPort),
          STOCK_PORT: String(companionPort),
          INFISICAL_AUTH_FILE: join(root, 'must-not-be-read.json'),
        },
      });
      assert.notEqual(cliRes.status, 0);
      assert.ok(cliRes.stderr.includes('npm run dev:isolated'));
      assert.ok(cliRes.stderr.includes(String(busyPort)));
      assert.ok(cliRes.stderr.includes(String(companionPort)));
      assert.equal(
        cliRes.stdout.includes('Infisical'),
        false,
        '포트 충돌 시 Infisical 조회를 시도하면 안 된다',
      );
    } finally {
      await new Promise<void>((r) => occupiedServer.close(() => r()));
    }

    // (4-b) --isolated 환경 조립: KIS/INFISICAL/OPENDART/WEBHOOK 변수 전수 제거 + 0700 격리 경로 + 운영 포트 거부
    const plan = prepareIsolatedDevEnvironment({
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        KIS_APP_KEY: 'leak-app',
        KIS_APP_SECRET: 'leak-sec',
        KIS_CANO: '12345678',
        KIS_ACNT_PRDT_CD: '01',
        KIS_HTS_ID: 'leak-hts',
        INFISICAL_CLIENT_ID: 'leak-cid',
        INFISICAL_CLIENT_SECRET: 'leak-csec',
        OPENDART_API_KEY: 'leak-dart',
        GON_STOCK_ALERT_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/S',
      },
    });

    assert.equal(plan.webPort, 4323);
    assert.equal(plan.apiPort, 4324);
    assert.equal(plan.serverEnv.STOCK_DEV_DEMO_ONLY, '1');
    assert.equal(plan.webEnv.STOCK_DEV_DEMO_ONLY, '1');
    assert.equal(plan.webEnv.STOCK_API_PROXY_TARGET, 'http://127.0.0.1:4324');
    assert.equal(
      plan.serverEnv.STOCK_ACCOUNT_LEASE_DIR,
      join(root, '.local', 'isolated-runtime', 'account-leases'),
    );
    assert.equal(
      plan.serverEnv.GON_STOCK_KIS_IPC_DIR,
      join(root, '.local', 'isolated-runtime', 'kis-ipc'),
    );
    assert.equal(lstatSync(plan.accountLeaseDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(plan.kisIpcDir).mode & 0o777, 0o700);

    for (const envBag of [plan.serverEnv, plan.webEnv]) {
      for (const k of Object.keys(envBag)) {
        assert.equal(
          k.startsWith('KIS_') ||
            k.startsWith('INFISICAL_') ||
            k.startsWith('OPENDART_') ||
            k.startsWith('GON_STOCK_ALERT_'),
          false,
          `격리 환경에 민감 변수(${k})가 남아 있으면 안 된다`,
        );
      }
    }

    assert.throws(
      () =>
        prepareIsolatedDevEnvironment({
          cwd: root,
          env: { HOME: root, STOCK_PORT: '4304' },
          ensureDirectories: false,
        }),
      /운영 포트\(4303\/4304\)/,
    );

    // (4-c) vite.config.ts 프록시 가드: STOCK_DEV_DEMO_ONLY=1일 때 4303/4304 프록시 즉시 에러
    assert.equal(resolveViteApiProxyTarget({}), 'http://127.0.0.1:4304');
    assert.equal(
      resolveViteApiProxyTarget({
        STOCK_DEV_DEMO_ONLY: '1',
        STOCK_API_PROXY_TARGET: 'http://127.0.0.1:4324',
      }),
      'http://127.0.0.1:4324',
    );
    for (const forbiddenTarget of [
      undefined,
      'http://127.0.0.1:4304',
      'http://127.0.0.1:4303',
      'http://localhost:4304',
    ]) {
      assert.throws(
        () =>
          resolveViteApiProxyTarget({
            STOCK_DEV_DEMO_ONLY: '1',
            ...(forbiddenTarget ? { STOCK_API_PROXY_TARGET: forbiddenTarget } : {}),
          }),
        /격리 개발 모드\(STOCK_DEV_DEMO_ONLY=1\)에서는 운영 포트\(4303\/4304\)로 프록시할 수 없습니다/,
      );
    }

    // (4-d) [P3-1] 일반 개발 모드에서도 STOCK_PORT 변경 시 webEnv에 STOCK_API_PROXY_TARGET이 정확히 전달되고 민감 변수가 제거됨을 검증
    const normalWebEnv = buildNormalDevWebEnv(
      {
        PATH: process.env.PATH,
        HOME: root,
        STOCK_PORT: '4354',
        KIS_APP_KEY: 'secret-kis-key',
        INFISICAL_CLIENT_SECRET: 'secret-infisical',
        OPENDART_API_KEY: 'secret-dart',
        FRED_API_KEY: 'secret-fred',
      },
      4354,
      4353,
    );
    assert.equal(normalWebEnv.STOCK_API_PROXY_TARGET, 'http://127.0.0.1:4354');
    assert.equal(normalWebEnv.STOCK_DEV_WEB_PORT, '4353');
    assert.equal(resolveViteApiProxyTarget(normalWebEnv), 'http://127.0.0.1:4354');
    assert.equal(normalWebEnv.KIS_APP_KEY, undefined);
    assert.equal(normalWebEnv.INFISICAL_CLIENT_SECRET, undefined);
    assert.equal(normalWebEnv.OPENDART_API_KEY, undefined);
    assert.equal(normalWebEnv.FRED_API_KEY, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('5. prod-ctl.ts: KRX 시간 가드, flock 경합, 무장/미결 차단, init·deploy·자동롤백·스키마변경차단·restore·--dry-run 무변이 전수 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-prodctl-'));
  try {
    // (5-a) KRX 시간 가드: 평일 08:00~16:45 KST 차단, 18:00 KST 허용, 달력 만료(2028) Fail-Closed 차단
    for (const blockedIso of [
      '2026-12-07T08:00:00+09:00',
      '2026-12-07T11:30:00+09:00',
      '2026-12-07T16:10:00+09:00',
      '2026-12-07T16:45:00+09:00',
    ]) {
      const g = evaluateKrxDeployTimeGuard(Date.parse(blockedIso));
      assert.equal(g.allowed, false, `${blockedIso}는 차단되어야 한다`);
      assert.equal(g.reasonCode, 'KRX_TRADING_HOURS_BLOCKED');
    }

    const postClose = evaluateKrxDeployTimeGuard(Date.parse('2026-12-07T18:00:00+09:00'));
    assert.equal(postClose.allowed, true);

    for (const staleIso of [
      '2028-01-10T18:00:00+09:00',
      '2028-01-15T18:00:00+09:00', // 토요일이라도 달력 만료 시 Fail-Closed!
    ]) {
      const stale = evaluateKrxDeployTimeGuard(Date.parse(staleIso));
      assert.equal(stale.allowed, false);
      assert.equal(stale.reasonCode, 'CALENDAR_STALE_OR_INVALID');
    }

    // (5-b) 실제 커널 flock 배타 잠금 경합 검증
    const lockFile = join(root, 'locks', 'prod-ops.lock');
    const releaseFirst = await defaultAcquireExclusiveFlocks([lockFile]);
    await assert.rejects(
      () => defaultAcquireExclusiveFlocks([lockFile]),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LOCK_CONTENTION',
    );
    await releaseFirst();
    const releaseAgain = await defaultAcquireExclusiveFlocks([lockFile]);
    await releaseAgain();

    // (5-c) init --import-from + --dry-run 무변이 검증 (deps 전용 경로/잠금/정지 상태 주입)
    const fakeHome = join(root, 'prod-home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const legacySrcDir = join(root, 'legacy-local');
    createSampleWorkspaceAndResearchDbs(legacySrcDir, join(root, 'legacy-leases'));
    // 원본 폴더에 account-leases.sqlite 및 가짜 -wal 파일이 있어도 이관 시 제외되는지 확인
    writeFileSync(join(legacySrcDir, 'account-leases.sqlite'), 'must-not-copy', { mode: 0o600 });

    const stoppedInitSystemctl = {
      isActive: async () => 'inactive',
      getMainPid: async () => null,
      start: async () => {},
      stop: async () => {},
    };

    const beforeInitDryRun = snapshotDirectoryTreeState(fakeHome);
    const initDry = await runProdCtl({
      subcommand: 'init',
      dryRun: true,
      importFromDir: legacySrcDir,
      deps: {
        homeDir: fakeHome,
        kisLockPath: kisLock,
        systemctl: stoppedInitSystemctl,
        inspectLoopbackListeners: async () => [],
      },
    });
    assert.equal(initDry.dryRun, true);
    assert.equal(
      snapshotDirectoryTreeState(fakeHome),
      beforeInitDryRun,
      'init --dry-run은 단 1바이트도 생성·수정하면 안 된다',
    );

    const postCloseMs = Date.parse('2026-12-07T18:00:00+09:00');
    const initReal = await runProdCtl({
      subcommand: 'init',
      importFromDir: legacySrcDir,
      deps: {
        now: () => postCloseMs,
        homeDir: fakeHome,
        kisLockPath: kisLock,
        systemctl: stoppedInitSystemctl,
        inspectLoopbackListeners: async () => [],
      },
    });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    assert.equal(initReal.rehearsalTempCleaned, true);
    assert.equal(existsSync(join(layout.dataDir, WORKSPACE_DB_FILENAME)), true);
    assert.equal(existsSync(join(layout.dataDir, RESEARCH_DB_FILENAME)), true);
    assert.equal(
      existsSync(join(layout.dataDir, 'account-leases.sqlite')),
      false,
      'account-leases.sqlite는 운영 데이터 디렉터리로 복사되면 안 된다',
    );
    assert.equal(lstatSync(join(layout.dataDir, WORKSPACE_DB_FILENAME)).mode & 0o777, 0o600);
    assert.equal(
      (initReal.tableCounts as Record<string, number>)['workspace.paper_orders'],
      1,
    );

    // (5-d) 모의 서비스 하네스로 무장(armed=true) 및 미결 주문(sending) 시 배포 거부 검증
    let mockServiceActive = 'active';
    const mockMainPid = 42420;
    let mockArmed = true;
    let mockLedgerOrders: Array<{ status: string }> = [];
    let mockHealthHealthy = true;
    let mutateSchemaOnNextStart = false;

    const fakeRepo = join(root, 'fake-repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });

    const makeDeps = (nowMs = postCloseMs) => ({
      now: () => nowMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 1,
      healthcheckRetryDelayMs: 5,
      systemctl: {
        isActive: async () => mockServiceActive,
        getMainPid: async () => (mockServiceActive === 'active' ? mockMainPid : null),
        stop: async () => {
          mockServiceActive = 'inactive';
        },
        start: async () => {
          mockServiceActive = 'active';
          if (mutateSchemaOnNextStart) {
            const db = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
            db.exec('PRAGMA user_version = 99;');
            db.close();
          }
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        mockServiceActive === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mockMainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (mockServiceActive !== 'active' || !mockHealthHealthy) {
          return { status: 503, body: { error: 'unhealthy' } };
        }
        if (url.endsWith('/api/kis/ledger')) {
          return { status: 200, body: { orders: mockLedgerOrders } };
        }
        if (url.endsWith('/api/research/overview')) {
          return { status: 200, body: { ok: true } };
        }
        return {
          status: 200,
          body: {
            autopilot: { armed: mockArmed, phase: mockArmed ? 'live_ws' : 'disarmed' },
            foreignOrders: [],
          },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `release:${targetSha}`, {
          mode: 0o600,
        });
      },
    });

    // armed === true 차단
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          deps: makeDeps(),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_AUTOPILOT_ARMED',
    );

    // armed === false이나 비종결(sending) 주문 존재 시 차단
    mockArmed = false;
    mockLedgerOrders = [{ status: 'sending' }];
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          deps: makeDeps(),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_UNSETTLED_ORDERS',
    );
    mockLedgerOrders = [];

    // (5-e) deploy --dry-run 무변이 증명 후 v1 정상 배포
    const beforeDeployDry = snapshotDirectoryTreeState(fakeHome);
    const deployDry = await runProdCtl({
      subcommand: 'deploy',
      dryRun: true,
      sourceRepoDir: fakeRepo,
      targetRef: '1111111111111111111111111111111111111111',
      deps: makeDeps(),
    });
    assert.equal(deployDry.dryRun, true);
    assert.equal(
      snapshotDirectoryTreeState(fakeHome),
      beforeDeployDry,
      'deploy --dry-run은 단 1바이트도 변경하면 안 된다',
    );

    const shaV1 = '1111111111111111111111111111111111111111';
    const deployV1 = await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: makeDeps(postCloseMs + 10_000),
    });
    assert.equal(deployV1.activeSha, shaV1);
    assert.equal(
      readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'),
      `release:${shaV1}`,
    );

    // (5-f) v2 배포 중 헬스체크 실패 시 스키마 불변이면 라이브 DB를 덮어쓰지 않고 v1으로 자동 코드 롤백!
    const shaV2Bad = '2222222222222222222222222222222222222222';
    let startCountForRollback = 0;
    const baseDeps = makeDeps(postCloseMs + 20_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV2Bad,
          deps: {
            ...baseDeps,
            systemctl: {
              ...baseDeps.systemctl,
              start: async () => {
                mockServiceActive = 'active';
                startCountForRollback += 1;
                // 첫 기동(v2)은 헬스체크 실패, 자동 롤백 재기동(v1)은 성공
                mockHealthHealthy = startCountForRollback >= 2;
                if (startCountForRollback === 1) {
                  // v2 기동 도중 라이브 원장에 체결 레코드 1건이 추가되었다고 가정(롤백이 DB를 덮어쓰면 사라짐!)
                  const liveStore = new Store(join(layout.dataDir, WORKSPACE_DB_FILENAME), {
                    leaseOptions: { leaseDir: layout.accountLeasesDir },
                  });
                  liveStore.savePaper({
                    requestId: '22222222-2222-4222-8222-222222222222',
                    code: '000660',
                    side: 'buy',
                    qty: 2,
                    price: 120_000,
                    createdAt: '2026-12-07T09:05:00.000Z',
                    tradeDate: '2026-12-07',
                    status: 'filled',
                    brokerId: 'ORD-002',
                    organization: '00001',
                    filled: 2,
                    remaining: 0,
                    message: '체결 보존 검증',
                  });
                  liveStore.close();
                }
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError && e.code === 'HEALTHCHECK_FAILED_AUTO_ROLLED_BACK',
    );
    assert.equal(
      readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'),
      `release:${shaV1}`,
      '헬스체크 실패 시 직전 릴리스(v1)로 코드가 자동 복귀되어야 한다',
    );
    const afterAutoRollbackSig = readSqliteSchemaSignature(layout.dataDir);
    assert.equal(
      afterAutoRollbackSig.tableCounts['workspace.paper_orders'],
      2,
      '자동 코드 롤백은 라이브 SQLite 원장의 신규 레코드를 절대 덮어쓰면 안 된다',
    );

    // (5-g) v2 정상 배포 후 수동 1명령 rollback 성공 검증
    mockHealthHealthy = true;
    const shaV2Good = '3333333333333333333333333333333333333333';
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV2Good,
      deps: makeDeps(postCloseMs + 30_000),
    });
    assert.equal(
      readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'),
      `release:${shaV2Good}`,
    );

    const rollbackRes = await runProdCtl({
      subcommand: 'rollback',
      deps: makeDeps(postCloseMs + 40_000),
    });
    assert.equal(rollbackRes.activeSha, shaV1);
    assert.equal(
      readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'),
      `release:${shaV1}`,
    );

    // (5-h) 배포 후 헬스체크 실패 + DB 스키마(PRAGMA user_version) 변경 시 자동 코드 롤백 차단 및 restore 안내
    mockHealthHealthy = false;
    mutateSchemaOnNextStart = true;
    const shaV3MigrationFail = '4444444444444444444444444444444444444444';
    let capturedRestoreMsg = '';
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV3MigrationFail,
          deps: {
            ...makeDeps(postCloseMs + 50_000),
            // 배포 전 사전 체크는 통과하도록 첫 /api/state만 정상 응답
            fetchJson: async (url: string) => {
              if (!mutateSchemaOnNextStart || mockServiceActive !== 'active') {
                return { status: 503, body: null };
              }
              // user_version이 아직 0일 때(정지 전 사전 검증)는 200, 기동 후 user_version=99가 되면 503 실패
              const uv = readSqliteSchemaSignature(layout.dataDir).workspaceUserVersion;
              if (uv === 99) {
                return { status: 503, body: { error: 'migration broken' } };
              }
              if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
              return {
                status: 200,
                body: { autopilot: { armed: false, phase: 'disarmed' }, foreignOrders: [] },
              };
            },
          },
        }),
      (e: unknown) => {
        if (e instanceof Error) capturedRestoreMsg = e.message;
        return (
          e instanceof ProdCtlError &&
          e.code === 'HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED'
        );
      },
    );
    assert.match(capturedRestoreMsg, /restore --snapshot .* --confirm-restore/);
    assert.equal(mockServiceActive, 'inactive');
    mutateSchemaOnNextStart = false;

    // (5-i) restore --confirm-restore: 확인 플래그 누락 거부, 서비스 정지 확인, 기존 DB 대피, 잔존 -wal/-shm 삭제, 0600 복원
    const initSnapshotName = String(initReal.initialSnapshotName);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'restore',
          snapshotName: initSnapshotName,
          confirmRestore: false,
          deps: makeDeps(),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'RESTORE_CONFIRMATION_REQUIRED',
    );

    // 잔존 -wal/-shm 더미 파일 생성하여 복원 시 완전 제거되는지 검증
    const staleWal = join(layout.dataDir, `${WORKSPACE_DB_FILENAME}-wal`);
    const staleShm = join(layout.dataDir, `${WORKSPACE_DB_FILENAME}-shm`);
    writeFileSync(staleWal, 'stale-wal-bytes', { mode: 0o600 });
    writeFileSync(staleShm, 'stale-shm-bytes', { mode: 0o600 });

    const beforeRestoreDry = snapshotDirectoryTreeState(fakeHome);
    const restoreDry = await runProdCtl({
      subcommand: 'restore',
      dryRun: true,
      snapshotName: initSnapshotName,
      confirmRestore: true,
      deps: makeDeps(),
    });
    assert.equal(restoreDry.dryRun, true);
    assert.equal(snapshotDirectoryTreeState(fakeHome), beforeRestoreDry);

    const restoreReal = await runProdCtl({
      subcommand: 'restore',
      snapshotName: initSnapshotName,
      confirmRestore: true,
      deps: makeDeps(postCloseMs + 60_000),
    });
    assert.equal(existsSync(staleWal), false, '잔존 -wal 파일이 완전 삭제되어야 한다');
    assert.equal(existsSync(staleShm), false, '잔존 -shm 파일이 완전 삭제되어야 한다');
    assert.equal(
      existsSync(join(String(restoreReal.evacuateDir), `${WORKSPACE_DB_FILENAME}-wal`)),
      true,
      '복원 전 라이브 DB 및 WAL이 pre-restore 대피 디렉터리에 보존되어야 한다',
    );
    assert.equal(lstatSync(join(layout.dataDir, WORKSPACE_DB_FILENAME)).mode & 0o777, 0o600);
    const restoredSig = readSqliteSchemaSignature(layout.dataDir);
    assert.equal(restoredSig.workspaceUserVersion, 0);
    assert.equal(
      restoredSig.tableCounts['workspace.paper_orders'],
      1,
      '초기 스냅샷 시점(주문 1건)으로 정확히 복원되어야 한다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('6. [P1-1] 실제 임시 Git 저장소 시크릿 스캔: 미추적 .secrets/infisical-dev.json(0600) 정상 허용 및 git add/commit 시크릿 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-p1-git-secrets-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const realRepo = join(root, 'real-git-repo');
    mkdirSync(realRepo, { recursive: true, mode: 0o700 });
    chmodSync(realRepo, 0o700);

    const runGit = (args: readonly string[]) => {
      const res = spawnSync('git', ['-C', realRepo, ...args], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          HOME: root,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      });
      assert.equal(res.status, 0, `git ${args.join(' ')} 실패: ${res.stderr}`);
      return res.stdout.trim();
    };

    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.email', 'ops-test@example.invalid']);
    runGit(['config', 'user.name', 'Ops Test']);

    writeFileSync(
      join(realRepo, '.gitignore'),
      '.env\n.env.*\n!.env.example\n.secrets/\n*.pem\n*.key\n*.p12\n*.pfx\n',
      { mode: 0o600 },
    );
    writeFileSync(join(realRepo, '.env.example'), 'STOCK_PORT=4304\n', { mode: 0o600 });
    mkdirSync(join(realRepo, 'src'), { recursive: true, mode: 0o700 });
    writeFileSync(join(realRepo, 'src', 'app.ts'), 'export const ok = true;\n', { mode: 0o600 });
    runGit(['add', '.gitignore', '.env.example', 'src/app.ts']);
    runGit(['commit', '-m', 'chore: initial clean commit']);
    const cleanSha = runGit(['rev-parse', 'HEAD']);
    runGit(['update-ref', 'refs/remotes/origin/main', cleanSha]);

    // 실제 개발 체크아웃처럼 .gitignore 처리된 미추적 .secrets/infisical-dev.json (0700 / 0600) 배치
    const untrackedSecretsDir = join(realRepo, '.secrets');
    mkdirSync(untrackedSecretsDir, { recursive: true, mode: 0o700 });
    chmodSync(untrackedSecretsDir, 0o700);
    writeFileSync(
      join(untrackedSecretsDir, 'infisical-dev.json'),
      JSON.stringify({ clientId: 'dev-local-only' }),
      { mode: 0o600 },
    );
    chmodSync(join(untrackedSecretsDir, 'infisical-dev.json'), 0o600);

    const postCloseMs = Date.parse('2026-12-07T18:10:00+09:00');
    let serviceActive = 'inactive';
    const mainPid = 51510;

    // 1) 초기 원장 준비 후 resolveAndVerifyGitTarget을 mock하지 않은 실제 Git 저장소에서 deploy --dry-run 및 deploy 성공!
    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: {
        now: () => postCloseMs,
        homeDir: fakeHome,
        kisLockPath: kisLock,
        systemctl: {
          isActive: async () => serviceActive,
          getMainPid: async () => null,
          start: async () => {},
          stop: async () => {},
        },
        inspectLoopbackListeners: async () => [],
      },
    });

    const makeRealGitDeps = () => ({
      now: () => postCloseMs + 5_000,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 1,
      healthcheckRetryDelayMs: 5,
      systemctl: {
        isActive: async () => serviceActive,
        getMainPid: async () => (serviceActive === 'active' ? mainPid : null),
        stop: async () => {
          serviceActive = 'inactive';
        },
        start: async () => {
          serviceActive = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        serviceActive === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (serviceActive !== 'active') return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: { autopilot: { armed: false, phase: 'disarmed' }, foreignOrders: [] },
        };
      },
      // git archive 추출까지 실제로 수행해 미추적 .secrets가 스테이징에 포함되지 않음을 함께 검증
      buildReleaseInStaging: async ({
        sourceRepoDir,
        targetSha,
        stagingDir,
      }: {
        sourceRepoDir: string;
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        chmodSync(stagingDir, 0o700);
        const tarFile = join(root, 'verify-archive.tar');
        const arch = spawnSync(
          'git',
          ['-C', sourceRepoDir, 'archive', '--format=tar', '-o', tarFile, targetSha],
          { encoding: 'utf8' },
        );
        assert.equal(arch.status, 0);
        const untar = spawnSync('tar', ['-xf', tarFile, '-C', stagingDir], { encoding: 'utf8' });
        assert.equal(untar.status, 0);
        rmSync(tarFile, { force: true });
        assert.equal(
          existsSync(join(stagingDir, '.secrets')),
          false,
          'git archive 추출물에는 미추적 .secrets 디렉터리가 포함되면 안 된다',
        );
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `ok:${targetSha}`, { mode: 0o600 });
      },
    });

    const dryRes = await runProdCtl({
      subcommand: 'deploy',
      dryRun: true,
      offlineService: true,
      sourceRepoDir: realRepo,
      deps: makeRealGitDeps(),
    });
    assert.equal(dryRes.targetSha, cleanSha);

    const deployRes = await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: realRepo,
      deps: makeRealGitDeps(),
    });
    assert.equal(deployRes.activeSha, cleanSha);

    // 2) 반대로 .env가 git add(추적)된 경우 SECRET_FILE_DETECTED로 즉시 차단
    writeFileSync(join(realRepo, '.env'), 'DUMMY_FLAG=1\n', { mode: 0o600 });
    runGit(['add', '-f', '.env']);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          dryRun: true,
          sourceRepoDir: realRepo,
          deps: makeRealGitDeps(),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'SECRET_FILE_DETECTED',
    );
    runGit(['rm', '-f', '.env']);

    // 3) .secrets/leak.json 또는 *infisical-auth*.json이 커밋된 경우에도 SECRET_FILE_DETECTED로 즉시 차단
    for (const badRelPath of ['.secrets/leak.json', 'config/prod-infisical-auth.json']) {
      const fullBad = join(realRepo, badRelPath);
      mkdirSync(join(fullBad, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(fullBad, '{"placeholder":true}\n', { mode: 0o600 });
      runGit(['add', '-f', badRelPath]);
      runGit(['commit', '-m', `test: bad tracked file ${badRelPath}`]);
      const badSha = runGit(['rev-parse', 'HEAD']);
      runGit(['update-ref', 'refs/remotes/origin/main', badSha]);

      await assert.rejects(
        () =>
          runProdCtl({
            subcommand: 'deploy',
            dryRun: true,
            sourceRepoDir: realRepo,
            deps: makeRealGitDeps(),
          }),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'SECRET_FILE_DETECTED',
        `커밋된 ${badRelPath}는 SECRET_FILE_DETECTED로 차단되어야 한다`,
      );

      runGit(['reset', '--hard', cleanSha]);
      runGit(['update-ref', 'refs/remotes/origin/main', cleanSha]);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('7. [P1-2] prod-ctl.ts 운영 CLI Hard Gate 우회 플래그(--now-iso, --kis-lock-path, --home-dir 등) 완전 제거 및 비0 종료 검증', () => {
  for (const forbiddenArgv of [
    ['deploy', '--now-iso', '2026-12-07T18:00:00+09:00'],
    ['deploy', '--kis-lock-path', '/tmp/fake-bypass.lock'],
    ['status', '--home-dir', '/tmp/fake-home'],
    ['restore', '--primary-port', '59999'],
    ['restore', '--compat-port', '59998'],
  ]) {
    assert.throws(
      () => parseProdCtlCliArgs(forbiddenArgv),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'INVALID_ARGS',
      `CLI 인자 ${forbiddenArgv.join(' ')}는 INVALID_ARGS로 거부되어야 한다`,
    );
  }

  for (const cliFlags of [
    ['status', '--now-iso', '2026-12-07T18:00:00+09:00'],
    ['status', '--kis-lock-path', '/tmp/fake-bypass.lock'],
    ['status', '--home-dir', '/tmp/fake-home'],
  ]) {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/prod-ctl.ts', ...cliFlags], {
      cwd: resolve('.'),
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(res.status, 0, `${cliFlags.join(' ')} 전달 시 비0 종료되어야 한다`);
    const parsedErr = JSON.parse(res.stderr) as { ok: boolean; code: string };
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.code, 'INVALID_ARGS');
  }
});

test('8. [P2-1 & P2-3 & P2-4] TOCTOU 시간 가드 재검증, 자동 롤백 2차 헬스체크 실패 안전 정지, rollback 메타데이터 누락·손상 Fail-Closed 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-p2-toctou-rollback-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });

    let currentNowMs = Date.parse('2026-12-07T07:58:00+09:00'); // 07:58 KST (차단창 진입 2분 전)
    let serviceActive = 'inactive';
    const mainPid = 61610;
    let stopCount = 0;
    let healthPass = true;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: {
        now: () => currentNowMs,
        homeDir: fakeHome,
        kisLockPath: kisLock,
        systemctl: {
          isActive: async () => serviceActive,
          getMainPid: async () => null,
          start: async () => {},
          stop: async () => {},
        },
        inspectLoopbackListeners: async () => [],
      },
    });

    const makeDeps = (extra?: { advanceClockInBuildToIso?: string; advanceClockInLockToIso?: string }) => ({
      now: () => currentNowMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 0,
      healthcheckRetryDelayMs: 0,
      ...(extra?.advanceClockInLockToIso
        ? {
            acquireExclusiveLocks: async (lockPaths: readonly string[]) => {
              const rel = await defaultAcquireExclusiveFlocks(lockPaths);
              currentNowMs = Date.parse(extra.advanceClockInLockToIso!);
              return rel;
            },
          }
        : {}),
      systemctl: {
        isActive: async () => serviceActive,
        getMainPid: async () => (serviceActive === 'active' ? mainPid : null),
        stop: async () => {
          stopCount += 1;
          serviceActive = 'inactive';
        },
        start: async () => {
          serviceActive = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        serviceActive === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (serviceActive !== 'active' || !healthPass) return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: { autopilot: { armed: false, phase: 'disarmed' }, foreignOrders: [] },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? '1111111111111111111111111111111111111111';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      probeReleaseResearchSchema: () => getStandardInitialResearchSchemaSignature(),
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `rel:${targetSha}`, { mode: 0o600 });
        if (extra?.advanceClockInBuildToIso) {
          currentNowMs = Date.parse(extra.advanceClockInBuildToIso);
        }
      },
    });

    // 먼저 v1 정상 배포(서비스 active 상태 확립)
    const shaV1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: makeDeps(),
    });
    assert.equal(serviceActive, 'active');
    stopCount = 0;

    // (8-a) [P2-1] deploy 스테이징 빌드 도중 08:01 KST 장전 차단창 진입 -> stop() 호출 0회, 기존 서비스 active 유지!
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          deps: makeDeps({ advanceClockInBuildToIso: '2026-12-07T08:01:00+09:00' }),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'KRX_TRADING_HOURS_BLOCKED',
    );
    assert.equal(stopCount, 0, 'TOCTOU 시간 가드 차단 시 systemctl.stop()이 절대 호출되면 안 된다');
    assert.equal(serviceActive, 'active');

    // 장후(18:00 KST) v2 정상 배포하여 previous(v1) 확보
    currentNowMs = Date.parse('2026-12-07T18:00:00+09:00');
    const shaV2 = 'cccccccccccccccccccccccccccccccccccccccc';
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV2,
      deps: makeDeps(),
    });
    stopCount = 0;

    // (8-b) [P2-1] rollback 잠금 획득 대기 중 08:00 KST 진입 -> stop() 호출 없이 KRX_TRADING_HOURS_BLOCKED 중단!
    currentNowMs = Date.parse('2026-12-08T07:59:30+09:00');
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'rollback',
          deps: makeDeps({ advanceClockInLockToIso: '2026-12-08T08:00:00+09:00' }),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'KRX_TRADING_HOURS_BLOCKED',
    );
    assert.equal(stopCount, 0, 'rollback TOCTOU 시간 가드 차단 시 서비스가 정지되면 안 된다');

    // (8-c) [P2-4] rollback 시 last-deploy.json 손상 또는 누락 시 DEPLOY_METADATA_MISSING_OR_CORRUPT Fail-Closed 거부
    currentNowMs = Date.parse('2026-12-08T18:10:00+09:00');
    const validMetaBackup = readFileSync(layout.lastDeployPath, 'utf8');

    writeFileSync(layout.lastDeployPath, '{corrupt-json', { mode: 0o600 });
    await assert.rejects(
      () => runProdCtl({ subcommand: 'rollback', deps: makeDeps() }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'DEPLOY_METADATA_MISSING_OR_CORRUPT',
    );

    writeFileSync(layout.lastDeployPath, JSON.stringify({ schemaVersion: 1 }), { mode: 0o600 });
    await assert.rejects(
      () => runProdCtl({ subcommand: 'rollback', deps: makeDeps() }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'DEPLOY_METADATA_MISSING_OR_CORRUPT',
    );

    rmSync(layout.lastDeployPath, { force: true });
    await assert.rejects(
      () => runProdCtl({ subcommand: 'rollback', deps: makeDeps() }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'DEPLOY_METADATA_MISSING_OR_CORRUPT',
    );

    writeFileSync(layout.lastDeployPath, validMetaBackup, { mode: 0o600 });

    // (8-d) [P2-3] 신규 배포 헬스체크 실패 후 자동 롤백된 이전 릴리스마저 헬스체크 실패 시 stop() 및 AUTO_ROLLBACK_HEALTHCHECK_FAILED 반환
    let startSeq = 0;
    const baseDeps = makeDeps();
    let rollbackErrMsg = '';
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: 'dddddddddddddddddddddddddddddddddddddddd',
          deps: {
            ...baseDeps,
            systemctl: {
              ...baseDeps.systemctl,
              start: async () => {
                serviceActive = 'active';
                startSeq += 1;
                // 신규 기동(1) 및 자동 롤백 기동(2) 모두 헬스체크 실패
                healthPass = false;
              },
            },
          },
        }),
      (e: unknown) => {
        if (e instanceof Error) rollbackErrMsg = e.message;
        return e instanceof ProdCtlError && e.code === 'AUTO_ROLLBACK_HEALTHCHECK_FAILED';
      },
    );
    assert.equal(startSeq, 2);
    assert.equal(serviceActive, 'inactive', '자동 롤백마저 헬스체크 실패 시 서비스를 안전 정지해야 한다');
    assert.match(rollbackErrMsg, /수동 복구/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('9. [P2-2 & P2-5] 온라인 배포 active 필수·MainPID === 리스너 PID 소유권 검증, systemctl D-Bus unknown 및 ss 실패 Fail-Closed 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-p2-pid-dbus-'));
  try {
    // (9-a) [P2-5] systemctl is-active 분류 정교화 검증
    assert.equal(classifySystemctlIsActiveResult({ status: 0, stdout: 'active\n' }), 'active');
    assert.equal(classifySystemctlIsActiveResult({ status: 3, stdout: 'inactive\n' }), 'inactive');
    assert.equal(classifySystemctlIsActiveResult({ status: 4, stdout: 'inactive\n' }), 'inactive');
    assert.equal(classifySystemctlIsActiveResult({ status: 3, stdout: 'failed\n' }), 'failed');
    assert.equal(classifySystemctlIsActiveResult({ status: 1, stdout: '' }), 'unknown');
    assert.equal(classifySystemctlIsActiveResult({ status: 1, stdout: 'unexpected-text\n' }), 'unknown');
    assert.equal(classifySystemctlIsActiveResult({ status: 1, stdout: 'active\n' }), 'unknown');
    assert.equal(
      classifySystemctlIsActiveResult({ status: null, stdout: '', error: new Error('ENOENT') }),
      'unknown',
    );

    // (9-b) [P2-5] ss 명령 실패 시 빈 배열 대신 즉시 예외 발생(Fail-Closed)
    await assert.rejects(
      () =>
        defaultInspectLoopbackListeners([4303, 4304], () => ({
          status: 1,
          stdout: '',
          stderr: 'ss failed',
        })),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_STATE_UNREACHABLE',
    );
    await assert.rejects(
      () =>
        defaultInspectLoopbackListeners([4303, 4304], () => ({
          status: null,
          stdout: '',
          error: new Error('spawn EACCES'),
        })),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_STATE_UNREACHABLE',
    );

    // (9-c) [P2-2] ss -H -ltnp 출력 PID 파싱 검증
    const parsedSs = parseSsListenersOutput(
      [
        'LISTEN 0 511 127.0.0.1:4303 0.0.0.0:* users:(("MainThread",pid=77889,fd=21))',
        'LISTEN 0 511 127.0.0.1:4304 0.0.0.0:* users:(("MainThread",pid=77889,fd=22))',
        'LISTEN 0 511 127.0.0.1:9999 0.0.0.0:* users:(("other",pid=111,fd=3))',
      ].join('\n'),
      [4303, 4304],
    );
    assert.deepEqual(parsedSs, [
      { localAddress: '127.0.0.1', port: 4303, pids: [77889] },
      { localAddress: '127.0.0.1', port: 4304, pids: [77889] },
    ]);
    const parsedNoPid = parseSsListenersOutput('LISTEN 0 511 127.0.0.1:4304 0.0.0.0:*\n', [4304]);
    assert.deepEqual(parsedNoPid, [{ localAddress: '127.0.0.1', port: 4304, pids: [] }]);

    // (9-d) [P2-5] D-Bus 오류('unknown') 시 init --import-from, deploy(--offline-service 및 온라인), restore 모두 Fail-Closed 차단
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const srcDir = join(root, 'src-data');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    createSampleWorkspaceAndResearchDbs(srcDir, join(root, 'leases'));
    const postCloseMs = Date.parse('2026-12-07T18:30:00+09:00');

    const unknownSystemctl = {
      isActive: async () => 'unknown',
      getMainPid: async () => null,
      start: async () => {},
      stop: async () => {},
    };

    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'init',
          importFromDir: srcDir,
          deps: {
            now: () => postCloseMs,
            homeDir: fakeHome,
            kisLockPath: kisLock,
            systemctl: unknownSystemctl,
            inspectLoopbackListeners: async () => [],
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'INIT_SERVICE_NOT_STOPPED',
    );

    // 정상 init 완료 후 deploy / offline deploy / restore에서 unknown 차단 확인
    const initOk = await runProdCtl({
      subcommand: 'init',
      importFromDir: srcDir,
      deps: {
        now: () => postCloseMs,
        homeDir: fakeHome,
        kisLockPath: kisLock,
        systemctl: { ...unknownSystemctl, isActive: async () => 'inactive' },
        inspectLoopbackListeners: async () => [],
      },
    });

    for (const offlineFlag of [false, true]) {
      await assert.rejects(
        () =>
          runProdCtl({
            subcommand: 'deploy',
            offlineService: offlineFlag,
            sourceRepoDir: fakeRepo,
            deps: {
              now: () => postCloseMs,
              homeDir: fakeHome,
              kisLockPath: kisLock,
              systemctl: unknownSystemctl,
              inspectLoopbackListeners: async () => [],
              fetchJson: async (url: string) => {
                if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
                return {
                  status: 200,
                  body: { autopilot: { armed: false, phase: 'disarmed' }, foreignOrders: [] },
                };
              },
              resolveAndVerifyGitTarget: async () => ({
                targetSha: '1111111111111111111111111111111111111111',
                shortSha: '111111111111',
              }),
            },
          }),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'OFFLINE_FLAG_MISMATCH',
      );
    }

    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'restore',
          snapshotName: String(initOk.initialSnapshotName),
          confirmRestore: true,
          deps: {
            now: () => postCloseMs,
            homeDir: fakeHome,
            kisLockPath: kisLock,
            systemctl: unknownSystemctl,
            inspectLoopbackListeners: async () => [],
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'RESTORE_SERVICE_NOT_STOPPED',
    );

    // (9-e) [P2-2] 온라인 deploy 사전 점검: 서비스가 inactive인데 외부 비관리 프로세스가 4303/4304에 응답(split-brain)하면 차단!
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          deps: {
            now: () => postCloseMs,
            homeDir: fakeHome,
            kisLockPath: kisLock,
            systemctl: { ...unknownSystemctl, isActive: async () => 'inactive' },
            inspectLoopbackListeners: async (ports) =>
              ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [99999] })),
            fetchJson: async (url: string) => {
              if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
              return {
                status: 200,
                body: { autopilot: { armed: false, phase: 'disarmed' }, foreignOrders: [] },
              };
            },
            resolveAndVerifyGitTarget: async () => ({
              targetSha: '1111111111111111111111111111111111111111',
              shortSha: '111111111111',
            }),
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'OFFLINE_FLAG_MISMATCH',
    );

    // (9-f) [P2-2] 기동 후 헬스체크에서 MainPID(70001) !== 리스너 PID(88888) 또는 pids 누락([])이면 헬스체크 실패 차단!
    const layout9 = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    for (const badPids of [[88888], [] as number[]]) {
      rmSync(layout9.activeDir, { recursive: true, force: true });
      rmSync(layout9.previousDir, { recursive: true, force: true });
      let svcState = 'inactive';
      await assert.rejects(
        () =>
          runProdCtl({
            subcommand: 'deploy',
            offlineService: true,
            sourceRepoDir: fakeRepo,
            deps: {
              now: () => postCloseMs + 10_000,
              homeDir: fakeHome,
              kisLockPath: kisLock,
              healthcheckRetries: 0,
              healthcheckRetryDelayMs: 0,
              systemctl: {
                isActive: async () => svcState,
                getMainPid: async () => (svcState === 'active' ? 70001 : null),
                stop: async () => {
                  svcState = 'inactive';
                },
                start: async () => {
                  svcState = 'active';
                },
              },
              inspectLoopbackListeners: async (ports) =>
                svcState === 'active'
                  ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: badPids }))
                  : [],
              fetchJson: async (url) => {
                if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
                if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
                return {
                  status: 200,
                  body: { autopilot: { armed: false, phase: 'disarmed' }, foreignOrders: [] },
                };
              },
              resolveAndVerifyGitTarget: async () => ({
                targetSha: '2222222222222222222222222222222222222222',
                shortSha: '222222222222',
              }),
              buildReleaseInStaging: async ({ stagingDir }) => {
                mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
                mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
                writeFileSync(join(stagingDir, 'dist', 'index.html'), 'bad-pid-rel', { mode: 0o600 });
              },
            },
          }),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'HEALTHCHECK_FAILED',
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('10. [P2-6 & P2-7] restore 잠금 후 정지·리스너 0개 재검증 및 init 잠금·리스너 0개·.init-tmp 원자적 이관/실패 정리 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-p2-init-restore-'));
  try {
    const postCloseMs = Date.parse('2026-12-07T19:00:00+09:00');
    const kisLock = join(root, 'locks', 'kis.lock');
    const srcDir = join(root, 'legacy-src');
    createSampleWorkspaceAndResearchDbs(srcDir, join(root, 'leases'));

    // (10-a) [P2-7] init --import-from: 기존 서버가 active이거나 4303/4304 리스너가 1개라도 살아 있으면 즉시 차단
    const homeLiveBlock = join(root, 'home-live-block');
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'init',
          importFromDir: srcDir,
          deps: {
            now: () => postCloseMs,
            homeDir: homeLiveBlock,
            kisLockPath: kisLock,
            systemctl: {
              isActive: async () => 'inactive',
              getMainPid: async () => null,
              start: async () => {},
              stop: async () => {},
            },
            inspectLoopbackListeners: async () => [
              { localAddress: '127.0.0.1', port: 4304, pids: [12345] },
            ],
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'INIT_SERVICE_NOT_STOPPED',
    );

    // (10-b) [P2-7] init 잠금 획득 검증: KIS 잠금 또는 prod-ops.lock 점유 중이면 init 즉시 LOCK_CONTENTION 차단
    const homeLockBlock = join(root, 'home-lock-block');
    const heldLock = await defaultAcquireExclusiveFlocks([kisLock]);
    try {
      await assert.rejects(
        () =>
          runProdCtl({
            subcommand: 'init',
            emptyInit: true,
            deps: {
              now: () => postCloseMs,
              homeDir: homeLockBlock,
              kisLockPath: kisLock,
            },
          }),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'LOCK_CONTENTION',
      );
    } finally {
      await heldLock();
    }

    // (10-c) [P2-7] init --import-from 원자적 .init-tmp 이관 및 실패 시 잔여 파일 0건 검증
    const badSrcDir = join(root, 'bad-src');
    createSampleWorkspaceAndResearchDbs(badSrcDir, join(root, 'bad-leases'));
    // research.sqlite에서 필수 테이블(corporate_action_events)을 삭제해 2번째 DB 검증 단계에서 실패 유발
    const brokenResearch = new DatabaseSync(join(badSrcDir, RESEARCH_DB_FILENAME));
    brokenResearch.exec('DROP TABLE corporate_action_events;');
    brokenResearch.close();

    const homeAtomicFail = join(root, 'home-atomic-fail');
    const atomicFailLayout = resolveProdLayoutPaths({
      homeDir: homeAtomicFail,
      kisLockPath: kisLock,
    });
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'init',
          importFromDir: badSrcDir,
          deps: {
            now: () => postCloseMs,
            homeDir: homeAtomicFail,
            kisLockPath: kisLock,
            systemctl: {
              isActive: async () => 'inactive',
              getMainPid: async () => null,
              start: async () => {},
              stop: async () => {},
            },
            inspectLoopbackListeners: async () => [],
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'INIT_SOURCE_INVALID',
    );
    assert.deepEqual(
      readdirSync(atomicFailLayout.dataDir),
      [],
      '이관 도중 실패 시 workspace.sqlite 및 .init-tmp-*가 단 1개도 남지 않고 원자적으로 정리되어야 한다',
    );

    // (10-d) [P2-6] restore: 잠금 획득 전에는 정지 상태였으나 잠금 획득 직후 리스너/서비스가 살아나면 DB 교체 전에 즉시 차단
    const homeRestoreToctou = join(root, 'home-restore-toctou');
    const restoreLayout = resolveProdLayoutPaths({
      homeDir: homeRestoreToctou,
      kisLockPath: kisLock,
    });
    const initForRestore = await runProdCtl({
      subcommand: 'init',
      importFromDir: srcDir,
      deps: {
        now: () => postCloseMs,
        homeDir: homeRestoreToctou,
        kisLockPath: kisLock,
        systemctl: {
          isActive: async () => 'inactive',
          getMainPid: async () => null,
          start: async () => {},
          stop: async () => {},
        },
        inspectLoopbackListeners: async () => [],
      },
    });

    // 복원 전 라이브 DB에 신규 주문 1건 추가(차단 시 이 데이터가 그대로 남아 있어야 함)
    const liveStore = new Store(join(restoreLayout.dataDir, WORKSPACE_DB_FILENAME), {
      leaseOptions: { leaseDir: restoreLayout.accountLeasesDir },
    });
    liveStore.savePaper({
      requestId: '33333333-3333-4333-8333-333333333333',
      code: '035420',
      side: 'buy',
      qty: 1,
      price: 200_000,
      createdAt: '2026-12-07T10:00:00.000Z',
      tradeDate: '2026-12-07',
      status: 'filled',
      brokerId: 'ORD-003',
      organization: '00001',
      filled: 1,
      remaining: 0,
      message: '복원 TOCTOU 보호 확인',
    });
    liveStore.close();

    let listenerAppearedAfterLock = false;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'restore',
          snapshotName: String(initForRestore.initialSnapshotName),
          confirmRestore: true,
          deps: {
            now: () => postCloseMs + 15_000,
            homeDir: homeRestoreToctou,
            kisLockPath: kisLock,
            acquireExclusiveLocks: async (lockPaths) => {
              const rel = await defaultAcquireExclusiveFlocks(lockPaths);
              listenerAppearedAfterLock = true;
              return rel;
            },
            systemctl: {
              isActive: async () => 'inactive',
              getMainPid: async () => null,
              start: async () => {},
              stop: async () => {},
            },
            inspectLoopbackListeners: async () =>
              listenerAppearedAfterLock
                ? [{ localAddress: '127.0.0.1', port: 4304, pids: [55555] }]
                : [],
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'RESTORE_SERVICE_NOT_STOPPED',
    );
    assert.equal(
      readSqliteSchemaSignature(restoreLayout.dataDir).tableCounts['workspace.paper_orders'],
      2,
      '잠금 후 리스너 감지 시 라이브 원장이 절대 덮어쓰이면 안 된다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('11. [P2-8 & P2-9] SAFE_DEPLOY_AUTOPILOT_PHASES 허용 목록 Fail-Closed 및 foreign_orders 오프라인·온라인 상태 필터 정합화 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-p2-phase-foreign-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const postCloseMs = Date.parse('2026-12-07T19:15:00+09:00');
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: {
        now: () => postCloseMs,
        homeDir: fakeHome,
        kisLockPath: kisLock,
      },
    });

    assert.deepEqual(
      [...SAFE_DEPLOY_AUTOPILOT_PHASES].sort(),
      ['disarmed', 'halted', 'post_close_done', 'restricted_disabled'],
    );

    const runOnlineDryDeployWithPhase = async (phase: unknown) =>
      await runProdCtl({
        subcommand: 'deploy',
        dryRun: true,
        sourceRepoDir: fakeRepo,
        deps: {
          now: () => postCloseMs,
          homeDir: fakeHome,
          kisLockPath: kisLock,
          systemctl: {
            isActive: async () => 'active',
            getMainPid: async () => 81810,
            start: async () => {},
            stop: async () => {},
          },
          inspectLoopbackListeners: async (ports) =>
            ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [81810] })),
          fetchJson: async (url) => {
            if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
            return {
              status: 200,
              body: { autopilot: { armed: false, phase }, foreignOrders: [] },
            };
          },
          resolveAndVerifyGitTarget: async () => ({
            targetSha: '1111111111111111111111111111111111111111',
            shortSha: '111111111111',
          }),
        },
      });

    // (11-a) [P2-8] 허용 4개 phase 통과
    for (const safePhase of ['disarmed', 'post_close_done', 'restricted_disabled', 'halted']) {
      const ok = await runOnlineDryDeployWithPhase(safePhase);
      assert.equal(ok.dryRun, true);
    }

    // 비허용 phase(실제 활성 단계 5종 + 알 수 없는 문자열/빈 값) 모두 Fail-Closed 차단
    for (const blockedPhase of [
      'arming',
      'pre_open_ready',
      'live_ws',
      'defense_only_rest',
      'protective_only',
      'idle',
      '',
      'unknown_future_phase',
      null,
    ]) {
      await assert.rejects(
        () => runOnlineDryDeployWithPhase(blockedPhase),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_TRADING_PHASE_ACTIVE',
        `비허용 phase(${String(blockedPhase)})는 LIVE_TRADING_PHASE_ACTIVE로 차단되어야 한다`,
      );
    }

    // (11-b) [P2-9] foreign_orders: 과거 acknowledged(remaining_qty > 0 포함) 및 expired_zero_fill은 통과, pending_match/unacknowledged는 차단
    const insertForeignRow = (id: string, status: string, remainingQty: number) => {
      const db = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
      try {
        db.prepare(
          `INSERT INTO foreign_orders (
            id, account_fingerprint, trade_date, organization, broker_id, original_broker_id,
            code, name, side, qty, price, cum_filled_qty, remaining_qty, status,
            acknowledged_at, acknowledged_reason, acknowledged_filled_qty,
            first_seen_at, last_seen_at, body
          ) VALUES (?, 'fp-test', '20261205', '01234', ?, NULL, '005930', '삼성전자', 'buy', 5, 70000, 2, ?, ?, ?, ?, 2, '2026-12-05T01:00:00Z', '2026-12-05T01:05:00Z', '{}')`,
        ).run(
          id,
          `BRK-${id}`,
          remainingQty,
          status,
          status === 'acknowledged' ? '2026-12-05T08:00:00Z' : null,
          status === 'acknowledged' ? '운영자 확인 완료' : null,
        );
      } finally {
        db.close();
      }
    };

    insertForeignRow('fo-ack-remaining', 'acknowledged', 3);
    insertForeignRow('fo-expired', 'expired_zero_fill', 0);

    // 온라인 및 오프라인(--offline-service) 모두 과거 acknowledged 행 때문에 영구 차단되지 않고 통과해야 함
    const onlineWithAck = await runOnlineDryDeployWithPhase('disarmed');
    assert.equal(onlineWithAck.dryRun, true);

    const offlineWithAck = await runProdCtl({
      subcommand: 'deploy',
      dryRun: true,
      offlineService: true,
      sourceRepoDir: fakeRepo,
      deps: {
        now: () => postCloseMs,
        homeDir: fakeHome,
        kisLockPath: kisLock,
        systemctl: {
          isActive: async () => 'inactive',
          getMainPid: async () => null,
          start: async () => {},
          stop: async () => {},
        },
        inspectLoopbackListeners: async () => [],
        resolveAndVerifyGitTarget: async () => ({
          targetSha: '1111111111111111111111111111111111111111',
          shortSha: '111111111111',
        }),
      },
    });
    assert.equal(offlineWithAck.dryRun, true);

    // 반대로 pending_match 및 unacknowledged 행이 존재하면 오프라인·온라인 모두 LIVE_OPEN_BROKER_ORDERS로 즉시 차단!
    for (const blockingStatus of ['pending_match', 'unacknowledged'] as const) {
      const rowId = `fo-${blockingStatus}`;
      insertForeignRow(rowId, blockingStatus, 2);
      try {
        await assert.rejects(
          () => runOnlineDryDeployWithPhase('disarmed'),
          (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_OPEN_BROKER_ORDERS',
        );
        await assert.rejects(
          () =>
            runProdCtl({
              subcommand: 'deploy',
              dryRun: true,
              offlineService: true,
              sourceRepoDir: fakeRepo,
              deps: {
                now: () => postCloseMs,
                homeDir: fakeHome,
                kisLockPath: kisLock,
                systemctl: {
                  isActive: async () => 'inactive',
                  getMainPid: async () => null,
                  start: async () => {},
                  stop: async () => {},
                },
                inspectLoopbackListeners: async () => [],
                resolveAndVerifyGitTarget: async () => ({
                  targetSha: '1111111111111111111111111111111111111111',
                  shortSha: '111111111111',
                }),
              },
            }),
          (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_OPEN_BROKER_ORDERS',
        );
      } finally {
        const db = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
        db.prepare('DELETE FROM foreign_orders WHERE id = ?').run(rowId);
        db.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('12. [P3-2] backup-sqlite.ts --and-verify 단일 flock 원자적 백업+복원 리허설 연속 실행 및 --verify 하위 호환 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-p3-backup-and-verify-'));
  try {
    const dataDir = join(root, 'data');
    const backupDir = join(root, 'backups');
    const rehearsalDir = join(root, 'rehearsal');
    const leaseDir = join(root, 'leases');
    const lockPath = join(root, 'prod-ops.lock');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    chmodSync(backupDir, 0o700);
    mkdirSync(rehearsalDir, { recursive: true, mode: 0o700 });
    chmodSync(rehearsalDir, 0o700);
    createSampleWorkspaceAndResearchDbs(dataDir, leaseDir);

    // --verify와 --and-verify 동시 지정 시 거부
    assert.throws(
      () => parseBackupCliArgs(['--verify', '--and-verify']),
      /--verify와 --and-verify는 동시에 지정할 수 없습니다/,
    );

    // 1) gon-stock03-backup.service와 동일한 단일 /usr/bin/flock 호출로 --and-verify CLI 실행 검증
    const cliRes = spawnSync(
      '/usr/bin/flock',
      [
        '-w',
        '5',
        lockPath,
        process.execPath,
        '--import',
        'tsx',
        resolve('scripts/backup-sqlite.ts'),
        '--and-verify',
        '--data-dir',
        dataDir,
        '--backup-dir',
        backupDir,
        '--live-data-dir',
        dataDir,
        '--temp-dir',
        rehearsalDir,
      ],
      {
        cwd: resolve('.'),
        encoding: 'utf8',
        timeout: 20_000,
        env: { PATH: process.env.PATH, HOME: root },
      },
    );
    assert.equal(cliRes.status, 0, `backup-sqlite --and-verify 실패: ${cliRes.stderr}`);
    const logLines = cliRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(logLines.length, 2, 'completed와 verified 두 이벤트 JSON 로그가 모두 출력되어야 한다');
    assert.equal(logLines[0]?.event, 'sqlite_backup_completed');
    assert.equal(logLines[1]?.event, 'sqlite_backup_verified');
    assert.equal(logLines[1]?.rehearsalTempCleaned, true);
    assert.deepEqual(readdirSync(rehearsalDir), [], '복원 리허설 임시 파일이 남지 않아야 한다');

    // 2) 기존 --verify 단독 모드 100% 하위 호환 확인
    const verifyOnlyLogs: string[] = [];
    await runBackupCli(
      [
        '--verify',
        '--backup-dir',
        backupDir,
        '--live-data-dir',
        dataDir,
        '--temp-dir',
        rehearsalDir,
      ],
      (line) => verifyOnlyLogs.push(line),
    );
    assert.equal(verifyOnlyLogs.length, 1);
    assert.equal(
      (JSON.parse(verifyOnlyLogs[0]!) as { event: string }).event,
      'sqlite_backup_verified',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('13. [B2 잔여 & B3 잔여 & m5] 포트 범위·중복 검증, 스테이징 재귀 시크릿/심볼릭 링크 스캔, Git ref 선행 - 차단, KRX Date 범위 밖 Fail-Closed 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-b2-b3-m5-'));
  try {
    // (13-a) CLI 인자 파서: 포트 플래그(NaN·중복 포함) 및 선행 '-' 인자 값 즉시 거부
    for (const badCli of [
      ['status', '--primary-port', 'NaN'],
      ['deploy', '--primary-port', '4304', '--compat-port', '4304'],
      ['deploy', '--ref', '-n'],
      ['deploy', '--repo', '-bad'],
      ['restore', '--snapshot', '-snap', '--confirm-restore'],
    ]) {
      assert.throws(
        () => parseProdCtlCliArgs(badCli),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'INVALID_ARGS',
      );
    }

    // 프로그래밍 경로(validateProdCtlPortPair / resolveProdLayoutPaths / defaultInspectLoopbackListeners) 포트 1..65535 정수 및 중복 차단
    for (const [p1, p2] of [
      [Number.NaN, 4303],
      [4304, Number.NaN],
      [0, 4303],
      [4304, 0],
      [65536, 4303],
      [4304, 70000],
      [4304.5, 4303],
      [4304, 4304],
    ] as const) {
      assert.throws(
        () => validateProdCtlPortPair(p1, p2),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'INVALID_ARGS',
      );
      assert.throws(
        () => resolveProdLayoutPaths({ homeDir: root, primaryPort: p1, compatPort: p2 }),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'INVALID_ARGS',
      );
    }

    let ssCalled = false;
    await assert.rejects(
      () =>
        defaultInspectLoopbackListeners([Number.NaN], () => {
          ssCalled = true;
          return { status: 0, stdout: '' };
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'INVALID_ARGS',
    );
    assert.equal(ssCalled, false, '잘못된 포트 번호가 /usr/bin/ss 필터로 전달되면 안 된다');

    // (13-b) 스테이징 디렉터리 재귀 시크릿·심볼릭 링크 스캔 (.env.example 허용, node_modules/.git 제외)
    const cleanStaging = join(root, 'staging-clean');
    mkdirSync(join(cleanStaging, 'subdir', 'nested'), { recursive: true, mode: 0o700 });
    mkdirSync(join(cleanStaging, 'node_modules', 'some-pkg'), { recursive: true, mode: 0o700 });
    writeFileSync(join(cleanStaging, '.env.example'), 'PORT=4304\n', { mode: 0o600 });
    writeFileSync(join(cleanStaging, 'subdir', '.env.example'), 'PORT=4304\n', { mode: 0o600 });
    writeFileSync(
      join(cleanStaging, 'node_modules', 'some-pkg', 'fixture.pem'),
      'test-only',
      { mode: 0o600 },
    );
    assert.doesNotThrow(() => assertNoSecretFilesInDirectory(cleanStaging));

    for (const nestedSecretRel of [
      'subdir/.env',
      'subdir/nested/.env.production',
      'deploy/.secrets/token.json',
      'config/tls/server.pem',
      'config/tls/private.key',
      'nested/auth/infisical-auth-backup.json',
    ]) {
      const stageCase = join(root, `stage-${nestedSecretRel.replaceAll('/', '_')}`);
      const fullSecret = join(stageCase, nestedSecretRel);
      mkdirSync(join(fullSecret, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(fullSecret, 'forbidden-placeholder\n', { mode: 0o600 });
      assert.throws(
        () => assertNoSecretFilesInDirectory(stageCase),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'SECRET_FILE_DETECTED',
        `중첩 시크릿 경로(${nestedSecretRel})가 재귀 스캔에서 차단되어야 한다`,
      );
    }

    const stageWithSymlink = join(root, 'stage-symlink');
    mkdirSync(join(stageWithSymlink, 'deep'), { recursive: true, mode: 0o700 });
    symlinkSync(cleanStaging, join(stageWithSymlink, 'deep', 'linked-dir'));
    assert.throws(
      () => assertNoSecretFilesInDirectory(stageWithSymlink),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'SYMLINK_FORBIDDEN',
    );

    // (13-c) defaultResolveAndVerifyGitTarget 선행 '-' 및 공백·제어문자 참조 거부
    const gitRepo = join(root, 'git-repo');
    mkdirSync(gitRepo, { recursive: true, mode: 0o700 });
    for (const badRef of ['-n', '--all', 'HEAD --foo', 'main\nnext']) {
      await assert.rejects(
        () => defaultResolveAndVerifyGitTarget({ sourceRepoDir: gitRepo, requestedRef: badRef }),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'GIT_TARGET_INVALID',
      );
    }

    // (13-d) evaluateKrxDeployTimeGuard: JS Date 범위 밖 숫자에서도 RangeError 없이 Fail-Closed 반환
    for (const outOfRangeMs of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_VALUE,
      1e20,
      -1e20,
      8.64e15,
      -8.64e15,
      Date.parse('9999-12-31T23:00:00Z') + 86_400_000 * 10,
    ]) {
      const res = evaluateKrxDeployTimeGuard(outOfRangeMs);
      assert.equal(res.allowed, false);
      assert.equal(res.reasonCode, 'CALENDAR_STALE_OR_INVALID');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('14. [M1 잔여 & M2] /api/state foreignOrderBuyBlocked 차단 및 /api/kis/ledger 비-200·예외·형식 오류 Fail-Closed 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-m1-m2-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const postCloseMs = Date.parse('2026-12-07T19:20:00+09:00');
    const mainPid = 91910;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: { now: () => postCloseMs, homeDir: fakeHome, kisLockPath: kisLock },
    });

    const runOnlineDryCheck = async (
      customFetch: (url: string) => Promise<{ status: number; body: unknown }>,
    ) =>
      await runProdCtl({
        subcommand: 'deploy',
        dryRun: true,
        sourceRepoDir: fakeRepo,
        deps: {
          now: () => postCloseMs,
          homeDir: fakeHome,
          kisLockPath: kisLock,
          systemctl: {
            isActive: async () => 'active',
            getMainPid: async () => mainPid,
            start: async () => {},
            stop: async () => {},
          },
          inspectLoopbackListeners: async (ports) =>
            ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] })),
          fetchJson: customFetch,
          resolveAndVerifyGitTarget: async () => ({
            targetSha: '1111111111111111111111111111111111111111',
            shortSha: '111111111111',
          }),
        },
      });

    // (14-a) foreignOrders 배열이 비어 있어도(또는 200건 상한 잘림) foreignOrderBuyBlocked === true이면 즉시 LIVE_OPEN_BROKER_ORDERS 차단
    await assert.rejects(
      () =>
        runOnlineDryCheck(async (url) => {
          if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
          return {
            status: 200,
            body: {
              autopilot: { armed: false, phase: 'disarmed' },
              foreignOrders: [],
              foreignOrderBuyBlocked: true,
            },
          };
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_OPEN_BROKER_ORDERS',
    );

    // (14-b) /api/kis/ledger가 HTTP 500, 네트워크 예외, null 본문(파싱 실패), orders 누락을 반환하면 LIVE_STATE_UNREACHABLE로 Fail-Closed 차단
    for (const badLedgerFetcher of [
      async (url: string) =>
        url.endsWith('/api/kis/ledger')
          ? { status: 500, body: { error: '주문 원장을 읽지 못했습니다.' } }
          : {
              status: 200,
              body: {
                autopilot: { armed: false, phase: 'disarmed' },
                foreignOrders: [],
                foreignOrderBuyBlocked: false,
              },
            },
      async (url: string) => {
        if (url.endsWith('/api/kis/ledger')) {
          throw new Error('ECONNRESET while reading /api/kis/ledger');
        }
        return {
          status: 200,
          body: {
            autopilot: { armed: false, phase: 'disarmed' },
            foreignOrders: [],
            foreignOrderBuyBlocked: false,
          },
        };
      },
      async (url: string) =>
        url.endsWith('/api/kis/ledger')
          ? { status: 200, body: null }
          : {
              status: 200,
              body: {
                autopilot: { armed: false, phase: 'disarmed' },
                foreignOrders: [],
                foreignOrderBuyBlocked: false,
              },
            },
      async (url: string) =>
        url.endsWith('/api/kis/ledger')
          ? { status: 200, body: { orders: 'invalid' } }
          : {
              status: 200,
              body: {
                autopilot: { armed: false, phase: 'disarmed' },
                foreignOrders: [],
                foreignOrderBuyBlocked: false,
              },
            },
    ]) {
      await assert.rejects(
        () => runOnlineDryCheck(badLedgerFetcher),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_STATE_UNREACHABLE',
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('15. [M3 잔여 & m5] systemctl.start() 예외 자동 롤백, 수동 rollback 실패 안전 정지, 연쇄 renameSync 보상 복구, workspace.schema_version·research.sqlite 지연 생성 호환 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-m3-m5-'));
  try {
    // (15-a) 연쇄 renameSync 부분 실패 시 compensating 복구로 activeDir 및 previousDir 원상 유지 검증
    const swapHome = join(root, 'swap-home');
    const swapLayout = resolveProdLayoutPaths({
      homeDir: swapHome,
      kisLockPath: join(root, 'locks', 'swap-kis.lock'),
    });
    mkdirSync(join(swapLayout.activeDir, 'dist'), { recursive: true, mode: 0o700 });
    mkdirSync(join(swapLayout.previousDir, 'dist'), { recursive: true, mode: 0o700 });
    const stageDir = join(swapLayout.srvRoot, '.staging-test');
    mkdirSync(join(stageDir, 'dist'), { recursive: true, mode: 0o700 });
    writeFileSync(join(swapLayout.activeDir, 'dist', 'index.html'), 'active-v2', { mode: 0o600 });
    writeFileSync(join(swapLayout.previousDir, 'dist', 'index.html'), 'prev-v1', { mode: 0o600 });
    writeFileSync(join(stageDir, 'dist', 'index.html'), 'stage-v3', { mode: 0o600 });

    // promoteStagingToActiveDirectory: 3번째 rename(staging -> active) 실패 시 active-v2와 prev-v1이 완벽 복구되어야 함
    let promoteStep = 0;
    const realRename = (await import('node:fs')).renameSync;
    assert.throws(
      () =>
        promoteStagingToActiveDirectory({
          paths: swapLayout,
          stagingDir: stageDir,
          renameFn: (oldP, newP) => {
            promoteStep += 1;
            if (promoteStep === 3) {
              throw new Error('simulated EIO on 3rd rename');
            }
            realRename(oldP, newP);
          },
        }),
      /simulated EIO on 3rd rename/,
    );
    assert.equal(existsSync(swapLayout.activeDir), true, 'active 디렉터리가 사라지면 안 된다');
    assert.equal(
      readFileSync(join(swapLayout.activeDir, 'dist', 'index.html'), 'utf8'),
      'active-v2',
    );
    assert.equal(
      readFileSync(join(swapLayout.previousDir, 'dist', 'index.html'), 'utf8'),
      'prev-v1',
    );

    // swapActiveAndPreviousDirectories: 2번째 rename 실패 및 3번째 rename 실패 모두 active-v2/prev-v1 원상 복구
    for (const failAtStep of [2, 3]) {
      let stepCount = 0;
      assert.throws(
        () =>
          swapActiveAndPreviousDirectories(swapLayout, (oldP, newP) => {
            stepCount += 1;
            if (stepCount === failAtStep) {
              throw new Error(`simulated swap failure at step ${failAtStep}`);
            }
            realRename(oldP, newP);
          }),
        new RegExp(`simulated swap failure at step ${failAtStep}`),
      );
      assert.equal(
        readFileSync(join(swapLayout.activeDir, 'dist', 'index.html'), 'utf8'),
        'active-v2',
      );
      assert.equal(
        readFileSync(join(swapLayout.previousDir, 'dist', 'index.html'), 'utf8'),
        'prev-v1',
      );
    }

    // (15-b) init --empty(research.sqlite 미존재) -> v1 배포 -> v2 배포에서 start() 예외 발생 + research.sqlite 최초 지연 생성 시 오탐 없이 v1 자동 롤백!
    const fakeHome = join(root, 'prod-home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    const postCloseMs = Date.parse('2026-12-07T19:30:00+09:00');
    let svcState = 'inactive';
    const mainPid = 92920;
    let healthOk = true;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: { now: () => postCloseMs, homeDir: fakeHome, kisLockPath: kisLock },
    });
    assert.equal(existsSync(join(layout.dataDir, RESEARCH_DB_FILENAME)), false);

    const makeDeps = (nowOffsetMs = 0) => ({
      now: () => postCloseMs + nowOffsetMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 0,
      healthcheckRetryDelayMs: 0,
      systemctl: {
        isActive: async () => svcState,
        getMainPid: async () => (svcState === 'active' ? mainPid : null),
        stop: async () => {
          svcState = 'inactive';
        },
        start: async () => {
          svcState = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        svcState === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (svcState !== 'active' || !healthOk) return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: {
            autopilot: { armed: false, phase: 'disarmed' },
            foreignOrders: [],
            foreignOrderBuyBlocked: false,
          },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? '1111111111111111111111111111111111111111';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      probeReleaseResearchSchema: () => getStandardInitialResearchSchemaSignature(),
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `v:${targetSha}`, { mode: 0o600 });
      },
    });

    const shaV1 = '1111111111111111111111111111111111111111';
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: makeDeps(1_000),
    });

    // v2 배포: research.sqlite가 아직 없던 상태에서(preSchema.researchUserVersion === null),
    // 기동 도중 표준 ResearchStore가 research.sqlite를 최초 지연 생성한 직후 start() 예외가 발생하더라도
    // 표준 초기 스키마 호환으로 판정해 v1으로 자동 코드 롤백해야 함!
    const shaV2StartThrow = '2222222222222222222222222222222222222222';
    const baseDeps = makeDeps(5_000);
    let startCall = 0;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV2StartThrow,
          deps: {
            ...baseDeps,
            systemctl: {
              ...baseDeps.systemctl,
              start: async () => {
                startCall += 1;
                if (startCall === 1) {
                  // 표준 초기 research.sqlite 최초 지연 생성 시뮬레이션 후 start() 예외 발생!
                  const lazyRes = new ResearchStore({
                    researchDbPath: join(layout.dataDir, RESEARCH_DB_FILENAME),
                    workspaceDbPath: join(layout.dataDir, WORKSPACE_DB_FILENAME),
                  });
                  lazyRes.close();
                  svcState = 'failed';
                  throw new ProdCtlError('HEALTHCHECK_FAILED', 'systemctl --user start 실패');
                }
                svcState = 'active';
              },
            },
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'HEALTHCHECK_FAILED_AUTO_ROLLED_BACK',
    );
    assert.equal(startCall, 2, 'start() 예외 시에도 자동 롤백 재기동이 수행되어야 한다');
    assert.equal(svcState, 'active');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `v:${shaV1}`);

    // (15-c) workspace.schema_version 변경 또는 researchUserVersion 변경은 정확히 비호환(false)으로 감지
    const sigBaseline = readSqliteSchemaSignature(layout.dataDir);
    assert.equal(sigBaseline.workspaceSchemaVersion, 1);
    assert.equal(sigBaseline.researchUserVersion, 0);
    assert.equal(isSqliteSchemaCompatibleForRollback(sigBaseline, sigBaseline), true);

    const resDb = new DatabaseSync(join(layout.dataDir, RESEARCH_DB_FILENAME));
    resDb.exec('PRAGMA user_version = 2;');
    resDb.close();
    const sigAfterResUv = readSqliteSchemaSignature(layout.dataDir);
    assert.equal(sigAfterResUv.researchUserVersion, 2);
    assert.equal(
      isSqliteSchemaCompatibleForRollback(sigBaseline, sigAfterResUv),
      false,
      'research.sqlite user_version 변경 시 롤백 비호환으로 차단되어야 한다',
    );
    const resDbReset = new DatabaseSync(join(layout.dataDir, RESEARCH_DB_FILENAME));
    resDbReset.exec('PRAGMA user_version = 0;');
    resDbReset.close();

    const wsDb = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
    wsDb.exec('UPDATE workspace SET schema_version = 2 WHERE id = 1;');
    wsDb.close();
    const sigAfterWsSv = readSqliteSchemaSignature(layout.dataDir);
    assert.equal(sigAfterWsSv.workspaceSchemaVersion, 2);
    assert.equal(
      isSqliteSchemaCompatibleForRollback(sigBaseline, sigAfterWsSv),
      false,
      'workspace.schema_version 변경 시 롤백 비호환으로 차단되어야 한다',
    );
    const wsDbReset = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
    wsDbReset.exec('UPDATE workspace SET schema_version = 1 WHERE id = 1;');
    wsDbReset.close();

    // (15-d) 수동 rollback 후 헬스체크 실패 시 비정상 프로세스를 방치하지 않고 systemctl.stop() 호출 확인
    const shaV3Ok = '3333333333333333333333333333333333333333';
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV3Ok,
      deps: makeDeps(10_000),
    });

    const rollbackFailDeps = makeDeps(15_000);
    let stopAfterRollbackFail = 0;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'rollback',
          deps: {
            ...rollbackFailDeps,
            systemctl: {
              ...rollbackFailDeps.systemctl,
              stop: async () => {
                if ( !healthOk ) stopAfterRollbackFail += 1;
                svcState = 'inactive';
              },
              start: async () => {
                svcState = 'active';
                healthOk = false; // 롤백 기동 후 헬스체크 실패 유발
              },
            },
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'HEALTHCHECK_FAILED',
    );
    assert.equal(stopAfterRollbackFail, 1, '수동 rollback 헬스체크 실패 시 systemctl.stop()으로 안전 정지해야 한다');
    assert.equal(svcState, 'inactive');

    // (15-e) restore 실행/실패 시 dataDir 내 잔존 .restore-* 임시 파일이 finally에서 완전 정리되는지 검증
    const danglingRestoreTmp = join(layout.dataDir, '.restore-workspace.sqlite-stale');
    writeFileSync(danglingRestoreTmp, 'leftover-tmp', { mode: 0o600 });
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'restore',
          snapshotName: 'nonexistent-snapshot-20261207',
          confirmRestore: true,
          deps: {
            ...makeDeps(20_000),
            // existsSync(snapshotDir) 선검증을 통과시켜 잠금 내부 finally 정리 경로까지 도달 확인
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'INIT_SOURCE_INVALID',
    );
    // 실제 스냅샷에 손상된 research.sqlite를 두어 복원 도중 실패할 때도 .restore-* 잔여물 0건 검증
    const snaps = readdirSync(layout.backupDir).filter((s) => !s.startsWith('.')).sort();
    const realSnap = snaps.at(-1)!;
    const corruptSnapName = `${realSnap}-corrupt`;
    const corruptSnapDir = join(layout.backupDir, corruptSnapName);
    mkdirSync(corruptSnapDir, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(join(layout.backupDir, realSnap))) {
      writeFileSync(join(corruptSnapDir, f), readFileSync(join(layout.backupDir, realSnap, f)), {
        mode: 0o600,
      });
    }
    writeFileSync(join(corruptSnapDir, 'backup-manifest.json'), '{broken-manifest', { mode: 0o600 });
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'restore',
          snapshotName: corruptSnapName,
          confirmRestore: true,
          deps: makeDeps(25_000),
        }),
    );
    assert.equal(
      readdirSync(layout.dataDir).some((n) => n.startsWith('.restore-')),
      false,
      'restore 실패 후에도 dataDir에 .restore-* 임시 파일이 남으면 안 된다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('16. [M5 잔여] defaultAcquireExclusiveFlocks: O_NOFOLLOW 심볼릭 링크·비일반 파일·타 UID 소유 거부 및 FD 직접 상속(/usr/bin/flock -n 3) 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-m5-flock-'));
  try {
    // (16-a) 심볼릭 링크 잠금 파일 즉시 거부 (SYMLINK_FORBIDDEN)
    const targetFile = join(root, 'real-target.lock');
    writeFileSync(targetFile, '', { mode: 0o600 });
    const symlinkLock = join(root, 'symlink.lock');
    symlinkSync(targetFile, symlinkLock);
    await assert.rejects(
      () => defaultAcquireExclusiveFlocks([symlinkLock]),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'SYMLINK_FORBIDDEN',
    );

    // (16-b) 비일반 파일(디렉터리) 잠금 경로 즉시 거부
    const dirAsLock = join(root, 'dir-as-lock.lock');
    mkdirSync(dirAsLock, { recursive: true, mode: 0o700 });
    await assert.rejects(
      () => defaultAcquireExclusiveFlocks([dirAsLock]),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        (e.code === 'SYMLINK_FORBIDDEN' || e.code === 'PERMISSION_INVALID'),
    );

    // (16-c) 타 UID 소유 잠금 파일 즉시 거부 (PERMISSION_INVALID)
    const validLock = join(root, 'uid-check.lock');
    writeFileSync(validLock, '', { mode: 0o600 });
    await assert.rejects(
      () => defaultAcquireExclusiveFlocks([validLock], { expectedUid: 999_999 }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'PERMISSION_INVALID',
    );

    // (16-d) 정상 잠금 시 0600 권한 및 FD 직접 상속(/usr/bin/flock -n 3) 배타 잠금·해제 검증
    const flockPath = join(root, 'no-fork.lock');
    const release = await defaultAcquireExclusiveFlocks([flockPath]);
    try {
      assert.equal(lstatSync(flockPath).mode & 0o777, 0o600);
      await assert.rejects(
        () => defaultAcquireExclusiveFlocks([flockPath]),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'LOCK_CONTENTION',
      );
    } finally {
      await release();
    }
    const release2 = await defaultAcquireExclusiveFlocks([flockPath]);
    await release2();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('17. [M6 & m1~m5] start-prod.ts 계약/평문 KIS_*/BACKUP_DIR 거부 및 실패 롤백, runtime-listeners.ts !strictProd·onReady 롤백·동시 리스너 종료·비상 leasePreserved 정합성 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-m6-minors-'));
  try {
    const dataDir = join(root, 'data');
    const leaseDir = join(root, 'custom-leases');
    const backupOverlapDir = join(dataDir, 'nested-backup');
    mkdirSync(backupOverlapDir, { recursive: true, mode: 0o700 });
    createSampleWorkspaceAndResearchDbs(dataDir, leaseDir);
    rmSync(backupOverlapDir, { recursive: true, force: true });
    chmodSync(dataDir, 0o700);

    const configDir = join(root, '.config', 'gon-stock03');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    chmodSync(configDir, 0o700);
    const authFile = join(configDir, 'infisical-auth.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        clientId: 'cid-m6',
        clientSecret: 'csec-m6',
        projectId: 'proj-m6',
        domain: 'https://app.infisical.com',
      }),
      { mode: 0o600 },
    );

    // (17-a) [M6] 전용 계약·승인 환경변수 4종 모두 Fail-Closed 거부
    for (const contractKey of [
      'KIS_STRATEGY_CONTRACT',
      'KIS_STRATEGY_CONTRACT_FILE',
      'KIS_PAPER_APPROVAL',
      'KIS_PAPER_APPROVAL_FILE',
    ] as const) {
      assert.throws(
        () =>
          validateProductionDataDirectory({
            env: { STOCK_DATA_DIR: dataDir, [contractKey]: '/tmp/unverified-bypass.json' },
          }),
        (e: unknown) =>
          e instanceof ProdBootstrapError &&
          e.code === 'CONTRACT_OR_APPROVAL_OVERRIDE_FORBIDDEN',
      );
      await assert.rejects(
        () =>
          bootstrapProductionEnvironment({
            env: {
              STOCK_DATA_DIR: dataDir,
              INFISICAL_AUTH_FILE: authFile,
              [contractKey]: '/tmp/unverified-bypass.json',
            },
          }),
        (e: unknown) =>
          e instanceof ProdBootstrapError &&
          e.code === 'CONTRACT_OR_APPROVAL_OVERRIDE_FORBIDDEN',
      );
    }

    // (17-b) [M6] Infisical 주입 전 사전 평문 KIS_* 4종 모두 Fail-Closed 거부
    for (const kisKey of [
      'KIS_APP_KEY',
      'KIS_APP_SECRET',
      'KIS_CANO',
      'KIS_ACNT_PRDT_CD',
    ] as const) {
      await assert.rejects(
        () =>
          bootstrapProductionEnvironment({
            env: {
              STOCK_DATA_DIR: dataDir,
              INFISICAL_AUTH_FILE: authFile,
              [kisKey]: 'MockPaperAppKey12345',
            },
          }),
        (e: unknown) => e instanceof ProdBootstrapError && e.code === 'INLINE_KIS_SECRET_FORBIDDEN',
      );
    }

    // (17-c) [m4] BACKUP_DIR 별칭 중첩 거부 + vite.config.ts STOCK_DEV_DEMO_ONLY=1 기본 포트 4323 확인
    assert.throws(
      () =>
        validateProductionDataDirectory({
          env: { STOCK_DATA_DIR: dataDir, BACKUP_DIR: join(dataDir, 'sub-backups') },
        }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'DATA_DIR_OVERLAPS_BACKUP',
    );
    assert.equal(
      buildViteUserConfig({
        STOCK_DEV_DEMO_ONLY: '1',
        STOCK_API_PROXY_TARGET: 'http://127.0.0.1:4324',
      }).server?.port,
      4323,
    );

    // (17-d) [m5] verifyClient.configured() 실패 시(잘못된 계좌번호 길이 등) 주입했던 KIS_* 및 INFISICAL_* 모두 롤백 삭제 확인
    const rollbackSecretEnv: NodeJS.ProcessEnv = {
      STOCK_DATA_DIR: dataDir,
      INFISICAL_AUTH_FILE: authFile,
      INFISICAL_DOMAIN: 'https://app.infisical.com',
    };
    await assert.rejects(
      () =>
        bootstrapProductionEnvironment({
          env: rollbackSecretEnv,
          retryDelaysMs: [1],
          transport: (async (url) => {
            if (String(url).endsWith('/api/v1/auth/universal-auth/login')) {
              return Response.json({ accessToken: 'ephemeral-jwt' });
            }
            return Response.json({
              secrets: [
                { secretKey: 'KIS_APP_KEY', secretValue: 'MockPaperAppKey12345' },
                { secretKey: 'KIS_APP_SECRET', secretValue: 'MockPaperAppSecret67890' },
                { secretKey: 'KIS_CANO', secretValue: '123' }, // 8자리 미달 -> configured() === false
                { secretKey: 'KIS_ACNT_PRDT_CD', secretValue: '01' },
                { secretKey: 'OPENDART_API_KEY', secretValue: 'MockDartKey' },
              ],
            });
          }) as typeof fetch,
        }),
      (e: unknown) => e instanceof ProdBootstrapError && e.code === 'KIS_CREDENTIALS_INVALID',
    );
    for (const leakedKey of [
      'KIS_APP_KEY',
      'KIS_APP_SECRET',
      'KIS_CANO',
      'KIS_ACNT_PRDT_CD',
      'OPENDART_API_KEY',
      'INFISICAL_AUTH_FILE',
      'INFISICAL_DOMAIN',
    ]) {
      assert.equal(
        rollbackSecretEnv[leakedKey],
        undefined,
        `검증 실패 시 주입되었던 ${leakedKey}가 롤백 삭제되어야 한다`,
      );
    }

    // (17-e) [m3] startProductionServerInProcess에 전달한 커스텀 env.STOCK_ACCOUNT_LEASE_DIR이 Store.accountLease에 정확히 반영되는지 확인
    const [prodPrimary, prodCompat] = await reserveDistinctPortPair();
    const customEnvHandle = await startProductionServerInProcess({
      env: {
        HOME: root,
        HOST: '127.0.0.1',
        STOCK_PORT: String(prodPrimary),
        STOCK_COMPAT_PORT: String(prodCompat),
        STOCK_DATA_DIR: dataDir,
        STOCK_ACCOUNT_LEASE_DIR: leaseDir,
        GON_STOCK_KIS_IPC_DIR: join(root, 'ipc'),
        INFISICAL_AUTH_FILE: authFile,
      },
      registerProcessSignals: false,
      exitOnSignal: false,
      silent: true,
      transport: (async (url) => {
        if (String(url).endsWith('/api/v1/auth/universal-auth/login')) {
          return Response.json({ accessToken: 'ephemeral-jwt' });
        }
        return Response.json({
          secrets: [
            { secretKey: 'KIS_APP_KEY', secretValue: 'MockPaperAppKey12345' },
            { secretKey: 'KIS_APP_SECRET', secretValue: 'MockPaperAppSecret67890' },
            { secretKey: 'KIS_CANO', secretValue: '50123456' },
            { secretKey: 'KIS_ACNT_PRDT_CD', secretValue: '01' },
          ],
        });
      }) as typeof fetch,
    });
    try {
      assert.equal(customEnvHandle.store.accountLease.leaseDir, resolve(leaseDir));
    } finally {
      await customEnvHandle.stop();
    }

    // (17-f) [m1 & R2-m7] 단일 포트 프로덕션(STOCK_COMPAT_PORT 미설정)에서 STOCK_DEV_WEB_PORT=4323, STOCK_DEV_DEMO_ONLY=1, 미바인딩 4303 모두 제외 검증
    const singleProdCfg = resolveRuntimeListenerConfig(
      {
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        STOCK_PORT: '4304',
        STOCK_DEV_WEB_PORT: '4323',
        STOCK_DEV_DEMO_ONLY: '1',
      },
      { strictProductionLoopback: true },
    );
    assert.equal(singleProdCfg.compatPort, null);
    assert.equal(
      singleProdCfg.allowedPorts.includes(4323),
      false,
      '프로덕션 모드에서는 STOCK_DEV_WEB_PORT(4323)가 allowedPorts에 포함되면 안 된다',
    );
    assert.equal(
      singleProdCfg.allowedPorts.includes(4303),
      false,
      '단일 포트 프로덕션에서는 미바인딩 호환 포트(4303)가 allowedPorts에 포함되면 안 된다',
    );
    assert.deepEqual(singleProdCfg.allowedPorts, [4304]);

    // 개발 단일 포트 분기: 기본 [4303, primary], DEMO 전용 [4323, primary], 동일 포트 중복 제거 확인
    assert.deepEqual(
      resolveRuntimeListenerConfig({ HOST: '127.0.0.1', STOCK_PORT: '4304' }).allowedPorts,
      [4303, 4304],
    );
    assert.deepEqual(
      resolveRuntimeListenerConfig({ HOST: '127.0.0.1', STOCK_PORT: '4303' }).allowedPorts,
      [4303],
    );
    assert.deepEqual(
      resolveRuntimeListenerConfig({
        HOST: '127.0.0.1',
        STOCK_PORT: '4324',
        STOCK_DEV_DEMO_ONLY: '1',
      }).allowedPorts,
      [4323, 4324],
    );

    // (17-g) [m2] onReady 예외 발생 시 열린 소켓·Store·pidFile 롤백 정리, 종료 시 primary 즉시 수신 차단, 비상 종료 leasePreserved 실제 일치 검증
    const [rPrimary, rCompat] = await reserveDistinctPortPair();
    const readyFailPidFile = join(root, 'pid', 'ready-fail.pid');
    const readyFailStore = new Store(join(root, 'ready-fail.sqlite'), {
      leaseOptions: { leaseDir: join(root, 'ready-fail-leases') },
    });
    const dummyKis = new KisClient(
      { key: '', secret: '', account: '', product: '' },
      fetch,
      0,
      undefined,
      Date.now,
      { ipc: false },
    );
    const readyFailServer = makeServer(readyFailStore, dummyKis, [rCompat, rPrimary]);

    await assert.rejects(
      () =>
        bindDualLoopbackRuntime({
          primaryServer: readyFailServer,
          config: {
            host: '127.0.0.1',
            primaryPort: rPrimary,
            compatPort: rCompat,
            allowedPorts: [rCompat, rPrimary],
            pidFile: readyFailPidFile,
            shutdownTimeoutMs: 1_500,
            forceExitTimeoutMs: 3_000,
          },
          redactSensitive: (s) => s,
          onReady: () => {
            throw new Error('simulated onReady failure');
          },
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        }),
      /simulated onReady failure/,
    );
    assert.equal(readyFailServer.listening, false, 'onReady 예외 시 열린 주 소켓이 롤백 종료되어야 한다');
    assert.equal(existsSync(readyFailPidFile), false, 'onReady 예외 시 pidFile도 롤백 제거되어야 한다');

    // compat 드레인 대기 중에도 primaryServer.listening이 즉시 false로 닫히는지 검증 + 비상 종료 leasePreserved 실제 반영 검증
    const [dPrimary, dCompat] = await reserveDistinctPortPair();
    const emergStore = new Store(join(root, 'emerg.sqlite'), {
      leaseOptions: { leaseDir: join(root, 'emerg-leases') },
    });
    const emergKis = new KisClient(
      {
        key: 'EmergAppKey12345',
        secret: 'EmergAppSec67890',
        account: '50765432',
        product: '01',
      },
      fetch,
      0,
      undefined,
      Date.now,
      { ipc: false },
    );
    emergStore.accountLease.acquire(emergKis.accountFingerprint());
    const emergServer = makeServer(emergStore, emergKis, [dCompat, dPrimary]);
    const origStopAndClose = emergServer.stopAndCloseStore.bind(emergServer);
    let throwInStopCoordinator = false;
    emergServer.stopAndCloseStore = async (...args) => {
      if (throwInStopCoordinator) {
        throw new Error('simulated stopAndCloseStore crash');
      }
      return await origStopAndClose(...args);
    };

    const emergRuntime = await bindDualLoopbackRuntime({
      primaryServer: emergServer,
      config: {
        host: '127.0.0.1',
        primaryPort: dPrimary,
        compatPort: dCompat,
        allowedPorts: [dCompat, dPrimary],
        shutdownTimeoutMs: 300,
        forceExitTimeoutMs: 2_000,
      },
      redactSensitive: (s) => s,
      onEmergencyForceExit: () => {
        emergStore.close({ preserveHeldLeases: true });
        return (
          emergStore.accountLease.lastPreserveFailedLeaseCount() === 0 &&
          emergStore.accountLease.lastPreserveLeaseError() === null &&
          emergStore.accountLease.lastPreservedLeaseCount() > 0
        );
      },
      registerProcessSignals: false,
      exitOnSignal: false,
      silent: true,
    });

    const slowCompatReq = httpRequest({
      host: '127.0.0.1',
      port: dCompat,
      path: '/api/events/read',
      method: 'POST',
      headers: {
        Host: `127.0.0.1:${dCompat}`,
        Origin: `http://127.0.0.1:${dCompat}`,
        'X-Workbench': 'local',
        'Content-Type': 'application/json',
        'Content-Length': '200',
      },
    });
    slowCompatReq.on('error', () => {});
    slowCompatReq.write('{"ids":[');
    await new Promise((r) => setTimeout(r, 30));

    throwInStopCoordinator = true;
    const stopPromise = emergRuntime.stop();
    // stop() 시작 직후 compat 드레인 타임아웃(150ms)이 끝나기 전에도 primaryServer.listening은 이미 false여야 한다!
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      emergServer.listening,
      false,
      'compat 드레인 중에도 primaryServer는 즉시 신규 연결 수락을 닫아야 한다',
    );

    const emergOutcome = await stopPromise;
    slowCompatReq.destroy();
    assert.equal(emergOutcome.ok, false);
    assert.equal(
      emergOutcome.leasePreserved,
      true,
      '비상 종료(onEmergencyForceExit)로 실제 디스크에 Lease가 보존되었으면 leasePreserved: true여야 한다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('18. [R2-m1 & R2-m2 & R2-m4] 헬스체크 실패 시 정지->확인->스키마판독 순서, previous 기준 research.sqlite 지연 생성 비교, rollback 데이터 디렉터리 무접촉 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-r2-m1-m2-m4-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    const postCloseMs = Date.parse('2026-12-07T19:40:00+09:00');
    const mainPid = 94100;
    let svcState = 'inactive';
    let healthOk = true;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: { now: () => postCloseMs, homeDir: fakeHome, kisLockPath: kisLock },
    });

    const baseDeps = (offsetMs: number) => ({
      now: () => postCloseMs + offsetMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 0,
      healthcheckRetryDelayMs: 0,
      systemctl: {
        isActive: async () => svcState,
        getMainPid: async () => (svcState === 'active' ? mainPid : null),
        stop: async () => {
          svcState = 'inactive';
        },
        start: async () => {
          svcState = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        svcState === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (svcState !== 'active' || !healthOk) return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: {
            autopilot: { armed: false, phase: 'disarmed' },
            foreignOrders: [],
            foreignOrderBuyBlocked: false,
          },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? '1111111111111111111111111111111111111111';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      probeReleaseResearchSchema: () => getStandardInitialResearchSchemaSignature(),
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `rel:${targetSha}`, { mode: 0o600 });
      },
    });

    // v1 정상 배포(research.sqlite 미존재)
    const shaV1 = '1111111111111111111111111111111111111111';
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: baseDeps(1_000),
    });

    // (18-a) [R2-m1] deploy 헬스체크 실패 시 반드시 stop -> isActive -> inspectLoopbackListeners -> readSchemaSignature 순서로 호출되고,
    // stop 도중 완료된 스키마 마이그레이션(user_version=77)을 정확히 감지해 자동 롤백을 차단해야 한다.
    const postFailEvents: string[] = [];
    let trackingPostFail = false;
    const depsR2m1 = baseDeps(5_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: '2222222222222222222222222222222222222222',
          deps: {
            ...depsR2m1,
            systemctl: {
              ...depsR2m1.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
                trackingPostFail = true;
              },
              stop: async () => {
                if (trackingPostFail) {
                  postFailEvents.push('stop');
                  // 정지 중 WAL/마이그레이션이 커밋되는 상황 시뮬레이션
                  const wsDb = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
                  wsDb.exec('PRAGMA user_version = 77;');
                  wsDb.close();
                }
                svcState = 'inactive';
              },
              isActive: async () => {
                if (trackingPostFail && postFailEvents.includes('stop')) {
                  postFailEvents.push('isActive');
                }
                return svcState;
              },
            },
            inspectLoopbackListeners: async (ports) => {
              if (trackingPostFail && postFailEvents.includes('stop')) {
                postFailEvents.push('inspectLoopbackListeners');
              }
              return svcState === 'active'
                ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
                : [];
            },
            readSchemaSignature: (dataDir) => {
              if (trackingPostFail) {
                postFailEvents.push('readSchemaSignature');
              }
              return readSqliteSchemaSignature(dataDir);
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED',
    );
    assert.deepEqual(
      postFailEvents,
      ['stop', 'isActive', 'inspectLoopbackListeners', 'readSchemaSignature'],
      '헬스체크 실패 시 반드시 stop 및 정지 확인 직후에 스키마를 판독해야 한다',
    );

    // 다음 테스트를 위해 workspace user_version=0 및 active=v1 복구
    const wsReset = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
    wsReset.exec('PRAGMA user_version = 0;');
    wsReset.close();
    swapActiveAndPreviousDirectories(layout);
    svcState = 'active';
    healthOk = true;

    // (18-b) [R2-m1] stop() 후에도 서비스가 여전히 active이면 스키마 판독 및 디렉터리 교체를 Fail-Closed 중단해야 한다.
    let schemaReadAfterFailedStop = false;
    const depsUnstoppable = baseDeps(10_000);
    const shaV2Stick = '3333333333333333333333333333333333333333';
    let stuckAfterStart = false;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV2Stick,
          deps: {
            ...depsUnstoppable,
            systemctl: {
              ...depsUnstoppable.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
                stuckAfterStart = true;
              },
              stop: async () => {
                if (!stuckAfterStart) {
                  svcState = 'inactive';
                }
                // stuckAfterStart === true일 때는 정지 실패 시뮬레이션(svcState가 active로 유지)
              },
            },
            readSchemaSignature: (dataDir) => {
              if (stuckAfterStart) {
                schemaReadAfterFailedStop = true;
              }
              return readSqliteSchemaSignature(dataDir);
            },
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'HEALTHCHECK_FAILED',
    );
    assert.equal(
      schemaReadAfterFailedStop,
      false,
      '정지 확인 실패 시 스키마 판독이나 자동 롤백을 진행하면 안 된다',
    );
    assert.equal(
      readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'),
      `rel:${shaV2Stick}`,
      '정지 확인 실패 시 디렉터리 스왑도 수행하면 안 된다',
    );

    // (18-c) [R2-m2] previous 릴리스의 초기 research.sqlite 스키마 기준과 불일치하는 absent -> created 전환은 Fail-Closed 차단
    swapActiveAndPreviousDirectories(layout);
    svcState = 'active';
    healthOk = true;
    // 현재 active(v1)의 .release-meta.json에 의도적으로 구버전 initialResearchSchema 해시 기록 -> v2 배포 시 previous로 이동
    writeFileSync(
      join(layout.activeDir, RELEASE_META_FILENAME),
      JSON.stringify({
        sha: shaV1,
        builtAt: new Date(postCloseMs).toISOString(),
        initialResearchSchema: {
          researchUserVersion: 0,
          researchSchemaHash: '0'.repeat(64),
        },
      }),
      { mode: 0o600 },
    );

    const depsR2m2 = baseDeps(15_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: '4444444444444444444444444444444444444444',
          deps: {
            ...depsR2m2,
            systemctl: {
              ...depsR2m2.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
                // 신규 릴리스 기동 중 research.sqlite가 최초 지연 생성되지만 previous 기준 해시('000...')와 불일치
                const lazyRes = new ResearchStore({
                  researchDbPath: join(layout.dataDir, RESEARCH_DB_FILENAME),
                  workspaceDbPath: join(layout.dataDir, WORKSPACE_DB_FILENAME),
                });
                lazyRes.close();
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED',
    );

    // previous 릴리스의 기준을 확인할 수 없는 경우(targetReleaseInitialResearchSchema: null) 및 created -> absent 삭제 모두 Fail-Closed
    const preWithoutResearch = readSqliteSchemaSignature(layout.dataDir);
    const fakePreAbsent = {
      workspaceUserVersion: preWithoutResearch.workspaceUserVersion,
      workspaceSchemaVersion: preWithoutResearch.workspaceSchemaVersion,
      workspaceSchemaHash: preWithoutResearch.workspaceSchemaHash,
      researchUserVersion: null,
      researchSchemaHash: null,
      schemaHash: 'a'.repeat(64),
    };
    assert.equal(
      isSqliteSchemaCompatibleForRollback(fakePreAbsent, preWithoutResearch, {
        targetReleaseInitialResearchSchema: null,
      }),
      false,
      'previous 릴리스의 초기 research 스키마 기준이 미확인(null)이면 absent -> created는 Fail-Closed여야 한다',
    );
    assert.equal(
      isSqliteSchemaCompatibleForRollback(fakePreAbsent, preWithoutResearch, {
        targetReleaseInitialResearchSchema: {
          researchUserVersion: preWithoutResearch.researchUserVersion!,
          researchSchemaHash: preWithoutResearch.researchSchemaHash!,
        },
      }),
      true,
      'previous 릴리스의 초기 research 스키마 기준과 정확히 일치하고 workspace 불변이면 absent -> created는 호환이어야 한다',
    );

    // created -> absent (research.sqlite 삭제)는 Fail-Closed
    rmSync(join(layout.dataDir, RESEARCH_DB_FILENAME), { force: true });
    const afterResearchDeleted = readSqliteSchemaSignature(layout.dataDir);
    assert.equal(
      isSqliteSchemaCompatibleForRollback(preWithoutResearch, afterResearchDeleted),
      false,
      'research.sqlite가 created -> absent로 삭제된 경우는 비호환(Fail-Closed)이어야 한다',
    );

    // unverifiable release dir(메타데이터에 initialResearchSchema 없고 research-store.ts도 없음) -> null 반환
    const emptyRelDir = join(root, 'legacy-rel');
    mkdirSync(emptyRelDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(emptyRelDir, RELEASE_META_FILENAME), JSON.stringify({ sha: shaV1 }), {
      mode: 0o600,
    });
    assert.equal(resolveReleaseInitialResearchSchema(emptyRelDir), null);

    // (18-d) [R2-m4] rollback은 데이터 디렉터리의 .restore-* 파일을 건드리지 않아야 한다(무원장 코드 롤백 경계)
    healthOk = true;
    svcState = 'inactive';
    const shaV5 = '5555555555555555555555555555555555555555';
    const shaV6 = '6666666666666666666666666666666666666666';
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV5,
      deps: baseDeps(20_000),
    });
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV6,
      deps: baseDeps(25_000),
    });
    const sentinelRestoreFile = join(layout.dataDir, '.restore-unrelated-sentinel');
    writeFileSync(sentinelRestoreFile, 'keep-untouched', { mode: 0o600 });
    await runProdCtl({
      subcommand: 'rollback',
      deps: baseDeps(30_000),
    });
    assert.equal(
      existsSync(sentinelRestoreFile),
      true,
      'rollback 서브커맨드는 dataDir 내 .restore-* 정리를 수행하지 않아야 한다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('19. [R2-m3 & R2-m5 & R2-m6 & R2-m7] 백업 flock 후 --chdir 경합 방어, 2-프로세스 FD 상속 잠금·fchmodSync 래핑, trashPrev 예외 격리, 경계 UX 및 헬스체크 여유 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-r2-m3-m5-m6-m7-'));
  try {
    // (19-a) [R2-m3 & #392 n2] flock 대기 중 active 디렉터리가 atomic swap되고 구 trashPrev가 삭제되어도,
    // backup 유닛 템플릿에서 동적 해석한 WorkingDirectory·ExecStart(--chdir=<active>)로 신규 active를 참조함을 결정론적 상태 폴링으로 실증
    const raceHome = join(root, 'race-home');
    const raceLayout = resolveProdLayoutPaths({
      homeDir: raceHome,
      kisLockPath: join(root, 'locks', 'race-kis.lock'),
    });
    const { srvRoot, activeDir, previousDir: prevDir, prodOpsLockPath: raceLock } = raceLayout;
    const stagingDir = join(srvRoot, '.staging-new');
    for (const d of [activeDir, prevDir, stagingDir, join(raceLayout.stateRoot)]) {
      mkdirSync(d, { recursive: true, mode: 0o700 });
    }
    writeFileSync(join(activeDir, 'marker.txt'), 'old-active-v1', { mode: 0o600 });
    writeFileSync(join(prevDir, 'marker.txt'), 'ancient-prev-v0', { mode: 0o600 });
    writeFileSync(join(stagingDir, 'marker.txt'), 'new-active-v2', { mode: 0o600 });

    const backupUnitTemplate = readFileSync(
      resolve('deploy/systemd/gon-stock03-backup.service'),
      'utf8',
    );
    const workingDirMatch = backupUnitTemplate.match(/^WorkingDirectory=(.+)$/m);
    const execStartMatch = backupUnitTemplate.match(/^ExecStart=(.+)$/m);
    assert.ok(workingDirMatch?.[1], 'backup 유닛에 WorkingDirectory가 정의되어야 한다');
    assert.ok(execStartMatch?.[1], 'backup 유닛에 ExecStart가 정의되어야 한다');

    const resolvedWorkingDir = workingDirMatch[1].trim().replaceAll('%h', raceHome);
    assert.equal(resolvedWorkingDir, srvRoot);
    const execTokens = execStartMatch[1]
      .trim()
      .replaceAll('%h', raceHome)
      .split(/\s+/);
    const chdirTokenIdx = execTokens.findIndex((tok) => tok.startsWith('--chdir='));
    assert.ok(chdirTokenIdx >= 5, 'backup 유닛 ExecStart에 flock 뒤 --chdir 토큰이 포함되어야 한다');
    assert.equal(execTokens[0], '/usr/bin/flock');
    assert.equal(execTokens[chdirTokenIdx - 1], '/usr/bin/env');
    assert.equal(execTokens[chdirTokenIdx], `--chdir=${activeDir}`);

    const dynamicFlockPrefix = execTokens.slice(0, chdirTokenIdx + 1).map((tok, idx, arr) =>
      idx > 0 && arr[idx - 1] === '-w' ? '10' : tok,
    );
    assert.equal(dynamicFlockPrefix[3], '10');
    assert.equal(dynamicFlockPrefix[4], raceLock);

    const releaseRaceLock = await defaultAcquireExclusiveFlocks([raceLock]);
    const waiter = spawn(
      dynamicFlockPrefix[0]!,
      [...dynamicFlockPrefix.slice(1), '/bin/cat', 'marker.txt'],
      { cwd: resolvedWorkingDir, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let waiterOut = '';
    waiter.stdout?.on('data', (chunk: Buffer) => {
      waiterOut += chunk.toString('utf8');
    });

    // 고정 80ms sleep 대신 waiter 프로세스가 실제 raceLock FD를 열고 커널 flock 대기(S 상태)에 진입할 때까지 결정론적 폴링
    const waitDeadline = Date.now() + 5_000;
    let enteredFlockWait = false;
    while (Date.now() < waitDeadline) {
      if (waiter.exitCode !== null) {
        throw new Error(`flock waiter exited prematurely with code ${String(waiter.exitCode)}`);
      }
      if (waiter.pid) {
        try {
          const fdDir = `/proc/${waiter.pid}/fd`;
          const hasLockFd = readdirSync(fdDir).some((fdName) => {
            try {
              return readlinkSync(join(fdDir, fdName)) === raceLock;
            } catch {
              return false;
            }
          });
          if (hasLockFd) {
            const procStat = readFileSync(`/proc/${waiter.pid}/stat`, 'utf8');
            const afterComm = procStat.slice(procStat.lastIndexOf(')') + 2);
            const procState = afterComm[0];
            if (procState === 'S' || procState === 'D') {
              enteredFlockWait = true;
              break;
            }
          }
        } catch {
          /* /proc 엔트리 초기화 중 재시도 */
        }
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(enteredFlockWait, true, 'waiter가 실제 raceLock을 열고 flock 대기에 진입해야 한다');

    promoteStagingToActiveDirectory({
      paths: raceLayout,
      stagingDir,
    });
    await releaseRaceLock();

    const waiterExitCode = await new Promise<number | null>((resolveExit) => {
      if (waiter.exitCode !== null) {
        resolveExit(waiter.exitCode);
        return;
      }
      waiter.once('exit', (code) => resolveExit(code));
    });
    assert.equal(waiterExitCode, 0);
    assert.equal(
      waiterOut.trim(),
      'new-active-v2',
      'flock 대기 중 active가 교체되어도 --chdir 재해석으로 신규 active를 참조해야 한다',
    );

    // (19-b) [R2-m5] 실제 2-프로세스 배타 잠금 경합(FD 직접 상속) + 정상 해제 + fchmodSync 예외 PERMISSION_INVALID 래핑 검증
    const crossLock = join(root, 'locks', 'two-proc.lock');
    const holderScript = `
      import { defaultAcquireExclusiveFlocks } from ${JSON.stringify(resolve('scripts/prod-ctl.ts'))};
      const release = await defaultAcquireExclusiveFlocks([${JSON.stringify(crossLock)}]);
      process.stdout.write('HELD\\n');
      process.stdin.resume();
      await new Promise((r) => process.stdin.once('end', r));
      await release();
    `;
    const holderProc = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', holderScript],
      { cwd: resolve('.'), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    try {
      await new Promise<void>((resolveHeld, rejectHeld) => {
        let buf = '';
        const t = setTimeout(() => rejectHeld(new Error('holder timeout')), 8_000);
        holderProc.stdout?.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          if (buf.includes('HELD')) {
            clearTimeout(t);
            resolveHeld();
          }
        });
        holderProc.once('exit', (code) => {
          clearTimeout(t);
          rejectHeld(new Error(`holder exited early: ${String(code)}`));
        });
      });

      // 다른 프로세스가 FD 상속 flock 보유 중: Node 측 및 외부 /usr/bin/flock -n 모두 즉시 거부
      await assert.rejects(
        () => defaultAcquireExclusiveFlocks([crossLock]),
        (e: unknown) => e instanceof ProdCtlError && e.code === 'LOCK_CONTENTION',
      );
      const externalFlockCheck = spawnSync('/usr/bin/flock', ['-n', crossLock, 'true'], {
        encoding: 'utf8',
      });
      assert.notEqual(
        externalFlockCheck.status,
        0,
        '자식 프로세스가 보유 중인 FD 상속 flock에 대해 외부 /usr/bin/flock -n도 차단되어야 한다',
      );
    } finally {
      holderProc.stdin?.end();
      await new Promise<void>((resolveExit) => {
        if (holderProc.exitCode !== null) {
          resolveExit();
          return;
        }
        const killFallback = setTimeout(() => {
          try {
            holderProc.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          resolveExit();
        }, 2_000);
        killFallback.unref?.();
        holderProc.once('exit', () => {
          clearTimeout(killFallback);
          resolveExit();
        });
      });
    }

    // 자식 프로세스 해제 후 정상 획득·권한 보정(0644 -> 0600) 확인
    chmodSync(crossLock, 0o644);
    const reacquired = await defaultAcquireExclusiveFlocks([crossLock]);
    try {
      assert.equal(lstatSync(crossLock).mode & 0o777, 0o600);
    } finally {
      await reacquired();
    }

    // fchmodSync 실패가 원시 예외가 아닌 ProdCtlError('PERMISSION_INVALID')로 래핑되고 FD가 누수되지 않음 검증
    chmodSync(crossLock, 0o644);
    await assert.rejects(
      () =>
        defaultAcquireExclusiveFlocks([crossLock], {
          fchmodFn: () => {
            const err = new Error('operation not permitted') as NodeJS.ErrnoException;
            err.code = 'EPERM';
            throw err;
          },
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'PERMISSION_INVALID',
    );
    // 실패 후 잠금이 남지 않았는지 재획득으로 확인
    const afterFchmodErr = await defaultAcquireExclusiveFlocks([crossLock]);
    await afterFchmodErr();

    // (19-c) [R2-m6] promoteStagingToActiveDirectory: trashPrev 정리(rmSync) 예외 격리 및 경고 기록 검증
    const trashHome = join(root, 'trash-home');
    const trashLayout = resolveProdLayoutPaths({
      homeDir: trashHome,
      kisLockPath: join(root, 'locks', 'trash-kis.lock'),
    });
    const trashStage = join(trashLayout.srvRoot, '.staging-v3');
    for (const d of [trashLayout.activeDir, trashLayout.previousDir, trashStage]) {
      mkdirSync(join(d, 'dist'), { recursive: true, mode: 0o700 });
    }
    writeFileSync(join(trashLayout.previousDir, 'dist', 'index.html'), 'prev-v1', { mode: 0o600 });
    writeFileSync(join(trashLayout.activeDir, 'dist', 'index.html'), 'active-v2', { mode: 0o600 });
    writeFileSync(join(trashStage, 'dist', 'index.html'), 'stage-v3', { mode: 0o600 });

    const warnings: string[] = [];
    const promoteRes = promoteStagingToActiveDirectory({
      paths: trashLayout,
      stagingDir: trashStage,
      rmFn: () => {
        const err = new Error('resource busy') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      },
      onWarn: (msg) => warnings.push(msg),
    });
    assert.equal(warnings.length, 1, 'trashPrev 정리 실패 시 경고가 1건 기록되어야 한다');
    assert.match(warnings[0]!, /\.trash-prev-/);
    assert.equal(promoteRes.trashCleanupWarning, warnings[0]);
    assert.equal(
      readFileSync(join(trashLayout.activeDir, 'dist', 'index.html'), 'utf8'),
      'stage-v3',
      'trashPrev 정리 실패와 무관하게 active 교체가 완료되어야 한다',
    );
    assert.equal(
      readFileSync(join(trashLayout.previousDir, 'dist', 'index.html'), 'utf8'),
      'active-v2',
    );

    // (19-d) [R2-m7] 기본 헬스체크 대기 여유 상향(30회 × 1,000ms = 30초) 및 선택 비밀키 사전 주입 차단 + dev:isolated 충돌 안내 검증
    assert.equal(DEFAULT_HEALTHCHECK_RETRIES, 30);
    assert.equal(DEFAULT_HEALTHCHECK_RETRY_DELAY_MS, 1_000);

    assert.ok(FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS.includes('OPENDART_API_KEY'));
    assert.ok(FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS.includes('FRED_API_KEY'));
    assert.ok(FORBIDDEN_PRE_INJECTED_KIS_ENV_KEYS.includes('KIS_HTS_ID'));

    const prodDataDir = join(root, 'm7-data');
    const prodLeaseDir = join(root, 'm7-leases');
    createSampleWorkspaceAndResearchDbs(prodDataDir, prodLeaseDir);
    const prodCfgDir = join(root, '.config', 'gon-stock03');
    mkdirSync(prodCfgDir, { recursive: true, mode: 0o700 });
    chmodSync(prodCfgDir, 0o700);
    const prodAuthFile = join(prodCfgDir, 'infisical-auth.json');
    writeFileSync(
      prodAuthFile,
      JSON.stringify({
        clientId: 'cid-m7',
        clientSecret: 'csec-m7',
        projectId: 'proj-m7',
        domain: 'https://app.infisical.com',
      }),
      { mode: 0o600 },
    );

    for (const optSecretKey of ['OPENDART_API_KEY', 'FRED_API_KEY', 'KIS_HTS_ID'] as const) {
      await assert.rejects(
        () =>
          bootstrapProductionEnvironment({
            env: {
              STOCK_DATA_DIR: prodDataDir,
              INFISICAL_AUTH_FILE: prodAuthFile,
              [optSecretKey]: 'plaintext-optional-secret',
            },
          }),
        (e: unknown) => e instanceof ProdBootstrapError && e.code === 'INLINE_KIS_SECRET_FORBIDDEN',
        `사전 평문 주입 ${optSecretKey}는 INLINE_KIS_SECRET_FORBIDDEN으로 차단되어야 한다`,
      );
    }

    // dev:isolated 포트 충돌 안내 문구 검증(기존 운영 서버 안내 대신 격리 개발 인스턴스 충돌 및 포트 변경 안내)
    const isoMsg = formatDevPortConflictMessage([4323, 4324], '127.0.0.1', { isolated: true });
    assert.match(isoMsg, /격리 개발 포트/);
    assert.match(isoMsg, /STOCK_DEV_WEB_PORT=/);
    assert.equal(
      isoMsg.includes('상시 운영 서버 실행 중 가능성'),
      false,
      'dev:isolated 충돌 시 상시 운영 서버 충돌 문구를 출력하면 안 된다',
    );

    const busyIsoServer = createNetServer();
    await new Promise<void>((r) => busyIsoServer.listen(0, '127.0.0.1', r));
    const busyIsoPort = (busyIsoServer.address() as AddressInfo).port;
    let freeIsoCompanion = await reserveEphemeralPort();
    while (freeIsoCompanion === busyIsoPort || freeIsoCompanion === 4303 || freeIsoCompanion === 4304) {
      freeIsoCompanion = await reserveEphemeralPort();
    }
    try {
      const isoCli = spawnSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/dev.ts', '--isolated'],
        {
          cwd: resolve('.'),
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            STOCK_DEV_WEB_PORT: String(busyIsoPort),
            STOCK_PORT: String(freeIsoCompanion),
          },
        },
      );
      assert.notEqual(isoCli.status, 0);
      assert.match(isoCli.stderr, /격리 개발 포트/);
      assert.match(isoCli.stderr, /STOCK_DEV_WEB_PORT=/);
      assert.equal(isoCli.stderr.includes('상시 운영 서버 실행 중 가능성'), false);
    } finally {
      await new Promise<void>((r) => busyIsoServer.close(() => r()));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('20. [PR #392 R2 감사 M1·M2·m1·m3·Nit1] 무음 폴백 제거, 실제 프로브 외부 cwd·env 격리·symlink 차단, 지연 프로브, flock 비-1 진단 및 대문자 해시 정규화 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-pr392-audit-fixes-'));
  const prevCwd = process.cwd();
  const repoRoot = resolve('.');
  try {
    // (20-a) [M1] deploy 시 probe가 null이면 .release-meta.json에 initialResearchSchema를 무음 폴백 기록하지 않고 생략(Fail-Closed)
    const fakeHome = join(root, 'm1-home');
    const kisLock = join(root, 'locks', 'm1-kis.lock');
    const fakeRepo = join(root, 'm1-repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    const postCloseMs = Date.parse('2026-12-07T20:00:00+09:00');
    const mainPid = 96100;
    let svcState = 'inactive';
    let healthOk = true;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: { now: () => postCloseMs, homeDir: fakeHome, kisLockPath: kisLock },
    });

    const makeM1Deps = (offsetMs: number, probeSpy?: (dir: string) => ReturnType<typeof probeReleaseInitialResearchSchema>) => ({
      now: () => postCloseMs + offsetMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 0,
      healthcheckRetryDelayMs: 0,
      ...(probeSpy ? { probeReleaseResearchSchema: probeSpy } : {}),
      systemctl: {
        isActive: async () => svcState,
        getMainPid: async () => (svcState === 'active' ? mainPid : null),
        stop: async () => {
          svcState = 'inactive';
        },
        start: async () => {
          svcState = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        svcState === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (svcState !== 'active' || !healthOk) return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: {
            autopilot: { armed: false, phase: 'disarmed' },
            foreignOrders: [],
            foreignOrderBuyBlocked: false,
          },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? '1111111111111111111111111111111111111111';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `m1:${targetSha}`, { mode: 0o600 });
      },
    });

    // v1 배포: mock stagingDir에 research-store.ts가 없어 기본 probe가 null 반환 -> initialResearchSchema 키 생략 확인!
    const shaV1 = '1111111111111111111111111111111111111111';
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: makeM1Deps(1_000),
    });
    const v1Meta = JSON.parse(
      readFileSync(join(layout.activeDir, RELEASE_META_FILENAME), 'utf8'),
    ) as Record<string, unknown>;
    assert.equal(
      'initialResearchSchema' in v1Meta,
      false,
      'probe가 null일 때 호출자 스키마로 무음 폴백해 initialResearchSchema를 기록하면 안 된다',
    );

    // v2 배포 실패 + research.sqlite 최초 지연 생성: previous(v1)의 초기 스키마를 검증할 수 없으므로 Fail-Closed 차단!
    const depsV2Fail = makeM1Deps(5_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: '2222222222222222222222222222222222222222',
          deps: {
            ...depsV2Fail,
            systemctl: {
              ...depsV2Fail.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
                const lazyRes = new ResearchStore({
                  researchDbPath: join(layout.dataDir, RESEARCH_DB_FILENAME),
                  workspaceDbPath: join(layout.dataDir, WORKSPACE_DB_FILENAME),
                });
                lazyRes.close();
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED_SCHEMA_CHANGED_MANUAL_RESTORE_REQUIRED',
    );

    // (20-b) [m1] schemaHash가 동일한 일반 rollback(--dry-run 및 실행)에서는 probeReleaseResearchSchema를 0회 지연 호출
    healthOk = true;
    svcState = 'inactive';
    const shaV3 = '3333333333333333333333333333333333333333';
    const shaV4 = '4444444444444444444444444444444444444444';
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV3,
      deps: makeM1Deps(10_000),
    });
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV4,
      deps: makeM1Deps(15_000),
    });
    let lazyProbeCalls = 0;
    const countingProbe = (dir: string) => {
      lazyProbeCalls += 1;
      return probeReleaseInitialResearchSchema(dir);
    };
    const dryRb = await runProdCtl({
      subcommand: 'rollback',
      dryRun: true,
      deps: makeM1Deps(20_000, countingProbe),
    });
    assert.equal(dryRb.dryRun, true);
    assert.equal(lazyProbeCalls, 0, 'schemaHash 불변 rollback --dry-run에서는 프로브를 실행하면 안 된다');

    const realRb = await runProdCtl({
      subcommand: 'rollback',
      deps: makeM1Deps(25_000, countingProbe),
    });
    assert.equal(realRb.healthOk, true);
    assert.equal(lazyProbeCalls, 0, 'schemaHash 불변 rollback 실행에서는 프로브를 실행하면 안 된다');
    assert.equal(
      isResearchLazyCreatedTransition(
        readSqliteSchemaSignature(layout.dataDir),
        readSqliteSchemaSignature(layout.dataDir),
      ),
      false,
    );

    // (20-c) [M2] 실제 spawnSync 프로브 실행: (1) node_modules 없는 외부 cwd에서도 cwd: releaseDir로 성공
    const stdSig = getStandardInitialResearchSchemaSignature();
    const externalEmptyCwd = join(root, 'external-no-node-modules');
    mkdirSync(externalEmptyCwd, { recursive: true, mode: 0o700 });
    process.chdir(externalEmptyCwd);
    try {
      const probedFromOutside = resolveReleaseInitialResearchSchema(repoRoot);
      assert.deepEqual(
        probedFromOutside,
        stdSig,
        '외부 cwd에서도 cwd: releaseDir을 통해 실제 spawnSync 프로브가 성공해야 한다',
      );
    } finally {
      process.chdir(prevCwd);
    }

    // (20-d) [M2 / R2-new-m1 / R2-new-n1 / R2-new-n4] 실제 spawnSync 프로브 환경 격리
    // (NODE_OPTIONS·시크릿·DB env 비유입 + TMPDIR===tmpDir + TSX_DISABLE_CACHE==='1') 및 커스텀 릴리스 스키마 측정 검증
    const customRelDir = join(root, 'custom-rel-v7');
    const parentProbeTmpDir = join(root, 'parent-probe-tmp');
    mkdirSync(join(customRelDir, 'server', 'research'), { recursive: true, mode: 0o700 });
    mkdirSync(parentProbeTmpDir, { recursive: true, mode: 0o700 });
    // node_modules만 저장소에서 연결해 tsx 로드 가능하게 두고, server/research/research-store.ts 체인은 100% 실디렉터리·실파일 유지
    symlinkSync(join(repoRoot, 'node_modules'), join(customRelDir, 'node_modules'));
    writeFileSync(
      join(customRelDir, 'server', 'research', 'research-store.ts'),
      `import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
export class ResearchStore {
  private readonly db: DatabaseSync;
  constructor(opts: { researchDbPath: string; workspaceDbPath: string }) {
    for (const forbidden of ['NODE_OPTIONS', 'KIS_APP_SECRET', 'INFISICAL_CLIENT_SECRET', 'STOCK_DATA_DIR', 'STOCK_DB']) {
      if (process.env[forbidden] !== undefined) {
        throw new Error('ENV_LEAK:' + forbidden);
      }
    }
    const expectedTmpDir = dirname(opts.researchDbPath);
    if (process.env.TMPDIR !== expectedTmpDir) {
      throw new Error('TMPDIR_MISMATCH:' + String(process.env.TMPDIR) + '!==' + expectedTmpDir);
    }
    if (process.env.TMPDIR === ${JSON.stringify(parentProbeTmpDir)}) {
      throw new Error('TMPDIR_INHERITED_PARENT');
    }
    if (!basename(expectedTmpDir).startsWith('gon-rel-research-schema-')) {
      throw new Error('TMPDIR_UNEXPECTED_NAME:' + expectedTmpDir);
    }
    if (process.env.TSX_DISABLE_CACHE !== '1') {
      throw new Error('TSX_DISABLE_CACHE_MISSING:' + String(process.env.TSX_DISABLE_CACHE));
    }
    this.db = new DatabaseSync(opts.researchDbPath);
    this.db.exec(\`
      PRAGMA user_version = 7;
      CREATE TABLE research_runs (id TEXT PRIMARY KEY);
      CREATE TABLE research_genomes (genome_id TEXT PRIMARY KEY);
      CREATE TABLE research_candidates (id TEXT PRIMARY KEY);
      CREATE TABLE corporate_action_events (id TEXT PRIMARY KEY);
    \`);
  }
  close(): void {
    this.db.close();
  }
}
`,
      { mode: 0o600 },
    );

    const savedEnv: Record<string, string | undefined> = {
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      KIS_APP_SECRET: process.env.KIS_APP_SECRET,
      INFISICAL_CLIENT_SECRET: process.env.INFISICAL_CLIENT_SECRET,
      STOCK_DATA_DIR: process.env.STOCK_DATA_DIR,
      STOCK_DB: process.env.STOCK_DB,
      TMPDIR: process.env.TMPDIR,
      TSX_DISABLE_CACHE: process.env.TSX_DISABLE_CACHE,
    };
    process.env.NODE_OPTIONS = '--require=/nonexistent/must-not-inherit-in-probe.cjs';
    process.env.KIS_APP_SECRET = 'forbidden-parent-kis-secret';
    process.env.INFISICAL_CLIENT_SECRET = 'forbidden-parent-infisical-secret';
    process.env.STOCK_DATA_DIR = '/tmp/forbidden-parent-data-dir';
    process.env.STOCK_DB = '/tmp/forbidden-parent.sqlite';
    process.env.TMPDIR = parentProbeTmpDir;
    delete process.env.TSX_DISABLE_CACHE;
    let customProbed: ReturnType<typeof probeReleaseInitialResearchSchema> = null;
    try {
      customProbed = probeReleaseInitialResearchSchema(customRelDir);
      assert.ok(
        customProbed !== null,
        'NODE_OPTIONS·시크릿 제거 및 격리 TMPDIR·TSX_DISABLE_CACHE=1로 실제 프로브가 정상 완료되어야 한다',
      );
      assert.equal(customProbed.researchUserVersion, 7);
      assert.notEqual(customProbed.researchSchemaHash, stdSig.researchSchemaHash);
      assert.deepEqual(
        readdirSync(parentProbeTmpDir),
        [],
        '프로브 완료 후 부모 TMPDIR 아래에 임시 디렉터리나 tsx 캐시가 남지 않아야 한다',
      );

      // [R2-new-n1] mkdtempSync 실패(미존재 TMPDIR) 시 원시 예외 대신 null Fail-Closed 반환
      process.env.TMPDIR = join(root, 'nonexistent-probe-tmpdir-nit1');
      assert.equal(
        probeReleaseInitialResearchSchema(customRelDir),
        null,
        'TMPDIR 미존재 등으로 mkdtempSync가 실패하면 예외 대신 null Fail-Closed를 반환해야 한다',
      );
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // [R2-new-m2 / R2-new-n4] customProbed 불일치를 isSqliteSchemaCompatibleForRollback에 직접 연결해 false 검증 + workspace 버전 불일치 시 isResearchLazyCreatedTransition false 검증
    const baseSig = readSqliteSchemaSignature(layout.dataDir);
    const preNoResearch = {
      workspaceUserVersion: baseSig.workspaceUserVersion,
      workspaceSchemaVersion: baseSig.workspaceSchemaVersion,
      workspaceSchemaHash: baseSig.workspaceSchemaHash,
      researchUserVersion: null,
      researchSchemaHash: null,
      schemaHash: '0'.repeat(64),
    };
    const currWithStdResearch = {
      ...baseSig,
      researchUserVersion: stdSig.researchUserVersion,
      researchSchemaHash: stdSig.researchSchemaHash,
      schemaHash: '1'.repeat(64),
    };
    assert.equal(
      isSqliteSchemaCompatibleForRollback(preNoResearch, currWithStdResearch, {
        targetReleaseInitialResearchSchema: customProbed,
      }),
      false,
      'previous 릴리스의 커스텀 research 스키마(v7)와 현재 표준 research 스키마가 불일치하면 false(Fail-Closed)여야 한다',
    );
    assert.equal(
      isResearchLazyCreatedTransition(
        { ...preNoResearch, workspaceUserVersion: baseSig.workspaceUserVersion + 1 },
        currWithStdResearch,
      ),
      false,
      'workspaceUserVersion이 불일치하면 isResearchLazyCreatedTransition은 false를 반환해야 한다',
    );
    assert.equal(
      isResearchLazyCreatedTransition(
        {
          ...preNoResearch,
          workspaceSchemaVersion: (baseSig.workspaceSchemaVersion ?? 0) + 1,
        },
        currWithStdResearch,
      ),
      false,
      'workspaceSchemaVersion이 불일치하면 isResearchLazyCreatedTransition은 false를 반환해야 한다',
    );

    // (20-e) [M2 / R2-new-m2 / R2-new-n3] 중간 경로 심볼릭 링크 체인 거부(비플라시보 node_modules 연결 + 커스텀 probeFn 미호출)
    const symRelDir = join(root, 'sym-intermediate-rel');
    mkdirSync(symRelDir, { recursive: true, mode: 0o700 });
    symlinkSync(join(repoRoot, 'node_modules'), join(symRelDir, 'node_modules'));
    symlinkSync(join(customRelDir, 'server'), join(symRelDir, 'server'));
    assert.equal(
      probeReleaseInitialResearchSchema(symRelDir),
      null,
      '중간 디렉터리(server)가 심볼릭 링크이면 node_modules가 연결되어 있어도 프로브가 즉시 거부(null)되어야 한다',
    );
    assert.equal(resolveReleaseInitialResearchSchema(symRelDir), null);

    const realMetaRel = join(root, 'real-meta-rel');
    mkdirSync(realMetaRel, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(realMetaRel, RELEASE_META_FILENAME),
      JSON.stringify({
        sha: shaV1,
        initialResearchSchema: {
          researchUserVersion: stdSig.researchUserVersion,
          researchSchemaHash: stdSig.researchSchemaHash.toUpperCase(), // [Nit 1] 대문자 hex 정규화도 함께 검증
        },
      }),
      { mode: 0o600 },
    );
    // [Nit 1] 대문자 hex 해시가 소문자로 정규화되어 표준 시그니처와 정확히 일치
    assert.deepEqual(resolveReleaseInitialResearchSchema(realMetaRel), stdSig);

    const symParentRel = join(root, 'sym-parent-rel');
    symlinkSync(realMetaRel, symParentRel);
    assert.equal(
      resolveReleaseInitialResearchSchema(symParentRel),
      null,
      '릴리스 디렉터리 자체가 심볼릭 링크이면 메타데이터 판독도 즉시 거부(null)되어야 한다',
    );
    let symCustomProbeCalls = 0;
    assert.equal(
      resolveReleaseInitialResearchSchema(symParentRel, () => {
        symCustomProbeCalls += 1;
        return stdSig;
      }),
      null,
      '릴리스 디렉터리가 심볼릭 링크이면 커스텀 probeFn 진입 전 즉시 null을 반환해야 한다',
    );
    assert.equal(
      symCustomProbeCalls,
      0,
      '심볼릭 링크 릴리스 디렉터리에 대해서는 커스텀 probeFn이 0회 호출되어야 한다',
    );

    // (20-f) [m3] /usr/bin/flock -n 3 비-1 종료(exit=65 등) 및 시그널 종료 시 stderr·signal 진단 보존 검증
    const diagLock = join(root, 'locks', 'diag.lock');
    await assert.rejects(
      () =>
        defaultAcquireExclusiveFlocks([diagLock], {
          flockRunner: () => ({
            status: 65,
            stderr: 'flock: 3: Bad file descriptor\n',
          }),
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'LOCK_CONTENTION' &&
        e.message.includes('exit=65') &&
        e.message.includes('Bad file descriptor') &&
        !e.message.includes('이미 다른 운영 작업'),
    );
    await assert.rejects(
      () =>
        defaultAcquireExclusiveFlocks([diagLock], {
          flockRunner: () => ({
            status: null,
            signal: 'SIGKILL',
            stderr: '',
          }),
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'LOCK_CONTENTION' &&
        e.message.includes('signal=SIGKILL'),
    );
  } finally {
    process.chdir(prevCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

test('21. [#405-A 섹션 1] stop 후 승격·교체·메타 기록 예외 보상 복구 및 best-effort 재기동, 정지 미확인·롤백 진단 안내, 실패 경로 trashCleanupWarning 보존, 오프라인 DB 비문자열 status Fail-Closed 대칭화 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-405a-sec1-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    const postCloseMs = Date.parse('2026-12-07T20:00:00+09:00');
    const mainPid = 97100;
    let svcState = 'inactive';
    let healthOk = true;
    let startCalls = 0;
    let failNextRestartWith: Error | null = null;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: { now: () => postCloseMs, homeDir: fakeHome, kisLockPath: kisLock },
    });

    const makeDeps = (offsetMs: number) => ({
      now: () => postCloseMs + offsetMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 0,
      healthcheckRetryDelayMs: 0,
      systemctl: {
        isActive: async () => svcState,
        getMainPid: async () => (svcState === 'active' ? mainPid : null),
        stop: async () => {
          svcState = 'inactive';
        },
        start: async () => {
          startCalls += 1;
          if (failNextRestartWith) {
            const err = failNextRestartWith;
            failNextRestartWith = null;
            throw err;
          }
          svcState = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        svcState === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (svcState !== 'active' || !healthOk) return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: {
            autopilot: { armed: false, phase: 'disarmed' },
            foreignOrders: [],
            foreignOrderBuyBlocked: false,
          },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? '1111111111111111111111111111111111111111';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `rel:${targetSha}`, { mode: 0o600 });
      },
    });

    const shaV1 = '1111111111111111111111111111111111111111';
    const shaV2 = '2222222222222222222222222222222222222222';
    const shaV3 = '3333333333333333333333333333333333333333';
    const shaV4 = '4444444444444444444444444444444444444444';

    // 초기 v1·v2 배포 (active=v2, previous=v1, svcState=active)
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: makeDeps(1_000),
    });
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV2,
      deps: makeDeps(2_000),
    });
    assert.equal(svcState, 'active');

    // (21-a) [#388-spot m1] deploy: stop() 직후 (1) 디렉터리 승격 EACCES 실패 + best-effort 재기동 성공,
    // (2) 승격 완료 후 last-deploy.json 기록 ENOSPC 실패 + trashPrev 보존 시 active/previous 원상 복구 + best-effort 재기동 실패 안내 + [#392 n3] trashCleanupWarning 보존
    startCalls = 0;
    let renameStep = 0;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV3,
          deps: {
            ...makeDeps(3_000),
            renameFn: (oldPath, newPath) => {
              renameStep += 1;
              if (renameStep === 3) {
                const err = new Error('EACCES: permission denied, rename staging->active') as NodeJS.ErrnoException;
                err.code = 'EACCES';
                throw err;
              }
              renameSync(oldPath, newPath);
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'RELEASE_SWAP_FAILED' &&
        e.message.includes('EACCES') &&
        e.message.includes('active 원상 복구 완료') &&
        e.message.includes('best-effort 재기동 1회 성공') &&
        e.message.includes('systemctl --user status gon-stock03.service') &&
        e.message.includes('journalctl --user -u gon-stock03.service -n 100 --no-pager'),
    );
    assert.equal(startCalls, 1, 'stop() 후 승격 실패 시 best-effort start()가 정확히 1회 호출되어야 한다');
    assert.equal(svcState, 'active');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);
    assert.equal(readFileSync(join(layout.previousDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV1}`);

    // deploy: 승격 완료 후 last-deploy.json ENOSPC 실패 시 지연 삭제 덕분에 trashRmFn은 0회 호출되고(Opus m1),
    // 기본 rmSync 환경에서도 previous까지 완벽히 원상 복구되며 best-effort start() 실패도 진단됨
    startCalls = 0;
    let trashRmCalledOnEnospc = 0;
    failNextRestartWith = new Error('unit start timeout');
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV3,
          deps: {
            ...makeDeps(4_000),
            trashRmFn: () => {
              trashRmCalledOnEnospc += 1;
            },
            onWarn: () => {},
            writeLastDeployMetadata: () => {
              const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
              err.code = 'ENOSPC';
              throw err;
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'RELEASE_SWAP_FAILED' &&
        e.message.includes('ENOSPC') &&
        e.message.includes('active 원상 복구 완료') &&
        e.message.includes('best-effort 재기동 1회 실패(unit start timeout)'),
    );
    assert.equal(
      trashRmCalledOnEnospc,
      0,
      'writeLastDeployMetadata 실패 시 지연된 trashPrev 물리 삭제는 호출되면 안 된다(Opus m1)',
    );
    assert.equal(startCalls, 1);
    assert.equal(svcState, 'inactive');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);
    assert.equal(
      readFileSync(join(layout.previousDir, 'dist', 'index.html'), 'utf8'),
      `rel:${shaV1}`,
      'writeLastDeployMetadata 실패 시 trashPrev 물리 삭제가 지연되어 previous가 100% 원상 복구되어야 한다',
    );
    assert.equal(
      readdirSync(layout.srvRoot).some((name) => name.startsWith('.staging-')),
      false,
      '보상 복구 후 스테이징 임시 디렉터리가 finally에서 정리되어야 한다',
    );

    // 다음 온라인 테스트를 위해 서비스 재활성화
    svcState = 'active';

    // (21-b) [#388-spot m1] rollback: stop() 직후 last-deploy.json 기록 ENOSPC 실패 시 active/previous 재스왑 원상 복구 + best-effort 재기동 1회 검증
    startCalls = 0;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'rollback',
          deps: {
            ...makeDeps(5_000),
            writeLastDeployMetadata: () => {
              const err = new Error('ENOSPC: disk full on rollback meta') as NodeJS.ErrnoException;
              err.code = 'ENOSPC';
              throw err;
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'RELEASE_SWAP_FAILED' &&
        e.message.includes('ENOSPC') &&
        e.message.includes('active/previous 원상 복구 완료') &&
        e.message.includes('best-effort 재기동 1회 성공') &&
        e.message.includes('systemctl --user status gon-stock03.service') &&
        e.message.includes('journalctl --user -u gon-stock03.service -n 100 --no-pager'),
    );
    assert.equal(startCalls, 1);
    assert.equal(svcState, 'active');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);
    assert.equal(readFileSync(join(layout.previousDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV1}`);

    // (21-c) [#392 n1-code & #388-spot n3 & #392 n3 & #392 n5]
    // 1) deploy 헬스체크 실패 + 정지 미확인 Fail-Closed 시 trashCleanupWarning 보존 및 systemctl status / journalctl 복구 안내 확인
    const baseFailDeps = makeDeps(6_000);
    let stopCalledInDeployFail = false;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV3,
          deps: {
            ...baseFailDeps,
            trashRmFn: () => {
              throw new Error('EACCES: cannot remove old trash');
            },
            onWarn: () => {},
            systemctl: {
              ...baseFailDeps.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
              },
              stop: async () => {
                if (!healthOk) {
                  stopCalledInDeployFail = true;
                  // 정지 미확인 상태 시뮬레이션 (여전히 active)
                  svcState = 'active';
                  return;
                }
                svcState = 'inactive';
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED' &&
        e.message.includes('systemctl --user status gon-stock03.service') &&
        e.message.includes('journalctl --user -u gon-stock03.service -n 100 --no-pager') &&
        e.message.includes('rollback --offline-service') &&
        e.warnings?.length === 1 &&
        e.warnings[0]!.includes('EACCES: cannot remove old trash'),
    );
    assert.equal(stopCalledInDeployFail, true);
    // 방금 실패로 남았던 .trash-prev-* 정리 및 상태 정상화 후 자동 롤백 경로에서의 trashCleanupWarning 보존 확인
    for (const entry of readdirSync(layout.srvRoot)) {
      if (entry.startsWith('.trash-prev-')) {
        rmSync(join(layout.srvRoot, entry), { recursive: true, force: true });
      }
    }
    healthOk = true;
    svcState = 'active';

    // 2) deploy 자동 롤백(HEALTHCHECK_FAILED_AUTO_ROLLED_BACK) 경로에서도 trashCleanupWarning과 lastDeploy.warnings가 보존되는지 확인
    const autoRbDeps = makeDeps(7_000);
    let deployStartAttempt = 0;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV4,
          deps: {
            ...autoRbDeps,
            trashRmFn: () => {
              throw new Error('EPERM: trash cleanup warning on auto-rollback');
            },
            onWarn: () => {},
            systemctl: {
              ...autoRbDeps.systemctl,
              start: async () => {
                deployStartAttempt += 1;
                svcState = 'active';
                healthOk = deployStartAttempt >= 2; // 첫 기동 실패 -> 자동 롤백 기동 성공
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED_AUTO_ROLLED_BACK' &&
        e.warnings?.length === 1 &&
        e.warnings[0]!.includes('EPERM: trash cleanup warning on auto-rollback') &&
        e.message.includes('EPERM: trash cleanup warning on auto-rollback'),
    );
    const statusAfterAutoRb = await runProdCtl({
      subcommand: 'status',
      deps: makeDeps(7_500),
    });
    const lastDeployAfterAutoRb = statusAfterAutoRb.lastDeploy as { warnings?: string[] } | null;
    assert.equal(lastDeployAfterAutoRb?.warnings?.length, 1);
    assert.match(lastDeployAfterAutoRb?.warnings?.[0] ?? '', /EPERM: trash cleanup warning on auto-rollback/);

    // 3) 수동 rollback 헬스체크 실패([#388-spot n3]) 시 systemctl status / journalctl 복구 안내 확인
    const manualRbDeps = makeDeps(8_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'rollback',
          deps: {
            ...manualRbDeps,
            systemctl: {
              ...manualRbDeps.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED' &&
        e.message.includes('systemctl --user status gon-stock03.service') &&
        e.message.includes('journalctl --user -u gon-stock03.service -n 100 --no-pager') &&
        e.message.includes('restore --snapshot'),
    );

    // 4) [#392 n5] 운영 문서에 AUTO_ROLLBACK_HEALTHCHECK_FAILED 후 수동 rollback 재실행 주의 문구가 명시되어 있는지 검증
    const opsDoc = readFileSync(resolve('docs/operations/systemd-supervision.md'), 'utf8');
    assert.match(opsDoc, /AUTO_ROLLBACK_HEALTHCHECK_FAILED.*이미.*교체/s);
    assert.match(opsDoc, /실패했던 신규 릴리스로 다시 되돌아/);

    // (21-d) [#388-spot n1] inspectOfflineWorkspaceDbUnsettled 비문자열·손상 status 레코드 Fail-Closed 대칭화 검증
    const dbCheckDir = join(root, 'corrupt-status-db');
    mkdirSync(dbCheckDir, { recursive: true, mode: 0o700 });
    const wsCorruptPath = join(dbCheckDir, WORKSPACE_DB_FILENAME);
    const corruptDb = new DatabaseSync(wsCorruptPath);
    corruptDb.exec(`
      CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body BLOB);
      CREATE TABLE foreign_orders (id TEXT PRIMARY KEY, status BLOB);
    `);
    const insOrder = corruptDb.prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)');
    insOrder.run('ok-filled', JSON.stringify({ status: 'filled' }));
    insOrder.run('ok-cancelled', JSON.stringify({ status: 'cancelled' }));
    insOrder.run('bad-null-status', JSON.stringify({ status: null }));
    insOrder.run('bad-num-status', JSON.stringify({ status: 200 }));
    insOrder.run('bad-obj-status', JSON.stringify({ status: { state: 'filled' } }));
    insOrder.run('bad-missing-status', JSON.stringify({ qty: 1 }));
    insOrder.run('bad-empty-status', JSON.stringify({ status: '   ' }));
    insOrder.run('bad-primitive-json', '12345');
    insOrder.run('bad-array-json', '[]');
    insOrder.run('bad-sql-null-body', null);
    insOrder.run('bad-sql-int-body', 999);

    const insForeign = corruptDb.prepare('INSERT INTO foreign_orders (id, status) VALUES (?, ?)');
    insForeign.run('f-ok-1', 'acknowledged');
    insForeign.run('f-ok-2', 'expired_zero_fill');
    insForeign.run('f-bad-null', null);
    insForeign.run('f-bad-int', 1);
    corruptDb.close();

    const inspected = inspectOfflineWorkspaceDbUnsettled(dbCheckDir);
    assert.equal(
      inspected.unsettledOrderCount,
      9,
      '정상 종결 문자열(filled/cancelled) 2건을 제외한 비문자열·누락·비객체·비텍스트 9건 모두 미결(Fail-Closed)로 집계되어야 한다',
    );
    assert.equal(
      inspected.unacknowledgedForeignCount,
      2,
      'NULL 및 정수형 foreign_orders.status 2건 모두 미확인 외부 주문으로 집계되어야 한다',
    );

    // 실제 runProdCtl --offline-service 배포 게이트에서도 status: null 손상 레코드를 LIVE_UNSETTLED_ORDERS로 즉시 차단하는지 확인
    const liveWsDb = new DatabaseSync(join(layout.dataDir, WORKSPACE_DB_FILENAME));
    liveWsDb
      .prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)')
      .run(
        'corrupt-live-null-status',
        JSON.stringify({ requestId: 'corrupt-live-null-status', status: null }),
      );
    liveWsDb.close();

    svcState = 'inactive';
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          offlineService: true,
          sourceRepoDir: fakeRepo,
          targetRef: shaV1,
          deps: makeDeps(9_000),
        }),
      (e: unknown) => e instanceof ProdCtlError && e.code === 'LIVE_UNSETTLED_ORDERS',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('22. [#417-A 항목 2] 기본 rmSync 하 writeLastDeployMetadata ENOSPC 시 previous 롤백 능력 보존(Opus m1) 및 AUTO_ROLLBACK 스왑·메타·스키마 예외 안전 진단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-step1-417a-prodctl-'));
  try {
    const fakeHome = join(root, 'home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const fakeRepo = join(root, 'repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });
    const layout = resolveProdLayoutPaths({ homeDir: fakeHome, kisLockPath: kisLock });
    const postCloseMs = Date.parse('2026-12-09T20:00:00+09:00');
    const mainPid = 98100;
    let svcState = 'inactive';
    let healthOk = true;
    let startCalls = 0;

    await runProdCtl({
      subcommand: 'init',
      emptyInit: true,
      deps: { now: () => postCloseMs, homeDir: fakeHome, kisLockPath: kisLock },
    });

    const makeDeps = (offsetMs: number) => ({
      now: () => postCloseMs + offsetMs,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      healthcheckRetries: 0,
      healthcheckRetryDelayMs: 0,
      systemctl: {
        isActive: async () => svcState,
        getMainPid: async () => (svcState === 'active' ? mainPid : null),
        stop: async () => {
          svcState = 'inactive';
        },
        start: async () => {
          startCalls += 1;
          svcState = 'active';
        },
      },
      inspectLoopbackListeners: async (ports: readonly number[]) =>
        svcState === 'active'
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port, pids: [mainPid] }))
          : [],
      fetchJson: async (url: string) => {
        if (svcState !== 'active' || !healthOk) return { status: 503, body: null };
        if (url.endsWith('/api/research/overview')) return { status: 200, body: { ok: true } };
        if (url.endsWith('/api/kis/ledger')) return { status: 200, body: { orders: [] } };
        return {
          status: 200,
          body: {
            autopilot: { armed: false, phase: 'disarmed' },
            foreignOrders: [],
            foreignOrderBuyBlocked: false,
          },
        };
      },
      resolveAndVerifyGitTarget: async ({ requestedRef }: { requestedRef?: string }) => {
        const sha = requestedRef ?? '1111111111111111111111111111111111111111';
        return { targetSha: sha, shortSha: sha.slice(0, 12) };
      },
      buildReleaseInStaging: async ({
        targetSha,
        stagingDir,
      }: {
        targetSha: string;
        stagingDir: string;
      }) => {
        mkdirSync(join(stagingDir, 'dist'), { recursive: true, mode: 0o700 });
        mkdirSync(join(stagingDir, 'node_modules'), { recursive: true, mode: 0o700 });
        writeFileSync(join(stagingDir, 'dist', 'index.html'), `rel:${targetSha}`, { mode: 0o600 });
      },
    });

    const shaV1 = '1111111111111111111111111111111111111111';
    const shaV2 = '2222222222222222222222222222222222222222';
    const shaV3 = '3333333333333333333333333333333333333333';
    const shaV4 = '4444444444444444444444444444444444444444';

    // 1) 정상 배포 순서 검증: writeLastDeployMetadata가 trashRmFn보다 반드시 먼저 호출되어야 함
    await runProdCtl({
      subcommand: 'deploy',
      offlineService: true,
      sourceRepoDir: fakeRepo,
      targetRef: shaV1,
      deps: makeDeps(1_000),
    });
    const orderEvents: string[] = [];
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV2,
      deps: {
        ...makeDeps(2_000),
        writeLastDeployMetadata: (filePath, payload) => {
          orderEvents.push('writeMeta');
          writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
          chmodSync(filePath, 0o600);
        },
        trashRmFn: (targetPath, opts) => {
          orderEvents.push('trashRm');
          rmSync(targetPath, opts);
        },
      },
    });
    // v1 -> v2 배포 시에는 hadPrev=false이므로 trashRm은 아직 없음; v3 배포로 순서 확인 후 v2/v1 상태로 되돌림
    orderEvents.length = 0;
    await runProdCtl({
      subcommand: 'deploy',
      sourceRepoDir: fakeRepo,
      targetRef: shaV3,
      deps: {
        ...makeDeps(2_500),
        writeLastDeployMetadata: (filePath, payload) => {
          orderEvents.push('writeMeta');
          writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
          chmodSync(filePath, 0o600);
        },
        trashRmFn: (targetPath, opts) => {
          orderEvents.push('trashRm');
          rmSync(targetPath, opts);
        },
      },
    });
    assert.deepEqual(
      orderEvents,
      ['writeMeta', 'trashRm'],
      'trashPrev 물리 삭제는 반드시 writeLastDeployMetadata 성공 이후에 실행되어야 한다(Opus m1)',
    );

    // 현재 active=v3, previous=v2. 기본 rmSync(trashRmFn 미주입!) 상태에서 v4 배포 중 writeLastDeployMetadata ENOSPC 실패 시:
    // active=v3, previous=v2가 모두 온전히 보존되고 즉시 수동 rollback(v3 -> v2)까지 정상 동작해야 한다!
    startCalls = 0;
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV4,
          deps: {
            ...makeDeps(3_000),
            writeLastDeployMetadata: () => {
              const err = new Error('ENOSPC: disk full writing last-deploy.json') as NodeJS.ErrnoException;
              err.code = 'ENOSPC';
              throw err;
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'RELEASE_SWAP_FAILED' &&
        e.message.includes('ENOSPC') &&
        e.message.includes('active 원상 복구 완료') &&
        e.message.includes('best-effort 재기동 1회 성공'),
    );
    assert.equal(startCalls, 1);
    assert.equal(svcState, 'active');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV3}`);
    assert.equal(
      existsSync(layout.previousDir),
      true,
      '기본 rmSync 하에서도 writeLastDeployMetadata ENOSPC 실패 시 previous 디렉터리가 삭제되지 않고 보존되어야 한다',
    );
    assert.equal(readFileSync(join(layout.previousDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);
    assert.equal(
      readdirSync(layout.srvRoot).some((n) => n.startsWith('.trash-prev-') || n.startsWith('.staging-')),
      false,
      '보상 복구 완료 후 .trash-prev-* 및 .staging-* 잔여 임시 디렉터리가 0건이어야 한다',
    );

    // 보존된 previous(v2)로 즉시 1명령 코드 롤백이 성공하는지 검증!
    const rbRes = await runProdCtl({
      subcommand: 'rollback',
      deps: makeDeps(3_500),
    });
    assert.equal(rbRes.healthOk, true);
    assert.equal(rbRes.activeSha, shaV2);
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);

    // 2) AUTO_ROLLBACK 구간 스왑 예외 감싸기 검증:
    // 신규 릴리스(v4) 승격 성공 -> 기동 후 헬스체크 실패 -> 서비스 정지 -> AUTO_ROLLBACK의 swapActiveAndPreviousDirectories에서 EACCES 발생
    let renameCallCount = 0;
    startCalls = 0;
    const autoSwapFailBase = makeDeps(4_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV4,
          deps: {
            ...autoSwapFailBase,
            trashRmFn: () => {
              throw new Error('EBUSY: deferred trash busy');
            },
            onWarn: () => {},
            renameFn: (oldPath, newPath) => {
              renameCallCount += 1;
              // promoteStagingToActiveDirectory는 3회 rename(prev->trash, active->prev, staging->active),
              // 이후 AUTO_ROLLBACK의 swapActiveAndPreviousDirectories 두 번째 rename(step 5)에서 EACCES 주입
              if (renameCallCount === 5) {
                const err = new Error('EACCES: auto-rollback swap blocked') as NodeJS.ErrnoException;
                err.code = 'EACCES';
                throw err;
              }
              renameSync(oldPath, newPath);
            },
            systemctl: {
              ...autoSwapFailBase.systemctl,
              start: async () => {
                startCalls += 1;
                svcState = 'active';
                healthOk = false;
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'RELEASE_SWAP_FAILED' &&
        e.cause instanceof Error &&
        e.message.includes('자동 코드 롤백 디렉터리 교체(active<->previous)를 시도했으나 스왑 중 추가 예외가 발생') &&
        e.message.includes('EACCES: auto-rollback swap blocked') &&
        e.message.includes(`현재 active=${shaV4}`) &&
        e.message.includes(`previous=${shaV2}`) &&
        e.message.includes('systemctl --user status gon-stock03.service') &&
        e.warnings?.length === 1 &&
        e.warnings[0]!.includes('EBUSY: deferred trash busy'),
    );
    assert.equal(startCalls, 1, 'AUTO_ROLLBACK 스왑 실패 시 깨진 신규 릴리스를 재기동하면 안 된다');
    assert.equal(svcState, 'inactive', 'AUTO_ROLLBACK 스왑 실패 시 서비스는 정지 상태로 안전 유지되어야 한다');

    // 잔여 trash 정리 및 정상 상태 복구(offline rollback으로 v2 복귀 후 online 전환)
    for (const entry of readdirSync(layout.srvRoot)) {
      if (entry.startsWith('.trash-prev-')) {
        rmSync(join(layout.srvRoot, entry), { recursive: true, force: true });
      }
    }
    healthOk = true;
    await runProdCtl({
      subcommand: 'rollback',
      offlineService: true,
      deps: makeDeps(4_500),
    });
    assert.equal(svcState, 'active');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);

    // 3) AUTO_ROLLBACK 구간 스왑 성공 후 last-deploy.json 기록만 ENOSPC 실패 시:
    // 예외를 경고로 격리하고 복구된 직전 릴리스(v2)를 정상 재기동한 뒤 HEALTHCHECK_FAILED_AUTO_ROLLED_BACK + 메타 경고 반환
    let metaWriteCalls = 0;
    let autoRbMetaStartCalls = 0;
    const autoMetaFailBase = makeDeps(5_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV4,
          deps: {
            ...autoMetaFailBase,
            onWarn: () => {},
            writeLastDeployMetadata: (filePath, payload) => {
              metaWriteCalls += 1;
              if (metaWriteCalls >= 2) {
                const err = new Error('ENOSPC: auto-rollback metadata full') as NodeJS.ErrnoException;
                err.code = 'ENOSPC';
                throw err;
              }
              writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
              chmodSync(filePath, 0o600);
            },
            systemctl: {
              ...autoMetaFailBase.systemctl,
              start: async () => {
                autoRbMetaStartCalls += 1;
                svcState = 'active';
                healthOk = autoRbMetaStartCalls >= 2;
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED_AUTO_ROLLED_BACK' &&
        e.warnings?.length === 1 &&
        e.warnings[0]!.includes('ENOSPC: auto-rollback metadata full') &&
        e.warnings[0]!.includes('last-deploy.json 불일치') &&
        e.warnings[0]!.includes('수동 rollback 금지') &&
        e.warnings[0]!.includes('npm run prod:ctl -- status') &&
        e.message.includes('ENOSPC: auto-rollback metadata full') &&
        e.message.includes('수동 rollback 금지'),
    );
    assert.equal(autoRbMetaStartCalls, 2, '롤백 메타 기록 실패 시에도 스왑된 정상 직전 릴리스는 재기동되어야 한다');
    assert.equal(svcState, 'active');
    assert.equal(readFileSync(join(layout.activeDir, 'dist', 'index.html'), 'utf8'), `rel:${shaV2}`);

    // 3-b) [R1-m2] deploy 메타 기록(ENOSPC) 실패 후 보상 복구 중 trashPrev -> previous rename마저 실패할 때:
    // 실제 .trash-prev-* 보존 경로가 오류 메시지 및 warnings에 수동 복구 단서로 포함되어야 한다.
    const prevRestoreWarnings: string[] = [];
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV4,
          deps: {
            ...makeDeps(5_500),
            onWarn: (w) => prevRestoreWarnings.push(w),
            renameFn: (oldPath, newPath) => {
              if (oldPath.includes('.trash-prev-') && newPath === layout.previousDir) {
                const err = new Error('EACCES: cannot restore trashPrev to previous') as NodeJS.ErrnoException;
                err.code = 'EACCES';
                throw err;
              }
              renameSync(oldPath, newPath);
            },
            writeLastDeployMetadata: () => {
              const err = new Error('ENOSPC: metadata write failed before trashPrev restore') as NodeJS.ErrnoException;
              err.code = 'ENOSPC';
              throw err;
            },
          },
        }),
      (e: unknown) => {
        if (!(e instanceof ProdCtlError) || e.code !== 'RELEASE_SWAP_FAILED') return false;
        const residualTrashName = readdirSync(layout.srvRoot).find((n) => n.startsWith('.trash-prev-'));
        if (!residualTrashName) return false;
        const expectedTrashPath = join(layout.srvRoot, residualTrashName);
        return (
          e.message.includes(expectedTrashPath) &&
          e.warnings?.some((w) => w.includes(expectedTrashPath) && w.includes('EACCES: cannot restore trashPrev to previous')) === true
        );
      },
    );
    assert.equal(prevRestoreWarnings.length, 1);
    const leftTrash = readdirSync(layout.srvRoot).find((n) => n.startsWith('.trash-prev-'));
    assert.ok(leftTrash, '복구 rename 실패 시 기존 previous 사본(.trash-prev-*)이 유실 없이 디스크에 남아 있어야 한다');
    renameSync(join(layout.srvRoot, leftTrash!), layout.previousDir);
    assert.equal(svcState, 'active');

    // 4) AUTO_ROLLBACK 진입 직전 DB 스키마 호환성 판독(readSchemaSignature) 예외 발생 시 Fail-Closed 정지 유지 검증
    let schemaReadCalls = 0;
    const schemaErrBase = makeDeps(6_000);
    await assert.rejects(
      () =>
        runProdCtl({
          subcommand: 'deploy',
          sourceRepoDir: fakeRepo,
          targetRef: shaV4,
          deps: {
            ...schemaErrBase,
            readSchemaSignature: (dataDir) => {
              schemaReadCalls += 1;
              if (schemaReadCalls >= 3) {
                throw new Error('SQLITE_IOERR: disk I/O error reading post-fail schema');
              }
              return readSqliteSchemaSignature(dataDir);
            },
            systemctl: {
              ...schemaErrBase.systemctl,
              start: async () => {
                svcState = 'active';
                healthOk = false;
              },
            },
          },
        }),
      (e: unknown) =>
        e instanceof ProdCtlError &&
        e.code === 'HEALTHCHECK_FAILED' &&
        e.cause instanceof Error &&
        e.message.includes('자동 롤백 전 DB 스키마 호환성 판독 중 추가 예외가 발생해 자동 코드 롤백을 중단') &&
        e.message.includes('SQLITE_IOERR') &&
        e.message.includes('restore --snapshot'),
    );
    assert.equal(svcState, 'inactive', '스키마 판독 예외 시 무분별한 자동 롤백 없이 정지 상태를 유지해야 한다');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
