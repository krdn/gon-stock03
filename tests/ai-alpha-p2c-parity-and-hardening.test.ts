/**
 * Phase 2 Slice PR-2C-hardening 검증 테스트:
 * - PR #504 M4: `ml/alpha-factory/tests/fixtures/symbolic_golden_30.json` 교차 언어 골든 패리티 (33종 연산자 + 복합 AST + DSR 4건)
 * - PR #506 m2: `loadFoldOosScores` 메타데이터 교차 검증 (`track`, `horizonDays`, `datasetDigest`, `holdoutSealed`)
 * - PR #506 m3: `holdoutStartDate` 완화 차단 및 `--allow-holdout-once` 영속 1회성 마커 (`wx`)
 * - PR #506 m4: `ai-alpha-store.ts` 경로+size+mtimeMs LRU 캐시(상한 64) 및 `truncated` 표식
 * - PR #506 m6: `pit_universe_membership` 종료 분기 SQL 절단 및 `activeMembers` 공백 Fail-Closed
 * - PR #506 m7: `executionLagDays` 대칭성 검증
 * - `server/http.ts` `GON_AI_ALPHA_DIR` 연결 확인
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  HOLDOUT_ONCE_MARKER_FILENAME,
  acquireHoldoutOnceMarker,
  assertSymmetricExecutionLagDays,
  buildBaselineMomentum20dStrategy,
  loadFoldOosScores,
  loadWarehouseTape,
} from '../scripts/run-ai-alpha-arena.ts';
import {
  clearAiAlphaStoreCache,
  getAiAlphaStoreCacheStats,
  readAiAlphaArtifactsView,
  readAiAlphaHeadToHeadView,
} from '../server/research/ai-alpha-store.ts';
import {
  LookAheadViolationError,
  buildAiAlphaMultiAssetAdapter,
  evaluateSymbolicAstRow,
  evaluateSymbolicAstSeries,
  inferBatch,
  loadVerifiedAiAlphaArtifact,
  parseAiAlphaArtifactV1,
  type SymbolicAstNode,
} from '../shared/quant/ai-alpha/index.ts';
import { computeDeflatedSharpeRatio } from '../shared/quant/metrics.ts';
import type { MorningDecisionContext } from '../shared/research/alpha-2024-2026-engine.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SYMBOLIC_GOLDEN_PATH = resolve(
  REPO_ROOT,
  'ml',
  'alpha-factory',
  'tests',
  'fixtures',
  'symbolic_golden_30.json',
);
const SAMPLE_FIXTURE_PATH = resolve(REPO_ROOT, 'tests', 'fixtures', 'ai-alpha-golden-sample.json');

const POINTWISE_OPS = new Set([
  'neg',
  'abs',
  'sign',
  'log1p_abs',
  'sqrt_abs',
  'clip_z',
  'signed_power',
  'square',
  'add',
  'sub',
  'mul',
  'div_safe',
  'max2',
  'min2',
]);

interface SymbolicGoldenFixture {
  readonly schemaVersion: string;
  readonly tolerance: number;
  readonly panelInput: {
    readonly dates: readonly string[];
    readonly codes: readonly string[];
    readonly features: Readonly<Record<string, Readonly<Record<string, readonly (number | null)[]>>>>;
  };
  readonly sampleDateIndices: readonly number[];
  readonly expressions: readonly (
    | {
        readonly id: string;
        readonly scope: 'series';
        readonly ast: SymbolicAstNode;
        readonly expectedSeriesA: readonly (number | null)[];
      }
    | {
        readonly id: string;
        readonly scope: 'panel';
        readonly ast: SymbolicAstNode;
        readonly expectedSampleByCode: Readonly<Record<string, readonly (number | null)[]>>;
      }
  )[];
  readonly dsrInput: { readonly returns: readonly number[] };
  readonly dsrCases: readonly {
    readonly id: string;
    readonly nTrials: number;
    readonly trialsVarianceDaily: number | null;
    readonly expected: {
      readonly nTrials: number;
      readonly dailySharpe: number;
      readonly annualizedSharpe: number;
      readonly skewness: number;
      readonly kurtosis: number;
      readonly psr: number;
      readonly expectedMaxSharpeDaily: number;
      readonly dsr: number;
      readonly trialsVarianceSource: 'empirical' | 'default_conservative';
      readonly trialsVarianceUsed: number;
    };
  }[];
}

function loadSampleArtifact() {
  const raw = JSON.parse(readFileSync(SAMPLE_FIXTURE_PATH, 'utf8')) as { artifactRawJson: string };
  return { rawJson: raw.artifactRawJson, artifact: loadVerifiedAiAlphaArtifact(raw.artifactRawJson) };
}

test('M4: 심볼릭 평가기 33종 연산자 + 복합 AST + DSR 4건 Python 골든 패리티', () => {
  const golden = JSON.parse(readFileSync(SYMBOLIC_GOLDEN_PATH, 'utf8')) as SymbolicGoldenFixture;
  assert.equal(golden.schemaVersion, 'ai-alpha-symbolic-golden-v1');
  assert.equal(golden.expressions.length, 34);
  assert.equal(golden.dsrCases.length, 4);

  const { dates, codes, features } = golden.panelInput;
  const seriesA = { f_a: features.f_a.A, f_b: features.f_b.A };
  const tol = golden.tolerance; // 1e-12

  let maxSeriesErr = 0;
  let worstSeries = '';
  let maxRowErr = 0;
  let seriesCount = 0;
  let pointwiseCount = 0;

  for (const expr of golden.expressions) {
    if (expr.scope !== 'series') continue;
    seriesCount += 1;
    const actual = evaluateSymbolicAstSeries(expr.ast, seriesA, dates.length);
    assert.equal(actual.length, dates.length, `${expr.id}: 길이 불일치`);
    for (let i = 0; i < dates.length; i += 1) {
      const exp = expr.expectedSeriesA[i];
      const act = actual[i];
      if (exp === null) {
        assert.equal(act, null, `${expr.id}@${i}: expected null, got ${String(act)}`);
      } else {
        assert.notEqual(act, null, `${expr.id}@${i}: expected ${exp}, got null`);
        const diff = Math.abs((act as number) - exp);
        if (diff > maxSeriesErr) {
          maxSeriesErr = diff;
          worstSeries = `${expr.id}@${i}`;
        }
        assert.ok(diff <= tol, `${expr.id}@${i}: |${act} - ${exp}| = ${diff} > ${tol}`);
      }
    }

    if (POINTWISE_OPS.has(expr.id)) {
      pointwiseCount += 1;
      for (let i = 0; i < dates.length; i += 1) {
        const exp = expr.expectedSeriesA[i];
        const act = evaluateSymbolicAstRow(expr.ast, { f_a: features.f_a.A[i], f_b: features.f_b.A[i] });
        if (exp === null) {
          assert.equal(act, null, `row ${expr.id}@${i}: expected null, got ${String(act)}`);
        } else {
          assert.notEqual(act, null, `row ${expr.id}@${i}: expected ${exp}, got null`);
          const diff = Math.abs((act as number) - exp);
          maxRowErr = Math.max(maxRowErr, diff);
          assert.ok(diff <= tol, `row ${expr.id}@${i}: diff=${diff} > ${tol}`);
        }
      }
    }
  }
  assert.equal(seriesCount, 31); // 30종 시계열/점별 연산자 + 복합 AST 1건
  assert.equal(pointwiseCount, 14);

  // 횡단면 3종 (cs_rank, cs_zscore, cs_demean) — inferBatch 경로 + null 내부 보존 프로브
  const { rawJson } = loadSampleArtifact();
  let maxPanelErr = 0;
  let worstPanel = '';
  let panelCount = 0;
  for (const expr of golden.expressions) {
    if (expr.scope !== 'panel') continue;
    panelCount += 1;
    const base = JSON.parse(rawJson) as Record<string, unknown>;
    base.featureNames = [...(base.featureNames as string[]), 'f_a', 'f_b'];
    base.symbolicAlphas = [
      { id: expr.id, ast: expr.ast, weight: 1.0, oosRankIc: 0.01, oosIcir: 0.1, depth: 2, size: 2 },
    ];
    // mean=100.0 프로브: 내부 심볼릭 값이 null이면 앙상블에서 건너뛰어 alphaScore=0, 실제 0.0이면 -100.0
    base.ensemblePolicy = {
      ...(base.ensemblePolicy as Record<string, unknown>),
      components: [{ name: 'symbolic', weight: 1.0, mean: 100.0, std: 1.0 }],
    };
    const artifact = parseAiAlphaArtifactV1(base);
    for (let si = 0; si < golden.sampleDateIndices.length; si += 1) {
      const di = golden.sampleDateIndices[si];
      const rows = codes.map((c) => ({ f_a: features.f_a[c][di], f_b: features.f_b[c][di] }));
      const outputs = inferBatch(artifact, '2026-01-05', rows);
      for (let ci = 0; ci < codes.length; ci += 1) {
        const code = codes[ci];
        const exp = expr.expectedSampleByCode[code][si];
        const out = outputs[ci];
        if (exp === null) {
          assert.equal(out.symbolic, 0, `${expr.id}:${code}@${di}: null 출력은 0.0으로 직렬화되어야 합니다.`);
          assert.equal(out.alphaScore, 0, `${expr.id}:${code}@${di}: null 심볼릭 값은 앙상블에서 제외되어야 합니다.`);
        } else {
          const diff = Math.abs(out.symbolic - exp);
          if (diff > maxPanelErr) {
            maxPanelErr = diff;
            worstPanel = `${expr.id}:${code}@${di}`;
          }
          assert.ok(diff <= tol, `${expr.id}:${code}@${di}: |${out.symbolic} - ${exp}| = ${diff} > ${tol}`);
        }
      }
    }
  }
  assert.equal(panelCount, 3);

  // DSR 4건 — 기존 shared/quant/metrics.ts computeDeflatedSharpeRatio 대조
  // 대수적 적률·샤프·분산은 <= 1e-12;
  // expectedMaxSharpeDaily는 Acklam normalInvCdf 근사(< 1.15e-9)로 <= 1e-9;
  // psr/dsr은 Abramowitz & Stegun 7.1.26 normalCdf 근사(최대 |Φ| 오차 7.5e-8)로 <= 1e-7 검증.
  const exactFields = ['dailySharpe', 'annualizedSharpe', 'skewness', 'kurtosis', 'trialsVarianceUsed'] as const;
  let maxDsrExactErr = 0;
  let maxDsrInvCdfErr = 0;
  let maxDsrCdfErr = 0;
  for (const dc of golden.dsrCases) {
    const actual = computeDeflatedSharpeRatio({
      dailyReturns: golden.dsrInput.returns,
      numTrials: dc.nTrials,
      ...(dc.trialsVarianceDaily !== null ? { trialsVarianceDaily: dc.trialsVarianceDaily } : {}),
    });
    assert.equal(actual.trialsVarianceSource, dc.expected.trialsVarianceSource, `${dc.id}: source 불일치`);
    for (const f of exactFields) {
      const diff = Math.abs(actual[f] - dc.expected[f]);
      maxDsrExactErr = Math.max(maxDsrExactErr, diff);
      assert.ok(diff <= 1e-12, `${dc.id}.${f}: diff=${diff} > 1e-12`);
    }
    const invDiff = Math.abs(actual.expectedMaxSharpeDaily - dc.expected.expectedMaxSharpeDaily);
    maxDsrInvCdfErr = Math.max(maxDsrInvCdfErr, invDiff);
    assert.ok(invDiff <= 1e-9, `${dc.id}.expectedMaxSharpeDaily: diff=${invDiff} > 1e-9`);

    for (const f of ['psr', 'dsr'] as const) {
      const diff = Math.abs(actual[f] - dc.expected[f]);
      maxDsrCdfErr = Math.max(maxDsrCdfErr, diff);
      assert.ok(diff <= 1e-7, `${dc.id}.${f}: diff=${diff} > 1e-7`);
    }
  }

  console.log(
    `[M4-parity] series=${maxSeriesErr} (${worstSeries}) row=${maxRowErr} panel=${maxPanelErr} (${worstPanel}) ` +
      `dsrExact=${maxDsrExactErr} dsrExpectedMax=${maxDsrInvCdfErr} dsrCdf=${maxDsrCdfErr}`,
  );
});

test('m2: loadFoldOosScores 메타데이터 교차 검증 및 holdoutSealed !== true 거부', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ai-alpha-m2-'));
  try {
    const basePayload = {
      schemaVersion: 'ai-alpha-wfo-oos/1',
      track: 'krx_stock_s',
      horizonDays: 10,
      datasetDigest: 'abc123digest',
      holdoutSealed: true,
      folds: [{ foldId: 0, trainEndDate: '2023-12-20', testStartDate: '2024-01-02', testEndDate: '2024-01-10' }],
      foldIdByDate: { '2024-01-02': 0 },
      scoresByDate: { '2024-01-02': { '005930': [0.5, 0.6, 0.5, 0.3, 0.2] } },
    };
    const expected = { track: 'krx_stock_s' as const, horizonDays: 10, datasetDigest: 'abc123digest' };
    const writeCase = (name: string, patch: Record<string, unknown>) => {
      const p = join(tmpDir, `${name}.json`);
      writeFileSync(p, JSON.stringify({ ...basePayload, ...patch }), 'utf8');
      return p;
    };

    const ok = loadFoldOosScores(writeCase('ok', {}), expected);
    assert.equal(ok.mode, 'foldOosScores');
    const scoreEntry = ok.scoresByDate['2024-01-02']['005930'];
    assert.ok(typeof scoreEntry === 'object' && scoreEntry !== null);
    assert.equal(scoreEntry.alphaScore, 0.5);

    assert.throws(() => loadFoldOosScores(writeCase('bad-track', { track: 'krx_etf_e' }), expected), /WFO_SCORES_META_MISMATCH/);
    assert.throws(() => loadFoldOosScores(writeCase('bad-horizon', { horizonDays: 5 }), expected), /WFO_SCORES_META_MISMATCH/);
    assert.throws(() => loadFoldOosScores(writeCase('bad-digest', { datasetDigest: 'other' }), expected), /WFO_SCORES_META_MISMATCH/);
    assert.throws(() => loadFoldOosScores(writeCase('unsealed', { holdoutSealed: false }), expected), /WFO_SCORES_HOLDOUT_UNSEALED/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('m3: holdoutStartDate 완화 차단 및 --allow-holdout-once 영속 1회성 마커', () => {
  const { artifact } = loadSampleArtifact();
  // allowHoldout=false일 때 2025-10-13보다 늦은 날짜 완화 차단
  assert.throws(
    () => buildAiAlphaMultiAssetAdapter(artifact, {}, { holdoutStartDate: '2025-10-14' }),
    LookAheadViolationError,
  );
  // 더 이른 날짜(강화)는 허용
  assert.doesNotThrow(() => buildAiAlphaMultiAssetAdapter(artifact, {}, { holdoutStartDate: '2025-10-01' }));
  // allowHoldout=true는 명시 해제 플래그로 허용
  assert.doesNotThrow(() =>
    buildAiAlphaMultiAssetAdapter(artifact, {}, { holdoutStartDate: '2026-01-01', allowHoldout: true }),
  );

  // loadWarehouseTape도 allowHoldout 없이 2025-10-13 초과 상한 거부
  assert.throws(() => loadWarehouseTape('/nonexistent.sqlite', '2025-10-14'), /HOLDOUT_SEALED/);

  // 영속 1회성 마커 (mktemp 격리 디렉터리 전용)
  const tmpDir = mkdtempSync(join(tmpdir(), 'ai-alpha-m3-lock-'));
  try {
    const outPath = join(tmpDir, 'head-to-head-latest.json');
    const markerPath = acquireHoldoutOnceMarker(tmpDir, { fromIso: '2025-10-13', toIso: '2025-11-01', outPath });
    assert.equal(markerPath, join(tmpDir, HOLDOUT_ONCE_MARKER_FILENAME));
    assert.equal(existsSync(markerPath), true);
    assert.throws(
      () => acquireHoldoutOnceMarker(tmpDir, { fromIso: '2025-10-13', toIso: '2025-11-01', outPath }),
      /HOLDOUT_ALREADY_EVALUATED/,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('m4: ai-alpha-store 경로+size+mtimeMs LRU 캐시(상한 64) 및 truncated 표식', () => {
  const { rawJson } = loadSampleArtifact();
  const rootDir = mkdtempSync(join(tmpdir(), 'ai-alpha-m4-'));
  try {
    clearAiAlphaStoreCache();
    const aiDir = join(rootDir, 'ai-alpha');
    const artifactsDir = join(aiDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const artPath = join(artifactsDir, 'sample.artifact.json');
    writeFileSync(artPath, rawJson, 'utf8');
    const h2hPath = join(aiDir, 'head-to-head-latest.json');
    writeFileSync(h2hPath, JSON.stringify({ evalFrom: '2023-02-03', tag: 'v1' }), 'utf8');

    const v1 = readAiAlphaArtifactsView(aiDir);
    assert.equal(v1.truncated, false);
    assert.equal(v1.count, 1);
    const s1 = getAiAlphaStoreCacheStats();
    assert.equal(s1.misses, 1);
    assert.equal(s1.hits, 0);

    // 동일 파일 재조회 -> 캐시 히트
    const v2 = readAiAlphaArtifactsView(aiDir);
    assert.equal(v2.count, 1);
    const s2 = getAiAlphaStoreCacheStats();
    assert.equal(s2.hits, 1);
    assert.equal(s2.misses, 1);

    // head-to-head 변경 시 mtime/size 갱신으로 캐시 미스 및 새 값 반영
    const h1 = readAiAlphaHeadToHeadView(aiDir);
    assert.equal(h1.snapshot?.tag, 'v1');
    writeFileSync(h2hPath, JSON.stringify({ evalFrom: '2023-02-03', tag: 'v2-updated' }), 'utf8');
    const future = new Date(Date.now() + 5_000);
    utimesSync(h2hPath, future, future);
    const h2 = readAiAlphaHeadToHeadView(aiDir);
    assert.equal(h2.snapshot?.tag, 'v2-updated');

    // 65개 엔트리 -> truncated: true & 캐시 상한 64 유지
    for (let i = 0; i < 65; i += 1) {
      const sub = join(rootDir, `d-${i}`);
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, 'head-to-head-latest.json'), JSON.stringify({ idx: i }), 'utf8');
      readAiAlphaHeadToHeadView(sub);
    }
    assert.ok(getAiAlphaStoreCacheStats().size <= 64);

    for (let i = 0; i < 64; i += 1) {
      writeFileSync(join(artifactsDir, `extra-${i}.txt`), 'x', 'utf8');
    }
    const vTrunc = readAiAlphaArtifactsView(aiDir);
    assert.equal(vTrunc.truncated, true);
  } finally {
    clearAiAlphaStoreCache();
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test('m6: pit_universe_membership 종료 분기 SQL 절단 및 activeMembers 공백 Fail-Closed', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ai-alpha-m6-'));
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
      const insMem = db.prepare('INSERT INTO pit_universe_membership VALUES (?, ?, ?, ?)');
      insMem.run('2025Q2', '005930', 'krx_stock_s', 0);
      insMem.run('2025Q3', '005930', 'krx_stock_s', 0);
      insMem.run('2025Q4', '000660', 'krx_stock_s', 0);
      insMem.run('2026Q1', '035420', 'krx_stock_s', 0);
    } finally {
      db.close();
    }
    const tape = loadWarehouseTape(dbPath, '2025-10-13', { toIso: '2025-07-21' });
    assert.equal(tape.membershipByQuarterTrack.has('2025Q2|krx_stock_s'), true);
    assert.equal(tape.membershipByQuarterTrack.has('2025Q3|krx_stock_s'), true);
    assert.equal(tape.membershipByQuarterTrack.has('2025Q4|krx_stock_s'), false);
    assert.equal(tape.membershipByQuarterTrack.has('2026Q1|krx_stock_s'), false);

    // activeMembers 누락/빈 집합 시 Fail-Closed (openTargetWeights: null)
    const membership = new Map<string, ReadonlySet<string>>([
      ['2025Q1|krx_stock_s', new Set<string>()],
      ['2025Q2|krx_stock_s', new Set<string>(['005930'])],
    ]);
    const strategy = buildBaselineMomentum20dStrategy('krx_stock_s', 2, 0.12, 1, 0, membership);
    const runner = strategy.createRunner();
    const makeCtx = (evalDate: string, prevDate: string): MorningDecisionContext =>
      ({
        dayIndex: 25,
        evalDate,
        prevDate,
        eligibleCodes: ['005930', '000660'],
        history: (code: string) => ({
          returnPct: () => (code === '000660' ? 50 : 10),
        }),
      }) as unknown as MorningDecisionContext;

    assert.equal(runner(makeCtx('20250103', '20250102')).openTargetWeights, null); // 빈 Set
    assert.equal(runner(makeCtx('20241203', '20241202')).openTargetWeights, null); // 미등록 분기
    const activePlan = runner(makeCtx('20250403', '20250402'));
    assert.ok(activePlan.openTargetWeights !== null);
    assert.deepEqual(Object.keys(activePlan.openTargetWeights!), ['005930']); // 000660 제외
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('m7 & http.ts: executionLagDays 대칭성 검증 및 GON_AI_ALPHA_DIR 환경변수 연결', () => {
  assert.equal(
    assertSymmetricExecutionLagDays([
      { track: 'krx_stock_s', executionLagDays: 1 },
      { track: 'krx_etf_e', executionLagDays: 1 },
    ]),
    1,
  );
  assert.throws(
    () =>
      assertSymmetricExecutionLagDays([
        { track: 'krx_stock_s', executionLagDays: 1 },
        { track: 'krx_etf_e', executionLagDays: 2 },
      ]),
    /EXECUTION_LAG_MISMATCH/,
  );

  const httpSrc = readFileSync(resolve(REPO_ROOT, 'server', 'http.ts'), 'utf8');
  assert.ok(httpSrc.includes('aiAlphaDir: process.env.GON_AI_ALPHA_DIR'));
});
