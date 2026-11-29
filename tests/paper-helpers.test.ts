import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_VALID_SERVER_NOW_MS,
  PAPER_AUDIT_MAX_ROWS,
  analyzeQuoteMetrics,
  buildPaperDiagnosticMarkdown,
  buildPaperDiagnosticPayload,
  buildPaperLedgerCsv,
  buildQuickSymbolChips,
  describeBlockingGates,
  escapeCsvCell,
  evaluatePaperPreflight,
  filterBrokerOrders,
  filterLedgerOrders,
  formatServerFileStamp,
  formatServerNowKst,
  formatSignedPct,
  formatSignedWon,
  getValidServerNow,
  isBrokerOrderMatchedToLedger,
  normalizeBrokerId,
  paginateItems,
  parseAuditResponse,
  stepLimitPrice,
  stepOrderQty,
  summarizeBarsTrend,
  summarizeSymbolHolding,
} from '../src/pages/paper-helpers.ts';
import type { BrokerOrder, ConnectionState, KisBar, KisQuote, PaperOrder, Risk } from '../shared/model.ts';
import { disconnectedConnection } from '../shared/status.ts';

const baseRisk: Risk = { maxOrder: 500_000, maxPosition: 2_000_000, dailyLoss: 200_000, halted: false };

const baseQuote: KisQuote = {
  code: '005930',
  price: 75_000,
  change: 1.35,
  upper: 90_000,
  lower: 50_000,
  tickSize: 100,
  stopped: false,
  receivedAt: '2026-11-29T01:00:00.000Z',
  volume: 1_234_567,
  sector: '전기전자',
  liquidation: false,
};

function makeOrder(overrides: Partial<PaperOrder> = {}): PaperOrder {
  return {
    requestId: '11111111-1111-4111-8111-111111111111',
    code: '005930',
    side: 'buy',
    qty: 2,
    price: 75_000,
    createdAt: '2026-11-29T01:05:00.000Z',
    tradeDate: '20261129',
    status: 'accepted',
    brokerId: '00001234',
    organization: '00999',
    filled: 0,
    remaining: 2,
    message: '접수 완료',
    ...overrides,
  };
}

function makeBrokerOrder(overrides: Partial<BrokerOrder> = {}): BrokerOrder {
  return {
    brokerId: '1234',
    organization: '999',
    date: '20261129',
    code: '005930',
    name: '삼성전자',
    side: 'buy',
    qty: 2,
    price: 75_000,
    filled: 0,
    remaining: 2,
    cancelled: false,
    ...overrides,
  };
}

test('serverNow 시계 가드는 무효값과 ECMA+KST 상한 초과를 차단하고 undated·미확인으로 폴백한다', () => {
  const validMs = Date.parse('2026-11-29T01:02:03.000Z');
  assert.equal(getValidServerNow(validMs), validMs);
  assert.equal(formatServerFileStamp(validMs), '20261129-100203');
  assert.notEqual(formatServerNowKst(validMs), '기준 시각 미확인');

  // 경계값: 4자리 연도 KST 상한(9999-12-31 23:59:59.999 KST = 9999-12-31 14:59:59.999 UTC) 허용, 5자리 연도(10000년) 거부
  const maxFourDigitKst = Date.UTC(9999, 11, 31, 14, 59, 59, 999);
  assert.equal(MAX_VALID_SERVER_NOW_MS, maxFourDigitKst);
  assert.equal(getValidServerNow(maxFourDigitKst), maxFourDigitKst);
  assert.equal(formatServerFileStamp(maxFourDigitKst), '99991231-235959');
  assert.equal(getValidServerNow(MAX_VALID_SERVER_NOW_MS + 1), null);
  assert.equal(formatServerFileStamp(MAX_VALID_SERVER_NOW_MS + 1), 'undated');
  assert.equal(formatServerNowKst(MAX_VALID_SERVER_NOW_MS + 1), '기준 시각 미확인');

  const year10000 = Date.UTC(10000, 0, 1);
  assert.equal(getValidServerNow(year10000), null);
  assert.equal(formatServerFileStamp(year10000), 'undated');
  assert.equal(formatServerNowKst(year10000), '기준 시각 미확인');

  for (const invalid of [0, -100, NaN, Infinity, -Infinity, null, undefined, '2026-11-29']) {
    assert.equal(getValidServerNow(invalid), null);
    assert.equal(formatServerFileStamp(invalid), 'undated');
    assert.equal(formatServerNowKst(invalid), '기준 시각 미확인');
  }
});

