import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCalendar, krxSessionNotice, krxTradingDates } from '../shared/krx-calendar.ts';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dailyRunSchema } from '../shared/data-inventory.ts';
import * as sharedMarketData from '../shared/market-data.ts';
import {
  addDays,
  DEFAULT_SYNC_SYMBOL_LIMIT,
  MAX_SYNC_SYMBOL_LIMIT,
  type DailyRun,
  type MasterInstrument,
} from '../shared/market-data.ts';
import { MAX_AUTOPILOT_WS_SUBSCRIPTIONS } from '../shared/paper-autopilot.ts';
import { STRATEGY_CATALOG, evaluateClose, warmup } from '../shared/strategy-rules.ts';
import { Store } from '../server/store.ts';
import { MarketDataSync, deduplicateDailyBars } from '../server/market-sync.ts';
import { MarketData } from '../server/market-data.ts';
import { KisClient } from '../server/kis.ts';
import { EtfPdfSyncService } from '../server/etf-pdf-sync.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime, assertPaperKisWsEndpoint } from '../server/realtime.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { buildAutopilotSignalBook, loadConfirmedPriorBars } from '../server/autopilot/signal-book.ts';
import { EventEmitter } from 'node:events';
import { startTestServer } from './test-server.ts';
import { defaultOncePolicy } from '../shared/trading-policy.ts';
import { saveTradingDraft, fixTradingDraft, readPreparedRun } from '../server/trading-plans.ts';

test('reference volume, missing special notice, snapshot expiry and 2026→2027 year boundary fail closed', () => {
  const dates = krxTradingDates('20261118', '20261120');
  const bars = dates.map((date) => ({ date, volume: 1 }));
  assert.equal(verifyCalendar('20261118', '20261120', bars).verified, true);
  assert.equal(verifyCalendar('20261118', '20261120', bars, () => undefined).verified, false);
  assert.equal(verifyCalendar('20251118', '20261120', bars).verified, false);
  assert.deepEqual(
    verifyCalendar(
      '20261118',
      '20261120',
      bars.map((b) => ({ ...b, volume: b.date === '20261119' ? 0 : 1 })),
    ).mismatch,
    ['20261119'],
  );

  // 2026-12-28 ~ 2027-01-05 연도 경계: 2026-12-31 연말휴장일 및 2027-01-01 신정 제외, 2027-01-04 내장 세션 통과(미공지 해석기 시 Fail-Closed)
  const boundaryDates = krxTradingDates('20261228', '20270105');
  assert.deepEqual(boundaryDates, ['20261228', '20261229', '20261230', '20270104', '20270105']);
  const boundaryBars = boundaryDates.map((date) => ({ date, volume: 1 }));
  assert.equal(verifyCalendar('20261228', '20270105', boundaryBars).verified, true);
  assert.equal(
    verifyCalendar('20261228', '20270105', boundaryBars, (day) =>
      day === '2027-01-04' ? undefined : krxSessionNotice(day),
    ).verified,
    false,
  );

  // 2027-11-18(2028학년도 수능일): 내장 10:00~16:30 세션 통과, 미공지 해석기 시 Fail-Closed
  const csatDates = krxTradingDates('20271117', '20271119');
  assert.deepEqual(csatDates, ['20271117', '20271118', '20271119']);
  const csatBars = csatDates.map((date) => ({ date, volume: 1 }));
  assert.equal(verifyCalendar('20271117', '20271119', csatBars).verified, true);
  assert.equal(
    verifyCalendar('20271117', '20271119', csatBars, (day) =>
      day === '2027-11-18' ? undefined : krxSessionNotice(day),
    ).verified,
    false,
  );

  // 2028년 범위 진입 시 Fail-Closed
  assert.equal(verifyCalendar('20271228', '20280105', boundaryBars).verified, false);
});

const creds = { key: 'test-key', secret: 'test-secret', account: '00000000', product: '01' };
function seed(store: Store) {
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: new Date().toISOString(),
      sha256: 'a'.repeat(64),
      rows: ['069500', '005930', '229200'].map((code) => ({
        code,
        exchange: 'KOSPI',
        kind: code === '005930' ? 'stock' : 'etf',
        isin: 'KR7000000000',
        name: code,
        group: code === '005930' ? 'ST' : 'EF',
        tradingHalted: false,
        liquidation: false,
      })),
    },
  ]);
}
const headers = { 'x-workbench': 'local', 'content-type': 'application/json' };
test('concurrent HTTP calls share one serial run with stale configured credentials and atomic morning projection', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-26T15:45:00+09:00') });
  const store = new Store(':memory:');
  seed(store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const codes: string[] = [];
  let pending = 0,
    peak = 0,
    mismatch = false, failSymbol = false;
  const kis = new KisClient(
    creds,
    async (url) => {
      if (String(url).endsWith('/tokenP'))
        return Response.json({ access_token: 'fixture', expires_in: 3600 });
      const q = new URL(String(url)).searchParams;
      codes.push(q.get('FID_INPUT_ISCD')!);
      if (failSymbol && q.get('FID_INPUT_ISCD') === '229200') return new Response('', {status:503});
      peak = Math.max(peak, ++pending);
      assert.equal(Reflect.get(kis, 'pending'), 1);
      try {
        await gate;
        const fromParam = q.get('FID_INPUT_DATE_1')!;
        const toParam = q.get('FID_INPUT_DATE_2')!;
        assert.ok(
          (fromParam === '20260714' && toParam === '20261011') ||
            (fromParam === '20261012' && toParam === '20261126'),
          `unexpected daily page window: ${fromParam}..${toParam}`,
        );
        assert.equal(q.get('FID_ORG_ADJ_PRC'), '1');
        const dates = krxTradingDates(fromParam, toParam);
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d, i) => ({
            stck_bsop_date: d,
            stck_oprc: '100',
            stck_clpr: '100',
            stck_hgpr: '100',
            stck_lwpr: '100',
            acml_vol: mismatch && !i ? '0' : '1',
          })),
        });
      } finally {
        pending--;
      }
    },
    0,
  );
  const original = kis.connection.bind(kis);
  t.mock.method(kis, 'connection', () => {
    const c = original();
    c.status.phase = 'stale';
    return c;
  });
  const server = await startTestServer(store, kis);
  const url = server.url + '/api/data/sync';
  const start = (trigger = 'post_close') =>
    fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ trigger, targetDate: '20261126', includeMaster: false }),
    });
  const finished = async () => {
    for (let n = 0; n < 200; n++) {
      const data = await (await fetch(url)).json();
      if (!data.active) return data.latest;
      await delay(5);
    }
    throw Error('sync timeout');
  };
  try {
    assert.equal((await (await fetch(url)).json()).morningScan, null);
    store.saveMorningScanSymbol('000001', '20261120', 'old', 'incomplete', []);
    store.saveMorningScanSymbol('000002', '20261125', 'a', 'passed', []);
    store.saveMorningScanSymbol('069500', '20261125', 'a', 'passed', []);
    t.mock.timers.tick(1000);
    const lastMorningCheck = new Date().toISOString();
    store.saveMorningScanSymbol('000003', '20261125', 'b', 'incomplete', []);
    assert.equal((await (await fetch(url)).json()).morningScan.targetCount, 3);
    t.mock.timers.tick(1000);
    const direct = await fetch(server.url + '/api/data/daily', {
      method: 'POST', headers, body: JSON.stringify({ id: randomUUID(), code: '000001',
        from: '20261125', to: '20261125', adjustment: 'raw' }),
    });
    const manual = dailyRunSchema.parse((await direct.json()).run);
    assert.equal(manual.triggerSource, 'manual');
    assert.equal(manual.syncRunId, undefined);
    const [a,b] = await Promise.all([start(),start()]);
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    const first = await a.json(),
      second = await b.json();
    assert.equal(first.runId, second.runId);
    assert.deepEqual([first.deduplicated,second.deduplicated].sort(), [false,true]);
    const busy = await fetch(server.url+'/api/data/master/refresh',{method:'POST',headers,body:'{}'});
    assert.equal(busy.status,409);
    assert.equal(dailyRunSchema.parse(store.dailyRuns()[0]).triggerSource, 'post_close_sync');
    assert.equal(store.dailyRuns()[0].syncRunId, first.runId);
    release();
    const result = await finished();
    assert.equal(result.status, 'succeeded');
    assert.equal(result.succeededSymbols, 3);
    assert.equal(peak, 1);
    assert.deepEqual(codes, ['069500', '069500', '229200', '229200', '005930', '005930']);
    const projectedMorning = store.morningRecentBars('20260714', '20261127', '2100-01-01');
    assert.equal(projectedMorning.size, 3);
    assert.equal(projectedMorning.get('069500')?.length, krxTradingDates('20260714', '20261126').length);
    assert.deepEqual((await (await fetch(url)).json()).morningScan, {
      source: 'morning_scan', targetDate: '20261125', checkedAt: lastMorningCheck,
      targetCount: 2, passedCount: 1, incompleteCount: 1,
    });
    failSymbol=true;
    assert.equal((await start('manual')).status,202);
    const partial = await finished();
    assert.equal(partial.status,'partial');
    assert.equal(partial.succeededSymbols,2);
    assert.equal(store.dailyRuns().filter(r => r.syncRunId === partial.runId && r.triggerSource === 'manual_sync').length, 3);
    assert.deepEqual(partial.summary.failures,[{code:'229200',reason:'DAILY_FAILED'}]);
    failSymbol=false;
    mismatch = true;
    assert.equal((await start()).status, 202);
    assert.equal((await finished()).calendarVerified, false);
    assert.equal(store.dailyRuns().filter((r) => r.quality.state === 'unverified').length, 3);
  } finally {
    release();
    await server.close();
    store.close();
  }
});

test('expired calendar and absent special notice persist unverified raw bars only', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-27T10:00:00+09:00') });
  const store = new Store(':memory:');
  const client = new KisClient(creds, async () => {
    throw Error('unexpected network');
  });
  const market = new MarketData(store, client);
  const sync = new MarketDataSync(store, client, market, () => false);
  t.mock.method(client, 'dailyPage', async (_input: unknown, from: string, to: string) =>
    krxTradingDates(from, to).map((date) => ({ date, open: 1, high: 1, low: 1, close: 1, volume: 1 })),
  );
  try {
    seed(store);
    t.mock.method(market, 'noticeFor', () => undefined);
    for (const date of ['20260130', '20261126']) {
      assert.equal(sync.start({ targetDate: date, includeMaster: false, limit: 1 }).code, 202);
      for (let i = 0; sync.running && i < 100; i++) await delay(1);
      const run = sync.inventory(1).latest!;
      assert.equal(run.calendarVerified, false);
      assert.equal(run.summary.tier1Truncated, true);
      assert.deepEqual(run.summary.omitted, ['229200']);
      const daily = store.dailyRuns(1)[0];
      assert.equal(daily.quality.state, 'unverified');
      assert.ok(store.dailyBars(daily.id).length);
      assert.equal(store.morningRecentBars(daily.from, daily.to, '2100-01-01').size, 0);
    }
  } finally {
    store.close();
  }
});

