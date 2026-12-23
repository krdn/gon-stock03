import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captureWindowPriority,
  classifyDailyCaptureWindow,
  isAfterRegularPostCloseWindow,
  isWithinRegularPostCloseWindow,
  resolveEffectiveDailyRunCaptureWindow,
} from '../shared/trading-policy.ts';
import { dailyRunSchema } from '../shared/data-inventory.ts';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import type { DailyCaptureWindow, DailyRun, StoredBar } from '../shared/market-data.ts';
import type { ConnectionState } from '../shared/model.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY, type PaperAutopilotSignalBook } from '../shared/paper-autopilot.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { Store } from '../server/store.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime } from '../server/realtime.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import {
  buildAutopilotSignalBook,
  loadConfirmedPriorBars,
  loadConfirmedPriorBarsWithMeta,
} from '../server/autopilot/signal-book.ts';
import {
  compareQualifiedDailyRuns,
  shouldReplaceConfirmedSeries,
} from '../server/confirmed-bars.ts';
import { getChartSymbolPayload } from '../server/chart-data.ts';

const testCreds = {
  key: 'test-key',
  secret: 'test-secret',
  account: '50123456',
  product: '01',
};

function makeTradingBars(
  code: string,
  from: string,
  to: string,
  overrides?: { lastClose?: number; lastLow?: number; lastHigh?: number; collectedAt?: string },
): StoredBar[] {
  const dates = krxTradingDates(from, to);
  const collectedAt = overrides?.collectedAt ?? '2026-12-22T06:45:00.000Z';
  return dates.map((date, idx) => {
    const isLast = idx === dates.length - 1;
    const base = 50_000 + idx * 100;
    const open = base;
    const high = isLast && overrides?.lastHigh !== undefined ? overrides.lastHigh : base + 500;
    const low = isLast && overrides?.lastLow !== undefined ? overrides.lastLow : base - 500;
    const close = isLast && overrides?.lastClose !== undefined ? overrides.lastClose : base + 100;
    return {
      code,
      date,
      open,
      high,
      low,
      close,
      volume: 100_000 + idx * 1_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt,
    };
  });
}

function makePassedDailyRun(params: {
  id?: string;
  code: string;
  bars: readonly StoredBar[];
  captureDate: string;
  startedAt: string;
  observedAt?: string;
  captureWindow?: DailyCaptureWindow;
  triggerSource?: DailyRun['triggerSource'];
}): DailyRun {
  const observedAt = params.observedAt ?? params.startedAt;
  return {
    id: params.id ?? randomUUID(),
    code: params.code,
    from: params.bars[0]!.date,
    to: params.bars.at(-1)!.date,
    adjustment: 'raw',
    triggerSource: params.triggerSource ?? 'post_close_sync',
    syncRunId: randomUUID(),
    ...(params.captureWindow ? { captureWindow: params.captureWindow } : {}),
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
    startedAt: params.startedAt,
    captureDate: params.captureDate,
    nextDate: null,
    coverageComplete: true,
    calendar: {
      source: 'https://global.krx.co.kr/contents/GLB/05/0501/0501110000/GLB0501110000.jsp',
      dates: params.bars.map((b) => b.date),
    },
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt,
      lastSuccessAt: observedAt,
      staleAfterMs: 86_400_000,
      complete: true,
      error: null,
      pages: 1,
    },
    quality: {
      state: 'passed',
      missingDates: [],
      unexpectedDates: [],
      candidateMissingDates: [],
      duplicates: 0,
      emptyWindows: [],
    },
  };
}

function seedCoreMasters(store: Store): void {
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'a'.repeat(64),
      collectedAt: '2026-12-22T06:40:00.000Z',
      rows: [
        {
          code: '069500',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
          sector: '지수',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '전기·전자',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '006800',
          isin: 'KR7006800007',
          name: '미래에셋증권',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '증권',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);
}

function makeConnection(positions: Array<{ code: string; name: string; qty: number; average: number; price: number }> = []): ConnectionState {
  return {
    configured: true,
    mode: 'paper',
    connected: true,
    message: 'ok',
    checkStartedAt: null,
    injection: { phase: 'present', missing: [] },
    authentication: {
      phase: 'ready',
      lastSuccessAt: '2026-12-23T08:40:00+09:00',
      validUntil: '2026-12-24T08:40:00+09:00',
      retryAt: null,
      failure: null,
    },
    failure: null,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt: '2026-12-23T08:40:00+09:00',
      lastSuccessAt: '2026-12-23T08:40:00+09:00',
      staleAfterMs: 30_000,
      complete: true,
      error: null,
      pages: 1,
    },
    balance: {
      cash: 10_000_000,
      settlementCash: 10_000_000,
      nextDayCash: 10_000_000,
      totalEquity: 10_000_000 + positions.reduce((s, p) => s + p.qty * p.price, 0),
      positions: positions.map((p) => ({
        code: p.code,
        name: p.name,
        qty: p.qty,
        average: p.average,
        price: p.price,
        evaluation: p.qty * p.price,
        pnl: (p.price - p.average) * p.qty,
      })),
    },
  };
}

test('조건 1: 동적 정규장 확정창([close+10분, close+25분)) 경계값·수능일(16:30 폐장)·classifyDailyCaptureWindow 및 strict 스키마 검증', () => {
  // 평일(2026-12-22, 15:30 폐장) 경계: 15:39 / 15:40 / 15:54 / 15:55 / 16:00
  assert.equal(isWithinRegularPostCloseWindow('20261222', Date.parse('2026-12-22T15:39:59+09:00')), false);
  assert.equal(isWithinRegularPostCloseWindow('20261222', Date.parse('2026-12-22T15:40:00+09:00')), true);
  assert.equal(isWithinRegularPostCloseWindow('20261222', Date.parse('2026-12-22T15:54:59+09:00')), true);
  assert.equal(isWithinRegularPostCloseWindow('20261222', Date.parse('2026-12-22T15:55:00+09:00')), false);
  assert.equal(isWithinRegularPostCloseWindow('20261222', Date.parse('2026-12-22T16:00:00+09:00')), false);

  assert.equal(isAfterRegularPostCloseWindow('20261222', Date.parse('2026-12-22T15:54:59+09:00')), false);
  assert.equal(isAfterRegularPostCloseWindow('20261222', Date.parse('2026-12-22T15:55:00+09:00')), true);
  assert.equal(isAfterRegularPostCloseWindow('20261222', Date.parse('2026-12-22T16:00:00+09:00')), true);

  // 수능일(2026-11-19, 16:30 폐장): [16:40, 16:55)
  const csatNotice = {
    date: '2026-11-19',
    open: '10:00',
    close: '16:30',
    source: 'https://global.krx.co.kr/contents/GLB/05/0501/0501110000/GLB0501110000.jsp',
  };
  assert.equal(isWithinRegularPostCloseWindow('20261119', Date.parse('2026-11-19T16:39:59+09:00'), csatNotice), false);
  assert.equal(isWithinRegularPostCloseWindow('20261119', Date.parse('2026-11-19T16:40:00+09:00'), csatNotice), true);
  assert.equal(isWithinRegularPostCloseWindow('20261119', Date.parse('2026-11-19T16:54:59+09:00'), csatNotice), true);
  assert.equal(isWithinRegularPostCloseWindow('20261119', Date.parse('2026-11-19T16:55:00+09:00'), csatNotice), false);
  assert.equal(isAfterRegularPostCloseWindow('20261119', Date.parse('2026-11-19T16:55:00+09:00'), csatNotice), true);

  // classifyDailyCaptureWindow: 당일·D+1 07:59·D+1 08:00·D+2 분류
  assert.equal(
    classifyDailyCaptureWindow({
      targetDate: '20261222',
      captureDate: '20261222',
      completedAtMs: Date.parse('2026-12-22T15:45:00+09:00'),
    }),
    'regular_post_close',
  );
  assert.equal(
    classifyDailyCaptureWindow({
      targetDate: '20261222',
      captureDate: '20261222',
      completedAtMs: Date.parse('2026-12-22T15:56:00+09:00'),
    }),
    'after_market_provisional',
  );
  assert.equal(
    classifyDailyCaptureWindow({
      targetDate: '20261222',
      captureDate: '20261223',
      completedAtMs: Date.parse('2026-12-23T07:59:59+09:00'),
    }),
    'after_market_provisional',
  );
  assert.equal(
    classifyDailyCaptureWindow({
      targetDate: '20261222',
      captureDate: '20261223',
      completedAtMs: Date.parse('2026-12-23T08:00:00+09:00'),
    }),
    'next_day_confirmed',
  );
  assert.equal(
    classifyDailyCaptureWindow({
      targetDate: '20261222',
      captureDate: '20261224',
      completedAtMs: Date.parse('2026-12-24T00:05:00+09:00'),
    }),
    'next_day_confirmed',
  );

  // strict dailyRunSchema 동기 검증
  const bars = makeTradingBars('005930', '20261102', '20261222');
  for (const captureWindow of ['regular_post_close', 'next_day_confirmed', 'after_market_provisional'] as const) {
    const parsed = dailyRunSchema.parse(
      makePassedDailyRun({
        code: '005930',
        bars,
        captureDate: '20261222',
        startedAt: '2026-12-22T06:45:00.000Z',
        captureWindow,
      }),
    );
    assert.equal(parsed.captureWindow, captureWindow);
  }
  assert.throws(() =>
    dailyRunSchema.parse({
      ...makePassedDailyRun({
        code: '005930',
        bars,
        captureDate: '20261222',
        startedAt: '2026-12-22T06:45:00.000Z',
      }),
      captureWindow: 'invalid_window',
    }),
  );
});