test('analyzeQuoteMetrics는 정상 가격제한폭 게이지와 누락·역전(upper<=lower) 방어를 처리한다', () => {
  const normal = analyzeQuoteMetrics(baseQuote);
  assert.equal(normal.hasValidBand, true);
  assert.equal(normal.hasValidTick, true);
  assert.equal(normal.bandPct, 63); // (75000-50000)/(90000-50000) = 0.625 -> 63
  assert.equal(normal.upperText, '90,000원');
  assert.equal(normal.lowerText, '50,000원');
  assert.equal(normal.tickText, '100원');
  assert.equal(normal.upperRoom?.text, '+20.00%');
  assert.equal(normal.lowerRoom?.text, '-33.33%');
  assert.equal(normal.volumeText, '1,234,567주');
  assert.equal(normal.sectorText, '전기전자');
  assert.equal(normal.tradeStateLabel, '정상');

  // upper/lower/tickSize 누락 또는 역전 시 NaN 없이 미제공/계산 불가 처리
  const missing = analyzeQuoteMetrics({
    code: '005930',
    price: 75_000,
    change: 0,
    upper: undefined as unknown as number,
    lower: undefined as unknown as number,
    tickSize: undefined as unknown as number,
    stopped: false,
    receivedAt: '2026-11-29T01:00:00.000Z',
  });
  assert.equal(missing.hasValidBand, false);
  assert.equal(missing.hasValidTick, false);
  assert.equal(missing.bandPct, null);
  assert.equal(missing.upperText, '미제공');
  assert.equal(missing.lowerText, '미제공');
  assert.equal(missing.tickText, '미제공');
  assert.equal(missing.tradeStateLabel, '정리매매 미제공');

  const inverted = analyzeQuoteMetrics({ ...baseQuote, upper: 50_000, lower: 70_000, liquidation: true });
  assert.equal(inverted.hasValidBand, false);
  assert.equal(inverted.bandPct, null);
  assert.equal(inverted.tradeStateLabel, '정리매매 주의');
});

test('summarizeBarsTrend는 20/60/100일봉 수익률·고저·SMA20/60을 계산하고 -0.00%·-0원을 방지한다', () => {
  assert.equal(summarizeBarsTrend([], 60), null);
  assert.equal(summarizeBarsTrend([{ date: '20261101', close: 70_000 }], 60), null);

  // -0.00% / -0원 정규화
  assert.equal(formatSignedWon(-0.4).text, '0원');
  assert.equal(formatSignedPct(-0.004).text, '0.00%');
  assert.equal(formatSignedPct(0.004).text, '0.00%');

  const bars: KisBar[] = Array.from({ length: 70 }, (_, idx) => {
    const day = String((idx % 28) + 1).padStart(2, '0');
    const month = String(Math.floor(idx / 28) + 9).padStart(2, '0');
    return { date: `2026${month}${day}`, close: 60_000 + idx * 200 };
  });

  const t20 = summarizeBarsTrend(bars, 20)!;
  assert.equal(t20.sliced.length, 20);
  assert.equal(t20.maxBar.close, bars.at(-1)!.close);
  assert.equal(t20.minBar.close, bars[50].close);
  assert.ok(t20.sma20 !== null);
  assert.ok(t20.sma60 !== null);
  assert.equal(t20.pct.tone, 'up');

  const t60 = summarizeBarsTrend(bars, 60)!;
  assert.equal(t60.sliced.length, 60);

  const t100 = summarizeBarsTrend(bars, 100)!;
  assert.equal(t100.sliced.length, 70);

  const shortBars = bars.slice(0, 10);
  const tShort = summarizeBarsTrend(shortBars, 20)!;
  assert.equal(tShort.sma20, null);
  assert.equal(tShort.sma60, null);
});

