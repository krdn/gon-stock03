import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { KisClient, koreaDate } from '../server/kis.ts';
import { paperOrderInput, orderInput, paperLedgerSchema } from '../shared/contracts.ts';
import { PaperBroker, paperApprovalSchema, preparedApprovalSchema, type PaperApproval } from '../server/paper.ts';
import { onceTerms, type TradingTerms } from '../shared/trading-plan.ts';
import { approvalBinding, defaultOncePolicy, defaultStrategyPolicy, oncePolicy } from '../shared/trading-policy.ts';
import { strategyContractSchema, type StrategyContract } from '../server/strategy-contract.ts';
import { activeTerms, fixTradingDraft, readPreparedRun, saveTradingDraft } from '../server/trading-plans.ts';
import { Store } from '../server/store.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startTestServer } from './test-server.ts';

function fixture(mode: 'success' | 'timeout' | 'reject' | 'unauthorized' | 'error-code-only', spacing = 0, approval?: { date: string; requestId: string; cancelProbe?: true; code?: '069500' | '005930'; maxQty?: number; maxAmount?: number; allowExistingHolding?: true; orderType?: 'market' }, ledger = ':memory:') {
  let submits = 0;
  const response = { cancelMode: 'success', cash: '10000000', totalEquity: '10000000', nonCreditCash: '10000000', nonCreditQty: '100', quoteFields: {} as Record<string, string | undefined>, positions: [] as Record<string, string>[], price: '70000', lower: '49000', upper: '91000', tick: '100', rows: [] as Record<string, string>[], before: async (_path: string) => {}, receipt: { rt_cd: '0', output: { ODNO: '001', KRX_FWDG_ORD_ORGNO: '12345' } } as unknown };
  const requests: { url: URL; init: RequestInit | undefined; startedAt: number }[] = [];
  const transport: typeof fetch = async (url, init) => {
    requests.push({ url: new URL(String(url)), init, startedAt: performance.now() });
    const path = new URL(String(url)).pathname;
    await response.before(path);
    if (path.endsWith('/tokenP')) return Response.json({ access_token: 'test-token', expires_in: 86400 });
    if (path.endsWith('/inquire-balance')) return Response.json({ rt_cd: '0', output1: response.positions, output2: [{ dnca_tot_amt: response.cash, tot_evlu_amt: response.totalEquity }] });
    if (path.endsWith('/inquire-price')) return Response.json({ rt_cd: '0', output: { stck_prpr: response.price, prdy_ctrt: '1.0', stck_mxpr: response.upper, stck_llam: response.lower, aspr_unit: response.tick, temp_stop_yn: 'N', ...response.quoteFields } });
    if (path.endsWith('/inquire-psbl-order')) return Response.json({ rt_cd: '0', output: { nrcvb_buy_qty: response.nonCreditQty, nrcvb_buy_amt: response.nonCreditCash, ord_psbl_cash: '10000000' } });
    if (path.endsWith('/inquire-daily-ccld')) return Response.json({ rt_cd: '0', output1: response.rows.filter(row => row.ord_dt === new URL(String(url)).searchParams.get('INQR_STRT_DT')) });
    if (path.endsWith('/order-rvsecncl')) {
      if (response.cancelMode === 'timeout') throw new Error('secret transport error');
      if (response.cancelMode === 'unauthorized') return new Response('secret upstream', { status: 401 });
      if (response.cancelMode === 'error-code-only') return Response.json({ error_code: 'EGW00103', error_description: 'secret upstream' });
      if (response.cancelMode === 'reject') return Response.json({ rt_cd: '1', msg_cd: 'CANCEL_REJECT', msg1: 'secret upstream' });
      if (response.cancelMode === 'malformed') return Response.json({ rt_cd: '0' });
      return Response.json({ rt_cd: '0', output: { ODNO: '002', KRX_FWDG_ORD_ORGNO: '12345' } });
    }
    if (path.endsWith('/order-cash')) {
      submits += 1;
      if (mode === 'unauthorized') return new Response('fixture-secret', { status: 401 });
      if (mode === 'timeout') throw new Error('network timeout after broker accepted');
      if (mode === 'reject') return Response.json({ rt_cd: '1', msg_cd: 'TEST_REJECT', msg1: 'secret upstream text' });
      if (mode === 'error-code-only') return Response.json({ error_code: 'EGW00103', error_description: 'secret upstream text' });
      return Response.json(response.receipt);
    }
    assert.fail(`unexpected endpoint: ${path}`);
  };
  const store = new Store(ledger);
  const client = new KisClient({ key: 'key', secret: 'secret', account: '00000000', product: '01' }, transport, spacing);
  return { store, client, broker: new PaperBroker(store, client, approval), count: () => submits, response, requests };
}
const input = () => ({ code: '005930', side: 'buy' as const, qty: 1, price: 70000, requestId: randomUUID() });
const brokerRow = (overrides: Record<string, string> = {}) => ({ odno: '0000000001', ord_dt: koreaDate(), pdno: '005930', prdt_name: '삼성전자', sll_buy_dvsn_cd: '02', ord_qty: '1', ord_unpr: '70000', tot_ccld_qty: '0', rmn_qty: '1', cncl_yn: 'N', ord_gno_brno: '12345', ...overrides });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
// 미공지 특수 개장일(2027-01-04 · 2027-11-18) 및 2028+ 달력 만료일에도 일반 수동 주문 테스트가 결정론적으로 동작하도록 고정한다.
const REGULAR_TRADING_NOW = new Date('2026-11-16T10:01:00+09:00');
function pinRegularTradingDate(t: TestContext): void {
  t.mock.timers.enable({ apis: ['Date'], now: REGULAR_TRADING_NOW });
  t.after(() => t.mock.timers.reset());
}

test('risk order snapshot requires complete REST evidence and is invalidated by failure, submission and restart', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success');
  try {
    assert.equal(f.broker.riskSnapshot().orders, null);
    assert.equal(f.broker.riskSnapshot().baselineEquity, null);
    assert.equal(f.requests.length, 0);
    f.response.rows = [brokerRow({ ord_qty: '3', rmn_qty: '2', tot_ccld_qty: '1' })];
    await f.broker.refresh();
    assert.deepEqual(f.broker.riskSnapshot().orders?.rows, [{ code: '005930', side: 'buy', price: 70000, remaining: 2, cancelled: false, qty: 3, filled: 1 }]);
    const requestCount = f.requests.length; f.broker.riskSnapshot(); assert.equal(f.requests.length, requestCount);
    f.response.before = async path => { if (path.endsWith('/inquire-daily-ccld')) throw new Error('fixture failure'); };
    await assert.rejects(f.broker.refresh(), /KIS 모의 서버 통신 실패/);
    assert.equal(f.broker.riskSnapshot().orders, null);
    f.response.before = async () => {}; f.response.rows = [];
    await f.broker.submit(input());
    assert.equal(f.broker.riskSnapshot().orders, null);
    assert.equal(f.broker.riskSnapshot().baselineEquity, 10000000);
    assert.equal(new PaperBroker(f.store, f.client).riskSnapshot().orders, null);
  } finally { f.store.close(); }
});

test('external refresh waits for the complete submit preflight without internal refresh deadlock', { timeout: 3000 }, async t => {
  pinRegularTradingDate(t);
  const f = fixture('success', 20);
  const quoteEntered = deferred(), releaseQuote = deferred();
  f.response.before = async path => { if (path.endsWith('/inquire-price')) { quoteEntered.resolve(); await releaseQuote.promise; } };
  try {
    const submission = f.broker.submit(input()); await quoteEntered.promise;
    const refresh = f.broker.refresh(); releaseQuote.resolve();
    await Promise.all([submission, refresh]);
    const paths = f.requests.map(r => r.url.pathname.split('/').at(-1));
    const post = paths.indexOf('order-cash');
    assert.ok(paths.lastIndexOf('inquire-daily-ccld') > post, `external refresh interleaved: ${paths.join(',')}`);
    assert.equal(f.count(), 1);
    for (let i = 1; i < f.requests.length; i++) assert.ok(f.requests[i].startedAt - f.requests[i - 1].startedAt >= 20, 'submit/refresh transport spacing');
  } finally { releaseQuote.resolve(); f.store.close(); }
});

test('paced unknown recovery preserves request spacing and never resends the order', async t => {
  pinRegularTradingDate(t);
  const f = fixture('timeout', 20);
  try {
    const order = input();
    assert.equal((await f.broker.submit(order)).status, 'unknown');
    assert.equal((await f.broker.submit(order)).status, 'unknown');
    f.response.rows = [brokerRow()];
    const preview = await f.broker.inspectRecovery(order.requestId);
    const confirm = { id: order.requestId, evidenceId: preview.evidenceId, brokerId: '001', organization: '12345', confirmed: true as const };
    f.response.rows = [brokerRow({ tot_ccld_qty: '1', rmn_qty: '0' })];
    const recovered = await Promise.all([f.broker.confirmRecovery(confirm), f.broker.confirmRecovery(confirm)]);
    assert.deepEqual(recovered.map(row => row.status), ['filled', 'filled']);
    assert.equal(f.count(), 1);
    assert.equal(f.store.paperAudit(order.requestId).filter(row => row.action === 'recovery-confirm').length, 1);
    const matchedAt = f.store.displayPaperOrders()[0].lastMatchedAt;
    assert.ok(matchedAt);
    assert.equal(matchedAt, f.store.paperAudit(order.requestId).at(-1)?.evidence?.observedAt);
    for (let i = 1; i < f.requests.length; i++) assert.ok(f.requests[i].startedAt - f.requests[i - 1].startedAt >= 20, 'recovery transport spacing');
  } finally { f.store.close(); }
});

test('a receipt without success code or a valid broker identity stays unknown and is never resent', async t => {
  pinRegularTradingDate(t);
  for (const receipt of [{ output: { ODNO: '001', KRX_FWDG_ORD_ORGNO: '12345' } }, { rt_cd: '0', output: { ODNO: '0', KRX_FWDG_ORD_ORGNO: '12345' } }, { rt_cd: '0', output: { ODNO: 'fixture-secret', KRX_FWDG_ORD_ORGNO: '12345' } }]) {
    const f = fixture('success'); try {
      f.response.receipt = receipt; const order = input();
      assert.equal((await f.broker.submit(order)).status, 'unknown');
      assert.equal((await f.broker.submit(order)).status, 'unknown'); assert.equal(f.count(), 1);
    } finally { f.store.close(); }
  }
});

test('non-credit buying power uses the documented quantity query and lower available cash', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    f.response.nonCreditCash = '60000';
    await assert.rejects(f.broker.submit(input()), /미수 없는/); assert.equal(f.count(), 0);
    const query = f.requests.find(row => row.url.pathname.endsWith('/inquire-psbl-order'))!.url.searchParams;
    assert.equal(query.get('ORD_DVSN'), '01'); assert.equal(query.get('CMA_EVLU_AMT_ICLD_YN'), 'N'); assert.equal(query.get('OVRS_ICLD_YN'), 'N');
  } finally { f.store.close(); }
});

test('partial fills and contradictory cancellation snapshots cannot regress confirmed fills', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    await f.broker.submit({ ...input(), qty: 3 });
    f.response.rows = [brokerRow({ ord_qty: '3', tot_ccld_qty: '1', rmn_qty: '2' })];
    assert.equal((await f.broker.refresh()).orders[0].status, 'partial');
    f.response.rows = [brokerRow({ ord_qty: '3', rmn_qty: '3' })];
    let order = (await f.broker.refresh()).orders[0]; assert.equal(order.status, 'unknown'); assert.equal(order.filled, 1);
    f.response.rows = [brokerRow({ ord_qty: '3', tot_ccld_qty: '1', rmn_qty: '2', cncl_yn: 'Y' })];
    assert.equal((await f.broker.refresh()).orders[0].status, 'unknown');
    f.response.rows = [brokerRow({ ord_qty: '3', tot_ccld_qty: '2', rmn_qty: '0', cncl_yn: 'Y' })];
    order = (await f.broker.refresh()).orders[0]; assert.equal(order.status, 'cancelled'); assert.equal(order.filled, 2); assert.equal(f.count(), 1);
    const audited = f.store.paperAudit(order.requestId).filter(row => row.action === 'reconcile');
    assert.deepEqual(audited.map(row => row.after), ['partial', 'unknown', 'cancelled']);
  } finally { f.store.close(); }
});

test('reconciliation rejects a reused broker ID with different price or organization', async t => {
  pinRegularTradingDate(t);
  for (const mismatch of [{ ord_unpr: '70100' }, { ord_gno_brno: '54321' }] as Record<string, string>[]) {
    const f = fixture('success'); try {
      await f.broker.submit(input()); f.response.rows = [brokerRow(mismatch)];
      assert.equal((await f.broker.refresh()).orders[0].status, 'unknown');
      await assert.rejects(f.broker.submit(input()), /불명/); assert.equal(f.count(), 1);
    } finally { f.store.close(); }
  }
});

test('impossible fill quantities and duplicate broker rows cannot release an unknown order', async t => {
  pinRegularTradingDate(t);
  // 1) 수량 초과(tot_ccld_qty > ord_qty) 및 0/소수/음수 수량 오염 행은 전체 조회를 죽이지 않고 quantityInconsistent=true로 격리하며 unknown 해제 금지
  for (const rowOverride of [{ tot_ccld_qty: '2', rmn_qty: '0' }, { ord_qty: '0' }, { tot_ccld_qty: '1.5' }, { rmn_qty: '-1' }] as Record<string, string>[]) {
    const f = fixture('success'); try {
      const order = await f.broker.submit(input()); f.store.savePaper({ ...order, status: 'unknown' });
      f.response.rows = [brokerRow(rowOverride)];
      const refreshed = await f.broker.refresh();
      assert.equal(refreshed.brokerOrders[0].quantityInconsistent, true);
      assert.equal(f.store.paperOrders()[0].status, 'unknown');
    } finally { f.store.close(); }
  }
  // 2) 행 식별 불가(odno='0') 또는 중복 주문번호는 응답 계약 예외로 거부하며 unknown 해제 금지
  for (const rows of [[brokerRow({ odno: '0' })], [brokerRow(), brokerRow()]]) {
    const f = fixture('success'); try {
      const order = await f.broker.submit(input()); f.store.savePaper({ ...order, status: 'unknown' }); f.response.rows = rows;
      await assert.rejects(f.broker.refresh(), /계약|중복|수량/);
      assert.equal(f.store.paperOrders()[0].status, 'unknown');
    } finally { f.store.close(); }
  }
});

test('next trading day reconciles the original order date and never infers cancellation from absence', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-13T02:00:00Z') });
  const f = fixture('success'); try {
    const order = await f.broker.submit(input());
    t.mock.timers.tick(3 * 86400000);
    assert.equal((await f.broker.refresh()).orders[0].status, 'unknown');
    assert.ok(f.requests.some(r => r.url.searchParams.get('INQR_STRT_DT') === '20261113'));
    assert.ok(f.requests.some(r => r.url.searchParams.get('INQR_STRT_DT') === '20261116'));
    f.response.rows = [brokerRow({ ord_dt: order.tradeDate, rmn_qty: '0', cncl_yn: 'Y' })];
    assert.equal((await f.broker.refresh()).orders[0].status, 'cancelled'); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});

