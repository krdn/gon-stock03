import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AccountLeaseManager } from '../server/account-lease.ts';
import { formatKisOrderBlockDetail } from '../server/http.ts';
import {
  DEFAULT_P0_RESERVED_SLOTS,
  DEFAULT_P1_RESERVED_SLOTS,
  DEFAULT_P2_MAX_SLOTS,
  DEFAULT_P3_MAX_SLOTS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  IDEMPOTENT_READ_ENDPOINTS,
  KisClient,
  KisFailure,
  KisNotSent,
  MAX_RATE_LIMIT_COOLDOWN_MS,
  MAX_TOTAL_READ_ATTEMPTS,
  readLimitedText,
} from '../server/kis.ts';
import {
  AUTOPILOT_SUBMIT_CAPABILITY,
  PaperBroker,
  PaperLocalRejectedError,
  type PaperApproval,
} from '../server/paper.ts';
import { redactSensitive, sliceCodePointSafe } from '../server/redact.ts';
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

  // 3) 61초 경과로 토큰 만료 유발 후 P0 긴급 취소 요청 진입
  clockMs += 61_000;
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
