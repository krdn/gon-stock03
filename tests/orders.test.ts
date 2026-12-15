import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Store } from '../server/store.ts';
import { displayOrders, orderHistory } from '../server/order-history.ts';
import { fixTradingDraft, planStem, readPreparedRun, saveTradingDraft } from '../server/trading-plans.ts';
import { KisClient } from '../server/kis.ts';
import { dailyHolding } from '../server/realtime.ts';
import { placeOrder, cancelOrder, advanceTick } from '../server/engine.ts';
import { initialState } from '../shared/fixtures.ts';
import { defaultOncePolicy } from '../shared/trading-policy.ts';
import {
  auditTimelineResponseSchema,
  averageFillPrice,
  orderHistorySchema,
  paperCancellationSchema,
  paperLedgerSchema,
  stateSnapshotSchema,
} from '../shared/contracts.ts';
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


test('averageFillPrice returns unrounded ratio only for positive safe-integer fillAmount and filled', () => {
  assert.equal(averageFillPrice({ filled: 2, fillAmount: 199 }), 99.5);
  assert.equal(averageFillPrice({ filled: 5, fillAmount: 498 }), 99.6);
  assert.equal(averageFillPrice({ filled: 3, fillAmount: 210_000 }), 70_000);
  assert.equal(averageFillPrice({ filled: 0, fillAmount: 70_000 }), undefined);
  assert.equal(averageFillPrice({ filled: -1, fillAmount: 70_000 }), undefined);
  assert.equal(averageFillPrice({ filled: 1.5, fillAmount: 150 }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: undefined }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: 0 }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: -100 }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: 99.5 }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: Number.NaN }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: Number.POSITIVE_INFINITY }), undefined);
  assert.equal(averageFillPrice({ filled: 2, fillAmount: Number.MAX_SAFE_INTEGER + 1 }), undefined);
});

