import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { runPreOpenAutoArm } from '../scripts/pre-open-auto-arm.ts';
import type { BrokerOrder, ConnectionState, KisQuote, PaperOrder } from '../shared/model.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  MAX_AUTOPILOT_EVENTS,
  MAX_AUTOPILOT_WS_SUBSCRIPTIONS,
  type PaperAutopilotCandidate,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import { MAX_BUY_QUOTE_AGE_MS, computeAutopilotSignalKey } from '../server/autopilot/execution-planner.ts';
import {
  PaperAutopilot,
  classifyEntrySubmitBlockedReasonKey,
  type SettlementReallocationRun,
} from '../server/autopilot/service.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { displayOrders } from '../server/order-history.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, PaperBroker, type AutopilotSubmitContext } from '../server/paper.ts';
import { Realtime, assertPaperKisWsEndpoint, type SocketFactory } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const TEST_DAY_ISO = '2026-12-10';
const TEST_DAY_COMPACT = '20261210';
const TEST_NOW_MS = Date.parse('2026-12-10T10:15:00+09:00');
const TEST_HTS_ID = 'htspr4btest';
const KRX_NOTICE = { date: TEST_DAY_ISO, open: '09:00', close: '15:30', source: 'krx-calendar' };

class FakeWsSocket extends EventEmitter {
  sent: string[] = [];
  send(raw: string) { this.sent.push(raw); }
  pong() {}
  terminate() { this.emit('close'); }
  frame(raw: string) { this.emit('message', Buffer.from(raw), false); }
  acknowledgeAll(codes: readonly string[], htsId: string) {
    for (const code of codes) {
      this.frame(JSON.stringify({ header: { tr_id: 'H0STCNT0', tr_key: code }, body: { rt_cd: '0' } }));
    }
    this.frame(JSON.stringify({
      header: { tr_id: 'H0STCNI9', tr_key: htsId },
      body: { rt_cd: '0', output: { key: '0123456789abcdef0123456789abcdef', iv: 'abcdef0123456789' } },
    }));
  }
}

function makeCandidate(overrides: Partial<PaperAutopilotCandidate> & { code: string }): PaperAutopilotCandidate {
  const lastClose = overrides.lastClose ?? 50_000;
  return {
    name: `종목_${overrides.code}`, kind: 'stock', sector: '전기·전자', heldQty: 0, asOfDate: '20261209',
    lastClose, entryTriggerPrice: overrides.entryTriggerPrice ?? 49_500, breakoutOnly: false,
    stopPrice: Math.floor(lastClose * 0.965), takeProfitPrice: Math.ceil(lastClose * 1.08),
    chandelierStop: null, atrValue: 1_000, relativeVolume: 1.8,
    votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
    studioEvidence: null, vetoed: false, vetoReasons: [], allocatedBudget: 0, originalAllocatedBudget: 0,
    exposureRoom: 2_500_000, subscribed: true, sources: ['watchlist'], reasons: ['pr4b-test'], ...overrides,
  };
}

function makeBook(day: string, candidates: PaperAutopilotCandidate[], subscribedCodes?: string[]): PaperAutopilotSignalBook {
  return {
    day, inputsHash: 'a'.repeat(64), generatedAt: new Date(TEST_NOW_MS).toISOString(),
    midSession: false, cautiousMacro: false, studioCandidatesUsed: 0,
    etfBaskets: {}, etfCashWeights: {}, etfNonEquityWeights: {}, unvaluedHeldEtf: false, constituentSectors: {},
    subscribedCodes: subscribedCodes ?? candidates.filter((c) => c.allocatedBudget > 0).map((c) => c.code),
    candidates, warnings: [],
  };
}

