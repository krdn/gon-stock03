import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';

import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import {
  paperAutopilotArmInputSchema,
  type PaperAutopilotArmInput,
} from '../shared/paper-autopilot.ts';
import {
  AutopilotHttpError,
  PaperAutopilot,
} from '../server/autopilot/service.ts';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { P0AlertNotifier } from '../server/notifier.ts';
import { PaperBroker } from '../server/paper.ts';
import {
  Realtime,
  assertPaperKisWsEndpoint,
  type SocketFactory,
} from '../server/realtime.ts';
import { Store } from '../server/store.ts';
import {
  DEFAULT_AUTO_ARM_BASE_URL,
  MAX_HTTP_RESPONSE_BYTES,
  assertLoopbackBaseUrl,
  runPreOpenAutoArm,
  serializeSafeAutoArmResult,
} from '../scripts/pre-open-auto-arm.ts';
import { advanceTick } from '../server/engine.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const SECRET_CANARIES = {
  appKey: 'CANARY_KIS_APP_KEY_9911',
  appSecret: 'CANARY_KIS_APP_SECRET_8822',
  cano: '87654321',
  product: '01',
  htsId: 'CANARY_HTS_USER_7733',
  approvalKey: 'CANARY_WS_APPROVAL_6644',
  accessToken: 'CANARY_BEARER_TOKEN_SECRET_5500',
} as const;

class FakeRealtimeSocket extends EventEmitter {
  sentPayloads: string[] = [];

  send(data: string): void {
    this.sentPayloads.push(data);
  }

  pong(): void {}

  terminate(): void {
    this.emit('close');
  }

  close(): void {
    this.emit('close');
  }

  frame(raw: string): void {
    this.emit('message', Buffer.from(raw), false);
  }

  acknowledgeAll(codes: readonly string[], htsId: string = SECRET_CANARIES.htsId): void {
    for (const code of codes) {
      this.frame(
        JSON.stringify({
          header: { tr_id: 'H0STCNT0', tr_key: code },
          body: { rt_cd: '0' },
        }),
      );
    }
    this.frame(
      JSON.stringify({
        header: { tr_id: 'H0STCNI9', tr_key: htsId },
        body: { rt_cd: '0', output: { key: AES_KEY, iv: AES_IV } },
      }),
    );
    void createCipheriv;
  }
}

function buildConfirmedBars(code: string, beforeDayCompact: string, count = 75): StoredBar[] {
  const endDate = new Date(
    `${beforeDayCompact.slice(0, 4)}-${beforeDayCompact.slice(4, 6)}-${beforeDayCompact.slice(6, 8)}T00:00:00Z`,
  );
  const cursor = new Date(endDate);
  const dates: string[] = [];
  for (let guard = 0; guard < count * 4 + 60 && dates.length < count; guard++) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    const iso = cursor.toISOString().slice(0, 10);
    if (isKrxTradingDay(iso)) {
      dates.push(iso.replaceAll('-', ''));
    }
  }
  dates.reverse();
  return dates.map((date, idx) => {
    const isLast = idx === dates.length - 1;
    const base = 60_000 + idx * 120 + (isLast ? 1_800 : 0);
    const close = Math.round(base / 100) * 100;
    return {
      code,
      date,
      open: close - 200,
      high: close + 200,
      low: close - 400,
      close,
      volume: isLast ? 2_500_000 : 800_000,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-12-02T10:00:00.000Z',
    };
  });
}

const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