test('displayOrders extracts unique execution/cancel evidence across all 11 boundary cases, null rows, corrupt audit JSON and matches dailyHolding.entryPrice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orders-evidence-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const store = new Store(dbPath);
  const tradeDate = '20261113';
  const balance = { cash: 500_000, totalEquity: 900_000, positions: [{ code: '005930', qty: 5 }] };

  // 1) 비정수 평균(498 / 5 = 99.6) + +09:00 → UTC ISO 정규화 + 주문번호/조직번호 앞자리 0 처리
  const ordNonInt = {
    requestId: randomUUID(),
    code: '005930',
    side: 'buy' as const,
    qty: 5,
    price: 100,
    createdAt: '2026-11-13T01:00:00.000Z',
    tradeDate,
    status: 'filled' as const,
    brokerId: '00042',
    organization: '00950',
    filled: 5,
    remaining: 0,
    message: 'KIS 주문 조회와 대조했습니다.',
  };
  store.savePaper(ordNonInt, {
    actor: 'system',
    action: 'reconcile',
    before: 'accepted',
    evidence: {
      observedAt: '2026-11-13T11:15:30+09:00',
      tradeDate,
      orders: [
        {
          brokerId: '42',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: 'BROKER_NAME_CANARY',
          side: 'buy',
          qty: 5,
          price: 100,
          filled: 5,
          remaining: 0,
          cancelled: false,
          fillAmount: 498,
          confirmedCancelQty: 0,
        },
      ],
      balance,
    },
  });

  // 2) 체결 0주(filled === 0): fillAmount가 0이거나 양수로 들어와도 미채택, 취소확인 0도 미채택 시 생략
  const ordZeroFill = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '101',
    organization: '950',
    status: 'accepted' as const,
    qty: 2,
    filled: 0,
    remaining: 2,
  };
  store.savePaper(ordZeroFill, {
    actor: 'system',
    action: 'reconcile',
    before: 'sending',
    evidence: {
      observedAt: '2026-11-13T02:00:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '101',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 2,
          price: 100,
          filled: 0,
          remaining: 2,
          cancelled: false,
          fillAmount: 70_000,
        },
      ],
      balance,
    },
  });

  // 3) 정상 confirmedCancelQty (부분체결 1주 + 취소확인 2주 + 잔량 0주 === 3주)
  const ordValidCancel = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '102',
    organization: '950',
    status: 'cancelled' as const,
    qty: 3,
    filled: 1,
    remaining: 0,
  };
  store.savePaper(ordValidCancel, {
    actor: 'system',
    action: 'reconcile',
    before: 'partial',
    evidence: {
      observedAt: '2026-11-13T11:30:00+09:00',
      tradeDate,
      orders: [
        {
          brokerId: '102',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 3,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: true,
          fillAmount: 99,
          confirmedCancelQty: 2,
        },
      ],
      balance,
    },
  });

  // 4) 오래된 취소수량 0 (filled 1 + confirmedCancelQty 0 + remaining 0 !== qty 3 → undefined)
  const ordStaleZeroCancel = {
    ...ordValidCancel,
    requestId: randomUUID(),
    brokerId: '103',
  };
  store.savePaper(ordStaleZeroCancel, {
    actor: 'system',
    action: 'reconcile',
    before: 'partial',
    evidence: {
      observedAt: '2026-11-13T02:35:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '103',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 3,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: true,
          fillAmount: 98,
          confirmedCancelQty: 0,
        },
      ],
      balance,
    },
  });

  // 5) confirmedCancelQty 누락 시 qty - filled - remaining 차분 생성 금지 + 서로 다른 감사 근거 혼용 금지
  const ordNoSynthCancel = {
    ...ordValidCancel,
    requestId: randomUUID(),
    brokerId: '104',
  };
  // 이전 감사: fillAmount만 존재
  store.savePaper(ordNoSynthCancel, {
    actor: 'system',
    action: 'reconcile',
    before: 'partial',
    evidence: {
      observedAt: '2026-11-13T02:40:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '104',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 3,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: true,
          fillAmount: 97,
        },
      ],
      balance,
    },
  });
  // 최신 감사: confirmedCancelQty만 존재(fillAmount 누락) → 최신 감사에서 정지하고 이전 감사의 fillAmount를 섞지 않음
  store.appendPaperAudit({
    requestId: ordNoSynthCancel.requestId,
    actor: 'system',
    action: 'reconcile',
    before: 'partial',
    after: 'cancelled',
    evidence: {
      observedAt: '2026-11-13T02:45:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '104',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 3,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: true,
          confirmedCancelQty: 2,
        },
      ],
      balance,
    },
  });
  // 차분 합성 금지 단독 케이스
  const ordMissingCancelField = {
    ...ordValidCancel,
    requestId: randomUUID(),
    brokerId: '1041',
  };
  store.savePaper(ordMissingCancelField, {
    actor: 'system',
    action: 'reconcile',
    before: 'partial',
    evidence: {
      observedAt: '2026-11-13T02:46:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '1041',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 3,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: true,
          fillAmount: 96,
        },
      ],
      balance,
    },
  });

  // 6) 이전 체결수량(filled: 1, remaining: 2) 근거는 현재 전량체결(filled: 3, remaining: 0) 주문에서 제외
  const ordPriorQtyMismatch = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '105',
    organization: '950',
    qty: 3,
    filled: 3,
    remaining: 0,
  };
  store.savePaper(ordPriorQtyMismatch, {
    actor: 'system',
    action: 'reconcile',
    before: 'accepted',
    evidence: {
      observedAt: '2026-11-13T02:50:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '105',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 3,
          price: 100,
          filled: 1,
          remaining: 2,
          cancelled: false,
          fillAmount: 100,
        },
      ],
      balance,
    },
  });

  // 7) 금액·취소수량이 모두 없는 구형 근거만 있는 경우 lastMatchedAt은 보존하되 체결금액 근거는 undefined
  const ordLegacyNoAmount = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '106',
    organization: '950',
    qty: 1,
    filled: 1,
    remaining: 0,
  };
  store.savePaper(ordLegacyNoAmount, {
    actor: 'system',
    action: 'reconcile',
    before: 'accepted',
    evidence: {
      observedAt: '2026-11-13T03:00:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '106',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 1,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: false,
        },
      ],
      balance,
    },
  });

  // 8) recovery-inspect 및 9) after=unknown 감사 제외
  const ordInspectAndUnknownAfter = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '107',
    organization: '950',
    qty: 1,
    filled: 1,
    remaining: 0,
  };
  store.savePaper(ordInspectAndUnknownAfter);
  store.appendPaperAudit({
    requestId: ordInspectAndUnknownAfter.requestId,
    actor: 'local-user',
    action: 'recovery-inspect',
    before: 'unknown',
    after: 'filled',
    evidence: {
      observedAt: '2026-11-13T03:10:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '107',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 1,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: false,
          fillAmount: 100,
        },
      ],
      balance,
    },
  });
  store.appendPaperAudit({
    requestId: ordInspectAndUnknownAfter.requestId,
    actor: 'system',
    action: 'reconcile',
    before: 'filled',
    after: 'unknown',
    evidence: {
      observedAt: '2026-11-13T03:11:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '107',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 1,
          price: 100,
          filled: 1,
          remaining: 0,
          cancelled: false,
          fillAmount: 100,
        },
      ],
      balance,
    },
  });

  // 10) 현재 상태가 unknown인 주문은 과거 부분체결 근거가 있어도 제외
  const ordCurrentlyUnknown = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '108',
    organization: '950',
    status: 'unknown' as const,
    qty: 2,
    filled: 1,
    remaining: 1,
  };
  store.savePaper(ordCurrentlyUnknown);
  store.appendPaperAudit({
    requestId: ordCurrentlyUnknown.requestId,
    actor: 'system',
    action: 'reconcile',
    before: 'accepted',
    after: 'partial',
    evidence: {
      observedAt: '2026-11-13T03:20:00.000Z',
      tradeDate,
      orders: [
        {
          brokerId: '108',
          organization: '950',
          date: tradeDate,
          code: '005930',
          name: '삼성전자',
          side: 'buy',
          qty: 2,
          price: 100,
          filled: 1,
          remaining: 1,
          cancelled: false,
          fillAmount: 100,
        },
      ],
      balance,
    },
  });

  // 11) 중복 일치 후보(2건 이상) 제외
  const ordDuplicateMatch = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '109',
    organization: '950',
    qty: 1,
    filled: 1,
    remaining: 0,
  };
  const dupRow = {
    brokerId: '109',
    organization: '950',
    date: tradeDate,
    code: '005930',
    name: '삼성전자',
    side: 'buy' as const,
    qty: 1,
    price: 100,
    filled: 1,
    remaining: 0,
    cancelled: false,
    fillAmount: 100,
  };
  store.savePaper(ordDuplicateMatch, {
    actor: 'system',
    action: 'reconcile',
    before: 'accepted',
    evidence: {
      observedAt: '2026-11-13T03:30:00.000Z',
      tradeDate,
      orders: [dupRow, { ...dupRow, brokerId: '00109' }],
      balance,
    },
  });

  // 12) null 근거 행 · 손상 근거 객체 · 손상 감사 JSON 1건 안전 격리
  const ordCorruptIsolated = {
    ...ordNonInt,
    requestId: randomUUID(),
    brokerId: '110',
    organization: '950',
    qty: 2,
    filled: 2,
    remaining: 0,
  };
  store.savePaper(ordCorruptIsolated);
  store.close();

  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    randomUUID(),
    ordCorruptIsolated.requestId,
    JSON.stringify({
      id: randomUUID(),
      requestId: ordCorruptIsolated.requestId,
      at: '2026-11-13T03:40:00.000Z',
      actor: 'local-user',
      action: 'recovery-confirm',
      before: 'unknown',
      after: 'filled',
      evidence: {
        observedAt: '2026-11-13T12:40:00+09:00',
        tradeDate,
        orders: [
          null,
          'corrupt-primitive',
          { brokerId: '999', date: tradeDate, code: '005930', side: 'invalid-side' },
          { brokerId: '110', organization: '951', date: tradeDate, code: '005930', orderType: null },
          {
            brokerId: '110',
            organization: '950',
            date: tradeDate,
            code: '005930',
            side: 'buy',
            qty: 2,
            price: 100,
            filled: 2,
            remaining: 0,
            fillAmount: 199,
            extraSecret: 'ROW_SPREAD_CANARY_SECRET',
          },
        ],
      },
    }),
  );
  // 최신 rowid에 손상된 JSON 감사 1건 추가 → 건너뛰고 직전 유효 근거(199원) 채택해야 함
  rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    randomUUID(),
    ordCorruptIsolated.requestId,
    'AUDIT_CORRUPT_CANARY{"broken":true',
  );

  try {
    const displayed = displayOrders(rawDb);
    const byId = new Map(displayed.map(o => [o.requestId, o]));

    const rNonInt = byId.get(ordNonInt.requestId)!;
    assert.equal(rNonInt.fillAmount, 498);
    assert.equal(rNonInt.confirmedCancelQty, 0);
    assert.equal(rNonInt.executionObservedAt, '2026-11-13T02:15:30.000Z');
    assert.equal(averageFillPrice(rNonInt), 99.6);

    const rZero = byId.get(ordZeroFill.requestId)!;
    assert.equal(rZero.fillAmount, undefined);
    assert.equal(rZero.confirmedCancelQty, undefined);
    assert.equal(rZero.executionObservedAt, undefined);
    assert.equal(averageFillPrice(rZero), undefined);

    const rValidCancel = byId.get(ordValidCancel.requestId)!;
    assert.equal(rValidCancel.fillAmount, 99);
    assert.equal(rValidCancel.confirmedCancelQty, 2);
    assert.equal(rValidCancel.executionObservedAt, '2026-11-13T02:30:00.000Z');

    const rStaleZero = byId.get(ordStaleZeroCancel.requestId)!;
    assert.equal(rStaleZero.fillAmount, 98);
    assert.equal(rStaleZero.confirmedCancelQty, undefined);

    const rNoMix = byId.get(ordNoSynthCancel.requestId)!;
    assert.equal(rNoMix.fillAmount, undefined);
    assert.equal(rNoMix.confirmedCancelQty, 2);
    assert.equal(rNoMix.executionObservedAt, '2026-11-13T02:45:00.000Z');

    const rMissingCancel = byId.get(ordMissingCancelField.requestId)!;
    assert.equal(rMissingCancel.fillAmount, 96);
    assert.equal(rMissingCancel.confirmedCancelQty, undefined);

    const rPriorMismatch = byId.get(ordPriorQtyMismatch.requestId)!;
    assert.equal(rPriorMismatch.fillAmount, undefined);
    assert.equal(rPriorMismatch.executionObservedAt, undefined);

    const rLegacy = byId.get(ordLegacyNoAmount.requestId)!;
    assert.equal(rLegacy.lastMatchedAt, '2026-11-13T03:00:00.000Z');
    assert.equal(rLegacy.fillAmount, undefined);
    assert.equal(rLegacy.confirmedCancelQty, undefined);
    assert.equal(rLegacy.executionObservedAt, undefined);

    const rInspect = byId.get(ordInspectAndUnknownAfter.requestId)!;
    assert.equal(rInspect.fillAmount, undefined);
    assert.equal(rInspect.executionObservedAt, undefined);
    assert.equal(rInspect.lastMatchedAt, undefined);

    const rUnknown = byId.get(ordCurrentlyUnknown.requestId)!;
    assert.equal(rUnknown.fillAmount, undefined);
    assert.equal(rUnknown.executionObservedAt, undefined);
    assert.equal(rUnknown.lastMatchedAt, '2026-11-13T03:20:00.000Z');

    const rDup = byId.get(ordDuplicateMatch.requestId)!;
    assert.equal(rDup.fillAmount, undefined);
    assert.equal(rDup.executionObservedAt, undefined);

    const rCorrupt = byId.get(ordCorruptIsolated.requestId)!;
    assert.equal(rCorrupt.fillAmount, 199);
    assert.equal(averageFillPrice(rCorrupt), 99.5);
    assert.equal(rCorrupt.executionObservedAt, '2026-11-13T03:40:00.000Z');

    const serialized = JSON.stringify(paperLedgerSchema.parse({ orders: displayed }));
    assert.doesNotMatch(serialized, /ROW_SPREAD_CANARY_SECRET|AUDIT_CORRUPT_CANARY|BROKER_NAME_CANARY/);
  } finally {
    rawDb.close();
  }

  // dailyHolding().entryPrice 일치 검증 (별도 정상 원장에서 동일 비정수 체결단가 99.6 비교)
  const holdStore = new Store(':memory:');
  try {
    holdStore.savePaper(ordNonInt, {
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      evidence: {
        observedAt: '2026-11-13T11:15:30+09:00',
        tradeDate,
        orders: [
          {
            brokerId: '42',
            organization: '950',
            date: tradeDate,
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: 5,
            price: 100,
            filled: 5,
            remaining: 0,
            cancelled: false,
            fillAmount: 498,
          },
        ],
        balance,
      },
    });
    const [enriched] = holdStore.displayPaperOrders();
    const holding = dailyHolding(
      holdStore,
      holdStore.paperOrders(),
      [{ date: tradeDate, open: 100, high: 101, low: 99, close: 100, volume: 1000 }],
      1,
    );
    assert.equal(averageFillPrice(enriched), 99.6);
    assert.equal(holding?.entryPrice, averageFillPrice(enriched));
  } finally {
    holdStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('origin classification handles strategy, morning_claim, released morning_signals, NULL signal rows, missing legacy tables/columns and never cross-joins DBs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orders-origin-'));
  const activePath = join(dir, 'active.sqlite');
  const store = new Store(activePath);
  const sharedManualInArchiveId = randomUUID();

  const strategyOrder = {
    ...input(),
    createdAt: '2026-11-14T01:00:00.000Z',
    tradeDate: '20261114',
    status: 'accepted' as const,
    filled: 0,
    remaining: 1,
    message: '전략 접수',
    strategy: { id: 'strat-1', revision: 1, event: 'ev-1', signal: 'buy' as const },
  };
  const claimedMorningOrder = {
    ...input(),
    createdAt: '2026-11-14T01:01:00.000Z',
    tradeDate: '20261114',
    status: 'accepted' as const,
    filled: 0,
    remaining: 1,
    message: '장전 접수',
  };
  const rejectedMorningOrder = {
    ...input(),
    createdAt: '2026-11-14T01:02:00.000Z',
    tradeDate: '20261114',
    status: 'rejected' as const,
    filled: 0,
    remaining: 1,
    message: '장전 미전송 거부',
  };
  const manualOrder = {
    ...input(),
    createdAt: '2026-11-14T01:03:00.000Z',
    tradeDate: '20261114',
    status: 'accepted' as const,
    filled: 0,
    remaining: 1,
    message: '일반 수동 주문',
  };

  store.savePaper(strategyOrder);
  store.savePaper(claimedMorningOrder);
  store.savePaper(rejectedMorningOrder);
  store.savePaper(manualOrder);

  // morning_signals에 NULL request 행과 거부된 장전 주문(claim 삭제 상태) 기록, morning_claim에는 활성 장전 주문과 교차 오염 검사용 ID 기록
  store.morningSignal('MORNING_REPORT_CANARY_ID', 'ev-null', '005930', 'buy', 80_000, '2026-11-14T01:00:00.000Z', '보류', null);
  store.morningSignal('MORNING_REPORT_CANARY_ID', 'ev-rejected', '005930', 'buy', 80_000, '2026-11-14T01:02:00.000Z', 'rejected', rejectedMorningOrder.requestId);
  store.close();

  const rawActive = new DatabaseSync(activePath);
  rawActive.prepare('INSERT INTO morning_claim VALUES (?,?,?,?)').run(claimedMorningOrder.requestId, 'MORNING_REPORT_CANARY_ID', '005930', 777_777);
  rawActive.prepare('INSERT INTO morning_claim VALUES (?,?,?,?)').run(sharedManualInArchiveId, 'MORNING_REPORT_CANARY_ID', '005930', 888_888);
  rawActive.close();

  // 아카이브 1: 정상 스키마 아카이브 (동일 requestId가 활성 DB morning_claim에 있어도 아카이브 내부 기준 'manual'이어야 함)
  const archiveFullPath = join(dir, 'archive-full.sqlite');
  const archiveFullStore = new Store(archiveFullPath);
  archiveFullStore.savePaper({
    ...manualOrder,
    requestId: sharedManualInArchiveId,
    createdAt: '2026-11-13T01:00:00.000Z',
  });
  archiveFullStore.close();

  // 아카이브 2: morning 테이블이 아예 없는 구형 스키마 → 일반 주문은 origin === undefined, 전략 주문은 'strategy'
  const archiveNoTablesPath = join(dir, 'archive-no-morning.sqlite');
  const dbNoTables = new DatabaseSync(archiveNoTablesPath);
  dbNoTables.exec('CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);');
  const legacyUnknownOriginId = randomUUID();
  const legacyStrategyId = randomUUID();
  dbNoTables.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    legacyUnknownOriginId,
    JSON.stringify({ ...manualOrder, requestId: legacyUnknownOriginId, createdAt: '2026-11-12T01:00:00.000Z' }),
  );
  dbNoTables.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    legacyStrategyId,
    JSON.stringify({ ...strategyOrder, requestId: legacyStrategyId, createdAt: '2026-11-12T02:00:00.000Z' }),
  );
  dbNoTables.close();

  // 아카이브 3: morning_claim은 있으나 morning_signals에 request 컬럼이 없는 불완전 스키마 → 미일치 주문은 origin === undefined
  const archiveNoColPath = join(dir, 'archive-no-request-col.sqlite');
  const dbNoCol = new DatabaseSync(archiveNoColPath);
  dbNoCol.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE morning_claim (request TEXT PRIMARY KEY, report TEXT NOT NULL, code TEXT NOT NULL, buy_amount INTEGER NOT NULL);
    CREATE TABLE morning_signals (report TEXT NOT NULL, event TEXT NOT NULL, code TEXT NOT NULL);
  `);
  const legacyPartialSchemaManualId = randomUUID();
  const legacyPartialSchemaClaimedId = randomUUID();
  dbNoCol.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    legacyPartialSchemaManualId,
    JSON.stringify({ ...manualOrder, requestId: legacyPartialSchemaManualId, createdAt: '2026-11-11T01:00:00.000Z' }),
  );
  dbNoCol.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    legacyPartialSchemaClaimedId,
    JSON.stringify({ ...claimedMorningOrder, requestId: legacyPartialSchemaClaimedId, createdAt: '2026-11-11T02:00:00.000Z' }),
  );
  dbNoCol.prepare('INSERT INTO morning_claim VALUES (?,?,?,?)').run(legacyPartialSchemaClaimedId, 'REPORT_SECRET_99', '005930', 555_555);
  dbNoCol.close();

  writeFileSync(
    activePath + '.history.json',
    JSON.stringify([
      { label: '정상 아카이브', file: 'archive-full.sqlite' },
      { label: '구형 테이블 누락 아카이브', file: 'archive-no-morning.sqlite' },
      { label: '구형 컬럼 누락 아카이브', file: 'archive-no-request-col.sqlite' },
    ]),
  );

  const reopened = new Store(activePath);
  try {
    const activeOrders = reopened.displayPaperOrders();
    const activeMap = new Map(activeOrders.map(o => [o.requestId, o]));
    assert.equal(activeMap.get(strategyOrder.requestId)?.origin, 'strategy');
    assert.equal(activeMap.get(claimedMorningOrder.requestId)?.origin, 'morning');
    assert.equal(activeMap.get(rejectedMorningOrder.requestId)?.origin, 'morning');
    assert.equal(activeMap.get(manualOrder.requestId)?.origin, 'manual');

    const history = orderHistorySchema.parse(orderHistory(reopened));
    assert.equal(history.sourceCount, 3);
    assert.deepEqual(history.unavailable, []);
    const histMap = new Map(history.orders.map(o => [o.requestId, o]));
    assert.equal(histMap.get(sharedManualInArchiveId)?.origin, 'manual');
    assert.equal(histMap.get(legacyUnknownOriginId)?.origin, undefined);
    assert.equal(histMap.get(legacyStrategyId)?.origin, 'strategy');
    assert.equal(histMap.get(legacyPartialSchemaManualId)?.origin, undefined);
    assert.equal(histMap.get(legacyPartialSchemaClaimedId)?.origin, 'morning');

    const combinedText = JSON.stringify({ activeOrders: paperLedgerSchema.parse({ orders: activeOrders }), history });
    assert.doesNotMatch(combinedText, /MORNING_REPORT_CANARY_ID|REPORT_SECRET_99|777777|888888|555555/);
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive history preserves zero-mutation read across legacy DELETE and WAL DBs and attaches active master instrumentName once with fault isolation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orders-archive-master-'));
  const activePath = join(dir, 'workspace.sqlite');
  const store = new Store(activePath);

  // 활성 마스터에 005930(현재 상장) 등록 후, 000660은 이차 갱신에서 제거되어 market_removed로 이동하도록 설정
  const nowIso = '2026-11-15T00:00:00.000Z';
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'a'.repeat(64),
      collectedAt: nowIso,
      rows: [
        { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
        { code: '000660', isin: 'KR7000660001', name: '구하이닉스제거본', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
      ],
    },
  ]);
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'b'.repeat(64),
      collectedAt: nowIso,
      rows: [
        { code: '005930', isin: 'KR7005930003', name: '삼성전자최신', exchange: 'KOSPI', kind: 'stock', group: 'ST' },
      ],
    },
  ]);
  // DEMO state.instruments에만 있는 코드(035420)는 KIS instrumentName으로 쓰이면 안 됨
  store.update(state => {
    state.instruments.push({
      code: '035420',
      name: 'DEMO_ONLY_NAVER_NAME',
      market: 'KOSPI',
      sector: 'IT',
      price: 200_000,
      change: 0,
      volume: 1000,
      history: [200_000],
    });
  });

  // 1) 구형 DELETE 저널 스키마 아카이브 (보조 테이블 전무 + 아카이브 자체 가짜 market_instruments 포함)
  const legacyPath = join(dir, 'legacy-delete.sqlite');
  const legacyDb = new DatabaseSync(legacyPath);
  legacyDb.exec('PRAGMA journal_mode = DELETE; CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE market_instruments (code TEXT PRIMARY KEY, exchange TEXT NOT NULL, body TEXT NOT NULL);');
  const reqRemovedMaster = randomUUID();
  const reqDemoOnly = randomUUID();
  legacyDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    reqRemovedMaster,
    JSON.stringify({
      requestId: reqRemovedMaster,
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 120_000,
      createdAt: '2026-11-10T01:00:00.000Z',
      tradeDate: '20261110',
      status: 'filled',
      filled: 1,
      remaining: 0,
      message: '구형 체결',
    }),
  );
  legacyDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    reqDemoOnly,
    JSON.stringify({
      requestId: reqDemoOnly,
      code: '035420',
      side: 'buy',
      qty: 1,
      price: 200_000,
      createdAt: '2026-11-10T01:05:00.000Z',
      tradeDate: '20261110',
      status: 'accepted',
      filled: 0,
      remaining: 1,
      message: '구형 접수',
    }),
  );
  legacyDb.prepare('INSERT INTO market_instruments VALUES (?,?,?)').run(
    '035420',
    'KOSPI',
    JSON.stringify({ code: '035420', isin: 'KR7035420009', name: 'ARCHIVE_MASTER_FAKE_NAME', exchange: 'KOSPI', kind: 'stock', group: 'ST' }),
  );
  legacyDb.close();

  // 2) WAL 모드 합성 아카이브
  const walPath = join(dir, 'wal-archive.sqlite');
  const walStore = new Store(walPath);
  const reqActiveMaster = randomUUID();
  walStore.savePaper(
    {
      requestId: reqActiveMaster,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: '2026-11-12T01:00:00.000Z',
      tradeDate: '20261112',
      status: 'filled',
      brokerId: '777',
      organization: '01',
      filled: 2,
      remaining: 0,
      message: 'WAL 체결',
    },
    {
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      evidence: {
        observedAt: '2026-11-12T10:05:00+09:00',
        tradeDate: '20261112',
        orders: [
          {
            brokerId: '777',
            organization: '01',
            date: '20261112',
            code: '005930',
            name: 'EVIDENCE_BROKER_FAKE_NAME',
            side: 'buy',
            qty: 2,
            price: 70_000,
            filled: 2,
            remaining: 0,
            cancelled: false,
            fillAmount: 139_500,
          },
        ],
        balance: { cash: 100_000, totalEquity: 239_500, positions: [] },
      },
    },
  );
  walStore.close();

  const sha256 = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
  const snapshotDbMeta = (p: string) => {
    const fileUrl = pathToFileURL(p);
    fileUrl.search = '?immutable=1';
    const db = new DatabaseSync(fileUrl.href, { readOnly: true });
    try {
      const schema = db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY type, name').all();
      const rows = db.prepare('SELECT request_id, body FROM paper_orders ORDER BY request_id').all();
      return { schema, rows };
    } finally {
      db.close();
    }
  };

  // 3) -wal만 남은 미정리 WAL 아카이브 → 열지 않고 unavailable 차단 + -shm sidecar 생성 0건 검증
  const uncheckpointedSrc = join(dir, 'uncheckpointed-src.sqlite');
  const uncheckpointedDb = new DatabaseSync(uncheckpointedSrc);
  uncheckpointedDb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);');
  const reqUncheckpointed = randomUUID();
  uncheckpointedDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    reqUncheckpointed,
    JSON.stringify({
      requestId: reqUncheckpointed,
      code: '005930',
      side: 'sell',
      qty: 1,
      price: 71_000,
      createdAt: '2026-11-12T02:00:00.000Z',
      tradeDate: '20261112',
      status: 'accepted',
      filled: 0,
      remaining: 1,
      message: 'WAL_UNCOMMITTED_CANARY_SECRET',
    }),
  );
  const walOnlyCopyPath = join(dir, 'wal-only-copy.sqlite');
  copyFileSync(uncheckpointedSrc, walOnlyCopyPath);
  copyFileSync(uncheckpointedSrc + '-wal', walOnlyCopyPath + '-wal');
  uncheckpointedDb.close();

  // 4) DELETE 모드 hot -journal 잔류 아카이브 → 열지 않고 unavailable 차단 + 미커밋 상태 비노출 검증
  const hotJournalSrc = join(dir, 'hot-journal-src.sqlite');
  const hotJournalDb = new DatabaseSync(hotJournalSrc);
  hotJournalDb.exec('PRAGMA journal_mode = DELETE; CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);');
  hotJournalDb.exec('BEGIN IMMEDIATE;');
  const reqHotJournalUncommitted = randomUUID();
  hotJournalDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    reqHotJournalUncommitted,
    JSON.stringify({
      requestId: reqHotJournalUncommitted,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 72_000,
      createdAt: '2026-11-12T03:00:00.000Z',
      tradeDate: '20261112',
      status: 'accepted',
      filled: 0,
      remaining: 1,
      message: 'HOT_JOURNAL_UNCOMMITTED_CANARY',
    }),
  );
  // 페이지 플러시를 유도하거나 rollback journal 파일을 함께 복제
  const hotJournalCopyPath = join(dir, 'hot-journal-copy.sqlite');
  copyFileSync(hotJournalSrc, hotJournalCopyPath);
  if (existsSync(hotJournalSrc + '-journal')) {
    copyFileSync(hotJournalSrc + '-journal', hotJournalCopyPath + '-journal');
  } else {
    writeFileSync(hotJournalCopyPath + '-journal', Buffer.from('sqlite-hot-journal-placeholder'));
  }
  hotJournalDb.exec('ROLLBACK;');
  hotJournalDb.close();

  // 5) 한글 / ? / # / %20 / 공백이 포함된 닫힌 아카이브 파일명 → immutable=1 안전 인코딩으로 정상 읽기 + sidecar 0건
  const specialFileName = '특수 아카이브?1#2%20복합 .sqlite';
  const specialPath = join(dir, specialFileName);
  const specialStore = new Store(specialPath);
  const reqSpecialName = randomUUID();
  specialStore.savePaper({
    requestId: reqSpecialName,
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 73_000,
    createdAt: '2026-11-12T04:00:00.000Z',
    tradeDate: '20261112',
    status: 'accepted',
    filled: 0,
    remaining: 1,
    message: '특수 파일명 아카이브 주문',
  });
  specialStore.close();

  const legacyHashBefore = sha256(legacyPath);
  const walHashBefore = sha256(walPath);
  const specialHashBefore = sha256(specialPath);
  const walOnlyHashBefore = sha256(walOnlyCopyPath);
  const walOnlyWalHashBefore = sha256(walOnlyCopyPath + '-wal');
  const hotJournalHashBefore = sha256(hotJournalCopyPath);
  const hotJournalSidecarHashBefore = sha256(hotJournalCopyPath + '-journal');
  const legacyMetaBefore = snapshotDbMeta(legacyPath);
  const walMetaBefore = snapshotDbMeta(walPath);
  const specialMetaBefore = snapshotDbMeta(specialPath);
  for (const cleanClosedPath of [legacyPath, walPath, specialPath]) {
    assert.equal(existsSync(cleanClosedPath + '-wal'), false);
    assert.equal(existsSync(cleanClosedPath + '-shm'), false);
    assert.equal(existsSync(cleanClosedPath + '-journal'), false);
  }
  assert.equal(existsSync(walOnlyCopyPath + '-shm'), false);

  writeFileSync(
    activePath + '.history.json',
    JSON.stringify([
      { label: '구형 아카이브', file: 'legacy-delete.sqlite' },
      { label: 'WAL 아카이브', file: 'wal-archive.sqlite' },
      { label: '미정리 WAL 아카이브', file: 'wal-only-copy.sqlite' },
      { label: '미정리 저널 아카이브', file: 'hot-journal-copy.sqlite' },
      { label: '특수문자 아카이브', file: specialFileName },
    ]),
  );

  let kisCalls = 0;
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => {
      kisCalls++;
      throw new Error('unexpected KIS call');
    },
    0,
  );
  let masterCalls = 0;
  const origMasterData = store.masterData.bind(store);
  store.masterData = () => {
    masterCalls++;
    return origMasterData();
  };

  const { url, close } = await startTestServer(store, kis);
  try {
    // 활성 원장 주문이 0건일 때 /api/kis/ledger는 masterData()를 호출하지 않아야 함
    const emptyLedgerRes = await fetch(`${url}/api/kis/ledger`);
    assert.equal(emptyLedgerRes.status, 200);
    assert.equal(masterCalls, 0);

    // 닫힌 3개 아카이브는 정상 조회되고 -wal / -journal 잔류 2개 아카이브는 열지 않고 unavailable로 차단되어야 함
    const histRes = await fetch(`${url}/api/kis/history`);
    assert.equal(histRes.status, 200);
    assert.equal(masterCalls, 1);
    const histRawText = await histRes.text();
    assert.doesNotMatch(
      histRawText,
      new RegExp(`${reqUncheckpointed}|${reqHotJournalUncommitted}|WAL_UNCOMMITTED_CANARY_SECRET|HOT_JOURNAL_UNCOMMITTED_CANARY`),
    );
    const histBody = orderHistorySchema.parse(JSON.parse(histRawText));
    assert.equal(histBody.sourceCount, 3);
    assert.deepEqual(histBody.unavailable, ['미정리 WAL 아카이브', '미정리 저널 아카이브']);
    assert.equal(histBody.orders.length, 4);

    const byId = new Map(histBody.orders.map(o => [o.requestId, o]));
    assert.equal(byId.get(reqActiveMaster)?.instrumentName, '삼성전자최신');
    assert.equal(byId.get(reqActiveMaster)?.fillAmount, 139_500);
    assert.equal(byId.get(reqSpecialName)?.instrumentName, '삼성전자최신');
    assert.equal(byId.get(reqRemovedMaster)?.instrumentName, '구하이닉스제거본');
    assert.equal(byId.get(reqDemoOnly)?.instrumentName, undefined);
    assert.equal(byId.has(reqUncheckpointed), false);
    assert.equal(byId.has(reqHotJournalUncommitted), false);

    // 아카이브 파일 바이트·스키마·행 무결성 및 -wal/-shm/-journal 신규 생성 0건 검증
    assert.equal(sha256(legacyPath), legacyHashBefore);
    assert.equal(sha256(walPath), walHashBefore);
    assert.equal(sha256(specialPath), specialHashBefore);
    assert.equal(sha256(walOnlyCopyPath), walOnlyHashBefore);
    assert.equal(sha256(walOnlyCopyPath + '-wal'), walOnlyWalHashBefore);
    assert.equal(sha256(hotJournalCopyPath), hotJournalHashBefore);
    assert.equal(sha256(hotJournalCopyPath + '-journal'), hotJournalSidecarHashBefore);
    assert.deepEqual(snapshotDbMeta(legacyPath), legacyMetaBefore);
    assert.deepEqual(snapshotDbMeta(walPath), walMetaBefore);
    assert.deepEqual(snapshotDbMeta(specialPath), specialMetaBefore);
    for (const cleanClosedPath of [legacyPath, walPath, specialPath]) {
      assert.equal(existsSync(cleanClosedPath + '-wal'), false);
      assert.equal(existsSync(cleanClosedPath + '-shm'), false);
      assert.equal(existsSync(cleanClosedPath + '-journal'), false);
    }
    assert.equal(existsSync(walOnlyCopyPath + '-shm'), false);
    assert.equal(existsSync(hotJournalCopyPath + '-shm'), false);
    assert.equal(existsSync(hotJournalCopyPath + '-wal'), false);
    assert.equal(kisCalls, 0);

    // 활성 원장에 주문 추가 후 masterData() 장애 발생 시에도 /ledger와 /history 모두 200 성공(instrumentName만 생략)
    store.savePaper({
      ...input(),
      createdAt: '2026-11-15T01:00:00.000Z',
      tradeDate: '20261115',
      status: 'accepted',
      filled: 0,
      remaining: 1,
      message: '마스터 장애 격리 확인',
    });
    store.masterData = () => {
      throw new Error('MASTER_FAILURE_CANARY_SECRET');
    };
    const degradedLedgerRes = await fetch(`${url}/api/kis/ledger`);
    assert.equal(degradedLedgerRes.status, 200);
    const degradedLedgerText = await degradedLedgerRes.text();
    assert.doesNotMatch(degradedLedgerText, /MASTER_FAILURE_CANARY_SECRET/);
    const degradedLedger = JSON.parse(degradedLedgerText);
    assert.equal(degradedLedger.orders.length, 1);
    assert.equal(degradedLedger.orders[0].instrumentName, undefined);

    const degradedHistRes = await fetch(`${url}/api/kis/history`);
    assert.equal(degradedHistRes.status, 200);
    const degradedHist = orderHistorySchema.parse(await degradedHistRes.json());
    assert.equal(degradedHist.orders.length, 4);
    assert.ok(degradedHist.orders.every(o => o.instrumentName === undefined));
    assert.equal(kisCalls, 0);
  } finally {
    await close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/paper backward compatibility lock: /api/kis/ledger preserves organization, message, cancellation, full minimumRun, strategyBudget, and DEMO /api/orders/cancel stays 400', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const dir = mkdtempSync(join(tmpdir(), 'orders-paper-compat-'));
  const approvalDbPath = join(dir, 'approval.sqlite');
  const contractDbPath = join(dir, 'contract.sqlite');

  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => {
      throw new Error('unexpected KIS network I/O');
    },
    0,
  );
  const fingerprint = kis.accountFingerprint();
  const approvalOrderId = randomUUID();
  const approval = {
    date: '2026-11-16',
    requestId: approvalOrderId,
    ledgerPath: approvalDbPath,
    accountFingerprint: fingerprint,
    cancelProbe: true as const,
    code: '069500' as const,
    maxQty: 1,
    maxAmount: 100_000,
  };

  const approvalStore = new Store(approvalDbPath);
  approvalStore.savePaper({
    requestId: approvalOrderId,
    code: '069500',
    side: 'buy',
    qty: 1,
    price: 35_000,
    createdAt: '2026-11-16T01:00:30.000Z',
    tradeDate: '20261116',
    status: 'accepted',
    brokerId: '000555',
    organization: '00950',
    filled: 0,
    remaining: 1,
    message: 'KIS 모의 주문 접수 안내 문구',
  });

  const srvApproval = await startTestServer(approvalStore, kis, approval);
  const headers = { 'Content-Type': 'application/json', 'X-Workbench': 'local' };
  try {
    const res = await fetch(`${srvApproval.url}/api/kis/ledger`);
    assert.equal(res.status, 200);
    const rawLedger = await res.json();

    // 원시 /ledger 응답에 organization, message, 활성 cancellation, 전체 minimumRun(공개 항목 전수) 보존 검증
    assert.equal(rawLedger.orders.length, 1);
    const target = rawLedger.orders[0];
    assert.equal(target.organization, '00950');
    assert.equal(target.message, 'KIS 모의 주문 접수 안내 문구');
    const parsedCancellation = paperCancellationSchema.parse(rawLedger.cancellation);
    assert.equal(parsedCancellation.candidate?.requestId, approvalOrderId);
    assert.equal(parsedCancellation.candidate?.expiresAt, '2026-11-16T01:02:30.000Z');
    assert.equal(parsedCancellation.reason, '승인된 원주문의 미체결 잔량만 한 번 취소할 수 있습니다.');
    assert.deepEqual(rawLedger.minimumRun, {
      active: true,
      date: '2026-11-16',
      requestId: approvalOrderId,
      cancelProbe: true,
      code: '069500',
      maxQty: 1,
      maxAmount: 100_000,
    });

    // PaperCancellation.tsx:66-74의 Number(o.organization) === Number(target.organization) 대조 로직 호환 증명
    const brokerOrders = [
      {
        brokerId: '555',
        organization: '950',
        date: '20261116',
        code: '069500',
        name: 'KODEX 200',
        side: 'buy',
        qty: 1,
        price: 35_000,
        filled: 0,
        remaining: 1,
        cancelled: false,
      },
    ];
    const matchedBrokerRow = brokerOrders.find(
      o =>
        o.date === target.tradeDate &&
        o.code === target.code &&
        o.side === target.side &&
        o.qty === target.qty &&
        o.price === target.price &&
        Number(o.brokerId) === Number(target.brokerId) &&
        Number(o.organization) === Number(target.organization),
    );
    assert.ok(matchedBrokerRow, 'organization 필드가 보존되어야 PaperCancellation 대조가 성립한다');

    // POST /api/orders/cancel 현행 400 계약 무변경 확인
    const cancelMissing = await fetch(`${srvApproval.url}/api/orders/cancel`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'non-existent-demo-order' }),
    });
    assert.equal(cancelMissing.status, 400);
  } finally {
    await srvApproval.close();
    approvalStore.close();
  }

  // 전략 계약(contract) 환경에서 strategyBudget 보존 검증
  const contractStore = new Store(contractDbPath);
  const strategyId = randomUUID();
  contractStore.update(state => {
    state.strategies.push({
      id: strategyId,
      name: 'KIS 계약 전략',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      active: false,
      lastSignal: 'hold',
      lastTick: -1,
      environment: 'kis-paper',
      revision: 1,
      run: 0,
      evaluations: [],
    });
  });
  const contract = {
    contractId: randomUUID(),
    ledgerPath: contractDbPath,
    accountFingerprint: fingerprint,
    strategyId,
    revision: 1,
    code: '005930',
    fast: 5,
    slow: 20,
    qty: 1,
    startsAt: '2026-11-16T00:00:00.000Z',
    endsAt: '2026-11-16T07:00:00.000Z',
    maxOrderAmount: 100_000,
    maxAttempts: 3,
    maxTotalAmount: 300_000,
    sellPolicy: 'deny' as const,
  };
  const srvContract = await startTestServer(contractStore, kis, undefined, undefined, contract);
  try {
    const res = await fetch(`${srvContract.url}/api/kis/ledger`);
    assert.equal(res.status, 200);
    const rawLedger = await res.json();
    assert.deepEqual(rawLedger.strategyBudget, {
      attempts: 0,
      amount: 0,
      maxAttempts: 3,
      maxTotalAmount: 300_000,
    });
  } finally {
    await srvContract.close();
    contractStore.close();
  }

  // 선택적 policy가 포함된 configuredApproval 환경에서 minimumRun.policy 보존 검증
  const policyDbPath = join(dir, 'policy-approval.sqlite');
  const policyOrderId = randomUUID();
  const policyApproval = {
    date: '2026-11-16',
    requestId: policyOrderId,
    ledgerPath: policyDbPath,
    accountFingerprint: fingerprint,
    code: '005930',
    maxQty: 2,
    maxAmount: 200_000,
    assetKind: 'stock' as const,
    policy: {
      ...defaultOncePolicy('2026-11-16'),
      side: 'buy' as const,
      priceMode: 'cappedCurrent' as const,
      limitPrice: 75_000,
    },
  };
  const policySeedStore = new Store(policyDbPath);
  policySeedStore.configurePaperRun(policyApproval);
  policySeedStore.close();
  const policyStore = new Store(policyDbPath);
  const srvPolicy = await startTestServer(policyStore, kis, policyApproval);
  try {
    const res = await fetch(`${srvPolicy.url}/api/kis/ledger`);
    assert.equal(res.status, 200);
    const rawPolicyLedger = await res.json();
    assert.deepEqual(rawPolicyLedger.minimumRun, {
      active: true,
      date: '2026-11-16',
      requestId: policyOrderId,
      code: '005930',
      maxQty: 2,
      maxAmount: 200_000,
      assetKind: 'stock',
      policy: policyApproval.policy,
    });
    assert.deepEqual(paperLedgerSchema.parse(rawPolicyLedger).minimumRun, {
      active: true,
      requestId: policyOrderId,
      maxQty: 2,
      code: '005930',
      policy: {
        side: 'buy',
        priceMode: 'cappedCurrent',
        limitPrice: 75_000,
      },
    });
  } finally {
    await srvPolicy.close();
    policyStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('display field isolation: malformed optional display fields degrade to undefined while core invariants fail, and server raw output types are valid before parse()', async () => {
  const baseOrder = {
    ...input(),
    createdAt: '2026-11-15T01:00:00.000Z',
    tradeDate: '20261115',
    status: 'filled' as const,
    brokerId: '321',
    filled: 1,
    remaining: 0,
  };

  // 잘못된 신규 표시 필드 5종이 들어와도 원장 전체 파싱은 성공하고 각 필드만 undefined 처리됨
  const parsedWithBadDisplayFields = paperLedgerSchema.parse({
    orders: [
      {
        ...baseOrder,
        fillAmount: -500,
        confirmedCancelQty: -1,
        executionObservedAt: '2026-11-15T10:00:00+09:00',
        instrumentName: '   ',
        origin: 'unknown-origin',
        evidence: { canary: 'MUST_BE_STRIPPED' },
      },
    ],
  });
  const isolated = parsedWithBadDisplayFields.orders[0];
  assert.equal(isolated.fillAmount, undefined);
  assert.equal(isolated.confirmedCancelQty, undefined);
  assert.equal(isolated.executionObservedAt, undefined);
  assert.equal(isolated.instrumentName, undefined);
  assert.equal(isolated.origin, undefined);
  assert.equal('evidence' in isolated, false);

  // 기존 수량·가격 불변식 위반은 여전히 엄격히 거부됨
  for (const invalidPatch of [
    { filled: 1, remaining: 1, qty: 1 },
    { price: 0 },
    { orderType: 'market', price: 70_000 },
    { remaining: -1 },
  ]) {
    assert.equal(
      paperLedgerSchema.safeParse({ orders: [{ ...baseOrder, ...invalidPatch }] }).success,
      false,
    );
  }

  // 서버 원시 출력(parse() 호출 전) 직접 타입·값 단언 (.catch(undefined) 뒤에 서버 버그가 숨지 않음을 검증)
  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'c'.repeat(64),
      collectedAt: '2026-11-15T00:00:00.000Z',
      rows: [{ code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST' }],
    },
  ]);
  store.savePaper(
    { ...baseOrder, organization: '01', message: 'KIS 체결 대조' },
    {
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      evidence: {
        observedAt: '2026-11-15T10:30:00+09:00',
        tradeDate: '20261115',
        orders: [
          {
            brokerId: '321',
            organization: '01',
            date: '20261115',
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: 1,
            price: 80_000,
            filled: 1,
            remaining: 0,
            cancelled: false,
            fillAmount: 79_900,
            confirmedCancelQty: 0,
          },
        ],
        balance: { cash: 100_000, totalEquity: 179_900, positions: [] },
      },
    },
  );
  const { url, close } = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    const rawLedger = await (await fetch(`${url}/api/kis/ledger`)).json();
    const rawRow = rawLedger.orders[0];
    assert.equal(typeof rawRow.fillAmount, 'number');
    assert.equal(rawRow.fillAmount, 79_900);
    assert.equal(typeof rawRow.confirmedCancelQty, 'number');
    assert.equal(rawRow.confirmedCancelQty, 0);
    assert.equal(rawRow.executionObservedAt, '2026-11-15T01:30:00.000Z');
    assert.equal(rawRow.instrumentName, '삼성전자');
    assert.equal(rawRow.origin, 'manual');
    assert.equal('evidence' in rawRow, false);
  } finally {
    await close();
    store.close();
  }
});

test('audit timeline enforces query validation, 0-byte canary isolation, latest-20 chronological cap, raw compatibility and 500 error redaction', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orders-audit-security-'));
  const dbPath = join(dir, 'security.sqlite');
  const store = new Store(dbPath);
  const targetId = randomUUID();
  const manyId = randomUUID();
  const otherId = randomUUID();

  store.savePaper({
    requestId: targetId,
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 75_000,
    createdAt: '2026-11-16T01:00:00.000Z',
    tradeDate: '20261116',
    status: 'accepted',
    brokerId: '888',
    organization: 'ORG_CANARY_999',
    filled: 0,
    remaining: 1,
    message: 'ORDER_MESSAGE_CANARY_SECRET',
  });

  // targetId 감사 기록(복구 근거·타 주문·계좌 잔고·보유종목 카나리 포함)
  store.appendPaperAudit({
    requestId: targetId,
    actor: 'local-user',
    action: 'recovery-confirm',
    before: 'unknown',
    after: 'accepted',
    recovery: {
      evidenceId: 'RECOVERY_EVIDENCE_CANARY_ID',
      brokerId: 'RECOVERY_BROKER_CANARY_77',
      organization: 'RECOVERY_ORG_CANARY_66',
    },
    evidence: {
      observedAt: '2026-11-16T10:05:00+09:00',
      tradeDate: '20261116',
      orders: [
        {
          brokerId: 'OTHER_ORDER_BROKER_CANARY',
          organization: 'ORG_CANARY_999',
          date: '20261116',
          code: '000660',
          name: 'OTHER_ORDER_NAME_CANARY',
          side: 'sell',
          qty: 99,
          price: 123_456,
          filled: 99,
          remaining: 0,
          cancelled: false,
          fillAmount: 12_222_144,
        },
      ],
      balance: {
        cash: 987_654_321,
        totalEquity: 876_543_210,
        positions: [{ code: '035720', qty: 777 }],
      },
    },
  });

  // 타 주문 감사 기록
  store.appendPaperAudit({
    requestId: otherId,
    actor: 'system',
    action: 'sending',
    before: null,
    after: 'sending',
  });

  // 25건 감사 기록(최신 20건 시간순 정렬 및 total === 25 검증용)
  store.close();
  const rawDb = new DatabaseSync(dbPath);
  for (let i = 1; i <= 25; i++) {
    rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      `many-aud-${i}`,
      manyId,
      JSON.stringify({
        id: `many-aud-${i}`,
        requestId: manyId,
        at: `2026-11-16T11:${String(i).padStart(2, '0')}:00+09:00`,
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'partial',
        extraSecret: 'RAW_AUDIT_SPREAD_CANARY',
        ledgerPath: '/secret/host/path/ledger.sqlite',
      }),
    );
  }
  // SQLite request_id 컬럼은 targetId지만 JSON body.requestId가 다른 변조 레코드 → 서버 2차 필터로 제외되어야 함
  rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    'mismatched-req-row',
    targetId,
    JSON.stringify({
      id: 'mismatched-req-row',
      requestId: otherId,
      at: '2026-11-16T01:10:00.000Z',
      actor: 'system',
      action: 'sending',
      before: null,
      after: 'sending',
    }),
  );
  rawDb.close();

  const reopened = new Store(dbPath);
  const { url, close } = await startTestServer(reopened, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    // 1) 잘못된 쿼리 파라미터 및 쿼리 키 변형 전수 400 거부(raw 폴백 원천 차단)
    for (const badQuery of [
      '',
      '?',
      '?requestId=',
      '?requestId=%20%20',
      `?requestId=${targetId}&`,
      `?requestId=${targetId}&requestId=${otherId}`,
      `?requestId=${targetId}&view=`,
      `?requestId=${targetId}&view=raw`,
      `?requestId=${targetId}&view=foo`,
      `?requestId=${targetId}&view=timeline&view=timeline`,
      `?requestId=${targetId}&view[]=timeline`,
      `?requestId=${targetId}&View=timeline`,
      `?requestId=${targetId}&VIEW=timeline`,
      `?requestId=${targetId}&view%20=timeline`,
      `?requestId=${targetId}&view+=timeline`,
      `?requestId=${targetId}&%20view=timeline`,
      `?requestId=${targetId}&+view=timeline`,
      `?requestId=${targetId}&view%00=timeline`,
      `?requestId=${targetId}&amp;view=timeline`,
      `?requestId=${targetId}&extra=1`,
      '?view=timeline',
    ]) {
      const badRes = await fetch(`${url}/api/kis/audit${badQuery}`);
      assert.equal(badRes.status, 400, `Expected 400 for query: ${badQuery}`);
    }

    // 2) view 미지정 시 기존 /paper용 raw 응답 유지
    const rawRes = await fetch(`${url}/api/kis/audit?requestId=${targetId}`);
    assert.equal(rawRes.status, 200);
    const rawJson = await rawRes.json();
    assert.ok(Array.isArray(rawJson.audit));
    assert.equal(rawJson.audit[0].recovery.brokerId, 'RECOVERY_BROKER_CANARY_77');

    // 3) view=timeline 응답 바이트 전체 카나리 0건 & strict 스키마 검증
    const tlRes = await fetch(`${url}/api/kis/audit?requestId=${targetId}&view=timeline`);
    assert.equal(tlRes.status, 200);
    const tlText = await tlRes.text();
    for (const canary of [
      'ORG_CANARY_999',
      'ORDER_MESSAGE_CANARY_SECRET',
      'RECOVERY_EVIDENCE_CANARY_ID',
      'RECOVERY_BROKER_CANARY_77',
      'RECOVERY_ORG_CANARY_66',
      'OTHER_ORDER_BROKER_CANARY',
      'OTHER_ORDER_NAME_CANARY',
      '12222144',
      '987654321',
      '876543210',
      '035720',
      'ordersCount',
      'positionsCount',
      'mismatched-req-row',
      otherId,
    ]) {
      assert.equal(tlText.includes(canary), false, `Canary leaked in timeline: ${canary}`);
    }
    const tlParsed = auditTimelineResponseSchema.parse(JSON.parse(tlText));
    assert.equal(tlParsed.total, 1);
    assert.equal(tlParsed.audit.length, 1);
    assert.equal(tlParsed.audit[0].recovered, true);
    assert.equal(tlParsed.audit[0].observedAt, '2026-11-16T01:05:00.000Z');
    assert.equal(tlParsed.audit[0].tradeDate, '20261116');

    // 4) 25건 중 최신 20건(#6~#25) 시간순 반환 + total === 25 + 임의 자유 문자열/경로 카나리 0바이트
    const manyRes = await fetch(`${url}/api/kis/audit?requestId=${manyId}&view=timeline`);
    assert.equal(manyRes.status, 200);
    const manyText = await manyRes.text();
    assert.doesNotMatch(manyText, /RAW_AUDIT_SPREAD_CANARY|\/secret\/host\/path/);
    const manyParsed = auditTimelineResponseSchema.parse(JSON.parse(manyText));
    assert.equal(manyParsed.total, 25);
    assert.equal(manyParsed.audit.length, 20);
    assert.equal(manyParsed.audit[0].id, 'many-aud-6');
    assert.equal(manyParsed.audit[19].id, 'many-aud-25');
    assert.equal(manyParsed.audit[0].at, '2026-11-16T02:06:00.000Z');
    assert.equal(manyParsed.audit[19].at, '2026-11-16T02:25:00.000Z');

    // 5) 미존재 요청 ID는 200 빈 타임라인
    const emptyTl = auditTimelineResponseSchema.parse(
      await (await fetch(`${url}/api/kis/audit?requestId=${randomUUID()}&view=timeline`)).json(),
    );
    assert.deepEqual(emptyTl, { audit: [], total: 0 });
  } finally {
    await close();
    reopened.close();
  }

  // 6) 손상 JSON 카나리 주입 시 /ledger 및 /audit 500 고정 문구 반환 및 원문 0바이트 노출 검증
  const brokenStore = new Store(dbPath);
  const brokenServer = await startTestServer(
    brokenStore,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
  );
  const corruptAuditId = randomUUID();
  const corruptDb = new DatabaseSync(dbPath);
  corruptDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    randomUUID(),
    corruptAuditId,
    'CORRUPT_AUDIT_CANARY_SECRET{"bad":1',
  );
  corruptDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    randomUUID(),
    'CORRUPT_LEDGER_CANARY_SECRET{"bad":1',
  );
  corruptDb.close();
  try {
    const ledger500 = await fetch(`${brokenServer.url}/api/kis/ledger`);
    assert.equal(ledger500.status, 500);
    const ledger500Text = await ledger500.text();
    assert.doesNotMatch(ledger500Text, /CORRUPT_LEDGER_CANARY_SECRET/);

    for (const suffix of [`?requestId=${corruptAuditId}`, `?requestId=${corruptAuditId}&view=timeline`]) {
      const audit500 = await fetch(`${brokenServer.url}/api/kis/audit${suffix}`);
      assert.equal(audit500.status, 500);
      const audit500Text = await audit500.text();
      assert.doesNotMatch(audit500Text, /CORRUPT_AUDIT_CANARY_SECRET/);
    }
  } finally {
    await brokenServer.close();
    brokenStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy lastMatchedAt takes maximum observedAt across reverse 05:00Z -> 03:00Z audits for partial and unknown orders while keeping execution bound to newest rowid', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
  `);
  const tradeDate = '20261113';
  const partialId = randomUUID();
  const unknownId = randomUUID();

  db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    partialId,
    JSON.stringify({
      requestId: partialId,
      code: '005930',
      side: 'buy',
      qty: 4,
      price: 100,
      createdAt: '2026-11-13T01:00:00.000Z',
      tradeDate,
      status: 'partial',
      brokerId: '501',
      organization: '950',
      filled: 2,
      remaining: 2,
      message: '부분체결',
    }),
  );
  db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    unknownId,
    JSON.stringify({
      requestId: unknownId,
      code: '005930',
      side: 'buy',
      qty: 4,
      price: 100,
      createdAt: '2026-11-13T01:01:00.000Z',
      tradeDate,
      status: 'unknown',
      brokerId: '502',
      organization: '950',
      filled: 1,
      remaining: 3,
      message: '응답 불명',
    }),
  );

  // 먼저 05:00Z(구 rowid), 나중에 03:00Z(신 rowid) 역순 삽입
  for (const [reqId, bId, filled, remaining] of [
    [partialId, '501', 2, 2],
    [unknownId, '502', 1, 3],
  ] as const) {
    db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      reqId,
      JSON.stringify({
        id: randomUUID(),
        requestId: reqId,
        at: '2026-11-13T05:00:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'partial',
        evidence: {
          observedAt: '2026-11-13T05:00:00.000Z',
          tradeDate,
          orders: [
            {
              brokerId: bId,
              organization: '950',
              date: tradeDate,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 4,
              price: 100,
              filled,
              remaining,
              cancelled: false,
              fillAmount: 222,
            },
          ],
        },
      }),
    );
    db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      reqId,
      JSON.stringify({
        id: randomUUID(),
        requestId: reqId,
        at: '2026-11-13T03:00:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'partial',
        evidence: {
          observedAt: '2026-11-13T03:00:00.000Z',
          tradeDate,
          orders: [
            {
              brokerId: bId,
              organization: '950',
              date: tradeDate,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 4,
              price: 100,
              filled,
              remaining,
              cancelled: false,
              fillAmount: 198,
            },
          ],
        },
      }),
    );
  }

  try {
    const byId = new Map(displayOrders(db).map(o => [o.requestId, o]));
    const rPartial = byId.get(partialId)!;
    assert.equal(rPartial.lastMatchedAt, '2026-11-13T05:00:00.000Z');
    // 체결 근거 자체는 rowid DESC 첫 유효 레코드(03:00Z, 198원)에 단일 결속 유지
    assert.equal(rPartial.fillAmount, 198);
    assert.equal(rPartial.executionObservedAt, '2026-11-13T03:00:00.000Z');

    const rUnknown = byId.get(unknownId)!;
    assert.equal(rUnknown.lastMatchedAt, '2026-11-13T05:00:00.000Z');
    assert.equal(rUnknown.fillAmount, undefined);
    assert.equal(rUnknown.executionObservedAt, undefined);
  } finally {
    db.close();
  }
});

