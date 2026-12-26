import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY, type PaperAutopilotSnapshot } from '../shared/paper-autopilot.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  createEmptyAuxiliaryData,
  type OntologyWorkbenchSlice,
} from '../src/ontology/liveAdapter.ts';
import {
  computeTopologyKey,
  hasTopologyChanged,
} from '../src/ontology/renderers/topologyKey.ts';
import {
  DEFAULT_STRATEGY_FILTER_STATE,
  MAX_SAVED_USER_STRATEGIES,
  P1_ENSEMBLE_CATALOG,
  SIGNALBOOK_FAMILIES,
  STRATEGY_BACKBONE_LINKS,
  STRATEGY_LENS_DECKS,
  STRATEGY_UNAVAILABLE_BADGES,
  buildStrategyLensGraph,
  computeRecentFiveTradingDays,
  evaluateRuleCompatibility,
  filterStrategyNodes,
  stabilizeStrategyGraph,
} from '../src/ontology/strategyLensData.ts';
import type { StrategyClusterId } from '../src/ontology/types.ts';

function createSlice(overrides?: Partial<OntologyWorkbenchSlice>): OntologyWorkbenchSlice {
  return {
    state: initialState(),
    status: { ...emptyStatus('demo'), phase: 'ready', complete: true },
    connection: disconnectedConnection(),
    paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
    available: true,
    ...overrides,
  };
}

test('모듈 분해 파사드 계약: strategyLensData 진입점이 분해된 하위 모듈 export를 일관되게 노출한다', () => {
  assert.equal(MAX_SAVED_USER_STRATEGIES, 30);
  assert.equal(STRATEGY_LENS_DECKS.length, 5);
  assert.equal(STRATEGY_BACKBONE_LINKS.length, 22);
  assert.equal(SIGNALBOOK_FAMILIES.length, 4);
  assert.equal(P1_ENSEMBLE_CATALOG.length, 4);
  assert.equal(STRATEGY_UNAVAILABLE_BADGES.length, 4);
  assert.equal(computeRecentFiveTradingDays('2026-12-24').length, 5);
  assert.equal(evaluateRuleCompatibility(undefined).closeOnlyOk, true);
});

