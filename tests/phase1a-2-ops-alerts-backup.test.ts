import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createHash, randomUUID } from 'node:crypto';
import {
  RESEARCH_REQUIRED_TABLES,
  SqliteBackupError,
  WORKSPACE_REQUIRED_TABLES,
  computeFileSha256AndSize,
  isSameOrInsidePath,
  resolveAdjacentResearchDbPath,
  resolveRuntimeDatabasePaths,
  runSqliteBackup,
  runSqliteBackupInWorker,
  verifySqliteBackup,
} from '../server/backup.ts';
import { createResearchService } from '../server/research/routes.ts';
import {
  P0AlertNotifier,
  redactSensitive,
  summarizeMaskedWebhookTarget,
  type P0AlertInput,
} from '../server/notifier.ts';
import { redactSensitiveValue } from '../server/redact.ts';
import { KisClient, KisNotSent } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import { AUTOPILOT_SUBMIT_CAPABILITY, PaperBroker } from '../server/paper.ts';
import {
  AutopilotHttpError,
  PaperAutopilot,
  evaluateStartupProtectiveResume,
  isConfirmedStopRecovery,
} from '../server/autopilot/service.ts';
import { Realtime, type SocketFactory } from '../server/realtime.ts';
import { MarketData } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import { makeServer } from '../server/http.ts';
import {
  AccountLeaseBusyError,
  AccountLeaseConflictError,
  AccountLeaseLostError,
  AccountLeaseManager,
  resolveDefaultAccountLeaseDir,
  type AccountLeaseOptions,
} from '../server/account-lease.ts';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { MorningCandidate, MorningReport } from '../shared/morning.ts';
import type { KisOrderbook } from '../shared/model.ts';
import { parseAuditTimelineStrict } from '../src/pages/orders-helpers.ts';
import { projectAuditTimeline } from '../server/order-history.ts';

const AES_KEY = '0123456789abcdef0123456789abcdef';
const AES_IV = '0123456789abcdef';

const PRIOR_DAY_ISO = '2026-12-03';
const TRADE_DAY_ISO = '2026-12-04';
const TRADE_DAY_YMD = '20261204';
// 2026-12-04 (금요일, KRX 정규장) 10:15:00 KST === 01:15:00 UTC
const INTRADAY_ISO = '2026-12-04T01:15:00.000Z';
const INTRADAY_MS = Date.parse(INTRADAY_ISO);

function makeOrderbook(params: {
  code: string;
  ask1: number;
  bid1: number;
  tick: number;
  observedAt?: string;
}): KisOrderbook {
  const { code, ask1, bid1, tick, observedAt = INTRADAY_ISO } = params;
  return {
    code,
    asks: [
      { level: 1, price: ask1, qty: 50 },
      { level: 2, price: ask1 + tick, qty: 50 },
      { level: 3, price: ask1 + tick * 2, qty: 50 },
    ],
    bids: [
      { level: 1, price: bid1, qty: 50 },
      { level: 2, price: bid1 - tick, qty: 50 },
      { level: 3, price: bid1 - tick * 2, qty: 50 },
    ],
    totalAskQty: 150,
    totalBidQty: 150,
    asprTime: '101500',
    observedAt,
  };
}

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

  acknowledgeAll(codes: readonly string[], htsId = 'mock-hts'): void {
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

  pushPriceTick(code: string, price: number, qty: number, hhmmss: string, yyyymmdd: string): void {
    const row = new Array<string>(47).fill('0');
    row[0] = code;
    row[1] = hhmmss;
    row[2] = String(price);
    row[13] = String(qty);
    row[33] = yyyymmdd;
    row[35] = 'N';
    this.frame(`0|H0STCNT0|001|${row.join('^')}`);
  }
}

function seedDailyBars(store: Store, codes: readonly string[], beforeYmd = TRADE_DAY_YMD): void {
  const endDate = new Date(
    `${beforeYmd.slice(0, 4)}-${beforeYmd.slice(4, 6)}-${beforeYmd.slice(6, 8)}T00:00:00Z`,
  );
  const cursor = new Date(endDate);
  cursor.setUTCDate(cursor.getUTCDate() - 160);
  const dates: string[] = [];
  while (dates.length < 75) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const wd = cursor.getUTCDay();
    const compact = cursor.toISOString().slice(0, 10).replaceAll('-', '');
    if (compact >= beforeYmd) break;
    if (wd >= 1 && wd <= 5) dates.push(compact);
  }
  for (const code of codes) {
    const bars: StoredBar[] = dates.map((date, idx) => {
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
        collectedAt: '2026-12-01T10:00:00.000Z',
      };
    });
    store.saveMorningScanSymbol(code, bars.at(-1)!.date, 'cal-hash-v1', 'passed', bars);
  }
}

function createOpsHarness(options?: {
  dbPath?: string;
  leaseDir?: string;
  initialNowMs?: number;
  htsId?: string;
  circuitBreakerThreshold?: number;
  leaseOptions?: Partial<AccountLeaseOptions>;
}) {
  let currentNowMs = options?.initialNowMs ?? INTRADAY_MS;
  const sockets: FakeRealtimeSocket[] = [];
  const recordedAlerts: P0AlertInput[] = [];

  const mockState = {
    cash: '50000000',
    totalEquity: '57000000',
    nonCreditCash: '50000000',
    nonCreditQty: '500',
    failBalance: false,
    failDailyOrders: false,
    failQuoteCodes: new Set<string>(),
    stoppedQuoteCodes: new Set<string>(),
    staleQuoteOffsetMsByCode: new Map<string, number>(),
    onAfterBalanceBeforeDailyOrders: undefined as (() => void) | undefined,
    onBeforeOrderCashDispatch: undefined as
      | ((trId: string, body: Record<string, unknown>) => Promise<void> | void)
      | undefined,
    priceByCode: {
      '005930': { price: '70000', lower: '49000', upper: '91000', tick: '100' },
      '000660': { price: '100000', lower: '70000', upper: '130000', tick: '100' },
      '069500': { price: '40000', lower: '28000', upper: '52000', tick: '5' },
    } as Record<
      string,
      { price: string; lower: string; upper: string; tick: string; volume?: string }
    >,
    orderbookByCode: {
      '005930': makeOrderbook({ code: '005930', ask1: 70_000, bid1: 69_900, tick: 100 }),
      '000660': makeOrderbook({ code: '000660', ask1: 100_000, bid1: 99_900, tick: 100 }),
      '069500': makeOrderbook({ code: '069500', ask1: 40_000, bid1: 39_995, tick: 5 }),
    } as Record<string, KisOrderbook>,
    positions: [] as Record<string, string>[],
    rows: [] as Record<string, string | undefined>[],
    submittedOrders: [] as Array<{ trId: string; body: Record<string, unknown>; odno: string }>,
    nextOdno: 5001,
  };

  const transport: typeof fetch = async (url, init) => {
    const parsedUrl = new URL(String(url));
    const path = parsedUrl.pathname;
    const nowHttpDate = new Date(currentNowMs).toUTCString();

    if (path.endsWith('/tokenP')) {
      return Response.json({ access_token: 'mock-access-token-secret', expires_in: 86400 });
    }
    if (path.endsWith('/Approval')) {
      return Response.json({ approval_key: 'mock-approval-key-secret' });
    }
    if (path.endsWith('/inquire-balance')) {
      if (mockState.failBalance) {
        return new Response('upstream balance error', { status: 502 });
      }
      const snapshotPositions = structuredClone(mockState.positions);
      const snapshotCash = mockState.cash;
      const snapshotEquity = mockState.totalEquity;
      mockState.onAfterBalanceBeforeDailyOrders?.();
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1: snapshotPositions,
          output2: [{ dnca_tot_amt: snapshotCash, tot_evlu_amt: snapshotEquity }],
        }),
        { status: 200, headers: { 'content-type': 'application/json', date: nowHttpDate } },
      );
    }
    if (path.endsWith('/inquire-price')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      if (mockState.failQuoteCodes.has(code)) {
        return new Response('upstream quote error', { status: 502 });
      }
      const q = mockState.priceByCode[code] ?? mockState.priceByCode['005930']!;
      const offset = mockState.staleQuoteOffsetMsByCode.get(code) ?? 0;
      const savedNow = currentNowMs;
      if (offset !== 0) {
        // KisClient.loadQuote는 this.now()로 receivedAt을 기록하므로 일시 오프셋 주입 가능
        currentNowMs = savedNow - offset;
      }
      try {
        return new Response(
          JSON.stringify({
            rt_cd: '0',
            output: {
              stck_shrn_iscd: code,
              stck_prpr: q.price,
              prdy_ctrt: '0.5',
              stck_mxpr: q.upper,
              stck_llam: q.lower,
              aspr_unit: q.tick,
              temp_stop_yn: mockState.stoppedQuoteCodes.has(code) ? 'Y' : 'N',
              sltr_yn: 'N',
              ...(q.volume !== undefined ? { acml_vol: q.volume } : {}),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json', date: nowHttpDate } },
        );
      } finally {
        if (offset !== 0) {
          // quote() 반환 직전까지 offset 유지할 수 없을 때는 테스트에서 별도 처리
          currentNowMs = savedNow;
        }
      }
    }
    if (path.endsWith('/inquire-asking-price-exp-ccn')) {
      const code = parsedUrl.searchParams.get('FID_INPUT_ISCD') ?? '005930';
      const baseBook = mockState.orderbookByCode[code] ?? mockState.orderbookByCode['005930']!;
      const output1: Record<string, string> = {
        aspr_acpt_hour: baseBook.asprTime ?? '101500',
        total_askp_rsqn: String(baseBook.totalAskQty),
        total_bidp_rsqn: String(baseBook.totalBidQty),
      };
      for (let i = 1; i <= 10; i++) {
        const ask = baseBook.asks.find((a) => a.level === i);
        const bid = baseBook.bids.find((b) => b.level === i);
        output1[`askp${i}`] = ask ? String(ask.price) : '0';
        output1[`askp_rsqn${i}`] = ask ? String(ask.qty) : '0';
        output1[`bidp${i}`] = bid ? String(bid.price) : '0';
        output1[`bidp_rsqn${i}`] = bid ? String(bid.qty) : '0';
      }
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1,
          output2: { antc_cnpr: '0', observedAt: new Date(currentNowMs).toISOString() },
        }),
        { status: 200, headers: { 'content-type': 'application/json', date: nowHttpDate } },
      );
    }
    if (path.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: {
          nrcvb_buy_qty: mockState.nonCreditQty,
          nrcvb_buy_amt: mockState.nonCreditCash,
          ord_psbl_cash: mockState.cash,
        },
      });
    }
    if (path.endsWith('/inquire-daily-ccld')) {
      if (mockState.failDailyOrders) {
        return new Response('upstream daily orders error', { status: 502 });
      }
      const startDt = parsedUrl.searchParams.get('INQR_STRT_DT') ?? '';
      const endDt = parsedUrl.searchParams.get('INQR_END_DT') ?? startDt;
      const filtered = mockState.rows.filter((r) => {
        const d = r.ord_dt ?? '';
        return d >= startDt && d <= endDt;
      });
      return new Response(
        JSON.stringify({
          rt_cd: '0',
          output1: filtered,
          ctx_area_fk100: '',
          ctx_area_nk100: '',
        }),
        { status: 200, headers: { 'content-type': 'application/json', tr_cont: '', date: nowHttpDate } },
      );
    }
    if (path.endsWith('/order-cash')) {
      const headers = new Headers(init?.headers);
      const trId = headers.get('tr_id') ?? '';
      const rawBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      await mockState.onBeforeOrderCashDispatch?.(trId, rawBody);
      const odno = String(mockState.nextOdno++).padStart(7, '0');
      mockState.submittedOrders.push({ trId, body: rawBody, odno });
      const dayCompact = new Date(currentNowMs + 9 * 3_600_000)
        .toISOString()
        .slice(0, 10)
        .replaceAll('-', '');
      mockState.rows.push({
        odno,
        ord_gno_brno: '01234',
        ord_dt: dayCompact,
        ord_tmd: '101500',
        pdno: String(rawBody.PDNO ?? '005930'),
        prdt_name: String(rawBody.PDNO ?? '005930'),
        sll_buy_dvsn_cd: trId === 'VTTC0011U' ? '01' : '02',
        ord_qty: String(rawBody.ORD_QTY ?? '1'),
        ord_unpr: String(rawBody.ORD_UNPR ?? '0'),
        ord_dvsn_cd: String(rawBody.ORD_DVSN ?? '00'),
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        rmn_qty: String(rawBody.ORD_QTY ?? '1'),
        cncl_yn: 'N',
      });
      return Response.json({
        rt_cd: '0',
        output: { ODNO: odno, KRX_FWDG_ORD_ORGNO: '01234' },
      });
    }
    if (path.endsWith('/inquire-component-stock-price')) {
      return Response.json({
        rt_cd: '0',
        output1: { stck_prpr: '40000' },
        output2: [{ stck_shrn_iscd: '005930', etf_cnfg_issu_avls_ration: '25.0' }],
      });
    }
    throw new Error(`예상치 못한 KIS 요청 경로: ${path}`);
  };

  const store = new Store(options?.dbPath ?? ':memory:', {
    now: () => currentNowMs,
    leaseOptions: {
      now: () => currentNowMs,
      ...(options?.leaseDir ? { leaseDir: options.leaseDir } : {}),
      ...(options?.leaseOptions ?? {}),
    },
  });
  store.update((s) => {
    s.risk.maxOrder = 2_000_000;
    s.risk.maxPosition = 5_000_000;
  });
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'synthetic',
      sha256: 'c'.repeat(64),
      collectedAt: '2026-12-03T00:00:00.000Z',
      rows: [
        {
          code: '005930',
          isin: 'KR7005930003',
          name: '삼성전자',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
        },
        {
          code: '000660',
          isin: 'KR7000660001',
          name: 'SK하이닉스',
          exchange: 'KOSPI',
          kind: 'stock',
          group: 'ST',
          sector: '반도체',
        },
        {
          code: '069500',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          exchange: 'KOSPI',
          kind: 'etf',
          group: 'EF',
          sector: '지수',
        },
      ],
    },
  ]);

  const notifierPayloadBodies: string[] = [];
  const notifier = new P0AlertNotifier({
    webhookUrl: 'https://hooks.slack.com/services/T000SECRET/B000SECRET/WEBHOOKTOKEN999',
    cooldownMs: 60_000,
    now: () => currentNowMs,
    fetchImpl: async (_url, init) => {
      notifierPayloadBodies.push(String(init?.body ?? ''));
      return new Response('ok', { status: 200 });
    },
  });
  const origNotify = notifier.notifyP0.bind(notifier);
  notifier.notifyP0 = (input: P0AlertInput) => {
    recordedAlerts.push(input);
    return origNotify(input);
  };

  const kis = new KisClient(
    { key: 'AppKeySecret12345', secret: 'AppSecretValue67890', account: '50123456', product: '01' },
    transport,
    0,
    undefined,
    () => currentNowMs,
    {
      circuitBreakerThreshold: options?.circuitBreakerThreshold ?? 3,
      onCircuitBreakerTrip: (info) => {
        notifier.notifyP0({
          eventType: 'circuit_breaker',
          entityKey: kis.accountFingerprint(),
          title: 'KIS 서킷브레이커 발동',
          detail: `${info.endpoint} (${info.kind})`,
          severity: 'critical',
        });
      },
    },
  );
  const broker = new PaperBroker(store, kis);
  broker.setNotifier(notifier);

  const connectWs = (() => {
    const sock = new FakeRealtimeSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;

  const realtime = new Realtime(
    store,
    broker,
    {
      approvalKey: '',
      htsId: options?.htsId ?? 'mock-hts',
      session: { date: TRADE_DAY_ISO, open: '09:00', close: '15:30', verified: true },
    },
    connectWs,
    () => currentNowMs,
  );
  const market = new MarketData(store, kis, transport, () => false);
  const sync = new MarketDataSync(store, kis, market, () => false);
  const autopilot = new PaperAutopilot({
    store,
    kis,
    paper: broker,
    realtime,
    sync,
    dedicatedRun: false,
    now: () => currentNowMs,
    notifier,
  });

  return {
    store,
    kis,
    broker,
    realtime,
    autopilot,
    notifier,
    recordedAlerts,
    notifierPayloadBodies,
    sockets,
    mockState,
    getNow: () => currentNowMs,
    setNow: (ms: number) => {
      currentNowMs = ms;
    },
    advanceTime: (deltaMs: number) => {
      currentNowMs += deltaMs;
    },
    closeAll: async () => {
      autopilot.close();
      realtime.stop(true);
      await notifier.close(500);
      store.close();
    },
  };
}

test('1. [1-1·1-4] tsx 프로덕션 의존성 승격, DATA_DIR 루프백 기동 -> /api/state 200 -> SIGTERM exit 0 정상 종료 및 비루프백 바인딩 거부', async () => {
  const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    scripts?: Record<string, string>;
  };
  assert.ok(pkg.dependencies?.tsx, 'tsx가 dependencies에 포함되어야 한다');
  assert.equal(pkg.devDependencies?.tsx, undefined, 'tsx는 devDependencies에 중복 남아있지 않아야 한다');
  assert.ok(pkg.scripts?.['backup:sqlite'], 'backup:sqlite 스크립트가 존재해야 한다');
  assert.ok(pkg.scripts?.['backup:verify'], 'backup:verify 스크립트가 존재해야 한다');

  const tempRoot = mkdtempSync(join(tmpdir(), 'gon-p1a2-smoke-'));
  try {
    const dataDir = join(tempRoot, 'data');
    const leaseDir = join(tempRoot, 'leases');
    const pidFile = join(tempRoot, 'run', 'server.pid');

    // 1) 비루프백 HOST=0.0.0.0 지정 시 즉시 거부(exit !== 0)
    const nonLoopbackExit = await new Promise<number | null>((resolveExit) => {
      const badProc = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          HOST: '0.0.0.0',
          PORT: '0',
          DATA_DIR: dataDir,
          STOCK_ACCOUNT_LEASE_DIR: leaseDir,
        },
        stdio: 'ignore',
      });
      badProc.on('exit', (code) => resolveExit(code));
    });
    assert.notEqual(nonLoopbackExit, 0, '0.0.0.0 바인딩은 거부되어야 한다');

    // 2) 정상 루프백 기동 + /api/state 200 검증 + SIGTERM exit 0 검증
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: resolve('.'),
      env: {
        PATH: process.env.PATH ?? '',
        HOME: tempRoot,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '0',
        DATA_DIR: dataDir,
        STOCK_ACCOUNT_LEASE_DIR: leaseDir,
        STOCK_PID_FILE: pidFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const listenUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        rejectUrl(new Error(`기동 타임아웃: stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }, 8_000);
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const match = stdoutBuf.match(/GON Stock local server: (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolveUrl(match[1]);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      child.on('exit', (code, sig) => {
        clearTimeout(timer);
        rejectUrl(new Error(`조기 종료: code=${String(code)} sig=${String(sig)} stderr=${stderrBuf}`));
      });
    });

    assert.equal(existsSync(pidFile), true, 'STOCK_PID_FILE이 기록되어야 한다');
    assert.equal(existsSync(join(dataDir, 'workspace.sqlite')), true, 'DATA_DIR/workspace.sqlite가 생성되어야 한다');

    const res = await fetch(`${listenUrl}/api/state`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const parsedState = stateSnapshotSchema.parse(body);
    assert.equal(parsedState.protectiveResumeOnRestart, false);
    assert.equal(parsedState.protectiveOnlyLatch, false);
    assert.equal(parsedState.alerting?.enabled, false);
    assert.equal(parsedState.alerting?.maskedTarget, null);

    // evaluateStartupProtectiveResume 비동기 완료 짧게 확인
    await new Promise((r) => setTimeout(r, 50));
    const res2 = await fetch(`${listenUrl}/api/state`);
    const parsedState2 = stateSnapshotSchema.parse(await res2.json());
    assert.ok(parsedState2.lastProtectiveResumeEvaluation !== null);
    assert.equal(parsedState2.lastProtectiveResumeEvaluation?.resumed, false);

    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
        child.kill('SIGTERM');
      },
    );
    assert.equal(exitResult.code, 0, 'SIGTERM 수신 시 exit code 0으로 정상 종료되어야 한다');
    assert.equal(exitResult.signal, null);
    assert.equal(existsSync(pidFile), false, '정상 종료 후 PID 파일이 정리되어야 한다');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('2. [1-2] SQLite 온라인 백업·보관 회전·워커 격리·symlink 거부·실패 정리+backup_failed 알림·복원 리허설 및 운영 DB 보호 가드', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-p1a2-backup-'));
  try {
    const dataDir = join(root, 'live-data');
    const backupDir = join(root, 'backups');
    const leaseDir = join(root, 'leases');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    const wsPath = join(dataDir, 'workspace.sqlite');
    const store = new Store(wsPath, { leaseOptions: { leaseDir } });
    // WAL 상태에서 실시간 쓰기를 남긴 채 닫지 않고 온라인 백업 검증!
    store.savePaper({
      requestId: randomUUID(),
      code: '005930',
      side: 'buy',
      qty: 5,
      price: 70_000,
      createdAt: INTRADAY_ISO,
      tradeDate: TRADE_DAY_YMD,
      status: 'filled',
      brokerId: '0009001',
      organization: '01234',
      filled: 5,
      remaining: 0,
      fillAmount: 350_000,
      message: '온라인 백업 중 WAL 데이터 반영 검증',
    });

    // account-leases.sqlite가 같은 dataDir 안에 있더라도 백업 대상에서 반드시 제외되어야 함
    writeFileSync(join(dataDir, 'account-leases.sqlite'), 'lease-db-must-be-excluded', { mode: 0o600 });

    try {
      // 워커 백업(실제 Date.now() + 기본 14일 보관 회전)과 상대 시각을 맞춰
      // 2026-12-19 이후에도 기본 retentionDays(14일) 만료에 의한 조기 삭제로 maxSnapshots=2 검증이 깨지지 않도록 고정한다.
      const backupBaseNowMs = Date.now();
      // 1) research.sqlite 미존재 시 skip 기록 + workspace.sqlite 온라인 백업 + account-leases.sqlite 제외
      const res1 = await runSqliteBackup({
        dataDir,
        backupRootDir: backupDir,
        now: () => backupBaseNowMs - 2 * 86_400_000,
      });
      assert.equal((statSync(backupDir).mode & 0o777), 0o700, '백업 디렉터리 권한은 0700이어야 한다');
      assert.equal((statSync(res1.snapshotDir).mode & 0o777), 0o700, '세대 디렉터리 권한은 0700이어야 한다');

      const wsEntry = res1.databases.find((e) => e.dbName === 'workspace.sqlite');
      const researchEntry = res1.databases.find((e) => e.dbName === 'research.sqlite');
      assert.equal(wsEntry?.status, 'backed_up');
      assert.ok(wsEntry?.backupPath);
      assert.equal((statSync(wsEntry.backupPath).mode & 0o777), 0o600, '백업 파일 권한은 0600이어야 한다');
      assert.equal(researchEntry?.status, 'skipped', 'research.sqlite 미존재 시 오류 없이 skipped 기록');
      assert.equal(
        res1.databases.some((e) => e.dbName.includes('account-leases')),
        false,
        'account-leases.sqlite는 백업 목록에 절대 포함되면 안 된다',
      );
      assert.equal(
        existsSync(join(res1.snapshotDir, 'account-leases.sqlite')),
        false,
        'account-leases.sqlite 파일이 복사되면 안 된다',
      );

      // 2) 복원 리허설(verifySqliteBackup): 별도 임시 사본에서만 열기·integrity_check·5대 핵심 테이블 검증
      const beforeMtime = statSync(wsEntry.backupPath).mtimeMs;
      const verifyRes = verifySqliteBackup({
        backupFile: wsEntry.backupPath,
        liveDataDir: dataDir,
      });
      assert.equal(verifyRes.rehearsalTempCleaned, true);
      assert.equal(verifyRes.databases.length, 1);
      assert.equal(verifyRes.databases[0]?.integrityOk, true);
      assert.deepEqual(verifyRes.databases[0]?.verifiedTables, [...WORKSPACE_REQUIRED_TABLES]);
      assert.equal(
        statSync(wsEntry.backupPath).mtimeMs,
        beforeMtime,
        '복원 리허설은 원본 백업 파일을 직접 수정하지 않고 사본에서만 검증해야 한다',
      );
      // WAL 미체크포인트 주문 행도 백업본에 온전히 들어있는지 사본으로 확인
      const roCopy = new DatabaseSync(wsEntry.backupPath, { open: true, readOnly: true });
      try {
        const orderCnt = roCopy.prepare('SELECT COUNT(*) AS cnt FROM paper_orders').get() as { cnt: number };
        assert.equal(orderCnt.cnt, 1, '온라인 WAL 미체크포인트 행까지 백업에 포함되어야 한다');
      } finally {
        roCopy.close();
      }

      // 3) 운영 DB 보호 가드: 운영 DB 경로 또는 운영 dataDir 내부 경로를 verify 대상으로 지정 시 즉시 에러 중단!
      assert.throws(
        () => verifySqliteBackup({ backupFile: wsPath, liveDataDir: dataDir }),
        /운영|보호|복원 리허설/,
      );
      assert.throws(
        () =>
          verifySqliteBackup({
            backupFile: join(dataDir, 'account-leases.sqlite'),
            liveDataDir: dataDir,
          }),
        /account-leases\.sqlite|계좌 배타 점유 원장/,
      );
      assert.throws(
        () =>
          verifySqliteBackup({
            backupFile: wsEntry.backupPath!,
            liveDataDir: dataDir,
            tempRootDir: dataDir,
          }),
        /운영|보호|복원 리허설/,
      );

      // 4) research.sqlite 생성(필수 4테이블 포함) 후 worker_threads 격리 백업 & 보관 개수 회전(maxSnapshots: 2)
      const researchDb = new DatabaseSync(join(dataDir, 'research.sqlite'));
      researchDb.exec('PRAGMA journal_mode = WAL;');
      for (const tbl of RESEARCH_REQUIRED_TABLES) {
        researchDb.exec(`CREATE TABLE IF NOT EXISTS ${tbl} (id TEXT PRIMARY KEY);`);
      }
      researchDb.prepare('INSERT INTO research_runs (id) VALUES (?)').run('run-1');
      researchDb.close();

      await runSqliteBackup({
        dataDir,
        backupRootDir: backupDir,
        maxSnapshots: 2,
        now: () => backupBaseNowMs - 86_400_000,
      });
      const workerRes = await runSqliteBackupInWorker({
        dataDir,
        backupRootDir: backupDir,
        maxSnapshots: 2,
      });
      assert.equal(
        workerRes.databases.every((e) => e.status === 'backed_up'),
        true,
        'research.sqlite 존재 시 워커 백업에서 두 DB 모두 backed_up이어야 한다',
      );
      const remainingGens = readdirSync(backupDir).filter((n) => !n.startsWith('.'));
      assert.equal(remainingGens.length, 2, 'maxSnapshots=2 회전으로 최신 2세대만 유지되어야 한다');

      // 최신 스냅샷 전체 복원 리허설 검증(workspace + research 동시 검증)
      const verifySnapRes = verifySqliteBackup({
        backupDir: workerRes.snapshotDir,
        liveDataDir: dataDir,
      });
      assert.equal(verifySnapRes.databases.length, 2);
      assert.equal(verifySnapRes.databases.every((d) => d.integrityOk), true);

      // 5) symlink 거부 검증 (백업 루트 symlink 및 소스 파일 symlink 모두 거부)
      const symlinkBackupDir = join(root, 'symlink-backups');
      symlinkSync(backupDir, symlinkBackupDir);
      await assert.rejects(
        () => runSqliteBackup({ dataDir, backupRootDir: symlinkBackupDir }),
        /심볼릭 링크/,
      );

      const symlinkDataDir = join(root, 'symlink-data');
      mkdirSync(symlinkDataDir, { recursive: true, mode: 0o700 });
      symlinkSync(wsPath, join(symlinkDataDir, 'workspace.sqlite'));
      const symlinkAlerts: P0AlertInput[] = [];
      const symlinkNotifier = new P0AlertNotifier({
        webhookUrl: 'https://hooks.slack.com/services/T1/B1/TOK1',
        fetchImpl: async () => new Response('ok', { status: 200 }),
      });
      const origSymNotify = symlinkNotifier.notifyP0.bind(symlinkNotifier);
      symlinkNotifier.notifyP0 = (input) => {
        symlinkAlerts.push(input);
        return origSymNotify(input);
      };
      await assert.rejects(
        () =>
          runSqliteBackup({
            dataDir: symlinkDataDir,
            backupRootDir: join(root, 'clean-backups-after-fail'),
            notifier: symlinkNotifier,
          }),
        /심볼릭 링크/,
      );
      await symlinkNotifier.close(500);
      assert.equal(
        symlinkAlerts.some((a) => a.eventType === 'backup_failed'),
        true,
        '백업 실패 시 backup_failed P0 알림이 발행되어야 한다',
      );

      // 6) 원자적 백업 중간 실패(injectFailureForTest) 및 손상 DB 백업 시도 시 .tmp-... 임시파일 즉시 정리 + backup_failed 알림 발행 검증
      const corruptBackupDir = join(root, 'corrupt-backups');
      const failAlerts: P0AlertInput[] = [];
      const failNotifier = new P0AlertNotifier({
        webhookUrl: 'https://hooks.slack.com/services/T2/B2/TOK2',
        fetchImpl: async () => new Response('ok', { status: 200 }),
      });
      const origFailNotify = failNotifier.notifyP0.bind(failNotifier);
      failNotifier.notifyP0 = (input) => {
        failAlerts.push(input);
        return origFailNotify(input);
      };
      let capturedTempPath = '';
      await assert.rejects(() =>
        runSqliteBackup({
          dataDir,
          backupRootDir: corruptBackupDir,
          notifier: failNotifier,
          injectFailureForTest: (_stage, tempFilePath) => {
            capturedTempPath = tempFilePath;
            assert.equal(existsSync(tempFilePath), true, '실패 직전에는 .tmp- 임시파일이 생성되어 있어야 한다');
            throw new Error('의도적 무결성·이름변경 직전 실패 주입');
          },
        }),
      );
      await failNotifier.close(500);
      assert.ok(capturedTempPath.includes('.tmp-'));
      assert.equal(existsSync(capturedTempPath), false, '실패 직후 .tmp- 임시파일이 즉시 삭제되어야 한다');
      assert.equal(failAlerts.length, 1);
      assert.equal(failAlerts[0]?.eventType, 'backup_failed');
      if (existsSync(corruptBackupDir)) {
        for (const entry of readdirSync(corruptBackupDir, { recursive: true })) {
          assert.equal(
            String(entry).includes('.tmp-'),
            false,
            `실패 후 임시파일(.tmp-)이 남아있으면 안 된다: ${String(entry)}`,
          );
        }
      }
      assert.equal(lstatSync(backupDir).isSymbolicLink(), false);
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('3. [1-3] P0 외부 알림기 & redactSensitive 보안 계약: http:// 거부, redirect:error, 3초 타임아웃 무블로킹, (eventType,entityKey) 쿨다운 + 3대 이벤트 최초 발생 비억제, 큐 64건 상한 드롭, 민감정보 누출 0건', async () => {
  // 1) http://, file://, 자격증명 포함 URL, 제어문자 URL 모두 비활성화 + 경고 발생 + 전송 0건
  const warnings: string[] = [];
  let unexpectedFetchCalls = 0;
  for (const invalidUrl of [
    'http://hooks.example.com/webhooks/secret-token',
    'file:///etc/passwd',
    'https://user:pass@hooks.example.com/webhooks/tok',
    'https://hooks.example.com/webhooks/tok\nheader',
  ]) {
    const disabledNotifier = new P0AlertNotifier({
      webhookUrl: invalidUrl,
      onWarn: (msg) => warnings.push(msg),
      fetchImpl: async () => {
        unexpectedFetchCalls += 1;
        return new Response('ok');
      },
    });
    assert.equal(disabledNotifier.snapshot().enabled, false);
    assert.equal(disabledNotifier.snapshot().maskedTarget, null);
    const r = disabledNotifier.notifyP0({
      eventType: 'halted',
      title: '테스트',
      detail: '전송 금지 확인',
    });
    assert.deepEqual(r, { queued: false, reason: 'disabled' });
    await disabledNotifier.close(100);
  }
  assert.equal(unexpectedFetchCalls, 0);
  assert.equal(warnings.length, 4);
  for (const w of warnings) {
    assert.equal(w.includes('secret-token'), false, '경고 메시지에도 토큰 원문이 노출되면 안 된다');
    assert.equal(w.includes('user:pass'), false, '경고 메시지에 자격증명이 노출되면 안 된다');
  }

  // 2) 로컬 루프백 모의 HTTP 서버로 실제 redirect: 'error' 및 3초 타임아웃 무블로킹·무예외 검증
  let serverMode: 'ok' | 'redirect' | 'hang' = 'redirect';
  const receivedBodies: string[] = [];
  const mockWebhookServer = createHttpServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => {
      raw += c.toString('utf8');
    });
    req.on('end', () => {
      receivedBodies.push(raw);
      if (serverMode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9/evil' });
        res.end();
        return;
      }
      if (serverMode === 'hang') {
        // timeoutMs 초과 유도
        const t = setTimeout(() => {
          res.writeHead(200);
          res.end('late');
        }, 500);
        t.unref();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => mockWebhookServer.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (mockWebhookServer.address() as { port: number }).port;
    const loopbackUrl = `http://127.0.0.1:${port}/webhooks/SUPER_SECRET_HOOK_TOKEN?sig=QuerySecret999`;

    // allowLoopbackHttpForTest 미지정 시 루프백이라도 http:// 거부!
    const rejectedLoopback = new P0AlertNotifier({ webhookUrl: loopbackUrl, onWarn: () => {} });
    assert.equal(rejectedLoopback.snapshot().enabled, false);

    // 단위 테스트 명시 옵션(allowLoopbackHttpForTest: true) 주입 시 redirect: 'error' 및 타임아웃 검증
    const liveLoopbackNotifier = new P0AlertNotifier({
      webhookUrl: loopbackUrl,
      allowLoopbackHttpForTest: true,
      timeoutMs: 120,
      cooldownMs: 0,
    });
    assert.equal(liveLoopbackNotifier.snapshot().maskedTarget, `http://127.0.0.1:${port}/[REDACTED]`);

    // 302 리다이렉트 시 redirect:'error'에 의해 실패 카운트 증가 + 호출부 무예외
    const startCallMs = performance.now();
    const q1 = liveLoopbackNotifier.notifyP0({
      eventType: 'halted',
      entityKey: 'redirect-check',
      title: '리다이렉트 차단 검증',
      detail: '정상',
    });
    const syncElapsedMs = performance.now() - startCallMs;
    assert.equal(q1.queued, true);
    assert.ok(syncElapsedMs < 25, 'notifyP0 호출부는 동기 즉시 반환(무블로킹)이어야 한다');
    await liveLoopbackNotifier.flush(1_000);
    assert.equal(liveLoopbackNotifier.snapshot().failedCount, 1);
    assert.equal(liveLoopbackNotifier.snapshot().sentCount, 0);

    // 응답 지연(hang) 시 AbortSignal.timeout에 의해 자동 중단 + 무예외
    serverMode = 'hang';
    liveLoopbackNotifier.notifyP0({
      eventType: 'backup_failed',
      entityKey: 'timeout-check',
      title: '타임아웃 격리 검증',
      detail: '응답 지연',
    });
    await liveLoopbackNotifier.flush(1_000);
    assert.equal(liveLoopbackNotifier.snapshot().failedCount, 2);

    // 정상 200 응답 및 민감정보 마스킹 전송 확인
    serverMode = 'ok';
    liveLoopbackNotifier.notifyP0({
      eventType: 'foreign_order',
      entityKey: 'fo-1',
      title: '민감정보 마스킹 검증 Bearer eyJhbGciOiJIUzI1NiJ9.secret',
      detail: `웹훅=${loopbackUrl} appkey="KISKEY999" appsecret=KISSECRET888 access_token="ATOK777" CANO=50123456 ACNT_PRDT_CD=01 계좌 50123456-01`,
    });
    await liveLoopbackNotifier.flush(1_000);
    assert.equal(liveLoopbackNotifier.snapshot().sentCount, 1);

    const lastPayload = receivedBodies.at(-1) ?? '';
    for (const forbidden of [
      'SUPER_SECRET_HOOK_TOKEN',
      'QuerySecret999',
      'eyJhbGciOiJIUzI1NiJ9.secret',
      'KISKEY999',
      'KISSECRET888',
      'ATOK777',
      '50123456',
      '50123456-01',
    ]) {
      assert.equal(
        lastPayload.includes(forbidden),
        false,
        `전송 페이로드에 민감 패턴(${forbidden})이 절대 누출되면 안 된다: ${lastPayload}`,
      );
    }
    await liveLoopbackNotifier.close(500);
  } finally {
    await new Promise<void>((r) => mockWebhookServer.close(() => r()));
  }

  // 3) (eventType, entityKey) 쿨다운 분리 + 3대 이벤트 최초 발생 비억제 + 큐 상한(64건) 초과 드롭 검증
  let clockMs = 1_000_000;
  let releaseGate!: () => void;
  const gatePromise = new Promise<void>((r) => {
    releaseGate = r;
  });
  const capturedInit: RequestInit[] = [];

  const qNotifier = new P0AlertNotifier({
    webhookUrl: 'https://discord.com/api/webhooks/123456789/DISCORD_SECRET_TOKEN',
    cooldownMs: 60_000,
    maxQueueSize: 64,
    now: () => clockMs,
    fetchImpl: async (_u, init) => {
      capturedInit.push(init ?? {});
      await gatePromise;
      return new Response('ok', { status: 200 });
    },
  });

  // 동일 entityKey라도 halted / reconcile_contradiction / foreign_order는 각각 독립 키로 최초 즉시 적재!
  assert.equal(qNotifier.notifyP0({ eventType: 'halted', entityKey: 'acc1', title: 't', detail: 'd' }).queued, true);
  assert.equal(
    qNotifier.notifyP0({ eventType: 'reconcile_contradiction', entityKey: 'acc1', title: 't', detail: 'd' }).queued,
    true,
  );
  assert.equal(
    qNotifier.notifyP0({ eventType: 'foreign_order', entityKey: 'acc1', title: 't', detail: 'd' }).queued,
    true,
  );
  // 동일 (halted, acc1) 쿨다운 내 2회차는 억제!
  assert.deepEqual(
    qNotifier.notifyP0({ eventType: 'halted', entityKey: 'acc1', title: 't', detail: 'd' }),
    { queued: false, reason: 'cooldown' },
  );
  // 다른 entityKey(acc2)는 쿨다운 분리로 즉시 적재!
  assert.equal(qNotifier.notifyP0({ eventType: 'halted', entityKey: 'acc2', title: 't', detail: 'd' }).queued, true);

  // 큐를 64건 가득 채운 뒤 초과분 드롭 확인 (현재 1건은 pumpLoop가 shift하여 전송 대기 중이므로 큐에 3건 존재 -> 61건 추가 시 64건 도달)
  for (let i = 0; i < 61; i++) {
    const res = qNotifier.notifyP0({
      eventType: 'feed_degraded',
      entityKey: `sym-${i}`,
      title: '큐 채우기',
      detail: '정상',
    });
    assert.equal(res.queued, true);
  }
  const overflowRes = qNotifier.notifyP0({
    eventType: 'feed_degraded',
    entityKey: 'sym-overflow',
    title: '초과',
    detail: '드롭 확인',
  });
  assert.deepEqual(overflowRes, { queued: false, reason: 'queue_full' });
  assert.equal(qNotifier.snapshot().droppedCount, 1);
  assert.equal(qNotifier.snapshot().suppressedCount, 1);
  assert.equal(
    JSON.stringify(qNotifier.snapshot()).includes('DISCORD_SECRET_TOKEN'),
    false,
    '/api/state 용 snapshot()에 웹훅 토큰이 절대 포함되면 안 된다',
  );

  releaseGate();
  await qNotifier.flush(2_000);
  assert.equal(capturedInit[0]?.redirect, 'error', 'fetch 옵션에 redirect: error가 강제되어야 한다');
  assert.equal(qNotifier.snapshot().sentCount, 65);

  // 쿨다운(60초) 경과 후에는 동일 (halted, acc1)도 다시 정상 전송!
  clockMs += 60_001;
  assert.equal(qNotifier.notifyP0({ eventType: 'halted', entityKey: 'acc1', title: 't2', detail: 'd2' }).queued, true);
  await qNotifier.close(1_000);

  // 공용 redactSensitive / summarizeMaskedWebhookTarget 직접 검증
  assert.equal(
    summarizeMaskedWebhookTarget('https://hooks.slack.com/services/T111/B222/SECRET333?foo=bar'),
    'https://hooks.slack.com/[REDACTED]',
  );
  const redactedSample = redactSensitive(
    'Error posting to https://hooks.slack.com/services/T111/B222/SECRET333?token=abc with Bearer tok_live_999 and {"appsecret":"MY_KIS_SEC","cano":"50998877"} acct 50998877-01',
  );
  for (const leak of ['T111', 'B222', 'SECRET333', 'tok_live_999', 'MY_KIS_SEC', '50998877']) {
    assert.equal(redactedSample.includes(leak), false, `누출 금지 문자열 발견: ${leak}`);
  }
});

test('4. [1-4] systemd --user 유닛 템플릿 3종 및 한국어 운영 문서 필수 보안·재시작 지시자 정합성 검증', () => {
  const mainUnit = readFileSync(resolve('deploy/systemd/gon-stock03.service'), 'utf8');
  const backupUnit = readFileSync(resolve('deploy/systemd/gon-stock03-backup.service'), 'utf8');
  const backupTimer = readFileSync(resolve('deploy/systemd/gon-stock03-backup.timer'), 'utf8');
  const guideDoc = readFileSync(resolve('docs/operations/systemd-supervision.md'), 'utf8');

  for (const requiredDirective of [
    'WorkingDirectory=%h/srv/gon-stock03/active',
    'UMask=0077',
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'EnvironmentFile=-%h/.config/gon-stock03/alert-webhook.env',
    'Environment=NODE_ENV=production',
    'Environment=TZ=Asia/Seoul',
    'Environment=HOST=127.0.0.1',
    'Environment=STOCK_PORT=4304',
    'Environment=STOCK_COMPAT_PORT=4303',
    'Environment=STOCK_DATA_DIR=%h/.local/share/gon-stock03/data',
    'Environment=STOCK_BACKUP_DIR=%h/.local/state/gon-stock03/backups',
    'Environment=XDG_STATE_HOME=%h/.local/state',
    'Environment=INFISICAL_AUTH_FILE=%h/.config/gon-stock03/infisical-auth.json',
    'Environment=STOCK_SHUTDOWN_TIMEOUT_MS=10000',
    'Environment=STOCK_FORCE_EXIT_TIMEOUT_MS=20000',
    'ExecStart=/usr/bin/node --import tsx scripts/start-prod.ts',
    'Restart=on-failure',
    'RestartSec=5',
    'StartLimitIntervalSec=300',
    'StartLimitBurst=3',
    'KillSignal=SIGTERM',
    'TimeoutStopSec=30',
    'WantedBy=default.target',
  ]) {
    assert.ok(
      mainUnit.includes(requiredDirective),
      `gon-stock03.service에 ${requiredDirective} 지시자가 포함되어야 한다`,
    );
  }
  const activeLines = mainUnit
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  assert.equal(
    activeLines.some((line) => line.startsWith('User=') || line.startsWith('Group=')),
    false,
    '비루트 systemd --user 유닛에는 시스템 유닛 전용 User=/Group= 지시자가 없어야 한다',
  );
  assert.equal(mainUnit.includes('User=root'), false, '비루트 실행이어야 한다');

  assert.ok(backupUnit.includes('Type=oneshot'));
  assert.ok(backupUnit.includes('WorkingDirectory=%h/srv/gon-stock03\n'));
  assert.equal(
    backupUnit.includes('WorkingDirectory=%h/srv/gon-stock03/active'),
    false,
    'flock 대기 중 active 교체 경합을 막기 위해 WorkingDirectory는 고정 상위 루트여야 한다',
  );
  assert.ok(backupUnit.includes('UMask=0077'));
  assert.ok(backupUnit.includes('NoNewPrivileges=yes'));
  assert.ok(backupUnit.includes('/usr/bin/flock -F -w 240 %h/.local/state/gon-stock03/prod-ops.lock'));
  assert.ok(
    backupUnit.includes('/usr/bin/env --chdir=%h/srv/gon-stock03/active /usr/bin/node --import tsx'),
  );
  assert.equal(
    backupUnit.includes('ExecStartPost='),
    false,
    'flock 재획득 틈을 막기 위해 ExecStartPost 대신 단일 ExecStart --and-verify를 사용해야 한다',
  );
  assert.ok(
    backupUnit.includes(
      '%h/srv/gon-stock03/active/scripts/backup-sqlite.ts --and-verify --data-dir %h/.local/share/gon-stock03/data --backup-dir %h/.local/state/gon-stock03/backups --live-data-dir %h/.local/share/gon-stock03/data --temp-dir %h/.local/state/gon-stock03/rehearsal',
    ),
  );

  assert.ok(backupTimer.includes('Mon..Fri'));
  assert.ok(backupTimer.includes('16:10:00'));
  assert.ok(backupTimer.includes('Asia/Seoul'));
  assert.ok(backupTimer.includes('Persistent=true'));
  assert.ok(backupTimer.includes('AccuracySec=1min'));
  assert.ok(backupTimer.includes('WantedBy=timers.target'));

  for (const keyword of [
    '0600',
    '127.0.0.1',
    'backup:verify',
    'GON_STOCK_ALERT_WEBHOOK_URL',
    'protectiveResumeOnRestart',
    'prod-ops.lock',
    '/tmp/gon-stock03-kis.lock',
    '/tmp/gon-stock03-kis-sync.lock',
    '-w 240',
    '--chdir=%h/srv/gon-stock03/active',
  ]) {
    assert.ok(guideDoc.includes(keyword), `운영 가이드에 ${keyword} 안내가 포함되어야 한다`);
  }
});

/**
 * 재시작 직전 정상 무장 + 관리 보유 포지션 1종목 이상이 갖춰진 영속 SQLite DB를 준비하는 헬퍼.
 */
function prepareArmedSessionDbForRestart(params: {
  dbPath: string;
  leaseDir: string;
  armedDayIso?: string;
  armedAtIso?: string;
  optInProtectiveResume?: boolean;
  managedHoldings?: ReadonlyArray<{ code: string; name: string; qty: number; avgPrice: number; stopPrice: number }>;
  mutateBeforeClose?: (ctx: { store: Store; account: string }) => void;
}): { account: string } {
  const armedDay = params.armedDayIso ?? TRADE_DAY_ISO;
  const armedAt = params.armedAtIso ?? `${armedDay}T00:30:00.000Z`;
  const holdings =
    params.managedHoldings ?? [
      { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
    ];

  const h = createOpsHarness({
    dbPath: params.dbPath,
    leaseDir: params.leaseDir,
    initialNowMs: Date.parse(armedAt),
  });
  const account = h.kis.accountFingerprint();
  const cur = h.store.autopilotConfig();
  h.store.updateAutopilotPolicy(cur.revision, {
    protectiveResumeOnRestart: params.optInProtectiveResume ?? true,
    executionMode: 'live_paper',
  });
  h.store.setAutopilotArmedState(true, armedAt, {
    armedDay,
    sessionId: 'prior-session-1',
    clearHalt: true,
  });

  for (const item of holdings) {
    h.store.saveAutopilotPosition(account, {
      code: item.code,
      name: item.name,
      kind: 'stock',
      qty: item.qty,
      sellableQty: item.qty,
      averagePrice: item.avgPrice,
      currentPrice: item.avgPrice,
      highestPrice: item.avgPrice,
      atrValue: 1_000,
      stopLossPrice: item.stopPrice,
      chandelierStopPrice: item.stopPrice,
      effectiveStopPrice: item.stopPrice,
      takeProfitPrice: Math.round(item.avgPrice * 1.08),
      distanceToStopPct: 3.5,
      entryDay: armedDay,
      carriedOver: false,
      managedByAutopilot: true,
      managedQty: item.qty,
      updatedAt: armedAt,
    });
    h.store.setPositionOwnerQty(account, item.code, 'autopilot', item.qty, armedAt);
  }

  params.mutateBeforeClose?.({ store: h.store, account });
  // 프로세스 비정상 종료/재시작 시뮬레이션: disarm()을 호출하지 않고 리소스만 닫아 DB armed=true를 남긴다!
  h.store.close();
  return { account };
}

test('5. [1-5 역할 분리 + 8대 게이트 부정 케이스 14종] PaperAutopilot/makeServer 단독 생성 시 미진입 증명 및 8대 게이트 단독 미충족 시 모두 disarmed 유지 + 사유·P0 알림 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-p1a2-gates-'));
  try {
    // (0) 역할 분리 증명: 8대 조건을 100% 만족하는 영속 DB로 Store + PaperAutopilot + makeServer를 생성해도
    // evaluateStartupProtectiveResume 호출 전에는 절대 protective_only에 진입하지 않는다!
    {
      const caseDir = join(root, 'case-inert');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      assert.equal(h.store.autopilotConfig().armed, false, 'Store 생성자는 DB armed를 해제해야 한다');
      assert.equal(h.store.autopilotRestartContext().priorArmed, true, '직전 armed 컨텍스트는 보존되어야 한다');
      assert.equal(h.autopilot.isArmed(), false, 'PaperAutopilot 단독 생성 시 미무장');
      assert.equal(h.autopilot.isProtectiveOnlyLatched(), false, 'PaperAutopilot 단독 생성 시 래치 비활성');
      assert.equal(h.autopilot.snapshot().phase, 'disarmed');

      const httpSrv = makeServer(
        h.store,
        h.kis,
        [0],
        undefined,
        { now: () => INTRADAY_MS },
        undefined,
        undefined,
        undefined,
        h.notifier,
      );
      assert.equal(httpSrv.autopilot.isArmed(), false, 'makeServer 단독 생성 시에도 절대 자동 재개하지 않는다');
      assert.equal(httpSrv.autopilot.snapshot().phase, 'disarmed');
      await httpSrv.shutdownGracefully(200);
      await h.closeAll();
    }

    // 헬퍼: 단일 부정 시나리오 실행기
    async function runNegativeGateCase(
      name: string,
      setup: (paths: { dbPath: string; leaseDir: string }) => Promise<{
        harness: ReturnType<typeof createOpsHarness>;
        extraCleanup?: () => Promise<void> | void;
      }>,
      expectedReasonPattern: RegExp,
      expectHaltedPhase = false,
    ) {
      const caseDir = join(root, `neg-${name}`);
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { harness, extraCleanup } = await setup({ dbPath, leaseDir });
      try {
        harness.mockState.positions = [
          {
            pdno: '005930',
            prdt_name: '삼성전자',
            hldg_qty: '10',
            ord_psbl_qty: '10',
            pchs_avg_pric: '70000',
            prpr: '70000',
          },
        ];
        const evalRes = await evaluateStartupProtectiveResume(harness.autopilot);
        assert.equal(evalRes.resumed, false, `[${name}] resumed는 false여야 한다`);
        assert.equal(evalRes.outcome, 'remained_disarmed', `[${name}] outcome은 remained_disarmed여야 한다`);
        assert.equal(
          evalRes.blockReasons.some((r) => expectedReasonPattern.test(r)),
          true,
          `[${name}] 차단 사유(${evalRes.blockReasons.join(' ; ')})가 ${String(expectedReasonPattern)}와 일치해야 한다`,
        );
        const snap = harness.autopilot.snapshot();
        assert.equal(snap.armed, false, `[${name}] armed는 false 유지`);
        assert.equal(snap.protectiveOnlyLatch, false, `[${name}] protectiveOnlyLatch는 false 유지`);
        assert.equal(
          snap.phase,
          expectHaltedPhase ? 'halted' : 'disarmed',
          `[${name}] phase 확인`,
        );
        assert.equal(
          harness.recordedAlerts.some((a) => a.eventType === 'protective_resume_status'),
          true,
          `[${name}] protective_resume_status P0 알림이 발행되어야 한다`,
        );
      } finally {
        await extraCleanup?.();
        await harness.closeAll();
      }
    }

    // 케이스 1: 게이트 #1 미충족 (기본값 protectiveResumeOnRestart === false)
    await runNegativeGateCase(
      'gate1-default-false',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: false });
        const harness = createOpsHarness({ dbPath, leaseDir });
        assert.equal(DEFAULT_PAPER_AUTOPILOT_POLICY.protectiveResumeOnRestart, false);
        return { harness };
      },
      /GATE_1_OPT_IN_DISABLED/,
    );

    // 케이스 2: 게이트 #2 미충족 (전일 KRX 거래일 세션)
    await runNegativeGateCase(
      'gate2-prior-day',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          armedDayIso: PRIOR_DAY_ISO,
          armedAtIso: `${PRIOR_DAY_ISO}T01:00:00.000Z`,
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_2_DIFFERENT_TRADING_DAY/,
    );

    // 케이스 3: 게이트 #3-a 미충족 (직전 세션 armed=false)
    await runNegativeGateCase(
      'gate3a-not-prior-armed',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store }) => {
            store.setAutopilotArmedState(false, null);
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_3_NOT_PRIOR_ARMED/,
    );

    // 케이스 4: 게이트 #3-b 미충족 (position_owners[autopilot].qty === 0, 수동 보유만 존재)
    await runNegativeGateCase(
      'gate3b-zero-managed',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          managedHoldings: [],
          mutateBeforeClose: ({ store, account }) => {
            store.setPositionOwnerQty(account, '005930', 'manual', 10, INTRADAY_ISO);
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_3_NO_AUTOPILOT_MANAGED_HOLDINGS/,
    );

    // 케이스 5: 게이트 #4-a 미충족 (로컬 unknown/sending 주문 존재)
    await runNegativeGateCase(
      'gate4a-sending-unknown',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store }) => {
            store.savePaper({
              requestId: randomUUID(),
              code: '005930',
              side: 'sell',
              qty: 2,
              price: 69_000,
              createdAt: INTRADAY_ISO,
              tradeDate: TRADE_DAY_YMD,
              status: 'sending',
              filled: 0,
              remaining: 2,
              message: '전송 중 크래시',
            });
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_4_LOCAL_UNRESOLVED_ORDER/,
    );

    // 케이스 6: 게이트 #4-b 미충족 (재시작 전 미체결 매수 open buy 잔존)
    await runNegativeGateCase(
      'gate4b-open-buy',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store }) => {
            store.savePaper({
              requestId: randomUUID(),
              code: '000660',
              side: 'buy',
              qty: 3,
              price: 99_000,
              createdAt: INTRADAY_ISO,
              tradeDate: TRADE_DAY_YMD,
              status: 'accepted',
              brokerId: '0004001',
              organization: '01234',
              filled: 0,
              remaining: 3,
              message: '미체결 매수 잔존',
            });
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_4_OPEN_BUY_ORDER/,
    );

    // 케이스 7: 게이트 #5-a 미충족 (직전 전역 긴급정지 risk.halted 영속 보존)
    await runNegativeGateCase(
      'gate5a-halted',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store }) => {
            store.update((s) => {
              s.risk.halted = true;
            });
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_5_HALTED/,
      true,
    );

    // 케이스 8: 게이트 #5-b 미충족 (일일 손실 래치 재시작 후 영속 보존)
    await runNegativeGateCase(
      'gate5b-loss-latch',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store, account }) => {
            store.latchAccountLoss({
              account,
              day: TRADE_DAY_ISO,
              source: 'autopilot',
              baselineEquity: 58_000_000,
              observedEquity: 57_000_000,
              lossLimit: 300_000,
            });
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_5_DAILY_LOSS_LATCHED/,
    );

    // 케이스 9: 게이트 #5-c 미충족 (reconcile_contradiction / executionBuyHalt 영속 보존)
    await runNegativeGateCase(
      'gate5c-contradiction-halt',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store, account }) => {
            store.runInImmediateTx(() => {
              store.latchExecutionContradictionBuyHaltInTx({
                accountFingerprint: account,
                reason: '누적 체결수량 감소 모순',
                tradeDate: TRADE_DAY_YMD,
                brokerId: '0009999',
                requestId: null,
                nowIso: INTRADAY_ISO,
              });
            });
          },
        });
        return { harness: createOpsHarness({ dbPath, leaseDir }) };
      },
      /GATE_5_CONTRADICTION_OR_BUY_HALT/,
    );

    // 케이스 10: 게이트 #5-d 미충족 (KIS 서킷브레이커 활성)
    await runNegativeGateCase(
      'gate5d-circuit-breaker',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({ dbPath, leaseDir });
        const harness = createOpsHarness({ dbPath, leaseDir });
        harness.kis.tripCircuitBreaker('KIS 502 연속 장애');
        return { harness };
      },
      /GATE_5_CIRCUIT_BREAKER_ACTIVE/,
    );

    // 케이스 11: 게이트 #6-a 미충족 (타 프로세스/타 인스턴스 계좌 Lease 점유 충돌)
    await runNegativeGateCase(
      'gate6a-lease-conflict',
      async ({ dbPath, leaseDir }) => {
        const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir });
        const foreignLease = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: process.pid,
          instanceId: 'foreign-live-process',
          now: () => INTRADAY_MS,
        });
        foreignLease.acquire(account);
        const harness = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
        return {
          harness,
          extraCleanup: () => foreignLease.close(),
        };
      },
      /GATE_6_ACCOUNT_LEASE_FAILED/,
    );

    // 케이스 12: 게이트 #6-b 미충족 (미확인 foreign_orders 감지 / probation 잔존 / 브로커 실보유 < 관리수량)
    await runNegativeGateCase(
      'gate6b-foreign-order',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({ dbPath, leaseDir });
        const harness = createOpsHarness({ dbPath, leaseDir });
        harness.mockState.rows.push({
          odno: '0099111',
          ord_gno_brno: '01234',
          ord_dt: TRADE_DAY_YMD,
          ord_tmd: '100100',
          pdno: '069500',
          prdt_name: 'KODEX 200',
          sll_buy_dvsn_cd: '01',
          ord_qty: '2',
          ord_unpr: '40000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '2',
          tot_ccld_amt: '80000',
          rmn_qty: '0',
          cncl_yn: 'N',
        });
        return { harness };
      },
      /GATE_6_FOREIGN_ORDER_PRESENT/,
    );

    await runNegativeGateCase(
      'gate6c-probation-present',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          mutateBeforeClose: ({ store, account }) => {
            store.setPositionOwnerQty(account, '000660', 'probation', 3, INTRADAY_ISO);
          },
        });
        const harness = createOpsHarness({ dbPath, leaseDir });
        const origPos = harness.mockState.positions;
        harness.mockState.positions = [
          ...origPos,
          {
            pdno: '000660',
            prdt_name: 'SK하이닉스',
            hldg_qty: '3',
            ord_psbl_qty: '3',
            pchs_avg_pric: '100000',
            prpr: '100000',
          },
        ];
        // runNegativeGateCase가 positions를 덮어쓰므로 onAfterBalanceBeforeDailyOrders 전에 복원되도록 설정
        const origRefresh = harness.broker.refresh.bind(harness.broker);
        harness.broker.refresh = (fresh) => {
          harness.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '10',
              ord_psbl_qty: '10',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
            {
              pdno: '000660',
              prdt_name: 'SK하이닉스',
              hldg_qty: '3',
              ord_psbl_qty: '3',
              pchs_avg_pric: '100000',
              prpr: '100000',
            },
          ];
          return origRefresh(fresh);
        };
        return { harness };
      },
      /GATE_6_PROBATION_PRESENT/,
    );

    await runNegativeGateCase(
      'gate6d-held-below-managed',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({ dbPath, leaseDir });
        const harness = createOpsHarness({ dbPath, leaseDir });
        const origRefresh = harness.broker.refresh.bind(harness.broker);
        harness.broker.refresh = (fresh) => {
          // 관리 수량은 10주인데 브로커 실보유는 매도 체결 기록 없이 6주로 부족!
          harness.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '6',
              ord_psbl_qty: '6',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
          ];
          return origRefresh(fresh);
        };
        return { harness };
      },
      /GATE_5_CONTRADICTION_OR_BUY_HALT|GATE_6_BROKER_HELD_BELOW_MANAGED/,
    );

    // 케이스 13: 게이트 #7 미충족 (KRX 달력 stale / 장외 시각 / 관리 종목 중 1개 거래정지 또는 시세 조회 실패)
    await runNegativeGateCase(
      'gate7a-calendar-stale',
      async ({ dbPath, leaseDir }) => {
        const staleDay = '2099-12-04';
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          armedDayIso: staleDay,
          armedAtIso: `${staleDay}T01:00:00.000Z`,
        });
        return {
          harness: createOpsHarness({
            dbPath,
            leaseDir,
            initialNowMs: Date.parse(`${staleDay}T01:15:00.000Z`),
          }),
        };
      },
      /GATE_7_CALENDAR_STALE/,
    );

    await runNegativeGateCase(
      'gate7b-outside-session',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({ dbPath, leaseDir });
        // 2026-12-04 08:20:00 KST (장전, 정규장 외) === 2026-12-03T23:20:00.000Z
        return {
          harness: createOpsHarness({
            dbPath,
            leaseDir,
            initialNowMs: Date.parse('2026-12-03T23:20:00.000Z'),
          }),
        };
      },
      /GATE_7_OUTSIDE_REGULAR_SESSION/,
    );

    await runNegativeGateCase(
      'gate7c-one-symbol-stopped',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({
          dbPath,
          leaseDir,
          managedHoldings: [
            { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
            { code: '000660', name: 'SK하이닉스', qty: 5, avgPrice: 100_000, stopPrice: 96_500 },
          ],
        });
        const harness = createOpsHarness({ dbPath, leaseDir });
        // 2종목 중 000660 단 1종목만 거래정지(stopped)!
        harness.mockState.stoppedQuoteCodes.add('000660');
        const origRefresh = harness.broker.refresh.bind(harness.broker);
        harness.broker.refresh = (fresh) => {
          harness.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '10',
              ord_psbl_qty: '10',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
            {
              pdno: '000660',
              prdt_name: 'SK하이닉스',
              hldg_qty: '5',
              ord_psbl_qty: '5',
              pchs_avg_pric: '100000',
              prpr: '100000',
            },
          ];
          return origRefresh(fresh);
        };
        return { harness };
      },
      /GATE_7_SYMBOL_QUOTE_STALE_OR_STOPPED \(000660\)/,
    );

    // 케이스 14: 게이트 #8 미충족 (최근 10분 내 4회째 재시작 -> recentRestartCount10m === 4 > 3)
    await runNegativeGateCase(
      'gate8-restart-burst-4th',
      async ({ dbPath, leaseDir }) => {
        prepareArmedSessionDbForRestart({ dbPath, leaseDir });
        // 1회~3회 재시작 후 다시 armed 상태로 크래시 시뮬레이션
        for (let r = 1; r <= 3; r++) {
          const interimStore = new Store(dbPath, {
            leaseOptions: { leaseDir },
            now: () => INTRADAY_MS - (4 - r) * 60_000,
          });
          interimStore.setAutopilotArmedState(true, INTRADAY_ISO, {
            armedDay: TRADE_DAY_ISO,
            sessionId: `restart-${r}`,
          });
          interimStore.close();
        }
        // 4회째 재오픈(10분 내 총 4회 재시작!)
        const harness = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
        assert.equal(harness.store.recentProcessRestartCount(600_000, INTRADAY_MS), 4);
        return { harness };
      },
      /GATE_8_RESTART_BURST_EXCEEDED/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('6. [1-5 전 조건 충족 시 protective_only 진입 & Sticky Mode Latch] 시간대 재계산·WS 단절/재연결 복구 후에도 래치 불변, 전 자동 매수 차단 + 보호매도 허용 + 운영자 명시 재무장 시에만 해제', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(INTRADAY_ISO) });
  const root = mkdtempSync(join(tmpdir(), 'gon-p1a2-resume-ok-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    try {
      seedDailyBars(h.store, ['005930', '000660'], TRADE_DAY_YMD);
      h.store.seedOrRaiseAutopilotBaseline({
        account: h.kis.accountFingerprint(),
        day: TRADE_DAY_ISO,
        currentEquity: 57_000_000,
        candidateBaselineEquity: 57_000_000,
        dailyLossLimit: 300_000,
        nowIso: `${TRADE_DAY_ISO}T00:00:00.000Z`,
      });
      h.store.saveAutopilotBaselineState(h.kis.accountFingerprint(), TRADE_DAY_ISO, {
        unverified: false,
        preOpenVerified: true,
        reason: null,
        updatedAt: `${TRADE_DAY_ISO}T00:00:00.000Z`,
      });
      // 005930 관리 10주 + 브로커 보유 15주(5주는 수동분), 외부 미체결 매도 2주 존재 -> 보호매도 상한은 min(10, 15-2, 13) = 10주!
      // 더 엄격한 상한 공식 확인을 위해 브로커 보유 10주 + 외부 확인된(acknowledged) 미체결 매도 3주 -> 보호매도 가능 상한 = min(10, 10 - 3, 7) = 7주!
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '7',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      // SignalBook에 000660 매수 후보도 미리 저장해 두어 protective_only 중 매수 틱이 와도 매수가 0건임을 증명
      h.store.saveAutopilotSignalBook(
        h.kis.accountFingerprint(),
        TRADE_DAY_ISO,
        'a'.repeat(64),
        {
          day: TRADE_DAY_ISO,
          inputsHash: 'a'.repeat(64),
          generatedAt: INTRADAY_ISO,
          midSession: false,
          cautiousMacro: false,
          studioCandidatesUsed: 0,
          subscribedCodes: ['005930', '000660'],
          warnings: [],
          candidates: [
            {
              code: '000660',
              name: 'SK하이닉스',
              kind: 'stock',
              sources: ['watchlist'],
              asOfDate: '20261203',
              lastClose: 99_000,
              atrValue: 1_500,
              entryTriggerPrice: 100_000,
              stopPrice: 96_500,
              chandelierStop: 96_500,
              takeProfitPrice: 108_000,
              breakoutOnly: false,
              relativeVolume: 1.5,
              votes: {
                trend: 1,
                squeeze: 1,
                meanReversion: 0,
                breakout: 1,
                studio: 0,
                totalScore: 3,
              },
              vetoed: false,
              vetoReasons: [],
              reasons: ['추세 돌파 후보'],
              heldQty: 0,
              exposureRoom: 2_000_000,
              allocatedBudget: 1_000_000,
              subscribed: true,
              studioEvidence: null,
            },
          ],
        },
        INTRADAY_ISO,
      );

      // 1) 단일 기동 함수로 8대 게이트 전수 통과 및 protective_only 진입
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, true);
      assert.equal(evalRes.outcome, 'entered_protective_only');
      assert.deepEqual(evalRes.blockReasons, []);

      // 초기 WS 연결 ACK 완료
      assert.equal(h.sockets.length, 1);
      h.sockets[0]!.emit('open');
      h.sockets[0]!.acknowledgeAll(['005930']);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();

      const snap1 = h.autopilot.snapshot();
      assert.equal(snap1.armed, true);
      assert.equal(snap1.wsMode, 'live_ws');
      assert.equal(snap1.phase, 'protective_only', 'WS onReady 후에도 phase는 protective_only여야 한다');
      assert.equal(snap1.protectiveOnlyLatch, true, 'Sticky Mode Latch 활성');
      assert.equal(snap1.effectiveLimits.ledgerBuyAllowed, false, '신규 매수는 전면 불허 표시');

      // 2) 장중 시간대 전환(개장 직후 / 장중 / 마감 직전) 재계산 후에도 Sticky Mode Latch 100% 불변!
      for (const timeIso of [
        '2026-12-04T00:05:00.000Z', // 09:05 KST (opening)
        '2026-12-04T03:00:00.000Z', // 12:00 KST (intraday)
        '2026-12-04T06:15:00.000Z', // 15:15 KST (closing)
      ]) {
        assert.equal(
          h.autopilot.recomputeSessionPhaseForTime(Date.parse(timeIso)),
          'protective_only',
        );
        assert.equal(h.autopilot.isProtectiveOnlyLatched(), true);
      }

      // 3) WS 단절(defense_only_rest 폴백 + feed_degraded P0 알림) -> 재연결 복구 후에도 protectiveOnlyLatch 100% 불변!
      h.sockets[0]!.close();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');
      assert.equal(h.autopilot.snapshot().phase, 'protective_only');
      assert.equal(
        h.recordedAlerts.some((a) => a.eventType === 'feed_degraded'),
        true,
        '장중 WS 단절 시 feed_degraded P0 알림이 발행되어야 한다',
      );

      // 백오프 시간 경과 후 수퍼바이저 WS 재연결 복구 유도
      h.advanceTime(65_000);
      t.mock.timers.tick(65_000);
      await h.autopilot.runSupervisorTick();
      assert.equal(h.sockets.length, 2);
      h.sockets[1]!.emit('open');
      h.sockets[1]!.acknowledgeAll(['005930']);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');
      assert.equal(
        h.autopilot.snapshot().phase,
        'protective_only',
        'defense_only_rest에서 WS가 복구되어도 protective_only 캡은 절대 해제되지 않는다',
      );
      assert.equal(h.autopilot.isProtectiveOnlyLatched(), true);

      // 4) 모든 자동 경로 신규 매수 전면 차단 검증 (미보유 후보는 아예 WS 미구독 + 구독 종목 돌파/익절 틱에도 매수·일반익절 0건 + autopilot/morning submit 차단)
      assert.deepEqual(
        h.autopilot.snapshot().session.subscribedCodes,
        ['005930'],
        'protective_only에서는 미보유 매수 후보(000660)를 구독하지 않고 관리 보유 종목(005930)만 구독해야 한다',
      );
      const hhmmssNow = new Date(h.getNow() + 9 * 3_600_000)
        .toISOString()
        .slice(11, 19)
        .replaceAll(':', '');
      // 보유 종목 일반 익절가(75,600원 이상) 틱이 와도 protective_only에서는 일반 익절이나 추가 매수를 하지 않음!
      h.sockets[1]!.pushPriceTick('005930', 78_000, 10, hhmmssNow, TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(h.mockState.submittedOrders.length, 0, '신규 매수 및 일반 익절 발주 0건');

      const fp = h.kis.accountFingerprint();
      const curCfg = h.store.autopilotConfig();
      await assert.rejects(
        () =>
          h.broker.submit(
            { requestId: randomUUID(), code: '000660', side: 'buy', qty: 1, price: 100_000 },
            () => {},
            undefined,
            undefined,
            {
              capability: AUTOPILOT_SUBMIT_CAPABILITY,
              account: fp,
              day: TRADE_DAY_ISO,
              signalKey: 'prot-blocked-buy-1',
              intent: 'entry',
              assetKind: 'stock',
              policy: curCfg.policy,
              expectedPolicyRevision: curCfg.revision,
            },
          ),
        (err: unknown) => err instanceof KisNotSent && /protective_only/.test(err.message),
      );

      const morningCand: MorningCandidate = {
        code: '069500',
        name: 'KODEX 200',
        held: 0,
        closes: [39_500, 39_700, 39_900],
        asOf: '20261203',
        reference: 39_900,
        exit: 38_500,
        limit: 500_000,
        relativeVolume: 1.4,
      };
      const morningRep: MorningReport = {
        id: 'rep-prot-1',
        day: TRADE_DAY_ISO,
        createdAt: `${TRADE_DAY_ISO}T08:10:00.000+09:00`,
        cutoff: `${TRADE_DAY_ISO}T08:20:00.000+09:00`,
        approvedAt: `${TRADE_DAY_ISO}T08:30:00.000+09:00`,
        cash: 50_000_000,
        equity: 57_000_000,
        holdings: [],
        conclusion: '정상',
        exposureComplete: true,
        universe: 5,
        evaluated: 5,
        watch: [],
        candidates: [morningCand],
        retainedCash: 10_000_000,
        dailyLoss: 500_000,
        news: [],
        indicators: [],
        gaps: [],
      };
      await assert.rejects(
        () =>
          h.broker.submit(
            { requestId: randomUUID(), code: '069500', side: 'buy', qty: 1, price: 40_000 },
            () => {},
            undefined,
            { report: morningRep, candidate: morningCand, account: fp },
          ),
        (err: unknown) => err instanceof KisNotSent && /protective_only/.test(err.message),
      );

      // 5) 보유 관리 종목(005930) 손절선 이하 하락 시 보호매도(protective_exit) 정상 집행 허용(상한 7주 준수)!
      h.advanceTime(2_000);
      t.mock.timers.tick(2_000);
      const hhmmssDrop = new Date(h.getNow() + 9 * 3_600_000)
        .toISOString()
        .slice(11, 19)
        .replaceAll(':', '');
      h.mockState.priceByCode['005930'] = {
        price: '66000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };
      h.sockets[1]!.pushPriceTick('005930', 66_000, 20, hhmmssDrop, TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();

      assert.equal(
        h.mockState.submittedOrders.length,
        1,
        `보호매도 주문 1건이 전송되어야 한다: ${JSON.stringify(h.autopilot.snapshot().events.slice(0, 4))}`,
      );
      assert.equal(h.mockState.submittedOrders[0]?.trId, 'VTTC0011U', '현금 매도 TR 확인');
      assert.equal(
        h.mockState.submittedOrders[0]?.body.ORD_QTY,
        '7',
        '매도가능수량(7주) 상한 공식이 정확히 적용되어야 한다',
      );

      // 보호매도가 전량 체결되도록 브로커 상태 정리 후 운영자 명시적 재무장(arm) 검증
      const sellRow = h.mockState.rows[0]!;
      sellRow.tot_ccld_qty = '7';
      sellRow.tot_ccld_amt = String(7 * 66_000);
      sellRow.rmn_qty = '0';
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '3',
          ord_psbl_qty: '3',
          pchs_avg_pric: '70000',
          prpr: '68000',
        },
      ];
      h.mockState.priceByCode['005930']!.price = '68000';
      // 개장 전 검증 기준자산 세팅(ledgerBuyAllowed 확인용)
      h.store.saveAutopilotBaselineState(fp, TRADE_DAY_ISO, {
        unverified: false,
        preOpenVerified: true,
        reason: null,
        updatedAt: INTRADAY_ISO,
      });

      const rearmedSnap = await h.autopilot.arm({ expectedRevision: h.store.autopilotConfig().revision });
      assert.equal(rearmedSnap.armed, true);
      assert.equal(rearmedSnap.protectiveOnlyLatch, false, '운영자 명시 재무장 시 protectiveOnlyLatch가 해제되어야 한다');
      assert.notEqual(rearmedSnap.phase, 'protective_only');

      const latestSock = h.sockets.at(-1)!;
      latestSock.emit('open');
      latestSock.acknowledgeAll(rearmedSnap.session.subscribedCodes);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().phase, 'live_ws');
      assert.equal(h.autopilot.snapshot().effectiveLimits.ledgerBuyAllowed, true);
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('7. [1-6 PR #349 Minor r3-m2 & r3-m1] 재앵커링 결과 paper_audit(owner-reanchor)·시스템 이벤트 기록 및 첫 시드/재앵커링 매도 경합 1회 유예(오탐 0건) + 2회차 실제 소실 100% 즉시 잠금', async () => {
  // === Part A: r3-m2 (consumePendingPositionOwnerReanchorInTx 결과 감사·시스템 이벤트 기록) ===
  {
    const h = createOpsHarness();
    try {
      const fp = h.kis.accountFingerprint();
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '100',
          ord_psbl_qty: '100',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);

      // autopilot 60주 / manual 40주 상태에서 원장 오염(autopilot=80주, manual=40주 -> 합계 120 > 실보유 80)으로 모순 유발
      h.store.saveAutopilotPosition(fp, {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 100,
        sellableQty: 100,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 70_000,
        atrValue: 1_000,
        stopLossPrice: 67_500,
        chandelierStopPrice: 67_500,
        effectiveStopPrice: 67_500,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.5,
        entryDay: TRADE_DAY_ISO,
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 80,
        updatedAt: INTRADAY_ISO,
      });
      h.store.setPositionOwnerQty(fp, '005930', 'autopilot', 80, INTRADAY_ISO);
      h.store.setPositionOwnerQty(fp, '005930', 'manual', 40, INTRADAY_ISO);

      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '50',
          ord_psbl_qty: '50',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, true);
      assert.equal(
        h.recordedAlerts.some((a) => a.eventType === 'reconcile_contradiction'),
        true,
        '모순 감지 시 reconcile_contradiction P0 알림이 발행되어야 한다',
      );

      // 운영자 수동 잠금 해제 -> owner_reanchor_pending = 1 설정됨 -> 다음 refresh에서 재앵커링 수행!
      await h.broker.clearExecutionBuyHalt({
        reason: '브로커 실잔고 50주 기준으로 포지션 소유자 재정렬 승인',
      });
      await h.broker.refresh(true);

      assert.equal(h.broker.executionBuyHaltSnapshot().locked, false);
      const reanchorReqId = `owner-reanchor:${fp}:005930`;
      const audits = h.store.paperAudit(reanchorReqId);
      assert.equal(audits.length, 1, 'paper_audit에 owner-reanchor 감사 행이 기록되어야 한다');
      assert.equal(audits[0]?.action, 'owner-reanchor');
      assert.deepEqual(audits[0]?.ownerReanchor, {
        code: '005930',
        heldQty: 50,
        beforeManagedQty: 80,
        afterManagedQty: 50,
        beforeOwners: { autopilot: 80, manual: 40, probation: 0, total: 120 },
        afterOwners: { autopilot: 50, manual: 0, probation: 0, total: 50 },
      });

      // 주문 감사 타임라인 파서(UI/API) 호환성까지 검증
      const timeline = projectAuditTimeline(audits, reanchorReqId);
      const parsedUiTimeline = parseAuditTimelineStrict(timeline);
      assert.equal(parsedUiTimeline.ok, true);
      if (parsedUiTimeline.ok) {
        assert.equal(parsedUiTimeline.entries.length, 1);
        assert.equal(parsedUiTimeline.entries[0]?.action, 'owner-reanchor');
      }

      const sysEvents = h.store.events();
      assert.equal(
        sysEvents.some((ev) => ev.title === '포지션 소유자 원장 재앵커링 반영' && ev.detail.includes('80→50주')),
        true,
        '시스템 이벤트에도 변경 전후 관리·소유자 수량이 기록되어야 한다',
      );
    } finally {
      await h.closeAll();
    }
  }

  // === Part B-1: 기존 보유 종목(existingCursor !== null)의 balance(100) -> dailyOrders(sell 30) 지연 경합 오탐 0건 ===
  {
    const h = createOpsHarness();
    try {
      const fp = h.kis.accountFingerprint();
      // T0: 정상 100주 기존 보유 시드 완료(existingCursor !== null)
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '100',
          ord_psbl_qty: '100',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);
      assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100);

      // T1: balance 조회 시점에는 아직 100주였으나 직후 dailyOrders 조회 전에 매도 30주 체결!
      h.mockState.onAfterBalanceBeforeDailyOrders = () => {
        h.mockState.rows.push({
          odno: '0077001',
          ord_gno_brno: '01234',
          ord_dt: TRADE_DAY_YMD,
          ord_tmd: '101501',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '01',
          ord_qty: '30',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '30',
          tot_ccld_amt: '2100000',
          rmn_qty: '0',
          cncl_yn: 'N',
        });
        h.mockState.positions = [
          {
            pdno: '005930',
            prdt_name: '삼성전자',
            hldg_qty: '70',
            ord_psbl_qty: '70',
            pchs_avg_pric: '70000',
            prpr: '70000',
          },
        ];
        h.mockState.onAfterBalanceBeforeDailyOrders = undefined;
      };

      await h.broker.refresh(true); // T1 (confirmedSellCapacity=0이므로 커서 선행 전진 차단)
      await h.broker.refresh(true); // T2: balance=70, dailyOrders=sell 30 -> 1회차부터 오탐 0건 수렴!
      assert.equal(
        h.broker.executionBuyHaltSnapshot().locked,
        false,
        '기존 보유 종목의 잔고 지연 매도 경합에서 오탐 잠금이 발생하면 안 된다',
      );
      assert.equal(
        h.store.symbolPositionOwners(fp, '005930').total,
        70,
        '실잔고 70주로 안전하게 수렴해야 한다',
      );
    } finally {
      await h.closeAll();
    }
  }

  // === Part B-2: 첫 시드 직후 1회차 모호 초과 시 owners 동결·매수 보류 후 2회차 신규 체결 도착 시 해소 / 미도착 시 즉시 잠금 ===
  {
    const h = createOpsHarness();
    try {
      const fp = h.kis.accountFingerprint();
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '100',
          ord_psbl_qty: '100',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);
      assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100);

      // T1(첫 시드 직후 1회차): 브로커 잔고만 70주로 감소하고 dailyOrders에는 아직 신규 매도 체결이 없음 -> 1회 유예(owners=100 동결 + 매수 보류)
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '70',
          ord_psbl_qty: '70',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, false, '1회차 단발 불일치는 유예되어야 한다');
      assert.equal(h.store.hasPendingPositionOwnerSeedGraceStrike(fp), true, '1회차 보류 중 매수 보류 플래그 활성');
      assert.equal(
        h.store.symbolPositionOwners(fp, '005930').total,
        100,
        '1회차 유예 중에는 소유자 원장(100주)을 덮어쓰지 않고 동결 보존해야 한다',
      );

      // T2(2회차 연속 모순 관측!): 여전히 신규 매도 체결 증거 없이 잔고가 70주 -> 100% 즉시 POSITION_OWNER_SUM_EXCEEDS_HELD 잠금!
      await h.broker.refresh(true);
      const haltSnap = h.broker.executionBuyHaltSnapshot();
      assert.equal(haltSnap.locked, true, '2회차 연속 실제 소실은 100% 즉시 잠금되어야 한다');
      assert.match(haltSnap.reason ?? '', /포지션 소유자 합계 초과\(005930\)/);

      // 재앵커링 후 기준 시점 이후 새로 확인된 매도 체결 차분(20주)이 관측되면 정상 수렴
      await h.broker.clearExecutionBuyHalt({ reason: '70주 기준 재앵커링 후 신규 매도 체결 수렴 검증' });
      await h.broker.refresh(true); // 재앵커링 실행 회차 (held=70)
      assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 70);

      // 재앵커링 기준 시점 이후 새로운 매도 20주 체결 + 잔고 50주 반영 -> 오탐 0건 즉시 수렴!
      h.mockState.rows.push({
        odno: '0088001',
        ord_gno_brno: '01234',
        ord_dt: TRADE_DAY_YMD,
        ord_tmd: '101600',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '20',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '20',
        tot_ccld_amt: '1400000',
        rmn_qty: '0',
        cncl_yn: 'N',
      });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '50',
          ord_psbl_qty: '50',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, false, '기준 시점 이후 신규 매도 체결은 오탐 0건');
      assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 50);
    } finally {
      await h.closeAll();
    }
  }
});

test('8. [R2-B1] 기동 protective_only 평가 시세 조회 await 도중 운영자 disarm·arm·policy 제어 경합 시 평가 즉시 취소 및 타 세대 Lease 무침해', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-b1-'));
  try {
    // 케이스 A: 시세 조회 await 도중 운영자 disarm() 완료 -> resumed=false & snapshot.armed=false 유지
    {
      const caseDir = join(root, 'disarm-during-quote');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      let disarmCalledInQuote = false;
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (code: string, caller?: 'identified' | boolean) => {
        const q = await origQuote(code, caller);
        // 시세 조회 응답 대기 중 운영자가 disarm 수행!
        disarmCalledInQuote = true;
        const disarmed = h.autopilot.disarm({ reason: '기동 시세 조회 도중 운영자 수동 해제' });
        assert.equal(disarmed.armed, false);
        return q;
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(disarmCalledInQuote, true, '실제로 kis.quote await 도중 disarm이 실행되어야 한다');
        assert.equal(evalRes.resumed, false, '시세 조회 중 disarm 완료 시 resumed=false여야 한다');
        assert.equal(evalRes.outcome, 'remained_disarmed');
        assert.equal(h.autopilot.snapshot().armed, false, '평가 종료 후에도 snapshot.armed=false 유지');
        assert.equal(h.autopilot.isProtectiveOnlyLatched(), false);
        assert.equal(h.autopilot.hasActiveSupervisorTimer(), false);
      } finally {
        await h.closeAll();
      }
    }

    // 케이스 B: 시세 조회 await 도중 운영자가 disarm() 후 새로 arm()을 시작해 잡은 타 세대 Lease를 취소된 평가가 해제하지 않음
    {
      const caseDir = join(root, 'rearm-lease-preserve');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      let newArmPromise: Promise<unknown> | null = null;
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (code: string, caller?: 'identified' | boolean) => {
        const q = await origQuote(code, caller);
        if (newArmPromise === null) {
          h.autopilot.disarm({ reason: '해제 직후 정식 무장 전환' });
          newArmPromise = h.autopilot.arm({ adoptExistingHoldings: ['005930'] });
        }
        return q;
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false, '취소된 기동 평가는 resumed=false 반환');
        if (newArmPromise) {
          await newArmPromise;
        }
        assert.equal(h.autopilot.snapshot().armed, true, '운영자의 새 arm 세대는 정상 무장 유지');
        assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, false);

        // 타 프로세스 Lease 획득 시도 시 거절되어야 함 -> 즉 취소된 기동 평가가 운영자의 새 arm Lease를 해제하지 않았음 증명!
        const rivalLease = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: process.pid + 99_999,
          instanceId: 'rival-process-check',
          isProcessAlive: () => true,
          now: () => INTRADAY_MS,
        });
        assert.throws(
          () => rivalLease.acquire(account),
          AccountLeaseConflictError,
          '운영자가 새로 획득한 타 세대 Lease는 기동 평가 취소 정리에서 절대 해제되면 안 된다',
        );
      } finally {
        await h.closeAll();
      }
    }

    // 케이스 C: 시세 조회 await 도중 updatePolicy 호출(리비전 변경) -> 평가 즉시 취소 및 자체 Lease 반환
    {
      const caseDir = join(root, 'policy-during-quote');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (code: string, caller?: 'identified' | boolean) => {
        const q = await origQuote(code, caller);
        const rev = h.store.autopilotConfig().revision;
        h.autopilot.updatePolicy({
          expectedRevision: rev,
          policy: { protectiveResumeOnRestart: false },
        });
        return q;
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false);
        assert.equal(h.autopilot.snapshot().armed, false);

        // 이번 평가가 직접 잡았던 Lease는 정상 반환되어 외부 획득 가능해야 함
        const checkLease = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: process.pid + 88_888,
          instanceId: 'after-cancel-lease-check',
          isProcessAlive: () => true,
          now: () => INTRADAY_MS,
        });
        const rec = checkLease.acquire(account);
        assert.equal(rec.accountFingerprint, account);
        checkLease.release(account);
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('9. [R2-B2] systemd 유닛 환경 설정과 일반 사용자 실행 환경 간 호스트 전역 단일 계좌 Lease 원장 일치 및 동시 획득 거절 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-b2-'));
  try {
    const unitContent = readFileSync(resolve('deploy/systemd/gon-stock03.service'), 'utf8');
    const guideContent = readFileSync(resolve('docs/operations/systemd-supervision.md'), 'utf8');

    // systemd 유닛에서 Environment=키=값 파싱
    const unitEnvFromFile: Record<string, string> = {};
    for (const rawLine of unitContent.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed.startsWith('Environment=')) continue;
      const body = trimmed.slice('Environment='.length);
      const eqIdx = body.indexOf('=');
      if (eqIdx > 0) {
        unitEnvFromFile[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
      }
    }

    assert.equal(
      unitEnvFromFile.STOCK_ACCOUNT_LEASE_DIR,
      undefined,
      'systemd 유닛이 프로젝트 로컬 분리 Lease 경로를 별도로 덮어쓰면 안 된다',
    );
    assert.equal(unitEnvFromFile.XDG_STATE_HOME, '%h/.local/state');
    assert.ok(
      guideContent.includes('.local/state/gon-stock03/account-leases'),
      '운영 문서에 호스트 단일 Lease 원장 공유 규칙이 명시되어야 한다',
    );

    // 실제 격리 홈 디렉터리로 %h 스펙자를 치환하여 systemd --user 프로세스 환경 vs 일반 npm start/CLI 사용자 실행 환경 비교
    const fakeHome = join(root, 'gon-home');
    const fakeXdgState = join(fakeHome, '.local', 'state');
    mkdirSync(fakeXdgState, { recursive: true });

    const systemdEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      HOME: fakeHome,
      XDG_STATE_HOME: unitEnvFromFile.XDG_STATE_HOME.replace(/^%h(?=\/|$)/, fakeHome).replace(
        '/home/gon',
        fakeHome,
      ),
      DATA_DIR: join(root, 'service-data'),
    };
    const interactiveUserEnv: NodeJS.ProcessEnv = {
      NODE_ENV: 'production',
      HOME: fakeHome,
      // 일반 실행 시 XDG_STATE_HOME 미지정 기본값($HOME/.local/state) 사용
      DATA_DIR: join(root, 'cli-other-data'),
    };

    const systemdResolved = resolveDefaultAccountLeaseDir(
      join(root, 'service-data', 'workspace.sqlite'),
      systemdEnv,
    );
    const cliResolved = resolveDefaultAccountLeaseDir(
      join(root, 'cli-other-data', 'workspace.sqlite'),
      interactiveUserEnv,
    );
    assert.equal(systemdResolved.ephemeral, false);
    assert.equal(cliResolved.ephemeral, false);
    assert.equal(
      systemdResolved.leaseDir,
      cliResolved.leaseDir,
      'systemd 유닛과 일반 사용자 실행이 100% 동일한 호스트 전역 계좌 Lease 디렉터리를 사용해야 한다',
    );

    const systemdSharedMgr = new AccountLeaseManager(join(root, 'service-data', 'workspace.sqlite'), {
      env: systemdEnv,
      pid: 41_001,
      instanceId: 'systemd-main-service-shared',
      isProcessAlive: (pid) => pid === 41_001 || pid === 41_002,
      getProcessStartTime: (pid) => `boot-${pid}`,
      now: () => INTRADAY_MS,
    });
    const cliSharedMgr = new AccountLeaseManager(join(root, 'cli-other-data', 'workspace.sqlite'), {
      env: interactiveUserEnv,
      pid: 41_002,
      instanceId: 'interactive-cli-shared',
      isProcessAlive: (pid) => pid === 41_001 || pid === 41_002,
      getProcessStartTime: (pid) => `boot-${pid}`,
      now: () => INTRADAY_MS,
    });

    const sharedFingerprint = 'a'.repeat(64);
    systemdSharedMgr.acquire(sharedFingerprint);
    assert.throws(
      () => cliSharedMgr.acquire(sharedFingerprint),
      AccountLeaseConflictError,
      'systemd 유닛이 점유 중인 계좌에 대해 일반 사용자 실행의 두 번째 Lease 획득이 즉시 거절되어야 한다',
    );
    systemdSharedMgr.release(sharedFingerprint);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('10. [R2-M1] 기동 전 관리 2종목 중 1종목(5주)이 매도 체결 증거 없이 브로커에서 소실된 경우 protective_only 재개 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m1-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        { code: '000660', name: 'SK하이닉스', qty: 5, avgPrice: 100_000, stopPrice: 95_000 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    // 브로커 잔고에는 005930(10주)만 남아 있고 000660(5주)이 매도 체결 증거(rows=[]) 없이 통째로 사라짐!
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.rows = [];

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, false, '관리 종목 무증거 소실 시 절대 protective_only로 재개되면 안 된다');
      assert.equal(evalRes.outcome, 'remained_disarmed');
      assert.equal(
        evalRes.blockReasons.some((r) => /GATE_6_UNEXPLAINED_MANAGED_POSITION_LOSS.*000660/.test(r)),
        true,
        `무증거 소실 차단 사유가 기록되어야 한다: ${evalRes.blockReasons.join(' | ')}`,
      );
      assert.equal(h.autopilot.snapshot().armed, false);
      assert.equal(
        h.recordedAlerts.some(
          (a) => a.eventType === 'protective_resume_status' && a.detail.includes('000660'),
        ),
        true,
        '차단 사유와 함께 protective_resume_status P0 알림이 발행되어야 한다',
      );
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('11. [R2-M2] 시세 조회 도중 15:31 KST(폐장) 경과 또는 선행 종목 시세 나이 15초 초과 시 진입 확정 직전 TOCTOU 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m2-'));
  try {
    // 케이스 A: 시세 조회 시작 시점에는 15:29:50 KST(정규장 내)였으나 시세 응답 직후 15:31:00 KST(폐장)로 이동 -> resumed=false
    {
      const caseDir = join(root, 'after-close');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      // 2026-12-04 15:29:50 KST === 06:29:50 UTC
      const nearCloseMs = Date.parse('2026-12-04T06:29:50.000Z');
      const afterCloseMs = Date.parse('2026-12-04T06:31:00.000Z'); // 15:31:00 KST
      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: nearCloseMs });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (code: string, caller?: 'identified' | boolean) => {
        const q = await origQuote(code, caller);
        // 시세 조회 도중 15:31 KST로 시간 경과(시세 자체는 방금 수신된 신선 상태)
        h.setNow(afterCloseMs);
        return { ...q, receivedAt: new Date(afterCloseMs - 200).toISOString() };
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false, '시세 조회 중 15:31 KST 경과 시 진입이 차단되어야 한다');
        assert.equal(
          evalRes.blockReasons.some((r) => r.includes('GATE_7_OUTSIDE_REGULAR_SESSION')),
          true,
          `정규장 이탈 사유 확인: ${evalRes.blockReasons.join(' | ')}`,
        );
        assert.equal(h.autopilot.snapshot().armed, false);
      } finally {
        await h.closeAll();
      }
    }

    // 케이스 B: 2종목 시세 순회 중 2번째 종목 응답 지연(16초)으로 1번째 종목 시세가 커밋 시점에 15초 초과 -> resumed=false
    {
      const caseDir = join(root, 'first-quote-stale-at-commit');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
          { code: '000660', name: 'SK하이닉스', qty: 5, avgPrice: 100_000, stopPrice: 95_000 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
        {
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          hldg_qty: '5',
          ord_psbl_qty: '5',
          pchs_avg_pric: '100000',
          prpr: '100000',
        },
      ];
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (code: string, caller?: 'identified' | boolean) => {
        if (code === '005930') {
          // postReconcileManagedOwners는 코드 오름차순('000660' -> '005930')으로 순회하므로
          // 두 번째 종목('005930') 조회에 16초가 걸리면 선행 종목('000660') 시세가 커밋 직전에 16초 경과!
          h.setNow(h.getNow() + 16_000);
        }
        const q = await origQuote(code, caller);
        return { ...q, receivedAt: new Date(h.getNow()).toISOString() };
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false, '커밋 시점에 선행 종목 시세가 15초 초과 시 차단되어야 한다');
        assert.equal(
          evalRes.blockReasons.some((r) => /GATE_7_SYMBOL_QUOTE_STALE_OR_STOPPED \(000660\)/.test(r)),
          true,
          `선행 종목 시세 만료 사유 확인: ${evalRes.blockReasons.join(' | ')}`,
        );
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('12. [R2-M3] protective_only 무장 DB 영속화 실패 주입 시 armed=false 롤백, 소켓/타이머 미잔존 및 계좌 Lease 즉시 반환 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m3-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    const origSetArmed = h.store.setAutopilotArmedState.bind(h.store);
    h.store.setAutopilotArmedState = ((armed: boolean, armedAt: string | null, opts?: unknown) => {
      if (armed === true) {
        throw new Error('SQLITE_IOERR: simulated disk write failure on setAutopilotArmedState');
      }
      return origSetArmed(armed, armedAt, opts as Parameters<typeof origSetArmed>[2]);
    }) as typeof h.store.setAutopilotArmedState;

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, false, 'DB 영속화 실패 시 resumed=false여야 한다');
      assert.equal(
        evalRes.blockReasons.some((r) => r.includes('GATE_COMMIT_PERSIST_FAILED')),
        true,
      );
      assert.equal(h.autopilot.snapshot().armed, false, 'snapshot.armed === false 보장');
      assert.equal(h.autopilot.isProtectiveOnlyLatched(), false, 'protectiveOnlyLatch 롤백 보장');
      assert.equal(h.realtime.socketOwner(), null, '실시간 소켓 소유권 미잔존');
      assert.equal(h.autopilot.hasActiveSupervisorTimer(), false, '수퍼바이저 타이머 미잔존');

      // Lease가 완전히 반환되어 다른 프로세스가 즉시 획득 가능해야 한다
      const otherLease = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 77_777,
        instanceId: 'post-persist-fail-lease-check',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      const acquired = otherLease.acquire(account);
      assert.equal(acquired.accountFingerprint, account);
      otherLease.release(account);
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('13. [R2-M4] protective_only 상태에서 실패하는 정식 재무장(모드 충돌·리비전 불일치·초기 대조 실패) 호출 후에도 기존 보호 감시·타이머·소켓·Lease 무손실 유지 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m4-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, true);
      assert.equal(h.autopilot.snapshot().phase, 'protective_only');
      assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);
      assert.equal(h.autopilot.hasActiveSupervisorTimer(), true);
      assert.equal(h.realtime.socketOwner(), 'autopilot');

      // 1) 리비전 충돌(409 REVISION_CONFLICT) 실패 시도
      await assert.rejects(
        () => h.autopilot.arm({ expectedRevision: 999_999 }),
        (err: unknown) => err instanceof AutopilotHttpError && err.reasonCode === 'REVISION_CONFLICT',
      );

      // 2) 활성 KIS 전략 존재로 인한 모드 충돌(409 MODE_CONFLICT) 실패 시도
      h.store.update((s) => {
        s.strategies.push({
          id: 'conflict-kis-strat',
          name: '충돌 테스트 전략',
          code: '005930',
          fast: 5,
          slow: 20,
          qty: 1,
          active: true,
          lastSignal: 'hold',
          lastTick: 0,
          environment: 'kis-paper',
        });
      });
      await assert.rejects(
        () => h.autopilot.arm({ expectedRevision: h.store.autopilotConfig().revision }),
        (err: unknown) => err instanceof AutopilotHttpError && err.reasonCode === 'MODE_CONFLICT',
      );
      // 충돌 전략 원복
      h.store.update((s) => {
        s.strategies = s.strategies.filter((st) => st.id !== 'conflict-kis-strat');
      });

      // 사전 검사 실패 후에도 protectiveOnlyLatch, 타이머, 소켓 소유권, 배타 Lease가 100% 그대로 살아있어야 함!
      const snapAfterPreFail = h.autopilot.snapshot();
      assert.equal(snapAfterPreFail.armed, true);
      assert.equal(snapAfterPreFail.protectiveOnlyLatch, true);
      assert.equal(snapAfterPreFail.phase, 'protective_only');
      assert.equal(h.autopilot.hasActiveSupervisorTimer(), true, '보호 감시 타이머 무중단 유지');
      assert.equal(h.realtime.socketOwner(), 'autopilot', '실시간 소켓 소유권 유지');

      const rivalLease = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 66_666,
        instanceId: 'rival-after-failed-rearm',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      assert.throws(
        () => rivalLease.acquire(account),
        AccountLeaseConflictError,
        '사전 실패한 재무장 호출이 기존 protective_only의 계좌 Lease를 풀면 안 된다',
      );

      // 3) 비동기 초기 대조 일시 실패(503 RECONCILE_FAILED) 시에도 기존 protective_only 감시 복원·유지 확인
      const origRefresh = h.broker.refresh.bind(h.broker);
      h.broker.refresh = (async () => {
        throw new Error('일시 네트워크 타임아웃');
      }) as typeof h.broker.refresh;
      await assert.rejects(
        () => h.autopilot.arm({ expectedRevision: h.store.autopilotConfig().revision }),
        (err: unknown) => err instanceof AutopilotHttpError && err.reasonCode === 'RECONCILE_FAILED',
      );
      h.broker.refresh = origRefresh;

      const snapAfterAsyncFail = h.autopilot.snapshot();
      assert.equal(snapAfterAsyncFail.armed, true);
      assert.equal(snapAfterAsyncFail.protectiveOnlyLatch, true);
      assert.equal(snapAfterAsyncFail.phase, 'protective_only');
      assert.equal(h.autopilot.hasActiveSupervisorTimer(), true);
      assert.throws(() => rivalLease.acquire(account), AccountLeaseConflictError);
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('14. [R2-M5] 첫 잔고 100주(이미 반영된 당일 매도 30주 존재) 후 새 체결 없이 70주 소실 시 2회 대조 후 POSITION_OWNER_SUM_EXCEEDS_HELD 잠금 확정 검증', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(INTRADAY_ISO) });
  const h = createOpsHarness({ initialNowMs: INTRADAY_MS });
  try {
    const fp = h.kis.accountFingerprint();
    // T0: 원래 130주에서 당일 매도 30주가 이미 체결·반영된 뒤 서버가 처음 기동되어 첫 잔고 100주 + 당일 매도 30주 존재!
    // (이 매도 주문이 외부 주문으로 분류되지 않도록 로컬 체결 완료 매도 원장도 함께 존재)
    h.store.savePaper({
      requestId: 'prior-settled-sell-30',
      code: '005930',
      side: 'sell',
      qty: 30,
      price: 70_000,
      createdAt: '2026-12-04T00:10:00.000Z',
      tradeDate: TRADE_DAY_YMD,
      status: 'filled',
      brokerId: '0055001',
      organization: '01234',
      filled: 30,
      remaining: 0,
      message: '기반영 매도 체결',
    });
    h.mockState.rows = [
      {
        odno: '0055001',
        ord_gno_brno: '01234',
        ord_dt: TRADE_DAY_YMD,
        ord_tmd: '091000',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '30',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '30',
        tot_ccld_amt: '2100000',
        rmn_qty: '0',
        cncl_yn: 'N',
      },
    ];
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '100',
        ord_psbl_qty: '100',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    // 첫 시드(100주)
    await h.broker.refresh(true);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100);
    assert.equal(h.broker.executionBuyHaltSnapshot().locked, false);

    // 이후 어떠한 새 매도 체결도 없이 브로커 보유가 70주로 실제 소실됨!
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '70',
        ord_psbl_qty: '70',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    // 1회차 대조: 과거 매도 30주를 유예 허용량으로 상계하지 않으므로 70주로 덮어쓰지 않고 100주 동결 + 신규 매수 임시 보류!
    await h.broker.refresh(true);
    assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100, '1회차에 70주로 덮어쓰면 안 된다');
    assert.equal(h.store.hasPendingPositionOwnerSeedGraceStrike(fp), true);
    await assert.rejects(
      () =>
        h.broker.submit({
          requestId: randomUUID(),
          code: '005930',
          side: 'buy',
          qty: 1,
          price: 70_000,
        }),
      KisNotSent,
      '1회차 동결 검증 중에는 신규 매수가 임시 보류되어야 한다',
    );

    // 2회차 대조: 여전히 SUM(owners)=100 > held=70이 해소되지 않았으므로 즉시 POSITION_OWNER_SUM_EXCEEDS_HELD 잠금 확정!
    await h.broker.refresh(true);
    const haltSnap = h.broker.executionBuyHaltSnapshot();
    assert.equal(haltSnap.locked, true, '2회 대조 후 반드시 locked=true로 탐지되어야 한다');
    assert.match(haltSnap.reason ?? '', /포지션 소유자 합계 초과\(005930\)/);
  } finally {
    await h.closeAll();
  }
});

test('15. [R2-M6] 백업 스냅샷 이름 엄격 정규식 검증(. / .. / 경로 구분자 거부) 및 기존 스냅샷 디렉터리 재사용(EEXIST) 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m6-'));
  try {
    const dataDir = join(root, 'data');
    const backupDir = join(root, 'backups');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });

    const store = new Store(join(dataDir, 'workspace.sqlite'));
    store.close();

    for (const invalidName of ['.', '..', '../escape', 'sub/dir', 'sub\\dir', '-leading-dash', '.hidden', 'bad space', 'a$b']) {
      await assert.rejects(
        () => runSqliteBackup({ dataDir, backupRootDir: backupDir, snapshotName: invalidName }),
        (err: unknown) => err instanceof SqliteBackupError && err.code === 'INVALID_SNAPSHOT_NAME',
        `비정상 스냅샷 이름(${invalidName})은 즉시 거절되어야 한다`,
      );
    }

    // 첫 백업 생성 성공
    const first = await runSqliteBackup({
      dataDir,
      backupRootDir: backupDir,
      snapshotName: 'snap-unique-001',
    });
    assert.equal(dirname(first.snapshotDir), resolve(backupDir));

    // 동일 스냅샷 디렉터리 이름 재사용 시도 -> SNAPSHOT_ALREADY_EXISTS 거절
    await assert.rejects(
      () =>
        runSqliteBackup({
          dataDir,
          backupRootDir: backupDir,
          snapshotName: 'snap-unique-001',
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'SNAPSHOT_ALREADY_EXISTS',
      '이미 존재하는 스냅샷 디렉터리 재사용은 거절되어야 한다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('16. [R2-M7] 손상된 합성 research.sqlite 백업 실패 시 원자적 스테이징 폐기·backup_failed 알림 및 불완전 스냅샷 backup:verify 오통과 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m7-'));
  try {
    const dataDir = join(root, 'data');
    const backupDir = join(root, 'backups');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });

    const store = new Store(join(dataDir, 'workspace.sqlite'));
    store.close();

    // 손상된 합성 research.sqlite 생성(비정상 바이트로 백업 또는 무결성 검증 실패 유도)
    writeFileSync(join(dataDir, 'research.sqlite'), 'CORRUPTED_NOT_A_VALID_SQLITE_DATABASE_HEADER_BYTES');

    const alerts: P0AlertInput[] = [];
    await assert.rejects(
      () =>
        runSqliteBackup({
          dataDir,
          backupRootDir: backupDir,
          snapshotName: 'snap-partial-fail',
          notifier: {
            notifyP0: (input) => {
              alerts.push(input);
              return { queued: true };
            },
          },
        }),
      SqliteBackupError,
    );

    // 1) 스테이징 디렉터리 및 실패 스냅샷 디렉터리가 하나도 남아있지 않아야 함
    assert.deepEqual(
      readdirSync(backupDir),
      [],
      '부분 실패 시 불완전 스냅샷이나 .staging 디렉터리가 게시·잔존하면 안 된다',
    );
    assert.equal(
      alerts.some((a) => a.eventType === 'backup_failed'),
      true,
      '백업 실패 시 backup_failed P0 알림이 발행되어야 한다',
    );

    // 2) verifySqliteBackup 실행 시 통과하지 않고 즉시 실패해야 함
    assert.throws(
      () =>
        verifySqliteBackup({
          backupDir,
          liveDataDir: dataDir,
          tempRootDir: join(root, 'tmp'),
        }),
      SqliteBackupError,
    );

    // 3) 이전 정상 스냅샷이 있더라도, 최신 스냅샷 디렉터리가 불완전(매니페스트 누락 또는 포함 파일 누락)하면 구 스냅샷으로 우회 통과하지 않고 즉시 실패해야 함!
    rmSync(join(dataDir, 'research.sqlite'), { force: true });
    await runSqliteBackup({
      dataDir,
      backupRootDir: backupDir,
      snapshotName: '20261204-010000Z',
    });
    // 수동으로 불완전 최신 스냅샷 디렉터리(workspace.sqlite만 있고 backup-manifest.json 없음) 주입
    const incompleteLatest = join(backupDir, '20261204-020000Z');
    mkdirSync(incompleteLatest, { mode: 0o700 });
    writeFileSync(
      join(incompleteLatest, 'workspace.sqlite'),
      readFileSync(join(backupDir, '20261204-010000Z', 'workspace.sqlite')),
    );

    assert.throws(
      () =>
        verifySqliteBackup({
          backupDir,
          liveDataDir: dataDir,
          tempRootDir: join(root, 'tmp'),
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'BACKUP_MANIFEST_INVALID',
      '최신 스냅샷이 매니페스트 없는 불완전 디렉터리이면 절대 통과시키면 안 된다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('17. [R2-M8] 내부 경로 판정(..name 일반 디렉터리 오판 없음) 및 --live-data-dir 지정 시에도 환경 DATA_DIR·STOCK_DB 운영 원장 합집합 보호 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m8-'));
  try {
    // 1) ..name 일반 이름 오판 없음 + ../ 상위 탈출 정확 구분 검증
    assert.equal(isSameOrInsidePath('/srv/backups/..valid-folder/db.sqlite', '/srv/backups'), true);
    assert.equal(isSameOrInsidePath('/srv/backups/..snapshot', '/srv/backups'), true);
    assert.equal(isSameOrInsidePath('/srv/backups', '/srv/backups'), true);
    assert.equal(isSameOrInsidePath('/srv/backups-other/file', '/srv/backups'), false);
    assert.equal(isSameOrInsidePath('/srv/other', '/srv/backups'), false);

    // ..name 디렉터리 안의 정상 백업 스냅샷 검증 통과 확인
    const liveEnvDataDir = join(root, 'env-live-data');
    const cliDecoyLiveDir = join(root, 'cli-decoy-live');
    const dotDotBackupRoot = join(root, '..valid-backups');
    mkdirSync(liveEnvDataDir, { recursive: true });
    mkdirSync(cliDecoyLiveDir, { recursive: true });
    mkdirSync(dotDotBackupRoot, { recursive: true });

    const liveDbPath = join(liveEnvDataDir, 'workspace.sqlite');
    const store = new Store(liveDbPath);
    store.close();

    const backupRes = await runSqliteBackup({
      dataDir: liveEnvDataDir,
      backupRootDir: dotDotBackupRoot,
      snapshotName: 'snap-dotdot-ok',
    });
    const verifyOk = verifySqliteBackup({
      backupDir: backupRes.snapshotDir,
      liveDataDir: liveEnvDataDir,
      tempRootDir: join(root, 'tmp'),
    });
    assert.equal(verifyOk.databases.length, 1);

    // 2) --live-data-dir를 cliDecoyLiveDir로 다르게 넘기더라도 env.DATA_DIR의 실제 운영 DB 검증 시도는 즉시 거부되어야 함!
    assert.throws(
      () =>
        verifySqliteBackup({
          backupFile: liveDbPath,
          liveDataDir: cliDecoyLiveDir,
          env: { DATA_DIR: liveEnvDataDir },
          cwd: root,
          tempRootDir: join(root, 'tmp'),
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'LIVE_DB_PROTECTION_VIOLATION',
      '--live-data-dir가 다른 곳을 가리켜도 환경 DATA_DIR의 실제 운영 DB는 보호 목록 합집합으로 거부되어야 한다',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('18. [R2-M9] camelCase/snake_case 민감 키(accessToken, appKey, appSecret, webhookUrl, cano) 전 구간(redactSensitive·알림 본문·GET /api/state 기존 이벤트) 100% 마스킹 검증', async () => {
  const syntheticPayload = JSON.stringify({
    accessToken: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.camelSecretToken',
    access_token: 'snakeSecretTokenValue999',
    appKey: 'PS_CAMEL_APP_KEY_123456',
    appSecret: 'SECRET_CAMEL_VALUE_987654',
    webhookUrl: 'https://alerts.internal.example/custom-path/super-secret-hook-id',
    cano: '50998877',
    acntPrdtCd: '01',
  });
  const rawTokens = [
    'camelSecretToken',
    'snakeSecretTokenValue999',
    'PS_CAMEL_APP_KEY_123456',
    'SECRET_CAMEL_VALUE_987654',
    'super-secret-hook-id',
    '50998877',
  ];

  // 1) redactSensitive & redactSensitiveValue 검증
  const redactedStr = redactSensitive(syntheticPayload);
  for (const tok of rawTokens) {
    assert.equal(redactedStr.includes(tok), false, `redactSensitive 결과에 ${tok}가 남으면 안 된다: ${redactedStr}`);
  }
  const redactedObj = redactSensitiveValue(JSON.parse(syntheticPayload) as Record<string, unknown>);
  assert.equal(redactedObj.accessToken, '[REDACTED]');
  assert.equal(redactedObj.appKey, '[REDACTED]');
  assert.equal(redactedObj.appSecret, '[REDACTED]');
  assert.equal(redactedObj.webhookUrl, '[REDACTED]');
  assert.equal(redactedObj.cano, '[REDACTED]');

  // 2) P0AlertNotifier 웹훅 전송 페이로드 마스킹 검증
  let capturedBody = '';
  const notifier = new P0AlertNotifier({
    webhookUrl: 'https://hooks.slack.com/services/T111/B222/SECRET333',
    format: 'json',
    fetchImpl: async (_input, init) => {
      capturedBody = String(init?.body ?? '');
      return new Response('', { status: 200 });
    },
  });
  notifier.notifyP0({
    eventType: 'halted',
    entityKey: 'acct:m9',
    title: '민감 페이로드 테스트',
    detail: `원문 응답: ${syntheticPayload}`,
    severity: 'critical',
    metadata: JSON.parse(syntheticPayload) as Record<string, string | number | boolean | null>,
  });
  await notifier.flush(1_000);
  await notifier.close(500);
  assert.ok(capturedBody.length > 0);
  for (const tok of [...rawTokens, 'SECRET333']) {
    assert.equal(capturedBody.includes(tok), false, `알림 전송 본문에 ${tok}가 노출되면 안 된다`);
  }

  // 3) 과거 DB events에 이미 저장된 민감 문자열이 GET /api/state 직렬화 시 마스킹되는지 검증
  const h = createOpsHarness();
  const srv = makeServer(h.store, h.kis, [0]);
  try {
    h.store.update((s) => {
      s.events.unshift({
        id: 'legacy-unredacted-event',
        time: INTRADAY_ISO,
        title: `토큰 오류 accessToken=camelSecretToken`,
        detail: syntheticPayload,
        level: 'error',
        read: false,
      });
    });

    await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/state`, {
      headers: { Host: `127.0.0.1:${addr.port}` },
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    for (const tok of rawTokens) {
      assert.equal(
        bodyText.includes(tok),
        false,
        `GET /api/state 응답에 과거 저장 민감값(${tok})이 평문 직렬화되면 안 된다`,
      );
    }
  } finally {
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    await h.closeAll();
  }
});

test('19. [R2-M10] STOCK_DB 커스텀 파일 설정 시 서버·백업 공용 경로 해석 일치 및 DATA_DIR 불일치 충돌 명시적 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m10-'));
  try {
    const customDir = join(root, 'custom-ledger-dir');
    const otherDataDir = join(root, 'other-data-dir');
    const backupDir = join(root, 'backups');
    mkdirSync(customDir, { recursive: true });
    mkdirSync(otherDataDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });

    const customDbPath = join(customDir, 'my-custom-ledger.sqlite');
    const customStore = new Store(customDbPath);
    customStore.update((s) => {
      s.journal.push({
        id: 'custom-stock-db-marker',
        date: TRADE_DAY_ISO,
        code: '005930',
        text: '커스텀 STOCK_DB 원장 확인 마커',
      });
    });
    customStore.close();

    // 다른 디렉터리에 가짜 workspace.sqlite를 두어도 STOCK_DB가 가리키는 실제 파일을 백업해야 함!
    const decoyStore = new Store(join(customDir, 'workspace.sqlite'));
    decoyStore.close();

    const envWithCustomDb: NodeJS.ProcessEnv = { STOCK_DB: customDbPath };
    const resolved = resolveRuntimeDatabasePaths({ env: envWithCustomDb, cwd: root });
    assert.equal(resolved.workspaceDbPath, customDbPath);
    assert.equal(resolved.isCustomStockDb, true);

    const backupSummary = await runSqliteBackup({
      backupRootDir: backupDir,
      snapshotName: 'snap-custom-stock-db',
      env: envWithCustomDb,
      cwd: root,
    });
    assert.equal(backupSummary.databases[0]?.sourcePath, customDbPath);
    const manifestJson = JSON.parse(readFileSync(backupSummary.manifestPath, 'utf8')) as {
      included: Array<{ sourceFileName: string }>;
    };
    assert.equal(manifestJson.included[0]?.sourceFileName, 'my-custom-ledger.sqlite');

    const verifySummary = verifySqliteBackup({
      backupDir: backupSummary.snapshotDir,
      env: envWithCustomDb,
      cwd: root,
      tempRootDir: join(root, 'tmp'),
    });
    assert.equal(verifySummary.databases[0]?.fileName, 'workspace.sqlite');

    // 백업된 파일에 실제로 custom-stock-db-marker가 들어있는지 확인
    const checkStore = new Store(join(backupSummary.snapshotDir, 'workspace.sqlite'));
    try {
      assert.equal(
        checkStore.read().journal.some((j) => j.id === 'custom-stock-db-marker'),
        true,
        'STOCK_DB 커스텀 파일의 실제 데이터가 백업 스냅샷에 담겨 있어야 한다',
      );
    } finally {
      checkStore.close();
    }

    // STOCK_DB와 DATA_DIR가 서로 다른 외부 디렉터리를 가리키는 충돌 조합은 즉시 DB_PATH_CONFIG_CONFLICT 거절!
    assert.throws(
      () =>
        resolveRuntimeDatabasePaths({
          env: { STOCK_DB: customDbPath, DATA_DIR: otherDataDir },
          cwd: root,
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'DB_PATH_CONFIG_CONFLICT',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('20. [R2-m1] 단일 종료 코디네이터 순서(작업 중단 -> drain 완료 -> Lease 해제 -> DB close) 강제 및 타임아웃 초과 시 exit 1 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r2-m1-shutdown-'));
  try {
    // 1) 종료 순서 및 단일 실행 멱등성 검증(진행 중 flushQueue 작업이 끝난 뒤에만 Lease가 해제되어야 함!)
    {
      const dbPath = join(root, 'order-check.sqlite');
      const leaseDir = join(root, 'leases');
      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      const account = h.kis.accountFingerprint();
      const srv = makeServer(h.store, h.kis, [0]);

      const timeline: string[] = [];
      const origFlush = srv.autopilot.flushQueue.bind(srv.autopilot);
      srv.autopilot.flushQueue = async () => {
        timeline.push('drain:start');
        await new Promise((r) => setTimeout(r, 40));
        await origFlush();
        // drain 완료 시점에는 아직 계좌 Lease가 해제되지 않고 살아있어야 한다!
        const probeDuringDrain = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: process.pid + 55_555,
          instanceId: 'probe-during-drain',
          isProcessAlive: () => true,
          now: () => INTRADAY_MS,
        });
        assert.throws(
          () => probeDuringDrain.acquire(account),
          AccountLeaseConflictError,
          '진행 중 작업 drain 완료 전에는 계좌 Lease가 해제되면 안 된다',
        );
        timeline.push('drain:done');
      };

      h.store.accountLease.acquire(account);
      const origRelease = h.store.accountLease.release.bind(h.store.accountLease);
      h.store.accountLease.release = (fp: string) => {
        timeline.push('lease:release');
        return origRelease(fp);
      };

      try {
        await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', () => resolveListen()));
        await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
        // 두 번째 호출(중복 호출) 시 재실행 없이 동일한 결과를 즉시 반환해야 함
        const secondCall = await srv.shutdownGracefully(500);
        assert.equal(secondCall.ok, true);
        assert.deepEqual(secondCall.steps, [
          'stop_accepting_and_workers',
          'drain_inflight',
          'release_account_lease',
        ]);
        timeline.push('db:close');
        assert.deepEqual([...timeline], ['drain:start', 'drain:done', 'lease:release', 'db:close']);
      } finally {
        h.store.accountLease.release = origRelease;
        await h.closeAll();
      }
    }

    // 2) drain 타임아웃 초과 시 shutdownGracefully ok=false 및 실제 서버 프로세스 SIGTERM 타임아웃 시 종료 코드 1(exit 0 금지) 검증
    {
      const dataDir = join(root, 'timeout-proc-data');
      const leaseDir = join(root, 'timeout-proc-leases');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(leaseDir, { recursive: true });

      const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
        cwd: resolve('.'),
        env: {
          PATH: process.env.PATH ?? '',
          HOME: root,
          XDG_STATE_HOME: join(root, 'state'),
          NODE_ENV: 'production',
          TZ: 'Asia/Seoul',
          HOST: '127.0.0.1',
          STOCK_PORT: '0',
          DATA_DIR: dataDir,
          STOCK_ACCOUNT_LEASE_DIR: leaseDir,
          // HTTP 연결이 닫히지 않을 때 짧은 종료 타임아웃(120ms)을 초과해 비정상 종료(exit 1)되는지 검증
          STOCK_SHUTDOWN_TIMEOUT_MS: '120',
          STOCK_FORCE_EXIT_TIMEOUT_MS: '2000',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let actualPort = 0;
      let stdoutBuf = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const m = stdoutBuf.match(/GON Stock local server: http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) actualPort = Number(m[1]);
      });

      for (let i = 0; i < 50 && actualPort === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(actualPort > 0, '테스트 서버가 PORT=0으로 기동되어야 한다');

      // Content-Type: application/json과 미완결 본문을 유지해 진행 중 요청이 닫히지 않도록 하여 httpCloseTimedOut 유도!
      const { connect } = await import('node:net');
      const hangingSocket = connect(actualPort, '127.0.0.1');
      await new Promise<void>((resolveConn) => hangingSocket.once('connect', () => resolveConn()));
      hangingSocket.write(
        `POST /api/journal HTTP/1.1\r\nHost: 127.0.0.1:${actualPort}\r\nX-Workbench: local\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"code":`,
      );
      await new Promise((r) => setTimeout(r, 60));

      const exitCodePromise = new Promise<number | null>((resolveExit) => {
        child.once('exit', (code) => resolveExit(code));
      });
      child.kill('SIGTERM');
      const exitCode = await exitCodePromise;
      hangingSocket.destroy();

      assert.equal(
        exitCode,
        1,
        '종료 드레인 타임아웃 초과 시 절대 exit 0으로 종료하면 안 되며 exitCode=1이어야 한다',
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('21. [R2-m2] P0AlertNotifier 만료 쿨다운 키 정리(메모리 상한 바운드) 및 웹훅 응답 본문 비적재(body.cancel) 검증', async () => {
  let nowMs = INTRADAY_MS;
  let bodyCancelCalled = 0;
  let bodyTextReadCalled = false;

  const notifier = new P0AlertNotifier({
    webhookUrl: 'https://hooks.slack.com/services/T000/B000/BOUNDTEST',
    cooldownMs: 1_000,
    maxTrackedCooldownKeys: 8,
    now: () => nowMs,
    fetchImpl: async () => {
      const mockStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          bodyCancelCalled += 1;
        },
      });
      const res = new Response(mockStream, { status: 200 });
      res.text = async () => {
        bodyTextReadCalled = true;
        return '';
      };
      return res;
    },
  });

  for (let i = 0; i < 25; i++) {
    nowMs += 200;
    notifier.notifyP0({
      eventType: 'circuit_breaker',
      entityKey: `acct-${i}`,
      title: `쿨다운 키 바운드 테스트 #${i}`,
      detail: '정상 동작 확인',
      severity: 'warning',
    });
  }

  await notifier.flush(2_000);
  assert.ok(
    notifier.trackedCooldownKeyCount() <= 8,
    `쿨다운 추적 Map 크기가 maxTrackedCooldownKeys(8) 이하로 유지되어야 한다(실제 ${notifier.trackedCooldownKeyCount()})`,
  );
  assert.ok(bodyCancelCalled >= 1, '응답 스트림 body.cancel()이 호출되어 본문 적재를 방지해야 한다');
  assert.equal(bodyTextReadCalled, false, '응답 본문 전체를 text()로 메모리에 적재하면 안 된다');
  await notifier.close(500);
});

test('22. [R2-m3] application.yml 프로덕션 스모크 잡 PORT=0 직접 바인딩(TOCTOU 제거) 및 SIGTERM 15초 타임아웃 가드 검증', () => {
  const workflow = readFileSync(resolve('.github/workflows/application.yml'), 'utf8');
  assert.equal(
    workflow.includes('s.listen(0,'),
    false,
    '포트를 미리 열었다 닫아 재사용하는 TOCTOU 패턴이 제거되어야 한다',
  );
  assert.ok(workflow.includes('STOCK_PORT=0'), 'STOCK_PORT=0 직접 바인딩을 사용해야 한다');
  assert.ok(
    workflow.includes('GON Stock local server: http:'),
    '실제 리슨 포트를 서버 출력에서 파싱해야 한다',
  );
  assert.ok(
    workflow.includes('SIGTERM 정상 종료 대기 타임아웃(15초) 초과'),
    'SIGTERM 대기에 15초 타임아웃 실패 가드가 존재해야 한다',
  );
  assert.ok(workflow.includes('kill -9'), '타임아웃 초과 시 강제 종료 정리가 포함되어야 한다');
});

test('23. [R3-B1] 보호 전용 무장 DB 커밋 후 WS 승인키 대기(issueApprovalKey await) 중 정식 arm 요청 시 이전 평가 finally가 새 arm 계좌 Lease를 절대 해제하지 않음을 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-b1-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];

    let armTriggeredDuringApprovalKey = false;
    let rearmPromise: Promise<ReturnType<PaperAutopilot['snapshot']>> | null = null;
    const origIssueApproval = h.kis.issueApprovalKey.bind(h.kis);
    h.kis.issueApprovalKey = (async (opts?: { now?: () => number }) => {
      const key = await origIssueApproval(opts);
      if (!armTriggeredDuringApprovalKey) {
        armTriggeredDuringApprovalKey = true;
        // 정확히 보호 전용 DB 커밋 직후 WS 승인키 await 구간에서 운영자 정식 arm 요청!
        assert.equal(h.autopilot.isProtectiveOnlyLatched(), true, '승인키 대기 시점에는 보호 전용 커밋 직후 상태');
        rearmPromise = h.autopilot.arm({
          expectedRevision: h.store.autopilotConfig().revision,
          adoptExistingHoldings: ['005930'],
        });
      }
      return key;
    }) as typeof h.kis.issueApprovalKey;

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(armTriggeredDuringApprovalKey, true, 'WS 승인키 대기 중 정식 arm이 호출되어야 한다');
      assert.equal(evalRes.resumed, false, '이전 기동 평가는 취소되어 resumed=false를 반환해야 한다');
      const pendingRearm = rearmPromise as Promise<ReturnType<PaperAutopilot['snapshot']>> | null;
      assert.ok(pendingRearm !== null);
      const armSnap = await pendingRearm;
      assert.equal(armSnap.armed, true, '새 정식 arm은 armed=true로 성공해야 한다');
      assert.equal(armSnap.protectiveOnlyLatch, false, '정식 arm 성공 후 protectiveOnlyLatch=false여야 한다');

      const postSnap = h.autopilot.snapshot();
      assert.equal(postSnap.armed, true);
      assert.equal(postSnap.protectiveOnlyLatch, false);

      // 핵심 검증: 이전 기동 평가의 finally가 새 정식 arm의 Lease를 절대 반환하지 않았으므로 경쟁 인스턴스의 acquire가 반드시 거절되어야 함!
      const rivalInstance = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 123_456,
        instanceId: 'rival-after-ws-approval-rearm',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      assert.throws(
        () => rivalInstance.acquire(account),
        AccountLeaseConflictError,
        '경쟁 인스턴스의 동일 계좌 Lease 획득이 반드시 거절되어야 한다',
      );
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('24. [R3-M1 manual-after-loss] 관리 5주 무증거 소실 시 초기 대조 트랜잭션 내 owner 수량 동결 보존 + executionBuyHalt.locked=true 영속 잠금 + 모순 미해소 상태 정상 arm 거부 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-m1-loss-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        { code: '000660', name: 'SK하이닉스', qty: 5, avgPrice: 100_000, stopPrice: 95_000 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    // 000660 5주가 어떠한 매도 체결 증거도 없이 브로커 보유에서 통째로 사라진 상태(held === 0, noPos)
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.rows = [];

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, false);

      // 1) 초기 대조가 소실 종목(000660)의 소유자·관리 수량을 0으로 덮어쓰지 않고 5주 그대로 동결 보존해야 함!
      assert.equal(
        h.store.positionOwnerQty(account, '000660', 'autopilot'),
        5,
        '무증거 소실된 관리 종목의 position_owners[autopilot] 수량이 0으로 덮어써지지 않고 5주로 동결 보존되어야 한다',
      );
      assert.equal(
        h.store.autopilotPositions(account).find((p) => p.code === '000660')?.managedQty,
        5,
        'autopilot_positions의 관리 수량도 5주로 동결 보존되어야 한다',
      );

      // 2) 동일 대조 트랜잭션에서 executionBuyHalt.locked === true 영속 잠금 및 reconcile_contradiction 감사/이벤트 기록 확인
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, true, 'executionBuyHalt.locked === true여야 한다');
      assert.equal(h.store.isExecutionContradictionBuyHalted(account), true);
      assert.equal(
        h.store.paperAudit(`owner:${account}:000660`).some((a) => a.action === 'reconcile_contradiction'),
        true,
        'reconcile_contradiction 감사가 기록되어야 한다',
      );

      // 3) 모순 미해소 상태에서 정상 arm 요청 시 반드시 거부되어야 함(armed=true 진입 불가!)
      await assert.rejects(
        () =>
          h.autopilot.arm({
            expectedRevision: h.store.autopilotConfig().revision,
            adoptExistingHoldings: ['005930'],
          }),
        (err: unknown) =>
          err instanceof AutopilotHttpError && err.reasonCode === 'RECONCILE_CONTRADICTION_LOCKED',
        '미해소 소유자/원장 모순 잠금 상태에서는 정상 arm 요청이 차단되어야 한다',
      );
      assert.equal(h.autopilot.snapshot().armed, false);
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('25. [R3-M9] 외부 주문 acknowledge 사유에 포함된 합성 민감 토큰이 저장·스냅샷·GET /api/state의 foreignOrders[].acknowledgedReason에서 0건 노출됨을 검증', async () => {
  const h = createOpsHarness({ initialNowMs: INTRADAY_MS });
  const srv = makeServer(h.store, h.kis, [0]);
  try {
    // 외부 브로커 주문 1건 관측 생성
    h.mockState.rows = [
      {
        odno: '0099111',
        ord_gno_brno: '01234',
        ord_dt: TRADE_DAY_YMD,
        ord_tmd: '101500',
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '02',
        ord_qty: '3',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '0',
        tot_ccld_amt: '0',
        rmn_qty: '3',
        cncl_yn: 'N',
      },
    ];
    await h.broker.refresh(true);

    const beforeSnap = h.broker.foreignOrdersSnapshot();
    assert.equal(beforeSnap.foreignOrders.length, 1);
    const foreignId = beforeSnap.foreignOrders[0]!.id;

    const secretTokens = [
      'ackBearerSecretJwtToken987654',
      'ackCamelAccessTokenValue555',
      'ACK_SLACK_HOOK_SECRET_777',
      '50887766',
    ];
    const sensitiveReason = `수동 HTS 확인 Bearer ackBearerSecretJwtToken987654 {"accessToken":"ackCamelAccessTokenValue555"} https://hooks.slack.com/services/T1/B2/ACK_SLACK_HOOK_SECRET_777 계좌 50887766-01`;

    const ackRes = await h.broker.acknowledgeForeignOrders({
      ids: [foreignId],
      snapshotDigest: beforeSnap.foreignOrdersDigest,
      reason: sensitiveReason,
    });
    assert.equal(ackRes.acknowledged, true);
    for (const tok of secretTokens) {
      assert.equal(
        JSON.stringify(ackRes).includes(tok),
        false,
        `acknowledge 응답에 원문 토큰(${tok})이 노출되면 안 된다`,
      );
    }

    // 과거 DB 행에 마스킹 전 원문이 직접 저장되어 있던 레거시 오염 상황까지 모사하여 GET /api/state 투영 마스킹 검증
    await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');

    const res = await fetch(`http://127.0.0.1:${addr.port}/api/state`, {
      headers: { Host: `127.0.0.1:${addr.port}` },
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const parsedState = JSON.parse(bodyText) as {
      foreignOrders: Array<{ acknowledgedReason: string | null }>;
    };
    assert.equal(parsedState.foreignOrders.length, 1);
    assert.ok(parsedState.foreignOrders[0]?.acknowledgedReason?.includes('[REDACTED]'));
    for (const tok of secretTokens) {
      assert.equal(
        bodyText.includes(tok),
        false,
        `GET /api/state의 foreignOrders[].acknowledgedReason 등에 원문 토큰(${tok})이 노출되면 안 된다`,
      );
    }
  } finally {
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    await h.closeAll();
  }
});

test('26. [R3-M10] DATA_DIR 하위 중첩 커스텀 STOCK_DB와 인접 research.sqlite 배치 시 연구 서비스·백업 경로 100% 일치 및 research.sqlite 정상 백업·검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-m10-nested-'));
  try {
    const dataDir = join(root, 'data');
    const nestedDir = join(dataDir, 'nested', 'tenant-a');
    const backupDir = join(root, 'backups');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(backupDir, { recursive: true });

    const customStockDb = join(nestedDir, 'custom-workspace.sqlite');
    const expectedAdjacentResearchDb = join(nestedDir, 'research.sqlite');

    // 1) 운영 Store 및 연구 서비스(createResearchService) 초기화 -> 실제로 nestedDir/research.sqlite를 생성하는지 검증
    const wsStore = new Store(customStockDb);
    wsStore.close();

    const researchSvc = createResearchService({
      getWorkspaceDbPath: () => customStockDb,
      getRiskHalted: () => false,
    });
    await researchSvc.close();
    assert.equal(
      existsSync(expectedAdjacentResearchDb),
      true,
      '연구 서비스는 커스텀 STOCK_DB 인접 경로에 research.sqlite를 생성해야 한다',
    );

    const envNested: NodeJS.ProcessEnv = {
      DATA_DIR: dataDir,
      STOCK_DB: customStockDb,
    };
    const resolvedPaths = resolveRuntimeDatabasePaths({ env: envNested, cwd: root });
    assert.equal(resolvedPaths.workspaceDbPath, customStockDb);
    assert.equal(resolvedPaths.researchDbPath, expectedAdjacentResearchDb);
    assert.equal(
      resolveAdjacentResearchDbPath(customStockDb).researchDbPath,
      expectedAdjacentResearchDb,
    );

    // 2) 백업 실행 시 상위 DATA_DIR/research.sqlite가 아닌 인접 nestedDir/research.sqlite를 찾아 skipped 없이 정상 백업해야 함!
    const backupRes = await runSqliteBackup({
      backupRootDir: backupDir,
      snapshotName: 'snap-nested-both-dbs',
      env: envNested,
      cwd: root,
    });
    const researchEntry = backupRes.databases.find((d) => d.dbName === 'research.sqlite');
    assert.ok(researchEntry, 'research.sqlite 항목이 존재해야 한다');
    assert.equal(researchEntry.status, 'backed_up', '인접 research.sqlite가 skipped되지 않고 backed_up이어야 한다');
    assert.equal(researchEntry.sourcePath, expectedAdjacentResearchDb);

    // 3) verifySqliteBackup에서도 두 DB 모두 무결성 및 필수 테이블 검증 통과 확인
    const verifyRes = verifySqliteBackup({
      backupDir: backupRes.snapshotDir,
      env: envNested,
      cwd: root,
      tempRootDir: join(root, 'tmp'),
    });
    assert.equal(verifyRes.databases.length, 2);
    const verifiedResearch = verifyRes.databases.find((d) => d.fileName === 'research.sqlite');
    assert.ok(verifiedResearch?.integrityOk);
    assert.deepEqual(verifiedResearch?.verifiedTables, [...RESEARCH_REQUIRED_TABLES]);

    // 4) 중첩 인접 research.sqlite 자체를 직접 검증 대상으로 넣으면 운영 보호 목록 합집합에 의해 즉시 거부되어야 함
    assert.throws(
      () =>
        verifySqliteBackup({
          backupFile: expectedAdjacentResearchDb,
          env: envNested,
          cwd: root,
          tempRootDir: join(root, 'tmp'),
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'LIVE_DB_PROTECTION_VIOLATION',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('27. [R3-m1 pending-shutdown] drain 타임아웃으로 진행 중 작업 종료가 미확정일 때 계좌 Lease를 해제하지 않고 ok=false 반환 및 경쟁 인스턴스 선점 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-m1-drain-hold-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();
    const srv = makeServer(h.store, h.kis, [0]);

    // 현재 프로세스가 계좌 Lease를 점유한 상태에서 완료되지 않는 in-flight 작업 모사
    h.store.accountLease.acquire(account);
    let releaseStuckDrain: () => void = () => {};
    srv.autopilot.flushQueue = () =>
      new Promise<void>((resolveStuck) => {
        releaseStuckDrain = resolveStuck;
      });

    try {
      const shutdownRes = await srv.shutdownGracefully(70);
      assert.equal(shutdownRes.ok, false, 'drain 타임아웃 시 ok=false여야 한다');
      assert.equal(
        shutdownRes.steps.includes('retain_account_lease_on_unconfirmed_drain'),
        true,
        '미확정 drain 타임아웃 시 Lease 유지 단계가 기록되어야 한다',
      );
      assert.equal(
        shutdownRes.steps.includes('release_account_lease'),
        false,
        '진행 중 작업이 끝나지 않았는데 Lease를 해제하면 안 된다',
      );

      // 현재 프로세스가 아직 살아있고 원래 작업이 완료되지 않은 동안 경쟁 인스턴스의 동일 계좌 Lease 획득이 반드시 거절되어야 함!
      const rivalLease = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 234_567,
        instanceId: 'rival-during-pending-shutdown',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      assert.throws(
        () => rivalLease.acquire(account),
        AccountLeaseConflictError,
        'drain 타임아웃 후 원래 작업 미완료 상태에서 경쟁 인스턴스가 계좌 Lease를 획득하면 안 된다',
      );
    } finally {
      releaseStuckDrain();
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('28. [R3-N1 late-loss] 초기 대조 통과 후 시세 조회(kis.quote) 및 WS 승인키(issueApprovalKey) await 도중 당일 손실 래치 발동 시 최종 재검사로 resumed=false 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-n1-late-loss-'));
  try {
    // 케이스 A: kis.quote await 도중 당일 손실 래치 발동 -> 커밋 직전 재검사로 차단
    {
      const caseDir = join(root, 'loss-during-quote');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (code: string, caller?: 'identified' | boolean) => {
        const q = await origQuote(code, caller);
        // 초기 대조 이후 시세 조회 await 도중 동일 계좌 당일 손실 래치 발동!
        h.store.latchAccountLoss({
          account,
          day: TRADE_DAY_ISO,
          source: 'autopilot',
          baselineEquity: 58_000_000,
          observedEquity: 57_200_000,
          lossLimit: 300_000,
        });
        return q;
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false, '시세 await 중 당일 손실 래치 발동 시 resumed=false여야 한다');
        assert.equal(
          evalRes.blockReasons.some((r) => r.includes('GATE_5_DAILY_LOSS_LATCHED')),
          true,
          `손실 래치 차단 사유 확인: ${evalRes.blockReasons.join(' | ')}`,
        );
        assert.equal(h.autopilot.snapshot().armed, false);
        assert.equal(h.autopilot.hasActiveSupervisorTimer(), false);
      } finally {
        await h.closeAll();
      }
    }

    // 케이스 B: kis.issueApprovalKey await 도중 당일 손실 래치 발동 -> 최종 재검사로 롤백 및 차단
    {
      const caseDir = join(root, 'loss-during-ws-approval');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({ dbPath, leaseDir, optInProtectiveResume: true });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      const origIssue = h.kis.issueApprovalKey.bind(h.kis);
      h.kis.issueApprovalKey = (async (opts?: { now?: () => number }) => {
        const key = await origIssue(opts);
        h.store.latchAccountLoss({
          account,
          day: TRADE_DAY_ISO,
          source: 'manual',
          baselineEquity: 58_000_000,
          observedEquity: 57_000_000,
          lossLimit: 300_000,
        });
        return key;
      }) as typeof h.kis.issueApprovalKey;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false);
        assert.equal(
          evalRes.blockReasons.some((r) => r.includes('GATE_5_DAILY_LOSS_LATCHED')),
          true,
        );
        assert.equal(h.autopilot.snapshot().armed, false);
        assert.equal(h.realtime.socketOwner(), null);
        assert.equal(h.autopilot.hasActiveSupervisorTimer(), false);
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('29. [R3-N2 + M5 동시 증명] 첫 시드 잔고/주문 경합 시 사후 잔고 재확인(balanceAfterOrders)으로 정상 매도 오탐 0건(late-sale) & 과거 매도 반영 후 소실 100% 탐지(M5) & 저수준 unverified_seed 구분 검증', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(INTRADAY_ISO) });

  // === Part A (N2 late-sale 동일 fixture): 첫 balance=100 직후 30주 매도 체결 -> dailyOrders 매도 30 -> balanceAfterOrders=70 ===
  {
    const h = createOpsHarness({ initialNowMs: INTRADAY_MS });
    try {
      const fp = h.kis.accountFingerprint();
      h.store.savePaper({
        requestId: 'late-sale-local-30',
        code: '005930',
        side: 'sell',
        qty: 30,
        price: 70_000,
        createdAt: INTRADAY_ISO,
        tradeDate: TRADE_DAY_YMD,
        status: 'accepted',
        brokerId: '0066001',
        organization: '01234',
        filled: 0,
        remaining: 30,
        message: '접수됨',
      });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '100',
          ord_psbl_qty: '70',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.onAfterBalanceBeforeDailyOrders = () => {
        // 첫 balance(100) 직후 dailyOrders 호출 전에 30주 매도가 체결되어 브로커 잔고가 70주로 바뀜!
        h.mockState.rows = [
          {
            odno: '0066001',
            ord_gno_brno: '01234',
            ord_dt: TRADE_DAY_YMD,
            ord_tmd: '101501',
            pdno: '005930',
            prdt_name: '삼성전자',
            sll_buy_dvsn_cd: '01',
            ord_qty: '30',
            ord_unpr: '70000',
            ord_dvsn_cd: '00',
            tot_ccld_qty: '30',
            tot_ccld_amt: '2100000',
            rmn_qty: '0',
            cncl_yn: 'N',
          },
        ];
        h.mockState.positions = [
          {
            pdno: '005930',
            prdt_name: '삼성전자',
            hldg_qty: '70',
            ord_psbl_qty: '70',
            pchs_avg_pric: '70000',
            prpr: '70000',
          },
        ];
        h.mockState.onAfterBalanceBeforeDailyOrders = undefined;
      };

      // T0 첫 시드(내부적으로 dailyOrders 직후 balanceAfterOrders=70 재확인 수행!) + T1·T2·T3 연속 대조
      await h.broker.refresh(true);
      assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 70, 'T0에서 balanceAfterOrders=70으로 확정 시드');
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, false);

      for (let round = 1; round <= 3; round++) {
        await h.broker.refresh(true);
        assert.equal(
          h.broker.executionBuyHaltSnapshot().locked,
          false,
          `[late-sale ${round}회차] 정상 경합 매도에서 계좌 매수 잠금이 오발동하면 안 된다`,
        );
        assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 70);
        assert.equal(h.store.hasPendingPositionOwnerSeedGraceStrike(fp), false);
      }
    } finally {
      await h.closeAll();
    }
  }

  // === Part B (M5 동시 증명): 첫 balance=100에 이미 반영된 과거 매도 30(balanceAfterOrders=100) -> 새 체결 없이 70 소실 시 locked=true ===
  {
    const h = createOpsHarness({ initialNowMs: INTRADAY_MS });
    try {
      const fp = h.kis.accountFingerprint();
      h.store.savePaper({
        requestId: 'already-settled-sell-30',
        code: '005930',
        side: 'sell',
        qty: 30,
        price: 70_000,
        createdAt: '2026-12-04T00:05:00.000Z',
        tradeDate: TRADE_DAY_YMD,
        status: 'filled',
        brokerId: '0066002',
        organization: '01234',
        filled: 30,
        remaining: 0,
        message: '과거 체결 완료',
      });
      h.mockState.rows = [
        {
          odno: '0066002',
          ord_gno_brno: '01234',
          ord_dt: TRADE_DAY_YMD,
          ord_tmd: '090500',
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '01',
          ord_qty: '30',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '30',
          tot_ccld_amt: '2100000',
          rmn_qty: '0',
          cncl_yn: 'N',
        },
      ];
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '100',
          ord_psbl_qty: '100',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];

      // T0 첫 시드: balanceAfterOrders도 여전히 100주이므로 매도 30주가 이미 반영되었음이 확정됨!
      await h.broker.refresh(true);
      assert.equal(h.store.symbolPositionOwners(fp, '005930').total, 100);

      // 이후 새 체결 없이 잔고가 70주로 소실됨 -> 2회 대조 후 POSITION_OWNER_SUM_EXCEEDS_HELD locked=true 확정!
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '70',
          ord_psbl_qty: '70',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      await h.broker.refresh(true);
      await h.broker.refresh(true);
      assert.equal(h.broker.executionBuyHaltSnapshot().locked, true);
      assert.match(h.broker.executionBuyHaltSnapshot().reason ?? '', /포지션 소유자 합계 초과\(005930\)/);
    } finally {
      await h.closeAll();
    }
  }

  // === Part C (저수준 store 직접 호출 정보 부족 구간): balanceVerifiedAfterOrders 없이 시드 시 영구 모순 오발동 대신 unverified_seed 보류 ===
  {
    const store = new Store(':memory:');
    try {
      const fp = 'b'.repeat(64);
      const brokerSell30 = [
        {
          date: TRADE_DAY_YMD,
          brokerId: '0066003',
          organization: '01234',
          code: '005930',
          name: '삼성전자',
          side: 'sell' as const,
          qty: 30,
          price: 70_000,
          filled: 30,
          remaining: 0,
          cancelled: false,
        },
      ];

      // 저수준 T0 시드 (balanceVerifiedAfterOrders 미전달 = false)
      store.runInImmediateTx(() => {
        store.syncPositionOwnersWithBalanceInTx({
          accountFingerprint: fp,
          heldPositions: [{ code: '005930', qty: 100 }],
          brokerOrders: brokerSell30,
          seedUntrackedHoldings: true,
          nowIso: INTRADAY_ISO,
        });
      });

      // 저수준 T1 & T2 연속 호출(여전히 사후 잔고 재확인 없음): 영구 모순(issues) 오발동 없이 reconcile_required / unverified_seed 보류 유지!
      for (let i = 0; i < 2; i++) {
        const deferred: Array<{ code: string; detail: string }> = [];
        const issues = store.runInImmediateTx(() =>
          store.inspectPositionOwnerContradictionsInTx({
            accountFingerprint: fp,
            heldPositions: [{ code: '005930', qty: 70 }],
            brokerOrders: brokerSell30,
            outDeferredGrace: deferred,
          }),
        );
        assert.deepEqual(issues, [], '사후 잔고 미검증 정보 부족 구간에서 영구 원장 모순으로 단정하면 안 된다');
        assert.equal(deferred.length, 1);
        assert.match(deferred[0]!.detail, /unverified_seed/);
        assert.equal(store.symbolPositionOwners(fp, '005930').total, 100, '확정 전 소유자 기준 수량 동결 보존');
        assert.equal(store.hasPendingPositionOwnerSeedGraceStrike(fp), true, '확정 전 신규 매수만 보수적 보류');
      }
    } finally {
      store.close();
    }
  }
});

test('30. [R3-N3] 권한 0750 합성 DATA_DIR 및 조상 디렉터리를 백업 루트로 지정 시 chmod/mkdir 실행 전에 거절되어 0750 권한 무변경 보존 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-n3-chmod-guard-'));
  try {
    const ancestorDir = join(root, 'ancestor-0750');
    const liveDataDir = join(ancestorDir, 'live-data-0750');
    mkdirSync(liveDataDir, { recursive: true });
    const store = new Store(join(liveDataDir, 'workspace.sqlite'));
    store.close();

    // umask와 무관하게 정확히 0750 권한으로 고정
    chmodSync(liveDataDir, 0o750);
    chmodSync(ancestorDir, 0o750);
    assert.equal(statSync(liveDataDir).mode & 0o777, 0o750);
    assert.equal(statSync(ancestorDir).mode & 0o777, 0o750);

    // 1) DATA_DIR 자체를 백업 루트로 지정 -> 거절 & 권한 0750 무변경!
    await assert.rejects(
      () =>
        runSqliteBackup({
          dataDir: liveDataDir,
          backupRootDir: liveDataDir,
          snapshotName: 'forbid-same',
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'LIVE_DB_PROTECTION_VIOLATION',
    );
    assert.equal(
      statSync(liveDataDir).mode & 0o777,
      0o750,
      '거절 전에 DATA_DIR의 권한(0750)을 chmod 0700으로 변경하면 안 된다',
    );

    // 2) DATA_DIR의 조상 디렉터리를 백업 루트로 지정 -> 거절 & 조상 권한 0750 무변경!
    await assert.rejects(
      () =>
        runSqliteBackup({
          dataDir: liveDataDir,
          backupRootDir: ancestorDir,
          snapshotName: 'forbid-ancestor',
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'LIVE_DB_PROTECTION_VIOLATION',
    );
    assert.equal(
      statSync(ancestorDir).mode & 0o777,
      0o750,
      '거절 전에 조상 디렉터리의 권한(0750)을 chmod 0700으로 변경하면 안 된다',
    );

    // 3) DATA_DIR 내부의 미존재 하위 디렉터리를 백업 루트로 지정 -> 거절 & 디렉터리 미생성 + 권한 0750 무변경!
    const nestedForbidden = join(liveDataDir, 'nested-backup-attempt');
    await assert.rejects(
      () =>
        runSqliteBackup({
          dataDir: liveDataDir,
          backupRootDir: nestedForbidden,
          snapshotName: 'forbid-descendant',
        }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'LIVE_DB_PROTECTION_VIOLATION',
    );
    assert.equal(existsSync(nestedForbidden), false, '거절 시 하위 디렉터리가 생성되면 안 된다');
    assert.equal(statSync(liveDataDir).mode & 0o777, 0o750);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('31. [R3-N4] computeFileSha256AndSize 단일 열린 파일 핸들(O_NOFOLLOW) 다중 청크 스트리밍 SHA-256 해시 및 symlink/정체성 불일치 거부 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r3-n4-stream-hash-'));
  try {
    const targetFile = join(root, 'sample-200kb.bin');
    const payload = Buffer.alloc(200 * 1024);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31 + 17) & 0xff;
    }
    writeFileSync(targetFile, payload, { mode: 0o600 });

    const expectedSha256 = createHash('sha256').update(payload).digest('hex');
    const st = lstatSync(targetFile);
    const streamed = computeFileSha256AndSize(
      targetFile,
      { dev: st.dev, ino: st.ino },
      16 * 1024, // 16KB 청크 -> 200KB 파일에서 13회 스트리밍 읽기 검증
    );
    assert.equal(streamed.sha256, expectedSha256);
    assert.equal(streamed.sizeBytes, payload.byteLength);
    assert.equal(streamed.chunksRead, 13, '단일 Buffer 적재가 아닌 고정 크기 다중 청크 스트리밍으로 읽어야 한다');

    // 잘못된 ino 정체성 주입 시 즉시 BACKUP_IDENTITY_MISMATCH 거부
    assert.throws(
      () => computeFileSha256AndSize(targetFile, { dev: st.dev, ino: st.ino + 1 }),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'BACKUP_IDENTITY_MISMATCH',
    );

    // 심볼릭 링크 대상은 즉시 BACKUP_SYMLINK_FORBIDDEN 거부
    const symPath = join(root, 'sym.bin');
    symlinkSync(targetFile, symPath);
    assert.throws(
      () => computeFileSha256AndSize(symPath),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'BACKUP_SYMLINK_FORBIDDEN',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R4 증분 재감사 7건 격리 회귀 테스트 (32 ~ 38)
// ============================================================================

test('32. [R4-B1 lease-prefail] 기동 protective_only 시세 대기 중 정식 arm 사전 실패(rotateSettledPaperOrders SQLITE_BUSY 등) 후에도 기동 평가 Lease 무손실 유지 및 경쟁 인스턴스 acquire 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-b1-lease-prefail-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '71000',
      },
    ];

    let prefailArmAttempted = false;
    const origQuote = h.kis.quote.bind(h.kis);
    const origRotate = h.store.rotateSettledPaperOrders.bind(h.store);

    h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
      const q = await origQuote(...args);
      if (!prefailArmAttempted) {
        prefailArmAttempted = true;
        // 기동 평가가 이미 Lease를 획득하고 시세 await 중일 때 정식 arm이 호출되었으나
        // rotateSettledPaperOrders에서 SQLITE_BUSY로 사전 실패하는 경합 재현!
        h.store.rotateSettledPaperOrders = () => {
          throw new Error('SQLITE_BUSY: database is locked');
        };
        try {
          await assert.rejects(
            () =>
              h.autopilot.arm({
                expectedRevision: h.store.autopilotConfig().revision,
                adoptExistingHoldings: ['005930'],
              }),
            (err: unknown) => err instanceof Error && /SQLITE_BUSY/i.test(err.message),
          );
        } finally {
          h.store.rotateSettledPaperOrders = origRotate;
        }
        // 정식 arm 사전 실패 직후에도 기동 평가의 디스크 Lease는 절대 삭제되면 안 된다!
        const leaseMidEval = h.store.accountLease.inspect(account);
        assert.ok(leaseMidEval !== null, '정식 arm 사전 실패가 진행 중 기동 평가의 Lease를 해제하면 안 된다');
        assert.equal(leaseMidEval?.instanceId, h.store.accountLease.instanceId);
      }
      return q;
    }) as typeof h.kis.quote;

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(prefailArmAttempted, true, '시세 대기 중 정식 arm 사전 실패가 실행되어야 한다');
      assert.equal(evalRes.resumed, true, '기동 평가는 Lease를 유지한 채 resumed=true로 완료되어야 한다');
      assert.equal(h.autopilot.snapshot().armed, true);
      assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);

      const leaseAfterResume = h.store.accountLease.inspect(account);
      assert.ok(leaseAfterResume !== null, 'protective_only 진입 완료 후 디스크 Lease가 실존해야 한다');
      assert.equal(leaseAfterResume?.instanceId, h.store.accountLease.instanceId);

      // 경쟁 프로세스 인스턴스의 동시 acquire 시도 -> 409 AccountLeaseConflictError 즉시 거절!
      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 50_001,
        instanceId: 'r4-b1-competitor',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      try {
        assert.throws(
          () => competitor.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '경쟁 인스턴스는 protective_only가 보유한 계좌 Lease를 선점할 수 없어야 한다',
        );
      } finally {
        competitor.close();
      }
    } finally {
      await h.closeAll();
    }

    // 추가 불변식 검증: 만약 외부 요인으로 Lease가 소멸된 상태라면 기동 평가는 GATE_6_ACCOUNT_LEASE_LOST로 무장 진입 자체를 차단!
    const dbPath2 = join(root, 'workspace-lost-lease.sqlite');
    const leaseDir2 = join(root, 'leases-lost');
    const { account: account2 } = prepareArmedSessionDbForRestart({
      dbPath: dbPath2,
      leaseDir: leaseDir2,
      optInProtectiveResume: true,
    });
    const h2 = createOpsHarness({ dbPath: dbPath2, leaseDir: leaseDir2, initialNowMs: INTRADAY_MS });
    h2.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '71000',
      },
    ];
    const origQuote2 = h2.kis.quote.bind(h2.kis);
    h2.kis.quote = (async (...args: Parameters<typeof h2.kis.quote>) => {
      const q = await origQuote2(...args);
      // 강제로 전체 Lease 해제하여 소유권 유실 상태 시뮬레이션
      h2.store.accountLease.release(account2);
      return q;
    }) as typeof h2.kis.quote;
    try {
      const evalLost = await evaluateStartupProtectiveResume(h2.autopilot);
      assert.equal(evalLost.resumed, false, 'Lease 유실 시 armed=true 진입이 차단되어야 한다');
      assert.equal(
        evalLost.blockReasons.some((r) => r.includes('GATE_6_ACCOUNT_LEASE_LOST')),
        true,
        `차단 사유 확인: ${evalLost.blockReasons.join(' | ')}`,
      );
      assert.equal(h2.autopilot.snapshot().armed, false);
    } finally {
      await h2.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('33. [R4-M1 partial-loss] 관리 5주 중 당일 매도 체결 1주만 존재하고 브로커 잔고가 0주일 때 미설명 4주 소실 모순(POSITION_OWNER_SUM_EXCEEDS_HELD) 동결 + executionBuyHalt 잠금 + 정상 arm 거부 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-m1-partial-loss-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();

    try {
      // 1) 초기 관리 포지션 5주 정합 상태 시드
      h.store.saveAutopilotPosition(account, {
        code: '005930',
        name: '삼성전자',
        kind: 'stock',
        qty: 5,
        sellableQty: 5,
        averagePrice: 70_000,
        currentPrice: 70_000,
        highestPrice: 71_000,
        atrValue: 1_000,
        stopLossPrice: 67_900,
        chandelierStopPrice: 67_900,
        effectiveStopPrice: 67_900,
        takeProfitPrice: 75_600,
        distanceToStopPct: 3.0,
        entryDay: TRADE_DAY_ISO,
        carriedOver: false,
        managedByAutopilot: true,
        managedQty: 5,
        updatedAt: new Date(INTRADAY_MS - 60_000).toISOString(),
      });
      assert.equal(h.store.positionOwnerQty(account, '005930', 'autopilot'), 5);

      // 2) 로컬 원장에 1주 매도 주문 기록 + 브로커 일별 체결에도 1주 매도 체결만 존재하나, 브로커 잔고는 0주(4주 미설명 증발!)
      const sellReqId = randomUUID();
      h.store.savePaper({
        requestId: sellReqId,
        code: '005930',
        side: 'sell',
        qty: 1,
        price: 70_000,
        createdAt: new Date(INTRADAY_MS - 30_000).toISOString(),
        tradeDate: TRADE_DAY_YMD,
        status: 'accepted',
        filled: 0,
        remaining: 1,
        brokerId: '00099101',
        organization: '01234',
        message: '접수 완료',
      });
      h.mockState.positions = [];
      h.mockState.rows = [
        {
          odno: '00099101',
          ord_dt: TRADE_DAY_YMD,
          pdno: '005930',
          prdt_name: '삼성전자',
          sll_buy_dvsn_cd: '01',
          ord_qty: '1',
          ord_unpr: '70000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '1',
          tot_ccld_amt: '70000',
          rmn_qty: '0',
          cncl_yn: 'N',
          ord_gno_brno: '01234',
        },
      ];

      // 무장 해제 상태(autopilotArmed=false)에서 broker.refresh(true)를 실행해도 부분 매도 외 미설명 소실을 즉시 잡아야 한다!
      await h.broker.refresh(true);

      // 3) 소유자 수량(5주) 및 관리 포지션 수량(5주)이 0으로 지워지지 않고 그대로 동결 보존되어야 한다!
      assert.equal(
        h.store.positionOwnerQty(account, '005930', 'autopilot'),
        5,
        '부분 매도(1주)로 설명되지 않는 잔여 4주 소실 시 소유자 수량이 0으로 덮어써지면 안 된다',
      );
      assert.equal(
        h.store.autopilotPositions(account).find((p) => p.code === '005930')?.managedQty,
        5,
        'autopilot_positions.managedQty도 5주로 동결 보존되어야 한다',
      );

      // 4) executionBuyHalt.locked=true 영속 잠금 및 POSITION_OWNER_SUM_EXCEEDS_HELD 감사 기록 검증
      const halt = h.store.executionContradictionBuyHalt(account);
      assert.ok(halt !== null && halt.locked === true, 'executionBuyHalt.locked=true가 영속 기록되어야 한다');
      assert.equal(halt?.brokerId, 'owner:005930');
      const audits = h.store.paperAudit(`owner:${account}:005930`);
      assert.equal(
        audits.some((a) => a.action === 'reconcile_contradiction'),
        true,
        'reconcile_contradiction 감사 로그가 기록되어야 한다',
      );

      // 5) 모순 미해소 상태에서 정상 arm 요청 시 409 RECONCILE_CONTRADICTION_LOCKED로 거절!
      await assert.rejects(
        () =>
          h.autopilot.arm({
            expectedRevision: h.store.autopilotConfig().revision,
          }),
        (err: unknown) =>
          err instanceof AutopilotHttpError &&
          err.status === 409 &&
          err.reasonCode === 'RECONCILE_CONTRADICTION_LOCKED',
      );
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('34. [R4-m1 shutdown-entry] 드레인 타임아웃 상황에서 엔트리 종료(stopAndCloseStore -> store.close) 완료 후에도 진행 중 작업 완료 전까지 디스크 Lease 유지 및 경쟁 인스턴스 선점 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-m1-shutdown-entry-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();
    const srv = makeServer(
      h.store,
      h.kis,
      [0],
      undefined,
      {
        config: {
          approvalKey: 'mock-approval-key-secret',
          htsId: 'MOCKHTS01',
          session: { date: TRADE_DAY_ISO, open: '09:00', close: '15:30', verified: true },
        },
        connect: (() => new FakeRealtimeSocket()) as unknown as SocketFactory,
        now: () => INTRADAY_MS,
      },
      undefined,
      undefined,
      undefined,
      h.notifier,
    );

    const armSnap = await srv.autopilot.arm({
      expectedRevision: h.store.autopilotConfig().revision,
    });
    assert.equal(armSnap.armed, true);
    assert.ok(h.store.accountLease.inspect(account) !== null);

    // autopilot 직렬 큐에 아직 끝나지 않은 비동기 주문/대조 작업을 걸어 드레인 타임아웃 유도
    let releaseSlowTask!: () => void;
    const slowTaskDone = new Promise<void>((resolveSlow) => {
      releaseSlowTask = resolveSlow;
    });
    let inFlightFinished = false;
    const internalQueue = (
      srv.autopilot as unknown as {
        queue: { enqueue: <T>(p: number, fn: () => Promise<T>) => Promise<T> };
      }
    ).queue;
    const pendingJob = internalQueue.enqueue(1, async () => {
      await slowTaskDone;
      inFlightFinished = true;
    });

    try {
      // 프로덕션 엔트리(server/index.ts stop())와 동일한 stopAndCloseStore 호출(store.close까지 완료!)
      const stopRes = await srv.stopAndCloseStore(60);
      assert.equal(stopRes.ok, false, '드레인 타임아웃 시 ok=false(종료 코드 1 대상)를 반환해야 한다');
      assert.equal(stopRes.drained, false);
      assert.equal(stopRes.leasePreserved, true, '미완료 작업 존재 시 store.close가 Lease를 보존해야 한다');
      assert.equal(inFlightFinished, false, '진행 중 비동기 작업은 아직 미완료 상태여야 한다');

      // store.close가 완전히 실행된 직후에도 디스크의 account_leases 행이 삭제되지 않고 살아 있어야 한다!
      const inspectReader = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 60_001,
        instanceId: 'r4-m1-inspector',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      try {
        const persistedRecord = inspectReader.inspect(account);
        assert.ok(
          persistedRecord !== null && persistedRecord.instanceId === h.store.accountLease.instanceId,
          'store.close({ preserveHeldLeases: true }) 이후에도 디스크 Lease 행이 그대로 보존되어야 한다',
        );

        // (a) 다른 PID의 경쟁 인스턴스 acquire 시도 -> 409 거절!
        assert.throws(
          () => inspectReader.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '타 PID 경쟁 인스턴스는 미완료 종료 프로세스의 Lease를 선점할 수 없어야 한다',
        );
      } finally {
        inspectReader.close();
      }

      // (b) 동일 프로세스(process.pid) 내 별도 인스턴스가 acquire를 시도해도 preservedLiveLeaseInstances로 인해 409 거절!
      const samePidCompetitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid,
        instanceId: 'r4-m1-same-pid-competitor',
        now: () => INTRADAY_MS,
      });
      try {
        assert.throws(
          () => samePidCompetitor.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '동일 PID 경쟁 인스턴스도 살아 있는 미완료 인스턴스의 보존된 Lease를 stale로 오회수하면 안 된다',
        );
      } finally {
        samePidCompetitor.close();
      }
    } finally {
      releaseSlowTask();
      await pendingJob;
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('35. [R4-A quote-fill & rollback-fill] 시세 대기 중 매도 대조(10주->7주) 발생 시 manual=3 오염 없이 7주 유지 및 WS 후 차단 롤백 시 타 작업이 커밋한 7주 원장 무손실 보존 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-a-eval-ledger-'));
  try {
    // 케이스 1 (quote-fill): kis.quote 대기 중 별도 정상 대조로 10주 -> 3주 매도 체결(7주) 발생 후 protective_only 커밋 완료
    {
      const caseDir = join(root, 'quote-fill');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '71000',
        },
      ];

      let concurrentReconcileDone = false;
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
        const q = await origQuote(...args);
        if (!concurrentReconcileDone) {
          concurrentReconcileDone = true;
          // 시세 대기 도중 3주 매도 체결 완료 및 브로커 잔고 7주로 정상 대조 발생!
          const sellReqId = randomUUID();
          h.store.savePaper({
            requestId: sellReqId,
            code: '005930',
            side: 'sell',
            qty: 3,
            price: 71_000,
            createdAt: new Date(INTRADAY_MS - 5_000).toISOString(),
            tradeDate: TRADE_DAY_YMD,
            status: 'accepted',
            filled: 0,
            remaining: 3,
            brokerId: '00099201',
            organization: '01234',
            message: '접수 완료',
          });
          h.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '7',
              ord_psbl_qty: '7',
              pchs_avg_pric: '70000',
              prpr: '71000',
            },
          ];
          h.mockState.rows = [
            {
              odno: '00099201',
              ord_dt: TRADE_DAY_YMD,
              pdno: '005930',
              prdt_name: '삼성전자',
              sll_buy_dvsn_cd: '01',
              ord_qty: '3',
              ord_unpr: '71000',
              ord_dvsn_cd: '00',
              tot_ccld_qty: '3',
              tot_ccld_amt: '213000',
              rmn_qty: '0',
              cncl_yn: 'N',
              ord_gno_brno: '01234',
            },
          ];
          await h.broker.refresh(true);
          const midOwners = h.store.symbolPositionOwners(account, '005930');
          assert.equal(midOwners.autopilot, 7);
          assert.equal(midOwners.manual, 0);
        }
        return q;
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, true);
        const finalOwners = h.store.symbolPositionOwners(account, '005930');
        assert.equal(finalOwners.autopilot, 7, '최신 관리 수량 7주가 보존되어야 한다');
        assert.equal(finalOwners.manual, 0, '오래된 10주 스냅샷 덮어쓰기로 manual=3 오염이 생기면 안 된다');
        assert.equal(finalOwners.total, 7);
        const finalPos = h.store.autopilotPositions(account).find((p) => p.code === '005930');
        assert.equal(finalPos?.qty, 7, 'autopilot_positions.qty도 최신 7주여야 한다');
        assert.equal(finalPos?.managedQty, 7);
      } finally {
        await h.closeAll();
      }
    }

    // 케이스 2 (rollback-fill): WS 승인키 대기 중 별도 대조로 10주 -> 7주 갱신 후 손실 래치 발동으로 기동 평가 롤백 시 7주 보존!
    {
      const caseDir = join(root, 'rollback-fill');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '71000',
        },
      ];

      let wsIntercepted = false;
      const origIssueKey = h.kis.issueApprovalKey.bind(h.kis);
      h.kis.issueApprovalKey = (async () => {
        const key = await origIssueKey();
        if (!wsIntercepted) {
          wsIntercepted = true;
          // WS 승인키 대기 중 별도 정상 대조로 3주 매도 체결(7주) + 당일 일일 손실 래치 발동!
          const sellReqId = randomUUID();
          h.store.savePaper({
            requestId: sellReqId,
            code: '005930',
            side: 'sell',
            qty: 3,
            price: 68_000,
            createdAt: new Date(INTRADAY_MS - 5_000).toISOString(),
            tradeDate: TRADE_DAY_YMD,
            status: 'accepted',
            filled: 0,
            remaining: 3,
            brokerId: '00099202',
            organization: '01234',
            message: '접수 완료',
          });
          h.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '7',
              ord_psbl_qty: '7',
              pchs_avg_pric: '70000',
              prpr: '68000',
            },
          ];
          h.mockState.rows = [
            {
              odno: '00099202',
              ord_dt: TRADE_DAY_YMD,
              pdno: '005930',
              prdt_name: '삼성전자',
              sll_buy_dvsn_cd: '01',
              ord_qty: '3',
              ord_unpr: '68000',
              ord_dvsn_cd: '00',
              tot_ccld_qty: '3',
              tot_ccld_amt: '204000',
              rmn_qty: '0',
              cncl_yn: 'N',
              ord_gno_brno: '01234',
            },
          ];
          await h.broker.refresh(true);
          h.store.latchAccountLoss({
            account,
            day: TRADE_DAY_ISO,
            source: 'manual',
            baselineEquity: 58_000_000,
            observedEquity: 57_000_000,
            lossLimit: 300_000,
          });
        }
        return key;
      }) as typeof h.kis.issueApprovalKey;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        assert.equal(evalRes.resumed, false, '손실 래치 발동으로 보호 재개가 롤백·차단되어야 한다');
        assert.equal(h.autopilot.snapshot().armed, false);
        assert.equal(h.store.autopilotConfig().armed, false);

        const postRollbackOwners = h.store.symbolPositionOwners(account, '005930');
        assert.equal(
          postRollbackOwners.autopilot,
          7,
          '기동 평가 롤백이 타 대조 작업이 커밋한 관리 7주를 과거 10주로 되돌리면 안 된다',
        );
        assert.equal(postRollbackOwners.manual, 0);
        const postRollbackPos = h.store.autopilotPositions(account).find((p) => p.code === '005930');
        assert.equal(postRollbackPos?.qty, 7);
        assert.equal(postRollbackPos?.managedQty, 7);
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('36. [R4-B cross-sale] 새 종목(S_new) 첫 시드 사후 잔고 확인 도중 기존 종목(S_existing) 매도 체결 시 오잠금 0건 및 다음 대조에서 70주 정상 수렴 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-b-cross-sale-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();

    try {
      // 1) 기존 보유 종목 S_existing(005930, 100주) 먼저 정상 시드 완료
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '100',
          ord_psbl_qty: '100',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.rows = [];
      await h.broker.refresh(true);
      assert.equal(h.store.symbolPositionOwners(account, '005930').total, 100);
      assert.equal(h.store.positionOwnerSyncCursor(account, '005930')?.seedSellAllowance, 0);

      // 2) 다음 대조에서 미초기화 새 종목 S_new(000660, 50주 + 당일 매도 20주 체결)가 등장하여 2차 balanceAfterOrders를 유발할 때,
      //    1차 dailyOrders 직후 ~ 2차 balance 사이에 기존 종목 S_existing(005930) 30주가 매도 체결되어 2차 잔고만 70주로 감소한 경합 재현!
      let balanceFetchSeq = 0;
      const origBalance = h.kis.balance.bind(h.kis);
      h.kis.balance = (async (force?: boolean) => {
        balanceFetchSeq += 1;
        if (balanceFetchSeq === 1) {
          h.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '100',
              ord_psbl_qty: '100',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
            {
              pdno: '000660',
              prdt_name: 'SK하이닉스',
              hldg_qty: '50',
              ord_psbl_qty: '50',
              pchs_avg_pric: '180000',
              prpr: '180000',
            },
          ];
        } else {
          // dailyOrders 직후 S_existing(005930)에서 30주가 체결되어 잔고가 70주가 됨(이번 dailyOrders 응답에는 아직 005930 매도 행 없음!)
          h.mockState.positions = [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '70',
              ord_psbl_qty: '70',
              pchs_avg_pric: '70000',
              prpr: '70000',
            },
            {
              pdno: '000660',
              prdt_name: 'SK하이닉스',
              hldg_qty: '50',
              ord_psbl_qty: '50',
              pchs_avg_pric: '180000',
              prpr: '180000',
            },
          ];
        }
        return origBalance(force);
      }) as typeof h.kis.balance;

      // S_new(000660) 당일 매도 20주(외부 매도가 잠금을 유발하지 않도록 로컬 종결 주문과 연결)
      const newSymSellId = randomUUID();
      h.store.savePaper({
        requestId: newSymSellId,
        code: '000660',
        side: 'sell',
        qty: 20,
        price: 180_000,
        createdAt: new Date(INTRADAY_MS - 20_000).toISOString(),
        tradeDate: TRADE_DAY_YMD,
        status: 'accepted',
        filled: 0,
        remaining: 20,
        brokerId: '00099301',
        organization: '01234',
        message: '접수 완료',
      });
      h.mockState.rows = [
        {
          odno: '00099301',
          ord_dt: TRADE_DAY_YMD,
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          sll_buy_dvsn_cd: '01',
          ord_qty: '20',
          ord_unpr: '180000',
          ord_dvsn_cd: '00',
          tot_ccld_qty: '20',
          tot_ccld_amt: '3600000',
          rmn_qty: '0',
          cncl_yn: 'N',
          ord_gno_brno: '01234',
        },
      ];

      await h.broker.refresh(true);
      assert.equal(balanceFetchSeq, 2, 'S_new 시드 검증을 위해 2차 잔고 조회가 수행되어야 한다');

      // S_existing(005930)에 오잠금이 발생하면 안 되며 1차 잔고(100주)를 유지해야 한다!
      assert.equal(
        h.store.executionContradictionBuyHalt(account)?.locked ?? false,
        false,
        '교차 종목 매도 시차로 기존 종목 S_existing이 오잠금되면 안 된다',
      );
      assert.equal(h.store.hasPendingPositionOwnerSeedGraceStrike(account), false);
      assert.equal(h.store.symbolPositionOwners(account, '005930').total, 100);
      assert.equal(h.store.symbolPositionOwners(account, '000660').total, 50);
      assert.equal(
        h.store.positionOwnerSyncCursor(account, '000660')?.seedSellAllowance,
        0,
        'S_new는 2차 잔고로 확정 시드되어야 한다',
      );

      // 3) 다음 대조(1차 잔고 70주 + dailyOrders에 005930 매도 30주 포함)에서 오탐 없이 70주로 정상 수렴!
      h.kis.balance = origBalance;
      const existingSellId = randomUUID();
      h.store.savePaper({
        requestId: existingSellId,
        code: '005930',
        side: 'sell',
        qty: 30,
        price: 70_000,
        createdAt: new Date(INTRADAY_MS - 10_000).toISOString(),
        tradeDate: TRADE_DAY_YMD,
        status: 'accepted',
        filled: 0,
        remaining: 30,
        brokerId: '00099302',
        organization: '01234',
        message: '접수 완료',
      });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '70',
          ord_psbl_qty: '70',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
        {
          pdno: '000660',
          prdt_name: 'SK하이닉스',
          hldg_qty: '50',
          ord_psbl_qty: '50',
          pchs_avg_pric: '180000',
          prpr: '180000',
        },
      ];
      h.mockState.rows.push({
        odno: '00099302',
        ord_dt: TRADE_DAY_YMD,
        pdno: '005930',
        prdt_name: '삼성전자',
        sll_buy_dvsn_cd: '01',
        ord_qty: '30',
        ord_unpr: '70000',
        ord_dvsn_cd: '00',
        tot_ccld_qty: '30',
        tot_ccld_amt: '2100000',
        rmn_qty: '0',
        cncl_yn: 'N',
        ord_gno_brno: '01234',
      });

      await h.broker.refresh(true);
      assert.equal(h.store.executionContradictionBuyHalt(account)?.locked ?? false, false);
      assert.equal(
        h.store.symbolPositionOwners(account, '005930').total,
        70,
        '다음 대조에서 기존 종목 S_existing 소유자 수량이 70주로 정상 수렴해야 한다',
      );
      assert.equal(h.store.symbolPositionOwners(account, '000660').total, 50);
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('37. [R4-N4 hash-size] 청크 해시 읽기 도중 파일 끝에 바이트 추가(append 131072 -> 131077) 발생 시 BACKUP_IDENTITY_MISMATCH 즉시 실패 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-n4-hash-size-'));
  try {
    const targetFile = join(root, 'mutable-128kb.bin');
    const initialBuf = Buffer.alloc(131_072, 0xab);
    writeFileSync(targetFile, initialBuf, { mode: 0o600 });

    const st = lstatSync(targetFile);
    let appended = false;
    assert.throws(
      () =>
        computeFileSha256AndSize(
          targetFile,
          { dev: st.dev, ino: st.ino },
          64 * 1024,
          {
            onChunkRead: (chunkIndex) => {
              if (chunkIndex === 1 && !appended) {
                appended = true;
                // 첫 64KB 청크 읽기 직후 파일 끝에 5바이트('12345') append!
                appendFileSync(targetFile, '12345');
              }
            },
          },
        ),
      (err: unknown) => err instanceof SqliteBackupError && err.code === 'BACKUP_IDENTITY_MISMATCH',
      '청크 읽기 도중 파일 크기가 증가(append)하면 반드시 BACKUP_IDENTITY_MISMATCH로 실패해야 한다',
    );
    assert.equal(appended, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('38. [R4-C disarm-retry] disarm() 중 SQLITE_BUSY 발생 후 보류 재시도(tryFlushPendingPersistence) 성공 시 priorArmed 컨텍스트까지 false/null로 완전 정리 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r4-c-disarm-retry-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    void h.kis.accountFingerprint();

    try {
      const armSnap = await h.autopilot.arm({
        expectedRevision: h.store.autopilotConfig().revision,
      });
      assert.equal(armSnap.armed, true);
      assert.equal(h.store.autopilotConfig().armed, true);

      // 별도 SQLite 연결로 쓰기 트랜잭션 잠금을 잡아 disarm()의 즉시 DB 영속화를 SQLITE_BUSY로 실패시킨다!
      const lockConn = new DatabaseSync(dbPath);
      lockConn.exec('PRAGMA busy_timeout = 0;');
      lockConn.exec('BEGIN IMMEDIATE;');
      let disarmSnap: ReturnType<PaperAutopilot['snapshot']>;
      try {
        disarmSnap = h.autopilot.disarm({ reason: 'R4-C SQLITE_BUSY disarm 재시도 검증' });
        assert.equal(disarmSnap.armed, false, '메모리 무장 해제는 즉시 성공해야 한다');
      } finally {
        lockConn.exec('ROLLBACK;');
        lockConn.close();
      }

      // 잠금 해제 후 snapshot()을 통해 tryFlushPendingPersistence 즉시 플러시 실행!
      const flushedSnap = h.autopilot.snapshot();
      assert.equal(flushedSnap.armed, false);
      assert.equal(h.store.autopilotConfig().armed, false, '재시도 플러시 후 DB armed=false여야 한다');

      const restartCtxAfterFlush = h.store.autopilotRestartContext();
      assert.equal(
        restartCtxAfterFlush.priorArmed,
        false,
        '재시도 플러시 시 clearPriorRestartContext=true가 보존되어 priorArmed=false로 정리되어야 한다',
      );
      assert.equal(restartCtxAfterFlush.priorArmedDay, null);
    } finally {
      await h.closeAll();
    }

    // 실제 재기동 시에도 priorArmed=false가 유지되어 protective_only 오진입이 일어나지 않음을 검증
    const hRestart = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS + 5_000 });
    try {
      assert.equal(hRestart.store.autopilotRestartContext().priorArmed, false);
      const evalRes = await evaluateStartupProtectiveResume(hRestart.autopilot);
      assert.equal(evalRes.resumed, false);
    } finally {
      await hRestart.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R5 증분 재감사 5건 격리 회귀 테스트 (39 ~ 43)
// ============================================================================

test('39. [R5-1 / R4-1 transfer-failure] 보호 전용에서 정식 arm 사전 검사 통과 후 무장 DB 쓰기 SQLITE_BUSY 실패 시 기존 보호 핸들·Lease 무손실 유지 및 경쟁 acquire 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r5-1-transfer-fail-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '71000',
      },
    ];

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, true);
      assert.equal(h.autopilot.snapshot().armed, true);
      assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);
      assert.equal(h.autopilot.hasActiveSupervisorTimer(), true);
      assert.equal(h.autopilot.hasOwnedAccountLease(), true);

      // 정식 arm 사전 검사는 통과하고, performArmSequence 내 setAutopilotArmedState(true, ...) DB 쓰기에 SQLITE_BUSY 주입!
      const origSetArmed = h.store.setAutopilotArmedState.bind(h.store);
      let injectedBusyOnce = false;
      h.store.setAutopilotArmedState = ((...args: Parameters<typeof h.store.setAutopilotArmedState>) => {
        if (args[0] === true && !injectedBusyOnce) {
          injectedBusyOnce = true;
          throw new Error('SQLITE_BUSY: database is locked');
        }
        return origSetArmed(...args);
      }) as typeof h.store.setAutopilotArmedState;

      try {
        await assert.rejects(
          () =>
            h.autopilot.arm({
              expectedRevision: h.store.autopilotConfig().revision,
              adoptExistingHoldings: ['005930'],
            }),
          (err: unknown) => err instanceof Error && /SQLITE_BUSY/i.test(err.message),
        );
      } finally {
        h.store.setAutopilotArmedState = origSetArmed;
      }

      assert.equal(injectedBusyOnce, true, '무장 DB 쓰기 단계에서 SQLITE_BUSY가 주입되어야 한다');
      const snapAfterFail = h.autopilot.snapshot();
      assert.equal(snapAfterFail.armed, true, '보호 전용 armed=true 상태가 유지되어야 한다');
      assert.equal(snapAfterFail.protectiveOnlyLatch, true, 'protectiveOnlyLatch=true가 유지되어야 한다');
      assert.equal(h.autopilot.hasActiveSupervisorTimer(), true, '보호 감시 타이머가 유지되어야 한다');
      assert.equal(h.autopilot.hasOwnedAccountLease(), true, '기존 보호 Lease 핸들이 활성 상태로 유지되어야 한다');

      const leaseOnDisk = h.store.accountLease.inspect(account);
      assert.ok(
        leaseOnDisk !== null && leaseOnDisk.instanceId === h.store.accountLease.instanceId,
        '디스크 Lease 레코드가 삭제되지 않고 살아 있어야 한다',
      );

      // 경쟁 인스턴스가 동일 계좌 Lease 획득 시도 -> 409 AccountLeaseConflictError 거절 필수!
      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 71_001,
        instanceId: 'r5-1-competitor',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      try {
        assert.throws(
          () => competitor.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '정식 arm DB 커밋 실패 후에도 기존 보호 세션의 Lease를 경쟁 인스턴스가 획득하면 안 된다',
        );
      } finally {
        competitor.close();
      }
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('40. [R5-2 / R4-2 cancel-prepared-rearm] 보호 전용에서 정식 arm 초기 refresh 도중 disarm 호출 시 미승격 임시 핸들 누수 0건 및 경쟁 acquire 성공 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r5-2-cancel-rearm-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '71000',
      },
    ];

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, true);
      assert.equal(h.autopilot.snapshot().armed, true);
      assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);

      // 정식 arm의 초기 refresh(kis.balance) 도중에 운영자 disarm() 호출!
      let disarmCalledDuringRefresh = false;
      const origBalance = h.kis.balance.bind(h.kis);
      h.kis.balance = (async (force?: boolean) => {
        const res = await origBalance(force);
        if (!disarmCalledDuringRefresh) {
          disarmCalledDuringRefresh = true;
          const disarmSnap = h.autopilot.disarm({ reason: '초기 refresh 도중 운영자 해제' });
          assert.equal(disarmSnap.armed, false);
          assert.equal(h.autopilot.hasOwnedAccountLease(), false);
        }
        return res;
      }) as typeof h.kis.balance;

      const armOutcomeSnap = await h.autopilot.arm({
        expectedRevision: h.store.autopilotConfig().revision,
        adoptExistingHoldings: ['005930'],
      });
      assert.equal(disarmCalledDuringRefresh, true);
      assert.equal(armOutcomeSnap.armed, false, '취소된 정식 arm은 armed=false를 반환해야 한다');
      assert.equal(h.autopilot.snapshot().armed, false);
      assert.equal(h.autopilot.hasOwnedAccountLease(), false, '승격 전 임시 핸들이나 활성 핸들이 남으면 안 된다');
      assert.equal(h.store.accountLease.inspect(account), null, '디스크 Lease 행이 완전히 반환되어야 한다');

      // 경쟁 인스턴스가 즉시 동일 계좌 Lease를 정상 획득할 수 있어야 한다!
      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 72_002,
        instanceId: 'r5-2-competitor',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      try {
        const acquired = competitor.acquire(account);
        assert.equal(acquired.instanceId, 'r5-2-competitor', '경쟁 인스턴스가 정상적으로 Lease를 획득해야 한다');
      } finally {
        competitor.close();
      }
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('41. [R5-3 / R4-3 reconcile-timeout] POST /api/kis/orders 브로커 잔고 응답 보류 중 stopAndCloseStore 타임아웃 시 release_account_lease 미실행 · leasePreserved=true · 경쟁 acquire 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r5-3-reconcile-timeout-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();

    const srv = makeServer(
      h.store,
      h.kis,
      [0],
      undefined,
      {
        config: {
          approvalKey: 'mock-approval-key-secret',
          htsId: 'MOCKHTS01',
          session: { date: TRADE_DAY_ISO, open: '09:00', close: '15:30', verified: true },
        },
        connect: (() => new FakeRealtimeSocket()) as unknown as SocketFactory,
        now: () => INTRADAY_MS,
      },
      undefined,
      undefined,
      undefined,
      h.notifier,
    );

    await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = srv.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 서버가 계좌 Lease를 정상 점유한 상태(autopilot.arm 완료)
    const armSnap = await srv.autopilot.arm({
      expectedRevision: h.store.autopilotConfig().revision,
    });
    assert.equal(armSnap.armed, true);
    assert.ok(h.store.accountLease.inspect(account) !== null);

    // POST /api/kis/orders의 브로커 잔고 조회를 보류시켜 HTTP 인플라이트 & PaperBroker.refresh 미완료 상태 재현
    let notifyBalanceEntered!: () => void;
    const balanceEntered = new Promise<void>((resolveEntered) => {
      notifyBalanceEntered = resolveEntered;
    });
    let releaseHungBalance!: () => void;
    const hungBalanceGate = new Promise<void>((resolveGate) => {
      releaseHungBalance = resolveGate;
    });

    const origBalance = h.kis.balance.bind(h.kis);
    h.kis.balance = (async (force?: boolean) => {
      notifyBalanceEntered();
      await hungBalanceGate;
      return origBalance(force);
    }) as typeof h.kis.balance;

    const inflightPost = fetch(`${baseUrl}/api/kis/orders`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workbench': 'local',
        Origin: baseUrl,
      },
      body: '{}',
    }).catch(() => null);

    await balanceEntered;

    try {
      const stopRes = await srv.stopAndCloseStore(90);
      assert.equal(stopRes.ok, false, 'HTTP 대조 타임아웃 시 ok=false여야 한다');
      assert.equal(stopRes.drained, false, 'PaperBroker/HTTP 대조 미완료 시 drained=false여야 한다');
      assert.equal(stopRes.leasePreserved, true, '디스크 실제 Lease 보존과 일치하게 leasePreserved=true여야 한다');
      assert.ok(stopRes.errors.length > 0, `타임아웃 오류 사유가 기록되어야 한다: ${stopRes.errors.join(' | ')}`);
      assert.equal(
        stopRes.steps.includes('release_account_lease'),
        false,
        '대조 미완료 상태에서 release_account_lease 단계가 실행되면 안 된다',
      );
      assert.equal(stopRes.steps.includes('retain_account_lease_on_unconfirmed_drain'), true);

      // 경쟁 인스턴스가 동일 계좌 Lease 획득 시도 -> 409 거절 필수!
      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 73_003,
        instanceId: 'r5-3-competitor',
        isProcessAlive: () => true,
        now: () => INTRADAY_MS,
      });
      try {
        const persisted = competitor.inspect(account);
        assert.ok(persisted !== null, '디스크에 보존된 Lease 레코드가 실제로 존재해야 한다');
        assert.equal(persisted?.preserveUntilExit, true);
        assert.throws(
          () => competitor.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          'HTTP 대조 미완료 종료 중 경쟁 인스턴스가 Lease를 선점하면 안 된다',
        );
      } finally {
        competitor.close();
      }
    } finally {
      releaseHungBalance();
      await inflightPost;
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('42. [R5-4 / R4-4 resume-high] 잔고 가격 70000원 · 기동 신선 시세 80000원 관측 시 protective_only 진입 후 currentPrice=80000 · highestPrice=80000 · 유효 추적손절선 77500원 상향 갱신 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r5-4-resume-high-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    // 브로커 잔고 응답 가격은 70,000원이지만, 기동 평가 단계의 신선 현재가(kis.quote)는 80,000원으로 상승 관측!
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '80000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      assert.equal(evalRes.resumed, true);
      assert.equal(h.autopilot.snapshot().armed, true);
      assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);

      const savedPos = h.store.autopilotPositions(account).find((p) => p.code === '005930');
      assert.ok(savedPos !== undefined);
      assert.equal(savedPos?.currentPrice, 80_000, '관측 신선 시세 80,000원이 반영되어야 한다');
      assert.equal(savedPos?.highestPrice, 80_000, '관측 고가(highestPrice)가 80,000원으로 상향되어야 한다');
      assert.equal(savedPos?.chandelierStopPrice, 77_500, '샹들리에 손절선이 80,000 - 2.5*1,000 = 77,500원으로 갱신되어야 한다');
      assert.equal(savedPos?.effectiveStopPrice, 77_500, '유효 손절선(effectiveStopPrice)이 77,500원으로 상향되어야 한다');
      assert.equal(savedPos?.qty, 10);
      assert.equal(savedPos?.managedQty, 10);

      const owners = h.store.symbolPositionOwners(account, '005930');
      assert.equal(owners.autopilot, 10);
      assert.equal(owners.manual, 0);
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('43. [R5-5 / R4-5 ttl] close({ preserveHeldLeases: true }) 보존 Lease는 생존 PID·동일 시작시각에서 TTL(31초·600초) 경과 후에도 회수 거부되고 PID 종료 또는 시작시각 불일치 시에만 회수 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r5-5-preserved-ttl-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const fp = 'a'.repeat(64);
    let logicalNowMs = Date.parse('2026-12-03T10:00:00+09:00');
    let ownerPidAlive = true;
    let currentPidStartTime: string | null = '123456789';
    const ownerPid = process.pid + 75_005;

    const ownerStore = new Store(dbPath, {
      leaseOptions: {
        leaseDir,
        pid: ownerPid,
        instanceId: 'r5-5-owner',
        heartbeatIntervalMs: 10_000, // 기본 TTL = 30초
        isProcessAlive: (pid: number) => (pid === ownerPid ? ownerPidAlive : true),
        getProcessStartTime: (pid: number) => (pid === ownerPid ? currentPidStartTime : '999999999'),
        now: () => logicalNowMs,
      },
    });
    ownerStore.accountLease.acquire(fp);
    ownerStore.close({ preserveHeldLeases: true });
    assert.equal(ownerStore.accountLease.lastPreservedLeaseCount(), 1);

    // 1) 논리 시각을 31초(+31,000ms) 및 10분(+600,000ms) 전진시켜도 소유 PID가 살아있고 시작시각이 같으면 경쟁 acquire 거절!
    for (const advanceDeltaMs of [31_000, 600_000]) {
      logicalNowMs += advanceDeltaMs;
      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: ownerPid + 1,
        instanceId: `r5-5-competitor-${advanceDeltaMs}`,
        heartbeatIntervalMs: 10_000,
        isProcessAlive: (pid) => (pid === ownerPid ? ownerPidAlive : true),
        getProcessStartTime: (pid) => (pid === ownerPid ? currentPidStartTime : '888888888'),
        now: () => logicalNowMs,
      });
      try {
        const inspected = competitor.inspect(fp);
        assert.equal(inspected?.preserveUntilExit, true);
        assert.throws(
          () => competitor.acquire(fp),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          `보존 Lease는 소유 프로세스 생존·동일 시작시각 동안 ${advanceDeltaMs}ms 경과 후에도 회수되면 안 된다`,
        );
      } finally {
        competitor.close();
      }
    }

    // 2) 프로세스 시작 시각이 변경된 경우(PID 재사용) -> 정상 회수 성공!
    currentPidStartTime = '987654321';
    const pidReusedAcquirer = new AccountLeaseManager(dbPath, {
      leaseDir,
      pid: ownerPid + 2,
      instanceId: 'r5-5-pid-reused-acquirer',
      heartbeatIntervalMs: 10_000,
      isProcessAlive: () => true,
      getProcessStartTime: (pid) => (pid === ownerPid ? currentPidStartTime : '777777777'),
      now: () => logicalNowMs,
    });
    try {
      const rec = pidReusedAcquirer.acquire(fp);
      assert.equal(rec.instanceId, 'r5-5-pid-reused-acquirer');
      assert.equal(rec.preserveUntilExit, false);
      // 다음 검증(PID 종료 회수)을 위해 다시 보존 상태로 닫기
      pidReusedAcquirer.close({ preserveHeldLeases: true });
      assert.equal(pidReusedAcquirer.lastPreservedLeaseCount(), 1);
    } finally {
      pidReusedAcquirer.close();
    }

    // 3) 소유 PID가 실제로 종료된 경우(isProcessAlive=false) -> 정상 회수 성공!
    const deadOwnerChecker = new AccountLeaseManager(dbPath, {
      leaseDir,
      pid: ownerPid + 3,
      instanceId: 'r5-5-dead-pid-acquirer',
      heartbeatIntervalMs: 10_000,
      isProcessAlive: (pid) => pid !== ownerPid + 2, // 직전 보존 소유자(ownerPid + 2) 종료 상태
      getProcessStartTime: () => '777777777',
      now: () => logicalNowMs + 5_000,
    });
    try {
      const rec2 = deadOwnerChecker.acquire(fp);
      assert.equal(rec2.instanceId, 'r5-5-dead-pid-acquirer');
    } finally {
      deadOwnerChecker.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R6 최종 종결 3건 격리 회귀 테스트 (44 ~ 46)
// ============================================================================

test('44. [R6-1 / Blocker 1 handoff-fail] 기동 평가 WS 승인키 대기 중 정식 arm DB 쓰기 SQLITE_BUSY 실패 시 양쪽 완료 순서(arm 복구 선행 / 기동 평가 finally 선행) 모두에서 보호 전용 Lease 유지 및 경쟁 acquire 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r6-1-handoff-fail-'));
  try {
    // ------------------------------------------------------------------------
    // 순서 1 (handoff-fail): 정식 arm DB 실패·복구 완료 -> 기동 평가 취소 finally 완료
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'order-1-arm-first');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '71000',
        },
      ];

      let releaseEvalWsKey!: () => void;
      const holdEvalWsKey = new Promise<void>((resolveGate) => {
        releaseEvalWsKey = resolveGate;
      });
      let evalEnteredWsKey = false;
      let notifyEvalAtWs!: () => void;
      const evalAtWsPromise = new Promise<void>((resolveAt) => {
        notifyEvalAtWs = resolveAt;
      });

      const origIssueKey = h.kis.issueApprovalKey.bind(h.kis);
      h.kis.issueApprovalKey = (async () => {
        const key = await origIssueKey();
        if (!evalEnteredWsKey) {
          evalEnteredWsKey = true;
          notifyEvalAtWs();
          // 정식 arm 실패 복구가 완전히 끝날 때까지 기동 평가의 WS 단계를 대기시킨다!
          await holdEvalWsKey;
        }
        return key;
      }) as typeof h.kis.issueApprovalKey;

      try {
        const evalPromise = evaluateStartupProtectiveResume(h.autopilot);
        await evalAtWsPromise;
        assert.equal(h.autopilot.isProtectiveOnlyLatched(), true);

        // 정식 arm의 DB 쓰기(setAutopilotArmedState(true, ...))에 SQLITE_BUSY 주입!
        const origSetArmed = h.store.setAutopilotArmedState.bind(h.store);
        let busyInjected = false;
        h.store.setAutopilotArmedState = ((
          ...args: Parameters<typeof h.store.setAutopilotArmedState>
        ) => {
          if (args[0] === true && !busyInjected) {
            busyInjected = true;
            throw new Error('SQLITE_BUSY: database is locked');
          }
          return origSetArmed(...args);
        }) as typeof h.store.setAutopilotArmedState;

        try {
          await assert.rejects(
            () =>
              h.autopilot.arm({
                expectedRevision: h.store.autopilotConfig().revision,
                adoptExistingHoldings: ['005930'],
              }),
            (err: unknown) => err instanceof Error && /SQLITE_BUSY/i.test(err.message),
          );
        } finally {
          h.store.setAutopilotArmedState = origSetArmed;
        }
        assert.equal(busyInjected, true);

        // 이제 기동 평가의 WS 대기를 풀어 취소 및 finally(releaseHandle(evalLeaseHandleId))가 실행되게 한다!
        releaseEvalWsKey();
        const evalRes = await evalPromise;
        assert.equal(evalRes.resumed, false, '세대가 교체된 이전 기동 평가는 취소되어야 한다');

        // 기동 평가 finally가 끝난 뒤에도 복구된 보호 전용 세션과 Lease가 100% 살아 있어야 한다!
        const snap = h.autopilot.snapshot();
        assert.equal(snap.armed, true, '순서 1: 보호 전용 armed=true가 유지되어야 한다');
        assert.equal(snap.protectiveOnlyLatch, true, '순서 1: protectiveOnlyLatch=true가 유지되어야 한다');
        assert.equal(
          h.autopilot.hasOwnedAccountLease(),
          true,
          '순서 1: 이전 기동 평가 finally 완료 후에도 hasOwnedAccountLease()=true여야 한다',
        );
        assert.ok(h.store.accountLease.inspect(account) !== null);

        const competitor = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: process.pid + 81_001,
          instanceId: 'r6-1-competitor-order1',
          isProcessAlive: () => true,
          now: h.getNow,
        });
        try {
          assert.throws(
            () => competitor.acquire(account),
            (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
            '순서 1: 경쟁 인스턴스의 acquire가 반드시 409로 거절되어야 한다',
          );
        } finally {
          competitor.close();
        }
      } finally {
        releaseEvalWsKey();
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 순서 2 (역순): 기동 평가 취소 finally 먼저 완료 -> 정식 arm DB 쓰기 SQLITE_BUSY 실패
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'order-2-eval-finally-first');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '71000',
        },
      ];

      let evalEnteredWsKey = false;
      let notifyEvalAtWs!: () => void;
      const evalAtWsPromise = new Promise<void>((resolveAt) => {
        notifyEvalAtWs = resolveAt;
      });
      let releaseEvalWsKey!: () => void;
      const holdEvalWsKey = new Promise<void>((resolveGate) => {
        releaseEvalWsKey = resolveGate;
      });

      const origIssueKey = h.kis.issueApprovalKey.bind(h.kis);
      h.kis.issueApprovalKey = (async () => {
        const key = await origIssueKey();
        if (!evalEnteredWsKey) {
          evalEnteredWsKey = true;
          notifyEvalAtWs();
          await holdEvalWsKey;
        }
        return key;
      }) as typeof h.kis.issueApprovalKey;

      let releaseArmRefresh!: () => void;
      const holdArmRefresh = new Promise<void>((resolveGate) => {
        releaseArmRefresh = resolveGate;
      });
      let notifyArmAtBalance!: () => void;
      const armAtBalancePromise = new Promise<void>((resolveAt) => {
        notifyArmAtBalance = resolveAt;
      });

      try {
        const evalPromise = evaluateStartupProtectiveResume(h.autopilot);
        await evalAtWsPromise;

        // 정식 arm이 시작되어 초기 balance 조회에 진입하면 잠시 멈춰둔다.
        const origBalance = h.kis.balance.bind(h.kis);
        let heldOnce = false;
        h.kis.balance = (async (force?: boolean) => {
          if (!heldOnce) {
            heldOnce = true;
            notifyArmAtBalance();
            await holdArmRefresh;
          }
          return origBalance(force);
        }) as typeof h.kis.balance;

        const origSetArmed = h.store.setAutopilotArmedState.bind(h.store);
        h.store.setAutopilotArmedState = ((
          ...args: Parameters<typeof h.store.setAutopilotArmedState>
        ) => {
          if (args[0] === true) {
            throw new Error('SQLITE_BUSY: database is locked');
          }
          return origSetArmed(...args);
        }) as typeof h.store.setAutopilotArmedState;

        const armPromise = h.autopilot.arm({
          expectedRevision: h.store.autopilotConfig().revision,
          adoptExistingHoldings: ['005930'],
        });
        await armAtBalancePromise;

        // 기동 평가 WS 대기를 먼저 풀어 기동 평가 취소 및 finally(evalLeaseHandleId 해제)가 먼저 완료되게 한다!
        releaseEvalWsKey();
        const evalRes = await evalPromise;
        assert.equal(evalRes.resumed, false, '순서 2: 기동 평가 finally가 먼저 완료되어야 한다');

        // 그 다음 정식 arm을 진행시켜 DB 쓰기 SQLITE_BUSY 실패 유발!
        releaseArmRefresh();
        try {
          await assert.rejects(
            () => armPromise,
            (err: unknown) => err instanceof Error && /SQLITE_BUSY/i.test(err.message),
          );
        } finally {
          h.store.setAutopilotArmedState = origSetArmed;
          h.kis.balance = origBalance;
        }

        const snap2 = h.autopilot.snapshot();
        assert.equal(snap2.armed, true, '순서 2: arm이 자신의 핸들을 승격해 보호 전용을 유지해야 한다');
        assert.equal(snap2.protectiveOnlyLatch, true);
        assert.equal(h.autopilot.hasOwnedAccountLease(), true);
        assert.ok(h.store.accountLease.inspect(account) !== null);

        const competitor2 = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: process.pid + 81_002,
          instanceId: 'r6-1-competitor-order2',
          isProcessAlive: () => true,
          now: h.getNow,
        });
        try {
          assert.throws(
            () => competitor2.acquire(account),
            (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
            '순서 2: 역순 완료 후에도 경쟁 인스턴스의 acquire가 409로 거절되어야 한다',
          );
        } finally {
          competitor2.close();
        }
      } finally {
        releaseEvalWsKey();
        releaseArmRefresh();
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('45. [R6-2 / Blocker 2 rising-price] 최초 기동 시세 70000원(t0) 후 WS 대기 중 80000원(t0+1000ms, 손절선 77500) 상승 대조 시 오발주 매도 0건 및 이후 최신 시세 77000원(t0+2000ms) 수신 시 정상 보호매도 작동 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r6-2-rising-price-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    // t0 = INTRADAY_MS: 잔고 및 최초 기동 신선 시세 70,000원
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    let wsIntercepted = false;
    const origIssueKey = h.kis.issueApprovalKey.bind(h.kis);
    h.kis.issueApprovalKey = (async () => {
      const key = await origIssueKey();
      if (!wsIntercepted) {
        wsIntercepted = true;
        // t0 + 1,000ms: WS 승인키 대기 도중 주가가 80,000원으로 상승하여 별도 정상 잔고 대조 수행!
        h.advanceTime(1_000);
        h.mockState.positions = [
          {
            pdno: '005930',
            prdt_name: '삼성전자',
            hldg_qty: '10',
            ord_psbl_qty: '10',
            pchs_avg_pric: '70000',
            prpr: '80000',
          },
        ];
        h.mockState.priceByCode['005930'] = {
          price: '80000',
          lower: '56000',
          upper: '104000',
          tick: '100',
        };
        await h.broker.refresh(true);
      }
      return key;
    }) as typeof h.kis.issueApprovalKey;

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);
      assert.equal(h.autopilot.snapshot().armed, true);
      assert.equal(h.autopilot.snapshot().protectiveOnlyLatch, true);

      // (1) 상승 종목 오발주 0건 확인: t0의 과거 70,000원 시세를 t0+1s의 77,500원 손절선과 비교해 매도하면 절대 안 된다!
      const sellsAfterRisingResume = h.mockState.submittedOrders.filter(
        (o) => o.trId === 'VTTC0011U',
      );
      assert.equal(
        sellsAfterRisingResume.length,
        0,
        '계속 상승한 종목(70,000 -> 80,000)에 과거 시세 오비교로 보호매도가 발주되면 안 된다',
      );

      const posAfterResume = h.store.autopilotPositions(account).find((p) => p.code === '005930');
      assert.equal(posAfterResume?.currentPrice, 80_000, '저장된 currentPrice=80,000원이 유지되어야 한다');
      assert.equal(posAfterResume?.highestPrice, 80_000, '저장된 highestPrice=80,000원이 유지되어야 한다');
      assert.equal(posAfterResume?.effectiveStopPrice, 77_500, '유효 추적손절선 77,500원이 유지되어야 한다');

      // (2) 실제 하락 대조군: t0 + 2,000ms(더 최신 관측 시각!)에 주가가 77,000원(<= 77,500원)으로 실제 하락 시 정상 보호매도 작동!
      const wsSock = h.sockets.at(-1)!;
      wsSock.emit('open');
      wsSock.acknowledgeAll(['005930'], 'mock-hts');
      await new Promise((r) => setTimeout(r, 30));

      h.advanceTime(1_000); // 총 t0 + 2,000ms (10:15:02 KST)
      h.mockState.priceByCode['005930'] = {
        price: '77000',
        lower: '56000',
        upper: '104000',
        tick: '100',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();

      const sellsAfterGenuineDrop = h.mockState.submittedOrders.filter(
        (o) => o.trId === 'VTTC0011U',
      );
      assert.equal(
        sellsAfterGenuineDrop.length,
        1,
        '더 최신 시세(t0+2000ms, 77,000원 <= 손절선 77,500원) 수신 시 정상 보호매도가 발주되어야 한다',
      );
      assert.equal(sellsAfterGenuineDrop[0]?.body.PDNO, '005930');
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('46. [R6-3 / Major 3 preserve-busy] 별도 연결 SQLite 쓰기 잠금 중 close({ preserveHeldLeases: true }) 호출 시 거짓 성공 금지(lastPreservedLeaseCount=0 · HTTP leasePreserved=false · ok=false) 및 잠금 해제 후 복구 마킹·31초 후 회수 거절 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r6-3-preserve-busy-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    let logicalNowMs = INTRADAY_MS;
    const ownerPid = process.pid + 83_003;
    const ownerStartTime = '555666777';

    const store = new Store(dbPath, {
      leaseOptions: {
        leaseDir,
        pid: ownerPid,
        instanceId: 'r6-3-owner',
        heartbeatIntervalMs: 10_000, // 기본 TTL = 30초
        isProcessAlive: () => true,
        getProcessStartTime: (pid: number) => (pid === ownerPid ? ownerStartTime : '111222333'),
        now: () => logicalNowMs,
      },
    });
    const h = createOpsHarness({ dbPath: ':memory:', initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();

    const srv = makeServer(
      store,
      h.kis,
      [0],
      undefined,
      {
        config: {
          approvalKey: 'mock-approval-key-secret',
          htsId: 'MOCKHTS01',
          session: { date: TRADE_DAY_ISO, open: '09:00', close: '15:30', verified: true },
        },
        connect: (() => new FakeRealtimeSocket()) as unknown as SocketFactory,
        now: () => logicalNowMs,
      },
      undefined,
      undefined,
      undefined,
      h.notifier,
    );

    const armSnap = await srv.autopilot.arm({
      expectedRevision: store.autopilotConfig().revision,
    });
    assert.equal(armSnap.armed, true);
    assert.equal(store.accountLease.inspect(account)?.preserveUntilExit, false);

    // autopilot 큐에 미완료 작업을 걸어 드레인 타임아웃(preserveHeldLeases: true 경로) 유도
    let releaseSlowJob!: () => void;
    const slowJobGate = new Promise<void>((resolveSlow) => {
      releaseSlowJob = resolveSlow;
    });
    const internalQueue = (
      srv.autopilot as unknown as {
        queue: { enqueue: <T>(p: number, fn: () => Promise<T>) => Promise<T> };
      }
    ).queue;
    const pendingSlowJob = internalQueue.enqueue(1, async () => {
      await slowJobGate;
    });

    // 별도 SQLite 연결에서 account-leases.sqlite의 쓰기 트랜잭션을 점유하여 preserve_until_exit=1 UPDATE를 잠금 실패시킨다!
    const leaseLockDb = new DatabaseSync(store.accountLease.leaseDbPath);
    leaseLockDb.exec('PRAGMA busy_timeout = 0;');
    leaseLockDb.exec('BEGIN IMMEDIATE;');
    let lockHeld = true;

    try {
      const stopRes = await srv.stopAndCloseStore(70);

      // (1) 거짓 성공 절대 금지 검증!
      assert.equal(
        store.accountLease.lastPreservedLeaseCount(),
        0,
        'preserve_until_exit=1 디스크 반영이 실패했으므로 lastPreservedLeaseCount()는 0이어야 한다',
      );
      assert.equal(store.accountLease.lastPreserveFailedLeaseCount(), 1);
      assert.equal(
        stopRes.leasePreserved,
        false,
        '디스크 마킹 실패 시 HTTP 종료 결과 leasePreserved=false여야 한다',
      );
      assert.equal(stopRes.ok, false);
      assert.equal(
        stopRes.errors.some((e) => e.includes('ACCOUNT_LEASE_PRESERVE_MARK_FAILED')),
        true,
        `마킹 실패 사유가 errors에 기록되어야 한다: ${stopRes.errors.join(' | ')}`,
      );

      // (2) 쓰기 잠금 해제 후 복구 재시도 실행 -> preserve_until_exit=1 디스크 반영 완료!
      leaseLockDb.exec('ROLLBACK;');
      leaseLockDb.close();
      lockHeld = false;

      const retryRes = store.accountLease.retryPreserveHeldLeases();
      assert.equal(retryRes.ok, true, '잠금 해제 후 복구 재시도가 성공해야 한다');
      assert.equal(retryRes.preservedCount, 1);
      assert.equal(retryRes.failedCount, 0);
      assert.equal(store.accountLease.lastPreservedLeaseCount(), 1);
      assert.equal(store.accountLease.lastPreserveFailedLeaseCount(), 0);
      assert.equal(store.accountLease.lastPreserveLeaseError(), null);

      // (3) 논리 시각을 31초(+31,000ms) 전진시킨 뒤에도 생존 PID·동일 시작시각에서 경쟁 acquire 거절!
      logicalNowMs += 31_000;
      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: ownerPid + 1,
        instanceId: 'r6-3-competitor-after-31s',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: () => true,
        getProcessStartTime: (pid: number) => (pid === ownerPid ? ownerStartTime : '999888777'),
        now: () => logicalNowMs,
      });
      try {
        const inspectedAfterRetry = competitor.inspect(account);
        assert.equal(inspectedAfterRetry?.preserveUntilExit, true);
        assert.throws(
          () => competitor.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '복구 마킹 완료 후 생존 PID·동일 시작시각에서는 31초 경과 후에도 경쟁 acquire가 거절되어야 한다',
        );
      } finally {
        competitor.close();
      }
    } finally {
      if (lockHeld) {
        try {
          leaseLockDb.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
        leaseLockDb.close();
      }
      releaseSlowJob();
      await pendingSlowJob;
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R7 최종 종결 4건 격리 회귀 테스트 (47 ~ 50)
// ============================================================================

test('47. [R7-1 / Blocker 1 delayed-ticks] 거래소 10:15:02 80000원(수신 10:15:04) -> 거래소 10:15:03 77000원(수신 10:15:05) 2초 지연 정상 순서 하락 WS 틱에서 10주 보호매도 1건 정상 발주 및 역전 과거 WS 틱(10:15:01) 무시 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r7-1-delayed-ticks-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    // INTRADAY_MS === 2026-12-04 10:15:00.000 KST
    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '80000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);

      const wsSock = h.sockets.at(-1)!;
      wsSock.emit('open');
      wsSock.acknowledgeAll(['005930'], 'mock-hts');
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      // 1) 수신 시각 10:15:04 KST에 거래소 체결 시각 10:15:02의 80,000원 틱 도착(지연 2초 <= 5초 신선도)
      h.advanceTime(4_000); // 10:15:04 KST
      wsSock.pushPriceTick('005930', 80_000, 100, '101502', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();

      const posAfterFirst = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterFirst?.currentPrice, 80_000);
      assert.equal(posAfterFirst?.highestPrice, 80_000);
      assert.equal(posAfterFirst?.effectiveStopPrice, 77_500);
      assert.equal(
        h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
        0,
      );

      // 2) 수신 시각 10:15:05 KST로 전진: 먼저 진짜 역전된 과거 거래소 시각 10:15:01(65,000원) 틱 주입 -> 반드시 무시!
      h.advanceTime(1_000); // 10:15:05 KST
      wsSock.pushPriceTick('005930', 65_000, 110, '101501', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(
        h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
        0,
        '진짜 역전된 과거 거래소 시각(10:15:01 < 10:15:02) WS 틱은 무시되어야 한다',
      );
      assert.equal(h.store.autopilotPosition(account, '005930')?.currentPrice, 80_000);

      // 3) 동일 수신 시각 10:15:05 KST에 거래소 체결 시각 10:15:03의 77,000원 하락 틱 도착(정상 순서 · 지연 2초 <= 5초 신선도)
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      wsSock.pushPriceTick('005930', 77_000, 120, '101503', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();

      const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
      assert.equal(
        sells.length,
        1,
        '2초 지연 정상 순서 하락 WS 틱(10:15:03 77,000원 <= 손절선 77,500원)에서 보호매도 1건이 정상 발주되어야 한다',
      );
      assert.equal(sells[0]?.body.PDNO, '005930');
      assert.equal(sells[0]?.body.ORD_QTY, '10');
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('48. [R7-2 / Blocker 2 same-ms] 동일 밀리초에서 70000원 기동 시세 확보 후 WS 대기 중 80000원(손절선 77500) 별도 대조 시 단조 순번(priceObsSeq)으로 오발주 0건 및 currentPrice/highestPrice=80000 유지 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r7-2-same-ms-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    let wsIntercepted = false;
    let seqBeforeWsReconcile = 0;
    const origIssueKey = h.kis.issueApprovalKey.bind(h.kis);
    h.kis.issueApprovalKey = (async () => {
      const key = await origIssueKey();
      if (!wsIntercepted) {
        wsIntercepted = true;
        // 시계를 단 1ms도 전진시키지 않은 동일 밀리초(INTRADAY_MS) 상태에서 80,000원 상승 대조 실행!
        assert.equal(h.getNow(), INTRADAY_MS, '동일 밀리초 동률 조건이어야 한다');
        seqBeforeWsReconcile = h.store.autopilotPosition(account, '005930')?.priceObsSeq ?? 0;
        h.mockState.positions = [
          {
            pdno: '005930',
            prdt_name: '삼성전자',
            hldg_qty: '10',
            ord_psbl_qty: '10',
            pchs_avg_pric: '70000',
            prpr: '80000',
          },
        ];
        h.mockState.priceByCode['005930'] = {
          price: '80000',
          lower: '56000',
          upper: '104000',
          tick: '100',
        };
        await h.broker.refresh(true);
      }
      return key;
    }) as typeof h.kis.issueApprovalKey;

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);
      assert.equal(h.getNow(), INTRADAY_MS);

      const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
      assert.equal(
        sells.length,
        0,
        '동일 밀리초 동률에서도 오래된 70,000원 기동 시세로 상승 종목(80,000원)에 보호매도를 오발주하면 안 된다',
      );

      const posAfter = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfter?.currentPrice, 80_000);
      assert.equal(posAfter?.highestPrice, 80_000);
      assert.equal(posAfter?.effectiveStopPrice, 77_500);
      assert.ok(
        (posAfter?.priceObsSeq ?? 0) > seqBeforeWsReconcile,
        '동일 밀리초 내 별도 대조 반영 시 priceObsSeq가 단조 증가해야 한다',
      );
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('49. [R7-3 / Major 3 poll-sold] REST 방어 감시(poll) 시세 대기 중 전량 매도·잔고 0 확정 시 포지션/소유수량 부활 0건 및 전량 청산 후 재개설된 새 포지션 세대(positionGeneration) 오염 차단 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r7-3-poll-sold-'));
  try {
    // ------------------------------------------------------------------------
    // 시나리오 A: poll 시세 대기 중 전량 매도·잔고 0 확정 -> 부활 0건
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-a-poll-sold');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      // htsId를 비워 WS 없이 defense_only_rest 모드로 진입
      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS, htsId: '' });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);
        assert.equal(h.store.positionOwnerQty(account, '005930', 'autopilot'), 10);
        assert.equal(h.store.autopilotPositions(account).length, 1);

        let notifyQuoteEntered!: () => void;
        const quoteEntered = new Promise<void>((r) => {
          notifyQuoteEntered = r;
        });
        let releaseDelayedQuote!: () => void;
        const holdDelayedQuote = new Promise<void>((r) => {
          releaseDelayedQuote = r;
        });
        let interceptedPollQuote = false;

        const origQuote = h.kis.quote.bind(h.kis);
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          if (args[0] === '005930' && !interceptedPollQuote) {
            interceptedPollQuote = true;
            notifyQuoteEntered();
            await holdDelayedQuote;
            // 손절선(67,500) 이하인 65,000원을 반환하더라도 이미 청산된 포지션을 부활시키거나 매도하면 안 된다!
            const baseQuote = await origQuote(...args);
            return { ...baseQuote, price: 65_000 };
          }
          return origQuote(...args);
        }) as typeof h.kis.quote;

        const pollPromise = h.autopilot.runDefensePollOnce();
        await quoteEntered;

        // REST poll 시세 대기 중: 매칭 매도 10주 체결 + 잔고 0을 별도 브로커 대조로 확정!
        const sellReqId = randomUUID();
        const sellOdno = '0009101';
        h.store.savePaper({
          requestId: sellReqId,
          code: '005930',
          side: 'sell',
          qty: 10,
          price: 69_500,
          createdAt: new Date(INTRADAY_MS - 5_000).toISOString(),
          tradeDate: TRADE_DAY_YMD,
          status: 'accepted',
          filled: 0,
          remaining: 10,
          brokerId: sellOdno,
          organization: '00950',
          message: '보호매도 접수',
        });
        h.mockState.rows = [
          {
            ord_dt: TRADE_DAY_YMD,
            odno: sellOdno,
            ord_gno_brno: '00950',
            pdno: '005930',
            prdt_name: '삼성전자',
            sll_buy_dvsn_cd: '01',
            ord_qty: '10',
            tot_ccld_qty: '10',
            tot_ccld_amt: '695000',
            rmn_qty: '0',
            ord_unpr: '69500',
            ord_dvsn_cd: '00',
            cncl_yn: 'N',
          },
        ];
        h.mockState.positions = [];
        await h.broker.refresh(true);

        assert.equal(h.store.positionOwnerQty(account, '005930', 'autopilot'), 0);
        assert.equal(h.store.autopilotPositions(account).length, 0);

        // 이제 지연되었던 REST 시세 응답을 완료시킨다!
        releaseDelayedQuote();
        await pollPromise;
        await h.autopilot.flushQueue();

        assert.equal(
          h.store.positionOwnerQty(account, '005930', 'autopilot'),
          0,
          'poll 응답 완료 후에도 전량 매도된 autopilot 소유 수량은 0주 그대로여야 한다',
        );
        assert.equal(
          h.store.autopilotPositions(account).length,
          0,
          'poll 응답 완료 후 삭제된 autopilot_positions 행이 되살아나면 절대 안 된다',
        );
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          '청산 완료된 포지션에 중복 보호매도가 발주되면 안 된다',
        );
      } finally {
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 시나리오 B: 전량 청산 후 동일 종목이 새 포지션으로 재개설된 경우 이전 세대 poll 시세 무시 검증
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-b-reopened-generation');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS, htsId: '' });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);
        const gen1Pos = h.store.autopilotPosition(account, '005930');
        assert.ok(gen1Pos?.positionGeneration !== undefined);

        let notifyQuoteEntered!: () => void;
        const quoteEntered = new Promise<void>((r) => {
          notifyQuoteEntered = r;
        });
        let releaseGen1Quote!: () => void;
        const holdGen1Quote = new Promise<void>((r) => {
          releaseGen1Quote = r;
        });
        let interceptedGen1 = false;

        const origQuote = h.kis.quote.bind(h.kis);
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          if (args[0] === '005930' && !interceptedGen1) {
            interceptedGen1 = true;
            notifyQuoteEntered();
            await holdGen1Quote;
            const baseQuote = await origQuote(...args);
            return { ...baseQuote, price: 89_000 };
          }
          return origQuote(...args);
        }) as typeof h.kis.quote;

        const pollPromise = h.autopilot.runDefensePollOnce();
        await quoteEntered;

        // 1세대 전량 청산 후 동일 종목(005930) 새 포지션(평단 60,000 · 현재가 60,000 · 고가 60,000) 재개설!
        const closeSellReqId = randomUUID();
        const closeSellOdno = '0009202';
        h.store.savePaper({
          requestId: closeSellReqId,
          code: '005930',
          side: 'sell',
          qty: 10,
          price: 70_000,
          createdAt: new Date(INTRADAY_MS - 5_000).toISOString(),
          tradeDate: TRADE_DAY_YMD,
          status: 'accepted',
          filled: 0,
          remaining: 10,
          brokerId: closeSellOdno,
          organization: '00950',
          message: '1세대 청산 매도 접수',
        });
        h.mockState.rows = [
          {
            ord_dt: TRADE_DAY_YMD,
            odno: closeSellOdno,
            ord_gno_brno: '00950',
            pdno: '005930',
            prdt_name: '삼성전자',
            sll_buy_dvsn_cd: '01',
            ord_qty: '10',
            tot_ccld_qty: '10',
            tot_ccld_amt: '700000',
            rmn_qty: '0',
            ord_unpr: '70000',
            ord_dvsn_cd: '00',
            cncl_yn: 'N',
          },
        ];
        h.mockState.positions = [];
        await h.broker.refresh(true);
        assert.equal(h.store.autopilotPositions(account).length, 0);

        const reopenedSaved = h.store.saveAutopilotPosition(account, {
          code: '005930',
          name: '삼성전자',
          kind: 'stock',
          qty: 5,
          sellableQty: 5,
          averagePrice: 60_000,
          currentPrice: 60_000,
          highestPrice: 60_000,
          atrValue: 1_000,
          stopLossPrice: 58_200,
          chandelierStopPrice: 57_500,
          effectiveStopPrice: 58_200,
          takeProfitPrice: 66_000,
          distanceToStopPct: ((60_000 - 58_200) / 58_200) * 100,
          entryDay: TRADE_DAY_ISO,
          carriedOver: false,
          managedByAutopilot: true,
          managedQty: 5,
          lastPriceObservedAt: new Date(h.getNow()).toISOString(),
          updatedAt: new Date(h.getNow()).toISOString(),
        });
        assert.notEqual(
          reopenedSaved.positionGeneration,
          gen1Pos.positionGeneration,
          '청산 후 재개설된 포지션은 새로운 positionGeneration을 부여받아야 한다',
        );

        // 1세대 poll의 지연 시세(89,000원)가 뒤늦게 도착!
        releaseGen1Quote();
        await pollPromise;
        await h.autopilot.flushQueue();

        const afterGen1Poll = h.store.autopilotPosition(account, '005930');
        assert.equal(afterGen1Poll?.positionGeneration, reopenedSaved.positionGeneration);
        assert.equal(afterGen1Poll?.qty, 5);
        assert.equal(
          afterGen1Poll?.currentPrice,
          60_000,
          '이전 세대 poll 시세(89,000원)가 새 포지션의 currentPrice(60,000원)를 덮어쓰면 안 된다',
        );
        assert.equal(
          afterGen1Poll?.highestPrice,
          60_000,
          '이전 세대 poll 시세(89,000원)가 새 포지션의 highestPrice(60,000원)를 오염시키면 안 된다',
        );
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('50. [R7-4 / Major 4 retry-race] 장기 SQLite 쓰기 잠금 중 보존 close 호출 -> 31초 경과 -> 잠금 해제 직후 원소유자 재시도보다 경쟁자 acquire가 먼저 실행되어도 사이드카 마커로 거절 및 이후 재시도 마킹·사망 회수 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r7-4-retry-race-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    let logicalNowMs = INTRADAY_MS;
    const ownerPid = process.pid + 87_004;
    let ownerAlive = true;
    let currentOwnerStartTime = '777888999';

    const store = new Store(dbPath, {
      leaseOptions: {
        leaseDir,
        pid: ownerPid,
        instanceId: 'r7-4-owner',
        heartbeatIntervalMs: 10_000, // 기본 TTL = 30초
        isProcessAlive: (pid: number) => (pid === ownerPid ? ownerAlive : true),
        getProcessStartTime: (pid: number) =>
          pid === ownerPid ? currentOwnerStartTime : '111222333',
        now: () => logicalNowMs,
      },
    });
    const h = createOpsHarness({ dbPath: ':memory:', initialNowMs: INTRADAY_MS });
    const account = h.kis.accountFingerprint();

    const srv = makeServer(
      store,
      h.kis,
      [0],
      undefined,
      {
        config: {
          approvalKey: 'mock-approval-key-secret',
          htsId: 'MOCKHTS01',
          session: { date: TRADE_DAY_ISO, open: '09:00', close: '15:30', verified: true },
        },
        connect: (() => new FakeRealtimeSocket()) as unknown as SocketFactory,
        now: () => logicalNowMs,
      },
      undefined,
      undefined,
      undefined,
      h.notifier,
    );

    const armSnap = await srv.autopilot.arm({
      expectedRevision: store.autopilotConfig().revision,
    });
    assert.equal(armSnap.armed, true);

    let releaseSlowJob!: () => void;
    const slowJobGate = new Promise<void>((resolveSlow) => {
      releaseSlowJob = resolveSlow;
    });
    const internalQueue = (
      srv.autopilot as unknown as {
        queue: { enqueue: <T>(p: number, fn: () => Promise<T>) => Promise<T> };
      }
    ).queue;
    const pendingSlowJob = internalQueue.enqueue(1, async () => {
      await slowJobGate;
    });

    // 별도 SQLite 연결이 쓰기 잠금을 보유한 상태에서 미완료 종료 보존 close 호출!
    const leaseLockDb = new DatabaseSync(store.accountLease.leaseDbPath);
    leaseLockDb.exec('PRAGMA busy_timeout = 0;');
    leaseLockDb.exec('BEGIN IMMEDIATE;');
    let lockHeld = true;

    try {
      const stopRes = await srv.stopAndCloseStore(70);

      // 1) 기존 R5-3/R6-3 계약 유지: SQLite 원장 반영 실패 정직 보고
      assert.equal(store.accountLease.lastPreservedLeaseCount(), 0);
      assert.equal(store.accountLease.lastPreserveFailedLeaseCount(), 1);
      assert.equal(stopRes.leasePreserved, false);
      assert.equal(stopRes.ok, false);
      assert.equal(
        stopRes.errors.some((e) => e.includes('ACCOUNT_LEASE_PRESERVE_MARK_FAILED')),
        true,
      );

      // 2) 디스크 사이드카 보존 마커 파일이 즉시 0o600 권한으로 원자 생성되었는지 확인
      const sidecarPath = store.accountLease.preserveSidecarPath(account);
      assert.equal(existsSync(sidecarPath), true, '사이드카 보존 마커 파일이 즉시 생성되어야 한다');
      assert.equal(statSync(sidecarPath).mode & 0o777, 0o600, '사이드카 파일 권한은 0o600이어야 한다');
      const sidecarData = store.accountLease.readPreserveSidecar(account);
      assert.equal(sidecarData?.accountFingerprint, account);
      assert.equal(sidecarData?.leaseToken, 'r7-4-owner');
      assert.equal(sidecarData?.ownerPid, ownerPid);
      assert.ok(typeof sidecarData?.ownerStartedAt === 'string' && sidecarData.ownerStartedAt.length > 0);

      // 3) 잠금이 유지된 채 논리 시각을 31초(+31,000ms > TTL 30초) 전진 (잠금 중 재시도는 실패)
      logicalNowMs += 31_000;
      const retryWhileLocked = store.accountLease.retryPreserveHeldLeases();
      assert.equal(retryWhileLocked.ok, false, '쓰기 잠금 중에는 SQLite 재시도가 실패해야 한다');
      assert.equal(store.accountLease.lastPreservedLeaseCount(), 0);

      // 4) 쓰기 잠금 해제 직후, 원소유자의 재시도보다 경쟁자가 먼저 acquire()를 호출!
      leaseLockDb.exec('ROLLBACK;');
      leaseLockDb.close();
      lockHeld = false;

      const competitor = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: ownerPid + 1,
        instanceId: 'r7-4-competitor-before-owner-retry',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: (pid: number) => (pid === ownerPid ? ownerAlive : true),
        getProcessStartTime: (pid: number) =>
          pid === ownerPid ? currentOwnerStartTime : '999888777',
        now: () => logicalNowMs,
      });

      try {
        // 아직 SQLite 행의 preserve_until_exit는 0이지만 사이드카 마커가 존재하므로 경쟁 acquire는 반드시 거절되어야 한다!
        assert.equal(competitor.inspect(account)?.preserveUntilExit, false);
        assert.throws(
          () => competitor.acquire(account),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '잠금 해제 직후 원소유자 재시도 전이라도 사이드카 보존 마커에 의해 경쟁 acquire가 409로 거절되어야 한다',
        );

        // 5) 이어 원소유자의 retryPreserveHeldLeases() 호출 -> 살아남은 SQLite 행에 preserve_until_exit=1 정상 반영!
        const retryAfterUnlock = store.accountLease.retryPreserveHeldLeases();
        assert.equal(retryAfterUnlock.ok, true);
        assert.equal(retryAfterUnlock.preservedCount, 1);
        assert.equal(store.accountLease.lastPreservedLeaseCount(), 1);
        assert.equal(competitor.inspect(account)?.preserveUntilExit, true);

        // 6-a) 소유 PID는 살아 있으나 프로세스 시작 시각이 불일치(PID 재사용)로 변경되면 경쟁 acquire가 정상 회수하고 사이드카 파일도 제거!
        currentOwnerStartTime = '888999000-pid-reused';
        const reclaimedOnPidReuse = competitor.acquire(account);
        assert.equal(reclaimedOnPidReuse.instanceId, 'r7-4-competitor-before-owner-retry');
        assert.equal(
          existsSync(sidecarPath),
          false,
          '프로세스 시작시각 불일치(PID 재사용) 회수 완료 시 사이드카 파일이 삭제되어야 한다',
        );
        competitor.close({ preserveHeldLeases: true });
        const competitorSidecarPath = competitor.preserveSidecarPath(account);
        assert.equal(existsSync(competitorSidecarPath), true, '경쟁자의 보존 close 시 새 토큰 불변 사이드카가 기록되어야 한다');

        // 6-b) 소유 PID 사망 시 새로운 경쟁자의 acquire가 정상 회수하고 사이드카 파일도 제거!
        const competitorAfterDeath = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: ownerPid + 2,
          instanceId: 'r7-4-competitor-after-death',
          heartbeatIntervalMs: 10_000,
          isProcessAlive: (pid: number) => (pid === ownerPid + 1 ? false : true),
          getProcessStartTime: () => '333444555',
          now: () => logicalNowMs,
        });
        try {
          const reclaimedOnDeath = competitorAfterDeath.acquire(account);
          assert.equal(reclaimedOnDeath.instanceId, 'r7-4-competitor-after-death');
          assert.equal(
            existsSync(competitorSidecarPath),
            false,
            '소유 PID 사망으로 stale 회수 완료 시 만료된 사이드카 보존 마커 파일도 삭제되어야 한다',
          );
        } finally {
          competitorAfterDeath.close();
        }
      } finally {
        competitor.close();
      }
    } finally {
      if (lockHeld) {
        try {
          leaseLockDb.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
        leaseLockDb.close();
      }
      releaseSlowJob();
      await pendingSlowJob;
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R8 최종 정밀 패치 3건 격리 회귀 테스트 (51 ~ 53)
// ============================================================================

test('51. [R8-1 / Blocker 1 newly-fallen] 기동 시세 조회 시작 후 동일 가격 정상 대조 완료(priceObsSeq +1) 및 1초 뒤 66000원(손절선 67500 하향 돌파) 반환 시 재조회·평가로 66000원 반영 및 10주 보호매도 1건 발주 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r8-1-newly-fallen-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 A (newly-fallen): 기동 quote 도중 동일 가격 대조(seq +1) -> 1초 뒤 66,000원 반환 -> 재조회 반영 및 10주 보호매도 1건 발주
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-a-newly-fallen');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      let startupQuoteIntercepted = false;
      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
        if (args[0] === '005930' && !startupQuoteIntercepted) {
          startupQuoteIntercepted = true;
          const seqBeforeMidReconcile = h.store.autopilotPosition(account, '005930')?.priceObsSeq ?? 0;
          // 기동 시세 조회가 시작된 뒤 동일 가격(70,000원) 정상 잔고 대조가 완료되어 priceObsSeq가 +1 증가함!
          await h.broker.refresh(true);
          const seqAfterMidReconcile = h.store.autopilotPosition(account, '005930')?.priceObsSeq ?? 0;
          assert.ok(seqAfterMidReconcile > seqBeforeMidReconcile);

          // 1초 뒤 시세 서버가 66,000원(손절선 67,500원 하향 돌파)으로 하락한 현재가를 반환!
          h.advanceTime(1_000);
          h.mockState.priceByCode['005930'] = {
            price: '66000',
            lower: '49000',
            upper: '91000',
            tick: '100',
          };
          h.mockState.orderbookByCode['005930'] = makeOrderbook({
            code: '005930',
            ask1: 66_000,
            bid1: 65_900,
            tick: 100,
            observedAt: new Date(h.getNow()).toISOString(),
          });
          return origQuote(...args);
        }
        return origQuote(...args);
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();

        assert.equal(evalRes.resumed, true, '경합 재조회 해소 후 protective_only 진입에 성공해야 한다');
        const posAfter = h.store.autopilotPosition(account, '005930');
        assert.equal(posAfter?.currentPrice, 66_000, '최신 하락가 66,000원이 원장에 반영되어야 한다');

        const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
        assert.equal(
          sells.length,
          1,
          '하락한 66,000원 시세를 조용히 버리지 않고 10주 보호매도 1건을 정상 발주해야 한다',
        );
        assert.equal(sells[0]?.body.PDNO, '005930');
        assert.equal(sells[0]?.body.ORD_QTY, '10');
      } finally {
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 B: 재조회에서도 동시 대조 경합이 반복되어 끝내 선후를 입증하지 못하면 Fail-Closed(disarmed) 차단
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-b-persistent-race-fail-closed');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '66000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      const origQuote = h.kis.quote.bind(h.kis);
      h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
        if (args[0] === '005930') {
          await h.broker.refresh(true);
          h.advanceTime(200);
        }
        return origQuote(...args);
      }) as typeof h.kis.quote;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, false, '선후 미입증 경합 시 조용히 통과하지 않고 Fail-Closed 차단되어야 한다');
        assert.equal(h.autopilot.snapshot().armed, false);
        assert.equal(
          evalRes.blockReasons.some((r) => r.includes('GATE_7_SYMBOL_QUOTE_RACE_UNRESOLVED')),
          true,
        );
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('52. [R8-2 / Blocker 2 ontime-recovery & dispatch-recovery] WS 손절 신호 후 REST 82000원 회복(ontime-recovery) 및 PaperBroker 검증 중 WS 82000원 회복(dispatch-recovery) 시 매도 0건 차단 + 실제 하락 대조군 10주 발주 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r8-2-recovery-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 1 (ontime-recovery): WS 80,000 -> 77,000(손절 77,500) -> 100ms 뒤 REST 재조회 82,000 -> 매도 0건, 가격/고가 82,000 반영
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-1-ontime-recovery');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        // WS 80,000원 상승 -> 손절선 77,500원 형성
        h.advanceTime(1_000); // 10:15:01 KST
        wsSock.pushPriceTick('005930', 80_000, 100, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();
        assert.equal(h.store.autopilotPosition(account, '005930')?.effectiveStopPrice, 77_500);

        // WS 77,000원 손절 신호 후 REST quote 재조회가 100ms 뒤 82,000원을 반환!
        const origQuote = h.kis.quote.bind(h.kis);
        let recoveryQuoteServed = false;
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          if (args[0] === '005930' && !recoveryQuoteServed) {
            recoveryQuoteServed = true;
            h.advanceTime(100);
            h.mockState.priceByCode['005930'] = {
              price: '82000',
              lower: '49000',
              upper: '91000',
              tick: '100',
            };
          }
          return origQuote(...args);
        }) as typeof h.kis.quote;

        h.advanceTime(1_000); // 10:15:02 KST
        wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 60));
        await h.autopilot.flushQueue();

        assert.equal(recoveryQuoteServed, true);
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          'ontime-recovery: 새 REST 시세가 82,000원으로 회복된 경우 보호매도가 발주되면 안 된다',
        );
        const posAfterRecovery = h.store.autopilotPosition(account, '005930');
        assert.equal(posAfterRecovery?.currentPrice, 82_000, '회복된 최신 가격 82,000원이 반영되어야 한다');
        assert.equal(posAfterRecovery?.highestPrice, 82_000, '최신 고가 82,000원이 반영되어야 한다');
        assert.equal(posAfterRecovery?.effectiveStopPrice, 79_500, '추적손절선도 79,500원으로 상향되어야 한다');
      } finally {
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 2 (dispatch-recovery): PaperBroker 주문 검증 await 도중 최신 WS 82,000원 원장 반영 -> 전송 직전 차단(매도 0건)
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-2-dispatch-recovery');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '77000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000); // 10:15:01 KST
        wsSock.pushPriceTick('005930', 80_000, 100, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        // 1차 executeExitSignal의 kis.quote는 77,000원을 반환해 PaperBroker.submit으로 진입시키고,
        // PaperBroker 내부의 2차 kis.quote await 도중 WS 82,000원 회복 틱이 도착하도록 주입!
        h.mockState.priceByCode['005930'] = {
          price: '77000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        let quoteCallCount = 0;
        let injectedWsRecoveryInBroker = false;
        const origQuote = h.kis.quote.bind(h.kis);
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          const res = await origQuote(...args);
          if (args[0] === '005930') {
            quoteCallCount += 1;
            if (quoteCallCount === 2 && !injectedWsRecoveryInBroker) {
              injectedWsRecoveryInBroker = true;
              // PaperBroker 주문 검증 await 도중 최신 WS 82,000원 틱이 원장에 반영됨!
              h.advanceTime(1_000); // 10:15:03 KST
              wsSock.pushPriceTick('005930', 82_000, 150, '101503', TRADE_DAY_YMD);
              await new Promise((r) => setTimeout(r, 20));
            }
          }
          return res;
        }) as typeof h.kis.quote;

        h.advanceTime(1_000); // 10:15:02 KST
        wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        assert.equal(injectedWsRecoveryInBroker, true);
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          'dispatch-recovery: PaperBroker 검증 중 WS 82,000원 회복이 반영되면 브로커 전송 직전에 취소되어야 한다',
        );
        assert.equal(h.store.autopilotPosition(account, '005930')?.currentPrice, 82_000);
      } finally {
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 3 (실제 하락 대조군): WS 80,000 -> 77,000 -> REST 재조회 76,500 -> 회복 없음 -> 정상 10주 보호매도 1건 발주
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-3-genuine-drop-control');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '76500',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000); // 10:15:01 KST
        wsSock.pushPriceTick('005930', 80_000, 100, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000); // 10:15:02 KST
        h.mockState.priceByCode['005930'] = {
          price: '76500',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 76_500,
          bid1: 76_400,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 60));
        await h.autopilot.flushQueue();

        const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
        assert.equal(sells.length, 1, '실제 하락 대조군(REST 76,500원 <= 77,500원)에서는 10주 보호매도 1건이 정상 발주되어야 한다');
        assert.equal(sells[0]?.body.PDNO, '005930');
        assert.equal(sells[0]?.body.ORD_QTY, '10');
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('53. [R8-3 / Major 3 overlapping-preserve] A 하트비트 만료 -> B 정상 회수 -> SQLite 잠금 중 B 보존 close 후 지연된 A 보존 close가 실행되어도 B의 토큰별 불변 마커 무손상 유지 · C의 acquire 거절 · B 사망 후 회수 및 A/B 마커 정리 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r8-3-overlapping-preserve-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const fp = createHash('sha256').update('r8-3-account').digest('hex');
    let logicalNowMs = INTRADAY_MS;

    const pidA = process.pid + 91_001;
    const pidB = process.pid + 91_002;
    const pidC = process.pid + 91_003;
    let aliveA = true;
    let aliveB = true;
    const startA = '101010101';
    let startB = '202020202';
    const startC = '303030303';

    const makeManager = (pid: number, instanceId: string) =>
      new AccountLeaseManager(dbPath, {
        leaseDir,
        pid,
        instanceId,
        heartbeatIntervalMs: 10_000, // TTL = 30초
        isProcessAlive: (p: number) => {
          if (p === pidA) return aliveA;
          if (p === pidB) return aliveB;
          return true;
        },
        getProcessStartTime: (p: number) => {
          if (p === pidA) return startA;
          if (p === pidB) return startB;
          return startC;
        },
        now: () => logicalNowMs,
      });

    const ownerA = makeManager(pidA, 'r8-3-owner-A');
    const ownerB = makeManager(pidB, 'r8-3-owner-B');
    const competitorC = makeManager(pidC, 'r8-3-competitor-C');

    try {
      // 1) A가 먼저 계좌 Lease 획득 후 하트비트 정지 상태로 31초 경과 -> B가 정상 회수!
      const recA = ownerA.acquire(fp);
      assert.equal(recA.instanceId, 'r8-3-owner-A');

      logicalNowMs += 31_000;
      const recB = ownerB.acquire(fp);
      assert.equal(recB.instanceId, 'r8-3-owner-B');

      // 2) 별도 연결이 SQLite 쓰기 잠금 점유 중:
      //    먼저 현 소유자 B가 보존 close 호출 -> 이어 뒤늦게 지연된 이전 소유자 A가 보존 close 호출!
      const lockDb = new DatabaseSync(ownerB.leaseDbPath);
      lockDb.exec('PRAGMA busy_timeout = 0;');
      lockDb.exec('BEGIN IMMEDIATE;');
      let locked = true;
      try {
        ownerB.close({ preserveHeldLeases: true });
        assert.equal(ownerB.lastPreservedLeaseCount(), 0);

        const markerPathB = ownerB.preserveSidecarPath(fp);
        const markerPathA = ownerA.preserveSidecarPath(fp);
        assert.notEqual(
          markerPathB,
          markerPathA,
          'A와 B의 사이드카 마커 파일명은 소유권 토큰별로 서로 불변 분리되어야 한다',
        );
        assert.equal(existsSync(markerPathB), true);
        assert.equal(statSync(markerPathB).mode & 0o777, 0o600);

        // 지연된 A의 보존 close 실행 -> B의 마커를 절대 덮어쓰거나 훼손할 수 없다!
        ownerA.close({ preserveHeldLeases: true });
        assert.equal(existsSync(markerPathB), true, '지연된 A의 close 후에도 현 소유자 B의 마커가 무손상 유지되어야 한다');
        assert.equal(ownerB.readPreserveSidecar(fp)?.leaseToken, 'r8-3-owner-B');
        assert.equal(ownerB.readPreserveSidecar(fp)?.ownerPid, pidB);

        // 3) 논리 시각 31초 추가 전진 후 쓰기 잠금 해제 -> 제3 인스턴스 C의 acquire는 반드시 거절되어야 한다!
        logicalNowMs += 31_000;
        lockDb.exec('ROLLBACK;');
        lockDb.close();
        locked = false;

        assert.equal(competitorC.inspect(fp)?.instanceId, 'r8-3-owner-B');
        assert.equal(competitorC.inspect(fp)?.preserveUntilExit, false);
        assert.throws(
          () => competitorC.acquire(fp),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          '지연된 A가 보존 close를 호출했더라도 살아 있는 현 소유자 B의 불변 마커에 의해 C의 acquire가 409로 거절되어야 한다',
        );

        // 4) 이후 B의 PID 사망(aliveB = false, 또는 시작 시각 불일치) 시 C가 정상 회수하고 사망한 B 마커를 삭제하며,
        //    살아 있는 PID A의 마커는 침범하지 않다가 A도 종료(aliveA = false)된 뒤 재획득 시 GC 정리!
        aliveB = false;
        startB = 'dead-or-reused';
        const recC = competitorC.acquire(fp);
        assert.equal(recC.instanceId, 'r8-3-competitor-C');
        assert.equal(existsSync(markerPathB), false, '회수 완료 시 교체된 사망 소유자 B 마커 파일이 삭제되어야 한다');
        assert.equal(
          existsSync(markerPathA),
          true,
          '살아 있는 PID의 타 세대 마커 파일은 일괄 삭제하지 않아야 한다',
        );
        aliveA = false;
        competitorC.acquire(fp);
        assert.equal(existsSync(markerPathA), false, '프로세스 사망이 확인된 구세대 A 마커 파일은 트랜잭션 내 GC로 정리되어야 한다');
      } finally {
        if (locked) {
          try {
            lockDb.exec('ROLLBACK;');
          } catch {
            /* ignore */
          }
          lockDb.close();
        }
      }
    } finally {
      ownerA.close();
      ownerB.close();
      competitorC.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R9 최종 선형화 패치 3건 격리 회귀 테스트 (54 ~ 56)
// ============================================================================

test('54. [R9-1 / Blocker 1·2 broker-quote-recovery & isConfirmedStopRecovery] 서비스 REST 76500원 후 PaperBroker 직접 조회 REST 82000원 회복 시 매도 0건 차단·손절선 상향·재하락(75000원) 시 정상 재발주 및 동일가 거래량 증가 회복 검증', async () => {
  // 0) 공용 isConfirmedStopRecovery 정책 단위 검증
  {
    const baseQuote = {
      code: '005930',
      price: 80_000,
      change: 1.0,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      receivedAt: new Date(INTRADAY_MS + 5_000).toISOString(),
    };
    // 거래량/거래소시각 증거 없이 하락 직전 관측가(80,000원) 재반환 -> 미갱신 REST 스냅샷 Fail-Safe(손절 유지)
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: baseQuote,
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 3_000,
        triggerVolume: 120,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: false, reason: 'ambiguous_prior_price_fail_safe_sell' },
    );
    // 동일 가격(80,000원)이라도 누적 거래량이 증가(150 > 120)하면 실제 추가 체결 반등으로 회복 인정
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: { ...baseQuote, volume: 150 },
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 3_000,
        triggerVolume: 120,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: true, reason: 'increased_cumulative_volume' },
    );
    // 거래소 체결 시각이 더 최신인 경우 회복 인정
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: { ...baseQuote, exchangeTsMs: INTRADAY_MS + 4_000 },
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 3_000,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: true, reason: 'newer_exchange_timestamp' },
    );
    // 거래량 미제공이라도 하락 직전 관측 이력에 없던 신규 상회가(82,000원)이면 회복 인정
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: { ...baseQuote, price: 82_000 },
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 3_000,
        triggerVolume: 120,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: true, reason: 'novel_price_above_stop' },
    );
  }

  const root = mkdtempSync(join(tmpdir(), 'gon-r9-1-broker-quote-recovery-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 1 (broker-quote-recovery + 재하락 재발주):
    // WS 80,000 -> 77,000(손절 77,500) -> 서비스 100ms 뒤 REST 76,500 -> PaperBroker 200ms 뒤 REST 82,000(별도 WS 없음!)
    // -> 매도 0건 취소 · 원장 82,000/손절선 79,500 상향 -> 이후 WS 75,000 재하락 시 막힘 없이 10주 매도 1건 발주!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-1-broker-quote-recovery');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        // WS 80,000원 상승 -> 유효 손절선 77,500원
        h.advanceTime(1_000); // 10:15:01 KST
        wsSock.pushPriceTick('005930', 80_000, 100, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();
        assert.equal(h.store.autopilotPosition(account, '005930')?.effectiveStopPrice, 77_500);

        // WS 77,000원 하락 후:
        // - 1번째 quote(서비스 executeExitSignal, +100ms): 76,500원 반환
        // - 2번째 quote(PaperBroker.submit 내부 직접 조회, +200ms): 별도 WS 없이 82,000원 반환!
        let exitQuoteCalls = 0;
        const origQuote = h.kis.quote.bind(h.kis);
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          if (args[0] === '005930') {
            exitQuoteCalls += 1;
            if (exitQuoteCalls === 1) {
              h.advanceTime(100);
              h.mockState.priceByCode['005930'] = {
                price: '76500',
                lower: '49000',
                upper: '91000',
                tick: '100',
              };
            } else if (exitQuoteCalls === 2) {
              h.advanceTime(200);
              h.mockState.priceByCode['005930'] = {
                price: '82000',
                lower: '49000',
                upper: '91000',
                tick: '100',
              };
            }
          }
          return origQuote(...args);
        }) as typeof h.kis.quote;

        h.advanceTime(1_000); // 10:15:02 KST
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 77_000,
          bid1: 76_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        assert.equal(exitQuoteCalls, 2, '서비스 재조회 1회 + PaperBroker 최종 시세 조회 1회가 모두 수행되어야 한다');
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          'broker-quote-recovery: PaperBroker가 직접 조회한 최신 REST 82,000원 회복이 확인되면 매도가 취소되어야 한다',
        );
        const posAfterBrokerRecovery = h.store.autopilotPosition(account, '005930');
        assert.equal(posAfterBrokerRecovery?.currentPrice, 82_000, '원장 현재가가 82,000원으로 상향 갱신되어야 한다');
        assert.equal(posAfterBrokerRecovery?.highestPrice, 82_000, '원장 최고가가 82,000원으로 상향 갱신되어야 한다');
        assert.equal(
          posAfterBrokerRecovery?.effectiveStopPrice,
          79_500,
          '추적손절선도 79,500원으로 상향 갱신되어야 한다',
        );
        const guardAfterRecovery = h.store.checkAutopilotOrderGuard(
          account,
          TRADE_DAY_ISO,
          '005930',
          'protective_exit',
          h.getNow(),
        );
        assert.equal(guardAfterRecovery.ok, true, '회복 취소 후 보호매도 쿨다운이 걸리면 안 된다');

        // 이어서 가격이 다시 새 손절선(79,500원) 아래인 75,000원으로 하락하면 재트리거가 막히지 않고 10주 매도 1건이 정상 발주되어야 한다!
        h.kis.quote = origQuote;
        h.advanceTime(1_000); // 10:15:03.300 KST
        h.mockState.priceByCode['005930'] = {
          price: '75000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 75_000,
          bid1: 74_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 75_000, 200, '101503', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        const sellsAfterSecondDrop = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
        assert.equal(
          sellsAfterSecondDrop.length,
          1,
          '회복 취소 이후 가격이 다시 손절선 아래(75,000원 <= 79,500원)로 하락하면 막힘 없이 10주 보호매도 1건이 발주되어야 한다',
        );
        assert.equal(sellsAfterSecondDrop[0]?.body.PDNO, '005930');
        assert.equal(sellsAfterSecondDrop[0]?.body.ORD_QTY, '10');
      } finally {
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 2 (동일가 80,000 -> 77,000 -> 80,000 누적 거래량 증가 반등):
    // REST 시세가 80,000원이고 acml_vol(1,080) > triggerVolume(1,020)이면 실제 반등 체결로 입증되어 매도 0건!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-2-same-price-volume-rebound');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '900',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000);
        wsSock.pushPriceTick('005930', 80_000, 1_000, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        // WS 77,000원(vol=1,020) 하락 직후 REST가 동일 가격 80,000원이지만 증가된 누적 거래량(1,080 > 1,020)을 반환!
        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '80000',
          lower: '49000',
          upper: '91000',
          tick: '100',
          volume: '1080',
        };
        wsSock.pushPriceTick('005930', 77_000, 1_020, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 60));
        await h.autopilot.flushQueue();

        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          '80,000 -> 77,000 -> 80,000 동일가 반등이라도 누적 거래량 증가(1,080 > 1,020)가 입증되면 매도가 취소되어야 한다',
        );
        assert.equal(h.store.autopilotPosition(account, '005930')?.currentPrice, 80_000);
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('55. [R9-2 / Major 3 fallen-tie] 동일 밀리초 동률에서 기동 시세 요청 시작 후 70000원 대조 완료(seqAfterRes > seqBeforeReq) 및 66000원 응답 시 3점 선형화 재조회로 66000원 반영 및 10주 보호매도 1건 발주 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r9-2-fallen-tie-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    let startupQuoteIntercepted = false;
    const origQuote = h.kis.quote.bind(h.kis);
    h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
      if (args[0] === '005930' && !startupQuoteIntercepted) {
        startupQuoteIntercepted = true;
        // 시계를 단 1ms도 전진시키지 않은 동일 밀리초(INTRADAY_MS) 상태에서:
        // 기동 시세 요청 시작 후 70,000원 잔고 대조가 완료되고, 같은 밀리초에 66,000원(손절선 67,500원 하향 돌파) 응답 반환!
        assert.equal(h.getNow(), INTRADAY_MS);
        const seqBefore = h.store.autopilotPosition(account, '005930')?.priceObsSeq ?? 0;
        await h.broker.refresh(true);
        const seqAfter = h.store.autopilotPosition(account, '005930')?.priceObsSeq ?? 0;
        assert.ok(seqAfter > seqBefore, '시세 요청~응답 사이에 원장 순번이 증가(seqAfterRes > seqBeforeReq)해야 한다');
        assert.equal(h.getNow(), INTRADAY_MS, '밀리초 타임스탬프는 정확히 동률(INTRADAY_MS)이어야 한다');

        h.mockState.priceByCode['005930'] = {
          price: '66000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 66_000,
          bid1: 65_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        return origQuote(...args);
      }
      return origQuote(...args);
    }) as typeof h.kis.quote;

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();

      assert.equal(h.getNow(), INTRADAY_MS);
      assert.equal(evalRes.resumed, true, '3점 선형화 재조회 완료 후 protective_only 진입에 성공해야 한다');
      assert.equal(
        h.store.autopilotPosition(account, '005930')?.currentPrice,
        66_000,
        '동일 밀리초 동률에서도 끼어든 대조 뒤 재조회한 최신 하락가 66,000원이 반영되어야 한다',
      );

      const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
      assert.equal(
        sells.length,
        1,
        'fallen-tie: 동일 밀리초 동률 하락 시세(66,000원 <= 67,500원)를 오인 폐기하지 않고 10주 보호매도 1건을 발주해야 한다',
      );
      assert.equal(sells[0]?.body.PDNO, '005930');
      assert.equal(sells[0]?.body.ORD_QTY, '10');
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('56. [R9-3 / Major 4 delayed-cleanup] A의 acquire 커밋 직후 정리 지연 중 TTL 만료 -> B 회수 및 잠금 중 B 보존 close -> A의 지연 정리 실행 후에도 B 마커 무손상 유지 및 C의 acquire 409 거절 검증', () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r9-3-delayed-cleanup-'));
  try {
    // 시나리오 1: A 최초 획득 커밋 후 정리 지연 & 시나리오 2: 만료된 구소유자 Z를 A가 교체 획득한 뒤 정리 지연 모두 검증
    for (const withPriorExpiredZ of [false, true]) {
      const subDir = join(root, withPriorExpiredZ ? 'with-prior-z' : 'fresh-a');
      mkdirSync(subDir, { recursive: true });
      const dbPath = join(subDir, 'workspace.sqlite');
      const leaseDir = join(subDir, 'leases');
      const fp = createHash('sha256')
        .update(withPriorExpiredZ ? 'r9-3-account-z' : 'r9-3-account-a')
        .digest('hex');
      let logicalNowMs = INTRADAY_MS;

      const pidZ = process.pid + 92_000;
      const pidA = process.pid + 92_001;
      const pidB = process.pid + 92_002;
      const pidC = process.pid + 92_003;
      let aliveZ = false;
      const aliveA = true;
      const aliveB = true;

      const isAlive = (p: number) => {
        if (p === pidZ) return aliveZ;
        if (p === pidA) return aliveA;
        if (p === pidB) return aliveB;
        return true;
      };
      const startOf = (p: number) => `start-${p}`;

      let ownerZ: AccountLeaseManager | null = null;
      let markerPathZ: string | null = null;
      if (withPriorExpiredZ) {
        aliveZ = true;
        ownerZ = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: pidZ,
          instanceId: 'r9-3-owner-Z',
          heartbeatIntervalMs: 10_000,
          isProcessAlive: isAlive,
          getProcessStartTime: startOf,
          now: () => logicalNowMs,
        });
        ownerZ.acquire(fp);
        ownerZ.close({ preserveHeldLeases: true });
        markerPathZ = ownerZ.preserveSidecarPath(fp);
        assert.equal(existsSync(markerPathZ), true);
        aliveZ = false;
        logicalNowMs += 31_000;
      }

      const ownerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidB,
        instanceId: 'r9-3-owner-B',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: isAlive,
        getProcessStartTime: startOf,
        now: () => logicalNowMs,
      });
      const competitorC = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidC,
        instanceId: 'r9-3-competitor-C',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: isAlive,
        getProcessStartTime: startOf,
        now: () => logicalNowMs,
      });

      let lockDb = null as DatabaseSync | null;
      let lockHeld = false;
      let markerPathB = '';
      let bAcquiredAndPreservedDuringADelay = false;

      const ownerA = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidA,
        instanceId: 'r9-3-owner-A',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: isAlive,
        getProcessStartTime: startOf,
        now: () => logicalNowMs,
        onBeforeCleanupAfterAcquire: (targetFp) => {
          if (targetFp !== fp || bAcquiredAndPreservedDuringADelay) return;
          bAcquiredAndPreservedDuringADelay = true;
          // A의 SQLite 획득 트랜잭션이 커밋된 직후, 사이드카 정리 실행 전에 A가 31초 지연됨!
          // 그동안 B가 정상 회수하고 SQLite 쓰기 잠금 중 보존 close를 수행해 B의 불변 마커를 생성한다.
          logicalNowMs += 31_000;
          const recB = ownerB.acquire(fp);
          assert.equal(recB.instanceId, 'r9-3-owner-B');

          lockDb = new DatabaseSync(ownerB.leaseDbPath);
          lockDb.exec('PRAGMA busy_timeout = 0;');
          lockDb.exec('BEGIN IMMEDIATE;');
          lockHeld = true;

          ownerB.close({ preserveHeldLeases: true });
          assert.equal(ownerB.lastPreservedLeaseCount(), 0);
          markerPathB = ownerB.preserveSidecarPath(fp);
          assert.equal(existsSync(markerPathB), true, '지연 구간 중 현 소유자 B의 보존 마커가 생성되어야 한다');
        },
      });

      try {
        ownerA.acquire(fp);
        assert.equal(bAcquiredAndPreservedDuringADelay, true);

        // A의 지연된 정리가 방금 실행 완료됨!
        // Z가 있었다면 A가 직접 교체했던 Z의 마커만 삭제되고, 새로 소유권을 획득한 B의 마커는 무손상 보존되어야 한다!
        if (markerPathZ) {
          assert.equal(
            existsSync(markerPathZ),
            false,
            'A가 직접 회수·교체한 구소유자 Z의 마커만 정확히 삭제되어야 한다',
          );
        }
        assert.equal(
          existsSync(markerPathB),
          true,
          'A의 지연된 acquire 정리가 현 소유자 B의 보존 마커를 삭제하면 절대 안 된다',
        );
        assert.equal(ownerB.readPreserveSidecar(fp)?.leaseToken, 'r9-3-owner-B');

        // 논리 시각 31초 추가 전진 후 SQLite 쓰기 잠금 해제 -> 제3 인스턴스 C의 acquire()는 반드시 409로 거절!
        logicalNowMs += 31_000;
        if (lockDb && lockHeld) {
          lockDb.exec('ROLLBACK;');
          lockDb.close();
          lockHeld = false;
        }

        assert.equal(competitorC.inspect(fp)?.instanceId, 'r9-3-owner-B');
        assert.throws(
          () => competitorC.acquire(fp),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          'A의 지연 정리가 실행된 뒤에도 살아 있는 현 소유자 B의 보존 마커에 의해 C의 acquire가 409로 거절되어야 한다',
        );
      } finally {
        if (lockDb && lockHeld) {
          try {
            lockDb.exec('ROLLBACK;');
          } catch {
            /* ignore */
          }
          lockDb.close();
        }
        ownerZ?.close();
        ownerA.close();
        ownerB.close();
        competitorC.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R10 최종 종결 2건 격리 회귀 테스트 (57 ~ 58)
// ============================================================================

test('57. [R10-1 / Blocker 1 lower-volume & stale-broker-volume] 누적 거래량 감소 과거 REST(82000원 vol=110 < 120) 및 서비스 REST(76500원 vol=200) 대비 감소한 브로커 REST(80000원 vol=150) 회복 오판 차단 · 원장 미오염 · 10주 매도 1건 발주 검증', async () => {
  // 0) isConfirmedStopRecovery 단조 반증 단위 검증(가격 이력에 없는 신규가 82,000원이어도 거래량 감소·불변·과거 시각이면 즉시 false!)
  {
    const baseQuote = {
      code: '005930',
      price: 82_000,
      change: 1.5,
      upper: 91_000,
      lower: 49_000,
      tickSize: 100,
      stopped: false,
      liquidation: false,
      receivedAt: new Date(INTRADAY_MS + 5_000).toISOString(),
    };
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: { ...baseQuote, volume: 110 },
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 2_000,
        triggerVolume: 120,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: false, reason: 'decreased_cumulative_volume' },
      '누적 거래량이 감소(110 < 120)한 시세는 신규 가격(82,000원)이라도 절대 회복으로 판정하면 안 된다',
    );
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: { ...baseQuote, volume: 120 },
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 2_000,
        triggerVolume: 120,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: false, reason: 'unchanged_cumulative_volume' },
      '동일 거래일 양수 누적 거래량 불변(120 === 120) 시세는 가격 이력 분기로 fallthrough하면 안 된다',
    );
    assert.deepEqual(
      isConfirmedStopRecovery({
        quote: { ...baseQuote, exchangeTsMs: INTRADAY_MS + 1_000, volume: 300 },
        effectiveStopPrice: 77_500,
        triggerExchangeTsMs: INTRADAY_MS + 2_000,
        triggerVolume: 120,
        priorObservedPrices: [70_000, 80_000],
      }),
      { recovered: false, reason: 'older_exchange_timestamp' },
      '거래소 체결 시각이 역전된 시세는 즉시 기각되어야 한다',
    );
  }

  const root = mkdtempSync(join(tmpdir(), 'gon-r10-1-volume-monotonic-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 1 (lower-volume):
    // WS 80,000(vol=100) -> WS 77,000(vol=120, 손절 77,500) -> REST 82,000(vol=110, 감소 반증!)
    // -> 원장 82,000 미오염(77,000 유지) 및 10주 보호매도 1건 정상 발주!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-1-lower-volume');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '80',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000);
        wsSock.pushPriceTick('005930', 80_000, 100, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();
        assert.equal(h.store.autopilotPosition(account, '005930')?.effectiveStopPrice, 77_500);

        // WS 77,000원(vol=120) 하락 직후 REST 시세가 신규 상회가 82,000원이지만 감소된 거래량(110 < 120)을 반환!
        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '82000',
          lower: '49000',
          upper: '91000',
          tick: '100',
          volume: '110',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 77_000,
          bid1: 76_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        const posAfter = h.store.autopilotPosition(account, '005930');
        assert.equal(
          posAfter?.currentPrice,
          77_000,
          'lower-volume: 누적 거래량이 감소(110 < 120)한 과거 REST 시세(82,000원)로 원장이 오염되면 안 된다',
        );
        assert.equal(posAfter?.highestPrice, 80_000);
        const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
        assert.equal(
          sells.length,
          1,
          'lower-volume: 거래량 감소 과거 REST 시세로 손절이 취소되지 않고 10주 보호매도 1건이 발주되어야 한다',
        );
        assert.equal(sells[0]?.body.PDNO, '005930');
        assert.equal(sells[0]?.body.ORD_QTY, '10');
      } finally {
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 2 (stale-broker-volume):
    // WS 77,000(vol=120) -> 서비스 REST 76,500(vol=200) -> PaperBroker REST 80,000(vol=150 < 200!)
    // -> 150 > 120 오판 없이 150 < 200 과거 시세로 기각 · 원장 76,500 유지 · 10주 매도 1건 발주!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-2-stale-broker-volume');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '80',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000);
        wsSock.pushPriceTick('005930', 80_000, 100, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();
        assert.equal(h.store.autopilotPosition(account, '005930')?.effectiveStopPrice, 77_500);

        let quoteCallSeq = 0;
        const origQuote = h.kis.quote.bind(h.kis);
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          if (args[0] === '005930') {
            quoteCallSeq += 1;
            if (quoteCallSeq === 1) {
              // 1) 서비스 REST 재확인: 76,500원 · 누적 거래량 200 확인!
              h.advanceTime(100);
              h.mockState.priceByCode['005930'] = {
                price: '76500',
                lower: '49000',
                upper: '91000',
                tick: '100',
                volume: '200',
              };
            } else if (quoteCallSeq === 2) {
              // 2) PaperBroker REST 조회: 80,000원 · 누적 거래량 150 (WS 120보다는 크지만 서비스 REST 200보다 작음!)
              h.advanceTime(100);
              h.mockState.priceByCode['005930'] = {
                price: '80000',
                lower: '49000',
                upper: '91000',
                tick: '100',
                volume: '150',
              };
            }
          }
          return origQuote(...args);
        }) as typeof h.kis.quote;

        h.advanceTime(1_000);
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 76_500,
          bid1: 76_400,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 77_000, 120, '101502', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        assert.equal(quoteCallSeq, 2);
        const posAfter = h.store.autopilotPosition(account, '005930');
        assert.equal(
          posAfter?.currentPrice,
          76_500,
          'stale-broker-volume: 서비스 REST(vol=200)보다 작은 거래량(vol=150)의 브로커 시세(80,000원)로 원장이 오염되면 안 된다',
        );
        assert.equal(posAfter?.lastConfirmedVolume, 200);
        const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
        assert.equal(
          sells.length,
          1,
          'stale-broker-volume: 브로커 과거 거래량 시세(150 < 200)에 의해 매도가 취소되지 않고 10주 보호매도 1건이 발주되어야 한다',
        );
        assert.equal(sells[0]?.body.PDNO, '005930');
        assert.equal(sells[0]?.body.ORD_QTY, '10');
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('58. [R10-2 / Blocker 2 stale-transient] 보호매도 주문 acquireTransient 커밋 후 지연 및 전송 직전 지연 중 B가 계좌 Lease 회수 시 A의 VTTC0011U 전송 0건 차단 · B의 디스크 Lease/마커 무손상 · A의 snapshot.armed=false 안전 강등 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r10-2-stale-transient-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 1 (재현 동일 fixture: acquireTransient 획득 커밋 후 지연 훅에서 31초 전진 및 B 회수):
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-1-transient-hook-stolen-by-b');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const pidA = process.pid + 93_001;
      const pidB = process.pid + 93_002;
      let armStartupDone = false;
      let bStoleLeaseDuringTransient = false;
      let hRef = null as ReturnType<typeof createOpsHarness> | null;
      let ownerB = null as AccountLeaseManager | null;

      const h = createOpsHarness({
        dbPath,
        leaseDir,
        initialNowMs: INTRADAY_MS,
        leaseOptions: {
          pid: pidA,
          instanceId: 'r10-2-owner-A',
          heartbeatIntervalMs: 10_000, // TTL = 30초
          isProcessAlive: () => true,
          getProcessStartTime: (p) => `start-${p}`,
          onBeforeCleanupAfterAcquire: (targetFp) => {
            if (!armStartupDone || bStoleLeaseDuringTransient || !hRef || !ownerB) return;
            bStoleLeaseDuringTransient = true;
            // 보호매도 주문의 acquireTransient 커밋 직후 A가 31초 지연되어 B가 동일 계좌 Lease를 정상 회수!
            hRef.advanceTime(31_000);
            const recB = ownerB.acquire(targetFp);
            assert.equal(recB.instanceId, 'r10-2-owner-B');
          },
        },
      });
      hRef = h;

      ownerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidB,
        instanceId: 'r10-2-owner-B',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => h.getNow(),
      });

      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);
        assert.equal(h.autopilot.snapshot().armed, true);
        assert.equal(h.autopilot.hasOwnedAccountLease(), true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        // 이제 보호매도 주문의 acquireTransient 시점에 지연 훅 활성화!
        armStartupDone = true;
        const fp = h.kis.accountFingerprint();

        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '66000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 66_000,
          bid1: 65_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 66_000, 120, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        assert.equal(bStoleLeaseDuringTransient, true, 'acquireTransient 지연 중 B의 회수가 실행되어야 한다');
        // ① A의 VTTC0011U 브로커 transport 호출 0건!
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          'stale-transient: 디스크 Lease 소유권을 B에게 상실한 A의 VTTC0011U 요청이 transport에 도달하면 절대 안 된다',
        );
        // ② 디스크 Lease 소유자는 여전히 B(무손상)!
        const diskLease = ownerB.inspect(fp);
        assert.equal(diskLease?.instanceId, 'r10-2-owner-B', '디스크 Lease 소유자는 여전히 B여야 한다');
        assert.equal(diskLease?.pid, pidB);
        assert.equal(ownerB.verifyActiveOwnershipOnDisk(fp, 'r10-2-owner-B'), true);
        // ③ A의 snapshot.armed === false 및 hasOwnedAccountLease() === false!
        const snapAfterLoss = h.autopilot.snapshot();
        assert.equal(snapAfterLoss.armed, false, 'Lease 상실 감지 즉시 A의 snapshot.armed는 false로 강등되어야 한다');
        assert.equal(snapAfterLoss.protectiveOnlyLatch, false);
        assert.equal(h.autopilot.hasOwnedAccountLease(), false);
        assert.equal(
          snapAfterLoss.events.some((e) => e.title.includes('lease_lost')),
          true,
          'lease_lost 해제 이벤트가 기록되어야 한다',
        );
        assert.equal(
          h.recordedAlerts.some((a) => (a.entityKey ?? '').includes('lease_lost')),
          true,
          'lease_lost 단방향 P0 경보가 발행되어야 한다',
        );
      } finally {
        ownerB.close();
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 2 (beforeDispatch 최종 전송 직전 펜싱 + B 보존 마커 무접촉 + 직접 submit AccountLeaseLostError 검증):
    // acquireTransient는 정상 통과했으나 PaperBroker 내부 quote 조회 중 31초 경과하여 B가 회수 및 보존 close한 경우!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-2-before-dispatch-fencing');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const pidA = process.pid + 93_011;
      const pidB = process.pid + 93_012;
      const h = createOpsHarness({
        dbPath,
        leaseDir,
        initialNowMs: INTRADAY_MS,
        leaseOptions: {
          pid: pidA,
          instanceId: 'r10-2-dispatch-A',
          heartbeatIntervalMs: 10_000,
          isProcessAlive: () => true,
          getProcessStartTime: (p) => `start-${p}`,
        },
      });
      const ownerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidB,
        instanceId: 'r10-2-dispatch-B',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => h.getNow(),
      });

      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        const fp = h.kis.accountFingerprint();
        let exitQuoteCalls = 0;
        let markerPathB = '';
        const origQuote = h.kis.quote.bind(h.kis);
        h.kis.quote = (async (...args: Parameters<typeof h.kis.quote>) => {
          const res = await origQuote(...args);
          if (args[0] === '005930') {
            exitQuoteCalls += 1;
            if (exitQuoteCalls === 2) {
              // PaperBroker가 acquireTransient를 이미 통과한 뒤 quote 조회 완료 시점에 31초가 경과해 B가 회수 및 보존 마커까지 기록!
              h.advanceTime(31_000);
              const recB = ownerB.acquire(fp);
              assert.equal(recB.instanceId, 'r10-2-dispatch-B');
              ownerB.close({ preserveHeldLeases: true });
              markerPathB = ownerB.preserveSidecarPath(fp);
              assert.equal(existsSync(markerPathB), true);
            }
          }
          return res;
        }) as typeof h.kis.quote;

        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '66000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 66_000,
          bid1: 65_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 66_000, 120, '101501', TRADE_DAY_YMD);
        await new Promise((r) => setTimeout(r, 80));
        await h.autopilot.flushQueue();

        assert.equal(exitQuoteCalls, 2);
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          'beforeDispatch 펜싱에서도 Lease 상실 시 브로커 transport 호출은 0건이어야 한다',
        );
        assert.equal(ownerB.inspect(fp)?.instanceId, 'r10-2-dispatch-B');
        assert.equal(existsSync(markerPathB), true, 'A의 release 정리 중에도 B의 보존 마커는 단 1바이트도 손상되면 안 된다');
        assert.equal(h.autopilot.snapshot().armed, false);
        assert.equal(h.autopilot.hasOwnedAccountLease(), false);

        // 또한 assertActiveOwnershipOnDisk 직접 검증 시 명시적 AccountLeaseLostError(ACCOUNT_LEASE_LOST) 반환 확인
        assert.throws(
          () => h.store.accountLease.assertActiveOwnershipOnDisk(fp, 'r10-2-dispatch-A'),
          (err: unknown) =>
            err instanceof AccountLeaseLostError && err.code === 'ACCOUNT_LEASE_LOST',
        );
      } finally {
        ownerB.close();
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R11 최종 완봉 3건 격리 회귀 테스트 (59 ~ 61)
// ============================================================================

test('59. [R11-1 / Blocker 1 stale-poll] WS 80000원·누적 200 확정 후 WS 종료 -> REST 방어 감시가 77000원·누적 150(과거 시세) 반환 시 원장 80000원·거래량 200 유지 및 매도 0건 차단 + 이후 77000원·누적 210 최신 시세에서 정상 10주 매도 1건 발주 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r11-1-stale-poll-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '80000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '80000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      volume: '180',
    };

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);

      const wsSock = h.sockets.at(-1)!;
      wsSock.emit('open');
      wsSock.acknowledgeAll(['005930'], 'mock-hts');
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      // 1) WS로 80,000원 · 누적 거래량 200(유효 손절선 77,500원) 확정
      h.advanceTime(1_000);
      wsSock.pushPriceTick('005930', 80_000, 200, '101501', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();

      const posAfterWs = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterWs?.currentPrice, 80_000);
      assert.equal(posAfterWs?.effectiveStopPrice, 77_500);
      assert.equal(posAfterWs?.lastConfirmedVolume, 200);

      // 2) WS 세션 종료 -> defense_only_rest 전환 후 동일 거래일 과거 REST 시세(77,000원 · 누적 150 < 200) 반환!
      wsSock.close();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

      h.advanceTime(7_000);
      h.mockState.priceByCode['005930'] = {
        price: '77000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '150',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });

      await h.autopilot.runDefensePollOnce();
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();

      const posAfterStalePoll = h.store.autopilotPosition(account, '005930');
      assert.equal(
        posAfterStalePoll?.currentPrice,
        80_000,
        'stale-poll: 누적 거래량이 감소(150 < 200)한 과거 REST 폴링 시세로 원장 가격이 77,000원으로 내려가면 안 된다',
      );
      assert.equal(
        posAfterStalePoll?.lastConfirmedVolume,
        200,
        '확인된 최대 누적 거래량 200은 그대로 보존되어야 한다',
      );
      assert.equal(
        h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
        0,
        'stale-poll: 과거 REST 시세(vol=150 < 200)로 보호매도 주문이 발주되면 안 된다',
      );

      // 3) 대조군: 이후 REST 방어 감시가 77,000원 · 누적 거래량 210(>= 200 최신 시세)을 반환하면 정상 10주 매도 1건 발주!
      h.advanceTime(7_000);
      h.mockState.priceByCode['005930'] = {
        price: '77000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '210',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });

      await h.autopilot.runDefensePollOnce();
      await new Promise((r) => setTimeout(r, 80));
      await h.autopilot.flushQueue();

      const posAfterFreshPoll = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterFreshPoll?.currentPrice, 77_000);
      assert.equal(posAfterFreshPoll?.lastConfirmedVolume, 210);
      const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
      assert.equal(
        sells.length,
        1,
        '대조군: 누적 거래량이 증가(210 >= 200)한 정상 하락 REST 시세에서는 10주 보호매도 1건이 발주되어야 한다',
      );
      assert.equal(sells[0]?.body.PDNO, '005930');
      assert.equal(sells[0]?.body.ORD_QTY, '10');
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('60. [R11-2 / Blocker 2 os-pause / after-fence] beforeSend 반환 직후·transport 송신 중(inflight_order_count=1) 31초 경과 시 B의 acquire 거절 · A 송신 완료까지 소유권 유지 · finally 후 0 복원 및 유휴/PID 사망 회수 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r11-2-inflight-fence-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 1: beforeSend 반환 후 transport 보류(SIGSTOP 등가, inflight_order_count === 1) 중
    //          31초 경과 -> B acquire 409 거절 -> A 재개·송신 완료 시 디스크 소유자 === A 유지 ->
    //          finally 후 inflight_order_count === 0 복원 -> 이후 유휴 31초 경과 시 B 정상 회수!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-1-os-pause-alive');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const pidA = process.pid + 94_001;
      const pidB = process.pid + 94_002;
      const h = createOpsHarness({
        dbPath,
        leaseDir,
        initialNowMs: INTRADAY_MS,
        leaseOptions: {
          pid: pidA,
          instanceId: 'r11-2-owner-A',
          heartbeatIntervalMs: 10_000, // TTL = 30초
          isProcessAlive: () => true,
          getProcessStartTime: (p) => `start-${p}`,
        },
      });
      const ownerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidB,
        instanceId: 'r11-2-owner-B',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => h.getNow(),
      });

      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      let notifyEnteredTransport!: () => void;
      const enteredTransport = new Promise<void>((r) => {
        notifyEnteredTransport = r;
      });
      let resumePausedTransport!: () => void;
      const holdTransport = new Promise<void>((r) => {
        resumePausedTransport = r;
      });
      let pausedOnce = false;
      let ownerAtCompletion: string | undefined;

      h.mockState.onBeforeOrderCashDispatch = async (trId) => {
        if (trId === 'VTTC0011U' && !pausedOnce) {
          pausedOnce = true;
          notifyEnteredTransport();
          await holdTransport;
          ownerAtCompletion = ownerB.inspect(h.kis.accountFingerprint())?.instanceId;
        }
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        const fp = h.kis.accountFingerprint();
        assert.equal(ownerB.inspect(fp)?.inflightOrderCount, 0);

        // 손절 보호매도 트리거 -> beforeSend 통과 후 transport 직전 보류 상태 진입!
        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '66000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 66_000,
          bid1: 65_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });
        wsSock.pushPriceTick('005930', 66_000, 120, '101501', TRADE_DAY_YMD);

        await enteredTransport;
        // 1) beforeSend 반환 직후 · transport 완료 전: 디스크 inflight_order_count === 1 확인!
        const duringDispatch = ownerB.inspect(fp);
        assert.equal(duringDispatch?.instanceId, 'r11-2-owner-A');
        assert.equal(
          duringDispatch?.inflightOrderCount,
          1,
          'beforeSend 반환 후 transport 송신 중에는 디스크 inflight_order_count가 1이어야 한다',
        );

        // 2) 프로세스 A가 31초(> TTL 30초) 동안 OS 중단된 상황 시뮬레이션 -> B의 acquire()는 반드시 409로 거절되어야 한다!
        h.advanceTime(31_000);
        assert.throws(
          () => ownerB.acquire(fp),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
          'inflight_order_count > 0이고 소유 PID가 살아 있는 동안에는 TTL 31초 경과 후에도 B의 acquire가 거절되어야 한다',
        );
        assert.equal(ownerB.inspect(fp)?.instanceId, 'r11-2-owner-A');

        // 3) A 재개(SIGCONT) -> 송신 완료 시점에도 디스크 소유자는 A 자신이고, finally 완료 후 inflight_order_count === 0 복원!
        resumePausedTransport();
        await new Promise((r) => setTimeout(r, 60));
        await h.autopilot.flushQueue();

        assert.equal(ownerAtCompletion, 'r11-2-owner-A', 'A 송신 완료 시점에도 디스크 소유자는 A여야 한다');
        const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
        assert.equal(sells.length, 1);
        assert.equal(sells[0]?.body.ORD_QTY, '10');

        const afterDispatch = ownerB.inspect(fp);
        assert.equal(afterDispatch?.instanceId, 'r11-2-owner-A');
        assert.equal(
          afterDispatch?.inflightOrderCount,
          0,
          'transport 종료 finally 이후 디스크 inflight_order_count는 0으로 복원되어야 한다',
        );

        // 4) 이후 유휴 상태(inflight_order_count === 0 && preserve_until_exit === 0)에서 31초 경과 시 B가 정상 회수!
        h.advanceTime(31_000);
        const recB = ownerB.acquire(fp);
        assert.equal(recB.instanceId, 'r11-2-owner-B');
        assert.equal(recB.inflightOrderCount, 0);
      } finally {
        resumePausedTransport();
        ownerB.close();
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 2: inflight_order_count === 1 상태이더라도 소유 PID 실제 사망(SIGKILL) 또는 시작시각 불일치 시 B 즉시 회수!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-2-dead-pid-with-inflight');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const fp = createHash('sha256').update('r11-2-dead-inflight-fp').digest('hex');
      const pidA = process.pid + 94_011;
      const pidB = process.pid + 94_012;
      let aliveA = true;
      let startA = 'start-a-v1';
      const nowMs = INTRADAY_MS;

      const managerA = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidA,
        instanceId: 'r11-2-dead-A',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: (p) => (p === pidA ? aliveA : true),
        getProcessStartTime: (p) => (p === pidA ? startA : 'start-b'),
        now: () => nowMs,
      });
      const managerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: pidB,
        instanceId: 'r11-2-reclaim-B',
        heartbeatIntervalMs: 10_000,
        isProcessAlive: (p) => (p === pidA ? aliveA : true),
        getProcessStartTime: (p) => (p === pidA ? startA : 'start-b'),
        now: () => nowMs,
      });

      try {
        managerA.acquire(fp);
        const inflightRec = managerA.beginInflightOrderDispatch(fp, 'r11-2-dead-A');
        assert.equal(inflightRec.inflightOrderCount, 1);
        assert.throws(
          () => managerB.acquire(fp),
          (err: unknown) => err instanceof AccountLeaseConflictError && err.status === 409,
        );

        // 2-a) 프로세스 시작시각 불일치(PID 재사용) 시 즉시 회수 가능
        startA = 'start-a-reused-v2';
        const reclaimedOnReuse = managerB.acquire(fp);
        assert.equal(reclaimedOnReuse.instanceId, 'r11-2-reclaim-B');
        assert.equal(reclaimedOnReuse.inflightOrderCount, 0);
        managerB.release(fp);

        // 2-b) 다시 A가 inflightOrderCount = 1인 채 PID 사망(SIGKILL) 시 B 즉시 회수 가능
        startA = 'start-a-v1';
        const managerA2 = new AccountLeaseManager(dbPath, {
          leaseDir,
          pid: pidA,
          instanceId: 'r11-2-dead-A2',
          heartbeatIntervalMs: 10_000,
          isProcessAlive: (p) => (p === pidA ? aliveA : true),
          getProcessStartTime: (p) => (p === pidA ? startA : 'start-b'),
          now: () => nowMs,
        });
        try {
          managerA2.acquire(fp);
          assert.equal(managerA2.beginInflightOrderDispatch(fp, 'r11-2-dead-A2').inflightOrderCount, 1);
          aliveA = false;
          const reclaimedOnDeath = managerB.acquire(fp);
          assert.equal(reclaimedOnDeath.instanceId, 'r11-2-reclaim-B');
          assert.equal(reclaimedOnDeath.inflightOrderCount, 0);
        } finally {
          managerA2.close();
        }
      } finally {
        managerA.close();
        managerB.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('61. [R11-3 / Major 3 r10-supervisor] 별도 SQLite 연결이 BEGIN IMMEDIATE 쓰기 잠금을 보유 중일 때 10ms 타이머 + runSupervisorTick 및 refreshHeartbeats 실행 시 이벤트 루프 지연 200ms 미만(5초 블로킹 0건) 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r11-3-supervisor-nonblocking-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    mkdirSync(leaseDir, { recursive: true });
    prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '70000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    let leaseLockDb = null as DatabaseSync | null;
    let lockHeld = false;
    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);

      const wsSock = h.sockets.at(-1)!;
      wsSock.emit('open');
      wsSock.acknowledgeAll(['005930'], 'mock-hts');
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();

      // 별도 SQLite 연결이 account-leases.sqlite에 BEGIN IMMEDIATE 쓰기 잠금을 보유!
      leaseLockDb = new DatabaseSync(h.store.accountLease.leaseDbPath);
      leaseLockDb.exec('PRAGMA busy_timeout = 0;');
      leaseLockDb.exec('BEGIN IMMEDIATE;');
      lockHeld = true;

      const t0 = performance.now();
      let timerFiredDelayMs = Infinity;
      const timerPromise = new Promise<void>((resolveTimer) => {
        setTimeout(() => {
          timerFiredDelayMs = performance.now() - t0;
          resolveTimer();
        }, 10);
      });

      const supStart = performance.now();
      await h.autopilot.runSupervisorTick();
      h.store.accountLease.refreshHeartbeats();
      const supElapsedMs = performance.now() - supStart;
      await timerPromise;
      t.diagnostic(
        `r11-supervisor-timing: timerFiredDelayMs=${timerFiredDelayMs.toFixed(2)}ms, supElapsedMs=${supElapsedMs.toFixed(2)}ms`,
      );

      assert.ok(
        timerFiredDelayMs < 200,
        `10ms 타이머 지연(${timerFiredDelayMs.toFixed(1)}ms)이 200ms 미만이어야 한다(5초 busy_timeout 블로킹 금지)`,
      );
      assert.ok(
        supElapsedMs < 200,
        `runSupervisorTick + refreshHeartbeats 총 소요(${supElapsedMs.toFixed(1)}ms)도 200ms 미만이어야 한다`,
      );
      assert.equal(h.autopilot.snapshot().armed, true, '쓰기 잠금 중 읽기 전용 소유권 확인으로 무장 상태가 유지되어야 한다');
    } finally {
      if (leaseLockDb && lockHeld) {
        try {
          leaseLockDb.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
      }
      leaseLockDb?.close();
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R12 최종 완봉 3건 격리 회귀 테스트 (62 ~ 64)
// ============================================================================

test('62. [R12-1 / Blocker 1 cross-feed] 기동 REST 80000원·누적 200(손절 77500) 확정 후 뒤늦은 WS 틱 77000원·누적 150 수신 시 원장 80000원·거래량 200 유지 및 매도 0건 차단 + 이후 WS 77000원·누적 210 수신 시 정상 10주 매도 1건 발주 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r12-1-cross-feed-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '80000',
      },
    ];
    // 기동 REST 시세: 동일 거래일 80,000원 · 누적 거래량 200 (추적손절 유효 손절선 = 77,500원, lastConfirmedVolume = 200)
    h.mockState.priceByCode['005930'] = {
      price: '80000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      volume: '200',
    };

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);

      const wsSock = h.sockets.at(-1)!;
      wsSock.emit('open');
      wsSock.acknowledgeAll(['005930'], 'mock-hts');
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();
      assert.equal(h.autopilot.snapshot().wsMode, 'live_ws');

      const posAfterStartup = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterStartup?.currentPrice, 80_000);
      assert.equal(posAfterStartup?.highestPrice, 80_000);
      assert.equal(posAfterStartup?.effectiveStopPrice, 77_500);
      assert.equal(posAfterStartup?.lastConfirmedVolume, 200);
      assert.equal(posAfterStartup?.lastWsVolume, undefined);

      // 1) 뒤늦게 도착한 WS 틱: 77,000원(< 손절선 77,500원) · 누적 거래량 150(< 기동 REST 누적량 200)!
      h.advanceTime(1_000);
      h.mockState.priceByCode['005930'] = {
        price: '77000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '200',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      wsSock.pushPriceTick('005930', 77_000, 150, '101501', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();

      const posAfterStaleWs = h.store.autopilotPosition(account, '005930');
      assert.equal(
        posAfterStaleWs?.currentPrice,
        80_000,
        'cross-feed: 기동 REST 확인 누적 거래량(200)보다 작은 뒤늦은 WS 틱(vol=150)으로 원장 가격이 77,000원으로 낮아지면 안 된다',
      );
      assert.equal(posAfterStaleWs?.highestPrice, 80_000);
      assert.equal(posAfterStaleWs?.lastConfirmedVolume, 200);
      assert.equal(
        h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
        0,
        'cross-feed: 과거 WS 틱(vol=150 < 200)에 의해 VTTC0011U 보호매도가 오발주되면 안 된다',
      );

      // 2) 대조군: 이후 최신 WS 틱 77,000원 · 누적 거래량 210(>= 200) 수신 -> 정상 10주 보호매도 1건 발주!
      h.advanceTime(1_000);
      h.mockState.priceByCode['005930'] = {
        price: '77000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '210',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      wsSock.pushPriceTick('005930', 77_000, 210, '101502', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 80));
      await h.autopilot.flushQueue();

      const posAfterFreshWs = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterFreshWs?.currentPrice, 77_000);
      assert.equal(posAfterFreshWs?.lastConfirmedVolume, 210);
      const sells = h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U');
      assert.equal(
        sells.length,
        1,
        '대조군: 누적 거래량이 210(>= 200)으로 전진한 최신 하락 WS 틱에서는 10주 보호매도 1건이 정상 발주되어야 한다',
      );
      assert.equal(sells[0]?.body.PDNO, '005930');
      assert.equal(sells[0]?.body.ORD_QTY, '10');
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('63. [R12-2 / Major 2 r11-begin-busy] 주문 예약 후 beforeSend(beginInflightOrderDispatch) 직전 Lease DB BEGIN IMMEDIATE 잠금 시 짧은 대기(<<500ms) 확정 미전송(notSent=true, status=rejected !== unknown) · transport 0건 · phase !== halted 유지 및 transport 후 네트워크 오류 unknown 대조군 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r12-2-begin-busy-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 1 (r11-begin-busy): 주문 예약 후 beforeSend 직전 Lease DB BEGIN IMMEDIATE 잠금 경합
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-1-begin-busy-not-sent');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      const { account } = prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      let leaseLockDb = null as DatabaseSync | null;
      let lockHeld = false;
      let beginElapsedMs = Infinity;
      let caughtBusyError: unknown = null;

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();
        assert.equal(h.autopilot.snapshot().phase, 'protective_only');

        leaseLockDb = new DatabaseSync(h.store.accountLease.leaseDbPath);
        leaseLockDb.exec('PRAGMA busy_timeout = 0;');

        const origBegin = h.store.accountLease.beginInflightOrderDispatch.bind(h.store.accountLease);
        h.store.accountLease.beginInflightOrderDispatch = ((
          ...args: Parameters<typeof origBegin>
        ) => {
          // 정확히 주문 예약 완료 후 · beforeSend 내부 beginInflightOrderDispatch 진입 직전에 별도 연결이 쓰기 잠금 획득!
          if (!lockHeld && leaseLockDb) {
            leaseLockDb.exec('BEGIN IMMEDIATE;');
            lockHeld = true;
          }
          const tStart = performance.now();
          try {
            return origBegin(...args);
          } catch (err) {
            caughtBusyError = err;
            throw err;
          } finally {
            beginElapsedMs = performance.now() - tStart;
          }
        }) as typeof h.store.accountLease.beginInflightOrderDispatch;

        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '66000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 66_000,
          bid1: 65_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });

        const totalT0 = performance.now();
        wsSock.pushPriceTick('005930', 66_000, 120, '101501', TRADE_DAY_YMD);
        await h.autopilot.flushQueue();
        const totalElapsedMs = performance.now() - totalT0;

        t.diagnostic(
          `r12-begin-busy-timing: beginElapsedMs=${beginElapsedMs.toFixed(2)}ms, totalElapsedMs=${totalElapsedMs.toFixed(2)}ms`,
        );

        assert.equal(lockHeld, true);
        assert.ok(
          caughtBusyError instanceof AccountLeaseBusyError && caughtBusyError.notSent === true,
          'beginInflightOrderDispatch가 SQLITE_BUSY로 실패할 때 명시적 확정 미전송 AccountLeaseBusyError(notSent=true)를 던져야 한다',
        );
        assert.ok(
          beginElapsedMs < 300 && totalElapsedMs < 500,
          `5초 이벤트 루프 정지 없이 짧은 busy_timeout 내에 종결되어야 한다(실측 begin=${beginElapsedMs.toFixed(1)}ms, total=${totalElapsedMs.toFixed(1)}ms)`,
        );
        assert.equal(
          h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
          0,
          'beginInflightOrderDispatch 잠금 실패 시 브로커 transport 호출은 0건이어야 한다',
        );

        const allOrders = h.store.paperOrdersAll();
        assert.equal(allOrders.length, 1);
        const orderRow = allOrders[0]!;
        assert.notEqual(
          orderRow.status,
          'unknown',
          'transport 호출 전 잠금 실패 주문은 절대 unknown으로 남으면 안 된다',
        );
        assert.equal(orderRow.status, 'rejected');
        assert.equal(orderRow.notSent, true);
        assert.equal(orderRow.quotaRefunded, true);

        const snapAfterBusy = h.autopilot.snapshot();
        assert.notEqual(
          snapAfterBusy.phase,
          'halted',
          '확정 미전송 잠금 실패로 Autopilot 세션이 phase=halted로 오정지되면 안 된다',
        );
        assert.equal(snapAfterBusy.phase, 'protective_only');
        assert.equal(snapAfterBusy.armed, true);
        assert.equal(snapAfterBusy.haltReason, null);
        assert.equal(
          h.store.autopilotDailyAttemptCount(account, TRADE_DAY_ISO, 'protective_exit'),
          0,
          '미전송 종결 시 일일 보호청산 시도 할당량과 예약 클레임이 환급·정리되어야 한다',
        );
      } finally {
        if (leaseLockDb && lockHeld) {
          try {
            leaseLockDb.exec('ROLLBACK;');
          } catch {
            /* ignore */
          }
          lockHeld = false;
        }
        leaseLockDb?.close();
        await h.closeAll();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 2 (대조군): beginInflightOrderDispatch 통과 이후 실제 transport 네트워크 예외 발생 시
    //                   기존대로 status === 'unknown' 및 Autopilot phase === 'halted' 유지!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-2-after-transport-unknown');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      prepareArmedSessionDbForRestart({
        dbPath,
        leaseDir,
        optInProtectiveResume: true,
        managedHoldings: [
          { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
        ],
      });

      const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
      h.mockState.positions = [
        {
          pdno: '005930',
          prdt_name: '삼성전자',
          hldg_qty: '10',
          ord_psbl_qty: '10',
          pchs_avg_pric: '70000',
          prpr: '70000',
        },
      ];
      h.mockState.priceByCode['005930'] = {
        price: '70000',
        lower: '49000',
        upper: '91000',
        tick: '100',
      };

      let observedInflightInTransport = -1;
      h.mockState.onBeforeOrderCashDispatch = async (trId) => {
        if (trId === 'VTTC0011U') {
          observedInflightInTransport =
            h.store.accountLease.inspect(h.kis.accountFingerprint())?.inflightOrderCount ?? -1;
          throw new TypeError('simulated transport network drop after dispatch');
        }
      };

      try {
        const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
        await h.autopilot.flushQueue();
        assert.equal(evalRes.resumed, true);

        const wsSock = h.sockets.at(-1)!;
        wsSock.emit('open');
        wsSock.acknowledgeAll(['005930'], 'mock-hts');
        await new Promise((r) => setTimeout(r, 30));
        await h.autopilot.flushQueue();

        h.advanceTime(1_000);
        h.mockState.priceByCode['005930'] = {
          price: '66000',
          lower: '49000',
          upper: '91000',
          tick: '100',
        };
        h.mockState.orderbookByCode['005930'] = makeOrderbook({
          code: '005930',
          ask1: 66_000,
          bid1: 65_900,
          tick: 100,
          observedAt: new Date(h.getNow()).toISOString(),
        });

        wsSock.pushPriceTick('005930', 66_000, 120, '101501', TRADE_DAY_YMD);
        await h.autopilot.flushQueue();

        assert.equal(observedInflightInTransport, 1);
        const allOrders = h.store.paperOrdersAll();
        assert.equal(allOrders.length, 1);
        assert.equal(
          allOrders[0]?.status,
          'unknown',
          '대조군: beginInflightOrderDispatch 통과 후 실제 transport 송신 중 발생한 예외는 기존대로 unknown으로 보존되어야 한다',
        );
        assert.notEqual(allOrders[0]?.notSent, true);
        assert.equal(h.autopilot.snapshot().phase, 'halted');
        assert.equal(h.autopilot.snapshot().haltReason, 'unknown_order');
        assert.equal(
          h.store.accountLease.inspect(h.kis.accountFingerprint())?.inflightOrderCount ?? 0,
          0,
        );
      } finally {
        await h.closeAll();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('64. [R12-3 / Major 3 end-busy] 영구 핸들 없는 일시 주문 송신 직후 Lease DB BEGIN IMMEDIATE 잠금으로 endInflightOrderDispatch·release 모두 실패해도 백그라운드 타이머가 유지되어 잠금 해제 후 inflight_order_count=0 차감·유휴 일시 행 삭제 및 경쟁 acquire 성공 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r12-3-end-busy-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    mkdirSync(leaseDir, { recursive: true });

    const pidA = process.pid + 95_001;
    const pidB = process.pid + 95_002;
    const h = createOpsHarness({
      dbPath,
      leaseDir,
      initialNowMs: INTRADAY_MS,
      leaseOptions: {
        pid: pidA,
        instanceId: 'r12-3-transient-A',
        heartbeatIntervalMs: 80,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
      },
    });
    const ownerB = new AccountLeaseManager(dbPath, {
      leaseDir,
      pid: pidB,
      instanceId: 'r12-3-contender-B',
      heartbeatIntervalMs: 80,
      isProcessAlive: () => true,
      getProcessStartTime: (p) => `start-${p}`,
      now: () => h.getNow(),
    });

    h.mockState.priceByCode['005930'] = {
      price: '70000',
      lower: '49000',
      upper: '91000',
      tick: '100',
    };

    let leaseLockDb = null as DatabaseSync | null;
    let lockHeld = false;

    try {
      const fp = h.kis.accountFingerprint();
      // 영구 핸들이 전혀 없는 상태 확인
      assert.equal(ownerB.inspect(fp), null);

      leaseLockDb = new DatabaseSync(h.store.accountLease.leaseDbPath);
      leaseLockDb.exec('PRAGMA busy_timeout = 0;');

      let lockedAfterTransportSend = false;
      h.mockState.onBeforeOrderCashDispatch = async (trId) => {
        if (trId === 'VTTC0012U' && !lockedAfterTransportSend && leaseLockDb) {
          // transport 송신 중 inflight_order_count === 1이 기록된 직후, endInflightOrderDispatch 및 release DELETE가 실행되기 전에 쓰기 잠금 획득!
          const cur = ownerB.inspect(fp);
          assert.equal(cur?.instanceId, 'r12-3-transient-A');
          assert.equal(cur?.inflightOrderCount, 1);
          leaseLockDb.exec('BEGIN IMMEDIATE;');
          lockHeld = true;
          lockedAfterTransportSend = true;
        }
      };

      const submitStart = performance.now();
      const submitted = await h.broker.submit({
        requestId: randomUUID(),
        code: '005930',
        side: 'buy',
        qty: 1,
        price: 70_000,
      });
      const submitElapsedMs = performance.now() - submitStart;
      t.diagnostic(`r12-end-busy-submit-elapsed=${submitElapsedMs.toFixed(2)}ms`);

      // 1) endInflightOrderDispatch 및 release DELETE가 모두 SQLITE_BUSY로 실패했음에도 주문 자체는 정상 accepted이며 5초 블로킹이 없어야 한다!
      assert.equal(lockedAfterTransportSend, true);
      assert.equal(submitted.status, 'accepted');
      assert.ok(
        submitElapsedMs < 400,
        `endInflightOrderDispatch·release 잠금 경합 시에도 5초 블로킹 없이 반환되어야 한다(${submitElapsedMs.toFixed(1)}ms)`,
      );

      // 2) 잠금이 유지되는 동안에는 디스크에 아직 inflight_order_count === 1이 남아 있어 B의 acquire는 거절됨
      const whileLocked = ownerB.inspect(fp);
      assert.equal(whileLocked?.instanceId, 'r12-3-transient-A');
      assert.equal(whileLocked?.inflightOrderCount, 1);

      // 3) 쓰기 잠금 해제 -> 수동 refreshHeartbeats() 호출 없이도 살아 있는 백그라운드 타이머가 스스로 차감(1->0) 및 유휴 일시 행 DELETE를 완결해야 한다!
      leaseLockDb.exec('ROLLBACK;');
      lockHeld = false;

      const waitCleanupStart = performance.now();
      while (ownerB.inspect(fp) !== null && performance.now() - waitCleanupStart < 600) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const cleanupElapsedMs = performance.now() - waitCleanupStart;
      t.diagnostic(`r12-end-busy-cleanup-elapsed=${cleanupElapsedMs.toFixed(2)}ms`);

      assert.equal(
        ownerB.inspect(fp),
        null,
        '잠금 해제 후 백그라운드 타이머에 의해 inflight_order_count가 0으로 차감되고 유휴 일시 Lease 행이 조건부 DELETE로 완전 정리되어야 한다',
      );

      // 4) 경쟁 인스턴스 B의 acquire()가 즉시 성공해야 한다!
      const acquiredByB = ownerB.acquire(fp);
      assert.equal(acquiredByB.instanceId, 'r12-3-contender-B');
      assert.equal(acquiredByB.inflightOrderCount, 0);
    } finally {
      if (leaseLockDb && lockHeld) {
        try {
          leaseLockDb.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
      }
      leaseLockDb?.close();
      ownerB.close();
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// R13 초미니 3건 마감 격리 회귀 테스트 (65 ~ 67)
// ============================================================================

test('65. [R13-1 / Blocker 1 same-price-volume] WS 77000·vol=120 -> 서비스 REST 동일가 77000·vol=200(첫 주문 사전 오류 미전송) -> 과거 REST 82000·vol=150 기각 -> 최신 REST 78500·vol=230 수신 시 누적량 200 보존·고가 80000/손절선 77500 유지(82000 오염 0)·매도 0건 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r13-1-same-price-vol-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    const { account } = prepareArmedSessionDbForRestart({
      dbPath,
      leaseDir,
      optInProtectiveResume: true,
      managedHoldings: [
        { code: '005930', name: '삼성전자', qty: 10, avgPrice: 70_000, stopPrice: 67_500 },
      ],
    });

    const h = createOpsHarness({ dbPath, leaseDir, initialNowMs: INTRADAY_MS });
    h.mockState.positions = [
      {
        pdno: '005930',
        prdt_name: '삼성전자',
        hldg_qty: '10',
        ord_psbl_qty: '10',
        pchs_avg_pric: '70000',
        prpr: '80000',
      },
    ];
    h.mockState.priceByCode['005930'] = {
      price: '80000',
      lower: '49000',
      upper: '91000',
      tick: '100',
      volume: '100',
    };

    try {
      const evalRes = await evaluateStartupProtectiveResume(h.autopilot);
      await h.autopilot.flushQueue();
      assert.equal(evalRes.resumed, true);

      const wsSock = h.sockets.at(-1)!;
      wsSock.emit('open');
      wsSock.acknowledgeAll(['005930'], 'mock-hts');
      await new Promise((r) => setTimeout(r, 30));
      await h.autopilot.flushQueue();

      const posAt80k = h.store.autopilotPosition(account, '005930');
      assert.equal(posAt80k?.highestPrice, 80_000);
      assert.equal(posAt80k?.effectiveStopPrice, 77_500);
      assert.equal(posAt80k?.lastConfirmedVolume, 100);

      // 1) WS 77,000원 · vol=120 손절 신호 -> 서비스 REST는 동일 가격 77,000원 · 더 큰 vol=200 반환!
      //    PaperBroker 사전 일별체결 조회 일시 실패(failDailyOrders=true)로 첫 매도가 전송 전 사전 오류로 미전송 종결되게 유도한다.
      h.advanceTime(1_000);
      h.mockState.failDailyOrders = true;
      h.mockState.priceByCode['005930'] = {
        price: '77000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '200',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 77_000,
        bid1: 76_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      wsSock.pushPriceTick('005930', 77_000, 120, '101501', TRADE_DAY_YMD);
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();
      h.mockState.failDailyOrders = false;

      assert.equal(
        h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
        0,
        '첫 매도 시도는 사전 대조 오류로 미전송 종결되어야 한다',
      );
      const posAfterSamePriceRest = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterSamePriceRest?.currentPrice, 77_000);
      assert.equal(posAfterSamePriceRest?.highestPrice, 80_000);
      assert.equal(posAfterSamePriceRest?.effectiveStopPrice, 77_500);
      assert.equal(
        posAfterSamePriceRest?.lastConfirmedVolume,
        200,
        '동일 가격(77,000 === 77,000) REST 응답이더라도 증가한 누적 거래량(120 -> 200)은 원장에 상향 기록되어야 한다',
      );

      // 2) WS 단절 후 방어 폴링에서 과거 REST 시세(82,000원 · vol=150 < 200) 도착 -> 기각되어 고가 80,000원/손절선 77,500원 유지!
      wsSock.close();
      assert.equal(h.autopilot.snapshot().wsMode, 'defense_only_rest');

      h.advanceTime(7_000);
      h.mockState.priceByCode['005930'] = {
        price: '82000',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '150',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 82_000,
        bid1: 81_900,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      await h.autopilot.runDefensePollOnce();
      await h.autopilot.flushQueue();

      const posAfterStale82k = h.store.autopilotPosition(account, '005930');
      assert.equal(
        posAfterStale82k?.highestPrice,
        80_000,
        '과거 REST(82,000원 · vol=150 < 200)가 고가를 82,000원으로 오염시키면 안 된다',
      );
      assert.equal(
        posAfterStale82k?.effectiveStopPrice,
        77_500,
        '유효 손절선은 77,500원으로 유지되어야 한다(79,500원으로 오상향 금지)',
      );
      assert.equal(posAfterStale82k?.lastConfirmedVolume, 200);

      // 3) 이어서 최신 REST 시세(78,500원 · vol=230 >= 200, 78,500 > 77,500!) 수신 -> 손절선 위이므로 오발주 매도 0건!
      h.advanceTime(7_000);
      h.mockState.priceByCode['005930'] = {
        price: '78500',
        lower: '49000',
        upper: '91000',
        tick: '100',
        volume: '230',
      };
      h.mockState.orderbookByCode['005930'] = makeOrderbook({
        code: '005930',
        ask1: 78_500,
        bid1: 78_400,
        tick: 100,
        observedAt: new Date(h.getNow()).toISOString(),
      });
      await h.autopilot.runDefensePollOnce();
      await new Promise((r) => setTimeout(r, 60));
      await h.autopilot.flushQueue();

      const posAfterFresh78k5 = h.store.autopilotPosition(account, '005930');
      assert.equal(posAfterFresh78k5?.currentPrice, 78_500);
      assert.equal(posAfterFresh78k5?.highestPrice, 80_000);
      assert.equal(posAfterFresh78k5?.effectiveStopPrice, 77_500);
      assert.equal(posAfterFresh78k5?.lastConfirmedVolume, 230);
      assert.equal(
        h.mockState.submittedOrders.filter((o) => o.trId === 'VTTC0011U').length,
        0,
        '손절선(77,500원) 상회 가격(78,500원)에서는 보호매도가 0건이어야 한다',
      );
    } finally {
      await h.closeAll();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('66. [R13-2 / Major 2 close-busy-pending] 별도 프로세스 ~300ms 쓰기 잠금 및 초장기 잠금 중 송신 완료 -> end -> 일시 release -> 정상 close() 호출 시 pending 조기 폐기 없이 잠금 해제 후 inflight_order_count=0·행 삭제·경쟁 acquire 성공 검증', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r13-2-close-busy-'));
  try {
    // ------------------------------------------------------------------------
    // 케이스 A: 별도 프로세스가 ~300ms 동안 BEGIN IMMEDIATE 쓰기 잠금을 보유 중일 때
    //          end -> 일시 release -> 정상 close() 호출 -> 기본 5000ms busy_timeout 내에 즉시 정리 완결!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-a-300ms-child-lock');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      mkdirSync(leaseDir, { recursive: true });
      const fp = createHash('sha256').update('r13-2-case-a-fp').digest('hex');

      const managerA = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 96_001,
        instanceId: 'r13-2-close-A',
        heartbeatIntervalMs: 80,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => INTRADAY_MS,
      });
      const managerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 96_002,
        instanceId: 'r13-2-contender-B',
        heartbeatIntervalMs: 80,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => INTRADAY_MS,
      });

      try {
        const guard = managerA.acquireTransient(fp);
        assert.equal(managerA.beginInflightOrderDispatch(fp, guard.record.instanceId).inflightOrderCount, 1);

        // 별도 자식 프로세스가 leaseDbPath에 BEGIN IMMEDIATE 잠금을 ~300ms 보유 후 해제!
        const holderScript = `
          const { DatabaseSync } = require('node:sqlite');
          const db = new DatabaseSync(process.argv[1]);
          db.exec('PRAGMA busy_timeout = 5000;');
          db.exec('BEGIN IMMEDIATE;');
          process.stdout.write('LOCKED\\n');
          setTimeout(() => {
            try { db.exec('ROLLBACK;'); } catch {}
            db.close();
            process.exit(0);
          }, 300);
        `;
        const child = spawn(process.execPath, ['-e', holderScript, managerA.leaseDbPath], {
          stdio: ['ignore', 'pipe', 'inherit'],
        });
        await new Promise<void>((resolveLocked, rejectLocked) => {
          let buf = '';
          child.stdout.on('data', (chunk) => {
            buf += String(chunk);
            if (buf.includes('LOCKED')) resolveLocked();
          });
          child.once('error', rejectLocked);
          child.once('exit', (code) => {
            if (!buf.includes('LOCKED')) rejectLocked(new Error(`lock helper exited early: ${code}`));
          });
        });

        // 잠금 보유 중 송신 완료 -> endInflightOrderDispatch(25ms 타임아웃 실패) -> 일시 release(25ms 타임아웃 실패) -> 정상 close()!
        managerA.endInflightOrderDispatch(fp, guard.record.instanceId);
        guard.release();
        assert.equal(managerB.inspect(fp)?.inflightOrderCount, 1);

        const closeT0 = performance.now();
        managerA.close();
        const closeElapsedMs = performance.now() - closeT0;
        t.diagnostic(`r13-close-300ms-lock-elapsed=${closeElapsedMs.toFixed(2)}ms`);

        await new Promise<void>((r) => child.once('exit', () => r()));

        assert.equal(
          managerB.inspect(fp),
          null,
          '~300ms 쓰기 잠금은 정상 close()의 기본 busy_timeout(5000ms) 내에 대기·통과하여 차감 및 유휴 행 삭제가 즉시 완결되어야 한다',
        );
        const acquiredB = managerB.acquire(fp);
        assert.equal(acquiredB.instanceId, 'r13-2-contender-B');
        assert.equal(acquiredB.inflightOrderCount, 0);
      } finally {
        managerA.close();
        managerB.close();
      }
    }

    // ------------------------------------------------------------------------
    // 케이스 B: close() 시점 정리 트랜잭션조차 잠금으로 실패하더라도 pending 항목을 clear()하지 않고
    //          .unref() 재시도 타이머와 DB 핸들을 유지하여 후속 잠금 해제 직후 차감·삭제·DB 닫기 완결!
    // ------------------------------------------------------------------------
    {
      const caseDir = join(root, 'case-b-deferred-after-close');
      mkdirSync(caseDir, { recursive: true });
      const dbPath = join(caseDir, 'workspace.sqlite');
      const leaseDir = join(caseDir, 'leases');
      mkdirSync(leaseDir, { recursive: true });
      const fp = createHash('sha256').update('r13-2-case-b-fp').digest('hex');

      const managerA = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 96_011,
        instanceId: 'r13-2-deferred-A',
        heartbeatIntervalMs: 60,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => INTRADAY_MS,
      });
      const managerB = new AccountLeaseManager(dbPath, {
        leaseDir,
        pid: process.pid + 96_012,
        instanceId: 'r13-2-deferred-B',
        heartbeatIntervalMs: 60,
        isProcessAlive: () => true,
        getProcessStartTime: (p) => `start-${p}`,
        now: () => INTRADAY_MS,
      });

      let lockDb = null as DatabaseSync | null;
      let locked = false;
      try {
        const guard = managerA.acquireTransient(fp);
        assert.equal(managerA.beginInflightOrderDispatch(fp, guard.record.instanceId).inflightOrderCount, 1);

        // 동일 스레드 lockDb가 BEGIN IMMEDIATE를 잡고 있어 close()도 즉시 실패하도록 busy_timeout=10 설정 후 호출
        const internalDb = (managerA as unknown as { db: DatabaseSync }).db;
        internalDb.exec('PRAGMA busy_timeout = 10;');

        lockDb = new DatabaseSync(managerA.leaseDbPath);
        lockDb.exec('PRAGMA busy_timeout = 0;');
        lockDb.exec('BEGIN IMMEDIATE;');
        locked = true;

        managerA.endInflightOrderDispatch(fp, guard.record.instanceId);
        guard.release();
        managerA.close();

        // close() 당시 잠금으로 실패했으므로 아직 디스크에는 행이 남아 있으나, pending은 폐기되지 않고 살아 있어야 한다!
        assert.equal(managerB.inspect(fp)?.inflightOrderCount, 1);

        lockDb.exec('ROLLBACK;');
        locked = false;

        const waitStart = performance.now();
        while (managerB.inspect(fp) !== null && performance.now() - waitStart < 600) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(
          managerB.inspect(fp),
          null,
          'close() 실패 후에도 pending과 재시도 타이머가 유지되어 잠금 해제 직후 차감·행 삭제가 완료되어야 한다',
        );
        assert.equal(
          (managerA as unknown as { db: DatabaseSync | null }).db,
          null,
          '모든 pending 커밋이 완료된 직후 DB 핸들도 자동으로 닫혀야 한다',
        );
        const recB = managerB.acquire(fp);
        assert.equal(recB.instanceId, 'r13-2-deferred-B');
      } finally {
        if (lockDb && locked) {
          try {
            lockDb.exec('ROLLBACK;');
          } catch {
            /* ignore */
          }
        }
        lockDb?.close();
        managerA.close();
        managerB.close();
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('67. [R13-3 / Minor 3 cleanup-rollback-atomicity] 합성 SQLite BEFORE DELETE 트리거로 첫 cleanup의 DELETE 실패·롤백 유도 시 메모리 pendingInflightDecrements 보존 및 트리거 제거 후 차감·행 삭제·경쟁 acquire 성공 검증', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gon-r13-3-rollback-atomicity-'));
  try {
    const dbPath = join(root, 'workspace.sqlite');
    const leaseDir = join(root, 'leases');
    mkdirSync(leaseDir, { recursive: true });
    const fp = createHash('sha256').update('r13-3-trigger-rollback-fp').digest('hex');

    const managerA = new AccountLeaseManager(dbPath, {
      leaseDir,
      pid: process.pid + 97_001,
      instanceId: 'r13-3-owner-A',
      heartbeatIntervalMs: 5_000,
      isProcessAlive: () => true,
      getProcessStartTime: (p) => `start-${p}`,
      now: () => INTRADAY_MS,
    });
    const managerB = new AccountLeaseManager(dbPath, {
      leaseDir,
      pid: process.pid + 97_002,
      instanceId: 'r13-3-contender-B',
      heartbeatIntervalMs: 5_000,
      isProcessAlive: () => true,
      getProcessStartTime: (p) => `start-${p}`,
      now: () => INTRADAY_MS,
    });

    let auxDb = null as DatabaseSync | null;
    let locked = false;
    try {
      const guard = managerA.acquireTransient(fp);
      assert.equal(managerA.beginInflightOrderDispatch(fp, guard.record.instanceId).inflightOrderCount, 1);

      // 1) 일시 쓰기 잠금으로 endInflightOrderDispatch 및 release가 pending에 적재되게 함
      auxDb = new DatabaseSync(managerA.leaseDbPath);
      auxDb.exec('PRAGMA busy_timeout = 5000;');
      auxDb.exec('BEGIN IMMEDIATE;');
      locked = true;

      managerA.endInflightOrderDispatch(fp, guard.record.instanceId);
      guard.release();

      auxDb.exec('ROLLBACK;');
      locked = false;

      // 2) 합성 BEFORE DELETE 트리거 설치 -> 첫 cleanup에서 UPDATE(1->0) 실행 직후 DELETE가 ABORT되어 전체 트랜잭션 ROLLBACK!
      auxDb.exec(`
        CREATE TRIGGER fail_lease_delete_once
        BEFORE DELETE ON account_leases
        BEGIN
          SELECT RAISE(ABORT, 'synthetic_before_delete_failure');
        END;
      `);

      managerA.refreshHeartbeats();

      // 트랜잭션이 롤백되었으므로 디스크 inflightOrderCount는 여전히 1이고, 메모리 pendingInflightDecrements도 선삭제 없이 1로 보존되어야 한다!
      const afterRolledBackCleanup = managerB.inspect(fp);
      assert.equal(afterRolledBackCleanup?.instanceId, 'r13-3-owner-A');
      assert.equal(afterRolledBackCleanup?.inflightOrderCount, 1);
      const pendingDecMap = (
        managerA as unknown as { pendingInflightDecrements: Map<string, number> }
      ).pendingInflightDecrements;
      assert.equal(
        pendingDecMap.get(fp),
        1,
        'cleanup 트랜잭션이 ROLLBACK되면 COMMIT 전이므로 pendingInflightDecrements 항목이 절대 선삭제되면 안 된다',
      );

      // 3) 트리거 제거 후 후속 재시도 실행 -> 보존된 pendingInflightDecrements로 차감(1->0) 및 유휴 행 DELETE 완결!
      auxDb.exec('DROP TRIGGER fail_lease_delete_once;');
      managerA.refreshHeartbeats();

      assert.equal(pendingDecMap.has(fp), false);
      assert.equal(
        managerB.inspect(fp),
        null,
        '트리거 제거 후 재시도에서 inflight_order_count === 0 차감과 유휴 일시 행 삭제가 완료되어야 한다',
      );
      const acquiredByB = managerB.acquire(fp);
      assert.equal(acquiredByB.instanceId, 'r13-3-contender-B');
      assert.equal(acquiredByB.inflightOrderCount, 0);
    } finally {
      if (auxDb && locked) {
        try {
          auxDb.exec('ROLLBACK;');
        } catch {
          /* ignore */
        }
      }
      if (auxDb) {
        try {
          auxDb.exec('DROP TRIGGER IF EXISTS fail_lease_delete_once;');
        } catch {
          /* ignore */
        }
        auxDb.close();
      }
      managerA.close();
      managerB.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
