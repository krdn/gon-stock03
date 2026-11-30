import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../server/store.ts';
import { orderHistory } from '../server/order-history.ts';
import { KisClient } from '../server/kis.ts';
import { placeOrder, cancelOrder, advanceTick } from '../server/engine.ts';
import { initialState } from '../shared/fixtures.ts';
import { paperLedgerSchema, stateSnapshotSchema } from '../shared/contracts.ts';
import { startTestServer } from './test-server.ts';

const input = () => ({ requestId: randomUUID(), code: '005930', side: 'buy' as const, qty: 1, price: 80000 });

test('DEMO cancel-first never fills, fill-first refuses cancel, and a cancelled sell frees reserved holdings', () => {
  const state = initialState(); const cash = state.cash, held = state.positions.find(p => p.code === '005930')!.qty;
  const cancelled = placeOrder(state, input()); cancelOrder(state, cancelled.id); advanceTick(state);
  assert.equal(cancelled.status, 'cancelled'); assert.equal(state.cash, cash); assert.equal(state.positions.find(p => p.code === '005930')!.qty, held);
  assert.throws(() => cancelOrder(state, cancelled.id), /미체결/);
  const filled = placeOrder(state, input()); advanceTick(state); const after = structuredClone(state);
  assert.throws(() => cancelOrder(state, filled.id), /미체결/); assert.deepEqual(state, after);
  state.risk.maxOrder = 10000000;
  const sale = { ...input(), side: 'sell' as const, qty: held + 1, price: 100000 };
  const pending = placeOrder(state, sale);
  assert.throws(() => placeOrder(state, { ...sale, requestId: randomUUID(), qty: 1 }), /보유/);
  cancelOrder(state, pending.id);
  assert.equal(placeOrder(state, { ...sale, requestId: randomUUID() }).status, 'pending');
});

