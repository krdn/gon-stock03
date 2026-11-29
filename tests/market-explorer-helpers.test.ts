import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState } from '../shared/fixtures.ts';
import type { ConnectionState, DataStatus, KisQuote, State } from '../shared/model.ts';
import type { MasterDataSnapshot } from '../shared/market-data.ts';
import { disconnectedConnection, emptyStatus } from '../shared/status.ts';
import {
  DIAGNOSTIC_EXCLUDED_CATEGORIES,
  MAX_VALID_SERVER_NOW_MS,
  buildAccountCodeContext,
  buildMarketDiagnosticMarkdown,
  buildMarketDiagnosticPayload,
  buildMarketHudCards,
  classifyQuoteError,
  collectStrategyCodeCounts,
  computeDailyPriceBand,
  computeMarketRadar,
  computeMasterOverview,
  computePageQuoteQuality,
  countActiveAdvancedControls,
  evaluateKisBalanceFreshness,
  filterAndSortMarketRows,
  formatSecurityGroup,
  formatServerFileStamp,
  formatServerNowKst,
  formatSignedPct,
  getValidServerNow,
  normalizeSignedZero,
  sanitizeGroupFilter,
  sanitizeSha256Prefix,
  sortPageRowsByQuote,
  type MarketRow,
  type QuoteState,
} from '../src/pages/market-explorer-helpers.ts';