test('호가·수량 스텝퍼는 가격제한폭과 적용 수량 상한 내로 안전하게 클램프한다', () => {
  assert.equal(stepLimitPrice('75000', baseQuote, 'up'), '75100');
  assert.equal(stepLimitPrice('75000', baseQuote, 'down'), '74900');
  assert.equal(stepLimitPrice('71000', baseQuote, 'current'), '75000');
  assert.equal(stepLimitPrice('90000', baseQuote, 'up'), '90000');
  assert.equal(stepLimitPrice('50000', baseQuote, 'down'), '50000');
  assert.equal(stepLimitPrice('75000', { ...baseQuote, tickSize: 0 }, 'up'), null);
  assert.equal(stepLimitPrice('75000', null, 'up'), null);

  assert.equal(stepOrderQty('1', 5, 'down'), '1');
  assert.equal(stepOrderQty('2', 5, 'up'), '3');
  assert.equal(stepOrderQty('5', 5, 'up'), '5');
  assert.equal(stepOrderQty('1', 5, 'max'), '5');
});

test('빠른 종목 칩과 보유 요약은 단독 종목명 충돌을 피하고 sellable 범위를 검증한다', () => {
  const balance: NonNullable<ConnectionState['balance']> = {
    cash: 1_000_000,
    totalEquity: 2_500_000,
    positions: [
      { code: '005930', name: '삼성전자', qty: 10, sellable: 8, average: 70_000, price: 75_000 },
      { code: '000660', name: 'SK하이닉스', qty: 5, sellable: 9, average: 200_000, price: 200_000 },
    ],
  };
  const chips = buildQuickSymbolChips(balance, ['005930', '069500', '00088K'], [
    { code: '069500', name: 'KODEX 200', market: 'ETF', sector: 'ETF', price: 35_000, change: 0, volume: 0, history: [] },
  ]);
  assert.deepEqual(chips.map(c => c.code), ['005930', '000660', '069500']);
  assert.equal(chips[0].label, '삼성전자 · 005930');
  assert.notEqual(chips[0].label, '삼성전자');
  assert.equal(chips[0].source, 'both');

  const samsung = summarizeSymbolHolding('005930', balance, baseQuote)!;
  assert.equal(samsung.displayTitle, '삼성전자 (005930)');
  assert.equal(samsung.sellableText, '8주');
  assert.equal(samsung.sellableInvalid, false);
  assert.equal(samsung.evalProfit.text, '+50,000원');

  // sellable > qty 역전은 미확인으로 처리
  const hynix = summarizeSymbolHolding('000660', balance, null)!;
  assert.equal(hynix.sellableInvalid, true);
  assert.equal(hynix.sellableText, '미확인');
  assert.equal(hynix.evalProfit.text, '0원');
});

test('evaluatePaperPreflight는 server/paper.ts 기준 7종 항목을 비차단 참고치로 점검한다', () => {
  const balance: NonNullable<ConnectionState['balance']> = {
    cash: 300_000,
    totalEquity: 1_700_000,
    positions: [{ code: '005930', name: '삼성전자', qty: 20, sellable: 5, average: 70_000, price: 75_000 }],
  };

  // 가격제한폭 이탈 + 호가단위 불일치 + 정리매매 + 1회 한도 초과 + 종목별 한도 초과 + 손실 한도 도달 + 예수금 부족
  const warnSummary = evaluatePaperPreflight({
    available: true,
    code: '005930',
    side: 'buy',
    priceInput: '95050',
    qtyInput: '10',
    marketOrder: false,
    quote: { ...baseQuote, liquidation: true },
    risk: baseRisk,
    balance,
    paperRisk: { day: '20261129', baselineEquity: 2_000_000, unresolvedCount: 0, orders: null },
    brokerOrders: [makeBrokerOrder({ remaining: 3, price: 75_000, side: 'buy', cancelled: false })],
    brokerOrdersChecked: true,
  });

  assert.equal(warnSummary.warnCount, 7);
  for (const id of ['band', 'tick', 'liquidation', 'maxOrder', 'maxPosition', 'dailyLoss', 'buyingOrSellable'] as const) {
    const item = warnSummary.items.find(row => row.id === id);
    assert.equal(item?.severity, 'warn', `${id} should warn`);
  }

  // 매도 시 미체결 매도 차감 + sellable 비교 + baselineEquity null 시 dailyLoss 미확인
  const sellSummary = evaluatePaperPreflight({
    available: true,
    code: '005930',
    side: 'sell',
    priceInput: '75000',
    qtyInput: '4',
    marketOrder: false,
    quote: baseQuote,
    risk: baseRisk,
    balance,
    paperRisk: { day: '20261129', baselineEquity: null, unresolvedCount: 0, orders: null },
    brokerOrders: [makeBrokerOrder({ side: 'sell', remaining: 18, cancelled: false })],
    brokerOrdersChecked: true,
  });
  assert.equal(sellSummary.items.find(i => i.id === 'dailyLoss')?.severity, 'unknown');
  assert.equal(sellSummary.items.find(i => i.id === 'buyingOrSellable')?.severity, 'warn'); // qty 20 - reserved 18 = 2 < 4
});

