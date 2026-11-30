import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import type { ConnectionState, DataStatus, KisQuote, PaperRiskSnapshot, State } from '../shared/model.ts';
import type { MasterDataSnapshot } from '../shared/market-data.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  computeMasterOverview,
  computePageQuoteQuality,
  formatServerFileStamp,
  getValidServerNow,
  sortPageRowsByQuote,
  type MarketRow,
  type QuoteState,
} from '../src/pages/market-explorer-helpers.ts';
import {
  WATCHLIST_DIAGNOSTIC_EXCLUDED_CATEGORIES,
  buildWatchlistAccountContext,
  buildWatchlistDiagnosticMarkdown,
  buildWatchlistDiagnosticPayload,
  buildWatchlistHudCards,
  buildWatchlistPulseItems,
  canRestoreRemovedWatchlistRow,
  computeHoldingGap,
  computeWatchlistRadar,
  countActiveWatchlistControls,
  filterAndSortWatchlistRows,
  formatWatchlistCodeList,
  searchQuickAddCandidates,
} from '../src/pages/watchlist-helpers.ts';

function sampleMaster(at = '2026-11-29T01:02:03.000Z'): MasterDataSnapshot {
  return {
    instruments: [
      { code: '00088K', isin: 'KR700088K010', name: '한화우', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '금융' },
      { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기전자' },
      { code: '000660', isin: 'KR7000660001', name: 'SK하이닉스', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기전자' },
      { code: '035420', isin: 'KR7035420009', name: 'NAVER', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '서비스' },
      { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF' },
      { code: '247540', isin: 'KR7247540008', name: '에코프로비엠', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', sector: '전기전자', tradingHalted: true },
      { code: '395400', isin: 'KR7395400001', name: 'SK리츠', exchange: 'KOSPI', kind: 'stock', group: 'RT', liquidation: true },
    ],
    removed: [
      { code: '999999', isin: 'KR7999999000', name: '이전 종목', exchange: 'KOSPI', kind: 'stock', group: 'ST', removedAt: '2026-11-14T00:00:00.000Z' },
    ],
    sources: [
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        phase: 'ready',
        observedAt: at,
        lastSuccessAt: at,
        error: null,
        sha256: 'a'.repeat(64),
        count: 6,
      },
      {
        exchange: 'KOSDAQ',
        source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip',
        phase: 'ready',
        observedAt: at,
        lastSuccessAt: at,
        error: null,
        sha256: 'b'.repeat(64),
        count: 1,
      },
    ],
  };
}

function sampleQuote(code: string, overrides: Partial<KisQuote> = {}): KisQuote {
  return {
    code,
    price: 70_000,
    change: 1.5,
    upper: 91_000,
    lower: 49_000,
    tickSize: 100,
    stopped: false,
    volume: 100_000,
    sector: '전기전자',
    liquidation: false,
    receivedAt: '2026-11-29T01:02:00.000Z',
    ...overrides,
  };
}

test('computeHoldingGap은 평단 괴리(%)·추정 미실현 손익을 계산하고 -0.00%/-0원·경계값을 정규화한다', () => {
  const gain = computeHoldingGap(77_000, { qty: 10, average: 70_000 });
  assert.equal(gain.valid, true);
  assert.equal(gain.gapPctFormatted.text, '+10.00%');
  assert.equal(gain.gapPctFormatted.tone, 'up');
  assert.equal(gain.estimatedPnl, 70_000);
  assert.equal(gain.estimatedPnlText, '+70,000원');
  assert.match(gain.disclaimer, /미실현 추정치/);
  assert.match(gain.disclaimer, /수수료/);

  const loss = computeHoldingGap(63_000, { qty: 5, average: 70_000 });
  assert.equal(loss.valid, true);
  assert.equal(loss.gapPctFormatted.text, '-10.00%');
  assert.equal(loss.gapPctFormatted.tone, 'down');
  assert.equal(loss.estimatedPnl, -35_000);
  assert.equal(loss.estimatedPnlText, '-35,000원');

  // 극소 음수 -0.00% / -0원 정규화
  const tinyNeg = computeHoldingGap(99_999.9, { qty: 1, average: 100_000 });
  assert.equal(tinyNeg.valid, true);
  assert.equal(tinyNeg.gapPctFormatted.text, '0.00%');
  assert.equal(tinyNeg.gapPctFormatted.tone, '');
  assert.equal(tinyNeg.estimatedPnlText, '0원');
  assert.equal(Object.is(tinyNeg.estimatedPnl, 0), true);

  // 시세 미수신·무효 가격·무효 포지션
  for (const badPrice of [null, undefined, 0, -500, Number.NaN]) {
    const res = computeHoldingGap(badPrice, { qty: 3, average: 50_000 });
    assert.equal(res.valid, false);
    assert.equal(res.gapPct, null);
    assert.equal(res.estimatedPnl, null);
    assert.equal(res.gapPctFormatted.text, '시세 미수신');
  }
  assert.equal(computeHoldingGap(70_000, undefined).valid, false);
  assert.equal(computeHoldingGap(70_000, { qty: 0, average: 70_000 }).valid, false);
  assert.equal(computeHoldingGap(70_000, { qty: 5, average: 0 }).valid, false);

  // 소수점 평균 매입가(예: 66500.5) 평단 괴리율·추정 손익 계산 정확성 검증
  const fractional = computeHoldingGap(70_000, { qty: 3, average: 66_500.5 });
  assert.equal(fractional.valid, true);
  assert.equal(fractional.gapPctFormatted.text, '+5.26%');
  assert.equal(fractional.gapPctFormatted.tone, 'up');
  assert.equal(fractional.estimatedPnl, 10_499); // Math.round((70000 - 66500.5) * 3) = Math.round(10498.5) = 10499
  assert.equal(fractional.estimatedPnlText, '+10,499원');
});

test('canRestoreRemovedWatchlistRow는 removed·unverified(state.instruments 유무)·활성 종목별 복구 가능 여부를 판정한다', () => {
  const master = sampleMaster();
  const stateInstruments = [{ code: '005930' }, { code: '069500' }];

  // undefined -> false
  assert.equal(canRestoreRemovedWatchlistRow(undefined, stateInstruments), false);

  // 마스터 제외(removed) -> state.instruments 포함 여부와 무관하게 재등록 차단(false)
  assert.equal(canRestoreRemovedWatchlistRow(master.removed[0], stateInstruments), false);
  assert.equal(canRestoreRemovedWatchlistRow({ ...master.removed[0], code: '005930' }, stateInstruments), false);

  // 마스터 미확인(unverified) -> state.instruments 미포함 시 false, 포함 시 true
  assert.equal(
    canRestoreRemovedWatchlistRow({ code: '888888', name: '888888', unverified: true }, stateInstruments),
    false,
  );
  assert.equal(
    canRestoreRemovedWatchlistRow({ code: '005930', name: '삼성전자', unverified: true }, stateInstruments),
    true,
  );

  // 활성 마스터 종목 -> true
  assert.equal(canRestoreRemovedWatchlistRow(master.instruments[1], stateInstruments), true);
  assert.equal(canRestoreRemovedWatchlistRow(master.instruments[0], []), true);
});

test('filterAndSortWatchlistRows는 quotes 무의존 다차원 필터·정렬을 수행하고 sortPageRowsByQuote는 현재 페이지만 정렬한다', () => {
  const master = sampleMaster();
  const savedRows: MarketRow[] = [
    ...master.instruments,
    master.removed[0],
    { code: '888888', name: '미확인 종목', unverified: true },
  ];
  const beforeCodes = savedRows.map(r => r.code);

  const state = initialState();
  state.positions = [{ code: '005930', qty: 10, average: 68_000 }];
  state.strategies = [
    { ...state.strategies[0], id: 's1', code: '035420', active: true },
  ];
  state.journal = [
    { id: 'j1', date: '2026-11-28', code: '005930', text: '절대 노출 금지 일지 본문' },
    { id: 'j2', date: '2026-11-29', code: '005930', text: '최근 메모 본문' },
  ];
  const paperRisk: PaperRiskSnapshot = {
    day: '2026-11-29',
    baselineEquity: 10_000_000,
    unresolvedCount: 1,
    orders: {
      observedAt: '2026-11-29T01:02:03.000Z',
      rows: [
        { code: '069500', side: 'buy', price: 35_000, remaining: 4, cancelled: false },
        { code: '000660', side: 'sell', price: 180_000, remaining: 2, cancelled: true }, // 취소됨 제외
        { code: '035420', side: 'buy', price: 200_000, remaining: 0, cancelled: false }, // 잔량 0 제외
      ],
    },
  };
  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, observedAt: '2026-11-29T01:02:03.000Z', lastSuccessAt: '2026-11-29T01:02:03.000Z', pages: 1 },
    balance: { cash: 1_000_000, totalEquity: 2_000_000, positions: [{ code: '035420', name: 'NAVER', qty: 2, average: 200_000, price: 210_000 }] },
  };
  const ctx = buildWatchlistAccountContext(true, true, state, connection, paperRisk, beforeCodes);

  assert.deepEqual(ctx.journalSummary.get('005930'), { count: 2, latestDate: '2026-11-29' });
  assert.deepEqual(ctx.kisOpenOrderSummary.get('069500'), { count: 1, buyCount: 1, sellCount: 0, remainingQty: 4 });
  assert.equal(ctx.kisOpenOrderSummary.has('000660'), false);
  assert.equal(ctx.kisOpenOrderSummary.has('035420'), false);

  // 각 focusFilter 검증
  const run = (focusFilter: Parameters<typeof filterAndSortWatchlistRows>[1]['focusFilter']) =>
    filterAndSortWatchlistRows(savedRows, {
      market: '전체',
      query: '',
      focusFilter,
      groupFilter: 'all',
      sectorFilter: 'all',
      sortBy: 'default',
    }, ctx).map(r => r.code);

  assert.deepEqual(run('held'), ['005930', '035420']);
  assert.deepEqual(run('unheld'), ['00088K', '000660', '069500', '247540', '395400']);
  assert.deepEqual(run('strategy'), ['035420']);
  assert.deepEqual(run('journal'), ['005930']);
  assert.deepEqual(run('open-order'), ['069500']);
  assert.deepEqual(run('halted'), ['247540']);
  assert.deepEqual(run('liquidation'), ['395400']);
  assert.deepEqual(run('removed'), ['999999']);
  assert.deepEqual(run('unverified'), ['888888']);
  assert.deepEqual(run('alphanumeric'), ['00088K']);
  assert.deepEqual(run('caution'), ['00088K', '247540', '395400', '999999', '888888']);

  // 시세 정렬 선택 시 전체 filtered는 저장 순서 불변(되먹임 차단)
  for (const quoteSort of ['change-desc', 'change-asc', 'volume-desc'] as const) {
    const kept = filterAndSortWatchlistRows(savedRows, {
      market: '전체',
      query: '',
      focusFilter: 'all',
      groupFilter: 'all',
      sectorFilter: 'all',
      sortBy: quoteSort,
    }, ctx);
    assert.deepEqual(kept.map(r => r.code), beforeCodes);
  }

  // context-first 정렬: 보유+일지(005930: 9), 보유+전략(035420: 10) > 미체결(069500: 4)
  const ctxFirst = filterAndSortWatchlistRows(savedRows, {
    market: '전체',
    query: '',
    focusFilter: 'all',
    groupFilter: 'all',
    sectorFilter: 'all',
    sortBy: 'context-first',
  }, ctx);
  assert.deepEqual(ctxFirst.slice(0, 3).map(r => r.code), ['035420', '005930', '069500']);

  // sortPageRowsByQuote 순수성 & 무변이
  const pageSlice = savedRows.slice(0, 4);
  const quotes: Record<string, QuoteState> = {
    '00088K': { quote: sampleQuote('00088K', { change: -0.001, volume: 100 }) },
    '005930': { quote: sampleQuote('005930', { change: 4.2, volume: 500 }) },
    '000660': { quote: sampleQuote('000660', { change: -2.1, volume: 900 }) },
  };
  assert.deepEqual(sortPageRowsByQuote(pageSlice, 'change-desc', quotes).map(r => r.code), ['005930', '00088K', '000660', '035420']);
  assert.deepEqual(sortPageRowsByQuote(pageSlice, 'volume-desc', quotes).map(r => r.code), ['000660', '005930', '00088K', '035420']);
  assert.deepEqual(savedRows.map(r => r.code), beforeCodes);

  assert.equal(countActiveWatchlistControls({ focusFilter: 'held', groupFilter: 'ST', sectorFilter: '전기전자', sortBy: 'change-desc' }), 4);
});

test('searchQuickAddCandidates는 메모리 검색 최대 8건·정확 코드 우선·제외/이미등록 표시를 수행한다', () => {
  const master = sampleMaster();
  assert.deepEqual(searchQuickAddCandidates(master, '   ', new Set(['005930'])), []);

  const exact = searchQuickAddCandidates(master, '005930', new Set(['005930']));
  assert.equal(exact.length, 1);
  assert.equal(exact[0].row.code, '005930');
  assert.equal(exact[0].alreadySaved, true);
  assert.equal(exact[0].removed, false);

  const removedHit = searchQuickAddCandidates(master, '999999', new Set());
  assert.equal(removedHit.length, 1);
  assert.equal(removedHit[0].removed, true);

  const sectorHits = searchQuickAddCandidates(master, '전기전자', new Set(), 2);
  assert.equal(sectorHits.length, 2);
  assert.equal(sectorHits.every(c => !c.removed), true);
});

test('최초 연결 전(!serverConfirmed)·오프라인(!available)·KIS !isCurrent 및 마스터 vs 수신 시세 경계를 분리한다', () => {
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const fixedMs = Date.parse(fixedIso);
  const master = sampleMaster(fixedIso);
  const state = initialState();
  state.watchlist = ['005930', '000660', '035420', '069500']; // 프리뷰 4종목
  state.positions = [{ code: '005930', qty: 1, average: 70_000 }];

  const staleConn: ConnectionState = {
    ...disconnectedConnection(true),
    connected: false,
    status: { ...emptyStatus('kis-paper'), phase: 'stale', complete: false, observedAt: fixedIso, lastSuccessAt: fixedIso, pages: 1 },
    balance: { cash: 100_000, totalEquity: 200_000, positions: [{ code: '035420', name: 'NAVER', qty: 2, average: 200_000, price: 210_000 }] },
  };

  // 1) 최초 연결 전(!serverConfirmed): 프리뷰 4종목 집계·코드 복사·펄스 0건
  const preCtx = buildWatchlistAccountContext(false, false, state, staleConn, undefined, state.watchlist);
  const preRadar = computeWatchlistRadar(master.instruments.slice(0, 4), {}, preCtx);
  assert.equal(preRadar.serverConfirmed, false);
  assert.equal(preRadar.totalSaved, null);
  assert.deepEqual(preRadar.sectors, []);
  assert.equal(formatWatchlistCodeList(state.watchlist, false), '');
  assert.deepEqual(buildWatchlistPulseItems(master.instruments.slice(0, 4), {}, fixedMs, preCtx), []);

  const preHud = buildWatchlistHudCards({
    serverConfirmed: false,
    available: false,
    loadingMaster: false,
    masterError: false,
    validServerNow: fixedMs,
    visible: true,
    master: computeMasterOverview(master, fixedMs),
    pageQuality: computePageQuoteQuality([], {}, fixedMs),
    radar: preRadar,
    context: preCtx,
  });
  assert.equal(preHud[0].value, '저장 목록 미확인');
  assert.equal(preHud[3].value, '미확인');
  assert.equal(preHud.some(c => c.value.includes('4개') || c.sub.includes('4개')), false);

  // 2) 연결됨 + KIS stale-previous + 마스터 주의 vs 수신 시세 정지 분리 + 섹터 편중 경보
  const rows: MarketRow[] = [
    master.instruments[1], // 005930 전기전자 (DEMO 보유)
    master.instruments[2], // 000660 전기전자 (시세 stopped=true, 마스터 정상)
    master.instruments[3], // 035420 서비스 (KIS 이전 보유)
    master.instruments[5], // 247540 전기전자 (마스터 tradingHalted=true)
  ];
  const quotes: Record<string, QuoteState> = {
    '005930': { quote: sampleQuote('005930', { change: -0.001, receivedAt: fixedIso }) },
    '000660': { quote: sampleQuote('000660', { change: -2.4, stopped: true, receivedAt: fixedIso }) },
    '035420': { quote: sampleQuote('035420', { change: 3.1, receivedAt: fixedIso }) },
  };
  const liveCtx = buildWatchlistAccountContext(true, true, state, staleConn, undefined, rows.map(r => r.code));
  const radar = computeWatchlistRadar(rows, quotes, liveCtx);
  assert.equal(radar.caution.masterHalted, 1); // 마스터 기준 247540만 1건
  assert.equal(radar.caution.quoteHalted, 1);  // 수신 시세 기준 000660만 1건
  assert.equal(radar.caution.heldCurrent, 1);  // DEMO 005930만 최신
  assert.equal(radar.caution.heldKisStale, 1); // KIS 이전 035420 분리
  assert.equal(radar.concentration.level, 'concentrated'); // 전기전자 3/4 = 75%
  assert.equal(radar.concentration.topSector, '전기전자');
  assert.equal(radar.concentration.topSectorSharePct, 75);

  const hud = buildWatchlistHudCards({
    serverConfirmed: true,
    available: true,
    loadingMaster: false,
    masterError: false,
    validServerNow: fixedMs,
    visible: true,
    master: computeMasterOverview(master, fixedMs),
    pageQuality: computePageQuoteQuality(rows, quotes, fixedMs),
    radar,
    context: liveCtx,
  });
  assert.match(hud[2].sub, /마스터 주의 1/);
  assert.match(hud[2].sub, /시세 정지\/정리 1/);
  assert.match(hud[3].value, /최신 보유 1 \(KIS 이전 1\)/);

  const pulse = buildWatchlistPulseItems(rows, quotes, fixedMs, liveCtx);
  assert.equal(pulse[0].changeFormatted.text, '0.00%'); // -0.001 정규화
  assert.equal(pulse[1].quoteCaution, true);
  assert.equal(pulse[1].masterCaution, false);
  assert.equal(pulse[2].isKisStaleHeld, true);
  assert.equal(pulse[3].masterCaution, true);
  assert.equal(pulse[3].quoteCaution, false);

  // 3) 연결 후 오프라인(!available, serverConfirmed=true): 저장 목록은 보존하되 계좌·전략·일지 미확인 분리
  const offlineCtx = buildWatchlistAccountContext(false, true, state, staleConn, undefined, rows.map(r => r.code));
  const offlineRadar = computeWatchlistRadar(rows, quotes, offlineCtx);
  assert.equal(offlineRadar.totalSaved, 4);
  assert.equal(offlineRadar.caution.held, null);
  assert.equal(offlineRadar.caution.strategy, null);
  assert.equal(offlineRadar.caution.journal, null);
  assert.equal(offlineRadar.caution.openOrder, null);
});

test('관심종목 로컬 진단 백업(JSON·Markdown)과 코드 목록은 비밀값·계좌번호·주문번호·일지 본문·오류 원문·검색 원문 0바이트와 undated를 보장한다', () => {
  const SECRET = 'CANARY_WL_SECRET_9911';
  const TOKEN = 'BEARER_CANARY_TOKEN_5544';
  const ACCOUNT_NO = '50123456-01';
  const BROKER_ID = '9876543210';
  const REQUEST_ID = 'REQ-WL-CANARY-8822';
  const JOURNAL_TEXT = 'PRIVATE_JOURNAL_MEMO_DO_NOT_EXPORT_3322';
  const RAW_QUOTE_ERROR = 'RAW_UPSTREAM_KIS_ERR_7744';
  const RAW_MASTER_ERROR = 'RAW_MASTER_TLS_ERR_6633';
  const RAW_SEARCH = 'SEARCH_QUERY_CANARY_1199';

  const fixedIso = '2026-11-29T01:02:03.000Z';
  const fixedMs = Date.parse(fixedIso);
  const master = sampleMaster(fixedIso);
  master.sources[0].error = `${RAW_MASTER_ERROR} ${SECRET}`;
  master.sources[1].sha256 = `${TOKEN}_${ACCOUNT_NO}`;
  master.sources[1].source = `https://evil.example/${SECRET}`;

  const state: State = initialState();
  state.journal = [
    { id: 'j1', date: '2026-11-29', code: '005930', text: `${JOURNAL_TEXT} ${SECRET} ${ACCOUNT_NO}` },
  ];
  state.orders = [
    { id: 'o1', code: '005930', side: 'buy', qty: 1, price: 70_000, status: 'pending', createdAt: fixedIso, source: SECRET, fee: 0, requestId: REQUEST_ID },
  ];
  state.strategies = [
    { ...state.strategies[0], code: '005930', name: `전략_${SECRET}`, evaluations: [{ event: 'e1', at: fixedIso, revision: 1, signal: 'buy', status: 'blocked', reason: `${RAW_QUOTE_ERROR} ${BROKER_ID}`, requestId: REQUEST_ID, brokerId: BROKER_ID }] },
  ];
  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: false,
    message: `${SECRET} ${TOKEN} ${ACCOUNT_NO}`,
    failure: { kind: 'upstream', message: `${RAW_QUOTE_ERROR} ${SECRET}` },
    status: { ...emptyStatus('kis-paper'), phase: 'partial', complete: false, observedAt: fixedIso, lastSuccessAt: fixedIso, error: `${RAW_QUOTE_ERROR} ${ACCOUNT_NO}`, pages: 1 },
    balance: { cash: 100_000, totalEquity: 200_000, positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 70_000, price: 75_000 }] },
  };
  const status: DataStatus = { ...emptyStatus('demo'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso };
  const rawWatchlist = ['005930', '00088K', `BAD_${SECRET}`, '005930'];
  const quotes: Record<string, QuoteState> = {
    '005930': { quote: sampleQuote('005930', { receivedAt: fixedIso }), error: `호출 한도 초과 ${RAW_QUOTE_ERROR} ${TOKEN}` },
    '00088K': { error: `${RAW_QUOTE_ERROR} ${SECRET} ${ACCOUNT_NO}` },
  };

  const rows: MarketRow[] = [master.instruments[1], master.instruments[0]];
  const ctx = buildWatchlistAccountContext(true, true, state, connection, undefined, rawWatchlist);
  const overview = computeMasterOverview(master, fixedMs);
  const pageQuality = computePageQuoteQuality(rows, quotes, fixedMs);
  const radar = computeWatchlistRadar(rows, quotes, ctx);

  const codeList = formatWatchlistCodeList(rawWatchlist, true);
  assert.equal(codeList, '005930, 00088K');

  const payload = buildWatchlistDiagnosticPayload({
    serverConfirmed: true,
    available: true,
    hasObservedSnapshot: true,
    validServerNow: fixedMs,
    status,
    loadingMaster: false,
    masterError: true,
    watchlist: rawWatchlist,
    master: overview,
    pageQuality,
    radar,
    context: ctx,
    marketFilter: '전체',
    focusFilter: 'all',
    groupFilter: `BAD_${SECRET}`,
    sectorFilter: `섹터_${SECRET}`,
    searchQuery: `${RAW_SEARCH} ${SECRET}`,
    sortBy: 'default',
    filteredCount: rows.length,
    currentPage: 0,
    lastPage: 0,
    visible: true,
    reading: false,
  });

  assert.equal(payload.schema, 'gon-stock03.watchlist-diagnostic.v1');
  assert.equal(payload.securityBoundary.whitelistOnly, true);
  assert.equal(payload.securityBoundary.oneWayExportOnly, true);
  assert.deepEqual(payload.securityBoundary.excludedCategories, [...WATCHLIST_DIAGNOSTIC_EXCLUDED_CATEGORIES]);
  assert.equal(payload.currentView.groupFilter, 'custom');
  assert.deepEqual(payload.watchlist.codes, ['005930', '00088K']);
  assert.equal(payload.accounts.journalLinkedInWatchlistCount, 1);

  const jsonText = JSON.stringify(payload, null, 2);
  const mdText = buildWatchlistDiagnosticMarkdown(payload);
  const canaries = [SECRET, TOKEN, ACCOUNT_NO, BROKER_ID, REQUEST_ID, JOURNAL_TEXT, RAW_QUOTE_ERROR, RAW_MASTER_ERROR, RAW_SEARCH];

  for (const out of [codeList, jsonText, mdText]) {
    for (const canary of canaries) {
      assert.equal(out.includes(canary), false, `카나리(${canary})가 출력에 포함되지 않아야 함`);
    }
  }
  assert.match(mdText, /\[이전 전체 성공값 · 최신 아님, 기준 2026-11-29 10:02:03 KST\]/);

  // 단조 시계 가드 무효 + 최초 연결 전 -> undated / unobserved / savedCount null
  assert.equal(getValidServerNow(NaN), null);
  assert.equal(formatServerFileStamp(null), 'undated');
  const prePayload = buildWatchlistDiagnosticPayload({
    serverConfirmed: false,
    available: false,
    hasObservedSnapshot: false,
    validServerNow: null,
    status: { ...status, phase: 'disconnected' },
    loadingMaster: false,
    masterError: false,
    watchlist: ['005930', '00088K'],
    master: computeMasterOverview(master, null),
    pageQuality: computePageQuoteQuality([], {}, null),
    radar: computeWatchlistRadar([], {}, buildWatchlistAccountContext(false, false, state, connection, undefined, [])),
    context: buildWatchlistAccountContext(false, false, state, connection, undefined, []),
    marketFilter: '전체',
    focusFilter: 'all',
    groupFilter: 'all',
    sectorFilter: 'all',
    searchQuery: '',
    sortBy: 'default',
    filteredCount: 0,
    currentPage: 0,
    lastPage: 0,
    visible: true,
    reading: false,
  });
  assert.equal(prePayload.snapshotState, 'unobserved');
  assert.equal(prePayload.clockValid, false);
  assert.equal(prePayload.exportedAtKst, '기준 시각 미확인');
  assert.equal(prePayload.watchlist.savedCount, null);
  assert.deepEqual(prePayload.watchlist.codes, []);
  assert.equal(prePayload.accounts.localStatusPhase, 'unknown');
  assert.equal(prePayload.accounts.kis, null);
  const preMd = buildWatchlistDiagnosticMarkdown(prePayload);
  assert.match(preMd, /관심종목 저장 현황: 미확인/);
  assert.match(preMd, /생성 기준 시각 \(KST\): 기준 시각 미확인/);
});
