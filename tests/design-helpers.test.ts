import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import type { ConnectionState, DataStatus, PaperRiskSnapshot, State } from '../shared/model.ts';
import type { RealtimeStatus } from '../shared/realtime.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import { screens, type ScreenSpec } from '../src/specs.ts';
import {
  DESIGN_DIAGNOSTIC_EXCLUDED_CATEGORIES,
  DESIGN_HELP_TABS,
  DESIGN_SCREEN_CATALOG,
  MAX_VALID_SERVER_NOW_MS,
  ORDER_STEP_COMPARISONS,
  RECENT_MILESTONES,
  SCREEN_V2_META,
  SECURITY_INVARIANTS,
  TOTAL_API_CONTRACT_COUNT,
  buildArchitectureLayerStatuses,
  buildDesignDiagnosticMarkdown,
  buildDesignDiagnosticPayload,
  buildDesignHudCards,
  buildDesignScreenCatalog,
  buildFlowRiskContext,
  buildScreenRuntimeContext,
  evaluateDesignKisFreshness,
  filterApiContractRows,
  filterDesignScreens,
  formatServerFileStamp,
  formatServerNowKst,
  getDesignScreenCatalogEntry,
  getValidServerNow,
  type ApiContractRow,
  type DesignRuntimeInput,
} from '../src/pages/design-helpers.ts';

function sampleConnection(
  phase: DataStatus['phase'],
  opts: {
    connected?: boolean;
    complete?: boolean;
    withBalance?: boolean;
    lastSuccessAt?: string | null;
    error?: string | null;
  } = {},
): ConnectionState {
  const base = disconnectedConnection();
  const at = opts.lastSuccessAt !== undefined ? opts.lastSuccessAt : '2026-11-30T01:02:03.000Z';
  const withBalance = opts.withBalance ?? false;
  return {
    ...base,
    configured: true,
    connected: opts.connected ?? (phase === 'ready'),
    message: 'sample-connection-message',
    balance: withBalance
      ? {
        cash: 10_000_000,
        totalEquity: 12_000_000,
        positions: [{ code: '005930', name: '삼성전자', qty: 10, average: 70_000, price: 75_000 }],
      }
      : undefined,
    status: {
      ...base.status,
      phase,
      complete: opts.complete ?? (phase === 'ready'),
      observedAt: at,
      lastSuccessAt: at,
      pages: withBalance ? 1 : 0,
      error: opts.error ?? null,
    },
    injection: { phase: 'present', missing: [] },
    authentication: {
      phase: phase === 'ready' ? 'ready' : 'unverified',
      lastSuccessAt: at,
      validUntil: at,
      retryAt: null,
      failure: null,
    },
  };
}

function sampleRuntimeInput(overrides: Partial<DesignRuntimeInput> = {}): DesignRuntimeInput {
  const fixedIso = '2026-11-30T01:02:03.000Z';
  const fixedMs = Date.parse(fixedIso);
  const available = overrides.available ?? true;
  const state: State = overrides.state ?? initialState();
  const status: DataStatus = overrides.status ?? {
    ...emptyStatus('demo'),
    phase: available ? 'ready' : 'disconnected',
    complete: available,
    observedAt: available ? fixedIso : null,
    lastSuccessAt: available ? fixedIso : null,
  };
  return {
    available,
    validServerNow: overrides.validServerNow !== undefined ? overrides.validServerNow : fixedMs,
    state,
    status,
    connection: overrides.connection ?? disconnectedConnection(),
    realtime: overrides.realtime,
    paperRisk: overrides.paperRisk,
  };
}

