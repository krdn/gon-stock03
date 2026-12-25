import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  DAY_CYCLE_PHASES,
  KINETIC_SCENARIOS,
  ONTOLOGY_DECKS,
  ONTOLOGY_LINKS,
  ONTOLOGY_NODES,
  ONTOLOGY_NODE_MAP,
} from '../src/ontology/graphData.ts';
import {
  EXPLODE_MAX,
  EXPLODE_MIN,
  buildSatellitesForNode,
  computeBlastRadius,
  computeExplodedY,
  computeLinkVisibilityTier,
  computeNodePosition,
  computeShortestPath,
  resolveDayCycleState,
  resolveEdgePairIds,
  resolveKineticState,
} from '../src/ontology/graphEngine.ts';
import {
  createEmptyAuxiliaryData,
  deriveLiveTelemetry,
  parseAiAlphaSummarySafely,
  parseForwardPaperSummarySafely,
  parseLedgerCountsSafely,
  sanitizeOntologyText,
} from '../src/ontology/liveAdapter.ts';
import { ontologyScreenSpec, screens } from '../src/specs.ts';

test('핵심 그래프 빌더: 5층 데크·고유 노드·비겹침 좌표·척추 링크 수(20~32) 계약 충족', () => {
  assert.equal(screens.length, 15, '기존 screens 15개 불변 계약 유지');
  assert.equal(ontologyScreenSpec.id, 'ontology');
  assert.equal(ONTOLOGY_DECKS.length, 5);
  assert.ok(ONTOLOGY_NODES.length >= 24);

  // 고유 노드 ID 및 같은 층 내 좌표 비겹침 검증
  const idSet = new Set<string>();
  for (const node of ONTOLOGY_NODES) {
    assert.equal(idSet.has(node.id), false, `중복 노드 ID: ${node.id}`);
    idSet.add(node.id);
    assert.ok(node.route.startsWith('/'), `유효 라우트 필요: ${node.id}`);
    assert.ok(node.architectureModules.length >= 1, `아키텍처 모듈 필요: ${node.id}`);
  }

  for (let i = 0; i < ONTOLOGY_NODES.length; i++) {
    for (let j = i + 1; j < ONTOLOGY_NODES.length; j++) {
      const a = ONTOLOGY_NODES[i];
      const b = ONTOLOGY_NODES[j];
      if (a.layer !== b.layer) continue;
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      assert.ok(dist >= 2.8, `같은 층(${a.layer}) 노드 과밀 겹침: ${a.id} ↔ ${b.id} (${dist.toFixed(2)})`);
    }
  }

  // 모든 링크 양 끝점 실존 및 척추 링크 수 20~32 범위 검증
  for (const link of ONTOLOGY_LINKS) {
    assert.ok(ONTOLOGY_NODE_MAP.has(link.source), `미존재 source: ${link.source}`);
    assert.ok(ONTOLOGY_NODE_MAP.has(link.target), `미존재 target: ${link.target}`);
  }
  const backboneCount = ONTOLOGY_LINKS.filter(l => l.isBackbone).length;
  assert.ok(
    backboneCount >= 20 && backboneCount <= 32,
    `척추 링크 수는 20~32개여야 합니다 (실측: ${backboneCount})`,
  );
});

test('computeExplodedY: 1.0~2.2 단조 증가·층간 비겹침·범위 클램핑', () => {
  for (const factor of [0.5, EXPLODE_MIN, 1.4, 1.8, EXPLODE_MAX, 3.0]) {
    const yL1 = computeExplodedY('L1', factor);
    const yL2 = computeExplodedY('L2', factor);
    const yL3 = computeExplodedY('L3', factor);
    const yL4 = computeExplodedY('L4', factor);
    const yL5 = computeExplodedY('L5', factor);
    assert.ok(yL1 < yL2 && yL2 < yL3 && yL3 < yL4 && yL4 < yL5, `단조 순서 위반(factor=${factor})`);
    assert.ok(yL5 - yL4 >= 3.59, '최소 층간 간격 유지');
  }
  assert.equal(computeExplodedY('L5', 0.2), computeExplodedY('L5', EXPLODE_MIN));
  assert.equal(computeExplodedY('L5', 5.0), computeExplodedY('L5', EXPLODE_MAX));

  const sampleNode = ONTOLOGY_NODE_MAP.get('strategy-studio')!;
  const pos1 = computeNodePosition(sampleNode, 1.0);
  const pos2 = computeNodePosition(sampleNode, 2.0);
  assert.ok(pos2[1] > pos1[1], '층간 분해 증가 시 상층 노드 Y 좌표 상승');
});

