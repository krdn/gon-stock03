import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY, type PaperAutopilotSnapshot } from '../shared/paper-autopilot.ts';
import { GUARDRAIL_KINDS } from '../shared/quant/types.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import { computeExplodedY } from '../src/ontology/graphEngine.ts';
import {
  createEmptyAuxiliaryData,
  deriveLiveTelemetry,
  parseTradingSettingsSafely,
  type OntologyWorkbenchSlice,
} from '../src/ontology/liveAdapter.ts';
import {
  MAX_SAVED_USER_STRATEGIES,
  SIGNALBOOK_FAMILIES,
  STRATEGY_LENS_DECKS,
  STRATEGY_UNAVAILABLE_BADGES,
  buildStrategyLensGraph,
  buildStrategyLensGraphIfActive,
  computeRecentFiveTradingDays,
} from '../src/ontology/strategyLensData.ts';
import type { StrategyClusterId } from '../src/ontology/types.ts';

function createBaseSlice(overrides?: Partial<OntologyWorkbenchSlice>): OntologyWorkbenchSlice {
  return {
    state: initialState(),
    status: { ...emptyStatus('demo'), phase: 'ready', complete: true },
    connection: disconnectedConnection(),
    paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
    available: true,
    ...overrides,
  };
}

function createSampleAutopilot(day: string): PaperAutopilotSnapshot {
  return {
    revision: 3,
    armed: true,
    armedAt: `${day}T00:05:00.000Z`,
    phase: 'live_ws',
    wsMode: 'live_ws',
    haltReason: null,
    day,
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'shadow' },
    effectiveLimits: {
      maxOrderAmount: 1_000_000,
      maxPositionAmount: 2_500_000,
      dailyLossLimit: 300_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 12,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day,
      baselineEquity: 10_000_000,
      currentEquity: 10_120_000,
      drawdown: 0,
      dailyLossLimit: 300_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: true,
      socketOwner: 'autopilot',
      subscribedCodes: ['005930', '069500'],
      reconciledAt: `${day}T00:06:00.000Z`,
      lastDefensePollAt: null,
    },
    signalBook: {
      day,
      inputsHash: '1'.repeat(64),
      generatedAt: `${day}T00:01:00.000Z`,
      midSession: false,
      cautiousMacro: false,
      studioCandidatesUsed: 0,
      subscribedCodes: ['005930', '069500'],
      candidates: [
        {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          heldQty: 10,
          asOfDate: day.replaceAll('-', ''),
          lastClose: 72800,
          entryTriggerPrice: 71700,
          breakoutOnly: false,
          stopPrice: 70200,
          takeProfitPrice: 78600,
          chandelierStop: 70800,
          atrValue: 1100,
          relativeVolume: 1.4,
          votes: { trend: 1, squeeze: 0, meanReversion: -1, breakout: 1, studio: 0, totalScore: 1 },
          studioEvidence: null,
          vetoed: false,
          vetoReasons: [],
          allocatedBudget: 800_000,
          exposureRoom: 1_500_000,
          subscribed: true,
          sources: ['holding', 'morning'],
          reasons: ['[추세:ma_crossover] 골든크로스'],
        },
      ],
      warnings: [],
    },
    positions: [],
    dailyClose: null,
    events: [
      {
        id: 'ap-ev-1',
        at: `${day}T00:10:00.000Z`,
        day,
        level: 'info',
        kind: 'shadow_signal',
        code: '005930',
        title: '삼성전자 Shadow 진입 신호',
        detail: '합산 +1점 조건 충족 (주문 미전송)',
      },
    ],
    message: 'Shadow 정상 가동',
  };
}