test('getValidServerNow 및 KST 포맷터는 정상값·4자리 연도 상한·무효값을 엄격히 가드한다', () => {
  const validMs = Date.parse('2026-11-30T01:02:03.000Z');
  assert.equal(getValidServerNow(validMs), validMs);
  assert.equal(formatServerNowKst(validMs), '2026-11-30 10:02:03 KST');
  assert.equal(formatServerFileStamp(validMs), '20261130-100203');

  // 9999-12-31 23:59:59.999 KST 상한 통과, +1ms 차단
  assert.equal(getValidServerNow(MAX_VALID_SERVER_NOW_MS), MAX_VALID_SERVER_NOW_MS);
  assert.equal(formatServerFileStamp(MAX_VALID_SERVER_NOW_MS), '99991231-235959');
  assert.equal(getValidServerNow(MAX_VALID_SERVER_NOW_MS + 1), null);
  assert.equal(formatServerFileStamp(MAX_VALID_SERVER_NOW_MS + 1), 'undated');

  for (const invalid of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '2026-11-30']) {
    assert.equal(getValidServerNow(invalid), null);
    assert.equal(formatServerNowKst(invalid), '기준 시각 미확인');
    assert.equal(formatServerFileStamp(invalid), 'undated');
  }
});

test('16화면 통합 카탈로그·도움말 탭·보안 불변식·주문 비교·마일스톤 무결성을 검증한다', () => {
  assert.equal(DESIGN_SCREEN_CATALOG.length, 16);
  const ids = new Set(DESIGN_SCREEN_CATALOG.map(s => s.id));
  assert.equal(ids.size, 16);
  assert.equal(ids.has('trading-settings'), true);
  assert.equal(ids.has('design'), true);

  for (const item of DESIGN_SCREEN_CATALOG) {
    assert.ok(item.title.length > 0);
    assert.ok(item.path.startsWith('/'));
    assert.ok(item.v2Prs.length > 0, `${item.id} v2Prs missing`);
    assert.ok(item.helpComponent.endsWith('.tsx'), `${item.id} helpComponent invalid`);
    assert.ok(item.api.length > 0, `${item.id} api missing`);
    assert.ok(item.feedbackIssue > 0, `${item.id} feedbackIssue missing`);
  }

  assert.deepEqual(getDesignScreenCatalogEntry('dashboard')?.v2Prs, [284, 298]);
  assert.deepEqual(getDesignScreenCatalogEntry('market')?.v2Prs, [289, 298]);
  assert.deepEqual(getDesignScreenCatalogEntry('watchlist')?.v2Prs, [296, 298]);
  assert.deepEqual(getDesignScreenCatalogEntry('trading-settings')?.v2Prs, [277, 282]);
  assert.deepEqual(getDesignScreenCatalogEntry('design')?.v2Prs, [300]);

  // portfolio·settings는 POST /api/kis/check 호출 시 로컬 상태·이벤트 저장이 발생하므로 explicit-write로 분류
  for (const id of ['portfolio', 'settings'] as const) {
    const entry = getDesignScreenCatalogEntry(id);
    assert.equal(entry?.safetyBoundary, 'explicit-write');
    assert.match(entry?.safetyNote ?? '', /POST \/api\/kis\/check/);
    assert.match(entry?.safetyNote ?? '', /로컬 연결 상태·이벤트 저장/);
  }
  assert.equal(DESIGN_HELP_TABS.length, 4);
  assert.equal(SECURITY_INVARIANTS.length, 5);
  assert.equal(ORDER_STEP_COMPARISONS.length, 5);
  assert.equal(RECENT_MILESTONES.length, 4);
  assert.ok(TOTAL_API_CONTRACT_COUNT >= 16);
});

test('실제 screens 15개 전원이 SCREEN_V2_META에 누락 0건으로 등록되어 있다', () => {
  assert.equal(screens.length, 15);
  const missingIds = screens
    .filter(s => !Object.hasOwn(SCREEN_V2_META, s.id))
    .map(s => s.id);
  assert.deepEqual(missingIds, []);

  const extraIds = Object.keys(SCREEN_V2_META).filter(id => !screens.some(s => s.id === id));
  assert.deepEqual(extraIds, []);
});