test('2026-12-28 ~ 2027-01-05 year-boundary sync verifies candidate trading days, requires 2027-01-04 notice and fails closed in 2028', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-06T10:00:00+09:00') });
  const store = new Store(':memory:');
  const client = new KisClient(creds, async () => {
    throw Error('unexpected network');
  });
  const market = new MarketData(store, client);
  const sync = new MarketDataSync(store, client, market, () => false);
  t.mock.method(client, 'dailyPage', async (_input: unknown, from: string, to: string) => {
    const trading = krxTradingDates(from, to);
    const dates = trading.length > 0 ? trading : [to];
    return dates.map((date) => ({ date, open: 1, high: 1, low: 1, close: 1, volume: 1 }));
  });
  try {
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'fixture',
        collectedAt: new Date().toISOString(),
        sha256: 'a'.repeat(64),
        rows: ['069500', '229200', '000660', '035420'].map((code) => ({
          code,
          exchange: 'KOSPI',
          kind: ['069500', '229200'].includes(code) ? 'etf' : 'stock',
          isin: 'KR7000000000',
          name: code,
          group: ['069500', '229200'].includes(code) ? 'EF' : 'ST',
          tradingHalted: false,
          liquidation: false,
        })),
      },
    ]);

    const acct = client.accountFingerprint();
    // 2027-01-05 기준 최근 5영업일은 ['2027-01-05','2027-01-04','2026-12-30','2026-12-29','2026-12-28']
    // -> 2026-12-28 후보(000660)는 tier1에 포함되고, 6번째 이전 거래일인 2026-12-24 후보(035420)는 제외됨
    const seedCandidateReport = (day: string, code: string) =>
      store.saveMorning(acct, {
        id: randomUUID(),
        day,
        createdAt: `${day}T08:20:00+09:00`,
        cutoff: `${day}T08:20:00+09:00`,
        cash: 1_000_000,
        equity: 1_000_000,
        holdings: [],
        conclusion: 'fixture',
        exposureComplete: true,
        universe: 1,
        evaluated: 1,
        watch: [],
        candidates: [
          {
            code,
            name: code,
            held: 0,
            closes: [100, 100],
            asOf: day.replaceAll('-', ''),
            reference: 100,
            exit: 95,
            limit: 100_000,
            relativeVolume: 1,
          },
        ],
        retainedCash: 1_000_000,
        dailyLoss: 100_000,
        indicators: [],
        news: [],
        gaps: [],
        approvedAt: null,
      });
    seedCandidateReport('2026-12-28', '000660');
    seedCandidateReport('2026-12-24', '035420');

    // 1) 2027-01-04 내장 10:00~15:30 세션: 15:35 KST(마감 버퍼 15:40 이전) 당일 동기화는 BEFORE_CLOSE_BUFFER로 스킵되고,
    //    공지 미반환 모킹 시 익일(2027-01-05) 동기화도 Fail-Closed(calendarVerified=false, unverified)
    t.mock.timers.setTime(new Date('2027-01-04T15:35:00+09:00').getTime());
    const unconfirmedJan4 = sync.start({ targetDate: '20270104', includeMaster: false, limit: 1 });
    assert.equal(unconfirmedJan4.code, 200);
    assert.equal(unconfirmedJan4.body.reasonCode, 'BEFORE_CLOSE_BUFFER');

    const unconfJan4Mock = t.mock.method(market, 'noticeFor', (day: string) =>
      day === '2027-01-04' ? undefined : krxSessionNotice(day),
    );
    t.mock.timers.setTime(new Date('2027-01-06T10:00:00+09:00').getTime());
    assert.equal(sync.start({ targetDate: '20270105', includeMaster: false, limit: 1 }).code, 202);
    await sync.waitForIdle();
    assert.equal(sync.inventory(1).latest!.calendarVerified, false);
    assert.equal(store.dailyRuns(1)[0].quality.state, 'unverified');
    unconfJan4Mock.mock.restore();

    // 2) 내장 2027-01-04 세션(10:00~15:30)으로 별도 외부 주입 없이도 연도 경계(2026-12-28 후보 포함) 동기화 passed
    assert.equal(sync.start({ targetDate: '20270105', includeMaster: false, limit: 3 }).code, 202);
    await sync.waitForIdle();
    const boundaryRun = sync.inventory(1).latest!;
    assert.equal(boundaryRun.status, 'succeeded');
    assert.equal(boundaryRun.calendarVerified, true);
    assert.equal(boundaryRun.summary.tier1, 3); // 069500, 229200, 000660 (2026-12-28 후보 포함, 035420 제외)
    assert.deepEqual(boundaryRun.summary.omitted, []);
    assert.ok(store.dailyRuns(3).every((r) => r.quality.state === 'passed'));

    // 3) 2027-11-18(2028학년도 수능일, 내장 10:00~16:30): 15:45 당일 동기화 차단(16:40 이전),
    //    공지 미반환 모킹 시 익일 unverified, 기본 내장 세션으로는 익일 동기화 passed
    t.mock.timers.setTime(new Date('2027-11-18T15:45:00+09:00').getTime());
    const unconfirmedCsat = sync.start({ targetDate: '20271118', includeMaster: false, limit: 1 });
    assert.equal(unconfirmedCsat.code, 200);
    assert.equal(unconfirmedCsat.body.reasonCode, 'BEFORE_CLOSE_BUFFER');

    const unconfCsatMock = t.mock.method(market, 'noticeFor', (day: string) =>
      day === '2027-11-18' ? undefined : krxSessionNotice(day),
    );
    t.mock.timers.setTime(new Date('2027-11-19T10:00:00+09:00').getTime());
    assert.equal(sync.start({ targetDate: '20271118', includeMaster: false, limit: 1 }).code, 202);
    await sync.waitForIdle();
    assert.equal(sync.inventory(1).latest!.calendarVerified, false);
    assert.equal(store.dailyRuns(1)[0].quality.state, 'unverified');
    unconfCsatMock.mock.restore();

    assert.equal(sync.start({ targetDate: '20271118', includeMaster: false, limit: 1 }).code, 202);
    await sync.waitForIdle();
    assert.equal(sync.inventory(1).latest!.calendarVerified, true);
    assert.equal(store.dailyRuns(1)[0].quality.state, 'passed');

    // 4) 2028년 진입 시 스냅샷 만료로 Fail-Closed(calendarVerified=false, unverified)
    t.mock.timers.setTime(new Date('2028-01-06T10:00:00+09:00').getTime());
    assert.equal(sync.start({ targetDate: '20280105', includeMaster: false, limit: 1 }).code, 202);
    await sync.waitForIdle();
    assert.equal(sync.inventory(1).latest!.calendarVerified, false);
    assert.equal(store.dailyRuns(1)[0].quality.state, 'unverified');
  } finally {
    store.close();
  }
});

test('dedicated approval returns 409 without sync ledger entries', async () => {
  const store = new Store(':memory:');
  const server = await startTestServer(store, new KisClient(creds), {
    date: '2026-11-26',
    requestId: randomUUID(),
  });
  try {
    const r = await fetch(server.url + '/api/data/sync', { method: 'POST', headers, body: '{}' });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).reasonCode, 'DEDICATED_RUN_ACTIVE');
    assert.equal(store.syncRuns(1).length, 0);
  } finally {
    await server.close();
    store.close();
  }
});

test('restart migrates old metadata and records interrupted versus partial by persisted progress', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sync-restart-')),
    path = join(directory, 'test.db');
  try {
    const store = new Store(path);
    store.close();
    const db = new DatabaseSync(path);
    db.exec(
      "ALTER TABLE morning_scan_meta DROP COLUMN source; INSERT INTO morning_scan_meta VALUES ('005930','20261126','hash','passed','then')",
    );
    for (const [id, count, master] of [
      ['none', 0, 0],
      ['bars', 1, 0],
      ['master', 0, 1],
    ] as const)
      db.prepare(
        "INSERT INTO market_sync_runs(id,trigger,source_label,target_date,status,scope_limit,started_at,summary_json,succeeded_symbols,master_refreshed)VALUES (?,'manual','수동 실행','20261126','running',1,'now','{}',?,?)",
      ).run(id, count, master);
    db.close();
    const recovered = new Store(path);
    for (const run of recovered.syncRuns(5)) {
      assert.equal(run.status, run.runId === 'none' ? 'interrupted' : 'partial');
      assert.equal(run.reasonCode, 'SERVER_RESTART');
      assert.ok(run.finishedAt);
    }
    recovered.close();
    const reader = new DatabaseSync(path, { readOnly: true });
    assert.equal(reader.prepare('SELECT source FROM morning_scan_meta').get()?.source, 'morning_scan');
    reader.close();
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('prepared checkInstrument reads committed ready master during download and WAL writer transaction', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:00:00+09:00') });
  const directory = mkdtempSync(join(tmpdir(), 'sync-reader-')),
    store = new Store(join(directory, 'source.sqlite'));
  const writer = new DatabaseSync(store.path);
  const kis = new KisClient(creds);
  try {
    seed(store);
    const date = '2026-11-19';
    const terms = {
      kind: 'once',
      date,
      code: '005930',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 200000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: defaultOncePolicy(date),
    };
    const draft = saveTradingDraft(store, { expectedId: null, terms }).draft;
    const pin = fixTradingDraft(store, kis, { kind: 'once', expectedId: draft.id }).draft;
    const file = join(directory, 'trading-runs', 'approval-' + draft.id, 'approval-' + pin.runId + '.json');
    const check = readPreparedRun(file, 'once').checkInstrument!;
    assert.equal(writer.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    const market = new MarketData(store, kis, async (url) => {
      check();
      const exchange = String(url).includes('kospi') ? 'kospi' : 'kosdaq';
      return new Response(readFileSync(new URL('./fixtures/' + exchange + '-master.zip', import.meta.url)));
    });
    const exec = DatabaseSync.prototype.exec;
    let duringSwap = false,
      readerTimeout = 0;
    t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (sql === 'DELETE FROM market_instruments') {
        assert.equal(this.prepare('PRAGMA busy_timeout').get()?.timeout, 5000);
        assert.equal(this.prepare('SELECT COUNT(*) AS n FROM market_instruments').get()?.n, 0);
        check();
        duringSwap = true;
      }
      if (sql === 'PRAGMA busy_timeout = 5000; BEGIN')
        readerTimeout = Number(this.prepare('PRAGMA busy_timeout').get()?.timeout);
    });
    await market.syncMastersAtomic();
    assert.ok(duringSwap);
    assert.equal(readerTimeout, 5000);
    assert.ok(store.masterData().sources.every((s) => s.phase === 'ready'));
  } finally {
    writer.close();
    store.close();
    rmSync(directory, { recursive: true });
  }
});

test('completed sync retention preserves usable bars, resumable runs, snapshot references and other groups', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sync-retention-'));
  const store = new Store(join(directory, 'test.db'));
  const db = new DatabaseSync(store.path);
  try {
    const market = new MarketData(store, new KisClient(creds, async () => { throw Error('unexpected fetch'); }));
    const manual = market.start({ id: randomUUID(), code: '005930', from: '20261101', to: '20261120', adjustment: 'raw' });
    const template: DailyRun = { ...manual, triggerSource: 'manual_sync', syncRunId: randomUUID(), nextDate: null,
      coverageComplete: true, quality: { ...manual.quality, state: 'passed' },
      status: { ...manual.status, phase: 'ready', complete: true } };
    const save = (overrides: Partial<DailyRun> = {}) => {
      const run = { ...template, id: randomUUID(), ...overrides };
      store.saveDaily(run, [{ date: run.to, code: run.code, adjustment: run.adjustment, source: 'kis-rest',
        collectedAt: run.startedAt, open: 1, low: 1, high: 1, close: 1, volume: 1 }]);
      return run.id;
    };
    const pinned = [randomUUID(), randomUUID()];
    db.prepare('INSERT INTO backtest_experiments VALUES (?,?)').run('fixture',
      JSON.stringify({ snapshot: { input: { runId: pinned[0] }, collection: { id: pinned[1] } } }));
    const protectedIds = [
      save({ id: manual.id, triggerSource: 'manual', syncRunId: undefined }),
      save({ triggerSource: undefined, syncRunId: undefined }),
      save({ nextDate: template.to, coverageComplete: false }),
      save({ status: { ...template.status, phase: 'loading' } }),
      save({ code: '000001' }), save({ adjustment: 'adjusted' }),
      ...pinned.map(id => save({ id })),
    ];
    const obsolete = Array.from({ length: 15 }, () => save());
    const freshest = save({ triggerSource: 'post_close_sync' });
    const historical = save({ to: '20261115' });
    const last = save({ quality: { ...template.quality, state: 'failed' }, status: { ...template.status, phase:'partial', complete:false } });
    assert.equal(store.dailyRuns().length, protectedIds.length + 2);
    for (const id of [...protectedIds, freshest, last]) {
      assert.ok(store.dailyRun(id));
      assert.equal(store.dailyBars(id).length, 1);
    }
    for (const id of [...obsolete, historical]) {
      assert.equal(store.dailyRun(id), undefined);
      assert.deepEqual(store.dailyBars(id), []);
    }
    // Force failure after the linked bars have been deleted.
    db.exec("CREATE TRIGGER fail_prune BEFORE DELETE ON daily_runs BEGIN SELECT RAISE(ABORT,'fixture rollback'); END");
    assert.throws(() => save(), /fixture rollback/);
    assert.equal(store.dailyRuns().length, protectedIds.length + 2);
    assert.equal(store.dailyBars(last).length, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM daily_bars').get()?.n, protectedIds.length + 2);
  } finally {
    db.close(); store.close(); rmSync(directory, { recursive: true });
  }
});