function sampleMaster(at = '2026-11-29T01:02:03.000Z'): MasterDataSnapshot {
  return {
    instruments: [
      { code: '00088K', isin: 'KR700088K010', name: '한화우', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '금융' },
      { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기전자' },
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
        count: 5,
      },
      {
        exchange: 'KOSDAQ',
        source: 'https://example.test/master',
        phase: 'ready',
        observedAt: at,
        lastSuccessAt: at,
        error: null,
        sha256: 'fixture',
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

test('getValidServerNow·formatServerNowKst·formatServerFileStamp는 경계값·무효값·10000년 상한 초과를 차단한다', () => {
  const validMs = Date.parse('2026-11-29T01:02:03.000Z');
  assert.equal(getValidServerNow(validMs), validMs);
  assert.equal(formatServerNowKst(validMs), '2026-11-29 10:02:03 KST');
  assert.equal(formatServerFileStamp(validMs), '20261129-100203');

  const maxKst = Date.UTC(9999, 11, 31, 14, 59, 59, 999);
  assert.equal(MAX_VALID_SERVER_NOW_MS, maxKst);
  assert.equal(getValidServerNow(maxKst), maxKst);
  assert.equal(formatServerFileStamp(maxKst), '99991231-235959');

  assert.equal(getValidServerNow(MAX_VALID_SERVER_NOW_MS + 1), null);
  assert.equal(formatServerNowKst(MAX_VALID_SERVER_NOW_MS + 1), '기준 시각 미확인');
  assert.equal(formatServerFileStamp(MAX_VALID_SERVER_NOW_MS + 1), 'undated');

  const year10000 = Date.UTC(10000, 0, 1);
  assert.equal(getValidServerNow(year10000), null);
  assert.equal(formatServerNowKst(year10000), '기준 시각 미확인');
  assert.equal(formatServerFileStamp(year10000), 'undated');

  for (const bad of [0, -1, -5000, NaN, Infinity, -Infinity, null, undefined, '2026-11-29T00:00:00Z']) {
    assert.equal(getValidServerNow(bad), null);
    assert.equal(formatServerNowKst(bad), '기준 시각 미확인');
    assert.equal(formatServerFileStamp(bad), 'undated');
  }
});

test('filterAndSortMarketRows는 quotes 무의존 다차원 필터·비시세 정렬을 수행하고 sortPageRowsByQuote는 현재 페이지만 정렬한다', () => {
  const master = sampleMaster();
  const rows: MarketRow[] = [...master.instruments, ...master.removed];
  const beforeCodes = rows.map(r => r.code);

  const state = initialState();
  state.positions = [{ code: '005930', qty: 10, average: 68_000 }];
  state.strategies = [
    { ...state.strategies[0], id: 's1', code: '035420', active: true },
    {
      ...state.strategies[0],
      id: 's-port',
      code: '069500',
      active: false,
      rule: { kind: 'dual_momentum', assets: ['069500', '005930'], safeAsset: '395400', lookbackDays: 60, rebalanceDays: 20 },
    },
  ];
  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, observedAt: '2026-11-29T01:02:03.000Z', lastSuccessAt: '2026-11-29T01:02:03.000Z', pages: 1 },
    balance: { cash: 1_000_000, totalEquity: 2_000_000, positions: [{ code: '035420', name: 'NAVER', qty: 2, average: 200_000, price: 210_000 }] },
  };
  const ctx = buildAccountCodeContext(true, state, connection, ['069500', '00088K']);

  // 다종목 자산배분 전략(portfolioCodes) 포함 집계 확인
  const stratCounts = collectStrategyCodeCounts(state.strategies);
  assert.deepEqual(stratCounts.get('035420'), { total: 1, active: 1 });
  assert.deepEqual(stratCounts.get('069500'), { total: 1, active: 0 });
  assert.deepEqual(stratCounts.get('005930'), { total: 1, active: 0 });
  assert.deepEqual(stratCounts.get('395400'), { total: 1, active: 0 });

  // ISIN 검색
  const isinHit = filterAndSortMarketRows(rows, { market: '전체', query: 'KR7035420', statusFilter: 'all', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx);
  assert.deepEqual(isinHit.map(r => r.code), ['035420']);

  // KRX 마스터 섹터 검색
  const sectorSearch = filterAndSortMarketRows(rows, { market: '전체', query: '전기전자', statusFilter: 'all', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx);
  assert.deepEqual(sectorSearch.map(r => r.code), ['005930', '247540']);

  // 상태 필터: 거래정지 / 정리매매 / 마스터 제외 / 영문 코드 / 보유종목 / 전략 연결
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'halted', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['247540'],
  );
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'liquidation', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['395400'],
  );
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'removed', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['999999'],
  );
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'alphanumeric', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['00088K'],
  );
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'held', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['005930', '035420'],
  );
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'strategy', groupFilter: 'all', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['005930', '035420', '069500', '395400'],
  );

  // 증권그룹 & 섹터 필터
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'all', groupFilter: 'RT', sectorFilter: 'all', sortBy: 'default' }, ctx).map(r => r.code),
    ['395400'],
  );
  assert.deepEqual(
    filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'all', groupFilter: 'all', sectorFilter: '금융', sortBy: 'default' }, ctx).map(r => r.code),
    ['00088K'],
  );

  // 시세 정렬 선택 시 전체 filtered는 안정적인 마스터 순서를 그대로 유지(되먹임 루프 차단)
  for (const quoteSort of ['change-desc', 'change-asc', 'volume-desc'] as const) {
    const kept = filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'all', groupFilter: 'all', sectorFilter: 'all', sortBy: quoteSort }, ctx);
    assert.deepEqual(kept.map(r => r.code), beforeCodes);
  }

  // 관심·보유 우선 정렬: 보유+전략(5점) > 관심+전략(3점) > 관심(2점) > 전략(1점) > 나머지(0점)
  const ctxFirst = filterAndSortMarketRows(rows, { market: '전체', query: '', statusFilter: 'all', groupFilter: 'all', sectorFilter: 'all', sortBy: 'context-first' }, ctx);
  assert.deepEqual(ctxFirst.slice(0, 4).map(r => r.code), ['005930', '035420', '069500', '00088K']);

  // sortPageRowsByQuote: 현재 페이지 표시 행만 정렬, 수신 우선, removed/unverified 후순위, 원본 무변이
  const pageSample: MarketRow[] = [
    ...master.instruments.slice(0, 4),
    master.removed[0],
    { code: '888888', name: '미확인 종목', unverified: true },
  ];
  const pageBefore = pageSample.map(r => r.code);
  const quotes: Record<string, QuoteState> = {
    '005930': { quote: sampleQuote('005930', { change: 2.5, volume: 500_000 }) },
    '035420': { quote: sampleQuote('035420', { change: -1.8, volume: 900_000 }) },
    '069500': { quote: sampleQuote('069500', { change: 0.4, volume: 200_000 }) },
    '999999': { quote: sampleQuote('999999', { change: 99.9, volume: 9_999_999 }) }, // removed는 시세 무시
  };

  assert.deepEqual(
    sortPageRowsByQuote(pageSample, 'default', quotes).map(r => r.code),
    pageBefore,
  );
  assert.deepEqual(
    sortPageRowsByQuote(pageSample, 'name-asc', quotes).map(r => r.code),
    pageBefore,
  );
  assert.deepEqual(
    sortPageRowsByQuote(pageSample, 'change-desc', quotes).map(r => r.code),
    ['005930', '069500', '035420', '00088K', '999999', '888888'],
  );
  assert.deepEqual(
    sortPageRowsByQuote(pageSample, 'change-asc', quotes).map(r => r.code),
    ['035420', '069500', '005930', '00088K', '999999', '888888'],
  );
  assert.deepEqual(
    sortPageRowsByQuote(pageSample, 'volume-desc', quotes).map(r => r.code),
    ['035420', '005930', '069500', '00088K', '999999', '888888'],
  );
  assert.deepEqual(pageSample.map(r => r.code), pageBefore);

  // 활성 고급 필터 수 & 증권그룹 한글 라벨
  assert.equal(countActiveAdvancedControls({ statusFilter: 'halted', groupFilter: 'ST', sectorFilter: 'all', sortBy: 'change-desc' }), 3);
  assert.equal(formatSecurityGroup('ST'), 'ST · 주권');
  assert.equal(formatSecurityGroup('EF'), 'EF · ETF');
  assert.equal(formatSecurityGroup('RT'), 'RT · 리츠');
  assert.equal(formatSecurityGroup(undefined), '미확인');

  // 원본 배열 무변이 확인
  assert.deepEqual(rows.map(r => r.code), beforeCodes);
});