test('buildDesignScreenCatalog는 SCREEN_V2_META 미등록 화면을 fail-closed(explicit-write)로 분류한다', () => {
  const makeFakeSpec = (id: string, title: string): ScreenSpec => ({
    id,
    title,
    group: '운영',
    subtitle: '미등록 테스트 화면',
    purpose: '안전 경계 미등록 시 fail-closed 분류 검증',
    actions: ['조회'],
    data: ['상태'],
    failure: ['오류 처리'],
    acceptance: ['안전 경계 기본값 확인'],
    api: ['GET /api/state'],
    phase: '검증',
    work: {
      issue: 999,
      stage: '04 주문·위험',
      current: '테스트',
      boundary: '테스트 경계',
      evidence: 'src/pages/Design.tsx',
    },
  });

  const catalog = buildDesignScreenCatalog([
    makeFakeSpec('unregistered-lab', '미등록 실험실'),
    makeFakeSpec('toString', '프로토타입 키 방어'),
  ]);

  assert.equal(catalog.length, 3);
  for (const id of ['unregistered-lab', 'toString']) {
    const entry = catalog.find(item => item.id === id);
    assert.ok(entry, `${id} entry missing`);
    assert.equal(entry.safetyBoundary, 'explicit-write');
    assert.equal(entry.safetyBoundaryLabel, '명시적 쓰기');
    assert.match(entry.safetyNote, /메타데이터 미등록 화면/);
    assert.match(entry.safetyNote, /명시적 쓰기/);
    assert.deepEqual(entry.v2Prs, []);
    assert.equal(entry.helpComponent, '');
    assert.equal(entry.feedbackIssue, 0);
  }
  assert.equal(catalog[2].id, 'trading-settings');
});

test('evaluateDesignKisFreshness는 6분기(ready/stale/loading/error/partial/none)와 오프라인(unknown)을 정확히 구분한다', () => {
  // 오프라인 -> unknown / 미확인
  const offline = evaluateDesignKisFreshness(false, sampleConnection('ready', { withBalance: true }));
  assert.equal(offline.available, false);
  assert.equal(offline.freshness, 'unknown');
  assert.equal(offline.phase, 'unknown');
  assert.equal(offline.phaseLabel, '미확인');
  assert.equal(offline.isCurrent, false);

  // 1. ready (최신 전체 성공)
  const ready = evaluateDesignKisFreshness(true, sampleConnection('ready', { connected: true, complete: true, withBalance: true }));
  assert.equal(ready.freshness, 'ready');
  assert.equal(ready.isCurrent, true);
  assert.equal(ready.note, '최신 전체 성공');

  // 2. stale (이전 잔고 보유 -> 이전 전체 성공값 · 최신 아님)
  const stale = evaluateDesignKisFreshness(true, sampleConnection('stale', { connected: false, complete: false, withBalance: true }));
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.isCurrent, false);
  assert.match(stale.note, /이전 전체 성공값 · 최신 아님/);

  // 3. loading
  const loading = evaluateDesignKisFreshness(true, sampleConnection('loading', { connected: false, complete: false, withBalance: true }));
  assert.equal(loading.freshness, 'loading');
  assert.equal(loading.isCurrent, false);
  assert.match(loading.note, /이전 전체 성공값 · 최신 아님/);

  // 4. error
  const err = evaluateDesignKisFreshness(true, sampleConnection('error', { connected: false, complete: false, withBalance: true }));
  assert.equal(err.freshness, 'error');
  assert.equal(err.isCurrent, false);
  assert.match(err.note, /이전 전체 성공값 · 최신 아님/);

  // 5. partial
  const partial = evaluateDesignKisFreshness(true, sampleConnection('partial', { connected: false, complete: false, withBalance: true }));
  assert.equal(partial.freshness, 'partial');
  assert.equal(partial.isCurrent, false);
  assert.match(partial.note, /이전 전체 성공값 · 최신 아님/);

  // 6. none (미연결 · 잔고 없음)
  const none = evaluateDesignKisFreshness(true, sampleConnection('disconnected', { connected: false, complete: false, withBalance: false, lastSuccessAt: null }));
  assert.equal(none.freshness, 'none');
  assert.equal(none.isCurrent, false);
  assert.equal(none.hasBalance, false);
  assert.match(none.note, /미연결/);
});

