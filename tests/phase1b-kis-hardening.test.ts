import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccountLeaseConflictError, AccountLeaseManager } from '../server/account-lease.ts';
import { formatKisOrderBlockDetail } from '../server/http.ts';
import {
  ALLOWED_KIS_AUTH_ERROR_CODES,
  DEFAULT_P0_RESERVED_SLOTS,
  DEFAULT_P1_RESERVED_SLOTS,
  DEFAULT_P2_MAX_SLOTS,
  DEFAULT_P3_MAX_SLOTS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  IDEMPOTENT_READ_ENDPOINTS,
  KisClient,
  KisFailure,
  KisNotSent,
  KisRejected,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  MAX_TOTAL_READ_ATTEMPTS,
  MAX_TOTAL_READ_HTTP_TRANSMISSIONS,
  UNKNOWN_AUTH_ERROR_CODE,
  readLimitedText,
} from '../server/kis.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  PaperLocalRejectedError,
  type PaperApproval,
} from '../server/paper.ts';
import { redactSensitive, redactSensitiveValue, sliceCodePointSafe } from '../server/redact.ts';
import { Store } from '../server/store.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';

const CREDS = {
  key: 'fixture-app-key',
  secret: 'fixture-app-secret',
  account: '50123456',
  product: '01',
};

const EMPTY_BALANCE = {
  rt_cd: '0',
  output1: [],
  output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
};

const SAMPLE_QUOTE = {
  rt_cd: '0',
  output: {
    stck_prpr: '70000',
    prdy_ctrt: '1.0',
    stck_mxpr: '91000',
    stck_llam: '49000',
    aspr_unit: '100',
    temp_stop_yn: 'N',
    sltr_yn: 'N',
    stck_shrn_iscd: '005930',
  },
};

const SAMPLE_BARS = {
  rt_cd: '0',
  output2: [
    { stck_bsop_date: '20261127', stck_clpr: '70000' },
    { stck_bsop_date: '20261130', stck_clpr: '71000' },
  ],
};

test('1B-1A (a): P3 30건 이상 포화 + P2 대기 중에도 P0·P1 예약 슬롯이 즉시 배정되고 P0 > P1 > P2 > P3 순으로 실행된다', async () => {
  let releaseFirstInFlight!: () => void;
  const firstInFlightGate = new Promise<void>((resolve) => {
    releaseFirstInFlight = resolve;
  });
  let firstBlocked = false;
  const executionOrder: string[] = [];

  const client = new KisClient(
    CREDS,
    async (url, init) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-valid', expires_in: 86_400 });
      }
      const trId = new Headers(init?.headers).get('tr_id') ?? '';
      if (u.includes('inquire-daily-itemchartprice')) {
        const code = new URL(u).searchParams.get('FID_INPUT_ISCD') ?? '';
        executionOrder.push(`P3:${code}`);
        if (!firstBlocked) {
          firstBlocked = true;
          await firstInFlightGate;
        }
        return Response.json(SAMPLE_BARS);
      }
      if (u.includes('inquire-price')) {
        const code = new URL(u).searchParams.get('FID_INPUT_ISCD') ?? '';
        executionOrder.push(`P2:${code}`);
        return Response.json({
          rt_cd: '0',
          output: { ...SAMPLE_QUOTE.output, stck_shrn_iscd: code },
        });
      }
      if (u.includes('inquire-psbl-order')) {
        executionOrder.push('P1:buyingPower');
        return Response.json({
          rt_cd: '0',
          output: { nrcvb_buy_qty: '10', nrcvb_buy_amt: '700000', ord_psbl_cash: '700000' },
        });
      }
      if (u.includes('order-cash')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { PDNO?: string };
        executionOrder.push(`${trId === 'VTTC0011U' ? 'P0:protectiveSell' : 'P1:submit'}:${body.PDNO}`);
        return Response.json({ rt_cd: '0', output: { ODNO: '101', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      if (u.includes('order-rvsecncl')) {
        executionOrder.push('P0:cancelAll');
        return Response.json({ rt_cd: '0', output: { ODNO: '102', KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      return Response.json(EMPTY_BALANCE);
    },
    0,
  );

  // 토큰 사전 발급
  await client.balance();
  executionOrder.length = 0;

  // P3 35건 동시 유입 -> 30건 수용(1건 비행 중 + 29건 대기), 5건 KisNotSent('rate-limit') 거절
  const p3SettledPromise = Promise.allSettled(
    Array.from({ length: 35 }, (_, idx) =>
      client.bars(String(100000 + idx).slice(0, 6), { fresh: true }),
    ),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(executionOrder[0], 'P3:100000');

  // P3가 30/30 포화된 상태에서 P2, P1, P0를 역순(P2 -> P1 -> P0)으로 등록
  const p2Req = client.quote('005930', true);
  const p1BuyPower = client.buyingPower('005930', 70_000);
  const p1Submit = client.submit({
    requestId: randomUUID(),
    code: '005930',
    side: 'buy',
    qty: 1,
    price: 70_000,
  });
  const p0Cancel = client.cancelAll('100', '00950', () => {});
  const p0ProtectiveSell = client.submit(
    {
      requestId: randomUUID(),
      code: '000660',
      side: 'sell',
      qty: 1,
      price: 0,
      orderType: 'market',
    },
    undefined,
    { priority: 'P0' },
  );

  await new Promise((resolve) => setImmediate(resolve));
  const snap = client.queueSnapshot();
  assert.equal(snap.occupied.P3, DEFAULT_P3_MAX_SLOTS);
  assert.equal(snap.occupied.P2, 1);
  assert.equal(snap.occupied.P1, 2);
  assert.equal(snap.occupied.P0, 2);

  releaseFirstInFlight();
  const [p3Settled] = await Promise.all([
    p3SettledPromise,
    p2Req,
    p1BuyPower,
    p1Submit,
    p0Cancel,
    p0ProtectiveSell,
  ]);

  const p3Rejected = p3Settled.filter((r) => r.status === 'rejected');
  assert.equal(p3Rejected.length, 5);
  for (const rej of p3Rejected) {
    assert.ok(rej.reason instanceof KisNotSent);
    assert.equal(rej.reason.kind, 'rate-limit');
  }

  // 첫 비행 중 요청(P3:100000) 직후 P0 2건 -> P1 2건 -> P2 1건이 나머지 P3 29건보다 먼저 실행되어야 함
  assert.deepEqual(executionOrder.slice(0, 6), [
    'P3:100000',
    'P0:cancelAll',
    'P0:protectiveSell:000660',
    'P1:buyingPower',
    'P1:submit:005930',
    'P2:005930',
  ]);
  assert.deepEqual(client.queueSnapshot().occupied, { P0: 0, P1: 0, P2: 0, P3: 0 });
});

test('1B-1A (a-paper): PaperBroker 자율 운용 보호매도(protective_exit)는 KIS 큐에서 P0 최우선 레인으로 전송된다', async (t) => {
  const tradeIso = '2026-12-03';
  const nowMs = Date.parse(`${tradeIso}T10:15:00+09:00`);
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });

  const store = new Store(':memory:');
  try {
    const submitPriorities: Array<string | undefined> = [];
    const kis = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [
              {
                pdno: '005930',
                prdt_name: '삼성전자',
                hldg_qty: '2',
                ord_psbl_qty: '2',
                pchs_avg_pric: '71000',
                prpr: '69000',
              },
            ],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10138000' }],
          });
        }
        if (u.includes('inquire-daily-ccld')) return Response.json({ rt_cd: '0', output1: [] });
        if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
        if (u.includes('order-cash')) {
          return Response.json({ rt_cd: '0', output: { ODNO: '501', KRX_FWDG_ORD_ORGNO: '00950' } });
        }
        return Response.json(EMPTY_BALANCE);
      },
      0,
      undefined,
      () => nowMs,
    );

    const origSubmit = kis.submit.bind(kis);
    t.mock.method(kis, 'submit', (input: Parameters<KisClient['submit']>[0], beforeSend?: Parameters<KisClient['submit']>[1], options?: Parameters<KisClient['submit']>[2]) => {
      submitPriorities.push(options?.priority ?? 'default-P1');
      return origSubmit(input, beforeSend, options);
    });

    const account = kis.accountFingerprint();
    const initialCfg = store.autopilotConfig();
    const cfg = store.updateAutopilotPolicy(initialCfg.revision, {
      ...DEFAULT_PAPER_AUTOPILOT_POLICY,
      executionMode: 'live_paper',
    });

    const paper = new PaperBroker(store, kis);
    const submitted = await paper.submit(
      {
        requestId: randomUUID(),
        code: '005930',
        side: 'sell',
        qty: 1,
        price: 0,
        orderType: 'market',
      },
      () => {},
      undefined,
      undefined,
      {
        capability: AUTOPILOT_SUBMIT_CAPABILITY,
        account,
        day: tradeIso,
        signalKey: `prot:${tradeIso}:005930:1`,
        intent: 'protective_exit',
        assetKind: 'stock',
        policy: cfg.policy,
        expectedPolicyRevision: cfg.revision,
        managedSellCap: 2,
      },
    );

    assert.equal(submitted.status, 'accepted');
    assert.deepEqual(submitPriorities, ['P0']);
  } finally {
    store.close();
  }
});

