import { portfolioValue } from '../shared/portfolio.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KisClient } from '../server/kis.ts';
import { KisNotSent } from '../server/kis.ts';
import { randomUUID } from 'node:crypto';

const credentials = { key: 'fixture-key', secret: 'fixture-secret', account: '00000000', product: '01' };
const empty = { rt_cd: '0', output1: [], output2: [{ dnca_tot_amt: '1000000', tot_evlu_amt: '1071000' }] };
test('settings distinguishes missing and invalid injection without treating presence as authentication', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; throw new Error('must not send'); };
  const missing = new KisClient({ ...credentials, key: '' }, transport, 0);
  assert.equal(missing.connection().injection?.phase, 'missing');
  assert.deepEqual(missing.connection().injection?.missing, ['KIS_APP_KEY']);
  await assert.rejects(missing.balance(), /환경변수/);
  assert.equal(missing.connection().failure?.kind, 'missing');
  assert.equal(missing.connection().authentication?.phase, 'unverified');
  const invalid = new KisClient({ ...credentials, account: 'bad' }, transport, 0);
  assert.equal(invalid.connection().injection?.phase, 'invalid');
  await assert.rejects(invalid.balance()); assert.equal(invalid.connection().failure?.kind, 'invalid');
  const present = new KisClient(credentials, transport, 0).connection();
  assert.equal(present.injection?.phase, 'present'); assert.equal(present.authentication?.phase, 'unverified');
  assert.equal(present.connected, false); assert.equal(calls, 0);
});

test('settings shows authentication only after its response and balance only after every page', async () => {
  let releaseToken!: (response: Response) => void, releasePage!: (response: Response) => void, pages = 0;
  const token = new Promise<Response>(resolve => { releaseToken = resolve; }), secondPage = new Promise<Response>(resolve => { releasePage = resolve; });
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return token;
    if (++pages === 1) return Response.json({ ...empty, ctx_area_fk100: 'next', ctx_area_nk100: 'one' }, { headers: { tr_cont: 'M' } });
    return secondPage;
  }, 0);
  const pending = client.balance();
  assert.equal(client.connection().authentication?.phase, 'loading');
  assert.equal(client.connection().connected, false); assert.equal(client.connection().balance, undefined);
  releaseToken(Response.json({ access_token: 'fixture-token', expires_in: 86400 }));
  await new Promise(resolve => setImmediate(resolve));
  const middle = client.connection(); assert.equal(middle.authentication?.phase, 'ready');
  assert.equal(middle.status.phase, 'loading'); assert.equal(middle.status.pages, 1); assert.equal(middle.balance, undefined);
  assert.equal(middle.connected, false); assert.ok(middle.authentication?.lastSuccessAt);
  releasePage(Response.json(empty));
  const result = await pending; assert.equal(result.connected, true); assert.equal(result.status.pages, 2);
});

test('settings classifies authentication and account failures without echoing upstream fields', async () => {
  const cases = [
    { response: () => Response.json({ error_code: 'EGW00103', error_description: 'fixture-secret' }), kind: 'permission' },
    { response: () => new Response('fixture-secret', { status: 403 }), kind: 'permission' },
    { response: () => new Response('fixture-token', { status: 429 }), kind: 'rate-limit' },
    { response: () => Response.json({ error_code: 'EGW00133', error_description: 'fixture-secret' }, { status: 403 }), kind: 'rate-limit' },
    { response: () => Response.json({ rt_cd: '1', msg_cd: 'EGW00201', msg1: 'fixture-secret' }, { status: 500 }), kind: 'rate-limit' },
    { response: () => { throw new Error('fixture-key fixture-token'); }, kind: 'network' },
    { response: () => new Response('fixture-key', { status: 503 }), kind: 'upstream' },
    { response: () => new Response('fixture-secret'), kind: 'contract' },
    { response: () => Response.json({ rt_cd: '1', msg_cd: credentials.account, msg1: 'fixture-secret' }), kind: 'rejected' },
  ];
  for (const stage of ['authentication', 'balance']) for (const row of cases) {
    const client = new KisClient(credentials, async url => stage === 'balance' && String(url).endsWith('/tokenP') ? Response.json({ access_token: 'fixture-token', expires_in: 86400 }) : row.response(), 0);
    await assert.rejects(client.balance()); const state = client.connection();
    assert.equal(state.failure?.kind, row.kind, `${stage}: ${row.kind}`);
    assert.equal(state.authentication?.phase, stage === 'authentication' ? 'error' : 'ready');
    assert.equal(state.connected, false); assert.equal(state.balance, undefined);
    for (const value of ['fixture-key', 'fixture-secret', 'fixture-token', credentials.account]) assert.ok(!JSON.stringify(state).includes(value));
  }
});

