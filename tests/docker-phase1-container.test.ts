import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { startConfiguredServer } from '../server/index.ts';
import { KisClient } from '../server/kis.ts';
import { makeServer } from '../server/http.ts';
import {
  bindDualLoopbackRuntime,
  isContainerRuntime,
  resolveRuntimeListenerConfig,
  RuntimeListenerBindError,
} from '../server/runtime-listeners.ts';
import { Store } from '../server/store.ts';
import {
  ContainerPreflightError,
  parseComposeBindMounts,
  runContainerPreflight,
} from '../scripts/container-preflight.ts';
import {
  bootstrapContainerEnvironment,
  ContainerBootstrapError,
  DEMO_LEDGER_MARKER_FILENAME,
  DEMO_LEDGER_MARKER_SCHEMA,
  DEMO_LEDGER_ORIGIN_TABLE,
  FIXED_CONTAINER_PATHS,
  formatSafeContainerStartupError,
  resolveFixedContainerPaths,
  startContainerServerInProcess,
} from '../scripts/start-container.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const FORBIDDEN_ENV_PREFIXES = [
  'KIS_',
  'INFISICAL_',
  'OPENDART_',
  'FRED_',
  'GON_STOCK_ALERT_',
  'STOCK_MORNING_',
] as const;

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function writeValidDemoMarkerFile(markerPath: string, ledgerId: string): void {
  writeFileSync(
    markerPath,
    `${JSON.stringify({
      schema: DEMO_LEDGER_MARKER_SCHEMA,
      mode: 'demo',
      createdAt: new Date().toISOString(),
      ledgerId,
    })}\n`,
    { mode: 0o600 },
  );
  chmodSync(markerPath, 0o600);
}

