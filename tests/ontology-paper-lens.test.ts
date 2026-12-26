import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY, type PaperAutopilotSnapshot } from '../shared/paper-autopilot.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  createEmptyAuxiliaryData,
  parseLedgerCountsSafely,
  parseTradingSettingsSafely,
  type OntologyWorkbenchSlice,
} from '../src/ontology/liveAdapter.ts';
import { resolveEdgePairIds } from '../src/ontology/graphEngine.ts';
import {
  PAPER_LENS_DECKS,
  PAPER_LENS_LINKS,
  PAPER_LENS_NODES,
  PAPER_LENS_X_AXIS_TICKS,
  PAPER_SCENARIOS,
  buildPaperLensGraph,
  buildPaperLensGraphIfActive,
  derivePaperLiveDiagnosis,
  resolvePaperScenarioState,
} from '../src/ontology/paperLensData.ts';
import { computeTopologyKey, hasTopologyChanged } from '../src/ontology/renderers/topologyKey.ts';
import { screens } from '../src/specs.ts';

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

function makeAutopilot(overrides?: Partial<PaperAutopilotSnapshot>): PaperAutopilotSnapshot {
  return {
    revision: 3,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
    haltReason: null,
    day: '2026-12-24',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'shadow' },
    effectiveLimits: {
      maxOrderAmount: 800_000,
      maxPositionAmount: 2_000_000,
      dailyLossLimit: 250_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 2,
      ledgerBuyAllowed: true,
      ledgerProtectiveExitSlotsRemaining: 50,
    },
    lossLatch: {
      day: '2026-12-24',
      baselineEquity: 10_000_000,
      currentEquity: 10_000_000,
      drawdown: 0,
      dailyLossLimit: 250_000,
      locked: false,
    },
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: false,
      socketOwner: null,
      subscribedCodes: [],
      reconciledAt: null,
      lastDefensePollAt: null,
    },
    signalBook: null,
    positions: [],
    dailyClose: null,
    events: [],
    message: '대기',
    ...overrides,
  };
}

test('모의매매 사용법 렌즈 5단계 매핑·좌표 비겹침·실링크 무결성 및 screens 15개 불변 계약', () => {
  assert.equal(screens.length, 15, '기존 screens 15개 불변 계약 유지');
  assert.equal(PAPER_LENS_DECKS.length, 5);
  assert.deepEqual(
    PAPER_LENS_DECKS.map(d => d.id),
    ['L1', 'L2', 'L3', 'L4', 'L5'],
  );
  assert.ok(PAPER_LENS_NODES.length >= 15);

  const nodeMap = new Map(PAPER_LENS_NODES.map(n => [n.id, n]));
  assert.equal(nodeMap.size, PAPER_LENS_NODES.length, '중복 노드 ID 금지');

  // 모든 노드에 초보자 상세 메타·화면 용어·쉬운 번역·/paper 딥링크 구비 검증
  for (const node of PAPER_LENS_NODES) {
    assert.ok(node.paperDetail, `paperDetail 누락: ${node.id}`);
    assert.ok(node.paperDetail.uiTerm.length > 0);
    assert.ok(node.paperDetail.plainTranslation.length > 0);
    assert.ok(node.paperDetail.howToSteps.length >= 2);
    assert.ok(node.paperDetail.paperAnchorHref.startsWith('/paper#'));
  }

  // 같은 층 노드 간 좌표 비겹침 (거리 >= 2.8)
  for (let i = 0; i < PAPER_LENS_NODES.length; i++) {
    for (let j = i + 1; j < PAPER_LENS_NODES.length; j++) {
      const a = PAPER_LENS_NODES[i];
      const b = PAPER_LENS_NODES[j];
      if (a.layer !== b.layer) continue;
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      assert.ok(dist >= 2.8, `같은 층(${a.layer}) 노드 과밀: ${a.id} ↔ ${b.id} (${dist.toFixed(2)})`);
    }
  }

  // 모든 링크 양 끝점 실존 검증
  for (const link of PAPER_LENS_LINKS) {
    assert.ok(nodeMap.has(link.source), `미존재 source: ${link.source}`);
    assert.ok(nodeMap.has(link.target), `미존재 target: ${link.target}`);
  }

  const graph = buildPaperLensGraph(createSlice(), createEmptyAuxiliaryData(), {
    selectedNodeId: null,
    presentationMode: false,
  });
  assert.equal(graph.diagnosis.steps.length, 5);
  assert.deepEqual(
    graph.diagnosis.steps.map(s => s.layer),
    ['L1', 'L2', 'L3', 'L4', 'L5'],
  );
});