test('원장·브로커 주문 필터링, 선행 0 정규화 매칭 및 페이지네이션이 정확히 동작한다', () => {
  assert.equal(normalizeBrokerId('00001234'), '1234');
  assert.equal(normalizeBrokerId('00000'), '0');
  assert.equal(normalizeBrokerId(undefined), '');
  assert.equal(normalizeBrokerId(' 001234'), ' 001234');
  assert.equal(normalizeBrokerId('001234 '), '1234 ');

  const local = makeOrder({ brokerId: '00001234', organization: '00999' });
  const matchedBroker = makeBrokerOrder({ brokerId: '1234', organization: '999' });
  const externalBroker = makeBrokerOrder({ brokerId: '5678', organization: '999', side: 'sell', filled: 2, remaining: 0 });

  assert.equal(isBrokerOrderMatchedToLedger(matchedBroker, [local]), true);
  assert.equal(isBrokerOrderMatchedToLedger(externalBroker, [local]), false);
  // 공백 포함 brokerId·organization은 트림하지 않고 server/paper.ts normalizeId와 동일하게 매칭 거부
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ brokerId: ' 001234' }), [local]), false);
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ brokerId: '001234 ' }), [local]), false);
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ organization: ' 00999' }), [local]), false);
  // server/paper.ts matches·L189 기준: qty·price·orderType·organization 불일치 시 매칭 거부
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ qty: 3 }), [local]), false);
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ price: 74_000 }), [local]), false);
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ orderType: 'market', price: 0 }), [local]), false);
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ organization: '888' }), [local]), false);
  assert.equal(isBrokerOrderMatchedToLedger(makeBrokerOrder({ organization: '' }), [local]), false);

  const marketLocal = makeOrder({ brokerId: '00005555', organization: '00123', orderType: 'market', price: 0, qty: 1 });
  const marketBroker = makeBrokerOrder({ brokerId: '5555', organization: '123', orderType: 'market', price: 0, qty: 1 });
  assert.equal(isBrokerOrderMatchedToLedger(marketBroker, [marketLocal]), true);
  assert.equal(isBrokerOrderMatchedToLedger({ ...marketBroker, orderType: undefined }, [marketLocal]), false);

  const filteredBroker = filterBrokerOrders([matchedBroker, externalBroker], {
    query: '5678',
    side: 'sell',
    status: 'filled',
  });
  assert.deepEqual(filteredBroker.map(o => o.brokerId), ['5678']);

  const orders = [
    makeOrder({ requestId: 'req-1', status: 'unknown', brokerId: undefined, message: '응답 불명' }),
    makeOrder({ requestId: 'req-2', status: 'filled', side: 'sell', filled: 2, remaining: 0 }),
    makeOrder({ requestId: 'req-3', status: 'rejected', message: '한도 초과' }),
  ];
  assert.deepEqual(
    filterLedgerOrders(orders, { query: '', side: 'all', status: 'unresolved' }).map(o => o.requestId),
    ['req-1'],
  );
  assert.deepEqual(
    filterLedgerOrders(orders, { query: '한도', side: 'all', status: 'rejected' }).map(o => o.requestId),
    ['req-3'],
  );

  const many = Array.from({ length: 45 }, (_, i) => i + 1);
  const p2 = paginateItems(many, 2, 20);
  assert.equal(p2.page, 2);
  assert.equal(p2.totalPages, 3);
  assert.equal(p2.start, 21);
  assert.equal(p2.end, 40);
  assert.equal(p2.rows.length, 20);
  assert.equal(paginateItems(many, 99, 20).page, 3);
});