async function apiFixture(run: (f: ReturnType<typeof fixture>, post: (path: string, body: unknown) => Promise<Response>, get: (path: string) => Promise<Response>) => Promise<void>) {
  const f = fixture('timeout');
  const srv = await startTestServer(f.store, f.client);
  const post = (path: string, body: unknown) => fetch(`${srv.url}/api/kis/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(body) });
  try { await run(f, post, path => fetch(`${srv.url}/api/kis/${path}`)); }
  finally { await srv.close(); f.store.close(); }
}

test('unsupported VTS cancel and revise fail closed without authentication or broker traffic', async () => {
  await apiFixture(async (f, post, get) => {
    const capabilities = await get('capabilities'); assert.equal(capabilities.status, 200);
    assert.equal((await capabilities.json()).changeOrders.status, 'blocked');
    const order = { ...input(), status: 'partial' as const, filled: 1, qty: 3, remaining: 2, brokerId: '001', organization: '12345', tradeDate: koreaDate(), createdAt: new Date().toISOString(), message: '부분체결' }; f.store.savePaper(order);
    for (const action of ['cancel', 'revise']) {
      const responses = await Promise.all([post(action, { id: order.requestId }), post(action, { id: order.requestId })]);
      assert.deepEqual(responses.map(r => r.status), [409, 409]);
      for (const response of responses) assert.match((await response.json()).error, /모의.*미지원/);
    }
    assert.equal(f.requests.length, 0); assert.deepEqual(f.store.paperOrders()[0], order);
  });
});

test('blocked duplicate cancellation racing with a fill only changes the ledger through REST evidence', async () => {
  await apiFixture(async (f, post) => {
    const order = { ...input(), status: 'partial' as const, filled: 1, qty: 3, remaining: 2, brokerId: '001', organization: '12345', tradeDate: koreaDate(), createdAt: new Date().toISOString(), message: '부분체결' }; f.store.savePaper(order);
    f.response.rows = [brokerRow({ ord_qty: '3', tot_ccld_qty: '3', rmn_qty: '0' })];
    const responses = await Promise.all([post('orders', {}), post('cancel', { id: order.requestId }), post('cancel', { id: order.requestId })]);
    assert.deepEqual(responses.map(r => r.status), [200, 409, 409]);
    assert.equal(f.store.paperOrders()[0].status, 'filled'); assert.equal(f.store.paperOrders()[0].filled, 3);
    assert.equal(f.store.paperAudit(order.requestId).at(-1)!.action, 'reconcile');
    assert.equal(f.requests.filter(row => row.init!.method === 'POST' && !row.url.pathname.endsWith('/tokenP')).length, 0);
  });
});

test('numberless unknown recovery requires recorded inspection and explicit fresh confirmation; duplicates are idempotent', async t => {
  pinRegularTradingDate(t);
  await apiFixture(async (f, post, get) => {
    const order = input(); assert.equal((await f.broker.submit(order)).status, 'unknown');
    f.response.rows = [brokerRow()];
    await f.broker.refresh(); assert.equal(f.store.paperOrders()[0].status, 'unknown');
    const response = await post('recovery/inspect', { id: order.requestId }); assert.equal(response.status, 200);
    const preview = await response.json(); assert.equal(preview.candidates.length, 1); assert.equal(preview.order.status, 'unknown');
    const confirm = { id: order.requestId, evidenceId: preview.evidenceId, brokerId: '001', organization: '12345', confirmed: true };
    assert.equal((await post('recovery/confirm', { ...confirm, confirmed: false })).status, 400);
    f.response.rows = [brokerRow({ tot_ccld_qty: '1', rmn_qty: '0' })];
    const responses = await Promise.all([post('recovery/confirm', confirm), post('recovery/confirm', confirm)]);
    assert.deepEqual(responses.map(r => r.status), [200, 200]);
    assert.equal(f.store.paperOrders()[0].status, 'filled'); assert.equal(f.count(), 1);
    assert.equal((await post('recovery/confirm', { ...confirm, brokerId: '002' })).status, 400);
    const audit = (await (await get(`audit?requestId=${order.requestId}`)).json()).audit;
    const recovered = audit.filter((row: { action: string }) => row.action === 'recovery-confirm');
    assert.equal(recovered.length, 1); assert.equal(recovered[0].actor, 'local-user'); assert.ok(Date.parse(recovered[0].at));
    assert.equal(recovered[0].before, 'unknown'); assert.equal(recovered[0].after, 'filled');
    assert.equal(recovered[0].evidence.orders[0].filled, 1); assert.equal(recovered[0].evidence.balance.totalEquity, 10000000);
    assert.equal(recovered[0].recovery.evidenceId, preview.evidenceId);
    assert.ok(!JSON.stringify(audit).includes('test-token'));
  });
});

test('empty, ambiguous or changed recovery evidence leaves unknown and sends nothing', async t => {
  pinRegularTradingDate(t);
  await apiFixture(async (f, post) => {
    const order = input(); await f.broker.submit(order);
    for (const rows of [[], [brokerRow(), brokerRow({ odno: '002' })]]) {
      f.response.rows = rows;
      const response = await post('recovery/inspect', { id: order.requestId }); assert.equal(response.status, 200);
      const preview = await response.json();
      assert.equal((await post('recovery/confirm', { id: order.requestId, evidenceId: preview.evidenceId, brokerId: '001', organization: '12345', confirmed: true })).status, 400);
      assert.equal(f.store.paperOrders()[0].status, 'unknown');
    }
    f.response.rows = [brokerRow()];
    const preview = await (await post('recovery/inspect', { id: order.requestId })).json();
    f.response.rows = [brokerRow({ ord_unpr: '71000' })];
    assert.equal((await post('recovery/confirm', { id: order.requestId, evidenceId: preview.evidenceId, brokerId: '001', organization: '12345', confirmed: true })).status, 400);
    assert.equal(f.store.paperOrders()[0].status, 'unknown'); assert.equal(f.count(), 1);
  });
});

test('unknown recovery holds ambiguous partial cancellation evidence until a consistent inspection and recheck', async t => {
  pinRegularTradingDate(t);
  await apiFixture(async (f, post) => {
    const order = { ...input(), qty: 3 };
    await f.broker.submit(order);
    const partial = brokerRow({ ord_qty: '3', tot_ccld_qty: '1', rmn_qty: '2' });
    const uncertain = { ...partial, cncl_yn: 'Y' };
    const final = { ...uncertain, tot_ccld_qty: '2', rmn_qty: '0' };
    const inspect = async () => (await post('recovery/inspect', { id: order.requestId })).json();
    const confirm = (evidenceId: string) => post('recovery/confirm', { id: order.requestId, evidenceId, brokerId: '001', organization: '12345', confirmed: true });

    f.response.rows = [partial];
    const first = await inspect();
    f.response.rows = [uncertain];
    assert.equal((await confirm(first.evidenceId)).status, 400);
    const second = await inspect();
    assert.deepEqual(second.candidates, []);
    f.response.rows = [final];
    assert.equal((await confirm(second.evidenceId)).status, 400);
    assert.equal(f.store.paperOrders()[0].status, 'unknown');

    f.response.rows = [partial, { ...uncertain, odno: '002' }];
    const ambiguous = await inspect();
    assert.notEqual(ambiguous.candidates.length, 1);
    assert.equal((await confirm(ambiguous.evidenceId)).status, 400);
    f.response.rows = [partial];
    const refreshed = await inspect();
    f.response.rows = [final];
    assert.equal((await confirm(refreshed.evidenceId)).status, 200);
    const saved = f.store.paperOrders()[0];
    assert.deepEqual([saved.status, saved.filled, saved.remaining], ['cancelled', 2, 0]);
    assert.equal(f.count(), 1);
  });
});

test('recovery evidence expires, cannot bind another local order, and never clears on a read failure', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-16T02:00:00Z') });
  const f = fixture('timeout'); try {
    const order = await f.broker.submit(input()); f.response.rows = [brokerRow()];
    const inspect = await f.broker.inspectRecovery(order.requestId);
    const confirm = { id: order.requestId, evidenceId: inspect.evidenceId, brokerId: '001', organization: '12345', confirmed: true as const };
    t.mock.timers.tick(300001); await assert.rejects(f.broker.confirmRecovery(confirm), /유효기간/);
    const next = await f.broker.inspectRecovery(order.requestId);
    f.store.savePaper({ ...order, requestId: randomUUID(), status: 'accepted', brokerId: '1', organization: '12345' });
    await assert.rejects(f.broker.confirmRecovery({ ...confirm, evidenceId: next.evidenceId }), /다른 로컬 주문/);
    f.response.before = async path => { if (path.endsWith('/inquire-daily-ccld')) throw new Error('fixture-secret'); };
    await assert.rejects(f.broker.confirmRecovery({ ...confirm, evidenceId: next.evidenceId }), /통신/);
    assert.equal(f.store.paperOrders().find(row => row.requestId === order.requestId)!.status, 'unknown');
    assert.equal(f.count(), 1); assert.equal(f.store.paperAudit(order.requestId).filter(row => row.action === 'recovery-confirm').length, 0);
  } finally { f.store.close(); }
});

test('restart persists recovery evidence and atomic audit, and audit failure rolls back the recovery', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'stock03-recovery-')); const path = join(directory, 'state.sqlite');
  const f = fixture('success'); let store = new Store(path); let db: DatabaseSync | undefined;
  try {
    const inputOrder = input();
    store.savePaper({ ...inputOrder, status: 'sending', tradeDate: koreaDate(), createdAt: new Date().toISOString(), filled: 0, remaining: 1, message: '전송 중' });
    store.close(); store = new Store(path);
    assert.equal(store.paperOrders()[0].status, 'unknown'); assert.equal(f.requests.length, 0);
    assert.equal(store.paperAudit(inputOrder.requestId)[0].action, 'restart');
    f.response.rows = [brokerRow()]; let broker = new PaperBroker(store, f.client);
    const preview = await broker.inspectRecovery(inputOrder.requestId);
    store.close(); store = new Store(path); broker = new PaperBroker(store, f.client);
    assert.equal(store.paperAudit(inputOrder.requestId).filter(row => row.action === 'restart').length, 1);
    db = new DatabaseSync(path); db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON paper_audit BEGIN SELECT RAISE(FAIL, 'audit full'); END;");
    const confirm = { id: inputOrder.requestId, evidenceId: preview.evidenceId, brokerId: '001', organization: '12345', confirmed: true as const };
    await assert.rejects(broker.confirmRecovery(confirm), /audit full/);
    assert.equal(store.paperOrders()[0].status, 'unknown'); assert.equal(store.paperAudit(inputOrder.requestId).length, 2);
    db.exec('DROP TRIGGER fail_audit');
    const recovered = await broker.confirmRecovery(confirm); assert.equal(recovered.status, 'accepted');
    store.close(); store = new Store(path);
    assert.equal(store.paperOrders()[0].brokerId, '0000000001'); assert.equal(store.paperAudit(inputOrder.requestId).at(-1)!.action, 'recovery-confirm');
    assert.equal(f.count(), 0);
  } finally { db?.close(); store.close(); f.store.close(); rmSync(directory, { recursive: true }); }
});

test('paper order, queries and recovery only use the documented mock domain and TR IDs without fallback', async t => {
  pinRegularTradingDate(t);
  const f = fixture('timeout'); try {
    const order = await f.broker.submit(input()); f.response.rows = [brokerRow()];
    const preview = await f.broker.inspectRecovery(order.requestId);
    await f.broker.confirmRecovery({ id: order.requestId, evidenceId: preview.evidenceId, brokerId: '001', organization: '12345', confirmed: true });
    const allowed = new Map([['inquire-balance', 'VTTC8434R'], ['inquire-daily-ccld', 'VTTC0081R'], ['inquire-price', 'FHKST01010100'], ['inquire-psbl-order', 'VTTC8908R'], ['order-cash', 'VTTC0012U']]);
    for (const request of f.requests) {
      assert.equal(request.url.origin, 'https://openapivts.koreainvestment.com:29443'); assert.equal(request.init!.redirect, 'error');
      const endpoint = request.url.pathname.split('/').at(-1)!;
      if (endpoint !== 'tokenP') assert.equal(new Headers(request.init!.headers).get('tr_id'), allowed.get(endpoint));
    }
    const sends = f.requests.filter(row => row.url.pathname.endsWith('/order-cash')); assert.equal(sends.length, 1);
    const body = JSON.parse(String(sends[0].init!.body)); assert.equal(body.EXCG_ID_DVSN_CD, 'KRX'); assert.equal(body.ORD_DVSN, '00');
    assert.equal(body.ORD_QTY, '1'); assert.equal(body.ORD_UNPR, '70000');
  } finally { f.store.close(); }
});
test('paper order retries and concurrent duplicate requests send once and persist receipt', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    const order = input(); const [first, second] = await Promise.all([f.broker.submit(order), f.broker.submit(order)]);
    assert.equal(first.status, 'accepted'); assert.equal(second.brokerId, '001'); assert.equal(f.count(), 1); assert.equal(f.store.paperOrders().length, 1);
    await assert.rejects(f.broker.submit({ ...order, qty: 2 }), /동일/);
  } finally { f.store.close(); }
});
test('paper loss guard uses broker total equity rather than unsettled cash', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    f.store.paperBaseline(koreaDate(), 10000000);
    f.response.cash = '9000000'; f.response.totalEquity = '10000000';
    assert.equal((await f.broker.submit(input())).status, 'accepted'); assert.equal(f.count(), 1);
    f.response.rows = [{ odno: '001', ord_dt: koreaDate(), pdno: '005930', prdt_name: '삼성전자', sll_buy_dvsn_cd: '02', ord_qty: '1', ord_unpr: '70000', tot_ccld_qty: '1', rmn_qty: '0', cncl_yn: 'N', ord_gno_brno: '12345' }];
    f.response.totalEquity = '9600000';
    await assert.rejects(f.broker.submit(input()), /손실/); assert.equal(f.count(), 1);
    f.response.totalEquity = '10000000';
    await assert.rejects(f.broker.submit(input()), /손실/); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});
test('paper reconciliation matches numeric broker IDs and closes partial fills with no remainder', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    const order = { ...input(), qty: 3 }; await f.broker.submit(order);
    f.response.rows = [{ odno: '0000000001', ord_dt: koreaDate(), pdno: '005930', prdt_name: '삼성전자', sll_buy_dvsn_cd: '02', ord_qty: '3', ord_unpr: '70000', tot_ccld_qty: '1', rmn_qty: '2', cncl_yn: 'N', ord_gno_brno: '12345' }];
    assert.equal((await f.broker.refresh()).orders[0].status, 'partial');
    f.response.rows[0].rmn_qty = '0';
    assert.equal((await f.broker.refresh()).orders[0].status, 'unknown');
    f.response.rows[0].cncl_yn = 'Y';
    const final = (await f.broker.refresh()).orders[0];
    assert.equal(final.status, 'cancelled'); assert.equal(final.filled, 1); assert.equal(final.remaining, 0);
    f.response.rows = []; assert.equal((await f.broker.refresh()).orders[0].status, 'cancelled');
  } finally { f.store.close(); }
});
test('missing or mismatched broker order remains unknown and prevents another send', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    await f.broker.submit(input());
    f.response.rows = [{ odno: '001', ord_dt: koreaDate(), pdno: '000660', prdt_name: '다른 종목', sll_buy_dvsn_cd: '02', ord_qty: '1', ord_unpr: '70000', tot_ccld_qty: '1', rmn_qty: '0', cncl_yn: 'N', ord_gno_brno: '12345' }];
    assert.equal((await f.broker.refresh()).orders[0].status, 'unknown');
    await assert.rejects(f.broker.submit(input()), /응답 불명/); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});
test('ambiguous paper send stays unknown, same ID does not resend, new orders are blocked', async t => {
  pinRegularTradingDate(t);
  const f = fixture('timeout'); try {
    const order = input(); assert.equal((await f.broker.submit(order)).status, 'unknown');
    assert.equal((await f.broker.submit(order)).status, 'unknown'); assert.equal(f.count(), 1);
    await assert.rejects(f.broker.submit(input()), /응답 불명/); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});
test('broker rejection is distinct from unknown and never leaks upstream body', async t => {
  pinRegularTradingDate(t);
  const f = fixture('reject'); try {
    const result = await f.broker.submit(input()); assert.equal(result.status, 'rejected'); assert.match(result.message, /TEST_REJECT/); assert.ok(!result.message.includes('secret'));
  } finally { f.store.close(); }
});
test('an undocumented order error_code-only response stays unknown and blocks retransmission', async t => {
  pinRegularTradingDate(t);
  const f = fixture('error-code-only'); try {
    const order = input(); const result = await f.broker.submit(order);
    assert.equal(result.status, 'unknown'); assert.ok(!result.message.includes('secret'));
    assert.equal((await f.broker.submit(order)).status, 'unknown'); assert.equal(f.count(), 1);
    await assert.rejects(f.broker.submit(input()), /응답 불명/); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});
test('paper risk limits fail before broker mutation and sell cannot exceed holdings', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success'); try {
    f.store.update(state => { state.risk.halted = true; }); await assert.rejects(f.broker.submit(input()), /정지/); assert.equal(f.count(), 0);
    f.store.update(state => { state.risk.halted = false; }); await assert.rejects(f.broker.submit({ ...input(), side: 'sell' }), /보유/); assert.equal(f.count(), 0);
    await assert.rejects(f.broker.submit({ ...input(), qty: 20 }), /주문 한도/); assert.equal(f.count(), 0);
  } finally { f.store.close(); }
});

test('HTTP 401 on the order POST preserves unknown classification and prevents automatic resend', async t => {
  pinRegularTradingDate(t);
  const f = fixture('unauthorized'); try {
    const order = input(); const result = await f.broker.submit(order);
    assert.equal(result.status, 'unknown'); assert.ok(!result.message.includes('fixture-secret'));
    await f.broker.submit(order); assert.equal(f.count(), 1);
    await assert.rejects(f.broker.submit(input()), /응답 불명/); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});

const approvedInput = () => ({ ...input(), code: '069500' });
const approvalFor = (order: ReturnType<typeof input>) => ({ date: '2026-11-16', requestId: order.requestId });

test('approved paper run allows only the fixed ID, symbol, buy, one share and 100000 ceiling', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, approvalFor(order));
  try {
    for (const invalid of [{ ...order, code: '005930' }, { ...order, qty: 2 }, { ...order, side: 'sell' as const }, { ...order, price: 100001 }, { ...order, requestId: randomUUID() }]) {
      await assert.rejects(f.broker.submit(invalid), /승인/);
    }
    assert.equal(f.requests.length, 0);
    assert.equal((await f.broker.submit(order)).status, 'accepted'); assert.equal(f.count(), 1);
    assert.equal(f.store.read().risk.halted, true);
    assert.equal((await f.broker.submit(order)).status, 'accepted'); assert.equal(f.count(), 1);
    await assert.rejects(f.broker.submit({ ...order, requestId: randomUUID() }), /승인/);
    await assert.rejects(new PaperBroker(f.store, f.client, approvalFor(order)).submit({ ...order, price: 70100 }), /동일/);
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approvalFor(order), requestId: randomUUID() }), /승인/);
  } finally { f.store.close(); }
});

test('approved paper run checks the actual send window again after quote and buying-power wait', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T08:59:59+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, approvalFor(order));
  try {
    await assert.rejects(f.broker.submit(order), /시간/); assert.equal(f.requests.length, 0);
    t.mock.timers.setTime(new Date('2026-11-16T15:29:59+09:00').getTime());
    f.response.before = async path => { if (path.endsWith('/inquire-psbl-order')) t.mock.timers.tick(1001); };
    assert.equal((await f.broker.submit(order)).status, 'rejected');
    assert.equal(f.count(), 0); assert.equal(f.store.read().risk.halted, true);
  } finally { f.store.close(); }
});

test('approved paper run admits the regular session and rejects pre-open, close and wrong dates', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T09:00:00+09:00') });
  for (const [at, allowed] of [
    ['2026-11-16T08:59:59.999+09:00', false], ['2026-11-16T09:00:00+09:00', true],
    ['2026-11-16T10:10:00+09:00', true], ['2026-11-16T12:00:00+09:00', true],
    ['2026-11-16T15:29:59.999+09:00', true], ['2026-11-16T15:30:00+09:00', false],
    ['2026-11-15T12:00:00+09:00', false], ['2026-11-17T12:00:00+09:00', false],
  ] as const) {
    t.mock.timers.setTime(new Date(at).getTime());
    const order = approvedInput(); const f = fixture('success', 0, approvalFor(order));
    try {
      if (allowed) {
        assert.equal((await f.broker.submit(order)).status, 'accepted', at);
        assert.equal(f.count(), 1); assert.equal(f.store.read().risk.halted, true);
        await f.broker.submit(order); assert.equal(f.count(), 1);
      } else {
        await assert.rejects(f.broker.submit(order), /시간/, at); assert.equal(f.requests.length, 0, at);
      }
    } finally { f.store.close(); }
  }
});

test('cancel probe cannot send after regular-session close even within its 120-second budget', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T15:29:58+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, { ...approvalFor(order), cancelProbe: true });
  try {
    await f.broker.submit(order);
    t.mock.timers.setTime(new Date('2026-11-16T15:30:00+09:00').getTime());
    await assert.rejects(f.broker.cancelProbe(order.requestId), /시간/);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 0);
    assert.equal(f.store.paperOrders()[0].status, 'accepted');
  } finally { f.store.close(); }
});

test('approved paper run rejects stale quote and never retries a failed preflight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, approvalFor(order));
  try {
    f.response.before = async path => { if (path.endsWith('/inquire-psbl-order')) t.mock.timers.tick(5001); };
    assert.equal((await f.broker.submit(order)).status, 'rejected');
    assert.equal(f.count(), 0); assert.equal(f.store.read().risk.halted, true);
    await f.broker.submit(order); assert.equal(f.count(), 0);
  } finally { f.store.close(); }
});

test('approved paper run rejects existing holdings, pending orders, cash equality and invalid quote ticks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  for (const scenario of ['holding', 'pending', 'cash', 'power', 'price', 'tick', 'slow-quote']) {
    const order = approvedInput(); const f = fixture('success', 0, approvalFor(order));
    try {
      if (scenario === 'holding') f.response.positions = [{ pdno: '069500', prdt_name: 'fixture', hldg_qty: '1', pchs_avg_pric: '70000' }];
      if (scenario === 'pending') f.response.rows = [brokerRow()];
      if (scenario === 'cash') f.response.cash = '70000';
      if (scenario === 'power') f.response.nonCreditCash = '70000';
      if (scenario === 'price') f.response.price = '70100';
      if (scenario === 'tick') f.response.tick = '300';
      if (scenario === 'slow-quote') f.response.before = async path => { if (path.endsWith('/inquire-price')) t.mock.timers.tick(5001); };
      await assert.rejects(f.broker.submit(order), /승인/); assert.equal(f.count(), 0, scenario);
      assert.equal(f.store.read().risk.halted, true);
      f.store.update(state => { state.risk.halted = false; });
      await assert.rejects(new PaperBroker(f.store, f.client, approvalFor(order)).submit(order), /사용/);
      assert.equal(f.count(), 0);
    } finally { f.store.close(); }
  }
});

test('approved paper run halts after success, rejection or unknown and stops all KIS reads at 120 seconds', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  for (const mode of ['success', 'reject', 'timeout'] as const) {
    const order = approvedInput(); const f = fixture(mode, 0, approvalFor(order));
    try {
      const result = await f.broker.submit(order);
      assert.equal(result.status, mode === 'success' ? 'accepted' : mode === 'reject' ? 'rejected' : 'unknown');
      assert.equal(f.store.read().risk.halted, true); assert.equal(f.count(), 1);
      f.response.rows = [brokerRow({ pdno: '069500', tot_ccld_qty: '1', rmn_qty: '0' })];
      await f.broker.refresh();
      t.mock.timers.tick(120000); const calls = f.requests.length;
      await assert.rejects(f.broker.refresh(), /조회 시간/); assert.equal(f.requests.length, calls);
      await assert.rejects(f.client.quote('069500', true), /조회 시간/); assert.equal(f.requests.length, calls);
    } finally { f.store.close(); }
  }
});

test('approved attempt and halt survive SQLite restart, with no unguarded server or new approval ID', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const directory = mkdtempSync(join(tmpdir(), 'paper-approval-')); const path = join(directory, 'ledger.sqlite');
  const order = approvedInput(); const approval = approvalFor(order); const f = fixture('success'); let store = new Store(path);
  try {
    const broker = new PaperBroker(store, f.client, approval);
    const results = await Promise.all([broker.submit(order), broker.submit(order)]);
    assert.deepEqual(results.map(row => row.status), ['accepted', 'accepted']); assert.equal(f.count(), 1);
    store.close(); store = new Store(path);
    assert.equal(store.read().risk.halted, true);
    assert.throws(() => new PaperBroker(store, f.client), /승인 설정/);
    assert.throws(() => new PaperBroker(store, f.client, { ...approval, date: '2026-11-17' }), /승인/);
    const restarted = new PaperBroker(store, f.client, approval); const calls = f.requests.length;
    assert.equal((await restarted.submit(order)).status, 'accepted');
    await assert.rejects(restarted.refresh(), /조회 시간/); assert.equal(f.requests.length, calls); assert.equal(f.count(), 1);
  } finally { store.close(); f.store.close(); rmSync(directory, { recursive: true }); }
});

test('approved HTTP order path exposes the active restriction and persists halt without enabling cancel', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success');
  const srv = await startTestServer(f.store, f.client, approvalFor(order));
  const base = srv.url;
  const headers = { 'content-type': 'application/json', 'x-workbench': 'local' };
  try {
    const ledgerResponse = await fetch(`${base}/api/kis/ledger`, { headers }); assert.equal(ledgerResponse.status, 200);
    const ledger = await ledgerResponse.json();
    assert.deepEqual(paperLedgerSchema.parse(ledger).minimumRun, { active: true, requestId: order.requestId, maxQty: 1 });
    assert.deepEqual(ledger.minimumRun, { active: true, ...approvalFor(order) }); assert.equal(f.requests.length, 0);
    const response = await fetch(`${base}/api/kis/order`, { method: 'POST', headers, body: JSON.stringify(order) });
    assert.equal(response.status, 200); assert.equal((await response.json()).order.status, 'accepted');
    assert.equal(f.store.read().risk.halted, true); assert.equal(f.count(), 1);
    const blocked = await fetch(`${base}/api/kis/cancel`, { method: 'POST', headers, body: JSON.stringify({ id: order.requestId }) });
    assert.equal(blocked.status, 409); assert.equal(f.count(), 1);
  } finally { await srv.close(); f.store.close(); }
});

test('approved run cannot send when durable claim fails', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const directory = mkdtempSync(join(tmpdir(), 'paper-claim-')); const path = join(directory, 'ledger.sqlite');
  const order = approvedInput(); const f = fixture('success'); const store = new Store(path); const db = new DatabaseSync(path);
  try {
    const broker = new PaperBroker(store, f.client, approvalFor(order));
    db.exec("CREATE TRIGGER fail_claim BEFORE UPDATE ON paper_run BEGIN SELECT RAISE(FAIL, 'claim full'); END;");
    await assert.rejects(broker.submit(order), /claim full/); assert.equal(f.requests.length, 0); assert.equal(f.count(), 0);
  } finally { db.close(); store.close(); f.store.close(); rmSync(directory, { recursive: true }); }
});

test('read deadline aborts an in-flight response and a monotonic expiry survives a backwards wall clock', async t => {
  const credentials = { key: 'key', secret: 'secret', account: '00000000', product: '01' };
  let calls = 0;
  const client = new KisClient(credentials, async (_url, init) => {
    calls++;
    await new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    throw new Error('unreachable');
  }, 0);
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    client.limitRequestsFor(30);
    await assert.rejects(client.balance(), /통신 실패/); assert.equal(calls, 1);
    let mono = 10; t.mock.method(performance, 'now', () => mono);
    const other = new KisClient(credentials, async () => { calls++; return Response.json({}); }, 0);
    other.limitRequestsFor(120000); mono += 120001;
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2000-01-01') });
    await assert.rejects(other.balance(), /조회 시간/); assert.equal(calls, 1);
  } finally { clearTimeout(keepAlive); }
});

test('approved interrupted attempt restores the visible halt as well as preventing more requests', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const directory = mkdtempSync(join(tmpdir(), 'paper-interrupted-')); const path = join(directory, 'ledger.sqlite');
  const order = approvedInput(); const f = fixture('success'); let store = new Store(path);
  try {
    new PaperBroker(store, f.client, approvalFor(order)); store.claimPaperRun();
    store.savePaper({ ...order, createdAt: new Date().toISOString(), tradeDate: koreaDate(), status: 'sending', filled: 0, remaining: 1, message: 'fixture interrupted' });
    store.close(); store = new Store(path);
    const broker = new PaperBroker(store, f.client, approvalFor(order));
    assert.equal(store.read().risk.halted, true); assert.equal(store.paperOrders()[0].status, 'unknown');
    assert.equal((await broker.submit(order)).status, 'unknown'); assert.equal(f.count(), 0);
    await assert.rejects(broker.refresh(), /조회 시간/); assert.equal(f.requests.length, 0);
  } finally { store.close(); f.store.close(); rmSync(directory, { recursive: true }); }
});

test('approved paper run fits the quote budget with production 1100ms pacing and isolated fixture traffic', { timeout: 20000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success', 1100, approvalFor(order));
  try {
    assert.equal((await f.broker.submit(order)).status, 'accepted'); assert.equal(f.count(), 1);
    assert.equal(f.store.read().risk.halted, true);
    for (let i = 1; i < f.requests.length; i++) assert.ok(f.requests[i].startedAt - f.requests[i - 1].startedAt >= 1100);
  } finally { f.store.close(); }
});

test('experimental cancellation requires explicit approval before any broker traffic', async () => {
  await apiFixture(async (f, post) => {
    const response = await post('cancel-probe', { id: randomUUID() });
    assert.equal(response.status, 409);
    assert.equal(f.requests.length, 0);
  });
});

test('cancel probe sends one VTS full-cancel and ACK stays unknown until REST reconciliation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, { ...approvalFor(order), cancelProbe: true });
  try {
    await f.broker.submit(order);
    const results = await Promise.allSettled([f.broker.cancelProbe(order.requestId), f.broker.cancelProbe(order.requestId)]);
    assert.equal(results[0].status, 'fulfilled'); assert.equal(results[1].status, 'rejected');
    assert.equal(f.store.paperOrders()[0].status, 'unknown'); assert.equal(f.store.read().risk.halted, true);
    const calls = f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl'));
    assert.equal(calls.length, 1); assert.equal(calls[0].url.origin, 'https://openapivts.koreainvestment.com:29443');
    assert.equal(new Headers(calls[0].init?.headers).get('tr_id'), 'VTTC0013U');
    const body = JSON.parse(String(calls[0].init?.body));
    assert.equal(body.QTY_ALL_ORD_YN, 'Y'); assert.equal(body.ORD_QTY, '0'); assert.equal(body.ORD_UNPR, '0');
    assert.equal(body.ORGN_ODNO, '001'); assert.equal(body.KRX_FWDG_ORD_ORGNO, '12345');
    assert.equal(body.RVSE_CNCL_DVSN_CD, '02'); assert.equal(body.EXCG_ID_DVSN_CD, 'KRX');
    f.response.rows = [brokerRow({ pdno: '069500' })];
    await f.broker.refresh();
    await assert.rejects(f.broker.cancelProbe(order.requestId), /이미 시도/);
    f.response.rows = [brokerRow({ pdno: '069500', rmn_qty: '0', cncl_yn: 'Y' })];
    assert.equal((await f.broker.refresh()).orders[0].status, 'cancelled');
    assert.equal(f.count(), 1);
    assert.equal(f.store.paperAudit(order.requestId).filter(a => a.action === 'cancel-attempt').length, 1);
  } finally { f.store.close(); }
});

test('fill reconciliation queued during a lost cancel response preserves the fill without a retry', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput();
  const f = fixture('success', 0, { ...approvalFor(order), cancelProbe: true });
  const entered = deferred(), release = deferred();
  try {
    await f.broker.submit(order);
    f.response.cancelMode = 'timeout';
    f.response.before = async path => {
      if (path.endsWith('/order-rvsecncl')) {
        entered.resolve();
        await release.promise;
      }
    };
    const cancel = f.broker.cancelProbe(order.requestId);
    await entered.promise;
    assert.equal(f.store.paperOrders()[0].status, 'unknown');
    f.response.rows = [brokerRow({ pdno: order.code, tot_ccld_qty: '1', rmn_qty: '0' })];
    const balance = t.mock.method(f.client, 'balance');
    const refresh = f.broker.refresh();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(balance.mock.callCount(), 0);
    release.resolve();
    assert.equal((await cancel).status, 'unknown');
    const [matched] = (await refresh).orders;
    assert.deepEqual([matched.requestId, matched.status, matched.filled, matched.remaining], [order.requestId, 'filled', 1, 0]);
    assert.equal(balance.mock.callCount(), 1);
    assert.deepEqual(f.store.paperOrders(), [matched]);
    await assert.rejects(f.broker.cancelProbe(order.requestId), /미체결 원주문/);
    assert.equal(f.requests.filter(request => request.url.pathname.endsWith('/order-rvsecncl')).length, 1);
    assert.equal(f.count(), 1);
  } finally {
    release.resolve();
    f.store.close();
  }
});

test('cancel rejection, lost response and malformed ACK consume attempt without retry or secret disclosure', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  for (const mode of ['reject', 'timeout', 'malformed', 'unauthorized', 'error-code-only']) {
    const order = approvedInput(); const approval = { ...approvalFor(order), cancelProbe: true as const };
    const f = fixture('success', 0, approval);
    try {
      await f.broker.submit(order); f.response.cancelMode = mode;
      const result = await f.broker.cancelProbe(order.requestId);
      assert.equal(result.status, 'unknown'); assert.doesNotMatch(result.message, /secret/);
      f.response.rows = [brokerRow({ pdno: '069500' })]; await f.broker.refresh();
      const restarted = new PaperBroker(f.store, f.client, approval);
      await assert.rejects(restarted.cancelProbe(order.requestId), /이미 시도/);
      assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 1);
    } finally { f.store.close(); }
  }
});

test('cancel probe rechecks regular-session close after waiting in the transport queue', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T15:29:58+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, { ...approvalFor(order), cancelProbe: true });
  const entered = deferred(), release = deferred();
  try {
    await f.broker.submit(order);
    f.response.before = async path => { if (path.endsWith('/inquire-price')) { entered.resolve(); await release.promise; } };
    const quote = f.client.quote('069500', true); await entered.promise;
    const cancellation = f.broker.cancelProbe(order.requestId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.store.paperOrders()[0].status, 'unknown');
    t.mock.timers.setTime(new Date('2026-11-16T15:30:00+09:00').getTime());
    release.resolve(); await quote;
    const result = await cancellation;
    assert.equal(result.status, 'unknown'); assert.match(result.message, /시간창/);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 0);
    assert.equal(f.store.paperAudit(order.requestId).filter(a => a.action === 'cancel-attempt').length, 1);
  } finally { release.resolve(); f.store.close(); }
});

test('cancel probe rejects wrong identity, finished orders and expired attempts before sending', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, { ...approvalFor(order), cancelProbe: true });
  try {
    await f.broker.submit(order);
    await assert.rejects(f.broker.cancelProbe(randomUUID()), /승인/);
    t.mock.timers.setTime(new Date('2026-11-16T10:03:00+09:00').getTime());
    await assert.rejects(f.broker.cancelProbe(order.requestId), /시간/);
    f.store.savePaper({ ...f.store.paperOrders()[0], status: 'filled', filled: 1, remaining: 0 });
    await assert.rejects(f.broker.cancelProbe(order.requestId), /미체결/);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 0);
  } finally { f.store.close(); }
});

test('cancel attempt survives disk reopen and a failed atomic audit prevents transmission', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const directory = mkdtempSync(join(tmpdir(), 'cancel-probe-')); const path = join(directory, 'ledger.sqlite');
  const order = approvedInput(); const approval = { ...approvalFor(order), cancelProbe: true as const };
  const f = fixture('success'); let store = new Store(path); const db = new DatabaseSync(path);
  try {
    const broker = new PaperBroker(store, f.client, approval); await broker.submit(order);
    db.exec("CREATE TRIGGER fail_cancel_audit BEFORE INSERT ON paper_audit WHEN json_extract(NEW.body,'$.action')='cancel-attempt' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");
    await assert.rejects(broker.cancelProbe(order.requestId), /audit unavailable/);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 0);
    assert.equal(store.paperOrders()[0].status, 'accepted');
    db.exec('DROP TRIGGER fail_cancel_audit;');
    await broker.cancelProbe(order.requestId);
    f.response.rows = [brokerRow({ pdno: '069500' })]; await broker.refresh();
    store.close(); store = new Store(path);
    const restarted = new PaperBroker(store, f.client, approval);
    await assert.rejects(restarted.cancelProbe(order.requestId), /이미 시도/);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 1);
  } finally { db.close(); store.close(); f.store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('HTTP cancel probe is opt-in while ordinary cancel and revise remain blocked', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const approval = { ...approvalFor(order), cancelProbe: true as const };
  const f = fixture('success');
  const srv = await startTestServer(f.store, f.client, approval);
  const post = (path: string, body: unknown) => fetch(`${srv.url}/api/kis/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('order', order)).status, 200);
    for (const path of ['cancel', 'revise']) assert.equal((await post(path, { id: order.requestId })).status, 409);
    const response = await post('cancel-probe', { id: order.requestId });
    assert.equal(response.status, 200); assert.equal((await response.json()).order.status, 'unknown');
    assert.equal((await post('cancel-probe', { id: order.requestId })).status, 400);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 1);
  } finally { await srv.close(); f.store.close(); }
});

