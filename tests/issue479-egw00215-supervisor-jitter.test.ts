import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ConnectionFailure, KisQuote } from '../shared/model.ts';
import {
  DEFAULT_PAPER_AUTOPILOT_POLICY,
  paperAutopilotEventSchema,
  type PaperAutopilotCandidate,
  type PaperAutopilotSignalBook,
} from '../shared/paper-autopilot.ts';
import { afterCloseBuffer } from '../shared/trading-policy.ts';
import { MAX_BUY_QUOTE_AGE_MS, computeAutopilotSignalKey } from '../server/autopilot/execution-planner.ts';
import {
  PaperAutopilot,
  clampAutopilotUnitRandom,
  classifySupervisorError,
  computePostCloseJitterOffsetMs,
  computeSupervisorBackoffMs,
} from '../server/autopilot/service.ts';
import {
  ALLOWED_KIS_AUTH_ERROR_CODES,
  KisClient,
  KisFailure,
  KisNotSent,
  KisRejected,
  RATE_LIMIT_TPS_CODES,
  UNKNOWN_AUTH_ERROR_CODE,
  isRetryableReadFailure,
} from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, PaperBroker, type AutopilotSubmitContext } from '../server/paper.ts';
import { Realtime, assertPaperKisWsEndpoint, type SocketFactory } from '../server/realtime.ts';
import { Store } from '../server/store.ts';

const TEST_CREDS = {
  key: 'ISSUE479_KEY_SECRET',
  secret: 'ISSUE479_APP_SECRET_VAL',
  account: '87654321',
  product: '01',
};

const EMPTY_BALANCE_RESPONSE = {
  rt_cd: '0',
  output1: [],
  output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000', prvs_rcdl_excc_amt: '10000000' }],
};

const SAMPLE_QUOTE_RESPONSE = {
  rt_cd: '0',
  output: {
    stck_prpr: '72000',
    prdy_ctrt: '0.50',
    stck_mxpr: '93000',
    stck_llam: '51000',
    aspr_unit: '100',
    temp_stop_yn: 'N',
  },
};

class FakeWsSocket extends EventEmitter {
  sent: string[] = [];
  send(raw: string) {
    this.sent.push(raw);
  }
  pong() {}
  terminate() {
    this.emit('close');
  }
  frame(raw: string) {
    this.emit('message', Buffer.from(raw), false);
  }
  acknowledgeAll(codes: readonly string[], htsId: string) {
    for (const code of codes) {
      this.frame(
        JSON.stringify({ header: { tr_id: 'H0STCNT0', tr_key: code }, body: { rt_cd: '0' } }),
      );
    }
    this.frame(
      JSON.stringify({
        header: { tr_id: 'H0STCNI9', tr_key: htsId },
        body: {
          rt_cd: '0',
          output: { key: '0123456789abcdef0123456789abcdef', iv: 'abcdef0123456789' },
        },
      }),
    );
  }
}

function makeCandidate(code = '005930'): PaperAutopilotCandidate {
  const lastClose = 50_000;
  return {
    code,
    name: `종목_${code}`,
    kind: 'stock',
    sector: '전기·전자',
    heldQty: 0,
    asOfDate: '20261209',
    lastClose,
    entryTriggerPrice: 49_500,
    breakoutOnly: false,
    stopPrice: Math.floor(lastClose * 0.965),
    takeProfitPrice: Math.ceil(lastClose * 1.08),
    chandelierStop: null,
    atrValue: 1_000,
    relativeVolume: 1.8,
    votes: { trend: 1, squeeze: 1, meanReversion: 0, breakout: 1, studio: 0, totalScore: 3 },
    studioEvidence: null,
    vetoed: false,
    vetoReasons: [],
    allocatedBudget: 1_000_000,
    originalAllocatedBudget: 1_000_000,
    exposureRoom: 2_500_000,
    subscribed: true,
    sources: ['watchlist'],
    reasons: ['issue479-test'],
  };
}

function makeBook(day: string, nowMs: number, codes = ['005930']): PaperAutopilotSignalBook {
  const candidates = codes.map((c) => makeCandidate(c));
  return {
    day,
    inputsHash: 'b'.repeat(64),
    generatedAt: new Date(nowMs).toISOString(),
    midSession: false,
    cautiousMacro: false,
    studioCandidatesUsed: 0,
    etfBaskets: {},
    etfCashWeights: {},
    etfNonEquityWeights: {},
    unvaluedHeldEtf: false,
    constituentSectors: {},
    subscribedCodes: codes,
    candidates,
    warnings: [],
  };
}

interface AutopilotHarnessOptions {
  t: TestContext;
  dayIso: string;
  initialNowMs: number;
  sessionOpen?: string;
  sessionClose?: string;
  random?: () => number;
}

