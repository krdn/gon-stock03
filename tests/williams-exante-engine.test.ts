import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { addDays } from '../shared/market-data.ts';
import type { MacroObservation } from '../shared/macro-history.ts';
import {
  buildExAnteExecutionPlan,
  classifyExAnteRegime,
  evaluateExAnteDailySignal,
  findLastIndexStrictlyBefore,
  runWilliamsExAnteResearch,
  type ExAnteMacroInputs,
} from '../src/pages/williams-exante-engine.ts';
import {
  runWilliamsResearch,
  type WilliamsBarInput,
} from '../src/pages/williams-research-engine.ts';

/** 결정론적 테스트용 KRX/매크로 데이터셋 생성기 (`2025-05-15 ~ 2026-12-04`). */
function generateExAnteSyntheticDataset(startYmd = '20250515', endYmd = '20261204'): {
  baseBars: WilliamsBarInput[];
  leverageBars: WilliamsBarInput[];
  fxBars: WilliamsBarInput[];
  macro: ExAnteMacroInputs;
} {
  const baseBars: WilliamsBarInput[] = [];
  const leverageBars: WilliamsBarInput[] = [];
  const fxBars: WilliamsBarInput[] = [];
  const spx: MacroObservation[] = [];
  const ndx: MacroObservation[] = [];
  const vix: MacroObservation[] = [];
  const dgs10: MacroObservation[] = [];

  let cursor = startYmd;
  let basePrice = 34_000;
  let levPrice = 18_500;
  let fxPrice = 13_800;
  let spxVal = 5_800;
  let ndxVal = 18_800;
  let idx = 0;

  while (cursor <= endYmd) {
    const [y, m, d] = [
      Number(cursor.slice(0, 4)),
      Number(cursor.slice(4, 6)),
      Number(cursor.slice(6, 8)),
    ];
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow !== 0 && dow !== 6) {
      const cycle = Math.sin(idx * 0.21);
      const baseGap = idx % 9 === 0 ? 0.004 : idx % 13 === 0 ? 0.024 : idx % 11 === 0 ? -0.018 : 0.001;
      const open = Math.round((basePrice * (1 + baseGap)) / 5) * 5;
      const move = cycle * 390 + (idx % 4 === 0 ? 320 : -90) + 40;
      const close = Math.max(8_000, Math.round((open + move) / 5) * 5);
      // NR7/NR4 수축일과 Wide Range 소진일이 고루 발생하도록 변동폭 변조
      const extraHigh = idx % 7 === 0 ? 45 : idx % 15 === 0 ? 850 : 210 + (idx % 3) * 80;
      const extraLow = idx % 7 === 0 ? 35 : 110 + (idx % 2) * 55;
      const high = Math.max(open, close) + extraHigh;
      const low = Math.max(2_000, Math.min(open, close) - extraLow);
      const volume = 2_000_000 + (idx % 5 === 0 ? 1_200_000 : (idx % 4) * 180_000);

      baseBars.push({ date: cursor, open, high, low, close, volume });
      basePrice = close;

      // 122630 레버리지 (약 2배 탄력 변동)
      const levOpen = Math.round((levPrice * (1 + baseGap * 1.9)) / 5) * 5;
      const levClose = Math.max(4_000, Math.round((levOpen + move * 1.15) / 5) * 5);
      const levHigh = Math.max(levOpen, levClose) + Math.round(extraHigh * 1.25);
      const levLow = Math.max(2_000, Math.min(levOpen, levClose) - Math.round(extraLow * 1.2));
      leverageBars.push({
        date: cursor,
        open: levOpen,
        high: levHigh,
        low: levLow,
        close: levClose,
        volume: volume * 2,
      });
      levPrice = levClose;

      // 261240 달러선물 (역상관 경향)
      const fxMove = -cycle * 45 + (idx % 6 === 0 ? 55 : -15);
      const fxOpen = Math.round(fxPrice / 5) * 5;
      const fxClose = Math.max(9_000, Math.round((fxOpen + fxMove) / 5) * 5);
      fxBars.push({
        date: cursor,
        open: fxOpen,
        high: Math.max(fxOpen, fxClose) + 40,
        low: Math.min(fxOpen, fxClose) - 40,
        close: fxClose,
        volume: 800_000,
      });
      fxPrice = fxClose;

      // 미국 매크로 시계열
      const usRet = cycle * 0.008 + (idx % 5 === 0 ? 0.006 : -0.002);
      spxVal = Math.max(3000, spxVal * (1 + usRet));
      ndxVal = Math.max(10000, ndxVal * (1 + usRet * 1.2));
      const vixLevel = idx % 17 === 0 ? 27.5 : idx % 3 === 0 ? 15.8 : 19.4;
      const dgsLevel = 4.2 + Math.sin(idx * 0.15) * 0.25 + (idx % 19 === 0 ? 0.12 : 0);

      spx.push({ date: cursor, value: Number(spxVal.toFixed(2)) });
      ndx.push({ date: cursor, value: Number(ndxVal.toFixed(2)) });
      vix.push({ date: cursor, value: Number(vixLevel.toFixed(2)) });
      dgs10.push({ date: cursor, value: Number(dgsLevel.toFixed(2)) });

      idx += 1;
    }
    cursor = addDays(cursor, 1);
  }

  return {
    baseBars,
    leverageBars,
    fxBars,
    macro: { SP500: spx, NASDAQCOM: ndx, VIXCLS: vix, DGS10: dgs10 },
  };
}

