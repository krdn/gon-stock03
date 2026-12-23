import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

/**
 * 테스트용 컨테이너 고정 디렉터리 트리(`<appRoot>/data/{ledger,ai-alpha,warehouse}`, `<appRoot>/volumes/{backups,state}`)를 `0700`으로 생성한다.
 */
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
    // (1-a) 파일시스템 기반 isContainerRuntime 커널 마커 검증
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

    // (1-b) allowContainerBind 미설정(기본 false) 거부
    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          { NODE_ENV: 'production', HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1', STOCK_PORT: '4304' },
          { strictProductionLoopback: true, isContainerRuntime: () => true },
        ),
      /127\.0\.0\.1/,
    );

    // [Minor 1] STOCK_CONTAINER_BIND 및 HOST 원문 리터럴 정확 일치(앞뒤 공백 포함 시 즉시 거부)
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

    // 커널 마커 불충족·예외 시 거부
    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          { NODE_ENV: 'production', HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1', STOCK_PORT: '4304' },
          {
            strictProductionLoopback: true,
            allowContainerBind: true,
            isContainerRuntime: () => false,
          },
        ),
      /127\.0\.0\.1/,
    );
    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          { NODE_ENV: 'production', HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1', STOCK_PORT: '4304' },
          {
            strictProductionLoopback: true,
            allowContainerBind: true,
            isContainerRuntime: () => {
              throw new Error('mount lookup failed');
            },
          },
        ),
      /127\.0\.0\.1/,
    );

    // 4개 조건 모두 정확 일치 시 허용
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

    await assert.rejects(
      () =>
        startConfiguredServer({
          env: {
            NODE_ENV: 'production',
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: '0',
            STOCK_DB: ':memory:',
          },
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        }),
      /127\.0\.0\.1/,
    );

    // (1-c) 2차 호환 포트 EADDRINUSE 실패 시 1차 0.0.0.0 리스너 및 Store 즉시 롤백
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
      ['KIS_STRATEGY_CONTRACT_FILE', ''],
      ['INFISICAL_TOKEN', secretSentinel],
      ['INFISICAL_CLIENT_SECRET', ''],
      ['INFISICAL_AUTH_FILE', ''],
      ['OPENDART_API_KEY', ''],
      ['OPENDART_API_KEY', secretSentinel],
      ['FRED_API_KEY', ''],
      ['FRED_API_KEY', secretSentinel],
      ['GON_STOCK_ALERT_WEBHOOK_URL', ''],
      ['GON_STOCK_ALERT_WEBHOOK_URL', `https://hooks.example.com/${secretSentinel}`],
      ['STOCK_MORNING_REPORT', '1'],
      ['STOCK_MORNING_REPORT', ''],
      ['STOCK_MORNING_ANALYST_MODEL', 'claude-opus-5-5'],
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
      const formatted = formatSafeContainerStartupError(caught);
      assert.equal(formatted.includes(secretSentinel), false);
      assert.equal(caught.message.includes(secretSentinel), false);
      assert.ok(caught.message.includes(forbiddenKey));
      assert.equal(existsSync(paths.demoMarkerPath), false);
    }

    const homeAuthDir = join(homeDir, '.config', 'gon-stock03');
    mkdirSync(homeAuthDir, { recursive: true, mode: 0o700 });
    const homeAuthFile = join(homeAuthDir, 'infisical-auth.json');
    writeFileSync(homeAuthFile, JSON.stringify({ clientSecret: secretSentinel }), { mode: 0o600 });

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
    rmSync(homeAuthFile, { force: true });

    const xdgConfigDir = join(root, 'xdg-config');
    mkdirSync(join(xdgConfigDir, 'gon-stock03'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(xdgConfigDir, 'gon-stock03', 'infisical-auth.json'),
      JSON.stringify({ clientSecret: secretSentinel }),
      { mode: 0o600 },
    );

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            XDG_CONFIG_HOME: xdgConfigDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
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

test('3. [Blocker 1 · Major 1 · Major 3 · Minor 3] mountinfo 실원장 차단 · DEMO 원장 마커 · CI UID(1001) 격리 · Validate-Before-Mutate 무변조 · 손상 DB 거부', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-storage-'));
  try {
    assert.equal(FIXED_CONTAINER_PATHS.dataDir, '/app/data/ledger');
    assert.equal(FIXED_CONTAINER_PATHS.backupDir, '/app/volumes/backups');
    assert.equal(FIXED_CONTAINER_PATHS.stateDir, '/app/volumes/state');
    assert.equal(FIXED_CONTAINER_PATHS.accountLeaseDir, '/app/volumes/state/account-leases');
    assert.equal(FIXED_CONTAINER_PATHS.aiAlphaDir, '/app/data/ai-alpha');
    assert.equal(FIXED_CONTAINER_PATHS.warehouseDbPath, '/app/data/warehouse/alpha-warehouse.sqlite');

    const { appRoot, homeDir, paths, curUid, curGid } = scaffoldContainerTree(root);
    const safeMountInfo = buildSafeMountInfo(paths);

    // (3-a) [Major 1] 기본 expectedUid=1000 / expectedGid=1000 불변식: UID 1001(GitHub Actions), root(0), GID 1001 거부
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
      assert.equal(existsSync(paths.accountLeaseDir), false);
      assert.equal(existsSync(paths.demoMarkerPath), false);
    }

    // 디스크 디렉터리 소유자 UID 불일치 거부 및 무변조
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: appRoot,
          expectedUid: curUid + 1,
          expectedGid: curGid,
          getUid: () => curUid + 1,
          getGid: () => curGid,
          readMountInfo: () => safeMountInfo,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'CONTAINER_UID_GID_INVALID',
    );
    assert.equal(existsSync(paths.accountLeaseDir), false);

    // (3-b) 경로 오버라이드(STOCK_DB, DATA_DIR, BACKUP_DIR 등) 거부
    for (const overrideEnv of [
      { STOCK_DB: join(paths.dataDir, 'workspace.sqlite') },
      { STOCK_DB: '' },
      { DATA_DIR: paths.dataDir },
      { BACKUP_DIR: paths.backupDir },
      { STOCK_DATA_DIR: join(root, 'other-ledger') },
      { STOCK_BACKUP_DIR: join(root, 'other-backups') },
      { XDG_STATE_HOME: join(root, 'other-state') },
      { STOCK_ACCOUNT_LEASE_DIR: join(root, 'other-leases') },
      { GON_STOCK_ACCOUNT_LEASE_DIR: join(root, 'other-leases') },
      { GON_AI_ALPHA_DIR: join(root, 'other-ai-alpha') },
      { GON_ALPHA_WAREHOUSE_DB_PATH: join(root, 'other-warehouse.sqlite') },
    ]) {
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: {
              HOME: homeDir,
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
              ...overrideEnv,
            },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            readMountInfo: () => safeMountInfo,
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_PATH_OVERRIDE_FORBIDDEN',
      );
    }

    // (3-c) [Blocker 1-1] /proc/self/mountinfo 호스트 실원장·백업 소스 마운트(상위/하위/별도 파티션 포함) 차단 및 무변조
    for (const forbiddenHostRoot of [
      '/home/gon/.local/share/gon-stock03/data',
      '/home/gon/.local/share/gon-stock03/data/subdir',
      '/home/gon/.local/share/gon-stock03',
      '/gon/.local/share/gon-stock03/data',
      '/gon/.local/share/gon-stock03/backups',
      '/srv/gon-stock03/data',
      '/srv/gon-stock03/backups',
      '/home/gon/srv/gon-stock03',
      '/home/gon/.local/state/gon-stock03/backups',
      '/',
    ]) {
      const badMountInfo = [
        '36 1 0:31 / / rw,relatime - overlay overlay rw',
        `40 36 259:2 ${forbiddenHostRoot} ${paths.dataDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
      ].join('\n');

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
        `mountinfo 호스트 경로(${forbiddenHostRoot})가 차단되어야 한다`,
      );
      assert.equal(existsSync(paths.accountLeaseDir), false);
      assert.equal(existsSync(paths.demoMarkerPath), false);
    }

    // (3-d) [Major 3 · Minor 3] 그룹 쓰기 허용(0o770) 및 (dev, ino) 별칭 거부 시 원본 mode·디렉터리 1비트도 무변조 확인
    const permCase = scaffoldContainerTree(join(root, 'perm-770-case'));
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
    assert.equal(
      lstatSync(permCase.paths.backupDir).mode & 0o777,
      0o770,
      '거부된 디렉터리의 권한(0770)이 자동 chmod로 변경되면 절대 안 된다',
    );
    assert.equal(existsSync(permCase.paths.accountLeaseDir), false);
    assert.equal(existsSync(permCase.paths.demoMarkerPath), false);

    // (dev, ino) 중복 별칭 시 하위 디렉터리나 마커가 생성되지 않아야 함
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          readMountInfo: () => safeMountInfo,
          isContainerRuntime: () => true,
          statIdentityForTest: (targetPath) => {
            if (targetPath === paths.dataDir || targetPath === paths.backupDir) {
              return { dev: 1n, ino: 999n };
            }
            const st = lstatSync(targetPath, { bigint: true });
            return { dev: st.dev, ino: st.ino };
          },
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_STORAGE_OVERLAP_OR_ALIAS',
    );
    assert.equal(existsSync(paths.accountLeaseDir), false);
    assert.equal(existsSync(paths.demoMarkerPath), false);

    // (3-e) [Blocker 1-2] 마커 없는 기존 workspace.sqlite 오마운트 즉시 차단 및 DB 바이트 100% 무변조 실증
    const unmarkedCase = scaffoldContainerTree(join(root, 'unmarked-live-db-case'));
    const unmarkedDbPath = join(unmarkedCase.paths.dataDir, 'workspace.sqlite');
    {
      const liveSimDb = new DatabaseSync(unmarkedDbPath);
      liveSimDb.exec('CREATE TABLE live_canary (id INTEGER PRIMARY KEY, note TEXT);');
      liveSimDb.exec("INSERT INTO live_canary (id, note) VALUES (1, 'DO_NOT_TOUCH_LIVE_LEDGER');");
      liveSimDb.close();
      chmodSync(unmarkedDbPath, 0o600);
    }
    const beforeUnmarkedSha = sha256File(unmarkedDbPath);

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: unmarkedCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: unmarkedCase.appRoot,
          expectedUid: unmarkedCase.curUid,
          expectedGid: unmarkedCase.curGid,
          getUid: () => unmarkedCase.curUid,
          getGid: () => unmarkedCase.curGid,
          readMountInfo: () => buildSafeMountInfo(unmarkedCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'DEMO_UNMARKED_EXISTING_DB_FORBIDDEN',
    );
    assert.equal(sha256File(unmarkedDbPath), beforeUnmarkedSha, '오마운트된 기존 DB는 1바이트도 변조되면 안 된다');
    assert.equal(existsSync(`${unmarkedDbPath}-wal`), false);
    assert.equal(existsSync(unmarkedCase.paths.demoMarkerPath), false);
    assert.equal(existsSync(unmarkedCase.paths.accountLeaseDir), false);

    // (3-f) [Major 3] 하드링크(nlink === 2)된 SQLite 파일 거부 및 무변조
    const hardlinkCase = scaffoldContainerTree(join(root, 'hardlink-db-case'));
    const hlDbPath = join(hardlinkCase.paths.dataDir, 'workspace.sqlite');
    {
      const db = new DatabaseSync(hlDbPath);
      db.exec('CREATE TABLE t (x INT);');
      db.close();
      chmodSync(hlDbPath, 0o600);
    }
    writeFileSync(
      hardlinkCase.paths.demoMarkerPath,
      JSON.stringify({
        schema: DEMO_LEDGER_MARKER_SCHEMA,
        mode: 'demo',
        createdAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    chmodSync(hardlinkCase.paths.demoMarkerPath, 0o600);
    const hlSibling = join(root, 'external-hardlink.sqlite');
    linkSync(hlDbPath, hlSibling);
    assert.equal(lstatSync(hlDbPath).nlink, 2);

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: hardlinkCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: hardlinkCase.appRoot,
          expectedUid: hardlinkCase.curUid,
          expectedGid: hardlinkCase.curGid,
          getUid: () => hardlinkCase.curUid,
          getGid: () => hardlinkCase.curGid,
          readMountInfo: () => buildSafeMountInfo(hardlinkCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_STORAGE_HARDLINK_FORBIDDEN',
    );
    assert.equal(existsSync(hardlinkCase.paths.accountLeaseDir), false);

    // (3-g) [Minor 3] 손상된 SQLite 파일(PRAGMA integrity_check 실패) 기동 거부 및 파일 무변조
    const corruptCase = scaffoldContainerTree(join(root, 'corrupt-db-case'));
    const corruptDbPath = join(corruptCase.paths.dataDir, 'workspace.sqlite');
    writeFileSync(corruptDbPath, Buffer.from('NOT_A_VALID_SQLITE_HEADER_CORRUPTED_BYTES_0123456789'), {
      mode: 0o600,
    });
    chmodSync(corruptDbPath, 0o600);
    writeFileSync(
      corruptCase.paths.demoMarkerPath,
      JSON.stringify({
        schema: DEMO_LEDGER_MARKER_SCHEMA,
        mode: 'demo',
        createdAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    chmodSync(corruptCase.paths.demoMarkerPath, 0o600);
    const corruptShaBefore = sha256File(corruptDbPath);

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: { HOME: corruptCase.homeDir, HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1' },
          containerRootForTest: corruptCase.appRoot,
          expectedUid: corruptCase.curUid,
          expectedGid: corruptCase.curGid,
          getUid: () => corruptCase.curUid,
          getGid: () => corruptCase.curGid,
          readMountInfo: () => buildSafeMountInfo(corruptCase.paths),
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_SQLITE_INTEGRITY_FAILED',
    );
    assert.equal(sha256File(corruptDbPath), corruptShaBefore);
    assert.equal(existsSync(corruptCase.paths.accountLeaseDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('4. [Major 2 · Minor 3] DEMO 오프라인 HTTP 핸들러(POST /api/morning/generate 등 503)·프로세스 아웃바운드 이중 봉쇄 및 실제 자식 프로세스 SIGTERM 재기동 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-offline-sigterm-'));
  try {
    // (4-a) 인프로세스 DEMO 오프라인 핸들러 + fetch/http/https 아웃바운드 가드 이중 봉쇄 실증
    const { appRoot, homeDir, paths, curUid, curGid } = scaffoldContainerTree(join(root, 'inproc'));
    const [primaryPort, compatPort] = await reserveDistinctPortPair();

    await withCleanProcessDemoEnv(async () => {
      const origFetch = globalThis.fetch;
      const origHttpReq = http.request;
      const origHttpGet = http.get;
      const origHttpsReq = https.request;
      const origHttpsGet = https.get;
      const externalOutboundObserved: string[] = [];

      // 하위 원본 전송기 위에 스파이를 먼저 씌워, 런처 가드를 뚫고 실제 전송기에 도달하는 비-루프백 호출이 0건임을 계측한다.
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const parsed = new URL(rawUrl);
        if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
          externalOutboundObserved.push(`fetch:${rawUrl}`);
          throw new Error(`Unexpected external fetch: ${rawUrl}`);
        }
        return await origFetch(input, init);
      }) as typeof fetch;

      http.request = ((...args: unknown[]) => {
        const a0 = args[0];
        const target =
          typeof a0 === 'string' || a0 instanceof URL
            ? new URL(String(a0)).hostname
            : String((a0 as { hostname?: string; host?: string } | undefined)?.hostname ?? 'localhost');
        if (!target.startsWith('127.0.0.1') && !target.startsWith('localhost')) {
          externalOutboundObserved.push(`http.request:${target}`);
        }
        return Reflect.apply(origHttpReq, http, args);
      }) as typeof http.request;

      https.request = ((...args: unknown[]) => {
        externalOutboundObserved.push('https.request');
        return Reflect.apply(origHttpsReq, https, args);
      }) as typeof https.request;

      try {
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
          // 1) POST /api/morning/generate 등 외부 네트워크 유발 라우트가 503 DEMO_OFFLINE_ONLY로 즉시 차단됨
          for (const blockedPostPath of [
            '/api/morning/generate',
            '/api/data/etf-pdf/sync',
            '/api/data/master/refresh',
            '/api/autopilot/arm',
            '/api/kis/check',
          ]) {
            const res = await origFetch(`http://127.0.0.1:${primaryPort}${blockedPostPath}`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Origin: `http://127.0.0.1:${primaryPort}`,
                'X-Workbench': 'local',
              },
              body: JSON.stringify({}),
            });
            assert.equal(res.status, 503, `${blockedPostPath}는 DEMO 오프라인에서 503으로 차단되어야 한다`);
            const body = (await res.json()) as { code?: string };
            assert.equal(body.code, 'DEMO_OFFLINE_ONLY');
          }

          const macroRes = await origFetch(
            `http://127.0.0.1:${primaryPort}/api/data/macro-series?from=20260101&to=20261130`,
          );
          assert.equal(macroRes.status, 503);

          // 2) 프로세스 레벨 비-루프백 송신 가드가 fetch / http.request / http.get / https.request / https.get 전부를 봉쇄함
          await assert.rejects(
            () => globalThis.fetch('https://example.com/rss.xml'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => http.request('http://93.184.216.34/feed'),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => http.get({ hostname: 'example.com', port: 80, path: '/' }),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'DEMO_OUTBOUND_NETWORK_FORBIDDEN',
          );
          assert.throws(
            () => https.request('https://openapivts.koreainvestment.com:29443/oauth2/tokenP'),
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

          assert.deepEqual(
            externalOutboundObserved,
            [],
            '하위 네트워크 전송 계층까지 도달한 외부 요청은 정확히 0건이어야 한다',
          );
        } finally {
          await handle.stop();
        }
      } finally {
        globalThis.fetch = origFetch;
        http.request = origHttpReq;
        http.get = origHttpGet;
        https.request = origHttpsReq;
        https.get = origHttpsGet;
      }
    });

    // (4-b) [Minor 3] 실제 자식 Node 프로세스 기동 -> 실제 OS SIGTERM 전달 -> 종료 코드 0 -> 재기동 PRAGMA integrity_check === 'ok' 검증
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

    const cleanChildEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: sigCase.homeDir,
      TZ: 'Asia/Seoul',
      TMPDIR: tmpdir(),
      HOST: '0.0.0.0',
      STOCK_CONTAINER_BIND: '1',
      STOCK_PORT: String(childPrimary),
      STOCK_COMPAT_PORT: String(childCompat),
    };

    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', childInlineScript], {
      cwd: REPO_ROOT,
      env: cleanChildEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let childStderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      childStderr += chunk;
    });

    try {
      let childReady = false;
      for (let i = 0; i < 60; i += 1) {
        if (child.exitCode !== null) {
          throw new Error(`자식 컨테이너 서버가 조기 종료됨(code=${child.exitCode}): ${childStderr}`);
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
      assert.equal(childReady, true, `자식 서버가 기동되어야 한다: ${childStderr}`);

      // 원장 쓰기 및 연구 DB 지연 초기화 동시 수행 (umask 0077 하에 생성된 모든 SQLite 파일 0600 확인용)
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

      const researchRes = await fetch(`http://127.0.0.1:${childCompat}/api/research/overview`);
      assert.equal(researchRes.status, 200);

      // 실제 OS SIGTERM 시그널 전송 후 정상 종료(code === 0) 확인
      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once('exit', (code, signal) => resolveExit({ code, signal }));
        },
      );
      child.kill('SIGTERM');
      const exitOutcome = await exitPromise;
      assert.equal(exitOutcome.code, 0, `SIGTERM 정상 종료 코드는 0이어야 한다(stderr=${childStderr})`);
      assert.equal(exitOutcome.signal, null);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }

    // 종료 후 마커 및 workspace.sqlite / research.sqlite 무결성·권한(0600)·단일 링크(nlink===1) 확인
    const markerSt = lstatSync(sigCase.paths.demoMarkerPath);
    assert.equal(markerSt.isSymbolicLink(), false);
    assert.equal(markerSt.nlink, 1);
    assert.equal(markerSt.mode & 0o777, 0o600);

    for (const dbFile of ['workspace.sqlite', 'research.sqlite']) {
      const fullDb = join(sigCase.paths.dataDir, dbFile);
      assert.equal(existsSync(fullDb), true, `${dbFile}가 존재해야 한다`);
      const dbSt = lstatSync(fullDb);
      assert.equal(dbSt.nlink, 1);
      assert.equal(dbSt.mode & 0o777, 0o600);
      const roDb = new DatabaseSync(fullDb, { readOnly: true });
      try {
        const check = roDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string };
        assert.equal(check.integrity_check, 'ok');
      } finally {
        roDb.close();
      }
    }

    // 동일 디렉터리로 재기동하여 마커 검증 통과 + 직전 tick 영속 보존 확인
    await withCleanProcessDemoEnv(async () => {
      const [restartPrimary, restartCompat] = await reserveDistinctPortPair();
      const restarted = await startContainerServerInProcess({
        env: {
          HOME: sigCase.homeDir,
          HOST: '0.0.0.0',
          STOCK_CONTAINER_BIND: '1',
          STOCK_PORT: String(restartPrimary),
          STOCK_COMPAT_PORT: String(restartCompat),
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
        const stRes = await fetch(`http://127.0.0.1:${restartCompat}/api/state`);
        assert.equal(stRes.status, 200);
        const stJson = (await stRes.json()) as { tick: number };
        assert.ok(stJson.tick >= 1);
      } finally {
        await restarted.stop();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('5. [Blocker 1-3 · Major 4 · Minor 2] container-preflight.ts 호스트 사전검사 · Compose 롱폼(create_host_path: false) · 재귀 .dockerignore 검증', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const dockerignore = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8');
  const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');

  // (5-a) Dockerfile & Compose 롱폼 바인드 마운트(create_host_path: false) 정적 계약 검증
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS builder/m);
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS runtime/m);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /USER 1000:1000/);
  assert.match(dockerfile, /GON_STOCK_CONTAINER_MODE=demo/);
  assert.match(dockerfile, /TMPDIR=\/tmp/);
  assert.match(dockerfile, /TZ=Asia\/Seoul/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/api\/readyz/);

  assert.doesNotMatch(compose, /\benv_file\s*:/);
  assert.doesNotMatch(compose, /\bnetwork_mode\s*:\s*['"]?host['"]?/);
  assert.doesNotMatch(compose, /infisical-auth\.json/);
  assert.match(compose, /"127\.0\.0\.1:4304:4304"/);
  assert.match(compose, /"127\.0\.0\.1:4303:4303"/);
  assert.match(compose, /user:\s*"1000:1000"/);
  assert.match(compose, /init:\s*true/);
  assert.match(compose, /stop_grace_period:\s*30s/);
  assert.match(compose, /read_only:\s*true/);
  assert.match(compose, /\/tmp:rw,noexec,nosuid,nodev,size=256m/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /max-size:\s*"10m"/);
  assert.match(compose, /max-file:\s*"5"/);

  const parsedMounts = parseComposeBindMounts(compose);
  assert.equal(parsedMounts.length, 5);
  for (const m of parsedMounts) {
    assert.equal(
      m.createHostPath,
      false,
      `모든 바인드 마운트(${m.source})는 bind.create_host_path: false여야 한다`,
    );
  }
  const bySource = new Map(parsedMounts.map((m) => [m.source, m]));
  assert.equal(bySource.get('./data/ledger')?.readOnly, false);
  assert.equal(bySource.get('./data/ai-alpha')?.readOnly, true);
  assert.equal(bySource.get('./data/warehouse')?.readOnly, true);
  assert.equal(bySource.get('./volumes/backups')?.readOnly, false);
  assert.equal(bySource.get('./volumes/state')?.readOnly, false);

  // (5-b) [Minor 2] .dockerignore 재귀 제외 규칙 검증
  for (const requiredPattern of [
    '/data/',
    '/volumes/',
    '.local/',
    '.secrets/',
    '.env',
    '**/infisical-auth.json',
    '**/.env',
    '**/.env.*',
    '**/*.sqlite',
    '**/*.sqlite-*',
    'ml/',
  ]) {
    assert.ok(
      dockerignore.includes(requiredPattern),
      `.dockerignore에 ${requiredPattern} 제외 규칙이 포함되어야 한다`,
    );
  }
  assert.ok(gitignore.includes('/data/'));
  assert.ok(gitignore.includes('/volumes/'));

  // (5-c) [Blocker 1-3 · Major 4-3] scripts/container-preflight.ts 호스트 사전 검증 및 --prepare 동작 검증
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-preflight-'));
  try {
    const rootStat = lstatSync(root);
    const curUid = rootStat.uid;
    const curGid = rootStat.gid;

    const repoCopy = join(root, 'repo');
    mkdirSync(repoCopy, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(repoCopy, 'docker-compose.yml'));

    // 1) --prepare 미지정 시 디렉터리 누락 즉시 거부 및 자동 생성 0건
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repoCopy,
          prepare: false,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) => err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_DIR_MISSING',
    );
    assert.equal(existsSync(join(repoCopy, 'data')), false);

    // 2) 보호 대상 호스트 실원장 경로와 겹치면 --prepare=true여도 생성 전에 즉시 거부
    const overlapParent = join(root, 'xdg-overlap');
    const overlapRepo = join(overlapParent, 'gon-stock03');
    mkdirSync(overlapRepo, { recursive: true, mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(overlapRepo, 'docker-compose.yml'));

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: overlapRepo,
          prepare: true,
          env: { XDG_DATA_HOME: overlapParent },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_LIVE_PATH_OVERLAP',
    );
    assert.equal(existsSync(join(overlapRepo, 'data', 'ledger')), false);

    // 3) 정상 격리 저장소에서 --prepare=true 실행 시 0700으로 5개 디렉터리 안전 생성 + 읽기 전용 재검증 통과
    const prepared = runContainerPreflight({
      repoDir: repoCopy,
      prepare: true,
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.createdDirs.length, 5);
    for (const d of prepared.verifiedDirs) {
      assert.equal(lstatSync(d).mode & 0o777, 0o700);
    }

    const verifiedReadOnly = runContainerPreflight({
      repoDir: repoCopy,
      prepare: false,
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    assert.equal(verifiedReadOnly.ok, true);
    assert.equal(verifiedReadOnly.createdDirs.length, 0);

    // 4) 기존 디렉터리가 0770으로 오염되면 자동 chmod 없이 PREFLIGHT_PERMISSION_INVALID로 거부하고 원본 mode 보존
    chmodSync(join(repoCopy, 'volumes', 'backups'), 0o770);
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repoCopy,
          prepare: true,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_PERMISSION_INVALID',
    );
    assert.equal(lstatSync(join(repoCopy, 'volumes', 'backups')).mode & 0o777, 0o770);
    chmodSync(join(repoCopy, 'volumes', 'backups'), 0o700);

    // 5) 마커 없는 workspace.sqlite가 놓여 있으면 PREFLIGHT_UNMARKED_OR_UNSAFE_DB로 즉시 거부
    const strayDb = join(repoCopy, 'data', 'ledger', 'workspace.sqlite');
    writeFileSync(strayDb, 'dummy', { mode: 0o600 });
    chmodSync(strayDb, 0o600);
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repoCopy,
          prepare: false,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
    );
    assert.equal(existsSync(join(repoCopy, 'data', 'ledger', DEMO_LEDGER_MARKER_FILENAME)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
