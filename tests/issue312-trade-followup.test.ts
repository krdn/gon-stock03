import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initialState } from '../shared/fixtures.ts';
import { equity } from '../shared/model.ts';
import {
  calcDemoFee as contractCalcDemoFee,
  limitOrderInput,
  orderInput,
  stateSnapshotSchema,
} from '../shared/contracts.ts';
import {
  advanceTick,
  DemoOrderError,
  MAX_DEMO_REVISE_RECEIPTS,
  placeOrder,
  reviseOrder,
} from '../server/engine.ts';
import { KisClient, koreaDate } from '../server/kis.ts';
import { makeServer } from '../server/http.ts';
import { Store } from '../server/store.ts';
import { startTestServer } from './test-server.ts';
import {
  calcDemoFee as dashboardCalcDemoFee,
  computeDemoRiskMetrics,
} from '../src/pages/dashboard-helpers.ts';

test('항목 1: 지정가 주문 정정 후 원주문 requestId·원본 본문 재시도는 기존 주문을 안전 반환하고 다른 본문은 400 거부한다', async (t) => {
  const state = initialState();
  const reqId = randomUUID();
  const originalPayload = {
    code: '005930',
    side: 'buy' as const,
    qty: 2,
    price: 70_000,
    requestId: reqId,
  };

  const placed = placeOrder(state, originalPayload);
  reviseOrder(state, { id: placed.id, qty: 3, price: 71_000 });
  reviseOrder(state, { id: placed.id, qty: 4, price: 71_500 });

  // 정정이 2회 누적된 뒤에도 원래 POST /api/orders 본문 재시도는 400 충돌 없이 기존 주문을 반환한다.
  const retried = placeOrder(state, originalPayload);
  assert.equal(retried.id, placed.id);
  assert.equal(retried.qty, 4);
  assert.equal(retried.price, 71_500);
  assert.equal(state.orders.length, 1);

  // LIMIT 명시 여부가 달라져도 동일 의도로 처리한다.
  const retriedExplicitLimit = placeOrder(state, { ...originalPayload, orderType: 'LIMIT' });
  assert.equal(retriedExplicitLimit.id, placed.id);

  // 다른 본문(수량/가격/정정된 본문/방향/종목/시장가 전환)은 반드시 충돌 거부한다.
  assert.throws(() => placeOrder(state, { ...originalPayload, qty: 5 }), /동일 요청/);
  assert.throws(() => placeOrder(state, { ...originalPayload, price: 70_500 }), /동일 요청/);
  assert.throws(() => placeOrder(state, { ...originalPayload, qty: 4, price: 71_500 }), /동일 요청/);
  assert.throws(() => placeOrder(state, { ...originalPayload, side: 'sell' }), /동일 요청/);
  assert.throws(() => placeOrder(state, { ...originalPayload, code: '069500' }), /동일 요청/);
  assert.throws(
    () => placeOrder(state, { code: '005930', side: 'buy', qty: 2, orderType: 'MARKET', requestId: reqId }),
    /동일 요청/,
  );

  // HTTP + SQLite 재기동 경계에서도 원 접수 스냅샷이 유지되고 schema_version === 1을 보존한다.
  const dir = mkdtempSync(join(tmpdir(), 'issue312-place-retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'workspace.sqlite');
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  const httpReqId = randomUUID();
  let store = new Store(dbPath);
  let srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  try {
    const createRes = await fetch(`${srv.url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: httpReqId }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()).order;

    const revRes = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: created.id, qty: 3, price: 71_000 }),
    });
    assert.equal(revRes.status, 200);
  } finally {
    await srv.close();
    store.close();
  }

  // 서버 재기동 후 원주문 재전송 → 200 동일 주문 반환, 변경 본문 → 400 거부
  store = new Store(dbPath);
  srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  try {
    const retryRes = await fetch(`${srv.url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: httpReqId }),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = await retryRes.json();
    assert.equal(retryBody.order.qty, 3);
    assert.equal(retryBody.order.price, 71_000);

    const conflictRes = await fetch(`${srv.url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 9, price: 70_000, requestId: httpReqId }),
    });
    assert.equal(conflictRes.status, 400);

    const snap = stateSnapshotSchema.parse(await (await fetch(`${srv.url}/api/state`)).json());
    assert.equal(snap.orders.length, 1);
  } finally {
    await srv.close();
    store.close();
  }

  const checkDb = new DatabaseSync(dbPath);
  const versionRow = checkDb.prepare('SELECT schema_version FROM workspace WHERE id=1').get() as { schema_version: number };
  assert.equal(versionRow.schema_version, 1);
  checkDb.close();
});

test('항목 2: orderReviseInput.requestId 멱등 재시도, 충돌 fail-closed, 실패 비기록, 크기 상한 및 하위호환을 검증한다', async () => {
  const state = initialState();
  const orderA = placeOrder(state, { code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: randomUUID() });
  const orderB = placeOrder(state, { code: '069500', side: 'buy', qty: 1, price: 35_000, requestId: randomUUID() });
  const revReqId = randomUUID();

  const first = reviseOrder(state, {
    id: orderA.id,
    qty: 3,
    price: 71_000,
    expectedRevisedAt: orderA.createdAt,
    requestId: revReqId,
  });
  const firstToken = first.revisedAt;
  const reviseEventCountAfterFirst = state.events.filter(e => e.title === '데모 주문 정정').length;
  assert.equal(reviseEventCountAfterFirst, 1);

  // 동일 requestId·동일 본문 재시도는 409/400 대신 멱등 응답을 반환하고 이벤트를 중복 기록하지 않는다.
  const idempotent = reviseOrder(state, {
    id: orderA.id,
    qty: 3,
    price: 71_000,
    expectedRevisedAt: orderA.createdAt,
    requestId: revReqId,
  });
  assert.equal(idempotent.id, orderA.id);
  assert.equal(idempotent.qty, 3);
  assert.equal(idempotent.price, 71_000);
  assert.equal(idempotent.revisedAt, firstToken);
  assert.equal(state.events.filter(e => e.title === '데모 주문 정정').length, 1);

  // 긴급정지 이후에도 이미 커밋된 정정의 동일 requestId 재시도는 멱등 반환한다.
  state.risk.halted = true;
  const afterHaltRetry = reviseOrder(state, {
    id: orderA.id,
    qty: 3,
    price: 71_000,
    expectedRevisedAt: orderA.createdAt,
    requestId: revReqId,
  });
  assert.equal(afterHaltRetry.id, orderA.id);

  // 실패한 정정 시도의 requestId는 영수증으로 기록되지 않으므로 해제 후 정상 실행할 수 있다.
  const blockedReqId = randomUUID();
  assert.throws(
    () => reviseOrder(state, { id: orderA.id, qty: 4, price: 71_500, expectedRevisedAt: firstToken, requestId: blockedReqId }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400,
  );
  state.risk.halted = false;
  const recovered = reviseOrder(state, {
    id: orderA.id,
    qty: 4,
    price: 71_500,
    expectedRevisedAt: firstToken,
    requestId: blockedReqId,
  });
  assert.equal(recovered.qty, 4);
  assert.equal(recovered.price, 71_500);

  // 동일 requestId로 다른 본문·다른 주문ID·다른 expectedRevisedAt 재전송 시 fail-closed(400) 거부한다.
  for (const conflicting of [
    { id: orderA.id, qty: 5, price: 71_000, expectedRevisedAt: orderA.createdAt, requestId: revReqId },
    { id: orderA.id, qty: 3, price: 72_000, expectedRevisedAt: orderA.createdAt, requestId: revReqId },
    { id: orderA.id, qty: 3, price: 71_000, requestId: revReqId },
    { id: orderB.id, qty: 3, price: 71_000, expectedRevisedAt: orderA.createdAt, requestId: revReqId },
    { id: 'nonexistent-order', qty: 3, price: 71_000, expectedRevisedAt: orderA.createdAt, requestId: revReqId },
  ]) {
    assert.throws(
      () => reviseOrder(state, conflicting),
      (err: unknown) => err instanceof DemoOrderError && err.status === 400 && err.code === 'demo-order-invalid' && /동일 요청 ID/.test(err.message),
    );
  }

  // requestId 생략 시 기존 동작(무변이 400 · 구 토큰 409)이 하위호환 유지된다.
  assert.throws(
    () => reviseOrder(state, { id: orderA.id, qty: 4, price: 71_500 }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 400 && /동일/.test(err.message),
  );
  assert.throws(
    () => reviseOrder(state, { id: orderA.id, qty: 5, price: 71_500, expectedRevisedAt: orderA.createdAt }),
    (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-revision-conflict',
  );

  // 정정 영수증 보관 크기 상한(MAX_DEMO_REVISE_RECEIPTS) 검증
  const capState = initialState();
  const capOrder = placeOrder(capState, { code: '005930', side: 'buy', qty: 1, price: 50_000, requestId: randomUUID() });
  const oldestReqId = randomUUID();
  reviseOrder(capState, { id: capOrder.id, qty: 1, price: 50_100, requestId: oldestReqId });
  for (let i = 0; i < MAX_DEMO_REVISE_RECEIPTS; i++) {
    reviseOrder(capState, { id: capOrder.id, qty: 1, price: 50_200 + (i % 2) * 100, requestId: randomUUID() });
  }
  const receipts = (capState as typeof capState & { demoReviseReceipts?: unknown[] }).demoReviseReceipts;
  assert.ok(Array.isArray(receipts));
  assert.equal(receipts.length, MAX_DEMO_REVISE_RECEIPTS);
  assert.ok(!receipts.some(r => (r as { requestId?: string }).requestId === oldestReqId));

  // HTTP /api/orders/revise 멱등 재시도 + 충돌 400 + SQLite 영속성 검증
  const store = new Store(':memory:');
  const { url, close } = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  try {
    const created = (await (await fetch(`${url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 70_000, requestId: randomUUID() }),
    })).json()).order;

    const httpRevId = randomUUID();
    const payload = { id: created.id, qty: 2, price: 71_000, expectedRevisedAt: created.createdAt, requestId: httpRevId };
    const r1 = await fetch(`${url}/api/orders/revise`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();

    const r2 = await fetch(`${url}/api/orders/revise`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.order.revisedAt, b1.order.revisedAt);
    assert.equal(b2.order.qty, 2);
    assert.equal(b2.order.price, 71_000);

    const rConflict = await fetch(`${url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...payload, qty: 3 }),
    });
    assert.equal(rConflict.status, 400);
    assert.equal((await rConflict.json()).code, 'demo-order-invalid');
  } finally {
    await close();
    store.close();
  }
});

test('항목 3: t.mock.timers로 동일 ms 연속 정정 시 단조 토큰 증가와 구 토큰 409 거부를 결정적으로 검증한다', (t) => {
  const fixedMs = Date.parse('2026-12-06T01:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now: fixedMs });
  try {
    const state = initialState();
    const order = placeOrder(state, { code: '005930', side: 'buy', qty: 1, price: 70_000, requestId: randomUUID() });
    assert.equal(order.createdAt, '2026-12-06T01:00:00.000Z');

    // 같은 ms에서 1차 정정: nowMs === prevTokenMs -> +1ms 단조 증가
    const r1 = reviseOrder(state, { id: order.id, qty: 2, price: 70_500, expectedRevisedAt: order.createdAt });
    assert.equal(r1.revisedAt, '2026-12-06T01:00:00.001Z');

    // 구 토큰(createdAt)은 즉시 409 충돌
    assert.throws(
      () => reviseOrder(state, { id: order.id, qty: 3, price: 71_000, expectedRevisedAt: order.createdAt }),
      (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-revision-conflict',
    );

    // 같은 ms에서 2차 정정: nowMs < prevTokenMs -> prevTokenMs + 1ms 단조 증가
    const r2 = reviseOrder(state, { id: order.id, qty: 3, price: 71_000, expectedRevisedAt: r1.revisedAt });
    assert.equal(r2.revisedAt, '2026-12-06T01:00:00.002Z');

    // 1차 정정 토큰(001Z)도 즉시 409 충돌
    assert.throws(
      () => reviseOrder(state, { id: order.id, qty: 4, price: 71_500, expectedRevisedAt: '2026-12-06T01:00:00.001Z' }),
      (err: unknown) => err instanceof DemoOrderError && err.status === 409 && err.code === 'demo-order-revision-conflict',
    );

    // 최신 토큰(002Z)으로 3차 정정 성공 -> 003Z
    const r3 = reviseOrder(state, { id: order.id, qty: 4, price: 71_500, expectedRevisedAt: r2.revisedAt });
    assert.equal(r3.revisedAt, '2026-12-06T01:00:00.003Z');
  } finally {
    t.mock.timers.reset();
  }
});

test('항목 5: /api/kis/orderbook·/api/kis/intraday 업스트림 계약 오류(contract)는 400 대신 502로 응답하고 민감정보를 노출하지 않는다', async () => {
  const store = new Store(':memory:');
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret-312', account: '12345678', product: '01' },
    async url => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token-312', expires_in: 86400 });
      if (u.includes('inquire-asking-price-exp-ccn')) {
        return Response.json({ rt_cd: '0', output1: { invalid: 'fixture-secret-312' } });
      }
      if (u.includes('inquire-time-itemchartprice')) {
        return Response.json({ rt_cd: '0', output2: 'malformed-fixture-token-312' });
      }
      return Response.json({ rt_cd: '0' });
    },
    0,
  );
  const { url, close } = await startTestServer(store, kis);
  try {
    const obRes = await fetch(`${url}/api/kis/orderbook`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930' }),
    });
    assert.equal(obRes.status, 502);
    const obText = await obRes.text();
    const obJson = JSON.parse(obText);
    assert.equal(obJson.code, 'kis-contract');
    assert.ok(!obText.includes('fixture-secret-312'));
    assert.ok(!obText.includes('fixture-token-312'));

    const intraRes = await fetch(`${url}/api/kis/intraday`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930' }),
    });
    assert.equal(intraRes.status, 502);
    const intraText = await intraRes.text();
    const intraJson = JSON.parse(intraText);
    assert.equal(intraJson.code, 'kis-contract');
    assert.ok(!intraText.includes('fixture-secret-312'));
    assert.ok(!intraText.includes('fixture-token-312'));
  } finally {
    await close();
    store.close();
  }
});

test('항목 6: server.close는 유휴 keep-alive 소켓을 즉시 정리하고 진행 중인 활성 요청은 완료까지 보호한다', async () => {
  // 1) 유휴 keep-alive 소켓 즉시 정리
  {
    const store = new Store(':memory:');
    const kis = new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0);
    const server = makeServer(store, kis, [0]);
    const agent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 30_000 });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      const statusCode = await new Promise<number | undefined>((resolve, reject) => {
        const req = httpRequest(
          `http://127.0.0.1:${port}/api/state`,
          { method: 'GET', agent, headers: { Connection: 'keep-alive' } },
          res => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(statusCode, 200);

      const t0 = Date.now();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 1_500, `유휴 keep-alive 소켓이 즉시 정리되어야 합니다 (경과: ${elapsedMs}ms)`);
    } finally {
      agent.destroy();
      if (server.listening) {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      store.close();
    }
  }

  // 2) 진행 중인 활성 요청 보호 후 종료 완료
  {
    const store = new Store(':memory:');
    let releaseInFlight: () => void = () => {};
    let inFlightEntered: () => void = () => {};
    const inFlightGate = new Promise<void>(resolve => { releaseInFlight = resolve; });
    const enteredPromise = new Promise<void>(resolve => { inFlightEntered = resolve; });
    const kis = new KisClient(
      { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
      async url => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
        if (u.includes('inquire-asking-price-exp-ccn')) {
          inFlightEntered();
          await inFlightGate;
          return Response.json({
            rt_cd: '0',
            output1: { askp1: '72900', askp_rsqn1: '10', bidp1: '72800', bidp_rsqn1: '20', total_askp_rsqn: '10', total_bidp_rsqn: '20', aspr_acpt_hour: '100000' },
          });
        }
        return Response.json({ rt_cd: '0' });
      },
      0,
    );
    const server = makeServer(store, kis, [0]);
    const agent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 30_000 });
    let activeClientReq: ReturnType<typeof httpRequest> | null = null;
    let responsePromise: Promise<{ status: number | undefined; body: string }> | null = null;
    let closePromise: Promise<void> | null = null;
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      const req = httpRequest(
        `http://127.0.0.1:${port}/api/kis/orderbook`,
        {
          method: 'POST',
          agent,
          headers: {
            'Content-Type': 'application/json',
            'X-Workbench': 'local',
            Connection: 'keep-alive',
          },
        },
      );
      activeClientReq = req;
      responsePromise = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        req.on('response', res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
      });
      req.end(JSON.stringify({ code: '005930' }));
      responsePromise.catch(() => {});

      // C-m3: 활성 요청 진입 대기에 전용 실패 기한(5초)을 적용해 무한 대기를 방지한다.
      let enteredTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          enteredPromise,
          new Promise<never>((_, reject) => {
            enteredTimer = setTimeout(
              () => reject(new Error('활성 요청이 제한 시간(5000ms) 내에 핸들러에 진입하지 못했습니다.')),
              5_000,
            );
          }),
        ]);
      } finally {
        if (enteredTimer !== undefined) clearTimeout(enteredTimer);
      }

      let closed = false;
      closePromise = new Promise<void>((resolve, reject) => {
        server.close(err => {
          closed = true;
          if (err) reject(err);
          else resolve();
        });
      });

      // 활성 요청이 진행 중일 때는 server.close가 소켓을 끊지 않고 대기해야 한다.
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(closed, false, '활성 요청 진행 중에는 server.close가 조기 완료되지 않아야 합니다');

      releaseInFlight();
      const response = await responsePromise;
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).code, '005930');

      await closePromise;
      assert.equal(closed, true);
    } finally {
      releaseInFlight();
      if (closePromise) {
        await closePromise.catch(() => {});
      } else {
        activeClientReq?.destroy();
        agent.destroy();
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      }
      agent.destroy();
      store.close();
    }
  }

  // 3) 미기동(non-listening) 서버에서 server.close 호출 시 정상 콜백 반환
  {
    const store = new Store(':memory:');
    const server = makeServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0), [0]);
    try {
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    } finally {
      store.close();
    }
  }
});