test('시차 무결성 검증: SP500/NASDAQ/VIX는 엄격 불등호(usDate < T), 연준 H.15 DGS10은 추가 1영업일 래그(T-2 이하)만 참조한다', () => {
  const ds = generateExAnteSyntheticDataset('20251001', '20260320');
  const targetEvalDate = '20260310'; // 화요일

  // 20260309(월, T-1)의 DGS10은 한국 20260310 09:00 KST 장전에 미공표 상태이므로 건너뛰어야 함!
  // 20260309 DGS10과 20260310(당일) 전 매크로에 극단적 오염값을 주입해도 20260310 사전 점수는 불변이어야 한다.
  const cleanReport = runWilliamsExAnteResearch({
    ...ds,
    config: { evalFrom: '20260302', evalTo: '20260316', baselineId: 'baseline_b_raw' },
  });
  const cleanSig = cleanReport.dailySignals.find(s => s.date === targetEvalDate)!;
  assert.ok(cleanSig, 'target evaluation signal must exist');
  assert.equal(cleanSig.matchedDates.spxDate, '20260309'); // usDate < 20260310 최신 영업일
  assert.equal(cleanSig.matchedDates.ndxDate, '20260309');
  assert.equal(cleanSig.matchedDates.vixDate, '20260309');
  assert.equal(cleanSig.matchedDates.dgs10SkippedLatestBeforeT, '20260309'); // 건너뛴 미공표 T-1
  assert.equal(cleanSig.matchedDates.dgs10Date, '20260306'); // H.15 확정 T-2 금요일!

  // 오염 실험: 당일(20260310) SP500/NASDAQ/VIX 폭락 및 T-1(20260309) DGS10 +50.0%p 발작 주입
  const mutatedMacro: ExAnteMacroInputs = {
    SP500: ds.macro.SP500!.map(o => (o.date >= '20260310' ? { ...o, value: 100 } : o)),
    NASDAQCOM: ds.macro.NASDAQCOM!.map(o => (o.date >= '20260310' ? { ...o, value: 100 } : o)),
    VIXCLS: ds.macro.VIXCLS!.map(o => (o.date >= '20260310' ? { ...o, value: 99 } : o)),
    DGS10: ds.macro.DGS10!.map(o =>
      o.date === '20260309' || o.date >= '20260310' ? { ...o, value: 99.99 } : o,
    ),
  };

  const mutatedReport = runWilliamsExAnteResearch({
    ...ds,
    macro: mutatedMacro,
    config: { evalFrom: '20260302', evalTo: '20260316', baselineId: 'baseline_b_raw' },
  });
  const mutatedSig = mutatedReport.dailySignals.find(s => s.date === targetEvalDate)!;

  assert.equal(mutatedSig.macroScore, cleanSig.macroScore);
  assert.equal(mutatedSig.rateFxPart, cleanSig.rateFxPart);
  assert.equal(mutatedSig.totalScore, cleanSig.totalScore);
  assert.equal(mutatedSig.matchedDates.dgs10Date, '20260306');

  // 반대로 실제 확정일인 20260306(T-2)의 DGS10이 급등(+0.25%p)했을 때는 정확히 20260310에 반영됨을 확인
  const tMinus2ShockMacro: ExAnteMacroInputs = {
    ...ds.macro,
    DGS10: ds.macro.DGS10!.map(o => (o.date === '20260306' ? { ...o, value: o.value + 0.5 } : o)),
  };
  const shockReport = runWilliamsExAnteResearch({
    ...ds,
    macro: tMinus2ShockMacro,
    config: { evalFrom: '20260302', evalTo: '20260316', baselineId: 'baseline_b_raw' },
  });
  const shockSig = shockReport.dailySignals.find(s => s.date === targetEvalDate)!;
  assert.equal(shockSig.rateFxPart, -0.5);
});

