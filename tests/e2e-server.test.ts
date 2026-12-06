import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { sanitizeE2eEnv } from '../scripts/e2e-server.ts';

/** 계약·승인 격리 시 키 자체가 삭제되어야 하는 환경변수 4종(독립 명세 목록). */
const EXPECTED_DELETED_APPROVAL_KEYS = [
  'KIS_STRATEGY_CONTRACT',
  'KIS_STRATEGY_CONTRACT_FILE',
  'KIS_PAPER_APPROVAL',
  'KIS_PAPER_APPROVAL_FILE',
] as const;

/** 자격증명·실시간 격리 시 빈 문자열로 초기화되어야 하는 환경변수 7종(독립 명세 목록). */
const EXPECTED_CLEARED_CREDENTIAL_KEYS = [
  'KIS_WS_SESSION',
  'KIS_WS_APPROVAL_KEY',
  'KIS_HTS_ID',
  'KIS_APP_KEY',
  'KIS_APP_SECRET',
  'KIS_CANO',
  'KIS_ACNT_PRDT_CD',
] as const;

/**
 * 로컬 루프백에서 사용 가능한 임시 포트(`4303`·`4304` 제외)를 할당받아 반환한다.
 */
async function allocateFreeE2ePort(): Promise<number> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const probe = createServer();
    const port = await new Promise<number>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const address = probe.address() as AddressInfo;
        probe.close((err) => (err ? reject(err) : resolve(address.port)));
      });
    });
    if (port >= 1024 && port !== 4303 && port !== 4304) return port;
  }
  throw new Error('사용 가능한 임시 E2E 포트를 확보하지 못했습니다.');
}

/**
 * 지정된 환경변수 오버라이드로 `scripts/e2e-server.ts`를 기동하고,
 * 종료 시 자식 프로세스 런타임 `process.env` 스냅샷과 종료코드를 함께 반환한다.
 */
async function startIsolatedE2eServer(
  overrides: NodeJS.ProcessEnv,
  options: { parallelIndexMode?: 'unset' | 'empty' } = {},
): Promise<{
  baseUrl: string;
  stopServer: () => Promise<{
    exitCode: number | null;
    runtimeEnv: { present: Record<string, boolean>; values: Record<string, string | undefined> };
  }>;
}> {
  const probeDir = mkdtempSync(join(tmpdir(), 'gon-e2e-env-probe-'));
  const probeScript = join(probeDir, 'env-probe.mjs');
  const envSnapshotPath = join(probeDir, 'runtime-env.json');
  const trackedKeys = [
    ...EXPECTED_DELETED_APPROVAL_KEYS,
    ...EXPECTED_CLEARED_CREDENTIAL_KEYS,
    'STOCK_DB',
    'STOCK_PORT',
    'E2E_WORKERS',
    'TEST_PARALLEL_INDEX',
  ];
  writeFileSync(
    probeScript,
    `import { writeFileSync } from 'node:fs';
const keys = ${JSON.stringify(trackedKeys)};
process.on('exit', () => {
  const present = {};
  const values = {};
  for (const key of keys) {
    present[key] = Object.prototype.hasOwnProperty.call(process.env, key);
    values[key] = process.env[key];
  }
  writeFileSync(${JSON.stringify(envSnapshotPath)}, JSON.stringify({ present, values }));
});
`,
  );

  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await allocateFreeE2ePort();
    // 단일 포트 자식 서버는 playwright.config.ts와 동일하게 E2E_WORKERS='1'로 고정하고
    // TEST_PARALLEL_INDEX를 제거(또는 빈 문자열 초기화)해 65535 경계 포트 환경의 RangeError를 차단한다.
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...overrides,
      E2E_PORT: String(port),
      E2E_WORKERS: '1',
    };
    if (options.parallelIndexMode === 'empty') {
      childEnv.TEST_PARALLEL_INDEX = '';
    } else {
      delete childEnv.TEST_PARALLEL_INDEX;
    }
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--import', pathToFileURL(probeScript).href, 'scripts/e2e-server.ts'],
      {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });

    try {
      const baseUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`e2e-server 기동 시간 초과: ${stderr}`)), 10_000);
        child.stdout.on('data', () => {
          const match = /GON Stock local server: (http:\/\/127\.0\.0\.1:\d+)\r?\n/.exec(stdout);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`e2e-server 비정상 조기 종료 (code=${String(code)}): ${stderr}`));
        });
      });

      return {
        baseUrl,
        stopServer: async () => {
          try {
            child.kill('SIGTERM');
            const [exitCode] = await exited;
            const runtimeEnv = JSON.parse(readFileSync(envSnapshotPath, 'utf8')) as {
              present: Record<string, boolean>;
              values: Record<string, string | undefined>;
            };
            return { exitCode, runtimeEnv };
          } finally {
            rmSync(probeDir, { recursive: true, force: true });
          }
        },
      };
    } catch (error) {
      child.kill('SIGTERM');
      await exited.catch(() => undefined);
      if (attempt < 2 && stderr.includes('EADDRINUSE')) continue;
      rmSync(probeDir, { recursive: true, force: true });
      throw error;
    }
  }
  rmSync(probeDir, { recursive: true, force: true });
  throw new Error('포트 충돌로 e2e-server를 시작하지 못했습니다.');
}