test('parseAuditResponse는 정상·빈배열·비정상 스키마·20건 초과 상한과 원문 비노출을 보장한다', () => {
  // 빈 배열
  const empty = parseAuditResponse({ audit: [] });
  assert.equal(empty.ok, true);
  if (empty.ok) {
    assert.equal(empty.entries.length, 0);
    assert.equal(empty.totalCount, 0);
    assert.equal(empty.truncated, false);
  }

  // 비정상 스키마
  assert.equal(parseAuditResponse(null).ok, false);
  assert.equal(parseAuditResponse({ audit: 'broken' }).ok, false);
  assert.equal(parseAuditResponse({ audit: [{ id: 123 }] }).ok, false);

  // 25건 초과 시 최신 20건만 반환 + evidence/recovery 원문(brokerId, organization, 카나리) 완전 제거
  const rows = Array.from({ length: 25 }, (_, idx) => ({
    id: `audit-${idx + 1}`,
    requestId: '11111111-1111-4111-8111-111111111111',
    at: `2026-11-29T01:${String(idx).padStart(2, '0')}:00.000Z`,
    actor: idx % 2 === 0 ? 'system' : 'local-user',
    action: idx === 24 ? 'recovery-confirm' : 'reconcile',
    before: 'unknown',
    after: 'accepted',
    recovery: idx === 24 ? { evidenceId: 'ev-secret', brokerId: 'BROK_CANARY_999', organization: 'ORG_CANARY_888' } : undefined,
    evidence: {
      observedAt: '2026-11-29T01:24:00.000Z',
      tradeDate: '20261129',
      orders: [{ brokerId: 'EVIDENCE_BROKER_CANARY', secretNote: 'CANARY_EVIDENCE_RAW' }],
      balance: { cash: 1000, totalEquity: 1000, positions: [{ code: '005930', qty: 1 }] },
    },
  }));

  const parsed = parseAuditResponse({ audit: rows });
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.totalCount, 25);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.entries.length, PAPER_AUDIT_MAX_ROWS);
    assert.equal(parsed.entries[0].id, 'audit-6');
    assert.equal(parsed.entries.at(-1)!.id, 'audit-25');
    assert.equal(parsed.entries.at(-1)!.hasRecovery, true);
    assert.equal(parsed.entries.at(-1)!.evidenceSummary?.ordersCount, 1);
    assert.equal(parsed.entries.at(-1)!.evidenceSummary?.positionsCount, 1);

    const serialized = JSON.stringify(parsed.entries);
    assert.equal(serialized.includes('BROK_CANARY_999'), false);
    assert.equal(serialized.includes('ORG_CANARY_888'), false);
    assert.equal(serialized.includes('EVIDENCE_BROKER_CANARY'), false);
    assert.equal(serialized.includes('CANARY_EVIDENCE_RAW'), false);
  }
});