test('filterDesignScreens 및 filterApiContractRows는 검색어·그룹·단계·안전 경계 조건을 정확히 결합한다', () => {
  const all = filterDesignScreens({ query: '', group: 'all', stage: 'all', boundary: 'all' });
  assert.equal(all.length, 16);

  const readOnly = filterDesignScreens({ query: '', group: 'all', stage: 'all', boundary: 'read-only' });
  assert.deepEqual(readOnly.map(item => item.id), ['data', 'design']);
  assert.equal(readOnly.every(item => item.safetyBoundary === 'read-only'), true);

  const explicitWrite = filterDesignScreens({ query: '', group: 'all', stage: 'all', boundary: 'explicit-write' });
  assert.equal(explicitWrite.length, 14);
  assert.equal(explicitWrite.some(item => item.id === 'portfolio'), true);
  assert.equal(explicitWrite.some(item => item.id === 'settings'), true);

  const tradingSettings = filterDesignScreens({ query: '/settings/trading', group: '운영', stage: '04 주문·위험', boundary: 'explicit-write' });
  assert.equal(tradingSettings.length, 1);
  assert.equal(tradingSettings[0].id, 'trading-settings');

  const kisStage = filterDesignScreens({ query: 'VTTC8434R', group: 'all', stage: 'all', boundary: 'all' });
  assert.ok(kisStage.some(item => item.id === 'portfolio'));
  assert.ok(kisStage.some(item => item.id === 'settings'));

  const apiRows: ApiContractRow[] = DESIGN_SCREEN_CATALOG.map(item => ({
    id: item.id,
    specId: item.specId,
    title: item.title,
    group: item.group,
    api: item.api,
    acceptanceFirst: item.acceptanceFirst,
    safetyBoundaryLabel: item.safetyBoundaryLabel,
  }));
  const filteredApis = filterApiContractRows(apiRows, 'inquire-balance', '매매');
  assert.equal(filteredApis.length, 1);
  assert.equal(filteredApis[0].id, 'portfolio');
});

