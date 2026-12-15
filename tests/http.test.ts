import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { Store } from '../server/store.ts';
import { KisClient } from '../server/kis.ts';
import { startTestServer } from './test-server.ts';

test('HTTP rejects foreign origins, rebinding host and missing custom header; valid request uses persisted state', async () => {
  const store = new Store(':memory:');
  const { url: baseUrl, port, close } = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    const url = `${baseUrl}/api/risk/halt`;
    const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
    assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://evil.test' }, body: '{"halted":true}' })).status, 403);
    const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(url, { method: 'POST', headers: { ...headers, Host: `evil.test:${port}` } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end('{"halted":true}');
    });
    assert.equal(badHostStatus, 403);
    assert.equal((await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"halted":true}' })).status, 403);
    assert.equal(store.read().risk.halted, false);
    assert.equal((await fetch(url, { method: 'POST', headers, body: '{"halted":true}' })).status, 200);
    const response = await fetch(`${baseUrl}/api/state`); const state = await response.json(); assert.equal(state.risk.halted, true);
    const invalid = await fetch(url, { method: 'POST', headers, body: '{"halted":"false"}' }); assert.equal(invalid.status, 400);
    assert.equal(store.read().risk.halted, true);
    const live = await fetch(`${baseUrl}/api/kis/check`, { method: 'POST', headers, body: '{}' }); assert.equal(live.status, 400);
    store.savePaper({ requestId: 'persisted', code: '005930', side: 'buy', qty: 1, price: 70000, createdAt: '2026-11-14', tradeDate: '20261114', status: 'unknown', filled: 0, remaining: 1, message: '확인 필요' });
    const ledger = await (await fetch(`${baseUrl}/api/kis/ledger`)).json();
    assert.equal(ledger.orders[0].status, 'unknown'); assert.equal(ledger.orders[0].requestId, 'persisted');
  } finally { await close(); store.close(); }
});

test('state API shares a validated status contract without broker I/O, secrets or DEMO mixing', async () => {
  const { stateSnapshotSchema } = await import('../shared/contracts.ts');
  const store = new Store(':memory:'); let calls = 0, fail = false;
  const kis = new KisClient({ key: 'fixture-key', secret: 'fixture-secret', account: '00000000', product: '01' }, async url => {
    calls++;
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    if (fail) return new Response('<html>fixture-secret fixture-token</html>', { status: 502 });
    return Response.json({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '123456', tot_evlu_amt: '123456' }] });
  }, 0);
  const { url: baseUrl, close } = await startTestServer(store, kis);
  const logs: unknown[][] = []; const oldLog = console.log, oldError = console.error;
  console.log = (...args) => { logs.push(args); }; console.error = (...args) => { logs.push(args); };
  try {
    const read = async () => stateSnapshotSchema.parse(await (await fetch(`${baseUrl}/api/state`)).json());
    const before = await read(); assert.equal(calls, 0); assert.equal(before.connection.status.phase, 'disconnected');
    assert.equal(before.connection.injection.phase, 'present'); assert.equal(before.connection.authentication.phase, 'unverified');
    assert.equal(before.status.environment, 'demo'); assert.equal(before.status.source, 'synthetic');
    const post = () => fetch(`${baseUrl}/api/kis/check`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: '{}' });
    assert.equal((await post()).status, 200);
    const good = await read(); assert.equal(good.connection.status.phase, 'ready'); assert.equal(good.connection.balance?.cash, 123456); assert.equal(good.cash, before.cash);
    assert.equal(good.connection.authentication.phase, 'ready'); assert.ok(good.connection.authentication.lastSuccessAt);
    assert.equal(good.instanceId, before.instanceId); assert.equal(good.startedAt, before.startedAt);
    assert.ok(Number.isFinite(Date.parse(before.startedAt))); assert.ok(Date.parse(before.startedAt) <= Date.now());
    assert.equal(before.connection.checkStartedAt, null); assert.ok(good.connection.checkStartedAt);
    const requestCount = calls;
    await read(); await read(); assert.equal(calls, requestCount);
    fail = true; const failed = await post(); assert.equal(failed.status, 400);
    const body = await failed.text(); const stale = await read();
    assert.equal(stale.connection.status.phase, 'error'); assert.equal(stale.connection.status.complete, false); assert.equal(stale.connection.connected, false);
    assert.equal(stale.connection.failure?.kind, 'upstream'); assert.equal(stale.connection.authentication.phase, 'ready');
    assert.equal(stale.connection.balance?.cash, 123456); assert.equal(stale.connection.status.lastSuccessAt, good.connection.status.lastSuccessAt);
    for (const value of [body, JSON.stringify(stale), JSON.stringify(logs)]) for (const secret of ['fixture-key', 'fixture-secret', 'fixture-token', '00000000']) assert.ok(!value.includes(secret));
  } finally { console.log = oldLog; console.error = oldError; await close(); store.close(); }
});

