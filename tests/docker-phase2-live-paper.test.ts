import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn as rawSpawn } from 'node:child_process';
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
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import workerThreads, { Worker as NamedWorkerThread } from 'node:worker_threads';
import { WebSocket, WebSocketServer } from 'ws';
import { SNAPSHOT_MANIFEST_FILENAME } from '../server/backup.ts';
import { startConfiguredServer } from '../server/index.ts';
import { analyzeCollectedDocuments } from '../server/morning-analysis.ts';
import { buildIsolatedWorkerOptions } from '../server/research/worker-options.ts';
import { Store } from '../server/store.ts';
import {
  ContainerPreflightError,
  EXPECTED_LIVE_PAPER_GON_STOCK03_BIND_MOUNTS,
  parseComposeBindMounts,
  parseComposeNetworks,
  parseComposeServiceContract,
  parseContainerPreflightArgs,
  resolveMergedComposeConfigViaDockerCli,
  runContainerPreflight,
} from '../scripts/container-preflight.ts';
import {
  acquireExclusiveContainerBootstrapLock,
  assertZeroSecretsInContainerAppProcEnviron,
  bootstrapContainerEnvironment,
  CONTAINER_BOOTSTRAP_LOCK_FILENAME,
  ContainerBootstrapError,
  DEMO_LEDGER_MARKER_SCHEMA,
  DEMO_LEDGER_ORIGIN_TABLE,
  FIXED_CONTAINER_PATHS,
  formatSafeContainerStartupError,
  initializeFreshDemoLedgerWithOrigin,
  installLivePaperOutboundGuard,
  isGloballyRoutablePublicIp,
  isSqliteBusyOrLockedError,
  LIVE_PAPER_BOOT_MARKER_FILENAME,
  LIVE_PAPER_BOOT_MARKER_SCHEMA,
  LIVE_PAPER_OFFICIAL_HTTPS_443_HOSTS,
  resolveFixedContainerPaths,
  startContainerServerInProcess,
  verifySqliteIntegrityAndOriginViaTempCopy,
  type FixedContainerPaths,
  type LivePaperDnsLookupFn,
} from '../scripts/start-container.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASE_RUNNER_TMPDIR = tmpdir();

function createIsolatedSandbox(prefix: string): {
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

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function allocateFreeLoopbackPorts(count: number): Promise<number[]> {
  const servers: net.Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i += 1) {
      const srv = net.createServer();
      await new Promise<void>((res, rej) => {
        srv.once('error', rej);
        srv.listen(0, '127.0.0.1', () => res());
      });
      servers.push(srv);
      ports.push((srv.address() as AddressInfo).port);
    }
    return ports;
  } finally {
    await Promise.all(
      servers.map(
        (s) =>
          new Promise<void>((res) => {
            s.close(() => res());
          }),
      ),
    );
  }
}

function generateTestSelfSignedCert(hostnames: readonly string[]): {
  key: Buffer;
  cert: Buffer;
} {
  const certDir = mkdtempSync(join(BASE_RUNNER_TMPDIR, 'gon-p2-cert-'));
  try {
    const keyPath = join(certDir, 'server-key.bin');
    const certPath = join(certDir, 'server-cert.bin');
    const san = hostnames.map((h) => `DNS:${h}`).join(',');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        `/CN=${hostnames[0] ?? 'localhost'}`,
        '-addext',
        `subjectAltName=${san}`,
      ],
      { stdio: 'ignore' },
    );
    return {
      key: readFileSync(keyPath),
      cert: readFileSync(certPath),
    };
  } finally {
    rmSync(certDir, { recursive: true, force: true });
  }
}

