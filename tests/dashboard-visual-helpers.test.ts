import test from 'node:test';
import assert from 'node:assert/strict';
import type { MasterDataSnapshot } from '../shared/market-data.ts';
import type { PaperRiskSnapshot } from '../shared/model.ts';
import { computeDailyPerformanceSeries } from '../shared/performance.ts';
import {
  buildAccountAllocationBar,
  buildDemoBaselineSummary,
  buildMasterWatchlistLookup,
  buildPerformanceMiniCurve,
  buildWatchlistSparkline,
  computeKisPendingBuyReserved,
  isMasterSnapshotReady,
  resolveMasterWatchlistEntries,
} from '../src/pages/dashboard-helpers.ts';

test('buildWatchlistSparkline: 빈 배열·단일 원소·비정상 값(NaN/Infinity/0/음수)을 안전하게 방어한다', () => {
  const empty = buildWatchlistSparkline([]);
  assert.equal(empty.renderable, false);
  assert.equal(empty.polyline, '');
  assert.equal(empty.lastPoint, null);

  const single = buildWatchlistSparkline([72800]);
  assert.equal(single.renderable, false);
  assert.equal(single.latest, 72800);

  const allInvalid = buildWatchlistSparkline([0, -500, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]);
  assert.equal(allInvalid.renderable, false);
  assert.equal(allInvalid.polyline, '');

  const mixed = buildWatchlistSparkline([Number.NaN, 0, -100, 10000, Number.POSITIVE_INFINITY, 10500, 11000]);
  assert.equal(mixed.renderable, true);
  assert.equal(mixed.points.length, 3);
  assert.equal(mixed.trend, 'up');
  assert.equal(mixed.min, 10000);
  assert.equal(mixed.max, 11000);
  assert.equal(mixed.polyline.includes('NaN'), false);
  assert.equal(mixed.polyline.includes('Infinity'), false);
  for (const pt of mixed.points) {
    assert.equal(Number.isFinite(pt.x), true);
    assert.equal(Number.isFinite(pt.y), true);
  }
});

test('buildWatchlistSparkline: min === max 평탄 시계열과 보유 평균단가 기준선 클램프를 정확히 계산한다', () => {
  const flat = buildWatchlistSparkline([50000, 50000, 50000], { width: 100, height: 28, padY: 4 });
  assert.equal(flat.renderable, true);
  assert.equal(flat.isFlat, true);
  assert.equal(flat.trend, 'flat');
  assert.equal(flat.points.every(pt => pt.y === 14), true);
  assert.equal(flat.avgLineY, null);

  // 평탄 시계열에서 평균단가 동일/상단/하단 클램프
  const flatSame = buildWatchlistSparkline([50000, 50000], { height: 28, padY: 4, avgPrice: 50000 });
  assert.equal(flatSame.avgLineY, 14);
  assert.equal(flatSame.avgClamped, 'none');

  const flatHigh = buildWatchlistSparkline([50000, 50000], { height: 28, padY: 4, avgPrice: 55000 });
  assert.equal(flatHigh.avgLineY, 4);
  assert.equal(flatHigh.avgClamped, 'top');

  const flatLow = buildWatchlistSparkline([50000, 50000], { height: 28, padY: 4, avgPrice: 45000 });
  assert.equal(flatLow.avgLineY, 24);
  assert.equal(flatLow.avgClamped, 'bottom');

  // 변동 시계열에서 범위 내 비례 위치·상한/하한 클램프·무효 평균단가 무시
  const inRange = buildWatchlistSparkline([100, 150, 200], { height: 28, padY: 4, avgPrice: 150 });
  assert.equal(inRange.avgLineY, 14);
  assert.equal(inRange.avgClamped, 'none');

  const clampTop = buildWatchlistSparkline([100, 150, 200], { height: 28, padY: 4, avgPrice: 300 });
  assert.equal(clampTop.avgLineY, 4);
  assert.equal(clampTop.avgClamped, 'top');

  const clampBottom = buildWatchlistSparkline([100, 150, 200], { height: 28, padY: 4, avgPrice: 50 });
  assert.equal(clampBottom.avgLineY, 24);
  assert.equal(clampBottom.avgClamped, 'bottom');

  const invalidAvg = buildWatchlistSparkline([200, 180, 160], { avgPrice: -10 });
  assert.equal(invalidAvg.trend, 'down');
  assert.equal(invalidAvg.avgLineY, null);
  assert.equal(invalidAvg.avgPrice, null);

  // padX/padY가 치수의 절반 이상이면 기본 안전 패딩(4)으로 폴백해 좌표 역전을 차단한다
  const oversizedPad = buildWatchlistSparkline([100, 150, 200], {
    width: 40,
    height: 20,
    padX: 30,
    padY: 15,
    avgPrice: 150,
  });
  assert.equal(oversizedPad.renderable, true);
  assert.equal(oversizedPad.avgLineY, 10);
  for (const pt of oversizedPad.points) {
    assert.equal(pt.x >= 4 && pt.x <= 36, true);
    assert.equal(pt.y >= 4 && pt.y <= 16, true);
  }
});