test('computeLinkVisibilityTier: 3단계 Focus + Context 분류 정확성', () => {
  const backboneLink = ONTOLOGY_LINKS.find(l => l.isBackbone && l.source === 'strategy-studio')!;
  const contextLink = ONTOLOGY_LINKS.find(l => !l.isBackbone && l.source !== 'strategy-studio' && l.target !== 'strategy-studio')!;
  const emptySet = new Set<string>();

  // 미선택 기본 상태: backbone → backbone, 비척추 → context
  assert.equal(
    computeLinkVisibilityTier(backboneLink, { selectedNodeId: null, hoveredNodeId: null, activeLinkIds: emptySet }),
    'backbone',
  );
  assert.equal(
    computeLinkVisibilityTier(contextLink, { selectedNodeId: null, hoveredNodeId: null, activeLinkIds: emptySet }),
    'context',
  );

  // 노드 선택 시 1홉만 active, 나머지 context
  assert.equal(
    computeLinkVisibilityTier(backboneLink, { selectedNodeId: 'strategy-studio', hoveredNodeId: null, activeLinkIds: emptySet }),
    'active',
  );
  assert.equal(
    computeLinkVisibilityTier(contextLink, { selectedNodeId: 'strategy-studio', hoveredNodeId: null, activeLinkIds: emptySet }),
    'context',
  );

  // 4D 활성 링크 집합 우선 active
  assert.equal(
    computeLinkVisibilityTier(contextLink, { selectedNodeId: null, hoveredNodeId: null, activeLinkIds: new Set([contextLink.id]) }),
    'active',
  );
});

test('computeBlastRadius & computeShortestPath: 파급 확산·게이트 차단 및 최단 경로 검증', () => {
  const blast = computeBlastRadius('order-state-machine', ONTOLOGY_NODES, ONTOLOGY_LINKS, 3);
  assert.equal(blast.hopByNodeId['order-state-machine'], 0);
  assert.ok(blast.affectedNodeIds.includes('workspace-sqlite-wal'));
  assert.ok(blast.activeLinkIds.length >= 2);
  assert.ok(blast.interceptedGateIds.length >= 1, '운영 원장/IPC 경로에서 Hard Gate 차단이 탐지되어야 함');

  const sp = computeShortestPath('easy-strategies', 'gate-plane-l-lock', ONTOLOGY_NODES, ONTOLOGY_LINKS);
  assert.equal(sp.found, true);
  assert.equal(sp.nodeIds[0], 'easy-strategies');
  assert.equal(sp.nodeIds[sp.nodeIds.length - 1], 'gate-plane-l-lock');
  assert.equal(sp.hops, sp.linkIds.length);
  assert.ok(sp.hops >= 2 && sp.hops <= 5);

  const same = computeShortestPath('risk-guard-latch', 'risk-guard-latch', ONTOLOGY_NODES, ONTOLOGY_LINKS);
  assert.equal(same.found, true);
  assert.equal(same.hops, 0);

  const missing = computeShortestPath('non-existent', 'risk-guard-latch', ONTOLOGY_NODES, ONTOLOGY_LINKS);
  assert.equal(missing.found, false);

  // maxDepth 비유한 입력(NaN / Infinity) 가드 검증
  const nanBlast = computeBlastRadius('order-state-machine', ONTOLOGY_NODES, ONTOLOGY_LINKS, Number.NaN);
  assert.equal(nanBlast.maxDepth, 3);
  assert.equal(nanBlast.hopByNodeId['order-state-machine'], 0);
  assert.ok(nanBlast.affectedNodeIds.includes('workspace-sqlite-wal'));

  const infBlast = computeBlastRadius('order-state-machine', ONTOLOGY_NODES, ONTOLOGY_LINKS, Number.POSITIVE_INFINITY);
  assert.equal(infBlast.maxDepth, 3);
  assert.ok(infBlast.affectedNodeIds.length >= 2);
});