function createIssue479AutopilotHarness(opts: AutopilotHarnessOptions) {
  let nowMs = opts.initialNowMs;
  const sessionOpen = opts.sessionOpen ?? '09:00';
  const sessionClose = opts.sessionClose ?? '15:30';
  const tempDir = mkdtempSync(join(tmpdir(), 'gon-issue479-'));
  const dbPath = join(tempDir, 'workspace.sqlite');
  const store = new Store(dbPath);
  const sockets: FakeWsSocket[] = [];
  const htsId = 'hts479secretid';
  const initApprovalKey = 'INIT_APPROVAL_479_SECRET';

  const state = {
    balanceCalls: 0,
    dailyOrderCalls: 0,
    orderCashCalls: 0,
    orderCashResponder: null as null | (() => Response),
    balanceResponder: null as null | (() => Response),
    brokerOrders: [] as Array<Record<string, string>>,
  };

  const setNow = (nextMs: number) => {
    nowMs = nextMs;
  };

  const transport: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const code = url.searchParams.get('FID_INPUT_ISCD') ?? '005930';
    if (path === '/oauth2/tokenP') {
      return Response.json({ access_token: 'TOK_ISSUE479_SECRET', expires_in: 86_400 });
    }
    if (path === '/oauth2/Approval') {
      return Response.json({ approval_key: 'APP_ISSUE479_SECRET' });
    }
    if (path.endsWith('/inquire-balance')) {
      state.balanceCalls += 1;
      if (state.balanceResponder) return state.balanceResponder();
      return Response.json(EMPTY_BALANCE_RESPONSE);
    }
    if (path.endsWith('/inquire-daily-ccld')) {
      state.dailyOrderCalls += 1;
      return Response.json({ rt_cd: '0', output1: state.brokerOrders });
    }
    if (path.endsWith('/inquire-price')) {
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: '70000',
          prdy_ctrt: '1.00',
          stck_mxpr: '91000',
          stck_llam: '49000',
          aspr_unit: '100',
          temp_stop_yn: 'N',
          acml_vol: '500000',
          bstp_kor_isnm: '전기·전자',
          stck_shrn_iscd: code,
        },
      });
    }
    if (path.endsWith('/inquire-asking-price-exp-ccn')) {
      const output1: Record<string, string> = { aspr_acpt_hour: '101500' };
      for (let i = 1; i <= 10; i++) {
        output1[`askp${i}`] = i === 1 ? '70100' : '0';
        output1[`askp_rsqn${i}`] = i === 1 ? '20' : '0';
        output1[`bidp${i}`] = i === 1 ? '70000' : '0';
        output1[`bidp_rsqn${i}`] = i === 1 ? '20' : '0';
      }
      return Response.json({ rt_cd: '0', output1, output2: { antc_cnpr: '0' } });
    }
    if (path.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: {
          nrcvb_buy_qty: '100',
          nrcvb_buy_amt: '10000000',
          ord_psbl_cash: '10000000',
        },
      });
    }
    if (path.endsWith('/order-cash')) {
      state.orderCashCalls += 1;
      if (state.orderCashResponder) return state.orderCashResponder();
      return Response.json({
        rt_cd: '0',
        output: { ODNO: String(1001 + state.orderCashCalls), KRX_FWDG_ORD_ORGNO: '01234' },
      });
    }
    throw new Error(`Unexpected endpoint in issue479 harness: ${path}`);
  };

  const kis = new KisClient(TEST_CREDS, transport, 0, undefined, () => nowMs, { ipc: false });
  const paper = new PaperBroker(store, kis);
  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeWsSocket();
    sockets.push(sock);
    queueMicrotask(() => {
      sock.emit('open');
      sock.acknowledgeAll(['005930'], htsId);
    });
    return sock;
  }) as unknown as SocketFactory;
  const realtime = new Realtime(
    store,
    paper,
    {
      approvalKey: initApprovalKey,
      htsId,
      session: { date: opts.dayIso, open: sessionOpen, close: sessionClose, verified: true },
    },
    connect,
    () => nowMs,
  );
  const noExternalFetch: typeof fetch = async () => {
    throw new Error('offline test fetch');
  };
  const sync = new MarketDataSync(
    store,
    kis,
    new MarketData(store, kis, noExternalFetch, () => false),
    () => false,
  );
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: () => nowMs,
    random: opts.random,
  });
  const account = kis.accountFingerprint();
  const preOpenIso = `${opts.dayIso}T08:30:00.000+09:00`;
  store.seedOrRaiseAutopilotBaseline({
    account,
    day: opts.dayIso,
    currentEquity: 10_000_000,
    candidateBaselineEquity: 10_000_000,
    dailyLossLimit: 300_000,
    nowIso: preOpenIso,
  });
  store.saveAutopilotBaselineState(account, opts.dayIso, {
    preOpenVerified: true,
    unverified: false,
    reason: null,
    updatedAt: preOpenIso,
  });
  const initialBook = makeBook(opts.dayIso, nowMs);
  store.saveAutopilotSignalBook(
    account,
    opts.dayIso,
    initialBook.inputsHash,
    initialBook,
    initialBook.generatedAt,
  );

  const cleanup = async () => {
    await sync.waitForIdle().catch(() => {});
    autopilot.close();
    realtime.stop();
    kis.close();
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  };
  opts.t.after(cleanup);

  return {
    store,
    kis,
    paper,
    realtime,
    sync,
    autopilot,
    sockets,
    state,
    account,
    htsId,
    initApprovalKey,
    now: () => nowMs,
    setNow,
    cleanup,
  };
}

test('#479-KIS-1: EGW00215(HTTP 500/200 및 공백 trim) GET 조회는 rate-limit 분류·1회 재시도·로컬/IPC 동적 쿨다운 편입·서킷브레이커 미누적을 보장한다', async () => {
  assert.deepEqual([...RATE_LIMIT_TPS_CODES].sort(), ['EGW00201', 'EGW00215']);

  // 1) isRetryableReadFailure 단위 검증(공백 포함 코드 및 HTTP 상태 경계)
  assert.equal(
    isRetryableReadFailure(new KisFailure('tps', 'rate-limit', { code: ' EGW00215 ', httpStatus: undefined })),
    true,
  );
  assert.equal(
    isRetryableReadFailure(new KisRejected('tps', 'rate-limit', { code: 'EGW00215 ', httpStatus: 200 })),
    true,
  );
  for (const status of [500, 501, 502, 503] as const) {
    assert.equal(
      isRetryableReadFailure(new KisFailure('tps', 'rate-limit', { code: 'EGW00215', httpStatus: status })),
      true,
      `HTTP ${status} EGW00215는 읽기 재시도 대상이어야 한다`,
    );
  }
  assert.equal(
    isRetryableReadFailure(new KisFailure('tps', 'rate-limit', { code: 'EGW00215', httpStatus: 429 })),
    false,
  );
  assert.equal(
    isRetryableReadFailure(new KisNotSent('local', 'rate-limit', { code: 'EGW00215', httpStatus: 500 })),
    false,
  );

  // 2) 화이트리스트 GET(balance HTTP 500 공백 포함 ' EGW00215 ', dailyOrders HTTP 200 'EGW00215\t') 1차 실패 -> 2차 복구
  let balAttempts = 0;
  const balRecoverClient = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-bal', expires_in: 86_400 });
      }
      balAttempts += 1;
      if (balAttempts === 1) {
        return Response.json(
          { rt_cd: '1', msg_cd: ' EGW00215 ', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
          { status: 500 },
        );
      }
      return Response.json(EMPTY_BALANCE_RESPONSE);
    },
    0,
    undefined,
    undefined,
    { ipc: false, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
  );
  try {
    const conn = await balRecoverClient.balance();
    assert.equal(balAttempts, 2, '1차 HTTP 500 EGW00215 후 2차 재조회로 복구되어야 한다');
    assert.equal(conn.connected, true);
    assert.equal(conn.failure, null);
  } finally {
    balRecoverClient.close();
  }

  let dailyAttempts = 0;
  const dailyRecoverClient = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-daily', expires_in: 86_400 });
      }
      dailyAttempts += 1;
      if (dailyAttempts === 1) {
        return Response.json(
          { rt_cd: '1', msg_cd: 'EGW00215\t', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
          { status: 200 },
        );
      }
      return Response.json({ rt_cd: '0', output1: [] });
    },
    0,
    undefined,
    undefined,
    { ipc: false, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
  );
  try {
    const rows = await dailyRecoverClient.dailyOrders('20261216');
    assert.equal(dailyAttempts, 2, '1차 HTTP 200 EGW00215 후 2차 재조회로 복구되어야 한다');
    assert.deepEqual(rows, []);
  } finally {
    dailyRecoverClient.close();
  }

  // 3) 로컬 + 프로세스 간 IPC 동적 쿨다운 단계 증가(1400 -> 2500 캡) 및 성공 시 절반 감쇠 검증
  const ipcDir = mkdtempSync(join(tmpdir(), 'gon-kis-ipc-479-'));
  let wallMs = 1_765_867_200_000;
  let monoMs = 10_000;
  let failWith215 = true;
  const clientA = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-ipc-215', expires_in: 3_600 });
      }
      if (failWith215) {
        return Response.json(
          { rt_cd: '1', msg_cd: ' EGW00215 ', msg1: '초당 거래건수 초과' },
          { status: 500 },
        );
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      rateLimitCooldownMs: 1_400,
      ipc: { wallNow: () => wallMs },
    },
  );
  const clientB = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-ipc-215', expires_in: 3_600 });
      }
      return Response.json(SAMPLE_QUOTE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      rateLimitCooldownMs: 1_400,
      ipc: { wallNow: () => wallMs },
    },
  );
  try {
    // clientB의 lazy KisIpcCoordinator 초기화(최초 1회 정상 조회)
    await clientB.quote('005930', true);
    assert.equal(clientB.currentDynamicCooldownMs(), 0);
    wallMs += 3_000;
    monoMs += 3_000;

    await assert.rejects(
      clientA.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      }),
      (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00215',
    );
    assert.equal(clientA.currentDynamicCooldownMs(), 1_400);
    assert.equal(clientB.currentDynamicCooldownMs(), 1_400, '타 프로세스 IPC 공유 쿨다운도 1400ms로 동기화되어야 한다');

    wallMs += 3_000;
    monoMs += 3_000;
    await assert.rejects(
      clientA.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      }),
      KisFailure,
    );
    assert.equal(clientA.currentDynamicCooldownMs(), 2_500, '2차 연속 EGW00215 시 상한 2500ms로 캡되어야 한다');
    assert.equal(clientB.currentDynamicCooldownMs(), 2_500);

    failWith215 = false;
    wallMs += 3_000;
    monoMs += 3_000;
    await clientA.quote('005930', true);
    assert.equal(clientA.currentDynamicCooldownMs(), 1_250, '정상 응답 수신 시 공유 동적 쿨다운이 절반 감쇠되어야 한다');
    assert.equal(clientB.currentDynamicCooldownMs(), 1_250);
  } finally {
    clientA.close();
    clientB.close();
    rmSync(ipcDir, { recursive: true, force: true });
  }

  // 4) recordCircuitFailure: EGW00215 HTTP 500이 임계치(5회) 초과 연속 발생해도 서킷브레이커 미발동, upstream은 5회 연속 시 즉시 발동
  let tripCount = 0;
  let mode: 'egw00215' | 'upstream' = 'egw00215';
  const cbClient = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-cb', expires_in: 86_400 });
      }
      if (mode === 'egw00215') {
        return Response.json(
          { rt_cd: '1', msg_cd: 'EGW00215', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
          { status: 500 },
        );
      }
      return Response.json({ rt_cd: '1', msg_cd: 'OPSQ0002', msg1: 'upstream failure' }, { status: 500 });
    },
    0,
    undefined,
    undefined,
    {
      ipc: false,
      retryBackoffMinMs: 0,
      retryBackoffMaxMs: 0,
      rateLimitCooldownMs: 0,
      circuitBreakerThreshold: 5,
      onCircuitBreakerTrip: () => {
        tripCount += 1;
      },
    },
  );
  try {
    // 6회 호출 x 2회 시도 = 총 12회 연속 HTTP 500 EGW00215 수신
    for (let i = 0; i < 6; i++) {
      await assert.rejects(
        cbClient.balance(),
        (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00215',
      );
    }
    assert.equal(cbClient.connection().failure?.kind, 'rate-limit');
    assert.equal(tripCount, 0, 'EGW00215(rate-limit)는 서킷브레이커 실패 카운트를 누적하면 안 된다');
    assert.equal(cbClient.isCircuitBreakerActive(), false);

    // 대조군: upstream HTTP 500 5회 누적 시(balance 3회 = 2+2+1번째에서 5회 도달) 정상 발동 보존
    mode = 'upstream';
    for (let i = 0; i < 3; i++) {
      await assert.rejects(cbClient.balance(), KisFailure);
    }
    assert.equal(tripCount, 1, 'upstream 5회 연속 실패 시 P0 circuit_breaker 발동은 그대로 보존되어야 한다');
    assert.equal(cbClient.isCircuitBreakerActive(), true);
  } finally {
    cbClient.close();
  }
});

