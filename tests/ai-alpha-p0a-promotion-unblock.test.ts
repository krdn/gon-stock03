import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { makeServer } from '../server/http.ts';
import { Store } from '../server/store.ts';
import { calcSellTax, DEFAULT_FRICTION_CONFIG } from '../shared/quant/friction.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import { computeDeflatedSharpeRatio } from '../shared/quant/metrics.ts';
import { simulateStrategy } from '../shared/quant/simulator.ts';
import {
  evaluatePromotionGuard,
  resolveDatasetFamily,
  sliceUniverseByIndex,
} from '../shared/quant/splits.ts';
import {
  BACKTEST_DATA_INTEGRITY_SOURCE_ID,
  DATASET_FAMILIES,
  MIN_FORWARD_EXECUTION_SAMPLES,
  PROMOTION_STAGES,
  type ExecutionTradeRef,
  type PromotionGuardInput,
  type RawExecutionEvidence,
} from '../shared/quant/types.ts';
import {
  clearObservedDatasetCache,
  deriveServerRawExecutionBasis,
  loadObservedDailyDataset,
} from '../server/research/datasets.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import { ALLOWED_PROMOTION_STAGES } from '../server/research/types.ts';

/**
 * PromotionGuard 통과용 일관된 evalTrades · rawExecutionEvidence 픽스처를 생성한다.
 */
function buildConsistentGuardFixture(
  roundTrips = 15,
  sourceId?: string,
): {
  evalTrades: ExecutionTradeRef[];
  evalTradeCount: number;
  rawExecutionEvidence: RawExecutionEvidence;
  independentRoundTrips: number;
  distinctTradeDays: number;
} {
  const evalTrades: ExecutionTradeRef[] = [];
  const samples: RawExecutionEvidence['samples'][number][] = [];
  let cursorDay = 1;
  const toYmd = (idx: number) => {
    const year = 2024 + Math.floor(idx / 240);
    const rem = idx % 240;
    const month = 1 + Math.floor(rem / 20);
    const day = 1 + (rem % 20);
    return `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`;
  };

  for (let i = 0; i < roundTrips; i++) {
    const buyDate = toYmd(cursorDay++);
    const sellDate = toYmd(cursorDay++);
    const qty = 10 + i;
    const buyPrice = 50_000;
    const sellPrice = 52_000;
    evalTrades.push({ date: buyDate, code: '005930', side: 'buy', qty, bar: i * 4 });
    evalTrades.push({ date: sellDate, code: '005930', side: 'sell', qty, bar: i * 4 + 2 });

    if (samples.length < 12) {
      samples.push({
        date: buyDate,
        code: '005930',
        side: 'buy',
        isEtf: false,
        rawPrice: buyPrice,
        adjustedPrice: buyPrice,
        adjustmentFactor: 1,
        prevRawClose: 50_000,
        qty,
        reportedSellTax: 0,
      });
      samples.push({
        date: sellDate,
        code: '005930',
        side: 'sell',
        isEtf: false,
        rawPrice: sellPrice,
        adjustedPrice: sellPrice,
        adjustmentFactor: 1,
        prevRawClose: 50_000,
        qty,
        reportedSellTax: calcSellTax(sellPrice * qty, false),
      });
    }
  }

  return {
    evalTrades,
    evalTradeCount: evalTrades.length,
    rawExecutionEvidence: {
      ...(sourceId !== undefined ? { sourceId } : {}),
      samples,
    },
    independentRoundTrips: roundTrips,
    distinctTradeDays: new Set(evalTrades.map((t) => t.date)).size,
  };
}

/**
 * 테스트 전용 관측 일봉 SQLite(raw + adjusted)를 임시 경로에 생성한다.
 */
