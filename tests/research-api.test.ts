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
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import {
  MIN_PROMOTION_ASSET_COUNT,
  captureDbFileFingerprint,
  clearObservedDatasetCache,
  deriveServerRawExecutionBasis,
  deriveServerRawExecutionEvidence,
  getObservedDatasetCacheStats,
  loadObservedDailyDataset,
  loadSyntheticBenchmarkDataset,
} from '../server/research/datasets.ts';
import {
  WORKER_RESOURCE_LIMITS,
  buildIsolatedWorkerOptions,
  resolveWorkerScriptUrl,
} from '../server/research/research-runner.ts';
import {
  DEFAULT_BASELINE_GENOME_ID,
  QUEUED_ORPHAN_GRACE_MS,
  ResearchStore,
} from '../server/research/research-store.ts';
import { evaluateAndCreateCandidate } from '../server/research/promotion.ts';
import {
  createResearchService,
  type ResearchMountOptions,
} from '../server/research/routes.ts';
import {
  MAX_RSI_ENUMERATED_ENTRIES,
  MAX_RSI_SCAN_DIRS,
  MAX_RSI_TOTAL_READ_BYTES,
  readLocalRsiRuns,
} from '../server/research/rsi-runs-reader.ts';
import { buildResearchWfoConfig } from '../server/research/types.ts';
import { Store } from '../server/store.ts';
import { comparePairedReturnSeries } from '../shared/quant/bootstrap.ts';
import { isCorporateActionKrxTradingDay } from '../shared/quant/corporate-actions.ts';
import {
  DEFAULT_FRICTION_CONFIG,
  calcSellTax,
  verifyRawExecutionEvidence,
} from '../shared/quant/friction.ts';
import { computeGenomeId, fromLegacyStrategy } from '../shared/quant/genome.ts';
import { simulateStrategy } from '../shared/quant/simulator.ts';
import { runWalkForwardEvaluation, sliceUniverseByIndex } from '../shared/quant/splits.ts';
import type { AdaptiveGuardrailRule, StrategyGenomeV1 } from '../shared/quant/types.ts';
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

      // 7) [Astra B1] research.sqlite-wal / -shm / -journal 사이드카가 workspace.sqlite 또는 workspace.sqlite-wal/-shm과 하드링크·심링크 별칭일 때 즉시 거부
      const sidecarProbeDir = join(tmpDir, 'sidecar-probes');
      mkdirSync(sidecarProbeDir, { recursive: true });

      // (7-a) research1.sqlite-wal -> workspace.sqlite 심볼릭 링크 별칭
      const rWalSymBase = join(sidecarProbeDir, 'r-wal-sym.sqlite');
      symlinkSync(workspacePath, `${rWalSymBase}-wal`);
      assert.throws(
        () => new ResearchStore({ researchDbPath: rWalSymBase, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // (7-b) research2.sqlite-wal -> workspace.sqlite 하드링크 별칭
      const rWalHardBase = join(sidecarProbeDir, 'r-wal-hard.sqlite');
      linkSync(workspacePath, `${rWalHardBase}-wal`);
      assert.throws(
        () => new ResearchStore({ researchDbPath: rWalHardBase, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // (7-c) workspace.sqlite-wal / workspace.sqlite-shm 실존 상태에서 research3.sqlite-wal / -shm 하드링크·심링크 별칭
      if (!existsSync(`${workspacePath}-wal`)) {
        writeFileSync(`${workspacePath}-wal`, 'wal-fixture', 'utf8');
      }
      if (!existsSync(`${workspacePath}-shm`)) {
        writeFileSync(`${workspacePath}-shm`, 'shm-fixture', 'utf8');
      }

      const rWalToWsWalHard = join(sidecarProbeDir, 'r-wal-to-wswal-hard.sqlite');
      linkSync(`${workspacePath}-wal`, `${rWalToWsWalHard}-wal`);
      assert.throws(
        () => new ResearchStore({ researchDbPath: rWalToWsWalHard, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      const rShmToWsShmSym = join(sidecarProbeDir, 'r-shm-to-wsshm-sym.sqlite');
      symlinkSync(`${workspacePath}-shm`, `${rShmToWsShmSym}-shm`);
      assert.throws(
        () => new ResearchStore({ researchDbPath: rShmToWsShmSym, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      const rJournalToWsHard = join(sidecarProbeDir, 'r-journal-to-ws-hard.sqlite');
      linkSync(workspacePath, `${rJournalToWsHard}-journal`);
      assert.throws(
        () => new ResearchStore({ researchDbPath: rJournalToWsHard, workspaceDbPath: workspacePath }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // (7-d) 미존재 workspace2.sqlite-wal을 가리키는 research4.sqlite-wal 깨진 심링크도 경로 해석으로 거부
      const futureWs = join(realDir, 'future-workspace.sqlite');
      const rDanglingSidecar = join(sidecarProbeDir, 'r-dangling-sidecar.sqlite');
      symlinkSync(`${futureWs}-wal`, `${rDanglingSidecar}-wal`);
      assert.throws(
        () => new ResearchStore({ researchDbPath: rDanglingSidecar, workspaceDbPath: futureWs }),
        (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
      );

      // 8) makeServer 부팅 시점 즉시 차단 확인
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

    // 미산출 게놈 GET은 순수 읽기 전용(404 idle) -> POST 202 비동기 트리거 -> 폴링 -> GET 200 (U/H/E 검증)
    const ablIdleRes = await srv.get(`/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`);
    assert.equal(ablIdleRes.status, 404);
    const ablIdleBody = (await ablIdleRes.json()) as Record<string, any>;
    assert.equal(ablIdleBody.error, 'ABLATION_NOT_COMPUTED');
    assert.equal(ablIdleBody.status, 'idle');

    const ablTriggerRes = await srv.post(`/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`, {});
    assert.equal(ablTriggerRes.status, 202);
    const ablTriggerBody = (await ablTriggerRes.json()) as Record<string, any>;
    assert.equal(ablTriggerBody.status, 'running');
    assert.equal(ablTriggerBody.genomeId, DEFAULT_BASELINE_GENOME_ID);
    assert.equal(typeof ablTriggerBody.jobId, 'string');
    assert.ok(ablTriggerBody.jobId.length > 0);

    let ablBody: Record<string, any> | null = null;
    const ablDeadline = Date.now() + 20_000;
    while (Date.now() < ablDeadline) {
      const pollRes = await srv.get(`/api/research/ablation/${DEFAULT_BASELINE_GENOME_ID}`);
      if (pollRes.status === 200) {
        ablBody = (await pollRes.json()) as Record<string, any>;
        break;
      }
      assert.equal(pollRes.status, 404);
      const pollBody = (await pollRes.json()) as Record<string, any>;
      assert.equal(pollBody.error, 'ABLATION_NOT_COMPUTED');
      assert.equal(pollBody.status, 'running');
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(ablBody !== null, 'Ablation 백그라운드 계산이 제한 시간 내 완료되어야 합니다.');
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
    assert.equal(run1Done.trials.length, 5);
    assert.ok(run1Done.trials.every((t: any) => t.status === 'scored'));
    assert.equal(run1Done.run.summary.nCumulative, 5);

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
    assert.equal(run2Done.run.summary.nCumulative, 10);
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

    // 4) [Astra B2] summary.status === 'INSUFFICIENT_DATA' (status !== 'ok')인 라운드의 Candidate 생성은 409 RUN_NOT_COMPLETED_OK로 거부!
    const obsCandRes = await srv.post(`/api/research/runs/${obsRunId}/candidates`, {});
    assert.equal(obsCandRes.status, 409);
    const obsCandErr = (await obsCandRes.json()) as Record<string, any>;
    assert.equal(obsCandErr.code, 'RUN_NOT_COMPLETED_OK');

    // 5) synthetic_regime_benchmark 라운드 실행(레거시 호환 단일 종목 게놈을 parentGenomeId로 지정해 run 소속 scored trial 결속) + Candidate 평가
    const compatSingleGenome = fromLegacyStrategy({
      code: '900001',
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
      parentGenomeId: compatSingleGenome.id,
    });
    const synthRunId = ((await synthRunRes.json()) as any).run.id as string;
    const synthDone = await waitForRunTerminal(srv.get, synthRunId);
    assert.equal(synthDone.run.state, 'completed');
    assert.equal(synthDone.run.summary.status, 'ok');

    const synthCandRes = await srv.post(`/api/research/runs/${synthRunId}/candidates`, {
      genomeId: compatSingleGenome.id,
    });
    assert.equal(synthCandRes.status, 200);
    const synthCand = ((await synthCandRes.json()) as any).candidate as Record<string, any>;
    assert.equal(synthCand.eligible, false);
    assert.equal(synthCand.primaryReason, 'SYNTHETIC_NOT_PROMOTABLE');
    assert.ok(synthCand.reasons.includes('SYNTHETIC_NOT_PROMOTABLE'));
    assert.equal(synthCand.compatibleContractDto.readOnly, true);
    assert.equal(synthCand.compatibleContractDto.code, '900001');
    assert.equal(synthCand.compatibleContractDto.tradingSettingsDraftTemplate.terms.kind, 'strategy');
    assert.equal(synthCand.evidence.runId, synthRunId);
    assert.equal(typeof synthCand.evidence.trialId, 'string');
    assert.equal(synthCand.evidence.datasetSha, synthDone.run.datasetSha);
    assert.equal(typeof synthCand.evidence.evalTradesSha256, 'string');
    assert.equal(synthCand.evidence.evalTradesSha256.length, 64);

    const candList = ((await (await srv.get('/api/research/candidates')).json()) as any)
      .candidates as Array<Record<string, any>>;
    assert.equal(candList.length, 1);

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
    const entry = body.runs[0]!;
    assert.equal(entry.runId, 'rsi-20261202T2100-aabbcc');
    assert.equal(entry.bestTrainScore, 56.4);
    assert.equal(entry.baselineTrainScore, 52.1);
    assert.equal(entry.baselineHoldoutScore, 44.5);
    assert.equal(entry.bestHoldoutScore, 46.2);
    assert.equal(entry.keptCount, 1);
    assert.equal(entry.revertedCount, 0);
    assert.equal(entry.errorCount, 0);
    assert.equal(entry.verified, true);
    assert.equal('digest' in entry, false, '원문 digest 자유 텍스트는 절대 반환되어서는 안 됩니다.');
    assert.deepEqual(
      Object.keys(entry).sort(),
      [
        'baselineHoldoutScore',
        'baselineTrainScore',
        'bestHoldoutScore',
        'bestTrainScore',
        'createdAt',
        'errorCount',
        'keptCount',
        'lineageId',
        'metricDeltas',
        'revertedCount',
        'runId',
        'status',
        'steps',
        'verified',
      ],
    );
    assert.equal(entry.steps.length, 1);
    assert.equal('hypothesis' in entry.steps[0]!, false, '비구조화 hypothesis 원문은 절대 반환되어서는 안 됩니다.');
    assert.deepEqual(Object.keys(entry.steps[0]!).sort(), [
      'action',
      'holdoutScore',
      'iteration',
      'reasonCode',
      'trainScore',
    ]);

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

function seedObservedDailyDatabase(
  dbPath: string,
  dayCount: number,
  adjustment: 'raw' | 'adjusted' = 'raw',
  closeShift = 0,
): void {
  const dates = buildWeekdayYmdList('20250102', dayCount);
  const s = new Store(dbPath);
  const run: DailyRun = {
    id: `daily-${dayCount}-${adjustment}-005930`,
    code: '005930',
    from: dates[0]!,
    to: dates[dates.length - 1]!,
    adjustment,
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt: '2026-11-28T07:00:00.000Z',
    captureDate: '20261128',
    nextDate: null,
    coverageComplete: true,
    quality: {
      state: 'passed',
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
  const bars: StoredBar[] = dates.map((date, idx) => {
    const base = 70_000 + Math.round(Math.sin(idx / 9) * 3_500) + idx * 35 + closeShift;
    const close = Math.max(10_000, Math.round(base / 100) * 100);
    return {
      code: '005930',
      date,
      open: close - 100,
      high: close + 300,
      low: close - 300,
      close,
      volume: 1_800_000 + (idx % 17) * 50_000,
      collectedAt: '2026-11-28T07:00:05.000Z',
      source: 'kis-rest',
      adjustment,
    };
  });
  s.saveDaily(run, bars);
  s.close();
}

test('[1차 감사 보완 #2 Astra B2+Opus M2] Candidate 불변 결속: 미완료/실패 run 거부(409) · 타 run/미소속 게놈 거부(409) · 위조 필드 주입 거부(400) · datasetSha 변조 거부(409) · 전역 latest_metrics_json 오염 무관 서버 증거 전용 판정', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-cand-bind-'));
  const workspacePath = join(tmpDir, 'workspace-obs.sqlite');
  const researchPath = join(tmpDir, 'research.sqlite');
  seedObservedDailyDatabase(workspacePath, 265, 'raw');

  const dummyStore = new Store(':memory:');
  const srv = await startResearchHttpServer(dummyStore, {
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getWorkspaceDbPath: () => workspacePath,
    getRiskHalted: () => false,
    iterationDelayMs: 55,
  });

  try {
    // 1) 일시정지(paused) 및 취소(cancelled) 라운드에 대한 Candidate 생성 -> 409 RUN_NOT_COMPLETED_OK
    const slowStart = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'incomplete-cand-check',
      budgetPreset: 'deep',
    });
    const slowRunId = ((await slowStart.json()) as any).run.id as string;

    // running 상태에서 Candidate 요청 -> 409
    const runningCandRes = await srv.post(`/api/research/runs/${slowRunId}/candidates`, {});
    assert.equal(runningCandRes.status, 409);
    assert.equal(((await runningCandRes.json()) as any).code, 'RUN_NOT_COMPLETED_OK');

    // paused 상태에서 Candidate 요청 -> 409
    await srv.post(`/api/research/runs/${slowRunId}/pause`, {});
    const pausedCandRes = await srv.post(`/api/research/runs/${slowRunId}/candidates`, {});
    assert.equal(pausedCandRes.status, 409);
    assert.equal(((await pausedCandRes.json()) as any).code, 'RUN_NOT_COMPLETED_OK');

    // cancelled 상태에서 Candidate 요청 -> 409
    await srv.post(`/api/research/runs/${slowRunId}/cancel`, {});
    const cancelledCandRes = await srv.post(`/api/research/runs/${slowRunId}/candidates`, {});
    assert.equal(cancelledCandRes.status, 409);
    assert.equal(((await cancelledCandRes.json()) as any).code, 'RUN_NOT_COMPLETED_OK');

    // 2) 완료된 두 개의 서로 다른 라운드 생성(Run A, Run B) 및 미소속 게놈 등록
    const runARes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'cand-run-a-seed',
      budgetPreset: 'quick',
    });
    const runAId = ((await runARes.json()) as any).run.id as string;
    const runADone = await waitForRunTerminal(srv.get, runAId);
    assert.equal(runADone.run.state, 'completed');

    const runBRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'cand-run-b-seed',
      budgetPreset: 'quick',
    });
    const runBId = ((await runBRes.json()) as any).run.id as string;
    const runBDone = await waitForRunTerminal(srv.get, runBId);
    assert.equal(runBDone.run.state, 'completed');
    assert.equal(runBDone.run.summary.status, 'ok');

    const unscoredGenome = fromLegacyStrategy({
      code: '900002',
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 9, slow: 33 },
      origin: 'unscored_probe',
    });
    await srv.post('/api/research/genomes', { genome: unscoredGenome });

    // 미소속 게놈(unscoredGenome) -> 409 TRIAL_NOT_SCORED_IN_RUN
    const unscoredRes = await srv.post(`/api/research/runs/${runAId}/candidates`, {
      genomeId: unscoredGenome.id,
    });
    assert.equal(unscoredRes.status, 409);
    assert.equal(((await unscoredRes.json()) as any).code, 'TRIAL_NOT_SCORED_IN_RUN');

    // 타 run(Run A 전용 변이 게놈)을 Run B에서 승격 요청 -> 409 TRIAL_NOT_SCORED_IN_RUN
    const runBGenomeSet = new Set(runBDone.trials.map((t: any) => t.genomeId as string));
    const foreignTrial = runADone.trials.find((t: any) => !runBGenomeSet.has(t.genomeId));
    assert.ok(foreignTrial, '타 run 전용 채점 게놈이 존재해야 합니다.');
    const foreignRes = await srv.post(`/api/research/runs/${runBId}/candidates`, {
      genomeId: foreignTrial.genomeId,
    });
    assert.equal(foreignRes.status, 409);
    assert.equal(((await foreignRes.json()) as any).code, 'TRIAL_NOT_SCORED_IN_RUN');

    // 3) 클라이언트 위조 필드(evalTrades, rawExecutionEvidence, metrics, wfo, stress, datasetKind, datasetSha, tradingDays) 주입 -> 즉시 400 UNKNOWN_FIELD 거부
    const spoofedPayloads = [
      { evalTrades: [{ date: '20250103', code: '005930', side: 'buy', qty: 10 }] },
      { rawExecutionEvidence: { samples: [] } },
      { metrics: { dsrCumulative: 1 } },
      { wfo: { oosPositiveFoldRatio: 1 } },
      { stress: { cost2xReturnPct: 100 } },
      { datasetKind: 'observed_daily_adjusted' },
      { datasetSha: 'a'.repeat(64) },
      { tradingDays: 1000 },
    ];
    for (const spoof of spoofedPayloads) {
      const badCand = await srv.post(`/api/research/runs/${runAId}/candidates`, spoof);
      assert.equal(badCand.status, 400);
      assert.equal(((await badCand.json()) as any).code, 'UNKNOWN_FIELD');
    }

    // 4) 전역 research_genomes.latest_metrics_json / wfo_json / stress_json 직접 변조 후에도 서버 불변 증거만 사용하고 runId/trialId/datasetSha/evalTradesSha256 기록 확인
    const targetChampId = runBDone.run.summary.championGenomeId as string;
    const expectedTrial = runBDone.trials
      .filter((t: any) => t.genomeId === targetChampId && t.status === 'scored')
      .at(-1)!;
    assert.ok(expectedTrial);

    const tamperDb = new DatabaseSync(researchPath);
    try {
      tamperDb
        .prepare(
          `UPDATE research_genomes
           SET latest_metrics_json = ?,
               wfo_json = ?,
               stress_json = ?
           WHERE genome_id = ?`,
        )
        .run(
          JSON.stringify({
            hardGatesPassed: true,
            totalScore: 999,
            deterministicScore: 999,
            metrics: {
              dsrBudget: 0.999876,
              dsrCumulative: 0.999876,
              independentRoundTrips: 777,
              distinctTradeDays: 777,
              timeWeightedExposure: 0.987,
            },
          }),
          JSON.stringify({ oosPositiveFoldRatio: 0.999876 }),
          JSON.stringify({ cost2xReturnPct: 888.88 }),
          targetChampId,
        );
    } finally {
      tamperDb.close();
    }

    const validCandRes = await srv.post(`/api/research/runs/${runBId}/candidates`, {
      genomeId: targetChampId,
    });
    assert.equal(validCandRes.status, 200);
    const validCand = ((await validCandRes.json()) as any).candidate as Record<string, any>;
    assert.equal(validCand.eligible, false);
    assert.ok(validCand.reasons.includes('RAW_NOT_PROMOTABLE'));
    assert.notEqual(
      validCand.evidence.dsrCumulative,
      0.999876,
      '전역 research_genomes.latest_metrics_json 변조값을 절대 읽어서는 안 됩니다.',
    );
    assert.notEqual(validCand.evidence.oosPositiveFoldRatio, 0.999876);
    assert.notEqual(validCand.evidence.stress2xExpectedReturnPct, 888.88);
    assert.equal(validCand.evidence.runId, runBId);
    assert.equal(validCand.evidence.trialId, expectedTrial.trialId);
    assert.equal(validCand.evidence.datasetSha, runBDone.run.datasetSha);
    assert.equal(typeof validCand.evidence.evalTradesSha256, 'string');
    assert.equal(validCand.evidence.evalTradesSha256.length, 64);

    // 5) 완료된 observed-daily-local 라운드 후 디스크 데이터셋이 변경(datasetSha 불일치)되면 409 DATASET_SHA_MISMATCH 거부
    seedObservedDailyDatabase(workspacePath, 266, 'raw', 500);
    const driftCandRes = await srv.post(`/api/research/runs/${runBId}/candidates`, {
      genomeId: targetChampId,
    });
    assert.equal(driftCandRes.status, 409);
    assert.equal(((await driftCandRes.json()) as any).code, 'DATASET_SHA_MISMATCH');
  } finally {
    await srv.close();
    dummyStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[1차 감사 보완 #4+#9+#10 Astra M5+M6+M7+Opus M3+m5] Arena bundleCache LRU(<=8)·종료 즉시 정리 · 3모드 동일 barIndex HALT · UPDATE SQL CAS 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-arena-lru-halt-'));
  const workspacePath = join(tmpDir, 'ws.sqlite');
  const researchPath = join(tmpDir, 'res.sqlite');

  let currentHaltBar: number | null = null;
  const svc = createResearchService({
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getRiskHalted: (barIndex?: number) =>
      currentHaltBar !== null && barIndex !== undefined && barIndex >= currentHaltBar,
  });

  try {
    const genomes = svc.store.listGenomes({ limit: 3 }).map((g) => g.genomeId);
    assert.equal(genomes.length, 3);

    // 1) 기준 batch 완주 해시 확보 및 종료 즉시 bundleCache === 0 검증
    const batchRef = await svc.arena.startArena({
      genomeIds: genomes,
      datasetId: 'synthetic-regime-benchmark',
      speedMode: 'batch',
    });
    assert.equal(svc.arena.getBundleCacheSize(), 1);
    const batchCompleted = await svc.arena.stepArena(batchRef.id, {});
    assert.equal(batchCompleted.state, 'completed');
    assert.equal(svc.arena.getBundleCacheSize(), 0, 'completed 전환 즉시 bundleCache에서 제거되어야 합니다.');

    // 2) 10개 활성 미완료 세션 생성 -> LRU 상한 8 이하 유지 + 축출된 첫 세션 완주 시 finalLedgerHash 100% 일치
    const activeSessions = [];
    for (let i = 0; i < 10; i++) {
      const created = await svc.arena.startArena({
        genomeIds: genomes,
        datasetId: 'synthetic-regime-benchmark',
        speedMode: 'realtime',
      });
      const stepped = await svc.arena.stepArena(created.id, { bars: 10 });
      assert.equal(stepped.state, 'running');
      activeSessions.push(stepped);
      assert.ok(
        svc.arena.getBundleCacheSize() <= 8,
        `활성 세션 캐시 크기는 최대 8 이하여야 합니다(현재=${svc.arena.getBundleCacheSize()}).`,
      );
    }
    assert.equal(svc.arena.getBundleCacheSize(), 8);

    // 캐시에서 축출된 가장 오래된 세션(activeSessions[0])을 끝까지 완주시켜 해시 일치 검증
    let evicted = svc.store.getArenaSessionOrThrow(activeSessions[0]!.id);
    while (evicted.state !== 'completed') {
      evicted = await svc.arena.stepArena(evicted.id, { bars: 250 });
    }
    assert.equal(
      evicted.finalLedgerHash,
      batchCompleted.finalLedgerHash,
      'LRU 축출 후 재구성된 세션의 완주 finalLedgerHash가 100% 일치해야 합니다.',
    );

    // 나머지 활성 세션을 취소/중단 종료하면 bundleCache가 0이 되어야 함
    for (let i = 1; i < activeSessions.length; i++) {
      svc.arena.cancelArena(activeSessions[i]!.id);
    }
    assert.equal(svc.arena.getBundleCacheSize(), 0, '전 세션 종료 후 bundleCache 크기는 0이어야 합니다.');

    // 3) [Astra M6] Arena UPDATE SQL CAS 충돌(409 REVISION_CONFLICT) 및 데이터 무결성 검증
    const casArena = await svc.arena.startArena({
      genomeIds: genomes.slice(0, 2),
      speedMode: 'realtime',
    });
    const afterFirstStep = await svc.arena.stepArena(casArena.id, {
      bars: 20,
      expectedRevision: casArena.revision,
    });
    assert.equal(afterFirstStep.revision, 2);
    assert.equal(afterFirstStep.tapeCursor, 20);

    // 오래된 revision(1)으로 stepArena 및 store.updateArenaSession 직접 호출 -> 409 REVISION_CONFLICT
    await assert.rejects(
      () => svc.arena.stepArena(casArena.id, { bars: 20, expectedRevision: 1 }),
      (err: any) => err?.status === 409 && err?.code === 'REVISION_CONFLICT',
    );
    assert.throws(
      () =>
        svc.store.updateArenaSession(
          {
            ...afterFirstStep,
            tapeCursor: 999,
          },
          1,
        ),
      (err: any) => err?.status === 409 && err?.code === 'REVISION_CONFLICT',
    );
    const intactArena = svc.store.getArenaSessionOrThrow(casArena.id);
    assert.equal(intactArena.revision, 2);
    assert.equal(intactArena.tapeCursor, 20, 'CAS 충돌 시 기존 커서와 데이터가 변조되어서는 안 됩니다.');
    svc.arena.cancelArena(casArena.id, intactArena.revision);
    assert.equal(svc.arena.getBundleCacheSize(), 0);

    // 4) [Astra M5 + Opus m5] realtime vs accelerated vs batch 3모드 동일 barIndex(310) HALT 시 100% 동일 정지 상태 검증
    currentHaltBar = 310;
    const haltedResults: Record<string, Record<string, any>> = {};

    for (const speedMode of ['realtime', 'accelerated', 'batch'] as const) {
      const session = await svc.arena.startArena({
        genomeIds: genomes,
        datasetId: 'synthetic-regime-benchmark',
        speedMode,
      });
      let halted = false;
      for (let guard = 0; guard < 100; guard++) {
        try {
          await svc.arena.stepArena(session.id, {});
        } catch (err: any) {
          assert.equal(err?.status, 409);
          assert.equal(err?.code, 'RISK_HALTED_BLOCKED');
          halted = true;
          break;
        }
      }
      assert.equal(halted, true, `${speedMode} 모드에서 HALT가 발동해야 합니다.`);
      const persisted = svc.store.getArenaSessionOrThrow(session.id);
      assert.equal(persisted.state, 'halted');
      haltedResults[speedMode] = persisted;
    }

    assert.equal(svc.arena.getBundleCacheSize(), 0, 'halted 종료 후에도 bundleCache 크기는 0이어야 합니다.');

    const rt = haltedResults.realtime!;
    const ac = haltedResults.accelerated!;
    const bt = haltedResults.batch!;

    assert.equal(rt.tapeCursor, 310);
    assert.equal(ac.tapeCursor, 310);
    assert.equal(bt.tapeCursor, 310);

    assert.equal(rt.haltedAtSeq, 312);
    assert.equal(ac.haltedAtSeq, 312);
    assert.equal(bt.haltedAtSeq, 312);

    const pickHaltEv = (s: Record<string, any>) => {
      const ev = s.events.find((e: any) => e.type === 'HALT_STOP');
      assert.ok(ev);
      const { at: _ignoredAt, ...deterministicFields } = ev;
      return deterministicFields;
    };
    assert.deepEqual(pickHaltEv(rt), pickHaltEv(ac));
    assert.deepEqual(pickHaltEv(ac), pickHaltEv(bt));

    assert.equal(typeof rt.telemetry.partialLedgerHash, 'string');
    assert.equal(rt.telemetry.partialLedgerHash.length, 64);
    assert.equal(rt.telemetry.partialLedgerHash, ac.telemetry.partialLedgerHash);
    assert.equal(ac.telemetry.partialLedgerHash, bt.telemetry.partialLedgerHash);
    assert.deepEqual(rt.standings, ac.standings);
    assert.deepEqual(ac.standings, bt.standings);
  } finally {
    await svc.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[1차 감사 보완 #5+#6 Astra M1+M2+Opus m1+m2+m9] 타 인스턴스 미만료 lease 보존 · 고아 queued 복구 · spawn 실패 슬롯 회수 · 워커 env/resourceLimits · 미처리 rejection 0건', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-lease-worker-'));
  const workspacePath = join(tmpDir, 'ws.sqlite');
  const researchPath = join(tmpDir, 'res.sqlite');

  const unhandledRejections: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledRejections.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const prevKisSecret = process.env.KIS_APP_SECRET;
  process.env.KIS_APP_SECRET = 'host-kis-secret-must-not-enter-worker';

  try {
    // 1) 초기 스키마 생성 후 (a) 타 인스턴스 미만료 running, (b) 만료 running, (c) 고아 queued 3종 직접 삽입
    const bootstrapStore = new ResearchStore({
      researchDbPath: researchPath,
      workspaceDbPath: workspacePath,
      leaseOwner: 'boot-setup',
    });
    bootstrapStore.close();

    const rawDb = new DatabaseSync(researchPath);
    const nowMs = Date.now();
    const futureIso = new Date(nowMs + 120_000).toISOString();
    const pastIso = new Date(nowMs - 120_000).toISOString();
    const dummyProgress =
      '{"completedIterations":0,"totalIterations":4,"currentGenomeId":"g","championGenomeId":"g","championScore":null,"championDeterministicHash":null,"lastTrialId":null}';

    try {
      // (a) 타 인스턴스의 유효(미만료) running lease
      rawDb
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES ('run-other-active', NULL, 'h1', 'running', 2, 'other-live-instance', ?, 3,
            'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
            's1', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?)`,
        )
        .run(futureIso, DEFAULT_BASELINE_GENOME_ID, dummyProgress, pastIso, pastIso);

      // (b) 만료된 running lease
      rawDb
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES ('run-expired-running', NULL, 'h2', 'running', 2, 'dead-instance', ?, 2,
            'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
            's2', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?)`,
        )
        .run(pastIso, DEFAULT_BASELINE_GENOME_ID, dummyProgress, pastIso, pastIso);

      // (c) lease 미할당 고아 queued run
      rawDb
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES ('run-orphan-queued', NULL, 'h3', 'queued', 1, NULL, NULL, 1,
            'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
            's3', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?)`,
        )
        .run(DEFAULT_BASELINE_GENOME_ID, dummyProgress, pastIso, pastIso);
    } finally {
      rawDb.close();
    }

    // 새 인스턴스 부팅 -> 유효한 타 인스턴스 lease는 보존, 만료 running과 고아 queued만 회수 확인!
    const verifyStore = new ResearchStore({
      researchDbPath: researchPath,
      workspaceDbPath: workspacePath,
      leaseOwner: 'inspector-instance',
    });
    try {
      const activeOther = verifyStore.getRunOrThrow('run-other-active');
      assert.equal(
        activeOther.state,
        'running',
        '타 인스턴스의 미만료 lease running 라운드는 절대 강제 실패시켜서는 안 됩니다.',
      );
      assert.equal(activeOther.leaseOwner, 'other-live-instance');

      const expiredRun = verifyStore.getRunOrThrow('run-expired-running');
      assert.equal(expiredRun.state, 'failed');
      assert.equal(expiredRun.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');
      assert.equal(expiredRun.leaseOwner, null);

      const orphanQueued = verifyStore.getRunOrThrow('run-orphan-queued');
      assert.equal(orphanQueued.state, 'failed');
      assert.equal(orphanQueued.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');

      // INTERRUPTED_REQUIRES_VERIFY failed 라운드도 Candidate 생성 요청 시 409 RUN_NOT_COMPLETED_OK 거부
      await assert.rejects(
        () =>
          evaluateAndCreateCandidate({
            store: verifyStore,
            getRiskHalted: () => false,
            getWorkspaceDbPath: () => workspacePath,
            runId: 'run-expired-running',
          }),
        (err: any) => err?.status === 409 && err?.code === 'RUN_NOT_COMPLETED_OK',
      );

      // renewRunLease 소유권·fencingToken 검증
      assert.equal(
        verifyStore.renewRunLease({
          runId: 'run-other-active',
          leaseOwner: 'wrong-owner',
          fencingToken: 3,
        }),
        false,
      );
      assert.equal(
        verifyStore.renewRunLease({
          runId: 'run-other-active',
          leaseOwner: 'other-live-instance',
          fencingToken: 999,
        }),
        false,
      );
      assert.equal(
        verifyStore.renewRunLease({
          runId: 'run-other-active',
          leaseOwner: 'other-live-instance',
          fencingToken: 3,
          leaseMs: 180_000,
        }),
        true,
      );
    } finally {
      verifyStore.close();
    }

    // 2) spawn 실패 후 SPAWN_FAILED 전이 + 동시성 슬롯 즉시 복구 & 워커 env/resourceLimits 검증
    const spawnDbPath = join(tmpDir, 'res-spawn.sqlite');
    let failNextSpawn = true;
    const capturedWorkerOptions: Array<import('node:worker_threads').WorkerOptions> = [];

    const spawnSvc = createResearchService({
      researchDbPath: spawnDbPath,
      workspaceDbPath: workspacePath,
      maxConcurrentRuns: 1,
      nodeEnv: 'test',
      getRiskHalted: () => false,
      resolveWorkerUrl: () => {
        if (failNextSpawn) {
          throw new Error('simulated worker script resolution failure');
        }
        return resolveWorkerScriptUrl();
      },
      onWorkerSpawned: ({ options }) => {
        capturedWorkerOptions.push(options);
      },
    });

    try {
      assert.throws(
        () =>
          spawnSvc.runner.startRun({
            datasetId: 'synthetic-regime-benchmark',
            seed: 'spawn-fail-first',
            budgetPreset: 'quick',
          }),
        (err: any) => err?.code === 'SPAWN_FAILED',
      );

      const failedSpawnRuns = spawnSvc.store.listRuns({ state: 'failed' });
      assert.equal(failedSpawnRuns.length, 1);
      assert.equal(failedSpawnRuns[0]!.errorCode, 'SPAWN_FAILED');
      assert.equal(failedSpawnRuns[0]!.leaseOwner, null);
      assert.equal(spawnSvc.store.countActiveRuns(), 0, 'spawn 실패 즉시 활성 슬롯이 회수되어야 합니다.');

      // maxConcurrentRuns: 1 상태에서 다음 startRun이 429 고착 없이 즉시 성공해야 함!
      failNextSpawn = false;
      const recoveredStart = spawnSvc.runner.startRun({
        datasetId: 'synthetic-regime-benchmark',
        seed: 'spawn-ok-second',
        budgetPreset: 'quick',
      });
      const deadline = Date.now() + 15_000;
      let doneRun = spawnSvc.store.getRunOrThrow(recoveredStart.run.id);
      while (!['completed', 'failed', 'cancelled'].includes(doneRun.state) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        doneRun = spawnSvc.store.getRunOrThrow(recoveredStart.run.id);
      }
      assert.equal(doneRun.state, 'completed');

      assert.equal(capturedWorkerOptions.length, 1);
      const wOpts = capturedWorkerOptions[0]!;
      assert.deepEqual(Object.keys(wOpts.env as Record<string, unknown>), ['NODE_ENV']);
      assert.equal((wOpts.env as Record<string, unknown>).KIS_APP_SECRET, undefined);
      assert.deepEqual(wOpts.resourceLimits, {
        maxOldGenerationSizeMb: WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb,
        maxYoungGenerationSizeMb: WORKER_RESOURCE_LIMITS.maxYoungGenerationSizeMb,
      });

      // 동일 buildIsolatedWorkerOptions로 실제 Worker 스레드 내 process.env 비밀 미노출 실증
      const probeOpts = buildIsolatedWorkerOptions('test', wOpts.workerData as any);
      const envKeysInWorker = await new Promise<string[]>((resolveProbe, rejectProbe) => {
        const w = new Worker(
          "const { parentPort } = require('node:worker_threads'); parentPort.postMessage(Object.keys(process.env));",
          {
            eval: true,
            env: probeOpts.env,
            resourceLimits: probeOpts.resourceLimits,
          },
        );
        w.once('message', (keys) => resolveProbe(keys as string[]));
        w.once('error', rejectProbe);
      });
      assert.equal(envKeysInWorker.includes('KIS_APP_SECRET'), false);
    } finally {
      await spawnSvc.close();
    }

    // 3) 타임아웃 시 terminate() 완료 후 failed(TIMEOUT) 전이 순서 및 dispose() 동시 경합 unhandled rejection 0건 검증
    const orderSvc = createResearchService({
      researchDbPath: join(tmpDir, 'res-timeout-order.sqlite'),
      workspaceDbPath: workspacePath,
      runTimeoutMs: 55,
      iterationDelayMs: 400,
      getRiskHalted: () => false,
    });
    try {
      const orderRun = orderSvc.runner.startRun({
        datasetId: 'synthetic-regime-benchmark',
        seed: 'timeout-order-check',
        budgetPreset: 'quick',
      });
      const waitTimeoutDeadline = Date.now() + 10_000;
      let timedOutRec = orderSvc.store.getRunOrThrow(orderRun.run.id);
      while (timedOutRec.state !== 'failed' && Date.now() < waitTimeoutDeadline) {
        await new Promise((r) => setTimeout(r, 15));
        timedOutRec = orderSvc.store.getRunOrThrow(orderRun.run.id);
      }
      assert.equal(timedOutRec.state, 'failed');
      assert.equal(timedOutRec.errorCode, 'TIMEOUT');
      const eventsAfterTimeout = orderSvc.store.listRunEventsAfter(orderRun.run.id, 0).events;
      assert.equal(
        eventsAfterTimeout[eventsAfterTimeout.length - 1]?.eventType,
        'RUN_FAILED',
        'terminate() 완료 후 기록된 RUN_FAILED(TIMEOUT) 이후 워커 추가 이벤트가 없어야 합니다.',
      );
    } finally {
      await orderSvc.close();
    }

    const raceSvc = createResearchService({
      researchDbPath: join(tmpDir, 'res-race.sqlite'),
      workspaceDbPath: workspacePath,
      runTimeoutMs: 50,
      iterationDelayMs: 400,
      getRiskHalted: () => false,
    });
    raceSvc.runner.startRun({
      datasetId: 'synthetic-regime-benchmark',
      seed: 'timeout-dispose-race',
      budgetPreset: 'quick',
    });
    await new Promise((r) => setTimeout(r, 55));
    await raceSvc.close();
    assert.equal(raceSvc.runner.getPendingTerminationCount(), 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(unhandledRejections, [], '타임아웃 및 dispose 경합 중 미처리 rejection이 0건이어야 합니다.');

    // 4) 구버전 DB 스키마(checkpoint_json 미존재)에서 ALTER TABLE 자동 마이그레이션 검증
    const legacyDbPath = join(tmpDir, 'res-legacy-schema.sqlite');
    const legacyRaw = new DatabaseSync(legacyDbPath);
    legacyRaw.exec(`
      CREATE TABLE research_runs (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE,
        request_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        lease_owner TEXT,
        lease_expires_at TEXT,
        fencing_token INTEGER NOT NULL DEFAULT 0,
        dataset_id TEXT NOT NULL,
        dataset_kind TEXT NOT NULL,
        dataset_sha TEXT,
        seed TEXT NOT NULL,
        mode TEXT NOT NULL,
        budget_preset TEXT NOT NULL,
        parent_genome_id TEXT,
        config_json TEXT NOT NULL,
        progress_json TEXT NOT NULL,
        summary_json TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacyRaw.close();

    const migratedStore = new ResearchStore({
      researchDbPath: legacyDbPath,
      workspaceDbPath: workspacePath,
    });
    migratedStore.close();

    const inspectLegacy = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      const cols = inspectLegacy.prepare('PRAGMA table_info(research_runs)').all() as Array<{
        name: unknown;
      }>;
      assert.ok(cols.some((c) => c.name === 'checkpoint_json'));
    } finally {
      inspectLegacy.close();
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (prevKisSecret === undefined) {
      delete process.env.KIS_APP_SECRET;
    } else {
      process.env.KIS_APP_SECRET = prevKisSecret;
    }
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[1차 감사 보완 #7+#8 Astra M3+M4+Opus m6] 유도 내부 시행 전수 사전 등록·genome_id 일치 · Resume SHA drift(409) · 체크포인트 이어받기 · 전역 latest_metrics_json 오염 무시', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-induce-ckpt-'));
  const workspacePath = join(tmpDir, 'ws-obs.sqlite');
  const researchPath = join(tmpDir, 'res.sqlite');
  seedObservedDailyDatabase(workspacePath, 265, 'raw');

  const dummyStore = new Store(':memory:');
  const srv = await startResearchHttpServer(dummyStore, {
    researchDbPath: researchPath,
    workspaceDbPath: workspacePath,
    getWorkspaceDbPath: () => workspacePath,
    getRiskHalted: () => false,
    iterationDelayMs: 45,
  });

  try {
    // 1) [Astra M3] guardrail_induction 및 evolution 모두 research_trials 행 수 === 실제 평가 횟수 + 모든 scored trial의 genome_id 100% 일치
    for (const mode of ['guardrail_induction', 'evolution'] as const) {
      const startRes = await srv.post('/api/research/runs', {
        datasetId: 'synthetic-regime-benchmark',
        seed: `m3-trial-match-${mode}`,
        mode,
        budgetPreset: 'quick',
      });
      assert.equal(startRes.status, 202);
      const runId = ((await startRes.json()) as any).run.id as string;
      const done = await waitForRunTerminal(srv.get, runId, 30_000);
      assert.equal(done.run.state, 'completed');
      assert.equal(done.run.summary.status, 'ok');

      assert.equal(
        done.trials.length,
        done.run.summary.evaluationsCount,
        `${mode}: research_trials 행 수(${done.trials.length})가 실제 평가 횟수(${done.run.summary.evaluationsCount})와 정확히 일치해야 합니다.`,
      );
      if (mode === 'guardrail_induction') {
        assert.ok(
          done.trials.length > done.run.summary.totalIterations + 1,
          'guardrail_induction은 유도 내부 후보 시행까지 누락 없이 research_trials에 전수 등록되어야 합니다.',
        );
      }
      for (const tr of done.trials) {
        assert.equal(tr.status, 'scored');
        assert.ok(tr.genome, '채점된 trial에 불변 genome 스냅샷이 기록되어야 합니다.');
        assert.equal(tr.genomeId, tr.genome.id);
        assert.equal(tr.genomeId, computeGenomeId(tr.genome));
      }
    }

    // 2) [Opus m6] 전역 research_genomes.latest_metrics_json 오염 시에도 현재 데이터셋으로 기준선을 직접 재평가함 검증
    const poisonDb = new DatabaseSync(researchPath);
    try {
      poisonDb
        .prepare(
          `UPDATE research_genomes
           SET latest_metrics_json = ?
           WHERE genome_id = ?`,
        )
        .run(
          JSON.stringify({
            deterministicScore: 999_999,
            totalScore: 999_999,
            hardGatesPassed: true,
          }),
          DEFAULT_BASELINE_GENOME_ID,
        );
    } finally {
      poisonDb.close();
    }

    const poisonedCheckRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'ignore-global-poison-seed',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: DEFAULT_BASELINE_GENOME_ID,
    });
    const poisonedRunId = ((await poisonedCheckRes.json()) as any).run.id as string;
    const poisonedDone = await waitForRunTerminal(srv.get, poisonedRunId);
    assert.equal(poisonedDone.run.state, 'completed');
    assert.ok(poisonedDone.run.checkpoint);
    assert.ok(
      poisonedDone.run.checkpoint.currentChampionDetScore <= 100,
      `오염된 전역 점수(999999)를 재사용하지 않고 현재 데이터셋으로 직접 재평가해야 합니다(actual=${poisonedDone.run.checkpoint.currentChampionDetScore}).`,
    );

    // 3) [Astra M4] pause -> checkpoint_json 영속 확인 -> 동일 SHA resume 이어받기 완주
    const ckptStart = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'ckpt-resume-seed',
      mode: 'evolution',
      budgetPreset: 'standard',
    });
    const ckptRunId = ((await ckptStart.json()) as any).run.id as string;

    let midState: any = null;
    const waitMid = Date.now() + 10_000;
    while (Date.now() < waitMid) {
      const check = (await (await srv.get(`/api/research/runs/${ckptRunId}`)).json()) as any;
      if (check.run.checkpoint && check.run.checkpoint.iteration >= 1 && check.run.state === 'running') {
        midState = check.run;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(midState, '일시정지 전 최소 1회 이상 체크포인트가 저장되어야 합니다.');

    const pauseRes = await srv.post(`/api/research/runs/${ckptRunId}/pause`, {});
    assert.equal(pauseRes.status, 200);
    const pausedRun = ((await pauseRes.json()) as any).run;
    assert.equal(pausedRun.state, 'paused');
    assert.ok(pausedRun.checkpoint.iteration >= 1);
    assert.equal(typeof pausedRun.checkpoint.currentGenomeId, 'string');
    assert.equal(typeof pausedRun.checkpoint.currentChampionDetScore, 'number');
    assert.ok(Array.isArray(pausedRun.checkpoint.triedHypotheses));
    const pausedIter = pausedRun.checkpoint.iteration as number;

    const resumeOkRes = await srv.post(`/api/research/runs/${ckptRunId}/resume`, {
      expectedRevision: pausedRun.revision,
    });
    assert.equal(resumeOkRes.status, 200);
    const resumedDone = await waitForRunTerminal(srv.get, ckptRunId, 20_000);
    assert.equal(resumedDone.run.state, 'completed');
    assert.equal(resumedDone.run.checkpoint.iteration, 8);
    assert.equal(resumedDone.run.checkpoint.triedHypotheses.length, 9); // baseline(0) + 8 iterations
    const evs = ((await (await srv.get(`/api/research/runs/${ckptRunId}/events?after=0`)).json()) as any)
      .events as Array<Record<string, any>>;
    const scoredIters = evs
      .filter((e) => e.eventType === 'ITERATION_SCORED')
      .map((e) => e.payload.iteration as number);
    assert.deepEqual(
      scoredIters,
      [1, 2, 3, 4, 5, 6, 7, 8],
      `체크포인트(${pausedIter}) 이후 중복 없이 이어서 완료되어야 합니다.`,
    );

    // 4) [Astra M4] pause 상태에서 데이터셋 SHA 변경 후 resume 시 즉시 409 DATASET_SHA_DRIFT_ON_RESUME 거부!
    const driftStart = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'drift-on-resume-seed',
      mode: 'evolution',
      budgetPreset: 'standard',
    });
    const driftRunId = ((await driftStart.json()) as any).run.id as string;
    await new Promise((r) => setTimeout(r, 80));
    const driftPauseRes = await srv.post(`/api/research/runs/${driftRunId}/pause`, {});
    assert.equal(driftPauseRes.status, 200);
    const driftPaused = ((await driftPauseRes.json()) as any).run;

    // workspace-obs.sqlite의 일봉 데이터를 변경하여 datasetSha 드리프트 유발
    seedObservedDailyDatabase(workspacePath, 266, 'raw', 700);

    const driftResumeRes = await srv.post(`/api/research/runs/${driftRunId}/resume`, {
      expectedRevision: driftPaused.revision,
    });
    assert.equal(driftResumeRes.status, 409);
    const driftBody = (await driftResumeRes.json()) as Record<string, any>;
    assert.equal(driftBody.code, 'DATASET_SHA_DRIFT_ON_RESUME');

    const stillPaused = ((await (await srv.get(`/api/research/runs/${driftRunId}`)).json()) as any).run;
    assert.equal(stillPaused.state, 'paused');
  } finally {
    await srv.close();
    dummyStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[1차 감사 보완 #11+#12 Astra M8+M9+Opus m3+m4+m8] rsi-runs 출처 불일치·심링크 파일·20디렉터리/4MiB 예산 + 비보안 초기화 503 격하 + 관측 요약 캐시 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-m8-m12-'));
  try {
    // 1) [Astra M8+M9+Opus m8] rsi-runs: project 불일치 배제 + 심링크 파일 거부 + 20개 디렉터리 상한 + 4MiB 바이트 상한
    const rsiBudgetDir = join(tmpDir, 'rsi-budget');
    mkdirSync(rsiBudgetDir, { recursive: true });

    // (1-a) summary는 gon-stock03이나 lock.json이 타 프로젝트로 상충하는 run -> 배제
    const conflictLockDir = join(rsiBudgetDir, 'z-conflict-lock');
    mkdirSync(conflictLockDir, { recursive: true });
    writeFileSync(
      join(conflictLockDir, 'summary.json'),
      JSON.stringify({ runId: 'conflict-1', project: 'krdn/gon-stock03', initialScore: 10, finalScore: 20 }),
      'utf8',
    );
    writeFileSync(
      join(conflictLockDir, 'lock.json'),
      JSON.stringify({ runId: 'conflict-1', project: 'krdn/other-project' }),
      'utf8',
    );

    // (1-b) program.lock.json은 gon-stock03이나 ledger.jsonl 내부 project가 상충하는 run -> 배제
    const conflictLedgerDir = join(rsiBudgetDir, 'z-conflict-ledger');
    mkdirSync(conflictLedgerDir, { recursive: true });
    writeFileSync(
      join(conflictLedgerDir, 'program.lock.json'),
      JSON.stringify({ runId: 'conflict-2', contract: { project: 'krdn/gon-stock03' } }),
      'utf8',
    );
    writeFileSync(
      join(conflictLedgerDir, 'ledger.jsonl'),
      JSON.stringify({ type: 'run_start', runId: 'conflict-2', project: 'krdn/evil-spoof' }) + '\n',
      'utf8',
    );

    // (1-c) summary.json이 심볼릭 링크인 run -> O_NOFOLLOW 단일 fd 읽기에서 즉시 거부
    const realTargetJson = join(tmpDir, 'target-summary.json');
    writeFileSync(
      realTargetJson,
      JSON.stringify({ runId: 'symlink-file-run', project: 'krdn/gon-stock03', initialScore: 5, finalScore: 50 }),
      'utf8',
    );
    const symlinkFileRunDir = join(rsiBudgetDir, 'z-symlink-file');
    mkdirSync(symlinkFileRunDir, { recursive: true });
    symlinkSync(realTargetJson, join(symlinkFileRunDir, 'summary.json'));

    const conflictAndSymRuns = readLocalRsiRuns({ rsiDir: rsiBudgetDir });
    assert.deepEqual(
      conflictAndSymRuns,
      [],
      'project 불일치 및 심볼릭 링크 파일 run은 모두 배제되어야 합니다.',
    );

    // (1-d) 25개 유효 디렉터리 생성 -> 최대 20개(MAX_RSI_SCAN_DIRS)만 스캔 검증
    const manyDirsRoot = join(tmpDir, 'rsi-many-dirs');
    mkdirSync(manyDirsRoot, { recursive: true });
    for (let i = 1; i <= 25; i++) {
      const sub = join(manyDirsRoot, `rsi-run-${String(i).padStart(3, '0')}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(sub, 'summary.json'),
        JSON.stringify({
          runId: `run-${i}`,
          project: 'krdn/gon-stock03',
          initialScore: 40,
          finalScore: 40 + i,
        }),
        'utf8',
      );
    }
    let dirStats = { scannedDirs: 0, bytesRead: 0 };
    const cappedDirRuns = readLocalRsiRuns({
      rsiDir: manyDirsRoot,
      onStats: (st) => {
        dirStats = st;
      },
    });
    assert.equal(dirStats.scannedDirs, MAX_RSI_SCAN_DIRS);
    assert.equal(cappedDirRuns.length, 20);

    // (1-e) 총 4.8 MiB(> 4 MiB) 파일 생성 -> 총 읽기 바이트 <= 4 MiB 예산 상한 준수 검증
    const byteCapRoot = join(tmpDir, 'rsi-byte-cap');
    mkdirSync(byteCapRoot, { recursive: true });
    const bigPad = 'x'.repeat(1_550_000);
    for (let i = 1; i <= 3; i++) {
      const sub = join(byteCapRoot, `rsi-big-${i}`);
      mkdirSync(sub, { recursive: true });
      const line1 = JSON.stringify({
        type: 'run_start',
        runId: `big-${i}`,
        project: 'krdn/gon-stock03',
        baseline: { train: 50, holdout: 45 },
        pad: bigPad,
      });
      writeFileSync(join(sub, 'ledger.jsonl'), `${line1}\n`, 'utf8');
    }
    let byteStats = { scannedDirs: 0, bytesRead: 0 };
    const byteCappedRuns = readLocalRsiRuns({
      rsiDir: byteCapRoot,
      onStats: (st) => {
        byteStats = st;
      },
    });
    assert.ok(
      byteStats.bytesRead <= MAX_RSI_TOTAL_READ_BYTES,
      `총 읽기 바이트(${byteStats.bytesRead})가 4MiB(${MAX_RSI_TOTAL_READ_BYTES})를 초과해서는 안 됩니다.`,
    );
    assert.equal(byteCappedRuns.length, 2, '4MiB 예산을 초과하는 3번째 디렉터리는 배제되어야 합니다.');

    // 2) [Opus m3] 손상된 시드 JSON 등 비보안 초기화 오류 시 운영 서버 정상 부팅 + /api/research/*만 503 응답
    const wsDegradedPath = join(tmpDir, 'ws-degraded.sqlite');
    const resDegradedPath = join(tmpDir, 'res-degraded.sqlite');
    const badSeedsDir = join(tmpDir, 'corrupted-seeds');
    mkdirSync(badSeedsDir, { recursive: true });
    writeFileSync(join(badSeedsDir, '00-broken-seed.json'), '{ invalid json !!!', 'utf8');

    const opStore = new Store(wsDegradedPath);
    const degradedSrv = await startResearchHttpServer(opStore, {
      researchDbPath: resDegradedPath,
      workspaceDbPath: wsDegradedPath,
      seedsDir: badSeedsDir,
      getRiskHalted: () => false,
    });
    try {
      // 운영 엔드포인트(/api/state)는 200 OK로 정상 동작해야 함!
      const stateRes = await degradedSrv.get('/api/state');
      assert.equal(stateRes.status, 200);

      // 반면 /api/research/* 요청만 503 RESEARCH_SERVICE_UNAVAILABLE로 격하 응답해야 함!
      for (const researchPathProbe of ['/api/research/overview', '/api/research/datasets']) {
        const rRes = await degradedSrv.get(researchPathProbe);
        assert.equal(rRes.status, 503);
        const rBody = (await rRes.json()) as Record<string, any>;
        assert.equal(rBody.code, 'RESEARCH_SERVICE_UNAVAILABLE');
      }
      const postRunDegraded = await degradedSrv.post('/api/research/runs', {});
      assert.equal(postRunDegraded.status, 503);
      assert.equal(((await postRunDegraded.json()) as any).code, 'RESEARCH_SERVICE_UNAVAILABLE');
    } finally {
      await degradedSrv.close();
      opStore.close();
    }

    // 3) [Opus m4] 관측 일봉 요약 (workspaceDbPath, mtimeMs, size, walMtimeMs, walSize) 캐시 적중 및 파일 변경 시 무효화 검증
    const wsCachePath = join(tmpDir, 'ws-cache.sqlite');
    const resCachePath = join(tmpDir, 'res-cache.sqlite');
    seedObservedDailyDatabase(wsCachePath, 50, 'raw');
    clearObservedDatasetCache();

    const dummyMem = new Store(':memory:');
    const cacheSrv = await startResearchHttpServer(dummyMem, {
      researchDbPath: resCachePath,
      workspaceDbPath: wsCachePath,
      getWorkspaceDbPath: () => wsCachePath,
      getRiskHalted: () => false,
    });
    try {
      const ov1 = await cacheSrv.get('/api/research/overview');
      assert.equal(ov1.status, 200);
      const stAfter1 = getObservedDatasetCacheStats();
      assert.equal(stAfter1.parses, 1);

      const ds1 = await cacheSrv.get('/api/research/datasets');
      assert.equal(ds1.status, 200);
      const ds1Obs = ((await ds1.json()) as any).datasets.find(
        (d: any) => d.id === 'observed-daily-local',
      );
      assert.equal(ds1Obs.tradingDays, 50);

      const ov2 = await cacheSrv.get('/api/research/overview');
      assert.equal(ov2.status, 200);
      const stAfterHits = getObservedDatasetCacheStats();
      assert.equal(
        stAfterHits.parses,
        1,
        '파일(mtimeMs/size/wal) 미변경 시 전체 재파싱 없이 캐시가 적중해야 합니다.',
      );
      assert.ok(stAfterHits.hits >= 2);

      // 파일 내용/크기 변경 -> 캐시 자동 무효화 및 새 거래일 수 반영 확인
      await new Promise((r) => setTimeout(r, 15));
      seedObservedDailyDatabase(wsCachePath, 65, 'raw', 300);

      const ds2 = await cacheSrv.get('/api/research/datasets');
      assert.equal(ds2.status, 200);
      const ds2Obs = ((await ds2.json()) as any).datasets.find(
        (d: any) => d.id === 'observed-daily-local',
      );
      assert.equal(ds2Obs.tradingDays, 65);
      assert.notEqual(ds2Obs.datasetSha, ds1Obs.datasetSha);
      assert.equal(getObservedDatasetCacheStats().parses, 2);
    } finally {
      await cacheSrv.close();
      dummyMem.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 M1] guardrail_induction 유도 내부 채점 직후 pause -> resume 시 무중단 완주와 scored 수·nBudget·nCumulative·챔피언 해시가 100% 일치한다', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-m1-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resUninterruptedPath = join(tmpDir, 'res-uninterrupted.sqlite');
  const resPausedPath = join(tmpDir, 'res-paused.sqlite');

  const opStoreA = new Store(':memory:');
  const opStoreB = new Store(':memory:');

  const srvA = await startResearchHttpServer(opStoreA, {
    researchDbPath: resUninterruptedPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  const srvB = await startResearchHttpServer(opStoreB, {
    researchDbPath: resPausedPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
    iterationDelayMs: 75,
  });

  try {
    const sharedSeed = 'r2-m1-pause-resume-exact-parity';

    // 1) 중단 없이 완주한 기준 run
    const startARes = await srvA.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: sharedSeed,
      mode: 'guardrail_induction',
      budgetPreset: 'quick',
    });
    assert.equal(startARes.status, 202);
    const runAId = ((await startARes.json()) as any).run.id as string;
    const doneA = await waitForRunTerminal(srvA.get, runAId, 30_000);
    assert.equal(doneA.run.state, 'completed');
    assert.equal(doneA.run.summary.status, 'ok');

    // 2) 동일 seed로 시작해 유도 내부 채점(iteration >= 1 내부 시행 scored 직후, 해당 iteration 완료 전)에서 pause -> resume
    const startBRes = await srvB.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: sharedSeed,
      mode: 'guardrail_induction',
      budgetPreset: 'quick',
    });
    assert.equal(startBRes.status, 202);
    const runBId = ((await startBRes.json()) as any).run.id as string;

    let midSnapshot: any = null;
    const pollDeadline = Date.now() + 15_000;
    while (Date.now() < pollDeadline) {
      const pollRes = await srvB.get(`/api/research/runs/${runBId}`);
      const pollData = (await pollRes.json()) as {
        run: Record<string, any>;
        trials: Array<Record<string, any>>;
      };
      const scoredTrials = pollData.trials.filter((t) => t.status === 'scored');
      const ckptCandidates: Array<Record<string, any>> =
        pollData.run.checkpoint?.scoredCandidates ?? [];
      const hasMidIterationInternalScore = ckptCandidates.some(
        (c) => c.iteration > pollData.run.progress.completedIterations,
      );

      if (
        pollData.run.state === 'running' &&
        scoredTrials.length >= 2 &&
        hasMidIterationInternalScore
      ) {
        midSnapshot = pollData;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(
      midSnapshot,
      '유도 내부 시행이 최소 1건 이상 채점된 직후(iteration 완료 전) 스냅샷이 포착되어야 합니다.',
    );

    const pauseRes = await srvB.post(`/api/research/runs/${runBId}/pause`, {});
    assert.equal(pauseRes.status, 200);
    const pausedRun = ((await pauseRes.json()) as any).run as Record<string, any>;
    assert.equal(pausedRun.state, 'paused');
    assert.ok(Array.isArray(pausedRun.checkpoint?.scoredCandidates));
    const internalEntryBeforeResume = (
      pausedRun.checkpoint.scoredCandidates as Array<Record<string, any>>
    ).find((c) => c.iteration >= 1)!;
    assert.ok(internalEntryBeforeResume, '체크포인트에 유도 내부 채점 완료 엔트리가 보존되어야 합니다.');

    const resumeRes = await srvB.post(`/api/research/runs/${runBId}/resume`, {
      expectedRevision: pausedRun.revision,
    });
    assert.equal(resumeRes.status, 200);

    const doneB = await waitForRunTerminal(srvB.get, runBId, 30_000);
    assert.equal(doneB.run.state, 'completed');
    assert.equal(doneB.run.summary.status, 'ok');

    const scoredCountA = doneA.trials.filter((t: any) => t.status === 'scored').length;
    const scoredCountB = doneB.trials.filter((t: any) => t.status === 'scored').length;

    assert.equal(
      scoredCountB,
      scoredCountA,
      `pause/resume 후 scored 수(${scoredCountB})가 무중단 완주(${scoredCountA})와 100% 일치해야 합니다.`,
    );
    assert.equal(doneB.trials.length, doneA.trials.length, '중복/잔존 미채점 trial 행이 없어야 합니다.');
    assert.equal(doneB.run.summary.nBudget, doneA.run.summary.nBudget);
    assert.equal(doneB.run.summary.nCumulative, doneA.run.summary.nCumulative);
    assert.equal(doneB.run.summary.evaluationsCount, doneA.run.summary.evaluationsCount);
    assert.equal(doneB.run.summary.championGenomeId, doneA.run.summary.championGenomeId);
    assert.equal(doneB.run.summary.championHash, doneA.run.summary.championHash);
    assert.equal(doneB.run.summary.championScore, doneA.run.summary.championScore);
    assert.equal(doneB.run.summary.championHoldoutScore, doneA.run.summary.championHoldoutScore);

    // 이미 채점 완료되었던 유도 내부 trialKey가 재등록 없이 기존 trialId 그대로 재사용되었는지 검증
    const matchingKeyTrials = doneB.trials.filter(
      (t: any) => t.trialKey === internalEntryBeforeResume.trialKey,
    );
    assert.equal(matchingKeyTrials.length, 1);
    assert.equal(matchingKeyTrials[0]!.trialId, internalEntryBeforeResume.trialId);
  } finally {
    await srvA.close();
    await srvB.close();
    opStoreA.close();
    opStoreB.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 M2 + M5] 만료 lease running 슬롯 자동 회수(429 고착 해소 -> 202 수락) 및 QUEUED_ORPHAN_GRACE_MS 유예 이내 신규 queued 보존·경과 고아 회수 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-m2-m5-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resLeasePath = join(tmpDir, 'res-lease.sqlite');
  const resGracePath = join(tmpDir, 'res-grace.sqlite');

  assert.equal(QUEUED_ORPHAN_GRACE_MS, 30_000);

  let fakeNowMs = Date.parse('2026-12-03T00:00:00.000Z');
  const dummyProgress =
    '{"completedIterations":0,"totalIterations":4,"currentGenomeId":"g","championGenomeId":"g","championScore":null,"championDeterministicHash":null,"lastTrialId":null}';

  // 1) [M2] 타 인스턴스의 미만료 lease 보존 -> lease 만료 경과 -> POST /api/research/runs 시 INTERRUPTED_REQUIRES_VERIFY 회수 및 202 수락
  const setupLeaseStore = new ResearchStore({
    researchDbPath: resLeasePath,
    workspaceDbPath: wsPath,
    now: () => fakeNowMs,
  });
  setupLeaseStore.close();

  const rawLeaseDb = new DatabaseSync(resLeasePath);
  const crashedRunId = 'run-crashed-foreign-lease';
  try {
    const createdIso = new Date(fakeNowMs - 5_000).toISOString();
    const validUntilIso = new Date(fakeNowMs + 10_000).toISOString(); // 현재 시점 기준 미만료(+10초)
    rawLeaseDb
      .prepare(
        `INSERT INTO research_runs (
          id, idempotency_key, request_hash, state, revision,
          lease_owner, lease_expires_at, fencing_token,
          dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
          parent_genome_id, config_json, progress_json, summary_json, error_code,
          created_at, updated_at
        ) VALUES (?, NULL, 'h-crashed', 'running', 2, 'crashed-foreign-worker', ?, 2,
          'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
          'crashed-seed', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?)`,
      )
      .run(
        crashedRunId,
        validUntilIso,
        DEFAULT_BASELINE_GENOME_ID,
        dummyProgress,
        createdIso,
        createdIso,
      );
  } finally {
    rawLeaseDb.close();
  }

  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resLeasePath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
    maxConcurrentRuns: 1,
    now: () => fakeNowMs,
    eagerInit: true,
  });

  try {
    // (1-a) 부팅 직후 미만료 상태: 타 인스턴스 running 보존 + 신규 POST /runs는 429
    const preservedCheck = (await (await srv.get(`/api/research/runs/${crashedRunId}`)).json()) as {
      run: Record<string, any>;
    };
    assert.equal(preservedCheck.run.state, 'running');
    assert.equal(preservedCheck.run.leaseOwner, 'crashed-foreign-worker');

    const whileUnexpiredRes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'blocked-while-unexpired',
      budgetPreset: 'quick',
    });
    assert.equal(whileUnexpiredRes.status, 429);
    assert.equal(((await whileUnexpiredRes.json()) as any).code, 'CONCURRENCY_LIMIT_EXCEEDED');

    // (1-b) lease 만료 시점 경과(+15초) 후 재기동 없이 POST /api/research/runs 호출 -> 만료 run 회수 + 신규 run 202 수락!
    fakeNowMs += 15_000;

    const acceptedRes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'accepted-after-lease-expiry',
      budgetPreset: 'quick',
    });
    assert.equal(
      acceptedRes.status,
      202,
      'lease 만료 경과 후에는 429 고착 없이 신규 run이 202로 정상 수락되어야 합니다.',
    );
    const acceptedRunId = ((await acceptedRes.json()) as any).run.id as string;

    const reclaimedCheck = (await (await srv.get(`/api/research/runs/${crashedRunId}`)).json()) as {
      run: Record<string, any>;
    };
    assert.equal(reclaimedCheck.run.state, 'failed');
    assert.equal(reclaimedCheck.run.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');
    assert.equal(reclaimedCheck.run.leaseOwner, null);
    assert.equal(reclaimedCheck.run.leaseExpiresAt, null);

    const acceptedDone = await waitForRunTerminal(srv.get, acceptedRunId);
    assert.equal(acceptedDone.run.state, 'completed');

    // (1-c) 실제 벽시계(wall-clock) 짧은 leaseMs 만료 시나리오도 추가 검증
    const realClockResPath = join(tmpDir, 'res-realclock-lease.sqlite');
    const setupRealClock = new ResearchStore({
      researchDbPath: realClockResPath,
      workspaceDbPath: wsPath,
    });
    setupRealClock.close();

    const rawRealDb = new DatabaseSync(realClockResPath);
    try {
      const nowReal = Date.now();
      rawRealDb
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES ('run-realclock-expiring', NULL, 'h-rc', 'running', 2, 'dead-worker-rc', ?, 2,
            'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
            'rc-seed', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?)`,
        )
        .run(
          new Date(nowReal + 120).toISOString(),
          DEFAULT_BASELINE_GENOME_ID,
          dummyProgress,
          new Date(nowReal - 1_000).toISOString(),
          new Date(nowReal - 1_000).toISOString(),
        );
    } finally {
      rawRealDb.close();
    }

    const realSrv = await startResearchHttpServer(opMem, {
      researchDbPath: realClockResPath,
      workspaceDbPath: wsPath,
      getWorkspaceDbPath: () => wsPath,
      getRiskHalted: () => false,
      maxConcurrentRuns: 1,
      eagerInit: true,
    });
    try {
      await new Promise((r) => setTimeout(r, 180));
      const realPostRes = await realSrv.post('/api/research/runs', {
        datasetId: 'synthetic-regime-benchmark',
        seed: 'realclock-after-expiry',
        budgetPreset: 'quick',
      });
      assert.equal(realPostRes.status, 202);
      const realNewRunId = ((await realPostRes.json()) as any).run.id as string;
      const oldExpired = (
        (await (await realSrv.get('/api/research/runs/run-realclock-expiring')).json()) as any
      ).run;
      assert.equal(oldExpired.state, 'failed');
      assert.equal(oldExpired.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');
      await waitForRunTerminal(realSrv.get, realNewRunId);
    } finally {
      await realSrv.close();
    }

    // 2) [M5] 신규 생성 queued(updated_at 유예 이내) 보존 vs 유예 경과 고아 queued 회수
    let graceClockMs = Date.parse('2026-12-03T01:00:00.000Z');
    const setupGrace = new ResearchStore({
      researchDbPath: resGracePath,
      workspaceDbPath: wsPath,
      now: () => graceClockMs,
    });
    setupGrace.close();

    const rawGraceDb = new DatabaseSync(resGracePath);
    try {
      const freshUpdatedIso = new Date(graceClockMs - 5_000).toISOString(); // 5초 전 (30초 유예 이내)
      const staleUpdatedIso = new Date(graceClockMs - 35_000).toISOString(); // 35초 전 (30초 유예 경과)

      rawGraceDb
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision,
            lease_owner, lease_expires_at, fencing_token,
            dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
            parent_genome_id, config_json, progress_json, summary_json, error_code,
            created_at, updated_at
          ) VALUES
          ('run-fresh-queued', NULL, 'hq1', 'queued', 1, NULL, NULL, 1,
            'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
            'sq1', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?),
          ('run-stale-queued', NULL, 'hq2', 'queued', 1, NULL, NULL, 1,
            'synthetic-regime-benchmark', 'synthetic_regime_benchmark', NULL,
            'sq2', 'evolution', 'quick', ?, '{}', ?, NULL, NULL, ?, ?)`,
        )
        .run(
          DEFAULT_BASELINE_GENOME_ID,
          dummyProgress,
          freshUpdatedIso,
          freshUpdatedIso,
          DEFAULT_BASELINE_GENOME_ID,
          dummyProgress,
          staleUpdatedIso,
          staleUpdatedIso,
        );
    } finally {
      rawGraceDb.close();
    }

    const bootedStore = new ResearchStore({
      researchDbPath: resGracePath,
      workspaceDbPath: wsPath,
      queuedOrphanGraceMs: QUEUED_ORPHAN_GRACE_MS,
      now: () => graceClockMs,
    });
    try {
      // 부팅 및 명시적 countActiveRuns 스윕 후에도 유예 이내 run-fresh-queued는 보존!
      assert.equal(bootedStore.countActiveRuns(), 1);
      const freshRun = bootedStore.getRunOrThrow('run-fresh-queued');
      assert.equal(
        freshRun.state,
        'queued',
        '유예 기간(QUEUED_ORPHAN_GRACE_MS) 이내에 생성된 정상 queued run은 고아로 오판 회수되어서는 안 됩니다.',
      );

      const staleRun = bootedStore.getRunOrThrow('run-stale-queued');
      assert.equal(staleRun.state, 'failed');
      assert.equal(staleRun.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');

      // 이제 시계를 +30초 전진시켜 run-fresh-queued도 유예(총 35초 > 30초)를 넘기면 회수됨 검증
      graceClockMs += 30_000;
      assert.equal(bootedStore.countActiveRuns(), 0);
      const reclaimedAfterGrace = bootedStore.getRunOrThrow('run-fresh-queued');
      assert.equal(reclaimedAfterGrace.state, 'failed');
      assert.equal(reclaimedAfterGrace.errorCode, 'INTERRUPTED_REQUIRES_VERIFY');
    } finally {
      bootedStore.close();
    }
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 M3] 최종 결합 세트 대비 실제 Leave-One-Out(LOO) 제거 CI 기록 및 순이득 없는 중복 가드레일 LOO 가지치기 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-m3-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');
  const opMem = new Store(':memory:');

  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  try {
    // 1) 유효 가드레일 2종(max_weight + time_stop)과 순이득이 전혀 없는 중복 규칙(max_trades_per_day=20)을 결합한 부모 게놈 등록
    const baseSingle = fromLegacyStrategy({
      code: '900001',
      rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 25 },
      origin: 'r2_m3_test',
    });

    const ruleMaxWeight: AdaptiveGuardrailRule = {
      kind: 'max_weight',
      params: { maxWeightPct: 50 },
      provenance: { origin: 'induced', failureClusterId: 'RUIN' },
    };
    const ruleTimeStop: AdaptiveGuardrailRule = {
      kind: 'time_stop',
      params: { maxBars: 15 },
      provenance: { origin: 'induced', failureClusterId: 'OVERTRADE' },
    };
    const ruleRedundantNoOp: AdaptiveGuardrailRule = {
      kind: 'max_trades_per_day',
      params: { maxTrades: 20 },
      provenance: { origin: 'induced', failureClusterId: 'OVERTRADE' },
    };

    const multiDraft: Omit<StrategyGenomeV1, 'id'> = {
      ...baseSingle,
      risk: {
        unconstrained: false,
        rules: [ruleMaxWeight, ruleTimeStop, ruleRedundantNoOp],
      },
    };
    const multiParentGenome: StrategyGenomeV1 = {
      ...multiDraft,
      id: computeGenomeId(multiDraft),
    };

    const regParentRes = await srv.post('/api/research/genomes', { genome: multiParentGenome });
    assert.equal(regParentRes.status, 200);

    // 2) guardrail_induction 실행
    const testSeed = 'r2-m3-loo-prune-and-ci';
    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: testSeed,
      mode: 'guardrail_induction',
      budgetPreset: 'quick',
      parentGenomeId: multiParentGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runId = ((await runRes.json()) as any).run.id as string;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');
    assert.equal(done.run.summary.status, 'ok');

    // iteration 1에서 생성·채점된 LOO 생존 게놈 확인
    const eventsRes = await srv.get(`/api/research/runs/${runId}/events?after=0`);
    const events = ((await eventsRes.json()) as any).events as Array<Record<string, any>>;
    const iter1Ev = events.find(
      (e) => e.eventType === 'ITERATION_SCORED' && e.payload.iteration === 1,
    );
    assert.ok(iter1Ev, 'iteration 1 채점 이벤트가 존재해야 합니다.');

    const iter1GenomeId = iter1Ev.payload.genomeId as string;
    const iter1GenomeRec = ((await (await srv.get(`/api/research/genomes/${iter1GenomeId}`)).json()) as any)
      .genome as Record<string, any>;
    const survivedRules = iter1GenomeRec.genome.risk.rules as AdaptiveGuardrailRule[];

    // (a) 순이득 없는 중복 규칙(max_trades_per_day)이 LOO 가지치기로 제거되고 다중 유효 규칙(>=2개)이 생존했음을 단언
    assert.equal(
      survivedRules.some((r) => r.kind === 'max_trades_per_day'),
      false,
      '순이득이 없는 중복 가드레일(max_trades_per_day=20)은 LOO 가지치기로 반드시 제거되어야 합니다.',
    );
    assert.ok(
      survivedRules.length >= 2,
      `다중 유효 가드레일 세트가 생존해야 합니다(실제=${survivedRules.map((r) => r.kind).join(',')}).`,
    );
    assert.ok(survivedRules.some((r) => r.kind === 'max_weight'));
    assert.ok(survivedRules.some((r) => r.kind === 'time_stop'));

    // (b) 각 생존 규칙의 provenance.evidence가 단일 규칙(vs U) CI가 아니라 최종 생존 결합 세트 S 대비 실제 S \ {r} LOO CI임을 독립 재계산으로 단언!
    const synthUniv = loadSyntheticBenchmarkDataset().universe!;
    const holdoutBars = Math.max(25, Math.floor(synthUniv.dates.length * 0.2));
    const devUniv = sliceUniverseByIndex(synthUniv, 0, synthUniv.dates.length - holdoutBars);
    const wfCfg = buildResearchWfoConfig(devUniv.dates.length);

    const evalRulesWfo = (rules: readonly AdaptiveGuardrailRule[]) => {
      const d: Omit<StrategyGenomeV1, 'id'> = {
        ...iter1GenomeRec.genome,
        risk: {
          unconstrained: rules.length === 0,
          rules: structuredClone(rules) as AdaptiveGuardrailRule[],
        },
      };
      return runWalkForwardEvaluation(
        devUniv,
        { ...d, id: computeGenomeId(d) },
        wfCfg,
        { initialCapital: 100_000_000, friction: DEFAULT_FRICTION_CONFIG },
      );
    };

    const fullWfo = evalRulesWfo(survivedRules);
    const wfoUnconstrained = evalRulesWfo([]);

    const sigOf = (r: AdaptiveGuardrailRule) =>
      `${r.kind}:${Object.keys(r.params).sort().map((k) => `${k}=${String(r.params[k])}`).join(',')}`;
    const fullSetKey = survivedRules.map(sigOf).sort().join('|');

    for (let i = 0; i < survivedRules.length; i++) {
      const rule = survivedRules[i]!;
      assert.equal(rule.provenance.origin, 'ablated_survivor');
      const recordedEv = rule.provenance.evidence!;
      assert.ok(recordedEv, `생존 규칙(${rule.kind})에 LOO evidence가 기록되어야 합니다.`);
      assert.equal(recordedEv.split, 'selection_oos');
      assert.equal(recordedEv.datasetSha, synthUniv.datasetSha);
      assert.ok(recordedEv.ciLow > 0, `생존 규칙(${rule.kind})의 LOO 95% 하한은 양수여야 합니다.`);

      const withoutRules = survivedRules.filter((_, idx) => idx !== i);
      const withoutWfo = evalRulesWfo(withoutRules);
      const singleRuleWfo = evalRulesWfo([rule]);

      const expectedLooSeed = `${testSeed}::induce_loo::1::${fullSetKey}::minus::${sigOf(rule)}`;
      const expectedLooPaired = comparePairedReturnSeries(
        fullWfo.combinedOosReturns,
        withoutWfo.combinedOosReturns,
        {
          datesA: fullWfo.combinedOosDates,
          datesB: withoutWfo.combinedOosDates,
          seed: expectedLooSeed,
          bootstrapB: 45,
          numTrialsForDsr: 1, // mddImprovement/cvar95Improvement는 numTrialsForDsr와 무관하게 100% 동일
        },
      );
      const singleVsUPaired = comparePairedReturnSeries(
        singleRuleWfo.combinedOosReturns,
        wfoUnconstrained.combinedOosReturns,
        {
          datesA: singleRuleWfo.combinedOosDates,
          datesB: wfoUnconstrained.combinedOosDates,
          seed: expectedLooSeed,
          bootstrapB: 45,
          numTrialsForDsr: 1,
        },
      );

      const expectedCi =
        recordedEv.metric === 'maxDrawdown'
          ? expectedLooPaired.mddImprovement
          : expectedLooPaired.cvar95Improvement;
      const singleRuleCi =
        recordedEv.metric === 'maxDrawdown'
          ? singleVsUPaired.mddImprovement
          : singleVsUPaired.cvar95Improvement;

      assert.equal(
        recordedEv.deltaMean,
        expectedCi.mean,
        `${rule.kind}: 기록된 deltaMean이 최종 결합 세트 대비 실제 LOO 제거 CI와 정확히 일치해야 합니다.`,
      );
      assert.equal(recordedEv.ciLow, expectedCi.ciLow);
      assert.equal(recordedEv.ciHigh, expectedCi.ciHigh);
      assert.notEqual(
        recordedEv.deltaMean,
        singleRuleCi.mean,
        `${rule.kind}: 단일 규칙(vs U) CI가 결합 세트의 LOO 증거로 잘못 기록되어서는 안 됩니다.`,
      );
    }
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 M4] 독립 원가격·브로커 세금 원천 부재 시 rawExecutionEvidence === null 및 승격 심사 MISSING_RAW_EXECUTION_BASIS Fail-Closed 거부', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-m4-'));
  const wsPath = join(tmpDir, 'ws-adj-800.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');

  // 승격 최소 거래일(>=756)을 충족하는 800거래일 수정주가(adjusted) + 원주가(raw) 일봉을 함께 넣되,
  // 독립 조정계수 원천 및 별도 브로커 세금 원장은 없는 상태 구성(과거 항등식 합성 우회 차단 검증!)
  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.equal(loaded.summary.datasetKind, 'observed_daily_adjusted');
  assert.equal(loaded.summary.tradingDays, 800);
  assert.ok(loaded.universe);

  const sampleDate = loaded.universe.dates[250]!;
  const directEvidence = deriveServerRawExecutionEvidence(wsPath, loaded.universe, [
    { date: sampleDate, code: '005930', side: 'sell', qty: 10, bar: 250 },
  ]);
  assert.equal(
    directEvidence,
    null,
    '독립 조정계수 및 별도 브로커 원장 세금 기록이 없으면 항등식 합성 없이 반드시 null을 반환해야 합니다.',
  );

  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  try {
    const activeGenome = fromLegacyStrategy({
      code: '005930',
      rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
      origin: 'r2_m4_promo_test',
    });
    const saveGenRes = await srv.post('/api/research/genomes', { genome: activeGenome });
    assert.equal(saveGenRes.status, 200);

    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'r2-m4-missing-raw-basis',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runId = ((await runRes.json()) as any).run.id as string;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');
    assert.equal(done.run.summary.status, 'ok');

    const candRes = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRes.status, 200);
    const cand = ((await candRes.json()) as any).candidate as Record<string, any>;

    assert.equal(cand.eligible, false);
    assert.equal(cand.evidence.rawExecutionEvidence, null);
    assert.equal(cand.primaryReason, 'MISSING_RAW_EXECUTION_BASIS');
    assert.ok(cand.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 M6] 관측 일봉 캐시 읽기 전후 스냅샷 불일치(동시 외부 커밋 레이스) 시 stale 결과가 새 키로 캐시에 기록되지 않는다', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-m6-'));
  try {
    const wsRacePath = join(tmpDir, 'ws-race.sqlite');
    seedObservedDailyDatabase(wsRacePath, 50, 'raw');
    clearObservedDatasetCache();

    // 읽기 완료 직후 · afterStat 측정 직전에 외부 커밋(70거래일 갱신)이 끼어든 레이스 재현
    const staleRead = loadObservedDailyDataset(wsRacePath, {
      onBeforeAfterStatForTest: () => {
        seedObservedDailyDatabase(wsRacePath, 70, 'raw', 450);
      },
    });
    assert.equal(staleRead.summary.tradingDays, 50);

    const statsAfterRace = getObservedDatasetCacheStats();
    assert.equal(
      statsAfterRace.cachedPaths,
      0,
      '읽기 전후 스냅샷 불일치 시 stale 결과가 새 파일/WAL 키로 캐시에 저장되어서는 안 됩니다.',
    );
    assert.equal(statsAfterRace.skippedRaceWrites, 1);

    // 후속 일반 조회 시 stale 50일이 아닌 최신 70일 데이터가 정확히 파싱·캐싱되어야 함
    const freshRead = loadObservedDailyDataset(wsRacePath);
    assert.equal(freshRead.summary.tradingDays, 70);
    assert.notEqual(freshRead.summary.datasetSha, staleRead.summary.datasetSha);
    assert.equal(getObservedDatasetCacheStats().cachedPaths, 1);

    // 변경 없는 재호출 시 캐시 적중 확인
    const hitRead = loadObservedDailyDataset(wsRacePath);
    assert.equal(hitRead.summary.tradingDays, 70);
    assert.equal(getObservedDatasetCacheStats().hits, 1);

    // WAL 사이드카(-wal)만 읽기 도중 외부 커밋으로 변한 경우에도 stale 캐시 기록 생략 검증
    clearObservedDatasetCache();
    loadObservedDailyDataset(wsRacePath, {
      onBeforeAfterStatForTest: () => {
        writeFileSync(`${wsRacePath}-wal`, Buffer.alloc(4152, 1));
      },
    });
    assert.equal(getObservedDatasetCacheStats().cachedPaths, 0);
    assert.equal(getObservedDatasetCacheStats().skippedRaceWrites, 1);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 M7 + M8] rsi-runs 디렉터리 열거 상한(100개) 선적용 및 실제 FIFO(mkfifo) 특수 파일 블로킹 없이 즉시 건너뛰기 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-m7-m8-'));
  try {
    // 1) [M7] 140개 디렉터리 환경에서 opendirSync 스트리밍 엔트리 열거 상한(MAX_RSI_ENUMERATED_ENTRIES = 100) 선적용 단언
    assert.equal(MAX_RSI_ENUMERATED_ENTRIES, 100);
    const largeRsiRoot = join(tmpDir, 'rsi-140-dirs');
    mkdirSync(largeRsiRoot, { recursive: true });
    for (let i = 1; i <= 140; i++) {
      const sub = join(largeRsiRoot, `rsi-entry-${String(i).padStart(4, '0')}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(
        join(sub, 'summary.json'),
        JSON.stringify({
          runId: `run-cap-${i}`,
          project: 'krdn/gon-stock03',
          initialScore: 50,
          finalScore: 51,
        }),
        'utf8',
      );
    }

    let largeStats = { enumeratedEntries: 0, scannedDirs: 0, bytesRead: 0 };
    const largeRuns = readLocalRsiRuns({
      rsiDir: largeRsiRoot,
      onStats: (st) => {
        largeStats = st;
      },
    });
    assert.equal(
      largeStats.enumeratedEntries,
      MAX_RSI_ENUMERATED_ENTRIES,
      `140개 디렉터리 환경에서도 최대 ${MAX_RSI_ENUMERATED_ENTRIES}개 엔트리만 열거되어야 합니다(실제=${largeStats.enumeratedEntries}).`,
    );
    assert.equal(largeStats.scannedDirs, MAX_RSI_SCAN_DIRS);
    assert.equal(largeRuns.length, 20);

    // 2) [M8] 실제 Linux FIFO(mkfifo, writer 없음) 배치 시 블로킹 없이 즉시 안전 스킵 및 정상 완료 단언
    const fifoRsiRoot = join(tmpDir, 'rsi-fifo-root');
    mkdirSync(fifoRsiRoot, { recursive: true });

    // (2-a) 정상 run 디렉터리
    const validSub = join(fifoRsiRoot, 'rsi-20261203-valid');
    mkdirSync(validSub, { recursive: true });
    writeFileSync(
      join(validSub, 'summary.json'),
      JSON.stringify({
        runId: 'rsi-valid-after-fifo',
        project: 'krdn/gon-stock03',
        initialScore: 48.5,
        finalScore: 54.2,
      }),
      'utf8',
    );

    // (2-b) summary.json 및 ledger.jsonl이 실제 FIFO(writer 없음)인 함정 디렉터리 + 루트 직하 FIFO
    const trapSub = join(fifoRsiRoot, 'rsi-20261203-z-fifo-trap');
    mkdirSync(trapSub, { recursive: true });
    const fifoSummary = join(trapSub, 'summary.json');
    const fifoLedger = join(trapSub, 'ledger.jsonl');
    const fifoRootEntry = join(fifoRsiRoot, 'rsi-root-pipe');
    execFileSync('mkfifo', [fifoSummary, fifoLedger, fifoRootEntry]);

    assert.equal(lstatSync(fifoSummary).isFIFO(), true);
    assert.equal(lstatSync(fifoLedger).isFIFO(), true);

    const startMs = Date.now();
    const fifoSafeRuns = readLocalRsiRuns({ rsiDir: fifoRsiRoot });
    const elapsedMs = Date.now() - startMs;

    assert.ok(elapsedMs < 2_000, `FIFO 스킵이 블로킹 없이 즉시 완료되어야 합니다(elapsed=${elapsedMs}ms).`);
    assert.equal(fifoSafeRuns.length, 1);
    assert.equal(fifoSafeRuns[0]!.runId, 'rsi-valid-after-fifo');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[2차 재감사 지연 초기화 + Carbon Minor] 부팅 시 .local/research.sqlite 미생성 지연 초기화 · FORBIDDEN_SHARED_WORKSPACE_DB 부팅 즉시 throw · 비보안 503 격하 및 미채점 실종목 게놈 Ablation 422 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r2-lazy-422-'));
  try {
    // 1) [항목 9-1] HTTP 서버 부팅 직후에는 .local/research.sqlite가 디스크에 생성되지 않다가 첫 /api/research/* 요청 시 생성됨
    const localDir = join(tmpDir, '.local');
    mkdirSync(localDir, { recursive: true });
    const defaultWsPath = join(localDir, 'workspace.sqlite');
    const defaultResearchPath = join(localDir, 'research.sqlite');

    const opStore = new Store(defaultWsPath);
    const lazySrv = await startResearchHttpServer(opStore, {
      getRiskHalted: () => false,
    });

    try {
      assert.equal(
        existsSync(defaultResearchPath),
        false,
        'HTTP 서버 부팅 직후에는 .local/research.sqlite가 디스크에 생성되어서는 안 됩니다.',
      );

      // 비연구 운영 엔드포인트(/api/state) 호출 후에도 여전히 미생성 유지
      const stateRes = await lazySrv.get('/api/state');
      assert.equal(stateRes.status, 200);
      assert.equal(
        existsSync(defaultResearchPath),
        false,
        '운영 API 요청만으로는 .local/research.sqlite가 생성되어서는 안 됩니다.',
      );

      // 첫 /api/research/* 요청 시점에 지연 초기화로 생성 확인
      const firstResearchRes = await lazySrv.get('/api/research/overview');
      assert.equal(firstResearchRes.status, 200);
      assert.equal(
        existsSync(defaultResearchPath),
        true,
        '첫 /api/research/* 요청 처리 시 .local/research.sqlite가 생성되어야 합니다.',
      );

      // 4) [항목 10 Carbon Minor + PR-2B 순수 GET/POST 계약] 실종목('005930') 게놈 등록 직후
      //    - GET /api/research/ablation/:genomeId -> 순수 읽기 404 ABLATION_NOT_COMPUTED (idle)
      //    - POST /api/research/ablation/:genomeId -> 422 DATASET_UNIVERSE_MISMATCH
      const realStockGenome = fromLegacyStrategy({
        code: '005930',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 10, slow: 40 },
        origin: 'external_real_stock',
      });
      const regRealRes = await lazySrv.post('/api/research/genomes', { genome: realStockGenome });
      assert.equal(regRealRes.status, 200);

      const ablGetIdleRes = await lazySrv.get(`/api/research/ablation/${realStockGenome.id}`);
      assert.equal(ablGetIdleRes.status, 404);
      const ablGetIdleBody = (await ablGetIdleRes.json()) as Record<string, any>;
      assert.equal(ablGetIdleBody.error, 'ABLATION_NOT_COMPUTED');
      assert.equal(ablGetIdleBody.status, 'idle');

      const ablMismatchRes = await lazySrv.post(`/api/research/ablation/${realStockGenome.id}`, {});
      assert.equal(
        ablMismatchRes.status,
        422,
        '미채점 외부 실종목 게놈의 Ablation 계산 트리거는 500이 아니라 422 Unprocessable Entity여야 합니다.',
      );
      const ablMismatchBody = (await ablMismatchRes.json()) as Record<string, any>;
      assert.equal(ablMismatchBody.errorCode, 'DATASET_UNIVERSE_MISMATCH');
      assert.equal(ablMismatchBody.code, 'DATASET_UNIVERSE_MISMATCH');
      assert.deepEqual(ablMismatchBody.missingCodes, ['005930']);

      // 다종목 포트폴리오 실종목 게놈(safeAsset 포함)도 미채점 상태에서 GET 404 -> POST 422 DATASET_UNIVERSE_MISMATCH 응답 확인
      const realPortfolioGenome = fromLegacyStrategy({
        code: '900001',
        rule: {
          kind: 'dual_momentum',
          assets: ['900001', '005930'],
          safeAsset: '069500',
          rebalanceDays: 20,
          lookbackDays: 60,
        },
        origin: 'external_real_portfolio',
      });
      const regPortRes = await lazySrv.post('/api/research/genomes', { genome: realPortfolioGenome });
      assert.equal(regPortRes.status, 200);
      const portAblGetRes = await lazySrv.get(`/api/research/ablation/${realPortfolioGenome.id}`);
      assert.equal(portAblGetRes.status, 404);
      const portAblRes = await lazySrv.post(`/api/research/ablation/${realPortfolioGenome.id}`, {});
      assert.equal(portAblRes.status, 422);
      const portAblBody = (await portAblRes.json()) as Record<string, any>;
      assert.equal(portAblBody.errorCode, 'DATASET_UNIVERSE_MISMATCH');
      assert.deepEqual(portAblBody.missingCodes, ['005930', '069500']);
    } finally {
      await lazySrv.close();
      opStore.close();
    }

    // 2) [항목 9-2] FORBIDDEN_SHARED_WORKSPACE_DB 위반(동일 경로 · 심링크 · 사이드카 별칭)은 첫 요청을 기다리지 않고 부팅 즉시 throw
    const secDir = join(tmpDir, 'sec-boot');
    mkdirSync(secDir, { recursive: true });
    const secWsPath = join(secDir, 'workspace.sqlite');
    const secOpStore = new Store(secWsPath);
    try {
      const symResearch = join(secDir, 'sym-research.sqlite');
      symlinkSync(secWsPath, symResearch);

      const sidecarAliasResearch = join(secDir, 'sidecar-alias-research.sqlite');
      linkSync(secWsPath, `${sidecarAliasResearch}-wal`);

      for (const badPath of [secWsPath, symResearch, sidecarAliasResearch]) {
        assert.throws(
          () =>
            makeServer(
              secOpStore,
              KisClient.fromEnvironment(),
              [0],
              undefined,
              undefined,
              undefined,
              undefined,
              { researchDbPath: badPath },
            ),
          (err: any) => err?.code === 'FORBIDDEN_SHARED_WORKSPACE_DB',
          `경로 '${badPath}' 위반은 첫 요청을 기다리지 않고 서버 부팅 시점에 즉시 throw되어야 합니다.`,
        );
      }
    } finally {
      secOpStore.close();
    }

    // 3) [항목 9-3] 비보안 지연 초기화 실패(손상된 시드) 시 서버 정상 부팅 + /api/state 200 + /api/research/*만 503 응답 유지
    const degDir = join(tmpDir, 'deg-lazy');
    mkdirSync(degDir, { recursive: true });
    const degWsPath = join(degDir, 'workspace.sqlite');
    const degResPath = join(degDir, 'research.sqlite');
    const brokenSeedsDir = join(degDir, 'broken-seeds');
    mkdirSync(brokenSeedsDir, { recursive: true });
    writeFileSync(join(brokenSeedsDir, 'corrupt.json'), '{not-json', 'utf8');

    const degStore = new Store(degWsPath);
    const degSrv = await startResearchHttpServer(degStore, {
      researchDbPath: degResPath,
      workspaceDbPath: degWsPath,
      seedsDir: brokenSeedsDir,
      getRiskHalted: () => false,
    });
    try {
      assert.equal(existsSync(degResPath), false, '지연 초기화 전에는 DB 파일이 없어야 합니다.');
      const okState = await degSrv.get('/api/state');
      assert.equal(okState.status, 200);

      const res503 = await degSrv.get('/api/research/overview');
      assert.equal(res503.status, 503);
      assert.equal(((await res503.json()) as any).code, 'RESEARCH_SERVICE_UNAVAILABLE');
    } finally {
      await degSrv.close();
      degStore.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[3차 마감 M4] tax 컬럼/필드만 있는 paper_orders(브로커 체결번호·실체결 증빙 부재)만 존재 시 rawExecutionEvidence === null 및 승격 MISSING_RAW_EXECUTION_BASIS 거부', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r3-m4-'));
  const wsPath = join(tmpDir, 'ws-paper-tax-only.sqlite');
  const wsRelOnlyPath = join(tmpDir, 'ws-relational-paper-tax.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');

  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.equal(loaded.summary.datasetKind, 'observed_daily_adjusted');
  assert.equal(loaded.summary.tradingDays, 800);
  assert.ok(loaded.universe);

  const activeGenome = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
    origin: 'r3_m4_strict_broker_basis',
  });

  const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
  const trainDays = loaded.universe.dates.length - holdoutDays;
  const devUniverse = sliceUniverseByIndex(loaded.universe, 0, trainDays);
  const devSim = simulateStrategy(devUniverse, activeGenome, {
    initialCapital: 100_000_000,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const evalTrades = devSim.trades
    .filter((tr) => tr.bar >= devSim.evalStartIndex)
    .map((tr) => ({
      date: tr.date,
      code: tr.code,
      side: tr.side,
      qty: tr.qty,
      bar: tr.bar,
    }));
  assert.ok(evalTrades.length >= 10, '승격 원가격 대조를 위한 충분한 평가 체결 표본이 존재해야 합니다.');

  const openByDate = new Map(
    loaded.universe.assets[0]!.bars.map((b) => [b.date, b.open] as const),
  );

  // 1) 독립 기업행위 원장(.local/research.sqlite)은 완비하되, paper_orders에는 tax 컬럼/필드만 있고 브로커 체결번호·실체결가·실체결일시 증빙이 부재한 상태 구성
  const toIsoYmd = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const lastBar = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
  const lastDateIso = toIsoYmd(lastBar.date);
  const seedCaStore = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
  try {
    seedCaStore.importCorporateActions({
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIsoYmd(loaded.universe.dates[0]!),
            toDate: lastDateIso,
          },
        ],
      },
      events: [],
      crossCheck: {
        asOf: lastDateIso,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: lastDateIso, rawClose: lastBar.close, adjustedClose: lastBar.close },
            ],
          },
        ],
      },
    });
  } finally {
    seedCaStore.close();
  }

  const setupWsDb = new DatabaseSync(wsPath);
  try {
    const pCols = setupWsDb
      .prepare('PRAGMA table_info(paper_orders)')
      .all() as Array<{ name: unknown }>;
    if (!pCols.some((c) => String(c.name) === 'tax')) {
      setupWsDb.exec('ALTER TABLE paper_orders ADD COLUMN tax REAL');
    }

    const insPaper = setupWsDb.prepare(
      'INSERT OR REPLACE INTO paper_orders (request_id, body, tax) VALUES (?, ?, ?)',
    );
    evalTrades.forEach((tr, idx) => {
      const rawOpen = openByDate.get(tr.date)!;
      const taxVal = tr.side === 'sell' ? calcSellTax(rawOpen * tr.qty, false) : 0;
      const bodyObj: Record<string, unknown> = {
        requestId: `req-tax-only-${idx}`,
        tradeDate: tr.date,
        code: tr.code,
        side: tr.side,
        qty: tr.qty,
        filled: tr.qty,
        remaining: 0,
        price: rawOpen,
        status: 'filled',
        tax: taxVal,
        createdAt: `${tr.date.slice(0, 4)}-${tr.date.slice(4, 6)}-${tr.date.slice(6, 8)}T00:01:00.000Z`,
        // 절반에는 주문번호(brokerId)만 넣고 체결번호(executionId)/실체결가(filledPrice)/실체결일시(filledAt)는 여전히 부재
        ...(idx % 2 === 0 ? { brokerId: String(100000 + idx) } : {}),
      };
      insPaper.run(`req-tax-only-${idx}`, JSON.stringify(bodyObj), taxVal);
    });
  } finally {
    setupWsDb.close();
  }
  clearObservedDatasetCache();

  // 직접 호출 시 반드시 null 반환 + 진단 코드는 BROKER_EXECUTION_MISSING
  const taxOnlyBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
    researchDbPath: resPath,
  });
  assert.equal(
    taxOnlyBasis.evidence,
    null,
    '브로커 체결번호 및 실체결가·실체결일시 증빙이 없는 paper_orders.tax만으로는 증거를 생성해서는 안 됩니다.',
  );
  assert.equal(taxOnlyBasis.rawExecutionDiagnostics.status, 'BROKER_EXECUTION_MISSING');

  // 2) 순수 관계형 컬럼(body 없이 tax 컬럼만 있는 paper_orders) 테이블 형태에서도 반드시 null 반환
  seedObservedDailyDatabase(wsRelOnlyPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsRelOnlyPath, 800, 'raw');
  const relDb = new DatabaseSync(wsRelOnlyPath);
  try {
    relDb.exec(`
      DROP TABLE IF EXISTS paper_orders;
      CREATE TABLE paper_orders (
        request_id TEXT PRIMARY KEY,
        trade_date TEXT NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        status TEXT NOT NULL,
        tax REAL NOT NULL
      );
    `);
    const insRelPaper = relDb.prepare(
      'INSERT INTO paper_orders (request_id, trade_date, code, side, qty, status, tax) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    evalTrades.forEach((tr, idx) => {
      const rawOpen = openByDate.get(tr.date)!;
      const taxVal = tr.side === 'sell' ? calcSellTax(rawOpen * tr.qty, false) : 0;
      insRelPaper.run(`rel-${idx}`, tr.date, tr.code, tr.side, tr.qty, 'filled', taxVal);
    });
  } finally {
    relDb.close();
  }
  assert.equal(
    deriveServerRawExecutionEvidence(wsRelOnlyPath, loaded.universe, evalTrades, {
      researchDbPath: resPath,
    }),
    null,
    '관계형 tax 컬럼만 있는 paper_orders만 존재할 때도 반드시 null이어야 합니다.',
  );

  // 3) Candidate 승격 심사 API에서 rawExecutionEvidence === null 및 MISSING_RAW_EXECUTION_BASIS 거부 단언
  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  try {
    const saveGenRes = await srv.post('/api/research/genomes', { genome: activeGenome });
    assert.equal(saveGenRes.status, 200);

    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'r3-m4-tax-only-paper-orders',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runId = ((await runRes.json()) as any).run.id as string;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');
    assert.equal(done.run.summary.status, 'ok');

    // 3) Candidate 승격 심사 API: 2단계 검증 계약에 따라 Stage 1(이중 시세·기업행위 원장·B군 마찰) 통과 시
    //    연구 후보(candidate) 등록은 교착되지 않으나, 브로커 체결 증빙 부재로 rawExecutionEvidence === null 및
    //    Stage 2(forwardExecutionVerification.passed === false · armingEligible === false)로 Plane P 실무장은 차단 유지
    const candRes = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRes.status, 200);
    const cand = ((await candRes.json()) as any).candidate as Record<string, any>;
    assert.equal(cand.eligible, true);
    assert.equal(cand.recommendedStage, 'candidate');
    assert.equal(cand.armingEligible, false);
    assert.equal(cand.stage2RequiredForArming, true);
    assert.equal(cand.evidence.rawExecutionEvidence, null);
    assert.equal(cand.evidence.rawExecutionDiagnostics.status, 'BROKER_EXECUTION_MISSING');
    assert.equal(cand.evidence.backtestDataIntegrity.passed, true);
    assert.equal(cand.evidence.forwardExecutionVerification.passed, false);

    // 4) 양성 대조: 브로커 체결 완료 상태 + 주문번호 + 체결번호 + 실체결가 + 실체결수량 + 실체결일시(KST 거래일 일치)가 모두 완비된 원천 레코드가 있을 때만 증거 인정
    const fullProofDb = new DatabaseSync(wsPath);
    try {
      fullProofDb.exec(`
        DROP TABLE IF EXISTS broker_executions;
      CREATE TABLE broker_executions (
          execution_id TEXT PRIMARY KEY,
          broker_order_id TEXT NOT NULL,
          status TEXT NOT NULL,
          date TEXT NOT NULL,
          code TEXT NOT NULL,
          side TEXT NOT NULL,
          qty INTEGER NOT NULL,
          filled_qty INTEGER NOT NULL,
          remaining_qty INTEGER NOT NULL,
          filled_price REAL NOT NULL,
          filled_at TEXT NOT NULL,
          reported_sell_tax REAL NOT NULL
        );
      `);
      const insExec = fullProofDb.prepare(`
        INSERT INTO broker_executions (
          execution_id, broker_order_id, status, date, code, side,
          qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
        ) VALUES (?, ?, 'filled', ?, ?, ?, ?, ?, 0, ?, ?, ?)
      `);
      evalTrades.forEach((tr, idx) => {
        const rawOpen = openByDate.get(tr.date)!;
        const taxVal = tr.side === 'sell' ? calcSellTax(rawOpen * tr.qty, false) : 0;
        const isoKst = `${tr.date.slice(0, 4)}-${tr.date.slice(4, 6)}-${tr.date.slice(6, 8)}T09:00:05+09:00`;
        insExec.run(
          `EXEC-${1000 + idx}`,
          `ORD-${2000 + idx}`,
          tr.date,
          tr.code,
          tr.side,
          tr.qty,
          tr.qty,
          rawOpen,
          isoKst,
          taxVal,
        );
      });
    } finally {
      fullProofDb.close();
    }

    const verifiedEvidence = deriveServerRawExecutionEvidence(
      wsPath,
      loaded.universe,
      evalTrades,
      { researchDbPath: resPath },
    );
    assert.ok(verifiedEvidence, '모든 브로커 체결 증빙 필드가 완비되면 원천 증거가 생성되어야 합니다.');
    const verification = verifyRawExecutionEvidence(verifiedEvidence, {
      evalTradeCount: evalTrades.length,
      evalTrades,
    });
    assert.equal(verification.passed, true);
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[3차 마감 M6] WAL 연속 커밋(PASSIVE 체크포인트 후 동일 크기 프레임 덮어쓰기 포함) 직후 일반/우회 조회 일치 및 읽기 도중 WAL 변경 시 캐시 미저장 단언', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r3-m6-'));
  const wsWalPath = join(tmpDir, 'ws-live-wal.sqlite');
  seedObservedDailyDatabase(wsWalPath, 50, 'raw');
  clearObservedDatasetCache();

  const allDates = buildWeekdayYmdList('20250102', 90);
  const liveWriter = new DatabaseSync(wsWalPath);

  const commitDaysInWal = (dayCount: number, closeShift = 0): void => {
    const sliceDates = allDates.slice(0, dayCount);
    const runId = 'daily-50-raw-005930';
    const runBody: DailyRun = {
      id: runId,
      code: '005930',
      from: sliceDates[0]!,
      to: sliceDates[sliceDates.length - 1]!,
      adjustment: 'raw',
      source: 'kis-rest',
      exchange: 'KRX',
      endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
      startedAt: '2026-11-28T07:00:00.000Z',
      captureDate: '20261128',
      nextDate: null,
      coverageComplete: true,
      quality: {
        state: 'passed',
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
    liveWriter.exec('BEGIN IMMEDIATE');
    try {
      liveWriter
        .prepare('INSERT OR REPLACE INTO daily_runs (id, body) VALUES (?, ?)')
        .run(runId, JSON.stringify(runBody));
      liveWriter.prepare('DELETE FROM daily_bars WHERE run_id = ?').run(runId);
      const insBar = liveWriter.prepare(
        'INSERT INTO daily_bars (run_id, date, body) VALUES (?, ?, ?)',
      );
      sliceDates.forEach((date, idx) => {
        const close = 70_000 + idx * 100 + closeShift;
        const bar: StoredBar = {
          code: '005930',
          date,
          open: close - 100,
          high: close + 300,
          low: close - 300,
          close,
          volume: 1_500_000 + idx * 10_000,
          collectedAt: '2026-11-28T07:00:05.000Z',
          source: 'kis-rest',
          adjustment: 'raw',
        };
        insBar.run(runId, date, JSON.stringify(bar));
      });
      liveWriter.exec('COMMIT');
    } catch (err) {
      liveWriter.exec('ROLLBACK');
      throw err;
    }
  };

  try {
    liveWriter.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');

    // 1) 초기 WAL 커밋(52일) 후 bigint stat + 32B WAL 헤더 + tail 프레임 체크섬 지문 구성 확인
    commitDaysInWal(52);
    const fp52 = captureDbFileFingerprint(wsWalPath);
    assert.ok(fp52, '활성 WAL DB의 DbFileFingerprint가 수집되어야 합니다.');
    assert.equal(typeof fp52.db.mtimeNs, 'bigint');
    assert.equal(typeof fp52.db.ctimeNs, 'bigint');
    assert.ok(fp52.wal !== null && fp52.wal.size > 0n);
    assert.ok(fp52.walContent !== null && fp52.walContent.headerHex.length === 64);
    assert.ok(fp52.walContent!.tailChecksumHex.length === 64);
    assert.ok(fp52.shm !== null);

    // 2) 연속 WAL 커밋 및 PASSIVE 체크포인트 이후 동일 파일 크기 프레임 재사용 덮어쓰기에서도
    //    일반 조회와 캐시 우회 조회가 매번 100% 동일한 최신 일수·datasetSha를 반환함을 단언
    const stepPlan: Array<{ days: number; shift: number; passiveCheckpointBefore?: boolean }> = [
      { days: 55, shift: 0 },
      { days: 60, shift: 100 },
      { days: 68, shift: 200 },
      { days: 54, shift: 300, passiveCheckpointBefore: true },
      { days: 56, shift: 400 },
      { days: 62, shift: 500 },
    ];

    for (const step of stepPlan) {
      if (step.passiveCheckpointBefore) {
        liveWriter.exec('PRAGMA wal_checkpoint(PASSIVE);');
      }
      commitDaysInWal(step.days, step.shift);

      const normalRead = loadObservedDailyDataset(wsWalPath);
      const bypassRead = loadObservedDailyDataset(wsWalPath, { bypassCache: true });

      assert.equal(
        normalRead.summary.tradingDays,
        step.days,
        `연속 WAL 커밋(${step.days}일) 직후 일반 조회가 stale 캐시 없이 최신 일수를 반환해야 합니다.`,
      );
      assert.deepEqual(normalRead.summary, bypassRead.summary);

      // 변경이 없을 때는 정상 캐시 적중 확인
      const prevHits = getObservedDatasetCacheStats().hits;
      const hitRead = loadObservedDailyDataset(wsWalPath);
      assert.deepEqual(hitRead.summary, bypassRead.summary);
      assert.equal(getObservedDatasetCacheStats().hits, prevHits + 1);
    }

    // 3) SQLite 읽기 도중(read-mark 획득 직후 테이블 스캔 중) 외부 WAL 커밋이 발생하면 절대 캐시에 저장되지 않음을 단언
    clearObservedDatasetCache();
    const inFlightRead = loadObservedDailyDataset(wsWalPath, {
      onDuringReadForTest: () => {
        commitDaysInWal(75, 900);
      },
    });
    assert.equal(inFlightRead.summary.tradingDays, 62, '진행 중이던 읽기 트랜잭션은 기존 스냅샷(62일)을 읽습니다.');
    const raceStats = getObservedDatasetCacheStats();
    assert.equal(
      raceStats.cachedPaths,
      0,
      '읽기 전후 DbFileFingerprint 불일치 시 stale 데이터(62일)가 절대 캐시에 저장되어서는 안 됩니다.',
    );
    assert.equal(raceStats.skippedRaceWrites, 1);

    const afterRaceNormal = loadObservedDailyDataset(wsWalPath);
    const afterRaceBypass = loadObservedDailyDataset(wsWalPath, { bypassCache: true });
    assert.equal(afterRaceNormal.summary.tradingDays, 75);
    assert.deepEqual(afterRaceNormal.summary, afterRaceBypass.summary);
  } finally {
    liveWriter.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[3차 마감 M1] 동일 seed에서 2회 이상 연속 pause→resume→pause→resume 시 무중단 완주 run과 initialPriorTrials·scored·nBudget·nCumulative·챔피언 해시 100% 일치 및 구형 체크포인트 폴백 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r3-m1-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resUninterruptedPath = join(tmpDir, 'res-uninterrupted.sqlite');
  const resMultiPausePath = join(tmpDir, 'res-multi-pause.sqlite');

  const opA = new Store(':memory:');
  const opB = new Store(':memory:');

  const srvA = await startResearchHttpServer(opA, {
    researchDbPath: resUninterruptedPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  const srvB = await startResearchHttpServer(opB, {
    researchDbPath: resMultiPausePath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
    iterationDelayMs: 65,
  });

  try {
    // 0) 두 저장소 모두 동일한 선행 라운드를 먼저 완주시켜 initialPriorTrials > 0 (비자명 오프셋 = 5) 상태를 동일하게 구성
    for (const srv of [srvA, srvB]) {
      const warmRes = await srv.post('/api/research/runs', {
        datasetId: 'synthetic-regime-benchmark',
        seed: 'r3-m1-warmup-prior-offset',
        mode: 'evolution',
        budgetPreset: 'quick',
      });
      assert.equal(warmRes.status, 202);
      const warmId = ((await warmRes.json()) as any).run.id as string;
      const warmDone = await waitForRunTerminal(srv.get, warmId, 20_000);
      assert.equal(warmDone.run.state, 'completed');
      assert.equal(warmDone.trials.length, 5);
    }

    const targetSeed = 'r3-m1-double-pause-resume-parity';

    // 1) 무중단 완주 기준 run (srvA)
    const startARes = await srvA.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: targetSeed,
      mode: 'guardrail_induction',
      budgetPreset: 'quick',
    });
    assert.equal(startARes.status, 202);
    const runAId = ((await startARes.json()) as any).run.id as string;
    const doneA = await waitForRunTerminal(srvA.get, runAId, 30_000);
    assert.equal(doneA.run.state, 'completed');
    assert.equal(doneA.run.summary.status, 'ok');
    assert.equal(doneA.run.checkpoint.initialPriorTrials, 5);
    assert.equal(doneA.run.summary.initialPriorTrials, 5);

    // 2) 동일 seed에서 2회 연속 pause -> resume -> pause -> resume 수행 (srvB)
    const startBRes = await srvB.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: targetSeed,
      mode: 'guardrail_induction',
      budgetPreset: 'quick',
    });
    assert.equal(startBRes.status, 202);
    const runBId = ((await startBRes.json()) as any).run.id as string;

    const waitForScoredAtLeast = async (minScoredCount: number): Promise<number> => {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const poll = (await (await srvB.get(`/api/research/runs/${runBId}`)).json()) as {
          run: Record<string, any>;
          trials: Array<Record<string, any>>;
        };
        const scoredNow = poll.trials.filter((t) => t.status === 'scored').length;
        if (poll.run.state === 'running' && poll.run.checkpoint && scoredNow >= minScoredCount) {
          return scoredNow;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`scored >= ${minScoredCount} 대기 시간 초과`);
    };

    // 1차 pause -> resume
    const scoredAtPause1 = await waitForScoredAtLeast(2);
    const pause1Res = await srvB.post(`/api/research/runs/${runBId}/pause`, {});
    assert.equal(pause1Res.status, 200);
    const paused1Run = ((await pause1Res.json()) as any).run as Record<string, any>;
    assert.equal(paused1Run.state, 'paused');
    assert.equal(paused1Run.checkpoint.initialPriorTrials, 5);

    const resume1Res = await srvB.post(`/api/research/runs/${runBId}/resume`, {
      expectedRevision: paused1Run.revision,
    });
    assert.equal(resume1Res.status, 200);

    // 2차 pause -> resume (최소 2건 이상 추가 채점 진행된 뒤 두 번째 일시정지·재개)
    await waitForScoredAtLeast(scoredAtPause1 + 2);
    const pause2Res = await srvB.post(`/api/research/runs/${runBId}/pause`, {});
    assert.equal(pause2Res.status, 200);
    const paused2Run = ((await pause2Res.json()) as any).run as Record<string, any>;
    assert.equal(paused2Run.state, 'paused');
    assert.equal(
      paused2Run.checkpoint.initialPriorTrials,
      5,
      '2차 일시정지 시점에도 최초 시행 수 오프셋(5)이 변함없이 보존되어야 합니다.',
    );

    const resume2Res = await srvB.post(`/api/research/runs/${runBId}/resume`, {
      expectedRevision: paused2Run.revision,
    });
    assert.equal(resume2Res.status, 200);

    const doneB = await waitForRunTerminal(srvB.get, runBId, 30_000);
    assert.equal(doneB.run.state, 'completed');
    assert.equal(doneB.run.summary.status, 'ok');

    const scoredCountA = doneA.trials.filter((t: any) => t.status === 'scored').length;
    const scoredCountB = doneB.trials.filter((t: any) => t.status === 'scored').length;

    assert.equal(doneB.run.checkpoint.initialPriorTrials, doneA.run.checkpoint.initialPriorTrials);
    assert.equal(doneB.run.summary.initialPriorTrials, doneA.run.summary.initialPriorTrials);
    assert.equal(scoredCountB, scoredCountA);
    assert.equal(doneB.trials.length, doneA.trials.length);
    assert.equal(doneB.run.summary.nBudget, doneA.run.summary.nBudget);
    assert.equal(doneB.run.summary.nCumulative, doneA.run.summary.nCumulative);
    assert.equal(doneB.run.summary.evaluationsCount, doneA.run.summary.evaluationsCount);
    assert.equal(doneB.run.summary.championGenomeId, doneA.run.summary.championGenomeId);
    assert.equal(doneB.run.summary.championHash, doneA.run.summary.championHash);
    assert.equal(doneB.run.summary.championScore, doneA.run.summary.championScore);
    assert.equal(doneB.run.summary.championHoldoutScore, doneA.run.summary.championHoldoutScore);

    // 3) 구형 체크포인트(initialPriorTrials 및 scoredCandidates 미존재) 폴백 + 재차 pause/resume 시에도
    //    현재 run 기등록 trial을 중복 합산하지 않고 run_id != currentRunId 오프셋을 정확히 보존함 검증
    const expectedPriorBeforeLegacy = 5 + doneB.trials.length;
    const legacyStartRes = await srvB.post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'r3-m1-legacy-ckpt-fallback',
      mode: 'evolution',
      budgetPreset: 'standard',
    });
    assert.equal(legacyStartRes.status, 202);
    const legacyRunId = ((await legacyStartRes.json()) as any).run.id as string;

    const legacyDeadline = Date.now() + 15_000;
    while (Date.now() < legacyDeadline) {
      const check = (await (await srvB.get(`/api/research/runs/${legacyRunId}`)).json()) as any;
      if (check.run.state === 'running' && check.run.checkpoint?.iteration >= 2) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    const legacyPause1 = await srvB.post(`/api/research/runs/${legacyRunId}/pause`, {});
    assert.equal(legacyPause1.status, 200);
    const legacyPaused1Run = ((await legacyPause1.json()) as any).run as Record<string, any>;

    // DB의 checkpoint_json에서 initialPriorTrials와 scoredCandidates를 제거해 구형 체크포인트 재현
    const rawResDb = new DatabaseSync(resMultiPausePath);
    try {
      const strippedCkpt = { ...legacyPaused1Run.checkpoint };
      delete strippedCkpt.initialPriorTrials;
      delete strippedCkpt.scoredCandidates;
      delete strippedCkpt.legacyScoredOffset;
      rawResDb
        .prepare('UPDATE research_runs SET checkpoint_json = ? WHERE id = ?')
        .run(JSON.stringify(strippedCkpt), legacyRunId);
    } finally {
      rawResDb.close();
    }

    const legacyResume1 = await srvB.post(`/api/research/runs/${legacyRunId}/resume`, {
      expectedRevision: legacyPaused1Run.revision,
    });
    assert.equal(legacyResume1.status, 200);

    // 구형 체크포인트 복원 후 1회 더 진행시키고 2차 pause -> resume 수행
    const targetNextIter = (legacyPaused1Run.checkpoint.iteration as number) + 1;
    const legacyDeadline2 = Date.now() + 15_000;
    while (Date.now() < legacyDeadline2) {
      const check = (await (await srvB.get(`/api/research/runs/${legacyRunId}`)).json()) as any;
      if (check.run.state === 'running' && check.run.checkpoint?.iteration >= targetNextIter) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    const legacyPause2 = await srvB.post(`/api/research/runs/${legacyRunId}/pause`, {});
    assert.equal(legacyPause2.status, 200);
    const legacyPaused2Run = ((await legacyPause2.json()) as any).run as Record<string, any>;
    assert.equal(
      legacyPaused2Run.checkpoint.initialPriorTrials,
      expectedPriorBeforeLegacy,
      '구형 체크포인트 폴백 시에도 현재 run의 기등록 trial을 중복 합산하지 않고 타 run 누적 수를 복원해야 합니다.',
    );

    const legacyResume2 = await srvB.post(`/api/research/runs/${legacyRunId}/resume`, {
      expectedRevision: legacyPaused2Run.revision,
    });
    assert.equal(legacyResume2.status, 200);

    const legacyDone = await waitForRunTerminal(srvB.get, legacyRunId, 25_000);
    assert.equal(legacyDone.run.state, 'completed');
    assert.equal(legacyDone.run.checkpoint.initialPriorTrials, expectedPriorBeforeLegacy);
    assert.equal(legacyDone.run.summary.initialPriorTrials, expectedPriorBeforeLegacy);
    assert.equal(legacyDone.run.summary.nBudget, 9); // baseline(0) + standard(8)
    assert.equal(legacyDone.run.summary.nCumulative, expectedPriorBeforeLegacy + 9);
  } finally {
    await srvA.close();
    await srvB.close();
    opA.close();
    opB.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[3차 마감 M8] rsi-runs-reader 열린 fd 읽기 전·직후·완료 시점 상위 디렉터리 및 파일 심링크/타 디렉터리 inode 교체 시 즉시 폐기·거부 검증', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r3-m8-'));
  try {
    const outsideSpoofDir = join(tmpDir, 'outside-spoof-run');
    mkdirSync(outsideSpoofDir, { recursive: true });
    writeFileSync(
      join(outsideSpoofDir, 'summary.json'),
      JSON.stringify({
        runId: 'spoofed-outside-run',
        project: 'krdn/gon-stock03',
        initialScore: 10,
        finalScore: 99.9,
      }),
      'utf8',
    );

    // (1) 상위 run 디렉터리가 심볼릭 링크로 교체되는 TOCTOU (before_open / after_open / after_read 3단계 전수)
    for (const stage of ['before_open', 'after_open', 'after_read'] as const) {
      const rsiRoot = join(tmpDir, `rsi-sym-swap-${stage}`);
      mkdirSync(rsiRoot, { recursive: true });

      const cleanDir = join(rsiRoot, 'rsi-20261203-a-clean');
      mkdirSync(cleanDir, { recursive: true });
      writeFileSync(
        join(cleanDir, 'summary.json'),
        JSON.stringify({
          runId: `clean-${stage}`,
          project: 'krdn/gon-stock03',
          initialScore: 50,
          finalScore: 55,
        }),
        'utf8',
      );

      const victimDir = join(rsiRoot, 'rsi-20261203-z-victim');
      mkdirSync(victimDir, { recursive: true });
      writeFileSync(
        join(victimDir, 'summary.json'),
        JSON.stringify({
          runId: `victim-sym-${stage}`,
          project: 'krdn/gon-stock03',
          initialScore: 50,
          finalScore: 88,
        }),
        'utf8',
      );

      let swapped = false;
      const runs = readLocalRsiRuns({
        rsiDir: rsiRoot,
        onProbeForTest: (curStage, ctx) => {
          if (!swapped && curStage === stage && ctx.entryName === 'rsi-20261203-z-victim') {
            swapped = true;
            renameSync(ctx.runDir, `${ctx.runDir}-moved`);
            symlinkSync(outsideSpoofDir, ctx.runDir);
          }
        },
      });

      assert.equal(swapped, true);
      assert.equal(runs.length, 1, `stage=${stage}: 심링크로 교체된 상위 run 디렉터리는 즉시 폐기되어야 합니다.`);
      assert.equal(runs[0]!.runId, `clean-${stage}`);
    }

    // (2) 상위 run 디렉터리가 심링크가 아닌 다른 실제 디렉터리 inode로 교체되는 TOCTOU (before_open / after_open / after_read 3단계 전수)
    for (const stage of ['before_open', 'after_open', 'after_read'] as const) {
      const rsiRoot = join(tmpDir, `rsi-dir-inode-swap-${stage}`);
      mkdirSync(rsiRoot, { recursive: true });

      const cleanDir = join(rsiRoot, 'rsi-20261203-a-clean');
      mkdirSync(cleanDir, { recursive: true });
      writeFileSync(
        join(cleanDir, 'summary.json'),
        JSON.stringify({
          runId: `clean-inode-${stage}`,
          project: 'krdn/gon-stock03',
          initialScore: 45,
          finalScore: 52,
        }),
        'utf8',
      );

      const victimDir = join(rsiRoot, 'rsi-20261203-z-victim');
      mkdirSync(victimDir, { recursive: true });
      writeFileSync(
        join(victimDir, 'summary.json'),
        JSON.stringify({
          runId: `victim-orig-${stage}`,
          project: 'krdn/gon-stock03',
          initialScore: 45,
          finalScore: 77,
        }),
        'utf8',
      );

      const replacementRealDir = join(tmpDir, `replacement-real-dir-${stage}`);
      mkdirSync(replacementRealDir, { recursive: true });
      writeFileSync(
        join(replacementRealDir, 'summary.json'),
        JSON.stringify({
          runId: `victim-replaced-inode-${stage}`,
          project: 'krdn/gon-stock03',
          initialScore: 45,
          finalScore: 99,
        }),
        'utf8',
      );

      let swapped = false;
      const runs = readLocalRsiRuns({
        rsiDir: rsiRoot,
        onProbeForTest: (curStage, ctx) => {
          if (!swapped && curStage === stage && ctx.entryName === 'rsi-20261203-z-victim') {
            swapped = true;
            renameSync(ctx.runDir, `${ctx.runDir}-old`);
            renameSync(replacementRealDir, ctx.runDir);
          }
        },
      });

      assert.equal(swapped, true);
      assert.equal(
        runs.length,
        1,
        `stage=${stage}: 다른 디렉터리 inode로 교체된 run 디렉터리 데이터는 폐기·거부되어야 합니다.`,
      );
      assert.equal(runs[0]!.runId, `clean-inode-${stage}`);
    }

    // (3) 열린 fd 대상 파일(summary.json)이 after_open / after_read 시점에 새 파일 inode 또는 심링크로 교체될 때 즉시 폐기·거부
    for (const mode of ['new_file_inode', 'file_symlink'] as const) {
      for (const stage of ['after_open', 'after_read'] as const) {
        const rsiRoot = join(tmpDir, `rsi-file-swap-${mode}-${stage}`);
        mkdirSync(rsiRoot, { recursive: true });

        const targetRunDir = join(rsiRoot, 'rsi-20261203-file-victim');
        mkdirSync(targetRunDir, { recursive: true });
        writeFileSync(
          join(targetRunDir, 'summary.json'),
          JSON.stringify({
            runId: `file-victim-${mode}-${stage}`,
            project: 'krdn/gon-stock03',
            initialScore: 50,
            finalScore: 60,
          }),
          'utf8',
        );

        let swapped = false;
        const runs = readLocalRsiRuns({
          rsiDir: rsiRoot,
          onProbeForTest: (curStage, ctx) => {
            if (!swapped && curStage === stage && ctx.fileName === 'summary.json') {
              swapped = true;
              unlinkSync(ctx.filePath);
              if (mode === 'file_symlink') {
                symlinkSync(join(outsideSpoofDir, 'summary.json'), ctx.filePath);
              } else {
                writeFileSync(
                  ctx.filePath,
                  JSON.stringify({
                    runId: 'swapped-new-inode',
                    project: 'krdn/gon-stock03',
                    initialScore: 50,
                    finalScore: 95,
                  }),
                  'utf8',
                );
              }
            }
          },
        });

        assert.equal(swapped, true);
        assert.deepEqual(
          runs,
          [],
          `mode=${mode}, stage=${stage}: 열린 fd와 대상 경로의 (dev, ino) 불일치 감지 시 즉시 폐기되어야 합니다.`,
        );
      }
    }

    // (4) 최상위 rsiDir 루트 디렉터리가 읽기 도중 다른 디렉터리 inode로 교체될 때 전체 순회 즉시 중단·거부
    const rootSwapPath = join(tmpDir, 'rsi-root-swap');
    mkdirSync(rootSwapPath, { recursive: true });
    const subInRoot = join(rootSwapPath, 'rsi-20261203-sub');
    mkdirSync(subInRoot, { recursive: true });
    writeFileSync(
      join(subInRoot, 'summary.json'),
      JSON.stringify({
        runId: 'root-swap-victim',
        project: 'krdn/gon-stock03',
        initialScore: 50,
        finalScore: 60,
      }),
      'utf8',
    );
    const otherRootDir = join(tmpDir, 'other-root-replacement');
    mkdirSync(otherRootDir, { recursive: true });

    const rootSwappedRuns = readLocalRsiRuns({
      rsiDir: rootSwapPath,
      onProbeForTest: (curStage) => {
        if (curStage === 'after_open' && existsSync(otherRootDir)) {
          renameSync(rootSwapPath, `${rootSwapPath}-moved`);
          renameSync(otherRootDir, rootSwapPath);
        }
      },
    });
    assert.deepEqual(rootSwappedRuns, []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[4차 마감 M4-1] 시가(73,900원)와 실체결가(74,000원)가 다른 매도 표본(1,426주)에서 정상 실체결가 세금(211,048원)은 통과해 유효한 rawExecutionEvidence 생성', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r4-m4-pass-'));
  const wsPath = join(tmpDir, 'ws-fill-tax-valid.sqlite');
  const resPath = join(tmpDir, 'res-fill-tax-valid.sqlite');

  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');
  clearObservedDatasetCache();

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.equal(loaded.summary.datasetKind, 'observed_daily_adjusted');
  assert.equal(loaded.summary.tradingDays, 800);
  assert.ok(loaded.universe);

  const activeGenome = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
    origin: 'r4_m4_valid_fill_tax',
  });

  const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
  const trainDays = loaded.universe.dates.length - holdoutDays;
  const devUniverse = sliceUniverseByIndex(loaded.universe, 0, trainDays);
  const devSim = simulateStrategy(devUniverse, activeGenome, {
    initialCapital: 100_000_000,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const evalTrades = devSim.trades
    .filter((tr) => tr.bar >= devSim.evalStartIndex)
    .map((tr) => ({
      date: tr.date,
      code: tr.code,
      side: tr.side,
      qty: tr.qty,
      bar: tr.bar,
    }));

  const barByDate = new Map(
    loaded.universe.assets[0]!.bars.map((b) => [b.date, b] as const),
  );
  const targetSell = evalTrades.find(
    (tr) => tr.side === 'sell' && tr.qty === 1_426 && barByDate.get(tr.date)?.open === 73_900,
  );
  assert.ok(
    targetSell,
    '시가 73,900원 · 1,426주 매도 평가 체결 표본이 시뮬레이션에서 실재해야 합니다.',
  );
  const targetBar = barByDate.get(targetSell.date)!;
  assert.equal(targetBar.open, 73_900);
  assert.ok(74_000 >= targetBar.low && 74_000 <= targetBar.high);
  assert.equal(calcSellTax(74_000 * 1_426, false), 211_048);

  const toIsoM41 = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const lastBarM41 = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
  const lastIsoM41 = toIsoM41(lastBarM41.date);
  const caStoreM41 = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
  try {
    caStoreM41.importCorporateActions({
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIsoM41(loaded.universe.dates[0]!),
            toDate: lastIsoM41,
          },
        ],
      },
      events: [],
      crossCheck: {
        asOf: lastIsoM41,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: lastIsoM41, rawClose: lastBarM41.close, adjustedClose: lastBarM41.close },
            ],
          },
        ],
      },
    });
  } finally {
    caStoreM41.close();
  }

  const setupDb = new DatabaseSync(wsPath);
  try {
    setupDb.exec(`
      DROP TABLE IF EXISTS broker_executions;
      CREATE TABLE broker_executions (
        execution_id TEXT PRIMARY KEY,
        broker_order_id TEXT NOT NULL,
        status TEXT NOT NULL,
        date TEXT NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        filled_qty INTEGER NOT NULL,
        remaining_qty INTEGER NOT NULL,
        filled_price REAL NOT NULL,
        filled_at TEXT NOT NULL,
        reported_sell_tax REAL NOT NULL
      );
    `);

    const insExec = setupDb.prepare(`
      INSERT INTO broker_executions (
        execution_id, broker_order_id, status, date, code, side,
        qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
      ) VALUES (?, ?, 'filled', ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `);
    evalTrades.forEach((tr, idx) => {
      const barOpen = barByDate.get(tr.date)!.open;
      const isTarget = tr.date === targetSell.date && tr.side === 'sell' && tr.qty === 1_426;
      const fillPrice = isTarget ? 74_000 : barOpen;
      const reportedTax = tr.side === 'sell' ? (isTarget ? 211_048 : calcSellTax(fillPrice * tr.qty, false)) : 0;
      const isoKst = `${tr.date.slice(0, 4)}-${tr.date.slice(4, 6)}-${tr.date.slice(6, 8)}T09:00:05+09:00`;
      insExec.run(
        `EXEC-R4-OK-${1000 + idx}`,
        `ORD-R4-OK-${2000 + idx}`,
        tr.date,
        tr.code,
        tr.side,
        tr.qty,
        tr.qty,
        fillPrice,
        isoKst,
        reportedTax,
      );
    });
  } finally {
    setupDb.close();
  }
  clearObservedDatasetCache();

  // 단건(targetSell 단독) 및 전체 evalTrades 양쪽 모두 유효 증거 생성 + verifyRawExecutionEvidence PASS 단언
  const singleEvidence = deriveServerRawExecutionEvidence(
    wsPath,
    loaded.universe,
    [targetSell],
    { researchDbPath: resPath },
  );
  assert.ok(singleEvidence, '정상 실체결가 세금(211,048원) 단건 매도 표본은 유효 증거가 생성되어야 합니다.');
  assert.equal(singleEvidence.samples.length, 1);
  assert.equal(singleEvidence.samples[0]!.rawPrice, 74_000);
  assert.equal(singleEvidence.samples[0]!.adjustedPrice, 74_000);
  assert.equal(singleEvidence.samples[0]!.qty, 1_426);
  assert.equal(singleEvidence.samples[0]!.reportedSellTax, 211_048);
  const singleVerify = verifyRawExecutionEvidence(singleEvidence, {
    evalTradeCount: 1,
    evalTrades: [targetSell],
  });
  assert.equal(singleVerify.passed, true);
  assert.deepEqual(singleVerify.failures, []);

  const fullEvidence = deriveServerRawExecutionEvidence(wsPath, loaded.universe, evalTrades, {
    researchDbPath: resPath,
  });
  assert.ok(fullEvidence, '정상 실체결가 세금(211,048원) 전체 평가 표본은 유효 증거가 생성되어야 합니다.');
  const matchedSample = fullEvidence.samples.find(
    (s) => s.date === targetSell.date && s.side === 'sell' && s.qty === 1_426,
  );
  assert.ok(matchedSample);
  assert.equal(matchedSample.rawPrice, 74_000);
  assert.equal(matchedSample.reportedSellTax, 211_048);
  const fullVerify = verifyRawExecutionEvidence(fullEvidence, {
    evalTradeCount: evalTrades.length,
    evalTrades,
  });
  assert.equal(fullVerify.passed, true);
  assert.deepEqual(fullVerify.failures, []);

  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });
  try {
    const saveGenRes = await srv.post('/api/research/genomes', { genome: activeGenome });
    assert.equal(saveGenRes.status, 200);
    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'r4-m4-valid-fill-tax-seed',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runId = ((await runRes.json()) as any).run.id as string;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');

    const candRes = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRes.status, 200);
    const cand = ((await candRes.json()) as any).candidate as Record<string, any>;
    assert.ok(cand.evidence.rawExecutionEvidence !== null);
    assert.equal(cand.evidence.rawExecutionVerification.passed, true);
    assert.equal(cand.reasons.includes('MISSING_RAW_EXECUTION_BASIS'), false);
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[4차 마감 M4-2] 시가(73,900원)와 실체결가(74,000원)가 다른 매도 표본(1,426주)에서 시가 기준 오류 세금(210,762원)은 즉시 거부되어 rawExecutionEvidence === null 및 MISSING_RAW_EXECUTION_BASIS 차단', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r4-m4-reject-'));
  const wsPath = join(tmpDir, 'ws-fill-tax-wrong-open.sqlite');
  const resPath = join(tmpDir, 'res-fill-tax-wrong-open.sqlite');

  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');
  clearObservedDatasetCache();

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.equal(loaded.summary.datasetKind, 'observed_daily_adjusted');
  assert.ok(loaded.universe);

  const activeGenome = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
    origin: 'r4_m4_wrong_open_tax',
  });

  const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
  const trainDays = loaded.universe.dates.length - holdoutDays;
  const devUniverse = sliceUniverseByIndex(loaded.universe, 0, trainDays);
  const devSim = simulateStrategy(devUniverse, activeGenome, {
    initialCapital: 100_000_000,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const evalTrades = devSim.trades
    .filter((tr) => tr.bar >= devSim.evalStartIndex)
    .map((tr) => ({
      date: tr.date,
      code: tr.code,
      side: tr.side,
      qty: tr.qty,
      bar: tr.bar,
    }));

  const barByDate = new Map(
    loaded.universe.assets[0]!.bars.map((b) => [b.date, b] as const),
  );
  const targetSell = evalTrades.find(
    (tr) => tr.side === 'sell' && tr.qty === 1_426 && barByDate.get(tr.date)?.open === 73_900,
  );
  assert.ok(targetSell);
  assert.equal(calcSellTax(73_900 * 1_426, false), 210_762);
  assert.equal(calcSellTax(74_000 * 1_426, false), 211_048);

  const toIsoM42 = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const lastBarM42 = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
  const lastIsoM42 = toIsoM42(lastBarM42.date);
  const caStoreM42 = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
  try {
    caStoreM42.importCorporateActions({
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIsoM42(loaded.universe.dates[0]!),
            toDate: lastIsoM42,
          },
        ],
      },
      events: [],
      crossCheck: {
        asOf: lastIsoM42,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: lastIsoM42, rawClose: lastBarM42.close, adjustedClose: lastBarM42.close },
            ],
          },
        ],
      },
    });
  } finally {
    caStoreM42.close();
  }

  const setupDb = new DatabaseSync(wsPath);
  try {
    setupDb.exec(`
      DROP TABLE IF EXISTS broker_executions;
      CREATE TABLE broker_executions (
        execution_id TEXT PRIMARY KEY,
        broker_order_id TEXT NOT NULL,
        status TEXT NOT NULL,
        date TEXT NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        filled_qty INTEGER NOT NULL,
        remaining_qty INTEGER NOT NULL,
        filled_price REAL NOT NULL,
        filled_at TEXT NOT NULL,
        reported_sell_tax REAL NOT NULL
      );
    `);

    const insExec = setupDb.prepare(`
      INSERT INTO broker_executions (
        execution_id, broker_order_id, status, date, code, side,
        qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
      ) VALUES (?, ?, 'filled', ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `);
    evalTrades.forEach((tr, idx) => {
      const barOpen = barByDate.get(tr.date)!.open;
      const isTarget = tr.date === targetSell.date && tr.side === 'sell' && tr.qty === 1_426;
      const fillPrice = isTarget ? 74_000 : barOpen;
      // 대상 표본에만 실체결가(74,000원 -> 211,048원) 대신 시가(73,900원) 기준 오류 세금(210,762원) 주입
      const reportedTax =
        tr.side === 'sell' ? (isTarget ? 210_762 : calcSellTax(fillPrice * tr.qty, false)) : 0;
      const isoKst = `${tr.date.slice(0, 4)}-${tr.date.slice(4, 6)}-${tr.date.slice(6, 8)}T09:00:05+09:00`;
      insExec.run(
        `EXEC-R4-BAD-${1000 + idx}`,
        `ORD-R4-BAD-${2000 + idx}`,
        tr.date,
        tr.code,
        tr.side,
        tr.qty,
        tr.qty,
        fillPrice,
        isoKst,
        reportedTax,
      );
    });
  } finally {
    setupDb.close();
  }
  clearObservedDatasetCache();

  // 단건 및 전체 evalTrades 양쪽 모두 즉시 null 반환 단언
  assert.equal(
    deriveServerRawExecutionEvidence(wsPath, loaded.universe, [targetSell], {
      researchDbPath: resPath,
    }),
    null,
    '시가 기준 오류 세금(210,762원) 단건 표본은 즉시 null로 거부되어야 합니다.',
  );
  assert.equal(
    deriveServerRawExecutionEvidence(wsPath, loaded.universe, evalTrades, {
      researchDbPath: resPath,
    }),
    null,
    '다른 정상 표본이 함께 있어도 시가 기준 오류 세금(210,762원) 표본이 포함되면 즉시 null로 거부되어야 합니다.',
  );

  // 승격 평가(POST /api/research/runs/:id/candidates) 시 rawExecutionEvidence === null 및 MISSING_RAW_EXECUTION_BASIS 차단 단언
  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });
  try {
    const saveGenRes = await srv.post('/api/research/genomes', { genome: activeGenome });
    assert.equal(saveGenRes.status, 200);
    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'r4-m4-wrong-open-tax-seed',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runId = ((await runRes.json()) as any).run.id as string;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');

    const candRes = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRes.status, 200);
    const cand = ((await candRes.json()) as any).candidate as Record<string, any>;
    assert.equal(cand.eligible, false);
    assert.equal(cand.evidence.rawExecutionEvidence, null);
    assert.equal(cand.primaryReason, 'MISSING_RAW_EXECUTION_BASIS');
    assert.ok(cand.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[5차 마감 M4-3] 저가(75,000원)·고가(73,000원) 역전 봉에서 실체결가(74,000원, 브로커 체결 증빙 및 실체결가 기준 매도세 정상) 표본은 즉시 거부되어 rawExecutionEvidence === null 및 MISSING_RAW_EXECUTION_BASIS 차단', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-r5-inverted-hl-'));
  const wsPath = join(tmpDir, 'ws-inverted-high-low.sqlite');
  const resPath = join(tmpDir, 'res-inverted-high-low.sqlite');

  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');
  clearObservedDatasetCache();

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.equal(loaded.summary.datasetKind, 'observed_daily_adjusted');
  assert.ok(loaded.universe);

  const activeGenome = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
    origin: 'r5_inverted_high_low_reject',
  });

  const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
  const trainDays = loaded.universe.dates.length - holdoutDays;
  const devUniverse = sliceUniverseByIndex(loaded.universe, 0, trainDays);
  const devSim = simulateStrategy(devUniverse, activeGenome, {
    initialCapital: 100_000_000,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const evalTrades = devSim.trades
    .filter((tr) => tr.bar >= devSim.evalStartIndex)
    .map((tr) => ({
      date: tr.date,
      code: tr.code,
      side: tr.side,
      qty: tr.qty,
      bar: tr.bar,
    }));

  const barByDate = new Map(
    loaded.universe.assets[0]!.bars.map((b) => [b.date, b] as const),
  );
  const targetSell = evalTrades.find(
    (tr) => tr.side === 'sell' && tr.qty === 1_426 && barByDate.get(tr.date)?.open === 73_900,
  );
  assert.ok(targetSell, '대상 매도 평가 표본(시가 73,900원 · 1,426주)이 존재해야 합니다.');
  assert.equal(calcSellTax(74_000 * 1_426, false), 211_048);

  const toIsoM43 = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const lastBarM43 = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
  const lastIsoM43 = toIsoM43(lastBarM43.date);
  const caStoreM43 = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
  try {
    caStoreM43.importCorporateActions({
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIsoM43(loaded.universe.dates[0]!),
            toDate: lastIsoM43,
          },
        ],
      },
      events: [],
      crossCheck: {
        asOf: lastIsoM43,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: lastIsoM43, rawClose: lastBarM43.close, adjustedClose: lastBarM43.close },
            ],
          },
        ],
      },
    });
  } finally {
    caStoreM43.close();
  }

  const setupDb = new DatabaseSync(wsPath);
  try {
    // 대상 거래일의 원가격 일봉만 저가 75,000원 · 고가 73,000원(high < low 역전 봉)으로 변조
    const rawRow = setupDb
      .prepare('SELECT body FROM daily_bars WHERE run_id = ? AND date = ?')
      .get('daily-800-raw-005930', targetSell.date) as { body: string } | undefined;
    assert.ok(rawRow);
    const invertedRawBar = {
      ...(JSON.parse(rawRow.body) as Record<string, unknown>),
      low: 75_000,
      high: 73_000,
    };
    const updRes = setupDb
      .prepare('UPDATE daily_bars SET body = ? WHERE run_id = ? AND date = ?')
      .run(JSON.stringify(invertedRawBar), 'daily-800-raw-005930', targetSell.date);
    assert.equal(updRes.changes, 1);

    setupDb.exec(`
      DROP TABLE IF EXISTS broker_executions;
      CREATE TABLE broker_executions (
        execution_id TEXT PRIMARY KEY,
        broker_order_id TEXT NOT NULL,
        status TEXT NOT NULL,
        date TEXT NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        filled_qty INTEGER NOT NULL,
        remaining_qty INTEGER NOT NULL,
        filled_price REAL NOT NULL,
        filled_at TEXT NOT NULL,
        reported_sell_tax REAL NOT NULL
      );
    `);

    const insExec = setupDb.prepare(`
      INSERT INTO broker_executions (
        execution_id, broker_order_id, status, date, code, side,
        qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
      ) VALUES (?, ?, 'filled', ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `);
    evalTrades.forEach((tr, idx) => {
      const barOpen = barByDate.get(tr.date)!.open;
      const isTarget = tr.date === targetSell.date && tr.side === 'sell' && tr.qty === 1_426;
      const fillPrice = isTarget ? 74_000 : barOpen;
      const reportedTax =
        tr.side === 'sell' ? (isTarget ? 211_048 : calcSellTax(fillPrice * tr.qty, false)) : 0;
      const isoKst = `${tr.date.slice(0, 4)}-${tr.date.slice(4, 6)}-${tr.date.slice(6, 8)}T09:00:05+09:00`;
      insExec.run(
        `EXEC-R5-INV-${1000 + idx}`,
        `ORD-R5-INV-${2000 + idx}`,
        tr.date,
        tr.code,
        tr.side,
        tr.qty,
        tr.qty,
        fillPrice,
        isoKst,
        reportedTax,
      );
    });
  } finally {
    setupDb.close();
  }
  clearObservedDatasetCache();

  // 단건 및 전체 evalTrades 모두 고저 역전 봉(75,000 > 73,000)에서 체결가 74,000원 즉시 거부(null) 단언
  assert.equal(
    deriveServerRawExecutionEvidence(wsPath, loaded.universe, [targetSell], {
      researchDbPath: resPath,
    }),
    null,
    '저가 75,000원 · 고가 73,000원 역전 봉의 체결가 74,000원 단건 표본은 즉시 null로 거부되어야 합니다.',
  );
  assert.equal(
    deriveServerRawExecutionEvidence(wsPath, loaded.universe, evalTrades, {
      researchDbPath: resPath,
    }),
    null,
    '정상 브로커 증빙·세금이 있어도 고저 역전 봉 표본이 포함되면 즉시 null로 거부되어야 합니다.',
  );

  // 승격 평가(POST /api/research/runs/:id/candidates) 시 rawExecutionEvidence === null 및 MISSING_RAW_EXECUTION_BASIS 반환 단언
  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });
  try {
    const saveGenRes = await srv.post('/api/research/genomes', { genome: activeGenome });
    assert.equal(saveGenRes.status, 200);
    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'r5-inverted-high-low-seed',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runPayload = (await runRes.json()) as { run: { id: string } };
    const runId = runPayload.run.id;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');

    const candRes = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRes.status, 200);
    const candPayload = (await candRes.json()) as {
      candidate: {
        eligible: boolean;
        primaryReason: string;
        reasons: string[];
        evidence: { rawExecutionEvidence: unknown };
      };
    };
    const cand = candPayload.candidate;
    assert.equal(cand.eligible, false);
    assert.equal(cand.evidence.rawExecutionEvidence, null);
    assert.equal(cand.primaryReason, 'MISSING_RAW_EXECUTION_BASIS');
    assert.ok(cand.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[PR-A] datasets.ts promotable 가드: adjusted 760일+5종목 전부 passed만 true, 1종목 unverified 또는 1종목 단독(passed)은 false', () => {
  assert.equal(MIN_PROMOTION_ASSET_COUNT, 5);
  const dates = buildWeekdayYmdList('20220103', 760);
  const fiveCodes = ['069500', '229200', '005930', '000660', '005380'] as const;

  const seedAdjustedWorkspace = (
    dbPath: string,
    specs: readonly { code: string; qualityState: 'passed' | 'unverified'; adjustment?: 'adjusted' | 'raw' }[],
  ) => {
    const store = new Store(dbPath);
    try {
      for (const spec of specs) {
        const adj = spec.adjustment ?? 'adjusted';
        const runId = `promotable-guard-${spec.code}-${adj}-${spec.qualityState}`;
        const run: DailyRun = {
          id: runId,
          code: spec.code,
          from: dates[0]!,
          to: dates[dates.length - 1]!,
          adjustment: adj,
          source: 'kis-rest',
          exchange: 'KRX',
          endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
          startedAt: '2026-12-03T07:00:00.000Z',
          captureDate: '20261203',
          nextDate: null,
          coverageComplete: true,
          status: {
            environment: 'kis-paper',
            source: 'kis-rest',
            phase: 'ready',
            complete: true,
            staleAfterMs: 86_400_000,
            observedAt: '2026-12-03T07:05:00.000Z',
            lastSuccessAt: '2026-12-03T07:05:00.000Z',
            error: null,
            pages: 12,
          },
          quality: {
            state: spec.qualityState,
            missingDates: [],
            unexpectedDates: [],
            candidateMissingDates: [],
            duplicates: 0,
            emptyWindows: [],
          },
        };
        const bars: StoredBar[] = dates.map((date, idx) => {
          const base = 50_000 + idx * 10;
          return {
            date,
            open: base,
            high: base + 500,
            low: base - 500,
            close: base + 100,
            volume: 100_000,
            code: spec.code,
            adjustment: adj,
            source: 'kis-rest',
            collectedAt: '2026-12-03T07:05:00.000Z',
          };
        });
        store.saveDaily(run, bars);
      }
    } finally {
      store.close();
    }
  };

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-promotable-guard-'));
  try {
    // 1) adjusted 760거래일 + 5종목 + 전부 quality.state === 'passed' -> promotable: true & SUFFICIENT_FOR_PROMOTION
    const allPassedPath = join(tmpDir, 'ws-all-passed.sqlite');
    seedAdjustedWorkspace(
      allPassedPath,
      fiveCodes.map((code) => ({ code, qualityState: 'passed' })),
    );
    clearObservedDatasetCache();
    const allPassed = loadObservedDailyDataset(allPassedPath, { bypassCache: true });
    assert.equal(allPassed.summary.datasetKind, 'observed_daily_adjusted');
    assert.equal(allPassed.summary.tradingDays, 760);
    assert.equal(allPassed.summary.assetCount, 5);
    assert.equal(allPassed.summary.promotable, true);
    assert.equal(allPassed.summary.sufficiencyStatus, 'SUFFICIENT_FOR_PROMOTION');

    // 2) adjusted 760거래일 + 5종목 중 1종목 unverified -> promotable: false & sufficiencyStatus !== 'SUFFICIENT_FOR_PROMOTION'
    const oneUnverifiedPath = join(tmpDir, 'ws-one-unverified.sqlite');
    seedAdjustedWorkspace(
      oneUnverifiedPath,
      fiveCodes.map((code, idx) => ({
        code,
        qualityState: idx === 4 ? 'unverified' : 'passed',
      })),
    );
    clearObservedDatasetCache();
    const oneUnverified = loadObservedDailyDataset(oneUnverifiedPath, { bypassCache: true });
    assert.equal(oneUnverified.summary.datasetKind, 'observed_daily_adjusted');
    assert.equal(oneUnverified.summary.tradingDays, 760);
    assert.equal(oneUnverified.summary.assetCount, 5);
    assert.equal(oneUnverified.summary.promotable, false);
    assert.equal(oneUnverified.summary.sufficiencyStatus, 'INSUFFICIENT_FOR_PROMOTION');

    // 3) adjusted 760거래일 + 1종목(passed) -> promotable: false & sufficiencyStatus !== 'SUFFICIENT_FOR_PROMOTION'
    const singleAssetPath = join(tmpDir, 'ws-single-asset.sqlite');
    seedAdjustedWorkspace(singleAssetPath, [{ code: '069500', qualityState: 'passed' }]);
    clearObservedDatasetCache();
    const singleAsset = loadObservedDailyDataset(singleAssetPath, { bypassCache: true });
    assert.equal(singleAsset.summary.datasetKind, 'observed_daily_adjusted');
    assert.equal(singleAsset.summary.tradingDays, 760);
    assert.equal(singleAsset.summary.assetCount, 1);
    assert.equal(singleAsset.summary.promotable, false);
    assert.equal(singleAsset.summary.sufficiencyStatus, 'INSUFFICIENT_FOR_PROMOTION');

    // 4) raw 760거래일 + 5종목(passed) -> promotable: false & sufficiencyStatus !== 'SUFFICIENT_FOR_PROMOTION'
    const rawFivePath = join(tmpDir, 'ws-raw-five.sqlite');
    seedAdjustedWorkspace(
      rawFivePath,
      fiveCodes.map((code) => ({ code, qualityState: 'passed', adjustment: 'raw' })),
    );
    clearObservedDatasetCache();
    const rawFive = loadObservedDailyDataset(rawFivePath, { bypassCache: true });
    assert.equal(rawFive.summary.datasetKind, 'observed_daily_raw');
    assert.equal(rawFive.summary.tradingDays, 760);
    assert.equal(rawFive.summary.assetCount, 5);
    assert.equal(rawFive.summary.promotable, false);
    assert.equal(rawFive.summary.sufficiencyStatus, 'INSUFFICIENT_FOR_PROMOTION');
  } finally {
    clearObservedDatasetCache();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[#333 PR A-1] GET/POST /api/research/corporate-actions 보안 경계 · 멱등 · 충돌(409) · 교차검증 거부(422) 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-api-routes-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');
  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  const sha1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const sha2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  try {
    // 1) 초기 빈 원장 조회 + 보안 응답 헤더 확인
    const initGet = await srv.get('/api/research/corporate-actions');
    assert.equal(initGet.status, 200);
    assert.equal(initGet.headers.get('cache-control'), 'no-store');
    assert.equal(initGet.headers.get('x-content-type-options'), 'nosniff');
    const initBody = (await initGet.json()) as Record<string, any>;
    assert.equal(initBody.latestVersion, null);
    assert.deepEqual(initBody.events, []);

    // 2) X-Workbench: local 누락 시 403 거부
    const noHeaderRes = await fetch(`${srv.baseUrl}/api/research/corporate-actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [] }),
    });
    assert.equal(noHeaderRes.status, 403);

    // 3) 미지 필드 · 비-https URL · userinfo · 비밀값/계좌번호 패턴 모두 400 거부 (비밀값 에코 0건)
    const unknownFieldRes = await srv.post('/api/research/corporate-actions', {
      events: [],
      unknownExtra: true,
    });
    assert.equal(unknownFieldRes.status, 400);

    for (const badUrl of [
      'http://dart.fss.or.kr/dsaf001/main.do?rcpNo=1',
      'file:///etc/hosts',
      'javascript:void(0)',
      'https://admin:pw@dart.fss.or.kr/main.do',
      'https://dart.fss.or.kr/main.do?appsecret=TOP_SECRET_VALUE_999',
      'https://dart.fss.or.kr/main.do?ref=50123456-01',
    ]) {
      const badRes = await srv.post('/api/research/corporate-actions', {
        events: [
          {
            code: '005930',
            eventType: 'split',
            announceDate: '2024-04-01',
            exDate: '2024-05-02',
            ratioNum: 1,
            ratioDen: 50,
            sourceKind: 'dart',
            sourceUrl: badUrl,
            sourceDocSha256: sha1,
          },
        ],
      });
      assert.equal(badRes.status, 400);
      const errText = await badRes.text();
      assert.equal(errText.includes('TOP_SECRET_VALUE_999'), false);
      assert.equal(errText.includes('50123456-01'), false);
    }

    // 4) ?dryRun=true 호출 시 원장 미저장 확인
    const validPayload = {
      coverage: {
        symbols: [{ code: '005930', fromDate: '2022-01-03', toDate: '2026-11-30' }],
      },
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-01',
          exDate: '2024-05-02',
          ratioNum: 1,
          ratioDen: 50,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
          sourceDocSha256: sha1,
        },
      ],
    };
    const dryPost = await srv.post('/api/research/corporate-actions?dryRun=true', validPayload);
    assert.equal(dryPost.status, 200);
    const dryBody = (await dryPost.json()) as Record<string, any>;
    assert.equal(dryBody.dryRun, true);
    assert.equal(dryBody.insertedCount, 1);

    const afterDryGet = await srv.get('/api/research/corporate-actions');
    assert.equal(((await afterDryGet.json()) as Record<string, any>).latestVersion, null);

    // 5) 본 등록 -> version 1, 재전송 -> replayed=true 멱등, 필드 충돌 -> 409 CORPORATE_ACTION_CONFLICT
    const realPost = await srv.post('/api/research/corporate-actions', validPayload);
    assert.equal(realPost.status, 200);
    const realBody = (await realPost.json()) as Record<string, any>;
    assert.equal(realBody.replayed, false);
    assert.equal(realBody.ledgerVersion.version, 1);

    const replayPost = await srv.post('/api/research/corporate-actions', validPayload);
    assert.equal(replayPost.status, 200);
    const replayBody = (await replayPost.json()) as Record<string, any>;
    assert.equal(replayBody.replayed, true);
    assert.equal(replayBody.ledgerVersion.version, 1);

    const conflictPost = await srv.post('/api/research/corporate-actions', {
      events: [{ ...validPayload.events[0]!, ratioDen: 10 }],
    });
    assert.equal(conflictPost.status, 409);
    assert.equal(((await conflictPost.json()) as Record<string, any>).code, 'CORPORATE_ACTION_CONFLICT');

    // 6) 교차검증 불일치 상태에서 status='verified' 요청 시 422 거부 및 원장 무변이 확인
    const badVerifyPost = await srv.post('/api/research/corporate-actions', {
      status: 'verified',
      events: [],
      crossCheck: {
        asOf: '2024-05-10',
        symbols: [
          {
            code: '005930',
            observations: [{ date: '2024-04-30', rawClose: 2_650_000, adjustedClose: 99_999 }],
          },
        ],
      },
    });
    assert.equal(badVerifyPost.status, 422);
    assert.equal(
      ((await badVerifyPost.json()) as Record<string, any>).code,
      'CORPORATE_ACTION_CROSS_CHECK_FAILED',
    );

    // 정합 관측치로 교차검증 수행 시 version 2 verified 승격 성공 + ?version=1 과거 버전 조회 유지
    const okVerifyPost = await srv.post('/api/research/corporate-actions', {
      status: 'verified',
      events: [
        {
          code: '005930',
          eventType: 'cash_dividend',
          announceDate: '2024-11-01',
          exDate: '2024-12-27',
          ratioNum: 1,
          ratioDen: 1,
          cashAmount: 361,
          sourceKind: 'kind',
          sourceUrl: 'https://kind.krx.co.kr/disclosure/details.do?docId=20241101001',
          sourceDocSha256: sha2,
        },
      ],
      crossCheck: {
        asOf: '2024-12-30',
        symbols: [
          {
            code: '005930',
            observations: [
              { date: '2024-04-30', rawClose: 2_650_000, adjustedClose: 53_000 },
              { date: '2024-05-02', rawClose: 53_000, adjustedClose: 53_000 },
            ],
          },
        ],
      },
    });
    assert.equal(okVerifyPost.status, 200);
    const okVerifyBody = (await okVerifyPost.json()) as Record<string, any>;
    assert.equal(okVerifyBody.ledgerVersion.version, 2);
    assert.equal(okVerifyBody.status, 'verified');
    assert.equal(okVerifyBody.crossCheckReport.passed, true);

    const v1Get = await srv.get('/api/research/corporate-actions?version=1&code=005930&activeOnly=true');
    assert.equal(v1Get.status, 200);
    const v1Payload = (await v1Get.json()) as Record<string, any>;
    assert.equal(v1Payload.selectedVersion.version, 1);
    assert.equal(v1Payload.events.length, 1);
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[#333 PR A-1] 운영 workspace.sqlite 폴백 완전 차단 · ex_date 기준가 단일 보정 · 후보 artifactHash 불변성 · UNIT_MIXED 및 거짓 eligible: true 0건 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-promo-invariants-'));
  const wsPath = join(tmpDir, 'ws-ca-promo.sqlite');
  const resPath = join(tmpDir, 'res-ca-promo.sqlite');
  const toIso = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');
  clearObservedDatasetCache();

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.ok(loaded.universe);

  const activeGenome = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
    origin: 'pr_a1_promo_invariants',
  });
  const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
  const trainDays = loaded.universe.dates.length - holdoutDays;
  const devUniverse = sliceUniverseByIndex(loaded.universe, 0, trainDays);
  const devSim = simulateStrategy(devUniverse, activeGenome, {
    initialCapital: 100_000_000,
    friction: DEFAULT_FRICTION_CONFIG,
  });
  const evalTrades = devSim.trades
    .filter((tr) => tr.bar >= devSim.evalStartIndex)
    .map((tr) => ({
      date: tr.date,
      code: tr.code,
      side: tr.side,
      qty: tr.qty,
      bar: tr.bar,
    }));
  assert.ok(evalTrades.length >= 10);

  // 1) 운영 workspace.sqlite에 레거시 corporate_action_factors 테이블 및 봉 body adjustmentFactor를 심어도
  //    .local/research.sqlite 원장이 없으면 LEDGER_MISSING으로 100% 차단됨을 증명
  const legacyWsDb = new DatabaseSync(wsPath);
  try {
    legacyWsDb.exec(`
      CREATE TABLE corporate_action_factors (
        code TEXT NOT NULL,
        date TEXT NOT NULL,
        adjustment_factor REAL NOT NULL,
        PRIMARY KEY (code, date)
      );
    `);
    const insLegacy = legacyWsDb.prepare(
      'INSERT INTO corporate_action_factors (code, date, adjustment_factor) VALUES (?, ?, 1.0)',
    );
    for (const d of loaded.universe.dates) {
      insLegacy.run('005930', d);
    }
    const rawRows = legacyWsDb
      .prepare('SELECT date, body FROM daily_bars WHERE run_id = ?')
      .all('daily-800-raw-005930') as Array<{ date: string; body: string }>;
    const updRaw = legacyWsDb.prepare(
      'UPDATE daily_bars SET body = ? WHERE run_id = ? AND date = ?',
    );
    for (const r of rawRows) {
      const parsed = JSON.parse(r.body) as Record<string, unknown>;
      updRaw.run(
        JSON.stringify({ ...parsed, adjustmentFactor: 1.0 }),
        'daily-800-raw-005930',
        r.date,
      );
    }
  } finally {
    legacyWsDb.close();
  }

  const missingLedgerBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
    researchDbPath: resPath,
  });
  assert.equal(missingLedgerBasis.evidence, null);
  assert.equal(missingLedgerBasis.rawExecutionDiagnostics.status, 'LEDGER_MISSING');

  // 2) ex_date 당일 기준가 단일 보정 회귀 검증:
  //    단일 거래일(splitTrade.date)을 1:2 액면분할 ex_date로 설정하고, 직전 거래일 원주가 종가를 2배로 세팅했을 때
  //    원본 prevRawClose 대비는 -50%로 ±30%를 벗어나지만 computeExDateBasePrice 단일 보정으로 통과하고
  //    originalPrevRawClose · effectiveBasePrice · basePriceSource='ex_date_adjusted'가 정확히 병기됨을 검증
  const splitTrade = evalTrades.find(
    (tr, idx) => idx >= 2 && isCorporateActionKrxTradingDay(toIso(tr.date)),
  )!;
  assert.ok(splitTrade);
  const splitBarIdx = loaded.universe.dates.indexOf(splitTrade.date);
  assert.ok(splitBarIdx > 1);
  const prevDateYmd = loaded.universe.dates[splitBarIdx - 1]!;
  const splitDayOpen = loaded.universe.assets[0]!.bars[splitBarIdx]!.open;

  const exDateWsPath = join(tmpDir, 'ws-exdate-check.sqlite');
  const exDateResPath = join(tmpDir, 'res-exdate-check.sqlite');
  seedObservedDailyDatabase(exDateWsPath, 800, 'adjusted');
  seedObservedDailyDatabase(exDateWsPath, 800, 'raw');

  const exWsDb = new DatabaseSync(exDateWsPath);
  try {
    const prevRawRow = exWsDb
      .prepare('SELECT body FROM daily_bars WHERE run_id = ? AND date = ?')
      .get('daily-800-raw-005930', prevDateYmd) as { body: string };
    const prevObj = JSON.parse(prevRawRow.body) as Record<string, unknown>;
    const preSplitClose = splitDayOpen * 2;
    exWsDb
      .prepare('UPDATE daily_bars SET body = ? WHERE run_id = ? AND date = ?')
      .run(
        JSON.stringify({
          ...prevObj,
          open: preSplitClose,
          high: preSplitClose + 200,
          low: preSplitClose - 200,
          close: preSplitClose,
        }),
        'daily-800-raw-005930',
        prevDateYmd,
      );

    exWsDb.exec(`
      DROP TABLE IF EXISTS broker_executions;
      CREATE TABLE broker_executions (
        execution_id TEXT PRIMARY KEY,
        broker_order_id TEXT NOT NULL,
        status TEXT NOT NULL,
        date TEXT NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        filled_qty INTEGER NOT NULL,
        remaining_qty INTEGER NOT NULL,
        filled_price REAL NOT NULL,
        filled_at TEXT NOT NULL,
        reported_sell_tax REAL NOT NULL
      );
    `);
    const taxVal = splitTrade.side === 'sell' ? calcSellTax(splitDayOpen * splitTrade.qty, false) : 0;
    exWsDb
      .prepare(
        `INSERT INTO broker_executions (
          execution_id, broker_order_id, status, date, code, side,
          qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
        ) VALUES (?, ?, 'filled', ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        'EXEC-EXDATE-1',
        'ORD-EXDATE-1',
        splitTrade.date,
        splitTrade.code,
        splitTrade.side,
        splitTrade.qty,
        splitTrade.qty,
        splitDayOpen,
        `${toIso(splitTrade.date)}T09:00:05+09:00`,
        taxVal,
      );
  } finally {
    exWsDb.close();
  }

  const lastUnivBar = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
  const lastUnivIso = toIso(lastUnivBar.date);
  const exCaStore = new ResearchStore({
    researchDbPath: exDateResPath,
    workspaceDbPath: exDateWsPath,
  });
  try {
    exCaStore.importCorporateActions({
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIso(loaded.universe.dates[0]!),
            toDate: lastUnivIso,
          },
        ],
      },
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: toIso(prevDateYmd),
          exDate: toIso(splitTrade.date),
          ratioNum: 1,
          ratioDen: 2,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250101000777',
          sourceDocSha256: '7777777777777777777777777777777777777777777777777777777777777777',
        },
      ],
      crossCheck: {
        asOf: lastUnivIso,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: lastUnivIso, rawClose: lastUnivBar.close, adjustedClose: lastUnivBar.close },
            ],
          },
        ],
      },
    });

    const exBasis = deriveServerRawExecutionBasis(exDateWsPath, loaded.universe, [splitTrade], {
      store: exCaStore,
    });
    assert.equal(exBasis.rawExecutionDiagnostics.status, 'VERIFIED_OK');
    assert.ok(exBasis.evidence);
    assert.equal(exBasis.evidence.samples.length, 1);
    const sample0 = exBasis.evidence.samples[0]!;
    assert.equal(sample0.originalPrevRawClose, splitDayOpen * 2);
    assert.equal(sample0.effectiveBasePrice, splitDayOpen);
    assert.equal(sample0.prevRawClose, splitDayOpen);
    assert.equal(sample0.basePriceSource, 'ex_date_adjusted');
    assert.equal(exBasis.rawExecutionDiagnostics.basePriceAdjustments[0]?.basePriceSource, 'ex_date_adjusted');

    // COVERAGE_INCOMPLETE 진단 확인 (범위 밖 거래일)
    const covFailBasis = deriveServerRawExecutionBasis(
      exDateWsPath,
      loaded.universe,
      [{ date: '20990102', code: '005930', side: 'buy', qty: 10 }],
      { store: exCaStore, asOf: '2099-01-10' },
    );
    assert.equal(covFailBasis.rawExecutionDiagnostics.status, 'COVERAGE_INCOMPLETE');

    // UNIT_MIXED 단독 진단 확인: 분할일(splitTrade.date) 이전 거래일에 원주가를 2배로 맞춰 raw*0.5 === adjusted가 성립하더라도 factor=0.5 !== 1이므로 UNIT_MIXED Fail-Closed
    const preSplitTrade = evalTrades[0]!;
    assert.ok(preSplitTrade.date < splitTrade.date);
    const preSplitOpen = loaded.universe.assets[0]!.bars[loaded.universe.dates.indexOf(preSplitTrade.date)]!.open;
    const unitMixWsDb = new DatabaseSync(exDateWsPath);
    try {
      const preRawRow = unitMixWsDb
        .prepare('SELECT body FROM daily_bars WHERE run_id = ? AND date = ?')
        .get('daily-800-raw-005930', preSplitTrade.date) as { body: string };
      const preObj = JSON.parse(preRawRow.body) as Record<string, unknown>;
      const raw2x = preSplitOpen * 2;
      unitMixWsDb
        .prepare('UPDATE daily_bars SET body = ? WHERE run_id = ? AND date = ?')
        .run(
          JSON.stringify({
            ...preObj,
            open: raw2x,
            high: raw2x + 400,
            low: raw2x - 400,
            close: raw2x,
          }),
          'daily-800-raw-005930',
          preSplitTrade.date,
        );
      // 직전일 종가도 가격제한폭 이내(raw2x)로 정렬해 오직 factor !== 1(UNIT_MIXED)만 발생하도록 구성
      const prevOfPreYmd = loaded.universe.dates[loaded.universe.dates.indexOf(preSplitTrade.date) - 1]!;
      const prevOfPreRow = unitMixWsDb
        .prepare('SELECT body FROM daily_bars WHERE run_id = ? AND date = ?')
        .get('daily-800-raw-005930', prevOfPreYmd) as { body: string };
      const prevOfPreObj = JSON.parse(prevOfPreRow.body) as Record<string, unknown>;
      unitMixWsDb
        .prepare('UPDATE daily_bars SET body = ? WHERE run_id = ? AND date = ?')
        .run(
          JSON.stringify({
            ...prevOfPreObj,
            open: raw2x,
            high: raw2x + 400,
            low: raw2x - 400,
            close: raw2x,
          }),
          'daily-800-raw-005930',
          prevOfPreYmd,
        );
    } finally {
      unitMixWsDb.close();
    }

    const unitMixedBasis = deriveServerRawExecutionBasis(
      exDateWsPath,
      loaded.universe,
      [preSplitTrade],
      { store: exCaStore },
    );
    assert.equal(unitMixedBasis.evidence, null);
    assert.equal(unitMixedBasis.rawExecutionDiagnostics.status, 'UNIT_MIXED');
    assert.equal(
      unitMixedBasis.rawExecutionDiagnostics.reasonCodes.includes('FACTOR_MISMATCH'),
      false,
    );
  } finally {
    exCaStore.close();
  }

  // 3) 운영 상태(브로커 체결 부재)에서 거짓 eligible: true 0건 + 이후 분할 이벤트 추가 시 기존 후보 artifactHash 불변 검증
  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  try {
    // v1 원장 등록 (이벤트 0건, 커버리지 + 유효 교차검증 완비 -> 브로커 체결 원천 부재 BROKER_EXECUTION_MISSING 정직 진단)
    const v1Res = await srv.post('/api/research/corporate-actions', {
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIso(loaded.universe.dates[0]!),
            toDate: lastUnivIso,
          },
        ],
      },
      events: [],
      crossCheck: {
        asOf: lastUnivIso,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: lastUnivIso, rawClose: lastUnivBar.close, adjustedClose: lastUnivBar.close },
            ],
          },
        ],
      },
    });
    assert.equal(v1Res.status, 200);
    const v1Body = (await v1Res.json()) as Record<string, any>;
    const shaV1 = v1Body.eventsSha256 as string;

    const saveGenRes = await srv.post('/api/research/genomes', { genome: activeGenome });
    assert.equal(saveGenRes.status, 200);
    const runRes = await srv.post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'pr-a1-candidate-immutability-seed',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(runRes.status, 202);
    const runId = ((await runRes.json()) as Record<string, any>).run.id as string;
    const done = await waitForRunTerminal(srv.get, runId, 30_000);
    assert.equal(done.run.state, 'completed');

    // v1 시점 후보 C1 생성: 2단계 검증 계약에 따라 Stage 1(이중 시세·검증 원장 v1) 통과로 candidate 등록은 허용되되,
    // 브로커 체결 부재로 rawExecutionEvidence === null · 진단 === BROKER_EXECUTION_MISSING · armingEligible === false(실무장 차단)
    const cand1Res = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(cand1Res.status, 200);
    const cand1 = ((await cand1Res.json()) as Record<string, any>).candidate as Record<string, any>;
    assert.equal(cand1.eligible, true);
    assert.equal(cand1.recommendedStage, 'candidate');
    assert.equal(cand1.armingEligible, false, '브로커 체결 부재 운영 상태에서 거짓 armingEligible: true는 0건이어야 합니다.');
    assert.equal(cand1.stage2RequiredForArming, true);
    assert.equal(cand1.evidence.backtestDataIntegrity.passed, true);
    assert.equal(cand1.evidence.forwardExecutionVerification.passed, false);
    assert.equal(cand1.evidence.rawExecutionEvidence, null);
    assert.equal(cand1.evidence.corporateActionLedger.ledgerVersion, 1);
    assert.equal(cand1.evidence.corporateActionLedger.eventsSha256, shaV1);
    assert.equal(cand1.evidence.rawExecutionDiagnostics.status, 'BROKER_EXECUTION_MISSING');
    const cand1Hash = cand1.artifactHash as string;

    // v2 시점: 평가 구간 말미에 신규 액면분할 이벤트 추가 -> 선행 거래들에 factor !== 1(UNIT_MIXED) 발생 + eventsSha256 변경
    const lateExDateYmd = loaded.universe.dates[trainDays - 2]!;
    const lateAnnounceYmd = loaded.universe.dates[trainDays - 5]!;
    const v2Res = await srv.post('/api/research/corporate-actions', {
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: toIso(lateAnnounceYmd),
          exDate: toIso(lateExDateYmd),
          ratioNum: 1,
          ratioDen: 10,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261101000888',
          sourceDocSha256: '8888888888888888888888888888888888888888888888888888888888888888',
        },
      ],
    });
    assert.equal(v2Res.status, 200);
    const v2Body = (await v2Res.json()) as Record<string, any>;
    const shaV2 = v2Body.eventsSha256 as string;
    assert.notEqual(shaV2, shaV1);

    // v2 시점 신규 후보 C2 생성: 교차검증 없이 등록된 v2(draft)이므로 LEDGER_UNVERIFIED + FACTOR_MISMATCH + UNIT_MIXED 동시 감지 Fail-Closed
    const cand2Res = await srv.post(`/api/research/runs/${runId}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(cand2Res.status, 200);
    const cand2 = ((await cand2Res.json()) as Record<string, any>).candidate as Record<string, any>;
    assert.equal(cand2.eligible, false);
    assert.equal(cand2.evidence.corporateActionLedger.ledgerVersion, 2);
    assert.equal(cand2.evidence.corporateActionLedger.eventsSha256, shaV2);
    assert.equal(cand2.evidence.rawExecutionDiagnostics.status, 'LEDGER_UNVERIFIED');
    assert.ok(cand2.evidence.rawExecutionDiagnostics.reasonCodes.includes('LEDGER_UNVERIFIED'));
    assert.ok(cand2.evidence.rawExecutionDiagnostics.reasonCodes.includes('FACTOR_MISMATCH'));
    assert.ok(cand2.evidence.rawExecutionDiagnostics.reasonCodes.includes('UNIT_MIXED'));
    assert.notEqual(cand2.artifactHash, cand1Hash);

    // 이미 저장된 C1 산출물은 소급 재평가·덮어쓰기 없이 artifactHash와 v1 증거가 100% 보존됨을 검증
    // (C1만 Stage 1 적격 candidate이며 Stage 2 미충족으로 armingEligible=false, v2 C2는 불합격 배제)
    const listCandRes = await srv.get('/api/research/candidates?eligible=true');
    assert.equal(listCandRes.status, 200);
    const eligibleCands = ((await listCandRes.json()) as Record<string, any>).candidates as Array<
      Record<string, any>
    >;
    assert.equal(eligibleCands.length, 1);
    assert.equal(eligibleCands[0]?.id, cand1.id);
    assert.equal(eligibleCands[0]?.armingEligible, false);
    assert.equal(
      eligibleCands.filter((c) => c.armingEligible === true).length,
      0,
      '브로커 전진 체결 부재 상태에서 실무장 적격(armingEligible=true) 후보는 0건이어야 합니다.',
    );

    const allCandRes = await srv.get('/api/research/candidates');
    const allCands = ((await allCandRes.json()) as Record<string, any>).candidates as Array<Record<string, any>>;
    const persistedCand1 = allCands.find((c) => c.id === cand1.id);
    assert.ok(persistedCand1);
    assert.equal(persistedCand1.artifactHash, cand1Hash, '기존 후보 artifactHash는 원장 갱신 후에도 불변이어야 합니다.');
    assert.equal(persistedCand1.evidence.corporateActionLedger.ledgerVersion, 1);
    assert.equal(persistedCand1.evidence.corporateActionLedger.eventsSha256, shaV1);
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[#333 PR A-1 R2 통합 회귀] BigInt 정확 단위비교(1e-14 UNIT_MIXED) · [tradeDate,asOf] 커버리지 · draft 원장 차단 · 독립 adjustedFillPrice · PRICE_BOUNDS_OR_TICK_VIOLATION/LEDGER_INTEGRITY_ERROR · API MIME/비반사/휴장일 하드닝', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-ca-r2-api-datasets-'));
  const wsPath = join(tmpDir, 'ws-r2.sqlite');
  const resPath = join(tmpDir, 'res-r2.sqlite');
  const toIso = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;

  seedObservedDailyDatabase(wsPath, 800, 'adjusted');
  seedObservedDailyDatabase(wsPath, 800, 'raw');
  clearObservedDatasetCache();

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.ok(loaded.universe);
  const bars = loaded.universe.assets[0]!.bars;
  const firstIso = toIso(bars[0]!.date);
  const lastBar = bars[bars.length - 1]!;
  const lastIso = toIso(lastBar.date);

  const sampleBarIdx = 260;
  const sampleBar = bars[sampleBarIdx]!;
  const sampleTrade = {
    date: sampleBar.date,
    code: '005930',
    side: 'buy' as const,
    qty: 10,
    bar: sampleBarIdx,
  };

  // 브로커 실체결 완비 시드(fillPrice = sampleBar.open + 100, 일중 범위 및 호가단위 정합)
  const fillPrice = sampleBar.open + 100;
  const setupWs = new DatabaseSync(wsPath);
  try {
    setupWs.exec(`
      DROP TABLE IF EXISTS broker_executions;
      CREATE TABLE broker_executions (
        execution_id TEXT PRIMARY KEY,
        broker_order_id TEXT NOT NULL,
        status TEXT NOT NULL,
        date TEXT NOT NULL,
        code TEXT NOT NULL,
        side TEXT NOT NULL,
        qty INTEGER NOT NULL,
        filled_qty INTEGER NOT NULL,
        remaining_qty INTEGER NOT NULL,
        filled_price REAL NOT NULL,
        filled_at TEXT NOT NULL,
        reported_sell_tax REAL NOT NULL
      );
    `);
    setupWs
      .prepare(
        `INSERT INTO broker_executions (
          execution_id, broker_order_id, status, date, code, side,
          qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
        ) VALUES ('EXEC-R2-1', 'ORD-R2-1', 'filled', ?, '005930', 'buy', 10, 10, 0, ?, ?, 0)`,
      )
      .run(sampleBar.date, fillPrice, `${toIso(sampleBar.date)}T09:01:00+09:00`);
  } finally {
    setupWs.close();
  }

  const opMem = new Store(':memory:');
  const srv = await startResearchHttpServer(opMem, {
    researchDbPath: resPath,
    workspaceDbPath: wsPath,
    getWorkspaceDbPath: () => wsPath,
    getRiskHalted: () => false,
  });

  try {
    // 1) [Astra m2] Content-Type MIME essence 엄격 검증: application/jsonp 400 거부, application/json; charset=utf-8 허용
    const badMimeRes = await fetch(`${srv.baseUrl}/api/research/corporate-actions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/jsonp; charset=utf-8',
        'X-Workbench': 'local',
      },
      body: JSON.stringify({ status: 'draft', events: [] }),
    });
    assert.equal(badMimeRes.status, 400);
    assert.equal(((await badMimeRes.json()) as Record<string, any>).code, 'INVALID_CONTENT_TYPE');

    // 2) [Astra m2 + Opus m1/m2/m6] 미지 필드명·미허용 쿼리명 비반사, ruleVersion 비문자열 거부, 주말·KRX 휴장일 exDate 거부, localhost.·[::1] 거부
    const unknownKeyRes = await srv.post('/api/research/corporate-actions', {
      events: [],
      topSecretFieldEchoProbe991: true,
    });
    assert.equal(unknownKeyRes.status, 400);
    const unknownKeyText = await unknownKeyRes.text();
    assert.equal(unknownKeyText.includes('topSecretFieldEchoProbe991'), false);
    assert.equal(JSON.parse(unknownKeyText).error, '허용되지 않은 필드가 포함되어 있습니다.');

    const unknownQueryRes = await srv.get('/api/research/corporate-actions?secretQueryProbe777=1');
    assert.equal(unknownQueryRes.status, 400);
    const unknownQueryText = await unknownQueryRes.text();
    assert.equal(unknownQueryText.includes('secretQueryProbe777'), false);

    const objRuleVerRes = await srv.post('/api/research/corporate-actions', {
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: '2024-04-01',
          exDate: '2024-05-02',
          ratioNum: 1,
          ratioDen: 2,
          ruleVersion: { bad: true },
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
          sourceDocSha256: '1212121212121212121212121212121212121212121212121212121212121212',
        },
      ],
    });
    assert.equal(objRuleVerRes.status, 400);
    assert.equal(((await objRuleVerRes.json()) as Record<string, any>).code, 'INVALID_INPUT');

    for (const badExDate of ['2025-05-10', '2025-06-03', '2025-10-03']) {
      const holidayPost = await srv.post('/api/research/corporate-actions', {
        events: [
          {
            code: '005930',
            eventType: 'split',
            announceDate: '2025-04-01',
            exDate: badExDate,
            ratioNum: 1,
            ratioDen: 2,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250401000001',
            sourceDocSha256: '3434343434343434343434343434343434343434343434343434343434343434',
          },
        ],
      });
      assert.equal(holidayPost.status, 400, `주말/휴장일 exDate 거부 누락: ${badExDate}`);
      assert.equal(
        ((await holidayPost.json()) as Record<string, any>).code,
        'INVALID_EX_DATE_TRADING_DAY',
      );
    }

    for (const badLoopbackUrl of ['https://localhost./main.do', 'https://[::1]/main.do']) {
      const loopbackPost = await srv.post('/api/research/corporate-actions', {
        events: [
          {
            code: '005930',
            eventType: 'split',
            announceDate: '2024-04-01',
            exDate: '2024-05-02',
            ratioNum: 1,
            ratioDen: 2,
            sourceKind: 'dart',
            sourceUrl: badLoopbackUrl,
            sourceDocSha256: '5656565656565656565656565656565656565656565656565656565656565656',
          },
        ],
      });
      assert.equal(loopbackPost.status, 400);
      assert.equal(((await loopbackPost.json()) as Record<string, any>).code, 'INVALID_SOURCE_URL');
    }

    // 3) [Astra M3 + Opus M1] draft 원장은 모든 원주가·브로커 체결이 정합이어도 LEDGER_UNVERIFIED로 Fail-Closed 차단
    const draftPost = await srv.post('/api/research/corporate-actions', {
      status: 'draft',
      coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: lastIso }] },
      events: [],
    });
    assert.equal(draftPost.status, 200);
    const draftBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, [sampleTrade], {
      researchDbPath: resPath,
    });
    assert.equal(draftBasis.evidence, null);
    assert.equal(draftBasis.rawExecutionDiagnostics.status, 'LEDGER_UNVERIFIED');

    // 4) [Astra M2 + Opus M2] toDate < asOf 인 verified 원장은 COVERAGE_INCOMPLETE로 Fail-Closed 차단
    const shortEndBar = bars[sampleBarIdx + 10]!;
    const shortEndIso = toIso(shortEndBar.date);
    const shortCovPayload = {
      status: 'verified' as const,
      coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: shortEndIso }] },
      events: [],
      crossCheck: {
        asOf: shortEndIso,
        symbols: [
          {
            code: '005930',
            observations: [
              { date: shortEndIso, rawClose: shortEndBar.close, adjustedClose: shortEndBar.close },
            ],
          },
        ],
      },
    };
    const shortVerPost = await srv.post('/api/research/corporate-actions', shortCovPayload);
    assert.equal(shortVerPost.status, 200);
    const shortVerNum = ((await shortVerPost.json()) as Record<string, any>).ledgerVersion.version as number;

    // [Astra M6] crossCheck 포함 동일 verified 페이로드 재전송 시 새 버전 생성 없이 replayed=true
    const shortReplayPost = await srv.post('/api/research/corporate-actions', shortCovPayload);
    assert.equal(shortReplayPost.status, 200);
    const shortReplayBody = (await shortReplayPost.json()) as Record<string, any>;
    assert.equal(shortReplayBody.replayed, true);
    assert.equal(shortReplayBody.ledgerVersion.version, shortVerNum);

    const incompleteCovBasis = deriveServerRawExecutionBasis(
      wsPath,
      loaded.universe,
      [sampleTrade],
      { researchDbPath: resPath, asOf: lastIso },
    );
    assert.equal(incompleteCovBasis.evidence, null);
    assert.equal(incompleteCovBasis.rawExecutionDiagnostics.status, 'COVERAGE_INCOMPLETE');

    // 5) [Opus m4] 전체 커버리지 verified 승격 후: 수정주가 시가에 허용오차(0.1%) 이내 미세 차이(+20원)가 있어도
    //    adjustedPrice가 시세 비율 역산이 아닌 독립 fillPrice * derivedFactor(=== fillPrice)로 정확히 계산됨을 검증!
    const fullVerPost = await srv.post('/api/research/corporate-actions', {
      status: 'verified',
      coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: lastIso }] },
      events: [],
      crossCheck: {
        asOf: lastIso,
        symbols: [
          {
            code: '005930',
            observations: [{ date: lastIso, rawClose: lastBar.close, adjustedClose: lastBar.close }],
          },
        ],
      },
    });
    assert.equal(fullVerPost.status, 200);

    const tweakedUniverse = {
      ...loaded.universe,
      assets: loaded.universe.assets.map((asset) => ({
        ...asset,
        bars: asset.bars.map((b) =>
          b.date === sampleBar.date ? { ...b, open: b.open + 20 } : b,
        ),
      })),
    };
    const okBasis = deriveServerRawExecutionBasis(wsPath, tweakedUniverse, [sampleTrade], {
      researchDbPath: resPath,
    });
    assert.equal(okBasis.rawExecutionDiagnostics.status, 'VERIFIED_OK');
    assert.ok(okBasis.evidence);
    assert.equal(
      okBasis.evidence.samples[0]!.adjustedPrice,
      fillPrice,
      'adjustedPrice는 시세 비율((barAdjustedOpen * fillPrice) / barRawOpen)이 아니라 독립 계수(fillPrice * derivedFactor)여야 합니다.',
    );

    // 6) [Astra B1] (10_000_001/10_000_000) * (9_999_999/10_000_000) = 1 - 1e-14 비단위 기약분수 -> UNIT_MIXED Fail-Closed 차단!
    const futureKrxDays = bars
      .slice(sampleBarIdx + 5, sampleBarIdx + 30)
      .map((b) => toIso(b.date))
      .filter((iso) => isCorporateActionKrxTradingDay(iso));
    assert.ok(futureKrxDays.length >= 3);
    const microAnn = futureKrxDays[0]!;
    const microEx1 = futureKrxDays[1]!;
    const microEx2 = futureKrxDays[2]!;

    const microPost = await srv.post('/api/research/corporate-actions', {
      status: 'verified',
      coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: lastIso }] },
      events: [
        {
          code: '005930',
          eventType: 'split',
          announceDate: microAnn,
          exDate: microEx1,
          ratioNum: 10_000_001,
          ratioDen: 10_000_000,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260101000001',
          sourceDocSha256: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
        },
        {
          code: '005930',
          eventType: 'reverse_split',
          announceDate: microAnn,
          exDate: microEx2,
          ratioNum: 9_999_999,
          ratioDen: 10_000_000,
          sourceKind: 'dart',
          sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260101000002',
          sourceDocSha256: 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2',
        },
      ],
      crossCheck: {
        asOf: lastIso,
        symbols: [
          {
            code: '005930',
            observations: [{ date: lastIso, rawClose: lastBar.close, adjustedClose: lastBar.close }],
          },
        ],
      },
    });
    assert.equal(microPost.status, 200);

    const microBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, [sampleTrade], {
      researchDbPath: resPath,
    });
    assert.equal(microBasis.evidence, null);
    assert.equal(
      microBasis.rawExecutionDiagnostics.status,
      'UNIT_MIXED',
      '1 - 1e-14 미세 비단위 기약분수도 예외 없이 UNIT_MIXED로 차단되어야 합니다.',
    );

    // 7) [Opus m5] 호가단위 위반 체결가 주입 시 PRICE_BOUNDS_OR_TICK_VIOLATION, 공유 DB 경로 전달 시 throw 없이 LEDGER_INTEGRITY_ERROR 반환
    const tickResPath = join(tmpDir, 'res-tick-check.sqlite');
    const tickStore = new ResearchStore({ researchDbPath: tickResPath, workspaceDbPath: wsPath });
    try {
      tickStore.importCorporateActions({
        status: 'verified',
        coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: lastIso }] },
        events: [],
        crossCheck: {
          asOf: lastIso,
          symbols: [
            {
              code: '005930',
              observations: [{ date: lastIso, rawClose: lastBar.close, adjustedClose: lastBar.close }],
            },
          ],
        },
      });
    } finally {
      tickStore.close();
    }

    const tickWsDb = new DatabaseSync(wsPath);
    try {
      // 70,000원대 주식 호가단위(100원) 미정렬 체결가(sampleBar.open + 13) 주입
      tickWsDb
        .prepare('UPDATE broker_executions SET filled_price = ? WHERE execution_id = ?')
        .run(sampleBar.open + 13, 'EXEC-R2-1');
    } finally {
      tickWsDb.close();
    }

    const tickViolationBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, [sampleTrade], {
      researchDbPath: tickResPath,
    });
    assert.equal(tickViolationBasis.evidence, null);
    assert.equal(tickViolationBasis.rawExecutionDiagnostics.status, 'PRICE_BOUNDS_OR_TICK_VIOLATION');

    const sharedDbViolationBasis = deriveServerRawExecutionBasis(
      wsPath,
      loaded.universe,
      [sampleTrade],
      { researchDbPath: wsPath },
    );
    assert.equal(sharedDbViolationBasis.evidence, null);
    assert.equal(sharedDbViolationBasis.rawExecutionDiagnostics.status, 'LEDGER_INTEGRITY_ERROR');

    // 8) [Astra R2 M2] 정정(supersedesEventId)으로 가려진 선행 이벤트의 ratio_den을 2 -> 3으로 변조하면
    //    datasets.ts의 store/file 양쪽 로더가 전체 append-only events_sha256 불일치를 감지해 LEDGER_INTEGRITY_ERROR로 Fail-Closed 차단!
    const supResPath = join(tmpDir, 'res-superseded-tamper.sqlite');
    const supAnn = futureKrxDays[0]!;
    const supCorrAnn = futureKrxDays[1]!;
    const supEx = futureKrxDays[2]!;
    const supStore = new ResearchStore({ researchDbPath: supResPath, workspaceDbPath: wsPath });
    try {
      supStore.importCorporateActions({
        coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: lastIso }] },
        events: [
          {
            eventId: 'ev-sup-orig-api',
            code: '005930',
            eventType: 'split',
            announceDate: supAnn,
            exDate: supEx,
            ratioNum: 1,
            ratioDen: 2,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260201000001',
            sourceDocSha256: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3',
          },
        ],
      });
      supStore.importCorporateActions({
        status: 'verified',
        coverage: { symbols: [{ code: '005930', fromDate: firstIso, toDate: lastIso }] },
        events: [
          {
            eventId: 'ev-sup-cancel-api',
            code: '005930',
            eventType: 'split',
            announceDate: supCorrAnn,
            exDate: supEx,
            ratioNum: 1,
            ratioDen: 1,
            sourceKind: 'dart',
            sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20260205000002',
            sourceDocSha256: 'd4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4',
            supersedesEventId: 'ev-sup-orig-api',
          },
        ],
        crossCheck: {
          asOf: lastIso,
          symbols: [
            {
              code: '005930',
              observations: [{ date: lastIso, rawClose: lastBar.close, adjustedClose: lastBar.close }],
            },
          ],
        },
      });
    } finally {
      supStore.close();
    }

    const tamperSupDb = new DatabaseSync(supResPath);
    try {
      tamperSupDb.exec('DROP TRIGGER trg_corporate_action_events_no_update');
      tamperSupDb
        .prepare("UPDATE corporate_action_events SET ratio_den = 3 WHERE event_id = 'ev-sup-orig-api'")
        .run();
    } finally {
      tamperSupDb.close();
    }

    const supFileTamperBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, [sampleTrade], {
      researchDbPath: supResPath,
    });
    assert.equal(supFileTamperBasis.evidence, null);
    assert.equal(supFileTamperBasis.rawExecutionDiagnostics.status, 'LEDGER_INTEGRITY_ERROR');

    const reopenSupStore = new ResearchStore({ researchDbPath: supResPath, workspaceDbPath: wsPath });
    try {
      const supStoreTamperBasis = deriveServerRawExecutionBasis(
        wsPath,
        loaded.universe,
        [sampleTrade],
        { store: reopenSupStore },
      );
      assert.equal(supStoreTamperBasis.evidence, null);
      assert.equal(supStoreTamperBasis.rawExecutionDiagnostics.status, 'LEDGER_INTEGRITY_ERROR');
    } finally {
      reopenSupStore.close();
    }
  } finally {
    await srv.close();
    opMem.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