test('buildAccountAllocationBar: KIS 미조회 분리(DEMO 폴백 0건), 합계 100% 정합, 0원·음수·누락 방어를 검증한다', () => {
  // KIS 미조회 시 DEMO 폴백 없이 대기 안내만 반환 ('0원' 문구 금지)
  const kisUnconfirmed = buildAccountAllocationBar({
    env: 'kis',
    confirmed: false,
    hasSnapshot: false,
    totalEquity: null,
    cash: null,
    invested: null,
  });
  assert.equal(kisUnconfirmed.available, false);
  assert.equal(kisUnconfirmed.reason, 'unconfirmed');
  assert.equal(kisUnconfirmed.emptyMessage, '전체 잔고 확인 후 자산 비중 바를 표시합니다');
  assert.equal(kisUnconfirmed.emptyMessage?.includes('0원'), false);
  assert.deepEqual(kisUnconfirmed.segments, []);

  // KIS 이전 성공값(!currentBalance) 시 최신 전체 잔고 대기 안내
  const kisStale = buildAccountAllocationBar({
    env: 'kis',
    confirmed: false,
    hasSnapshot: true,
    totalEquity: 2600,
    cash: 2000,
    invested: 600,
  });
  assert.equal(kisStale.available, false);
  assert.equal(kisStale.emptyMessage, '최신 전체 잔고 확인 후 자산 비중 바를 표시합니다');

  // KIS 전체 확인 정상: 2분할(현금 + 보유) 합계 정확히 100.0%
  const kisConfirmed = buildAccountAllocationBar({
    env: 'kis',
    confirmed: true,
    hasSnapshot: true,
    totalEquity: 2600,
    cash: 2000,
    invested: 600,
    hasSettlementCash: true,
  });
  assert.equal(kisConfirmed.available, true);
  assert.equal(kisConfirmed.totalPct, 100);
  assert.equal(kisConfirmed.segments.length, 2);
  assert.equal(kisConfirmed.segments[0].label, 'D+2 정산금');
  assert.equal(kisConfirmed.segments[1].label, '보유 종목');
  assert.equal(
    kisConfirmed.segments.reduce((sum, seg) => sum + seg.pctTenths, 0),
    1000,
  );

  // DEMO 3분할(1/3, 1/3, 1/3 반올림 경계값): 최대잔여법으로 합계 정확히 100.0% (1000 tenths)
  const demoThirds = buildAccountAllocationBar({
    env: 'demo',
    confirmed: true,
    totalEquity: 300,
    cash: 200,
    reservedCash: 100,
    invested: 100,
  });
  assert.equal(demoThirds.available, true);
  assert.equal(demoThirds.segments.length, 3);
  assert.deepEqual(
    demoThirds.segments.map(s => s.key),
    ['cash', 'reserved', 'invested'],
  );
  assert.equal(
    demoThirds.segments.reduce((sum, seg) => sum + seg.pctTenths, 0),
    1000,
  );

  // 0원 방어
  const zeroEquity = buildAccountAllocationBar({
    env: 'kis',
    confirmed: true,
    totalEquity: 0,
    cash: 0,
    invested: 0,
  });
  assert.equal(zeroEquity.available, false);
  assert.equal(zeroEquity.reason, 'zero_equity');
  assert.equal(zeroEquity.emptyMessage?.includes('평가 불가'), false);

  // D+2 음수 정산 부족 방어
  const deficit = buildAccountAllocationBar({
    env: 'kis',
    confirmed: true,
    totalEquity: 850_000,
    cash: -150_000,
    invested: 1_000_000,
    hasSettlementCash: true,
  });
  assert.equal(deficit.available, false);
  assert.equal(deficit.reason, 'deficit');

  // 현재가 누락 방어
  const unpriced = buildAccountAllocationBar({
    env: 'demo',
    confirmed: true,
    totalEquity: null,
    cash: 1_000_000,
    invested: null,
    unpricedCount: 1,
  });
  assert.equal(unpriced.available, false);
  assert.equal(unpriced.reason, 'unpriced');

  // reservedCash > cash 클램프 및 KIS 3분할(D+0 예수금 라벨 정합) 합계 100.0%
  const overReserved = buildAccountAllocationBar({
    env: 'kis',
    confirmed: true,
    totalEquity: 1_000_000,
    cash: 400_000,
    reservedCash: 900_000,
    invested: 600_000,
    hasSettlementCash: false,
  });
  assert.equal(overReserved.available, true);
  assert.equal(overReserved.segments.length, 3);
  assert.equal(overReserved.segments[0].label, '예수금 (D+0 · 정산 전)');
  assert.equal(overReserved.segments[0].amount, 0);
  assert.equal(overReserved.segments[1].amount, 400_000);
  assert.equal(
    overReserved.segments.reduce((sum, seg) => sum + seg.pctTenths, 0),
    1000,
  );

  // 예약액 미확정(null·NaN·음수·Infinity)은 가용 현금 100% 오표기 방지를 위해 Fail-Closed 보류
  for (const badReserved of [null, Number.NaN, -100, Number.POSITIVE_INFINITY]) {
    const blocked = buildAccountAllocationBar({
      env: 'kis',
      confirmed: true,
      totalEquity: 1_000_000,
      cash: 1_000_000,
      reservedCash: badReserved,
      invested: 0,
      hasSettlementCash: false,
    });
    assert.equal(blocked.available, false);
    assert.equal(blocked.reason, 'reserved_unconfirmed');
    assert.equal(blocked.emptyMessage, '미체결·불명 주문 예약액 확정 후 자산 비중을 표시합니다');
    assert.deepEqual(blocked.segments, []);
  }
});

