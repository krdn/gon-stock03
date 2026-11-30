import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRADE_COMPACT_HELP_STORAGE_KEY,
  TRADE_SHORTCUTS,
  buildKisTickPriceGuide,
  calcDemoFee,
  calcDemoSettlement,
  calcPositionWeightPct,
  calcRatioQty,
  evaluateDemoOrderGuards,
  evaluateKrxMarketSession,
  explainDemoValidation,
  explainLiveQuoteError,
  formatSignedPct,
  formatSignedWon,
  getValidServerNow,
  isEditableShortcutTarget,
  readCompactHelpPreference,
  writeCompactHelpPreference,
} from '../src/pages/trade-helpers.ts';

test('formatSignedWon and formatSignedPct handle positive, negative, zero, and non-finite safely', () => {
  assert.deepEqual(formatSignedWon(1234.6), { text: '+1,235원', tone: 'up' });
  assert.deepEqual(formatSignedWon(-0.4), { text: '0원', tone: '' });
  assert.deepEqual(formatSignedWon(-5200), { text: '-5,200원', tone: 'down' });
  assert.deepEqual(formatSignedWon(Number.NaN, '평가 불가'), { text: '평가 불가', tone: '' });

  assert.deepEqual(formatSignedPct(1.234), { text: '+1.23%', tone: 'up' });
  assert.deepEqual(formatSignedPct(-0.001), { text: '0.00%', tone: '' });
  assert.deepEqual(formatSignedPct(-3.456), { text: '-3.46%', tone: 'down' });
  assert.deepEqual(formatSignedPct(Number.POSITIVE_INFINITY), { text: '—', tone: '' });
});

test('calcRatioQty and calcDemoSettlement compute ratio shares, fee, net amount, and reference KR tax', () => {
  assert.equal(calcRatioQty(13, 10), 1);
  assert.equal(calcRatioQty(13, 25), 3);
  assert.equal(calcRatioQty(13, 50), 6);
  assert.equal(calcRatioQty(13, 100), 13);
  assert.equal(calcRatioQty(1, 25), 0);
  assert.equal(calcRatioQty(0, 100), 0);

  const buy = calcDemoSettlement({ side: 'buy', qty: 2, price: 72800, market: 'KOSPI' });
  assert.equal(buy.orderAmount, 145600);
  assert.equal(buy.estimatedFee, calcDemoFee(145600));
  assert.equal(buy.netAmount, 145600 + buy.estimatedFee);
  assert.equal(buy.referenceKrTax, 0);

  const sellStock = calcDemoSettlement({ side: 'sell', qty: 10, price: 70000, market: 'KOSPI' });
  assert.equal(sellStock.orderAmount, 700000);
  assert.equal(sellStock.netAmount, 700000 - sellStock.estimatedFee);
  assert.equal(sellStock.referenceKrTax, 1050);

  const sellEtf = calcDemoSettlement({ side: 'sell', qty: 10, price: 36200, market: 'ETF' });
  assert.equal(sellEtf.referenceKrTax, 0);
});

test('evaluateDemoOrderGuards detects adverse extreme gap, high amount, passive gap, and full liquidation', () => {
  // 불리한 극단 매수(+15%) + 고액(한도 85%) -> 명시적 확인 필수
  const highRiskBuy = evaluateDemoOrderGuards({
    side: 'buy',
    qty: 10,
    price: 85000,
    currentPrice: 72800,
    holding: 30,
    sellable: 30,
    maxOrder: 1_000_000,
    maxPosition: 4_000_000,
    projectedExposure: 3_300_000,
  });
  assert.equal(highRiskBuy.requiresExplicitAck, true);
  assert.ok(highRiskBuy.warnings.some(w => w.id === 'adverse-price-extreme' && w.requiresAck));
  assert.ok(highRiskBuy.warnings.some(w => w.id === 'high-amount' && w.requiresAck));
  assert.ok(highRiskBuy.warnings.some(w => w.id === 'high-exposure' && !w.requiresAck));

  // 유리한 방향 매수(-10%, 소액) -> 체결 지연 주의만, 명시적 체크 불필요
  const passiveBuy = evaluateDemoOrderGuards({
    side: 'buy',
    qty: 2,
    price: 65000,
    currentPrice: 72800,
    holding: 0,
    sellable: 0,
    maxOrder: 1_000_000,
    maxPosition: 4_000_000,
    projectedExposure: 130_000,
  });
  assert.equal(passiveBuy.requiresExplicitAck, false);
  assert.deepEqual(passiveBuy.warnings.map(w => w.id), ['passive-price-gap']);

  // 불리한 극단 매도(-12%) + 보유 전량 매도
  const extremeSell = evaluateDemoOrderGuards({
    side: 'sell',
    qty: 5,
    price: 63000,
    currentPrice: 72800,
    holding: 5,
    sellable: 5,
    maxOrder: 1_000_000,
    maxPosition: 4_000_000,
    projectedExposure: 0,
  });
  assert.equal(extremeSell.requiresExplicitAck, true);
  assert.ok(extremeSell.warnings.some(w => w.id === 'adverse-price-extreme'));
  assert.ok(extremeSell.warnings.some(w => w.id === 'full-liquidation'));
});