test('settings exposes expiration and issuance cooldown then recovers with a new actual response', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 }); let expired = false, tokens = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) { tokens++; return Response.json({ access_token: 'fixture-token', expires_in: 120 }); }
    return expired ? Response.json({ rt_cd: '1', msg_cd: 'EGW00123' }, { status: 500 }) : Response.json(empty);
  }, 0);
  await client.balance(); expired = true; t.mock.timers.tick(1);
  await assert.rejects(client.balance());
  assert.equal(client.connection().authentication?.phase, 'expired');
  assert.equal(client.connection().failure?.kind, 'expired');
  assert.ok(client.connection().authentication?.retryAt); assert.equal(tokens, 1);
  expired = false; t.mock.timers.tick(60_000);
  const recovered = await client.balance(); assert.equal(tokens, 2);
  assert.equal(recovered.authentication?.phase, 'ready'); assert.equal(recovered.failure, null);
  assert.equal(recovered.authentication?.retryAt, null);
  t.mock.timers.tick(60_001); assert.equal(client.connection().authentication?.phase, 'expired');
});

test('invalid token validity cannot be cached or turn a later balance check into success', async () => {
  let balanceReads = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 1e20 });
    balanceReads++; return Response.json(empty);
  }, 0);
  await assert.rejects(client.balance());
  await assert.rejects(client.balance());
  assert.equal(client.connection().failure?.kind, 'contract');
  assert.equal(client.connection().authentication.phase, 'error');
  assert.equal(client.connection().connected, false); assert.equal(balanceReads, 0);
});

test('an old queued request expiring after renewal cannot overwrite the new authentication success', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let expired = false, tokens = 0, scheduled = false, second!: Promise<unknown>, trigger!: () => void;
  const triggered = new Promise<void>(resolve => { trigger = resolve; }); const events: string[] = [];
  const client = new KisClient(credentials, async (url, init) => {
    if (String(url).endsWith('/tokenP')) { events.push(`token-${++tokens}`); return Response.json({ access_token: `token-${tokens}`, expires_in: 86400 }); }
    const token = new Headers(init?.headers).get('authorization');
    if (expired && token === 'Bearer token-1') {
      events.push('old-token-expired');
      if (!scheduled) {
        scheduled = true; let microtasks = 5;
        const startConcurrentRead = () => { if (microtasks-- > 0) queueMicrotask(startConcurrentRead); else { second = client.quote('005930'); trigger(); } };
        queueMicrotask(startConcurrentRead);
      }
      return new Response('', { status: 401 });
    }
    return Response.json(String(url).includes('inquire-balance') ? empty : { rt_cd: '0', output: { stck_prpr: '70000', prdy_ctrt: '1', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' } });
  }, 0);
  await client.balance(); t.mock.timers.tick(60_001); expired = true;
  const first = client.balance(); await triggered; await Promise.all([first, second]);
  assert.ok(events.lastIndexOf('old-token-expired') > events.indexOf('token-2'));
  assert.equal(tokens, 2); assert.equal(client.connection().authentication.phase, 'ready');
  assert.equal(client.connection().authentication.failure, null); assert.equal(client.connection().status.phase, 'ready');
});

test('KIS uses only VTS, caches token, paginates, removes zero holdings, never exposes credentials', async () => {
  const calls: { url: string; init?: RequestInit }[] = []; let page = 0;
  const transport: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    assert.ok(String(url).startsWith('https://openapivts.koreainvestment.com:29443/')); assert.equal(init?.redirect, 'error');
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    page += 1;
    if (page === 1) return Response.json({ ...empty, ctx_area_fk100: 'next', ctx_area_nk100: 'one' }, { headers: { tr_cont: 'M' } });
    return Response.json({ ...empty, output1: [{ pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', pchs_avg_pric: '70000', prpr: '71000' }, { pdno: '000660', prdt_name: 'SK하이닉스', hldg_qty: '0', pchs_avg_pric: '0', prpr: '0' }] });
  };
  const client = new KisClient(credentials, transport, 0); const result = await client.balance(); await client.balance();
  assert.equal(result.balance?.positions.length, 1); assert.equal(result.balance?.cash, 1000000);
  assert.equal(result.balance?.totalEquity, 1071000);
  assert.equal(calls.filter(c => c.url.endsWith('/tokenP')).length, 1);
  assert.ok(calls[2].url.includes('CTX_AREA_NK100=one'));
  assert.equal(JSON.stringify(result).includes('fixture-'), false);
});
test('token acquisition failure before an order is classified as not sent', async () => {
  let orders = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/order-cash')) orders++;
    return Response.json({ invalid: 'token response' });
  }, 0);
  await assert.rejects(client.submit({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: randomUUID() }), KisNotSent);
  assert.equal(orders, 0);
});
test('KIS repeated pagination and incomplete response fail closed', async () => {
  const client = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? Response.json({ access_token: 'token', expires_in: 300 }) : Response.json({ ...empty, ctx_area_fk100: 'same', ctx_area_nk100: 'same' }, { headers: { tr_cont: 'M' } }), 0);
  await assert.rejects(client.balance(), /반복/);
  const incomplete = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? Response.json({ access_token: 'token', expires_in: 300 }) : Response.json({ rt_cd: '0', output1: [] }), 0);
  await assert.rejects(incomplete.balance(), /계약/);
});
test('KIS errors do not echo raw upstream messages or tokens, missing secrets make no request', async () => {
  const bad = new KisClient(credentials, async () => Response.json({ rt_cd: '1', msg_cd: 'EGW00123', msg1: 'fixture-secret fixture-token' }), 0);
  await assert.rejects(bad.balance(), error => error instanceof Error && error.message.includes('EGW00123') && !error.message.includes('fixture'));
  const missing = new KisClient({ ...credentials, key: '' }, async () => { assert.fail('must not send'); }, 0);
  await assert.rejects(missing.balance(), /환경변수/);
});
test('pre-send guard runs after pacing and blocks broker mutation when halted', async () => {
  let mutations = 0, halted = false;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) { setTimeout(() => { halted = true; }, 5); return Response.json({ access_token: 'token', expires_in: 300 }); }
    mutations += 1; return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
  }, 50);
  await assert.rejects(client.submit({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: randomUUID() }, () => { if (halted) throw new KisNotSent('halted'); }), /halted/);
  assert.equal(mutations, 0);
});

