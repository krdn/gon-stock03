import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { chartSymbolResponseSchema, chartSymbolsResponseSchema } from '../shared/analyst-chart/index.ts';
import type { DailyRun, StoredBar } from '../shared/market-data.ts';
import { Store } from '../server/store.ts';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import {
  getChartSymbolPayload,
  readScopedChartFills,
  resolveConfirmedChartSeries,
} from '../server/chart-data.ts';

function makeBar(code: string, date: string, close: number, volume = 1_000_000): StoredBar {
  return {
    code,
    date,
    open: close - 200,
    high: close + 300,
    low: close - 400,
    close,
    volume,
    adjustment: 'raw',
    source: 'kis-rest',
    collectedAt: '2026-12-10T06:00:00.000Z',
  };
}

function makePassedRun(id: string, code: string, bars: StoredBar[], startedAt = '2026-12-10T06:45:00.000Z'): DailyRun {
  const from = bars[0]!.date;
  const to = bars.at(-1)!.date;
  return {
    id,
    code,
    from,
    to,
    adjustment: 'raw',
    source: 'kis-rest',
    exchange: 'KRX',
    endpoint: '/inquire-daily-itemchartprice',
    startedAt,
    captureDate: to,
    nextDate: null,
    coverageComplete: true,
    status: {
      environment: 'kis-paper',
      source: 'kis-rest',
      phase: 'ready',
      observedAt: startedAt,
      lastSuccessAt: startedAt,
      staleAfterMs: 60_000,
      complete: true,
      error: null,
      pages: 1,
    },
    quality: {
      state: 'passed',
      missingDates: [],
      unexpectedDates: [],
      candidateMissingDates: [],
      duplicates: 0,
      emptyWindows: [],
    },
  };
}

test('GET /api/chart/symbol & /symbols: Zod strict 검증, 400/405 거부, 보안 헤더, KIS I/O 0건을 보장한다', async () => {
  const store = new Store(':memory:');
  let kisCalls = 0;
  const kis = new KisClient(
    { key: 'test-key-1234', secret: 'test-secret-5678', account: '12345678', product: '01' },
    async () => {
      kisCalls++;
      throw new Error('Unexpected KIS REST call');
    },
  );
  const fixedNow = () => Date.parse('2026-12-10T10:30:00+09:00');
  const server = makeServer(store, kis, [4319], undefined, {
    now: fixedNow,
    config: {
      approvalKey: '',
      htsId: '',
      session: { date: '2026-12-10', open: '09:00', close: '15:30', verified: true },
    },
    connect: () => {
      throw new Error('Unexpected WS');
    },
  });

  const bars = [
    makeBar('005930', '20261208', 74_000),
    makeBar('005930', '20261209', 75_000),
    makeBar('005930', '20261210', 76_000),
  ];
  store.saveDaily(makePassedRun('11111111-1111-4111-8111-111111111111', '005930', bars), bars);

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const callHttp = (path: string, method = 'GET', body?: string) =>
    new Promise<{ status: number | undefined; headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: addr.port,
            path,
            method,
            headers: {
              Host: '127.0.0.1:4319',
              'Content-Type': 'application/json',
              'X-Workbench': 'local',
            },
          },
          res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', c => {
              text += c;
            });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
            res.on('error', reject);
          },
        );
        req.on('error', reject);
        req.end(body);
      },
    );

  try {
    // 1) 잘못된 쿼리 파라미터 → 400
    for (const badPath of [
      '/api/chart/symbol',
      '/api/chart/symbol?code=005930&unknown=1',
      '/api/chart/symbol?code=005930&code=000660',
      '/api/chart/symbol?code=005930&',
      '/api/chart/symbol?code=BAD',
      '/api/chart/symbol?code=005930&limit=1001',
      '/api/chart/symbol?code=005930&limit=0',
      '/api/chart/symbol?code=005930&limit=12.5',
      '/api/chart/symbols?foo=bar',
    ]) {
      const res = await callHttp(badPath);
      assert.equal(res.status, 400, `${badPath} should return 400`);
      assert.equal(res.headers['cache-control'], 'no-store');
    }

    // 2) 비-GET 메서드 → 405
    assert.equal((await callHttp('/api/chart/symbol?code=005930', 'POST', '{}')).status, 405);
    assert.equal((await callHttp('/api/chart/symbols', 'POST', '{}')).status, 405);

    // 3) 장중(10:30 KST) 조회 시 당일(20261210) 미확정 봉 배제 → 직전 확정일(20261209)까지 반환
    const okRes = await callHttp('/api/chart/symbol?code=005930&limit=250');
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['cache-control'], 'no-store');
    assert.equal(okRes.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
    const parsedSymbol = chartSymbolResponseSchema.parse(JSON.parse(okRes.body));
    assert.equal(parsedSymbol.barScope, 'prior_confirmed');
    assert.equal(parsedSymbol.includesSessionDate, false);
    assert.equal(parsedSymbol.asOfDate, '20261209');
    assert.equal(parsedSymbol.barCount, 2);

    // 4) 종목 요약 목록 조회
    const symsRes = await callHttp('/api/chart/symbols');
    assert.equal(symsRes.status, 200);
    assert.equal(symsRes.headers['cache-control'], 'no-store');
    const parsedSymbols = chartSymbolsResponseSchema.parse(JSON.parse(symsRes.body));
    assert.equal(parsedSymbols.symbols.length, 1);
    assert.equal(parsedSymbols.symbols[0]!.code, '005930');
    assert.equal(parsedSymbols.symbols[0]!.asOfDate, '20261209');

    // 5) 미수집 종목 → 합성 데이터 없이 not_collected 반환
    const missingRes = await callHttp('/api/chart/symbol?code=000660');
    assert.equal(missingRes.status, 200);
    const parsedMissing = chartSymbolResponseSchema.parse(JSON.parse(missingRes.body));
    assert.equal(parsedMissing.source, 'none');
    assert.equal(parsedMissing.reason, 'not_collected');
    assert.deepEqual(parsedMissing.bars, []);

    assert.equal(kisCalls, 0);
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    store.close();
  }
});