test('KIS orderbook and intraday HTTP endpoints isolate failures from /api/kis/market, fail-closed on rate-limit/queue cap and redact secrets', async () => {
  const { randomUUID } = await import('node:crypto');
  const { kisOrderbookSchema, kisIntradaySchema } = await import('../shared/contracts.ts');
  const { koreaDate } = await import('../server/kis.ts');
  const store = new Store(':memory:');
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  let mode: 'ok' | 'offhours' | 'ratelimit-429' | 'ratelimit-egw' | 'raw-crash' = 'ok';
  let holdQueue: Promise<void> | null = null;
  let barHits = 0;
  const today = koreaDate();

  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async url => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
      if (holdQueue) await holdQueue;
      if (u.includes('inquire-price')) {
        return Response.json({
          rt_cd: '0',
          output: { stck_prpr: '72800', prdy_ctrt: '1.5', stck_mxpr: '94600', stck_llam: '51000', aspr_unit: '100', temp_stop_yn: 'N' },
        });
      }
      if (u.includes('inquire-daily-itemchartprice')) {
        barHits++;
        return Response.json({
          rt_cd: '0',
          output2: [
            { stck_bsop_date: '20261127', stck_clpr: '71800' },
            { stck_bsop_date: today, stck_clpr: '72800' },
          ],
        });
      }
      if (mode === 'ratelimit-429') {
        return new Response('fixture-secret fixture-token raw-header', { status: 429 });
      }
      if (mode === 'ratelimit-egw') {
        return Response.json({ rt_cd: '1', msg_cd: 'EGW00201', msg1: 'fixture-secret 12345678' });
      }
      if (mode === 'raw-crash') {
        throw new Error('fixture-secret fixture-token 12345678');
      }
      if (u.includes('inquire-asking-price-exp-ccn')) {
        if (mode === 'offhours') {
          return Response.json({ rt_cd: '0', output1: { askp1: '0', bidp1: '0', total_askp_rsqn: '0', total_bidp_rsqn: '0', aspr_acpt_hour: '000000' } });
        }
        return Response.json({
          rt_cd: '0',
          output1: { askp1: '72900', askp_rsqn1: '300', bidp1: '72800', bidp_rsqn1: '450', total_askp_rsqn: '300', total_bidp_rsqn: '450', aspr_acpt_hour: '100500' },
          output2: { antc_cnpr: '72800' },
        });
      }
      if (u.includes('inquire-time-itemchartprice')) {
        if (mode === 'offhours') {
          return Response.json({ rt_cd: '0', output2: [] });
        }
        return Response.json({
          rt_cd: '0',
          output2: [{ stck_bsop_date: today, stck_cntg_hour: '090000', stck_oprc: '72500', stck_hgpr: '72900', stck_lwpr: '72400', stck_prpr: '72800', cntg_vol: '1000' }],
        });
      }
      return Response.json({ rt_cd: '0' });
    },
    0,
  );

  const { url: baseUrl, close } = await startTestServer(store, kis);
  const post = (path: string, payload: unknown) => fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(payload) });
  try {
    // 1) 코드 화이트리스트 검증 (400)
    assert.equal((await post('/api/kis/orderbook', { code: 'BAD' })).status, 400);
    assert.equal((await post('/api/kis/intraday', { code: '005930', extra: 1 })).status, 400);

    // 2) 정상 200 응답 및 스키마 확인
    const obOk = await post('/api/kis/orderbook', { code: '005930' });
    assert.equal(obOk.status, 200);
    const obJson = await obOk.json();
    assert.equal(kisOrderbookSchema.safeParse(obJson).success, true);
    assert.equal(obJson.asks.length, 1);
    assert.equal(obJson.expectedPrice, 72800);

    const intraOk = await post('/api/kis/intraday', { code: '005930' });
    assert.equal(intraOk.status, 200);
    const intraJson = await intraOk.json();
    assert.equal(kisIntradaySchema.safeParse(intraJson).success, true);

    // 3) 장외 빈 배열 200 반환 (다른 종목 코드로 캐시 미적중 조회)
    mode = 'offhours';
    const obOff = await (await post('/api/kis/orderbook', { code: '000660' })).json();
    assert.deepEqual(obOff.asks, []);
    assert.deepEqual(obOff.bids, []);
    const intraOff = await (await post('/api/kis/intraday', { code: '000660' })).json();
    assert.deepEqual(intraOff.bars, []);
    assert.equal(intraOff.sessionDate, today);

    // 4) Rate-limit (429 / EGW00201) 시 429 반환 및 비밀정보 0 노출 + /api/kis/market 격리 확인
    mode = 'ratelimit-429';
    const rl429 = await post('/api/kis/orderbook', { code: '035420' });
    assert.equal(rl429.status, 429);
    const rl429Text = await rl429.text();
    mode = 'ratelimit-egw';
    const rlEgw = await post('/api/kis/intraday', { code: '035420' });
    assert.equal(rlEgw.status, 429);
    const rlEgwText = await rlEgw.text();

    mode = 'raw-crash';
    const crashRes = await post('/api/kis/orderbook', { code: '005380' });
    assert.equal(crashRes.status, 503);
    const crashText = await crashRes.text();

    for (const text of [rl429Text, rlEgwText, crashText]) {
      for (const secret of ['fixture-key', 'fixture-secret', 'fixture-token', '12345678', 'raw-header']) {
        assert.ok(!text.includes(secret), `leaked ${secret} in ${text}`);
      }
    }

    // 호가·분봉 연속 장애 직후에도 /api/kis/market은 동일 스키마 { quote, bars, message }로 정상 동작하며 bars를 15초 캐시한다.
    mode = 'ok';
    const mkt1 = await post('/api/kis/market', { code: '069500' });
    assert.equal(mkt1.status, 200);
    const mktJson = await mkt1.json();
    assert.deepEqual(Object.keys(mktJson).sort(), ['bars', 'message', 'quote']);
    const mkt2 = await post('/api/kis/market', { code: '069500' });
    assert.equal(mkt2.status, 200);
    assert.equal(barHits, 1, 'bars cached across /api/kis/market calls');

    // 5) 큐 포화(pending >= 30) 시 503 fail-closed (고정 타이머 대기 없이 초과분 503 확정 직후 큐 해제)
    let releaseQueue!: () => void;
    holdQueue = new Promise<void>(resolve => { releaseQueue = resolve; });
    let rejectedCount = 0;
    const batch = Array.from({ length: 32 }, (_, idx) =>
      post('/api/kis/orderbook', { code: String(100000 + idx) }).then(res => {
        if (res.status === 503 && ++rejectedCount >= 2) releaseQueue();
        return res;
      }),
    );
    const batchRes = await Promise.all(batch);
    assert.equal(batchRes.filter(r => r.status === 503).length, 2, 'excess queued requests fail closed with 503');
    assert.equal(batchRes.filter(r => r.status === 200).length, 30);
    holdQueue = null;

    // 6) HTTP /api/orders(MARKET) 및 /api/orders/revise(404/409/400 차단 이벤트 + 롤백) 검증
    const missingRev = await post('/api/orders/revise', { id: 'no-such-order', qty: 1, price: 70_000 });
    assert.equal(missingRev.status, 404);
    assert.equal((await missingRev.json()).code, 'demo-order-not-found');

    const limRes = await post('/api/orders', { code: '005930', side: 'buy', qty: 1, price: 70_000, requestId: randomUUID() });
    assert.equal(limRes.status, 200);
    const limOrder = (await limRes.json()).order;

    // 무변이 정정 시 400 + '주문 정정 차단' 경고 이벤트 저장 및 기존 주문 보존
    const noopRev = await post('/api/orders/revise', { id: limOrder.id, qty: 1, price: 70_000 });
    assert.equal(noopRev.status, 400);
    assert.equal((await noopRev.json()).code, 'demo-order-invalid');
    const afterNoop = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.ok(afterNoop.events.some((e: { title: string; level: string }) => e.title === '주문 정정 차단' && e.level === 'warning'));
    assert.equal(afterNoop.orders.find((o: { id: string }) => o.id === limOrder.id).revisedAt, undefined);

    // 시장가 주문 HTTP 즉시 체결 및 시장가 정정 시 409 차단
    const mktOrderRes = await post('/api/orders', { code: '005930', side: 'sell', qty: 2, orderType: 'MARKET', requestId: randomUUID() });
    assert.equal(mktOrderRes.status, 200);
    const mktOrderBody = await mktOrderRes.json();
    assert.equal(mktOrderBody.order.status, 'filled');
    assert.equal(mktOrderBody.order.orderType, 'MARKET');
    assert.equal(mktOrderBody.order.tax, 291);

    const mktRev = await post('/api/orders/revise', { id: mktOrderBody.order.id, qty: 1, price: 72_800 });
    assert.equal(mktRev.status, 409);
    assert.equal((await mktRev.json()).code, 'demo-order-not-pending');
  } finally {
    holdQueue = null;
    await close();
    store.close();
  }
});