const EXPECTED_CORE_28_UNIVERSE: ReadonlyArray<{
  code: string;
  name: string;
  kind: 'stock' | 'etf';
  sector?: string;
  isin: string;
}> = [
  // 패시브 ETF 6종
  { code: '069500', name: 'KODEX 200', kind: 'etf', isin: 'KR7069500007' },
  { code: '229200', name: 'KODEX 코스닥150', kind: 'etf', isin: 'KR7229200001' },
  { code: '102110', name: 'TIGER 200', kind: 'etf', isin: 'KR7102110004' },
  { code: '091160', name: 'KODEX 반도체', kind: 'etf', isin: 'KR7091160002' },
  { code: '091170', name: 'KODEX 은행', kind: 'etf', isin: 'KR7091170001' },
  { code: '143860', name: 'TIGER 헬스케어', kind: 'etf', isin: 'KR7143860005' },
  // 전기·전자 3종
  { code: '005930', name: '삼성전자', kind: 'stock', sector: '전기·전자', isin: 'KR7005930003' },
  { code: '000660', name: 'SK하이닉스', kind: 'stock', sector: '전기·전자', isin: 'KR7000660001' },
  { code: '373220', name: 'LG에너지솔루션', kind: 'stock', sector: '전기·전자', isin: 'KR7373220003' },
  // 운송장비·부품 4종
  { code: '005380', name: '현대차', kind: 'stock', sector: '운송장비·부품', isin: 'KR7005380001' },
  { code: '000270', name: '기아', kind: 'stock', sector: '운송장비·부품', isin: 'KR7000270009' },
  { code: '012450', name: '한화에어로스페이스', kind: 'stock', sector: '운송장비·부품', isin: 'KR7012450003' },
  { code: '329180', name: 'HD현대중공업', kind: 'stock', sector: '운송장비·부품', isin: 'KR7329180004' },
  // 금융·증권·보험 4종
  { code: '105560', name: 'KB금융', kind: 'stock', sector: '금융', isin: 'KR7105560007' },
  { code: '055550', name: '신한지주', kind: 'stock', sector: '금융', isin: 'KR7055550008' },
  { code: '006800', name: '미래에셋증권', kind: 'stock', sector: '증권', isin: 'KR7006800007' },
  { code: '000810', name: '삼성화재', kind: 'stock', sector: '보험', isin: 'KR7000810002' },
  // 제약 2종
  { code: '207940', name: '삼성바이오로직스', kind: 'stock', sector: '제약', isin: 'KR7207940008' },
  { code: '068270', name: '셀트리온', kind: 'stock', sector: '제약', isin: 'KR7068270008' },
  // IT 서비스·통신 3종
  { code: '035420', name: 'NAVER', kind: 'stock', sector: 'IT 서비스', isin: 'KR7035420009' },
  { code: '035720', name: '카카오', kind: 'stock', sector: 'IT 서비스', isin: 'KR7035720002' },
  { code: '017670', name: 'SK텔레콤', kind: 'stock', sector: '통신', isin: 'KR7017670001' },
  // 기계·장비 1종
  { code: '034020', name: '두산에너빌리티', kind: 'stock', sector: '기계·장비', isin: 'KR7034020008' },
  // 화학·금속 2종
  { code: '051910', name: 'LG화학', kind: 'stock', sector: '화학', isin: 'KR7051910008' },
  { code: '005490', name: 'POSCO홀딩스', kind: 'stock', sector: '금속', isin: 'KR7005490008' },
  // 유통·음식료·전기·가스 3종
  { code: '028260', name: '삼성물산', kind: 'stock', sector: '유통', isin: 'KR7028260008' },
  { code: '003230', name: '삼양식품', kind: 'stock', sector: '음식료·담배', isin: 'KR7003230000' },
  { code: '015760', name: '한국전력', kind: 'stock', sector: '전기·가스', isin: 'KR7015760002' },
];

test('item 535 PR-1 [1]: empty daily_bars DB + 28 core symbols -> 1 sync loads >= 80 bars for all 28, 0 <20-bar vetoes, and activates 10/10 strategy rules', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T15:45:00+09:00') });
  const universeCodes = (sharedMarketData as Record<string, unknown>).DEFAULT_SYNC_UNIVERSE_CODES as
    | readonly string[]
    | undefined;
  assert.ok(Array.isArray(universeCodes), 'DEFAULT_SYNC_UNIVERSE_CODES must be exported');
  assert.equal(Object.isFrozen(universeCodes), true, 'DEFAULT_SYNC_UNIVERSE_CODES must be readonly frozen');
  assert.deepEqual(
    [...universeCodes],
    EXPECTED_CORE_28_UNIVERSE.map((u) => u.code),
  );
  assert.equal(new Set(universeCodes).size, 28);
  assert.equal(DEFAULT_SYNC_SYMBOL_LIMIT, 35);
  assert.equal(MAX_SYNC_SYMBOL_LIMIT, 50);

  const store = new Store(':memory:');
  try {
    const masterRows: MasterInstrument[] = EXPECTED_CORE_28_UNIVERSE.map((u) => ({
      code: u.code,
      isin: u.isin,
      name: u.name,
      exchange: 'KOSPI',
      kind: u.kind,
      group: u.kind === 'etf' ? 'EF' : 'ST',
      ...(u.sector ? { sector: u.sector } : {}),
      tradingHalted: false,
      liquidation: false,
    }));
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'c'.repeat(64),
        collectedAt: '2026-12-08T08:00:00.000Z',
        rows: masterRows,
      },
    ]);

    assert.equal(store.dailyRuns().length, 0, 'daily_runs starts empty');

    const kis = new KisClient(
      creds,
      async (url) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/tokenP')) {
          return Response.json({ access_token: 'tok-535', expires_in: 86_400 });
        }
        if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
          const fromParam = u.searchParams.get('FID_INPUT_DATE_1')!;
          const toParam = u.searchParams.get('FID_INPUT_DATE_2')!;
          const dates = krxTradingDates(fromParam, toParam);
          return Response.json({
            rt_cd: '0',
            output2: dates.map((d, idx) => {
              const base = 50_000 + idx * 150;
              return {
                stck_bsop_date: d,
                stck_oprc: String(base - 100),
                stck_hgpr: String(base + 300),
                stck_lwpr: String(base - 300),
                stck_clpr: String(base + 100),
                acml_vol: String(1_000_000 + idx * 5_000),
              };
            }),
          });
        }
        if (u.pathname.endsWith('/inquire-component-stock-price')) {
          return Response.json({
            rt_cd: '0',
            output2: [
              { stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '50' },
              { stck_shrn_iscd: '000660', etf_cnfg_issu_rlim: '50' },
            ],
          });
        }
        throw new Error(`unexpected URL: ${u.pathname}`);
      },
      0,
    );

    const market = new MarketData(store, kis);
    const sync = new MarketDataSync(store, kis, market, () => false);
    const started = sync.start({ trigger: 'post_close', targetDate: '20261208', includeMaster: false });
    assert.equal(started.code, 202);
    await sync.waitForIdle();

    const latestSync = sync.inventory(1).latest!;
    assert.equal(latestSync.status, 'succeeded');
    assert.equal(latestSync.scopeLimit, 35);
    assert.equal(latestSync.totalSymbols, 28);
    assert.equal(latestSync.succeededSymbols, 28);
    assert.equal(latestSync.failedSymbols, 0);

    const confirmedByCode = loadConfirmedPriorBars(store, '20261209');
    const morningByCode = store.morningRecentBars('20260701', '20261209', '2100-01-01');
    assert.equal(confirmedByCode.size, 28);
    assert.equal(morningByCode.size, 28);

    const tenRules = [
      STRATEGY_CATALOG.ma_crossover.presets.basic,
      STRATEGY_CATALOG.macd_momentum.presets.basic,
      STRATEGY_CATALOG.adx_dmi_trend.presets.basic,
      STRATEGY_CATALOG.bollinger_squeeze.presets.basic,
      STRATEGY_CATALOG.ttm_squeeze.presets.basic,
      STRATEGY_CATALOG.bollinger_percent_b.presets.basic,
      STRATEGY_CATALOG.rsi2_pullback.presets.aggressive,
      STRATEGY_CATALOG.low_volume_pullback.presets.basic,
      STRATEGY_CATALOG.disparity_reversion.presets.basic,
      STRATEGY_CATALOG.donchian_breakout.presets.basic,
    ];

    for (const entry of EXPECTED_CORE_28_UNIVERSE) {
      const bars = confirmedByCode.get(entry.code);
      assert.ok(bars, `missing confirmed bars for ${entry.code}`);
      assert.ok(bars.length >= 80, `${entry.code} expected >= 80 bars, got ${bars.length}`);
      const mBars = morningByCode.get(entry.code);
      assert.ok(mBars && mBars.length === bars.length, `${entry.code} morning projection must match full multi-page bar count`);
      for (const rule of tenRules) {
        assert.ok(bars.length >= warmup(rule), `${entry.code} insufficient bars for ${rule.kind}`);
        const evaluated = evaluateClose(bars, rule);
        assert.notEqual(evaluated.reason, '준비 봉 부족', `${entry.code}:${rule.kind} must be warmed up`);
      }
    }

    const confirmedConn = {
      ...kis.connection(),
      configured: true,
      status: { ...kis.connection().status, phase: 'ready' as const, complete: true, observedAt: '2026-12-09T08:30:00.000Z', lastSuccessAt: '2026-12-09T08:30:00.000Z', error: null },
      balance: { cash: 50_000_000, totalEquity: 50_000_000, positions: [] },
    };
    const book = await buildAutopilotSignalBook({
      store,
      kis,
      account: kis.accountFingerprint(),
      day: '2026-12-09',
      nowMs: Date.parse('2026-12-09T08:30:00+09:00'),
      openTime: '09:00',
      policy: store.autopilotConfig().policy,
      connection: confirmedConn,
    });
    assert.equal(book.candidates.length, 28);
    const shortBarVetoes = book.candidates.filter((c) =>
      c.vetoReasons.some((r) => r.includes('20봉 미만')),
    );
    assert.equal(shortBarVetoes.length, 0, '0 symbols should be vetoed for < 20 bars');
    assert.ok(book.subscribedCodes.length <= MAX_AUTOPILOT_WS_SUBSCRIPTIONS);

    // symbols(run) 우선순위 검증: tier1(기준 ETF·보유·이월·장전 후보) -> DEFAULT_SYNC_UNIVERSE_CODES -> watchlist -> strategies -> instrumentSeeds
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'c'.repeat(64),
        collectedAt: '2026-12-08T08:00:00.000Z',
        rows: [
          ...masterRows,
          { code: '000100', isin: 'KR7000100008', name: '유한양행', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '제약', tradingHalted: false, liquidation: false },
          { code: '000120', isin: 'KR7000120006', name: 'CJ대한통운', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '운송·창고', tradingHalted: false, liquidation: false },
          { code: '000150', isin: 'KR7000150003', name: '두산', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '일반서비스', tradingHalted: false, liquidation: false },
          { code: '247540', isin: 'KR7247540008', name: '에코프로비엠', exchange: 'KOSDAQ', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
          { code: '999999', isin: 'KR7999999001', name: '정지종목', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '제조', tradingHalted: true, liquidation: false },
        ],
      },
    ]);
    store.saveMorning(kis.accountFingerprint(), {
      id: randomUUID(),
      day: '2026-12-08',
      createdAt: '2026-12-08T08:20:00+09:00',
      cutoff: '2026-12-08T08:20:00+09:00',
      cash: 10_000_000,
      equity: 10_000_000,
      holdings: [],
      conclusion: 'fixture',
      exposureComplete: true,
      universe: 1,
      evaluated: 1,
      watch: [],
      candidates: [{ code: '000150', name: '두산', held: 0, closes: [100, 100], asOf: '20261208', reference: 100, exit: 95, limit: 100_000, relativeVolume: 1 }],
      retainedCash: 10_000_000,
      dailyLoss: 300_000,
      indicators: [],
      news: [],
      gaps: [],
      approvedAt: null,
    });
    store.update((s) => {
      s.watchlist = ['000100', '999999'];
      s.strategies = [{ id: 'st-535', name: '전략종목', code: '000120', fast: 5, slow: 20, qty: 1, active: false, lastSignal: 'hold', lastTick: -1 }];
    });
    const observedOrder: string[] = [];
    const orderKis = new KisClient(creds, async () => { throw new Error('unexpected'); });
    t.mock.method(orderKis, 'dailyPage', async (input: { code: string }, fp: string, tp: string) => {
      if (!observedOrder.includes(input.code)) observedOrder.push(input.code);
      return krxTradingDates(fp, tp).map((date) => ({ date, open: 100, high: 100, low: 100, close: 100, volume: 1 }));
    });
    const orderMarket = new MarketData(store, orderKis);
    const orderSync = new MarketDataSync(store, orderKis, orderMarket, () => false);
    assert.equal(orderSync.start({ targetDate: '20261208', includeMaster: false }).code, 202);
    await orderSync.waitForIdle();
    // tier1(069500, 229200, 000150) -> 나머지 DEFAULT_SYNC_UNIVERSE_CODES(26종) -> watchlist(000100) -> strategies(000120) -> instrumentSeeds(247540) = 32종목 (<= scopeLimit 35), 정지종목 999999 제외
    assert.deepEqual(observedOrder.slice(0, 3), ['069500', '229200', '000150']);
    assert.deepEqual(observedOrder.slice(-3), ['000100', '000120', '247540']);
    assert.equal(observedOrder.includes('999999'), false);
    assert.equal(observedOrder.length, 32);
  } finally {
    store.close();
  }
});

