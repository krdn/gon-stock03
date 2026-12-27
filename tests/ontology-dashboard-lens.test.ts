import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  type PaperAutopilotPhase,
  type PaperAutopilotSnapshot,
  type PaperAutopilotWsMode,
} from '../shared/paper-autopilot.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  createEmptyAuxiliaryData,
  fetchOntologyAuxiliaryData,
  parseLedgerCountsSafely,
  type OntologyWorkbenchSlice,
} from '../src/ontology/liveAdapter.ts';
import { resolveEdgePairIds } from '../src/ontology/graphEngine.ts';
import {
  DASHBOARD_LENS_DECKS,
  DASHBOARD_LENS_LINKS,
  DASHBOARD_LENS_NODES,
  DASHBOARD_LENS_X_AXIS_TICKS,
  DASHBOARD_SCENARIOS,
  KIS_UNQUERIED_LABEL,
  OFFLINE_PENDING_LABEL,
  buildDashboardLensGraph,
  buildDashboardLensGraphIfActive,
  buildDashboardScenarioOverlays,
  deriveDashboardLiveDiagnosis,
  resolveDashboardCanvasState,
  resolveDashboardOperationalState,
  resolveDashboardScenarioState,
  resolveDashboardWsModeState,
  sanitizeDashboardText,
} from '../src/ontology/dashboardLensData.ts';
import { computeTopologyKey, hasTopologyChanged } from '../src/ontology/renderers/topologyKey.ts';
import { screens } from '../src/specs.ts';

const ALL_PHASES: readonly PaperAutopilotPhase[] = [
  'disarmed',
  'restricted_disabled',
  'arming',
  'pre_open_ready',
  'live_ws',
  'defense_only_rest',
  'protective_only',
  'post_close_done',
  'halted',
];

const ALL_WS_MODES: readonly PaperAutopilotWsMode[] = [
  'idle',
  'connecting',
  'live_ws',
  'defense_only_rest',
];

function createSlice(overrides?: Partial<OntologyWorkbenchSlice>): OntologyWorkbenchSlice {
  const fixedIso = '2026-12-24T01:30:00.000Z';
  return {
    state: initialState(),
    status: { ...emptyStatus('demo'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso },
    connection: disconnectedConnection(),
    paperRisk: { day: '2026-12-24', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
    available: true,
    serverNow: Date.parse(fixedIso),
    ...overrides,
  };
}

function makeReadyAux() {
  const base = createEmptyAuxiliaryData();
  return {
    ...base,
    fetchedAt: '2026-12-24T01:30:00.000Z',
    ledger: {
      ...base.ledger,
      available: true,
      status: 'ready' as const,
    },
  };
}

function makeAutopilot(overrides?: Partial<PaperAutopilotSnapshot>): PaperAutopilotSnapshot {
  return {
    revision: 5,
    armed: false,
    armedAt: null,
    phase: 'disarmed',
    wsMode: 'idle',
    haltReason: null,
    day: '2026-12-24',
    calendarFresh: true,
    calendarWarning: null,
    policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
    effectiveLimits: {
      maxOrderAmount: 800_000,
      maxPositionAmount: 2_000_000,
      dailyLossLimit: 250_000,
      minCashReservePct: 15,
      maxPositions: 5,
      ledgerOrderCount: 3,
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

test('대시보드 관제 렌즈 5층 매핑·노드 간격·실링크 무결성·6단계·5중 방어막 및 screens 15개 불변 계약', () => {
  assert.equal(screens.length, 15, '기존 screens 15개 불변 계약 유지');
  assert.equal(DASHBOARD_LENS_DECKS.length, 5);
  assert.deepEqual(
    DASHBOARD_LENS_DECKS.map(d => d.id),
    ['L1', 'L2', 'L3', 'L4', 'L5'],
  );
  assert.equal(DASHBOARD_LENS_NODES.length, 18);

  const nodeMap = new Map(DASHBOARD_LENS_NODES.map(n => [n.id, n]));
  assert.equal(nodeMap.size, DASHBOARD_LENS_NODES.length, '중복 노드 ID 금지');

  for (const node of DASHBOARD_LENS_NODES) {
    assert.ok(node.dashboardDetail, `dashboardDetail 누락: ${node.id}`);
    assert.ok(node.dashboardDetail.uiTerm.length > 0);
    assert.ok(node.dashboardDetail.plainTranslation.length > 0);
    assert.ok(node.dashboardDetail.checkSteps.length >= 2);
    assert.ok(node.dashboardDetail.actionHref.startsWith('/'));
  }

  for (let i = 0; i < DASHBOARD_LENS_NODES.length; i++) {
    for (let j = i + 1; j < DASHBOARD_LENS_NODES.length; j++) {
      const a = DASHBOARD_LENS_NODES[i];
      const b = DASHBOARD_LENS_NODES[j];
      if (a.layer !== b.layer) continue;
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      assert.ok(dist >= 3.0, `같은 층(${a.layer}) 노드 과밀: ${a.id} ↔ ${b.id} (${dist.toFixed(2)})`);
    }
  }

  for (const link of DASHBOARD_LENS_LINKS) {
    assert.ok(nodeMap.has(link.source), `미존재 source: ${link.source}`);
    assert.ok(nodeMap.has(link.target), `미존재 target: ${link.target}`);
  }

  const graph = buildDashboardLensGraph(createSlice(), makeReadyAux(), {
    selectedNodeId: null,
    presentationMode: false,
  });
  assert.equal(graph.diagnosis.timelineStages.length, 6);
  assert.equal(graph.diagnosis.shields.length, 5);
  assert.deepEqual(
    graph.diagnosis.timelineStages.map(s => s.timeLabel),
    ['08:40', '09:00', '09:00~15:20', '15:30', '16:10', '17:00'],
  );
});

test('4종 4D 가상 시나리오: 모든 단계 activeEdgePairs·노드·콜아웃 실존 및 클램핑 안전성', () => {
  assert.equal(DASHBOARD_SCENARIOS.length, 4);
  const nodeIds = new Set(DASHBOARD_LENS_NODES.map(n => n.id));

  for (const sc of DASHBOARD_SCENARIOS) {
    assert.equal(sc.stages.length, 4);
    for (const stage of sc.stages) {
      assert.ok(stage.narrative.length >= 15);
      assert.ok(stage.actionHref.startsWith('/'));
      assert.ok(stage.callouts.length >= 1);

      for (const nid of [...stage.activeNodeIds, ...stage.wavefrontNodeIds, ...stage.shieldGateIds]) {
        assert.ok(nodeIds.has(nid), `시나리오 ${sc.id} 미존재 노드: ${nid}`);
      }
      for (const pin of stage.callouts) {
        assert.ok(nodeIds.has(pin.nodeId), `시나리오 ${sc.id} 콜아웃 미존재 노드: ${pin.nodeId}`);
      }
      const resolved = resolveEdgePairIds(
        stage.activeEdgePairs as [string, string][],
        DASHBOARD_LENS_LINKS,
      );
      assert.equal(
        resolved.length,
        stage.activeEdgePairs.length,
        `시나리오 ${sc.id} stage ${stage.stageIndex}에 미존재 링크가 있습니다.`,
      );
    }
  }

  const clampedHigh = resolveDashboardScenarioState('daily-loss-protective-sell', 99);
  assert.equal(clampedHigh.stageIndex, 3);
  const clampedNan = resolveDashboardScenarioState('ws-disconnect-block', Number.NaN);
  assert.equal(clampedNan.stageIndex, 0);
  assert.ok(clampedNan.activeLinkIds.length >= 1);
});

test('비활성 렌즈 null 조기 반환 및 PM-03 3초 폴링 토폴로지 키·참조 불변성 검증', () => {
  const slice0 = createSlice();
  const aux = makeReadyAux();
  const opts = { selectedNodeId: null, presentationMode: false };

  assert.equal(buildDashboardLensGraphIfActive('system', slice0, aux, opts), null);
  assert.equal(buildDashboardLensGraphIfActive('strategy', slice0, aux, opts), null);
  assert.equal(buildDashboardLensGraphIfActive('paper', slice0, aux, opts), null);

  const g0 = buildDashboardLensGraphIfActive('dashboard', slice0, aux, opts);
  assert.ok(g0 !== null);

  const slice3 = createSlice({
    state: {
      ...slice0.state,
      cash: slice0.state.cash + 500_000,
      revision: slice0.state.revision + 1,
      updatedAt: '2026-12-24T01:30:03.000Z',
    },
  });
  const g3 = buildDashboardLensGraphIfActive('dashboard', slice3, aux, opts)!;
  const key0 = computeTopologyKey(g0.nodes, g0.links, g0.decks, DASHBOARD_LENS_X_AXIS_TICKS, 1.0);
  const key3 = computeTopologyKey(g3.nodes, g3.links, g3.decks, DASHBOARD_LENS_X_AXIS_TICKS, 1.0);

  assert.equal(g3.topologyKey, g0.topologyKey);
  assert.equal(key3, key0);
  assert.equal(hasTopologyChanged(key0, key3), false);
  assert.equal(g3.nodes, g0.nodes);
  assert.equal(g3.links, g0.links);
});

test('불변식 1 — KIS 미조회 시 DEMO 수치 폴백 절대 금지 (미조회 / 확인 전 명시 · DEMO 분리)', () => {
  const baseState = initialState();
  const stateWithDemo = {
    ...baseState,
    cash: 8_341_000,
    startingEquity: 10_000_000,
    positions: [{ code: '005930', qty: 30, average: 70_000 }],
  };

  // KIS 미조회(balance undefined) 상태에서 DEMO 자산이 KIS 카드에 절대 섞이면 안 된다.
  const diag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: stateWithDemo,
      connection: { ...disconnectedConnection(), configured: true, connected: false, balance: undefined },
    }),
    createEmptyAuxiliaryData(),
    false,
  );

  assert.equal(diag.kisAccount.accountState, 'unqueried');
  assert.equal(diag.kisAccount.statusBadge, KIS_UNQUERIED_LABEL);
  assert.equal(diag.kisAccount.equityDisplay, KIS_UNQUERIED_LABEL);
  assert.equal(diag.kisAccount.cashDisplay, KIS_UNQUERIED_LABEL);
  assert.equal(diag.kisAccount.totalReturnPctDisplay, KIS_UNQUERIED_LABEL);
  assert.equal(diag.kisAccount.dailyPnlDisplay, KIS_UNQUERIED_LABEL);
  assert.equal(diag.kisAccount.holdingsCountDisplay, KIS_UNQUERIED_LABEL);
  const kisSerialized = JSON.stringify(diag.kisAccount);
  assert.equal(kisSerialized.includes('8,341,000'), false);
  assert.equal(kisSerialized.includes('삼성전자'), false);

  // 반면 DEMO 계좌 요약에는 DEMO 원장 수치가 정상 독립 표시된다.
  assert.notEqual(diag.demoAccount.equityDisplay, KIS_UNQUERIED_LABEL);
  assert.ok(diag.demoAccount.equityDisplay.includes('원'));

  // KIS 조회 실패 구분
  const failedDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: stateWithDemo,
      connection: {
        ...disconnectedConnection(),
        configured: true,
        balance: undefined,
        status: { ...emptyStatus('kis-paper'), phase: 'error', error: '잔고 조회 실패' },
      },
    }),
    { ...createEmptyAuxiliaryData(), fetchedAt: '2026-12-24T01:30:00.000Z', ledger: parseLedgerCountsSafely(null) },
    false,
  );
  assert.equal(failedDiag.kisAccount.accountState, 'failed');
  assert.equal(failedDiag.kisAccount.statusBadge, '조회 실패');
  assert.equal(failedDiag.kisAccount.equityDisplay, KIS_UNQUERIED_LABEL);
});