function syncTestDateClock(t: TestContext, nowMs: number): void {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

interface AutoArmTestHarnessOptions {
  t: TestContext;
  initialNowMs: number;
  dbPath?: string;
  leaseDir: string;
  sessionDate?: string;
  unconfiguredKis?: boolean;
}

function createAutoArmHarness(opts: AutoArmTestHarnessOptions) {
  let nowMs = opts.initialNowMs;
  syncTestDateClock(opts.t, nowMs);

  const restCalls: Array<{ path: string; method: string; tr: string | null }> = [];
  const sockets: FakeRealtimeSocket[] = [];

  const mockState = {
    cash: 12_345_678,
    totalEquity: 12_345_678,
    positions: [] as Array<{
      pdno: string;
      prdt_name: string;
      hldg_qty: string;
      ord_psbl_qty: string;
      pchs_avg_pric: string;
      prpr: string;
    }>,
    brokerOrders: [] as Array<Record<string, string>>,
  };

  const transport: typeof fetch = async (input, init) => {
    const parsedUrl = new URL(String(input));
    const pathname = parsedUrl.pathname;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    restCalls.push({ path: pathname, method, tr });

    if (pathname === '/oauth2/tokenP') {
      return Response.json({
        access_token: SECRET_CANARIES.accessToken,
        expires_in: 86_400,
      });
    }
    if (pathname === '/oauth2/Approval') {
      return Response.json({
        approval_key: SECRET_CANARIES.approvalKey,
      });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: mockState.positions,
        output2: [
          {
            dnca_tot_amt: String(mockState.cash),
            tot_evlu_amt: String(mockState.totalEquity),
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({
        rt_cd: '0',
        output1: mockState.brokerOrders,
      });
    }
    if (pathname.endsWith('/inquire-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: '70000',
          prdy_ctrt: '1.25',
          stck_mxpr: '91000',
          stck_llam: '49000',
          aspr_unit: '100',
          temp_stop_yn: 'N',
          acml_vol: '1500000',
          bstp_kor_isnm: '반도체',
          sltr_yn: 'N',
          stck_shrn_iscd: code,
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      const output1: Record<string, string> = { aspr_acpt_hour: '100000' };
      for (let i = 1; i <= 10; i++) {
        output1[`askp${i}`] = String(70_000 + (i - 1) * 100);
        output1[`askp_rsqn${i}`] = '30';
        output1[`bidp${i}`] = String(69_900 - (i - 1) * 100);
        output1[`bidp_rsqn${i}`] = '30';
      }
      return Response.json({ rt_cd: '0', output1 });
    }
    if (pathname.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: {
          nrcvb_buy_qty: '100',
          nrcvb_buy_amt: String(mockState.cash),
          ord_psbl_cash: String(mockState.cash),
        },
      });
    }
    if (pathname.endsWith('/inquire-component-stock-price')) {
      return Response.json({
        rt_cd: '0',
        output2: [
          { stck_shrn_iscd: '005930', etf_cnfg_issu_rlim: '50' },
          { stck_shrn_iscd: '000660', etf_cnfg_issu_rlim: '50' },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-itemchartprice')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '069500';
      const from = parsedUrl.searchParams.get('FID_INPUT_DATE_1') ?? '20261001';
      const to = parsedUrl.searchParams.get('FID_INPUT_DATE_2') ?? '20261203';
      const bars = buildConfirmedBars(code, '20261204', 80).filter(
        (b) => b.date >= from && b.date <= to,
      );
      return Response.json({
        rt_cd: '0',
        output2: bars.map((b) => ({
          stck_bsop_date: b.date,
          stck_oprc: String(b.open),
          stck_hgpr: String(b.high),
          stck_lwpr: String(b.low),
          stck_clpr: String(b.close),
          acml_vol: String(b.volume),
        })),
      });
    }
    throw new Error(`Unexpected mock KIS endpoint: ${pathname}`);
  };

  const store = new Store(opts.dbPath ?? ':memory:', {
    now: () => nowMs,
    leaseOptions: {
      now: () => nowMs,
      leaseDir: opts.leaseDir,
    },
  });
  store.update((s) => {
    s.risk.maxOrder = 2_000_000;
    s.risk.maxPosition = 5_000_000;
  });
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'https://new.real.download.dws.co.kr/common/master/kospi_code.mst.zip',
      sha256: 'a'.repeat(64),
      collectedAt: '2026-12-02T08:00:00.000Z',
      rows: [
        {
          code: '069500',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
          sector: '지수',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
          tradingHalted: false,
          liquidation: false,
        },
        {
          code: '000660',
          isin: 'KR7000660001',
          name: 'SK하이닉스',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);

  const bars005930 = buildConfirmedBars('005930', '20261203', 75);
  store.saveMorningScanSymbol('005930', bars005930.at(-1)!.date, 'cal-hash-v1', 'passed', bars005930);

  const kis = new KisClient(
    opts.unconfiguredKis
      ? { key: '', secret: '', account: '', product: '' }
      : {
          key: SECRET_CANARIES.appKey,
          secret: SECRET_CANARIES.appSecret,
          account: SECRET_CANARIES.cano,
          product: SECRET_CANARIES.product,
        },
    transport,
    0,
    undefined,
    () => nowMs,
  );

  const paper = new PaperBroker(store, kis);
  const market = new MarketData(store, kis, fetch, () => false);
  const sync = new MarketDataSync(store, kis, market, () => false);
  const sessionDate = opts.sessionDate ?? '2026-12-03';
  const rtConfig = {
    approvalKey: '',
    htsId: SECRET_CANARIES.htsId,
    session: {
      date: sessionDate,
      open: '09:00',
      close: '15:30',
      verified: true as const,
    },
  };
  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeRealtimeSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;

  const realtime = new Realtime(store, paper, rtConfig, connect, () => nowMs);
  const notifier = new P0AlertNotifier({
    now: () => nowMs,
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper,
    realtime,
    sync,
    dedicatedRun: false,
    now: () => nowMs,
    notifier,
  });

  const setNow = (nextMs: number) => {
    nowMs = nextMs;
    syncTestDateClock(opts.t, nowMs);
  };

  const closeAll = async () => {
    autopilot.close();
    realtime.stop(true);
    await notifier.close(500);
    await kis.close();
    try {
      store.close();
    } catch {
      // 이미 server.close()에서 닫힌 경우 무시
    }
  };

  return {
    store,
    kis,
    paper,
    realtime,
    autopilot,
    restCalls,
    sockets,
    mockState,
    rtConfig,
    connect,
    now: () => nowMs,
    setNow,
    closeAll,
  };
}

function seedUnapprovedMorningReport(store: Store, account: string, day: string, equity = 12_345_678) {
  const createdAt = `${day}T08:30:00.000+09:00`;
  store.saveMorning(account, {
    id: `morning-${day}-${randomUUID().slice(0, 8)}`,
    day,
    createdAt,
    cutoff: createdAt,
    cash: equity,
    equity,
    holdings: [],
    conclusion: '#423 장전 관찰용 미승인 보고서',
    exposureComplete: true,
    universe: 2,
    evaluated: 2,
    watch: [],
    candidates: [],
    retainedCash: equity,
    dailyLoss: 300_000,
    indicators: [],
    news: [],
    gaps: [],
    approvalBlocked: false,
    approvalBlockReasons: [],
    approvedAt: null,
  });
}

test('1. paperAutopilotArmInputSchema 하위 호환 및 3종 Fail-Closed 선택 필드 스키마 검증', () => {
  assert.deepEqual(paperAutopilotArmInputSchema.parse(undefined), {
    adoptExistingHoldings: [],
  });
  assert.deepEqual(paperAutopilotArmInputSchema.parse({}), {
    adoptExistingHoldings: [],
  });
  assert.deepEqual(
    paperAutopilotArmInputSchema.parse({
      expectedRevision: 2,
      adoptExistingHoldings: ['005930'],
    }),
    {
      expectedRevision: 2,
      adoptExistingHoldings: ['005930'],
    },
  );

  const strictGuardInput: PaperAutopilotArmInput = paperAutopilotArmInputSchema.parse({
    expectedRevision: 4,
    requirePaperAccount: true,
    expectedExecutionMode: 'live_paper',
    requirePreOpenWindow: true,
  });
  assert.equal(strictGuardInput.requirePaperAccount, true);
  assert.equal(strictGuardInput.expectedExecutionMode, 'live_paper');
  assert.equal(strictGuardInput.requirePreOpenWindow, true);

  assert.throws(() =>
    paperAutopilotArmInputSchema.parse({
      requirePaperAccount: false,
    }),
  );
  assert.throws(() =>
    paperAutopilotArmInputSchema.parse({
      expectedExecutionMode: 'real_live',
    }),
  );
  assert.throws(() =>
    paperAutopilotArmInputSchema.parse({
      unknownField: true,
    }),
  );
});

test('2. 서버 arm() 최상단 3중 가드: 이미 armed && !protectiveOnlyLatch 기무장 상태에서도 불일치 시 200 조기 반환을 우회하지 않고 즉시 409로 거부한다', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-auto-arm-armed-bypass-'));
  const h = createAutoArmHarness({
    t,
    initialNowMs: Date.parse('2026-12-03T08:40:00+09:00'),
    leaseDir: join(root, 'leases'),
  });
  try {
    const initialSnap = await h.autopilot.arm({
      expectedRevision: h.store.autopilotConfig().revision,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
    assert.equal(initialSnap.armed, true);
    assert.equal(initialSnap.protectiveOnlyLatch, false);
    assert.equal(initialSnap.phase, 'pre_open_ready');

    const callsAfterInitialArm = h.restCalls.length;

    // (2-a) expectedExecutionMode 불일치: 이미 armed(live_paper) 상태에서 shadow를 기대하면 200이 아닌 409 EXECUTION_MODE_MISMATCH
    await assert.rejects(
      () =>
        h.autopilot.arm({
          expectedExecutionMode: 'shadow',
        }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'EXECUTION_MODE_MISMATCH',
    );
    assert.equal(h.restCalls.length, callsAfterInitialArm, '가드 거부 시 추가 KIS 호출이 0회여야 한다');

    // (2-b) requirePaperAccount 이중 검증 1: connection().mode !== 'paper' 변조 시 기무장 상태여도 409 PAPER_ONLY_GUARD_FAILED
    const origConnection = h.kis.connection.bind(h.kis);
    (h.kis as unknown as { connection: () => unknown }).connection = () => ({
      ...origConnection(),
      mode: 'live',
    });
    try {
      await assert.rejects(
        () =>
          h.autopilot.arm({
            requirePaperAccount: true,
          }),
        (err: unknown) =>
          err instanceof AutopilotHttpError &&
          err.status === 409 &&
          err.reasonCode === 'PAPER_ONLY_GUARD_FAILED',
      );
    } finally {
      h.kis.connection = origConnection;
    }

    // (2-c) requirePaperAccount 이중 검증 2: mode === 'paper'여도 REST 엔드포인트가 실전 도메인이면 assertPaperKisRestEndpoint 실패 -> 409 PAPER_ONLY_GUARD_FAILED
    const origRestBaseOrigin = (h.kis as unknown as { restBaseOrigin?: () => string }).restBaseOrigin?.bind(h.kis);
    (h.kis as unknown as { restBaseOrigin: () => string }).restBaseOrigin = () =>
      'https://openapi.koreainvestment.com:9443';
    try {
      await assert.rejects(
        () =>
          h.autopilot.arm({
            requirePaperAccount: true,
          }),
        (err: unknown) =>
          err instanceof AutopilotHttpError &&
          err.status === 409 &&
          err.reasonCode === 'PAPER_ONLY_GUARD_FAILED',
      );
    } finally {
      if (origRestBaseOrigin) {
        (h.kis as unknown as { restBaseOrigin: () => string }).restBaseOrigin = origRestBaseOrigin;
      }
    }

    // (2-d) requirePreOpenWindow: 기무장 상태에서 09:00:01 KST 진입 후 호출 시 200 멱등 반환하지 않고 409 PRE_OPEN_WINDOW_EXPIRED
    h.setNow(Date.parse('2026-12-03T09:00:01+09:00'));
    await assert.rejects(
      () =>
        h.autopilot.arm({
          requirePreOpenWindow: true,
        }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'PRE_OPEN_WINDOW_EXPIRED',
    );
    assert.equal(h.restCalls.length, callsAfterInitialArm);
    assert.equal(h.autopilot.isArmed(), true, '잘못된 재요청 거부가 기존 정식 무장 세션을 해제해서는 안 된다');
  } finally {
    await h.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('3. 서버 arm() 시각 창 외(08:30:00 KST · 09:00:01 KST · 주말 · 공휴일 · 달력 stale) 거부 및 기존 클라이언트 하위 호환·멱등 0회 KIS 재호출 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-auto-arm-window-guards-'));
  const h = createAutoArmHarness({
    t,
    initialNowMs: Date.parse('2026-12-03T08:30:00+09:00'),
    leaseDir: join(root, 'leases'),
  });
  try {
    // 08:30:00 KST (< 08:35:00 KST) -> 409 PRE_OPEN_WINDOW_EXPIRED
    await assert.rejects(
      () => h.autopilot.arm({ requirePreOpenWindow: true }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'PRE_OPEN_WINDOW_EXPIRED',
    );
    assert.equal(h.restCalls.length, 0, '가드 거부 시 Lease·KIS 호출 전에 차단되어야 한다');

    // 09:00:01 KST (>= 09:00:00 KST) -> 409 PRE_OPEN_WINDOW_EXPIRED
    h.setNow(Date.parse('2026-12-03T09:00:01+09:00'));
    await assert.rejects(
      () => h.autopilot.arm({ requirePreOpenWindow: true }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'PRE_OPEN_WINDOW_EXPIRED',
    );
    assert.equal(h.restCalls.length, 0);

    // 주말(토요일 08:40:00 KST) -> 409 PRE_OPEN_WINDOW_EXPIRED
    h.setNow(Date.parse('2026-12-05T08:40:00+09:00'));
    await assert.rejects(
      () => h.autopilot.arm({ requirePreOpenWindow: true }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'PRE_OPEN_WINDOW_EXPIRED',
    );

    // 평일 공휴일(성탄절 2026-12-25 08:40:00 KST) -> 409 PRE_OPEN_WINDOW_EXPIRED
    h.setNow(Date.parse('2026-12-25T08:40:00+09:00'));
    await assert.rejects(
      () => h.autopilot.arm({ requirePreOpenWindow: true }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'PRE_OPEN_WINDOW_EXPIRED',
    );

    // 달력 stale(2028-01-03 08:40:00 KST) -> 409 PRE_OPEN_WINDOW_EXPIRED (halt 전 최상단 차단)
    h.setNow(Date.parse('2028-01-03T08:40:00+09:00'));
    await assert.rejects(
      () => h.autopilot.arm({ requirePreOpenWindow: true }),
      (err: unknown) =>
        err instanceof AutopilotHttpError &&
        err.status === 409 &&
        err.reasonCode === 'PRE_OPEN_WINDOW_EXPIRED',
    );
    assert.equal(h.restCalls.length, 0);

    // 기존 클라이언트 하위 호환: 08:30:00 KST에도 requirePreOpenWindow 미전송({}) 시 정상 무장
    h.setNow(Date.parse('2026-12-03T08:30:00+09:00'));
    const legacySnap = await h.autopilot.arm({});
    assert.equal(legacySnap.armed, true);
    assert.equal(legacySnap.phase, 'pre_open_ready');
    h.autopilot.disarm({ reason: '하위 호환 확인 후 해제' });

    // 08:40:00 KST 정식 무장 후 동일 08:40 창 내 정상 파라미터 재호출 시 KIS 재호출 0회 200 멱등 반환
    h.setNow(Date.parse('2026-12-03T08:40:00+09:00'));
    const rev = h.store.autopilotConfig().revision;
    const snap1 = await h.autopilot.arm({
      expectedRevision: rev,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
    assert.equal(snap1.armed, true);
    assert.equal(snap1.phase, 'pre_open_ready');

    const restCountAfterFirstArm = h.restCalls.length;
    h.setNow(Date.parse('2026-12-03T08:40:10+09:00'));
    const snap2 = await h.autopilot.arm({
      expectedRevision: h.store.autopilotConfig().revision,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
    assert.equal(snap2.armed, true);
    assert.equal(snap2.phase, 'pre_open_ready');
    assert.equal(
      h.restCalls.length,
      restCountAfterFirstArm,
      '이미 pre_open_ready 정식 무장 상태에서 정상 파라미터 재호출 시 KIS 재호출이 0회여야 한다',
    );
  } finally {
    await h.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('4. D일 protective_only -> D+1일 08:40 arm() 호출 시 정식 pre_open_ready 승격 및 protectiveOnlyLatch === false 전환 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-auto-arm-protective-promote-'));
  const dbPath = join(root, 'workspace.sqlite');
  const leaseDir = join(root, 'leases');
  mkdirSync(leaseDir, { recursive: true });

  // 1) D일(2026-12-03) 무장 + 관리 보유 포지션 영속 DB 준비 후 비정상 종료 시뮬레이션
  const d1ArmedIso = '2026-12-03T10:00:00.000+09:00';
  {
    const seedH = createAutoArmHarness({
      t,
      initialNowMs: Date.parse(d1ArmedIso),
      dbPath,
      leaseDir,
    });
    const account = seedH.kis.accountFingerprint();
    const cfg = seedH.store.autopilotConfig();
    seedH.store.updateAutopilotPolicy(cfg.revision, {
      protectiveResumeOnRestart: true,
      executionMode: 'live_paper',
    });
    seedH.store.setAutopilotArmedState(true, new Date(Date.parse(d1ArmedIso)).toISOString(), {
      armedDay: '2026-12-03',
      sessionId: 'prior-d1-session',
      clearHalt: true,
    });
    seedH.store.saveAutopilotPosition(account, {
      code: '005930',
      name: '삼성전자',
      kind: 'stock',
      qty: 5,
      sellableQty: 5,
      averagePrice: 70_000,
      currentPrice: 70_000,
      highestPrice: 70_000,
      atrValue: 1_000,
      stopLossPrice: 67_550,
      chandelierStopPrice: 67_500,
      effectiveStopPrice: 67_550,
      takeProfitPrice: 75_600,
      distanceToStopPct: 3.5,
      entryDay: '2026-12-03',
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: 5,
      updatedAt: new Date(Date.parse(d1ArmedIso)).toISOString(),
    });
    seedH.store.setPositionOwnerQty(
      account,
      '005930',
      'autopilot',
      5,
      new Date(Date.parse(d1ArmedIso)).toISOString(),
    );
    seedH.autopilot.close();
    seedH.realtime.stop(true);
    await seedH.kis.close();
    seedH.store.close();
  }

  // 2) D일(2026-12-03 10:15 KST) 재기동 -> evaluateStartupProtectiveResume으로 protective_only 진입
  const h = createAutoArmHarness({
    t,
    initialNowMs: Date.parse('2026-12-03T10:15:00+09:00'),
    dbPath,
    leaseDir,
  });
  h.mockState.positions = [
    {
      pdno: '005930',
      prdt_name: '삼성전자',
      hldg_qty: '5',
      ord_psbl_qty: '5',
      pchs_avg_pric: '70000',
      prpr: '70000',
    },
  ];
  try {
    const resumeEval = await h.autopilot.evaluateStartupProtectiveResumeInternal();
    assert.equal(resumeEval.outcome, 'entered_protective_only');
    assert.equal(h.autopilot.snapshot().armed, true);
    assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);
    assert.equal(h.autopilot.snapshot().phase, 'protective_only');
    assert.equal(h.autopilot.snapshot().effectiveLimits.ledgerBuyAllowed, false);

    // 3) D+1일(2026-12-04 08:40:00 KST) 자동 무장 파라미터로 arm() 호출 -> pre_open_ready 정식 승격!
    h.setNow(Date.parse('2026-12-04T08:40:00+09:00'));
    const promoted = await h.autopilot.arm({
      expectedRevision: h.store.autopilotConfig().revision,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
    assert.equal(promoted.armed, true);
    assert.equal(promoted.protectiveOnlyLatch, false);
    assert.equal(promoted.phase, 'pre_open_ready');
    assert.equal(promoted.day, '2026-12-04');
    assert.equal(promoted.effectiveLimits.ledgerBuyAllowed, true);
  } finally {
    await h.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('5. 미승인 morning_reports 존재(#423 08:30 장전 관찰 리포트 연계) 시 08:40 arm() 200 성공 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-auto-arm-unapproved-morning-'));
  const h = createAutoArmHarness({
    t,
    initialNowMs: Date.parse('2026-12-03T08:40:00+09:00'),
    leaseDir: join(root, 'leases'),
  });
  try {
    const account = h.kis.accountFingerprint();
    seedUnapprovedMorningReport(h.store, account, '2026-12-03');

    const snap = await h.autopilot.arm({
      expectedRevision: h.store.autopilotConfig().revision,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
    assert.equal(snap.armed, true);
    assert.equal(snap.phase, 'pre_open_ready');
    assert.equal(snap.protectiveOnlyLatch, false);
    assert.equal(snap.effectiveLimits.ledgerBuyAllowed, true);
  } finally {
    await h.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('6. pre-open-auto-arm.ts 사전 게이트: 주말·공휴일 SKIPPED_NON_TRADING_DAY(exit 0, HTTP 0건), 달력 stale CALENDAR_STALE(exit 1, HTTP 0건), 시각 창 외(exit 1, HTTP 0건), 비루프백 차단', async () => {
  let fetchCount = 0;
  const unexpectedFetch: typeof fetch = async () => {
    fetchCount += 1;
    throw new Error('사전 게이트에서 HTTP 요청이 발생해서는 안 된다');
  };

  // 주말(토요일)
  const weekend = await runPreOpenAutoArm({
    nowMs: Date.parse('2026-12-05T08:40:00+09:00'),
    fetch: unexpectedFetch,
  });
  assert.equal(weekend.exitCode, 0);
  assert.equal(weekend.status, 'SKIPPED_NON_TRADING_DAY');
  assert.equal(weekend.httpRequests, 0);
  assert.equal(fetchCount, 0);

  // 평일 공휴일(성탄절)
  const holiday = await runPreOpenAutoArm({
    nowMs: Date.parse('2026-12-25T08:40:00+09:00'),
    fetch: unexpectedFetch,
  });
  assert.equal(holiday.exitCode, 0);
  assert.equal(holiday.status, 'SKIPPED_NON_TRADING_DAY');
  assert.equal(holiday.httpRequests, 0);
  assert.equal(fetchCount, 0);

  // 달력 stale(2028년)
  const stale = await runPreOpenAutoArm({
    nowMs: Date.parse('2028-01-03T08:40:00+09:00'),
    fetch: unexpectedFetch,
  });
  assert.equal(stale.exitCode, 1);
  assert.equal(stale.status, 'CALENDAR_STALE');
  assert.equal(stale.httpRequests, 0);
  assert.equal(fetchCount, 0);

  // 시각 창 [08:35:00, 08:55:00) 범위 밖: 08:34:59, 08:55:00(상한 미포함), 09:00:01
  for (const outTime of [
    '2026-12-03T08:30:00+09:00',
    '2026-12-03T08:34:59+09:00',
    '2026-12-03T08:55:00+09:00',
    '2026-12-03T09:00:01+09:00',
  ]) {
    const outRes = await runPreOpenAutoArm({
      nowMs: Date.parse(outTime),
      fetch: unexpectedFetch,
    });
    assert.equal(outRes.exitCode, 1, `${outTime}은 exit 1이어야 한다`);
    assert.equal(outRes.status, 'OUTSIDE_PRE_OPEN_WINDOW');
    assert.equal(outRes.httpRequests, 0);
    assert.equal(fetchCount, 0);
  }

  // 비루프백 baseUrl 차단 (127.0.0.1 강제)
  assert.equal(DEFAULT_AUTO_ARM_BASE_URL, 'http://127.0.0.1:4304');
  assert.equal(assertLoopbackBaseUrl('http://127.0.0.1:4304'), 'http://127.0.0.1:4304');
  for (const badUrl of [
    'http://192.168.0.5:4304',
    'http://0.0.0.0:4304',
    'https://openapivts.koreainvestment.com:29443',
    'http://localhost:4304',
    'http://user:pass@127.0.0.1:4304',
  ]) {
    const badRes = await runPreOpenAutoArm({
      baseUrl: badUrl,
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: unexpectedFetch,
    });
    assert.equal(badRes.exitCode, 1, `${badUrl}은 차단되어야 한다`);
    assert.equal(badRes.status, 'INVALID_BASE_URL');
    assert.equal(fetchCount, 0);
  }
});

test('7. pre-open-auto-arm.ts HTTP 시퀀스: 1차 사전검증 -> /api/kis/check -> 최신 revision 재조회 -> 3대 Fail-Closed 필드 강제 전송 · 409 REVISION_CONFLICT 1회 제한 재시도 · 사후 ARMED_READY vs ARMED_DEGRADED 구분 검증', async () => {
  const makeHealthyState = (overrides?: {
    revision?: number;
    configured?: boolean;
    mode?: string;
    executionMode?: string;
    riskHalted?: boolean;
    buyHaltLocked?: boolean;
    calendarFresh?: boolean;
    unresolvedCount?: number;
    armed?: boolean;
    protectiveOnlyLatch?: boolean;
    ledgerBuyAllowed?: boolean;
    baselineUnverified?: boolean;
    message?: string;
  }) => ({
    revision: 10,
    risk: { halted: overrides?.riskHalted ?? false },
    connection: {
      configured: overrides?.configured ?? true,
      mode: overrides?.mode ?? 'paper',
      connected: true,
      authentication: { phase: 'ready' },
      balance: { cash: 99_888_777, totalEquity: 99_888_777, positions: [] },
    },
    paperRisk: { unresolvedCount: overrides?.unresolvedCount ?? 0 },
    executionBuyHalt: { locked: overrides?.buyHaltLocked ?? false },
    autopilot: {
      revision: overrides?.revision ?? 3,
      armed: overrides?.armed ?? false,
      phase: overrides?.armed
        ? overrides?.protectiveOnlyLatch
          ? 'protective_only'
          : 'pre_open_ready'
        : 'disarmed',
      protectiveOnlyLatch: overrides?.protectiveOnlyLatch ?? false,
      calendarFresh: overrides?.calendarFresh ?? true,
      policy: { executionMode: overrides?.executionMode ?? 'live_paper' },
      effectiveLimits: {
        ledgerBuyAllowed: overrides?.ledgerBuyAllowed ?? true,
      },
      ...(overrides?.baselineUnverified !== undefined
        ? { baselineUnverified: overrides.baselineUnverified }
        : {}),
      events: [],
      signalBook: { subscribedCodes: ['005930'], candidates: [{ code: '005930' }] },
      message: overrides?.message ?? '정상 대기',
    },
  });

  // (7-a) 7대 사전 검증 중 하나라도 불일치하면 /api/kis/check 및 /api/autopilot/arm 호출 없이 즉시 exit 1
  for (const badPrecheck of [
    { configured: false },
    { mode: 'live' },
    { executionMode: 'shadow' },
    { riskHalted: true },
    { buyHaltLocked: true },
    { calendarFresh: false },
    { unresolvedCount: 1 },
  ]) {
    const calls: string[] = [];
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
        return Response.json(makeHealthyState(badPrecheck));
      },
    });
    assert.equal(res.exitCode, 1);
    assert.deepEqual(calls, ['GET /api/state'], '사전 검증 실패 시 추가 POST가 0건이어야 한다');
  }

  // (7-b) 409 REVISION_CONFLICT 1회 제한 재시도 성공 + 3개 Fail-Closed 필드 및 최신 expectedRevision 전송 검증
  {
    const recordedRequests: Array<{
      method: string;
      path: string;
      headers: Headers;
      body: unknown;
      hasAbortSignal: boolean;
    }> = [];
    let stateGetSeq = 0;
    let armPostSeq = 0;

    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        recordedRequests.push({
          method,
          path: url.pathname,
          headers,
          body,
          hasAbortSignal: Boolean(init?.signal),
        });

        if (method === 'GET' && url.pathname === '/api/state') {
          stateGetSeq += 1;
          if (stateGetSeq === 1) return Response.json(makeHealthyState({ revision: 3, armed: false }));
          if (stateGetSeq === 2) return Response.json(makeHealthyState({ revision: 4, armed: false }));
          if (stateGetSeq === 3) return Response.json(makeHealthyState({ revision: 5, armed: false }));
          return Response.json(
            makeHealthyState({
              revision: 5,
              armed: true,
              protectiveOnlyLatch: false,
              ledgerBuyAllowed: true,
              baselineUnverified: false,
            }),
          );
        }
        if (method === 'POST' && url.pathname === '/api/kis/check') {
          return Response.json({
            connection: {
              configured: true,
              mode: 'paper',
              connected: true,
              authentication: { phase: 'ready' },
            },
          });
        }
        if (method === 'POST' && url.pathname === '/api/autopilot/arm') {
          armPostSeq += 1;
          if (armPostSeq === 1) {
            return Response.json(
              { code: 'REVISION_CONFLICT', error: '리비전 경합', currentRevision: 5 },
              { status: 409 },
            );
          }
          return Response.json({
            autopilot: makeHealthyState({ revision: 5, armed: true }).autopilot,
          });
        }
        throw new Error(`Unexpected request: ${method} ${url.pathname}`);
      },
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.status, 'ARMED_READY');
    assert.equal(res.armAttempts, 2);
    assert.ok(
      recordedRequests.every((r) => r.hasAbortSignal),
      '모든 HTTP 요청에 AbortSignal.timeout이 부여되어야 한다',
    );

    const kisCheckReq = recordedRequests.find((r) => r.path === '/api/kis/check')!;
    assert.equal(kisCheckReq.headers.get('x-workbench'), 'local');
    assert.equal(kisCheckReq.headers.get('origin'), 'http://127.0.0.1:4304');
    assert.deepEqual(kisCheckReq.body, {});

    const armReqs = recordedRequests.filter((r) => r.path === '/api/autopilot/arm');
    assert.equal(armReqs.length, 2);
    assert.deepEqual(armReqs[0]!.body, {
      expectedRevision: 4,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
    assert.deepEqual(armReqs[1]!.body, {
      expectedRevision: 5,
      requirePaperAccount: true,
      expectedExecutionMode: 'live_paper',
      requirePreOpenWindow: true,
    });
  }

  // (7-c) REVISION_CONFLICT 2회 연속 발생 시 무한 재시도 없이 최대 1회 재시도(총 2회 시도) 후 exit 1 종료
  {
    let armPostCount = 0;
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.pathname === '/api/state') {
          return Response.json(makeHealthyState({ revision: 7 + armPostCount, armed: false }));
        }
        if (method === 'POST' && url.pathname === '/api/kis/check') {
          return Response.json({
            connection: {
              configured: true,
              mode: 'paper',
              connected: true,
              authentication: { phase: 'ready' },
            },
          });
        }
        if (method === 'POST' && url.pathname === '/api/autopilot/arm') {
          armPostCount += 1;
          return Response.json({ code: 'REVISION_CONFLICT', error: '계속 경합' }, { status: 409 });
        }
        throw new Error('Unexpected');
      },
    });
    assert.equal(res.exitCode, 1);
    assert.equal(armPostCount, 2, '최대 1회 재시도(총 2회 arm 호출) 후 즉시 종료해야 한다');
  }

  // (7-c2) 1차 REVISION_CONFLICT 직후 시계가 08:55:00 KST 경계를 넘으면 재시도 없이(총 1회 arm 호출) OUTSIDE_PRE_OPEN_WINDOW로 종료
  {
    let dynamicNow = Date.parse('2026-12-03T08:54:59+09:00');
    let armPostCount = 0;
    const res = await runPreOpenAutoArm({
      now: () => dynamicNow,
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.pathname === '/api/state') {
          return Response.json(makeHealthyState({ revision: 9, armed: false }));
        }
        if (method === 'POST' && url.pathname === '/api/kis/check') {
          return Response.json({
            connection: {
              configured: true,
              mode: 'paper',
              connected: true,
              authentication: { phase: 'ready' },
            },
          });
        }
        if (method === 'POST' && url.pathname === '/api/autopilot/arm') {
          armPostCount += 1;
          dynamicNow = Date.parse('2026-12-03T08:55:00+09:00');
          return Response.json({ code: 'REVISION_CONFLICT', error: '창 종료 직전 경합' }, { status: 409 });
        }
        throw new Error('Unexpected');
      },
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.status, 'OUTSIDE_PRE_OPEN_WINDOW');
    assert.equal(armPostCount, 1, '시각 창 만료 후에는 REVISION_CONFLICT 재시도를 수행하면 안 된다');
  }

  // (7-d) 사후 GET /api/state 실효 검증: 200 OK 직후에도 ledgerBuyAllowed=false / baselineUnverified=true / protectiveOnlyLatch=true 시 ARMED_DEGRADED (exit 1)
  for (const degradedCase of [
    { label: 'ledgerBuyAllowed=false', overrides: { armed: true, ledgerBuyAllowed: false } },
    {
      label: 'baselineUnverified=true (명시 필드)',
      overrides: { armed: true, ledgerBuyAllowed: true, baselineUnverified: true },
    },
    {
      label: 'baselineUnverified (메시지 감지)',
      overrides: {
        armed: true,
        ledgerBuyAllowed: false,
        message: '실시간 감시 중 · 개장 기준자산 미검증(baselineUnverified)으로 신규 매수를 보류합니다.',
      },
    },
    {
      label: 'protectiveOnlyLatch=true',
      overrides: { armed: true, ledgerBuyAllowed: true, protectiveOnlyLatch: true },
    },
  ]) {
    let stateReads = 0;
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.pathname === '/api/state') {
          stateReads += 1;
          if (stateReads <= 2) return Response.json(makeHealthyState({ revision: 3, armed: false }));
          return Response.json(makeHealthyState({ revision: 3, ...degradedCase.overrides }));
        }
        if (method === 'POST' && url.pathname === '/api/kis/check') {
          return Response.json({
            connection: {
              configured: true,
              mode: 'paper',
              connected: true,
              authentication: { phase: 'ready' },
            },
          });
        }
        if (method === 'POST' && url.pathname === '/api/autopilot/arm') {
          return Response.json({ autopilot: { armed: true } });
        }
        throw new Error('Unexpected');
      },
    });
    assert.equal(res.exitCode, 1, `${degradedCase.label} 케이스는 exit 1이어야 한다`);
    assert.equal(res.status, 'ARMED_DEGRADED', `${degradedCase.label} 케이스는 ARMED_DEGRADED여야 한다`);
  }
});

test('8. 실제 로컬 루프백 HTTP 서버(makeServer) 종단 간 무장 검증 및 보안 출력 불변식(계좌번호·잔고금액·앱키·시크릿·토큰 원문 0건)', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-auto-arm-e2e-loopback-'));
  const h = createAutoArmHarness({
    t,
    initialNowMs: Date.parse('2026-12-03T08:40:00+09:00'),
    leaseDir: join(root, 'leases'),
  });
  const server = makeServer(
    h.store,
    h.kis,
    [0],
    undefined,
    { config: h.rtConfig, connect: h.connect, now: h.now },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const account = h.kis.accountFingerprint();
    seedUnapprovedMorningReport(h.store, account, '2026-12-03', h.mockState.totalEquity);

    const loggedLines: string[] = [];
    const result = await runPreOpenAutoArm({
      baseUrl,
      nowMs: h.now(),
      logFn: (line) => loggedLines.push(line),
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.status, 'ARMED_READY');
    assert.equal(result.armed, true);
    assert.equal(result.ledgerBuyAllowed, true);
    assert.equal(result.protectiveOnlyLatch, false);
    assert.equal(result.baselineUnverified, false);
    assert.equal(loggedLines.length, 1);

    // 서버에 실제로 무장되었는지 확인
    assert.equal(server.autopilot.isArmed(), true);
    assert.equal(server.autopilot.snapshot().phase, 'pre_open_ready');

    // 이미 기무장(pre_open_ready) 상태인 실제 HTTP 서버에서도 2차 가드 불일치 시 200이 아닌 409 JSON 반환 검증
    const mismatchHttp = await fetch(`${baseUrl}/api/autopilot/arm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-Workbench': 'local',
      },
      body: JSON.stringify({ expectedExecutionMode: 'shadow' }),
    });
    assert.equal(mismatchHttp.status, 409);
    assert.equal(((await mismatchHttp.json()) as { code?: string }).code, 'EXECUTION_MODE_MISMATCH');

    h.setNow(Date.parse('2026-12-03T09:00:01+09:00'));
    const expiredHttp = await fetch(`${baseUrl}/api/autopilot/arm`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: baseUrl,
        'X-Workbench': 'local',
      },
      body: JSON.stringify({ requirePreOpenWindow: true }),
    });
    assert.equal(expiredHttp.status, 409);
    assert.equal(((await expiredHttp.json()) as { code?: string }).code, 'PRE_OPEN_WINDOW_EXPIRED');

    // 에러 메시지에 민감값·계좌번호·잔고 금액이 섞여 들어오는 악의적 케이스까지 마스킹 검증
    const dirtySerialized = serializeSafeAutoArmResult({
      ...result,
      detail: `계좌 87654321-01 잔고 12,345,678원 Bearer ${SECRET_CANARIES.accessToken} appKey=${SECRET_CANARIES.appKey} secret=${SECRET_CANARIES.appSecret}`,
    });

    for (const payload of [loggedLines[0]!, dirtySerialized]) {
      for (const forbidden of [
        SECRET_CANARIES.appKey,
        SECRET_CANARIES.appSecret,
        SECRET_CANARIES.cano,
        SECRET_CANARIES.accessToken,
        SECRET_CANARIES.approvalKey,
        '12345678',
        '12,345,678',
      ]) {
        assert.equal(
          payload.includes(forbidden),
          false,
          `출력 JSON에 민감정보·계좌번호·잔고금액(${forbidden})이 노출되어서는 안 된다: ${payload}`,
        );
      }
    }
  } finally {
    server.close();
    await once(server, 'close');
    await h.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('9. [SIGBUS 원천 차단 정적·런타임 검증] scripts/pre-open-auto-arm.ts 전이적 import 그래프 및 서브프로세스 실행에 SQLite·DB 모듈이 단 1건도 포함되지 않는다', () => {
  const projectRoot = resolve('.');
  const entryFile = resolve(projectRoot, 'scripts/pre-open-auto-arm.ts');
  assert.ok(existsSync(entryFile), 'scripts/pre-open-auto-arm.ts 파일이 존재해야 한다');

  const visited = new Set<string>();
  const forbiddenPatterns = [
    /^node:sqlite$/,
    /^sqlite3?$/,
    /^better-sqlite3$/,
    /(?:^|\/)server\/db(?:\.ts|\.js|\/|$)/,
    /(?:^|\/)server\/store(?:\.ts|\.js|\/|$)/,
    /(?:^|\/)server\/research\/research-store(?:\.ts|\.js|\/|$)/,
    /(?:^|\/)server\/account-lease(?:\.ts|\.js|\/|$)/,
    /(?:^|\/)server\/kis-ipc(?:\.ts|\.js|\/|$)/,
  ];

  // 정적 import/export/dynamic import/require 추출 정규식
  const specifierRegex =
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

  const walkImports = (filePath: string) => {
    const normalized = resolve(filePath);
    if (visited.has(normalized)) return;
    visited.add(normalized);

    const relPath = relative(projectRoot, normalized).replaceAll('\\', '/');
    for (const pat of forbiddenPatterns) {
      assert.equal(
        pat.test(relPath),
        false,
        `전이적 의존성 그래프에 금지된 DB/SQLite 모듈(${relPath})이 포함되었습니다`,
      );
    }

    const rawSource = readFileSync(normalized, 'utf8');
    // 주석 제거 후 specifier 추출
    const stripped = rawSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    assert.equal(
      stripped.includes('DatabaseSync'),
      false,
      `${relPath} 코드에 DatabaseSync 참조가 없어야 한다`,
    );

    for (const match of stripped.matchAll(specifierRegex)) {
      const spec = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!spec) continue;
      for (const pat of forbiddenPatterns) {
        assert.equal(
          pat.test(spec),
          false,
          `${relPath}에서 금지된 모듈(${spec})을 import하고 있습니다`,
        );
      }
      if (spec.startsWith('.')) {
        const candidateBase = resolve(dirname(normalized), spec);
        const candidates = [
          candidateBase,
          `${candidateBase}.ts`,
          `${candidateBase}.tsx`,
          join(candidateBase, 'index.ts'),
        ];
        const found = candidates.find((c) => existsSync(c));
        assert.ok(found, `${relPath}의 상대 import(${spec}) 대상 파일이 존재해야 한다`);
        walkImports(found);
      }
    }
  };

  walkImports(entryFile);
  assert.ok(visited.size >= 2, '최소 엔트리와 shared/krx-calendar.ts가 순회되어야 한다');

  // 실제 서브프로세스에서 node:sqlite 미로드 및 비거래일 HTTP 0건 종료 검증
  const sub = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '-e',
      `
        import { runPreOpenAutoArm } from './scripts/pre-open-auto-arm.ts';
        const res = await runPreOpenAutoArm({ nowMs: Date.parse('2026-12-05T08:40:00+09:00') });
        const loadedSqlite = process.moduleLoadList.some((m) => m.toLowerCase().includes('sqlite'));
        console.log(JSON.stringify({ status: res.status, exitCode: res.exitCode, loadedSqlite }));
      `,
    ],
    {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 15_000,
    },
  );
  assert.equal(sub.status, 0, `서브프로세스 실행 실패: ${sub.stderr}`);
  const parsedSub = JSON.parse(sub.stdout.trim()) as {
    status: string;
    exitCode: number;
    loadedSqlite: boolean;
  };
  assert.equal(parsedSub.status, 'SKIPPED_NON_TRADING_DAY');
  assert.equal(parsedSub.exitCode, 0);
  assert.equal(
    parsedSub.loadedSqlite,
    false,
    '런타임 process.moduleLoadList에 sqlite 네이티브 바인딩이 절대 로드되지 않아야 한다',
  );
});

test('10. deploy/systemd/gon-stock03-auto-arm.{service,timer} 및 운영 문서 정합성 + flock 타임아웃 Fail-Closed 검증', async () => {
  const servicePath = resolve('deploy/systemd/gon-stock03-auto-arm.service');
  const timerPath = resolve('deploy/systemd/gon-stock03-auto-arm.timer');
  const docPath = resolve('docs/operations/systemd-supervision.md');

  assert.ok(existsSync(servicePath), 'gon-stock03-auto-arm.service 파일이 존재해야 한다');
  assert.ok(existsSync(timerPath), 'gon-stock03-auto-arm.timer 파일이 존재해야 한다');

  const serviceRaw = readFileSync(servicePath, 'utf8');
  const timerRaw = readFileSync(timerPath, 'utf8');
  const docRaw = readFileSync(docPath, 'utf8');

  // Timer 필수 지시자
  assert.match(timerRaw, /^OnCalendar=Mon\.\.Fri \*-\*-\* 08:40:00 Asia\/Seoul$/m);
  assert.match(timerRaw, /^Persistent=false$/m);
  assert.match(timerRaw, /^AccuracySec=5s$/m);
  assert.match(timerRaw, /^Unit=gon-stock03-auto-arm\.service$/m);
  assert.match(timerRaw, /^WantedBy=timers\.target$/m);

  // Service 필수 지시자
  assert.match(serviceRaw, /^Type=oneshot$/m);
  assert.match(serviceRaw, /^TimeoutStartSec=240$/m);
  assert.match(serviceRaw, /^PrivateTmp=no$/m);
  assert.match(serviceRaw, /^WorkingDirectory=%h\/srv\/gon-stock03$/m);
  assert.match(serviceRaw, /^UMask=0077$/m);
  assert.match(serviceRaw, /^NoNewPrivileges=yes$/m);
  assert.match(
    serviceRaw,
    /^ExecStart=\/usr\/bin\/flock -F -w 60 \/tmp\/gon-stock03-kis\.lock \/usr\/bin\/env --chdir=%h\/srv\/gon-stock03\/active \/usr\/bin\/node --import tsx %h\/srv\/gon-stock03\/active\/scripts\/pre-open-auto-arm\.ts$/m,
  );

  // 비루트 사용자 유닛 규칙 및 시크릿 미포함 검증
  const activeServiceLines = serviceRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  assert.equal(
    activeServiceLines.some((l) => l.startsWith('User=') || l.startsWith('Group=')),
    false,
    '비루트 systemd --user 유닛에는 User=/Group= 지시자가 없어야 한다',
  );
  for (const forbiddenKey of [
    'KIS_APP_KEY',
    'KIS_APP_SECRET',
    'KIS_CANO',
    'INFISICAL_CLIENT_SECRET',
    'INFISICAL_TOKEN',
    'INFISICAL_AUTH_FILE',
  ]) {
    assert.equal(
      activeServiceLines.some((l) => l.includes(forbiddenKey)),
      false,
      `자동 무장 유닛 활성 지시자에 시크릿 관련 키(${forbiddenKey})가 포함되면 안 된다`,
    );
  }

  // 운영 문서 필수 안내 항목 검증
  assert.ok(docRaw.includes('gon-stock03-auto-arm.timer'));
  assert.ok(docRaw.includes('gon-stock03-auto-arm.service'));
  assert.ok(docRaw.includes('PrivateTmp=no'));
  assert.ok(docRaw.includes('#423'));
  assert.ok(docRaw.includes('0700'));
  assert.ok(docRaw.includes('TIER_2'));
  assert.ok(docRaw.includes('systemctl --user enable --now gon-stock03-auto-arm.timer'));

  // 실제 /usr/bin/flock -F -w 타임아웃 시 무잠금 폴백 없이 비정상 종료(exit != 0) 검증
  const lockRoot = mkdtempSync(join(tmpdir(), 'gon-auto-arm-flock-'));
  const lockFile = join(lockRoot, 'kis.lock');
  const markerFile = join(lockRoot, 'ran.marker');
  const holder = spawn(
    '/usr/bin/flock',
    ['-F', '-x', lockFile, process.execPath, '-e', 'console.log("LOCKED"); setTimeout(() => {}, 10000);'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      let out = '';
      holder.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('LOCKED')) resolveReady();
      });
      holder.once('error', rejectReady);
      holder.once('exit', (code) => rejectReady(new Error(`lock holder exited early: ${code}`)));
    });

    const contender = spawnSync(
      '/usr/bin/flock',
      [
        '-F',
        '-w',
        '1',
        lockFile,
        process.execPath,
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran');`,
      ],
      { encoding: 'utf8', timeout: 5_000 },
    );
    assert.notEqual(contender.status, 0, 'flock 잠금 타임아웃 시 반드시 비0 종료해야 한다');
    assert.equal(existsSync(markerFile), false, '잠금 획득 실패 시 무잠금 폴백 실행이 절대 일어나면 안 된다');
  } finally {
    holder.kill('SIGKILL');
    rmSync(lockRoot, { recursive: true, force: true });
  }
});

test('11. [Opus 5.5 감사 L1·L3] POST /api/autopilot/arm 타임아웃 시 사후 1회 상태 대조 및 ARM_OUTCOME_UNKNOWN(exit 1 유지), 그리고 paperRisk.unresolvedCount·executionBuyHalt 누락 시 INVALID_STATE_PAYLOAD Fail-Closed 차단', async () => {
  const baseValidState = () => ({
    revision: 12,
    risk: { halted: false },
    connection: {
      configured: true,
      mode: 'paper',
      connected: true,
      authentication: { phase: 'ready' },
    },
    paperRisk: { unresolvedCount: 0 },
    executionBuyHalt: { locked: false },
    autopilot: {
      revision: 4,
      armed: false,
      phase: 'disarmed',
      protectiveOnlyLatch: false,
      calendarFresh: true,
      policy: { executionMode: 'live_paper' },
      effectiveLimits: { ledgerBuyAllowed: true },
      events: [],
      signalBook: { subscribedCodes: ['005930'], candidates: [{ code: '005930' }] },
      message: '대기',
    },
  });

  // [L3-1] paperRisk 누락 또는 unresolvedCount 누락 시 ?? 0으로 통과시키지 않고 INVALID_STATE_PAYLOAD로 즉시 차단(exit 1, 추가 POST 0건)
  for (const mutateMissing of [
    (s: Record<string, unknown>) => {
      delete s.paperRisk;
    },
    (s: Record<string, unknown>) => {
      s.paperRisk = {};
    },
    (s: Record<string, unknown>) => {
      delete s.executionBuyHalt;
    },
    (s: Record<string, unknown>) => {
      s.executionBuyHalt = {};
    },
  ]) {
    const calls: string[] = [];
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
        const payload = baseValidState() as unknown as Record<string, unknown>;
        mutateMissing(payload);
        return Response.json(payload);
      },
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.status, 'PRECHECK_FAILED');
    assert.equal(res.reasonCode, 'INVALID_STATE_PAYLOAD');
    assert.deepEqual(calls, ['GET /api/state'], '필수 안전 필드 누락 시 POST 요청이 0건이어야 한다');
  }

  // [L1-1] POST /api/autopilot/arm TimeoutError 발생 -> GET /api/state 1회 사후 조회에서 실제 무장(armed=true)이 관측되어도 안전 방향 exit 1 및 ARM_OUTCOME_UNKNOWN으로 구분 기록
  {
    const calls: string[] = [];
    let armTimedOut = false;
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url.pathname}`);

        if (method === 'GET' && url.pathname === '/api/state') {
          const snap = baseValidState();
          if (armTimedOut) {
            snap.autopilot.armed = true;
            snap.autopilot.phase = 'pre_open_ready';
          }
          return Response.json(snap);
        }
        if (method === 'POST' && url.pathname === '/api/kis/check') {
          return Response.json({
            connection: {
              configured: true,
              mode: 'paper',
              connected: true,
              authentication: { phase: 'ready' },
            },
          });
        }
        if (method === 'POST' && url.pathname === '/api/autopilot/arm') {
          armTimedOut = true;
          const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
          throw timeoutErr;
        }
        throw new Error(`Unexpected: ${method} ${url.pathname}`);
      },
    });

    assert.equal(res.exitCode, 1, '클라이언트 arm 타임아웃 시 항상 안전 방향 exit 1을 유지해야 한다');
    assert.equal(res.ok, false);
    assert.equal(res.status, 'ARM_OUTCOME_UNKNOWN');
    assert.equal(res.armed, true, '사후 1회 상태 대조로 실제 무장 여부가 기록되어야 한다');
    assert.equal(res.phase, 'pre_open_ready');
    assert.equal(res.armAttempts, 1, '타임아웃 발생 시 arm 재전송을 수행하면 안 된다');
    assert.deepEqual(calls, [
      'GET /api/state',
      'POST /api/kis/check',
      'GET /api/state',
      'POST /api/autopilot/arm',
      'GET /api/state',
    ]);
  }

  // [L1-2] POST /api/autopilot/arm AbortError 발생 후 사후 GET /api/state마저 실패하거나 미확정(arming)인 경우에도 ARM_OUTCOME_UNKNOWN(exit 1)으로 명확히 구분 기록
  for (const probeOutcome of ['still_arming', 'probe_timeout'] as const) {
    let armAborted = false;
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.pathname === '/api/state') {
          if (armAborted) {
            if (probeOutcome === 'probe_timeout') {
              throw new DOMException('Probe timed out', 'TimeoutError');
            }
            const snap = baseValidState();
            snap.autopilot.armed = false;
            snap.autopilot.phase = 'arming';
            return Response.json(snap);
          }
          return Response.json(baseValidState());
        }
        if (method === 'POST' && url.pathname === '/api/kis/check') {
          return Response.json({
            connection: {
              configured: true,
              mode: 'paper',
              connected: true,
              authentication: { phase: 'ready' },
            },
          });
        }
        if (method === 'POST' && url.pathname === '/api/autopilot/arm') {
          armAborted = true;
          throw new DOMException('The operation was aborted', 'AbortError');
        }
        throw new Error('Unexpected');
      },
    });

    assert.equal(res.exitCode, 1);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'ARM_OUTCOME_UNKNOWN');
    assert.equal(res.armAttempts, 1);
    if (probeOutcome === 'still_arming') {
      assert.equal(res.armed, false);
      assert.equal(res.phase, 'arming');
    } else {
      assert.equal(res.armed, null);
    }
  }
});

test('12. [#459] 실제 makeServer 응답에서 snapshot.baselineUnverified 명시 불리언이 직렬화되어 장전 정상 무장(false -> ARMED_READY) 및 미검증 sticky(true -> ARMED_DEGRADED)에서 pre-open-auto-arm 계약과 일치한다', async (t) => {
  // (12-a) 장전 08:40 KST 정상 무장 시 GET /api/state 및 GET /api/autopilot 모두 baselineUnverified: false 명시 노출 + paperRisk.baselineSource === 'autopilot_latch'
  {
    const root = mkdtempSync(join(tmpdir(), 'gon-issue459-auto-arm-ok-'));
    const h = createAutoArmHarness({
      t,
      initialNowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      leaseDir: join(root, 'leases'),
    });
    const server = makeServer(
      h.store,
      h.kis,
      [0],
      undefined,
      { config: h.rtConfig, connect: h.connect, now: h.now },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const preState = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
        autopilot?: { baselineUnverified?: unknown };
      };
      assert.equal(preState.autopilot?.baselineUnverified, false);

      const res = await runPreOpenAutoArm({ baseUrl, nowMs: h.now(), logFn: () => {} });
      assert.equal(res.exitCode, 0);
      assert.equal(res.status, 'ARMED_READY');
      assert.equal(res.baselineUnverified, false);

      const postState = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
        paperRisk?: { baselineEquity?: number | null; baselineSource?: string };
        autopilot?: { baselineUnverified?: unknown };
      };
      assert.equal(postState.autopilot?.baselineUnverified, false);
      assert.equal(postState.paperRisk?.baselineEquity, h.mockState.totalEquity);
      assert.equal(postState.paperRisk?.baselineSource, 'autopilot_latch');

      const apPayload = (await (await fetch(`${baseUrl}/api/autopilot`)).json()) as {
        baselineUnverified?: unknown;
      };
      assert.equal(apPayload.baselineUnverified, false);
    } finally {
      server.close();
      await once(server, 'close');
      await h.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // (12-b) 당일 unverified=1 sticky가 기록된 계좌에서 runPreOpenAutoArm 실행 시 명시 필드(autopilot.baselineUnverified === true)로 즉시 ARMED_DEGRADED(exit 1) 감지
  {
    const root = mkdtempSync(join(tmpdir(), 'gon-issue459-auto-arm-unverified-'));
    const h = createAutoArmHarness({
      t,
      initialNowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      leaseDir: join(root, 'leases'),
    });
    const server = makeServer(
      h.store,
      h.kis,
      [0],
      undefined,
      { config: h.rtConfig, connect: h.connect, now: h.now },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const account = h.kis.accountFingerprint();
      h.store.saveAutopilotBaselineState(account, '2026-12-03', {
        unverified: true,
        preOpenVerified: false,
        reason: '테스트용 sticky 미검증 시드',
        updatedAt: '2026-12-02T23:30:00.000Z',
      });

      const res = await runPreOpenAutoArm({ baseUrl, nowMs: h.now(), logFn: () => {} });
      assert.equal(res.exitCode, 1);
      assert.equal(res.status, 'ARMED_DEGRADED');
      assert.equal(res.baselineUnverified, true);
      assert.equal(res.ledgerBuyAllowed, false);
      assert.ok(res.degradedReasons?.includes('BASELINE_UNVERIFIED'));

      const postState = (await (await fetch(`${baseUrl}/api/state`)).json()) as {
        autopilot?: { baselineUnverified?: unknown };
      };
      assert.equal(postState.autopilot?.baselineUnverified, true);
    } finally {
      server.close();
      await once(server, 'close');
      await h.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('13. 대용량 DEMO 주문(10,000건, >2 MiB /api/state) 및 비거래일 DEMO 손실 한도 도달 이후에도 평일 08:40 runPreOpenAutoArm이 ARMED_READY로 통과하고 16 MiB 초과 응답은 Fail-Closed 차단한다', async (t) => {
  assert.equal(MAX_HTTP_RESPONSE_BYTES, 16 * 1024 * 1024);

  // (13-a) 실제 makeServer에서 DEMO 주문 10,000건(~3.5~4 MiB JSON) + DEMO 손실 한도 도달 상태에서도 KIS 장전 자동 무장 정상 성공
  {
    const root = mkdtempSync(join(tmpdir(), 'gon-auto-arm-large-demo-'));
    const h = createAutoArmHarness({
      t,
      initialNowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      leaseDir: join(root, 'leases'),
    });
    const server = makeServer(
      h.store,
      h.kis,
      [0],
      undefined,
      { config: h.rtConfig, connect: h.connect, now: h.now },
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      h.store.update((state) => {
        state.positions = [];
        state.startingEquity = state.cash;
        state.cash -= state.risk.dailyLoss;
        state.playing = true;
        state.strategies[0]!.active = true;
        const orders = [];
        for (let i = 0; i < 10_000; i += 1) {
          const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
          const reqId = `11111111-1111-4000-8000-${String(i).padStart(12, '0')}`;
          orders.push({
            id,
            code: '069500',
            side: (i % 2 === 0 ? 'buy' : 'sell') as 'buy' | 'sell',
            qty: 1,
            price: 18_300,
            filledPrice: 18_300,
            status: 'filled' as const,
            createdAt: '2026-12-02T01:30:00.000Z',
            filledAt: '2026-12-02T01:30:03.000Z',
            source: 'ma-01',
            fee: 3,
            tax: 0,
            requestId: reqId,
          });
        }
        state.orders = orders;
        advanceTick(state);
      });

      const rawStateText = await (await fetch(`${baseUrl}/api/state`)).text();
      const payloadBytes = Buffer.byteLength(rawStateText, 'utf8');
      assert.ok(
        payloadBytes > 2 * 1024 * 1024,
        `10,000건 주문 /api/state 응답(${payloadBytes}B)이 구 상한 2 MiB를 초과해야 한다`,
      );
      assert.ok(payloadBytes < MAX_HTTP_RESPONSE_BYTES);

      const res = await runPreOpenAutoArm({ baseUrl, nowMs: h.now(), logFn: () => {} });
      assert.equal(res.exitCode, 0, `대용량 응답 무장 실패: ${JSON.stringify(res)}`);
      assert.equal(res.ok, true);
      assert.equal(res.status, 'ARMED_READY');
      assert.equal(res.armed, true);
      assert.equal(res.ledgerBuyAllowed, true);
    } finally {
      server.close();
      await once(server, 'close');
      await h.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  }

  // (13-b) 16 MiB 상한 초과 응답은 여전히 HTTP_ERROR(HTTP_TRANSPORT_ERROR)로 즉시 Fail-Closed 차단
  {
    const hugePad = 'x'.repeat(MAX_HTTP_RESPONSE_BYTES + 4096);
    const res = await runPreOpenAutoArm({
      nowMs: Date.parse('2026-12-03T08:40:00+09:00'),
      fetch: async () =>
        new Response(`{"pad":"${hugePad}"}`, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    });
    assert.equal(res.exitCode, 1);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'HTTP_ERROR');
    assert.equal(res.reasonCode, 'HTTP_TRANSPORT_ERROR');
    assert.match(res.detail, /HTTP 응답 크기 상한/);
  }
});
