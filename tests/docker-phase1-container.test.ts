import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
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
  bootstrapContainerEnvironment,
  ContainerBootstrapError,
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
  return { appRoot, homeDir, paths };
}

/**
 * `process.env`에서 컨테이너 `DEMO` 금지 환경변수를 일시 백업·소거한 뒤 콜백 종료 시 복원한다.
 */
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

test('1. 컨테이너 4중 증명 바인딩 가드: allowContainerBind·STOCK_CONTAINER_BIND·HOST=0.0.0.0·비심볼릭 커널 마커 검증 및 부분 바인딩 롤백', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-guard-'));
  try {
    // (1-a) 파일시스템 기반 isContainerRuntime 커널 마커 검증 (정상 파일 vs 미존재·심볼릭 링크·디렉터리·심볼릭 조상 경로)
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

    // 마커 자체가 심볼릭 링크이면 거부
    const symlinkMarker = join(root, 'symlink-dockerenv');
    symlinkSync(realMarker, symlinkMarker);
    assert.equal(
      isContainerRuntime({
        dockerenvPath: symlinkMarker,
        containerenvPath: absentContainerEnv,
      }),
      false,
    );

    // 마커 경로가 디렉터리이면 거부
    const dirMarker = join(root, 'dir-dockerenv');
    mkdirSync(dirMarker, { mode: 0o700 });
    assert.equal(
      isContainerRuntime({
        dockerenvPath: dirMarker,
        containerenvPath: absentContainerEnv,
      }),
      false,
    );

    // /run/.containerenv 확인 시 /run 조상 경로가 심볼릭 링크이면 거부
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

    // (1-b) 4개 조건 중 단 하나라도 빠지면 0.0.0.0 바인딩 즉시 거부
    // 1) allowContainerBind 미설정(기본값 false) 거부 — 일반 server/index.ts · start-prod.ts 무오염 보장
    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          { NODE_ENV: 'production', HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1', STOCK_PORT: '4304' },
          { strictProductionLoopback: true, isContainerRuntime: () => true },
        ),
      /127\.0\.0\.1/,
    );
    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          { HOST: '0.0.0.0', STOCK_CONTAINER_BIND: '1', STOCK_PORT: '4304' },
          { isContainerRuntime: () => true },
        ),
      /127\.0\.0\.1/,
    );

    // 2) STOCK_CONTAINER_BIND=1 미설정/오타 단독 거부
    for (const badFlag of [undefined, '', '0', 'true', 'yes']) {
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

    // 3) 커널 마커 불충족 또는 탐침 예외 시 거부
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

    // 4) 0.0.0.0 이외의 비루프백(::, 외부 IP, 프로덕션 localhost/::1)은 4중 플래그가 켜져 있어도 여전히 거부
    for (const badHost of ['::', '192.168.0.5', '10.0.0.2', 'localhost', '::1']) {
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

    // 5) 4개 조건 모두 충족 시에만 host === '0.0.0.0' 허용 + allowedPorts 정확성 + 중복 포트 거부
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
    assert.equal(validCfg.primaryPort, 4304);
    assert.equal(validCfg.compatPort, 4303);
    assert.deepEqual(validCfg.allowedPorts, [4303, 4304]);

    assert.throws(
      () =>
        resolveRuntimeListenerConfig(
          {
            NODE_ENV: 'production',
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: '4304',
            STOCK_COMPAT_PORT: '4304',
          },
          {
            strictProductionLoopback: true,
            disallowZeroPort: true,
            allowContainerBind: true,
            isContainerRuntime: () => true,
          },
        ),
      /동일한 포트를 중복 지정할 수 없습니다/,
    );

    // 6) startConfiguredServer 기본 호출(allowContainerBind 미전달)에서는 STOCK_CONTAINER_BIND=1 + HOST=0.0.0.0 거부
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

    // (1-c) 2차 호환 포트(STOCK_COMPAT_PORT) EADDRINUSE 실패 시 1차 리스너(0.0.0.0) 및 Store 즉시 롤백 검증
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
      assert.equal(primarySrv.listening, false, '2차 포트 실패 시 1차 0.0.0.0 소켓이 즉시 닫혀야 한다');
      assert.equal(rollbackStore.isOpen, false, '2차 포트 실패 시 Store가 즉시 닫혀야 한다');
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('2. start-container.ts DEMO 모드 잠금·시크릿 Fail-Closed 차단 및 비밀값 비출력 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-demo-lock-'));
  try {
    const { appRoot, homeDir, paths } = scaffoldContainerTree(root);

    // (2-a) GON_STOCK_CONTAINER_MODE: undefined 기본 demo 허용, 'demo' 허용, 그 외('live_paper', 'prod', '', 공백 등) 즉시 거부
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
      assert.equal(
        existsSync(join(paths.dataDir, 'workspace.sqlite')),
        false,
        '모드 검증 실패 시 DB가 초기화되면 안 된다',
      );
    }

    // (2-b) 금지 환경변수(빈 문자열 "" 포함) 단 하나라도 존재하면 DB 초기화 전에 DEMO_MODE_SECRET_FORBIDDEN 차단 + 비밀값 비노출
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
        `${forbiddenKey} 설정 시 DEMO_MODE_SECRET_FORBIDDEN 예외가 발생해야 한다`,
      );
      const formatted = formatSafeContainerStartupError(caught);
      assert.equal(
        formatted.includes(secretSentinel),
        false,
        `오류 로그에 환경변수 비밀값(${forbiddenKey})이 노출되면 절대 안 된다`,
      );
      assert.equal(
        caught.message.includes(secretSentinel),
        false,
        `예외 메시지에 환경변수 비밀값(${forbiddenKey})이 노출되면 절대 안 된다`,
      );
      assert.ok(
        caught.message.includes(forbiddenKey),
        `진단을 위해 금지된 키 이름(${forbiddenKey})은 포함해야 한다`,
      );
      assert.equal(existsSync(join(paths.dataDir, 'workspace.sqlite')), false);
    }

    // (2-c) 기본 경로(~/.config/gon-stock03/infisical-auth.json 및 XDG_CONFIG_HOME)의 infisical-auth.json 존재 시 즉시 차단
    const homeAuthDir = join(homeDir, '.config', 'gon-stock03');
    mkdirSync(homeAuthDir, { recursive: true, mode: 0o700 });
    const homeAuthFile = join(homeAuthDir, 'infisical-auth.json');
    writeFileSync(homeAuthFile, JSON.stringify({ clientSecret: secretSentinel }), { mode: 0o600 });

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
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
    rmSync(homeAuthFile, { force: true });

    const xdgConfigDir = join(root, 'xdg-config');
    mkdirSync(join(xdgConfigDir, 'gon-stock03'), { recursive: true, mode: 0o700 });
    const xdgAuthFile = join(xdgConfigDir, 'gon-stock03', 'infisical-auth.json');
    writeFileSync(xdgAuthFile, JSON.stringify({ clientSecret: secretSentinel }), { mode: 0o600 });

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