test('computeKisPendingBuyReserved & buildDemoBaselineSummary 경계값을 검증한다', () => {
  const sampleRisk: PaperRiskSnapshot = {
    day: '20261227',
    baselineEquity: 10_000_000,
    unresolvedCount: 0,
    orders: {
      observedAt: '2026-12-27T01:00:00.000Z',
      rows: [
        { code: '005930', side: 'buy', price: 70000, remaining: 2, cancelled: false },
        { code: '000660', side: 'sell', price: 190000, remaining: 1, cancelled: false },
        { code: '035420', side: 'buy', price: 180000, remaining: 1, cancelled: true },
      ],
    },
  };
  assert.equal(computeKisPendingBuyReserved(true, sampleRisk), 140_000);
  // 활성 매수 미체결이 0건이고 주문 대조가 신선·불명 0건이면 확정 0 반환
  assert.equal(
    computeKisPendingBuyReserved(true, {
      ...sampleRisk,
      orders: { observedAt: '2026-12-27T01:00:00.000Z', rows: [] },
    }),
    0,
  );
  // 주문 대조 만료·불명 주문·orders 부재 시 확정 0이 아니라 null(미확정) 반환
  assert.equal(computeKisPendingBuyReserved(false, sampleRisk), null);
  assert.equal(computeKisPendingBuyReserved(true, { ...sampleRisk, unresolvedCount: 1 }), null);
  assert.equal(computeKisPendingBuyReserved(true, { ...sampleRisk, orders: null }), null);

  // [Major 1 반례] 지정가(70,000×2) + 시장가(단가 0×1) 혼합 미체결 시 예약액 null → 비중 바 보류(100% 오표기 차단)
  const mixedRisk: PaperRiskSnapshot = {
    ...sampleRisk,
    orders: {
      observedAt: '2026-12-27T01:00:00.000Z',
      rows: [
        { code: '005930', side: 'buy', price: 70000, remaining: 2, cancelled: false },
        { code: '000660', side: 'buy', price: 0, remaining: 1, cancelled: false },
      ],
    },
  };
  const mixedReserve = computeKisPendingBuyReserved(true, mixedRisk);
  assert.equal(mixedReserve, null);
  const mixedBar = buildAccountAllocationBar({
    env: 'kis',
    confirmed: true,
    totalEquity: 1_000_000,
    cash: 1_000_000,
    invested: 0,
    reservedCash: mixedReserve,
    hasSettlementCash: false,
  });
  assert.equal(mixedBar.available, false);
  assert.equal(mixedBar.reason, 'reserved_unconfirmed');
  assert.deepEqual(mixedBar.segments, []);

  // 지정가 단독 미체결 + D+2 미제공 시 D+0 예수금 라벨·미체결 예약 분리 정합성
  const limitOnlyBar = buildAccountAllocationBar({
    env: 'kis',
    confirmed: true,
    totalEquity: 1_000_000,
    cash: 1_000_000,
    invested: 0,
    reservedCash: computeKisPendingBuyReserved(true, sampleRisk),
    hasSettlementCash: false,
  });
  assert.equal(limitOnlyBar.available, true);
  assert.deepEqual(
    limitOnlyBar.segments.map(seg => `${seg.label} ${seg.pctText}`),
    ['예수금 (D+0 · 정산 전) 86.0%', '미체결 예약 14.0%', '보유 종목 0.0%'],
  );

  const positive = buildDemoBaselineSummary({
    confirmed: true,
    currentEquity: 12_500_000,
    startingEquity: 10_000_000,
  });
  assert.equal(positive.available, true);
  assert.equal(positive.returnPctText, '+25.00%');
  assert.equal(positive.deltaWonText, '+2,500,000원');
  assert.equal(positive.tone, 'up');

  const tinyNeg = buildDemoBaselineSummary({
    confirmed: true,
    currentEquity: 9_999_999.9,
    startingEquity: 10_000_000,
  });
  assert.equal(tinyNeg.returnPctText, '0.00%');
  assert.equal(tinyNeg.tone, '');

  const unconfirmed = buildDemoBaselineSummary({
    confirmed: false,
    currentEquity: 10_000_000,
    startingEquity: 10_000_000,
  });
  assert.equal(unconfirmed.available, false);
  assert.equal(unconfirmed.returnPctText, '미확인');
});