test('조건 1: MarketData.step 완료 시각이 close+25분 경계를 넘기면 after_market_provisional로 자동 강등한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T15:54:30+09:00') });
  const store = new Store(':memory:');
  try {
    const kis = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 3600 });
        // step 완료 시점을 15:56:00 KST (close+26분)로 전진시켜 경계 강등 검증
        t.mock.timers.setTime(Date.parse('2026-12-22T15:56:00+09:00'));
        const dates = krxTradingDates(u.searchParams.get('FID_INPUT_DATE_1')!, u.searchParams.get('FID_INPUT_DATE_2')!);
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d) => ({
            stck_bsop_date: d,
            stck_oprc: '10000',
            stck_hgpr: '10200',
            stck_lwpr: '9900',
            stck_clpr: '10100',
            acml_vol: '1000',
          })),
        });
      },
      0,
    );
    const market = new MarketData(store, kis);
    const run = market.start({
      id: randomUUID(),
      code: '005930',
      from: '20261210',
      to: '20261222',
      adjustment: 'raw',
    });
    const completed = await market.step(run.id);
    assert.equal(completed.coverageComplete, true);
    assert.equal(completed.captureWindow, 'after_market_provisional');
  } finally {
    store.close();
  }
});

test('조건 2: 야간 post_close 연기(AFTER_MARKET_WINDOW_DEFERRED) + etfPdfSync 1회 분리 실행 + 수동 409 가드 및 writeMorningBars 미투영 검증', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T21:59:00+09:00') });
  const store = new Store(':memory:');
  try {
    seedCoreMasters(store);
    let dailyApiCalls = 0;
    const kis = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 3600 });
        dailyApiCalls += 1;
        const dates = krxTradingDates(u.searchParams.get('FID_INPUT_DATE_1')!, u.searchParams.get('FID_INPUT_DATE_2')!);
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d) => ({
            stck_bsop_date: d,
            stck_oprc: '50000',
            stck_hgpr: '51000',
            stck_lwpr: '49500',
            stck_clpr: '50200',
            acml_vol: '10000',
          })),
        });
      },
      0,
    );
    const market = new MarketData(store, kis);
    const etfSyncCalls: Array<{ targetDate: string; trigger: string }> = [];
    const sync = new MarketDataSync(store, kis, market, () => false, async (ctx) => {
      etfSyncCalls.push({ targetDate: ctx.targetDate, trigger: ctx.trigger });
    });

    // 1) 21:59 KST 자동 post_close: 일봉 미수집 + AFTER_MARKET_WINDOW_DEFERRED + etfPdfSync 1회 분리 실행
    const deferred1 = sync.start({ trigger: 'post_close', targetDate: '20261222', includeMaster: false });
    assert.equal(deferred1.code, 200);
    assert.equal((deferred1.body as { status: string }).status, 'skipped');
    assert.equal((deferred1.body as { reasonCode: string }).reasonCode, 'AFTER_MARKET_WINDOW_DEFERRED');
    await sync.waitForIdle();
    assert.equal(dailyApiCalls, 0);
    assert.equal(etfSyncCalls.length, 1);
    assert.deepEqual(etfSyncCalls[0], { targetDate: '20261222', trigger: 'post_close' });

    // 동일 날짜 재호출 시 etfPdfSync 중복 실행 방지
    const deferred2 = sync.start({ trigger: 'post_close', targetDate: '20261222', includeMaster: false });
    assert.equal(deferred2.code, 200);
    await sync.waitForIdle();
    assert.equal(etfSyncCalls.length, 1);

    // 2) 기존 확정본 부재 시 수동 manual_sync: 202 + 명시 경고 + after_market_provisional 격리 저장 + writeMorningBars 미투영
    const manualProvisional = sync.start({
      trigger: 'manual',
      targetDate: '20261222',
      includeMaster: false,
      limit: 5,
    });
    assert.equal(manualProvisional.code, 202);
    assert.equal((manualProvisional.body as { provisional?: boolean }).provisional, true);
    assert.match(String((manualProvisional.body as { warning?: string }).warning ?? ''), /after_market_provisional/);
    await sync.waitForIdle();
    assert.ok(dailyApiCalls > 0);

    const savedRuns = store.dailyRuns().filter((r) => r.to === '20261222');
    assert.ok(savedRuns.length > 0);
    assert.ok(savedRuns.every((r) => r.captureWindow === 'after_market_provisional'));
    const projectedMorning = store.morningRecentBars('20260101', '20261223', '9999-12-31T23:59:59.999Z');
    assert.equal(projectedMorning.size, 0, 'after_market_provisional은 morning_daily_bars에 투영되면 안 된다');

    // 3) 확정본(regular_post_close)이 이미 존재할 때 야간 수동 manual_sync는 409 AFTER_MARKET_WINDOW_GUARD로 차단
    const confirmedBars = makeTradingBars('005930', '20261102', '20261222', { lastClose: 178_900 });
    store.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: confirmedBars,
        captureDate: '20261222',
        startedAt: '2026-12-22T06:45:00.000Z',
        captureWindow: 'regular_post_close',
      }),
      confirmedBars,
    );
    const blocked = sync.start({ trigger: 'manual', targetDate: '20261222', includeMaster: false });
    assert.equal(blocked.code, 409);
    assert.equal((blocked.body as { reasonCode: string }).reasonCode, 'AFTER_MARKET_WINDOW_GUARD');
  } finally {
    store.close();
  }
});

