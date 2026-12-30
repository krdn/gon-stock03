import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { paperLedgerSchema } from '../shared/contracts.ts';
import type { PaperOrder, State, StateSnapshot } from '../shared/model.ts';
import {
  PROLONGED_HALT_MILESTONES_MINUTES,
  UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS,
  computeHighestProlongedHaltMilestone,
  paperAutopilotSnapshotSchema,
} from '../shared/paper-autopilot.ts';
import { runPreOpenAutoArm } from '../scripts/pre-open-auto-arm.ts';
import {
  AutopilotHttpError,
  PaperAutopilot,
  type PaperAutopilotOptions,
} from '../server/autopilot/service.ts';
import { makeServer } from '../server/http.ts';
import { KisClient, KisFailure } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { P0AlertNotifier, type P0AlertInput } from '../server/notifier.ts';
import { displayOrders, projectAuditTimeline } from '../server/order-history.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, PaperBroker, type PaperApproval } from '../server/paper.ts';
import { Realtime, type SocketFactory } from '../server/realtime.ts';
import { AutopilotHaltedConflictError, Store } from '../server/store.ts';
import {
  formatAutopilotHaltElapsedLabel,
  isAlertingChannelExplicitlyDisabled,
} from '../src/components/paper-autopilot-helpers.ts';

const TEST_CREDS = {
  key: 'CANARY_APP_KEY_531_SECRET',
  secret: 'CANARY_APP_SECRET_531_VAL',
  account: '50987654',
  product: '01',
} as const;

const ALT_CREDS = {
  key: 'ALT_APP_KEY_531_SECRET_02',
  secret: 'ALT_APP_SECRET_531_VAL_02',
  account: '50112233',
  product: '01',
} as const;

class InertSocket extends EventEmitter {
  send() {}
  pong() {}
  terminate() {
    this.emit('close');
  }
}

const INERT_SOCKET_FACTORY = (() => new InertSocket()) as unknown as SocketFactory;

function makeAutopilotBundle(params: {
  store: Store;
  kis: KisClient;
  paper?: PaperBroker;
  now?: () => number;
  notifier?: P0AlertNotifier;
  readPromotedStudioCandidates?: PaperAutopilotOptions['readPromotedStudioCandidates'];
}) {
  const readNow = params.now ?? (() => Date.now());
  const paper = params.paper ?? new PaperBroker(params.store, params.kis);
  const market = new MarketData(params.store, params.kis);
  const sync = new MarketDataSync(params.store, params.kis, market, () => false);
  const realtime = new Realtime(
    params.store,
    paper,
    Realtime.configuration(undefined, {}),
    INERT_SOCKET_FACTORY,
    readNow,
  );
  const autopilot = new PaperAutopilot({
    store: params.store,
    kis: params.kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: readNow,
    notifier: params.notifier,
    readPromotedStudioCandidates: params.readPromotedStudioCandidates,
  });
  const closeBundle = () => {
    autopilot.close();
    sync.close();
    market.close();
    realtime.stopAutopilot();
  };
  return { paper, market, sync, realtime, autopilot, closeBundle };
}

function buildBalanceJson(
  positions: Array<{
    pdno: string;
    prdt_name: string;
    hldg_qty: string;
    ord_psbl_qty?: string;
    pchs_avg_pric: string;
    prpr: string;
  }> = [],
  cash = 10_000_000,
  totalEquity = 10_000_000,
) {
  return {
    rt_cd: '0',
    msg_cd: 'KIOK0530',
    msg1: '정상처리',
    output1: positions,
    output2: [
      {
        dnca_tot_amt: String(cash),
        tot_evlu_amt: String(totalEquity),
        prvs_rcdl_excc_amt: String(cash),
        nxdy_excc_amt: String(cash),
      },
    ],
  };
}

function buildQuoteJson(price = 324_500, code = '028260') {
  return {
    rt_cd: '0',
    output: {
      stck_prpr: String(price),
      prdy_ctrt: '0.50',
      stck_mxpr: String(Math.round(price * 1.3)),
      stck_llam: String(Math.round(price * 0.7)),
      aspr_unit: '500',
      temp_stop_yn: 'N',
      sltr_yn: 'N',
      acml_vol: '125000',
      stck_shrn_iscd: code,
    },
  };
}

function buildOrderbookJson(bid = 324_500, ask = 325_000) {
  const output1: Record<string, string> = {
    aspr_acpt_hour: '091755',
    total_askp_rsqn: '2000',
    total_bidp_rsqn: '2000',
  };
  for (let i = 1; i <= 10; i++) {
    output1[`askp${i}`] = String(i === 1 ? ask : 0);
    output1[`askp_rsqn${i}`] = String(i === 1 ? 500 : 0);
    output1[`bidp${i}`] = String(i === 1 ? bid : 0);
    output1[`bidp_rsqn${i}`] = String(i === 1 ? 500 : 0);
  }
  return {
    rt_cd: '0',
    output1,
  };
}