function createPr4bHarness(t: TestContext, initialNow = TEST_NOW_MS, opts?: { seedBaseline?: boolean }) {
  let nowMs = initialNow;
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });
  t.after(() => t.mock.timers.reset());

  const tempDir = mkdtempSync(join(tmpdir(), 'gon-pr4b-'));
  const dbPath = join(tempDir, 'workspace.sqlite');
  const store = new Store(dbPath);
  const sockets: FakeWsSocket[] = [];
  const state = {
    cash: 10_000_000, settlementCash: 10_000_000 as number | undefined, totalEquity: 10_000_000,
    approvalCalls: 0, quoteCalls: 0, orderbookCalls: 0, buyingPowerCalls: 0,
    approvalGate: null as null | (() => Promise<void>),
    quoteStopped: false, quoteLiquidation: false as boolean | undefined, quotePrice: 70_000, quoteUpper: 91_000,
    bookAsks: [{ price: 70_100, qty: 20 }], bookBids: [{ price: 70_000, qty: 20 }],
    bookExpectedPrice: undefined as number | undefined,
    positions: [] as Array<Record<string, string>>, brokerOrders: [] as Array<Record<string, string>>,
  };
  const advanceMs = (delta: number) => { nowMs += delta; t.mock.timers.setTime(nowMs); };

  const transport: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const code = url.searchParams.get('FID_INPUT_ISCD') ?? '005930';
    if (path === '/oauth2/tokenP') return Response.json({ access_token: 'PR4B_TOK', expires_in: 86_400 });
    if (path === '/oauth2/Approval') {
      state.approvalCalls += 1;
      if (state.approvalGate) await state.approvalGate();
      return Response.json({ approval_key: `PR4B_APP_${state.approvalCalls}` });
    }
    if (path.endsWith('/inquire-balance')) {
      const out2: Record<string, string> = { dnca_tot_amt: String(state.cash), tot_evlu_amt: String(state.totalEquity) };
      if (state.settlementCash !== undefined) out2.prvs_rcdl_excc_amt = String(state.settlementCash);
      return Response.json({ rt_cd: '0', output1: state.positions, output2: [out2] });
    }
    if (path.endsWith('/inquire-daily-ccld')) return Response.json({ rt_cd: '0', output1: state.brokerOrders });
    if (path.endsWith('/inquire-price')) {
      state.quoteCalls += 1;
      const out: Record<string, string> = {
        stck_prpr: String(state.quotePrice), prdy_ctrt: '1.00', stck_mxpr: String(state.quoteUpper),
        stck_llam: '49000', aspr_unit: '100', temp_stop_yn: state.quoteStopped ? 'Y' : 'N',
        acml_vol: '500000', bstp_kor_isnm: '전기·전자', stck_shrn_iscd: code,
      };
      if (state.quoteLiquidation !== undefined) out.sltr_yn = state.quoteLiquidation ? 'Y' : 'N';
      return Response.json({ rt_cd: '0', output: out });
    }
    if (path.endsWith('/inquire-asking-price-exp-ccn')) {
      state.orderbookCalls += 1;
      const output1: Record<string, string> = { aspr_acpt_hour: '101500' };
      for (let i = 1; i <= 10; i++) {
        output1[`askp${i}`] = String(state.bookAsks[i - 1]?.price ?? 0);
        output1[`askp_rsqn${i}`] = String(state.bookAsks[i - 1]?.qty ?? 0);
        output1[`bidp${i}`] = String(state.bookBids[i - 1]?.price ?? 0);
        output1[`bidp_rsqn${i}`] = String(state.bookBids[i - 1]?.qty ?? 0);
      }
      const output2 = state.bookExpectedPrice !== undefined ? { antc_cnpr: String(state.bookExpectedPrice) } : { antc_cnpr: '0' };
      return Response.json({ rt_cd: '0', output1, output2 });
    }
    if (path.endsWith('/inquire-psbl-order')) {
      state.buyingPowerCalls += 1;
      return Response.json({ rt_cd: '0', output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' } });
    }
    if (path.endsWith('/order-cash')) {
      return Response.json({ rt_cd: '0', output: { ODNO: String(1001 + state.brokerOrders.length), KRX_FWDG_ORD_ORGNO: '01234' } });
    }
    throw new Error(`Unexpected endpoint: ${path}`);
  };

  const kis = new KisClient({ key: 'PR4B_KEY_12345', secret: 'PR4B_SEC_12345', account: '87654321', product: '01' }, transport, 0, undefined, () => nowMs, { ipc: false });
  const paper = new PaperBroker(store, kis, undefined, undefined, undefined, KRX_NOTICE);
  const connect = ((url: string) => { assertPaperKisWsEndpoint(url); const sock = new FakeWsSocket(); sockets.push(sock); return sock; }) as unknown as SocketFactory;
  const rtConfig = { approvalKey: 'INIT_APPROVAL_PR4B', htsId: TEST_HTS_ID, session: { date: TEST_DAY_ISO, open: '09:00', close: '15:30', verified: true as const } };
  const realtime = new Realtime(store, paper, rtConfig, connect, () => nowMs);
  const noExternalFetch: typeof fetch = async () => { throw new Error('offline test fetch'); };
  const sync = new MarketDataSync(store, kis, new MarketData(store, kis, noExternalFetch, () => false), () => false);
  const autopilot = new PaperAutopilot({ store, kis, paper, realtime, sync, dedicatedRun: false, now: () => nowMs, notice: KRX_NOTICE });
  const account = kis.accountFingerprint();

  if (opts?.seedBaseline !== false) {
    const preOpenIso = `${TEST_DAY_ISO}T08:30:00.000+09:00`;
    store.seedOrRaiseAutopilotBaseline({ account, day: TEST_DAY_ISO, currentEquity: 10_000_000, candidateBaselineEquity: 10_000_000, dailyLossLimit: 300_000, nowIso: preOpenIso });
    store.saveAutopilotBaselineState(account, TEST_DAY_ISO, { preOpenVerified: true, unverified: false, reason: null, updatedAt: preOpenIso });
  }

  return {
    dbPath, store, kis, paper, realtime, sync, autopilot, sockets, state, account, now: () => nowMs, advanceMs,
    cleanup: async () => {
      await sync.waitForIdle().catch(() => {});
      autopilot.close();
      realtime.stop();
      kis.close();
      store.close();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

test('#455: Minor-3 아카이브 지연·당일 조건 조회, Nit-2 보류 경고 60초 쓰로틀, Nit-3 장중 무장 경합 방어', async (t) => {
  const h = createPr4bHarness(t);
  try {
    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    rawDb.prepare('INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)').run('old-corrupt-row', '{INVALID_ARCHIVE_JSON', '2026-12-01T08:00:00.000Z');
    const priorArchived: PaperOrder = {
      requestId: 'old-settled-20261209', code: '005930', side: 'buy', qty: 1, price: 70_000,
      createdAt: '2026-12-09T01:00:00.000Z', tradeDate: '20261209', status: 'filled', filled: 1, remaining: 0, message: '전일 체결',
    };
    rawDb.prepare('INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)').run(priorArchived.requestId, JSON.stringify(priorArchived), '2026-12-09T08:00:00.000Z');
    assert.deepEqual(h.store.archivedPaperOrdersByTradeDate(TEST_DAY_COMPACT), []);
    assert.equal(h.store.archivedPaperOrdersByTradeDate('20261209').length, 1);

    const internal = h.autopilot as unknown as {
      armed: boolean; activeDay: string | null;
      scheduleSettlementReallocation(day: string, conn: ConnectionState, orders?: readonly BrokerOrder[]): void;
      runSettlementReallocation(account: string, day: string, conn?: ConnectionState, orders?: readonly BrokerOrder[]): SettlementReallocationRun;
      recordOpeningHoldingsSnapshot(account: string, day: string, conn: ConnectionState, orders?: readonly BrokerOrder[], isPreOpen?: boolean): void;
    };
    internal.armed = true;
    internal.activeDay = TEST_DAY_ISO;

    const book = makeBook(TEST_DAY_ISO, [
      makeCandidate({ code: '207940', allocatedBudget: 2_500_000, originalAllocatedBudget: 2_500_000 }),
      makeCandidate({ code: '005380', allocatedBudget: 0, originalAllocatedBudget: 0 }),
    ]);
    h.store.saveAutopilotSignalBook(h.account, TEST_DAY_ISO, book.inputsHash, book, new Date(h.now()).toISOString());

    const baseConn = await h.kis.balance(true);
    const connAtArm: ConnectionState = {
      ...baseConn, checkedAt: '2026-12-10T01:15:00.100Z',
      balance: { cash: 10_000_000, settlementCash: 10_000_000, totalEquity: 10_700_000, positions: [{ code: '005930', name: '삼성전자', qty: 10, sellable: 10, average: 70_000, price: 70_000 }] },
    };
    internal.scheduleSettlementReallocation(TEST_DAY_ISO, connAtArm, []);

    const postBalanceSellRow: BrokerOrder = {
      brokerId: '9001', date: TEST_DAY_COMPACT, orderTime: '101502', code: '005930', name: '삼성전자',
      side: 'sell', qty: 4, price: 70_000, filled: 4, remaining: 0, cancelled: false, organization: '01234',
    };
    internal.recordOpeningHoldingsSnapshot(h.account, TEST_DAY_ISO, connAtArm, [postBalanceSellRow], false);

    const sigKey = computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code: '207940', intent: 'entry', signalBucket: 'entry:20261209' });
    h.store.reserveAutopilotClaim({
      signalKey: sigKey, requestId: 'req-archived-today-buy', account: h.account, day: TEST_DAY_ISO,
      code: '207940', side: 'buy', intent: 'entry', reservedAmount: 800_000, createdAt: new Date(h.now()).toISOString(),
    });
    const archivedTodayBuy: PaperOrder = {
      requestId: 'req-archived-today-buy', code: '207940', side: 'buy', qty: 1, price: 800_000,
      createdAt: '2026-12-10T01:15:05.000Z', tradeDate: TEST_DAY_COMPACT, status: 'filled',
      brokerId: '9002', organization: '01234', filled: 1, remaining: 0, fillAmount: 800_000, message: '당일 회전 아카이브 체결',
    };
    rawDb.prepare('INSERT INTO paper_orders_archive (request_id, body, archived_at) VALUES (?, ?, ?)').run(archivedTodayBuy.requestId, JSON.stringify(archivedTodayBuy), '2026-12-10T01:15:06.000Z');

    assert.equal(internal.runSettlementReallocation(h.account, TEST_DAY_ISO, connAtArm, [postBalanceSellRow]).status, 'skipped_stale_balance');
    const countHoldWarnings = () => h.store.autopilotEvents(h.account).filter((e) => e.kind === 'signal_book' && e.level === 'warning' && /재배분 보류/.test(e.title)).length;
    assert.equal(countHoldWarnings(), 1);
    internal.runSettlementReallocation(h.account, TEST_DAY_ISO, connAtArm, [postBalanceSellRow]);
    assert.equal(countHoldWarnings(), 1);
    h.advanceMs(61_000);
    internal.runSettlementReallocation(h.account, TEST_DAY_ISO, connAtArm, [postBalanceSellRow]);
    assert.equal(countHoldWarnings(), 2);

    h.state.cash = 9_200_000;
    h.state.settlementCash = 9_200_000;
    h.state.totalEquity = 10_420_000;
    h.state.positions = [
      { pdno: '005930', prdt_name: '삼성전자', hldg_qty: '6', ord_psbl_qty: '6', pchs_avg_pric: '70000', prpr: '70000' },
      { pdno: '207940', prdt_name: '삼성바이오', hldg_qty: '1', ord_psbl_qty: '1', pchs_avg_pric: '800000', prpr: '800000' },
    ];
    const freshConn = await h.kis.balance(true);
    const committed = internal.runSettlementReallocation(h.account, TEST_DAY_ISO, freshConn, [postBalanceSellRow]);
    assert.equal(committed.status, 'committed', committed.reason);
  } finally {
    await h.cleanup();
  }
});

test('#441: WS 재구독 single-flight 병합·phase=arming·빈 집합 owner 재예약(예외 시 defense_only_rest 전환)·해제 대칭 초기화 및 사후 INVALID_STATE_PAYLOAD 검증', async (t) => {
  const h = createPr4bHarness(t);
  try {
    assert.equal(MAX_AUTOPILOT_WS_SUBSCRIPTIONS, 18);
    const internal = h.autopilot as unknown as {
      armed: boolean; activeDay: string | null; phase: string; wsMode: string; wsReconnectAttempts: number;
      resubscribeWsIfSubscribedSetChanged(day: string, codes: readonly string[]): void;
    };
    internal.armed = true; internal.activeDay = TEST_DAY_ISO; internal.phase = 'live_ws'; internal.wsMode = 'live_ws'; internal.wsReconnectAttempts = 2;

    let releaseApproval!: () => void;
    h.state.approvalGate = () => new Promise<void>((resolve) => { releaseApproval = resolve; });
    internal.resubscribeWsIfSubscribedSetChanged(TEST_DAY_ISO, ['005930']);
    internal.resubscribeWsIfSubscribedSetChanged(TEST_DAY_ISO, ['000660', '035420']);
    await new Promise((r) => setImmediate(r));
    assert.equal(internal.phase, 'arming');
    assert.equal(h.state.approvalCalls, 1);

    h.state.approvalGate = null;
    releaseApproval();
    await new Promise((r) => setImmediate(r));
    const latestSock = h.sockets.at(-1)!;
    latestSock.emit('open');
    latestSock.acknowledgeAll(['000660', '035420'], TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.realtime.autopilotSubscribedCodes().sort(), ['000660', '035420']);
    assert.equal(internal.phase, 'live_ws');

    internal.wsReconnectAttempts = 0;
    internal.resubscribeWsIfSubscribedSetChanged(TEST_DAY_ISO, []);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.realtime.socketOwner(), 'autopilot');
    assert.equal(internal.wsMode, 'defense_only_rest');

    // [1R Major-1] 구독 집합(['005930'] -> []) 전환 중 stopAutopilot 직후 reserveAutopilot() 예외 발생 시 live_ws에 고착되지 않고 즉시 defense_only_rest 전환
    internal.wsMode = 'connecting';
    internal.resubscribeWsIfSubscribedSetChanged(TEST_DAY_ISO, ['005930']);
    await new Promise((r) => setImmediate(r));
    const resumedSock = h.sockets.at(-1)!;
    resumedSock.emit('open');
    resumedSock.acknowledgeAll(['005930'], TEST_HTS_ID);
    await new Promise((r) => setImmediate(r));
    assert.equal(internal.wsMode, 'live_ws');
    assert.equal(internal.phase, 'live_ws');

    const origReserve = h.realtime.reserveAutopilot.bind(h.realtime);
    h.realtime.reserveAutopilot = () => {
      throw new Error('활성 KIS 전략이 있어 자율 운용 세션을 예약할 수 없습니다.');
    };
    internal.resubscribeWsIfSubscribedSetChanged(TEST_DAY_ISO, []);
    await new Promise((r) => setImmediate(r));
    assert.equal(internal.wsMode, 'defense_only_rest', 'reserveAutopilot 실패 시 wsMode가 live_ws에 고착되면 안 된다');
    assert.equal(internal.phase, 'defense_only_rest', 'reserveAutopilot 실패 시 phase가 defense_only_rest로 전환되어야 한다');
    h.realtime.reserveAutopilot = origReserve;

    // [1R Nit-2] disarm/haltInternal/handleAccountLeaseLost/close 시 pendingWsResubscribe = null 대칭 초기화
    const withPending = internal as unknown as { pendingWsResubscribe: unknown; armGeneration: number };
    for (const resetFn of [
      () => h.autopilot.disarm(),
      () => { internal.armed = true; h.autopilot.handleAccountLeaseLost('lease lost'); },
      () => h.autopilot.onRiskHalt(),
    ]) {
      withPending.pendingWsResubscribe = { day: TEST_DAY_ISO, codes: ['005930'], expectedGen: withPending.armGeneration };
      resetFn();
      assert.equal(withPending.pendingWsResubscribe, null);
    }

    let stateCall = 0;
    const validPreState = {
      connection: { configured: true, mode: 'paper' }, risk: { halted: false },
      executionBuyHalt: { locked: false }, paperRisk: { unresolvedCount: 0 },
      autopilot: { revision: 3, armed: false, phase: 'disarmed', calendarFresh: true, policy: { executionMode: 'live_paper' } },
    };
    const autoArmRes = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-10T08:40:00+09:00'),
      fetch: async (input, init) => {
        const u = new URL(String(input));
        const m = init?.method ?? 'GET';
        if (m === 'GET' && u.pathname === '/api/state') {
          stateCall += 1;
          if (stateCall <= 2) return Response.json(validPreState);
          return Response.json({
            ...validPreState, paperRisk: {},
            autopilot: { ...validPreState.autopilot, armed: true, phase: 'pre_open_ready', ledgerBuyAllowed: true, protectiveOnlyLatch: false, baselineUnverified: false },
          });
        }
        if (m === 'POST' && u.pathname === '/api/kis/check') {
          return Response.json({ connection: { configured: true, mode: 'paper', connected: true, authentication: { phase: 'ready' } } });
        }
        if (m === 'POST' && u.pathname === '/api/autopilot/arm') return Response.json({ armed: true });
        throw new Error(`Unexpected: ${m} ${u.pathname}`);
      },
    });
    assert.equal(autoArmRes.exitCode, 1);
    assert.equal(autoArmRes.status, 'POST_ARM_VERIFICATION_FAILED');
    assert.equal(autoArmRes.reasonCode, 'INVALID_STATE_PAYLOAD');
    assert.equal(autoArmRes.armAttempts, 1);
  } finally {
    await h.cleanup();
  }
});