test('cancel probe expires while queued for transport and consumes its attempt without sending', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const f = fixture('success', 0, { ...approvalFor(order), cancelProbe: true });
  const entered = deferred(), release = deferred();
  try {
    await f.broker.submit(order);
    f.response.before = async path => { if (path.endsWith('/inquire-price')) { entered.resolve(); await release.promise; } };
    const quote = f.client.quote('069500', true); await entered.promise;
    const cancellation = f.broker.cancelProbe(order.requestId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.store.paperOrders()[0].status, 'unknown');
    t.mock.timers.setTime(new Date('2026-11-16T10:03:00+09:00').getTime());
    release.resolve(); await quote;
    const result = await cancellation;
    assert.equal(result.status, 'unknown'); assert.match(result.message, /검증 시간이 종료/);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 0);
    assert.equal(f.store.paperAudit(order.requestId).filter(a => a.action === 'cancel-attempt').length, 1);
  } finally { release.resolve(); f.store.close(); }
});

test('restart before the first cancel probe cannot open a fresh broker request window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = approvedInput(); const approval = { ...approvalFor(order), cancelProbe: true as const };
  const f = fixture('success', 0, approval); const fresh = fixture('success');
  try {
    await f.broker.submit(order);
    const restarted = new PaperBroker(f.store, fresh.client, approval);
    const result = await restarted.cancelProbe(order.requestId);
    assert.equal(result.status, 'unknown'); assert.match(result.message, /인증을 완료하지 못해/);
    assert.equal(fresh.requests.length, 0);
    assert.equal(f.store.read().risk.halted, true);
    await assert.rejects(restarted.cancelProbe(order.requestId));
    assert.equal(fresh.requests.length, 0);
    assert.equal(f.store.paperAudit(order.requestId).filter(a => a.action === 'cancel-attempt').length, 1);
  } finally { f.store.close(); fresh.store.close(); }
});