test('item 535 PR-1 [2]: multi-page 3-way termination guards (non-monotonic cursor, < from lower bound, maxPages=3 cap, duplicate bar dedup) & Page-2 failure Fail-Closed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T15:45:00+09:00') });

  // (A) Page-2 실패 시 부분 DailyRun이 최신 완료 run으로 승격되지 않고 기존 준비 봉 부족 Fail-Closed 보존
  {
    const store = new Store(':memory:');
    try {
      store.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'fixture',
          collectedAt: new Date().toISOString(),
          sha256: 'd'.repeat(64),
          rows: [
            { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF', tradingHalted: false, liquidation: false },
            { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
          ],
        },
      ]);

      // 기존에 12봉짜리 완료 run(20봉 미만 -> SignalBook veto 대상)이 있었다고 가정
      const priorDates = krxTradingDates('20261120', '20261207');
      assert.ok(priorDates.length > 0 && priorDates.length < 20);
      const priorRunId = randomUUID();
      store.saveDaily(
        {
          id: priorRunId,
          code: '005930',
          from: '20261120',
          to: '20261207',
          adjustment: 'raw',
          triggerSource: 'post_close_sync',
          syncRunId: randomUUID(),
          source: 'kis-rest',
          exchange: 'KRX',
          endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
          startedAt: '2026-12-07T06:45:00.000Z',
          captureDate: '20261207',
          nextDate: null,
          coverageComplete: true,
          calendar: { source: 'https://open.krx.co.kr', dates: priorDates },
          status: { environment: 'kis-paper', phase: 'ready', source: 'kis-rest', complete: true, observedAt: '2026-12-07T06:45:00.000Z', lastSuccessAt: '2026-12-07T06:45:00.000Z', staleAfterMs: 86400000, error: null, pages: 1 },
          quality: { state: 'passed', missingDates: [], unexpectedDates: [], candidateMissingDates: [], duplicates: 0, emptyWindows: [] },
        },
        priorDates.map((date) => ({
          code: '005930',
          date,
          open: 70_000,
          high: 70_500,
          low: 69_500,
          close: 70_100,
          volume: 500_000,
          adjustment: 'raw',
          source: 'kis-rest',
          collectedAt: '2026-12-07T08:00:00.000Z',
        })),
      );

      let samsungPageCalls = 0;
      const kis = new KisClient(
        creds,
        async (url) => {
          const u = new URL(String(url));
          if (u.pathname.endsWith('/tokenP')) {
            return Response.json({ access_token: 'tok-p2', expires_in: 86_400 });
          }
          if (u.pathname.endsWith('/inquire-component-stock-price')) {
            return Response.json({
              rt_cd: '0',
              output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '100' }],
            });
          }
          const code = u.searchParams.get('FID_INPUT_ISCD')!;
          const fromParam = u.searchParams.get('FID_INPUT_DATE_1')!;
          const toParam = u.searchParams.get('FID_INPUT_DATE_2')!;
          if (code === '005930') {
            samsungPageCalls += 1;
            if (fromParam > '20260726') {
              return new Response('upstream 503 on page 2', { status: 503 });
            }
          }
          const dates = krxTradingDates(fromParam, toParam);
          return Response.json({
            rt_cd: '0',
            output2: dates.map((d) => ({
              stck_bsop_date: d,
              stck_oprc: '70000',
              stck_hgpr: '70500',
              stck_lwpr: '69500',
              stck_clpr: '70200',
              acml_vol: '100000',
            })),
          });
        },
        0,
        undefined,
        undefined,
        { retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
      );

      const market = new MarketData(store, kis);
      const sync = new MarketDataSync(store, kis, market, () => false);
      assert.equal(sync.start({ targetDate: '20261208', includeMaster: false, limit: 2 }).code, 202);
      await sync.waitForIdle();

      const latest = sync.inventory(1).latest!;
      assert.ok(samsungPageCalls >= 2, 'Page 1 succeeded (~60 bars) and Page 2 failed');
      assert.equal(latest.status, 'partial');
      assert.equal(latest.succeededSymbols, 1);
      assert.equal(latest.failedSymbols, 1);
      assert.deepEqual(latest.summary.failures, [{ code: '005930', reason: 'DAILY_FAILED' }]);

      // Page 1에서 수집된 ~60봉 부분 DailyRun이 승격되지 않고 기존 12봉(및 기준일 불일치/표본 부족 Fail-Closed)이 유지되어야 함
      const loaded = loadConfirmedPriorBars(store, '20261209');
      assert.equal(loaded.get('005930')?.length, priorDates.length);
      assert.equal(loaded.get('005930')?.at(-1)?.date, '20261207');
    } finally {
      store.close();
    }
  }

  // (B) 3중 종료 가드(비단조 커서 즉시 중단 · nextDate < from 하한 이탈 즉시 중단 · maxPages=3 하드 캡) & 중복 거래일 봉 제거(정렬 불변)
  for (const mode of ['non_monotonic_stall', 'below_from', 'exceed_max_pages', 'duplicate_bars'] as const) {
    const store = new Store(':memory:');
    try {
      store.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'fixture',
          collectedAt: new Date().toISOString(),
          sha256: 'e'.repeat(64),
          rows: [
            { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF', tradingHalted: false, liquidation: false },
            { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', sector: '전기·전자', tradingHalted: false, liquidation: false },
          ],
        },
      ]);
      const kis = new KisClient(creds, async () => {
        throw new Error('unexpected raw transport');
      });
      t.mock.method(kis, 'dailyPage', async (_input: unknown, fromParam: string, toParam: string) => {
        const dates = krxTradingDates(fromParam, toParam);
        const rows = dates.map((date) => ({ date, open: 100, high: 110, low: 90, close: 105, volume: 10 }));
        if (mode === 'duplicate_bars' && rows.length > 0) {
          return [rows[0]!, ...rows, rows.at(-1)!];
        }
        return rows;
      });
      const market = new MarketData(store, kis);
      const origStep = market.step.bind(market);
      let samsungSteps = 0;
      t.mock.method(market, 'step', async (id: string, syncOpt?: Parameters<MarketData['step']>[1]) => {
        const runBefore = store.dailyRun(id)!;
        if (runBefore.code !== '005930') {
          return origStep(id, syncOpt);
        }
        samsungSteps += 1;
        if (mode === 'duplicate_bars') {
          if (samsungSteps === 2) {
            // 이전 페이지 마지막 봉과 동일한 거래일 봉이 중복 유입되는 상황 시뮬레이션
            const prevBar = store.dailyBars(id).at(-1)!;
            const res = await origStep(id, syncOpt);
            const allBars = store.dailyBars(id);
            assert.ok(allBars.some((b) => b.date === prevBar.date));
            return res;
          }
          return origStep(id, syncOpt);
        }
        if (mode === 'non_monotonic_stall') {
          const res = await origStep(id, syncOpt);
          // 커서가 전진하지 않고 동일/역행 커서를 반환 (잔여 구간 단조 감소 위반)
          const stalled: DailyRun = { ...res, nextDate: runBefore.nextDate, coverageComplete: false };
          store.saveDaily(stalled);
          return stalled;
        }
        if (mode === 'below_from') {
          const res = await origStep(id, syncOpt);
          // nextDate < from 하한 이탈 반환
          const below: DailyRun = { ...res, nextDate: addDays(runBefore.from, -1), coverageComplete: false };
          store.saveDaily(below);
          return below;
        }
        // mode === 'exceed_max_pages': 매 페이지마다 10일씩만 전진해 3페이지 후에도 미완료 상태 유지
        const res = await origStep(id, syncOpt);
        const slowNext = addDays(runBefore.nextDate!, 10);
        const slow: DailyRun = {
          ...res,
          nextDate: slowNext,
          coverageComplete: false,
          quality: { ...res.quality, state: 'pending' },
          status: { ...res.status, phase: 'partial', complete: false },
        };
        store.saveDaily(slow);
        return slow;
      });

      const sync = new MarketDataSync(store, kis, market, () => false);
      assert.equal(sync.start({ targetDate: '20261208', includeMaster: false, limit: 2 }).code, 202);
      await sync.waitForIdle();
      const latest = sync.inventory(1).latest!;

      if (mode === 'duplicate_bars') {
        assert.equal(latest.status, 'succeeded');
        const samsungRun = store.dailyRuns().find((r) => r.code === '005930')!;
        const storedBars = store.dailyBars(samsungRun.id);
        const dates = storedBars.map((b) => b.date);
        assert.equal(new Set(dates).size, dates.length, '중복 거래일 봉이 제거되어야 함');
        assert.deepEqual(dates, [...dates].sort(), '거래일 오름차순 정렬 불변');
      } else {
        const expectedSteps = mode === 'exceed_max_pages' ? 3 : 1;
        assert.equal(samsungSteps, expectedSteps, `${mode}: expected ${expectedSteps} steps, got ${samsungSteps}`);
        assert.equal(latest.status, 'partial', `${mode}: must mark symbol failed`);
        assert.equal(latest.failedSymbols, 1);
        assert.equal(loadConfirmedPriorBars(store, '20261209').has('005930'), false, `${mode}: partial run must not be promoted`);
      }
    } finally {
      store.close();
    }
  }

  // deduplicateDailyBars 순수 헬퍼: 비정렬·중복 봉 오름차순 정렬 불변 및 동일 거래일 상이 OHLCV 충돌 거부
  const deduped = deduplicateDailyBars([
    { date: '20261208', open: 10, high: 12, low: 9, close: 11, volume: 100 },
    { date: '20261204', open: 8, high: 10, low: 7, close: 9, volume: 80 },
    { date: '20261208', open: 10, high: 12, low: 9, close: 11, volume: 100 },
  ]);
  assert.deepEqual(deduped.map((b) => b.date), ['20261204', '20261208']);
  assert.throws(() =>
    deduplicateDailyBars([
      { date: '20261208', open: 10, high: 12, low: 9, close: 11, volume: 100 },
      { date: '20261208', open: 10, high: 12, low: 9, close: 12, volume: 100 },
    ]),
  );
});