function seedDualObservedDailyDb(dbPath: string, totalDays: number): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS daily_runs (
        id TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS daily_bars (
        run_id TEXT NOT NULL,
        date TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (run_id, date)
      );
    `);
    const insRun = db.prepare('INSERT OR REPLACE INTO daily_runs (id, body) VALUES (?, ?)');
    const insBar = db.prepare('INSERT OR REPLACE INTO daily_bars (run_id, date, body) VALUES (?, ?, ?)');

    const dates: string[] = [];
    const cur = new Date(Date.UTC(2022, 0, 3));
    while (dates.length < totalDays) {
      const dow = cur.getUTCDay();
      if (dow !== 0 && dow !== 6) {
        const y = cur.getUTCFullYear();
        const m = String(cur.getUTCMonth() + 1).padStart(2, '0');
        const d = String(cur.getUTCDate()).padStart(2, '0');
        dates.push(`${y}${m}${d}`);
      }
      cur.setUTCDate(cur.getUTCDate() + 1);
    }

    for (const adjustment of ['adjusted', 'raw'] as const) {
      const runId = `daily-${totalDays}-${adjustment}-005930`;
      insRun.run(
        runId,
        JSON.stringify({
          id: runId,
          code: '005930',
          adjustment,
          from: dates[0],
          to: dates[dates.length - 1],
          startedAt: '2026-12-18T00:00:00.000Z',
          coverageComplete: true,
          nextDate: null,
          status: { phase: 'complete', complete: true },
          quality: { state: 'passed', errors: [], warnings: [] },
        }),
      );
      let price = 70_000;
      for (let i = 0; i < dates.length; i++) {
        // KRX 100원 호가단위 정렬, 주기적 파동으로 EMA 교차 체결 발생 보장
        const delta = Math.round(Math.sin(i / 7) * 6) * 100;
        const open = Math.max(50_000, Math.round((price + delta) / 100) * 100);
        const close = Math.max(50_000, Math.round((open + Math.round(Math.cos(i / 5) * 4) * 100) / 100) * 100);
        const high = Math.max(open, close) + 400;
        const low = Math.min(open, close) - 400;
        price = close;
        insBar.run(
          runId,
          dates[i]!,
          JSON.stringify({
            date: dates[i]!,
            open,
            high,
            low,
            close,
            volume: 2_000_000,
          }),
        );
      }
    }
  } finally {
    db.close();
  }
}

test('[PR-0A #1] 2단계 검증 계약(evaluatePromotionGuard): Stage 1 통과·Stage 2 미충족 시 연구 승격(candidate) 허용 + 실무장 차단(armingEligible=false), Stage 2 충족 시 paper_probation', () => {
  const fixture = buildConsistentGuardFixture(15, BACKTEST_DATA_INTEGRITY_SOURCE_ID);
  const baseInput: PromotionGuardInput = {
    datasetKind: 'observed_daily_adjusted',
    tradingDays: 800,
    trainDays: 640,
    holdoutDays: 160,
    rawExecutionEvidence: fixture.rawExecutionEvidence,
    evalTradeCount: fixture.evalTradeCount,
    evalTrades: fixture.evalTrades,
    initialPositions: {},
    riskHalted: false,
    hardGatesPassed: true,
    dsrBudget: 0.99,
    dsrCumulative: 0.96,
    nBudget: 10,
    nCumulative: 25,
    oosPositiveFoldRatio: 0.7,
    independentRoundTrips: fixture.independentRoundTrips,
    distinctTradeDays: fixture.distinctTradeDays,
    timeWeightedExposure: 0.25,
    stress2xExpectedReturnPct: 3.5,
  };

  // 1) Stage 1 통과 + Stage 2 미충족 -> 교착 해소(eligible=true, recommendedStage='candidate'), 단 실무장 차단(armingEligible=false)
  const stage1OnlyVerdict = evaluatePromotionGuard({
    ...baseInput,
    shadowLedgerVerified: true,
    backtestDataIntegrity: {
      passed: true,
      dualPriceIntegrityPassed: true,
      corporateActionVerified: true,
      frictionAndShadowLedgerVerified: true,
      checkedSamples: 12,
      requiredSamples: 10,
      matchedEvalTradeCount: 12,
      failures: [],
    },
    forwardExecutionVerification: {
      passed: false,
      source: 'none',
      verifiedExecutions: 0,
      requiredExecutions: MIN_FORWARD_EXECUTION_SAMPLES,
      brokerMatchedCount: 0,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: ['전진 실체결 대조 0건'],
    },
  });
  assert.equal(stage1OnlyVerdict.eligible, true);
  assert.equal(stage1OnlyVerdict.recommendedStage, 'candidate');
  assert.equal(stage1OnlyVerdict.armingEligible, false);
  assert.equal(stage1OnlyVerdict.stage2RequiredForArming, true);
  assert.deepEqual(stage1OnlyVerdict.reasons, []);
  assert.equal(stage1OnlyVerdict.primaryReason, null);
  assert.equal(stage1OnlyVerdict.backtestDataIntegrity.passed, true);
  assert.equal(stage1OnlyVerdict.forwardExecutionVerification.passed, false);

  // 2) Stage 1 통과 + Stage 2 alpha-forward-paper >= 10일 해시체인 통과 -> paper_probation + armingEligible=true
  const fpStage2Verdict = evaluatePromotionGuard({
    ...baseInput,
    shadowLedgerVerified: true,
    forwardExecutionVerification: {
      passed: true,
      source: 'alpha_forward_paper',
      verifiedExecutions: 12,
      requiredExecutions: MIN_FORWARD_EXECUTION_SAMPLES,
      brokerMatchedCount: 0,
      forwardPaperSettlementCount: 12,
      forwardPaperChainValid: true,
      failures: [],
    },
  });
  assert.equal(fpStage2Verdict.eligible, true);
  assert.equal(fpStage2Verdict.recommendedStage, 'paper_probation');
  assert.equal(fpStage2Verdict.armingEligible, true);
  assert.equal(fpStage2Verdict.stage2RequiredForArming, false);
  assert.equal(fpStage2Verdict.forwardExecutionVerification.source, 'alpha_forward_paper');

  // 3) Stage 1 통과 + Stage 2 KIS VTS broker_executions >= 10건 통과 -> paper_probation + armingEligible=true
  const vtsStage2Verdict = evaluatePromotionGuard({
    ...baseInput,
    shadowLedgerVerified: true,
    forwardExecutionVerification: {
      passed: true,
      source: 'kis_vts_broker_executions',
      verifiedExecutions: 10,
      requiredExecutions: MIN_FORWARD_EXECUTION_SAMPLES,
      brokerMatchedCount: 10,
      forwardPaperSettlementCount: 0,
      forwardPaperChainValid: false,
      failures: [],
    },
  });
  assert.equal(vtsStage2Verdict.eligible, true);
  assert.equal(vtsStage2Verdict.recommendedStage, 'paper_probation');
  assert.equal(vtsStage2Verdict.armingEligible, true);
  assert.equal(vtsStage2Verdict.stage2RequiredForArming, false);

  // 4) Stage 2 위조 차단: passed=true 주장이나 verifiedExecutions < 10 또는 체인 무효 시 Fail-Closed -> armingEligible=false
  const forgedStage2 = evaluatePromotionGuard({
    ...baseInput,
    shadowLedgerVerified: true,
    forwardExecutionVerification: {
      passed: true,
      source: 'alpha_forward_paper',
      verifiedExecutions: 4,
      requiredExecutions: MIN_FORWARD_EXECUTION_SAMPLES,
      brokerMatchedCount: 0,
      forwardPaperSettlementCount: 4,
      forwardPaperChainValid: false,
      failures: [],
    },
  });
  assert.equal(forgedStage2.eligible, true);
  assert.equal(forgedStage2.recommendedStage, 'candidate');
  assert.equal(forgedStage2.armingEligible, false);
  assert.equal(forgedStage2.forwardExecutionVerification.passed, false);

  // 5) Stage 1 무결성 실패(shadowLedgerVerified=false 또는 corporateActionVerified=false) -> 즉시 거부
  const shadowFail = evaluatePromotionGuard({
    ...baseInput,
    shadowLedgerVerified: false,
  });
  assert.equal(shadowFail.eligible, false);
  assert.equal(shadowFail.recommendedStage, 'research');
  assert.equal(shadowFail.armingEligible, false);
  assert.ok(shadowFail.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));
  assert.equal(shadowFail.backtestDataIntegrity.passed, false);

  const caFail = evaluatePromotionGuard({
    ...baseInput,
    backtestDataIntegrity: {
      passed: false,
      dualPriceIntegrityPassed: true,
      corporateActionVerified: false,
      frictionAndShadowLedgerVerified: true,
      checkedSamples: 12,
      requiredSamples: 10,
      matchedEvalTradeCount: 12,
      failures: ['LEDGER_UNVERIFIED'],
    },
  });
  assert.equal(caFail.eligible, false);
  assert.equal(caFail.recommendedStage, 'research');
  assert.equal(caFail.armingEligible, false);
  assert.ok(caFail.reasons.includes('MISSING_RAW_EXECUTION_BASIS'));

  // 6) 합성 데이터 승격 영구 금지 + 기존 필수 게이트 무약화 검증
  const synthReject = evaluatePromotionGuard({
    ...baseInput,
    datasetKind: 'synthetic_regime_benchmark',
  });
  assert.equal(synthReject.eligible, false);
  assert.equal(synthReject.armingEligible, false);
  assert.ok(synthReject.reasons.includes('SYNTHETIC_NOT_PROMOTABLE'));

  const lowDsrReject = evaluatePromotionGuard({
    ...baseInput,
    dsrCumulative: 0.949,
  });
  assert.equal(lowDsrReject.eligible, false);
  assert.ok(lowDsrReject.reasons.includes('LOW_DSR_CUMULATIVE'));

  const stressReject = evaluatePromotionGuard({
    ...baseInput,
    stress2xExpectedReturnPct: 0,
  });
  assert.equal(stressReject.eligible, false);
  assert.ok(stressReject.reasons.includes('FAILED_2X_COST_STRESS'));
});

test('[PR-0A #1-서버] deriveServerRawExecutionBasis: 과거 broker_executions 부재 시 Stage 1 통과 + Stage 2 미충족 분리, 운영 VTS broker_executions >= 10건 충족 시 Stage 2 통과', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-p0a-2stage-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');

  try {
    seedDualObservedDailyDb(wsPath, 800);
    clearObservedDatasetCache();
    const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
    assert.ok(loaded.universe);
    assert.equal(loaded.summary.datasetFamily, 'observed_daily');

    const genome = fromLegacyStrategy({
      code: '005930',
      rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
      origin: 'p0a_two_stage_test',
    });
    const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
    const devUniverse = sliceUniverseByIndex(loaded.universe, 0, loaded.universe.dates.length - holdoutDays);
    const sim = simulateStrategy(devUniverse, genome, {
      initialCapital: 100_000_000,
      friction: DEFAULT_FRICTION_CONFIG,
    });
    const evalTrades: ExecutionTradeRef[] = sim.trades
      .filter((tr) => tr.bar >= sim.evalStartIndex)
      .map((tr) => ({ date: tr.date, code: tr.code, side: tr.side, qty: tr.qty, bar: tr.bar }));
    assert.ok(evalTrades.length >= 10);

    const toIso = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    const lastBar = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
    const lastIso = toIso(lastBar.date);

    // A) 기업행위 원장 미등록 상태 -> Stage 1 즉시 실패 (Fail-Closed)
    const noLedgerStore = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      const noLedgerBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
      });
      assert.equal(noLedgerBasis.backtestDataIntegrity.passed, false);
      assert.equal(noLedgerBasis.backtestEvidence, null);
      assert.equal(noLedgerBasis.forwardExecutionVerification.passed, false);
      assert.equal(noLedgerBasis.rawExecutionDiagnostics.status, 'LEDGER_MISSING');

      // B) 기업행위 원장 verified 등록, broker_executions 0건 -> Stage 1 통과 + Stage 2 미충족
      noLedgerStore.importCorporateActions({
        status: 'verified',
        coverage: {
          symbols: [
            {
              code: '005930',
              fromDate: toIso(loaded.universe.dates[0]!),
              toDate: lastIso,
            },
          ],
        },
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

      const stage1Basis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
      });
      assert.equal(stage1Basis.backtestDataIntegrity.passed, true);
      assert.equal(stage1Basis.backtestDataIntegrity.dualPriceIntegrityPassed, true);
      assert.equal(stage1Basis.backtestDataIntegrity.corporateActionVerified, true);
      assert.ok(stage1Basis.backtestEvidence !== null);
      assert.equal(stage1Basis.backtestEvidence.sourceId, BACKTEST_DATA_INTEGRITY_SOURCE_ID);
      assert.equal(stage1Basis.evidence, null);
      assert.equal(stage1Basis.rawExecutionDiagnostics.status, 'BROKER_EXECUTION_MISSING');
      assert.equal(stage1Basis.forwardExecutionVerification.passed, false);
      assert.equal(stage1Basis.forwardExecutionVerification.source, 'none');

      // C) 최근 전진 기간 KIS VTS broker_executions(운영 server/store.ts 스키마) 10건 적재 -> Stage 1 + Stage 2 모두 통과
      const wsDb = new DatabaseSync(wsPath);
      try {
        wsDb.exec(`
          CREATE TABLE IF NOT EXISTS broker_executions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            account_fingerprint TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            broker_id TEXT NOT NULL,
            code TEXT NOT NULL,
            side TEXT NOT NULL,
            delta_filled_qty INTEGER NOT NULL,
            derived_avg_price REAL NOT NULL,
            delta_estimated_tax_won INTEGER NOT NULL,
            observed_at TEXT NOT NULL
          );
        `);
        const insVts = wsDb.prepare(`
          INSERT INTO broker_executions (
            account_fingerprint, trade_date, broker_id, code, side,
            delta_filled_qty, derived_avg_price, delta_estimated_tax_won, observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (let i = 0; i < 10; i++) {
          const day = String(10 + i).padStart(2, '0');
          const side = i % 2 === 0 ? 'buy' : 'sell';
          const price = 71_000;
          const qty = 5;
          const tax = side === 'sell' ? calcSellTax(price * qty, false) : 0;
          insVts.run(
            'acct-vts-fp',
            `202612${day}`,
            `VTS-ORD-${1000 + i}`,
            '005930',
            side,
            qty,
            price,
            tax,
            `2026-12-${day}T09:15:00+09:00`,
          );
        }
      } finally {
        wsDb.close();
      }

      const stage2Basis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
      });
      assert.equal(stage2Basis.backtestDataIntegrity.passed, true);
      assert.equal(stage2Basis.forwardExecutionVerification.passed, true);
      assert.equal(stage2Basis.forwardExecutionVerification.source, 'kis_vts_broker_executions');
      assert.equal(stage2Basis.forwardExecutionVerification.verifiedExecutions, 10);
    } finally {
      noLedgerStore.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[PR-0A #2] dataset_family 독립 누적 시행 풀(nCumulative) 격리 · DSR 보존 · 기존 DB 멱등 마이그레이션 백필 검증', () => {
  assert.deepEqual([...DATASET_FAMILIES], ['synthetic', 'observed_daily', 'ai_alpha_warehouse']);
  assert.equal(resolveDatasetFamily({ datasetId: 'synthetic-regime-benchmark' }), 'synthetic');
  assert.equal(resolveDatasetFamily({ datasetKind: 'observed_daily_adjusted' }), 'observed_daily');
  assert.equal(resolveDatasetFamily({ datasetId: 'ai-alpha-warehouse-v1' }), 'ai_alpha_warehouse');

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-p0a-family-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const legacyResPath = join(tmpDir, 'legacy-research.sqlite');

  try {
    // 1) 구형 스키마 DB(research_runs · research_trials에 dataset_family 컬럼 없음) 구성
    const raw = new DatabaseSync(legacyResPath);
    try {
      raw.exec(`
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
          checkpoint_json TEXT,
          summary_json TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE research_trials (
          trial_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          trial_key TEXT,
          lineage_id TEXT NOT NULL,
          genome_id TEXT NOT NULL,
          parent_genome_id TEXT,
          family TEXT NOT NULL,
          unconstrained INTEGER NOT NULL,
          status TEXT NOT NULL,
          train_score REAL,
          holdout_score REAL,
          metric_vector_json TEXT,
          hard_gates_passed INTEGER,
          gate_failures_json TEXT,
          genome_json TEXT,
          trial_evidence_json TEXT,
          created_at TEXT NOT NULL
        );
      `);

      const now = '2026-12-16T00:00:00.000Z';
      const insRun = raw.prepare(`
        INSERT INTO research_runs (
          id, idempotency_key, request_hash, state, revision,
          dataset_id, dataset_kind, dataset_sha, seed, mode, budget_preset,
          parent_genome_id, config_json, progress_json, created_at, updated_at
        ) VALUES (?, NULL, ?, 'completed', 1, ?, ?, 'sha', 's', 'evolution', 'quick', NULL, '{}', '{}', ?, ?)
      `);
      insRun.run('run-legacy-synth', 'h1', 'synthetic-regime-benchmark', 'synthetic_regime_benchmark', now, now);
      insRun.run('run-legacy-obs', 'h2', 'observed-daily-local', 'observed_daily_adjusted', now, now);
      insRun.run('run-legacy-ai', 'h3', 'ai-alpha-warehouse-v1', 'observed_daily_adjusted', now, now);

      const insTrial = raw.prepare(`
        INSERT INTO research_trials (
          trial_id, run_id, trial_key, lineage_id, genome_id, parent_genome_id,
          family, unconstrained, status, created_at
        ) VALUES (?, ?, ?, 'lin-1', 'gen-1', NULL, 'single_rule', 1, 'scored', ?)
      `);
      for (let i = 0; i < 114; i++) {
        insTrial.run(`tr-synth-${i}`, 'run-legacy-synth', `k-s-${i}`, now);
      }
      for (let i = 0; i < 12; i++) {
        insTrial.run(`tr-obs-${i}`, 'run-legacy-obs', `k-o-${i}`, now);
      }
      for (let i = 0; i < 3; i++) {
        insTrial.run(`tr-ai-${i}`, 'run-legacy-ai', `k-a-${i}`, now);
      }
    } finally {
      raw.close();
    }

    // 2) ResearchStore를 2회 연속 오픈하여 멱등 마이그레이션 및 백필 정합성 검증
    for (let pass = 0; pass < 2; pass++) {
      const store = new ResearchStore({ researchDbPath: legacyResPath, workspaceDbPath: wsPath });
      try {
        const byFamily = store.countCumulativeTrialsByFamily();
        assert.deepEqual(byFamily, {
          synthetic: 114,
          observed_daily: 12,
          ai_alpha_warehouse: 3,
        });
        assert.equal(store.countCumulativeTrials('synthetic'), 114);
        assert.equal(store.countCumulativeTrials('observed_daily'), 12);
        assert.equal(store.countCumulativeTrials('ai_alpha_warehouse'), 3);
        assert.equal(store.countCumulativeTrials(), 129);
        assert.equal(store.getRun('run-legacy-synth')?.datasetFamily, 'synthetic');
        assert.equal(store.getRun('run-legacy-obs')?.datasetFamily, 'observed_daily');
        assert.equal(store.getRun('run-legacy-ai')?.datasetFamily, 'ai_alpha_warehouse');
        assert.equal(store.countPriorTrialsExcludingRun('run-legacy-obs'), 0);

        const overview = store.getOverviewCounts();
        assert.equal(overview.trialsCumulative, 129);
        assert.deepEqual(overview.trialsCumulativeByFamily, {
          synthetic: 114,
          observed_daily: 12,
          ai_alpha_warehouse: 3,
        });
      } finally {
        store.close();
      }
    }

    // 3) 신규 synthetic 시행을 추가해도 observed_daily / ai_alpha_warehouse 풀은 0건 영향,
    //    동일 observed_daily 내 신규 시행은 전수 합산됨을 검증
    const store = new ResearchStore({ researchDbPath: legacyResPath, workspaceDbPath: wsPath });
    try {
      const genome = fromLegacyStrategy({
        code: '005930',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
        origin: 'p0a_pool_isolation',
      });
      store.saveGenome({ rawGenome: genome, lineageId: 'lin-p0a' });

      const { run: synthRun } = store.createOrReplayRun({
        idempotencyKey: null,
        requestHash: 'req-synth-new',
        datasetId: 'synthetic-regime-benchmark',
        datasetKind: 'synthetic_regime_benchmark',
        datasetSha: 'sha-s',
        seed: 's-new',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: genome.id,
        lineageId: 'lin-p0a',
        config: {},
      });
      const leasedSynth = store.acquireRunLease(synthRun.id)!;
      const synthReg = store.registerTrialBeforeEval({
        runId: leasedSynth.id,
        fencingToken: leasedSynth.fencingToken,
        iteration: 0,
        trialKey: 'synth-new-0',
        lineageId: 'lin-p0a',
        genome,
        genomeId: genome.id,
        parentGenomeId: null,
        family: genome.family,
        unconstrained: genome.risk.unconstrained,
      });
      assert.equal(synthReg.allowed, true);
      assert.equal(synthReg.cumulativeTrials, 115);
      // observed_daily 풀은 합성 시행 추가에도 변동 없음
      assert.equal(store.countCumulativeTrials('observed_daily'), 12);
      assert.equal(store.countCumulativeTrials('ai_alpha_warehouse'), 3);

      const { run: obsRun } = store.createOrReplayRun({
        idempotencyKey: null,
        requestHash: 'req-obs-new',
        datasetId: 'observed-daily-local',
        datasetKind: 'observed_daily_adjusted',
        datasetSha: 'sha-o',
        seed: 'o-new',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: genome.id,
        lineageId: 'lin-p0a',
        config: {},
      });
      const leasedObs = store.acquireRunLease(obsRun.id)!;
      assert.equal(store.countPriorTrialsExcludingRun(leasedObs.id), 12);
      const obsReg = store.registerTrialBeforeEval({
        runId: leasedObs.id,
        fencingToken: leasedObs.fencingToken,
        iteration: 0,
        trialKey: 'obs-new-0',
        lineageId: 'lin-p0a',
        genome,
        genomeId: genome.id,
        parentGenomeId: null,
        family: genome.family,
        unconstrained: genome.risk.unconstrained,
      });
      assert.equal(obsReg.allowed, true);
      assert.equal(obsReg.cumulativeTrials, 13);

      // 동일 관찰 수익률 시계열에서 분리된 observed_daily 풀(N=13)의 DSR이 합성 혼입 풀(N=128)보다 유의미하게 보존됨을 확인
      const sampleDailyReturns = Array.from({ length: 640 }, (_, idx) =>
        idx % 3 === 0 ? 0.012 : idx % 3 === 1 ? -0.006 : 0.004,
      );
      const dsrIsolated = computeDeflatedSharpeRatio({
        dailyReturns: sampleDailyReturns,
        numTrials: obsReg.cumulativeTrials,
        trialsVarianceDaily: 0.0025,
      });
      const dsrPolluted = computeDeflatedSharpeRatio({
        dailyReturns: sampleDailyReturns,
        numTrials: store.countCumulativeTrials(),
        trialsVarianceDaily: 0.0025,
      });
      assert.ok(dsrIsolated.dsr > dsrPolluted.dsr);
    } finally {
      store.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[PR-0A 안전 불변식] ALLOWED_PROMOTION_STAGES 최상한은 paper_probation이며 live 승격은 영구 차단된다', () => {
  assert.deepEqual([...PROMOTION_STAGES], ['research', 'arena', 'candidate', 'paper_probation']);
  assert.deepEqual([...ALLOWED_PROMOTION_STAGES], ['research', 'arena', 'candidate', 'paper_probation']);
  assert.equal((ALLOWED_PROMOTION_STAGES as readonly string[]).includes('live'), false);

  const store = new ResearchStore({
    researchDbPath: ':memory:',
    workspaceDbPath: join(tmpdir(), 'gon-p0a-unused-ws.sqlite'),
  });
  try {
    assert.throws(
      () =>
        store.insertCandidate({
          id: 'cand-live-forbidden',
          runId: 'run-none',
          genomeId: 'gen-none',
          artifactHash: 'a'.repeat(64),
          eligible: true,
          recommendedStage: 'live' as never,
          primaryReason: null,
          reasons: [],
          compatibleContractDto: null,
          evidence: {},
          createdAt: new Date().toISOString(),
        }),
      /허용되지 않는 추천 승격 단계/,
    );
  } finally {
    store.close();
  }
});

test('[PR-0A E2E] HTTP API: 합성 실행 후 관측 실행 시 nCumulativeByFamily 독립 격리 + Stage 1 통과/Stage 2 미충족 후보 승격 교착 해소 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-p0a-http-e2e-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');
  seedDualObservedDailyDb(wsPath, 800);
  clearObservedDatasetCache();

  const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
  assert.ok(loaded.universe);
  const toIso = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  const lastBar = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
  const lastIso = toIso(lastBar.date);

  const opStore = new Store(':memory:');
  const server = makeServer(
    opStore,
    undefined,
    [0],
    undefined,
    undefined,
    undefined,
    undefined,
    {
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      getWorkspaceDbPath: () => wsPath,
      getRiskHalted: () => false,
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const get = (p: string) => fetch(`${baseUrl}${p}`);
  const post = (p: string, body: unknown) =>
    fetch(`${baseUrl}${p}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workbench': 'local',
        Origin: baseUrl,
      },
      body: JSON.stringify(body),
    });

  const waitDone = async (runId: string): Promise<Record<string, any>> => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const r = await get(`/api/research/runs/${runId}`);
      const d = (await r.json()) as Record<string, any>;
      if (['completed', 'failed', 'cancelled'].includes(d.run?.state)) return d;
      await new Promise((res) => setTimeout(res, 50));
    }
    throw new Error(`run ${runId} timed out`);
  };

  try {
    // 1) 기업행위 원장 v1 verified 등록
    const caRes = await post('/api/research/corporate-actions', {
      status: 'verified',
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: toIso(loaded.universe.dates[0]!),
            toDate: lastIso,
          },
        ],
      },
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
    assert.equal(caRes.status, 200);

    // 2) 합성 벤치마크 라운드 먼저 1회 실행 -> synthetic 풀만 증가
    const synthRunRes = await post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'p0a-e2e-synth-1',
      budgetPreset: 'quick',
    });
    assert.equal(synthRunRes.status, 202);
    const synthRunId = ((await synthRunRes.json()) as any).run.id as string;
    const synthDone = await waitDone(synthRunId);
    assert.equal(synthDone.run.state, 'completed');
    const synthTrials = synthDone.run.summary.nCumulative as number;
    assert.ok(synthTrials >= 5);

    const ovAfterSynth = (await (await get('/api/research/overview')).json()) as Record<string, any>;
    assert.equal(ovAfterSynth.nCumulative, synthTrials);
    assert.deepEqual(ovAfterSynth.nCumulativeByFamily, {
      synthetic: synthTrials,
      observed_daily: 0,
      ai_alpha_warehouse: 0,
    });
    assert.deepEqual(ovAfterSynth.counts.trialsCumulativeByFamily, ovAfterSynth.nCumulativeByFamily);

    // 3) 관측 일봉 라운드 1회 실행 -> observed_daily 풀만 독립 집계(합성 시행 0건 혼입)
    const activeGenome = fromLegacyStrategy({
      code: '005930',
      rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
      origin: 'p0a_e2e_obs',
    });
    assert.equal((await post('/api/research/genomes', { genome: activeGenome })).status, 200);

    const obsRun1Res = await post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'p0a-e2e-obs-1',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(obsRun1Res.status, 202);
    const obsRun1Id = ((await obsRun1Res.json()) as any).run.id as string;
    const obs1Done = await waitDone(obsRun1Id);
    assert.equal(obs1Done.run.state, 'completed');
    const obs1Trials = obs1Done.trials.length as number;
    assert.equal(obs1Done.run.summary.datasetFamily, 'observed_daily');
    assert.equal(
      obs1Done.run.summary.nCumulative,
      obs1Trials,
      '관측 일봉 라운드의 nCumulative는 선행 합성 벤치마크 시행 수를 포함하지 않아야 합니다.',
    );

    // 4) 동일 observed_daily 패밀리 2차 라운드 실행 -> 1차+2차 관측 시행을 빠짐없이 합산
    const obsRun2Res = await post('/api/research/runs', {
      datasetId: 'observed-daily-local',
      seed: 'p0a-e2e-obs-2',
      budgetPreset: 'quick',
      parentGenomeId: activeGenome.id,
    });
    assert.equal(obsRun2Res.status, 202);
    const obsRun2Id = ((await obsRun2Res.json()) as any).run.id as string;
    const obs2Done = await waitDone(obsRun2Id);
    assert.equal(obs2Done.run.state, 'completed');
    const obs2Trials = obs2Done.trials.length as number;
    assert.equal(obs2Done.run.summary.nCumulative, obs1Trials + obs2Trials);

    // 5) 관측 후보 생성: Stage 1 통과 · Stage 2 미충족(armingEligible=false) · observed_daily 풀 nCumulative 사용 검증
    const candRes = await post(`/api/research/runs/${obsRun1Id}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRes.status, 200);
    const cand = ((await candRes.json()) as any).candidate as Record<string, any>;
    assert.equal(cand.evidence.datasetFamily, 'observed_daily');
    assert.equal(cand.evidence.nCumulative, obs1Trials + obs2Trials);
    assert.equal(cand.evidence.backtestDataIntegrity.passed, true);
    assert.equal(cand.evidence.forwardExecutionVerification.passed, false);
    assert.equal(cand.armingEligible, false);
    assert.equal(cand.reasons.includes('MISSING_RAW_EXECUTION_BASIS'), false);
    assert.equal(cand.recommendedStage === 'paper_probation', false);

    const ovFinal = (await (await get('/api/research/overview')).json()) as Record<string, any>;
    assert.equal(ovFinal.nCumulative, synthTrials + obs1Trials + obs2Trials);
    assert.deepEqual(ovFinal.nCumulativeByFamily, {
      synthetic: synthTrials,
      observed_daily: obs1Trials + obs2Trials,
      ai_alpha_warehouse: 0,
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    opStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