test('불변식 2 — phase(9) × wsMode(4) × presentationMode(2) × offline(2) = 144조합 전체 표 테스트', () => {
  // wsMode 4종 완전 분기 검증
  for (const wsMode of ALL_WS_MODES) {
    const res = resolveDashboardWsModeState(wsMode, false);
    assert.ok(res.badge.length > 0);
    if (wsMode === 'idle' || wsMode === 'connecting') {
      assert.equal(res.isFault, false, `비장중 ${wsMode}를 장애로 오인하면 안 됩니다`);
    }
  }

  let testedCount = 0;
  for (const phase of ALL_PHASES) {
    for (const wsMode of ALL_WS_MODES) {
      for (const presentationMode of [false, true] as const) {
        for (const offline of [false, true] as const) {
          testedCount += 1;
          const armed = phase !== 'disarmed' && phase !== 'restricted_disabled' && phase !== 'halted';
          const slice = createSlice({
            available: !offline,
            autopilot: makeAutopilot({
              armed,
              phase,
              wsMode,
              policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
            }),
          });
          const graph = buildDashboardLensGraph(slice, makeReadyAux(), {
            selectedNodeId: null,
            presentationMode,
          });
          const d = graph.diagnosis;

          if (offline) {
            // 불변식 3: 오프라인 전 카드 '확인 대기 (오프라인)' Fail-Closed 통일
            assert.equal(d.offline, true);
            assert.equal(d.headlineBadge, OFFLINE_PENDING_LABEL);
            assert.equal(d.phasePlainBadge, OFFLINE_PENDING_LABEL);
            assert.equal(d.newBuyStatusLabel, OFFLINE_PENDING_LABEL);
            assert.equal(d.armStatusLabel, OFFLINE_PENDING_LABEL);
            assert.equal(d.hudShieldBadge, OFFLINE_PENDING_LABEL);
            assert.equal(d.hudAccountBadge, OFFLINE_PENDING_LABEL);
            assert.equal(d.alertSummaryBadge, OFFLINE_PENDING_LABEL);
            assert.equal(d.kisAccount.statusBadge, OFFLINE_PENDING_LABEL);
            assert.equal(d.demoAccount.statusBadge, OFFLINE_PENDING_LABEL);
            for (const st of d.timelineStages) {
              assert.equal(st.status, 'offline');
              assert.equal(st.statusLabel, OFFLINE_PENDING_LABEL);
            }
            for (const sh of d.shields) {
              assert.equal(sh.status, 'offline');
              assert.equal(sh.statusBadge, OFFLINE_PENDING_LABEL);
            }
            for (const overlay of Object.values(graph.nodeOverlays)) {
              assert.equal(overlay.statusBadge, OFFLINE_PENDING_LABEL);
            }
            const offlineDump = JSON.stringify({ diagnosis: d, overlays: graph.nodeOverlays });
            assert.equal(offlineDump.includes('열림 ·'), false, '오프라인에 열림 잔존 금지');
            assert.equal(offlineDump.includes('비어 있음'), false, '오프라인에 비어 있음 잔존 금지');
            assert.equal(offlineDump.includes('방어막 경계 정상'), false, '오프라인에 정상 잔존 금지');
            assert.equal(offlineDump.includes('중요 경보 0건 · 정상'), false, '오프라인에 정상 잔존 금지');
          } else {
            // 온라인 검증
            const expectBuyAllowed = armed && phase === 'live_ws' && wsMode === 'live_ws';
            assert.equal(
              d.newBuyAllowedNow,
              expectBuyAllowed,
              `phase=${phase} wsMode=${wsMode} presentation=${presentationMode} newBuyAllowedNow 불일치`,
            );

            // 비-live_ws 정상 대기 단계(disarmed, restricted_disabled, pre_open_ready, arming, post_close_done)는
            // wsMode가 defense_only_rest가 아닐 때 절대 '장애'로 오인되지 않아야 한다.
            const normalWaitPhases: PaperAutopilotPhase[] = [
              'disarmed',
              'restricted_disabled',
              'pre_open_ready',
              'arming',
              'post_close_done',
            ];
            if (normalWaitPhases.includes(phase) && wsMode !== 'defense_only_rest') {
              assert.equal(
                d.phasePlainBadge.includes('장애'),
                false,
                `비-live_ws 정상 단계(${phase}/${wsMode})를 장애로 표시하면 안 됩니다`,
              );
              assert.notEqual(d.phasePlainTone, 'alert');
            }

            // 불변식 4 (이슈 #560 Minor 2): armed=true + presentationMode=true + 비-live_ws에서
            // 본문이 '실시간 감시 중' 또는 '장중 실시간 운용 중'으로 허위 단정되지 않아야 함
            if (presentationMode && armed && !(phase === 'live_ws' && wsMode === 'live_ws')) {
              assert.equal(
                d.headlineNow.includes('실시간 감시 중'),
                false,
                `발표 모드 비-live_ws(${phase}/${wsMode})에서 '실시간 감시 중' 단정 금지`,
              );
              assert.equal(
                d.headlineNow.includes('장중 실시간 운용 중'),
                false,
                `발표 모드 비-live_ws(${phase}/${wsMode})에서 '장중 실시간 운용 중' 단정 금지`,
              );
            }

            // Major 2: 5번 방어막(ws-rest-reconcile) 상태·라벨·설명 정합성 검증
            const wsShield = d.shields.find(s => s.id === 'ws-rest-reconcile');
            assert.ok(wsShield);
            const isActualDefenseRest = phase === 'defense_only_rest' || wsMode === 'defense_only_rest';
            if (isActualDefenseRest) {
              assert.equal(wsShield.status, 'locked');
              assert.ok(wsShield.statusBadge.includes('방어 전용 REST 전환'));
              assert.ok(wsShield.plainExplanation.includes('방어 전용 REST'));
            } else {
              assert.notEqual(wsShield.status, 'locked');
              assert.equal(wsShield.statusBadge.includes('방어 전용 REST 전환'), false);
              // 본 조합 표 입력은 realtime/paperRisk.orders가 미확인이므로 live_ws라도 open(정상 연결) 단정 금지
              assert.equal(wsShield.status, 'standby');
              assert.equal(wsShield.plainExplanation.includes('정상 연결되어 있습니다'), false);
            }
          }
        }
      }
    }
  }
  assert.equal(testedCount, 9 * 4 * 2 * 2);
});

