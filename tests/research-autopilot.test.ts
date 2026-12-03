/**
 * 정기 연구 자동화 CLI (`scripts/research-autopilot.ts`) 단위 및 통합 테스트.
 * - SSRF 차단(외부 호스트·https·4303 포트·허용 외 API 경로/메서드), `--budget deep` 거부, `--max-trials` 사전 예산 차단
 * - 경로 탈출(`../`, 레포 추적 경로, 심볼릭 링크) 방어
 * - `--dry-run` 시 GET `/overview`·`/datasets`만 호출(쓰기·`/ablation` 0건)
 * - `--dataset auto` + `observed < 252일` 시 `SKIPPED_OBSERVED_INSUFFICIENT` 및 `nCumulative` 증가 0건
 * - `activeRuns > 0` · `riskHalted === true` · 4304 미기동(`exitCode 75`) · 로컬 락 점유/stale 회수 Fail-Closed 검증
 * - 격리 연구 라우터 대상 `--dataset synthetic-regime-benchmark --budget quick` 1회 실행 → 주간 재실행 시
 *   아레나 중복 생성 0건 및 원자 리포트 저장 검증
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createResearchMount } from '../server/research/routes.ts';

const execFileAsync = promisify(execFile);
import {
  AutopilotCliError,
  assertAllowedResearchEndpoint,
  assertContainedLocalPath,
  computeKstIsoWeekKey,
  parseAutopilotArgs,
  runResearchAutopilot,
  validateLoopbackResearchBaseUrl,
} from '../scripts/research-autopilot.ts';

async function listenEphemeral(server: Server): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('포트 바인딩 주소를 확인할 수 없습니다.'));
        return;
      }
      resolve(addr.port);
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

test('SSRF · 비루프백 · https · 4303 프론트엔드 포트 · 허용 외 API 경로/메서드 · --budget deep · 경로 탈출을 모두 거부한다', () => {
  // 1. Base URL SSRF 차단
  assert.equal(validateLoopbackResearchBaseUrl('http://127.0.0.1:4304'), 'http://127.0.0.1:4304');
  assert.equal(validateLoopbackResearchBaseUrl('http://localhost:45123'), 'http://localhost:45123');
  assert.equal(validateLoopbackResearchBaseUrl('http://[::1]:45123'), 'http://[::1]:45123');

  assert.throws(() => validateLoopbackResearchBaseUrl('https://127.0.0.1:4304'), /http:/);
  assert.throws(() => validateLoopbackResearchBaseUrl('http://192.168.0.5:4304'), /루프백/);
  assert.throws(() => validateLoopbackResearchBaseUrl('http://example.com:4304'), /루프백/);
  assert.throws(() => validateLoopbackResearchBaseUrl('http://127.0.0.1:4303'), /프론트엔드 포트/);
  assert.throws(() => validateLoopbackResearchBaseUrl('http://user:pass@127.0.0.1:4304'), /자격증명/);
  assert.throws(() => validateLoopbackResearchBaseUrl('http://127.0.0.1:4304/api'), /경로/);

  // 2. Endpoint 화이트리스트 차단
  assert.equal(assertAllowedResearchEndpoint('GET', '/api/research/overview'), '/api/research/overview');
  assert.equal(assertAllowedResearchEndpoint('POST', '/api/research/runs/run-1/branch'), '/api/research/runs/run-1/branch');
  assert.equal(assertAllowedResearchEndpoint('GET', '/api/research/arena?limit=50'), '/api/research/arena?limit=50');

  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/kis/order'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/trading-settings/draft'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/research/runs/run-1/cancel'), /화이트리스트 외/);
  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/research/overview'), /화이트리스트 외/);
  assert.throws(() => assertAllowedResearchEndpoint('GET', '/api/research/runs/../kis/order'), /경로 순회/);

  // 3. --budget deep 거부 및 --max-trials 유효성 검사
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-args-'));
  try {
    assert.throws(
      () => parseAutopilotArgs(['--budget', 'deep'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_DEEP_BUDGET',
    );
    assert.throws(
      () => parseAutopilotArgs(['--max-trials', '0'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'INVALID_MAX_TRIALS',
    );
    assert.throws(
      () => parseAutopilotArgs(['--report-path', path.join(tmp, 'src', 'tracked.json')], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_FILE_PATH',
    );
    assert.throws(
      () => parseAutopilotArgs(['--report-path', '../escape.json'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_FILE_PATH',
    );

    // 심볼릭 링크 탈출 차단
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'autopilot-outside-'));
    try {
      mkdirSync(path.join(tmp, '.local'), { recursive: true });
      const symLink = path.join(tmp, '.local', 'escape-link');
      symlinkSync(outsideDir, symLink);
      assert.throws(
        () => assertContainedLocalPath(path.join(symLink, 'report.json'), tmp, '--report-path'),
        (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_SYMLINK_PATH',
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 기본값 검증
    const quickDefaults = parseAutopilotArgs([], { cwd: tmp });
    assert.equal(quickDefaults.dataset, 'auto');
    assert.equal(quickDefaults.budget, 'quick');
    assert.equal(quickDefaults.maxTrials, 35);
    assert.match(computeKstIsoWeekKey(new Date('2026-12-03T00:10:00Z')), /^2026-W\d{2}$/);

    const stdDefaults = parseAutopilotArgs(['--budget', 'standard'], { cwd: tmp });
    assert.equal(stdDefaults.maxTrials, 60);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('--dry-run은 GET /overview·/datasets만 호출(쓰기·/ablation 0건)하고 --dataset auto + observed<252일은 nCumulative 증가 0건으로 스킵한다', async () => {
  const seenRequests: string[] = [];
  let nCumulative = 12;

  const mockServer = createServer((req, res) => {
    const reqKey = `${req.method} ${req.url}`;
    seenRequests.push(reqKey);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/research/overview') {
      res.end(
        JSON.stringify({
          counts: { genomes: 5, seeds: 5, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: nCumulative, arenaSessions: 0, candidates: 0 },
          nCumulative,
          riskHalted: false,
          datasets: [
            { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
            { id: 'observed-daily-local', label: 'Obs', datasetKind: 'observed_daily_adjusted', available: true, promotable: false, tradingDays: 42, assetCount: 4, datasetSha: 'def', sufficiencyStatus: 'INSUFFICIENT_DATA' },
          ],
          recentRuns: [],
          topGenomes: [],
        }),
      );
      return;
    }
    if (req.url === '/api/research/datasets') {
      res.end(
        JSON.stringify({
          datasets: [
            { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
            { id: 'observed-daily-local', label: 'Obs', datasetKind: 'observed_daily_adjusted', available: true, promotable: false, tradingDays: 42, assetCount: 4, datasetSha: 'def', sufficiencyStatus: 'INSUFFICIENT_DATA' },
          ],
        }),
      );
      return;
    }
    res.end(JSON.stringify({}));
  });

  const port = await listenEphemeral(mockServer);
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-dry-'));
  try {
    // 1. --dry-run (synthetic 지정 시에도 쓰기·/ablation 0건)
    const dryOpts = parseAutopilotArgs(
      ['--dataset', 'synthetic-regime-benchmark', '--budget', 'quick', '--base-url', `http://127.0.0.1:${port}`, '--dry-run'],
      { cwd: tmp },
    );
    const dryReport = await runResearchAutopilot(dryOpts);
    assert.equal(dryReport.status, 'DRY_RUN_OK');
    assert.equal(dryReport.exitCode, 0);
    assert.equal(seenRequests.some(r => r.startsWith('POST ')), false);
    assert.equal(seenRequests.some(r => r.includes('/ablation/')), false);
    assert.deepEqual([...seenRequests].sort(), ['GET /api/research/datasets', 'GET /api/research/overview']);
    assert.equal(existsSync(dryOpts.reportPath), false, '--dry-run에서는 리포트 파일을 쓰지 않아야 합니다.');

    // 2. --dataset auto + observed(42일 < 252일) → 합성 폴백 금지 + nCumulative 증가 0건 + 원자 리포트 저장
    seenRequests.length = 0;
    const autoOpts = parseAutopilotArgs(
      ['--dataset', 'auto', '--budget', 'quick', '--base-url', `http://127.0.0.1:${port}`, '--week-key', '2026-W49'],
      { cwd: tmp },
    );
    const autoReport = await runResearchAutopilot(autoOpts);
    assert.equal(autoReport.status, 'SKIPPED_OBSERVED_INSUFFICIENT');
    assert.equal(autoReport.exitCode, 0);
    assert.equal(autoReport.nCumulativeBefore, 12);
    assert.equal(autoReport.nCumulativeAfter, 12);
    assert.equal(autoReport.observedReadiness?.tradingDays, 42);
    assert.equal(seenRequests.some(r => r.startsWith('POST ')), false, '합성 폴백 쓰기 요청이 발생해서는 안 됩니다.');
    assert.equal(existsSync(autoOpts.reportPath), true);
    const persisted = JSON.parse(readFileSync(autoOpts.reportPath, 'utf8')) as { status: string; nCumulativeAfter: number };
    assert.equal(persisted.status, 'SKIPPED_OBSERVED_INSUFFICIENT');
    assert.equal(persisted.nCumulativeAfter, 12);
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Fail-Closed 보호: activeRuns>0 · riskHalted · --max-trials 초과 · 서버 미기동(exitCode 75) · 로컬 락 충돌/stale 회수를 검증한다', async () => {
  const state = { activeRuns: 1, riskHalted: false };
  const postCalls: string[] = [];
  const mockServer = createServer((req, res) => {
    if (req.method === 'POST') postCalls.push(String(req.url));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/research/overview') {
      res.end(
        JSON.stringify({
          counts: { genomes: 5, seeds: 5, runs: 1, activeRuns: state.activeRuns, completedRuns: 0, trialsCumulative: 4, arenaSessions: 0, candidates: 0 },
          nCumulative: 4,
          riskHalted: state.riskHalted,
          datasets: [],
          recentRuns: [],
          topGenomes: [],
        }),
      );
      return;
    }
    if (req.url === '/api/research/datasets') {
      res.end(
        JSON.stringify({
          datasets: [
            { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
          ],
        }),
      );
      return;
    }
    res.end(JSON.stringify({}));
  });

  const port = await listenEphemeral(mockServer);
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-fc-'));
  try {
    // 1. activeRuns > 0 즉시 스킵
    const activeReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(activeReport.status, 'SKIPPED_ACTIVE_RUN_EXISTS');
    assert.equal(activeReport.exitCode, 0);
    assert.equal(postCalls.length, 0);

    // 2. riskHalted === true 즉시 스킵
    state.activeRuns = 0;
    state.riskHalted = true;
    const haltReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(haltReport.status, 'SKIPPED_RISK_HALTED');
    assert.equal(haltReport.exitCode, 0);
    assert.equal(postCalls.length, 0);

    // 3. --max-trials 사전 예산 차단 (quick 최악 30 > 20)
    state.riskHalted = false;
    const budgetReport = await runResearchAutopilot(
      parseAutopilotArgs(
        ['--dataset', 'synthetic-regime-benchmark', '--budget', 'quick', '--max-trials', '20', '--base-url', `http://127.0.0.1:${port}`],
        { cwd: tmp },
      ),
    );
    assert.equal(budgetReport.status, 'SKIPPED_TRIAL_BUDGET_EXCEEDED');
    assert.equal(budgetReport.exitCode, 0);
    assert.equal(postCalls.length, 0);

    // 4. 로컬 락 활성 PID 점유 시 SKIPPED_LOCK_HELD + 죽은 stale PID 회수
    const lockPath = path.join(tmp, '.local', 'research-autopilot.lock');
    mkdirSync(path.dirname(lockPath), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'other-active-holder', startedAt: new Date().toISOString(), weekKey: '2026-W49', timeoutMs: 60_000 }),
      'utf8',
    );
    const lockedReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--max-trials', '20', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(lockedReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(existsSync(lockPath), true, '타 프로세스의 활성 락을 임의로 삭제해서는 안 됩니다.');

    // stale PID로 교체 시 자동 회수 후 정상 진행(예산 차단 도달) 및 락 정상 해제
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_991, token: 'stale-token', startedAt: '2020-01-01T00:00:00.000Z', weekKey: '2020-W01', timeoutMs: 1_000 }),
      'utf8',
    );
    const reclaimedReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--max-trials', '20', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(reclaimedReport.status, 'SKIPPED_TRIAL_BUDGET_EXCEEDED');
    assert.equal(existsSync(lockPath), false, '회수·획득한 자기 락은 종료 시 해제되어야 합니다.');

    // 5. 서버 미기동 시 Fail-Closed (exitCode 75 EX_TEMPFAIL)
    await closeServer(mockServer);
    const unavailReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(unavailReport.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(unavailReport.exitCode, 75);
  } finally {
    await closeServer(mockServer).catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('격리 실연구 라우터 통합: synthetic quick 1회 완주 → 주간 재실행 시 아레나 중복 생성 0건 + 원자 리포트 저장 + Node 24 직접 실행 호환', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-e2e-'));
  const mount = createResearchMount(
    {
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => ':memory:',
    },
    { eagerInit: true },
  );

  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    void mount.handle(req, res, pathname);
  });

  const port = await listenEphemeral(server);
  try {
    const opts = parseAutopilotArgs(
      [
        '--dataset',
        'synthetic-regime-benchmark',
        '--budget',
        'quick',
        '--week-key',
        '2026-W49',
        '--base-url',
        `http://127.0.0.1:${port}`,
      ],
      { cwd: tmp },
    );

    // 1회차 전체 파이프라인 완주
    const first = await runResearchAutopilot({ ...opts, pollIntervalMs: 120 });
    assert.equal(first.status, 'COMPLETED', `1회차 실패: ${first.detail}`);
    assert.equal(first.exitCode, 0);
    assert.ok(first.runIds.evolution?.startsWith('run-'));
    assert.ok(first.runIds.guardrailInduction?.startsWith('run-'));
    assert.ok(first.ablationCheckedGenomeIds.length >= 1);
    assert.ok(first.arenaId?.startsWith('arena-'));
    assert.equal(first.arenaReused, false);
    assert.match(first.finalLedgerHash ?? '', /^[a-f0-9]{64}$/);
    assert.equal(first.candidateRegistered, null, '기본 실행에서는 --register-candidates 없이 후보를 등록하지 않아야 합니다.');
    assert.ok((first.nCumulativeAfter ?? 0) > (first.nCumulativeBefore ?? 0));

    const arenasAfterFirst = mount.getService().store.listArenaSessions({ limit: 50 });
    assert.equal(arenasAfterFirst.length, 1);

    // 2회차 동일 주차 재실행 → 1·2단계 멱등 replay + 아레나 중복 생성 0건 + nCumulative 증가 0건
    const second = await runResearchAutopilot({ ...opts, pollIntervalMs: 120 });
    assert.equal(second.status, 'COMPLETED', `2회차 실패: ${second.detail}`);
    assert.equal(second.exitCode, 0);
    assert.equal(second.runIds.evolution, first.runIds.evolution);
    assert.equal(second.runIds.guardrailInduction, first.runIds.guardrailInduction);
    assert.equal(second.arenaId, first.arenaId);
    assert.equal(second.arenaReused, true);
    assert.equal(second.finalLedgerHash, first.finalLedgerHash);
    assert.equal(second.nCumulativeAfter, first.nCumulativeAfter);

    const arenasAfterSecond = mount.getService().store.listArenaSessions({ limit: 50 });
    assert.equal(arenasAfterSecond.length, 1, '동일 주차 재실행에서 아레나 세션이 중복 생성되어서는 안 됩니다.');

    // 원자 저장된 리포트 검증
    const saved = JSON.parse(readFileSync(opts.reportPath, 'utf8')) as {
      weekKey: string;
      arenaId: string;
      arenaReused: boolean;
      finalLedgerHash: string;
    };
    assert.equal(saved.weekKey, '2026-W49');
    assert.equal(saved.arenaId, first.arenaId);
    assert.equal(saved.arenaReused, true);
    assert.equal(saved.finalLedgerHash, first.finalLedgerHash);

    // Node 24 네이티브 erasable TS 직접 실행(--dry-run --json) 호환 검증
    const { stdout: cliStdout } = await execFileAsync(
      process.execPath,
      [
        '--no-warnings',
        path.resolve('scripts/research-autopilot.ts'),
        '--dataset',
        'synthetic-regime-benchmark',
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--dry-run',
        '--json',
      ],
      { cwd: tmp, encoding: 'utf8', timeout: 15_000 },
    );
    const cliParsed = JSON.parse(cliStdout.trim()) as { status: string; dryRun: boolean; exitCode: number };
    assert.equal(cliParsed.status, 'DRY_RUN_OK');
    assert.equal(cliParsed.dryRun, true);
    assert.equal(cliParsed.exitCode, 0);
  } finally {
    await closeServer(server);
    await mount.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