function scaffoldLivePaperContainerTree(
  baseDir: string,
  options: { includeSecretsDir?: boolean } = {},
): {
  appRoot: string;
  homeDir: string;
  paths: FixedContainerPaths;
} {
  const includeSecretsDir = options.includeSecretsDir ?? true;
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  chmodSync(baseDir, 0o700);
  const appRoot = join(baseDir, 'app');
  const homeDir = join(baseDir, 'home');
  mkdirSync(appRoot, { recursive: true, mode: 0o700 });
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  chmodSync(appRoot, 0o700);
  chmodSync(homeDir, 0o700);

  const paths = resolveFixedContainerPaths(appRoot);
  for (const dir of [
    join(appRoot, 'data'),
    join(appRoot, 'volumes'),
    paths.dataDir,
    paths.backupDir,
    paths.stateDir,
    paths.aiAlphaDir,
    paths.warehouseDir,
    ...(includeSecretsDir ? [paths.secretsDir] : []),
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  return { appRoot, homeDir, paths };
}

function buildDemoFiveMountInfo(paths: FixedContainerPaths): string {
  return [
    '36 25 0:31 / / ro,relatime - overlay overlay rw',
    `37 36 259:2 /var/docker-gon/demo/data/ledger ${paths.dataDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `38 36 259:2 /var/docker-gon/demo/data/ai-alpha ${paths.aiAlphaDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    `39 36 259:2 /var/docker-gon/demo/data/warehouse ${paths.warehouseDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    `40 36 259:2 /var/docker-gon/demo/volumes/backups ${paths.backupDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `41 36 259:2 /var/docker-gon/demo/volumes/state ${paths.stateDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
  ].join('\n');
}

function buildLivePaperSixMountInfo(
  paths: FixedContainerPaths,
  options: { secretsWritable?: boolean; addSecretsSubmount?: boolean } = {},
): string {
  const secretsOpt = options.secretsWritable ? 'rw,relatime' : 'ro,relatime';
  const lines = [
    '36 25 0:31 / / ro,relatime - overlay overlay rw',
    `37 36 259:2 /data/gon-stock03/data/ledger ${paths.dataDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `38 36 259:2 /data/gon-stock03/data/ai-alpha ${paths.aiAlphaDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    `39 36 259:2 /data/gon-stock03/data/warehouse ${paths.warehouseDir} ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    `40 36 259:2 /data/gon-stock03/volumes/backups ${paths.backupDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `41 36 259:2 /data/gon-stock03/volumes/state ${paths.stateDir} rw,relatime - ext4 /dev/nvme0n1p2 rw`,
    `42 36 259:2 /data/gon-stock03/volumes/secrets ${paths.secretsDir} ${secretsOpt} - ext4 /dev/nvme0n1p2 rw`,
  ];
  if (options.addSecretsSubmount) {
    lines.push(
      `43 42 259:2 /data/gon-stock03/volumes/extra ${paths.secretsDir}/nested ro,relatime - ext4 /dev/nvme0n1p2 rw`,
    );
  }
  return lines.join('\n');
}

function createRealLiveWorkspaceSqlite(
  dbPath: string,
  options: { priorArmed?: boolean; armedDay?: string } = {},
): void {
  const store = new Store(dbPath);
  try {
    if (options.priorArmed) {
      const rev = store.autopilotConfig().revision;
      store.updateAutopilotPolicy(rev, {
        protectiveResumeOnRestart: true,
        executionMode: 'live_paper',
      });
      store.setAutopilotArmedState(true, '2026-12-24T01:05:00.000Z', {
        armedDay: options.armedDay ?? '2026-12-24',
        sessionId: 'prior-host-session-cutover',
      });
    }
  } finally {
    store.close();
  }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const target = `${dbPath}${suffix}`;
    if (existsSync(target)) {
      chmodSync(target, 0o600);
    }
  }
}

function writeMachineAuthJson0600(
  authFilePath: string,
  overrides: Partial<{
    clientId: string;
    clientSecret: string;
    projectId: string;
    domain: string;
  }> = {},
): void {
  const payload = {
    clientId: overrides.clientId ?? 'mock-machine-id-phase2-unit',
    clientSecret: overrides.clientSecret ?? 'mock-machine-secret-phase2-unit',
    projectId: overrides.projectId ?? '5fdf34cd-9a4e-4992-a82f-1472fb0a61b5',
    domain: overrides.domain ?? 'https://app.infisical.com',
  };
  writeFileSync(authFilePath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  chmodSync(authFilePath, 0o600);
}

test('1. [조건 1] Dockerfile · docker-compose.live-paper.yml · .dockerignore · .infisicalignore 정적 계약 및 기본 DEMO 불변 검증', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const baseCompose = readFileSync(join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  const liveCompose = readFileSync(join(REPO_ROOT, 'docker-compose.live-paper.yml'), 'utf8');
  const dockerignore = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8');
  const infisicalignore = readFileSync(join(REPO_ROOT, '.infisicalignore'), 'utf8');
  const infisicalScanToml = readFileSync(join(REPO_ROOT, '.infisical-scan.toml'), 'utf8');

  const dockerfileNonComment = dockerfile
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
  assert.match(dockerfileNonComment, /GON_STOCK_CONTAINER_MODE=demo/);
  assert.doesNotMatch(dockerfileNonComment, /\b(?:python3?|pip3?|uv)\b/i);
  assert.match(dockerfile, /\/app\/secrets\b/);
  assert.match(dockerfile, /scripts\/start-prod\.ts/);
  assert.match(dockerfile, /scripts\/infisical-dev\.ts/);
  assert.match(dockerfile, /scripts\/live-paper-outbound-guard\.ts/);
  assert.match(dockerfile, /node --import tsx -e/);

  // 기존 docker-compose.yml DEMO 계약 불변
  const baseSvc = parseComposeServiceContract(baseCompose, 'gon-stock03');
  assert.equal(baseSvc.image, 'gon-stock03:phase1-demo');
  assert.equal(baseSvc.environment.GON_STOCK_CONTAINER_MODE, 'demo');

  // 신규 docker-compose.live-paper.yml 계약
  assert.doesNotMatch(liveCompose, /\benv_file\s*:/);
  const liveSvc = parseComposeServiceContract(liveCompose, 'gon-stock03');
  assert.equal(liveSvc.image, 'gon-stock03:phase2-live-paper');
  assert.equal(liveSvc.readOnly, true);
  assert.equal(liveSvc.dnsResetEmpty, true);
  assert.deepEqual(liveSvc.networks, ['live_paper_egress']);
  assert.deepEqual(new Set(liveSvc.ports), new Set(['127.0.0.1:4304:4304', '127.0.0.1:4303:4303']));
  assert.equal(liveSvc.environment.GON_STOCK_CONTAINER_MODE, 'live_paper');
  for (const envKey of Object.keys(liveSvc.environment)) {
    assert.equal(
      envKey.startsWith('INFISICAL_') || envKey.startsWith('KIS_'),
      false,
      `docker-compose.live-paper.yml environment에 시크릿/인증 변수(${envKey})가 절대 포함되면 안 된다`,
    );
  }

  const liveNetworks = parseComposeNetworks(liveCompose);
  const egressNet = liveNetworks.get('live_paper_egress');
  assert.ok(egressNet);
  assert.equal(egressNet.driver, 'bridge');
  assert.equal(egressNet.driverOpts['com.docker.network.bridge.name'], 'br-gonstocklp');
  assert.ok(Buffer.byteLength('br-gonstocklp', 'utf8') <= 15);
  assert.equal(egressNet.driverOpts['com.docker.network.bridge.enable_ip_masquerade'], 'true');
  assert.equal(egressNet.driverOpts['com.docker.network.bridge.enable_icc'], 'false');

  const liveMounts = parseComposeBindMounts(liveCompose);
  assert.equal(liveMounts.length, 6);
  for (const expected of EXPECTED_LIVE_PAPER_GON_STOCK03_BIND_MOUNTS) {
    const found = liveMounts.find(
      (m) =>
        m.service === 'gon-stock03' &&
        m.type === 'bind' &&
        m.source === expected.source &&
        m.target === expected.target &&
        m.readOnly === expected.readOnly &&
        m.createHostPath === false,
    );
    assert.ok(found, `필수 바인드 마운트 누락: ${expected.source} -> ${expected.target}`);
  }

  for (const pattern of [
    'volumes/secrets/**',
    '**/infisical-auth.json',
    '**/alert-webhook.env',
  ]) {
    assert.ok(dockerignore.includes(pattern), `.dockerignore 누락 패턴: ${pattern}`);
    assert.ok(infisicalignore.includes(pattern), `.infisicalignore 문서화 누락: ${pattern}`);
  }
  assert.match(infisicalScanToml, /useDefault\s*=\s*true/);
  assert.match(infisicalScanToml, /volumes\/secrets\//);
  assert.match(infisicalScanToml, /infisical-auth\\\.json\$/);
  assert.match(infisicalScanToml, /alert-webhook\\\.env\$/);
  assert.equal(FIXED_CONTAINER_PATHS.secretsDir, '/app/secrets');
  assert.equal(FIXED_CONTAINER_PATHS.infisicalAuthFilePath, '/app/secrets/infisical-auth.json');
  assert.equal(FIXED_CONTAINER_PATHS.alertWebhookEnvPath, '/app/secrets/alert-webhook.env');
});

test('2. [PR #539 R5 잔여 2건] 초기 DEMO 원장 사본 검증 시 미검증 사이드카 무오픈 차단 및 부트스트랩 락 오류 분류기 경로 문자열 비오염 검증', () => {
  const sandbox = createIsolatedSandbox('gon-p2-r5-residuals-');
  const root = sandbox.fixtureRoot;
  try {
    const curUid = lstatSync(root).uid;
    const curGid = lstatSync(root).gid;

    // (2-a) R5 잔여 #1: initializeFreshDemoLedgerWithOrigin 직후 미검증 사이드카(권한 0000 또는 블로킹 FIFO)가 출현해도
    //       openSync(O_RDONLY)로 절대 열지 않고(EACCES/무한 대기 없이!) 즉시 SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER 차단
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'fresh-demo-sidecar-race'),
        { includeSecretsDir: false },
      );
      const wsPath = join(paths.dataDir, 'workspace.sqlite');
      const unverifiedWalPath = `${wsPath}-wal`;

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
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildDemoFiveMountInfo(paths),
            onAfterFreshDemoInitBeforeVerifyForTest: () => {
              // O_RDONLY로 열려고 시도하면 EACCES로 CONTAINER_SQLITE_INTEGRITY_FAILED가 나거나 FIFO일 경우 블로킹될 미검증 사이드카
              try {
                execFileSync('mkfifo', ['-m', '0600', unverifiedWalPath], { stdio: 'ignore' });
              } catch {
                writeFileSync(unverifiedWalPath, 'UNVERIFIED_SIDECAR', { mode: 0o000 });
                chmodSync(unverifiedWalPath, 0o000);
              }
            },
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
      );
      rmSync(unverifiedWalPath, { force: true });

      // 단독 verifySqliteIntegrityAndOriginViaTempCopy 호출에서도 forbidExistingSidecars: true 확인
      const directDir = join(root, 'direct-single-verify');
      mkdirSync(directDir, { mode: 0o700 });
      const directWs = join(directDir, 'workspace.sqlite');
      const directMarker = join(directDir, '.gon-stock03-demo-ledger.json');
      const sealed = initializeFreshDemoLedgerWithOrigin(directWs, directMarker);
      const fifoJournal = `${directWs}-journal`;
      try {
        execFileSync('mkfifo', ['-m', '0600', fifoJournal], { stdio: 'ignore' });
      } catch {
        writeFileSync(fifoJournal, 'UNVERIFIED', { mode: 0o000 });
      }
      assert.throws(
        () =>
          verifySqliteIntegrityAndOriginViaTempCopy({
            dbFilePath: directWs,
            label: 'workspace.sqlite',
            expectedLedgerId: sealed.ledgerId,
            expectedCreatedAt: sealed.createdAt,
            forbidExistingSidecars: true,
            expectedUid: curUid,
            expectedGid: curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'SQLITE_GENERATION_MISMATCH_CONCURRENT_WRITER',
      );
      rmSync(fifoJournal, { force: true });
    }

    // (2-b) R5 잔여 #2: 경로에 'SQLITE_BUSY' 및 'database is locked'가 포함된 디렉터리에서
    //       권한/손상/미존재 오류는 CONTAINER_BOOTSTRAP_LOCK_IO_ERROR, 실제 배타 락 경합만 CONTAINER_BOOTSTRAP_LOCK_HELD로 정확히 구분
    {
      const trickyBase = join(root, 'SQLITE_BUSY-database is locked-SQLITE_LOCKED');
      mkdirSync(trickyBase, { recursive: true, mode: 0o700 });

      // 1) 단위 분류기 직접 검증: OS EACCES 에러의 path/message에 SQLITE_BUSY가 들어 있어도 false
      const fakeOsErr = Object.assign(
        new Error(
          `EACCES: permission denied, lstat '${trickyBase}/${CONTAINER_BOOTSTRAP_LOCK_FILENAME}'`,
        ),
        {
          code: 'EACCES',
          errno: -13,
          syscall: 'lstat',
          path: `${trickyBase}/${CONTAINER_BOOTSTRAP_LOCK_FILENAME}`,
        },
      );
      assert.equal(isSqliteBusyOrLockedError(fakeOsErr), false);

      // SQLite SQLITE_CANTOPEN(errcode=14) 에러 메시지에 경로('SQLITE_BUSY')가 섞여 있어도 false
      const fakeCantOpenErr = Object.assign(
        new Error(`unable to open database file: ${trickyBase}/lock.sqlite`),
        {
          code: 'ERR_SQLITE_ERROR',
          errcode: 14,
          errstr: 'unable to open database file',
        },
      );
      assert.equal(isSqliteBusyOrLockedError(fakeCantOpenErr), false);

      // 실제 SQLITE_BUSY(errcode=5) 및 SQLITE_LOCKED(errcode=6)는 true
      assert.equal(
        isSqliteBusyOrLockedError(
          Object.assign(new Error('database is locked'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 5,
          }),
        ),
        true,
      );
      assert.equal(
        isSqliteBusyOrLockedError(
          Object.assign(new Error('database table is locked'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 6,
          }),
        ),
        true,
      );

      // 2) 미존재 디렉터리(SQLITE_BUSY 경로명 포함) -> CONTAINER_BOOTSTRAP_LOCK_IO_ERROR
      assert.throws(
        () =>
          acquireExclusiveContainerBootstrapLock(
            join(trickyBase, 'missing-state-dir'),
            curUid,
            curGid,
          ),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
      );

      // 3) 손상된 비-SQLite 파일(SQLITE_BUSY 경로명 포함) -> CONTAINER_BOOTSTRAP_LOCK_IO_ERROR
      const corruptDir = join(trickyBase, 'corrupt-state');
      mkdirSync(corruptDir, { mode: 0o700 });
      writeFileSync(
        join(corruptDir, CONTAINER_BOOTSTRAP_LOCK_FILENAME),
        Buffer.from('CORRUPT_HEADER_NOT_SQLITE_3'),
        { mode: 0o600 },
      );
      assert.throws(
        () => acquireExclusiveContainerBootstrapLock(corruptDir, curUid, curGid),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
      );

      // 4) EACCES 부모 디렉터리(SQLITE_BUSY 경로명 포함) -> CONTAINER_BOOTSTRAP_LOCK_IO_ERROR
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        const deniedParent = join(trickyBase, 'denied-parent');
        const deniedState = join(deniedParent, 'state');
        mkdirSync(deniedState, { recursive: true, mode: 0o700 });
        chmodSync(deniedParent, 0o000);
        try {
          assert.throws(
            () => acquireExclusiveContainerBootstrapLock(deniedState, curUid, curGid),
            (err: unknown) =>
              err instanceof ContainerBootstrapError &&
              err.code === 'CONTAINER_BOOTSTRAP_LOCK_IO_ERROR',
          );
        } finally {
          chmodSync(deniedParent, 0o700);
        }
      }

      // 5) 동일 SQLITE_BUSY 경로명에서 실제 선행 커널 배타 락 보유 중일 때 -> CONTAINER_BOOTSTRAP_LOCK_HELD
      const heldDir = join(trickyBase, 'held-state');
      mkdirSync(heldDir, { mode: 0o700 });
      const firstLock = acquireExclusiveContainerBootstrapLock(heldDir, curUid, curGid);
      try {
        assert.throws(
          () => acquireExclusiveContainerBootstrapLock(heldDir, curUid, curGid),
          (err: unknown) =>
            err instanceof ContainerBootstrapError &&
            err.code === 'CONTAINER_BOOTSTRAP_LOCK_HELD',
        );
      } finally {
        firstLock.release();
      }
    }
  } finally {
    sandbox.cleanup();
  }
});

test('3. [조건 2 · 4] live_paper 인프로세스 부트스트랩 · /proc/self/environ 0건 · alert-webhook 화이트리스트 · 실패 키 소거 · 첫 기동 disarmed · UID 1000/1001 검증', async () => {
  const sandbox = createIsolatedSandbox('gon-p2-bootstrap-');
  const root = sandbox.fixtureRoot;
  const { key: tlsKey, cert: tlsCert } = generateTestSelfSignedCert([
    'app.infisical.com',
    'openapivts.koreainvestment.com',
    'hooks.example.org',
  ]);
  const prevTlsReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  let infisicalRequests = 0;
  let returnInvalidKisAccount = false;

  const mockHttpsServer = https.createServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (hostHeader.startsWith('app.infisical.com')) {
      infisicalRequests += 1;
      if (req.method === 'POST' && req.url === '/api/v1/auth/universal-auth/login') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accessToken: 'ephemeral-infisical-access-tok' }));
        return;
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/v4/secrets')) {
        const u = new URL(req.url, 'https://app.infisical.com');
        const secretPath = u.searchParams.get('secretPath');
        if (secretPath === '/kis') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              secrets: [
                { secretKey: 'KIS_APP_KEY', secretValue: 'PAPER_VTS_KEY_UNIT_9001' },
                { secretKey: 'KIS_APP_SECRET', secretValue: 'PAPER_VTS_SEC_UNIT_9002' },
                {
                  secretKey: 'KIS_CANO',
                  secretValue: returnInvalidKisAccount ? 'BAD_CANO' : '50123456',
                },
                { secretKey: 'KIS_ACNT_PRDT_CD', secretValue: '01' },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            secrets: [
              { secretKey: 'OPENDART_API_KEY', secretValue: 'DART_OPT_UNIT_7001' },
              { secretKey: 'FRED_API_KEY', secretValue: 'FRED_OPT_UNIT_7002' },
            ],
          }),
        );
        return;
      }
    }
    if (hostHeader.startsWith('openapivts.koreainvestment.com')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ rt_cd: '0', msg1: 'MOCK_VTS_OK' }));
      return;
    }
    if (hostHeader.startsWith('hooks.example.org')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((res, rej) => {
    mockHttpsServer.once('error', rej);
    mockHttpsServer.listen(0, '127.0.0.1', () => res());
  });
  const mockHttpsPort = (mockHttpsServer.address() as AddressInfo).port;

  try {
    const curUid = lstatSync(root).uid;
    const curGid = lstatSync(root).gid;

    // (3-a) UID 1000 기본값 및 UID 1001 불일치 시뮬레이션 검증
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(join(root, 'uid-sim'));
      createRealLiveWorkspaceSqlite(join(paths.dataDir, 'workspace.sqlite'));
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);

      // 실행 프로세스가 UID 1001인데 컨테이너 기대값이 기본 UID 1000이면 즉시 CONTAINER_UID_GID_INVALID 차단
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
            expectedUid: 1000,
            expectedGid: 1000,
            getUid: () => 1001,
            getGid: () => 1000,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'CONTAINER_UID_GID_INVALID',
      );

      // UID 1000 또는 현재 비루트 호스트 UID(curUid) 일치 시 Phase 1+2 부트스트랩 통과
      const okPaths = bootstrapContainerEnvironment({
        env: {
          HOME: homeDir,
          GON_STOCK_CONTAINER_MODE: 'live_paper',
          HOST: '0.0.0.0',
          STOCK_CONTAINER_BIND: '1',
        },
        containerRootForTest: appRoot,
        expectedUid: curUid,
        expectedGid: curGid,
        getUid: () => curUid,
        getGid: () => curGid,
        isContainerRuntime: () => true,
        readMountInfo: () => buildLivePaperSixMountInfo(paths),
      });
      assert.equal(okPaths.infisicalAuthFilePath, paths.infisicalAuthFilePath);
    }

    // (3-b) 사전 주입된 INFISICAL_*, KIS_*, KIS_STRATEGY_CONTRACT*, KIS_PAPER_APPROVAL*, 프록시 env 차단 + 비밀 로그 0건
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(join(root, 'pre-env'));
      createRealLiveWorkspaceSqlite(join(paths.dataDir, 'workspace.sqlite'));
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);

      const sentinel = 'NEVER_LOG_THIS_INLINE_VAL_5519';
      for (const [badKey, badVal, expectedCode] of [
        ['INFISICAL_AUTH_FILE', '/app/secrets/infisical-auth.json', 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['INFISICAL_CLIENT_SECRET', sentinel, 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['INFISICAL_TOKEN', sentinel, 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['KIS_APP_KEY', sentinel, 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['KIS_STRATEGY_CONTRACT', '{"contractId":"c1"}', 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['KIS_STRATEGY_CONTRACT_FILE', '/tmp/contract.json', 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['KIS_PAPER_APPROVAL', '{"requestId":"r1"}', 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['KIS_PAPER_APPROVAL_FILE', '/tmp/approval.json', 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['GON_STOCK_ALERT_WEBHOOK_URL', `https://hooks.example.org/${sentinel}`, 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['STOCK_MORNING_ANALYST_MODEL', 'claude-opus-5-5', 'LIVE_PAPER_SECRET_ENV_FORBIDDEN'],
        ['HTTPS_PROXY', 'http://127.0.0.1:8080', 'LIVE_PAPER_PROXY_FORBIDDEN'],
        ['NODE_USE_ENV_PROXY', '1', 'LIVE_PAPER_PROXY_FORBIDDEN'],
      ] as const) {
        let caught: unknown;
        try {
          bootstrapContainerEnvironment({
            env: {
              HOME: homeDir,
              GON_STOCK_CONTAINER_MODE: 'live_paper',
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
              [badKey]: badVal,
            },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
          });
        } catch (e) {
          caught = e;
        }
        assert.ok(caught instanceof ContainerBootstrapError);
        assert.equal(caught.code, expectedCode);
        const formatted = formatSafeContainerStartupError(caught);
        assert.equal(formatted.includes(sentinel), false);
      }
    }

    // (3-c) 선택 /app/secrets/alert-webhook.env 비화이트리스트 키·권한 위반 차단
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(join(root, 'webhook-env'));
      createRealLiveWorkspaceSqlite(join(paths.dataDir, 'workspace.sqlite'));
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);

      writeFileSync(
        paths.alertWebhookEnvPath,
        'GON_STOCK_ALERT_WEBHOOK_URL=https://hooks.example.org/p0\nKIS_APP_KEY=FORBIDDEN_IN_WEBHOOK\n',
        { mode: 0o600 },
      );
      chmodSync(paths.alertWebhookEnvPath, 0o600);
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
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_WEBHOOK_ENV_INVALID',
      );
    }

    // (3-d) 주입 실패(잘못된 KIS 계좌 형식) 시 부분 주입된 키 전량 소거 및 비밀 로그 0건 확인
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'rollback-secrets'),
      );
      createRealLiveWorkspaceSqlite(join(paths.dataDir, 'workspace.sqlite'));
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);
      writeFileSync(
        paths.alertWebhookEnvPath,
        'GON_STOCK_ALERT_WEBHOOK_URL=https://hooks.example.org/notify\nGON_STOCK_ALERT_WEBHOOK_FORMAT=json\n',
        { mode: 0o600 },
      );
      chmodSync(paths.alertWebhookEnvPath, 0o600);

      const [p1, p2] = await allocateFreeLoopbackPorts(2);
      const testEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        GON_STOCK_CONTAINER_MODE: 'live_paper',
        HOST: '0.0.0.0',
        STOCK_CONTAINER_BIND: '1',
        STOCK_PORT: String(p1),
        STOCK_COMPAT_PORT: String(p2),
      };

      const testDns: LivePaperDnsLookupFn = (hostname, optsOrCb, maybeCb) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
          err: Error | null,
          addr: unknown,
          fam?: number,
        ) => void;
        const all = Boolean(
          optsOrCb && typeof optsOrCb === 'object' && (optsOrCb as { all?: boolean }).all,
        );
        const ip = hostname === 'app.infisical.com' ? '93.184.216.34' : '151.101.1.69';
        process.nextTick(() => {
          if (all) cb(null, [{ address: ip, family: 4 }]);
          else cb(null, ip, 4);
        });
      };

      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      returnInvalidKisAccount = true;
      let caughtErr: unknown;
      try {
        await startContainerServerInProcess({
          env: testEnv,
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          isContainerRuntime: () => true,
          readMountInfo: () => buildLivePaperSixMountInfo(paths),
          livePaperDnsLookupForTest: testDns,
          livePaperKernelConnectRewriteForTest: () => ({ host: '127.0.0.1', port: mockHttpsPort }),
          livePaperRetryDelaysMs: [],
          registerProcessSignals: false,
          silent: true,
        });
      } catch (e) {
        caughtErr = e;
      } finally {
        returnInvalidKisAccount = false;
        if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
      }

      assert.ok(caughtErr instanceof ContainerBootstrapError);
      assert.equal(caughtErr.code, 'LIVE_PAPER_KIS_CREDENTIALS_INVALID');
      for (const k of Object.keys(testEnv)) {
        assert.equal(
          k.startsWith('KIS_') ||
            k.startsWith('INFISICAL_') ||
            k.startsWith('OPENDART_') ||
            k.startsWith('FRED_') ||
            k.startsWith('GON_STOCK_ALERT_'),
          false,
          `부트스트랩 실패 후 잔류 시크릿 키가 남아 있으면 안 된다: ${k}`,
        );
      }
      const formatted = formatSafeContainerStartupError(caughtErr, testEnv);
      assert.equal(formatted.includes('PAPER_VTS_KEY_UNIT_9001'), false);
      assert.equal(formatted.includes('PAPER_VTS_SEC_UNIT_9002'), false);
    }

    // (3-e) 정상 live_paper 기동: 첫 기동 시 이전 armed=true 원장이어도 disarmed 강제 유지 + /proc/self/environ 및 워커 env 시크릿 0건
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'full-live-paper-boot'),
      );
      // 이관 전 호스트에서 armed=true 상태였던 원장 시뮬레이션
      createRealLiveWorkspaceSqlite(join(paths.dataDir, 'workspace.sqlite'), {
        priorArmed: true,
        armedDay: '2026-12-24',
      });
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);
      writeFileSync(
        paths.alertWebhookEnvPath,
        'GON_STOCK_ALERT_WEBHOOK_URL=https://hooks.example.org/alerts\nGON_STOCK_ALERT_WEBHOOK_FORMAT=slack\n',
        { mode: 0o600 },
      );
      chmodSync(paths.alertWebhookEnvPath, 0o600);

      const [p1, p2] = await allocateFreeLoopbackPorts(2);
      const testEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        GON_STOCK_CONTAINER_MODE: 'live_paper',
        HOST: '0.0.0.0',
        STOCK_CONTAINER_BIND: '1',
        STOCK_PORT: String(p1),
        STOCK_COMPAT_PORT: String(p2),
      };

      const testDns: LivePaperDnsLookupFn = (hostname, optsOrCb, maybeCb) => {
        const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
          err: Error | null,
          addr: unknown,
          fam?: number,
        ) => void;
        const all = Boolean(
          optsOrCb && typeof optsOrCb === 'object' && (optsOrCb as { all?: boolean }).all,
        );
        const ip =
          hostname === 'app.infisical.com'
            ? '93.184.216.34'
            : hostname === 'openapivts.koreainvestment.com'
              ? '151.101.1.69'
              : '104.18.32.7';
        process.nextTick(() => {
          if (all) cb(null, [{ address: ip, family: 4 }]);
          else cb(null, ip, 4);
        });
      };

      process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
      const beforeInfisicalReqs = infisicalRequests;
      const handle = await startContainerServerInProcess({
        env: testEnv,
        containerRootForTest: appRoot,
        expectedUid: curUid,
        expectedGid: curGid,
        getUid: () => curUid,
        getGid: () => curGid,
        isContainerRuntime: () => true,
        readMountInfo: () => buildLivePaperSixMountInfo(paths),
        livePaperDnsLookupForTest: testDns,
        livePaperKernelConnectRewriteForTest: () => ({ host: '127.0.0.1', port: mockHttpsPort }),
        livePaperRetryDelaysMs: [],
        registerProcessSignals: false,
        silent: true,
      });

      try {
        assert.ok(infisicalRequests > beforeInfisicalReqs);
        assert.equal(handle.kis.configured(), true);
        assert.equal(existsSync(join(paths.stateDir, LIVE_PAPER_BOOT_MARKER_FILENAME)), true);

        // 런타임 중 INFISICAL_* 환경변수 0건 확인
        assert.deepEqual(
          Object.keys(testEnv).filter((k) => k.startsWith('INFISICAL_')),
          [],
        );

        // Linux /proc/self/environ 내 KIS_* / INFISICAL_* 0건 확인
        if (process.platform === 'linux' && existsSync('/proc/self/environ')) {
          const procEntries = readFileSync('/proc/self/environ', 'utf8')
            .split('\0')
            .filter(Boolean);
          const leakedInProc = procEntries.filter(
            (e) => e.startsWith('KIS_') || e.startsWith('INFISICAL_'),
          );
          assert.deepEqual(leakedInProc, []);
        }

        // 워커 스레드 격리 옵션(worker_threads)에도 KIS_* / INFISICAL_* 0건 확인
        const workerOpts = buildIsolatedWorkerOptions('production', { dummy: true });
        const workerEnvKeys = Object.keys((workerOpts.env ?? {}) as Record<string, unknown>);
        assert.deepEqual(
          workerEnvKeys.filter((k) => k.startsWith('KIS_') || k.startsWith('INFISICAL_')),
          [],
        );

        // 가드가 활성화된 상태에서 child_process 실행 차단 확인
        assert.throws(
          () => childProcess.spawn('echo', ['blocked']),
          (err: unknown) =>
            err instanceof ContainerBootstrapError &&
            err.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
        );

        // 루프백 /api/readyz 및 /api/paper/autopilot 조회 -> 첫 기동 disarmed 유지 확인!
        const readyRes = await fetch(`http://127.0.0.1:${p1}/api/readyz`, {
          headers: { Host: `127.0.0.1:${p1}` },
        });
        assert.equal(readyRes.status, 200);
        const apRes = await fetch(`http://127.0.0.1:${p1}/api/autopilot`, {
          headers: { Host: `127.0.0.1:${p1}` },
        });
        assert.equal(apRes.status, 200);
        const apBody = (await apRes.json()) as {
          armed: boolean;
          phase: string;
        };
        assert.equal(apBody.armed, false);
        assert.equal(apBody.phase, 'disarmed');
        assert.equal(handle.store.autopilotRestartContext().priorArmed, false);
      } finally {
        await handle.stop();
        if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
      }

      // 별도 실제 자식 프로세스(Compose 시작 환경 모사: KIS_*/INFISICAL_* 미포함) 기동 시 /proc/<app_pid>/environ 0건 검증
      if (process.platform === 'linux') {
        const childOut = await new Promise<string>((res, rej) => {
          const proc = rawSpawn(
            process.execPath,
            [
              '-e',
              'const fs=require("node:fs");const envEntries=fs.readFileSync("/proc/self/environ","utf8").split("\\0").filter(Boolean);const bad=envEntries.filter(x=>/^(KIS_|INFISICAL_)/.test(x));process.stdout.write(JSON.stringify({count:bad.length}));',
            ],
            {
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                NODE_ENV: 'production',
                TZ: 'Asia/Seoul',
                GON_STOCK_CONTAINER_MODE: 'live_paper',
                STOCK_CONTAINER_BIND: '1',
                HOST: '0.0.0.0',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          );
          let out = '';
          proc.stdout.on('data', (c: Buffer) => {
            out += c.toString('utf8');
          });
          proc.once('error', rej);
          proc.once('close', (code) => {
            if (code === 0) res(out);
            else rej(new Error(`child exited ${String(code)}`));
          });
        });
        assert.deepEqual(JSON.parse(childOut), { count: 0 });
      }

      // [Minor 2 & R2 Minor 1] init: true(PID 1 = docker-init/tini, cmdline에 scripts/start-container.ts 포함) 제외 및 실제 node 자식 PID environ 검증
      {
        const mockProc = join(root, 'mock-proc');
        mkdirSync(join(mockProc, '1'), { recursive: true, mode: 0o700 });
        mkdirSync(join(mockProc, 'self'), { recursive: true, mode: 0o700 });
        // 실제 Docker init: true와 동일하게 PID 1 docker-init cmdline 내부에도 scripts/start-container.ts 인자가 포함된 상태 모사
        writeFileSync(
          join(mockProc, '1', 'cmdline'),
          '/sbin/docker-init\0--\0node\0--import\0tsx\0scripts/start-container.ts\0',
        );
        writeFileSync(join(mockProc, '1', 'environ'), 'PATH=/usr/bin\0TZ=Asia/Seoul\0');
        writeFileSync(join(mockProc, 'self', 'environ'), 'PATH=/usr/bin\0HOSTNAME=exec\0');

        // 1) PID 1(docker-init)의 cmdline에 scripts/start-container.ts가 있어도 실제 node 자식 PID가 없으면 즉시 APP_PID_NOT_FOUND 실패!
        assert.throws(
          () => assertZeroSecretsInContainerAppProcEnviron({ procRoot: mockProc, selfPid: 999 }),
          /\[APP_PID_NOT_FOUND\]/,
        );

        // 2) PID 1(docker-init)과 self는 무오염이고 실제 node 앱 자식 PID(7)의 environ에 시크릿이 있으면 PID 1을 건너뛰고 PID 7 오염을 정확히 탐지(값 비노출!)
        const secretLeakVal = 'LEAKED_PROC_SECRET_NEVER_PRINT_3319';
        mkdirSync(join(mockProc, '7'), { recursive: true, mode: 0o700 });
        writeFileSync(
          join(mockProc, '7', 'cmdline'),
          '/usr/local/bin/node\0--import\0tsx\0scripts/start-container.ts\0',
        );
        writeFileSync(
          join(mockProc, '7', 'environ'),
          `PATH=/usr/bin\0GON_STOCK_CONTAINER_MODE=live_paper\0KIS_APP_SECRET=${secretLeakVal}\0`,
        );
        assert.throws(
          () => assertZeroSecretsInContainerAppProcEnviron({ procRoot: mockProc, selfPid: 999 }),
          (err: unknown) => {
            assert.ok(err instanceof Error);
            assert.match(err.message, /\[ENVIRON_SECRET_KEY_LEAKED\]/);
            assert.match(err.message, /\/7\/environ/);
            assert.match(err.message, /KIS_APP_SECRET/);
            assert.equal(err.message.includes(secretLeakVal), false);
            return true;
          },
        );

        // 3) 앱 자식 PID(7)의 environ에도 시크릿 키가 0건이면 PID 1을 제외한 [7]만 appPids로 반환하며 통과
        writeFileSync(
          join(mockProc, '7', 'environ'),
          'PATH=/usr/bin\0NODE_ENV=production\0GON_STOCK_CONTAINER_MODE=live_paper\0',
        );
        const procOk = assertZeroSecretsInContainerAppProcEnviron({
          procRoot: mockProc,
          selfPid: 999,
        });
        assert.deepEqual(procOk.appPids, [7]);
      }

      // [R2 Minor 2] isTrafficGateOpen: false 시 실제 런타임 HTTP 요청이 503(status: 'booting')을 반환하고 true 전환 직후 200('ready')을 반환함을 검증
      {
        const gateDir = join(root, 'traffic-gate-http');
        mkdirSync(gateDir, { recursive: true, mode: 0o700 });
        const gateDbPath = join(gateDir, 'workspace.sqlite');
        createRealLiveWorkspaceSqlite(gateDbPath);
        const [gp] = await allocateFreeLoopbackPorts(1);
        let gateOpen = false;
        const gatedHandle = await startConfiguredServer({
          env: {
            HOME: homeDir,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            STOCK_PORT: String(gp),
            STOCK_DATA_DIR: gateDir,
            XDG_STATE_HOME: join(gateDir, 'state'),
          },
          strictProductionLoopback: true,
          disallowZeroPort: true,
          demoOfflineOnly: true,
          requireExistingPersistentDb: true,
          isTrafficGateOpen: () => gateOpen,
          registerProcessSignals: false,
          silent: true,
        });
        try {
          const bootingRes = await fetch(`http://127.0.0.1:${gp}/api/readyz`, {
            headers: { Host: `127.0.0.1:${gp}` },
          });
          assert.equal(bootingRes.status, 503);
          const bootingJson = (await bootingRes.json()) as { ok: boolean; status: string };
          assert.equal(bootingJson.ok, false);
          assert.equal(bootingJson.status, 'booting');

          gateOpen = true;
          const readyAfterOpen = await fetch(`http://127.0.0.1:${gp}/api/readyz`, {
            headers: { Host: `127.0.0.1:${gp}` },
          });
          assert.equal(readyAfterOpen.status, 200);
          const readyJson = (await readyAfterOpen.json()) as { ok: boolean; status: string };
          assert.equal(readyJson.ok, true);
          assert.equal(readyJson.status, 'ready');
        } finally {
          await gatedHandle.stop();
        }
      }

      // [Major 5] 첫 기동 마커의 원장 정체성 결합 · 부분/손상 마커 불인정 · 마커 쓰기 실패 시 서버 stop() 및 포트 폐쇄 검증
      {
        const markerPath = join(paths.stateDir, LIVE_PAPER_BOOT_MARKER_FILENAME);
        const savedMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
        assert.equal(savedMarker.schema, LIVE_PAPER_BOOT_MARKER_SCHEMA);
        assert.equal(savedMarker.completed, true);
        assert.equal(typeof savedMarker.ledgerInstanceId, 'string');
        assert.equal(typeof savedMarker.workspaceDbDevIno, 'string');
        assert.equal(savedMarker.schemaVersion, 1);

        // ① 기존 stateDir 마커를 그대로 유지한 채 새 원장(priorArmed: true)으로 재이관하면 정체성 불일치로 첫 기동 disarm 재적용!
        const wsDbPath = join(paths.dataDir, 'workspace.sqlite');
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          rmSync(`${wsDbPath}${suffix}`, { force: true });
        }
        createRealLiveWorkspaceSqlite(wsDbPath, {
          priorArmed: true,
          armedDay: '2026-12-24',
        });

        const [rp1, rp2] = await allocateFreeLoopbackPorts(2);
        const remigEnv: NodeJS.ProcessEnv = {
          HOME: homeDir,
          GON_STOCK_CONTAINER_MODE: 'live_paper',
          HOST: '0.0.0.0',
          STOCK_CONTAINER_BIND: '1',
          STOCK_PORT: String(rp1),
          STOCK_COMPAT_PORT: String(rp2),
        };
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        const remigHandle = await startContainerServerInProcess({
          env: remigEnv,
          containerRootForTest: appRoot,
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
          isContainerRuntime: () => true,
          readMountInfo: () => buildLivePaperSixMountInfo(paths),
          livePaperDnsLookupForTest: testDns,
          livePaperKernelConnectRewriteForTest: () => ({ host: '127.0.0.1', port: mockHttpsPort }),
          livePaperRetryDelaysMs: [],
          registerProcessSignals: false,
          silent: true,
        });
        try {
          assert.equal(remigHandle.store.autopilotRestartContext().priorArmed, false);
          const newMarker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
          assert.equal(newMarker.completed, true);
          assert.notEqual(newMarker.ledgerInstanceId, savedMarker.ledgerInstanceId);
        } finally {
          await remigHandle.stop();
          if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
          else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
        }

        // ② 손상/부분 마커('{broken-json' 및 completed: false)는 완료로 인정하지 않고 안전하게 disarmed 재적용!
        for (const corruptPayload of [
          '{broken-partial-json',
          JSON.stringify({
            schema: LIVE_PAPER_BOOT_MARKER_SCHEMA,
            mode: 'live_paper',
            completed: false,
            ledgerInstanceId: randomUUID().toLowerCase(),
            workspaceDbDevIno: '1:1',
            schemaVersion: 1,
            initializedAt: new Date().toISOString(),
          }),
        ]) {
          for (const suffix of ['', '-wal', '-shm', '-journal']) {
            rmSync(`${wsDbPath}${suffix}`, { force: true });
          }
          createRealLiveWorkspaceSqlite(wsDbPath, {
            priorArmed: true,
            armedDay: '2026-12-24',
          });
          writeFileSync(markerPath, corruptPayload, { mode: 0o600 });
          chmodSync(markerPath, 0o600);

          const [cp1, cp2] = await allocateFreeLoopbackPorts(2);
          const corruptEnv: NodeJS.ProcessEnv = {
            HOME: homeDir,
            GON_STOCK_CONTAINER_MODE: 'live_paper',
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: String(cp1),
            STOCK_COMPAT_PORT: String(cp2),
          };
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
          const corruptHandle = await startContainerServerInProcess({
            env: corruptEnv,
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
            livePaperDnsLookupForTest: testDns,
            livePaperKernelConnectRewriteForTest: () => ({
              host: '127.0.0.1',
              port: mockHttpsPort,
            }),
            livePaperRetryDelaysMs: [],
            registerProcessSignals: false,
            silent: true,
          });
          try {
            assert.equal(corruptHandle.store.autopilotRestartContext().priorArmed, false);
            const repaired = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<
              string,
              unknown
            >;
            assert.equal(repaired.completed, true);
          } finally {
            await corruptHandle.stop();
            if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
            else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
          }
        }

        // ③ 마커 쓰기 실패 주입 시: 트래픽 게이트 미개방 상태에서 시작된 서버 handle.stop()이 실제로 호출되고 리스너 포트(fp1, fp2)가 완전히 닫힘을 단언!
        {
          const {
            appRoot: failAppRoot,
            homeDir: failHomeDir,
            paths: failPaths,
          } = scaffoldLivePaperContainerTree(join(root, 'marker-write-fail-stop'));
          createRealLiveWorkspaceSqlite(join(failPaths.dataDir, 'workspace.sqlite'), {
            priorArmed: true,
            armedDay: '2026-12-24',
          });
          writeMachineAuthJson0600(failPaths.infisicalAuthFilePath);

          const [fp1, fp2] = await allocateFreeLoopbackPorts(2);
          const failEnv: NodeJS.ProcessEnv = {
            HOME: failHomeDir,
            GON_STOCK_CONTAINER_MODE: 'live_paper',
            HOST: '0.0.0.0',
            STOCK_CONTAINER_BIND: '1',
            STOCK_PORT: String(fp1),
            STOCK_COMPAT_PORT: String(fp2),
          };

          let handleStopCalled = false;
          let guardStillInstalledDuringStop = false;
          let capturedStartedHandle: {
            readonly primaryServer: { readonly listening: boolean };
            readonly store: { readonly isOpen: boolean };
          } | null = null;
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
          try {
            await assert.rejects(
              () =>
                startContainerServerInProcess({
                  env: failEnv,
                  containerRootForTest: failAppRoot,
                  expectedUid: curUid,
                  expectedGid: curGid,
                  getUid: () => curUid,
                  getGid: () => curGid,
                  isContainerRuntime: () => true,
                  readMountInfo: () => buildLivePaperSixMountInfo(failPaths),
                  livePaperDnsLookupForTest: testDns,
                  livePaperKernelConnectRewriteForTest: () => ({
                    host: '127.0.0.1',
                    port: mockHttpsPort,
                  }),
                  livePaperRetryDelaysMs: [],
                  registerProcessSignals: false,
                  silent: true,
                  onBeforeCommitLivePaperBootMarkerForTest: ({ handle: started }) => {
                    capturedStartedHandle = started;
                    assert.equal(started.primaryServer.listening, true);
                    const origStop = started.stop.bind(started);
                    Object.defineProperty(started, 'stop', {
                      configurable: true,
                      value: async () => {
                        handleStopCalled = true;
                        // handle.stop()이 outboundGuard.uninstall()보다 먼저 호출되는지 확인(childProcess.spawn이 여전히 가드 상태)
                        try {
                          childProcess.spawn('echo', ['probe']);
                        } catch (e) {
                          if (
                            e instanceof ContainerBootstrapError &&
                            e.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN'
                          ) {
                            guardStillInstalledDuringStop = true;
                          }
                        }
                        return await origStop();
                      },
                    });
                    // stateDir 쓰기 권한을 0500으로 잠가 실제 commitLivePaperFirstBootMarkerAtomic openSync 실패 유도
                    chmodSync(failPaths.stateDir, 0o500);
                  },
                }),
            );
          } finally {
            chmodSync(failPaths.stateDir, 0o700);
            if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
            else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
          }

          assert.equal(handleStopCalled, true, '마커 쓰기 실패 시 시작된 서버 handle.stop()이 호출되어야 한다');
          assert.equal(
            guardStillInstalledDuringStop,
            true,
            'handle.stop()은 outboundGuard.uninstall() 이전에 완료되어야 한다',
          );
          assert.ok(capturedStartedHandle !== null);
          assert.equal(
            (capturedStartedHandle as { primaryServer: { listening: boolean } }).primaryServer
              .listening,
            false,
          );
          assert.equal(
            (capturedStartedHandle as { store: { isOpen: boolean } }).store.isOpen,
            false,
          );

          // 두 리스너 포트(fp1, fp2)가 실제로 닫혀 연결 거부(ECONNREFUSED)됨을 단언
          for (const closedPort of [fp1, fp2]) {
            await assert.rejects(
              () =>
                new Promise<void>((res, rej) => {
                  const probe = net.createConnection({ host: '127.0.0.1', port: closedPort });
                  probe.once('connect', () => {
                    probe.destroy();
                    res();
                  });
                  probe.once('error', (err) => {
                    probe.destroy();
                    rej(err);
                  });
                }),
            );
          }

          // 주입되었던 KIS_* 시크릿도 전량 소거되었음을 확인
          assert.deepEqual(
            Object.keys(failEnv).filter((k) => k.startsWith('KIS_') || k.startsWith('INFISICAL_')),
            [],
          );
        }
      }
    }
  } finally {
    await new Promise<void>((res) => mockHttpsServer.close(() => res()));
    sandbox.cleanup();
  }
});

