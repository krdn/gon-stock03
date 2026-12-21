import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'vite';
import viteConfig from '../vite.config.ts';

async function reserveFreeTestPort(): Promise<number> {
  return await new Promise<number>((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.once('error', rejectPort);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolvePort(port));
    });
  });
}

const TEST_DEV_WEB_PORT = String(await reserveFreeTestPort());
let candidateApiPort = String(await reserveFreeTestPort());
while (candidateApiPort === TEST_DEV_WEB_PORT) {
  candidateApiPort = String(await reserveFreeTestPort());
}
const TEST_DEV_API_PORT = candidateApiPort;
import {
  applyKisRecords,
  applyOptionalRecords,
  DEFAULT_STOCK_PROJECT_ID,
  DEFAULT_INFISICAL_DOMAIN,
  fetchKisSecretsViaUniversalAuth,
  readMachineAuthConfig,
  stripInfisicalEnv,
} from '../scripts/infisical-dev.ts';

const baseConfig = {
  clientId: 'fixture-client-id',
  clientSecret: 'fixture-client-secret',
  projectId: 'fixture-project-id',
  domain: DEFAULT_INFISICAL_DOMAIN,
};

const fullSecrets = [
  { secretKey: 'KIS_APP_KEY', secretValue: 'fixture-app' },
  { secretKey: 'KIS_APP_SECRET', secretValue: 'fixture-secret' },
  { secretKey: 'KIS_CANO', secretValue: '12345678' },
  { secretKey: 'KIS_ACNT_PRDT_CD', secretValue: '01' },
  { secretKey: 'KIS_STRATEGY_CONTRACT', secretValue: 'unexpected-contract' },
];

test('readMachineAuthConfig reads valid env credentials without falling back to CLI and keeps PROJECT_ID-only on CLI', () => {
  const projectIdOnly = readMachineAuthConfig({
    INFISICAL_PROJECT_ID: 'fixture-project-id',
    INFISICAL_AUTH_FILE: '',
  });
  assert.equal(projectIdOnly.kind, 'none');

  const res = readMachineAuthConfig({
    INFISICAL_CLIENT_ID: 'fixture-client-id',
    INFISICAL_CLIENT_SECRET: 'fixture-client-secret',
    INFISICAL_PROJECT_ID: 'fixture-project-id',
    INFISICAL_DOMAIN: 'https://eu.infisical.com/',
  });
  assert.equal(res.kind, 'ok');
  if (res.kind === 'ok') {
    assert.equal(res.config.domain, 'https://eu.infisical.com');
    assert.equal(res.config.projectId, 'fixture-project-id');
  }

  const missingProject = readMachineAuthConfig({
    INFISICAL_CLIENT_ID: 'fixture-client-id',
    INFISICAL_CLIENT_SECRET: 'fixture-client-secret',
  });
  assert.equal(missingProject.kind, 'error');
  if (missingProject.kind === 'error') {
    assert.match(missingProject.reason, /INFISICAL_PROJECT_ID/);
    assert.doesNotMatch(missingProject.reason, /fixture-client/);
  }

  const badDomain = readMachineAuthConfig({
    INFISICAL_CLIENT_ID: 'fixture-client-id',
    INFISICAL_CLIENT_SECRET: 'fixture-client-secret',
    INFISICAL_PROJECT_ID: 'fixture-project-id',
    INFISICAL_DOMAIN: 'http://insecure.local',
  });
  assert.equal(badDomain.kind, 'error');
});