test('4종 4D 가상 상황 시나리오: 모든 단계 activeEdgePairs·노드·콜아웃 실존 및 클램핑 안전성', () => {
  assert.equal(PAPER_SCENARIOS.length, 4);
  const nodeIds = new Set(PAPER_LENS_NODES.map(n => n.id));

  for (const sc of PAPER_SCENARIOS) {
    assert.equal(sc.stages.length, 4);
    for (const stage of sc.stages) {
      assert.ok(stage.beginnerNarrative.length >= 15);
      assert.ok(stage.actionHref.startsWith('/paper#'));
      assert.ok(stage.callouts.length >= 1);

      for (const nid of [...stage.activeNodeIds, ...stage.wavefrontNodeIds, ...stage.shieldGateIds]) {
        assert.ok(nodeIds.has(nid), `시나리오 ${sc.id} 미존재 노드: ${nid}`);
      }
      for (const pin of stage.callouts) {
        assert.ok(nodeIds.has(pin.nodeId), `시나리오 ${sc.id} 콜아웃 미존재 노드: ${pin.nodeId}`);
      }
      const resolved = resolveEdgePairIds(
        stage.activeEdgePairs as [string, string][],
        PAPER_LENS_LINKS,
      );
      assert.equal(
        resolved.length,
        stage.activeEdgePairs.length,
        `시나리오 ${sc.id} stage ${stage.stageIndex}에 미존재 링크가 있습니다.`,
      );
    }
  }

  const clampedHigh = resolvePaperScenarioState('unknown-halt-recovery', 99);
  assert.equal(clampedHigh.stageIndex, 3);
  const clampedNan = resolvePaperScenarioState('manual-order-11-gates', Number.NaN);
  assert.equal(clampedNan.stageIndex, 0);
  assert.ok(clampedNan.activeLinkIds.length >= 2);
});

test('비활성 렌즈 null 조기 반환 및 PM-03 3초 폴링 토폴로지 키·참조 불변성 검증', () => {
  const slice0 = createSlice();
  const aux = createEmptyAuxiliaryData();
  const opts = { selectedNodeId: null, presentationMode: false };

  assert.equal(buildPaperLensGraphIfActive('system', slice0, aux, opts), null);
  assert.equal(buildPaperLensGraphIfActive('strategy', slice0, aux, opts), null);

  const g0 = buildPaperLensGraphIfActive('paper', slice0, aux, opts);
  assert.ok(g0 !== null);

  // 3초 폴링 시뮬레이션: state·현금·updatedAt이 바뀌어도 토폴로지 키 및 nodes/links 참조 불변
  const slice3 = createSlice({
    state: {
      ...slice0.state,
      cash: slice0.state.cash + 250_000,
      revision: slice0.state.revision + 1,
      updatedAt: '2026-12-24T06:00:03.000Z',
    },
  });
  const g3 = buildPaperLensGraphIfActive('paper', slice3, aux, opts)!;
  const key0 = computeTopologyKey(g0.nodes, g0.links, g0.decks, PAPER_LENS_X_AXIS_TICKS, 1.0);
  const key3 = computeTopologyKey(g3.nodes, g3.links, g3.decks, PAPER_LENS_X_AXIS_TICKS, 1.0);

  assert.equal(g3.topologyKey, g0.topologyKey);
  assert.equal(key3, key0);
  assert.equal(hasTopologyChanged(key0, key3), false);
  assert.equal(g3.nodes, g0.nodes);
  assert.equal(g3.links, g0.links);
});