test('10일 신선도 달력일 가드: 매칭 관측일과 평가일 차이가 10일 이하이면 정상 반영하고 10일 초과(>=11일)이면 중립 0 및 지연 메타데이터로 집계한다', () => {
  const ds = generateExAnteSyntheticDataset('20251001', '20260325');
  // 2026-03-05 이후 매크로 데이터가 끊긴 상황 시뮬레이션:
  // - 평가일 2026-03-15(가정) / 2026-03-13(금, 8일 차이 <= 10 -> 신선)
  // - 평가일 2026-03-16(월, 11일 차이 > 10 -> 지연 stale 중립!)
  const truncatedMacro: ExAnteMacroInputs = {
    SP500: ds.macro.SP500!.filter(o => o.date <= '20260305'),
    NASDAQCOM: ds.macro.NASDAQCOM!.filter(o => o.date <= '20260305'),
    VIXCLS: ds.macro.VIXCLS!.filter(o => o.date <= '20260305').map(o =>
      o.date === '20260305' ? { ...o, value: 35.0 } : o,
    ),
    DGS10: ds.macro.DGS10!.filter(o => o.date <= '20260305'),
  };

  const rep = runWilliamsExAnteResearch({
    baseBars: ds.baseBars,
    leverageBars: ds.leverageBars,
    fxBars: [], // 261240 미제공 시 환율 중립 폴백 동시 검증
    macro: truncatedMacro,
    config: { evalFrom: '20260312', evalTo: '20260320', baselineId: 'baseline_b_raw' },
  });

  const sigFresh = rep.dailySignals.find(s => s.date === '20260313')!; // 20260313 - 20260305 = 8일 (<= 10)
  assert.equal(sigFresh.staleFlags.vixStale, false);
  assert.equal(sigFresh.vixPart, -1.0); // VIX 35.0 정상 반영

  const sigStale = rep.dailySignals.find(s => s.date === '20260316')!; // 20260316 - 20260305 = 11일 (> 10)
  assert.equal(sigStale.staleFlags.spxStale, true);
  assert.equal(sigStale.staleFlags.ndxStale, true);
  assert.equal(sigStale.staleFlags.vixStale, true);
  assert.equal(sigStale.usMomentumPart, 0);
  assert.equal(sigStale.vixPart, 0);
  assert.equal(sigStale.macroScore, 0); // 전 매크로 지연 + FX 미제공 -> 완전 중립 0!

  const vixFreshStat = rep.dataSummary.freshness.find(f => f.id === 'VIXCLS')!;
  assert.ok(vixFreshStat.staleNeutralDays >= 5);
  assert.ok(vixFreshStat.maxCalendarLagDays >= 11);

  const fxFreshStat = rep.dataSummary.freshness.find(f => f.id === 'FX_261240')!;
  assert.equal(fxFreshStat.provided, false);
  assert.equal(fxFreshStat.missingNeutralDays, rep.dataSummary.eligibleTradingDays);
});

