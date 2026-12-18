/**
 * Phase 2 Slice PR-2B-ts 통합 테스트:
 * 1. `shared/quant/ai-alpha/multi-asset-adapter.ts` (trainedThroughDate·Holdout·foldOosScores·하드 캡·No-Trade Buffer·시뮬레이터 직결)
 * 2. `scripts/run-ai-alpha-arena.ts` CLI Holdout 봉인 가드
 * 3. `server/autopilot/signal-book.ts` `evaluateAiAlphaShadowAdapter` 및 발주 영향 0 비트 단위 회귀
 * 4. `server/research/ai-alpha-store.ts` & `routes.ts` 읽기 전용 API 3종 (GET 전용·405·경로 탐색·심링크·라이브 DB 거부·마스킹)
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadWarehouseTape, parseCliArgs } from '../scripts/run-ai-alpha-arena.ts';
import {
  buildAutopilotSignalBook,
  evaluateAiAlphaShadowAdapter,
  type AiAlphaShadowAdapterResult,
} from '../server/autopilot/signal-book.ts';
import type { KisClient } from '../server/kis.ts';
import {
  AiAlphaStorePathError,
  readAiAlphaArtifactsView,
  resolveSafeAiAlphaRootDir,
} from '../server/research/ai-alpha-store.ts';
import { createResearchMount } from '../server/research/routes.ts';
import { Store } from '../server/store.ts';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import { addDays, type StoredBar } from '../shared/market-data.ts';
import type { ConnectionState } from '../shared/model.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import {
  ArtifactValidationError,
  LookAheadViolationError,
  MAX_ARTIFACT_JSON_BYTES,
  buildAiAlphaMultiAssetAdapter,
  computeArtifactId,
  loadVerifiedAiAlphaArtifact,
  parseAiAlphaArtifactV1,
  type AiAlphaModelArtifactV1,
} from '../shared/quant/ai-alpha/index.ts';
import {
  runPortfolioSimulation,
  type MultiAssetStrategyDefinition,
} from '../shared/research/alpha-2024-2026-engine.ts';
import type { AlignedAssetSeries, MacroSeriesMap } from '../shared/research/alpha-2024-2026-types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'tests', 'fixtures', 'ai-alpha-golden-sample.json');
const ARENA_SCRIPT = resolve(REPO_ROOT, 'scripts', 'run-ai-alpha-arena.ts');

interface GoldenFixture {
  readonly artifactRawJson: string;
  readonly artifactId: string;
  readonly asOfDate: string;
  readonly vectors: readonly { readonly features: readonly (number | null)[] }[];
}

function loadFixture(): GoldenFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as GoldenFixture;
}

function makeGate1PassedArtifact(fixture: GoldenFixture): {
  rawJson: string;
  artifact: AiAlphaModelArtifactV1;
} {
  const obj = JSON.parse(fixture.artifactRawJson) as Record<string, unknown>;
  const summary = { ...((obj.oosAuditSummary as Record<string, unknown>) ?? {}) };
  summary.killCriteria = { overallGate1: 'PASS' };
  obj.oosAuditSummary = summary;
  obj.artifactId = computeArtifactId(obj);
  const rawJson = JSON.stringify(obj);
  return { rawJson, artifact: parseAiAlphaArtifactV1(obj) };
}

function makeFakeHistory(closeSeries: readonly number[], dayIndex: number) {
  return {
    returnPct: (lookback: number) => {
      if (dayIndex < lookback + 1) return null;
      const latest = closeSeries[dayIndex - 1];
      const prev = closeSeries[dayIndex - 1 - lookback];
      return prev > 0 ? ((latest / prev) - 1) * 100 : null;
    },
  };
}

test('multi-asset-adapter: trainedThroughDate·Holdout·foldOosScores 가드 및 하드 캡·No-Trade Buffer 검증', () => {
  const fixture = loadFixture();
  const artifact = loadVerifiedAiAlphaArtifact(fixture.artifactRawJson);
  const trainedThrough = artifact.trainedThroughDate;

  // 1) 기본 모드: signalDate <= trainedThroughDate 거부
  const baseAdapter = buildAiAlphaMultiAssetAdapter(artifact, {
    [trainedThrough]: { '005930': 1.0 },
  });
  const baseRunner = baseAdapter.createRunner();
  assert.throws(
    () =>
      baseRunner({
        dayIndex: 1,
        evalDate: '20250901',
        prevDate: trainedThrough.replaceAll('-', ''),
        history: () => null,
        eligibleCodes: ['005930'],
      }),
    (err) => err instanceof LookAheadViolationError,
  );

  // 2) Holdout 봉인 가드: allowHoldout=false일 때 2025-10-13 거부
  assert.throws(
    () =>
      baseAdapter.createRunner()({
        dayIndex: 1,
        evalDate: '20251013',
        prevDate: '20251010',
        history: () => null,
        eligibleCodes: ['005930'],
      }),
    (err) => err instanceof LookAheadViolationError,
  );

  // 3) foldOosScores 모드: 유효 폴드 허용, 폴드 중첩·trainEnd>=testStart·미등록 날짜 거부
  assert.throws(
    () =>
      buildAiAlphaMultiAssetAdapter(artifact, {
        mode: 'foldOosScores',
        folds: [{ foldId: 0, trainEndDate: '2024-01-10', testStartDate: '2024-01-10', testEndDate: '2024-02-01' }],
        foldIdByDate: {},
        scoresByDate: {},
      }),
    (err) => err instanceof LookAheadViolationError,
  );
  assert.throws(
    () =>
      buildAiAlphaMultiAssetAdapter(artifact, {
        mode: 'foldOosScores',
        folds: [
          { foldId: 0, trainEndDate: '2023-12-01', testStartDate: '2024-01-01', testEndDate: '2024-01-20' },
          { foldId: 1, trainEndDate: '2024-01-01', testStartDate: '2024-01-20', testEndDate: '2024-02-01' },
        ],
        foldIdByDate: {},
        scoresByDate: {},
      }),
    (err) => err instanceof ArtifactValidationError,
  );

  // 미매핑 날짜 스코어 거부
  const badFoldAdapter = buildAiAlphaMultiAssetAdapter(artifact, {
    mode: 'foldOosScores',
    folds: [{ foldId: 0, trainEndDate: '2023-12-01', testStartDate: '2024-01-02', testEndDate: '2024-01-31' }],
    foldIdByDate: {},
    scoresByDate: { '2024-01-03': { '005930': 1.0 } },
  });
  assert.throws(
    () =>
      badFoldAdapter.createRunner()({
        dayIndex: 1,
        evalDate: '20240104',
        prevDate: '20240103',
        history: () => null,
        eligibleCodes: ['005930'],
      }),
    (err) => err instanceof LookAheadViolationError,
  );

  // 4) 하드 캡(krx_stock_s <= 0.12) & 5일 트랜치 램프업
  const cappedAdapter = buildAiAlphaMultiAssetAdapter(
    artifact,
    {
      mode: 'foldOosScores',
      folds: [{ foldId: 0, trainEndDate: '2023-12-01', testStartDate: '2024-01-02', testEndDate: '2024-01-31' }],
      foldIdByDate: {
        '2024-01-02': 0,
        '2024-01-03': 0,
        '2024-01-04': 0,
        '2024-01-05': 0,
        '2024-01-08': 0,
        '2024-01-09': 0,
      },
      scoresByDate: {
        '2024-01-02': { '005930': 2.0, '000660': 1.0 },
        '2024-01-03': { '005930': 2.0, '000660': 1.0 },
        '2024-01-04': { '005930': 2.0, '000660': 1.0 },
        '2024-01-05': { '005930': 2.0, '000660': 1.0 },
        '2024-01-08': { '005930': 2.0, '000660': 1.0 },
        '2024-01-09': { '005930': 1.9, '000660': 1.1 },
      },
    },
    { maxWeight: 0.9, topK: 2, tranches: 5, noTradeBufferBps: 0, useDynamicExposure: false },
  );
  const dates = [
    ['20240103', '20240102'],
    ['20240104', '20240103'],
    ['20240105', '20240104'],
    ['20240108', '20240105'],
    ['20240109', '20240108'],
  ];
  const r0 = cappedAdapter.createRunner();
  let lastPlan = r0({ dayIndex: 0, evalDate: '20240102', prevDate: null, history: () => null, eligibleCodes: ['005930', '000660'] });
  for (let i = 0; i < dates.length; i += 1) {
    lastPlan = r0({
      dayIndex: i + 1,
      evalDate: dates[i][0],
      prevDate: dates[i][1],
      history: () => makeFakeHistory([100, 101, 102, 103, 104, 105], i + 1),
      eligibleCodes: ['005930', '000660'],
    });
  }
  const expectedCap = artifact.track === 'krx_stock_s' ? 0.12 : 0.25;
  assert.ok(lastPlan.openTargetWeights !== null);
  for (const w of Object.values(lastPlan.openTargetWeights!)) {
    assert.ok(w <= expectedCap + 1e-12, `비중 상한 위반: ${w} > ${expectedCap}`);
  }

  // 5) No-Trade Buffer (0bp vs 500bp): 큰 버퍼에서 미세 변화 시 목표 비중 유지
  const bufScores = {
    mode: 'foldOosScores' as const,
    folds: [{ foldId: 0, trainEndDate: '2023-12-01', testStartDate: '2024-01-02', testEndDate: '2024-01-31' }],
    foldIdByDate: { '2024-01-02': 0, '2024-01-03': 0 },
    scoresByDate: {
      '2024-01-02': { '005930': 2.0, '000660': 1.0 },
      '2024-01-03': { '005930': 1.99, '000660': 1.01 },
    },
  };
  const runBuf = (bps: number) => {
    const rr = buildAiAlphaMultiAssetAdapter(artifact, bufScores, {
      topK: 2,
      tranches: 5,
      noTradeBufferBps: bps,
      useDynamicExposure: false,
    }).createRunner();
    const p1 = rr({ dayIndex: 1, evalDate: '20240103', prevDate: '20240102', history: () => null, eligibleCodes: ['005930', '000660'] });
    const p2 = rr({ dayIndex: 2, evalDate: '20240104', prevDate: '20240103', history: () => null, eligibleCodes: ['005930', '000660'] });
    return { p1: p1.openTargetWeights!, p2: p2.openTargetWeights! };
  };
  const b0 = runBuf(0);
  const b500 = runBuf(500);
  assert.notDeepEqual(b0.p1, b0.p2);
  assert.deepEqual(b500.p1, b500.p2);
});

test('multi-asset-adapter: runPortfolioSimulation B군 마찰 시뮬레이터 직결 실행', () => {
  const fixture = loadFixture();
  const artifact = loadVerifiedAiAlphaArtifact(fixture.artifactRawJson);

  const cal = ['20240102', '20240103', '20240104', '20240105', '20240108', '20240109', '20240110'];
  const makeSeries = (code: string, base: number): AlignedAssetSeries => ({
    spec: {
      code,
      expectedName: code,
      tier: 'STOCK',
      role: 'kr_stock_1x',
      duplicateBenchmarkGroup: code,
      leveragePairFamily: null,
      leverageMultiple: 1,
      taxCategory: 'kr_equity_exempt',
      assetClassLabel: '국내주식 1x',
      instrumentKind: 'stock',
      sellTransactionTaxBps: 20,
    },
    actualName: code,
    firstBarDate: cal[0],
    lastBarDate: cal[cal.length - 1],
    median2023TradingValueWon: 50_000_000_000,
    mean2023TradingValueWon: 50_000_000_000,
    warmupBarsBefore2023: 0,
    warmupBarsBefore2024: 0,
    alignedBars: cal.map((d, i) => ({
      date: d,
      open: base + i * 100,
      high: base + i * 100 + 200,
      low: base + i * 100 - 100,
      close: base + i * 100 + 50,
      volume: 1_000_000,
      tradingValue: (base + i * 100 + 50) * 1_000_000,
    })),
  });

  const assetsByCode = new Map<string, AlignedAssetSeries>([
    ['005930', makeSeries('005930', 70_000)],
    ['000660', makeSeries('000660', 140_000)],
  ]);
  const macro: MacroSeriesMap = { SP500: [], NASDAQCOM: [], VIXCLS: [], DGS10: [] };
  const scores = {
    mode: 'foldOosScores' as const,
    folds: [{ foldId: 0, trainEndDate: '2023-12-20', testStartDate: '2024-01-02', testEndDate: '2024-01-10' }],
    foldIdByDate: Object.fromEntries(cal.map((d) => [`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`, 0])),
    scoresByDate: Object.fromEntries(
      cal.map((d) => [
        `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
        { '005930': 1.5, '000660': 0.5 },
      ]),
    ),
  };
  const strategy = buildAiAlphaMultiAssetAdapter(artifact, scores, {
    topK: 2,
    tranches: 3,
    noTradeBufferBps: 0,
    useDynamicExposure: false,
  }) as MultiAssetStrategyDefinition;

  const res = runPortfolioSimulation({
    calendarDates: cal,
    assetsByCode,
    eligibleCodes: ['005930', '000660'],
    macro,
    strategy,
    evalFrom: '20240103',
    evalTo: '20240110',
    costAndTax: {
      initialCapitalWon: 50_000_000,
      feeBps: 2,
      slippageBps: 5,
      adverseEtfTickRounding: true,
      taxMode: 'pretax',
      enforceAdvCapacityCap: true,
      maxOrderPctOf20dMedianAdv: 1.0,
      minEntry60dMedianAdvWon: 0,
    },
  });
  assert.equal(res.cashFloorViolations, 0);
  assert.ok(res.trades.length > 0);
});

test('run-ai-alpha-arena CLI: --allow-holdout-once 없이 2025-10-13 이후 평가 시 즉시 거부 (to 단독 및 SQL 물리 절단 포함)', () => {
  for (const [fromIso, toIso] of [
    ['2025-10-13', '2025-11-01'],
    ['2025-07-01', '2025-10-13'],
    ['2025-07-01', '2025-12-01'],
  ] as const) {
    assert.throws(
      () => {
        execFileSync(
          process.execPath,
          ['--import', 'tsx', ARENA_SCRIPT, '--from', fromIso, '--to', toIso],
          { encoding: 'utf8', stdio: 'pipe' },
        );
      },
      (err: unknown) => {
        const stderr = String((err as { stderr?: string })?.stderr ?? '');
        return stderr.includes('HOLDOUT_SEALED');
      },
      `HOLDOUT_SEALED 거부 누락: ${fromIso}..${toIso}`,
    );
  }

  // SQL 레벨 date < '2025-10-13' 물리 절단 회귀 테스트
  const tmpDir = mkdtempSync(join(tmpdir(), 'ai-alpha-arena-sql-'));
  try {
    const dbPath = join(tmpDir, 'warehouse.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE pit_daily_bars_dual (
          code TEXT, date TEXT, raw_c REAL, raw_v REAL,
          adj_o REAL, adj_h REAL, adj_l REAL, adj_c REAL, adj_v REAL, halted INTEGER
        );
        CREATE TABLE pit_universe_membership (
          as_of_quarter TEXT, code TEXT, track TEXT, is_delisted INTEGER
        );
        CREATE TABLE pit_macro_daily (series_id TEXT, date TEXT, value REAL);
      `);
      db.prepare('INSERT INTO pit_universe_membership VALUES (?, ?, ?, ?)').run('2025Q4', '005930', 'krx_stock_s', 0);
      // PIT 계약: 과거 분기의 is_delisted=1 정적 플래그 종목도 생존편향 없이 포함되어야 한다.
      db.prepare('INSERT INTO pit_universe_membership VALUES (?, ?, ?, ?)').run('2025Q4', '091990', 'krx_stock_s', 1);
      const insBar = db.prepare('INSERT INTO pit_daily_bars_dual VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const d of ['2025-10-10', '2025-10-13', '2025-10-14']) {
        insBar.run('005930', d, 70000, 1000, 70000, 71000, 69000, 70500, 1000, 0);
      }
      insBar.run('091990', '2025-10-10', 60000, 500, 60000, 61000, 59000, 60500, 500, 0);
      const insMacro = db.prepare('INSERT INTO pit_macro_daily VALUES (?, ?, ?)');
      for (const d of ['2025-10-10', '2025-10-13', '2025-10-14']) {
        insMacro.run('SP500', d, 5000);
      }
    } finally {
      db.close();
    }
    const tape = loadWarehouseTape(dbPath, '2025-10-13', { toIso: '2025-10-10' });
    assert.deepEqual(tape.calendarDates, ['20251010']);
    assert.deepEqual(
      tape.macro.SP500.map((m) => m.date),
      ['20251010'],
    );
    assert.ok(tape.stockCodes.includes('091990'), 'is_delisted=1 과거 PIT 멤버가 제외되면 안 됩니다');
    assert.ok(tape.membershipByQuarterTrack.get('2025Q4|krx_stock_s')?.has('091990'));

    // --stock-horizon / --etf-horizon 파싱 및 잘못된 값 거부
    const parsedH = parseCliArgs([
      '--ai-alpha-dir',
      tmpDir,
      '--stock-horizon',
      '20',
      '--etf-horizon',
      '5',
    ]);
    assert.equal(parsedH.stockHorizon, 20);
    assert.equal(parsedH.etfHorizon, 5);
    assert.throws(
      () => parseCliArgs(['--ai-alpha-dir', tmpDir, '--stock-horizon', '15']),
      /--stock-horizon/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('signal-book Shadow 어댑터: 상태 격리(unavailable/blocked_gate1/error/ok) 및 buildAutopilotSignalBook 발주 영향 0 회귀', async () => {
  const fixture = loadFixture();
  const baseArtifact = loadVerifiedAiAlphaArtifact(fixture.artifactRawJson);
  const { artifact: gate1Artifact } = makeGate1PassedArtifact(fixture);

  // 1) 미등록 -> unavailable
  const rUnavail = evaluateAiAlphaShadowAdapter({ artifact: null, asOfDate: fixture.asOfDate });
  assert.equal(rUnavail.shadowOnly, true);
  assert.equal(rUnavail.scoreContribution, 0);
  assert.equal(rUnavail.status, 'unavailable');

  // 2) Gate 1 미통과 -> blocked_gate1
  const rBlocked = evaluateAiAlphaShadowAdapter({
    artifact: baseArtifact,
    asOfDate: fixture.asOfDate,
    precomputedScoresBySymbol: { '005930': { alphaScore: 1.2, metaWinProb: 0.7, regimeProbs: [0.5, 0.3, 0.2] } },
  });
  assert.equal(rBlocked.shadowOnly, true);
  assert.equal(rBlocked.scoreContribution, 0);
  assert.equal(rBlocked.status, 'blocked_gate1');

  // 3) asOfDate <= trainedThroughDate -> error (예외 전파 금지)
  const rLookAhead = evaluateAiAlphaShadowAdapter({
    artifact: gate1Artifact,
    asOfDate: gate1Artifact.trainedThroughDate,
    precomputedScoresBySymbol: { '005930': { alphaScore: 1.2, metaWinProb: 0.7, regimeProbs: [0.5, 0.3, 0.2] } },
  });
  assert.equal(rLookAhead.shadowOnly, true);
  assert.equal(rLookAhead.scoreContribution, 0);
  assert.equal(rLookAhead.status, 'error');

  // 4) 잘못된 피처 길이 -> error (예외 전파 금지)
  const rBadFeat = evaluateAiAlphaShadowAdapter({
    artifact: gate1Artifact,
    asOfDate: fixture.asOfDate,
    featuresBySymbol: { '005930': [0.1] },
  });
  assert.equal(rBadFeat.shadowOnly, true);
  assert.equal(rBadFeat.scoreContribution, 0);
  assert.equal(rBadFeat.status, 'error');

  // 5) 정상 추론 -> ok (shadowOnly: true, scoreContribution: 0)
  const rOk = evaluateAiAlphaShadowAdapter({
    artifact: gate1Artifact,
    asOfDate: fixture.asOfDate,
    featuresBySymbol: { '005930': fixture.vectors[0].features },
    symbol: '005930',
  });
  assert.equal(rOk.shadowOnly, true);
  assert.equal(rOk.scoreContribution, 0);
  assert.equal(rOk.status, 'ok');
  assert.equal(rOk.artifactId, gate1Artifact.artifactId);
  assert.ok(rOk.alphaScore !== null && Number.isFinite(rOk.alphaScore));
  assert.equal(rOk.observations.length, 1);

  // 6) buildAutopilotSignalBook 비트 단위 100% 동일 회귀 테스트
  const tmpDir = mkdtempSync(join(tmpdir(), 'ai-alpha-shadow-sb-'));
  const store = new Store(join(tmpDir, 'workspace.sqlite'));
  try {
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://example.invalid/master',
        sha256: 'a'.repeat(64),
        collectedAt: '2026-12-02T08:00:00.000Z',
        rows: [
          { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '반도체', tradingHalted: false, liquidation: false },
          { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '반도체', tradingHalted: false, liquidation: false },
        ],
      },
    ]);
    store.update((s) => {
      s.watchlist = ['005930', '000660'];
    });
    const makeBars = (code: string, base: number): StoredBar[] => {
      const ds: string[] = [];
      let cur = '20261202';
      while (ds.length < 60) {
        if (isKrxTradingDay(`${cur.slice(0, 4)}-${cur.slice(4, 6)}-${cur.slice(6, 8)}`)) ds.push(cur);
        cur = addDays(cur, -1);
      }
      ds.reverse();
      return ds.map((date, idx) => ({
        code,
        date,
        open: base + idx * 100,
        high: base + idx * 100 + 200,
        low: base + idx * 100 - 100,
        close: base + idx * 100 + 100,
        volume: 1_000_000,
        adjustment: 'raw',
        source: 'kis-rest',
        collectedAt: '2026-12-02T10:00:00.000Z',
      }));
    };
    store.saveMorningScanSymbol('005930', '20261202', 'cal-v1', 'passed', makeBars('005930', 60_000));
    store.saveMorningScanSymbol('000660', '20261202', 'cal-v1', 'passed', makeBars('000660', 120_000));

    const fakeKis = {
      etfWeights: async () => new Map(),
    } as unknown as KisClient;
    const connection: ConnectionState = {
      configured: true,
      mode: 'paper',
      connected: true,
      message: 'ok',
      checkStartedAt: null,
      injection: { phase: 'present', missing: [] },
      authentication: {
        phase: 'ready',
        lastSuccessAt: '2026-12-02T23:39:00.000Z',
        validUntil: '2026-12-04T00:00:00.000Z',
        retryAt: null,
        failure: null,
      },
      failure: null,
      status: {
        environment: 'kis-paper',
        source: 'kis-rest',
        phase: 'ready',
        observedAt: '2026-12-02T23:39:00.000Z',
        complete: true,
        staleAfterMs: 300_000,
        lastSuccessAt: '2026-12-02T23:39:00.000Z',
        error: null,
        pages: 1,
      },
      balance: { cash: 20_000_000, totalEquity: 20_000_000, positions: [] },
    };

    const baseOpts = {
      store,
      kis: fakeKis,
      account: 'acc-test',
      day: '2026-12-03',
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection,
    };

    const deepFreeze = <T,>(obj: T): T => {
      if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
        Object.freeze(obj);
        for (const val of Object.values(obj as Record<string, unknown>)) {
          deepFreeze(val);
        }
      }
      return obj;
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const withoutShadow = await buildAutopilotSignalBook(baseOpts);
      let captured: AiAlphaShadowAdapterResult | null = null;
      const frozenShadowInput = deepFreeze({
        artifact: gate1Artifact,
        precomputedScoresBySymbol: {
          '005930': { alphaScore: 999.0, metaWinProb: 0.99, regimeProbs: [1, 0, 0] },
          '000660': { alphaScore: -999.0, metaWinProb: 0.01, regimeProbs: [0, 0, 1] },
        },
      });
      const withShadow = await buildAutopilotSignalBook({
        ...baseOpts,
        aiAlphaShadow: frozenShadowInput,
        onAiAlphaShadowObserved: (res) => {
          captured = res;
        },
      });
      const withThrowingShadow = await buildAutopilotSignalBook({
        ...baseOpts,
        aiAlphaShadow: { artifact: gate1Artifact, featuresBySymbol: { '005930': [0.1] } },
        onAiAlphaShadowObserved: () => {
          throw new Error('shadow callback boom');
        },
      });
      const withAsyncRejectingShadow = await buildAutopilotSignalBook({
        ...baseOpts,
        aiAlphaShadow: frozenShadowInput,
        onAiAlphaShadowObserved: async () => {
          await Promise.resolve();
          throw new Error('async shadow callback boom');
        },
      });
      let capturedUndefinedDate: AiAlphaShadowAdapterResult | null = null;
      const withUndefinedAsOfDate = await buildAutopilotSignalBook({
        ...baseOpts,
        aiAlphaShadow: {
          asOfDate: undefined,
          artifact: gate1Artifact,
          precomputedScoresBySymbol: {
            '005930': { alphaScore: 1.5, metaWinProb: 0.7, regimeProbs: [0.6, 0.3, 0.1] },
          },
        },
        onAiAlphaShadowObserved: (res) => {
          capturedUndefinedDate = res;
        },
      });

      await new Promise((r) => setImmediate(r));

      assert.equal(unhandled.length, 0, `unhandledRejection 발생: ${String(unhandled[0])}`);
      assert.ok(captured !== null);
      assert.equal((captured as AiAlphaShadowAdapterResult).status, 'ok');
      assert.equal((captured as AiAlphaShadowAdapterResult).scoreContribution, 0);
      assert.ok(capturedUndefinedDate !== null);
      assert.equal((capturedUndefinedDate as AiAlphaShadowAdapterResult).status, 'ok');
      assert.equal((capturedUndefinedDate as AiAlphaShadowAdapterResult).asOfDate, '2026-12-03');
      assert.deepEqual(withShadow, withoutShadow);
      assert.deepEqual(withThrowingShadow, withoutShadow);
      assert.deepEqual(withAsyncRejectingShadow, withoutShadow);
      assert.deepEqual(withUndefinedAsOfDate, withoutShadow);
      assert.equal(JSON.stringify(withShadow), JSON.stringify(withoutShadow));
      assert.equal(JSON.stringify(withAsyncRejectingShadow), JSON.stringify(withoutShadow));
      assert.equal(JSON.stringify(withUndefinedAsOfDate), JSON.stringify(withoutShadow));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  } finally {
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('읽기 전용 AI Alpha API 3종: GET 전용·405·경로 탐색·심링크·라이브 DB 거부·트리 생략·마스킹·research.sqlite 미생성', async () => {
  const fixture = loadFixture();
  const rootDir = mkdtempSync(join(tmpdir(), 'ai-alpha-api-'));
  const aiDir = join(rootDir, 'ai-alpha');
  const artifactsDir = join(aiDir, 'artifacts');
  const researchDbPath = join(rootDir, 'research.sqlite');
  const workspaceDbPath = join(rootDir, 'workspace.sqlite');

  let mount: ReturnType<typeof createResearchMount> | null = null;
  let server: Server | null = null;
  try {
    // 스토어 단위 보안 검증: 경로 탐색 / 라이브 DB / 심볼릭 링크 루트
    assert.throws(() => resolveSafeAiAlphaRootDir(`${aiDir}/../etc`), AiAlphaStorePathError);
    assert.throws(() => resolveSafeAiAlphaRootDir(workspaceDbPath), AiAlphaStorePathError);
    assert.throws(() => resolveSafeAiAlphaRootDir(researchDbPath), AiAlphaStorePathError);
    assert.throws(() => resolveSafeAiAlphaRootDir(join(rootDir, 'alpha-warehouse.sqlite')), AiAlphaStorePathError);
    const symRoot = join(rootDir, 'sym-ai');
    symlinkSync(aiDir, symRoot);
    assert.throws(() => readAiAlphaArtifactsView(symRoot), AiAlphaStorePathError);

    mount = createResearchMount(
      {
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => workspaceDbPath,
      },
      {
        researchDbPath,
        workspaceDbPath,
        aiAlphaDir: aiDir,
      },
    );
    const activeMount = mount;
    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void activeMount.handle(req, res, pathname);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1) 미생성 디렉터리: 200 available:false & research.sqlite/workspace.sqlite 미생성
    const rArt0 = await fetch(`${baseUrl}/api/research/ai-alpha/artifacts`);
    assert.equal(rArt0.status, 200);
    const jArt0 = (await rArt0.json()) as {
      available: boolean;
      count: number;
      truncated: boolean;
      artifacts: unknown[];
    };
    assert.equal(jArt0.available, false);
    assert.equal(jArt0.count, 0);
    assert.equal(jArt0.truncated, false);

    const rH2h0 = await fetch(`${baseUrl}/api/research/ai-alpha/head-to-head`);
    assert.equal(rH2h0.status, 200);
    assert.equal(((await rH2h0.json()) as { available: boolean }).available, false);

    const rSc0 = await fetch(`${baseUrl}/api/research/ai-alpha/latest-scores`);
    assert.equal(rSc0.status, 200);
    assert.equal(((await rSc0.json()) as { available: boolean }).available, false);
    assert.equal(existsSync(researchDbPath), false, 'research.sqlite가 생성되면 안 됩니다.');
    assert.equal(existsSync(workspaceDbPath), false, 'workspace.sqlite가 생성되면 안 됩니다.');

    // 2) 비-GET 메서드 405 차단
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const r = await fetch(`${baseUrl}/api/research/ai-alpha/artifacts`, { method });
      assert.equal(r.status, 405, `${method}는 405여야 합니다.`);
    }

    // 3) 알 수 없는 경로 404 / 임의 쿼리 400
    assert.equal((await fetch(`${baseUrl}/api/research/ai-alpha/unknown`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/research/ai-alpha/artifacts?foo=bar`)).status, 400);

    // 4) 정상 아티팩트 + 리포트 + 변조 아티팩트 + 심링크 아티팩트 + 스냅샷 배치
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, 'valid.artifact.json'), fixture.artifactRawJson, 'utf8');
    writeFileSync(
      join(artifactsDir, 'valid.report.json'),
      JSON.stringify({
        artifactPath: '/home/secret-user/.local/share/gon-stock03/ai-alpha/artifacts/valid.artifact.json',
        wfoFolds: [{ foldId: 0, testStart: '2023-02-03', testEnd: '2023-04-28', note: 'KIS_APP_KEY=abc12345' }],
        cpcvPathSharpes: [1.1, 1.2],
      }),
      'utf8',
    );
    writeFileSync(
      join(artifactsDir, 'tampered.artifact.json'),
      fixture.artifactRawJson.replace(fixture.artifactId, '0'.repeat(64)),
      'utf8',
    );
    const outsideSecret = join(rootDir, 'outside.json');
    writeFileSync(outsideSecret, fixture.artifactRawJson, 'utf8');
    symlinkSync(outsideSecret, join(artifactsDir, 'linked.artifact.json'));

    writeFileSync(
      join(aiDir, 'head-to-head-latest.json'),
      JSON.stringify({
        evalFrom: '2023-02-03',
        evalTo: '2025-07-21',
        dbPath: '/home/gon/secret/alpha-warehouse.sqlite',
        note: 'Bearer super-secret-token-value',
      }),
      'utf8',
    );
    writeFileSync(
      join(aiDir, 'latest-scores.json'),
      JSON.stringify({
        asOfDate: '2025-07-21',
        scores: [{ code: '005930', alphaScore: 0.42, targetWeight: 0.08 }],
      }),
      'utf8',
    );

    const rArt1 = await fetch(`${baseUrl}/api/research/ai-alpha/artifacts`);
    assert.equal(rArt1.status, 200);
    const textArt1 = await rArt1.text();
    assert.ok(!textArt1.includes('secret-user'), '호스트 경로가 노출되었습니다.');
    assert.ok(!textArt1.includes('abc12345'), '비밀 키가 마스킹되지 않았습니다.');
    assert.ok(!textArt1.includes('"gbdtTrees"'), '무거운 트리 배열이 응답에 포함되었습니다.');
    const jArt1 = JSON.parse(textArt1) as {
      available: boolean;
      count: number;
      truncated: boolean;
      artifacts: { fileName: string; verified: boolean; wfoFolds: unknown[]; gbdtBundles: unknown[] }[];
    };
    assert.equal(jArt1.available, true);
    assert.equal(jArt1.count, 3);
    assert.equal(jArt1.truncated, false);
    const validEntry = jArt1.artifacts.find((a) => a.fileName === 'valid.artifact.json')!;
    assert.equal(validEntry.verified, true);
    assert.equal(validEntry.wfoFolds.length, 1);
    assert.ok(validEntry.gbdtBundles.length >= 2);
    assert.equal(jArt1.artifacts.find((a) => a.fileName === 'tampered.artifact.json')!.verified, false);
    assert.equal(jArt1.artifacts.find((a) => a.fileName === 'linked.artifact.json')!.verified, false);

    const rH2h1 = await fetch(`${baseUrl}/api/research/ai-alpha/head-to-head`);
    assert.equal(rH2h1.status, 200);
    const textH2h1 = await rH2h1.text();
    assert.ok(!textH2h1.includes('alpha-warehouse.sqlite'), 'dbPath가 제거되지 않았습니다.');
    assert.ok(!textH2h1.includes('super-secret-token-value'), 'Bearer 토큰이 마스킹되지 않았습니다.');
    const jH2h1 = JSON.parse(textH2h1) as { available: boolean; snapshot: { evalFrom: string } };
    assert.equal(jH2h1.available, true);
    assert.equal(jH2h1.snapshot.evalFrom, '2023-02-03');

    const rSc1 = await fetch(`${baseUrl}/api/research/ai-alpha/latest-scores`);
    assert.equal(rSc1.status, 200);
    const jSc1 = (await rSc1.json()) as { available: boolean; snapshot: { asOfDate: string } };
    assert.equal(jSc1.available, true);
    assert.equal(jSc1.snapshot.asOfDate, '2025-07-21');
    assert.equal(existsSync(researchDbPath), false, '조회 후에도 research.sqlite는 생성되면 안 됩니다.');
    assert.equal(existsSync(workspaceDbPath), false, '조회 후에도 workspace.sqlite는 생성되면 안 됩니다.');

    // 5) 라우트 레벨 400 UNSAFE_AI_ALPHA_PATH (심볼릭 링크 탈출, 크기 상한 초과, 심링크 루트)
    rmSync(join(aiDir, 'head-to-head-latest.json'));
    symlinkSync(outsideSecret, join(aiDir, 'head-to-head-latest.json'));
    const rSymH2h = await fetch(`${baseUrl}/api/research/ai-alpha/head-to-head`);
    assert.equal(rSymH2h.status, 400);
    assert.equal(((await rSymH2h.json()) as { code?: string }).code, 'UNSAFE_AI_ALPHA_PATH');

    const scoresPath = join(aiDir, 'latest-scores.json');
    writeFileSync(scoresPath, '{}', 'utf8');
    truncateSync(scoresPath, MAX_ARTIFACT_JSON_BYTES + 1);
    const rBigSc = await fetch(`${baseUrl}/api/research/ai-alpha/latest-scores`);
    assert.equal(rBigSc.status, 400);
    assert.equal(((await rBigSc.json()) as { code?: string }).code, 'UNSAFE_AI_ALPHA_PATH');

    const symMount = createResearchMount(
      { getRiskHalted: () => false, getWorkspaceDbPath: () => workspaceDbPath },
      { researchDbPath, workspaceDbPath, aiAlphaDir: symRoot },
    );
    const symServer = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      void symMount.handle(req, res, pathname);
    });
    symServer.listen(0, '127.0.0.1');
    await once(symServer, 'listening');
    try {
      const sAddr = symServer.address();
      assert.ok(sAddr && typeof sAddr === 'object');
      const rSymRoot = await fetch(`http://127.0.0.1:${sAddr.port}/api/research/ai-alpha/artifacts`);
      assert.equal(rSymRoot.status, 400);
      assert.equal(((await rSymRoot.json()) as { code?: string }).code, 'UNSAFE_AI_ALPHA_PATH');
    } finally {
      symServer.close();
      await symMount.close();
    }
  } finally {
    server?.close();
    if (mount) await mount.close();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('calibrated_vol_target 동적 노출도 패리티 및 Gate 1/보류 트랙 상수 검증', async () => {
  const {
    AI_ALPHA_GATE1A_MIN_ICIR_DAILY,
    AI_ALPHA_GATE1C_PIT_ADV20_MIN_WON,
    AI_ALPHA_SUSPENDED_TRACKS,
    computeAiAlphaDynamicExposure,
  } = await import('../shared/quant/ai-alpha/index.ts');
  assert.equal(AI_ALPHA_GATE1A_MIN_ICIR_DAILY, 0.30);
  assert.equal(AI_ALPHA_GATE1C_PIT_ADV20_MIN_WON, 5_000_000_000);
  assert.deepEqual([...AI_ALPHA_SUSPENDED_TRACKS], ['krx_etf_e']);

  // Python meta_sizer.compute_dynamic_exposure와 동일한 경계·연속성
  // rp=[0.7,0.2,0.1], rw=[1.0,0.85,0.55] => regimeMult=0.925
  // p=0.48, thr=0.48 => kellyMult=0.80; vol=0.12, target=0.18 => volScalar=1.50; dd=-0.05/0.15 => ddThrottle=0.75
  const exp = computeAiAlphaDynamicExposure({
    regimeProbs: [0.7, 0.2, 0.1],
    meanMetaProb: 0.48,
    realizedAnnualVol: 0.12,
    currentDrawdown: -0.05,
    regimeWeights: [1.0, 0.85, 0.55],
    thresholdProb: 0.48,
    targetAnnualVol: 0.18,
    maxDdThrottle: 0.15,
    sizingMode: 'calibrated_vol_target',
  });
  const expected = Math.min(1.0, 0.925 * 0.8 * 1.5 * 0.75);
  assert.ok(Math.abs(exp - expected) < 1e-12, `exp=${exp} expected=${expected}`);

  // 아티팩트 sizingMode 파싱 및 잘못된 값 거부
  const fixture = loadFixture();
  const obj = JSON.parse(fixture.artifactRawJson) as Record<string, any>;
  obj.metaLabeler = { ...obj.metaLabeler, sizingMode: 'calibrated_vol_target' };
  obj.portfolioPolicy = { ...obj.portfolioPolicy, minEntry60dMedianAdvWon: 2_000_000_000 };
  const parsed = parseAiAlphaArtifactV1(obj);
  assert.equal(parsed.metaLabeler.sizingMode, 'calibrated_vol_target');
  assert.equal(parsed.portfolioPolicy.minEntry60dMedianAdvWon, 2_000_000_000);

  obj.metaLabeler = { ...obj.metaLabeler, sizingMode: 'invalid_mode' };
  assert.throws(() => parseAiAlphaArtifactV1(obj), ArtifactValidationError);

  // oosAuditSummary 신규·PR#509 정수 필드가 원문/객체 양 경로 SHA-256 검증을 통과해야 한다
  const objInt = JSON.parse(fixture.artifactRawJson) as Record<string, any>;
  objInt.oosAuditSummary = {
    ...(objInt.oosAuditSummary ?? {}),
    activeFeatureCount: 152,
    advBlockedEntries: 3830,
    delistedLiquidations: 0,
    metaLabelerFinalOofSamples: 168688,
    metaLabelerFinalTotalSamples: 226541,
    foldOofCounts: [{ fold_id: 0, meta_oof_samples: 54944, test_samples: 12992, train_samples: 107410 }],
    nTrialsBreakdown: {
      baseModels: 3,
      ensemble: 1,
      metaSizer: 1,
      symbolicMinerDevVal: 0,
      tuningTrials: 23,
    },
  };
  objInt.artifactId = computeArtifactId(objInt);
  const { canonicalizeArtifactBody } = await import('../shared/quant/ai-alpha/index.ts');
  const body = canonicalizeArtifactBody(objInt);
  // Python json.dumps와 동일한 정규 JSON에 artifactId만 삽입해 원문/객체 양 경로 검증
  assert.ok(body.includes('"activeFeatureCount":152,'));
  assert.ok(body.includes('"advBlockedEntries":3830,'));
  assert.ok(body.includes('"symbolicMinerDevVal":0,'));
  const rawIntJson = `{"artifactId":"${objInt.artifactId}",${body.slice(1)}`;
  const verified = loadVerifiedAiAlphaArtifact(rawIntJson);
  assert.equal(verified.artifactId, objInt.artifactId);
});