test('#479-KIS-2: 비멱등 POST(order-cash/order-rvsecncl/tokenP/Approval)는 EGW00215에서 절대 무재시도(fetch 1회)하며 HTTP 500 주문은 원장 unknown Fail-Closed를 유지한다', async (t) => {
  const scenarios = [
    {
      name: 'EGW00215 HTTP 500',
      status: 500,
      respond: () =>
        Response.json(
          { rt_cd: '1', msg_cd: ' EGW00215 ', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
          { status: 500 },
        ),
    },
    {
      name: 'EGW00215 HTTP 200',
      status: 200,
      respond: () =>
        Response.json(
          { rt_cd: '1', msg_cd: ' EGW00215 ', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
          { status: 200 },
        ),
    },
  ] as const;

  for (const scenario of scenarios) {
    let orderCalls = 0;
    const orderClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          return Response.json({ access_token: 'tok', expires_in: 86_400 });
        }
        if (String(url).endsWith('/order-cash')) {
          orderCalls += 1;
          return scenario.respond();
        }
        throw new Error(`unexpected ${String(url)}`);
      },
      0,
      undefined,
      undefined,
      { ipc: false },
    );
    try {
      await assert.rejects(
        orderClient.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
        (err: unknown) => {
          assert.ok(err instanceof KisFailure);
          assert.equal(err.kind, 'rate-limit');
          assert.equal(err.code, 'EGW00215');
          if (scenario.status === 500) {
            assert.equal(err instanceof KisRejected, false, 'HTTP 500 주문 EGW00215는 KisRejected가 아닌 KisFailure로 보존되어야 한다');
          } else {
            assert.equal(err instanceof KisRejected, true, 'HTTP 200 strict allowlist 주문 거절만 KisRejected(rate-limit)여야 한다');
          }
          return true;
        },
      );
      assert.equal(orderCalls, 1, `order-cash ${scenario.name}는 fetch 정확히 1회`);
    } finally {
      orderClient.close();
    }

    let cancelCalls = 0;
    const cancelClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          return Response.json({ access_token: 'tok', expires_in: 86_400 });
        }
        if (String(url).endsWith('/order-rvsecncl')) {
          cancelCalls += 1;
          return scenario.respond();
        }
        throw new Error(`unexpected ${String(url)}`);
      },
      0,
      undefined,
      undefined,
      { ipc: false },
    );
    try {
      await assert.rejects(
        cancelClient.cancelAll('0000000001', '01234', () => {}),
        (err: unknown) => {
          assert.ok(err instanceof KisFailure);
          assert.equal(err.kind, 'rate-limit');
          assert.equal(err.code, 'EGW00215');
          if (scenario.status === 500) {
            assert.equal(err instanceof KisRejected, false);
          } else {
            assert.equal(err instanceof KisRejected, true);
          }
          return true;
        },
      );
      assert.equal(cancelCalls, 1, `order-rvsecncl ${scenario.name}는 fetch 정확히 1회`);
    } finally {
      cancelClient.close();
    }

    let tokenCalls = 0;
    const tokenClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          tokenCalls += 1;
          return scenario.respond();
        }
        throw new Error(`unexpected ${String(url)}`);
      },
      0,
      undefined,
      undefined,
      { ipc: false },
    );
    try {
      await assert.rejects(
        tokenClient.balance(),
        (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00215',
      );
      assert.equal(tokenCalls, 1, `tokenP ${scenario.name}는 fetch 정확히 1회`);
    } finally {
      tokenClient.close();
    }

    let approvalCalls = 0;
    const approvalClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        if (String(url).endsWith('/oauth2/Approval')) {
          approvalCalls += 1;
          return scenario.respond();
        }
        throw new Error(`unexpected ${String(url)}`);
      },
      0,
      undefined,
      undefined,
      { ipc: false },
    );
    try {
      await assert.rejects(
        approvalClient.issueApprovalKey(),
        (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00215',
      );
      assert.equal(approvalCalls, 1, `Approval ${scenario.name}는 fetch 정확히 1회`);
    } finally {
      approvalClient.close();
    }
  }

  // PaperBroker 원장 통합 검증: HTTP 500 주문 EGW00215는 status === 'unknown'(Fail-Closed), HTTP 200 strict allowlist만 status === 'rejected'
  const dayIso = '2026-12-10';
  const h = createIssue479AutopilotHarness({
    t,
    dayIso,
    initialNowMs: Date.parse('2026-12-10T10:15:00+09:00'),
  });
  const prefetchedQuote: KisQuote = {
    code: '005930',
    price: 70_000,
    change: 1.0,
    upper: 91_000,
    lower: 49_000,
    tickSize: 100,
    stopped: false,
    liquidation: false,
    receivedAt: new Date(h.now() - Math.floor(MAX_BUY_QUOTE_AGE_MS / 2)).toISOString(),
  };
  let unknownTriggered = 0;
  const makeCtx = (bucket: string): AutopilotSubmitContext => ({
    capability: AUTOPILOT_SUBMIT_CAPABILITY,
    account: h.account,
    day: dayIso,
    signalKey: computeAutopilotSignalKey({
      account: h.account,
      day: dayIso,
      code: '005930',
      intent: 'entry',
      signalBucket: bucket,
    }),
    intent: 'entry',
    assetKind: 'stock',
    policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
    expectedPolicyRevision: h.store.autopilotConfig().revision,
    prefetchedQuote,
    onUnknownOrder: () => {
      unknownTriggered += 1;
    },
  });

  // 1) HTTP 200 strict allowlist EGW00215 -> 확정 거절(rejected) + fetch 1회
  h.state.orderCashCalls = 0;
  h.state.orderCashResponder = () =>
    Response.json(
      { rt_cd: '1', msg_cd: 'EGW00215', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
      { status: 200 },
    );
  const rejectedOrder = await h.paper.submit(
    { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
    () => {},
    undefined,
    undefined,
    makeCtx('http200-egw00215'),
  );
  assert.equal(h.state.orderCashCalls, 1);
  assert.equal(rejectedOrder.status, 'rejected');
  assert.equal(unknownTriggered, 0);

  // 2) HTTP 500 EGW00215 -> 원장 unknown(Fail-Closed) + onUnknownOrder 호출 + fetch 1회
  // (직전 rate-limit 거절 백오프를 경과시킨 뒤 검증)
  h.setNow(h.now() + 60_000);
  const freshQuote: KisQuote = {
    ...prefetchedQuote,
    receivedAt: new Date(h.now() - 1_000).toISOString(),
  };
  h.state.orderCashCalls = 0;
  h.state.orderCashResponder = () =>
    Response.json(
      { rt_cd: '1', msg_cd: 'EGW00215', msg1: '원장에서 허용 가능한 초당 거래건수를 초과하였습니다.' },
      { status: 500 },
    );
  const unknownOrder = await h.paper.submit(
    { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_100 },
    () => {},
    undefined,
    undefined,
    {
      ...makeCtx('http500-egw00215'),
      prefetchedQuote: freshQuote,
    },
  );
  assert.equal(h.state.orderCashCalls, 1, 'HTTP 500 주문 EGW00215에서도 order-cash는 정확히 1회만 호출되어야 한다');
  assert.equal(unknownOrder.status, 'unknown', 'HTTP 500 주문 EGW00215는 반드시 원장 unknown Fail-Closed 상태를 보존해야 한다');
  assert.equal( Boolean(unknownOrder.notSent), false);
  assert.equal(unknownTriggered, 1);
});