test('항목 7: orderInput.pick 몽키패치가 제거되고 limitOrderInput을 직접 참조할 수 있다', () => {
  assert.equal('pick' in orderInput, false);
  const picked = limitOrderInput.pick({ requestId: true, qty: true });
  const reqId = randomUUID();
  assert.deepEqual(picked.parse({ requestId: reqId, qty: 3 }), { requestId: reqId, qty: 3 });
  assert.equal(picked.safeParse({ requestId: 'not-a-uuid', qty: 3 }).success, false);
  assert.equal(picked.safeParse({ requestId: reqId, qty: 0 }).success, false);
  assert.equal(picked.safeParse({ requestId: reqId, qty: 3, extra: true }).success, false);
});

test('항목 8A: advanceTick 매수 체결도 매도와 대칭적으로 nextCash < 0 / 비유한 상태를 가드한다', () => {
  const state = initialState();
  const order = placeOrder(state, { code: '005930', side: 'buy', qty: 1, price: 90_000, requestId: randomUUID() });
  const beforeQty = state.positions.find(p => p.code === '005930')!.qty;
  // 비정상 현금 잠식 상태 유도: 매수 체결 대금 + 수수료보다 보유 현금이 부족
  state.cash = 1_000;
  assert.throws(() => advanceTick(state), /체결 후 현금이 부족/);
  assert.equal(state.cash, 1_000);
  assert.equal(state.positions.find(p => p.code === '005930')!.qty, beforeQty);
  assert.equal(order.status, 'pending');
});