test('readMachineAuthConfig enforces 0600 file, 0700 directory, size, https domain, and rejects symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-infisical-auth-'));
  try {
    const missing = readMachineAuthConfig({}, root);
    assert.equal(missing.kind, 'none');

    const secretsDir = join(root, '.secrets');
    mkdirSync(secretsDir, { mode: 0o700 });
    const filePath = join(secretsDir, 'infisical-dev.json');
    writeFileSync(filePath, JSON.stringify({
      clientId: 'fixture-client-id',
      clientSecret: 'fixture-client-secret',
      projectId: 'fixture-project-id',
    }), { mode: 0o600 });

    const valid = readMachineAuthConfig({}, root);
    assert.equal(valid.kind, 'ok');

    const withEnvDomain = readMachineAuthConfig({ INFISICAL_DOMAIN: 'https://eu.infisical.com/' }, root);
    assert.equal(withEnvDomain.kind, 'ok');
    if (withEnvDomain.kind === 'ok') assert.equal(withEnvDomain.config.domain, 'https://eu.infisical.com');

    const badEnvDomain = readMachineAuthConfig({ INFISICAL_DOMAIN: 'http://insecure.local' }, root);
    assert.equal(badEnvDomain.kind, 'error');

    chmodSync(filePath, 0o644);
    const looseFile = readMachineAuthConfig({}, root);
    assert.equal(looseFile.kind, 'error');
    if (looseFile.kind === 'error') assert.match(looseFile.reason, /0600/);

    chmodSync(filePath, 0o600);
    chmodSync(secretsDir, 0o755);
    const groupReadDir = readMachineAuthConfig({}, root);
    assert.equal(groupReadDir.kind, 'error');
    if (groupReadDir.kind === 'error') assert.match(groupReadDir.reason, /0700/);

    chmodSync(secretsDir, 0o700);
    const linkPath = join(secretsDir, 'link.json');
    symlinkSync(filePath, linkPath);
    const linked = readMachineAuthConfig({ INFISICAL_AUTH_FILE: linkPath }, root);
    assert.equal(linked.kind, 'error');
    if (linked.kind === 'error') assert.match(linked.reason, /심볼릭 링크/);

    const dirLink = join(root, 'linked-dir');
    symlinkSync(secretsDir, dirLink);
    const linkedDirFile = readMachineAuthConfig({ INFISICAL_AUTH_FILE: join(dirLink, 'infisical-dev.json') }, root);
    assert.equal(linkedDirFile.kind, 'error');
    if (linkedDirFile.kind === 'error') assert.match(linkedDirFile.reason, /심볼릭 링크/);

    writeFileSync(filePath, JSON.stringify({
      clientId: 'fixture-client-id',
      clientSecret: 'fixture-client-secret',
      projectId: 'fixture-project-id',
      domain: 'http://insecure.local',
    }), { mode: 0o600 });
    const badFileDomain = readMachineAuthConfig({}, root);
    assert.equal(badFileDomain.kind, 'error');

    writeFileSync(filePath, 'x'.repeat(20_000), { mode: 0o600 });
    const oversized = readMachineAuthConfig({}, root);
    assert.equal(oversized.kind, 'error');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetchKisSecretsViaUniversalAuth verifies v4 query contract, imports override, v3 404 fallback, and hides secrets on errors', async () => {
  const calls: string[] = [];
  const v4 = await fetchKisSecretsViaUniversalAuth(baseConfig, async (url, init) => {
    calls.push(String(url));
    if (String(url).endsWith('/api/v1/auth/universal-auth/login')) {
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.clientId, baseConfig.clientId);
      assert.equal(body.clientSecret, baseConfig.clientSecret);
      return Response.json({ accessToken: 'fixture-jwt-token', expiresIn: 7200 });
    }
    const parsedUrl = new URL(String(url));
    assert.equal(parsedUrl.pathname, '/api/v4/secrets');
    assert.equal(parsedUrl.searchParams.get('projectId'), baseConfig.projectId);
    assert.equal(parsedUrl.searchParams.get('environment'), 'dev');
    assert.equal(parsedUrl.searchParams.get('secretPath'), '/kis');
    assert.equal(parsedUrl.searchParams.get('viewSecretValue'), 'true');
    assert.equal(parsedUrl.searchParams.get('expandSecretReferences'), 'true');
    assert.equal(parsedUrl.searchParams.get('includeImports'), 'true');
    assert.equal(parsedUrl.searchParams.get('recursive'), 'false');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-jwt-token');
    return Response.json({
      imports: [{ secrets: [{ secretKey: 'KIS_APP_KEY', secretValue: 'imported-older-key' }] }],
      secrets: fullSecrets,
    });
  });
  assert.equal(v4.ok, true);
  assert.equal(calls.length, 2);
  if (v4.ok) {
    const env: NodeJS.ProcessEnv = {};
    const applied = applyKisRecords(env, v4.records);
    assert.equal(applied.ok, true);
    assert.equal(env.KIS_APP_KEY, 'fixture-app');
    assert.equal(env.KIS_STRATEGY_CONTRACT, undefined);
  }

  const v3Calls: string[] = [];
  const v3 = await fetchKisSecretsViaUniversalAuth(baseConfig, async url => {
    v3Calls.push(String(url));
    if (String(url).endsWith('/login')) return Response.json({ accessToken: 'fixture-jwt-token' });
    if (String(url).includes('/api/v4/secrets')) return new Response('not found', { status: 404 });
    assert.match(String(url), /\/api\/v3\/secrets\/raw\?/);
    return Response.json({ secrets: fullSecrets });
  });
  assert.equal(v3.ok, true);
  assert.equal(v3Calls.length, 3);

  for (const mode of ['login-401', 'secrets-500', 'bad-json', 'throw'] as const) {
    const bad = await fetchKisSecretsViaUniversalAuth(baseConfig, async url => {
      if (mode === 'throw') throw new Error('fixture-client-secret fixture-jwt-token');
      if (String(url).endsWith('/login')) {
        return mode === 'login-401' ? new Response('fixture-client-secret', { status: 401 }) : Response.json({ accessToken: 'fixture-jwt-token' });
      }
      if (mode === 'bad-json') return new Response('fixture-jwt-token');
      return new Response('fixture-app-secret', { status: 500 });
    });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      for (const secret of ['fixture-client-id', 'fixture-client-secret', 'fixture-jwt-token', 'fixture-app-secret']) {
        assert.ok(!bad.reason.includes(secret));
      }
    }
  }
});

test('applyKisRecords stays all-or-nothing and stripInfisicalEnv removes INFISICAL_* variables', () => {
  const partialEnv: NodeJS.ProcessEnv = {};
  const partial = applyKisRecords(partialEnv, fullSecrets.slice(0, 3));
  assert.equal(partial.ok, false);
  if (!partial.ok) assert.match(partial.diagnosis, /KIS_ACNT_PRDT_CD/);
  assert.equal(partialEnv.KIS_APP_KEY, undefined);

  const conflictEnv: NodeJS.ProcessEnv = { KIS_APP_KEY: 'other-secret-key' };
  const conflict = applyKisRecords(conflictEnv, fullSecrets);
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.match(conflict.diagnosis, /KIS_APP_KEY/);
    assert.doesNotMatch(conflict.diagnosis, /other-secret-key|fixture-app/);
  }
  assert.equal(conflictEnv.KIS_APP_SECRET, undefined);

  const stripped = stripInfisicalEnv({ KIS_APP_KEY: 'k', INFISICAL_CLIENT_SECRET: 's', INFISICAL_PROJECT_ID: 'p' });
  assert.equal(stripped.KIS_APP_KEY, 'k');
  assert.equal(stripped.INFISICAL_CLIENT_SECRET, undefined);
  assert.equal(stripped.INFISICAL_PROJECT_ID, undefined);
});