test('#453: MN-1 유한 정규화 쓰로틀·N-1 만료 정리·MN-2 8초 창 거래정지/VI 차단·N-2 쿼터·N-3 확정 상한가·N-5 전용 모드/경계 검증', async (t) => {
  const h = createPr4bHarness(t);
  try {
    assert.equal(
      classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', '전송 직전 호가창 유효기간(2초)이 만료되었습니다(2105ms).'),
      classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', '호가창 수신 시각이 2초 유효기간을 초과했습니다.'),
    );
    assert.notEqual(
      classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', '호가창 수신 시각이 2초 유효기간을 초과했습니다.'),
      classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', '지정가가 KIS 가격 제한 범위를 벗어났습니다.'),
    );
    assert.notEqual(
      classifyEntrySubmitBlockedReasonKey('SUBMIT_NOT_ACCEPTED', '주문가능현금이 부족합니다(12,300원)', 'rejected'),
      classifyEntrySubmitBlockedReasonKey('SUBMIT_NOT_ACCEPTED', '모의 브로커 일반 거부', 'rejected'),
    );
    // [1R Minor-2] \bVI\b 단어 경계: 'service'/'revision' 내 부분문자열 오매칭 차단 및 단독 'VI' 정상 매칭
    assert.equal(
      classifyEntrySubmitBlockedReasonKey('SUBMIT_NOT_ACCEPTED', 'service revision invalid', 'rejected'),
      'SUBMIT_NOT_ACCEPTED:BROKER_REJECTED',
    );
    assert.equal(
      classifyEntrySubmitBlockedReasonKey('SUBMIT_NOT_ACCEPTED', 'VI 발동 구간 거부', 'rejected'),
      'SUBMIT_NOT_ACCEPTED:TRADING_HALT_OR_VI',
    );

    const internal = h.autopilot as unknown as {
      blockedAlertCooldownUntil: Map<string, number>;
      recordThrottledOrderBlocked(p: { level: 'warning' | 'error'; day: string; code?: string; intent: 'entry'; reasonKey: string; title: string; detail: string }): void;
    };
    internal.recordThrottledOrderBlocked({ level: 'warning', day: '2026-12-09', code: '005930', intent: 'entry', reasonKey: 'R1', title: '전일', detail: '전일' });
    internal.recordThrottledOrderBlocked({ level: 'warning', day: TEST_DAY_ISO, code: '005930', intent: 'entry', reasonKey: 'R2', title: '당일', detail: '당일' });
    assert.equal(internal.blockedAlertCooldownUntil.size, 1);
    assert.ok([...internal.blockedAlertCooldownUntil.keys()].every((k) => k.startsWith(`${TEST_DAY_ISO}:`)));

    const makeCtx = (bucket: string, prefetchedQuote: KisQuote): AutopilotSubmitContext => ({
      capability: AUTOPILOT_SUBMIT_CAPABILITY, account: h.account, day: TEST_DAY_ISO,
      signalKey: computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code: '005930', intent: 'entry', signalBucket: bucket }),
      intent: 'entry', assetKind: 'stock', policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      expectedPolicyRevision: h.store.autopilotConfig().revision, exchangeNotice: KRX_NOTICE, prefetchedQuote,
    });
    const basePrefetched: KisQuote = {
      code: '005930', price: 70_000, change: 1.0, upper: 91_000, lower: 49_000, tickSize: 100,
      stopped: false, liquidation: false, receivedAt: new Date(h.now() - MAX_BUY_QUOTE_AGE_MS).toISOString(),
    };
    const settleBrokerOrder = async (brokerId: string) => {
      h.state.brokerOrders.push({ odno: brokerId, ord_gno_brno: '01234', ord_dt: TEST_DAY_COMPACT, pdno: '005930', prdt_name: '삼성전자', sll_buy_dvsn_cd: '02', ord_qty: '1', ord_unpr: '70100', ord_dvsn_cd: '00', tot_ccld_qty: '1', rmn_qty: '0', cncl_yn: 'N' });
      await h.paper.refresh(true);
    };

    h.state.quoteCalls = 0;
    const exactOrder = await h.paper.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 }, () => {}, undefined, undefined, makeCtx('exact-8000', basePrefetched));
    assert.equal(exactOrder.status, 'accepted');
    assert.equal(h.state.quoteCalls, 0);
    await settleBrokerOrder(exactOrder.brokerId!);

    h.state.quoteCalls = 0;
    const overOrder = await h.paper.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 }, () => {}, undefined, undefined, makeCtx('over-8001', { ...basePrefetched, receivedAt: new Date(h.now() - (MAX_BUY_QUOTE_AGE_MS + 1)).toISOString() }));
    assert.equal(overOrder.status, 'accepted');
    assert.equal(h.state.quoteCalls, 1);
    await settleBrokerOrder(overOrder.brokerId!);

    // (c) 8초 창 내부(1,500ms)에서 VI·거래정지로 호가 교차(bid1 >= ask1) 및 quote.stopped=true 발생 시 즉시 quote 재조회로 거래정지 확정(상시 잔류하는 expectedPrice는 정상 매수를 막지 않음)
    h.state.bookExpectedPrice = 70_100;
    const normalWithAntc = await h.paper.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 }, () => {}, undefined, undefined, makeCtx('antc-normal', { ...basePrefetched, receivedAt: new Date(h.now() - 1_000).toISOString() }));
    assert.equal(normalWithAntc.status, 'accepted', '정규장 중 상시 잔류하는 output2.antc_cnpr은 정상 매수를 오차단하면 안 된다');
    await settleBrokerOrder(normalWithAntc.brokerId!);

    h.state.bookBids = [{ price: 70_200, qty: 20 }]; // VI 단일가 호가 교차(bid1 70,200 >= ask1 70,100)
    h.state.quoteStopped = true;
    h.state.quoteCalls = 0;
    await assert.rejects(
      () => h.paper.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 }, () => {}, undefined, undefined, makeCtx('mn2-halt', { ...basePrefetched, receivedAt: new Date(h.now() - 1_500).toISOString() })),
      (err: unknown) => err instanceof KisNotSent && /거래정지/.test(err.message),
    );
    assert.equal(h.state.quoteCalls, 1);

    // (d) 8초 창 내부에서 실시간 WS H0STCNT0 TRHT_YN='Y'(isRealtimeHalted=true) 감지 시 즉시 VI·거래정지 사유로 차단
    h.advanceMs(15_000);
    h.state.bookBids = [{ price: 70_000, qty: 20 }];
    h.state.quoteStopped = false;
    await assert.rejects(
      () => h.paper.submit(
        { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
        () => {},
        undefined,
        undefined,
        { ...makeCtx('mn2-ws-vi', { ...basePrefetched, receivedAt: new Date(h.now() - 1_000).toISOString() }), isRealtimeHalted: () => true },
      ),
      (err: unknown) => err instanceof KisNotSent && /변동성완화장치\(VI\)/.test(err.message),
    );
    h.state.bookExpectedPrice = undefined;

    const dedicatedDir = mkdtempSync(join(tmpdir(), 'gon-pr4b-dedicated-'));
    const dedicatedStore = new Store(join(dedicatedDir, 'dedicated.sqlite'));
    const noExtFetch: typeof fetch = async () => { throw new Error('offline'); };
    let dedicatedAutopilot: PaperAutopilot | undefined;
    try {
      const approvalBroker = new PaperBroker(dedicatedStore, h.kis, { date: TEST_DAY_ISO, requestId: randomUUID(), maxQty: 1, code: '005930' });
      dedicatedAutopilot = new PaperAutopilot({
        store: dedicatedStore, kis: h.kis, paper: approvalBroker, realtime: h.realtime,
        sync: new MarketDataSync(dedicatedStore, h.kis, new MarketData(dedicatedStore, h.kis, noExtFetch, () => false), () => false),
        dedicatedRun: true, now: h.now,
      });
      assert.equal(dedicatedAutopilot.snapshot().phase, 'restricted_disabled');
      await assert.rejects(
        () => approvalBroker.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 }, () => {}, undefined, undefined, makeCtx('dedicated-reject', { ...basePrefetched, receivedAt: new Date(h.now() - 500).toISOString() })),
        (err: unknown) => err instanceof KisNotSent && /전용 실행 모드/.test(err.message),
      );
    } finally {
      dedicatedAutopilot?.close();
      dedicatedStore.close();
      rmSync(dedicatedDir, { recursive: true, force: true });
    }

    h.advanceMs(15_000);
    h.store.updateAutopilotPolicy(h.store.autopilotConfig().revision, { executionMode: 'live_paper', buyOrderMode: 'market' });
    const n3Book = makeBook(TEST_DAY_ISO, [makeCandidate({ code: '005930', lastClose: 70_000, entryTriggerPrice: 70_000, stopPrice: 67_000, allocatedBudget: 100_000, originalAllocatedBudget: 100_000 })]);
    h.store.saveAutopilotSignalBook(h.account, TEST_DAY_ISO, n3Book.inputsHash, n3Book, new Date(h.now()).toISOString());
    await h.kis.balance(true);
    const apExec = h.autopilot as unknown as {
      armed: boolean; activeDay: string | null; armGeneration: number; wsMode: string;
      executeEntrySignal(day: string, account: string, code: string, signalKey: string, gen: number): Promise<void>;
    };
    apExec.armed = true; apExec.activeDay = TEST_DAY_ISO; apExec.wsMode = 'live_ws';
    (h.realtime as unknown as { autopilotTick: (c: string) => { code: string; price: number; time: number; stopped: boolean } }).autopilotTick = () => ({ code: '005930', price: 70_000, time: h.now(), stopped: false });
    h.state.quoteUpper = 110_000;
    h.state.buyingPowerCalls = 0;
    await apExec.executeEntrySignal(TEST_DAY_ISO, h.account, '005930', 'sig-n3-upper', apExec.armGeneration);
    assert.equal(h.state.buyingPowerCalls, 0);
    assert.ok(h.store.autopilotEvents(h.account).some((e) => /확정 상한가·호가 기준 1주 예산 미달/.test(e.title)));

    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    const quotaAcct = 'acct-n2-json-extract';
    rawDb.prepare('INSERT INTO autopilot_events (id, account, day, created_at, body) VALUES (?, ?, ?, ?, ?)').run('corrupt-ev', quotaAcct, TEST_DAY_ISO, '2026-12-10T00:00:00.000Z', '{BROKEN_JSON');
    for (let i = 0; i < MAX_AUTOPILOT_EVENTS + 5; i++) {
      h.store.appendAutopilotEvent(quotaAcct, { id: `ev-${i}`, at: new Date(TEST_NOW_MS + i * 100).toISOString(), day: TEST_DAY_ISO, level: 'info', kind: i < 10 ? 'order_submitted' : 'order_blocked', title: `이벤트 ${i}`, detail: '정상' });
    }
    assert.equal((rawDb.prepare('SELECT COUNT(*) AS cnt FROM autopilot_events WHERE account = ?').get(quotaAcct) as { cnt: number }).cnt, MAX_AUTOPILOT_EVENTS);
  } finally {
    await h.cleanup();
  }
});