test('미래 참조 0건 증명: 당일 high·low·close·volume을 극단적으로 변조해도 당일 아침 사전 점수·레짐·동적 K·비중·스위칭 계획이 비트 단위로 100% 동일하다', () => {
  const ds = generateExAnteSyntheticDataset('20250515', '20261204');
  const repOriginal = runWilliamsExAnteResearch({
    ...ds,
    config: { evalFrom: '20260101', evalTo: '20261130', baselineId: 'baseline_a_sma60' },
  });

  // 특정 평가일 T('20260615')의 open은 그대로 두고 당일 high, low, close, volume만 극단적으로 변조
  const targetDay = repOriginal.dailySignals[100].date;
  const tamperedBase = ds.baseBars.map(b =>
    b.date === targetDay
      ? {
          ...b,
          high: b.open * 5,
          low: Math.max(1, Math.floor(b.open * 0.2)),
          close: b.open * 4,
          volume: 999_999_999,
        }
      : b,
  );

  const repTampered = runWilliamsExAnteResearch({
    ...ds,
    baseBars: tamperedBase,
    config: { evalFrom: '20260101', evalTo: '20261130', baselineId: 'baseline_a_sma60' },
  });

  const origSig = repOriginal.dailySignals.find(s => s.date === targetDay)!;
  const tampSig = repTampered.dailySignals.find(s => s.date === targetDay)!;

  assert.deepEqual(tampSig, origSig);

  const origPlan = buildExAnteExecutionPlan({
    signal: origSig,
    activeAxes: ['macro', 'micro', 'gap'],
    baseKToday: 0.5,
    enableAggressiveHoldExtension: true,
    usesLeverageSwitching: true,
  });
  const tampPlan = buildExAnteExecutionPlan({
    signal: tampSig,
    activeAxes: ['macro', 'micro', 'gap'],
    baseKToday: 0.5,
    enableAggressiveHoldExtension: true,
    usesLeverageSwitching: true,
  });
  assert.deepEqual(tampPlan, origPlan);
});

test('동일 표본 집합 정렬, 1차 엔진 Baseline 정합성, 하위 기간 경계 복리·원화 보존 항등식 및 버킷 누적 손익 일치 검증', () => {
  const ds = generateExAnteSyntheticDataset('20250515', '20261204');

  // 1) 완전 워밍업에서 1차 리서치 엔진 수치와 Step 0(Baseline B 순수 원형 / Baseline A SMA 60)가 100% 일치
  const phase1 = runWilliamsResearch(ds.baseBars, {
    evalFrom: '20260101',
    evalTo: '20261130',
  });
  const phase1Sma60 = phase1.sensitivity.cells.find(
    c => c.rowId === 'k_0.5' && c.colId === 'sma_60',
  )!;

  const exAnteRaw = runWilliamsExAnteResearch({
    ...ds,
    config: { evalFrom: '20260101', evalTo: '20261130', baselineId: 'baseline_b_raw' },
  });
  const exAnteSma60 = runWilliamsExAnteResearch({
    ...ds,
    config: { evalFrom: '20260101', evalTo: '20261130', baselineId: 'baseline_a_sma60' },
  });

  assert.ok(
    Math.abs(exAnteRaw.stepMap.step0_baseline.returnPct - phase1.strategies.williamsRaw.returnPct) <
      1e-9,
  );
  assert.equal(
    exAnteRaw.stepMap.step0_baseline.tradeCount,
    phase1.strategies.williamsRaw.tradeCount,
  );
  assert.ok(Math.abs(exAnteSma60.stepMap.step0_baseline.returnPct - phase1Sma60.returnPct) < 1e-9);

  // 2) 버킷 단조성 표의 4개 레짐 일수 합 === 유효 평가 거래일 수, 누적 손익 합 === 순수 원형 총순손익
  const bucketDaySum = exAnteSma60.bucketMonotonicity.reduce((s, r) => s + r.dayCount, 0);
  const bucketTradeSum = exAnteSma60.bucketMonotonicity.reduce(
    (s, r) => s + r.unconditionalTradeCount,
    0,
  );
  const bucketPnlSum = exAnteSma60.bucketMonotonicity.reduce(
    (s, r) => s + r.unconditionalCumulativeNetProfitWon,
    0,
  );
  assert.equal(bucketDaySum, exAnteSma60.dataSummary.eligibleTradingDays);
  assert.equal(bucketTradeSum, exAnteRaw.stepMap.step0_baseline.tradeCount);
  assert.ok(Math.abs(bucketPnlSum - exAnteRaw.stepMap.step0_baseline.netProfitWon) < 1e-4);

  // 3) 6개 단계 전원: 원화 손익 보존 항등식 및 전반기·후반기 경계 포지션 복리/거래수 무누락 항등식 검증
  for (const rep of [exAnteRaw, exAnteSma60]) {
    for (const step of rep.steps) {
      assert.equal(step.eligibleTradingDays, rep.dataSummary.eligibleTradingDays);
      const sumPnl = step.trades.reduce((s, t) => s + t.netProfitWon, 0);
      assert.ok(
        Math.abs(rep.config.capital + sumPnl - step.finalEquity) < 1e-4,
        `${step.id} PnL conservation failed`,
      );

      const [sub1, sub2] = step.subPeriods;
      assert.equal(
        sub1.tradeCount + sub2.tradeCount,
        step.tradeCount,
        `${step.id} sub-period trade count mismatch`,
      );
      const compoundedPct =
        ((1 + sub1.returnPct / 100) * (1 + sub2.returnPct / 100) - 1) * 100;
      assert.ok(
        Math.abs(compoundedPct - step.returnPct) < 1e-6,
        `${step.id} sub-period compounded return mismatch (${compoundedPct} vs ${step.returnPct})`,
      );
    }
  }

  // 4) 워밍업 부족 단기 데이터셋(초반 35봉만 존재 -> SMA 60 충족 전 25거래일 제외):
  //    Step 0(Baseline)을 포함한 6단계 전체가 동일하게 초반 25거래일을 제외하고 같은 eligibleTradingDays를 공유해야 함
  const shortDs = generateExAnteSyntheticDataset('20251110', '20260630');
  const shortRep = runWilliamsExAnteResearch({
    ...shortDs,
    config: { evalFrom: '20260101', evalTo: '20260615', baselineId: 'baseline_a_sma60' },
  });
  assert.ok(shortRep.dataSummary.excludedWarmupEvalDays > 0);
  for (const step of shortRep.steps) {
    assert.equal(step.eligibleTradingDays, shortRep.dataSummary.eligibleTradingDays);
    for (const t of step.trades) {
      assert.ok(t.entryDate >= shortRep.dataSummary.firstEligibleDate);
    }
  }
});

