/**
 * Phase 1B-2B (`PR-2B`) 전용 검증 스위트:
 * 1. `GET /api/research/ablation/:genomeId` 순수 읽기 전용(`404 idle`, `saveGenomeAblation` 0회, 워커 0회)
 * 2. `POST /api/research/ablation/:genomeId` CSRF/Origin/`X-Workbench` 가드(`403`) 및 `genomeId` single-flight(동시 10건 -> 동일 `jobId` · 워커 1개)
 * 3. 워커 예외·타임아웃·비정상 종료 시 `status: 'failed'` 전이 및 DB 부분 쓰기 0건 + compare-and-set 보호
 * 4. 격리 워커(`compute-worker.ts`) `node:sqlite` 무로딩·`resourceLimits`·`maxConcurrentWorkers: 2` 큐잉·고정 시드 결과 동일성(parity)·이벤트 루프 비차단
 * 5. `GET /api/research/corporate-actions` 단일 스캔(`listCorporateActionEvents` 1회 호출) 및 기존 2중 스캔 응답 구조·바이트 동일성
 * 6. 프론트엔드 `fetchGenomeAblation` / `triggerGenomeAblation` 판별 유니언(`202` 오인 차단)
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createRawHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { WorkerOptions } from 'node:worker_threads';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { ResearchComputePool } from '../server/research/compute-pool.ts';
import {
  executeComputeTask,
  type ComputeTaskKind,
} from '../server/research/compute-worker.ts';
import { loadSyntheticBenchmarkDataset } from '../server/research/datasets.ts';
import { evaluateAndCreateCandidate } from '../server/research/promotion.ts';
import { DEFAULT_BASELINE_GENOME_ID } from '../server/research/research-store.ts';
import {
  createResearchMount,
  type ResearchMountOptions,
} from '../server/research/routes.ts';
import { Store } from '../server/store.ts';
import { runPairedAblation } from '../shared/quant/bootstrap.ts';
import {
  CORPORATE_ACTION_RULE_VERSION,
  resolveActiveCorporateActionEvents,
} from '../shared/quant/corporate-actions.ts';
import { DEFAULT_FRICTION_CONFIG } from '../shared/quant/friction.ts';
import { DEFAULT_MANUAL_PRESET_RISK } from '../shared/quant/guardrail-induction.ts';
import { genomeWarmup } from '../shared/quant/signals.ts';
import { simulateStrategy } from '../shared/quant/simulator.ts';
import { sliceUniverseByIndex } from '../shared/quant/splits.ts';
import {
  fetchGenomeAblation,
  triggerGenomeAblation,
} from '../src/components/research/research-api.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const POST_HEADERS = {
  'Content-Type': 'application/json',
  'X-Workbench': 'local',
};

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function startTestHttpServer(
  store: Store,
  researchOptions: ResearchMountOptions,
) {
  const kis = new KisClient(
    { key: 'test-key', secret: 'test-secret', account: '00000000', product: '01' },
    async () => {
      throw new Error('연구 API 테스트 중 KIS 호출은 금지됩니다.');
    },
    0,
  );
  const server = makeServer(
    store,
    kis,
    [0],
    undefined,
    undefined,
    undefined,
    undefined,
    researchOptions,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('테스트 HTTP 서버 포트 바인딩 실패');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    port: address.port,
    get: (path: string, headers?: Record<string, string>) =>
      fetch(`${baseUrl}${path}`, { headers }),
    post: (path: string, body: unknown, headers: Record<string, string> = POST_HEADERS) =>
      fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
    async close() {
      if (!server.listening) return;
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

async function startDirectResearchMountServer(researchOptions: ResearchMountOptions) {
  const mount = createResearchMount(
    {
      getRiskHalted: researchOptions.getRiskHalted ?? (() => false),
      getWorkspaceDbPath:
        researchOptions.getWorkspaceDbPath ??
        (() => researchOptions.workspaceDbPath ?? ':memory:'),
    },
    { ...researchOptions, eagerInit: true },
  );
  const server = createRawHttpServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    void mount.handle(req, res, pathname);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('직접 마운트 서버 바인딩 실패');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    mount,
    service: mount.getService(),
    async close() {
      await mount.close();
      if (server.listening) {
        server.closeAllConnections();
        server.close();
        await once(server, 'close');
      }
    },
  };
}

async function waitForAblationReady(
  getFn: (path: string) => Promise<Response>,
  genomeId: string,
  timeoutMs = 20_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await getFn(`/api/research/ablation/${genomeId}`);
    if (res.status === 200) {
      return (await res.json()) as Record<string, any>;
    }
    const body = (await res.json()) as Record<string, any>;
    if (body.status === 'failed') {
      throw new Error(`예상치 못한 Ablation 실패: ${JSON.stringify(body)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Ablation 완료 대기 시간 초과: ${genomeId}`);
}

test('1. GET /api/research/ablation/:id 순수 읽기 전용(404 idle · saveGenomeAblation 0회 · 워커 0회) 및 POST CSRF/Origin/X-Workbench 403 가드', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-get-csrf-');
  const wsPath = join(dir, 'workspace.sqlite');
  const resPath = join(dir, 'research.sqlite');
  const spawned: Array<{ taskId: string; kind: ComputeTaskKind; options: WorkerOptions }> = [];

  const direct = await startDirectResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: resPath,
    onComputeWorkerSpawned: (info) => spawned.push(info),
  });

  try {
    let saveCalls = 0;
    const origSave = direct.service.store.saveGenomeAblation.bind(direct.service.store);
    direct.service.store.saveGenomeAblation = ((genomeId, ablation) => {
      saveCalls += 1;
      origSave(genomeId, ablation);
    }) as typeof direct.service.store.saveGenomeAblation;

    // 1) 미산출 상태에서 GET 3회 연속 호출 -> 모두 404 idle, DB 쓰기 0회, 워커 기동 0회
    for (let i = 0; i < 3; i++) {
      const getRes = await fetch(`${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`);
      assert.equal(getRes.status, 404);
      const body = (await getRes.json()) as Record<string, any>;
      assert.equal(body.error, 'ABLATION_NOT_COMPUTED');
      assert.equal(body.status, 'idle');
      assert.equal(body.genomeId, DEFAULT_BASELINE_GENOME_ID);
      assert.equal(typeof body.message, 'string');
    }
    assert.equal(saveCalls, 0, 'GET /ablation/:id는 어떤 경우에도 saveGenomeAblation을 호출해서는 안 됩니다.');
    assert.equal(spawned.length, 0, 'GET /ablation/:id는 어떤 경우에도 워커를 기동해서는 안 됩니다.');
    assert.equal(direct.service.store.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID).ablation, null);

    // 2) POST 가드 검증: X-Workbench 누락 / 악성 Origin / Sec-Fetch-Site: cross-site -> 403
    const noWorkbenchRes = await fetch(
      `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    assert.equal(noWorkbenchRes.status, 403);

    const badOriginRes = await fetch(
      `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Workbench': 'local',
          Origin: 'https://evil.example.com',
        },
        body: '{}',
      },
    );
    assert.equal(badOriginRes.status, 403);

    const crossSiteRes = await fetch(
      `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Workbench': 'local',
          'Sec-Fetch-Site': 'cross-site',
        },
        body: '{}',
      },
    );
    assert.equal(crossSiteRes.status, 403);
    assert.equal(spawned.length, 0, '403 차단된 POST 요청은 워커를 기동해서는 안 됩니다.');
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // 전체 HTTP 서버(makeServer) 경유 Origin 불일치도 403 차단 확인
  const dir2 = makeTmpDir('gon-stock03-pr2b-http-csrf-');
  const opStore = new Store(join(dir2, 'workspace.sqlite'));
  const srv = await startTestHttpServer(opStore, {
    researchDbPath: join(dir2, 'research.sqlite'),
  });
  try {
    const evilOriginHttp = await srv.post(
      `/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      {},
      {
        'Content-Type': 'application/json',
        'X-Workbench': 'local',
        Origin: 'http://evil.local:9999',
      },
    );
    assert.equal(evilOriginHttp.status, 403);

    const missingHdrHttp = await srv.post(
      `/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      {},
      { 'Content-Type': 'application/json' },
    );
    assert.equal(missingHdrHttp.status, 403);
  } finally {
    await srv.close();
    opStore.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

test('2. 동시 POST 10건 single-flight 동일 jobId · 워커 생성 정확히 1개 · 완료 후 POST 즉시 200 반환', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-singleflight-');
  const spawned: Array<{ taskId: string; kind: ComputeTaskKind; options: WorkerOptions }> = [];
  const direct = await startDirectResearchMountServer({
    workspaceDbPath: join(dir, 'workspace.sqlite'),
    researchDbPath: join(dir, 'research.sqlite'),
    onComputeWorkerSpawned: (info) => spawned.push(info),
  });

  try {
    let saveCalls = 0;
    const origSave = direct.service.store.saveGenomeAblation.bind(direct.service.store);
    direct.service.store.saveGenomeAblation = ((genomeId, ablation) => {
      saveCalls += 1;
      origSave(genomeId, ablation);
    }) as typeof direct.service.store.saveGenomeAblation;

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`, {
          method: 'POST',
          headers: POST_HEADERS,
          body: '{}',
        }),
      ),
    );

    const bodies = await Promise.all(
      responses.map(async (r) => ({
        status: r.status,
        body: (await r.json()) as Record<string, any>,
      })),
    );

    for (const item of bodies) {
      assert.equal(item.status, 202, `동시 POST는 모두 202여야 합니다(실제=${item.status}).`);
      assert.equal(item.body.status, 'running');
      assert.equal(item.body.genomeId, DEFAULT_BASELINE_GENOME_ID);
      assert.equal(typeof item.body.jobId, 'string');
    }

    const uniqueJobIds = new Set(bodies.map((b) => b.body.jobId));
    assert.equal(uniqueJobIds.size, 1, '동시 POST 10건은 single-flight로 정확히 동일한 jobId를 공유해야 합니다.');
    assert.equal(spawned.length, 1, '동시 POST 10건에도 계산 워커는 정확히 1개만 생성되어야 합니다.');
    assert.equal(spawned[0]!.kind, 'ablation');
    assert.deepEqual(spawned[0]!.options.resourceLimits, {
      maxOldGenerationSizeMb: 512,
      maxYoungGenerationSizeMb: 64,
    });
    assert.deepEqual(spawned[0]!.options.env, { NODE_ENV: 'production' });

    const readyBody = await waitForAblationReady(
      (p) => fetch(`${direct.baseUrl}${p}`),
      DEFAULT_BASELINE_GENOME_ID,
    );
    assert.equal(readyBody.genomeId, DEFAULT_BASELINE_GENOME_ID);
    assert.ok(readyBody.ablation.arms.U && readyBody.ablation.arms.H && readyBody.ablation.arms.E);
    assert.equal(saveCalls, 1, '메인 스레드 compare-and-set 저장은 정확히 1회만 수행되어야 합니다.');

    // 이미 산출 완료된 게놈에 POST 재요청 -> 추가 워커 없이 즉시 200 + ablation 반환
    const postAgain = await fetch(
      `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      {
        method: 'POST',
        headers: POST_HEADERS,
        body: '{}',
      },
    );
    assert.equal(postAgain.status, 200);
    const postAgainBody = (await postAgain.json()) as Record<string, any>;
    assert.deepEqual(postAgainBody.ablation, readyBody.ablation);
    assert.equal(spawned.length, 1, '이미 산출된 게놈 POST는 워커를 재기동해서는 안 됩니다.');
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. 워커 예외 · 타임아웃 · 비정상 종료(exitCode=137) 시 status=failed 전이 및 DB 부분 쓰기 0건 + CAS 덮어쓰기 방지', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-failures-');
  const crashWorkerPath = join(dir, 'crash-worker.mjs');
  const hangWorkerPath = join(dir, 'hang-worker.mjs');
  const oomExitWorkerPath = join(dir, 'oom-exit-worker.mjs');
  const delayedSuccessWorkerPath = join(dir, 'delayed-ok-worker.mjs');

  writeFileSync(
    crashWorkerPath,
    "throw new Error('SIMULATED_WORKER_CRASH');\n",
    'utf8',
  );
  writeFileSync(
    hangWorkerPath,
    'setInterval(() => {}, 1000);\n',
    'utf8',
  );
  writeFileSync(
    oomExitWorkerPath,
    'process.exit(137);\n',
    'utf8',
  );
  writeFileSync(
    delayedSuccessWorkerPath,
    `import { parentPort } from 'node:worker_threads';
     setTimeout(() => {
       parentPort.postMessage({ ok: true, result: { kind: 'ablation', ablation: { seed: 'from-worker' } } });
     }, 120);
    `,
    'utf8',
  );

  const scenarios = [
    {
      name: '워커 예외(crash)',
      scriptUrl: pathToFileURL(crashWorkerPath),
      expectedErrorCode: 'COMPUTE_WORKER_ERROR',
      timeoutMs: 5_000,
    },
    {
      name: '워커 타임아웃',
      scriptUrl: pathToFileURL(hangWorkerPath),
      expectedErrorCode: 'COMPUTE_WORKER_TIMEOUT',
      timeoutMs: 120,
    },
    {
      name: '워커 비정상 종료(OOM/SIGKILL 시뮬레이션)',
      scriptUrl: pathToFileURL(oomExitWorkerPath),
      expectedErrorCode: 'COMPUTE_WORKER_ABNORMAL_EXIT',
      timeoutMs: 5_000,
    },
  ];

  try {
    for (let idx = 0; idx < scenarios.length; idx++) {
      const sc = scenarios[idx]!;
      const subDir = join(dir, `case-${idx}`);
      const direct = await startDirectResearchMountServer({
        workspaceDbPath: join(subDir, 'workspace.sqlite'),
        researchDbPath: join(subDir, 'research.sqlite'),
        computeTimeoutMs: sc.timeoutMs,
        resolveComputeWorkerUrl: () => sc.scriptUrl,
      });

      try {
        let saveCalls = 0;
        const origSave = direct.service.store.saveGenomeAblation.bind(direct.service.store);
        direct.service.store.saveGenomeAblation = ((genomeId, ablation) => {
          saveCalls += 1;
          origSave(genomeId, ablation);
        }) as typeof direct.service.store.saveGenomeAblation;

        const postRes = await fetch(
          `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
          { method: 'POST', headers: POST_HEADERS, body: '{}' },
        );
        assert.equal(postRes.status, 202, `${sc.name}: POST는 202여야 합니다.`);
        const postBody = (await postRes.json()) as Record<string, any>;

        let failedBody: Record<string, any> | null = null;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const pollRes = await fetch(
            `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
          );
          assert.equal(pollRes.status, 404);
          const body = (await pollRes.json()) as Record<string, any>;
          if (body.status === 'failed') {
            failedBody = body;
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }

        assert.ok(failedBody !== null, `${sc.name}: status가 failed로 전이되어야 합니다.`);
        assert.equal(failedBody.error, 'ABLATION_NOT_COMPUTED');
        assert.equal(failedBody.jobId, postBody.jobId);
        assert.equal(failedBody.errorCode, sc.expectedErrorCode);
        assert.equal(saveCalls, 0, `${sc.name}: 실패 경로에서 DB 부분 쓰기가 0건이어야 합니다.`);
        assert.equal(
          direct.service.store.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID).ablation,
          null,
          `${sc.name}: DB의 ablation_json은 반드시 NULL을 유지해야 합니다.`,
        );
      } finally {
        await direct.close();
      }
    }

    // failed 이후 재시도 POST -> 정상 워커로 전환 시 202 -> 200 회복 검증
    let useFailWorker = true;
    const retryDir = join(dir, 'case-retry-after-fail');
    const retryDirect = await startDirectResearchMountServer({
      workspaceDbPath: join(retryDir, 'workspace.sqlite'),
      researchDbPath: join(retryDir, 'research.sqlite'),
      resolveComputeWorkerUrl: () =>
        useFailWorker
          ? pathToFileURL(crashWorkerPath)
          : pathToFileURL(resolve(REPO_ROOT, 'server/research/compute-worker.ts')),
    });
    try {
      const firstPost = await fetch(
        `${retryDirect.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
        { method: 'POST', headers: POST_HEADERS, body: '{}' },
      );
      assert.equal(firstPost.status, 202);
      const firstDeadline = Date.now() + 5_000;
      let sawFailed = false;
      while (Date.now() < firstDeadline) {
        const pollRes = await fetch(
          `${retryDirect.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
        );
        const body = (await pollRes.json()) as Record<string, any>;
        if (body.status === 'failed') {
          sawFailed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sawFailed, true, '1차 실패 후 status=failed가 관측되어야 합니다.');

      // 정상 워커로 전환 후 재시도 POST -> 202 -> 200 회복
      useFailWorker = false;
      const retryPost = await fetch(
        `${retryDirect.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
        { method: 'POST', headers: POST_HEADERS, body: '{}' },
      );
      assert.equal(retryPost.status, 202);
      const recovered = await waitForAblationReady(
        (p) => fetch(`${retryDirect.baseUrl}${p}`),
        DEFAULT_BASELINE_GENOME_ID,
      );
      assert.ok(recovered.ablation.arms.U && recovered.ablation.arms.H && recovered.ablation.arms.E);
    } finally {
      await retryDirect.close();
    }

    // Compare-and-Set 검증: 워커 실행 중 이미 DB에 ablation이 저장되면 워커 완료 시 덮어쓰지 않음
    const casDir = join(dir, 'case-cas');
    const casDirect = await startDirectResearchMountServer({
      workspaceDbPath: join(casDir, 'workspace.sqlite'),
      researchDbPath: join(casDir, 'research.sqlite'),
      resolveComputeWorkerUrl: () => pathToFileURL(delayedSuccessWorkerPath),
    });
    try {
      const triggerRes = await fetch(
        `${casDirect.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
        { method: 'POST', headers: POST_HEADERS, body: '{}' },
      );
      assert.equal(triggerRes.status, 202);

      // 워커 완료(120ms) 전에 메인 스레드에서 기존 ablation을 먼저 기록
      const sentinel = { seed: 'already-persisted-sentinel' } as any;
      casDirect.service.store.saveGenomeAblation(DEFAULT_BASELINE_GENOME_ID, sentinel);

      let extraSaveCalls = 0;
      const origSave = casDirect.service.store.saveGenomeAblation.bind(casDirect.service.store);
      casDirect.service.store.saveGenomeAblation = ((gid, abl) => {
        extraSaveCalls += 1;
        origSave(gid, abl);
      }) as typeof casDirect.service.store.saveGenomeAblation;

      await new Promise((r) => setTimeout(r, 250));
      assert.equal(extraSaveCalls, 0, 'ablation IS NULL 조건을 만족하지 않으면 CAS 저장을 건너뛰어야 합니다.');
      const stored = casDirect.service.store.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID).ablation as any;
      assert.equal(stored.seed, 'already-persisted-sentinel');
    } finally {
      await casDirect.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4. 고정 시드 워커-메인 스레드 계산 동일성(parity) · SQLite 무로딩 · maxConcurrentWorkers=2 큐잉 · 이벤트 루프 비차단', async () => {
  // 4-a. compute-worker.ts는 node:sqlite를 절대 import/참조하지 않음
  const workerSource = readFileSync(
    resolve(REPO_ROOT, 'server/research/compute-worker.ts'),
    'utf8',
  );
  assert.equal(
    workerSource.includes("from 'node:sqlite'") || workerSource.includes('research-store.ts'),
    false,
    'compute-worker.ts는 node:sqlite 및 research-store.ts를 절대 import해서는 안 됩니다.',
  );

  const dir = makeTmpDir('gon-stock03-pr2b-parity-');
  const direct = await startDirectResearchMountServer({
    workspaceDbPath: join(dir, 'workspace.sqlite'),
    researchDbPath: join(dir, 'research.sqlite'),
    maxConcurrentComputeWorkers: 2,
  });

  try {
    const synth = loadSyntheticBenchmarkDataset().universe!;
    const baseRec = direct.service.store.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID);

    // 4-b. Ablation 고정 시드 패리티: 워커 결과 === 메인 스레드 직접 runPairedAblation
    const totalBars = synth.dates.length;
    const holdoutBars = Math.max(25, Math.floor(totalBars * 0.2));
    const holdoutStart = totalBars - holdoutBars;
    const warmup = Math.max(
      genomeWarmup(baseRec.genome),
      genomeWarmup({ ...baseRec.genome, risk: DEFAULT_MANUAL_PRESET_RISK }),
    );
    const prefix = Math.max(0, holdoutStart - warmup - 1);
    const slice = sliceUniverseByIndex(synth, prefix, totalBars);
    const fixedSeed = 'pr2b-fixed-parity-seed-01';

    const directAblation = runPairedAblation({
      universe: slice,
      baseGenome: baseRec.genome,
      manualPresetRisk: DEFAULT_MANUAL_PRESET_RISK,
      evolvedRisk: baseRec.genome.risk,
      initialCapital: 100_000_000,
      friction: DEFAULT_FRICTION_CONFIG,
      seed: fixedSeed,
      bootstrapB: 50,
      nBudget: 1,
      nCumulative: 5,
      evalStartIndex: holdoutStart - prefix,
    });

    const workerAblationRes = await direct.service.computePool.runAblation({
      genomeId: baseRec.genomeId,
      genome: baseRec.genome,
      universe: slice,
      initialCapital: 100_000_000,
      seed: fixedSeed,
      bootstrapB: 50,
      nBudget: 1,
      nCumulative: 5,
      evalStartIndex: holdoutStart - prefix,
    });

    assert.deepEqual(
      workerAblationRes.ablation,
      directAblation,
      '고정 시드 기준 워커 Ablation 결과가 메인 스레드 직접 계산과 100% 일치해야 합니다.',
    );

    // 4-c. Promotion eval 패리티: 워커 결과 === 메인 스레드 executeComputeTask
    const devUniverse = sliceUniverseByIndex(synth, 0, totalBars - holdoutBars);
    const promoTask = {
      devUniverse,
      genome: baseRec.genome,
      initialCapital: 100_000_000,
      nBudget: 5,
      nCumulative: 10,
    };
    const directPromo = executeComputeTask({ kind: 'promotion_eval', ...promoTask });
    const workerPromo = await direct.service.computePool.runPromotionEval(promoTask);
    assert.deepEqual(
      workerPromo,
      directPromo,
      '워커 Promotion 평가 결과가 메인 스레드 직접 계산과 100% 일치해야 합니다.',
    );

    // 4-d. Arena simulate 패리티: 워커 결과 === 메인 스레드 직접 simulateStrategy
    const arenaGenomes = direct.service.store.listGenomes({ limit: 3 });
    const arenaEntries = arenaGenomes.map((g) => ({
      requestedGenomeId: g.genomeId,
      originalGenome: g.genome,
      boundGenome: g.genome,
    }));
    const workerArena = await direct.service.computePool.runArenaSimulate({
      universe: synth,
      initialCapital: 100_000_000,
      entries: arenaEntries,
    });
    for (let i = 0; i < arenaEntries.length; i++) {
      const directSim = simulateStrategy(synth, arenaEntries[i]!.boundGenome, {
        initialCapital: 100_000_000,
        friction: DEFAULT_FRICTION_CONFIG,
      });
      assert.deepEqual(
        workerArena.strategies[i]!.simulation,
        directSim,
        `워커 Arena 시뮬레이션[${i}] 결과가 메인 스레드 직접 계산과 100% 일치해야 합니다.`,
      );
    }

    // 4-e. maxConcurrentWorkers=2 동시 실행 상한 및 큐잉 검증
    const pool = new ResearchComputePool({ maxConcurrentWorkers: 2 });
    let peakActive = 0;
    try {
      const jobs = [0, 1, 2, 3].map((idx) => {
        const p = pool.runAblation({
          genomeId: baseRec.genomeId,
          genome: baseRec.genome,
          universe: slice,
          initialCapital: 100_000_000,
          seed: `queue-seed-${idx}`,
          bootstrapB: 20,
          nBudget: 1,
          nCumulative: 1,
          evalStartIndex: holdoutStart - prefix,
        });
        peakActive = Math.max(peakActive, pool.getActiveCount());
        return p;
      });
      assert.ok(pool.getActiveCount() <= 2, `동시 활성 워커 수는 2 이하여야 합니다(실제=${pool.getActiveCount()}).`);
      assert.ok(pool.getQueuedCount() >= 2, `초과 태스크는 대기 큐에 적재되어야 합니다(큐=${pool.getQueuedCount()}).`);
      const settled = await Promise.all(jobs);
      assert.equal(settled.length, 4);
      assert.ok(peakActive <= 2, `최대 동시 활성 워커 수는 2를 초과할 수 없습니다(실제=${peakActive}).`);
      assert.equal(pool.getActiveCount(), 0);
      assert.equal(pool.getQueuedCount(), 0);
    } finally {
      await pool.dispose();
    }

    // 4-f. 이벤트 루프 비차단 검증: 워커에서 무거운 Ablation + Arena 동시 실행 중 10ms 타이머 틱 지연 측정
    const tickDeltas: number[] = [];
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      tickDeltas.push(now - lastTick);
      lastTick = now;
    }, 10);

    try {
      await Promise.all([
        direct.service.computePool.runAblation({
          genomeId: baseRec.genomeId,
          genome: baseRec.genome,
          universe: slice,
          initialCapital: 100_000_000,
          seed: 'event-loop-check-seed',
          bootstrapB: 100,
          nBudget: 1,
          nCumulative: 5,
          evalStartIndex: holdoutStart - prefix,
        }),
        direct.service.arena.startArena({
          genomeIds: arenaGenomes.map((g) => g.genomeId),
          datasetId: 'synthetic-regime-benchmark',
          speedMode: 'batch',
        }),
      ]);
    } finally {
      clearInterval(timer);
    }

    assert.ok(tickDeltas.length >= 2, `워커 연산 중 이벤트 루프 10ms 타이머가 정상 틱해야 합니다(ticks=${tickDeltas.length}).`);
    const maxTickDelta = Math.max(...tickDeltas);
    assert.ok(
      maxTickDelta < 150,
      `워커 오프로딩 중 이벤트 루프 최대 지연이 낮아야 합니다(maxTickDelta=${maxTickDelta.toFixed(1)}ms).`,
    );

    // 4-g. evaluateAndCreateCandidate async 워커 오프로딩 + Fail-Closed 2중 검사 확인
    const startedRun = direct.service.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'promo-worker-e2e-1',
      mode: 'evolution',
      budgetPreset: 'quick',
    });
    const runDeadline = Date.now() + 20_000;
    while (Date.now() < runDeadline) {
      const cur = direct.service.store.getRunOrThrow(startedRun.run.id);
      if (cur.state === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const cand = await evaluateAndCreateCandidate({
      store: direct.service.store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => join(dir, 'workspace.sqlite'),
      runId: startedRun.run.id,
      computePool: direct.service.computePool,
    });
    assert.equal(cand.runId, startedRun.run.id);
    assert.equal(cand.eligible, false);
    assert.ok(cand.reasons.includes('SYNTHETIC_NOT_PROMOTABLE'));
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5. GET /api/research/corporate-actions 단일 스캔(1회 호출) 및 기존 2중 스캔 응답 바이트/구조 100% 동일성 검증', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-ca-single-scan-');
  const direct = await startDirectResearchMountServer({
    workspaceDbPath: join(dir, 'workspace.sqlite'),
    researchDbPath: join(dir, 'research.sqlite'),
  });

  try {
    const sha1 = createHash('sha256').update('doc-v1').digest('hex');
    const sha2 = createHash('sha256').update('doc-v2').digest('hex');
    const sha3 = createHash('sha256').update('doc-v3').digest('hex');

    // 버전 1: 005930 분할(ev-1) + 000660 무상증자(ev-2)
    const v1Imported = direct.service.store.importCorporateActions({
      coverage: {
        symbols: [
          { code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' },
          { code: '000660', fromDate: '2024-01-02', toDate: '2024-12-30' },
        ],
      },
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-01',
          exDate: '2024-05-02',
          ratioNum: 1,
          ratioDen: 5,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
          sourceDocSha256: sha1,
        },
        {
          code: '000660',
          eventType: 'bonus_issue',
          announceDate: '2024-06-03',
          exDate: '2024-07-01',
          ratioNum: 10,
          ratioDen: 11,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240603000002',
          sourceDocSha256: sha2,
        },
      ],
    });
    const splitV1Event = direct.service.store.listCorporateActionEvents({ code: '005930' })[0]!;

    // 버전 2: 005930 분할 이벤트를 대체(supersede)하는 정정 공시 추가
    direct.service.store.importCorporateActions({
      coverage: {
        symbols: [
          { code: '005930', fromDate: '2024-01-02', toDate: '2024-12-30' },
          { code: '000660', fromDate: '2024-01-02', toDate: '2024-12-30' },
        ],
      },
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-15',
          exDate: '2024-05-02',
          ratioNum: 1,
          ratioDen: 10,
          supersedesEventId: splitV1Event.eventId,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240415000003',
          sourceDocSha256: sha3,
        },
      ],
    });

    const origList = direct.service.store.listCorporateActionEvents.bind(direct.service.store);

    const queryCases: Array<{
      label: string;
      query: string;
      opts: { code?: string; version?: number; asOf?: string; activeOnly?: boolean; limit?: number };
    }> = [
      { label: '기본 전체 조회(superseded 포함)', query: '', opts: {} },
      { label: 'activeOnly=true', query: '?activeOnly=true', opts: { activeOnly: true } },
      { label: 'activeOnly=false&limit=1', query: '?activeOnly=false&limit=1', opts: { activeOnly: false, limit: 1 } },
      { label: 'activeOnly=true&limit=1', query: '?activeOnly=true&limit=1', opts: { activeOnly: true, limit: 1 } },
      { label: 'asOf=2024-04-10(정정 이전)', query: '?asOf=2024-04-10', opts: { asOf: '2024-04-10' } },
      { label: 'asOf=2024-05-10&activeOnly=false', query: '?asOf=2024-05-10&activeOnly=false', opts: { asOf: '2024-05-10', activeOnly: false } },
      { label: 'code=005930', query: '?code=005930', opts: { code: '005930' } },
      { label: 'code=005930&activeOnly=true', query: '?code=005930&activeOnly=true', opts: { code: '005930', activeOnly: true } },
      { label: 'version=1', query: '?version=1', opts: { version: 1 } },
      { label: 'version=2&limit=2', query: '?version=2&limit=2', opts: { version: 2, limit: 2 } },
    ];

    for (const qc of queryCases) {
      // 기존 2중 스캔 기준(baseline) 응답 산출
      const latestVersion = direct.service.store.getLatestCorporateActionLedgerVersion();
      const selectedVersion =
        qc.opts.version !== undefined
          ? direct.service.store.getCorporateActionLedgerVersion(qc.opts.version)
          : latestVersion;
      assert.ok(selectedVersion !== null);

      const expectedEvents = origList({
        code: qc.opts.code,
        maxLedgerVersion: selectedVersion.version,
        asOf: qc.opts.asOf,
        activeOnly: qc.opts.activeOnly,
        limit: qc.opts.limit,
      });
      const expectedActiveCount = origList({
        code: qc.opts.code,
        maxLedgerVersion: selectedVersion.version,
        asOf: qc.opts.asOf,
        activeOnly: true,
      }).length;
      const expectedPayload = {
        ruleVersion: selectedVersion.ruleVersion ?? CORPORATE_ACTION_RULE_VERSION,
        latestVersion,
        selectedVersion,
        coverage: selectedVersion.coverage ?? { symbols: [] },
        crossCheckReport: selectedVersion.crossCheckReport ?? null,
        events: expectedEvents,
        activeEventCount: expectedActiveCount,
        totalEventCount: direct.service.store.countCorporateActionEvents(),
      };

      // HTTP 라우트 호출 시 listCorporateActionEvents 호출 횟수 계측
      let listCallCount = 0;
      direct.service.store.listCorporateActionEvents = ((opts) => {
        listCallCount += 1;
        return origList(opts);
      }) as typeof direct.service.store.listCorporateActionEvents;

      const res = await fetch(`${direct.baseUrl}/api/research/corporate-actions${qc.query}`);
      direct.service.store.listCorporateActionEvents = origList;

      assert.equal(res.status, 200, `${qc.label}: HTTP 200이어야 합니다.`);
      assert.equal(
        listCallCount,
        1,
        `${qc.label}: 단일 스캔으로 listCorporateActionEvents는 정확히 1회만 호출되어야 합니다(실제=${listCallCount}회).`,
      );

      const rawText = await res.text();
      assert.equal(
        rawText,
        JSON.stringify(expectedPayload),
        `${qc.label}: 단일 스캔 응답이 기존 2중 스캔 응답과 바이트 단위로 일치해야 합니다.`,
      );
    }

    // resolveActiveCorporateActionEvents 결과 교차 검증
    const allV2 = origList({ maxLedgerVersion: 2, activeOnly: false });
    assert.equal(allV2.length, 3);
    assert.equal(resolveActiveCorporateActionEvents(allV2, { enforceAnnounceLeExDate: true }).length, 2);
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('6. 프론트엔드 fetchGenomeAblation / triggerGenomeAblation 판별 유니언(202 오인 차단 · X-Workbench 헤더 포함)', async () => {
  const origFetch = globalThis.fetch;
  try {
    // 6-a. 202 Accepted -> kind: 'pending' (ready로 오인하여 ablation: undefined 반환 금지)
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ status: 'running', jobId: 'abl-job-123', genomeId: 'g-test-1' }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const pendingRes = await fetchGenomeAblation('g-test-1');
    assert.equal(pendingRes.kind, 'pending');
    assert.equal(pendingRes.jobId, 'abl-job-123');
    assert.equal(pendingRes.status, 'running');
    assert.equal('data' in pendingRes, false);

    // 6-b. 404 idle / running / failed -> kind: 'not_computed'
    for (const status of ['idle', 'running', 'failed'] as const) {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            error: 'ABLATION_NOT_COMPUTED',
            status,
            ...(status !== 'idle' ? { jobId: `abl-${status}` } : {}),
            message: `상태: ${status}`,
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const ncRes = await fetchGenomeAblation('g-test-1');
      assert.equal(ncRes.kind, 'not_computed');
      assert.equal(ncRes.status, status);
      assert.equal(ncRes.message, `상태: ${status}`);
      if (status !== 'idle') {
        assert.equal(ncRes.jobId, `abl-${status}`);
      }
    }

    // 6-c. triggerGenomeAblation -> POST + X-Workbench: local + Content-Type: application/json
    let seenMethod = '';
    let seenHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seenMethod = init?.method ?? '';
      seenHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(
        JSON.stringify({ status: 'running', jobId: 'abl-post-99', genomeId: 'g-test-1' }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const trigRes = await triggerGenomeAblation('g-test-1');
    assert.equal(seenMethod, 'POST');
    assert.equal(seenHeaders['X-Workbench'], 'local');
    assert.equal(seenHeaders['Content-Type'], 'application/json');
    assert.equal(trigRes.kind, 'pending');
    assert.equal(trigRes.jobId, 'abl-post-99');

    // 6-d. 200 ready -> kind: 'ready'
    const mockAblation = { arms: { U: {}, H: {}, E: {} } };
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ genomeId: 'g-test-1', ablation: mockAblation, guardrailEvidence: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const readyRes = await fetchGenomeAblation('g-test-1');
    assert.equal(readyRes.kind, 'ready');
    assert.equal(readyRes.data.genomeId, 'g-test-1');
    assert.deepEqual(readyRes.data.ablation, mockAblation);
  } finally {
    globalThis.fetch = origFetch;
  }
});