test('account status distinguishes loading, complete, stale and partial without replacing last good money', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let fail = false, page = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    page++;
    if (fail && page % 2 === 0) return new Response('<html>fixture-secret</html>', { status: 502 });
    return Response.json({ ...empty, ctx_area_fk100: 'next', ctx_area_nk100: 'one' }, { headers: { tr_cont: fail ? 'M' : '' } });
  }, 0);
  assert.equal(client.connection().status.phase, 'disconnected');
  const pending = client.balance(); assert.equal(client.connection().status.phase, 'loading');
  const good = await pending;
  assert.equal(good.status.phase, 'ready'); assert.equal(good.status.complete, true); assert.equal(good.status.pages, 1);
  t.mock.timers.tick(60_001);
  assert.equal(client.connection().status.phase, 'stale'); assert.equal(client.connection().connected, false);
  fail = true; page = 0;
  await assert.rejects(client.balance(), /502/);
  const partial = client.connection();
  assert.equal(partial.status.phase, 'partial'); assert.equal(partial.status.complete, false); assert.equal(partial.status.pages, 1);
  assert.equal(partial.status.lastSuccessAt, good.status.lastSuccessAt); assert.notEqual(partial.status.observedAt, good.status.observedAt);
  assert.equal(partial.balance?.cash, 1_000_000); assert.equal(partial.connected, false);
  assert.ok(!JSON.stringify(partial).includes('fixture-'));
  fail = false;
  assert.equal((await client.balance()).status.phase, 'ready');
});

test('first partial balance has no fabricated zero balance and concurrent checks share the whole query', async () => {
  let auth = 0, calls = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) { auth++; return Response.json({ access_token: 'token', expires_in: 86400 }); }
    if (++calls === 2) throw new Error('fixture-secret');
    return Response.json({ ...empty, ctx_area_fk100: 'next', ctx_area_nk100: 'one' }, { headers: { tr_cont: 'M' } });
  }, 0);
  const results = await Promise.allSettled([client.balance(), client.balance(), client.balance()]);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.equal(auth, 1); assert.equal(calls, 2);
  assert.equal(client.connection().status.phase, 'partial'); assert.equal(client.connection().balance, undefined);
});

test('authentication refresh retries reads once, shares renewal and enforces the issuance cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let auth = 0, reads = 0, expire = false;
  const client = new KisClient(credentials, async (url, init) => {
    if (String(url).endsWith('/tokenP')) { auth++; return Response.json({ access_token: `token-${auth}`, expires_in: 86400 }); }
    reads++;
    const token = new Headers(init?.headers).get('authorization');
    if (expire && token === 'Bearer token-1') return Response.json({ rt_cd: '1', msg_cd: 'EGW00123', msg1: 'fixture-secret' });
    return Response.json(empty);
  }, 0);
  await client.balance(); t.mock.timers.tick(60_001); expire = true;
  await Promise.all([client.balance(), client.balance()]);
  assert.equal(auth, 2); assert.equal(reads, 3); assert.equal(client.connection().status.phase, 'ready');

  let badAuth = 0, badReads = 0;
  const rejected = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) { badAuth++; return Response.json({ access_token: `bad-${badAuth}`, expires_in: 86400 }); }
    badReads++;
    return new Response('', { status: 401 });
  }, 0);
  await assert.rejects(rejected.balance(), /만료되거나 거부/);
  assert.equal(badAuth, 1); assert.equal(badReads, 1);
  await assert.rejects(rejected.balance(), /만료되거나 거부/); assert.equal(badAuth, 1);
  t.mock.timers.tick(60_001);
  await assert.rejects(rejected.balance(), /만료되거나 거부/);
  assert.equal(badAuth, 2); assert.equal(badReads, 2);
});

test('expired access token renews once and failed token issuance is not hammered', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let auth = 0;
  const client = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? (auth++, Response.json({ access_token: 'token', expires_in: 120 })) : Response.json(empty), 0);
  await client.balance(); await client.balance(); assert.equal(auth, 1);
  t.mock.timers.tick(60_001);
  await Promise.all([client.balance(), client.balance()]); assert.equal(auth, 2);
  let failed = 0;
  const bad = new KisClient(credentials, async () => { failed++; return new Response('fixture-secret', { status: 503 }); }, 0);
  await assert.rejects(bad.balance(), /503/); await assert.rejects(bad.balance(), /503/);
  assert.equal(failed, 1);
});