test('1B-1A (b): 하위 레인(P2/P3)은 자체 상한 초과 시 즉시 KisNotSent(rate-limit)로 거절되며 P0·P1 예약 슬롯을 절대 소비할 수 없다', async () => {
  let releaseHold!: () => void;
  const holdGate = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let holdEnabled = false;
  const strictClient = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
      if (holdEnabled) await holdGate;
      if (u.includes('inquire-daily-itemchartprice')) return Response.json(SAMPLE_BARS);
      if (u.includes('order-rvsecncl')) {
        return Response.json({ rt_cd: '0', output: { ODNO: '7', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      const reqCode = new URL(u).searchParams.get('FID_INPUT_ISCD') ?? '005930';
      return Response.json({ rt_cd: '0', output: { ...SAMPLE_QUOTE.output, stck_shrn_iscd: reqCode } });
    },
    0,
  );
  await strictClient.quote('005930', true);
  holdEnabled = true;

  const p2Batch = Array.from({ length: DEFAULT_P2_MAX_SLOTS }, (_, i) =>
    strictClient.quote(String(200000 + i).slice(0, 6), true),
  );
  const p3Batch = Array.from({ length: DEFAULT_P3_MAX_SLOTS }, (_, i) =>
    strictClient.bars(String(300000 + i).slice(0, 6), { fresh: true }),
  );
  await new Promise((resolve) => setImmediate(resolve));

  // P2와 P3가 모두 상한(30/30)에 도달했을 때 추가 P2/P3는 즉시 KisNotSent('rate-limit')이고 P0/P1 점유는 0이어야 함
  await assert.rejects(
    strictClient.quote('999991', true),
    (err: unknown) => err instanceof KisNotSent && err.kind === 'rate-limit',
  );
  await assert.rejects(
    strictClient.bars('999992', { fresh: true }),
    (err: unknown) => err instanceof KisNotSent && err.kind === 'rate-limit',
  );

  const snap = strictClient.queueSnapshot();
  assert.equal(snap.occupied.P0, 0);
  assert.equal(snap.occupied.P1, 0);
  assert.equal(snap.capacity.P0, DEFAULT_P0_RESERVED_SLOTS);
  assert.equal(snap.capacity.P1, DEFAULT_P1_RESERVED_SLOTS);

  // P0 예약 슬롯은 여전히 여유가 있으므로 즉시 수용됨
  const p0Promise = strictClient.cancelAll('1', '1', () => {});
  assert.equal(strictClient.queueSnapshot().occupied.P0, 1);

  releaseHold();
  await Promise.all([...p2Batch, ...p3Batch, p0Promise]);
  assert.deepEqual(strictClient.queueSnapshot().occupied, { P0: 0, P1: 0, P2: 0, P3: 0 });
});

test('1B-1A (c): 큐 대기 중 AbortSignal 타임아웃·취소 시 대기열에서 즉시 제거되고 슬롯 누수가 0건이다', async () => {
  let releaseBlocker!: () => void;
  const blocker = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });
  let blockTransport = false;
  let dispatchedAfterBlocker = 0;

  const client = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
      if (blockTransport) {
        blockTransport = false;
        await blocker;
      } else {
        dispatchedAfterBlocker += 1;
      }
      if (u.includes('order-rvsecncl')) {
        return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('order-cash')) {
        return Response.json({ rt_cd: '0', output: { ODNO: '2', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('inquire-daily-itemchartprice')) return Response.json(SAMPLE_BARS);
      return Response.json(SAMPLE_QUOTE);
    },
    0,
    undefined,
    Date.now,
    { laneCapacities: { P0: 2, P1: 2, P2: 2, P3: 2 } },
  );

  await client.quote('005930', true);
  dispatchedAfterBlocker = 0;
  blockTransport = true;

  // 첫 요청이 transport에 진입해 큐를 붙잡음
  const inFlight = client.quote('005930', true);
  await new Promise((resolve) => setImmediate(resolve));

  const c0 = new AbortController();
  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();

  const p0 = client.cancelAll('1', '1', () => {}, { signal: c0.signal });
  const p1 = client.submit(
    { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
    undefined,
    { signal: c1.signal },
  );
  const p2 = client.quote('000660', true, c2.signal);
  const p3 = client.bars('035420', { fresh: true, signal: c3.signal });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(client.queueSnapshot().occupied, { P0: 1, P1: 1, P2: 2, P3: 1 });

  // 대기 중 전 레인 요청 취소 -> blocker 해제 이전에도 대기 슬롯이 즉시 반환되어야 함
  c0.abort(new DOMException('p0 cancelled', 'AbortError'));
  c1.abort(new DOMException('p1 cancelled', 'AbortError'));
  c2.abort(new DOMException('p2 cancelled', 'AbortError'));
  c3.abort(new DOMException('p3 cancelled', 'AbortError'));

  await Promise.all([
    assert.rejects(p0, /p0 cancelled/),
    assert.rejects(p1, /p1 cancelled/),
    assert.rejects(p2, /p2 cancelled/),
    assert.rejects(p3, /p3 cancelled/),
  ]);

  assert.deepEqual(client.queueSnapshot().occupied, { P0: 0, P1: 0, P2: 1, P3: 0 });
  assert.deepEqual(client.queueSnapshot().queued, { P0: 0, P1: 0, P2: 0, P3: 0 });

  releaseBlocker();
  await inFlight;
  assert.equal(dispatchedAfterBlocker, 0, '취소된 대기 요청은 네트워크로 절대 전송되면 안 됩니다');
  assert.deepEqual(client.queueSnapshot().occupied, { P0: 0, P1: 0, P2: 0, P3: 0 });
});

test('1B-1A (d): P0/P1 연속 유입 중에도 P3가 무기한 굶주리지 않고 건너뜀·시간 aging으로 승격 실행된다', async () => {
  let monoNow = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let gated = true;
  const order: string[] = [];

  const client = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
      if (gated) {
        gated = false;
        await firstGate;
      }
      if (u.includes('order-rvsecncl')) {
        order.push('P0');
        return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('order-cash')) {
        order.push('P1');
        return Response.json({ rt_cd: '0', output: { ODNO: '2', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('inquire-daily-itemchartprice')) {
        order.push('P3');
        return Response.json(SAMPLE_BARS);
      }
      order.push('INIT');
      return Response.json(SAMPLE_QUOTE);
    },
    0,
    undefined,
    Date.now,
    {
      monotonicNow: () => monoNow,
      starvationSkipLimit: 3,
      maxConsecutiveP0Burst: 3,
      starvationAgingMs: 5_000,
    },
  );

  // 초기 토큰 캐시 확보
  gated = false;
  await client.quote('005930', true);
  order.length = 0;
  gated = true;

  const holder = client.quote('005930', true);
  await new Promise((resolve) => setImmediate(resolve));

  // P3 1건이 대기하는 동안 P0 4건 + P1 4건이 연속 대기열에 유입됨
  const p3Task = client.bars('005930', { fresh: true });
  const p0Tasks = Array.from({ length: 4 }, (_, i) => client.cancelAll(String(i + 1), '1', () => {}));
  const p1Tasks = Array.from({ length: 4 }, () =>
    client.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 }),
  );
  await new Promise((resolve) => setImmediate(resolve));

  releaseFirst();
  await Promise.all([holder, p3Task, ...p0Tasks, ...p1Tasks]);

  const p3Idx = order.indexOf('P3');
  const lastP1Idx = order.lastIndexOf('P1');
  assert.ok(p3Idx > 0, 'P3가 실행되어야 합니다');
  assert.ok(
    p3Idx < lastP1Idx,
    `P3(index=${p3Idx})는 모든 P0/P1이 끝날 때까지 굶주리지 않고 중간에 승격 실행되어야 합니다(실제 순서: ${order.join(',')})`,
  );
  // 단, holder('INIT') 직후 최초 긴급 P0 burst(3건)는 지연 없이 가장 먼저 처리됨
  assert.deepEqual(order.slice(0, 4), ['INIT', 'P0', 'P0', 'P0']);
});

test('1B-1A (e): 하위 레인 포화(30/30) + 토큰 만료 동시 발생 시 전용 /oauth2/tokenP 경로로 P0가 데드락 없이 완료된다', async (t) => {
  let clockMs = Date.parse('2026-12-03T10:00:00+09:00');
  let monoMs = 1_000;
  t.mock.timers.enable({ apis: ['Date'], now: clockMs });
  let releaseInFlightP3!: () => void;
  const inFlightP3Gate = new Promise<void>((resolve) => {
    releaseInFlightP3 = resolve;
  });
  let blockFirstP3 = false;
  let tokenCount = 0;
  const trace: string[] = [];

  const client = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) {
        tokenCount += 1;
        trace.push(`AUTH:${tokenCount}`);
        return Response.json({ access_token: `tok-${tokenCount}`, expires_in: 120 });
      }
      if (u.includes('inquire-daily-itemchartprice')) {
        const code = new URL(u).searchParams.get('FID_INPUT_ISCD') ?? '';
        trace.push(`P3:${code}`);
        if (blockFirstP3) {
          blockFirstP3 = false;
          await inFlightP3Gate;
        }
        return Response.json(SAMPLE_BARS);
      }
      if (u.includes('order-rvsecncl')) {
        trace.push('P0:cancelAll');
        return Response.json({ rt_cd: '0', output: { ODNO: '99', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      return Response.json(SAMPLE_QUOTE);
    },
    0,
    undefined,
    () => clockMs,
    { monotonicNow: () => monoMs },
  );

  // 1) 초기 토큰 발급(유효기간 60초)
  await client.quote('005930', true);
  assert.equal(tokenCount, 1);
  trace.length = 0;

  // 2) P3 30건으로 P3 레인 완전 포화(1건 in-flight 대기 + 29건 큐 대기)
  blockFirstP3 = true;
  const p3All = Array.from({ length: DEFAULT_P3_MAX_SLOTS }, (_, i) =>
    client.bars(String(400000 + i).slice(0, 6), { fresh: true }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.queueSnapshot().occupied.P3, DEFAULT_P3_MAX_SLOTS);

  // 3) 단조 시각 61초 경과로 토큰 만료 유발 후 P0 긴급 취소 요청 진입
  clockMs += 61_000;
  monoMs += 61_000;
  t.mock.timers.tick(61_000);
  const p0Urgent = client.cancelAll('88', '1', () => {});
  await new Promise((resolve) => setImmediate(resolve));

  // 4) 첫 P3가 완료되자마자 전용 AUTH(/oauth2/tokenP) -> P0 순서로 나머지 29개 P3보다 먼저 무데드락 완결!
  releaseInFlightP3();
  await p0Urgent;
  await Promise.all(p3All);

  assert.equal(tokenCount, 2);
  assert.deepEqual(trace.slice(0, 3), ['P3:400000', 'AUTH:2', 'P0:cancelAll']);
});

test('#340-1: 응답 스트림 바이트 상한(readLimitedText) 및 redactSensitive 선행 마스킹·절단·재마스킹과 UTF-8 다바이트 경계 안전 검증', async () => {
  // 1) 스트림 바이트 상한 초과 시 추가 pull 중단 + 한글(3바이트)·이모지(4바이트) 경계 절단 시 U+FFFD/깨진 서로게이트 0건
  let pulls = 0;
  const utf8Chunk = new TextEncoder().encode(`오류안내📈가나다라마바사${'X'.repeat(512)}`);
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(utf8Chunk);
      if (pulls >= 50) controller.close();
    },
  });
  // '오류안내'(12B) + '📈'(4B: 12..16) + '가'(3B: 16..19): 14바이트 및 17바이트 경계 절단 검증
  const cutAtEmojiMid = await readLimitedText(new Response(hugeStream), 14);
  assert.equal(cutAtEmojiMid.truncated, true);
  assert.equal(cutAtEmojiMid.text, '오류안내');
  assert.equal(cutAtEmojiMid.text.includes('\uFFFD'), false);
  assert.ok(pulls <= 2, `바이트 캡 도달 즉시 스트림 읽기를 취소해야 합니다(pulls=${pulls})`);

  const cutAtHangulMid = await readLimitedText(new Response(utf8Chunk), 17);
  assert.equal(cutAtHangulMid.truncated, true);
  assert.equal(cutAtHangulMid.text, '오류안내📈');
  assert.equal(cutAtHangulMid.text.includes('\uFFFD'), false);

  // sliceCodePointSafe가 서로게이트 쌍('📈' = length 2) 중간(index 1)에서 쪼개지 않음을 검증
  assert.equal(sliceCodePointSafe('📈가', 1), '');
  assert.equal(sliceCodePointSafe('📈가', 2), '📈');

  // 2) 200 OK 응답이 maxResponseBytes를 초과하면 불완전 JSON 수용 없이 contract 오류로 Fail-Closed
  const overOkClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
      return new Response(`{"rt_cd":"0","pad":"${'A'.repeat(500)}"}`, { status: 200 });
    },
    0,
    undefined,
    Date.now,
    { maxResponseBytes: 128 },
  );
  await assert.rejects(
    overOkClient.quote('005930', true),
    (err: unknown) => err instanceof KisFailure && err.kind === 'contract' && /크기를 초과/.test(err.message),
  );

  // 3) 비밀값(extraSecret, JSON KV, 닫히지 않은 JSON KV, Bearer)이 maxLength 절단 경계에 걸려도 평문 조각 0건
  const secretToken = 'MY_SUPER_SECRET_BOUNDARY_VALUE';
  const boundaryCases = [
    `${'P'.repeat(40)}${secretToken}${'S'.repeat(200)}`,
    `${'P'.repeat(35)}"appsecret":"${secretToken}"${'S'.repeat(200)}`,
    `${'P'.repeat(35)}"appsecret":"${secretToken}${'S'.repeat(2_000)}`,
    `${'P'.repeat(38)}Bearer ${secretToken}${'S'.repeat(200)}`,
  ];
  for (const raw of boundaryCases) {
    const masked = redactSensitive(raw, [secretToken], {}, 48);
    assert.equal(masked.includes('MY_'), false, `비밀값 접두 조각이 남으면 안 됩니다: ${masked}`);
    assert.equal(masked.includes('SECRET'), false, `비밀값 본문이 남으면 안 됩니다: ${masked}`);
  }

  // 4) 악성 반열림 HTML('<a'.repeat(40_000)) 입력에서도 ReDoS 지연 없이 50ms 이내 완료
  const startMs = performance.now();
  const htmlBombClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
      return new Response(`${'<div attr='.repeat(20_000)} appsecret=${CREDS.secret}`, { status: 502 });
    },
    0,
  );
  await assert.rejects(htmlBombClient.quote('005930', true), KisFailure);
  const elapsedMs = performance.now() - startMs;
  assert.ok(elapsedMs < 200, `거대 반열림 HTML 정화가 선형 시간 내에 끝나야 합니다(${elapsedMs.toFixed(1)}ms)`);
});

test('#340-2 & #340-5: 구조화 사전 마스킹은 이스케이프 따옴표 입력에서도 단일행 JSON 파싱을 보장하고 인증 경로 실패는 detail을 노출하지 않는다', async () => {
  const logs: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '));

  try {
    const trickySecret = 'sec"ret\\tok';
    const client = new KisClient(
      { ...CREDS, secret: trickySecret },
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) {
          return Response.json({ access_token: 'tok-ok', expires_in: 86_400 });
        }
        return Response.json(
          {
            rt_cd: '1',
            msg_cd: 'OPSQ9999',
            msg1: `오류 상세 appkey="quoted\\"val" raw=${trickySecret} appsecret:\\"escaped\\" end`,
          },
          { status: 500 },
        );
      },
      0,
    );

    await assert.rejects(client.quote('005930', true), KisFailure);
    assert.ok(logs.length >= 1);
    for (const line of logs) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.equal(parsed.event, 'kis_api_error');
      assert.equal(line.includes(trickySecret), false);
      assert.equal(line.includes('quoted'), false);
      assert.equal(line.includes('escaped'), false);
    }

    // /oauth2/tokenP 및 /oauth2/Approval 실패 시 KisFailure.detail 비노출 직접 검증
    const tokenFailClient = new KisClient(
      CREDS,
      async () => Response.json({ error_code: 'EGW00103', error_description: '민감 인증 원문' }, { status: 403 }),
      0,
    );
    await assert.rejects(tokenFailClient.balance(), (err: unknown) => {
      assert.ok(err instanceof KisFailure);
      assert.equal(err.endpoint, '/oauth2/tokenP');
      assert.equal(err.detail, undefined);
      return true;
    });
    await assert.rejects(tokenFailClient.issueApprovalKey(), (err: unknown) => {
      assert.ok(err instanceof KisFailure);
      assert.equal(err.endpoint, '/oauth2/Approval');
      assert.equal(err.detail, undefined);
      return true;
    });
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
});

