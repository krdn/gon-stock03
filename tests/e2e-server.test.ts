import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import test from 'node:test';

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
 * 지정된 환경변수 오버라이드로 `scripts/e2e-server.ts`를 기동하고 준비된 기준 URL과 종료 핸들을 반환한다.
 */
async function startIsolatedE2eServer(overrides: NodeJS.ProcessEnv): Promise<{
  baseUrl: string;
  stopServer: () => Promise<number | null>;
}> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await allocateFreeE2ePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], {
      env: {
        ...process.env,
        ...overrides,
        E2E_PORT: String(port),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
          child.kill('SIGTERM');
          const [code] = await exited;
          return code;
        },
      };
    } catch (error) {
      child.kill('SIGTERM');
      await exited.catch(() => undefined);
      if (attempt < 2 && stderr.includes('EADDRINUSE')) continue;
      throw error;
    }
  }
  throw new Error('포트 충돌로 e2e-server를 시작하지 못했습니다.');
}

test('scripts/e2e-server.ts: KIS 계약·승인 환경변수 4종과 자격증명을 모두 격리하고 데모 메모리 서버로 기동한다', async () => {
  const { baseUrl, stopServer } = await startIsolatedE2eServer({
    STOCK_DB: '/nonexistent/polluted-ledger.sqlite',
    KIS_STRATEGY_CONTRACT: '{invalid-contract-json',
    KIS_STRATEGY_CONTRACT_FILE: '/nonexistent/strategy-contract.json',
    KIS_PAPER_APPROVAL: '{invalid-approval-json',
    KIS_PAPER_APPROVAL_FILE: '/nonexistent/paper-approval.json',
    KIS_APP_KEY: 'polluted-app-key',
    KIS_APP_SECRET: 'polluted-app-secret',
    KIS_CANO: '99999999',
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
    const state = (await stateRes.json()) as { status: { environment: string } };
    assert.equal(state.status.environment, 'demo');
  } finally {
    const exitCode = await stopServer();
    assert.equal(exitCode, 0);
  }
});

test('GitHub Actions 워크플로는 main push + PR 트리거, PR 전용 취소, 40자리 액션 SHA, 슬래시 없는 아티팩트 이름을 유지한다', () => {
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