test('4. [조건 3] installLivePaperOutboundGuard 튜플 허용목록 · 실전 KIS(:21000/openapi) 차단 · 사설망/링크로컬/::ffff:* · DNS-소켓 일치 · 프록시/Unix 소켓/CLI 차단 통합 검증', async () => {
  const { key: tlsKey, cert: tlsCert } = generateTestSelfSignedCert([
    'openapivts.koreainvestment.com',
    'opendart.fss.or.kr',
  ]);
  const prevTlsReject = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  const httpsMock = https.createServer({ key: tlsKey, cert: tlsCert }, (req, res) => {
    if (req.url === '/redirect-out') {
      res.writeHead(302, { location: 'https://evil.example.com/steal' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, host: req.headers.host, url: req.url }));
  });
  await new Promise<void>((res, rej) => {
    httpsMock.once('error', rej);
    httpsMock.listen(0, '127.0.0.1', () => res());
  });
  const httpsMockPort = (httpsMock.address() as AddressInfo).port;

  const wsHttpServer = http.createServer((_req, res) => {
    res.writeHead(200).end('PLAIN_HTTP_SHOULD_BE_BLOCKED');
  });
  const wss = new WebSocketServer({ server: wsHttpServer, path: '/tryitout' });
  wss.on('connection', (socket) => {
    socket.send('VTS_WS_31000_CONNECTED');
  });
  await new Promise<void>((res, rej) => {
    wsHttpServer.once('error', rej);
    wsHttpServer.listen(0, '127.0.0.1', () => res());
  });
  const wsMockPort = (wsHttpServer.address() as AddressInfo).port;

  const loopbackHttp = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ loopback: true }));
  });
  await new Promise<void>((res, rej) => {
    loopbackHttp.once('error', rej);
    loopbackHttp.listen(0, '127.0.0.1', () => res());
  });
  const loopbackPort = (loopbackHttp.address() as AddressInfo).port;

  // 공인 IP 검증 단위 매트릭스 (사설망 · CGNAT · 루프백 · 링크로컬/IMDS · ULA · IANA 특수 목적/문서 대역 · 모든 ::ffff:*)
  for (const blockedIp of [
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.254',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.0.0.11',
    '169.254.169.254',
    '169.254.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.0.5',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.254',
    '198.51.100.1',
    '203.0.113.10',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '100::1',
    '2001:db8::1',
    '2001::1',
    '2001:2::1',
    '2001:10::1',
    '2001:1f:ffff::1',
    '2001:20::1',
    '2001:2f:ffff::1',
    '3fff::1',
    '3fff:fff:ffff::1',
    'fe80::1',
    'fe80::1%eth0',
    'fc00::1',
    'fd12:3456:789a::1',
    'ff00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:192.168.0.5',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:93.184.216.34',
    '0:0:0:0:0:ffff:93.184.216.34',
    '64:ff9b::192.168.0.5',
  ]) {
    assert.equal(
      isGloballyRoutablePublicIp(blockedIp),
      false,
      `비공인/IANA 특수목적 또는 매핑 IP(${blockedIp})는 반드시 차단되어야 한다`,
    );
  }
  for (const allowedPublicIp of [
    '93.184.216.34',
    '151.101.1.69',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
  ]) {
    assert.equal(isGloballyRoutablePublicIp(allowedPublicIp), true);
  }

  // 공식 수집 HTTPS(:443) 도메인 12종(장전 공식 피드 7종 포함) 전수 등록 확인
  for (const officialHost of [
    'opendart.fss.or.kr',
    'dart.fss.or.kr',
    'new.real.download.dws.co.kr',
    'fred.stlouisfed.org',
    'api.stlouisfed.org',
    'cdn-api.cboe.com',
    'www.federalreserve.gov',
    'www.samsungfund.com',
    'investments.miraeasset.com',
    'news.samsung.com',
    'nvidianews.nvidia.com',
    'blogs.nvidia.com',
    'www.bok.or.kr',
    'www.ecb.europa.eu',
  ]) {
    assert.ok(LIVE_PAPER_OFFICIAL_HTTPS_443_HOSTS.includes(officialHost));
  }

  let simulatedResolvedIpByHost: Record<string, string> = {
    'openapivts.koreainvestment.com': '93.184.216.34',
    'ops.koreainvestment.com': '151.101.1.69',
    'opendart.fss.or.kr': '104.18.32.7',
    'app.infisical.com': '151.101.65.69',
  };

  const guard = installLivePaperOutboundGuard({
    infisicalOrigin: 'https://app.infisical.com',
    allowedLoopbackHttpPorts: [loopbackPort],
    createError: (code, msg) => new ContainerBootstrapError(code, msg),
    dnsLookupForTest: (hostname, optsOrCb, maybeCb) => {
      const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as (
        err: Error | null,
        addr: unknown,
        fam?: number,
      ) => void;
      const all = Boolean(
        optsOrCb && typeof optsOrCb === 'object' && (optsOrCb as { all?: boolean }).all,
      );
      const ip = simulatedResolvedIpByHost[hostname] ?? '1.1.1.1';
      const fam = net.isIP(ip) || 4;
      process.nextTick(() => {
        if (all) cb(null, [{ address: ip, family: fam }]);
        else cb(null, ip, fam);
      });
    },
    kernelConnectRewriteForTest: ({ hostname, port }) => {
      if (hostname === 'openapivts.koreainvestment.com' && port === 29443) {
        return { host: '127.0.0.1', port: httpsMockPort };
      }
      if (hostname === 'opendart.fss.or.kr' && port === 443) {
        return { host: '127.0.0.1', port: httpsMockPort };
      }
      if (hostname === 'ops.koreainvestment.com' && port === 31000) {
        return { host: '127.0.0.1', port: wsMockPort };
      }
      return null;
    },
  });

  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    // 1) 허용 튜플 성공: KIS VTS REST (:29443), 공식 수집 (:443), KIS VTS WS (:31000), 허용 루프백 포트
    const vtsRes = await fetch('https://openapivts.koreainvestment.com:29443/uapi/test');
    assert.equal(vtsRes.status, 200);

    const dartRes = await fetch('https://opendart.fss.or.kr/api/list.json');
    assert.equal(dartRes.status, 200);

    const loopRes = await fetch(`http://127.0.0.1:${loopbackPort}/health`);
    assert.equal(loopRes.status, 200);

    const wsMsg = await new Promise<string>((res, rej) => {
      const ws = new WebSocket('ws://ops.koreainvestment.com:31000/tryitout');
      ws.once('message', (data) => {
        const text = data.toString();
        ws.close();
        res(text);
      });
      ws.once('error', rej);
    });
    assert.equal(wsMsg, 'VTS_WS_31000_CONNECTED');

    // 2) 30x 리다이렉트 강제 차단 (호출자가 redirect: 'follow'를 지정해도 redirect: 'error' 강제)
    await assert.rejects(
      () =>
        fetch('https://openapivts.koreainvestment.com:29443/redirect-out', {
          redirect: 'follow',
        }),
    );

    // 3) 실전 KIS REST(openapi.koreainvestment.com) 및 실전 KIS WS(ops.koreainvestment.com:21000) 전면 차단
    await assert.rejects(
      () => fetch('https://openapi.koreainvestment.com:9443/oauth2/tokenP'),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    assert.throws(
      () =>
        new WebSocket('ws://ops.koreainvestment.com:21000/tryitout'),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    // ops.koreainvestment.com:31000에 WS Upgrade 없이 일반 HTTP 요청 시 차단
    await assert.rejects(
      () => fetch('http://ops.koreainvestment.com:31000/tryitout'),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    // openapivts.koreainvestment.com에 잘못된 포트(:443)로 요청 시 차단
    await assert.rejects(
      () => fetch('https://openapivts.koreainvestment.com/uapi/test'),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    // 비허용 루프백 포트 차단
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${loopbackPort === 65000 ? 65001 : 65000}/`),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );

    // 4) DNS Rebinding으로 허용 도메인이 사설망/IMDS/루프백/::ffff:* IP를 반환하면 fetch/WS/dns.lookup 모두 차단
    for (const rebindIp of [
      '192.168.0.5',
      '10.0.0.8',
      '172.18.0.2',
      '100.64.1.2',
      '0.0.0.0',
      '169.254.169.254',
      '127.0.0.1',
      '192.0.2.1',
      '198.51.100.1',
      '203.0.113.10',
      '2001:db8::1',
      '2001:10::1',
      '2001:20::1',
      '3fff::1',
      'ff00::1',
      'fe80::1',
      'fc00::1',
      '::ffff:192.168.0.5',
      '::ffff:127.0.0.1',
    ]) {
      simulatedResolvedIpByHost = {
        ...simulatedResolvedIpByHost,
        'openapivts.koreainvestment.com': rebindIp,
        'ops.koreainvestment.com': rebindIp,
      };
      await assert.rejects(
        () => dnsPromises.lookup('openapivts.koreainvestment.com'),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      );
      await assert.rejects(() =>
        fetch('https://openapivts.koreainvestment.com:29443/uapi/rebind'),
      );
      await assert.rejects(
        () =>
          new Promise((res, rej) => {
            const ws = new WebSocket('ws://ops.koreainvestment.com:31000/tryitout');
            ws.once('open', () => {
              ws.close();
              res('OPENED_UNEXPECTEDLY');
            });
            ws.once('error', rej);
          }),
      );
    }

    // 정상 공인 IP 복원 후 DNS 결과-소켓 연결 IP+포트 핀닝 및 프로토콜-포트 바인딩 검증
    simulatedResolvedIpByHost = {
      ...simulatedResolvedIpByHost,
      'openapivts.koreainvestment.com': '93.184.216.34',
    };
    const resolved = await dnsPromises.lookup('openapivts.koreainvestment.com');
    assert.equal(resolved.address, '93.184.216.34');

    // DNS로 해석되지 않은 임의 공인 IP(8.8.4.4:29443)로 직접 소켓 연결 시 즉시 차단!
    assert.throws(
      () => {
        const s = new net.Socket();
        s.connect(29443, '8.8.4.4');
      },
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );

    // 93.184.216.34는 openapivts.koreainvestment.com(:29443) 전용이므로 다른 포트(:21000)로 연결 시 차단!
    assert.throws(
      () => {
        const s = new net.Socket();
        s.connect(21000, '93.184.216.34');
      },
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );

    // [Major 4.1] TLS 전용 HTTPS 포트(:443, :29443) 및 WS 전용 포트(:31000)로의 비인가 평문 net.Socket.prototype.connect 직접 호출 차단!
    for (const [plainHost, plainPort] of [
      ['opendart.fss.or.kr', 443],
      ['openapivts.koreainvestment.com', 29443],
      ['93.184.216.34', 29443],
      ['ops.koreainvestment.com', 31000],
    ] as const) {
      assert.throws(
        () => {
          const s = new net.Socket();
          s.connect(plainPort, plainHost);
        },
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      );
    }

    // [Major 4.1] 별도 실행 영역(child_process 7종 + worker_threads.Worker) 가드 우회 생성 전면 차단!
    for (const blockedInvoke of [
      () => childProcess.spawn('node', ['-v']),
      () => childProcess.spawnSync('node', ['-v']),
      () => childProcess.exec('node -v'),
      () => childProcess.execSync('node -v'),
      () => childProcess.execFile('node', ['-v']),
      () => childProcess.execFileSync('node', ['-v']),
      () => childProcess.fork('scripts/start-container.ts'),
      () => new workerThreads.Worker('1+1', { eval: true }),
      () => new NamedWorkerThread('1+1', { eval: true }),
    ]) {
      assert.throws(
        blockedInvoke,
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
      );
    }

    // 5) Unix 도메인 소켓, HTTP CONNECT / forward-proxy URI, Host 헤더 스푸핑, 커스텀 DNS 서버 변경, UDP 외부 송신 차단
    assert.throws(
      () => {
        const s = new net.Socket();
        s.connect('/tmp/gon-unauthorized.sock');
      },
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    assert.throws(
      () => tls.connect({ path: '/tmp/gon-unauthorized-tls.sock' }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    assert.throws(
      () =>
        http.request({
          host: '127.0.0.1',
          port: loopbackPort,
          method: 'CONNECT',
          path: 'evil.example.com:443',
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_PROXY_FORBIDDEN',
    );
    assert.throws(
      () =>
        http.request({
          host: '127.0.0.1',
          port: loopbackPort,
          path: 'http://evil.example.com/proxy',
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_PROXY_FORBIDDEN',
    );
    await assert.rejects(
      () =>
        fetch('https://openapivts.koreainvestment.com:29443/uapi/test', {
          headers: { Host: 'openapi.koreainvestment.com:9443' },
        }),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_PROXY_FORBIDDEN',
    );
    assert.throws(
      () => dns.setServers(['8.8.8.8']),
      (err: unknown) =>
        err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
    );
    const udpSock = dgram.createSocket('udp4');
    try {
      assert.throws(
        () => udpSock.send(Buffer.from('dns'), 53, '8.8.8.8'),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'LIVE_PAPER_OUTBOUND_FORBIDDEN',
      );
    } finally {
      udpSock.close();
    }

    // 6) morning-analysis 외부 CLI 자식 프로세스 경로 비활성화 검증
    const prevMode = process.env.GON_STOCK_CONTAINER_MODE;
    process.env.GON_STOCK_CONTAINER_MODE = 'live_paper';
    try {
      await assert.rejects(
        () =>
          analyzeCollectedDocuments(
            [
              {
                item: {
                  publisher: '한국은행 통화정책',
                  title: '통화정책방향',
                  url: 'https://www.bok.or.kr/portal/bbs/P0000559/view.do?nttId=1',
                  publishedAt: '2026-12-24T00:00:00.000Z',
                },
                text: '한국은행 금융통화위원회는 기준금리를 현 수준에서 유지하기로 결정하였다.'.repeat(10),
              },
            ],
            'claude-opus-5-5',
          ),
        /외부 CLI 자식 프로세스\(morning-analysis\) 실행이 비활성화/,
      );
    } finally {
      if (prevMode === undefined) delete process.env.GON_STOCK_CONTAINER_MODE;
      else process.env.GON_STOCK_CONTAINER_MODE = prevMode;
    }
  } finally {
    guard.uninstall();
    if (prevTlsReject === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTlsReject;
    wss.close();
    await Promise.all([
      new Promise<void>((res) => httpsMock.close(() => res())),
      new Promise<void>((res) => wsHttpServer.close(() => res())),
      new Promise<void>((res) => loopbackHttp.close(() => res())),
    ]);
  }
});

test('5. [조건 4] 양방향 DEMO <-> live_paper 원장·시크릿 혼입 하드 차단 및 원본 무변조 검증', () => {
  const sandbox = createIsolatedSandbox('gon-p2-bidirectional-');
  const root = sandbox.fixtureRoot;
  try {
    const curUid = lstatSync(root).uid;
    const curGid = lstatSync(root).gid;

    // (5-a) live_paper 모드에 .gon-stock03-demo-ledger.json 마커가 존재하면 LIVE_PAPER_DEMO_LEDGER_FORBIDDEN 즉시 정지
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'lp-with-demo-marker'),
      );
      const wsPath = join(paths.dataDir, 'workspace.sqlite');
      createRealLiveWorkspaceSqlite(wsPath);
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);
      writeFileSync(
        paths.demoMarkerPath,
        `${JSON.stringify({
          schema: DEMO_LEDGER_MARKER_SCHEMA,
          mode: 'demo',
          createdAt: '2026-12-24T00:00:00.000Z',
          ledgerId: randomUUID().toLowerCase(),
        })}\n`,
        { mode: 0o600 },
      );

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
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN',
      );
    }

    // (5-b) 마커 파일이 삭제되었더라도 workspace.sqlite 내부에 _gon_demo_ledger_origin 테이블이 남아 있으면
    //       원본 DB 무변조 TMPDIR 사본 판독으로 LIVE_PAPER_DEMO_LEDGER_FORBIDDEN 즉시 정지!
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'lp-with-demo-table'),
      );
      const wsPath = join(paths.dataDir, 'workspace.sqlite');
      initializeFreshDemoLedgerWithOrigin(wsPath, paths.demoMarkerPath);
      // 공격자/실수로 마커 파일만 삭제한 상황 시뮬레이션
      rmSync(paths.demoMarkerPath);
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);

      const beforeSha = sha256File(wsPath);
      const beforeStat = lstatSync(wsPath, { bigint: true });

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
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError &&
          err.code === 'LIVE_PAPER_DEMO_LEDGER_FORBIDDEN',
      );

      // 원본 SQLite 바이트·mtime·사이드카 부재 100% 불변 단언
      assert.equal(sha256File(wsPath), beforeSha);
      assert.equal(lstatSync(wsPath, { bigint: true }).mtimeNs, beforeStat.mtimeNs);
      assert.equal(existsSync(`${wsPath}-wal`), false);
      assert.equal(existsSync(`${wsPath}-shm`), false);
    }

    // (5-c) live_paper에서 /app/secrets가 rw로 마운트되거나 하위 서브마운트가 있으면 CONTAINER_REQUIRED_MOUNT_MISSING 차단
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'lp-bad-secrets-mount'),
      );
      createRealLiveWorkspaceSqlite(join(paths.dataDir, 'workspace.sqlite'));
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);

      for (const mountInfo of [
        buildLivePaperSixMountInfo(paths, { secretsWritable: true }),
        buildLivePaperSixMountInfo(paths, { addSecretsSubmount: true }),
      ]) {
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
              getUid: () => curUid,
              getGid: () => curGid,
              isContainerRuntime: () => true,
              readMountInfo: () => mountInfo,
            }),
          (err: unknown) =>
            err instanceof ContainerBootstrapError &&
            err.code === 'CONTAINER_REQUIRED_MOUNT_MISSING',
        );
      }
    }

    // (5-d) 역방향(DEMO 모드 강화): /app/secrets 마운트 감지 또는 /app/secrets/infisical-auth.json 존재 시 즉시 DEMO_MODE_SECRET_FORBIDDEN 차단!
    {
      const { appRoot, homeDir, paths } = scaffoldLivePaperContainerTree(
        join(root, 'demo-with-secrets-mount'),
      );
      // 파일이 없어도 /app/secrets가 mountinfo에 마운트되어 있으면 즉시 차단
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: {
              HOME: homeDir,
              GON_STOCK_CONTAINER_MODE: 'demo',
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
            },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildLivePaperSixMountInfo(paths),
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'DEMO_MODE_SECRET_FORBIDDEN',
      );

      // 마운트가 없더라도 /app/secrets/infisical-auth.json 파일이 존재하면 즉시 차단
      writeMachineAuthJson0600(paths.infisicalAuthFilePath);
      assert.throws(
        () =>
          bootstrapContainerEnvironment({
            env: {
              HOME: homeDir,
              GON_STOCK_CONTAINER_MODE: 'demo',
              HOST: '0.0.0.0',
              STOCK_CONTAINER_BIND: '1',
            },
            containerRootForTest: appRoot,
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
            isContainerRuntime: () => true,
            readMountInfo: () => buildDemoFiveMountInfo(paths),
          }),
        (err: unknown) =>
          err instanceof ContainerBootstrapError && err.code === 'DEMO_MODE_SECRET_FORBIDDEN',
      );
    }
  } finally {
    sandbox.cleanup();
  }
});

test('6. [조건 5 · 6] container-preflight.ts --mode live_paper 및 홈서버 systemd · 로컬 SSH 터널 · 런북 정적 계약 검증', () => {
  const sandbox = createIsolatedSandbox('gon-p2-preflight-ops-');
  const root = sandbox.fixtureRoot;
  try {
    const curUid = lstatSync(root).uid;
    const curGid = lstatSync(root).gid;
    const isolatedHome = join(root, 'isolated-home');
    mkdirSync(isolatedHome, { mode: 0o700 });

    // CLI 인자 파서 검증
    assert.deepEqual(parseContainerPreflightArgs([]), {
      repoDir: undefined,
      mode: 'demo',
      prepare: false,
      json: false,
    });
    assert.deepEqual(parseContainerPreflightArgs(['--mode', 'live_paper', '--prepare']), {
      repoDir: undefined,
      mode: 'live_paper',
      prepare: true,
      json: false,
    });
    assert.throws(
      () => parseContainerPreflightArgs(['--mode', 'invalid']),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_CLI_ARG_INVALID',
    );

    // (6-a) --mode live_paper --prepare -> 6대 디렉터리(0700) 생성 -> 파일 배치 전 검증 거부 -> 배치 후 통과
    const repo = join(root, 'preflight-lp-repo');
    mkdirSync(repo, { mode: 0o700 });
    copyFileSync(join(REPO_ROOT, 'docker-compose.yml'), join(repo, 'docker-compose.yml'));
    copyFileSync(
      join(REPO_ROOT, 'docker-compose.live-paper.yml'),
      join(repo, 'docker-compose.live-paper.yml'),
    );

    const prepSummary = runContainerPreflight({
      repoDir: repo,
      mode: 'live_paper',
      prepare: true,
      env: { HOME: isolatedHome },
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    assert.equal(prepSummary.ok, true);
    assert.equal(prepSummary.mode, 'live_paper');
    assert.equal(prepSummary.verifiedDirs.length, 6);
    assert.equal(lstatSync(join(repo, 'volumes', 'secrets')).mode & 0o777, 0o700);

    // infisical-auth.json 미존재 시 prepare=false 검증 거부
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repo,
          mode: 'live_paper',
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_AUTH_FILE_INVALID',
    );

    const authPath = join(repo, 'volumes', 'secrets', 'infisical-auth.json');
    const authSentinel = 'PREFLIGHT_SECRET_DO_NOT_LEAK_7741';
    writeMachineAuthJson0600(authPath, { clientSecret: authSentinel });

    // workspace.sqlite 미존재 시 prepare=false 검증 거부
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repo,
          mode: 'live_paper',
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_UNMARKED_OR_UNSAFE_DB',
    );

    // DEMO 출처 테이블이 들어 있는 DB 배치 시 PREFLIGHT_DEMO_LEDGER_FORBIDDEN 차단
    const wsPath = join(repo, 'data', 'ledger', 'workspace.sqlite');
    const tmpDemoDb = new DatabaseSync(wsPath);
    tmpDemoDb.exec(`CREATE TABLE ${DEMO_LEDGER_ORIGIN_TABLE} (ledger_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);`);
    tmpDemoDb.close();
    chmodSync(wsPath, 0o600);

    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repo,
          mode: 'live_paper',
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_DEMO_LEDGER_FORBIDDEN',
    );
    rmSync(wsPath, { force: true });

    // 정상 실원장 배치 후 하드링크/권한/심볼릭/Compose 시크릿 오염 변조 차단 확인
    createRealLiveWorkspaceSqlite(wsPath);

    // nlink > 1 하드링크 인증 파일 거부 (시크릿 값 비노출!)
    const hardlinkPath = join(repo, 'volumes', 'secrets', 'extra-link.json');
    linkSync(authPath, hardlinkPath);
    try {
      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: repo,
            mode: 'live_paper',
            prepare: false,
            env: { HOME: isolatedHome },
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ContainerPreflightError);
          assert.equal(err.code, 'PREFLIGHT_AUTH_FILE_INVALID');
          assert.equal(err.message.includes(authSentinel), false);
          return true;
        },
      );
    } finally {
      rmSync(hardlinkPath, { force: true });
    }

    // 심볼릭 링크 인증 파일 거부
    const symAuthDir = join(root, 'outside-secret.json');
    writeMachineAuthJson0600(symAuthDir);
    rmSync(authPath);
    symlinkSync(symAuthDir, authPath);
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repo,
          mode: 'live_paper',
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_SYMLINK_FORBIDDEN',
    );
    rmSync(authPath);
    writeMachineAuthJson0600(authPath, { clientSecret: authSentinel });

    // 정상 통과! (실제 docker compose config --no-interpolate --format json 병합 검증 포함)
    const okSummary = runContainerPreflight({
      repoDir: repo,
      mode: 'live_paper',
      prepare: false,
      env: { HOME: isolatedHome },
      expectedUid: curUid,
      expectedGid: curGid,
      getUid: () => curUid,
      getGid: () => curGid,
    });
    assert.equal(okSummary.ok, true);
    assert.equal(okSummary.mergedComposeVerified, true);
    assert.equal(JSON.stringify(okSummary).includes(authSentinel), false);

    // (Major 3-a) 블록형 Compose environment에 INFISICAL_AUTH_FILE 주입 시 PREFLIGHT_COMPOSE_SECRET_ENV_FORBIDDEN 차단
    const origLiveCompose = readFileSync(join(repo, 'docker-compose.live-paper.yml'), 'utf8');
    writeFileSync(
      join(repo, 'docker-compose.live-paper.yml'),
      origLiveCompose.replace(
        'GON_STOCK_CONTAINER_MODE: "live_paper"',
        'GON_STOCK_CONTAINER_MODE: "live_paper"\n      INFISICAL_AUTH_FILE: "/app/secrets/infisical-auth.json"',
      ),
      'utf8',
    );
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repo,
          mode: 'live_paper',
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) =>
        err instanceof ContainerPreflightError &&
        err.code === 'PREFLIGHT_COMPOSE_SECRET_ENV_FORBIDDEN',
    );

    // (Major 3-b) 인라인 플로우 environment: { ... } 매핑 우회 시에도 실제 Docker 병합 JSON 검사로 PREFLIGHT_COMPOSE_SECRET_ENV_FORBIDDEN 차단 + 비밀값 비출력!
    const inlineSecretVal = 'INLINE_COMPOSE_SECRET_NEVER_PRINT_9044';
    writeFileSync(
      join(repo, 'docker-compose.live-paper.yml'),
      origLiveCompose.replace(
        '    environment:\n      GON_STOCK_CONTAINER_MODE: "live_paper"',
        `    environment: { GON_STOCK_CONTAINER_MODE: "live_paper", INFISICAL_TOKEN: "${inlineSecretVal}" }`,
      ),
      'utf8',
    );
    assert.throws(
      () =>
        runContainerPreflight({
          repoDir: repo,
          mode: 'live_paper',
          prepare: false,
          env: { HOME: isolatedHome },
          expectedUid: curUid,
          expectedGid: curGid,
          getUid: () => curUid,
          getGid: () => curGid,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContainerPreflightError);
        assert.equal(err.code, 'PREFLIGHT_COMPOSE_SECRET_ENV_FORBIDDEN');
        assert.match(err.message, /INFISICAL_TOKEN/);
        assert.equal(err.message.includes(inlineSecretVal), false);
        return true;
      },
    );

    // (Major 3-c) !override 태그 누락으로 인한 포트 병합(3개 포트 누적) 또는 비루프백(0.0.0.0) 포트 병합 즉시 차단!
    for (const badPortsOverride of [
      origLiveCompose.replace(
        '    ports: !override\n      - "127.0.0.1:4304:4304"\n      - "127.0.0.1:4303:4303"',
        '    ports:\n      - "127.0.0.1:4305:4304"',
      ),
      origLiveCompose.replace(
        '    ports: !override\n      - "127.0.0.1:4304:4304"\n      - "127.0.0.1:4303:4303"',
        '    ports: !override\n      - "0.0.0.0:4304:4304"\n      - "127.0.0.1:4303:4303"',
      ),
      origLiveCompose.replace(
        '    ports: !override\n      - "127.0.0.1:4304:4304"\n      - "127.0.0.1:4303:4303"',
        '    ports: [ "0.0.0.0:4304:4304", "127.0.0.1:4303:4303" ]',
      ),
    ]) {
      writeFileSync(join(repo, 'docker-compose.live-paper.yml'), badPortsOverride, 'utf8');
      assert.throws(
        () =>
          runContainerPreflight({
            repoDir: repo,
            mode: 'live_paper',
            prepare: false,
            env: { HOME: isolatedHome },
            expectedUid: curUid,
            expectedGid: curGid,
            getUid: () => curUid,
            getGid: () => curGid,
          }),
        (err: unknown) =>
          err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_COMPOSE_INVALID',
      );
    }
    writeFileSync(join(repo, 'docker-compose.live-paper.yml'), origLiveCompose, 'utf8');

    // (R2 Minor 3) resolveMergedComposeConfigViaDockerCli: timeout(15_000ms 기본) · CLI 실패 · 비JSON 출력 Fail-Closed 및 비밀값 비노출 단위 검증
    {
      const preflightSrc = readFileSync(
        join(REPO_ROOT, 'scripts', 'container-preflight.ts'),
        'utf8',
      );
      assert.match(preflightSrc, /timeout:\s*cliOverridesForTest\?\.timeoutMs\s*\?\?\s*15_000/);

      const stubDir = join(root, 'docker-cli-stubs');
      mkdirSync(stubDir, { mode: 0o700 });
      const cliCanary = 'DOCKER_CLI_RAW_SECRET_NEVER_PRINT_6192';

      const failStub = join(stubDir, 'docker-fail.sh');
      writeFileSync(failStub, `#!/bin/sh\necho "${cliCanary}" >&2\nexit 1\n`, { mode: 0o700 });
      chmodSync(failStub, 0o700);
      assert.throws(
        () =>
          resolveMergedComposeConfigViaDockerCli(
            {
              repoDir: repo,
              mode: 'live_paper',
              composeFiles: [
                join(repo, 'docker-compose.yml'),
                join(repo, 'docker-compose.live-paper.yml'),
              ],
            },
            { dockerBin: failStub },
          ),
        (err: unknown) => {
          assert.ok(err instanceof ContainerPreflightError);
          assert.equal(err.code, 'PREFLIGHT_COMPOSE_INVALID');
          assert.equal(err.message.includes(cliCanary), false);
          return true;
        },
      );

      const nonJsonStub = join(stubDir, 'docker-nonjson.sh');
      writeFileSync(nonJsonStub, `#!/bin/sh\necho "NOT_JSON_${cliCanary}"\nexit 0\n`, {
        mode: 0o700,
      });
      chmodSync(nonJsonStub, 0o700);
      assert.throws(
        () =>
          resolveMergedComposeConfigViaDockerCli(
            {
              repoDir: repo,
              mode: 'live_paper',
              composeFiles: [join(repo, 'docker-compose.yml')],
            },
            { dockerBin: nonJsonStub },
          ),
        (err: unknown) => {
          assert.ok(err instanceof ContainerPreflightError);
          assert.equal(err.code, 'PREFLIGHT_COMPOSE_INVALID');
          assert.equal(err.message.includes(cliCanary), false);
          return true;
        },
      );

      const timeoutStub = join(stubDir, 'docker-timeout.sh');
      writeFileSync(timeoutStub, '#!/bin/sh\nsleep 2\n', { mode: 0o700 });
      chmodSync(timeoutStub, 0o700);
      assert.throws(
        () =>
          resolveMergedComposeConfigViaDockerCli(
            {
              repoDir: repo,
              mode: 'demo',
              composeFiles: [join(repo, 'docker-compose.yml')],
            },
            { dockerBin: timeoutStub, timeoutMs: 80 },
          ),
        (err: unknown) =>
          err instanceof ContainerPreflightError && err.code === 'PREFLIGHT_COMPOSE_INVALID',
      );
    }

    // (6-b) 홈서버 systemd 유닛 4쌍 · 로컬 SSH 터널 유닛 · 런북 정적 계약 검증
    const hsDir = join(REPO_ROOT, 'deploy', 'systemd', 'homeserver');
    const hsBackupSvc = readFileSync(join(hsDir, 'gon-stock03-backup.service'), 'utf8');
    const hsBackupTimer = readFileSync(join(hsDir, 'gon-stock03-backup.timer'), 'utf8');
    const hsAlphaSvc = readFileSync(join(hsDir, 'gon-stock03-ai-alpha-scores.service'), 'utf8');
    const hsAlphaTimer = readFileSync(join(hsDir, 'gon-stock03-ai-alpha-scores.timer'), 'utf8');
    const hsAutoArmSvc = readFileSync(join(hsDir, 'gon-stock03-auto-arm.service'), 'utf8');
    const hsAutoArmTimer = readFileSync(join(hsDir, 'gon-stock03-auto-arm.timer'), 'utf8');
    const hsForwardSvc = readFileSync(
      join(hsDir, 'gon-stock03-alpha-forward-paper.service'),
      'utf8',
    );
    const hsForwardTimer = readFileSync(
      join(hsDir, 'gon-stock03-alpha-forward-paper.timer'),
      'utf8',
    );
    const tunnelSvc = readFileSync(
      join(REPO_ROOT, 'deploy', 'systemd', 'local-tunnel', 'gon-stock03-tunnel.service'),
      'utf8',
    );
    const runbook = readFileSync(
      join(REPO_ROOT, 'docs', 'operations', 'homeserver-phase2-live-paper-runbook.md'),
      'utf8',
    );

    // backup.{service,timer}
    assert.match(hsBackupTimer, /OnCalendar=Mon\.\.Fri \*-\*-\* 16:10:00 Asia\/Seoul/);
    assert.match(hsBackupTimer, /Persistent=true/);
    assert.match(hsBackupSvc, /flock[^\n]*\.\/volumes\/state\/prod-ops\.lock/);
    assert.match(
      hsBackupSvc,
      /docker compose -f docker-compose\.yml -f docker-compose\.live-paper\.yml exec -T gon-stock03 node --import tsx scripts\/backup-sqlite\.ts --and-verify --data-dir \/app\/data\/ledger --backup-dir \/app\/volumes\/backups --live-data-dir \/app\/data\/ledger --temp-dir \/app\/volumes\/state\/rehearsal/,
    );

    // ai-alpha-scores.{service,timer}
    assert.match(hsAlphaTimer, /OnCalendar=Mon\.\.Fri \*-\*-\* 17:00:00 Asia\/Seoul/);
    assert.match(hsAlphaTimer, /Persistent=false/);
    assert.match(hsAlphaSvc, /UMask=0077/);
    assert.match(hsAlphaSvc, /Restart=no/);
    assert.match(
      hsAlphaSvc,
      /Environment=INFISICAL_AUTH_FILE=\/data\/gon-stock03\/volumes\/secrets\/infisical-auth\.json/,
    );
    assert.match(hsAlphaSvc, /Environment=XDG_STATE_HOME=%h\/\.local\/state/);
    assert.doesNotMatch(hsAlphaSvc, /^Environment=GON_STOCK_KIS_IPC_DIR=/m);
    assert.match(hsAlphaSvc, /^InaccessiblePaths=-\/data\/gon-stock03\/data\/ledger$/m);
    assert.match(hsAlphaSvc, /^InaccessiblePaths=-\/data\/gon-stock03\/volumes\/backups$/m);
    assert.match(hsAlphaSvc, /^InaccessiblePaths=-\/data\/gon-stock03\/volumes\/state$/m);

    // auto-arm.{service,timer} & alpha-forward-paper.{service,timer}
    assert.match(hsAutoArmTimer, /OnCalendar=Mon\.\.Fri \*-\*-\* 08:40:00 Asia\/Seoul/);
    assert.match(hsAutoArmTimer, /Persistent=false/);
    assert.match(hsAutoArmTimer, /AccuracySec=5s/);
    assert.match(hsAutoArmSvc, /flock -F -w 60 \/tmp\/gon-stock03-kis\.lock/);
    assert.match(hsForwardSvc, /^InaccessiblePaths=-\/data\/gon-stock03\/data\/ledger$/m);
    assert.match(hsForwardTimer, /18:15:00 Asia\/Seoul/);

    // local-tunnel/gon-stock03-tunnel.service
    assert.match(tunnelSvc, /^Conflicts=gon-stock03\.service$/m);
    assert.match(tunnelSvc, /^StartLimitIntervalSec=0$/m);
    assert.match(tunnelSvc, /^Restart=always$/m);
    assert.match(tunnelSvc, /^RestartSec=5$/m);
    assert.match(
      tunnelSvc,
      /-L 127\.0\.0\.1:4303:127\.0\.0\.1:4303 -L 127\.0\.0\.1:4304:127\.0\.0\.1:4304 -N -T -o ExitOnForwardFailure=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ConnectTimeout=10/,
    );

    // runbook 필수 섹션(장후 15:30 이후 3단계 컷오버, UFW + DOCKER-USER 커널 방화벽, prod-ops.lock 공유 및 backup.ts 실제 계약 정합성, Docker 병합 JSON preflight, 실제 앱 PID environ 검사, ECONNREFUSED 위양성 제거 스모크, 17:00 EGW00133, 1분 무손실 원복 Fail-Closed)
    assert.equal(SNAPSHOT_MANIFEST_FILENAME, 'backup-manifest.json');
    assert.match(runbook, /15:30 KST/);
    assert.match(runbook, /6대 차등 스모크/);
    assert.match(runbook, /17:00 KST/);
    assert.match(runbook, /EGW00133/);
    assert.match(runbook, /1분 무손실 원복/);
    assert.match(runbook, /sudo ufw insert 1 deny in on br-gonstocklp/);
    assert.match(runbook, /\/etc\/ufw\/after\.rules/);
    assert.match(
      runbook,
      /iptables -I DOCKER-USER(?: 1)? -i br-gonstocklp -d 192\.168\.0\.0\/16,10\.0\.0\.0\/8,172\.16\.0\.0\/12,169\.254\.0\.0\/16 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP/,
    );
    assert.match(runbook, /KERNEL_FIREWALL_EGRESS_BLOCK_OK/);
    assert.match(runbook, /EHOSTUNREACH/);
    assert.match(runbook, /ENETUNREACH/);
    assert.match(runbook, /REJECTED_NOT_DROPPED:/);
    assert.match(runbook, /\[\\"192\.168\.0\.1\\",80\]/);
    assert.match(runbook, /\.local\/state\/gon-stock03\/prod-ops\.lock/);
    assert.match(runbook, /\.\/volumes\/state\/prod-ops\.lock/);
    assert.match(runbook, /--snapshot-name "\$CUTOVER_SNAP_NAME"/);
    assert.match(runbook, /sqlite_backup_verified.*\| \.targetSnapshotOrFile/);
    assert.doesNotMatch(runbook, /sqlite_backup_verified[^\n]*\.snapshotDir/);
    assert.match(runbook, /backup-manifest\.json/);
    assert.doesNotMatch(runbook, /(?<!backup-)manifest\.json/);
    assert.match(runbook, /STAGING_SHA_FILE="\$\{STAGING_DIR\}\.sha256"/);
    assert.doesNotMatch(runbook, /\$STAGING_DIR\/rollback-transfer\.sha256/);
    assert.match(runbook, /cutover-local-origin\.sha256/);
    assert.match(runbook, /sha256sum -c/);
    assert.match(runbook, /container-preflight\.ts --mode live_paper --json/);
    assert.match(runbook, /mergedComposeVerified == true/);
    assert.match(runbook, /assertZeroSecretsInContainerAppProcEnviron/);
    assert.doesNotMatch(runbook, /config --no-interpolate\s*>\s*\/dev\/null/);
    assert.doesNotMatch(runbook, /\|\|\s*true\b/);
    assert.doesNotMatch(runbook, /ls\s+-[a-zA-Z]*t[a-zA-Z]*[^\n]*snapshot-\*/);

    // 원복 경로 B: 반드시 docker compose down으로 쓰기를 완전 중지·배수한 뒤 호스트 backup-sqlite.ts --and-verify를 실행해야 함
    const rollbackSectionIdx = runbook.indexOf('## 5. 1분 무손실 원복');
    assert.ok(rollbackSectionIdx >= 0);
    const rollbackSection = runbook.slice(rollbackSectionIdx);
    const pathBIdx = rollbackSection.indexOf('경로 B (홈서버 기동 중');
    assert.ok(pathBIdx >= 0);
    const pathBBlock = rollbackSection.slice(pathBIdx);
    const downBeforeBackupIdx = pathBBlock.indexOf(
      'docker compose -f docker-compose.yml -f docker-compose.live-paper.yml down',
    );
    const hostBackupAfterDownIdx = pathBBlock.indexOf(
      'scripts/backup-sqlite.ts --and-verify',
    );
    assert.ok(downBeforeBackupIdx >= 0 && hostBackupAfterDownIdx > downBeforeBackupIdx);
    assert.doesNotMatch(rollbackSection, /exec -T gon-stock03[^\n]*backup-sqlite\.ts/);
  } finally {
    sandbox.cleanup();
  }
});