test('#340-3: EGW00201 dynamicCooldownMs는 연속 발생 시 단계 증가·상한 캡되고 성공 시 점진 감쇠되며 단조 시계 TTL로 자동 만료된다', async (t) => {
  let monoNow = 1_000;
  let wallNow = Date.parse('2026-12-03T10:00:00+09:00');
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (cb: () => void, delay: number) => {
    monoNow += Math.max(0, delay);
    queueMicrotask(cb);
    return origSetTimeout(() => {}, 0);
  });

  let shouldRateLimit = true;
  const client = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
      if (shouldRateLimit) {
        return Response.json({ rt_cd: '1', msg_cd: 'EGW00201', msg1: '초당 거래건수 초과' }, { status: 200 });
      }
      return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
    },
    1100,
    undefined,
    () => wallNow,
    {
      monotonicNow: () => monoNow,
      rateLimitCooldownTtlMs: 15_000,
    },
  );

  const sendPost = () =>
    client.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 });

  // 연속 3회 EGW00201: 1100 -> 2200 -> 2500(상한 캡)
  await assert.rejects(sendPost(), KisFailure);
  assert.equal(client.currentDynamicCooldownMs(), DEFAULT_RATE_LIMIT_COOLDOWN_MS);
  await assert.rejects(sendPost(), KisFailure);
  assert.equal(client.currentDynamicCooldownMs(), DEFAULT_RATE_LIMIT_COOLDOWN_MS * 2);
  await assert.rejects(sendPost(), KisFailure);
  assert.equal(client.currentDynamicCooldownMs(), MAX_RATE_LIMIT_COOLDOWN_MS);

  // 벽시계(Date.now)만 60초 점프해도 단조 시계가 경과하지 않았으면 조기 만료되지 않음
  wallNow += 60_000;
  assert.equal(client.currentDynamicCooldownMs(), MAX_RATE_LIMIT_COOLDOWN_MS);

  // 성공 응답 시 즉시 0 리셋 금지 -> 절반씩 점진 감쇠 (2500 -> 1250 -> 625 -> 312 -> 0)
  shouldRateLimit = false;
  await sendPost();
  assert.equal(client.currentDynamicCooldownMs(), 1250);
  await sendPost();
  assert.equal(client.currentDynamicCooldownMs(), 625);
  await sendPost();
  assert.equal(client.currentDynamicCooldownMs(), 312);
  await sendPost();
  assert.equal(client.currentDynamicCooldownMs(), 0);

  // 다시 EGW00201 발생 후 요청 없이 단조 시계가 TTL(15,000ms) 경과하면 자동 만료(0)
  shouldRateLimit = true;
  await assert.rejects(sendPost(), KisFailure);
  assert.equal(client.currentDynamicCooldownMs(), DEFAULT_RATE_LIMIT_COOLDOWN_MS);
  monoNow += 14_999;
  assert.equal(client.currentDynamicCooldownMs(), DEFAULT_RATE_LIMIT_COOLDOWN_MS);
  monoNow += 1;
  assert.equal(client.currentDynamicCooldownMs(), 0);
});

test('#340-4: PaperBroker 로컬 사전 차단 표 기반 검증(KIS 주문 호출 0회 + PaperLocalRejectedError) 및 송신 후 예외 전송 여부 미확인 회귀 검증', async (t) => {
  const tradeIso = '2026-12-03';
  const nowMs = Date.parse(`${tradeIso}T10:15:00+09:00`);
  t.mock.timers.enable({ apis: ['Date'], now: nowMs });

  interface CaseSpec {
    name: string;
    setup: (ctx: {
      store: Store;
      mock: {
        cash: number;
        totalEquity: number;
        positions: Array<Record<string, string>>;
        brokerOrders: Array<Record<string, string>>;
        quote: Record<string, string>;
        buyingPowerQty: number;
        buyingPowerCash: number;
      };
      accountFp: string;
    }) => {
      approval?: PaperApproval;
      request: Parameters<PaperBroker['submit']>[0];
    };
    expectedMatch: RegExp;
  }

  const cases: CaseSpec[] = [
    {
      name: '시장가 1회 승인 없음',
      setup: () => ({
        request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 0, orderType: 'market' },
      }),
      expectedMatch: /시장가 1회 승인이 없습니다/,
    },
    {
      name: '조건부 1회 승인 범위 불일치',
      setup: () => ({
        approval: { date: tradeIso, requestId: randomUUID(), code: '005930', maxQty: 1, maxAmount: 100_000 },
        request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
      }),
      expectedMatch: /조건부 1회 승인 범위와 주문이 다릅니다/,
    },
    {
      name: '응답 불명 주문 존재 차단',
      setup: ({ store }) => {
        store.savePaper({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
          createdAt: new Date(nowMs - 1_000).toISOString(),
          tradeDate: '20261203',
          status: 'unknown',
          filled: 0,
          remaining: 1,
          message: '불명',
        });
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /응답 불명 주문이 있습니다/,
    },
    {
      name: '전역 신규 주문 정지(risk.halted)',
      setup: ({ store }) => {
        store.update((s) => {
          s.risk.halted = true;
        });
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /신규 주문 정지 상태입니다/,
    },
    {
      name: '수량 계약 손상 브로커 주문 감지 차단',
      setup: ({ mock }) => {
        mock.brokerOrders.push({
          odno: '10',
          ord_dt: '20261203',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '02',
          ord_qty: '2',
          ord_unpr: '70000',
          tot_ccld_qty: '2',
          rmn_qty: '1', // 체결 2 + 잔량 1 > 주문 2 모순
          cncl_yn: 'N',
          ord_gno_brno: '00950',
        });
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /수량 계약이 손상된 미확정 브로커 주문/,
    },
    {
      name: '거래정지 종목 차단',
      setup: ({ mock }) => {
        mock.quote.temp_stop_yn = 'Y';
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /거래정지 종목은 주문할 수 없습니다/,
    },
    {
      name: '지정가 상·하한가 제한 이탈',
      setup: () => ({
        request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 99_000 },
      }),
      expectedMatch: /지정가가 KIS 가격 제한 범위를 벗어났습니다/,
    },
    {
      name: '1회 주문 한도 초과',
      setup: ({ store }) => {
        store.update((s) => {
          s.risk.maxOrder = 50_000;
        });
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /1회 주문 한도를 초과했습니다/,
    },
    {
      name: '종목별 투자 한도 초과',
      setup: ({ store }) => {
        store.update((s) => {
          s.risk.maxOrder = 500_000;
          s.risk.maxPosition = 50_000;
        });
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /종목별 투자 한도를 초과했습니다/,
    },
    {
      name: '미수 없는 매수 가능 수량·현금 부족',
      setup: ({ mock }) => {
        mock.buyingPowerQty = 0;
        mock.buyingPowerCash = 10_000;
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /미수 없는 매수 가능 수량 또는 현금이 부족합니다/,
    },
    {
      name: '매도 가능 보유 수량 부족',
      setup: () => ({
        request: { requestId: randomUUID(), code: '005930', side: 'sell', qty: 1, price: 70_000 },
      }),
      expectedMatch: /매도 가능 보유 수량이 부족합니다/,
    },
    {
      name: '계좌 일일 손실 한도 래치 차단',
      setup: ({ store, accountFp }) => {
        store.latchAccountLoss({
          account: accountFp,
          day: tradeIso,
          source: 'manual',
          baselineEquity: 10_000_000,
          observedEquity: 9_000_000,
          lossLimit: 500_000,
        });
        return {
          request: { requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 },
        };
      },
      expectedMatch: /손실 한도에 도달했습니다/,
    },
    {
      name: '승인 지정가 불일치(checkApprovedLimit)',
      setup: () => {
        const reqId = randomUUID();
        return {
          approval: { date: tradeIso, requestId: reqId, code: '005930', maxQty: 1, maxAmount: 100_000 },
          request: { requestId: reqId, code: '005930', side: 'buy', qty: 1, price: 70_100 },
        };
      },
      expectedMatch: /승인 지정가 불일치/,
    },
    {
      name: '동일 요청 ID의 주문 내용 불일치',
      setup: ({ store }) => {
        const reqId = randomUUID();
        store.savePaper({
          requestId: reqId,
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
          createdAt: new Date(nowMs - 1_000).toISOString(),
          tradeDate: '20261203',
          status: 'accepted',
          brokerId: '11',
          organization: '00950',
          filled: 0,
          remaining: 1,
          message: '접수',
        });
        return {
          request: { requestId: reqId, code: '005930', side: 'buy', qty: 2, price: 70_000 },
        };
      },
      expectedMatch: /동일 요청 ID의 주문 내용이 다릅니다/,
    },
  ];

  for (const row of cases) {
    const store = new Store(':memory:');
    let orderPostCalls = 0;
    const mock = {
      cash: 10_000_000,
      totalEquity: 10_000_000,
      positions: [] as Array<Record<string, string>>,
      brokerOrders: [] as Array<Record<string, string>>,
      quote: { ...SAMPLE_QUOTE.output },
      buyingPowerQty: 100,
      buyingPowerCash: 10_000_000,
    };
    const kis = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok', expires_in: 86_400 });
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: mock.positions,
            output2: [{ dnca_tot_amt: String(mock.cash), tot_evlu_amt: String(mock.totalEquity) }],
          });
        }
        if (u.includes('inquire-daily-ccld')) {
          return Response.json({ rt_cd: '0', output1: mock.brokerOrders });
        }
        if (u.includes('inquire-price')) {
          return Response.json({ rt_cd: '0', output: mock.quote });
        }
        if (u.includes('inquire-psbl-order')) {
          return Response.json({
            rt_cd: '0',
            output: {
              nrcvb_buy_qty: String(mock.buyingPowerQty),
              nrcvb_buy_amt: String(mock.buyingPowerCash),
              ord_psbl_cash: String(mock.buyingPowerCash),
            },
          });
        }
        if (u.includes('order-cash') || u.includes('order-rvsecncl')) {
          orderPostCalls += 1;
          return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
        }
        return Response.json(EMPTY_BALANCE);
      },
      0,
      undefined,
      () => nowMs,
    );

    try {
      const { approval, request } = row.setup({
        store,
        mock,
        accountFp: kis.accountFingerprint(),
      });
      const broker = new PaperBroker(store, kis, approval);
      let caught: unknown;
      try {
        await broker.submit(request);
      } catch (err) {
        caught = err;
      }
      assert.ok(
        caught instanceof PaperLocalRejectedError,
        `[${row.name}] PaperLocalRejectedError여야 합니다(실제: ${String(caught)})`,
      );
      assert.ok(caught instanceof KisNotSent);
      assert.equal(caught.reason, 'local-validation');
      assert.match(caught.message, row.expectedMatch, `[${row.name}] 메시지 확인`);
      assert.equal(orderPostCalls, 0, `[${row.name}] KIS 주문 POST 호출은 반드시 0회여야 합니다`);

      const blockDetail = formatKisOrderBlockDetail(caught, kis);
      assert.match(blockDetail, /주문은 KIS로 전송되지 않았습니다/, `[${row.name}] 미전송 확정 표기`);
      assert.doesNotMatch(blockDetail, /전송 여부 미확인/, `[${row.name}] 전송 여부 미확인 오표기 금지`);
    } finally {
      store.close();
    }
  }

  // 회귀 검증: 큐 백프레셔 KisNotSent('rate-limit')는 PaperLocalRejectedError와 구분되고,
  // 송신 후 예외 및 일반 Error는 절대 PaperLocalRejectedError가 아니며 "전송 여부 미확인"을 유지한다!
  const dummyKis = new KisClient(CREDS, undefined, 0);
  const queueFullErr = new KisNotSent('KIS 요청 대기가 많습니다.', 'rate-limit');
  assert.equal(queueFullErr instanceof PaperLocalRejectedError, false);
  assert.match(formatKisOrderBlockDetail(queueFullErr, dummyKis), /호출 대기열 차단.*주문은 KIS로 전송되지 않았습니다/);

  const postDispatchCases: unknown[] = [
    new Error('예상치 못한 런타임 일반 오류'),
    new TypeError('unexpected undefined property'),
    new KisFailure('HTTP 500', 'upstream', {
      httpStatus: 500,
      endpoint: '/uapi/domestic-stock/v1/trading/order-cash',
    }),
    new KisFailure('HTTP 502', 'upstream', {
      httpStatus: 502,
      endpoint: '/uapi/domestic-stock/v1/trading/order-rvsecncl',
    }),
  ];
  for (const postErr of postDispatchCases) {
    assert.equal(postErr instanceof PaperLocalRejectedError, false);
    const detail = formatKisOrderBlockDetail(postErr, dummyKis);
    assert.match(detail, /전송 여부 미확인/);
    assert.doesNotMatch(detail, /주문은 KIS로 전송되지 않았습니다/);
  }
});

test('#340-5: workbench.md · INFISICAL.md · scripts/pilot/checks.json 재시도·우선순위 큐 정책 정합성 검증', () => {
  assert.equal(IDEMPOTENT_READ_ENDPOINTS.size, 8);
  assert.equal(MAX_TOTAL_READ_ATTEMPTS, 3);

  const workbenchDoc = readFileSync('docs/architecture/workbench.md', 'utf8');
  assert.match(workbenchDoc, /4레인 우선순위 대기열/);
  assert.match(workbenchDoc, /MAX_TOTAL_READ_ATTEMPTS=3/);
  assert.match(workbenchDoc, /IDEMPOTENT_READ_ENDPOINTS/);
  assert.match(workbenchDoc, /EGW00201/);
  assert.doesNotMatch(workbenchDoc, /429·5xx·통신 실패와 주문 POST는 자동 재시도하지 않는다/);
  assert.doesNotMatch(workbenchDoc, /대기 요청을 30개로 제한한다/);

  const infisicalDoc = readFileSync('docs/INFISICAL.md', 'utf8');
  assert.match(infisicalDoc, /MAX_TOTAL_READ_ATTEMPTS=3/);
  assert.match(infisicalDoc, /GET 8종/);
  assert.match(infisicalDoc, /EGW00201/);
  assert.match(infisicalDoc, /4레인 우선순위 큐/);

  const checksJson = JSON.parse(readFileSync('scripts/pilot/checks.json', 'utf8')) as Record<
    string,
    Array<[string, string, string, string | null, string | null]>
  >;
  const kisTestSource = readFileSync('tests/kis.test.ts', 'utf8');
  const commonEntries = checksJson['공통 서비스'] ?? [];
  const retryEntry = commonEntries.find((e) => e[1] === 'KIS REST 오류 분류와 재전송 제한');
  assert.ok(retryEntry, 'checks.json 공통 서비스에 KIS REST 오류 분류 항목이 존재해야 합니다');
  assert.match(retryEntry[2], /MAX_TOTAL_READ_ATTEMPTS=3/);
  assert.equal(retryEntry[3], 'tests/kis.test.ts');
  assert.ok(
    retryEntry[4] && kisTestSource.includes(`test('${retryEntry[4]}'`),
    `checks.json 지정 테스트 제목(${String(retryEntry[4])})이 tests/kis.test.ts에 실제로 존재해야 합니다`,
  );
});

