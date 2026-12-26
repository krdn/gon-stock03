import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
} from '../shared/paper-autopilot.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  createEmptyAuxiliaryData,
  deriveLiveTelemetry,
  fetchOntologyAuxiliaryData,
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

function makeReadyAux() {
  const base = createEmptyAuxiliaryData();
  return {
    ...base,
    fetchedAt: '2026-12-24T01:00:00.000Z',
    ledger: {
      ...base.ledger,
      available: true,
      status: 'ready' as const,
    },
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

  for (const node of PAPER_LENS_NODES) {
    assert.ok(node.paperDetail, `paperDetail 누락: ${node.id}`);
    assert.ok(node.paperDetail.uiTerm.length > 0);
    assert.ok(node.paperDetail.plainTranslation.length > 0);
    assert.ok(node.paperDetail.howToSteps.length >= 2);
    assert.ok(node.paperDetail.paperAnchorHref.startsWith('/paper#'));
  }

  for (let i = 0; i < PAPER_LENS_NODES.length; i++) {
    for (let j = i + 1; j < PAPER_LENS_NODES.length; j++) {
      const a = PAPER_LENS_NODES[i];
      const b = PAPER_LENS_NODES[j];
      if (a.layer !== b.layer) continue;
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      assert.ok(dist >= 2.8, `같은 층(${a.layer}) 노드 과밀: ${a.id} ↔ ${b.id} (${dist.toFixed(2)})`);
    }
  }

  for (const link of PAPER_LENS_LINKS) {
    assert.ok(nodeMap.has(link.source), `미존재 source: ${link.source}`);
    assert.ok(nodeMap.has(link.target), `미존재 target: ${link.target}`);
  }

  const graph = buildPaperLensGraph(createSlice(), makeReadyAux(), {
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
  const aux = makeReadyAux();
  const opts = { selectedNodeId: null, presentationMode: false };

  assert.equal(buildPaperLensGraphIfActive('system', slice0, aux, opts), null);
  assert.equal(buildPaperLensGraphIfActive('strategy', slice0, aux, opts), null);

  const g0 = buildPaperLensGraphIfActive('paper', slice0, aux, opts);
  assert.ok(g0 !== null);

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

test('Major 1 반례: KIS 미조회 시 DEMO 자산·보유 혼입 0건, 조회 실패 vs 실제 0원·0종목 및 원장 대기·실패 구분', () => {
  const baseState = initialState();
  const stateWithDemoHoldings = {
    ...baseState,
    cash: 8_341_000,
    positions: [{ code: '005930', qty: 30, average: 70_000 }],
  };

  // 1) KIS 미조회(balance undefined) + 원장 초기 대기(idle): DEMO 자산·종목 0건 혼입
  const unqueriedGraph = buildPaperLensGraph(
    createSlice({
      state: stateWithDemoHoldings,
      connection: { ...disconnectedConnection(), configured: true, balance: undefined },
    }),
    createEmptyAuxiliaryData(),
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(unqueriedGraph.diagnosis.accountState, 'unqueried');
  assert.equal(unqueriedGraph.diagnosis.hudEquityDisplay, '수동 조회 전');
  assert.equal(unqueriedGraph.diagnosis.hudCashDisplay, '수동 조회 전');
  assert.equal(unqueriedGraph.diagnosis.holdingPreviews.length, 0);
  assert.equal(unqueriedGraph.diagnosis.holdingsSummaryLabel.includes('삼성전자'), false);
  assert.equal(unqueriedGraph.diagnosis.holdingsSummaryLabel.includes('8,341,000'), false);
  assert.equal(unqueriedGraph.nodeOverlays['pl-chart-holdings'].statusBadge, '수동 조회 전');
  assert.equal(unqueriedGraph.nodeOverlays['pl-order-receipt-vs-fill'].statusBadge, '원장 확인 대기');
  assert.equal(unqueriedGraph.nodeOverlays['pl-unknown-recovery'].statusBadge, '원장 확인 대기');

  // 2) KIS 계좌 조회 실패 + 원장 조회 실패(parseLedgerCountsSafely(null))
  const failedLedgerAux = {
    ...createEmptyAuxiliaryData(),
    fetchedAt: '2026-12-24T01:00:00.000Z',
    ledger: parseLedgerCountsSafely(null),
  };
  const failedGraph = buildPaperLensGraph(
    createSlice({
      state: stateWithDemoHoldings,
      connection: {
        ...disconnectedConnection(),
        configured: true,
        failure: { kind: 'network', message: '계좌 조회 시간 초과' },
        status: { ...emptyStatus('kis-paper'), phase: 'error', complete: false },
      },
    }),
    failedLedgerAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(failedGraph.diagnosis.accountState, 'failed');
  assert.equal(failedGraph.diagnosis.hudEquityDisplay, '조회 실패');
  assert.equal(failedGraph.diagnosis.ledgerStatus, 'error');
  assert.equal(failedGraph.nodeOverlays['pl-order-receipt-vs-fill'].statusBadge, '원장 조회 실패');
  assert.equal(failedGraph.nodeOverlays['pl-unknown-recovery'].statusBadge, '원장 조회 실패');

  // 3) KIS 실제 조회 완료: 0원·0종목 정직 표기
  const queriedZeroGraph = buildPaperLensGraph(
    createSlice({
      state: stateWithDemoHoldings,
      connection: {
        ...disconnectedConnection(),
        configured: true,
        connected: true,
        status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true },
        balance: { cash: 0, totalEquity: 0, positions: [] },
      },
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(queriedZeroGraph.diagnosis.accountState, 'queried');
  assert.equal(queriedZeroGraph.diagnosis.hudEquityDisplay, '0원');
  assert.equal(queriedZeroGraph.diagnosis.hudCashDisplay, '0원');
  assert.ok(queriedZeroGraph.diagnosis.holdingsSummaryLabel.includes('0종목'));

  // 4) liveAdapter Plane P(armed) + balance 미조회 시 DEMO cash/positions 비혼입 검증
  const planePTelemetry = deriveLiveTelemetry(
    createSlice({
      state: stateWithDemoHoldings,
      autopilot: makeAutopilot({ armed: true, phase: 'live_ws' }),
      connection: { ...disconnectedConnection(), configured: true, balance: undefined },
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(planePTelemetry.activePlaneId, 'plane-p-paper');
  assert.equal(planePTelemetry.cashDisplay, '미확인');
  assert.equal(planePTelemetry.equityDisplay, '미확인');
  assert.equal(planePTelemetry.holdingCount, 0);
});

test('Major 2 반례: autopilot 부재 시 미연결·확인 대기 표기, calendarFresh=false(/data) 반영 및 가동/신규매수 분리', () => {
  // 1) autopilot === undefined: Shadow 관찰·준비 양호 오안내 금지
  const noApGraph = buildPaperLensGraph(
    createSlice({
      autopilot: undefined,
      connection: { ...disconnectedConnection(), configured: true },
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(noApGraph.diagnosis.hasAutopilotSnapshot, false);
  assert.equal(noApGraph.diagnosis.executionModeLabel, '미연결 · 확인 대기');
  assert.equal(noApGraph.diagnosis.tripleLimits.autopilotMaxOrder, '미연결 · 확인 대기');
  assert.ok(noApGraph.diagnosis.armBlocks.some(b => b.id === 'autopilot-unavailable'));
  assert.equal(noApGraph.diagnosis.headlineBadge.includes('양호'), false);
  assert.equal(noApGraph.diagnosis.headlineBadge.includes('Shadow'), false);
  assert.equal(noApGraph.nodeOverlays['pl-track-a-autopilot'].statusBadge, '미연결 · 확인 대기');

  // 2) calendarFresh === false -> calendar-stale -> /data 조치 링크 일관 반영
  const staleCalDiag = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot({
        calendarFresh: false,
        calendarWarning: 'KRX 거래일 달력이 만료되었습니다.',
      }),
      connection: { ...disconnectedConnection(), configured: true },
    }),
    makeReadyAux(),
    false,
  );
  assert.ok(staleCalDiag.armBlocks.some(b => b.id === 'calendar-stale'));
  assert.equal(staleCalDiag.headlineNextHref, '/data');
  assert.ok(staleCalDiag.headlineBadge.includes('달력'));
  assert.equal(staleCalDiag.steps[2].nextActionHref, '/data');

  // 3) 가동 중(armed) + foreignOrderBuyBlocked: 가동 가능/가동 중 상태와 신규 매수 차단 분리
  const splitDiag = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot({ armed: true, phase: 'live_ws', wsMode: 'live_ws' }),
      foreignOrderBuyBlocked: true,
    }),
    makeReadyAux(),
    false,
  );
  assert.ok(splitDiag.armStatusLabel.includes('가동 중'));
  assert.ok(splitDiag.newBuyStatusLabel.includes('신규 매수 차단'));
});

test('Major 3 반례: socketOwner === morning(장전 보호 감시)과 manual(수동 실시간) 엄격 분리', () => {
  // 1) morning: 절대 수동 실시간 중지(#paper-realtime) 또는 socket-manual 안내 금지
  const morningDiag = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot({
        session: {
          hasKisCredentials: true,
          hasHtsId: true,
          wsOwned: false,
          socketOwner: 'morning',
          subscribedCodes: ['005930'],
          reconciledAt: null,
          lastDefensePollAt: null,
        },
      }),
      connection: { ...disconnectedConnection(), configured: true },
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(morningDiag.socketConflict.owner, 'morning');
  assert.equal(morningDiag.socketConflict.conflictActive, true);
  assert.ok(morningDiag.socketConflict.hudPillText.includes('socket-morning'));
  assert.equal(morningDiag.socketConflict.hudPillText.includes('socket-manual'), false);
  assert.equal(morningDiag.socketConflict.actionHref, '/portfolio?environment=kis-paper');
  assert.equal(morningDiag.headlineNextHref, '/portfolio?environment=kis-paper');
  assert.equal(morningDiag.steps[2].nextActionHref, '/portfolio?environment=kis-paper');
  assert.equal(morningDiag.steps[2].nextActionLabel.includes('실시간 중지'), false);

  // 2) manual: 수동 실시간 중지(#paper-realtime) 및 socket-manual 안내
  const manualDiag = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot({
        session: {
          hasKisCredentials: true,
          hasHtsId: true,
          wsOwned: false,
          socketOwner: 'manual',
          subscribedCodes: [],
          reconciledAt: null,
          lastDefensePollAt: null,
        },
      }),
      connection: { ...disconnectedConnection(), configured: true },
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(manualDiag.socketConflict.owner, 'manual');
  assert.equal(manualDiag.socketConflict.conflictActive, true);
  assert.ok(manualDiag.socketConflict.hudPillText.includes('socket-manual'));
  assert.equal(manualDiag.socketConflict.actionHref, '/paper#paper-realtime');
  assert.equal(manualDiag.headlineNextHref, '/paper#paper-realtime');
  assert.equal(manualDiag.steps[2].nextActionHref, '/paper#paper-realtime');
});

test('Major 4 & Minor 1~3 반례: DEFAULT_PAPER_MAX_QTY(5)·minimumRun.maxQty·realtime.required·cancelProbe·행 상태별 복구·이력 분리', () => {
  // 1) paperManualMaxQty 미설정 시 기본값 5주 + minimumRun.maxQty(2주) min 적용
  const baseState = initialState();
  const stateNoManualQty = { ...baseState, paperManualMaxQty: undefined };
  const defaultQtyDiag = derivePaperLiveDiagnosis(
    createSlice({ state: stateNoManualQty, autopilot: makeAutopilot() }),
    makeReadyAux(),
    false,
  );
  assert.equal(defaultQtyDiag.tripleLimits.manualMaxQtyRaw, 5);
  assert.equal(defaultQtyDiag.tripleLimits.manualMaxQty, '5주');

  const parsedMinRun = parseLedgerCountsSafely({
    minimumRun: { active: true, requestId: 'SECRET-REQ-1111', maxQty: 2 },
    cancellation: { candidate: null, reason: '일반 모의 미지원' },
    orders: [{ status: 'accepted', requestId: 'SECRET-REQ-2222', brokerId: '99887766' }],
  });
  assert.equal(parsedMinRun.hasMinimumRun, true);
  assert.equal(parsedMinRun.minimumRunMaxQty, 2);
  assert.equal(parsedMinRun.hasCancelCandidate, false);
  assert.equal(JSON.stringify(parsedMinRun).includes('SECRET-REQ'), false);
  assert.equal(JSON.stringify(parsedMinRun).includes('99887766'), false);

  const parsedTrading = parseTradingSettingsSafely({
    active: { kind: 'once', cancelProbe: true },
  });
  assert.equal(parsedTrading.cancelProbeEnabled, true);

  // 2) realtime.required === true && phase === 'stopped' -> 서버 독립 게이트 차단 반영 + Minor 1 cancelProbe 표기
  const minRunGraph = buildPaperLensGraph(
    createSlice({
      state: { ...baseState, paperManualMaxQty: 10 },
      autopilot: makeAutopilot(),
      realtime: {
        required: true,
        phase: 'stopped',
        fresh: false,
        ordersAllowed: false,
        code: '005930',
        quoteSeconds: 5,
        lastQuoteAt: null,
        reconciledAt: null,
      } as OntologyWorkbenchSlice['realtime'],
    }),
    { ...makeReadyAux(), ledger: parsedMinRun, tradingSettings: parsedTrading },
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(minRunGraph.diagnosis.tripleLimits.manualMaxQtyRaw, 2);
  assert.equal(minRunGraph.diagnosis.tripleLimits.manualMaxQty, '2주');
  assert.ok(
    minRunGraph.diagnosis.manualBlockingGates.some(r => r.includes('실시간 시세 신선도')),
    'realtime.required && stopped 시 독립 차단 게이트에 포함되어야 합니다',
  );
  assert.ok(minRunGraph.diagnosis.manualFormCheckNote.includes('/paper 주문 폼'));
  const cancelMetric = minRunGraph.nodeOverlays['pl-cancel-409-boundary'].metrics[1]?.value ?? '';
  assert.ok(cancelMetric.includes('검증 승인 있음'));
  assert.equal(cancelMetric.includes('열림'), false);

  // 3) Minor 2: 미확정 주문 시 일괄 '불명 복구 조회' 대신 '행 상태별 복구' 안내
  const unresolvedDiag = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot(),
      paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 2, orders: null },
    }),
    makeReadyAux(),
    false,
  );
  assert.ok(unresolvedDiag.headlineNow.includes('재주문하지 말고'));
  assert.ok(unresolvedDiag.headlineNow.includes('행 상태별 복구'));
  assert.ok(unresolvedDiag.steps[4].nowSummary.includes('행 상태별 복구'));

  // 4) Minor 3: 해소된 직전 정지 이력(haltReason='unknown_order', unresolved=0, disarmed)과 현재 활성 차단 분리
  const resolvedHistoryGraph = buildPaperLensGraph(
    createSlice({
      autopilot: makeAutopilot({ phase: 'disarmed', haltReason: 'unknown_order' }),
      paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );
  const unknownItem = resolvedHistoryGraph.diagnosis.haltGuidanceItems.find(h => h.id === 'unknown_order')!;
  assert.equal(unknownItem.active, false);
  assert.equal(unknownItem.isLastHistory, true);
  assert.equal(resolvedHistoryGraph.nodeOverlays['pl-auto-halt-5'].statusBadge, '활성 정지 없음');
  assert.equal(resolvedHistoryGraph.diagnosis.steps[4].statusBadge, '활성 정지 없음');
});

test('R2/R3 M1 반례: 신규 자동 매수 가능 여부(shadow/비가동/restricted_disabled/live_paper) 및 ledgerBuyAllowed 복합 플래그 우선순위 정합', () => {
  const readyAux = makeReadyAux();
  const baseLimits = makeAutopilot().effectiveLimits;
  const connected = { ...disconnectedConnection(), configured: true };

  // 0) !hasAutopilotSnapshot -> '신규 매수 확인 대기'
  const noSnap = buildPaperLensGraph(
    createSlice({ autopilot: undefined, connection: connected }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(noSnap.diagnosis.newBuyStatusLabel, '신규 매수 확인 대기');
  assert.equal(noSnap.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value, '신규 매수 확인 대기');

  // 1) baselineUnverified: true + ledgerBuyAllowed: false + ledgerOrderCount: 2 -> 기준 자산 미확인(원장 슬롯 오진 금지)
  const baselineWithFlag = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        baselineUnverified: true,
        effectiveLimits: { ...baseLimits, ledgerOrderCount: 2, ledgerBuyAllowed: false },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(baselineWithFlag.diagnosis.newBuyStatusLabel, '신규 매수 보류 (기준 자산 미확인)');
  assert.equal(baselineWithFlag.diagnosis.headlineBadge, '신규 매수 보류 (기준 자산 미확인)');
  assert.equal(
    baselineWithFlag.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value,
    '신규 매수 보류 (기준 자산 미확인)',
  );
  assert.equal(baselineWithFlag.nodeOverlays['pl-auto-halt-5'].statusBadge, '매수 보류·제한 활성');
  assert.equal(
    baselineWithFlag.diagnosis.activeLatchBadges.some(b => b.label.includes('원장 매수')),
    false,
    'baselineUnverified가 선행할 때 원장 매수 슬롯/한도로 오진하면 안 됩니다',
  );
  assert.equal(
    baselineWithFlag.diagnosis.buyBlockLatches.find(l => l.id === 'ledger_buy_limit')?.active,
    false,
  );

  // 2) protectiveOnlyLatch: true + ledgerBuyAllowed: false + ledgerOrderCount: 2 -> 보호 전용(원장 슬롯 오진 금지)
  const protectiveWithFlag = buildPaperLensGraph(
    createSlice({
      connection: connected,
      protectiveOnlyLatch: true,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'protective_only',
        protectiveOnlyLatch: true,
        effectiveLimits: { ...baseLimits, ledgerOrderCount: 2, ledgerBuyAllowed: false },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(protectiveWithFlag.diagnosis.newBuyStatusLabel, '신규 매수 보류 · 보호 전용');
  assert.equal(protectiveWithFlag.diagnosis.headlineBadge, '신규 매수 보류 · 보호 전용');
  assert.equal(protectiveWithFlag.diagnosis.steps[4].statusBadge, '매수 보류·제한 활성');
  assert.equal(
    protectiveWithFlag.diagnosis.activeLatchBadges.some(b => b.label.includes('원장 매수')),
    false,
    'protectiveOnlyLatch가 선행할 때 원장 매수 슬롯/한도로 오진하면 안 됩니다',
  );
  assert.equal(
    protectiveWithFlag.diagnosis.buyBlockLatches.find(l => l.id === 'ledger_buy_limit')?.active,
    false,
  );

  // 2-b) phase === 'defense_only_rest' -> 방어 전용 REST 보류
  const defenseGraph = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({ armed: true, phase: 'defense_only_rest', wsMode: 'defense_only_rest' }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(defenseGraph.diagnosis.newBuyStatusLabel, '신규 매수 보류 · 방어 전용 REST');
  assert.equal(defenseGraph.nodeOverlays['pl-auto-halt-5'].statusBadge, '매수 보류·제한 활성');

  // 3) ledgerOrderCount: 950 + ledgerBuyAllowed: false (다른 구체 플래그 모두 false) -> '원장 매수 슬롯 상한 도달'
  const slotFullGraph = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
        effectiveLimits: { ...baseLimits, ledgerOrderCount: 950, ledgerBuyAllowed: false },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(slotFullGraph.diagnosis.newBuyStatusLabel, '원장 매수 슬롯 상한 도달');
  assert.equal(slotFullGraph.diagnosis.headlineBadge, '원장 매수 슬롯 상한 도달');
  assert.equal(slotFullGraph.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value, '원장 매수 슬롯 상한 도달');
  assert.equal(slotFullGraph.nodeOverlays['pl-auto-halt-5'].statusBadge, '안전 정지·차단 활성');
  assert.equal(slotFullGraph.diagnosis.buyBlockLatches.find(l => l.id === 'ledger_buy_limit')?.active, true);

  // 4) ledgerOrderCount: 2 + ledgerBuyAllowed: false (다른 구체 플래그 모두 false) -> '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)'
  const serverGateGraph = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
        effectiveLimits: { ...baseLimits, ledgerOrderCount: 2, ledgerBuyAllowed: false },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(
    serverGateGraph.diagnosis.newBuyStatusLabel,
    '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)',
  );
  assert.equal(
    serverGateGraph.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value,
    '서버 매수 보류 게이트 작동 (서킷브레이커·유예 구간 등)',
  );
  assert.equal(serverGateGraph.nodeOverlays['pl-auto-halt-5'].statusBadge, '매수 보류·제한 활성');
  assert.equal(serverGateGraph.diagnosis.buyBlockLatches.find(l => l.id === 'ledger_buy_limit')?.active, true);

  // 5) armed: true + executionMode: 'shadow' -> '가상 관찰 전용 (모의 발주 안 함)'
  const shadowArmed = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'shadow' },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(shadowArmed.diagnosis.newBuyStatusLabel, '가상 관찰 전용 (모의 발주 안 함)');
  assert.equal(shadowArmed.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value, '가상 관찰 전용 (모의 발주 안 함)');

  // 6) armed: false (차단 없음) -> '자율 비가동 대기 (매수 차단 없음)'
  for (const mode of ['shadow', 'live_paper'] as const) {
    const disarmedGraph = buildPaperLensGraph(
      createSlice({
        connection: connected,
        autopilot: makeAutopilot({
          armed: false,
          phase: 'disarmed',
          policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: mode },
        }),
      }),
      readyAux,
      { selectedNodeId: null, presentationMode: false },
    );
    assert.equal(disarmedGraph.diagnosis.newBuyStatusLabel, '자율 비가동 대기 (매수 차단 없음)');
  }

  // 7) phase: 'restricted_disabled' -> '전용 계약 우선 (자율 매수 비활성)'
  const restrictedGraph = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: false,
        phase: 'restricted_disabled',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(restrictedGraph.diagnosis.newBuyStatusLabel, '전용 계약 우선 (자율 매수 비활성)');

  // 8) armed: true + executionMode: 'live_paper' + phase: 'live_ws' + wsMode: 'live_ws' (차단 없음) -> '신규 자동 매수 허용 (한도 내)'
  const livePaperArmed = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        wsMode: 'live_ws',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(livePaperArmed.diagnosis.newBuyStatusLabel, '신규 자동 매수 허용 (한도 내)');
  assert.equal(livePaperArmed.diagnosis.newBuyAllowedNow, true);
  assert.equal(livePaperArmed.diagnosis.newBuyStatusTone, 'active');
  assert.equal(
    livePaperArmed.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value,
    '신규 자동 매수 허용 (한도 내)',
  );
  assert.equal(livePaperArmed.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.tone, 'active');
});

test('R4 Major 1 반례: AutopilotPhase x AutopilotWsMode 전 상태 완전 분기(pre_open/arming/post_close/live_ws+idle/rest_fallback)', () => {
  const readyAux = makeReadyAux();
  const connected = { ...disconnectedConnection(), configured: true };
  const livePaperPolicy = { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' as const };
  const shadowPolicy = { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'shadow' as const };

  // 1) pre_open_ready / idle -> 개장 전 대기
  const preOpen = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'pre_open_ready',
        wsMode: 'idle',
        policy: livePaperPolicy,
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(preOpen.diagnosis.newBuyStatusLabel, '개장 전 대기 (장중 실시간 WS 진입 후 매수)');
  assert.equal(preOpen.diagnosis.newBuyAllowedNow, false);
  assert.equal(
    preOpen.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.value,
    '개장 전 대기 (장중 실시간 WS 진입 후 매수)',
  );

  // 2) arming / connecting -> 실시간 구독·초기 대조 중
  const arming = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'arming',
        wsMode: 'connecting',
        policy: livePaperPolicy,
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(arming.diagnosis.newBuyStatusLabel, '실시간 구독·초기 대조 중 (연결 완료 후 매수)');
  assert.equal(arming.diagnosis.newBuyAllowedNow, false);

  // 2-b) live_ws / connecting -> 실시간 구독·초기 대조 중
  const liveConnecting = derivePaperLiveDiagnosis(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        wsMode: 'connecting',
        policy: livePaperPolicy,
      }),
    }),
    readyAux,
    false,
  );
  assert.equal(liveConnecting.newBuyStatusLabel, '실시간 구독·초기 대조 중 (연결 완료 후 매수)');
  assert.equal(liveConnecting.newBuyAllowedNow, false);

  // 3) post_close_done / idle (live_paper & shadow 각각)
  const postCloseLive = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'post_close_done',
        wsMode: 'idle',
        policy: livePaperPolicy,
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(postCloseLive.diagnosis.newBuyStatusLabel, '장후 마감 완료 (금일 신규 매수 종료)');
  assert.equal(postCloseLive.diagnosis.newBuyAllowedNow, false);

  const postCloseShadow = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'post_close_done',
        wsMode: 'idle',
        policy: shadowPolicy,
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(postCloseShadow.diagnosis.newBuyStatusLabel, '장후 마감 완료 (가상 관찰 종료)');
  assert.equal(postCloseShadow.diagnosis.newBuyAllowedNow, false);

  // 4) live_ws / idle -> WS 미활성으로 허용 금지 ('신규 매수 대기 (장중 실시간 WS 활성 필요)')
  const liveIdle = buildPaperLensGraph(
    createSlice({
      connection: connected,
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        wsMode: 'idle',
        policy: livePaperPolicy,
      }),
    }),
    readyAux,
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(liveIdle.diagnosis.newBuyStatusLabel, '신규 매수 대기 (장중 실시간 WS 활성 필요)');
  assert.equal(liveIdle.diagnosis.newBuyAllowedNow, false);
  assert.equal(liveIdle.nodeOverlays['pl-track-a-autopilot'].metrics[1]?.tone, 'warning');

  // 5) wsMode: 'rest_fallback' 및 'defense_only_rest' -> 방어 전용 REST 보류
  for (const wsMode of ['defense_only_rest', 'rest_fallback'] as unknown as PaperAutopilotWsMode[]) {
    const restFallback = buildPaperLensGraph(
      createSlice({
        connection: connected,
        autopilot: makeAutopilot({
          armed: true,
          phase: 'live_ws',
          wsMode,
          policy: livePaperPolicy,
        }),
      }),
      readyAux,
      { selectedNodeId: null, presentationMode: false },
    );
    assert.equal(restFallback.diagnosis.newBuyStatusLabel, '신규 매수 보류 · 방어 전용 REST');
    assert.equal(restFallback.diagnosis.newBuyAllowedNow, false);
    assert.equal(restFallback.nodeOverlays['pl-auto-halt-5'].statusBadge, '매수 보류·제한 활성');
  }
});

test('R4 Minor 1~2 반례: 오프라인 최상단 가드(캐시 lossLatch/halted 잔존 상충 차단) 및 950건 전체 원장 주문 집계 문구 정정', () => {
  // Minor 1: telemetry.available === false + 직전 lossLatch.locked=true & phase='halted' & state.risk.halted=true 캐시 잔존
  const cachedHaltedState = initialState();
  cachedHaltedState.risk.halted = true;
  const cachedHaltedAp = makeAutopilot({
    armed: true,
    phase: 'halted',
    haltReason: 'auth_failed',
    lossLatch: {
      day: '2026-12-24',
      baselineEquity: 10_000_000,
      currentEquity: 9_600_000,
      drawdown: 400_000,
      dailyLossLimit: 250_000,
      locked: true,
    },
  });
  const offlineCachedGraph = buildPaperLensGraph(
    createSlice({
      available: false,
      state: cachedHaltedState,
      autopilot: cachedHaltedAp,
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );

  assert.equal(offlineCachedGraph.diagnosis.hasAutopilotSnapshot, false);
  assert.equal(offlineCachedGraph.diagnosis.armStatusLabel, '확인 대기 (서버 오프라인)');
  assert.equal(offlineCachedGraph.diagnosis.newBuyStatusLabel, '신규 매수 확인 대기');
  assert.equal(offlineCachedGraph.diagnosis.steps[4].statusBadge, '확인 대기 (오프라인)');
  assert.equal(offlineCachedGraph.diagnosis.activeLatchBadges[0]?.label, '서버 오프라인 · 확인 대기');
  assert.equal(offlineCachedGraph.nodeOverlays['pl-auto-halt-5'].statusBadge, '확인 대기 (오프라인)');
  assert.equal(offlineCachedGraph.nodeOverlays['pl-track-a-autopilot'].statusBadge, '확인 대기 (오프라인)');
  assert.equal(offlineCachedGraph.nodeOverlays['pl-global-risk'].statusBadge, '확인 대기 (오프라인)');
  assert.equal(offlineCachedGraph.nodeOverlays['pl-autopilot-limits'].statusBadge, '확인 대기 (오프라인)');

  for (const haltItem of offlineCachedGraph.diagnosis.haltGuidanceItems) {
    assert.equal(haltItem.status, 'pending', `오프라인 시 5종 정지 항목 ${haltItem.id}는 pending이어야 합니다`);
    assert.equal(haltItem.active, false);
    assert.equal(haltItem.isLastHistory, false);
  }
  for (const latch of offlineCachedGraph.diagnosis.buyBlockLatches) {
    assert.equal(latch.status, 'pending', `오프라인 시 래치 항목 ${latch.id}는 pending이어야 합니다`);
    assert.equal(latch.active, false);
    assert.equal(latch.tone, 'warning');
  }

  // Minor 2: 950건 상한 문구가 매수만이 아닌 전송 완료 전체 원장 주문(!notSent)과 보호청산 예비 슬롯 보존을 명시
  const slotFullDiag = derivePaperLiveDiagnosis(
    createSlice({
      connection: { ...disconnectedConnection(), configured: true },
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        wsMode: 'live_ws',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
        effectiveLimits: {
          ...makeAutopilot().effectiveLimits,
          ledgerOrderCount: 950,
          ledgerBuyAllowed: false,
        },
      }),
    }),
    makeReadyAux(),
    false,
  );
  assert.ok(slotFullDiag.headlineNow.includes('전체 원장 주문'));
  assert.ok(slotFullDiag.headlineNow.includes('보호청산 예비 슬롯'));
  const ledgerLatch = slotFullDiag.buyBlockLatches.find(l => l.id === 'ledger_buy_limit')!;
  assert.ok(ledgerLatch.description.includes('전체 원장 주문'));
  assert.ok(ledgerLatch.description.includes('보호청산 예비 슬롯'));
});

test('R2 M2 반례: trading-settings(once) 성공 + kis/ledger 단독 실패 시 적용 한도 단정 표기 금지 (maxQty 포함/미포함)', () => {
  const failedLedger = parseLedgerCountsSafely(null);
  assert.equal(failedLedger.status, 'error');

  // 1) once 계약에 maxQty=2 포함 + ledger 실패: onceMaxQty 보조 추출하되 원장 조회 필요 명시
  const tradingWithQty = parseTradingSettingsSafely({
    active: { kind: 'once', maxQty: 2, cancelProbe: false },
  });
  assert.equal(tradingWithQty.onceMaxQty, 2);

  const graphWithQty = buildPaperLensGraph(
    createSlice({ state: { ...initialState(), paperManualMaxQty: 5 }, autopilot: makeAutopilot() }),
    { ...createEmptyAuxiliaryData(), fetchedAt: '2026-12-24T01:00:00.000Z', ledger: failedLedger, tradingSettings: tradingWithQty },
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(graphWithQty.diagnosis.tripleLimits.manualLimitConfirmed, false);
  assert.equal(graphWithQty.diagnosis.tripleLimits.manualMaxQtyRaw, 2);
  assert.ok(graphWithQty.diagnosis.tripleLimits.manualMaxQty.includes('확인 대기 (원장 조회 필요'));
  assert.ok(graphWithQty.diagnosis.tripleLimits.manualMaxQty.includes('계약 상한 2주'));
  assert.equal(graphWithQty.nodeOverlays['pl-manual-qty-limit'].statusBadge, '한도 확인 대기 (원장 필요)');

  // 2) once 계약에 maxQty 미포함 + ledger 실패: '적용 한도 5주' 단정 금지 + 확인 대기 표기
  const tradingWithoutQty = parseTradingSettingsSafely({
    active: { kind: 'once', cancelProbe: false },
  });
  assert.equal(tradingWithoutQty.onceMaxQty, null);

  const graphWithoutQty = buildPaperLensGraph(
    createSlice({ state: { ...initialState(), paperManualMaxQty: 5 }, autopilot: makeAutopilot() }),
    { ...createEmptyAuxiliaryData(), fetchedAt: '2026-12-24T01:00:00.000Z', ledger: failedLedger, tradingSettings: tradingWithoutQty },
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(graphWithoutQty.diagnosis.tripleLimits.manualLimitConfirmed, false);
  assert.equal(graphWithoutQty.diagnosis.tripleLimits.manualMaxQtyRaw, null);
  assert.equal(graphWithoutQty.diagnosis.tripleLimits.manualMaxQty, '확인 대기 (원장 조회 필요 · 수동 설정 5주)');
  assert.equal(graphWithoutQty.diagnosis.steps[1].nowSummary.includes('수동 적용 한도 5주'), false);

  // 3) R3 Minor 1 반례: 수동 설정 1주 < 계약 상한 2주 + ledger 실패 시 '계약 상한'에 원계약 값 2주 그대로 표기
  const tighterManualGraph = buildPaperLensGraph(
    createSlice({ state: { ...initialState(), paperManualMaxQty: 1 }, autopilot: makeAutopilot() }),
    { ...createEmptyAuxiliaryData(), fetchedAt: '2026-12-24T01:00:00.000Z', ledger: failedLedger, tradingSettings: tradingWithQty },
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(tighterManualGraph.diagnosis.tripleLimits.manualLimitConfirmed, false);
  assert.equal(
    tighterManualGraph.diagnosis.tripleLimits.manualMaxQty,
    '확인 대기 (원장 조회 필요 · 계약 상한 2주 · 수동 설정 1주)',
  );

  // 4) 발표 모드 시 계약 상한·수동 설정 N주 모두 마스킹
  const maskedFailed = derivePaperLiveDiagnosis(
    createSlice({ state: { ...initialState(), paperManualMaxQty: 1 }, autopilot: makeAutopilot() }),
    { ...createEmptyAuxiliaryData(), fetchedAt: '2026-12-24T01:00:00.000Z', ledger: failedLedger, tradingSettings: tradingWithQty },
    true,
  );
  assert.equal(maskedFailed.tripleLimits.manualMaxQty.includes('2주'), false);
  assert.equal(maskedFailed.tripleLimits.manualMaxQty.includes('1주'), false);
  assert.ok(maskedFailed.tripleLimits.manualMaxQty.includes('계약 상한 ••주'));
  assert.ok(maskedFailed.tripleLimits.manualMaxQty.includes('수동 설정 ••주'));
});

test('R3 Minor 2~3 반례: 5종 정지 정적 요약 통일 및 !hasAutopilotSnapshot / !available 시 래치 확인 대기 표기', () => {
  const readyAux = makeReadyAux();

  // Minor 2: 정지 5종 정적 요약 문구 통일 ('긴급정지·불명·달력·대조·인증')
  const haltNode = PAPER_LENS_NODES.find(n => n.id === 'pl-auto-halt-5')!;
  assert.ok(haltNode.summary.includes('긴급정지·불명·달력·대조·인증'));
  const normalDiag = derivePaperLiveDiagnosis(createSlice({ autopilot: makeAutopilot() }), readyAux, false);
  assert.ok(normalDiag.steps[4].plainTranslation.includes('긴급정지·불명·달력·대조·인증'));

  // Minor 3a: available: true + autopilot: undefined -> autopilot 의존 래치는 'pending'('확인 대기')
  const noApDiag = derivePaperLiveDiagnosis(
    createSlice({ available: true, autopilot: undefined }),
    readyAux,
    false,
  );
  for (const id of ['loss_latch', 'ledger_buy_limit', 'baseline_or_protective'] as const) {
    const item = noApDiag.buyBlockLatches.find(l => l.id === id)!;
    assert.equal(item.status, 'pending', `autopilot 부재 시 ${id}는 pending이어야 합니다`);
    assert.equal(item.active, false);
    assert.equal(item.tone, 'warning');
  }
  assert.equal(noApDiag.steps[4].statusBadge, '정지·래치 확인 대기');

  // Minor 3b: available: false (오프라인) -> 전체 래치 항목 모두 'pending'('확인 대기'), 'ok' 0건
  const offlineDiag = derivePaperLiveDiagnosis(
    createSlice({ available: false, autopilot: undefined }),
    createEmptyAuxiliaryData(),
    false,
  );
  assert.equal(offlineDiag.buyBlockLatches.length, 5);
  for (const item of offlineDiag.buyBlockLatches) {
    assert.equal(item.status, 'pending', `오프라인 시 ${item.id}는 pending이어야 합니다`);
    assert.equal(item.active, false);
    assert.equal(item.tone, 'warning');
  }
});

test('R2 m1~m3 반례: halted+auth/reconcile L5 일치·순수 5종 정지·발표 모드 0건 마스킹·sending/pending 중복 합산 제거', () => {
  const readyAux = makeReadyAux();

  // m1: phase === 'halted' + auth_failed / reconcile_failed -> 패널('작동 중')과 L5 요약·노드 일치 + 순수 5종 유지
  for (const reason of ['auth_failed', 'reconcile_failed'] as const) {
    const haltGraph = buildPaperLensGraph(
      createSlice({ autopilot: makeAutopilot({ phase: 'halted', haltReason: reason }) }),
      readyAux,
      { selectedNodeId: null, presentationMode: false },
    );
    assert.equal(haltGraph.diagnosis.haltGuidanceItems.length, 5, '5종 자동 정지 사유는 순수 5종이어야 합니다');
    assert.equal(
      haltGraph.diagnosis.haltGuidanceItems.some(h => h.id === 'daily_loss_limit'),
      false,
      'lossLatch는 별도 buyBlockLatches로 분리되어야 합니다',
    );
    assert.ok(haltGraph.diagnosis.buyBlockLatches.some(l => l.id === 'loss_latch'));
    const targetItem = haltGraph.diagnosis.haltGuidanceItems.find(h => h.id === reason)!;
    assert.equal(targetItem.active, true);
    assert.equal(haltGraph.diagnosis.steps[4].statusBadge, '안전 정지·차단 활성');
    assert.equal(haltGraph.nodeOverlays['pl-auto-halt-5'].statusBadge, '안전 정지·차단 활성');
    assert.equal(haltGraph.diagnosis.newBuyStatusLabel, '신규 매수 차단 중');
    assert.ok(haltGraph.diagnosis.headlineBadge.includes('강제 정지'));
  }

  // m2: presentationMode === true + 스냅샷 존재 + 차단 0건 -> '가동 가능 (차단 0건)'의 '0건' 마스킹
  const readyUnarmedMasked = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot({ armed: false, phase: 'disarmed' }),
      connection: { ...disconnectedConnection(), configured: true },
    }),
    readyAux,
    true,
  );
  assert.equal(readyUnarmedMasked.armBlocks.length, 0);
  assert.equal(readyUnarmedMasked.armStatusLabel, '가동 가능 (건수 비공개)');
  assert.equal(readyUnarmedMasked.armStatusLabel.includes('0건'), false);

  // m3: 서버 ledger.sending=1은 unknown/unresolvedCount 단일 게이트로만 반영(로컬 pending 중복 합산 금지)
  const sendingAux = {
    ...readyAux,
    ledger: {
      ...readyAux.ledger,
      total: 1,
      sending: 1,
      unknown: 0,
    },
  };
  const sendingDiag = derivePaperLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot(),
      paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 1, orders: null },
    }),
    sendingAux,
    false,
  );
  assert.equal(
    sendingDiag.manualBlockingGates.filter(r => r.includes('미확정(전송 중·응답 불명)')).length,
    1,
  );
  assert.equal(
    sendingDiag.manualBlockingGates.some(r => r.includes('전송 결과 미확인 요청')),
    false,
    '서버 sending을 로컬 sessionStorage pending 게이트에 중복 합산하면 안 됩니다',
  );
});

test('Major 5 반례: fetchOntologyAuxiliaryData는 paper 렌즈에서 ledger·trading-settings 2종만 조회한다', async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requestedUrls.push(url);
    return new Response(JSON.stringify({ orders: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    await fetchOntologyAuxiliaryData(undefined, 'paper');
    assert.deepEqual([...requestedUrls].sort(), ['/api/kis/ledger', '/api/trading-settings']);

    requestedUrls.length = 0;
    await fetchOntologyAuxiliaryData(undefined, 'system');
    assert.deepEqual([...requestedUrls].sort(), [
      '/api/kis/ledger',
      '/api/research/ai-alpha/latest-scores',
      '/api/research/alpha-forward-paper',
      '/api/trading-settings',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PM-04 / Minor 5 프레젠테이션 모드 전수 마스킹: 0건·종목명·코드·금액·손익·전략명·게이트 수 100% 비공개', () => {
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
          { code: '000660', name: 'SK하이닉스', qty: 8, sellable: 8, average: 190_000, price: 200_000 },
        ],
      },
    },
    paperRisk: {
      day: '2026-12-24',
      baselineEquity: 12_000_000,
      unresolvedCount: 0,
      orders: {
        observedAt: '2026-12-24T01:00:00.000Z',
        rows: [],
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
    ...makeReadyAux(),
    ledger: {
      available: true,
      status: 'ready' as const,
      total: 14,
      sending: 0,
      accepted: 2,
      unknown: 0,
      rejected: 0,
      partial: 0,
      filled: 12,
      cancelled: 0,
      hasMinimumRun: false,
      minimumRunMaxQty: null,
      hasCancelCandidate: false,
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
    'SK하이닉스',
    '005930',
    '000660',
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
    '당일 브로커 주문 0건',
    '미확정 0건',
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `프레젠테이션 모드에서 민감값(${forbidden})이 노출되면 안 됩니다`,
    );
  }

  assert.equal(maskedGraph.diagnosis.tripleLimits.globalMaxOrder, '••••');
  assert.equal(maskedGraph.diagnosis.tripleLimits.manualMaxQty, '••주');
  assert.equal(maskedGraph.diagnosis.holdingPreviews.length, 1);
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