test('P1: POST /api/kis/order 사전 잔고 조회 HTTP 500 및 로컬 차단 시 KIS 주문 요청 차단 이벤트 detail에 단계·사유·미전송이 구분 기록되고 paper_orders가 0건 유지된다', async t => {
  // 미공지 특수 개장일(2027-01-04 · 2027-11-18) 및 2028+ 달력 만료일에도 일반 수동 주문 경로가 결정론적으로 동작하도록 고정한다.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:00:00+09:00') });
  t.after(() => t.mock.timers.reset());
  const { randomUUID } = await import('node:crypto');
  const { stateSnapshotSchema } = await import('../shared/contracts.ts');
  const store = new Store(':memory:');
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  let mode: 'balance-500' | 'quote-500' | 'ok' = 'balance-500';
  let orderPostCalls = 0;
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '50123456', product: '01' },
    async url => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
      if (u.includes('/order-cash')) {
        orderPostCalls++;
        return Response.json({ rt_cd: '0', output: { ODNO: '0001', KRX_FWDG_ORD_ORGNO: '12345' } });
      }
      if (u.includes('/inquire-balance')) {
        if (mode === 'balance-500') {
          return Response.json(
            { rt_cd: '1', msg_cd: 'OPSQ0002', msg1: 'fixture-secret 50123456 fixture-token' },
            { status: 500 },
          );
        }
        return Response.json({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }] });
      }
      if (u.includes('/inquire-daily-ccld')) {
        return Response.json({ rt_cd: '0', output1: [] });
      }
      if (u.includes('/inquire-price')) {
        if (mode === 'quote-500') {
          return new Response('<html>500 gateway fixture-secret</html>', { status: 500 });
        }
        return Response.json({
          rt_cd: '0',
          output: { stck_prpr: '70000', prdy_ctrt: '1.0', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' },
        });
      }
      return Response.json({ rt_cd: '0' });
    },
    0,
  );
  const { url: baseUrl, close } = await startTestServer(store, kis);
  const post = (path: string, payload: unknown) => fetch(`${baseUrl}${path}`, { method: 'POST', headers, body: JSON.stringify(payload) });
  try {
    // 1) 사전 잔고 조회 HTTP 500 (OPSQ0002) -> 사전 조회 실패 + HTTP 500 + OPSQ0002 + 미전송 기록, paper_orders 0건
    const req1 = randomUUID();
    const res1 = await post('/api/kis/order', { code: '005930', side: 'buy', qty: 1, price: 70000, requestId: req1 });
    assert.equal(res1.status, 400);
    assert.equal(orderPostCalls, 0);
    assert.equal(store.paperOrders().length, 0);

    // 2) 사전 시세 조회 HTTP 500 (비-JSON HTML) -> 사전 시세 조회 실패 + HTTP 500 + 미전송 기록
    mode = 'quote-500';
    const req2 = randomUUID();
    const res2 = await post('/api/kis/order', { code: '005930', side: 'buy', qty: 1, price: 70000, requestId: req2 });
    assert.equal(res2.status, 400);
    assert.equal(orderPostCalls, 0);
    assert.equal(store.paperOrders().length, 0);

    // 3) 입력 검증 실패 -> 입력 검증 실패 + 미전송 기록
    const req3 = randomUUID();
    const res3 = await post('/api/kis/order', { code: 'INVALID', side: 'buy', qty: 1, price: 70000, requestId: req3 });
    assert.equal(res3.status, 400);

    // 4) 위험 한도(수동 주문 수량 한도 초과) 차단 -> 위험 한도 차단 + 미전송 기록
    mode = 'ok';
    const req4 = randomUUID();
    const res4 = await post('/api/kis/order', { code: '005930', side: 'buy', qty: 100, price: 70000, requestId: req4 });
    assert.equal(res4.status, 400);
    assert.equal(orderPostCalls, 0);
    assert.equal(store.paperOrders().length, 0);

    const state = stateSnapshotSchema.parse(await (await fetch(`${baseUrl}/api/state`)).json());
    const ev1 = state.events.find(e => e.requestId === req1 && e.title === 'KIS 주문 요청 차단');
    assert.ok(ev1, '사전 잔고 조회 500 차단 이벤트가 기록되어야 합니다');
    assert.match(ev1.detail, /사전 잔고 조회 실패/);
    assert.match(ev1.detail, /HTTP 500/);
    assert.match(ev1.detail, /OPSQ0002/);
    assert.match(ev1.detail, /주문은 KIS로 전송되지 않았습니다/);

    const ev2 = state.events.find(e => e.requestId === req2 && e.title === 'KIS 주문 요청 차단');
    assert.ok(ev2, '사전 시세 조회 500 차단 이벤트가 기록되어야 합니다');
    assert.match(ev2.detail, /사전 시세 조회 실패/);
    assert.match(ev2.detail, /HTTP 500/);
    assert.match(ev2.detail, /주문은 KIS로 전송되지 않았습니다/);

    const ev3 = state.events.find(e => e.requestId === req3 && e.title === 'KIS 주문 요청 차단');
    assert.ok(ev3, '입력 검증 차단 이벤트가 기록되어야 합니다');
    assert.match(ev3.detail, /입력 검증 실패/);
    assert.match(ev3.detail, /주문은 KIS로 전송되지 않았습니다/);

    const ev4 = state.events.find(e => e.requestId === req4 && e.title === 'KIS 주문 요청 차단');
    assert.ok(ev4, '위험 한도 차단 이벤트가 기록되어야 합니다');
    assert.match(ev4.detail, /위험 한도 차단/);
    assert.match(ev4.detail, /수동 주문 한도/);
    assert.match(ev4.detail, /주문은 KIS로 전송되지 않았습니다/);

    // 모든 이벤트·상태에 민감정보 0 노출 확인
    const serialized = JSON.stringify(state);
    for (const secret of ['fixture-key', 'fixture-secret', 'fixture-token', '50123456']) {
      assert.ok(!serialized.includes(secret), `상태/이벤트에 민감정보 노출: ${secret}`);
    }
  } finally {
    await close();
    store.close();
  }
});