test('#479-KIS-3: ALLOWED_KIS_AUTH_ERROR_CODES에 EGW00215가 포함되어 인증 마스킹을 방지하고 EGW00133 60초 토큰 쿨다운은 무회귀로 보존된다', async () => {
  assert.equal(ALLOWED_KIS_AUTH_ERROR_CODES.has('EGW00215'), true);
  assert.equal(ALLOWED_KIS_AUTH_ERROR_CODES.has('EGW00201'), true);
  assert.equal(ALLOWED_KIS_AUTH_ERROR_CODES.has('EGW00133'), true);

  // 1) /oauth2/tokenP 및 /oauth2/Approval에서 EGW00215가 UNKNOWN_AUTH_ERROR로 마스킹되지 않고 원문 민감정보만 차단됨
  const secretMarker = 'SENSITIVE_UPSTREAM_MARKER_479';
  const authClient = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/oauth2/tokenP')) {
        return Response.json(
          { error_code: ' EGW00215 ', error_description: secretMarker },
          { status: 500 },
        );
      }
      if (String(url).endsWith('/oauth2/Approval')) {
        return Response.json(
          { msg_cd: ' EGW00215 ', rt_cd: '1', msg1: secretMarker },
          { status: 200 },
        );
      }
      throw new Error(`unexpected ${String(url)}`);
    },
    0,
    undefined,
    undefined,
    { ipc: false },
  );
  try {
    await assert.rejects(authClient.balance(), (err: unknown) => {
      assert.ok(err instanceof KisFailure);
      assert.equal(err.code, 'EGW00215');
      assert.notEqual(err.code, UNKNOWN_AUTH_ERROR_CODE);
      assert.equal(err.kind, 'rate-limit');
      assert.equal(err.message.includes(secretMarker), false);
      return true;
    });
    assert.equal(authClient.connection().authentication.failure?.code, 'EGW00215');

    await assert.rejects(authClient.issueApprovalKey(), (err: unknown) => {
      assert.ok(err instanceof KisFailure);
      assert.equal(err.code, 'EGW00215');
      assert.notEqual(err.code, UNKNOWN_AUTH_ERROR_CODE);
      assert.equal(err.kind, 'rate-limit');
      assert.equal(err.message.includes(secretMarker), false);
      return true;
    });
  } finally {
    authClient.close();
  }

  // 2) EGW00133 60초 토큰 발급 공유 쿨다운 무회귀 검증
  const ipcDir = mkdtempSync(join(tmpdir(), 'gon-kis-133-479-'));
  let wallMs = 1_765_867_200_000;
  let monoMs = 5_000;
  let tokenHttpCalls = 0;
  const client133 = new KisClient(
    TEST_CREDS,
    async (url) => {
      if (String(url).endsWith('/oauth2/tokenP')) {
        tokenHttpCalls += 1;
        return Response.json(
          { error_code: 'EGW00133', error_description: '1분당 1회 발급 제한' },
          { status: 403 },
        );
      }
      return Response.json(EMPTY_BALANCE_RESPONSE);
    },
    0,
    undefined,
    () => wallMs,
    {
      ipcDir,
      monotonicNow: () => monoMs,
      ipc: { wallNow: () => wallMs },
    },
  );
  try {
    await assert.rejects(
      client133.balance(),
      (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00133',
    );
    assert.equal(tokenHttpCalls, 1);

    // 30초 경과(< 60초): 2차 tokenP 실제 HTTP 전송이 0회로 차단되어야 한다
    wallMs += 30_000;
    monoMs += 30_000;
    await assert.rejects(
      client133.balance(),
      (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.code === 'EGW00133',
    );
    assert.equal(tokenHttpCalls, 1, 'EGW00133 60초 토큰 쿨다운 중 추가 tokenP HTTP 호출은 0회여야 한다');
  } finally {
    client133.close();
    rmSync(ipcDir, { recursive: true, force: true });
  }
});