test('item 535 PR-1 [3]: EtfPdfSyncService.selectAutoSyncEtfCodes places all 6 core universe ETFs at top of priority-2 ahead of 50-code truncation', () => {
  const store = new Store(':memory:');
  try {
    const core6Etfs = EXPECTED_CORE_28_UNIVERSE.filter((u) => u.kind === 'etf');
    assert.deepEqual(
      core6Etfs.map((e) => e.code),
      ['069500', '229200', '102110', '091160', '091170', '143860'],
    );
    const heldEtf: MasterInstrument = {
      code: '300055',
      isin: 'KR7300055008',
      name: 'KODEX 보유우선',
      exchange: 'KOSPI',
      kind: 'etf',
      group: 'EF',
      tradingHalted: false,
      liquidation: false,
    };
    const watchEtf: MasterInstrument = {
      code: '300060',
      isin: 'KR7300060008',
      name: 'TIGER 관심종목',
      exchange: 'KOSPI',
      kind: 'etf',
      group: 'EF',
      tradingHalted: false,
      liquidation: false,
    };
    const fillerEtfs: MasterInstrument[] = Array.from({ length: 55 }, (_, i) => {
      const code = String(300100 + i);
      return {
        code,
        isin: `KR7${code}001`,
        name: `KODEX 기타${i}`,
        exchange: 'KOSPI',
        kind: 'etf',
        group: 'EF',
        tradingHalted: false,
        liquidation: false,
      };
    });
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'fixture',
        collectedAt: '2026-12-08T08:00:00.000Z',
        sha256: 'f'.repeat(64),
        rows: [
          heldEtf,
          watchEtf,
          ...EXPECTED_CORE_28_UNIVERSE.map((u) => ({
            code: u.code,
            isin: u.isin,
            name: u.name,
            exchange: 'KOSPI' as const,
            kind: u.kind,
            group: u.kind === 'etf' ? 'EF' : 'ST',
            ...(u.sector ? { sector: u.sector } : {}),
            tradingHalted: false,
            liquidation: false,
          })),
          ...fillerEtfs,
        ],
      },
    ]);
    store.update((s) => {
      s.watchlist = ['300060'];
    });

    const svc = new EtfPdfSyncService({
      store,
      getHeldCodes: () => ['300055'],
    });
    const selected = svc.selectAutoSyncEtfCodes('20261209');
    assert.equal(selected.length, 50);
    assert.equal(selected[0], '300055', '1순위 보유 ETF 최우선');
    assert.deepEqual(
      selected.slice(1, 7),
      ['069500', '229200', '102110', '091160', '091170', '143860'],
      '2순위 최상단에 코어 6종 ETF가 순서대로 배치되어야 함',
    );
    assert.equal(selected[7], '300060', '코어 6종 ETF 다음 관심종목 ETF 배치');
  } finally {
    store.close();
  }
});

class FakeWs535Socket extends EventEmitter {
  sent: string[] = [];
  closed = false;
  send(raw: string) {
    this.sent.push(raw);
  }
  pong() {}
  ping() {}
  terminate() {
    this.closed = true;
    this.emit('close');
  }
  frame(raw: string) {
    this.emit('message', Buffer.from(raw), false);
  }
  acknowledgeAll(codes: readonly string[], htsId: string) {
    for (const code of codes) {
      this.frame(
        JSON.stringify({
          header: { tr_id: 'H0STCNT0', tr_key: code },
          body: { rt_cd: '0' },
        }),
      );
    }
    this.frame(
      JSON.stringify({
        header: { tr_id: 'H0STCNI9', tr_key: htsId },
        body: {
          rt_cd: '0',
          output: { key: '0123456789abcdef0123456789abcdef', iv: '0123456789abcdef' },
        },
      }),
    );
  }
}

function makeWsTickFrame535(code: string, price: number, volume: number, hms: string, ymd: string): string {
  const row = Array(47).fill('0');
  row[0] = code;
  row[1] = hms;
  row[2] = String(price);
  row[13] = String(volume);
  row[33] = ymd;
  row[35] = 'N';
  return `0|H0STCNT0|001|${row.join('^')}`;
}