test('조건 4: pruneCompletedSyncDaily / compareQualifiedDailyRuns / shouldReplaceConfirmedSeries 우선순위 및 레거시 분류 검증', () => {
  const store = new Store(':memory:');
  try {
    const barsProv = makeTradingBars('005930', '20261001', '20261222', { lastClose: 177_600 });
    const barsReg = makeTradingBars('005930', '20261001', '20261222', { lastClose: 178_900 });
    const barsNext = makeTradingBars('005930', '20261001', '20261222', { lastClose: 178_900 });

    const regId = randomUUID();
    const provId = randomUUID();
    const nextId = randomUUID();

    // regular_post_close 저장 후 더 최신 시각의 after_market_provisional을 저장해도 regular_post_close가 프루닝되지 않는다
    const regRun = makePassedDailyRun({
      id: regId,
      code: '005930',
      bars: barsReg,
      captureDate: '20261222',
      startedAt: '2026-12-22T06:45:00.000Z',
      captureWindow: 'regular_post_close',
    });
    const provRun = makePassedDailyRun({
      id: provId,
      code: '005930',
      bars: barsProv,
      captureDate: '20261222',
      startedAt: '2026-12-22T12:59:00.000Z',
      captureWindow: 'after_market_provisional',
    });
    store.saveDaily(regRun, barsReg);
    store.saveDaily(provRun, barsProv);

    const remainingIdsAfterProv = new Set(store.dailyRuns().map((r) => r.id));
    assert.ok(remainingIdsAfterProv.has(regId), 'regular_post_close 확정본이 provisional에 의해 삭제되면 안 된다');
    const loaded1 = loadConfirmedPriorBarsWithMeta(store, '20261223').get('005930');
    assert.equal(loaded1?.captureWindow, 'regular_post_close');
    assert.equal(loaded1?.bars.at(-1)?.close, 178_900);

    // next_day_confirmed(3) > regular_post_close(2) > legacy/morning(1) > after_market_provisional(0)
    const nextRun = makePassedDailyRun({
      id: nextId,
      code: '005930',
      bars: barsNext,
      captureDate: '20261223',
      startedAt: '2026-12-23T00:10:00.000Z',
      captureWindow: 'next_day_confirmed',
    });
    store.saveDaily(nextRun, barsNext);
    const loaded2 = loadConfirmedPriorBarsWithMeta(store, '20261223').get('005930');
    assert.equal(loaded2?.captureWindow, 'next_day_confirmed');

    // compareQualifiedDailyRuns 정렬 순서 확인
    const sorted = [provRun, regRun, nextRun].sort((a, b) => compareQualifiedDailyRuns(a, b));
    assert.deepEqual(
      sorted.map((r) => r.captureWindow),
      ['next_day_confirmed', 'regular_post_close', 'after_market_provisional'],
    );

    // shouldReplaceConfirmedSeries: 동일 최신일에서 긴 provisional이 짧은 confirmed를 덮어쓰지 못한다
    assert.equal(
      shouldReplaceConfirmedSeries(barsReg.slice(-20), barsProv, {
        existingPriority: captureWindowPriority('regular_post_close'),
        candidatePriority: captureWindowPriority('after_market_provisional'),
      }),
      false,
    );
    assert.equal(
      shouldReplaceConfirmedSeries(barsReg, barsNext.slice(-20), {
        existingPriority: captureWindowPriority('regular_post_close'),
        candidatePriority: captureWindowPriority('next_day_confirmed'),
      }),
      true,
    );

    // 무표기 레거시 분류 검증
    const legacyNextDay = makePassedDailyRun({
      code: '005930',
      bars: barsReg,
      captureDate: '20261223',
      startedAt: '2026-12-23T00:10:00.000Z',
    });
    const legacyBefore1600 = makePassedDailyRun({
      code: '005930',
      bars: barsReg,
      captureDate: '20261222',
      startedAt: '2026-12-22T06:59:00.000Z', // 15:59 KST (< close+30분)
    });
    const legacyAt1600 = makePassedDailyRun({
      code: '005930',
      bars: barsProv,
      captureDate: '20261222',
      startedAt: '2026-12-22T07:00:00.000Z', // 16:00 KST (>= close+30분)
    });
    const legacyNight2159 = makePassedDailyRun({
      code: '005930',
      bars: barsProv,
      captureDate: '20261222',
      startedAt: '2026-12-22T12:59:11.000Z', // 21:59 KST
    });
    assert.equal(resolveEffectiveDailyRunCaptureWindow(legacyNextDay), 'legacy_confirmed');
    assert.equal(resolveEffectiveDailyRunCaptureWindow(legacyBefore1600), 'legacy_confirmed');
    assert.equal(resolveEffectiveDailyRunCaptureWindow(legacyAt1600), 'after_market_provisional');
    assert.equal(resolveEffectiveDailyRunCaptureWindow(legacyNight2159), 'after_market_provisional');
  } finally {
    store.close();
  }
});