test('#350 Minor 1: AccountLeaseManager.close()는 보유 Lease와 대기 정리 작업이 0건인 완전 유휴 상태에서 타 프로세스 SQLite 배타 쓰기 잠금 중에도 100ms 미만으로 즉시 반환한다', async () => {
  const leaseDir = mkdtempSync(join(tmpdir(), 'phase1b-idle-lease-'));
  const manager = new AccountLeaseManager(':memory:', { leaseDir });
  const leaseDbPath = join(leaseDir, 'account-leases.sqlite');
  let child: ReturnType<typeof spawn> | null = null;
  try {
    // 1) 일시 Lease 획득 후 정상 반납하여 this.db 핸들은 열려 있으나 보유·대기 정리 작업이 모두 0건인 완전 유휴 상태 진입
    const guard = manager.acquireTransient('a'.repeat(64));
    guard.release();

    // 2) 별도 자식 프로세스가 account-leases.sqlite에 BEGIN IMMEDIATE 배타 쓰기 잠금을 보유(기본 busy_timeout=5000ms 유발 조건)
    const lockScript = `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
      process.stdout.write('LOCKED\\n');
      const safety = setTimeout(() => {
        try { db.exec('ROLLBACK;'); db.close(); } catch {}
        process.exit(0);
      }, 4000);
      process.stdin.resume();
      process.stdin.once('data', () => {
        clearTimeout(safety);
        try { db.exec('ROLLBACK;'); } catch {}
        db.close();
        process.exit(0);
      });
    `;
    child = spawn(process.execPath, ['--input-type=module', '-e', lockScript, leaseDbPath], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      let buf = '';
      child!.stdout!.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('LOCKED')) resolveReady();
      });
      child!.once('error', rejectReady);
      child!.once('exit', (code) => {
        if (!buf.includes('LOCKED')) rejectReady(new Error(`locker exited early: ${String(code)}`));
      });
    });

    const startedMs = performance.now();
    manager.close();
    const elapsedMs = performance.now() - startedMs;

    assert.ok(
      elapsedMs < 100,
      `완전 유휴 상태의 close()는 타 프로세스 쓰기 잠금 대기(5000ms)에 걸리지 않고 <100ms 내에 즉시 반환되어야 합니다(실측: ${elapsedMs.toFixed(2)}ms)`,
    );
  } finally {
    if (child && child.exitCode === null) {
      try {
        child.stdin?.write('UNLOCK\n');
      } catch {
        /* ignore */
      }
      await new Promise<void>((resolveExit) => {
        const killTimer = setTimeout(() => {
          child?.kill('SIGKILL');
          resolveExit();
        }, 1_000);
        child!.once('exit', () => {
          clearTimeout(killTimer);
          resolveExit();
        });
      });
    }
    manager.close();
    rmSync(leaseDir, { recursive: true, force: true });
  }
});

test('R2-B1: 주문·취소 POST HTTP 200 본문의 형식 손상(rt_cd null/undefined/빈문자열/숫자/객체·배열 루트·msg_cd 누락·접수번호 누락)은 모두 unknown으로 보존되어 동일 ID 및 새 ID 재송신을 차단한다', async (t) => {
  const tradeDayMs = Date.parse('2026-12-03T10:15:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: tradeDayMs });

  const malformedCases: Array<{ name: string; buildResponse: () => Response }> = [
    { name: 'rt_cd: null', buildResponse: () => Response.json({ rt_cd: null }) },
    { name: 'rt_cd: undefined (빈 객체)', buildResponse: () => Response.json({}) },
    { name: 'rt_cd: 빈 문자열', buildResponse: () => Response.json({ rt_cd: '' }) },
    { name: 'rt_cd: 공백 문자열', buildResponse: () => Response.json({ rt_cd: '   ' }) },
    { name: 'rt_cd: 숫자 1', buildResponse: () => Response.json({ rt_cd: 1, msg_cd: 'APBK0656' }) },
    { name: 'rt_cd: 객체 {}', buildResponse: () => Response.json({ rt_cd: {}, msg_cd: 'APBK0656' }) },
    { name: 'JSON 배열 루트 []', buildResponse: () => Response.json([]) },
    { name: 'JSON null 루트', buildResponse: () => new Response('null', { status: 200 }) },
    { name: 'rt_cd: "1" 이나 msg_cd 누락', buildResponse: () => Response.json({ rt_cd: '1' }) },
    { name: 'rt_cd: "1" 이나 msg_cd 빈 문자열', buildResponse: () => Response.json({ rt_cd: '1', msg_cd: '' }) },
    { name: 'rt_cd: "0" 이나 접수번호 누락', buildResponse: () => Response.json({ rt_cd: '0', output: {} }) },
  ];

  for (const row of malformedCases) {
    let orderPostCount = 0;
    const client = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) {
          return Response.json({ access_token: 'tok-b1', expires_in: 86400 });
        }
        if (u.includes('order-cash')) {
          orderPostCount += 1;
          return row.buildResponse();
        }
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.includes('inquire-price')) {
          return Response.json(SAMPLE_QUOTE);
        }
        if (u.includes('inquire-psbl-order')) {
          return Response.json({
            rt_cd: '0',
            output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
          });
        }
        return Response.json({ rt_cd: '0', output1: [] });
      },
      0,
      undefined,
      () => tradeDayMs,
    );

    const store = new Store(':memory:');
    try {
      const broker = new PaperBroker(store, client);
      const firstInput = {
        requestId: randomUUID(),
        code: '005930',
        side: 'buy' as const,
        qty: 1,
        price: 70_000,
      };
      const firstResult = await broker.submit(firstInput);
      assert.equal(firstResult.status, 'unknown', `[${row.name}] 손상된 HTTP 200은 반드시 unknown으로 기록되어야 합니다`);
      assert.notEqual(firstResult.notSent, true, `[${row.name}] 송신 이후이므로 notSent 표시 금지`);
      assert.equal(orderPostCount, 1, `[${row.name}] 최초 주문 POST는 1회만 호출`);

      // 동일 requestId 재제출: 추가 송신 없이 기존 unknown 반환
      const duplicateResult = await broker.submit(firstInput);
      assert.equal(duplicateResult.status, 'unknown', `[${row.name}] 동일 ID 재제출 시 unknown 유지`);
      assert.equal(orderPostCount, 1, `[${row.name}] 동일 ID 재제출 시 추가 주문 POST 0회`);

      // 새 requestId 주문 제출: 미해결 unknown 원장 게이트가 전송 전에 차단하여 POST 합계 1회 고정!
      await assert.rejects(
        broker.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
        (err: unknown) => err instanceof PaperLocalRejectedError && /응답 불명|원장/.test(err.message),
        `[${row.name}] 새 requestId 제출은 원장 미해결 게이트에서 차단되어야 합니다`,
      );
      assert.equal(orderPostCount, 1, `[${row.name}] 새 requestId 제출 후에도 주문 POST 합계는 1회여야 합니다`);
    } finally {
      store.close();
    }

    // cancelAll 비멱등 취소 POST 역시 동일 손상 응답에서 KisRejected가 아닌 contract KisFailure로 분류하고 1회만 송신한다.
    let cancelPostCount = 0;
    const cancelClient = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) {
          return Response.json({ access_token: 'tok-cancel', expires_in: 86400 });
        }
        cancelPostCount += 1;
        return row.buildResponse();
      },
      0,
    );
    await assert.rejects(
      cancelClient.cancelAll('0001', '12345', () => {}),
      (err: unknown) => err instanceof KisFailure && !(err instanceof KisRejected) && err.kind === 'contract',
      `[${row.name}] cancelAll 손상 응답은 KisRejected가 아닌 contract KisFailure여야 합니다`,
    );
    assert.equal(cancelPostCount, 1, `[${row.name}] cancelAll POST는 1회만 전송되어야 합니다`);
  }

  // 대조군: 검증된 정상 업무 거절({ rt_cd: '1', msg_cd: 'APBK0656', msg1: '...' })만 확정 rejected 처리되어 후속 정상 주문이 가능하다.
  let validRejectMode = true;
  let controlPosts = 0;
  const controlClient = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok-ctrl', expires_in: 86400 });
      if (u.includes('order-cash')) {
        controlPosts += 1;
        if (validRejectMode) {
          return Response.json({ rt_cd: '1', msg_cd: 'APBK0656', msg1: '주문 가능 시간을 확인하세요.' });
        }
        return Response.json({ rt_cd: '0', output: { ODNO: '0002', KRX_FWDG_ORD_ORGNO: '12345' } });
      }
      if (u.includes('inquire-balance')) {
        return Response.json({
          rt_cd: '0',
          output1: [],
          output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
        });
      }
      if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
      if (u.includes('inquire-psbl-order')) {
        return Response.json({
          rt_cd: '0',
          output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
        });
      }
      return Response.json({ rt_cd: '0', output1: [] });
    },
    0,
    undefined,
    () => tradeDayMs,
  );
  const controlStore = new Store(':memory:');
  try {
    const controlBroker = new PaperBroker(controlStore, controlClient);
    const rejectedOrder = await controlBroker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(rejectedOrder.status, 'rejected');
    assert.equal(controlPosts, 1);

    validRejectMode = false;
    const acceptedOrder = await controlBroker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(acceptedOrder.status, 'accepted');
    assert.equal(controlPosts, 2);
  } finally {
    controlStore.close();
  }
});

test('R2-M1: 공유 토큰 발급(this.auth) 및 접속키 발급(approvalInFlight) 중 먼저 시작한 P3 호출자만 abort해도 공유 인증은 취소되지 않고 합류한 P0와 직후 P0가 정상 완료된다', async () => {
  let tokenPostCount = 0;
  let cancelPostCount = 0;
  let notifyTokenStarted!: () => void;
  let releaseTokenResponse!: () => void;
  const tokenStarted = new Promise<void>((resolve) => {
    notifyTokenStarted = resolve;
  });
  const tokenGate = new Promise<void>((resolve) => {
    releaseTokenResponse = resolve;
  });

  const client = new KisClient(
    CREDS,
    async (url, init) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) {
        tokenPostCount += 1;
        notifyTokenStarted();
        // transport에 전달된 signal이 개별 호출자 abort에 오염되지 않음을 함께 검증한다.
        let transportAborted = false;
        init?.signal?.addEventListener('abort', () => {
          transportAborted = true;
        }, { once: true });
        await tokenGate;
        assert.equal(transportAborted, false, '공유 /oauth2/tokenP 전송 signal이 개별 호출자 abort로 취소되면 안 됩니다');
        return Response.json({ access_token: 'shared-tok-1', expires_in: 86400 });
      }
      if (u.includes('order-rvsecncl')) {
        cancelPostCount += 1;
        return Response.json({ rt_cd: '0', output: { ODNO: String(cancelPostCount), KRX_FWDG_ORD_ORGNO: '1' } });
      }
      return Response.json(SAMPLE_BARS);
    },
    0,
  );

  // 1) P3 배치 요청이 공유 토큰 발급을 개시
  const p3Ctrl = new AbortController();
  const p3Job = client.bars('005930', { fresh: true, signal: p3Ctrl.signal });
  await tokenStarted;

  // 2) P0 긴급 취소가 진행 중인 공유 토큰 발급에 합류한 뒤 P3만 abort
  const p0Joined = client.cancelAll('0001', '12345', () => {});
  await new Promise((resolve) => setImmediate(resolve));
  p3Ctrl.abort(new DOMException('batch-cancelled', 'AbortError'));

  await assert.rejects(p3Job, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
  assert.equal(client.queueSnapshot().occupied.P3, 0, '취소된 P3 슬롯은 즉시 해제되어야 합니다');

  // 3) 공유 tokenP 응답 완료 시 합류했던 P0와 직후 새 P0 취소 모두 추가 tokenP 없이 성공!
  releaseTokenResponse();
  await p0Joined;
  await client.cancelAll('0002', '12345', () => {});

  assert.equal(tokenPostCount, 1, 'tokenP는 정확히 1회만 호출되어야 합니다');
  assert.equal(cancelPostCount, 2, '합류한 P0와 직후 새 P0 취소 POST 2건이 모두 성공해야 합니다');
  assert.equal(client.connection().authentication.phase, 'ready');

  // 4) issueApprovalKey 공유 비행(approvalInFlight)도 첫 호출자 abort에 오염되지 않는다.
  let approvalPosts = 0;
  let notifyApprovalStarted!: () => void;
  let releaseApproval!: () => void;
  const approvalStarted = new Promise<void>((r) => { notifyApprovalStarted = r; });
  const approvalGate = new Promise<void>((r) => { releaseApproval = r; });
  const approvalClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/Approval')) {
        approvalPosts += 1;
        notifyApprovalStarted();
        await approvalGate;
        return Response.json({ approval_key: 'valid-approval-key-fixture' });
      }
      return Response.json({ access_token: 'tok', expires_in: 86400 });
    },
    0,
  );
  const firstAbort = new AbortController();
  const firstApproval = approvalClient.issueApprovalKey({ signal: firstAbort.signal });
  await approvalStarted;
  const secondApproval = approvalClient.issueApprovalKey();
  firstAbort.abort(new DOMException('caller1-abort', 'AbortError'));
  await assert.rejects(firstApproval, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
  releaseApproval();
  assert.equal(await secondApproval, 'valid-approval-key-fixture');
  assert.equal(approvalPosts, 1);
});