test('3. 저장소 물리 분리·고정 경로 불변식·심볼릭/중첩/별칭 차단·UID/GID 검증·외부 네트워크 0건 및 SIGTERM 재기동 SQLite 무결성', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-docker-storage-'));
  try {
    assert.equal(FIXED_CONTAINER_PATHS.dataDir, '/app/data/ledger');
    assert.equal(FIXED_CONTAINER_PATHS.backupDir, '/app/volumes/backups');
    assert.equal(FIXED_CONTAINER_PATHS.stateDir, '/app/volumes/state');
    assert.equal(FIXED_CONTAINER_PATHS.accountLeaseDir, '/app/volumes/state/account-leases');
    assert.equal(FIXED_CONTAINER_PATHS.aiAlphaDir, '/app/data/ai-alpha');
    assert.equal(FIXED_CONTAINER_PATHS.warehouseDbPath, '/app/data/warehouse/alpha-warehouse.sqlite');

    const { appRoot, homeDir, paths } = scaffoldContainerTree(root);

    // (3-a) STOCK_DB, DATA_DIR, BACKUP_DIR 또는 고정 경로 이탈 오버라이드 즉시 거부
    const badOverrides: Array<Record<string, string>> = [
      { STOCK_DB: join(paths.dataDir, 'workspace.sqlite') },
      { STOCK_DB: '' },
      { DATA_DIR: paths.dataDir },
      { DATA_DIR: '' },
      { BACKUP_DIR: paths.backupDir },
      { STOCK_DATA_DIR: join(root, 'other-ledger') },
      { STOCK_BACKUP_DIR: join(root, 'other-backups') },
      { XDG_STATE_HOME: join(root, 'other-state') },
      { STOCK_ACCOUNT_LEASE_DIR: join(root, 'other-leases') },
      { GON_STOCK_ACCOUNT_LEASE_DIR: join(root, 'other-leases') },
      { GON_AI_ALPHA_DIR: join(root, 'other-ai-alpha') },
      { GON_ALPHA_WAREHOUSE_DB_PATH: join(root, 'other-warehouse.sqlite') },
    ];
    for (const overrideEnv of badOverrides) {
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
            isContainerRuntime: () => true,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_PATH_OVERRIDE_FORBIDDEN',
      );
    }

    // (3-b) UID / GID 불일치 거부
    const curUid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const curGid = typeof process.getgid === 'function' ? process.getgid() : 1000;
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: appRoot,
          expectedUid: curUid + 1,
          expectedGid: curGid,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'CONTAINER_UID_GID_INVALID',
    );

    // (3-c) 심볼릭 링크 마운트 디렉터리 거부
    const symTreeRoot = join(root, 'sym-case');
    mkdirSync(symTreeRoot, { recursive: true, mode: 0o700 });
    const symCase = scaffoldContainerTree(symTreeRoot);
    rmSync(symCase.paths.backupDir, { recursive: true, force: true });
    const outsideDir = join(root, 'outside-backup');
    mkdirSync(outsideDir, { mode: 0o700 });
    symlinkSync(outsideDir, symCase.paths.backupDir);

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: symCase.homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: symCase.appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_STORAGE_SYMLINK_FORBIDDEN',
    );

    // (3-c2) 동일 디바이스+inode 별칭(바인드 마운트 중복 매핑 시뮬레이션) 및 고정 실원장 보호 경로 재사용 거부
    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: homeDir,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          isContainerRuntime: () => true,
          statIdentityForTest: (targetPath) => {
            // dataDir과 backupDir이 동일 호스트 디렉터리(dev=1n, ino=999n)를 공유하는 오구성 시뮬레이션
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

    const liveOverlapParent = join(root, 'xdg-live-overlap');
    const liveOverlapContainer = scaffoldContainerTree(liveOverlapParent);
    // XDG_DATA_HOME/<gon-stock03>/data 보호 경로와 containerRoot(<liveOverlapParent>/gon-stock03)가 정확히 겹치는 케이스
    const protectedOverlapRoot = join(liveOverlapParent, 'gon-stock03');
    mkdirSync(join(protectedOverlapRoot, 'data', 'ledger'), { recursive: true, mode: 0o700 });
    mkdirSync(join(protectedOverlapRoot, 'data', 'ai-alpha'), { recursive: true, mode: 0o700 });
    mkdirSync(join(protectedOverlapRoot, 'data', 'warehouse'), { recursive: true, mode: 0o700 });
    mkdirSync(join(protectedOverlapRoot, 'volumes', 'backups'), { recursive: true, mode: 0o700 });
    mkdirSync(join(protectedOverlapRoot, 'volumes', 'state'), { recursive: true, mode: 0o700 });

    assert.throws(
      () =>
        bootstrapContainerEnvironment({
          env: {
            HOME: liveOverlapContainer.homeDir,
            XDG_DATA_HOME: liveOverlapParent,
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
          },
          containerRootForTest: protectedOverlapRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          isContainerRuntime: () => true,
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError &&
        err.code === 'CONTAINER_LIVE_DB_REUSE_FORBIDDEN',
    );

    // (3-d) DEMO 인프로세스 실기동 + 외부 네트워크 fetch 0건 스파이 실증 + 종료 후 재기동 SQLite WAL/SHM 무결성 확인
    const [primaryPort, compatPort] = await reserveDistinctPortPair();
    const realFetch = globalThis.fetch;
    const externalFetchCalls: string[] = [];

    await withCleanProcessDemoEnv(async () => {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const parsed = new URL(rawUrl);
        if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
          externalFetchCalls.push(rawUrl);
          throw new Error(`DEMO 모드 외부 네트워크 호출 감지: ${rawUrl}`);
        }
        return await realFetch(input, init);
      }) as typeof fetch;

      try {
        const containerEnv: NodeJS.ProcessEnv = {
          HOME: homeDir,
          HOST: '0.0.0.0',
          STOCK_CONTAINER_BIND: '1',
          STOCK_PORT: String(primaryPort),
          STOCK_COMPAT_PORT: String(compatPort),
          STOCK_DATA_DIR: paths.dataDir,
          STOCK_BACKUP_DIR: paths.backupDir,
          XDG_STATE_HOME: paths.stateDir,
          STOCK_ACCOUNT_LEASE_DIR: paths.accountLeaseDir,
          GON_AI_ALPHA_DIR: paths.aiAlphaDir,
          GON_ALPHA_WAREHOUSE_DB_PATH: paths.warehouseDbPath,
        };

        const handle1 = await startContainerServerInProcess({
          env: containerEnv,
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          isContainerRuntime: () => true,
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        });

        try {
          const healthRes = await realFetch(`http://127.0.0.1:${primaryPort}/api/healthz`);
          assert.equal(healthRes.status, 200);
          assert.deepEqual(await healthRes.json(), { ok: true, status: 'alive' });

          const readyRes = await realFetch(`http://127.0.0.1:${primaryPort}/api/readyz`);
          assert.equal(readyRes.status, 200);
          assert.deepEqual(await readyRes.json(), { ok: true, status: 'ready' });

          const stateRes = await realFetch(`http://127.0.0.1:${primaryPort}/api/state`);
          assert.equal(stateRes.status, 200);
          const stateBody = (await stateRes.json()) as {
            connection: { configured: boolean; connected: boolean };
            autopilot: { armed: boolean; phase: string };
            revision: number;
          };
          assert.equal(stateBody.connection.configured, false);
          assert.equal(stateBody.connection.connected, false);
          assert.equal(stateBody.autopilot.armed, false);
          assert.equal(stateBody.autopilot.phase, 'disarmed');

          // 호환 포트(compatPort)에서도 동일하게 API 및 아침/연구/자율운용 조회가 외부 네트워크 호출 0건으로 응답
          for (const apiPath of ['/api/morning', '/api/autopilot', '/api/research/overview']) {
            const r = await realFetch(`http://127.0.0.1:${compatPort}${apiPath}`);
            assert.equal(r.status, 200, `${apiPath} 조회가 200이어야 한다`);
          }

          // 로컬 DEMO 상태 변경(원장 쓰기 트랜잭션) 커밋
          const tickRes = await realFetch(`http://127.0.0.1:${compatPort}/api/tick`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Origin: `http://127.0.0.1:${compatPort}`,
              'X-Workbench': 'local',
            },
            body: JSON.stringify({}),
          });
          assert.equal(tickRes.status, 200);
        } finally {
          const stopRes1 = await handle1.stop();
          assert.equal(stopRes1.ok, true);
        }

        // 종료 직후 SQLite 파일 권한(0600)·소유권·PRAGMA integrity_check 검증
        const wsDbPath = join(paths.dataDir, 'workspace.sqlite');
        assert.equal(existsSync(wsDbPath), true);
        const wsStat = lstatSync(wsDbPath);
        assert.equal(wsStat.isSymbolicLink(), false);
        assert.equal(wsStat.uid, curUid);
        assert.equal(wsStat.gid, curGid);
        assert.equal(wsStat.mode & 0o777, 0o600);

        const checkDb = new DatabaseSync(wsDbPath, { readOnly: true });
        try {
          const integrity = checkDb.prepare('PRAGMA integrity_check').get() as {
            integrity_check?: string;
          };
          assert.equal(integrity.integrity_check, 'ok');
        } finally {
          checkDb.close();
        }

        // 동일 영속 원장으로 2차 재기동 검증 (WAL/SHM 복구 및 readyz 200 확인)
        const [primaryPort2, compatPort2] = await reserveDistinctPortPair();
        const handle2 = await startContainerServerInProcess({
          env: {
            ...containerEnv,
            STOCK_PORT: String(primaryPort2),
            STOCK_COMPAT_PORT: String(compatPort2),
          },
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          isContainerRuntime: () => true,
          registerProcessSignals: false,
          exitOnSignal: false,
          silent: true,
        });
        try {
          const readyRes2 = await realFetch(`http://127.0.0.1:${primaryPort2}/api/readyz`);
          assert.equal(readyRes2.status, 200);
          assert.deepEqual(await readyRes2.json(), { ok: true, status: 'ready' });

          const stateRes2 = await realFetch(`http://127.0.0.1:${compatPort2}/api/state`);
          assert.equal(stateRes2.status, 200);
          const stateBody2 = (await stateRes2.json()) as { tick: number };
          assert.ok(stateBody2.tick >= 1, '재기동 후 직전 DEMO 원장 트랜잭션(tick)이 영속 보존되어야 한다');
        } finally {
          const stopRes2 = await handle2.stop();
          assert.equal(stopRes2.ok, true);
        }

        assert.deepEqual(
          externalFetchCalls,
          [],
          'DEMO 기동·조회·종료·재기동 전 구간에서 외부 네트워크 호출은 정확히 0건이어야 한다',
        );
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('4. Dockerfile · docker-compose.yml · .dockerignore · .gitignore 하드닝 계약 정적 검증', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const compose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const dockerignore = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8');
  const gitignore = readFileSync(join(REPO_ROOT, '.gitignore'), 'utf8');

  // Dockerfile 검증
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS builder/m);
  assert.match(dockerfile, /^FROM node:24-bookworm-slim AS runtime/m);
  assert.match(dockerfile, /npm ci --omit=dev/);
  assert.match(dockerfile, /USER 1000:1000/);
  assert.match(dockerfile, /GON_STOCK_CONTAINER_MODE=demo/);
  assert.match(dockerfile, /TMPDIR=\/tmp/);
  assert.match(dockerfile, /TZ=Asia\/Seoul/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/api\/readyz/);
  assert.match(dockerfile, /scripts\/start-container\.ts/);
  assert.match(dockerfile, /scripts\/backup-sqlite\.ts/);

  // docker-compose.yml 하드닝 검증
  assert.doesNotMatch(compose, /\benv_file\s*:/);
  assert.doesNotMatch(compose, /\bnetwork_mode\s*:\s*['"]?host['"]?/);
  assert.doesNotMatch(compose, /infisical-auth\.json/);
  assert.doesNotMatch(compose, /\/tmp\/gon-stock03-kis\.lock/);
  assert.match(compose, /"127\.0\.0\.1:4304:4304"/);
  assert.match(compose, /"127\.0\.0\.1:4303:4303"/);
  assert.match(compose, /\.\/data\/ledger:\/app\/data\/ledger/);
  assert.match(compose, /\.\/data\/ai-alpha:\/app\/data\/ai-alpha:ro/);
  assert.match(compose, /\.\/data\/warehouse:\/app\/data\/warehouse:ro/);
  assert.match(compose, /\.\/volumes\/backups:\/app\/volumes\/backups/);
  assert.match(compose, /\.\/volumes\/state:\/app\/volumes\/state/);
  assert.match(compose, /user:\s*"1000:1000"/);
  assert.match(compose, /init:\s*true/);
  assert.match(compose, /stop_grace_period:\s*30s/);
  assert.match(compose, /read_only:\s*true/);
  assert.match(compose, /\/tmp:rw,noexec,nosuid,nodev,size=256m/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /max-size:\s*"10m"/);
  assert.match(compose, /max-file:\s*"5"/);

  // .dockerignore 및 .gitignore 검증
  for (const requiredPattern of ['/data/', '/volumes/', '.local/', '.secrets/', '.env', 'ml/']) {
    assert.ok(
      dockerignore.includes(requiredPattern),
      `.dockerignore에 ${requiredPattern} 제외 규칙이 포함되어야 한다`,
    );
  }
  assert.ok(gitignore.includes('/data/'), '.gitignore에 /data/ 제외 규칙이 포함되어야 한다');
  assert.ok(gitignore.includes('/volumes/'), '.gitignore에 /volumes/ 제외 규칙이 포함되어야 한다');
});