test('PM-03 3초 폴링 토폴로지 참조·키 안정화: 가격·예수금·타임스탬프만 갱신 시 토폴로지 키 불변 및 nodes/links 참조 재사용', () => {
  const baseState = initialState();
  const aux = createEmptyAuxiliaryData();
  const expanded = new Set<StrategyClusterId>(['user', 'single']);
  const opts = {
    expandedClusters: expanded,
    selectedNodeId: 'sl-user-0',
    presentationMode: false,
    anchorDate: '2026-12-24',
  };

  // t=0초 첫 폴링
  const sliceT0 = createSlice({ state: baseState });
  const g0 = buildStrategyLensGraph(sliceT0, aux, opts);
  const stable0 = stabilizeStrategyGraph(null, g0)!;
  assert.ok(stable0.topologyKey && stable0.topologyKey.length > 0);

  // t=3초 폴링: workbenchSlice와 state 객체가 새로 생성되고 시세·예수금·updatedAt이 바뀜 (토폴로지 구조 불변)
  const polledState = {
    ...baseState,
    cash: baseState.cash + 150_000,
    tick: baseState.tick + 1,
    revision: baseState.revision + 1,
    updatedAt: '2026-12-24T06:00:03.000Z',
    instruments: baseState.instruments.map((inst, idx) =>
      idx === 0 ? { ...inst, price: inst.price + 500 } : inst,
    ),
  };
  const sliceT3 = createSlice({ state: polledState });
  const g3 = buildStrategyLensGraph(sliceT3, aux, opts);
  const stable3 = stabilizeStrategyGraph(stable0, g3)!;

  // 핵심 불변식: 토폴로지 키 동일 → ThreeOntologyCanvas.rebuildTopologyAndLayout() 스킵 보장
  const key0 = computeTopologyKey(stable0.nodes, stable0.links, stable0.decks, stable0.xAxisTicks, 1.0);
  const key3 = computeTopologyKey(stable3.nodes, stable3.links, stable3.decks, stable3.xAxisTicks, 1.0);
  assert.equal(key3, key0, '3초 폴링만으로 토폴로지 키가 변하면 안 됩니다');
  assert.equal(hasTopologyChanged(key0, key3), false);
  assert.equal(g3.links, g0.links, '동일 토폴로지 폴링 시 interned links 배열 참조를 순수 보존해야 합니다');
  assert.equal(stable3.links, stable0.links, 'stabilizeStrategyGraph 역시 links 배열 참조를 보존해야 합니다');

  // 구조 변경 시(클러스터 추가 펼침 / 선택 변경 / 층간 분해 변경) 반드시 토폴로지 키 변경 탐지
  const gExpanded = buildStrategyLensGraph(sliceT3, aux, {
    ...opts,
    expandedClusters: new Set<StrategyClusterId>(['user', 'single', 'preset']),
  });
  const keyExpanded = computeTopologyKey(
    gExpanded.nodes,
    gExpanded.links,
    gExpanded.decks,
    gExpanded.xAxisTicks,
    1.0,
  );
  assert.equal(hasTopologyChanged(key3, keyExpanded), true, '클러스터 펼침 시 토폴로지 재빌드 트리거');

  const keyExploded = computeTopologyKey(
    stable3.nodes,
    stable3.links,
    stable3.decks,
    stable3.xAxisTicks,
    1.8,
  );
  assert.equal(hasTopologyChanged(key3, keyExploded), true, '층간 분해 변경 시 토폴로지 재빌드 트리거');

  const gDifferentSel = buildStrategyLensGraph(sliceT3, aux, {
    ...opts,
    selectedNodeId: 'sl-single-ma_crossover',
  });
  const keyDifferentSel = computeTopologyKey(
    gDifferentSel.nodes,
    gDifferentSel.links,
    gDifferentSel.decks,
    gDifferentSel.xAxisTicks,
    1.0,
  );
  assert.equal(hasTopologyChanged(key3, keyDifferentSel), true, '선택 전략 관통 링크 변경 시 토폴로지 재빌드 트리거');
});

