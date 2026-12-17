import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  makeServer,
  readPromotedStudioCandidatesFromResearchDb,
} from '../server/http.ts';
import { Store } from '../server/store.ts';
import {
  evaluateStudioBridgeForSymbol,
  isAutopilotArmableStudioCandidate,
  type PromotedStudioCandidateInput,
} from '../server/autopilot/signal-book.ts';
import { evaluateAndCreateCandidate } from '../server/research/promotion.ts';
import { calcSellTax, DEFAULT_FRICTION_CONFIG } from '../shared/quant/friction.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import { computeDeflatedSharpeRatio, evaluateSimulation } from '../shared/quant/metrics.ts';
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

  // 6) [1R M2] forwardExecutionVerification 미제공 시 Fail-Closed 기본값(passed=false, verified=0, required=10, candidate, armingEligible=false)
  const omittedStage2Verdict = evaluatePromotionGuard({
    ...baseInput,
    rawExecutionEvidence: {
      sourceId: 'arbitrary-unverified-source-id',
      samples: fixture.rawExecutionEvidence.samples,
    },
    shadowLedgerVerified: true,
  });
  assert.equal(omittedStage2Verdict.eligible, true);
  assert.equal(omittedStage2Verdict.recommendedStage, 'candidate');
  assert.equal(omittedStage2Verdict.armingEligible, false);
  assert.equal(omittedStage2Verdict.stage2RequiredForArming, true);
  assert.equal(omittedStage2Verdict.forwardExecutionVerification.passed, false);
  assert.equal(omittedStage2Verdict.forwardExecutionVerification.verifiedExecutions, 0);
  assert.equal(
    omittedStage2Verdict.forwardExecutionVerification.requiredExecutions,
    MIN_FORWARD_EXECUTION_SAMPLES,
  );

  // 7) 합성 데이터 승격 영구 금지 + 기존 필수 게이트 무약화 검증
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