test('R2-M2: 토큰 재발급 1분 쿨다운과 토큰 수명 판정은 벽시계(Date.now) 앞·뒤 점프에 영향받지 않고 단조 시계(monotonicNow)만을 따른다', async (t) => {
  let wallMs = Date.parse('2026-12-03T10:00:00+09:00');
  let monoMs = 1_000;
  t.mock.method(Date, 'now', () => wallMs);

  // 1) EGW00133 실패 시 재발급 1분 쿨다운의 벽시계 불변성 검증
  let authAttempts = 0;
  let failAuth = true;
  const cooldownClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        authAttempts += 1;
        if (failAuth) {
          return Response.json({ error_code: 'EGW00133', error_description: '1분당 1회 제한' }, { status: 429 });
        }
        return Response.json({ access_token: `tok-${authAttempts}`, expires_in: 120 });
      }
      return Response.json(SAMPLE_QUOTE);
    },
    0,
    undefined,
    () => wallMs,
    { monotonicNow: () => monoMs },
  );

  // 동시 10건 호출 -> tokenP 1회만 전송
  const initialBatch = await Promise.allSettled(Array.from({ length: 10 }, () => cooldownClient.quote('005930', true)));
  assert.ok(initialBatch.every((r) => r.status === 'rejected'));
  assert.equal(authAttempts, 1);

  // 단조 시계는 10ms만 흐르고 벽시계만 앞으로 +60,001ms 점프 -> 2번째 발급 절대 불가!
  monoMs += 10;
  wallMs += 60_001;
  await assert.rejects(cooldownClient.quote('005930', true));
  assert.equal(authAttempts, 1, '단조 시각 60초 경과 전 벽시계 전진 점프로 쿨다운이 우회되면 안 됩니다');

  // 벽시계를 뒤로 -180,000ms 되돌리되 단조 시계가 60,000ms 이상 경과 -> 대기 연장 없이 즉시 재발급 허용!
  failAuth = false;
  wallMs -= 180_000;
  monoMs += 60_000;
  const quoteAfterCooldown = await cooldownClient.quote('005930', true);
  assert.equal(quoteAfterCooldown.price, 70_000);
  assert.equal(authAttempts, 2, '단조 시각 60초 경과 후에는 벽시계 역행과 무관하게 즉시 재발급되어야 합니다');

  // 2) 발급된 토큰 수명(expires_in=120 -> 유효 수명 60,000ms)의 벽시계 불변성 검증
  monoMs += 5;
  wallMs += 60_001; // 벽시계만 +60s 점프, 단조 시간은 5ms 경과
  assert.equal(cooldownClient.connection().authentication.phase, 'ready');
  await cooldownClient.quote('005930', true);
  assert.equal(authAttempts, 2, '단조 수명 만료 전 벽시계 점프로 불필요한 재발급이 일어나면 안 됩니다');

  // 벽시계를 뒤로 점프하더라도 단조 수명 60,001ms 경과 시 만료 판정 및 정상 갱신
  wallMs -= 300_000;
  monoMs += 60_001;
  assert.equal(cooldownClient.connection().authentication.phase, 'expired');
  await cooldownClient.quote('005930', true);
  assert.equal(authAttempts, 3, '단조 수명 만료 후 조회 시 정확히 1회 갱신되어야 합니다');
});

test('R2-M3: HTTP 429 본문에 EGW00123이 섞여 오거나 비화이트리스트 GET 경로가 401/EGW00123을 반환해도 재시도·토큰 갱신은 0회로 즉시 종료된다', async () => {
  let monoMs = 100_000;
  // 1) 화이트리스트 GET이지만 HTTP 429 + msg_cd: EGW00123 수신 -> 429 무재시도가 우선(GET 1회, tokenP 재발급 0회)
  let tokenCalls429 = 0;
  let getCalls429 = 0;
  let issuedInitial = false;
  const client429 = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) {
        tokenCalls429 += 1;
        return Response.json({ access_token: `tok-${tokenCalls429}`, expires_in: 86400 });
      }
      if (!issuedInitial) {
        issuedInitial = true;
        return Response.json(SAMPLE_QUOTE);
      }
      getCalls429 += 1;
      return Response.json({ rt_cd: '1', msg_cd: 'EGW00123', msg1: 'expired inside 429' }, { status: 429 });
    },
    0,
    undefined,
    undefined,
    { monotonicNow: () => monoMs },
  );
  await client429.quote('005930', true);
  assert.equal(tokenCalls429, 1);
  monoMs += 61_000; // 쿨다운이 열려 있는 상태에서도 429는 절대 토큰 갱신을 호출하면 안 됨!

  await assert.rejects(
    client429.quote('005930', true),
    (err: unknown) => err instanceof KisFailure && err.kind === 'rate-limit' && err.httpStatus === 429,
  );
  assert.equal(getCalls429, 1, 'HTTP 429 + EGW00123에서 GET 재시도는 0회(총 1회)여야 합니다');
  assert.equal(tokenCalls429, 1, 'HTTP 429 + EGW00123에서 tokenP 갱신은 0회여야 합니다');

  // 2) IDEMPOTENT_READ_ENDPOINTS 미등록 비화이트리스트 GET 경로에 401 및 EGW00123 주입 -> GET 1회 + tokenP 갱신 0회
  for (const mode of ['401-empty', '401-json-egw00123', '200-egw00123'] as const) {
    let tokenCallsNonWl = 0;
    let getCallsNonWl = 0;
    let warmDone = false;
    let localMono = 100_000;
    const nonWlClient = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) {
          tokenCallsNonWl += 1;
          return Response.json({ access_token: `tok-${tokenCallsNonWl}`, expires_in: 86400 });
        }
        if (!warmDone) {
          warmDone = true;
          return Response.json(SAMPLE_QUOTE);
        }
        getCallsNonWl += 1;
        if (mode === '401-empty') return new Response('', { status: 401 });
        if (mode === '401-json-egw00123') {
          return Response.json({ rt_cd: '1', msg_cd: 'EGW00123' }, { status: 401 });
        }
        return Response.json({ rt_cd: '1', msg_cd: 'EGW00123', msg1: 'expired' }, { status: 200 });
      },
      0,
      undefined,
      undefined,
      { monotonicNow: () => localMono },
    );
    await nonWlClient.quote('005930', true);
    assert.equal(tokenCallsNonWl, 1);
    localMono += 61_000;

    const rawRequest = Reflect.get(nonWlClient, 'request') as (
      path: string,
      tr: string,
      params: Record<string, string>,
      post?: boolean,
    ) => Promise<unknown>;
    await assert.rejects(
      rawRequest.call(nonWlClient, '/uapi/domestic-stock/v1/quotations/non-whitelisted-read', 'FHKST01010100', {}, false),
    );
    assert.equal(getCallsNonWl, 1, `[${mode}] 비화이트리스트 GET은 1회 전송 후 즉시 종료되어야 합니다`);
    assert.equal(tokenCallsNonWl, 1, `[${mode}] 비화이트리스트 GET은 tokenP를 절대 재발급하지 않아야 합니다`);
  }
});

test('R2-M4: 화이트리스트 GET 8종 전 경로에서 401·503 양방향 조합 모두 업무 GET <= 3회, tokenP 갱신 <= 1회(합산 HTTP <= 4회) 상한을 엄수한다', async () => {
  const scenarios: Array<{
    name: string;
    steps: Array<'401' | '503' | '200'>;
    tokenFails?: boolean;
    expectSuccess: boolean;
    expectedGets: number;
    expectedTokenRenewals: number;
  }> = [
    { name: '401->tokenP->503->200', steps: ['401', '503', '200'], expectSuccess: true, expectedGets: 3, expectedTokenRenewals: 1 },
    { name: '503->401->tokenP->200', steps: ['503', '401', '200'], expectSuccess: true, expectedGets: 3, expectedTokenRenewals: 1 },
    { name: '401->tokenP->503->503', steps: ['401', '503', '503'], expectSuccess: false, expectedGets: 3, expectedTokenRenewals: 1 },
    { name: '503->401->tokenP->503', steps: ['503', '401', '503'], expectSuccess: false, expectedGets: 3, expectedTokenRenewals: 1 },
    { name: '401->tokenP(503 실패)', steps: ['401'], tokenFails: true, expectSuccess: false, expectedGets: 1, expectedTokenRenewals: 1 },
  ];

  for (const [endpoint, trId] of IDEMPOTENT_READ_ENDPOINTS) {
    for (const sc of scenarios) {
      let localMono = 10_000;
      let tokenCalls = 0;
      let getCalls = 0;
      let faultPhase = false;
      const client = new KisClient(
        CREDS,
        async (url) => {
          const u = String(url);
          if (u.endsWith('/tokenP')) {
            tokenCalls += 1;
            if (faultPhase && sc.tokenFails) {
              return new Response('token upstream down', { status: 503 });
            }
            return Response.json({ access_token: `tok-${tokenCalls}`, expires_in: 86400 });
          }
          if (!faultPhase) {
            return Response.json(SAMPLE_QUOTE);
          }
          const step = sc.steps[getCalls] ?? '503';
          getCalls += 1;
          if (step === '401') return new Response('', { status: 401 });
          if (step === '503') return new Response('service unavailable', { status: 503 });
          return Response.json({ rt_cd: '0' });
        },
        0,
        undefined,
        undefined,
        { monotonicNow: () => localMono, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
      );

      // 초기 정상 토큰 1회 발급 후 단조 시각 61초 경과
      await client.quote('005930', true);
      assert.equal(tokenCalls, 1);
      tokenCalls = 0;
      localMono += 61_000;
      faultPhase = true;

      const rawRequest = Reflect.get(client, 'request') as (
        path: string,
        tr: string,
        params: Record<string, string>,
        post?: boolean,
      ) => Promise<unknown>;

      if (sc.expectSuccess) {
        await rawRequest.call(client, endpoint, trId, {}, false);
      } else {
        await assert.rejects(rawRequest.call(client, endpoint, trId, {}, false));
      }

      assert.equal(getCalls, sc.expectedGets, `[${trId} / ${sc.name}] 업무 GET 횟수 불일치`);
      assert.equal(tokenCalls, sc.expectedTokenRenewals, `[${trId} / ${sc.name}] tokenP 갱신 횟수 불일치`);
      assert.ok(getCalls <= MAX_TOTAL_READ_ATTEMPTS, `[${trId} / ${sc.name}] 업무 GET <= 3 위반`);
      assert.ok(tokenCalls <= 1, `[${trId} / ${sc.name}] tokenP 갱신 <= 1 위반`);
      assert.ok(getCalls + tokenCalls <= 4, `[${trId} / ${sc.name}] 합산 HTTP <= 4 위반`);
    }
  }

  // 문서 3종에도 합산 HTTP 최대 4회 계약이 명시되어 있는지 확인
  assert.match(readFileSync('docs/INFISICAL.md', 'utf8'), /합산 HTTP 전송 최대 4회/);
  assert.match(readFileSync('docs/architecture/workbench.md', 'utf8'), /합산 HTTP 전송 최대 4회/);
  assert.match(readFileSync('scripts/pilot/checks.json', 'utf8'), /합산 HTTP 최대 4회/);
});

test('R2-M5: 최소 요청 간격(pacing) 대기 도중 도착한 상위 레인(P0)은 송신 가능 시각에 대기 중인 하위 레인(P3)보다 먼저 선출·전송된다', async () => {
  const dispatchOrder: string[] = [];
  const dispatchAt: number[] = [];
  const client = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      dispatchAt.push(performance.now());
      if (u.endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok-m5', expires_in: 86400 });
      }
      if (u.includes('order-rvsecncl')) {
        dispatchOrder.push('P0');
        return Response.json({ rt_cd: '0', output: { ODNO: '1', KRX_FWDG_ORD_ORGNO: '1' } });
      }
      if (u.includes('inquire-daily-itemchartprice')) {
        dispatchOrder.push('P3');
        return Response.json(SAMPLE_BARS);
      }
      return Response.json(SAMPLE_QUOTE);
    },
    45,
  );

  // 초기 quote 실행으로 토큰 캐시 및 직전 lastCall 기록(다음 송신까지 45ms 간격 필요)
  await client.quote('005930', true);
  dispatchOrder.length = 0;

  // 직후 P3 요청 등록(45ms 간격 대기 진입) -> 5ms 뒤 P0 긴급 취소 등록
  const lowP3 = client.bars('005930', { fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const highP0 = client.cancelAll('0001', '12345', () => {});

  await Promise.all([lowP3, highP0]);
  assert.deepEqual(dispatchOrder, ['P0', 'P3'], '간격 대기 중 유입된 P0가 P3보다 먼저 송신되어야 합니다');
  for (let i = 1; i < dispatchAt.length; i++) {
    assert.ok(dispatchAt[i]! - dispatchAt[i - 1]! >= 40, `송신 간격 보장 확인(${dispatchAt[i]! - dispatchAt[i - 1]!}ms)`);
  }

  // 간격 대기 중 유일한 대기 항목이 abort되면 타이머가 즉시 해제되고 점유 슬롯이 0으로 복귀한다.
  const abortCtrl = new AbortController();
  const abortedP3 = client.bars('000660', { fresh: true, signal: abortCtrl.signal });
  setTimeout(() => abortCtrl.abort(new DOMException('pacing-abort', 'AbortError')), 5);
  await assert.rejects(abortedP3, (err: unknown) => err instanceof DOMException && err.name === 'AbortError');
  assert.equal(client.queueSnapshot().occupied.P3, 0);
});

test('R2-M6: /oauth2/tokenP 및 /oauth2/Approval의 모든 실패 분기(HTTP 200 비-JSON·본문 초과·500 HTML·400 JSON)에서 detail과 구조화 로그에 업스트림 본문이 절대 노출되지 않는다', async (t) => {
  const SECRET_MARKER = 'AUTH_UPSTREAM_DIAGNOSTIC_SECRET_7788';
  const authFailureModes: Array<{ name: string; respond: () => Response }> = [
    { name: 'HTTP 200 비-JSON 텍스트', respond: () => new Response(`non-json ${SECRET_MARKER}`, { status: 200 }) },
    { name: 'HTTP 200 바이트 상한 초과', respond: () => new Response(`{"pad":"${SECRET_MARKER.repeat(12)}"}`, { status: 200 }) },
    { name: 'HTTP 500 HTML', respond: () => new Response(`<html><body>${SECRET_MARKER}</body></html>`, { status: 500 }) },
    {
      name: 'HTTP 400 JSON error_description',
      respond: () => Response.json({ error_code: 'EGW00103', error_description: SECRET_MARKER }, { status: 400 }),
    },
  ];

  const logLines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });

  for (const row of authFailureModes) {
    logLines.length = 0;
    const tokenClient = new KisClient(
      CREDS,
      async () => row.respond(),
      0,
      undefined,
      undefined,
      { maxResponseBytes: 128, maxErrorResponseBytes: 128 },
    );

    let caughtTokenErr: unknown;
    try {
      await tokenClient.quote('005930', true);
    } catch (err) {
      caughtTokenErr = err;
    }
    assert.ok(caughtTokenErr instanceof KisFailure, `[tokenP / ${row.name}] KisFailure여야 합니다`);
    assert.equal(caughtTokenErr.detail, undefined, `[tokenP / ${row.name}] 에러 객체 detail은 undefined여야 합니다`);
    assert.ok(!caughtTokenErr.message.includes(SECRET_MARKER), `[tokenP / ${row.name}] 에러 메시지에 원문 비노출`);

    const conn = tokenClient.connection();
    assert.equal(
      conn.authentication.failure?.detail,
      undefined,
      `[tokenP / ${row.name}] connection().authentication.failure.detail은 반드시 undefined여야 합니다`,
    );
    assert.ok(!JSON.stringify(conn).includes(SECRET_MARKER), `[tokenP / ${row.name}] connection 스냅샷 원문 0건`);

    for (const line of logLines) {
      const parsed = JSON.parse(line) as { msgSummary: unknown };
      assert.equal(parsed.msgSummary, null, `[tokenP / ${row.name}] 인증 경로 로그 msgSummary는 null이어야 합니다`);
      assert.ok(!line.includes(SECRET_MARKER), `[tokenP / ${row.name}] 로그에 업스트림 본문 비노출`);
    }

    // /oauth2/Approval 동일 검증
    logLines.length = 0;
    const approvalClient = new KisClient(
      CREDS,
      async () => row.respond(),
      0,
      undefined,
      undefined,
      { maxResponseBytes: 128, maxErrorResponseBytes: 128 },
    );
    let caughtApprovalErr: unknown;
    try {
      await approvalClient.issueApprovalKey();
    } catch (err) {
      caughtApprovalErr = err;
    }
    assert.ok(caughtApprovalErr instanceof KisFailure, `[Approval / ${row.name}] KisFailure여야 합니다`);
    assert.equal(caughtApprovalErr.detail, undefined, `[Approval / ${row.name}] 에러 객체 detail은 undefined여야 합니다`);
    for (const line of logLines) {
      const parsed = JSON.parse(line) as { msgSummary: unknown };
      assert.equal(parsed.msgSummary, null, `[Approval / ${row.name}] 인증 경로 로그 msgSummary는 null이어야 합니다`);
      assert.ok(!line.includes(SECRET_MARKER), `[Approval / ${row.name}] 로그에 업스트림 본문 비노출`);
    }
  }
});