test('Major 2 반례 A — 비무장·수동 소켓 단절은 자율 방어 전용 REST 전환으로 오표시하지 않는다', () => {
  const fixedIso = '2026-12-24T01:30:00.000Z';
  for (const rtPhase of ['disconnected', 'error'] as const) {
    const diag = deriveDashboardLiveDiagnosis(
      createSlice({
        autopilot: makeAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' }),
        realtime: {
          phase: rtPhase,
          required: false,
          ordersAllowed: false,
          message: '수동 소켓 단절',
          code: '005930',
          lastQuoteAt: null,
          lastNoticeAt: fixedIso,
          reconciledAt: null,
          price: null,
          fresh: false,
        },
      }),
      makeReadyAux(),
      false,
    );
    const wsShield = diag.shields.find(s => s.id === 'ws-rest-reconcile')!;
    assert.equal(wsShield.status, 'standby');
    assert.equal(wsShield.tone, 'warning');
    assert.equal(wsShield.statusBadge.includes('방어 전용 REST 전환'), false);
    assert.equal(wsShield.plainExplanation.includes('방어 전용 REST로 전환했습니다'), false);
    assert.ok(wsShield.statusBadge.includes('자율 미전환'));
    // R2 Major 2: 수동 소켓 단절 경고 대기 시 상단 HUD도 '정상'이 아닌 확인 필요 경고를 반영한다.
    assert.equal(diag.warningShieldCount, 1);
    assert.equal(diag.hudShieldTone, 'warning');
    assert.ok(diag.hudShieldBadge.includes('방어막 확인 필요'));
    assert.equal(diag.hudShieldBadge.includes('정상'), false);
  }
});