test('단일 포지션 상태머신(2일 보유 연장 중 중복 진입 금지) 및 Step 5 KODEX 레버리지(122630) 실제 OHLC 체결·결측 스킵 검증', () => {
  // 25봉 워밍업 + 4봉 평가 구간을 정밀 구성하여 강세(aggressive >= +1.5) 조건을 정확히 유도
  const baseBars: WilliamsBarInput[] = [];
  const levBars: WilliamsBarInput[] = [];
  const fxBars: WilliamsBarInput[] = [];
  const spx: MacroObservation[] = [];
  const ndx: MacroObservation[] = [];
  const vix: MacroObservation[] = [];
  const dgs10: MacroObservation[] = [];

  let cursor = '20251120';
  for (let i = 0; i < 25; i++) {
    // 워밍업 구간: 일반 변동폭 400원, 거래량 1,000,000, 달러선물 하락 추세(원화 강세), 미 증시 완만 상승
    baseBars.push({
      date: cursor,
      open: 30_000,
      high: 30_400,
      low: 30_000,
      close: 30_200,
      volume: 1_000_000,
    });
    levBars.push({
      date: cursor,
      open: 20_000,
      high: 20_400,
      low: 20_000,
      close: 20_200,
      volume: 2_000_000,
    });
    fxBars.push({
      date: cursor,
      open: 14_000 - i * 10,
      high: 14_020 - i * 10,
      low: 13_980 - i * 10,
      close: 13_990 - i * 10,
      volume: 500_000,
    });
    spx.push({ date: cursor, value: 6000 + i * 10 });
    ndx.push({ date: cursor, value: 20000 + i * 35 });
    vix.push({ date: cursor, value: 16.0 });
    dgs10.push({ date: cursor, value: 4.2 });
    cursor = addDays(cursor, 1);
  }

  // 마지막 워밍업 봉(직전 거래일 T-1): NR7 수축(폭 100원 <= 400원) + 상단 마감(IBS=0.90) + 거래량 1.5배 -> microScore = +2.0!
  const lastWarmIdx = baseBars.length - 1;
  const prevDate = baseBars[lastWarmIdx].date;
  baseBars[lastWarmIdx] = {
    date: prevDate,
    open: 30_200,
    high: 30_300,
    low: 30_200,
    close: 30_290,
    volume: 1_500_000,
  };
  levBars[lastWarmIdx] = {
    date: prevDate,
    open: 20_200,
    high: 20_400, // prevLevRange = 200원
    low: 20_200,
    close: 20_380,
    volume: 3_000_000,
  };
  spx[lastWarmIdx] = { date: prevDate, value: 6400 }; // 강한 상승 -> macroScore >= +1.5
  ndx[lastWarmIdx] = { date: prevDate, value: 21500 };

  // 평가 구간 4거래일: Day1(진입일), Day2(보유 중 또 돌파 발생일 - 중복 진입 금지!), Day3(2일 만기 시가 청산일), Day4(여유)
  const d1 = cursor;
  const d2 = addDays(d1, 1);
  const d3 = addDays(d2, 1);
  const d4 = addDays(d3, 1);

  baseBars.push(
    // Day 1: 시가 갭 +0.36%(+0.5점) -> totalScore >= +3.5 (aggressive!), 돌파 체결!
    { date: d1, open: 30_400, high: 30_700, low: 30_350, close: 30_650, volume: 1_800_000 },
    // Day 2: 보유 1일차에 또 강한 고가 돌파가 발생하지만 2일 보유 중이므로 절대 중복 진입하면 안 됨!
    { date: d2, open: 30_700, high: 31_300, low: 30_650, close: 31_200, volume: 1_900_000 },
    // Day 3: 2거래일 만기 도래 -> 아침 시가(31,250원 / 레버리지 22,100원)에 정상 청산!
    { date: d3, open: 31_250, high: 31_260, low: 31_100, close: 31_150, volume: 1_100_000 },
    { date: d4, open: 31_150, high: 31_160, low: 31_000, close: 31_050, volume: 1_000_000 },
  );

  levBars.push(
    // Day 1: 122630 시가 20,500 + dynamicK(0.38)*200 = 20,576 -> 5원 호가 올림 triggerPrice = 20,580원!
    { date: d1, open: 20_500, high: 21_100, low: 20_450, close: 21_000, volume: 3_500_000 },
    { date: d2, open: 21_050, high: 22_000, low: 21_000, close: 21_950, volume: 3_800_000 },
    { date: d3, open: 22_100, high: 22_150, low: 21_800, close: 21_900, volume: 2_200_000 },
    { date: d4, open: 21_900, high: 21_920, low: 21_700, close: 21_750, volume: 2_000_000 },
  );

  for (const d of [d1, d2, d3, d4]) {
    fxBars.push({ date: d, open: 13_700, high: 13_720, low: 13_680, close: 13_690, volume: 500_000 });
    spx.push({ date: d, value: 6450 });
    ndx.push({ date: d, value: 21650 });
    vix.push({ date: d, value: 15.5 });
    dgs10.push({ date: d, value: 4.18 });
  }

  const rep = runWilliamsExAnteResearch({
    baseBars,
    leverageBars: levBars,
    fxBars,
    macro: { SP500: spx, NASDAQCOM: ndx, VIXCLS: vix, DGS10: dgs10 },
    config: {
      evalFrom: d1,
      evalTo: d3,
      baselineId: 'baseline_b_raw',
      enableAggressiveHoldExtension: true,
      enableLeverageSwitching: true,
    },
  });

  // Step 4 (1배수 통합): Day 1에 069500 진입 -> Day 2 중복 진입 없이 보유 -> Day 3 시가(31,250) 청산 (총 1건, holdingDays=2)
  const step4 = rep.stepMap.step4_combined_1x;
  assert.equal(step4.tradeCount, 1);
  assert.equal(step4.trades[0].executedCode, '069500');
  assert.equal(step4.trades[0].entryDate, d1);
  assert.equal(step4.trades[0].exitDate, d3);
  assert.equal(step4.trades[0].holdingDays, 2);
  assert.equal(step4.trades[0].effectiveK, 0.38); // 0.50 - 0.12
  assert.equal(step4.trades[0].exitRefPrice, 31_250);

  // Step 5 (레버리지 스위칭): Day 1에 122630 자체 OHLC(triggerPrice = 20,580원)로 체결 -> Day 3 122630 시가(22,100) 청산!
  const step5 = rep.stepMap.step5_combined_leverage;
  assert.equal(step5.tradeCount, 1);
  assert.equal(step5.leverageTradeCount, 1);
  assert.equal(step5.skippedMissingLeverageBars, 0);
  assert.equal(step5.trades[0].executedCode, '122630');
  assert.equal(step5.trades[0].isLeverageAsset, true);
  assert.equal(step5.trades[0].triggerPrice, 20_580);
  assert.equal(step5.trades[0].exitRefPrice, 22_100);

  // 결측 스킵 테스트: Day 1의 122630 봉이 결측일 때 069500으로 대체하지 않고 진입을 스킵하며 skippedMissingLeverageBars === 1 기록
  const repMissingLev = runWilliamsExAnteResearch({
    baseBars,
    leverageBars: levBars.filter(b => b.date !== d1),
    fxBars,
    macro: { SP500: spx, NASDAQCOM: ndx, VIXCLS: vix, DGS10: dgs10 },
    config: {
      evalFrom: d1,
      evalTo: d1, // Day 1 단독 평가
      baselineId: 'baseline_b_raw',
      enableAggressiveHoldExtension: true,
      enableLeverageSwitching: true,
    },
  });
  assert.equal(repMissingLev.stepMap.step5_combined_leverage.tradeCount, 0);
  assert.equal(repMissingLev.stepMap.step5_combined_leverage.skippedMissingLeverageBars, 1);
});

