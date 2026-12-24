import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import dnsPromises from 'node:dns/promises';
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
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { PaperAutopilot } from '../server/autopilot/service.ts';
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
  parseComposeNetworks,
  parseComposeVolumes,
  runContainerPreflight,
} from '../scripts/container-preflight.ts';
import {
  acquireExclusiveContainerBootstrapLock,
  bootstrapContainerEnvironment,
  CONTAINER_BOOTSTRAP_LOCK_FILENAME,
  ContainerBootstrapError,
  DEMO_LEDGER_MARKER_FILENAME,
  DEMO_LEDGER_MARKER_SCHEMA,
  DEMO_LEDGER_ORIGIN_TABLE,
  FIXED_CONTAINER_PATHS,
  formatSafeContainerStartupError,
  initializeFreshDemoLedgerWithOrigin,
  installDemoOutboundNetworkGuard,
  resolveFixedContainerPaths,
  startContainerServerInProcess,
  verifySqliteIntegrityAndOriginViaTempCopy,
} from '../scripts/start-container.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASE_RUNNER_TMPDIR = tmpdir();

function createIsolatedSiblingSandbox(prefix: string): {
  sandboxRoot: string;
  fixtureRoot: string;
  verifyTmpDir: string;
  cleanup: () => void;
} {
  const prevTmpDir = process.env.TMPDIR;
  const sandboxRoot = mkdtempSync(join(BASE_RUNNER_TMPDIR, prefix));
  const fixtureRoot = join(sandboxRoot, 'fixtures');
  const verifyTmpDir = join(sandboxRoot, 'verify-tmp');
  mkdirSync(fixtureRoot, { mode: 0o700 });
  mkdirSync(verifyTmpDir, { mode: 0o700 });
  chmodSync(fixtureRoot, 0o700);
  chmodSync(verifyTmpDir, 0o700);
  process.env.TMPDIR = verifyTmpDir;
  return {
    sandboxRoot,
    fixtureRoot,
    verifyTmpDir,
    cleanup: () => {
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
      rmSync(sandboxRoot, { recursive: true, force: true });
    },
  };
}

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

const DEFAULT_TEST_ORIGIN_CREATED_AT = '2026-12-24T00:00:00.000Z';

function writeValidDemoMarkerFile(
  markerPath: string,
  ledgerId: string,
  createdAt: string = DEFAULT_TEST_ORIGIN_CREATED_AT,
): void {
  writeFileSync(
    markerPath,
    `${JSON.stringify({
      schema: DEMO_LEDGER_MARKER_SCHEMA,
      mode: 'demo',
      createdAt,
      ledgerId,
    })}\n`,
    { mode: 0o600 },
  );
  chmodSync(markerPath, 0o600);
}