test('ledger GET survives restart with original dates and unknown state without broker I/O or mutation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'orders-ledger-')); const path = join(directory, 'state.sqlite'); let store = new Store(path); let calls = 0;
  const kis = new KisClient({ key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' }, async () => { calls++; throw new Error('unexpected broker I/O'); });
  const order = { ...input(), createdAt: '2026-11-13T01:00:00.000Z', tradeDate: '20261113', status: 'unknown' as const, filled: 0, remaining: 1, message: 'pending comparison' };
  store.savePaper(order); store.close(); store = new Store(path);
  const { url, close } = await startTestServer(store, kis);
  try {
    const before = structuredClone(store.paperOrders()), state = structuredClone(store.read());
    for (let i = 0; i < 2; i++) {
      const response = await fetch(`${url}/api/kis/ledger`); assert.equal(response.status, 200);
      const result = paperLedgerSchema.parse(await response.json());
      assert.equal(result.orders[0].tradeDate, '20261113'); assert.equal(result.orders[0].status, 'unknown');
      assert.equal(result.orders[0].remaining, 1); assert.equal(result.orders[0].requestId, order.requestId);
    }
    assert.deepEqual(store.paperOrders(), before); assert.deepEqual(store.read(), state); assert.equal(calls, 0);
  } finally { await close(); store.close(); rmSync(directory, { recursive: true }); }
});

test('ledger display contract rejects invalid quantities and strips broker messages and extra evidence', () => {
  const order = { ...input(), createdAt: '2026-11-13T01:00:00.000Z', tradeDate: '20261113', status: 'accepted', filled: 0, remaining: 1, message: 'private-text', evidence: 'private-evidence' };
  const result = paperLedgerSchema.parse({ orders: [order] });
  assert.ok(!JSON.stringify(result).includes('private-'));
  for (const patch of [{ remaining: -1 }, { filled: 2 }, { status: 'anything' }, { createdAt: 'bad-date' }]) assert.equal(paperLedgerSchema.safeParse({ orders: [{ ...order, ...patch }] }).success, false);
});

test('archived runs show only saved broker evidence; missing files and backup aliases never become empty successes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'order-history-'));
  const main = new Store(join(dir, 'workspace.sqlite'));
  const file = join(dir, 'previous.sqlite');
  const previous = new Store(file);
  const at = '2026-11-13T02:00:00.000Z';
  const order = { ...input(), brokerId: '123', createdAt: '2026-11-13T01:00:00Z', tradeDate: '20261113',
    status: 'filled' as const, filled: 1, remaining: 0, message: 'archive-private' };
  const evidence = { tradeDate: order.tradeDate, observedAt: '2026-11-13T11:00:00+09:00',
    orders: [{ ...order, brokerId: '123', date: order.tradeDate, name: 'fixture', cancelled: false, organization: '11' }],
    balance: { cash: 333333, totalEquity: 444444, positions: [] } };
  previous.savePaper(order, { before: 'accepted', actor: 'system', action: 'reconcile', evidence });
  const unknown = { ...order, requestId: randomUUID(), status: 'unknown' as const, filled: 0, remaining: 1 };
  previous.savePaper(unknown, { before: 'accepted', actor: 'system', action: 'reconcile', evidence: { ...evidence, orders: [] } });
  previous.close();
  const before = readFileSync(file);
  writeFileSync(main.path + '.history.json', JSON.stringify([
    { label: '과거 실행', file: 'previous.sqlite' }, { label: '중복', file: 'previous.sqlite' },
    { label: '찾을 수 없는 실행', file: 'missing.sqlite' }, { label: '현재 원장', file: 'workspace.sqlite' },
  ]));
  try {
    const result = orderHistory(main);
    assert.equal(result.sourceCount, 1); assert.equal(result.orders.length, 2);
    assert.deepEqual(result.unavailable, ['찾을 수 없는 실행']);
    assert.equal(result.orders.find(o => o.requestId === order.requestId)?.lastMatchedAt, at);
    assert.equal(result.orders.find(o => o.requestId === unknown.requestId)?.lastMatchedAt, undefined);
    assert.equal(result.orders[0].sourceLabel, '과거 실행');
    assert.doesNotMatch(JSON.stringify(result), /333333|444444|archive-private|previous\.sqlite/);
    assert.deepEqual(main.paperOrders(), []); assert.deepEqual(readFileSync(file), before);
  } finally { main.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('SQLite schema_version stays 1 and legacy orders without orderType/tax/revisedAt load, revise and fill seamlessly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-orders-'));
  const dbPath = join(dir, 'workspace.sqlite');
  let store = new Store(dbPath);
  store.close();

  // 구형 주문 레코드(orderType, tax, revisedAt 필드 부재) 직접 저장
  const rawDb = new DatabaseSync(dbPath);
  const versionRow = rawDb.prepare('SELECT schema_version, body FROM workspace WHERE id=1').get() as { schema_version: number; body: string };
  assert.equal(versionRow.schema_version, 1);
  const legacyState = JSON.parse(versionRow.body);
  legacyState.orders = [
    {
      id: 'legacy-pending-buy',
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      status: 'pending',
      createdAt: '2026-11-10T01:00:00.000Z',
      source: 'manual',
      fee: 0,
      requestId: 'legacy-req-1',
    },
    {
      id: 'legacy-filled-sell',
      code: '005930',
      side: 'sell',
      qty: 2,
      price: 72_000,
      filledPrice: 72_000,
      status: 'filled',
      createdAt: '2026-11-09T01:00:00.000Z',
      filledAt: '2026-11-09T01:01:00.000Z',
      source: 'manual',
      fee: 22,
      requestId: 'legacy-req-2',
    },
  ];
  const originalCash = legacyState.cash;
  rawDb.prepare('UPDATE workspace SET body=? WHERE id=1').run(JSON.stringify(legacyState));
  rawDb.close();

  store = new Store(dbPath);
  let kisCalls = 0;
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => { kisCalls++; throw new Error('unexpected KIS network call'); },
    0,
  );
  const { url, close } = await startTestServer(store, kis);
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  try {
    const snap1 = stateSnapshotSchema.parse(await (await fetch(`${url}/api/state`)).json());
    assert.equal(snap1.orders.length, 2);
    assert.equal(snap1.orders[0].orderType ?? 'LIMIT', 'LIMIT');
    assert.equal(snap1.orders[1].tax ?? 0, 0);
    assert.equal(snap1.cash, originalCash);

    // 구형 미체결 주문 정정 (createdAt 기반 낙관적 토큰 호환)
    const revRes = await fetch(`${url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'legacy-pending-buy', qty: 2, price: 85_000, expectedRevisedAt: '2026-11-10T01:00:00.000Z' }),
    });
    assert.equal(revRes.status, 200);
    const revBody = await revRes.json();
    assert.equal(revBody.order.qty, 2);
    assert.equal(revBody.order.price, 85_000);
    assert.ok(revBody.order.revisedAt);

    // 다음 봉 체결 후에도 과거 체결 주문은 무변이, schema_version === 1, KisClient 호출 0회
    const tickRes = await fetch(`${url}/api/tick`, { method: 'POST', headers, body: '{}' });
    assert.equal(tickRes.status, 200);
    const snap2 = stateSnapshotSchema.parse(await (await fetch(`${url}/api/state`)).json());
    assert.equal(snap2.orders.find(o => o.id === 'legacy-pending-buy')?.status, 'filled');
    const untouchedSell = snap2.orders.find(o => o.id === 'legacy-filled-sell')!;
    assert.equal(untouchedSell.fee, 22);
    assert.equal(untouchedSell.tax, undefined);
    assert.equal(kisCalls, 0);
  } finally {
    await close();
    store.close();
  }

  const checkDb = new DatabaseSync(dbPath);
  const afterVersion = checkDb.prepare('SELECT schema_version FROM workspace WHERE id=1').get() as { schema_version: number };
  assert.equal(afterVersion.schema_version, 1);
  checkDb.close();
  rmSync(dir, { recursive: true, force: true });
});

test('DEMO order revise never touches KisClient and KIS VTS cancel/revise/cancel-probe stay Hard-Gate 409 blocked', async () => {
  const store = new Store(':memory:');
  let kisCalls = 0;
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => { kisCalls++; throw new Error('must never call KIS'); },
    0,
  );
  const { url, close } = await startTestServer(store, kis);
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  try {
    const createRes = await fetch(`${url}/api/orders`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ code: '005930', side: 'buy', qty: 1, price: 70_000, requestId: randomUUID() }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()).order;

    const reviseRes = await fetch(`${url}/api/orders/revise`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: created.id, qty: 2, price: 71_000, requestId: randomUUID() }),
    });
    assert.equal(reviseRes.status, 200);
    assert.equal(kisCalls, 0);

    for (const kisBlockedPath of ['/api/kis/cancel', '/api/kis/revise']) {
      const blocked = await fetch(`${url}${kisBlockedPath}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: randomUUID() }),
      });
      assert.equal(blocked.status, 409);
      const body = await blocked.json();
      assert.equal(body.code, 'vts-change-blocked');
    }
    const probeBlocked = await fetch(`${url}/api/kis/cancel-probe`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: randomUUID() }),
    });
    assert.equal(probeBlocked.status, 409);
    assert.equal(kisCalls, 0);
  } finally {
    await close();
    store.close();
  }
});