test('레짐 등급 경계값 매핑 및 이진 탐색 헬퍼가 정확히 동작한다', () => {
  assert.equal(classifyExAnteRegime(1.5), 'aggressive');
  assert.equal(classifyExAnteRegime(1.49), 'normal');
  assert.equal(classifyExAnteRegime(0.0), 'normal');
  assert.equal(classifyExAnteRegime(-0.01), 'cautious');
  assert.equal(classifyExAnteRegime(-1.49), 'cautious');
  assert.equal(classifyExAnteRegime(-1.5), 'veto');
  assert.equal(classifyExAnteRegime(-3.5), 'veto');

  const dates = [{ date: '20260102' }, { date: '20260105' }, { date: '20260106' }];
  assert.equal(findLastIndexStrictlyBefore(dates, '20260102'), -1);
  assert.equal(findLastIndexStrictlyBefore(dates, '20260105'), 0);
  assert.equal(findLastIndexStrictlyBefore(dates, '20260106'), 1);
  assert.equal(findLastIndexStrictlyBefore(dates, '20260110'), 2);

  // R2 구조적 보장: evaluateExAnteDailySignal에 당일 이상 날짜가 섞인 priorBaseBars 전달 시 즉시 시차 무결성 예외 발생
  assert.throws(
    () =>
      evaluateExAnteDailySignal({
        todayOpenOnly: { date: '20260105', open: 30_000 },
        priorBaseBars: [
          { date: '20260105', open: 30_000, high: 30_500, low: 29_900, close: 30_200, volume: 1000 },
        ],
        priorBaseRanges: [600],
        priorBaseVolumes: [1000],
        spxObs: [],
        spxValues: [],
        ndxObs: [],
        vixObs: [],
        dgs10Obs: [],
        fxBars: [],
        fxCloses: [],
      }),
    /Point-in-Time 시차 무결성 위반/,
  );
});

test('신규 2단계 모듈 및 화면·브리지 전체에 금지된 억제 주석이 0건이며 프론트엔드/엔진 내 기기 시계 직접 호출이 0건이다', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const frontendAndEngineFiles = [
    'src/pages/williams-exante-engine.ts',
    'src/pages/williams-research-engine.ts',
    'src/pages/WilliamsResearch.tsx',
  ];
  const allCheckedFiles = [
    ...frontendAndEngineFiles,
    'shared/macro-history.ts',
    'server/macro-history.ts',
  ];

  const suppressionPatterns = [
    new RegExp('@' + 'ts-ignore'),
    new RegExp('@' + 'ts-expect-error'),
    new RegExp('eslint-' + 'disable'),
  ];
  const clockPatterns = [/\bnew\s+Date\s*\(/, /\bDate\.now\s*\(/];

  for (const rel of allCheckedFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const pat of suppressionPatterns) {
      assert.equal(pat.test(content), false, `${rel} contains forbidden suppression: ${String(pat)}`);
    }
  }

  for (const rel of frontendAndEngineFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const pat of clockPatterns) {
      assert.equal(pat.test(content), false, `${rel} contains direct clock call: ${String(pat)}`);
    }
  }
});