test('SSOT 가드 진단: balance/orders 수동 조회 전 정직 표기 · socket-manual 충돌 감지 · 11게이트 · 비상 래치', () => {
  // 1) 초기 미조회 상태(balance === null, orders === null) + 수동 실시간 소켓 충돌(socket-manual)
  const conflictAutopilot = makeAutopilot({
    session: {
      hasKisCredentials: true,
      hasHtsId: true,
      wsOwned: false,
      socketOwner: 'manual',
      subscribedCodes: [],
      reconciledAt: null,
      lastDefensePollAt: null,
    },
  });
  const sliceConflict = createSlice({
    autopilot: conflictAutopilot,
    connection: { ...disconnectedConnection(), configured: true, balance: undefined },
    paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
  });
  const diagConflict = derivePaperLiveDiagnosis(sliceConflict, createEmptyAuxiliaryData(), false);

  assert.equal(diagConflict.accountBalanceUnqueried, true);
  assert.equal(diagConflict.paperOrdersUnqueried, true);
  assert.equal(diagConflict.accountFreshnessLabel, '수동 조회 전');
  assert.equal(diagConflict.socketConflict.conflictActive, true);
  assert.equal(diagConflict.socketConflict.owner, 'manual');
  assert.ok(diagConflict.armBlocks.some(b => b.id === 'socket-manual'));
  assert.ok(
    diagConflict.manualBlockingGates.some(r => r.includes('KIS 현재가를 먼저 조회하세요')),
    'describeBlockingGates SSOT 사유가 포함되어야 합니다',
  );
  assert.equal(diagConflict.headlineNextHref, '/paper#paper-realtime');

  // 2) 응답 불명 주문 + executionBuyHalt + foreignOrderBuyBlocked + lossLatch 동시 감지
  const haltAutopilot = makeAutopilot({
    phase: 'halted',
    haltReason: 'unknown_order',
    lossLatch: {
      day: '2026-12-24',
      baselineEquity: 10_000_000,
      currentEquity: 9_600_000,
      drawdown: 400_000,
      dailyLossLimit: 250_000,
      locked: true,
    },
  });
  const sliceHalt = createSlice({
    autopilot: haltAutopilot,
    paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 2, orders: null },
    executionBuyHaltLocked: true,
    foreignOrderBuyBlocked: true,
  });
  const diagHalt = derivePaperLiveDiagnosis(sliceHalt, createEmptyAuxiliaryData(), false);
  assert.equal(diagHalt.headlineTone, 'alert');
  assert.equal(diagHalt.headlineNextHref, '/paper#paper-ledger');
  assert.ok(diagHalt.armBlocks.some(b => b.id === 'unresolved-orders'));
  assert.ok(diagHalt.activeLatchBadges.some(b => b.label.includes('executionBuyHalt')));
  assert.ok(diagHalt.activeLatchBadges.some(b => b.label.includes('foreignOrderBuyBlocked')));
  assert.ok(diagHalt.activeLatchBadges.some(b => b.label.includes('일일 손실 한도')));
  assert.equal(diagHalt.haltGuidanceItems.length, 6);
  assert.ok(diagHalt.haltGuidanceItems.some(h => h.id === 'unknown_order' && h.active));

  // 3) liveAdapter 읽기 전용 boolean 보강(hasMinimumRun · cancelProbeEnabled, 민감 ID 0건)
  const parsedLedger = parseLedgerCountsSafely({
    minimumRun: { active: true, requestId: 'SECRET-REQ-1111', maxQty: 1 },
    orders: [{ status: 'accepted', requestId: 'SECRET-REQ-2222', brokerId: '99887766' }],
  });
  assert.equal(parsedLedger.hasMinimumRun, true);
  assert.equal(JSON.stringify(parsedLedger).includes('SECRET-REQ'), false);
  assert.equal(JSON.stringify(parsedLedger).includes('99887766'), false);

  const parsedTrading = parseTradingSettingsSafely({
    active: { kind: 'once', cancelProbe: true },
  });
  assert.equal(parsedTrading.hasActiveOnceContract, true);
  assert.equal(parsedTrading.cancelProbeEnabled, true);
});