test('#479-AP-1: handleSupervisorError는 300s 지수 상한·주입 random ±20% 지터·[4_000, 300_000]ms 클램프·NaN/경계값 방어를 보장한다', async (t) => {
  // 1) 순수 클램프 및 백오프 수식 경계값 검증(비수치 런타임 입력 방어 포함, #483 Nit 1)
  assert.equal(clampAutopilotUnitRandom(Number.NaN), 0.5);
  assert.equal(clampAutopilotUnitRandom(undefined as unknown as number), 0.5);
  assert.equal(clampAutopilotUnitRandom(null as unknown as number), 0.5);
  assert.equal(clampAutopilotUnitRandom('0.2' as unknown as number), 0.5);
  assert.equal(clampAutopilotUnitRandom({} as unknown as number), 0.5);
  assert.equal(clampAutopilotUnitRandom(true as unknown as number), 0.5);
  assert.equal(computeSupervisorBackoffMs(0, undefined as unknown as number), 5_000);
  assert.equal(computePostCloseJitterOffsetMs(null as unknown as number), 2_500);
  assert.equal(clampAutopilotUnitRandom(-Infinity), 0);
  assert.equal(clampAutopilotUnitRandom(-0.25), 0);
  assert.equal(clampAutopilotUnitRandom(0), 0);
  assert.ok(clampAutopilotUnitRandom(1) < 1 && clampAutopilotUnitRandom(1) > 0.999999999999);
  assert.ok(clampAutopilotUnitRandom(Infinity) < 1);

  const expectedNeutralSeries = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
  for (let count = 0; count < expectedNeutralSeries.length; count++) {
    assert.equal(computeSupervisorBackoffMs(count, 0.5), expectedNeutralSeries[count]);
  }
  assert.equal(computeSupervisorBackoffMs(0, 0), 4_000);
  assert.equal(computeSupervisorBackoffMs(0, -10), 4_000);
  assert.equal(computeSupervisorBackoffMs(0, 1), 6_000);
  assert.equal(computeSupervisorBackoffMs(0, Infinity), 6_000);
  assert.equal(computeSupervisorBackoffMs(0, Number.NaN), 5_000);
  assert.equal(computeSupervisorBackoffMs(5, 1), 192_000);
  assert.equal(computeSupervisorBackoffMs(6, 0), 240_000);
  assert.equal(computeSupervisorBackoffMs(6, 0.5), 300_000);
  assert.equal(computeSupervisorBackoffMs(6, 1), 300_000, '300s + 20%도 상한 300_000ms로 클램프되어야 한다');
  assert.equal(computeSupervisorBackoffMs(99, 10), 300_000);

  // 2) 실제 PaperAutopilot 인스턴스의 handleSupervisorError 상태 전이 및 예외 random 방어 검증
  const rngQueue: Array<() => number> = [
    () => 0, // count=0 -> 4,000ms (-20%)
    () => 1, // count=1 -> 12,000ms (+20%)
    () => Number.NaN, // count=2 -> 20,000ms (0%)
    () => {
      throw new Error('broken-rng');
    }, // count=3 -> 40,000ms (예외 시 NaN -> 0.5 폴백)
    () => 0.5, // count=4 -> 80,000ms
    () => 0.5, // count=5 -> 160,000ms
    () => 0.5, // count=6 -> 300,000ms (선언 상한 도달)
    () => 1.5, // count=7 -> 300,000ms (상한 클램프)
  ];
  let rngIdx = 0;
  const h = createIssue479AutopilotHarness({
    t,
    dayIso: '2026-12-10',
    initialNowMs: Date.parse('2026-12-10T10:15:00+09:00'),
    random: () => {
      const fn = rngQueue[Math.min(rngIdx, rngQueue.length - 1)]!;
      rngIdx += 1;
      return fn();
    },
  });
  const internal = h.autopilot as unknown as {
    supervisorFailureCount: number;
    nextSupervisorRetryAtMs: number;
    handleSupervisorError(err: unknown, context?: string): void;
  };

  const expectedBackoffs = [4_000, 12_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000];
  for (let i = 0; i < expectedBackoffs.length; i++) {
    internal.handleSupervisorError(
      new KisFailure('TPS 초과', 'rate-limit', { code: 'EGW00215', httpStatus: 500 }),
    );
    assert.equal(internal.supervisorFailureCount, i + 1);
    assert.equal(internal.nextSupervisorRetryAtMs - h.now(), expectedBackoffs[i]);
  }
  const latestEvent = h.store.autopilotEvents(h.account)[0];
  assert.ok(latestEvent);
  assert.match(latestEvent.detail, /300초 백오프 후 재시도합니다\./);

  // 3) 백오프 대기 중(nowMs < nextSupervisorRetryAtMs)에도 안전 가드(risk.halted 등)가 선행 동작하는지 검증
  await h.autopilot.arm({ requirePaperAccount: true });
  internal.supervisorFailureCount = 3;
  internal.handleSupervisorError(
    new KisFailure('TPS 초과', 'rate-limit', { code: 'EGW00215', httpStatus: 500 }),
  );
  assert.ok(h.now() < internal.nextSupervisorRetryAtMs);
  h.store.update((state) => {
    state.risk.halted = true;
  });
  await h.autopilot.runSupervisorTick();
  assert.equal(
    h.autopilot.snapshot().phase,
    'halted',
    '백오프 대기 중에도 checkRuntimeSafetyGuards 선행 구조가 보존되어야 한다',
  );
});

