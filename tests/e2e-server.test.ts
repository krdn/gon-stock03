import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sanitizeE2eEnv } from '../scripts/e2e-server.ts';
import { buildWebServerEnv } from './browser/e2e-port.ts';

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

/** 자식 서버 종료 시 `SIGTERM` 유예 후 `SIGKILL`로 폴백하기까지의 기본 대기 시간(ms). */
const DEFAULT_STOP_GRACE_MS = 3_000;

interface StartIsolatedE2eServerOptions {
  parallelIndexMode?: 'webServer' | 'unset';
  allocatePort?: () => Promise<number>;
  stopGraceMs?: number;
  onProbeDirCreated?: (probeDir: string) => void;
}

/**
 * 자식 프로세스에 `SIGTERM`을 보낸 뒤 유예 시간(`graceMs`) 내 종료되지 않으면
 * `SIGKILL`로 강제 종료 폴백하고, 대기 타이머를 반드시 `clearTimeout`으로 정리한다.
 */
async function terminateChildProcess(
  child: ChildProcess,
  exited: Promise<[number | null, NodeJS.Signals | null]>,
  graceMs: number = DEFAULT_STOP_GRACE_MS,
): Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; forcedKill: boolean }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    const [exitCode, signal] = await exited.catch(() => [child.exitCode, child.signalCode] as const);
    return { exitCode, signal, forcedKill: false };
  }

  let killTimer: NodeJS.Timeout | undefined;
  try {
    try {
      child.kill('SIGTERM');
    } catch {
      // 경합 시점에 이미 종료된 프로세스일 수 있으므로 exit 대기로 합류한다.
    }

    const outcome = await Promise.race([
      exited.then(([exitCode, signal]) => ({ settled: true as const, exitCode, signal })),
      new Promise<{ settled: false }>((resolve) => {
        killTimer = setTimeout(() => resolve({ settled: false }), graceMs);
        killTimer.unref?.();
      }),
    ]);

    if (outcome.settled) {
      return { exitCode: outcome.exitCode, signal: outcome.signal, forcedKill: false };
    }

    try {
      child.kill('SIGKILL');
    } catch {
      // 경합 시점에 이미 종료된 경우 그대로 exit 결과를 수거한다.
    }
    const [exitCode, signal] = await exited;
    return { exitCode, signal, forcedKill: true };
  } finally {
    if (killTimer !== undefined) clearTimeout(killTimer);
  }
}

/**
 * 지정된 환경변수 오버라이드로 `scripts/e2e-server.ts`를 기동하고,
 * 종료 시 자식 프로세스 런타임 `process.env` 스냅샷과 종료코드를 함께 반환한다.
 */