test('R2 Minor #2·#3: 전송 이후 order-cash HTTP 500·네트워크 실패는 원장 unknown 유지 및 미전송 오표기 0건이고, stage 없는 오류는 전송 여부 미확인으로 표기한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:00:00+09:00') });
  t.after(() => t.mock.timers.reset());
  const { randomUUID } = await import('node:crypto');
  const { formatKisOrderBlockDetail } = await import('../server/http.ts');
  const { KisFailure } = await import('../server/kis.ts');
  const { stateSnapshotSchema } = await import('../shared/contracts.ts');

  for (const dispatchMode of ['http-500', 'network-error'] as const) {
    const store = new Store(':memory:');
    const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
    let orderPostCalls = 0;
    const kis = new KisClient(
      { key: 'fixture-key', secret: 'fixture-secret', account: '50123456', product: '01' },
      async url => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
        if (u.includes('/inquire-balance')) {
          return Response.json({ rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }] });
        }
        if (u.includes('/inquire-daily-ccld')) return Response.json({ rt_cd: '0', output1: [] });
        if (u.includes('/inquire-price')) {
          return Response.json({
            rt_cd: '0',
            output: { stck_prpr: '70000', prdy_ctrt: '1.0', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' },
          });
        }
        if (u.includes('/inquire-psbl-order')) {
          return Response.json({ rt_cd: '0', output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' } });
        }
        if (u.includes('/order-cash')) {
          orderPostCalls++;
          if (dispatchMode === 'http-500') {
            return Response.json({ rt_cd: '1', msg_cd: 'OPSQ0002', msg1: 'internal error' }, { status: 500 });
          }
          throw new Error('network timeout after broker received');
        }
        return Response.json({ rt_cd: '0' });
      },
      0,
    );
    const { url: baseUrl, close } = await startTestServer(store, kis);
    try {
      const reqId = randomUUID();
      const res = await fetch(`${baseUrl}/api/kis/order`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: reqId }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.order.status, 'unknown', `${dispatchMode}: 전송 이후 실패는 unknown으로 기록되어야 합니다`);
      assert.equal(orderPostCalls, 1, `${dispatchMode}: order-cash POST는 정확히 1회만 호출`);

      const ledger = store.paperOrders();
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].requestId, reqId);
      assert.equal(ledger[0].status, 'unknown');

      const state = stateSnapshotSchema.parse(await (await fetch(`${baseUrl}/api/state`)).json());
      const reqEvents = state.events.filter(e => e.requestId === reqId);
      assert.ok(reqEvents.length >= 1);
      for (const ev of reqEvents) {
        assert.doesNotMatch(ev.detail, /전송되지 않았습니다/, `${dispatchMode}: 전송 이후 이벤트에 미전송 오표기 금지`);
        if (ev.title !== 'KIS 주문 전송 시작') {
          assert.doesNotMatch(ev.detail, /미전송/, `${dispatchMode}: 응답 이벤트에 미전송 오표기 금지`);
        }
      }
    } finally {
      await close();
      store.close();
    }
  }

  // formatKisOrderBlockDetail 직접 검증: order-cash/order-rvsecncl, stage 없는 KisFailure, 일반 Error/TypeError
  const dummyKis = new KisClient({ key: 'fixture-key', secret: 'fixture-secret', account: '50123456', product: '01' }, undefined, 0);
  const uncertainCases: { label: string; error: unknown }[] = [
    {
      label: 'order-cash KisFailure',
      error: new KisFailure('HTTP 500', 'upstream', { httpStatus: 500, code: 'OPSQ0002', endpoint: '/uapi/domestic-stock/v1/trading/order-cash' }),
    },
    {
      label: 'order-rvsecncl KisFailure',
      error: new KisFailure('HTTP 502', 'upstream', { httpStatus: 502, endpoint: '/uapi/domestic-stock/v1/trading/order-rvsecncl' }),
    },
    {
      label: 'stage 없는 KisFailure',
      error: new KisFailure('network error', 'network', { endpoint: '/uapi/domestic-stock/v1/trading/unknown-path' }),
    },
    {
      label: '일반 Error 폴백',
      error: new Error('unexpected internal state'),
    },
    {
      label: '비-KIS 내부 TypeError',
      error: new TypeError("Cannot read properties of undefined (reading 'secretInternalField')"),
    },
  ];
  for (const row of uncertainCases) {
    const detail = formatKisOrderBlockDetail(row.error, dummyKis);
    assert.match(detail, /전송 여부 미확인/, `${row.label}: 전송 여부 미확인 표기 필수`);
    assert.doesNotMatch(detail, /전송되지 않았습니다|미전송/, `${row.label}: 미전송 단정 금지`);
    assert.ok(!detail.includes('secretInternalField'), `${row.label}: 내부 런타임 오류 원문 노출 금지`);
    assert.ok(!detail.includes('Cannot read properties'), `${row.label}: 내부 TypeError 원문 노출 금지`);
  }
});