test('R2-m1: redactSensitiveValue는 Error 인스턴스와 중첩 Error.cause 내부 민감 필드를 모두 마스킹하고 자기 순환 cause에서도 안전 종료·직렬화된다', () => {
  const innerErr = Object.assign(new Error('inner 50123456-01 Bearer inner-secret-tok'), {
    code: 'EGW00103',
    cause: {
      access_token: 'nested-access-secret',
      appsecret: 'nested-app-secret',
    },
  });
  const outerErr = new Error('outer https://hooks.example.test/webhook?token=hook-secret', {
    cause: {
      approval_key: 'raw-approval-secret',
      inner: innerErr,
    },
  });

  const redacted = redactSensitiveValue({ err: outerErr }, ['extra-secret-val'], {});
  assert.notEqual(redacted.err, outerErr, '원본 Error 인스턴스가 그대로 반환되면 안 됩니다');
  const serialized = JSON.stringify(redacted);
  for (const secret of [
    'raw-approval-secret',
    'nested-access-secret',
    'nested-app-secret',
    'inner-secret-tok',
    'hook-secret',
    '50123456',
  ]) {
    assert.ok(!serialized.includes(secret), `민감정보 누출 금지: ${secret}`);
  }
  const causeRecord = (redacted.err as unknown as { cause: { approval_key: string } }).cause;
  assert.equal(causeRecord.approval_key, '[REDACTED]');

  // 직접 순환(err.cause = err) 및 상호 순환(a.cause = b, b.cause = a) 보호 검증
  const selfCyclic = new Error('cyclic extra-secret-val');
  selfCyclic.cause = selfCyclic;
  const safeSelf = redactSensitiveValue(selfCyclic, ['extra-secret-val'], {}) as unknown as Record<string, unknown>;
  assert.equal(safeSelf.cause, '[Circular]');
  assert.ok(!JSON.stringify(safeSelf).includes('extra-secret-val'));

  const errA = new Error('errA');
  const errB = new Error('errB', { cause: errA });
  errA.cause = errB;
  const safeMutual = JSON.stringify(redactSensitiveValue(errA, [], {}));
  assert.match(safeMutual, /\[Circular\]/);
});

test('R2-m2: formatKisOrderBlockDetail은 KisNotSent·PaperLocalRejectedError·AccountLeaseConflictError에 내부 파일 경로가 섞여 있어도 정적 공개 문구만 반환하고 경로를 노출하지 않는다', () => {
  const dummyKis = new KisClient(CREDS, undefined, 0);
  const pathCases: Array<{ err: unknown; expectedPattern: RegExp }> = [
    {
      err: new KisNotSent('/home/secret/internal.ts:42'),
      expectedPattern: /사전 검증 차단.*주문은 KIS로 전송되지 않았습니다/,
    },
    {
      err: new KisNotSent('긴급정지 상태 /home/secret/risk-engine.ts:88'),
      expectedPattern: /위험 한도 차단.*주문은 KIS로 전송되지 않았습니다/,
    },
    {
      err: new PaperLocalRejectedError('KIS 수동 주문 한도 초과 (/var/app/server/paper.ts:3500)'),
      expectedPattern: /위험 한도 차단.*수동 주문 한도.*주문은 KIS로 전송되지 않았습니다/,
    },
    {
      err: new AccountLeaseConflictError('/tmp/orca/account-leases.sqlite busy at server/account-lease.ts:120'),
      expectedPattern: /계좌 배타 점유 차단.*주문은 KIS로 전송되지 않았습니다/,
    },
  ];

  for (const row of pathCases) {
    const detail = formatKisOrderBlockDetail(row.err, dummyKis);
    assert.match(detail, row.expectedPattern);
    for (const forbidden of ['/home/', '/var/', '/tmp/', 'internal.ts', 'risk-engine.ts', 'paper.ts', 'account-lease']) {
      assert.ok(!detail.includes(forbidden), `클라이언트 공개 메시지에 내부 경로 조각 노출 금지: ${forbidden} (실제: ${detail})`);
    }
  }
});

test('R2-m3: computeRetryBackoffMs는 주입 난수 경계값(0, 0.5, 1, -0.1, 1.5, NaN, ±Infinity) 모두에서 닫힌 구간 [600, 1000] 내 유한 정수를 반환한다', () => {
  const expectedBySample: Array<[number, number]> = [
    [0, 600],
    [0.5, 800],
    [1, 1000],
    [-0.1, 600],
    [1.5, 1000],
    [Number.NaN, 800],
    [Number.POSITIVE_INFINITY, 800],
    [Number.NEGATIVE_INFINITY, 800],
  ];

  for (const [sample, expected] of expectedBySample) {
    const client = new KisClient(CREDS, undefined, 1100, undefined, undefined, {
      retryBackoffMinMs: 600,
      retryBackoffMaxMs: 1000,
      random: () => sample,
    });
    const actual = client.computeRetryBackoffMs();
    assert.equal(Number.isInteger(actual), true, `r=${String(sample)} 결과는 유한 정수여야 합니다`);
    assert.ok(actual >= 600 && actual <= 1000, `r=${String(sample)} 결과(${actual})가 [600, 1000] 범위를 벗어났습니다`);
    assert.equal(actual, expected, `r=${String(sample)} 기대값 불일치`);
  }
});

test('R3-B1: 주문·취소 POST에서 미정의 rt_cd("PENDING" 등) 및 rt_cd==="1"과 접수 식별자(ODNO/KRX_FWDG_ORD_ORGNO/ORD_TMD 대소문자 무관) 공존 모순 응답은 모두 unknown으로 보존되어 새 ID 재송신을 차단하고 빈 output 대조군은 정상 거절을 유지한다', async (t) => {
  const tradeDayMs = Date.parse('2026-12-03T10:20:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: tradeDayMs });

  const ambiguousMutationCases: Array<{ name: string; payload: Record<string, unknown> }> = [
    { name: 'rt_cd="PENDING" 미정의 문자열', payload: { rt_cd: 'PENDING', msg_cd: 'APBK0656', msg1: '접수 진행 중' } },
    { name: 'rt_cd="2" 미정의 문자열', payload: { rt_cd: '2', msg_cd: 'APBK0656' } },
    {
      name: 'rt_cd="1" + ODNO & KRX_FWDG_ORD_ORGNO 공존',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: { ODNO: '0000123456', KRX_FWDG_ORD_ORGNO: '91252' } },
    },
    {
      name: 'rt_cd="1" + ODNO 단독 공존',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: { ODNO: '0000123456' } },
    },
    {
      name: 'rt_cd="1" + KRX_FWDG_ORD_ORGNO 단독 공존',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: { KRX_FWDG_ORD_ORGNO: '91252' } },
    },
    {
      name: 'rt_cd="1" + 소문자 odno 공존',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: { odno: '0000123456' } },
    },
    {
      name: 'rt_cd="1" + output1 배열 ord_tmd 공존',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output1: [{ ord_tmd: '102000' }] },
    },
    {
      name: 'rt_cd="1" + 루트 krx_fwdg_ord_orgno 공존',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', krx_fwdg_ord_orgno: '91252' },
    },
  ];

  for (const row of ambiguousMutationCases) {
    let orderPosts = 0;
    const client = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok-r3b1', expires_in: 86400 });
        if (u.includes('order-cash')) {
          orderPosts += 1;
          return Response.json(row.payload);
        }
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
        if (u.includes('inquire-psbl-order')) {
          return Response.json({
            rt_cd: '0',
            output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
          });
        }
        return Response.json({ rt_cd: '0', output1: [] });
      },
      0,
      undefined,
      () => tradeDayMs,
    );

    const store = new Store(':memory:');
    try {
      const broker = new PaperBroker(store, client);
      const firstId = randomUUID();
      const first = await broker.submit({
        requestId: firstId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(first.status, 'unknown', `[${row.name}] 모순·미정의 응답은 반드시 unknown으로 기록되어야 합니다`);
      assert.equal(orderPosts, 1);

      await assert.rejects(
        broker.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
        (err: unknown) => err instanceof PaperLocalRejectedError && /응답 불명|원장/.test(err.message),
        `[${row.name}] 새 ID 매수 재송신이 차단되어야 합니다`,
      );
      assert.equal(orderPosts, 1, `[${row.name}] 주문 POST 합계는 정확히 1회여야 합니다`);
    } finally {
      store.close();
    }

    let cancelPosts = 0;
    const cancelClient = new KisClient(
      CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'tok-cancel', expires_in: 86400 });
        cancelPosts += 1;
        return Response.json(row.payload);
      },
      0,
    );
    await assert.rejects(
      cancelClient.cancelAll('0001', '12345', () => {}),
      (err: unknown) => err instanceof KisFailure && !(err instanceof KisRejected) && err.kind === 'contract',
      `[${row.name}] cancelAll에서도 KisRejected가 아닌 contract KisFailure여야 합니다`,
    );
    assert.equal(cancelPosts, 1);
  }

  // 대조군: rt_cd === '1', msg_cd 유효, output이 {} / null / 빈 문자열 필드만 있을 때는 정상 KisRejected 유지
  for (const cleanOutput of [{}, null, { ODNO: '', KRX_FWDG_ORD_ORGNO: '   ', ORD_TMD: '' }] as const) {
    let rejectPhase = true;
    let posts = 0;
    const ctrlClient = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok-ctrl', expires_in: 86400 });
        if (u.includes('order-cash')) {
          posts += 1;
          if (rejectPhase) {
            return Response.json({ rt_cd: '1', msg_cd: 'APBK0656', output: cleanOutput });
          }
          return Response.json({ rt_cd: '0', output: { ODNO: '0009', KRX_FWDG_ORD_ORGNO: '91252' } });
        }
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
        if (u.includes('inquire-psbl-order')) {
          return Response.json({
            rt_cd: '0',
            output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
          });
        }
        return Response.json({ rt_cd: '0', output1: [] });
      },
      0,
      undefined,
      () => tradeDayMs,
    );
    const store = new Store(':memory:');
    try {
      const broker = new PaperBroker(store, ctrlClient);
      const r1 = await broker.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(r1.status, 'rejected');
      assert.equal(posts, 1);

      rejectPhase = false;
      const r2 = await broker.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(r2.status, 'accepted');
      assert.equal(posts, 2);
    } finally {
      store.close();
    }
  }
});

