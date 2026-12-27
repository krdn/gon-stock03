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
  deriveDashboardLiveDiagnosis,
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
          }
        }
      }
    }
  }
  assert.equal(testedCount, 9 * 4 * 2 * 2);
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

test('반복 경보 인과 압축기: ×23 소켓 단절·×4 불명 주문 압축 및 실경보 0건 시 더미 날조 금지', () => {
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

  const diag = deriveDashboardLiveDiagnosis(
    createSlice({ state: { ...base, events } }),
    makeReadyAux(),
    false,
  );
  assert.equal(diag.totalImportantEventCount, 27);
  assert.equal(diag.alertCards.length, 2);
  // error 우선 정렬
  assert.equal(diag.alertCards[0].level, 'error');
  assert.equal(diag.alertCards[0].repeatBadge, '×4');
  assert.ok(diag.alertCards[0].autoDefenseResult.includes('executionBuyHalt'));
  assert.equal(diag.alertCards[0].actionHref, '/paper#paper-ledger');

  assert.equal(diag.alertCards[1].level, 'warning');
  assert.equal(diag.alertCards[1].repeatBadge, '×23');
  assert.ok(diag.alertCards[1].autoDefenseResult.includes('REST'));
  assert.equal(diag.alertCards[1].actionHref, '/paper#paper-realtime');

  // 실경보 0건: 임의 더미 경보 날조 0건
  const cleanDiag = deriveDashboardLiveDiagnosis(
    createSlice({ state: { ...base, events: [] } }),
    makeReadyAux(),
    false,
  );
  assert.equal(cleanDiag.alertCards.length, 0);
  assert.equal(cleanDiag.totalImportantEventCount, 0);
  assert.ok(cleanDiag.alertSummaryBadge.includes('0건'));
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
