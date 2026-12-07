import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  DEV_PORT_CONFLICT_MESSAGE,
  prepareIsolatedDevEnvironment,
} from '../scripts/dev.ts';
import {
  defaultAcquireExclusiveFlocks,
  evaluateKrxDeployTimeGuard,
  ProdCtlError,
  readSqliteSchemaSignature,
  resolveProdLayoutPaths,
  runProdCtl,
} from '../scripts/prod-ctl.ts';
import {
  bootstrapProductionEnvironment,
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
import {
  bindDualLoopbackRuntime,
  resolveRuntimeListenerConfig,
  RuntimeListenerBindError,
} from '../server/runtime-listeners.ts';
import { Store } from '../server/store.ts';
import { resolveViteApiProxyTarget } from '../vite.config.ts';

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
        const hash = readFileSync(full).toString('hex').slice(0, 64);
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
      await assert.rejects(
        () => assertDevPortsAvailable([busyPort, companionPort], '127.0.0.1'),
        (err: unknown) => err instanceof Error && err.message === DEV_PORT_CONFLICT_MESSAGE,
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

    // (5-c) init --import-from + --dry-run 무변이 검증
    const fakeHome = join(root, 'prod-home');
    const kisLock = join(root, 'locks', 'kis.lock');
    const legacySrcDir = join(root, 'legacy-local');
    createSampleWorkspaceAndResearchDbs(legacySrcDir, join(root, 'legacy-leases'));
    // 원본 폴더에 account-leases.sqlite 및 가짜 -wal 파일이 있어도 이관 시 제외되는지 확인
    writeFileSync(join(legacySrcDir, 'account-leases.sqlite'), 'must-not-copy', { mode: 0o600 });

    const beforeInitDryRun = snapshotDirectoryTreeState(fakeHome);
    const initDry = await runProdCtl({
      subcommand: 'init',
      dryRun: true,
      homeDir: fakeHome,
      kisLockPath: kisLock,
      importFromDir: legacySrcDir,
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
      homeDir: fakeHome,
      kisLockPath: kisLock,
      importFromDir: legacySrcDir,
      deps: { now: () => postCloseMs },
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
    let mockArmed = true;
    let mockLedgerOrders: Array<{ status: string }> = [];
    let mockHealthHealthy = true;
    let mutateSchemaOnNextStart = false;

    const fakeRepo = join(root, 'fake-repo');
    mkdirSync(fakeRepo, { recursive: true, mode: 0o700 });

    const makeDeps = (nowMs = postCloseMs) => ({
      now: () => nowMs,
      healthcheckRetries: 1,
      healthcheckRetryDelayMs: 5,
      systemctl: {
        isActive: async () => mockServiceActive,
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
          ? ports.map((port) => ({ localAddress: '127.0.0.1', port }))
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
            autopilot: { armed: mockArmed, phase: mockArmed ? 'trading' : 'idle' },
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
          homeDir: fakeHome,
          kisLockPath: kisLock,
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
          homeDir: fakeHome,
          kisLockPath: kisLock,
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
      homeDir: fakeHome,
      kisLockPath: kisLock,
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
      homeDir: fakeHome,
      kisLockPath: kisLock,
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
          homeDir: fakeHome,
          kisLockPath: kisLock,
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
      homeDir: fakeHome,
      kisLockPath: kisLock,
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
      homeDir: fakeHome,
      kisLockPath: kisLock,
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
          homeDir: fakeHome,
          kisLockPath: kisLock,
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
                body: { autopilot: { armed: false, phase: 'idle' }, foreignOrders: [] },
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
          homeDir: fakeHome,
          kisLockPath: kisLock,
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
      homeDir: fakeHome,
      kisLockPath: kisLock,
      snapshotName: initSnapshotName,
      confirmRestore: true,
      deps: makeDeps(),
    });
    assert.equal(restoreDry.dryRun, true);
    assert.equal(snapshotDirectoryTreeState(fakeHome), beforeRestoreDry);

    const restoreReal = await runProdCtl({
      subcommand: 'restore',
      homeDir: fakeHome,
      kisLockPath: kisLock,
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