test('all KIS endpoints share pacing; reads do not retry 429 or 5xx and POST never retries auth failures', async () => {
  const starts: number[] = []; let auth = 0;
  const client = new KisClient(credentials, async url => {
    starts.push(performance.now());
    if (String(url).endsWith('/tokenP')) { auth++; return Response.json({ access_token: 'token', expires_in: 86400 }); }
    return new Response('fixture-secret', { status: String(url).includes('order-cash') ? 401 : String(url).includes('itemchartprice') ? 503 : 429 });
  }, 20);
  const results = await Promise.allSettled([client.balance(), client.quote('005930'), client.bars('005930')]);
  assert.ok(results.every(r => r.status === 'rejected'));
  assert.equal(auth, 1); assert.equal(starts.length, 4);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 20, `transport spacing: ${starts[i] - starts[i - 1]}ms`);
  await assert.rejects(client.submit({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: randomUUID() }), /401/);
  assert.equal(starts.length, 5); assert.equal(auth, 1);
  assert.ok(starts[4] - starts[3] >= 20, `POST spacing: ${starts[4] - starts[3]}ms`);
});

test('pacing starts at transport after a slow pre-send guard, including a subsequent daily page', async () => {
  const starts: number[] = [];
  const client = new KisClient(credentials, async url => {
    starts.push(performance.now());
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86400 });
    if (String(url).endsWith('/order-cash')) return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
    return Response.json({ rt_cd: '0', output2: [] });
  }, 20);
  await client.submit({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: randomUUID() }, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40); });
  await client.dailyPage({ id: randomUUID(), code: '005930', from: '20260102', to: '20260102', adjustment: 'raw' }, '20260102', '20260102');
  assert.equal(starts.length, 3); assert.ok(starts[2] - starts[1] >= 20, `transport spacing: ${starts[2] - starts[1]}ms`);
});

for (const scenario of ['early timer', 'wall clock jump', 'synchronous dispatch'] as const) {
  test(`pacing preserves the full interval with ${scenario}`, async t => {
    let now = 0.75, wallOffset = 0, wakes = 0;
    const starts: number[] = [];
    t.mock.method(Date, 'now', () => 1_800_000_000_000 + Math.floor(now) + wallOffset);
    t.mock.method(performance, 'now', () => now);
    t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => {
      now += scenario === 'early timer' && ++wakes === 2 ? 19.5 : Math.max(1, Math.trunc(delay));
      queueMicrotask(callback);
    });
    const client = new KisClient(credentials, url => {
      const order = String(url).endsWith('/order-cash');
      if (order && scenario === 'synchronous dispatch') now += 7;
      starts.push(now);
      if (order && scenario === 'wall clock jump') wallOffset += 60_000;
      const body = String(url).endsWith('/tokenP') ? { access_token: 'token', expires_in: 86400 }
        : order ? { rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } }
          : { rt_cd: '0', output2: [] };
      return Promise.resolve(Response.json(body));
    }, 20);
    await client.submit({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: randomUUID() }, () => { now += 40; });
    await client.dailyPage({ id: randomUUID(), code: '005930', from: '20260102', to: '20260102', adjustment: 'raw' }, '20260102', '20260102');
    assert.equal(starts.length, 3);
    assert.equal(starts[0], 0.75, 'first transport has no prior pacing deadline');
    for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 20, `${scenario}: ${starts[i] - starts[i - 1]}ms`);
  });
}

test('pacing survives a synchronous transport failure without replaying POST or blocking the queue', async t => {
  let now = 0;
  const starts: number[] = [], paths: string[] = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => { now += delay; queueMicrotask(callback); });
  const client = new KisClient(credentials, url => {
    paths.push(String(url)); starts.push(now);
    if (String(url).endsWith('/tokenP')) return Promise.resolve(Response.json({ access_token: 'token', expires_in: 86400 }));
    if (String(url).endsWith('/order-cash')) { now += 7; throw new Error('fixture transport failure'); }
    return Promise.resolve(Response.json({ rt_cd: '0', output2: [] }));
  }, 20);
  await assert.rejects(client.submit({ code: '005930', side: 'buy', qty: 1, price: 70000, requestId: randomUUID() }), /통신 실패/);
  await client.dailyPage({ id: randomUUID(), code: '005930', from: '20260102', to: '20260102', adjustment: 'raw' }, '20260102', '20260102');
  assert.equal(paths.filter(path => path.endsWith('/order-cash')).length, 1);
  assert.deepEqual(starts, [0, 20, 47]);
});

test('pacing does not add a second interval after a slow transport response', async t => {
  const realTimeout = setTimeout;
  let now = 0;
  const starts: number[] = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay: number) => { if (delay === 120_000) return realTimeout(callback, delay); now += delay; queueMicrotask(callback); });
  const client = new KisClient(credentials, async url => {
    starts.push(now);
    await Promise.resolve();
    now += 100;
    return Response.json(String(url).endsWith('/tokenP') ? { access_token: 'token', expires_in: 86400 } : empty);
  }, 20);
  await client.balance();
  assert.deepEqual(starts, [0, 100]);
});

test('quote requests coalesce and keep their observation time until the refresh interval; order checks bypass cache', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let quotes = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86400 });
    quotes++;
    return Response.json({ rt_cd: '0', output: { stck_prpr: '70000', prdy_ctrt: '1', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' } });
  }, 0);
  const [first, concurrent] = await Promise.all([client.quote('005930'), client.quote('005930')]);
  t.mock.timers.tick(2999); const cached = await client.quote('005930');
  assert.equal(quotes, 1); assert.equal(first.receivedAt, concurrent.receivedAt); assert.equal(cached.receivedAt, first.receivedAt);
  t.mock.timers.tick(1); assert.notEqual((await client.quote('005930')).receivedAt, first.receivedAt); assert.equal(quotes, 2);
  await client.quote('005930', true); assert.equal(quotes, 3);
});