test('buildPerformanceMiniCurve: 빈/단일 시계열, 정상 수익·MDD 곡선, 0% 평탄·무드로다운 경계를 검증한다', () => {
  const empty = buildPerformanceMiniCurve([]);
  assert.equal(empty.renderable, false);
  assert.equal(empty.reason, 'empty');

  const single = buildPerformanceMiniCurve([
    { day: '2026-12-26', cumulativeReturnPct: 1.25, drawdownPct: 0 },
  ]);
  assert.equal(single.renderable, false);
  assert.equal(single.reason, 'single_point');
  assert.equal(single.pointCount, 1);

  const normal = buildPerformanceMiniCurve([
    { day: '2026-12-20', cumulativeReturnPct: 0.0, drawdownPct: 0.0 },
    { day: '2026-12-21', cumulativeReturnPct: 2.4, drawdownPct: 0.0 },
    { day: '2026-12-22', cumulativeReturnPct: -0.8, drawdownPct: -3.12 },
    { day: '2026-12-23', cumulativeReturnPct: 1.75, drawdownPct: -0.63 },
  ]);
  assert.equal(normal.renderable, true);
  assert.equal(normal.reason, 'ok');
  assert.equal(normal.pointCount, 4);
  assert.equal(normal.latestReturnText, '+1.75%');
  assert.equal(normal.latestTone, 'up');
  assert.equal(normal.maxDrawdownPct, -3.12);
  assert.equal(normal.maxDrawdownText, '-3.12%');
  assert.equal(normal.hasDrawdown, true);
  assert.equal(normal.returnPolyline.includes('NaN'), false);
  assert.equal(normal.drawdownPolyline.includes('NaN'), false);
  assert.equal(Number.isFinite(normal.zeroLineY ?? Number.NaN), true);

  // 0% 평탄 시계열 & 드로다운 0%
  const flatZero = buildPerformanceMiniCurve([
    { day: '2026-12-20', cumulativeReturnPct: 0, drawdownPct: 0 },
    { day: '2026-12-21', cumulativeReturnPct: 0, drawdownPct: 0 },
  ]);
  assert.equal(flatZero.renderable, true);
  assert.equal(flatZero.isFlat, true);
  assert.equal(flatZero.hasDrawdown, false);
  assert.equal(flatZero.maxDrawdownText, '0.00%');
  assert.equal(flatZero.returnPolyline.includes('NaN'), false);
  assert.equal(flatZero.drawdownPolyline.includes('NaN'), false);

  // 미세 음수 드로다운(-0.001% -> MDD 0.00% 반올림) 시 hasDrawdown과 음영 영역이 0.00%와 모순되지 않는다
  const microDd = buildPerformanceMiniCurve([
    { day: '2026-12-20', cumulativeReturnPct: 1.0, drawdownPct: 0 },
    { day: '2026-12-21', cumulativeReturnPct: 0.999, drawdownPct: -0.001 },
  ]);
  assert.equal(microDd.renderable, true);
  assert.equal(microDd.maxDrawdownText, '0.00%');
  assert.equal(microDd.hasDrawdown, false);
  assert.equal(
    microDd.points.every(pt => pt.drawdownY === microDd.drawdownBaselineY),
    true,
  );

  // [Major 2 반례] 기준 100 -> 마감 [100, 0] (shared/performance.ts의 drawdownPct: null) -> MDD -100.00% 및 음영 밴드 표시
  const zeroCloseSeries = computeDailyPerformanceSeries(
    [
      {
        day: '2026-12-20',
        completeness: 'complete',
        baselineEquity: 100,
        closingEquity: 100,
        pnlAmount: 0,
        pnlPct: 0,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
      },
      {
        day: '2026-12-21',
        completeness: 'complete',
        baselineEquity: 100,
        closingEquity: 0,
        pnlAmount: -100,
        pnlPct: -100,
        ordersCount: 0,
        filledBuyCount: 0,
        filledSellCount: 0,
      },
    ],
    null,
    'all',
  );
  assert.equal(zeroCloseSeries.points[1].cumulativeReturnPct, -100);
  assert.equal(zeroCloseSeries.points[1].drawdownPct, null);

  const zeroDropCurve = buildPerformanceMiniCurve(zeroCloseSeries.points);
  assert.equal(zeroDropCurve.renderable, true);
  assert.equal(zeroDropCurve.latestReturnText, '-100.00%');
  assert.equal(zeroDropCurve.drawdownAvailable, true);
  assert.equal(zeroDropCurve.maxDrawdownPct, -100);
  assert.equal(zeroDropCurve.maxDrawdownText, '-100.00%');
  assert.equal(zeroDropCurve.hasDrawdown, true);
  assert.equal(zeroDropCurve.drawdownPolyline.includes('NaN'), false);

  // 고점 125 이후 drawdownPct null인 100 복귀도 고점 대비 -20.00%로 복원
  const derivedPullback = buildPerformanceMiniCurve([
    { day: '2026-12-20', cumulativeReturnPct: 0, drawdownPct: 0 },
    { day: '2026-12-21', cumulativeReturnPct: 25, drawdownPct: 0 },
    { day: '2026-12-22', cumulativeReturnPct: 0, drawdownPct: null },
  ]);
  assert.equal(derivedPullback.drawdownAvailable, true);
  assert.equal(derivedPullback.maxDrawdownPct, -20);
  assert.equal(derivedPullback.maxDrawdownText, '-20.00%');
  assert.equal(derivedPullback.hasDrawdown, true);

  // 수익률·드로다운 동시 결측 구간 혼입 시 MDD를 0.00%로 위장하지 않고 '미확인'으로 분리
  const unconfirmedGap = buildPerformanceMiniCurve([
    { day: '2026-12-20', cumulativeReturnPct: null, drawdownPct: null },
    { day: '2026-12-21', cumulativeReturnPct: -0.5, drawdownPct: -0.5 },
    { day: '2026-12-22', cumulativeReturnPct: Number.NaN, drawdownPct: -1.0 },
    { day: '2026-12-23', cumulativeReturnPct: -2.25, drawdownPct: -2.25 },
  ]);
  assert.equal(unconfirmedGap.renderable, true);
  assert.equal(unconfirmedGap.pointCount, 2);
  assert.equal(unconfirmedGap.latestTone, 'down');
  assert.equal(unconfirmedGap.latestReturnText, '-2.25%');
  assert.equal(unconfirmedGap.drawdownAvailable, false);
  assert.equal(unconfirmedGap.maxDrawdownPct, null);
  assert.equal(unconfirmedGap.maxDrawdownText, '미확인');
  assert.equal(unconfirmedGap.hasDrawdown, false);
  assert.equal(unconfirmedGap.drawdownPolyline, '');
  assert.equal(unconfirmedGap.returnPolyline.includes('NaN'), false);
});