test('normalizeSignedZero·computeDailyPriceBand는 극소 음수 -0.00% 방지와 price<=0·NaN 경계를 안전하게 처리한다', () => {
  // normalizeSignedZero: -0 / -0.001 / -0.0049 -> +0, -0.005 -> 유지, 비유한 -> 0
  assert.equal(Object.is(normalizeSignedZero(-0), 0), true);
  assert.equal(Object.is(normalizeSignedZero(-0.001), 0), true);
  assert.equal(Object.is(normalizeSignedZero(-0.0049), 0), true);
  assert.equal(normalizeSignedZero(-0.005), -0.005);
  assert.equal(normalizeSignedZero(-1.25), -1.25);
  assert.equal(Object.is(normalizeSignedZero(NaN), 0), true);
  assert.equal(Object.is(normalizeSignedZero(Infinity), 0), true);

  assert.equal(formatSignedPct(-0.004).text, '0.00%');
  assert.equal(formatSignedPct(-0.004).tone, '');
  assert.equal(formatSignedPct(0.004).text, '0.00%');

  const missing = computeDailyPriceBand(undefined);
  assert.equal(missing.valid, false);
  assert.equal(missing.positionPct, null);
  assert.equal(missing.tickSizeText, '미제공');
  assert.equal(missing.estimatedTurnoverText, '미제공');

  const mid = computeDailyPriceBand(sampleQuote('005930', { price: 70_000, lower: 49_000, upper: 91_000, tickSize: 100, volume: 123_456 }));
  assert.equal(mid.valid, true);
  assert.equal(mid.positionPct, 50);
  assert.equal(mid.distanceToUpperPct.text, '+30.00%');
  assert.equal(mid.distanceToLowerPct.text, '-30.00%');
  assert.equal(mid.tickSizeText, '100원');
  assert.equal(mid.estimatedTurnover, 70_000 * 123_456);
  assert.match(mid.estimatedTurnoverText, /억원/);
  assert.match(mid.turnoverDisclaimer, /추정치/);

  const atUpper = computeDailyPriceBand(sampleQuote('005930', { price: 91_000, lower: 49_000, upper: 91_000 }));
  assert.equal(atUpper.positionPct, 100);
  assert.match(atUpper.positionLabel, /상한가 도달/);
  assert.equal(atUpper.distanceToUpperPct.text, '0.00%');

  const atLower = computeDailyPriceBand(sampleQuote('005930', { price: 49_000, lower: 49_000, upper: 91_000 }));
  assert.equal(atLower.positionPct, 0);
  assert.match(atLower.positionLabel, /하한가 도달/);
  assert.equal(atLower.distanceToLowerPct.text, '0.00%');

  const invalidBand = computeDailyPriceBand(sampleQuote('005930', { upper: 50_000, lower: 50_000, tickSize: 0, volume: undefined }));
  assert.equal(invalidBand.valid, false);
  assert.equal(invalidBand.positionPct, null);
  assert.equal(invalidBand.tickSizeText, '미제공');
  assert.equal(invalidBand.estimatedTurnoverText, '미제공');

  // price <= 0 및 NaN 경계 테스트
  for (const badPrice of [0, -100, Number.NaN]) {
    const res = computeDailyPriceBand(sampleQuote('005930', { price: badPrice, volume: 1000 }));
    assert.equal(res.valid, false);
    assert.equal(res.price, null);
    assert.equal(res.positionPct, null);
    assert.equal(res.estimatedTurnover, null);
    assert.equal(res.estimatedTurnoverText, '계산 불가');
    assert.equal(res.distanceToUpperPct.text, '미제공');
  }
  const allNan = computeDailyPriceBand(sampleQuote('005930', { price: Number.NaN, upper: Number.NaN, lower: Number.NaN, tickSize: Number.NaN, volume: Number.NaN }));
  assert.equal(allNan.valid, false);
  assert.equal(allNan.tickSizeText, '미제공');
  assert.equal(allNan.estimatedTurnoverText, '계산 불가');
});

