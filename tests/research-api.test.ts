/**
 * 전략 연구 백엔드(PR-2b: server/research/* · .local/research.sqlite · /api/research/*) 통합 테스트.
 *
 * 검증 범위:
 * 1. 물리 DB 격리(동일 경로 · 파일 심링크 · 부모 디렉터리 심링크 · 하드링크 · HTTP 서버 부팅) -> FORBIDDEN_SHARED_WORKSPACE_DB
 * 2. 초기 HTTP 엔드포인트(overview, datasets, 7종 시드 genomes, candidates 빈 목록, rsi-runs) 정상 응답
 * 3. L1 결정론 연구 라운드 실행 · 이벤트 순번(?after=seq) 조회 · 사전 등록 N_cumulative 실측 증가 · 동일 시드 챔피언 해시 100% 재현
 * 4. 멱등성(replayed: true vs 409 IDEMPOTENCY_HASH_MISMATCH) · 동시 실행 상한(429 CONCURRENCY_LIMIT_EXCEEDED) · CAS(409 REVISION_CONFLICT) · 일시정지/재개 · 실행 중 취소 부분 결과 보존 + 재취소 멱등 200
 * 5. 워커 타임아웃(TIMEOUT + terminate + lease 해제) 및 재시작 Stale Lease 복구(INTERRUPTED_REQUIRES_VERIFY, 자동 재개 없음)
 * 6. Stepping Stone 분기(POST /api/research/runs/:id/branch) -> 계통수 자식 노드(parentGenomeId, lineageId) 연결
 * 7. Shadow Arena 3모드(realtime vs accelerated vs batch) 전체 완주 시 finalLedgerHash 100% 일치 + Arena 취소
 * 8. Fail-Closed getRiskHalted() 가드(true · throw · 비-boolean 반환 시 Arena 생성/스텝 HALT_STOP 및 Candidate 생성 409 차단, 순수 연구 라운드는 허용)
 * 9. synthetic_regime_benchmark 및 41일 observed_daily_raw Candidate 승격 거부(정확한 사유 코드 + eligible: false + 읽기 전용 compatibleContractDto) 및 운영 workspace.sqlite 해시/mtime 변경 0건 · KIS 호출 0건 증명
 * 10. GET /api/research/rsi-runs (krdn/gon-stock03 필터링 · 비밀/호스트 절대경로 마스킹 · 심링크 탈출 차단 · 미존재 시 [])
 * 11. 악성/비정상 파라미터(경로 순회, URL, 쉘 문자, 범위 초과, 게놈 7개 초과 Arena 등) 400 Bad Request 및 CSRF 헤더 누락 403 거부
 * 12. 컴파일 산출물(.js 전용 디렉터리) 환경에서 new Worker('./research-worker.js') 실행 호환성 검증
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import {
  DEFAULT_BASELINE_GENOME_ID,
  ResearchStore,
} from '../server/research/research-store.ts';
import {
  createResearchService,
  type ResearchMountOptions,
} from '../server/research/routes.ts';
import { Store } from '../server/store.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import type { DailyRun, StoredBar } from '../shared/market-data.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const POST_HEADERS = {
  'Content-Type': 'application/json',
  'X-Workbench': 'local',
};

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function buildWeekdayYmdList(startYmd: string, count: number): string[] {
  const cursor = new Date(
    `${startYmd.slice(0, 4)}-${startYmd.slice(4, 6)}-${startYmd.slice(6, 8)}T00:00:00Z`,
  );
  const out: string[] = [];
  while (out.length < count) {
    const dow = cursor.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      out.push(cursor.toISOString().slice(0, 10).replaceAll('-', ''));
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

async function startResearchHttpServer(
  store: Store,
  researchOptions: ResearchMountOptions,
  onKisAttempt?: () => void,
) {
  const kis = new KisClient(
    { key: 'test-key', secret: 'test-secret', account: '00000000', product: '01' },
    async () => {
      onKisAttempt?.();
      throw new Error('연구 API는 KIS 네트워크를 절대 호출해서는 안 됩니다.');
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
    throw new Error('테스트 서버 포트 바인딩에 실패했습니다.');
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    port: address.port,
    get: (path: string) => fetch(`${baseUrl}${path}`),
    post: (path: string, body: unknown) =>
      fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: POST_HEADERS,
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

async function waitForRunTerminal(
  getFn: (path: string) => Promise<Response>,
  runId: string,
  timeoutMs = 20_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await getFn(`/api/research/runs/${runId}`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { run: Record<string, any>; trials: Array<Record<string, any>> };
    if (['completed', 'cancelled', 'failed'].includes(data.run.state)) {
      return data;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`연구 라운드 완료 대기 시간 초과: ${runId}`);
}

test('물리 DB 격리: 동일 경로 · 파일 심링크 · 부모 디렉터리 심링크 · 하드링크 · 서버 부팅 시 즉시 FORBIDDEN_SHARED_WORKSPACE_DB 거부', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-db-iso-'));
  try {
    const realDir = join(tmpDir, 'real');
    mkdirSync(realDir, { recursive: true });
    const workspacePath = join(realDir, 'workspace.sqlite');

    // 1) 파일 미생성 상태에서 동일 경로 거부
    assert.throws(
      () => new ResearchStore({ researchDbPath: workspacePath, workspaceDbPath: workspacePath }),
      (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
    );

    // 2) 미생성 타깃을 가리키는 파일 심링크(dangling symlink) 거부
    const danglingSym = join(tmpDir, 'dangling-research.sqlite');
    symlinkSync(workspacePath, danglingSym);
    assert.throws(
      () => new ResearchStore({ researchDbPath: danglingSym, workspaceDbPath: workspacePath }),
      (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
    );

    // 운영 Store 실제 파일 생성 후 재검증
    const opStore = new Store(workspacePath);
    try {
      // 3) 실존 파일 동일 경로 거부
      assert.throws(
        () => new ResearchStore({ researchDbPath: workspacePath, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // 4) 실존 파일 심링크 거부
      const fileSym = join(tmpDir, 'sym-research.sqlite');
      symlinkSync(workspacePath, fileSym);
      assert.throws(
        () => new ResearchStore({ researchDbPath: fileSym, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // 5) 부모 디렉터리 심링크 경유 거부
      const symParentDir = join(tmpDir, 'sym-parent');
      symlinkSync(realDir, symParentDir);
      assert.throws(
        () =>
          new ResearchStore({
            researchDbPath: join(symParentDir, 'workspace.sqlite'),
            workspaceDbPath: workspacePath,
          }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // 6) 동일 inode 하드링크 거부
      const hardlinkPath = join(tmpDir, 'hardlink-research.sqlite');
      linkSync(workspacePath, hardlinkPath);
      assert.throws(
        () => new ResearchStore({ researchDbPath: hardlinkPath, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // 7) makeServer 부팅 시점 즉시 차단 확인
      assert.throws(
        () =>
          makeServer(
            opStore,
            KisClient.fromEnvironment(),
            [0],
            undefined,
            undefined,
            undefined,
            undefined,
            { researchDbPath: workspacePath },
          ),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );
    } finally {
      opStore.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('전 엔드포인트 통합: 초기 상태 · 결정론 챔피언 해시 재현 · 사전 등록 N_cumulative 증가 · Stepping Stone 분기 · Ablation · 게놈 등록', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-api-e2e-'));
  const workspacePath = join(tmpDir, 'workspace.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');
  const missingRsiDir = join(tmpDir, 'nonexistent-rsi-dir');

  const opStore = new Store(workspacePath);
  opStore.close(); // WAL 체크포인트 고정 상태에서 초기 파일 스냅샷 확보

  const beforeHash = sha256File(workspacePath);
  const beforeMtime = statSync(workspacePath).mtimeMs;

  const liveOpStore = new Store(workspacePath);
  let kisCalls = 0;

  // 재오픈 전 운영 Store가 정상 초기화된 시점의 해시/mtime도 함께 기록
  const activeWsHashBefore = sha256File(workspacePath);
  const activeWsMtimeBefore = statSync(workspacePath).mtimeMs;

  const srv = await startResearchHttpServer(
    liveOpStore,
    {
      researchDbPath: researchPath,
      workspaceDbPath: workspacePath,
      getRiskHalted: () => false,
      rsiDir: missingRsiDir,
    },
    () => {
      kisCalls += 1;
    },
  );

  try {
    // 1) 초기 overview / datasets / 7종 시드 genomes / 빈 candidates / 미존재 rsi-runs
    const ovRes = await srv.get('/api/research/overview');
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as Record<string, any>;
    assert.equal(ov.counts.seeds, 7);
    assert.equal(ov.counts.genomes, 7);
    assert.equal(ov.counts.candidates, 0);
    assert.equal(ov.nCumulative, 0);
    assert.equal(ov.promotionStageCeiling, 'paper_probation');
    assert.equal(ov.allowedStages.includes('live'), false);

    const dsRes = await srv.get('/api/research/datasets');
    assert.equal(dsRes.status, 200);
    const dsBody = (await dsRes.json()) as { datasets: Array<Record<string, any>> };
    assert.equal(dsBody.datasets.length, 2);
    assert.equal(dsBody.datasets[0]!.id, 'synthetic-regime-benchmark');
    assert.equal(dsBody.datasets[0]!.tradingDays, 1000);
    assert.equal(dsBody.datasets[1]!.id, 'observed-daily-local');
    assert.equal(dsBody.datasets[1]!.tradingDays, 0);

    const genListRes = await srv.get('/api/research/genomes');
    assert.equal(genListRes.status, 200);
    const genList = (await genListRes.json()) as { genomes: Array<Record<string, any>> };
    assert.equal(genList.genomes.length, 7);

    const candListRes = await srv.get('/api/research/candidates');
    assert.equal(candListRes.status, 200);
    assert.deepEqual(((await candListRes.json()) as any).candidates, []);

    const rsiEmptyRes = await srv.get('/api/research/rsi-runs');
    assert.equal(rsiEmptyRes.status, 200);
    assert.deepEqual(((await rsiEmptyRes.json()) as any).runs, []);

    // 2) 시드 게놈 단건 조회 + 새 게놈 등록 + U/H/E Ablation 조회
    const baseGenomeRes = await srv.get(`/api/research/genomes/${DEFAULT_BASELINE_GENOME_ID}`);
    assert.equal(baseGenomeRes.status, 200);
    const baseGenomeData = (await baseGenomeRes.json()) as Record<string, any>;
    assert.equal(baseGenomeData.genome.genomeId, DEFAULT_BASELINE_GENOME_ID);

    const customLegacyGenome = fromLegacyStrategy({
      code: '900001',
      rule: { kind: 'ma_crossover', maType: 'ema', fast: 7, slow: 28 },
      origin: 'api_test',
    });
    const postGenRes = await srv.post('/api/research/genomes', { genome: customLegacyGenome });
    assert.equal(postGenRes.status, 200);
    const postGenBody = (await postGenRes.json()) as Record<string, any>;
    assert.equal(postGenBody.genome.genomeId, customLegacyGenome.id);

    const ablRes = await srv.get(`/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`);
    assert.equal(ablRes.status, 200);
    const ablBody = (await ablRes.json()) as Record<string, any>;
    assert.equal(ablBody.genomeId, DEFAULT_BASELINE_GENOME_ID);
    assert.ok(ablBody.ablation.arms.U && ablBody.ablation.arms.H && ablBody.ablation.arms.E);

    // 3) 1차 연구 라운드 실행 (202 Accepted) + 이벤트 순번(?after=seq) 조회
    const run1StartRes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'det-repro-seed-01',
      mode: 'evolution',
      budgetPreset: 'quick',
    });
    assert.equal(run1StartRes.status, 202);
    const run1Created = (await run1StartRes.json()) as { run: Record<string, any>; replayed: boolean };
    assert.equal(run1Created.replayed, false);

    const run1Done = await waitForRunTerminal(srv.get, run1Created.run.id);
    assert.equal(run1Done.run.state, 'completed');
    assert.equal(run1Done.trials.length, 4);
    assert.ok(run1Done.trials.every((t: any) => t.status === 'scored'));
    assert.equal(run1Done.run.summary.nCumulative, 4);

    // 이벤트 단조 증가 순번 및 TRIAL_REGISTERED 선행 등록 검증
    const evAllRes = await srv.get(`/api/research/runs/${run1Created.run.id}/events?after=0`);
    assert.equal(evAllRes.status, 200);
    const evAll = (await evAllRes.json()) as { lastSeq: number; events: Array<Record<string, any>> };
    assert.ok(evAll.events.length >= 10);
    for (let i = 0; i < evAll.events.length; i++) {
      assert.equal(evAll.events[i]!.seq, i + 1);
    }
    const firstRegSeq = evAll.events.find((e) => e.eventType === 'TRIAL_REGISTERED')!.seq;
    const firstScoredSeq = evAll.events.find((e) => e.eventType === 'ITERATION_SCORED')!.seq;
    assert.ok(firstRegSeq < firstScoredSeq, '반드시 평가 완료 전 TRIAL_REGISTERED가 먼저 기록되어야 합니다.');

    const evTailRes = await srv.get(`/api/research/runs/${run1Created.run.id}/events?after=4`);
    assert.equal(evTailRes.status, 200);
    const evTail = (await evTailRes.json()) as { events: Array<Record<string, any>> };
    assert.ok(evTail.events.every((e) => e.seq > 4));

    // 4) 동일 시드·파라미터 재실행 시 결정론 챔피언 해시 100% 일치 + N_cumulative 실측 증가(4 -> 8)
    const run2StartRes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'det-repro-seed-01',
      mode: 'evolution',
      budgetPreset: 'quick',
    });
    assert.equal(run2StartRes.status, 202);
    const run2Created = (await run2StartRes.json()) as { run: Record<string, any> };
    const run2Done = await waitForRunTerminal(srv.get, run2Created.run.id);
    assert.equal(run2Done.run.state, 'completed');
    assert.equal(
      run2Done.run.summary.championHash,
      run1Done.run.summary.championHash,
      '동일 입력 시 결정론 챔피언 해시가 일치해야 합니다.',
    );
    assert.equal(
      run2Done.run.summary.championGenomeId,
      run1Done.run.summary.championGenomeId,
      '동일 입력 시 결정론 챔피언 게놈 ID가 일치해야 합니다.',
    );
    assert.equal(run2Done.run.summary.nCumulative, 8);
    assert.ok(run2Done.run.summary.nCumulative > run1Done.run.summary.nCumulative);

    // 5) Stepping Stone 분기 (POST /api/research/runs/:id/branch) -> 계통수 자식 노드 생성 확인
    const branchRes = await srv.post(`/api/research/runs/${run1Created.run.id}/branch`, {
      seed: 'branch-child-seed-01',
      budgetPreset: 'quick',
    });
    assert.equal(branchRes.status, 202);
    const branchCreated = (await branchRes.json()) as {
      run: Record<string, any>;
      parentGenomeId: string;
      lineageId: string;
    };
    assert.equal(branchCreated.parentGenomeId, run1Done.run.summary.championGenomeId);

    const branchDone = await waitForRunTerminal(srv.get, branchCreated.run.id);
    assert.equal(branchDone.run.state, 'completed');

    // GET /api/research/runs 목록 조회 검증
    const runsListRes = await srv.get('/api/research/runs?limit=10&state=completed');
    assert.equal(runsListRes.status, 200);
    const runsList = ((await runsListRes.json()) as any).runs as Array<Record<string, any>>;
    assert.equal(runsList.length, 3);

    const parentNodeRes = await srv.get(`/api/research/genomes/${branchCreated.parentGenomeId}`);
    assert.equal(parentNodeRes.status, 200);
    const parentNodeBody = (await parentNodeRes.json()) as {
      genome: Record<string, any>;
      children: Array<Record<string, any>>;
    };
    assert.ok(parentNodeBody.children.length >= 1, '분기 실행 후 계통수 자식 노드가 존재해야 합니다.');
    assert.ok(
      parentNodeBody.children.every(
        (ch) =>
          ch.parentGenomeId === branchCreated.parentGenomeId &&
          ch.lineageId === parentNodeBody.genome.lineageId,
      ),
    );

    // 운영 workspace.sqlite 무변경 및 KIS 미호출 확인
    assert.equal(kisCalls, 0);
    assert.equal(liveOpStore.tradingPlan('strategy'), undefined);
    assert.equal(liveOpStore.tradingPlan('once'), undefined);
    assert.equal(sha256File(workspacePath), activeWsHashBefore);
    assert.equal(statSync(workspacePath).mtimeMs, activeWsMtimeBefore);
    void beforeHash;
    void beforeMtime;
  } finally {
    await srv.close();
    liveOpStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('멱등성(replayed / 409) · 동시 실행 상한(429) · CAS(409 REVISION_CONFLICT) · 일시정지/재개 · 취소 부분 결과 보존 및 재취소 멱등 200', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-cas-'));
  const workspacePath = join(tmpDir, 'workspace.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');
  const opStore = new Store(workspacePath);

  const srv = await startResearchHttpServer(opStore, {
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getRiskHalted: () => false,
    maxConcurrentRuns: 1,
    iterationDelayMs: 65,
  });

  try {
    // 1) idempotencyKey 등록 + 동일 본문 재요청(replayed: true) + 다른 본문(409 IDEMPOTENCY_HASH_MISMATCH)
    const idemBody = {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'idem-seed-1',
      mode: 'evolution',
      budgetPreset: 'quick',
      idempotencyKey: 'idem-key-alpha-001',
    };
    const r1 = await srv.post('/api/research/runs', idemBody);
    assert.equal(r1.status, 202);
    const r1Json = (await r1.json()) as { run: Record<string, any>; replayed: boolean };
    assert.equal(r1Json.replayed, false);

    // 활성 실행 중에도 동일 idempotencyKey + 동일 본문은 429가 아니라 200 replayed: true여야 함
    const rReplay = await srv.post('/api/research/runs', idemBody);
    assert.equal(rReplay.status, 200);
    const rReplayJson = (await rReplay.json()) as { run: Record<string, any>; replayed: boolean };
    assert.equal(rReplayJson.replayed, true);
    assert.equal(rReplayJson.run.id, r1Json.run.id);

    // 동일 idempotencyKey + 상이한 본문 -> 409 IDEMPOTENCY_HASH_MISMATCH
    const rMismatch = await srv.post('/api/research/runs', {
      ...idemBody,
      seed: 'different-seed-999',
    });
    assert.equal(rMismatch.status, 409);
    const rMismatchJson = (await rMismatch.json()) as { code: string };
    assert.equal(rMismatchJson.code, 'IDEMPOTENCY_HASH_MISMATCH');

    // 2) 동시 실행 상한 초과(maxConcurrentRuns: 1 상태에서 신규 run 요청) -> 429 CONCURRENCY_LIMIT_EXCEEDED
    const rLimit = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'concurrent-2',
      budgetPreset: 'quick',
    });
    assert.equal(rLimit.status, 429);
    const rLimitJson = (await rLimit.json()) as { code: string };
    assert.equal(rLimitJson.code, 'CONCURRENCY_LIMIT_EXCEEDED');

    // 3) pause / resume expectedRevision 불일치(409 REVISION_CONFLICT) 및 정상 일시정지/재개
    const badPause = await srv.post(`/api/research/runs/${r1Json.run.id}/pause`, {
      expectedRevision: 999,
    });
    assert.equal(badPause.status, 409);
    assert.equal(((await badPause.json()) as any).code, 'REVISION_CONFLICT');

    const curRunState = ((await (await srv.get(`/api/research/runs/${r1Json.run.id}`)).json()) as any).run;
    const okPause = await srv.post(`/api/research/runs/${r1Json.run.id}/pause`, {
      expectedRevision: curRunState.revision,
    });
    assert.equal(okPause.status, 200);
    const pausedRun = ((await okPause.json()) as any).run;
    assert.equal(pausedRun.state, 'paused');

    const badResume = await srv.post(`/api/research/runs/${r1Json.run.id}/resume`, {
      expectedRevision: 999,
    });
    assert.equal(badResume.status, 409);
    assert.equal(((await badResume.json()) as any).code, 'REVISION_CONFLICT');

    const okResume = await srv.post(`/api/research/runs/${r1Json.run.id}/resume`, {
      expectedRevision: pausedRun.revision,
    });
    assert.equal(okResume.status, 200);
    const finishedAfterResume = await waitForRunTerminal(srv.get, r1Json.run.id);
    assert.equal(finishedAfterResume.run.state, 'completed');

    // 4) 실행 중 취소 시 부분 결과 보존 + 이미 cancelled인 run 재취소 시 멱등 200 반환
    const cancelTargetStart = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'cancel-partial-seed',
      mode: 'evolution',
      budgetPreset: 'deep',
    });
    assert.equal(cancelTargetStart.status, 202);
    const cancelRunId = ((await cancelTargetStart.json()) as any).run.id as string;

    // 최소 1건 이상 채점(ITERATION_SCORED)될 때까지 대기 후 취소
    let snapshotBeforeCancel: any = null;
    const waitDeadline = Date.now() + 10_000;
    while (Date.now() < waitDeadline) {
      const check = (await (await srv.get(`/api/research/runs/${cancelRunId}`)).json()) as any;
      if (check.run.progress.completedIterations >= 1 && check.run.state === 'running') {
        snapshotBeforeCancel = check;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(snapshotBeforeCancel, '취소 전 최소 1개 이상의 iteration이 완료되어야 합니다.');

    const badCancelRev = await srv.post(`/api/research/runs/${cancelRunId}/cancel`, {
      expectedRevision: 9999,
    });
    assert.equal(badCancelRev.status, 409);
    assert.equal(((await badCancelRev.json()) as any).code, 'REVISION_CONFLICT');

    const prevRev = snapshotBeforeCancel.run.revision as number;
    const cancelRes1 = await srv.post(`/api/research/runs/${cancelRunId}/cancel`, {
      expectedRevision: prevRev,
    });
    assert.equal(cancelRes1.status, 200);
    const cancelBody1 = (await cancelRes1.json()) as { run: Record<string, any>; replayed: boolean };
    assert.equal(cancelBody1.run.state, 'cancelled');
    assert.equal(cancelBody1.replayed, false);

    // 부분 결과(채점 완료된 trial 및 이벤트) 보존 확인
    const afterCancel = (await (await srv.get(`/api/research/runs/${cancelRunId}`)).json()) as {
      run: Record<string, any>;
      trials: Array<Record<string, any>>;
    };
    assert.equal(afterCancel.run.state, 'cancelled');
    assert.ok(afterCancel.trials.some((t) => t.status === 'scored'), '이미 채점된 부분 trial이 보존되어야 합니다.');
    assert.ok(afterCancel.run.progress.completedIterations >= 1);

    // 재취소 요청(이전 expectedRevision 및 빈 본문 모두) -> 멱등 200 OK 반환
    const cancelRes2 = await srv.post(`/api/research/runs/${cancelRunId}/cancel`, {
      expectedRevision: prevRev,
    });
    assert.equal(cancelRes2.status, 200);
    const cancelBody2 = (await cancelRes2.json()) as { run: Record<string, any>; replayed: boolean };
    assert.equal(cancelBody2.replayed, true);
    assert.equal(cancelBody2.run.state, 'cancelled');

    const cancelRes3 = await srv.post(`/api/research/runs/${cancelRunId}/cancel`, {});
    assert.equal(cancelRes3.status, 200);
    assert.equal(((await cancelRes3.json()) as any).replayed, true);
  } finally {
    await srv.close();
    opStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('워커 타임아웃(TIMEOUT) 종료 및 부팅 시 Stale Lease 잔존 running 라운드 복구(INTERRUPTED_REQUIRES_VERIFY)', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-recovery-'));
  const workspacePath = join(tmpDir, 'workspace.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');
  const opStore = new Store(workspacePath);

  // 1) 워커 타임아웃 검증
  const srv = await startResearchHttpServer(opStore, {
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getRiskHalted: () => false,
    runTimeoutMs: 60,
    iterationDelayMs: 400,
  });

  try {
    const started = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'timeout-seed',
      budgetPreset: 'quick',
    });
    assert.equal(started.status, 202);
    const runId = ((await started.json()) as any).run.id as string;

    const failedDone = await waitForRunTerminal(srv.get, runId, 10_000);
    assert.equal(failedDone.run.state, 'failed');
    assert.equal(failedDone.run.errorCode, 'TIMEOUT');
    assert.equal(failedDone.run.leaseOwner, null);
    assert.equal(failedDone.run.leaseExpiresAt, null);
  } finally {
    await srv.close();
  }

  // 2) Stale lease 잔존 running 레코드 삽입 후 새 서비스 초기화 -> 자동 재개 없이 INTERRUPTED_REQUIRES_VERIFY 전환 검증
  const rawDb = new DatabaseSync(researchPath);
  const staleRunId = 'run-stale-crash-001';
  try {
    const pastIso = new Date(Date.now() - 120_000).toISOString();
    rawDb
      .prepare(
        `INSERT INTO research_runs (
          id, idempotency_key, request_hash, state, revision,
          lease_owner, lease_expires_at, fencing_token,
          dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
          parent_genome_id, config_json, progress_json, summary_json, error_code,
          created_at, updated_at
        ) VALUES (?, NULL, 'hash-stale', 'running', 2, 'dead-owner', ?, 1,
          'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
          'stale-seed', 'evolution', 'quick', ?, '{}',
          '{"completedIterations":1,"totalIterations":4,"currentGenomeId":"x","championGenomeId":"x","championScore":null,"championDeterministicHash":null,"lastTrialId":null}',
          NULL, NULL, ?, ?)`,
      )
      .run(staleRunId, pastIso, DEFAULT_BASELINE_GENOME_ID, pastIso, pastIso);

    rawDb
      .prepare(
        `INSERT INTO research_trials (
          trial_id, run_id, lineage_id, genome_id, parent_genome_id,
          family, unconstrained, status, created_at
        ) VALUES ('trial-stale-1', ?, 'lin-stale', ?, NULL, 'single_rule', 1, 'registered', ?)`,
      )
      .run(staleRunId, DEFAULT_BASELINE_GENOME_ID, pastIso);
  } finally {
    rawDb.close();
  }

  const rebootedService = createResearchService({
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getRiskHalted: () => false,
  });
  try {
    const recovered = rebootedService.store.getRunOrThrow(staleRunId);
    assert.equal(recovered.state, 'failed');
    assert.equal(recovered.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');
    assert.equal(recovered.leaseOwner, null);
    assert.equal(recovered.leaseExpiresAt, null);

    const events = rebootedService.store.listRunEventsAfter(staleRunId, 0);
    assert.ok(events.events.some((e) => e.eventType === 'RUN_INTERRUPTED_RECOVERY'));

    const trials = rebootedService.store.listTrialsForRun(staleRunId);
    assert.equal(trials[0]?.status, 'failed');
  } finally {
    await rebootedService.close();
    opStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Shadow Arena 3모드(realtime vs accelerated vs batch) finalLedgerHash 100% 일치 및 Fail-Closed Risk Halted 가드 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-arena-'));
  const workspacePath = join(tmpDir, 'workspace.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');
  const opStore = new Store(workspacePath);

  let riskHookImpl: () => unknown = () => false;
  const srv = await startResearchHttpServer(opStore, {
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getRiskHalted: () => riskHookImpl(),
  });

  try {
    const genomes = ((await (await srv.get('/api/research/genomes')).json()) as any).genomes as Array<
      Record<string, any>
    >;
    const selectedIds = genomes.slice(0, 3).map((g) => g.genomeId as string);
    assert.equal(selectedIds.length, 3);

    const hashesByMode: Record<string, string> = {};
    const standingsByMode: Record<string, unknown> = {};

    for (const speedMode of ['realtime', 'accelerated', 'batch'] as const) {
      const startRes = await srv.post('/api/research/arena/start', {
        genomeIds: selectedIds,
        datasetId: 'synthetic-regime-benchmark',
        speedMode,
      });
      assert.equal(startRes.status, 200);
      let arena = ((await startRes.json()) as any).arena as Record<string, any>;
      assert.equal(arena.state, 'ready');

      let safetySteps = 0;
      while (arena.state !== 'completed') {
        safetySteps += 1;
        assert.ok(safetySteps <= 100, `${speedMode} 스텝 루프 상한 초과`);
        const stepRes = await srv.post(`/api/research/arena/${arena.id}/step`, {});
        assert.equal(stepRes.status, 200);
        arena = ((await stepRes.json()) as any).arena;
      }

      assert.equal(arena.tapeCursor, arena.totalBars);
      assert.equal(typeof arena.finalLedgerHash, 'string');
      assert.equal(arena.finalLedgerHash.length, 64);
      hashesByMode[speedMode] = arena.finalLedgerHash;
      standingsByMode[speedMode] = arena.standings;
    }

    assert.equal(
      hashesByMode.realtime,
      hashesByMode.accelerated,
      'realtime과 accelerated의 finalLedgerHash가 100% 동일해야 합니다.',
    );
    assert.equal(
      hashesByMode.accelerated,
      hashesByMode.batch,
      'accelerated와 batch의 finalLedgerHash가 100% 동일해야 합니다.',
    );
    assert.deepEqual(standingsByMode.realtime, standingsByMode.batch);

    // GET /api/research/arena 목록 조회 검증
    const arenaListRes = await srv.get('/api/research/arena?limit=10&state=completed');
    assert.equal(arenaListRes.status, 200);
    const arenaList = ((await arenaListRes.json()) as any).sessions as Array<Record<string, any>>;
    assert.equal(arenaList.length, 3);

    // 진행 중 Arena 취소 및 재취소 멱등 검증
    const cancelArenaStart = await srv.post('/api/research/arena/start', {
      genomeIds: selectedIds.slice(0, 2),
      speedMode: 'realtime',
    });
    const cancelArenaId = ((await cancelArenaStart.json()) as any).arena.id as string;
    await srv.post(`/api/research/arena/${cancelArenaId}/step`, {});
    const cRes1 = await srv.post(`/api/research/arena/${cancelArenaId}/cancel`, {});
    assert.equal(cRes1.status, 200);
    assert.equal(((await cRes1.json()) as any).arena.state, 'cancelled');
    const cRes2 = await srv.post(`/api/research/arena/${cancelArenaId}/cancel`, {});
    assert.equal(cRes2.status, 200);
    assert.equal(((await cRes2.json()) as any).replayed, true);

    // 진행 중 Arena에서 risk.halted 감지 -> HALT_STOP 이벤트 + halted_at_seq 영속 정지 + 409
    riskHookImpl = () => false;
    const midHaltStart = await srv.post('/api/research/arena/start', {
      genomeIds: selectedIds.slice(0, 2),
      speedMode: 'realtime',
    });
    const midHaltId = ((await midHaltStart.json()) as any).arena.id as string;
    const step1 = await srv.post(`/api/research/arena/${midHaltId}/step`, {});
    assert.equal(step1.status, 200);
    const cursorAfterStep1 = ((await step1.json()) as any).arena.tapeCursor as number;
    assert.equal(cursorAfterStep1, 25);

    riskHookImpl = () => true;
    const haltStepRes = await srv.post(`/api/research/arena/${midHaltId}/step`, {});
    assert.equal(haltStepRes.status, 409);
    const haltStepBody = (await haltStepRes.json()) as Record<string, any>;
    assert.equal(haltStepBody.code, 'RISK_HALTED_BLOCKED');

    const persistedHalted = ((await (await srv.get(`/api/research/arena/${midHaltId}`)).json()) as any)
      .arena as Record<string, any>;
    assert.equal(persistedHalted.state, 'halted');
    assert.equal(typeof persistedHalted.haltedAtSeq, 'number');
    const haltEv = persistedHalted.events.find((e: any) => e.type === 'HALT_STOP');
    assert.ok(haltEv, 'HALT_STOP 제어 이벤트가 영속 기록되어야 합니다.');
    assert.equal(haltEv.seq, persistedHalted.haltedAtSeq);
    assert.equal(haltEv.barIndex, cursorAfterStep1);

    // Fail-Closed 전 케이스(true, throw, undefined, null, 문자열 'false', 숫자 0):
    // Arena 시작 및 Candidate 생성은 409로 차단하되, 순수 연구 라운드(POST /api/research/runs)는 허용!
    const pureRunStart = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'allowed-while-halted',
      budgetPreset: 'quick',
    });
    assert.equal(pureRunStart.status, 202, '위험 정지 중에도 순수 연구 라운드 실행은 허용되어야 합니다.');
    const pureRunId = ((await pureRunStart.json()) as any).run.id as string;
    const pureRunDone = await waitForRunTerminal(srv.get, pureRunId);
    assert.equal(pureRunDone.run.state, 'completed');

    const failClosedProbes: Array<() => unknown> = [
      () => true,
      () => {
        throw new Error('risk state read failure');
      },
      () => undefined,
      () => null,
      () => 'false',
      () => 0,
    ];

    for (const probe of failClosedProbes) {
      riskHookImpl = probe;

      const blockedArena = await srv.post('/api/research/arena/start', {
        genomeIds: selectedIds.slice(0, 2),
        speedMode: 'batch',
      });
      assert.equal(blockedArena.status, 409);
      assert.equal(((await blockedArena.json()) as any).code, 'RISK_HALTED_BLOCKED');

      const blockedCand = await srv.post(`/api/research/runs/${pureRunId}/candidates`, {});
      assert.equal(blockedCand.status, 409);
      const blockedCandBody = (await blockedCand.json()) as Record<string, any>;
      assert.ok(
        blockedCandBody.code === 'HALTED_BLOCKED' ||
          blockedCandBody.errorCode === 'RISK_HALTED_BLOCKED',
      );
      assert.ok(blockedCandBody.reasons.includes('HALTED_BLOCKED'));
    }
  } finally {
    await srv.close();
    opStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('승격 가드(PromotionGuard): synthetic_regime_benchmark 및 41거래일 observed_daily_raw 승격 거부와 운영 workspace.sqlite 무변경 증명', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-promo-'));
  const workspacePath = join(tmpDir, 'workspace41.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');

  // 1) 운영 workspace41.sqlite에 41거래일 원주가(observed_daily_raw) 수집본 사전 구성
  const dates41 = buildWeekdayYmdList('20260901', 41);
  const setupStore = new Store(workspacePath);
  const dailyRun: DailyRun = {
    id: 'daily-41-005930',
    code: '005930',
    from: dates41[0]!,
    to: dates41[dates41.length - 1]!,
    adjustment: 'raw',
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt: '2026-11-28T07:00:00.000Z',
    captureDate: '20261128',
    nextDate: null,
    coverageComplete: true,
    quality: {
      state: 'unverified',
      missingDates: [],
      unexpectedDates: [],
      candidateMissingDates: [],
      duplicates: 0,
      emptyWindows: [],
    },
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      complete: true,
      observedAt: '2026-11-28T07:00:05.000Z',
      lastSuccessAt: '2026-11-28T07:00:05.000Z',
      staleAfterMs: 60_000,
      error: null,
      pages: 1,
    },
  };
  const bars41: StoredBar[] = dates41.map((date, idx) => ({
    code: '005930',
    date,
    open: 70_000 + idx * 100,
    high: 70_500 + idx * 100,
    low: 69_500 + idx * 100,
    close: 70_200 + idx * 100,
    volume: 1_500_000 + idx * 10_000,
    collectedAt: '2026-11-28T07:00:05.000Z',
    source: 'kis-rest',
    adjustment: 'raw',
  }));
  setupStore.saveDaily(dailyRun, bars41);
  setupStore.close();

  // 운영 workspace41.sqlite의 바이트 해시 및 mtime 스냅샷 고정(절대 열지 않고 경로만 주입해 0-touch 증명!)
  const wsHashBefore = sha256File(workspacePath);
  const wsMtimeBefore = statSync(workspacePath).mtimeMs;

  const dummyMemoryStore = new Store(':memory:');
  let kisCalls = 0;

  const srv = await startResearchHttpServer(
    dummyMemoryStore,
    {
      researchDbPath: researchPath,
      workspaceDbPath: workspacePath,
      getWorkspaceDbPath: () => workspacePath,
      getRiskHalted: () => false,
    },
    () => {
      kisCalls += 1;
    },
  );

  try {
    // 2) datasets에서 41거래일 observed_daily_raw 읽기 전용 인식 확인
    const dsRes = await srv.get('/api/research/datasets');
    assert.equal(dsRes.status, 200);
    const datasets = ((await dsRes.json()) as any).datasets as Array<Record<string, any>>;
    const obsDs = datasets.find((d) => d.id === 'observed-daily-local')!;
    assert.equal(obsDs.available, true);
    assert.equal(obsDs.tradingDays, 41);
    assert.equal(obsDs.datasetKind, 'observed_daily_raw');
    assert.equal(obsDs.promotable, false);
    assert.equal(obsDs.sufficiencyStatus, 'INSUFFICIENT_DATA');

    // 3) 41일 observed-daily-local 연구 라운드 실행 -> 가짜 점수 없이 INSUFFICIENT_DATA 진단 종료
    const obsRunRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'obs-41-honest',
      budgetPreset: 'quick',
    });
    assert.equal(obsRunRes.status, 202);
    const obsRunId = ((await obsRunRes.json()) as any).run.id as string;
    const obsDone = await waitForRunTerminal(srv.get, obsRunId);
    assert.equal(obsDone.run.state, 'completed');
    assert.equal(obsDone.run.errorCode, 'INSUFFICIENT_DATA');
    assert.equal(obsDone.run.summary.status, 'INSUFFICIENT_DATA');
    assert.equal(obsDone.run.summary.championScore, null);

    const obsEvents = ((await (await srv.get(`/api/research/runs/${obsRunId}/events?after=0`)).json()) as any)
      .events as Array<Record<string, any>>;
    assert.ok(obsEvents.some((e) => e.eventType === 'DIAGNOSTIC_INSUFFICIENT_DATA'));

    // 4) 41일 observed_daily_raw Candidate 생성 -> eligible: false + INSUFFICIENT_DATA + RAW_NOT_PROMOTABLE
    const obsCandRes = await srv.post(`/api/research/runs/${obsRunId}/candidates`, {});
    assert.equal(obsCandRes.status, 200);
    const obsCand = ((await obsCandRes.json()) as any).candidate as Record<string, any>;
    assert.equal(obsCand.eligible, false);
    assert.equal(obsCand.primaryReason, 'INSUFFICIENT_DATA');
    assert.ok(obsCand.reasons.includes('INSUFFICIENT_DATA'));
    assert.ok(obsCand.reasons.includes('RAW_NOT_PROMOTABLE'));
    assert.notEqual(obsCand.recommendedStage, 'live');
    assert.equal(obsCand.artifactHash.length, 64);

    // 5) synthetic_regime_benchmark 라운드 실행 + 레거시 호환 단일 종목 게놈 Candidate 평가
    const compatSingleGenome = fromLegacyStrategy({
      code: '005930',
      rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 20 },
      overlay: { chandelier: { atrPeriod: 14, atrMultiplier: 3 } },
      origin: 'compat_test',
    });
    const saveCompatRes = await srv.post('/api/research/genomes', { genome: compatSingleGenome });
    assert.equal(saveCompatRes.status, 200);

    const synthRunRes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'synth-cand-check',
      budgetPreset: 'quick',
    });
    const synthRunId = ((await synthRunRes.json()) as any).run.id as string;
    await waitForRunTerminal(srv.get, synthRunId);

    const synthCandRes = await srv.post(`/api/research/runs/${synthRunId}/candidates`, {
      genomeId: compatSingleGenome.id,
    });
    assert.equal(synthCandRes.status, 200);
    const synthCand = ((await synthCandRes.json()) as any).candidate as Record<string, any>;
    assert.equal(synthCand.eligible, false);
    assert.equal(synthCand.primaryReason, 'SYNTHETIC_NOT_PROMOTABLE');
    assert.ok(synthCand.reasons.includes('SYNTHETIC_NOT_PROMOTABLE'));
    assert.equal(synthCand.compatibleContractDto.readOnly, true);
    assert.equal(synthCand.compatibleContractDto.code, '005930');
    assert.equal(synthCand.compatibleContractDto.tradingSettingsDraftTemplate.terms.kind, 'strategy');

    const candList = ((await (await srv.get('/api/research/candidates')).json()) as any)
      .candidates as Array<Record<string, any>>;
    assert.equal(candList.length, 2);

    // 6) 운영 workspace41.sqlite 바이트 해시·mtime 변경 0건 및 KIS 호출 0건 증명!
    assert.equal(kisCalls, 0);
    assert.equal(sha256File(workspacePath), wsHashBefore, '운영 workspace.sqlite 파일 해시가 단 1바이트도 변경되어서는 안 됩니다.');
    assert.equal(statSync(workspacePath).mtimeMs, wsMtimeBefore, '운영 workspace.sqlite mtime이 변경되어서는 안 됩니다.');
  } finally {
    await srv.close();
    dummyMemoryStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /api/research/rsi-runs: krdn/gon-stock03 필터링 · 비밀/호스트 경로 마스킹 · 심링크 순회 차단 · 악성 파라미터 400 거부', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-rsi-sec-'));
  const workspacePath = join(tmpDir, 'workspace.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');
  const rsiDir = join(tmpDir, 'rsi-state');
  mkdirSync(rsiDir, { recursive: true });

  // 1) 대상 프로젝트(krdn/gon-stock03) 런 — 의도적으로 호스트 절대경로 및 비밀 토큰 포함
  const stockRunDir = join(rsiDir, 'rsi-20261202T2100-aabbcc');
  mkdirSync(stockRunDir, { recursive: true });
  writeFileSync(
    join(stockRunDir, 'program.lock.json'),
    JSON.stringify({
      schema: 'rsi-program-lock/1',
      runId: 'rsi-20261202T2100-aabbcc',
      runDir: '/home/gon/.local/state/gon-orca-bots/rsi/rsi-20261202T2100-aabbcc',
      trustedBaseSha: 'c9a5a1135ad784bf7953b79814c173b48e0d285a',
      lockSha256: 'baf59169bd18228a0ba6fb1a3c4c7fbb16edc0f866795035def0702f68eb1ff9',
      contract: { project: 'krdn/gon-stock03' },
    }),
    'utf8',
  );
  const ledgerLines = [
    JSON.stringify({
      schema: 'rsi-ledger/2',
      type: 'run_start',
      runId: 'rsi-20261202T2100-aabbcc',
      lineageId: 'lin-test-stock03',
      project: 'krdn/gon-stock03',
      worktree: '/home/gon/secret-worktree/gon-stock03',
      branch: 'rsi/climb-test',
      sandbox: 'bwrap',
      startedAtKst: '2026-12-02T21:00:00+09:00',
      baseline: { train: 52.1, holdout: 44.5 },
    }),
    JSON.stringify({
      schema: 'rsi-ledger/2',
      type: 'iteration',
      iteration: 1,
      nodeId: 'node-1',
      parentNodeId: null,
      hypothesis:
        '가설 메모 /Users/alice/private/key.pem KIS_APP_SECRET=ultra_secret_kis_999 INFISICAL_TOKEN=st.secret_infisical_token_123456',
      action: 'KEEP',
      reasonCode: 'SCORE_IMPROVED_AND_VERIFIED',
      scores: { trainAfter: 56.4, trainDelta: 4.3, holdout: 46.2, holdoutDelta: 1.7 },
      loggedAtKst: '2026-12-02T21:00:05+09:00',
    }),
    JSON.stringify({
      schema: 'rsi-ledger/2',
      type: 'run_end',
      stopReason: 'BUDGET_EXHAUSTED',
      finalHeadSha: 'efbd5fcaaa2832ad6b9843cb20d627af8948f734',
      keptCount: 1,
      revertedCount: 0,
      errorCount: 0,
      initialScore: 52.1,
      finalScore: 56.4,
      initialHoldoutScore: 44.5,
      finalHoldoutScore: 46.2,
      endedAtKst: '2026-12-02T21:00:10+09:00',
    }),
  ];
  writeFileSync(join(stockRunDir, 'ledger.jsonl'), ledgerLines.join('\n') + '\n', 'utf8');
  writeFileSync(
    join(stockRunDir, 'digest.txt'),
    '요약 /home/gon/leak DATABASE_URL=postgres://admin:pw123@127.0.0.1:5432/db Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload1234.sig5678',
    'utf8',
  );

  // 2) 타 프로젝트 런(반드시 제외되어야 함)
  const otherRunDir = join(rsiDir, 'rsi-20261202T2105-other');
  mkdirSync(otherRunDir, { recursive: true });
  writeFileSync(
    join(otherRunDir, 'summary.json'),
    JSON.stringify({ runId: 'rsi-other', project: 'krdn/orca-chat-tts', initialScore: 10, finalScore: 90 }),
    'utf8',
  );

  // 3) 외부 디렉터리를 가리키는 심볼릭 링크 탈출 시도(반드시 무시되어야 함)
  const outsideDir = join(tmpDir, 'outside-secret');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(
    join(outsideDir, 'summary.json'),
    JSON.stringify({ runId: 'rsi-escaped', project: 'krdn/gon-stock03', initialScore: 1, finalScore: 99 }),
    'utf8',
  );
  symlinkSync(outsideDir, join(rsiDir, 'rsi-symlink-escape'));

  const opStore = new Store(workspacePath);
  const srv = await startResearchHttpServer(opStore, {
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getRiskHalted: () => false,
    rsiDir,
  });

  try {
    const res = await srv.get('/api/research/rsi-runs');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { runs: Array<Record<string, any>> };
    assert.equal(body.runs.length, 1);
    assert.equal(body.runs[0]!.runId, 'rsi-20261202T2100-aabbcc');
    assert.equal(body.runs[0]!.project, 'krdn/gon-stock03');
    assert.equal(body.runs[0]!.finalScore, 56.4);

    const serialized = JSON.stringify(body);
    for (const leaked of [
      'ultra_secret_kis_999',
      'st.secret_infisical_token_123456',
      'pw123',
      'payload1234',
      '/home/gon',
      '/Users/alice',
      'rsi-escaped',
      'orca-chat-tts',
    ]) {
      assert.equal(
        serialized.includes(leaked),
        false,
        `민감 정보 또는 비허용 항목('${leaked}')이 응답에 노출되어서는 안 됩니다.`,
      );
    }

    // 악성/비정상 파라미터 400 Bad Request 검증
    const badGetPaths = [
      '/api/research/runs/..%2foverview',
      '/api/research/runs?limit=0',
      '/api/research/runs?limit=9999',
      '/api/research/runs?unknown=1',
      '/api/research/genomes?stage=live',
      `/api/research/runs/${DEFAULT_BASELINE_GENOME_ID}/events?after=-1`,
      '/api/research/genomes/bad;shell',
    ];
    for (const p of badGetPaths) {
      const badRes = await srv.get(p);
      assert.equal(badRes.status, 400, `경로 '${p}'는 400으로 거부되어야 합니다.`);
    }

    const badPostPayloads: Array<[string, unknown]> = [
      ['/api/research/runs', { datasetId: '/etc/passwd' }],
      ['/api/research/runs', { datasetId: 'http://127.0.0.1/evil.json' }],
      ['/api/research/runs', { seed: '../traversal' }],
      ['/api/research/runs', { seed: 'cmd;whoami' }],
      ['/api/research/runs', { seed: 'file:///tmp/a' }],
      ['/api/research/runs', { budgetPreset: 'infinite' }],
      ['/api/research/runs', { mode: 'live_trade' }],
      ['/api/research/runs', { extraUnknownKey: 123 }],
      [
        '/api/research/arena/start',
        {
          // 7개 초과(7개) 게놈 거절 검증
          genomeIds: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'],
        },
      ],
      ['/api/research/arena/start', { genomeIds: [] }],
      ['/api/research/arena/start', { genomeIds: [DEFAULT_BASELINE_GENOME_ID], speedMode: 'warp' }],
    ];

    for (const [p, payload] of badPostPayloads) {
      const badRes = await srv.post(p, payload);
      assert.equal(badRes.status, 400, `POST '${p}' (${JSON.stringify(payload)})는 400이어야 합니다.`);
    }

    // 잘못된 JSON 문자열 -> 400, X-Workbench 누락 -> 403
    const malformedJsonRes = await fetch(`${srv.baseUrl}/api/research/runs`, {
      method: 'POST',
      headers: POST_HEADERS,
      body: '{invalid-json',
    });
    assert.equal(malformedJsonRes.status, 400);

    const missingHeaderRes = await fetch(`${srv.baseUrl}/api/research/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(missingHeaderRes.status, 403);
  } finally {
    await srv.close();
    opStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('빌드 산출물(.js 전용 디렉터리) 환경에서 new Worker("./research-worker.js")가 정상 실행되고 동일 챔피언 해시를 재현한다', async () => {
  const tmpBuildRoot = mkdtempSync(join(tmpdir(), 'gon-research-js-build-'));
  try {
    const outDir = join(tmpBuildRoot, 'dist-server');
    const tempTsconfigPath = join(tmpBuildRoot, 'tsconfig.research-build.json');
    writeFileSync(
      join(tmpBuildRoot, 'package.json'),
      JSON.stringify({ type: 'module' }) + '\n',
      'utf8',
    );
    writeFileSync(
      tempTsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2023',
          lib: ['ES2023'],
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          skipLibCheck: true,
          noEmit: false,
          rewriteRelativeImportExtensions: true,
          verbatimModuleSyntax: true,
          rootDir: REPO_ROOT,
          outDir,
          typeRoots: [join(REPO_ROOT, 'node_modules', '@types')],
          types: ['node'],
        },
        include: [
          join(REPO_ROOT, 'shared', 'quant', '*.ts'),
          join(REPO_ROOT, 'server', 'research', '*.ts'),
        ],
      }),
      'utf8',
    );

    const tscBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
    execFileSync(tscBin, ['-p', tempTsconfigPath], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });

    const compiledWorkerJs = join(outDir, 'server', 'research', 'research-worker.js');
    const compiledWorkerTs = join(outDir, 'server', 'research', 'research-worker.ts');
    assert.equal(existsSync(compiledWorkerJs), true, 'research-worker.js 컴파일 산출물이 생성되어야 합니다.');
    assert.equal(existsSync(compiledWorkerTs), false, '산출물 디렉터리에는 .ts 파일이 없어야 합니다.');

    const compiledRoutesUrl = pathToFileURL(
      join(outDir, 'server', 'research', 'routes.js'),
    ).href;
    const compiledModule = (await import(compiledRoutesUrl)) as {
      createResearchService: typeof createResearchService;
    };

    const wsPath = join(tmpBuildRoot, 'ws.sqlite');
    const resPath = join(tmpBuildRoot, 'res.sqlite');
    const seedsDir = join(REPO_ROOT, 'rsi', 'seeds');

    const svc = compiledModule.createResearchService({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      seedsDir,
      getRiskHalted: () => false,
    });

    try {
      const started = svc.runner.startRun({
        datasetId: 'synthetic-regime-benchmark',
        seed: 'det-repro-seed-01',
        mode: 'evolution',
        budgetPreset: 'quick',
      });
      const deadline = Date.now() + 15_000;
      let finalRun = svc.store.getRunOrThrow(started.run.id);
      while (!['completed', 'failed', 'cancelled'].includes(finalRun.state) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        finalRun = svc.store.getRunOrThrow(started.run.id);
      }

      assert.equal(finalRun.state, 'completed');
      assert.equal(finalRun.summary?.completedIterations, 4);
      assert.equal(typeof finalRun.summary?.championHash, 'string');
      assert.equal(finalRun.summary?.championHash.length, 64);

      // TS 원본 서비스 실행 결과와 JS 빌드 산출물 실행 결과의 챔피언 해시 100% 일치 대조
      const tsSvc = createResearchService({
        researchDbPath: join(tmpBuildRoot, 'res-ts.sqlite'),
        workspaceDbPath: join(tmpBuildRoot, 'ws-ts.sqlite'),
        seedsDir,
        getRiskHalted: () => false,
      });
      try {
        const tsStarted = tsSvc.runner.startRun({
          datasetId: 'synthetic-regime-benchmark',
          seed: 'det-repro-seed-01',
          mode: 'evolution',
          budgetPreset: 'quick',
        });
        let tsFinal = tsSvc.store.getRunOrThrow(tsStarted.run.id);
        while (!['completed', 'failed', 'cancelled'].includes(tsFinal.state) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 20));
          tsFinal = tsSvc.store.getRunOrThrow(tsStarted.run.id);
        }
        assert.equal(tsFinal.state, 'completed');
        assert.equal(
          finalRun.summary?.championHash,
          tsFinal.summary?.championHash,
          'TS 직접 실행과 JS 빌드 산출물 워커 실행의 결정론 챔피언 해시가 동일해야 합니다.',
        );
      } finally {
        await tsSvc.close();
      }
    } finally {
      await svc.close();
    }
  } finally {
    rmSync(tmpBuildRoot, { recursive: true, force: true });
  }
});