test('조건 4: SignalBook provisional/[low,high] 이탈 veto 및 computeSignalBookAligned 타 종목 미폴백·가격/범위 검증', async () => {
  const store = new Store(':memory:');
  try {
    seedCoreMasters(store);
    // 005930: after_market_provisional만 존재
    const provBars = makeTradingBars('005930', '20261001', '20261222', { lastClose: 177_600 });
    store.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: provBars,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      provBars,
    );
    // 006800: 확정본이나 lastClose가 [low, high] 범위 이탈 (low=25350, close=25100)
    const outOfRangeBars = makeTradingBars('006800', '20261001', '20261222', {
      lastHigh: 26_200,
      lastLow: 25_350,
      lastClose: 25_100,
    });
    store.saveDaily(
      makePassedDailyRun({
        code: '006800',
        bars: outOfRangeBars,
        captureDate: '20261222',
        startedAt: '2026-12-22T06:45:00.000Z',
        captureWindow: 'regular_post_close',
      }),
      outOfRangeBars,
    );
    // 069500: 정상 확정본
    const okBars = makeTradingBars('069500', '20261001', '20261222', {
      lastHigh: 82_475,
      lastLow: 79_885,
      lastClose: 80_160,
    });
    store.saveDaily(
      makePassedDailyRun({
        code: '069500',
        bars: okBars,
        captureDate: '20261222',
        startedAt: '2026-12-22T06:45:00.000Z',
        captureWindow: 'regular_post_close',
      }),
      okBars,
    );

    const kis = new KisClient(testCreds, async () => Response.json({ rt_cd: '0', output2: [] }), 0);
    const book = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-test',
      day: '2026-12-23',
      nowMs: Date.parse('2026-12-23T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
    });

    const cand5930 = book.candidates.find((c) => c.code === '005930');
    assert.ok(cand5930);
    assert.equal(cand5930.vetoed, true);
    assert.ok(cand5930.vetoReasons.some((r) => r.includes('after_market_provisional')));
    assert.ok(book.warnings.some((w) => w.includes('after_market_provisional')));

    const cand6800 = book.candidates.find((c) => c.code === '006800');
    assert.ok(cand6800);
    assert.equal(cand6800.vetoed, true);
    assert.ok(cand6800.vetoReasons.some((r) => r.includes('[low, high]')));
    assert.ok(book.warnings.some((w) => w.includes('[low, high]')));

    // computeSignalBookAligned 검증 (정규장 확정본 005930 저장)
    const chartStore = new Store(':memory:');
    try {
      const bars5930 = makeTradingBars('005930', '20261201', '20261222', {
        lastHigh: 185_600,
        lastLow: 178_000,
        lastClose: 178_900,
      });
      const bars6800 = makeTradingBars('006800', '20261201', '20261222', {
        lastHigh: 26_200,
        lastLow: 25_350,
        lastClose: 25_450,
      });
      chartStore.saveDaily(
        makePassedDailyRun({
          code: '005930',
          bars: bars5930,
          captureDate: '20261222',
          startedAt: '2026-12-22T06:45:00.000Z',
          captureWindow: 'regular_post_close',
        }),
        bars5930,
      );
      chartStore.saveDaily(
        makePassedDailyRun({
          code: '006800',
          bars: bars6800,
          captureDate: '20261222',
          startedAt: '2026-12-22T06:45:00.000Z',
          captureWindow: 'regular_post_close',
        }),
        bars6800,
      );

      const makeSb = (code: string, lastClose: number): PaperAutopilotSignalBook => ({
        day: '2026-12-23',
        inputsHash: 'a'.repeat(64),
        generatedAt: '2026-12-23T00:00:00.000Z',
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: [code],
        warnings: [],
        candidates: [
          {
            code,
            name: code,
            kind: 'stock',
            heldQty: 0,
            asOfDate: '20261222',
            lastClose,
            entryTriggerPrice: Math.floor(lastClose * 0.985),
            breakoutOnly: false,
            stopPrice: Math.floor(lastClose * 0.965),
            takeProfitPrice: Math.ceil(lastClose * 1.08),
            chandelierStop: null,
            atrValue: 1_000,
            relativeVolume: 1,
            votes: { trend: 0, squeeze: 0, meanReversion: 0, breakout: 0, studio: 0, totalScore: 0 },
            studioEvidence: null,
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 0,
            exposureRoom: 0,
            subscribed: true,
            sources: ['liquidity'],
            reasons: [],
          },
        ],
      });

      const activeAccount = { configured: false, mode: 'paper' as const, accountFingerprint: null };
      const nowMs = Date.parse('2026-12-23T10:00:00+09:00');

      // 1) 정확 일치(code + asOfDate + close ∈ [low, high]) → true
      assert.equal(
        getChartSymbolPayload({ store: chartStore, code: '005930', limit: 30, activeAccount, nowMs, signalBook: makeSb('005930', 178_900) }).signalBookAligned,
        true,
      );
      // 2) 타 종목 폴백 제거: signalBook에 005930만 있을 때 006800 조회 → false
      assert.equal(
        getChartSymbolPayload({ store: chartStore, code: '006800', limit: 30, activeAccount, nowMs, signalBook: makeSb('005930', 178_900) }).signalBookAligned,
        false,
      );
      // 3) 동일 code/asOfDate이나 종가 불일치(178_500 ≠ 178_900) → false
      assert.equal(
        getChartSymbolPayload({ store: chartStore, code: '005930', limit: 30, activeAccount, nowMs, signalBook: makeSb('005930', 178_500) }).signalBookAligned,
        false,
      );
      // 4) 저가 이탈(177_600 < low 178_000) → false
      assert.equal(
        getChartSymbolPayload({ store: chartStore, code: '005930', limit: 30, activeAccount, nowMs, signalBook: makeSb('005930', 177_600) }).signalBookAligned,
        false,
      );
    } finally {
      chartStore.close();
    }
  } finally {
    store.close();
  }
});