test('classifyQuoteError는 오분류 없이 구체 패턴으로 오류를 분류하고 sanitizeGroupFilter는 비정상 입력을 차단한다', () => {
  // 정상 분류
  assert.equal(classifyQuoteError('KIS 모의 호출 한도 초과'), 'rate-limit');
  assert.equal(classifyQuoteError('HTTP 429 Too Many Requests'), 'rate-limit');
  assert.equal(classifyQuoteError('초당 거래건수를 초과했습니다'), 'rate-limit');
  assert.equal(classifyQuoteError('현재가 응답의 종목코드가 일치하지 않습니다.'), 'mismatch');
  assert.equal(classifyQuoteError('요청 시간 초과'), 'timeout');
  assert.equal(classifyQuoteError('Request timed out'), 'timeout');
  assert.equal(classifyQuoteError('현재가 조회에 실패했습니다. 연결을 확인하세요.'), 'connection');
  assert.equal(classifyQuoteError('KIS 네트워크 오류'), 'connection');

  // 오분류 방지(광범위 /시간/·/초과/·/실패/가 잘못 분류되지 않아야 함)
  assert.equal(classifyQuoteError('장 운영 시간이 아닙니다'), 'other');
  assert.equal(classifyQuoteError('최대 주문 금액 초과'), 'other');
  assert.equal(classifyQuoteError('파싱 실패'), 'other');
  assert.equal(classifyQuoteError('현재가 응답을 확인하지 못했습니다. 다시 조회하세요.'), 'other');

  // sanitizeGroupFilter 정상 및 비정상/카나리 입력 차단
  assert.equal(sanitizeGroupFilter('all'), 'all');
  assert.equal(sanitizeGroupFilter('ST'), 'ST');
  assert.equal(sanitizeGroupFilter('EF'), 'EF');
  assert.equal(sanitizeGroupFilter('RT'), 'RT');
  for (const bad of ['', 'A', 'st', 'TOO_LONG_GROUP', 'CANARY_SECRET', 'ST;DROP']) {
    assert.equal(sanitizeGroupFilter(bad), 'custom');
  }
});