test('attachInstrumentNames deterministically skips null/malformed master rows and prioritizes instruments over removed on collision', async () => {
  const store = new Store(':memory:');
  const reqA = randomUUID();
  const reqB = randomUUID();
  const reqRemovedOnly = randomUUID();

  for (const [reqId, code] of [
    [reqA, '005930'],
    [reqB, '000660'],
    [reqRemovedOnly, '035720'],
  ] as const) {
    store.savePaper({
      requestId: reqId,
      code,
      side: 'buy',
      qty: 1,
      price: 50_000,
      createdAt: '2026-11-16T01:00:00.000Z',
      tradeDate: '20261116',
      status: 'accepted',
      filled: 0,
      remaining: 1,
      message: '마스터 행 가드 검증',
    });
  }

  // [정상 A, null, 비정상 객체들, 정상 B] 및 동일 코드(005930) removed 충돌 구성
  store.masterData = () =>
    ({
      sources: [],
      instruments: [
        { code: '005930', name: '삼성전자활성' },
        null,
        undefined,
        'malformed-string',
        { code: 123456, name: '숫자코드무시' },
        { code: '000660', name: null },
        { code: '000660', name: 'SK하이닉스정상' },
      ],
      removed: [
        null,
        { code: '005930', name: '삼성전자구제거본' },
        { code: '035720', name: '카카오제거본' },
      ],
    }) as unknown as ReturnType<Store['masterData']>;

  const { url, close } = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    const res = await fetch(`${url}/api/kis/ledger`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const byId = new Map((body.orders as { requestId: string; instrumentName?: string }[]).map(o => [o.requestId, o]));
    assert.equal(byId.get(reqA)?.instrumentName, '삼성전자활성');
    assert.equal(byId.get(reqB)?.instrumentName, 'SK하이닉스정상');
    assert.equal(byId.get(reqRemovedOnly)?.instrumentName, '카카오제거본');
  } finally {
    await close();
    store.close();
  }
});