test('HUD·화면 상세·계층 상태·주문 한도 요약은 오프라인(!available) 시 미확인으로 정직 분리한다', () => {
  const offlineInput = sampleRuntimeInput({ available: false });
  const offlineHud = buildDesignHudCards(offlineInput);
  assert.equal(offlineHud.length, 4);
  assert.equal(offlineHud[1].value, '미확인');
  assert.match(offlineHud[1].sub, /미확인/);

  const offlineScreenCtx = buildScreenRuntimeContext('portfolio', offlineInput);
  assert.equal(offlineScreenCtx.available, false);
  assert.equal(offlineScreenCtx.statusLabel, '미확인');
  assert.match(offlineScreenCtx.summary, /미확인/);

  const offlineLayers = buildArchitectureLayerStatuses(offlineInput);
  assert.equal(offlineLayers.length, 4);
  assert.equal(offlineLayers[1].badge, '미확인');
  assert.equal(offlineLayers[2].badge, '미확인');
  assert.equal(offlineLayers[3].badge, '미확인');

  const offlineRisk = buildFlowRiskContext(offlineInput);
  assert.equal(offlineRisk.available, false);
  assert.equal(offlineRisk.halted, null);
  assert.equal(offlineRisk.maxOrderText, '미확인');
  assert.equal(offlineRisk.unresolvedText, '미확인');

  // 온라인 + KIS 부분실패(이전 잔고 있음) + 긴급정지 켜짐
  const state = initialState();
  state.risk.halted = true;
  const partialInput = sampleRuntimeInput({
    available: true,
    state,
    connection: sampleConnection('partial', { connected: false, complete: false, withBalance: true }),
    paperRisk: { day: '20261130', baselineEquity: 10_000_000, unresolvedCount: 2, orders: null },
  });
  const partialHud = buildDesignHudCards(partialInput);
  assert.equal(partialHud[1].tone, 'danger');
  assert.match(partialHud[1].value, /긴급정지 켜짐/);
  assert.match(partialHud[1].sub, /이전 전체 성공값 · 최신 아님/);
  assert.match(partialHud[2].sub, /읽기 전용 2화면 · 명시적 쓰기 14화면/);
  assert.match(partialHud[3].sub, /#25 종결\(2026-11-20 · 부분체결 직후 잔량 취소 미관측 1건 예외\)/);
  assert.match(partialHud[3].sub, /#197\(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용\) 장중 운용 수용 대기/);
  assert.doesNotMatch(partialHud[3].sub, /#25·#197 대기/);

  const portfolioCtx = buildScreenRuntimeContext('portfolio', partialInput);
  assert.match(portfolioCtx.kisNote ?? '', /이전 전체 성공값 · 최신 아님/);

  const liveRisk = buildFlowRiskContext(partialInput);
  assert.equal(liveRisk.halted, true);
  assert.equal(liveRisk.unresolvedText, '2건');
});

test('로컬 진단 백업(JSON·Markdown)은 비밀값·토큰·계좌번호·주문번호·자유 오류 원문·검색어를 0바이트 제외한다', () => {
  const canaries = [
    'CANARY_APP_SECRET_999',
    'CANARY_ACCESS_TOKEN_XYZ',
    'CANARY_CANO_50123456',
    'CANARY_BROKER_ID_777',
    'CANARY_REQUEST_ID_888',
    'CANARY_RAW_STATUS_ERROR',
    'CANARY_RAW_CONN_ERROR',
    'CANARY_RAW_AUTH_FAIL',
    'CANARY_RAW_RT_ERROR',
    'CANARY_JOURNAL_SECRET_MEMO',
    'CANARY_SECRET_SEARCH_QUERY',
    'CANARY_API_SEARCH_SECRET',
  ];

  const state = initialState();
  state.orders.push({
    id: 'CANARY_BROKER_ID_777',
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 70_000,
    status: 'pending',
    createdAt: '2026-11-30T01:00:00.000Z',
    source: 'manual',
    fee: 11,
    requestId: 'CANARY_REQUEST_ID_888',
  });
  state.journal.push({
    id: 'j-canary',
    date: '2026-11-30',
    code: '005930',
    text: 'CANARY_JOURNAL_SECRET_MEMO CANARY_APP_SECRET_999',
  });

  const status: DataStatus = {
    ...emptyStatus('demo'),
    phase: 'ready',
    complete: true,
    observedAt: '2026-11-30T01:02:03.000Z',
    lastSuccessAt: '2026-11-30T01:02:03.000Z',
    error: 'CANARY_RAW_STATUS_ERROR',
  };

  const connection = sampleConnection('partial', {
    connected: false,
    complete: false,
    withBalance: true,
    error: 'CANARY_RAW_CONN_ERROR CANARY_CANO_50123456',
  });
  connection.message = 'CANARY_ACCESS_TOKEN_XYZ';
  connection.failure = { kind: 'network', message: 'CANARY_RAW_CONN_ERROR' };
  connection.authentication.failure = { kind: 'expired', message: 'CANARY_RAW_AUTH_FAIL' };

  const realtime: RealtimeStatus = {
    phase: 'error',
    required: true,
    ordersAllowed: false,
    message: 'CANARY_RAW_RT_ERROR',
    code: '005930',
    lastQuoteAt: null,
    lastNoticeAt: null,
    reconciledAt: null,
    price: null,
    fresh: false,
  };

  const paperRisk: PaperRiskSnapshot = {
    day: '20261130',
    baselineEquity: 10_000_000,
    unresolvedCount: 1,
    orders: null,
  };

  const payload = buildDesignDiagnosticPayload({
    available: true,
    validServerNow: Date.parse('2026-11-30T01:02:03.000Z'),
    state,
    status,
    connection,
    realtime,
    paperRisk,
    tab: 'overview',
    selectedScreenId: 'design',
    screenSearchQuery: 'CANARY_SECRET_SEARCH_QUERY',
    screenGroupFilter: 'all',
    screenStageFilter: 'all',
    screenBoundaryFilter: 'all',
    filteredScreenCount: 16,
    apiSearchQuery: 'CANARY_API_SEARCH_SECRET',
    apiGroupFilter: 'all',
    filteredApiCount: 16,
  });

  assert.equal(payload.schema, 'gon-stock03.design-diagnostic.v1');
  assert.equal(payload.coverage.readOnlyScreens, 2);
  assert.equal(payload.coverage.explicitWriteScreens, 14);
  assert.equal(payload.securityBoundary.whitelistOnly, true);
  assert.deepEqual(payload.securityBoundary.excludedCategories, [...DESIGN_DIAGNOSTIC_EXCLUDED_CATEGORIES]);
  assert.equal(payload.runtime.kis.isCurrent, false);
  assert.equal(payload.runtime.kis.freshness, 'partial');
  assert.equal(payload.activeView.screenSearchActive, true);
  assert.equal(payload.activeView.apiSearchActive, true);

  const jsonText = JSON.stringify(payload);
  const mdText = buildDesignDiagnosticMarkdown(payload);
  assert.match(mdText, /이전 전체 성공값 · 최신 아님/);
  assert.match(mdText, /읽기 전용 2화면 · 명시적 쓰기 14화면/);
  assert.match(mdText, /#25 종결\(2026-11-20 · 부분체결 직후 잔량 취소 미관측 1건 예외\)/);
  assert.match(mdText, /#197\(장전 포트폴리오 운용 계획·승인 기반 KIS 모의 운용\) 장중 운용 수용 대기/);
  assert.doesNotMatch(mdText, /#25·#197/);

  for (const canary of canaries) {
    assert.equal(jsonText.includes(canary), false, `JSON leaked canary: ${canary}`);
    assert.equal(mdText.includes(canary), false, `Markdown leaked canary: ${canary}`);
  }

  // 오프라인 + 무효 serverNow 백업 검증
  const offlinePayload = buildDesignDiagnosticPayload({
    available: false,
    validServerNow: null,
    state,
    status,
    connection,
    realtime,
    paperRisk,
    tab: 'bad-tab',
    selectedScreenId: 'bad-screen',
    screenSearchQuery: '',
    screenGroupFilter: 'bad-group',
    screenStageFilter: 'bad-stage',
    screenBoundaryFilter: 'all',
    filteredScreenCount: 0,
    apiSearchQuery: '',
    apiGroupFilter: 'bad-group',
    filteredApiCount: 0,
  });
  assert.equal(offlinePayload.exportedAtKst, '기준 시각 미확인');
  assert.equal(offlinePayload.clockValid, false);
  assert.equal(offlinePayload.runtime.localStatusPhase, 'unknown');
  assert.equal(offlinePayload.runtime.halted, null);
  assert.equal(offlinePayload.runtime.kis.freshness, 'unknown');
  assert.equal(offlinePayload.activeView.tab, 'overview');
  assert.equal(offlinePayload.activeView.selectedScreenId, null);
  const offlineMd = buildDesignDiagnosticMarkdown(offlinePayload);
  assert.match(offlineMd, /오프라인 \(미확인\)/);
  assert.match(offlineMd, /기준 시각 미확인/);
});
