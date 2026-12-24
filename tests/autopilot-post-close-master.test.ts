import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { krxTradingDates } from '../shared/krx-calendar.ts';
import { PaperAutopilot } from '../server/autopilot/service.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { PaperBroker } from '../server/paper.ts';
import { Realtime, assertPaperKisWsEndpoint, type SocketFactory } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

class FakeSocket extends EventEmitter {
  send(_raw: string) {}
  pong(_raw: string) {}
  ping() {}
  terminate() {
    this.emit('close');
  }
}

function createHarness(initialNowMs: number, sessionDate: string) {
  const nowMs = initialNowMs;
  const readNow = () => nowMs;
  const store = new Store(':memory:');
  const targetCompact = sessionDate.replaceAll('-', '');
  const expectedDates = krxTradingDates('20260720', targetCompact);

  const transport: typeof fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/oauth2/tokenP') {
      return Response.json({ access_token: 'TOK_POST_CLOSE_541', expires_in: 86_400 });
    }
    if (u.pathname === '/oauth2/Approval') {
      return Response.json({ approval_key: 'APP_POST_CLOSE_541' });
    }
    if (u.pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: [],
        output2: [
          {
            dnca_tot_amt: '10000000',
            nxdy_excc_amt: '10000000',
            prvs_rcdl_excc_amt: '10000000',
            tot_evlu_amt: '10000000',
            scts_evlu_amt: '0',
            evlu_pfls_smtl_amt: '0',
          },
        ],
      });
    }
    if (u.pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({ rt_cd: '0', output1: [] });
    }
    if (u.pathname.endsWith('/inquire-daily-itemchartprice')) {
      const from = u.searchParams.get('FID_INPUT_DATE_1') ?? '';
      const to = u.searchParams.get('FID_INPUT_DATE_2') ?? '';
      const slice = expectedDates.filter((d) => d >= from && d <= to).slice(-100);
      return Response.json({
        rt_cd: '0',
        output2: [...slice].reverse().map((date) => ({
          stck_bsop_date: date,
          stck_oprc: '35000',
          stck_hgpr: '35500',
          stck_lwpr: '34800',
          stck_clpr: '35200',
          acml_vol: '1000000',
        })),
      });
    }
    throw new Error(`Unexpected KIS endpoint: ${u.pathname}`);
  };

  const kis = new KisClient(
    { key: 'K541', secret: 'S541', account: '12345678', product: '01' },
    transport,
    0,
    undefined,
    readNow,
    { ipc: false },
  );
  const paper = new PaperBroker(store, kis);
  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    return new FakeSocket();
  }) as unknown as SocketFactory;
  const realtime = new Realtime(
    store,
    paper,
    {
      approvalKey: '',
      htsId: 'HTS541',
      session: { date: sessionDate, open: '09:00', close: '15:30', verified: true },
    },
    connect,
    readNow,
  );
  const market = new MarketData(store, kis, async () => {
    throw new Error('offline test fetch');
  });
  let masterSyncCalls = 0;
  const seedFreshMasters = (collectedAt: string, syncId?: string) => {
    store.saveMasters(
      [
        {
          exchange: 'KOSPI',
          source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
          sha256: 'a'.repeat(64),
          collectedAt,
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
        {
          exchange: 'KOSDAQ',
          source: 'https://new.real.download.dws.co.kr/common/master/kosdaq_code.mst.zip',
          sha256: 'b'.repeat(64),
          collectedAt,
          rows: [
            {
              code: '229200',
              isin: 'KR7229200008',
              name: 'KODEX 코스닥150',
              exchange: 'KOSDAQ',
              kind: 'etf',
              group: 'EF',
              tradingHalted: false,
              liquidation: false,
            },
          ],
        },
      ],
      syncId,
    );
  };
  seedFreshMasters('2026-12-07T08:00:00.000Z');
  market.syncMastersAtomic = async (syncId?: string) => {
    masterSyncCalls += 1;
    seedFreshMasters(new Date(readNow()).toISOString(), syncId);
  };
  const sync = new MarketDataSync(store, kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: readNow,
    random: () => 0,
  });

  return {
    store,
    kis,
    market,
    sync,
    autopilot,
    getMasterSyncCalls: () => masterSyncCalls,
    cleanup: async () => {
      await sync.waitForIdle().catch(() => {});
      autopilot.close();
      sync.close();
      realtime.stop(true);
      kis.close();
      store.close();
    },
  };
}

test('issue #541: AutopilotService 장후 마감(executeDailyClose)은 includeMaster=true로 동기화를 시작하고 마스터를 갱신한다', async (t) => {
  const nowMs = Date.parse('2026-12-08T15:45:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const h = createHarness(nowMs, '2026-12-08');
  try {
    const observedStartInputs: unknown[] = [];
    const origStart = h.sync.start.bind(h.sync);
    h.sync.start = (input: unknown) => {
      observedStartInputs.push(input);
      return origStart(input);
    };

    const close = await h.autopilot.runPostCloseIfDue('2026-12-08');
    assert.ok(close);
    assert.equal(close.syncTriggered, true);
    assert.equal(observedStartInputs.length, 1);
    assert.deepEqual(observedStartInputs[0], {
      trigger: 'post_close',
      targetDate: '20261208',
      includeMaster: true,
    });

    await h.sync.waitForIdle();
    const latestRun = h.store.syncRuns(1, true)[0];
    assert.ok(latestRun);
    assert.equal(latestRun.status, 'succeeded');
    assert.equal(latestRun.masterRefreshed, true);
    assert.equal(h.getMasterSyncCalls(), 1);
    assert.equal(h.store.masterData().sources.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('issue #541: 장전 유휴 직전 거래일 확정 일봉 백필 경로는 개장 지연 방지를 위해 includeMaster=false를 유지한다', async (t) => {
  const nowMs = Date.parse('2026-12-09T08:15:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  const h = createHarness(nowMs, '2026-12-09');
  try {
    const observedStartInputs: unknown[] = [];
    const origStart = h.sync.start.bind(h.sync);
    h.sync.start = (input: unknown) => {
      observedStartInputs.push(input);
      return origStart(input);
    };

    // 장전 유휴 보정 실행 (직전 거래일 20261208 확정 일봉 부재)
    const res = h.autopilot.runIdlePreOpenBackfillIfDue();
    assert.equal(res.triggered, true);
    assert.equal(res.expectedPriorCompact, '20261208');
    assert.equal(observedStartInputs.length, 1);
    assert.deepEqual(observedStartInputs[0], {
      trigger: 'post_close',
      targetDate: '20261208',
      includeMaster: false,
    });

    await h.sync.waitForIdle();
    const latestRun = h.store.syncRuns(1, true)[0];
    assert.ok(latestRun);
    assert.equal(latestRun.masterRefreshed, false);
    assert.equal(h.getMasterSyncCalls(), 0);

    // 정적 계약 가드: service.ts 내 sync.start 호출 5곳 중 장전 백필 4곳은 false 유지, 장후 마감 1곳만 true
    const serviceSource = readFileSync(
      new URL('../server/autopilot/service.ts', import.meta.url),
      'utf8',
    );
    const includeMasterFlags = [...serviceSource.matchAll(/includeMaster:\s*(true|false)/g)].map(
      (m) => m[1],
    );
    assert.equal(includeMasterFlags.filter((v) => v === 'true').length, 1);
    assert.equal(includeMasterFlags.filter((v) => v === 'false').length, 4);
  } finally {
    await h.cleanup();
  }
});