test('balance page cap and duplicate holdings cannot become a complete balance', async () => {
  let page = 0;
  const capped = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? Response.json({ access_token: 'token', expires_in: 86400 }) : Response.json({ ...empty, ctx_area_fk100: String(++page), ctx_area_nk100: 'next' }, { headers: { tr_cont: 'M' } }), 0);
  await assert.rejects(capped.balance(), /전체 페이지/); assert.equal(page, 50); assert.equal(capped.connection().status.complete, false); assert.equal(capped.connection().balance, undefined);
  page = 0;
  const duplicate = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? Response.json({ access_token: 'token', expires_in: 86400 }) : Response.json({ ...empty, ctx_area_fk100: String(++page), output1: [{ pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', pchs_avg_pric: '70000', prpr: '71000' }] }, { headers: { tr_cont: page === 1 ? 'M' : '' } }), 0);
  await assert.rejects(duplicate.balance(), /중복/); assert.equal(duplicate.connection().status.phase, 'partial');
});

test('a second auth failure stops after one replay and changed page totals remain partial', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let tokens = 0, reads = 0, reject = false;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) { tokens++; return Response.json({ access_token: `token-${tokens}`, expires_in: 86400 }); }
    reads++; return reject ? new Response('', { status: 401 }) : Response.json(empty);
  }, 0);
  await client.balance(); t.mock.timers.tick(60_001); reject = true;
  await assert.rejects(client.balance(), /만료되거나 거부/); assert.equal(tokens, 2); assert.equal(reads, 3);
  await assert.rejects(client.balance(), /만료되거나 거부/); assert.equal(tokens, 2); assert.equal(reads, 3);
  let page = 0;
  const changed = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? Response.json({ access_token: 'token', expires_in: 86400 }) : Response.json({ ...empty, output2: [{ dnca_tot_amt: String(++page), tot_evlu_amt: '1000000' }], ctx_area_fk100: 'next' }, { headers: { tr_cont: page === 1 ? 'M' : '' } }), 0);
  await assert.rejects(changed.balance(), /합계가 바뀌/); assert.equal(changed.connection().balance, undefined); assert.equal(changed.connection().status.phase, 'partial');
});

test('global pending bound rejects excess reads before transport instead of accumulating an unlimited queue', async () => {
  let reads = 0, release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86400 });
    reads++; await gate;
    return Response.json({ rt_cd: '0', output: { stck_prpr: '70000', prdy_ctrt: '1', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' } });
  }, 0);
  const pending = Promise.allSettled(Array.from({ length: 35 }, (_, i) => client.quote(String(i).padStart(6, '0'))));
  await new Promise(resolve => setImmediate(resolve)); release!();
  const results = await pending; assert.equal(reads, 30); assert.equal(results.filter(r => r.status === 'rejected').length, 5);
  assert.equal((await client.quote('005930')).price, 70000);
});

test('fresh balance waits for a prior display query then performs its own account read', async () => {
  let reads = 0, release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86400 });
    const cash = String(++reads * 10000); if (reads === 1) await gate;
    return Response.json({ ...empty, output2: [{ dnca_tot_amt: cash, tot_evlu_amt: cash }] });
  }, 0);
  const prior = client.balance(); await new Promise(resolve => setImmediate(resolve));
  const fresh = client.balance(true); release!();
  assert.equal((await prior).balance?.cash, 10000); assert.equal((await fresh).balance?.cash, 20000); assert.equal(reads, 2);
});

test('token issuance rejected by queue capacity does not start an unsent authentication cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let release: (() => void) | undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 120 });
    if (String(url).includes('inquire-balance')) return Response.json(empty);
    await gate; return Response.json({ rt_cd: '0', output: { stck_prpr: '70000', prdy_ctrt: '1', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' } });
  }, 0);
  const reads = Promise.all(Array.from({ length: 30 }, (_, i) => client.quote(String(i).padStart(6, '0'))));
  await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(60_001);
  await assert.rejects(client.balance(), /대기가 많습니다/);
  release!(); await reads;
  assert.equal((await client.balance()).status.phase, 'ready');
});

test('concurrent endpoints with an expired token share one renewal and replay each read once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let auth = 0, reads = 0, expired = false;
  const client = new KisClient(credentials, async (url, init) => {
    if (String(url).endsWith('/tokenP')) { auth++; return Response.json({ access_token: `token-${auth}`, expires_in: 86400 }); }
    reads++;
    if (expired && new Headers(init?.headers).get('authorization') === 'Bearer token-1') return new Response('', { status: 401 });
    if (String(url).includes('inquire-balance')) return Response.json(empty);
    return Response.json({ rt_cd: '0', output: { stck_prpr: '70000', prdy_ctrt: '1', stck_mxpr: '91000', stck_llam: '49000', aspr_unit: '100', temp_stop_yn: 'N' } });
  }, 0);
  await client.balance(); t.mock.timers.tick(60_001); expired = true;
  const [balance, quote] = await Promise.all([client.balance(), client.quote('005930')]);
  assert.equal(balance.status.phase, 'ready'); assert.equal(quote.price, 70000); assert.equal(auth, 2); assert.equal(reads, 5);
});