test('optional records respect existing values and only accompany a successful KIS batch', () => {
  const dart = { secretKey: 'OPENDART_API_KEY', secretValue: 'fixture-dart' };
  for (const secretValue of ['', ' ', ' leading', 'trailing ', 'a\nb', 'a\0b', 'a\x7fb']) {
    const env: NodeJS.ProcessEnv = {};
    applyOptionalRecords(env, [{ ...dart, secretValue }]);
    assert.equal(env.OPENDART_API_KEY, undefined);
  }
  const env: NodeJS.ProcessEnv = { OPENDART_API_KEY: ' ' };
  assert.equal(applyKisRecords(env, [dart]).ok, false);
  assert.equal(env.OPENDART_API_KEY, ' ');
  assert.equal(applyKisRecords(env, [...fullSecrets, dart]).ok, true);
  assert.equal(env.OPENDART_API_KEY, dart.secretValue);
  applyOptionalRecords(env, [{ ...dart, secretValue: 'fixture-other' }]);
  assert.equal(env.OPENDART_API_KEY, dart.secretValue);
});

test('explicit stock target is used on both v4 and v3', async () => {
  const urls: URL[] = [];
  const result = await fetchKisSecretsViaUniversalAuth(baseConfig, async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/login')) return Response.json({ accessToken: 'fixture-token' });
    urls.push(url);
    return url.pathname.includes('/v4/') ? new Response(null, { status: 404 }) : Response.json({ secrets: [] });
  }, { projectId: 'stock-project', secretPath: '/custom' });
  assert.ok(result.ok);
  assert.deepEqual(urls.map(url => [...url.searchParams].filter(([key]) =>
    ['projectId', 'workspaceId', 'secretPath'].includes(key))), [
    [['projectId', 'stock-project'], ['secretPath', '/custom']],
    [['workspaceId', 'stock-project'], ['secretPath', '/custom']],
  ]);
});

