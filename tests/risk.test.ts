import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../server/store.ts';
import { KisClient, koreaDate } from '../server/kis.ts';
import { PaperBroker } from '../server/paper.ts';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import { initialState } from '../shared/fixtures.ts';
import { equity } from '../shared/model.ts';
import { advanceTick, placeOrder, stopDemoPlayback } from '../server/engine.ts';
import { startTestServer } from './test-server.ts';

test('risk resume rejects unknown and sending, persists halt across restart, and never cancels accepted orders', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stock03-risk-'));
  let store = new Store(join(dir, 'risk.sqlite')), calls = 0;
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' }, async () => { calls++; throw new Error('unexpected broker call'); }, 0);
  let srv = await startTestServer(store, kis);
  const post = (path: string, data: unknown) => fetch(`${srv.url}/api/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local', Connection: 'close' }, body: JSON.stringify(data) });
  const order = { requestId: 'risk-fixture', code: '005930', side: 'buy' as const, qty: 1, price: 70000, createdAt: new Date().toISOString(), tradeDate: koreaDate(), status: 'accepted' as const, filled: 0, remaining: 1, message: 'fixture' };
  try {
    store.savePaper(order);
    assert.equal((await post('risk/halt', { halted: true })).status, 200);
    assert.equal(store.paperOrders()[0].status, 'accepted');
    await srv.close(); store.close();
    store = new Store(join(dir, 'risk.sqlite')); srv = await startTestServer(store, kis);
    assert.equal(store.read().risk.halted, true);
    for (const status of ['unknown', 'sending'] as const) {
      store.savePaper({ ...order, status });
      const response = await post('risk/halt', { halted: false });
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /불명|전송/);
      assert.equal(store.read().risk.halted, true);
    }
    store.savePaper({ ...order, status: 'cancelled', remaining: 0 });
    assert.equal((await post('risk/halt', { halted: false })).status, 200);
    assert.equal(store.read().risk.halted, false);
    assert.ok(store.read().strategies.every(s => !s.active));
    assert.equal(calls, 0);
  } finally { await srv?.close(); store.close(); rmSync(dir, { recursive: true }); }
});

test('risk snapshot is local-only and reading an unset loss baseline does not initialize it', async () => {
  const store = new Store(':memory:'); let calls = 0;
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' }, async () => { calls++; throw new Error('unexpected broker call'); }, 0);
  const { url, close } = await startTestServer(store, kis);
  try {
    const read = async () => (await (await fetch(`${url}/api/state`)).json()).paperRisk;
    const first = await read();
    assert.equal(first.baselineEquity, null);
    assert.equal('baselineSource' in first, false);
    assert.equal(first.orders, null);
    assert.equal(first.unresolvedCount, 0);
    store.paperBaseline(koreaDate(), 1234567);
    const afterSet = await read();
    assert.equal(afterSet.baselineEquity, 1234567);
    assert.equal(afterSet.baselineSource, 'paper_first_order');
    assert.equal(store.paperBaseline(koreaDate(), 999999), 1234567);
    assert.equal(calls, 0);
  } finally { await close(); store.close(); }
});

test('#459: paperRisk.baselineEquity 3단 우선순위(autopilot_latch > verified_opening > paper_first_order), 단일 KST day·isoDay 변환, 타 계좌 격리 및 KIS 미설정 폴백', async (t) => {
  // #467 Minor-2: 전역 Date(t.mock.timers -> KST 2026-12-13)와 kis.now 주입 시계(KST 2026-12-14)를 서로 다른 날짜로 분리해
  // riskSnapshot()이 전역 koreaDate()로 회귀하면 즉시 실패하도록 구성한다.
  const globalTimerNowMs = Date.parse('2026-12-13T23:30:00+09:00');
  const injectedKisNowMs = Date.parse('2026-12-14T02:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: globalTimerNowMs });
  t.after(() => t.mock.timers.reset());
  assert.equal(koreaDate(), '20261213');

  const store = new Store(':memory:');
  let kisCalls = 0;
  const failFetch: typeof fetch = async () => {
    kisCalls += 1;
    throw new Error('riskSnapshot must not call external KIS API');
  };
  const kisA = new KisClient(
    { key: 'APP_KEY_A_12345', secret: 'APP_SECRET_A_12345', account: '87654321', product: '01' },
    failFetch,
    0,
    undefined,
    () => injectedKisNowMs,
  );
  const kisOther = new KisClient(
    { key: 'APP_KEY_B_12345', secret: 'APP_SECRET_B_12345', account: '11112222', product: '01' },
    failFetch,
    0,
    undefined,
    () => injectedKisNowMs,
  );
  const kisUnconfigured = new KisClient(
    { key: '', secret: '', account: '', product: '' },
    failFetch,
    0,
    undefined,
    () => injectedKisNowMs,
  );

  const accountA = kisA.accountFingerprint();
  const accountOther = kisOther.accountFingerprint();
  const brokerA = new PaperBroker(store, kisA);
  const brokerUnconfigured = new PaperBroker(store, kisUnconfigured);

  const makeCompleteClose = (day: string, closingEquity: number) => ({
    day,
    completedAt: `${day}T06:45:00.000Z`,
    completeness: 'complete' as const,
    completenessNote: null,
    baselineUnverified: false,
    baselineEquity: closingEquity - 10_000,
    closingEquity,
    closingCash: closingEquity,
    closingSettlementCash: closingEquity,
    pnlAmount: 10_000,
    pnlPct: 0.1,
    ordersCount: 0,
    filledBuyCount: 0,
    filledSellCount: 0,
    carriedPositions: [],
    syncTriggered: false,
    syncStatus: 'skipped',
    journalId: null,
  });

  const srv = await startTestServer(store, kisA);
  try {
    // 전역 koreaDate()(20261213)에 미끼 paper_baseline을 심어도 kis.currentKstDate()(20261214)만 참조해야 함(#467 Minor-2)
    store.paperBaseline('20261213', 1_111_111);

    // 1) 초기 미설정 상태: baselineEquity === null · baselineSource 키 생략 · 읽기 전용(DB 쓰기 0건)
    const emptySnap = brokerA.riskSnapshot();
    assert.equal(emptySnap.day, '20261214');
    assert.equal(emptySnap.baselineEquity, null);
    assert.equal('baselineSource' in emptySnap, false);
    assert.equal(store.autopilotLossLatch(accountA, '2026-12-14'), null);
    assert.equal(store.paperBaselineValue('20261214'), null);

    // 1-b) #467 Minor-1: 3순위 paper_baseline에 0원·음수·NaN 오염 행이 저장되어 있어도(> 0 통일 가드) 채택하지 않고 null 유지
    const rawDb = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
    for (const badVal of [0, -50_000, 'NOT_A_NUMBER']) {
      rawDb.prepare('INSERT OR REPLACE INTO paper_baseline (day, equity) VALUES (?, ?)').run('20261214', badVal);
      const badSnapA = brokerA.riskSnapshot();
      assert.equal(badSnapA.baselineEquity, null, `오염된 paper_baseline(${String(badVal)})은 거부되어야 한다`);
      assert.equal('baselineSource' in badSnapA, false);
      const badSnapUnconf = brokerUnconfigured.riskSnapshot();
      assert.equal(badSnapUnconf.baselineEquity, null);
      assert.equal('baselineSource' in badSnapUnconf, false);
    }
    rawDb.prepare('DELETE FROM paper_baseline WHERE day = ?').run('20261214');

    // 2) 타 계좌(accountOther) 기준자산 격리: 타 계좌 래치·전일 완전 마감이 존재해도 현재 계좌로 누수되지 않음
    store.saveAutopilotDailyClose(
      accountOther,
      '2026-12-11',
      makeCompleteClose('2026-12-11', 8_777_000),
      '2026-12-11T06:45:00.000Z',
    );
    store.seedOrRaiseAutopilotBaseline({
      account: accountOther,
      day: '2026-12-14',
      currentEquity: 8_888_000,
      candidateBaselineEquity: 8_888_000,
      dailyLossLimit: 300_000,
      nowIso: '2026-12-14T00:05:00.000Z',
    });
    const isolatedSnap = brokerA.riskSnapshot();
    assert.equal(isolatedSnap.baselineEquity, null);
    assert.equal('baselineSource' in isolatedSnap, false);

    // 3) 3순위(paper_first_order): paper_baseline(8자리 YYYYMMDD) 단독 존재 시 폴백 채택
    store.paperBaseline('20261214', 9_949_578);
    const tier3Snap = brokerA.riskSnapshot();
    assert.equal(tier3Snap.day, '20261214');
    assert.equal(tier3Snap.baselineEquity, 9_949_578);
    assert.equal(tier3Snap.baselineSource, 'paper_first_order');

    // 4) 2순위(verified_opening): 직전 영업일(2026-12-11) 완전 마감 출처 C 존재 시 paper_baseline보다 우선 채택
    store.saveAutopilotDailyClose(
      accountA,
      '2026-12-11',
      makeCompleteClose('2026-12-11', 9_923_078),
      '2026-12-11T06:45:00.000Z',
    );
    const tier2Snap = brokerA.riskSnapshot();
    assert.equal(tier2Snap.baselineEquity, 9_923_078);
    assert.equal(tier2Snap.baselineSource, 'verified_opening');

    // 5) 유효값 가드(Number.isFinite(v) && v > 0): 1순위 래치가 0원이면 채택하지 않고 2순위로 폴백
    store.observeAutopilotLossLatch(
      accountA,
      '2026-12-14',
      0,
      300_000,
      '2026-12-14T00:10:00.000Z',
      true,
      0,
    );
    assert.equal(store.autopilotLossLatch(accountA, '2026-12-14')?.baselineEquity, 0);
    const zeroLatchFallback = brokerA.riskSnapshot();
    assert.equal(zeroLatchFallback.baselineEquity, 9_923_078);
    assert.equal(zeroLatchFallback.baselineSource, 'verified_opening');

    // 6) 1순위(autopilot_latch): 유효 양수 래치 시드 후 최우선 채택 + GET /api/state 공유 스키마 정합
    store.seedOrRaiseAutopilotBaseline({
      account: accountA,
      day: '2026-12-14',
      currentEquity: 9_935_000,
      candidateBaselineEquity: 9_935_000,
      dailyLossLimit: 300_000,
      nowIso: '2026-12-14T00:35:11.000Z',
    });
    const tier1Snap = brokerA.riskSnapshot();
    assert.equal(tier1Snap.baselineEquity, 9_935_000);
    assert.equal(tier1Snap.baselineSource, 'autopilot_latch');

    const httpPayload = stateSnapshotSchema.parse(await (await fetch(`${srv.url}/api/state`)).json());
    assert.equal(httpPayload.paperRisk?.day, '20261214');
    assert.equal(httpPayload.paperRisk?.baselineEquity, 9_935_000);
    assert.equal(httpPayload.paperRisk?.baselineSource, 'autopilot_latch');

    // 7) KIS 미설정 폴백: accountFingerprint() 예외 없이 paper_baseline(3순위)으로 안전 폴백
    const unconfSnap = brokerUnconfigured.riskSnapshot();
    assert.equal(unconfSnap.day, '20261214');
    assert.equal(unconfSnap.baselineEquity, 9_949_578);
    assert.equal(unconfSnap.baselineSource, 'paper_first_order');

    assert.equal(kisCalls, 0);
  } finally {
    await srv.close();
    store.close();
  }
});

test('DEMO manual and actual strategy signals share order and position limits, loss halt and sell reservations', () => {
  for (const limit of ['maxOrder', 'maxPosition'] as const) {
    const state = initialState(); const stock = state.instruments[0];
    stock.price = 15000; stock.history = [10000, 10000, 10000, 8000, 7000]; state.positions = [];
    state.startingEquity = equity(state); state.risk[limit] = 10000;
    state.strategies = [{ id: 'risk-strategy', name: '한도 검사', code: stock.code, fast: 2, slow: 4, qty: 1, active: true, lastSignal: 'hold', lastTick: -1 }];
    assert.throws(() => placeOrder(state, { requestId: 'manual', code: stock.code, side: 'buy', qty: 1, price: 15000 }), /한도|투자금/);
    advanceTick(state);
    assert.equal(state.strategies[0].lastSignal, 'buy'); assert.equal(state.orders.length, 0);
    assert.ok(state.events.some(e => e.title === '전략 주문 차단' && /한도|투자금/.test(e.detail)));
  }
  const state = initialState(); state.positions = []; state.startingEquity = state.cash; state.cash -= state.risk.dailyLoss;
  state.playing = true;
  state.strategies.push({
    id: 'kis-keep-active',
    name: 'KIS 격리 전략',
    code: '005930',
    fast: 2,
    slow: 4,
    qty: 1,
    environment: 'kis-paper',
    active: true,
    lastSignal: 'hold',
    lastTick: -1,
  });
  state.strategies[0].active = true; advanceTick(state);
  assert.equal(state.risk.halted, false, 'DEMO 손실 한도 도달이 전역 risk.halted를 오염시키면 안 된다');
  assert.equal(state.playing, false, 'DEMO 자동 재생은 즉시 정지되어야 한다');
  assert.equal(state.strategies[0].active, false, 'DEMO 전략은 정지되어야 한다');
  assert.equal(
    state.strategies.find(s => s.id === 'kis-keep-active')?.active,
    true,
    'kis-paper 전략은 DEMO 손실 한도로 정지되면 안 된다',
  );
  assert.equal(state.orders.length, 0);
  assert.equal(state.events[0]?.title, '데모 손실 한도 도달 · 재생 정지');
  assert.equal(state.events[0]?.environment, 'demo');
  for (const source of ['manual', 'risk-strategy']) {
    const state = initialState(); state.risk.maxOrder = 10000000;
    placeOrder(state, { requestId: source, code: '005930', side: 'sell', qty: 30, price: 72800 }, source);
    assert.throws(() => placeOrder(state, { requestId: source + '-extra', code: '005930', side: 'sell', qty: 1, price: 72800 }, source), /보유/);
  }
});

test('DEMO loss limit (placeOrder/advanceTick) and playback error isolate from global risk.halted, reject POST /api/playback start, and never transition PaperAutopilot to risk_halted', async () => {
  // 1) placeOrder MARKET 체결 중 수수료·세금 차감으로 DEMO 손실 한도에 도달한 경우
  {
    const mktState = initialState();
    mktState.playing = true;
    mktState.strategies[0].active = true;
    mktState.strategies.push({
      id: 'kis-paper-strat',
      name: 'KIS 모의 전략',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      environment: 'kis-paper',
      active: true,
      lastSignal: 'hold',
      lastTick: -1,
    });
    // 시장가 매수 수수료(11원)만큼 체결 직후 정확히 dailyLoss에 도달하도록 설정
    mktState.startingEquity = equity(mktState) + mktState.risk.dailyLoss - 5;
    const filled = placeOrder(mktState, {
      requestId: 'demo-mkt-loss-hit',
      code: '005930',
      side: 'buy',
      qty: 1,
      orderType: 'MARKET',
    });
    assert.equal(filled.status, 'filled');
    assert.equal(mktState.risk.halted, false);
    assert.equal(mktState.playing, false);
    assert.equal(mktState.strategies[0].active, false);
    assert.equal(mktState.strategies.find(s => s.id === 'kis-paper-strat')?.active, true);
    assert.equal(mktState.events[0]?.title, '데모 손실 한도 도달 · 재생 정지');
    assert.equal(mktState.events[0]?.environment, 'demo');
  }

  // 2) DEMO 재생 예외(playback_error) 격리: 전역 risk.halted 미변경 및 kis-paper 전략 보존
  {
    const errState = initialState();
    errState.playing = true;
    errState.strategies[0].active = true;
    errState.strategies.push({
      id: 'kis-paper-keep',
      name: 'KIS 유지 전략',
      code: '005930',
      fast: 5,
      slow: 20,
      qty: 1,
      environment: 'kis-paper',
      active: true,
      lastSignal: 'hold',
      lastTick: -1,
    });
    stopDemoPlayback(errState, 'playback_error');
    assert.equal(errState.risk.halted, false);
    assert.equal(errState.playing, false);
    assert.equal(errState.strategies[0].active, false);
    assert.equal(errState.strategies.find(s => s.id === 'kis-paper-keep')?.active, true);
    assert.equal(errState.events[0]?.title, '데모 재생 실패');
    assert.equal(errState.events[0]?.environment, 'demo');
  }

  // 3) HTTP 서버 통합: DEMO 손실 한도 도달 시 POST /api/playback 시작 거부(400) + PaperAutopilot risk_halted 미전이
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'APP_KEY_DEMO_ISO', secret: 'APP_SEC_DEMO_ISO', account: '87654321', product: '01' });
  const srv = await startTestServer(store, kis);
  const post = (path: string, data: unknown = {}) =>
    fetch(`${srv.url}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local', Connection: 'close' },
      body: JSON.stringify(data),
    });

  try {
    store.update(state => {
      state.positions = [];
      state.startingEquity = state.cash;
      state.cash -= state.risk.dailyLoss;
      state.playing = true;
      state.strategies[0].active = true;
    });

    // POST /api/tick -> advanceTick 내부에서 데모 재생·데모 전략만 정지하고 risk.halted=false 유지
    const tickRes = await post('tick', {});
    assert.equal(tickRes.status, 200);

    const afterTickSnap = stateSnapshotSchema.parse(await (await fetch(`${srv.url}/api/state`)).json());
    assert.equal(afterTickSnap.risk.halted, false);
    assert.equal(afterTickSnap.playing, false);
    assert.equal(afterTickSnap.autopilot?.phase, 'disarmed');
    assert.equal(afterTickSnap.autopilot?.haltReason, null);

    // 이미 손실 한도 도달 상태에서 POST /api/playback 재생 시작 요청 시 400 거부 및 playing=false 유지
    const playRes = await post('playback', {});
    assert.equal(playRes.status, 400);
    const playErr = (await playRes.json()) as { error?: string };
    assert.match(playErr.error ?? '', /손실 한도를 초과했습니다/);
    assert.equal(store.read().playing, false);
    assert.equal(store.read().risk.halted, false);

    // 반면 운영자 수동 전역 긴급정지(POST /api/risk/halt {"halted":true})는 기존 계약대로 즉시 risk_halted 전이
    const manualHaltRes = await post('risk/halt', { halted: true });
    assert.equal(manualHaltRes.status, 200);
    const afterManualHalt = stateSnapshotSchema.parse(await (await fetch(`${srv.url}/api/state`)).json());
    assert.equal(afterManualHalt.risk.halted, true);
    assert.equal(afterManualHalt.autopilot?.phase, 'halted');
    assert.equal(afterManualHalt.autopilot?.haltReason, 'risk_halted');
  } finally {
    await srv.close();
    store.close();
  }
});