test('조건 3: 유휴(armed=false) 08:00~08:30 1회 보정 · arm bounded 대기 후 Fail-Closed 진입 및 완료 시 원자 재구축 · 08:58 컷오프 검증', async (t) => {
  const leaseDir = mkdtempSync(join(tmpdir(), 'gon-stock03-issue532-'));
  let nowMs = Date.parse('2026-12-23T08:15:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const setClock = (iso: string) => {
    nowMs = Date.parse(iso);
    t.mock.timers.setTime(nowMs);
  };

  let dailyCalls = 0;
  let slowDailyDelayMs = 0;
  let failDailyWith503 = false;

  const store = new Store(':memory:', {
    now: () => nowMs,
    leaseOptions: { now: () => nowMs, leaseDir },
  });
  seedCoreMasters(store);
  // 20261222에 after_market_provisional 오염본만 적재된 상태 시뮬레이션
  const prov5930 = makeTradingBars('005930', '20261001', '20261222', { lastClose: 177_600 });
  store.saveDaily(
    makePassedDailyRun({
      code: '005930',
      bars: prov5930,
      captureDate: '20261222',
      startedAt: '2026-12-22T12:59:00.000Z',
      captureWindow: 'after_market_provisional',
    }),
    prov5930,
  );

  const kis = new KisClient(
    testCreds,
    async (url) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok-preopen', expires_in: 86_400 });
      if (u.pathname.endsWith('/inquire-balance')) {
        return Response.json({
          rt_cd: '0',
          output1: [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '5',
              ord_psbl_qty: '5',
              pchs_avg_pric: '175000',
              prpr: '178900',
              evlu_amt: '894500',
              evlu_pfls_amt: '19500',
            },
          ],
          output2: [
            {
              dnca_tot_amt: '10000000',
              prvs_rcdl_excc_amt: '10000000',
              nxdy_excc_amt: '10000000',
              tot_evlu_amt: '10894500',
            },
          ],
        });
      }
      if (u.pathname.endsWith('/inquire-daily-ccld') || u.pathname.endsWith('/inquire-psbl-rvsecncl')) {
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: {} });
      }
      if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
        dailyCalls += 1;
        if (failDailyWith503) {
          return new Response('', { status: 503 });
        }
        const code = u.searchParams.get('FID_INPUT_ISCD')!;
        if (slowDailyDelayMs > 0 && code === '005930') {
          await new Promise<void>((resolve) => setTimeout(resolve, slowDailyDelayMs));
        }
        const from = u.searchParams.get('FID_INPUT_DATE_1')!;
        const to = u.searchParams.get('FID_INPUT_DATE_2')!;
        const dates = krxTradingDates(from, to);
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d) => ({
            stck_bsop_date: d,
            stck_oprc: code === '005930' ? '183900' : '80000',
            stck_hgpr: code === '005930' ? '185600' : '82475',
            stck_lwpr: code === '005930' ? '178000' : '79885',
            stck_clpr: code === '005930' ? '178900' : '80160',
            acml_vol: '14124846',
          })),
        });
      }
      if (u.pathname.endsWith('/inquire-component-stock-price')) {
        return Response.json({
          rt_cd: '0',
          output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
        });
      }
      return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
    },
    0,
  );
  const market = new MarketData(store, kis);
  const sync = new MarketDataSync(store, kis, market, () => false);
  const paper = new PaperBroker(store, kis);
  const realtime = new Realtime(store, paper, Realtime.configuration(), undefined, () => nowMs);
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: () => nowMs,
    preOpenArmBackfillWaitMs: 30,
  });

  try {
    // 1) armed=false 유휴 08:15 KST → 1회 보정 트리거 + 같은 (day, prior) 재호출 시 멱등 차단
    const idle1 = autopilot.runIdlePreOpenBackfillIfDue();
    assert.equal(idle1.triggered, true);
    assert.equal(idle1.expectedPriorCompact, '20261222');
    await sync.waitForIdle();
    const callsAfterIdle = dailyCalls;
    assert.ok(callsAfterIdle > 0);
    const loadedAfterIdle = loadConfirmedPriorBarsWithMeta(store, '20261223').get('005930');
    assert.equal(loadedAfterIdle?.captureWindow, 'next_day_confirmed');
    assert.equal(loadedAfterIdle?.bars.at(-1)?.close, 178_900);

    const idle2 = autopilot.runIdlePreOpenBackfillIfDue();
    assert.equal(idle2.triggered, false);

    // 2) 별도 세션에서 arm() bounded 대기 초과 → Fail-Closed 선진입 + sync 완료 후 개장 전 1회 원자 재구축 검증
    const leaseDir2 = mkdtempSync(join(tmpdir(), 'gon-stock03-issue532-b-'));
    const store2 = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDir2 },
    });
    seedCoreMasters(store2);
    store2.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );
    const market2 = new MarketData(store2, kis);
    const sync2 = new MarketDataSync(store2, kis, market2, () => false);
    const paper2 = new PaperBroker(store2, kis);
    const realtime2 = new Realtime(store2, paper2, Realtime.configuration(), undefined, () => nowMs);
    const autopilot2 = new PaperAutopilot({
      store: store2,
      kis,
      paper: paper2,
      realtime: realtime2,
      sync: sync2,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 25,
    });
    try {
      setClock('2026-12-23T08:40:00+09:00');
      // 005930 수집을 150ms 지연시켜 arm()의 25ms bounded wait가 먼저 종료되도록 유도 (069500은 ETF 캐시 없이도 KIS 큐 충돌 없음)
      slowDailyDelayMs = 150;
      const snap = await autopilot2.arm();
      assert.equal(snap.armed, true);
      assert.equal(snap.phase, 'pre_open_ready');
      // bounded wait 초과 직후 초기 SignalBook은 Fail-Closed로 provisional 005930을 veto하면서 보유 포지션은 유지
      const initial5930 = snap.signalBook?.candidates.find((c) => c.code === '005930');
      assert.ok(initial5930);
      assert.equal(initial5930.vetoed, true);
      assert.ok(snap.positions.some((p) => p.code === '005930' && p.qty === 5));

      // 백그라운드 동기화 완료 대기 → 개장 전(08:40) SignalBook 자동 1회 원자 재구축 검증!
      slowDailyDelayMs = 0;
      await sync2.waitForIdle();
      await autopilot2.flushQueue();
      const rebuiltSnap = autopilot2.snapshot();
      const rebuilt5930 = rebuiltSnap.signalBook?.candidates.find((c) => c.code === '005930');
      assert.ok(rebuilt5930);
      assert.equal(rebuilt5930.lastClose, 178_900);
      assert.equal(rebuilt5930.vetoed, false);
      assert.ok(
        rebuiltSnap.events.some((e) => e.title.includes('SignalBook 원자 재구축')),
        '원자 재구축 감사 이벤트가 기록되어야 한다',
      );
    } finally {
      slowDailyDelayMs = 0;
      autopilot2.close();
      await autopilot2.flushQueue();
      store2.close();
      rmSync(leaseDir2, { recursive: true, force: true });
    }

    // 3) 08:58:00 KST (>= sessionOpenMs - 120_000) 컷오프 가드: 백필 미트리거 확인
    const leaseDir3 = mkdtempSync(join(tmpdir(), 'gon-stock03-issue532-c-'));
    const store3 = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDir3 },
    });
    seedCoreMasters(store3);
    store3.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );
    const market3 = new MarketData(store3, kis);
    const sync3 = new MarketDataSync(store3, kis, market3, () => false);
    const paper3 = new PaperBroker(store3, kis);
    const realtime3 = new Realtime(store3, paper3, Realtime.configuration(), undefined, () => nowMs);
    const autopilot3 = new PaperAutopilot({
      store: store3,
      kis,
      paper: paper3,
      realtime: realtime3,
      sync: sync3,
      dedicatedRun: false,
      now: () => nowMs,
    });
    try {
      setClock('2026-12-23T08:58:00+09:00');
      const callsBefore = dailyCalls;
      const snapLate = await autopilot3.arm();
      assert.equal(snapLate.armed, true);
      assert.equal(dailyCalls, callsBefore, '08:58 KST 이후에는 장전 보정 동기화를 시작하지 않는다');
      assert.equal(snapLate.signalBook?.candidates.find((c) => c.code === '005930')?.vetoed, true);
    } finally {
      autopilot3.close();
      await autopilot3.flushQueue();
      store3.close();
      rmSync(leaseDir3, { recursive: true, force: true });
    }

    // 4) 보정 동기화 KIS 503 실패 시에도 기존 보유 포지션 손절·계좌 대조 유지 + 미확정 종목 신규 진입 veto Fail-Closed
    const leaseDir4 = mkdtempSync(join(tmpdir(), 'gon-stock03-issue532-d-'));
    const store4 = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDir4 },
    });
    seedCoreMasters(store4);
    store4.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );
    const market4 = new MarketData(store4, kis);
    const sync4 = new MarketDataSync(store4, kis, market4, () => false);
    const paper4 = new PaperBroker(store4, kis);
    const realtime4 = new Realtime(store4, paper4, Realtime.configuration(), undefined, () => nowMs);
    const autopilot4 = new PaperAutopilot({
      store: store4,
      kis,
      paper: paper4,
      realtime: realtime4,
      sync: sync4,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 500,
    });
    try {
      setClock('2026-12-23T08:40:00+09:00');
      failDailyWith503 = true;
      const snapFailedBackfill = await autopilot4.arm();
      await sync4.waitForIdle();
      assert.equal(snapFailedBackfill.armed, true);
      assert.ok(snapFailedBackfill.positions.some((p) => p.code === '005930' && p.qty === 5 && p.effectiveStopPrice > 0));
      assert.equal(snapFailedBackfill.signalBook?.candidates.find((c) => c.code === '005930')?.vetoed, true);
    } finally {
      failDailyWith503 = false;
      autopilot4.close();
      await autopilot4.flushQueue();
      store4.close();
      rmSync(leaseDir4, { recursive: true, force: true });
    }
  } finally {
    autopilot.close();
    await autopilot.flushQueue();
    store.close();
    rmSync(leaseDir, { recursive: true, force: true });
  }
});

test('1R 감사 보완 [Major 1 + Minor 1]: 기존 DB 야간 투영본(morning_daily_bars) veto 우회 차단 및 after_market_provisional 단독 차트 signalBookAligned=false 검증', async () => {
  const store = new Store(':memory:');
  try {
    seedCoreMasters(store);
    // 패치 전 야간(2026-12-22 21:59 KST = 12:59:11Z) post_close_sync가 daily_runs + morning_daily_bars 양쪽에 투영해 둔 업그레이드 DB 상태 재현
    const nightCollectedAt = '2026-12-22T12:59:11.000Z';
    const nightBars = makeTradingBars('005930', '20261001', '20261222', {
      lastClose: 177_600,
      collectedAt: nightCollectedAt,
    });
    const legacyNightRun = makePassedDailyRun({
      code: '005930',
      bars: nightBars,
      captureDate: '20261222',
      startedAt: nightCollectedAt,
      observedAt: nightCollectedAt,
      triggerSource: 'post_close_sync',
      // 패치 이전 레거시 행이므로 captureWindow 미표기
    });
    store.saveDaily(legacyNightRun, nightBars);
    // 패치 전 saveDaily가 morning_daily_bars에 투영해 두었던 사본을 직접 시드 (source='post_close_sync', checked_at=21:59 KST)
    const db = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    db.prepare('DELETE FROM morning_daily_bars WHERE code=?').run('005930');
    const insertMorning = db.prepare(
      'INSERT INTO morning_daily_bars (code,date,body,collected_at) VALUES (?,?,?,?)',
    );
    for (const b of nightBars) {
      insertMorning.run('005930', b.date, JSON.stringify(b), b.collectedAt);
    }
    db.prepare(
      'INSERT OR REPLACE INTO morning_scan_meta (code,to_date,calendar_hash,status,checked_at,source) VALUES (?,?,?,?,?,?)',
    ).run('005930', '20261222', 'legacy-hash', 'passed', nightCollectedAt, 'post_close_sync');

    // Major 1: loadConfirmedPriorBarsWithMeta가 morning_daily_bars 투영 사본을 'morning'(1)으로 승격하지 않고 after_market_provisional(0) 승계
    const loaded = loadConfirmedPriorBarsWithMeta(store, '20261223').get('005930');
    assert.ok(loaded);
    assert.equal(loaded.captureWindow, 'after_market_provisional');

    // SignalBook이 야간 투영 사본에 대해 신규 진입 veto + warnings를 정상 발동
    const kis = new KisClient(testCreds, async () => Response.json({ rt_cd: '0', output2: [] }), 0);
    const book = await buildAutopilotSignalBook({
      store,
      kis,
      account: 'acc-upgrade',
      day: '2026-12-23',
      nowMs: Date.parse('2026-12-23T08:40:00+09:00'),
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: makeConnection(),
    });
    const cand5930 = book.candidates.find((c) => c.code === '005930');
    assert.ok(cand5930);
    assert.equal(cand5930.vetoed, true, '기존 DB 야간 투영 사본(morning_daily_bars)이 SignalBook veto를 우회하면 안 된다');
    assert.ok(cand5930.vetoReasons.some((r) => r.includes('after_market_provisional')));
    assert.ok(book.warnings.some((w) => w.includes('after_market_provisional')));

    // Minor 1: after_market_provisional 단독 DB에서 차트 API는 confirmed_latest/prior_confirmed·signalBookAligned=true로 오표시하지 않는다
    const chartPayload = getChartSymbolPayload({
      store,
      code: '005930',
      limit: 30,
      activeAccount: { configured: false, mode: 'paper', accountFingerprint: null },
      nowMs: Date.parse('2026-12-23T08:45:00+09:00'),
      signalBook: book,
    });
    assert.equal(chartPayload.provisional, true);
    assert.equal(chartPayload.barScope, 'none');
    assert.equal(chartPayload.includesSessionDate, false);
    assert.equal(chartPayload.signalBookAligned, false);
  } finally {
    store.close();
  }
});