test('escapeCsvCell은 모든 수식 인젝션 선행 문자와 따옴표를 방어한다', () => {
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`);
  assert.equal(escapeCsvCell('+1+1'), `"'+1+1"`);
  assert.equal(escapeCsvCell('-2+3'), `"'-2+3"`);
  assert.equal(escapeCsvCell('@cmd'), `"'@cmd"`);
  assert.equal(escapeCsvCell('\t=1'), `"'\t=1"`);
  assert.equal(escapeCsvCell('\r\n=1'), `"'\r\n=1"`);
  assert.equal(escapeCsvCell('  =HYPERLINK("a","b")'), `"'  =HYPERLINK(""a"",""b"")"`);
  assert.equal(escapeCsvCell('정상값 "인용"'), `"정상값 ""인용"""`);
});

test('진단 백업(JSON·CSV·Markdown)은 비밀값·brokerId·organization·evidence 원문 0바이트와 오프라인 미확인을 보장한다', () => {
  const SECRET = 'CANARY_SECRET_TOKEN_9911';
  const BROKER_ID = '9876543210';
  const ORG_ID = '54321';
  const EVIDENCE_RAW = 'CANARY_EVIDENCE_DUMP_7788';

  const conn: ConnectionState = {
    ...disconnectedConnection(true),
    connected: true,
    message: `${SECRET} ${EVIDENCE_RAW}`,
    balance: { cash: 1_000_000, totalEquity: 1_000_000, positions: [] },
    status: {
      ...disconnectedConnection(true).status,
      phase: 'ready',
      complete: true,
      observedAt: '2026-11-29T01:00:00.000Z',
      lastSuccessAt: '2026-11-29T01:00:00.000Z',
    },
  };

  const orders: PaperOrder[] = [
    makeOrder({
      requestId: '=CMD|calc',
      brokerId: BROKER_ID,
      organization: ORG_ID,
      message: `${SECRET} ${BROKER_ID} ${ORG_ID} ${EVIDENCE_RAW}`,
    }),
    makeOrder({
      requestId: '22222222-2222-4222-8222-222222222222',
      orderType: 'market',
      price: 0,
      brokerId: undefined,
      organization: undefined,
      status: 'unknown',
    }),
  ];

  const payload = buildPaperDiagnosticPayload({
    available: true,
    hasObservedSnapshot: true,
    validServerNow: null, // 시계 무효 -> 기준 시각 미확인
    ledger: 'ready',
    code: '005930',
    quote: baseQuote,
    barsCount: 20,
    orderBlocked: false,
    blockingReasons: [],
    storageError: false,
    hasPending: false,
    manualLimit: 5,
    effectiveLimit: 5,
    risk: baseRisk,
    approval: null,
    connection: conn,
    realtime: {
      phase: 'ready',
      required: true,
      ordersAllowed: true,
      message: SECRET,
      code: '005930',
      lastQuoteAt: '2026-11-29T01:00:00.000Z',
      lastNoticeAt: null,
      reconciledAt: '2026-11-29T01:00:00.000Z',
      price: 75_000,
      fresh: true,
    },
    realtimeFresh: true,
    realtimeOrdersAllowed: true,
    orders,
    brokerOrders: [makeBrokerOrder({ brokerId: BROKER_ID, organization: ORG_ID })],
    brokerOrdersChecked: true,
    brokerOrdersCheckedAt: '2026-11-29T01:00:00.000Z',
    cancelEligible: false,
  });

  const jsonText = JSON.stringify(payload);
  const csvText = buildPaperLedgerCsv(orders);
  const mdText = buildPaperDiagnosticMarkdown(payload);

  assert.equal(payload.clockValid, false);
  assert.equal(payload.exportedAtKst, '기준 시각 미확인');
  assert.equal(payload.ledgerSummary?.[0].hasBrokerId, true);
  assert.equal(payload.ledgerSummary?.[1].hasBrokerId, false);
  assert.ok(csvText.startsWith('\uFEFF'));
  assert.ok(csvText.includes(`"'=CMD|calc"`));
  assert.equal(csvText.includes('0원'), false);

  for (const output of [jsonText, csvText, mdText]) {
    assert.equal(output.includes(SECRET), false);
    assert.equal(output.includes(BROKER_ID), false);
    assert.equal(output.includes(ORG_ID), false);
    assert.equal(output.includes(EVIDENCE_RAW), false);
  }

  // 최초 오프라인 미수신 시 0/false 단정 금지 -> null / unknown / 미확인
  const offline = buildPaperDiagnosticPayload({
    available: false,
    hasObservedSnapshot: false,
    validServerNow: null,
    ledger: 'loading',
    code: '005930',
    quote: null,
    barsCount: 0,
    orderBlocked: true,
    blockingReasons: describeBlockingGates({
      available: false,
      storageError: false,
      ledger: 'loading',
      halted: false,
      hasPending: false,
      unknown: false,
      realtimeBlocked: false,
      realtimeMismatch: false,
      realtimeCode: null,
      checkedCode: '005930',
      overLimit: false,
      effectiveLimit: 5,
      quote: null,
      code: '005930',
      busy: false,
    }),
    storageError: false,
    hasPending: false,
    manualLimit: 5,
    effectiveLimit: 5,
    risk: baseRisk,
    approval: null,
    connection: disconnectedConnection(),
    realtime: undefined,
    realtimeFresh: false,
    realtimeOrdersAllowed: false,
    orders: [],
    brokerOrders: [],
    brokerOrdersChecked: false,
    brokerOrdersCheckedAt: null,
    cancelEligible: false,
  });

  assert.equal(offline.snapshotState, 'unobserved');
  assert.equal(offline.ledgerPhase, 'unknown');
  assert.equal(offline.executionGate.blocked, null);
  assert.equal(offline.executionGate.halted, null);
  assert.equal(offline.executionGate.unresolvedLedgerCount, null);
  assert.equal(offline.reconciliation.ledgerTotalCount, null);
  assert.ok(buildPaperDiagnosticMarkdown(offline).includes('실행 게이트: 미확인'));
});