test('Samsung approval pins symbol and cap across restart and supports one cancel probe', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T15:20:00+09:00') });
  const order = { ...input(), price: 195900 };
  const approval = { ...approvalFor(order), code: '005930' as const, maxAmount: 200000, cancelProbe: true as const };
  const f = fixture('success', 0, approval);
  try {
    f.response.price = '195900'; f.response.upper = '250000';
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approval, code: '069500' }), /승인/);
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approval, maxAmount: 100000 }), /승인/);
    for (const invalid of [{ ...order, code: '069500' }, { ...order, price: 200100 }, { ...order, qty: 2 }]) await assert.rejects(f.broker.submit(invalid), /승인/);
    assert.equal(f.count(), 0);
    assert.equal((await f.broker.submit(order)).status, 'accepted');
    await f.broker.submit(order); assert.equal(f.count(), 1);
    await f.broker.cancelProbe(order.requestId);
    await assert.rejects(f.broker.cancelProbe(order.requestId));
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 1);
    assert.equal(f.store.read().risk.halted, true);
  } finally { f.store.close(); }
});

test('approved quote failures distinguish price, tick and latency without submitting', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T15:20:00+09:00') });
  for (const reason of ['지정가 불일치', '호가 단위 오류', '시세 조회 지연']) {
    const order = approvedInput(); const f = fixture('success', 0, approvalFor(order));
    try {
      if (reason === '지정가 불일치') f.response.price = '70100';
      if (reason === '호가 단위 오류') f.response.tick = '300';
      if (reason === '시세 조회 지연') f.response.before = async path => { if (path.endsWith('/inquire-price')) t.mock.timers.tick(5001); };
      await assert.rejects(f.broker.submit(order), new RegExp(reason));
      assert.equal(f.count(), 0); assert.equal(f.store.read().risk.halted, true);
    } finally { f.store.close(); }
  }
});


test('explicit holding approval preserves existing positions and remains pinned on restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T15:22:00+09:00') });
  const order = input(); const approval = { ...approvalFor(order), code: '005930' as const, allowExistingHolding: true as const };
  const f = fixture('success', 0, approval);
  try {
    f.response.positions = [{ pdno: '005930', prdt_name: 'fixture', hldg_qty: '2', pchs_avg_pric: '70000' }];
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approval, allowExistingHolding: undefined }), /승인/);
    assert.equal((await f.broker.submit(order)).status, 'accepted');
    assert.equal(f.count(), 1); assert.equal(f.store.read().risk.halted, true);
    assert.equal(f.response.positions[0].hldg_qty, '2');
  } finally { f.store.close(); }
});


test('market approval sends one zero-price VTS buy despite current-price changes and reconciles it', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T11:00:00+09:00') });
  const order = { ...input(), price: 0, orderType: 'market' as const };
  const approval = { ...approvalFor(order), code: '005930' as const, maxAmount: 300000, orderType: 'market' as const };
  let f!: ReturnType<typeof fixture>;
  assert.doesNotThrow(() => { f = fixture('success', 0, approval); }, 'explicit market approval with 300000 cap must be supported');
  try {
    f.response.price = '192100'; f.response.upper = '255500'; await f.client.quote('005930');
    f.response.price = '192200';
    const result = await f.broker.submit(order);
    assert.equal(result.status, 'accepted');
    const wire = f.requests.find(r => r.url.pathname.endsWith('/order-cash'))!;
    const body = JSON.parse(wire.init!.body as string);
    assert.equal(body.ORD_DVSN, '01'); assert.equal(body.ORD_UNPR, '0'); assert.equal(body.ORD_QTY, '1');
    assert.equal((wire.init!.headers as Record<string, string>).tr_id, 'VTTC0012U');
    assert.equal(result.price, 0); assert.equal(f.store.read().risk.halted, true);
    await f.broker.submit(order); assert.equal(f.count(), 1);
    const { orderType: _type, ...limit } = order;
    await assert.rejects(f.broker.submit({ ...limit, price: 192200 }), /동일 요청/);
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approval, orderType: undefined }), /승인/);
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approval, maxAmount: 200000 }), /승인/);
    f.response.rows = [brokerRow({ ord_unpr: '0', ord_dvsn_cd: '01', tot_ccld_qty: '1', rmn_qty: '0' })];
    const refreshed = await f.broker.refresh();
    assert.equal(refreshed.orders[0].status, 'filled'); assert.equal(refreshed.orders[0].filled, 1);
    const restarted = new PaperBroker(f.store, f.client, approval);
    await restarted.submit(order); assert.equal(f.count(), 1);
    await assert.rejects(restarted.submit({ ...order, requestId: randomUUID() })); assert.equal(f.count(), 1);
  } finally { f.store.close(); }
});

test('market orders require a matching bounded approval and never open the general order path', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T11:00:00+09:00') });
  const order = { ...input(), price: 0, orderType: 'market' as const };
  for (const approval of [undefined, { ...approvalFor(order), code: '005930' as const, maxAmount: 200000 }]) {
    const f = fixture('success', 0, approval);
    try { await assert.rejects(f.broker.submit(order), /시장가.*승인/); assert.equal(f.count(), 0); assert.equal(f.requests.length, 0); }
    finally { f.store.close(); }
  }
});

test('market approval reserves the upper price against approval, cash and risk limits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T11:00:00+09:00') });
  for (const reason of ['approval', 'cash', 'power', 'order-risk', 'position-risk', 'invalid-upper']) {
    const order = { ...input(), price: 0, orderType: 'market' as const };
    const approval = { ...approvalFor(order), code: '005930' as const, maxAmount: 300000, orderType: 'market' as const };
    const f = fixture('success', 0, approval);
    try {
      f.response.price = '192200'; f.response.upper = '255500';
      if (reason === 'approval') f.response.upper = '300100';
      if (reason === 'cash') f.response.cash = '200000';
      if (reason === 'power') f.response.nonCreditCash = '200000';
      if (reason === 'order-risk') f.store.update(s => { s.risk.maxOrder = 200000; });
      if (reason === 'position-risk') f.store.update(s => { s.risk.maxPosition = 200000; });
      if (reason === 'invalid-upper') f.response.upper = '190000';
      await assert.rejects(f.broker.submit(order)); assert.equal(f.count(), 0, reason);
      assert.equal(f.store.read().risk.halted, true);
      await assert.rejects(f.broker.submit(order)); assert.equal(f.count(), 0);
    } finally { f.store.close(); }
  }
});

test('market orders retain no-retry rejection and unknown outcomes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T11:00:00+09:00') });
  for (const mode of ['reject', 'timeout'] as const) {
    const order = { ...input(), price: 0, orderType: 'market' as const };
    const f = fixture(mode, 0, { ...approvalFor(order), code: '005930', maxAmount: 300000, orderType: 'market' });
    try {
      assert.equal((await f.broker.submit(order)).status, mode === 'reject' ? 'rejected' : 'unknown');
      await f.broker.submit(order); assert.equal(f.count(), 1); assert.equal(f.store.read().risk.halted, true);
    } finally { f.store.close(); }
  }
});


test('market HTTP input stays isolated from DEMO and accepts only the exact one-share buy shape', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T11:00:00+09:00') });
  const order = { ...input(), price: 0, orderType: 'market' as const };
  assert.equal(paperOrderInput.safeParse(order).success, true);
  assert.equal(orderInput.safeParse(order).success, false);
  for (const invalid of [{ ...order, code: '069500' }, { ...order, side: 'sell' }, { ...order, qty: 2 }, { ...order, price: 192200 }, { ...order, orderType: undefined }]) assert.equal(paperOrderInput.safeParse(invalid).success, false);
  const approval = { ...approvalFor(order), code: '005930' as const, maxAmount: 300000, orderType: 'market' as const };
  assert.equal(paperApprovalSchema.safeParse({ ...approval, maxAmount: 300001 }).success, false);
  assert.equal(paperApprovalSchema.safeParse({ ...approval, orderType: undefined }).success, false);
  assert.equal(paperApprovalSchema.safeParse({ ...approval, cancelProbe: true }).success, false);
  const f = fixture('success', 0, approval), srv = await startTestServer(f.store, f.client, approval);
  try {
    const response = await fetch(`${srv.url}/api/kis/order`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(order) });
    assert.equal(response.status, 200);
    const result = await response.json(); assert.equal(result.order.status, 'accepted'); assert.equal(result.order.orderType, 'market');
    assert.equal(paperLedgerSchema.safeParse({ orders: [result.order] }).success, true);
    assert.equal(paperLedgerSchema.safeParse({ orders: [{ ...result.order, orderType: undefined }] }).success, false);
    assert.equal(paperLedgerSchema.safeParse({ orders: [{ ...result.order, price: 192200 }] }).success, false);
    assert.equal(f.count(), 1);
  } finally { await srv.close(); f.store.close(); }
});

test('market reconciliation fails closed on missing order type or changed zero order price', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T11:00:00+09:00') });
  for (const fields of [{ ord_unpr: '0' }, { ord_unpr: '70000', ord_dvsn_cd: '01' }] as Record<string, string>[]) {
    const order = { ...input(), price: 0, orderType: 'market' as const };
    const f = fixture('success', 0, { ...approvalFor(order), code: '005930', maxAmount: 300000, orderType: 'market' });
    try {
      await f.broker.submit(order); f.response.rows = [brokerRow({ ...fields, tot_ccld_qty: '1', rmn_qty: '0' })];
      assert.equal((await f.broker.refresh()).orders[0].status, 'unknown');
      assert.equal(f.count(), 1); assert.equal(f.store.read().risk.halted, true);
    } finally { f.store.close(); }
  }
});

test('page cancellation rechecks broker state and skips the cancel wire when the trade filled first', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const input = approvedInput();
  const f = fixture('success', 0, { ...approvalFor(input), cancelProbe: true });
  try {
    const order = await f.broker.submit(input);
    f.response.rows = [brokerRow({ pdno: input.code, tot_ccld_qty: '1', rmn_qty: '0' })];
    await assert.rejects(f.broker.cancelProbe(order.requestId, true), /미체결 원주문/);
    assert.equal(f.store.paperOrders()[0].status, 'filled');
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 0);
  } finally { f.store.close(); }
});

test('UI cancellation candidate is scoped to the valid unsent probe and cannot reappear after REST refresh', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const input = approvedInput();
  const f = fixture('success', 0, { ...approvalFor(input), cancelProbe: true });
  try {
    assert.equal(f.broker.cancellation([]).candidate, null);
    const order = await f.broker.submit(input);
    const read = () => f.broker.cancellation(f.store.paperOrders()).candidate;
    assert.deepEqual(read(), { requestId: input.requestId, expiresAt: new Date(Date.parse(order.createdAt) + 120000).toISOString() });
    assert.equal(f.broker.cancellation([{ ...order, requestId: randomUUID() }]).candidate, null);
    assert.equal(f.broker.cancellation([{ ...order, qty: 2 }]).candidate, null);
    assert.equal(f.broker.cancellation([{ ...order, createdAt: new Date(Date.now() - 120000).toISOString() }]).candidate, null);
    await f.broker.cancelProbe(order.requestId);
    f.response.rows = [brokerRow({ pdno: input.code })];
    await f.broker.refresh();
    assert.equal(f.store.paperOrders()[0].status, 'accepted');
    assert.equal(read(), null);
    f.response.rows = [brokerRow({ pdno: input.code, rmn_qty: '0', cncl_yn: 'Y', cncl_cfrm_qty: '1' })];
    const result = await f.broker.refresh();
    assert.equal(result.brokerOrders[0].confirmedCancelQty, 1);
    assert.equal(result.orders[0].status, 'cancelled');
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 1);
  } finally { f.store.close(); }
});

test('manual quantity defaults to five and editable settings can exceed five without a broker call', async t => {
  pinRegularTradingDate(t);
  await apiFixture(async (f, post) => {
    const order = { ...input(), qty: 6 };
    await assert.rejects(f.broker.submit(order), /수량/);
    for (const maxQty of [0, 1.5, 100001]) assert.equal((await post('quantity-setting', { maxQty })).status, 400);
    assert.equal((await post('quantity-setting', { maxQty: 7 })).status, 200);
    assert.equal(f.store.read().paperManualMaxQty, 7);
    assert.equal(f.requests.length, 0);
    assert.equal((await f.broker.submit(order)).status, 'unknown');
    assert.equal(f.count(), 1);
  });
});

test('manual quantity change during preflight blocks outbound order', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success');
  try {
    f.response.before = async path => {
      if (path.endsWith('/inquire-psbl-order')) f.store.update(s => { s.paperManualMaxQty = 1; });
    };
    assert.equal((await f.broker.submit({ ...input(), qty: 2 })).status, 'rejected');
    assert.equal(f.count(), 0);
  } finally { f.store.close(); }
});

test('five-share approval enforces both quantity and total and cancels only the remaining shares', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T10:01:00+09:00') });
  const order = { ...input(), qty: 5, price: 40000 };
  const approval = { ...approvalFor(order), code: '005930' as const, maxQty: 5, maxAmount: 200000, cancelProbe: true as const };
  const f = fixture('success', 0, approval);
  try {
    f.response.price = '40000'; f.response.lower = '30000';
    f.store.update(s => { s.paperManualMaxQty = 9; });
    await assert.rejects(f.broker.submit({ ...order, qty: 6, price: 30000 }), /승인/);
    await assert.rejects(f.broker.submit({ ...order, price: 40100 }), /승인/);
    assert.equal(f.requests.length, 0);
    assert.equal((await f.broker.submit(order)).status, 'accepted');
    f.response.rows = [brokerRow({ ord_qty: '5', ord_unpr: '40000', tot_ccld_qty: '2', rmn_qty: '3' })];
    assert.equal((await f.broker.refresh()).orders[0].status, 'partial');
    assert.equal(f.broker.cancellation(f.store.paperOrders()).candidate?.requestId, order.requestId);
    await f.broker.cancelProbe(order.requestId, true);
    f.response.rows = [brokerRow({ ord_qty: '5', ord_unpr: '40000', tot_ccld_qty: '2', rmn_qty: '0', cncl_yn: 'Y', cncl_cfrm_qty: '3' })];
    const final = await f.broker.refresh();
    assert.deepEqual([final.orders[0].filled, final.brokerOrders[0].confirmedCancelQty, final.orders[0].remaining], [2,3,0]);
    assert.equal(f.count(), 1);
    assert.equal(f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl')).length, 1);
    assert.throws(() => new PaperBroker(f.store, f.client, { ...approval, maxQty: 6 }), /저장된 1회 승인/);
    assert.equal(paperApprovalSchema.safeParse({ ...approval, orderType: 'market', cancelProbe: undefined }).success, false);
  } finally { f.store.close(); }
});