test('non-string numeric brokerId or organization in order JSON passes paperLedgerSchema.parse on /api/kis/ledger and archive history while skipping enrichment', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const dir = mkdtempSync(join(tmpdir(), 'orders-nonstring-id-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const archiveCopyPath = join(dir, 'corrupt-id-archive.sqlite');
  const store = new Store(dbPath);
  const tradeDate = '20261116';
  const healthyId = randomUUID();
  const numericBrokerOrderId = randomUUID();
  const numericOrgOrderId = randomUUID();

  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => {
      throw new Error('unexpected KIS network I/O');
    },
    0,
  );
  const approval = {
    date: '2026-11-16',
    requestId: healthyId,
    ledgerPath: dbPath,
    accountFingerprint: kis.accountFingerprint(),
    cancelProbe: true as const,
    code: '005930' as const,
    maxQty: 2,
    maxAmount: 100_000,
  };

  store.savePaper(
    {
      requestId: healthyId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-11-16T01:00:30.000Z',
      tradeDate,
      status: 'partial',
      brokerId: '701',
      organization: '950',
      filled: 1,
      remaining: 0,
      message: '정상 주문',
    },
    {
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      evidence: {
        observedAt: '2026-11-16T01:05:00.000Z',
        tradeDate,
        orders: [
          {
            brokerId: '701',
            organization: '950',
            date: tradeDate,
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: 1,
            price: 70_000,
            filled: 1,
            remaining: 0,
            cancelled: false,
            fillAmount: 69_900,
          },
        ],
        balance: { cash: 100_000, totalEquity: 169_900, positions: [] },
      },
    },
  );
  // 취소 검증 후보 확인을 위해 healthyId 잔량 1주(qty: 2, filled: 1, remaining: 1) 버전으로도 업데이트
  store.savePaper(
    {
      requestId: healthyId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 50_000,
      createdAt: '2026-11-16T01:00:30.000Z',
      tradeDate,
      status: 'partial',
      brokerId: '701',
      organization: '950',
      filled: 1,
      remaining: 1,
      message: '정상 부분체결 주문',
    },
    {
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      evidence: {
        observedAt: '2026-11-16T01:05:30.000Z',
        tradeDate,
        orders: [
          {
            brokerId: '701',
            organization: '950',
            date: tradeDate,
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: 2,
            price: 50_000,
            filled: 1,
            remaining: 1,
            cancelled: false,
            fillAmount: 49_900,
          },
        ],
        balance: { cash: 100_000, totalEquity: 149_900, positions: [] },
      },
    },
  );

  const server = await startTestServer(store, kis, approval);
  const rawDb = new DatabaseSync(dbPath);
  for (const [reqId, patch, bId] of [
    [numericBrokerOrderId, { brokerId: 702, organization: '950' }, '702'],
    [numericOrgOrderId, { brokerId: '703', organization: 950 }, '703'],
  ] as const) {
    rawDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      reqId,
      JSON.stringify({
        requestId: reqId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        createdAt: '2026-11-16T01:01:00.000Z',
        tradeDate,
        status: 'filled',
        filled: 1,
        remaining: 0,
        message: '숫자형 식별자 손상 주문',
        ...patch,
      }),
    );
    rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      reqId,
      JSON.stringify({
        id: randomUUID(),
        requestId: reqId,
        at: '2026-11-16T01:06:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        evidence: {
          observedAt: '2026-11-16T01:06:00.000Z',
          tradeDate,
          orders: [
            {
              brokerId: bId,
              organization: '950',
              date: tradeDate,
              code: '005930',
              name: '삼성전자',
              side: 'buy',
              qty: 1,
              price: 70_000,
              filled: 1,
              remaining: 0,
              cancelled: false,
              fillAmount: 70_000,
            },
          ],
        },
      }),
    );
  }
  // 아카이브 파싱 검증을 위해 체크포인트 후 닫힌 사본 생성
  rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  copyFileSync(dbPath, archiveCopyPath);
  rawDb.close();
  writeFileSync(
    dbPath + '.history.json',
    JSON.stringify([{ label: '손상 식별자 포함 아카이브', file: 'corrupt-id-archive.sqlite' }]),
  );

  try {
    const res = await fetch(`${server.url}/api/kis/ledger`);
    assert.equal(res.status, 200);
    const body = await res.json();

    // paper.cancellation()은 원본 store.paperOrders()를 전달받아 취소 후보가 그대로 살아 있어야 함
    assert.equal(paperCancellationSchema.parse(body.cancellation).candidate?.requestId, healthyId);

    // 원시 응답에서 손상된 숫자형 brokerId/organization이 문자열로 추정 변환되지 않고 생략되었는지 확인
    const rawById = new Map((body.orders as Record<string, unknown>[]).map(o => [String(o.requestId), o]));
    assert.equal(rawById.get(numericBrokerOrderId)?.brokerId, undefined);
    assert.equal(rawById.get(numericBrokerOrderId)?.organization, '950');
    assert.equal(rawById.get(numericOrgOrderId)?.brokerId, '703');
    assert.equal(rawById.get(numericOrgOrderId)?.organization, undefined);

    // 실제 소비자가 실행하는 paperLedgerSchema.parse(body)가 예외 없이 통과해야 함
    const parsedLedger = paperLedgerSchema.parse(body);
    const parsedById = new Map(parsedLedger.orders.map(o => [o.requestId, o]));
    assert.equal(parsedById.get(healthyId)?.brokerId, '701');
    assert.equal(parsedById.get(healthyId)?.fillAmount, 49_900);
    assert.equal(parsedById.get(numericBrokerOrderId)?.brokerId, undefined);
    assert.equal(parsedById.get(numericOrgOrderId)?.brokerId, '703');

    for (const damagedId of [numericBrokerOrderId, numericOrgOrderId]) {
      const damaged = parsedById.get(damagedId)!;
      assert.equal(damaged.fillAmount, undefined);
      assert.equal(damaged.confirmedCancelQty, undefined);
      assert.equal(damaged.executionObservedAt, undefined);
      assert.equal(damaged.lastMatchedAt, '2026-11-16T01:06:00.000Z');
    }

    // 아카이브 경로(/api/kis/history)에서도 unavailable 없이 정상 파싱되어야 함
    const histRes = await fetch(`${server.url}/api/kis/history`);
    assert.equal(histRes.status, 200);
    const parsedHist = orderHistorySchema.parse(await histRes.json());
    assert.equal(parsedHist.sourceCount, 1);
    assert.deepEqual(parsedHist.unavailable, []);
    assert.equal(parsedHist.orders.length, 3);
    const histById = new Map(parsedHist.orders.map(o => [o.requestId, o]));
    assert.equal(histById.get(healthyId)?.fillAmount, 49_900);
    assert.equal(histById.get(numericBrokerOrderId)?.brokerId, undefined);
    assert.equal(histById.get(numericBrokerOrderId)?.fillAmount, undefined);
    assert.equal(histById.get(numericOrgOrderId)?.fillAmount, undefined);
  } finally {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('same-identity candidate organization contract, numeric brokerId duplicates, and invalid orderType mutations enforce strict ambiguity in both row orders', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
  `);
  const tradeDate = '20261116';
  const baseRow = {
    brokerId: '801',
    organization: '950',
    date: tradeDate,
    code: '005930',
    name: '삼성전자',
    side: 'buy',
    qty: 2,
    price: 100,
    filled: 2,
    remaining: 0,
    cancelled: false,
    fillAmount: 200,
    confirmedCancelQty: 0,
  };

  // 1) 유효한 KIS 타 기관번호(1~5자리 양의 숫자 문자열: '00951')는 앞/뒤 어느 쪽에 있어도 정상 제외되어 본 기관('950') 채택
  const validOtherOrgCases: { name: string; rows: unknown[] }[] = [
    {
      name: 'valid other KIS org first + matching row second',
      rows: [{ ...baseRow, brokerId: '00801', organization: '00951', orderType: null, fillAmount: 999 }, baseRow],
    },
    {
      name: 'matching row first + valid other KIS org second',
      rows: [baseRow, { ...baseRow, brokerId: '00801', organization: '00951', remaining: 2, fillAmount: 999 }],
    },
  ];
  const acceptedIds: { name: string; id: string }[] = [];
  for (const c of validOtherOrgCases) {
    const id = randomUUID();
    acceptedIds.push({ name: c.name, id });
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      id,
      JSON.stringify({
        requestId: id,
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 100,
        createdAt: '2026-11-16T01:00:00.000Z',
        tradeDate,
        status: 'filled',
        brokerId: '801',
        organization: '00950',
        filled: 2,
        remaining: 0,
        message: c.name,
      }),
    );
    db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      id,
      JSON.stringify({
        id: randomUUID(),
        requestId: id,
        at: '2026-11-16T02:00:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        evidence: { observedAt: '2026-11-16T02:00:00.000Z', tradeDate, orders: c.rows },
      }),
    );
  }

  // 2) 손상 기관번호('BROKEN', 빈 값, 공백, '00000', 숫자, null, 누락), 숫자형 주문번호 중복, 손상 orderType/remaining은 양방향 모두 모호 기각
  const { organization: _omitted, ...rowWithoutOrg } = baseRow;
  const corruptedDuplicateRows: { label: string; badRow: Record<string, unknown> }[] = [
    { label: 'organization="BROKEN"', badRow: { ...baseRow, brokerId: '00801', organization: 'BROKEN' } },
    { label: 'organization=""', badRow: { ...baseRow, brokerId: '00801', organization: '' } },
    { label: 'organization="   "', badRow: { ...baseRow, brokerId: '00801', organization: '   ' } },
    { label: 'organization="00000"', badRow: { ...baseRow, brokerId: '00801', organization: '00000' } },
    { label: 'organization=951 (number)', badRow: { ...baseRow, brokerId: '00801', organization: 951 } },
    { label: 'organization=null', badRow: { ...baseRow, brokerId: '00801', organization: null } },
    { label: 'organization omitted', badRow: { ...rowWithoutOrg, brokerId: '00801' } },
    { label: 'numeric brokerId=801 duplicate', badRow: { ...baseRow, brokerId: 801 } },
    { label: 'orderType=null', badRow: { ...baseRow, brokerId: '00801', orderType: null } },
    { label: 'orderType="STOP" invalid enum', badRow: { ...baseRow, brokerId: '00801', orderType: 'STOP' } },
    { label: 'contradicting remaining=1', badRow: { ...baseRow, brokerId: '00801', remaining: 1 } },
  ];

  const rejectedIds: { name: string; id: string }[] = [];
  for (const { label, badRow } of corruptedDuplicateRows) {
    for (const [dirLabel, rows] of [
      [`valid first + ${label} second`, [baseRow, badRow]],
      [`${label} first + valid second`, [badRow, baseRow]],
    ] as const) {
      const id = randomUUID();
      rejectedIds.push({ name: dirLabel, id });
      db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
        id,
        JSON.stringify({
          requestId: id,
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 100,
          createdAt: '2026-11-16T01:00:00.000Z',
          tradeDate,
          status: 'filled',
          brokerId: '801',
          organization: '950',
          filled: 2,
          remaining: 0,
          message: dirLabel,
        }),
      );
      db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
        randomUUID(),
        id,
        JSON.stringify({
          id: randomUUID(),
          requestId: id,
          at: '2026-11-16T02:00:00.000Z',
          actor: 'system',
          action: 'reconcile',
          before: 'accepted',
          after: 'filled',
          evidence: { observedAt: '2026-11-16T02:00:00.000Z', tradeDate, orders: rows },
        }),
      );
    }
  }

  // 3) 주문에 organization이 없는 구형 주문에서도 후보 행의 organization이 'BROKEN'이거나 유효하지 않은 orderType이면 기각
  for (const [name, orderExtra, candidateExtra] of [
    ['order without org + candidate org="BROKEN"', {}, { organization: 'BROKEN' }],
    ['single candidate invalid orderType="STOP"', {}, { orderType: 'STOP' }],
    ['corrupted order.orderType="STOP" matching candidate orderType="STOP"', { orderType: 'STOP' }, { orderType: 'STOP' }],
    ['corrupted order.orderType="limit" non-canonical', { orderType: 'limit' }, {}],
  ] as const) {
    const id = randomUUID();
    rejectedIds.push({ name, id });
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      id,
      JSON.stringify({
        requestId: id,
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 100,
        createdAt: '2026-11-16T01:00:00.000Z',
        tradeDate,
        status: 'filled',
        brokerId: '801',
        filled: 2,
        remaining: 0,
        message: name,
        ...orderExtra,
      }),
    );
    db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      id,
      JSON.stringify({
        id: randomUUID(),
        requestId: id,
        at: '2026-11-16T02:00:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        evidence: {
          observedAt: '2026-11-16T02:00:00.000Z',
          tradeDate,
          orders: [{ ...baseRow, ...candidateExtra }],
        },
      }),
    );
  }

  try {
    const byId = new Map(displayOrders(db).map(o => [o.requestId, o]));
    for (const { name, id } of acceptedIds) {
      const row = byId.get(id)!;
      assert.equal(row.fillAmount, 200, `Expected fillAmount 200 for: ${name}`);
      assert.equal(row.confirmedCancelQty, 0, `Expected confirmedCancelQty 0 for: ${name}`);
      assert.equal(row.executionObservedAt, '2026-11-16T02:00:00.000Z', `Expected executionObservedAt for: ${name}`);
    }
    for (const { name, id } of rejectedIds) {
      const row = byId.get(id)!;
      assert.equal(row.fillAmount, undefined, `Expected undefined fillAmount for: ${name}`);
      assert.equal(row.confirmedCancelQty, undefined, `Expected undefined confirmedCancelQty for: ${name}`);
      assert.equal(row.executionObservedAt, undefined, `Expected undefined executionObservedAt for: ${name}`);
    }
  } finally {
    db.close();
  }
});

test('mutation sensitivity: per-field evidence mismatch matrix, spoofed order body field stripping, and out-of-order timeline chronological sort', async () => {
  // 1) 근거 매칭 10개 개별 불일치 표 검증
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
  `);
  const tradeDate = '20261116';
  const baseOrder = {
    code: '005930',
    side: 'buy' as const,
    qty: 5,
    price: 100,
    createdAt: '2026-11-16T01:00:00.000Z',
    tradeDate,
    status: 'filled' as const,
    brokerId: '901',
    organization: '00950',
    filled: 5,
    remaining: 0,
    message: '기준 주문',
  };
  const baseCandidate = {
    brokerId: '901',
    organization: '950',
    date: tradeDate,
    code: '005930',
    name: '삼성전자',
    side: 'buy',
    qty: 5,
    price: 100,
    filled: 5,
    remaining: 0,
    cancelled: false,
    fillAmount: 500,
    confirmedCancelQty: 0,
  };

  const baselineId = randomUUID();
  db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(baselineId, JSON.stringify({ ...baseOrder, requestId: baselineId }));
  db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    randomUUID(),
    baselineId,
    JSON.stringify({
      id: randomUUID(),
      requestId: baselineId,
      at: '2026-11-16T02:00:00.000Z',
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      after: 'filled',
      evidence: { observedAt: '2026-11-16T02:00:00.000Z', tradeDate, orders: [baseCandidate] },
    }),
  );

  const mismatchMatrix: {
    label: string;
    orderPatch?: Record<string, unknown>;
    evidenceDate?: string;
    candidatePatch?: Record<string, unknown>;
  }[] = [
    { label: 'side mismatch', candidatePatch: { side: 'sell' } },
    { label: 'price mismatch', candidatePatch: { price: 101 } },
    { label: 'qty mismatch', candidatePatch: { qty: 6 } },
    { label: 'filled mismatch', candidatePatch: { filled: 4 } },
    { label: 'remaining mismatch', candidatePatch: { remaining: 1 } },
    { label: 'orderType limit vs candidate market', candidatePatch: { orderType: 'market' } },
    {
      label: 'orderType market vs candidate limit',
      orderPatch: { orderType: 'market', price: 0 },
      candidatePatch: { price: 0 },
    },
    { label: 'organization mismatch', candidatePatch: { organization: '951' } },
    { label: 'candidate tradeDate mismatch', candidatePatch: { date: '20261115' } },
    { label: 'candidate code mismatch', candidatePatch: { code: '000660' } },
    { label: 'evidence.tradeDate mismatch', evidenceDate: '20261115' },
  ];

  const mismatchIds: { label: string; id: string }[] = [];
  for (const m of mismatchMatrix) {
    const id = randomUUID();
    mismatchIds.push({ label: m.label, id });
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      id,
      JSON.stringify({ ...baseOrder, ...(m.orderPatch ?? {}), requestId: id }),
    );
    db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      id,
      JSON.stringify({
        id: randomUUID(),
        requestId: id,
        at: '2026-11-16T02:00:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        evidence: {
          observedAt: '2026-11-16T02:00:00.000Z',
          tradeDate: m.evidenceDate ?? tradeDate,
          orders: [{ ...baseCandidate, ...(m.candidatePatch ?? {}) }],
        },
      }),
    );
  }

  // 2) 주문 본문(paper_orders.body)에 직접 저장된 위조 표시 필드 제거 검증
  const spoofedId = randomUUID();
  db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    spoofedId,
    JSON.stringify({
      ...baseOrder,
      requestId: spoofedId,
      fillAmount: 999_999,
      confirmedCancelQty: 77,
      executionObservedAt: '2026-01-01T00:00:00.000Z',
      instrumentName: 'SPOOFED_INSTRUMENT_NAME',
      origin: 'strategy',
      lastMatchedAt: '2026-01-01T00:00:00.000Z',
    }),
  );

  try {
    const byId = new Map(displayOrders(db).map(o => [o.requestId, o]));
    assert.equal(byId.get(baselineId)?.fillAmount, 500);
    assert.equal(byId.get(baselineId)?.confirmedCancelQty, 0);
    assert.equal(byId.get(baselineId)?.executionObservedAt, '2026-11-16T02:00:00.000Z');

    for (const { label, id } of mismatchIds) {
      const row = byId.get(id)!;
      assert.equal(row.fillAmount, undefined, `Mismatch case must not adopt fillAmount: ${label}`);
      assert.equal(row.confirmedCancelQty, undefined, `Mismatch case must not adopt confirmedCancelQty: ${label}`);
      assert.equal(row.executionObservedAt, undefined, `Mismatch case must not adopt executionObservedAt: ${label}`);
    }

    const spoofed = byId.get(spoofedId)!;
    assert.equal(spoofed.fillAmount, undefined);
    assert.equal(spoofed.confirmedCancelQty, undefined);
    assert.equal(spoofed.executionObservedAt, undefined);
    assert.equal(spoofed.instrumentName, undefined);
    assert.equal(spoofed.origin, undefined);
    assert.equal(spoofed.lastMatchedAt, undefined);
  } finally {
    db.close();
  }

  // 3) 타임라인 비정렬 삽입(03:00Z → 01:00Z → 02:00Z) 시 시간순(오름차순) 정렬 반환 검증
  const dir = mkdtempSync(join(tmpdir(), 'orders-timeline-sort-'));
  const sortDbPath = join(dir, 'sort.sqlite');
  const store = new Store(sortDbPath);
  const shuffledReqId = randomUUID();
  store.close();

  const rawSortDb = new DatabaseSync(sortDbPath);
  for (const [id, at, action, before, after] of [
    ['aud-third', '2026-11-16T03:00:00.000Z', 'reconcile', 'accepted', 'filled'],
    ['aud-first', '2026-11-16T01:00:00.000Z', 'sending', null, 'sending'],
    ['aud-second', '2026-11-16T02:00:00.000Z', 'response', 'sending', 'accepted'],
  ] as const) {
    rawSortDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      id,
      shuffledReqId,
      JSON.stringify({ id, requestId: shuffledReqId, at, actor: 'system', action, before, after }),
    );
  }
  rawSortDb.close();

  const reopened = new Store(sortDbPath);
  const { url, close } = await startTestServer(reopened, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    const res = await fetch(`${url}/api/kis/audit?requestId=${shuffledReqId}&view=timeline`);
    assert.equal(res.status, 200);
    const parsed = auditTimelineResponseSchema.parse(await res.json());
    assert.equal(parsed.total, 3);
    assert.deepEqual(
      parsed.audit.map(a => a.id),
      ['aud-first', 'aud-second', 'aud-third'],
    );
    assert.deepEqual(
      parsed.audit.map(a => a.at),
      ['2026-11-16T01:00:00.000Z', '2026-11-16T02:00:00.000Z', '2026-11-16T03:00:00.000Z'],
    );
  } finally {
    await close();
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('archive 3-way sidecar policy: reads (-wal + -shm) opened/readPreparedRun/crashed-WAL-commit ledgers with 0 new sidecars while blocking lone -wal and hot -journal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const dir = mkdtempSync(join(tmpdir(), 'orders-3way-sidecar-'));
  const activePath = join(dir, 'workspace.sqlite');
  const store = new Store(activePath);
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => {
      throw new Error('unexpected KIS call');
    },
    0,
  );
  const sha256 = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

  // ① 정상 종료 후 기존 버전처럼 일반 readOnly로 1회 열람해 0B -wal + -shm이 공존하는 원장
  const roVisitedPath = join(dir, 'ro-visited.sqlite');
  const roSeed = new Store(roVisitedPath);
  const reqRoVisited = randomUUID();
  roSeed.savePaper({
    requestId: reqRoVisited,
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 70_000,
    createdAt: '2026-11-16T00:10:00.000Z',
    tradeDate: '20261116',
    status: 'accepted',
    filled: 0,
    remaining: 1,
    message: '일반 readOnly 열람 이력 원장',
  });
  roSeed.close();
  const priorRo = new DatabaseSync(roVisitedPath, { readOnly: true });
  priorRo.prepare('SELECT body FROM paper_orders').all();
  priorRo.close();
  assert.equal(existsSync(roVisitedPath + '-wal'), true);
  assert.equal(existsSync(roVisitedPath + '-shm'), true);
  const roVisitedDbHashBefore = sha256(roVisitedPath);
  const roVisitedWalHashBefore = sha256(roVisitedPath + '-wal');

  // ② saveTradingDraft + fixTradingDraft로 고정 후 readPreparedRun()을 실제 호출한 전용 원장(pinnedRuns)
  const savedPlan = saveTradingDraft(store, {
    expectedId: null,
    terms: {
      kind: 'once',
      code: '069500',
      date: '2026-11-16',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 100_000,
      allowExistingHolding: false,
      cancelProbe: false,
    },
  });
  const fixedPlan = fixTradingDraft(store, kis, { kind: 'once', expectedId: savedPlan.draft.id });
  const folderName = planStem('once', fixedPlan.draft.id);
  const runStem = planStem('once', fixedPlan.draft.runId!);
  const preparedManifestPath = join(dir, 'trading-runs', folderName, `${runStem}.json`);
  const preparedLedgerPath = join(dir, 'trading-runs', folderName, `${runStem}.sqlite`);
  // 전용 원장에 주문 1건 기록 후 닫고 readPreparedRun() 호출 → -wal + -shm 생성 상태 재현
  const prepStore = new Store(preparedLedgerPath);
  const reqPreparedRun = fixedPlan.draft.runId!;
  prepStore.savePaper({
    requestId: reqPreparedRun,
    code: '069500',
    side: 'buy',
    qty: 1,
    price: 35_000,
    createdAt: '2026-11-16T00:20:00.000Z',
    tradeDate: '20261116',
    status: 'accepted',
    filled: 0,
    remaining: 1,
    message: '고정 실행 원장 주문',
  });
  prepStore.close();
  const prepared = readPreparedRun(preparedManifestPath, 'once');
  assert.equal(prepared.path, preparedLedgerPath);
  assert.equal(existsSync(preparedLedgerPath + '-wal'), true);
  assert.equal(existsSync(preparedLedgerPath + '-shm'), true);
  const preparedDbHashBefore = sha256(preparedLedgerPath);
  const preparedWalHashBefore = sha256(preparedLedgerPath + '-wal');

  // ③ 체크포인트된 accepted가 WAL에서 filled로 커밋된 뒤 강제 종료(-wal + -shm 공존)된 원장
  // (hasWal 분기를 지우고 무조건 immutable=1로 열면 구형 accepted가 반환되어 즉시 검출됨!)
  const crashedSrcPath = join(dir, 'crashed-src.sqlite');
  const crashedSrcDb = new DatabaseSync(crashedSrcPath);
  crashedSrcDb.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);');
  const reqCrashedWal = randomUUID();
  crashedSrcDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    reqCrashedWal,
    JSON.stringify({
      requestId: reqCrashedWal,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 71_000,
      createdAt: '2026-11-16T00:30:00.000Z',
      tradeDate: '20261116',
      status: 'accepted',
      filled: 0,
      remaining: 1,
      message: '체크포인트된 구 상태',
    }),
  );
  crashedSrcDb.exec('PRAGMA wal_checkpoint(FULL);');
  crashedSrcDb.prepare('UPDATE paper_orders SET body=? WHERE request_id=?').run(
    JSON.stringify({
      requestId: reqCrashedWal,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 71_000,
      createdAt: '2026-11-16T00:30:00.000Z',
      tradeDate: '20261116',
      status: 'filled',
      brokerId: '911',
      filled: 1,
      remaining: 0,
      message: 'WAL 커밋된 최신 체결 상태',
    }),
    reqCrashedWal,
  );
  const crashedWalPath = join(dir, 'crashed-wal-pair.sqlite');
  copyFileSync(crashedSrcPath, crashedWalPath);
  copyFileSync(crashedSrcPath + '-wal', crashedWalPath + '-wal');
  copyFileSync(crashedSrcPath + '-shm', crashedWalPath + '-shm');
  crashedSrcDb.close();
  const crashedDbHashBefore = sha256(crashedWalPath);
  const crashedWalHashBefore = sha256(crashedWalPath + '-wal');

  // ④ -wal만 있고 -shm이 없는 단독 -wal 원장 → unavailable + -shm 신규 생성 0건
  const loneWalPath = join(dir, 'lone-wal.sqlite');
  copyFileSync(crashedWalPath, loneWalPath);
  copyFileSync(crashedWalPath + '-wal', loneWalPath + '-wal');
  assert.equal(existsSync(loneWalPath + '-shm'), false);

  // ⑤ DELETE 모드 hot -journal 원장 → unavailable + 미커밋 상태 비노출
  const hotJournalPath = join(dir, 'hot-journal.sqlite');
  const hotDb = new DatabaseSync(hotJournalPath);
  hotDb.exec('PRAGMA journal_mode = DELETE; CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);');
  hotDb.close();
  const reqHotUncommitted = randomUUID();
  writeFileSync(hotJournalPath + '-journal', Buffer.from(`UNCOMMITTED_${reqHotUncommitted}`));

  writeFileSync(
    activePath + '.history.json',
    JSON.stringify([
      { label: '기존 열람 원장', file: 'ro-visited.sqlite' },
      { label: '강제종료 WAL 원장', file: 'crashed-wal-pair.sqlite' },
      { label: '단독 WAL 원장', file: 'lone-wal.sqlite' },
      { label: '핫 저널 원장', file: 'hot-journal.sqlite' },
    ]),
  );

  try {
    const history = orderHistorySchema.parse(orderHistory(store));
    // ① 기존 열람 원장 + ② readPreparedRun 고정 원장 + ③ 강제종료 WAL 원장 = 3개 성공, ④·⑤ 2개 차단
    assert.equal(history.sourceCount, 3);
    assert.deepEqual(history.unavailable, ['단독 WAL 원장', '핫 저널 원장']);

    const byId = new Map(history.orders.map(o => [o.requestId, o]));
    assert.equal(byId.get(reqRoVisited)?.status, 'accepted');
    assert.equal(byId.get(reqPreparedRun)?.status, 'accepted');
    // ③ 반드시 WAL 최신 커밋 상태(filled, filled=1, remaining=0)를 읽어야 함
    assert.equal(byId.get(reqCrashedWal)?.status, 'filled');
    assert.equal(byId.get(reqCrashedWal)?.filled, 1);
    assert.equal(byId.get(reqCrashedWal)?.remaining, 0);
    assert.equal(byId.has(reqHotUncommitted), false);

    // DB·WAL 바이트 불변 및 새 sidecar 생성 0건 확인
    assert.equal(sha256(roVisitedPath), roVisitedDbHashBefore);
    assert.equal(sha256(roVisitedPath + '-wal'), roVisitedWalHashBefore);
    assert.equal(sha256(preparedLedgerPath), preparedDbHashBefore);
    assert.equal(sha256(preparedLedgerPath + '-wal'), preparedWalHashBefore);
    assert.equal(sha256(crashedWalPath), crashedDbHashBefore);
    assert.equal(sha256(crashedWalPath + '-wal'), crashedWalHashBefore);
    assert.equal(existsSync(loneWalPath + '-shm'), false);
    assert.equal(existsSync(hotJournalPath + '-shm'), false);
    assert.equal(existsSync(hotJournalPath + '-wal'), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-m2 (1): corrupted observedAt values are isolated in displayOrders and audit timeline while corrupt at fails closed with 500', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
  `);
  const tradeDate = '20261116';
  const recoveredId = randomUUID();
  const allCorruptId = randomUUID();

  for (const [id, bId] of [
    [recoveredId, '401'],
    [allCorruptId, '402'],
  ] as const) {
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      id,
      JSON.stringify({
        requestId: id,
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 100,
        createdAt: '2026-11-16T01:00:00.000Z',
        tradeDate,
        status: 'filled',
        brokerId: bId,
        organization: '950',
        filled: 2,
        remaining: 0,
        message: 'observedAt 손상 격리 검증',
      }),
    );
  }

  // 먼저 정상 과거 감사 삽입 (rowid 1)
  db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    randomUUID(),
    recoveredId,
    JSON.stringify({
      id: randomUUID(),
      requestId: recoveredId,
      at: '2026-11-16T01:30:00.000Z',
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      after: 'filled',
      evidence: {
        observedAt: '2026-11-16T01:30:00.000Z',
        tradeDate,
        orders: [
          {
            brokerId: '401',
            organization: '950',
            date: tradeDate,
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: 2,
            price: 100,
            filled: 2,
            remaining: 0,
            cancelled: false,
            fillAmount: 200,
            confirmedCancelQty: 0,
          },
        ],
      },
    }),
  );

  // 최신 rowid들에 손상 observedAt 5종 삽입 (비ISO·오프셋 누락·빈 문자열·null·숫자)
  const corruptObservedValues: unknown[] = [
    'not-a-timestamp',
    '2026-11-16T09:00:00',
    '',
    null,
    1763260000000,
  ];
  for (const [id, bId] of [
    [recoveredId, '401'],
    [allCorruptId, '402'],
  ] as const) {
    for (const badObservedAt of corruptObservedValues) {
      db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
        randomUUID(),
        id,
        JSON.stringify({
          id: randomUUID(),
          requestId: id,
          at: '2026-11-16T05:00:00.000Z',
          actor: 'system',
          action: 'reconcile',
          before: 'accepted',
          after: 'filled',
          evidence: {
            observedAt: badObservedAt,
            tradeDate,
            orders: [
              {
                brokerId: bId,
                organization: '950',
                date: tradeDate,
                code: '005930',
                name: '삼성전자',
                side: 'buy',
                qty: 2,
                price: 100,
                filled: 2,
                remaining: 0,
                cancelled: false,
                fillAmount: 999_999,
                confirmedCancelQty: 0,
              },
            ],
          },
        }),
      );
    }
  }

  try {
    const byId = new Map(displayOrders(db).map(o => [o.requestId, o]));
    // recoveredId는 손상된 최신 감사들을 모두 건너뛰고 정상 감사(01:30Z, 200원)만 채택해야 함
    const recovered = byId.get(recoveredId)!;
    assert.equal(recovered.lastMatchedAt, '2026-11-16T01:30:00.000Z');
    assert.equal(recovered.fillAmount, 200);
    assert.equal(recovered.confirmedCancelQty, 0);
    assert.equal(recovered.executionObservedAt, '2026-11-16T01:30:00.000Z');

    // allCorruptId는 손상 감사뿐이므로 예외 없이 모두 undefined 유지
    const allCorrupt = byId.get(allCorruptId)!;
    assert.equal(allCorrupt.lastMatchedAt, undefined);
    assert.equal(allCorrupt.fillAmount, undefined);
    assert.equal(allCorrupt.confirmedCancelQty, undefined);
    assert.equal(allCorrupt.executionObservedAt, undefined);
  } finally {
    db.close();
  }

  // HTTP /api/kis/audit?view=timeline: 손상 evidence.observedAt은 격리(생략)되고, 손상 at은 원문 비노출 500 반환
  const dir = mkdtempSync(join(tmpdir(), 'orders-corrupt-observed-at-'));
  const dbPath = join(dir, 'audit-obs.sqlite');
  const seed = new Store(dbPath);
  const badObsReqId = randomUUID();
  const badAtReqId = randomUUID();
  seed.close();

  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    'aud-bad-obs',
    badObsReqId,
    JSON.stringify({
      id: 'aud-bad-obs',
      requestId: badObsReqId,
      at: '2026-11-16T02:00:00.000Z',
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      after: 'filled',
      evidence: { observedAt: '2026-11-16T02:00:00', tradeDate },
    }),
  );
  rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    'aud-bad-at',
    badAtReqId,
    JSON.stringify({
      id: 'aud-bad-at',
      requestId: badAtReqId,
      at: 'CANARY_BROKEN_AT_TOKEN',
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      after: 'filled',
    }),
  );
  rawDb.close();

  const store = new Store(dbPath);
  const server = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    const okRes = await fetch(`${server.url}/api/kis/audit?requestId=${badObsReqId}&view=timeline`);
    assert.equal(okRes.status, 200);
    const timeline = auditTimelineResponseSchema.parse(await okRes.json());
    assert.equal(timeline.total, 1);
    assert.equal(timeline.audit[0].observedAt, undefined);
    assert.equal(timeline.audit[0].tradeDate, tradeDate);

    const errRes = await fetch(`${server.url}/api/kis/audit?requestId=${badAtReqId}&view=timeline`);
    assert.equal(errRes.status, 500);
    const errText = await errRes.text();
    assert.equal(errText.includes('CANARY_BROKEN_AT_TOKEN'), false);
  } finally {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-m2 (2): GET /api/kis/ledger passes raw store.paperOrders() with organization="BROKEN" to paper.cancellation while sanitizing display output', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const dir = mkdtempSync(join(tmpdir(), 'orders-broken-org-cancel-'));
  const dbPath = join(dir, 'ledger.sqlite');
  const store = new Store(dbPath);
  const tradeDate = '20261116';
  const brokenOrgApprovedId = randomUUID();
  const kis = new KisClient(
    { key: 'fixture-key', secret: 'fixture-secret', account: '12345678', product: '01' },
    async () => {
      throw new Error('unexpected KIS network I/O');
    },
    0,
  );
  const approval = {
    date: '2026-11-16',
    requestId: brokenOrgApprovedId,
    ledgerPath: dbPath,
    accountFingerprint: kis.accountFingerprint(),
    cancelProbe: true as const,
    code: '005930' as const,
    maxQty: 2,
    maxAmount: 100_000,
  };

  // 승인 원주문 자체에 organization: 'BROKEN'을 저장해 displayPaperOrders()가 정제(생략)하더라도
  // paper.cancellation(store.paperOrders())에는 원본 행이 전달되어 취소 후보가 보존되는지 검증한다.
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
    brokenOrgApprovedId,
    JSON.stringify({
      requestId: brokenOrgApprovedId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 50_000,
      createdAt: '2026-11-16T01:00:30.000Z',
      tradeDate,
      status: 'partial',
      brokerId: '701',
      organization: 'BROKEN',
      filled: 1,
      remaining: 1,
      message: '손상 기관번호 승인 원주문',
    }),
  );
  rawDb.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
    randomUUID(),
    brokenOrgApprovedId,
    JSON.stringify({
      id: randomUUID(),
      requestId: brokenOrgApprovedId,
      at: '2026-11-16T01:00:45.000Z',
      actor: 'system',
      action: 'reconcile',
      before: 'accepted',
      after: 'partial',
      evidence: {
        observedAt: '2026-11-16T01:00:45.000Z',
        tradeDate,
        orders: [
          {
            brokerId: '701',
            organization: '950',
            date: tradeDate,
            code: '005930',
            name: '삼성전자',
            side: 'buy',
            qty: 2,
            price: 50_000,
            filled: 1,
            remaining: 1,
            cancelled: false,
            fillAmount: 49_900,
          },
        ],
      },
    }),
  );
  rawDb.close();

  const server = await startTestServer(store, kis, approval);
  try {
    const res = await fetch(`${server.url}/api/kis/ledger`);
    assert.equal(res.status, 200);
    const body = await res.json();

    // paper.cancellation()이 displayPaperOrders()가 아닌 원본 store.paperOrders()를 받아야만 candidate가 유지된다.
    const cancellation = paperCancellationSchema.parse(body.cancellation);
    assert.equal(cancellation.candidate?.requestId, brokenOrgApprovedId);

    // 반대로 display 응답 주문에서는 손상된 'BROKEN' 기관번호가 제거되고 체결 보강도 생략된다.
    const rawOrder = (body.orders as Record<string, unknown>[]).find(
      o => o.requestId === brokenOrgApprovedId,
    );
    assert.ok(rawOrder);
    assert.equal(rawOrder.brokerId, '701');
    assert.equal(rawOrder.organization, undefined);
    assert.equal(rawOrder.fillAmount, undefined);
    assert.equal(rawOrder.executionObservedAt, undefined);
    assert.equal(rawOrder.lastMatchedAt, '2026-11-16T01:00:45.000Z');

    const parsed = paperLedgerSchema.parse(body);
    assert.equal(parsed.orders.length, 1);
    assert.equal(parsed.orders[0].fillAmount, undefined);
  } finally {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-m2 (3): lastMatchedAt scans 3+ non-monotonic audits after execution resolution and compares with paper_order_checks', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE paper_order_checks (request_id TEXT PRIMARY KEY, observed_at TEXT NOT NULL);
  `);
  const tradeDate = '20261116';
  const partial4Id = randomUUID();
  const unknown4Id = randomUUID();
  const checkedOlderId = randomUUID();
  const checkedNewerId = randomUUID();

  const specs = [
    { id: partial4Id, brokerId: '601', status: 'partial' as const, filled: 2, remaining: 2, checkAt: null },
    { id: unknown4Id, brokerId: '602', status: 'unknown' as const, filled: 1, remaining: 3, checkAt: null },
    { id: checkedOlderId, brokerId: '603', status: 'partial' as const, filled: 2, remaining: 2, checkAt: '2026-11-16T06:00:00.000Z' },
    { id: checkedNewerId, brokerId: '604', status: 'partial' as const, filled: 2, remaining: 2, checkAt: '2026-11-16T09:30:00.000Z' },
  ];

  for (const s of specs) {
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      s.id,
      JSON.stringify({
        requestId: s.id,
        code: '005930',
        side: 'buy',
        qty: 4,
        price: 100,
        createdAt: '2026-11-16T01:00:00.000Z',
        tradeDate,
        status: s.status,
        brokerId: s.brokerId,
        organization: '950',
        filled: s.filled,
        remaining: s.remaining,
        message: '3건 이상 감사 최댓값 검증',
      }),
    );
    if (s.checkAt) {
      db.prepare('INSERT INTO paper_order_checks VALUES (?,?)').run(s.id, s.checkAt);
    }

    // 4건의 감사를 비단조 순서로 삽입: rowid 1(02:00Z) → rowid 2(08:45Z, 최댓값!) → rowid 3(04:30Z) → rowid 4(최신, 03:15Z, fillAmount=198)
    const auditEntries = [
      { ts: '2026-11-16T02:00:00.000Z', fillAmount: 150 },
      { ts: '2026-11-16T08:45:00.000Z', fillAmount: 250 },
      { ts: '2026-11-16T04:30:00.000Z', fillAmount: 220 },
      { ts: '2026-11-16T03:15:00.000Z', fillAmount: 198 },
    ];
    for (const entry of auditEntries) {
      db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
        randomUUID(),
        s.id,
        JSON.stringify({
          id: randomUUID(),
          requestId: s.id,
          at: entry.ts,
          actor: 'system',
          action: 'reconcile',
          before: 'accepted',
          after: 'partial',
          evidence: {
            observedAt: entry.ts,
            tradeDate,
            orders: [
              {
                brokerId: s.brokerId,
                organization: '950',
                date: tradeDate,
                code: '005930',
                name: '삼성전자',
                side: 'buy',
                qty: 4,
                price: 100,
                filled: s.filled,
                remaining: s.remaining,
                cancelled: false,
                fillAmount: entry.fillAmount,
              },
            ],
          },
        }),
      );
    }
  }

  try {
    const byId = new Map(displayOrders(db).map(o => [o.requestId, o]));

    // 최신 rowid(4번, 03:15Z)에서 체결 근거를 확정한 뒤에도 3·2·1번 감사를 끝까지 스캔해 최댓값 08:45Z를 찾아야 함
    const rPartial = byId.get(partial4Id)!;
    assert.equal(rPartial.lastMatchedAt, '2026-11-16T08:45:00.000Z');
    assert.equal(rPartial.fillAmount, 198);
    assert.equal(rPartial.executionObservedAt, '2026-11-16T03:15:00.000Z');

    const rUnknown = byId.get(unknown4Id)!;
    assert.equal(rUnknown.lastMatchedAt, '2026-11-16T08:45:00.000Z');
    assert.equal(rUnknown.fillAmount, undefined);

    // paper_order_checks(06:00Z)보다 감사 최댓값(08:45Z)이 크면 08:45Z 유지
    assert.equal(byId.get(checkedOlderId)?.lastMatchedAt, '2026-11-16T08:45:00.000Z');
    // paper_order_checks(09:30Z)가 감사 최댓값(08:45Z)보다 크면 09:30Z 채택
    assert.equal(byId.get(checkedNewerId)?.lastMatchedAt, '2026-11-16T09:30:00.000Z');
  } finally {
    db.close();
  }
});

