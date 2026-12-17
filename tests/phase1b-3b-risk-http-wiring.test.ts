/**
 * Phase 1B-3B 회귀 테스트 (`Refs #345`):
 * 1. `POST /api/risk` 저장 커밋 후 `autopilot.onRiskUpdated()` 1회 호출 및 검증·저장 실패·전용 실행 시 0회 호출
 * 2. `onRiskUpdated()` 동기 `throw` 및 비동기 `Promise.reject` 예외 격리(커밋 보존·HTTP 200·`unhandledRejection` 0건·민감정보 마스킹 구조화 경고)
 * 3. 비무장(`armed=false`) 상태에서 `POST /api/risk` → 실제 `onRiskUpdated()` 경로 KIS/모의 주문 전송 0건
 * 4. 동시 `POST /api/risk` 요청에서 저장소 `revision`·`observedRiskRevision` 엄격 단조 증가 및 지연 비동기 콜백 비역행
 * 5. 대문자 컬럼 스키마(`RESEARCH_GENOMES` / `GENOME_ID` / `STAGE` / `FAMILY` / `GENOME_JSON` 및 조인 컬럼) SQLite HTTP 조회 회귀
 * 6. 실제 서버 엔트리(`server/index.ts` → `makeServer`) 조립 경로의 `onRiskUpdated` 배선 검증
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { stateSnapshotSchema, storageErrorMessage } from '../shared/contracts.ts';
import { isKrxTradingDay } from '../shared/krx-calendar.ts';
import type { StoredBar } from '../shared/market-data.ts';
import type { Risk } from '../shared/model.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import { fromLegacyStrategy } from '../shared/quant/genome.ts';
import { buildAutopilotSignalBook } from '../server/autopilot/signal-book.ts';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import type { PaperApproval } from '../server/paper.ts';
import { assertPaperKisWsEndpoint, type SocketFactory } from '../server/realtime.ts';
import { ResearchStore } from '../server/research/research-store.ts';
import { Store } from '../server/store.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const TEST_DAY = '2026-12-03';
const TEST_DAY_COMPACT = '20261203';
const TEST_NOW_MS = Date.parse('2026-12-03T10:15:00+09:00');

const SECRET_CANARIES = {
  appKey: 'CANARY_3B_KIS_APP_KEY_9911',
  appSecret: 'CANARY_3B_KIS_APP_SECRET_8822',
  cano: '87654321',
  product: '01',
  htsId: 'CANARY_3B_HTS_USER_7733',
  approvalKey: 'CANARY_3B_WS_APPROVAL_6644',
} as const;

class FakeAutopilotSocket extends EventEmitter {
  sent: string[] = [];

  send(raw: string): void {
    this.sent.push(raw);
  }

  pong(_raw: string): void {
    // 모의 소켓 pong 응답 생략
  }

  terminate(): void {
    this.emit('close');
  }
}

const mockedDateTimers = new WeakSet<TestContext['mock']['timers']>();

function syncTestClock(t: TestContext, nowMs: number): void {
  if (!mockedDateTimers.has(t.mock.timers)) {
    t.mock.timers.enable({ apis: ['Date'], now: nowMs });
    mockedDateTimers.add(t.mock.timers);
  } else {
    t.mock.timers.setTime(nowMs);
  }
}

function buildConfirmedBars(code: string, endDayCompact: string, count = 75): StoredBar[] {
  const bars: StoredBar[] = [];
  const endDate = new Date(
    `${endDayCompact.slice(0, 4)}-${endDayCompact.slice(4, 6)}-${endDayCompact.slice(6)}T00:00:00Z`,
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

  for (let i = 0; i < dates.length; i++) {
    const isLast = i === dates.length - 1;
    const base = 60_000 + i * 120 + (isLast ? 1_800 : 0);
    const close = Math.round(base / 100) * 100;
    const open = close - 200;
    const high = isLast ? close + 100 : close + 200;
    const low = open - 200;
    const volume = isLast ? 2_500_000 : 800_000 + (i % 5) * 20_000;
    bars.push({
      code,
      date: dates[i],
      open,
      high,
      low,
      close,
      volume,
      adjustment: 'raw',
      source: 'kis-rest',
      collectedAt: '2026-11-15T10:00:00.000Z',
    });
  }
  return bars;
}

function seedMasterAndBars(
  store: Store,
  symbols: ReadonlyArray<{ code: string; name: string; sector?: string }>,
  beforeDayCompact = TEST_DAY_COMPACT,
): void {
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
        ...symbols
          .filter((s) => s.code !== '069500')
          .map((s, idx) => ({
            code: s.code,
            isin: `KR7${s.code}${String(idx).padStart(3, '0')}`.slice(0, 12),
            name: s.name,
            exchange: 'KOSPI' as const,
            kind: 'stock' as const,
            group: 'ST',
            ...(s.sector ? { sector: s.sector } : {}),
            tradingHalted: false,
            liquidation: false,
          })),
      ],
    },
  ]);

  for (const sym of symbols) {
    const bars = buildConfirmedBars(sym.code, beforeDayCompact, 75);
    store.saveMorningScanSymbol(sym.code, bars.at(-1)!.date, 'cal-hash-v1', 'passed', bars);
  }
}

interface HttpRiskHarnessOptions {
  t: TestContext;
  dbPath?: string;
  researchDbPath?: string;
  approval?: PaperApproval;
}

function createHttpRiskHarness(opts: HttpRiskHarnessOptions) {
  const nowMs = TEST_NOW_MS;
  syncTestClock(opts.t, nowMs);
  const store = new Store(opts.dbPath ?? ':memory:');
  const sockets: FakeAutopilotSocket[] = [];
  const restCalls: Array<{ pathname: string; method: string; tr: string | null }> = [];
  const orderDispatchCalls: Array<{ pathname: string; tr: string | null; body: Record<string, unknown> }> = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const pathname = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const tr = headers.get('tr_id');
    restCalls.push({ pathname, method, tr });

    if (pathname.endsWith('/order-cash') || pathname.endsWith('/order-rvsecncl')) {
      const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      orderDispatchCalls.push({ pathname, tr, body: parsedBody });
      return Response.json({ rt_cd: '0', output: { ODNO: '00001001', KRX_FWDG_ORD_ORGNO: '01234' } });
    }
    if (pathname.endsWith('/oauth2/tokenP')) {
      return Response.json({
        access_token: 'tok-phase1b-3b',
        expires_in: 86_400,
        access_token_token_expired: '2026-12-04 10:00:00',
      });
    }
    if (pathname.endsWith('/oauth2/Approval')) {
      return Response.json({ approval_key: SECRET_CANARIES.approvalKey });
    }
    if (pathname.endsWith('/inquire-balance')) {
      return Response.json({
        rt_cd: '0',
        output1: [],
        output2: [
          {
            dnca_tot_amt: '20000000',
            tot_evlu_amt: '20000000',
            prvs_rcdl_excc_amt: '20000000',
          },
        ],
      });
    }
    if (pathname.endsWith('/inquire-daily-ccld')) {
      return Response.json({ rt_cd: '0', ctx_area_fk100: '', ctx_area_nk100: '', output1: [] });
    }
    if (pathname.endsWith('/inquire-price')) {
      return Response.json({
        rt_cd: '0',
        output: {
          stck_prpr: '70000',
          stck_mxpr: '91000',
          stck_llam: '49000',
          stck_sdpr: '69500',
          aspr_unit: '100',
          acml_vol: '1500000',
          temp_stop_yn: 'N',
          sltr_yn: 'N',
        },
      });
    }
    if (pathname.endsWith('/inquire-asking-price-exp-ccn')) {
      return Response.json({
        rt_cd: '0',
        output1: {
          aspr_acpt_hour: '101500',
          askp1: '70000',
          askp_rsqn1: '50',
          bidp1: '69900',
          bidp_rsqn1: '50',
        },
        output2: { stck_prpr: '70000' },
      });
    }
    if (pathname.endsWith('/inquire-psbl-order')) {
      return Response.json({
        rt_cd: '0',
        output: { nrcvb_buy_qty: '200', ord_psbl_cash: '20000000' },
      });
    }
    return Response.json({ rt_cd: '0', output: [], output1: [], output2: [] });
  };

  const kis = new KisClient(
    {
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

  const connect = ((url: string) => {
    assertPaperKisWsEndpoint(url);
    const sock = new FakeAutopilotSocket();
    sockets.push(sock);
    return sock;
  }) as unknown as SocketFactory;

  const rtConfig = {
    approvalKey: SECRET_CANARIES.approvalKey,
    htsId: SECRET_CANARIES.htsId,
    session: {
      date: TEST_DAY,
      open: '09:00',
      close: '15:30',
      verified: true as const,
      source: 'test-fixture',
    },
  };

  const startServer = async () => {
    const server = makeServer(
      store,
      kis,
      [0],
      opts.approval,
      { config: rtConfig, connect, now: () => nowMs },
      undefined,
      undefined,
      opts.researchDbPath ? { researchDbPath: opts.researchDbPath } : undefined,
    );
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const getJson = async <T = Record<string, unknown>>(path: string): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${baseUrl}${path}`);
      return { status: res.status, body: (await res.json()) as T };
    };

    const postJson = async <T = Record<string, unknown>>(
      path: string,
      payload: unknown = {},
      options?: { signal?: AbortSignal },
    ): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-Workbench': 'local',
        },
        body: JSON.stringify(payload),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      return { status: res.status, body: (await res.json()) as T };
    };

    const postRaw = async (
      path: string,
      rawBody: string,
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-Workbench': 'local',
        },
        body: rawBody,
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    const closeServer = async (): Promise<void> => {
      await closeHttpServerWithDrain(server);
    };

    return { server, baseUrl, getJson, postJson, postRaw, closeServer };
  };

  return {
    store,
    kis,
    sockets,
    restCalls,
    orderDispatchCalls,
    nowMs,
    startServer,
    cleanup: () => {
      store.close();
    },
  };
}

function closeHttpServerWithDrain(server: ReturnType<typeof makeServer>): Promise<void> {
  return new Promise<void>((resolveClose, rejectClose) => {
    server.close((err) => {
      if (err) {
        rejectClose(err);
        return;
      }
      resolveClose();
    });
  });
}

async function withFailFastDeadline<T>(
  label: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  onTimeout?: () => void,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          onTimeout?.();
          reject(new Error(`${label}이 전용 실패 기한(${timeoutMs}ms) 내에 완료되지 않았습니다.`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

const ALLOWED_CHILD_PARENT_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'TZ',
  'SYSTEMROOT',
] as const;

function buildIsolatedEntryChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  isolatedDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_CHILD_PARENT_ENV_KEYS) {
    const val = parentEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  const dataDir = join(isolatedDir, 'data');
  env.XDG_STATE_HOME = join(isolatedDir, 'xdg-state');
  env.HOST = '127.0.0.1';
  env.STOCK_PORT = '0';
  env.STOCK_DATA_DIR = dataDir;
  env.STOCK_DB = join(dataDir, 'workspace.sqlite');
  env.STOCK_BACKUP_DIR = join(isolatedDir, 'backups');
  env.STOCK_ACCOUNT_LEASE_DIR = join(isolatedDir, 'leases');
  env.STOCK_PID_FILE = join(isolatedDir, 'server.pid');
  env.STOCK_MORNING_REPORT = '0';
  return env;
}

interface InternalRiskStateReader {
  observeCurrentRisk(): { observedRev: number; sig: string; risk: Risk };
}

test(
  '1. POST /api/risk 커밋 후에만 onRiskUpdated가 1회 호출되어 SignalBook을 재클램프하고, 입력·저장·전용실행 실패 시에는 0회 호출된다',
  async (t) => {
    const h = createHttpRiskHarness({ t });
    seedMasterAndBars(h.store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    const conn = await h.kis.balance(true);
    const initialBook = await buildAutopilotSignalBook({
      store: h.store,
      kis: h.kis,
      account: h.kis.accountFingerprint(),
      day: TEST_DAY,
      nowMs: h.nowMs,
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: conn,
    });
    h.store.saveAutopilotSignalBook(
      h.kis.accountFingerprint(),
      TEST_DAY,
      initialBook.inputsHash,
      initialBook,
      new Date(h.nowMs).toISOString(),
    );

    const srv = await h.startServer();
    try {
      let hookCalls = 0;
      let observedStoreAtHook: { risk: Risk; revision: number; latestTitle: string | undefined } | null = null;
      const realOnRiskUpdated = srv.server.autopilot.onRiskUpdated.bind(srv.server.autopilot);
      srv.server.autopilot.onRiskUpdated = () => {
        hookCalls += 1;
        const current = h.store.read();
        observedStoreAtHook = {
          risk: { ...current.risk },
          revision: current.revision,
          latestTitle: current.events[0]?.title,
        };
        realOnRiskUpdated();
      };

      const revBefore = h.store.read().revision;

      // (1) 잘못된 스키마 입력(최솟값 미만 / 미허용 필드 / 잘못된 JSON) → 400, 0회 호출
      const badMin = await srv.postJson('/api/risk', {
        maxOrder: 5_000,
        maxPosition: 1_000_000,
        dailyLoss: 100_000,
      });
      assert.equal(badMin.status, 400);
      assert.equal(hookCalls, 0);

      const badUnknownKey = await srv.postJson('/api/risk', {
        maxOrder: 500_000,
        maxPosition: 1_000_000,
        dailyLoss: 100_000,
        unexpectedField: true,
      });
      assert.equal(badUnknownKey.status, 400);
      assert.equal(hookCalls, 0);

      const badJson = await srv.postRaw('/api/risk', '{"maxOrder":500000');
      assert.equal(badJson.status, 400);
      assert.equal(hookCalls, 0);

      // (2) 저장소 커밋 실패(ERR_SQLITE_ERROR) → 500, 0회 호출, 기존 위험 한도 유지
      const riskBeforeFail = h.store.read().risk;
      const origUpdate = h.store.update.bind(h.store);
      let injectSqliteFail = true;
      h.store.update = (<T>(fn: Parameters<Store['update']>[0]): T => {
        if (injectSqliteFail) {
          injectSqliteFail = false;
          throw Object.assign(new Error('simulated sqlite write error'), { code: 'ERR_SQLITE_ERROR' });
        }
        return origUpdate(fn) as T;
      }) as Store['update'];
      try {
        const storageFailRes = await srv.postJson('/api/risk', {
          maxOrder: 350_000,
          maxPosition: 700_000,
          dailyLoss: 150_000,
        });
        assert.equal(storageFailRes.status, 500);
        assert.equal(storageFailRes.body.error, storageErrorMessage);
        assert.equal(hookCalls, 0);
        assert.deepEqual(h.store.read().risk, riskBeforeFail);
      } finally {
        h.store.update = origUpdate;
      }

      // (3) 정상 POST /api/risk → 저장 커밋 완료 직후 정확히 1회 호출 + SignalBook 즉시 재클램프 반영
      const revBeforeValid = h.store.read().revision;
      const okTight = await srv.postJson('/api/risk', {
        maxOrder: 450_000,
        maxPosition: 650_000,
        dailyLoss: 180_000,
      });
      assert.equal(okTight.status, 200);
      assert.deepEqual(okTight.body, {});
      assert.equal(hookCalls, 1);
      assert.notEqual(observedStoreAtHook, null);
      assert.deepEqual(observedStoreAtHook!.risk, {
        maxOrder: 450_000,
        maxPosition: 650_000,
        dailyLoss: 180_000,
        halted: false,
      });
      assert.equal(observedStoreAtHook!.revision, revBeforeValid + 1);
      assert.equal(observedStoreAtHook!.latestTitle, '위험 한도 변경');
      assert.ok(observedStoreAtHook!.revision > revBefore);

      // HTTP 경유 onRiskUpdated()가 당일 SignalBook 예산을 [450_000, 200_000](반도체 업종 상한 650_000)으로 재클램프했음을 확인
      const apSnapTight = await srv.getJson<{
        signalBook: { candidates: Array<{ allocatedBudget: number }> };
      }>('/api/autopilot');
      assert.equal(apSnapTight.status, 200);
      assert.deepEqual(
        apSnapTight.body.signalBook.candidates.map((c) => c.allocatedBudget),
        [450_000, 200_000],
      );
      assert.equal(srv.server.autopilot.isRiskReclampPending(), false);
    } finally {
      await srv.closeServer();
      h.cleanup();
    }

    // (4) 전용 실행(approval 주입) 시 409 반환 및 onRiskUpdated 0회 호출
    const dedicatedDir = mkdtempSync(join(tmpdir(), 'phase1b-3b-dedicated-'));
    const dedicatedDb = join(dedicatedDir, 'dedicated.sqlite');
    const bootstrapStore = new Store(dedicatedDb);
    bootstrapStore.close();

    const approval: PaperApproval = {
      date: TEST_DAY,
      requestId: randomUUID(),
      code: '005930',
      maxQty: 1,
      maxAmount: 100_000,
    };
    const dedicatedHarness = createHttpRiskHarness({ t, dbPath: dedicatedDb, approval });
    const dedicatedSrv = await dedicatedHarness.startServer();
    try {
      let dedicatedHookCalls = 0;
      dedicatedSrv.server.autopilot.onRiskUpdated = () => {
        dedicatedHookCalls += 1;
      };
      const blockedDedicated = await dedicatedSrv.postJson('/api/risk', {
        maxOrder: 400_000,
        maxPosition: 800_000,
        dailyLoss: 150_000,
      });
      assert.equal(blockedDedicated.status, 409);
      assert.equal(dedicatedHookCalls, 0);
    } finally {
      await dedicatedSrv.closeServer();
      dedicatedHarness.cleanup();
      rmSync(dedicatedDir, { recursive: true, force: true });
    }
  },
);

test(
  '2. onRiskUpdated 예외(동기 throw·thenable 예외·비동기 reject) 및 console.warn 지속 장애 시에도 커밋·HTTP 200을 유지하고 자격증명 0건 고정 스키마 경고만 남긴다',
  async (t) => {
    const h = createHttpRiskHarness({ t });
    const srv = await h.startServer();
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const warnLines: string[] = [];
    let forceLoggerThrow = false;
    let loggerThrowCount = 0;
    t.mock.method(console, 'warn', (...args: unknown[]) => {
      if (forceLoggerThrow) {
        loggerThrowCount += 1;
        throw new Error('logger adapter permanently down');
      }
      warnLines.push(args.map((a) => String(a)).join(' '));
    });

    const stderrChunks: string[] = [];
    let forceStderrThrow = false;
    t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
      if (forceStderrThrow) {
        throw new Error('stderr broken pipe');
      }
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

    // 합성 Basic / Bearer / KIS 시크릿 토큰 조립(원문 전체가 로그 어디에도 남지 않아야 함)
    const basicToken = Buffer.from('user:secret', 'utf8').toString('base64');
    const basicHeader = ['Authorization: Basic', basicToken].join(' ');
    const bearerToken = ['tok', 'test', 'secret', '1234'].join('_');
    const bearerHeader = ['Bearer', bearerToken].join(' ');
    const forbiddenSubstrings = [
      basicToken,
      basicHeader,
      bearerToken,
      bearerHeader,
      SECRET_CANARIES.appKey,
      SECRET_CANARIES.appSecret,
      SECRET_CANARIES.cano,
      SECRET_CANARIES.htsId,
      SECRET_CANARIES.approvalKey,
    ];

    try {
      // (1) 동기 TypeError throw + Basic/Bearer/KIS 시크릿 포함 메시지 + 허용 코드(SQLITE_BUSY)
      srv.server.autopilot.onRiskUpdated = () => {
        const err = new TypeError(
          `sync reclamp failure ${basicHeader} ${bearerHeader} appSecret=${SECRET_CANARIES.appSecret} cano=${SECRET_CANARIES.cano} hts=${SECRET_CANARIES.htsId}`,
        );
        Object.assign(err, { code: 'SQLITE_BUSY' });
        throw err;
      };

      const syncRes = await srv.postJson('/api/risk', {
        maxOrder: 620_000,
        maxPosition: 1_800_000,
        dailyLoss: 220_000,
      });
      assert.equal(syncRes.status, 200);
      assert.deepEqual(syncRes.body, {});
      assert.deepEqual(h.store.read().risk, {
        maxOrder: 620_000,
        maxPosition: 1_800_000,
        dailyLoss: 220_000,
        halted: false,
      });

      const stateAfterSync = await srv.getJson('/api/state');
      assert.equal(stateAfterSync.status, 200);
      const parsedSnap = stateSnapshotSchema.parse(stateAfterSync.body);
      assert.equal(parsedSnap.risk.maxOrder, 620_000);
      assert.equal(
        parsedSnap.events.some((e) => e.title === '위험관리 요청 차단'),
        false,
        '후속 훅 예외가 위험관리 요청 차단 경고 이벤트로 오인 기록되면 안 된다',
      );

      assert.equal(warnLines.length, 1);
      const syncWarnObj = JSON.parse(warnLines[0]) as Record<string, unknown>;
      assert.deepEqual(Object.keys(syncWarnObj).sort(), [
        'errorCode',
        'errorKind',
        'event',
        'failureMode',
        'level',
        'path',
        'revision',
      ]);
      assert.equal(syncWarnObj.level, 'warn');
      assert.equal(syncWarnObj.event, 'risk_updated_hook_isolated');
      assert.equal(syncWarnObj.path, '/api/risk');
      assert.equal(syncWarnObj.failureMode, 'sync_throw');
      assert.equal(syncWarnObj.errorKind, 'TypeError');
      assert.equal(syncWarnObj.errorCode, 'SQLITE_BUSY');
      assert.equal(typeof syncWarnObj.revision, 'number');

      // (2) 비허용 err.name / 비허용 err.code 및 비-Error 객체 throw 시 고정 UnknownError / NonError 귀결 검증
      srv.server.autopilot.onRiskUpdated = () => {
        const customErr = new Error(basicHeader);
        customErr.name = `CustomAuthError_${basicToken}`;
        Object.assign(customErr, { code: basicHeader });
        throw customErr;
      };
      const customNameRes = await srv.postJson('/api/risk', {
        maxOrder: 640_000,
        maxPosition: 1_850_000,
        dailyLoss: 230_000,
      });
      assert.equal(customNameRes.status, 200);
      assert.equal(warnLines.length, 2);
      const customWarnObj = JSON.parse(warnLines[1]) as Record<string, unknown>;
      assert.deepEqual(Object.keys(customWarnObj).sort(), [
        'errorKind',
        'event',
        'failureMode',
        'level',
        'path',
        'revision',
      ]);
      assert.equal(customWarnObj.errorKind, 'UnknownError');
      assert.equal('errorCode' in customWarnObj, false);

      srv.server.autopilot.onRiskUpdated = () => {
        throw { Authorization: basicHeader, code: 'SQLITE_BUSY' };
      };
      const nonErrorRes = await srv.postJson('/api/risk', {
        maxOrder: 650_000,
        maxPosition: 1_880_000,
        dailyLoss: 235_000,
      });
      assert.equal(nonErrorRes.status, 200);
      const nonErrorWarnObj = JSON.parse(warnLines[2]) as Record<string, unknown>;
      assert.equal(nonErrorWarnObj.errorKind, 'NonError');
      assert.equal('errorCode' in nonErrorWarnObj, false);

      // (3) hostile thenable(then getter throw · then call throw) 및 비동기 Promise.reject 격리 검증
      const getterThrowStub: () => unknown = () => ({
        get then(): never {
          throw new RangeError(`getter leak ${basicHeader}`);
        },
      });
      srv.server.autopilot.onRiskUpdated = getterThrowStub as () => void;
      const getterRes = await srv.postJson('/api/risk', {
        maxOrder: 660_000,
        maxPosition: 1_900_000,
        dailyLoss: 240_000,
      });
      assert.equal(getterRes.status, 200);
      const getterWarnObj = JSON.parse(warnLines[3]) as Record<string, unknown>;
      assert.equal(getterWarnObj.failureMode, 'then_getter_throw');
      assert.equal(getterWarnObj.errorKind, 'RangeError');

      const callThrowStub: () => unknown = () => ({
        then() {
          throw new SyntaxError(`call leak ${bearerHeader}`);
        },
      });
      srv.server.autopilot.onRiskUpdated = callThrowStub as () => void;
      const callRes = await srv.postJson('/api/risk', {
        maxOrder: 680_000,
        maxPosition: 1_950_000,
        dailyLoss: 250_000,
      });
      assert.equal(callRes.status, 200);
      const callWarnObj = JSON.parse(warnLines[4]) as Record<string, unknown>;
      assert.equal(callWarnObj.failureMode, 'then_call_throw');
      assert.equal(callWarnObj.errorKind, 'SyntaxError');

      const asyncStub: () => unknown = () =>
        Promise.reject(
          new Error(
            `async reclamp reject ${basicHeader} ${bearerHeader} approval_key=${SECRET_CANARIES.approvalKey} app_key=${SECRET_CANARIES.appKey}`,
          ),
        );
      srv.server.autopilot.onRiskUpdated = asyncStub as () => void;

      const asyncRes = await srv.postJson('/api/risk', {
        maxOrder: 730_000,
        maxPosition: 2_100_000,
        dailyLoss: 260_000,
      });
      assert.equal(asyncRes.status, 200);
      assert.deepEqual(asyncRes.body, {});
      assert.deepEqual(h.store.read().risk, {
        maxOrder: 730_000,
        maxPosition: 2_100_000,
        dailyLoss: 260_000,
        halted: false,
      });

      // 결정적 이벤트루프 1턴(setImmediate) 후 비동기 onRejected 경고 기록 및 unhandledRejection 0건 검증
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      assert.equal(warnLines.length, 6);
      const asyncWarnObj = JSON.parse(warnLines[5]) as Record<string, unknown>;
      assert.deepEqual(Object.keys(asyncWarnObj).sort(), [
        'errorKind',
        'event',
        'failureMode',
        'level',
        'path',
        'revision',
      ]);
      assert.equal(asyncWarnObj.event, 'risk_updated_hook_isolated');
      assert.equal(asyncWarnObj.path, '/api/risk');
      assert.equal(asyncWarnObj.failureMode, 'async_reject');
      assert.equal(asyncWarnObj.errorKind, 'Error');
      assert.ok(Number(asyncWarnObj.revision) > Number(syncWarnObj.revision));

      const combinedLogs = warnLines.join('\n');
      for (const secret of forbiddenSubstrings) {
        assert.equal(
          combinedLogs.includes(secret),
          false,
          `경고 로그에 자격증명·시크릿 문자열(${secret})이 단 1건도 포함되면 안 된다`,
        );
      }

      // (4) Minor 2 회귀: console.warn이 매 호출 throw하고 stderr까지 throw하더라도 커밋·HTTP 200·무차단 유지
      forceLoggerThrow = true;
      srv.server.autopilot.onRiskUpdated = () => {
        throw new Error(`logger down sync ${basicHeader}`);
      };
      const loggerDownSyncRes = await srv.postJson('/api/risk', {
        maxOrder: 770_000,
        maxPosition: 2_300_000,
        dailyLoss: 270_000,
      });
      assert.equal(loggerDownSyncRes.status, 200);
      assert.deepEqual(loggerDownSyncRes.body, {});
      assert.equal(h.store.read().risk.maxOrder, 770_000);
      assert.equal(loggerThrowCount, 1, 'console.warn 실패 시 fallback이 console.warn을 재호출하면 안 된다');
      assert.equal(stderrChunks.length, 1);
      for (const secret of forbiddenSubstrings) {
        assert.equal(stderrChunks[0].includes(secret), false);
      }

      forceStderrThrow = true;
      const loggerDownAsyncStub: () => unknown = () => Promise.reject(new Error(`both down ${bearerHeader}`));
      srv.server.autopilot.onRiskUpdated = loggerDownAsyncStub as () => void;
      const bothDownRes = await srv.postJson('/api/risk', {
        maxOrder: 790_000,
        maxPosition: 2_400_000,
        dailyLoss: 280_000,
      });
      assert.equal(bothDownRes.status, 200);
      assert.deepEqual(bothDownRes.body, {});
      assert.equal(h.store.read().risk.maxOrder, 790_000);
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      assert.equal(
        h.store.read().events.some((e) => e.title === '위험관리 요청 차단'),
        false,
        '로거 장애가 위험관리 요청 차단 경고 이벤트로 전파되면 안 된다',
      );
      assert.equal(unhandledRejections.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await srv.closeServer();
      h.cleanup();
    }
  },
);

test(
  '3. 비무장(armed=false) 상태에서 POST /api/risk → 실제 onRiskUpdated 경로는 KIS 주문 전송 및 외부 호출을 0건 수행한다',
  async (t) => {
    const h = createHttpRiskHarness({ t });
    seedMasterAndBars(h.store, [
      { code: '005930', name: '삼성전자', sector: '반도체' },
      { code: '000660', name: 'SK하이닉스', sector: '반도체' },
    ]);
    const conn = await h.kis.balance(true);
    const book = await buildAutopilotSignalBook({
      store: h.store,
      kis: h.kis,
      account: h.kis.accountFingerprint(),
      day: TEST_DAY,
      nowMs: h.nowMs,
      openTime: '09:00',
      policy: { ...DEFAULT_PAPER_AUTOPILOT_POLICY, executionMode: 'live_paper' },
      connection: conn,
    });
    h.store.saveAutopilotSignalBook(
      h.kis.accountFingerprint(),
      TEST_DAY,
      book.inputsHash,
      book,
      new Date(h.nowMs).toISOString(),
    );

    const srv = await h.startServer();
    try {
      assert.equal(srv.server.autopilot.isArmed(), false);
      const restCountBefore = h.restCalls.length;
      const wsCountBefore = h.sockets.length;
      assert.equal(h.orderDispatchCalls.length, 0);

      for (const nextRisk of [
        { maxOrder: 300_000, maxPosition: 900_000, dailyLoss: 120_000 },
        { maxOrder: 1_500_000, maxPosition: 4_000_000, dailyLoss: 350_000 },
        { maxOrder: 550_000, maxPosition: 1_100_000, dailyLoss: 200_000 },
      ]) {
        const res = await srv.postJson('/api/risk', nextRisk);
        assert.equal(res.status, 200);
        assert.equal(srv.server.autopilot.isArmed(), false);
      }

      assert.equal(h.orderDispatchCalls.length, 0, 'armed=false 상태에서 주문 전송은 0건이어야 한다');
      assert.equal(h.restCalls.length, restCountBefore, 'POST /api/risk는 외부 KIS REST 호출을 발생시키지 않아야 한다');
      assert.equal(h.sockets.length, wsCountBefore, 'POST /api/risk는 WS 세션을 기동하지 않아야 한다');

      const reclamped = h.store.autopilotSignalBook(h.kis.accountFingerprint(), TEST_DAY);
      assert.notEqual(reclamped, null);
      assert.deepEqual(
        reclamped!.book.candidates.map((c) => c.allocatedBudget),
        [550_000, 550_000],
      );
    } finally {
      await srv.closeServer();
      h.cleanup();
    }
  },
);

test(
  '4. 동시 POST /api/risk 요청에서 저장소 revision·observedRiskRevision이 엄격 단조 증가하고 미완료 thenable 훅도 후속 커밋·응답·종료 드레인을 블로킹하지 않는다',
  async (t) => {
    const h = createHttpRiskHarness({ t });
    seedMasterAndBars(h.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
    const conn = await h.kis.balance(true);
    const book = await buildAutopilotSignalBook({
      store: h.store,
      kis: h.kis,
      account: h.kis.accountFingerprint(),
      day: TEST_DAY,
      nowMs: h.nowMs,
      openTime: '09:00',
      policy: {
        ...DEFAULT_PAPER_AUTOPILOT_POLICY,
        maxOrderAmount: 5_000_000,
        maxPositionAmount: 5_000_000,
      },
      connection: conn,
    });
    h.store.saveAutopilotSignalBook(
      h.kis.accountFingerprint(),
      TEST_DAY,
      book.inputsHash,
      book,
      new Date(h.nowMs).toISOString(),
    );

    const srv = await h.startServer();
    let closedExplicitly = false;
    let releaseControllableGate: (() => void) | null = null;
    const NON_BLOCKING_HOOK_DEADLINE_MS = 2_000;
    try {
      // (4-a) 실제 onRiskUpdated() 동기 경로에서 8건 동시 POST /api/risk 단조 증가 및 최종 커밋 일치 검증
      const realOnRiskUpdated = srv.server.autopilot.onRiskUpdated.bind(srv.server.autopilot);
      const riskReader = srv.server.autopilot as unknown as InternalRiskStateReader;
      const observedTrace: Array<{
        storeRev: number;
        observedRiskRev: number;
        maxOrder: number;
        budgetAfterHook: number;
      }> = [];

      srv.server.autopilot.onRiskUpdated = () => {
        const currentStore = h.store.read();
        realOnRiskUpdated();
        const obs = riskReader.observeCurrentRisk();
        const savedBook = h.store.autopilotSignalBook(h.kis.accountFingerprint(), TEST_DAY);
        observedTrace.push({
          storeRev: currentStore.revision,
          observedRiskRev: obs.observedRev,
          maxOrder: currentStore.risk.maxOrder,
          budgetAfterHook: savedBook!.book.candidates[0].allocatedBudget,
        });
      };

      const startStoreRev = h.store.read().revision;
      const concurrentOrders = [200_000, 350_000, 500_000, 650_000, 800_000, 420_000, 910_000, 310_000];
      const responses = await Promise.all(
        concurrentOrders.map((maxOrder, idx) =>
          srv.postJson('/api/risk', {
            maxOrder,
            maxPosition: 4_000_000,
            dailyLoss: 150_000 + idx * 10_000,
          }),
        ),
      );
      for (const r of responses) {
        assert.equal(r.status, 200);
      }

      assert.equal(observedTrace.length, concurrentOrders.length);
      for (let i = 0; i < observedTrace.length; i++) {
        assert.equal(
          observedTrace[i].storeRev,
          startStoreRev + i + 1,
          '저장소 revision은 동시 요청에서도 정확히 1씩 엄격 단조 증가해야 한다',
        );
        if (i > 0) {
          assert.ok(
            observedTrace[i].observedRiskRev > observedTrace[i - 1].observedRiskRev,
            'autopilot observedRiskRevision은 중복·역전 없이 엄격 단조 증가해야 한다',
          );
        }
      }

      const lastCommitted = observedTrace.at(-1)!;
      assert.equal(h.store.read().revision, lastCommitted.storeRev);
      assert.equal(h.store.read().risk.maxOrder, lastCommitted.maxOrder);
      const finalBook = h.store.autopilotSignalBook(h.kis.accountFingerprint(), TEST_DAY)!;
      assert.equal(finalBook.book.candidates[0].allocatedBudget, lastCommitted.maxOrder);
      assert.equal(srv.server.autopilot.isRiskReclampPending(), false);

      // (4-b) Major 2 회귀: 제어 가능 미완료 Promise 및 영구 미완료 Promise 훅이 반환되어도
      // Promise 해제 전에 요청 #1(100_008)과 요청 #2(100_009) 모두 즉시 200 {}·revision 순증·훅 2회·close 정상 종료
      const asyncIgnoredWarnings: string[] = [];
      t.mock.method(console, 'warn', (...args: unknown[]) => {
        asyncIgnoredWarnings.push(args.map((a) => String(a)).join(' '));
      });

      let resolveControllable!: () => void;
      const controllablePromise = new Promise<void>((r) => {
        resolveControllable = r;
      });
      releaseControllableGate = resolveControllable;
      const neverSettlingPromise = new Promise<void>(() => {
        // 영구 미완료 thenable 시뮬레이션
        void 0;
      });

      let unfulfilledHookCalls = 0;
      const unfulfilledStub: () => unknown = () => {
        unfulfilledHookCalls += 1;
        return unfulfilledHookCalls === 1 ? controllablePromise : neverSettlingPromise;
      };
      srv.server.autopilot.onRiskUpdated = unfulfilledStub as () => void;

      const releaseStalledOnTimeout = () => {
        releaseControllableGate?.();
        srv.server.closeAllConnections();
      };

      const revBeforeUnfulfilled = h.store.read().revision;
      const req1 = await withFailFastDeadline(
        'POST /api/risk #1 (controllablePromise 미완료 중)',
        NON_BLOCKING_HOOK_DEADLINE_MS,
        (signal) =>
          srv.postJson(
            '/api/risk',
            {
              maxOrder: 100_008,
              maxPosition: 3_000_000,
              dailyLoss: 200_000,
            },
            { signal },
          ),
        releaseStalledOnTimeout,
      );
      assert.equal(req1.status, 200);
      assert.deepEqual(req1.body, {});
      assert.equal(h.store.read().risk.maxOrder, 100_008);
      assert.equal(h.store.read().revision, revBeforeUnfulfilled + 1);
      assert.equal(unfulfilledHookCalls, 1);

      // controllablePromise를 아직 해제하지 않은 상태에서 후속 요청 #2(100_009) 전송 → 즉시 커밋 및 200 {} 반환!
      const req2 = await withFailFastDeadline(
        'POST /api/risk #2 (neverSettlingPromise 미완료 중)',
        NON_BLOCKING_HOOK_DEADLINE_MS,
        (signal) =>
          srv.postJson(
            '/api/risk',
            {
              maxOrder: 100_009,
              maxPosition: 3_000_000,
              dailyLoss: 200_000,
            },
            { signal },
          ),
        releaseStalledOnTimeout,
      );
      assert.equal(req2.status, 200);
      assert.deepEqual(req2.body, {});
      assert.equal(h.store.read().risk.maxOrder, 100_009);
      assert.equal(h.store.read().revision, revBeforeUnfulfilled + 2);
      assert.equal(unfulfilledHookCalls, 2);

      // 선행 controllablePromise가 뒤늦게 완료되어도 최종 한도(100_009)는 절대 역행하지 않는다.
      resolveControllable();
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      assert.equal(h.store.read().risk.maxOrder, 100_009);
      assert.equal(asyncIgnoredWarnings.length, 1);
      const ignoredObj = JSON.parse(asyncIgnoredWarnings[0]) as Record<string, unknown>;
      assert.equal(ignoredObj.event, 'risk_updated_hook_async_ignored');
      assert.equal(ignoredObj.revision, revBeforeUnfulfilled + 1);

      // 영구 미완료 neverSettlingPromise가 남아 있어도 server.close(cb) 드레인이 즉시 정상 완료된다.
      await withFailFastDeadline(
        'server.close() 드레인 (영구 미완료 Promise 훅 잔존)',
        NON_BLOCKING_HOOK_DEADLINE_MS,
        () => srv.closeServer(),
        releaseStalledOnTimeout,
      );
      closedExplicitly = true;
    } finally {
      releaseControllableGate?.();
      if (!closedExplicitly) {
        try {
          await withFailFastDeadline(
            'finally server.close() 정리',
            NON_BLOCKING_HOOK_DEADLINE_MS,
            () => srv.closeServer(),
            () => {
              srv.server.closeAllConnections();
            },
          );
        } catch {
          srv.server.closeAllConnections();
        }
      }
      h.cleanup();
    }
  },
);

test(
  '5. 대문자 컬럼 스키마(RESEARCH_GENOMES / GENOME_ID / STAGE / FAMILY / GENOME_JSON 및 조인 컬럼) SQLite HTTP 조회 회귀 검증',
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'phase1b-3b-uppercase-sql-'));
    const emptySeedsDir = join(dir, 'empty-seeds');
    rmSync(emptySeedsDir, { recursive: true, force: true });

    try {
      const studioGenome = fromLegacyStrategy({
        code: '005930',
        rule: { kind: 'donchian_breakout', entryLookback: 20, exitLookback: 10, volumeMultiplier: 1 },
        origin: 'studio_uppercase_regression',
      });

      // (5-a) PR #354 R4 시나리오: 대문자 RESEARCH_GENOMES(GENOME_ID, STAGE, FAMILY, GENOME_JSON) 구버전 DDL → ResearchStore 마이그레이션 후 HTTP arm 조회
      const wsDbA = join(dir, 'ws-a.sqlite');
      const researchDbA = join(dir, 'research-a.sqlite');
      const rawA = new DatabaseSync(researchDbA);
      rawA.exec(`
        CREATE TABLE RESEARCH_GENOMES (
          GENOME_ID PRIMARY KEY,
          parent_genome_id TEXT,
          lineage_id TEXT NOT NULL,
          STAGE TEXT NOT NULL CHECK(STAGE IN ('research','arena','candidate','paper_probation')),
          FAMILY TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          GENOME_JSON TEXT NOT NULL,
          latest_metrics_json TEXT,
          ablation_json TEXT,
          guardrail_evidence_json TEXT,
          wfo_json TEXT,
          cpcv_json TEXT,
          stress_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      rawA.close();

      const rStoreA = new ResearchStore({
        researchDbPath: researchDbA,
        workspaceDbPath: wsDbA,
        seedsDir: emptySeedsDir,
      });
      rStoreA.saveGenome({ rawGenome: studioGenome });
      const runA = rStoreA.createOrReplayRun({
        idempotencyKey: 'uppercase-3b-run-a',
        requestHash: 'd'.repeat(64),
        datasetId: 'observed-daily-local',
        datasetKind: 'observed_daily_raw',
        datasetSha: 'c'.repeat(64),
        seed: 'seed-3b-a',
        mode: 'evolution',
        budgetPreset: 'quick',
        parentGenomeId: studioGenome.id,
        lineageId: 'lin-3b-a',
        config: {},
      });
      rStoreA.insertCandidate({
        id: 'cand-upper-a',
        runId: runA.run.id,
        genomeId: studioGenome.id,
        artifactHash: 'b'.repeat(64),
        eligible: true,
        recommendedStage: 'paper_probation',
        primaryReason: null,
        reasons: [],
        compatibleContractDto: null,
        evidence: { datasetSha: 'c'.repeat(64) },
        createdAt: '2026-12-02T12:00:00.000Z',
      });
      rStoreA.close();

      // 마이그레이션 후에도 컬럼명이 실제 대문자(GENOME_ID, STAGE, FAMILY, GENOME_JSON)로 보존되어 있음을 확인
      const verifyA = new DatabaseSync(researchDbA, { open: true, readOnly: true });
      const colsA = verifyA.prepare('PRAGMA table_info(RESEARCH_GENOMES)').all() as Array<{ name: string }>;
      verifyA.close();
      for (const expectedUpper of ['GENOME_ID', 'STAGE', 'FAMILY', 'GENOME_JSON']) {
        assert.equal(
          colsA.some((c) => c.name === expectedUpper),
          true,
          `테스트 전제: RESEARCH_GENOMES에 대문자 컬럼 ${expectedUpper}이 보존되어야 한다`,
        );
      }

      chmodSync(researchDbA, 0o400);
      const hA = createHttpRiskHarness({ t, dbPath: wsDbA, researchDbPath: researchDbA });
      seedMasterAndBars(hA.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
      await hA.kis.balance(true);
      const srvA = await hA.startServer();
      try {
        const armA = await srvA.postJson<{
          autopilot: {
            signalBook: {
              studioCandidatesUsed: number;
              candidates: Array<{
                code: string;
                votes: { studio: number };
                studioEvidence?: { candidateId: string; genomeId: string; artifactHash: string; datasetSha: string | null };
              }>;
            };
          };
        }>('/api/autopilot/arm', {});
        assert.equal(armA.status, 200);
        assert.equal(armA.body.autopilot.signalBook.studioCandidatesUsed, 1);
        const candA = armA.body.autopilot.signalBook.candidates.find((c) => c.code === '005930');
        assert.notEqual(candA, undefined);
        assert.equal(candA!.votes.studio, 1);
        assert.equal(candA!.studioEvidence?.candidateId, 'cand-upper-a');
        assert.equal(candA!.studioEvidence?.genomeId, studioGenome.id);
        assert.equal(candA!.studioEvidence?.artifactHash, 'b'.repeat(64));
        assert.equal(candA!.studioEvidence?.datasetSha, 'c'.repeat(64));
      } finally {
        await srvA.closeServer();
        chmodSync(researchDbA, 0o600);
        hA.cleanup();
      }

      // (5-b) 3개 조인 테이블(RESEARCH_GENOMES, RESEARCH_CANDIDATES, RESEARCH_RUNS) 전 컬럼 대문자 스키마에서도 별칭 누락 없이 정상 파싱 검증
      const wsDbB = join(dir, 'ws-b.sqlite');
      const researchDbB = join(dir, 'research-b.sqlite');
      const rawB = new DatabaseSync(researchDbB);
      rawB.exec(`
        CREATE TABLE RESEARCH_RUNS (
          ID TEXT NOT NULL PRIMARY KEY,
          DATASET_SHA TEXT
        );
        CREATE TABLE RESEARCH_GENOMES (
          GENOME_ID TEXT NOT NULL PRIMARY KEY,
          STAGE TEXT NOT NULL,
          FAMILY TEXT NOT NULL,
          GENOME_JSON TEXT NOT NULL
        );
        CREATE TABLE RESEARCH_CANDIDATES (
          ID TEXT NOT NULL PRIMARY KEY,
          RUN_ID TEXT NOT NULL,
          GENOME_ID TEXT NOT NULL,
          ARTIFACT_HASH TEXT NOT NULL,
          ELIGIBLE INTEGER NOT NULL,
          RECOMMENDED_STAGE TEXT NOT NULL,
          EVIDENCE_JSON TEXT NOT NULL,
          CREATED_AT TEXT NOT NULL
        );
      `);
      rawB
        .prepare('INSERT INTO RESEARCH_RUNS (ID, DATASET_SHA) VALUES (?, ?)')
        .run('run-upper-b', null);
      rawB
        .prepare(
          'INSERT INTO RESEARCH_GENOMES (GENOME_ID, STAGE, FAMILY, GENOME_JSON) VALUES (?, ?, ?, ?)',
        )
        .run(studioGenome.id, 'paper_probation', studioGenome.family, JSON.stringify(studioGenome));
      const insertCandB = rawB.prepare(
        `INSERT INTO RESEARCH_CANDIDATES
           (ID, RUN_ID, GENOME_ID, ARTIFACT_HASH, ELIGIBLE, RECOMMENDED_STAGE, EVIDENCE_JSON, CREATED_AT)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      // 부정 대조: genome STAGE='paper_probation'이어도 RECOMMENDED_STAGE가 'arena' 또는 'candidate'이면
      // B1 Fail-Closed 계약에 따라 페이퍼 오토파일럿 편입에서 반드시 제외되어야 한다.
      insertCandB.run(
        'cand-upper-b-blocked-arena',
        'run-upper-b',
        studioGenome.id,
        'e'.repeat(64),
        1,
        'arena',
        JSON.stringify({ datasetSha: '2'.repeat(64) }),
        '2026-12-02T13:02:00.000Z',
      );
      insertCandB.run(
        'cand-upper-b-blocked-candidate',
        'run-upper-b',
        studioGenome.id,
        'd'.repeat(64),
        1,
        'candidate',
        JSON.stringify({
          datasetSha: '3'.repeat(64),
          armingEligible: false,
          stage2RequiredForArming: true,
          backtestDataIntegrity: { passed: true },
          forwardExecutionVerification: { passed: false, source: 'none', verifiedExecutions: 0 },
        }),
        '2026-12-02T13:01:00.000Z',
      );
      // 양성 대조: 전 컬럼 대문자 스키마에서 RECOMMENDED_STAGE='paper_probation' + Stage 2 통과(armingEligible=true) 행만 정상 파싱·편입
      insertCandB.run(
        'cand-upper-b',
        'run-upper-b',
        studioGenome.id,
        'f'.repeat(64),
        1,
        'paper_probation',
        JSON.stringify({
          datasetSha: '1'.repeat(64),
          armingEligible: true,
          stage2RequiredForArming: false,
          backtestDataIntegrity: { passed: true },
          forwardExecutionVerification: {
            passed: true,
            source: 'kis_vts_broker_executions',
            verifiedExecutions: 10,
          },
        }),
        '2026-12-02T13:00:00.000Z',
      );
      rawB.close();
      chmodSync(researchDbB, 0o400);

      const hB = createHttpRiskHarness({ t, dbPath: wsDbB, researchDbPath: researchDbB });
      seedMasterAndBars(hB.store, [{ code: '005930', name: '삼성전자', sector: '반도체' }]);
      await hB.kis.balance(true);
      const srvB = await hB.startServer();
      try {
        const armB = await srvB.postJson<{
          autopilot: {
            signalBook: {
              studioCandidatesUsed: number;
              candidates: Array<{
                code: string;
                votes: { studio: number };
                studioEvidence?: { candidateId: string; genomeId: string; artifactHash: string; datasetSha: string | null };
              }>;
            };
          };
        }>('/api/autopilot/arm', {});
        assert.equal(armB.status, 200);
        assert.equal(armB.body.autopilot.signalBook.studioCandidatesUsed, 1);
        const candB = armB.body.autopilot.signalBook.candidates.find((c) => c.code === '005930');
        assert.notEqual(candB, undefined);
        assert.equal(candB!.votes.studio, 1);
        assert.equal(candB!.studioEvidence?.candidateId, 'cand-upper-b');
        assert.equal(candB!.studioEvidence?.genomeId, studioGenome.id);
        assert.equal(candB!.studioEvidence?.artifactHash, 'f'.repeat(64));
        assert.equal(candB!.studioEvidence?.datasetSha, '1'.repeat(64));
      } finally {
        await srvB.closeServer();
        chmodSync(researchDbB, 0o600);
        hB.cleanup();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  '6. 실제 운영 엔트리(server/index.ts → makeServer) 조립 경로의 autopilot.onRiskUpdated 배선 및 격리 프로세스 기동 검증',
  async (t) => {
    // (6-a) 정적 조립 확인: server/index.ts가 makeServer를 통해 동일 autopilot 인스턴스를 조립함을 검증
    const indexSrc = readFileSync(join(REPO_ROOT, 'server', 'index.ts'), 'utf8');
    assert.match(indexSrc, /import\s*\{\s*makeServer\s*\}\s*from\s*'\.\/http\.ts';/);
    assert.match(indexSrc, /const\s+server\s*=\s*makeServer\(/);

    // server/index.ts:56과 동일한 인자 시그니처로 makeServer 호출 시 server.autopilot.onRiskUpdated가 실제 배선됨을 검증
    syncTestClock(t, TEST_NOW_MS);
    const inlineStore = new Store(':memory:');
    const unconfiguredKis = new KisClient({ key: '', secret: '', account: '', product: '' }, fetch, 0);
    const assembled = makeServer(
      inlineStore,
      unconfiguredKis,
      [4303, 0],
      undefined,
      undefined,
      undefined,
      undefined,
    );
    assembled.listen(0, '127.0.0.1');
    await once(assembled, 'listening');
    try {
      let wiredHookCalled = 0;
      const orig = assembled.autopilot.onRiskUpdated.bind(assembled.autopilot);
      assembled.autopilot.onRiskUpdated = () => {
        wiredHookCalled += 1;
        orig();
      };
      const port = (assembled.address() as AddressInfo).port;
      const origin = `http://127.0.0.1:${port}`;
      const res = await fetch(`${origin}/api/risk`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          'X-Workbench': 'local',
        },
        body: JSON.stringify({ maxOrder: 480_000, maxPosition: 1_900_000, dailyLoss: 190_000 }),
      });
      assert.equal(res.status, 200);
      assert.equal(wiredHookCalled, 1);
      assert.equal(inlineStore.read().risk.maxOrder, 480_000);
    } finally {
      await closeHttpServerWithDrain(assembled);
      inlineStore.close();
    }

    // (6-b) Major 3 & Minor 1 회귀: 최소 허용 env allowlist + 격리 STOCK_PID_FILE 고정 및 외부 sentinel PID 파일 무접촉 검증
    const dir = mkdtempSync(join(tmpdir(), 'phase1b-3b-index-entry-'));
    const sentinelDir = mkdtempSync(join(tmpdir(), 'phase1b-3b-sentinel-pid-'));
    let child: ReturnType<typeof spawn> | null = null;
    try {
      const sentinelPidFile = join(sentinelDir, 'external-parent.pid');
      writeFileSync(sentinelPidFile, '424242\n', { mode: 0o600 });

      const pollutedParentEnv: NodeJS.ProcessEnv = {
        ...process.env,
        STOCK_PID_FILE: sentinelPidFile,
        KIS_APP_KEY: SECRET_CANARIES.appKey,
        KIS_APP_SECRET: SECRET_CANARIES.appSecret,
        KIS_CANO: SECRET_CANARIES.cano,
        KIS_ACNT_PRDT_CD: SECRET_CANARIES.product,
        KIS_HTS_ID: SECRET_CANARIES.htsId,
        KIS_WS_APPROVAL_KEY: SECRET_CANARIES.approvalKey,
        KIS_STRATEGY_CONTRACT: '{"conflicting":1}',
        KIS_STRATEGY_CONTRACT_FILE: join(sentinelDir, 'contract.json'),
        KIS_PAPER_APPROVAL: '{"conflicting":2}',
        KIS_PAPER_APPROVAL_FILE: join(sentinelDir, 'approval.json'),
        STOCK_EXCLUSIVE_ACCOUNT: '1',
        GON_STOCK_ALERT_WEBHOOK_URL: 'https://example.invalid/webhook',
        NODE_OPTIONS: '--invalid-flag-if-leaked',
      };
      const childEnv = buildIsolatedEntryChildEnv(pollutedParentEnv, dir);
      const expectedChildPidFile = join(dir, 'server.pid');
      assert.equal(childEnv.STOCK_PID_FILE, expectedChildPidFile);
      for (const forbiddenKey of [
        'KIS_APP_KEY',
        'KIS_APP_SECRET',
        'KIS_CANO',
        'KIS_ACNT_PRDT_CD',
        'KIS_HTS_ID',
        'KIS_WS_APPROVAL_KEY',
        'KIS_STRATEGY_CONTRACT',
        'KIS_STRATEGY_CONTRACT_FILE',
        'KIS_PAPER_APPROVAL',
        'KIS_PAPER_APPROVAL_FILE',
        'STOCK_EXCLUSIVE_ACCOUNT',
        'GON_STOCK_ALERT_WEBHOOK_URL',
        'NODE_OPTIONS',
      ]) {
        assert.equal(
          forbiddenKey in childEnv,
          false,
          `자식 프로세스 env에 부모 인증·전용실행 변수(${forbiddenKey})가 상속되면 안 된다`,
        );
      }

      const spawned = spawn(process.execPath, ['--import', 'tsx', join(REPO_ROOT, 'server', 'index.ts')], {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child = spawned;

      const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        const timer = setTimeout(() => {
          rejectPort(new Error(`server/index.ts 기동 타임아웃: stdout=${stdoutBuf} stderr=${stderrBuf}`));
        }, 10_000);
        timer.unref?.();

        spawned.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const m = stdoutBuf.match(/GON Stock local server:\s*http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolvePort(Number(m[1]));
          }
        });
        spawned.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        spawned.once('exit', (code, signal) => {
          clearTimeout(timer);
          rejectPort(
            new Error(
              `server/index.ts 조기 종료(code=${String(code)}, signal=${String(signal)}): stderr=${stderrBuf}`,
            ),
          );
        });
      });

      // 기동 중 자식 PID 파일은 임시 디렉터리 내부에 생성되고 외부 sentinel PID 파일은 원본 그대로 보존된다.
      assert.equal(existsSync(expectedChildPidFile), true);
      assert.equal(readFileSync(expectedChildPidFile, 'utf8').trim(), String(spawned.pid));
      assert.equal(existsSync(sentinelPidFile), true);
      assert.equal(readFileSync(sentinelPidFile, 'utf8'), '424242\n');

      const baseUrl = `http://127.0.0.1:${boundPort}`;
      const beforeStateRes = await fetch(`${baseUrl}/api/state`);
      assert.equal(beforeStateRes.status, 200);
      const beforeState = (await beforeStateRes.json()) as { revision: number };

      const riskRes = await fetch(`${baseUrl}/api/risk`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-Workbench': 'local',
        },
        body: JSON.stringify({ maxOrder: 520_000, maxPosition: 2_200_000, dailyLoss: 210_000 }),
      });
      assert.equal(riskRes.status, 200);
      assert.deepEqual(await riskRes.json(), {});

      const afterStateRes = await fetch(`${baseUrl}/api/state`);
      assert.equal(afterStateRes.status, 200);
      const afterState = stateSnapshotSchema.parse(await afterStateRes.json());
      assert.equal(afterState.risk.maxOrder, 520_000);
      assert.equal(afterState.risk.maxPosition, 2_200_000);
      assert.equal(afterState.risk.dailyLoss, 210_000);
      assert.equal(afterState.revision, beforeState.revision + 1);

      const exitPromise = once(spawned, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
      spawned.kill('SIGTERM');
      const [exitCode] = await exitPromise;
      assert.equal(exitCode, 0);

      // SIGTERM 종료 후 격리 PID 파일만 삭제되고 외부 sentinel PID 파일은 삭제·변경 없이 그대로 유지된다.
      assert.equal(existsSync(expectedChildPidFile), false);
      assert.equal(existsSync(sentinelPidFile), true);
      assert.equal(readFileSync(sentinelPidFile, 'utf8'), '424242\n');
    } finally {
      if (child !== null && child.exitCode === null && child.signalCode === null) {
        const killExit = once(child, 'exit');
        child.kill('SIGKILL');
        await killExit;
      }
      rmSync(dir, { recursive: true, force: true });
      rmSync(sentinelDir, { recursive: true, force: true });
    }
  },
);