test('legacy one-share approval cannot be enlarged by reopening; manual setting survives restart', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'paper-qty-'));
  const path = join(tmp, 'run.sqlite'), order = approvedInput(), approval = approvalFor(order);
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE paper_run (id INTEGER PRIMARY KEY, day TEXT, request_id TEXT, attempted INTEGER DEFAULT 0)');
  db.prepare('INSERT INTO paper_run(id,day,request_id) VALUES(1,?,?)').run(approval.date,order.requestId); db.close();
  let store = new Store(path);
  try {
    assert.throws(() => store.configurePaperRun({ ...approval, maxQty: 5 }), /저장된 1회 승인/);
    assert.equal(store.configurePaperRun(approval), false);
    store.update(s => { s.paperManualMaxQty = 7; }); store.close();
    store = new Store(path);
    assert.equal(store.read().paperManualMaxQty, 7);
    assert.throws(() => store.configurePaperRun({ ...approval, maxQty: 5 }), /저장된 1회 승인/);
  } finally { store.close(); rmSync(tmp, { recursive:true,force:true }); }
});


test('actual ledger GET provides the fixed five-share approval to the page', async () => {
  const input = approvedInput(), f = fixture('success');
  const srv = await startTestServer(f.store, f.client, { ...approvalFor(input), maxQty: 5 });
  try {
    const response = await fetch(`${srv.url}/api/kis/ledger`);
    assert.equal(response.status, 200);
    assert.deepEqual(paperLedgerSchema.parse(await response.json()).minimumRun, { active: true, requestId: input.requestId, maxQty: 5 });
    assert.equal(f.requests.length, 0);
  } finally { await srv.close(); f.store.close(); }
});

function lowerLimitFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'stock03-lower-limit-'));
  const ledgerPath = join(dir, 'run.sqlite');
  const f = fixture('success', 0, undefined, ledgerPath);
  const order = { ...input(), price: 136300 };
  const approval = { code: '005930' as const, date: '2026-11-19', requestId: order.requestId,
    maxAmount: 200000, accountFingerprint: f.client.accountFingerprint(), ledgerPath };
  const candidate = { ...approval, lowerLimitPrice: order.price,
    krxSession: { date: approval.date, open: '10:00', close: '16:30' } };
  Object.assign(f.response, { price: '190700', lower: '136300', upper: '253100',
    quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' } });
  return { ...f, order, approval, candidate, close() { f.store.close(); rmSync(dir, { recursive: true }); } };
}

test('같은 136300원 HTTP 주문은 기존 계약에서 차단되고 새 하한가 계약만 지정가로 전송한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:16:00+09:00') });
  for (const candidate of [false, true]) {
    const f = lowerLimitFixture();
    if (candidate) f.store.configurePaperRun(f.candidate);
    const srv = await startTestServer(f.store, f.client, candidate ? f.candidate : f.approval);
    try {
      const submit = () => fetch(`${srv.url}/api/kis/order`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(f.order) });
      const res = await submit();
      const body = await res.json();
      assert.equal(res.status, candidate ? 200 : 400);
      const power = f.requests.find(r => r.url.pathname.endsWith('/inquire-psbl-order'));
      if (candidate) {
        assert.equal(body.order.status, 'accepted');
        assert.equal(power?.url.searchParams.get('ORD_DVSN'), '01');
        assert.equal(power?.url.searchParams.get('ORD_UNPR'), '136300');
        const wire = f.requests.find(r => r.url.pathname.endsWith('/order-cash'))!;
        assert.equal(new Headers(wire.init?.headers).get('tr_id'), 'VTTC0012U');
        const { PDNO, ORD_DVSN, ORD_QTY, ORD_UNPR, EXCG_ID_DVSN_CD } = JSON.parse(String(wire.init?.body));
        assert.deepEqual([PDNO, ORD_DVSN, ORD_QTY, ORD_UNPR, EXCG_ID_DVSN_CD], ['005930', '00', '1', '136300', 'KRX']);
        assert.equal(f.store.paperOrders()[0].filled, 0);
      } else {
        assert.match(body.error, /136300원.*190700원/);
        assert.equal(power, undefined);
        assert.equal(f.store.paperOrders().length, 0);
      }
      assert.equal(f.store.read().risk.halted, true);
      const calls = f.requests.length;
      const repeated = await submit();
      assert.equal(repeated.status, candidate ? 200 : 400);
      if (!candidate) assert.match((await repeated.json()).error, /이미 사용/);
      assert.equal(f.requests.length, calls);
      assert.equal(f.count(), candidate ? 1 : 0);
      assert.equal(f.requests.some(r => r.url.pathname.endsWith('/order-rvsecncl')), false);
    } finally { await srv.close(); f.close(); }
  }
});

test('하한가 후보는 새 원장에 단가와 정책을 함께 고정하고 기존 운영 입력은 거부한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:16:00+09:00') });
  for (const legacy of [false, true]) {
    const f = lowerLimitFixture();
    try {
      assert.equal(paperApprovalSchema.safeParse(f.candidate).success, false);
      const draft = { kind: 'once', date: f.approval.date, code: '005930', orderType: 'limit', maxQty: 1,
        maxAmount: 200000, cancelProbe: false, allowExistingHolding: false };
      assert.equal(onceTerms.safeParse(draft).success, true);
      assert.equal(onceTerms.safeParse({ ...draft, lowerLimitPrice: f.order.price }).success, false);
      assert.equal(f.store.hasPaperRun(), false);
      assert.throws(() => new PaperBroker(f.store, f.client, f.candidate), /미리 고정/);
      if (!legacy) f.store.configurePaperRun(f.candidate);
      for (const [change, reason] of [
        [{ code: '069500' }, /005930/], [{ orderType: 'market' }, /하한가 검증/],
        [{ cancelProbe: true }, /하한가 검증/], [{ ledgerPath: ':memory:' }, /하한가 검증/],
        [{ ledgerPath: undefined }, /ledgerPath/], [{ accountFingerprint: undefined }, /accountFingerprint/],
        [{ accountFingerprint: '0'.repeat(64) }, /전용 원장·계좌/], [{ lowerLimitPrice: 0 }, /lowerLimitPrice/],
        [{ maxAmount: 100000 }, /하한가 검증/], [{ maxAmount: 300000 }, /지정가 승인 상한/],
        [{ krxSession: undefined }, /krxSession/],
        [{ krxSession: { ...f.candidate.krxSession, date: '2026-11-20' } }, /승인 거래일/],
        [{ krxSession: { ...f.candidate.krxSession, open: '17:00' } }, /시간창/],
        [{ krxSession: { ...f.candidate.krxSession, close: '25:99' } }, /krxSession/],
      ] as const) assert.throws(() => new PaperBroker(f.store, f.client, { ...f.candidate, ...change }), reason);
      const terms = legacy ? f.approval : f.candidate;
      const broker = new PaperBroker(f.store, f.client, terms);
      assert.throws(() => new PaperBroker(f.store, f.client, legacy ? f.candidate : f.approval), /저장된 1회 승인/);
      if (legacy) await assert.rejects(broker.submit(f.order), /지정가 불일치/);
      else assert.equal((await broker.submit(f.order)).status, 'accepted');
      const reopened = new Store(f.approval.ledgerPath);
      try {
        assert.throws(() => new PaperBroker(reopened, f.client, legacy ? f.candidate : f.approval), /저장된 1회 승인/);
        assert.throws(() => new PaperBroker(reopened, f.client, { ...f.candidate, lowerLimitPrice: 136400 }), /저장된 1회 승인/);
        assert.throws(() => new PaperBroker(reopened, f.client, {
          ...f.candidate, krxSession: { ...f.candidate.krxSession, open: '09:00' },
        }), /저장된 1회 승인/);
        const restored = new PaperBroker(reopened, f.client, terms);
        if (legacy) await assert.rejects(restored.submit(f.order), /이미 사용/);
        else assert.equal((await restored.submit(f.order)).status, 'accepted');
        assert.equal(f.count(), legacy ? 0 : 1);
      } finally { reopened.close(); }
    } finally { f.close(); }
  }
});

test('하한가 후보도 시세 식별·가격 범위·호가·정지·미수·소진 및 재전송 방지를 집행한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:16:00+09:00') });
  for (const [change, expected] of [
    [{ lower: '136400' }, /고정 단가/], [{ upper: '190600' }, /가격 범위/], [{ price: '136200' }, /가격 범위/],
    [{ tick: '500' }, /호가단위/], [{ quoteFields: { sltr_yn: 'N' } }, /응답 종목/],
    [{ quoteFields: { stck_shrn_iscd: '069500' } }, /현재가 응답/],
    [{ quoteFields: { stck_shrn_iscd: '005930' } }, /정리매매/],
    [{ quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'Y' } }, /정리매매/],
    [{ quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N', temp_stop_yn: 'Y' } }, /거래정지/],
    [{ nonCreditQty: '0' }, /가능 수량/], [{ nonCreditCash: '136300' }, /현금 여유/],
  ] as const) {
    const f = lowerLimitFixture();
    try {
      Object.assign(f.response, change);
      f.store.configurePaperRun(f.candidate);
      const broker = new PaperBroker(f.store, f.client, f.candidate);
      await assert.rejects(broker.submit(f.order), expected);
      await assert.rejects(broker.submit(f.order), /이미 사용/);
      assert.equal(f.store.read().risk.halted, true);
      assert.equal(f.count(), 0);
    } finally { f.close(); }
  }
  for (const price of [136300, 136350]) {
    const f = lowerLimitFixture();
    try {
      Object.assign(f.response, { price: '200500', tick: '500', lower: String(price) });
      // The limit belongs to the 100-won band even though the last trade is in the 500-won band.
      const terms = { ...f.candidate, lowerLimitPrice: price };
      f.store.configurePaperRun(terms);
      const broker = new PaperBroker(f.store, f.client, terms);
      const submit = broker.submit({ ...f.order, price });
      if (price === 136300) assert.equal((await submit).status, 'accepted');
      else await assert.rejects(submit, /호가 단위/);
      assert.equal(f.count(), price === 136300 ? 1 : 0);
    } finally { f.close(); }
  }
});

test('하한가 후보는 주문자가 바꾼 단가·2주 총액 초과·전송 직전 시세 만료를 차단한다', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:16:00+09:00') });
  let monotonic = 1000;
  t.mock.method(performance, 'now', () => monotonic);
  for (const scenario of ['price', 'amount', 'wall', 'monotonic']) {
    const f = lowerLimitFixture();
    try {
      const terms = { ...f.candidate, maxQty: 2 };
      f.store.configurePaperRun(terms);
      const broker = new PaperBroker(f.store, f.client, terms);
      if (scenario === 'price') await assert.rejects(broker.submit({ ...f.order, price: 190700 }), /고정 단가/);
      if (scenario === 'amount') {
        await assert.rejects(broker.submit({ ...f.order, qty: 2 }), /승인 범위/);
        assert.equal(f.requests.length, 0);
      }
      if (scenario === 'wall' || scenario === 'monotonic') {
        f.response.before = async path => {
          if (path.endsWith('/inquire-psbl-order')) {
            if (scenario === 'wall') t.mock.timers.tick(5001);
            else monotonic += 5001;
          }
        };
        const result = await broker.submit(f.order);
        assert.equal(result.status, 'rejected');
        assert.match(result.message, /5초 유효기간/);
        assert.equal(f.store.paperOrders()[0].status, 'rejected');
      }
      assert.equal(f.count(), 0);
    } finally { f.close(); }
  }
});

test('하한가 후보는 고정한 특별장과 기존 시간창의 교집합을 소진 전과 전송 직전에 집행한다', async t => {
  const instant = (time: string) => Date.parse('2026-11-19T' + time + '+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: instant('09:30:00') });
  for (const time of ['09:30:00', '09:59:59', '10:00:00', '15:29:59', '15:30:00', '16:29:59', '16:30:00']) {
    t.mock.timers.setTime(instant(time));
    const f = lowerLimitFixture();
    try {
      f.store.configurePaperRun(f.candidate);
      const broker = new PaperBroker(f.store, f.client, f.candidate);
      const submit = broker.submit(f.order);
      if (time >= '10:00:00' && time < '15:30:00') {
        assert.equal((await submit).status, 'accepted', time);
        assert.equal(f.count(), 1);
      } else {
        await assert.rejects(submit, /시간창/, time);
        assert.equal(f.requests.length, 0);
        assert.equal(f.store.configurePaperRun(f.candidate), false);
      }
    } finally { f.close(); }
  }
  const f = lowerLimitFixture();
  try {
    t.mock.timers.setTime(instant('12:29:59'));
    const terms = { ...f.candidate, krxSession: { ...f.candidate.krxSession, close: '12:30' } };
    f.store.configurePaperRun(terms);
    const broker = new PaperBroker(f.store, f.client, terms);
    f.response.before = async path => { if (path.endsWith('/inquire-psbl-order')) t.mock.timers.tick(1000); };
    const result = await broker.submit(f.order);
    assert.equal(result.status, 'rejected');
    assert.match(result.message, /시간창/);
    assert.equal(f.count(), 0);
    assert.equal(f.store.configurePaperRun(terms), true);
  } finally { f.close(); }
});

function pinSettings(f: ReturnType<typeof lowerLimitFixture>, terms: Extract<TradingTerms, { kind: 'once' }>) {
  const draft = saveTradingDraft(f.store, { expectedId: null, terms }).draft;
  const pin = fixTradingDraft(f.store, f.client, { kind: 'once', expectedId: draft.id }).draft;
  const file = join(f.store.path, '..', 'trading-runs', 'approval-' + draft.id, 'approval-' + pin.runId + '.json');
  const prepared = readPreparedRun(file, 'once');
  assert.ok('requestId' in prepared.config && 'policy' in prepared.config);
  assert.deepEqual(activeTerms(prepared.config), terms);
  return { file, config: prepared.config, store: new Store(prepared.path), check: prepared.checkInstrument };
}

test('제품 설정으로 16:05 하한가 2주를 고정하고 미전송 실패만 직접 재검사한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T16:05:00+09:00') });
  const f = lowerLimitFixture(),
    date = f.approval.date;
  try {
    const terms = {
      kind: 'once',
      date,
      code: '005930',
      orderType: 'limit',
      maxQty: 2,
      maxAmount: 300000,
      allowExistingHolding: true,
      cancelProbe: false,
      policy: { ...defaultOncePolicy(date), priceMode: 'lower', limitPrice: 136300, consumeAt: 'validated' },
    } as const;
    const pin = pinSettings(f, terms);
    try {
      assert.equal(f.requests.length, 0);
      assert.throws(
        () =>
          new PaperBroker(pin.store, f.client, { ...pin.config, policy: { ...pin.config.policy, quoteSeconds: 6 } }),
        /저장된 1회 승인/,
      );
      const broker = new PaperBroker(pin.store, f.client, pin.config, undefined, pin.check);
      const order = { ...f.order, requestId: pin.config.requestId, qty: 2 };
      f.response.nonCreditQty = '0';
      await assert.rejects(broker.submit(order), /미수 없는 매수 가능/);
      assert.equal(pin.store.configurePaperRun(pin.config), false);
      assert.equal(pin.store.read().risk.halted, false);
      assert.equal(f.count(), 0);
      f.response.nonCreditQty = '2';
      assert.equal((await broker.submit(order)).status, 'accepted');
      const wire = JSON.parse(String(f.requests.find((r) => r.url.pathname.endsWith('/order-cash'))?.init?.body));
      assert.deepEqual([wire.ORD_DVSN, wire.ORD_UNPR, wire.ORD_QTY], ['00', '136300', '2']);
      assert.equal(pin.store.configurePaperRun(pin.config), true);
      assert.equal((await broker.submit(order)).filled, 0);
      assert.equal(f.count(), 1);
      assert.equal(broker.cancelProbeEnabled(), false);
    } finally {
      pin.store.close();
    }
  } finally {
    f.close();
  }
});

test('다주 시장가는 고정 조건에서만 허용하고 상한가 총액 및 매도가능수량을 검사한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:00:00+09:00') });
  for (const mode of ['cash-limit', 'buy', 'sell', 'unavailable'] as const) {
    const f = lowerLimitFixture(),
      date = f.approval.date,
      sell = mode === 'sell' || mode === 'unavailable';
    try {
      const pin = pinSettings(f, {
        kind: 'once',
        date,
        code: '069500',
        orderType: 'market',
        maxQty: 2,
        maxAmount: mode === 'cash-limit' ? 300000 : 600000,
        allowExistingHolding: true,
        cancelProbe: false,
        policy: { ...defaultOncePolicy(date), side: sell ? 'sell' : 'buy' },
      });
      try {
        f.response.quoteFields = { stck_shrn_iscd: '069500', sltr_yn: 'N' };
        if (sell)
          f.response.positions = [
            {
              pdno: '069500',
              prdt_name: 'ETF',
              hldg_qty: '3',
              ord_psbl_qty: mode === 'unavailable' ? '1' : '2',
              pchs_avg_pric: '50000',
              prpr: '190700',
            },
          ];
        const srv = await startTestServer(pin.store, f.client, pin.config, undefined, undefined, pin.check);
        try {
          const order = {
            code: '069500',
            side: pin.config.policy.side,
            orderType: 'market',
            price: 0,
            qty: 2,
            requestId: pin.config.requestId,
          };
          const res = await fetch(`${srv.url}/api/kis/order`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
            body: JSON.stringify(order),
          });
          const body = await res.json();
          if (mode === 'cash-limit' || mode === 'unavailable') {
            assert.equal(res.status, 400);
            assert.match(body.error, mode === 'cash-limit' ? /상한가/ : /매도 가능/);
            assert.equal(f.count(), 0);
          } else {
            assert.equal(res.status, 200);
            assert.equal(body.order.status, 'accepted');
            assert.equal(f.count(), 1);
            const sent = f.requests.find((r) => r.url.pathname.endsWith('/order-cash'))!;
            assert.equal(new Headers(sent.init?.headers).get('tr_id'), sell ? 'VTTC0011U' : 'VTTC0012U');
            const wire = JSON.parse(String(sent.init?.body));
            assert.deepEqual([wire.PDNO, wire.ORD_DVSN, wire.ORD_QTY, wire.ORD_UNPR], ['069500', '01', '2', '0']);
          }
        } finally {
          await srv.close();
        }
      } finally {
        pin.store.close();
      }
    } finally {
      f.close();
    }
  }
});