test('buildMasterWatchlistLookup & resolveMasterWatchlistEntries: 한글 종목명·시장 배지 매핑 및 오프라인·미매핑 폴백을 검증한다', () => {
  const snapshot: Pick<MasterDataSnapshot, 'instruments' | 'removed'> = {
    instruments: [
      { code: '036930', isin: 'KR7036930006', name: '주성엔지니어링', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', sector: '기계·장비' },
      { code: '009150', isin: 'KR7009150004', name: '삼성전기', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자' },
      { code: '102110', isin: 'KR7102110004', name: 'TIGER 200', exchange: 'KOSPI', kind: 'etf', group: 'EF' },
    ],
    removed: [
      { code: '036930', isin: 'KR7036930006', name: '구버전이름', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', removedAt: '2026-01-01T00:00:00.000Z' },
      { code: '123456', isin: 'KR7123456000', name: '제외테스트종목', exchange: 'KOSPI', kind: 'stock', group: 'ST', removedAt: '2026-01-01T00:00:00.000Z' },
    ],
  };

  const lookup = buildMasterWatchlistLookup(snapshot);
  const resolved = resolveMasterWatchlistEntries(['036930', '009150', '102110', '123456', '999999'], lookup);

  assert.equal(resolved.length, 5);
  // 현행 instruments가 removed보다 우선한다
  assert.deepEqual(resolved[0], {
    code: '036930',
    resolved: true,
    name: '주성엔지니어링',
    marketBadge: 'KOSDAQ',
    exchange: 'KOSDAQ',
    kind: 'stock',
    removed: false,
    tradingHalted: false,
    liquidation: false,
  });
  assert.equal(resolved[1].name, '삼성전기');
  assert.equal(resolved[1].marketBadge, 'KOSPI');
  assert.equal(resolved[2].name, 'TIGER 200');
  assert.equal(resolved[2].marketBadge, 'ETF');
  assert.equal(resolved[2].exchange, 'KOSPI');
  assert.equal(resolved[3].name, '제외테스트종목');
  assert.equal(resolved[3].removed, true);
  // 미수록 코드는 안전 폴백
  assert.deepEqual(resolved[4], {
    code: '999999',
    resolved: false,
    name: null,
    marketBadge: null,
    exchange: null,
    kind: null,
    removed: false,
    tradingHalted: false,
    liquidation: false,
  });

  // 오프라인(null lookup) 폴백
  const offline = resolveMasterWatchlistEntries(['036930', '009150'], null);
  assert.equal(offline.every(item => !item.resolved && item.name === null && item.marketBadge === null), true);
  assert.deepEqual(offline.map(item => item.code), ['036930', '009150']);

  // isMasterSnapshotReady: 빈 sources·loading·error·항목 0건은 미준비(false), 전체 ready+유효 항목만 true
  assert.equal(isMasterSnapshotReady(null), false);
  assert.equal(isMasterSnapshotReady({ instruments: [], removed: [], sources: [] }), false);
  assert.equal(
    isMasterSnapshotReady({
      instruments: snapshot.instruments,
      removed: [],
      sources: [
        { exchange: 'KOSPI', source: 'x', phase: 'loading', observedAt: '2026-12-27T00:00:00.000Z', lastSuccessAt: null, error: null, sha256: null, count: 0 },
      ],
    }),
    false,
  );
  assert.equal(
    isMasterSnapshotReady({
      instruments: snapshot.instruments,
      removed: [],
      sources: [
        { exchange: 'KOSPI', source: 'x', phase: 'error', observedAt: '2026-12-27T00:00:00.000Z', lastSuccessAt: null, error: 'err', sha256: null, count: 0 },
      ],
    }),
    false,
  );
  assert.equal(
    isMasterSnapshotReady({
      instruments: [],
      removed: [],
      sources: [
        { exchange: 'KOSPI', source: 'x', phase: 'ready', observedAt: '2026-12-27T00:00:00.000Z', lastSuccessAt: '2026-12-27T00:00:00.000Z', error: null, sha256: null, count: 0 },
      ],
    }),
    false,
  );
  assert.equal(
    isMasterSnapshotReady({
      instruments: snapshot.instruments,
      removed: [],
      sources: [
        { exchange: 'KOSPI', source: 'x', phase: 'ready', observedAt: '2026-12-27T00:00:00.000Z', lastSuccessAt: '2026-12-27T00:00:00.000Z', error: null, sha256: null, count: 2 },
        { exchange: 'KOSDAQ', source: 'y', phase: 'ready', observedAt: '2026-12-27T00:00:00.000Z', lastSuccessAt: '2026-12-27T00:00:00.000Z', error: null, sha256: null, count: 1 },
      ],
    }),
    true,
  );
});