test('전략 렌즈 기본 그래프: 5층 데크·접힘 상태 비겹침(거리≥2.8)·척추 22개·선택 전 관통 링크 0건', () => {
  const slice = createBaseSlice();
  const aux = createEmptyAuxiliaryData();
  const graph = buildStrategyLensGraph(slice, aux, {
    expandedClusters: new Set(),
    selectedNodeId: null,
    presentationMode: false,
    anchorDate: '2026-12-24',
  });

  assert.equal(graph.decks.length, 5);
  assert.equal(STRATEGY_LENS_DECKS.length, 5);
  assert.equal(graph.nodes.length, 27, '기본 접힘 상태는 6(L1)+5(L2)+6(L3 허브)+6(L4)+4(L5)=27노드');

  // 같은 층 노드 비겹침(거리 >= 2.8)
  const idSet = new Set<string>();
  for (const node of graph.nodes) {
    assert.equal(idSet.has(node.id), false, `중복 노드 ID: ${node.id}`);
    idSet.add(node.id);
    assert.notEqual(node.isInstancedMember, true, '기본 접힘 상태에서는 InstancedMesh 멤버가 0개여야 함');
  }
  for (let i = 0; i < graph.nodes.length; i += 1) {
    for (let j = i + 1; j < graph.nodes.length; j += 1) {
      const a = graph.nodes[i];
      const b = graph.nodes[j];
      if (a.layer !== b.layer) continue;
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      assert.ok(dist >= 2.8, `같은 층(${a.layer}) 노드 과밀: ${a.id} ↔ ${b.id} (${dist.toFixed(2)})`);
    }
  }

  // 층간 단조 증가 확인
  const yL1 = computeExplodedY('L1', 1.6);
  const yL5 = computeExplodedY('L5', 1.6);
  assert.ok(yL1 < yL5);

  // 척추 링크 20~32 범위 및 비선택 시 멤버 관통 링크 0건
  assert.equal(graph.links.every(l => l.isBackbone), true);
  assert.ok(graph.links.length >= 20 && graph.links.length <= 32);
  for (const link of graph.links) {
    assert.ok(idSet.has(link.source), `미존재 source: ${link.source}`);
    assert.ok(idSet.has(link.target), `미존재 target: ${link.target}`);
  }
  assert.equal(graph.selectedThroughPath.nodeIds.length, 0);
  assert.equal(graph.selectedThroughPath.linkIds.length, 0);
});

test('전략 렌즈 범위: 정적 20종(11+5+4)·초보 프리셋 5종·저장 전략 최대 30개(slice 8 해제)·SignalBook 4계통·가드레일 15종', () => {
  const base = initialState();
  const thirtyFiveStrategies = Array.from({ length: 35 }, (_, idx) => ({
    id: `user-strat-${idx + 1}`,
    name: `사용자 전략 ${idx + 1}`,
    code: idx % 2 === 0 ? '005930' : '069500',
    fast: 5,
    slow: 20,
    qty: 2,
    active: idx < 4,
    lastSignal: (idx === 0 ? 'buy' : 'hold') as 'buy' | 'sell' | 'hold',
    lastTick: 10,
    environment: (idx % 2 === 0 ? 'demo' : 'kis-paper') as 'demo' | 'kis-paper',
  }));
  const slice = createBaseSlice({
    state: { ...base, strategies: thirtyFiveStrategies },
    autopilot: createSampleAutopilot('2026-12-24'),
  });
  const aux = createEmptyAuxiliaryData();
  const allClusters = new Set<StrategyClusterId>([
    'single',
    'portfolio',
    'p1',
    'preset',
    'user',
    'signalbook',
  ]);
  const graph = buildStrategyLensGraph(slice, aux, {
    expandedClusters: allClusters,
    selectedNodeId: null,
    presentationMode: false,
    anchorDate: '2026-12-24',
  });

  assert.equal(graph.counts.staticSingle, 11);
  assert.equal(graph.counts.staticPortfolio, 5);
  assert.equal(graph.counts.staticP1Ensemble, 4);
  assert.equal(graph.counts.staticTotal, 20);
  assert.equal(graph.counts.beginnerPresets, 5);
  assert.equal(graph.counts.savedUserTotal, 35);
  assert.equal(graph.counts.savedUserShown, MAX_SAVED_USER_STRATEGIES);
  assert.equal(graph.counts.savedUserShown, 30);
  assert.equal(graph.counts.savedUserActive, 4);
  assert.equal(graph.counts.signalBookFamilies, 4);
  assert.equal(SIGNALBOOK_FAMILIES.length, 4);
  assert.equal(graph.counts.signalBookActiveFamilies, 3);

  const memberNodes = graph.nodes.filter(n => n.isInstancedMember);
  assert.equal(memberNodes.length, 20 + 5 + 30 + 4, '전체 펼침 시 59개 동형 전략 멤버 InstancedMesh 노드 생성');

  // 시스템 렌즈 liveAdapter 역시 slice(0,8) 제한 해제되어 최대 30개 위성 반환
  const telemetry = deriveLiveTelemetry(slice, aux, false);
  assert.equal(telemetry.liveSatellitesByNodeId['easy-strategies'].length, 30);

  // L4 가드레일 15종 전수 반영 확인
  const l4GuardrailText = graph.nodes
    .filter(n => n.id.startsWith('sl-l4-guardrails-'))
    .map(n => JSON.stringify(n.strategyDetail))
    .join('\n');
  for (const kind of GUARDRAIL_KINDS) {
    assert.ok(l4GuardrailText.includes(kind), `가드레일 15종 누락: ${kind}`);
  }
});