test('확장 종목은 고정 및 전송 시 원본 마스터를 검사하고 만료 뒤에도 대조 원장을 열 수 있다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T12:00:00+09:00') });
  const f = lowerLimitFixture(),
    date = f.approval.date;
  try {
    const terms = {
      kind: 'once',
      date,
      code: '000660',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 300000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: { ...defaultOncePolicy(date), priceMode: 'fixed', limitPrice: 136300 },
    } as const;
    const draft = saveTradingDraft(f.store, { expectedId: null, terms }).draft;
    const fix = () => fixTradingDraft(f.store, f.client, { kind: 'once', expectedId: draft.id }).draft;
    assert.throws(fix, /마스터/);
    const master = {
      exchange: 'KOSPI' as const,
      source: 'fixture',
      collectedAt: new Date().toISOString(),
      sha256: 'a'.repeat(64),
      rows: [
        {
          code: '000660',
          name: 'SK하이닉스',
          isin: 'KR7000660001',
          kind: 'stock' as const,
          exchange: 'KOSPI' as const,
          group: 'ST',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    };
    f.store.saveMasters([master]);
    const pin = fix();
    const file = join(f.store.path, '..', 'trading-runs', 'approval-' + draft.id, 'approval-' + pin.runId + '.json');
    f.store.saveMasters([{ ...master, rows: [{ ...master.rows[0], tradingHalted: true }] }]);
    const prepared = readPreparedRun(file, 'once');
    assert.throws(() => prepared.checkInstrument!(), /마스터/);
    assert.ok('requestId' in prepared.config);
    const run = new Store(prepared.path);
    try {
      const broker = new PaperBroker(run, f.client, prepared.config, undefined, prepared.checkInstrument);
      await assert.rejects(
        broker.submit({ ...f.order, code: '000660', requestId: prepared.config.requestId }),
        /마스터/,
      );
      assert.equal(f.count(), 0);
      await broker.refresh();
    } finally {
      run.close();
    }
  } finally {
    f.close();
  }
});

test('상한을 명시한 현재가 매수는 마지막 시세로 금액·원장·지정가를 고정하고 같은 요청은 다시 보내지 않는다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-19T14:59:00+09:00') });
  const f = lowerLimitFixture();
  try {
    Object.assign(f.response, {
      price: '79835',
      lower: '55580',
      upper: '103220',
      tick: '5',
      quoteFields: { stck_shrn_iscd: '069500', sltr_yn: 'N' },
    });
    const pin = pinSettings(f, {
      kind: 'once',
      date: f.approval.date,
      code: '069500',
      orderType: 'limit',
      maxQty: 2,
      maxAmount: 160000,
      allowExistingHolding: false,
      cancelProbe: true,
      policy: {
        ...defaultOncePolicy(f.approval.date),
        priceMode: 'cappedCurrent',
        limitPrice: 80000,
        consumeAt: 'validated',
      },
    });
    try {
      const broker = new PaperBroker(pin.store, f.client, pin.config, undefined, pin.check);
      const request = {
        code: '069500',
        qty: 2,
        side: 'buy' as const,
        price: 80000,
        priceMode: 'cappedCurrent' as const,
        requestId: pin.config.requestId,
      };
      assert.equal((await f.client.quote('069500', true)).price, 79835);
      await assert.rejects(broker.submit({ ...request, price: 79999 }), /상한/);
      const { priceMode, ...withoutMode } = request;
      await assert.rejects(broker.submit(withoutMode), /상한/);
      f.response.price = '80005';
      await assert.rejects(broker.submit(request), /상한/);
      assert.equal(pin.store.paperOrders().length, 0);
      assert.equal(f.count(), 0);
      f.response.price = '79830';
      const srv = await startTestServer(pin.store, f.client, pin.config, undefined, undefined, pin.check);
      try {
        const base = srv.url + '/api/kis/';
        const ledger = paperLedgerSchema.parse(await (await fetch(base + 'ledger')).json());
        assert.ok(ledger.minimumRun?.active);
        assert.equal(ledger.minimumRun.policy?.priceMode, 'cappedCurrent');
        assert.equal(ledger.minimumRun.policy.limitPrice, 80000);
        const response = await fetch(base + 'order', {
          method: 'POST', headers: {'Content-Type':'application/json','X-Workbench':'local'}, body: JSON.stringify(request),
        });
        assert.equal(response.status, 200);
        const {order} = await response.json();
        assert.equal(order.price, 79830);
        assert.equal(order.priceCeiling, 80000);
      } finally { await srv.close(); }
      const [accepted] = pin.store.paperOrders();
      assert.equal(accepted.status, 'accepted');
      assert.equal(accepted.price, 79830);
      assert.equal(pin.store.paperOrders()[0].price, 79830);
      assert.equal(
        f.requests.find((x) => x.url.pathname.endsWith('/inquire-psbl-order'))?.url.searchParams.get('ORD_UNPR'),
        '79830',
      );
      assert.equal(
        JSON.parse(String(f.requests.find((x) => x.url.pathname.endsWith('/order-cash'))?.init?.body)).ORD_UNPR,
        '79830',
      );
      const reads = f.requests.length;
      f.response.price = '79000';
      assert.deepEqual(await broker.submit(request), accepted);
      assert.equal(f.requests.length, reads);
      assert.equal(f.count(), 1);
      f.response.rows = [
        brokerRow({
          pdno: '069500',
          ord_qty: '2',
          ord_unpr: '79830',
          tot_ccld_qty: '1',
          rmn_qty: '1',
          cncl_cfrm_qty: '0',
        }),
      ];
      assert.equal((await broker.refresh(true)).orders[0].status, 'partial');
      await broker.cancelProbe(request.requestId, true);
      f.response.rows = [
        brokerRow({
          pdno: '069500',
          ord_qty: '2',
          ord_unpr: '79830',
          tot_ccld_qty: '1',
          rmn_qty: '0',
          cncl_cfrm_qty: '1',
          cncl_yn: 'Y',
        }),
      ];
      const final = await broker.refresh(true);
      assert.deepEqual(
        [
          final.orders[0].status,
          final.orders[0].filled,
          final.brokerOrders[0].confirmedCancelQty,
          final.orders[0].remaining,
        ],
        ['cancelled', 1, 1, 0],
      );
      assert.equal(f.requests.filter((x) => x.url.pathname.endsWith('/order-rvsecncl')).length, 1);
      const reopened = new Store(pin.store.path);
      try {
        assert.equal((await new PaperBroker(reopened, f.client, pin.config).submit(request)).price, 79830);
        assert.equal(f.count(), 1);
      } finally {
        reopened.close();
      }
    } finally {
      pin.store.close();
    }
  } finally {
    f.close();
  }
});

for (const outcome of ['cancelled', 'filled-before-send', 'rejected-then-filled'] as const) {
  test('부분체결 원주문의 HTTP 잔량 취소와 최종 수량 대조 · ' + outcome, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-20T10:20:52+09:00') });
    const f = lowerLimitFixture();
    t.after(() => f.close());
    const date = '2026-11-20', code = '069500';
    Object.assign(f.response, {
      price: '77755', lower: '55000', upper: '100000', tick: '5',
      quoteFields: { stck_shrn_iscd: code, sltr_yn: 'N' },
    });
    const pin = pinSettings(f, {
      kind: 'once', date, code, orderType: 'limit', maxQty: 2, maxAmount: 160000,
      allowExistingHolding: false, cancelProbe: true,
      policy: { ...defaultOncePolicy(date), priceMode: 'cappedCurrent', limitPrice: 80000, consumeAt: 'validated' },
    });
    const srv = await startTestServer(pin.store, f.client, pin.config, undefined, undefined, pin.check);
    try {
      const post = (path: string, body: unknown) => fetch(srv.url + '/api/kis/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' }, body: JSON.stringify(body),
      });
      const order = { requestId: pin.config.requestId, code, side: 'buy', qty: 2, price: 80000, priceMode: 'cappedCurrent' };
      const receipt = await post('order', order);
      assert.equal(receipt.status, 200);
      const accepted = (await receipt.json()).order;
      assert.deepEqual([accepted.requestId, accepted.status, accepted.price], [order.requestId, 'accepted', 77755]);

      const partial = brokerRow({ pdno: code, ord_qty: '2', ord_unpr: '77755', tot_ccld_qty: '1', rmn_qty: '1', cncl_cfrm_qty: '0' });
      f.response.rows = [partial];
      const first = await post('orders', {});
      assert.equal(first.status, 200);
      const observed = await first.json();
      assert.deepEqual([observed.orders[0].requestId, observed.orders[0].status, observed.orders[0].filled, observed.orders[0].remaining],
        [order.requestId, 'partial', 1, 1]);
      assert.equal(observed.cancellation.candidate.requestId, order.requestId);
      assert.equal(Number(partial.odno), Number(accepted.brokerId));
      const full = { ...partial, tot_ccld_qty: '2', rmn_qty: '0' };
      if (outcome === 'filled-before-send') f.response.rows = [full];
      if (outcome === 'rejected-then-filled') f.response.cancelMode = 'reject';

      const cancel = { id: order.requestId, reconcileFirst: true };
      const result = await post('cancel-probe', cancel);
      const expectedPosts = outcome === 'filled-before-send' ? 0 : 1;
      if (expectedPosts === 0) {
        assert.equal(result.status, 400);
        assert.match((await result.json()).error, /미체결 원주문/);
      } else {
        assert.equal(result.status, 200);
        const pending = (await result.json()).order;
        assert.equal(pending.status, 'unknown');
        if (outcome === 'rejected-then-filled') assert.match(pending.message, /거부/);
        else assert.match(pending.message, /요청 접수/);
      }

      const cancelled = outcome === 'cancelled';
      f.response.rows = [cancelled ? { ...partial, rmn_qty: '0', cncl_yn: 'Y', cncl_cfrm_qty: '1' } : full];
      const last = await post('orders', {});
      assert.equal(last.status, 200);
      const final = await last.json();
      const [local] = final.orders, [remote] = final.brokerOrders;
      assert.deepEqual([local.requestId, local.status, local.filled, remote.confirmedCancelQty, local.remaining],
        [order.requestId, cancelled ? 'cancelled' : 'filled', cancelled ? 1 : 2, cancelled ? 1 : 0, 0]);
      assert.equal(local.filled + remote.confirmedCancelQty + local.remaining, order.qty);
      assert.equal(final.cancellation.candidate, null);
      assert.equal((await post('cancel-probe', cancel)).status, 400);
      assert.equal((await post('order', order)).status, 200);
      const transmissions = f.requests.filter(r => r.url.pathname.endsWith('/order-rvsecncl'));
      assert.equal(transmissions.length, expectedPosts);
      assert.equal(f.count(), 1);
      for (const tx of transmissions) {
        const body = JSON.parse(String(tx.init?.body));
        assert.deepEqual([body.ORGN_ODNO, body.KRX_FWDG_ORD_ORGNO, body.QTY_ALL_ORD_YN, body.ORD_QTY],
          [partial.odno, partial.ord_gno_brno, 'Y', '0']);
      }
      assert.equal(pin.store.paperAudit(order.requestId).filter(a => a.action === 'cancel-attempt').length, expectedPosts);
    } finally {
      await srv.close();
      pin.store.close();
    }
  });
}

test('a matched but unchanged order gets a durable check time; a missing row cannot advance it', async t => {
  pinRegularTradingDate(t);
  const f = fixture('success');
  try {
    const order = await f.broker.submit(input());
    assert.equal(f.store.displayPaperOrders()[0].lastMatchedAt, undefined);
    f.response.rows = [brokerRow()];
    await f.broker.refresh();
    const first = f.store.displayPaperOrders()[0].lastMatchedAt;
    assert.ok(first);
    assert.equal(f.store.paperAudit(order.requestId).filter(a => a.action === 'reconcile').length, 0);
    f.response.rows = [];
    await f.broker.refresh();
    assert.equal(f.store.displayPaperOrders()[0].lastMatchedAt, first);
    assert.equal(f.store.paperOrders()[0].status, 'unknown');
    f.response.rows = [brokerRow({ tot_ccld_qty: '1', rmn_qty: '0' })];
    await f.broker.refresh();
    const filled = f.store.displayPaperOrders()[0]; assert.equal(filled.status, 'filled');
    f.response.rows = [brokerRow({ ord_qty: '2' })];
    await f.broker.refresh();
    assert.deepEqual(f.store.displayPaperOrders()[0], filled);
  } finally { f.store.close(); }
});

test('R4: 실시간 대조 미설정 상태에서 미공지 특수일(2027-01-04 · 2027-11-18) 09:05 일반 수동 주문은 KIS POST 0건·paper_orders 추가 0건으로 차단되고 유효 공지 주입 후 10:05 제출은 통과한다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  try {
    for (const spec of [
      {
        date: '2027-01-04',
        open: '10:00',
        close: '15:30',
        source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open.htm',
      },
      {
        date: '2027-11-18',
        open: '10:00',
        close: '16:30',
        source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat.htm',
      },
    ]) {
      delete process.env.KRX_EXCHANGE_NOTICE;
      t.mock.timers.enable({ apis: ['Date'], now: new Date(`${spec.date}T09:05:00+09:00`) });
      const f = fixture('success');
      const srv = await startTestServer(f.store, f.client);
      try {
        assert.equal(f.store.realtimeRequired(), false);

        // 1) 내장 10:00 개장 특수일 09:05 직접 submit 및 HTTP /api/kis/order 모두 KIS POST 0건 · paper_orders 0건 차단
        await assert.rejects(f.broker.submit(input()), /시간창 밖/);
        const unconfHttpRes = await fetch(`${srv.url}/api/kis/order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: JSON.stringify(input()),
        });
        assert.equal(unconfHttpRes.status, 400);
        assert.equal(f.count(), 0);
        assert.equal(f.requests.length, 0);
        assert.equal(f.store.paperOrders().length, 0);

        // 2) 유효 공지 주입 후에도 개장 전(09:05 < 10:00)에는 차단 유지(KIS POST 0건 · paper_orders 0건)
        process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(spec);
        await assert.rejects(f.broker.submit(input()), /시간창 밖/);
        assert.equal(f.count(), 0);
        assert.equal(f.store.paperOrders().length, 0);

        // 3) 유효 공지 주입 후 10:05 KST 제출은 정상 통과(accepted 1건, KIS POST 1건)
        t.mock.timers.setTime(new Date(`${spec.date}T10:05:00+09:00`).getTime());
        const okRes = await fetch(`${srv.url}/api/kis/order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
          body: JSON.stringify(input()),
        });
        assert.equal(okRes.status, 200);
        const okBody = await okRes.json();
        assert.equal(okBody.order.status, 'accepted');
        assert.equal(f.count(), 1);
        assert.equal(f.store.paperOrders().length, 1);
        assert.equal(f.store.paperOrders()[0].status, 'accepted');
      } finally {
        await srv.close();
        f.store.close();
        t.mock.timers.reset();
      }
    }
  } finally {
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});

