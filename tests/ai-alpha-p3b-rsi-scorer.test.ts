/**
 * AI Alpha Factory PR-3B `bwrap` RSI 채점기(`rsi/eval/ai-scorer.mjs`) 및
 * 지침서(`rsi/ai-alpha-program.md`) · 핀(`rsi/eval/eval-pins.json`) 계약 테스트.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AI_SCORER_PATH = path.join(REPO_ROOT, 'rsi/eval/ai-scorer.mjs');
const EVAL_PINS_PATH = path.join(REPO_ROOT, 'rsi/eval/eval-pins.json');
const AI_PROGRAM_MD_PATH = path.join(REPO_ROOT, 'rsi/ai-alpha-program.md');

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeTempDir(prefix = 'gon-stock03-ai-scorer-'): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeValidReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const baseAudit: Record<string, unknown> = {
    oosStartDate: '2024-01-02',
    oosEndDate: '2025-10-12',
    devTrainEndDate: '2025-10-12',
    holdoutStartDate: '2025-10-13',
    holdoutSealed: true,
    dsrObserved: 0.97,
    oosSharpe: 1.45,
    oosMdd: -0.14,
    stress2xNetReturnPct: 18.5,
    oosAnnualTurnover: 4.2,
    oosRankIc: 0.045,
    killCriteria: {
      overallGate1: 'PASS',
      gates: {
        gate1A_predictability: { status: 'PASS', reason: '통과' },
        gate1B_frictionResilience: { status: 'PASS', reason: '통과' },
        gate1C_vsBaselines: { status: 'PASS', reason: '통과' },
        gate1D_multipleTesting: { status: 'PASS', reason: '통과' },
        gate2And3_forwardAndHoldout: { status: 'PENDING', reason: '봉인 유지' },
      },
    },
  };
  const { oosAuditSummary, ...rest } = overrides;
  return {
    track: 'krx_stock_s',
    horizonDays: 5,
    trainedThroughDate: '2025-10-12',
    holdoutReport: null,
    wfoFolds: [{ foldId: 0, testStart: '2024-06-03', testEnd: '2025-10-12' }],
    oosAuditSummary:
      oosAuditSummary && typeof oosAuditSummary === 'object'
        ? { ...baseAudit, ...(oosAuditSummary as Record<string, unknown>) }
        : baseAudit,
    ...rest,
  };
}

function writeJson(filePath: string, payload: unknown): string {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

function runScorerCli(
  args: string[],
  envOverrides: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string; json: Record<string, any> } {
  const res = spawnSync(process.execPath, ['--no-warnings', AI_SCORER_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      ...envOverrides,
    },
  });
  const trimmed = (res.stdout ?? '').trim();
  let json: Record<string, any> = {};
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    json = JSON.parse(trimmed);
  }
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    json,
  };
}

function createIsolatedPinRoot(tmpDir: string): { rootDir: string; pinsPath: string; scorerPath: string } {
  const rootDir = path.join(tmpDir, 'snap');
  const scorerPath = path.join(rootDir, 'rsi/eval/ai-scorer.mjs');
  const pinsPath = path.join(rootDir, 'rsi/eval/eval-pins.json');
  mkdirSync(path.dirname(scorerPath), { recursive: true });
  copyFileSync(AI_SCORER_PATH, scorerPath);
  const actualSha = sha256File(scorerPath);
  writeJson(pinsPath, {
    schemaVersion: 'gon-stock03.rsi.eval-pins/1',
    cumulativeTrials: 72,
    expectedHoldoutDatasetKind: 'synthetic_regime_benchmark',
    expectedHoldoutFullInputSha256: 'cf08399928a178f423836d830618cda91a9736664f3cdd8f44a4afeedd6201ac',
    fileSha256: {
      'rsi/eval/ai-scorer.mjs': actualSha,
    },
  });
  return { rootDir, pinsPath, scorerPath };
}

test('1. 실제 rsi/eval/eval-pins.json의 fileSha256이 rsi/eval/ai-scorer.mjs 실파일 SHA-256과 정확히 일치하고 기본 드라이런 채점이 성공한다', () => {
  const pinsRaw = JSON.parse(readFileSync(EVAL_PINS_PATH, 'utf8'));
  const actualSha = sha256File(AI_SCORER_PATH);
  assert.equal(
    pinsRaw.fileSha256?.['rsi/eval/ai-scorer.mjs'],
    actualSha,
    'eval-pins.json에 등록된 ai-scorer.mjs SHA-256이 실제 파일과 불일치합니다.',
  );

  const tmp = makeTempDir();
  try {
    const baselinePath = writeJson(
      path.join(tmp, 'baseline.json'),
      makeValidReport({ oosAuditSummary: { oosSharpe: 1.2, stress2xNetReturnPct: 12.0 } }),
    );
    const candidatePath = writeJson(
      path.join(tmp, 'candidate.json'),
      makeValidReport({ oosAuditSummary: { oosSharpe: 1.8, stress2xNetReturnPct: 24.0 } }),
    );
    const res = runScorerCli([
      '--report',
      candidatePath,
      '--baseline',
      baselinePath,
      '--pins',
      EVAL_PINS_PATH,
      '--split',
      'train',
      '--dry-run',
    ]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.keep, true);
    assert.equal(res.json.decision, 'KEEP');
    assert.equal(res.json.hardGatesPassed, true);
    assert.equal(res.json.requireDeterministicGain, true);
    assert.equal(res.json.meta?.dryRun, true);
    assert.equal(typeof res.json.totalScore, 'number');
    assert.equal(res.json.totalScore, res.json.deterministicScore);
    assert.ok(res.json.delta >= 0.25);
    assert.equal(res.json.components.length, 6);
    assert.deepEqual(res.json.pinVerification?.verifiedFiles, ['rsi/eval/ai-scorer.mjs']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('2. eval-pins.json SHA-256 불일치·누락·손상 시 즉시 Fail-Closed(exitCode=1, ok=false)로 거부한다', () => {
  const tmp = makeTempDir();
  try {
    const reportPath = writeJson(path.join(tmp, 'report.json'), makeValidReport());

    // 2-1) 해시 불일치
    const mismatchDir = path.join(tmp, 'mismatch');
    const { pinsPath: badPinsPath, scorerPath } = createIsolatedPinRoot(mismatchDir);
    writeFileSync(scorerPath, `${readFileSync(scorerPath, 'utf8')}\n// tampered\n`, 'utf8');
    const rMismatch = runScorerCli(['--report', reportPath, '--pins', badPinsPath]);
    assert.equal(rMismatch.status, 1);
    assert.equal(rMismatch.json.ok, false);
    assert.equal(rMismatch.json.errorCode, 'EVAL_PIN_MISMATCH');

    // 2-2) fileSha256 누락
    const missingMapPins = writeJson(path.join(tmp, 'no-map-pins.json'), {
      schemaVersion: 'gon-stock03.rsi.eval-pins/1',
      cumulativeTrials: 72,
      expectedHoldoutDatasetKind: 'synthetic_regime_benchmark',
      expectedHoldoutFullInputSha256: null,
    });
    const rMissingMap = runScorerCli(['--report', reportPath, '--pins', missingMapPins]);
    assert.equal(rMissingMap.status, 1);
    assert.equal(rMissingMap.json.ok, false);
    assert.equal(rMissingMap.json.errorCode, 'EVAL_PIN_MISSING');

    // 2-3) 핀 대상 파일 부재
    const missingFileDir = path.join(tmp, 'missing-file');
    const { pinsPath: mfPins } = createIsolatedPinRoot(missingFileDir);
    const mfObj = JSON.parse(readFileSync(mfPins, 'utf8'));
    mfObj.fileSha256['rsi/eval/nonexistent.mjs'] = '0'.repeat(64);
    writeJson(mfPins, mfObj);
    const rMissingFile = runScorerCli(['--report', reportPath, '--pins', mfPins]);
    assert.equal(rMissingFile.status, 1);
    assert.equal(rMissingFile.json.errorCode, 'EVAL_PIN_MISSING');

    // 2-4) 손상 JSON
    const corruptPins = path.join(tmp, 'corrupt-pins.json');
    writeFileSync(corruptPins, '{bad json', 'utf8');
    const rCorrupt = runScorerCli(['--report', reportPath, '--pins', corruptPins]);
    assert.equal(rCorrupt.status, 1);
    assert.equal(rCorrupt.json.errorCode, 'EVAL_PINS_CORRUPT');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. Holdout 플래그·환경변수·2025-10-12 초과 날짜·Holdout 평가 결과를 구조적으로 차단한다', () => {
  const tmp = makeTempDir();
  try {
    const validReport = writeJson(path.join(tmp, 'valid.json'), makeValidReport());

    const forbiddenArgCases: string[][] = [
      ['--evaluate-holdout'],
      ['--allow-holdout-once'],
      ['--holdout-dir', tmp],
      ['--split', 'holdout'],
      ['--split=holdout'],
    ];
    for (const extra of forbiddenArgCases) {
      const res = runScorerCli(['--report', validReport, ...extra]);
      assert.equal(res.status, 1, `차단 실패: ${extra.join(' ')}`);
      assert.equal(res.json.ok, false);
      assert.equal(res.json.errorCode, 'HOLDOUT_FORBIDDEN');
    }

    const forbiddenEnvCases: Array<Record<string, string>> = [
      { RSI_SPLIT: 'holdout' },
      { EVALUATE_HOLDOUT: '1' },
      { ALLOW_HOLDOUT_ONCE: 'true' },
      { HOLDOUT_DIR: '/tmp/sealed' },
    ];
    for (const envCase of forbiddenEnvCases) {
      const res = runScorerCli(['--report', validReport], envCase);
      assert.equal(res.status, 1, `환경변수 차단 실패: ${JSON.stringify(envCase)}`);
      assert.equal(res.json.errorCode, 'HOLDOUT_FORBIDDEN');
    }

    const dateViolations = [
      makeValidReport({ asOfDate: '2025-10-13' }),
      makeValidReport({ windowEnd: '2025-10-13T00:00:00Z' }),
      makeValidReport({ oosAuditSummary: { oosEndDate: '2025-11-01' } }),
      makeValidReport({ wfoFolds: [{ foldId: 1, testEnd: '2025-10-13' }] }),
    ];
    for (let i = 0; i < dateViolations.length; i += 1) {
      const p = writeJson(path.join(tmp, `date-bad-${i}.json`), dateViolations[i]);
      const res = runScorerCli(['--report', p]);
      assert.equal(res.status, 1, `날짜 차단 실패 index=${i}`);
      assert.equal(res.json.errorCode, 'HOLDOUT_DATE_VIOLATION');
    }

    const payloadViolations: Array<{ data: Record<string, unknown>; code: string }> = [
      { data: makeValidReport({ holdoutReport: { rankIc: 0.05 } }), code: 'HOLDOUT_DATA_FORBIDDEN' },
      { data: makeValidReport({ oosAuditSummary: { holdoutSealed: false } }), code: 'HOLDOUT_UNSEALED' },
      { data: makeValidReport({ holdoutEvaluated: true }), code: 'HOLDOUT_DATA_FORBIDDEN' },
      {
        data: makeValidReport({
          oosAuditSummary: {
            killCriteria: {
              overallGate1: 'PASS',
              gates: { gate2And3_forwardAndHoldout: { status: 'EVALUATED_HOLDOUT_ONLY' } },
            },
          },
        }),
        code: 'HOLDOUT_DATA_FORBIDDEN',
      },
    ];
    for (let i = 0; i < payloadViolations.length; i += 1) {
      const p = writeJson(path.join(tmp, `ho-bad-${i}.json`), payloadViolations[i].data);
      const res = runScorerCli(['--report', p]);
      assert.equal(res.status, 1, `페이로드 차단 실패 index=${i}`);
      assert.equal(res.json.errorCode, payloadViolations[i].code);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. requireDeterministicGain Keep/Discard 경계 및 Hard Gate·NaN/결측을 정확히 판정한다', async () => {
  const mod = await import(pathToFileURL(AI_SCORER_PATH).href);
  const tmp = makeTempDir();
  try {
    const base = makeValidReport({ oosAuditSummary: { oosSharpe: 1.4, stress2xNetReturnPct: 18.0 } });
    const same = makeValidReport({ oosAuditSummary: { oosSharpe: 1.4, stress2xNetReturnPct: 18.0 } });
    const better = makeValidReport({ oosAuditSummary: { oosSharpe: 1.7, stress2xNetReturnPct: 22.0 } });
    const betterButLowDsr = makeValidReport({
      oosAuditSummary: { oosSharpe: 2.2, stress2xNetReturnPct: 40.0, dsrObserved: 0.90 },
    });
    const betterButGateFail = makeValidReport({
      oosAuditSummary: {
        oosSharpe: 2.2,
        stress2xNetReturnPct: 40.0,
        killCriteria: { overallGate1: 'FAIL', gates: {} },
      },
    });

    const rSame = mod.evaluateAiAlpha({ report: same, baseline: base, pinsPath: EVAL_PINS_PATH });
    assert.equal(rSame.ok, true);
    assert.equal(rSame.delta, 0);
    assert.equal(rSame.keep, false);
    assert.equal(rSame.decision, 'DISCARD');

    const rBetter = mod.evaluateAiAlpha({ report: better, baseline: base, pinsPath: EVAL_PINS_PATH });
    assert.equal(rBetter.ok, true);
    assert.equal(rBetter.keep, true);
    assert.equal(rBetter.decision, 'KEEP');

    // 정확히 경계값(minGain === delta) -> KEEP, delta보다 살짝 크면 DISCARD
    const rExact = mod.evaluateAiAlpha({
      report: better,
      baseline: base,
      pinsPath: EVAL_PINS_PATH,
      minGain: rBetter.delta,
    });
    assert.equal(rExact.keep, true);
    const rAbove = mod.evaluateAiAlpha({
      report: better,
      baseline: base,
      pinsPath: EVAL_PINS_PATH,
      minGain: rBetter.delta + 0.001,
    });
    assert.equal(rAbove.keep, false);
    assert.equal(rAbove.decision, 'DISCARD');

    // Hard Gate 위반 시 점수가 높아도 DISCARD
    const rLowDsr = mod.evaluateAiAlpha({
      report: betterButLowDsr,
      baseline: base,
      pinsPath: EVAL_PINS_PATH,
    });
    assert.equal(rLowDsr.hardGatesPassed, false);
    assert.equal(rLowDsr.keep, false);

    const rGateFail = mod.evaluateAiAlpha({
      report: betterButGateFail,
      baseline: base,
      pinsPath: EVAL_PINS_PATH,
    });
    assert.equal(rGateFail.hardGatesPassed, false);
    assert.equal(rGateFail.keep, false);
    assert.ok(
      rGateFail.gateFailures.some((f: string) => f.startsWith('KILL_CRITERIA_MISSING_OR_FAILED')),
    );

    // M1 Fail-Closed: killCriteria 누락/null 및 overallGate1 누락/비문자열(boolean/숫자/객체) 일괄 실패
    const killMissing = makeValidReport({
      oosAuditSummary: { oosSharpe: 2.2, stress2xNetReturnPct: 40.0 },
    });
    delete (killMissing.oosAuditSummary as Record<string, unknown>).killCriteria;
    const killInvalidCases: Array<{ name: string; report: Record<string, unknown> }> = [
      { name: 'killCriteria-missing', report: killMissing },
      {
        name: 'killCriteria-null',
        report: makeValidReport({
          oosAuditSummary: { oosSharpe: 2.2, stress2xNetReturnPct: 40.0, killCriteria: null },
        }),
      },
      {
        name: 'overallGate1-missing',
        report: makeValidReport({
          oosAuditSummary: { oosSharpe: 2.2, stress2xNetReturnPct: 40.0, killCriteria: {} },
        }),
      },
      {
        name: 'overallGate1-boolean',
        report: makeValidReport({
          oosAuditSummary: {
            oosSharpe: 2.2,
            stress2xNetReturnPct: 40.0,
            killCriteria: { overallGate1: true },
          },
        }),
      },
      {
        name: 'overallGate1-number',
        report: makeValidReport({
          oosAuditSummary: {
            oosSharpe: 2.2,
            stress2xNetReturnPct: 40.0,
            killCriteria: { overallGate1: 1 },
          },
        }),
      },
      {
        name: 'overallGate1-object',
        report: makeValidReport({
          oosAuditSummary: {
            oosSharpe: 2.2,
            stress2xNetReturnPct: 40.0,
            killCriteria: { overallGate1: { status: 'PASS' } },
          },
        }),
      },
    ];
    for (const tc of killInvalidCases) {
      const rKill = mod.evaluateAiAlpha({
        report: tc.report,
        baseline: base,
        pinsPath: EVAL_PINS_PATH,
      });
      assert.equal(rKill.hardGatesPassed, false, `${tc.name}: hardGatesPassed는 false여야 합니다.`);
      assert.equal(rKill.keep, false, `${tc.name}: keep은 false여야 합니다.`);
      assert.ok(
        rKill.gateFailures.some((f: string) => f.startsWith('KILL_CRITERIA_MISSING_OR_FAILED')),
        `${tc.name}: KILL_CRITERIA_MISSING_OR_FAILED가 기록되어야 합니다.`,
      );
    }

    // NaN / Infinity / 결측 거부
    assert.throws(
      () =>
        mod.evaluateAiAlpha({
          report: makeValidReport({ oosAuditSummary: { oosSharpe: Number.NaN } }),
          pinsPath: EVAL_PINS_PATH,
        }),
      (err: any) => err?.code === 'NON_FINITE_METRIC',
    );
    assert.throws(
      () =>
        mod.evaluateAiAlpha({
          report: makeValidReport({ oosAuditSummary: { oosMdd: Number.POSITIVE_INFINITY } }),
          pinsPath: EVAL_PINS_PATH,
        }),
      (err: any) => err?.code === 'NON_FINITE_METRIC',
    );
    const missingMetric = makeValidReport();
    delete (missingMetric.oosAuditSummary as Record<string, unknown>).dsrObserved;
    assert.throws(
      () => mod.evaluateAiAlpha({ report: missingMetric, pinsPath: EVAL_PINS_PATH }),
      (err: any) => err?.code === 'MISSING_METRIC',
    );

    // minGain <= 0 거부
    assert.throws(
      () => mod.evaluateAiAlpha({ report: better, baseline: base, pinsPath: EVAL_PINS_PATH, minGain: 0 }),
      (err: any) => err?.code === 'INVALID_MIN_GAIN',
    );

    // baseline 미제공 시 BASELINE_ONLY (keep: false)
    const rNoBase = mod.evaluateAiAlpha({ report: base, pinsPath: EVAL_PINS_PATH });
    assert.equal(rNoBase.ok, true);
    assert.equal(rNoBase.keep, false);
    assert.equal(rNoBase.decision, 'BASELINE_ONLY');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. 심볼릭 링크·경로 탈출(..)·외부 봉인 Holdout 경로를 차단한다', () => {
  const tmp = makeTempDir();
  try {
    const realReport = writeJson(path.join(tmp, 'real-report.json'), makeValidReport());
    const symReport = path.join(tmp, 'sym-report.json');
    symlinkSync(realReport, symReport);
    const rSymReport = runScorerCli(['--report', symReport]);
    assert.equal(rSymReport.status, 1);
    assert.equal(rSymReport.json.errorCode, 'SYMLINK_FORBIDDEN');

    const symPins = path.join(tmp, 'sym-pins.json');
    symlinkSync(EVAL_PINS_PATH, symPins);
    const rSymPins = runScorerCli(['--report', realReport, '--pins', symPins]);
    assert.equal(rSymPins.status, 1);
    assert.equal(rSymPins.json.errorCode, 'SYMLINK_FORBIDDEN');

    // fileSha256 대상이 심볼릭 링크인 경우
    const symPinDir = path.join(tmp, 'sym-target');
    const { pinsPath, scorerPath } = createIsolatedPinRoot(symPinDir);
    rmSync(scorerPath);
    symlinkSync(AI_SCORER_PATH, scorerPath);
    const rSymTarget = runScorerCli(['--report', realReport, '--pins', pinsPath]);
    assert.equal(rSymTarget.status, 1);
    assert.equal(rSymTarget.json.errorCode, 'SYMLINK_FORBIDDEN');

    // 경로 탈출 (..) — path.join은 '..'을 정규화하므로 리터럴 문자열을 전달한다
    const rTrav = runScorerCli(['--report', `${tmp}/sub/../real-report.json`]);
    assert.equal(rTrav.status, 1);
    assert.equal(rTrav.json.errorCode, 'PATH_TRAVERSAL');

    // --root 경계 이탈 (핀 검증이 통과하는 격리 루트 바깥의 realReport를 전달)
    const { rootDir: allowedRoot, pinsPath: allowedPins } = createIsolatedPinRoot(
      path.join(tmp, 'escape-check'),
    );
    const rEscape = runScorerCli([
      '--report',
      realReport,
      '--pins',
      allowedPins,
      '--root',
      allowedRoot,
    ]);
    assert.equal(rEscape.status, 1);
    assert.equal(rEscape.json.errorCode, 'PATH_TRAVERSAL');

    // 외부 봉인 Holdout 경로 차단
    const sealedPath = writeJson(path.join(tmp, 'holdout-benchmark.json'), makeValidReport());
    const rSealed = runScorerCli(['--report', sealedPath]);
    assert.equal(rSealed.status, 1);
    assert.equal(rSealed.json.errorCode, 'HOLDOUT_PATH_FORBIDDEN');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. rsi/ai-alpha-program.md는 rsi-program/1 단일 JSON 펜스 계약과 Holdout·불변 경계를 준수한다', async () => {
  const raw = readFileSync(AI_PROGRAM_MD_PATH, 'utf8');
  assert.equal(/^---[ \t]*(?:\n|$)/.test(raw), false, 'YAML frontmatter는 금지됩니다.');

  const jsonMatches = [...raw.matchAll(/^```json\n([\s\S]*?)^```$/gm)];
  assert.equal(jsonMatches.length, 1, '표준 ```json 펜스는 정확히 1개여야 합니다.');
  const contract = JSON.parse(jsonMatches[0][1]);

  assert.equal(contract.schemaVersion, 'rsi-program/1');
  assert.equal(contract.project, 'krdn/gon-stock03');
  assert.equal(contract.evaluation.holdout, null);
  assert.equal(contract.evaluation.requireDeterministicGain, true);
  assert.equal(contract.mutation.network, 'none');
  assert.deepEqual(contract.mutation.passEnv, []);

  const forbidden = new Set<string>(contract.scope.extraForbiddenPatterns);
  assert.ok(forbidden.has('^rsi/eval/'));
  assert.ok(forbidden.has('^shared/quant/ai-alpha/inference\\.ts$'));
  assert.ok(forbidden.has('^server/autopilot/'));
  assert.ok(forbidden.has('^server/kis\\.ts$'));

  const frozen = new Set<string>(contract.frozen.repoPaths);
  assert.ok(frozen.has('rsi/eval/ai-scorer.mjs'));
  assert.ok(frozen.has('rsi/eval/eval-pins.json'));

  for (const keyword of [
    'paper_probation',
    '2025-10-13',
    '--evaluate-holdout',
    'No-Trade Buffer',
    '심볼릭',
    '메타 라벨러',
  ]) {
    assert.ok(raw.includes(keyword), `지침서에 필수 키워드 '${keyword}'가 누락되었습니다.`);
  }

  // 로컬에 gon-orca-bots/rsi-program.mjs가 있으면 실제 파서로도 교차 검증
  const runnerProgramMod = path.join(homedir(), '.local/opt/gon-orca-bots/rsi-program.mjs');
  if (existsSync(runnerProgramMod)) {
    const programMod = await import(pathToFileURL(runnerProgramMod).href);
    const parsed = programMod.parseProgramMarkdown(raw);
    assert.equal(parsed.contract.schemaVersion, 'rsi-program/1');
    assert.equal(parsed.contract.evaluation.holdout, null);
  }
});

test('7. 공식 보류 트랙(krx_etf_e)은 모든 정량 지표를 통과해도 TRACK_SUSPENDED Hard Gate로 차단된다', () => {
  const tmp = makeTempDir();
  try {
    const baselinePath = writeJson(
      path.join(tmp, 'baseline.json'),
      makeValidReport({ track: 'krx_stock_s', oosAuditSummary: { oosSharpe: 1.0 } }),
    );
    const candidatePath = writeJson(
      path.join(tmp, 'candidate_etf.json'),
      makeValidReport({ track: 'krx_etf_e', oosAuditSummary: { oosSharpe: 2.5, dsrObserved: 0.99 } }),
    );
    const res = runScorerCli([
      '--report',
      candidatePath,
      '--baseline',
      baselinePath,
      '--pins',
      EVAL_PINS_PATH,
      '--split',
      'train',
      '--dry-run',
    ]);
    assert.equal(res.status, 0, `stderr=${res.stderr}`);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.hardGatesPassed, false);
    assert.equal(res.json.keep, false);
    assert.equal(res.json.decision, 'DISCARD');
    assert.ok(
      Array.isArray(res.json.gateFailures) &&
        res.json.gateFailures.includes('TRACK_SUSPENDED(krx_etf_e)'),
      `예상 gateFailures 누락: ${JSON.stringify(res.json.gateFailures)}`,
    );

    // track 필드를 누락해도 killCriteria.trackStatus === 'SUSPENDED'이면 동일하게 차단
    const omittedTrack = makeValidReport({ oosAuditSummary: { oosSharpe: 2.5, dsrObserved: 0.99 } });
    delete (omittedTrack as Record<string, unknown>).track;
    (omittedTrack.oosAuditSummary as Record<string, any>).killCriteria.trackStatus = 'SUSPENDED';
    const omittedPath = writeJson(path.join(tmp, 'candidate_omitted.json'), omittedTrack);
    const resOmitted = runScorerCli([
      '--report',
      omittedPath,
      '--baseline',
      baselinePath,
      '--pins',
      EVAL_PINS_PATH,
      '--split',
      'train',
      '--dry-run',
    ]);
    assert.equal(resOmitted.status, 0, `stderr=${resOmitted.stderr}`);
    assert.equal(resOmitted.json.hardGatesPassed, false);
    assert.equal(resOmitted.json.decision, 'DISCARD');
    assert.ok(
      Array.isArray(resOmitted.json.gateFailures) &&
        resOmitted.json.gateFailures.includes('TRACK_SUSPENDED(status=SUSPENDED)'),
      `track 누락 시 trackStatus 차단 누락: ${JSON.stringify(resOmitted.json.gateFailures)}`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