test('전략 선택 시 L1~L5 관통 경로(선택 전략 전용)·호환성(assertCloseOnly/Realtime)·스튜디오 링크·4대 미제공 배지 검증', () => {
  const base = initialState();
  const slice = createBaseSlice({
    state: {
      ...base,
      strategies: [
        {
          id: 'my-ma-kis',
          name: 'KIS 모의 이평교차',
          code: '005930',
          fast: 5,
          slow: 20,
          qty: 3,
          active: true,
          lastSignal: 'buy',
          lastTick: 5,
          environment: 'kis-paper',
          rule: { kind: 'ma_crossover', maType: 'sma', fast: 5, slow: 20 },
        },
      ],
    },
    autopilot: createSampleAutopilot('2026-12-24'),
  });
  const aux = {
    ...createEmptyAuxiliaryData(),
    tradingSettings: parseTradingSettingsSafely({
      active: {
        kind: 'strategy',
        strategyId: 'my-ma-kis',
        maxOrderAmount: 500_000,
        sellPolicy: 'account',
      },
      plans: {},
      usage: { attempts: 2, amount: 140_000 },
    }),
  };

  // 1) 저장 사용자 전략 선택
  const userGraph = buildStrategyLensGraph(slice, aux, {
    expandedClusters: new Set<StrategyClusterId>(['user', 'single']),
    selectedNodeId: 'sl-user-0',
    presentationMode: false,
    anchorDate: '2026-12-24',
  });
  const selectedUser = userGraph.nodes.find(n => n.id === 'sl-user-0')!;
  assert.ok(selectedUser.strategyDetail);
  assert.equal(selectedUser.strategyDetail.isLiveActive, true);
  assert.equal(selectedUser.strategyDetail.compatibility?.closeOnlyOk, true);
  assert.equal(selectedUser.strategyDetail.compatibility?.realtimeOk, true);
  assert.equal(
    selectedUser.strategyDetail.studioRoute,
    '/strategies?tab=operations&environment=kis-paper#strategy-my-ma-kis',
  );
  assert.equal(selectedUser.strategyDetail.unavailableCapabilities.length, 4);
  assert.equal(STRATEGY_UNAVAILABLE_BADGES.length, 4);

  // L1~L5 전 층이 관통 경로에 포함되고, 비선택 단일 규칙 멤버의 링크는 생성되지 않아야 함
  const pathLayers = new Set(
    userGraph.selectedThroughPath.nodeIds.map(id => userGraph.nodes.find(n => n.id === id)?.layer),
  );
  assert.deepEqual([...pathLayers].sort(), ['L1', 'L2', 'L3', 'L4', 'L5']);
  assert.equal(
    userGraph.links.some(l => l.source === 'sl-single-volatility_breakout' || l.target === 'sl-single-volatility_breakout'),
    false,
    '비선택 전략 멤버의 관통 링크는 그리지 않아야 함',
  );

  // 2) volatility_breakout 호환성(DEMO·실시간 미지원) 검증
  const vbGraph = buildStrategyLensGraph(slice, aux, {
    expandedClusters: new Set<StrategyClusterId>(['single']),
    selectedNodeId: 'sl-single-volatility_breakout',
    presentationMode: false,
    anchorDate: '2026-12-24',
  });
  const vbNode = vbGraph.nodes.find(n => n.id === 'sl-single-volatility_breakout')!;
  assert.equal(vbNode.strategyDetail?.compatibility?.closeOnlyOk, false);
  assert.equal(vbNode.strategyDetail?.compatibility?.realtimeOk, false);
  assert.equal(vbNode.strategyDetail?.includedInSignalBook, false);
});