test('#467 · #472 · #424: 60초 approvalCooldown 말미 1초 방어 폴링·비무장/중도해제 마감 문구 구분·손상 행 출처 우선순위·saveSync 잠금 로그', async (t) => {
  const h = createPr4bHarness(t, Date.parse('2026-12-10T15:45:00+09:00'), { seedBaseline: false });
  try {
    const closeRec = await h.autopilot.runPostCloseIfDue(TEST_DAY_ISO);
    await h.sync.waitForIdle().catch(() => {});
    assert.ok(closeRec);
    assert.equal(closeRec.completeness, 'partial');
    assert.match(closeRec.completenessNote ?? '', /무장\(가동\)되지 않은 상태에서 장후 마감/);

    // [1R Nit-1] 당일 중도 무장 후 해제되어 latch !== null이 남아 있는 날(claimedIds=0, armed=false, armedAt=null)은 순수 비무장 문구가 아닌 중도 가동 문구로 구분
    const rawDbClose = (h.store as unknown as { db: DatabaseSync }).db;
    rawDbClose.prepare('DELETE FROM autopilot_daily_close WHERE account = ? AND day = ?').run(h.account, TEST_DAY_ISO);
    h.store.seedOrRaiseAutopilotBaseline({
      account: h.account, day: TEST_DAY_ISO, currentEquity: 10_000_000, candidateBaselineEquity: 10_000_000, dailyLossLimit: 300_000, nowIso: '2026-12-10T01:30:00.000Z',
    });
    const midDisarmedClose = await h.autopilot.runPostCloseIfDue(TEST_DAY_ISO);
    await h.sync.waitForIdle().catch(() => {});
    assert.ok(midDisarmedClose);
    assert.equal(midDisarmedClose.completeness, 'partial');
    assert.match(midDisarmedClose.completenessNote ?? '', /중도 가동되었거나 개장 전 기준잔고가 없어/);

    h.advanceMs(Date.parse('2026-12-10T11:00:00+09:00') - h.now());
    h.store.savePaper({ requestId: 'open-local-order-1', code: '005930', side: 'buy', qty: 1, price: 70_000, createdAt: new Date(h.now()).toISOString(), tradeDate: TEST_DAY_COMPACT, status: 'accepted', brokerId: '7777', organization: '01234', filled: 0, remaining: 1, message: '미체결 대기' });
    const book = makeBook(TEST_DAY_ISO, [makeCandidate({ code: '005930', allocatedBudget: 500_000, originalAllocatedBudget: 500_000 })]);
    h.store.saveAutopilotSignalBook(h.account, TEST_DAY_ISO, book.inputsHash, book, new Date(h.now()).toISOString());

    const supInternal = h.autopilot as unknown as {
      armed: boolean; activeDay: string | null; phase: string; wsMode: string;
      wsReconnectAttempts: number; nextWsReconnectAtMs: number; wsInitialFastReconnectPending: boolean;
      lastDefensePollMs: number; hasActiveWsReconnectTimer: () => boolean;
      runDefensePollOnce: () => Promise<void>; runSupervisorTick: () => Promise<void>;
    };
    let defensePolls = 0;
    supInternal.armed = true; supInternal.activeDay = TEST_DAY_ISO; supInternal.phase = 'defense_only_rest'; supInternal.wsMode = 'defense_only_rest';
    supInternal.wsReconnectAttempts = 1; supInternal.nextWsReconnectAtMs = h.now() + 500; supInternal.lastDefensePollMs = -Infinity;
    supInternal.hasActiveWsReconnectTimer = () => true;
    supInternal.runDefensePollOnce = async () => { defensePolls += 1; };

    supInternal.wsInitialFastReconnectPending = false;
    await supInternal.runSupervisorTick();
    assert.equal(defensePolls, 1);

    supInternal.wsInitialFastReconnectPending = true;
    supInternal.nextWsReconnectAtMs = h.now() + 500;
    await supInternal.runSupervisorTick();
    assert.equal(defensePolls, 1);

    const rawDb = (h.store as unknown as { db: DatabaseSync }).db;
    const corruptReqId = 'req-corrupt-manual-but-autopilot';
    h.store.savePaper({ requestId: corruptReqId, code: '005930', side: 'buy', qty: 1, price: 70_000, createdAt: new Date(h.now()).toISOString(), tradeDate: TEST_DAY_COMPACT, status: 'filled', brokerId: '8801', organization: '01234', filled: 1, remaining: 0, fillAmount: 70_000, signalSource: 'manual', message: '레거시 손상 출처' });
    h.store.reserveAutopilotClaim({
      signalKey: computeAutopilotSignalKey({ account: h.account, day: TEST_DAY_ISO, code: '005930', intent: 'entry', signalBucket: 'corrupt-origin-test' }),
      requestId: corruptReqId, account: h.account, day: TEST_DAY_ISO, code: '005930', side: 'buy', intent: 'entry', reservedAmount: 70_000, createdAt: new Date(h.now()).toISOString(),
    });
    const execRes = h.store.reconcileBrokerExecutionInTx({
      accountFingerprint: h.account,
      row: { brokerId: '8801', date: TEST_DAY_COMPACT, code: '005930', name: '삼성전자', side: 'buy', qty: 1, price: 70_000, filled: 1, remaining: 0, fillAmount: 70_000, cancelled: false, organization: '01234' },
      local: h.store.findPaperOrder(corruptReqId),
      observedAt: new Date(h.now()).toISOString(),
    });
    assert.equal(execRes.status, 'recorded');
    if (execRes.status === 'recorded') assert.equal(execRes.record.signalSource, 'autopilot');
    assert.equal(displayOrders(rawDb).find((o) => o.requestId === corruptReqId)?.origin, 'autopilot');

    const warnLogs: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => { warnLogs.push(args.map(String).join(' ')); });
    const locker = new DatabaseSync(h.dbPath);
    try {
      locker.exec('BEGIN IMMEDIATE');
      assert.throws(
        () => h.store.saveSync({
          runId: 'pr4b-busy-sync', trigger: 'post_close', sourceLabel: '장후 동기화', targetDate: TEST_DAY_COMPACT,
          status: 'running', reasonCode: null, calendarSource: 'https://global.krx.co.kr', calendarVerified: true,
          scopeLimit: 28, totalSymbols: 1, succeededSymbols: 0, failedSymbols: 0, masterRefreshed: false,
          startedAt: new Date(h.now()).toISOString(), finishedAt: null,
          summary: { scopeNotice: 'test', tier1: 1, tier2: 0, tier1Truncated: false, omitted: [], halted: [], mismatch: [], failures: [] },
        }),
        /SQLITE_BUSY|database is locked/i,
      );
      locker.exec('ROLLBACK');
    } finally {
      locker.close();
    }
    const busyLogRaw = warnLogs.find((line) => line.includes('"store_save_sync_busy"'));
    assert.ok(busyLogRaw);
    assert.equal(JSON.parse(busyLogRaw).outcome, 'fast_fail');
  } finally {
    await h.cleanup();
  }
});