test('sanitizeE2eEnv: 계약·승인 4종은 키 자체를 삭제하고 자격증명·WS/HTS 7종은 빈 문자열로 초기화한다', () => {
  const env: NodeJS.ProcessEnv = {
    E2E_PORT: '4524',
    STOCK_DB: '/tmp/polluted.sqlite',
    KIS_STRATEGY_CONTRACT: '{"contractId":"c1"}',
    KIS_STRATEGY_CONTRACT_FILE: '/tmp/strategy.json',
    KIS_PAPER_APPROVAL: '{"requestId":"r1"}',
    KIS_PAPER_APPROVAL_FILE: '/tmp/approval.json',
    KIS_WS_SESSION: '{"date":"2026-11-18","open":"09:00","close":"15:30","verified":true}',
    KIS_WS_APPROVAL_KEY: 'polluted-ws-approval',
    KIS_HTS_ID: 'polluted-hts-id',
    KIS_APP_KEY: 'polluted-app-key',
    KIS_APP_SECRET: 'polluted-app-secret',
    KIS_CANO: '12345678',
    KIS_ACNT_PRDT_CD: '01',
    UNRELATED_VAR: 'keep-me',
  };

  sanitizeE2eEnv(env);

  assert.equal(env.STOCK_PORT, '4524');
  assert.equal(env.STOCK_DB, ':memory:');
  assert.equal(env.UNRELATED_VAR, 'keep-me');
  for (const key of EXPECTED_DELETED_APPROVAL_KEYS) {
    assert.equal(Object.hasOwn(env, key), false, `${key} must be deleted`);
    assert.equal(env[key], undefined);
  }
  for (const key of EXPECTED_CLEARED_CREDENTIAL_KEYS) {
    assert.equal(Object.hasOwn(env, key), true, `${key} must be explicitly set to empty string`);
    assert.equal(env[key], '', `${key} must be empty string`);
  }
});