test('R3-m2 (4): KIS organization 5-digit and brokerId 10-digit exact boundary limits on orders and evidence candidates', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
  `);
  const tradeDate = '20261116';

  const insertCase = (
    orderPatch: Record<string, unknown>,
    evidenceRows: Record<string, unknown>[],
  ): string => {
    const id = randomUUID();
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      id,
      JSON.stringify({
        requestId: id,
        code: '005930',
        side: 'buy',
        qty: 2,
        price: 100,
        createdAt: '2026-11-16T01:00:00.000Z',
        tradeDate,
        status: 'filled',
        brokerId: '1',
        organization: '1',
        filled: 2,
        remaining: 0,
        message: '경계 자릿수 검증',
        ...orderPatch,
      }),
    );
    db.prepare('INSERT INTO paper_audit VALUES (?,?,?)').run(
      randomUUID(),
      id,
      JSON.stringify({
        id: randomUUID(),
        requestId: id,
        at: '2026-11-16T02:00:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        evidence: { observedAt: '2026-11-16T02:00:00.000Z', tradeDate, orders: evidenceRows },
      }),
    );
    return id;
  };

  const makeRow = (patch: Record<string, unknown> = {}) => ({
    brokerId: '1',
    organization: '1',
    date: tradeDate,
    code: '005930',
    name: '삼성전자',
    side: 'buy',
    qty: 2,
    price: 100,
    filled: 2,
    remaining: 0,
    cancelled: false,
    fillAmount: 200,
    confirmedCancelQty: 0,
    ...patch,
  });

  // 1) 허용 최대 경계: 주문번호 10자리('9999999999', '0000000001') · 기관번호 5자리('99999', '00001') 및 유효 타 기관 5자리('99998') 제외
  const maxValidId = insertCase(
    { brokerId: '9999999999', organization: '99999' },
    [
      makeRow({ brokerId: '9999999999', organization: '99998', fillAmount: 999 }),
      makeRow({ brokerId: '9999999999', organization: '99999', fillAmount: 200 }),
    ],
  );
  const leadingZeroMaxValidId = insertCase(
    { brokerId: '0000000001', organization: '00001' },
    [makeRow({ brokerId: '1', organization: '1', fillAmount: 200 })],
  );

  // 2) 주문 자체의 초과 자릿수·0 경계 거부 (표시 객체에서 해당 손상 필드 생략 + 보강 생략)
  const broker11DigitsId = insertCase(
    { brokerId: '10000000000', organization: '99999' },
    [makeRow({ brokerId: '10000000000', organization: '99999' })],
  );
  const broker11LeadingZeroId = insertCase(
    { brokerId: '00000000001', organization: '99999' },
    [makeRow({ brokerId: '1', organization: '99999' })],
  );
  const broker10ZerosId = insertCase(
    { brokerId: '0000000000', organization: '99999' },
    [makeRow({ brokerId: '0000000000', organization: '99999' })],
  );
  const org6DigitsId = insertCase(
    { brokerId: '9999999999', organization: '100000' },
    [makeRow({ brokerId: '9999999999', organization: '100000' })],
  );
  const org6LeadingZeroId = insertCase(
    { brokerId: '9999999999', organization: '000001' },
    [makeRow({ brokerId: '9999999999', organization: '1' })],
  );

  // 3) 근거 후보 행의 11자리 주문번호 및 6자리 기관번호 중복(양방향) 엄격 거부
  const candBroker11Id = insertCase(
    { brokerId: '1', organization: '99999' },
    [makeRow({ brokerId: '00000000001', organization: '99999' })],
  );
  const candOrg6FirstId = insertCase(
    { brokerId: '9999999999', organization: '99999' },
    [
      makeRow({ brokerId: '9999999999', organization: '100000', fillAmount: 999 }),
      makeRow({ brokerId: '9999999999', organization: '99999', fillAmount: 200 }),
    ],
  );
  const candOrg6SecondId = insertCase(
    { brokerId: '9999999999', organization: '99999' },
    [
      makeRow({ brokerId: '9999999999', organization: '99999', fillAmount: 200 }),
      makeRow({ brokerId: '9999999999', organization: '000001', fillAmount: 999 }),
    ],
  );

  try {
    const byId = new Map(displayOrders(db).map(o => [o.requestId, o]));

    assert.equal(byId.get(maxValidId)?.brokerId, '9999999999');
    assert.equal(byId.get(maxValidId)?.organization, '99999');
    assert.equal(byId.get(maxValidId)?.fillAmount, 200);

    assert.equal(byId.get(leadingZeroMaxValidId)?.brokerId, '0000000001');
    assert.equal(byId.get(leadingZeroMaxValidId)?.organization, '00001');
    assert.equal(byId.get(leadingZeroMaxValidId)?.fillAmount, 200);

    for (const badBrokerId of [broker11DigitsId, broker11LeadingZeroId, broker10ZerosId]) {
      const row = byId.get(badBrokerId)!;
      assert.equal(row.brokerId, undefined);
      assert.equal(row.organization, '99999');
      assert.equal(row.fillAmount, undefined);
      assert.equal(row.executionObservedAt, undefined);
    }

    for (const badOrgId of [org6DigitsId, org6LeadingZeroId]) {
      const row = byId.get(badOrgId)!;
      assert.equal(row.brokerId, '9999999999');
      assert.equal(row.organization, undefined);
      assert.equal(row.fillAmount, undefined);
      assert.equal(row.executionObservedAt, undefined);
    }

    for (const badCandId of [candBroker11Id, candOrg6FirstId, candOrg6SecondId]) {
      const row = byId.get(badCandId)!;
      assert.equal(row.fillAmount, undefined);
      assert.equal(row.confirmedCancelQty, undefined);
      assert.equal(row.executionObservedAt, undefined);
    }
  } finally {
    db.close();
  }
});

test('R3-m2 (5): archive sidecar lstatSync non-ENOENT error (ENAMETOOLONG on -journal) fails closed into unavailable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orders-lstat-non-enoent-'));
  const activePath = join(dir, 'workspace.sqlite');
  const store = new Store(activePath);

  // 파일명 247바이트 + '-journal'(8바이트) = 255바이트(<= NAME_MAX) → ENOENT 정상 대조군
  const validName = `${'p'.repeat(240)}.sqlite`;
  // 파일명 248바이트(statSync 통과) + '-wal'(4바이트)=252(ENOENT) + '-journal'(8바이트)=256(> NAME_MAX → ENAMETOOLONG!)
  const failClosedName = `${'f'.repeat(241)}.sqlite`;
  assert.equal(Buffer.byteLength(validName), 247);
  assert.equal(Buffer.byteLength(failClosedName), 248);

  const validPath = join(dir, validName);
  const failClosedPath = join(dir, failClosedName);
  const validReqId = randomUUID();
  const failReqId = randomUUID();

  for (const [archivePath, reqId, stem] of [
    [validPath, validReqId, 'seed-valid.sqlite'],
    [failClosedPath, failReqId, 'seed-fail.sqlite'],
  ] as const) {
    // 짧은 파일명으로 SQLite 생성·종료 후 사본을 복사해 248B 파일명의 쓰기 저널 생성 한계와 분리한다.
    const seedPath = join(dir, stem);
    const db = new DatabaseSync(seedPath);
    db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);');
    db.prepare('INSERT INTO paper_orders VALUES (?,?)').run(
      reqId,
      JSON.stringify({
        requestId: reqId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        createdAt: '2026-11-16T01:00:00.000Z',
        tradeDate: '20261116',
        status: 'accepted',
        filled: 0,
        remaining: 1,
        message: 'sidecar lstat 오류 경계 검증',
      }),
    );
    db.close();
    copyFileSync(seedPath, archivePath);
  }

  // 실제 파일시스템에서 -journal lstatSync가 ENOENT가 아닌 ENAMETOOLONG을 발생시킴을 사전 확인
  let nonEnoentCode: string | undefined;
  try {
    lstatSync(`${failClosedPath}-journal`);
  } catch (err) {
    nonEnoentCode = (err as NodeJS.ErrnoException).code;
  }
  assert.equal(nonEnoentCode, 'ENAMETOOLONG');

  // 248B 파일 자체는 immutable=1로 정상 열람 가능한 유효 SQLite임을 확인(즉, hasSidecarFile의 fail-closed만으로 차단됨을 증명)
  const directCheckUrl = pathToFileURL(failClosedPath);
  directCheckUrl.search = '?immutable=1';
  const directDb = new DatabaseSync(directCheckUrl.href, { readOnly: true });
  try {
    assert.equal(displayOrders(directDb).some(o => o.requestId === failReqId), true);
  } finally {
    directDb.close();
  }

  writeFileSync(
    activePath + '.history.json',
    JSON.stringify([
      { label: '정상 247B 아카이브', file: validName },
      { label: 'ENAMETOOLONG 248B 아카이브', file: failClosedName },
    ]),
  );

  try {
    const history = orderHistorySchema.parse(orderHistory(store));
    assert.equal(history.sourceCount, 1);
    assert.deepEqual(history.unavailable, ['ENAMETOOLONG 248B 아카이브']);
    assert.equal(history.orders.some(o => o.requestId === validReqId), true);
    assert.equal(history.orders.some(o => o.requestId === failReqId), false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#470 Nit #2: store and order-history enforce unified strategy > autopilot origin priority when both coexist', () => {
  const store = new Store(':memory:');
  try {
    const reqId = '11111111-1111-4111-8111-111111111111';
    store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: '2026-12-15T00:10:00.000Z',
      tradeDate: '20261215',
      status: 'filled',
      brokerId: '00003001',
      organization: '06010',
      filled: 1,
      remaining: 0,
      fillAmount: 70_000,
      signalSource: 'autopilot',
      strategy: { id: 'strat-dual', revision: 2, event: 'signal', signal: 'buy' },
      message: '체결',
    });

    // store.ts 귀속 판정: strategy 메타와 signalSource='autopilot'이 공존해도 'strategy'로 통일
    store.reconcileBrokerExecutionInTx({
      accountFingerprint: 'acc-test-1',
      local: store.paperOrders()[0],
      row: {
        brokerId: '00003001',
        organization: '06010',
        date: '20261215',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 1,
        price: 70_000,
        filled: 1,
        remaining: 0,
        cancelled: false,
        fillAmount: 70_000,
      },
      observedAt: '2026-12-15T00:11:00.000Z',
    });

    const execs = store.listBrokerExecutions('acc-test-1');
    assert.equal(execs.length, 1);
    assert.equal(execs[0].signalSource, 'strategy');

    // order-history.ts displayOrders 판정: strategy 우선
    const displayed = store.displayPaperOrders();
    const target = displayed.find(o => o.requestId === reqId);
    assert.ok(target);
    assert.equal(target.origin, 'strategy');
  } finally {
    store.close();
  }
});