test('#453 R2 후속: Realtime.isAutopilotSymbolHalted + 실제 H0STCNT0(TRHT_YN=Y) WS 프레임 VI_OR_AUCTION 분류 및 tryEstablishWsOrFallback reserveAutopilot 예외 로깅 대칭화', async (t) => {
  const buildH0stcnt0Frame = (code: string, price: number, volume: number, hms: string, yyyymmdd: string, trhtYn: 'Y' | 'N'): string => {
    const row = Array(47).fill('0');
    row[0] = code; row[1] = hms; row[2] = String(price); row[13] = String(volume); row[33] = yyyymmdd; row[35] = trhtYn;
    return `0|H0STCNT0|001|${row.join('^')}`;
  };

  const h = createPr4bHarness(t);
  try {
    h.store.updateAutopilotPolicy(h.store.autopilotConfig().revision, {
      executionMode: 'live_paper',
      buyOrderMode: 'marketable_limit',
    });
    const cand = makeCandidate({
      code: '005930', lastClose: 70_000, entryTriggerPrice: 69_500, stopPrice: 67_000,
      allocatedBudget: 350_000, originalAllocatedBudget: 350_000,
    });
    const book = makeBook(TEST_DAY_ISO, [cand], ['005930']);
    h.store.saveAutopilotSignalBook(h.account, TEST_DAY_ISO, book.inputsHash, book, book.generatedAt);

    const internal = h.autopilot as unknown as {
      armed: boolean; activeDay: string | null;
      armGeneration: number; supervisorFailureCount: number; nextSupervisorRetryAtMs: number;
      wsMode: string; phase: string; wsReconnectAttempts: number;
      pendingWsResubscribe: { day: string; codes: string[]; expectedGen: number } | null;
      tryEstablishWsOrFallback(day: string, codes: string[], expectedGen?: number): Promise<void>;
    };
    await h.paper.refresh(true);
    internal.armed = true;
    internal.activeDay = TEST_DAY_ISO;
    internal.phase = 'arming';
    internal.wsMode = 'defense_only_rest';

    // 1) WS 구독 완료 -> 정상 체결 프레임(TRHT_YN='N') 후 정지 프레임(TRHT_YN='Y') 수신 시 계약 검증
    const initWsPromise = internal.tryEstablishWsOrFallback(TEST_DAY_ISO, ['005930'], internal.armGeneration);
    for (let i = 0; i < 20 && h.sockets.length === 0; i++) await new Promise((r) => setImmediate(r));
    const sock = h.sockets.at(-1)!;
    sock.emit('open');
    sock.acknowledgeAll(['005930'], TEST_HTS_ID);
    await initWsPromise;
    for (let i = 0; i < 20 && h.realtime.status().phase !== 'ready'; i++) await new Promise((r) => setImmediate(r));
    internal.wsMode = 'live_ws';
    internal.phase = 'live_ws';
    assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

    const origOrderbook = h.kis.orderbook.bind(h.kis);
    let injectedWsHaltDuringOrderbook = false;
    (h.kis as unknown as { orderbook: typeof origOrderbook }).orderbook = async (code: string, requireFresh?: boolean) => {
      const res = await origOrderbook(code, requireFresh);
      if (!injectedWsHaltDuringOrderbook && h.state.orderbookCalls >= 2) {
        injectedWsHaltDuringOrderbook = true;
        sock.frame(buildH0stcnt0Frame('005930', 70_000, 10_000, '101500', TEST_DAY_COMPACT, 'Y'));
      }
      return res;
    };

    sock.frame(buildH0stcnt0Frame('005930', 70_000, 10_000, '101500', TEST_DAY_COMPACT, 'N'));
    for (let i = 0; i < 40 && !h.store.autopilotEvents(h.account).some((e) => e.kind === 'order_blocked'); i++) {
      await new Promise((r) => setImmediate(r));
    }
    (h.kis as unknown as { orderbook: typeof origOrderbook }).orderbook = origOrderbook;

    // 기존 Fail-Closed 불변식 유지: 정지(TRHT_YN='Y') 시 autopilotTick(code)은 null, isAutopilotSymbolHalted(code)는 true
    assert.equal(h.realtime.autopilotTick('005930'), null);
    assert.equal(h.realtime.isAutopilotSymbolHalted('005930'), true);
    assert.equal(h.store.paperOrders().filter((o) => !o.notSent).length, 0);

    const blockedEvents = h.store.autopilotEvents(h.account).filter((e) => e.kind === 'order_blocked' && e.code === '005930');
    assert.equal(blockedEvents.length, 1);
    assert.match(blockedEvents[0]!.detail, /변동성완화장치\(VI\)/);
    assert.equal(classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', blockedEvents[0]!.detail), 'SUBMIT_VALIDATION_FAILED:VI_OR_AUCTION');

    h.advanceMs(65_000);
    sock.frame(buildH0stcnt0Frame('005930', 70_100, 10_500, '101605', TEST_DAY_COMPACT, 'N'));
    assert.equal(h.realtime.isAutopilotSymbolHalted('005930'), false);
    assert.notEqual(h.realtime.autopilotTick('005930'), null);

    // (1-b) buyingPower 직후(paper.submit 진입·signalCheck 단계) H0STCNT0(TRHT_YN='Y') 도착 + 6초 경과(>5,000ms) 시에도 QUOTE_STALE 대신 VI_OR_AUCTION 선행 분류 검증
    const origBuyingPower = h.kis.buyingPower.bind(h.kis);
    let injectedDuringBp = false;
    (h.kis as unknown as { buyingPower: typeof origBuyingPower }).buyingPower = async (code: string, price: number) => {
      const bp = await origBuyingPower(code, price);
      if (!injectedDuringBp) {
        injectedDuringBp = true;
        sock.frame(buildH0stcnt0Frame('005930', 70_150, 10_600, '101605', TEST_DAY_COMPACT, 'Y'));
        h.advanceMs(6_000);
      }
      return bp;
    };
    const blockedBeforeBp = h.store.autopilotEvents(h.account).filter((e) => e.kind === 'order_blocked' && e.code === '005930').length;
    sock.frame(buildH0stcnt0Frame('005930', 70_150, 10_600, '101605', TEST_DAY_COMPACT, 'N'));
    for (let i = 0; i < 40 && h.store.autopilotEvents(h.account).filter((e) => e.kind === 'order_blocked' && e.code === '005930').length <= blockedBeforeBp; i++) {
      await new Promise((r) => setImmediate(r));
    }
    (h.kis as unknown as { buyingPower: typeof origBuyingPower }).buyingPower = origBuyingPower;
    const latestBlocked = h.store.autopilotEvents(h.account).find((e) => e.kind === 'order_blocked' && e.code === '005930')!;
    assert.equal(classifyEntrySubmitBlockedReasonKey('SUBMIT_VALIDATION_FAILED', latestBlocked.detail), 'SUBMIT_VALIDATION_FAILED:VI_OR_AUCTION');

    // 2) tryEstablishWsOrFallback reserveAutopilot 예외 발생 시 enterDefenseOnly + handleSupervisorError 로깅 대칭화 검증
    const origReserve = h.realtime.reserveAutopilot.bind(h.realtime);

    // (2-a) 초기 codes=[] 진입 경로
    h.realtime.stopAutopilot();
    assert.equal(h.realtime.socketOwner(), null);
    const failuresBeforeA = internal.supervisorFailureCount;
    h.realtime.reserveAutopilot = () => { throw new Error('장전 포트폴리오 운용이 활성화되어 있어 자율 운용 세션을 예약할 수 없습니다.'); };
    await internal.tryEstablishWsOrFallback(TEST_DAY_ISO, [], internal.armGeneration);
    assert.equal(internal.wsMode, 'defense_only_rest');
    assert.equal(internal.phase, 'defense_only_rest');
    assert.equal(internal.supervisorFailureCount, failuresBeforeA + 1);
    assert.ok(Number.isFinite(internal.nextSupervisorRetryAtMs));
    assert.ok(h.store.autopilotEvents(h.account).some((e) => e.kind === 'ws_mode' && e.title === '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패'));

    // (2-b) approvalKey 발급 대기 중 pendingWsResubscribe(codes=[]) 병합 경로
    h.realtime.reserveAutopilot = origReserve;
    internal.wsReconnectAttempts = 2;
    let releaseApproval2!: () => void;
    h.state.approvalGate = () => new Promise<void>((resolve) => { releaseApproval2 = resolve; });
    const establishPromise = internal.tryEstablishWsOrFallback(TEST_DAY_ISO, ['005930'], internal.armGeneration);
    await new Promise((r) => setImmediate(r));
    internal.pendingWsResubscribe = { day: TEST_DAY_ISO, codes: [], expectedGen: internal.armGeneration };
    h.realtime.reserveAutopilot = () => { throw new Error('활성 KIS 전략이 있어 자율 운용 세션을 예약할 수 없습니다.'); };
    const failuresBeforeB = internal.supervisorFailureCount;
    h.state.approvalGate = null;
    releaseApproval2();
    await establishPromise;
    h.realtime.reserveAutopilot = origReserve;

    assert.equal(internal.wsMode, 'defense_only_rest');
    assert.equal(internal.phase, 'defense_only_rest');
    assert.equal(internal.supervisorFailureCount, failuresBeforeB + 1);
    const wsErrEventsB = h.store.autopilotEvents(h.account).filter((e) => e.kind === 'ws_mode' && e.title === '빈 구독 집합 전환 중 실시간 세션 소유권 재예약 실패');
    assert.equal(wsErrEventsB.length, 2);
  } finally {
    await h.cleanup();
  }
});