test('#479-AP-2: ConnectionFailure.kind 9종 전수 및 비-KisFailure 런타임 예외가 warning/error 레벨·분류 태그·마스킹·스키마 계약을 준수한다', async (t) => {
  const h = createIssue479AutopilotHarness({
    t,
    dayIso: '2026-12-10',
    initialNowMs: Date.parse('2026-12-10T10:15:00+09:00'),
    random: () => 0.5,
  });
  const internal = h.autopilot as unknown as {
    supervisorFailureCount: number;
    handleSupervisorError(err: unknown, context?: string): void;
  };

  const transientKinds: readonly ConnectionFailure['kind'][] = [
    'rate-limit',
    'upstream',
    'network',
    'expired',
  ];
  const permanentKinds: readonly ConnectionFailure['kind'][] = [
    'permission',
    'invalid',
    'missing',
    'contract',
    'rejected',
  ];
  assert.equal(transientKinds.length + permanentKinds.length, 9, 'ConnectionFailure.kind 9종 전수 검증');

  const secretPayload = `key=${TEST_CREDS.key} secret=${TEST_CREDS.secret} hts=${h.htsId} app=${h.initApprovalKey}`;

  for (const kind of transientKinds) {
    internal.supervisorFailureCount = 0;
    const err = new KisFailure(`일시 오류 진단 ${secretPayload}`, kind, {
      code: kind === 'rate-limit' ? 'EGW00215' : 'OPSQ0002',
    });
    const cls = classifySupervisorError(err);
    assert.equal(cls.level, 'warning');
    assert.equal(cls.tag, `[transient:${kind}]`);

    internal.handleSupervisorError(err, `테스트_${kind}`);
    const event = h.store.autopilotEvents(h.account)[0];
    assert.ok(event);
    paperAutopilotEventSchema.parse(event);
    assert.equal(event.level, 'warning');
    assert.equal(event.kind, 'ws_mode');
    assert.equal(event.title, `테스트_${kind}`);
    assert.equal(event.detail.startsWith(`[transient:${kind}] `), true);
    assert.equal(event.detail.includes(TEST_CREDS.key), false);
    assert.equal(event.detail.includes(TEST_CREDS.secret), false);
    assert.equal(event.detail.includes(h.htsId), false);
    assert.equal(event.detail.includes(h.initApprovalKey), false);
  }

  for (const kind of permanentKinds) {
    internal.supervisorFailureCount = 0;
    const err =
      kind === 'rejected'
        ? new KisRejected(`거부 오류 진단 ${secretPayload}`, 'rejected', { code: 'APBK0013' })
        : new KisFailure(`영구 오류 진단 ${secretPayload}`, kind, { code: 'EGW00103' });
    const cls = classifySupervisorError(err);
    assert.equal(cls.level, 'error');
    assert.equal(cls.tag, `[permanent:${kind}]`);

    internal.handleSupervisorError(err, `테스트_${kind}`);
    const event = h.store.autopilotEvents(h.account)[0];
    assert.ok(event);
    paperAutopilotEventSchema.parse(event);
    assert.equal(event.level, 'error');
    assert.equal(event.kind, 'ws_mode');
    assert.equal(event.title, `테스트_${kind}`);
    assert.equal(event.detail.startsWith(`[permanent:${kind}] `), true);
    assert.equal(event.detail.includes(TEST_CREDS.key), false);
    assert.equal(event.detail.includes(TEST_CREDS.secret), false);
    assert.equal(event.detail.includes(h.htsId), false);
    assert.equal(event.detail.includes(h.initApprovalKey), false);
  }

  // 비-KisFailure 런타임 예외(Error 인스턴스 및 원시값)
  for (const runtimeErr of [new TypeError(`런타임 예외 ${secretPayload}`), '비정형 문자열 예외'] as const) {
    internal.supervisorFailureCount = 0;
    const cls = classifySupervisorError(runtimeErr);
    assert.equal(cls.level, 'error');
    assert.equal(cls.tag, '[runtime:unknown]');

    internal.handleSupervisorError(runtimeErr, '테스트_runtime');
    const event = h.store.autopilotEvents(h.account)[0];
    assert.ok(event);
    paperAutopilotEventSchema.parse(event);
    assert.equal(event.level, 'error');
    assert.equal(event.detail.startsWith('[runtime:unknown] '), true);
    assert.equal(event.detail.includes(TEST_CREDS.key), false);
    assert.equal(event.detail.includes(TEST_CREDS.secret), false);
    assert.equal(event.detail.includes(h.htsId), false);
    assert.equal(event.detail.includes(h.initApprovalKey), false);
  }
});

