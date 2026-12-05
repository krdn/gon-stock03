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
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
    ): Promise<{ status: number; body: T }> => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: baseUrl,
          'X-Workbench': 'local',
        },
        body: JSON.stringify(payload),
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
      server.close();
      await once(server, 'close');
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
  '2. onRiskUpdated가 동기 throw하거나 비동기 Promise.reject하더라도 저장 커밋과 HTTP 200 응답을 유지하고 unhandledRejection 0건 및 마스킹 경고를 남긴다',
  async (t) => {
    const h = createHttpRiskHarness({ t });
    const srv = await h.startServer();
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const warnLines: string[] = [];
    t.mock.method(console, 'warn', (...args: unknown[]) => {
      warnLines.push(args.map((a) => String(a)).join(' '));
    });

    try {
      // (1) 동기 throw + 민감 시크릿 카나리아 포함 오류
      srv.server.autopilot.onRiskUpdated = () => {
        throw new Error(
          `sync reclamp failure appSecret=${SECRET_CANARIES.appSecret} cano=${SECRET_CANARIES.cano} hts=${SECRET_CANARIES.htsId}`,
        );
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
      assert.equal(syncWarnObj.level, 'warn');
      assert.equal(syncWarnObj.event, 'risk_updated_hook_isolated');
      assert.equal(syncWarnObj.path, '/api/risk');
      assert.equal(typeof syncWarnObj.revision, 'number');
      const sensitiveTokens = [
        SECRET_CANARIES.appKey,
        SECRET_CANARIES.appSecret,
        SECRET_CANARIES.cano,
        SECRET_CANARIES.htsId,
        SECRET_CANARIES.approvalKey,
      ];
      for (const secret of sensitiveTokens) {
        assert.equal(
          warnLines[0].includes(secret),
          false,
          `경고 로그에 민감 시크릿 원문(${secret})이 노출되면 안 된다`,
        );
      }

      // (2) 비동기 Promise.reject + 민감 토큰 포함 오류 (thenable 반환 스텁)
      const asyncStub: () => unknown = () =>
        Promise.reject(
          new Error(
            `async reclamp reject approval_key=${SECRET_CANARIES.approvalKey} app_key=${SECRET_CANARIES.appKey}`,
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

      // await 완료 후 HTTP 200이 반환되므로 응답 즉시 경고 로그 2건째가 확정 기록되어야 한다.
      assert.equal(warnLines.length, 2);
      const asyncWarnObj = JSON.parse(warnLines[1]) as Record<string, unknown>;
      assert.equal(asyncWarnObj.event, 'risk_updated_hook_isolated');
      assert.equal(asyncWarnObj.path, '/api/risk');
      assert.ok(Number(asyncWarnObj.revision) > Number(syncWarnObj.revision));
      for (const secret of sensitiveTokens) {
        assert.equal(
          warnLines[1].includes(secret),
          false,
          `비동기 경고 로그에 민감 시크릿 원문(${secret})이 노출되면 안 된다`,
        );
      }

      // 매크로태스크 플러시 후에도 unhandledRejection 0건 확정 검증
      await new Promise<void>((resolveTick) => setImmediate(resolveTick));
      await new Promise<void>((resolveTimer) => setTimeout(resolveTimer, 20));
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
  '4. 동시 POST /api/risk 요청에서 저장소 revision 및 observedRiskRevision이 중복·역전 없이 엄격 단조 증가하고 지연 비동기 콜백이 최신 위험 설정을 역행시키지 않는다',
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
    try {
      // (4-a) 실제 onRiskUpdated() 경로에서 8건 동시 POST /api/risk 단조 증가 및 최종 커밋 일치 검증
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

      // (4-b) 선행 요청의 비동기 onRiskUpdated가 지연(45ms)되고 후속 요청이 빠를 때(2ms) 역전·겹침 원천 차단 검증
      const asyncLifecycle: string[] = [];
      let activeHookCount = 0;
      let maxConcurrentHooks = 0;
      let downstreamAppliedMaxOrder = 0;
      let callIndex = 0;
      const delaysMs = [45, 8, 1];

      const delayedAsyncHook: () => unknown = async () => {
        const myIdx = callIndex++;
        const snapshotAtStart = h.store.read().risk.maxOrder;
        activeHookCount += 1;
        maxConcurrentHooks = Math.max(maxConcurrentHooks, activeHookCount);
        asyncLifecycle.push(`start:${myIdx}:${snapshotAtStart}`);
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delaysMs[myIdx] ?? 1));
        // 지연 후 콜백이 완료될 때도 저장소의 최신 위험 설정이 다른 요청에 선행 오염되지 않았음을 검증
        assert.equal(h.store.read().risk.maxOrder, snapshotAtStart);
        downstreamAppliedMaxOrder = snapshotAtStart;
        asyncLifecycle.push(`end:${myIdx}:${snapshotAtStart}`);
        activeHookCount -= 1;
      };
      srv.server.autopilot.onRiskUpdated = delayedAsyncHook as () => void;

      const racePayloads = [180_000, 720_000, 290_000];
      const raceRes = await Promise.all(
        racePayloads.map((maxOrder) =>
          srv.postJson('/api/risk', {
            maxOrder,
            maxPosition: 3_000_000,
            dailyLoss: 200_000,
          }),
        ),
      );
      for (const r of raceRes) {
        assert.equal(r.status, 200);
      }

      assert.equal(maxConcurrentHooks, 1, '동시 POST /api/risk에서도 커밋+콜백 임계구역은 직렬 실행되어야 한다');
      for (let i = 0; i < racePayloads.length; i++) {
        assert.ok(asyncLifecycle[i * 2].startsWith(`start:${i}:`));
        assert.ok(asyncLifecycle[i * 2 + 1].startsWith(`end:${i}:`));
      }
      assert.equal(
        downstreamAppliedMaxOrder,
        h.store.read().risk.maxOrder,
        '지연된 이전 콜백이 최종 위험 한도를 역행 덮어쓰면 안 된다',
      );
    } finally {
      await srv.closeServer();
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
      rawB
        .prepare(
          `INSERT INTO RESEARCH_CANDIDATES
             (ID, RUN_ID, GENOME_ID, ARTIFACT_HASH, ELIGIBLE, RECOMMENDED_STAGE, EVIDENCE_JSON, CREATED_AT)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'cand-upper-b',
          'run-upper-b',
          studioGenome.id,
          'f'.repeat(64),
          1,
          'arena',
          JSON.stringify({ datasetSha: '1'.repeat(64) }),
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
      assembled.close();
      await once(assembled, 'close');
      inlineStore.close();
    }

    // (6-b) 격리 임시 디렉터리에서 실제 server/index.ts 자식 프로세스 기동 → POST /api/risk → GET /api/state → SIGTERM 정상 종료
    const dir = mkdtempSync(join(tmpdir(), 'phase1b-3b-index-entry-'));
    const dataDir = join(dir, 'data');
    const stockDbPath = join(dataDir, 'workspace.sqlite');
    const child = spawn(process.execPath, ['--import', 'tsx', join(REPO_ROOT, 'server', 'index.ts')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        STOCK_PORT: '0',
        STOCK_DATA_DIR: dataDir,
        STOCK_DB: stockDbPath,
        STOCK_BACKUP_DIR: join(dir, 'backups'),
        STOCK_ACCOUNT_LEASE_DIR: join(dir, 'leases'),
        STOCK_MORNING_REPORT: '0',
        KIS_APP_KEY: '',
        KIS_APP_SECRET: '',
        KIS_CANO: '',
        KIS_ACNT_PRDT_CD: '',
        KIS_HTS_ID: '',
        KIS_WS_APPROVAL_KEY: '',
        GON_STOCK_ALERT_WEBHOOK_URL: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const boundPort = await new Promise<number>((resolvePort, rejectPort) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        const timer = setTimeout(() => {
          rejectPort(new Error(`server/index.ts 기동 타임아웃: stdout=${stdoutBuf} stderr=${stderrBuf}`));
        }, 10_000);
        timer.unref?.();

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const m = stdoutBuf.match(/GON Stock local server:\s*http:\/\/127\.0\.0\.1:(\d+)/);
          if (m) {
            clearTimeout(timer);
            resolvePort(Number(m[1]));
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          rejectPort(
            new Error(
              `server/index.ts 조기 종료(code=${String(code)}, signal=${String(signal)}): stderr=${stderrBuf}`,
            ),
          );
        });
      });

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

      const exitPromise = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
      child.kill('SIGTERM');
      const [exitCode] = await exitPromise;
      assert.equal(exitCode, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
