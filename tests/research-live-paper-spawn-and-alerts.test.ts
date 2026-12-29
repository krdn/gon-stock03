/**
 * `live_paper` 컨테이너 연구 워커 2종 핀닝 허용·오프라인 Isolate 잠금,
 * `trials=0` `SPAWN_FAILED` 멱등 재시도 복구, `outcomeHistory`/`alertDecision`
 * Tier 0/1/2 분류·회귀 감지·중복 억제(dedupe) 단위·통합·보안 경계 테스트.
 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import cluster from 'node:cluster';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import inspector from 'node:inspector';
import inspectorPromises from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as workerThreadsNs from 'node:worker_threads';
import workerThreads, { Worker } from 'node:worker_threads';
import { installLivePaperOutboundGuard } from '../scripts/live-paper-outbound-guard.ts';
import {
  evaluateAutopilotAlertDecision,
  runResearchAutopilot,
  type AutopilotCliOptions,
  type AutopilotOutcomeHistoryEntry,
  type AutopilotReport,
} from '../scripts/research-autopilot.ts';
import { readAutopilotStatus } from '../server/research/autopilot-status-reader.ts';
import { resolveWorkerScriptUrl } from '../server/research/research-runner.ts';
import { createResearchMount, createResearchService } from '../server/research/routes.ts';
import { resolveResearchWorkerScriptUrl } from '../server/research/worker-options.ts';

async function listenEphemeral(server: Server): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('임시 루프백 포트 바인딩 실패'));
        return;
      }
      if (addr.port === 4303 || addr.port === 4304) {
        reject(new Error(`운영 포트(${addr.port}) 충돌 감지 — 즉시 중단`));
        return;
      }
      resolve(addr.port);
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function makeAutopilotOpts(
  tmpDir: string,
  port: number,
  overrides: Partial<AutopilotCliOptions> = {},
): AutopilotCliOptions {
  return {
    help: false,
    dataset: 'synthetic-regime-benchmark',
    budget: 'quick',
    maxTrials: 65,
    baseUrl: `http://127.0.0.1:${port}`,
    weekKey: '2026-W52',
    reportPath: path.join(tmpDir, '.local', 'research-autopilot-latest.json'),
    lockPath: path.join(tmpDir, '.local', 'research-autopilot.lock'),
    timeoutMs: 30_000,
    dryRun: false,
    registerCandidates: true,
    json: true,
    cwd: tmpDir,
    pollIntervalMs: 40,
    ...overrides,
  };
}

test('1. [Scope 1] live_paper 송신 가드 하에서 고정 연구 워커 2종(research-worker·compute-worker)만 허용되어 주간 연구·절제·아레나·후보 평가가 완주하고 비허용 Worker 호출은 전수 차단된다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-lp-worker-allowlist-'));
  const prevKisKey = process.env.KIS_APP_KEY;
  const prevKisSecret = process.env.KIS_APP_SECRET;
  const prevWebhook = process.env.GON_STOCK_ALERT_WEBHOOK_URL;

  let mount: ReturnType<typeof createResearchMount> | null = null;
  let server: Server | null = null;
  let guard: ReturnType<typeof installLivePaperOutboundGuard> | null = null;

  try {
    // 인프로세스 시크릿이 메인 스레드 process.env에 존재하는 실제 live_paper 조건 모사
    process.env.KIS_APP_KEY = 'TEST_KIS_KEY_NEVER_INHERIT';
    process.env.KIS_APP_SECRET = 'TEST_KIS_SECRET_NEVER_INHERIT';
    process.env.GON_STOCK_ALERT_WEBHOOK_URL = 'https://hooks.example.com/test-never-inherit';

    mount = createResearchMount(
      {
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => path.join(tmp, 'workspace.sqlite'),
      },
      {
        researchDbPath: path.join(tmp, 'research.sqlite'),
        nodeEnv: 'production',
      },
    );
    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      void mount!.handle(req, res, u.pathname);
    });
    const port = await listenEphemeral(server);

    guard = installLivePaperOutboundGuard({
      infisicalOrigin: 'https://app.infisical.com',
      allowedLoopbackHttpPorts: [port],
    });

    const computeWorkerUrl = resolveResearchWorkerScriptUrl('compute-worker');
    const backupScriptUrl = new URL('../scripts/backup-sqlite.ts', import.meta.url);
    const nonWorkerResearchUrl = new URL('../server/research/worker-options.ts', import.meta.url);
    const symlinkWorkerPath = path.join(tmp, 'compute-worker.ts');
    symlinkSync(new URL('../server/research/compute-worker.ts', import.meta.url), symlinkWorkerPath);

    // (1-a) 적대적 우회 호출 전수 차단 검증
    const forbiddenCases: Array<{ label: string; invoke: () => unknown }> = [
      {
        label: 'eval: true 문자열 워커',
        invoke: () => new workerThreads.Worker('1+1', { eval: true }),
      },
      {
        label: 'ESM Named Worker eval: true',
        invoke: () => new Worker('1+1', { eval: true }),
      },
      {
        label: '비연구 스크립트(scripts/backup-sqlite.ts)',
        invoke: () =>
          new Worker(backupScriptUrl, {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: 'server/research 내부 비워커 모듈(worker-options.ts)',
        invoke: () =>
          new Worker(nonWorkerResearchUrl, {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: '고정 워커를 가리키는 외부 심볼릭 링크 URL',
        invoke: () =>
          new Worker(pathToFileURL(symlinkWorkerPath), {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: 'env 미지정(부모 process.env 암묵 상속 시도)',
        invoke: () =>
          new Worker(computeWorkerUrl, {
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: 'SHARE_ENV 공유 환경변수 시도',
        invoke: () =>
          new Worker(computeWorkerUrl, {
            env: workerThreads.SHARE_ENV,
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: 'NODE_ENV 외 시크릿/임의 환경변수 주입 시도',
        invoke: () =>
          new Worker(computeWorkerUrl, {
            env: { NODE_ENV: 'production', KIS_APP_SECRET: 'leak' },
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: '비허용 execArgv(--eval / --inspect) 주입 시도',
        invoke: () =>
          new Worker(computeWorkerUrl, {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings', '--inspect=0'],
          }),
      },
      {
        label: '과도한 resourceLimits 메모리 상한 초과 시도',
        invoke: () =>
          new Worker(computeWorkerUrl, {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
            resourceLimits: { maxOldGenerationSizeMb: 2048, maxYoungGenerationSizeMb: 64 },
          }),
      },
      {
        label: '쿼리스트링 포함 file: URL 변조 시도',
        invoke: () =>
          new Worker(new URL(`${computeWorkerUrl.href}?bypass=1`), {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
          }),
      },
      {
        label: '프로토타입 체인 시크릿 상속 env 우회 시도',
        invoke: () => {
          const sneakyEnv = Object.create({ KIS_APP_SECRET: 'proto-leak' }) as NodeJS.ProcessEnv;
          sneakyEnv.NODE_ENV = 'production';
          return new Worker(computeWorkerUrl, {
            env: sneakyEnv,
            execArgv: ['--no-warnings'],
          });
        },
      },
      {
        label: '비가산(non-enumerable) argv 옵션 은닉 시도',
        invoke: () => {
          const sneakyOpts: Record<string, unknown> = {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
          };
          Object.defineProperty(sneakyOpts, 'argv', {
            value: ['--evil'],
            enumerable: false,
          });
          return new Worker(computeWorkerUrl, sneakyOpts);
        },
      },
    ];

    for (const c of forbiddenCases) {
      assert.throws(
        c.invoke,
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
        `차단 누락 케이스: ${c.label}`,
      );
    }

    // (1-b) 고정 연구 워커 2종을 통한 주간 연구·가드레일 유도·절제·아레나·후보 평가 전체 파이프라인 정상 완주
    const report = await runResearchAutopilot(makeAutopilotOpts(tmp, port));
    assert.equal(report.status, 'COMPLETED', `예상 외 실패: ${report.errorCode} / ${report.errorMessage}`);
    assert.equal(report.exitCode, 0);
    assert.ok(report.runIds.evolution, '1단계 진화 라운드 ID가 기록되어야 합니다.');
    assert.ok(report.runIds.guardrailInduction, '2단계 가드레일 유도 라운드 ID가 기록되어야 합니다.');
    assert.ok(report.arenaId, 'Shadow Arena 세션이 완료되어야 합니다.');
    assert.ok(report.finalLedgerHash, 'finalLedgerHash가 산출되어야 합니다.');
    assert.ok(report.candidateRegistered, '승격 후보 평가(compute-worker)가 완료되어야 합니다.');
  } finally {
    if (guard) guard.uninstall();
    if (server) await closeServer(server);
    if (mount) await mount.close();
    if (prevKisKey === undefined) delete process.env.KIS_APP_KEY;
    else process.env.KIS_APP_KEY = prevKisKey;
    if (prevKisSecret === undefined) delete process.env.KIS_APP_SECRET;
    else process.env.KIS_APP_SECRET = prevKisSecret;
    if (prevWebhook === undefined) delete process.env.GON_STOCK_ALERT_WEBHOOK_URL;
    else process.env.GON_STOCK_ALERT_WEBHOOK_URL = prevWebhook;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. [Scope 1] live-paper-worker-lockdown 프리로드는 워커 V8 Isolate 내부에서 시크릿 환경변수를 소거하고 루프백·KIS VTS 포함 모든 네트워크·DNS·UDP·자식 프로세스·중첩 워커를 100% 봉쇄한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-worker-lockdown-probe-'));
  try {
    const preloadUrl = new URL('../scripts/live-paper-worker-lockdown.ts', import.meta.url);
    const probeWorkerPath = path.join(tmp, 'probe-worker.ts');
    writeFileSync(
      probeWorkerPath,
      `
      import childProcess from 'node:child_process';
      import dgram from 'node:dgram';
      import dns from 'node:dns';
      import dnsPromises from 'node:dns/promises';
      import http from 'node:http';
      import http2 from 'node:http2';
      import https from 'node:https';
      import net from 'node:net';
      import tls from 'node:tls';
      import { parentPort, Worker } from 'node:worker_threads';

      const codes: Record<string, string> = {};
      const recordSync = (name: string, fn: () => unknown) => {
        try {
          fn();
          codes[name] = 'ALLOWED_BUG';
        } catch (err) {
          codes[name] = String((err as { code?: string })?.code ?? 'ERR_NO_CODE');
        }
      };
      const recordAsync = async (name: string, fn: () => Promise<unknown>) => {
        try {
          await fn();
          codes[name] = 'ALLOWED_BUG';
        } catch (err) {
          codes[name] = String((err as { code?: string })?.code ?? 'ERR_NO_CODE');
        }
      };

      await recordAsync('fetchVts', () => fetch('https://openapivts.koreainvestment.com:29443/uapi/test'));
      await recordAsync('fetchLive', () => fetch('https://openapi.koreainvestment.com:9443/oauth2/tokenP'));
      await recordAsync('fetchLoopback', () => fetch('http://127.0.0.1:4304/api/state'));
      recordSync('webSocket', () => new WebSocket('ws://ops.koreainvestment.com:31000/tryitout'));
      recordSync('httpRequest', () => http.request('http://127.0.0.1:4304/api/state'));
      recordSync('httpsRequest', () => https.request('https://app.infisical.com'));
      recordSync('http2Connect', () => http2.connect('https://app.infisical.com'));
      recordSync('netConnect', () => {
        const sock = new net.Socket();
        sock.connect(4304, '127.0.0.1');
      });
      recordSync('netListen', () => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1');
      });
      recordSync('tlsConnect', () => tls.connect(443, 'app.infisical.com'));
      recordSync('dgramSocket', () => dgram.createSocket('udp4'));
      recordSync('dnsLookup', () => dns.lookup('localhost', () => {}));
      await recordAsync('dnsPromisesResolve', () => dnsPromises.resolve4('openapivts.koreainvestment.com'));
      recordSync('cpSpawn', () => childProcess.spawn('node', ['-v']));
      recordSync('cpExecSync', () => childProcess.execSync('node -v'));
      recordSync('nestedWorker', () => new Worker('1+1', { eval: true }));
      recordSync('builtinNestedWorker', () => {
        const wt = process.getBuiltinModule('node:worker_threads') as typeof import('node:worker_threads');
        return new wt.Worker('1+1', { eval: true });
      });

      parentPort!.postMessage({
        envKeys: Object.keys(process.env),
        nodeEnv: process.env.NODE_ENV,
        codes,
      });
      `,
      'utf8',
    );

    let probeWorker: Worker | null = null;
    const probeResult = await new Promise<{
      envKeys: string[];
      nodeEnv: string | undefined;
      codes: Record<string, string>;
    }>((resolve, reject) => {
      probeWorker = new Worker(pathToFileURL(probeWorkerPath), {
        env: {
          NODE_ENV: 'production',
          KIS_APP_SECRET: 'SHOULD_BE_SCRUBBED_BY_PRELOAD',
          INFISICAL_TOKEN: 'SHOULD_BE_SCRUBBED_BY_PRELOAD',
        },
        execArgv: ['--no-warnings', '--import', preloadUrl.href],
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
      });
      probeWorker.once('message', (msg) => resolve(msg));
      probeWorker.once('error', reject);
    }).finally(async () => {
      if (probeWorker) {
        await probeWorker.terminate();
      }
    });

    assert.deepEqual(probeResult.envKeys, ['NODE_ENV']);
    assert.equal(probeResult.nodeEnv, 'production');

    for (const netKey of [
      'fetchVts',
      'fetchLive',
      'fetchLoopback',
      'webSocket',
      'httpRequest',
      'httpsRequest',
      'http2Connect',
      'netConnect',
      'netListen',
      'tlsConnect',
      'dgramSocket',
      'dnsLookup',
      'dnsPromisesResolve',
    ]) {
      assert.equal(
        probeResult.codes[netKey],
        'LIVE_PAPER_WORKER_NETWORK_FORBIDDEN',
        `${netKey} 네트워크 차단 누락: ${probeResult.codes[netKey]}`,
      );
    }

    for (const childKey of ['cpSpawn', 'cpExecSync', 'nestedWorker', 'builtinNestedWorker']) {
      assert.equal(
        probeResult.codes[childKey],
        'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
        `${childKey} 자식/중첩 워커 차단 누락: ${probeResult.codes[childKey]}`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. [Scope 2] trials=0인 SPAWN_FAILED 실패행만 동일 idempotencyKey 재시도 시 새 라운드로 복구되며, 해시 불일치·동시성 초과·trials>0·비-SPAWN_FAILED 실패행은 기존 불변식을 엄격 유지한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-spawn-idempotency-'));
  let failSpawn = true;

  const svc = createResearchService({
    researchDbPath: path.join(tmp, 'research.sqlite'),
    workspaceDbPath: path.join(tmp, 'workspace.sqlite'),
    maxConcurrentRuns: 1,
    nodeEnv: 'test',
    getRiskHalted: () => false,
    resolveWorkerUrl: () => {
      if (failSpawn) {
        throw new Error('simulated transient worker spawn failure');
      }
      return resolveWorkerScriptUrl();
    },
  });

  try {
    const idemKey = 'autopilot-2026-W52-synth-s1-evo-quick';

    // (3-a) 최초 호출: SPAWN_FAILED 발생 (trials = 0)
    assert.throws(
      () =>
        svc.runner.startRun({
          datasetId: 'synthetic-regime-benchmark',
          seed: 'autopilot-2026-W52-evo',
          mode: 'evolution',
          budgetPreset: 'quick',
          idempotencyKey: idemKey,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'SPAWN_FAILED',
    );

    const firstFailedRuns = svc.store.listRuns({ state: 'failed' });
    assert.equal(firstFailedRuns.length, 1);
    const failedRunId = firstFailedRuns[0]!.id;
    assert.equal(firstFailedRuns[0]!.errorCode, 'SPAWN_FAILED');
    assert.equal(svc.store.listTrialsForRun(failedRunId).length, 0);

    // (3-b) 해시 불일치(다른 budgetPreset) 요청은 trials=0 SPAWN_FAILED 행에 대해서도 409 IDEMPOTENCY_HASH_MISMATCH 거부
    failSpawn = false;
    assert.throws(
      () =>
        svc.runner.startRun({
          datasetId: 'synthetic-regime-benchmark',
          seed: 'autopilot-2026-W52-evo',
          mode: 'evolution',
          budgetPreset: 'standard',
          idempotencyKey: idemKey,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'IDEMPOTENCY_HASH_MISMATCH',
    );

    // (3-b2) 동시 실행 슬롯 포화(maxConcurrentRuns=1) 중 재시도 시 429 CONCURRENCY_LIMIT_EXCEEDED로 거절하고 기존 idempotencyKey를 롤백 보존
    const activeBlocker = svc.store.createOrReplayRun({
      idempotencyKey: 'active-slot-holder',
      requestHash: 'hash-active-holder',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-holder',
      seed: 'seed-holder',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: firstFailedRuns[0]!.parentGenomeId!,
      lineageId: 'lineage-holder',
      config: {},
    });
    assert.throws(
      () =>
        svc.runner.startRun({
          datasetId: 'synthetic-regime-benchmark',
          seed: 'autopilot-2026-W52-evo',
          mode: 'evolution',
          budgetPreset: 'quick',
          idempotencyKey: idemKey,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'CONCURRENCY_LIMIT_EXCEEDED',
    );
    assert.equal(
      svc.store.getRunOrThrow(failedRunId).idempotencyKey,
      idemKey,
      '429 거절 시 기존 SPAWN_FAILED 행의 idempotencyKey가 조기 소실되면 안 됩니다.',
    );
    svc.store.cancelRun(activeBlocker.run.id);

    // (3-b3) 2회 연속 SPAWN_FAILED 발생 후 3번째 시도에서도 UNIQUE 충돌 없이 정상 복구 가능해야 함
    failSpawn = true;
    assert.throws(
      () =>
        svc.runner.startRun({
          datasetId: 'synthetic-regime-benchmark',
          seed: 'autopilot-2026-W52-evo',
          mode: 'evolution',
          budgetPreset: 'quick',
          idempotencyKey: idemKey,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'SPAWN_FAILED',
    );
    failSpawn = false;

    // (3-c) 동일 idempotencyKey + 동일 요청 본문 재시도: replayed=false로 새 라운드 생성 후 정상 완주
    const retried = svc.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'autopilot-2026-W52-evo',
      mode: 'evolution',
      budgetPreset: 'quick',
      idempotencyKey: idemKey,
    });
    assert.equal(retried.replayed, false);
    assert.notEqual(retried.run.id, failedRunId);

    const deadline = Date.now() + 15_000;
    let settled = svc.store.getRunOrThrow(retried.run.id);
    while (!['completed', 'failed', 'cancelled'].includes(settled.state) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
      settled = svc.store.getRunOrThrow(retried.run.id);
    }
    assert.equal(settled.state, 'completed');
    assert.equal(settled.idempotencyKey, idemKey);

    // 구 SPAWN_FAILED 실패 행은 감사 추적용으로 보존되되 idempotencyKey가 해제(null)되어야 함
    const preservedOld = svc.store.getRunOrThrow(failedRunId);
    assert.equal(preservedOld.state, 'failed');
    assert.equal(preservedOld.errorCode, 'SPAWN_FAILED');
    assert.equal(preservedOld.idempotencyKey, null);

    // 완료된 후 동일 idempotencyKey 재호출 시에는 정상 멱등 재생(replayed: true)
    const replayedCompleted = svc.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'autopilot-2026-W52-evo',
      mode: 'evolution',
      budgetPreset: 'quick',
      idempotencyKey: idemKey,
    });
    assert.equal(replayedCompleted.replayed, true);
    assert.equal(replayedCompleted.run.id, settled.id);

    // (3-d) 비-SPAWN_FAILED 실패 행(예: WORKER_EXECUTION_ERROR, trials=0)은 절대 재기동하지 않고 replayed: true 유지
    const nonSpawnKey = 'non-spawn-failed-key';
    const createdNonSpawn = svc.store.createOrReplayRun({
      idempotencyKey: nonSpawnKey,
      requestHash: 'hash-non-spawn',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-1',
      seed: 'seed-non-spawn',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: settled.parentGenomeId!,
      lineageId: 'lineage-test',
      config: {},
    });
    svc.store.failRun({
      runId: createdNonSpawn.run.id,
      errorCode: 'WORKER_EXECUTION_ERROR',
      message: '워커 내부 계산 오류',
    });
    const replayNonSpawn = svc.store.createOrReplayRun({
      idempotencyKey: nonSpawnKey,
      requestHash: 'hash-non-spawn',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-1',
      seed: 'seed-non-spawn',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: settled.parentGenomeId!,
      lineageId: 'lineage-test',
      config: {},
    });
    assert.equal(replayNonSpawn.replayed, true);
    assert.equal(replayNonSpawn.run.id, createdNonSpawn.run.id);

    // (3-e) SPAWN_FAILED이더라도 이미 trial이 1건 이상 등록된 행(DSR 예산 소비)은 절대 재기동하지 않고 replayed: true 유지
    const withTrialKey = 'spawn-failed-after-trial-key';
    const createdWithTrial = svc.store.createOrReplayRun({
      idempotencyKey: withTrialKey,
      requestHash: 'hash-with-trial',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-1',
      seed: 'seed-with-trial',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: settled.parentGenomeId!,
      lineageId: 'lineage-test',
      config: {},
    });
    const leasedWithTrial = svc.store.acquireRunLease(createdWithTrial.run.id, 60_000)!;
    const parentGenome = svc.store.getGenomeOrThrow(settled.parentGenomeId!);
    svc.store.registerTrialBeforeEval({
      runId: leasedWithTrial.id,
      fencingToken: leasedWithTrial.fencingToken,
      iteration: 0,
      trialKey: 'iter-0-baseline',
      lineageId: parentGenome.lineageId,
      genome: parentGenome.genome,
      genomeId: parentGenome.genomeId,
      parentGenomeId: null,
      family: parentGenome.family,
      unconstrained: parentGenome.unconstrained,
      leaseMs: 60_000,
    });
    svc.store.failRun({
      runId: leasedWithTrial.id,
      fencingToken: leasedWithTrial.fencingToken,
      errorCode: 'SPAWN_FAILED',
      message: '재개 중 스폰 실패',
    });
    assert.equal(svc.store.listTrialsForRun(leasedWithTrial.id).length, 1);

    const replayWithTrial = svc.store.createOrReplayRun({
      idempotencyKey: withTrialKey,
      requestHash: 'hash-with-trial',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-1',
      seed: 'seed-with-trial',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: settled.parentGenomeId!,
      lineageId: 'lineage-test',
      config: {},
    });
    assert.equal(replayWithTrial.replayed, true);
    assert.equal(replayWithTrial.run.id, createdWithTrial.run.id);
  } finally {
    await svc.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. [Scope 3] outcomeHistory · alertDecision: Tier 0 정상 DSR 억제, 관측 일수 급감 회귀 즉시 경보, Tier 1 일시 스킵 3주 기준 및 4주차 dedupe, Tier 2 하드 실패 1회차 즉시 경보·동일 오류 dedupe·오류 변경 재경보·복구 리셋 검증', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-alert-tiers-'));
  let mode:
    | { kind: 'dsr'; tradingDays: number }
    | { kind: 'active_run'; tradingDays: number }
    | { kind: 'completed'; tradingDays: number }
    | { kind: 'spawn_failed'; tradingDays: number }
    | { kind: 'arena_cancelled'; tradingDays: number } = { kind: 'dsr', tradingDays: 43 };

  const mockServer = createServer((req, res) => {
    const url = req.url ?? '/';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');

    const datasets = [
      {
        id: 'synthetic-regime-benchmark',
        label: 'Synth',
        datasetKind: 'synthetic_regime_benchmark',
        available: true,
        promotable: false,
        tradingDays: 500,
        assetCount: 6,
        datasetSha: 'deadbeef01',
        sufficiencyStatus: 'SYNTHETIC_BENCHMARK',
      },
      {
        id: 'observed-daily-local',
        label: 'Obs',
        datasetKind: 'observed_daily_adjusted',
        available: true,
        promotable: mode.tradingDays >= 756,
        tradingDays: mode.tradingDays,
        assetCount: 10,
        datasetSha: 'deadbeef02',
        sufficiencyStatus: mode.tradingDays >= 252 ? 'SUFFICIENT' : 'INSUFFICIENT_DATA',
      },
    ];

    if (req.method === 'GET' && url === '/api/research/overview') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          counts: {
            genomes: 2,
            seeds: 2,
            runs: 1,
            activeRuns: mode.kind === 'active_run' ? 1 : 0,
            completedRuns: 1,
            trialsCumulative: 100,
            arenaSessions: 1,
            candidates: 0,
          },
          nCumulative: 100,
          riskHalted: false,
          datasets,
          recentRuns: [],
          topGenomes: [
            { genomeId: 'g-alpha-1', family: 'single_rule', unconstrained: false },
            { genomeId: 'g-alpha-2', family: 'single_rule', unconstrained: false },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url === '/api/research/datasets') {
      res.writeHead(200);
      res.end(JSON.stringify({ datasets }));
      return;
    }
    if (req.method === 'POST' && url === '/api/research/runs') {
      if (mode.kind === 'spawn_failed') {
        res.writeHead(500);
        res.end(
          JSON.stringify({
            code: 'SPAWN_FAILED',
            error: '연구 워커 기동에 실패했습니다: simulated spawn error',
          }),
        );
        return;
      }
      res.writeHead(202);
      res.end(
        JSON.stringify({
          replayed: false,
          run: {
            id: 'run-evo-ok',
            idempotencyKey: 'k1',
            state: 'completed',
            revision: 2,
            datasetId: 'observed-daily-local',
            seed: 's',
            mode: 'evolution',
            budgetPreset: 'quick',
            progress: {
              completedIterations: 4,
              totalIterations: 4,
              championGenomeId: 'g-alpha-1',
              championScore: 71.2,
              championDeterministicHash: 'abcd1234',
            },
            summary: {
              status: 'ok',
              championGenomeId: 'g-alpha-1',
              championHash: 'abcd1234',
              championScore: 71.2,
              championHoldoutScore: 68.1,
              nCumulative: 105,
            },
            errorCode: null,
            createdAt: '2026-12-19T00:00:00.000Z',
            updatedAt: '2026-12-19T00:01:00.000Z',
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/runs/')) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          run: {
            id: url.split('/').pop(),
            idempotencyKey: 'k',
            state: 'completed',
            revision: 2,
            datasetId: 'observed-daily-local',
            seed: 's',
            mode: 'evolution',
            budgetPreset: 'quick',
            progress: {
              completedIterations: 4,
              totalIterations: 4,
              championGenomeId: 'g-alpha-1',
              championScore: 71.2,
              championDeterministicHash: 'abcd1234',
            },
            summary: {
              status: 'ok',
              championGenomeId: 'g-alpha-1',
              championHash: 'abcd1234',
              championScore: 71.2,
              championHoldoutScore: 68.1,
              nCumulative: 110,
            },
            errorCode: null,
            createdAt: '2026-12-19T00:00:00.000Z',
            updatedAt: '2026-12-19T00:01:00.000Z',
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/genomes/')) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          genome: {
            genomeId: 'g-alpha-1',
            family: 'single_rule',
            unconstrained: true,
          },
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.endsWith('/branch')) {
      res.writeHead(202);
      res.end(
        JSON.stringify({
          replayed: false,
          run: {
            id: 'run-gi-ok',
            idempotencyKey: 'k2',
            state: 'completed',
            revision: 2,
            datasetId: 'observed-daily-local',
            seed: 's2',
            mode: 'guardrail_induction',
            budgetPreset: 'quick',
            progress: {
              completedIterations: 4,
              totalIterations: 4,
              championGenomeId: 'g-alpha-1',
              championScore: 72.0,
              championDeterministicHash: 'abcd1234',
            },
            summary: {
              status: 'ok',
              championGenomeId: 'g-alpha-1',
              championHash: 'abcd1234',
              championScore: 72.0,
              championHoldoutScore: 69.0,
              nCumulative: 110,
            },
            errorCode: null,
            createdAt: '2026-12-19T00:00:00.000Z',
            updatedAt: '2026-12-19T00:01:00.000Z',
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/ablation/')) {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/genomes?')) {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          genomes: [
            { genomeId: 'g-alpha-1', family: 'single_rule', unconstrained: false },
            { genomeId: 'g-alpha-2', family: 'single_rule', unconstrained: false },
          ],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/arena?')) {
      res.writeHead(200);
      res.end(JSON.stringify({ sessions: [] }));
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/start') {
      const state = mode.kind === 'arena_cancelled' ? 'cancelled' : 'completed';
      res.writeHead(200);
      res.end(
        JSON.stringify({
          arena: {
            id: `arena-${state}`,
            datasetId: 'observed-daily-local',
            state,
            revision: 1,
            tapeCursor: 300,
            totalBars: 300,
            finalLedgerHash: state === 'completed' ? '0fc931088f0fa5fa71dbf6a5068717c45b2b71caae261df411a4a54f363c5421' : null,
            genomeIds: ['g-alpha-1', 'g-alpha-2'],
            standings: [{ rank: 1, genomeId: 'g-alpha-1', totalScore: 76.5, totalReturnPct: 12, maxDrawdown: 4, sharpe: 1.4 }],
            createdAt: '2026-12-19T00:00:00.000Z',
            updatedAt: '2026-12-19T00:01:00.000Z',
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });

  const port = await listenEphemeral(mockServer);
  const runWeek = async (weekKey: string, overrideUrl?: string): Promise<AutopilotReport> =>
    await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, {
        dataset: 'auto',
        registerCandidates: false,
        weekKey,
        ...(overrideUrl ? { baseUrl: overrideUrl } : {}),
      }),
    );

  try {
    // 1) Tier 0 정상 DSR 초기 축적: 4주 연속(<252일) 스킵되어도 절대 에스컬레이션하지 않음
    for (const [wk, days] of [
      ['2026-W01', 43],
      ['2026-W02', 93],
      ['2026-W03', 150],
      ['2026-W04', 210],
    ] as const) {
      mode = { kind: 'dsr', tradingDays: days };
      const rep = await runWeek(wk);
      assert.equal(rep.status, 'SKIPPED_OBSERVED_INSUFFICIENT');
      assert.equal(rep.alertDecision.tier, 'tier0_dsr_hold');
      assert.equal(rep.alertDecision.consecutiveTransientSkipWeeks, 0);
      assert.equal(rep.alertDecision.observedRegressionDetected, false);
      assert.equal(rep.alertDecision.shouldEscalate, false);
    }

    // 2) 252일 이상 달성 완주(2026-W05: 965일) 후 관측 일봉 급감 회귀(2026-W06: 43일) -> 즉시 Tier 2 회귀 경보!
    mode = { kind: 'completed', tradingDays: 965 };
    const w05 = await runWeek('2026-W05');
    assert.equal(w05.status, 'COMPLETED');
    assert.equal(w05.alertDecision.tier, 'normal');
    assert.equal(w05.alertDecision.maxObservedTradingDaysSeen, 965);
    assert.equal(w05.alertDecision.shouldEscalate, false);

    mode = { kind: 'dsr', tradingDays: 43 };
    const w06Regress = await runWeek('2026-W06');
    assert.equal(w06Regress.status, 'SKIPPED_OBSERVED_INSUFFICIENT');
    assert.equal(w06Regress.alertDecision.observedRegressionDetected, true);
    assert.equal(w06Regress.alertDecision.tier, 'tier2_hard_failure');
    assert.equal(w06Regress.alertDecision.reason, 'OBSERVED_TRADING_DAYS_REGRESSION');
    assert.equal(w06Regress.alertDecision.dedupedRepeatAlert, false);
    assert.equal(w06Regress.alertDecision.shouldEscalate, true);

    // 동일 회귀 미해소 차주(2026-W07: 48일) -> dedupe 작동(shouldEscalate=false, dedupedRepeatAlert=true)
    mode = { kind: 'dsr', tradingDays: 48 };
    const w07RegressDedupe = await runWeek('2026-W07');
    assert.equal(w07RegressDedupe.alertDecision.observedRegressionDetected, true);
    assert.equal(w07RegressDedupe.alertDecision.escalationConditionMet, true);
    assert.equal(w07RegressDedupe.alertDecision.dedupedRepeatAlert, true);
    assert.equal(w07RegressDedupe.alertDecision.shouldEscalate, false);

    // 정상 복구(2026-W08)
    mode = { kind: 'completed', tradingDays: 970 };
    const w08 = await runWeek('2026-W08');
    assert.equal(w08.alertDecision.tier, 'normal');
    assert.equal(w08.alertDecision.shouldEscalate, false);

    // 3) Tier 1 일시 스킵: 1주·2주 억제 -> 3주 연속 시 경보 -> 4주 연속 시 dedupe 억제
    const unusedServer = createServer();
    const deadPort = await listenEphemeral(unusedServer);
    await closeServer(unusedServer);
    const deadUrl = `http://127.0.0.1:${deadPort}`;

    const w09 = await runWeek('2026-W09', deadUrl);
    assert.equal(w09.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(w09.alertDecision.tier, 'tier1_transient_skip');
    assert.equal(w09.alertDecision.consecutiveTransientSkipWeeks, 1);
    assert.equal(w09.alertDecision.shouldEscalate, false);

    mode = { kind: 'active_run', tradingDays: 970 };
    const w10 = await runWeek('2026-W10');
    assert.equal(w10.status, 'SKIPPED_ACTIVE_RUN_EXISTS');
    assert.equal(w10.alertDecision.tier, 'tier1_transient_skip');
    assert.equal(w10.alertDecision.consecutiveTransientSkipWeeks, 2);
    assert.equal(w10.alertDecision.shouldEscalate, false);

    const w11 = await runWeek('2026-W11', deadUrl);
    assert.equal(w11.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(w11.alertDecision.consecutiveTransientSkipWeeks, 3);
    assert.equal(w11.alertDecision.reason, 'TRANSIENT_SKIP_STREAK_THRESHOLD');
    assert.equal(w11.alertDecision.dedupedRepeatAlert, false);
    assert.equal(w11.alertDecision.shouldEscalate, true);

    const w12 = await runWeek('2026-W12', deadUrl);
    assert.equal(w12.alertDecision.consecutiveTransientSkipWeeks, 4);
    assert.equal(w12.alertDecision.escalationConditionMet, true);
    assert.equal(w12.alertDecision.dedupedRepeatAlert, true);
    assert.equal(w12.alertDecision.shouldEscalate, false);

    // 4) Tier 2 하드 실패(SPAWN_FAILED): 3주 대기 없이 최초 1회(W13) 즉시 에스컬레이션 + 동일 오류 dedupe + 다른 오류 재경보 + 복구 후 재발 경보
    mode = { kind: 'spawn_failed', tradingDays: 975 };
    const w13 = await runWeek('2026-W13');
    assert.equal(w13.status, 'FAILED');
    assert.equal(w13.errorCode, 'SPAWN_FAILED');
    assert.equal(w13.alertDecision.tier, 'tier2_hard_failure');
    assert.equal(w13.alertDecision.reason, 'HARD_FAILURE_IMMEDIATE');
    assert.equal(w13.alertDecision.consecutiveHardFailureWeeks, 1);
    assert.equal(w13.alertDecision.sameErrorStreakWeeks, 1);
    assert.equal(w13.alertDecision.dedupedRepeatAlert, false);
    assert.equal(w13.alertDecision.shouldEscalate, true);

    // autopilot-status-reader 하드닝 리더도 SPAWN_FAILED 코드를 UNKNOWN_ERROR_CODE로 마스킹하지 않고 정식 허용하는지 확인
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const statusView = readAutopilotStatus({
      workspaceDbPath: path.join(tmp, '.local', 'workspace.sqlite'),
    });
    assert.equal(statusView.state, 'ok');
    assert.equal(statusView.report?.errorCode, 'SPAWN_FAILED');

    // 같은 주차(W13) 중복 실행 및 차주(W14) 동일 SPAWN_FAILED 반복 시 dedupe
    const w13Repeat = await runWeek('2026-W13');
    assert.equal(w13Repeat.alertDecision.sameErrorStreakWeeks, 1);
    assert.equal(w13Repeat.alertDecision.dedupedRepeatAlert, true);
    assert.equal(w13Repeat.alertDecision.shouldEscalate, false);

    const w14Repeat = await runWeek('2026-W14');
    assert.equal(w14Repeat.alertDecision.consecutiveHardFailureWeeks, 2);
    assert.equal(w14Repeat.alertDecision.sameErrorStreakWeeks, 2);
    assert.equal(w14Repeat.alertDecision.dedupedRepeatAlert, true);
    assert.equal(w14Repeat.alertDecision.shouldEscalate, false);

    // 차주(W15) 다른 하드 실패(ARENA_CANCELLED)로 장애 시그니처가 바뀌면 dedupe 해제 후 즉시 재경보
    mode = { kind: 'arena_cancelled', tradingDays: 975 };
    const w15DifferentErr = await runWeek('2026-W15');
    assert.equal(w15DifferentErr.status, 'ARENA_CANCELLED');
    assert.equal(w15DifferentErr.alertDecision.consecutiveHardFailureWeeks, 3);
    assert.equal(w15DifferentErr.alertDecision.sameErrorStreakWeeks, 1);
    assert.equal(w15DifferentErr.alertDecision.dedupedRepeatAlert, false);
    assert.equal(w15DifferentErr.alertDecision.shouldEscalate, true);

    // 정상 완료(W16)로 해소된 뒤 W17에 SPAWN_FAILED가 새로 발생하면 다시 최초 1회 즉시 경보
    mode = { kind: 'completed', tradingDays: 980 };
    const w16Recovered = await runWeek('2026-W16');
    assert.equal(w16Recovered.alertDecision.shouldEscalate, false);
    assert.equal(w16Recovered.alertDecision.consecutiveHardFailureWeeks, 0);

    mode = { kind: 'spawn_failed', tradingDays: 980 };
    const w17FreshIncident = await runWeek('2026-W17');
    assert.equal(w17FreshIncident.alertDecision.consecutiveHardFailureWeeks, 1);
    assert.equal(w17FreshIncident.alertDecision.dedupedRepeatAlert, false);
    assert.equal(w17FreshIncident.alertDecision.shouldEscalate, true);

    // 디스크에 기록된 outcomeHistory 원자 보존 검증
    const persisted = JSON.parse(
      readFileSync(path.join(tmp, '.local', 'research-autopilot-latest.json'), 'utf8'),
    ) as AutopilotReport;
    assert.equal(persisted.outcomeHistory.length, 17);
    assert.equal(persisted.outcomeHistory[persisted.outcomeHistory.length - 1]?.weekKey, '2026-W17');
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. [R1-B1] live_paper 가드 활성 중 Worker.prototype.constructor · 인스턴스 프로토타입 체인 · Reflect · 모든 worker_threads export 어디에서도 원본 raw Worker 생성자가 노출되지 않고 복원 시 원복된다', async () => {
  const rawWorkerBefore = workerThreads.Worker;
  const rawProtoConstructorBefore = rawWorkerBefore.prototype.constructor;
  assert.equal(rawProtoConstructorBefore, rawWorkerBefore);

  const guard = installLivePaperOutboundGuard({
    infisicalOrigin: 'https://app.infisical.com',
    allowedLoopbackHttpPorts: [45321],
  });

  try {
    const guardedCtor = workerThreads.Worker;
    assert.notEqual(guardedCtor, rawWorkerBefore);

    // (5-a) 클래스 prototype.constructor 및 ESM 네임스페이스/getBuiltinModule 경로 검사
    assert.equal(guardedCtor.prototype.constructor, guardedCtor);
    assert.notEqual(guardedCtor.prototype.constructor, rawWorkerBefore);
    assert.equal(workerThreadsNs.Worker, guardedCtor);
    assert.equal(workerThreadsNs.Worker.prototype.constructor, guardedCtor);

    const builtinWt = process.getBuiltinModule('node:worker_threads') as Record<string, unknown>;
    for (const exportName of Object.getOwnPropertyNames(builtinWt)) {
      const val = builtinWt[exportName];
      assert.notEqual(val, rawWorkerBefore, `worker_threads.${exportName}에서 원본 Worker 노출 감지`);
      if (typeof val === 'function' || (typeof val === 'object' && val !== null)) {
        let exportProto: object | null =
          typeof val === 'function' && val.prototype
            ? (val.prototype as object)
            : Reflect.getPrototypeOf(val as object);
        while (exportProto !== null) {
          assert.notEqual(
            Reflect.get(exportProto, 'constructor'),
            rawWorkerBefore,
            `worker_threads.${exportName} 프로토타입 체인에서 원본 Worker 노출 감지`,
          );
          exportProto = Reflect.getPrototypeOf(exportProto);
        }
      }
    }

    const computeWorkerUrl = resolveResearchWorkerScriptUrl('compute-worker');

    // new 없는 직접 호출 및 변조된 Reflect.construct newTarget 호출도 모두 차단
    assert.throws(
      () =>
        (guardedCtor as unknown as (u: URL, o: Record<string, unknown>) => unknown)(
          computeWorkerUrl,
          { env: { NODE_ENV: 'production' } },
        ),
      (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
    );
    class SpoofedWorkerTarget {}
    assert.throws(
      () =>
        Reflect.construct(
          guardedCtor,
          [computeWorkerUrl, { env: { NODE_ENV: 'production' } }],
          SpoofedWorkerTarget,
        ),
      (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
    );

    assert.throws(
      () => {
        const escaped = new (guardedCtor.prototype.constructor as typeof Worker)('1+1', { eval: true });
        void escaped.terminate();
      },
      (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
    );

    // (5-b) 실제 허용된 compute-worker 인스턴스의 constructor 및 전체 프로토타입 체인에서도 raw Worker 노출 0건
    const instance = new Worker(computeWorkerUrl, {
      env: { NODE_ENV: 'production' },
      execArgv: ['--no-warnings'],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
      workerData: null,
    });

    try {
      assert.equal(instance instanceof workerThreads.Worker, true);
      assert.equal(instance.constructor, guardedCtor);
      assert.notEqual(instance.constructor, rawWorkerBefore);

      let proto: object | null = Reflect.getPrototypeOf(instance);
      while (proto !== null) {
        const ctor = Reflect.get(proto, 'constructor');
        assert.notEqual(ctor, rawWorkerBefore, '인스턴스 프로토타입 체인에서 원본 raw Worker 생성자 탈출 감지');
        for (const propName of Object.getOwnPropertyNames(proto)) {
          const desc = Object.getOwnPropertyDescriptor(proto, propName);
          if (desc && 'value' in desc) {
            assert.notEqual(desc.value, rawWorkerBefore, `프로토타입 속성(${propName})에서 raw Worker 노출 감지`);
          }
        }
        proto = Reflect.getPrototypeOf(proto);
      }

      assert.throws(
        () => {
          const escaped = new (instance.constructor as typeof Worker)('1+1', { eval: true });
          void escaped.terminate();
        },
        (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
      );
      const instProto = Reflect.getPrototypeOf(instance) as { constructor: typeof Worker };
      assert.throws(
        () => {
          const escaped = new instProto.constructor('1+1', { eval: true });
          void escaped.terminate();
        },
        (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
      );
    } finally {
      await instance.terminate();
    }
  } finally {
    guard.uninstall();
  }

  assert.equal(workerThreads.Worker, rawWorkerBefore);
  assert.equal(workerThreads.Worker.prototype.constructor, rawWorkerBefore);
});

test('6. [R1-M1] 워커 오프라인 잠금 및 메인 가드가 ChildProcess 생성자·ChildProcess.prototype.spawn·_forkChild·cluster·inspector·Worker.prototype.constructor·process.binding(process_wrap/spawn_sync) 경로를 전수 차단한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-m1-proc-surfaces-'));
  try {
    // (6-a) 워커 Isolate 내부 모든 프로세스·스레드·바인딩 생성 경로 차단 검증
    const preloadUrl = new URL('../scripts/live-paper-worker-lockdown.ts', import.meta.url);
    const probePath = path.join(tmp, 'm1-probe.ts');
    writeFileSync(
      probePath,
      `
      import childProcess, { ChildProcess } from 'node:child_process';
      import cluster from 'node:cluster';
      import inspector from 'node:inspector';
      import path from 'node:path';
      import workerThreads, { BroadcastChannel, Worker } from 'node:worker_threads';

      const results: Record<string, string> = {};
      const check = (label: string, fn: () => unknown, cleanup?: (val: unknown) => void) => {
        let val: unknown;
        try {
          val = fn();
          results[label] = 'ALLOWED_BUG';
        } catch (err) {
          results[label] = String((err as { code?: string })?.code ?? 'ERR_NO_CODE');
        } finally {
          try {
            cleanup?.(val);
          } catch {
            // 정리 예외 무시
          }
        }
      };

      const rawCpProtoSpawn = ChildProcess.prototype.spawn;
      check('newChildProcess', () => new ChildProcess());
      check('cpProtoSpawn', () => {
        const fakeCp = Object.create(ChildProcess.prototype) as ChildProcess & { kill?: (s?: string) => void };
        rawCpProtoSpawn.call(fakeCp, {
          file: process.execPath,
          args: [process.execPath, '-e', 'process.exit(0)'],
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        return fakeCp;
      }, (cpObj) => {
        (cpObj as { kill?: (s?: string) => void } | undefined)?.kill?.('SIGKILL');
      });
      check('cpForkChild', () => (childProcess as unknown as { _forkChild: (fd: number) => void })._forkChild(-1));
      check('clusterSetupPrimary', () => {
        cluster.setupPrimary({ exec: path.join(process.cwd(), '__nonexistent_cluster_target__.js') });
      });
      check('clusterFork', () => {
        cluster.setupPrimary({ exec: '__nonexistent_cluster_worker__.js', silent: true });
        return cluster.fork();
      }, (w) => {
        (w as { process?: { kill?: (s?: string) => void } } | undefined)?.process?.kill?.('SIGKILL');
      });
      check('workerProtoCtor', () => new (Worker.prototype.constructor as typeof Worker)('1+1', { eval: true }), (w) => {
        void (w as Worker | undefined)?.terminate?.();
      });
      check('broadcastChannel', () => new BroadcastChannel('leak-chan'), (bc) => {
        (bc as BroadcastChannel | undefined)?.close?.();
      });
      check('inspectorOpen', () => {
        inspector.open(0, '127.0.0.1', false);
        return true;
      }, () => {
        inspector.close();
      });
      check('clusterWorkerCtor', () => new cluster.Worker());
      check('bindingProcessWrap', () => (process as unknown as { binding: (s: string) => unknown }).binding('process_wrap'));
      check('bindingSpawnSync', () => (process as unknown as { binding: (s: string) => unknown }).binding('spawn_sync'));
      check('linkedBinding', () => (process as unknown as { _linkedBinding: (s: string) => unknown })._linkedBinding('process_wrap'));

      if (typeof (workerThreads as unknown as { postMessageToThread?: unknown }).postMessageToThread === 'function') {
        try {
          await (workerThreads as unknown as { postMessageToThread: (t: number, v: unknown) => Promise<void> }).postMessageToThread(0, 'leak');
          results.postMessageToThread = 'ALLOWED_BUG';
        } catch (err) {
          results.postMessageToThread = String((err as { code?: string })?.code ?? 'ERR_NO_CODE');
        }
      }

      workerThreads.parentPort!.postMessage(results);
      `,
      'utf8',
    );

    let m1Worker: Worker | null = null;
    const workerResults = await new Promise<Record<string, string>>((resolve, reject) => {
      m1Worker = new Worker(pathToFileURL(probePath), {
        env: { NODE_ENV: 'production' },
        execArgv: ['--no-warnings', '--import', preloadUrl.href],
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
      });
      m1Worker.once('message', (m) => resolve(m as Record<string, string>));
      m1Worker.once('error', reject);
    }).finally(async () => {
      if (m1Worker) {
        await m1Worker.terminate();
      }
    });

    for (const key of [
      'newChildProcess',
      'cpProtoSpawn',
      'cpForkChild',
      'clusterFork',
      'clusterSetupPrimary',
      'clusterWorkerCtor',
      'workerProtoCtor',
      'bindingProcessWrap',
      'bindingSpawnSync',
      'linkedBinding',
    ]) {
      assert.equal(
        workerResults[key],
        'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
        `워커 내부 프로세스/스레드 우회 차단 누락(${key}): ${workerResults[key]}`,
      );
    }
    assert.equal(workerResults.broadcastChannel, 'LIVE_PAPER_WORKER_NETWORK_FORBIDDEN');
    assert.equal(workerResults.inspectorOpen, 'LIVE_PAPER_WORKER_NETWORK_FORBIDDEN');
    if ('postMessageToThread' in workerResults) {
      assert.equal(workerResults.postMessageToThread, 'LIVE_PAPER_WORKER_NETWORK_FORBIDDEN');
    }

    // (6-b) 메인 스레드 installLivePaperOutboundGuard에서도 ChildProcess.prototype.spawn · new ChildProcess · _forkChild · cluster.setupPrimary/Worker 차단
    const guard = installLivePaperOutboundGuard({
      infisicalOrigin: 'https://app.infisical.com',
      allowedLoopbackHttpPorts: [45322],
    });
    try {
      for (const fn of [
        () => new childProcess.ChildProcess(),
        () => {
          const fakeCp = Object.create(childProcess.ChildProcess.prototype) as childProcess.ChildProcess;
          try {
            (
              childProcess.ChildProcess.prototype as unknown as {
                spawn: (opts: Record<string, unknown>) => void;
              }
            ).spawn.call(fakeCp, {
              file: process.execPath,
              args: [process.execPath, '-e', 'process.exit(0)'],
              stdio: ['ignore', 'ignore', 'ignore'],
            });
          } finally {
            fakeCp.kill?.('SIGKILL');
          }
        },
        () => (childProcess as unknown as { _forkChild: (fd: number) => void })._forkChild(-1),
        () => cluster.setupPrimary({ exec: '__nonexistent_main_cluster_target__.js' }),
        () => new ((cluster as unknown as { Worker: new () => unknown }).Worker)(),
      ]) {
        assert.throws(
          fn,
          (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
        );
      }
    } finally {
      guard.uninstall();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. [R1-M2] resourceLimits · env · options 적대적 getter(첫 읽기 통과 후 두 번째 읽기에서 상한 초과 변조)를 정확히 1회 스냅샷으로 방어하고 512/64MB 불변 상한을 강제한다', async () => {
  const guard = installLivePaperOutboundGuard({
    infisicalOrigin: 'https://app.infisical.com',
    allowedLoopbackHttpPorts: [45323],
  });

  try {
    const computeWorkerUrl = resolveResearchWorkerScriptUrl('compute-worker');

    // (7-a) 첫 읽기에서는 유효값(256MB / 32MB / 'production'), 두 번째 이후 읽기에서는 99999MB / 비정상 값으로 돌변하는 적대적 getter
    let oldReads = 0;
    let youngReads = 0;
    let nodeEnvReads = 0;
    let optionsLimitsReads = 0;
    let optionsEnvReads = 0;

    const adversarialLimits: Record<string, number> = {};
    Object.defineProperty(adversarialLimits, 'maxOldGenerationSizeMb', {
      enumerable: true,
      get() {
        oldReads += 1;
        return oldReads === 1 ? 256 : 99_999;
      },
    });
    Object.defineProperty(adversarialLimits, 'maxYoungGenerationSizeMb', {
      enumerable: true,
      get() {
        youngReads += 1;
        return youngReads === 1 ? 32 : 99_999;
      },
    });

    const adversarialEnv: NodeJS.ProcessEnv = {};
    Object.defineProperty(adversarialEnv, 'NODE_ENV', {
      enumerable: true,
      get() {
        nodeEnvReads += 1;
        return nodeEnvReads === 1 ? 'production' : 'corrupted\nenv';
      },
    });

    const adversarialOptions: Record<string, unknown> = {
      execArgv: ['--no-warnings'],
      workerData: null,
    };
    Object.defineProperty(adversarialOptions, 'env', {
      enumerable: true,
      get() {
        optionsEnvReads += 1;
        return optionsEnvReads === 1 ? adversarialEnv : { LEAK: '1' };
      },
    });
    Object.defineProperty(adversarialOptions, 'resourceLimits', {
      enumerable: true,
      get() {
        optionsLimitsReads += 1;
        return optionsLimitsReads === 1 ? adversarialLimits : { maxOldGenerationSizeMb: 99_999 };
      },
    });

    const w = new Worker(computeWorkerUrl, adversarialOptions as WorkerOptions);
    try {
      assert.equal(optionsEnvReads, 1, 'options.env getter는 정확히 1회만 읽혀야 합니다.');
      assert.equal(optionsLimitsReads, 1, 'options.resourceLimits getter는 정확히 1회만 읽혀야 합니다.');
      assert.equal(oldReads, 1, 'maxOldGenerationSizeMb getter는 정확히 1회만 읽혀야 합니다.');
      assert.equal(youngReads, 1, 'maxYoungGenerationSizeMb getter는 정확히 1회만 읽혀야 합니다.');
      assert.equal(nodeEnvReads, 1, 'NODE_ENV getter는 정확히 1회만 읽혀야 합니다.');
      assert.equal(Object.isFrozen(w.resourceLimits), true);
      assert.deepEqual(w.resourceLimits, {
        maxOldGenerationSizeMb: 256,
        maxYoungGenerationSizeMb: 32,
      });
    } finally {
      await w.terminate();
    }

    // (7-a2) 구 코드의 1..5회 검증 통과 후 6번째 할당 읽기에서 99999MB로 변조하는 공격자 getter도 1회 스냅샷으로 방어
    let sixthFlipReads = 0;
    const sixthFlipLimits: Record<string, number> = {};
    Object.defineProperty(sixthFlipLimits, 'maxOldGenerationSizeMb', {
      enumerable: true,
      get() {
        sixthFlipReads += 1;
        return sixthFlipReads <= 5 ? 256 : 99_999;
      },
    });
    const wSixth = new Worker(computeWorkerUrl, {
      env: { NODE_ENV: 'production' },
      execArgv: ['--no-warnings'],
      resourceLimits: sixthFlipLimits,
      workerData: null,
    });
    try {
      assert.equal(sixthFlipReads, 1);
      assert.equal(wSixth.resourceLimits?.maxOldGenerationSizeMb, 256);
    } finally {
      await wSixth.terminate();
    }

    // (7-b) 512MB / 64MB 상한 초과 및 하한 미만 값은 단일 읽기 즉시 거부
    for (const badLimits of [
      { maxOldGenerationSizeMb: 513, maxYoungGenerationSizeMb: 64 },
      { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 65 },
      { maxOldGenerationSizeMb: 15, maxYoungGenerationSizeMb: 64 },
      { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 7 },
    ]) {
      assert.throws(
        () =>
          new Worker(computeWorkerUrl, {
            env: { NODE_ENV: 'production' },
            execArgv: ['--no-warnings'],
            resourceLimits: badLimits,
          }),
        (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
      );
    }
  } finally {
    guard.uninstall();
  }
});

test('8. [R1-M3] W01 SPAWN_FAILED -> W02 COMPLETED(복구) -> 동일 주차 W02 SPAWN_FAILED 재발 및 오류 종류 변경 시 이전 주차 dedupe에 가려지지 않고 즉시 재경보한다', () => {
  let history: AutopilotOutcomeHistoryEntry[] = [];
  let maxObs = 965;

  // 1) W01 SPAWN_FAILED -> 최초 발생 즉시 경보
  const r1 = evaluateAutopilotAlertDecision({
    weekKey: '2026-W01',
    generatedAt: '2026-01-03T00:00:00.000Z',
    status: 'FAILED',
    errorCode: 'SPAWN_FAILED',
    exitCode: 1,
    datasetId: 'observed-daily-local',
    observedTradingDays: 965,
    dryRun: false,
    priorHistory: history,
    priorMaxObservedTradingDays: maxObs,
  });
  history = r1.outcomeHistory;
  maxObs = r1.alertDecision.maxObservedTradingDaysSeen;
  assert.equal(r1.alertDecision.shouldEscalate, true);
  assert.equal(r1.alertDecision.dedupedRepeatAlert, false);

  // 2) W02 COMPLETED -> 정상 복구로 활성 장애 종료
  const r2 = evaluateAutopilotAlertDecision({
    weekKey: '2026-W02',
    generatedAt: '2026-01-10T00:00:00.000Z',
    status: 'COMPLETED',
    errorCode: null,
    exitCode: 0,
    datasetId: 'observed-daily-local',
    observedTradingDays: 970,
    dryRun: false,
    priorHistory: history,
    priorMaxObservedTradingDays: maxObs,
  });
  history = r2.outcomeHistory;
  maxObs = r2.alertDecision.maxObservedTradingDaysSeen;
  assert.equal(r2.alertDecision.shouldEscalate, false);

  // 3) 동일 주차 W02에서 복구 이후 새로 SPAWN_FAILED 발생 -> W01의 과거 경보로 은폐되지 않고 즉시 재경보!
  const r3 = evaluateAutopilotAlertDecision({
    weekKey: '2026-W02',
    generatedAt: '2026-01-10T06:00:00.000Z',
    status: 'FAILED',
    errorCode: 'SPAWN_FAILED',
    exitCode: 1,
    datasetId: 'observed-daily-local',
    observedTradingDays: 970,
    dryRun: false,
    priorHistory: history,
    priorMaxObservedTradingDays: maxObs,
  });
  history = r3.outcomeHistory;
  assert.equal(r3.alertDecision.consecutiveHardFailureWeeks, 1);
  assert.equal(r3.alertDecision.sameErrorStreakWeeks, 1);
  assert.equal(r3.alertDecision.dedupedRepeatAlert, false);
  assert.equal(r3.alertDecision.shouldEscalate, true);

  // 4) 복구 없이 동일 주차 W02에서 동일 SPAWN_FAILED 재반복 -> dedupe 억제
  const r4 = evaluateAutopilotAlertDecision({
    weekKey: '2026-W02',
    generatedAt: '2026-01-10T07:00:00.000Z',
    status: 'FAILED',
    errorCode: 'SPAWN_FAILED',
    exitCode: 1,
    datasetId: 'observed-daily-local',
    observedTradingDays: 970,
    dryRun: false,
    priorHistory: history,
    priorMaxObservedTradingDays: maxObs,
  });
  history = r4.outcomeHistory;
  assert.equal(r4.alertDecision.dedupedRepeatAlert, true);
  assert.equal(r4.alertDecision.shouldEscalate, false);

  // 5) 동일 주차 W02에서 다른 오류 코드(TIMEOUT)로 오류 종류 변경 -> 즉시 재경보!
  const r5 = evaluateAutopilotAlertDecision({
    weekKey: '2026-W02',
    generatedAt: '2026-01-10T08:00:00.000Z',
    status: 'FAILED',
    errorCode: 'TIMEOUT',
    exitCode: 1,
    datasetId: 'observed-daily-local',
    observedTradingDays: 970,
    dryRun: false,
    priorHistory: history,
    priorMaxObservedTradingDays: maxObs,
  });
  assert.equal(r5.alertDecision.dedupedRepeatAlert, false);
  assert.equal(r5.alertDecision.shouldEscalate, true);
});

test('9. [R1-M4] SKIPPED_LOCK_HELD는 락 소유자의 reportPath를 1바이트도 덮어쓰지 않으면서 별도 동시성 안전 집계로 3주 연속 시 정확히 1회 경보하고 동시 실행 소유자 상태를 보존한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-m4-lock-skip-'));
  let delayRunsMs = 0;

  const mount = createResearchMount(
    {
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => path.join(tmp, 'workspace.sqlite'),
    },
    {
      researchDbPath: path.join(tmp, 'research.sqlite'),
      nodeEnv: 'test',
    },
  );
  const server = createServer(async (req, res) => {
    if (delayRunsMs > 0 && req.url === '/api/research/overview') {
      await new Promise((r) => setTimeout(r, delayRunsMs));
    }
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    await mount.handle(req, res, u.pathname);
  });
  const port = await listenEphemeral(server);

  try {
    // 1) 선행 정상 소유자 실행(2025-W52)으로 reportPath 생성 및 원본 바이트 스냅샷 고정
    const ownerBase = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, {
        weekKey: '2025-W52',
        registerCandidates: false,
      }),
    );
    assert.equal(ownerBase.status, 'COMPLETED');
    const reportPath = path.join(tmp, '.local', 'research-autopilot-latest.json');
    const lockPath = path.join(tmp, '.local', 'research-autopilot.lock');
    const ownerReportSnapshotBefore = readFileSync(reportPath, 'utf8');

    // 2) 생존 PID가 락을 계속 점유한 상태에서 2026-W01, W02, W03(동시 2건), W04 연속 SKIPPED_LOCK_HELD
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'stuck-live-holder',
        startedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T01:00:00.000Z',
        weekKey: '2026-W01',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );

    const w01 = await runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W01', registerCandidates: false }));
    assert.equal(w01.status, 'SKIPPED_LOCK_HELD');
    assert.equal(w01.reportWritten, false);
    assert.equal(w01.alertDecision.consecutiveTransientSkipWeeks, 1);
    assert.equal(w01.alertDecision.shouldEscalate, false);

    const w02 = await runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W02', registerCandidates: false }));
    assert.equal(w02.status, 'SKIPPED_LOCK_HELD');
    assert.equal(w02.reportWritten, false);
    assert.equal(w02.alertDecision.consecutiveTransientSkipWeeks, 2);
    assert.equal(w02.alertDecision.shouldEscalate, false);

    // 3주차(W03)에 2개 프로세스가 동시에 SKIPPED_LOCK_HELD에 도달해도 직렬화되어 정확히 1건만 shouldEscalate=true
    const [w03a, w03b] = await Promise.all([
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false })),
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false })),
    ]);
    assert.equal(w03a.alertDecision.consecutiveTransientSkipWeeks, 3);
    assert.equal(w03b.alertDecision.consecutiveTransientSkipWeeks, 3);
    const escalatedCountW03 = [w03a, w03b].filter((r) => r.alertDecision.shouldEscalate).length;
    const dedupedCountW03 = [w03a, w03b].filter((r) => r.alertDecision.dedupedRepeatAlert).length;
    assert.equal(escalatedCountW03, 1, '3주차 동시 락 스킵에서 정확히 1건만 에스컬레이션해야 합니다.');
    assert.equal(dedupedCountW03, 1, '나머지 동시 락 스킵은 dedupe 억제되어야 합니다.');

    const w04 = await runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W04', registerCandidates: false }));
    assert.equal(w04.alertDecision.consecutiveTransientSkipWeeks, 4);
    assert.equal(w04.alertDecision.dedupedRepeatAlert, true);
    assert.equal(w04.alertDecision.shouldEscalate, false);

    // 소유자 reportPath는 단 1바이트도 변조·덮어쓰이지 않아야 함
    assert.equal(readFileSync(reportPath, 'utf8'), ownerReportSnapshotBefore);

    // 3) 락 해제 후 2026-W05에서 실제 소유자 실행 1건과 동시 경합자 3건이 함께 실행될 때 소유자 완료 상태 100% 보존
    rmSync(lockPath, { force: true });
    delayRunsMs = 120;
    const concurrentBatch = await Promise.all([
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W05', registerCandidates: false })),
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W05', registerCandidates: false })),
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W05', registerCandidates: false })),
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W05', registerCandidates: false })),
    ]);
    delayRunsMs = 0;

    const completedOwners = concurrentBatch.filter((r) => r.status === 'COMPLETED');
    const skippedLosers = concurrentBatch.filter((r) => r.status === 'SKIPPED_LOCK_HELD');
    assert.equal(completedOwners.length, 1);
    assert.equal(skippedLosers.length, 3);

    const diskAfterOwner = JSON.parse(readFileSync(reportPath, 'utf8')) as AutopilotReport;
    assert.equal(diskAfterOwner.weekKey, '2026-W05');
    assert.equal(diskAfterOwner.status, 'COMPLETED');
    assert.equal(diskAfterOwner.arenaId, completedOwners[0]!.arenaId);

    // 4) 동시 경합 완료(2026-W05 COMPLETED) 직후 차주(2026-W06)에 새 락 스킵이 발생하면 연속 카운트는 1주차부터 새로 시작해야 함
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'post-w05-holder',
        startedAt: new Date(Date.now() + 1_000).toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        weekKey: '2026-W06',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );
    const w06FreshAfterConcurrentOwner = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W06', registerCandidates: false }),
    );
    assert.equal(w06FreshAfterConcurrentOwner.status, 'SKIPPED_LOCK_HELD');
    assert.equal(w06FreshAfterConcurrentOwner.alertDecision.consecutiveTransientSkipWeeks, 1);
    assert.equal(w06FreshAfterConcurrentOwner.alertDecision.shouldEscalate, false);
  } finally {
    await closeServer(server);
    await mount.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('10. [R1-M5] 비인접 주차(W01/W03/W05)는 연속으로 합산하지 않으며, W01..W03 경보 후 공백 뒤 새로 시작된 W07..W09 연속 스킵과 53주 연도 경계(2026-W52->W53->2027-W01)를 정확히 판정한다', () => {
  let history: AutopilotOutcomeHistoryEntry[] = [];
  const stepWeek = (weekKey: string) => {
    const res = evaluateAutopilotAlertDecision({
      weekKey,
      generatedAt: '2026-06-01T00:00:00.000Z',
      status: 'SKIPPED_SERVER_UNAVAILABLE',
      errorCode: 'SERVER_UNAVAILABLE',
      exitCode: 75,
      datasetId: null,
      observedTradingDays: null,
      dryRun: false,
      priorHistory: history,
      priorMaxObservedTradingDays: 0,
    });
    history = res.outcomeHistory;
    return res.alertDecision;
  };

  // (10-a) 비인접 W01 -> W03 -> W05는 매번 새 1주차로 리셋되어 절대 3주 경보를 울리지 않음
  for (const nonAdj of ['2026-W01', '2026-W03', '2026-W05']) {
    const d = stepWeek(nonAdj);
    assert.equal(d.consecutiveTransientSkipWeeks, 1, `${nonAdj} 비인접 주차가 누적되면 안 됩니다.`);
    assert.equal(d.shouldEscalate, false);
  }

  // (10-b) 인접 연속 W01 -> W02 -> W03 경보 후 공백(W04..W06 미실행) 뒤 새 연속 구간 W07 -> W08 -> W09는 stale dedupe 없이 다시 경보!
  history = [];
  assert.equal(stepWeek('2026-W01').shouldEscalate, false);
  assert.equal(stepWeek('2026-W02').shouldEscalate, false);
  const firstStreakAlert = stepWeek('2026-W03');
  assert.equal(firstStreakAlert.consecutiveTransientSkipWeeks, 3);
  assert.equal(firstStreakAlert.shouldEscalate, true);

  const w07 = stepWeek('2026-W07');
  assert.equal(w07.consecutiveTransientSkipWeeks, 1);
  assert.equal(w07.shouldEscalate, false);
  const w08 = stepWeek('2026-W08');
  assert.equal(w08.consecutiveTransientSkipWeeks, 2);
  assert.equal(w08.shouldEscalate, false);
  const w09 = stepWeek('2026-W09');
  assert.equal(w09.consecutiveTransientSkipWeeks, 3);
  assert.equal(w09.dedupedRepeatAlert, false);
  assert.equal(w09.shouldEscalate, true);

  // (10-c) 53주 ISO 연도 경계(2026-W52 -> 2026-W53 -> 2027-W01) 인접 연속성 정확 판정
  history = [];
  assert.equal(stepWeek('2026-W52').consecutiveTransientSkipWeeks, 1);
  assert.equal(stepWeek('2026-W53').consecutiveTransientSkipWeeks, 2);
  const crossYear = stepWeek('2027-W01');
  assert.equal(crossYear.consecutiveTransientSkipWeeks, 3);
  assert.equal(crossYear.shouldEscalate, true);
});

test('11. [R2-B1] 허용 워커의 비화살표 EventEmitter 리스너(on/once/prependListener/prependOnceListener)에서 this가 절대 rawWorker로 누출되지 않고 항상 파사드에 바인딩되며 off/removeListener/listeners/rawListeners가 정확히 동작한다', async () => {
  const origWorkerProto = workerThreads.Worker.prototype;
  const guard = installLivePaperOutboundGuard({
    infisicalOrigin: 'https://app.infisical.com',
    allowedLoopbackHttpPorts: [45331],
  });

  try {
    const computeWorkerUrl = resolveResearchWorkerScriptUrl('compute-worker');
    const instance = new Worker(computeWorkerUrl, {
      env: { NODE_ENV: 'production' },
      execArgv: ['--no-warnings'],
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32 },
      workerData: {
        kind: 'arena_simulate',
        universe: { dates: [], assets: [] },
        initialCapital: 1_000_000,
        entries: [],
      },
    });

    try {
      const observedThisByEvent: Record<string, unknown[]> = {
        online: [],
        prependOnline: [],
        prependOnceMsg: [],
        message: [],
        exit: [],
      };
      let removedListenerCalled = false;

      const removableMsgFn = function (this: unknown) {
        removedListenerCalled = true;
      };
      const onlineFn = function (this: unknown) {
        observedThisByEvent.online!.push(this);
      };
      const prependOnlineFn = function (this: unknown) {
        observedThisByEvent.prependOnline!.push(this);
      };
      const prependOnceMsgFn = function (this: unknown) {
        observedThisByEvent.prependOnceMsg!.push(this);
      };
      const messageFn = function (this: unknown) {
        observedThisByEvent.message!.push(this);
      };

      assert.equal(instance.on('message', removableMsgFn), instance);
      assert.equal(instance.listenerCount('message'), 1);
      assert.equal(instance.off('message', removableMsgFn), instance);
      assert.equal(instance.listenerCount('message'), 0);

      assert.equal(instance.on('online', onlineFn), instance);
      assert.equal(instance.prependListener('online', prependOnlineFn), instance);
      assert.equal(instance.once('message', messageFn), instance);
      assert.equal(instance.prependOnceListener('message', prependOnceMsgFn), instance);

      const rawMsgListeners = instance.rawListeners('message');
      assert.equal(rawMsgListeners.length, 2);
      const userOnlineListeners = instance.listeners('online');
      assert.deepEqual(userOnlineListeners, [prependOnlineFn, onlineFn]);

      await new Promise<void>((resolve, reject) => {
        const exitFn = function (this: unknown) {
          observedThisByEvent.exit!.push(this);
          resolve();
        };
        assert.equal(instance.once('exit', exitFn), instance);
        instance.once('error', reject);
      });

      assert.equal(removedListenerCalled, false, 'off로 해제된 리스너는 호출되면 안 됩니다.');
      for (const [label, list] of Object.entries(observedThisByEvent)) {
        assert.equal(list.length, 1, `${label} 이벤트가 정확히 1회 발생해야 합니다.`);
        const receiver = list[0];
        assert.equal(receiver, instance, `${label} 리스너의 this는 반드시 facade 인스턴스여야 합니다.`);
        assert.notEqual(
          receiver && typeof receiver === 'object' ? Object.getPrototypeOf(receiver) : null,
          origWorkerProto,
          `${label} 리스너 this의 프로토타입이 원본 Worker.prototype이면 안 됩니다.`,
        );
      }

      assert.equal(instance.removeListener('online', onlineFn), instance);
      assert.equal(instance.removeAllListeners('online'), instance);
      assert.equal(instance.listenerCount('online'), 0);
    } finally {
      await instance.terminate();
    }
  } finally {
    guard.uninstall();
  }
});

test('12. [R2-M1] 메인 live_paper 송신 가드가 process.binding/_linkedBinding/dlopen · inspector/inspectorPromises · BroadcastChannel/EnvironmentData/postMessageToThread를 전면 차단하고 SQLite·루프백 HTTP 기동 호환 및 uninstall 원복을 보장한다', async () => {
  const procInternal = process as unknown as {
    binding: (name: string) => unknown;
    _linkedBinding: (name: string) => unknown;
  };
  const wtInternal = workerThreads as unknown as {
    postMessageToThread?: (threadId: number, value: unknown) => Promise<void>;
  };

  const origBinding = procInternal.binding;
  const origLinkedBinding = procInternal._linkedBinding;
  const origDlopen = process.dlopen;
  const origInspectorOpen = inspector.open;
  const origInspectorSession = inspector.Session;
  const origInspectorConnect = inspector.Session.prototype.connect;
  const origInspectorConnectMain = inspector.Session.prototype.connectToMainThread;
  const origInspectorPromisesSession = inspectorPromises.Session;
  const origBroadcastChannel = workerThreads.BroadcastChannel;
  const origSetEnvData = workerThreads.setEnvironmentData;
  const origGetEnvData = workerThreads.getEnvironmentData;
  const origPostMsgToThread = wtInternal.postMessageToThread;

  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-r2-m1-main-'));
  const probeServer = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const allowedPort = await listenEphemeral(probeServer);

  const guard = installLivePaperOutboundGuard({
    infisicalOrigin: 'https://app.infisical.com',
    allowedLoopbackHttpPorts: [allowedPort],
  });

  try {
    const expectChildForbiddenSync = (label: string, fn: () => unknown, cleanup?: (v: unknown) => void) => {
      let created: unknown;
      let caught: unknown;
      try {
        created = fn();
      } catch (err) {
        caught = err;
      } finally {
        try {
          cleanup?.(created);
        } catch {
          // 정리 예외 무시
        }
      }
      assert.equal(
        (caught as { code?: string } | undefined)?.code,
        'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
        `메인 가드 차단 누락(${label}): ${String(caught)}`,
      );
    };

    expectChildForbiddenSync('process.binding(process_wrap)', () => procInternal.binding('process_wrap'));
    expectChildForbiddenSync('process.binding(spawn_sync)', () => procInternal.binding('spawn_sync'));
    expectChildForbiddenSync('process._linkedBinding', () => procInternal._linkedBinding('process_wrap'));
    expectChildForbiddenSync('process.dlopen', () =>
      process.dlopen({ exports: {} } as NodeJS.Module, path.join(tmp, 'evil.node')),
    );
    expectChildForbiddenSync(
      'inspector.open',
      () => {
        inspector.open(0, '127.0.0.1', false);
        return true;
      },
      () => inspector.close(),
    );
    expectChildForbiddenSync(
      'inspector.Session.connectToMainThread',
      () => {
        const s = new inspector.Session();
        s.connectToMainThread();
        return s;
      },
      (s) => (s as inspector.Session | undefined)?.disconnect?.(),
    );
    expectChildForbiddenSync(
      'inspectorPromises.Session.connect',
      () => {
        const s = new inspectorPromises.Session();
        s.connect();
        return s;
      },
      (s) => (s as inspectorPromises.Session | undefined)?.disconnect?.(),
    );
    expectChildForbiddenSync(
      'workerThreads.BroadcastChannel',
      () => new workerThreads.BroadcastChannel('main-guard-bc'),
      (bc) => (bc as workerThreads.BroadcastChannel | undefined)?.close?.(),
    );
    expectChildForbiddenSync('workerThreads.setEnvironmentData', () =>
      workerThreads.setEnvironmentData('k', 'v'),
    );
    expectChildForbiddenSync('workerThreads.getEnvironmentData', () =>
      workerThreads.getEnvironmentData('k'),
    );

    if (typeof wtInternal.postMessageToThread === 'function') {
      await assert.rejects(
        () => wtInternal.postMessageToThread!(0, 'leak'),
        (err: unknown) => (err as { code?: string })?.code === 'LIVE_PAPER_CHILD_PROCESS_FORBIDDEN',
      );
    }

    // 가드 활성 상태에서도 내장 SQLite(node:sqlite) + 허용 루프백 HTTP + 허용 워커 정상 동작 검증
    const db = new DatabaseSync(path.join(tmp, 'guard-active.sqlite'));
    try {
      db.exec('CREATE TABLE t(v INTEGER); INSERT INTO t VALUES (42);');
      const row = db.prepare('SELECT v FROM t').get() as { v: number };
      assert.equal(row.v, 42);
    } finally {
      db.close();
    }
    const resp = await fetch(`http://127.0.0.1:${allowedPort}/health`);
    assert.equal(resp.status, 200);
  } finally {
    guard.uninstall();
    await closeServer(probeServer);
    rmSync(tmp, { recursive: true, force: true });
  }

  assert.equal(procInternal.binding, origBinding);
  assert.equal(procInternal._linkedBinding, origLinkedBinding);
  assert.equal(process.dlopen, origDlopen);
  assert.equal(inspector.open, origInspectorOpen);
  assert.equal(inspector.Session, origInspectorSession);
  assert.equal(inspector.Session.prototype.connect, origInspectorConnect);
  assert.equal(inspector.Session.prototype.connectToMainThread, origInspectorConnectMain);
  assert.equal(inspectorPromises.Session, origInspectorPromisesSession);
  assert.equal(workerThreads.BroadcastChannel, origBroadcastChannel);
  assert.equal(workerThreads.setEnvironmentData, origSetEnvData);
  assert.equal(workerThreads.getEnvironmentData, origGetEnvData);
  assert.equal(wtInternal.postMessageToThread, origPostMsgToThread);
});

test('13. [R2-M4a] 소유자가 --report-path auto.lock-skips.json을 사용하고 경합 패배자가 다른 --report-path owner.json을 사용할 때 소유자의 auto.lock-skips.json을 1바이트도 덮어쓰거나 오인 수집하지 않는다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-r2-m4a-collision-'));
  const mount = createResearchMount(
    {
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => path.join(tmp, 'workspace.sqlite'),
    },
    {
      researchDbPath: path.join(tmp, 'research.sqlite'),
      nodeEnv: 'test',
    },
  );
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    await mount.handle(req, res, u.pathname);
  });
  const port = await listenEphemeral(server);

  try {
    const sharedLockPath = path.join(tmp, '.local', 'auto.lock');
    const collidingOwnerReportPath = path.join(tmp, '.local', 'auto.lock-skips.json');
    const loserReportPath = path.join(tmp, '.local', 'owner.json');

    const ownerDone = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, {
        weekKey: '2026-W01',
        lockPath: sharedLockPath,
        reportPath: collidingOwnerReportPath,
        registerCandidates: false,
      }),
    );
    assert.equal(ownerDone.status, 'COMPLETED');
    const ownerSnapshotBefore = readFileSync(collidingOwnerReportPath, 'utf8');

    // 생존 PID 락 고정 후 다른 --report-path(owner.json)를 쓰는 패배자가 W02, W03, W04 실행
    writeFileSync(
      sharedLockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'owner-holding-auto-lock',
        startedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        weekKey: '2026-W02',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );

    for (const wk of ['2026-W02', '2026-W03', '2026-W04']) {
      const loserRep = await runResearchAutopilot(
        makeAutopilotOpts(tmp, port, {
          weekKey: wk,
          lockPath: sharedLockPath,
          reportPath: loserReportPath,
          registerCandidates: false,
        }),
      );
      assert.equal(loserRep.status, 'SKIPPED_LOCK_HELD');
      assert.equal(loserRep.reportWritten, false);
      assert.equal(
        readFileSync(collidingOwnerReportPath, 'utf8'),
        ownerSnapshotBefore,
        `${wk} 패배자가 소유자의 auto.lock-skips.json을 덮어쓰면 안 됩니다.`,
      );
      assert.equal(
        loserRep.alertDecision.shouldEscalate,
        false,
        `${wk} 미영속 충돌 상태에서 중복 경보를 발생시키면 안 됩니다.`,
      );
    }
  } finally {
    await closeServer(server);
    await mount.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('14. [R2-M4b] W01·W02 락 스킵 후 W03 소유자 실행 중 동시 W03 패배자가 먼저 3주 경보를 울리고 이어서 W03 소유자 fetch가 실패(SKIPPED_SERVER_UNAVAILABLE)할 때 총 Tier 1 경보는 정확히 1회만 발생한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-r2-m4b-race-'));
  const lockPath = path.join(tmp, '.local', 'research-autopilot.lock');
  mkdirSync(path.join(tmp, '.local'), { recursive: true });

  let triggerLoserAndDropOwner = false;
  let loserResultFromHook: AutopilotReport | null = null;
  let port = 0;

  const raceServer = createServer(async (req, res) => {
    if (triggerLoserAndDropOwner && req.url === '/api/research/overview') {
      triggerLoserAndDropOwner = false;
      loserResultFromHook = await runResearchAutopilot(
        makeAutopilotOpts(tmp, port, {
          weekKey: '2026-W03',
          registerCandidates: false,
        }),
      );
      req.socket.destroy();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  port = await listenEphemeral(raceServer);

  try {
    // 1) W01, W02 연속 SKIPPED_LOCK_HELD 기록
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'seed-w01-w02-lock',
        startedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T01:00:00.000Z',
        weekKey: '2026-W01',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );
    const w01 = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W01', registerCandidates: false }),
    );
    const w02 = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W02', registerCandidates: false }),
    );
    assert.equal(w01.alertDecision.consecutiveTransientSkipWeeks, 1);
    assert.equal(w02.alertDecision.consecutiveTransientSkipWeeks, 2);

    // 2) 락 해제 후 W03 소유자가 기동해 overview 요청 도중 동시 W03 패배자가 경보(#1)를 울리고 소유자 소켓이 끊겨 SKIPPED_SERVER_UNAVAILABLE로 종료
    rmSync(lockPath, { force: true });
    triggerLoserAndDropOwner = true;
    const ownerW03 = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );

    const capturedLoser = loserResultFromHook as AutopilotReport | null;
    assert.ok(capturedLoser, '동시 W03 패배자가 실행되어야 합니다.');
    assert.equal(capturedLoser.status, 'SKIPPED_LOCK_HELD');
    assert.equal(capturedLoser.alertDecision.shouldEscalate, true);

    assert.equal(ownerW03.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(ownerW03.alertDecision.consecutiveTransientSkipWeeks, 3);
    assert.equal(
      ownerW03.alertDecision.dedupedRepeatAlert,
      true,
      'W03 동시 패배자가 이미 경보했으므로 W03 소유자는 최신 사이드카를 재조회해 dedupe해야 합니다.',
    );
    assert.equal(ownerW03.alertDecision.shouldEscalate, false);
  } finally {
    await closeServer(raceServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('15. [R2-M4c] 파일시스템 뮤텍스 경합 타임아웃 및 W03 FAILED 선행 정착 + 과거 startedAt 생존 PID 조건에서 미영속 중복 경보(shouldEscalate=true)가 절대 발생하지 않는다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-r2-m4c-mutex-'));
  const lockPath = path.join(tmp, '.local', 'research-autopilot.lock');
  const sidecarPath = path.join(tmp, '.local', 'research-autopilot.lock-skips.json');
  const fsMutexPath = `${sidecarPath}.mutex`;
  mkdirSync(path.join(tmp, '.local'), { recursive: true });

  let failRunsWithSpawnFailed = true;
  const server = createServer((req, res) => {
    const url = req.url ?? '/';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    const datasets = [
      {
        id: 'synthetic-regime-benchmark',
        label: 'Synth',
        datasetKind: 'synthetic_regime_benchmark',
        available: true,
        promotable: false,
        tradingDays: 500,
        assetCount: 6,
        datasetSha: 'deadbeef01',
        sufficiencyStatus: 'SYNTHETIC_BENCHMARK',
      },
    ];
    if (req.method === 'GET' && url === '/api/research/overview') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          counts: { genomes: 1, seeds: 1, runs: 0, activeRuns: 0, completedRuns: 0, trialsCumulative: 10, arenaSessions: 0, candidates: 0 },
          nCumulative: 10,
          riskHalted: false,
          datasets,
          recentRuns: [],
          topGenomes: [],
        }),
      );
      return;
    }
    if (req.method === 'GET' && url === '/api/research/datasets') {
      res.writeHead(200);
      res.end(JSON.stringify({ datasets }));
      return;
    }
    if (req.method === 'POST' && url === '/api/research/runs' && failRunsWithSpawnFailed) {
      res.writeHead(500);
      res.end(JSON.stringify({ code: 'SPAWN_FAILED', error: 'simulated spawn failed' }));
      return;
    }
    res.writeHead(404).end(JSON.stringify({ error: 'NOT_FOUND' }));
  });
  const port = await listenEphemeral(server);

  try {
    // 1) W01, W02 락 스킵 적재
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'm4c-holder',
        startedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T01:00:00.000Z',
        weekKey: '2026-W01',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );
    await runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W01', registerCandidates: false }));
    await runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W02', registerCandidates: false }));

    // (15-a) 파일시스템 뮤텍스(.mutex) 생존 PID 점유 중 동시 2건 W03 락 스킵 타임아웃 -> 미영속 중복 경보 0건
    writeFileSync(
      fsMutexPath,
      JSON.stringify({
        pid: process.pid,
        token: 'forced-mutex-holder',
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const [timeoutA, timeoutB] = await Promise.all([
      runResearchAutopilot(
        makeAutopilotOpts(tmp, port, {
          weekKey: '2026-W03',
          registerCandidates: false,
          lockSkipMutexTimeoutMs: 120,
        }),
      ),
      runResearchAutopilot(
        makeAutopilotOpts(tmp, port, {
          weekKey: '2026-W03',
          registerCandidates: false,
          lockSkipMutexTimeoutMs: 120,
        }),
      ),
    ]);
    assert.equal(timeoutA.alertDecision.shouldEscalate, false, '뮤텍스 미획득 상태에서 미영속 경보 금지');
    assert.equal(timeoutB.alertDecision.shouldEscalate, false, '뮤텍스 미획득 상태에서 미영속 경보 금지');
    assert.equal(timeoutA.alertDecision.reason, 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE');
    assert.equal(timeoutB.alertDecision.reason, 'LOCK_SKIP_PERSISTENCE_UNAVAILABLE');

    // 죽은 PID 스테일 .mutex 파일이 남아 있어도 자동 회수된 뒤 동시 2건 W03 중 정확히 1건만 경보하고 영속 기록됨
    writeFileSync(
      fsMutexPath,
      JSON.stringify({
        pid: 99_999_999,
        token: 'dead-stale-mutex-holder',
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const [afterReleaseA, afterReleaseB] = await Promise.all([
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false })),
      runResearchAutopilot(makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false })),
    ]);
    assert.equal([afterReleaseA, afterReleaseB].filter((r) => r.alertDecision.shouldEscalate).length, 1);
    assert.equal([afterReleaseA, afterReleaseB].filter((r) => r.alertDecision.dedupedRepeatAlert).length, 1);
    assert.equal(existsSync(fsMutexPath), false, '실행 종료 후 .mutex 파일은 정상 해제되어야 합니다.');

    // (15-b) Counterexample 2: W03 소유자가 FAILED(SPAWN_FAILED)로 정착된 뒤 더 이른 startedAt 생존 PID 락이 걸려 있을 때 반복 W03 호출 미영속 중복 경보 0건
    rmSync(lockPath, { force: true });
    // 새 격리 서브 경로로 W01, W02 적재 후 W03 FAILED 정착 재현
    const subTmp = path.join(tmp, 'sub-c2');
    const subLock = path.join(subTmp, '.local', 'research-autopilot.lock');
    mkdirSync(path.join(subTmp, '.local'), { recursive: true });
    writeFileSync(
      subLock,
      JSON.stringify({
        pid: process.pid,
        token: 'sub-holder',
        startedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T01:00:00.000Z',
        weekKey: '2026-W01',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );
    await runResearchAutopilot(makeAutopilotOpts(subTmp, port, { weekKey: '2026-W01', registerCandidates: false }));
    await runResearchAutopilot(makeAutopilotOpts(subTmp, port, { weekKey: '2026-W02', registerCandidates: false }));
    rmSync(subLock, { force: true });

    const ownerFailedW03 = await runResearchAutopilot(
      makeAutopilotOpts(subTmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );
    assert.equal(ownerFailedW03.status, 'FAILED');
    assert.equal(ownerFailedW03.alertDecision.shouldEscalate, true);

    const earlierStartedAt = new Date(Date.parse(ownerFailedW03.generatedAt) - 10_000).toISOString();
    writeFileSync(
      subLock,
      JSON.stringify({
        pid: process.pid,
        token: 'earlier-started-holder',
        startedAt: earlierStartedAt,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        weekKey: '2026-W03',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );

    const repeat1 = await runResearchAutopilot(
      makeAutopilotOpts(subTmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );
    const repeat2 = await runResearchAutopilot(
      makeAutopilotOpts(subTmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );
    assert.equal(repeat1.alertDecision.shouldEscalate, false, '미영속 반복 W03 호출 #1 경보 금지');
    assert.equal(repeat2.alertDecision.shouldEscalate, false, '미영속 반복 W03 호출 #2 경보 금지');
    assert.equal(repeat1.alertDecision.reason, 'LOCK_SKIP_STATE_UNCOMMITTED');
    assert.equal(repeat2.alertDecision.reason, 'LOCK_SKIP_STATE_UNCOMMITTED');
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('16. [R2-M4d] 사이드카 외부 스키마·비-락스킵 상태 항목을 전수 거부하고, 손상된 JSON 사이드카 발견 시 파일을 덮어쓰지 않고 보존하며 LOCK_SKIP_STATE_CORRUPT 무결성 경보를 발생시킨다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'gon-r2-m4d-sidecar-'));
  const lockPath = path.join(tmp, '.local', 'research-autopilot.lock');
  const sidecarPath = path.join(tmp, '.local', 'research-autopilot.lock-skips.json');
  mkdirSync(path.join(tmp, '.local'), { recursive: true });

  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listenEphemeral(server);

  try {
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        token: 'm4d-live-holder',
        startedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        weekKey: '2026-W03',
        timeoutMs: 3_600_000,
      }),
      'utf8',
    );

    // (16-a1) 외부 스키마(schemaVersion: 'other/1') + SKIPPED_SERVER_UNAVAILABLE 항목 거부 및 원본 보존
    const foreignPayload = JSON.stringify(
      {
        schemaVersion: 'other/1',
        outcomeHistory: [
          {
            weekKey: '2026-W01',
            generatedAt: '2026-01-03T00:00:00.000Z',
            status: 'SKIPPED_SERVER_UNAVAILABLE',
            tier: 'tier1_transient_skip',
            errorCode: 'SERVER_UNAVAILABLE',
            exitCode: 75,
            datasetId: null,
            observedTradingDays: null,
            escalated: false,
            escalationSignature: null,
          },
          {
            weekKey: '2026-W02',
            generatedAt: '2026-01-10T00:00:00.000Z',
            status: 'SKIPPED_SERVER_UNAVAILABLE',
            tier: 'tier1_transient_skip',
            errorCode: 'SERVER_UNAVAILABLE',
            exitCode: 75,
            datasetId: null,
            observedTradingDays: null,
            escalated: false,
            escalationSignature: null,
          },
        ],
      },
      null,
      2,
    );
    writeFileSync(sidecarPath, foreignPayload, 'utf8');

    const w03Foreign = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );
    assert.equal(w03Foreign.alertDecision.consecutiveTransientSkipWeeks, 1);
    assert.equal(w03Foreign.alertDecision.shouldEscalate, false);
    assert.equal(readFileSync(sidecarPath, 'utf8'), foreignPayload);

    // (16-a2) 동일 스키마라도 status !== 'SKIPPED_LOCK_HELD' 항목은 거부
    writeFileSync(
      sidecarPath,
      JSON.stringify({
        schemaVersion: 'research-autopilot-lock-skips/1',
        updatedAt: '2026-01-10T00:00:00.000Z',
        outcomeHistory: [
          {
            weekKey: '2026-W01',
            generatedAt: '2026-01-03T00:00:00.000Z',
            status: 'SKIPPED_SERVER_UNAVAILABLE',
            tier: 'tier1_transient_skip',
            errorCode: 'SERVER_UNAVAILABLE',
            exitCode: 75,
            datasetId: null,
            observedTradingDays: null,
            escalated: false,
            escalationSignature: null,
          },
          {
            weekKey: '2026-W02',
            generatedAt: '2026-01-10T00:00:00.000Z',
            status: 'SKIPPED_ACTIVE_RUN_EXISTS',
            tier: 'tier1_transient_skip',
            errorCode: null,
            exitCode: 0,
            datasetId: null,
            observedTradingDays: null,
            escalated: false,
            escalationSignature: null,
          },
        ],
      }),
      'utf8',
    );
    const w03NonLockStatus = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );
    assert.equal(w03NonLockStatus.alertDecision.consecutiveTransientSkipWeeks, 1);
    assert.equal(w03NonLockStatus.alertDecision.shouldEscalate, false);

    // (16-b) 손상된 JSON 사이드카("{corrupt-json-after-w01-w02"): 절대 덮어쓰지 않고 보존 + LOCK_SKIP_STATE_CORRUPT 무결성 경보
    const corruptRaw = '{corrupt-json-after-w01-w02';
    writeFileSync(sidecarPath, corruptRaw, 'utf8');
    const w03Corrupt = await runResearchAutopilot(
      makeAutopilotOpts(tmp, port, { weekKey: '2026-W03', registerCandidates: false }),
    );
    assert.equal(
      readFileSync(sidecarPath, 'utf8'),
      corruptRaw,
      '손상된 사이드카 파일을 [W03]으로 덮어써 이력을 인멸하면 안 됩니다.',
    );
    assert.equal(w03Corrupt.errorCode, 'LOCK_SKIP_STATE_CORRUPT');
    assert.equal(w03Corrupt.alertDecision.tier, 'tier2_hard_failure');
    assert.equal(w03Corrupt.alertDecision.shouldEscalate, true);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('17. [R2-M5] 역순·비순차 --week-key 실행(W01, W02, W04, W03) 시 미래 주차(W04)를 무시하고 curWeekIdx-1부터 역방향 탐색해 [1, 2, 1, 3] 연속 카운트와 W03 경보 및 W04 재실행 dedupe를 정확히 판정한다', () => {
  let history: AutopilotOutcomeHistoryEntry[] = [];
  const stepWeek = (weekKey: string) => {
    const res = evaluateAutopilotAlertDecision({
      weekKey,
      generatedAt: '2026-06-01T00:00:00.000Z',
      status: 'SKIPPED_SERVER_UNAVAILABLE',
      errorCode: 'SERVER_UNAVAILABLE',
      exitCode: 75,
      datasetId: null,
      observedTradingDays: null,
      dryRun: false,
      priorHistory: history,
      priorMaxObservedTradingDays: 0,
    });
    history = res.outcomeHistory;
    return res.alertDecision;
  };

  const d01 = stepWeek('2026-W01');
  const d02 = stepWeek('2026-W02');
  const d04 = stepWeek('2026-W04');
  const d03 = stepWeek('2026-W03');

  assert.deepEqual(
    [
      d01.consecutiveTransientSkipWeeks,
      d02.consecutiveTransientSkipWeeks,
      d04.consecutiveTransientSkipWeeks,
      d03.consecutiveTransientSkipWeeks,
    ],
    [1, 2, 1, 3],
  );
  assert.deepEqual(
    [d01.shouldEscalate, d02.shouldEscalate, d04.shouldEscalate, d03.shouldEscalate],
    [false, false, false, true],
  );

  // W03 경보 이후 W04를 다시 평가하면 W01..W04 연속 4주차로서 이미 경보된 스트릭으로 dedupe 억제되어야 함
  const d04Rerun = stepWeek('2026-W04');
  assert.equal(d04Rerun.consecutiveTransientSkipWeeks, 4);
  assert.equal(d04Rerun.dedupedRepeatAlert, true);
  assert.equal(d04Rerun.shouldEscalate, false);
});