test('#479-AP-3: runSupervisorTick은 일반일(15:40)과 특수일(16:40)에 거래일별 1~4초 비차단 지터를 적용하고 WS 해제 선행·타이머 정리·armGeneration 가드를 보장한다', async (t) => {
  // 0) 1~4초 지터 오프셋 경계 검증 및 afterCloseBuffer 무변경 검증
  assert.equal(computePostCloseJitterOffsetMs(0), 1_000);
  assert.equal(computePostCloseJitterOffsetMs(-5), 1_000);
  assert.equal(computePostCloseJitterOffsetMs(0.5), 2_500);
  assert.equal(computePostCloseJitterOffsetMs(Number.NaN), 2_500);
  assert.equal(computePostCloseJitterOffsetMs(1), 4_000);
  assert.equal(computePostCloseJitterOffsetMs(9), 4_000);
  assert.equal(afterCloseBuffer('20261210', Date.parse('2026-12-10T15:40:00+09:00')), true);
  assert.equal(afterCloseBuffer('20261119', Date.parse('2026-11-19T15:40:00+09:00')), false);
  assert.equal(afterCloseBuffer('20261119', Date.parse('2026-11-19T16:40:00+09:00')), true);

  // 1) 일반일(2026-12-10, 15:30 폐장 -> 15:40 버퍼): 비차단 2,500ms 지터 유예, WS 즉시 해제, 도달 전 post_close_done 미전이, 도달 후 실행
  {
    let randomCalls = 0;
    const h = createIssue479AutopilotHarness({
      t,
      dayIso: '2026-12-10',
      initialNowMs: Date.parse('2026-12-10T15:25:00+09:00'),
      random: () => {
        randomCalls += 1;
        return 0.5; // 2,500ms 고정 샘플
      },
    });
    const armSnap = await h.autopilot.arm({ requirePaperAccount: true });
    assert.equal(armSnap.armed, true);
    assert.equal(h.realtime.socketOwner(), 'autopilot');

    const balanceBeforeBuffer = h.state.balanceCalls;
    h.setNow(Date.parse('2026-12-10T15:40:00.000+09:00'));
    const wallStart = performance.now();
    await h.autopilot.runSupervisorTick();
    const elapsedMs = performance.now() - wallStart;

    assert.ok(elapsedMs < 200, `블로킹 sleep 없이 즉시 반환되어야 한다 (실측 ${elapsedMs.toFixed(1)}ms)`);
    assert.equal(h.realtime.socketOwner(), null, '버퍼 도달 즉시 stopAutopilot WS 해제는 선행되어야 한다');
    assert.equal(h.autopilot.snapshot().wsMode, 'idle');
    assert.notEqual(
      h.autopilot.snapshot().phase,
      'post_close_done',
      'runPostCloseIfDue 완료 전에 post_close_done으로 선행 전이하면 안 된다',
    );
    assert.equal(h.autopilot.snapshot().dailyClose, null);
    assert.equal(h.state.balanceCalls, balanceBeforeBuffer, '지터 오프셋 미도달 시 잔고 조회가 발생하면 안 된다');
    assert.equal(h.autopilot.hasActivePostCloseJitterTimer(), true);
    assert.equal(randomCalls, 1, '거래일별 지터 오프셋은 1회 샘플링되어야 한다');

    // 15:40:02.000(< 15:40:02.500): 여전히 유예 유지 및 동일 거래일 재샘플링 0회
    h.setNow(Date.parse('2026-12-10T15:40:02.000+09:00'));
    await h.autopilot.runSupervisorTick();
    assert.equal(randomCalls, 1, '동일 거래일에는 지터 오프셋을 재샘플링하면 안 된다');
    assert.equal(h.autopilot.snapshot().dailyClose, null);
    assert.notEqual(h.autopilot.snapshot().phase, 'post_close_done');

    // 15:40:02.500(>= 15:40:02.500): 지터 목표 도달 시 runPostCloseIfDue 실행 및 post_close_done 전이
    h.setNow(Date.parse('2026-12-10T15:40:02.500+09:00'));
    await h.autopilot.runSupervisorTick();
    assert.equal(h.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.ok(h.autopilot.snapshot().dailyClose, '지터 도달 후 dailyClose가 생성되어야 한다');
    assert.equal(h.autopilot.snapshot().phase, 'post_close_done');
    assert.ok(h.state.balanceCalls > balanceBeforeBuffer);
  }

  // 2) 특수 세션일(2026-11-19 수능일, 10:00~16:30 -> 16:40 버퍼): 15:40 미동작 + 16:40 동적 1~4초 지터 유예 후 실행
  {
    const h = createIssue479AutopilotHarness({
      t,
      dayIso: '2026-11-19',
      initialNowMs: Date.parse('2026-11-19T15:25:00+09:00'),
      sessionOpen: '10:00',
      sessionClose: '16:30',
      random: () => 0.7, // 1_000 + round(0.7 * 3_000) = 3_100ms
    });
    await h.autopilot.arm({ requirePaperAccount: true });
    assert.equal(h.realtime.socketOwner(), 'autopilot');

    // 15:40:05 KST: 수능일 정규장 진행 중이므로 WS 유지·장후 마감 미진입(15:40 하드코딩 없음 증명)
    h.setNow(Date.parse('2026-11-19T15:40:05.000+09:00'));
    await h.autopilot.runSupervisorTick();
    assert.equal(h.realtime.socketOwner(), 'autopilot');
    assert.equal(h.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.equal(h.autopilot.snapshot().dailyClose, null);

    // 16:40:00 KST: 동적 버퍼 도달 -> WS 즉시 해제 + 3,100ms 비차단 지터 유예
    const balanceBefore1640 = h.state.balanceCalls;
    h.setNow(Date.parse('2026-11-19T16:40:00.000+09:00'));
    await h.autopilot.runSupervisorTick();
    assert.equal(h.realtime.socketOwner(), null);
    assert.equal(h.autopilot.hasActivePostCloseJitterTimer(), true);
    assert.equal(h.state.balanceCalls, balanceBefore1640);
    assert.notEqual(h.autopilot.snapshot().phase, 'post_close_done');

    // 16:40:03.100 KST: 지터 도달 -> runPostCloseIfDue 실행 및 post_close_done 전이
    h.setNow(Date.parse('2026-11-19T16:40:03.100+09:00'));
    await h.autopilot.runSupervisorTick();
    assert.equal(h.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.ok(h.autopilot.snapshot().dailyClose);
    assert.equal(h.autopilot.snapshot().phase, 'post_close_done');
  }

  // 3) 직접 runPostCloseIfDue() 무변경(15:40:00 정각 즉시 실행), stopSupervisorTimer()/close() 타이머 해제 및 armGeneration 가드 검증
  {
    const hDirect = createIssue479AutopilotHarness({
      t,
      dayIso: '2026-12-10',
      initialNowMs: Date.parse('2026-12-10T15:40:00.000+09:00'),
      random: () => 1, // 4,000ms 지터여도 직접 호출은 즉시 실행되어야 한다
    });
    const directClose = await hDirect.autopilot.runPostCloseIfDue('2026-12-10');
    assert.ok(directClose, '직접 runPostCloseIfDue() 호출 경로는 15:40:00 정각에도 지터 없이 즉시 실행되어야 한다');
  }

  {
    // 짧은 지터(1,000ms) + armGeneration 불일치 및 stopSupervisorTimer/close 정리 검증
    const hGuard = createIssue479AutopilotHarness({
      t,
      dayIso: '2026-12-10',
      initialNowMs: Date.parse('2026-12-10T15:25:00+09:00'),
      random: () => 0, // 1,000ms
    });
    await hGuard.autopilot.arm({ requirePaperAccount: true });

    // (a) stopSupervisorTimer() 호출 시 예약된 유예 타이머 즉시 해제
    hGuard.setNow(Date.parse('2026-12-10T15:40:00.000+09:00'));
    await hGuard.autopilot.runSupervisorTick();
    assert.equal(hGuard.autopilot.hasActivePostCloseJitterTimer(), true);
    const internal = hGuard.autopilot as unknown as {
      armGeneration: number;
      stopSupervisorTimer(): void;
      schedulePostCloseJitterTimer(delayMs: number, expectedArmGen: number): void;
    };
    internal.stopSupervisorTimer();
    assert.equal(hGuard.autopilot.hasActivePostCloseJitterTimer(), false, 'stopSupervisorTimer()는 유예 타이머를 즉시 해제해야 한다');

    // (b) armGeneration 변경 후 만료 세대 타이머 콜백이 실행되어도 post-close가 호출되지 않음
    const staleGen = internal.armGeneration;
    hGuard.setNow(Date.parse('2026-12-10T15:40:05.000+09:00'));
    const balanceBeforeStaleFire = hGuard.state.balanceCalls;
    internal.schedulePostCloseJitterTimer(10, staleGen);
    assert.equal(hGuard.autopilot.hasActivePostCloseJitterTimer(), true);
    internal.armGeneration += 1; // 타이머는 남겨둔 채 세대만 변경하여 콜백 내부 armGeneration 가드 직접 검증
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(hGuard.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.equal(
      hGuard.state.balanceCalls,
      balanceBeforeStaleFire,
      'armGeneration이 변경된 구세대 타이머 콜백은 runSupervisorTick/runPostCloseIfDue를 실행하면 안 된다',
    );
    assert.equal(hGuard.autopilot.snapshot().dailyClose, null);

    // (c) 실제 깨움 타이머(setTimeout) 자동 발화로 수퍼바이저 수동 호출 없이도 runPostCloseIfDue 완료 전이 검증
    const hAutoWake = createIssue479AutopilotHarness({
      t,
      dayIso: '2026-12-10',
      initialNowMs: Date.parse('2026-12-10T15:25:00+09:00'),
      random: () => 0, // 1,000ms 지터
    });
    await hAutoWake.autopilot.arm({ requirePaperAccount: true });
    hAutoWake.setNow(Date.parse('2026-12-10T15:40:00.980+09:00')); // 잔여 20ms
    await hAutoWake.autopilot.runSupervisorTick();
    assert.equal(hAutoWake.autopilot.hasActivePostCloseJitterTimer(), true);
    assert.equal(hAutoWake.autopilot.snapshot().dailyClose, null);
    hAutoWake.setNow(Date.parse('2026-12-10T15:40:01.005+09:00'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(hAutoWake.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.ok(hAutoWake.autopilot.snapshot().dailyClose, '깨움 타이머 자동 발화로 장후 마감이 완료되어야 한다');
    assert.equal(hAutoWake.autopilot.snapshot().phase, 'post_close_done');

    // (d) close() 호출 시 활성 유예 타이머 즉시 해제
    internal.schedulePostCloseJitterTimer(60_000, internal.armGeneration);
    assert.equal(hGuard.autopilot.hasActivePostCloseJitterTimer(), true);
    hGuard.autopilot.close();
    assert.equal(hGuard.autopilot.hasActivePostCloseJitterTimer(), false, 'close()는 유예 타이머를 확실히 해제해야 한다');
  }

  // 4) [#483 Minor 1 · Minor 2] autoPostClose=false 즉시 전이 · pendingPostCloseWakeup microtask 재기동 · 익일 롤오버 재샘플링
  {
    // (a) autoPostClose === false: 불필요한 1~4초 지터 타이머 예약이나 random 샘플링 없이 즉시 post_close_done 전이
    let noPostCloseRandomCalls = 0;
    const hDisabled = createIssue479AutopilotHarness({
      t, dayIso: '2026-12-10', initialNowMs: Date.parse('2026-12-10T15:25:00+09:00'),
      random: () => { noPostCloseRandomCalls += 1; return 1; },
    });
    hDisabled.store.updateAutopilotPolicy(hDisabled.store.autopilotConfig().revision, {
      executionMode: 'live_paper',
      autoPostClose: false,
    });
    await hDisabled.autopilot.arm({ requirePaperAccount: true });
    assert.equal(hDisabled.realtime.socketOwner(), 'autopilot');

    const balanceBeforeDisabledClose = hDisabled.state.balanceCalls;
    hDisabled.setNow(Date.parse('2026-12-10T15:40:00.000+09:00'));
    await hDisabled.autopilot.runSupervisorTick();
    assert.equal(hDisabled.realtime.socketOwner(), null);
    assert.equal(hDisabled.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.equal(noPostCloseRandomCalls, 0);
    assert.equal(hDisabled.state.balanceCalls, balanceBeforeDisabledClose);
    assert.equal(hDisabled.autopilot.snapshot().wsMode, 'idle');
    assert.equal(hDisabled.autopilot.snapshot().phase, 'post_close_done');
    assert.equal(hDisabled.autopilot.snapshot().dailyClose, null);

    // (b) pendingPostCloseWakeup microtask 재기동: supervisorRunning=true 진행 중 타이머 발화 시 종료 직후 microtask로 자동 완료
    const hPendingWake = createIssue479AutopilotHarness({
      t, dayIso: '2026-12-10', initialNowMs: Date.parse('2026-12-10T15:25:00+09:00'), random: () => 0,
    });
    await hPendingWake.autopilot.arm({ requirePaperAccount: true });
    const pendingInternal = hPendingWake.autopilot as unknown as {
      armGeneration: number; supervisorRunning: boolean; pendingPostCloseWakeup: boolean;
      wsMode: string; lastDefensePollMs: number;
      schedulePostCloseJitterTimer(delayMs: number, expectedArmGen: number): void;
    };
    hPendingWake.store.saveAutopilotPosition(hPendingWake.account, {
      code: '005930', name: '삼성전자', kind: 'stock', qty: 1, sellableQty: 1, managedQty: 1,
      averagePrice: 70_000, currentPrice: 70_000, highestPrice: 70_000, atrValue: 1_000,
      stopLossPrice: 68_000, chandelierStopPrice: 68_000, effectiveStopPrice: 68_000, takeProfitPrice: 75_000,
      distanceToStopPct: 2.85, entryDay: '2026-12-10', carriedOver: false,
      updatedAt: '2026-12-10T06:25:00.000Z', managedByAutopilot: true, positionGeneration: 1,
    });
    hPendingWake.setNow(Date.parse('2026-12-10T15:28:00.000+09:00'));
    pendingInternal.wsMode = 'defense_only_rest';
    pendingInternal.lastDefensePollMs = -Infinity;
    let releaseInflightBalance!: () => void;
    const inflightBalanceGate = new Promise<void>((resolve) => { releaseInflightBalance = resolve; });
    const origRefresh = hPendingWake.paper.refresh.bind(hPendingWake.paper);
    let gatedOnce = false;
    (hPendingWake.paper as unknown as { refresh: typeof origRefresh }).refresh = async (fresh?: boolean) => {
      if (!gatedOnce) { gatedOnce = true; await inflightBalanceGate; }
      return origRefresh(fresh);
    };

    const inflightTickPromise = hPendingWake.autopilot.runSupervisorTick();
    await Promise.resolve();
    assert.equal(pendingInternal.supervisorRunning, true);

    pendingInternal.schedulePostCloseJitterTimer(15, pendingInternal.armGeneration);
    assert.equal(hPendingWake.autopilot.hasActivePostCloseJitterTimer(), true);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(hPendingWake.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.equal(pendingInternal.pendingPostCloseWakeup, true);

    hPendingWake.setNow(Date.parse('2026-12-10T15:40:01.200+09:00'));
    releaseInflightBalance();
    await inflightTickPromise;
    for (let wait = 0; wait < 20 && hPendingWake.autopilot.snapshot().phase !== 'post_close_done'; wait++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(pendingInternal.pendingPostCloseWakeup, false);
    assert.equal(hPendingWake.autopilot.snapshot().phase, 'post_close_done');
    assert.ok(hPendingWake.autopilot.snapshot().dailyClose);

    // (c) 익일(2026-12-10 -> 2026-12-11) 롤오버 시 resolvePostCloseJitterOffsetMs(day) 거래일별 재샘플링 검증
    const daySamples = [0, 1]; // Day 1: 0 -> 1,000ms / Day 2: 1 -> 4,000ms
    let daySampleIdx = 0;
    const hRollover = createIssue479AutopilotHarness({
      t, dayIso: '2026-12-10', initialNowMs: Date.parse('2026-12-10T15:25:00+09:00'),
      random: () => daySamples[Math.min(daySampleIdx++, daySamples.length - 1)]!,
    });
    await hRollover.autopilot.arm({ requirePaperAccount: true });

    hRollover.setNow(Date.parse('2026-12-10T15:40:00.000+09:00'));
    await hRollover.autopilot.runSupervisorTick();
    assert.equal(daySampleIdx, 1);
    assert.notEqual(hRollover.autopilot.snapshot().phase, 'post_close_done');
    hRollover.setNow(Date.parse('2026-12-10T15:40:01.000+09:00'));
    await hRollover.autopilot.runSupervisorTick();
    assert.equal(hRollover.autopilot.snapshot().phase, 'post_close_done');
    assert.equal(daySampleIdx, 1);

    hRollover.setNow(Date.parse('2026-12-11T08:45:00.000+09:00'));
    await hRollover.autopilot.runSupervisorTick();
    assert.equal(hRollover.autopilot.snapshot().day, '2026-12-11');
    assert.equal(hRollover.autopilot.snapshot().phase, 'pre_open_ready');

    hRollover.setNow(Date.parse('2026-12-11T15:40:02.000+09:00'));
    await hRollover.autopilot.runSupervisorTick();
    assert.equal(daySampleIdx, 2);
    assert.equal(hRollover.autopilot.hasActivePostCloseJitterTimer(), true);
    assert.notEqual(hRollover.autopilot.snapshot().phase, 'post_close_done');

    hRollover.setNow(Date.parse('2026-12-11T15:40:04.000+09:00'));
    await hRollover.autopilot.runSupervisorTick();
    assert.equal(hRollover.autopilot.hasActivePostCloseJitterTimer(), false);
    assert.equal(hRollover.autopilot.snapshot().phase, 'post_close_done');
    assert.equal(hRollover.autopilot.snapshot().dailyClose?.day, '2026-12-11');
  }
});