test('PM-04 프레젠테이션 모드 마스킹: 보유 종목명/코드·금액·손익·전략명·집계 건수 100% 비공개', () => {
  const baseState = initialState();
  const sensitiveState = {
    ...baseState,
    paperManualMaxQty: 17,
    risk: { maxOrder: 1_234_567, maxPosition: 3_456_789, dailyLoss: 456_789, halted: false },
    strategies: [
      {
        id: 'secret-strat-01',
        name: '초비밀 삼성전자 돌파전략',
        code: '005930',
        fast: 5,
        slow: 20,
        qty: 7,
        active: true,
        lastSignal: 'buy' as const,
        lastTick: 3,
        environment: 'kis-paper' as const,
      },
    ],
    positions: [{ code: '005930', qty: 19, average: 71_500 }],
  };
  const slice = createSlice({
    state: sensitiveState,
    connection: {
      ...disconnectedConnection(),
      configured: true,
      connected: true,
      status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true },
      balance: {
        cash: 9_876_543,
        totalEquity: 12_345_678,
        positions: [
          { code: '005930', name: '삼성전자', qty: 19, sellable: 19, average: 71_500, price: 76_000 },
        ],
      },
    },
    paperRisk: {
      day: '2026-12-24',
      baselineEquity: 12_000_000,
      unresolvedCount: 1,
      orders: {
        observedAt: '2026-12-24T01:00:00.000Z',
        rows: [{ code: '005930', side: 'buy', price: 75_000, remaining: 3, cancelled: false }],
      },
    },
    autopilot: makeAutopilot({
      armed: true,
      phase: 'live_ws',
      wsMode: 'live_ws',
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
    }),
    performanceSummary: {
      baselineEquity: 12_000_000,
      baselineDay: '2026-12-24',
      currentEquity: 12_345_678,
      totalPnlWon: 345_678,
      totalReturnPct: 2.88,
      twrReturnPct: 2.88,
      dailyPnlWon: 123_456,
      dailyReturnPct: 1.03,
      observedDays: 5,
      isCashFlowAdjusted: false,
    },
  });

  const aux = {
    ...createEmptyAuxiliaryData(),
    ledger: {
      available: true,
      total: 14,
      sending: 0,
      accepted: 2,
      unknown: 1,
      rejected: 0,
      partial: 0,
      filled: 11,
      cancelled: 0,
      hasMinimumRun: false,
    },
  };

  const maskedGraph = buildPaperLensGraph(slice, aux, {
    selectedNodeId: null,
    presentationMode: true,
  });

  const serialized = JSON.stringify({
    diagnosis: maskedGraph.diagnosis,
    overlays: maskedGraph.nodeOverlays,
  });

  for (const forbidden of [
    '삼성전자',
    '005930',
    '초비밀',
    'secret-strat-01',
    '1,234,567',
    '3,456,789',
    '456,789',
    '9,876,543',
    '12,345,678',
    '345,678',
    '17주',
    '19주',
    '총 14건',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `프레젠테이션 모드에서 민감값(${forbidden})이 노출되면 안 됩니다`,
    );
  }

  assert.equal(maskedGraph.diagnosis.tripleLimits.globalMaxOrder, '••••');
  assert.equal(maskedGraph.diagnosis.tripleLimits.manualMaxQty, '••주');
  assert.equal(maskedGraph.diagnosis.holdingPreviews[0]?.label, '보유 종목 #1');
  assert.equal(maskedGraph.diagnosis.holdingPreviews[0]?.qtyText, '••주');
  assert.ok(maskedGraph.diagnosis.strategyPreviewLabel.includes('전략 #1'));
});

test('비식별화 스캔: 모의매매 사용법 정적 카탈로그에 사설 IP·로컬 경로·내부 봇/도구명 0건', () => {
  const payload = JSON.stringify({
    decks: PAPER_LENS_DECKS,
    ticks: PAPER_LENS_X_AXIS_TICKS,
    nodes: PAPER_LENS_NODES,
    links: PAPER_LENS_LINKS,
    scenarios: PAPER_SCENARIOS,
  });

  const forbiddenRegexes = [
    /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
    /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
    /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/,
    /\/home\/[a-z0-9_-]+/i,
    /\/Users\/[a-z0-9_-]+/i,
    /\bdev-orchestrator\b/i,
    /\btwin-steward\b/i,
    /\borca\b/i,
    /\bagy\b/i,
    /accountFingerprint|originalBrokerId/i,
  ];
  for (const re of forbiddenRegexes) {
    assert.equal(re.test(payload), false, `비식별화 위반 패턴 발견: ${re}`);
  }
});
