import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEMO_FEE_BPS as CONTRACT_FEE_BPS,
  DEMO_FEE_RATE as CONTRACT_FEE_RATE,
  KR_STOCK_REF_TAX_RATE as CONTRACT_TAX_RATE,
  calcDemoFee as contractCalcDemoFee,
  calcKrStockTax as contractCalcKrStockTax,
} from '../shared/contracts.ts';
import {
  DEMO_FEE_BPS,
  DEMO_FEE_RATE,
  KR_STOCK_REF_TAX_RATE,
  TRADE_COMPACT_HELP_STORAGE_KEY,
  TRADE_SHORTCUTS,
  buildKisTickPriceGuide,
  calcDemoFee,
  calcDemoSettlement,
  calcKrStockTax,
  calcMaxBuyableQtyWithFee,
  calcPositionWeightPct,
  calcRatioQty,
  evaluateDemoOrderGuards,
  evaluateKrxMarketSession,
  explainDemoCancelError,
  explainDemoReviseError,
  explainDemoValidation,
  explainLiveQuoteError,
  formatKstHhmmss,
  formatSignedPct,
  formatSignedWon,
  getValidServerNow,
  isEditableShortcutTarget,
  isEtfOrEtnInstrument,
  krxStockTickSize,
  readCompactHelpPreference,
  resolveTradeShortcutAction,
  summarizeKisIntraday,
  summarizeKisOrderbook,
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

test('calcRatioQty and calcDemoSettlement compute ratio shares, fee, KR sell tax (0.20% vs ETF 0), net amount, and expected realized PnL', () => {
  assert.equal(DEMO_FEE_BPS, CONTRACT_FEE_BPS);
  assert.equal(DEMO_FEE_RATE, CONTRACT_FEE_RATE);
  assert.equal(KR_STOCK_REF_TAX_RATE, CONTRACT_TAX_RATE);
  assert.equal(calcDemoFee, contractCalcDemoFee);
  assert.equal(calcKrStockTax, contractCalcKrStockTax);

  assert.equal(calcRatioQty(13, 10), 1);
  assert.equal(calcRatioQty(13, 25), 3);
  assert.equal(calcRatioQty(13, 50), 6);
  assert.equal(calcRatioQty(13, 100), 13);
  assert.equal(calcRatioQty(1, 25), 0);
  assert.equal(calcRatioQty(0, 100), 0);

  const buy = calcDemoSettlement({ side: 'buy', qty: 2, price: 72800, market: 'KOSPI' });
  assert.equal(buy.orderAmount, 145600);
  assert.equal(buy.estimatedFee, calcDemoFee(145600));
  assert.equal(buy.estimatedTax, 0);
  assert.equal(buy.netAmount, 145600 + buy.estimatedFee);
  assert.equal(buy.referenceKrTax, 0);
  assert.equal(buy.expectedRealizedPnl, null);

  // 코스피 매도: 수수료(올림) + 2026년 0.20% 거래세(원 미만 절사) 모두 정산 및 실현손익 차감
  const sellStock = calcDemoSettlement({ side: 'sell', qty: 10, price: 70000, market: 'KOSPI', averageCost: 65000 });
  assert.equal(KR_STOCK_REF_TAX_RATE, 0.002);
  assert.equal(sellStock.orderAmount, 700000);
  assert.equal(sellStock.estimatedFee, 105);
  assert.equal(sellStock.estimatedTax, 1400);
  assert.equal(sellStock.referenceKrTax, 1400);
  assert.equal(sellStock.netAmount, 700000 - 105 - 1400);
  assert.equal(sellStock.expectedRealizedPnl, (70000 - 65000) * 10 - 105 - 1400);

  // 코스닥 매도 소수 절사(Math.floor) 경계: 145,600 * 0.002 = 291.2 -> 291원
  const sellKosdaq = calcDemoSettlement({ side: 'sell', qty: 2, price: 72800, market: 'KOSDAQ', averageCost: 70200.25 });
  assert.equal(sellKosdaq.estimatedFee, 22);
  assert.equal(sellKosdaq.estimatedTax, 291);
  assert.equal(sellKosdaq.netAmount, 145600 - 22 - 291);
  assert.equal(sellKosdaq.expectedRealizedPnl, 5199.5 - 22 - 291);

  // ETF 매도: 거래세 0원 면제, 수수료만 차감
  const sellEtf = calcDemoSettlement({ side: 'sell', qty: 10, price: 36200, market: 'ETF', averageCost: 35000 });
  assert.equal(sellEtf.estimatedTax, 0);
  assert.equal(sellEtf.referenceKrTax, 0);
  assert.equal(sellEtf.netAmount, 362000 - sellEtf.estimatedFee);
  assert.equal(sellEtf.expectedRealizedPnl, (36200 - 35000) * 10 - sellEtf.estimatedFee);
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
  assert.ok(highRiskBuy.warnings.some(w => w.id === 'adverse-price-extreme' && w.requiresAck && w.detail.includes('큰 가격 괴리 오입력 가능성') && w.detail.includes('다음 봉 시세 기준')));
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

test('buildKisTickPriceGuide handles KRX tick boundaries, ETF fixed ticks, fee, and manualMaxQty cap', () => {
  assert.equal(krxStockTickSize(1_999), 1);
  assert.equal(krxStockTickSize(2_000), 5);
  assert.equal(krxStockTickSize(5_000), 10);
  assert.equal(krxStockTickSize(20_000), 50);
  assert.equal(krxStockTickSize(50_000), 100);
  assert.equal(krxStockTickSize(200_000), 500);
  assert.equal(krxStockTickSize(500_000), 1_000);

  // KRX 구간 경계 전수 검증 (200,000 / 199,900 / 50,000 / 49,950 / 20,000 / 5,000 / 2,000 / 500,000)
  const boundaries: { price: number; tickSize: number; expected: number[] }[] = [
    { price: 200_000, tickSize: 500, expected: [199_800, 199_900, 200_000, 200_500, 201_000] },
    { price: 199_900, tickSize: 100, expected: [199_700, 199_800, 199_900, 200_000, 200_500] },
    { price: 50_000, tickSize: 100, expected: [49_900, 49_950, 50_000, 50_100, 50_200] },
    { price: 49_950, tickSize: 50, expected: [49_850, 49_900, 49_950, 50_000, 50_100] },
    { price: 20_000, tickSize: 50, expected: [19_980, 19_990, 20_000, 20_050, 20_100] },
    { price: 5_000, tickSize: 10, expected: [4_990, 4_995, 5_000, 5_010, 5_020] },
    { price: 2_000, tickSize: 5, expected: [1_998, 1_999, 2_000, 2_005, 2_010] },
    { price: 500_000, tickSize: 1_000, expected: [499_000, 499_500, 500_000, 501_000, 502_000] },
  ];
  for (const b of boundaries) {
    const res = buildKisTickPriceGuide(
      { price: b.price, upper: Math.round(b.price * 1.3), lower: Math.round(b.price * 0.7), tickSize: b.tickSize },
      5_000_000,
      1_000_000,
      5,
    );
    assert.deepEqual(res.levels.map(l => l.price), b.expected, `boundary ${b.price}`);
  }

  // ETF 5원 고정 호가 단위 예외 보존 (36,200원은 일반 주식 50원 구간이지만 tickSize=5이면 5원 고정 유지)
  const etfGuide = buildKisTickPriceGuide(
    { price: 36_200, upper: 47_060, lower: 25_340, tickSize: 5 },
    1_000_000,
    1_000_000,
    5,
  );
  assert.deepEqual(etfGuide.levels.map(l => l.price), [36_190, 36_195, 36_200, 36_205, 36_210]);
  assert.equal(etfGuide.estimatedOrderLimitQty, 5);

  // manualMaxQty 상한 및 수수료(0.015%) 경계 검증
  const cappedByManual = buildKisTickPriceGuide(
    { price: 190_300, upper: 255_800, lower: 137_800, tickSize: 100 },
    5_000_000,
    1_000_000,
    3,
  );
  assert.equal(cappedByManual.maxBuyableQty, 26);
  assert.equal(cappedByManual.estimatedOrderLimitQty, 3);

  // 2주×190,300 = 380,600원은 수수료 58원 포함 시 현금 380,600원 초과 -> 1주
  const feeEdge = buildKisTickPriceGuide(
    { price: 190_300, upper: 255_800, lower: 137_800, tickSize: 100 },
    380_600,
    1_000_000,
    5,
  );
  assert.equal(feeEdge.maxBuyableQty, 1);
  assert.equal(feeEdge.estimatedOrderLimitQty, 1);

  const withoutBalance = buildKisTickPriceGuide(
    { price: 190_300, upper: 255_800, lower: 137_800, tickSize: 100 },
    undefined,
    1_000_000,
    5,
  );
  assert.equal(withoutBalance.maxBuyableQty, null);
  assert.equal(withoutBalance.estimatedOrderLimitQty, null);

  assert.equal(calcPositionWeightPct(10, 190_300, 7_000_000), 27.2);
  assert.equal(calcPositionWeightPct(10, 190_300, 0), null);
});

test('explainDemoValidation and explainLiveQuoteError return structured cause and solution guides', () => {
  assert.equal(explainDemoValidation(''), null);
  assert.equal(explainDemoValidation('1회 주문 한도를 초과합니다.')?.actionTo, '/risk');
  assert.ok(explainDemoValidation('수수료를 포함한 주문 금액이 예약 제외 현금을 초과합니다.')?.solution.includes('최대 가능'));
  assert.ok(explainDemoValidation('예약 제외 매도 가능 수량을 초과합니다.')?.solution.includes('매도 전환'));
  assert.equal(explainDemoValidation('신규 주문 정지 상태입니다.')?.actionTo, '/risk');
  assert.equal(explainDemoValidation('미확인 DEMO 요청을 원장과 대조하세요.')?.actionTo, '/orders?view=demo');
  assert.ok(explainDemoValidation('유효한 현재 합성 시세를 확인할 수 없어 시장가 주문을 체결할 수 없습니다.')?.cause.includes('시장가 즉시 체결 단가'));
  assert.ok(explainDemoValidation('체결 후 현금이 부족합니다.')?.cause.includes('시장가 즉시 체결 금액'));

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

test('explainDemoCancelError returns cancel-specific cause and solution without order-submission wording', () => {
  assert.equal(explainDemoCancelError(''), null);
  const alreadyFilled = explainDemoCancelError('미체결 주문만 취소할 수 있습니다.');
  assert.ok(alreadyFilled?.cause.includes('이미 체결'));
  assert.ok(!alreadyFilled?.cause.includes('접수되지 않았'));
  assert.equal(alreadyFilled?.actionTo, '/orders?view=demo');

  const offline = explainDemoCancelError('최신 로컬 상태를 확인한 뒤 다시 시도하세요.');
  assert.ok(offline?.cause.includes('로컬 서버'));

  const generic = explainDemoCancelError('알 수 없는 취소 오류');
  assert.ok(generic?.cause.includes('미체결 취소'));
  assert.ok(!generic?.cause.includes('접수되지 않았'));
});

test('resolveTradeShortcutAction supports Korean IME physical codes and blocks repeat or modifier keys', () => {
  assert.equal(resolveTradeShortcutAction({ key: 'r', code: 'KeyR', repeat: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'r', code: 'KeyR', ctrlKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'b', code: 'KeyB', metaKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 's', code: 'KeyS', altKey: true }), null);

  // 한글 IME 입력 상태 (ㄱ/ㅠ/ㄴ/Shift+Slash)
  assert.equal(resolveTradeShortcutAction({ key: 'ㄱ', code: 'KeyR' }), 'refresh');
  assert.equal(resolveTradeShortcutAction({ key: 'ㅠ', code: 'KeyB' }), 'buy');
  assert.equal(resolveTradeShortcutAction({ key: 'ㄴ', code: 'KeyS' }), 'sell');
  assert.equal(resolveTradeShortcutAction({ key: '/', code: 'Slash', shiftKey: true }), 'help');
  assert.equal(resolveTradeShortcutAction({ key: '1', code: 'Digit1' }), 'range1');
  assert.equal(resolveTradeShortcutAction({ key: '2', code: 'Digit2' }), 'range2');
  assert.equal(resolveTradeShortcutAction({ key: '3', code: 'Digit3' }), 'range3');
  assert.equal(resolveTradeShortcutAction({ key: 'Escape', code: 'Escape' }), 'escape');
});

test('N2: buildKisTickPriceGuide keeps 5원 fixed tick for 4,995원 ETF/ETN while preserving stock KRX boundary', () => {
  const quote4995 = { price: 4_995, upper: 6_490, lower: 3_500, tickSize: 5 };

  // 일반주식 4,995원: 5,000원 경계 통과 시 +2호가는 10원 단위로 5,010원
  const stockGuide = buildKisTickPriceGuide(quote4995, 1_000_000, 1_000_000, 10, {
    market: 'KOSPI',
    name: '일반주식예시',
  });
  assert.deepEqual(stockGuide.levels.map(l => l.price), [4_985, 4_990, 4_995, 5_000, 5_010]);

  // ETF 4,995원 (market: 'ETF'): 5원 고정 호가 유지 -> +2호가 5,005원
  const etfByMarket = buildKisTickPriceGuide(quote4995, 1_000_000, 1_000_000, 10, {
    market: 'ETF',
    name: 'KODEX 200',
  });
  assert.deepEqual(etfByMarket.levels.map(l => l.price), [4_985, 4_990, 4_995, 5_000, 5_005]);

  // ETF/ETN 이름·업종·명시 플래그 판별 확인
  const etfByName = buildKisTickPriceGuide(quote4995, 1_000_000, 1_000_000, 10, {
    name: 'TIGER 미국S&P500',
  });
  assert.deepEqual(etfByName.levels.map(l => l.price), [4_985, 4_990, 4_995, 5_000, 5_005]);

  const etnBySector = buildKisTickPriceGuide(
    { ...quote4995, sector: 'ETN' },
    1_000_000,
    1_000_000,
    10,
  );
  assert.deepEqual(etnBySector.levels.map(l => l.price), [4_985, 4_990, 4_995, 5_000, 5_005]);

  assert.equal(isEtfOrEtnInstrument({ isEtfOrEtn: true }), true);
  assert.equal(isEtfOrEtnInstrument({ isEtfOrEtn: false, market: 'ETF' }), false);
  assert.equal(isEtfOrEtnInstrument({ name: 'BNK금융지주', market: 'KOSPI' }), false);
  assert.equal(isEtfOrEtnInstrument({ name: 'HK이노엔', market: 'KOSDAQ' }), false);
});

test('N3: buildKisTickPriceGuide preserves isCurrent and accurate +/- tick labels at lower/upper price bands', () => {
  const lower = 70_000;
  const upper = 130_000;

  // 1) 하한가
  const atLower = buildKisTickPriceGuide({ price: lower, upper, lower, tickSize: 100 }, 1_000_000, 1_000_000);
  assert.deepEqual(atLower.levels, [
    { offset: 0, label: '현재가', price: 70_000, isCurrent: true },
    { offset: 1, label: '+1호가', price: 70_100, isCurrent: false },
    { offset: 2, label: '+2호가', price: 70_200, isCurrent: false },
  ]);

  // 2) 하한가 + 1틱 (-2호가 클램프가 -1호가 라벨을 덮어쓰지 않아야 함)
  const nearLower = buildKisTickPriceGuide({ price: lower + 100, upper, lower, tickSize: 100 }, 1_000_000, 1_000_000);
  assert.deepEqual(nearLower.levels, [
    { offset: -1, label: '-1호가', price: 70_000, isCurrent: false },
    { offset: 0, label: '현재가', price: 70_100, isCurrent: true },
    { offset: 1, label: '+1호가', price: 70_200, isCurrent: false },
    { offset: 2, label: '+2호가', price: 70_300, isCurrent: false },
  ]);

  // 3) 상한가
  const atUpper = buildKisTickPriceGuide({ price: upper, upper, lower, tickSize: 100 }, 1_000_000, 1_000_000);
  assert.deepEqual(atUpper.levels, [
    { offset: -2, label: '-2호가', price: 129_800, isCurrent: false },
    { offset: -1, label: '-1호가', price: 129_900, isCurrent: false },
    { offset: 0, label: '현재가', price: 130_000, isCurrent: true },
  ]);

  // 4) 상한가 - 1틱 (+2호가 클램프가 +1호가 라벨을 덮어쓰지 않아야 함)
  const nearUpper = buildKisTickPriceGuide({ price: upper - 100, upper, lower, tickSize: 100 }, 1_000_000, 1_000_000);
  assert.deepEqual(nearUpper.levels, [
    { offset: -2, label: '-2호가', price: 129_700, isCurrent: false },
    { offset: -1, label: '-1호가', price: 129_800, isCurrent: false },
    { offset: 0, label: '현재가', price: 129_900, isCurrent: true },
    { offset: 1, label: '+1호가', price: 130_000, isCurrent: false },
  ]);
});

test('N4: resolveTradeShortcutAction blocks Shift+non-help, prioritizes ASCII key on non-QWERTY, and keeps Korean IME fallback', () => {
  // Shift 조합 차단 (? 제외)
  assert.equal(resolveTradeShortcutAction({ key: '!', code: 'Digit1', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: '@', code: 'Digit2', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: '#', code: 'Digit3', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'R', code: 'KeyR', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'B', code: 'KeyB', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'S', code: 'KeyS', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'Escape', code: 'Escape', shiftKey: true }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'ㄲ', code: 'KeyR', shiftKey: true }), null);

  // ? (shiftKey: true) 정상 동작
  assert.equal(resolveTradeShortcutAction({ key: '?', code: 'Slash', shiftKey: true }), 'help');
  assert.equal(resolveTradeShortcutAction({ key: '?', code: 'BracketLeft', shiftKey: true }), 'help');
  assert.equal(resolveTradeShortcutAction({ key: '/', code: 'Slash', shiftKey: true }), 'help');

  // 비QWERTY(Dvorak): ASCII 영문·숫자 event.key 우선 (물리 event.code가 덮어쓰지 않음)
  assert.equal(resolveTradeShortcutAction({ key: 'p', code: 'KeyR' }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'o', code: 'KeyS' }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'x', code: 'KeyB' }), null);
  assert.equal(resolveTradeShortcutAction({ key: 'r', code: 'KeyO' }), 'refresh');
  assert.equal(resolveTradeShortcutAction({ key: 'b', code: 'KeyN' }), 'buy');
  assert.equal(resolveTradeShortcutAction({ key: 's', code: 'Semicolon' }), 'sell');
  assert.equal(resolveTradeShortcutAction({ key: 'Z', code: 'Slash', shiftKey: true }), null);

  // 한글 IME (비ASCII): 물리 event.code 폴백 유지
  assert.equal(resolveTradeShortcutAction({ key: 'ㄱ', code: 'KeyR' }), 'refresh');
  assert.equal(resolveTradeShortcutAction({ key: 'ㅠ', code: 'KeyB' }), 'buy');
  assert.equal(resolveTradeShortcutAction({ key: 'ㄴ', code: 'KeyS' }), 'sell');
  assert.equal(resolveTradeShortcutAction({ key: 'Process', code: 'Digit2' }), 'range2');
});

test('N5: calcMaxBuyableQtyWithFee solves large-budget low-price and ceil-fee boundaries in O(1)', () => {
  // 불변식 검증 헬퍼: qty는 예산 이내이고, qty+1은 예산 초과(또는 cap 도달)
  function assertExactQty(budget: number, price: number, maxCap?: number) {
    const qty = calcMaxBuyableQtyWithFee(budget, price, maxCap);
    const total = qty * price + calcDemoFee(qty * price);
    assert.ok(total <= budget, `budget=${budget}, price=${price}, qty=${qty}, total=${total}`);
    if (maxCap === undefined || qty < maxCap) {
      const nextTotal = (qty + 1) * price + calcDemoFee((qty + 1) * price);
      assert.ok(nextTotal > budget, `budget=${budget}, price=${price}, qty=${qty}, nextTotal=${nextTotal}`);
    }
    return qty;
  }

  // 극단적 큰 예산·저가 경계 (기존 while 루프면 약 150만~1.5억 회 반복)
  const huge1 = assertExactQty(10_000_000_000, 1);
  assert.equal(huge1, 9_998_500_224);
  assertExactQty(1_000_000_000_000, 1);
  assertExactQty(50_000_000_000, 5);
  assertExactQty(10_000_000_000, 1, 100_000);
  assert.equal(calcMaxBuyableQtyWithFee(10_000_000_000, 1, 100_000), 100_000);

  // 수수료 올림(ceil) 경계 전수 대조
  const edgeCases: [number, number][] = [
    [0, 1],
    [1, 1],
    [2, 1],
    [6_666, 1],
    [6_667, 1],
    [6_668, 1],
    [6_669, 1],
    [10_001, 1],
    [10_002, 1],
    [20_003, 1],
    [145_600, 72_800],
    [145_622, 72_800],
    [380_600, 190_300],
    [380_658, 190_300],
    [999_999, 13],
    [1_000_000, 7],
  ];
  for (const [budget, price] of edgeCases) {
    assertExactQty(budget, price);
  }

  // buildKisTickPriceGuide 큰 예산·저가 연동 검증
  const guide = buildKisTickPriceGuide({ price: 1, upper: 2, lower: 1, tickSize: 1 }, 10_000_000_000, 1_000_000, 5);
  assert.equal(guide.maxBuyableQty, 9_998_500_224);
  assert.equal(guide.estimatedOrderLimitQty, 5);
});

test('formatKstHhmmss, summarizeKisOrderbook, and summarizeKisIntraday handle normal and empty KIS payloads without synthetic fallback', () => {
  assert.equal(formatKstHhmmss('093015'), '09:30:15');
  assert.equal(formatKstHhmmss(null), '—');
  assert.equal(formatKstHhmmss('invalid'), '—');

  const emptyOb = summarizeKisOrderbook({
    code: '005930',
    asks: [],
    bids: [],
    totalAskQty: 0,
    totalBidQty: 0,
    asprTime: null,
    observedAt: '2026-11-30T01:00:00.000Z',
  });
  assert.equal(emptyOb.hasDepth, false);
  assert.equal(emptyOb.spread, null);
  assert.equal(emptyOb.askRatioPct, null);
  assert.equal(emptyOb.bidRatioPct, null);

  const depthOb = summarizeKisOrderbook({
    code: '005930',
    asks: [
      { level: 1, price: 72_900, qty: 1_200 },
      { level: 3, price: 73_100, qty: 3_000 },
      { level: 2, price: 73_000, qty: 2_000 },
    ],
    bids: [
      { level: 2, price: 72_700, qty: 4_000 },
      { level: 1, price: 72_800, qty: 1_500 },
    ],
    totalAskQty: 6_200,
    totalBidQty: 5_500,
    asprTime: '101530',
    observedAt: '2026-11-30T01:15:30.000Z',
    expectedPrice: 72_800,
  });
  assert.equal(depthOb.hasDepth, true);
  assert.deepEqual(depthOb.asksDesc.map(r => r.level), [3, 2, 1]);
  assert.deepEqual(depthOb.bidsAsc.map(r => r.level), [1, 2]);
  assert.equal(depthOb.maxQty, 4_000);
  assert.equal(depthOb.spread, 100);
  assert.equal(depthOb.askRatioPct, 53);
  assert.equal(depthOb.bidRatioPct, 47);

  assert.equal(summarizeKisIntraday([]), null);
  const intra = summarizeKisIntraday([
    { date: '20261130', time: '090100', open: 72_000, high: 72_500, low: 71_900, close: 72_300, volume: 10_000 },
    { date: '20261130', time: '090200', open: 72_300, high: 73_100, low: 72_200, close: 72_900, volume: 15_000 },
  ]);
  assert.ok(intra);
  assert.equal(intra.open, 72_000);
  assert.equal(intra.high, 73_100);
  assert.equal(intra.low, 71_900);
  assert.equal(intra.close, 72_900);
  assert.equal(intra.totalVolume, 25_000);
  assert.equal(intra.firstTime, '09:01:00');
  assert.equal(intra.lastTime, '09:02:00');
  assert.equal(intra.changeDiff.text, '+900원');
  assert.equal(intra.changePct.text, '+1.25%');
});

test('explainDemoReviseError covers 404, 409 not-pending/revision-conflict, and 400 validation codes', () => {
  assert.equal(explainDemoReviseError(''), null);

  const notFound = explainDemoReviseError('정정할 데모 주문을 찾지 못했습니다.', 'demo-order-not-found', 404);
  assert.ok(notFound?.cause.includes('찾을 수 없습니다'));
  assert.equal(notFound?.actionTo, '/orders?view=demo');

  const conflict = explainDemoReviseError('주문이 이미 변경되었습니다.', 'demo-order-revision-conflict', 409);
  assert.ok(conflict?.cause.includes('동시 정정 충돌'));
  assert.ok(conflict?.solution.includes('최신 가격·수량'));

  const notPending = explainDemoReviseError('미체결 지정가 주문만 정정할 수 있습니다.', 'demo-order-not-pending', 409);
  assert.ok(notPending?.cause.includes('이미 체결되었거나 취소'));
  assert.equal(notPending?.actionTo, '/orders?view=demo');

  assert.ok(explainDemoReviseError('기존 주문과 가격·수량이 동일합니다.', 'demo-order-invalid', 400)?.cause.includes('변경 사항이 없습니다'));
  assert.equal(explainDemoReviseError('신규 주문 정지 상태입니다.', 'demo-order-invalid', 400)?.actionTo, '/risk');
  assert.equal(explainDemoReviseError('1회 주문 한도를 초과했습니다.', 'demo-order-invalid', 400)?.actionTo, '/risk');
  assert.ok(explainDemoReviseError('주문 가능한 현금이 부족합니다. 미체결 예약액을 확인하세요.', 'demo-order-invalid', 400)?.cause.includes('가용 현금을 초과'));
  assert.ok(explainDemoReviseError('매도 가능한 보유 수량이 부족합니다.', 'demo-order-invalid', 400)?.cause.includes('보유 수량을 초과'));
  assert.equal(explainDemoReviseError('종목별 최대 투자금을 초과했습니다.', 'demo-order-invalid', 400)?.actionTo, '/risk');
  assert.equal(explainDemoReviseError('손실 한도를 초과했습니다.', 'demo-order-invalid', 400)?.actionTo, '/risk');
});

test('resolveTradeShortcutAction supports 4/Digit4 for intraday tab and blocks Shift+4', () => {
  assert.equal(resolveTradeShortcutAction({ key: '4', code: 'Digit4' }), 'range4');
  assert.equal(resolveTradeShortcutAction({ key: 'Process', code: 'Digit4' }), 'range4');
  assert.equal(resolveTradeShortcutAction({ key: '$', code: 'Digit4', shiftKey: true }), null);
});