test('Gap 4: within 헤더 타임아웃·네트워크 오류, readLimitedText 스트림 오류, submit/cancelAll(cancelProbe) 계약 불일치 모두 구조화 kis_api_error를 출력하고 비밀·URL·예외 원문 노출 및 종료 중 출력을 0건으로 차단한다', async (t) => {
  t.mock.timers.enable({
    apis: ['Date'],
    now: new Date('2026-12-23T10:15:00.000+09:00'),
  });
  const capturedError: string[] = [];
  const capturedWarn: string[] = [];
  const allCapturedError: string[] = [];
  const allCapturedWarn: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    capturedError.push(line);
    allCapturedError.push(line);
  };
  console.warn = (...args: unknown[]) => {
    const line = args.map(String).join(' ');
    capturedWarn.push(line);
    allCapturedWarn.push(line);
  };
  const origHts = process.env.KIS_HTS_ID;
  process.env.KIS_HTS_ID = 'CANARY_HTS_USER_531';

  try {
    let monoMs = 10_000;
    const wallMs = Date.parse('2026-12-23T09:18:12.401+09:00');
    const orderReqId = '6f8c2b10-1234-4a9b-8cde-112233445566';

    // 1) within(pendingResponse) 타임아웃 + submit requestId 전달 + 단조 시계 elapsedMs + httpStatus: null
    const timeoutClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'CANARY_BEARER_JWT_531', expires_in: 86_400 });
        }
        monoMs += 16_692;
        throw new DOMException(
          `The operation was aborted due to timeout at ${u}?CANO=${TEST_CREDS.account} RAW_EXC_CANARY_1`,
          'TimeoutError',
        );
      },
      0,
      undefined,
      () => wallMs,
      { monotonicNow: () => monoMs },
    );

    await assert.rejects(
      timeoutClient.submit({
        requestId: orderReqId,
        code: '028260',
        side: 'sell',
        qty: 7,
        price: 324_500,
      }),
      KisFailure,
    );

    const timeoutLog = JSON.parse(capturedError.at(-1)!) as Record<string, unknown>;
    assert.equal(timeoutLog.event, 'kis_api_error');
    assert.equal(timeoutLog.trId, 'VTTC0011U');
    assert.equal(timeoutLog.endpoint, '/uapi/domestic-stock/v1/trading/order-cash');
    assert.equal(timeoutLog.httpStatus, null);
    assert.equal(timeoutLog.kind, 'network');
    assert.equal(timeoutLog.reason, 'timeout');
    assert.equal(timeoutLog.elapsedMs, 16_692);
    assert.equal(timeoutLog.attempt, 1);
    assert.equal(timeoutLog.requestId, orderReqId);
    assert.equal(typeof timeoutLog.msgSummary, 'string');

    // 2) 일반 네트워크 연결 예외(쿼리스트링 CANO 포함 GET) -> pathname 고정, httpStatus: null, reason: 'transport_error', 원문 비노출
    capturedError.length = 0;
    const transportErrClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'CANARY_BEARER_JWT_531', expires_in: 86_400 });
        }
        monoMs += 420;
        throw new TypeError(
          `fetch failed for ${u} appkey=${TEST_CREDS.key} appsecret=${TEST_CREDS.secret} RAW_EXC_CANARY_2`,
        );
      },
      0,
      undefined,
      () => wallMs,
      { monotonicNow: () => monoMs, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
    );
    await assert.rejects(transportErrClient.quote('068270', true), KisFailure);
    assert.ok(capturedError.length >= 1);
    const transportLog = JSON.parse(capturedError[0]!) as Record<string, unknown>;
    assert.equal(transportLog.endpoint, '/uapi/domestic-stock/v1/quotations/inquire-price');
    assert.equal(transportLog.httpStatus, null);
    assert.equal(transportLog.reason, 'transport_error');
    assert.equal(transportLog.elapsedMs, 420);

    // 3) readLimitedText 응답 스트림 중단 -> 헤더 수신 이후이므로 httpStatus: 200 유지, reason: 'body_stream_error'
    capturedError.length = 0;
    const streamErrClient = new KisClient(
      TEST_CREDS,
      async (url) => {
        if (String(url).endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'CANARY_BEARER_JWT_531', expires_in: 86_400 });
        }
        monoMs += 815;
        return new Response(
          new ReadableStream({
            start(ctrl) {
              ctrl.error(new Error(`socket reset RAW_EXC_CANARY_3 ${TEST_CREDS.account}`));
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
      0,
      undefined,
      () => wallMs,
      { monotonicNow: () => monoMs },
    );
    await assert.rejects(
      streamErrClient.submit({
        requestId: orderReqId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      }),
      KisFailure,
    );
    const streamLog = JSON.parse(capturedError.at(-1)!) as Record<string, unknown>;
    assert.equal(streamLog.httpStatus, 200);
    assert.equal(streamLog.kind, 'network');
    assert.equal(streamLog.reason, 'body_stream_error');
    assert.equal(streamLog.elapsedMs, 815);
    assert.equal(streamLog.requestId, orderReqId);

    // 4) submit & PaperBroker.cancelProbe(cancelAll) 응답 계약 불일치 + 계좌번호 형태 requestId 배제
    capturedWarn.length = 0;
    const root = mkdtempSync(join(tmpdir(), 'gon-531-gap4-'));
    try {
      const dbPath = join(root, 'ledger.sqlite');
      const store = new Store(dbPath);
      const rawDb = new DatabaseSync(dbPath);
      const contractClient = new KisClient(
        TEST_CREDS,
        async (url) => {
          const u = String(url);
          if (u.endsWith('/oauth2/tokenP')) {
            return Response.json({ access_token: 'CANARY_BEARER_JWT_531', expires_in: 86_400 });
          }
          if (u.includes('/inquire-balance')) {
            return Response.json(buildBalanceJson());
          }
          if (u.includes('/inquire-daily-ccld')) {
            return Response.json({ rt_cd: '0', output1: [] });
          }
          if (u.endsWith('/order-cash')) {
            monoMs += 130;
            return Response.json({ rt_cd: '0', output: { KRX_FWDG_ORD_ORGNO: '91252' } });
          }
          if (u.endsWith('/order-rvsecncl')) {
            monoMs += 95;
            return Response.json({ rt_cd: '0', output: {} });
          }
          throw new Error(`unexpected url: ${u}`);
        },
        0,
        undefined,
        () => Date.now(),
        { monotonicNow: () => monoMs },
      );

      const probeReqId = randomUUID();
      const approval: PaperApproval = {
        date: '2026-12-23',
        requestId: probeReqId,
        ledgerPath: dbPath,
        accountFingerprint: contractClient.accountFingerprint(),
        cancelProbe: true,
        code: '069500',
        maxQty: 1,
        maxAmount: 100_000,
      };
      const broker = new PaperBroker(store, contractClient, approval);
      const accepted: PaperOrder = {
        requestId: probeReqId,
        code: '069500',
        side: 'buy',
        qty: 1,
        price: 18_500,
        createdAt: new Date().toISOString(),
        tradeDate: '20261223',
        status: 'accepted',
        brokerId: '0000007701',
        organization: '91252',
        filled: 0,
        remaining: 1,
        message: '접수됨',
      };
      rawDb.prepare('UPDATE paper_run SET attempted=1 WHERE id=1').run();
      store.savePaper(accepted);

      const afterCancelProbe = await broker.cancelProbe(probeReqId, false);
      assert.equal(afterCancelProbe.status, 'unknown');
      const cancelLog = JSON.parse(capturedWarn.at(-1)!) as Record<string, unknown>;
      assert.equal(cancelLog.trId, 'VTTC0013U');
      assert.equal(cancelLog.endpoint, '/uapi/domestic-stock/v1/trading/order-rvsecncl');
      assert.equal(cancelLog.httpStatus, 200);
      assert.equal(cancelLog.kind, 'contract');
      assert.equal(cancelLog.reason, 'invalid_contract');
      assert.equal(cancelLog.elapsedMs, 95);
      assert.equal(cancelLog.requestId, probeReqId);

      // 계좌번호 형태 requestId('50987654')로 submit 계약 불일치 유발 시 requestId는 null로 정제됨
      await assert.rejects(
        contractClient.submit({
          requestId: TEST_CREDS.account,
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
        KisFailure,
      );
      const submitContractLog = JSON.parse(capturedWarn.at(-1)!) as Record<string, unknown>;
      assert.equal(submitContractLog.trId, 'VTTC0012U');
      assert.equal(submitContractLog.kind, 'contract');
      assert.equal(submitContractLog.reason, 'invalid_contract');
      assert.equal(submitContractLog.requestId, null);

      rawDb.close();
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    // 5) 인증 경로(/oauth2/tokenP, /oauth2/Approval) 타임아웃 시 msgSummary: null 강제 + close() 종료 중 침묵
    capturedError.length = 0;
    const authFailClient = new KisClient(
      TEST_CREDS,
      async () => {
        throw new DOMException(`auth timeout ${TEST_CREDS.secret} RAW_EXC_CANARY_4`, 'TimeoutError');
      },
      0,
    );
    await assert.rejects(authFailClient.balance(), KisFailure);
    await assert.rejects(authFailClient.issueApprovalKey(), KisFailure);
    assert.equal(capturedError.length, 2);
    for (const line of capturedError) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.equal(parsed.httpStatus, null);
      assert.equal(parsed.reason, 'timeout');
      assert.equal(parsed.msgSummary, null);
    }

    const beforeCloseErrCount = capturedError.length;
    authFailClient.close();
    await assert.rejects(authFailClient.balance(), /종료/);
    assert.equal(capturedError.length, beforeCloseErrCount, 'isShuttingDown 종료 중에는 로그를 남기지 않아야 한다');

    assert.equal(allCapturedError.length >= 5, true, '누적 에러 로그 버퍼에 전 경로 로그가 보존되어야 한다');
    const allLogs = [...allCapturedError, ...allCapturedWarn].join('\n');
    for (const forbidden of [
      TEST_CREDS.key,
      TEST_CREDS.secret,
      TEST_CREDS.account,
      'CANARY_BEARER_JWT_531',
      'CANARY_HTS_USER_531',
      'CANO=',
      'RAW_EXC_CANARY_1',
      'RAW_EXC_CANARY_2',
      'RAW_EXC_CANARY_3',
      'RAW_EXC_CANARY_4',
      'openapivts.koreainvestment.com',
    ]) {
      assert.equal(allLogs.includes(forbidden), false, `금지 문자열 노출 감지: ${forbidden}`);
    }
  } finally {
    console.error = origError;
    console.warn = origWarn;
    if (origHts === undefined) delete process.env.KIS_HTS_ID;
    else process.env.KIS_HTS_ID = origHts;
  }
});

test('Gap 1 & Q1·Q2: unknown_order 정지 직후 [+5s, +25s] P2 읽기 전용 자동 대조(유일 종결 시 2차 생략 · broker_executions 무변조 · system evidenceId 우회 차단 · confirmRecovery 최초 체결 관측 시각 보존 및 추가 체결 시 최신 시각 사용)', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T09:17:55.000+09:00'),
  });
  assert.deepEqual(UNKNOWN_ORDER_AUTO_RECONCILE_OFFSETS_MS, [5_000, 25_000]);

  const root = mkdtempSync(join(tmpdir(), 'gon-531-gap1-q12-'));
  const origError = console.error;
  console.error = () => {};
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const store = new Store(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    const dailyOrderPriorities: string[] = [];
    let dailyOrdersCallCount = 0;
    let balanceCallCount = 0;
    let orderDispatched = false;

    const kis = new KisClient(
      TEST_CREDS,
      async (url, init) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-531', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          balanceCallCount += 1;
          return Response.json(
            buildBalanceJson([
              {
                pdno: '028260',
                prdt_name: '삼성물산',
                hldg_qty: '7',
                ord_psbl_qty: '7',
                pchs_avg_pric: '320000',
                prpr: '324500',
              },
            ]),
          );
        }
        if (u.includes('/inquire-price')) {
          const code = new URL(u).searchParams.get('FID_INPUT_ISCD') ?? '028260';
          return Response.json(buildQuoteJson(324_500, code));
        }
        if (u.includes('/inquire-asking-price-exp-ccn')) {
          return Response.json(buildOrderbookJson(324_500, 325_000));
        }
        if (u.includes('/inquire-daily-ccld')) {
          dailyOrdersCallCount += 1;
          if (!orderDispatched) {
            return Response.json({ rt_cd: '0', output1: [] });
          }
          const headers = new Headers(init?.headers);
          const trCont = headers.get('tr_cont') ?? '';
          // 2페이지 연속조회 완결성 검증 (1페이지 외부 주문 + 2페이지 대상 주문)
          if (trCont === '') {
            return new Response(
              JSON.stringify({
                rt_cd: '0',
                ctx_area_fk100: 'FK_PAGE_2',
                ctx_area_nk100: 'NK_PAGE_2',
                output1: [
                  {
                    odno: '0000001111',
                    ord_dt: '20261223',
                    ord_tmd: '090500',
                    pdno: '005930',
                    prdt_name: '삼성전자',
                    sll_buy_dvsn_cd: '02',
                    ord_qty: '1',
                    ord_unpr: '70000',
                    ord_dvsn_cd: '00',
                    tot_ccld_qty: '0',
                    rmn_qty: '1',
                    cncl_yn: 'N',
                    ord_gno_brno: '91252',
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json', tr_cont: 'M' } },
            );
          }
          return new Response(
            JSON.stringify({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000009960',
                  ord_dt: '20261223',
                  ord_tmd: '091814',
                  pdno: '028260',
                  prdt_name: '삼성물산',
                  sll_buy_dvsn_cd: '01',
                  ord_qty: '7',
                  ord_unpr: '324500',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '7',
                  tot_ccld_amt: '2271000',
                  avg_prvs: '324428.57',
                  rmn_qty: '0',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json', tr_cont: 'D' } },
          );
        }
        if (u.endsWith('/order-cash')) {
          orderDispatched = true;
          throw new DOMException('order timeout', 'TimeoutError');
        }
        throw new Error(`unexpected url: ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );

    const origDailyOrders = kis.dailyOrders.bind(kis);
    kis.dailyOrders = async (date, endDate, options) => {
      dailyOrderPriorities.push(options?.priority ?? 'P1(default)');
      return origDailyOrders(date, endDate, options);
    };

    const { paper, autopilot, closeBundle } = makeAutopilotBundle({ store, kis });
    const account = kis.accountFingerprint();
    const sellReqId = randomUUID();
    store.update((s) => {
      s.risk.maxOrder = 10_000_000;
      s.risk.maxPosition = 10_000_000;
    });
    store.updateAutopilotPolicy(store.autopilotConfig().revision, {
      maxOrderAmount: 5_000_000,
      maxPositionAmount: 5_000_000,
    });
    store.setPositionOwnerQty(account, '028260', 'autopilot', 7, new Date().toISOString());

    const submitted = await paper.submit(
      {
        requestId: sellReqId,
        code: '028260',
        side: 'sell',
        qty: 7,
        price: 324_500,
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account,
        day: '2026-12-23',
        signalKey: 'sig-sell-028260',
        intent: 'protective_exit',
        assetKind: 'stock',
        policy: store.autopilotConfig().policy,
        expectedPolicyRevision: store.autopilotConfig().revision,
        onUnknownOrder: () =>
          (autopilot as unknown as { haltInternal: (r: string, d: string) => void }).haltInternal(
            'unknown_order',
            '매도 타임아웃으로 응답 불명 주문 발생',
          ),
      },
    );

    assert.equal(submitted.status, 'unknown');
    const snapAtHalt = autopilot.snapshot();
    assert.equal(snapAtHalt.phase, 'halted');
    assert.equal(snapAtHalt.armed, false);
    assert.equal(snapAtHalt.haltReason, 'unknown_order');
    assert.equal(snapAtHalt.autoReconcileStatus?.state, 'scheduled');

    const callsBeforeTimer = dailyOrdersCallCount;
    const foreignBeforeAutoReconcile = (
      rawDb.prepare('SELECT COUNT(*) AS cnt FROM foreign_orders').get() as { cnt: number }
    ).cnt;
    t.mock.timers.tick(4_999);
    assert.equal(dailyOrdersCallCount, callsBeforeTimer, '+5초 이전에는 자동 대조가 발사되지 않아야 한다');

    // +5초 도달 -> 1차 자동 읽기 전용 대조 실행
    t.mock.timers.tick(1);
    await paper.drain(1_000);
    await new Promise((r) => setImmediate(r));

    const firstObservedIso = new Date().toISOString();
    assert.equal(dailyOrdersCallCount - callsBeforeTimer, 2, '2페이지 전 페이지 연속조회가 완결되어야 한다');
    assert.equal(dailyOrderPriorities.at(-1), 'P2', '자동 관측은 P2 레인으로 호출되어야 한다');

    // refreshInsideQueue 미호출 검증: 외부 주문(foreign_orders) 및 체결 원장(broker_executions) 쓰기 0건!
    const execCountBeforeConfirm = (
      rawDb.prepare('SELECT COUNT(*) AS cnt FROM broker_executions').get() as { cnt: number }
    ).cnt;
    const foreignAfterAutoReconcile = (
      rawDb.prepare('SELECT COUNT(*) AS cnt FROM foreign_orders').get() as { cnt: number }
    ).cnt;
    assert.equal(execCountBeforeConfirm, 0, '자동 관측은 broker_executions에 절대 쓰면 안 된다');
    assert.equal(
      foreignAfterAutoReconcile,
      foreignBeforeAutoReconcile,
      'refreshInsideQueue 미호출로 외부 주문 자동 적재·갱신이 없어야 한다',
    );

    const afterAttempt1Order = store.findPaperOrder(sellReqId)!;
    assert.equal(afterAttempt1Order.status, 'unknown', '자동 관측 후에도 status는 unknown을 유지해야 한다');
    assert.equal(afterAttempt1Order.unknownObservation?.outcome, 'observed');
    assert.equal(afterAttempt1Order.unknownObservation?.attempt, 1);
    assert.equal(afterAttempt1Order.unknownObservation?.observedCandidateCount, 1);
    assert.equal(afterAttempt1Order.unknownObservation?.observedBrokerId, '0000009960');
    assert.equal(afterAttempt1Order.unknownObservation?.observedFilledQty, 7);
    assert.equal(afterAttempt1Order.unknownObservation?.observedFillAmount, 2_271_000);
    assert.equal(afterAttempt1Order.unknownObservation?.observedStatusHint, 'filled');
    assert.equal(afterAttempt1Order.unknownObservation?.executionObservedAt, firstObservedIso);

    // displayOrders 및 paperLedgerSchema가 unknownObservation·notSent를 strip하지 않고 보존하며 audit timeline도 정상 파싱되는지 검증
    const projectedOrders = displayOrders(rawDb);
    const parsedLedger = paperLedgerSchema.parse({ orders: projectedOrders });
    assert.equal(parsedLedger.orders[0]?.unknownObservation?.observedBrokerId, '0000009960');
    assert.equal(parsedLedger.orders[0]?.unknownObservation?.executionObservedAt, firstObservedIso);

    const audits = store.paperAudit(sellReqId);
    const sysAudit = audits.find((a) => a.action === 'recovery-inspect' && a.actor === 'system');
    assert.ok(sysAudit, 'system recovery-inspect 감사가 기록되어야 한다');
    assert.equal(sysAudit.evidence, undefined, '구 바이너리 롤백 및 수동 복구 격리를 위해 evidence는 비워야 한다');
    const timeline = projectAuditTimeline(audits, sellReqId);
    assert.ok(timeline.audit.some((a) => a.action === 'recovery-inspect' && a.actor === 'system'));

    // Minor 4 보강 ①: arm() 호출(예약 취소 부작용) 없이 먼저 +30초(> +25초) 경과시켜 유일 종결 후보 1차 관측만으로 2차가 순수 조기 생략됨을 검증!
    const callsAfterAttempt1 = dailyOrdersCallCount;
    const balCallsAfterAttempt1 = balanceCallCount;
    assert.equal(autopilot.snapshot().autoReconcileStatus?.state, 'completed');
    assert.equal(autopilot.snapshot().autoReconcileStatus?.attemptsCompleted, 1);
    t.mock.timers.tick(30_000);
    await paper.drain(1_000);
    assert.equal(dailyOrdersCallCount, callsAfterAttempt1, 'arm 취소 개입 없이도 유일 종결 후보 관측 시 +25초 2차 조회가 조기 생략되어야 한다');
    assert.equal(balanceCallCount, balCallsAfterAttempt1);

    // 이후 반복 arm 실패 시에도 대조 시도 횟수가 리셋되거나 재발사되지 않음을 별도 검증
    await assert.rejects(autopilot.arm(), (err: unknown) => {
      assert.ok(err instanceof AutopilotHttpError);
      assert.equal(err.reasonCode, 'UNKNOWN_ORDER');
      return true;
    });
    t.mock.timers.tick(30_000);
    await paper.drain(1_000);
    assert.equal(dailyOrdersCallCount, callsAfterAttempt1, '반복 arm 실패 후에도 자동 대조가 재발사되지 않아야 한다');
    assert.equal(balanceCallCount, balCallsAfterAttempt1);
    assert.equal(autopilot.snapshot().phase, 'halted');
    assert.equal(autopilot.snapshot().armed, false);

    // Minor 4 보강 ②: evidence가 없는 system 감사뿐 아니라, 유효한 최신 evidence 스냅샷까지 갖춘 actor='system' 감사 레코드도
    // 오직 actor !== 'local-user' 조건에 의해 confirmRecovery가 즉시 거부하는지 직접 검증!
    await assert.rejects(
      paper.confirmRecovery({
        id: sellReqId,
        evidenceId: sysAudit.id,
        brokerId: '0000009960',
        organization: '91252',
        confirmed: true,
      }),
      /복구 근거가 없거나/,
    );
    const sysAuditWithFullEvidence = store.appendPaperAudit({
      requestId: sellReqId,
      actor: 'system',
      action: 'recovery-inspect',
      before: 'unknown',
      after: 'unknown',
      evidence: {
        observedAt: new Date().toISOString(),
        tradeDate: '20261223',
        orders: [
          {
            brokerId: '0000009960',
            organization: '91252',
            date: '20261223',
            code: '028260',
            name: '삼성물산',
            side: 'sell',
            qty: 7,
            price: 324_500,
            filled: 7,
            fillAmount: 2_271_000,
            remaining: 0,
            cancelled: false,
          },
        ],
        balance: {
          cash: 10_000_000,
          totalEquity: 10_000_000,
          positions: [{ code: '028260', qty: 7 }],
        },
      },
    });
    await assert.rejects(
      paper.confirmRecovery({
        id: sellReqId,
        evidenceId: sysAuditWithFullEvidence.id,
        brokerId: '0000009960',
        organization: '91252',
        confirmed: true,
      }),
      /복구 근거가 없거나/,
      '유효한 evidence가 있어도 actor===system인 recovery-inspect 레코드는 수동 복구 근거로 인정되면 안 된다',
    );

    // Q2 확정 검증 ①: 2시간 44분 뒤(12:02:33 KST) 수동 inspectRecovery -> confirmRecovery 시 동일 수량·금액이면 최초 자동 관측 시각 보존!
    t.mock.timers.tick(2 * 3_600_000 + 43 * 60_000);
    const manualInspect = await paper.inspectRecovery(sellReqId);
    const confirmClockIso = new Date().toISOString();
    assert.notEqual(confirmClockIso, firstObservedIso);

    const recovered = await paper.confirmRecovery({
      id: sellReqId,
      evidenceId: manualInspect.evidenceId,
      brokerId: '0000009960',
      organization: '91252',
      confirmed: true,
    });
    assert.equal(recovered.status, 'filled');

    const execRow = rawDb
      .prepare('SELECT observed_at, cum_filled_qty, cum_filled_amt_won FROM broker_executions WHERE request_id = ?')
      .get(sellReqId) as { observed_at: string; cum_filled_qty: number; cum_filled_amt_won: number };
    assert.equal(execRow.cum_filled_qty, 7);
    assert.equal(execRow.cum_filled_amt_won, 2_271_000);
    assert.equal(
      execRow.observed_at,
      firstObservedIso,
      '동일 (brokerId, organization, filled, fillAmount) 일치 시 최초 자동 관측 시각을 보존해야 한다',
    );
    const postConfirmDisplay = displayOrders(rawDb).find((o) => o.requestId === sellReqId);
    assert.equal(postConfirmDisplay?.executionObservedAt, firstObservedIso);

    // Q2 확정 검증 ②: 부분체결 관측 후 추가 체결로 수량·금액이 달라진 경우 confirm 재조회 시각을 사용한다
    const partialReqId = randomUUID();
    const partialOrder: PaperOrder = {
      requestId: partialReqId,
      code: '028260',
      side: 'sell',
      qty: 7,
      price: 324_500,
      createdAt: firstObservedIso,
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 7,
      message: '응답 불명',
      unknownObservation: {
        observedAt: firstObservedIso,
        attempt: 1,
        outcome: 'observed',
        observedCandidateCount: 1,
        observedBrokerId: '0000009961',
        observedOrganization: '91252',
        observedFilledQty: 3,
        observedRemainingQty: 4,
        observedFillAmount: 973_500,
        observedStatusHint: 'partial',
        executionObservedAt: firstObservedIso,
      },
    };
    store.savePaper(partialOrder);

    const kis2 = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-531', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                odno: '0000009961',
                ord_dt: '20261223',
                ord_tmd: '091900',
                pdno: '028260',
                prdt_name: '삼성물산',
                sll_buy_dvsn_cd: '01',
                ord_qty: '7',
                ord_unpr: '324500',
                ord_dvsn_cd: '00',
                tot_ccld_qty: '7',
                tot_ccld_amt: '2271500',
                rmn_qty: '0',
                cncl_yn: 'N',
                ord_gno_brno: '91252',
              },
            ],
          });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );
    const paper2 = new PaperBroker(store, kis2);
    t.mock.timers.tick(60_000);
    const insp2 = await paper2.inspectRecovery(partialReqId);
    t.mock.timers.tick(1_000);
    const confirm2StartMs = Date.now();
    await paper2.confirmRecovery({
      id: partialReqId,
      evidenceId: insp2.evidenceId,
      brokerId: '0000009961',
      organization: '91252',
      confirmed: true,
    });
    const execRow2 = rawDb
      .prepare('SELECT observed_at FROM broker_executions WHERE request_id = ?')
      .get(partialReqId) as { observed_at: string };
    assert.ok(
      Date.parse(execRow2.observed_at) >= confirm2StartMs,
      '추가 체결로 수량·금액이 달라진 경우에는 confirm 시점 재조회 시각을 사용해야 한다',
    );

    closeBundle();
    rawDb.close();
    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gap 1 실패·취소 경계: 부분 조회 실패 시 observedCandidateCount=0 오기록 금지, [+5s, +25s] 2회 상한 및 중첩 금지, close/disarm 시 타이머·AbortSignal 즉시 취소', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T09:30:00.000+09:00'),
  });

  const root = mkdtempSync(join(tmpdir(), 'gon-531-gap1-fail-'));
  const origError = console.error;
  console.error = () => {};
  try {
    const store = new Store(join(root, 'workspace.sqlite'));
    let mode: 'page2_error' | 'zero_candidates' | 'hang_abortable' = 'page2_error';
    let dailyCalls = 0;
    let abortedObserved = false;

    const kis = new KisClient(
      TEST_CREDS,
      async (url, init) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-531', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          dailyCalls += 1;
          if (mode === 'hang_abortable') {
            return await new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => {
                  abortedObserved = true;
                  reject(new DOMException('aborted', 'AbortError'));
                },
                { once: true },
              );
            });
          }
          if (mode === 'page2_error') {
            const trCont = new Headers(init?.headers).get('tr_cont') ?? '';
            if (trCont === '') {
              return new Response(
                JSON.stringify({
                  rt_cd: '0',
                  ctx_area_fk100: 'FK2',
                  ctx_area_nk100: 'NK2',
                  output1: [],
                }),
                { status: 200, headers: { 'Content-Type': 'application/json', tr_cont: 'M' } },
              );
            }
            return Response.json({ rt_cd: '1', msg_cd: 'EGW00201', msg1: '초당 거래건수 초과' }, { status: 200 });
          }
          return Response.json({ rt_cd: '0', output1: [] });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
      { retryBackoffMinMs: 0, retryBackoffMaxMs: 0, rateLimitCooldownMs: 0 },
    );

    const { paper, autopilot, closeBundle } = makeAutopilotBundle({ store, kis });
    const reqId = randomUUID();
    store.savePaper({
      requestId: reqId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: '전송 타임아웃',
    });

    // arm() 진입 시 미해결 unknown 감지 -> haltInternal('unknown_order') + [+5s, +25s] 스케줄
    await assert.rejects(autopilot.arm(), AutopilotHttpError);

    // 1) +5s: 2페이지 중간 EGW00201 실패 -> 절대 observedCandidateCount: 0으로 기록하지 않고 outcome: 'error' 기록!
    t.mock.timers.tick(5_000);
    await paper.drain(1_000);
    await new Promise((r) => setImmediate(r));

    const ordAfterErr = store.findPaperOrder(reqId)!;
    assert.equal(ordAfterErr.unknownObservation?.outcome, 'error');
    assert.equal(
      ordAfterErr.unknownObservation?.observedCandidateCount,
      undefined,
      '부분 조회 실패 시 observedCandidateCount를 0("미접수")으로 오기록하면 절대 안 된다',
    );
    assert.equal(ordAfterErr.unknownObservation?.observedStatusHint, 'query_failed');
    assert.equal(autopilot.snapshot().autoReconcileStatus?.state, 'retrying');

    // +20s(누적 +20s) 시점에는 아직 2차가 발사되지 않아야 함(Q1 확정: +25s!)
    mode = 'zero_candidates';
    const callsBefore20s = dailyCalls;
    t.mock.timers.tick(19_999);
    assert.equal(dailyCalls, callsBefore20s, '정지 후 누적 +24.999s 이전에는 2차가 발사되면 안 된다');

    // 누적 +25s 도달 -> 2차 발사 (candidates=0 정상 완결 시에는 observedCandidateCount: 0 기록 후 2회 상한 종료)
    t.mock.timers.tick(1);
    await paper.drain(1_000);
    await new Promise((r) => setImmediate(r));

    assert.equal(dailyCalls, callsBefore20s + 1);
    const ordAfterAttempt2 = store.findPaperOrder(reqId)!;
    assert.equal(ordAfterAttempt2.unknownObservation?.outcome, 'observed');
    assert.equal(ordAfterAttempt2.unknownObservation?.attempt, 2);
    assert.equal(ordAfterAttempt2.unknownObservation?.observedCandidateCount, 0);
    assert.equal(ordAfterAttempt2.unknownObservation?.observedStatusHint, 'unreceived_suspected');
    assert.equal(autopilot.snapshot().autoReconcileStatus?.attemptsCompleted, 2);

    // 이후 +120s가 지나도 3차 호출 0건
    t.mock.timers.tick(120_000);
    await paper.drain(1_000);
    assert.equal(dailyCalls, callsBefore20s + 1, '최대 2회 하드 캡 이후 추가 KIS 호출이 없어야 한다');

    // 2) disarm()으로 정지 해제 후 새 정지 회차에서 진행 중 KIS 조회 도중 close()(SIGTERM) 호출 시 AbortSignal 즉시 취소 및 미기록
    autopilot.disarm({ reason: '테스트 정지 해제' });
    mode = 'hang_abortable';
    const reqId2 = randomUUID();
    store.savePaper({
      requestId: reqId2,
      code: '000660',
      side: 'buy',
      qty: 1,
      price: 180_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: '전송 타임아웃 2',
    });
    await assert.rejects(autopilot.arm(), AutopilotHttpError);
    t.mock.timers.tick(5_000);
    await new Promise((r) => setImmediate(r));
    closeBundle();
    await paper.drain(1_000);
    assert.equal(abortedObserved, true, 'close() 시 진행 중 자동 관측 AbortSignal이 즉시 중단되어야 한다');
    assert.equal(
      store.findPaperOrder(reqId2)?.unknownObservation,
      undefined,
      '취소된 자동 관측은 원장에 잔여 메타를 쓰면 안 된다',
    );

    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gap 2 & Q3: haltedAt 전 경로 보존·폴백·계좌 격리, 정규장 [5,15,30,60,120]분 워치독(장외 억제·재시작 최고 단계 1회 발화·웹훅 queue_full 분리 재시도), pre-open-auto-arm 및 requirePreOpenWindow 정지 중 자동 무장 차단, alerting undefined vs false 구분', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T08:40:00.000+09:00'),
  });
  assert.deepEqual(PROLONGED_HALT_MILESTONES_MINUTES, [5, 15, 30, 60, 120]);
  assert.equal(computeHighestProlongedHaltMilestone(4), null);
  assert.equal(computeHighestProlongedHaltMilestone(5), 5);
  assert.equal(computeHighestProlongedHaltMilestone(14), 5);
  assert.equal(computeHighestProlongedHaltMilestone(15), 15);
  assert.equal(computeHighestProlongedHaltMilestone(41), 30);
  assert.equal(computeHighestProlongedHaltMilestone(120), 120);
  assert.equal(computeHighestProlongedHaltMilestone(185), 180);

  // UI 헬퍼: alerting.enabled === false 와 alerting === undefined 엄격 구별 검증
  const baseDummyState = { risk: { halted: false } } as unknown as State;
  assert.equal(
    isAlertingChannelExplicitlyDisabled(baseDummyState, true),
    false,
    'alerting 필드가 undefined이면 경고 배지를 표시하면 안 된다',
  );
  assert.equal(
    isAlertingChannelExplicitlyDisabled(
      { ...baseDummyState, alerting: { enabled: false } } as unknown as StateSnapshot,
      true,
    ),
    true,
    'alerting.enabled === false일 때만 경고 배지를 표시해야 한다',
  );
  assert.equal(
    isAlertingChannelExplicitlyDisabled(
      { ...baseDummyState, alerting: { enabled: false } } as unknown as StateSnapshot,
      false,
    ),
    false,
    '로컬 상태 미확인(available=false)일 때는 오표시하지 않아야 한다',
  );
  assert.equal(
    isAlertingChannelExplicitlyDisabled(
      { ...baseDummyState, alerting: { enabled: true } } as unknown as StateSnapshot,
      true,
    ),
    false,
  );
  assert.match(
    formatAutopilotHaltElapsedLabel({
      haltedSince: '2026-12-23T00:18:12.000Z',
      staleHaltMinutes: 164,
    }) ?? '',
    /164분 경과/,
  );

  const root = mkdtempSync(join(tmpdir(), 'gon-531-gap2-q3-'));
  const journalLines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => journalLines.push(args.map(String).join(' '));

  try {
    const dbPath = join(root, 'workspace.sqlite');
    const store = new Store(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    let kisNetworkCalls = 0;
    let shouldFailRefresh = false;

    const makeKis = (creds: typeof TEST_CREDS | typeof ALT_CREDS) =>
      new KisClient(
        creds,
        async (url) => {
          kisNetworkCalls += 1;
          const u = String(url);
          if (u.endsWith('/oauth2/tokenP')) {
            return Response.json({ access_token: 'tok-531', expires_in: 86_400 });
          }
          if (shouldFailRefresh) {
            throw new TypeError('refresh network down');
          }
          if (u.includes('/inquire-balance')) {
            return Response.json(buildBalanceJson());
          }
          if (u.includes('/inquire-daily-ccld')) {
            return Response.json({ rt_cd: '0', output1: [] });
          }
          throw new Error(`unexpected ${u}`);
        },
        0,
        undefined,
        () => Date.now(),
        { retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
      );

    // 웹훅 비활성(alerting.enabled === false) 알림기로 시작 -> 저널은 항상 출력되어야 함
    const disabledNotifier = new P0AlertNotifier({ env: {} });
    assert.equal(disabledNotifier.snapshot().enabled, false);

    const kis1 = makeKis(TEST_CREDS);
    const b1 = makeAutopilotBundle({ store, kis: kis1, notifier: disabledNotifier });
    const ap1 = b1.autopilot;

    // 1) 08:50 KST(장전) 정지 발생 -> autopilot_halted 저널 즉시 출력 & haltedAt 영속화
    const initialHaltIso = new Date().toISOString();
    ap1.onRiskHalt();
    store.update((s) => {
      s.risk.halted = false;
    });

    const haltedLogs = journalLines
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter((x) => x?.event === 'autopilot_halted');
    assert.equal(haltedLogs.length, 1, 'alerting.enabled=false에서도 autopilot_halted 저널이 출력되어야 한다');
    assert.equal(haltedLogs[0]?.haltedSince, initialHaltIso);
    assert.equal(haltedLogs[0]?.alertingEnabled, false);

    // 2) updateAutopilotPolicy, setAutopilotArmedState(false,null), setAutopilotHaltedState 재호출, reconcile_failed 전환에서도 최초 haltedAt 불변 보존!
    t.mock.timers.tick(3 * 60_000); // 08:53 KST
    const cfgBeforePatch = store.autopilotConfig();
    assert.equal(cfgBeforePatch.haltedAt, initialHaltIso);

    store.updateAutopilotPolicy(cfgBeforePatch.revision, { maxPositions: 4 });
    assert.equal(store.autopilotConfig().haltedAt, initialHaltIso, '정책 변경 후에도 haltedAt 보존');

    store.setAutopilotArmedState(false, null);
    assert.equal(store.autopilotConfig().haltedAt, initialHaltIso, 'clearHalt 없는 armed=false 갱신 시에도 haltedAt 보존');

    store.setAutopilotHaltedState(true, 'risk_halted');
    assert.equal(store.autopilotConfig().haltedAt, initialHaltIso, '동일 정지 회차 재저장 시에도 최초 haltedAt 보존');

    shouldFailRefresh = true;
    await assert.rejects(ap1.arm(), (err: unknown) => {
      assert.ok(err instanceof AutopilotHttpError);
      assert.equal(err.reasonCode, 'RECONCILE_FAILED');
      return true;
    });
    shouldFailRefresh = false;
    assert.equal(
      store.autopilotConfig().haltedAt,
      initialHaltIso,
      '정지 중 arm 실패(reconcile_failed 직접 전환)에서도 최초 haltedAt이 덮어씌워지면 안 된다',
    );

    // 3) 장전 자동 무장 가드 검증: unresolvedCount === 0 && risk.halted === false여도 halted 상태에서는 자동 무장 절대 차단!
    t.mock.timers.tick(1 * 60_000); // 08:44 KST (08:35~08:45 pre-open-auto-arm 창 내부)
    await assert.rejects(
      ap1.arm({ requirePreOpenWindow: true }),
      (err: unknown) => {
        assert.ok(err instanceof AutopilotHttpError);
        assert.equal(err.status, 409);
        assert.equal(err.reasonCode, 'AUTOPILOT_HALTED');
        return true;
      },
    );

    const server = makeServer(
      store,
      kis1,
      [0],
      undefined,
      {
        config: Realtime.configuration(undefined, {}),
        connect: INERT_SOCKET_FACTORY,
        now: () => Date.now(),
      },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    try {
      const autoArmRes = await runPreOpenAutoArm({
        baseUrl: `http://127.0.0.1:${port}`,
        nowMs: Date.now(),
        logFn: () => {},
      });
      assert.equal(autoArmRes.ok, false);
      assert.equal(autoArmRes.exitCode, 1);
      assert.equal(autoArmRes.status, 'PRECHECK_FAILED');
      assert.equal(autoArmRes.reasonCode, 'AUTOPILOT_HALTED');
      assert.equal(autoArmRes.armAttempts, 0, 'halted 상태에서는 POST /api/autopilot/arm이 0회 전송되어야 한다');
    } finally {
      server.close();
      await once(server, 'close');
    }

    // 4) 워치독 시작: 08:44 -> 08:55 KST(장외 · 15분 경과)에서는 정규장 전이므로 autopilot_halt_prolonged 억제!
    t.mock.timers.tick(11 * 60_000); // 08:55 KST (경과 15분, 아직 장전)
    const kisCallsBeforeWatchdog = kisNetworkCalls;
    ap1.startProlongedHaltWatchdogTimer(60_000);
    const parseProlongedJournals = () =>
      journalLines
        .map((l) => {
          try {
            return JSON.parse(l) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((x) => x?.event === 'autopilot_halt_prolonged');

    assert.equal(parseProlongedJournals().length, 0, '09:00 KST 정규장 개장 전에는 장기 정지 경보가 억제되어야 한다');

    // 08:55 -> 09:00 KST(정규장 진입, 08:40 정지 기준 20분 경과 -> 5분을 연사하지 않고 최고 도달 마일스톤 15분 1회만 발화!)
    t.mock.timers.tick(5 * 60_000);
    assert.equal(kisNetworkCalls, kisCallsBeforeWatchdog, '장기 정지 워치독은 KIS 네트워크 호출이 0건이어야 한다');
    let prolonged = parseProlongedJournals();
    assert.equal(prolonged.length, 1);
    assert.equal(prolonged[0]?.milestoneMinutes, 15);
    assert.equal(prolonged[0]?.staleHaltMinutes, 20);
    assert.equal(prolonged[0]?.alertingEnabled, false);

    const snapAt0900 = paperAutopilotSnapshotSchema.parse(ap1.snapshot());
    assert.equal(snapAt0900.haltedSince, initialHaltIso);
    assert.equal(snapAt0900.staleHaltMinutes, 20);
    assert.equal(snapAt0900.isProlongedHalt, true);

    // 09:00 -> 09:10 KST(경과 30분 -> 30분 마일스톤 1회 발화)
    t.mock.timers.tick(10 * 60_000);
    prolonged = parseProlongedJournals();
    assert.equal(prolonged.length, 2);
    assert.equal(prolonged[1]?.milestoneMinutes, 30);

    b1.closeBundle();

    // 5) 프로세스 재시작 시뮬레이션(09:10 -> 09:45 KST, 총 65분 경과: 60분 통과 상태!)
    //    + 웹훅 queue_full 반환 시 발화 완료 오집계 방지(저널은 60분 1회만 찍고, 웹훅은 다음 틱에 재시도 성공!)
    t.mock.timers.tick(35 * 60_000); // 09:45 KST (08:40 기준 65분 경과)
    journalLines.length = 0;

    const deliveredAlerts: P0AlertInput[] = [];
    const sentWebhookBodies: string[] = [];
    let simulateQueueFullOnce = true;
    const liveNotifier = new P0AlertNotifier({
      webhookUrl: 'https://hooks.example.com/services/T00/B00/SECRET531',
      now: () => Date.now(),
      fetchImpl: async (_url, init) => {
        sentWebhookBodies.push(String(init?.body ?? ''));
        return new Response('ok', { status: 200 });
      },
    });
    const origNotifyP0 = liveNotifier.notifyP0.bind(liveNotifier);
    liveNotifier.notifyP0 = (input) => {
      if (simulateQueueFullOnce && input.eventType === 'autopilot_halt_prolonged') {
        simulateQueueFullOnce = false;
        return { queued: false, reason: 'queue_full' };
      }
      const res = origNotifyP0(input);
      // Minor 5: 실제 queued === true가 반환된 경우에만 적재 완료로 기록(cooldown/disabled 거절 시 미집계)
      if (res.queued) {
        deliveredAlerts.push(input);
      }
      return res;
    };

    const kisRestart = makeKis(TEST_CREDS);
    const bRestart = makeAutopilotBundle({ store, kis: kisRestart, notifier: liveNotifier });
    const apRestart = bRestart.autopilot;

    // 생성자 비활성 계약: startProlongedHaltWatchdogTimer 호출 전에는 저널·웹훅 발화 0건
    assert.equal(parseProlongedJournals().length, 0);
    assert.equal(deliveredAlerts.length, 0);

    // 워치독 시작: 65분 경과 상태이므로 5·15·30분을 연사하지 않고 최고 단계인 60분만 1회 저널 출력!
    // 첫 틱에서 웹훅이 queue_full로 거절되었으므로 deliveredAlerts는 아직 0건.
    apRestart.startProlongedHaltWatchdogTimer(60_000);
    prolonged = parseProlongedJournals();
    assert.equal(prolonged.length, 1, '재시작 시 이미 지난 하위 마일스톤 연사 없이 최고 단계(60분) 1회만 출력해야 한다');
    assert.equal(prolonged[0]?.milestoneMinutes, 60);
    assert.equal(deliveredAlerts.length, 0, 'queue_full 반환을 발송 완료로 오집계하면 안 된다');

    // 다음 60초 틱(09:56 KST, 66분 경과): 저널은 중복 스팸 없이 1건 그대로 유지되고, 웹훅만 재시도되어 정확히 발송!
    t.mock.timers.tick(60_000);
    await new Promise((r) => setImmediate(r));
    prolonged = parseProlongedJournals();
    assert.equal(prolonged.length, 1, '저널은 동일 60분 단계에서 중복 출력되면 안 된다');
    assert.equal(deliveredAlerts.length, 1, '다음 워치독 주기에서 웹훅 발송이 정상 복구되어야 한다');
    assert.equal(
      deliveredAlerts[0]?.entityKey,
      `${kisRestart.accountFingerprint()}:reconcile_failed:${initialHaltIso}:60m`,
    );

    // 10:50 KST(120분 경과) 도달 시에도 다른 entityKey(:120m)로 쿨다운 억제 없이 즉시 적재!
    t.mock.timers.tick(54 * 60_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(deliveredAlerts.length, 2);
    assert.equal(
      deliveredAlerts[1]?.entityKey,
      `${kisRestart.accountFingerprint()}:reconcile_failed:${initialHaltIso}:120m`,
    );

    bRestart.closeBundle();
    await liveNotifier.close(500);
    assert.equal(
      sentWebhookBodies.length,
      2,
      '60m·120m 두 마일스톤 알림이 실제 웹훅 fetch까지 쿨다운 억제 없이 2건 전송되어야 한다',
    );

    // 6) 레거시 행(haltedAt 미존재) 동일 계좌 최신 halted 이벤트 폴백 & 타 계좌 복원 차단 검증
    const legacyBody = JSON.stringify({
      policy: store.autopilotConfig().policy,
      armed: false,
      armedAt: null,
      armedDay: null,
      sessionId: null,
      halted: true,
      haltReason: 'reconcile_failed',
    });
    rawDb.prepare('UPDATE autopilot_config SET body=? WHERE id=1').run(legacyBody);

    const bLegacySame = makeAutopilotBundle({ store, kis: kisRestart });
    assert.ok(
      bLegacySame.autopilot.snapshot().haltedSince !== null,
      'haltedAt이 없는 레거시 행은 동일 계좌·동일 사유·동일 정지 회차 최신 halted 이벤트 시각으로 폴백해야 한다',
    );
    bLegacySame.closeBundle();

    // 타 계좌(ALT_CREDS)로 기동 시 이전 계좌의 haltedAt/이벤트를 오복원하지 않음
    store.setAutopilotHaltedState(true, 'reconcile_failed', {
      haltedAt: initialHaltIso,
      haltedAccount: kisRestart.accountFingerprint(),
    });
    const altKis = makeKis(ALT_CREDS);
    const bAltAcct = makeAutopilotBundle({ store, kis: altKis });
    assert.equal(
      bAltAcct.autopilot.snapshot().haltedSince,
      null,
      '계좌가 변경된 경우 이전 계좌의 haltedAt을 복원하면 안 된다',
    );
    bAltAcct.closeBundle();

    rawDb.close();
    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Gap 1·2 경합 및 영속 경계: 1차 조회 26초 지연 시 2차 중첩 발사 금지, 2개 unknown 주문의 동일 브로커 행 경합 시 ambiguous 분류(2차 조기 생략 차단), SQLITE_BUSY 후 tryFlushPendingPersistence에서 최초 haltedAt 보존', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T10:00:00.000+09:00'),
  });

  const root = mkdtempSync(join(tmpdir(), 'gon-531-contention-'));
  const origError = console.error;
  console.error = () => {};
  try {
    const store = new Store(join(root, 'workspace.sqlite'));
    let activeDailyOrderCalls = 0;
    let maxConcurrentDailyOrders = 0;
    let completedDailyOrders = 0;
    let releaseFirstCall: (() => void) | null = null;

    const kis = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-531', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          activeDailyOrderCalls += 1;
          maxConcurrentDailyOrders = Math.max(maxConcurrentDailyOrders, activeDailyOrderCalls);
          try {
            if (completedDailyOrders === 0) {
              await new Promise<void>((resolve) => {
                releaseFirstCall = resolve;
              });
            }
            completedDailyOrders += 1;
            return Response.json({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000008800',
                  ord_dt: '20261223',
                  ord_tmd: '100001',
                  pdno: '005930',
                  prdt_name: '삼성전자',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: '1',
                  ord_unpr: '70000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '1',
                  tot_ccld_amt: '70000',
                  rmn_qty: '0',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
              ],
            });
          } finally {
            activeDailyOrderCalls -= 1;
          }
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );

    const { paper, autopilot, closeBundle } = makeAutopilotBundle({ store, kis });
    // 동일 조건(005930 매수 1주 70,000원)의 번호 없는 unknown 주문 2건 -> 브로커 단일 행(#0000008800)에 경합
    const unkA = randomUUID();
    const unkB = randomUUID();
    for (const id of [unkA, unkB]) {
      store.savePaper({
        requestId: id,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
        createdAt: new Date().toISOString(),
        tradeDate: '20261223',
        status: 'unknown',
        filled: 0,
        remaining: 1,
        message: '타임아웃 경합 테스트',
      });
    }

    await assert.rejects(autopilot.arm(), AutopilotHttpError);

    // +5초: 1차 시작 후 브로커 응답 지연으로 +31초(정지 후 총 31초 > +25초)까지 블로킹
    t.mock.timers.tick(5_000);
    for (let i = 0; i < 10 && !releaseFirstCall; i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(releaseFirstCall, '1차 조회가 시작되어야 한다');

    t.mock.timers.tick(26_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(maxConcurrentDailyOrders, 1, '1차 조회 진행 중 2차가 중첩 발사되면 절대 안 된다');
    assert.equal(completedDailyOrders, 0);

    // 1차 조회 해제 -> 2건 unknown이 동일 단일 브로커 행에 경합하므로 ambiguous로 분류되고 2차가 생략되지 않아야 함!
    releaseFirstCall!();
    await paper.drain(1_000);
    await new Promise((r) => setImmediate(r));

    const obsA1 = store.findPaperOrder(unkA)?.unknownObservation;
    const obsB1 = store.findPaperOrder(unkB)?.unknownObservation;
    assert.equal(obsA1?.observedStatusHint, 'ambiguous');
    assert.equal(obsB1?.observedStatusHint, 'ambiguous');
    assert.equal(obsA1?.observedBrokerId, undefined, '일대일 귀속 불가 경합 행은 observedBrokerId를 확정하면 안 된다');
    assert.equal(obsB1?.observedBrokerId, undefined);

    // 1차가 이미 +31초에 끝났으므로 2차는 delay=0으로 예약되어 다음 틱에 1회 실행 후 종료
    t.mock.timers.tick(10);
    await paper.drain(1_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(completedDailyOrders, 2, '일대일 종결 후보가 아니므로 2차 조회가 실행되어야 한다');
    assert.equal(maxConcurrentDailyOrders, 1);

    // SQLITE_BUSY 시뮬레이션 후 tryFlushPendingPersistence 재시도에서 최초 haltedAt 보존 검증
    autopilot.disarm({ reason: '초기화' });
    const busyHaltIso = '2026-12-23T01:05:00.000Z';
    t.mock.timers.setTime(Date.parse(busyHaltIso));
    const origSetHalted = store.setAutopilotHaltedState.bind(store);
    let throwBusyOnce = true;
    store.setAutopilotHaltedState = (halted, reason, opts) => {
      if (throwBusyOnce) {
        throwBusyOnce = false;
        const busyErr = new Error('database is locked') as Error & { errcode?: number };
        busyErr.errcode = 5; // SQLITE_BUSY
        throw busyErr;
      }
      return origSetHalted(halted, reason, opts);
    };

    autopilot.onRiskHalt();
    store.update((s) => {
      s.risk.halted = false;
    });
    // 시간이 10분 흐른 뒤 tryFlushPendingPersistence(snapshot 호출 시) 실행되어도 최초 busyHaltIso가 영속화되어야 함!
    t.mock.timers.tick(10 * 60_000);
    const snapAfterBusyFlush = autopilot.snapshot();
    assert.equal(snapAfterBusyFlush.haltedSince, busyHaltIso);
    assert.equal(
      store.autopilotConfig().haltedAt,
      busyHaltIso,
      'SQLITE_BUSY 재시도(tryFlushPendingPersistence) 후에도 최초 정지 시각(haltedAt)이 유실·갱신되면 안 된다',
    );

    closeBundle();
    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('1R M1 회귀: 장전 자동 무장(requirePreOpenWindow:true) 진입 검사 통과 후 타 인스턴스가 기록한 정지(halted/reconcile_failed)를 절대 덮어쓰지 않고 AUTOPILOT_HALTED로 거부하며, 운영자 수동 무장만 정지 해제를 허용한다', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T08:40:00.000+09:00'),
  });

  const root = mkdtempSync(join(tmpdir(), 'gon-531-m1-race-'));
  const origError = console.error;
  console.error = () => {};
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const store = new Store(dbPath);
    let releaseRefreshGate: (() => void) | null = null;
    let refreshEntered = false;

    const kisA = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-m1-a', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          if (!refreshEntered) {
            refreshEntered = true;
            await new Promise<void>((resolve) => {
              releaseRefreshGate = resolve;
            });
          }
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          return Response.json({ rt_cd: '0', output1: [] });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );

    const bundleA = makeAutopilotBundle({ store, kis: kisA });

    // 1) 트랜잭션 수준 원자 차단 직접 검증: forbidClearHaltIfHalted:true는 current.halted===true일 때 덮어쓰기를 즉시 거부
    const otherHaltIso = '2026-12-22T23:40:01.000Z';
    store.setAutopilotHaltedState(true, 'reconcile_failed', {
      haltedAt: otherHaltIso,
      haltedAccount: kisA.accountFingerprint(),
    });
    assert.throws(
      () =>
        store.setAutopilotArmedState(true, new Date().toISOString(), {
          armedDay: '2026-12-23',
          sessionId: 'auto-arm-tx',
          clearHalt: false,
          forbidClearHaltIfHalted: true,
        }),
      (err: unknown) =>
        err instanceof AutopilotHaltedConflictError && err.reasonCode === 'AUTOPILOT_HALTED',
    );
    assert.equal(store.autopilotConfig().halted, true);
    assert.equal(store.autopilotConfig().armed, false);
    assert.equal(store.autopilotConfig().haltedAt, otherHaltIso);

    // 2) 종단 간 두 인스턴스 레이스 검증:
    //    정상 상태(halted=false)에서 인스턴스 A가 arm({ requirePreOpenWindow: true }) 진입 검사를 통과한 뒤
    //    초기 대조 대기 중 다른 인스턴스 B가 DB에 reconcile_failed 정지를 기록하면 A는 정지를 삭제하지 않고 409 AUTOPILOT_HALTED로 중단!
    store.setAutopilotArmedState(false, null, { clearHalt: true });
    assert.equal(store.autopilotConfig().halted, false);

    const pendingAutoArm = bundleA.autopilot.arm({ requirePreOpenWindow: true });
    for (let i = 0; i < 15 && !releaseRefreshGate; i++) {
      await new Promise((r) => setImmediate(r));
    }
    assert.ok(releaseRefreshGate, '인스턴스 A가 초기 진입 검사를 통과하고 performArmSequence 대조에 진입해야 한다');

    const concurrentHaltIso = '2026-12-22T23:40:03.000Z';
    store.setAutopilotHaltedState(true, 'reconcile_failed', {
      haltedAt: concurrentHaltIso,
      haltedAccount: kisA.accountFingerprint(),
    });
    releaseRefreshGate!();

    await assert.rejects(pendingAutoArm, (err: unknown) => {
      assert.ok(err instanceof AutopilotHttpError);
      assert.equal(err.status, 409);
      assert.equal(err.reasonCode, 'AUTOPILOT_HALTED');
      return true;
    });

    const cfgAfterRace = store.autopilotConfig();
    assert.equal(cfgAfterRace.armed, false, '장전 자동 무장이 타 인스턴스의 정지를 덮어쓰고 무장하면 절대 안 된다');
    assert.equal(cfgAfterRace.halted, true);
    assert.equal(cfgAfterRace.haltReason, 'reconcile_failed');
    assert.equal(cfgAfterRace.haltedAt, concurrentHaltIso);
    assert.equal(bundleA.autopilot.snapshot().phase, 'halted');

    // 3) 운영자 수동 복구 재무장(requirePreOpenWindow 미지정)은 정상적으로 정지를 해제하고 무장 성공
    const manualArmedSnap = await bundleA.autopilot.arm();
    assert.equal(manualArmedSnap.armed, true);
    assert.equal(manualArmedSnap.phase, 'pre_open_ready');
    assert.equal(store.autopilotConfig().halted, false);
    assert.equal(store.autopilotConfig().haltedAt, null);

    bundleA.closeBundle();
    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('1R M2·M3·M4·Minor 2 회귀: 1차 0건 뒤 2차 실패 감사 분리(M2), 손상 ord_qty 브로커 행 0건 오분류 차단(M3), 1차 부분체결 후 2차 후보 소실 시 최초 체결 시각 보존(M4), sending 잔존 시 복구 완료 오표시 차단(Minor 2)', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T09:00:00.000+09:00'),
  });

  const root = mkdtempSync(join(tmpdir(), 'gon-531-m234-'));
  const origError = console.error;
  console.error = () => {};
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const store = new Store(dbPath);
    const rawDb = new DatabaseSync(dbPath);
    let scenario: 'm2_zero_then_err' | 'm3_corrupt_qty' | 'm4_partial_then_zero' | 'm4_confirm_same' | 'm4_confirm_more' =
      'm2_zero_then_err';
    let m2CallSeq = 0;

    const kis = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-m234', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          if (scenario === 'm2_zero_then_err') {
            if (m2CallSeq++ === 0) {
              return Response.json({ rt_cd: '0', output1: [] });
            }
            throw new DOMException('2차 조회 타임아웃', 'TimeoutError');
          }
          if (scenario === 'm3_corrupt_qty') {
            return Response.json({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000003301',
                  ord_dt: '20261223',
                  ord_tmd: '090001',
                  pdno: '005930',
                  prdt_name: '삼성전자',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: 'bad',
                  ord_unpr: '70000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '0',
                  rmn_qty: '0',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
              ],
            });
          }
          if (scenario === 'm4_partial_then_zero') {
            return Response.json({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000004401',
                  ord_dt: '20261223',
                  ord_tmd: '090002',
                  pdno: '000660',
                  prdt_name: 'SK하이닉스',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: '2',
                  ord_unpr: '70000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '1',
                  tot_ccld_amt: '70000',
                  rmn_qty: '1',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
              ],
            });
          }
          if (scenario === 'm4_confirm_same') {
            return Response.json({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000004401',
                  ord_dt: '20261223',
                  ord_tmd: '090002',
                  pdno: '000660',
                  prdt_name: 'SK하이닉스',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: '2',
                  ord_unpr: '70000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '1',
                  tot_ccld_amt: '70000',
                  cncl_cfrm_qty: '1',
                  rmn_qty: '0',
                  cncl_yn: 'Y',
                  ord_gno_brno: '91252',
                },
              ],
            });
          }
          if (scenario === 'm4_confirm_more') {
            return Response.json({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000004402',
                  ord_dt: '20261223',
                  ord_tmd: '090002',
                  pdno: '000660',
                  prdt_name: 'SK하이닉스',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: '2',
                  ord_unpr: '70000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '2',
                  tot_ccld_amt: '140000',
                  rmn_qty: '0',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
              ],
            });
          }
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
      { retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
    );

    const paper = new PaperBroker(store, kis);
    const accountFp = kis.accountFingerprint();

    // [Minor 2] sending만 잔존할 때 복구 완료 오표시 및 allUniqueTerminal=true 반환 차단
    const sendingReqId = randomUUID();
    store.savePaper({
      requestId: sendingReqId,
      code: '035420',
      side: 'buy',
      qty: 1,
      price: 200_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'sending',
      filled: 0,
      remaining: 1,
      message: '전송 중',
    });
    const sendingOnlyRes = await paper.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: accountFp,
      isStillValid: () => true,
    });
    assert.equal(sendingOnlyRes.allUniqueTerminal, false);
    assert.equal(sendingOnlyRes.summary.includes('수동 복구 완료'), false);
    assert.match(sendingOnlyRes.summary, /전송 중\(sending\)/);
    store.savePaper({
      ...store.findPaperOrder(sendingReqId)!,
      status: 'rejected',
      notSent: true,
      remaining: 0,
    });

    // [M2] 1차 0건(observed) -> 2차 예외(error) 역순 시 2차 감사·주문 메타가 1차 0건으로 오염되지 않음
    const m2Id = randomUUID();
    store.savePaper({
      requestId: m2Id,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: 'M2 테스트',
    });
    const m2Attempt1 = await paper.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: accountFp,
      isStillValid: () => true,
    });
    assert.equal(m2Attempt1.querySucceeded, true);
    assert.equal(store.findPaperOrder(m2Id)?.unknownObservation?.observedCandidateCount, 0);

    t.mock.timers.tick(20_000);
    const m2Attempt2 = await paper.observeUnknownOrdersReadOnly({
      attempt: 2,
      expectedAccountFingerprint: accountFp,
      isStillValid: () => true,
    });
    assert.equal(m2Attempt2.querySucceeded, false);
    const m2OrderAfter2 = store.findPaperOrder(m2Id)!;
    assert.equal(m2OrderAfter2.unknownObservation?.attempt, 2);
    assert.equal(m2OrderAfter2.unknownObservation?.outcome, 'error');
    assert.equal(m2OrderAfter2.unknownObservation?.observedStatusHint, 'query_failed');
    assert.equal(m2OrderAfter2.unknownObservation?.observedCandidateCount, undefined);

    const m2Audits = store
      .paperAudit(m2Id)
      .filter((a) => a.actor === 'system' && a.action === 'recovery-inspect');
    assert.equal(m2Audits.length, 2);
    assert.equal(m2Audits[1]?.autoObservation?.attempt, 2);
    assert.equal(m2Audits[1]?.autoObservation?.outcome, 'error');
    assert.equal(m2Audits[1]?.autoObservation?.observedStatusHint, 'query_failed');
    assert.equal(
      m2Audits[1]?.autoObservation?.observedCandidateCount,
      undefined,
      '2차 실패 감사에 1차의 observedCandidateCount=0이 복제되면 절대 안 된다',
    );
    rawDb.prepare('DELETE FROM paper_orders WHERE request_id = ?').run(m2Id);

    // [M3] ord_qty:"bad" 손상 행(qty:0, quantityInconsistent:true) 존재 시 0건(unreceived_suspected) 오분류 차단
    scenario = 'm3_corrupt_qty';
    const m3Id = randomUUID();
    store.savePaper({
      requestId: m3Id,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: 'M3 손상 수량 테스트',
    });
    const m3Res = await paper.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: accountFp,
      isStillValid: () => true,
    });
    assert.equal(m3Res.allUniqueTerminal, false);
    const m3Obs = store.findPaperOrder(m3Id)?.unknownObservation;
    assert.equal(m3Obs?.observedStatusHint, 'ambiguous');
    assert.equal(
      m3Obs?.observedCandidateCount,
      undefined,
      '필수 수량이 손상된 동일 종목·방향 행이 있을 때 0건(미접수)으로 판정하면 절대 안 된다',
    );
    rawDb.prepare('DELETE FROM paper_orders WHERE request_id = ?').run(m3Id);

    // [M4] +5s 유일 부분체결(1/2주, 70,000원) 관측 -> +25s 빈 배열(0건) -> +50s 수동 confirm 시 동일 체결(1주 70,000원)이면 +5s 최초 관측 시각 보존!
    const m4CreatedIso = new Date().toISOString();
    const m4Id = randomUUID();
    store.savePaper({
      requestId: m4Id,
      code: '000660',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: m4CreatedIso,
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: 'M4 부분체결 후 후보 소실 테스트',
    });

    t.mock.timers.tick(5_000);
    const m4FirstObsIso = new Date().toISOString();
    scenario = 'm4_partial_then_zero';
    await paper.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: accountFp,
      isStillValid: () => true,
    });
    assert.equal(store.findPaperOrder(m4Id)?.unknownObservation?.executionObservedAt, m4FirstObsIso);

    // +25s: 2차에서 일시 빈 배열(0건) 관측
    t.mock.timers.tick(20_000);
    scenario = 'm2_zero_then_err';
    m2CallSeq = 0; // 첫 호출은 빈 배열 반환
    await paper.observeUnknownOrdersReadOnly({
      attempt: 2,
      expectedAccountFingerprint: accountFp,
      isStillValid: () => true,
    });
    const m4AfterZero = store.findPaperOrder(m4Id)?.unknownObservation;
    assert.equal(m4AfterZero?.observedCandidateCount, 0);
    assert.equal(
      m4AfterZero?.observedStatusHint,
      'ambiguous',
      '선행 양수 체결 지문(firstUniqueExecution)이 있는 주문이 2차 재조회에서 0건으로 관측되면 절대 unreceived_suspected로 기록하면 안 된다',
    );
    assert.equal(
      m4AfterZero?.firstUniqueExecution?.executionObservedAt,
      m4FirstObsIso,
      '2차 0건 관측 후에도 1차 유일 양수 체결 기준점(firstUniqueExecution)이 보존되어야 한다',
    );

    // +50s: 수동 복구 확정에서 동일 #0000004401 (1주 체결 70,000원 + 잔량 1주 취소 종결) 재확인 -> 최초 +5s 시각 보존!
    t.mock.timers.tick(25_000);
    scenario = 'm4_confirm_same';
    const m4Inspect = await paper.inspectRecovery(m4Id);
    await paper.confirmRecovery({
      id: m4Id,
      evidenceId: m4Inspect.evidenceId,
      brokerId: '0000004401',
      organization: '91252',
      confirmed: true,
    });
    const m4ExecRow = rawDb
      .prepare('SELECT observed_at, cum_filled_qty, cum_filled_amt_won FROM broker_executions WHERE request_id = ?')
      .get(m4Id) as { observed_at: string; cum_filled_qty: number; cum_filled_amt_won: number };
    assert.equal(m4ExecRow.cum_filled_qty, 1);
    assert.equal(m4ExecRow.cum_filled_amt_won, 70_000);
    assert.equal(
      m4ExecRow.observed_at,
      m4FirstObsIso,
      '2차 후보 일시 소실 뒤 수동 확정에서 동일 수량·금액 재확인 시 최초 +5s 관측 시각을 보존해야 한다',
    );

    // 반대로 수동 확정 시점에 추가 체결(2주 140,000원)이 발생했다면 최신 confirm 시각 사용
    const m4MoreId = randomUUID();
    store.savePaper({
      requestId: m4MoreId,
      code: '000660',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: m4CreatedIso,
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: 'M4 추가 체결 대조군',
      unknownObservation: {
        observedAt: new Date().toISOString(),
        attempt: 2,
        outcome: 'observed',
        observedCandidateCount: 0,
        observedStatusHint: 'unreceived_suspected',
        firstUniqueExecution: {
          brokerId: '0000004402',
          organization: '91252',
          filledQty: 1,
          fillAmount: 70_000,
          executionObservedAt: m4FirstObsIso,
          observedAt: m4FirstObsIso,
        },
      },
    });
    t.mock.timers.tick(5_000);
    const m4MoreConfirmMs = Date.now();
    scenario = 'm4_confirm_more';
    const m4MoreInspect = await paper.inspectRecovery(m4MoreId);
    await paper.confirmRecovery({
      id: m4MoreId,
      evidenceId: m4MoreInspect.evidenceId,
      brokerId: '0000004402',
      organization: '91252',
      confirmed: true,
    });
    const m4MoreExecRow = rawDb
      .prepare('SELECT observed_at FROM broker_executions WHERE request_id = ?')
      .get(m4MoreId) as { observed_at: string };
    assert.ok(Date.parse(m4MoreExecRow.observed_at) >= m4MoreConfirmMs);

    rawDb.close();
    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('1R M5·Minor 1 회귀: 다수 unknown 주문의 긴 retrying·cancelled 요약 문자열 400자 상한 스키마 통과(M5), 타 계좌 명시 불일치 시 과거 이벤트 오복원 차단 및 동일 계좌 50건 초과(66번째) 정지 이벤트 복원(Minor 1)', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T10:10:00.000+09:00'),
  });

  const root = mkdtempSync(join(tmpdir(), 'gon-531-m5-min1-'));
  const origError = console.error;
  console.error = () => {};
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const store = new Store(dbPath);
    const rawDb = new DatabaseSync(dbPath);

    const makeSimpleKis = (creds: typeof TEST_CREDS | typeof ALT_CREDS) =>
      new KisClient(
        creds,
        async (url) => {
          const u = String(url);
          if (u.endsWith('/oauth2/tokenP')) {
            return Response.json({ access_token: 'tok-m5', expires_in: 86_400 });
          }
          if (u.includes('/inquire-balance')) {
            return Response.json(buildBalanceJson());
          }
          if (u.includes('/inquire-daily-ccld')) {
            return Response.json({ rt_cd: '0', output1: [] });
          }
          throw new Error(`unexpected ${u}`);
        },
        0,
        undefined,
        () => Date.now(),
      );

    // [M5] 서로 다른 12종목 unknown 주문 -> 원문 요약 > 500자 -> retrying 및 cancelled 상태 모두 snapshot parse 통과(<=400자)
    const kisMain = makeSimpleKis(TEST_CREDS);
    const bundleMain = makeAutopilotBundle({ store, kis: kisMain });
    for (let i = 0; i < 12; i++) {
      store.savePaper({
        requestId: randomUUID(),
        code: String(5930 + i).padStart(6, '0'),
        side: 'buy',
        qty: 2,
        price: 50_000,
        createdAt: new Date().toISOString(),
        tradeDate: '20261223',
        status: 'unknown',
        filled: 0,
        remaining: 2,
        message: `다종목 타임아웃 ${i}`,
      });
    }

    await assert.rejects(bundleMain.autopilot.arm(), AutopilotHttpError);
    t.mock.timers.tick(5_000);
    await bundleMain.paper.drain(1_000);
    await new Promise((r) => setImmediate(r));

    const retryingSnap = paperAutopilotSnapshotSchema.parse(bundleMain.autopilot.snapshot());
    assert.equal(retryingSnap.autoReconcileStatus?.state, 'retrying');
    assert.ok((retryingSnap.autoReconcileStatus?.summary.length ?? 0) <= 400);
    assert.match(retryingSnap.autoReconcileStatus?.summary ?? '', /2차 자동 대조 예약됨 \(\+25초\)$/);

    // 정지 중 거부되는 arm() 호출은 기존 정지 회차의 잔여 2차 대조(retrying)를 조기 취소하지 않고 그대로 보존해야 함
    await assert.rejects(
      bundleMain.autopilot.arm({ requirePreOpenWindow: true }),
      AutopilotHttpError,
    );
    await assert.rejects(bundleMain.autopilot.arm(), AutopilotHttpError);
    assert.equal(
      bundleMain.autopilot.snapshot().autoReconcileStatus?.state,
      'retrying',
      '거부된 arm() 요청이 기존 정지 회차의 잔여 2차 대조를 조기 폐기하면 안 된다',
    );

    // 종료(close) 등으로 취소 접미사(' (취소됨)')가 추가될 때도 <= 400자 유지 및 스냅샷 파싱 성공
    bundleMain.autopilot.close();
    const cancelledSnap = paperAutopilotSnapshotSchema.parse(bundleMain.autopilot.snapshot());
    assert.equal(cancelledSnap.autoReconcileStatus?.state, 'cancelled');
    assert.ok((cancelledSnap.autoReconcileStatus?.summary.length ?? 0) <= 400);
    assert.match(cancelledSnap.autoReconcileStatus?.summary ?? '', /\(취소됨\)$/);
    bundleMain.closeBundle();

    // [Minor 1-a] 계좌 B에 과거 정지 이벤트가 남아 있더라도, autopilot_config에 계좌 A의 정지가 명시 저장된 상태에서 계좌 B로 기동하면 haltedSince는 null이어야 한다.
    const kisAlt = makeSimpleKis(ALT_CREDS);
    const acctMain = kisMain.accountFingerprint();
    const acctAlt = kisAlt.accountFingerprint();
    store.appendAutopilotEvent(acctAlt, {
      id: randomUUID(),
      at: '2026-12-20T01:00:00.000Z',
      day: '2026-12-20',
      level: 'error',
      kind: 'halted',
      title: '자율 운용 강제 정지 (unknown_order)',
      detail: '과거 계좌 B 정지 이력',
    });
    rawDb
      .prepare('UPDATE autopilot_config SET body=? WHERE id=1')
      .run(
        JSON.stringify({
          policy: store.autopilotConfig().policy,
          armed: false,
          armedAt: null,
          armedDay: null,
          sessionId: null,
          halted: true,
          haltReason: 'unknown_order',
          haltedAt: null,
          haltedAccount: acctMain,
        }),
      );
    const bundleAltMismatch = makeAutopilotBundle({ store, kis: kisAlt });
    assert.equal(
      bundleAltMismatch.autopilot.snapshot().haltedSince,
      null,
      '저장된 정지 계좌가 명시적으로 다를 때 현재 계좌의 과거 정지 이벤트를 끌어와 복원하면 안 된다',
    );
    bundleAltMismatch.closeBundle();

    // [Minor 1-b] 동일 계좌 레거시 행(haltedAt·haltedAccount 미존재)에서 정지 이벤트 뒤 65건의 order_blocked 이벤트가 쌓여도(66번째) 정상 복원!
    rawDb.prepare('DELETE FROM autopilot_events WHERE account = ?').run(acctMain);
    const targetHaltIso = '2026-12-23T00:15:00.000Z';
    store.appendAutopilotEvent(acctMain, {
      id: randomUUID(),
      at: targetHaltIso,
      day: '2026-12-23',
      level: 'error',
      kind: 'halted',
      title: '자율 운용 강제 정지 (unknown_order)',
      detail: '66번째 정지 이벤트 복원 검증',
    });
    for (let i = 0; i < 65; i++) {
      store.appendAutopilotEvent(acctMain, {
        id: randomUUID(),
        at: new Date(Date.parse(targetHaltIso) + (i + 1) * 1_000).toISOString(),
        day: '2026-12-23',
        level: 'warning',
        kind: 'order_blocked',
        title: `차단 경고 ${i}`,
        detail: '저중요도 경고',
      });
    }
    rawDb
      .prepare('UPDATE autopilot_config SET body=? WHERE id=1')
      .run(
        JSON.stringify({
          policy: store.autopilotConfig().policy,
          armed: false,
          armedAt: null,
          armedDay: null,
          sessionId: null,
          halted: true,
          haltReason: 'unknown_order',
        }),
      );
    const bundleDeepFallback = makeAutopilotBundle({ store, kis: kisMain });
    assert.equal(
      bundleDeepFallback.autopilot.snapshot().haltedSince,
      targetHaltIso,
      '동일 계좌 보관 범위(200건) 내 50건을 초과한 66번째 유효 정지 이벤트도 누락 없이 복원해야 한다',
    );
    bundleDeepFallback.closeBundle();

    rawDb.close();
    store.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Track A 심사 보완 회귀: (1) 선행 양수 체결(부분·전량) 후 2차 0건 반환 시 ambiguous 분류 및 요약·P0 알림 미접수 의심 오표시 차단, (2) queriedRequestIds 고정으로 조회 중 신규 sending->unknown 전이 주문 오염 차단, (3) 2-연결 최종 DB 쓰기 직전 동시 정지 주입 409 차단 및 arm 실패 시 잔여 2차 대조 보존', async (t) => {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout', 'setInterval'],
    now: new Date('2026-12-23T09:30:00.000+09:00'),
  });

  const root = mkdtempSync(join(tmpdir(), 'gon-531-track-a-'));
  const origError = console.error;
  const capturedStderr: string[] = [];
  console.error = (...args: unknown[]) => {
    capturedStderr.push(args.map((v) => String(v)).join(' '));
  };
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const store1 = new Store(dbPath);
    const store2 = new Store(dbPath);
    const rawDb = new DatabaseSync(dbPath);

    // -------------------------------------------------------------------------
    // [1] Panelist B Major + Panelist A arm 실패 비취소 검증:
    //     1차(+5s)에서 주문 P(유일 부분체결 1/2주) + 주문 F(유일 전량체결 2/2주)가 관측되어 firstUniqueExecution이 저장된 뒤,
    //     중간에 arm({ requirePreOpenWindow: true }) 및 arm()이 409로 거부되어도 잔여 2차(+25s) 대조가 취소·리셋되지 않고 정상 실행되며,
    //     2차(+25s)에서 브로커가 0건(빈 배열)을 반환할 때 두 주문 모두 firstUniqueExecution을 보존하고
    //     observedStatusHint === 'ambiguous'(!== 'unreceived_suspected') 및 요약·장기 정지 저널·P0 알림에 '미접수 의심'이 0건이어야 한다.
    // -------------------------------------------------------------------------
    let phase1DailyCallSeq = 0;
    const sentP0Alerts: P0AlertInput[] = [];
    const webhookPayloads: string[] = [];
    const notifier = new P0AlertNotifier({
      webhookUrl: 'https://hooks.example.test/track-a-p0',
      now: () => Date.now(),
      fetchImpl: async (_url, init) => {
        webhookPayloads.push(String(init?.body ?? ''));
        return new Response('ok', { status: 200 });
      },
    });
    const origNotifyP0 = notifier.notifyP0.bind(notifier);
    notifier.notifyP0 = ((input: P0AlertInput) => {
      const res = origNotifyP0(input);
      if (res.queued) {
        sentP0Alerts.push(input);
      }
      return res;
    }) as typeof notifier.notifyP0;

    const kis1 = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-track-a', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          phase1DailyCallSeq += 1;
          if (phase1DailyCallSeq === 1) {
            // 1차(+5s): P는 유일 부분체결(1/2주, 70,000원), F는 유일 전량체결(2/2주, 360,000원)
            // P가 미종결(부분체결)이므로 allUniqueTerminal=false가 되어 2차(+25s)가 예약됨!
            return Response.json({
              rt_cd: '0',
              output1: [
                {
                  odno: '0000007101',
                  ord_dt: '20261223',
                  ord_tmd: '093001',
                  pdno: '005930',
                  prdt_name: '삼성전자',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: '2',
                  ord_unpr: '70000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '1',
                  tot_ccld_amt: '70000',
                  avg_prvs: '70000',
                  rmn_qty: '1',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
                {
                  odno: '0000007102',
                  ord_dt: '20261223',
                  ord_tmd: '093002',
                  pdno: '000660',
                  prdt_name: 'SK하이닉스',
                  sll_buy_dvsn_cd: '02',
                  ord_qty: '2',
                  ord_unpr: '180000',
                  ord_dvsn_cd: '00',
                  tot_ccld_qty: '2',
                  tot_ccld_amt: '360000',
                  avg_prvs: '180000',
                  rmn_qty: '0',
                  cncl_yn: 'N',
                  ord_gno_brno: '91252',
                },
              ],
            });
          }
          // 2차(+25s): 브로커 일시 지연·누락으로 0건(빈 배열) 반환
          return Response.json({ rt_cd: '0', output1: [] });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );

    const bundle1 = makeAutopilotBundle({ store: store1, kis: kis1, notifier });
    bundle1.autopilot.startProlongedHaltWatchdogTimer();

    const createdAtIso = new Date().toISOString();
    const partialId = randomUUID();
    const fullFillId = randomUUID();
    store1.savePaper({
      requestId: partialId,
      code: '005930',
      side: 'buy',
      qty: 2,
      price: 70_000,
      createdAt: createdAtIso,
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: 'Track A 부분체결 선행 주문',
    });
    store1.savePaper({
      requestId: fullFillId,
      code: '000660',
      side: 'buy',
      qty: 2,
      price: 180_000,
      createdAt: createdAtIso,
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 2,
      message: 'Track A 전량체결 선행 주문',
    });

    await assert.rejects(bundle1.autopilot.arm(), AutopilotHttpError);
    assert.equal(bundle1.autopilot.snapshot().autoReconcileStatus?.state, 'scheduled');

    // +5s: 1차 관측 완료 -> firstUniqueExecution 저장 및 retrying 상태 전환
    t.mock.timers.tick(5_000);
    await bundle1.paper.drain(1_000);
    await new Promise((r) => setImmediate(r));
    const firstObsIso = new Date().toISOString();

    assert.equal(phase1DailyCallSeq, 1);
    assert.equal(
      store1.findPaperOrder(partialId)?.unknownObservation?.firstUniqueExecution?.executionObservedAt,
      firstObsIso,
    );
    assert.equal(
      store1.findPaperOrder(fullFillId)?.unknownObservation?.firstUniqueExecution?.executionObservedAt,
      firstObsIso,
    );
    assert.equal(bundle1.autopilot.snapshot().autoReconcileStatus?.state, 'retrying');

    // +10s 지점에서 arm()이 실패(409)해도 남은 2차 대조 타이머가 조기 취소되거나 횟수가 리셋되지 않아야 함!
    t.mock.timers.tick(5_000);
    await assert.rejects(
      bundle1.autopilot.arm({ requirePreOpenWindow: true }),
      AutopilotHttpError,
    );
    await assert.rejects(bundle1.autopilot.arm(), AutopilotHttpError);
    assert.equal(bundle1.autopilot.snapshot().autoReconcileStatus?.state, 'retrying');

    // +25s(추가 15s 경과): 2차 자동 대조가 정상 발사되어 0건 응답 수신
    t.mock.timers.tick(15_000);
    await bundle1.paper.drain(1_000);
    await new Promise((r) => setImmediate(r));
    assert.equal(phase1DailyCallSeq, 2, '거부된 arm() 이후에도 예정된 2차 자동 대조가 실행되어야 한다');

    // 추가 +60s 경과해도 횟수 리셋 없이 총 2회 상한 엄수
    t.mock.timers.tick(60_000);
    await bundle1.paper.drain(1_000);
    assert.equal(phase1DailyCallSeq, 2, '2회 상한이 리셋되어 3차 호출이 발생하면 절대 안 된다');

    for (const targetId of [partialId, fullFillId]) {
      const ordAfter2 = store1.findPaperOrder(targetId)!;
      assert.equal(ordAfter2.unknownObservation?.attempt, 2);
      assert.equal(ordAfter2.unknownObservation?.observedCandidateCount, 0);
      assert.equal(
        ordAfter2.unknownObservation?.observedStatusHint,
        'ambiguous',
        '선행 체결 지문이 있는 주문은 2차 0건 응답 시 ambiguous로 분류되어야 하며 unreceived_suspected이면 안 된다',
      );
      assert.notEqual(ordAfter2.unknownObservation?.observedStatusHint, 'unreceived_suspected');
      assert.equal(
        ordAfter2.unknownObservation?.firstUniqueExecution?.executionObservedAt,
        firstObsIso,
        '2차 0건 응답 후에도 선행 체결 지문(firstUniqueExecution)이 그대로 보존되어야 한다',
      );
      const audits = store1
        .paperAudit(targetId)
        .filter((a) => a.actor === 'system' && a.action === 'recovery-inspect');
      assert.equal(audits.length, 2);
      assert.equal(audits[1]?.autoObservation?.observedStatusHint, 'ambiguous');
      assert.notEqual(audits[1]?.autoObservation?.observedStatusHint, 'unreceived_suspected');
    }

    const snapAfter2 = paperAutopilotSnapshotSchema.parse(bundle1.autopilot.snapshot());
    const summaryAfter2 = snapAfter2.autoReconcileStatus?.summary ?? '';
    assert.ok(summaryAfter2.length > 0 && summaryAfter2.length <= 400);
    assert.equal(
      summaryAfter2.includes('미접수 의심'),
      false,
      `요약 문구에 '미접수 의심' 오표시가 포함되면 안 된다: ${summaryAfter2}`,
    );
    assert.equal(
      summaryAfter2.includes('선행 체결 관측 후 재조회 불일치'),
      true,
      `요약 문구에 선행 체결 상충 안내가 포함되어야 한다: ${summaryAfter2}`,
    );

    // 정규장 +5분 경과 시 장기 정지 저널(autopilot_halt_prolonged) 및 P0 웹훅 알림 문구에도 '미접수 의심'이 0건이어야 함
    t.mock.timers.tick(5 * 60_000);
    await new Promise((r) => setImmediate(r));

    const prolongedAlerts = sentP0Alerts.filter(
      (a) => a.eventType === 'autopilot_halt_prolonged',
    );
    assert.equal(prolongedAlerts.length >= 1, true);
    assert.equal(prolongedAlerts[0]!.detail.includes('미접수 의심'), false);
    assert.equal(prolongedAlerts[0]!.detail.includes('선행 체결 관측 후 재조회 불일치'), true);
    assert.equal(
      webhookPayloads.some((body) => body.includes('미접수 의심')),
      false,
    );
    const prolongedJournals = capturedStderr
      .filter((line) => line.includes('"autopilot_halt_prolonged"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(prolongedJournals.length >= 1, true);
    assert.equal(
      String(prolongedJournals[0]!.observedSummary ?? '').includes('미접수 의심'),
      false,
    );
    assert.equal(
      String(prolongedJournals[0]!.observedSummary ?? '').includes(
        '선행 체결 관측 후 재조회 불일치',
      ),
      true,
    );

    bundle1.closeBundle();
    await notifier.close();
    rawDb.prepare('DELETE FROM paper_orders').run();

    // -------------------------------------------------------------------------
    // [2] Panelist B 경합 방어 (queriedRequestIds):
    //     조회 시작 시점에는 주문 A만 unknown이고 주문 B는 sending 상태였다가,
    //     dailyOrders 비동기 왕복 도중 별도 연결(store2)에서 주문 B가 sending -> unknown으로 전이되더라도
    //     주문 B는 이전 스냅샷의 0건 결과로 오염되지 않아야 하며 allUniqueTerminal=false가 유지되어야 한다.
    // -------------------------------------------------------------------------
    const queriedOrderId = randomUUID();
    const concurrentSendingOrderId = randomUUID();
    store1.savePaper({
      requestId: queriedOrderId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: '조회 시작 전 기존 unknown 주문',
    });
    store1.savePaper({
      requestId: concurrentSendingOrderId,
      code: '035420',
      side: 'buy',
      qty: 1,
      price: 200_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'sending',
      filled: 0,
      remaining: 1,
      message: '조회 도중 unknown으로 전이될 주문',
    });

    let raceMode: 'empty_zero' | 'terminal_first' = 'empty_zero';
    let targetTransitionId = concurrentSendingOrderId;
    const kisRace = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-race', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          // 비동기 KIS 조회 도중 별도 SQLite 연결(store2)이 sending 주문을 unknown으로 전이시킴!
          const currentTarget = store2.findPaperOrder(targetTransitionId)!;
          store2.savePaper({
            ...currentTarget,
            status: 'unknown',
            message: 'KIS 조회 진행 중 타임아웃으로 unknown 전이',
          });
          if (raceMode === 'empty_zero') {
            // [2-a] KIS가 0건(빈 배열) 스냅샷을 반환할 때 신규 전이 주문이 0건 결과로 오염되지 않는지 직접 검증
            return Response.json({ rt_cd: '0', output1: [] });
          }
          // [2-b] KIS가 기존 주문 A만 전량 체결된 1건을 반환할 때 신규 전이 주문 때문에 allUniqueTerminal=false가 유지되는지 검증
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                odno: '0000008801',
                ord_dt: '20261223',
                ord_tmd: '093510',
                pdno: '005930',
                prdt_name: '삼성전자',
                sll_buy_dvsn_cd: '02',
                ord_qty: '1',
                ord_unpr: '70000',
                ord_dvsn_cd: '00',
                tot_ccld_qty: '1',
                tot_ccld_amt: '70000',
                avg_prvs: '70000',
                rmn_qty: '0',
                cncl_yn: 'N',
                ord_gno_brno: '91252',
              },
            ],
          });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );
    const paperRace = new PaperBroker(store1, kisRace);

    // [2-a] 0건 응답 스냅샷 오염 차단 검증
    const raceZeroRes = await paperRace.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: kisRace.accountFingerprint(),
      isStillValid: () => true,
    });
    assert.equal(raceZeroRes.querySucceeded, true);
    assert.equal(raceZeroRes.allUniqueTerminal, false);
    assert.equal(
      store1.findPaperOrder(queriedOrderId)?.unknownObservation?.observedCandidateCount,
      0,
      '조회 시작 시점에 고정된 기존 unknown 주문은 정상적으로 0건 관측이 기록되어야 한다',
    );
    assert.equal(
      store1.findPaperOrder(concurrentSendingOrderId)?.unknownObservation,
      undefined,
      '조회 도중 sending->unknown으로 전이된 주문은 이전 스냅샷의 0건 결과로 오염되면 절대 안 된다',
    );
    assert.equal(
      store1
        .paperAudit(concurrentSendingOrderId)
        .filter((a) => a.actor === 'system' && a.action === 'recovery-inspect').length,
      0,
      '조회 대상 집합(queriedRequestIds) 밖의 신규 unknown 주문에는 자동 관측 감사가 기록되면 안 된다',
    );

    // [2-b] 기존 주문 유일 종결 + 조회 중 신규 unknown 전이 공존 시 2차 조기 생략 차단 검증
    rawDb.prepare('DELETE FROM paper_orders WHERE request_id = ?').run(concurrentSendingOrderId);
    const concurrentSendingOrderId2 = randomUUID();
    store1.savePaper({
      requestId: concurrentSendingOrderId2,
      code: '035720',
      side: 'buy',
      qty: 1,
      price: 50_000,
      createdAt: new Date().toISOString(),
      tradeDate: '20261223',
      status: 'sending',
      filled: 0,
      remaining: 1,
      message: '2번째 조회 도중 unknown으로 전이될 주문',
    });
    raceMode = 'terminal_first';
    targetTransitionId = concurrentSendingOrderId2;
    const raceRes = await paperRace.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: kisRace.accountFingerprint(),
      isStillValid: () => true,
    });

    assert.equal(raceRes.querySucceeded, true);
    assert.equal(
      raceRes.allUniqueTerminal,
      false,
      '조회 중 신규 unknown 전이 주문이 있으면 기존 주문이 유일 종결이어도 2차 대조를 조기 생략하면 안 된다',
    );
    assert.equal(
      store1.findPaperOrder(queriedOrderId)?.unknownObservation?.observedCandidateCount,
      1,
      '조회 시작 시점에 고정된 기존 unknown 주문은 정상 갱신되어야 한다',
    );
    assert.equal(
      store1.findPaperOrder(concurrentSendingOrderId2)?.unknownObservation,
      undefined,
      '조회 도중 sending->unknown으로 전이된 주문은 이전 스냅샷으로 오염되면 절대 안 된다',
    );
    rawDb.prepare('DELETE FROM paper_orders').run();

    // [2-c] R3 Major 1 반례 회귀:
    //       조회 시작 시점에 번호 없는 기존 unknown 주문 A(005930 / buy / 1주 / 70,000원)와
    //       동일 조건(005930 / buy / 1주 / 70,000원, 번호 미상)의 sending 주문 B가 공존하고,
    //       +5s 일별 조회 도중 B가 sending -> unknown으로 전환되며 브로커에 단일 전량 체결 행(#0000008801) 1건만 존재할 때:
    //       - +5s(1차): A는 B와의 경합이 감지되어 ambiguous(observedBrokerId/firstUniqueExecution 미설정), B는 미조회로 undefined(감사 0건)
    //       - +25s(2차): A와 B 모두 ambiguous(firstUniqueExecution 미설정), 자동 체결 기록 0건
    //       - +50s 수동 복구 확정: A를 #0000008801로 수동 확정할 때 observed_at이 +5s가 아닌 +50s로 기록되어야 함!
    t.mock.timers.setTime(new Date('2026-12-23T09:30:00.000+09:00').getTime());
    const r3CreatedIso = new Date().toISOString();
    const r3OrderAId = randomUUID();
    const r3OrderBId = randomUUID();
    store1.savePaper({
      requestId: r3OrderAId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: r3CreatedIso,
      tradeDate: '20261223',
      status: 'unknown',
      filled: 0,
      remaining: 1,
      message: 'R3 기존 동일조건 unknown 주문 A',
    });
    store1.savePaper({
      requestId: r3OrderBId,
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
      createdAt: r3CreatedIso,
      tradeDate: '20261223',
      status: 'sending',
      filled: 0,
      remaining: 1,
      message: 'R3 조회 중 unknown 전환될 동일조건 주문 B',
    });

    let shouldTransitionOrderBOnDaily = true;
    const kisR3 = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-r3', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          if (shouldTransitionOrderBOnDaily) {
            shouldTransitionOrderBOnDaily = false;
            const bBefore = store2.findPaperOrder(r3OrderBId)!;
            store2.savePaper({
              ...bBefore,
              status: 'unknown',
              message: 'R3 1차 일별 조회 중 타임아웃으로 unknown 전환',
            });
          }
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                odno: '0000008801',
                ord_dt: '20261223',
                ord_tmd: '093001',
                pdno: '005930',
                prdt_name: '삼성전자',
                sll_buy_dvsn_cd: '02',
                ord_qty: '1',
                ord_unpr: '70000',
                ord_dvsn_cd: '00',
                tot_ccld_qty: '1',
                tot_ccld_amt: '70000',
                avg_prvs: '70000',
                rmn_qty: '0',
                cncl_yn: 'N',
                ord_gno_brno: '91252',
              },
            ],
          });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );
    const paperR3 = new PaperBroker(store1, kisR3);

    // +5s (09:30:05 KST = 2026-12-23T00:30:05.000Z): 1차 자동 대조 실행
    t.mock.timers.tick(5_000);
    const r3Plus5Iso = new Date().toISOString();
    const r3Attempt1 = await paperR3.observeUnknownOrdersReadOnly({
      attempt: 1,
      expectedAccountFingerprint: kisR3.accountFingerprint(),
      isStillValid: () => true,
    });
    assert.equal(r3Attempt1.querySucceeded, true);
    assert.equal(r3Attempt1.allUniqueTerminal, false);
    assert.equal(
      r3Attempt1.summary.includes('유일 후보 1건'),
      false,
      `동일 조건 신규 전환 주문 B와 경합 중일 때 A를 유일 후보로 요약하면 안 된다: ${r3Attempt1.summary}`,
    );

    const r3AAfter1 = store1.findPaperOrder(r3OrderAId)!;
    assert.equal(r3AAfter1.unknownObservation?.observedStatusHint, 'ambiguous');
    assert.equal(r3AAfter1.unknownObservation?.observedCandidateCount, 1);
    assert.equal(r3AAfter1.unknownObservation?.observedBrokerId, undefined);
    assert.equal(r3AAfter1.unknownObservation?.executionObservedAt, undefined);
    assert.equal(
      r3AAfter1.unknownObservation?.firstUniqueExecution,
      undefined,
      '신규 전환된 동일 조건 주문 B가 같은 체결 행을 두고 경합하면 A에 유일 체결 지문(firstUniqueExecution)을 부여하면 절대 안 된다',
    );
    assert.equal(
      store1.findPaperOrder(r3OrderBId)?.unknownObservation,
      undefined,
      '조회 시작 시점 대상이 아닌 신규 전환 주문 B에는 1차 관측 메타를 기록하면 안 된다',
    );
    assert.equal(
      store1
        .paperAudit(r3OrderBId)
        .filter((a) => a.actor === 'system' && a.action === 'recovery-inspect').length,
      0,
      '조회 시작 시점 대상이 아닌 주문 B에는 1차 감사를 기록하면 안 된다',
    );

    // +25s (09:30:25 KST = 2026-12-23T00:30:25.000Z): 2차 자동 대조 -> A, B 모두 ambiguous 및 지문 미설정
    t.mock.timers.tick(20_000);
    const r3Attempt2 = await paperR3.observeUnknownOrdersReadOnly({
      attempt: 2,
      expectedAccountFingerprint: kisR3.accountFingerprint(),
      isStillValid: () => true,
    });
    assert.equal(r3Attempt2.querySucceeded, true);
    assert.equal(r3Attempt2.allUniqueTerminal, false);
    for (const contendId of [r3OrderAId, r3OrderBId]) {
      const ordAfter2 = store1.findPaperOrder(contendId)!;
      assert.equal(ordAfter2.unknownObservation?.observedStatusHint, 'ambiguous');
      assert.equal(ordAfter2.unknownObservation?.observedBrokerId, undefined);
      assert.equal(ordAfter2.unknownObservation?.firstUniqueExecution, undefined);
    }
    const autoExecCountRow = rawDb
      .prepare('SELECT COUNT(*) AS cnt FROM broker_executions WHERE request_id IN (?, ?)')
      .get(r3OrderAId, r3OrderBId) as { cnt: number };
    assert.equal(autoExecCountRow.cnt, 0, '자동 관측은 broker_executions에 0건도 쓰면 안 된다');

    // +50s (09:30:50 KST = 2026-12-23T00:30:50.000Z): 운영자가 A를 #0000008801로 수동 복구 확정 -> observed_at은 +5s가 아닌 +50s!
    t.mock.timers.tick(25_000);
    const r3Plus50Iso = new Date().toISOString();
    assert.notEqual(r3Plus50Iso, r3Plus5Iso);
    const r3Inspect = await paperR3.inspectRecovery(r3OrderAId);
    await paperR3.confirmRecovery({
      id: r3OrderAId,
      evidenceId: r3Inspect.evidenceId,
      brokerId: '0000008801',
      organization: '91252',
      confirmed: true,
    });
    const r3ExecRow = rawDb
      .prepare('SELECT observed_at, cum_filled_qty FROM broker_executions WHERE request_id = ?')
      .get(r3OrderAId) as { observed_at: string; cum_filled_qty: number };
    assert.equal(r3ExecRow.cum_filled_qty, 1);
    assert.equal(
      r3ExecRow.observed_at,
      r3Plus50Iso,
      '경합으로 모호했던 주문을 수동 확정한 경우 +5s가 아니라 수동 조회·확정 시각(+50s)이 기록되어야 한다',
    );
    assert.equal(store1.findPaperOrder(r3OrderBId)?.status, 'unknown');
    rawDb.prepare('DELETE FROM paper_orders').run();

    // -------------------------------------------------------------------------
    // [3] Panelist A / R2 Minor 1:
    //     2개 독립 SQLite 연결(store1, store2)에서 장전 자동 무장(requirePreOpenWindow:true)이
    //     1차 초기 대조(paper.refresh) 및 post-refresh 검사(service.ts:6076)까지 모두 통과한 뒤,
    //     최종 DB 저장 트랜잭션(setAutopilotArmedStateInTx / forbidClearHaltIfHalted) 진입 직전에
    //     2번째 연결(store2)이 reconcile_failed 정지를 주입했을 때 409 AUTOPILOT_HALTED로 덮어쓰기를 원자 차단!
    // -------------------------------------------------------------------------
    t.mock.timers.setTime(new Date('2026-12-24T08:40:00.000+09:00').getTime());
    store1.setAutopilotArmedState(false, null, { clearHalt: true });
    store1.updateAutopilotPolicy(store1.autopilotConfig().revision, {
      useStudioCandidates: true,
    });

    const lateConn2HaltIso = '2026-12-23T23:40:04.000Z';
    let injectedBeforeFinalTx = false;
    let finalArmedTxEntered = 0;
    let finalArmedTxRejectedByHalt = false;

    const origSetArmed = store1.setAutopilotArmedState.bind(store1);
    store1.setAutopilotArmedState = ((armed, armedAt, extra) => {
      if (armed && extra?.forbidClearHaltIfHalted) {
        finalArmedTxEntered += 1;
      }
      try {
        return origSetArmed(armed, armedAt, extra);
      } catch (err) {
        if (err instanceof AutopilotHaltedConflictError) {
          finalArmedTxRejectedByHalt = true;
        }
        throw err;
      }
    }) as typeof store1.setAutopilotArmedState;

    const kisConn1 = new KisClient(
      TEST_CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/oauth2/tokenP')) {
          return Response.json({ access_token: 'tok-2conn', expires_in: 86_400 });
        }
        if (u.includes('/inquire-balance')) {
          return Response.json(buildBalanceJson());
        }
        if (u.includes('/inquire-daily-ccld')) {
          return Response.json({ rt_cd: '0', output1: [] });
        }
        throw new Error(`unexpected ${u}`);
      },
      0,
      undefined,
      () => Date.now(),
    );

    const bundle2Conn = makeAutopilotBundle({
      store: store1,
      kis: kisConn1,
      readPromotedStudioCandidates: () => {
        // 이 콜백(service.ts:6155)은 초기 paper.refresh(true) 및 post-refresh latestCfg.halted 검사(6076)를
        // 이미 통과한 뒤 최종 setAutopilotArmedState(6282) 직전 구간에서 실행된다!
        assert.equal(
          store2.autopilotConfig().halted,
          false,
          '주입 직전까지는 초기 대조 및 중간 정지 검사를 정상 통과한 비정지 상태여야 한다',
        );
        store2.setAutopilotHaltedState(true, 'reconcile_failed', {
          haltedAt: lateConn2HaltIso,
          haltedAccount: kisConn1.accountFingerprint(),
        });
        injectedBeforeFinalTx = true;
        return [];
      },
    });

    await assert.rejects(
      bundle2Conn.autopilot.arm({ requirePreOpenWindow: true }),
      (err: unknown) => {
        assert.ok(err instanceof AutopilotHttpError);
        assert.equal(err.status, 409);
        assert.equal(err.reasonCode, 'AUTOPILOT_HALTED');
        return true;
      },
    );

    assert.equal(injectedBeforeFinalTx, true, '2번째 SQLite 연결 정지 주입이 실행되어야 한다');
    assert.equal(
      finalArmedTxEntered,
      1,
      '중간 검사가 아니라 최종 setAutopilotArmedStateInTx(forbidClearHaltIfHalted:true)까지 실제로 도달해 검증되어야 한다',
    );
    assert.equal(
      finalArmedTxRejectedByHalt,
      true,
      '최종 쓰기 트랜잭션 내부에서 AutopilotHaltedConflictError로 원자 거부되어야 한다',
    );

    const persistedViaConn2 = store2.autopilotConfig();
    assert.equal(persistedViaConn2.armed, false);
    assert.equal(persistedViaConn2.halted, true);
    assert.equal(persistedViaConn2.haltReason, 'reconcile_failed');
    assert.equal(persistedViaConn2.haltedAt, lateConn2HaltIso);
    assert.equal(bundle2Conn.autopilot.snapshot().phase, 'halted');
    assert.equal(bundle2Conn.autopilot.snapshot().haltReason, 'reconcile_failed');
    assert.equal(bundle2Conn.autopilot.snapshot().haltedSince, lateConn2HaltIso);

    bundle2Conn.closeBundle();
    rawDb.close();
    store2.close();
    store1.close();
  } finally {
    console.error = origError;
    rmSync(root, { recursive: true, force: true });
  }
});