test('항목 8B: intraday 캐시 적중 시 intradayCloseHours의 LRU 순위도 함께 갱신되어 100종목 경계에서 불필요한 미스가 발생하지 않는다', async () => {
  const today = koreaDate();
  const callsByCode = new Map<string, number>();
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/tokenP')) {
        return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
      }
      const code = u.searchParams.get('FID_INPUT_ISCD') ?? '';
      callsByCode.set(code, (callsByCode.get(code) ?? 0) + 1);
      return Response.json({
        rt_cd: '0',
        output2: [{
          stck_bsop_date: today,
          stck_cntg_hour: '090000',
          stck_oprc: '70000',
          stck_hgpr: '70500',
          stck_lwpr: '69500',
          stck_prpr: '70200',
          cntg_vol: '100',
        }],
      });
    },
    0,
  );

  const codeOf = (n: number) => String(100000 + n);
  // 1) 100개 종목으로 캐시 상한(MAX_SYMBOL_CACHE_ENTRIES=100)을 채운다.
  for (let i = 1; i <= 100; i++) {
    await kis.intraday(codeOf(i));
  }
  assert.equal(callsByCode.get(codeOf(1)), 1);

  // 2) 가장 오래된 1번 종목을 캐시 적중시켜 intradayCache·intradayCloseHours 양쪽 LRU 순위를 최신으로 갱신한다.
  await kis.intraday(codeOf(1));
  assert.equal(callsByCode.get(codeOf(1)), 1);

  // 3) 101번째 종목을 추가해 2번 종목이 퇴출되더라도 1번 종목은 양쪽 캐시에 모두 보존된다.
  await kis.intraday(codeOf(101));
  assert.equal(callsByCode.get(codeOf(101)), 1);

  // 4) 1번 종목 재조회 시 스퓨리어스 캐시 미스 없이 기존 캐시 적중(호출 수 1 유지)이어야 한다.
  await kis.intraday(codeOf(1));
  assert.equal(callsByCode.get(codeOf(1)), 1, 'intradayCloseHours LRU 갱신 누락으로 인한 스퓨리어스 미스가 없어야 합니다');
});