test('1R 감사 보완 [Major 2 + Minor 2]: 무관한 타 날짜 동기화·일시 409 경합 후 보정 회복 및 ETF PDF 훅 지연 분리 개장 전 원자 재구축 검증', async (t) => {
  let nowMs = Date.parse('2026-12-23T08:40:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const setClock = (iso: string) => {
    nowMs = Date.parse(iso);
    t.mock.timers.setTime(nowMs);
  };

  const prov5930 = makeTradingBars('005930', '20261001', '20261222', { lastClose: 177_600 });

  // (A) Major 2: 다른 날짜(20261215) 수동 동기화가 진행 중일 때 arm() 호출 → 무관한 동기화 종료 후 전일(20261222) 보정 기동 및 SignalBook 재구축
  {
    const leaseDirA = mkdtempSync(join(tmpdir(), 'gon-stock03-532-m2a-'));
    const storeA = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDirA },
    });
    seedCoreMasters(storeA);
    storeA.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );

    const observedDailyTargets: string[] = [];
    const kisA = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok-m2a', expires_in: 86_400 });
        if (u.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', prvs_rcdl_excc_amt: '10000000', nxdy_excc_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.pathname.endsWith('/inquire-daily-ccld') || u.pathname.endsWith('/inquire-psbl-rvsecncl')) {
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: {} });
        }
        if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
          const code = u.searchParams.get('FID_INPUT_ISCD')!;
          const from = u.searchParams.get('FID_INPUT_DATE_1')!;
          const to = u.searchParams.get('FID_INPUT_DATE_2')!;
          observedDailyTargets.push(`${code}:${to}`);
          // 무관한 20261215 동기화는 80ms 지연시켜 arm() bounded wait(20ms)를 넘기게 한다
          if (to === '20261215') {
            await new Promise<void>((r) => setTimeout(r, 80));
          }
          const dates = krxTradingDates(from, to);
          return Response.json({
            rt_cd: '0',
            output2: dates.map((d) => ({
              stck_bsop_date: d,
              stck_oprc: code === '005930' ? '183900' : '80000',
              stck_hgpr: code === '005930' ? '185600' : '82475',
              stck_lwpr: code === '005930' ? '178000' : '79885',
              stck_clpr: code === '005930' ? '178900' : '80160',
              acml_vol: '14124846',
            })),
          });
        }
        if (u.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({
            rt_cd: '0',
            output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    const marketA = new MarketData(storeA, kisA);
    const syncA = new MarketDataSync(storeA, kisA, marketA, () => false);
    const paperA = new PaperBroker(storeA, kisA);
    const realtimeA = new Realtime(storeA, paperA, Realtime.configuration(), undefined, () => nowMs);
    const autopilotA = new PaperAutopilot({
      store: storeA,
      kis: kisA,
      paper: paperA,
      realtime: realtimeA,
      sync: syncA,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 20,
    });
    try {
      // 무관한 과거일(20261215) 수동 동기화 선행 시작
      const unrelated = syncA.start({ trigger: 'manual', targetDate: '20261215', includeMaster: false, limit: 1 });
      assert.equal(unrelated.code, 202);
      assert.equal(syncA.isCoveringPreOpenBackfill('20261222'), false);

      // 무관한 동기화 진행 중 arm() 호출 → 초기 Fail-Closed 진입 후, 무관한 동기화 종료 즉시 20261222 보정 기동 + SignalBook 재구축
      const snapA = await autopilotA.arm();
      assert.equal(snapA.armed, true);
      assert.equal(snapA.signalBook?.candidates.find((c) => c.code === '005930')?.vetoed, true);

      await autopilotA.flushQueue();
      const rebuiltA = autopilotA.snapshot();
      assert.ok(observedDailyTargets.some((entry) => entry.endsWith(':20261222')), '무관한 동기화 종료 후 20261222 보정이 실제 실행되어야 한다');
      const candA = rebuiltA.signalBook?.candidates.find((c) => c.code === '005930');
      assert.equal(candA?.lastClose, 178_900);
      assert.equal(candA?.vetoed, false);
    } finally {
      autopilotA.close();
      await autopilotA.flushQueue();
      storeA.close();
      rmSync(leaseDirA, { recursive: true, force: true });
    }
  }

  // (B) Major 2: 일시적 409 COLLECTION_ACTIVE(스캔 실행 중) 경합 시 1회 래치를 소비하지 않고 경합 해소 후 보정 회복
  {
    const leaseDirB = mkdtempSync(join(tmpdir(), 'gon-stock03-532-m2b-'));
    const storeB = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDirB },
    });
    seedCoreMasters(storeB);
    storeB.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );

    let scanningActive = true;
    const kisB = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok-m2b', expires_in: 86_400 });
        if (u.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', prvs_rcdl_excc_amt: '10000000', nxdy_excc_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.pathname.endsWith('/inquire-daily-ccld') || u.pathname.endsWith('/inquire-psbl-rvsecncl')) {
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: {} });
        }
        if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
          const code = u.searchParams.get('FID_INPUT_ISCD')!;
          const from = u.searchParams.get('FID_INPUT_DATE_1')!;
          const to = u.searchParams.get('FID_INPUT_DATE_2')!;
          const dates = krxTradingDates(from, to);
          return Response.json({
            rt_cd: '0',
            output2: dates.map((d) => ({
              stck_bsop_date: d,
              stck_oprc: code === '005930' ? '183900' : '80000',
              stck_hgpr: code === '005930' ? '185600' : '82475',
              stck_lwpr: code === '005930' ? '178000' : '79885',
              stck_clpr: code === '005930' ? '178900' : '80160',
              acml_vol: '14124846',
            })),
          });
        }
        if (u.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({
            rt_cd: '0',
            output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    const marketB = new MarketData(storeB, kisB);
    const syncB = new MarketDataSync(storeB, kisB, marketB, () => scanningActive);
    const paperB = new PaperBroker(storeB, kisB);
    const realtimeB = new Realtime(storeB, paperB, Realtime.configuration(), undefined, () => nowMs);
    const autopilotB = new PaperAutopilot({
      store: storeB,
      kis: kisB,
      paper: paperB,
      realtime: realtimeB,
      sync: syncB,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 20,
    });
    try {
      setClock('2026-12-23T08:40:00+09:00');
      // scanningActive=true로 인해 sync.start()가 409 COLLECTION_ACTIVE 반환 → 래치 미소비
      const snap409 = await autopilotB.arm();
      assert.equal(snap409.armed, true);
      assert.equal(snap409.signalBook?.candidates.find((c) => c.code === '005930')?.vetoed, true);

      // 스캔 종료 후 수퍼바이저 틱 1회 → 래치가 소비되지 않았으므로 즉시 보정 기동 + SignalBook 원자 재구축 성공!
      scanningActive = false;
      await autopilotB.runSupervisorTick();
      await autopilotB.flushQueue();
      const recovered = autopilotB.snapshot().signalBook?.candidates.find((c) => c.code === '005930');
      assert.equal(recovered?.lastClose, 178_900);
      assert.equal(recovered?.vetoed, false);
    } finally {
      autopilotB.close();
      await autopilotB.flushQueue();
      storeB.close();
      rmSync(leaseDirB, { recursive: true, force: true });
    }
  }

  // (C) Minor 2: 일봉 저장은 개장 전(08:57) 완료되었으나 onPostSync(ETF PDF)가 개장 이후(09:05)까지 지연되어도 개장 전에 SignalBook 원자 재구축 완료
  {
    const leaseDirC = mkdtempSync(join(tmpdir(), 'gon-stock03-532-m2c-'));
    const storeC = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDirC },
    });
    seedCoreMasters(storeC);
    storeC.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );

    const pdfGate: { release: (() => void) | null } = { release: null };
    const kisC = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok-m2c', expires_in: 86_400 });
        if (u.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', prvs_rcdl_excc_amt: '10000000', nxdy_excc_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.pathname.endsWith('/inquire-daily-ccld') || u.pathname.endsWith('/inquire-psbl-rvsecncl')) {
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: {} });
        }
        if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
          const code = u.searchParams.get('FID_INPUT_ISCD')!;
          if (code === '005930') {
            await new Promise<void>((r) => setTimeout(r, 80));
          }
          const from = u.searchParams.get('FID_INPUT_DATE_1')!;
          const to = u.searchParams.get('FID_INPUT_DATE_2')!;
          const dates = krxTradingDates(from, to);
          return Response.json({
            rt_cd: '0',
            output2: dates.map((d) => ({
              stck_bsop_date: d,
              stck_oprc: code === '005930' ? '183900' : '80000',
              stck_hgpr: code === '005930' ? '185600' : '82475',
              stck_lwpr: code === '005930' ? '178000' : '79885',
              stck_clpr: code === '005930' ? '178900' : '80160',
              acml_vol: '14124846',
            })),
          });
        }
        if (u.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({
            rt_cd: '0',
            output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    const marketC = new MarketData(storeC, kisC);
    const syncC = new MarketDataSync(storeC, kisC, marketC, () => false, async () => {
      // ETF PDF 후속 훅이 장시간(개장 이후까지) 블로킹되는 상황 시뮬레이션
      await new Promise<void>((resolve) => {
        pdfGate.release = resolve;
      });
    });
    const paperC = new PaperBroker(storeC, kisC);
    const realtimeC = new Realtime(storeC, paperC, Realtime.configuration(), undefined, () => nowMs);
    const autopilotC = new PaperAutopilot({
      store: storeC,
      kis: kisC,
      paper: paperC,
      realtime: realtimeC,
      sync: syncC,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 20,
    });
    try {
      setClock('2026-12-23T08:57:00+09:00');
      const snapC = await autopilotC.arm();
      assert.equal(snapC.armed, true);
      assert.equal(snapC.signalBook?.candidates.find((c) => c.code === '005930')?.vetoed, true);

      // 일봉 저장만 완료(waitForDailyBarsIdle)된 상태에서 ETF PDF 훅은 여전히 미완료(syncC.running === true)!
      await syncC.waitForDailyBarsIdle();
      assert.equal(syncC.dailyBarsRunning, false);
      assert.equal(syncC.running, true, 'ETF PDF 훅이 아직 진행 중이어야 한다');

      // ETF PDF 훅이 끝나기 전에(개장 전 08:57) 이미 SignalBook 원자 재구축이 완료되어야 한다!
      // 짧은 마이크로태스크/큐 드레인 대기
      for (let i = 0; i < 40; i++) {
        const cur = autopilotC.snapshot().signalBook?.candidates.find((c) => c.code === '005930');
        if (cur && !cur.vetoed && cur.lastClose === 178_900) break;
        await new Promise<void>((r) => setTimeout(r, 10));
      }
      const rebuiltBeforePdf = autopilotC.snapshot().signalBook?.candidates.find((c) => c.code === '005930');
      assert.equal(rebuiltBeforePdf?.lastClose, 178_900, 'ETF PDF 훅 지연 중에도 일봉 완료 즉시 개장 전 재구축되어야 한다');
      assert.equal(rebuiltBeforePdf?.vetoed, false);

      // 이후 개장 시각(09:05)에 ETF PDF 훅 종료 해제
      setClock('2026-12-23T09:05:00+09:00');
      pdfGate.release?.();
      await syncC.waitForIdle();
    } finally {
      pdfGate.release?.();
      autopilotC.close();
      await autopilotC.flushQueue();
      storeC.close();
      rmSync(leaseDirC, { recursive: true, force: true });
    }
  }
});