test('4D 최근 5거래일 신호 타임라인: KRX 거래일 산출·빈 구간 빈 칸 유지·민감 ID 0건', () => {
  // 2026-12-25(크리스마스 휴장) 기준 직전 5거래일은 12-18, 12-21, 12-22, 12-23, 12-24
  const fiveDays = computeRecentFiveTradingDays('2026-12-25');
  assert.equal(fiveDays.length, 5);
  assert.equal(fiveDays.includes('2026-12-25'), false, '휴장일은 제외되어야 함');
  for (const d of fiveDays) {
    assert.equal(isKrxTradingDay(d), true, `KRX 거래일이어야 함: ${d}`);
  }
  assert.equal(fiveDays[4], '2026-12-24');

  const base = initialState();
  const slice = createBaseSlice({
    state: {
      ...base,
      strategies: [
        {
          ...base.strategies[0],
          active: true,
          lastSignal: 'buy',
          evaluations: [
            {
              event: 'close-eval',
              at: '2026-12-22T06:35:00.000Z',
              revision: 1,
              signal: 'buy',
              status: 'accepted',
              reason: '단기선 상향 돌파',
              requestId: 'SECRET-EVAL-REQ-999',
              brokerId: 'SECRET-EVAL-BRK-888',
            },
          ],
        },
      ],
    },
    autopilot: createSampleAutopilot('2026-12-24'),
  });

  const graph = buildStrategyLensGraph(slice, createEmptyAuxiliaryData(), {
    expandedClusters: new Set<StrategyClusterId>(['user', 'signalbook']),
    selectedNodeId: null,
    presentationMode: false,
    anchorDate: '2026-12-25',
  });

  assert.equal(graph.timelineDays.length, 5);
  // 12-18, 12-21, 12-23은 기록이 없으므로 반드시 빈 칸(isEmpty: true, signals: [])
  assert.equal(graph.timelineDays[0].isEmpty, true);
  assert.equal(graph.timelineDays[0].signals.length, 0);
  assert.equal(graph.timelineDays[1].isEmpty, true);
  assert.equal(graph.timelineDays[3].isEmpty, true);

  // 12-22는 evaluations[] 기록 1건, 12-24는 SignalBook 투표 + 이벤트 기록
  assert.equal(graph.timelineDays[2].day, '2026-12-22');
  assert.equal(graph.timelineDays[2].isEmpty, false);
  assert.equal(graph.timelineDays[2].signals.length, 1);
  assert.equal(graph.timelineDays[4].day, '2026-12-24');
  assert.equal(graph.timelineDays[4].isEmpty, false);
  assert.ok(graph.timelineDays[4].signals.length >= 3);

  const serialized = JSON.stringify(graph);
  assert.equal(serialized.includes('SECRET-EVAL-REQ-999'), false);
  assert.equal(serialized.includes('SECRET-EVAL-BRK-888'), false);
});

test('M1: 전략 렌즈 비활성(system) 시 strategyGraph 빌드를 조기 반환(null)하고 활성(strategy) 시에만 생성한다', () => {
  const slice = createBaseSlice();
  const aux = createEmptyAuxiliaryData();
  const opts = {
    expandedClusters: new Set<StrategyClusterId>(),
    selectedNodeId: null,
    presentationMode: false,
    anchorDate: '2026-12-24',
  };
  assert.equal(buildStrategyLensGraphIfActive('system', slice, aux, opts), null);
  const activeGraph = buildStrategyLensGraphIfActive('strategy', slice, aux, opts);
  assert.notEqual(activeGraph, null);
  assert.equal(activeGraph?.nodes.length, 27);
});