test('R5: 2027-11-18 10:00~15:30 KRX_EXCHANGE_NOTICE로 고정한 미소비 1회 승인은 10:00~16:30으로 재시작 후 15:45 submit 시 모의 POST 0건·paper_orders 0건으로 거부되고 동일 공지 10:30에는 통과한다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  const dir = mkdtempSync(join(tmpdir(), 'r5-pinned-notice-'));
  try {
    const date = '2027-11-18';
    const notice1530 = {
      date,
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1530.htm',
    };
    const notice1630 = {
      date,
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1630.htm',
    };

    // 1) KRX_EXCHANGE_NOTICE = 10:00~15:30 상태에서 1회 승인 고정 (policy.session은 09:00~16:30으로 넓게 열어 두어 고정 공지 구속력을 검증)
    t.mock.timers.enable({ apis: ['Date'], now: new Date(`${date}T09:30:00+09:00`) });
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(notice1530);

    const sourcePath = join(dir, 'source.sqlite');
    const f = fixture('success', 0, undefined, sourcePath);
    Object.assign(f.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });

    const terms: Extract<TradingTerms, { kind: 'once' }> = {
      kind: 'once',
      date,
      code: '005930',
      orderType: 'limit',
      maxQty: 1,
      maxAmount: 150_000,
      allowExistingHolding: false,
      cancelProbe: false,
      policy: {
        ...defaultOncePolicy(date),
        exchangeNotice: undefined,
        session: { open: '09:00', close: '16:30' },
      },
    };
    const draft = saveTradingDraft(f.store, { expectedId: null, terms }).draft;
    const pinned = fixTradingDraft(f.store, f.client, { kind: 'once', expectedId: draft.id }).draft;
    const manifestPath = join(
      dir,
      'trading-runs',
      `approval-${draft.id}`,
      `approval-${pinned.runId}.json`,
    );

    const prepared = readPreparedRun(manifestPath, 'once');
    assert.ok('requestId' in prepared.config && 'policy' in prepared.config && prepared.config.policy);
    assert.deepEqual(prepared.config.policy.exchangeNotice, notice1530);
    assert.equal(prepared.config.exchangeNoticeOrigin, 'env');
    const bindingStr = approvalBinding(prepared.config)!;
    assert.ok(!bindingStr.includes('exchange-notice-v1'));
    assert.ok(bindingStr.includes('15:30'));
    assert.ok(bindingStr.includes(notice1530.source));

    // 매니페스트의 고정 공지를 16:30으로 위변조하면 원장 바인딩 해시 불일치로 즉시 거부됨
    const originalManifestBytes = readFileSync(manifestPath, 'utf8');
    try {
      const tampered = JSON.parse(originalManifestBytes);
      tampered.config.policy.exchangeNotice = notice1630;
      writeFileSync(manifestPath, JSON.stringify(tampered) + '\n', { mode: 0o600 });
      assert.throws(() => readPreparedRun(manifestPath, 'once'), /고정 시 준비한 승인 원장이 아닙니다/);
    } finally {
      writeFileSync(manifestPath, originalManifestBytes, { mode: 0o600 });
    }

    // 2) 미소비 동일 승인 파일로 KRX_EXCHANGE_NOTICE를 10:00~16:30으로 바꿔 서버/실행기 재시작
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(notice1630);
    const restarted = readPreparedRun(manifestPath, 'once');
    assert.ok('requestId' in restarted.config);
    const runStore1 = new Store(restarted.path);
    const srv1630 = await startTestServer(
      runStore1,
      f.client,
      restarted.config,
      undefined,
      undefined,
      restarted.checkInstrument,
    );
    const orderPayload = {
      requestId: restarted.config.requestId,
      code: '005930',
      side: 'buy' as const,
      qty: 1,
      price: 70_000,
    };
    try {
      // 3) 15:45 KST에 실제 submit(HTTP /api/kis/order 및 PaperBroker.submit) 호출 시 모의 POST 0건 · paper_orders 0건으로 거부!
      t.mock.timers.setTime(new Date(`${date}T15:45:00+09:00`).getTime());
      const res1545 = await fetch(`${srv1630.url}/api/kis/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify(orderPayload),
      });
      assert.equal(res1545.status, 400);
      assert.equal(f.count(), 0);
      assert.equal(f.requests.length, 0);
      assert.equal(runStore1.paperOrders().length, 0);

      // 동일 충돌 환경 공지(16:30) 상태에서는 10:30에도 새 승인 없이 실행되지 않고 거부!
      t.mock.timers.setTime(new Date(`${date}T10:30:00+09:00`).getTime());
      const resConflict1030 = await fetch(`${srv1630.url}/api/kis/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify(orderPayload),
      });
      assert.equal(resConflict1030.status, 400);
      assert.equal(f.count(), 0);
      assert.equal(runStore1.paperOrders().length, 0);

      // 환경변수를 제거해도 승인 자체에 고정된 15:30 마감으로 인해 15:45에는 모의 POST 0건 · paper_orders 0건 거부!
      delete process.env.KRX_EXCHANGE_NOTICE;
      t.mock.timers.setTime(new Date(`${date}T15:45:00+09:00`).getTime());
      const brokerNoEnv = new PaperBroker(runStore1, f.client, restarted.config, undefined, restarted.checkInstrument);
      await assert.rejects(brokerNoEnv.submit(orderPayload), /시간창 밖/);
      assert.equal(f.count(), 0);
      assert.equal(runStore1.paperOrders().length, 0);
    } finally {
      await srv1630.close();
      runStore1.close();
    }

    // 4) 반대로 고정 당시와 동일한 10:00~15:30 공지로 재시작해 10:30 KST에 실행하면 정상 accepted 통과!
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(notice1530);
    t.mock.timers.setTime(new Date(`${date}T10:30:00+09:00`).getTime());
    const runStore2 = new Store(restarted.path);
    const srv1530 = await startTestServer(
      runStore2,
      f.client,
      restarted.config,
      undefined,
      undefined,
      restarted.checkInstrument,
    );
    try {
      const resOk = await fetch(`${srv1530.url}/api/kis/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify(orderPayload),
      });
      assert.equal(resOk.status, 200);
      const okBody = await resOk.json();
      assert.equal(okBody.order.status, 'accepted');
      assert.equal(f.count(), 1);
      assert.equal(runStore2.paperOrders().length, 1);
      assert.equal(runStore2.paperOrders()[0].status, 'accepted');
    } finally {
      await srv1530.close();
      runStore2.close();
      f.store.close();
    }
  } finally {
    t.mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});

test('R6: (1) 공지 미고정 전략 계약의 런타임 KRX_EXCHANGE_NOTICE 폴백 금지, (2) 레거시 approvalBinding 100% 호환, (3) UI 우선 공지 공존 처리, (4) 타 일자 전략 환경 공지 비과차단을 검증한다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  const dir = mkdtempSync(join(tmpdir(), 'r6-final-binding-'));
  try {
    const csatDate = '2027-11-18';
    const jan4Date = '2027-01-04';
    const csatNotice1530 = {
      date: csatDate,
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1530.htm',
    };
    const csatNotice1630 = {
      date: csatDate,
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1630.htm',
    };
    const jan4Notice = {
      date: jan4Date,
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2026/12/20/2027-open.htm',
    };

    // ------------------------------------------------------------------------
    // [1. Blocker 1] 공지 없이 고정한 전략 계약에 추후 KRX_EXCHANGE_NOTICE(2027-11-18 10:00~16:30)를 추가해 재시작해도
    //                2027-11-18 15:45 PaperBroker.submit이 모의 POST 0건·paper_orders 0건으로 거부됨!
    // ------------------------------------------------------------------------
    delete process.env.KRX_EXCHANGE_NOTICE;
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-11-17T09:30:00+09:00') });

    const stratSourcePath = join(dir, 'strat-source.sqlite');
    const fStrat = fixture('success', 0, undefined, stratSourcePath);
    Object.assign(fStrat.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });
    const seedFreshMaster = (targetStore: Store) => {
      targetStore.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'fixture',
          collectedAt: new Date().toISOString(),
          sha256: 'a'.repeat(64),
          rows: [
            {
              code: '005930',
              name: '삼성전자',
              isin: 'KR7005930003',
              kind: 'stock',
              exchange: 'KOSPI',
              group: 'ST',
              tradingHalted: false,
              liquidation: false,
            },
          ],
        },
      ]);
    };
    seedFreshMaster(fStrat.store);
    fStrat.store.update((s) => {
      s.strategies.push({
        id: 'r6-strat',
        name: 'R6 Strategy',
        environment: 'kis-paper',
        code: '005930',
        qty: 1,
        revision: 1,
        fast: 2,
        slow: 3,
        active: false,
        lastSignal: 'hold',
        lastTick: -1,
      });
    });

    const unpinnedStratTerms: TradingTerms = {
      kind: 'strategy',
      strategyId: 'r6-strat',
      revision: 1,
      startsAt: '2027-11-17T09:00:00+09:00',
      endsAt: '2027-11-19T17:00:00+09:00',
      maxOrderAmount: 150_000,
      maxTotalAmount: 300_000,
      maxAttempts: 2,
      sellPolicy: 'account',
      policy: {
        ...defaultStrategyPolicy(),
        masterDays: 7,
        exchangeNotice: undefined,
        session: { open: '00:00', close: '23:59' },
      },
    };
    const stratDraft = saveTradingDraft(fStrat.store, { expectedId: null, terms: unpinnedStratTerms }).draft;
    const stratPin = fixTradingDraft(fStrat.store, fStrat.client, { kind: 'strategy', expectedId: stratDraft.id }).draft;
    const stratManifest = join(
      dir,
      'trading-runs',
      `strategy-${stratDraft.id}`,
      `strategy-${stratPin.runId}.json`,
    );
    const preparedStrat = readPreparedRun(stratManifest, 'strategy');
    const stratContract = preparedStrat.config as StrategyContract;
    assert.equal(stratContract.policy?.exchangeNotice, undefined);
    assert.equal(stratContract.exchangeNoticeOrigin, undefined);

    const csatNotice1700 = {
      date: csatDate,
      open: '10:00',
      close: '17:00',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1700.htm',
    };
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(csatNotice1700);
    const stratRunStore = new Store(preparedStrat.path, { contract: stratContract });
    try {
      stratRunStore.requireRealtime();
      stratRunStore.update((s) => {
        s.strategies[0]!.active = true;
      });
      const stratBroker = new PaperBroker(
        stratRunStore,
        fStrat.client,
        undefined,
        stratContract,
        preparedStrat.checkInstrument,
        csatNotice1700,
      );
      stratBroker.setRealtimeGuard(() => () => {});

      t.mock.timers.setTime(new Date('2027-11-18T16:45:00+09:00').getTime());
      await assert.rejects(
        stratBroker.submit(
          { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
          () => {},
          { id: 'r6-strat', revision: 1, event: '20271118:1', signal: 'buy' },
        ),
        /KRX 실행 시간창 밖/,
      );
      assert.equal(fStrat.count(), 0);
      assert.equal(fStrat.requests.length, 0);
      assert.equal(stratRunStore.paperOrders().length, 0);
    } finally {
      stratRunStore.close();
    }

    // ------------------------------------------------------------------------
    // [2. Major 1 + Opus Minor 2] 업그레이드 전 레거시 approvalBinding(접미사 없음·exchangeNoticeOrigin 없음) 호환 검증
    // ------------------------------------------------------------------------
    delete process.env.KRX_EXCHANGE_NOTICE;
    t.mock.timers.setTime(new Date('2026-11-19T12:15:00+09:00').getTime());
    seedFreshMaster(fStrat.store);
    const legacyNotice = {
      date: '2026-11-19',
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2026/11/05/000141/20261105000216/99303.htm',
    };
    const legacyDraft = saveTradingDraft(fStrat.store, {
      expectedId: null,
      terms: {
        kind: 'once',
        date: '2026-11-19',
        code: '005930',
        orderType: 'limit',
        maxQty: 1,
        maxAmount: 150_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: {
          ...defaultOncePolicy('2026-11-19'),
          exchangeNotice: legacyNotice,
        },
      },
    }).draft;
    const legacyPinned = fixTradingDraft(fStrat.store, fStrat.client, { kind: 'once', expectedId: legacyDraft.id }).draft;
    const legacyManifestPath = join(
      dir,
      'trading-runs',
      `approval-${legacyDraft.id}`,
      `approval-${legacyPinned.runId}.json`,
    );
    const rawBundle = JSON.parse(readFileSync(legacyManifestPath, 'utf8'));
    delete rawBundle.config.exchangeNoticeOrigin;
    writeFileSync(legacyManifestPath, JSON.stringify(rawBundle) + '\n', { mode: 0o600 });

    const exactPreUpgradeBinding = JSON.stringify([
      rawBundle.config.ledgerPath,
      rawBundle.config.accountFingerprint,
      false,
      'settings-v2',
      'stock',
      oncePolicy.parse(rawBundle.config.policy),
    ]);
    assert.equal(approvalBinding(rawBundle.config), exactPreUpgradeBinding);

    const reopenedLegacy = readPreparedRun(legacyManifestPath, 'once');
    assert.ok('requestId' in reopenedLegacy.config);
    const legacyRunStore = new Store(reopenedLegacy.path);
    try {
      const legacyBroker = new PaperBroker(
        legacyRunStore,
        fStrat.client,
        reopenedLegacy.config,
        undefined,
        reopenedLegacy.checkInstrument,
      );
      const legacyOrder = await legacyBroker.submit({
        requestId: reopenedLegacy.config.requestId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(legacyOrder.status, 'accepted');
    } finally {
      legacyRunStore.close();
    }

    // ------------------------------------------------------------------------
    // [3. Major 2] UI 15:30 공지와 환경변수 16:30 공지가 공존할 때 UI 15:30으로 고정한 승인이
    //              10:30 정상 제출은 통과하고 15:45 제출은 차단됨!
    // ------------------------------------------------------------------------
    const uiCoexistSourcePath = join(dir, 'ui-coexist-source.sqlite');
    const fUi = fixture('success', 0, undefined, uiCoexistSourcePath);
    Object.assign(fUi.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(csatNotice1630);
    t.mock.timers.setTime(new Date(`${csatDate}T09:30:00+09:00`).getTime());
    seedFreshMaster(fUi.store);

    const uiBlockDraft = saveTradingDraft(fUi.store, {
      expectedId: null,
      terms: {
        kind: 'once',
        date: csatDate,
        code: '005930',
        orderType: 'limit',
        maxQty: 1,
        maxAmount: 150_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: {
          ...defaultOncePolicy(csatDate),
          exchangeNotice: csatNotice1530,
          session: { open: '09:00', close: '16:30' },
        },
      },
    }).draft;
    const uiBlockPin = fixTradingDraft(fUi.store, fUi.client, { kind: 'once', expectedId: uiBlockDraft.id }).draft;
    const uiBlockManifest = join(
      dir,
      'trading-runs',
      `approval-${uiBlockDraft.id}`,
      `approval-${uiBlockPin.runId}.json`,
    );
    const uiBlockPrepared = readPreparedRun(uiBlockManifest, 'once');
    assert.ok('requestId' in uiBlockPrepared.config && 'policy' in uiBlockPrepared.config && uiBlockPrepared.config.policy);
    assert.equal(uiBlockPrepared.config.exchangeNoticeOrigin, 'policy');
    assert.deepEqual(uiBlockPrepared.config.policy.exchangeNotice, csatNotice1530);

    const uiBlockStore = new Store(uiBlockPrepared.path);
    const srvUiBlock = await startTestServer(
      uiBlockStore,
      fUi.client,
      uiBlockPrepared.config,
      undefined,
      undefined,
      uiBlockPrepared.checkInstrument,
    );
    try {
      t.mock.timers.setTime(new Date(`${csatDate}T15:45:00+09:00`).getTime());
      const resUi1545 = await fetch(`${srvUiBlock.url}/api/kis/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify({
          requestId: uiBlockPrepared.config.requestId,
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
      });
      assert.equal(resUi1545.status, 400);
      assert.equal(fUi.count(), 0);
      assert.equal(uiBlockStore.paperOrders().length, 0);

      t.mock.timers.setTime(new Date(`${csatDate}T10:30:00+09:00`).getTime());
      const resUi1030 = await fetch(`${srvUiBlock.url}/api/kis/order`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify({
          requestId: uiBlockPrepared.config.requestId,
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
      });
      assert.equal(resUi1030.status, 200);
      assert.equal((await resUi1030.json()).order.status, 'accepted');
      assert.equal(fUi.count(), 1);
      assert.equal(uiBlockStore.paperOrders().length, 1);
    } finally {
      await srvUiBlock.close();
      uiBlockStore.close();
      fUi.store.close();
    }

    // ------------------------------------------------------------------------
    // [4. Opus Minor 1] 2027-01-04 공지로 고정한 전략 계약이 2027-11-18 환경변수 설정 하에서도
    //                   일반 평일(2027-01-06 10:30) 주문을 과차단하지 않음!
    // ------------------------------------------------------------------------
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(jan4Notice);
    t.mock.timers.setTime(new Date('2027-01-04T09:15:00+09:00').getTime());

    const janSourcePath = join(dir, 'jan-strat-source.sqlite');
    const fJan = fixture('success', 0, undefined, janSourcePath);
    Object.assign(fJan.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });
    seedFreshMaster(fJan.store);
    fJan.store.update((s) => {
      s.strategies.push({
        id: 'jan-strat',
        name: 'Jan Strategy',
        environment: 'kis-paper',
        code: '005930',
        qty: 1,
        revision: 1,
        fast: 2,
        slow: 3,
        active: false,
        lastSignal: 'hold',
        lastTick: -1,
      });
    });

    const janDraft = saveTradingDraft(fJan.store, {
      expectedId: null,
      terms: {
        kind: 'strategy',
        strategyId: 'jan-strat',
        revision: 1,
        startsAt: '2027-01-04T09:00:00+09:00',
        endsAt: '2027-11-30T17:00:00+09:00',
        maxOrderAmount: 150_000,
        maxTotalAmount: 300_000,
        maxAttempts: 3,
        sellPolicy: 'account',
        policy: {
          ...defaultStrategyPolicy(),
          masterDays: 7,
          exchangeNotice: undefined,
          session: { open: '00:00', close: '23:59' },
        },
      },
    }).draft;
    const janPin = fixTradingDraft(fJan.store, fJan.client, { kind: 'strategy', expectedId: janDraft.id }).draft;
    const janManifest = join(
      dir,
      'trading-runs',
      `strategy-${janDraft.id}`,
      `strategy-${janPin.runId}.json`,
    );
    const janPrepared = readPreparedRun(janManifest, 'strategy');
    const janContract = janPrepared.config as StrategyContract;
    assert.deepEqual(janContract.policy?.exchangeNotice, jan4Notice);
    assert.equal(janContract.exchangeNoticeOrigin, 'env');

    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(csatNotice1630);
    const janRunStore = new Store(janPrepared.path, { contract: janContract });
    try {
      janRunStore.requireRealtime();
      janRunStore.update((s) => {
        s.strategies[0]!.active = true;
      });
      const janBroker = new PaperBroker(
        janRunStore,
        fJan.client,
        undefined,
        janContract,
        janPrepared.checkInstrument,
        csatNotice1630,
      );
      janBroker.setRealtimeGuard(() => () => {});

      t.mock.timers.setTime(new Date('2027-01-06T10:30:00+09:00').getTime());
      const weekdayOrder = await janBroker.submit(
        { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        () => {},
        { id: 'jan-strat', revision: 1, event: '20270106:1', signal: 'buy' },
      );
      assert.equal(weekdayOrder.status, 'accepted');
      assert.equal(fJan.count(), 1);
    } finally {
      janRunStore.close();
      fJan.store.close();
      fStrat.store.close();
    }
  } finally {
    t.mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});