test('4종 Kinetic 시나리오 impactedEdgePairs·단계 링크 및 6단계 Day Cycle 링크 100% 실링크 일치', () => {
  assert.equal(KINETIC_SCENARIOS.length, 4);
  for (const scenario of KINETIC_SCENARIOS) {
    const resolvedAll = resolveEdgePairIds(scenario.impactedEdgePairs, ONTOLOGY_LINKS);
    assert.equal(
      resolvedAll.length,
      scenario.impactedEdgePairs.length,
      `시나리오 ${scenario.id}의 impactedEdgePairs 중 미존재 링크가 있습니다.`,
    );
    for (const stage of scenario.stages) {
      const stageResolved = resolveEdgePairIds(stage.activeEdgePairs, ONTOLOGY_LINKS);
      assert.equal(
        stageResolved.length,
        stage.activeEdgePairs.length,
        `시나리오 ${scenario.id} stage ${stage.stageIndex}의 activeEdgePairs 중 미존재 링크가 있습니다.`,
      );
      assert.ok(stage.callouts.length >= 1);
    }
    const mid = resolveKineticState(scenario.id, 60);
    assert.equal(mid.stageIndex, 2);
    assert.ok(mid.activeLinkIds.length >= 1);
  }

  assert.equal(DAY_CYCLE_PHASES.length, 6);
  for (const phase of DAY_CYCLE_PHASES) {
    const resolved = resolveEdgePairIds(phase.activeEdgePairs, ONTOLOGY_LINKS);
    assert.equal(
      resolved.length,
      phase.activeEdgePairs.length,
      `하루 장 타임라인 ${phase.id}의 activeEdgePairs 중 미존재 링크가 있습니다.`,
    );
  }
  assert.equal(resolveDayCycleState(5).phase.timeLabel, '08:40');
  assert.equal(resolveDayCycleState(95).phase.timeLabel, '17:00~18:15');
});