test('item 535 PR-1 [4]: WS cap 18 preserved; reclampSignalBook recomputes subscribedCodes & triggers WS resubscription, blocking entry without <5s fresh tick (Fail-Closed)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'item535-ws18-'));
  const store = new Store(join(dir, 'test.sqlite'));
  let nowMs = Date.parse('2026-12-09T10:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const setClock = (ms: number) => {
    nowMs = ms;
    t.mock.timers.setTime(ms);
  };
  const htsId = 'HTS_ITEM535_TEST';
  const sockets: FakeWs535Socket[] = [];
  const orderCashCalls: Array<Record<string, string>> = [];
  let buyingPowerDelayMs = 0;

  try {
    assert.equal(MAX_AUTOPILOT_WS_SUBSCRIPTIONS, 18);

    // 19개 전기·전자 종목(1개 기보유 4,500,000원 + 18개 후보) + 1개 제약 후보(207940) = 20종목(> 18 WS cap)
    // 초기 maxPositions=2, risk.maxPosition=5,000,000원:
    // - 전기·전자 섹터 잔여 한도 500,000원은 1순위 전기·전자 후보 1개가 소진하며 신규 슬롯(2-1=1개)도 소진 -> 207940은 초기 allocatedBudget=0이고 순위 20위여서 초기 subscribedCodes(18개)에서 제외됨!
    // - 이후 updatePolicy({ maxPositions: 5 })로 재클램프 시 전기·전자 나머지 17개 후보는 섹터 한도 포화(exposureRoom=0)로 여전히 budget=0인 반면,
    //   제약 섹터인 207940은 allocatedBudget > 0을 배정받아 subscribedCodes(18개 상한 유지)로 진입하고 WS 재구독을 트리거해야 함!
    const semiCodes = [
      '005930',
      '000660',
      '373220',
      ...Array.from({ length: 16 }, (_, i) => String(910001 + i)),
    ];
    const targetBioCode = '207940';
    const allCodes = [...semiCodes, targetBioCode];

    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: '1'.repeat(64),
        collectedAt: '2026-12-08T08:00:00.000Z',
        rows: [
          { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF', tradingHalted: false, liquidation: false },
          ...semiCodes.map((code, idx) => ({
            code,
            isin: `KR7${code}003`,
            name: `반도체종목${idx}`,
            exchange: 'KOSPI' as const,
            kind: 'stock' as const,
            group: 'ST',
            sector: '전기·전자',
            tradingHalted: false,
            liquidation: false,
          })),
          {
            code: targetBioCode,
            isin: 'KR7207940008',
            name: '삼성바이오로직스',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            sector: '제약',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);

    const tradingDates = krxTradingDates('20260726', '20261208');
    assert.ok(tradingDates.length >= 80);
    for (let idx = 0; idx < allCodes.length; idx++) {
      const code = allCodes[idx]!;
      // targetBioCode의 상대 거래량(1.8x)을 반도체 후보(3.0x)보다 낮게 설정해 초기 후보 정렬 순위 20위로 배치
      const volBase = 1_000_000;
      const lastVolMult = code === targetBioCode ? 1.8 : 3.0;
      const bars = tradingDates.map((date, bIdx) => {
        const isLast = bIdx === tradingDates.length - 1;
        const close = 50_000 + bIdx * 100 + (isLast ? 2_500 : 0);
        return {
          code,
          date,
          open: close - 200,
          high: close + 200,
          low: close - 300,
          close,
          volume: isLast ? Math.round(volBase * lastVolMult) : volBase,
          adjustment: 'raw' as const,
          source: 'kis-rest' as const,
          collectedAt: '2026-12-08T08:00:00.000Z',
        };
      });
      store.saveMorningScanSymbol(code, '20261208', 'hash-535', 'passed', bars);
    }

    store.update((s) => {
      s.risk.maxPosition = 15_000_000;
      s.risk.maxOrder = 1_000_000;
      s.risk.dailyLoss = 500_000;
    });

    let approvalSeq = 0;
    const kis = new KisClient(
      { key: 'K535', secret: 'S535', account: '12345678', product: '01' },
      async (input, init) => {
        const u = new URL(String(input));
        const tr = new Headers(init?.headers).get('tr_id');
        if (u.pathname === '/oauth2/tokenP') {
          return Response.json({ access_token: 'TOK_535', expires_in: 86_400 });
        }
        if (u.pathname === '/oauth2/Approval') {
          approvalSeq += 1;
          return Response.json({ approval_key: `APP_535_${approvalSeq}` });
        }
        if (u.pathname.endsWith('/inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '20000000', tot_evlu_amt: '20000000' }],
          });
        }
        if (u.pathname.endsWith('/inquire-daily-ccld')) {
          return Response.json({ rt_cd: '0', output1: [] });
        }
        if (u.pathname.endsWith('/inquire-price')) {
          const sym = u.searchParams.get('FID_INPUT_ISCD') ?? targetBioCode;
          return Response.json({
            rt_cd: '0',
            output: {
              stck_prpr: '62000',
              prdy_ctrt: '0.65',
              stck_mxpr: '80000',
              stck_llam: '43200',
              aspr_unit: '100',
              temp_stop_yn: 'N',
              acml_vol: '900000',
              bstp_kor_isnm: '제약',
              sltr_yn: 'N',
              stck_shrn_iscd: sym,
            },
          });
        }
        if (u.pathname.endsWith('/inquire-asking-price-exp-ccn')) {
          const hms = new Date(nowMs + 9 * 3_600_000).toISOString().slice(11, 19).replaceAll(':', '');
          const output1: Record<string, string> = { aspr_acpt_hour: hms };
          for (let i = 1; i <= 10; i++) {
            output1[`askp${i}`] = String(62_000 + (i - 1) * 100);
            output1[`askp_rsqn${i}`] = '100';
            output1[`bidp${i}`] = String(62_000 - i * 100);
            output1[`bidp_rsqn${i}`] = '100';
          }
          return Response.json({ rt_cd: '0', output1 });
        }
        if (u.pathname.endsWith('/inquire-psbl-order')) {
          if (buyingPowerDelayMs > 0) {
            setClock(nowMs + buyingPowerDelayMs);
          }
          return Response.json({
            rt_cd: '0',
            output: { nrcvb_buy_qty: '500', nrcvb_buy_amt: '20000000', ord_psbl_cash: '20000000' },
          });
        }
        if (u.pathname.endsWith('/order-cash') && tr === 'VTTC0012U') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
          orderCashCalls.push(body);
          return Response.json({
            rt_cd: '0',
            output: { ODNO: String(90_000 + orderCashCalls.length).padStart(8, '0'), KRX_FWDG_ORD_ORGNO: '01234' },
          });
        }
        throw new Error(`unexpected mock endpoint: ${u.pathname}`);
      },
      0,
      undefined,
      () => nowMs,
      { ipc: false },
    );

    const account = kis.accountFingerprint();
    store.saveMorning(account, {
      id: `morning-535-${randomUUID().slice(0, 8)}`,
      day: '2026-12-09',
      createdAt: '2026-12-09T08:30:00.000+09:00',
      cutoff: '2026-12-09T08:30:00.000+09:00',
      cash: 20_000_000,
      equity: 20_000_000,
      holdings: [],
      conclusion: 'fixture',
      exposureComplete: true,
      universe: 20,
      evaluated: 20,
      watch: [],
      candidates: [],
      retainedCash: 20_000_000,
      dailyLoss: 500_000,
      indicators: [],
      news: [],
      gaps: [],
      approvedAt: null,
    });

    const paper = new PaperBroker(store, kis);
    const realtime = new Realtime(
      store,
      paper,
      {
        approvalKey: '',
        htsId,
        session: { date: '2026-12-09', open: '09:00', close: '15:30', verified: true },
      },
      ((url: string) => {
        assertPaperKisWsEndpoint(url);
        const sock = new FakeWs535Socket();
        sockets.push(sock);
        return sock;
      }) as unknown as ConstructorParameters<typeof Realtime>[3],
      () => nowMs,
    );
    const market = new MarketData(store, kis);
    const sync = new MarketDataSync(store, kis, market, () => false);
    const autopilot = new PaperAutopilot({
      store,
      kis,
      paper,
      realtime,
      sync,
      dedicatedRun: false,
      now: () => nowMs,
    });

    try {
      autopilot.updatePolicy({
        expectedRevision: 1,
        policy: {
          executionMode: 'live_paper',
          maxPositions: 10,
          maxPositionAmount: 2_250_000,
          maxOrderAmount: 250_000,
        },
      });

      const armedSnap = await autopilot.arm({});
      const initialSub = armedSnap.signalBook!.subscribedCodes;
      assert.equal(initialSub.length, 18, '초기 WS 구독 상한 18 유지');
      assert.equal(initialSub.includes(targetBioCode), true, '초기 maxPositions=10에서 10번째 슬롯을 배정받은 20위 제약 후보는 구독 포함');
      assert.equal(sockets.length, 1);

      sockets[0]!.emit('open');
      sockets[0]!.acknowledgeAll(initialSub, htsId);
      await delay(20);
      assert.equal(autopilot.snapshot().phase, 'live_ws');

      // 1차 재클램프 (maxPositions 10 -> 5): 20위 제약 후보(207940) 예산이 0으로 축소되어 18개 구독 슬롯 밖으로 밀려나고 WS 재구독 트리거
      const tightenedSnap = autopilot.updatePolicy({
        expectedRevision: autopilot.snapshot().revision,
        policy: { maxPositions: 5 },
      });
      const tightenedSub = tightenedSnap.signalBook!.subscribedCodes;
      assert.equal(tightenedSub.length, 18);
      assert.equal(tightenedSub.includes(targetBioCode), false, '예산 0으로 축소된 20위 후보는 subscribedCodes에서 제외되어야 함');
      assert.equal(sockets.length, 2, '구독 집합 축소·교체 시 WS 재구독 트리거');
      sockets[1]!.emit('open');
      sockets[1]!.acknowledgeAll(tightenedSub, htsId);
      await delay(20);
      assert.equal(autopilot.snapshot().phase, 'live_ws');

      // 2차 재클램프 (maxPositions 5 -> 10 복원): 207940이 originalAllocatedBudget(500,000) 범위 내에서 예산을 회복해 subscribedCodes로 재승격 및 WS 재구독 트리거!
      const updatedSnap = autopilot.updatePolicy({
        expectedRevision: autopilot.snapshot().revision,
        policy: { maxPositions: 10 },
      });
      const nextSub = updatedSnap.signalBook!.subscribedCodes;
      assert.equal(nextSub.length, 18, '재클램프 후에도 WS 구독 상한 18 유지');
      assert.equal(nextSub.includes(targetBioCode), true, '예산이 복원된 207940이 subscribedCodes로 재승격');
      assert.equal(sockets.length, 3, '구독 집합 변경 시 새 WS 재구독이 트리거되어야 함');
      assert.equal(sockets[1]!.closed, true, '이전 소켓 분리');
      assert.equal(realtime.autopilotSubscribedCodes().includes(targetBioCode), true);

      const ws2 = sockets[2]!;
      ws2.emit('open');
      ws2.acknowledgeAll(nextSub, htsId);
      await delay(20);
      assert.equal(autopilot.snapshot().phase, 'live_ws');

      // 구독 집합이 동일하게 유지되는 정책 변경(takeProfitPct 변경)에서는 불필요한 WS 재연결을 발생시키지 않음
      autopilot.updatePolicy({
        expectedRevision: autopilot.snapshot().revision,
        policy: { takeProfitPct: 9 },
      });
      assert.equal(sockets.length, 3, 'subscribedCodes 집합 불변 시 기존 소켓 유지');

      // 1) < 5초 신선 틱 부재(6초 지연 틱: 09:59:54 체결 vs 현재 10:00:00) 시 신규 진입 Fail-Closed 차단
      ws2.frame(makeWsTickFrame535(targetBioCode, 62_000, 500_000, '095954', '20261209'));
      await delay(20);
      assert.equal(orderCashCalls.length, 0, '> 5초 지연 WS 틱에서는 신규 진입이 차단되어야 함');

      // 2) 진입 직전(buyingPower 조회 중 6초 경과로 원 틱이 > 5초 만료)에도 전송 직전 가드가 미전송 차단
      setClock(Date.parse('2026-12-09T10:00:10+09:00'));
      buyingPowerDelayMs = 6_000;
      ws2.frame(makeWsTickFrame535(targetBioCode, 62_000, 510_000, '100010', '20261209'));
      await delay(30);
      assert.equal(orderCashCalls.length, 0, '주문 전송 직전 WS 틱 > 5초 만료 시 /order-cash 전송 0건이어야 함');
      assert.ok(
        autopilot.snapshot().events.some((ev) => ev.code === targetBioCode && ev.detail.includes('실시간 WS 시세가 만료')),
        '전송 직전 < 5초 신선 틱 만료 차단 이벤트가 기록되어야 함',
      );

      // 3) 신선한 < 5초 WS 틱 수신 시 정상 진입 허용 확인
      buyingPowerDelayMs = 0;
      setClock(Date.parse('2026-12-09T10:05:00+09:00'));
      ws2.frame(makeWsTickFrame535(targetBioCode, 62_000, 520_000, '100500', '20261209'));
      await delay(30);
      assert.equal(orderCashCalls.length, 1, '< 5초 신선 틱에서는 재구독된 207940 신규 매수가 정상 접수되어야 함');
      assert.equal(orderCashCalls[0]!.PDNO, targetBioCode);
    } finally {
      autopilot.close();
      realtime.stop(true);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('issue #541: includeMaster=false 실행 중 includeMaster=true 중복 합류 시 종료 전 마스터 1회 승격·실패 일관성·false+false 미호출 검증', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-08T15:45:00+09:00') });
  const targetDate = '20261208';
  const expectedDates = krxTradingDates(addDays(targetDate, -135), targetDate);

  const makeMockKis = (getGate: () => Promise<void> | null) =>
    new KisClient(
      { key: 'K541', secret: 'S541', account: '12345678', product: '01' },
      async (input) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith('/tokenP')) {
          return Response.json({ access_token: 'TOK_541', expires_in: 86_400 });
        }
        const gate = getGate();
        if (gate) await gate;
        const from = u.searchParams.get('FID_INPUT_DATE_1') ?? '';
        const to = u.searchParams.get('FID_INPUT_DATE_2') ?? '';
        const slice = expectedDates.filter((d) => d >= from && d <= to).slice(-100);
        const output2 = [...slice].reverse().map((date) => ({
          stck_bsop_date: date,
          stck_oprc: '35000',
          stck_hgpr: '35500',
          stck_lwpr: '34800',
          stck_clpr: '35200',
          acml_vol: '1000000',
        }));
        return Response.json({ rt_cd: '0', output2 });
      },
      0,
      undefined,
      () => Date.now(),
      { ipc: false },
    );

  const fixtureMasterTransport: typeof fetch = async (url) => {
    const market = String(url).includes('kospi') ? 'kospi' : 'kosdaq';
    return new Response(readFileSync(new URL(`./fixtures/${market}-master.zip`, import.meta.url)));
  };

  const seedMaster = (store: Store) => {
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'a'.repeat(64),
        collectedAt: '2026-12-07T08:00:00.000Z',
        rows: [
          {
            code: '069500',
            isin: 'KR7069500007',
            name: 'KODEX 200',
            exchange: 'KOSPI',
            kind: 'etf',
            group: 'EF',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
  };

  // 1) includeMaster=false 실행 중 includeMaster=true 다중 중복 합류 → deduplicated=true 후 syncMastersAtomic 정확히 1회 호출 + masterRefreshed=true
  {
    const store = new Store(':memory:');
    seedMaster(store);
    let gate: Promise<void> | null = null;
    let releaseGate!: () => void;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const kis = makeMockKis(() => gate);
    const market = new MarketData(store, kis, fixtureMasterTransport);
    const syncCalls: string[] = [];
    market.syncMastersAtomic = async (syncId?: string) => {
      syncCalls.push(syncId ?? '');
      seedMaster(store);
    };
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const first = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(first.code, 202);
      assert.equal((first.body as { deduplicated?: boolean }).deduplicated, false);

      // 실행 중 includeMaster: true 중복 요청 2회 연속 도착
      const dup1 = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      const dup2 = sync.start({ trigger: 'manual', targetDate, limit: 1, includeMaster: true });
      assert.equal(dup1.code, 202);
      assert.equal((dup1.body as { deduplicated?: boolean }).deduplicated, true);
      assert.equal(dup2.code, 202);
      assert.equal((dup2.body as { deduplicated?: boolean }).deduplicated, true);
      assert.equal(syncCalls.length, 0, '일봉 수집 완료 전에는 마스터 갱신이 선행 실행되지 않아야 한다');

      releaseGate();
      gate = null;
      await sync.waitForIdle();

      assert.equal(syncCalls.length, 1, '승격된 syncMastersAtomic은 정확히 1회만 호출되어야 한다');
      const run1 = store.syncRuns(1, true)[0];
      assert.ok(run1);
      assert.equal(run1.status, 'succeeded');
      assert.equal(run1.masterRefreshed, true);
      assert.equal(syncCalls[0], run1.runId);

      // 후속 독립 includeMaster: false 실행에서는 래치가 초기화되어 마스터 미호출
      const next = sync.start({ trigger: 'manual', targetDate, limit: 1, includeMaster: false });
      assert.equal(next.code, 202);
      await sync.waitForIdle();
      assert.equal(syncCalls.length, 1, '이전 실행의 승격 래치가 다음 실행으로 누수되면 안 된다');
      const run2 = store.syncRuns(1, true)[0];
      assert.ok(run2);
      assert.equal(run2.masterRefreshed, false);
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 2) includeMaster=false + includeMaster=false 중복 합류 시 마스터 미호출
  {
    const store = new Store(':memory:');
    seedMaster(store);
    let gate: Promise<void> | null = null;
    let releaseGate!: () => void;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const kis = makeMockKis(() => gate);
    const market = new MarketData(store, kis, fixtureMasterTransport);
    let masterCalls = 0;
    market.syncMastersAtomic = async () => {
      masterCalls += 1;
    };
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const first = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      const dup = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(first.code, 202);
      assert.equal(dup.code, 202);
      assert.equal((dup.body as { deduplicated?: boolean }).deduplicated, true);

      releaseGate();
      gate = null;
      await sync.waitForIdle();

      assert.equal(masterCalls, 0, 'false + false 중복 합류에서는 syncMastersAtomic이 호출되면 안 된다');
      const latest = store.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.status, 'succeeded');
      assert.equal(latest.masterRefreshed, false);
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 3) 승격된 syncMastersAtomic 실패 시 기존 일봉 수집 성공 결과 보존 + partial/COLLECTION_FAILED 일관 전파 + 래치 정리
  {
    const store = new Store(':memory:');
    seedMaster(store);
    let gate: Promise<void> | null = null;
    let releaseGate!: () => void;
    gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const kis = makeMockKis(() => gate);
    const market = new MarketData(store, kis, async () => new Response('down', { status: 503 }));
    let masterCalls = 0;
    const origSyncMasters = market.syncMastersAtomic.bind(market);
    market.syncMastersAtomic = async (syncId?: string) => {
      masterCalls += 1;
      return origSyncMasters(syncId);
    };
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const first = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(first.code, 202);
      const dup = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal((dup.body as { deduplicated?: boolean }).deduplicated, true);

      releaseGate();
      gate = null;
      await sync.waitForIdle();

      assert.equal(masterCalls, 1);
      const latest = store.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.succeededSymbols, 1, '일봉 수집 성공 건수는 보존되어야 한다');
      assert.equal(latest.status, 'partial');
      assert.equal(latest.reasonCode, 'MASTER_REFRESH_FAILED');
      assert.equal(latest.masterRefreshed, false);
      assert.match(latest.summary.message ?? '', /마스터 갱신 실패/);

      // 후속 includeMaster: false 실행은 실패한 래치를 물려받지 않고 정상 succeeded
      const followUp = sync.start({ trigger: 'manual', targetDate, limit: 1, includeMaster: false });
      assert.equal(followUp.code, 202);
      await sync.waitForIdle();
      assert.equal(masterCalls, 1);
      assert.equal(store.syncRuns(1, true)[0]?.status, 'succeeded');
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 4) [Major 3] onPostSync 훅 실행 중 includeMaster=true 합류: 성공 시 분리 마스터 갱신 실행 + 확정 SyncRun 불변 보존
  {
    const store = new Store(':memory:');
    seedMaster(store);
    const kis = makeMockKis(() => null);
    const market = new MarketData(store, kis, fixtureMasterTransport);
    let masterCalls = 0;
    const refreshedAt = '2026-12-08T06:46:00.000Z';
    market.syncMastersAtomic = async () => {
      masterCalls += 1;
      store.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
          sha256: 'c'.repeat(64),
          collectedAt: refreshedAt,
          rows: [
            {
              code: '069500',
              isin: 'KR7069500007',
              name: 'KODEX 200',
              exchange: 'KOSPI',
              kind: 'etf',
              group: 'EF',
              tradingHalted: false,
              liquidation: false,
            },
          ],
        },
      ]);
    };
    let enteredPostSync!: () => void;
    const onEnteredPostSync = new Promise<void>((resolve) => {
      enteredPostSync = resolve;
    });
    let releasePostSync!: () => void;
    const postSyncGate = new Promise<void>((resolve) => {
      releasePostSync = resolve;
    });
    const sync = new MarketDataSync(store, kis, market, () => false, async () => {
      enteredPostSync();
      await postSyncGate;
    });
    try {
      const first = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(first.code, 202);
      await onEnteredPostSync;

      const dupDuringPostSync = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal(dupDuringPostSync.code, 202);
      assert.equal((dupDuringPostSync.body as { deduplicated?: boolean }).deduplicated, true);

      releasePostSync();
      await sync.waitForIdle();

      assert.equal(masterCalls, 1, 'onPostSync 중 합류한 includeMaster=true도 분리 마스터 갱신으로 1회 실행되어야 한다');
      assert.equal(
        store.masterData().sources[0]?.lastSuccessAt,
        refreshedAt,
        '분리 마스터 갱신 성공 결과가 저장소에 반영되어야 한다',
      );
      const latest = store.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.status, 'succeeded');
      assert.equal(latest.reasonCode, null);
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 5) [Major 1] includeMaster=true 직접 실행 중 DWS 마스터 ZIP 503 실패 시에도 전체 일봉 수집 정상 완료(0종목 실패 SPOF 회귀 차단)
  {
    const store = new Store(':memory:');
    seedMaster(store);
    const kis = makeMockKis(() => null);
    const market = new MarketData(store, kis, async () => new Response('DWS 503', { status: 503 }));
    let masterAttempts = 0;
    const origSyncMasters = market.syncMastersAtomic.bind(market);
    market.syncMastersAtomic = async (syncId?: string) => {
      masterAttempts += 1;
      return origSyncMasters(syncId);
    };
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const started = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal(started.code, 202);
      await sync.waitForIdle();

      assert.equal(masterAttempts, 1);
      const latest = store.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.totalSymbols, 1);
      assert.equal(latest.succeededSymbols, 1, 'DWS 503 실패가 일봉 수집을 0종목으로 중단시키면 안 된다');
      assert.equal(latest.failedSymbols, 0);
      assert.equal(latest.masterRefreshed, false);
      assert.equal(latest.status, 'partial');
      assert.equal(latest.reasonCode, 'MASTER_REFRESH_FAILED');
      assert.match(latest.summary.message ?? '', /마스터 갱신 실패/);
      assert.equal(
        store.masterData().sources[0]?.lastSuccessAt,
        '2026-12-07T08:00:00.000Z',
        '실패 시 기존 커밋 마스터 스냅샷이 보존되어야 한다',
      );
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 6) [Major 2] collect() 종료 직후·finally 실행 전 마이크로태스크 경계에 도착한 includeMaster=true가 무음 유실되지 않음
  {
    const store = new Store(':memory:');
    seedMaster(store);
    const kis = makeMockKis(() => null);
    const market = new MarketData(store, kis, fixtureMasterTransport);
    let masterCalls = 0;
    const microRefreshedAt = '2026-12-08T06:47:00.000Z';
    market.syncMastersAtomic = async () => {
      masterCalls += 1;
      store.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
          sha256: 'd'.repeat(64),
          collectedAt: microRefreshedAt,
          rows: [
            {
              code: '069500',
              isin: 'KR7069500007',
              name: 'KODEX 200',
              exchange: 'KOSPI',
              kind: 'etf',
              group: 'EF',
              tradingHalted: false,
              liquidation: false,
            },
          ],
        },
      ]);
    };
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const started = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(started.code, 202);

      // signalDailyBarsDone() 직후 ~ job.finally() 실행 전 마이크로태스크에서 includeMaster=true 도착 시뮬레이션
      let boundaryRes: ReturnType<MarketDataSync['start']> | null = null;
      await sync.waitForDailyBarsIdle().then(() => {
        boundaryRes = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      });
      await sync.waitForIdle();

      assert.ok(boundaryRes);
      assert.equal((boundaryRes as ReturnType<MarketDataSync['start']>).code, 202);
      assert.equal(
        ((boundaryRes as ReturnType<MarketDataSync['start']>).body as { deduplicated?: boolean }).deduplicated,
        true,
        '종료 직전 마이크로태스크에서는 active가 남아 deduplicated=true로 합류한다',
      );
      assert.equal(masterCalls, 1, 'finally 직전 마이크로태스크 합류 요청도 0회 증발 없이 1회 실행되어야 한다');
      assert.equal(store.masterData().sources[0]?.lastSuccessAt, microRefreshedAt);
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 7) [Major 3] onPostSync 중 합류한 includeMaster=true가 503 실패해도 이미 확정된 market_sync_runs(succeeded)를 사후 변조하지 않음
  {
    const store = new Store(':memory:');
    seedMaster(store);
    const kis = makeMockKis(() => null);
    const market = new MarketData(store, kis, async () => new Response('DWS 503', { status: 503 }));
    let masterCalls = 0;
    const origSyncMasters = market.syncMastersAtomic.bind(market);
    market.syncMastersAtomic = async (syncId?: string) => {
      masterCalls += 1;
      return origSyncMasters(syncId);
    };
    let enteredPostSync!: () => void;
    const onEnteredPostSync = new Promise<void>((resolve) => {
      enteredPostSync = resolve;
    });
    let releasePostSync!: () => void;
    const postSyncGate = new Promise<void>((resolve) => {
      releasePostSync = resolve;
    });
    const sync = new MarketDataSync(store, kis, market, () => false, async () => {
      enteredPostSync();
      await postSyncGate;
    });
    try {
      const started = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(started.code, 202);
      await onEnteredPostSync;

      const beforeRun = store.syncRuns(1, true)[0];
      assert.ok(beforeRun);
      assert.equal(beforeRun.status, 'succeeded');

      const dupDuringPostSync = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal(dupDuringPostSync.code, 202);
      assert.equal((dupDuringPostSync.body as { deduplicated?: boolean }).deduplicated, true);

      releasePostSync();
      await sync.waitForIdle();

      assert.equal(masterCalls, 1);
      const afterRun = store.syncRuns(1, true)[0];
      assert.ok(afterRun);
      assert.equal(afterRun.runId, beforeRun.runId);
      assert.equal(afterRun.status, 'succeeded', '이미 확정된 market_sync_runs 상태가 사후 partial로 변조되면 안 된다');
      assert.equal(afterRun.reasonCode, null);
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 8) [R2 Major 1] instruments.length > 0이나 069500이 누락된 스냅샷에서 직접 includeMaster=true 호출 시 마스터 1회 복구 후 일봉 수집 완료
  {
    const store = new Store(':memory:');
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
        sha256: 'e'.repeat(64),
        collectedAt: '2026-12-07T08:00:00.000Z',
        rows: [
          {
            code: '005930',
            isin: 'KR7005930003',
            name: '삼성전자',
            exchange: 'KOSPI',
            kind: 'stock',
            group: 'ST',
            tradingHalted: false,
            liquidation: false,
          },
        ],
      },
    ]);
    const kis = makeMockKis(() => null);
    const market = new MarketData(store, kis, fixtureMasterTransport);
    let masterCalls = 0;
    market.syncMastersAtomic = async () => {
      masterCalls += 1;
      seedMaster(store);
    };
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const started = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal(started.code, 202);
      await sync.waitForIdle();

      assert.equal(masterCalls, 1, '069500 누락 시 REFERENCE_UNAVAILABLE 조기 종료 전에 마스터 복구가 1회 실행되어야 한다');
      const latest = store.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.status, 'succeeded');
      assert.equal(latest.succeededSymbols, 1);
      assert.equal(latest.masterRefreshed, true);
    } finally {
      sync.close();
      kis.close();
      store.close();
    }
  }

  // 8-b) [R3 Major 1] 069500 누락 스냅샷에서 includeMaster=false 실행 중 includeMaster=true 합류 시 선행 복구 1회로 일봉 수집 진행 + 복구 실패 시 중복 미실행 검증
  {
    const seedOnlySamsung = (store: Store) => {
      store.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
          sha256: 'e'.repeat(64),
          collectedAt: '2026-12-07T08:00:00.000Z',
          rows: [
            {
              code: '005930',
              isin: 'KR7005930003',
              name: '삼성전자',
              exchange: 'KOSPI',
              kind: 'stock',
              group: 'ST',
              tradingHalted: false,
              liquidation: false,
            },
          ],
        },
      ]);
    };

    // (a) 승격 합류 후 선행 복구 성공 -> 069500 복구 및 당해 실행 일봉 수집 정상 완료
    const storeOk = new Store(':memory:');
    seedOnlySamsung(storeOk);
    const kisOk = makeMockKis(() => null);
    const marketOk = new MarketData(storeOk, kisOk, fixtureMasterTransport);
    let okMasterCalls = 0;
    marketOk.syncMastersAtomic = async () => {
      okMasterCalls += 1;
      seedMaster(storeOk);
    };
    const syncOk = new MarketDataSync(storeOk, kisOk, marketOk, () => false);
    try {
      const first = syncOk.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      const promoted = syncOk.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal(first.code, 202);
      assert.equal(promoted.code, 202);
      assert.equal((promoted.body as { deduplicated?: boolean }).deduplicated, true);

      await syncOk.waitForIdle();

      assert.equal(okMasterCalls, 1, '승격 합류 요청도 069500 누락 시 선행 복구를 1회 실행해야 한다');
      const latest = storeOk.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.status, 'succeeded');
      assert.equal(latest.succeededSymbols, 1);
      assert.equal(latest.masterRefreshed, true);
    } finally {
      syncOk.close();
      kisOk.close();
      storeOk.close();
    }

    // (b) 선행 복구 실행 도중 추가 includeMaster=true가 합류하고 복구가 503 실패해도 중복 분리 재시도 없이 정확히 1회만 시도
    const storeFail = new Store(':memory:');
    seedOnlySamsung(storeFail);
    const kisFail = makeMockKis(() => null);
    let enteredRecovery!: () => void;
    const onEnteredRecovery = new Promise<void>((resolve) => {
      enteredRecovery = resolve;
    });
    let releaseRecoveryFail!: () => void;
    const recoveryFailGate = new Promise<void>((resolve) => {
      releaseRecoveryFail = resolve;
    });
    const marketFail = new MarketData(storeFail, kisFail, async () => {
      enteredRecovery();
      await recoveryFailGate;
      return new Response('DWS 503', { status: 503 });
    });
    let failMasterCalls = 0;
    const origSyncFail = marketFail.syncMastersAtomic.bind(marketFail);
    marketFail.syncMastersAtomic = async (syncId?: string) => {
      failMasterCalls += 1;
      return origSyncFail(syncId);
    };
    const syncFail = new MarketDataSync(storeFail, kisFail, marketFail, () => false);
    try {
      const first = syncFail.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      const promoted = syncFail.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      assert.equal(first.code, 202);
      assert.equal((promoted.body as { deduplicated?: boolean }).deduplicated, true);

      await onEnteredRecovery;
      // 복구 실패 직전 동시 합류가 한 번 더 도착해도 이번 1회 시도로 소비되어 중복 재시도가 발생하면 안 된다
      const concurrentDuringFail = syncFail.start({ trigger: 'manual', targetDate, limit: 1, includeMaster: true });
      assert.equal(concurrentDuringFail.code, 202);
      assert.equal((concurrentDuringFail.body as { deduplicated?: boolean }).deduplicated, true);

      releaseRecoveryFail();
      await syncFail.waitForIdle();

      assert.equal(failMasterCalls, 1, '선행 복구 실패 중 동시 합류가 있더라도 syncMastersAtomic은 정확히 1회만 호출되어야 한다');
      const latest = storeFail.syncRuns(1, true)[0];
      assert.ok(latest);
      assert.equal(latest.status, 'failed');
      assert.equal(latest.reasonCode, 'REFERENCE_UNAVAILABLE');
      assert.equal(latest.masterRefreshed, false);
    } finally {
      syncFail.close();
      kisFail.close();
      storeFail.close();
    }
  }

  // 9) [R2 Major 2 + Minor 1] detachedMasterRefreshJob 실행 중(sync.running===false) market.busy===true 및 refreshMaster() 상호 배제 + 실패 경고 로그 검증
  {
    const store = new Store(':memory:');
    seedMaster(store);
    const kis = makeMockKis(() => null);
    let enteredDetachedDownload!: () => void;
    const onEnteredDetachedDownload = new Promise<void>((resolve) => {
      enteredDetachedDownload = resolve;
    });
    let releaseDetachedDownload!: () => void;
    const detachedDownloadGate = new Promise<void>((resolve) => {
      releaseDetachedDownload = resolve;
    });
    let downloadCalls = 0;
    const gatedMasterTransport: typeof fetch = async (url) => {
      downloadCalls += 1;
      if (downloadCalls === 1) {
        enteredDetachedDownload();
        await detachedDownloadGate;
      }
      const m = String(url).includes('kospi') ? 'kospi' : 'kosdaq';
      return new Response(readFileSync(new URL(`./fixtures/${m}-master.zip`, import.meta.url)));
    };
    const market = new MarketData(store, kis, gatedMasterTransport, () => sync.running);
    const sync = new MarketDataSync(store, kis, market, () => false);
    try {
      const started = sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(started.code, 202);

      // 종료 직전 마이크로태스크에서 includeMaster=true 합류 -> detachedMasterRefreshJob 시작
      await sync.waitForDailyBarsIdle().then(() => {
        sync.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      });
      await onEnteredDetachedDownload;
      // job.finally()가 active를 정리해 sync.running === false가 된 시점까지 한 틱 양보
      await delay(10);

      assert.equal(sync.running, false, '직전 SyncRun 종료 후 sync.running은 false다');
      assert.equal(market.busy, true, 'detachedMasterRefreshJob 실행 중 market.busy는 true여야 한다');
      assert.equal(market.masterSyncRunning, true, 'detachedMasterRefreshJob 실행 중 market.masterSyncRunning은 true여야 한다');
      assert.throws(
        () => market.refreshMaster(),
        /진행 중/,
        'detachedMasterRefreshJob 진행 중 동시 refreshMaster() 진입은 차단되어야 한다',
      );
      const concurrentSync = sync.start({ trigger: 'manual', targetDate, limit: 1, includeMaster: false });
      assert.equal(concurrentSync.code, 409, 'detachedMasterRefreshJob 진행 중 신규 sync.start()도 409로 차단되어야 한다');

      releaseDetachedDownload();
      await sync.waitForIdle();

      assert.equal(market.busy, false);
      assert.equal(market.masterSyncRunning, false);
      assert.equal(
        store.masterData().sources.every((src) => src.phase === 'ready'),
        true,
        '상호 배제 보호 하에 ready 마스터 상태가 오염 없이 저장되어야 한다',
      );
    } finally {
      sync.close();
      kis.close();
      store.close();
    }

    // [R2 Minor 1] detachedMasterRefreshJob 실패 시 구조화된 경고 로그 출력 확인
    const storeWarn = new Store(':memory:');
    seedMaster(storeWarn);
    const kisWarn = makeMockKis(() => null);
    const marketWarn = new MarketData(storeWarn, kisWarn, async () => new Response('DWS 503', { status: 503 }));
    const syncWarn = new MarketDataSync(storeWarn, kisWarn, marketWarn, () => false);
    const warnLogs: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnLogs.push(args.map(String).join(' '));
    };
    try {
      const started = syncWarn.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: false });
      assert.equal(started.code, 202);
      await syncWarn.waitForDailyBarsIdle().then(() => {
        syncWarn.start({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true });
      });
      await syncWarn.waitForIdle();
      assert.ok(
        warnLogs.some((line) => line.includes('detached_master_refresh_failed')),
        'detachedMasterRefreshJob 실패 시 구조화된 경고 로그가 기록되어야 한다',
      );
    } finally {
      console.warn = origWarn;
      syncWarn.close();
      kisWarn.close();
      storeWarn.close();
    }
  }

  // 10) [R3 Minor 1] detachedMasterRefreshJob 실행 중(sync.running===false, market.masterSyncRunning===true) HTTP POST /api/morning/scan 및 /api/data/master/refresh 모두 409 COLLECTION_ACTIVE 반환 검증
  {
    const storeHttp = new Store(':memory:');
    seedMaster(storeHttp);
    const failingDailyKis = new KisClient(
      { key: 'K541', secret: 'S541', account: '12345678', product: '01' },
      async (input) => {
        const u = new URL(String(input));
        if (u.pathname.endsWith('/tokenP')) {
          return Response.json({ access_token: 'TOK_541_HTTP', expires_in: 86_400 });
        }
        return new Response('kis daily fail', { status: 500 });
      },
      0,
      undefined,
      () => Date.now(),
      { ipc: false },
    );
    let enteredDetachedHttp!: () => void;
    const onEnteredDetachedHttp = new Promise<void>((resolve) => {
      enteredDetachedHttp = resolve;
    });
    let releaseDetachedHttp!: () => void;
    const detachedHttpGate = new Promise<void>((resolve) => {
      releaseDetachedHttp = resolve;
    });
    const realFetch = globalThis.fetch;
    let dwsHits = 0;
    const restoreFetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://new.real.download.dws.co.kr/common/master/')) {
        dwsHits += 1;
        if (dwsHits === 1) {
          enteredDetachedHttp();
          await detachedHttpGate;
        }
        const m = urlStr.includes('kospi') ? 'kospi' : 'kosdaq';
        return new Response(readFileSync(new URL(`./fixtures/${m}-master.zip`, import.meta.url)));
      }
      return realFetch(input, init);
    });
    const srv = await startTestServer(storeHttp, failingDailyKis);
    try {
      // 069500 일봉 500 실패 -> SyncRun 종료(active=null, sync.running=false) 직후 미시도 includeMaster가 detachedMasterRefreshJob으로 인계
      const syncRes = await realFetch(`${srv.url}/api/data/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
        body: JSON.stringify({ trigger: 'post_close', targetDate, limit: 1, includeMaster: true }),
      });
      assert.equal(syncRes.status, 202);
      await onEnteredDetachedHttp;

      const inv = await (await realFetch(`${srv.url}/api/data/sync`)).json();
      assert.equal(inv.active, null, 'detachedMasterRefreshJob 시점에는 sync.running(active)이 종료 상태여야 한다');

      const scanRes = await realFetch(`${srv.url}/api/morning/scan`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
        body: '{}',
      });
      assert.equal(scanRes.status, 409, 'masterSyncRunning 중 POST /api/morning/scan은 409 COLLECTION_ACTIVE를 반환해야 한다');
      assert.equal((await scanRes.json()).reasonCode, 'COLLECTION_ACTIVE');

      const masterRes = await realFetch(`${srv.url}/api/data/master/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
        body: '{}',
      });
      assert.equal(masterRes.status, 409, 'masterSyncRunning 중 POST /api/data/master/refresh도 409 COLLECTION_ACTIVE를 반환해야 한다');
      assert.equal((await masterRes.json()).reasonCode, 'COLLECTION_ACTIVE');

      releaseDetachedHttp();
      await delay(20);
    } finally {
      releaseDetachedHttp();
      restoreFetch.mock.restore();
      await srv.close();
      failingDailyKis.close();
      storeHttp.close();
    }
  }
});