test('[PR-0A #1-서버 · M1 · m1] 후보 귀속 Stage 2 경계(무관 12건 차단 · 귀속 9건 차단 · 귀속 10건 통과) 및 손상 브로커 스코프 분리(무관 손상 무영향 vs M4-2/귀속 손상 Stage 1·2 차단)', () => {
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

    const attribution = {
      genomeId: genome.id,
      strategyIds: [genome.id],
      targetCodes: ['005930'],
    };

    const toIso = (ymd: string) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
    const lastBar = loaded.universe.assets[0]!.bars[loaded.universe.assets[0]!.bars.length - 1]!;
    const lastIso = toIso(lastBar.date);

    // A) 기업행위 원장 미등록 상태 -> Stage 1 즉시 실패 (Fail-Closed)
    const noLedgerStore = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      const noLedgerBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
        attribution,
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
        attribution,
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

      // C) [M1-1 + m1] 후보와 무관한 전역 broker_executions 12건(타 전략·NULL·타 종목) + 무관한 전략의 손상 행 1건
      //    -> Stage 1 무결성은 유지되되(m1), Stage 2는 후보 귀속 0건으로 차단(M1)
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
            strategy_id TEXT,
            observed_at TEXT NOT NULL
          );
        `);
        const insVts = wsDb.prepare(`
          INSERT INTO broker_executions (
            account_fingerprint, trade_date, broker_id, code, side,
            delta_filled_qty, derived_avg_price, delta_estimated_tax_won, strategy_id, observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (let i = 0; i < 12; i++) {
          const day = String(10 + (i % 10)).padStart(2, '0');
          const side = i % 2 === 0 ? 'buy' : 'sell';
          const price = 71_000;
          const qty = 5;
          const tax = side === 'sell' ? calcSellTax(price * qty, false) : 0;
          const strategyId = i < 4 ? 'unrelated-strategy-x' : i < 8 ? null : genome.id;
          // 마지막 4건은 strategy_id가 일치해도 후보 대상 종목('005930')이 아닌 무관 종목('000660')
          const code = i < 8 ? '005930' : '000660';
          insVts.run(
            'acct-vts-fp',
            `202612${day}`,
            `VTS-UNREL-${1000 + i}`,
            code,
            side,
            qty,
            price,
            tax,
            strategyId,
            `2026-12-${day}T09:15:00+09:00`,
          );
        }
        // 무관한 타 전략의 손상 행(delta_filled_qty = -3) -> 이 후보의 Stage 1을 오탐 차단하지 않아야 함(m1)
        insVts.run(
          'acct-vts-fp',
          '20261220',
          'VTS-OTHER-CORRUPT',
          '000660',
          'buy',
          -3,
          120_000,
          0,
          'other-broken-strategy',
          '2026-12-20T09:15:00+09:00',
        );
      } finally {
        wsDb.close();
      }

      const unrelatedBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
        attribution,
      });
      assert.equal(unrelatedBasis.backtestDataIntegrity.passed, true);
      assert.equal(unrelatedBasis.forwardExecutionVerification.passed, false);
      assert.equal(unrelatedBasis.forwardExecutionVerification.verifiedExecutions, 0);
      assert.ok(
        unrelatedBasis.forwardExecutionVerification.failures.some((f) => f.includes('후보 귀속')),
      );

      // D) [M1-2] 해당 후보 귀속(strategy_id = genome.id, code = '005930') VTS 체결 9건 -> 10건 미달로 Stage 2 차단
      const wsDb9 = new DatabaseSync(wsPath);
      try {
        const insVts = wsDb9.prepare(`
          INSERT INTO broker_executions (
            account_fingerprint, trade_date, broker_id, code, side,
            delta_filled_qty, derived_avg_price, delta_estimated_tax_won, strategy_id, observed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (let i = 0; i < 9; i++) {
          const day = String(10 + i).padStart(2, '0');
          const side = i % 2 === 0 ? 'buy' : 'sell';
          const price = 71_000;
          const qty = 5;
          const tax = side === 'sell' ? calcSellTax(price * qty, false) : 0;
          insVts.run(
            'acct-vts-fp',
            `202612${day}`,
            `VTS-ATTR-${1000 + i}`,
            '005930',
            side,
            qty,
            price,
            tax,
            genome.id,
            `2026-12-${day}T09:15:00+09:00`,
          );
        }
      } finally {
        wsDb9.close();
      }

      const nineAttributedBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
        attribution,
      });
      assert.equal(nineAttributedBasis.backtestDataIntegrity.passed, true);
      assert.equal(nineAttributedBasis.forwardExecutionVerification.passed, false);
      assert.equal(nineAttributedBasis.forwardExecutionVerification.verifiedExecutions, 9);

      // E) [M1-3] 해당 후보 귀속 10번째 VTS 체결 추가 -> 정확히 10건으로 Stage 2 통과
      const wsDb10 = new DatabaseSync(wsPath);
      try {
        wsDb10
          .prepare(`
            INSERT INTO broker_executions (
              account_fingerprint, trade_date, broker_id, code, side,
              delta_filled_qty, derived_avg_price, delta_estimated_tax_won, strategy_id, observed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            'acct-vts-fp',
            '20261219',
            'VTS-ATTR-1009',
            '005930',
            'sell',
            5,
            71_000,
            calcSellTax(71_000 * 5, false),
            genome.id,
            '2026-12-19T09:15:00+09:00',
          );
      } finally {
        wsDb10.close();
      }

      const tenAttributedBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
        attribution,
      });
      assert.equal(tenAttributedBasis.backtestDataIntegrity.passed, true);
      assert.equal(tenAttributedBasis.forwardExecutionVerification.passed, true);
      assert.equal(tenAttributedBasis.forwardExecutionVerification.source, 'kis_vts_broker_executions');
      assert.equal(tenAttributedBasis.forwardExecutionVerification.verifiedExecutions, 10);

      // F) [m1 · M4-2 회귀] 후보에 귀속된 VTS 체결에 손상 행(delta_filled_qty=0) 주입 -> Stage 1·2 모두 즉시 Fail-Closed 차단 + 손상 행 식별자 기록
      const wsDbCorrupt = new DatabaseSync(wsPath);
      try {
        wsDbCorrupt
          .prepare(`
            INSERT INTO broker_executions (
              account_fingerprint, trade_date, broker_id, code, side,
              delta_filled_qty, derived_avg_price, delta_estimated_tax_won, strategy_id, observed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            'acct-vts-fp',
            '20261221',
            'VTS-ATTR-BAD-9999',
            '005930',
            'buy',
            0,
            71_000,
            0,
            genome.id,
            '2026-12-21T09:15:00+09:00',
          );
      } finally {
        wsDbCorrupt.close();
      }

      const corruptedScopedBasis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
        attribution,
      });
      assert.equal(corruptedScopedBasis.backtestDataIntegrity.passed, false);
      assert.equal(corruptedScopedBasis.backtestEvidence, null);
      assert.equal(corruptedScopedBasis.forwardExecutionVerification.passed, false);
      assert.ok(
        corruptedScopedBasis.backtestDataIntegrity.failures.some((f) =>
          f.includes('VTS-ATTR-BAD-9999'),
        ),
        '손상된 후보 귀속 브로커 행의 식별자가 Stage 1 진단 사유에 포함되어야 합니다.',
      );
      assert.ok(
        corruptedScopedBasis.forwardExecutionVerification.failures.some((f) =>
          f.includes('VTS-ATTR-BAD-9999'),
        ),
        '손상된 후보 귀속 브로커 행의 식별자가 Stage 2 진단 사유에 포함되어야 합니다.',
      );

      // G) [M4-2 회귀] evalTrades와 (date, code, side, qty)가 일치하는 매도 브로커 실체결의 매도세가 위조된 경우
      //    Stage 1·Stage 2 모두 즉시 Fail-Closed 차단 및 rawExecutionDiagnostics.status !== 'VERIFIED_OK'
      const sellEvalTrade = evalTrades.find((tr) => tr.side === 'sell');
      assert.ok(sellEvalTrade, 'M4-2 회귀 검증용 매도 평가 거래가 존재해야 합니다.');
      const barByDate = new Map(loaded.universe.assets[0]!.bars.map((b) => [b.date, b] as const));
      const sellBar = barByDate.get(sellEvalTrade.date)!;
      const wsDbM42 = new DatabaseSync(wsPath);
      try {
        wsDbM42.exec(`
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
        const insM42 = wsDbM42.prepare(`
          INSERT INTO broker_executions (
            execution_id, broker_order_id, status, date, code, side,
            qty, filled_qty, remaining_qty, filled_price, filled_at, reported_sell_tax
          ) VALUES (?, ?, 'filled', ?, ?, ?, ?, ?, 0, ?, ?, ?)
        `);
        const wrongTax = calcSellTax(sellBar.open * sellEvalTrade.qty, false) + 100;
        const isoKst = `${sellEvalTrade.date.slice(0, 4)}-${sellEvalTrade.date.slice(4, 6)}-${sellEvalTrade.date.slice(6, 8)}T09:05:00+09:00`;
        insM42.run(
          'EXEC-M42-WRONG-TAX',
          'ORD-M42-WRONG-TAX',
          sellEvalTrade.date,
          sellEvalTrade.code,
          sellEvalTrade.side,
          sellEvalTrade.qty,
          sellEvalTrade.qty,
          sellBar.open,
          isoKst,
          wrongTax,
        );
      } finally {
        wsDbM42.close();
      }

      const m42Basis = deriveServerRawExecutionBasis(wsPath, loaded.universe, evalTrades, {
        store: noLedgerStore,
        attribution,
      });
      assert.equal(m42Basis.backtestDataIntegrity.passed, false);
      assert.equal(m42Basis.backtestEvidence, null);
      assert.equal(m42Basis.evidence, null);
      assert.equal(m42Basis.forwardExecutionVerification.passed, false);
      assert.equal(m42Basis.rawExecutionDiagnostics.status, 'BROKER_EXECUTION_MISSING');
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

    // 6) [1R m5] 타 패밀리(synthetic) 추가 실행 후 동일 observed_daily 후보 재평가 시 artifactHash 불변 검증
    const synthRun2Res = await post('/api/research/runs', {
      datasetId: 'synthetic-regime-benchmark',
      seed: 'p0a-e2e-synth-after-cand',
      budgetPreset: 'quick',
    });
    assert.equal(synthRun2Res.status, 202);
    const synthRun2Id = ((await synthRun2Res.json()) as any).run.id as string;
    const synth2Done = await waitDone(synthRun2Id);
    assert.equal(synth2Done.run.state, 'completed');

    const candRepeatRes = await post(`/api/research/runs/${obsRun1Id}/candidates`, {
      genomeId: activeGenome.id,
    });
    assert.equal(candRepeatRes.status, 200);
    const candRepeat = ((await candRepeatRes.json()) as any).candidate as Record<string, any>;
    assert.equal(
      candRepeat.artifactHash,
      cand.artifactHash,
      '타 패밀리(synthetic) 시행이 증가해도 동일 observed_daily 후보의 artifactHash는 불변이어야 합니다.',
    );
    assert.deepEqual(candRepeat.evidence, cand.evidence);
    assert.equal('trialsCumulativeByFamily' in candRepeat.evidence, false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    opStore.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[PR-0A 1R B1] Stage 2 미충족 candidate(eligible=1, armingEligible=false)는 Plane P 오토파일럿 SignalBook/readPromotedStudioCandidates에서 완전 차단되고 paper_probation(armingEligible=true)만 편입된다', async () => {
  const genomeBlocked = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 3, slow: 10 },
    origin: 'b1_blocked_candidate',
  });
  const genomeArmed = fromLegacyStrategy({
    code: '005930',
    rule: { kind: 'ma_crossover', maType: 'sma', fast: 3, slow: 10 },
    origin: 'b1_armed_paper_probation',
  });

  // 1) SignalBook 소비자 경계 직접 검증
  const stage1OnlyInput: PromotedStudioCandidateInput = {
    candidateId: 'cand-stage1-only',
    genomeId: genomeBlocked.id,
    stage: 'candidate',
    eligible: true,
    armingEligible: false,
    artifactHash: '1'.repeat(64),
    datasetSha: '2'.repeat(64),
    genome: genomeBlocked,
  };
  const armingFalsePaperInput: PromotedStudioCandidateInput = {
    candidateId: 'cand-arming-false-paper',
    genomeId: genomeBlocked.id,
    stage: 'paper_probation',
    eligible: true,
    armingEligible: false,
    artifactHash: '3'.repeat(64),
    datasetSha: '2'.repeat(64),
    genome: genomeBlocked,
  };
  const stage2PassedInput: PromotedStudioCandidateInput = {
    candidateId: 'cand-stage2-passed',
    genomeId: genomeArmed.id,
    stage: 'paper_probation',
    eligible: true,
    armingEligible: true,
    artifactHash: '4'.repeat(64),
    datasetSha: '2'.repeat(64),
    genome: genomeArmed,
  };

  assert.equal(isAutopilotArmableStudioCandidate(stage1OnlyInput), false);
  assert.equal(isAutopilotArmableStudioCandidate(armingFalsePaperInput), false);
  assert.equal(isAutopilotArmableStudioCandidate(stage2PassedInput), true);

  // 마지막 봉(index 19)에서 단기 SMA(3)이 장기 SMA(10)을 정확히 상향 돌파하도록 일봉 구성(매수 +1표 유도)
  const bars = Array.from({ length: 20 }, (_, i) => {
    const close = i < 19 ? 70_000 - i * 200 : 78_000;
    return {
      code: '005930',
      date: `202611${String(1 + i).padStart(2, '0')}`,
      open: close,
      high: close + 200,
      low: close - 200,
      close,
      volume: 1_000_000,
      adjustment: 'adjusted' as const,
      source: 'kis-rest' as const,
      collectedAt: '2026-12-18T00:00:00.000Z',
    };
  });
  const barsMap = new Map([['005930', bars]]);

  const blockedRes = evaluateStudioBridgeForSymbol('005930', barsMap, undefined, [
    stage1OnlyInput,
    armingFalsePaperInput,
  ]);
  assert.equal(blockedRes.vote, 0, 'Stage 2 미충족 candidate 또는 armingEligible=false 후보는 절대 투표해서는 안 됩니다.');
  assert.equal(blockedRes.evidence, null);

  const allowedRes = evaluateStudioBridgeForSymbol('005930', barsMap, undefined, [
    stage1OnlyInput,
    stage2PassedInput,
  ]);
  assert.equal(allowedRes.vote, 1);
  assert.equal(allowedRes.evidence?.candidateId, 'cand-stage2-passed');

  // 2) HTTP 서버(makeServer)의 readPromotedStudioCandidates 실제 SQLite 경계 검증
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-p0a-b1-http-'));
  const wsPath = join(tmpDir, 'workspace.sqlite');
  const resPath = join(tmpDir, 'research.sqlite');
  try {
    const resStore = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      resStore.saveGenome({ rawGenome: genomeBlocked, lineageId: 'lin-b1-blocked' });
      resStore.saveGenome({ rawGenome: genomeArmed, lineageId: 'lin-b1-armed' });
      const { run } = resStore.createOrReplayRun({
        idempotencyKey: null,
        requestHash: 'req-b1-http',
        datasetId: 'observed-daily-local',
        datasetKind: 'observed_daily_adjusted',
        datasetSha: 'a'.repeat(64),
        seed: 'b1-seed',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: genomeBlocked.id,
        lineageId: 'lin-b1-blocked',
        config: {},
      });
      // Stage 1만 통과(eligible=1, recommendedStage='candidate', armingEligible=false)
      resStore.insertCandidate({
        id: 'cand-b1-stage1-only',
        runId: run.id,
        genomeId: genomeBlocked.id,
        artifactHash: '5'.repeat(64),
        eligible: true,
        recommendedStage: 'candidate',
        armingEligible: false,
        stage2RequiredForArming: true,
        primaryReason: null,
        reasons: [],
        compatibleContractDto: null,
        evidence: {
          datasetSha: 'a'.repeat(64),
          armingEligible: false,
          stage2RequiredForArming: true,
          backtestDataIntegrity: { passed: true },
          forwardExecutionVerification: { passed: false, source: 'none', verifiedExecutions: 0 },
        },
        createdAt: '2026-12-18T00:00:00.000Z',
      });
      // paper_probation이지만 armingEligible=false로 모순 기록된 행도 Fail-Closed 차단
      resStore.insertCandidate({
        id: 'cand-b1-paper-arming-false',
        runId: run.id,
        genomeId: genomeBlocked.id,
        artifactHash: '6'.repeat(64),
        eligible: true,
        recommendedStage: 'paper_probation',
        armingEligible: false,
        stage2RequiredForArming: true,
        primaryReason: null,
        reasons: [],
        compatibleContractDto: null,
        evidence: {
          datasetSha: 'a'.repeat(64),
          armingEligible: false,
          stage2RequiredForArming: true,
          forwardExecutionVerification: { passed: false },
        },
        createdAt: '2026-12-18T00:01:00.000Z',
      });
      // Stage 2 통과(paper_probation + armingEligible=true)
      resStore.insertCandidate({
        id: 'cand-b1-stage2-armed',
        runId: run.id,
        genomeId: genomeArmed.id,
        artifactHash: '7'.repeat(64),
        eligible: true,
        recommendedStage: 'paper_probation',
        armingEligible: true,
        stage2RequiredForArming: false,
        primaryReason: null,
        reasons: [],
        compatibleContractDto: null,
        evidence: {
          datasetSha: 'a'.repeat(64),
          armingEligible: true,
          stage2RequiredForArming: false,
          backtestDataIntegrity: { passed: true },
          forwardExecutionVerification: { passed: true, source: 'kis_vts_broker_executions', verifiedExecutions: 10 },
        },
        createdAt: '2026-12-18T00:02:00.000Z',
      });

      // [R2 B1 에지 케이스]
      // 1) genome.stage='paper_probation'이어도 candidate의 recommended_stage가 'arena'/'candidate'이면 무조건 차단
      // 2) recommended_stage='paper_probation'이어도 evidence_json이 손상(비JSON 또는 비객체 배열)되면 Fail-Closed 차단
      const rawB1Db = (resStore as unknown as { db: DatabaseSync }).db;
      rawB1Db
        .prepare("UPDATE main.research_genomes SET stage = 'paper_probation' WHERE genome_id = ?")
        .run(genomeBlocked.id);
      const insRawCand = rawB1Db.prepare(`
        INSERT INTO main.research_candidates (
          id, run_id, genome_id, artifact_hash, eligible, recommended_stage,
          primary_reason, reasons_json, compatible_contract_dto_json, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, 1, ?, NULL, '[]', NULL, ?, ?)
      `);
      insRawCand.run(
        'cand-b1-genome-paper-but-arena',
        run.id,
        genomeBlocked.id,
        '8'.repeat(64),
        'arena',
        JSON.stringify({ datasetSha: 'a'.repeat(64), armingEligible: true }),
        '2026-12-18T00:03:00.000Z',
      );
      insRawCand.run(
        'cand-b1-malformed-evidence-json',
        run.id,
        genomeBlocked.id,
        '9'.repeat(64),
        'paper_probation',
        '{corrupted-json-not-parseable',
        '2026-12-18T00:04:00.000Z',
      );
      insRawCand.run(
        'cand-b1-array-evidence-json',
        run.id,
        genomeBlocked.id,
        '0'.repeat(64),
        'paper_probation',
        '[1,2,3]',
        '2026-12-18T00:05:00.000Z',
      );
    } finally {
      resStore.close();
    }

    const loadedPromoted = readPromotedStudioCandidatesFromResearchDb(wsPath, resPath);
    assert.equal(loadedPromoted.length, 1);
    assert.equal(loadedPromoted[0]?.candidateId, 'cand-b1-stage2-armed');
    assert.equal(loadedPromoted[0]?.stage, 'paper_probation');
    assert.equal(loadedPromoted[0]?.armingEligible, true);

    // 실제 SignalBook 투표까지 통과시켜 Stage 2 미충족 후보가 전혀 편입되지 않았음을 최종 확인
    const bridged = evaluateStudioBridgeForSymbol('005930', barsMap, undefined, loadedPromoted);
    assert.equal(bridged.vote, 1);
    assert.equal(bridged.evidence?.candidateId, 'cand-b1-stage2-armed');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[PR-0A 1R m2 · m3 · TOCTOU] datasetFamily/datasetKind 교차검증, 이관 DB NULL 집계 일관성, 동시 시행 TOCTOU(동일 패밀리 drift vs 타 패밀리 무영향) 검증', async () => {
  // 1) [m2] datasetFamily와 datasetKind 교차검증 및 알 수 없는 입력 Fail-Closed 예외 검증
  assert.throws(
    () =>
      resolveDatasetFamily({
        datasetKind: 'observed_daily_adjusted',
        datasetFamily: 'synthetic',
      }),
    /DATASET_FAMILY_MISMATCH/,
  );
  assert.throws(
    () =>
      resolveDatasetFamily({
        datasetKind: 'synthetic_regime_benchmark',
        datasetFamily: 'observed_daily',
      }),
    /DATASET_FAMILY_MISMATCH/,
  );
  assert.throws(
    () =>
      resolveDatasetFamily({
        datasetId: 'unknown-unregistered-dataset',
      }),
    /UNRECOGNIZED_DATASET_FAMILY/,
  );

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-p0a-m2-m3-toctou-'));
  const wsPath = join(tmpDir, 'ws.sqlite');
  const resPath = join(tmpDir, 'res.sqlite');

  try {
    seedDualObservedDailyDb(wsPath, 800);
    clearObservedDatasetCache();
    const loaded = loadObservedDailyDataset(wsPath, { bypassCache: true });
    assert.ok(loaded.universe);

    const store = new ResearchStore({ researchDbPath: resPath, workspaceDbPath: wsPath });
    try {
      const genome = fromLegacyStrategy({
        code: '005930',
        rule: { kind: 'ma_crossover', maType: 'ema', fast: 5, slow: 18 },
        origin: 'toctou_m2_m3_test',
      });
      store.saveGenome({ rawGenome: genome, lineageId: 'lin-toctou' });

      // createOrReplayRun에서 불일치 datasetFamily 지정 시 400 DATASET_FAMILY_MISMATCH 거부
      assert.throws(
        () =>
          store.createOrReplayRun({
            idempotencyKey: null,
            requestHash: 'bad-family-req',
            datasetId: 'observed-daily-local',
            datasetKind: 'observed_daily_adjusted',
            datasetFamily: 'synthetic',
            datasetSha: loaded.summary.datasetSha,
            seed: 'bad-fam',
            mode: 'evolution',
            budgetPreset: 'quick',
            parentGenomeId: genome.id,
            lineageId: 'lin-toctou',
            config: {},
          }),
        /DATASET_FAMILY_MISMATCH/,
      );

      // 2) [m3] 이관 DB에서 구버전 프로세스가 dataset_family=NULL로 삽입한 행도
      //    countCumulativeTrials(family)와 countCumulativeTrialsByFamily()가 100% 동일하게 귀속 집계함
      const { run: obsRun } = store.createOrReplayRun({
        idempotencyKey: null,
        requestHash: 'obs-run-req',
        datasetId: 'observed-daily-local',
        datasetKind: 'observed_daily_adjusted',
        datasetSha: loaded.summary.datasetSha,
        seed: 'obs-seed-m3',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: genome.id,
        lineageId: 'lin-toctou',
        config: {},
      });
      const leasedObs = store.acquireRunLease(obsRun.id)!;
      const obsReg = store.registerTrialBeforeEval({
        runId: leasedObs.id,
        fencingToken: leasedObs.fencingToken,
        iteration: 0,
        trialKey: 'obs-k0',
        lineageId: 'lin-toctou',
        genome,
        genomeId: genome.id,
        parentGenomeId: null,
        family: genome.family,
        unconstrained: genome.risk.unconstrained,
      });
      assert.equal(obsReg.allowed, true);
      assert.ok(obsReg.trialId);

      // 완료 상태로 전환 후(scored trial 준비) 이관 DB 시나리오: dataset_family NULL 강제 모의
      const holdoutDays = Math.max(25, Math.floor(loaded.universe.dates.length * 0.2));
      const trainDays = loaded.universe.dates.length - holdoutDays;
      const devUniverse = sliceUniverseByIndex(loaded.universe, 0, trainDays);
      const devSim = simulateStrategy(devUniverse, genome, {
        initialCapital: 100_000_000,
        friction: DEFAULT_FRICTION_CONFIG,
      });
      const emptyWfo = {
        folds: [],
        holdoutStart: trainDays,
        holdoutEnd: loaded.universe.dates.length,
        oosPositiveFoldRatio: 0.7,
        meanOosReturnPct: 1,
        medianOosReturnPct: 1,
        combinedOosDates: [],
        combinedOosReturns: [],
      };
      const realEval = evaluateSimulation(devSim, { nBudget: 1, nCumulative: 1 });
      const stressSummary = {
        cost1xReturnPct: realEval.metrics.totalReturnPct,
        cost2xReturnPct: realEval.metrics.totalReturnPct,
        cost3xReturnPct: realEval.metrics.totalReturnPct,
        cost1xMaxDrawdown: realEval.metrics.maxDrawdown,
        cost2xMaxDrawdown: realEval.metrics.maxDrawdown,
        cost3xMaxDrawdown: realEval.metrics.maxDrawdown,
        cost1xSharpe: realEval.metrics.sharpe,
        cost2xSharpe: realEval.metrics.sharpe,
        cost3xSharpe: realEval.metrics.sharpe,
        survived2x: realEval.metrics.totalReturnPct > 0,
        survived3x: realEval.metrics.totalReturnPct > 0,
      };
      store.scoreRegisteredTrial({
        runId: leasedObs.id,
        fencingToken: leasedObs.fencingToken,
        trialId: obsReg.trialId,
        lineageId: 'lin-toctou',
        genome,
        parentGenomeId: null,
        trainScore: realEval.totalScore,
        holdoutScore: realEval.totalScore,
        evaluation: realEval,
        ablation: null,
        guardrailEvidence: [],
        wfo: emptyWfo,
        cpcv: null,
        stress: stressSummary,
        trialEvidence: {
          datasetSha: loaded.summary.datasetSha!,
          datasetKind: 'observed_daily_adjusted',
          datasetFamily: 'observed_daily',
          tradingDays: loaded.universe.dates.length,
          trainDays,
          holdoutDays,
          nBudget: 1,
          nCumulative: 1,
          evaluation: realEval,
          wfo: emptyWfo,
          stress: stressSummary,
        },
        checkpoint: {
          iteration: 0,
          currentGenomeId: genome.id,
          currentChampionGenomeId: genome.id,
          currentChampionDetScore: 80,
          currentChampionCumScore: 80,
          currentChampionHoldoutScore: 75,
          unconstrainedWinnerFlag: true,
          triedHypotheses: [],
          seenGenomeIds: [genome.id],
        },
      });
      store.completeRun({
        runId: leasedObs.id,
        fencingToken: leasedObs.fencingToken,
        datasetSha: loaded.summary.datasetSha!,
        summary: {
          status: 'ok',
          datasetId: 'observed-daily-local',
          datasetKind: 'observed_daily_adjusted',
          datasetFamily: 'observed_daily',
          datasetSha: loaded.summary.datasetSha!,
          tradingDays: loaded.universe.dates.length,
          trainDays,
          holdoutDays,
          completedIterations: 1,
          totalIterations: 1,
          championGenomeId: genome.id,
          championHash: 'h',
          championScore: 80,
          championHoldoutScore: 75,
          nBudget: 1,
          nCumulative: 1,
        },
      });

      // 구형 이관 DB처럼 dataset_family 컬럼이 nullable인 별도 DB에서 NULL 행 삽입 후 일관 집계 확인
      const nullCompatPath = join(tmpDir, 'null-compat.sqlite');
      const rawNullDb = new DatabaseSync(nullCompatPath);
      try {
        rawNullDb.exec(`
          CREATE TABLE research_runs (
            id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE, request_hash TEXT NOT NULL,
            state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, lease_owner TEXT,
            lease_expires_at TEXT, fencing_token INTEGER NOT NULL DEFAULT 0,
            dataset_id TEXT NOT NULL, dataset_kind TEXT NOT NULL, dataset_sha TEXT,
            seed TEXT NOT NULL, mode TEXT NOT NULL, budget_preset TEXT NOT NULL,
            parent_genome_id TEXT, config_json TEXT NOT NULL, progress_json TEXT NOT NULL,
            checkpoint_json TEXT, summary_json TEXT, error_code TEXT,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          CREATE TABLE research_trials (
            trial_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, trial_key TEXT,
            lineage_id TEXT NOT NULL, genome_id TEXT NOT NULL, parent_genome_id TEXT,
            family TEXT NOT NULL, unconstrained INTEGER NOT NULL, status TEXT NOT NULL,
            train_score REAL, holdout_score REAL, metric_vector_json TEXT,
            hard_gates_passed INTEGER, gate_failures_json TEXT, genome_json TEXT,
            trial_evidence_json TEXT, created_at TEXT NOT NULL
          );
        `);
        const now = '2026-12-18T00:00:00.000Z';
        rawNullDb
          .prepare(
            `INSERT INTO research_runs (
              id, request_hash, state, dataset_id, dataset_kind, seed, mode, budget_preset,
              config_json, progress_json, created_at, updated_at
            ) VALUES ('run-null-obs', 'rh', 'completed', 'observed-daily-local', 'observed_daily_adjusted', 's', 'evolution', 'quick', '{}', '{}', ?, ?)`,
          )
          .run(now, now);
      } finally {
        rawNullDb.close();
      }
      const migratedStore = new ResearchStore({ researchDbPath: nullCompatPath, workspaceDbPath: wsPath });
      try {
        // 마이그레이션 후 구버전 프로세스가 dataset_family=NULL로 삽입한 시나리오 모의
        const internalDb = (migratedStore as unknown as { db: DatabaseSync }).db;
        internalDb
          .prepare(
            `INSERT INTO main.research_trials (
              trial_id, run_id, dataset_family, lineage_id, genome_id, family, unconstrained, status, created_at
            ) VALUES ('tr-null-legacy', 'run-null-obs', NULL, 'lin', 'gen', 'single_rule', 1, 'scored', '2026-12-18T00:00:00.000Z')`,
          )
          .run();
        assert.equal(migratedStore.countCumulativeTrials('observed_daily'), 1);
        assert.equal(migratedStore.countCumulativeTrialsByFamily().observed_daily, 1);
        assert.equal(migratedStore.countCumulativeTrials('synthetic'), 0);
        assert.equal(migratedStore.countCumulativeTrialsByFamily().synthetic, 0);
      } finally {
        migratedStore.close();
      }

      // 3) [TOCTOU] insertCandidateIfTrialsMatch:
      //    - beforePersistHook 중 타 패밀리(synthetic) 시행 추가 시 drift 미발생(1회 시도 커밋, observed nCumulative=1 유지)
      //    - beforePersistHook 중 동일 패밀리(observed_daily) 시행 추가 시 drift 감지 후 최신 nCumulative=2로 재평가 커밋
      const { run: synthConcurrentRun } = store.createOrReplayRun({
        idempotencyKey: null,
        requestHash: 'synth-concurrent-req',
        datasetId: 'synthetic-regime-benchmark',
        datasetKind: 'synthetic_regime_benchmark',
        datasetSha: 'sha-synth',
        seed: 's-conc',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: genome.id,
        lineageId: 'lin-toctou',
        config: {},
      });
      const leasedSynth = store.acquireRunLease(synthConcurrentRun.id)!;

      let crossFamilyHookCalls = 0;
      const candCrossFamily = await evaluateAndCreateCandidate({
        store,
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => wsPath,
        runId: obsRun.id,
        genomeId: genome.id,
        beforePersistHook: (attempt) => {
          crossFamilyHookCalls += 1;
          if (attempt === 0) {
            store.registerTrialBeforeEval({
              runId: leasedSynth.id,
              fencingToken: leasedSynth.fencingToken,
              iteration: 0,
              trialKey: 'synth-concurrent-0',
              lineageId: 'lin-toctou',
              genome,
              genomeId: genome.id,
              parentGenomeId: null,
              family: genome.family,
              unconstrained: genome.risk.unconstrained,
            });
          }
        },
      });
      assert.equal(crossFamilyHookCalls, 1, '타 패밀리(synthetic) 동시 시행은 observed_daily 후보 커밋 drift를 유발하지 않아야 합니다.');
      assert.equal(candCrossFamily.evidence.nCumulative, 1);

      // 동일 패밀리(observed_daily) 동시 시행 주입 -> 1회차 drift 감지 후 2회차에 nCumulative=2로 재평가 커밋
      const { run: obsConcurrentRun } = store.createOrReplayRun({
        idempotencyKey: null,
        requestHash: 'obs-concurrent-req',
        datasetId: 'observed-daily-local',
        datasetKind: 'observed_daily_adjusted',
        datasetSha: loaded.summary.datasetSha,
        seed: 'obs-conc',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: genome.id,
        lineageId: 'lin-toctou',
        config: {},
      });
      const leasedObsConc = store.acquireRunLease(obsConcurrentRun.id)!;

      let sameFamilyHookCalls = 0;
      const candSameFamily = await evaluateAndCreateCandidate({
        store,
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => wsPath,
        runId: obsRun.id,
        genomeId: genome.id,
        beforePersistHook: (attempt) => {
          sameFamilyHookCalls += 1;
          if (attempt === 0) {
            store.registerTrialBeforeEval({
              runId: leasedObsConc.id,
              fencingToken: leasedObsConc.fencingToken,
              iteration: 0,
              trialKey: 'obs-concurrent-0',
              lineageId: 'lin-toctou',
              genome,
              genomeId: genome.id,
              parentGenomeId: null,
              family: genome.family,
              unconstrained: genome.risk.unconstrained,
            });
          }
        },
      });
      assert.equal(sameFamilyHookCalls, 2, '동일 패밀리(observed_daily) 동시 시행 시 TOCTOU drift를 감지해 최신 nCumulative로 재평가해야 합니다.');
      assert.equal(candSameFamily.evidence.nCumulative, 2);
      assert.ok(devSim.trades.length >= 0);
    } finally {
      store.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