test('R3-M1: 빈 토큰 캐시 최초 발급 + 61초 단조 시각 지연 경계(초기 tokenP -> GET 401 -> 갱신 tokenP -> GET 503)에서도 단일 호출 총 HTTP 전송이 4회(MAX_TOTAL_READ_HTTP_TRANSMISSIONS=4)를 절대 초과하지 않으며 캐시 출발 5종 시퀀스도 그대로 통과한다', async () => {
  assert.equal(MAX_TOTAL_READ_HTTP_TRANSMISSIONS, 4);

  // 1) 빈 토큰 캐시 출발 + 0 / 61,000 / 122,000 / 183,000ms 단조 시각 진행:
  //    초기 tokenP(1) -> GET 401(2) -> 갱신 tokenP(3) -> GET 503(4) 도달 시 5번째 GET 재시도를 차단!
  for (const [endpoint, trId] of IDEMPOTENT_READ_ENDPOINTS) {
    let monoMs = 0;
    let tokenHttpCount = 0;
    let getHttpCount = 0;
    const coldClient = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) {
          tokenHttpCount += 1;
          const res = Response.json({ access_token: `cold-tok-${tokenHttpCount}`, expires_in: 86400 });
          monoMs += 61_000; // 0 -> 61,000ms (첫 발급 직후), 61,000 -> 122,000ms (재발급 직후)
          return res;
        }
        getHttpCount += 1;
        if (getHttpCount === 1) {
          // 61,000ms 시점 첫 GET -> 401 만료 응답
          return new Response('', { status: 401 });
        }
        // 122,000 -> 183,000ms 경계 두 번째 GET -> 503 응답 (여기서 총 HTTP 4회 도달하므로 추가 재시도 금지!)
        monoMs += 61_000;
        return new Response('service unavailable', { status: 503 });
      },
      0,
      undefined,
      undefined,
      { monotonicNow: () => monoMs, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
    );

    const rawRequest = Reflect.get(coldClient, 'request') as (
      path: string,
      tr: string,
      params: Record<string, string>,
      post?: boolean,
    ) => Promise<unknown>;

    await assert.rejects(
      rawRequest.call(coldClient, endpoint, trId, {}, false),
      (err: unknown) => err instanceof KisFailure && err.httpStatus === 503,
    );
    assert.equal(tokenHttpCount, 2, `[${trId}] 초기 발급 1회 + 만료 갱신 1회 = 2회`);
    assert.equal(getHttpCount, 2, `[${trId}] 4회 예산 도달로 3번째 GET(5번째 HTTP)은 차단되어야 합니다`);
    assert.equal(tokenHttpCount + getHttpCount, MAX_TOTAL_READ_HTTP_TRANSMISSIONS);

    // 역방향 빈 캐시 출발(초기 tokenP -> GET 503 -> GET 401) 역시 4회 예산 초과(tokenP+GET=5회) 전인 3회에서 즉시 종료!
    let revMono = 0;
    let revTokens = 0;
    let revGets = 0;
    const revColdClient = new KisClient(
      CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          revTokens += 1;
          revMono += 61_000;
          return Response.json({ access_token: `rev-tok-${revTokens}`, expires_in: 86400 });
        }
        revGets += 1;
        if (revGets === 1) return new Response('503 first', { status: 503 });
        return new Response('', { status: 401 });
      },
      0,
      undefined,
      undefined,
      { monotonicNow: () => revMono, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
    );
    const revRawReq = Reflect.get(revColdClient, 'request') as typeof rawRequest;
    await assert.rejects(revRawReq.call(revColdClient, endpoint, trId, {}, false));
    assert.ok(revTokens + revGets <= MAX_TOTAL_READ_HTTP_TRANSMISSIONS, `[${trId}] 역방향 빈 캐시 합산 HTTP <= 4 보장`);
    assert.equal(revTokens + revGets, 3);
  }

  // 2) 캐시 토큰 보유 상태에서 출발한 5종 시퀀스도 기존처럼 최대 4회 이내로 정확히 동작함을 재검증
  const warmScenarios: Array<{
    steps: Array<'401' | '503' | '200'>;
    tokenFails?: boolean;
    ok: boolean;
    expectedTotalHttp: number;
  }> = [
    { steps: ['401', '503', '200'], ok: true, expectedTotalHttp: 4 },
    { steps: ['503', '401', '200'], ok: true, expectedTotalHttp: 4 },
    { steps: ['401', '503', '503'], ok: false, expectedTotalHttp: 4 },
    { steps: ['503', '401', '503'], ok: false, expectedTotalHttp: 4 },
    { steps: ['401'], tokenFails: true, ok: false, expectedTotalHttp: 2 },
  ];
  for (const sc of warmScenarios) {
    let mono = 10_000;
    let tokens = 0;
    let gets = 0;
    let armed = false;
    const client = new KisClient(
      CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) {
          tokens += 1;
          if (armed && sc.tokenFails) return new Response('down', { status: 503 });
          return Response.json({ access_token: `warm-${tokens}`, expires_in: 86400 });
        }
        if (!armed) return Response.json(SAMPLE_QUOTE);
        const step = sc.steps[gets] ?? '503';
        gets += 1;
        if (step === '401') return new Response('', { status: 401 });
        if (step === '503') return new Response('down', { status: 503 });
        return Response.json(SAMPLE_QUOTE);
      },
      0,
      undefined,
      undefined,
      { monotonicNow: () => mono, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
    );
    await client.quote('005930', true);
    tokens = 0;
    mono += 61_000;
    armed = true;
    if (sc.ok) {
      await client.quote('005930', true);
    } else {
      await assert.rejects(client.quote('005930', true));
    }
    assert.equal(tokens + gets, sc.expectedTotalHttp);
    assert.ok(tokens + gets <= MAX_TOTAL_READ_HTTP_TRANSMISSIONS);
  }

  assert.match(readFileSync('docs/INFISICAL.md', 'utf8'), /MAX_TOTAL_READ_HTTP_TRANSMISSIONS=4/);
  assert.match(readFileSync('docs/architecture/workbench.md', 'utf8'), /MAX_TOTAL_READ_HTTP_TRANSMISSIONS=4/);
  assert.match(readFileSync('scripts/pilot/checks.json', 'utf8'), /MAX_TOTAL_READ_HTTP_TRANSMISSIONS=4/);
});

test('R3-M2: 인증 경로(/oauth2/tokenP, /oauth2/Approval)는 미등록 error_code·msg_cd를 UNKNOWN_AUTH_ERROR로 치환해 에러·connection·로그 3곳 모두 원문 노출이 0회이며 공식 EGW 인증 코드는 정상 보존한다', async (t) => {
  const UNREGISTERED_CODE = 'SYNTH_LEAK_CODE_999';
  const logLines: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logLines.push(args.map(String).join(' '));
  });

  // 1) 미등록 코드(HTTP 400 error_code 및 HTTP 200 msg_cd) -> tokenP & Approval 양쪽 0회 노출 + UNKNOWN_AUTH_ERROR 치환
  for (const statusAndBody of [
    { status: 400, body: { error_code: UNREGISTERED_CODE, error_description: 'synthetic description' } },
    { status: 200, body: { rt_cd: '1', msg_cd: UNREGISTERED_CODE, msg1: 'synthetic msg1' } },
  ]) {
    logLines.length = 0;
    const tokenClient = new KisClient(
      CREDS,
      async () => Response.json(statusAndBody.body, { status: statusAndBody.status }),
      0,
    );
    let tokenErr: unknown;
    try {
      await tokenClient.quote('005930', true);
    } catch (err) {
      tokenErr = err;
    }
    assert.ok(tokenErr instanceof KisFailure);
    assert.equal(tokenErr.code, UNKNOWN_AUTH_ERROR_CODE);
    assert.match(tokenErr.message, /UNKNOWN_AUTH_ERROR/);
    assert.ok(!tokenErr.message.includes(UNREGISTERED_CODE), 'Error.message에 미등록 코드 원문 노출 금지');

    const conn = tokenClient.connection();
    assert.equal(conn.authentication.failure?.code, UNKNOWN_AUTH_ERROR_CODE);
    assert.ok(!JSON.stringify(conn).includes(UNREGISTERED_CODE), 'connection().authentication.failure에 미등록 코드 노출 금지');

    assert.ok(logLines.length >= 1);
    for (const line of logLines) {
      const parsed = JSON.parse(line) as { msgCode: string | null };
      assert.equal(parsed.msgCode, UNKNOWN_AUTH_ERROR_CODE);
      assert.ok(!line.includes(UNREGISTERED_CODE), '구조화 로그 msgCode에 미등록 코드 노출 금지');
    }

    logLines.length = 0;
    const approvalClient = new KisClient(
      CREDS,
      async () => Response.json(statusAndBody.body, { status: statusAndBody.status }),
      0,
    );
    let approvalErr: unknown;
    try {
      await approvalClient.issueApprovalKey();
    } catch (err) {
      approvalErr = err;
    }
    assert.ok(approvalErr instanceof KisFailure);
    assert.equal(approvalErr.code, UNKNOWN_AUTH_ERROR_CODE);
    assert.match(approvalErr.message, /UNKNOWN_AUTH_ERROR/);
    assert.ok(!approvalErr.message.includes(UNREGISTERED_CODE));
    for (const line of logLines) {
      const parsed = JSON.parse(line) as { msgCode: string | null };
      assert.equal(parsed.msgCode, UNKNOWN_AUTH_ERROR_CODE);
      assert.ok(!line.includes(UNREGISTERED_CODE));
    }
  }

  // 2) 대조군: 공식 KIS 인증 오류 코드(EGW00133, EGW00123, EGW00103)는 allowlist를 통과해 그대로 보존된다.
  for (const officialCode of ['EGW00133', 'EGW00123', 'EGW00103'] as const) {
    assert.equal(ALLOWED_KIS_AUTH_ERROR_CODES.has(officialCode), true);
    logLines.length = 0;
    const officialClient = new KisClient(
      CREDS,
      async () => Response.json({ error_code: officialCode, error_description: 'official' }, { status: 400 }),
      0,
    );
    let caught: unknown;
    try {
      await officialClient.quote('005930', true);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof KisFailure);
    assert.equal(caught.code, officialCode);
    assert.equal(officialClient.connection().authentication.failure?.code, officialCode);
    const parsedLog = JSON.parse(logLines[0]!) as { msgCode: string | null };
    assert.equal(parsedLog.msgCode, officialCode);
  }
});

test('R3-m1: 주문·취소 응답이 HTTP 201과 불완전 영수증을 반환할 때 오류 메타데이터 httpStatus에 실제 상태코드 201이 보존되고 원장은 unknown으로 유지된다', async (t) => {
  const tradeDayMs = Date.parse('2026-12-03T10:30:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: tradeDayMs });

  // 1) KisClient.submit 및 KisClient.cancelAll 직접 메타데이터 검증 (httpStatus === 201)
  const directClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'tok-201', expires_in: 86400 });
      return Response.json({ rt_cd: '0', output: {} }, { status: 201 });
    },
    0,
  );

  await assert.rejects(
    directClient.submit({ requestId: randomUUID(), code: '005930', side: 'buy', qty: 1, price: 70_000 }),
    (err: unknown) => err instanceof KisFailure && err.kind === 'contract' && err.httpStatus === 201,
  );
  await assert.rejects(
    directClient.cancelAll('0001', '12345', () => {}),
    (err: unknown) => err instanceof KisFailure && err.kind === 'contract' && err.httpStatus === 201,
  );

  // 2) PaperBroker.submit 통합 원장 unknown 보존 및 새 ID 차단 확인
  let orderPosts = 0;
  const brokerClient = new KisClient(
    CREDS,
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok-201-paper', expires_in: 86400 });
      if (u.includes('order-cash')) {
        orderPosts += 1;
        return Response.json({ rt_cd: '0', output: {} }, { status: 201 });
      }
      if (u.includes('inquire-balance')) {
        return Response.json({
          rt_cd: '0',
          output1: [],
          output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
        });
      }
      if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
      if (u.includes('inquire-psbl-order')) {
        return Response.json({
          rt_cd: '0',
          output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
        });
      }
      return Response.json({ rt_cd: '0', output1: [] });
    },
    0,
    undefined,
    () => tradeDayMs,
  );

  const store = new Store(':memory:');
  try {
    const broker = new PaperBroker(store, brokerClient);
    const saved = await broker.submit({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 1,
      price: 70_000,
    });
    assert.equal(saved.status, 'unknown');
    assert.equal(orderPosts, 1);

    await assert.rejects(
      broker.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      }),
      (err: unknown) => err instanceof PaperLocalRejectedError,
    );
    assert.equal(orderPosts, 1);
  } finally {
    store.close();
  }
});