test('M1 음성 회귀: SignalBook 투표 수(liveBadges)·전략 parameters 변경 시 topologyKey는 불변이면서 최신 표시값이 즉시 반영된다', () => {
  const baseState = initialState();
  const aux = createEmptyAuxiliaryData();
  const expanded = new Set<StrategyClusterId>(['user', 'signalbook']);
  const opts = {
    expandedClusters: expanded,
    selectedNodeId: 'sl-user-0',
    presentationMode: false,
    anchorDate: '2026-12-24',
  };

  const makeAutopilotWithTrendVote = (trendVote: -1 | 0 | 1): PaperAutopilotSnapshot => ({
    revision: 2,
    armed: true,
    armedAt: '2026-12-24T00:05:00.000Z',
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day: '2026-12-24',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'shadow' },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 5,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day: '2026-12-24',
      baselineEquity: 10_000_000,
      currentEquity: 10_050_000,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['005930'],
      reconciledAt: '2026-12-24T00:06:00.000Z',
      lastDefensePollAt: null,
    },
    signalBook: {
      day: '2026-12-24',
      inputsHash: '2'.repeat(64),
      generatedAt: '2026-12-24T00:01:00.000Z',
      midSession: false,
      cautiousMacro: false,
      studioCandidatesUsed: 0,
      subscribedCodes: ['005930'],
      candidates: [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          heldQty: 5,
          asOfDate: '20261224',
          lastClose: 72800,
          entryTriggerPrice: 71700,
          breakoutOnly: false,
          stopPrice: 70200,
          takeProfitPrice: 78600,
          chandelierStop: 70800,
          atrValue: 1100,
          relativeVolume: 1.3,
          votes: { trend: trendVote, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: trendVote },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 700_000,
          exposureRoom: 1_400_000,
          subscribed: true,
          sources: ['holding'],
          reasons: [],
        },
      ],
      warnings: [],
    },
    positions: [],
    dailyClose: null,
    events: [],
    message: 'Shadow 가동',
  });

  // t=0초: trend 투표 0(관망), 저장 전략 fast=5 / slow=20 / qty=1
  const g0 = buildStrategyLensGraph(
    createSlice({ state: baseState, autopilot: makeAutopilotWithTrendVote(0) }),
    aux,
    opts,
  );
  const s0 = stabilizeStrategyGraph(null, g0)!;
  const sbTrend0 = s0.nodes.find(n => n.id === 'sl-sb-trend')!;
  const user0 = s0.nodes.find(n => n.id === 'sl-user-0')!;
  assert.ok(sbTrend0.strategyDetail?.liveBadges.some(b => b.label === '투표 관망'));
  assert.equal(user0.strategyDetail?.parameters.find(p => p.label === '기준 수량')?.value, '1주');

  // t=3초: 동일 토폴로지(노드/링크 구조 동일)에서 trend 투표 +1, 전략 파라미터 fast=9/slow=30/qty=7 변경
  const updatedState = {
    ...baseState,
    strategies: baseState.strategies.map((st, idx) =>
      idx === 0 ? { ...st, fast: 9, slow: 30, qty: 7 } : st,
    ),
  };
  const g3 = buildStrategyLensGraph(
    createSlice({ state: updatedState, autopilot: makeAutopilotWithTrendVote(1) }),
    aux,
    opts,
  );
  const s3 = stabilizeStrategyGraph(s0, g3)!;

  // 토폴로지 키와 links 참조는 불변(3D 지오메트리 재빌드 0건)
  assert.equal(s3.topologyKey, s0.topologyKey);
  assert.equal(hasTopologyChanged(s0.topologyKey!, s3.topologyKey!), false);
  assert.equal(s3.links, s0.links);

  // 인스펙터·Micro2DCircuitView용 최신 nodes 표시값(liveBadges·parameters)은 낡은 값 없이 즉시 반영!
  const sbTrend3 = s3.nodes.find(n => n.id === 'sl-sb-trend')!;
  const user3 = s3.nodes.find(n => n.id === 'sl-user-0')!;
  assert.ok(
    sbTrend3.strategyDetail?.liveBadges.some(b => b.label === '투표 +1/-0'),
    'SignalBook 투표 수 변경이 liveBadges에 즉시 반영되어야 합니다',
  );
  assert.equal(user3.strategyDetail?.parameters.find(p => p.label === '단기 기간(fast)')?.value, '9');
  assert.equal(user3.strategyDetail?.parameters.find(p => p.label === '장기 기간(slow)')?.value, '30');
  assert.equal(user3.strategyDetail?.parameters.find(p => p.label === '기준 수량')?.value, '7주');
});