test('항목 10: dashboard-helpers.ts calcDemoFee는 shared/contracts.ts 단일 구현과 동일 참조이며 경계값이 일치한다', () => {
  assert.equal(dashboardCalcDemoFee, contractCalcDemoFee);
  for (const amount of [0, -500, Number.NaN, 1, 20_000, 20_001, 72_800, 145_600, 700_000]) {
    assert.equal(dashboardCalcDemoFee(amount), contractCalcDemoFee(amount));
  }
  const state = initialState();
  state.cash = 1_000_000;
  state.startingEquity = equity(state);
  placeOrder(state, { code: '005930', side: 'buy', qty: 2, price: 72_800, requestId: randomUUID() });
  const metrics = computeDemoRiskMetrics(true, state);
  const expectedReserved = 2 * 72_800 + contractCalcDemoFee(2 * 72_800);
  assert.equal(metrics.pendingBuyReserved, expectedReserved);
  assert.equal(metrics.availableCash, 1_000_000 - expectedReserved);
});

test('Track A 조건 #4: GET /api/state 및 주문·정정 HTTP 원시 JSON에서 내부 필드(demoReviseReceipts·originalQty·originalPrice)를 제외하고 SQLite 재기동 후에도 멱등성을 유지한다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'issue312-tracka-cond4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'workspace.sqlite');
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  const placeReqId = randomUUID();
  const reviseReqId = randomUUID();
  let createdOrderId = '';
  let createdAt = '';
  let firstRevisedAt = '';

  const assertNoInternalKeysInRawJson = (rawText: string, label: string) => {
    for (const forbiddenKey of ['demoReviseReceipts', 'demoReviseReceiptsEvicted', 'originalQty', 'originalPrice']) {
      assert.equal(
        rawText.includes(forbiddenKey),
        false,
        `${label} 원시 HTTP JSON 응답에 내부 키 ${forbiddenKey}가 포함되지 않아야 합니다`,
      );
    }
  };

  let store = new Store(dbPath);
  let srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  try {
    const createRes = await fetch(`${srv.url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: placeReqId }),
    });
    assert.equal(createRes.status, 200);
    const createRaw = await createRes.text();
    assertNoInternalKeysInRawJson(createRaw, 'POST /api/orders (초기 생성)');
    const created = JSON.parse(createRaw).order as { id: string; createdAt: string };
    createdOrderId = created.id;
    createdAt = created.createdAt;

    const revRes = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdOrderId,
        qty: 3,
        price: 71_000,
        expectedRevisedAt: createdAt,
        requestId: reviseReqId,
      }),
    });
    assert.equal(revRes.status, 200);
    const revRaw = await revRes.text();
    assertNoInternalKeysInRawJson(revRaw, 'POST /api/orders/revise (1차 정정)');
    const revBody = JSON.parse(revRaw) as { order: { id: string; qty: number; price: number; revisedAt: string } };
    assert.equal(revBody.order.qty, 3);
    assert.equal(revBody.order.price, 71_000);
    firstRevisedAt = revBody.order.revisedAt;

    // GET /api/state 원시 JSON 본문에서 내부 멱등 영수증·원 접수 스냅샷 키가 완전히 제외되어야 한다.
    const stateRes = await fetch(`${srv.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateRaw = await stateRes.text();
    assertNoInternalKeysInRawJson(stateRaw, 'GET /api/state (정정 직후)');
    const parsedState = stateSnapshotSchema.parse(JSON.parse(stateRaw));
    assert.equal(parsedState.orders.length, 1);
    assert.equal(parsedState.orders[0].qty, 3);
    assert.equal(parsedState.orders[0].price, 71_000);

    // SQLite workspace 영속 본문에는 내부 필드가 그대로 보존되어 있어야 한다.
    const persisted = store.read() as ReturnType<Store['read']> & {
      demoReviseReceipts?: Array<{ requestId: string; orderId: string }>;
      orders: Array<{ originalQty?: number; originalPrice?: number }>;
    };
    assert.equal(persisted.demoReviseReceipts?.length, 1);
    assert.equal(persisted.demoReviseReceipts?.[0].requestId, reviseReqId);
    assert.equal(persisted.demoReviseReceipts?.[0].orderId, createdOrderId);
    assert.equal(persisted.orders[0].originalQty, 2);
    assert.equal(persisted.orders[0].originalPrice, 70_000);
  } finally {
    await srv.close();
    store.close();
  }

  // 새 Store로 디스크 DB를 다시 연 재기동 환경에서도 멱등 재시도는 통과하고 HTTP 응답 노출은 0건 유지
  store = new Store(dbPath);
  srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  try {
    const stateAfterRestartRaw = await (await fetch(`${srv.url}/api/state`)).text();
    assertNoInternalKeysInRawJson(stateAfterRestartRaw, 'GET /api/state (재기동 후)');

    const retryRevRes = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdOrderId,
        qty: 3,
        price: 71_000,
        expectedRevisedAt: createdAt,
        requestId: reviseReqId,
      }),
    });
    assert.equal(retryRevRes.status, 200);
    const retryRevRaw = await retryRevRes.text();
    assertNoInternalKeysInRawJson(retryRevRaw, 'POST /api/orders/revise (재기동 후 멱등 재시도)');
    const retryRevBody = JSON.parse(retryRevRaw) as { order: { revisedAt: string; qty: number; price: number } };
    assert.equal(retryRevBody.order.revisedAt, firstRevisedAt);
    assert.equal(retryRevBody.order.qty, 3);
    assert.equal(retryRevBody.order.price, 71_000);

    // 재기동 후 동일 requestId 충돌은 여전히 400 fail-closed
    const conflictRevRes = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: createdOrderId,
        qty: 4,
        price: 71_000,
        expectedRevisedAt: createdAt,
        requestId: reviseReqId,
      }),
    });
    assert.equal(conflictRevRes.status, 400);

    // 재기동 후 원주문 POST /api/orders 원본 본문 재시도도 200 반환 + 원시 JSON 내부 키 비노출
    const retryPlaceRes = await fetch(`${srv.url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: placeReqId }),
    });
    assert.equal(retryPlaceRes.status, 200);
    const retryPlaceRaw = await retryPlaceRes.text();
    assertNoInternalKeysInRawJson(retryPlaceRaw, 'POST /api/orders (재기동 후 원본 본문 재시도)');
    const retryPlaceBody = JSON.parse(retryPlaceRaw) as { order: { id: string; qty: number; price: number } };
    assert.equal(retryPlaceBody.order.id, createdOrderId);
    assert.equal(retryPlaceBody.order.qty, 3);
    assert.equal(retryPlaceBody.order.price, 71_000);

    const finalState = stateSnapshotSchema.parse(await (await fetch(`${srv.url}/api/state`)).json());
    assert.equal(finalState.events.filter(e => e.title === '데모 주문 정정').length, 1);
  } finally {
    await srv.close();
    store.close();
  }
});

test('Minor 보강: 업그레이드 전 이미 정정된 구형 주문(revisedAt 존재)은 재정정 시 중간값을 original*로 고정하지 않고, 빈 문자열 requestId는 영수증에 기록하지 않는다', () => {
  const state = initialState();
  const legacyReqId = randomUUID();
  state.orders.unshift({
    id: 'legacy-already-revised',
    code: '005930',
    side: 'buy',
    qty: 3,
    price: 71_000,
    status: 'pending',
    createdAt: '2026-11-10T01:00:00.000Z',
    revisedAt: '2026-11-10T01:05:00.000Z',
    source: 'manual',
    fee: 0,
    requestId: legacyReqId,
  });

  // 이미 정정된 구형 주문을 추가 정정해도 중간값(3주·71,000원)을 originalQty/originalPrice로 기록하지 않는다.
  // C-m1: 공백 전용 requestId('   \t ')도 빈 문자열과 동일하게 영수증 및 이벤트 requestId에 기록하지 않는다.
  const revised = reviseOrder(state, {
    id: 'legacy-already-revised',
    qty: 4,
    price: 71_500,
    requestId: '   \t ',
  }) as ReturnType<typeof reviseOrder> & { originalQty?: number; originalPrice?: number };
  assert.equal(revised.qty, 4);
  assert.equal(revised.price, 71_500);
  assert.equal(revised.originalQty, undefined);
  assert.equal(revised.originalPrice, undefined);
  const receipts = (state as typeof state & { demoReviseReceipts?: unknown[] }).demoReviseReceipts;
  assert.equal(receipts, undefined);
  assert.equal(state.events[0]?.requestId, undefined);

  // C-M3: original* 없는 구형 이미 정정 레코드는 최초 본문·중간값·최신 정정값(4주·71,500원) 모두 400 충돌로 fail-closed 거부한다.
  assert.throws(
    () => placeOrder(state, { code: '005930', side: 'buy', qty: 2, price: 70_000, requestId: legacyReqId }),
    /동일 요청/,
  );
  assert.throws(
    () => placeOrder(state, { code: '005930', side: 'buy', qty: 3, price: 71_000, requestId: legacyReqId }),
    /동일 요청/,
  );
  assert.throws(
    () => placeOrder(state, { code: '005930', side: 'buy', qty: 4, price: 71_500, requestId: legacyReqId }),
    /동일 요청/,
  );
});

test('C-M1 회귀: R1 멱등 재시도는 revision 증가 0회로 200 반환하고, R2/취소/체결 이후 지연 도착한 R1은 409 충돌·revision 불변으로 fail-closed 거부한다', async () => {
  const store = new Store(':memory:');
  const { url, close } = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  const post = (path: string, body: unknown) =>
    fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const created = (await (await post('/api/orders', {
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      requestId: randomUUID(),
    })).json()).order as { id: string; createdAt: string };

    // 1) R1(2주·71,000원) 커밋 후 동일 R1 재시도는 200 반환 및 workspace revision 불변(0회 증가)
    const r1Payload = {
      id: created.id,
      qty: 2,
      price: 71_000,
      expectedRevisedAt: created.createdAt,
      requestId: randomUUID(),
    };
    const r1Res = await post('/api/orders/revise', r1Payload);
    assert.equal(r1Res.status, 200);
    const r1Body = await r1Res.json() as { order: { revisedAt: string; qty: number; price: number } };
    const revAfterR1 = store.read().revision;

    const r1RetryRes = await post('/api/orders/revise', r1Payload);
    assert.equal(r1RetryRes.status, 200);
    const r1RetryBody = await r1RetryRes.json() as { order: { revisedAt: string; qty: number; price: number } };
    assert.equal(r1RetryBody.order.revisedAt, r1Body.order.revisedAt);
    assert.equal(r1RetryBody.order.qty, 2);
    assert.equal(r1RetryBody.order.price, 71_000);
    assert.equal(store.read().revision, revAfterR1, '멱등 재응답은 workspace revision을 증가시키지 않아야 합니다');

    // 2) R2(3주·72,000원) 후속 정정 후 지연 도착한 R1 재시도는 R2 값을 200으로 오반환하지 않고 409 충돌 거부 + revision 불변
    const r2Payload = {
      id: created.id,
      qty: 3,
      price: 72_000,
      expectedRevisedAt: r1Body.order.revisedAt,
      requestId: randomUUID(),
    };
    const r2Res = await post('/api/orders/revise', r2Payload);
    assert.equal(r2Res.status, 200);
    const revAfterR2 = store.read().revision;
    const eventsAfterR2 = store.read().events.length;

    const delayedR1Res = await post('/api/orders/revise', r1Payload);
    assert.equal(delayedR1Res.status, 409);
    const delayedR1Body = await delayedR1Res.json() as { code: string; error: string };
    assert.equal(delayedR1Body.code, 'demo-order-revision-conflict');
    assert.equal(store.read().revision, revAfterR2, '지연 R1 409 거부 시 revision이 변하지 않아야 합니다');
    assert.equal(store.read().events.length, eventsAfterR2, '지연 R1 409 거부 시 이벤트가 추가되지 않아야 합니다');
    assert.equal(store.read().orders[0].qty, 3);
    assert.equal(store.read().orders[0].price, 72_000);

    // 3) 주문 취소 이후 지연 도착한 R2 재시도도 409 충돌 거부 + revision 불변
    const cancelRes = await post('/api/orders/cancel', { id: created.id });
    assert.equal(cancelRes.status, 200);
    const revAfterCancel = store.read().revision;

    const delayedR2AfterCancel = await post('/api/orders/revise', r2Payload);
    assert.equal(delayedR2AfterCancel.status, 409);
    assert.equal((await delayedR2AfterCancel.json()).code, 'demo-order-revision-conflict');
    assert.equal(store.read().revision, revAfterCancel);
    assert.equal(store.read().orders[0].status, 'cancelled');

    // 4) 주문 체결 이후 지연 도착한 정정 재시도도 409 충돌 거부 + revision 불변
    const fillable = (await (await post('/api/orders', {
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 85_000,
      requestId: randomUUID(),
    })).json()).order as { id: string; createdAt: string };
    const fillRevPayload = {
      id: fillable.id,
      qty: 1,
      price: 90_000,
      expectedRevisedAt: fillable.createdAt,
      requestId: randomUUID(),
    };
    assert.equal((await post('/api/orders/revise', fillRevPayload)).status, 200);
    assert.equal((await post('/api/tick', {})).status, 200);
    assert.equal(store.read().orders.find(o => o.id === fillable.id)?.status, 'filled');
    const revAfterFill = store.read().revision;

    const delayedAfterFill = await post('/api/orders/revise', fillRevPayload);
    assert.equal(delayedAfterFill.status, 409);
    assert.equal((await delayedAfterFill.json()).code, 'demo-order-revision-conflict');
    assert.equal(store.read().revision, revAfterFill);
  } finally {
    await close();
    store.close();
  }
});

test('C-M2 회귀: 500건 영수증 퇴거 및 SQLite 재개방 후 무토큰 지연 requestId 재시도는 409 거부(롤백 0건), 최신 토큰 신규 정정은 200, 내부 키 HTTP 노출 0건', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'issue312-cm2-eviction-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'workspace.sqlite');
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  const k0 = randomUUID();
  let orderId = '';
  let latestRevisedAt = '';

  let store = new Store(dbPath);
  let srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  try {
    const created = (await (await fetch(`${srv.url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 70_000, requestId: randomUUID() }),
    })).json()).order as { id: string };
    orderId = created.id;

    // 1) 최초 정정 R0(price=70,001, expectedRevisedAt 없음)
    const r0Res = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: orderId, qty: 1, price: 70_001, requestId: k0 }),
    });
    assert.equal(r0Res.status, 200);

    // 2) 500건 추가 정정(price=70,002 .. 70,501)으로 R0 영수증 퇴거 유발(SQLite 직접 일괄 커밋)
    store.update(state => {
      for (let i = 1; i <= MAX_DEMO_REVISE_RECEIPTS; i++) {
        const updated = reviseOrder(state, {
          id: orderId,
          qty: 1,
          price: 70_001 + i,
          requestId: randomUUID(),
        });
        latestRevisedAt = updated.revisedAt!;
      }
    });
    assert.equal(store.read().orders[0].price, 70_501);
  } finally {
    await srv.close();
    store.close();
  }

  // 3) SQLite 닫고 재개방 후 검증
  store = new Store(dbPath);
  srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
  try {
    const revBeforeReplay = store.read().revision;

    // ① 퇴거된 R0 무토큰 재전송 -> 409 거부 + 원장 70,501 불변 + revision 불변
    const replayR0 = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: orderId, qty: 1, price: 70_001, requestId: k0 }),
    });
    assert.equal(replayR0.status, 409);
    assert.equal((await replayR0.json()).code, 'demo-order-revision-conflict');
    assert.equal(store.read().orders[0].price, 70_501, '퇴거된 무토큰 requestId 재시도가 원장을 과거 가격으로 롤백하면 안 됩니다');
    assert.equal(store.read().revision, revBeforeReplay);

    // ② 최신 expectedRevisedAt 토큰을 실은 새 정정(k501)은 200 성공
    const k501Res = await fetch(`${srv.url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: orderId,
        qty: 1,
        price: 70_600,
        expectedRevisedAt: latestRevisedAt,
        requestId: randomUUID(),
      }),
    });
    assert.equal(k501Res.status, 200);
    const k501Raw = await k501Res.text();
    assert.equal(JSON.parse(k501Raw).order.price, 70_600);

    // ③ GET /api/state · POST /api/orders/revise 원시 JSON에 내부 키 0건 비노출
    const stateRaw = await (await fetch(`${srv.url}/api/state`)).text();
    for (const raw of [stateRaw, k501Raw]) {
      for (const forbidden of ['demoReviseReceipts', 'demoReviseReceiptsEvicted', 'originalQty', 'originalPrice']) {
        assert.equal(raw.includes(forbidden), false, `원시 JSON에 내부 키 ${forbidden} 노출 금지`);
      }
    }
    stateSnapshotSchema.parse(JSON.parse(stateRaw));
  } finally {
    await srv.close();
    store.close();
  }
});

test('R3 회귀: 구형 500건 버퍼(플래그 누락) fail-closed 409, 정확히 500건(false) 재개방 후 501건째 200→true 전환, false/true 모두 HTTP 원시 JSON 비노출', async (t) => {
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  const assertNoInternalKeys = (rawText: string, label: string) => {
    for (const key of ['demoReviseReceipts', 'demoReviseReceiptsEvicted', 'originalQty', 'originalPrice']) {
      assert.equal(rawText.includes(key), false, `${label}: 내부 키 ${key}가 원시 JSON에 노출되면 안 됩니다`);
    }
  };

  // ① 구형 DB(demoReviseReceiptsEvicted 필드 누락 + 영수증 500건 포화) 재개방 -> 무토큰 미적중 requestId는 409 fail-closed
  {
    const legacyDir = mkdtempSync(join(tmpdir(), 'issue312-r3-legacy-full-'));
    t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
    const legacyDbPath = join(legacyDir, 'workspace.sqlite');
    const evictedKey = randomUUID();
    let orderId = '';

    let store = new Store(legacyDbPath);
    try {
      store.update(state => {
        const order = placeOrder(state, { code: '005930', side: 'buy', qty: 1, price: 70_000, requestId: randomUUID() });
        orderId = order.id;
        reviseOrder(state, { id: orderId, qty: 1, price: 70_001, requestId: evictedKey });
        for (let i = 1; i <= MAX_DEMO_REVISE_RECEIPTS; i++) {
          reviseOrder(state, { id: orderId, qty: 1, price: 70_001 + i, requestId: randomUUID() });
        }
      });
    } finally {
      store.close();
    }

    // 이전 엔진(c9e4806d 등)이 저장한 것처럼 demoReviseReceiptsEvicted 필드를 SQLite에서 제거한다.
    const rawDb = new DatabaseSync(legacyDbPath);
    try {
      const row = rawDb.prepare('SELECT body FROM workspace WHERE id=1').get() as { body: string };
      const parsed = JSON.parse(row.body) as Record<string, unknown>;
      delete parsed.demoReviseReceiptsEvicted;
      assert.equal(Array.isArray(parsed.demoReviseReceipts) ? parsed.demoReviseReceipts.length : -1, MAX_DEMO_REVISE_RECEIPTS);
      rawDb.prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(parsed));
    } finally {
      rawDb.close();
    }

    store = new Store(legacyDbPath);
    const srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
    try {
      const before = store.read();
      const replayRes = await fetch(`${srv.url}/api/orders/revise`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: orderId, qty: 1, price: 70_001, requestId: evictedKey }),
      });
      assert.equal(replayRes.status, 409);
      assert.equal((await replayRes.json()).code, 'demo-order-revision-conflict');
      const after = store.read();
      assert.equal(after.orders[0].price, 70_501);
      assert.equal(after.revision, before.revision);
      assert.equal(after.events.length, before.events.length);
    } finally {
      await srv.close();
      store.close();
    }
  }

  // ② 신규 버퍼에서 정확히 500건 기록(미퇴거 false) -> 재개방 후 501건째 무토큰 200→true 전환 -> 502건째 무토큰 409,
  //    그리고 false/true 양 상태 모두 GET /api/state · POST /api/orders · POST /api/orders/revise 원시 JSON 비노출
  {
    const boundaryDir = mkdtempSync(join(tmpdir(), 'issue312-r3-exact-500-'));
    t.after(() => rmSync(boundaryDir, { recursive: true, force: true }));
    const boundaryDbPath = join(boundaryDir, 'workspace.sqlite');
    const placeReqId = randomUUID();
    const firstReqId = randomUUID();
    let orderId = '';

    let store = new Store(boundaryDbPath);
    let srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
    try {
      const createRes = await fetch(`${srv.url}/api/orders`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 60_000, requestId: placeReqId }),
      });
      assert.equal(createRes.status, 200);
      orderId = (await createRes.json()).order.id as string;

      store.update(state => {
        reviseOrder(state, { id: orderId, qty: 1, price: 60_001, requestId: firstReqId });
        for (let i = 2; i <= MAX_DEMO_REVISE_RECEIPTS; i++) {
          reviseOrder(state, { id: orderId, qty: 1, price: 60_000 + i, requestId: randomUUID() });
        }
      });

      const persisted500 = store.read() as ReturnType<Store['read']> & {
        demoReviseReceipts?: unknown[];
        demoReviseReceiptsEvicted?: boolean;
      };
      assert.equal(persisted500.demoReviseReceipts?.length, MAX_DEMO_REVISE_RECEIPTS);
      assert.equal(persisted500.demoReviseReceiptsEvicted, false);

      // demoReviseReceiptsEvicted === false 상태에서 HTTP 200 및 원시 JSON 비노출 확인
      const stateResFalse = await fetch(`${srv.url}/api/state`);
      assert.equal(stateResFalse.status, 200);
      const stateRawFalse = await stateResFalse.text();
      assertNoInternalKeys(stateRawFalse, 'GET /api/state (evicted=false)');
      const placeRetryResFalse = await fetch(`${srv.url}/api/orders`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 60_000, requestId: placeReqId }),
      });
      assert.equal(placeRetryResFalse.status, 200);
      const placeRetryRawFalse = await placeRetryResFalse.text();
      assertNoInternalKeys(placeRetryRawFalse, 'POST /api/orders (evicted=false)');
    } finally {
      await srv.close();
      store.close();
    }

    // SQLite 재개방 후 501건째 무토큰 신규 requestId -> 아직 미퇴거(false)이므로 200 성공 + evicted=true 전환
    store = new Store(boundaryDbPath);
    srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0));
    try {
      const rev501Res = await fetch(`${srv.url}/api/orders/revise`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: orderId, qty: 1, price: 60_501, requestId: randomUUID() }),
      });
      assert.equal(rev501Res.status, 200);
      const rev501Raw = await rev501Res.text();
      assertNoInternalKeys(rev501Raw, 'POST /api/orders/revise (501건째, evicted=true 전환)');
      assert.equal(JSON.parse(rev501Raw).order.price, 60_501);

      const persisted501 = store.read() as ReturnType<Store['read']> & { demoReviseReceiptsEvicted?: boolean };
      assert.equal(persisted501.demoReviseReceiptsEvicted, true);

      // demoReviseReceiptsEvicted === true 상태에서 HTTP 200 및 GET /api/state · POST /api/orders 원시 JSON 비노출 확인
      const stateResTrue = await fetch(`${srv.url}/api/state`);
      assert.equal(stateResTrue.status, 200);
      const stateRawTrue = await stateResTrue.text();
      assertNoInternalKeys(stateRawTrue, 'GET /api/state (evicted=true)');
      const placeRetryResTrue = await fetch(`${srv.url}/api/orders`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 60_000, requestId: placeReqId }),
      });
      assert.equal(placeRetryResTrue.status, 200);
      const placeRetryRawTrue = await placeRetryResTrue.text();
      assertNoInternalKeys(placeRetryRawTrue, 'POST /api/orders (evicted=true)');

      // 이제 퇴거 발생(true) 이후이므로 무토큰 미적중(퇴거된 firstReqId 및 신규 무토큰) 모두 409 차단 + 원장·revision 불변
      const beforeBlock = store.read();
      for (const reqId of [firstReqId, randomUUID()]) {
        const blockedRes = await fetch(`${srv.url}/api/orders/revise`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ id: orderId, qty: 1, price: 60_001, requestId: reqId }),
        });
        assert.equal(blockedRes.status, 409);
        assert.equal((await blockedRes.json()).code, 'demo-order-revision-conflict');
      }
      const afterBlock = store.read();
      assert.equal(afterBlock.orders[0].price, 60_501);
      assert.equal(afterBlock.revision, beforeBlock.revision);
      assert.equal(afterBlock.events.length, beforeBlock.events.length);
    } finally {
      await srv.close();
      store.close();
    }
  }
});

test('이슈 #373: 인플라이트 요청 강제 중단으로 socket close 후 res close가 역순 발화해도 종료 소켓이 sockets Map에 재삽입되지 않는다', async () => {
  const waitWithTimeout = async <T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} 대기 시간(${ms}ms) 초과`)), ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  // 1) server.close 경로: 중단된 소켓 재삽입 누수 0건 + 유휴 keep-alive 즉시 종료 유지
  {
    const store = new Store(':memory:');
    let releaseInFlight: () => void = () => {};
    let inFlightEntered: () => void = () => {};
    const inFlightGate = new Promise<void>(resolve => { releaseInFlight = resolve; });
    const enteredPromise = new Promise<void>(resolve => { inFlightEntered = resolve; });
    const kis = new KisClient(
      { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
      async url => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
        if (u.includes('inquire-asking-price-exp-ccn')) {
          inFlightEntered();
          await inFlightGate;
          return Response.json({
            rt_cd: '0',
            output1: { askp1: '72900', askp_rsqn1: '10', bidp1: '72800', bidp_rsqn1: '20', total_askp_rsqn: '10', total_bidp_rsqn: '20', aspr_acpt_hour: '100000' },
          });
        }
        return Response.json({ rt_cd: '0' });
      },
      0,
    );
    const server = makeServer(store, kis, [0]);
    const idleAgent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 30_000 });
    let abortedClientReq: ReturnType<typeof httpRequest> | null = null;
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      const closeOrder: string[] = [];
      let capturedServerSocket: Socket | null = null;
      const serverSocketClosed = new Promise<void>(resolve => {
        server.once('connection', sock => {
          capturedServerSocket = sock;
          sock.once('close', () => {
            closeOrder.push('socket:close');
            resolve();
          });
        });
      });
      const serverResClosed = new Promise<void>(resolve => {
        server.once('request', (_req, res) => {
          res.once('close', () => {
            closeOrder.push('res:close');
            resolve();
          });
        });
      });

      abortedClientReq = httpRequest(
        `http://127.0.0.1:${port}/api/kis/orderbook`,
        {
          method: 'POST',
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            'X-Workbench': 'local',
          },
        },
      );
      abortedClientReq.on('error', () => {});
      abortedClientReq.end(JSON.stringify({ code: '005930' }));

      await waitWithTimeout(enteredPromise, '인플라이트 핸들러 진입');
      abortedClientReq.destroy();

      await waitWithTimeout(Promise.all([serverSocketClosed, serverResClosed]), '서버 소켓·응답 close 완료');
      await new Promise<void>(resolve => setImmediate(resolve));
      // Node 24(`engines.node >=24.0.0 <25`)의 내부 `ServerResponse` 지연 `emitCloseNT` 리스너 순서 전제로
      // `socket:close` → `res:close` 역순 발화가 실제 재현됐는지 고정 검증한다(차기 Node 메이저 업그레이드 시 재확인 대상).
      assert.deepEqual(closeOrder, ['socket:close', 'res:close']);
      assert.ok(capturedServerSocket !== null);
      const closedSocket: Socket = capturedServerSocket;
      assert.equal(closedSocket.destroyed, true);

      releaseInFlight();
      await new Promise<void>(resolve => setImmediate(resolve));

      // 정상 유휴 keep-alive 소켓도 동시에 열어 즉시 정리 동작이 유지되는지 함께 확인한다.
      const idleStatus = await waitWithTimeout(
        new Promise<number | undefined>((resolve, reject) => {
          const req = httpRequest(
            `http://127.0.0.1:${port}/api/state`,
            { method: 'GET', agent: idleAgent, headers: { Connection: 'keep-alive' } },
            res => {
              res.resume();
              res.on('end', () => resolve(res.statusCode));
            },
          );
          req.on('error', reject);
          req.end();
        }),
        '유휴 keep-alive GET /api/state 응답',
      );
      assert.equal(idleStatus, 200);

      let destroyCallsDuringClose = 0;
      const origDestroy = closedSocket.destroy.bind(closedSocket);
      closedSocket.destroy = ((...args: Parameters<typeof origDestroy>) => {
        destroyCallsDuringClose += 1;
        return origDestroy(...args);
      }) as typeof closedSocket.destroy;

      const t0 = Date.now();
      await waitWithTimeout(
        new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
        'server.close 완료',
      );
      const elapsedMs = Date.now() - t0;

      assert.equal(
        destroyCallsDuringClose,
        0,
        '이미 close되어 제거된 소켓이 sockets Map에 재삽입되어 server.close 시 destroy()가 재호출되면 안 됩니다',
      );
      assert.ok(elapsedMs < 1_500, `유휴 keep-alive 소켓은 즉시 정리되어야 합니다 (경과: ${elapsedMs}ms)`);
    } finally {
      releaseInFlight();
      abortedClientReq?.destroy();
      idleAgent.destroy();
      if (server.listening) {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      store.close();
    }
  }

  // 2) stopAndCloseStore 경로: 중단 소켓 재삽입 0건 + 동일 keep-alive 소켓 순차 요청 및 활성 드레인 보호 유지
  {
    const store = new Store(':memory:');
    let releaseAbortGate: () => void = () => {};
    let abortEntered: () => void = () => {};
    const abortGate = new Promise<void>(resolve => { releaseAbortGate = resolve; });
    const abortEnteredPromise = new Promise<void>(resolve => { abortEntered = resolve; });

    let releaseDrainGate: () => void = () => {};
    let drainEntered: () => void = () => {};
    const drainGate = new Promise<void>(resolve => { releaseDrainGate = resolve; });
    const drainEnteredPromise = new Promise<void>(resolve => { drainEntered = resolve; });

    let orderbookCallIndex = 0;
    const kis = new KisClient(
      { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
      async url => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
        if (u.includes('inquire-asking-price-exp-ccn')) {
          orderbookCallIndex += 1;
          if (orderbookCallIndex === 1) {
            abortEntered();
            await abortGate;
          } else {
            drainEntered();
            await drainGate;
          }
          return Response.json({
            rt_cd: '0',
            output1: { askp1: '72900', askp_rsqn1: '10', bidp1: '72800', bidp_rsqn1: '20', total_askp_rsqn: '10', total_bidp_rsqn: '20', aspr_acpt_hour: '100000' },
          });
        }
        return Response.json({ rt_cd: '0' });
      },
      0,
    );
    const server = makeServer(store, kis, [0]);
    const keepAliveAgent = new HttpAgent({ keepAlive: true, keepAliveMsecs: 30_000, maxSockets: 1 });
    let abortedReq: ReturnType<typeof httpRequest> | null = null;
    let activeDrainReq: ReturnType<typeof httpRequest> | null = null;
    let stopPromise: ReturnType<typeof server.stopAndCloseStore> | null = null;
    try {
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : 0);
        });
      });

      const closeOrder: string[] = [];
      let abortedServerSocket: Socket | null = null;
      const socketClosed = new Promise<void>(resolve => {
        server.once('connection', sock => {
          abortedServerSocket = sock;
          sock.once('close', () => {
            closeOrder.push('socket:close');
            resolve();
          });
        });
      });
      const resClosed = new Promise<void>(resolve => {
        server.once('request', (_req, res) => {
          res.once('close', () => {
            closeOrder.push('res:close');
            resolve();
          });
        });
      });

      abortedReq = httpRequest(
        `http://127.0.0.1:${port}/api/kis/orderbook`,
        {
          method: 'POST',
          agent: false,
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        },
      );
      abortedReq.on('error', () => {});
      abortedReq.end(JSON.stringify({ code: '005930' }));

      await waitWithTimeout(abortEnteredPromise, '1차 중단용 요청 진입');
      abortedReq.destroy();
      await waitWithTimeout(Promise.all([socketClosed, resClosed]), '1차 중단 소켓·응답 close');
      await new Promise<void>(resolve => setImmediate(resolve));
      // 상단 `server.close` 경로와 대칭으로 Node 24 `emitCloseNT` 역순 발화(`socket:close` → `res:close`)를 확인한다.
      assert.deepEqual(closeOrder, ['socket:close', 'res:close']);
      assert.ok(abortedServerSocket !== null);
      const closedAbortedSocket: Socket = abortedServerSocket;
      assert.equal(closedAbortedSocket.destroyed, true);

      releaseAbortGate();
      await new Promise<void>(resolve => setImmediate(resolve));

      let destroyCallsDuringStop = 0;
      const origDestroy = closedAbortedSocket.destroy.bind(closedAbortedSocket);
      closedAbortedSocket.destroy = ((...args: Parameters<typeof origDestroy>) => {
        destroyCallsDuringStop += 1;
        return origDestroy(...args);
      }) as typeof closedAbortedSocket.destroy;

      // 동일 keep-alive 소켓에서 1차 완료(GET /api/state) 후 2차 인플라이트(POST /api/kis/orderbook) 진입
      const firstStatus = await waitWithTimeout(
        new Promise<number | undefined>((resolve, reject) => {
          const req = httpRequest(
            `http://127.0.0.1:${port}/api/state`,
            { method: 'GET', agent: keepAliveAgent, headers: { Connection: 'keep-alive' } },
            res => {
              res.resume();
              res.on('end', () => resolve(res.statusCode));
            },
          );
          req.on('error', reject);
          req.end();
        }),
        '1차 keep-alive GET /api/state 응답',
      );
      assert.equal(firstStatus, 200);

      const secondReq = httpRequest(
        `http://127.0.0.1:${port}/api/kis/orderbook`,
        {
          method: 'POST',
          agent: keepAliveAgent,
          headers: {
            'Content-Type': 'application/json',
            'X-Workbench': 'local',
            Connection: 'keep-alive',
          },
        },
      );
      activeDrainReq = secondReq;
      const secondResponsePromise = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
        secondReq.on('response', res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        secondReq.on('error', reject);
      });
      secondReq.end(JSON.stringify({ code: '000660' }));
      secondResponsePromise.catch(() => {});

      await waitWithTimeout(drainEnteredPromise, '2차 드레인 보호 요청 진입');

      let stopSettled = false;
      stopPromise = server.stopAndCloseStore(2_500).then(res => {
        stopSettled = true;
        return res;
      });

      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(stopSettled, false, '활성 요청 진행 중에는 stopAndCloseStore가 조기 완료되지 않아야 합니다');

      releaseDrainGate();
      const secondResponse = await waitWithTimeout(secondResponsePromise, '2차 드레인 요청 응답 수신');
      assert.equal(secondResponse.status, 200);

      const stopResult = await waitWithTimeout(stopPromise, 'stopAndCloseStore 완료');
      assert.equal(stopResult.ok, true);
      assert.equal(stopResult.drained, true);
      assert.equal(
        destroyCallsDuringStop,
        0,
        'stopAndCloseStore 실행 시 이미 닫힌 소켓에 destroy()가 재호출되면 안 됩니다',
      );
    } finally {
      releaseAbortGate();
      releaseDrainGate();
      abortedReq?.destroy();
      if (stopPromise) {
        await stopPromise.catch(() => {});
      } else {
        activeDrainReq?.destroy();
        keepAliveAgent.destroy();
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
        store.close();
      }
      keepAliveAgent.destroy();
    }
  }
});