test('R2 감사 보완 [Major 1 + Minor 1]: 협소 post_close(limit:1) 래치 미소비·전체 보정 수행 및 워처 두 번째 waitForIdle 후 08:58 컷오프·disarm 가드 재확인', async (t) => {
  let nowMs = Date.parse('2026-12-23T08:40:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const setClock = (iso: string) => {
    nowMs = Date.parse(iso);
    t.mock.timers.setTime(nowMs);
  };

  const prov5930 = makeTradingBars('005930', '20261001', '20261222', { lastClose: 177_600 });

  // (1) Major 1: 같은 targetDate(20261222)로 limit:1(기본 trigger='post_close') 협소 동기화가 실행 중일 때
  //     isCoveringPreOpenBackfill('20261222') === false이며 래치 미소비 → 종료 후 전체 장전 보정이 실행되어 005930까지 확정 복구
  {
    const leaseDir1 = mkdtempSync(join(tmpdir(), 'gon-stock03-532-r2m1-'));
    const store1 = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDir1 },
    });
    seedCoreMasters(store1);
    store1.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );

    const fetchedCodes: string[] = [];
    let delayFirstRefCall = true;
    const kis1 = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok-r2m1', expires_in: 86_400 });
        if (u.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', prvs_rcdl_excc_amt: '10000000', nxdy_excc_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.pathname.endsWith('/inquire-daily-ccld') || u.pathname.endsWith('/inquire-psbl-rvsecncl')) {
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: {} });
        }
        if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
          const code = u.searchParams.get('FID_INPUT_ISCD')!;
          fetchedCodes.push(code);
          if (delayFirstRefCall && code === '069500') {
            delayFirstRefCall = false;
            await new Promise<void>((r) => setTimeout(r, 80));
          }
          const from = u.searchParams.get('FID_INPUT_DATE_1')!;
          const to = u.searchParams.get('FID_INPUT_DATE_2')!;
          const dates = krxTradingDates(from, to);
          return Response.json({
            rt_cd: '0',
            output2: dates.map((d) => ({
              stck_bsop_date: d,
              stck_oprc: code === '005930' ? '183900' : '80000',
              stck_hgpr: code === '005930' ? '185600' : '82475',
              stck_lwpr: code === '005930' ? '178000' : '79885',
              stck_clpr: code === '005930' ? '178900' : '80160',
              acml_vol: '14124846',
            })),
          });
        }
        if (u.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({
            rt_cd: '0',
            output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );
    const market1 = new MarketData(store1, kis1);
    const sync1 = new MarketDataSync(store1, kis1, market1, () => false);
    const paper1 = new PaperBroker(store1, kis1);
    const realtime1 = new Realtime(store1, paper1, Realtime.configuration(), undefined, () => nowMs);
    const autopilot1 = new PaperAutopilot({
      store: store1,
      kis: kis1,
      paper: paper1,
      realtime: realtime1,
      sync: sync1,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 20,
    });
    try {
      setClock('2026-12-23T08:40:00+09:00');
      // 기본 trigger='post_close', 같은 targetDate='20261222'이지만 limit:1(069500만 수집하는 협소 요청)
      const narrow = sync1.start({ targetDate: '20261222', includeMaster: false, limit: 1 });
      assert.equal(narrow.code, 202);
      assert.equal(
        sync1.isCoveringPreOpenBackfill('20261222'),
        false,
        '협소 limit:1 post_close 동기화는 전체 장전 보정 커버로 간주되면 안 된다',
      );

      const snap1 = await autopilot1.arm();
      assert.equal(snap1.armed, true);

      // 협소 동기화(limit:1, 069500 단독) 종료 후 전체 장전 보정(scopeLimit>=35)이 자동 실행되어 005930까지 next_day_confirmed로 복구 + SignalBook 재구축
      await autopilot1.flushQueue();
      const runsFor22 = store1.syncRuns(10).filter((r) => r.targetDate === '20261222' && r.status === 'succeeded');
      assert.ok(
        runsFor22.some((r) => r.scopeLimit === 1 && r.totalSymbols === 1),
        '선행 협소 limit:1 동기화가 존재해야 한다',
      );
      assert.ok(
        runsFor22.some((r) => r.scopeLimit >= 35 && r.totalSymbols >= 2),
        '협소 limit:1 종료 후 전체 장전 보정(scopeLimit>=35)이 래치 미소비로 정상 실행되어야 한다',
      );
      assert.ok(fetchedCodes.includes('005930'), '협소 동기화 종료 후 005930 포함 전체 장전 보정이 실행되어야 한다');
      const rebuilt = autopilot1.snapshot().signalBook?.candidates.find((c) => c.code === '005930');
      assert.equal(rebuilt?.lastClose, 178_900);
      assert.equal(rebuilt?.vetoed, false);
    } finally {
      autopilot1.close();
      await autopilot1.flushQueue();
      store1.close();
      rmSync(leaseDir1, { recursive: true, force: true });
    }
  }

  // (2) Minor 1: 워처의 두 번째 waitForIdle() 도중 (a) 08:58 컷오프 초과 또는 (b) disarm 발생 시 sync.start() 미호출 검증
  for (const mode of ['cutoff_0858', 'disarm'] as const) {
    const leaseDir2 = mkdtempSync(join(tmpdir(), `gon-stock03-532-r2n1-${mode}-`));
    const store2 = new Store(':memory:', {
      now: () => nowMs,
      leaseOptions: { now: () => nowMs, leaseDir: leaseDir2 },
    });
    seedCoreMasters(store2);
    store2.saveDaily(
      makePassedDailyRun({
        code: '005930',
        bars: prov5930,
        captureDate: '20261222',
        startedAt: '2026-12-22T12:59:00.000Z',
        captureWindow: 'after_market_provisional',
      }),
      prov5930,
    );

    const kis2 = new KisClient(
      testCreds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) return Response.json({ access_token: 'tok-r2n1', expires_in: 86_400 });
        if (u.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', prvs_rcdl_excc_amt: '10000000', nxdy_excc_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.pathname.endsWith('/inquire-daily-ccld') || u.pathname.endsWith('/inquire-psbl-rvsecncl')) {
          return Response.json({ rt_cd: '0', output: [], output1: [], output2: {} });
        }
        if (u.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({
            rt_cd: '0',
            output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100.0' }],
          });
        }
        return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
      },
      0,
    );

    let waitCalls = 0;
    let fakeRunning = true;
    let syncStartCalls = 0;
    const wait2Gate: { release: (() => void) | null } = { release: null };
    const fakeSync = {
      get running() {
        return fakeRunning;
      },
      get dailyBarsRunning() {
        return fakeRunning;
      },
      isCoveringPreOpenBackfill: () => false,
      start: () => {
        syncStartCalls += 1;
        return { code: 202, body: { status: 'running' } };
      },
      waitForDailyBarsIdle: async () => {
        await fakeSync.waitForIdle();
      },
      waitForIdle: async () => {
        waitCalls += 1;
        if (waitCalls === 1) {
          // arm() 내부 bounded wait(10ms)를 초과하도록 40ms 지연
          await new Promise<void>((r) => setTimeout(r, 40));
          return;
        }
        if (waitCalls === 2) {
          // 워처의 첫 번째 waitForIdle(): 여전히 무관한 sync가 잡혀 있는 상태로 전환해 두 번째 waitForIdle() 진입 유도
          await new Promise<void>((r) => setTimeout(r, 20));
          fakeRunning = true;
          return;
        }
        if (waitCalls === 3) {
          // 워처의 두 번째 waitForIdle(): 여기서 08:58 경과 또는 disarm을 발생시킨 뒤 fakeRunning 해제!
          await new Promise<void>((resolve) => {
            wait2Gate.release = () => {
              fakeRunning = false;
              resolve();
            };
          });
        }
      },
    } as unknown as MarketDataSync;

    const paper2 = new PaperBroker(store2, kis2);
    const realtime2 = new Realtime(store2, paper2, Realtime.configuration(), undefined, () => nowMs);
    const autopilot2 = new PaperAutopilot({
      store: store2,
      kis: kis2,
      paper: paper2,
      realtime: realtime2,
      sync: fakeSync,
      dedicatedRun: false,
      now: () => nowMs,
      preOpenArmBackfillWaitMs: 10,
    });
    try {
      setClock('2026-12-23T08:57:30+09:00');
      const snap2 = await autopilot2.arm();
      assert.equal(snap2.armed, true);

      // 워처가 두 번째 waitForIdle()(waitCalls === 3)에 진입할 때까지 대기
      for (let i = 0; i < 40 && !wait2Gate.release; i++) {
        await new Promise<void>((r) => setTimeout(r, 10));
      }
      assert.ok(wait2Gate.release, '워처가 두 번째 waitForIdle()에 진입해야 한다');

      if (mode === 'cutoff_0858') {
        setClock('2026-12-23T08:58:00+09:00');
      } else {
        autopilot2.disarm({ reason: '테스트 중 해제' });
      }
      wait2Gate.release!();
      await autopilot2.flushQueue();
      assert.equal(
        syncStartCalls,
        0,
        `${mode} 발생 후 두 번째 waitForIdle() 직후 재검증에서 sync.start()가 차단되어야 한다`,
      );
    } finally {
      wait2Gate.release?.();
      autopilot2.close();
      await autopilot2.flushQueue();
      store2.close();
      rmSync(leaseDir2, { recursive: true, force: true });
    }
  }
});