test('scripts/dev.ts uses machine auth file without invoking CLI and handles machine error or CLI timeout safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gon-dev-machine-'));
  try {
    const secretsDir = join(dir, '.secrets');
    mkdirSync(secretsDir, { mode: 0o700 });
    const authFile = join(secretsDir, 'infisical-dev.json');
    writeFileSync(authFile, JSON.stringify({
      clientId: 'fixture-client-id',
      clientSecret: 'fixture-client-secret',
      projectId: 'fixture-project-id',
    }), { mode: 0o600 });

    const preload = join(dir, 'preload.mjs');
    writeFileSync(preload, `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { EventEmitter } from 'node:events';

      const mode = process.env.MODE;
      const kis = ${JSON.stringify(fullSecrets)};
      const dart = { secretKey: 'OPENDART_API_KEY', secretValue: 'fixture-dart' };
      const fred = { secretKey: 'FRED_API_KEY', secretValue: 'fixture-fred' };
      const paths = [];
      let cliCalls = 0;
      cp.spawnSync = (command, args, options) => {
        cliCalls++;
        const path = args[args.indexOf('--path') + 1];
        paths.push(path);
        if (process.env.EXPECT_CLI_TIMEOUT === '1') {
          return { status: null, error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) };
        }
        if (path === '/kis') {
          assert.deepEqual(args, ['secrets-manager', 'secrets', 'get', 'KIS_APP_KEY', 'KIS_APP_SECRET',
            'KIS_CANO', 'KIS_ACNT_PRDT_CD', 'KIS_HTS_ID', '--env', 'dev', '--path', '/kis', '-o', 'json', '--silent']);
          const kisPayload = mode === 'cli-kis-hts'
            ? [...kis, { secretKey: 'KIS_HTS_ID', secretValue: 'fixture-cli-hts' }]
            : [...kis, { secretKey: 'KIS_HTS_ID', secretValue: '*not found*' }];
          return { status: mode === 'cli-fail' ? 1 : 0, stdout: JSON.stringify(kisPayload) };
        }
        assert.deepEqual(args, ['secrets-manager', 'secrets', 'get', 'OPENDART_API_KEY', 'FRED_API_KEY', 'KIS_HTS_ID',
          '--projectId', 'custom-project', '--env', 'dev', '--path', '/custom', '-o', 'json', '--silent']);
        assert.deepEqual(options, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 });
        const dartRecord = mode === 'cli-missing' ? { ...dart, secretValue: '*not found*' } : dart;
        const fredRecord = mode === 'cli-missing' ? { ...fred, secretValue: '*not found*' } : fred;
        const htsRecord = mode === 'cli-ok'
          ? { secretKey: 'KIS_HTS_ID', secretValue: 'fixture-stock-hts' }
          : { secretKey: 'KIS_HTS_ID', secretValue: '*not found*' };
        return { status: 0, stdout: mode === 'cli-json' ? 'fixture-invalid' : JSON.stringify([dartRecord, fredRecord, htsRecord]) };
      };
      globalThis.fetch = async input => {
        const url = new URL(input);
        if (url.pathname.endsWith('/login')) return Response.json({ accessToken: 'fixture-token' });
        const path = url.searchParams.get('secretPath');
        paths.push(path);
        if (path === '/kis') {
          return Response.json({ secrets: kis, imports: [{ secrets: mode === 'import' ? [dart, fred] : [] }] });
        }
        assert.equal(url.searchParams.get('projectId'), '${DEFAULT_STOCK_PROJECT_ID}');
        return mode === 'denied' ? new Response(null, { status: 403 }) : Response.json({ secrets: [dart, fred] });
      };
      cp.spawn = (command, args, options) => {
        const env = options?.env ?? {};
        assert.equal(command, 'npm');
        assert.equal(cliCalls, Number(process.env.EXPECT_CLI_COUNT ?? 0));
        assert.deepEqual(paths, JSON.parse(process.env.EXPECT_PATHS ?? '[]'));
        assert.equal(env.OPENDART_API_KEY, args[1] === 'dev:server' ? process.env.EXPECT_DART : undefined);
        assert.equal(env.FRED_API_KEY, args[1] === 'dev:server' ? process.env.EXPECT_FRED : undefined);
        assert.ok(Object.keys(env).every(key => !key.startsWith('INFISICAL_')));
        if (args[1] === 'dev:server' && process.env.EXPECT_INJECTED === '1') {
          assert.equal(env.KIS_APP_KEY, 'fixture-app');
          assert.equal(env.KIS_APP_SECRET, 'fixture-secret');
          assert.equal(env.KIS_CANO, '12345678');
          assert.equal(env.KIS_ACNT_PRDT_CD, '01');
          if (process.env.EXPECT_HTS !== undefined) {
            assert.equal(env.KIS_HTS_ID, process.env.EXPECT_HTS || undefined);
          }
        } else {
          assert.ok(Object.keys(env).every(key => !key.startsWith('KIS_')));
        }
        console.log('CHILD ' + args[1]);
        const child = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => child.emit('exit', 0));
        return child;
      };
      syncBuiltinESMExports();
    `);

    const runDev = (extra: NodeJS.ProcessEnv) => spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          STOCK_DEV_WEB_PORT: TEST_DEV_WEB_PORT,
          STOCK_PORT: TEST_DEV_API_PORT,
          INFISICAL_CLIENT_ID: undefined,
          INFISICAL_CLIENT_SECRET: undefined,
          INFISICAL_PROJECT_ID: undefined,
          KIS_APP_KEY: undefined,
          KIS_APP_SECRET: undefined,
          KIS_CANO: undefined,
          KIS_ACNT_PRDT_CD: undefined,
          ...extra,
        },
      },
    );

    const machine = { INFISICAL_AUTH_FILE: authFile, EXPECT_INJECTED: '1' };
    for (const mode of ['denied', 'import', 'shell']) {
      const result = runDev({ ...machine, MODE: mode,
        EXPECT_PATHS: JSON.stringify(mode === 'denied' ? ['/kis', '/stock'] : ['/kis']),
        OPENDART_API_KEY: mode === 'shell' ? 'fixture-shell' : undefined,
        FRED_API_KEY: mode === 'shell' ? 'fixture-fred-shell' : undefined,
        EXPECT_DART: mode === 'shell' ? 'fixture-shell' : mode === 'import' ? 'fixture-dart' : undefined,
        EXPECT_FRED: mode === 'shell' ? 'fixture-fred-shell' : mode === 'import' ? 'fixture-fred' : undefined,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
    }
    for (const mode of ['cli-ok', 'cli-kis-hts', 'cli-json', 'cli-missing', 'cli-fail']) {
      const failed = mode === 'cli-fail';
      const result = runDev({ MODE: mode, INFISICAL_AUTH_FILE: '',
        INFISICAL_STOCK_PROJECT_ID: ' custom-project ', INFISICAL_STOCK_PATH: ' /custom ',
        EXPECT_CLI_COUNT: failed ? '1' : '2', EXPECT_INJECTED: failed ? '0' : '1',
        EXPECT_PATHS: JSON.stringify(failed ? ['/kis'] : ['/kis', '/custom']),
        EXPECT_DART: mode === 'cli-ok' || mode === 'cli-kis-hts' ? 'fixture-dart' : undefined,
        EXPECT_FRED: mode === 'cli-ok' || mode === 'cli-kis-hts' ? 'fixture-fred' : undefined,
        EXPECT_HTS: mode === 'cli-kis-hts' ? 'fixture-cli-hts' : mode === 'cli-ok' ? 'fixture-stock-hts' : '',
      });
      assert.equal(result.status, 0, result.stderr);
      if (!failed) assert.equal(result.stderr, '');
    }
    const ok = runDev({ ...machine, EXPECT_PATHS: '["/kis","/stock"]', EXPECT_DART: 'fixture-dart', EXPECT_FRED: 'fixture-fred' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /CHILD dev:server/);
    assert.match(ok.stdout, /CHILD dev:web/);
    assert.doesNotMatch(ok.stdout + ok.stderr, /fixture-client|fixture-jwt|fixture-secret/);

    chmodSync(authFile, 0o644);
    const badPerm = runDev({ INFISICAL_AUTH_FILE: authFile, EXPECT_INJECTED: '0' });
    assert.equal(badPerm.status, 0, badPerm.stderr);
    assert.match(badPerm.stderr, /0600/);
    assert.match(badPerm.stdout, /CHILD dev:server/);

    const cliTimeout = runDev({ INFISICAL_AUTH_FILE: '', EXPECT_CLI_TIMEOUT: '1', EXPECT_CLI_COUNT: '1', EXPECT_PATHS: '["/kis"]', EXPECT_INJECTED: '0' });
    assert.equal(cliTimeout.status, 0, cliTimeout.stderr);
    assert.match(cliTimeout.stderr, /CLI 응답 시간 초과/);
    assert.match(cliTimeout.stdout, /CHILD dev:server/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vite dev server blocks HTTP access to .secrets/infisical-dev.json and .local files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-vite-deny-'));
  try {
    const secretsDir = join(root, '.secrets');
    mkdirSync(secretsDir, { mode: 0o700 });
    const authFile = join(secretsDir, 'infisical-dev.json');
    writeFileSync(authFile, JSON.stringify({
      clientId: 'fixture-vite-client',
      clientSecret: 'fixture-vite-secret',
      projectId: 'fixture-vite-project',
    }), { mode: 0o600 });

    const server = await createServer({
      ...viteConfig,
      configFile: false,
      root,
      server: { ...viteConfig.server, host: '127.0.0.1', port: 0, ws: false },
      optimizeDeps: { noDiscovery: true },
      logLevel: 'silent',
    });
    try {
      await server.listen();
      const port = (server.httpServer?.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;
      for (const path of [
        '/.secrets/infisical-dev.json',
        '/.secrets/infisical-dev.json?raw',
        '/.secrets/infisical-dev.json?url',
        '/.secrets/infisical-dev.json?import',
        `/@fs${authFile}?import`,
      ]) {
        const res = await fetch(base + path);
        assert.equal(res.status, 403, `${path} must return 403, got ${res.status}`);
        const text = await res.text();
        assert.ok(!text.includes('fixture-vite-secret'), `${path} leaked secret`);
        assert.ok(!text.includes('fixture-vite-client'), `${path} leaked clientId`);
      }
    } finally {
      await server.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('application CI scans the checkout and recent history before npm ci', () => {
  const workflow = readFileSync(new URL('../.github/workflows/application.yml', import.meta.url), 'utf8');
  const steps = workflow.split(/^      - /m).slice(1).map(step => step.trimEnd());
  const install = steps.indexOf('run: npm ci');
  assert.ok(install >= 3);
  assert.match(steps[install - 3], /^uses: actions\/checkout@\S+\n        with:\n          fetch-depth: 20$/);
  assert.match(steps[install - 2], /^uses: actions\/setup-node@/);
  assert.deepEqual(steps[install - 1].split('\n').map(line => line.trim()), [
    'name: Secret scan (Infisical)',
    'run: |',
    'npx --yes @infisical/cli@0.45.14 scan --no-git --redact --silent',
    'npx --yes @infisical/cli@0.45.14 scan --log-opts="-n 20" --redact --silent',
  ]);
});

test('optionalVariables에 KIS_HTS_ID가 포함되어 /kis·/stock 비밀 조회 시 안전 주입되고 프론트 webEnv에서는 차단된다', () => {
  const hts = { secretKey: 'KIS_HTS_ID', secretValue: 'fixture-hts-user' };
  for (const invalidValue of ['', ' ', ' lead', 'trail ', 'hts\nid', 'hts\0id', '*not found*']) {
    const badEnv: NodeJS.ProcessEnv = {};
    applyOptionalRecords(badEnv, [{ ...hts, secretValue: invalidValue }]);
    assert.equal(badEnv.KIS_HTS_ID, undefined);
  }

  const envFromKis: NodeJS.ProcessEnv = {};
  assert.equal(applyKisRecords(envFromKis, [...fullSecrets, hts]).ok, true);
  assert.equal(envFromKis.KIS_HTS_ID, 'fixture-hts-user');

  // 기존 환경변수가 이미 있으면 덮어쓰지 않음
  applyOptionalRecords(envFromKis, [{ ...hts, secretValue: 'other-hts-user' }]);
  assert.equal(envFromKis.KIS_HTS_ID, 'fixture-hts-user');

  // scripts/dev.ts --realtime 실행 시 Universal Auth로 KIS_HTS_ID까지 먼저 불러온 뒤 KIS_WS_SESSION 부재 시 경고 후 서버 기동 및 webEnv KIS_HTS_ID 유입 차단 검증
  const dir = mkdtempSync(join(tmpdir(), 'gon-dev-hts-realtime-'));
  try {
    const secretsDir = join(dir, '.secrets');
    mkdirSync(secretsDir, { mode: 0o700 });
    const authFile = join(secretsDir, 'infisical-dev.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        clientId: 'fixture-client-id',
        clientSecret: 'fixture-client-secret',
        projectId: 'fixture-project-id',
      }),
      { mode: 0o600 },
    );
    const preload = join(dir, 'preload-hts.mjs');
    writeFileSync(
      preload,
      `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { EventEmitter } from 'node:events';

      const kisWithHts = ${JSON.stringify([...fullSecrets, hts, { secretKey: 'OPENDART_API_KEY', secretValue: 'fixture-dart' }])};
      let approvalCalls = 0;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/login')) return Response.json({ accessToken: 'fixture-token' });
        if (url.pathname.endsWith('/oauth2/Approval')) {
          approvalCalls++;
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          assert.equal(parsed.appkey, 'fixture-app');
          assert.equal(parsed.secretkey, 'fixture-secret');
          return Response.json({ approval_key: 'fixture-ws-approval-key' });
        }
        return Response.json({ secrets: kisWithHts });
      };
      cp.spawn = (command, args, options) => {
        const env = options?.env ?? {};
        if (args[1] === 'dev:server') {
          assert.equal(env.KIS_HTS_ID, 'fixture-hts-user');
          assert.equal(env.KIS_APP_KEY, 'fixture-app');
          if (process.env.EXPECT_APPROVAL === '1') {
            assert.equal(approvalCalls, 1);
            assert.equal(env.KIS_WS_APPROVAL_KEY, 'fixture-ws-approval-key');
          } else {
            assert.equal(approvalCalls, 0);
            assert.equal(env.KIS_WS_APPROVAL_KEY, undefined);
          }
        } else {
          assert.equal(env.KIS_HTS_ID, undefined);
          assert.ok(Object.keys(env).every(k => !k.startsWith('KIS_')));
        }
        console.log('CHILD ' + args[1]);
        const child = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => child.emit('exit', 0));
        return child;
      };
      syncBuiltinESMExports();
      `,
    );

    const withSession = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts', '--realtime'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          STOCK_DEV_WEB_PORT: TEST_DEV_WEB_PORT,
          STOCK_PORT: TEST_DEV_API_PORT,
          INFISICAL_AUTH_FILE: authFile,
          EXPECT_APPROVAL: '1',
          KIS_WS_SESSION: '{"date":"2026-12-03","open":"09:00","close":"15:30","verified":true}',
        },
      },
    );
    assert.equal(withSession.status, 0, withSession.stderr);
    assert.match(withSession.stdout, /CHILD dev:server/);
    assert.match(withSession.stdout, /CHILD dev:web/);
    assert.doesNotMatch(withSession.stdout + withSession.stderr, /fixture-hts-user|fixture-ws-approval-key|fixture-secret/);

    const withoutSession = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts', '--realtime'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          STOCK_DEV_WEB_PORT: TEST_DEV_WEB_PORT,
          STOCK_PORT: TEST_DEV_API_PORT,
          INFISICAL_AUTH_FILE: authFile,
          EXPECT_APPROVAL: '0',
          KIS_WS_SESSION: '',
        },
      },
    );
    assert.equal(withoutSession.status, 0, withoutSession.stderr);
    assert.match(withoutSession.stderr, /초기 WebSocket 접속키 발급을 건너뜁니다/);
    assert.match(withoutSession.stdout, /CHILD dev:server/);
    assert.match(withoutSession.stdout, /CHILD dev:web/);
    assert.doesNotMatch(withoutSession.stdout + withoutSession.stderr, /fixture-hts-user|fixture-secret/);

    // Astra m-5 (Universal Auth): 필수 4개 KIS 키가 이미 환경에 있고 /kis에는 KIS_HTS_ID가 없으나 /stock에 있을 때 --realtime 선택 조회로 채움
    const preloadStockFallback = join(dir, 'preload-hts-stock-fallback.mjs');
    writeFileSync(
      preloadStockFallback,
      `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { EventEmitter } from 'node:events';

      const kisOnly = ${JSON.stringify(fullSecrets)};
      const stockHts = [{ secretKey: 'KIS_HTS_ID', secretValue: 'fixture-stock-only-hts' }];
      const queriedPaths = [];
      let approvalCalls = 0;
      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/login')) return Response.json({ accessToken: 'fixture-token' });
        if (url.pathname.endsWith('/oauth2/Approval')) {
          approvalCalls++;
          return Response.json({ approval_key: 'fixture-ws-approval-key-2' });
        }
        const secretPath = url.searchParams.get('secretPath');
        queriedPaths.push(secretPath);
        if (secretPath === '/kis') return Response.json({ secrets: kisOnly });
        return Response.json({ secrets: stockHts });
      };
      cp.spawn = (command, args, options) => {
        const env = options?.env ?? {};
        assert.deepEqual(queriedPaths, ['/kis', '/stock']);
        if (args[1] === 'dev:server') {
          assert.equal(env.KIS_HTS_ID, 'fixture-stock-only-hts');
          assert.equal(approvalCalls, 1);
          assert.equal(env.KIS_WS_APPROVAL_KEY, 'fixture-ws-approval-key-2');
        } else {
          assert.equal(env.KIS_HTS_ID, undefined);
        }
        console.log('CHILD ' + args[1]);
        const child = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => child.emit('exit', 0));
        return child;
      };
      syncBuiltinESMExports();
      `,
    );

    const presetKisRealtime = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preloadStockFallback).href, 'scripts/dev.ts', '--realtime'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          STOCK_DEV_WEB_PORT: TEST_DEV_WEB_PORT,
          STOCK_PORT: TEST_DEV_API_PORT,
          INFISICAL_AUTH_FILE: authFile,
          KIS_APP_KEY: 'fixture-app',
          KIS_APP_SECRET: 'fixture-secret',
          KIS_CANO: '12345678',
          KIS_ACNT_PRDT_CD: '01',
          KIS_HTS_ID: '',
          KIS_WS_SESSION: '{"date":"2026-12-03","open":"09:00","close":"15:30","verified":true}',
        },
      },
    );
    assert.equal(presetKisRealtime.status, 0, presetKisRealtime.stderr);
    assert.match(presetKisRealtime.stdout, /CHILD dev:server/);
    assert.doesNotMatch(
      presetKisRealtime.stdout + presetKisRealtime.stderr,
      /fixture-stock-only-hts|fixture-ws-approval-key-2|fixture-secret/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R4 (Astra Minor 1): --realtime에서 기본 /kis 선택 조회가 실패(error/non-zero)하더라도 /stock 선택 조회가 독립 실행되어 KIS_HTS_ID가 정상 주입된다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gon-dev-hts-independent-stock-'));
  try {
    const secretsDir = join(dir, '.secrets');
    mkdirSync(secretsDir, { mode: 0o700 });
    const authFile = join(secretsDir, 'infisical-dev.json');
    writeFileSync(
      authFile,
      JSON.stringify({
        clientId: 'fixture-client-id',
        clientSecret: 'fixture-client-secret',
        projectId: 'fixture-project-id',
      }),
      { mode: 0o600 },
    );

    const preload = join(dir, 'preload-independent-stock.mjs');
    writeFileSync(
      preload,
      `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { EventEmitter } from 'node:events';

      const stockHts = [{ secretKey: 'KIS_HTS_ID', secretValue: 'fixture-independent-stock-hts' }];
      const queriedPaths = [];
      let approvalCalls = 0;

      cp.spawnSync = (command, args) => {
        assert.equal(command, 'infisical');
        const secretPath = args[args.indexOf('--path') + 1];
        queriedPaths.push('cli:' + secretPath);
        if (secretPath === '/kis') {
          if (process.env.KIS_FAIL_MODE === 'cli-error') {
            return { status: null, stdout: '', stderr: 'private-kis-error', error: new Error('private-kis-spawn-err') };
          }
          return { status: 1, stdout: '', stderr: 'private-kis-denied' };
        }
        return { status: 0, stdout: JSON.stringify(stockHts), stderr: '' };
      };

      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/login')) return Response.json({ accessToken: 'fixture-token' });
        if (url.pathname.endsWith('/oauth2/Approval')) {
          approvalCalls++;
          return Response.json({ approval_key: 'fixture-ws-approval-r4' });
        }
        const secretPath = url.searchParams.get('secretPath');
        queriedPaths.push('http:' + secretPath);
        if (secretPath === '/kis') {
          if (process.env.KIS_FAIL_MODE === 'http-throw') {
            throw new Error('private-kis-network-error');
          }
          return new Response('private-kis-forbidden', { status: 403 });
        }
        return Response.json({ secrets: stockHts });
      };

      cp.spawn = (command, args, options) => {
        const env = options?.env ?? {};
        const expectedPrefix = process.env.EXPECT_PREFIX;
        assert.deepEqual(queriedPaths, [expectedPrefix + ':/kis', expectedPrefix + ':/stock']);
        if (args[1] === 'dev:server') {
          assert.equal(env.KIS_HTS_ID, 'fixture-independent-stock-hts');
          assert.equal(approvalCalls, 1);
          assert.equal(env.KIS_WS_APPROVAL_KEY, 'fixture-ws-approval-r4');
        } else {
          assert.equal(env.KIS_HTS_ID, undefined);
          assert.equal(env.KIS_WS_APPROVAL_KEY, undefined);
        }
        console.log('CHILD ' + args[1]);
        const child = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => child.emit('exit', 0));
        return child;
      };
      syncBuiltinESMExports();
      `,
    );

    const commonKisEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      STOCK_DEV_WEB_PORT: TEST_DEV_WEB_PORT,
      STOCK_PORT: TEST_DEV_API_PORT,
      KIS_APP_KEY: 'fixture-app',
      KIS_APP_SECRET: 'fixture-secret',
      KIS_CANO: '12345678',
      KIS_ACNT_PRDT_CD: '01',
      KIS_HTS_ID: '',
      KIS_WS_SESSION: '{"date":"2026-12-03","open":"09:00","close":"15:30","verified":true}',
    };

    // 1) Universal Auth 경로: /kis가 403 또는 throw로 실패해도 /stock 독립 조회로 KIS_HTS_ID 주입
    for (const failMode of ['http-403', 'http-throw']) {
      const resHttp = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts', '--realtime'],
        {
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            ...commonKisEnv,
            INFISICAL_AUTH_FILE: authFile,
            KIS_FAIL_MODE: failMode,
            EXPECT_PREFIX: 'http',
          },
        },
      );
      assert.equal(resHttp.status, 0, resHttp.stderr);
      assert.match(resHttp.stdout, /CHILD dev:server/);
      assert.match(resHttp.stdout, /CHILD dev:web/);
      assert.doesNotMatch(
        resHttp.stdout + resHttp.stderr,
        /fixture-independent-stock-hts|fixture-ws-approval-r4|private-kis|fixture-secret/,
      );
    }

    // 2) Infisical CLI 경로: /kis CLI가 non-zero(status=1) 또는 error를 반환해도 /stock CLI가 독립 실행되어 KIS_HTS_ID 주입
    for (const failMode of ['cli-nonzero', 'cli-error']) {
      const resCli = spawnSync(
        process.execPath,
        ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts', '--realtime'],
        {
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            ...commonKisEnv,
            INFISICAL_AUTH_FILE: '',
            INFISICAL_CLIENT_ID: undefined,
            INFISICAL_CLIENT_SECRET: undefined,
            INFISICAL_PROJECT_ID: undefined,
            KIS_FAIL_MODE: failMode,
            EXPECT_PREFIX: 'cli',
          },
        },
      );
      assert.equal(resCli.status, 0, resCli.stderr);
      assert.match(resCli.stdout, /CHILD dev:server/);
      assert.match(resCli.stdout, /CHILD dev:web/);
      assert.doesNotMatch(
        resCli.stdout + resCli.stderr,
        /fixture-independent-stock-hts|fixture-ws-approval-r4|private-kis|fixture-secret/,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2 Minor 4: 셸에 KIS 필수 4키가 이미 있어도 머신 인증 설정이 있으면 /stock에서 OPENDART_API_KEY·FRED_API_KEY를 안전 주입하고 dev:web에서는 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gon-infisical-shell-kis-'));
  try {
    const secretsDir = join(dir, '.secrets');
    mkdirSync(secretsDir, { mode: 0o700 });
    const authFile = join(secretsDir, 'infisical-dev.json');
    writeFileSync(authFile, JSON.stringify({
      clientId: 'fixture-client',
      clientSecret: 'fixture-client-secret',
      projectId: 'fixture-project',
    }), { mode: 0o600 });

    const preload = join(dir, 'preload.mjs');
    writeFileSync(preload, `
      import assert from 'node:assert/strict';
      import cp from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { EventEmitter } from 'node:events';

      const paths = [];
      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/oauth2/Approval')) {
          return Response.json({ approval_key: 'fixture-ws-approval' });
        }
        if (url.pathname.endsWith('/login')) {
          return Response.json({ accessToken: 'fixture-token' });
        }
        const secretPath = url.searchParams.get('secretPath');
        paths.push(secretPath);
        if (secretPath === '/kis') {
          return Response.json({
            secrets: [{ secretKey: 'KIS_HTS_ID', secretValue: 'fixture-kis-hts' }],
          });
        }
        assert.equal(secretPath, '/stock');
        return Response.json({
          secrets: [
            { secretKey: 'OPENDART_API_KEY', secretValue: 'fixture-stock-dart' },
            { secretKey: 'FRED_API_KEY', secretValue: 'fixture-stock-fred' },
          ],
        });
      };

      cp.spawn = (command, args, options) => {
        const env = options?.env ?? {};
        assert.equal(command, 'npm');
        assert.deepEqual(paths, JSON.parse(process.env.EXPECT_PATHS ?? '[]'));
        if (args[1] === 'dev:server') {
          assert.equal(env.OPENDART_API_KEY, 'fixture-stock-dart');
          assert.equal(env.FRED_API_KEY, 'fixture-stock-fred');
          if (process.env.EXPECT_HTS) assert.equal(env.KIS_HTS_ID, process.env.EXPECT_HTS);
        } else {
          assert.equal(env.OPENDART_API_KEY, undefined);
          assert.equal(env.FRED_API_KEY, undefined);
        }
        console.log('CHILD ' + args[1]);
        const child = new EventEmitter();
        child.kill = () => true;
        process.nextTick(() => child.emit('exit', 0));
        return child;
      };
      syncBuiltinESMExports();
    `);

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: dir,
      STOCK_DEV_WEB_PORT: TEST_DEV_WEB_PORT,
      STOCK_PORT: TEST_DEV_API_PORT,
      INFISICAL_AUTH_FILE: authFile,
      KIS_APP_KEY: 'fixture-app',
      KIS_APP_SECRET: 'fixture-secret',
      KIS_CANO: '12345678',
      KIS_ACNT_PRDT_CD: '01',
      KIS_WS_SESSION: '{"date":"2026-12-03","open":"09:00","close":"15:30","verified":true}',
    };

    // 1) 일반 dev(셸 KIS 4키 보유 + 머신 인증 보유): /stock만 조회해 FRED_API_KEY·OPENDART_API_KEY 주입
    const normalRes = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: { ...baseEnv, EXPECT_PATHS: '["/stock"]' },
      },
    );
    assert.equal(normalRes.status, 0, normalRes.stderr);
    assert.match(normalRes.stdout, /CHILD dev:server/);
    assert.match(normalRes.stdout, /CHILD dev:web/);

    // 2) --realtime(셸 KIS 4키 보유, HTS 미설정): /kis에서 HTS 확보 후에도 FRED_API_KEY·OPENDART_API_KEY 보충을 위해 /stock 조회
    const rtRes = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'scripts/dev.ts', '--realtime'],
      {
        encoding: 'utf8',
        timeout: 10_000,
        env: {
          ...baseEnv,
          KIS_HTS_ID: '',
          EXPECT_PATHS: '["/kis","/stock"]',
          EXPECT_HTS: 'fixture-kis-hts',
        },
      },
    );
    assert.equal(rtRes.status, 0, rtRes.stderr);
    assert.match(rtRes.stdout, /CHILD dev:server/);
    assert.match(rtRes.stdout, /CHILD dev:web/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