test('Major 2 반례 B — live_ws 단계 시세 신선도(realtimeGate)·60초 원장 대조(ordersKnown) 4분할 및 상단 HUD·배너 경고 정합', () => {
  const fixedIso = '2026-12-24T01:30:00.000Z';
  const freshAt = '2026-12-24T01:29:58.000Z';
  const staleOrderAt = '2026-12-24T01:28:00.000Z';
  const liveAutopilot = makeAutopilot({ armed: true, phase: 'live_ws', wsMode: 'live_ws' });

  const freshRealtime = {
    phase: 'ready' as const,
    required: true,
    ordersAllowed: true,
    message: '정상',
    code: '005930',
    lastQuoteAt: freshAt,
    lastNoticeAt: freshAt,
    reconciledAt: freshAt,
    price: 75_000,
    fresh: true,
    quoteSeconds: 5,
  };
  const staleRealtime = {
    ...freshRealtime,
    ordersAllowed: false,
    fresh: false,
  };
  const freshPaperRisk = {
    day: '20261224',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: { observedAt: freshAt, rows: [] },
  };
  const nullOrdersPaperRisk = {
    day: '20261224',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: null,
  };
  const staleOrdersPaperRisk = {
    day: '20261224',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: { observedAt: staleOrderAt, rows: [] },
  };

  // 1) 시세 미신선 + 원장 미확인(null) → 5번 카드·HUD·배너 모두 경고 확인 필요('정상' 금지)
  const bothMissingDiag = deriveDashboardLiveDiagnosis(
    createSlice({ autopilot: liveAutopilot, realtime: staleRealtime, paperRisk: nullOrdersPaperRisk, serverNow: Date.parse(fixedIso) }),
    makeReadyAux(),
    false,
  );
  const bothMissing = bothMissingDiag.shields.find(s => s.id === 'ws-rest-reconcile')!;
  assert.equal(bothMissing.status, 'standby');
  assert.equal(bothMissing.tone, 'warning');
  assert.ok(bothMissing.statusBadge.includes('시세·원장 대조 확인 필요'));
  assert.equal(bothMissingDiag.warningShieldCount, 1);
  assert.equal(bothMissingDiag.hudShieldTone, 'warning');
  assert.equal(bothMissingDiag.hudShieldBadge.includes('정상'), false);
  assert.ok(bothMissingDiag.hudShieldBadge.includes('방어막 확인 필요'));
  assert.equal(bothMissingDiag.headlineTone, 'warning');
  assert.equal(bothMissingDiag.headlineBadge.includes('정상'), false);
  assert.ok(bothMissingDiag.headlineBadge.includes('확인 필요'));

  // 2) 시세 미신선 + 원장 최신 → 5번 카드·HUD·배너 모두 경고 확인 필요
  const quoteMissingDiag = deriveDashboardLiveDiagnosis(
    createSlice({ autopilot: liveAutopilot, realtime: staleRealtime, paperRisk: freshPaperRisk, serverNow: Date.parse(fixedIso) }),
    makeReadyAux(),
    false,
  );
  const quoteMissing = quoteMissingDiag.shields.find(s => s.id === 'ws-rest-reconcile')!;
  assert.equal(quoteMissing.status, 'standby');
  assert.ok(quoteMissing.statusBadge.includes('시세 신선도 확인 필요'));
  assert.equal(quoteMissingDiag.hudShieldTone, 'warning');
  assert.equal(quoteMissingDiag.hudShieldBadge.includes('정상'), false);
  assert.equal(quoteMissingDiag.headlineTone, 'warning');
  assert.equal(quoteMissingDiag.headlineBadge.includes('정상'), false);

  // 3) 시세 신선 + 원장 미확인(null 및 120초 경과 만료) → 5번 카드·HUD·배너 모두 경고 확인 필요
  for (const pr of [nullOrdersPaperRisk, staleOrdersPaperRisk]) {
    const ordersMissingDiag = deriveDashboardLiveDiagnosis(
      createSlice({ autopilot: liveAutopilot, realtime: freshRealtime, paperRisk: pr, serverNow: Date.parse(fixedIso) }),
      makeReadyAux(),
      false,
    );
    const ordersMissing = ordersMissingDiag.shields.find(s => s.id === 'ws-rest-reconcile')!;
    assert.equal(ordersMissing.status, 'standby');
    assert.equal(ordersMissing.tone, 'warning');
    assert.ok(ordersMissing.statusBadge.includes('원장 대조 갱신 필요'));
    assert.equal(ordersMissingDiag.warningShieldCount, 1);
    assert.equal(ordersMissingDiag.hudShieldTone, 'warning');
    assert.equal(ordersMissingDiag.hudShieldBadge.includes('정상'), false);
    assert.equal(ordersMissingDiag.headlineTone, 'warning');
    assert.equal(ordersMissingDiag.headlineBadge.includes('정상'), false);
  }

  // 4) 시세 신선 + 원장 최신(60초 내) → 유일하게 open + HUD·배너 '정상'
  const bothReadyDiag = deriveDashboardLiveDiagnosis(
    createSlice({ autopilot: liveAutopilot, realtime: freshRealtime, paperRisk: freshPaperRisk, serverNow: Date.parse(fixedIso) }),
    makeReadyAux(),
    false,
  );
  const bothReady = bothReadyDiag.shields.find(s => s.id === 'ws-rest-reconcile')!;
  assert.equal(bothReady.status, 'open');
  assert.equal(bothReady.statusBadge, '열림 · 실시간 WS 감시 정상');
  assert.equal(bothReadyDiag.warningShieldCount, 0);
  assert.equal(bothReadyDiag.hudShieldTone, 'active');
  assert.equal(bothReadyDiag.hudShieldBadge, '5중 방어막 경계 정상');
  assert.equal(bothReadyDiag.headlineTone, 'active');
  assert.equal(bothReadyDiag.headlineBadge, '장중 실시간 운용 · 5중 방어막 정상');

  // 5) 일반 휴장·개장 전·장후 마감 대기(warningShieldCount === 0)는 기존 정상 대기 표기를 유지한다.
  for (const phase of ['disarmed', 'pre_open_ready', 'post_close_done'] as const) {
    const waitDiag = deriveDashboardLiveDiagnosis(
      createSlice({
        autopilot: makeAutopilot({ armed: phase !== 'disarmed', phase, wsMode: 'idle' }),
        serverNow: Date.parse(fixedIso),
      }),
      makeReadyAux(),
      false,
    );
    assert.equal(waitDiag.warningShieldCount, 0);
    assert.equal(waitDiag.lockedShieldCount, 0);
    assert.equal(waitDiag.hudShieldTone, 'active');
    assert.equal(waitDiag.hudShieldBadge, '5중 방어막 경계 정상');
    assert.equal(waitDiag.headlineTone, 'healthy');
  }
});