test('scripts/e2e-server.ts: 실제 기동 시 KIS 계약·승인 4종과 자격증명·WS/HTS 7종을 모두 격리하고 미주입 상태로 응답한다', async () => {
  const { baseUrl, stopServer } = await startIsolatedE2eServer({
    E2E_WORKERS: '3',
    TEST_PARALLEL_INDEX: '2',
    STOCK_DB: '/nonexistent/polluted-ledger.sqlite',
    KIS_STRATEGY_CONTRACT: '{invalid-contract-json',
    KIS_STRATEGY_CONTRACT_FILE: '/nonexistent/strategy-contract.json',
    KIS_PAPER_APPROVAL: '{invalid-approval-json',
    KIS_PAPER_APPROVAL_FILE: '/nonexistent/paper-approval.json',
    KIS_APP_KEY: 'polluted-app-key',
    KIS_APP_SECRET: 'polluted-app-secret',
    KIS_CANO: '12345678',
    KIS_ACNT_PRDT_CD: '01',
    KIS_WS_SESSION: '{"date":"2026-11-18","open":"09:00","close":"15:30","verified":true}',
    KIS_WS_APPROVAL_KEY: 'polluted-ws-approval',
    KIS_HTS_ID: 'polluted-hts-id',
  });

  try {
    const settingsRes = await fetch(`${baseUrl}/api/trading-settings`);
    assert.equal(settingsRes.status, 200);
    const settings = (await settingsRes.json()) as { active: unknown; canFix: boolean };
    assert.equal(settings.active, null);
    assert.equal(settings.canFix, false);

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = (await stateRes.json()) as {
      status: { environment: string };
      connection: {
        configured: boolean;
        connected: boolean;
        injection: { phase: string; missing: string[] };
      };
      realtime: { phase: string; fresh: boolean; ordersAllowed: boolean };
    };
    assert.equal(state.status.environment, 'demo');
    assert.equal(state.connection.configured, false);
    assert.equal(state.connection.connected, false);
    assert.equal(state.connection.injection.phase, 'missing');
    assert.deepEqual(state.connection.injection.missing, [
      'KIS_APP_KEY',
      'KIS_APP_SECRET',
      'KIS_CANO',
      'KIS_ACNT_PRDT_CD',
    ]);
    assert.equal(state.realtime.phase, 'stopped');
    assert.equal(state.realtime.fresh, false);
    assert.equal(state.realtime.ordersAllowed, false);

    // 과거 날짜(2026-11-18) KIS_WS_SESSION을 유지한 상태에서 실시간 시작 요청이 400 거부 응답을 반환하는지 확인한다.
    // 당일 날짜로 바꾸면 격리 회귀 시 장중 실 WS 연결 위험이 있으므로 과거 날짜를 유지하며,
    // 실제 11종 환경변수 격리 검증 근거는 상단 sanitizeE2eEnv 단위 테스트와 종료 시점 runtimeEnv 스냅샷 단언이다.
    const wsStartRes = await fetch(`${baseUrl}/api/kis/realtime/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-Workbench': 'local',
      },
      body: JSON.stringify({ code: '005930' }),
    });
    assert.equal(wsStartRes.status, 400);
    const wsStartBody = (await wsStartRes.json()) as { error?: string };
    assert.match(wsStartBody.error ?? '', /실시간 시작에는 서버 비밀주입/);
  } finally {
    const { exitCode, runtimeEnv } = await stopServer();
    assert.equal(exitCode, 0);
    assert.equal(runtimeEnv.values.STOCK_DB, ':memory:');
    assert.equal(baseUrl, `http://127.0.0.1:${runtimeEnv.values.STOCK_PORT}`);
    assert.equal(runtimeEnv.values.E2E_WORKERS, '1');
    assert.equal(runtimeEnv.present.TEST_PARALLEL_INDEX, false, 'runtime TEST_PARALLEL_INDEX must be unset');
    for (const key of EXPECTED_DELETED_APPROVAL_KEYS) {
      assert.equal(runtimeEnv.present[key], false, `runtime ${key} must be unset`);
    }
    for (const key of EXPECTED_CLEARED_CREDENTIAL_KEYS) {
      assert.equal(runtimeEnv.present[key], true, `runtime ${key} must exist`);
      assert.equal(runtimeEnv.values[key], '', `runtime ${key} must be cleared`);
    }
  }
});

test('scripts/e2e-server.ts: playwright.config.ts의 TEST_PARALLEL_INDEX=""·E2E_WORKERS="1" 덮어쓰기 주입 시에도 정상 기동한다', async () => {
  const { baseUrl, stopServer } = await startIsolatedE2eServer(
    { E2E_WORKERS: '3', TEST_PARALLEL_INDEX: '2' },
    { parallelIndexMode: 'empty' },
  );

  try {
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
  } finally {
    const { exitCode, runtimeEnv } = await stopServer();
    assert.equal(exitCode, 0);
    assert.equal(runtimeEnv.values.E2E_WORKERS, '1');
    assert.equal(runtimeEnv.present.TEST_PARALLEL_INDEX, true);
    assert.equal(runtimeEnv.values.TEST_PARALLEL_INDEX, '');
  }
});

test('GitHub Actions 워크플로는 main push + PR 트리거, PR 전용 취소, 40자리 액션 SHA, OS 버전 캐시 키, 슬래시 없는 아티팩트 이름을 유지한다', () => {
  const appWorkflow = readFileSync(new URL('../.github/workflows/application.yml', import.meta.url), 'utf8');
  const cfgWorkflow = readFileSync(new URL('../.github/workflows/workflow-config.yml', import.meta.url), 'utf8');

  for (const [label, content] of [
    ['application.yml', appWorkflow],
    ['workflow-config.yml', cfgWorkflow],
  ] as const) {
    assert.match(content, /\non:\n  push:\n    branches: \[main\]\n  pull_request:\n/, `${label} trigger mismatch`);
    assert.doesNotMatch(content, /^\s*paths(?:-ignore)?:/m, `${label} must not use paths filter`);
    assert.match(
      content,
      /\nconcurrency:\n  group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/,
      `${label} concurrency mismatch`,
    );

    const usesMatches = [...content.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map((m) => m[1]);
    assert.ok(usesMatches.length > 0, `${label} must declare at least one action`);
    for (const ref of usesMatches) {
      assert.match(ref, /^actions\/[a-z0-9-]+@[0-9a-f]{40}$/, `${label} unpinned action: ${ref}`);
    }
  }

  assert.match(appWorkflow, /\n  fast:\n/);
  assert.match(appWorkflow, /\n  e2e:\n    needs: \[fast\]\n/);
  assert.match(appWorkflow, /shard: \['1\/2', '2\/2'\]/);
  assert.doesNotMatch(appWorkflow, /env\.ImageOS/);
  assert.match(
    appWorkflow,
    /key: playwright-\$\{\{ runner\.os \}\}-\$\{\{ steps\.os-info\.outputs\.version \}\}-\$\{\{ hashFiles\('package-lock\.json'\) \}\}/,
  );
  assert.match(appWorkflow, /\n  application:\n    needs: \[fast, e2e\]\n    if: always\(\)\n/);

  const uploadBlocks = appWorkflow.split(/uses:\s*actions\/upload-artifact@[0-9a-f]{40}/).slice(1);
  assert.equal(uploadBlocks.length, 2);
  for (const block of uploadBlocks) {
    const withSection = block.split(/\n      - |\n  [a-z0-9_-]+:/)[0];
    const nameMatch = /^\s+name:\s*(.+)$/m.exec(withSection);
    assert.ok(nameMatch, 'upload-artifact must specify artifact name');
    assert.ok(!nameMatch[1].includes('/'), `upload-artifact name must not contain '/': ${nameMatch[1]}`);
  }
});