test('일봉 기준일 정책(장후 당일 확정봉), 동일 날짜 OHLCV 충돌 Fail-Closed, unadjustedSplitWarning을 검증한다', () => {
  const store = new Store(':memory:');
  try {
    // 1) 장후(16:00 KST) 당일 확정봉 포함 확인
    const bars = [
      makeBar('005930', '20261209', 75_000),
      makeBar('005930', '20261210', 76_200),
    ];
    store.saveDaily(makePassedRun('22222222-2222-4222-8222-222222222222', '005930', bars), bars);

    const postClose = resolveConfirmedChartSeries(store, '005930', {
      nowMs: Date.parse('2026-12-10T16:00:00+09:00'),
    });
    assert.equal(postClose.barScope, 'confirmed_latest');
    assert.equal(postClose.includesSessionDate, true);
    assert.equal(postClose.asOfDate, '20261210');

    // signalBookAligned: 장후 확정봉 1일 선행 시 정렬(true) 인정
    const alignedPayload = getChartSymbolPayload({
      store,
      code: '005930',
      limit: 250,
      activeAccount: { configured: false, mode: 'paper', accountFingerprint: null },
      nowMs: Date.parse('2026-12-10T16:00:00+09:00'),
      signalBook: {
        day: '2026-12-10',
        inputsHash: 'a'.repeat(64),
        generatedAt: '2026-12-10T00:00:00.000Z',
        midSession: false,
        cautiousMacro: false,
        studioCandidatesUsed: 0,
        subscribedCodes: ['005930'],
        warnings: [],
        candidates: [
          {
            code: '005930',
            name: '삼성전자',
            kind: 'stock',
            heldQty: 0,
            asOfDate: '20261209',
            lastClose: 75_000,
            entryTriggerPrice: 76_000,
            breakoutOnly: false,
            stopPrice: 72_000,
            takeProfitPrice: 82_000,
            chandelierStop: null,
            atrValue: 1_000,
            relativeVolume: 1.2,
            votes: { trend: 1, squeeze: 0, meanReversion: 0, breakout: 1, studio: 0, totalScore: 2 },
            studioEvidence: null,
            vetoed: false,
            vetoReasons: [],
            allocatedBudget: 1_000_000,
            exposureRoom: 1_000_000,
            subscribed: true,
            sources: ['morning'],
            reasons: [],
          },
        ],
      },
    });
    assert.equal(alignedPayload.signalBookAligned, true);

    // 2) 복수 연도 경과 raw 데이터 → unadjustedSplitWarning === true
    const crossYearBars = [
      makeBar('069500', '20251230', 35_000),
      makeBar('069500', '20260105', 36_000),
    ];
    store.saveDaily(
      makePassedRun('33333333-3333-4333-8333-333333333333', '069500', crossYearBars),
      crossYearBars,
    );
    const crossYearPayload = getChartSymbolPayload({
      store,
      code: '069500',
      limit: 250,
      activeAccount: { configured: false, mode: 'paper', accountFingerprint: null },
      nowMs: Date.parse('2026-12-10T10:30:00+09:00'),
    });
    assert.equal(crossYearPayload.unadjustedSplitWarning, true);

    // 3) 동일 날짜 상이 OHLCV 충돌 → 다른 정상 저장원 없으면 Fail-Closed (conflict + bars: [])
    const conflictingBars: StoredBar[] = [
      makeBar('000660', '20261208', 180_000),
      makeBar('000660', '2026-12-08', 195_000),
    ];
    const conflictRun = makePassedRun(
      '44444444-4444-4444-8444-444444444444',
      '000660',
      [makeBar('000660', '20261208', 180_000)],
    );
    store.saveDaily(conflictRun, conflictingBars);

    const conflictPayload = getChartSymbolPayload({
      store,
      code: '000660',
      limit: 250,
      activeAccount: { configured: false, mode: 'paper', accountFingerprint: null },
      nowMs: Date.parse('2026-12-10T10:30:00+09:00'),
    });
    assert.equal(conflictPayload.source, 'none');
    assert.equal(conflictPayload.barScope, 'none');
    assert.equal(conflictPayload.reason, 'conflict');
    assert.deepEqual(conflictPayload.bars, []);

    // 4) Minor-4: 충돌 난 저장원과 정상 저장원이 공존하면 충돌 저장원을 건너뛰고 정상 저장원 사용(SignalBook 정합)
    const validAltBars = [
      makeBar('000660', '20261208', 182_000),
      makeBar('000660', '20261209', 184_000),
    ];
    store.saveDaily(
      makePassedRun('44444444-4444-4444-8444-444444444445', '000660', validAltBars, '2026-12-10T07:00:00.000Z'),
      validAltBars,
    );
    const recoveredPayload = getChartSymbolPayload({
      store,
      code: '000660',
      limit: 250,
      activeAccount: { configured: false, mode: 'paper', accountFingerprint: null },
      nowMs: Date.parse('2026-12-10T10:30:00+09:00'),
    });
    assert.equal(recoveredPayload.source, 'daily_run');
    assert.equal(recoveredPayload.reason, undefined);
    assert.equal(recoveredPayload.barCount, 2);
    assert.equal(recoveredPayload.asOfDate, '20261209');
  } finally {
    store.close();
  }
});

