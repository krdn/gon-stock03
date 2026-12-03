/**
 * 정기 연구 자동화 CLI (`scripts/research-autopilot.ts`) 단위·통합·R1 감사 회귀 테스트.
 * - [Blocker] `.local/workspace.sqlite` 보호, lock(.lock)/report(.json) 확장자 강제, 동일 경로·심볼릭 링크·디렉터리 거부
 * - [Major 1/m2] 선기입 원자 link 획득, 생존 PID+과거 만료 시각 락 회수 금지, 죽은 PID 선형화 stale 회수, 타인 토큰 락 보존
 * - [Major 2/M1] 증명된 시행 상한 수학 검증 및 Opus 5.5 재현 케이스(standard --max-trials 45) 단계 간 차단 검증
 * - [Major 3] `--dry-run` 클라이언트 쓰기·Ablation 0건 및 서버 overview lease 정리 투명 문구 검증
 * - [Major 4/m6] 미완료 동일 주차 Arena 재개, cancelled/스텝 상한 시 COMPLETED·후보 금지, 409 non-REVISION_CONFLICT 미재시도,
 *   arena/start 오류 시 원자 실패 리포트 저장, --register-candidates 중복 POST 차단 검증
 * - [Minor 1/m1] `--help` / `-h` 네트워크·파일 0건 exitCode 0 검증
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
import {
  AUTOPILOT_HELP_TEXT,
  AutopilotCliError,
  assertAllowedResearchEndpoint,
  assertContainedLocalPath,
  computeKstIsoWeekKey,
  estimateWorstCaseEvolutionTrials,
  estimateWorstCaseInductionTrials,
  parseAutopilotArgs,
  runResearchAutopilot,
  validateLoopbackResearchBaseUrl,
} from '../scripts/research-autopilot.ts';

const execFileAsync = promisify(execFile);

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

test('SSRF · 4303 포트 · 허용 외 API · --budget deep · SQLite 원장 보호 · lock/report 전용 확장자 · 동일 경로 · 심볼릭 링크 · 디렉터리를 모두 거부한다', () => {
  // 1. Base URL SSRF 및 포트 경계 차단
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
  assert.equal(assertAllowedResearchEndpoint('GET', '/api/research/genomes/g-1'), '/api/research/genomes/g-1');
  assert.equal(assertAllowedResearchEndpoint('GET', '/api/research/candidates?limit=100'), '/api/research/candidates?limit=100');
  assert.equal(assertAllowedResearchEndpoint('POST', '/api/research/runs/run-1/branch'), '/api/research/runs/run-1/branch');
  assert.equal(assertAllowedResearchEndpoint('GET', '/api/research/arena?limit=50'), '/api/research/arena?limit=50');

  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/kis/order'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/trading-settings/draft'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/research/runs/run-1/cancel'), /화이트리스트 외/);
  assert.throws(() => assertAllowedResearchEndpoint('POST', '/api/research/overview'), /화이트리스트 외/);
  assert.throws(() => assertAllowedResearchEndpoint('GET', '/api/research/runs/../kis/order'), /경로 순회/);

  // 3. 수학적 보수 시행 상한 공식 검증
  assert.equal(estimateWorstCaseEvolutionTrials('quick'), 5);
  assert.equal(estimateWorstCaseEvolutionTrials('standard'), 9);
  assert.equal(estimateWorstCaseInductionTrials('quick', 0), 41);
  assert.equal(estimateWorstCaseInductionTrials('quick', 6), 57);
  assert.equal(estimateWorstCaseInductionTrials('standard', 0), 81);
  assert.equal(estimateWorstCaseInductionTrials('standard', 6), 97);

  // 4. [Blocker] SQLite 원장 보호, 확장자 강제, 동일 경로, 심볼릭 링크, 디렉터리 거부
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-args-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    writeFileSync(path.join(tmp, '.local', 'workspace.sqlite'), 'sqlite-mock', 'utf8');
    mkdirSync(path.join(tmp, '.local', 'dir.lock'));

    assert.throws(
      () => parseAutopilotArgs(['--lock-path', '.local/workspace.sqlite'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_PROTECTED_PATH',
    );
    assert.throws(
      () => parseAutopilotArgs(['--report-path', '.local/workspace.sqlite'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_PROTECTED_PATH',
    );
    assert.throws(
      () => parseAutopilotArgs(['--lock-path', '.local/research.sqlite-wal'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_PROTECTED_PATH',
    );
    assert.throws(
      () => parseAutopilotArgs(['--lock-path', '.local/same.lock', '--report-path', '.local/same.lock'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'SAME_LOCK_AND_REPORT_PATH',
    );
    assert.throws(
      () => parseAutopilotArgs(['--lock-path', '.local/bad.json'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'INVALID_LOCK_FILENAME',
    );
    assert.throws(
      () => parseAutopilotArgs(['--report-path', '.local/bad.lock'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'INVALID_REPORT_FILENAME',
    );
    assert.throws(
      () => parseAutopilotArgs(['--lock-path', '.local/dir.lock'], { cwd: tmp }),
      (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_FILE_TYPE',
    );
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

    // 심볼릭 링크 파일 및 심볼릭 링크 상위 디렉터리 탈출 차단
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'autopilot-outside-'));
    try {
      const outsideFile = path.join(outsideDir, 'outside.json');
      writeFileSync(outsideFile, '{}', 'utf8');
      const symDir = path.join(tmp, '.local', 'escape-link');
      symlinkSync(outsideDir, symDir);
      assert.throws(
        () => assertContainedLocalPath(path.join(symDir, 'report.json'), tmp, '--report-path', 'report'),
        (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_SYMLINK_PATH',
      );
      const symTarget = path.join(tmp, '.local', 'sym-report.json');
      symlinkSync(outsideFile, symTarget);
      assert.throws(
        () => assertContainedLocalPath(symTarget, tmp, '--report-path', 'report'),
        (err: unknown) => err instanceof AutopilotCliError && err.code === 'FORBIDDEN_SYMLINK_PATH',
      );
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 기본값 검증
    const quickDefaults = parseAutopilotArgs([], { cwd: tmp });
    assert.equal(quickDefaults.dataset, 'auto');
    assert.equal(quickDefaults.budget, 'quick');
    assert.equal(quickDefaults.maxTrials, 65);
    assert.match(computeKstIsoWeekKey(new Date('2026-12-03T00:10:00Z')), /^2026-W\d{2}$/);

    const stdDefaults = parseAutopilotArgs(['--budget', 'standard'], { cwd: tmp });
    assert.equal(stdDefaults.maxTrials, 110);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[Minor 1/m1] --help / -h는 네트워크·파일 접근 0건으로 사용법을 출력하고 exitCode 0으로 종료한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-help-'));
  try {
    const parsedLong = parseAutopilotArgs(['--help'], { cwd: tmp });
    assert.equal(parsedLong.help, true);
    const parsedShort = parseAutopilotArgs(['-h'], { cwd: tmp });
    assert.equal(parsedShort.help, true);
    assert.match(AUTOPILOT_HELP_TEXT, /--dry-run/);
    assert.match(AUTOPILOT_HELP_TEXT, /75/);

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--no-warnings', path.resolve('scripts/research-autopilot.ts'), '--help'],
      { cwd: tmp, encoding: 'utf8', timeout: 10_000 },
    );
    assert.match(stdout, /사용법:/);
    assert.match(stdout, /종료 코드:/);
    assert.equal(existsSync(path.join(tmp, '.local')), false, '--help 실행 시 .local 디렉터리를 생성해서는 안 됩니다.');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('--dry-run은 클라이언트 쓰기·/ablation 0건과 서버 overview 투명 문구를 출력하고 --dataset auto + observed<252일은 nCumulative 증가 0건으로 스킵한다', async () => {
  const seenRequests: string[] = [];
  const nCumulative = 12;

  const mockServer = createServer((req, res) => {
    seenRequests.push(`${req.method} ${req.url}`);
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
    const dryOpts = parseAutopilotArgs(
      ['--dataset', 'synthetic-regime-benchmark', '--budget', 'quick', '--base-url', `http://127.0.0.1:${port}`, '--dry-run'],
      { cwd: tmp },
    );
    const dryReport = await runResearchAutopilot(dryOpts);
    assert.equal(dryReport.status, 'DRY_RUN_OK');
    assert.equal(dryReport.exitCode, 0);
    assert.match(dryReport.detail, /클라이언트 쓰기·Ablation 요청 0건/);
    assert.match(dryReport.detail, /만료 고아 lease/);
    assert.equal(seenRequests.some(r => r.startsWith('POST ')), false);
    assert.equal(seenRequests.some(r => r.includes('/ablation/')), false);
    assert.deepEqual([...seenRequests].sort(), ['GET /api/research/datasets', 'GET /api/research/overview']);
    assert.equal(existsSync(dryOpts.reportPath), false);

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
    assert.equal(autoReport.actualTrialsDelta, 0);
    assert.equal(seenRequests.some(r => r.startsWith('POST ')), false);
    assert.equal(existsSync(autoOpts.reportPath), true);
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[Major 1/m2] Fail-Closed 보호: 생존 PID+과거 만료 락 회수 금지 · 죽은 PID stale 안전 회수 · activeRuns · riskHalted · 사전 예산 차단 · 서버 미기동(75)', async () => {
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
    assert.equal(postCalls.length, 0);

    // 2. riskHalted === true 즉시 스킵
    state.activeRuns = 0;
    state.riskHalted = true;
    const haltReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(haltReport.status, 'SKIPPED_RISK_HALTED');
    assert.equal(postCalls.length, 0);

    // 3. 사전 1단계 예산 차단 (quick evo=5 > maxTrials=3)
    state.riskHalted = false;
    const budgetReport = await runResearchAutopilot(
      parseAutopilotArgs(
        ['--dataset', 'synthetic-regime-benchmark', '--budget', 'quick', '--max-trials', '3', '--base-url', `http://127.0.0.1:${port}`],
        { cwd: tmp },
      ),
    );
    assert.equal(budgetReport.status, 'SKIPPED_TRIAL_BUDGET_EXCEEDED');
    assert.equal(postCalls.length, 0);

    // 4. [Major 1/m2] 살아있는 현재 PID + 과거 만료 시각(2020년) 락은 절대 회수 금지!
    const lockPath = path.join(tmp, '.local', 'research-autopilot.lock');
    mkdirSync(path.dirname(lockPath), { recursive: true });
    const aliveExpiredContent = JSON.stringify({
      pid: process.pid,
      token: 'alive-other-token',
      startedAt: '2020-01-01T00:00:00.000Z',
      expiresAt: '2020-01-01T00:01:00.000Z',
      weekKey: '2020-W01',
      timeoutMs: 1_000,
    });
    writeFileSync(lockPath, aliveExpiredContent, 'utf8');
    const lockedReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--max-trials', '3', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(lockedReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(existsSync(lockPath), true, '살아있는 PID의 락은 만료 시각과 무관하게 절대 삭제되어서는 안 됩니다.');
    assert.equal(readFileSync(lockPath, 'utf8'), aliveExpiredContent);

    // 5. 죽은 PID stale 락은 선형화 rename으로 안전 회수 후 실행 + 자기 락 해제
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_991,
        token: 'dead-stale-token',
        startedAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2020-01-01T00:01:00.000Z',
        weekKey: '2020-W01',
        timeoutMs: 1_000,
      }),
      'utf8',
    );
    const reclaimedReport = await runResearchAutopilot(
      parseAutopilotArgs(['--dataset', 'synthetic-regime-benchmark', '--max-trials', '3', '--base-url', `http://127.0.0.1:${port}`], { cwd: tmp }),
    );
    assert.equal(reclaimedReport.status, 'SKIPPED_TRIAL_BUDGET_EXCEEDED');
    assert.equal(existsSync(lockPath), false, '획득한 자기 락은 종료 시 정상 해제되어야 합니다.');

    // 6. 서버 미기동 시 Fail-Closed (exitCode 75 EX_TEMPFAIL)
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

test('[Major 4/m6] Arena 상태 기계 회귀: 미완료 동일 주차 Arena 재개 · cancelled/스텝 상한 시 COMPLETED·후보 금지 · non-REVISION_CONFLICT 409 미재시도 · arena/start 오류 실패 리포트', async () => {
  const mode = {
    scenario: 'resume_incomplete' as 'resume_incomplete' | 'cancelled' | 'step_limit' | 'conflict_other' | 'start_error',
    arenaStartCalls: 0,
    arenaStepCalls: 0,
    candidatePostCalls: 0,
  };

  const baseGenomes = [
    { genomeId: 'g-champ-1', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.8 } },
    { genomeId: 'g-base-2', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.6 } },
  ];

  const mockServer = createServer((req, res) => {
    const url = req.url ?? '/';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url === '/api/research/overview') {
      send(200, {
        counts: { genomes: 2, seeds: 2, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 5, arenaSessions: 1, candidates: 0 },
        nCumulative: 5,
        riskHalted: false,
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
        ],
        recentRuns: [],
        topGenomes: baseGenomes,
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/datasets') {
      send(200, {
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
        ],
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/runs') {
      send(200, {
        replayed: true,
        run: {
          id: 'run-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-champ-1', championScore: 0.8, championDeterministicHash: 'h1' },
          summary: { status: 'ok', championGenomeId: 'g-champ-1', championHash: 'h1', championScore: 0.8, championHoldoutScore: 0.7, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/runs/run-s1') {
      send(200, {
        run: {
          id: 'run-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-champ-1', championScore: 0.8, championDeterministicHash: 'h1' },
          summary: { status: 'ok', championGenomeId: 'g-champ-1', championHash: 'h1', championScore: 0.8, championHoldoutScore: 0.7, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/genomes/g-champ-1') {
      send(200, { genome: baseGenomes[0] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/genomes')) {
      send(200, { genomes: baseGenomes });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/ablation/')) {
      send(200, { genomeId: 'g-champ-1', ablation: {}, guardrailEvidence: [] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/candidates')) {
      send(200, { candidates: [] });
      return;
    }
    if (req.method === 'POST' && url.includes('/candidates')) {
      mode.candidatePostCalls += 1;
      send(200, { candidate: { id: 'cand-1', runId: 'run-s1', genomeId: 'g-champ-1', eligible: false, primaryReason: 'SYNTHETIC_NOT_PROMOTABLE' } });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/arena/arena-existing-ready') {
      send(200, {
        arena: {
          id: 'arena-existing-ready',
          datasetId: 'synthetic-regime-benchmark',
          state: 'ready',
          revision: 1,
          tapeCursor: 0,
          totalBars: 500,
          finalLedgerHash: null,
          genomeIds: ['g-champ-1', 'g-base-2'],
          standings: [],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:00:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/arena?')) {
      send(200, { sessions: [] });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/start') {
      mode.arenaStartCalls += 1;
      if (mode.scenario === 'start_error') {
        send(500, { code: 'ARENA_INIT_CRASH', error: '아레나 시작 실패' });
        return;
      }
      send(200, {
        arena: {
          id: 'arena-new-1',
          datasetId: 'synthetic-regime-benchmark',
          state: 'ready',
          revision: 1,
          tapeCursor: 0,
          totalBars: 500,
          finalLedgerHash: null,
          genomeIds: ['g-champ-1', 'g-base-2'],
          standings: [],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:00:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url.includes('/arena/') && url.endsWith('/step')) {
      mode.arenaStepCalls += 1;
      if (mode.scenario === 'resume_incomplete') {
        send(200, {
          arena: {
            id: 'arena-existing-ready',
            datasetId: 'synthetic-regime-benchmark',
            state: 'completed',
            revision: 2,
            tapeCursor: 500,
            totalBars: 500,
            finalLedgerHash: 'a'.repeat(64),
            genomeIds: ['g-champ-1', 'g-base-2'],
            standings: [{ rank: 1, genomeId: 'g-champ-1', totalScore: 0.85, totalReturnPct: 25, maxDrawdown: 0.05, sharpe: 1.5 }],
            createdAt: '2026-12-03T01:00:00.000Z',
            updatedAt: '2026-12-03T01:02:00.000Z',
          },
        });
        return;
      }
      if (mode.scenario === 'cancelled') {
        send(200, {
          arena: {
            id: 'arena-new-1',
            datasetId: 'synthetic-regime-benchmark',
            state: 'cancelled',
            revision: 2,
            tapeCursor: 100,
            totalBars: 500,
            finalLedgerHash: null,
            genomeIds: ['g-champ-1', 'g-base-2'],
            standings: [],
            createdAt: '2026-12-03T01:00:00.000Z',
            updatedAt: '2026-12-03T01:02:00.000Z',
          },
        });
        return;
      }
      if (mode.scenario === 'step_limit') {
        send(200, {
          arena: {
            id: 'arena-new-1',
            datasetId: 'synthetic-regime-benchmark',
            state: 'running',
            revision: mode.arenaStepCalls + 1,
            tapeCursor: mode.arenaStepCalls,
            totalBars: 500,
            finalLedgerHash: null,
            genomeIds: ['g-champ-1', 'g-base-2'],
            standings: [],
            createdAt: '2026-12-03T01:00:00.000Z',
            updatedAt: '2026-12-03T01:02:00.000Z',
          },
        });
        return;
      }
      if (mode.scenario === 'conflict_other') {
        send(409, { code: 'INVALID_ARENA_STATE', error: '비재시도 409 상태 충돌' });
        return;
      }
    }
    send(404, { code: 'NOT_FOUND', error: `unexpected ${req.method} ${url}` });
  });

  const port = await listenEphemeral(mockServer);
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-arena-sm-'));
  try {
    const makeOpts = (reportName: string) =>
      parseAutopilotArgs(
        [
          '--dataset',
          'synthetic-regime-benchmark',
          '--budget',
          'quick',
          '--max-trials',
          '10', // Step 2 생략해 Arena 상태 기계만 정밀 테스트
          '--week-key',
          '2026-W49',
          '--register-candidates',
          '--report-path',
          `.local/${reportName}`,
          '--base-url',
          `http://127.0.0.1:${port}`,
        ],
        { cwd: tmp },
      );

    // 1. 체크포인트 미완료 동일 주차 Arena(ready) 직접 GET /arena/:id 재개: POST /arena/start 0건!
    mode.scenario = 'resume_incomplete';
    mode.arenaStartCalls = 0;
    mode.arenaStepCalls = 0;
    mode.candidatePostCalls = 0;
    const r1Opts = makeOpts('r1.json');
    mkdirSync(path.dirname(r1Opts.reportPath), { recursive: true });
    writeFileSync(
      r1Opts.reportPath,
      JSON.stringify({
        weekKey: '2026-W49',
        datasetId: 'synthetic-regime-benchmark',
        arenaId: 'arena-existing-ready',
        status: 'IN_PROGRESS',
      }),
      'utf8',
    );
    const resumed = await runResearchAutopilot(r1Opts);
    assert.equal(resumed.status, 'COMPLETED');
    assert.equal(resumed.arenaId, 'arena-existing-ready');
    assert.equal(resumed.arenaReused, true);
    assert.equal(mode.arenaStartCalls, 0, '체크포인트 미완료 Arena가 있으면 신규 arena/start를 호출해서는 안 됩니다.');
    assert.equal(mode.arenaStepCalls, 1);

    // 2. Arena cancelled → ARENA_CANCELLED(exit 1), 후보 POST 0건
    mode.scenario = 'cancelled';
    mode.arenaStartCalls = 0;
    mode.arenaStepCalls = 0;
    mode.candidatePostCalls = 0;
    const cancelled = await runResearchAutopilot(makeOpts('r2.json'));
    assert.equal(cancelled.status, 'ARENA_CANCELLED');
    assert.equal(cancelled.exitCode, 1);
    assert.equal(mode.candidatePostCalls, 0, 'Arena cancelled 시 후보를 등록해서는 안 됩니다.');

    // 3. Arena step 상한(50회) 도달 미완료 → ARENA_INCOMPLETE_STEP_LIMIT(exit 1), 후보 POST 0건
    mode.scenario = 'step_limit';
    mode.arenaStartCalls = 0;
    mode.arenaStepCalls = 0;
    mode.candidatePostCalls = 0;
    const stepLimited = await runResearchAutopilot(makeOpts('r3.json'));
    assert.equal(stepLimited.status, 'ARENA_INCOMPLETE_STEP_LIMIT');
    assert.equal(stepLimited.exitCode, 1);
    assert.equal(mode.arenaStepCalls, 50);
    assert.equal(mode.candidatePostCalls, 0, 'Arena 스텝 상한 미완료 시 후보를 등록해서는 안 됩니다.');

    // 4. 409 non-REVISION_CONFLICT → 재시도 0회 + 원자 실패 리포트 기록
    mode.scenario = 'conflict_other';
    mode.arenaStartCalls = 0;
    mode.arenaStepCalls = 0;
    mode.candidatePostCalls = 0;
    const conflictOpts = makeOpts('r4.json');
    const conflicted = await runResearchAutopilot(conflictOpts);
    assert.equal(conflicted.status, 'FAILED');
    assert.equal(conflicted.errorCode, 'INVALID_ARENA_STATE');
    assert.equal(conflicted.exitCode, 1);
    assert.equal(mode.arenaStepCalls, 1, 'REVISION_CONFLICT 외 409는 재시도해서는 안 됩니다.');
    assert.equal(existsSync(conflictOpts.reportPath), true);

    // 5. arena/start 500 오류 → 예외로 크래시하지 않고 원자 실패 리포트 저장
    mode.scenario = 'start_error';
    const errOpts = makeOpts('r5.json');
    const startErr = await runResearchAutopilot(errOpts);
    assert.equal(startErr.status, 'FAILED');
    assert.equal(startErr.errorCode, 'ARENA_INIT_CRASH');
    assert.equal(startErr.exitCode, 1);
    assert.equal(existsSync(errOpts.reportPath), true);
    const savedErr = JSON.parse(readFileSync(errOpts.reportPath, 'utf8')) as { status: string; errorCode: string };
    assert.equal(savedErr.status, 'FAILED');
    assert.equal(savedErr.errorCode, 'ARENA_INIT_CRASH');
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[Major 2/M1 회귀] Opus 5.5 재현 케이스(standard --max-trials 45)에서 단계 간 차단으로 실제 시행 증가가 45 이하로 보장된다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-budget-repro-'));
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
        'standard',
        '--week-key',
        '2027-W11',
        '--max-trials',
        '45',
        '--base-url',
        `http://127.0.0.1:${port}`,
      ],
      { cwd: tmp },
    );

    const report = await runResearchAutopilot({ ...opts, pollIntervalMs: 120 });
    assert.equal(report.status, 'COMPLETED', `실행 실패: ${report.detail}`);
    assert.equal(report.exitCode, 0);
    assert.equal(report.step2SkippedReason, 'TRIAL_BUDGET_REMAINING_INSUFFICIENT');
    assert.equal(report.runIds.guardrailInduction, null, '잔여 예산 부족 시 Step 2가 실행되어서는 안 됩니다.');
    assert.ok(report.runIds.evolution?.startsWith('run-'));
    assert.ok(report.actualTrialsDelta !== null && report.actualTrialsDelta <= 45, `실제 시행 증가(${report.actualTrialsDelta})가 --max-trials(45)를 초과했습니다.`);
    assert.ok(report.arenaId?.startsWith('arena-'));
  } finally {
    await closeServer(server);
    await mount.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('격리 실연구 라우터 통합: synthetic quick 1회 완주 → 주간 재실행 시 아레나·후보 중복 생성 0건 + 원자 리포트 저장 + Node 24 직접 실행 호환', async () => {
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
        '--register-candidates',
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
    assert.ok(first.candidateRegistered && first.candidateRegistered.reused === false);
    assert.ok((first.nCumulativeAfter ?? 0) > (first.nCumulativeBefore ?? 0));
    assert.ok((first.actualTrialsDelta ?? 0) <= opts.maxTrials);

    const arenasAfterFirst = mount.getService().store.listArenaSessions({ limit: 50 });
    assert.equal(arenasAfterFirst.length, 1);
    const candsAfterFirst = mount.getService().store.listCandidates({ limit: 50 });
    assert.equal(candsAfterFirst.length, 1);

    // 2회차 동일 주차 재실행 → 1·2단계 멱등 replay + 아레나·후보 중복 생성 0건 + nCumulative 증가 0건
    const second = await runResearchAutopilot({ ...opts, pollIntervalMs: 120 });
    assert.equal(second.status, 'COMPLETED', `2회차 실패: ${second.detail}`);
    assert.equal(second.exitCode, 0);
    assert.equal(second.runIds.evolution, first.runIds.evolution);
    assert.equal(second.runIds.guardrailInduction, first.runIds.guardrailInduction);
    assert.equal(second.arenaId, first.arenaId);
    assert.equal(second.arenaReused, true);
    assert.equal(second.finalLedgerHash, first.finalLedgerHash);
    assert.equal(second.nCumulativeAfter, first.nCumulativeAfter);
    assert.ok(second.candidateRegistered && second.candidateRegistered.reused === true);

    assert.equal(mount.getService().store.listArenaSessions({ limit: 50 }).length, 1);
    assert.equal(mount.getService().store.listCandidates({ limit: 50 }).length, 1, '동일 (runId, genomeId) 후보가 중복 등록되어서는 안 됩니다.');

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

test('[R2 Astra M1+M3+M4 · Opus m2~m5] 커널 뮤텍스 3동시 stale 경합 직렬화 · --dry-run 관측 0일 투명 미저장 · 수동 paused 비침범 · 409 POST 직전 기한 차단 · 100건 밖 후보 체크포인트 중복 차단', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-r2-'));
  const observedDaysRef = { days: 0 };
  const delayOverviewMsRef = { ms: 0 };
  const scenarioRef = {
    mode: 'concurrency' as 'concurrency' | 'manual_paused' | 'retry_409_timeout' | 'cand_checkpoint',
    arenaStartCalls: 0,
    manualPausedStepped: false,
    retryStepPostCount: 0,
    candidatePostCalls: 0,
  };

  const genomes = [
    { genomeId: 'g-1', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.9 } },
    { genomeId: 'g-2', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.5 } },
  ];

  const mockServer = createServer(async (req, res) => {
    const url = req.url ?? '/';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url === '/api/research/overview') {
      if (delayOverviewMsRef.ms > 0) {
        await new Promise(r => setTimeout(r, delayOverviewMsRef.ms));
      }
      send(200, {
        counts: { genomes: 2, seeds: 2, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 5, arenaSessions: 1, candidates: 0 },
        nCumulative: 5,
        riskHalted: false,
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
          { id: 'observed-daily-local', label: 'Obs', datasetKind: 'observed_daily_adjusted', available: observedDaysRef.days > 0, promotable: false, tradingDays: observedDaysRef.days, assetCount: 4, datasetSha: null, sufficiencyStatus: 'INSUFFICIENT_DATA' },
        ],
        recentRuns: [],
        topGenomes: genomes,
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/datasets') {
      send(200, {
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
          { id: 'observed-daily-local', label: 'Obs', datasetKind: 'observed_daily_adjusted', available: observedDaysRef.days > 0, promotable: false, tradingDays: observedDaysRef.days, assetCount: 4, datasetSha: null, sufficiencyStatus: 'INSUFFICIENT_DATA' },
        ],
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/runs') {
      send(200, {
        replayed: true,
        run: {
          id: 'run-r2-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-1', championScore: 0.9, championDeterministicHash: 'h1' },
          summary: { status: 'ok', championGenomeId: 'g-1', championHash: 'h1', championScore: 0.9, championHoldoutScore: 0.8, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/runs/run-r2-s1') {
      send(200, {
        run: {
          id: 'run-r2-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-1', championScore: 0.9, championDeterministicHash: 'h1' },
          summary: { status: 'ok', championGenomeId: 'g-1', championHash: 'h1', championScore: 0.9, championHoldoutScore: 0.8, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/genomes/g-1') {
      send(200, { genome: genomes[0] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/genomes')) {
      send(200, { genomes });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/ablation/')) {
      send(200, { genomeId: 'g-1', ablation: {}, guardrailEvidence: [] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/candidates')) {
      // 100건 밖 시뮬레이션: 목록은 비어있지만 체크포인트 registeredCandidates가 중복을 막아야 함
      send(200, { candidates: [] });
      return;
    }
    if (req.method === 'POST' && url.includes('/candidates')) {
      scenarioRef.candidatePostCalls += 1;
      send(200, { candidate: { id: 'cand-new', runId: 'run-r2-s1', genomeId: 'g-1', eligible: false, primaryReason: 'SYNTHETIC_NOT_PROMOTABLE' } });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/arena?')) {
      if (scenarioRef.mode === 'manual_paused') {
        send(200, {
          sessions: [
            {
              id: 'arena-manual-paused',
              datasetId: 'synthetic-regime-benchmark',
              state: 'paused',
              revision: 2,
              tapeCursor: 120,
              totalBars: 500,
              finalLedgerHash: null,
              genomeIds: ['g-1', 'g-2'],
              standings: [],
              createdAt: '2026-12-03T01:00:00.000Z',
              updatedAt: '2026-12-03T01:00:00.000Z',
            },
          ],
        });
        return;
      }
      if (scenarioRef.mode === 'cand_checkpoint') {
        send(200, {
          sessions: [
            {
              id: 'arena-done-1',
              datasetId: 'synthetic-regime-benchmark',
              state: 'completed',
              revision: 2,
              tapeCursor: 500,
              totalBars: 500,
              finalLedgerHash: 'b'.repeat(64),
              genomeIds: ['g-1', 'g-2'],
              standings: [{ rank: 1, genomeId: 'g-1', totalScore: 0.9, totalReturnPct: 20, maxDrawdown: 0.04, sharpe: 1.6 }],
              createdAt: '2026-12-03T01:00:00.000Z',
              updatedAt: '2026-12-03T01:02:00.000Z',
            },
          ],
        });
        return;
      }
      send(200, { sessions: [] });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/arena/arena-409') {
      // 두 번째 GET 완료 시점에 전체 timeout(500ms)을 확실히 초과하도록 지연 (단일 요청 타임아웃 1000ms 미만)
      await new Promise(r => setTimeout(r, 560));
      send(200, {
        arena: {
          id: 'arena-409',
          datasetId: 'synthetic-regime-benchmark',
          state: 'ready',
          revision: 2,
          tapeCursor: 0,
          totalBars: 500,
          finalLedgerHash: null,
          genomeIds: ['g-1', 'g-2'],
          standings: [],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/start') {
      scenarioRef.arenaStartCalls += 1;
      const arenaId = scenarioRef.mode === 'retry_409_timeout' ? 'arena-409' : 'arena-auto-new';
      send(200, {
        arena: {
          id: arenaId,
          datasetId: 'synthetic-regime-benchmark',
          state: 'ready',
          revision: 1,
          tapeCursor: 0,
          totalBars: 500,
          finalLedgerHash: null,
          genomeIds: ['g-1', 'g-2'],
          standings: [],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:00:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/arena-manual-paused/step') {
      scenarioRef.manualPausedStepped = true;
      send(500, { code: 'SHOULD_NOT_HIJACK_MANUAL', error: '수동 paused 아레나 침범 금지' });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/arena-auto-new/step') {
      send(200, {
        arena: {
          id: 'arena-auto-new',
          datasetId: 'synthetic-regime-benchmark',
          state: 'completed',
          revision: 2,
          tapeCursor: 500,
          totalBars: 500,
          finalLedgerHash: 'c'.repeat(64),
          genomeIds: ['g-1', 'g-2'],
          standings: [{ rank: 1, genomeId: 'g-1', totalScore: 0.9, totalReturnPct: 20, maxDrawdown: 0.04, sharpe: 1.6 }],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:02:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/arena-409/step') {
      scenarioRef.retryStepPostCount += 1;
      send(409, { code: 'REVISION_CONFLICT', error: 'revision 충돌' });
      return;
    }
    send(404, { code: 'NOT_FOUND', error: `unexpected ${req.method} ${url}` });
  });

  const port = await listenEphemeral(mockServer);
  try {
    // 1. [Astra M3] --dry-run + 관측 0일 → reportWritten=false, 디스크 파일 미생성, 투명 고지 포함, "저장합니다" 문구 금지
    observedDaysRef.days = 0;
    const dryZeroOpts = parseAutopilotArgs(
      ['--dataset', 'auto', '--dry-run', '--report-path', '.local/dry-zero.json', '--base-url', `http://127.0.0.1:${port}`],
      { cwd: tmp },
    );
    const dryZero = await runResearchAutopilot(dryZeroOpts);
    assert.equal(dryZero.status, 'SKIPPED_OBSERVED_INSUFFICIENT');
    assert.equal(dryZero.reportWritten, false);
    assert.equal(existsSync(dryZeroOpts.reportPath), false, '--dry-run에서는 리포트 파일이 생성되어서는 안 됩니다.');
    assert.ok(dryZero.notes.some(n => n.includes('만료 고아 lease') && n.includes('기록하지 않습니다')));
    assert.equal(dryZero.detail.includes('저장합니다'), false, '--dry-run 미저장 시 저장 문구를 출력해서는 안 됩니다.');

    // 2. [Astra M1] stale(죽은 PID) .lock 파일 존재 상태에서 3개 동시 호출 → 정확히 1건 획득·성공, 2건 SKIPPED_LOCK_HELD
    delayOverviewMsRef.ms = 120;
    const lockPath = path.join(tmp, '.local', 'race-test.lock');
    mkdirSync(path.dirname(lockPath), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999_999_992, token: 'dead-stale', startedAt: '2020-01-01T00:00:00.000Z', expiresAt: '2020-01-01T00:01:00.000Z', weekKey: '2020-W01', timeoutMs: 1_000 }),
      'utf8',
    );
    const makeRaceOpts = (idx: number) =>
      parseAutopilotArgs(
        [
          '--dataset',
          'synthetic-regime-benchmark',
          '--max-trials',
          '3', // 락 획득 직후 사전 예산 차단으로 깔끔 종료
          '--lock-path',
          '.local/race-test.lock',
          '--report-path',
          `.local/race-${idx}.json`,
          '--base-url',
          `http://127.0.0.1:${port}`,
        ],
        { cwd: tmp },
      );
    const raceResults = await Promise.all([
      runResearchAutopilot(makeRaceOpts(1)),
      runResearchAutopilot(makeRaceOpts(2)),
      runResearchAutopilot(makeRaceOpts(3)),
    ]);
    delayOverviewMsRef.ms = 0;
    const winners = raceResults.filter(r => r.status === 'SKIPPED_TRIAL_BUDGET_EXCEEDED');
    const lockHeld = raceResults.filter(r => r.status === 'SKIPPED_LOCK_HELD');
    assert.equal(winners.length, 1, `3개 동시 stale 경합에서 정확히 1건만 락을 획득해야 합니다(결과: ${raceResults.map(r => r.status).join(', ')})`);
    assert.equal(lockHeld.length, 2, '나머지 2건은 모두 SKIPPED_LOCK_HELD여야 합니다.');
    assert.equal(existsSync(lockPath), false, '승자 종료 후 락 파일이 깔끔히 해제되어야 합니다.');

    // 3. [Opus m2] 수동 paused Arena(체크포인트 미등록)를 가로채지 않고 자체 신규 Arena 실행
    scenarioRef.mode = 'manual_paused';
    scenarioRef.arenaStartCalls = 0;
    scenarioRef.manualPausedStepped = false;
    const manualRes = await runResearchAutopilot(
      parseAutopilotArgs(
        [
          '--dataset',
          'synthetic-regime-benchmark',
          '--budget',
          'quick',
          '--max-trials',
          '10',
          '--week-key',
          '2026-W49',
          '--report-path',
          '.local/manual-paused.json',
          '--base-url',
          `http://127.0.0.1:${port}`,
        ],
        { cwd: tmp },
      ),
    );
    assert.equal(manualRes.status, 'COMPLETED');
    assert.equal(manualRes.arenaId, 'arena-auto-new');
    assert.equal(scenarioRef.manualPausedStepped, false, '체크포인트에 없는 수동 paused Arena를 절대 step해서는 안 됩니다.');
    assert.equal(scenarioRef.arenaStartCalls, 1);

    // 4. [Astra M4] 409 REVISION_CONFLICT 후 2개 GET 완료 시점에 마감 초과 시 재시도 POST 0건 + TIMEOUT_LEFT_RUNNING
    scenarioRef.mode = 'retry_409_timeout';
    scenarioRef.retryStepPostCount = 0;
    const timeout409Res = await runResearchAutopilot(
      parseAutopilotArgs(
        [
          '--dataset',
          'synthetic-regime-benchmark',
          '--budget',
          'quick',
          '--max-trials',
          '10',
          '--week-key',
          '2026-W49',
          '--timeout-ms',
          '500',
          '--report-path',
          '.local/retry-409-timeout.json',
          '--base-url',
          `http://127.0.0.1:${port}`,
        ],
        { cwd: tmp },
      ),
    );
    assert.equal(timeout409Res.status, 'TIMEOUT_LEFT_RUNNING');
    assert.equal(timeout409Res.exitCode, 124);
    assert.equal(scenarioRef.retryStepPostCount, 1, '409 재조회 직후 마감 초과 시 재시도 POST가 발생해서는 안 됩니다.');

    // 5. [Astra M4] 체크포인트 registeredCandidates로 100건 밖 후보 중복 POST 차단
    scenarioRef.mode = 'cand_checkpoint';
    scenarioRef.candidatePostCalls = 0;
    const candCkptOpts = parseAutopilotArgs(
      [
        '--dataset',
        'synthetic-regime-benchmark',
        '--budget',
        'quick',
        '--max-trials',
        '10',
        '--week-key',
        '2026-W49',
        '--register-candidates',
        '--report-path',
        '.local/cand-ckpt.json',
        '--base-url',
        `http://127.0.0.1:${port}`,
      ],
      { cwd: tmp },
    );
    writeFileSync(
      candCkptOpts.reportPath,
      JSON.stringify({
        weekKey: '2026-W49',
        datasetId: 'synthetic-regime-benchmark',
        registeredCandidates: [
          { runId: 'run-r2-s1', genomeId: 'g-1', candidateId: 'cand-prev-101', eligible: false, primaryReason: 'SYNTHETIC_NOT_PROMOTABLE' },
        ],
      }),
      'utf8',
    );
    const candCkptRes = await runResearchAutopilot(candCkptOpts);
    assert.equal(candCkptRes.status, 'COMPLETED');
    assert.equal(scenarioRef.candidatePostCalls, 0, '체크포인트에 이미 등록된 (runId, genomeId) 후보를 중복 POST해서는 안 됩니다.');
    assert.equal(candCkptRes.candidateRegistered?.id, 'cand-prev-101');
    assert.equal(candCkptRes.candidateRegistered?.reused, true);
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R3 Astra M4-a/M4-b 회귀 1] SERVER_UNAVAILABLE · ACTIVE_RUN_EXISTS · RISK_HALTED 조기 스킵 후에도 campaignCheckpoints(arenaId·registeredCandidates)가 영구 보존되고 정상 재개 시 기존 Arena 재개 및 후보 중복 POST 0건이다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-m4a-'));
  const serverState = {
    activeRuns: 1,
    riskHalted: false,
    arenaState: 'paused' as 'paused' | 'completed',
    arenaStartCalls: 0,
    arenaStepCalls: 0,
    candidatePostCalls: 0,
  };

  const genomes = [
    { genomeId: 'g-1', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.9 } },
    { genomeId: 'g-2', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.5 } },
  ];

  const mockServer = createServer((req, res) => {
    const url = req.url ?? '/';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url === '/api/research/overview') {
      send(200, {
        counts: { genomes: 2, seeds: 2, runs: 1, activeRuns: serverState.activeRuns, completedRuns: 1, trialsCumulative: 5, arenaSessions: 1, candidates: 0 },
        nCumulative: 5,
        riskHalted: serverState.riskHalted,
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
        ],
        recentRuns: [],
        topGenomes: genomes,
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/datasets') {
      send(200, {
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
        ],
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/runs') {
      send(200, {
        replayed: true,
        run: {
          id: 'run-m4a-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-1', championScore: 0.9, championDeterministicHash: 'h1' },
          summary: { status: 'ok', championGenomeId: 'g-1', championHash: 'h1', championScore: 0.9, championHoldoutScore: 0.8, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/runs/run-m4a-s1') {
      send(200, {
        run: {
          id: 'run-m4a-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-1', championScore: 0.9, championDeterministicHash: 'h1' },
          summary: { status: 'ok', championGenomeId: 'g-1', championHash: 'h1', championScore: 0.9, championHoldoutScore: 0.8, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/genomes/g-1') {
      send(200, { genome: genomes[0] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/genomes')) {
      send(200, { genomes });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/ablation/')) {
      send(200, { genomeId: 'g-1', ablation: {}, guardrailEvidence: [] });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/arena/arena-ckpt-keep') {
      send(200, {
        arena: {
          id: 'arena-ckpt-keep',
          datasetId: 'synthetic-regime-benchmark',
          state: serverState.arenaState,
          revision: 2,
          tapeCursor: serverState.arenaState === 'completed' ? 500 : 120,
          totalBars: 500,
          finalLedgerHash: serverState.arenaState === 'completed' ? 'd'.repeat(64) : null,
          genomeIds: ['g-1', 'g-2'],
          standings: [{ rank: 1, genomeId: 'g-1', totalScore: 0.91, totalReturnPct: 22, maxDrawdown: 0.04, sharpe: 1.7 }],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:02:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/arena-ckpt-keep/step') {
      serverState.arenaStepCalls += 1;
      serverState.arenaState = 'completed';
      send(200, {
        arena: {
          id: 'arena-ckpt-keep',
          datasetId: 'synthetic-regime-benchmark',
          state: 'completed',
          revision: 3,
          tapeCursor: 500,
          totalBars: 500,
          finalLedgerHash: 'd'.repeat(64),
          genomeIds: ['g-1', 'g-2'],
          standings: [{ rank: 1, genomeId: 'g-1', totalScore: 0.91, totalReturnPct: 22, maxDrawdown: 0.04, sharpe: 1.7 }],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:03:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/start') {
      serverState.arenaStartCalls += 1;
      send(500, { code: 'UNEXPECTED_ARENA_START', error: '기존 체크포인트 아레나를 버리고 새로 시작해서는 안 됩니다.' });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/candidates')) {
      send(200, { candidates: [] });
      return;
    }
    if (req.method === 'POST' && url.includes('/candidates')) {
      serverState.candidatePostCalls += 1;
      send(500, { code: 'UNEXPECTED_DUPLICATE_CAND', error: '체크포인트 후보 중복 POST 금지' });
      return;
    }
    send(404, { code: 'NOT_FOUND', error: `unexpected ${req.method} ${url}` });
  });

  // 닫힌 임시 포트를 하나 확보해 SERVER_UNAVAILABLE 테스트에 사용
  const deadSrv = createServer();
  const deadPort = await listenEphemeral(deadSrv);
  await closeServer(deadSrv);

  const livePort = await listenEphemeral(mockServer);
  const ckptKey = '2026-W49::synthetic-regime-benchmark';
  try {
    const reportRel = '.local/m4a-preserve.json';
    const reportAbs = path.join(tmp, reportRel);
    mkdirSync(path.dirname(reportAbs), { recursive: true });
    writeFileSync(
      reportAbs,
      JSON.stringify({
        weekKey: '2026-W49',
        datasetId: 'synthetic-regime-benchmark',
        arenaId: 'arena-ckpt-keep',
        arenaGenomeIds: ['g-1', 'g-2'],
        registeredCandidates: [
          { runId: 'run-m4a-s1', genomeId: 'g-1', candidateId: 'cand-ckpt-999', eligible: false, primaryReason: 'SYNTHETIC_NOT_PROMOTABLE' },
        ],
      }),
      'utf8',
    );

    const makeOpts = (port: number) =>
      parseAutopilotArgs(
        [
          '--dataset',
          'synthetic-regime-benchmark',
          '--budget',
          'quick',
          '--max-trials',
          '10',
          '--week-key',
          '2026-W49',
          '--register-candidates',
          '--report-path',
          reportRel,
          '--base-url',
          `http://127.0.0.1:${port}`,
        ],
        { cwd: tmp },
      );

    const assertCheckpointPreservedOnDisk = (stepLabel: string) => {
      const disk = JSON.parse(readFileSync(reportAbs, 'utf8')) as {
        campaignCheckpoints?: Record<string, { arenaId: string | null; registeredCandidates: Array<{ candidateId: string }> }>;
      };
      const entry = disk.campaignCheckpoints?.[ckptKey];
      assert.ok(entry, `${stepLabel}: campaignCheckpoints['${ckptKey}']가 소실되었습니다.`);
      assert.equal(entry.arenaId, 'arena-ckpt-keep', `${stepLabel}: arenaId가 소실되었습니다.`);
      assert.equal(entry.registeredCandidates[0]?.candidateId, 'cand-ckpt-999', `${stepLabel}: registeredCandidates가 소실되었습니다.`);
    };

    // ① SERVER_UNAVAILABLE 조기 반환 후 보존 검증
    const rUnavail = await runResearchAutopilot(makeOpts(deadPort));
    assert.equal(rUnavail.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(rUnavail.exitCode, 75);
    assertCheckpointPreservedOnDisk('SERVER_UNAVAILABLE');

    // ② ACTIVE_RUN_EXISTS 조기 반환 후 보존 검증
    serverState.activeRuns = 1;
    serverState.riskHalted = false;
    const rActive = await runResearchAutopilot(makeOpts(livePort));
    assert.equal(rActive.status, 'SKIPPED_ACTIVE_RUN_EXISTS');
    assertCheckpointPreservedOnDisk('ACTIVE_RUN_EXISTS');

    // ③ RISK_HALTED 조기 반환 후 보존 검증
    serverState.activeRuns = 0;
    serverState.riskHalted = true;
    const rHalt = await runResearchAutopilot(makeOpts(livePort));
    assert.equal(rHalt.status, 'SKIPPED_RISK_HALTED');
    assertCheckpointPreservedOnDisk('RISK_HALTED');

    // ④ 정상 재개 실행 → 기존 arena-ckpt-keep 재개·완료 + 새 arena/start 0건 + 후보 중복 POST 0건
    serverState.activeRuns = 0;
    serverState.riskHalted = false;
    const rResumed = await runResearchAutopilot(makeOpts(livePort));
    assert.equal(rResumed.status, 'COMPLETED', `재개 실패: ${rResumed.detail}`);
    assert.equal(rResumed.arenaId, 'arena-ckpt-keep');
    assert.equal(rResumed.arenaReused, true);
    assert.equal(serverState.arenaStartCalls, 0);
    assert.equal(serverState.arenaStepCalls, 1);
    assert.equal(serverState.candidatePostCalls, 0);
    assert.equal(rResumed.candidateRegistered?.id, 'cand-ckpt-999');
    assert.equal(rResumed.candidateRegistered?.reused, true);
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R3 Astra M4-b 회귀 2] 상위 게놈 목록 변동으로 참가자 조합이 달라져도 체크포인트 Arena(paused/completed)를 고정 채택해 POST /arena/start 0건으로 재개·재사용한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-m4b-'));
  const state = {
    arenaState: 'paused' as 'paused' | 'completed',
    arenaStartCalls: 0,
    arenaStepCalls: 0,
  };

  // 서버 카탈로그가 기존 체크포인트 게놈(['g-old-a', 'g-old-b'])과 완전히 다른 신규 상위 게놈으로 변경된 상황
  const driftedGenomes = [
    { genomeId: 'g-new-x', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.99 } },
    { genomeId: 'g-new-y', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.95 } },
    { genomeId: 'g-new-z', family: 'single_rule', unconstrained: true, genome: { risk: { unconstrained: true, rules: [] } }, latestMetrics: { totalScore: 0.92 } },
  ];

  const mockServer = createServer((req, res) => {
    const url = req.url ?? '/';
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && url === '/api/research/overview') {
      send(200, {
        counts: { genomes: 3, seeds: 2, runs: 1, activeRuns: 0, completedRuns: 1, trialsCumulative: 5, arenaSessions: 1, candidates: 0 },
        nCumulative: 5,
        riskHalted: false,
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
        ],
        recentRuns: [],
        topGenomes: driftedGenomes,
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/datasets') {
      send(200, {
        datasets: [
          { id: 'synthetic-regime-benchmark', label: 'Synth', datasetKind: 'synthetic_regime_benchmark', available: true, promotable: false, tradingDays: 500, assetCount: 6, datasetSha: 'abc', sufficiencyStatus: 'SYNTHETIC_BENCHMARK' },
        ],
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/runs') {
      send(200, {
        replayed: true,
        run: {
          id: 'run-m4b-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-new-x', championScore: 0.99, championDeterministicHash: 'hx' },
          summary: { status: 'ok', championGenomeId: 'g-new-x', championHash: 'hx', championScore: 0.99, championHoldoutScore: 0.9, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/runs/run-m4b-s1') {
      send(200, {
        run: {
          id: 'run-m4b-s1',
          idempotencyKey: 'autopilot-2026-W49-synth-s1-evo-quick',
          state: 'completed',
          revision: 2,
          datasetId: 'synthetic-regime-benchmark',
          seed: 's1',
          mode: 'evolution',
          budgetPreset: 'quick',
          progress: { completedIterations: 4, totalIterations: 4, championGenomeId: 'g-new-x', championScore: 0.99, championDeterministicHash: 'hx' },
          summary: { status: 'ok', championGenomeId: 'g-new-x', championHash: 'hx', championScore: 0.99, championHoldoutScore: 0.9, nCumulative: 5 },
          errorCode: null,
          createdAt: '2026-12-03T00:00:00.000Z',
          updatedAt: '2026-12-03T00:01:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/genomes/g-new-x') {
      send(200, { genome: driftedGenomes[0] });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/genomes')) {
      send(200, { genomes: driftedGenomes });
      return;
    }
    if (req.method === 'GET' && url.startsWith('/api/research/ablation/')) {
      send(200, { genomeId: 'g-new-x', ablation: {}, guardrailEvidence: [] });
      return;
    }
    if (req.method === 'GET' && url === '/api/research/arena/arena-pinned-1') {
      send(200, {
        arena: {
          id: 'arena-pinned-1',
          datasetId: 'synthetic-regime-benchmark',
          state: state.arenaState,
          revision: state.arenaState === 'completed' ? 3 : 2,
          tapeCursor: state.arenaState === 'completed' ? 500 : 200,
          totalBars: 500,
          finalLedgerHash: state.arenaState === 'completed' ? 'e'.repeat(64) : null,
          genomeIds: ['g-old-a', 'g-old-b'], // 현재 driftedGenomes와 완전히 다름!
          standings: [{ rank: 1, genomeId: 'g-old-a', totalScore: 0.88, totalReturnPct: 19, maxDrawdown: 0.05, sharpe: 1.4 }],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:02:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/arena-pinned-1/step') {
      state.arenaStepCalls += 1;
      state.arenaState = 'completed';
      send(200, {
        arena: {
          id: 'arena-pinned-1',
          datasetId: 'synthetic-regime-benchmark',
          state: 'completed',
          revision: 3,
          tapeCursor: 500,
          totalBars: 500,
          finalLedgerHash: 'e'.repeat(64),
          genomeIds: ['g-old-a', 'g-old-b'],
          standings: [{ rank: 1, genomeId: 'g-old-a', totalScore: 0.88, totalReturnPct: 19, maxDrawdown: 0.05, sharpe: 1.4 }],
          createdAt: '2026-12-03T01:00:00.000Z',
          updatedAt: '2026-12-03T01:03:00.000Z',
        },
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/research/arena/start') {
      state.arenaStartCalls += 1;
      send(500, { code: 'UNEXPECTED_START', error: '참가자 변동으로 체크포인트 Arena를 버려서는 안 됩니다.' });
      return;
    }
    send(404, { code: 'NOT_FOUND', error: `unexpected ${req.method} ${url}` });
  });

  const port = await listenEphemeral(mockServer);
  try {
    const reportRel = '.local/m4b-pinned.json';
    const reportAbs = path.join(tmp, reportRel);
    mkdirSync(path.dirname(reportAbs), { recursive: true });
    writeFileSync(
      reportAbs,
      JSON.stringify({
        campaignCheckpoints: {
          '2026-W49::synthetic-regime-benchmark': {
            weekKey: '2026-W49',
            datasetId: 'synthetic-regime-benchmark',
            arenaId: 'arena-pinned-1',
            arenaGenomeIds: ['g-old-a', 'g-old-b'],
            runIds: { evolution: 'run-m4b-s1', guardrailInduction: null },
            registeredCandidates: [],
            updatedAt: '2026-12-03T01:00:00.000Z',
          },
        },
      }),
      'utf8',
    );

    const opts = parseAutopilotArgs(
      [
        '--dataset',
        'synthetic-regime-benchmark',
        '--budget',
        'quick',
        '--max-trials',
        '10',
        '--week-key',
        '2026-W49',
        '--report-path',
        reportRel,
        '--base-url',
        `http://127.0.0.1:${port}`,
      ],
      { cwd: tmp },
    );

    // 1. paused 상태 체크포인트 Arena → 참가자 목록이 완전히 달라져도 새 arena/start 0건으로 재개·완료
    const first = await runResearchAutopilot(opts);
    assert.equal(first.status, 'COMPLETED', `재개 실패: ${first.detail}`);
    assert.equal(first.arenaId, 'arena-pinned-1');
    assert.deepEqual(first.arenaGenomeIds, ['g-old-a', 'g-old-b']);
    assert.equal(first.arenaReused, true);
    assert.equal(state.arenaStartCalls, 0);
    assert.equal(state.arenaStepCalls, 1);

    // 2. completed 상태 체크포인트 Arena 재실행 → 참가자 목록이 달라도 새 arena/start 0건 · step 0건으로 즉시 재사용
    const second = await runResearchAutopilot(opts);
    assert.equal(second.status, 'COMPLETED', `재사용 실패: ${second.detail}`);
    assert.equal(second.arenaId, 'arena-pinned-1');
    assert.equal(second.arenaReused, true);
    assert.equal(state.arenaStartCalls, 0);
    assert.equal(state.arenaStepCalls, 1);
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R4 Astra 회귀] 기존 리포트 손상 JSON 또는 비-ENOENT 읽기 오류(EIO/EACCES) 시 원본 파일 무훼손 · FAILED_CHECKPOINT_READ · reportWritten=false · exitCode=1 · 락 정상 해제를 검증한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'autopilot-r4-ckpt-read-'));
  let serverHitCount = 0;
  const mockServer = createServer((_req, res) => {
    serverHitCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  const port = await listenEphemeral(mockServer);
  try {
    const reportRel = '.local/corrupt-report.json';
    const reportAbs = path.join(tmp, reportRel);
    const lockRel = '.local/r4-read.lock';
    const lockAbs = path.join(tmp, lockRel);
    mkdirSync(path.dirname(reportAbs), { recursive: true });

    // ① 손상된 JSON(파싱 오류) → 원본 1바이트도 덮어쓰지 않음 + FAILED_CHECKPOINT_READ + 락 해제 + 네트워크 호출 0건
    const corruptRaw = '{ "campaignCheckpoints": { "broken": [';
    writeFileSync(reportAbs, corruptRaw, 'utf8');

    const baseOpts = parseAutopilotArgs(
      [
        '--dataset',
        'synthetic-regime-benchmark',
        '--budget',
        'quick',
        '--report-path',
        reportRel,
        '--lock-path',
        lockRel,
        '--base-url',
        `http://127.0.0.1:${port}`,
      ],
      { cwd: tmp },
    );

    const corruptRes = await runResearchAutopilot(baseOpts);
    assert.equal(corruptRes.status, 'FAILED_CHECKPOINT_READ');
    assert.equal(corruptRes.reportWritten, false);
    assert.equal(corruptRes.exitCode, 1);
    assert.equal(corruptRes.errorCode, 'CHECKPOINT_JSON_PARSE_ERROR');
    assert.equal(readFileSync(reportAbs, 'utf8'), corruptRaw, '손상된 원본 리포트가 1바이트라도 덮어쓰여서는 안 됩니다.');
    assert.equal(existsSync(lockAbs), false, 'FAILED_CHECKPOINT_READ 이후에도 락은 정상 해제되어야 합니다.');
    assert.equal(serverHitCount, 0, '체크포인트 읽기 실패 시 연구 서버에 요청을 보내서는 안 됩니다.');

    // ② 비-ENOENT 파일 읽기 오류(EIO 주입) → 동일하게 원본 무훼손 + FAILED_CHECKPOINT_READ + reportWritten=false + exitCode=1 + 락 해제
    const validRaw = JSON.stringify({ weekKey: '2026-W49', datasetId: 'synthetic-regime-benchmark', arenaId: 'arena-intact' });
    writeFileSync(reportAbs, validRaw, 'utf8');

    const eioRes = await runResearchAutopilot({
      ...baseOpts,
      readReportFile: async () => {
        const err = Object.assign(new Error('simulated I/O error'), { code: 'EIO' });
        throw err;
      },
    });
    assert.equal(eioRes.status, 'FAILED_CHECKPOINT_READ');
    assert.equal(eioRes.reportWritten, false);
    assert.equal(eioRes.exitCode, 1);
    assert.equal(eioRes.errorCode, 'EIO');
    assert.equal(readFileSync(reportAbs, 'utf8'), validRaw, 'EIO 읽기 실패 시 기존 리포트가 덮어쓰여서는 안 됩니다.');
    assert.equal(existsSync(lockAbs), false, 'EIO 실패 이후에도 락은 정상 해제되어야 합니다.');
    assert.equal(serverHitCount, 0);
  } finally {
    await closeServer(mockServer);
    rmSync(tmp, { recursive: true, force: true });
  }
});