test('evaluateKrxMarketSession classifies pre, regular, after, special session, holiday, and unknown', () => {
  assert.equal(getValidServerNow(Number.NaN), null);
  assert.equal(evaluateKrxMarketSession(Number.NaN).phase, 'unknown');

  // 2026-11-30 (월요일, 평일)
  assert.equal(evaluateKrxMarketSession(Date.parse('2026-11-30T08:30:00+09:00')).phase, 'pre');
  assert.equal(evaluateKrxMarketSession(Date.parse('2026-11-30T10:15:00+09:00')).phase, 'regular');
  assert.equal(evaluateKrxMarketSession(Date.parse('2026-11-30T17:30:00+09:00')).phase, 'after');

  // 2026-11-19 (수능일 특별장: 10:00~16:30 KST)
  assert.equal(evaluateKrxMarketSession(Date.parse('2026-11-19T09:30:00+09:00')).phase, 'pre');
  const special = evaluateKrxMarketSession(Date.parse('2026-11-19T16:00:00+09:00'));
  assert.equal(special.phase, 'regular');
  assert.equal(special.sessionHours, '10:00~16:30 KST');

  // 2026-11-29 (일요일) & 2026-12-25 (성탄절 공휴일)
  assert.equal(evaluateKrxMarketSession(Date.parse('2026-11-29T11:00:00+09:00')).phase, 'holiday');
  assert.equal(evaluateKrxMarketSession(Date.parse('2026-12-25T11:00:00+09:00')).phase, 'holiday');
});

test('buildKisTickPriceGuide and calcPositionWeightPct compute KIS tick levels and balance capacity without DEMO fallback', () => {
  const guide = buildKisTickPriceGuide(
    { price: 190300, upper: 255800, lower: 137800, tickSize: 100 },
    5_000_000,
    1_000_000,
  );
  assert.deepEqual(guide.levels.map(l => l.price), [190100, 190200, 190300, 190400, 190500]);
  assert.equal(guide.maxBuyableQty, 26);
  assert.equal(guide.estimatedOrderLimitQty, 5);

  const withoutBalance = buildKisTickPriceGuide(
    { price: 190300, upper: 255800, lower: 137800, tickSize: 100 },
    undefined,
    1_000_000,
  );
  assert.equal(withoutBalance.maxBuyableQty, null);
  assert.equal(withoutBalance.estimatedOrderLimitQty, null);

  assert.equal(calcPositionWeightPct(10, 190300, 7_000_000), 27.2);
  assert.equal(calcPositionWeightPct(10, 190300, 0), null);
});

test('explainDemoValidation and explainLiveQuoteError return structured cause and solution guides', () => {
  assert.equal(explainDemoValidation(''), null);
  assert.equal(explainDemoValidation('1회 주문 한도를 초과합니다.')?.actionTo, '/risk');
  assert.ok(explainDemoValidation('수수료를 포함한 주문 금액이 예약 제외 현금을 초과합니다.')?.solution.includes('최대 가능'));
  assert.ok(explainDemoValidation('예약 제외 매도 가능 수량을 초과합니다.')?.solution.includes('매도 전환'));
  assert.equal(explainDemoValidation('신규 주문 정지 상태입니다.')?.actionTo, '/risk');
  assert.equal(explainDemoValidation('미확인 DEMO 요청을 원장과 대조하세요.')?.actionTo, '/orders?view=demo');

  assert.equal(explainLiveQuoteError(''), null);
  assert.ok(explainLiveQuoteError('인증 재시도 대기 중입니다. 1분 후 다시 확인하세요.')?.cause.includes('호출량'));
  assert.equal(explainLiveQuoteError('시세 응답의 종목·가격·일봉을 확인하지 못했습니다.')?.actionTo, '/data');
  assert.equal(explainLiveQuoteError('현재가·일봉을 조회하지 못했습니다.')?.actionTo, '/settings');
  assert.ok(TRADE_SHORTCUTS.length >= 5);
});

test('readCompactHelpPreference and writeCompactHelpPreference persist safely and tolerate storage errors', () => {
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
  assert.equal(readCompactHelpPreference(mockStorage), false);
  assert.equal(writeCompactHelpPreference(true, mockStorage), true);
  assert.equal(map.get(TRADE_COMPACT_HELP_STORAGE_KEY), '1');
  assert.equal(readCompactHelpPreference(mockStorage), true);
  assert.equal(writeCompactHelpPreference(false, mockStorage), true);
  assert.equal(readCompactHelpPreference(mockStorage), false);

  const throwingStorage = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('blocked'); },
  };
  assert.equal(readCompactHelpPreference(throwingStorage), false);
  assert.equal(writeCompactHelpPreference(true, throwingStorage), false);
});

test('isEditableShortcutTarget blocks inputs, selects, textareas, contenteditable, and open dialogs', () => {
  assert.equal(isEditableShortcutTarget(null), false);
  assert.equal(isEditableShortcutTarget({ tagName: 'BUTTON' }), false);
  assert.equal(isEditableShortcutTarget({ tagName: 'DIV' }), false);
  assert.equal(isEditableShortcutTarget({ tagName: 'INPUT' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'TEXTAREA' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'SELECT' }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'DIV', isContentEditable: true }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'DIV', getAttribute: (n: string) => (n === 'contenteditable' ? 'true' : null) }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'SPAN', getAttribute: (n: string) => (n === 'role' ? 'textbox' : null) }), true);
  assert.equal(isEditableShortcutTarget({ tagName: 'BUTTON', closest: (sel: string) => (sel.includes('dialog[open]') ? {} : null) }), true);
});
