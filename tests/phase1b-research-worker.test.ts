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
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createRawHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import { parseAst } from 'vite';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { lookupGenomeAblationColdReadOnly } from '../server/research/ablation-db.ts';
import { ArenaEngine } from '../server/research/arena-engine.ts';
import {
  ComputePoolOverloadedError,
  ResearchComputePool,
} from '../server/research/compute-pool.ts';
import {
  executeComputeTask,
  type ComputeTaskKind,
} from '../server/research/compute-worker.ts';
import { loadSyntheticBenchmarkDataset } from '../server/research/datasets.ts';
import { evaluateAndCreateCandidate } from '../server/research/promotion.ts';
import {
  ABLATION_REQUIRED_TOP_LEVEL_KEYS,
  ABLATION_STORED_CORRUPT_ERROR_CODE,
  DEFAULT_BASELINE_GENOME_ID,
  PAIRED_METRIC_DIFF_KEYS,
  RESEARCH_GENOMES_ARTIFACT_COLUMNS,
  ResearchStore,
  assertDbAndSidecarsSafe,
  assertIsolatedResearchDbPath,
  captureDbFileIdentity,
  createResearchStoreForTesting,
  parseStoredAblationRecord,
} from '../server/research/research-store.ts';
import {
  createResearchMount,
  type ResearchAblationWarnLogEntry,
  type ResearchMountOptions,
} from '../server/research/routes.ts';
import { ResearchHttpError } from '../server/research/types.ts';
import type { AblationReport } from '../shared/quant/types.ts';
import { Store } from '../server/store.ts';
import { runPairedAblation } from '../shared/quant/bootstrap.ts';
import {
  CORPORATE_ACTION_RULE_VERSION,
  resolveActiveCorporateActionEvents,
} from '../shared/quant/corporate-actions.ts';
import { DEFAULT_FRICTION_CONFIG, calcSellTax } from '../shared/quant/friction.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import {
  DEFAULT_MANUAL_PRESET_RISK,
  induceGuardrails,
} from '../shared/quant/guardrail-induction.ts';
import { evaluateSimulation } from '../shared/quant/metrics.ts';
import { genomeWarmup } from '../shared/quant/signals.ts';
import { simulateStrategy } from '../shared/quant/simulator.ts';
import { evaluatePromotionGuard, sliceUniverseByIndex } from '../shared/quant/splits.ts';
import {
  fetchGenomeAblation,
  triggerGenomeAblation,
} from '../src/components/research/research-api.ts';
import { makeValidAblationReportStub } from './ablation-fixture.ts';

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
  const casResults: Array<{ genomeId: string; persisted: boolean }> = [];
  const direct = await startDirectResearchMountServer({
    workspaceDbPath: join(dir, 'workspace.sqlite'),
    researchDbPath: join(dir, 'research.sqlite'),
    onComputeWorkerSpawned: (info) => spawned.push(info),
    onAblationCasResult: (info) => casResults.push({ genomeId: info.genomeId, persisted: info.persisted }),
  });

  try {
    let legacyNonCasSaveCalls = 0;
    const origSave = direct.service.store.saveGenomeAblation.bind(direct.service.store);
    direct.service.store.saveGenomeAblation = ((genomeId, ablation) => {
      legacyNonCasSaveCalls += 1;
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
    assert.equal(
      casResults.filter((r) => r.persisted).length,
      1,
      '원자적 SQL CAS 저장은 정확히 1회만 수행되어야 합니다.',
    );
    assert.equal(
      legacyNonCasSaveCalls,
      0,
      '파일 기반 DB에서는 비원자적 saveGenomeAblation 대신 SQL CAS 경로를 사용해야 합니다.',
    );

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
       parentPort.postMessage({ ok: true, result: { kind: 'ablation', ablation: ${JSON.stringify(makeValidAblationReportStub({ seed: 'from-worker' }))} } });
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
      const sentinel = makeValidAblationReportStub({ seed: 'already-persisted-sentinel' });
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
    const mockAblation = makeValidAblationReportStub({ seed: 'client-ready-stub' });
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

// =============================================================================
// R2 방어 심화 패치 회귀 테스트 (M1 ~ M5, m3, m4)
// =============================================================================

async function startLazyResearchMountServer(researchOptions: ResearchMountOptions) {
  const mount = createResearchMount(
    {
      getRiskHalted: researchOptions.getRiskHalted ?? (() => false),
      getWorkspaceDbPath:
        researchOptions.getWorkspaceDbPath ??
        (() => researchOptions.workspaceDbPath ?? ':memory:'),
    },
    { ...researchOptions, eagerInit: false },
  );
  const server = createRawHttpServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    void mount.handle(req, res, pathname);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('lazy 마운트 서버 바인딩 실패');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    mount,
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

test('7. [R2 M1] 콜드 스타트 lazy mount GET /api/research/ablation/:id는 DB 미생성·시드 미INSERT·중단 run 미복구 순수 읽기 전용이다', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r2-m1-');
  const wsPath = join(dir, 'workspace.sqlite');
  const missingDbPath = join(dir, 'cold-missing.sqlite');

  // 1) DB 파일 미존재 상태 lazy mount: 시드 게놈 -> 404 idle, 미등록 게놈 -> 404 not found, 파일(-wal/-shm 포함) 0개
  const lazyCold = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: missingDbPath,
  });
  try {
    assert.equal(lazyCold.mount.hasActiveService(), false);

    const seedRes = await fetch(
      `${lazyCold.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
    );
    assert.equal(seedRes.status, 404);
    const seedBody = (await seedRes.json()) as Record<string, any>;
    assert.equal(seedBody.error, 'ABLATION_NOT_COMPUTED');
    assert.equal(seedBody.status, 'idle');
    assert.equal(seedBody.genomeId, DEFAULT_BASELINE_GENOME_ID);

    const unknownRes = await fetch(
      `${lazyCold.baseUrl}/api/research/ablation/nonexistent-genome-cold-999`,
    );
    assert.equal(unknownRes.status, 404);
    const unknownBody = (await unknownRes.json()) as Record<string, any>;
    assert.equal(unknownBody.code, 'GENOME_NOT_FOUND');

    assert.equal(
      lazyCold.mount.hasActiveService(),
      false,
      '콜드 스타트 GET /ablation은 연구 서비스를 초기화해서는 안 됩니다.',
    );
    assert.equal(existsSync(missingDbPath), false, 'DB 파일이 생성되어서는 안 됩니다.');
    assert.equal(existsSync(`${missingDbPath}-wal`), false, '-wal 파일이 생성되어서는 안 됩니다.');
    assert.equal(existsSync(`${missingDbPath}-shm`), false, '-shm 파일이 생성되어서는 안 됩니다.');
  } finally {
    await lazyCold.close();
  }

  // 2) 기존 DB (interrupted running run 1건 + ablation 있는 게놈 1건 + ablation null 게놈 1건)를
  //    새 lazy mount로 열어 첫 GET 수행 -> 200 / 404 idle 정확 반환, interrupted run 무변경, 파일 mtime/행 수 무변경
  const existingDbPath = join(dir, 'existing-research.sqlite');
  const seedStore = new ResearchStore({
    researchDbPath: existingDbPath,
    workspaceDbPath: wsPath,
  });
  const genomes = seedStore.listGenomes({ limit: 3 });
  assert.ok(genomes.length >= 2);
  const genomeWithAblation = genomes[0]!;
  const genomeWithNullAblation = genomes[1]!;

  const mockAblation = makeValidAblationReportStub({
    seed: 'm1-persisted-ablation',
    bootstrapB: 50,
    avgBlockLength: 5,
  });
  seedStore.saveGenomeAblation(genomeWithAblation.genomeId, mockAblation);
  seedStore.close();

  // 중단된 running run(만료된 lease)을 직접 SQL로 삽입하여 ResearchStore 부팅 복구 시 failed로 전이되는 상태 구성
  const rawSeedDb = new DatabaseSync(existingDbPath);
  const expiredIso = new Date(Date.now() - 300_000).toISOString();
  rawSeedDb
    .prepare(
      `INSERT INTO research_runs (
        id, idempotency_key, request_hash, state, revision, lease_owner, lease_expires_at,
        fencing_token, dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
        parent_genome_id, config_json, progress_json, checkpoint_json, summary_json,
        error_code, created_at, updated_at
      ) VALUES (
        'run-m1-interrupted', NULL, 'hash-m1', 'running', 1, 'dead-owner', ?,
        1, 'synthetic-regime-benchmark', 'synthetic_regime_benchmark', 'sha-m1', 'seed-m1',
        'evolution', 'quick', ?, '{}', '{}', NULL, NULL, NULL, ?, ?
      )`,
    )
    .run(expiredIso, genomeWithAblation.genomeId, expiredIso, expiredIso);
  rawSeedDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const beforeGenomesCount = Number(
    (rawSeedDb.prepare('SELECT COUNT(*) AS cnt FROM research_genomes').get() as { cnt: unknown })
      .cnt,
  );
  const beforeDataVersion = Number(
    (rawSeedDb.prepare('PRAGMA data_version').get() as { data_version: unknown }).data_version,
  );
  rawSeedDb.close();

  const statBefore = statSync(existingDbPath);

  const lazyExisting = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: existingDbPath,
  });
  try {
    const hitRes = await fetch(
      `${lazyExisting.baseUrl}/api/research/ablation/${genomeWithAblation.genomeId}`,
    );
    assert.equal(hitRes.status, 200);
    const hitBody = (await hitRes.json()) as Record<string, any>;
    assert.equal(hitBody.genomeId, genomeWithAblation.genomeId);
    assert.equal(hitBody.ablation.seed, 'm1-persisted-ablation');

    const missRes = await fetch(
      `${lazyExisting.baseUrl}/api/research/ablation/${genomeWithNullAblation.genomeId}`,
    );
    assert.equal(missRes.status, 404);
    const missBody = (await missRes.json()) as Record<string, any>;
    assert.equal(missBody.error, 'ABLATION_NOT_COMPUTED');
    assert.equal(missBody.status, 'idle');

    const notFoundRes = await fetch(
      `${lazyExisting.baseUrl}/api/research/ablation/unknown-in-existing-db`,
    );
    assert.equal(notFoundRes.status, 404);
    assert.equal(((await notFoundRes.json()) as Record<string, any>).code, 'GENOME_NOT_FOUND');

    assert.equal(lazyExisting.mount.hasActiveService(), false);
  } finally {
    await lazyExisting.close();
  }

  const statAfter = statSync(existingDbPath);
  assert.equal(
    statAfter.mtimeMs,
    statBefore.mtimeMs,
    '기존 DB 읽기 전용 GET은 파일 mtime을 변경해서는 안 됩니다.',
  );

  const verifyDb = new DatabaseSync(existingDbPath, { readOnly: true });
  try {
    const runRow = verifyDb
      .prepare("SELECT state, error_code FROM research_runs WHERE id = 'run-m1-interrupted'")
      .get() as { state: string; error_code: string | null };
    assert.equal(
      runRow.state,
      'running',
      '콜드 스타트 GET은 중단된 running run을 복구(쓰기)해서는 안 됩니다.',
    );
    assert.equal(runRow.error_code, null);

    const afterGenomesCount = Number(
      (verifyDb.prepare('SELECT COUNT(*) AS cnt FROM research_genomes').get() as { cnt: unknown })
        .cnt,
    );
    assert.equal(afterGenomesCount, beforeGenomesCount);

    const afterDataVersion = Number(
      (verifyDb.prepare('PRAGMA data_version').get() as { data_version: unknown }).data_version,
    );
    assert.equal(afterDataVersion, beforeDataVersion);
  } finally {
    verifyDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8. [R2 M2] 외부 SQLite 연결이 저장 직전 sentinel을 커밋해도 원자적 SQL CAS가 절대 덮어쓰지 않는다', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r2-m2-');
  const wsPath = join(dir, 'workspace.sqlite');
  const resPath = join(dir, 'research.sqlite');
  const sentinelAblation = makeValidAblationReportStub({
    seed: 'external-conn-sentinel-must-survive',
    bootstrapB: 50,
    avgBlockLength: 5,
  });
  const casEvents: Array<{ genomeId: string; persisted: boolean; existingSeed: string | null }> = [];

  const direct = await startDirectResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: resPath,
    beforeAblationCasCommit: (genomeId) => {
      // 워커 계산 완료 직후 · BEGIN IMMEDIATE CAS 저장 직전 별도 SQLite 연결로 sentinel 커밋
      const extDb = new DatabaseSync(resPath);
      try {
        extDb.exec('PRAGMA busy_timeout = 5000;');
        extDb
          .prepare('UPDATE research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?')
          .run(JSON.stringify(sentinelAblation), new Date().toISOString(), genomeId);
      } finally {
        extDb.close();
      }
    },
    onAblationCasResult: (info) => {
      casEvents.push({
        genomeId: info.genomeId,
        persisted: info.persisted,
        existingSeed: (info.existingAblation as any)?.seed ?? null,
      });
    },
  });

  try {
    const postRes = await fetch(
      `${direct.baseUrl}/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`,
      { method: 'POST', headers: POST_HEADERS, body: '{}' },
    );
    assert.equal(postRes.status, 202);

    const ready = await waitForAblationReady(
      (p) => fetch(`${direct.baseUrl}${p}`),
      DEFAULT_BASELINE_GENOME_ID,
    );
    assert.equal(
      ready.ablation.seed,
      'external-conn-sentinel-must-survive',
      '워커 결과는 외부 연결이 먼저 커밋한 sentinel을 절대 덮어써서는 안 됩니다.',
    );
    assert.equal(casEvents.length, 1);
    assert.equal(casEvents[0]!.persisted, false, 'SQL CAS changes === 0이어야 합니다.');
    assert.equal(casEvents[0]!.existingSeed, 'external-conn-sentinel-must-survive');
    assert.equal(
      direct.service.ablationJobs.has(DEFAULT_BASELINE_GENOME_ID),
      false,
      'sentinel 승계 완료 후 작업 레지스트리가 failed 오염 없이 정상 정리되어야 합니다.',
    );

    // :memory: DB 분기 검증
    const memStore = new ResearchStore({
      researchDbPath: ':memory:',
      workspaceDbPath: ':memory:',
      allowDistinctInMemory: true,
    });
    try {
      const memGid = DEFAULT_BASELINE_GENOME_ID;
      const firstWrite = await memStore.saveGenomeAblationAtomicCas({
        genomeId: memGid,
        ablation: makeValidAblationReportStub({ seed: 'mem-first' }),
      });
      assert.equal(firstWrite.persisted, true);
      const secondWrite = await memStore.saveGenomeAblationAtomicCas({
        genomeId: memGid,
        ablation: makeValidAblationReportStub({ seed: 'mem-overwrite-attempt' }),
      });
      assert.equal(secondWrite.persisted, false);
      assert.equal((secondWrite.existingAblation as any)?.seed, 'mem-first');
      assert.equal((memStore.getGenomeOrThrow(memGid).ablation as any)?.seed, 'mem-first');
    } finally {
      memStore.close();
    }
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9. [R2 M3] 대기 큐 상한(maxQueueSize) · running 레지스트리 상한 · 503 Retry-After 즉시 거절 · 포화 시 single-flight 유지 · queueTimeoutMs', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r2-m3-');
  const slowWorkerPath = join(dir, 'slow-ablation-worker.mjs');
  writeFileSync(
    slowWorkerPath,
    `import { parentPort, workerData } from 'node:worker_threads';
     const baseStub = ${JSON.stringify(makeValidAblationReportStub())};
     setTimeout(() => {
       if (workerData.kind === 'ablation') {
         parentPort.postMessage({
           ok: true,
           result: { kind: 'ablation', ablation: { ...baseStub, seed: workerData.seed } },
         });
       } else {
         parentPort.postMessage({ ok: true, result: { kind: workerData.kind, strategies: [] } });
       }
     }, 180);
    `,
    'utf8',
  );

  // maxConcurrentWorkers=2, maxQueueSize=2 -> 총 수용량 4건, 6건 동시 제출 시 4건 수락(202) + 2건 즉시 503 거절
  const direct = await startDirectResearchMountServer({
    workspaceDbPath: join(dir, 'workspace.sqlite'),
    researchDbPath: join(dir, 'research.sqlite'),
    maxConcurrentComputeWorkers: 2,
    maxComputeQueueSize: 2,
    computeTimeoutMs: 5_000,
    resolveComputeWorkerUrl: () => pathToFileURL(slowWorkerPath),
  });

  try {
    // 합성 유니버스와 호환되는 서로 다른 게놈 6개 등록
    const genomeIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const g = fromLegacyStrategy({
        code: '900001',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 5 + i, slow: 30 + i * 2 },
        origin: `m3_queue_cap_${i}`,
      });
      const saved = direct.service.store.saveGenome({ rawGenome: g });
      genomeIds.push(saved.genomeId);
    }

    const postResponses = await Promise.all(
      genomeIds.map(async (gid) => {
        const res = await fetch(`${direct.baseUrl}/api/research/ablation/${gid}`, {
          method: 'POST',
          headers: POST_HEADERS,
          body: '{}',
        });
        return {
          gid,
          status: res.status,
          retryAfter: res.headers.get('retry-after'),
          body: (await res.json()) as Record<string, any>,
        };
      }),
    );

    const accepted = postResponses.filter((r) => r.status === 202);
    const rejected = postResponses.filter((r) => r.status === 503);

    assert.equal(accepted.length, 4, `2+2=4건만 수락되어야 합니다(실제=${accepted.length}).`);
    assert.equal(rejected.length, 2, `초과 2건은 즉시 503 거절되어야 합니다(실제=${rejected.length}).`);

    for (const rej of rejected) {
      assert.equal(rej.body.code, 'QUEUE_FULL');
      assert.ok(rej.retryAfter !== null && Number(rej.retryAfter) >= 1, '503 응답에 Retry-After 헤더가 필수입니다.');
      assert.equal(
        direct.service.ablationJobs.has(rej.gid),
        false,
        '거절된 요청은 running/failed 레지스트리에 등록되어서는 안 됩니다.',
      );
      const getRej = await fetch(`${direct.baseUrl}/api/research/ablation/${rej.gid}`);
      assert.equal(getRej.status, 404);
      const getRejBody = (await getRej.json()) as Record<string, any>;
      assert.equal(getRejBody.status, 'idle', '거절된 게놈의 GET은 idle 상태를 유지해야 합니다.');
    }

    const runningCount = [...direct.service.ablationJobs.values()].filter(
      (j) => j.status === 'running',
    ).length;
    assert.ok(runningCount <= 4, `running 레지스트리 크기는 2+N(4) 이하여야 합니다(실제=${runningCount}).`);

    // 포화 상태에서도 이미 실행 중인 동일 genomeId 재요청은 single-flight 202(동일 jobId) 유지
    const firstAccepted = accepted[0]!;
    const dupRes = await fetch(`${direct.baseUrl}/api/research/ablation/${firstAccepted.gid}`, {
      method: 'POST',
      headers: POST_HEADERS,
      body: '{}',
    });
    assert.equal(dupRes.status, 202, '포화 상태에서도 이미 실행 중인 동일 genomeId는 single-flight 202를 유지해야 합니다.');
    const dupBody = (await dupRes.json()) as Record<string, any>;
    assert.equal(dupBody.jobId, firstAccepted.body.jobId);

    // 포화 상태에서 Arena 시작 요청도 깔끔한 503 QUEUE_FULL + Retry-After 전파 및 캐시/DB 미오염
    const arenaOverloadRes = await fetch(`${direct.baseUrl}/api/research/arena/start`, {
      method: 'POST',
      headers: POST_HEADERS,
      body: JSON.stringify({
        genomeIds: [DEFAULT_BASELINE_GENOME_ID],
        datasetId: 'synthetic-regime-benchmark',
        speedMode: 'batch',
      }),
    });
    assert.equal(arenaOverloadRes.status, 503);
    assert.equal(((await arenaOverloadRes.json()) as Record<string, any>).code, 'QUEUE_FULL');
    assert.ok(arenaOverloadRes.headers.get('retry-after') !== null);
    assert.equal(direct.service.arena.getBundleCacheSize(), 0);

    // 수락된 4건이 모두 정상 완료됨을 대기 확인
    for (const acc of accepted) {
      const done = await waitForAblationReady((p) => fetch(`${direct.baseUrl}${p}`), acc.gid);
      assert.equal(done.genomeId, acc.gid);
    }

    // queueTimeoutMs 초과 시 대기 중 요청 자동 거절·큐 정리 검증
    const qtPool = new ResearchComputePool({
      maxConcurrentWorkers: 1,
      maxQueueSize: 2,
      computeTimeoutMs: 5_000,
      queueTimeoutMs: 80,
      resolveComputeWorkerUrl: () => pathToFileURL(slowWorkerPath),
    });
    try {
      const dummyTask = {
        genomeId: DEFAULT_BASELINE_GENOME_ID,
        genome: direct.service.store.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID).genome,
        universe: loadSyntheticBenchmarkDataset().universe!,
        initialCapital: 100_000_000,
        seed: 'qt-seed',
        bootstrapB: 10,
        nBudget: 1,
        nCumulative: 1,
        evalStartIndex: 0,
      };
      const firstJob = qtPool.runAblation(dummyTask);
      const secondJob = qtPool.runAblation(dummyTask);
      await assert.rejects(
        () => secondJob,
        (err: any) => err?.status === 503 && err?.code === 'COMPUTE_QUEUE_TIMEOUT',
      );
      assert.equal(qtPool.getQueuedCount(), 0, '대기 시간 초과 작업은 큐에서 즉시 제거되어야 합니다.');
      await firstJob;
      assert.equal(qtPool.getActiveCount(), 0);
      assert.equal(qtPool.getTrackedWorkerCount(), 0);
    } finally {
      await qtPool.dispose();
    }
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. [R2 M4] 결과 전송 후 열린 타이머를 남기는 워커 6건 강제 종료 · trackedWorkers<=maxConcurrentWorkers · 타임아웃 종료 대기', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r2-m4-');
  const leakyTimerWorkerPath = join(dir, 'leaky-timer-worker.mjs');
  const timeoutHangWorkerPath = join(dir, 'timeout-hang-worker.mjs');
  const fastOkWorkerPath = join(dir, 'fast-ok-worker.mjs');

  writeFileSync(
    leakyTimerWorkerPath,
    `import { parentPort, workerData } from 'node:worker_threads';
     setInterval(() => {}, 60_000);
     setTimeout(() => {
       parentPort.postMessage({
         ok: true,
         result: { kind: 'ablation', ablation: { seed: workerData.seed } },
       });
     }, 25);
    `,
    'utf8',
  );
  writeFileSync(
    timeoutHangWorkerPath,
    'setInterval(() => {}, 60_000);\n',
    'utf8',
  );
  writeFileSync(
    fastOkWorkerPath,
    `import { parentPort, workerData } from 'node:worker_threads';
     parentPort.postMessage({ ok: true, result: { kind: 'ablation', ablation: { seed: workerData.seed } } });
    `,
    'utf8',
  );

  const synth = loadSyntheticBenchmarkDataset().universe!;
  const memStore = new ResearchStore({
    researchDbPath: ':memory:',
    workspaceDbPath: ':memory:',
    allowDistinctInMemory: true,
  });
  const baseGenome = memStore.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID).genome;
  memStore.close();

  const makeTask = (seed: string) => ({
    genomeId: DEFAULT_BASELINE_GENOME_ID,
    genome: baseGenome,
    universe: sliceUniverseByIndex(synth, 0, 100),
    initialCapital: 100_000_000,
    seed,
    bootstrapB: 10,
    nBudget: 1,
    nCumulative: 1,
    evalStartIndex: 0,
  });

  try {
    // 1) 열린 타이머가 남는 fixture 워커 6건 동시/연속 실행
    let peakTracked = 0;
    let peakActive = 0;
    const pool = new ResearchComputePool({
      maxConcurrentWorkers: 2,
      maxQueueSize: 8,
      computeTimeoutMs: 5_000,
      resolveComputeWorkerUrl: () => pathToFileURL(leakyTimerWorkerPath),
      onWorkerSpawned: () => {
        peakTracked = Math.max(peakTracked, pool.getTrackedWorkerCount());
        peakActive = Math.max(peakActive, pool.getActiveCount());
      },
    });

    const sampler = setInterval(() => {
      peakTracked = Math.max(peakTracked, pool.getTrackedWorkerCount());
      peakActive = Math.max(peakActive, pool.getActiveCount());
    }, 5);

    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) => pool.runAblation(makeTask(`leaky-${i}`))),
      );
      clearInterval(sampler);

      assert.equal(results.length, 6);
      for (let i = 0; i < 6; i++) {
        assert.equal((results[i]!.ablation as any).seed, `leaky-${i}`);
      }
      assert.ok(
        peakTracked <= 2,
        `모든 시점의 동시 생존 trackedWorkers는 maxConcurrentWorkers(2) 이하여야 합니다(실제 최대=${peakTracked}).`,
      );
      assert.ok(
        peakActive <= 2,
        `모든 시점의 active 슬롯은 maxConcurrentWorkers(2) 이하여야 합니다(실제 최대=${peakActive}).`,
      );
      // dispose() 호출 이전, 완료 직후 즉시 active === 0 AND trackedWorkers === 0
      assert.equal(pool.getActiveCount(), 0, '완료 직후 active 슬롯은 0이어야 합니다.');
      assert.equal(
        pool.getTrackedWorkerCount(),
        0,
        '완료 직후 미종료 trackedWorkers는 반드시 0이어야 합니다.',
      );
    } finally {
      clearInterval(sampler);
      await pool.dispose();
    }

    // 2) 타임아웃 워커에서도 종료 완료 전에는 다음 대기 작업이 시작되지 않고 최종 trackedWorkers === 0
    let spawnIdx = 0;
    let trackedBeforeSecondSpawn = -1;
    let trackedAtSecondOnSpawned = -1;
    const timeoutPool = new ResearchComputePool({
      maxConcurrentWorkers: 1,
      maxQueueSize: 2,
      computeTimeoutMs: 500,
      queueTimeoutMs: 5_000,
      resolveComputeWorkerUrl: () => {
        spawnIdx += 1;
        if (spawnIdx === 2) {
          // 2번째 워커 생성 직전에 1번째 타임아웃 워커는 이미 trackedWorkers에서 완전히 제거돼 있어야 함
          trackedBeforeSecondSpawn = timeoutPool.getTrackedWorkerCount();
        }
        return spawnIdx === 1
          ? pathToFileURL(timeoutHangWorkerPath)
          : pathToFileURL(fastOkWorkerPath);
      },
      onWorkerSpawned: () => {
        if (spawnIdx === 2) {
          // R3-m2: onWorkerSpawned 호출 시점에는 새 워커 1개만 trackedWorkers에 등록돼 있어야 함
          trackedAtSecondOnSpawned = timeoutPool.getTrackedWorkerCount();
        }
      },
    });

    try {
      const p1 = timeoutPool.runAblation(makeTask('timeout-first'));
      const p2 = timeoutPool.runAblation(makeTask('fast-second'));

      await assert.rejects(
        () => p1,
        (err: any) => err?.status === 504 && err?.code === 'COMPUTE_WORKER_TIMEOUT',
      );
      const r2 = await p2;
      assert.equal((r2.ablation as any).seed, 'fast-second');
      assert.equal(
        trackedBeforeSecondSpawn,
        0,
        '타임아웃 워커 종료 완료 전에 다음 대기 작업이 시작되어서는 안 됩니다.',
      );
      assert.equal(
        trackedAtSecondOnSpawned,
        1,
        '2번째 워커 스폰 직후에는 신규 워커 1개만 trackedWorkers에 존재해야 합니다.',
      );
      assert.equal(timeoutPool.getActiveCount(), 0);
      assert.equal(timeoutPool.getTrackedWorkerCount(), 0);
    } finally {
      await timeoutPool.dispose();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11. [R2 M5] 승격 판정 저장 전 누적 시행 수(totalTrials) 드리프트 시 최신 값으로 재평가(5->10) · 경계 DSR 변화 · 반복 충돌 시 409 TRIAL_COUNT_CONFLICT', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r2-m5-');
  const wsPath = join(dir, 'workspace.sqlite');
  const resPath = join(dir, 'research.sqlite');

  const direct = await startDirectResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: resPath,
  });

  try {
    // 1) 1라운드 완료 (누적 시행 수 = 5)
    const run1 = direct.service.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'm5-drift-run-1',
      mode: 'evolution',
      budgetPreset: 'quick',
    });
    const r1Deadline = Date.now() + 20_000;
    while (Date.now() < r1Deadline) {
      if (direct.service.store.getRunOrThrow(run1.run.id).state === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(direct.service.store.getRunOrThrow(run1.run.id).state, 'completed');
    assert.equal(direct.service.store.countCumulativeTrials(), 5);

    // 2) 1라운드 후보 평가 시작 -> 워커 완료 직후 · 저장 직전에 독립 2라운드 완료(누적 시행 수 5 -> 10)
    const candidate = await evaluateAndCreateCandidate({
      store: direct.service.store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => wsPath,
      runId: run1.run.id,
      computePool: direct.service.computePool,
      beforePersistHook: async (attempt) => {
        if (attempt !== 0) return;
        const run2 = direct.service.runner.startRun({
          datasetId: 'synthetic-regime-benchmark',
          seed: 'm5-drift-run-2',
          mode: 'evolution',
          budgetPreset: 'quick',
        });
        const r2Deadline = Date.now() + 20_000;
        while (Date.now() < r2Deadline) {
          if (direct.service.store.getRunOrThrow(run2.run.id).state === 'completed') break;
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(direct.service.store.getRunOrThrow(run2.run.id).state, 'completed');
        assert.equal(direct.service.store.countCumulativeTrials(), 10);
      },
    });

    assert.equal(
      candidate.evidence.nCumulative,
      10,
      '드리프트 발생 시 오래된 totalTrials=5가 아니라 최신 10으로 재평가되어 저장되어야 합니다.',
    );

    // 최신 10 기반 DSR과 오래된 5 기반 DSR이 실제로 다르고, 저장된 값이 10 기반 DSR과 정확히 일치함을 검증
    const synth = loadSyntheticBenchmarkDataset().universe!;
    const holdoutDays = Math.max(25, Math.floor(synth.dates.length * 0.2));
    const devUniverse = sliceUniverseByIndex(synth, 0, synth.dates.length - holdoutDays);
    const champGenome = direct.service.store.getScoredTrialForRunAndGenome(
      run1.run.id,
      candidate.genomeId,
    )!.genome!;
    const sim1x = simulateStrategy(devUniverse, champGenome, {
      initialCapital: 100_000_000,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const eval5 = evaluateSimulation(sim1x, { nBudget: 5, nCumulative: 5 });
    const eval10 = evaluateSimulation(sim1x, { nBudget: 5, nCumulative: 10 });
    assert.equal(
      candidate.evidence.dsrCumulative,
      eval10.metrics.dsrCumulative,
      '저장된 dsrCumulative는 최신 nCumulative=10 기준 재평가 결과와 일치해야 합니다.',
    );
    if (eval5.metrics.dsrCumulative > 0) {
      assert.ok(
        eval10.metrics.dsrCumulative <= eval5.metrics.dsrCumulative,
        '시행 수 증가(5->10)는 누적 DSR 보정치를 단조 감소(또는 동등)시켜야 합니다.',
      );
    }

    // 3) 경계 판정 반전 증명: nCumulative=5(dsrCumulative=0.96)에서 eligible=true이나 nCumulative=10(dsrCumulative=0.92)에서 LOW_DSR_CUMULATIVE로 거절됨
    const boundaryEvalTrades: Array<{
      date: string;
      code: string;
      side: 'buy' | 'sell';
      qty: number;
      bar: number;
    }> = [];
    const boundarySamples: Array<{
      date: string;
      code: string;
      side: 'buy' | 'sell';
      isEtf: boolean;
      rawPrice: number;
      adjustedPrice: number;
      adjustmentFactor: number;
      prevRawClose: number;
      qty: number;
      reportedSellTax: number;
    }> = [];
    for (let i = 0; i < 12; i++) {
      const month = String(Math.floor(i / 2) + 1).padStart(2, '0');
      const buyDay = String((i % 2) * 10 + 2).padStart(2, '0');
      const sellDay = String((i % 2) * 10 + 5).padStart(2, '0');
      const buyDate = `2024${month}${buyDay}`;
      const sellDate = `2024${month}${sellDay}`;
      boundaryEvalTrades.push(
        { date: buyDate, code: '005930', side: 'buy', qty: 10, bar: i * 4 + 1 },
        { date: sellDate, code: '005930', side: 'sell', qty: 10, bar: i * 4 + 3 },
      );
      boundarySamples.push(
        {
          date: buyDate,
          code: '005930',
          side: 'buy',
          isEtf: false,
          rawPrice: 70_000,
          adjustedPrice: 70_000,
          adjustmentFactor: 1,
          prevRawClose: 69_500,
          qty: 10,
          reportedSellTax: 0,
        },
        {
          date: sellDate,
          code: '005930',
          side: 'sell',
          isEtf: false,
          rawPrice: 70_000,
          adjustedPrice: 70_000,
          adjustmentFactor: 1,
          prevRawClose: 69_500,
          qty: 10,
          reportedSellTax: calcSellTax(70_000 * 10, false),
        },
      );
    }
    const baseGuard = {
      datasetKind: 'observed_daily_adjusted' as const,
      tradingDays: 900,
      trainDays: 720,
      holdoutDays: 180,
      rawExecutionEvidence: { samples: boundarySamples },
      evalTradeCount: boundaryEvalTrades.length,
      evalTrades: boundaryEvalTrades,
      initialPositions: {},
      riskHalted: false,
      hardGatesPassed: true,
      dsrBudget: 0.97,
      nBudget: 5,
      oosPositiveFoldRatio: 0.7,
      independentRoundTrips: 12,
      distinctTradeDays: 24,
      timeWeightedExposure: 0.45,
      stress2xExpectedReturnPct: 4.5,
    };
    const verdictAt5 = evaluatePromotionGuard({
      ...baseGuard,
      nCumulative: 5,
      dsrCumulative: 0.96,
    });
    const verdictAt10 = evaluatePromotionGuard({
      ...baseGuard,
      nCumulative: 10,
      dsrCumulative: 0.92,
    });
    assert.equal(
      verdictAt5.eligible,
      true,
      `경계 기준 nCumulative=5에서는 승격 적격이어야 합니다(reasons=${JSON.stringify(verdictAt5.reasons)}).`,
    );
    assert.equal(verdictAt10.eligible, false, '경계 기준 nCumulative=10 하락 DSR에서는 승격 거부되어야 합니다.');
    assert.ok(verdictAt10.reasons.includes('LOW_DSR_CUMULATIVE'));

    // 4) 재시도 한도(2회) 이상 매 시도마다 누적 시행 수가 계속 증가하면 409 TRIAL_COUNT_CONFLICT 및 후보 추가 0건
    const candidatesBeforeConflict = direct.service.store.listCandidates({ limit: 50 }).length;
    let injectedIdx = 0;
    await assert.rejects(
      () =>
        evaluateAndCreateCandidate({
          store: direct.service.store,
          getRiskHalted: () => false,
          getWorkspaceDbPath: () => wsPath,
          runId: run1.run.id,
          computePool: direct.service.computePool,
          beforePersistHook: () => {
            injectedIdx += 1;
            const extDb = new DatabaseSync(resPath);
            try {
              extDb.exec('PRAGMA busy_timeout = 5000;');
              extDb
                .prepare(
                  `INSERT INTO research_trials (
                    trial_id, run_id, trial_key, lineage_id, genome_id, parent_genome_id,
                    family, unconstrained, status, created_at
                  ) VALUES (?, ?, NULL, 'lin-conflict', ?, NULL, 'single_rule', 1, 'registered', ?)`,
                )
                .run(
                  `tr-conflict-${injectedIdx}`,
                  run1.run.id,
                  DEFAULT_BASELINE_GENOME_ID,
                  new Date().toISOString(),
                );
            } finally {
              extDb.close();
            }
          },
        }),
      (err: any) => err?.status === 409 && err?.code === 'TRIAL_COUNT_CONFLICT',
    );
    assert.equal(
      direct.service.store.listCandidates({ limit: 50 }).length,
      candidatesBeforeConflict,
      'TRIAL_COUNT_CONFLICT 시 오래된 Candidate가 영속화되어서는 안 됩니다.',
    );
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('12. [R2 m3] Arena 캐시 미스 step 중 cancel 커밋 -> REVISION_CONFLICT · DB cancelled 보존 · 캐시 크기 0 및 inFlight 공유', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r2-m3-arena-');
  const wsPath = join(dir, 'workspace.sqlite');
  const resPath = join(dir, 'research.sqlite');

  // 실제 시뮬레이션 결과에 150ms 지연을 주입하는 Arena 워커 fixture
  const delayedArenaWorkerPath = join(dir, 'delayed-arena-worker.mjs');
  const realComputeWorkerUrl = pathToFileURL(
    resolve(REPO_ROOT, 'server/research/compute-worker.ts'),
  ).href;
  writeFileSync(
    delayedArenaWorkerPath,
    `import { parentPort, workerData } from 'node:worker_threads';
     import { executeComputeTask } from ${JSON.stringify(realComputeWorkerUrl)};
     const result = executeComputeTask(workerData);
     setTimeout(() => {
       parentPort.postMessage({ ok: true, result });
       parentPort.close();
     }, 140);
    `,
    'utf8',
  );

  const store = new ResearchStore({
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
  });
  let spawnCount = 0;
  const pool = new ResearchComputePool({
    maxConcurrentWorkers: 2,
    resolveComputeWorkerUrl: () => pathToFileURL(delayedArenaWorkerPath),
    onWorkerSpawned: () => {
      spawnCount += 1;
    },
  });

  try {
    // 1) 세션 생성 후 별도 ArenaEngine(빈 bundleCache = 캐시 미스 보장)으로 step 진행 중 cancel 커밋
    const creatorEngine = new ArenaEngine({
      store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => wsPath,
      computePool: pool,
    });
    const created = await creatorEngine.startArena({
      genomeIds: [DEFAULT_BASELINE_GENOME_ID],
      datasetId: 'synthetic-regime-benchmark',
      speedMode: 'realtime',
    });
    await creatorEngine.dispose(); // bundleCache 비움

    const coldEngine = new ArenaEngine({
      store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => wsPath,
      computePool: pool,
    });
    assert.equal(coldEngine.getBundleCacheSize(), 0);

    const stepPromise = coldEngine.stepArena(created.id, { bars: 25 });
    await new Promise((r) => setTimeout(r, 30));

    // 캐시 미스 step의 워커 연산 중 cancel 커밋
    const cancelled = coldEngine.cancelArena(created.id);
    assert.equal(cancelled.arena.state, 'cancelled');

    await assert.rejects(
      () => stepPromise,
      (err: any) => err?.status === 409 && err?.code === 'REVISION_CONFLICT',
    );
    assert.equal(store.getArenaSessionOrThrow(created.id).state, 'cancelled');
    assert.equal(
      coldEngine.getBundleCacheSize(),
      0,
      '취소된 Arena 세션의 번들이 캐시에 복원되어서는 안 됩니다.',
    );

    // 2) 동일 미완료 세션에 동시 캐시 미스 step 2건 -> inFlight Promise 공유로 워커 1개만 기동
    const created2 = await coldEngine.startArena({
      genomeIds: [DEFAULT_BASELINE_GENOME_ID],
      datasetId: 'synthetic-regime-benchmark',
      speedMode: 'realtime',
    });
    const freshEngine = new ArenaEngine({
      store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => wsPath,
      computePool: pool,
    });
    const spawnsBefore = spawnCount;
    const [rA, rB] = await Promise.allSettled([
      freshEngine.stepArena(created2.id, { bars: 10, expectedRevision: created2.revision }),
      freshEngine.stepArena(created2.id, { bars: 10, expectedRevision: created2.revision }),
    ]);
    assert.equal(
      spawnCount - spawnsBefore,
      1,
      '동일 세션의 동시 캐시 미스 step은 inFlight 번들 계산을 공유해 워커를 1회만 기동해야 합니다.',
    );
    // 1건 성공, 1건은 SQL CAS REVISION_CONFLICT
    const statuses = [rA.status, rB.status].sort();
    assert.deepEqual(statuses, ['fulfilled', 'rejected']);
    await freshEngine.dispose();
    await coldEngine.dispose();
  } finally {
    await pool.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('13. [R2 m4] compute-worker와 compute-pool 양쪽 진입점의 전이 의존성 그래프에 node:sqlite·datasets·research-store 0건 검증', () => {
  const forbiddenTargets = new Set([
    'node:sqlite',
    'server/research/datasets.ts',
    'server/research/research-store.ts',
    'server/research/research-runner.ts',
    'server/research/ablation-db.ts',
  ]);

  const walkTransitiveImports = (entryRelPath: string): {
    visitedFiles: string[];
    foundSpecifiers: Array<{ from: string; specifier: string; resolved: string }>;
  } => {
    const entryAbs = resolve(REPO_ROOT, entryRelPath);
    const visited = new Set<string>();
    const queue = [entryAbs];
    const foundSpecifiers: Array<{ from: string; specifier: string; resolved: string }> = [];

    const collectSpecs = (node: unknown, out: string[]): void => {
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if (
        (obj.type === 'ImportDeclaration' ||
          obj.type === 'ExportNamedDeclaration' ||
          obj.type === 'ExportAllDeclaration') &&
        obj.source &&
        typeof (obj.source as Record<string, unknown>).value === 'string'
      ) {
        out.push(String((obj.source as Record<string, unknown>).value));
      } else if (obj.type === 'ImportExpression') {
        const src = obj.source as Record<string, unknown> | undefined;
        out.push(typeof src?.value === 'string' ? src.value : '<non-literal-dynamic-import>');
      }
      for (const val of Object.values(obj)) {
        if (Array.isArray(val)) {
          for (const item of val) collectSpecs(item, out);
        } else if (val && typeof val === 'object') {
          collectSpecs(val, out);
        }
      }
    };

    while (queue.length > 0) {
      const file = queue.shift()!;
      if (visited.has(file)) continue;
      visited.add(file);

      const src = readFileSync(file, 'utf8');
      const ast = parseAst(src, { lang: 'ts' });
      const specs: string[] = [];
      collectSpecs(ast, specs);
      const relFrom = relative(REPO_ROOT, file).replaceAll('\\', '/');

      for (const spec of specs) {
        if (spec.startsWith('node:')) {
          foundSpecifiers.push({ from: relFrom, specifier: spec, resolved: spec });
          continue;
        }
        if (spec.startsWith('.')) {
          const nextAbs = resolve(dirname(file), spec);
          const relNext = relative(REPO_ROOT, nextAbs).replaceAll('\\', '/');
          foundSpecifiers.push({ from: relFrom, specifier: spec, resolved: relNext });
          if (existsSync(nextAbs) && !visited.has(nextAbs)) {
            queue.push(nextAbs);
          }
        }
      }
    }

    return {
      visitedFiles: [...visited].map((f) => relative(REPO_ROOT, f).replaceAll('\\', '/')).sort(),
      foundSpecifiers,
    };
  };

  for (const entry of ['server/research/compute-worker.ts', 'server/research/compute-pool.ts']) {
    const graph = walkTransitiveImports(entry);
    const violations = graph.foundSpecifiers.filter((edge) => forbiddenTargets.has(edge.resolved));
    assert.deepEqual(
      violations,
      [],
      `${entry} 전이 의존성 그래프에 금지 DB/저장소 모듈이 포함되었습니다: ${JSON.stringify(violations)}`,
    );
  }
});

// =============================================================================
// R3 마감 핀셋 패치 회귀 테스트 (R3-M1 ~ R3-M3, R3-m1 ~ R3-m2)
// =============================================================================

test('14. [R3-M1] 정상 종료 WAL DB 콜드 GET 시 사이드카(-wal/-shm) 0개 생성 · 동일 observer data_version 불변 · 0555 디렉터리 성공 · 활성 WAL 최신 커밋 조회', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r3-m1-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbDir = join(dir, 'db-dir');
  const dbPath = join(dbDir, 'research.sqlite');

  // 정상 종료 WAL DB 생성 (본체만 남도록 체크포인트 후 close)
  const initStore = new ResearchStore({
    researchDbPath: dbPath,
    workspaceDbPath: wsPath,
  });
  const genomes = initStore.listGenomes({ limit: 3 });
  const withAbl = genomes[0]!;
  const withoutAbl = genomes[1]!;
  initStore.saveGenomeAblation(
    withAbl.genomeId,
    makeValidAblationReportStub({
      seed: 'r3-m1-clean-wal-ablation',
      bootstrapB: 50,
      avgBlockLength: 5,
    }),
  );
  initStore.close();

  // 본체만 남고 사이드카 부재 확인
  const entriesBefore = readdirSync(dbDir).sort();
  assert.deepEqual(entriesBefore, ['research.sqlite']);

  // 동일 observer 연결(immutable=1)로 전후 PRAGMA data_version 불변 측정
  const observerDb = new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, {
    readOnly: true,
  });
  const dvBefore = Number(
    (observerDb.prepare('PRAGMA data_version').get() as { data_version: unknown }).data_version,
  );

  // 1) 쓰기 가능 디렉터리에서 새 lazy mount 첫 GET -> -wal/-shm 0개 생성 + data_version 불변
  const lazyWritable = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
  });
  try {
    const rHit = await fetch(`${lazyWritable.baseUrl}/api/research/ablation/${withAbl.genomeId}`);
    assert.equal(rHit.status, 200);
    assert.equal(((await rHit.json()) as Record<string, any>).ablation.seed, 'r3-m1-clean-wal-ablation');

    const rMiss = await fetch(`${lazyWritable.baseUrl}/api/research/ablation/${withoutAbl.genomeId}`);
    assert.equal(rMiss.status, 404);
    assert.equal(((await rMiss.json()) as Record<string, any>).status, 'idle');
    assert.equal(lazyWritable.mount.hasActiveService(), false);
  } finally {
    await lazyWritable.close();
  }

  const entriesAfterWritable = readdirSync(dbDir).sort();
  assert.deepEqual(
    entriesAfterWritable,
    entriesBefore,
    '정상 종료 WAL DB 콜드 GET 후 디렉터리 항목이 완전히 동일해야 합니다(-wal/-shm 0개 생성).',
  );
  const dvAfter = Number(
    (observerDb.prepare('PRAGMA data_version').get() as { data_version: unknown }).data_version,
  );
  assert.equal(dvAfter, dvBefore, '동일 observer 연결의 PRAGMA data_version이 불변이어야 합니다.');
  observerDb.close();

  // 2) 0555 읽기 전용 디렉터리에서 새 lazy mount 첫 GET -> HTTP 500 0건, 200 / 404 idle 정상 반환
  chmodSync(dbDir, 0o555);
  const lazyReadOnlyDir = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
  });
  try {
    const rRoHit = await fetch(`${lazyReadOnlyDir.baseUrl}/api/research/ablation/${withAbl.genomeId}`);
    assert.equal(rRoHit.status, 200, '0555 읽기 전용 디렉터리에서도 200을 반환해야 합니다.');
    assert.equal(((await rRoHit.json()) as Record<string, any>).ablation.seed, 'r3-m1-clean-wal-ablation');

    const rRoMiss = await fetch(`${lazyReadOnlyDir.baseUrl}/api/research/ablation/${withoutAbl.genomeId}`);
    assert.equal(rRoMiss.status, 404, '0555 읽기 전용 디렉터리에서도 404 idle을 반환해야 합니다.');
    assert.equal(((await rRoMiss.json()) as Record<string, any>).status, 'idle');
  } finally {
    await lazyReadOnlyDir.close();
    chmodSync(dbDir, 0o755);
  }

  // 3) 활성 WAL DB(미체크포인트 커밋 존재)에서 새 lazy mount 첫 GET -> 최신 커밋 정상 조회
  const activeWriter = new DatabaseSync(dbPath);
  const lazyActiveWal = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
  });
  try {
    activeWriter.exec('PRAGMA wal_autocheckpoint = 0;');
    activeWriter
      .prepare('UPDATE research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?')
      .run(
        JSON.stringify(makeValidAblationReportStub({ seed: 'r3-m1-uncheckpointed-wal-commit' })),
        new Date().toISOString(),
        withoutAbl.genomeId,
      );
    assert.equal(existsSync(`${dbPath}-wal`), true, '활성 WAL 파일이 존재해야 합니다.');

    const rActive = await fetch(`${lazyActiveWal.baseUrl}/api/research/ablation/${withoutAbl.genomeId}`);
    assert.equal(rActive.status, 200, '활성 WAL DB의 미체크포인트 최신 커밋이 조회되어야 합니다.');
    assert.equal(
      ((await rActive.json()) as Record<string, any>).ablation.seed,
      'r3-m1-uncheckpointed-wal-commit',
    );
  } finally {
    await lazyActiveWal.close();
    activeWriter.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('15. [R3-M2] 비차단 async SQLite 쓰기 재시도: 동일 루프 40ms 락 해제 성공 · 독립 워커 250ms 배타 락 중 10ms heartbeat 무정지 · 예산 초과 503 DB_BUSY + Retry-After', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r3-m2-');
  const wsPath = join(dir, 'workspace.sqlite');
  const resPath = join(dir, 'research.sqlite');

  const direct = await startDirectResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: resPath,
  });

  try {
    // 완료 라운드 1건 확보 (promotion 저장 테스트용)
    const run1 = direct.service.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'r3-m2-run-1',
      mode: 'evolution',
      budgetPreset: 'quick',
    });
    const runDeadline = Date.now() + 20_000;
    while (Date.now() < runDeadline) {
      if (direct.service.store.getRunOrThrow(run1.run.id).state === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(direct.service.store.getRunOrThrow(run1.run.id).state, 'completed');

    const genomes = direct.service.store.listGenomes({ limit: 20 }).filter((g) => g.ablation === null);
    assert.ok(genomes.length >= 2);
    const gidSameLoop = genomes[0]!.genomeId;
    const gidExternalLock = genomes[1]!.genomeId;

    // 1) 같은 이벤트 루프의 별도 연결이 40ms 뒤 COMMIT -> ablation CAS 및 promotion 모두 < 500ms 내 성공
    const holder1 = new DatabaseSync(resPath);
    holder1.exec('BEGIN IMMEDIATE;');
    const releaseTimer1 = setTimeout(() => {
      holder1.exec('COMMIT;');
      holder1.close();
    }, 40);

    const t0 = performance.now();
    const casRes1 = await direct.service.store.saveGenomeAblationAtomicCas({
      genomeId: gidSameLoop,
      ablation: makeValidAblationReportStub({ seed: 'r3-m2-same-loop-ok' }),
      retry: { retryBudgetMs: 1_500 },
    });
    const elapsed1 = performance.now() - t0;
    clearTimeout(releaseTimer1);
    assert.equal(casRes1.persisted, true);
    assert.ok(elapsed1 < 500, `동일 이벤트 루프 40ms 락 해제 후 ablation 저장이 < 500ms 내 성공해야 합니다(${elapsed1.toFixed(1)}ms).`);

    const holder2 = new DatabaseSync(resPath);
    holder2.exec('BEGIN IMMEDIATE;');
    const releaseTimer2 = setTimeout(() => {
      holder2.exec('COMMIT;');
      holder2.close();
    }, 40);

    const t1 = performance.now();
    const cand1 = await evaluateAndCreateCandidate({
      store: direct.service.store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => wsPath,
      runId: run1.run.id,
      computePool: direct.service.computePool,
      dbWriteRetry: { retryBudgetMs: 1_500 },
    });
    const elapsed2 = performance.now() - t1;
    clearTimeout(releaseTimer2);
    assert.equal(cand1.runId, run1.run.id);
    assert.ok(elapsed2 < 2_000, `동일 이벤트 루프 40ms 락 해제 후 promotion 저장이 신속히 성공해야 합니다(${elapsed2.toFixed(1)}ms).`);

    // 2) 독립 워커 스레드가 250ms 배타 락 보유 -> 메인 이벤트 루프 10ms heartbeat 최대 간격 < 120ms + 락 해제 후 성공
    const lockWorkerPath = join(dir, 'lock-holder-worker.mjs');
    writeFileSync(
      lockWorkerPath,
      `import { DatabaseSync } from 'node:sqlite';
       import { parentPort, workerData } from 'node:worker_threads';
       const db = new DatabaseSync(workerData.dbPath);
       db.exec('BEGIN EXCLUSIVE;');
       parentPort.postMessage({ locked: true });
       if (workerData.releaseBuf) {
         const sig = new Int32Array(workerData.releaseBuf);
         Atomics.wait(sig, 0, 0, workerData.maxHoldMs ?? 15000);
       } else {
         const sleepArr = new Int32Array(new SharedArrayBuffer(4));
         Atomics.wait(sleepArr, 0, 0, workerData.holdMs);
       }
       db.exec('COMMIT;');
       db.close();
       parentPort.postMessage({ released: true });
      `,
      'utf8',
    );

    const spawnControlledExclusiveLock = async (maxHoldMs = 15_000) => {
      const releaseBuf = new SharedArrayBuffer(4);
      const releaseSig = new Int32Array(releaseBuf);
      const worker = new Worker(pathToFileURL(lockWorkerPath), {
        workerData: { dbPath: resPath, releaseBuf, maxHoldMs },
      });
      await new Promise<void>((resolveReady, rejectReady) => {
        worker.once('message', (m: any) => {
          if (m?.locked) resolveReady();
        });
        worker.once('error', rejectReady);
      });
      let released = false;
      return {
        async releaseAndJoin(): Promise<void> {
          if (released) return;
          released = true;
          Atomics.store(releaseSig, 0, 1);
          Atomics.notify(releaseSig, 0);
          const exitPromise = once(worker, 'exit').then(() => undefined);
          let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const fallbackPromise = new Promise<void>((resolveTimeout) => {
            fallbackTimer = setTimeout(resolveTimeout, 3_000);
          });
          await Promise.race([exitPromise, fallbackPromise]);
          if (fallbackTimer) clearTimeout(fallbackTimer);
          await worker.terminate().catch(() => {});
        },
      };
    };

    const lockWorker = new Worker(pathToFileURL(lockWorkerPath), {
      workerData: { dbPath: resPath, holdMs: 250 },
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      lockWorker.once('message', (m: any) => {
        if (m?.locked) resolveReady();
      });
      lockWorker.once('error', rejectReady);
    });

    const tickDeltas: number[] = [];
    let lastTick = performance.now();
    const hb = setInterval(() => {
      const now = performance.now();
      tickDeltas.push(now - lastTick);
      lastTick = now;
    }, 10);

    let casRes2;
    try {
      casRes2 = await direct.service.store.saveGenomeAblationAtomicCas({
        genomeId: gidExternalLock,
        ablation: makeValidAblationReportStub({ seed: 'r3-m2-after-250ms-lock' }),
        retry: { retryBudgetMs: 1_500 },
      });
    } finally {
      clearInterval(hb);
      await lockWorker.terminate();
    }

    assert.equal(casRes2.persisted, true, '250ms 배타 락 해제 후 저장이 성공해야 합니다.');
    assert.ok(tickDeltas.length >= 10, `250ms 락 대기 중 10ms heartbeat가 정상 실행되어야 합니다(ticks=${tickDeltas.length}).`);
    const maxGap = Math.max(...tickDeltas);
    assert.ok(
      maxGap < 120,
      `비차단 재시도 중 메인 이벤트 루프 heartbeat 최대 간격이 120ms 미만이어야 합니다(maxGap=${maxGap.toFixed(1)}ms).`,
    );

    // 3) 재시도 예산 초과 장기 배타 락 -> HTTP 503 DB_BUSY + Retry-After 반환 및 ablation job 안전 failed 정리
    // 고정 타이머 대신 응답 확인 직후 finally에서 결정론적으로 락 해제(안전 상한 15초, 워커/연결 누수 0)
    const tightDirect = await startDirectResearchMountServer({
      workspaceDbPath: wsPath,
      researchDbPath: resPath,
      dbWriteRetry: { retryBudgetMs: 90, initialBackoffMs: 10, maxBackoffMs: 30, retryAfterSec: 3 },
    });
    try {
      const longLock = await spawnControlledExclusiveLock(15_000);
      try {
        const busyPromoRes = await fetch(
          `${tightDirect.baseUrl}/api/research/runs/${run1.run.id}/candidates`,
          {
            method: 'POST',
            headers: POST_HEADERS,
            body: '{}',
          },
        );
        assert.equal(busyPromoRes.status, 503, '재시도 예산 소진 시 HTTP 503을 반환해야 합니다.');
        assert.equal(busyPromoRes.headers.get('retry-after'), '3');
        const busyBody = (await busyPromoRes.json()) as Record<string, unknown>;
        assert.equal(busyBody.code, 'DB_BUSY');
      } finally {
        await longLock.releaseAndJoin();
      }
    } finally {
      await tightDirect.close();
    }

    // Ablation 백그라운드 저장 DB_BUSY 시 영구 running 고착 없이 failed(errorCode='DB_BUSY')로 전이
    const gidBusyAbl = fromLegacyStrategy({
      code: '900001',
      rule: { kind: 'ma_crossover', maType: 'ema', fast: 9, slow: 33 },
      origin: 'r3_m2_busy_abl',
    });
    direct.service.store.saveGenome({ rawGenome: gidBusyAbl });

    const ablLocks: Array<Awaited<ReturnType<typeof spawnControlledExclusiveLock>>> = [];
    const busyAblDirect = await startDirectResearchMountServer({
      workspaceDbPath: wsPath,
      researchDbPath: resPath,
      dbWriteRetry: { retryBudgetMs: 80, initialBackoffMs: 10, maxBackoffMs: 25, retryAfterSec: 2 },
      beforeAblationCasCommit: async () => {
        const lock = await spawnControlledExclusiveLock(15_000);
        ablLocks.push(lock);
      },
    });
    try {
      const trigBusy = await fetch(
        `${busyAblDirect.baseUrl}/api/research/ablation/${gidBusyAbl.id}`,
        { method: 'POST', headers: POST_HEADERS, body: '{}' },
      );
      assert.equal(trigBusy.status, 202);

      let failedState: Record<string, any> | null = null;
      const pollStartedAt = Date.now();
      const pollTimeoutMs = 20_000;
      const dl = pollStartedAt + pollTimeoutMs;
      let pollCount = 0;
      let lastPollSummary = 'none';
      while (Date.now() < dl) {
        pollCount += 1;
        const poll = await fetch(`${busyAblDirect.baseUrl}/api/research/ablation/${gidBusyAbl.id}`);
        const body = (await poll.json()) as Record<string, any>;
        lastPollSummary = `http=${poll.status}, status=${String(body.status)}, code=${String(body.code)}, errorCode=${String(body.errorCode)}`;
        if (body.status === 'failed') {
          failedState = body;
          break;
        }
        // 이미 200으로 완료된 경우 failed 전이가 불가능하므로 즉시 진단 메시지와 함께 종료
        if (poll.status === 200) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        failedState !== null,
        `DB_BUSY 발생 시 ablation job이 영구 running에 갇히지 않고 failed로 전이되어야 합니다(timeoutMs=${pollTimeoutMs}, elapsedMs=${Date.now() - pollStartedAt}, polls=${pollCount}, last=${lastPollSummary}).`,
      );
      assert.equal(failedState.errorCode, 'DB_BUSY');
    } finally {
      try {
        await Promise.allSettled(ablLocks.map((lock) => lock.releaseAndJoin()));
      } finally {
        await busyAblDirect.close();
      }
    }
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('16. [R3-M3] 경로 재오픈 시 DB 삭제(빈 파일 생성 0개) · 다른 inode 교체(DB_IDENTITY_MISMATCH) · 본체/-wal/-shm symlink 차단', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r3-m3-');
  const wsPath = join(dir, 'workspace.sqlite');

  // 1) DB 파일 삭제 후 단일 연결 쓰기 진입 -> DB_FILE_MISSING 거부 및 빈 파일 생성 0개
  const delPath = join(dir, 'deleted-case.sqlite');
  const delStore = new ResearchStore({ researchDbPath: delPath, workspaceDbPath: wsPath });
  try {
    unlinkSync(delPath);
    if (existsSync(`${delPath}-wal`)) unlinkSync(`${delPath}-wal`);
    if (existsSync(`${delPath}-shm`)) unlinkSync(`${delPath}-shm`);

    await assert.rejects(
      () =>
        delStore.saveGenomeAblationAtomicCas({
          genomeId: DEFAULT_BASELINE_GENOME_ID,
          ablation: makeValidAblationReportStub({ seed: 'must-not-create-empty' }),
        }),
      (err: { code?: string }) => err?.code === 'DB_FILE_MISSING',
    );
    assert.equal(
      existsSync(delPath),
      false,
      '삭제된 DB 경로에 빈 파일이 생성되어서는 안 됩니다.',
    );
  } finally {
    delStore.close();
  }

  // 2) DB 파일을 다른 inode로 교체 -> DB_IDENTITY_MISMATCH 거부 및 교체 파일 무수정
  const swapPath = join(dir, 'swapped-case.sqlite');
  const swapStore = new ResearchStore({ researchDbPath: swapPath, workspaceDbPath: wsPath });
  try {
    const replacementContent = 'REPLACEMENT_INODE_SENTINEL_UNTOUCHED';
    unlinkSync(swapPath);
    if (existsSync(`${swapPath}-wal`)) unlinkSync(`${swapPath}-wal`);
    if (existsSync(`${swapPath}-shm`)) unlinkSync(`${swapPath}-shm`);
    writeFileSync(swapPath, replacementContent, 'utf8');

    await assert.rejects(
      () =>
        swapStore.saveGenomeAblationAtomicCas({
          genomeId: DEFAULT_BASELINE_GENOME_ID,
          ablation: makeValidAblationReportStub({ seed: 'must-not-touch-swapped' }),
        }),
      (err: { code?: string }) => err?.code === 'DB_IDENTITY_MISMATCH',
    );
    assert.equal(
      readFileSync(swapPath, 'utf8'),
      replacementContent,
      '다른 inode로 교체된 파일은 전혀 수정되어서는 안 됩니다.',
    );
  } finally {
    swapStore.close();
  }

  // 3) DB 본체를 symlink로 교체 -> INVALID_DB_PATH 거부
  const symMainPath = join(dir, 'sym-main.sqlite');
  const symTargetPath = join(dir, 'sym-target.sqlite');
  const symStore = new ResearchStore({ researchDbPath: symMainPath, workspaceDbPath: wsPath });
  try {
    writeFileSync(symTargetPath, 'SYMLINK_TARGET_UNTOUCHED', 'utf8');
    unlinkSync(symMainPath);
    if (existsSync(`${symMainPath}-wal`)) unlinkSync(`${symMainPath}-wal`);
    if (existsSync(`${symMainPath}-shm`)) unlinkSync(`${symMainPath}-shm`);
    symlinkSync(symTargetPath, symMainPath);

    await assert.rejects(
      () =>
        symStore.saveGenomeAblationAtomicCas({
          genomeId: DEFAULT_BASELINE_GENOME_ID,
          ablation: makeValidAblationReportStub({ seed: 'must-reject-symlink' }),
        }),
      (err: { code?: string }) => err?.code === 'INVALID_DB_PATH',
    );
    assert.equal(readFileSync(symTargetPath, 'utf8'), 'SYMLINK_TARGET_UNTOUCHED');
  } finally {
    symStore.close();
  }

  // 4) -wal / -shm 사이드카를 symlink로 배치 -> 쓰기 및 콜드 읽기 모두 INVALID_DB_PATH 거부
  for (const suffix of ['-wal', '-shm'] as const) {
    const scPath = join(dir, `sidecar-${suffix.slice(1)}.sqlite`);
    const scTarget = join(dir, `decoy-${suffix.slice(1)}`);
    writeFileSync(scTarget, 'DECOY', 'utf8');

    const scStore = new ResearchStore({ researchDbPath: scPath, workspaceDbPath: wsPath });
    const scSidecarPath = `${scPath}${suffix}`;
    try {
      if (existsSync(scSidecarPath)) unlinkSync(scSidecarPath);
      symlinkSync(scTarget, scSidecarPath);

      await assert.rejects(
        () =>
          scStore.saveGenomeAblationAtomicCas({
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            ablation: makeValidAblationReportStub({ seed: 'must-reject-sidecar-symlink' }),
          }),
        (err: { code?: string }) => err?.code === 'INVALID_DB_PATH',
      );

      assert.throws(
        () =>
          lookupGenomeAblationColdReadOnly({
            researchDbPath: scPath,
            workspaceDbPath: wsPath,
            genomeId: DEFAULT_BASELINE_GENOME_ID,
          }),
        (err: { code?: string }) => err?.code === 'INVALID_DB_PATH',
      );
    } finally {
      if (existsSync(scSidecarPath)) unlinkSync(scSidecarPath);
      scStore.close();
    }
  }

  rmSync(dir, { recursive: true, force: true });
});

test('17. [R3-m1] 풀 포화 시 ablation·promotion·arena 모두 데이터셋/슬라이스 준비 0회 + 503 QUEUE_FULL · 준비 예외 시 permit 누수 0건', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r3-m1-');
  const wsPath = join(dir, 'workspace.sqlite');
  const resPath = join(dir, 'research.sqlite');
  const slowWorkerPath = join(dir, 'slow-m1-worker.mjs');
  writeFileSync(
    slowWorkerPath,
    `import { parentPort, workerData } from 'node:worker_threads';
     const baseStub = ${JSON.stringify(makeValidAblationReportStub())};
     setTimeout(() => {
       parentPort.postMessage({
         ok: true,
         result: { kind: 'ablation', ablation: { ...baseStub, seed: workerData.seed } },
       });
       parentPort.close();
     }, 220);
    `,
    'utf8',
  );

  let ablationPrepareCalls = 0;
  const direct = await startDirectResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: resPath,
    maxConcurrentComputeWorkers: 1,
    maxComputeQueueSize: 0, // 총 수용량 1건
    resolveComputeWorkerUrl: () => pathToFileURL(slowWorkerPath),
    onAblationPrepareSlice: () => {
      ablationPrepareCalls += 1;
    },
  });

  try {
    // 완료 라운드 1건 사전 준비 (promotion 테스트용)
    const run1 = direct.service.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'r3-m1-promo-run',
      mode: 'evolution',
      budgetPreset: 'quick',
    });
    const runDeadline = Date.now() + 20_000;
    while (Date.now() < runDeadline) {
      if (direct.service.store.getRunOrThrow(run1.run.id).state === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(direct.service.store.getRunOrThrow(run1.run.id).state, 'completed');

    // 미산출 게놈 2개 준비
    const g1 = direct.service.store.saveGenome({
      rawGenome: fromLegacyStrategy({
        code: '900001',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 6, slow: 26 },
        origin: 'r3_m1_g1',
      }),
    });
    const g2 = direct.service.store.saveGenome({
      rawGenome: fromLegacyStrategy({
        code: '900001',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 8, slow: 34 },
        origin: 'r3_m1_g2',
      }),
    });

    // 1) g1으로 유일한 슬롯(1/1) 점유
    ablationPrepareCalls = 0;
    const firstPost = await fetch(`${direct.baseUrl}/api/research/ablation/${g1.genomeId}`, {
      method: 'POST',
      headers: POST_HEADERS,
      body: '{}',
    });
    assert.equal(firstPost.status, 202);
    assert.equal(ablationPrepareCalls, 1);

    // 2) 풀 포화 상태에서 g2 ablation POST -> 503 QUEUE_FULL + 슬라이스 준비 추가 호출 0회
    const satAblPost = await fetch(`${direct.baseUrl}/api/research/ablation/${g2.genomeId}`, {
      method: 'POST',
      headers: POST_HEADERS,
      body: '{}',
    });
    assert.equal(satAblPost.status, 503);
    assert.equal(((await satAblPost.json()) as Record<string, any>).code, 'QUEUE_FULL');
    assert.equal(ablationPrepareCalls, 1, '포화 거절 시 ablation 슬라이스 준비는 0회여야 합니다.');

    // 3) 풀 포화 상태에서 promotion -> 503 QUEUE_FULL + 데이터셋 준비 0회
    let promoPrepareCalls = 0;
    await assert.rejects(
      () =>
        evaluateAndCreateCandidate({
          store: direct.service.store,
          getRiskHalted: () => false,
          getWorkspaceDbPath: () => wsPath,
          runId: run1.run.id,
          computePool: direct.service.computePool,
          onPrepareDataset: () => {
            promoPrepareCalls += 1;
          },
        }),
      (err: any) => err?.status === 503 && err?.code === 'QUEUE_FULL',
    );
    assert.equal(promoPrepareCalls, 0, '포화 거절 시 promotion 데이터셋 준비는 0회여야 합니다.');

    // 4) 풀 포화 상태에서 arena start -> 503 QUEUE_FULL + 데이터셋 준비 0회
    let arenaPrepareCalls = 0;
    const probeArena = new ArenaEngine({
      store: direct.service.store,
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => wsPath,
      computePool: direct.service.computePool,
      onPrepareDataset: () => {
        arenaPrepareCalls += 1;
      },
    });
    await assert.rejects(
      () =>
        probeArena.startArena({
          genomeIds: [DEFAULT_BASELINE_GENOME_ID],
          datasetId: 'synthetic-regime-benchmark',
          speedMode: 'batch',
        }),
      (err: any) => err?.status === 503 && err?.code === 'QUEUE_FULL',
    );
    assert.equal(arenaPrepareCalls, 0, '포화 거절 시 arena 데이터셋 준비는 0회여야 합니다.');

    // g1 완료 대기 후 permit 반납 테스트(준비 단계 예외 -> permit 누수 0건)
    await waitForAblationReady((p) => fetch(`${direct.baseUrl}${p}`), g1.genomeId);
    assert.equal(direct.service.computePool.getReservedPermitCount(), 0);

    // 실종목(005930) ablation 422 예외 시 permit 즉시 반납(누수 0건)
    const mismatchGenome = direct.service.store.saveGenome({
      rawGenome: fromLegacyStrategy({
        code: '005930',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 10, slow: 40 },
        origin: 'r3_m1_mismatch',
      }),
    });
    const mismatchRes = await fetch(
      `${direct.baseUrl}/api/research/ablation/${mismatchGenome.genomeId}`,
      { method: 'POST', headers: POST_HEADERS, body: '{}' },
    );
    assert.equal(mismatchRes.status, 422);
    assert.equal(
      direct.service.computePool.getReservedPermitCount(),
      0,
      '준비 단계 422 예외 시 permit 누수가 0건이어야 합니다.',
    );

    // promotion 준비 예외 시 permit 즉시 반납(누수 0건)
    await assert.rejects(
      () =>
        evaluateAndCreateCandidate({
          store: direct.service.store,
          getRiskHalted: () => false,
          getWorkspaceDbPath: () => wsPath,
          runId: run1.run.id,
          computePool: direct.service.computePool,
          onPrepareDataset: () => {
            throw new Error('INJECTED_PREP_FAILURE');
          },
        }),
      /INJECTED_PREP_FAILURE/,
    );
    assert.equal(
      direct.service.computePool.getReservedPermitCount(),
      0,
      'promotion 준비 예외 시 permit 누수가 0건이어야 합니다.',
    );
    await probeArena.dispose();
  } finally {
    await direct.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('18. [R3-m2] onWorkerSpawned 예외 시 즉시 terminate -> SPAWN_FAILED · active=0 · trackedWorkers=0 · 지연 부작용 0회', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r3-m2-spawn-');
  const sideEffectFile = join(dir, 'orphan-side-effect.txt');
  const delayedEffectWorkerPath = join(dir, 'delayed-effect-worker.mjs');
  writeFileSync(
    delayedEffectWorkerPath,
    `import { writeFileSync } from 'node:fs';
     import { parentPort, workerData } from 'node:worker_threads';
     setTimeout(() => {
       writeFileSync(${JSON.stringify(sideEffectFile)}, 'ORPHAN_LEAKED', 'utf8');
       parentPort.postMessage({ ok: true, result: { kind: 'ablation', ablation: { seed: workerData.seed } } });
     }, 80);
    `,
    'utf8',
  );

  const memStore = new ResearchStore({
    researchDbPath: ':memory:',
    workspaceDbPath: ':memory:',
    allowDistinctInMemory: true,
  });
  const baseGenome = memStore.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID).genome;
  memStore.close();
  const synth = loadSyntheticBenchmarkDataset().universe!;

  const pool = new ResearchComputePool({
    maxConcurrentWorkers: 2,
    maxQueueSize: 4,
    resolveComputeWorkerUrl: () => pathToFileURL(delayedEffectWorkerPath),
    onWorkerSpawned: () => {
      throw new Error('INJECTED_ON_SPAWNED_THROW');
    },
  });

  try {
    await assert.rejects(
      () =>
        pool.runAblation({
          genomeId: DEFAULT_BASELINE_GENOME_ID,
          genome: baseGenome,
          universe: sliceUniverseByIndex(synth, 0, 80),
          initialCapital: 100_000_000,
          seed: 'r3-m2-spawn-throw',
          bootstrapB: 10,
          nBudget: 1,
          nCumulative: 1,
          evalStartIndex: 0,
        }),
      (err: any) => err?.status === 500 && err?.code === 'SPAWN_FAILED',
    );

    assert.equal(pool.getActiveCount(), 0, 'onWorkerSpawned 예외 후 active 슬롯은 0이어야 합니다.');
    assert.equal(pool.getTrackedWorkerCount(), 0, 'onWorkerSpawned 예외 후 trackedWorkers는 0이어야 합니다.');

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(
      existsSync(sideEffectFile),
      false,
      '즉시 종료된 워커의 지연 부작용은 0회 실행되어야 합니다.',
    );
  } finally {
    await pool.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// R4 클린처 패치 회귀 테스트 (R4-B1, R4-M1, R4-M2, R4-m1)
// =============================================================================

test('19. [R4-B1] raw openSync/closeSync 0건 및 Linux /proc/locks POSIX 잠금 보존(DELETE 2->2, WAL 1->1) + 타 프로세스 SQLITE_BUSY 차단', async () => {
  // AST 정적 확인: ablation-db.ts는 콜드 읽기 전용이며 raw openSync/closeSync/fstatSync 및 별도 쓰기 재오픈이 0건이어야 함
  const ablationDbSrc = readFileSync(
    resolve(REPO_ROOT, 'server/research/ablation-db.ts'),
    'utf8',
  );
  const ablationAst = parseAst(ablationDbSrc, { lang: 'ts' });
  const forbiddenFsIds = new Set([
    'openSync',
    'closeSync',
    'fstatSync',
    'runVerifiedImmediateWriteTx',
    'saveGenomeAblationAtomicCas',
  ]);
  const foundFsIds: string[] = [];
  const walkIds = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    const obj = node as Record<string, unknown>;
    if (obj.type === 'Identifier' && typeof obj.name === 'string' && forbiddenFsIds.has(obj.name)) {
      foundFsIds.push(obj.name);
    }
    for (const val of Object.values(obj)) {
      if (Array.isArray(val)) {
        for (const item of val) walkIds(item);
      } else if (val && typeof val === 'object') {
        walkIds(val);
      }
    }
  };
  walkIds(ablationAst);
  assert.deepEqual(
    foundFsIds,
    [],
    `ablation-db.ts에 금지 raw FD 또는 별도 쓰기 재오픈 식별자가 없어야 합니다: ${JSON.stringify(foundFsIds)}`,
  );
  assert.equal(
    ablationDbSrc.includes('?mode=rw'),
    false,
    'ablation-db.ts는 별도 ?mode=rw 쓰기 연결을 열지 않아야 합니다.',
  );

  const readLocksForIno = (ino: number): string[] => {
    const raw = readFileSync('/proc/locks', 'utf8');
    return raw
      .split('\n')
      .filter((line) => line.includes(`:${ino} `) && line.includes(` ${process.pid} `));
  };

  for (const mode of ['DELETE', 'WAL'] as const) {
    const dir = makeTmpDir(`gon-stock03-pr2b-r4-b1-${mode.toLowerCase()}-`);
    const wsPath = join(dir, 'workspace.sqlite');
    const dbPath = join(dir, 'research.sqlite');

    let capturedStoreDb: DatabaseSync | null = null;
    const store = createResearchStoreForTesting(
      { researchDbPath: dbPath, workspaceDbPath: wsPath },
      {
        configureDatabase: (db) => {
          capturedStoreDb = db;
        },
      },
    );
    let holder: DatabaseSync | null = null;
    try {
      assert.ok(capturedStoreDb !== null);
      if (mode === 'DELETE') {
        const modeRow = (capturedStoreDb as DatabaseSync)
          .prepare('PRAGMA journal_mode = DELETE')
          .get() as { journal_mode?: string };
        assert.equal(modeRow.journal_mode?.toLowerCase(), 'delete');
      }

      holder = new DatabaseSync(dbPath);
      holder.exec('BEGIN IMMEDIATE;');
      holder
        .prepare('UPDATE research_genomes SET updated_at = ? WHERE genome_id = ?')
        .run(new Date().toISOString(), DEFAULT_BASELINE_GENOME_ID);

      const st = statSync(dbPath);
      const beforeLocks = readLocksForIno(st.ino);
      const expectedCount = mode === 'DELETE' ? 2 : 1;
      assert.equal(
        beforeLocks.length,
        expectedCount,
        `${mode} 모드 BEGIN IMMEDIATE 직후 /proc/locks 잠금 수는 ${expectedCount}건이어야 합니다(실측=${beforeLocks.length}, lines=${JSON.stringify(beforeLocks)}).`,
      );

      // ResearchStore 단일 연결 비차단 CAS 쓰기 호출 -> 503 DB_BUSY 수신
      await assert.rejects(
        () =>
          store.saveGenomeAblationAtomicCas({
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            ablation: makeValidAblationReportStub({ seed: 'should-not-run' }),
            retry: { retryBudgetMs: 40, initialBackoffMs: 10, maxBackoffMs: 20, retryAfterSec: 1 },
          }),
        (err: { status?: number; code?: string }) => err?.status === 503 && err?.code === 'DB_BUSY',
      );

      // 단일 연결 PRAGMA busy_timeout이 0으로 누수되지 않고 기본값(5000ms)으로 원복되었는지 확인
      const restoredTimeout = (capturedStoreDb as DatabaseSync)
        .prepare('PRAGMA busy_timeout')
        .get() as { timeout?: number };
      assert.equal(
        restoredTimeout.timeout,
        5_000,
        `${mode} 모드 DB_BUSY 후에도 단일 연결 PRAGMA busy_timeout은 5000으로 원복되어야 합니다.`,
      );

      // DB_BUSY 반환 직후에도 기존 연결의 본체 POSIX 잠금이 1건도 해제되지 않고 그대로 보존됨
      const afterLocks = readLocksForIno(st.ino);
      assert.equal(
        afterLocks.length,
        beforeLocks.length,
        `${mode} 모드 DB_BUSY 후에도 /proc/locks 잠금 수가 유지되어야 합니다(${beforeLocks.length}->${afterLocks.length}, after=${JSON.stringify(afterLocks)}).`,
      );

      // 타 프로세스가 BEGIN IMMEDIATE를 시도해도 여전히 SQLITE_BUSY로 차단됨을 직접 증명
      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { DatabaseSync } from 'node:sqlite';
           const db = new DatabaseSync(${JSON.stringify(dbPath)});
           db.exec('PRAGMA busy_timeout = 0;');
           try {
             db.exec('BEGIN IMMEDIATE;');
             db.exec('ROLLBACK;');
             console.log('ACQUIRED');
           } catch (err) {
             console.log('LOCKED:' + (err?.errcode ?? '') + ':' + (err?.message ?? String(err)));
           } finally {
             db.close();
           }`,
        ],
        { encoding: 'utf8' },
      );
      assert.equal(probe.status, 0, `타 프로세스 probe 실패: ${probe.stderr}`);
      assert.match(
        probe.stdout.trim(),
        /^LOCKED:(5|6|261|517)?:.*locked/i,
        `${mode} 모드에서 타 프로세스 BEGIN IMMEDIATE가 SQLITE_BUSY로 차단되어야 합니다(stdout=${probe.stdout.trim()}).`,
      );

      holder.exec('ROLLBACK;');
    } finally {
      try {
        holder?.close();
      } catch {
        // 무시
      }
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('20. [R4-M1] ablation POST 202 -> CAS 잠금 재시도 중 mount.close() -> 락 해제 후에도 DB null 및 결과 콜백 0회', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r4-m1-close-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');

  let enteredCasHook!: () => void;
  const enteredCasPromise = new Promise<void>((resolveFn) => {
    enteredCasHook = resolveFn;
  });
  let casResultCallbacks = 0;

  const srv = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
    eagerInit: true,
    dbWriteRetry: {
      retryBudgetMs: 1_500,
      initialBackoffMs: 15,
      maxBackoffMs: 40,
      retryAfterSec: 1,
    },
    beforeAblationCasCommit: () => {
      enteredCasHook();
    },
    onAblationCasResult: () => {
      casResultCallbacks += 1;
    },
  });

  const blocker = new DatabaseSync(dbPath);
  try {
    const svc = srv.mount.getService();
    const targetGenome = svc.store
      .listGenomes({ limit: 20 })
      .find((g) => g.ablation === null);
    assert.ok(targetGenome, 'ablation이 비어 있는 게놈이 필요합니다.');

    // 외부 연결이 BEGIN IMMEDIATE 쓰기 잠금을 선점
    blocker.exec('BEGIN IMMEDIATE;');
    blocker
      .prepare('UPDATE research_genomes SET updated_at = ? WHERE genome_id = ?')
      .run(new Date().toISOString(), targetGenome.genomeId);

    const postRes = await fetch(`${srv.baseUrl}/api/research/ablation/${targetGenome.genomeId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Workbench': 'local',
      },
      body: JSON.stringify({}),
    });
    assert.equal(postRes.status, 202);

    // 워커 계산이 끝나 CAS 저장 훅에 진입하고 잠금 백오프 재시도에 들어갈 때까지 대기
    await enteredCasPromise;
    await new Promise((r) => setTimeout(r, 60));

    // 잠금 재시도 대기 중 mount.close() 실행 -> 즉시 백오프 중단 및 저장 루프 종료 대기 후 반환
    const closeStart = Date.now();
    await srv.close();
    const closeElapsedMs = Date.now() - closeStart;
    assert.ok(
      closeElapsedMs < 800,
      `mount.close()는 재시도 예산(1500ms)을 기다리지 않고 abort로 즉시 종료되어야 합니다(실측=${closeElapsedMs}ms).`,
    );

    // 락 해제 후 충분히 대기해도 이미 닫힌 서비스의 커밋/결과 콜백이 절대 실행되지 않아야 함
    blocker.exec('ROLLBACK;');
    blocker.close();
    await new Promise((r) => setTimeout(r, 180));

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyDb
        .prepare('SELECT ablation_json FROM research_genomes WHERE genome_id = ?')
        .get(targetGenome.genomeId) as { ablation_json: string | null } | undefined;
      assert.equal(
        row?.ablation_json ?? null,
        null,
        'mount.close() 이후에는 락이 풀려도 CAS 커밋이 절대 실행되지 않아야 합니다.',
      );
    } finally {
      verifyDb.close();
    }
    assert.equal(
      casResultCallbacks,
      0,
      'mount.close() 이후에는 onAblationCasResult 콜백도 0회여야 합니다.',
    );
  } finally {
    try {
      blocker.close();
    } catch {
      // 이미 닫힘
    }
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('21. [R4-M2] immutable=1 읽기 중 writer 커밋·체크포인트·종료 fallback 재판정 -> 최신값 반환·사이드카 0개·0555 정상·3회 연속 변경 시 503 Retry-After', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r4-m2-immutable-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbDir = join(dir, 'db-dir');
  const dbPath = join(dbDir, 'research.sqlite');

  const initStore = new ResearchStore({
    researchDbPath: dbPath,
    workspaceDbPath: wsPath,
  });
  const targetGenome = initStore.listGenomes({ limit: 3 })[0]!;
  initStore.saveGenomeAblation(
    targetGenome.genomeId,
    makeValidAblationReportStub({
      seed: 'r4-m2-v1',
      bootstrapB: 50,
      avgBlockLength: 5,
    }),
  );
  initStore.close();

  assert.deepEqual(readdirSync(dbDir).sort(), ['research.sqlite']);

  const commitCheckpointAndClose = (seedTag: string): void => {
    const w = new DatabaseSync(dbPath);
    try {
      w.prepare('UPDATE research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?').run(
        JSON.stringify(
          makeValidAblationReportStub({
            seed: seedTag,
            bootstrapB: 50,
            avgBlockLength: 5,
          }),
        ),
        new Date().toISOString(),
        targetGenome.genomeId,
      );
      w.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      w.close();
    }
  };

  // 1) 1차 immutable 읽기 직후 writer가 커밋·체크포인트·종료해 본체만 남김 -> 2차 immutable 재시도로 최신값 반환 & 사이드카 0개
  let attemptCountA = 0;
  const srvA = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
    afterColdAblationImmutableRead: (attempt) => {
      attemptCountA = attempt;
      if (attempt === 1) {
        commitCheckpointAndClose('r4-m2-v2-checkpointed');
      }
    },
  });
  try {
    const res = await fetch(`${srvA.baseUrl}/api/research/ablation/${targetGenome.genomeId}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, any>;
    assert.equal(body.ablation.seed, 'r4-m2-v2-checkpointed');
    assert.equal(attemptCountA, 2, '1차 변경 감지 후 2차 immutable 재시도에서 안정 수렴해야 합니다.');
    assert.deepEqual(
      readdirSync(dbDir).sort(),
      ['research.sqlite'],
      '본체만 남은 상태의 fallback 후에도 -wal/-shm 사이드카가 0개여야 합니다.',
    );
  } finally {
    await srvA.close();
  }

  // 2) 0555 읽기 전용 디렉터리에서도 정상 조회 및 사이드카 0개
  chmodSync(dbDir, 0o555);
  const srvRo = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
  });
  try {
    const resRo = await fetch(`${srvRo.baseUrl}/api/research/ablation/${targetGenome.genomeId}`);
    assert.equal(resRo.status, 200);
    const bodyRo = (await resRo.json()) as Record<string, any>;
    assert.equal(bodyRo.ablation.seed, 'r4-m2-v2-checkpointed');
    assert.deepEqual(readdirSync(dbDir).sort(), ['research.sqlite']);
  } finally {
    await srvRo.close();
    chmodSync(dbDir, 0o755);
  }

  // 3) 3회 연속 writer 커밋·체크포인트·종료 시 사이드카 0개 유지 + 503 DB_SNAPSHOT_UNSTABLE + Retry-After
  let attemptCountC = 0;
  const srvC = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
    afterColdAblationImmutableRead: (attempt) => {
      attemptCountC = attempt;
      commitCheckpointAndClose(`r4-m2-churn-${attempt}`);
    },
  });
  try {
    const res503 = await fetch(`${srvC.baseUrl}/api/research/ablation/${targetGenome.genomeId}`);
    assert.equal(res503.status, 503);
    assert.ok(
      Number(res503.headers.get('retry-after')) >= 1,
      '503 응답에 Retry-After 헤더(>=1)가 포함되어야 합니다.',
    );
    const body503 = (await res503.json()) as Record<string, any>;
    assert.equal(body503.code, 'DB_SNAPSHOT_UNSTABLE');
    assert.equal(attemptCountC, 3);
    assert.deepEqual(
      readdirSync(dbDir).sort(),
      ['research.sqlite'],
      '3회 연속 변경 503 반환 후에도 -wal/-shm 사이드카가 0개여야 합니다.',
    );
  } finally {
    await srvC.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('22. [R4-m1] 별도 핸들 없는 독립 Node 프로세스에서 40ms 락 대기 저장 await -> exit 0 + 정상 커밋', async () => {
  const dir = makeTmpDir('gon-stock03-pr2b-r4-m1-standalone-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');
  const lockFlagPath = join(dir, 'lock-ready.flag');

  const researchStoreUrl = pathToFileURL(
    resolve(REPO_ROOT, 'server/research/research-store.ts'),
  ).href;

  const holderRef: { db: DatabaseSync | null } = { db: null };
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const childScript = `
      import { existsSync } from 'node:fs';
      import { DEFAULT_BASELINE_GENOME_ID, ResearchStore } from ${JSON.stringify(researchStoreUrl)};
      const store = new ResearchStore({
        researchDbPath: ${JSON.stringify(dbPath)},
        workspaceDbPath: ${JSON.stringify(wsPath)},
      });
      process.stdout.write('STORE_READY\\n');
      while (!existsSync(${JSON.stringify(lockFlagPath)})) {
        await new Promise((r) => setTimeout(r, 5));
      }
      process.stdout.write('CHILD_READY\\n');
      const startedAt = Date.now();
      const res = await store.saveGenomeAblationAtomicCas({
        genomeId: DEFAULT_BASELINE_GENOME_ID,
        ablation: ${JSON.stringify(makeValidAblationReportStub({ seed: 'committed-from-standalone' }))},
        retry: { retryBudgetMs: 1500, initialBackoffMs: 15, maxBackoffMs: 40, retryAfterSec: 1 },
      });
      store.close();
      process.stdout.write((res.persisted ? 'COMMITTED_OK' : 'NOT_PERSISTED') + ':' + (Date.now() - startedAt) + '\\n');
    `;

    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let lockAcquired = false;
    let releaseScheduled = false;
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (!lockAcquired && stdout.includes('STORE_READY')) {
        lockAcquired = true;
        holderRef.db = new DatabaseSync(dbPath);
        holderRef.db.exec('BEGIN IMMEDIATE;');
        holderRef.db
          .prepare('UPDATE research_genomes SET updated_at = ? WHERE genome_id = ?')
          .run(new Date().toISOString(), DEFAULT_BASELINE_GENOME_ID);
        writeFileSync(lockFlagPath, '1', 'utf8');
      }
      if (!releaseScheduled && stdout.includes('CHILD_READY')) {
        releaseScheduled = true;
        // 자식이 별도 핸들 없이 첫 BEGIN IMMEDIATE에서 SQLITE_BUSY 백오프 타이머에 진입한 뒤 40ms 후 락 해제
        releaseTimer = setTimeout(() => {
          try {
            holderRef.db?.exec('ROLLBACK;');
          } catch {
            // 무시
          }
          try {
            holderRef.db?.close();
          } catch {
            // 무시
          }
          holderRef.db = null;
        }, 40);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const [exitCode, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null];
    assert.equal(signal, null);
    assert.equal(
      exitCode,
      0,
      `독립 프로세스가 exit 13으로 조기 종료되지 않고 exit 0으로 완료해야 합니다(code=${exitCode}, stderr=${stderr}).`,
    );
    const lines = stdout.trim().split('\n');
    assert.equal(lines[0], 'STORE_READY');
    assert.equal(lines[1], 'CHILD_READY');
    assert.match(lines[2] ?? '', /^COMMITTED_OK:\d+$/);
    const elapsedMs = Number((lines[2] ?? '').split(':')[1]);
    assert.ok(
      elapsedMs >= 30,
      `독립 프로세스가 40ms 락 대기를 실제로 거쳐야 합니다(실측=${elapsedMs}ms).`,
    );
    assert.doesNotMatch(stderr, /unsettled top-level await/i);

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyDb
        .prepare('SELECT ablation_json FROM research_genomes WHERE genome_id = ?')
        .get(DEFAULT_BASELINE_GENOME_ID) as { ablation_json: string | null };
      assert.ok(row.ablation_json !== null);
      const parsed = JSON.parse(row.ablation_json) as { seed?: string };
      assert.equal(parsed.seed, 'committed-from-standalone');
    } finally {
      verifyDb.close();
    }
  } finally {
    if (releaseTimer) clearTimeout(releaseTimer);
    try {
      holderRef.db?.close();
    } catch {
      // 이미 닫힘
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('23. [#358 단일 연결 통합] store.close() 직접 호출 시 백오프 즉시 중단(SERVICE_CLOSING) 및 insertCandidateIfTrialsMatch 단일 연결 계약(drift·dev/ino·busy_timeout 복원) 검증', async () => {
  const dir = makeTmpDir('gon-stock03-issue-358-single-conn-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');

  let capturedDb: DatabaseSync | null = null;
  const store = createResearchStoreForTesting(
    { researchDbPath: dbPath, workspaceDbPath: wsPath },
    {
      configureDatabase: (db) => {
        capturedDb = db;
      },
    },
  );
  const blocker = new DatabaseSync(dbPath);

  try {
    // 1) insertCandidateIfTrialsMatch: drift 감지 시 ROLLBACK 및 busy_timeout=5000 원복
    const { run: baseRun } = store.createOrReplayRun({
      idempotencyKey: null,
      requestHash: 'issue-358-single-conn-req-hash',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'issue-358-dataset-sha',
      seed: 'issue-358-seed',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: DEFAULT_BASELINE_GENOME_ID,
      lineageId: 'lin-seed-baseline',
      config: {},
    });
    const fakeCandidate = {
      id: 'cand-issue-358-drift-check',
      runId: baseRun.id,
      genomeId: DEFAULT_BASELINE_GENOME_ID,
      artifactHash: 'artifact-hash-issue-358',
      eligible: false,
      recommendedStage: 'research' as const,
      primaryReason: 'SYNTHETIC_NOT_PROMOTABLE' as const,
      reasons: ['SYNTHETIC_NOT_PROMOTABLE' as const],
      compatibleContractDto: null,
      evidence: {},
      createdAt: new Date().toISOString(),
    };

    const driftRes = await store.insertCandidateIfTrialsMatch({
      candidate: fakeCandidate,
      nBudget: 1,
      expectedEffectiveNCumulative: 99,
      retry: { retryBudgetMs: 200 },
    });
    assert.equal(driftRes.kind, 'drift');
    assert.equal(driftRes.lockedTotalTrials, 0);
    assert.equal(store.getCandidate(fakeCandidate.id), null, 'drift 시 candidate가 커밋되지 않아야 합니다.');
    assert.equal(
      ((capturedDb as unknown as DatabaseSync).prepare('PRAGMA busy_timeout').get() as { timeout?: number })
        .timeout,
      5_000,
    );

    // 2) 외부 AbortSignal 없이도 store.close() 호출 시 백오프 대기가 즉시 SERVICE_CLOSING으로 중단됨
    blocker.exec('BEGIN IMMEDIATE;');
    blocker
      .prepare('UPDATE research_genomes SET updated_at = ? WHERE genome_id = ?')
      .run(new Date().toISOString(), DEFAULT_BASELINE_GENOME_ID);

    const startedAt = Date.now();
    const pendingCas = store.saveGenomeAblationAtomicCas({
      genomeId: DEFAULT_BASELINE_GENOME_ID,
      ablation: makeValidAblationReportStub({ seed: 'must-abort-on-store-close' }),
      retry: { retryBudgetMs: 2_000, initialBackoffMs: 20, maxBackoffMs: 40, retryAfterSec: 1 },
    });
    await new Promise((r) => setTimeout(r, 45));
    store.close();

    await assert.rejects(
      () => pendingCas,
      (err: { status?: number; code?: string }) =>
        err?.status === 503 && err?.code === 'SERVICE_CLOSING',
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(
      elapsedMs < 800,
      `store.close()는 2000ms 재시도 예산을 기다리지 않고 즉시 중단해야 합니다(실측=${elapsedMs}ms).`,
    );

    blocker.exec('ROLLBACK;');
    blocker.close();

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyDb
        .prepare('SELECT ablation_json FROM research_genomes WHERE genome_id = ?')
        .get(DEFAULT_BASELINE_GENOME_ID) as { ablation_json: string | null } | undefined;
      assert.equal(row?.ablation_json ?? null, null);
    } finally {
      verifyDb.close();
    }
  } finally {
    try {
      blocker.close();
    } catch {
      // 이미 닫힘
    }
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('24. [#377 Minor-A] 파일 DB 생성자 captureDbFileIdentity null 레이스 fail-closed(핸들 누수 0) · dbIdentity null 우회 차단 · 신규/메모리 DB 정상 기동', async () => {
  const dir = makeTmpDir('gon-stock03-issue-377-minor-a-');
  const wsPath = join(dir, 'workspace.sqlite');
  const freshPath = join(dir, 'nested', 'fresh-research.sqlite');
  const unlinkRacePath = join(dir, 'unlink-race.sqlite');
  const symlinkRacePath = join(dir, 'symlink-race.sqlite');
  const symlinkTargetPath = join(dir, 'symlink-target.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  let freshStore: ResearchStore | null = null;
  let memStore: ResearchStore | null = null;
  try {
    // 1) 아직 디스크에 없는 정상 신규 파일 DB 기동 및 dev/ino 캡처 유지
    assert.equal(existsSync(freshPath), false);
    freshStore = new ResearchStore({
      researchDbPath: freshPath,
      workspaceDbPath: wsPath,
    });
    const freshStat = statSync(freshPath);
    const freshIdentity = freshStore.getDbFileIdentity();
    assert.ok(freshIdentity !== null, '신규 파일 DB는 초기화 후 기준 식별자를 가져야 합니다.');
    assert.equal(freshIdentity.absPath, resolve(freshPath));
    assert.equal(freshIdentity.dev, freshStat.dev);
    assert.equal(freshIdentity.ino, freshStat.ino);

    const freshCas = await freshStore.saveGenomeAblationAtomicCas({
      genomeId: DEFAULT_BASELINE_GENOME_ID,
      ablation: makeValidAblationReportStub({ seed: 'minor-a-fresh-ok' }),
    });
    assert.equal(freshCas.persisted, true);

    // 2) :memory: 인메모리 DB는 dbIdentity === null로 정상 기동·저장 유지
    memStore = new ResearchStore({
      researchDbPath: ':memory:',
      workspaceDbPath: wsPath,
    });
    assert.equal(memStore.getDbFileIdentity(), null);
    const memCas = await memStore.saveGenomeAblationAtomicCas({
      genomeId: DEFAULT_BASELINE_GENOME_ID,
      ablation: makeValidAblationReportStub({ seed: 'minor-a-memory-ok' }),
    });
    assert.equal(memCas.persisted, true);

    // 3) 생성자 중 unlink 레이스 -> DB_IDENTITY_MISMATCH fail-closed + 열린 DatabaseSync 핸들 즉시 close()
    //    (initSchema WAL 전환 직후 recoverInterruptedRunsOnBoot의 now() 콜백에서 unlink하여 captureDbFileIdentity(null) 경로를 정확히 도달)
    let leakedUnlinkDb: DatabaseSync | null = null;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: unlinkRacePath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
            now: () => {
              if (existsSync(unlinkRacePath)) {
                unlinkSync(unlinkRacePath);
              }
              return Date.now();
            },
          },
          {
            configureDatabase: (db) => {
              leakedUnlinkDb = db;
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'DB_IDENTITY_MISMATCH',
    );
    assert.ok(leakedUnlinkDb !== null, 'configureDatabase 훅에서 DatabaseSync 핸들이 캡처되어야 합니다.');
    assert.throws(
      () => (leakedUnlinkDb as DatabaseSync).prepare('SELECT 1').get(),
      '생성자 fail-closed 거부 시 열린 DatabaseSync 핸들이 누수 없이 닫혀야 합니다.',
    );

    // 4) 생성자 중 symlink 교체 레이스 -> DB_IDENTITY_MISMATCH fail-closed + 핸들 즉시 close()
    writeFileSync(symlinkTargetPath, 'DECOY_TARGET', 'utf8');
    let leakedSymDb: DatabaseSync | null = null;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: symlinkRacePath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
            now: () => {
              if (existsSync(symlinkRacePath)) {
                unlinkSync(symlinkRacePath);
                symlinkSync(symlinkTargetPath, symlinkRacePath);
              }
              return Date.now();
            },
          },
          {
            configureDatabase: (db) => {
              leakedSymDb = db;
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'DB_IDENTITY_MISMATCH',
    );
    assert.ok(leakedSymDb !== null);
    assert.throws(() => (leakedSymDb as DatabaseSync).prepare('SELECT 1').get());

    // 5) 런타임 우회 방어: 파일 기반 스토어에서 expectedIdentity: null 명시 또는 내부 dbIdentity === null 상태 거부
    const secondGenome = freshStore
      .listGenomes({ limit: 10 })
      .find((g) => g.genomeId !== DEFAULT_BASELINE_GENOME_ID && g.ablation === null);
    assert.ok(secondGenome, 'ablation이 비어 있는 보조 시드 게놈이 필요합니다.');

    await assert.rejects(
      () =>
        freshStore!.saveGenomeAblationAtomicCas({
          genomeId: secondGenome.genomeId,
          ablation: makeValidAblationReportStub({ seed: 'must-reject-explicit-null-id' }),
          expectedIdentity: null,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'DB_IDENTITY_MISMATCH',
    );

    Object.assign(freshStore, { dbIdentity: null });
    assert.equal(freshStore.getDbFileIdentity(), null);
    await assert.rejects(
      () =>
        freshStore!.saveGenomeAblationAtomicCas({
          genomeId: secondGenome.genomeId,
          ablation: makeValidAblationReportStub({ seed: 'must-reject-internal-null-id' }),
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'DB_IDENTITY_MISMATCH',
    );

    const { run } = freshStore.createOrReplayRun({
      idempotencyKey: null,
      requestHash: 'minor-a-null-identity-cand-req',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'minor-a-dataset-sha',
      seed: 'minor-a-seed',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: DEFAULT_BASELINE_GENOME_ID,
      lineageId: 'lin-seed-baseline',
      config: {},
    });
    await assert.rejects(
      () =>
        freshStore!.insertCandidateIfTrialsMatch({
          candidate: {
            id: 'cand-minor-a-must-reject',
            runId: run.id,
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            artifactHash: 'artifact-minor-a',
            eligible: false,
            recommendedStage: 'research',
            primaryReason: 'SYNTHETIC_NOT_PROMOTABLE',
            reasons: ['SYNTHETIC_NOT_PROMOTABLE'],
            compatibleContractDto: null,
            evidence: {},
            createdAt: new Date().toISOString(),
          },
          nBudget: 1,
          expectedEffectiveNCumulative: 1,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'DB_IDENTITY_MISMATCH',
    );
    assert.equal(freshStore.getGenome(secondGenome.genomeId)?.ablation, null);
    assert.equal(freshStore.getCandidate('cand-minor-a-must-reject'), null);
  } finally {
    freshStore?.close();
    memStore?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('25. [#377 Minor-B] 대문자 레거시 DDL(RESEARCH_GENOMES/ABLATION_JSON) 콜드 immutable=1(0555·사이드카 0) · 웜 GET · CAS 패배 existingAblation 일치 검증', async () => {
  const dir = makeTmpDir('gon-stock03-issue-377-minor-b-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbDir = join(dir, 'upper-db');
  const dbPath = join(dbDir, 'research.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(emptySeedsDir, { recursive: true });

  const filledGenomeId = 'genome-upper-filled-001';
  const emptyGenomeId = 'genome-upper-empty-002';
  const expectedAblation = makeValidAblationReportStub({
    seed: 'upper-existing-v1',
    bootstrapB: 50,
    avgBlockLength: 5,
  });
  const expectedGuardrailEvidence = [{ ruleId: 'gr-upper-01', passed: true }];
  const nowIso = '2026-12-07T03:00:00.000Z';

  // PR #363 호환 대문자 레거시 15컬럼 RESEARCH_GENOMES / ABLATION_JSON 픽스처 생성(WAL 체크포인트 완료 → 사이드카 0)
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb.exec('PRAGMA journal_mode = WAL;');
    rawDb.exec(`
      CREATE TABLE RESEARCH_GENOMES (
        GENOME_ID PRIMARY KEY,
        PARENT_GENOME_ID TEXT,
        LINEAGE_ID TEXT NOT NULL,
        STAGE TEXT NOT NULL CHECK(STAGE IN ('research','arena','candidate','paper_probation')),
        FAMILY TEXT NOT NULL,
        UNCONSTRAINED INTEGER NOT NULL CHECK(UNCONSTRAINED IN (0, 1)),
        GENOME_JSON TEXT NOT NULL,
        LATEST_METRICS_JSON TEXT,
        ABLATION_JSON TEXT,
        GUARDRAIL_EVIDENCE_JSON TEXT,
        WFO_JSON TEXT,
        CPCV_JSON TEXT,
        STRESS_JSON TEXT,
        CREATED_AT TEXT NOT NULL,
        UPDATED_AT TEXT NOT NULL
      );
    `);
    const ins = rawDb.prepare(`
      INSERT INTO RESEARCH_GENOMES (
        GENOME_ID, PARENT_GENOME_ID, LINEAGE_ID, STAGE, FAMILY, UNCONSTRAINED,
        GENOME_JSON, ABLATION_JSON, GUARDRAIL_EVIDENCE_JSON, CREATED_AT, UPDATED_AT
      ) VALUES (?, NULL, 'lin-upper', 'research', 'single_rule', 1, ?, ?, ?, ?, ?)
    `);
    ins.run(
      filledGenomeId,
      JSON.stringify({ version: '1.0', id: filledGenomeId, family: 'single_rule' }),
      JSON.stringify(expectedAblation),
      JSON.stringify(expectedGuardrailEvidence),
      nowIso,
      nowIso,
    );
    ins.run(
      emptyGenomeId,
      JSON.stringify({ version: '1.0', id: emptyGenomeId, family: 'single_rule' }),
      null,
      null,
      nowIso,
      nowIso,
    );
    rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    rawDb.close();
  }
  assert.deepEqual(readdirSync(dbDir).sort(), ['research.sqlite']);

  try {
    // 1) 콜드 스타트 ?immutable=1 GET (0555 읽기 전용 디렉터리 · 사이드카 0개)
    chmodSync(dbDir, 0o555);
    const coldSrv = await startLazyResearchMountServer({
      workspaceDbPath: wsPath,
      researchDbPath: dbPath,
      seedsDir: emptySeedsDir,
    });
    let coldBody: {
      genomeId: string;
      ablation: unknown;
      guardrailEvidence: unknown;
    };
    try {
      const filledRes = await fetch(`${coldSrv.baseUrl}/api/research/ablation/${filledGenomeId}`);
      assert.equal(filledRes.status, 200, '대문자 RESEARCH_GENOMES/ABLATION_JSON 콜드 GET은 200이어야 합니다.');
      coldBody = (await filledRes.json()) as {
        genomeId: string;
        ablation: unknown;
        guardrailEvidence: unknown;
      };
      assert.equal(coldBody.genomeId, filledGenomeId);
      assert.deepEqual(coldBody.ablation, expectedAblation);
      assert.deepEqual(coldBody.guardrailEvidence, expectedGuardrailEvidence);

      const emptyRes = await fetch(`${coldSrv.baseUrl}/api/research/ablation/${emptyGenomeId}`);
      assert.equal(emptyRes.status, 404);
      const emptyBody = (await emptyRes.json()) as { code?: string; status?: string };
      assert.equal(emptyBody.code, 'ABLATION_NOT_COMPUTED');
      assert.equal(emptyBody.status, 'idle');

      assert.deepEqual(
        readdirSync(dbDir).sort(),
        ['research.sqlite'],
        '0555 콜드 조회 후 -wal/-shm/-journal 사이드카가 0개여야 합니다.',
      );
    } finally {
      await coldSrv.close();
      chmodSync(dbDir, 0o755);
    }

    // 2) 웜 GET + 대문자 DDL 철자 보존 + CAS 패배 existingAblation 일치 검증
    const warmSrv = await startDirectResearchMountServer({
      workspaceDbPath: wsPath,
      researchDbPath: dbPath,
      seedsDir: emptySeedsDir,
    });
    try {
      const warmRes = await fetch(`${warmSrv.baseUrl}/api/research/ablation/${filledGenomeId}`);
      assert.equal(warmRes.status, 200);
      const warmBody = (await warmRes.json()) as {
        genomeId: string;
        ablation: unknown;
        guardrailEvidence: unknown;
      };
      assert.deepEqual(warmBody, coldBody, '콜드 GET과 웜 GET 응답이 완전히 일치해야 합니다.');

      const casLoss = await warmSrv.service.store.saveGenomeAblationAtomicCas({
        genomeId: filledGenomeId,
        ablation: makeValidAblationReportStub({ seed: 'challenger-must-not-overwrite' }),
      });
      assert.equal(casLoss.persisted, false);
      assert.deepEqual(
        casLoss.existingAblation,
        expectedAblation,
        '대문자 ABLATION_JSON 행의 CAS 패배 시 existingAblation이 null이 아니라 기존 파싱 객체여야 합니다.',
      );

      // 비어 있던 대문자 행에 1차 CAS 성공 -> 2차 CAS 패배 시 1차 객체 반환
      const firstPayload = makeValidAblationReportStub({ seed: 'upper-empty-first' });
      const firstCas = await warmSrv.service.store.saveGenomeAblationAtomicCas({
        genomeId: emptyGenomeId,
        ablation: firstPayload,
      });
      assert.equal(firstCas.persisted, true);
      assert.equal(firstCas.existingAblation, null);

      const secondCas = await warmSrv.service.store.saveGenomeAblationAtomicCas({
        genomeId: emptyGenomeId,
        ablation: makeValidAblationReportStub({ seed: 'upper-empty-second' }),
      });
      assert.equal(secondCas.persisted, false);
      assert.deepEqual(secondCas.existingAblation, firstPayload);
    } finally {
      await warmSrv.close();
    }

    // 3) 원본 대문자 테이블/컬럼 철자 유지 + 최소 혼합 대소문자 픽스처 및 필수 컬럼 누락 fail-closed 확인
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const master = checkDb
        .prepare(
          "SELECT name AS name FROM main.sqlite_master WHERE type = 'table' AND name = 'research_genomes' COLLATE NOCASE",
        )
        .get() as { name?: string };
      assert.equal(master.name, 'RESEARCH_GENOMES');
      const cols = checkDb.prepare('PRAGMA main.table_info("RESEARCH_GENOMES")').all() as Array<{
        name: string;
      }>;
      assert.ok(cols.some((c) => c.name === 'ABLATION_JSON'));
    } finally {
      checkDb.close();
    }

    const mixedMinPayload = makeValidAblationReportStub({ seed: 'mixed-min-ok' });
    const minimalPath = join(dir, 'minimal-mixed.sqlite');
    const minDb = new DatabaseSync(minimalPath);
    try {
      minDb.exec('CREATE TABLE Research_Genomes (Genome_Id TEXT PRIMARY KEY, Ablation_Json TEXT);');
      minDb
        .prepare('INSERT INTO Research_Genomes (Genome_Id, Ablation_Json) VALUES (?, ?)')
        .run('g-min', JSON.stringify(mixedMinPayload));
    } finally {
      minDb.close();
    }
    const minLookup = lookupGenomeAblationColdReadOnly({
      researchDbPath: minimalPath,
      workspaceDbPath: wsPath,
      genomeId: 'g-min',
      seedsDir: emptySeedsDir,
    });
    assert.equal(minLookup.found, true);
    if (minLookup.found) {
      assert.deepEqual(minLookup.ablation, mixedMinPayload);
      assert.deepEqual(minLookup.guardrailEvidence, []);
    }

    const missingColPath = join(dir, 'missing-ablation-col.sqlite');
    const mcDb = new DatabaseSync(missingColPath);
    try {
      mcDb.exec('CREATE TABLE RESEARCH_GENOMES (GENOME_ID TEXT PRIMARY KEY, OTHER_COL TEXT);');
    } finally {
      mcDb.close();
    }
    assert.throws(
      () =>
        lookupGenomeAblationColdReadOnly({
          researchDbPath: missingColPath,
          workspaceDbPath: wsPath,
          genomeId: 'g-mc',
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA',
    );
  } finally {
    try {
      chmodSync(dbDir, 0o755);
    } catch {
      // 이미 복구됨
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('26. [#377 Minor-C] saveGenomeAblationAtomicCas 비객체·null·원시값·배열·비순수 인스턴스·toJSON(null) 입력 거부 후 정상 CAS 저장 성공', async () => {
  const dir = makeTmpDir('gon-stock03-issue-377-minor-c-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');

  let capturedDb: DatabaseSync | null = null;
  const store = createResearchStoreForTesting(
    { researchDbPath: dbPath, workspaceDbPath: wsPath },
    {
      configureDatabase: (db) => {
        capturedDb = db;
      },
    },
  );
  try {
    class NonPlainAblation {
      readonly seed = 'class-instance';
    }
    const nonPlainInputs: ReadonlyArray<{ label: string; value: unknown }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'string', value: 'str' },
      { label: 'number', value: 123 },
      { label: 'boolean', value: false },
      { label: 'array', value: [] },
      { label: 'Date', value: new Date('2026-12-07T00:00:00.000Z') },
      { label: 'Map', value: new Map([['seed', 'x']]) },
      { label: 'class-instance', value: new NonPlainAblation() },
    ];

    let beforeHookCalls = 0;
    for (const item of nonPlainInputs) {
      await assert.rejects(
        () =>
          store.saveGenomeAblationAtomicCas({
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            ablation: item.value as AblationReport,
            beforeCommitHook: () => {
              beforeHookCalls += 1;
            },
          }),
        (err: unknown) =>
          err instanceof Error &&
          err instanceof ResearchHttpError &&
          err.status === 400 &&
          err.code === 'INVALID_INPUT',
        `비순수/비객체 입력(${item.label})은 즉시 거부되어야 합니다.`,
      );
    }
    assert.equal(
      beforeHookCalls,
      0,
      '비순수 입력은 beforeCommitHook·busy_timeout·트랜잭션·JSON.stringify 이전에 거부되어야 합니다.',
    );

    // plain object라도 toJSON()이 null/원시값/배열을 반환해 문자열 'null'을 커밋하려는 시도 차단
    for (const tricky of [
      { toJSON: () => null },
      { toJSON: () => 'null' },
      { toJSON: () => [1, 2, 3] },
    ]) {
      await assert.rejects(
        () =>
          store.saveGenomeAblationAtomicCas({
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            ablation: tricky as unknown as AblationReport,
          }),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
      );
    }

    assert.equal(
      ((capturedDb as unknown as DatabaseSync).prepare('PRAGMA busy_timeout').get() as { timeout?: number })
        .timeout,
      5_000,
    );

    // DB 내 ablation_json이 문자열 'null'이 아닌 SQL NULL로 보존되었는지 직접 확인
    const preRow = (capturedDb as unknown as DatabaseSync)
      .prepare(
        'SELECT ablation_json AS ablation_json, typeof(ablation_json) AS col_type FROM research_genomes WHERE genome_id = ?',
      )
      .get(DEFAULT_BASELINE_GENOME_ID) as { ablation_json: unknown; col_type: string };
    assert.equal(preRow.ablation_json, null);
    assert.equal(preRow.col_type, 'null');

    // 직후 정상 plain object로 CAS 저장 성공 검증
    const validAblation = makeValidAblationReportStub({
      seed: 'minor-c-valid-plain',
      bootstrapB: 50,
      avgBlockLength: 5,
    });
    const casOk = await store.saveGenomeAblationAtomicCas({
      genomeId: DEFAULT_BASELINE_GENOME_ID,
      ablation: validAblation,
    });
    assert.equal(casOk.persisted, true);
    assert.equal(casOk.existingAblation, null);
    assert.deepEqual(store.getGenome(DEFAULT_BASELINE_GENOME_ID)?.ablation, validAblation);

    // null 프로토타입 순수 객체(Object.create(null))도 isPlainObject 규약에 따라 정상 저장 허용
    const secondGenome = store
      .listGenomes({ limit: 10 })
      .find((g) => g.genomeId !== DEFAULT_BASELINE_GENOME_ID && g.ablation === null);
    assert.ok(secondGenome);
    const nullProtoExpected = makeValidAblationReportStub({ seed: 'minor-c-null-proto' });
    const nullProtoObj = Object.assign(
      Object.create(null) as Record<string, unknown>,
      nullProtoExpected,
    );
    const nullProtoCas = await store.saveGenomeAblationAtomicCas({
      genomeId: secondGenome.genomeId,
      ablation: nullProtoObj as unknown as AblationReport,
    });
    assert.equal(nullProtoCas.persisted, true);
    assert.deepEqual(store.getGenome(secondGenome.genomeId)?.ablation, nullProtoExpected);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('27. [#380-1] 외부 훼손/비객체 ablation_json 조회 시 콜드(0555 immutable=1 · 사이드카 0) ↔ 웜 ↔ CAS 패배 3경로 대칭 정규화 검증', async () => {
  const dir = makeTmpDir('gon-stock03-issue-380-1-corrupt-symmetry-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbDir = join(dir, 'corrupt-db');
  const dbPath = join(dbDir, 'research.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(emptySeedsDir, { recursive: true });

  const malformedCases: ReadonlyArray<{ readonly id: string; readonly rawJson: string }> = [
    { id: 'genome-corrupt-broken-01', rawJson: '{broken' },
    { id: 'genome-corrupt-array-02', rawJson: '[1,2]' },
    { id: 'genome-corrupt-nullstr-03', rawJson: 'null' },
    { id: 'genome-corrupt-num-04', rawJson: '123' },
    { id: 'genome-corrupt-bool-05', rawJson: 'true' },
    { id: 'genome-corrupt-str-06', rawJson: '"str"' },
  ];
  const validId = 'genome-corrupt-valid-07';
  const validAblation = makeValidAblationReportStub({
    seed: 'issue-380-1-valid-object',
    bootstrapB: 50,
    avgBlockLength: 5,
  });

  // 단위 파서 직접 대조
  for (const item of malformedCases) {
    assert.equal(parseStoredAblationRecord(item.rawJson), null);
  }
  assert.deepEqual(parseStoredAblationRecord(JSON.stringify(validAblation)), validAblation);

  const initStore = new ResearchStore({
    researchDbPath: dbPath,
    workspaceDbPath: wsPath,
    seedsDir: emptySeedsDir,
  });
  initStore.close();

  const rawDb = new DatabaseSync(dbPath);
  try {
    const nowIso = '2026-12-07T05:00:00.000Z';
    const ins = rawDb.prepare(`
      INSERT INTO main.research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, ablation_json, guardrail_evidence_json, created_at, updated_at
      ) VALUES (?, NULL, 'lin-380-1', 'research', 'single_rule', 1, ?, ?, ?, ?, ?)
    `);
    for (const c of malformedCases) {
      ins.run(
        c.id,
        JSON.stringify({ version: '1.0', id: c.id, family: 'single_rule' }),
        c.rawJson,
        '{corrupt-guardrail',
        nowIso,
        nowIso,
      );
    }
    ins.run(
      validId,
      JSON.stringify({ version: '1.0', id: validId, family: 'single_rule' }),
      JSON.stringify(validAblation),
      JSON.stringify([{ ruleId: 'gr-380-1', passed: true }]),
      nowIso,
      nowIso,
    );
    rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    rawDb.close();
  }
  assert.deepEqual(readdirSync(dbDir).sort(), ['research.sqlite']);

  try {
    // 1) 콜드 스타트 0555 immutable=1 조회: 훼손/비객체 6종 모두 404 idle, 정상 객체 200, 사이드카 0개
    chmodSync(dbDir, 0o555);
    const coldSrv = await startLazyResearchMountServer({
      workspaceDbPath: wsPath,
      researchDbPath: dbPath,
      seedsDir: emptySeedsDir,
    });
    const coldStatuses = new Map<string, { status: number; body: Record<string, unknown> }>();
    try {
      for (const c of malformedCases) {
        const res = await fetch(`${coldSrv.baseUrl}/api/research/ablation/${c.id}`);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(res.status, 404, `콜드 GET(${c.id})은 404 idle이어야 합니다.`);
        assert.equal(body.code, 'ABLATION_NOT_COMPUTED');
        assert.equal(body.status, 'idle');
        coldStatuses.set(c.id, { status: res.status, body });
      }
      const okRes = await fetch(`${coldSrv.baseUrl}/api/research/ablation/${validId}`);
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as Record<string, unknown>;
      assert.deepEqual(okBody.ablation, validAblation);
      assert.deepEqual(
        readdirSync(dbDir).sort(),
        ['research.sqlite'],
        '0555 콜드 조회 후 -wal/-shm/-journal 사이드카가 0개여야 합니다.',
      );
    } finally {
      await coldSrv.close();
      chmodSync(dbDir, 0o755);
    }

    // 2) 웜 GET 및 store.getGenome/listGenomes + 3) CAS 패배 3경로 대칭 확인
    const warmSrv = await startDirectResearchMountServer({
      workspaceDbPath: wsPath,
      researchDbPath: dbPath,
      seedsDir: emptySeedsDir,
    });
    try {
      const allListed = warmSrv.service.store.listGenomes({ limit: 50 });
      assert.equal(allListed.length, malformedCases.length + 1);

      for (const c of malformedCases) {
        const rec = warmSrv.service.store.getGenomeOrThrow(c.id);
        assert.equal(rec.ablation, null, `웜 getGenome(${c.id}).ablation은 null로 정규화되어야 합니다.`);
        assert.equal(rec.guardrailEvidence, null);

        const warmRes = await fetch(`${warmSrv.baseUrl}/api/research/ablation/${c.id}`);
        const warmBody = (await warmRes.json()) as Record<string, unknown>;
        assert.equal(warmRes.status, 404, `웜 GET(${c.id})은 500 예외 없이 콜드와 동일한 404여야 합니다.`);
        assert.deepEqual(
          { status: warmRes.status, body: warmBody },
          coldStatuses.get(c.id),
          `콜드 GET과 웜 GET 응답이 완전히 대칭이어야 합니다(${c.id}).`,
        );

        const casLoss = await warmSrv.service.store.saveGenomeAblationAtomicCas({
          genomeId: c.id,
          ablation: makeValidAblationReportStub({ seed: 'must-not-overwrite-corrupt-row' }),
        });
        assert.equal(casLoss.persisted, false, `비-NULL 외부 행(${c.id})은 CAS에서 임의 덮어쓰지 않아야 합니다.`);
        assert.equal(
          casLoss.existingAblation,
          null,
          `CAS 패배(${c.id})의 existingAblation도 콜드·웜과 동일하게 null이어야 합니다.`,
        );
      }

      const validCasLoss = await warmSrv.service.store.saveGenomeAblationAtomicCas({
        genomeId: validId,
        ablation: makeValidAblationReportStub({ seed: 'challenger' }),
      });
      assert.equal(validCasLoss.persisted, false);
      assert.deepEqual(validCasLoss.existingAblation, validAblation);
    } finally {
      await warmSrv.close();
    }
  } finally {
    try {
      chmodSync(dbDir, 0o755);
    } catch {
      // 이미 복구된 디렉터리 권한 무시
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('28. [#380-2 & #380-4] 순환 참조·BigInt·throwing/stateful toJSON 400 INVALID_INPUT 래핑(단일 직렬화 재사용)·동기 헬퍼 가드 및 생성자 close() 예외 시 closed/abort 보장', async () => {
  const dir = makeTmpDir('gon-stock03-issue-380-2-4-hygiene-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');

  let capturedDb: DatabaseSync | null = null;
  const store = createResearchStoreForTesting(
    { researchDbPath: dbPath, workspaceDbPath: wsPath },
    {
      configureDatabase: (db) => {
        capturedDb = db;
      },
    },
  );
  try {
    const circular: Record<string, unknown> = { seed: 'circular' };
    circular.self = circular;
    const withBigInt: Record<string, unknown> = { seed: 'bigint', bad: 42n };
    const throwingToJson: Record<string, unknown> = {
      seed: 'throw-tojson',
      toJSON() {
        throw new RangeError('custom-tojson-explosion');
      },
    };
    const throwingGetter: Record<string, unknown> = {};
    Object.defineProperty(throwingGetter, 'seed', {
      enumerable: true,
      get() {
        throw new Error('getter-explosion');
      },
    });

    let hookCallCount = 0;
    for (const bad of [circular, withBigInt, throwingToJson, throwingGetter]) {
      await assert.rejects(
        () =>
          store.saveGenomeAblationAtomicCas({
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            ablation: bad as unknown as AblationReport,
            beforeCommitHook: () => {
              hookCallCount += 1;
            },
          }),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
      );
      assert.throws(
        () => store.saveGenomeAblation(DEFAULT_BASELINE_GENOME_ID, bad as unknown as AblationReport),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
      );
    }
    assert.equal(hookCallCount, 0, '직렬화 불가 입력은 beforeCommitHook 호출 이전에 400으로 거부되어야 합니다.');

    // 동기 saveGenomeAblation 비객체 입력 가드 확인
    for (const nonPlain of [null, undefined, 'str', 123, [1, 2], { toJSON: () => null }]) {
      assert.throws(
        () => store.saveGenomeAblation(DEFAULT_BASELINE_GENOME_ID, nonPlain as unknown as AblationReport),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
      );
    }

    assert.equal(
      ((capturedDb as unknown as DatabaseSync).prepare('PRAGMA busy_timeout').get() as {
        timeout?: number;
      }).timeout,
      5_000,
    );

    // Stateful toJSON 단일 직렬화 문자열 재사용(TOCTOU 원천 차단) 검증:
    // 1차 호출에서만 유효 객체를 반환하고 2차 이후 호출에서는 null을 반환하도록 구성해도
    // JSON.stringify가 정확히 1회만 호출되어 1차 스냅샷이 그대로 저장되어야 한다.
    let toJsonCalls = 0;
    const statefulExpected = makeValidAblationReportStub({ seed: 'stateful-single-shot-v1' });
    const statefulAblation: Record<string, unknown> = {
      toJSON() {
        toJsonCalls += 1;
        if (toJsonCalls === 1) {
          return statefulExpected;
        }
        return null;
      },
    };
    const casRes = await store.saveGenomeAblationAtomicCas({
      genomeId: DEFAULT_BASELINE_GENOME_ID,
      ablation: statefulAblation as unknown as AblationReport,
    });
    assert.equal(casRes.persisted, true);
    assert.equal(toJsonCalls, 1, 'saveGenomeAblationAtomicCas는 JSON 직렬화를 정확히 1회만 수행해야 합니다.');
    assert.deepEqual(store.getGenome(DEFAULT_BASELINE_GENOME_ID)?.ablation, statefulExpected);

    // 생성자 catch 블록에서 this.db.close() 자체가 예외를 던져도
    // 원본 초기화 예외(err)가 보존되고 closed=true 및 closeController.abort()가 반드시 실행되어야 한다.
    let capturedFailedInstance: ResearchStore | null = null;
    let observedAbortedSignal: boolean | null = null;
    let closeAttempted = false;
    const origAbort = AbortController.prototype.abort;
    const origInitSchema = (
      ResearchStore.prototype as unknown as { initSchema: () => void }
    ).initSchema;
    AbortController.prototype.abort = function patchedAbort(this: AbortController, reason?: unknown) {
      origAbort.call(this, reason);
      observedAbortedSignal = this.signal.aborted;
    };
    (ResearchStore.prototype as unknown as { initSchema: () => void }).initSchema =
      function spyInitSchema(this: ResearchStore) {
        capturedFailedInstance = this;
        throw new ResearchHttpError(409, 'SIMULATED_INIT_FAILURE', '초기화 의도적 실패');
      };
    try {
      assert.throws(
        () =>
          createResearchStoreForTesting(
            { researchDbPath: join(dir, 'ctor-close-throws.sqlite'), workspaceDbPath: wsPath },
            {
              configureDatabase(db) {
                const origClose = db.close.bind(db);
                db.close = () => {
                  closeAttempted = true;
                  origClose();
                  throw new Error('simulated-close-failure');
                };
              },
            },
          ),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.code === 'SIMULATED_INIT_FAILURE',
      );
    } finally {
      (ResearchStore.prototype as unknown as { initSchema: () => void }).initSchema = origInitSchema;
      AbortController.prototype.abort = origAbort;
    }
    assert.equal(closeAttempted, true, '생성자 실패 시 db.close()가 호출되어야 합니다.');
    assert.equal(
      observedAbortedSignal,
      true,
      'db.close()가 예외를 던져도 finally에서 closeController.abort()가 반드시 실행되어야 합니다.',
    );
    assert.ok(capturedFailedInstance !== null);
    assert.equal(
      (capturedFailedInstance as ResearchStore).isClosed(),
      true,
      'db.close()가 예외를 던져도 finally에서 this.closed = true가 반드시 설정되어야 합니다.',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('29. [#380-3] researchDbPath/workspaceDbPath 비지원 ^file: URI 입력 명시 거부(INVALID_DB_PATH) 및 CWD 리터럴 파일 미생성 검증', () => {
  const dir = makeTmpDir('gon-stock03-issue-380-3-file-uri-');
  const isolatedCwd = join(dir, 'isolated-cwd');
  const safeDir = join(dir, 'safe');
  mkdirSync(isolatedCwd, { recursive: true });
  mkdirSync(safeDir, { recursive: true });
  const validWsPath = join(safeDir, 'workspace.sqlite');
  const validResPath = join(safeDir, 'research.sqlite');
  const prevCwd = process.cwd();

  const fileUriInputs = [
    'file:research.sqlite',
    'file:./local.sqlite?mode=rwc',
    'FILE:///tmp/should-not-open.sqlite',
    '   file:trimmed.sqlite',
    '\t\nFiLe:memory.sqlite?cache=shared',
  ];

  process.chdir(isolatedCwd);
  try {
    for (const uri of fileUriInputs) {
      assert.throws(
        () => new ResearchStore({ researchDbPath: uri, workspaceDbPath: validWsPath }),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
        `ResearchStore(researchDbPath=${JSON.stringify(uri)})는 INVALID_DB_PATH로 거부되어야 합니다.`,
      );
      assert.throws(
        () => new ResearchStore({ researchDbPath: validResPath, workspaceDbPath: uri }),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
        `ResearchStore(workspaceDbPath=${JSON.stringify(uri)})는 INVALID_DB_PATH로 거부되어야 합니다.`,
      );
      assert.throws(
        () => assertIsolatedResearchDbPath(uri, validWsPath),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
      );
      assert.throws(
        () => captureDbFileIdentity(uri),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
      );
      assert.throws(
        () => assertDbAndSidecarsSafe(uri, validWsPath),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
      );
      assert.throws(
        () =>
          lookupGenomeAblationColdReadOnly({
            researchDbPath: uri,
            workspaceDbPath: validWsPath,
            genomeId: DEFAULT_BASELINE_GENOME_ID,
          }),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
      );
      assert.throws(
        () =>
          lookupGenomeAblationColdReadOnly({
            researchDbPath: validResPath,
            workspaceDbPath: uri,
            genomeId: DEFAULT_BASELINE_GENOME_ID,
          }),
        (err: unknown) => err instanceof ResearchHttpError && err.code === 'INVALID_DB_PATH',
      );
    }

    assert.deepEqual(
      readdirSync(isolatedCwd),
      [],
      '비지원 file: URI 거부 시 CWD 하위에 리터럴 file:... 파일이나 디렉터리가 단 1개도 생성되어서는 안 됩니다.',
    );
  } finally {
    process.chdir(prevCwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('30. [#386 Minor-1] 외부 손상 ablation_json("{broken", "[1,2]", 스키마 불일치 "{}") POST 재산출 CAS 패배 시 원본 보존·failed(ABLATION_STORED_CORRUPT) 표기 및 정상 동시 CAS 패배/신규 산출 호환 검증', async () => {
  const dir = makeTmpDir('gon-stock03-issue-386-minor-1-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbDir = join(dir, 'corrupt-cas-db');
  const dbPath = join(dbDir, 'research.sqlite');
  mkdirSync(dbDir, { recursive: true });

  // 시드 게놈을 가진 정상 DB 초기화 후 최소 5개 고유 게놈 확보(3종 사전 손상 + 1종 동시 정상 CAS + 1종 신규 정상 산출)
  const seedStore = new ResearchStore({
    researchDbPath: dbPath,
    workspaceDbPath: wsPath,
  });
  let seededGenomes = seedStore.listGenomes({ limit: 20 });
  const baseGenome = seededGenomes[0]!.genome;
  for (let extraIdx = 0; seededGenomes.length < 8; extraIdx += 1) {
    const cloned = structuredClone(baseGenome) as unknown as Record<string, any>;
    delete cloned.id;
    cloned.execution = {
      ...baseGenome.execution,
      rebalanceDays: (baseGenome.execution.rebalanceDays ?? 1) + extraIdx + 2,
    };
    cloned.provenance = {
      ...baseGenome.provenance,
      notes: `issue-386-minor-1-clone-${extraIdx}`,
    };
    seedStore.saveGenome({ rawGenome: cloned });
    seededGenomes = seedStore.listGenomes({ limit: 20 });
  }
  assert.ok(seededGenomes.length >= 8, '회귀 검증용 고유 게놈이 최소 8개 필요합니다.');
  const [
    gBroken,
    gArray,
    gEmptyObj,
    gPartialSchema,
    gConcurrentCorrupt,
    gCorruptGenomeRow,
    gConcurrentValid,
    gFreshCompute,
  ] = seededGenomes;
  seedStore.close();

  const corruptCases: ReadonlyArray<{
    readonly label: string;
    readonly genomeId: string;
    readonly rawJson: string;
    readonly sentinelUpdatedAt: string;
  }> = [
    {
      label: '깨진 JSON("{broken")',
      genomeId: gBroken!.genomeId,
      rawJson: '{broken',
      sentinelUpdatedAt: '2026-12-07T01:00:01.000Z',
    },
    {
      label: '비객체 배열("[1,2]")',
      genomeId: gArray!.genomeId,
      rawJson: '[1,2]',
      sentinelUpdatedAt: '2026-12-07T01:00:02.000Z',
    },
    {
      label: '스키마 불일치 빈 객체("{}")',
      genomeId: gEmptyObj!.genomeId,
      rawJson: '{}',
      sentinelUpdatedAt: '2026-12-07T01:00:03.000Z',
    },
    {
      label: 'arms 누락 부분 객체({"seed":"only-seed"})',
      genomeId: gPartialSchema!.genomeId,
      rawJson: '{"seed":"only-seed"}',
      sentinelUpdatedAt: '2026-12-07T01:00:04.000Z',
    },
  ];

  for (const c of corruptCases) {
    assert.equal(
      parseStoredAblationRecord(c.rawJson),
      null,
      `${c.label}: parseStoredAblationRecord는 반드시 null로 정규화해야 합니다.`,
    );
  }

  const rawWriter = new DatabaseSync(dbPath);
  try {
    const upd = rawWriter.prepare(
      'UPDATE main.research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?',
    );
    for (const c of corruptCases) {
      upd.run(c.rawJson, c.sentinelUpdatedAt, c.genomeId);
    }
    rawWriter
      .prepare('UPDATE main.research_genomes SET genome_json = ?, updated_at = ? WHERE genome_id = ?')
      .run('{broken-genome-json', '2026-12-07T01:00:05.000Z', gCorruptGenomeRow!.genomeId);
    rawWriter.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    rawWriter.close();
  }

  // 0) 콜드 GET(0555 immutable=1): 손상 4종 모두 404 idle 정규화 유지 & 사이드카 0개
  chmodSync(dbDir, 0o555);
  const coldSrv = await startLazyResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
  });
  try {
    for (const c of corruptCases) {
      const coldRes = await fetch(`${coldSrv.baseUrl}/api/research/ablation/${c.genomeId}`);
      assert.equal(coldRes.status, 404);
      const coldBody = (await coldRes.json()) as Record<string, unknown>;
      assert.equal(coldBody.code, 'ABLATION_NOT_COMPUTED');
      assert.equal(coldBody.status, 'idle');
    }
    assert.deepEqual(readdirSync(dbDir).sort(), ['research.sqlite']);
  } finally {
    await coldSrv.close();
    chmodSync(dbDir, 0o755);
  }

  const validConcurrentSentinel = makeValidAblationReportStub({
    seed: 'issue-386-concurrent-valid-winner',
    bootstrapB: 50,
    avgBlockLength: 5,
  });
  const casObserved = new Map<
    string,
    { persisted: boolean; existingAblation: AblationReport | null; storedCorrupt: boolean }
  >();
  const warnLogs: ResearchAblationWarnLogEntry[] = [];
  const prepareSliceCalls = new Map<string, number>();
  let computeWorkersSpawned = 0;

  const warmSrv = await startDirectResearchMountServer({
    workspaceDbPath: wsPath,
    researchDbPath: dbPath,
    onAblationPrepareSlice: (gid) => {
      prepareSliceCalls.set(gid, (prepareSliceCalls.get(gid) ?? 0) + 1);
    },
    onComputeWorkerSpawned: () => {
      computeWorkersSpawned += 1;
    },
    onWarnLog: (entry) => {
      warnLogs.push(entry);
    },
    beforeAblationCasCommit: (gid) => {
      if (gid === gConcurrentValid!.genomeId) {
        const extDb = new DatabaseSync(dbPath);
        try {
          extDb.exec('PRAGMA busy_timeout = 5000;');
          extDb
            .prepare(
              'UPDATE main.research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?',
            )
            .run(JSON.stringify(validConcurrentSentinel), '2026-12-07T02:00:00.000Z', gid);
        } finally {
          extDb.close();
        }
      } else if (gid === gConcurrentCorrupt!.genomeId) {
        const extDb = new DatabaseSync(dbPath);
        try {
          extDb.exec('PRAGMA busy_timeout = 5000;');
          extDb
            .prepare(
              'UPDATE main.research_genomes SET ablation_json = ?, updated_at = ? WHERE genome_id = ?',
            )
            .run('{concurrent-corrupt', '2026-12-07T02:00:09.000Z', gid);
        } finally {
          extDb.close();
        }
      }
    },
    onAblationCasResult: (info) => {
      casObserved.set(info.genomeId, {
        persisted: info.persisted,
        existingAblation: info.existingAblation,
        storedCorrupt: info.storedCorrupt,
      });
    },
  });

  const origGlobalFetch = globalThis.fetch;
  try {
    // 1) [#393 n1] 사전 손상 4종("{broken", "[1,2]", "{}", '{"seed":"only-seed"}') POST 요청:
    //    ① computePool 3팔 연산·슬라이스 준비 선행 전 조기 409(ABLATION_STORED_CORRUPT) 판정,
    //    ② 구조화된 warn 로그(phase='precheck') 기록,
    //    ③ DB 원본 행 무변이 보존 및 후속 GET failed + ABLATION_STORED_CORRUPT 명시 표기
    for (const c of corruptCases) {
      const preWarmGet = await fetch(`${warmSrv.baseUrl}/api/research/ablation/${c.genomeId}`);
      assert.equal(preWarmGet.status, 404);
      assert.equal(((await preWarmGet.json()) as Record<string, unknown>).status, 'idle');

      const workersBefore = computeWorkersSpawned;
      const postRes = await fetch(`${warmSrv.baseUrl}/api/research/ablation/${c.genomeId}`, {
        method: 'POST',
        headers: POST_HEADERS,
        body: '{}',
      });
      assert.equal(
        postRes.status,
        409,
        `${c.label}: 사전 손상 행 POST는 computePool 진입 전 즉시 409로 조기 거부되어야 합니다.`,
      );
      const postBody = (await postRes.json()) as {
        code: string;
        jobId?: string;
        errorCode?: string;
        genomeId?: string;
      };
      assert.equal(postBody.code, ABLATION_STORED_CORRUPT_ERROR_CODE);
      assert.equal(postBody.errorCode, ABLATION_STORED_CORRUPT_ERROR_CODE);
      assert.equal(postBody.genomeId, c.genomeId);
      const earlyJobId = postBody.jobId;
      assert.ok(typeof earlyJobId === 'string' && earlyJobId.startsWith('abl-'));
      assert.equal(
        prepareSliceCalls.get(c.genomeId) ?? 0,
        0,
        `${c.label}: 조기 손상 판정 시 데이터셋 슬라이스 준비가 0회여야 합니다.`,
      );
      assert.equal(
        computeWorkersSpawned,
        workersBefore,
        `${c.label}: 조기 손상 판정 시 computePool 워커가 0회 실행되어야 합니다.`,
      );

      const matchedWarn = warnLogs.find(
        (w) => w.genomeId === c.genomeId && w.phase === 'precheck' && w.jobId === earlyJobId,
      );
      assert.ok(matchedWarn, `${c.label}: 조기 손상 판정 시 구조화된 warn 로그(precheck)가 기록되어야 합니다.`);
      assert.equal(matchedWarn.errorCode, ABLATION_STORED_CORRUPT_ERROR_CODE);

      const pollRes = await fetch(`${warmSrv.baseUrl}/api/research/ablation/${c.genomeId}`);
      assert.equal(
        pollRes.status,
        404,
        `${c.label}: 손상 행은 절대 200으로 노출되어서는 안 됩니다.`,
      );
      const settledBody = (await pollRes.json()) as Record<string, unknown>;
      assert.equal(settledBody.status, 'failed');
      assert.equal(settledBody.code, 'ABLATION_NOT_COMPUTED');
      assert.equal(settledBody.error, 'ABLATION_NOT_COMPUTED');
      assert.equal(settledBody.errorCode, ABLATION_STORED_CORRUPT_ERROR_CODE);
      assert.equal(settledBody.jobId, earlyJobId);
      assert.equal(settledBody.genomeId, c.genomeId);

      const jobEntry = warmSrv.service.ablationJobs.get(c.genomeId);
      assert.ok(jobEntry, `${c.label}: ablationJobs 레지스트리에 failed 항목이 유지되어야 합니다.`);
      assert.equal(jobEntry.status, 'failed');
      assert.equal(jobEntry.errorCode, ABLATION_STORED_CORRUPT_ERROR_CODE);
      assert.equal(jobEntry.jobId, earlyJobId);

      const casInfo = casObserved.get(c.genomeId);
      assert.deepEqual(casInfo, {
        persisted: false,
        existingAblation: null,
        storedCorrupt: true,
      });

      // 프론트엔드 fetchGenomeAblation 클라이언트 파서 호환 검증
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (raw.startsWith('/')) {
          return origGlobalFetch(`${warmSrv.baseUrl}${raw}`, init);
        }
        return origGlobalFetch(input, init);
      }) as typeof fetch;
      const clientParsed = await fetchGenomeAblation(c.genomeId);
      globalThis.fetch = origGlobalFetch;
      assert.equal(clientParsed.kind, 'not_computed');
      if (clientParsed.kind === 'not_computed') {
        assert.equal(clientParsed.status, 'failed');
        assert.equal(clientParsed.errorCode, ABLATION_STORED_CORRUPT_ERROR_CODE);
        assert.equal(clientParsed.jobId, earlyJobId);
      }
    }

    // 1-b) [#393 n1] 손상된 genome_json 행 POST 시에도 computePool 진입 전 조기 409(GENOME_STORED_CORRUPT) 및 warn 로그 기록
    {
      const workersBefore = computeWorkersSpawned;
      const corruptGenomePost = await fetch(
        `${warmSrv.baseUrl}/api/research/ablation/${gCorruptGenomeRow!.genomeId}`,
        { method: 'POST', headers: POST_HEADERS, body: '{}' },
      );
      assert.equal(corruptGenomePost.status, 409);
      const corruptGenomeBody = (await corruptGenomePost.json()) as { code: string };
      assert.equal(corruptGenomeBody.code, 'GENOME_STORED_CORRUPT');
      assert.equal(prepareSliceCalls.get(gCorruptGenomeRow!.genomeId) ?? 0, 0);
      assert.equal(computeWorkersSpawned, workersBefore);
      assert.ok(
        warnLogs.some(
          (w) =>
            w.genomeId === gCorruptGenomeRow!.genomeId &&
            w.phase === 'precheck' &&
            w.errorCode === 'GENOME_STORED_CORRUPT',
        ),
      );
    }

    // 1-c) 연산 진행 중 외부 동시 손상(CAS 패배 경로 :1196-1212): 202 진입 후 CAS 패배 시 원본 보존·failed 전이·warn 로그(cas_commit) 검증
    {
      const racePost = await fetch(
        `${warmSrv.baseUrl}/api/research/ablation/${gConcurrentCorrupt!.genomeId}`,
        { method: 'POST', headers: POST_HEADERS, body: '{}' },
      );
      assert.equal(racePost.status, 202);
      const racePostBody = (await racePost.json()) as { jobId: string; status: string };
      assert.equal(racePostBody.status, 'running');

      let raceSettled: Record<string, unknown> | null = null;
      const pollDeadline = Date.now() + 20_000;
      while (Date.now() < pollDeadline) {
        const pollRes = await fetch(
          `${warmSrv.baseUrl}/api/research/ablation/${gConcurrentCorrupt!.genomeId}`,
        );
        assert.equal(pollRes.status, 404);
        const body = (await pollRes.json()) as Record<string, unknown>;
        if (body.status !== 'running') {
          raceSettled = body;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(raceSettled !== null);
      assert.equal(raceSettled.status, 'failed');
      assert.equal(raceSettled.errorCode, ABLATION_STORED_CORRUPT_ERROR_CODE);
      assert.equal(raceSettled.jobId, racePostBody.jobId);
      assert.ok(
        warnLogs.some(
          (w) =>
            w.genomeId === gConcurrentCorrupt!.genomeId &&
            w.phase === 'cas_commit' &&
            w.jobId === racePostBody.jobId &&
            w.errorCode === ABLATION_STORED_CORRUPT_ERROR_CODE,
        ),
        '동시 CAS 손상 충돌 경로에서도 구조화된 warn 로그(cas_commit)가 기록되어야 합니다.',
      );
    }

    // DB 원본 손상 값 및 updated_at 타임스탬프가 1바이트도 덮어써지지 않았음을 직접 확인
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const sel = verifyDb.prepare(
        'SELECT ablation_json, updated_at FROM main.research_genomes WHERE genome_id = ?',
      );
      for (const c of corruptCases) {
        const row = sel.get(c.genomeId) as { ablation_json: unknown; updated_at: unknown };
        assert.equal(
          row.ablation_json,
          c.rawJson,
          `${c.label}: 원본 손상 ablation_json 증거가 그대로 보존되어야 합니다.`,
        );
        assert.equal(
          row.updated_at,
          c.sentinelUpdatedAt,
          `${c.label}: 원본 행의 updated_at이 변경되지 않아야 합니다.`,
        );
      }
      const concCorruptRow = sel.get(gConcurrentCorrupt!.genomeId) as {
        ablation_json: unknown;
        updated_at: unknown;
      };
      assert.equal(concCorruptRow.ablation_json, '{concurrent-corrupt');
      assert.equal(concCorruptRow.updated_at, '2026-12-07T02:00:09.000Z');
    } finally {
      verifyDb.close();
    }

    // 2) 동시 정상 CAS 패배(③): 타 연결이 유효한 AblationReport를 선행 커밋한 경우 failed 오염 없이 기존 유효 결과 200 반환
    const concPost = await fetch(
      `${warmSrv.baseUrl}/api/research/ablation/${gConcurrentValid!.genomeId}`,
      { method: 'POST', headers: POST_HEADERS, body: '{}' },
    );
    assert.equal(concPost.status, 202);
    const concReady = await waitForAblationReady(
      (p) => fetch(`${warmSrv.baseUrl}${p}`),
      gConcurrentValid!.genomeId,
    );
    assert.deepEqual(concReady.ablation, validConcurrentSentinel);
    assert.equal(warmSrv.service.ablationJobs.has(gConcurrentValid!.genomeId), false);
    assert.deepEqual(casObserved.get(gConcurrentValid!.genomeId), {
      persisted: false,
      existingAblation: validConcurrentSentinel as unknown as AblationReport,
      storedCorrupt: false,
    });

    // 3) 정상 신규 POST 산출 성공 경로 호환 확인
    const freshPost = await fetch(
      `${warmSrv.baseUrl}/api/research/ablation/${gFreshCompute!.genomeId}`,
      { method: 'POST', headers: POST_HEADERS, body: '{}' },
    );
    assert.equal(freshPost.status, 202);
    const freshReady = await waitForAblationReady(
      (p) => fetch(`${warmSrv.baseUrl}${p}`),
      gFreshCompute!.genomeId,
    );
    assert.ok(
      freshReady.ablation.arms.U && freshReady.ablation.arms.H && freshReady.ablation.arms.E,
    );
    assert.equal(casObserved.get(gFreshCompute!.genomeId)?.persisted, true);
    assert.equal(casObserved.get(gFreshCompute!.genomeId)?.storedCorrupt, false);
  } finally {
    globalThis.fetch = origGlobalFetch;
    await warmSrv.close();
    try {
      chmodSync(dbDir, 0o755);
    } catch {
      // 이미 복구됨
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('31. [#386 위생-5b] serializeValidatedAblationInput 비-Error 원시 throw·null-proto throw 안전 포맷 및 필수 필드 누락 객체("{}") 400 INVALID_INPUT 거부 검증', async () => {
  const dir = makeTmpDir('gon-stock03-issue-386-hygiene-5b-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');

  let capturedDb: DatabaseSync | null = null;
  const store = createResearchStoreForTesting(
    { researchDbPath: dbPath, workspaceDbPath: wsPath },
    {
      configureDatabase: (db) => {
        capturedDb = db;
      },
    },
  );

  try {
    const nonErrorThrowCases: ReadonlyArray<{
      readonly label: string;
      readonly thrown: unknown;
      readonly expectedSnippet: string;
    }> = [
      { label: 'string', thrown: 'primitive-string-explosion', expectedSnippet: 'primitive-string-explosion' },
      { label: 'number', thrown: 4242, expectedSnippet: '4242' },
      { label: 'boolean', thrown: false, expectedSnippet: 'false' },
      { label: 'null', thrown: null, expectedSnippet: 'null' },
      { label: 'undefined', thrown: undefined, expectedSnippet: 'undefined' },
      { label: 'symbol', thrown: Symbol('sym-explosion'), expectedSnippet: 'Symbol(sym-explosion)' },
      {
        label: 'null-prototype object',
        thrown: Object.assign(Object.create(null) as Record<string, unknown>, { code: 'RAW_NULL_PROTO' }),
        expectedSnippet: '[unstringifiable thrown value]',
      },
      {
        label: 'throwing toString object',
        thrown: {
          toString() {
            throw new TypeError('inner-tostring-failure');
          },
        },
        expectedSnippet: '[unstringifiable thrown value]',
      },
    ];

    let beforeHookCalls = 0;
    for (const item of nonErrorThrowCases) {
      const viaToJson = {
        toJSON() {
          throw item.thrown;
        },
      };
      const viaGetter: Record<string, unknown> = {};
      Object.defineProperty(viaGetter, 'seed', {
        enumerable: true,
        get() {
          throw item.thrown;
        },
      });

      for (const badPayload of [viaToJson, viaGetter]) {
        await assert.rejects(
          () =>
            store.saveGenomeAblationAtomicCas({
              genomeId: DEFAULT_BASELINE_GENOME_ID,
              ablation: badPayload as unknown as AblationReport,
              beforeCommitHook: () => {
                beforeHookCalls += 1;
              },
            }),
          (err: unknown) =>
            err instanceof ResearchHttpError &&
            err.status === 400 &&
            err.code === 'INVALID_INPUT' &&
            err.message.includes(item.expectedSnippet),
          `비-Error throw(${item.label})가 부차 TypeError 없이 400 INVALID_INPUT으로 포맷되어야 합니다.`,
        );
        assert.throws(
          () =>
            store.saveGenomeAblation(
              DEFAULT_BASELINE_GENOME_ID,
              badPayload as unknown as AblationReport,
            ),
          (err: unknown) =>
            err instanceof ResearchHttpError &&
            err.status === 400 &&
            err.code === 'INVALID_INPUT' &&
            err.message.includes(item.expectedSnippet),
        );
      }
    }

    // 스키마 불일치 객체({}, 빈 seed, arms 누락, 부분 arms) 저장 사전 차단(쓰기-읽기 대칭 불변식)
    for (const incomplete of [
      {},
      { seed: '' },
      { seed: '   ', arms: { U: {}, H: {}, E: {} } },
      { seed: 'missing-arms' },
      { seed: 'partial-arms', arms: { U: {}, H: {} } },
      { seed: 'bad-bootstrap', bootstrapB: -5, arms: { U: {}, H: {}, E: {} } },
      { toJSON: () => ({}) },
    ]) {
      await assert.rejects(
        () =>
          store.saveGenomeAblationAtomicCas({
            genomeId: DEFAULT_BASELINE_GENOME_ID,
            ablation: incomplete as unknown as AblationReport,
            beforeCommitHook: () => {
              beforeHookCalls += 1;
            },
          }),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
      );
      assert.throws(
        () =>
          store.saveGenomeAblation(
            DEFAULT_BASELINE_GENOME_ID,
            incomplete as unknown as AblationReport,
          ),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
      );
    }

    assert.equal(beforeHookCalls, 0);
    assert.equal(
      ((capturedDb as unknown as DatabaseSync).prepare('PRAGMA busy_timeout').get() as {
        timeout?: number;
      }).timeout,
      5_000,
    );
    assert.equal(store.getGenome(DEFAULT_BASELINE_GENOME_ID)?.ablation, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('32. [#393 R2 m2 & m3] 실제 runPairedAblation/induceGuardrails 결과 통과 · UI 필수 역참조 스키마 쓰기↔읽기 100% 대칭 검증 · formatUnknownThrownValue Error/Proxy 2차 예외 5종 차단', async () => {
  const dir = makeTmpDir('gon-stock03-pr393-r2-m2-m3-');
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'research.sqlite');

  const store = new ResearchStore({ researchDbPath: dbPath, workspaceDbPath: wsPath });
  try {
    const genomes = store.listGenomes({ limit: 10 });
    assert.ok(genomes.length >= 3);
    const [gPaired, gInduced, gTarget] = genomes;

    // 1) [m2 실측 통과] 실제 runPairedAblation 및 induceGuardrails가 산출한 AblationReport가 100% 통과해야 한다
    const synthUniverse = sliceUniverseByIndex(loadSyntheticBenchmarkDataset().universe!, 0, 260);
    const realPairedReport = runPairedAblation({
      universe: synthUniverse,
      baseGenome: gPaired!.genome,
      manualPresetRisk: DEFAULT_MANUAL_PRESET_RISK,
      evolvedRisk: gPaired!.genome.risk,
      initialCapital: 100_000_000,
      seed: 'pr393-real-paired-ablation',
      bootstrapB: 30,
      nBudget: 1,
      nCumulative: 3,
    });
    assert.deepEqual(
      parseStoredAblationRecord(JSON.stringify(realPairedReport)),
      JSON.parse(JSON.stringify(realPairedReport)),
      '실제 runPairedAblation 산출물은 parseStoredAblationRecord를 100% 통과해야 합니다.',
    );
    const pairedCas = await store.saveGenomeAblationAtomicCas({
      genomeId: gPaired!.genomeId,
      ablation: realPairedReport,
    });
    assert.equal(pairedCas.persisted, true);
    assert.equal(pairedCas.storedCorrupt, false);
    assert.deepEqual(
      store.getGenomeOrThrow(gPaired!.genomeId).ablation,
      JSON.parse(JSON.stringify(realPairedReport)),
    );

    const inducedResult = induceGuardrails(synthUniverse, gInduced!.genome, {
      initialCapital: 100_000_000,
      seed: 'pr393-real-guardrail-induction',
      bootstrapB: 40,
      maxTrials: 8,
    });
    assert.equal(inducedResult.status, 'ok');
    assert.ok(inducedResult.ablationReport !== null);
    store.saveGenomeAblation(gInduced!.genomeId, inducedResult.ablationReport);
    assert.deepEqual(
      store.getGenomeOrThrow(gInduced!.genomeId).ablation,
      JSON.parse(JSON.stringify(inducedResult.ablationReport)),
      '실제 induceGuardrails 산출 AblationReport도 저장·조회 대칭을 100% 통과해야 합니다.',
    );

    // 2) [m2 대칭 거부] UI(GuardrailsTab · ResearchCharts · ValidationTab) 필수 역참조 필드 누락·변조 22종 대칭 거부
    const baseValid = makeValidAblationReportStub({ seed: 'm2-symmetry-base' });
    const mutateClone = (mutator: (draft: any) => void): unknown => {
      const draft = structuredClone(baseValid) as any;
      mutator(draft);
      return draft;
    };

    const invalidShapes: ReadonlyArray<{ readonly label: string; readonly payload: unknown }> = [
      { label: '과거 최소 스텁(빈 arms.{U,H,E})', payload: { seed: 'legacy', arms: { U: {}, H: {}, E: {} } } },
      { label: 'bootstrapB 누락', payload: mutateClone((d) => delete d.bootstrapB) },
      { label: 'bootstrapB 비정수 양수(0.5)', payload: mutateClone((d) => { d.bootstrapB = 0.5; }) },
      { label: 'bootstrapB 0', payload: mutateClone((d) => { d.bootstrapB = 0; }) },
      { label: 'bootstrapB 안전 정수 초과', payload: mutateClone((d) => { d.bootstrapB = Number.MAX_SAFE_INTEGER + 1; }) },
      { label: 'avgBlockLength 누락', payload: mutateClone((d) => delete d.avgBlockLength) },
      { label: 'avgBlockLength 0', payload: mutateClone((d) => { d.avgBlockLength = 0; }) },
      { label: 'avgBlockLength 음수', payload: mutateClone((d) => { d.avgBlockLength = -3; }) },
      { label: 'eMinusU 누락', payload: mutateClone((d) => delete d.eMinusU) },
      { label: 'eMinusH 누락', payload: mutateClone((d) => delete d.eMinusH) },
      { label: 'eMinusU.cvar95Improvement 누락', payload: mutateClone((d) => delete d.eMinusU.cvar95Improvement) },
      { label: 'BootstrapCi pValueOneSided > 1', payload: mutateClone((d) => { d.eMinusU.cvar95Improvement.pValueOneSided = 1.2; }) },
      { label: 'BootstrapCi std 음수', payload: mutateClone((d) => { d.eMinusH.mddImprovement.std = -0.01; }) },
      { label: 'BootstrapCi b 비정수', payload: mutateClone((d) => { d.eMinusH.calmar.b = 12.5; }) },
      { label: 'BootstrapCi mean 비유한(NaN->null)', payload: mutateClone((d) => { d.eMinusU.netReturn.mean = Number.NaN; }) },
      { label: 'arms.U.arm 식별자 불일치', payload: mutateClone((d) => { d.arms.U.arm = 'E'; }) },
      { label: 'arms.H.ruleCount 음수', payload: mutateClone((d) => { d.arms.H.ruleCount = -1; }) },
      { label: 'arms.E.simulation.frictionVersion 빈 문자열', payload: mutateClone((d) => { d.arms.E.simulation.frictionVersion = ''; }) },
      { label: 'arms.U.simulation.initialCapital <= 0', payload: mutateClone((d) => { d.arms.U.simulation.initialCapital = 0; }) },
      { label: 'arms.E.simulation.equityCurve 비수치 원소', payload: mutateClone((d) => { d.arms.E.simulation.equityCurve = [100, 'bad']; }) },
      { label: 'arms.U.evaluation.metrics 누락', payload: mutateClone((d) => delete d.arms.U.evaluation.metrics) },
      { label: 'arms.E.evaluation.metrics.independentRoundTrips 비정수', payload: mutateClone((d) => { d.arms.E.evaluation.metrics.independentRoundTrips = 1.5; }) },
      // [#393 n3] dates / equityCurve / dailyReturns 시계열 배열 길이 관계 및 3팔 정렬 불변식 검증
      { label: '[#393 n3] arms.E.simulation.dates 빈 배열', payload: mutateClone((d) => { d.arms.E.simulation.dates = []; d.arms.E.simulation.equityCurve = []; d.arms.E.simulation.dailyReturns = []; d.arms.E.simulation.evalDates = []; }) },
      { label: '[#393 n3] arms.E.simulation.equityCurve 길이 !== dates 길이', payload: mutateClone((d) => { d.arms.E.simulation.equityCurve = d.arms.E.simulation.equityCurve.slice(0, -1); }) },
      { label: '[#393 n3] arms.U.simulation.dailyReturns 빈 배열', payload: mutateClone((d) => { d.arms.U.simulation.dailyReturns = []; d.arms.U.simulation.evalDates = []; }) },
      { label: '[#393 n3] arms.H.simulation.dailyReturns 길이 !== dates - evalStartIndex', payload: mutateClone((d) => { d.arms.H.simulation.dailyReturns = d.arms.H.simulation.dailyReturns.slice(0, -1); d.arms.H.simulation.evalDates = d.arms.H.simulation.evalDates.slice(0, -1); }) },
      { label: '[#393 n3] arms.E.simulation.dailyReturns 길이 > dates 길이(evalStartIndex 미지정)', payload: mutateClone((d) => { delete d.arms.E.simulation.evalStartIndex; delete d.arms.E.simulation.evalDates; d.arms.E.simulation.dailyReturns = new Array(d.arms.E.simulation.dates.length + 1).fill(0.01); }) },
      { label: '[#393 n3] arms.E.simulation.evalDates 길이 !== dailyReturns 길이', payload: mutateClone((d) => { d.arms.E.simulation.evalDates = d.arms.E.simulation.evalDates.slice(0, -1); }) },
      { label: '[#393 n3] 3팔(U vs E) dates/equityCurve 시계열 길이 불일치', payload: mutateClone((d) => { d.arms.U.simulation.dates = d.arms.U.simulation.dates.slice(0, -1); d.arms.U.simulation.equityCurve = d.arms.U.simulation.equityCurve.slice(0, -1); d.arms.U.simulation.evalStartIndex = 4; }) },
      { label: '[#393 n3] 3팔(H vs E) dailyReturns 시계열 길이 불일치', payload: mutateClone((d) => { d.arms.H.simulation.evalStartIndex = 6; d.arms.H.simulation.dailyReturns = d.arms.H.simulation.dailyReturns.slice(1); d.arms.H.simulation.evalDates = d.arms.H.simulation.evalDates.slice(1); }) },
    ];

    for (const item of invalidShapes) {
      const rawJson = JSON.stringify(item.payload);
      assert.equal(
        parseStoredAblationRecord(rawJson),
        null,
        `[읽기 대칭] ${item.label}: parseStoredAblationRecord가 null을 반환해야 합니다.`,
      );
      await assert.rejects(
        () =>
          store.saveGenomeAblationAtomicCas({
            genomeId: gTarget!.genomeId,
            ablation: item.payload as AblationReport,
          }),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
        `[비동기 쓰기 대칭] ${item.label}: 400 INVALID_INPUT으로 거부되어야 합니다.`,
      );
      assert.throws(
        () => store.saveGenomeAblation(gTarget!.genomeId, item.payload as AblationReport),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.status === 400 && err.code === 'INVALID_INPUT',
        `[동기 쓰기 대칭] ${item.label}: 400 INVALID_INPUT으로 거부되어야 합니다.`,
      );
    }

    // 3) [m3 회귀] formatUnknownThrownValue 5종 적대적 Error/Proxy throw 시 2차 예외 누출 0건 및 400 INVALID_INPUT 변환
    const symbolMessageErr = new Error('placeholder');
    Object.defineProperty(symbolMessageErr, 'message', {
      value: Symbol('sym-err-msg'),
      configurable: true,
    });

    const nullProtoMessageErr = new Error('placeholder');
    Object.defineProperty(nullProtoMessageErr, 'message', {
      value: Object.create(null),
      configurable: true,
    });

    const throwingMessageGetterErr = new Error('placeholder');
    Object.defineProperty(throwingMessageGetterErr, 'message', {
      get() {
        throw new TypeError('inner-message-getter-explosion');
      },
      configurable: true,
    });

    const throwingGetProtoProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new RangeError('inner-proxy-getPrototypeOf-explosion');
        },
      },
    );

    const bareErrorProtoObj = Object.assign(
      Object.create(Error.prototype) as Record<string, unknown>,
      { message: Object.create(null) },
    );

    const m3Cases: ReadonlyArray<{
      readonly label: string;
      readonly thrown: unknown;
      readonly expectedSnippet: string;
    }> = [
      {
        label: 'Symbol message Error',
        thrown: symbolMessageErr,
        expectedSnippet: 'Symbol(sym-err-msg)',
      },
      {
        label: 'Object.create(null) message Error',
        thrown: nullProtoMessageErr,
        expectedSnippet: '[unstringifiable thrown value]',
      },
      {
        label: 'message getter throw Error',
        thrown: throwingMessageGetterErr,
        expectedSnippet: '[unstringifiable thrown value]',
      },
      {
        label: 'getPrototypeOf 트랩 throw Proxy',
        thrown: throwingGetProtoProxy,
        expectedSnippet: '[unstringifiable thrown value]',
      },
      {
        label: 'Object.create(Error.prototype) throw',
        thrown: bareErrorProtoObj,
        expectedSnippet: '[unstringifiable thrown value]',
      },
    ];

    let hookCalls = 0;
    for (const c of m3Cases) {
      const badViaToJson = {
        toJSON() {
          throw c.thrown;
        },
      };
      const badViaGetter: Record<string, unknown> = {};
      Object.defineProperty(badViaGetter, 'seed', {
        enumerable: true,
        get() {
          throw c.thrown;
        },
      });

      for (const payload of [badViaToJson, badViaGetter]) {
        await assert.rejects(
          () =>
            store.saveGenomeAblationAtomicCas({
              genomeId: gTarget!.genomeId,
              ablation: payload as unknown as AblationReport,
              beforeCommitHook: () => {
                hookCalls += 1;
              },
            }),
          (err: unknown) =>
            err instanceof ResearchHttpError &&
            err.status === 400 &&
            err.code === 'INVALID_INPUT' &&
            err.message.includes(c.expectedSnippet),
          `[m3 async] ${c.label}: 2차 예외 없이 400 INVALID_INPUT(${c.expectedSnippet})이어야 합니다.`,
        );
        assert.throws(
          () => store.saveGenomeAblation(gTarget!.genomeId, payload as unknown as AblationReport),
          (err: unknown) =>
            err instanceof ResearchHttpError &&
            err.status === 400 &&
            err.code === 'INVALID_INPUT' &&
            err.message.includes(c.expectedSnippet),
          `[m3 sync] ${c.label}: 2차 예외 없이 400 INVALID_INPUT(${c.expectedSnippet})이어야 합니다.`,
        );
      }
    }
    assert.equal(hookCalls, 0);
    assert.equal(store.getGenomeOrThrow(gTarget!.genomeId).ablation, null);

    // 4) [#393 n4] 스키마/컬럼 변경 시 검증기 상수(RESEARCH_GENOMES_ARTIFACT_COLUMNS · ABLATION_REQUIRED_TOP_LEVEL_KEYS · PAIRED_METRIC_DIFF_KEYS)와
    //    실제 SQLite 카탈로그 · 런타임 산출물 간 1:1 정합성 자동 가드
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tableCols = inspectDb
        .prepare('PRAGMA main.table_info(research_genomes)')
        .all() as Array<{ name?: unknown }>;
      const actualArtifactJsonCols = tableCols
        .map((c) => String(c.name ?? ''))
        .filter((name) => name.endsWith('_json'));
      assert.deepEqual(
        actualArtifactJsonCols,
        [...RESEARCH_GENOMES_ARTIFACT_COLUMNS],
        'research_genomes 테이블의 *_json 컬럼 변경 시 검증기와 Test 32를 동시 갱신해야 합니다.',
      );
    } finally {
      inspectDb.close();
    }
    assert.deepEqual(
      Object.keys(realPairedReport).sort(),
      [...ABLATION_REQUIRED_TOP_LEVEL_KEYS].sort(),
      'AblationReport 최상위 필드 변경 시 isValidStoredAblationShape와 Test 32를 동시 갱신해야 합니다.',
    );
    assert.deepEqual(
      Object.keys(realPairedReport.eMinusU).sort(),
      [...PAIRED_METRIC_DIFF_KEYS].sort(),
      'PairedMetricDiffs 필드 변경 시 isValidPairedMetricDiffsShape와 Test 32를 동시 갱신해야 합니다.',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