function createSealedDemoSqliteDb(
  dbPath: string,
  ledgerId: string,
  keepWalOpen = false,
  createdAt: string = DEFAULT_TEST_ORIGIN_CREATED_AT,
): DatabaseSync | null {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  if (keepWalOpen) {
    db.exec('PRAGMA wal_autocheckpoint = 0;');
  }
  db.exec(
    `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
      ledger_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );`,
  );
  db.prepare(
    `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
  ).run(ledgerId, createdAt);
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
    try {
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
      const primarySrv = makeServer(rollbackStore, unconfKis, [
        occupiedCompatPort,
        freePrimaryPort,
      ]);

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
        (err: unknown) =>
          err instanceof RuntimeListenerBindError && err.port === occupiedCompatPort,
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
  const sandbox = createIsolatedSiblingSandbox('gon-docker-demo-lock-');
  const root = sandbox.fixtureRoot;
  try {
    const { appRoot, homeDir, paths, curUid, curGid } = scaffoldContainerTree(root);

    for (const badMode of [
      '',
      '   ',
      ' demo ',
      'DEMO',
      ' live_paper ',
      'LIVE_PAPER',
      'live-paper',
      'prod',
      'paper',
    ]) {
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

    // 2단계 live_paper 모드는 필수 6대 마운트(/app/secrets:ro 포함) 미충족 시 즉시 CONTAINER_REQUIRED_MOUNT_MISSING 차단
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            GON_STOCK_CONTAINER_MODE: 'live_paper',
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          isContainerRuntime: () => true,
          readMountInfo: () => buildSafeMountInfo(paths),
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
    );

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

    // 비-1000 러너(UID/GID 1001, 기본 expectedUid=1000 불변)에서도 모드 검증 및 DEMO 시크릿/마운트 차단이 UID 검사보다 먼저 실행되는지 검증
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: appRoot,
          getUid: () => 1001,
          getGid: () => 1001,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'DEMO_MODE_SECRET_FORBIDDEN' &&
        !err.message.includes(secretSentinel),
    );

    rmSync(join(homeAuthDir, 'infisical-auth.json'));

    const demoForbiddenSecretsMountLine = `799 24 8:1 /isolated-host/secrets ${paths.secretsDir} ro,nosuid,nodev,relatime - ext4 /dev/sda1 rw`;
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: appRoot,
          getUid: () => 1001,
          getGid: () => 1001,
          readMountInfo: () => `${buildSafeMountInfo(paths)}\n${demoForbiddenSecretsMountLine}`,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'DEMO_MODE_SECRET_FORBIDDEN',
    );

    // 금지 시크릿/마운트가 없는 상태에서 UID/GID 1001이면 기본 expectedUid=1000 불변식에 의해 즉시 CONTAINER_UID_GID_INVALID 차단
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: appRoot,
          getUid: () => 1001,
          getGid: () => 1001,
          readMountInfo: () => buildSafeMountInfo(paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'CONTAINER_UID_GID_INVALID',
    );
  } finally {
    sandbox.cleanup();
  }
});

test('3. [B1 · M2] 5대 마운트 개별 확인 · ledgerId 출처 대조 · 0바이트/고아 사이드카 차단 · 임시 사본 검증(원본 디렉터리 -shm/-wal/mtime 무변조)', () => {
  const sandbox = createIsolatedSiblingSandbox('gon-docker-storage-r2-');
  const root = sandbox.fixtureRoot;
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

    // [B1-b] 5대 타겟 중 중복·덮어쓰기 마운트(2개 이상) 거부
    for (const dupMountLine of [
      `90 40 259:2 /home/gon/docker-apps/gon-stock03/data/ledger-shadow ${paths.dataDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
      `91 41 259:2 /home/gon/docker-apps/gon-stock03/data/ai-alpha-shadow ${paths.aiAlphaDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    ]) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            readMountInfo: () => `${safeMountInfo}\n${dupMountLine}`,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
      );
    }

    // [B1-b] RW 타겟에 명시적 rw가 없거나 ro(또는 superblock ro)가 섞이면 거부
    for (const badRwMountInfo of [
      safeMountInfo.replace(`${paths.dataDir} rw,relatime`, `${paths.dataDir} relatime`),
      safeMountInfo.replace(`${paths.backupDir} rw,relatime`, `${paths.backupDir} rw,ro,relatime`),
      safeMountInfo.replace(
        `${paths.stateDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
        `${paths.stateDir} rw,relatime - ext4 /dev/nvme0n1p2 ro`,
      ),
    ]) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            readMountInfo: () => badRwMountInfo,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
      );
    }

    // [B1-b] RO 타겟(ai-alpha, warehouse) 하위에 RW(tmpfs/bind) 또는 RO 추가 서브마운트가 1건이라도 존재하면 거부
    for (const roSubMountLine of [
      `95 41 0:55 / ${paths.aiAlphaDir}/writable rw,nosuid,nodev - tmpfs tmpfs rw`,
      `96 41 259:2 /home/gon/docker-apps/gon-stock03/data/sub-rw ${paths.aiAlphaDir}/scores rw,relatime - ext4 /dev/nvme0n1p2 rw`,
      `97 42 259:2 /home/gon/docker-apps/gon-stock03/data/extra ${paths.warehouseDir}/sub ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    ]) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            readMountInfo: () => `${safeMountInfo}\n${roSubMountLine}`,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
      );
    }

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

    // (3-f2) [B1-c] _gon_demo_ledger_origin의 created_at 불일치, 여분/생성 컬럼 추가, PK/NOT NULL/타입/DEFAULT 변형, 2행 이상 존재 시 모두 DEMO_LEDGER_ORIGIN_MISMATCH 거부
    const originTamperChecks: ReadonlyArray<{
      name: string;
      buildDb: (targetDbPath: string, id: string, markerCreatedAt: string) => void;
    }> = [
      {
        name: 'created_at 불일치(ledger_id는 동일)',
        buildDb: (targetDbPath, id) => {
          createSealedDemoSqliteDb(targetDbPath, id, false, '2025-01-01T00:00:00.000Z');
        },
      },
      {
        name: '여분 일반 컬럼 추가',
        buildDb: (targetDbPath, id, markerCreatedAt) => {
          const db = new DatabaseSync(targetDbPath);
          db.exec(
            `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
              ledger_id TEXT PRIMARY KEY,
              created_at TEXT NOT NULL,
              tampered_note TEXT
            );`,
          );
          db.prepare(
            `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at, tampered_note) VALUES (?, ?, 'x')`,
          ).run(id, markerCreatedAt);
          db.close();
          chmodSync(targetDbPath, 0o600);
        },
      },
      {
        name: '가상 생성 컬럼(GENERATED VIRTUAL) 추가',
        buildDb: (targetDbPath, id, markerCreatedAt) => {
          const db = new DatabaseSync(targetDbPath);
          db.exec(
            `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
              ledger_id TEXT PRIMARY KEY,
              created_at TEXT NOT NULL,
              hidden_col TEXT GENERATED ALWAYS AS ('shadow') VIRTUAL
            );`,
          );
          db.prepare(
            `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
          ).run(id, markerCreatedAt);
          db.close();
          chmodSync(targetDbPath, 0o600);
        },
      },
      {
        name: 'ledger_id PRIMARY KEY 제약 누락',
        buildDb: (targetDbPath, id, markerCreatedAt) => {
          const db = new DatabaseSync(targetDbPath);
          db.exec(
            `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
              ledger_id TEXT,
              created_at TEXT NOT NULL
            );`,
          );
          db.prepare(
            `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
          ).run(id, markerCreatedAt);
          db.close();
          chmodSync(targetDbPath, 0o600);
        },
      },
      {
        name: 'created_at NOT NULL 제약 누락',
        buildDb: (targetDbPath, id, markerCreatedAt) => {
          const db = new DatabaseSync(targetDbPath);
          db.exec(
            `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
              ledger_id TEXT PRIMARY KEY,
              created_at TEXT
            );`,
          );
          db.prepare(
            `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
          ).run(id, markerCreatedAt);
          db.close();
          chmodSync(targetDbPath, 0o600);
        },
      },
      {
        name: 'created_at 타입 변형(VARCHAR)',
        buildDb: (targetDbPath, id, markerCreatedAt) => {
          const db = new DatabaseSync(targetDbPath);
          db.exec(
            `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
              ledger_id TEXT PRIMARY KEY,
              created_at VARCHAR NOT NULL
            );`,
          );
          db.prepare(
            `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
          ).run(id, markerCreatedAt);
          db.close();
          chmodSync(targetDbPath, 0o600);
        },
      },
      {
        name: '2행 이상 존재',
        buildDb: (targetDbPath, id, markerCreatedAt) => {
          const db = new DatabaseSync(targetDbPath);
          db.exec(
            `CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (
              ledger_id TEXT PRIMARY KEY,
              created_at TEXT NOT NULL
            );`,
          );
          const ins = db.prepare(
            `INSERT INTO ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id, created_at) VALUES (?, ?)`,
          );
          ins.run(id, markerCreatedAt);
          ins.run(randomUUID().toLowerCase(), markerCreatedAt);
          db.close();
          chmodSync(targetDbPath, 0o600);
        },
      },
    ];

    const expectedMarkerCreatedAt = '2026-12-24T04:05:06.000Z';
    writeValidDemoMarkerFile(
      swapCase.paths.demoMarkerPath,
      markerLedgerId,
      expectedMarkerCreatedAt,
    );
    for (const check of originTamperChecks) {
      rmSync(swappedDbPath, { force: true });
      check.buildDb(swappedDbPath, markerLedgerId, expectedMarkerCreatedAt);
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
        `[B1-c] ${check.name} 케이스가 DEMO_LEDGER_ORIGIN_MISMATCH로 거부되어야 한다`,
      );
    }

    // (3-g) [M2] 첫 번째 DB(workspace.sqlite + 실존하는 미체크포인트 -wal 파일, -shm 부재)는 정상 통과하고
    //       두 번째 DB(research.sqlite)가 손상되어 Phase 1이 실패할 때 원본 디렉터리의 mtimeMs·파일 목록·권한·sha256 변이가 0건임을 실증!
    const m2Case = scaffoldContainerTree(join(root, 'm2-zero-dir-mutation'));
    const m2LedgerId = randomUUID().toLowerCase();
    const m2CreatedAt = '2026-12-24T02:00:00.000Z';
    writeValidDemoMarkerFile(m2Case.paths.demoMarkerPath, m2LedgerId, m2CreatedAt);
    const m2WsPath = join(m2Case.paths.dataDir, 'workspace.sqlite');
    const m2WalPath = `${m2WsPath}-wal`;
    const m2ShmPath = `${m2WsPath}-shm`;
    {
      // PRAGMA wal_autocheckpoint = 0 상태에서 WAL 프레임을 기록하고 close() 직전의 메인 DB + 미체크포인트 -wal 바이트를
      // 그대로 보존해 실제 유효 -wal 파일이 디스크에 실존하고 -shm만 없는 상태를 구성한다.
      const openDb = createSealedDemoSqliteDb(m2WsPath, m2LedgerId, true, m2CreatedAt)!;
      openDb.exec('CREATE TABLE wal_test (id INT); INSERT INTO wal_test VALUES (42);');
      assert.equal(existsSync(m2WalPath), true, '커넥션 열림 중 -wal 파일이 생성되어야 한다');
      const mainSnap = readFileSync(m2WsPath);
      const walSnap = readFileSync(m2WalPath);
      assert.ok(walSnap.length > 0, '-wal 프레임 바이트가 비어 있으면 안 된다');
      openDb.close();

      writeFileSync(m2WsPath, mainSnap, { mode: 0o600 });
      writeFileSync(m2WalPath, walSnap, { mode: 0o600 });
      rmSync(m2ShmPath, { force: true });
      chmodSync(m2WsPath, 0o600);
      chmodSync(m2WalPath, 0o600);
    }
    assert.equal(existsSync(m2WalPath), true, 'Phase 1 실행 전 실제 -wal 파일이 반드시 존재해야 한다');
    assert.equal(existsSync(m2ShmPath), false, 'Phase 1 실행 전 -shm 파일은 존재하지 않아야 한다');

    const m2ResPath = join(m2Case.paths.dataDir, 'research.sqlite');
    writeFileSync(m2ResPath, Buffer.from('CORRUPT_RESEARCH_SQLITE_BYTES_9988776655'), { mode: 0o600 });
    chmodSync(m2ResPath, 0o600);

    // 과거 고정 시각으로 파일 및 ledger 디렉터리 자체의 mtime을 설정해 미세한 파일 열기·체크포인트·임시파일 생성 변이까지 탐지
    const fixedPastDate = new Date('2026-01-15T03:00:00.000Z');
    for (const f of readdirSync(m2Case.paths.dataDir)) {
      utimesSync(join(m2Case.paths.dataDir, f), fixedPastDate, fixedPastDate);
    }
    utimesSync(m2Case.paths.dataDir, fixedPastDate, fixedPastDate);

    const snapshotLedgerDir = (dir: string) =>
      readdirSync(dir)
        .sort()
        .map((name) => {
          const full = join(dir, name);
          const st = lstatSync(full);
          return {
            name,
            mode: st.mode & 0o777,
            mtimeMs: st.mtimeMs,
            size: st.size,
            sha256: sha256File(full),
          };
        });

    const beforeLedgerDirMtimeMs = lstatSync(m2Case.paths.dataDir).mtimeMs;
    const beforeM2Snap = snapshotLedgerDir(m2Case.paths.dataDir);
    const isolatedVerifyTmp = join(sandbox.sandboxRoot, 'm2-isolated-tmp');
    mkdirSync(isolatedVerifyTmp, { mode: 0o700 });

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: m2Case.homeDir,
            TMPDIR: isolatedVerifyTmp,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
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

    const afterLedgerDirMtimeMs = lstatSync(m2Case.paths.dataDir).mtimeMs;
    const afterM2Snap = snapshotLedgerDir(m2Case.paths.dataDir);
    assert.equal(
      afterLedgerDirMtimeMs,
      beforeLedgerDirMtimeMs,
      'Phase 1 실패 전후 ledger 디렉터리의 mtimeMs가 100% 동일해야 한다',
    );
    assert.deepEqual(
      afterM2Snap,
      beforeM2Snap,
      'Phase 1 실패 시 원본 ledger 디렉터리의 파일 목록(-shm 미생성, -wal 유지)·권한·mtime·sha256는 100% 불변이어야 한다',
    );
    assert.deepEqual(
      readdirSync(isolatedVerifyTmp),
      [],
      '검증 실패 후에도 격리 TMPDIR 내부에 임시 디렉터리가 잔류하면 안 된다',
    );

    // (3-g2) [M2] TMPDIR이 원장 디렉터리(자체/하위/상위), 타 마운트 디렉터리, 보호 경로와 겹치면 mkdtempSync 전 CONTAINER_TMPDIR_OVERLAP_FORBIDDEN 거부 및 원본 무변조
    rmSync(m2ResPath, { force: true });
    for (const f of readdirSync(m2Case.paths.dataDir)) {
      utimesSync(join(m2Case.paths.dataDir, f), fixedPastDate, fixedPastDate);
    }
    utimesSync(m2Case.paths.dataDir, fixedPastDate, fixedPastDate);
    const cleanSnapBeforeTmpTest = snapshotLedgerDir(m2Case.paths.dataDir);
    const cleanDirMtimeBeforeTmpTest = lstatSync(m2Case.paths.dataDir).mtimeMs;

    const overlappingTmpCandidates = [
      m2Case.paths.dataDir,
      join(m2Case.paths.dataDir, 'nested-tmp'),
      dirname(m2Case.paths.dataDir),
      m2Case.paths.backupDir,
      m2Case.paths.stateDir,
      m2Case.paths.aiAlphaDir,
      m2Case.paths.warehouseDir,
      join(m2Case.homeDir, '.local', 'share', 'gon-stock03', 'data'),
    ];

    for (const badTmpDir of overlappingTmpCandidates) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: {
              HOME: m2Case.homeDir,
              TMPDIR: badTmpDir,
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
            },
            containerRootForTest: m2Case.appRoot,
            expectedUid: m2Case.curUid,
            expectedGid: m2Case.curGid,
            getUid: () => m2Case.curUid,
            getGid: () => m2Case.curGid,
            readMountInfo: () => buildSafeMountInfo(m2Case.paths),
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
        `TMPDIR=${badTmpDir} 중첩 시 CONTAINER_TMPDIR_OVERLAP_FORBIDDEN으로 거부되어야 한다`,
      );
    }

    const prevProcTmpDir = process.env.TMPDIR;
    try {
      process.env.TMPDIR = m2Case.paths.dataDir;
      assert.throws(
        () =>
          verifySqliteIntegrityAndOriginViaTempCopy({
            dbFilePath: m2WsPath,
            label: 'workspace.sqlite',
            expectedLedgerId: m2LedgerId,
            expectedCreatedAt: m2CreatedAt,
            expectedUid: m2Case.curUid,
            expectedGid: m2Case.curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_TMPDIR_OVERLAP_FORBIDDEN',
      );
    } finally {
      if (prevProcTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevProcTmpDir;
    }

    assert.equal(lstatSync(m2Case.paths.dataDir).mtimeMs, cleanDirMtimeBeforeTmpTest);
    assert.deepEqual(snapshotLedgerDir(m2Case.paths.dataDir), cleanSnapBeforeTmpTest);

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
    sandbox.cleanup();
  }
});

test('4. [M1] DEMO 오프라인 라우트 503 · fetch 리다이렉트 차단 · net.Socket 저수준 차단 · 유휴 타이머/보호재개 미호출 · 실제 자식 SIGTERM 재기동', async () => {
  const sandbox = createIsolatedSiblingSandbox('gon-docker-m1-sigterm-');
  const root = sandbox.fixtureRoot;
  try {
    // (4-a) 로컬 루프백 302 리다이렉트 함정 서버 + 리다이렉트 목적지 미접속 검증용 타겟 서버 준비
    let targetHitCount = 0;
    const redirectTargetServer = http.createServer((_req, res) => {
      targetHitCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('SHOULD_NEVER_BE_REACHED');
    });
    await new Promise<void>((r) => redirectTargetServer.listen(0, '127.0.0.1', r));
    const redirectTargetPort = (redirectTargetServer.address() as AddressInfo).port;

    const redirectTrapServer = http.createServer((req, res) => {
      if (req.url === '/trap-local') {
        res.writeHead(302, { Location: `http://127.0.0.1:${redirectTargetPort}/landed` });
        res.end();
        return;
      }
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

          // 3) [M1] 루프백 URL이 302로 리다이렉트할 때 redirect: 'follow'를 전달해도 redirect: 'error' 강제로 즉시 TypeError(redirect) 거부 + 목적지 접속 0건 보장!
          const isFetchRedirectRejection = (err: unknown): boolean => {
            if (!(err instanceof TypeError)) return false;
            const causeMsg = String(
              (err as { cause?: { message?: unknown } }).cause?.message ?? '',
            );
            return /redirect/i.test(causeMsg) || /redirect/i.test(err.message);
          };

          await assert.rejects(
            () =>
              globalThis.fetch(`http://127.0.0.1:${redirectTrapPort}/trap-local`, {
                redirect: 'follow',
              }),
            isFetchRedirectRejection,
          );
          await assert.rejects(
            () =>
              globalThis.fetch(`http://127.0.0.1:${redirectTrapPort}/trap-external`, {
                redirect: 'follow',
              }),
            isFetchRedirectRejection,
          );
          assert.equal(
            targetHitCount,
            0,
            '302 리다이렉트 대상 서버에는 단 1건의 요청도 도달하면 안 된다',
          );

          // 4) [M1] 저수준 net.Socket / tls.connect / dns.* / dgram 및 사용자 정의 lookup 우회 차단 검증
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
              const s = net.createConnection({
                host: 'openapivts.koreainvestment.com',
                port: 29443,
              });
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

          // net.Socket 사용자 정의 lookup이 localhost를 외부 IP(1.1.1.1)로 반환하려 해도 최종 IP 재검증에서 차단!
          await assert.rejects(
            () =>
              new Promise<void>((resolveConn, rejectConn) => {
                const sock = net.connect({
                  host: 'localhost',
                  port: primaryPort,
                  autoSelectFamily: false,
                  lookup: (_hostname, _opts, cb) => {
                    cb(null, '1.1.1.1', 4);
                  },
                });
                sock.once('connect', () => {
                  sock.destroy();
                  resolveConn();
                });
                sock.once('error', (err) => {
                  sock.destroy();
                  rejectConn(err);
                });
              }),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );

          await assert.rejects(
            () =>
              new Promise<void>((resolveConn, rejectConn) => {
                const sock = net.connect({
                  host: 'localhost',
                  port: primaryPort,
                  autoSelectFamily: true,
                  lookup: ((_hostname: string, _opts: unknown, cb: (e: Error | null, res: unknown) => void) => {
                    cb(null, [{ address: '1.1.1.1', family: 4 }]);
                  }) as unknown as net.LookupFunction,
                });
                sock.once('connect', () => {
                  sock.destroy();
                  resolveConn();
                });
                sock.once('error', (err) => {
                  sock.destroy();
                  rejectConn(err);
                });
              }),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );

          // tls.connect 비루프백 및 사용자 정의 lookup 우회 차단
          assert.throws(
            () => {
              const ts = tls.connect(443, '1.1.1.1');
              ts.destroy();
            },
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => {
              const ts = tls.connect({
                host: 'openapivts.koreainvestment.com',
                port: 29443,
              });
              ts.destroy();
            },
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => {
              const ts = tls.connect({ path: '/var/run/docker.sock' });
              ts.destroy();
            },
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          await assert.rejects(
            () =>
              new Promise<void>((resolveTls, rejectTls) => {
                const ts = tls.connect({
                  host: 'localhost',
                  port: primaryPort,
                  lookup: (_hostname, _opts, cb) => {
                    cb(null, '8.8.8.8', 4);
                  },
                });
                ts.once('secureConnect', () => {
                  ts.destroy();
                  resolveTls();
                });
                ts.once('error', (err) => {
                  ts.destroy();
                  rejectTls(err);
                });
              }),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );

          // dns.lookup / dns.promises.lookup / dns.resolve* 비루프백 차단(직접 '0.0.0.0' 조회도 차단!) & 루프백 허용 확인
          assert.throws(
            () => dns.lookup('0.0.0.0', () => {}),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => dns.lookup('openapivts.koreainvestment.com', () => {}),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          await assert.rejects(
            () => dnsPromises.lookup('app.infisical.com'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => dns.resolve4('example.com', () => {}),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => dns.resolveTxt('localhost', () => {}),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          await assert.rejects(
            () => dnsPromises.resolve4('example.com'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => new dns.Resolver().resolve4('example.com', () => {}),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          await assert.rejects(
            () => new dnsPromises.Resolver().resolve6('example.com'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );

          const loResolved = await dnsPromises.lookup('localhost');
          assert.ok(
            loResolved.address === '127.0.0.1' ||
              loResolved.address === '::1' ||
              loResolved.address === '::ffff:127.0.0.1',
          );
          const v4LiteralResolved = await dnsPromises.lookup('127.0.0.1');
          assert.equal(v4LiteralResolved.address, '127.0.0.1');

          // dgram (UDP) 비루프백 송신/연결/멀티캐스트 및 사용자 정의 lookup 우회 차단
          const udpSock = dgram.createSocket('udp4');
          try {
            assert.throws(
              () => udpSock.send(Buffer.from('ping'), 53, '8.8.8.8'),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
            assert.throws(
              () => udpSock.send(Buffer.from('ping'), 0, 4, 53, 'example.com'),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
            assert.throws(
              () => udpSock.connect(53, '1.1.1.1'),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
            assert.throws(
              () => udpSock.addMembership('224.0.0.1'),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
          } finally {
            udpSock.close();
          }

          const customLookupUdp = dgram.createSocket({
            type: 'udp4',
            lookup: (_hostname, _opts, cb) => {
              cb(null, '8.8.8.8', 4);
            },
          });
          try {
            await assert.rejects(
              () =>
                new Promise<void>((resolveSend, rejectSend) => {
                  customLookupUdp.send(Buffer.from('ping'), 53, 'localhost', (err) => {
                    if (err) rejectSend(err);
                    else resolveSend();
                  });
                }),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
          } finally {
            customLookupUdp.close();
          }
        } finally {
          await handle.stop();
        }
      });
    } finally {
      PaperAutopilot.prototype.startIdlePreOpenBackfillTimer = origStartIdleTimer;
      PaperAutopilot.prototype.evaluateStartupProtectiveResumeInternal = origEvalProtective;
      await new Promise<void>((r) => redirectTrapServer.close(() => r()));
      await new Promise<void>((r) => redirectTargetServer.close(() => r()));
    }

    // (4-a2) [M1] installDemoOutboundNetworkGuard 해제 훅(restore)이 모든 패치된 프로토타입·함수를 100% 참조 동일성으로 원복하는지 검증
    {
      const snap = {
        fetch: globalThis.fetch,
        httpRequest: http.request,
        httpGet: http.get,
        httpsRequest: https.request,
        httpsGet: https.get,
        socketConnect: net.Socket.prototype.connect,
        serverListen: net.Server.prototype.listen,
        tlsConnect: tls.connect,
        dnsLookup: dns.lookup,
        dnsLookupService: dns.lookupService,
        dnsReverse: dns.reverse,
        dnsResolve: dns.resolve,
        dnsResolve4: dns.resolve4,
        dnsResolve6: dns.resolve6,
        dnsResolveTxt: dns.resolveTxt,
        dnsPromisesLookup: dnsPromises.lookup,
        dnsPromisesLookupService: dnsPromises.lookupService,
        dnsPromisesReverse: dnsPromises.reverse,
        dnsPromisesResolve: dnsPromises.resolve,
        dnsPromisesResolve4: dnsPromises.resolve4,
        dnsPromisesResolve6: dnsPromises.resolve6,
        resolverProtoResolve4: dns.Resolver.prototype.resolve4,
        resolverProtoReverse: dns.Resolver.prototype.reverse,
        promiseResolverProtoResolve4: dnsPromises.Resolver.prototype.resolve4,
        promiseResolverProtoReverse: dnsPromises.Resolver.prototype.reverse,
        dgramCreateSocket: dgram.createSocket,
        dgramSend: dgram.Socket.prototype.send,
        dgramConnect: dgram.Socket.prototype.connect,
        dgramAddMembership: dgram.Socket.prototype.addMembership,
        dgramAddSourceSpecificMembership: dgram.Socket.prototype.addSourceSpecificMembership,
      };

      const guard = installDemoOutboundNetworkGuard();
      assert.notStrictEqual(globalThis.fetch, snap.fetch);
      assert.notStrictEqual(net.Socket.prototype.connect, snap.socketConnect);
      assert.notStrictEqual(tls.connect, snap.tlsConnect);
      assert.notStrictEqual(dns.lookup, snap.dnsLookup);
      assert.notStrictEqual(dnsPromises.lookup, snap.dnsPromisesLookup);
      assert.notStrictEqual(dgram.createSocket, snap.dgramCreateSocket);
      assert.notStrictEqual(dgram.Socket.prototype.send, snap.dgramSend);

      guard.restore();

      assert.strictEqual(globalThis.fetch, snap.fetch);
      assert.strictEqual(http.request, snap.httpRequest);
      assert.strictEqual(http.get, snap.httpGet);
      assert.strictEqual(https.request, snap.httpsRequest);
      assert.strictEqual(https.get, snap.httpsGet);
      assert.strictEqual(net.Socket.prototype.connect, snap.socketConnect);
      assert.strictEqual(net.Server.prototype.listen, snap.serverListen);
      assert.strictEqual(tls.connect, snap.tlsConnect);
      assert.strictEqual(dns.lookup, snap.dnsLookup);
      assert.strictEqual(dns.lookupService, snap.dnsLookupService);
      assert.strictEqual(dns.reverse, snap.dnsReverse);
      assert.strictEqual(dns.resolve, snap.dnsResolve);
      assert.strictEqual(dns.resolve4, snap.dnsResolve4);
      assert.strictEqual(dns.resolve6, snap.dnsResolve6);
      assert.strictEqual(dns.resolveTxt, snap.dnsResolveTxt);
      assert.strictEqual(dnsPromises.lookup, snap.dnsPromisesLookup);
      assert.strictEqual(dnsPromises.lookupService, snap.dnsPromisesLookupService);
      assert.strictEqual(dnsPromises.reverse, snap.dnsPromisesReverse);
      assert.strictEqual(dnsPromises.resolve, snap.dnsPromisesResolve);
      assert.strictEqual(dnsPromises.resolve4, snap.dnsPromisesResolve4);
      assert.strictEqual(dnsPromises.resolve6, snap.dnsPromisesResolve6);
      assert.strictEqual(dns.Resolver.prototype.resolve4, snap.resolverProtoResolve4);
      assert.strictEqual(dns.Resolver.prototype.reverse, snap.resolverProtoReverse);
      assert.strictEqual(
        dnsPromises.Resolver.prototype.resolve4,
        snap.promiseResolverProtoResolve4,
      );
      assert.strictEqual(dnsPromises.Resolver.prototype.reverse, snap.promiseResolverProtoReverse);
      assert.strictEqual(dgram.createSocket, snap.dgramCreateSocket);
      assert.strictEqual(dgram.Socket.prototype.send, snap.dgramSend);
      assert.strictEqual(dgram.Socket.prototype.connect, snap.dgramConnect);
      assert.strictEqual(dgram.Socket.prototype.addMembership, snap.dgramAddMembership);
      assert.strictEqual(
        dgram.Socket.prototype.addSourceSpecificMembership,
        snap.dgramAddSourceSpecificMembership,
      );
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
          ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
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
    sandbox.cleanup();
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

  // [PR #538 Minor 1 해소] 정규식 대신 주석·옵션 순서·들여쓰기 변형에 강건한 구조적 파서(parseComposeNetworks)로 검증
  const parsedNetworks = parseComposeNetworks(compose);
  const demoIsolatedNet = parsedNetworks.get('demo_isolated');
  assert.ok(demoIsolatedNet, 'networks.demo_isolated 블록이 존재해야 한다');
  assert.equal(demoIsolatedNet.driver, 'bridge');
  const bridgeName = demoIsolatedNet.driverOpts['com.docker.network.bridge.name'];
  assert.equal(bridgeName, 'br-gonstock03');
  assert.ok(Buffer.byteLength(bridgeName!, 'utf8') <= 15);
  assert.equal(demoIsolatedNet.driverOpts['com.docker.network.bridge.enable_ip_masquerade'], 'false');
  assert.equal(demoIsolatedNet.driverOpts['com.docker.network.bridge.enable_icc'], 'false');

  // 주석·키 순서(driver_opts가 driver보다 앞)·4칸 들여쓰기·단일따옴표/무따옴표 변형에도 동일하게 파싱되는지 검증
  for (const variantCompose of [
    [
      'networks:',
      '  # 최상위 네트워크 주석',
      '  demo_isolated: # 인라인 주석',
      '    driver_opts:',
      '      # 브리지 인터페이스명 먼저 선언',
      '      com.docker.network.bridge.enable_icc: "false"',
      "      com.docker.network.bridge.name: 'br-gonstock03' # 13바이트 고정",
      '      com.docker.network.bridge.enable_ip_masquerade: false',
      '    # driver가 driver_opts 뒤에 위치',
      '    driver: bridge',
    ].join('\n'),
    [
      'networks:',
      '    other_net:',
      '        driver: bridge',
      '    demo_isolated:',
      '        driver_opts:',
      '            com.docker.network.bridge.name: br-gonstock03',
      '            com.docker.network.bridge.enable_ip_masquerade: "false"',
      '            com.docker.network.bridge.enable_icc: "false"',
      '        driver: "bridge"',
    ].join('\n'),
  ]) {
    const netMap = parseComposeNetworks(variantCompose);
    const parsedDemo = netMap.get('demo_isolated');
    assert.ok(parsedDemo);
    assert.equal(parsedDemo.driver, 'bridge');
    assert.equal(parsedDemo.driverOpts['com.docker.network.bridge.name'], 'br-gonstock03');
    assert.equal(parsedDemo.driverOpts['com.docker.network.bridge.enable_ip_masquerade'], 'false');
    assert.equal(parsedDemo.driverOpts['com.docker.network.bridge.enable_icc'], 'false');
  }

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

  const sandbox = createIsolatedSiblingSandbox('gon-docker-preflight-r2-');
  const root = sandbox.fixtureRoot;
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
    sandbox.cleanup();
  }
});

test('6. [B1-a · M3 · m1] container-preflight.ts 보호 경로 조회 예외 구분 · 역방향 조상/하위 서브마운트 차단 · Phase 1 미존재 중첩 선차단 · Phase 2 롤백 inode 대조 · 비승인/익명 볼륨 차단', () => {
  const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const sandbox = createIsolatedSiblingSandbox('gon-docker-preflight-r3-');
  const root = sandbox.fixtureRoot;
  const chmodRestoreDirs: string[] = [];

  try {
    const rootStat = lstatSync(root);
    const curUid = rootStat.uid;
    const curGid = rootStat.gid;

    // (6-a) [B1-a] 보호 경로 조회 시 ENOENT/ENOTDIR만 미존재로 통과하고 EACCES/EPERM/EIO는 즉시 PREFLIGHT_PROTECTED_PATH_PROBE_FAILED로 Fail-Closed 중단!
    const probeRepo = join(root, 'probe-repo');
    mkdirSync(probeRepo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(probeRepo, 'docker-compose.yml'));
    const isolatedHome = join(root, 'isolated-home');
    mkdirSync(isolatedHome, { mode: 0o700 });
    // ENOTDIR 시뮬레이션: .local 경로에 디렉터리 대신 일반 파일을 두어 하위 경로 조회가 ENOTDIR을 반환하게 함
    writeFileSync(join(isolatedHome, '.local'), 'not-a-directory', { mode: 0o600 });

    for (const errCode of ['EACCES', 'EPERM', 'EIO'] as const) {
      const makeErrno = () => {
        const e = new Error(`simulated ${errCode}`) as NodeJS.ErrnoException;
        e.code = errCode;
        return e;
      };
      for (const hook of [
        {
          lstatBigInt: (p: string) => {
            if (p.startsWith(isolatedHome)) throw makeErrno();
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        },
        {
          statBigInt: (p: string) => {
            if (p.startsWith(isolatedHome)) throw makeErrno();
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        },
        {
          realpath: (p: string) => {
            if (p.startsWith(isolatedHome)) throw makeErrno();
            return p;
          },
        },
      ]) {
        assert.throws(
          () =>
            runContainerPreflight({
              repoDir: probeRepo,
              prepare: true,
              env: { HOME: isolatedHome },
              expectedUid: curUid,
              expectedGid: curGid,
              getUid: () => curUid,
              getGid: () => curGid,
              protectedPathFsProbeForTest: hook,
            }),
          (err: unknown) =>
            err instanceof ContainerPreflightError &&
            err.code === 'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
          `보호 경로 조회 중 ${errCode} 발생 시 PREFLIGHT_PROTECTED_PATH_PROBE_FAILED여야 한다`,
        );
        assert.equal(existsSync(join(probeRepo, 'data')), false);
      }
    }

    // 실제 OS 파일시스템 권한(0o000) EACCES 테스트(비루트 실행 시) 및 ENOTDIR 통과 확인
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedHomeParent = join(root, 'locked-home-parent');
      const lockedHome = join(lockedHomeParent, 'gon');
      mkdirSync(join(lockedHome, '.local', 'share'), { recursive: true, mode: 0o700 });
      chmodSync(lockedHomeParent, 0o000);
      chmodRestoreDirs.push(lockedHomeParent);

      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: probeRepo,
            prepare: true,
            env: { HOME: lockedHome },
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerPreflightError &&
          err.code === 'PREFLIGHT_PROTECTED_PATH_PROBE_FAILED',
      );
      chmodSync(lockedHomeParent, 0o700);
    }

    // ENOENT / ENOTDIR만 있는 경우 미존재로 간주하여 정상 통과
    const probeOkRes = runContainerPreflight({
      repoDir: probeRepo,
      prepare: true,
      env: { HOME: isolatedHome },
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    assert.equal(probeOkRes.createdDirs.length, 5);

    // (6-b) [B1-a] 역방향 조상 inode 검증: 후보 바인드 디렉터리가 실존 보호 경로의 물리적 상위 디렉터리(dev, ino 일치)인 경우 차단!
    const fakeHomeWithLive = join(root, 'home-with-live');
    const liveProtectedDir = join(fakeHomeWithLive, '.local', 'share', 'gon-stock03', 'data');
    mkdirSync(liveProtectedDir, { recursive: true, mode: 0o700 });
    const liveProtectedParent = dirname(liveProtectedDir); // .../.local/share/gon-stock03
    const parentKernelStat = lstatSync(liveProtectedParent, { bigint: true });

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: probeRepo,
          prepare: false,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          statIdentityForTest: (p) => {
            if (p === join(probeRepo, 'data', 'ledger')) {
              return { dev: parentKernelStat.dev, ino: parentKernelStat.ino };
            }
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_LIVE_PATH_OVERLAP',
    );

    // (6-c) [B1-a] 하위 경계 검사: 후보 바인드 디렉터리 내부 하위 항목이 보호 (dev, ino), 다른 파일시스템(st.dev !== parentDev 서브마운트), 심볼릭 링크, 탐색 깊이 상한 초과 시 차단!
    const subCheckChildDir = join(probeRepo, 'data', 'ai-alpha', 'nested-sub');
    mkdirSync(subCheckChildDir, { mode: 0o700 });
    const liveKernelStat = lstatSync(liveProtectedDir, { bigint: true });

    // 하위 항목이 보호 경로의 (dev, ino)와 일치
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: probeRepo,
          prepare: false,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          statIdentityForTest: (p) => {
            if (p === subCheckChildDir) {
              return { dev: liveKernelStat.dev, ino: liveKernelStat.ino };
            }
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_LIVE_PATH_OVERLAP',
    );

    // 하위 항목이 다른 파일시스템(st.dev !== parentDev 서브마운트 경계)
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: probeRepo,
          prepare: false,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          statIdentityForTest: (p) => {
            const st = lstatSync(p, { bigint: true });
            if (p === subCheckChildDir) {
              return { dev: st.dev + 999n, ino: st.ino };
            }
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_SUBMOUNT_FORBIDDEN',
    );

    // 하위 탐색 깊이 상한 초과
    const deepLeaf = join(subCheckChildDir, 'd2', 'd3');
    mkdirSync(deepLeaf, { recursive: true, mode: 0o700 });
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: probeRepo,
          prepare: false,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          maxSubtreeDepthForTest: 2,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_SUBMOUNT_FORBIDDEN',
    );

    // 하위 심볼릭 링크 거부
    const innerSymlink = join(subCheckChildDir, 'escape-link');
    symlinkSync(root, innerSymlink);
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: probeRepo,
          prepare: false,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_SYMLINK_FORBIDDEN',
    );
    rmSync(subCheckChildDir, { recursive: true, force: true });

    // (6-d) [M3] Phase 1 선행 중첩 검사: 미존재 바인드 소스와 타 서비스 미존재 볼륨 소스의 조상/자손/동일 중첩을 mkdirSync 이전에 차단(디렉터리 생성 0건)!
    const nonExistOverlapRepo = join(root, 'phase1-nonexist-overlap-repo');
    mkdirSync(nonExistOverlapRepo, { mode: 0o700 });
    const multiSvcOverlapCompose = compose.replace(
      '\nnetworks:\n',
      '\n  helper-worker:\n    image: busybox:1.36\n    volumes:\n      - type: bind\n        source: ./data/ledger/sub-worker\n        target: /worker/data\n        bind:\n          create_host_path: false\n\nnetworks:\n',
    );
    writeFileSync(join(nonExistOverlapRepo, 'docker-compose.yml'), multiSvcOverlapCompose, 'utf8');

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: nonExistOverlapRepo,
          prepare: true,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_OVERLAP_OR_ALIAS',
    );
    assert.equal(
      existsSync(join(nonExistOverlapRepo, 'data')),
      false,
      'Phase 1 선행 중첩 차단 시 단 하나의 디렉터리도 생성되면 안 된다',
    );
    assert.equal(existsSync(join(nonExistOverlapRepo, 'volumes')), false);

    // (6-e) [M3] Phase 2 실패 롤백 회귀 테스트 + 롤백 시 생성 시점 (dev, ino) 일치 대조 방어
    const rollbackRepo = join(root, 'phase2-rollback-repo');
    mkdirSync(rollbackRepo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(rollbackRepo, 'docker-compose.yml'));

    // 정렬 순서상 ./data/ai-alpha -> ./data/ledger -> ./data/warehouse -> ./volumes/backups -> ./volumes/state 순으로 생성됨.
    // 4번째(./volumes/backups) 생성 직후 검증 실패를 유도해 앞서 생성된 ./data/* 및 상위 ./data, ./volumes까지 전수 롤백 제거됨을 단언!
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: rollbackRepo,
          prepare: true,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          statIdentityForTest: (p) => {
            if (p === join(rollbackRepo, 'volumes', 'backups')) {
              const ledgerSt = lstatSync(join(rollbackRepo, 'data', 'ledger'), { bigint: true });
              return { dev: ledgerSt.dev, ino: ledgerSt.ino };
            }
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_OVERLAP_OR_ALIAS',
    );
    for (const rolledBackPath of [
      join(rollbackRepo, 'data', 'ai-alpha'),
      join(rollbackRepo, 'data', 'ledger'),
      join(rollbackRepo, 'data', 'warehouse'),
      join(rollbackRepo, 'volumes', 'backups'),
      join(rollbackRepo, 'volumes', 'state'),
      join(rollbackRepo, 'data'),
      join(rollbackRepo, 'volumes'),
    ]) {
      assert.equal(
        existsSync(rolledBackPath),
        false,
        `Phase 2 실패 롤백 후 ${rolledBackPath}가 잔류하면 안 된다`,
      );
    }

    // 롤백 (dev, ino) 대조 방어: 생성 직후 누군가 디렉터리를 다른 inode 디렉터리로 교체한 경우 교체된 디렉터리는 삭제하지 않음!
    const swapGuardRepo = join(root, 'phase2-rollback-inode-guard-repo');
    mkdirSync(swapGuardRepo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(swapGuardRepo, 'docker-compose.yml'));
    const swappedBackupOriginal = join(root, 'swapped-out-ai-alpha-orig');
    let replacementIno = 0n;

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: swapGuardRepo,
          prepare: true,
          env: { HOME: fakeHomeWithLive },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          statIdentityForTest: (p) => {
            if (p === join(swapGuardRepo, 'volumes', 'backups')) {
              const aiAlphaDir = join(swapGuardRepo, 'data', 'ai-alpha');
              renameSync(aiAlphaDir, swappedBackupOriginal);
              mkdirSync(aiAlphaDir, { mode: 0o700 });
              replacementIno = lstatSync(aiAlphaDir, { bigint: true }).ino;
              return { dev: liveKernelStat.dev, ino: liveKernelStat.ino };
            }
            const st = lstatSync(p, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_LIVE_PATH_OVERLAP',
    );
    // inode가 바뀐 ./data/ai-alpha는 rmdirSync 되지 않고 보존되며, 생성 시점 inode가 일치하는 나머지 생성 디렉터리들은 제거됨
    assert.equal(existsSync(join(swapGuardRepo, 'data', 'ai-alpha')), true);
    assert.equal(
      lstatSync(join(swapGuardRepo, 'data', 'ai-alpha'), { bigint: true }).ino,
      replacementIno,
    );
    assert.equal(existsSync(join(swapGuardRepo, 'data', 'ledger')), false);
    assert.equal(existsSync(join(swapGuardRepo, 'data', 'warehouse')), false);
    assert.equal(existsSync(join(swapGuardRepo, 'volumes', 'backups')), false);
    assert.equal(existsSync(join(swapGuardRepo, 'volumes')), false);

    // (6-f) [m1] parseComposeVolumes / parseComposeBindMounts가 type: volume, type: tmpfs, 익명 단축 볼륨(/container/path)도 모두 수집하고
    //       gon-stock03 서비스에 승인된 5대 bind 외 비승인/익명 볼륨이 섞이면 즉시 Fail-Closed 거부!
    const mixedYaml = [
      'services:',
      '  gon-stock03:',
      '    volumes:',
      '      - /app/anonymous-short',
      '      - named_cache:/app/named-short:ro',
      '      - type: volume',
      '        target: /app/long-anon-vol',
      '      - type: tmpfs',
      '        target: /app/long-tmpfs',
    ].join('\n');
    const mixedParsed = parseComposeVolumes(mixedYaml);
    assert.equal(mixedParsed.length, 4);
    assert.deepEqual(
      mixedParsed.map((m) => ({ type: m.type, target: m.target, anonymous: m.anonymous })),
      [
        { type: 'volume', target: '/app/anonymous-short', anonymous: true },
        { type: 'volume', target: '/app/named-short', anonymous: false },
        { type: 'volume', target: '/app/long-anon-vol', anonymous: true },
        { type: 'tmpfs', target: '/app/long-tmpfs', anonymous: true },
      ],
    );

    const rogueVolumeInjections = [
      '      - /app/extra-anon-vol',
      '      - rogue_named_vol:/app/extra-named',
      '      - type: volume\n        source: rogue_vol\n        target: /app/extra-vol',
      '      - type: volume\n        target: /app/anon-long-vol',
      '      - type: tmpfs\n        target: /app/data/ai-alpha/sub',
    ];
    for (let idx = 0; idx < rogueVolumeInjections.length; idx += 1) {
      const rogueRepo = join(root, `rogue-vol-repo-${idx}`);
      mkdirSync(rogueRepo, { mode: 0o700 });
      const injectedCompose = compose.replace(
        '    volumes:\n',
        `    volumes:\n${rogueVolumeInjections[idx]!}\n`,
      );
      writeFileSync(join(rogueRepo, 'docker-compose.yml'), injectedCompose, 'utf8');

      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: rogueRepo,
            prepare: true,
            env: { HOME: fakeHomeWithLive },
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerPreflightError &&
          err.code === 'PREFLIGHT_MISSING_REQUIRED_MOUNTS',
        `비승인/익명 볼륨 주입 케이스 #${idx}가 차단되어야 한다`,
      );
      assert.equal(existsSync(join(rogueRepo, 'data')), false);
    }
  } finally {
    for (const d of chmodRestoreDirs) {
      try {
        chmodSync(d, 0o700);
      } catch {
        // ignore
      }
    }
    sandbox.cleanup();
  }
});

test('7. [PR #539 1R Major 1~5 전수 검증] 동일 dev 하위 bind mount 차단 · DNS 무송신(원본 스파이 0건) · 시작 TMPDIR 상위 경로 차단 · SQLite 세대 일치/락 · Compose 우회 문법 차단', async () => {
  const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const sandbox = createIsolatedSiblingSandbox('gon-docker-pr539-majors-');
  const root = sandbox.fixtureRoot;

  try {
    const rootStat = lstatSync(root);
    const curUid = rootStat.uid;
    const curGid = rootStat.gid;
    const isolatedHome = join(root, 'isolated-home');
    mkdirSync(isolatedHome, { mode: 0o700 });

    // =========================================================================
    // [Major 1] 동일 파일시스템(st.dev 동일) 비순환 하위 bind mount 차단 (호스트 preflight + 컨테이너 5대 타깃 전수)
    // =========================================================================
    const m1Repo = join(root, 'major1-host-submount-repo');
    mkdirSync(m1Repo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(m1Repo, 'docker-compose.yml'));
    runContainerPreflight({
      repoDir: m1Repo,
      prepare: true,
      env: { HOME: isolatedHome },
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    const sameDevSubmountDir = join(m1Repo, 'data', 'ledger', 'same-dev-bind');
    mkdirSync(sameDevSubmountDir, { mode: 0o700 });

    // st.dev는 부모와 100% 동일(259:2)하지만 /proc/self/mountinfo에 별도 mountId(88 !== 36)로 마운트된 비순환 하위 bind mount
    const mockedHostMountInfo = [
      '36 1 259:2 / / rw,relatime - ext4 /dev/nvme0n1p2 rw',
      `88 36 259:2 /var/tmp/some-other-same-fs-dir ${sameDevSubmountDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    ].join('\n');

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: m1Repo,
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          readHostMountInfo: () => mockedHostMountInfo,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_SUBMOUNT_FORBIDDEN',
      '동일 st.dev 비순환 하위 bind mount가 호스트 preflight에서 PREFLIGHT_SUBMOUNT_FORBIDDEN으로 거부되어야 한다',
    );

    // 호스트 /proc/self/mountinfo 읽기 실패 시에도 Fail-Closed 거부
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: m1Repo,
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          readHostMountInfo: () => {
            throw new Error('EACCES /proc/self/mountinfo');
          },
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_SUBMOUNT_FORBIDDEN',
    );

    // 컨테이너 측: RO 2개뿐 아니라 RW 3개(ledger, backups, state) 하위 서브마운트도 동일 dev여도 전수 차단!
    const m1Container = scaffoldContainerTree(join(root, 'major1-container'));
    const baseSafeInfo = buildSafeMountInfo(m1Container.paths);
    for (const rwTarget of [
      m1Container.paths.dataDir,
      m1Container.paths.backupDir,
      m1Container.paths.stateDir,
    ]) {
      const rwSubmountInfo = `${baseSafeInfo}\n98 40 259:2 /home/gon/docker-apps/gon-stock03/extra ${rwTarget}/sub-bind rw,relatime - ext4 /dev/nvme0n1p2 rw`;
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: m1Container.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: m1Container.appRoot,
            expectedUid: m1Container.curUid,
            expectedGid: m1Container.curGid,
            getUid: () => m1Container.curUid,
            getGid: () => m1Container.curGid,
            readMountInfo: () => rwSubmountInfo,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
        `컨테이너 RW 필수 타깃(${rwTarget}) 하위 서브마운트도 거부되어야 한다`,
      );
    }

    // =========================================================================
    // [Major 2] 허용 호스트명(localhost, 127.0.0.1, ::1) 조회 시에도 원본 DNS 리졸버 호출 횟수 0건 보장!
    // =========================================================================
    {
      let origDnsSpyCalls = 0;
      const savedDns = {
        lookup: dns.lookup,
        resolve4: dns.resolve4,
        reverse: dns.reverse,
        lookupService: dns.lookupService,
        setServers: dns.setServers,
        promisesLookup: dnsPromises.lookup,
        promisesResolve4: dnsPromises.resolve4,
        promisesReverse: dnsPromises.reverse,
        promisesLookupService: dnsPromises.lookupService,
        promisesSetServers: dnsPromises.setServers,
        resolverResolve4: dns.Resolver.prototype.resolve4,
        promiseResolverResolve4: dnsPromises.Resolver.prototype.resolve4,
      };

      const bumpSpy = (): never => {
        origDnsSpyCalls += 1;
        throw new Error('ORIGINAL_DNS_RESOLVER_MUST_NEVER_BE_CALLED');
      };

      const spyPromisesLookup = (async () => bumpSpy()) as unknown as typeof dnsPromises.lookup;
      const spyPromisesResolve4 = (async () => bumpSpy()) as unknown as typeof dnsPromises.resolve4;
      dns.lookup = bumpSpy as unknown as typeof dns.lookup;
      dns.resolve4 = bumpSpy as unknown as typeof dns.resolve4;
      dns.reverse = bumpSpy as unknown as typeof dns.reverse;
      dns.lookupService = bumpSpy as unknown as typeof dns.lookupService;
      dns.setServers = bumpSpy as unknown as typeof dns.setServers;
      dnsPromises.lookup = spyPromisesLookup;
      dnsPromises.resolve4 = spyPromisesResolve4;
      dnsPromises.reverse = (async () => bumpSpy()) as unknown as typeof dnsPromises.reverse;
      dnsPromises.lookupService = (async () =>
        bumpSpy()) as unknown as typeof dnsPromises.lookupService;
      dnsPromises.setServers = bumpSpy as unknown as typeof dnsPromises.setServers;
      dns.Resolver.prototype.resolve4 =
        bumpSpy as unknown as typeof dns.Resolver.prototype.resolve4;
      dnsPromises.Resolver.prototype.resolve4 = (async () =>
        bumpSpy()) as unknown as typeof dnsPromises.Resolver.prototype.resolve4;

      try {
        const guard = installDemoOutboundNetworkGuard();
        try {
          const cbLocalhost = await new Promise<{ address: string; family: number }>(
            (resLookup, rejLookup) => {
              dns.lookup('localhost', (err, address, family) => {
                if (err) rejLookup(err);
                else resLookup({ address, family });
              });
            },
          );
          assert.deepEqual(cbLocalhost, { address: '127.0.0.1', family: 4 });

          const cbAllLocalhost = await new Promise<dns.LookupAddress[]>((resLookup, rejLookup) => {
            dns.lookup('localhost', { all: true }, (err, addresses) => {
              if (err) rejLookup(err);
              else resLookup(addresses);
            });
          });
          assert.deepEqual(cbAllLocalhost, [{ address: '127.0.0.1', family: 4 }]);

          const cbV4 = await new Promise<{ address: string; family: number }>(
            (resLookup, rejLookup) => {
              dns.lookup('127.0.0.1', (err, address, family) => {
                if (err) rejLookup(err);
                else resLookup({ address, family });
              });
            },
          );
          assert.deepEqual(cbV4, { address: '127.0.0.1', family: 4 });

          assert.deepEqual(await dnsPromises.lookup('localhost'), {
            address: '127.0.0.1',
            family: 4,
          });
          assert.deepEqual(await dnsPromises.lookup('127.0.0.1'), {
            address: '127.0.0.1',
            family: 4,
          });
          assert.deepEqual(await dnsPromises.lookup('::1'), { address: '::1', family: 6 });

          // 허용 호스트명('localhost', '127.0.0.1')이라도 외부 패킷을 송신하는 resolve* / reverse / Resolver는 원본 호출 없이 즉시 차단!
          for (const allowedHost of ['localhost', '127.0.0.1']) {
            assert.throws(
              () => dns.resolve4(allowedHost, () => {}),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
            await assert.rejects(
              () => dnsPromises.resolve4(allowedHost),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
            assert.throws(
              () => new dns.Resolver().resolve4(allowedHost, () => {}),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
            await assert.rejects(
              () => new dnsPromises.Resolver().resolve4(allowedHost),
              (err: unknown) =>
                err instanceof ContainerBootstrapError &&
                err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
            );
          }
          assert.throws(
            () => dns.reverse('127.0.0.1', () => {}),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          await assert.rejects(
            () => dnsPromises.reverse('127.0.0.1'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => dns.setServers(['1.1.1.1']),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );

          assert.equal(
            origDnsSpyCalls,
            0,
            'DEMO 네트워크 가드 활성 중에는 허용 호스트 조회를 포함해 원본 DNS 리졸버가 단 1회도 호출되면 안 된다',
          );
        } finally {
          guard.restore();
        }
        assert.strictEqual(dns.lookup, bumpSpy);
        assert.strictEqual(dnsPromises.lookup, spyPromisesLookup);
        assert.strictEqual(dnsPromises.resolve4, spyPromisesResolve4);
      } finally {
        dns.lookup = savedDns.lookup;
        dns.resolve4 = savedDns.resolve4;
        dns.reverse = savedDns.reverse;
        dns.lookupService = savedDns.lookupService;
        dns.setServers = savedDns.setServers;
        dnsPromises.lookup = savedDns.promisesLookup;
        dnsPromises.resolve4 = savedDns.promisesResolve4;
        dnsPromises.reverse = savedDns.promisesReverse;
        dnsPromises.lookupService = savedDns.promisesLookupService;
        dnsPromises.setServers = savedDns.promisesSetServers;
        dns.Resolver.prototype.resolve4 = savedDns.resolverResolve4;
        dnsPromises.Resolver.prototype.resolve4 = savedDns.promiseResolverResolve4;
      }
    }

    // =========================================================================
    // [Major 3] 프로세스 시작 시점 TMPDIR이 금지 디렉터리의 상위(조상) 경로인 경우 예외 없이 거부!
    // =========================================================================
    {
      const ancestorTmpParent = join(root, 'major3-startup-ancestor-tmp');
      mkdirSync(ancestorTmpParent, { mode: 0o700 });
      const m3ChildFixture = scaffoldContainerTree(join(ancestorTmpParent, 'nested-container'));
      const startContainerModuleUrl = new URL('../scripts/start-container.ts', import.meta.url)
        .href;
      const probeScript = `
        import { bootstrapContainerEnvironment, ContainerBootstrapError } from ${JSON.stringify(startContainerModuleUrl)};
        try {
          bootstrapContainerEnvironment({
            env: {
              HOME: ${JSON.stringify(m3ChildFixture.homeDir)},
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
            },
            containerRootForTest: ${JSON.stringify(m3ChildFixture.appRoot)},
            expectedUid: ${m3ChildFixture.curUid},
            expectedGid: ${m3ChildFixture.curGid},
            getUid: () => ${m3ChildFixture.curUid},
            getGid: () => ${m3ChildFixture.curGid},
            readMountInfo: () => ${JSON.stringify(buildSafeMountInfo(m3ChildFixture.paths))},
            isContainerRuntime: () => true,
          });
          process.exit(0);
        } catch (err) {
          if (err instanceof ContainerBootstrapError) {
            console.log('BLOCKED_CODE=' + err.code);
            process.exit(42);
          }
          console.error(err);
          process.exit(1);
        }
      `;

      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', probeScript],
        {
          cwd: REPO_ROOT,
          env: {
            PATH: process.env.PATH ?? '',
            ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
            HOME: m3ChildFixture.homeDir,
            TZ: 'Asia/Seoul',
            // 프로세스 시작 시점부터 os.tmpdir()이 appRoot/dataDir의 상위 디렉터리를 가리키도록 설정!
            TMPDIR: ancestorTmpParent,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (c: string) => {
        stdout += c;
      });
      child.stderr.setEncoding('utf8').on('data', (c: string) => {
        stderr += c;
      });
      const exitCode = await new Promise<number | null>((resExit) => {
        child.once('exit', (code) => resExit(code));
      });
      assert.equal(exitCode, 42, `프로세스 시작 TMPDIR 상위 중첩 거부 실패: stderr=${stderr}`);
      assert.match(stdout, /BLOCKED_CODE=CONTAINER_TMPDIR_OVERLAP_FORBIDDEN/);
    }

    // =========================================================================
    // [Major 4] SQLite 검증 사본의 메인 DB + WAL 세대 일치 & 검증↔열기 간 세대 고정·배타 락 검증
    // =========================================================================
    {
      const m4Case = scaffoldContainerTree(join(root, 'major4-generation'));
      const m4Id = randomUUID().toLowerCase();
      const m4CreatedAt = '2026-12-24T05:00:00.000Z';
      writeValidDemoMarkerFile(m4Case.paths.demoMarkerPath, m4Id, m4CreatedAt);
      const m4WsPath = join(m4Case.paths.dataDir, 'workspace.sqlite');
      const m4WalPath = `${m4WsPath}-wal`;

      // (4-1) 메인 DB 복사 직후 신규 -wal 파일이 출현하는 동시 작성자 경합 -> SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER
      createSealedDemoSqliteDb(m4WsPath, m4Id, false, m4CreatedAt);
      rmSync(m4WalPath, { force: true });
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: m4Case.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: m4Case.appRoot,
            expectedUid: m4Case.curUid,
            expectedGid: m4Case.curGid,
            getUid: () => m4Case.curUid,
            getGid: () => m4Case.curGid,
            readMountInfo: () => buildSafeMountInfo(m4Case.paths),
            isContainerRuntime: () => true,
            onAfterMainDbCopyForTest: () => {
              writeFileSync(m4WalPath, Buffer.from('CONCURRENT_NEW_WAL_FRAMES'), { mode: 0o600 });
            },
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
      );
      rmSync(m4WalPath, { force: true });

      // (4-2) 기존 -wal 파일이 존재하는 상태에서 메인 DB 복사 직후 -wal 내용/크기/mtime이 바뀌는 경합 -> SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER
      {
        const openDb = createSealedDemoSqliteDb(join(root, 'wal-template.sqlite'), m4Id, true, m4CreatedAt)!;
        openDb.exec('CREATE TABLE t_gen (x INT); INSERT INTO t_gen VALUES (1);');
        const mainSnap = readFileSync(join(root, 'wal-template.sqlite'));
        const walSnap = readFileSync(join(root, 'wal-template.sqlite-wal'));
        openDb.close();
        writeFileSync(m4WsPath, mainSnap, { mode: 0o600 });
        writeFileSync(m4WalPath, walSnap, { mode: 0o600 });
        chmodSync(m4WsPath, 0o600);
        chmodSync(m4WalPath, 0o600);
      }

      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: m4Case.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: m4Case.appRoot,
            expectedUid: m4Case.curUid,
            expectedGid: m4Case.curGid,
            getUid: () => m4Case.curUid,
            getGid: () => m4Case.curGid,
            readMountInfo: () => buildSafeMountInfo(m4Case.paths),
            isContainerRuntime: () => true,
            onAfterMainDbCopyForTest: () => {
              const future = new Date(Date.now() + 5_000);
              utimesSync(m4WalPath, future, future);
            },
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
      );

      // (4-3) 임시 사본 검증 통과 후 ~ 실제 Store 열기 직전(onBeforeServerStoreOpenForTest) 원본 세대 변이 발생 시 차단 & 부트스트랩 락 정리!
      await withCleanProcessDemoEnv(async () => {
        const [p1, p2] = await reserveDistinctPortPair();
        await assert.rejects(
          () =>
            startContainerServerInProcess({
              env: {
                HOME: m4Case.homeDir,
                HOST: '0.0.0.0',
                STOCK_CONTAINER_BIND: '1',
                STOCK_PORT: String(p1),
                STOCK_COMPAT_PORT: String(p2),
              },
              containerRootForTest: m4Case.appRoot,
              expectedUid: m4Case.curUid,
              expectedGid: m4Case.curGid,
              getUid: () => m4Case.curUid,
              getGid: () => m4Case.curGid,
              readMountInfo: () => buildSafeMountInfo(m4Case.paths),
              isContainerRuntime: () => true,
              registerProcessSignals: false,
              exitOnSignal: false,
              silent: true,
              onBeforeServerStoreOpenForTest: () => {
                const future = new Date(Date.now() + 10_000);
                utimesSync(m4WsPath, future, future);
              },
            }),
          (err: unknown) =>
            err instanceof ContainerBootstrapError &&
            err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
        );
        // 실패 직후에도 커널 배타 락이 100% 해제되어 누수 없이 즉시 재획득 가능해야 한다
        const probeLockAfterFail = acquireExclusiveContainerBootstrapLock(
          m4Case.paths.stateDir,
          m4Case.curUid,
          m4Case.curGid,
        );
        assert.equal(
          probeLockAfterFail.lockPath,
          join(m4Case.paths.stateDir, CONTAINER_BOOTSTRAP_LOCK_FILENAME),
        );
        probeLockAfterFail.release();
      });
    }

    // =========================================================================
    // [Major 5] 인라인 volumes: [...], YAML 앵커/별칭/머지(&/*/<<:), 타 서비스 volumes_from, top-level volumes driver_opts.device 4종 전수 차단!
    // =========================================================================
    const unsupportedComposeCases: ReadonlyArray<{ name: string; yaml: string }> = [
      {
        name: '인라인 배열 volumes: [...]',
        yaml: compose.replace(
          / {4}volumes:\r?\n(?: {6}.*\r?\n)+?(?= {4}healthcheck:)/,
          '    volumes: ["./data/ledger:/app/data/ledger"]\n',
        ),
      },
      {
        name: 'YAML 앵커(&) 및 별칭(*) / 머지(<<:)',
        yaml: `x-shared-vol: &shared_vol\n  type: bind\n  source: ./data/ledger\n  target: /app/data/ledger\n${compose.replace(
          '      - type: bind\n        source: ./data/ledger\n        target: /app/data/ledger',
          '      - <<: *shared_vol',
        )}`,
      },
      {
        name: '타 서비스 volumes_from 간접 볼륨 상속',
        yaml: compose.replace(
          '\nnetworks:\n',
          '\n  sneaky-helper:\n    image: busybox:1.36\n    volumes_from:\n      - gon-stock03\n\nnetworks:\n',
        ),
      },
      {
        name: 'top-level volumes driver_opts.device 호스트 경로 바인드',
        yaml: `${compose}\nvolumes:\n  sneaky_live_bind:\n    driver: local\n    driver_opts:\n      type: none\n      o: bind\n      device: /home/gon/.local/share/gon-stock03/data\n`,
      },
    ];

    for (let idx = 0; idx < unsupportedComposeCases.length; idx += 1) {
      const c = unsupportedComposeCases[idx]!;
      const badComposeRepo = join(root, `major5-bad-compose-${idx}`);
      mkdirSync(badComposeRepo, { mode: 0o700 });
      writeFileSync(join(badComposeRepo, 'docker-compose.yml'), c.yaml, 'utf8');

      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: badComposeRepo,
            prepare: true,
            env: { HOME: isolatedHome },
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerPreflightError &&
          err.code === 'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        `[Major 5] '${c.name}' 케이스가 Phase 1에서 PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX로 차단되어야 한다`,
      );
      assert.equal(
        existsSync(join(badComposeRepo, 'data')),
        false,
        `[Major 5] '${c.name}' 차단 시 디렉터리가 생성되면 안 된다`,
      );
      assert.equal(existsSync(join(badComposeRepo, 'volumes')), false);
    }

    // =========================================================================
    // [R2 Major 1] Phase 2 최선두 커널 배타 락(container-bootstrap.lock.sqlite):
    //   - 최초 빈 원장 초기화 경로 & 기존 원장 재기동 경로 양쪽 모두 락 경합 시 CONTAINER_BOOTSTRAP_LOCK_HELD 거부
    //   - 타 프로세스 SIGKILL 시에도 커널이 자동 회수(stale 0%)하여 이후 정상 기동
    //   - Phase 2 내부 실패 시에도 락·트랜잭션·FD 누수 0건
    // =========================================================================
    {
      const r2LockCase = scaffoldContainerTree(join(root, 'r2-major1-kernel-lock'));
      const startContainerModuleUrl = new URL('../scripts/start-container.ts', import.meta.url)
        .href;

      // (1) 최초 빈 원장 초기화 경로: 별도 자식 프로세스가 커널 배타 락을 보유한 상태에서 부트스트랩 시도 -> CONTAINER_BOOTSTRAP_LOCK_HELD & 초기화 미실행(파일 0개)!
      const holderScript = `
        import { acquireExclusiveContainerBootstrapLock } from ${JSON.stringify(startContainerModuleUrl)};
        const lock = acquireExclusiveContainerBootstrapLock(
          ${JSON.stringify(r2LockCase.paths.stateDir)},
          ${r2LockCase.curUid},
          ${r2LockCase.curGid},
        );
        process.stdout.write('KERNEL_LOCK_HELD\\n');
        setInterval(() => {}, 10_000);
        void lock;
      `;
      const holderChild = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', holderScript],
        {
          cwd: REPO_ROOT,
          env: {
            PATH: process.env.PATH ?? '',
            ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}),
            HOME: r2LockCase.homeDir,
            TMPDIR: sandbox.verifyTmpDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      try {
        await new Promise<void>((resReady, rejReady) => {
          let buf = '';
          holderChild.stdout.setEncoding('utf8').on('data', (chunk: string) => {
            buf += chunk;
            if (buf.includes('KERNEL_LOCK_HELD')) resReady();
          });
          holderChild.once('exit', (code) =>
            rejReady(new Error(`락 보유 자식 조기 종료: code=${code}`)),
          );
        });

        assert.throws(
          () =>
            bootstrapContainerEnvironment({
              env: { HOME: r2LockCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
              containerRootForTest: r2LockCase.appRoot,
              expectedUid: r2LockCase.curUid,
              expectedGid: r2LockCase.curGid,
              getUid: () => r2LockCase.curUid,
              getGid: () => r2LockCase.curGid,
              readMountInfo: () => buildSafeMountInfo(r2LockCase.paths),
              isContainerRuntime: () => true,
            }),
          (err: unknown) =>
            err instanceof ContainerBootstrapError &&
            err.code === 'CONTAINER_BOOTSTRAP_LOCK_HELD',
          '최초 원장 초기화 경로도 커널 락 보유 중에는 Phase 2 진입 직전 CONTAINER_BOOTSTRAP_LOCK_HELD로 거부되어야 한다',
        );
        // Phase 2 최선두에서 차단되었으므로 account-leases, workspace.sqlite, DEMO 마커가 단 1개도 생성되면 안 됨!
        assert.equal(existsSync(r2LockCase.paths.accountLeaseDir), false);
        assert.equal(existsSync(join(r2LockCase.paths.dataDir, 'workspace.sqlite')), false);
        assert.equal(existsSync(r2LockCase.paths.demoMarkerPath), false);

        await withCleanProcessDemoEnv(async () => {
          const [p1, p2] = await reserveDistinctPortPair();
          await assert.rejects(
            () =>
              startContainerServerInProcess({
                env: {
                  HOME: r2LockCase.homeDir,
                  HOST: '0.0.0.0',
                  STOCK_CONTAINER_BIND: '1',
                  STOCK_PORT: String(p1),
                  STOCK_COMPAT_PORT: String(p2),
                },
                containerRootForTest: r2LockCase.appRoot,
                expectedUid: r2LockCase.curUid,
                expectedGid: r2LockCase.curGid,
                getUid: () => r2LockCase.curUid,
                getGid: () => r2LockCase.curGid,
                readMountInfo: () => buildSafeMountInfo(r2LockCase.paths),
                isContainerRuntime: () => true,
                registerProcessSignals: false,
                exitOnSignal: false,
                silent: true,
              }),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'CONTAINER_BOOTSTRAP_LOCK_HELD',
          );
        });

        // (2) 락 보유 프로세스가 SIGKILL로 비정상 강제 종료되어도 OS 커널이 파일 잠금을 즉시 회수(stale 0%)!
        const killExit = new Promise<void>((resKill) => {
          holderChild.once('exit', () => resKill());
        });
        holderChild.kill('SIGKILL');
        await killExit;
      } finally {
        if (holderChild.exitCode === null) {
          holderChild.kill('SIGKILL');
        }
      }

      // (3) SIGKILL 직후 별도 stale 파일 삭제 없이도 최초 원장 초기화 + 서버 기동 정상 성공!
      await withCleanProcessDemoEnv(async () => {
        const [p1, p2] = await reserveDistinctPortPair();
        const firstHandle = await startContainerServerInProcess({
          env: {
            HOME: r2LockCase.homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: String(p1),
            STOCK_COMPAT_PORT: String(p2),
          },
          containerRootForTest: r2LockCase.appRoot,
          expectedUid: r2LockCase.curUid,
          expectedGid: r2LockCase.curGid,
          getUid: () => r2LockCase.curUid,
          getGid: () => r2LockCase.curGid,
          readMountInfo: () => buildSafeMountInfo(r2LockCase.paths),
          isContainerRuntime: () => true,
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        });
        try {
          const r = await fetch(`http://127.0.0.1:${p1}/api/readyz`);
          assert.equal(r.status, 200);
        } finally {
          await firstHandle.stop();
        }
      });

      // (4) 기존 원장 재기동 경로: Phase 2 내부 예외 발생 시 락 누수 0건 확인 후, 락 보유 중 재기동 거부 -> 락 해제 후 정상 재기동 확인!
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: { HOME: r2LockCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
            containerRootForTest: r2LockCase.appRoot,
            expectedUid: r2LockCase.curUid,
            expectedGid: r2LockCase.curGid,
            getUid: () => r2LockCase.curUid,
            getGid: () => r2LockCase.curGid,
            readMountInfo: () => buildSafeMountInfo(r2LockCase.paths),
            isContainerRuntime: () => true,
            onDuringPhase2UnderLockForTest: () => {
              throw new Error('SIMULATED_PHASE2_MID_FAILURE');
            },
          }),
        /SIMULATED_PHASE2_MID_FAILURE/,
      );

      // 위 실패에서 lock.release()가 finally로 실행되었으므로 즉시 배타 락 획득 가능(누수 0건)
      const heldOnExisting = acquireExclusiveContainerBootstrapLock(
        r2LockCase.paths.stateDir,
        r2LockCase.curUid,
        r2LockCase.curGid,
      );
      try {
        assert.throws(
          () =>
            bootstrapContainerEnvironment({
              env: { HOME: r2LockCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
              containerRootForTest: r2LockCase.appRoot,
              expectedUid: r2LockCase.curUid,
              expectedGid: r2LockCase.curGid,
              getUid: () => r2LockCase.curUid,
              getGid: () => r2LockCase.curGid,
              readMountInfo: () => buildSafeMountInfo(r2LockCase.paths),
              isContainerRuntime: () => true,
            }),
          (err: unknown) =>
            err instanceof ContainerBootstrapError &&
            err.code === 'CONTAINER_BOOTSTRAP_LOCK_HELD',
          '기존 원장 재기동 경로에서도 커널 배타 락 보유 중 CONTAINER_BOOTSTRAP_LOCK_HELD로 거부되어야 한다',
        );
      } finally {
        heldOnExisting.release();
      }

      // 락 해제 직후 기존 원장 재기동 정상 성공!
      await withCleanProcessDemoEnv(async () => {
        const [p1, p2] = await reserveDistinctPortPair();
        const secondHandle = await startContainerServerInProcess({
          env: {
            HOME: r2LockCase.homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: String(p1),
            STOCK_COMPAT_PORT: String(p2),
          },
          containerRootForTest: r2LockCase.appRoot,
          expectedUid: r2LockCase.curUid,
          expectedGid: r2LockCase.curGid,
          getUid: () => r2LockCase.curUid,
          getGid: () => r2LockCase.curGid,
          readMountInfo: () => buildSafeMountInfo(r2LockCase.paths),
          isContainerRuntime: () => true,
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        });
        try {
          const r = await fetch(`http://127.0.0.1:${p1}/api/readyz`);
          assert.equal(r.status, 200);
        } finally {
          await secondHandle.stop();
        }
      });
    }

    // =========================================================================
    // [R2 Major 2] 인용된 YAML 매핑 키('volumes':, "volumes":, 'volumes_from':, "volumes_from":, 최상위 'volumes':, 'other-svc': 등) 전수 차단!
    // =========================================================================
    const quotedKeyComposeCases: ReadonlyArray<{ name: string; yaml: string }> = [
      {
        name: "타 서비스 단일 따옴표 'volumes':",
        yaml: compose.replace(
          '\nnetworks:\n',
          "\n  quoted-helper:\n    image: busybox:1.36\n    'volumes':\n      - /:/host_root\n\nnetworks:\n",
        ),
      },
      {
        name: '타 서비스 이중 따옴표 "volumes":',
        yaml: compose.replace(
          '\nnetworks:\n',
          '\n  quoted-helper:\n    image: busybox:1.36\n    "volumes":\n      - /:/host_root\n\nnetworks:\n',
        ),
      },
      {
        name: "타 서비스 단일 따옴표 'volumes_from':",
        yaml: compose.replace(
          '\nnetworks:\n',
          "\n  quoted-helper:\n    image: busybox:1.36\n    'volumes_from':\n      - gon-stock03\n\nnetworks:\n",
        ),
      },
      {
        name: '타 서비스 이중 따옴표 "volumes_from":',
        yaml: compose.replace(
          '\nnetworks:\n',
          '\n  quoted-helper:\n    image: busybox:1.36\n    "volumes_from":\n      - gon-stock03\n\nnetworks:\n',
        ),
      },
      {
        name: "인용된 서비스 키 'other-svc':",
        yaml: compose.replace(
          '\nnetworks:\n',
          "\n  'other-svc':\n    image: busybox:1.36\n    volumes:\n      - /:/host_root\n\nnetworks:\n",
        ),
      },
      {
        name: "최상위 단일 따옴표 'volumes':",
        yaml: `${compose}\n'volumes':\n  sneaky_bind:\n    driver: local\n`,
      },
      {
        name: '최상위 이중 따옴표 "volumes":',
        yaml: `${compose}\n"volumes":\n  sneaky_bind:\n    driver: local\n`,
      },
      {
        name: "볼륨 항목 내부 인용 키 - 'type': bind",
        yaml: compose.replace('      - type: bind', "      - 'type': bind"),
      },
    ];

    for (let idx = 0; idx < quotedKeyComposeCases.length; idx += 1) {
      const qc = quotedKeyComposeCases[idx]!;
      const qRepo = join(root, `r2-major2-quoted-key-${idx}`);
      mkdirSync(qRepo, { mode: 0o700 });
      writeFileSync(join(qRepo, 'docker-compose.yml'), qc.yaml, 'utf8');

      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: qRepo,
            prepare: true,
            env: { HOME: isolatedHome },
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerPreflightError &&
          err.code === 'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
        `[R2 Major 2] '${qc.name}' 인용 YAML 키가 PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX로 차단되어야 한다`,
      );
      assert.equal(existsSync(join(qRepo, 'data')), false);
      assert.equal(existsSync(join(qRepo, 'volumes')), false);
    }

    // =========================================================================
    // [R3·R4 Track A 조건 회귀 검증]
    //   1) [R3·R4 Major 1] initializeFreshDemoLedgerWithOrigin 격리 0700 임시 디렉터리 초기화 + 단일 O_EXCL 커밋:
    //      마커 O_EXCL 충돌 시 본인이 생성한 workspace.sqlite만 (dev,ino) 대조 후 정리하고,
    //      제3자가 둔 마커 파일 및 사이드카(workspace.sqlite-wal 등)는 삭제·권한(mode) 변경 없이 100% 보존됨!
    //   2) [R3 Major 2 · R4 Minor 1] 보조 서비스 비허용 속성(env_file:), 매핑 값 YAML 태그(image: !custom foo),
    //      공백 분리 비특정 YAML 태그(image: ! foo), 목록 블록 스칼라(- |) 차단
    //   3) [R3 Minor 1 · R4 Minor 2] 커널 락 초기 lstatSync 부모 경로 접근 예외(EACCES 등) 포함
    //      비경합 I/O·권한/손상 오류 시 CONTAINER_BOOTSTRAP_LOCK_IO_ERROR 분리 보고
    // =========================================================================
    {
      // (1) [R3·R4 Major 1] 마커 O_EXCL 충돌 시 제3자 마커 + 제3자 사이드카(workspace.sqlite-wal, mode 0o640)가 삭제·권한 변경 없이 100% 보존됨!
      const r3InitDir = join(root, 'r3-major1-safe-rollback');
      mkdirSync(r3InitDir, { mode: 0o700 });
      const r3WsPath = join(r3InitDir, 'workspace.sqlite');
      const r3ThirdPartyWalPath = `${r3WsPath}-wal`;
      const r3ThirdPartyJournalPath = `${r3WsPath}-journal`;
      const r3MarkerPath = join(r3InitDir, DEMO_LEDGER_MARKER_FILENAME);
      const thirdPartyMarkerContent = '{"thirdParty":true}\n';
      const thirdPartyWalContent = 'THIRD_PARTY_EXTERNAL_WAL_BYTES_DO_NOT_TOUCH';
      const thirdPartyJournalContent = 'THIRD_PARTY_EXTERNAL_JOURNAL_BYTES_DO_NOT_TOUCH';

      writeFileSync(r3ThirdPartyWalPath, thirdPartyWalContent, { mode: 0o640 });
      chmodSync(r3ThirdPartyWalPath, 0o640);
      const thirdPartyWalBefore = lstatSync(r3ThirdPartyWalPath, { bigint: true });

      let thirdPartyMarkerIno = 0n;
      let thirdPartyJournalBeforeIno = 0n;

      assert.throws(
        () =>
          initializeFreshDemoLedgerWithOrigin(r3WsPath, r3MarkerPath, () => {
            writeFileSync(r3ThirdPartyJournalPath, thirdPartyJournalContent, { mode: 0o644 });
            chmodSync(r3ThirdPartyJournalPath, 0o644);
            thirdPartyJournalBeforeIno = lstatSync(r3ThirdPartyJournalPath, { bigint: true }).ino;
            writeFileSync(r3MarkerPath, thirdPartyMarkerContent, { mode: 0o600 });
            thirdPartyMarkerIno = lstatSync(r3MarkerPath, { bigint: true }).ino;
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
      );
      assert.equal(
        existsSync(r3MarkerPath),
        true,
        'O_EXCL 시점에 이미 존재하던 제3자 마커 파일은 롤백에서 삭제되면 절대 안 된다',
      );
      assert.equal(readFileSync(r3MarkerPath, 'utf8'), thirdPartyMarkerContent);
      assert.equal(lstatSync(r3MarkerPath, { bigint: true }).ino, thirdPartyMarkerIno);

      // 제3자 사이드카(사전 존재 -wal 및 도중 생성된 -journal) 모두 삭제·내용 변이·mode(0o640 / 0o644) 변경 0건 단언!
      assert.equal(
        existsSync(r3ThirdPartyWalPath),
        true,
        'ledgerDir에 제3자가 둔 workspace.sqlite-wal 사이드카가 롤백 중 삭제되면 절대 안 된다',
      );
      const thirdPartyWalAfter = lstatSync(r3ThirdPartyWalPath, { bigint: true });
      assert.equal(thirdPartyWalAfter.ino, thirdPartyWalBefore.ino);
      assert.equal(Number(thirdPartyWalAfter.mode & 0o777n), 0o640);
      assert.equal(readFileSync(r3ThirdPartyWalPath, 'utf8'), thirdPartyWalContent);

      assert.equal(
        existsSync(r3ThirdPartyJournalPath),
        true,
        'ledgerDir에 제3자가 둔 workspace.sqlite-journal 사이드카가 롤백 중 삭제되면 절대 안 된다',
      );
      const thirdPartyJournalAfter = lstatSync(r3ThirdPartyJournalPath, { bigint: true });
      assert.equal(thirdPartyJournalAfter.ino, thirdPartyJournalBeforeIno);
      assert.equal(Number(thirdPartyJournalAfter.mode & 0o777n), 0o644);
      assert.equal(readFileSync(r3ThirdPartyJournalPath, 'utf8'), thirdPartyJournalContent);

      assert.equal(
        existsSync(r3WsPath),
        false,
        '자신이 단일 O_EXCL로 커밋했던 workspace.sqlite는 (dev, ino) 대조 후 정리되어야 한다',
      );

      // 추가: 기존 제3자 workspace.sqlite(0o640)가 이미 존재해 DB O_EXCL 커밋이 즉시 거부될 때도 기존 DB·사이드카 모두 무변조 보존!
      const preExistingDbContent = 'THIRD_PARTY_EXISTING_SQLITE_BYTES';
      writeFileSync(r3WsPath, preExistingDbContent, { mode: 0o640 });
      chmodSync(r3WsPath, 0o640);
      const preExistingDbStat = lstatSync(r3WsPath, { bigint: true });
      rmSync(r3MarkerPath, { force: true });

      assert.throws(
        () => initializeFreshDemoLedgerWithOrigin(r3WsPath, r3MarkerPath),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
      );
      const postDbStat = lstatSync(r3WsPath, { bigint: true });
      assert.equal(postDbStat.ino, preExistingDbStat.ino);
      assert.equal(Number(postDbStat.mode & 0o777n), 0o640);
      assert.equal(readFileSync(r3WsPath, 'utf8'), preExistingDbContent);
      assert.equal(Number(lstatSync(r3ThirdPartyWalPath, { bigint: true }).mode & 0o777n), 0o640);
      assert.equal(existsSync(r3MarkerPath), false);

      // (2) [R3 Major 2 · R4 Minor 1] ALLOWED_COMPOSE_SERVICE_KEYS 외 보조 서비스 env_file:, 일반 매핑 값 태그(:\s+!), 공백 분리 비특정 태그(! foo), 목록 항목 블록 스칼라(- |) 차단
      const r3SyntaxCases: ReadonlyArray<{ name: string; yaml: string }> = [
        {
          name: '보조 서비스 비허용 속성 env_file:',
          yaml: compose.replace(
            '\nnetworks:\n',
            '\n  helper-svc:\n    image: busybox:1.36\n    env_file:\n      - ./.env.secret\n\nnetworks:\n',
          ),
        },
        {
          name: '일반 매핑 값 YAML 태그(image: !custom foo)',
          yaml: compose.replace(
            'image: gon-stock03:phase1-demo',
            'image: !custom gon-stock03:phase1-demo',
          ),
        },
        {
          name: '공백 분리 비특정 YAML 태그(image: ! foo)',
          yaml: compose.replace(
            'image: gon-stock03:phase1-demo',
            'image: ! gon-stock03:phase1-demo',
          ),
        },
        {
          name: '목록 항목 블록 스칼라(- |)',
          yaml: compose.replace(
            '      - ALL',
            '      - |\n        ALL',
          ),
        },
      ];

      for (let idx = 0; idx < r3SyntaxCases.length; idx += 1) {
        const sc = r3SyntaxCases[idx]!;
        const scRepo = join(root, `r3-major2-syntax-${idx}`);
        mkdirSync(scRepo, { mode: 0o700 });
        writeFileSync(join(scRepo, 'docker-compose.yml'), sc.yaml, 'utf8');

        assert.throws(
          () =>
            runContainerPreflight({
              repoDir: scRepo,
              prepare: true,
              env: { HOME: isolatedHome },
              expectedUid: curUid,
              expectedGid: curGid,
              getUid: () => curUid,
              getGid: () => curGid,
            }),
          (err: unknown) =>
            err instanceof ContainerPreflightError &&
            err.code === 'PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX',
          `[R3 Major 2 / R4 Minor 1] '${sc.name}' 케이스가 PREFLIGHT_UNSUPPORTED_COMPOSE_SYNTAX로 차단되어야 한다`,
        );
        assert.equal(existsSync(join(scRepo, 'data')), false);
      }

      // (3) [R3 Minor 1 · R4 Minor 2] 비경합 파일시스템/권한/I/O 오류(초기 lstatSync 부모 경로 접근 불가 포함)는 CONTAINER_BOOTSTRAP_LOCK_IO_ERROR로 분리 보고
      const ioErrStateDir = join(root, 'r3-minor1-lock-io-err');
      mkdirSync(ioErrStateDir, { mode: 0o700 });
      writeFileSync(
        join(ioErrStateDir, CONTAINER_BOOTSTRAP_LOCK_FILENAME),
        Buffer.from('NOT_A_VALID_SQLITE_LOCK_HEADER_BYTES_0000'),
        { mode: 0o600 },
      );
      chmodSync(join(ioErrStateDir, CONTAINER_BOOTSTRAP_LOCK_FILENAME), 0o600);
      assert.throws(
        () => acquireExclusiveContainerBootstrapLock(ioErrStateDir, curUid, curGid),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
      );

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const roStateDir = join(root, 'r3-minor1-ro-statedir');
        mkdirSync(roStateDir, { mode: 0o700 });
        chmodSync(roStateDir, 0o500);
        try {
          assert.throws(
            () => acquireExclusiveContainerBootstrapLock(roStateDir, curUid, curGid),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
          );
        } finally {
          chmodSync(roStateDir, 0o700);
        }

        // [R4 Minor 2] 부모 디렉터리 traverse(x) 권한 차단(0o000)으로 인해 초기 lstatSync 자체가 EACCES를 던질 때도 CONTAINER_BOOTSTRAP_LOCK_IO_ERROR로 일관 매핑!
        const noAccessParent = join(root, 'r4-minor2-noaccess-parent');
        const unreachableStateDir = join(noAccessParent, 'state');
        mkdirSync(unreachableStateDir, { recursive: true, mode: 0o700 });
        chmodSync(noAccessParent, 0o000);
        try {
          assert.throws(
            () =>
              lstatSync(join(unreachableStateDir, CONTAINER_BOOTSTRAP_LOCK_FILENAME), {
                throwIfNoEntry: false,
              }),
            (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EACCES',
          );
          assert.throws(
            () => acquireExclusiveContainerBootstrapLock(unreachableStateDir, curUid, curGid),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
          );
        } finally {
          chmodSync(noAccessParent, 0o700);
        }
      }
    }
  } finally {
    sandbox.cleanup();
  }
});