test('failed renewal retains its latest safe failure rather than an older unauthorized response', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 }); let tokens = 0, expired = false;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return ++tokens === 1 ? Response.json({ access_token: 'token', expires_in: 86400 }) : new Response('fixture-secret', { status: 503 });
    return expired ? new Response('', { status: 401 }) : Response.json(empty);
  }, 0);
  await client.balance(); t.mock.timers.tick(60_001); expired = true;
  await assert.rejects(client.balance(), /503/); await assert.rejects(client.balance(), /503/); assert.equal(tokens, 2);
});

test('portfolio balance keeps every page once and represents missing or zero prices as unavailable', async () => {
  let page = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86400 });
    page++;
    const row = (code: string, qty: string, price?: string | null) => ({ pdno: code, prdt_name: code, hldg_qty: qty, pchs_avg_pric: '100', prpr: price });
    return Response.json({ ...empty, output1: page === 1 ? [row('005930', '2', '110'), row('000660', '0', '0')] : [row('069500', '3'), row('035420', '1', ''), row('035720', '1', null), row('005380', '1', '0')], ctx_area_fk100: 'next', ctx_area_nk100: 'page' }, { headers: { tr_cont: page === 1 ? 'M' : '' } });
  }, 0);
  const result = await client.balance();
  assert.equal(result.status.pages, 2); assert.equal(result.status.complete, true);
  assert.deepEqual(result.balance?.positions.map(p => [p.code, p.qty, p.price]), [['005930', 2, 110], ['069500', 3, null], ['035420', 1, null], ['035720', 1, null], ['005380', 1, null]]);
  assert.equal(result.balance?.cash, 1000000);
});

test('portfolio sums priced holdings from all pages without duplicating account cash', async () => {
  let page = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'token', expires_in: 86400 });
    page++;
    return Response.json({ rt_cd: '0', output2: [{ dnca_tot_amt: '1000', tot_evlu_amt: '2000' }], output1: [{ pdno: page === 1 ? '005930' : '000660', prdt_name: '종목', hldg_qty: page === 1 ? '2' : '4', pchs_avg_pric: page === 1 ? '100' : '200', prpr: page === 1 ? '150' : '175' }], ctx_area_fk100: 'next', ctx_area_nk100: 'page' }, { headers: { tr_cont: page === 1 ? 'M' : '' } });
  }, 0);
  const { balance, status } = await client.balance();
  assert.equal(status.pages, 2); assert.equal(balance!.positions.length, 2);
  const p = portfolioValue(balance!.cash, balance!.positions);
  assert.equal(p.total, 2000); assert.equal(p.invested, 1000); assert.equal(p.profit, 0); assert.equal(p.cashWeight, 50);
});

test('malformed balance prices still reject the response and preserve the last complete balance', async () => {
  let price = '150';
  const client = new KisClient(credentials, async url => String(url).endsWith('/tokenP') ? Response.json({ access_token: 'token', expires_in: 86400 }) : Response.json({ ...empty, output1: [{ pdno: '005930', prdt_name: '삼성전자', hldg_qty: '1', pchs_avg_pric: '100', prpr: price }] }), 0);
  await client.balance();
  for (price of ['-1', 'bad', 'NaN']) {
    await assert.rejects(client.balance(), /계약/);
    assert.equal(client.connection().balance!.positions[0].price, 150);
    assert.equal(client.connection().status.complete, false);
  }
});

test('keys with whitespace or control characters are classified as invalid without sending requests', async () => {
  let calls = 0;
  const transport: typeof fetch = async () => { calls++; throw new Error('must not send'); };
  for (const malformed of ['fixture-key\n', ' fixture-key', 'fixture\rkey', 'fixture\x00key']) {
    const client = new KisClient({ ...credentials, key: malformed }, transport, 0);
    assert.equal(client.configured(), false);
    assert.equal(client.connection().injection.phase, 'invalid');
    await assert.rejects(client.balance(), /계좌 형식/);
    assert.equal(client.connection().failure?.kind, 'invalid');
  }
  const secretClient = new KisClient({ ...credentials, secret: 'fixture-secret\r\n' }, transport, 0);
  assert.equal(secretClient.configured(), false);
  assert.equal(secretClient.connection().injection.phase, 'invalid');
  assert.equal(calls, 0);
});

test('GET 401 with EGW00103 or EGW00105 classifies as permission without reissuing token', async () => {
  for (const errorCode of ['EGW00103', 'EGW00105']) {
    let tokens = 0;
    const client = new KisClient(credentials, async url => {
      if (String(url).endsWith('/tokenP')) { tokens++; return Response.json({ access_token: 'fixture-token', expires_in: 86400 }); }
      return Response.json({ error_code: errorCode, error_description: 'fixture-secret' }, { status: 401 });
    }, 0);
    await assert.rejects(client.balance(), /권한/);
    assert.equal(tokens, 1);
    assert.equal(client.connection().failure?.kind, 'permission');
  }
});