test('R7: (1) env 고정 승인의 exchangeNoticeOrigin 변조/삭제 시 approvalBinding 불일치 차단, (2) 일반 평일 승인의 최상위 exchangeNotice 주입 차단, (3) 레거시/UI 승인의 origin/main 바이트 동일 바인딩을 검증한다', async (t) => {
  const prevEnvNotice = process.env.KRX_EXCHANGE_NOTICE;
  const dir = mkdtempSync(join(tmpdir(), 'r7-clincher-'));
  try {
    const csatDate = '2027-11-18';
    const normalDate = '2027-11-17';
    const csat1530 = {
      date: csatDate,
      open: '10:00',
      close: '15:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1530.htm',
    };
    const csat1630 = {
      date: csatDate,
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/2028-csat-1630.htm',
    };
    const normalFake1630 = {
      date: normalDate,
      open: '10:00',
      close: '16:30',
      source: 'https://kind.krx.co.kr/external/2027/11/04/fake-normal-1630.htm',
    };

    const seedFreshMaster = (targetStore: Store) => {
      targetStore.saveMasters([
        {
          exchange: 'KOSPI',
          source: 'fixture',
          collectedAt: new Date().toISOString(),
          sha256: 'a'.repeat(64),
          rows: [
            {
              code: '005930',
              name: '삼성전자',
              isin: 'KR7005930003',
              kind: 'stock',
              exchange: 'KOSPI',
              group: 'ST',
              tradingHalted: false,
              liquidation: false,
            },
          ],
        },
      ]);
    };

    // ------------------------------------------------------------------------
    // [1] env 2027-11-18 10:00~15:30으로 고정한 승인에서 exchangeNoticeOrigin을 'env' → 'policy' 변조 또는 삭제한 뒤
    //     env 10:00~16:30 하에서 10:30 실행/재개 시 approvalBinding 불일치로 차단(모의 POST 0건 · paper_orders 0건)
    // ------------------------------------------------------------------------
    t.mock.timers.enable({ apis: ['Date'], now: new Date(`${csatDate}T09:20:00+09:00`) });
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(csat1530);

    const fEnv = fixture('success', 0, undefined, join(dir, 'env-source.sqlite'));
    Object.assign(fEnv.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });
    seedFreshMaster(fEnv.store);

    const envDraft = saveTradingDraft(fEnv.store, {
      expectedId: null,
      terms: {
        kind: 'once',
        date: csatDate,
        code: '005930',
        orderType: 'limit',
        maxQty: 1,
        maxAmount: 150_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: {
          ...defaultOncePolicy(csatDate),
          exchangeNotice: undefined,
          session: { open: '09:00', close: '16:30' },
        },
      },
    }).draft;
    const envPinned = fixTradingDraft(fEnv.store, fEnv.client, { kind: 'once', expectedId: envDraft.id }).draft;
    const envManifest = join(
      dir,
      'trading-runs',
      `approval-${envDraft.id}`,
      `approval-${envPinned.runId}.json`,
    );

    const envPrepared = readPreparedRun(envManifest, 'once');
    assert.ok('requestId' in envPrepared.config && 'policy' in envPrepared.config && envPrepared.config.policy);
    assert.equal(envPrepared.config.exchangeNoticeOrigin, 'env');
    assert.ok(approvalBinding(envPrepared.config)!.includes('"exchangeNoticeOrigin":"env"'));

    // env를 10:00~16:30으로 바꾸고 10:30 KST로 이동한 뒤, exchangeNoticeOrigin을 'policy'로 변조하거나 삭제해 시도
    process.env.KRX_EXCHANGE_NOTICE = JSON.stringify(csat1630);
    t.mock.timers.setTime(new Date(`${csatDate}T10:30:00+09:00`).getTime());

    const origEnvBytes = readFileSync(envManifest, 'utf8');
    for (const mutatedOrigin of ['policy', undefined] as const) {
      try {
        const parsed = JSON.parse(origEnvBytes);
        if (mutatedOrigin === undefined) delete parsed.config.exchangeNoticeOrigin;
        else parsed.config.exchangeNoticeOrigin = mutatedOrigin;
        writeFileSync(envManifest, JSON.stringify(parsed) + '\n', { mode: 0o600 });

        // (a) readPreparedRun 단계에서 원장 바인딩 불일치로 즉시 차단
        assert.throws(() => readPreparedRun(envManifest, 'once'), /고정 시 준비한 승인 원장이 아닙니다/);

        // (b) readPreparedRun을 우회해 직접 PaperBroker에 변조된 config를 전달해도 configurePaperRun 바인딩 대조에서 차단
        const directStore = new Store(envPrepared.path);
        try {
          assert.throws(
            () => new PaperBroker(directStore, fEnv.client, parsed.config as PaperApproval),
            /저장된 1회 승인과 실행 설정이 다릅니다/,
          );
          assert.equal(fEnv.count(), 0);
          assert.equal(directStore.paperOrders().length, 0);
        } finally {
          directStore.close();
        }
      } finally {
        writeFileSync(envManifest, origEnvBytes, { mode: 0o600 });
      }
    }

    // policy.exchangeNotice가 없는데 exchangeNoticeOrigin이 지정된 비정상 조합도 스키마 및 바인딩에서 거부
    assert.equal(
      preparedApprovalSchema.safeParse({
        ...envPrepared.config,
        policy: { ...envPrepared.config.policy, exchangeNotice: undefined },
        exchangeNoticeOrigin: 'policy',
      }).success,
      false,
    );
    assert.equal(
      strategyContractSchema.safeParse({
        contractId: randomUUID(),
        ledgerPath: join(dir, 'invalid-strat.sqlite'),
        accountFingerprint: fEnv.client.accountFingerprint(),
        strategyId: 's',
        revision: 1,
        code: '005930',
        fast: 2,
        slow: 3,
        qty: 1,
        startsAt: '2027-11-17T09:00:00+09:00',
        endsAt: '2027-11-17T15:00:00+09:00',
        maxOrderAmount: 100_000,
        maxAttempts: 1,
        maxTotalAmount: 100_000,
        sellPolicy: 'account',
        policy: { ...defaultStrategyPolicy(), exchangeNotice: undefined },
        exchangeNoticeOrigin: 'env',
      }).success,
      false,
    );
    assert.throws(
      () =>
        approvalBinding({
          ledgerPath: join(dir, 'invalid.sqlite'),
          accountFingerprint: fEnv.client.accountFingerprint(),
          assetKind: 'stock',
          policy: { ...defaultOncePolicy(normalDate), exchangeNotice: undefined },
          exchangeNoticeOrigin: 'env',
        }),
      /특별 개장일 공지 없이 출처를 지정할 수 없습니다/,
    );
    fEnv.store.close();

    // ------------------------------------------------------------------------
    // [2] 공지 없이 고정한 일반 평일(2027-11-17) 승인에 최상위 exchangeNotice: 10:00~16:30을 주입해도
    //     스키마에서 거부되며 15:45 실제 submit은 모의 POST 0건 · paper_orders 0건으로 차단됨!
    // ------------------------------------------------------------------------
    delete process.env.KRX_EXCHANGE_NOTICE;
    t.mock.timers.setTime(new Date(`${normalDate}T09:30:00+09:00`).getTime());

    const fNorm = fixture('success', 0, undefined, join(dir, 'norm-source.sqlite'));
    Object.assign(fNorm.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });
    seedFreshMaster(fNorm.store);

    const normDraft = saveTradingDraft(fNorm.store, {
      expectedId: null,
      terms: {
        kind: 'once',
        date: normalDate,
        code: '005930',
        orderType: 'limit',
        maxQty: 1,
        maxAmount: 150_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: {
          ...defaultOncePolicy(normalDate),
          exchangeNotice: undefined,
          session: { open: '09:00', close: '23:59' },
        },
      },
    }).draft;
    const normPinned = fixTradingDraft(fNorm.store, fNorm.client, { kind: 'once', expectedId: normDraft.id }).draft;
    const normManifest = join(
      dir,
      'trading-runs',
      `approval-${normDraft.id}`,
      `approval-${normPinned.runId}.json`,
    );
    const normPrepared = readPreparedRun(normManifest, 'once');
    assert.ok('requestId' in normPrepared.config);

    // 레거시 paperApprovalSchema와 configuredApproval 모두 최상위 exchangeNotice 주입을 엄격 거부(.strict())
    const legacyTopLevelNoticeResult = paperApprovalSchema.safeParse({
      date: normalDate,
      requestId: randomUUID(),
      code: '005930',
      exchangeNotice: normalFake1630,
    });
    assert.equal(legacyTopLevelNoticeResult.success, false);
    assert.ok(
      legacyTopLevelNoticeResult.error.issues.some(
        (issue) =>
          issue.code === 'unrecognized_keys' &&
          issue.path.length === 0 &&
          issue.keys.includes('exchangeNotice'),
      ),
      'paperApprovalSchema는 최상위(루트 경로) exchangeNotice를 unrecognized_keys 오류로 거부해야 합니다.',
    );

    const preparedTopLevelNoticeResult = preparedApprovalSchema.safeParse({
      ...normPrepared.config,
      exchangeNotice: normalFake1630,
    });
    assert.equal(preparedTopLevelNoticeResult.success, false);
    const hasUnrecognizedTopLevelExchangeNotice = (err: ZodError): boolean => {
      const unionIssue = err.issues.find(
        (issue) => issue.code === 'invalid_union' && issue.path.length === 0,
      );
      if (!unionIssue || unionIssue.code !== 'invalid_union') return false;
      const allBranchesRejectExchangeNotice =
        unionIssue.errors.length > 0 &&
        unionIssue.errors.every((branchIssues) =>
          branchIssues.some(
            (issue) =>
              issue.code === 'unrecognized_keys' &&
              issue.path.length === 0 &&
              issue.keys.includes('exchangeNotice'),
          ),
        );
      const configuredBranchRejectsOnlyExchangeNotice = unionIssue.errors.some((branchIssues) =>
        branchIssues.some(
          (issue) =>
            issue.code === 'unrecognized_keys' &&
            issue.path.length === 0 &&
            issue.keys.length === 1 &&
            issue.keys[0] === 'exchangeNotice',
        ),
      );
      return allBranchesRejectExchangeNotice && configuredBranchRejectsOnlyExchangeNotice;
    };
    assert.ok(
      hasUnrecognizedTopLevelExchangeNotice(preparedTopLevelNoticeResult.error),
      'preparedApprovalSchema는 최상위(루트 경로) exchangeNotice 주입을 unrecognized_keys("exchangeNotice")로 거부해야 합니다.',
    );
    // 하위 경로(policy.*)의 비인식 키 변이는 최상위 exchangeNotice 거부 매처를 통과하지 않아야 한다.
    assert.ok('policy' in normPrepared.config && normPrepared.config.policy);
    const nestedPolicyExtraResult = preparedApprovalSchema.safeParse({
      ...normPrepared.config,
      policy: {
        ...normPrepared.config.policy,
        exchangeNotice: undefined,
        unexpectedPolicyKey: true,
      },
    });
    assert.equal(nestedPolicyExtraResult.success, false);
    assert.equal(hasUnrecognizedTopLevelExchangeNotice(nestedPolicyExtraResult.error), false);

    // [R3 Minor 2] 실제 exchangeNotice unrecognized_keys 이슈의 path만 ['policy']로 이동한 3종 변이도 모두 거부해야 한다.
    const origIssues = preparedTopLevelNoticeResult.error.issues;
    const mutatedOuterPathErr = new ZodError(
      origIssues.map((issue) => ({ ...issue, path: ['policy'] })),
    );
    assert.equal(hasUnrecognizedTopLevelExchangeNotice(mutatedOuterPathErr), false);

    const mutatedAllBranchPathErr = new ZodError(
      origIssues.map((issue) =>
        issue.code === 'invalid_union' && !('matches' in issue)
          ? {
              ...issue,
              errors: issue.errors.map((branch) =>
                branch.map((bIssue) => ({ ...bIssue, path: ['policy'] })),
              ),
            }
          : issue,
      ),
    );
    assert.equal(hasUnrecognizedTopLevelExchangeNotice(mutatedAllBranchPathErr), false);

    const mutatedConfiguredBranchPathErr = new ZodError(
      origIssues.map((issue) =>
        issue.code === 'invalid_union' && !('matches' in issue)
          ? {
              ...issue,
              errors: issue.errors.map((branch) =>
                branch.map((bIssue) =>
                  bIssue.code === 'unrecognized_keys' &&
                  bIssue.keys.length === 1 &&
                  bIssue.keys[0] === 'exchangeNotice'
                    ? { ...bIssue, path: ['policy'] }
                    : bIssue,
                ),
              ),
            }
          : issue,
      ),
    );
    assert.equal(hasUnrecognizedTopLevelExchangeNotice(mutatedConfiguredBranchPathErr), false);

    const normRunStore = new Store(normPrepared.path);
    try {
      assert.throws(
        () =>
          new PaperBroker(normRunStore, fNorm.client, {
            ...normPrepared.config,
            exchangeNotice: normalFake1630,
          } as unknown as PaperApproval),
        (err: unknown) =>
          err instanceof ZodError &&
          hasUnrecognizedTopLevelExchangeNotice(err) &&
          /"code":\s*"unrecognized_keys"/.test(err.message) &&
          /Unrecognized key:\s*\\"exchangeNotice\\"/.test(err.message),
      );

      // 정상 평일 승인 설정으로 15:45 KST에 실제 submit 호출 시 평시 정규장(15:30 마감) 밖이므로 모의 POST 0건 · paper_orders 0건 차단
      t.mock.timers.setTime(new Date(`${normalDate}T15:45:00+09:00`).getTime());
      const normBroker = new PaperBroker(
        normRunStore,
        fNorm.client,
        normPrepared.config,
        undefined,
        normPrepared.checkInstrument,
      );
      await assert.rejects(
        normBroker.submit({
          requestId: normPrepared.config.requestId,
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
        /시간창 밖/,
      );
      assert.equal(fNorm.count(), 0);
      assert.equal(fNorm.requests.length, 0);
      assert.equal(normRunStore.paperOrders().length, 0);
    } finally {
      normRunStore.close();
      fNorm.store.close();
    }

    // ------------------------------------------------------------------------
    // [3] 레거시 policy.exchangeNotice 승인(exchangeNoticeOrigin 없음) 및 UI('policy') 승인의 approvalBinding이
    //     origin/main과 바이트 단위로 100% 동일하며 재개·주문이 정상 통과함!
    // ------------------------------------------------------------------------
    t.mock.timers.setTime(new Date(`${csatDate}T10:30:00+09:00`).getTime());
    const fLeg = fixture('success', 0, undefined, join(dir, 'leg-source.sqlite'));
    Object.assign(fLeg.response, {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      quoteFields: { stck_shrn_iscd: '005930', sltr_yn: 'N' },
    });
    seedFreshMaster(fLeg.store);

    const uiDraft = saveTradingDraft(fLeg.store, {
      expectedId: null,
      terms: {
        kind: 'once',
        date: csatDate,
        code: '005930',
        orderType: 'limit',
        maxQty: 1,
        maxAmount: 150_000,
        allowExistingHolding: false,
        cancelProbe: false,
        policy: {
          ...defaultOncePolicy(csatDate),
          exchangeNotice: csat1630,
          session: { open: '10:00', close: '16:30' },
        },
      },
    }).draft;
    const uiPinned = fixTradingDraft(fLeg.store, fLeg.client, { kind: 'once', expectedId: uiDraft.id }).draft;
    const uiManifest = join(
      dir,
      'trading-runs',
      `approval-${uiDraft.id}`,
      `approval-${uiPinned.runId}.json`,
    );
    const uiPrepared = readPreparedRun(uiManifest, 'once');
    assert.ok('requestId' in uiPrepared.config && 'policy' in uiPrepared.config && uiPrepared.config.policy);
    assert.equal(uiPrepared.config.exchangeNoticeOrigin, 'policy');

    const originMainBinding = JSON.stringify([
      uiPrepared.config.ledgerPath,
      uiPrepared.config.accountFingerprint,
      false,
      'settings-v2',
      'stock',
      oncePolicy.parse(uiPrepared.config.policy),
    ]);
    assert.equal(approvalBinding(uiPrepared.config), originMainBinding);

    // exchangeNoticeOrigin 필드가 없는 업그레이드 전 레거시 매니페스트로 변환해도 바이트 단위 바인딩 100% 일치 및 재개 통과
    const legJson = JSON.parse(readFileSync(uiManifest, 'utf8'));
    delete legJson.config.exchangeNoticeOrigin;
    writeFileSync(uiManifest, JSON.stringify(legJson) + '\n', { mode: 0o600 });
    assert.equal(approvalBinding(legJson.config), originMainBinding);

    const legReopened = readPreparedRun(uiManifest, 'once');
    assert.ok('requestId' in legReopened.config);
    const legRunStore = new Store(legReopened.path);
    try {
      const legBroker = new PaperBroker(
        legRunStore,
        fLeg.client,
        legReopened.config,
        undefined,
        legReopened.checkInstrument,
      );
      const legOrder = await legBroker.submit({
        requestId: legReopened.config.requestId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(legOrder.status, 'accepted');
      assert.equal(fLeg.count(), 1);
    } finally {
      legRunStore.close();
      fLeg.store.close();
    }
  } finally {
    t.mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
    if (prevEnvNotice === undefined) delete process.env.KRX_EXCHANGE_NOTICE;
    else process.env.KRX_EXCHANGE_NOTICE = prevEnvNotice;
  }
});