test('liveAdapter: 민감 ID 0건 차단, 프레젠테이션 마스킹 및 이중 위성 생성 검증', () => {
  const fakeHash = 'a'.repeat(64);
  const rawLedgerPayload = {
    orders: [
      {
        status: 'unknown',
        requestId: 'req-secret-9999',
        brokerId: 'BRK-88887777',
        originalBrokerId: 'OBRK-77776666',
        accountFingerprint: fakeHash,
        organization: '06010',
      },
      { status: 'filled', requestId: 'req-2', brokerId: 'BRK-2' },
      { status: 'sending', requestId: 'req-3' },
    ],
  };

  const counts = parseLedgerCountsSafely(rawLedgerPayload);
  assert.equal(counts.available, true);
  assert.equal(counts.total, 3);
  assert.equal(counts.unknown, 1);
  assert.equal(counts.filled, 1);
  assert.equal(counts.sending, 1);
  const ledgerJson = JSON.stringify(counts);
  assert.equal(ledgerJson.includes('req-secret-9999'), false);
  assert.equal(ledgerJson.includes('BRK-88887777'), false);
  assert.equal(ledgerJson.includes('OBRK-77776666'), false);
  assert.equal(ledgerJson.includes(fakeHash), false);

  const aiAlpha = parseAiAlphaSummarySafely({
    available: true,
    shadowOnly: true,
    holdoutSealed: true,
    asOfDate: '2026-12-24',
    scores: [{ code: '005930' }, { code: '069500' }],
    regimeProbs: { trend: 0.72, range: 0.28 },
  });
  assert.equal(aiAlpha.scoreCount, 2);
  assert.equal(aiAlpha.shadowOnly, true);

  const fp = parseForwardPaperSummarySafely({
    initialized: true,
    hashChainValid: true,
    entries: [{ status: 'CORP_ACTION_PENDING' }, { status: 'OK' }],
  });
  assert.equal(fp.corpActionPendingCount, 1);
  assert.equal(fp.observedDays, 2);

  // 민감 필드가 섞인 확장 상태 생성
  const stateWithSensitive = {
    ...initialState(),
    positions: [{ code: '005930', qty: 12, average: 71500 }],
    executionBuyHalt: {
      locked: true,
      reason: '미확인 체결 이상',
      tradeDate: '2026-12-25',
      brokerId: 'SENSITIVE-BROKER-1234',
      requestId: 'SENSITIVE-REQ-5678',
      lockedAt: '2026-12-25T01:00:00Z',
    },
    foreignOrders: [
      {
        id: 'fo-1',
        accountFingerprint: fakeHash,
        brokerId: 'FOREIGN-BRK-9999',
        originalBrokerId: 'FOREIGN-ORIG-0000',
      },
    ],
  };

  const aux = { ...createEmptyAuxiliaryData(), ledger: counts, aiAlpha, forwardPaper: fp };
  const baseSlice = {
    state: stateWithSensitive,
    status: { ...emptyStatus('demo'), phase: 'ready' as const, complete: true },
    connection: disconnectedConnection(),
    paperRisk: { day: '2026-12-25', baselineEquity: 10_000_000, unresolvedCount: 1, orders: null },
    available: true,
    executionBuyHaltLocked: true,
    foreignOrderBuyBlocked: true,
  };

  // 일반 모드에서도 민감 식별자 0건
  const normalTelemetry = deriveLiveTelemetry(baseSlice, aux, false);
  const normalSerialized = JSON.stringify(normalTelemetry);
  for (const forbidden of ['SENSITIVE-BROKER-1234', 'SENSITIVE-REQ-5678', 'FOREIGN-BRK-9999', 'FOREIGN-ORIG-0000', fakeHash]) {
    assert.equal(normalSerialized.includes(forbidden), false, `민감 식별자 누출 금지: ${forbidden}`);
  }
  assert.notEqual(normalTelemetry.cashDisplay, '••••');

  // 프레젠테이션 모드: 금액·수량·개별 보유 종목명·집계 건수·환경 표시 완전 마스킹 (M2)
  const maskedTelemetry = deriveLiveTelemetry(baseSlice, aux, true);
  assert.equal(maskedTelemetry.cashDisplay, '••••');
  assert.equal(maskedTelemetry.equityDisplay, '••••');
  assert.equal(maskedTelemetry.settlementCashDisplay, '••••');
  assert.equal(maskedTelemetry.nextDayCashDisplay, '••••');
  assert.equal(maskedTelemetry.pnlDisplay, '••••');
  assert.equal(maskedTelemetry.activePlaneLabel, '활성 평면 비공개');
  assert.equal(maskedTelemetry.nodeOverlays['portfolio-account'].statusBadge, '보유 ••종목');
  assert.equal(maskedTelemetry.nodeOverlays['easy-strategies'].statusBadge, '활성 ••/••');
  assert.equal(maskedTelemetry.nodeOverlays['autopilot-engine'].statusBadge, '자율 상태 비공개');
  assert.equal(
    maskedTelemetry.nodeOverlays['autopilot-engine'].metrics.find(m => m.label === '구독 종목')?.value,
    '•• / ••',
  );
  assert.equal(maskedTelemetry.nodeOverlays['order-state-machine'].statusBadge, '불명/전송 ••건');
  assert.equal(
    maskedTelemetry.nodeOverlays['order-state-machine'].metrics.find(m => m.label === 'DEMO 주문')?.value,
    '••건',
  );
  assert.equal(
    maskedTelemetry.nodeOverlays['order-state-machine'].metrics.find(m => m.label === 'KIS 체결/접수')?.value,
    '•• / ••건',
  );
  assert.equal(maskedTelemetry.nodeOverlays['kis-4lane-ipc'].statusBadge, '환경 비공개');
  assert.equal(maskedTelemetry.liveSatellitesByNodeId['order-state-machine'][0].sublabel, '••건');

  const portfolioNode = ONTOLOGY_NODE_MAP.get('portfolio-account')!;
  const liveSats = buildSatellitesForNode(portfolioNode, 'live', maskedTelemetry);
  assert.ok(liveSats.length >= 1);
  assert.equal(liveSats[0].label, '보유 종목 #1');
  assert.equal(liveSats[0].sublabel, '••주');
  assert.equal(liveSats[0].detail.includes('삼성전자'), false);
  assert.equal(liveSats[0].detail.includes('71,500'), false);

  // 프레젠테이션 모드: 전략 위성 이름·ID·환경·시그널 마스킹 및 일반 모드 표기 일관성 검증
  const easyStrategyNode = ONTOLOGY_NODE_MAP.get('easy-strategies')!;
  const normalStratSats = buildSatellitesForNode(easyStrategyNode, 'live', normalTelemetry);
  assert.ok(normalStratSats.length >= 1);
  assert.equal(normalStratSats[0].label, '추세를 따라가는 5·20');
  assert.ok(normalStratSats[0].detail.includes('최근 시그널: 관망'));

  const maskedStratSats = buildSatellitesForNode(easyStrategyNode, 'live', maskedTelemetry);
  assert.ok(maskedStratSats.length >= 1);
  assert.equal(maskedStratSats[0].label, '전략 #1');
  assert.equal(maskedStratSats[0].id.includes('ma-01'), false);
  assert.equal(maskedStratSats[0].label.includes('추세를 따라가는'), false);
  assert.ok(maskedStratSats[0].sublabel.includes('환경 비공개'));
  assert.equal(maskedStratSats[0].sublabel.includes('DEMO'), false);
  assert.equal(maskedStratSats[0].sublabel.includes('KIS 모의'), false);
  assert.equal(maskedStratSats[0].detail.includes('hold'), false);
  assert.ok(maskedStratSats[0].detail.includes('최근 시그널: ••'));
  assert.ok(maskedStratSats[0].detail.includes('••주'));

  const archSats = buildSatellitesForNode(portfolioNode, 'architecture', maskedTelemetry);
  assert.equal(archSats.length, portfolioNode.architectureModules.length);
  assert.equal(archSats[0].mode, 'architecture');

  // sanitizeOntologyText 방어 검증 (192.168, 172.16~31, /home/, /Users/ 포함)
  assert.equal(sanitizeOntologyText('호스트 192.168.0.5 경로 /home/tester/app 계좌 50123456-01').includes('192.168'), false);
  assert.equal(sanitizeOntologyText('경로 /home/tester/app').includes('/home/'), false);
  assert.equal(sanitizeOntologyText('내부망 172.16.0.10 및 172.31.255.1').includes('172.16'), false);
  assert.equal(sanitizeOntologyText('내부망 172.16.0.10 및 172.31.255.1').includes('172.31'), false);
  assert.ok(sanitizeOntologyText('공개망 172.32.1.1 유지').includes('172.32.1.1'));
  assert.equal(sanitizeOntologyText('로컬 경로 /Users/developer/work/app').includes('/Users/'), false);
});

test('비식별화 스캔: 온톨로지 정적 그래프·명세에 사설 IP·로컬 경로·내부 봇명 0건', () => {
  const payload = JSON.stringify({
    decks: ONTOLOGY_DECKS,
    nodes: ONTOLOGY_NODES,
    links: ONTOLOGY_LINKS,
    dayCycle: DAY_CYCLE_PHASES,
    kinetic: KINETIC_SCENARIOS,
    spec: ontologyScreenSpec,
  });

  const forbiddenRegexes = [
    /\b192\.168\.\d{1,3}\.\d{1,3}\b/,
    /\/home\/[a-z0-9_-]+/i,
    /\bdev-orchestrator\b/i,
    /\borca\b/i,
    /\bagy\b/i,
    /accountFingerprint|originalBrokerId/i,
  ];
  for (const re of forbiddenRegexes) {
    assert.equal(re.test(payload), false, `비식별화 위반 패턴 발견: ${re}`);
  }
});