test('KIS 잔고 신선도 5단계(ready·stale·loading·error·partial)·none 분기·오프라인과 HUD/레이더 KIS 이전 보유 구분을 검증한다', () => {
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const baseConn: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    status: { ...emptyStatus('kis-paper'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso, pages: 1 },
    balance: { cash: 100_000, totalEquity: 200_000, positions: [{ code: '035420', name: 'NAVER', qty: 2, average: 200_000, price: 210_000 }] },
  };

  // 1) ready + complete + connected -> current
  const ready = evaluateKisBalanceFreshness(true, baseConn);
  assert.equal(ready.isCurrent, true);
  assert.equal(ready.freshness, 'current');
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.lastSuccessAtKst, '2026-11-29 10:02:03 KST');

  // 2) stale / loading / error / partial (이전 잔고 보존) -> stale-previous
  for (const phase of ['stale', 'loading', 'error', 'partial'] as const) {
    const res = evaluateKisBalanceFreshness(true, {
      ...baseConn,
      connected: false,
      status: { ...baseConn.status, phase, complete: false },
    });
    assert.equal(res.isCurrent, false, `phase=${phase}`);
    assert.equal(res.hasBalance, true, `phase=${phase}`);
    assert.equal(res.freshness, 'stale-previous', `phase=${phase}`);
    assert.equal(res.phase, phase);
    assert.match(res.note, /이전 전체 성공값 · 최신 아님/);
  }

  // 3) none 분기 (available=true, balance 없음)
  const noneDisconnected = evaluateKisBalanceFreshness(true, disconnectedConnection(false));
  assert.equal(noneDisconnected.freshness, 'none');
  assert.equal(noneDisconnected.hasBalance, false);
  assert.equal(noneDisconnected.note, '잔고 조회 전');

  for (const phase of ['loading', 'error', 'partial'] as const) {
    const res = evaluateKisBalanceFreshness(true, {
      ...disconnectedConnection(true),
      balance: undefined,
      status: { ...emptyStatus('kis-paper'), phase, complete: false },
    });
    assert.equal(res.freshness, 'none');
    assert.equal(res.hasBalance, false);
    assert.match(res.note, /잔고 미확인/);
  }

  // 4) KIS stale-previous 보유 시 HUD/레이더에서 최신 보유 vs KIS 이전 보유 분리 집계
  const state = initialState();
  state.positions = [{ code: '005930', qty: 1, average: 70_000 }];
  const staleConn: ConnectionState = {
    ...baseConn,
    connected: false,
    status: { ...baseConn.status, phase: 'stale', complete: false },
  };
  const staleCtx = buildAccountCodeContext(true, state, staleConn, ['005930']);
  assert.equal(staleCtx.currentHeldCodes.size, 1); // DEMO 005930만 최신 보유
  assert.equal(staleCtx.kisStaleHeldCodes.size, 1); // KIS 이전 035420 분리
  assert.equal(staleCtx.anyHeldCodes.size, 2);

  const master = sampleMaster(fixedIso);
  const radar = computeMarketRadar(master, staleCtx);
  assert.equal(radar.caution.held, 2);
  assert.equal(radar.caution.heldCurrent, 1);
  assert.equal(radar.caution.heldKisStale, 1);

  const hud = buildMarketHudCards({
    available: true,
    loadingMaster: false,
    masterError: false,
    validServerNow: Date.parse(fixedIso),
    visible: true,
    master: computeMasterOverview(master, Date.parse(fixedIso)),
    pageQuality: computePageQuoteQuality(master.instruments, {}, Date.parse(fixedIso)),
    radar,
    context: staleCtx,
  });
  assert.match(hud[3].value, /최신 보유 1 \(KIS 이전 1\)/);
  assert.match(hud[3].sub, /KIS 이전 보유 1 \(최신 아님\)/);

  // 5) 오프라인(!available) -> unknown + 보유종목 미표시
  const offline = evaluateKisBalanceFreshness(false, baseConn);
  assert.equal(offline.available, false);
  assert.equal(offline.isCurrent, false);
  assert.equal(offline.hasBalance, false);
  assert.equal(offline.freshness, 'unknown');
  assert.equal(offline.phase, 'unknown');
  assert.equal(offline.lastSuccessAtKst, '미확인');

  const offlineCtx = buildAccountCodeContext(false, initialState(), baseConn, ['005930']);
  assert.equal(offlineCtx.demoHeldCodes.size, 0);
  assert.equal(offlineCtx.kisHeldCodes.size, 0);
  assert.equal(offlineCtx.strategyLinkedCodes.size, 0);
});