test('체결 마커(fills): 미연결 Fail-Closed, store.brokerExecutions(fp) 무인자 금지, 델타 단가, 민감 키/카나리 부재 부정 단언을 검증한다', () => {
  const store = new Store(':memory:');
  try {
    const fpA = 'fp_canary_account_A_11111111';
    const fpB = 'fp_canary_account_B_22222222';

    // 부분체결 누적 시뮬레이션: 1차 2주 @ 70,000 (누적 140,000), 2차 +3주 @ 75,000 (누적 5주, 365,000)
    // → 2차 체결 델타 단가는 derived_avg_price(73,000)가 아니라 225,000 / 3 = 75,000이어야 함!
    store.reconcileBrokerExecutionInTx({
      accountFingerprint: fpA,
      observedAt: '2026-12-09T00:05:00.000Z',
      local: {
        requestId: 'REQ_CANARY_SECRET_1',
        code: '005930',
        side: 'buy',
        qty: 5,
        price: 77_777,
        createdAt: '2026-12-09T00:01:00.000Z',
        tradeDate: '20261209',
        status: 'partial',
        brokerId: 'BRK_CANARY_8899',
        organization: 'ORG_CANARY_5544',
        filled: 2,
        remaining: 3,
        message: '부분체결',
        signalSource: 'autopilot',
        strategy: { id: 'donchian_breakout', revision: 1, event: 'entry', signal: 'buy' },
      },
      row: {
        brokerId: 'BRK_CANARY_8899',
        originalBrokerId: 'ORIG_BRK_CANARY_7766',
        organization: 'ORG_CANARY_5544',
        date: '20261209',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 77_777,
        filled: 2,
        remaining: 3,
        cancelled: false,
        fillAmount: 140_000,
      },
    });

    store.reconcileBrokerExecutionInTx({
      accountFingerprint: fpA,
      observedAt: '2026-12-09T00:15:00.000Z',
      local: {
        requestId: 'REQ_CANARY_SECRET_1',
        code: '005930',
        side: 'buy',
        qty: 5,
        price: 77_777,
        createdAt: '2026-12-09T00:01:00.000Z',
        tradeDate: '20261209',
        status: 'filled',
        brokerId: 'BRK_CANARY_8899',
        organization: 'ORG_CANARY_5544',
        filled: 5,
        remaining: 0,
        message: '완전체결',
        signalSource: 'autopilot',
        strategy: { id: 'donchian_breakout', revision: 1, event: 'entry', signal: 'buy' },
      },
      row: {
        brokerId: 'BRK_CANARY_8899',
        originalBrokerId: 'ORIG_BRK_CANARY_7766',
        organization: 'ORG_CANARY_5544',
        date: '20261209',
        code: '005930',
        name: '삼성전자',
        side: 'buy',
        qty: 5,
        price: 77_777,
        filled: 5,
        remaining: 0,
        cancelled: false,
        fillAmount: 365_000,
      },
    });

    // 다른 계좌 fpB의 체결은 fpA 조회 시 절대 노출되지 않아야 함
    store.reconcileBrokerExecutionInTx({
      accountFingerprint: fpB,
      observedAt: '2026-12-09T01:00:00.000Z',
      row: {
        brokerId: 'OTHER_BRK_999',
        organization: 'OTHER_ORG',
        date: '20261209',
        code: '005930',
        name: '삼성전자',
        side: 'sell',
        qty: 1,
        price: 99_999,
        filled: 1,
        remaining: 0,
        cancelled: false,
        fillAmount: 99_999,
      },
    });

    const spyCalls: Array<{ argCount: number; arg: unknown }> = [];
    const origBrokerExecutions = store.brokerExecutions.bind(store);
    (store as unknown as { brokerExecutions: (...args: unknown[]) => ReturnType<Store['brokerExecutions']> }).brokerExecutions =
      (...args: unknown[]) => {
        spyCalls.push({ argCount: args.length, arg: args[0] });
        const rows = origBrokerExecutions(args[0] as string | undefined);
        // deltaFilledQty <= 0 행 필터링 검증용 합성 행 추가
        if (args[0] === fpA) {
          return [
            ...rows,
            {
              ...rows[0]!,
              id: 99999,
              deltaFilledQty: 0,
              deltaFilledAmtWon: 0,
            },
          ];
        }
        return rows;
      };

    // 1) 미연결 / 비모의 / accountFingerprint 부재 시 brokerExecutions 호출 0회 + fills: []
    assert.deepEqual(
      readScopedChartFills(store, '005930', { configured: false, mode: 'paper', accountFingerprint: fpA }),
      [],
    );
    assert.deepEqual(
      readScopedChartFills(store, '005930', { configured: true, mode: 'demo', accountFingerprint: fpA }),
      [],
    );
    assert.deepEqual(
      readScopedChartFills(store, '005930', { configured: true, mode: 'paper', accountFingerprint: null }),
      [],
    );
    assert.deepEqual(
      readScopedChartFills(store, '005930', { configured: true, mode: 'paper', accountFingerprint: 'unconfigured' }),
      [],
    );
    assert.equal(spyCalls.length, 0, '미연결·비모의·지문 부재 시 brokerExecutions를 호출하면 안 됨');

    // 2) 활성 계좌 fpA 조회 시 반드시 인자 1개(fpA)로 호출, delta 단가·7필드 화이트리스트·카나리 부재 검증
    const bars = [makeBar('005930', '20261209', 75_000)];
    store.saveDaily(makePassedRun('55555555-5555-4555-8555-555555555555', '005930', bars), bars);
    const payload = getChartSymbolPayload({
      store,
      code: '005930',
      limit: 250,
      activeAccount: { configured: true, mode: 'paper', accountFingerprint: fpA },
      nowMs: Date.parse('2026-12-10T10:30:00+09:00'),
    });

    assert.equal(spyCalls.length, 1);
    assert.equal(spyCalls[0]!.argCount, 1);
    assert.equal(spyCalls[0]!.arg, fpA);

    assert.equal(payload.fills.length, 2);
    assert.equal(payload.fills[0]!.price, 70_000);
    assert.equal(payload.fills[0]!.qty, 2);
    assert.equal(payload.fills[1]!.price, 75_000); // derivedAvgPrice 73,000 아님!
    assert.equal(payload.fills[1]!.qty, 3);
    assert.ok(payload.fills[0]!.observedAt.endsWith('+09:00'));

    // 화이트리스트 7필드만 존재
    for (const fill of payload.fills) {
      assert.deepEqual(
        Object.keys(fill).sort(),
        ['observedAt', 'price', 'qty', 'side', 'signalSource', 'strategyId', 'tradeDate'],
      );
    }

    // 부정 단언 테스트: 금지 키 및 카나리 값 0건
    const json = JSON.stringify(payload);
    for (const forbidden of [
      'account_fingerprint',
      'accountFingerprint',
      'request_id',
      'requestId',
      'broker_id',
      'brokerId',
      'original_broker_id',
      'originalBrokerId',
      'organization',
      'order_price',
      'orderPrice',
      'derived_avg_price',
      'derivedAvgPrice',
      fpA,
      fpB,
      'REQ_CANARY_SECRET_1',
      'BRK_CANARY_8899',
      'ORIG_BRK_CANARY_7766',
      'ORG_CANARY_5544',
      '77777',
      '73000',
      '99999',
    ]) {
      assert.equal(
        json.includes(forbidden),
        false,
        `응답 JSON에 민감 필드/카나리(${forbidden})가 포함되면 안 됨`,
      );
    }
  } finally {
    store.close();
  }
});