test('GET /api/state serializes isolated: true only when STOCK_DEV_DEMO_ONLY=1 and omits it otherwise', async () => {
  const { stateSnapshotSchema } = await import('../shared/contracts.ts');
  const prevEnv = process.env.STOCK_DEV_DEMO_ONLY;
  const store = new Store(':memory:');
  const { url: baseUrl, close } = await startTestServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
  );
  try {
    delete process.env.STOCK_DEV_DEMO_ONLY;
    const normalBody = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal('isolated' in normalBody, false, '일반 환경에서는 isolated 필드를 생략해야 함');
    stateSnapshotSchema.parse(normalBody);

    process.env.STOCK_DEV_DEMO_ONLY = '0';
    const zeroBody = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal('isolated' in zeroBody, false, 'STOCK_DEV_DEMO_ONLY=0에서는 isolated 필드를 생략해야 함');

    process.env.STOCK_DEV_DEMO_ONLY = '1';
    const isolatedBody = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(isolatedBody.isolated, true);
    const parsedIsolated = stateSnapshotSchema.parse(isolatedBody);
    assert.equal(parsedIsolated.isolated, true);
  } finally {
    if (prevEnv === undefined) delete process.env.STOCK_DEV_DEMO_ONLY;
    else process.env.STOCK_DEV_DEMO_ONLY = prevEnv;
    await close();
    store.close();
  }
});