test('프레젠테이션 모드 전수 마스킹(전략명·ID·파라미터·종목·금액·유니버스·집계 건수·계약 배지·환경) 및 비식별화 검증', () => {
  const base = initialState();
  const slice = createBaseSlice({
    state: {
      ...base,
      orders: [
        {
          id: 'ord-1',
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 72000,
          status: 'filled',
          createdAt: '2026-12-24T01:00:00.000Z',
          source: 'demo',
          fee: 100,
          requestId: 'req-demo-1',
        },
      ],
      strategies: [
        {
          id: 'my-secret-alpha-77',
          name: '초비밀 삼성전자 스캘핑 전략',
          code: '005930',
          fast: 7,
          slow: 23,
          qty: 19,
          active: true,
          lastSignal: 'buy',
          lastTick: 3,
          environment: 'kis-paper',
          evaluations: [
            {
              event: 'eval-1',
              at: '2026-12-24T01:00:00.000Z',
              revision: 1,
              signal: 'buy',
              status: 'accepted',
              reason: '삼성전자 005930 돌파 진입',
            },
          ],
        },
      ],
    },
    autopilot: createSampleAutopilot('2026-12-24'),
  });
  const aux = {
    ...createEmptyAuxiliaryData(),
    ledger: {
      available: true,
      total: 17,
      sending: 0,
      accepted: 1,
      unknown: 0,
      rejected: 0,
      partial: 0,
      filled: 16,
      cancelled: 0,
    },
    tradingSettings: parseTradingSettingsSafely({
      active: {
        kind: 'strategy',
        strategyId: 'my-secret-alpha-77',
        maxOrderAmount: 987_654,
        sellPolicy: 'account',
        ledgerPath: '/home/secret/run.sqlite',
      },
      plans: {},
    }),
  };

  const allClusters = new Set<StrategyClusterId>([
    'single',
    'portfolio',
    'p1',
    'preset',
    'user',
    'signalbook',
  ]);
  const maskedGraph = buildStrategyLensGraph(slice, aux, {
    expandedClusters: allClusters,
    selectedNodeId: 'sl-user-0',
    presentationMode: true,
    anchorDate: '2026-12-24',
  });

  const userNode = maskedGraph.nodes.find(n => n.id === 'sl-user-0')!;
  assert.match(userNode.label, /^전략 #\d+$/);
  assert.match(userNode.strategyDetail?.displayId ?? '', /^strat-masked-\d+$/);

  // M2: 집계 건수(등록 종목 수, 구독 N/18, DEMO 주문·KIS 원장 건수), 계약 연결 배지, 환경(demo/kis-paper) 마스킹 단언
  assert.equal(maskedGraph.nodeOverlays['sl-l1-single-code'].statusBadge, '등록 ••종목');
  assert.equal(maskedGraph.nodeOverlays['sl-l1-signalbook-pool'].statusBadge, '구독 ••/••');
  assert.equal(maskedGraph.nodeOverlays['sl-l5-demo-sim'].statusBadge, 'DEMO 주문 ••건 · 표시만');
  assert.equal(
    maskedGraph.nodeOverlays['sl-l5-demo-sim'].metrics.find(m => m.label === 'DEMO 누적 주문')?.value,
    '••건',
  );
  assert.equal(maskedGraph.nodeOverlays['sl-l5-signalbook-autopilot'].statusBadge, '자율 상태 비공개 · 표시만');
  assert.equal(
    maskedGraph.nodeOverlays['sl-l5-signalbook-autopilot'].metrics.find(m => m.label === 'SignalBook 후보')?.value,
    '••종목',
  );
  assert.equal(
    maskedGraph.nodeOverlays['sl-l5-signalbook-autopilot'].metrics.find(m => m.label === 'KIS 원장 건수')?.value,
    '••건',
  );
  assert.equal(maskedGraph.nodeOverlays['sl-l5-strategy-contract'].statusBadge, '계약 상태 비공개 · Plane L 잠금');
  assert.equal(
    maskedGraph.nodeOverlays['sl-l5-strategy-contract'].metrics.find(m => m.label === '활성 전략 계약')?.value,
    '계약 상태 비공개',
  );
  assert.equal(
    maskedGraph.nodeOverlays['sl-l5-strategy-contract'].metrics.find(m => m.label === '계약 주문 상한')?.value,
    '••••',
  );
  assert.equal(maskedGraph.nodes.find(n => n.id === 'sl-cluster-user')?.label, '저장 사용자 전략 (••/••)');
  assert.equal(maskedGraph.nodeOverlays['sl-cluster-user'].statusBadge, '펼침 · ••종');

  // 저장 전략 배지·라우트·오버레이에 환경(demo/kis-paper) 및 계약 연결 여부 비노출 검증
  const userBadges = (userNode.strategyDetail?.liveBadges ?? []).map(b => b.label);
  assert.ok(userBadges.includes('환경 비공개'));
  assert.ok(userBadges.includes('계약 상태 비공개'));
  assert.equal(userBadges.includes('strategy_contract 연결'), false);
  assert.equal(userBadges.some(b => /demo|kis-paper/i.test(b)), false);
  assert.equal(userNode.strategyDetail?.studioRoute, '/strategies?tab=operations');
  assert.equal(userNode.strategyDetail?.easyRoute, '/strategies-easy');
  assert.equal(maskedGraph.nodeOverlays['sl-user-0'].metrics.find(m => m.label === '환경')?.value, '환경 비공개');
  assert.equal(maskedGraph.nodeOverlays['sl-user-0'].metrics.find(m => m.label === '평가 기록')?.value, '••건');

  // 계약 미연결 상태에서도 프레젠테이션 모드 배지가 동일(계약 여부 1비트 누출 차단)
  const unboundMaskedGraph = buildStrategyLensGraph(slice, createEmptyAuxiliaryData(), {
    expandedClusters: new Set<StrategyClusterId>(['user']),
    selectedNodeId: 'sl-user-0',
    presentationMode: true,
    anchorDate: '2026-12-24',
  });
  assert.equal(
    unboundMaskedGraph.nodeOverlays['sl-l5-strategy-contract'].statusBadge,
    maskedGraph.nodeOverlays['sl-l5-strategy-contract'].statusBadge,
  );
  assert.deepEqual(
    unboundMaskedGraph.nodes.find(n => n.id === 'sl-user-0')?.strategyDetail?.liveBadges.map(b => b.label),
    userBadges,
  );

  // 모든 전략 멤버의 이름·displayId·파라미터 값 마스킹 검증
  for (const node of maskedGraph.nodes.filter(n => n.isInstancedMember)) {
    assert.match(node.label, /^전략 #\d+$/, `전략명 마스킹 누락: ${node.label}`);
    assert.match(node.strategyDetail?.displayId ?? '', /^strat-masked-\d+$/);
    for (const p of node.strategyDetail?.parameters ?? []) {
      assert.ok(
        ['•••', '••••', '••주', '••'].includes(p.value),
        `파라미터 값 마스킹 누락(${node.id} / ${p.label}): ${p.value}`,
      );
    }
    for (const uni of node.strategyDetail?.universeItems ?? []) {
      assert.equal(/\d{6}|삼성전자|SK하이닉스|KODEX/.test(uni), false, `유니버스 마스킹 누락: ${uni}`);
    }
  }

  // 표시용 페이로드(label·summary·strategyDetail·nodeOverlays·timelineDays)에서 원문 누출 0건 검증
  const visiblePayload = JSON.stringify({
    nodes: maskedGraph.nodes.map(n => ({
      label: n.label,
      shortLabel: n.shortLabel,
      summary: n.summary,
      strategyDetail: n.strategyDetail,
    })),
    overlays: maskedGraph.nodeOverlays,
    timeline: maskedGraph.timelineDays,
  });
  for (const forbidden of [
    '초비밀 삼성전자',
    'my-secret-alpha-77',
    '005930',
    '069500',
    '000660',
    '987,654',
    '1,000,000',
    '2,500,000',
    '삼성전자',
    'SK하이닉스',
    'KODEX 200',
    '등록 1종목',
    '구독 2/18',
    'DEMO 주문 1건',
    '17건',
    'strategy_contract 연결',
    '계약 활성',
    '계약 대기',
    '환경 kis-paper',
    '환경 demo',
    '/home/',
  ]) {
    assert.equal(visiblePayload.includes(forbidden), false, `프레젠테이션 마스킹 누출 금지: ${forbidden}`);
  }
});