test('로컬 진단 백업(JSON·Markdown)은 비밀값·계좌번호·brokerId·requestId·자유 오류 원문 0바이트와 오프라인/undated를 보장한다', () => {
  const SECRET = 'CANARY_SECRET_TOKEN_9911';
  const ACCOUNT_NO = '50123456-01';
  const BROKER_ID = '9876543210';
  const REQUEST_ID = 'REQ-CANARY-8822';
  const RAW_QUOTE_ERROR = 'RAW_UPSTREAM_ERR_KIS_GATEWAY_TRACE_7744';
  const RAW_MASTER_ERROR = 'RAW_MASTER_ERR_TLS_HOST_6633';
  const fixedIso = '2026-11-29T01:02:03.000Z';
  const fixedMs = Date.parse(fixedIso);

  const master = sampleMaster(fixedIso);
  master.sources[0].error = `${RAW_MASTER_ERROR} ${SECRET}`;
  master.sources[1].sha256 = `${SECRET}_${ACCOUNT_NO}`; // 비정상 sha256에 비밀값 주입
  master.sources[1].source = `https://evil.example/${SECRET}`;

  assert.equal(sanitizeSha256Prefix(master.sources[0].sha256), 'aaaaaaaaaaaa');
  assert.equal(sanitizeSha256Prefix(master.sources[1].sha256), null);

  const state: State = initialState();
  state.events = [
    { id: 'ev1', time: fixedIso, level: 'error', title: `경보 ${SECRET}`, detail: `${ACCOUNT_NO} ${BROKER_ID}`, read: false, requestId: REQUEST_ID },
  ];
  state.orders = [
    { id: 'o1', code: '005930', side: 'buy', qty: 1, price: 70_000, status: 'pending', createdAt: fixedIso, source: SECRET, fee: 0, requestId: REQUEST_ID },
  ];
  state.strategies = [
    { ...state.strategies[0], name: `전략 ${SECRET}`, evaluations: [{ event: 'e1', at: fixedIso, revision: 1, signal: 'buy', status: 'blocked', reason: `${RAW_QUOTE_ERROR} ${BROKER_ID}`, requestId: REQUEST_ID, brokerId: BROKER_ID }] },
  ];
  const connection: ConnectionState = {
    ...disconnectedConnection(true),
    connected: false,
    message: `${SECRET} ${ACCOUNT_NO}`,
    failure: { kind: 'upstream', message: `${RAW_QUOTE_ERROR} ${SECRET}` },
    status: { ...emptyStatus('kis-paper'), phase: 'stale', complete: false, observedAt: fixedIso, lastSuccessAt: fixedIso, error: `${RAW_QUOTE_ERROR} ${ACCOUNT_NO}`, pages: 1 },
    balance: { cash: 100_000, totalEquity: 200_000, positions: [{ code: '005930', name: '삼성전자', qty: 1, average: 70_000, price: 75_000 }] },
  };
  const status: DataStatus = { ...emptyStatus('demo'), phase: 'ready', complete: true, observedAt: fixedIso, lastSuccessAt: fixedIso };

  const quotes: Record<string, QuoteState> = {
    '00088K': { error: `${RAW_QUOTE_ERROR} ${SECRET} ${ACCOUNT_NO}` },
    '005930': { quote: sampleQuote('005930', { receivedAt: fixedIso }), error: `호출 한도 초과 ${RAW_QUOTE_ERROR}` },
  };

  const ctx = buildAccountCodeContext(true, state, connection, ['005930']);
  const overview = computeMasterOverview(master, fixedMs);
  const pageQuality = computePageQuoteQuality(master.instruments, quotes, fixedMs);
  const radar = computeMarketRadar(master, ctx);

  const payload = buildMarketDiagnosticPayload({
    available: true,
    hasObservedSnapshot: true,
    validServerNow: fixedMs,
    status,
    loadingMaster: false,
    masterError: true,
    master: overview,
    pageQuality,
    radar,
    context: ctx,
    marketFilter: '전체',
    statusFilter: 'all',
    groupFilter: `BAD_${SECRET}`,
    sectorFilter: `섹터_${SECRET}`,
    searchQuery: `${SECRET} ${ACCOUNT_NO}`,
    sortBy: 'default',
    filteredCount: master.instruments.length,
    currentPage: 0,
    lastPage: 0,
    visible: true,
    reading: false,
  });

  assert.equal(payload.currentView.groupFilter, 'custom');
  assert.equal(payload.securityBoundary.whitelistOnly, true);
  assert.deepEqual(payload.securityBoundary.excludedCategories, [...DIAGNOSTIC_EXCLUDED_CATEGORIES]);

  const jsonText = JSON.stringify(payload, null, 2);
  const mdText = buildMarketDiagnosticMarkdown(payload);

  for (const out of [jsonText, mdText]) {
    assert.equal(out.includes(SECRET), false, '비밀값 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(ACCOUNT_NO), false, '계좌번호 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(BROKER_ID), false, 'brokerId 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(REQUEST_ID), false, 'requestId 카나리가 유출되지 않아야 함');
    assert.equal(out.includes(RAW_QUOTE_ERROR), false, '자유 시세 오류 원문이 유출되지 않아야 함');
    assert.equal(out.includes(RAW_MASTER_ERROR), false, '자유 마스터 오류 원문이 유출되지 않아야 함');
  }
  assert.equal(payload.accounts.kis?.isCurrent, false);
  assert.equal(payload.accounts.kis?.freshness, 'stale-previous');
  assert.equal(payload.accounts.kis?.phase, 'stale');
  assert.equal(payload.accounts.kis?.lastSuccessAtKst, '2026-11-29 10:02:03 KST');
  assert.match(mdText, /\[이전 전체 성공값 · 최신 아님, 기준 2026-11-29 10:02:03 KST\]/);

  // 오프라인 + serverNow 무효 -> null / "unknown" / "미확인" / "undated"
  const offlineCtx = buildAccountCodeContext(false, state, connection, []);
  const offlineOverview = computeMasterOverview(master, null);
  const offlineQuality = computePageQuoteQuality(master.instruments, quotes, null);
  const offlineRadar = computeMarketRadar(master, offlineCtx);
  const offlineHud = buildMarketHudCards({
    available: false,
    loadingMaster: false,
    masterError: false,
    validServerNow: null,
    visible: true,
    master: offlineOverview,
    pageQuality: offlineQuality,
    radar: offlineRadar,
    context: offlineCtx,
  });
  assert.equal(offlineHud[3].value, '미확인');

  const offlinePayload = buildMarketDiagnosticPayload({
    available: false,
    hasObservedSnapshot: false,
    validServerNow: null,
    status: { ...status, phase: 'disconnected' },
    loadingMaster: false,
    masterError: false,
    master: offlineOverview,
    pageQuality: offlineQuality,
    radar: offlineRadar,
    context: offlineCtx,
    marketFilter: '전체',
    statusFilter: 'all',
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
  assert.equal(offlinePayload.snapshotState, 'unobserved');
  assert.equal(offlinePayload.clockValid, false);
  assert.equal(offlinePayload.exportedAtKst, '기준 시각 미확인');
  assert.equal(offlinePayload.accounts.localStatusPhase, 'unknown');
  assert.equal(offlinePayload.accounts.watchlistCount, null);
  assert.equal(offlinePayload.accounts.demoHoldingsCount, null);
  assert.equal(offlinePayload.accounts.strategyLinkedCount, null);
  assert.equal(offlinePayload.accounts.kis, null);
  assert.equal(formatServerFileStamp(null), 'undated');

  const offlineMd = buildMarketDiagnosticMarkdown(offlinePayload);
  assert.match(offlineMd, /생성 기준 시각 \(KST\): 기준 시각 미확인/);
  assert.match(offlineMd, /계좌·관심·전략 연계: 미확인/);
  assert.match(offlineMd, /KIS 모의 계좌: 미확인/);
});
