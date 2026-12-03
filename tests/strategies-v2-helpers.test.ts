/**
 * 전략 스튜디오 v2 순수 프런트엔드 헬퍼 단위 테스트.
 * - URL 파라미터 동기화(기존 `environment` 보존·말미 정렬), 20종 신호·5종 사이징·15종 가드레일 기본 템플릿의
 *   `validateStrategyGenome` 정합성, 레거시 호환성 판정, Diff, 계통수, 결정론 블록 부트스트랩 히스토그램을 검증한다.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeGenomeId, toLegacyProjection, validateStrategyGenome } from '../shared/quant/genome.ts';
import type { StrategyFamily, StrategyGenomeV1 } from '../shared/quant/types.ts';
import {
  GUARDRAIL_CATALOG,
  SIGNALS_BY_FAMILY,
  STUDIO_TABS,
  buildDefaultSignal,
  buildDefaultSizing,
  buildFinitePolylineSegments,
  buildLineageTree,
  buildStudioSearchParams,
  canonicalizeJsonDisplay,
  checkGenomeLegacyCompatibility,
  computeBlockBootstrapHistogram,
  computeLooBarGeometry,
  describeDatasetBadge,
  diffGenomes,
  filterFiniteParetoPoints,
  parseStudioTabFromSearch,
  sanitizeFiniteLooItems,
} from '../src/components/research/research-helpers.ts';
import {
  ResearchApiError,
  isAbortError,
  isRetryableResearchPollError,
  type ResearchGenomeRecord,
} from '../src/components/research/research-api.ts';

function makeValidatedGenome(draft: Omit<StrategyGenomeV1, 'id'>): StrategyGenomeV1 {
  const full: StrategyGenomeV1 = { ...draft, id: computeGenomeId(draft) };
  const check = validateStrategyGenome(full);
  assert.equal(check.ok, true, `게놈 검증 실패: ${check.ok ? '' : check.errors.join('; ')}`);
  return full;
}

test('parseStudioTabFromSearch와 buildStudioSearchParams는 7개 탭과 environment 쿼리를 무손실 동기화한다', () => {
  assert.equal(STUDIO_TABS.length, 7);
  assert.equal(parseStudioTabFromSearch(''), 'overview');
  assert.equal(parseStudioTabFromSearch('?tab=guardrails&environment=kis-paper'), 'guardrails');
  assert.equal(parseStudioTabFromSearch('?tab=invalid-tab'), 'overview');

  const initial = new URLSearchParams('environment=kis-paper');
  const switched = buildStudioSearchParams(initial, { tab: 'evolution' });
  assert.equal(switched.get('tab'), 'evolution');
  assert.equal(switched.get('environment'), 'kis-paper');
  assert.match(switched.toString(), /environment=kis-paper$/);

  const envChanged = buildStudioSearchParams(switched, { environment: 'demo' });
  assert.equal(envChanged.get('tab'), 'evolution');
  assert.match(envChanged.toString(), /environment=demo$/);
});

test('20종 신호·5종 사이징·15종 가드레일 기본 빌더 템플릿이 모두 서버 validateStrategyGenome을 통과한다', () => {
  const families = Object.keys(SIGNALS_BY_FAMILY) as StrategyFamily[];
  let signalCount = 0;
  for (const family of families) {
    for (const kind of SIGNALS_BY_FAMILY[family]) {
      signalCount += 1;
      const codes = family === 'portfolio_allocation' ? ['900001', '900002', '900003'] : ['900001'];
      const signal = buildDefaultSignal(kind, codes);
      const genome = makeValidatedGenome({
        schemaVersion: 'strategy-genome/1',
        parentId: null,
        family,
        signal,
        universe: { codes },
        execution: {
          timing: kind === 'volatility_breakout' ? 'intraday_breakout' : 'next_open',
          ...('rebalanceDays' in signal ? { rebalanceDays: signal.rebalanceDays } : {}),
        },
        sizing: buildDefaultSizing('all_in'),
        risk: { unconstrained: true, rules: [] },
        parents: [],
        provenance: { origin: 'unit_test' },
      });
      assert.equal(genome.signal.kind, kind);
    }
  }
  assert.equal(signalCount, 20);

  const sizingKinds = ['all_in', 'fixed_fraction', 'vol_target', 'atr_risk', 'fractional_kelly'] as const;
  for (const sk of sizingKinds) {
    const g = makeValidatedGenome({
      schemaVersion: 'strategy-genome/1',
      parentId: null,
      family: 'single_rule',
      signal: buildDefaultSignal('ma_crossover', ['900001']),
      universe: { codes: ['900001'] },
      execution: { timing: 'next_open' },
      sizing: buildDefaultSizing(sk),
      risk: { unconstrained: true, rules: [] },
      parents: [],
      provenance: { origin: 'unit_test' },
    });
    assert.equal(g.sizing.kind, sk);
  }

  assert.equal(GUARDRAIL_CATALOG.length, 15);
  for (const meta of GUARDRAIL_CATALOG) {
    const g = makeValidatedGenome({
      schemaVersion: 'strategy-genome/1',
      parentId: null,
      family: 'single_rule',
      signal: buildDefaultSignal('ma_crossover', ['900001']),
      universe: { codes: ['900001'] },
      execution: { timing: 'next_open' },
      sizing: buildDefaultSizing('all_in'),
      risk: {
        unconstrained: false,
        rules: [
          {
            kind: meta.kind,
            params: { ...meta.defaultParams },
            provenance: { origin: 'manual_preset', failureClusterId: meta.clusterHint },
          },
        ],
      },
      parents: [],
      provenance: { origin: 'unit_test' },
    });
    assert.equal(g.risk.rules[0].kind, meta.kind);
  }
});

test('브라우저 안전 checkGenomeLegacyCompatibility는 서버 toLegacyProjection과 판정이 일치한다', () => {
  const compatibleSingle = makeValidatedGenome({
    schemaVersion: 'strategy-genome/1',
    parentId: null,
    family: 'single_rule',
    signal: buildDefaultSignal('donchian_breakout', ['005930']),
    universe: { codes: ['005930'] },
    execution: { timing: 'next_open' },
    sizing: buildDefaultSizing('all_in'),
    risk: { unconstrained: true, rules: [] },
    parents: [],
    provenance: { origin: 'unit_test' },
  });
  const researchOnlyP1 = makeValidatedGenome({
    schemaVersion: 'strategy-genome/1',
    parentId: null,
    family: 'p1_alpha',
    signal: buildDefaultSignal('ts_momentum', ['900001', '900002']),
    universe: { codes: ['900001', '900002'] },
    execution: { timing: 'next_open' },
    sizing: buildDefaultSizing('fixed_fraction'),
    risk: {
      unconstrained: false,
      rules: [{ kind: 'stop_pct', params: { pct: 7 }, provenance: { origin: 'manual_preset' } }],
    },
    parents: [],
    provenance: { origin: 'unit_test' },
  });

  assert.equal(checkGenomeLegacyCompatibility(compatibleSingle).compatible, toLegacyProjection(compatibleSingle).compatible);
  assert.equal(checkGenomeLegacyCompatibility(compatibleSingle).label, 'legacy_compatible');
  assert.equal(checkGenomeLegacyCompatibility(researchOnlyP1).compatible, toLegacyProjection(researchOnlyP1).compatible);
  assert.equal(checkGenomeLegacyCompatibility(researchOnlyP1).label, 'research_only');

  const diffs = diffGenomes(compatibleSingle, researchOnlyP1);
  assert.ok(diffs.some(d => d.path === 'family'));
  assert.ok(diffs.some(d => d.path === 'risk.unconstrained'));
  assert.ok(canonicalizeJsonDisplay(compatibleSingle).includes('"schemaVersion": "strategy-genome/1"'));
});

test('buildLineageTree와 computeBlockBootstrapHistogram은 결정론 결과를 산출한다', () => {
  const rootGenome = makeValidatedGenome({
    schemaVersion: 'strategy-genome/1',
    parentId: null,
    family: 'single_rule',
    signal: buildDefaultSignal('ma_crossover', ['900001']),
    universe: { codes: ['900001'] },
    execution: { timing: 'next_open' },
    sizing: buildDefaultSizing('all_in'),
    risk: { unconstrained: true, rules: [] },
    parents: [],
    provenance: { origin: 'seed' },
  });
  const childGenome = makeValidatedGenome({
    schemaVersion: 'strategy-genome/1',
    parentId: rootGenome.id,
    family: 'single_rule',
    signal: buildDefaultSignal('donchian_breakout', ['900001']),
    universe: { codes: ['900001'] },
    execution: { timing: 'next_open' },
    sizing: buildDefaultSizing('vol_target'),
    risk: { unconstrained: true, rules: [] },
    parents: [rootGenome.id],
    provenance: { origin: 'child' },
  });

  const makeRec = (g: StrategyGenomeV1): ResearchGenomeRecord => ({
    genomeId: g.id,
    parentGenomeId: g.parentId,
    lineageId: 'lin-test',
    stage: 'research',
    family: g.family,
    unconstrained: g.risk.unconstrained,
    genome: g,
    latestMetrics: null,
    ablation: null,
    guardrailEvidence: null,
    wfo: null,
    cpcv: null,
    stress: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });

  const tree = buildLineageTree([makeRec(rootGenome), makeRec(childGenome)], [], childGenome.id);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].genomeId, rootGenome.id);
  assert.equal(tree[0].children.length, 1);
  assert.equal(tree[0].children[0].genomeId, childGenome.id);
  assert.equal(tree[0].children[0].isChampion, true);

  const returns = [0.01, -0.005, 0.008, -0.012, 0.015, 0.004, -0.002, 0.009, -0.007, 0.011, 0.003, -0.004];
  const h1 = computeBlockBootstrapHistogram({ returnsA: returns, seed: 'fixed-seed', bootstrapB: 80, avgBlockLength: 3 });
  const h2 = computeBlockBootstrapHistogram({ returnsA: returns, seed: 'fixed-seed', bootstrapB: 80, avgBlockLength: 3 });
  assert.ok(h1 && h2);
  assert.deepEqual(h1, h2);
  assert.equal(h1.bins.reduce((s, b) => s + b.count, 0), 80);
  assert.ok(h1.ciLow <= h1.mean && h1.mean <= h1.ciHigh);
});

test('computeBlockBootstrapHistogram은 NaN/Infinity/-Infinity/1e100 오버플로 입력을 예외 없이 null로 안전 차단한다', () => {
  const nan6 = [Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN, Number.NaN];
  const inf6 = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  const negInf6 = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
  const overflow6 = [1e100, 1e100, 1e100, 1e100, 1e100, 1e100];
  const mixedNan = [0.01, -0.01, Number.NaN, 0.02, -0.005, 0.003];
  const finite6 = [0.01, -0.005, 0.004, 0.008, -0.002, 0.006];

  assert.equal(computeBlockBootstrapHistogram({ returnsA: nan6, seed: 's1' }), null);
  assert.equal(computeBlockBootstrapHistogram({ returnsA: inf6, seed: 's2' }), null);
  assert.equal(computeBlockBootstrapHistogram({ returnsA: negInf6, seed: 's3' }), null);
  assert.equal(computeBlockBootstrapHistogram({ returnsA: overflow6, seed: 's4' }), null);
  assert.equal(computeBlockBootstrapHistogram({ returnsA: mixedNan, seed: 's5' }), null);
  assert.equal(computeBlockBootstrapHistogram({ returnsA: finite6, returnsB: mixedNan, seed: 's6' }), null);
  assert.equal(computeBlockBootstrapHistogram({ returnsA: finite6, returnsB: overflow6, seed: 's7' }), null);
});

test('SVG 차트 비유한 좌표 가드 헬퍼는 NaN/Infinity를 구간 분리·필터링해 비유한 좌표를 0건으로 유지한다', () => {
  const segs = buildFinitePolylineSegments(
    [0, 1.5, 2.5, Number.NaN, 3.0, Number.POSITIVE_INFINITY, 4.0, 5.0, Number.NEGATIVE_INFINITY],
    { minV: 0, maxV: 5, totalLen: 9, padLeft: 40, padTop: 20, plotW: 200, plotH: 100 },
  );
  assert.equal(segs.length, 2);
  for (const seg of segs) {
    assert.equal(seg.includes('NaN'), false);
    assert.equal(seg.includes('Infinity'), false);
    assert.ok(seg.split(' ').length >= 2);
  }
  assert.deepEqual(
    buildFinitePolylineSegments([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY], {
      minV: 0,
      maxV: 1,
      totalLen: 3,
      padLeft: 10,
      padTop: 10,
      plotW: 100,
      plotH: 100,
    }),
    [],
  );

  const finitePareto = filterFiniteParetoPoints([
    { id: 'ok', x: 0.4, y: 0.7 },
    { id: 'bad1', x: Number.NaN, y: 0.5 },
    { id: 'bad2', x: 0.5, y: Number.POSITIVE_INFINITY },
    { id: 'bad3', x: Number.NEGATIVE_INFINITY, y: 0.2 },
  ]);
  assert.deepEqual(finitePareto.map(p => p.id), ['ok']);

  const finiteLoo = sanitizeFiniteLooItems([
    { label: 'ok', mean: 0.2, ciLow: 0.05, ciHigh: 0.35 },
    { label: 'nan', mean: Number.NaN, ciLow: 0, ciHigh: 1 },
    { label: 'inf', mean: 0.1, ciLow: Number.NEGATIVE_INFINITY, ciHigh: 0.2 },
  ]);
  assert.deepEqual(finiteLoo.map(i => i.label), ['ok']);

  // Number.MAX_VALUE / -Number.MAX_VALUE LOO 좌표 오버플로(Infinity/Infinity=NaN) 차단 검증
  const maxPosGeom = computeLooBarGeometry(
    { mean: Number.MAX_VALUE, ciLow: -Number.MAX_VALUE, ciHigh: Number.MAX_VALUE },
    { absMax: Number.MAX_VALUE, padLeft: 14, plotW: 260 },
  );
  assert.ok(maxPosGeom !== null);
  for (const coord of Object.values(maxPosGeom)) {
    assert.equal(Number.isFinite(coord), true);
  }
  assert.equal(maxPosGeom.ciL, 14);
  assert.equal(maxPosGeom.ciH, 274);
  assert.equal(maxPosGeom.xVal, 274);

  const maxNegGeom = computeLooBarGeometry(
    { mean: -Number.MAX_VALUE, ciLow: -Number.MAX_VALUE, ciHigh: 0 },
    { absMax: Number.MAX_VALUE, padLeft: 20, plotW: 200 },
  );
  assert.ok(maxNegGeom !== null);
  for (const coord of Object.values(maxNegGeom)) {
    assert.equal(Number.isFinite(coord), true);
  }
  assert.equal(maxNegGeom.barX, 20);
  assert.equal(maxNegGeom.barW, 100);
  assert.equal(
    computeLooBarGeometry(
      { mean: Number.NaN, ciLow: 0, ciHigh: 1 },
      { absMax: 1, padLeft: 10, plotW: 100 },
    ),
    null,
  );

  // 극단 범위 [-Number.MAX_VALUE, Number.MAX_VALUE] polyline 분할 오버플로 차단 검증
  const extremeSegs = buildFinitePolylineSegments([-Number.MAX_VALUE, 0, Number.MAX_VALUE], {
    minV: -Number.MAX_VALUE,
    maxV: Number.MAX_VALUE,
    totalLen: 3,
    padLeft: 20,
    padTop: 10,
    plotW: 200,
    plotH: 100,
  });
  assert.equal(extremeSegs.length, 1);
  assert.equal(extremeSegs[0].includes('NaN'), false);
  assert.equal(extremeSegs[0].includes('Infinity'), false);
});

test('describeDatasetBadge는 INSUFFICIENT_FOR_PROMOTION과 INSUFFICIENT_DATA를 정직하게 구분하고 isAbortError를 판별한다', () => {
  assert.match(
    describeDatasetBadge({
      datasetKind: 'observed_daily_adjusted',
      promotable: false,
      sufficiencyStatus: 'INSUFFICIENT_FOR_PROMOTION',
    }).text,
    /INSUFFICIENT_FOR_PROMOTION/,
  );
  assert.doesNotMatch(
    describeDatasetBadge({
      datasetKind: 'observed_daily_adjusted',
      promotable: false,
      sufficiencyStatus: 'INSUFFICIENT_FOR_PROMOTION',
    }).text,
    /INSUFFICIENT_DATA/,
  );
  assert.match(
    describeDatasetBadge({
      datasetKind: 'observed_daily_raw',
      promotable: false,
      sufficiencyStatus: 'INSUFFICIENT_DATA',
    }).text,
    /INSUFFICIENT_DATA/,
  );
  assert.match(
    describeDatasetBadge({
      datasetKind: 'synthetic_regime_benchmark',
      promotable: false,
      sufficiencyStatus: 'SYNTHETIC_BENCHMARK',
    }).text,
    /연구·RSI 실증 전용/,
  );
  assert.equal(
    describeDatasetBadge({
      datasetKind: 'observed_daily_adjusted',
      promotable: true,
      sufficiencyStatus: 'SUFFICIENT_FOR_PROMOTION',
    }).tone,
    'teal',
  );

  const domAbort = new DOMException('aborted', 'AbortError');
  const errAbort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  assert.equal(isAbortError(domAbort), true);
  assert.equal(isAbortError(errAbort), true);
  assert.equal(isAbortError(new Error('network failed')), false);
});

test('isRetryableResearchPollError는 일시 오류(네트워크·408·429·5xx)와 영구 4xx(404 등)·AbortError를 정확히 구분한다', () => {
  // 재시도 가능 (일시 오류)
  assert.equal(isRetryableResearchPollError(new ResearchApiError(0, 'NETWORK_ERROR', '네트워크 오류')), true);
  assert.equal(isRetryableResearchPollError(new TypeError('Failed to fetch')), true);
  assert.equal(isRetryableResearchPollError(new Error('socket hang up')), true);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(408, 'HTTP_408', 'Request Timeout')), true);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(429, 'RATE_LIMITED', 'Too Many Requests')), true);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(500, 'INTERNAL', '서버 내부 오류')), true);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(502, 'BAD_GATEWAY', 'Bad Gateway')), true);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(503, 'UNAVAILABLE', '일시 점검 중')), true);

  // 즉시 폴링 중지 (영구 4xx 및 AbortError)
  assert.equal(isRetryableResearchPollError(new DOMException('aborted', 'AbortError')), false);
  assert.equal(isRetryableResearchPollError(Object.assign(new Error('aborted'), { name: 'AbortError' })), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(400, 'BAD_REQUEST', '잘못된 요청')), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(401, 'UNAUTHORIZED', '인증 필요')), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(403, 'FORBIDDEN', '접근 거부')), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(404, 'RUN_NOT_FOUND', '라운드 없음')), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(409, 'CONFLICT', '상태 충돌')), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(410, 'GONE', '삭제된 리소스')), false);
  assert.equal(isRetryableResearchPollError(new ResearchApiError(422, 'UNPROCESSABLE', '처리 불가')), false);
});