test('bars caches for 15s, coalesces concurrent reads, clones results and bounds cache at 100 symbols', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T11:00:00+09:00') });
  let barCalls = 0;
  const client = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    barCalls++;
    return Response.json({
      rt_cd: '0',
      output2: [
        { stck_bsop_date: '20261127', stck_clpr: String(70000 + barCalls) },
        { stck_bsop_date: '20261130', stck_clpr: String(71000 + barCalls) },
      ],
    });
  }, 0);
  const [first, second] = await Promise.all([client.bars('005930'), client.bars('005930')]);
  assert.equal(barCalls, 1);
  assert.deepEqual(first, second);
  first[0].close = 1;
  t.mock.timers.tick(14_999);
  const cached = await client.bars('005930');
  assert.equal(barCalls, 1);
  assert.equal(cached[0].close, 70001);
  t.mock.timers.tick(1);
  const refreshed = await client.bars('005930');
  assert.equal(barCalls, 2);
  assert.equal(refreshed[0].close, 70002);

  let capCalls = 0;
  const capped = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    capCalls++;
    return Response.json({
      rt_cd: '0',
      output2: [
        { stck_bsop_date: '20261127', stck_clpr: '10000' },
        { stck_bsop_date: '20261130', stck_clpr: '10100' },
      ],
    });
  }, 0);
  for (let i = 0; i < 100; i++) await capped.bars(String(i).padStart(6, '0'));
  assert.equal(capCalls, 100);
  await capped.bars('000000');
  assert.equal(capCalls, 100, 'accessing 000000 refreshes its LRU order');
  await capped.bars('100000');
  assert.equal(capCalls, 101);
  await capped.bars('000000');
  assert.equal(capCalls, 101, '000000 stays cached');
  await capped.bars('000001');
  assert.equal(capCalls, 102, 'oldest non-refreshed 000001 was evicted at 100 cap');
});

test('orderbook normalizes up to 10 valid levels, handles off-hours empty levels, caches 3s and enforces 100 cap', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T10:30:00+09:00') });
  let calls = 0;
  let offHours = false;
  const seenRequests: { url: string; trId: string | null }[] = [];
  const client = new KisClient(credentials, async (url, init) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    calls++;
    seenRequests.push({ url: rawUrl, trId: new Headers(init?.headers).get('tr_id') });
    if (offHours) {
      return Response.json({
        rt_cd: '0',
        output1: {
          askp1: '0', askp2: '', bidp1: '0', bidp2: '',
          askp_rsqn1: '0', bidp_rsqn1: '0',
          total_askp_rsqn: '0', total_bidp_rsqn: '0',
          aspr_acpt_hour: '000000',
        },
        output2: { antc_cnpr: '0' },
      });
    }
    const output1: Record<string, string> = {
      total_askp_rsqn: '5500',
      total_bidp_rsqn: '7700',
      aspr_acpt_hour: '103000',
    };
    for (let i = 1; i <= 10; i++) {
      output1[`askp${i}`] = i <= 8 ? String(72800 + i * 100) : '0';
      output1[`askp_rsqn${i}`] = i <= 8 ? String(i * 100) : '0';
      output1[`bidp${i}`] = i <= 9 ? String(72900 - i * 100) : '';
      output1[`bidp_rsqn${i}`] = i <= 9 ? String(i * 120) : '';
    }
    return Response.json({ rt_cd: '0', output1, output2: [{ antc_cnpr: '72850' }] });
  }, 0);

  const [ob1, ob2] = await Promise.all([client.orderbook('005930'), client.orderbook('005930')]);
  assert.equal(calls, 1);
  assert.ok(seenRequests[0].url.startsWith('https://openapivts.koreainvestment.com:29443/uapi/domestic-stock/v1/quotations/inquire-asking-price-exp-ccn?'));
  assert.ok(seenRequests[0].url.includes('FID_COND_MRKT_DIV_CODE=J'));
  assert.ok(seenRequests[0].url.includes('FID_INPUT_ISCD=005930'));
  assert.equal(seenRequests[0].trId, 'FHKST01010200');
  assert.equal(ob1.asks.length, 8);
  assert.equal(ob1.bids.length, 9);
  assert.deepEqual(ob1.asks[0], { level: 1, price: 72900, qty: 100 });
  assert.deepEqual(ob1.bids[0], { level: 1, price: 72800, qty: 120 });
  assert.equal(ob1.totalAskQty, 5500);
  assert.equal(ob1.totalBidQty, 7700);
  assert.equal(ob1.expectedPrice, 72850);
  assert.equal(ob1.asprTime, '103000');
  assert.equal(ob1.observedAt, ob2.observedAt);

  t.mock.timers.tick(2_999);
  assert.equal((await client.orderbook('005930')).observedAt, ob1.observedAt);
  assert.equal(calls, 1);

  offHours = true;
  t.mock.timers.tick(1);
  const emptyOb = await client.orderbook('005930');
  assert.equal(calls, 2);
  assert.deepEqual(emptyOb.asks, []);
  assert.deepEqual(emptyOb.bids, []);
  assert.equal(emptyOb.totalAskQty, 0);
  assert.equal(emptyOb.totalBidQty, 0);
  assert.equal(emptyOb.expectedPrice, undefined);

  await assert.rejects(client.orderbook('ABCDEF'), /Invalid|regex/i);

  let capReads = 0;
  const capped = new KisClient(credentials, async url => {
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    capReads++;
    return Response.json({ rt_cd: '0', output1: { askp1: '1000', bidp1: '990', askp_rsqn1: '1', bidp_rsqn1: '2' } });
  }, 0);
  for (let i = 0; i < 101; i++) await capped.orderbook(String(i).padStart(6, '0'));
  assert.equal(capReads, 101);
  await capped.orderbook('000000');
  assert.equal(capReads, 102, 'oldest entry evicted above 100 symbols');
});