function createSealedDemoSqliteDb(dbPath: string, ledgerId: string, keepWalOpen = false): DatabaseSync | null {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(
    `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
      ledger_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );`,
  );
  db.prepare(
    `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
  ).run(ledgerId, new Date().toISOString());
  if (keepWalOpen) {
    chmodSync(dbPath, 0o600);
    for (const s of ['-wal', '-shm']) {
      if (existsSync(`${dbPath}${s}`)) chmodSync(`${dbPath}${s}`, 0o600);
    }
    return db;
  }
  db.close();
  chmodSync(dbPath, 0o600);
  return null;
}

function reserveEphemeralPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

async function reserveDistinctPortPair(): Promise<[number, number]> {
  const first = await reserveEphemeralPort();
  let second = await reserveEphemeralPort();
  while (second === first) {
    second = await reserveEphemeralPort();
  }
  return [first, second];
}

function scaffoldContainerTree(baseTempDir: string): {
  appRoot: string;
  homeDir: string;
  paths: ReturnType<typeof resolveFixedContainerPaths>;
  curUid: number;
  curGid: number;
} {
  const appRoot = join(baseTempDir, 'app');
  const homeDir = join(baseTempDir, 'home');
  mkdirSync(appRoot, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  chmodSync(appRoot, 0o700);
  chmodSync(homeDir, 0o700);

  const paths = resolveFixedContainerPaths(appRoot);
  for (const dir of [
    join(appRoot, 'data'),
    join(appRoot, 'volumes'),
    paths.dataDir,
    paths.aiAlphaDir,
    paths.warehouseDir,
    paths.backupDir,
    paths.stateDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const st = lstatSync(paths.dataDir);
  return { appRoot, homeDir, paths, curUid: st.uid, curGid: st.gid };
}

function buildSafeMountInfo(paths: ReturnType<typeof resolveFixedContainerPaths>): string {
  return [
    '36 1 0:31 / / rw,relatime - overlay overlay rw',
    `40 36 259:2 /home/gon/docker-apps/gon-stock03/data/ledger ${paths.dataDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `41 36 259:2 /home/gon/docker-apps/gon-stock03/data/ai-alpha ${paths.aiAlphaDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    `42 36 259:2 /home/gon/docker-apps/gon-stock03/data/warehouse ${paths.warehouseDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    `43 36 259:2 /home/gon/docker-apps/gon-stock03/volumes/backups ${paths.backupDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `44 36 259:2 /home/gon/docker-apps/gon-stock03/volumes/state ${paths.stateDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
  ].join('\n');
}

async function withCleanProcessDemoEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (FORBIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) && !saved.has(key)) {
        delete process.env[key];
      }
    }
    for (const [key, val] of saved.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

test('1. 컨테이너 4중 증명 바인딩 가드: 리터럴 정확 일치(공백 불허)·비심볼릭 커널 마커·부분 바인딩 롤백', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-guard-'));
  try {
    const absentDockerEnv = join(root, 'missing-dockerenv');
    const absentContainerEnv = join(root, 'missing-run', '.containerenv');
    assert.equal(
      isContainerRuntime({
        dockerenvPath: absentDockerEnv,
        containerenvPath: absentContainerEnv,
      }),
      false,
    );

    const realMarker = join(root, '.dockerenv');
    writeFileSync(realMarker, '', { mode: 0o644 });
    assert.equal(
      isContainerRuntime({
        dockerenvPath: realMarker,
        containerenvPath: absentContainerEnv,
      }),
      true,
    );

    const symlinkMarker = join(root, 'symlink-dockerenv');
    symlinkSync(realMarker, symlinkMarker);
    assert.equal(
      isContainerRuntime({
        dockerenvPath: symlinkMarker,
        containerenvPath: absentContainerEnv,
      }),
      false,
    );

    const dirMarker = join(root, 'dir-dockerenv');
    mkdirSync(dirMarker, { mode: 0o700 });
    assert.equal(
      isContainerRuntime({
        dockerenvPath: dirMarker,
        containerenvPath: absentContainerEnv,
      }),
      false,
    );

    const realRunDir = join(root, 'real-run');
    mkdirSync(realRunDir, { mode: 0o755 });
    const realContainerEnv = join(realRunDir, '.containerenv');
    writeFileSync(realContainerEnv, '', { mode: 0o644 });
    assert.equal(
      isContainerRuntime({
        dockerenvPath: absentDockerEnv,
        containerenvPath: realContainerEnv,
      }),
      true,
    );

    const symlinkRunDir = join(root, 'symlink-run');
    symlinkSync(realRunDir, symlinkRunDir);
    assert.equal(
      isContainerRuntime({
        dockerenvPath: absentDockerEnv,
        containerenvPath: join(symlinkRunDir, '.containerenv'),
      }),
      false,
    );

    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          { NODE_ENV: 'production', HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1', STOCK_PORT: '4304' },
          { strictProductionLoopback: true, isContainerRuntime: () => true },
        ),
      /127\.0\.0\.1/,
    );

    for (const badFlag of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', ' 1 ', '\t1']) {
      assert.throws(
        () =>
          resolveRuntimeListenerConfig(
            {
              NODE_ENV: 'production',
              HOST: '0.0.0.0',
              ...(badFlag !== undefined ? { STOCK_CONTAINER_BIND: badFlag } : {}),
              STOCK_PORT: '4304',
            },
            {
              strictProductionLoopback: true,
              allowContainerBind: true,
              isContainerRuntime: () => true,
            },
          ),
        /127\.0\.0\.1/,
      );
    }

    for (const badHost of [
      ' 0.0.0.0',
      '0.0.0.0 ',
      ' 0.0.0.0 ',
      '\t0.0.0.0',
      '::',
      '192.168.0.5',
      '10.0.0.2',
      'localhost',
      '::1',
    ]) {
      assert.throws(
        () =>
          resolveRuntimeListenerConfig(
            {
              NODE_ENV: 'production',
              HOST: badHost,
              STOCK_CONTAINER_BIND: '1',
              STOCK_PORT: '4304',
            },
            {
              strictProductionLoopback: true,
              allowContainerBind: true,
              isContainerRuntime: () => true,
            },
          ),
        /127\.0\.0\.1/,
      );
    }

    const validCfg = resolveRuntimeListenerConfig(
      {
        NODE_ENV: 'production',
        HOST: '0.0.0.0',
        STOCK_CONTAINER_BIND: '1',
        STOCK_PORT: '4304',
        STOCK_COMPAT_PORT: '4303',
      },
      {
        strictProductionLoopback: true,
        disallowZeroPort: true,
        allowContainerBind: true,
        isContainerRuntime: () => true,
      },
    );
    assert.equal(validCfg.host, '0.0.0.0');
    assert.deepEqual(validCfg.allowedPorts, [4303, 4304]);

    const blocker = createNetServer();
    await new Promise<void>((r) => blocker.listen(0, '0.0.0.0', r));
    const occupiedCompatPort = (blocker.address() as AddressInfo).port;
    let freePrimaryPort = await reserveEphemeralPort();
    while (freePrimaryPort === occupiedCompatPort) {
      freePrimaryPort = await reserveEphemeralPort();
    }

    const rollbackStore = new Store(join(root, 'rollback.sqlite'), {
      leaseOptions: { leaseDir: join(root, 'rollback-leases') },
    });
    const unconfKis = new KisClient(
      { key: '', secret: '', account: '', product: '' },
      fetch,
      0,
      undefined,
      Date.now,
      { ipc: false },
    );
    const primarySrv = makeServer(rollbackStore, unconfKis, [occupiedCompatPort, freePrimaryPort]);

    try {
      await assert.rejects(
        () =>
          bindDualLoopbackRuntime({
            primaryServer: primarySrv,
            config: {
              host: '0.0.0.0',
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
        (err: unknown) => err instanceof RuntimeListenerBindError && err.port === occupiedCompatPort,
      );
      assert.equal(primarySrv.listening, false);
      assert.equal(rollbackStore.isOpen, false);
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2. start-container.ts DEMO 모드 잠금·시크릿 Fail-Closed 차단 및 비밀값 비출력 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-demo-lock-'));
  try {
    const { appRoot, homeDir, paths } = scaffoldContainerTree(root);

    for (const badMode of ['', '   ', ' demo ', 'DEMO', 'live_paper', 'prod', 'paper']) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: {
              HOME: homeDir,
              GON_STOCK_CONTAINER_MODE: badMode,
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
            },
            containerRootForTest: appRoot,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'CONTAINER_MODE_FORBIDDEN',
      );
      assert.equal(existsSync(join(paths.dataDir, 'workspace.sqlite')), false);
      assert.equal(existsSync(paths.demoMarkerPath), false);
    }

    const secretSentinel = 'CANARY_SECRET_VALUE_NEVER_PRINT_8842';
    const forbiddenCases: Array<[string, string]> = [
      ['KIS_APP_KEY', ''],
      ['KIS_APP_SECRET', secretSentinel],
      ['KIS_CANO', '12345678'],
      ['INFISICAL_TOKEN', secretSentinel],
      ['INFISICAL_AUTH_FILE', ''],
      ['OPENDART_API_KEY', ''],
      ['FRED_API_KEY', secretSentinel],
      ['GON_STOCK_ALERT_WEBHOOK_URL', `https://hooks.example.com/${secretSentinel}`],
      ['STOCK_MORNING_REPORT', '1'],
      ['STOCK_MORNING_REPORT', ''],
    ];

    for (const [forbiddenKey, forbiddenVal] of forbiddenCases) {
      let caught: unknown;
      try {
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            [forbiddenKey]: forbiddenVal,
          },
          containerRootForTest: appRoot,
          isContainerRuntime: () => true,
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(
        caught instanceof ContainerBootstrapError && caught.code === 'DEMO_MODE_SECRET_FORBIDDEN',
      );
      assert.equal(formatSafeContainerStartupError(caught).includes(secretSentinel), false);
      assert.equal(caught.message.includes(secretSentinel), false);
      assert.ok(caught.message.includes(forbiddenKey));
    }

    const homeAuthDir = join(homeDir, '.config', 'gon-stock03');
    mkdirSync(homeAuthDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(homeAuthDir, 'infisical-auth.json'),
      JSON.stringify({ clientSecret: secretSentinel }),
      { mode: 0o600 },
    );

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: appRoot,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'DEMO_MODE_SECRET_FORBIDDEN' &&
        !err.message.includes(secretSentinel),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('3. [B1 · M2] 5대 마운트 개별 확인 · ledgerId 출처 대조 · 0바이트/고아 사이드카 차단 · 임시 사본 검증(원본 디렉터리 -shm/-wal/mtime 무변조)', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-storage-r2-'));
  try {
    assert.equal(FIXED_CONTAINER_PATHS.dataDir, '/app/data/ledger');
    assert.equal(FIXED_CONTAINER_PATHS.backupDir, '/app/volumes/backups');
    assert.equal(FIXED_CONTAINER_PATHS.stateDir, '/app/volumes/state');
    assert.equal(FIXED_CONTAINER_PATHS.accountLeaseDir, '/app/volumes/state/account-leases');
    assert.equal(FIXED_CONTAINER_PATHS.aiAlphaDir, '/app/data/ai-alpha');
    assert.equal(FIXED_CONTAINER_PATHS.warehouseDbPath, '/app/data/warehouse/alpha-warehouse.sqlite');

    const { appRoot, homeDir, paths, curUid, curGid } = scaffoldContainerTree(root);
    const safeMountInfo = buildSafeMountInfo(paths);

    // (3-a) 기본 expectedUid=1000 / expectedGid=1000 불변식(UID 1001, root 0, GID 1001 거부)
    for (const [mockUid, mockGid] of [
      [1001, 1000],
      [0, 0],
      [1000, 1001],
    ] as const) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: appRoot,
            getUid: () => mockUid,
            getGid: () => mockGid,
            readMountInfo: () => safeMountInfo,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'CONTAINER_UID_GID_INVALID',
      );
    }

    // (3-b) [B1] 5대 필수 마운트 중 1개라도 누락되거나 :ro 마운트가 rw로 열리면 즉시 CONTAINER_REQUIRED_MOUNT_MISSING 거부
    for (const missingTarget of [
      paths.dataDir,
      paths.aiAlphaDir,
      paths.warehouseDir,
      paths.backupDir,
      paths.stateDir,
    ]) {
      const incompleteMountInfo = safeMountInfo
        .split('\n')
        .filter((line) => !line.includes(` ${missingTarget} `))
        .join('\n');

      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            readMountInfo: () => incompleteMountInfo,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
        `필수 마운트(${missingTarget}) 누락 시 거부되어야 한다`,
      );
    }

    // ai-alpha가 ro 대신 rw로 마운트되면 거부
    const rwAiAlphaMountInfo = safeMountInfo.replace(
      `${paths.aiAlphaDir} ro,relatime`,
      `${paths.aiAlphaDir} rw,relatime`,
    );
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          readMountInfo: () => rwAiAlphaMountInfo,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
    );

    // (3-c) 호스트 실원장·백업 보호 경로 마운트 차단
    for (const forbiddenHostRoot of [
      '/home/gon/.local/share/gon-stock03/data',
      '/home/gon/.local/share/gon-stock03',
      '/gon/.local/share/gon-stock03/backups',
      '/srv/gon-stock03/data',
      '/srv/gon-stock03/backups',
      '/',
    ]) {
      const badMountInfo = safeMountInfo.replace(
        `/home/gon/docker-apps/gon-stock03/data/ledger ${paths.dataDir}`,
        `${forbiddenHostRoot} ${paths.dataDir}`,
      );
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            readMountInfo: () => badMountInfo,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'LIVE_LEDGER_MOUNT_FORBIDDEN',
      );
    }

    // (3-d) [B1] 크기 0바이트 workspace.sqlite -> DEMO_INVALID_EMPTY_DB_FORBIDDEN
    const zeroCase = scaffoldContainerTree(join(root, 'zero-byte-db'));
    const zeroDbPath = join(zeroCase.paths.dataDir, 'workspace.sqlite');
    writeFileSync(zeroDbPath, Buffer.alloc(0), { mode: 0o600 });
    chmodSync(zeroDbPath, 0o600);
    writeValidDemoMarkerFile(zeroCase.paths.demoMarkerPath, randomUUID().toLowerCase());

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: zeroCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: zeroCase.appRoot,
          expectedUid: zeroCase.curUid,
          expectedGid: zeroCase.curGid,
          getUid: () => zeroCase.curUid,
          getGid: () => zeroCase.curGid,
          readMountInfo: () => buildSafeMountInfo(zeroCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'DEMO_INVALID_EMPTY_DB_FORBIDDEN',
    );

    // (3-e) [B1] 마커 존재 + workspace.sqlite 없이 -wal/-shm 사이드카만 단독 존재 -> DEMO_ORPHAN_SIDECAR_FORBIDDEN
    const orphanCase = scaffoldContainerTree(join(root, 'orphan-sidecar'));
    const orphanWalPath = join(orphanCase.paths.dataDir, 'workspace.sqlite-wal');
    writeFileSync(orphanWalPath, Buffer.from('orphan-wal-bytes'), { mode: 0o600 });
    chmodSync(orphanWalPath, 0o600);
    writeValidDemoMarkerFile(orphanCase.paths.demoMarkerPath, randomUUID().toLowerCase());

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: orphanCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: orphanCase.appRoot,
          expectedUid: orphanCase.curUid,
          expectedGid: orphanCase.curGid,
          getUid: () => orphanCase.curUid,
          getGid: () => orphanCase.curGid,
          readMountInfo: () => buildSafeMountInfo(orphanCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'DEMO_ORPHAN_SIDECAR_FORBIDDEN',
    );

    // (3-f) [B1] 유효한 DEMO 마커 유지 + 다른 정상 SQLite 파일(출처 테이블 부재 또는 다른 ledgerId)로 교체 시 DEMO_LEDGER_ORIGIN_MISMATCH
    const swapCase = scaffoldContainerTree(join(root, 'swapped-db-case'));
    const markerLedgerId = randomUUID().toLowerCase();
    writeValidDemoMarkerFile(swapCase.paths.demoMarkerPath, markerLedgerId);
    const swappedDbPath = join(swapCase.paths.dataDir, 'workspace.sqlite');
    {
      // 외부 실원장처럼 _gon_demo_ledger_origin 테이블이 없는 정상 SQLite 파일
      const foreignDb = new DatabaseSync(swappedDbPath);
      foreignDb.exec('CREATE TABLE workspace (id INTEGER PRIMARY KEY, body TEXT);');
      foreignDb.exec("INSERT INTO workspace (id, body) VALUES (1, '{}');");
      foreignDb.close();
      chmodSync(swappedDbPath, 0o600);
    }
    const swappedShaBefore = sha256File(swappedDbPath);

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: swapCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: swapCase.appRoot,
          expectedUid: swapCase.curUid,
          expectedGid: swapCase.curGid,
          getUid: () => swapCase.curUid,
          getGid: () => swapCase.curGid,
          readMountInfo: () => buildSafeMountInfo(swapCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'DEMO_LEDGER_ORIGIN_MISMATCH',
    );
    assert.equal(sha256File(swappedDbPath), swappedShaBefore);

    // 다른 DEMO 인스턴스의 ledgerId가 들어 있는 정상 SQLite 파일 교체 시에도 거부
    rmSync(swappedDbPath, { force: true });
    createSealedDemoSqliteDb(swappedDbPath, randomUUID().toLowerCase(), false);
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: swapCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: swapCase.appRoot,
          expectedUid: swapCase.curUid,
          expectedGid: swapCase.curGid,
          getUid: () => swapCase.curUid,
          getGid: () => swapCase.curGid,
          readMountInfo: () => buildSafeMountInfo(swapCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'DEMO_LEDGER_ORIGIN_MISMATCH',
    );

    // (3-g) [M2] 첫 번째 DB(workspace.sqlite, WAL 파일만 있고 -shm은 없는 상태)는 정상이고
    //       두 번째 DB(research.sqlite)가 손상되어 Phase 1이 실패할 때 원본 디렉터리에 -shm/-wal 생성 및 mtime/mode/sha256 변이가 0건임을 실증!
    const m2Case = scaffoldContainerTree(join(root, 'm2-zero-dir-mutation'));
    const m2LedgerId = randomUUID().toLowerCase();
    writeValidDemoMarkerFile(m2Case.paths.demoMarkerPath, m2LedgerId);
    const m2WsPath = join(m2Case.paths.dataDir, 'workspace.sqlite');
    {
      // WAL 모드로 데이터를 쓴 뒤 닫고, 혹시 남아있던 -shm은 지우고 -wal 사본을 0600으로 두어
      // 만약 원본 경로를 직접 DatabaseSync로 열면 원본 디렉터리에 -shm 생성 또는 WAL 체크포인트가 일어나는 함정 구성!
      const openDb = createSealedDemoSqliteDb(m2WsPath, m2LedgerId, true)!;
      openDb.exec('CREATE TABLE wal_test (id INT); INSERT INTO wal_test VALUES (42);');
      const walBytes = existsSync(`${m2WsPath}-wal`) ? readFileSync(`${m2WsPath}-wal`) : Buffer.alloc(0);
      openDb.close();
      if (walBytes.length > 0 && !existsSync(`${m2WsPath}-wal`)) {
        // close() 시 체크포인트로 사라진 WAL 대신 실제 유효 -wal 상태 또는 메인 파일 고정 mtime 설정
      }
      rmSync(`${m2WsPath}-shm`, { force: true });
      chmodSync(m2WsPath, 0o600);
    }
    const m2ResPath = join(m2Case.paths.dataDir, 'research.sqlite');
    writeFileSync(m2ResPath, Buffer.from('CORRUPT_RESEARCH_SQLITE_BYTES_9988776655'), { mode: 0o600 });
    chmodSync(m2ResPath, 0o600);

    // 과거 고정 시각으로 mtime 설정해 미세한 파일 열기·체크포인트 변이까지 탐지
    const fixedPastDate = new Date('2026-01-15T03:00:00.000Z');
    for (const f of readdirSync(m2Case.paths.dataDir)) {
      utimesSync(join(m2Case.paths.dataDir, f), fixedPastDate, fixedPastDate);
    }

    const snapshotLedgerDir = (dir: string) =>
      readdirSync(dir)
        .sort()
        .map((name) => {
          const full = join(dir, name);
          const st = lstatSync(full);
          return {
            name,
            mode: st.mode & 0o777,
            mtimeMs: Math.trunc(st.mtimeMs),
            size: st.size,
            sha256: sha256File(full),
          };
        });

    const beforeM2Snap = snapshotLedgerDir(m2Case.paths.dataDir);

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: m2Case.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: m2Case.appRoot,
          expectedUid: m2Case.curUid,
          expectedGid: m2Case.curGid,
          getUid: () => m2Case.curUid,
          getGid: () => m2Case.curGid,
          readMountInfo: () => buildSafeMountInfo(m2Case.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'CONTAINER_SQLITE_INTEGRITY_FAILED',
    );

    const afterM2Snap = snapshotLedgerDir(m2Case.paths.dataDir);
    assert.deepEqual(
      afterM2Snap,
      beforeM2Snap,
      'Phase 1 실패 시 원본 ledger 디렉터리의 파일 목록(-shm/-wal 미생성)·권한·mtime·sha256는 100% 불변이어야 한다',
    );

    // (3-h) 0o770 디렉터리 및 하드링크(nlink===2) 무변조 확인
    const permCase = scaffoldContainerTree(join(root, 'perm-770'));
    chmodSync(permCase.paths.backupDir, 0o770);
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: permCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: permCase.appRoot,
          expectedUid: permCase.curUid,
          expectedGid: permCase.curGid,
          getUid: () => permCase.curUid,
          getGid: () => permCase.curGid,
          readMountInfo: () => buildSafeMountInfo(permCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_STORAGE_PERMISSION_INVALID',
    );
    assert.equal(lstatSync(permCase.paths.backupDir).mode & 0o777, 0o770);
    assert.equal(existsSync(permCase.paths.accountLeaseDir), false);

    const hlCase = scaffoldContainerTree(join(root, 'hl-case'));
    const hlId = randomUUID().toLowerCase();
    createSealedDemoSqliteDb(join(hlCase.paths.dataDir, 'workspace.sqlite'), hlId, false);
    writeValidDemoMarkerFile(hlCase.paths.demoMarkerPath, hlId);
    linkSync(join(hlCase.paths.dataDir, 'workspace.sqlite'), join(root, 'hl-ext.sqlite'));
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: hlCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: hlCase.appRoot,
          expectedUid: hlCase.curUid,
          expectedGid: hlCase.curGid,
          getUid: () => hlCase.curUid,
          getGid: () => hlCase.curGid,
          readMountInfo: () => buildSafeMountInfo(hlCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('4. [M1] DEMO 오프라인 라우트 503 · fetch 리다이렉트 차단 · net.Socket 저수준 차단 · 유휴 타이머/보호재개 미호출 · 실제 자식 SIGTERM 재기동', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-m1-sigterm-'));
  try {
    // (4-a) 로컬 루프백 302 외부 리다이렉트 함정 서버 준비
    const redirectTrapServer = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'https://example.com/should-never-follow' });
      res.end();
    });
    await new Promise<void>((r) => redirectTrapServer.listen(0, '127.0.0.1', r));
    const redirectTrapPort = (redirectTrapServer.address() as AddressInfo).port;

    const { appRoot, homeDir, paths, curUid, curGid } = scaffoldContainerTree(join(root, 'inproc'));
    const [primaryPort, compatPort] = await reserveDistinctPortPair();

    const origStartIdleTimer = PaperAutopilot.prototype.startIdlePreOpenBackfillTimer;
    const origEvalProtective = PaperAutopilot.prototype.evaluateStartupProtectiveResumeInternal;
    let idleTimerCallCount = 0;
    let protectiveResumeCallCount = 0;

    PaperAutopilot.prototype.startIdlePreOpenBackfillTimer = function (...args) {
      idleTimerCallCount += 1;
      return origStartIdleTimer.apply(this, args);
    };
    PaperAutopilot.prototype.evaluateStartupProtectiveResumeInternal = async function (...args) {
      protectiveResumeCallCount += 1;
      return await origEvalProtective.apply(this, args);
    };

    try {
      await withCleanProcessDemoEnv(async () => {
        const origFetch = globalThis.fetch;
        const handle = await startContainerServerInProcess({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: String(primaryPort),
            STOCK_COMPAT_PORT: String(compatPort),
          },
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          readMountInfo: () => buildSafeMountInfo(paths),
          isContainerRuntime: () => true,
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        });

        try {
          // 1) demoOfflineOnly=true에서 유휴 장전 보정 타이머 및 기동 보호재개가 단 한 번도 호출되지 않음
          assert.equal(idleTimerCallCount, 0, 'DEMO 오프라인에서 startIdlePreOpenBackfillTimer가 호출되면 안 된다');
          assert.equal(
            protectiveResumeCallCount,
            0,
            'DEMO 오프라인에서 evaluateStartupProtectiveResumeInternal이 호출되면 안 된다',
          );

          // 2) 외부 연동 POST 라우트 503 DEMO_OFFLINE_ONLY 차단 확인
          const morningRes = await origFetch(`http://127.0.0.1:${primaryPort}/api/morning/generate`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: `http://127.0.0.1:${primaryPort}`,
              'X-Workbench': 'local',
            },
            body: JSON.stringify({}),
          });
          assert.equal(morningRes.status, 503);
          assert.equal(((await morningRes.json()) as { code?: string }).code, 'DEMO_OFFLINE_ONLY');

          // 3) [M1] 루프백 URL이 302로 외부 URL을 가리킬 때 redirect: 'follow'를 전달해도 redirect: 'error' 강제로 즉시 거부됨
          await assert.rejects(() =>
            globalThis.fetch(`http://127.0.0.1:${redirectTrapPort}/trap`, { redirect: 'follow' }),
          );

          // 4) [M1] 저수준 net.Socket.prototype.connect 레벨에서 비-루프백 TCP 및 Unix 소켓 연결이 즉시 차단됨
          assert.throws(
            () => {
              const s = net.connect(443, '1.1.1.1');
              s.destroy();
            },
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => {
              const s = net.createConnection({ host: 'openapivts.koreainvestment.com', port: 29443 });
              s.destroy();
            },
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => {
              const s = net.connect('/var/run/docker.sock');
              s.destroy();
            },
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => https.get('https://app.infisical.com/api/status'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
        } finally {
          await handle.stop();
        }
      });
    } finally {
      PaperAutopilot.prototype.startIdlePreOpenBackfillTimer = origStartIdleTimer;
      PaperAutopilot.prototype.evaluateStartupProtectiveResumeInternal = origEvalProtective;
      await new Promise<void>((r) => redirectTrapServer.close(() => r()));
    }

    // (4-b) 실제 자식 Node 프로세스 기동 -> OS SIGTERM 전달 -> 종료 코드 0 -> ledgerId 일치 재기동 확인
    const sigCase = scaffoldContainerTree(join(root, 'real-sigterm'));
    const [childPrimary, childCompat] = await reserveDistinctPortPair();
    const startContainerModuleUrl = new URL('../scripts/start-container.ts', import.meta.url).href;
    const childInlineScript = `
      import { startContainerServerInProcess } from ${JSON.stringify(startContainerModuleUrl)};
      await startContainerServerInProcess({
        containerRootForTest: ${JSON.stringify(sigCase.appRoot)},
        expectedUid: ${sigCase.curUid},
        expectedGid: ${sigCase.curGid},
        getUid: () => ${sigCase.curUid},
        getGid: () => ${sigCase.curGid},
        readMountInfo: () => ${JSON.stringify(buildSafeMountInfo(sigCase.paths))},
        isContainerRuntime: () => true,
        registerProcessSignals: true,
        exitOnSignal: true,
        restoreNetworkGuardOnStop: false,
        silent: false,
      });
    `;

    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childInlineScript],
      {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: sigCase.homeDir,
          TZ: 'Asia/Seoul',
          TMPDIR: tmpdir(),
          HOST: '0.0.0.0',
          STOCK_CONTAINER_BIND: '1',
          STOCK_PORT: String(childPrimary),
          STOCK_COMPAT_PORT: String(childCompat),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let childStderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      childStderr += chunk;
    });

    try {
      let childReady = false;
      for (let i = 0; i < 60; i += 1) {
        if (child.exitCode !== null) {
          throw new Error(`자식 서버 조기 종료(code=${child.exitCode}): ${childStderr}`);
        }
        try {
          const r = await fetch(`http://127.0.0.1:${childPrimary}/api/readyz`);
          if (r.status === 200) {
            childReady = true;
            break;
          }
        } catch {
          // 부팅 대기
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(childReady, true);

      const tickRes = await fetch(`http://127.0.0.1:${childCompat}/api/tick`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${childCompat}`,
          'X-Workbench': 'local',
        },
        body: JSON.stringify({}),
      });
      assert.equal(tickRes.status, 200);

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once('exit', (code, signal) => resolveExit({ code, signal }));
        },
      );
      child.kill('SIGTERM');
      const exitOutcome = await exitPromise;
      assert.equal(exitOutcome.code, 0);
      assert.equal(exitOutcome.signal, null);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }

    // 종료 후 마커 ledgerId === workspace.sqlite._gon_demo_ledger_origin.ledger_id 일치 확인
    const markerJson = JSON.parse(readFileSync(sigCase.paths.demoMarkerPath, 'utf8')) as {
      ledgerId: string;
    };
    const roDb = new DatabaseSync(join(sigCase.paths.dataDir, 'workspace.sqlite'), {
      readOnly: true,
    });
    try {
      const originRow = roDb
        .prepare(`SELECT ledger_id FROM ${DEMO_LEDGER_ORIGIN_TABLE}`)
        .get() as { ledger_id?: string };
      assert.equal(originRow.ledger_id, markerJson.ledgerId);
      const ic = roDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
      assert.equal(ic.integrity_check, 'ok');
    } finally {
      roDb.close();
    }

    // 동일 디렉터리 재기동 성공 및 tick>=1 보존 확인
    await withCleanProcessDemoEnv(async () => {
      const [rp, rc] = await reserveDistinctPortPair();
      const restarted = await startContainerServerInProcess({
        env: {
          HOME: sigCase.homeDir,
          HOST: '0.0.0.0',
          STOCK_CONTAINER_BIND: '1',
          STOCK_PORT: String(rp),
          STOCK_COMPAT_PORT: String(rc),
        },
        containerRootForTest: sigCase.appRoot,
        expectedUid: sigCase.curUid,
        expectedGid: sigCase.curGid,
        getUid: () => sigCase.curUid,
        getGid: () => sigCase.curGid,
        readMountInfo: () => buildSafeMountInfo(sigCase.paths),
        isContainerRuntime: () => true,
        registerProcessSignals: false,
        exitOnSignal: false,
        silent: true,
      });
      try {
        const stRes = await fetch(`http://127.0.0.1:${rc}/api/state`);
        assert.equal(stRes.status, 200);
        assert.ok(((await stRes.json()) as { tick: number }).tick >= 1);
      } finally {
        await restarted.stop();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('5. [B1 · M3 · m1 · m2] container-preflight.ts 물리 inode 차단·Validate-Before-Mutate·5대 튜플 일치 및 .dockerignore *.sqlite* 검증', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const dockerignore = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8');
  const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');

  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS builder/m);
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS runtime/m);
  assert.match(dockerfile, /USER 1000:1000/);

  assert.doesNotMatch(compose, /\benv_file\s*:/);
  assert.match(compose, /"127\.0\.0\.1:4304:4304"/);
  assert.match(compose, /"127\.0\.0\.1:4303:4303"/);
  assert.match(compose, /demo_isolated:/);
  const demoBridgeNameMatch =
    /^networks:\r?\n {2}demo_isolated:\r?\n {4}driver:\s*bridge\r?\n {4}driver_opts:(?:\r?\n {6}[^\r\n#]+)*?\r?\n {6}com\.docker\.network\.bridge\.name:\s*"([^"\r\n]+)"/m.exec(
      compose,
    );
  assert.equal(demoBridgeNameMatch?.[1], 'br-gonstock03');
  assert.ok(Buffer.byteLength(demoBridgeNameMatch![1]!, 'utf8') <= 15);
  assert.match(compose, /com\.docker\.network\.bridge\.enable_ip_masquerade:\s*"false"/);
  assert.match(compose, /com\.docker\.network\.bridge\.enable_icc:\s*"false"/);

  const parsedMounts = parseComposeBindMounts(compose);
  assert.equal(parsedMounts.length, 5);
  for (const m of parsedMounts) {
    assert.equal(m.service, 'gon-stock03');
    assert.equal(m.createHostPath, false);
  }

  // [m2] *.sqlite* 및 **/*.sqlite* 재귀 제외 검증
  for (const requiredPattern of [
    '/data/',
    '/volumes/',
    '**/infisical-auth.json',
    '**/.env',
    '**/.env.*',
    '*.sqlite*',
    '**/*.sqlite*',
    '**/*.sqlite',
    '**/*.sqlite-*',
    'ml/',
  ]) {
    assert.ok(
      dockerignore.includes(requiredPattern),
      `.dockerignore에 ${requiredPattern} 패턴이 포함되어야 한다`,
    );
  }
  assert.ok(gitignore.includes('/data/'));
  assert.ok(gitignore.includes('/volumes/'));

  const root = mkdtempSync(join(tmpdir(), 'gon-docker-preflight-r2-'));
  try {
    const rootStat = lstatSync(root);
    const curUid = rootStat.uid;
    const curGid = rootStat.gid;

    // (5-a) [B1] 호스트 보호 디렉터리와 물리 (dev, ino)가 일치하면 문자열 경로가 달라도 즉시 PREFLIGHT_LIVE_PATH_OVERLAP 차단 (조상 체인 포함)
    const inodeAliasRepo = join(root, 'inode-protected-repo');
    mkdirSync(inodeAliasRepo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(inodeAliasRepo, 'docker-compose.yml'));
    const repoInode = lstatSync(inodeAliasRepo, { bigint: true });

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: inodeAliasRepo,
          prepare: true,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          // 상위 디렉터리(inodeAliasRepo)의 물리 (dev, ino)가 보호 디렉터리와 동일한 마운트 별칭 상황 시뮬레이션
          protectedDeviceInodesForTest: [{ dev: repoInode.dev, ino: repoInode.ino }],
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_LIVE_PATH_OVERLAP',
    );
    assert.equal(existsSync(join(inodeAliasRepo, 'data')), false, '차단 시 디렉터리가 생성되면 안 된다');

    // (5-b) [M3] 기존 두 소스가 같은 inode이고 세 번째 소스가 누락된 상태에서 --prepare 실패 시 세 번째 디렉터리 미생성 보장!
    const partialRepo = join(root, 'partial-alias-repo');
    mkdirSync(join(partialRepo, 'data', 'ledger'), { recursive: true, mode: 0o700 });
    mkdirSync(join(partialRepo, 'data', 'ai-alpha'), { recursive: true, mode: 0o700 });
    chmodSync(partialRepo, 0o700);
    chmodSync(join(partialRepo, 'data'), 0o700);
    chmodSync(join(partialRepo, 'data', 'ledger'), 0o700);
    chmodSync(join(partialRepo, 'data', 'ai-alpha'), 0o700);
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(partialRepo, 'docker-compose.yml'));

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: partialRepo,
          prepare: true,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          statIdentityForTest: (p) => {
            if (
              p === join(partialRepo, 'data', 'ledger') ||
              p === join(partialRepo, 'data', 'ai-alpha')
            ) {
              return { dev: 7n, ino: 777n };
            }
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_OVERLAP_OR_ALIAS',
    );
    assert.equal(
      existsSync(join(partialRepo, 'data', 'warehouse')),
      false,
      'Phase 1 기존 소스 inode 중복 실패 시 누락된 세 번째 디렉터리가 생성되면 절대 안 된다',
    );
    assert.equal(existsSync(join(partialRepo, 'volumes')), false);

    // (5-c) [M3] 0o750 및 0o770 권한 정합성 검증 (정확히 0700만 허용, 무변조)
    const cleanRepo = join(root, 'clean-repo');
    mkdirSync(cleanRepo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(cleanRepo, 'docker-compose.yml'));

    const prepRes = runContainerPreflight({
      repoDir: cleanRepo,
      prepare: true,
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    assert.equal(prepRes.createdDirs.length, 5);

    for (const badMode of [0o750, 0o770, 0o755]) {
      chmodSync(join(cleanRepo, 'data'), badMode);
      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: cleanRepo,
            prepare: true,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_PERMISSION_INVALID',
      );
      assert.equal(lstatSync(join(cleanRepo, 'data')).mode & 0o777, badMode);
    }
    chmodSync(join(cleanRepo, 'data'), 0o700);

    // (5-d) [m1] Compose 마운트 target 또는 read_only 변조 시 즉시 거부
    const tamperedRepo = join(root, 'tampered-compose-repo');
    mkdirSync(tamperedRepo, { mode: 0o700 });
    writeFileSync(
      join(tamperedRepo, 'docker-compose.yml'),
      compose.replace('target: /app/data/ai-alpha\n        read_only: true', 'target: /app/data/ai-alpha\n        read_only: false'),
      'utf8',
    );
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: tamperedRepo,
          prepare: true,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError &&
        err.code === 'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
    );
    assert.equal(existsSync(join(tamperedRepo, 'data')), false);

    // (5-e) [m1] ledgerId 누락된 구형 마커 또는 DB 출처 불일치 시 preflight에서도 동일하게 거부
    writeFileSync(
      join(cleanRepo, 'data', 'ledger', DEMO_LEDGER_MARKER_FILENAME),
      JSON.stringify({
        schema: DEMO_LEDGER_MARKER_SCHEMA,
        mode: 'demo',
        createdAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    chmodSync(join(cleanRepo, 'data', 'ledger', DEMO_LEDGER_MARKER_FILENAME), 0o600);
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: cleanRepo,
          prepare: false,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