test('전략 스튜디오 탐색 필터(6계통·호환성·실행상태·검색어) 및 프레젠테이션 마스킹 누출 차단(PM-04)', () => {
  const base = initialState();
  const slice = createSlice({
    state: {
      ...base,
      strategies: [
        {
          id: 'secret-strat-id-99',
          name: '초비밀 삼성전자 돌파전략',
          code: '005930',
          fast: 5,
          slow: 20,
          qty: 3,
          active: true,
          lastSignal: 'buy',
          lastTick: 2,
          environment: 'kis-paper',
          rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
        },
      ],
    },
  });
  const allClusters = new Set<StrategyClusterId>([
    'single',
    'portfolio',
    'p1',
    'preset',
    'user',
    'signalbook',
  ]);

  // 1) 일반 모드: 6계통·호환성·실행 상태·검색어 필터 정확성
  const normalGraph = buildStrategyLensGraph(slice, createEmptyAuxiliaryData(), {
    expandedClusters: allClusters,
    selectedNodeId: null,
    presentationMode: false,
    anchorDate: '2026-12-24',
  });

  const userOnly = filterStrategyNodes(
    normalGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, cluster: 'user' },
    false,
  );
  assert.ok(userOnly.some(n => n.id === 'sl-user-0'));
  assert.equal(userOnly.every(n => n.clusterId === 'user'), true);

  const demoCompat = filterStrategyNodes(
    normalGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, compatibility: 'demo' },
    false,
  );
  assert.ok(demoCompat.length >= 4);
  assert.equal(demoCompat.every(n => n.strategyDetail?.compatibility?.closeOnlyOk === true), true);

  const dailyOnly = filterStrategyNodes(
    normalGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, compatibility: 'daily-only' },
    false,
  );
  assert.ok(dailyOnly.some(n => n.id === 'sl-single-volatility_breakout'));
  assert.equal(
    dailyOnly.every(
      n =>
        n.strategyDetail?.compatibility?.closeOnlyOk === false &&
        n.strategyDetail?.compatibility?.realtimeOk === false,
    ),
    true,
  );

  const activeOnly = filterStrategyNodes(
    normalGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, cluster: 'user', activity: 'active' },
    false,
  );
  assert.ok(activeOnly.some(n => n.id === 'sl-user-0'));

  const searchNormal = filterStrategyNodes(
    normalGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, query: '초비밀 삼성전자' },
    false,
  );
  assert.equal(searchNormal.length, 1);
  assert.equal(searchNormal[0].id, 'sl-user-0');

  // 2) 프레젠테이션 모드 ON: 민감 키워드(원문 전략명·전략 ID·종목코드) 검색 결과 0건으로 1비트 역추적 차단
  const maskedGraph = buildStrategyLensGraph(slice, createEmptyAuxiliaryData(), {
    expandedClusters: allClusters,
    selectedNodeId: 'sl-user-0',
    presentationMode: true,
    anchorDate: '2026-12-24',
  });

  for (const sensitiveQuery of ['초비밀', '삼성전자', 'secret-strat-id-99', '005930']) {
    const leaked = filterStrategyNodes(
      maskedGraph.nodes,
      'ALL',
      { ...DEFAULT_STRATEGY_FILTER_STATE, query: sensitiveQuery },
      true,
    );
    assert.equal(
      leaked.length,
      0,
      `프레젠테이션 모드에서 민감 검색어(${sensitiveQuery})로 노드가 매칭되면 안 됩니다`,
    );
  }

  // 마스킹 라벨('전략 #') 검색은 정상 동작
  const maskedSearch = filterStrategyNodes(
    maskedGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, query: '전략 #' },
    true,
  );
  assert.ok(maskedSearch.length >= 1);
  assert.equal(maskedSearch.every(n => /^전략 #\d+$/.test(n.label)), true);

  // m4 정책 경계: 프레젠테이션 모드에서도 compatibility/activity 필터는 기존 인스펙터 노출 범위(호환성·활성 메타)와
  // 동일하게 동작하되, 필터 결과 노드 페이로드에 원문 민감정보(전략명·ID·종목코드·환경 코드)를 전혀 노출하지 않는다.
  const maskedDemoCompat = filterStrategyNodes(
    maskedGraph.nodes,
    'ALL',
    { ...DEFAULT_STRATEGY_FILTER_STATE, cluster: 'user', compatibility: 'demo', activity: 'active' },
    true,
  );
  assert.equal(maskedDemoCompat.length, 1);
  assert.match(maskedDemoCompat[0].label, /^전략 #\d+$/);
  const maskedFilteredJson = JSON.stringify({
    label: maskedDemoCompat[0].label,
    summary: maskedDemoCompat[0].summary,
    detail: maskedDemoCompat[0].strategyDetail,
  });
  for (const forbidden of ['초비밀', '삼성전자', 'secret-strat-id-99', '005930', 'kis-paper']) {
    assert.equal(
      maskedFilteredJson.includes(forbidden),
      false,
      `프레젠테이션 모드 필터 결과에 민감정보(${forbidden})가 노출되면 안 됩니다`,
    );
  }
});