test('intraday clamps FID_INPUT_HOUR_1 to KRX close, filters prior-day and future bars, and returns empty array pre-open', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T10:15:30+09:00') });
  const queriedHours: string[] = [];
  let payloadRows: Record<string, string>[] = [
    { stck_bsop_date: '20261127', stck_cntg_hour: '152900', stck_oprc: '71000', stck_hgpr: '71200', stck_lwpr: '70900', stck_prpr: '71100', cntg_vol: '500' },
    { stck_bsop_date: '20261130', stck_cntg_hour: '101600', stck_oprc: '72800', stck_hgpr: '72900', stck_lwpr: '72700', stck_prpr: '72800', cntg_vol: '999' },
    { stck_bsop_date: '20261130', stck_cntg_hour: '101500', stck_oprc: '72600', stck_hgpr: '72800', stck_lwpr: '72500', stck_prpr: '72700', cntg_vol: '320' },
    { stck_bsop_date: '20261130', stck_cntg_hour: '090100', stck_oprc: '72000', stck_hgpr: '72300', stck_lwpr: '71900', stck_prpr: '72200', cntg_vol: '410' },
  ];
  const client = new KisClient(credentials, async (url, init) => {
    const rawUrl = String(url);
    if (rawUrl.endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    assert.equal(new Headers(init?.headers).get('tr_id'), 'FHKST03010200');
    queriedHours.push(new URL(rawUrl).searchParams.get('FID_INPUT_HOUR_1') ?? '');
    return Response.json({ rt_cd: '0', output2: payloadRows });
  }, 0);

  const [inSession, coalesced] = await Promise.all([client.intraday('005930'), client.intraday('005930')]);
  assert.deepEqual(queriedHours, ['101530']);
  assert.equal(inSession.sessionDate, '20261130');
  assert.equal(inSession.clampedHour, '101530');
  assert.deepEqual(inSession.bars.map(b => b.time), ['090100', '101500']);
  assert.equal(inSession.observedAt, coalesced.observedAt);

  t.mock.timers.tick(14_999);
  await client.intraday('005930');
  assert.equal(queriedHours.length, 1, '15s cache hit');

  // 장 마감 후(18:45:30 KST)에는 정규장 마감 153000으로 클램프한다.
  t.mock.timers.setTime(Date.parse('2026-11-30T18:45:30+09:00'));
  payloadRows = [
    { stck_bsop_date: '20261130', stck_cntg_hour: '153000', stck_oprc: '72700', stck_hgpr: '72900', stck_lwpr: '72600', stck_prpr: '72800', cntg_vol: '1200' },
    { stck_bsop_date: '20261130', stck_cntg_hour: '180000', stck_oprc: '72800', stck_hgpr: '72800', stck_lwpr: '72800', stck_prpr: '72800', cntg_vol: '10' },
  ];
  const afterClose = await client.intraday('005930');
  assert.equal(queriedHours.at(-1), '153000');
  assert.equal(afterClose.clampedHour, '153000');
  assert.deepEqual(afterClose.bars.map(b => b.time), ['153000']);

  // 특별장(2026-11-19 수능일 10:00~16:30) 마감 후에는 163000으로 클램프한다.
  t.mock.timers.setTime(Date.parse('2026-11-19T17:10:00+09:00'));
  payloadRows = [
    { stck_bsop_date: '20261119', stck_cntg_hour: '162500', stck_oprc: '70100', stck_hgpr: '70300', stck_lwpr: '70000', stck_prpr: '70200', cntg_vol: '800' },
  ];
  const csatSession = await client.intraday('005930');
  assert.equal(queriedHours.at(-1), '163000');
  assert.equal(csatSession.sessionDate, '20261119');
  assert.equal(csatSession.clampedHour, '163000');
  assert.equal(csatSession.bars.length, 1);

  // 장전(08:30:00 KST) 전일 행·빈 플레이스홀더(0 또는 '')만 있으면 에러 없이 bars: [] 반환한다.
  t.mock.timers.setTime(Date.parse('2026-12-01T08:30:00+09:00'));
  payloadRows = [
    { stck_bsop_date: '20261130', stck_cntg_hour: '153000', stck_oprc: '72700', stck_hgpr: '72900', stck_lwpr: '72600', stck_prpr: '72800', cntg_vol: '1200' },
    { stck_bsop_date: '', stck_cntg_hour: '', stck_oprc: '0', stck_hgpr: '0', stck_lwpr: '0', stck_prpr: '0', cntg_vol: '0' },
  ];
  const preOpen = await client.intraday('005930');
  assert.equal(queriedHours.at(-1), '083000');
  assert.equal(preOpen.sessionDate, '20261201');
  assert.deepEqual(preOpen.bars, []);
});