test('R4-B1: 주문·취소 확정 거절은 strict allowlist 구조를 만족할 때만 허용되며 중첩 output.receipt·대문자 OUTPUT·미지 키·비어있지 않은 output 값/배열은 모두 unknown으로 보존되어 새 ID 2차 주문을 차단한다', async (t) => {
  const tradeDayMs = Date.parse('2026-12-03T10:40:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: tradeDayMs });

  const disallowedStructures: Array<{ name: string; payload: Record<string, unknown> }> = [
    {
      name: 'output.receipt 중첩 객체',
      payload: {
        rt_cd: '1',
        msg_cd: 'APBK0656',
        output: { receipt: { ODNO: '0000123456', KRX_FWDG_ORD_ORGNO: '91252' } },
      },
    },
    {
      name: 'OUTPUT 대문자 최상위 키 + 영수증',
      payload: {
        rt_cd: '1',
        msg_cd: 'APBK0656',
        OUTPUT: { ODNO: '0000123456', KRX_FWDG_ORD_ORGNO: '91252' },
      },
    },
    {
      name: 'OUTPUT 대문자 최상위 빈 객체',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', OUTPUT: {} },
    },
    {
      name: '미지 최상위 키 extra',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', extra: { foo: 'bar' } },
    },
    {
      name: 'output 내 임의 비공백 문자열 프로퍼티',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: { unknown: '1' } },
    },
    {
      name: 'output 내 숫자 프로퍼티',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: { seq: 0 } },
    },
    {
      name: 'output 비어있지 않은 배열 [{}]',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: [{}] },
    },
    {
      name: 'output 비어있지 않은 배열 [{ ODNO: "1" }]',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: [{ ODNO: '1' }] },
    },
    {
      name: 'output 비공백 문자열 "raw"',
      payload: { rt_cd: '1', msg_cd: 'APBK0656', output: 'raw' },
    },
  ];

  for (const row of disallowedStructures) {
    let orderPosts = 0;
    const client = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok-r4b1', expires_in: 86400 });
        if (u.includes('order-cash')) {
          orderPosts += 1;
          return Response.json(row.payload);
        }
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
        if (u.includes('inquire-psbl-order')) {
          return Response.json({
            rt_cd: '0',
            output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
          });
        }
        return Response.json({ rt_cd: '0', output1: [] });
      },
      0,
      undefined,
      () => tradeDayMs,
    );

    const store = new Store(':memory:');
    try {
      const broker = new PaperBroker(store, client);
      const firstId = randomUUID();
      const first = await broker.submit({
        requestId: firstId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(first.status, 'unknown', `[${row.name}] 미허용 구조는 반드시 unknown이어야 합니다`);
      assert.equal(orderPosts, 1);

      const dup = await broker.submit({
        requestId: firstId,
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(dup.status, 'unknown');
      assert.equal(orderPosts, 1);

      await assert.rejects(
        broker.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
        (err: unknown) => err instanceof PaperLocalRejectedError && /응답 불명|원장/.test(err.message),
        `[${row.name}] 새 ID 매수 재송신이 차단되어야 합니다`,
      );
      assert.equal(orderPosts, 1, `[${row.name}] 주문 POST 합계는 1회여야 합니다`);
    } finally {
      store.close();
    }

    let cancelPosts = 0;
    const cancelClient = new KisClient(
      CREDS,
      async (url) => {
        if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'tok-cancel-r4', expires_in: 86400 });
        cancelPosts += 1;
        return Response.json(row.payload);
      },
      0,
    );
    await assert.rejects(
      cancelClient.cancelAll('0001', '12345', () => {}),
      (err: unknown) => err instanceof KisFailure && !(err instanceof KisRejected) && err.kind === 'contract',
      `[${row.name}] cancelAll에서도 KisFailure(contract)여야 합니다`,
    );
    assert.equal(cancelPosts, 1);
  }

  // 대조군: 허용된 평면 빈 구조({ output: {} }, { output: { ODNO: '  ' } }, { output: [], output1: null, output2: '  ' })는 정상 KisRejected 유지
  const allowedRejectionPayloads: Array<Record<string, unknown>> = [
    { rt_cd: '1', msg_cd: 'APBK0656', msg1: '주문 가능 시간 아님', output: {} },
    { rt_cd: '1', msg_cd: 'APBK0656', output: { ODNO: '  ', KRX_FWDG_ORD_ORGNO: '', ORD_TMD: null } },
    { rt_cd: '1', msg_cd: 'APBK0656', output: [], output1: null, output2: '   ' },
  ];
  for (const allowedPayload of allowedRejectionPayloads) {
    let rejectPhase = true;
    let posts = 0;
    const ctrlClient = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 'tok-ok', expires_in: 86400 });
        if (u.includes('order-cash')) {
          posts += 1;
          return rejectPhase
            ? Response.json(allowedPayload)
            : Response.json({ rt_cd: '0', output: { ODNO: '0011', KRX_FWDG_ORD_ORGNO: '91252' } });
        }
        if (u.includes('inquire-balance')) {
          return Response.json({
            rt_cd: '0',
            output1: [],
            output2: [{ dnca_tot_amt: '10000000', tot_evlu_amt: '10000000' }],
          });
        }
        if (u.includes('inquire-price')) return Response.json(SAMPLE_QUOTE);
        if (u.includes('inquire-psbl-order')) {
          return Response.json({
            rt_cd: '0',
            output: { nrcvb_buy_qty: '100', nrcvb_buy_amt: '10000000', ord_psbl_cash: '10000000' },
          });
        }
        return Response.json({ rt_cd: '0', output1: [] });
      },
      0,
      undefined,
      () => tradeDayMs,
    );
    const store = new Store(':memory:');
    try {
      const broker = new PaperBroker(store, ctrlClient);
      const r1 = await broker.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(r1.status, 'rejected');
      assert.equal(posts, 1);

      rejectPhase = false;
      const r2 = await broker.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      assert.equal(r2.status, 'accepted');
      assert.equal(posts, 2);
    } finally {
      store.close();
    }
  }
});

test('R4-M1: ensureToken·refreshToken은 단일 단조 시계 읽기로 cache(0)·issued(1)·joined(1)을 확정해 만료 경계 시계 틱 점프 및 공유 합류 조건에서도 단일 조회의 총 HTTP 전송이 절대 4회를 넘지 않는다', async () => {
  // 1) ensureToken 직접 검증: cache(httpCost=0, 시계 1회 읽기) / issued(httpCost=1) / joined(httpCost=1) / 예산 0 차단 / 실패 비용 차감
  let clockReads = 0;
  let directMono = 1_000;
  let directTokenPosts = 0;
  let releaseSharedAuth!: () => void;
  const sharedAuthGate = new Promise<void>((r) => {
    releaseSharedAuth = r;
  });
  let holdNextToken = true;

  const unitClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        directTokenPosts += 1;
        if (holdNextToken) {
          holdNextToken = false;
          await sharedAuthGate;
        }
        return Response.json({ access_token: `unit-tok-${directTokenPosts}`, expires_in: 120 });
      }
      return Response.json(SAMPLE_QUOTE);
    },
    0,
    undefined,
    undefined,
    {
      monotonicNow: () => {
        clockReads += 1;
        return directMono;
      },
    },
  );

  // 예산 0으로 호출 시 발급 시작 0회로 즉시 거부
  await assert.rejects(unitClient.ensureToken({ remainingHttpBudget: 0 }));
  assert.equal(directTokenPosts, 0);

  // 첫 호출자(issued, httpCost=1) + 동시 합류 호출자(joined, httpCost=1)
  const pIssued = unitClient.ensureToken({ remainingHttpBudget: 2 });
  const pJoined = unitClient.ensureToken({ remainingHttpBudget: 2 });
  await new Promise((r) => setImmediate(r));
  // 진행 중 공유 발급이 있어도 남은 예산 0인 호출자는 합류하지 않고 즉시 거부
  await assert.rejects(unitClient.ensureToken({ remainingHttpBudget: 0 }));
  releaseSharedAuth();

  const [resIssued, resJoined] = await Promise.all([pIssued, pJoined]);
  assert.deepEqual(resIssued, { token: 'unit-tok-1', source: 'issued', httpCost: 1 });
  assert.deepEqual(resJoined, { token: 'unit-tok-1', source: 'joined', httpCost: 1 });
  assert.equal(directTokenPosts, 1);

  // 캐시 적중 시 monotonicNow를 정확히 1회만 읽고 { source: 'cache', httpCost: 0 } 반환
  clockReads = 0;
  const resCached = await unitClient.ensureToken({ remainingHttpBudget: 0 });
  assert.deepEqual(resCached, { token: 'unit-tok-1', source: 'cache', httpCost: 0 });
  assert.equal(clockReads, 1, '캐시 유효 판정은 단조 시계를 단 1회만 읽어야 합니다');

  // 2) R4-M1 핵심 재현: 캐시된 토큰의 만료 직전(60,999ms) -> 직후(61,001ms) 시계 스텝 경계 + 61s 간격 + 401·503·200
  //    어떤 오프셋에서 만료 경계를 넘더라도 quote('005930', true) 단일 호출의 총 HTTP 전송은 절대 4회를 초과하지 않는다!
  for (const expiryStepCallIndex of [1, 2, 3, 4] as const) {
    let monoValue = 1_000;
    let readCounter = 0;
    let adversarialPhase = false;
    let tokenCalls = 0;
    let getCalls = 0;

    const seamClient = new KisClient(
      CREDS,
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) {
          tokenCalls += 1;
          if (adversarialPhase) {
            monoValue += 61_000;
          }
          return Response.json({ access_token: `seam-tok-${tokenCalls}`, expires_in: 120 }); // lifetimeMs = 60,000ms
        }
        getCalls += 1;
        if (!adversarialPhase) {
          return Response.json(SAMPLE_QUOTE);
        }
        monoValue += 61_000;
        if (getCalls === 1) return new Response('', { status: 401 });
        if (getCalls === 2) return new Response('transient 503', { status: 503 });
        return Response.json(SAMPLE_QUOTE);
      },
      0,
      undefined,
      undefined,
      {
        monotonicNow: () => {
          if (!adversarialPhase) return monoValue;
          readCounter += 1;
          // 지정된 호출 순번 직전까지는 만료 1ms 전(60,999), 해당 순번부터 만료 1ms 후(61,001+)로 점프!
          if (readCounter < expiryStepCallIndex) {
            return 60_999;
          }
          if (monoValue < 61_001) {
            monoValue = 61_001;
          }
          return monoValue;
        },
        retryBackoffMinMs: 0,
        retryBackoffMaxMs: 0,
      },
    );

    // 캐시 토큰 준비 (untilMono = 1_000 + 60_000 = 61_000)
    await seamClient.quote('005930', true);
    assert.equal(tokenCalls, 1);
    tokenCalls = 0;
    getCalls = 0;
    adversarialPhase = true;

    try {
      await seamClient.quote('005930', true);
    } catch {
      // 예산 4회 도달로 503에서 중단된 경우도 정상(핵심 불변식은 총 HTTP <= 4!)
    }

    const totalHttp = tokenCalls + getCalls;
    assert.ok(
      totalHttp <= MAX_TOTAL_READ_HTTP_TRANSMISSIONS,
      `[stepIdx=${expiryStepCallIndex}] 단일 quote 호출의 총 HTTP 전송(${totalHttp} = tokenP ${tokenCalls} + GET ${getCalls})이 4회를 초과했습니다!`,
    );
  }

  // 3) 갱신 경로(refreshToken) 경계 및 공유 발급 합류(joined)에서도 총 HTTP <= 4 엄수 확인
  let joinMono = 1_000;
  let joinTokenCalls = 0;
  let joinGetCalls = 0;
  let releaseBgToken!: () => void;
  const bgTokenGate = new Promise<void>((r) => {
    releaseBgToken = r;
  });
  let holdBgToken = false;

  const joinClient = new KisClient(
    CREDS,
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        joinTokenCalls += 1;
        if (holdBgToken) {
          holdBgToken = false;
          await bgTokenGate;
        }
        joinMono += 61_000;
        return Response.json({ access_token: `jtok-${joinTokenCalls}`, expires_in: 86400 });
      }
      joinGetCalls += 1;
      if (joinGetCalls === 1) return new Response('503 first', { status: 503 });
      return new Response('', { status: 401 });
    },
    0,
    undefined,
    undefined,
    { monotonicNow: () => joinMono, retryBackoffMinMs: 0, retryBackoffMaxMs: 0 },
  );

  // 배경 호출이 tokenP(1)를 시작한 상태에서 대상 quote가 합류(joined, httpCost=1) -> GET 503(2) -> GET 401(3)
  // 이 시점에 남은 예산이 1이므로 갱신 tokenP + 재조회 GET(2회 필요)을 시작하지 않고 총 HTTP 3회(<= 4)로 종료해야 함!
  holdBgToken = true;
  const bgEnsure = joinClient.ensureToken();
  await new Promise((r) => setImmediate(r));
  const targetQuote = joinClient.quote('005930', true);
  releaseBgToken();
  await bgEnsure;
  await assert.rejects(targetQuote);
  assert.equal(joinTokenCalls, 1, '예산 부족 시 갱신 tokenP가 추가 호출되면 안 됩니다');
  assert.equal(joinGetCalls, 2);
  assert.ok(joinTokenCalls + joinGetCalls <= MAX_TOTAL_READ_HTTP_TRANSMISSIONS);
});