test('Minor-1: GET /api/chart/symbol 및 /symbols는 SQLite 쓰기·장후 마감 상태 변이를 0건 보장한다', async () => {
  const store = new Store(':memory:');
  const kis = new KisClient(
    { key: 'test-key-1234', secret: 'test-secret-5678', account: '12345678', product: '01' },
    async () => {
      throw new Error('Unexpected KIS REST call');
    },
  );
  const fixedNow = () => Date.parse('2026-12-10T16:15:00+09:00');
  const server = makeServer(store, kis, [4329], undefined, {
    now: fixedNow,
    config: {
      approvalKey: '',
      htsId: '',
      session: { date: '2026-12-10', open: '09:00', close: '15:30', verified: true },
    },
    connect: () => {
      throw new Error('Unexpected WS');
    },
  });

  const bars = [makeBar('005930', '20261209', 75_000), makeBar('005930', '20261210', 76_000)];
  store.saveDaily(makePassedRun('66666666-6666-4666-8666-666666666666', '005930', bars), bars);

  const accountFp = kis.accountFingerprint();
  // 미완료 syncStatus='running' 상태의 dailyClose를 저장해도 차트 GET 시 영속 변이(reconcile persist)가 일어나지 않아야 함
  store.saveAutopilotDailyClose(
    accountFp,
    '2026-12-10',
    {
      day: '2026-12-10',
      completedAt: '2026-12-10T06:40:00.000Z',
      completeness: 'partial',
      completenessNote: '마감 동기화 진행 중',
      baselineEquity: 10_000_000,
      closingEquity: 10_050_000,
      closingCash: 5_000_000,
      pnlAmount: 50_000,
      pnlPct: 0.5,
      ordersCount: 0,
      filledBuyCount: 0,
      filledSellCount: 0,
      carriedPositions: [],
      syncTriggered: true,
      syncStatus: 'running',
      syncRunId: null,
      syncCompletedAt: null,
      syncReasonCode: null,
      journalId: null,
    },
    '2026-12-10T06:40:00.000Z',
  );

  let writeCalls = 0;
  const origSaveClose = store.saveAutopilotDailyClose.bind(store);
  const origUpdateSync = store.updateAutopilotDailyCloseSync.bind(store);
  const origUpdatePolicy = store.updateAutopilotPolicy.bind(store);
  const origSetArmed = store.setAutopilotArmedState.bind(store);
  const origAppendEvent = store.appendAutopilotEvent.bind(store);
  store.saveAutopilotDailyClose = (...args) => {
    writeCalls += 1;
    return origSaveClose(...args);
  };
  store.updateAutopilotDailyCloseSync = (...args) => {
    writeCalls += 1;
    return origUpdateSync(...args);
  };
  store.updateAutopilotPolicy = (...args) => {
    writeCalls += 1;
    return origUpdatePolicy(...args);
  };
  store.setAutopilotArmedState = (...args) => {
    writeCalls += 1;
    return origSetArmed(...args);
  };
  store.appendAutopilotEvent = (...args) => {
    writeCalls += 1;
    return origAppendEvent(...args);
  };

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const getJson = (urlPath: string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: addr.port,
          path: urlPath,
          method: 'GET',
          headers: { Host: '127.0.0.1:4329' },
        },
        res => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', c => {
            text += c;
          });
          res.on('end', () => resolve({ status: res.statusCode, body: text }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end();
    });

  try {
    const res1 = await getJson('/api/chart/symbol?code=005930&limit=250');
    const res2 = await getJson('/api/chart/symbols');
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    assert.equal(writeCalls, 0, '차트 GET 조회 시 SQLite 쓰기 메서드 호출 0회');
    const afterClose = store.autopilotDailyClose(accountFp, '2026-12-10');
    assert.equal(afterClose?.syncStatus, 'running');
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    store.close();
  }
});