test('Major 3 & R2 Minor 2 — 4D 가상 시나리오 정상 점검(shieldGateIds=[]) vs 차단 발동 구분 및 실계좌 잠금 0 누수', () => {
  // R2 Minor 2: 정상 하루 운용(normal-day-cycle) 전 4단계와 응답 불명 복구 완료(stage 3)는 차단 쉴드 발동이 비어 있어야 한다.
  for (const idx of [0, 1, 2, 3] as const) {
    assert.deepEqual(resolveDashboardScenarioState('normal-day-cycle', idx).shieldGateIds, []);
  }
  assert.deepEqual(resolveDashboardScenarioState('unknown-order-buy-halt', 3).shieldGateIds, []);

  const normalStep0 = resolveDashboardScenarioState('normal-day-cycle', 0);
  assert.deepEqual(normalStep0.shieldGateIds, []);

  // A: 실계좌 방어막 전부 정상(unresolvedCount = 0)
  const cleanGraph = buildDashboardLensGraph(
    createSlice({
      paperRisk: { day: '20261224', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
      autopilot: makeAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' }),
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );

  // B: 실계좌 5중 방어막 전부 잠금(unresolvedCount = 1, halted, executionBuyHalt, protectiveOnlyLatch, foreignOrderBuyBlocked, defense_only_rest)
  const lockedState = initialState();
  lockedState.risk.halted = true;
  const lockedGraph = buildDashboardLensGraph(
    createSlice({
      state: lockedState,
      paperRisk: { day: '20261224', baselineEquity: 10_000_000, unresolvedCount: 1, orders: null },
      executionBuyHaltLocked: true,
      protectiveOnlyLatch: true,
      foreignOrderBuyBlocked: true,
      autopilot: makeAutopilot({ armed: true, phase: 'defense_only_rest', wsMode: 'defense_only_rest' }),
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );

  // 대조: live 모드에서는 실계좌 잠금이 정상 반영된다.
  const liveLockedCanvas = resolveDashboardCanvasState({
    graph: lockedGraph,
    fourDMode: 'live',
    scenarioState: normalStep0,
    selectedNodeId: null,
  });
  assert.equal(liveLockedCanvas.shieldGateIds.has('db-shield-buy-halt'), true);
  assert.equal(liveLockedCanvas.canvasNodeOverlays['db-shield-buy-halt'].shieldFlare, true);

  // 핵심 불변식 1: Scenario 1 Step 0(정상 점검 통과)에서 db-shield-kill-switch는 locked/shieldFlare가 아니며 실계좌 잠금 0 누수
  const scClean = resolveDashboardCanvasState({
    graph: cleanGraph,
    fourDMode: 'scenario',
    scenarioState: normalStep0,
    selectedNodeId: null,
  });
  const scLocked = resolveDashboardCanvasState({
    graph: lockedGraph,
    fourDMode: 'scenario',
    scenarioState: normalStep0,
    selectedNodeId: null,
  });

  assert.deepEqual([...scClean.shieldGateIds], []);
  assert.deepEqual([...scLocked.shieldGateIds], []);
  assert.equal(scLocked.canvasNodeOverlays['db-shield-kill-switch'].tone, 'active');
  assert.equal(scLocked.canvasNodeOverlays['db-shield-kill-switch'].statusBadge, '정상 점검 통과');
  assert.equal(scLocked.canvasNodeOverlays['db-shield-kill-switch'].shieldFlare, false);
  assert.equal(scLocked.canvasNodeOverlays['db-shield-buy-halt'].shieldFlare, false);
  assert.equal(
    Object.values(scLocked.canvasNodeOverlays).some(ov => ov.shieldFlare),
    false,
  );
  assert.deepEqual(scLocked.canvasNodeOverlays, scClean.canvasNodeOverlays);
  assert.deepEqual(scLocked.canvasNodeOverlays, buildDashboardScenarioOverlays(normalStep0));

  // 핵심 불변식 2: 차단 쉴드 발동 단계(unknown-order-buy-halt stage 2)는 지정 쉴드만 점등되며 타 실계좌 잠금 미혼입
  const haltStep2 = resolveDashboardScenarioState('unknown-order-buy-halt', 2);
  const scHaltClean = resolveDashboardCanvasState({
    graph: cleanGraph,
    fourDMode: 'scenario',
    scenarioState: haltStep2,
    selectedNodeId: null,
  });
  const scHaltLocked = resolveDashboardCanvasState({
    graph: lockedGraph,
    fourDMode: 'scenario',
    scenarioState: haltStep2,
    selectedNodeId: null,
  });
  assert.deepEqual([...scHaltLocked.shieldGateIds].sort(), [...haltStep2.shieldGateIds].sort());
  assert.equal(scHaltLocked.canvasNodeOverlays['db-shield-buy-halt'].tone, 'locked');
  assert.equal(scHaltLocked.canvasNodeOverlays['db-shield-buy-halt'].shieldFlare, true);
  assert.equal(scHaltLocked.canvasNodeOverlays['db-shield-kill-switch'].shieldFlare, false);
  assert.equal(scHaltLocked.canvasNodeOverlays['db-shield-foreign-order'].shieldFlare, false);
  assert.deepEqual(scHaltLocked.canvasNodeOverlays, scHaltClean.canvasNodeOverlays);
});

test('Minor 2 — 17:00 이후 알파 채점 6단계는 당일 KST 일자 일치 근거가 있을 때만 완료로 표기한다', () => {
  // 2026-12-24 17:15:00 KST === 2026-12-24T08:15:00.000Z
  const kst1715Ms = Date.parse('2026-12-24T08:15:00.000Z');
  const slice = createSlice({
    serverNow: kst1715Ms,
    autopilot: makeAutopilot({ armed: true, phase: 'post_close_done', wsMode: 'idle' }),
  });

  // 1) 어제 날짜(2026-12-23) aiAlpha.available=true → 당일 채점 완료 단정 금지
  const yesterdayAux = {
    ...makeReadyAux(),
    aiAlpha: {
      available: true,
      shadowOnly: true,
      holdoutSealed: true,
      asOfDate: '2026-12-23',
      scoreCount: 300,
      regimeLabel: 'neutral',
    },
  };
  const yesterdayStage = deriveDashboardLiveDiagnosis(slice, yesterdayAux, false).timelineStages.find(
    s => s.id === 'alpha-scoring',
  )!;
  assert.notEqual(yesterdayStage.statusLabel, 'Shadow 채점 완료');
  assert.ok(yesterdayStage.statusLabel.includes('확인 대기'));

  // 2) 오늘 날짜(2026-12-24) aiAlpha.available=true → 당일 Shadow 채점 완료
  const todayAux = {
    ...makeReadyAux(),
    aiAlpha: {
      ...yesterdayAux.aiAlpha,
      asOfDate: '2026-12-24',
    },
  };
  const todayStage = deriveDashboardLiveDiagnosis(slice, todayAux, false).timelineStages.find(
    s => s.id === 'alpha-scoring',
  )!;
  assert.equal(todayStage.status, 'done');
  assert.equal(todayStage.statusLabel, 'Shadow 채점 완료');
  assert.equal(todayStage.tone, 'active');
});

test('불변식 2 보강 — shadow 모드 및 복합 매수 차단 플래그 판정 순서 SSOT 일치 검증', () => {
  // shadow 모드 + armed + live_ws → 발주 없음, 발표 모드에서 '실시간 감시 중' 미노출
  const shadowDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      autopilot: makeAutopilot({
        armed: true,
        phase: 'live_ws',
        wsMode: 'live_ws',
        policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'shadow' },
      }),
    }),
    makeReadyAux(),
    true,
  );
  assert.equal(shadowDiag.newBuyAllowedNow, false);
  assert.ok(shadowDiag.newBuyStatusLabel.includes('가상 관찰'));
  assert.equal(shadowDiag.headlineNow.includes('실시간 감시 중'), false);

  // 복합 매수 차단 플래그 우선순위: halted / executionBuyHalt / lossLatch / protectiveOnlyLatch / foreignOrderBuyBlocked
  const buyHaltState = resolveDashboardOperationalState({
    available: true,
    autopilot: makeAutopilot({ armed: true, phase: 'live_ws', wsMode: 'live_ws' }),
    halted: false,
    unresolvedCount: 1,
    executionBuyHaltLocked: true,
    foreignOrderBuyBlocked: false,
    lossLatchLocked: false,
    baselineUnverified: false,
    protectiveOnlyLatch: false,
    ledgerBuySlotFull: false,
    ledgerBuyServerGate: false,
    presentationMode: false,
  });
  assert.equal(buyHaltState.newBuyAllowedNow, false);
  assert.equal(buyHaltState.newBuyStatusLabel, '신규 매수 차단 중');
  assert.equal(buyHaltState.phasePlainTone, 'alert');

  const protectiveState = resolveDashboardOperationalState({
    available: true,
    autopilot: makeAutopilot({ armed: true, phase: 'live_ws', wsMode: 'live_ws' }),
    halted: false,
    unresolvedCount: 0,
    executionBuyHaltLocked: false,
    foreignOrderBuyBlocked: false,
    lossLatchLocked: false,
    baselineUnverified: false,
    protectiveOnlyLatch: true,
    ledgerBuySlotFull: false,
    ledgerBuyServerGate: false,
    presentationMode: false,
  });
  assert.equal(protectiveState.newBuyAllowedNow, false);
  assert.ok(protectiveState.newBuyStatusLabel.includes('보호 전용'));
  assert.equal(protectiveState.phasePlainTone, 'warning');
});

test('불변식 3 — 오프라인 전환 시 기존 캐시 경보·래치·잔고와 무관하게 전 카드 확인 대기 (오프라인) 통일', () => {
  const base = initialState();
  base.risk.halted = true;
  base.events = [
    {
      id: 'ev-1',
      time: '2026-12-24T01:20:00.000Z',
      level: 'error',
      title: '실시간 WebSocket 단절',
      detail: '재연결 대기',
      read: false,
      target: 'paper',
      environment: 'kis-paper',
    },
  ];
  const graph = buildDashboardLensGraph(
    createSlice({
      available: false,
      state: base,
      connection: {
        ...disconnectedConnection(),
        connected: true,
        balance: { cash: 5_000_000, totalEquity: 9_000_000, positions: [] },
      },
      autopilot: makeAutopilot({ armed: true, phase: 'live_ws', wsMode: 'live_ws' }),
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: false },
  );
  assert.equal(graph.diagnosis.offline, true);
  assert.equal(graph.diagnosis.alertCards.length, 0);
  assert.equal(graph.diagnosis.alertSummaryBadge, OFFLINE_PENDING_LABEL);
  assert.equal(graph.diagnosis.kisAccount.equityDisplay, OFFLINE_PENDING_LABEL);
  assert.equal(graph.diagnosis.demoAccount.equityDisplay, OFFLINE_PENDING_LABEL);
  assert.ok(graph.diagnosis.shields.every(s => s.status === 'offline' && s.statusBadge === OFFLINE_PENDING_LABEL));
  assert.ok(graph.diagnosis.timelineStages.every(t => t.status === 'offline' && t.statusLabel === OFFLINE_PENDING_LABEL));
  assert.ok(Object.values(graph.nodeOverlays).every(o => o.statusBadge === OFFLINE_PENDING_LABEL));
});

test('Major 1 & Minor 4 — 반복 경보 인과 압축기: 복구 완료 과거 이력 vs 현재 활성 잠금 분리 · 7건 이상 고유 원인 절단 표기 · 0건 무날조', () => {
  const base = initialState();
  const baseMs = Date.parse('2026-12-24T01:30:00.000Z');
  const events = [];
  for (let i = 0; i < 23; i++) {
    events.push({
      id: `ws-${i}`,
      time: new Date(baseMs - (23 - i) * 1000).toISOString(),
      level: 'warning' as const,
      title: '실시간 WebSocket 시세 단절',
      detail: '재연결 시도 중',
      read: false,
      target: 'paper' as const,
      environment: 'kis-paper' as const,
    });
  }
  for (let i = 0; i < 4; i++) {
    events.push({
      id: `unk-${i}`,
      time: new Date(baseMs - (4 - i) * 1000).toISOString(),
      level: 'error' as const,
      title: '응답 불명 주문 감지 (unknown)',
      detail: '원장 대조가 필요합니다',
      read: false,
      target: 'paper' as const,
      environment: 'kis-paper' as const,
    });
  }

  // ① 복구 완료 후 과거 불명(×4)·소켓(×23) 경보만 남은 경우 (unresolvedCount=0, 잠금 미설정, wsMode='idle')
  const recoveredDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: { ...base, events },
      paperRisk: { day: '20261224', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
      autopilot: makeAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' }),
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(recoveredDiag.totalImportantEventCount, 27);
  assert.equal(recoveredDiag.totalUniqueCauseCount, 2);
  assert.equal(recoveredDiag.alertCards.length, 2);
  assert.equal(recoveredDiag.shields.find(s => s.id === 'execution-buy-halt')?.status, 'open');
  // error 우선 정렬: 복구 완료 상태이므로 '자동 잠금'/'방어 전용 REST 감시 전환' 단정 금지
  assert.equal(recoveredDiag.alertCards[0].level, 'error');
  assert.equal(recoveredDiag.alertCards[0].repeatBadge, '×4');
  assert.equal(recoveredDiag.alertCards[0].autoDefenseResult.includes('자동 잠금'), false);
  assert.ok(recoveredDiag.alertCards[0].autoDefenseResult.includes('잠금 해제됨'));
  assert.equal(recoveredDiag.alertCards[0].actionHref, '/paper#paper-ledger');

  assert.equal(recoveredDiag.alertCards[1].level, 'warning');
  assert.equal(recoveredDiag.alertCards[1].repeatBadge, '×23');
  assert.equal(recoveredDiag.alertCards[1].autoDefenseResult.includes('방어 전용 REST 전환 활성'), false);
  assert.ok(recoveredDiag.alertCards[1].autoDefenseResult.includes('방어 REST 전환 비활성'));
  assert.equal(recoveredDiag.alertCards[1].actionHref, '/paper#paper-realtime');

  // ② 현재 실제 잠금/방어 전환 중인 경우 (unresolvedCount=1, executionBuyHalt=true, defense_only_rest)
  const activeLockDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: { ...base, events },
      paperRisk: { day: '20261224', baselineEquity: 10_000_000, unresolvedCount: 1, orders: null },
      executionBuyHaltLocked: true,
      autopilot: makeAutopilot({ armed: true, phase: 'defense_only_rest', wsMode: 'defense_only_rest' }),
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(activeLockDiag.shields.find(s => s.id === 'execution-buy-halt')?.status, 'locked');
  assert.equal(activeLockDiag.shields.find(s => s.id === 'ws-rest-reconcile')?.status, 'locked');
  assert.ok(activeLockDiag.alertCards[0].autoDefenseResult.includes('executionBuyHalt 매수 잠금 활성'));
  assert.ok(activeLockDiag.alertCards[1].autoDefenseResult.includes('방어 전용 REST 전환 활성'));

  // ③ Minor 4: 고유 원인 7건 초과 시 전체 고유 원인 수(7건)와 표시 카드 수(상위 6건) 분리 표기
  const sevenUniqueEvents = Array.from({ length: 7 }, (_, i) => ({
    id: `uniq-${i}`,
    time: new Date(baseMs - i * 1000).toISOString(),
    level: 'warning' as const,
    title: `고유 운영 경고 #${i + 1}`,
    detail: '상세',
    read: false,
    target: 'risk' as const,
    environment: 'shared' as const,
  }));
  const truncatedDiag = deriveDashboardLiveDiagnosis(
    createSlice({ state: { ...base, events: sevenUniqueEvents } }),
    makeReadyAux(),
    false,
  );
  assert.equal(truncatedDiag.totalImportantEventCount, 7);
  assert.equal(truncatedDiag.totalUniqueCauseCount, 7);
  assert.equal(truncatedDiag.alertCards.length, 6);
  assert.equal(truncatedDiag.alertSummaryBadge, '반복 경보 7건 → 고유 원인 7건 중 상위 6건 표시');

  const truncatedMaskedDiag = deriveDashboardLiveDiagnosis(
    createSlice({ state: { ...base, events: sevenUniqueEvents } }),
    makeReadyAux(),
    true,
  );
  assert.equal(truncatedMaskedDiag.alertSummaryBadge, '고유 원인 ••건 중 상위 ••건 표시');

  // ④ 실경보 0건: 임의 더미 경보 날조 0건
  const cleanDiag = deriveDashboardLiveDiagnosis(
    createSlice({ state: { ...base, events: [] } }),
    makeReadyAux(),
    false,
  );
  assert.equal(cleanDiag.alertCards.length, 0);
  assert.equal(cleanDiag.totalImportantEventCount, 0);
  assert.equal(cleanDiag.totalUniqueCauseCount, 0);
  assert.ok(cleanDiag.alertSummaryBadge.includes('0건'));
});

test('R2 Major 1 — 실제 외부 브로커 주문 경보("로컬 원장에 없는 외부 브로커 주문...")는 일반 원장보다 우선 분류되어 4번 방어막과 100% 일치한다', () => {
  const base = initialState();
  const at = '2026-12-24T01:30:00.000Z';
  const serverForeignEvents = [
    {
      id: 'fo-1',
      time: at,
      level: 'error' as const,
      title: '미확인 외부 브로커 주문 감지',
      detail: '로컬 원장에 없는 외부 브로커 주문(005930 매수 5주, #990011)이 감지되어 자동 경로 신규 매수를 차단했습니다.',
      read: false,
      target: 'orders' as const,
      environment: 'kis-paper' as const,
    },
    {
      id: 'fo-2',
      time: '2026-12-24T01:29:00.000Z',
      level: 'error' as const,
      title: '유예 외부 브로커 주문 미확인 확정',
      detail: '복구 매칭 유예(pending_match) 중이던 브로커 주문이 로컬 주문과 연결되지 않아 미확인 외부 주문으로 확정했습니다.',
      read: false,
      target: 'orders' as const,
      environment: 'kis-paper' as const,
    },
    {
      id: 'fo-3',
      time: '2026-12-24T01:28:00.000Z',
      level: 'error' as const,
      title: '확인된 외부 주문 추가 체결 감지(재잠금)',
      detail: '개별 확인 해제했던 외부 주문에 추가 체결이 감지되어 자동 경로 신규 매수를 재차단했습니다.',
      read: false,
      target: 'orders' as const,
      environment: 'kis-paper' as const,
    },
  ];

  // A: foreignOrderBuyBlocked = true, unresolvedCount = 0, executionBuyHalt 열림 → 카드·배너·4번 방어막 모두 외부 차단 활성
  const lockedDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: { ...base, events: serverForeignEvents },
      paperRisk: { day: '20261224', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
      executionBuyHaltLocked: false,
      foreignOrderBuyBlocked: true,
      autopilot: makeAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' }),
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(lockedDiag.shields.find(s => s.id === 'execution-buy-halt')?.status, 'open');
  assert.equal(lockedDiag.shields.find(s => s.id === 'foreign-order-block')?.status, 'locked');
  assert.equal(lockedDiag.headlineBadge, '외부 주문 충돌 · 신규 매수 차단');
  assert.equal(lockedDiag.alertCards.length, 3);
  for (const card of lockedDiag.alertCards) {
    assert.equal(card.nodeId, 'db-shield-foreign-order');
    assert.ok(card.autoDefenseResult.includes('foreignOrderBuyBlocked 차단 활성'));
    assert.equal(card.autoDefenseResult.includes('잠금 해제됨'), false);
    assert.equal(card.autoDefenseResult.includes('정상 열림'), false);
  }

  // B: foreignOrderBuyBlocked = false → 4번 방어막 정상 열림 + 카드도 외부 주문 정상 열림으로 일치
  const openDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: { ...base, events: [serverForeignEvents[0]] },
      paperRisk: { day: '20261224', baselineEquity: 10_000_000, unresolvedCount: 0, orders: null },
      executionBuyHaltLocked: false,
      foreignOrderBuyBlocked: false,
      autopilot: makeAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' }),
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(openDiag.shields.find(s => s.id === 'foreign-order-block')?.status, 'open');
  assert.equal(openDiag.alertCards.length, 1);
  assert.equal(openDiag.alertCards[0].nodeId, 'db-shield-foreign-order');
  assert.ok(openDiag.alertCards[0].autoDefenseResult.includes('잠금 해제됨'));
  assert.ok(openDiag.alertCards[0].autoDefenseResult.includes('외부 충돌 없음'));
  assert.equal(openDiag.alertCards[0].autoDefenseResult.includes('불명/원장'), false);
});

test('R2 Minor 1 — autopilot 스냅샷 부재(standby) 상태에서 과거 손실·위험 경보는 정상 열림이 아닌 확인 대기를 표시한다', () => {
  const base = initialState();
  const riskEvent = {
    id: 'risk-past-1',
    time: '2026-12-24T01:30:00.000Z',
    level: 'warning' as const,
    title: '일일 손실 한도 도달 주의',
    detail: '위험 한도 점검이 필요합니다.',
    read: false,
    target: 'risk' as const,
    environment: 'kis-paper' as const,
  };

  // autopilot 부재 → protective-only-latch status === 'standby'
  const standbyDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: { ...base, events: [riskEvent] },
      autopilot: undefined,
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(standbyDiag.shields.find(s => s.id === 'protective-only-latch')?.status, 'standby');
  assert.equal(standbyDiag.alertCards.length, 1);
  assert.ok(standbyDiag.alertCards[0].autoDefenseResult.includes('확인 대기'));
  assert.equal(standbyDiag.alertCards[0].autoDefenseResult.includes('잠금 해제됨'), false);
  assert.equal(standbyDiag.alertCards[0].autoDefenseResult.includes('정상 열림'), false);

  // 대조: autopilot 스냅샷이 있고 둘 다 명시적 open일 때만 해제됨(정상 열림) 표기
  const openDiag = deriveDashboardLiveDiagnosis(
    createSlice({
      state: { ...base, events: [riskEvent] },
      autopilot: makeAutopilot({ armed: false, phase: 'disarmed', wsMode: 'idle' }),
    }),
    makeReadyAux(),
    false,
  );
  assert.equal(openDiag.shields.find(s => s.id === 'protective-only-latch')?.status, 'open');
  assert.ok(openDiag.alertCards[0].autoDefenseResult.includes('해제됨 (정상 열림)'));
});

test('R2 Minor 3 — defense_only_rest 전환 설명은 소켓 단절 실근거 유무에 따라 단절 사유와 중립 모드 안내를 구분한다', () => {
  const fixedIso = '2026-12-24T06:35:00.000Z';
  const defenseAutopilot = makeAutopilot({
    armed: true,
    phase: 'defense_only_rest',
    wsMode: 'defense_only_rest',
  });

  // 1) 소켓 단절·오류 근거 없음 (폐장 직후 대기 구간 또는 정상 realtime) → 단절로 단정 금지, 모드 중심 중립 안내
  for (const rt of [
    undefined,
    {
      phase: 'ready' as const,
      required: false,
      ordersAllowed: false,
      message: '폐장 직후 대기',
      code: '005930',
      lastQuoteAt: fixedIso,
      lastNoticeAt: fixedIso,
      reconciledAt: fixedIso,
      price: 75_000,
      fresh: true,
      quoteSeconds: 5,
    },
  ]) {
    const neutralDiag = deriveDashboardLiveDiagnosis(
      createSlice({ autopilot: defenseAutopilot, realtime: rt, serverNow: Date.parse(fixedIso) }),
      makeReadyAux(),
      false,
    );
    const wsShield = neutralDiag.shields.find(s => s.id === 'ws-rest-reconcile')!;
    assert.equal(wsShield.status, 'locked');
    assert.equal(wsShield.plainExplanation.includes('단절'), false);
    assert.ok(wsShield.plainExplanation.includes('방어 전용 REST 모드로 운용 중'));
    assert.equal(neutralDiag.headlineBadge.includes('소켓 단절'), false);
    assert.equal(neutralDiag.headlineBadge, '방어 전용 REST 전환 · 신규 매수 보류');
    assert.equal(neutralDiag.headlineNow.includes('단절'), false);
  }

  // 2) 소켓 단절·오류 실근거 존재 → 소켓 단절 사유 명시
  for (const rtPhase of ['disconnected', 'error'] as const) {
    const discDiag = deriveDashboardLiveDiagnosis(
      createSlice({
        autopilot: defenseAutopilot,
        realtime: {
          phase: rtPhase,
          required: true,
          ordersAllowed: false,
          message: '소켓 단절',
          code: '005930',
          lastQuoteAt: null,
          lastNoticeAt: fixedIso,
          reconciledAt: null,
          price: null,
          fresh: false,
        },
        serverNow: Date.parse(fixedIso),
      }),
      makeReadyAux(),
      false,
    );
    const wsShield = discDiag.shields.find(s => s.id === 'ws-rest-reconcile')!;
    assert.equal(wsShield.status, 'locked');
    assert.ok(wsShield.plainExplanation.includes('실시간 소켓 단절'));
    assert.ok(discDiag.headlineBadge.includes('소켓 단절'));
    assert.ok(discDiag.headlineNow.includes('단절'));
  }
});

test('불변식 4 — 발표 모드(presentationMode) 완전 비식별화 및 민감 식별자·사설 IP·로컬 경로 차단', () => {
  const sanitized = sanitizeDashboardText(
    '호스트 192.168.0.99 /home/alice/secret CANO=50123456-01 brokerId=998877 requestId=abc-123',
  );
  assert.equal(sanitized.includes('192.168.0.99'), false);
  assert.equal(sanitized.includes('/home/alice'), false);
  assert.equal(sanitized.includes('50123456-01'), false);
  assert.equal(sanitized.includes('998877'), false);
  assert.equal(sanitized.includes('abc-123'), false);

  const base = initialState();
  const sensitiveState = {
    ...base,
    cash: 9_111_222,
    positions: [{ code: '005930', qty: 15, average: 72_000 }],
    strategies: [
      {
        id: 'sec-st-1',
        name: '초비밀 삼성전자 스윙전략',
        code: '005930',
        fast: 5,
        slow: 20,
        qty: 5,
        active: true,
        lastSignal: 'buy' as const,
        lastTick: 2,
        environment: 'kis-paper' as const,
      },
    ],
    events: [
      {
        id: 'ev-sec',
        time: '2026-12-24T01:25:00.000Z',
        level: 'error' as const,
        title: '비밀경보 삼성전자 005930 50123456-01 단절',
        detail: '192.168.10.20 /Users/secret/app CANO=50123456-01',
        read: false,
        target: 'paper' as const,
        environment: 'kis-paper' as const,
      },
    ],
  };

  const graph = buildDashboardLensGraph(
    createSlice({
      state: sensitiveState,
      connection: {
        ...disconnectedConnection(),
        configured: true,
        connected: true,
        status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true },
        balance: {
          cash: 7_654_321,
          totalEquity: 12_345_678,
          positions: [{ code: '005930', name: '삼성전자', qty: 15, average: 72_000, price: 78_000 }],
        },
      },
      autopilot: makeAutopilot({ armed: true, phase: 'post_close_done', wsMode: 'idle' }),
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
    }),
    makeReadyAux(),
    { selectedNodeId: null, presentationMode: true },
  );

  const dump = JSON.stringify({ diagnosis: graph.diagnosis, overlays: graph.nodeOverlays });
  for (const forbidden of [
    '삼성전자',
    '005930',
    '초비밀',
    '비밀경보',
    '50123456-01',
    '192.168.10.20',
    '/Users/secret',
    '12,345,678',
    '7,654,321',
    '9,111,222',
    '345,678',
    '123,456',
    '2.88%',
    '실시간 감시 중',
  ]) {
    assert.equal(dump.includes(forbidden), false, `발표 모드에서 민감값(${forbidden}) 노출 금지`);
  }
  assert.equal(graph.diagnosis.kisAccount.totalReturnPctDisplay, '•••%');
  assert.equal(graph.diagnosis.kisAccount.dailyPnlDisplay, '••••');
  assert.equal(graph.diagnosis.demoAccount.equityDisplay, '••••');
  assert.equal(graph.diagnosis.alertCards[0]?.repeatBadge, '••회');
});

test('허용 GET 화이트리스트 및 정적 카탈로그 비식별화 스캔', async () => {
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
    await fetchOntologyAuxiliaryData(undefined, 'dashboard');
    assert.deepEqual([...requestedUrls].sort(), ['/api/kis/ledger', '/api/trading-settings']);
  } finally {
    globalThis.fetch = originalFetch;
  }

  const catalogPayload = JSON.stringify({
    decks: DASHBOARD_LENS_DECKS,
    ticks: DASHBOARD_LENS_X_AXIS_TICKS,
    nodes: DASHBOARD_LENS_NODES,
    links: DASHBOARD_LENS_LINKS,
    scenarios: DASHBOARD_SCENARIOS,
  });
  for (const re of [
    /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
    /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
    /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/,
    /\/home\/[a-z0-9_-]+/i,
    /\/Users\/[a-z0-9_-]+/i,
    /\bdev-orchestrator\b/i,
    /\bdev-reviewer\b/i,
    /\bdecision-arbiter\b/i,
    /\btwin-steward\b/i,
    /\bgon-orca-bots\b/i,
    /accountFingerprint|originalBrokerId/i,
  ]) {
    assert.equal(re.test(catalogPayload), false, `정적 카탈로그 비식별화 위반: ${re}`);
  }
});