async function startIsolatedE2eServer(
  overrides: NodeJS.ProcessEnv,
  options: StartIsolatedE2eServerOptions = {},
): Promise<{
  baseUrl: string;
  stopServer: () => Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    forcedKill: boolean;
    runtimeEnv: { present: Record<string, boolean>; values: Record<string, string | undefined> };
  }>;
}> {
  const allocatePort = options.allocatePort ?? allocateFreeE2ePort;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
  const probeDir = mkdtempSync(join(tmpdir(), 'gon-e2e-env-probe-'));
  let handoffToCaller = false;

  try {
    options.onProbeDirCreated?.(probeDir);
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
      const port = await allocatePort();
      // 단일 포트 자식 서버는 playwright.config.ts와 동일한 buildWebServerEnv(port) 단일 원천으로 구성해
      // E2E_WORKERS='1'·TEST_PARALLEL_INDEX='' 회귀를 단위 테스트에서도 즉시 검출한다.
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...overrides,
        ...buildWebServerEnv(port),
      };
      if (options.parallelIndexMode === 'unset') {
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
      void exited.catch(() => undefined);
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
          child.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        handoffToCaller = true;
        return {
          baseUrl,
          stopServer: async () => {
            try {
              const { exitCode, signal, forcedKill } = await terminateChildProcess(child, exited, stopGraceMs);
              const runtimeEnv = JSON.parse(readFileSync(envSnapshotPath, 'utf8')) as {
                present: Record<string, boolean>;
                values: Record<string, string | undefined>;
              };
              return { exitCode, signal, forcedKill, runtimeEnv };
            } finally {
              rmSync(probeDir, { recursive: true, force: true });
            }
          },
        };
      } catch (error) {
        await terminateChildProcess(child, exited, stopGraceMs).catch(() => undefined);
        if (attempt < 2 && stderr.includes('EADDRINUSE')) continue;
        throw error;
      }
    }
    throw new Error('포트 충돌로 e2e-server를 시작하지 못했습니다.');
  } finally {
    if (!handoffToCaller) {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }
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
  const { baseUrl, stopServer } = await startIsolatedE2eServer(
    {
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
    },
    { parallelIndexMode: 'unset' },
  );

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

test('scripts/e2e-server.ts: playwright.config.ts의 buildWebServerEnv(port) 덮어쓰기 주입 시에도 정상 기동한다', async () => {
  const { baseUrl, stopServer } = await startIsolatedE2eServer(
    { E2E_WORKERS: '3', TEST_PARALLEL_INDEX: '2' },
    { parallelIndexMode: 'webServer' },
  );

  try {
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
  } finally {
    const { exitCode, forcedKill, runtimeEnv } = await stopServer();
    assert.equal(exitCode, 0);
    assert.equal(forcedKill, false);
    assert.equal(runtimeEnv.values.E2E_WORKERS, '1');
    assert.equal(runtimeEnv.present.TEST_PARALLEL_INDEX, true);
    assert.equal(runtimeEnv.values.TEST_PARALLEL_INDEX, '');
  }
});

test('startIsolatedE2eServer: 기동 전 포트 할당·검증 실패 시 probeDir 임시 디렉터리를 누수 없이 정리한다', async () => {
  let exhaustedProbeDir = '';
  await assert.rejects(
    () =>
      startIsolatedE2eServer(
        {},
        {
          allocatePort: async () => {
            throw new Error('simulated port allocation failure');
          },
          onProbeDirCreated: (dir) => {
            exhaustedProbeDir = dir;
          },
        },
      ),
    /simulated port allocation failure/,
  );
  assert.ok(exhaustedProbeDir.length > 0, 'probeDir 경로가 기록되어야 합니다.');
  assert.equal(existsSync(exhaustedProbeDir), false, '포트 할당 실패 시 probeDir이 즉시 삭제되어야 합니다.');

  let reservedPortProbeDir = '';
  await assert.rejects(
    () =>
      startIsolatedE2eServer(
        {},
        {
          allocatePort: async () => 4303,
          onProbeDirCreated: (dir) => {
            reservedPortProbeDir = dir;
          },
        },
      ),
    RangeError,
  );
  assert.ok(reservedPortProbeDir.length > 0, 'probeDir 경로가 기록되어야 합니다.');
  assert.equal(existsSync(reservedPortProbeDir), false, '예약 포트 거부 시 probeDir이 즉시 삭제되어야 합니다.');
});

test('startIsolatedE2eServer: onProbeDirCreated 콜백이 예외를 던져도 probeDir 임시 디렉터리를 누수 없이 정리한다', async () => {
  let callbackProbeDir = '';
  await assert.rejects(
    () =>
      startIsolatedE2eServer(
        {},
        {
          onProbeDirCreated: (dir) => {
            callbackProbeDir = dir;
            throw new Error('simulated onProbeDirCreated failure');
          },
        },
      ),
    /simulated onProbeDirCreated failure/,
  );
  assert.ok(callbackProbeDir.length > 0, 'probeDir 경로가 기록되어야 합니다.');
  assert.equal(existsSync(callbackProbeDir), false, 'onProbeDirCreated 예외 시 probeDir이 즉시 삭제되어야 합니다.');
});

test('terminateChildProcess: SIGTERM 정상 종료 및 미응답 시 SIGKILL 폴백을 보장한다', async () => {
  const spawnReadyChild = async (script: string) => {
    const child = spawn(process.execPath, ['-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
    void exited.catch(() => undefined);
    await new Promise<void>((resolve, reject) => {
      let stdout = '';
      const timer = setTimeout(() => reject(new Error('테스트 자식 프로세스 기동 시간 초과')), 5_000);
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
        if (stdout.includes('READY')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`테스트 자식 프로세스 조기 종료 (code=${String(code)})`));
      });
    });
    return { child, exited };
  };

  // 1. SIGTERM 정상 종료 경로: 긴 유예 시간(5s)을 주어도 즉시 종료되며 forcedKill=false를 반환한다.
  const graceful = await spawnReadyChild(
    "process.on('SIGTERM', () => process.exit(0)); console.log('READY'); setInterval(() => {}, 10_000);",
  );
  const gracefulResult = await terminateChildProcess(graceful.child, graceful.exited, 5_000);
  assert.equal(gracefulResult.forcedKill, false);
  assert.equal(gracefulResult.exitCode, 0);

  // 2. SIGTERM 미응답 경로: 유예 시간 초과 시 SIGKILL 폴백으로 정상 반환됨을 검증한다.
  // 참고: `terminateChildProcess` 자체는 `probeDir`을 소유·삭제하지 않으며, 아래 로컬 `mkdtempSync` + `finally`
  // 블록은 SIGKILL 폴백 이후 호출자 측 `finally` 정리 흐름이 막힘없이 실행되는지 확인하는 범위다.
  // 실제 `startIsolatedE2eServer` / `stopServer()`의 `probeDir` 생명주기 정리는 상단 전용 테스트가 담당한다.
  const probeDir = mkdtempSync(join(tmpdir(), 'gon-e2e-sigkill-probe-'));
  const stubborn = await spawnReadyChild(
    "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 10_000);",
  );
  try {
    const forcedResult = await terminateChildProcess(stubborn.child, stubborn.exited, 150);
    assert.equal(forcedResult.forcedKill, true);
    assert.equal(forcedResult.signal, 'SIGKILL');
    assert.equal(forcedResult.exitCode, null);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  assert.equal(existsSync(probeDir), false, 'SIGKILL 폴백 종료 후에도 probeDir이 정리되어야 합니다.');
});

test('GitHub Actions 워크플로는 main push + PR 트리거, PR 전용 취소, 40자리 액션 SHA, OS 버전 캐시 키, 슬래시 없는 아티팩트 이름을 유지한다', async () => {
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
  assert.match(appWorkflow, /99-playwright-ci-resilience\.conf/);
  assert.match(appWorkflow, /Acquire::Retries "3";/);
  assert.match(appWorkflow, /Acquire::http::Timeout "20";/);
  assert.match(appWorkflow, /Acquire::http::Pipeline-Depth "0";/);
  assert.match(appWorkflow, /DPkg::Lock::Timeout "60";/);
  assert.doesNotMatch(
    appWorkflow,
    /--foreground/,
    'timeout --foreground는 sudo apt-get 손자 프로세스를 고아로 남겨 dpkg 락 경합을 유발하므로 금지되어야 한다',
  );
  assert.match(appWorkflow, /timeout -k 10s 180s npx playwright install-deps chromium/);
  assert.match(appWorkflow, /timeout -k 10s 240s npx playwright install-deps chromium/);
  assert.match(appWorkflow, /sudo pkill -TERM -x apt-get/);
  assert.match(appWorkflow, /sudo pkill -KILL -x apt-get/);
  assert.match(appWorkflow, /sudo dpkg --configure -a \|\| true/);

  // [R1-M1 실측 검증] --foreground 없는 timeout -k가 손자 프로세스까지 프로세스 그룹 단위로 종료하는지 검증
  // (timeout은 직접 자식 sh 종료 즉시 반환하므로 병렬 부하 시 손자의 SIGTERM 처리·subreaper 회수 지연을 고려해 짧은 폴링으로 확인)
  if (process.platform === 'linux') {
    const pgRes = spawnSync(
      'timeout',
      ['-k', '1s', '0.25s', 'sh', '-c', 'sleep 30 & echo $!; wait'],
      { encoding: 'utf8' },
    );
    assert.equal(pgRes.status, 124, 'timeout 만료 시 종료 코드 124를 반환해야 한다');
    const grandchildPid = Number(pgRes.stdout.trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);
    const isSleepGrandchildAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const closeParen = stat.lastIndexOf(')');
        if (closeParen < 0) return false;
        const comm = stat.slice(stat.indexOf('('), closeParen + 1);
        const state = stat.slice(closeParen + 2).trimStart()[0];
        if (comm !== '(sleep)' || state === 'Z' || state === 'X') {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };

    let grandchildAlive = isSleepGrandchildAlive(grandchildPid);
    const deadline = Date.now() + 1_500;
    while (grandchildAlive && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      grandchildAlive = isSleepGrandchildAlive(grandchildPid);
    }
    if (grandchildAlive) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
        // ignore cleanup race
      }
    }
    assert.equal(
      grandchildAlive,
      false,
      `--foreground 없는 timeout 종료 후 손자 프로세스(pid=${grandchildPid})가 고아로 남지 않고 종료되어야 한다`,
    );
  }

  const awkMatch = /awk '([^']+)' \/etc\/apt\/apt-mirrors\.txt/.exec(appWorkflow);
  assert.ok(awkMatch, 'application.yml에 apt-mirrors.txt 우선순위 강등 awk 스크립트가 존재해야 한다');
  const awkProgram = awkMatch[1]!;

  const prioritizedMirrors = [
    'http://us-east-1.ec2.archive.ubuntu.com/ubuntu/\tpriority:1',
    'https://archive.ubuntu.com/ubuntu/\tpriority:2',
    'https://security.ubuntu.com/ubuntu/\tpriority:3',
    '',
  ].join('\n');
  const awkRes1 = spawnSync('awk', [awkProgram], {
    input: prioritizedMirrors,
    encoding: 'utf8',
  });
  assert.equal(awkRes1.status, 0);
  assert.equal(
    awkRes1.stdout,
    [
      'http://us-east-1.ec2.archive.ubuntu.com/ubuntu/\tpriority:99',
      'https://archive.ubuntu.com/ubuntu/\tpriority:2',
      'https://security.ubuntu.com/ubuntu/\tpriority:3',
      '',
    ].join('\n'),
  );

  const unprioritizedMirrors = [
    'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/',
    'https://archive.ubuntu.com/ubuntu/',
    '',
  ].join('\n');
  const awkRes2 = spawnSync('awk', [awkProgram], {
    input: unprioritizedMirrors,
    encoding: 'utf8',
  });
  assert.equal(awkRes2.status, 0);
  assert.equal(
    awkRes2.stdout,
    [
      'http://us-west-2.ec2.archive.ubuntu.com/ubuntu/',
      'https://archive.ubuntu.com/ubuntu/\tpriority:1',
      '',
    ].join('\n'),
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

/** `.github/workflows/` 및 선택적 `.github/actions/`를 동적 순회해 `ubuntu-24.04` 러너 고정을 검증한다(`#427`). */
function assertGitHubRunnerPinningInDir(githubRootDir: string): {
  workflowFiles: string[];
  compositeActionFiles: string[];
} {
  const workflowsDir = join(githubRootDir, 'workflows');
  const workflowFiles = readdirSync(workflowsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  assert.ok(workflowFiles.length >= 1, '.github/workflows/에 워크플로 YAML이 최소 1개 이상 필요합니다');

  const stripComments = (raw: string) =>
    raw.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '')).join('\n');

  for (const label of workflowFiles) {
    const uncommented = stripComments(readFileSync(join(workflowsDir, label), 'utf8'));
    assert.doesNotMatch(uncommented, /\bubuntu-latest\b/, `${label}: ubuntu-latest 금지`);
    const runsOnValues = [...uncommented.matchAll(/^\s*runs-on:(.*)$/gm)].map((m) =>
      m[1]!.trim().replace(/^['"]|['"]$/g, ''),
    );
    assert.ok(runsOnValues.length >= 1, `${label}: 최소 1개 이상의 runs-on 선언 필요`);
    for (const runner of runsOnValues) {
      assert.equal(runner, 'ubuntu-24.04', `${label}: ubuntu-24.04 고정 필요 (실제: ${runner})`);
    }
  }

  const compositeActionFiles: string[] = [];
  const actionsDir = join(githubRootDir, 'actions');
  if (existsSync(actionsDir)) {
    for (const entry of readdirSync(actionsDir, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      const fullPath = join(entry.parentPath, entry.name);
      compositeActionFiles.push(fullPath);
      const uncommented = stripComments(readFileSync(fullPath, 'utf8'));
      assert.doesNotMatch(uncommented, /\bubuntu-latest\b/, `복합 액션(${entry.name}): ubuntu-latest 금지`);
      for (const m of uncommented.matchAll(/^\s*runs-on:(.*)$/gm)) {
        assert.equal(m[1]!.trim().replace(/^['"]|['"]$/g, ''), 'ubuntu-24.04');
      }
    }
  }
  return { workflowFiles, compositeActionFiles };
}

test('GitHub Actions 워크플로의 모든 잡은 동적 순회 기준으로 부동 ubuntu-latest 대신 ubuntu-24.04 러너로 고정한다 (#427)', () => {
  const checked = assertGitHubRunnerPinningInDir(fileURLToPath(new URL('../.github', import.meta.url)));
  assert.ok(checked.workflowFiles.includes('application.yml') && checked.workflowFiles.includes('workflow-config.yml'));

  const tempRoot = mkdtempSync(join(tmpdir(), 'gon-ci-runner-guard-'));
  try {
    const tempGithub = join(tempRoot, '.github');
    const tempWorkflows = join(tempGithub, 'workflows');
    const tempActionDir = join(tempGithub, 'actions', 'sample');
    mkdirSync(tempWorkflows, { recursive: true });
    mkdirSync(tempActionDir, { recursive: true });
    writeFileSync(join(tempWorkflows, 'a.yml'), 'jobs:\n  one:\n    runs-on: ubuntu-24.04 # ok\n  two:\n    runs-on: "ubuntu-24.04"\n');
    writeFileSync(join(tempWorkflows, 'b.yaml'), "jobs:\n  lint:\n    runs-on: 'ubuntu-24.04'\n");
    writeFileSync(join(tempActionDir, 'action.yml'), 'runs:\n  using: composite\n  steps: []\n');
    assert.deepEqual(assertGitHubRunnerPinningInDir(tempGithub).workflowFiles, ['a.yml', 'b.yaml']);

    writeFileSync(join(tempWorkflows, 'empty.yml'), 'jobs: {}\n');
    assert.throws(() => assertGitHubRunnerPinningInDir(tempGithub), /runs-on 선언 필요/);
    rmSync(join(tempWorkflows, 'empty.yml'));

    for (const badRunner of ['ubuntu-latest', 'ubuntu-22.04', '${{ matrix.os }}']) {
      writeFileSync(join(tempWorkflows, 'bad.yml'), `jobs:\n  c:\n    runs-on: ${badRunner}\n`);
      assert.throws(() => assertGitHubRunnerPinningInDir(tempGithub), /ubuntu-latest|ubuntu-24\.04/);
    }
    rmSync(join(tempWorkflows, 'bad.yml'));

    writeFileSync(join(tempActionDir, 'action.yml'), '# ubuntu-latest comment ok\nruns:\n  steps:\n    - run: ubuntu-latest\n');
    assert.throws(() => assertGitHubRunnerPinningInDir(tempGithub), /복합 액션.*ubuntu-latest/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
