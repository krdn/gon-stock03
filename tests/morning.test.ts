import { request as httpRequest } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.ts';
import { collectNews, parseNews } from '../server/morning-news.ts';
import { buildMorning } from '../server/morning.ts';
import { MorningScan } from '../server/morning-scan.ts';
import { MarketData } from '../server/market-data.ts';
import { compareMorningPolicies, researchDecision } from '../server/morning-replay.ts';
import { disconnectedConnection } from '../shared/status.ts';
import { masterUrl, addDays } from '../shared/market-data.ts';
import { dailyFixture } from './backtest-fixture.ts';
import { startTestServer } from './test-server.ts';

test('장전 보고서는 공식 마스터·당시 저장한 일봉으로 산출하고 미래 뉴스·합성 시세를 제외한다', () => {
  const store = new Store(':memory:');
  try {
    const now = Date.parse('2026-02-02T08:55:00+09:00'),
      at = new Date(now).toISOString();
    const { run, bars } = dailyFixture();
    const rows = Array.from({ length: 21 }, (_, i) => ({
      ...bars[0],
      date: addDays('20260110', i),
      collectedAt: at,
      high: 20,
      low: 10,
      close: i === 20 ? 20 : 12,
      volume: i === 20 ? 200 : 100,
    }));
    store.saveDaily({ ...run, to: rows[20].date, status: { ...run.status, lastSuccessAt: at } }, rows);
    store.saveMasters([
      {
        exchange: 'KOSPI',
        collectedAt: at,
        sha256: 'a'.repeat(64),
        source: masterUrl('KOSPI'),
        rows: [
          {
            code: run.code,
            kind: 'stock',
            group: 'ST',
            isin: 'KR7000000000',
            exchange: 'KOSPI',
            name: '검증 종목',
            liquidation: false,
            tradingHalted: false,
          },
        ],
      },
    ]);
    const c = disconnectedConnection(true);
    c.balance = { cash: 1000000, totalEquity: 1000000, positions: [] };
    c.status = { ...c.status, complete: true, phase: 'ready', lastSuccessAt: at };
    const report = buildMorning(store, c, now, [], []);
    assert.equal(report.candidates.length, 1);
    assert.equal(report.candidates[0].reference, 20);
    assert.equal(report.retainedCash! + report.candidates[0].limit, 1000000);
    const stale = buildMorning(store, c, now + 120000, [], []);
    assert.equal(stale.cash, null);
    store.saveMorning('A', report);
    store.saveMorning('A', stale);
    assert.throws(() => store.approveMorning('A', report.day, report.id, at));
    store.approveMorning('A', report.day, stale.id, at);
    assert.equal(store.morning('A', report.day)?.id, stale.id);
    assert.equal(store.morning('B', report.day), null);
    assert.equal(store.morningStopped('A', report.day, true), true);
    assert.equal(store.morningStopped('A', report.day), true);
    assert.equal(store.morningStopped('B', report.day), false);
    store.saveCarry('A', '2026-02-03', stale.id, [{ code: run.code, qty: 1 }]);
    assert.equal(store.claimCarry('A', '2026-02-03', stale.id, run.code), true);
    assert.equal(store.claimCarry('A', '2026-02-03', stale.id, run.code), false);
  } finally {
    store.close();
  }
});
const bokPolicyFeed = 'https://www.bok.or.kr/portal/bbs/P0000559/news.rss?menuNo=200690';
const bokOtherFeed = 'https://www.bok.or.kr/portal/bbs/B0000502/news.rss?menuNo=201265';
const bokCutoff = Date.parse('2026-11-26T17:00:00+09:00');
const bokArticle = 'https://www.bok.or.kr/portal/bbs/P0000559/view.do';

function bokItem(title: string, url: string, date: string) {
  return `<item><title>${title}</title><link><![CDATA[${url}]]></link><pubDate>${date}</pubDate>
    <description><![CDATA[&lt;p&gt;금융통화위원회 기준금리 결정&lt;/p&gt;]]></description></item>`;
}

function collectBok(policy: string, other: string | null) {
  return collectNews(bokCutoff, async (input) => {
    const items = String(input) === bokPolicyFeed ? policy : String(input) === bokOtherFeed ? other : '';
    return items === null ? new Response(null, { status: 503 }) : new Response(`<rss><channel>${items}</channel></rss>`);
  });
}

test('collectNews는 한국은행 결정문을 한 번 수집하고 일반 자료보다 먼저 원문 분석에 선택한다', async () => {
  const decision = bokArticle + '?nttId=101&menuNo=200690';
  const date = 'Thu, 26 Nov 2026 10:30:00 +0900';
  const { news } = await collectBok(
    bokItem('통화정책방향(2026.11.26)', decision, date),
    bokItem('경제전망', bokArticle + '?nttId=102', 'Thu, 26 Nov 2026 17:00:00 +0900') +
      bokItem('중복 보도자료', bokArticle + '/?menuNo=200690&nttId=101#article', date),
  );
  assert.equal(news.length, 2);
  const policy = news.find((item) => item.url === decision);
  assert.deepEqual(policy, {
    publisher: '한국은행 통화정책', title: '통화정책방향(2026.11.26)', url: decision,
    publishedAt: '2026-11-26T01:30:00.000Z', summary: '금융통화위원회 기준금리 결정',
  });
  const { collectPublicDocuments } = await import('../server/morning-analysis.ts');
  const { docs } = await collectPublicDocuments(news, async (item) => ({ item, text: item.title }));
  assert.deepEqual(docs.map((doc) => doc.item.url), [decision]);
});

test('collectNews는 한국은행 피드별 빈 결과와 수집 실패를 구분한다', async () => {
  const { gaps } = await collectBok('', null);
  assert.ok(gaps.includes('한국은행 통화정책 · 현재 피드에서 기준 시각에 해당하는 항목 없음'));
  assert.ok(gaps.includes('한국은행 기타 보도자료 자료 수집 실패'));
});

test('collectNews는 기준 시각과 정확히 7일 전을 포함하고 범위 밖 항목을 제외한다', async () => {
  const dates = [-7 * 86400000 - 1000, -7 * 86400000, 0, 1000];
  const xml = dates.map((ms, i) => bokItem(String(i), bokArticle + '?nttId=' + i, new Date(bokCutoff + ms).toUTCString())).join('');
  const { news } = await collectBok(xml, '');
  assert.deepEqual(news.map((item) => item.title), ['2', '1']);
});

test('공개 시각과 출처가 맞는 뉴스만 사용', () => {
  const xml =
    '<rss>' +
    ['2026-11-15', '2026-11-20']
      .map(
        (d) =>
          '<item><pubDate>' +
          d +
          'T00:00:00Z</pubDate><link>https://source.test/r</link><title>자료</title></item>',
      )
      .join('') +
    '</rss>';
  assert.equal(
    parseNews(xml, { publisher: 'fixture', url: 'https://source.test/rss' }, Date.parse('2026-11-16')).length,
    1,
  );
});
test('같은 가격·신호로 중단 기준을 비교하고 비용·미사용 기간·미래 신호를 구별한다', () => {
  const days = ['2026-11-16', '2026-11-17'].map((date) => ({
    date,
    cash: 1000,
    holdings: { '005930': 1 },
    open: { '005930': 100 },
    close: { '005930': 200 },
    events: [
      { at: date + 'T01:01:00Z', signalAt: date + 'T01:00:00Z', code: '005930', price: 80, side: 'buy', qty: 1 },
    ],
  }));
  const input = { source: '격리 합성 관측', feeBps: 10, slippageBps: 10, testFrom: days[1].date, days };
  const result = compareMorningPolicies(input);
  assert.equal(result.samples[0].fixed, result.samples[0].hold);
  assert.ok(result.samples[0].unrestricted > result.samples[0].fixed);
  assert.ok(
    result.samples[0].unrestricted <
      compareMorningPolicies({ ...input, feeBps: 0, slippageBps: 0 }).samples[0].unrestricted,
  );
  assert.equal(researchDecision(input, '2026-11-18').verified, false);
  assert.throws(() => researchDecision(input, '2026-11-17'));
  days[0].events[0].signalAt = days[0].events[0].at;
  assert.throws(() => compareMorningPolicies(input));
});

test('새 ETF의 구성 조회 실패는 해당 ETF만 보류하고, 기존 보유 ETF 확인 실패는 신규 배분을 보류한다', async () => {
  const { applyExposure } = await import('../server/morning-exposure.ts');
  const { KisClient } = await import('../server/kis.ts');
  const store = new Store(':memory:');
  const client = new KisClient(
    { key: 'test', secret: 'test', account: '00000000', product: '01' },
    async () => {
      throw new Error('offline fixture');
    },
    0,
  );
  const instrument = {
    exchange: 'KOSPI' as const,
    isin: 'KR0000000000',
    name: '종목',
    group: 'ST',
    kind: 'stock' as const,
  };
  const report = buildMorning(store, disconnectedConnection(false), Date.now(), [], []);
  const term = {
    code: '005930',
    name: '종목',
    held: 0,
    closes: [],
    asOf: '20261120',
    reference: 10,
    exit: 8,
    limit: 100,
    relativeVolume: 2,
  };
  try {
    store.saveMasters([
      {
        exchange: 'KOSPI',
        source: masterUrl('KOSPI'),
        collectedAt: new Date().toISOString(),
        sha256: 'b'.repeat(64),
        rows: [
          { ...instrument, code: '005930' },
          { ...instrument, code: '069500', group: 'EF', kind: 'etf' },
        ],
      },
    ]);
    report.cash = 1000;
    report.candidates = [{ ...term }, { ...term, code: '069500' }];
    await applyExposure(report, store, client);
    assert.equal(report.exposureComplete, true);
    assert.deepEqual(
      report.candidates.map((p) => p.limit),
      [100, 0],
    );
    report.holdings = [{ code: '069500', name: '기존 ETF', qty: 1, value: 100 }];
    await applyExposure(report, store, client);
    assert.equal(report.exposureComplete, false);
    assert.deepEqual(
      report.candidates.map((p) => p.limit),
      [0, 0],
    );
  } finally {
    store.close();
  }
});
test('장후 다시 작성해도 승인 가능한 장전 원본을 보존한다', async () => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-11-23';
  const key = 'unconfigured',
    store = new Store(':memory:');
  const report = buildMorning(store, disconnectedConnection(false), Date.parse(day + 'T08:00:00+09:00'), [], []);
  store.saveMorning(key, report);
  const srv = await startTestServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
    undefined,
    {
      now: () => Date.parse(day + 'T16:00:00+09:00'),
      config: {
        approvalKey: '',
        htsId: '',
        session: { date: day, open: '00:00', close: '15:30', verified: true },
      },
    },
  );
  try {
    const response = await fetch(`${srv.url}/api/morning/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).report.id, report.id);
  } finally {
    await srv.close();
    store.close();
  }
});

test('전문가 판단의 인용이 원문에 없는 경우 보고서에서 제외한다', async () => {
  const { verifiedAnalysis } = await import('../server/morning-analysis.ts');
  const docs = [
    {
      item: {
        publisher: '연구진',
        title: '공개 보고서',
        url: 'https://example.test/report',
        publishedAt: '2026-11-20T00:00:00Z',
      },
      text: 'Demand expanded in October.',
    },
  ];
  const raw = {
    takeaway: '수요 증가를 관측했어.',
    views: [{ index: 0, finding: '10월 수요 증가', quote: 'Demand expanded' }],
    counter: null,
  };
  assert.equal(verifiedAnalysis(raw, docs, 'test').views[0].url, docs[0].item.url);
  assert.throws(() =>
    verifiedAnalysis({ ...raw, counter: { ...raw.views[0], quote: 'Unexpected decline' } }, docs, 'test'),
  );
});

test('매매 순기여는 실제 모의 체결금액과 종가에 양방향 비용을 적용하며 미확인 체결은 미측정', async () => {
  const { tradingContribution } = await import('../server/morning-close.ts');
  const { randomUUID } = await import('node:crypto');
  const local = {
    code: '005930',
    side: 'buy' as const,
    qty: 2,
    price: 120,
    status: 'filled' as const,
    requestId: randomUUID(),
    createdAt: '2026-11-20T01:00:00Z',
    tradeDate: '20261120',
    brokerId: '001',
    organization: '01',
    filled: 2,
    remaining: 0,
    message: '',
  };
  const row = {
    code: local.code,
    side: local.side,
    qty: 2,
    price: 120,
    date: local.tradeDate,
    filled: 2,
    remaining: 0,
    brokerId: '1',
    organization: '1',
    cancelled: false,
    name: 'fixture',
    fillAmount: 200,
  };
  const prices = new Map([[row.code, 125]]);
  assert.deepEqual(tradingContribution([local], [row], prices, { buy: 50, sell: 10 }), {
    gross: 50,
    estimatedCost: 1,
    net: 49,
    fills: 1,
  });
  assert.equal(tradingContribution([local], [], prices, undefined), null);
  assert.equal(tradingContribution([local], [row], prices, undefined)?.net, null);
});

test('MorningScan은 전용 테이블에 저장하고 incomplete 종목을 캐시하며 buildMorning으로 연결한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const now = Date.parse('2026-02-02T08:50:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new Store(':memory:');
  const fetchedCodes: string[] = [];
  const dates = Array.from({ length: 21 }, (_, i) => addDays('20260110', i));
  try {
    const kis = new KisClient(
      { key: 'k', secret: 's', account: '00000000', product: '01' },
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 't', expires_in: 86400 });
        const code = new URL(u).searchParams.get('FID_INPUT_ISCD')!;
        fetchedCodes.push(code);
        if (code === '00088K') {
          return Response.json({
            rt_cd: '0',
            output2: [
              {
                stck_bsop_date: dates[0],
                stck_oprc: '100',
                stck_hgpr: '110',
                stck_lwpr: '90',
                stck_clpr: '105',
                acml_vol: '50',
              },
            ],
          });
        }
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d, i) => ({
            stck_bsop_date: d,
            stck_oprc: '12',
            stck_hgpr: '20',
            stck_lwpr: '10',
            stck_clpr: i === 20 ? '20' : '12',
            acml_vol: i === 20 ? '200' : '100',
          })),
        });
      },
      0,
    );
    const market = {
      refreshMaster: async () => {
        const at = new Date(now).toISOString();
        store.saveMasters([
          {
            exchange: 'KOSPI',
            collectedAt: at,
            sha256: 'a'.repeat(64),
            source: masterUrl('KOSPI'),
            rows: [
              { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
              { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF', tradingHalted: false, liquidation: false },
              { code: '00088K', isin: 'KR700088K001', name: '한화3우B', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
            ],
          },
          {
            exchange: 'KOSDAQ',
            collectedAt: at,
            sha256: 'b'.repeat(64),
            source: masterUrl('KOSDAQ'),
            rows: [],
          },
        ]);
        return store.masterData();
      },
    } as unknown as MarketData;
    const scan = new MorningScan(store, kis, market);
    await scan.collect('2026-02-02', '09:00');
    assert.equal(store.dailyRuns().length, 0);
    assert.ok(fetchedCodes.includes('005930'));
    assert.ok(fetchedCodes.includes('00088K'));
    const beforeSecond = fetchedCodes.length;
    await scan.collect('2026-02-02', '09:00');
    assert.deepEqual(fetchedCodes.slice(beforeSecond), ['069500']);

    const c = disconnectedConnection(true);
    c.balance = { cash: 1000000, totalEquity: 1000000, positions: [] };
    c.status = { ...c.status, complete: true, phase: 'ready', lastSuccessAt: new Date(now).toISOString() };
    const report = buildMorning(store, c, now, [], []);
    assert.ok(report.evaluated >= 2);
    assert.ok(report.candidates.some((item) => item.code === '005930'));
  } finally {
    store.close();
  }
});

test('장 개시 직전 시작한 generateMorning이 09:00 이후 끝나면 승인 불가 경고를 추가한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(day + 'T08:59:59+09:00') });
  const store = new Store(':memory:');
  let ticked = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (!ticked) {
      ticked = true;
      t.mock.timers.tick(2000);
    }
    return new Response('<rss></rss>', { status: 200 });
  });
  const srv = await startTestServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
    undefined,
    {
      config: {
        approvalKey: '',
        htsId: '',
        session: { date: day, open: '09:00', close: '15:30', verified: true },
      },
    },
  );
  const postJson = (path: string, body: unknown) =>
    new Promise<{ status: number; data: any }>((resolve, reject) => {
      const req = httpRequest(
        `${srv.url}${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, data: JSON.parse(Buffer.concat(chunks).toString()) }));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  try {
    const generated = await postJson('/api/morning/generate', {});
    assert.equal(generated.status, 200);
    assert.ok(generated.data.report.gaps.some((g: string) => g.includes('당일 승인 불가')));
    const approved = await postJson('/api/morning/approve', { id: generated.data.report.id });
    assert.equal(approved.status, 400);
  } finally {
    await srv.close();
    store.close();
  }
});

test('parseNews는 이스케이프된 HTML 엔티티와 태그를 정리한다', () => {
  const xml =
    '<rss><item><pubDate>2026-11-15T00:00:00Z</pubDate><link>https://source.test/r</link>' +
    '<title>제목&amp;확인</title>' +
    '<description>&lt;p&gt;공시&#39;내용&amp;요약&lt;/p&gt;</description></item></rss>';
  const items = parseNews(xml, { publisher: 'fixture', url: 'https://source.test/rss' }, Date.parse('2026-11-16'));
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '제목&확인');
  assert.equal(items[0].summary, "공시'내용&요약");
});

test('/api/morning 저장소 오류는 장전 포트폴리오 전용 500 메시지를 반환한다', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { KisClient } = await import('../server/kis.ts');
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-23T16:00:00+09:00') });
  const dir = mkdtempSync(join(tmpdir(), 'morning-err-'));
  const path = join(dir, 'state.sqlite');
  const store = new Store(path);
  const db = new DatabaseSync(path);
  t.mock.method(globalThis, 'fetch', async () => new Response('<rss></rss>', { status: 200 }));
  const srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }));
  try {
    db.exec("CREATE TRIGGER fail_morning_insert BEFORE INSERT ON morning_reports BEGIN SELECT RAISE(ABORT, 'disk fail'); END");
    const res = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = httpRequest(
        `${srv.url}/api/morning/generate`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (c) => chunks.push(c));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) }));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(res.status, 500);
    assert.match(res.body.error, /장전 포트폴리오/);
    assert.doesNotMatch(res.body.error, /매매 설정/);
  } finally {
    db.close();
    await srv.close();
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test('무효 장전 스캔 봉(거래량 0)은 과거 daily_runs로 폴백하지 않으며 후속 incomplete 판정 시 이전 바가 제거된다', (t) => {
  const now = Date.parse('2026-02-02T08:55:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new Store(':memory:');
  try {
    const at = new Date(now - 60000).toISOString();
    const { run, bars } = dailyFixture();
    const dates = Array.from({ length: 21 }, (_, i) => addDays('20260110', i));
    const oldBars = dates.map((d, i) => ({
      ...bars[0],
      code: '005930',
      date: d,
      collectedAt: at,
      high: 20,
      low: 10,
      close: i === 20 ? 20 : 12,
      volume: i === 20 ? 200 : 100,
    }));
    store.saveDaily(
      { ...run, code: '005930', to: dates[20], status: { ...run.status, lastSuccessAt: at } },
      oldBars,
    );
    store.saveDaily(
      { ...run, id: 'run-000660', code: '000660', to: dates[20], status: { ...run.status, lastSuccessAt: at } },
      oldBars.map((b) => ({ ...b, code: '000660' })),
    );
    store.saveMasters([
      {
        exchange: 'KOSPI',
        collectedAt: at,
        sha256: 'a'.repeat(64),
        source: masterUrl('KOSPI'),
        rows: [
          { code: '005930', kind: 'stock', group: 'ST', isin: 'KR7005930003', exchange: 'KOSPI', name: '삼성전자', liquidation: false, tradingHalted: false },
          { code: '000660', kind: 'stock', group: 'ST', isin: 'KR7000660001', exchange: 'KOSPI', name: 'SK하이닉스', liquidation: false, tradingHalted: false },
        ],
      },
      { exchange: 'KOSDAQ', collectedAt: at, sha256: 'b'.repeat(64), source: masterUrl('KOSDAQ'), rows: [] },
    ]);
    // 1) 최신 장전 스캔 봉 중 마지막 거래량이 0이면 과거 daily_runs로 폴백되지 않는다.
    const invalidScanBars = oldBars.map((b, i) => (i === 20 ? { ...b, volume: 0 } : b));
    store.saveMorningScanSymbol('005930', dates[20], 'cal-1', 'passed', invalidScanBars);
    // 2) 이전에 passed였던 종목이 이후 incomplete로 바뀌면 이전 바가 제거되어 후보에서 빠진다.
    store.saveMorningScanSymbol(
      '000660',
      dates[19],
      'cal-0',
      'passed',
      oldBars.map((b) => ({ ...b, code: '000660' })),
    );
    store.saveMorningScanSymbol('000660', dates[20], 'cal-1', 'incomplete', []);

    const c = disconnectedConnection(true);
    c.balance = { cash: 1000000, totalEquity: 1000000, positions: [] };
    c.status = { ...c.status, complete: true, phase: 'ready', lastSuccessAt: at };
    const report = buildMorning(store, c, now, [], []);
    assert.equal(report.candidates.some((p) => p.code === '005930'), false);
    assert.equal(report.candidates.some((p) => p.code === '000660'), false);
    assert.equal(report.watch.some((p) => p.code === '000660'), false);
  } finally {
    store.close();
  }
});

test('POST /api/morning/approve는 gaps에 당일 승인 불가가 있으면 createdAt이 장전이어도 차단한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const beforeOpen = Date.parse(day + 'T08:59:59+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: beforeOpen });
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '00000000', product: '01' }, async () => {
    throw new Error('unexpected kis call');
  }, 0);
  const srv = await startTestServer(store, kis, undefined, {
    config: { approvalKey: 'key', htsId: 'hts', session: { date: day, open: '09:00', close: '15:30', verified: true } },
  });
  try {
    const c = disconnectedConnection(true);
    c.balance = { cash: 1000000, totalEquity: 1000000, positions: [] };
    c.status = { ...c.status, complete: true, phase: 'ready', lastSuccessAt: new Date(beforeOpen).toISOString() };
    const report = buildMorning(store, c, beforeOpen, [], ['장전 마감 후 열람용 보고서 · 당일 승인 불가']);
    store.saveMorning(kis.accountFingerprint(), report);
    const res = await fetch(`${srv.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: report.id }),
    });
    assert.equal(res.status, 400);
  } finally {
    await srv.close();
    store.close();
  }
});

test('POST /api/morning/carry/start는 감시 불가 상태에서 KIS 이월 바인딩을 호출하지 않고 조기 차단한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const now = Date.parse(day + 'T09:10:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new Store(':memory:');
  let kisCalls = 0;
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async () => {
      kisCalls++;
      return Response.json({ rt_cd: '0', output2: [] });
    },
    0,
  );
  const account = kis.accountFingerprint();
  const c = disconnectedConnection(true);
  const report = buildMorning(store, c, now - 3 * 86400000, [], []);
  Object.assign(report, {
    equity: 10000000,
    cash: 9000000,
    retainedCash: 8900000,
    candidates: [{ code: '005930', name: '삼성전자', held: 1, reference: 72000, exit: 70000, limit: 100000, relativeVolume: 2, closes: [], asOf: '20260130' }],
    exposureComplete: true,
  });
  store.saveMorning(account, report);
  store.approveMorning(account, report.day, report.id, new Date(now - 3 * 86400000).toISOString());
  store.saveCarry(account, 'next:2026-01-30', report.id, [{ code: '005930', qty: 1 }]);

  const srv = await startTestServer(store, kis, undefined, {
    // approvalKey 누락으로 canMonitorCarry가 false가 되도록 구성
    config: { approvalKey: '', htsId: 'hts', session: { date: day, open: '09:00', close: '15:30', verified: true } },
  });
  try {
    const res = await fetch(`${srv.url}/api/morning/carry/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 400);
    assert.equal(kisCalls, 0);
    assert.equal(store.pendingCarry(account), true);
  } finally {
    await srv.close();
    store.close();
  }
});

test('MorningScan에서 개장 시각 이후 발생한 KisDataError(contract)는 incomplete로 저장하지 않고 중단한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const beforeOpen = Date.parse(day + 'T08:59:59+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: beforeOpen });
  const store = new Store(':memory:');
  const dates = Array.from({ length: 21 }, (_, i) => addDays('20260110', i));
  const at = new Date(beforeOpen - 60000).toISOString();
  const prevBars = dates.map((d) => ({
    code: '005930',
    date: d,
    open: 12,
    high: 20,
    low: 10,
    close: 15,
    volume: 100,
    adjustment: 'raw' as const,
    source: 'kis-rest' as const,
    collectedAt: at,
  }));
  store.saveMorningScanSymbol('005930', dates[19], 'prev-cal', 'passed', prevBars);
  try {
    const kis = new KisClient(
      { key: 'k', secret: 's', account: '00000000', product: '01' },
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 't', expires_in: 86400 });
        const code = new URL(u).searchParams.get('FID_INPUT_ISCD')!;
        if (code === '005930') {
          t.mock.timers.tick(2000);
          return Response.json({ rt_cd: '0', output2: 'invalid-contract' });
        }
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d) => ({
            stck_bsop_date: d,
            stck_oprc: '12',
            stck_hgpr: '20',
            stck_lwpr: '10',
            stck_clpr: '15',
            acml_vol: '100',
          })),
        });
      },
      0,
    );
    const market = {
      refreshMaster: async () => {
        store.saveMasters([
          {
            exchange: 'KOSPI',
            collectedAt: at,
            sha256: 'a'.repeat(64),
            source: masterUrl('KOSPI'),
            rows: [
              { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
              { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF', tradingHalted: false, liquidation: false },
            ],
          },
          { exchange: 'KOSDAQ', collectedAt: at, sha256: 'b'.repeat(64), source: masterUrl('KOSDAQ'), rows: [] },
        ]);
        return store.masterData();
      },
    } as unknown as MarketData;
    const scan = new MorningScan(store, kis, market);
    await assert.rejects(() => scan.collect(day, '09:00'), /장전 마감/);
    const cal = (await import('node:crypto')).createHash('sha256').update(dates.join(',')).digest('hex');
    assert.equal(store.morningScannedCodes(addDays(day.replaceAll('-', ''), -1), cal).has('005930'), false);
    assert.equal(store.morningIncompleteMeta(day.replaceAll('-', ''), new Date(beforeOpen).toISOString()).has('005930'), false);
    assert.equal(store.morningRecentBars(dates[0], day.replaceAll('-', ''), new Date(beforeOpen).toISOString()).get('005930')?.length, 21);
  } finally {
    store.close();
  }
});

test('MorningScan에서 close()로 중지된 뒤 발생한 KisDataError(contract)는 incomplete로 저장하지 않고 중단한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const beforeOpen = Date.parse(day + 'T08:50:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: beforeOpen });
  const store = new Store(':memory:');
  const dates = Array.from({ length: 21 }, (_, i) => addDays('20260110', i));
  const at = new Date(beforeOpen - 60000).toISOString();
  const prevBars = dates.map((d) => ({
    code: '005930',
    date: d,
    open: 12,
    high: 20,
    low: 10,
    close: 15,
    volume: 100,
    adjustment: 'raw' as const,
    source: 'kis-rest' as const,
    collectedAt: at,
  }));
  store.saveMorningScanSymbol('005930', dates[19], 'prev-cal', 'passed', prevBars);
  let scan!: MorningScan;
  try {
    const kis = new KisClient(
      { key: 'k', secret: 's', account: '00000000', product: '01' },
      async (url) => {
        const u = String(url);
        if (u.endsWith('/tokenP')) return Response.json({ access_token: 't', expires_in: 86400 });
        const code = new URL(u).searchParams.get('FID_INPUT_ISCD')!;
        if (code === '005930') {
          scan.close();
          return Response.json({ rt_cd: '0', output2: 'invalid-contract' });
        }
        return Response.json({
          rt_cd: '0',
          output2: dates.map((d) => ({
            stck_bsop_date: d,
            stck_oprc: '12',
            stck_hgpr: '20',
            stck_lwpr: '10',
            stck_clpr: '15',
            acml_vol: '100',
          })),
        });
      },
      0,
    );
    const market = {
      refreshMaster: async () => {
        store.saveMasters([
          {
            exchange: 'KOSPI',
            collectedAt: at,
            sha256: 'a'.repeat(64),
            source: masterUrl('KOSPI'),
            rows: [
              { code: '005930', isin: 'KR7005930003', name: '삼성전자', exchange: 'KOSPI', kind: 'stock', group: 'ST', tradingHalted: false, liquidation: false },
              { code: '069500', isin: 'KR7069500007', name: 'KODEX 200', exchange: 'KOSPI', kind: 'etf', group: 'EF', tradingHalted: false, liquidation: false },
            ],
          },
          { exchange: 'KOSDAQ', collectedAt: at, sha256: 'b'.repeat(64), source: masterUrl('KOSDAQ'), rows: [] },
        ]);
        return store.masterData();
      },
    } as unknown as MarketData;
    scan = new MorningScan(store, kis, market);
    await scan.collect(day, '09:00');
    const cal = (await import('node:crypto')).createHash('sha256').update(dates.join(',')).digest('hex');
    assert.equal(store.morningScannedCodes(addDays(day.replaceAll('-', ''), -1), cal).has('005930'), false);
    assert.equal(store.morningIncompleteMeta(day.replaceAll('-', ''), new Date(beforeOpen).toISOString()).has('005930'), false);
    assert.equal(store.morningRecentBars(dates[0], day.replaceAll('-', ''), new Date(beforeOpen).toISOString()).get('005930')?.length, 21);
  } finally {
    store.close();
  }
});

test('POST /api/morning/carry/start는 400 차단 시 next: 이월 원장을 bindNextSession으로 변경하지 않는다', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const prevDay = '2026-01-30';
  const now = Date.parse(day + 'T09:05:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const store = new Store(':memory:');
  let dailyCalls = 0;
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async (url) => {
      const u = String(url);
      if (u.endsWith('/tokenP')) return Response.json({ access_token: 't', expires_in: 86400 });
      if (u.includes('inquire-balance')) return new Response('', { status: 500 });
      if (u.includes('inquire-daily-ccld')) return Response.json({ rt_cd: '0', output1: [] });
      dailyCalls++;
      return Response.json({
        rt_cd: '0',
        output2: [
          {
            stck_bsop_date: prevDay.replaceAll('-', ''),
            stck_oprc: '100',
            stck_hgpr: '110',
            stck_lwpr: '90',
            stck_clpr: '105',
            acml_vol: '1000',
          },
        ],
      });
    },
    0,
  );
  const account = kis.accountFingerprint();
  const c = disconnectedConnection(true);
  const r1 = buildMorning(store, c, Date.parse('2026-01-30T08:50:00+09:00'), [], []);
  Object.assign(r1, {
    equity: 10000000,
    cash: 9000000,
    retainedCash: 8900000,
    candidates: [{ code: '000660', name: 'SK하이닉스', held: 1, reference: 72000, exit: 70000, limit: 100000, relativeVolume: 2, closes: [], asOf: '20260129' }],
    exposureComplete: true,
  });
  store.saveMorning(account, r1);
  store.approveMorning(account, r1.day, r1.id, '2026-01-30T08:51:00+09:00');
  store.saveCarry(account, 'next:' + prevDay, r1.id, [{ code: '000660', qty: 1 }]);

  const rToday = buildMorning(store, c, Date.parse(day + 'T08:50:00+09:00'), [], []);
  Object.assign(rToday, {
    equity: 10000000,
    cash: 9000000,
    retainedCash: 8900000,
    candidates: [{ code: '005930', name: '삼성전자', held: 0, reference: 72000, exit: 70000, limit: 100000, relativeVolume: 2, closes: [], asOf: '20260130' }],
    exposureComplete: true,
    approvalBlocked: false,
    approvalBlockReasons: [],
  });
  store.saveMorning(account, rToday);

  class StubSocket extends EventEmitter {
    send() {}
    pong() {}
    terminate() {
      this.emit('close');
    }
  }
  const sockets: StubSocket[] = [];
  const srv = await startTestServer(store, kis, undefined, {
    config: { approvalKey: 'key', htsId: 'hts', session: { date: day, open: '09:00', close: '15:30', verified: true } },
    connect: () => {
      const ws = new StubSocket();
      sockets.push(ws);
      return ws as any;
    },
    now: () => now,
  });
  try {
    const approveRes = await fetch(`${srv.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: rToday.id }),
    });
    assert.equal(approveRes.status, 200);
    // 소켓 ack 후 autoReconcile 실패로 morningArmed=false가 되지만 socket은 005930으로 연결된 상태를 만든다.
    const ws = sockets.at(-1)!;
    ws.emit('open');
    ws.emit('message', Buffer.from(JSON.stringify({ header: { tr_id: 'H0STCNT0', tr_key: '005930' }, body: { rt_cd: '0' } })), false);
    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          header: { tr_id: 'H0STCNI9', tr_key: 'hts' },
          body: { rt_cd: '0', output: { key: '0123456789abcdef0123456789abcdef', iv: '0123456789abcdef' } },
        }),
      ),
      false,
    );
    await new Promise((r) => setTimeout(r, 30));

    const carryRes = await fetch(`${srv.url}/api/morning/carry/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({}),
    });
    assert.equal(carryRes.status, 400);
    assert.equal(dailyCalls, 1);
    assert.equal(store.pendingCarry(account), true);
    assert.equal(store.carry(account, day).length, 0);
  } finally {
    await srv.close();
    store.close();
  }
});

test('verifiedAnalysis는 반대 근거의 문서·기관(URL/호스트)·발행자 독립성과 복합 회사명 경계 매칭을 검증한다', async () => {
  const { verifiedAnalysis } = await import('../server/morning-analysis.ts');
  const { isIndependentCounter, matchCandidateCodesInText, resolveViewCandidateCodes } = await import(
    '../shared/morning.ts'
  );
  const docs = [
    {
      item: {
        publisher: '미국 연준',
        title: 'Monetary policy outlook',
        url: 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261120a.htm',
        publishedAt: '2026-11-20T00:00:00Z',
      },
      text: 'Inflation remains persistent across services and market participants expect cautious easing.',
    },
    {
      item: {
        publisher: '미 연준 연구진',
        title: 'FEDS Notes on inflation',
        url: 'https://www.federalreserve.gov/econres/notes/feds-notes/20261120.htm',
        publishedAt: '2026-11-20T01:00:00Z',
      },
      text: 'Growth momentum slowed slightly in regional surveys.',
    },
    {
      item: {
        publisher: 'Samsung Newsroom',
        title: '삼성전자 차세대 메모리 공급 확대',
        url: 'https://news.samsung.com/kr/2026-memory',
        publishedAt: '2026-11-20T02:00:00Z',
      },
      text: '삼성전자가 고대역폭 메모리 출하를 확대하고 있다고 밝혔다. KT&G와 현대차증권, 삼성전자우, 한화에어로스페이스는 별도다.',
    },
  ];
  const candidates = [
    { code: '005930', name: '삼성전자' },
    { code: '030200', name: 'KT' },
    { code: '005380', name: '현대차' },
    { code: '000880', name: '한화' },
    { code: '034730', name: 'SK' },
  ];
  // 1) 같은 문서 index의 실제 원문 인용이라도 counter 거부
  assert.throws(
    () =>
      verifiedAnalysis(
        {
          takeaway: '요약',
          views: [{ index: 0, finding: '물가 지속', quote: 'Inflation remains persistent' }],
          counter: { index: 0, finding: '신중한 완화', quote: 'expect cautious easing' },
        },
        docs,
        'test-model',
      ),
    /다른 문서·기관/,
  );
  // 2) 발행자 문자열이 달라도 같은 기관(www.federalreserve.gov)이면 counter 거부
  assert.throws(
    () =>
      verifiedAnalysis(
        {
          takeaway: '요약',
          views: [{ index: 0, finding: '물가 지속', quote: 'Inflation remains persistent' }],
          counter: { index: 1, finding: '성장 둔화', quote: 'Growth momentum slowed' },
        },
        docs,
        'test-model',
      ),
    /다른 문서·기관/,
  );
  assert.equal(isIndependentCounter([docs[0].item], docs[1].item), false);
  // 3) 독립 기관 counter 통과 + 복합 회사명(현대차증권·삼성전자우·한화에어로스페이스·KT&G) 오매칭 차단
  const verified = verifiedAnalysis(
    {
      takeaway: '금리 부담과 반도체 출하 확대가 엇갈려.',
      views: [{ index: 0, finding: '서비스 물가 고착', quote: 'Inflation remains persistent' }],
      counter: { index: 2, finding: '고대역폭 메모리 출하 확대', quote: '고대역폭 메모리 출하를 확대' },
    },
    docs,
    'test-model',
    { attempted: 3, collected: 2, failed: 1, failedPublishers: ['유럽중앙은행'] },
    candidates,
  );
  assert.equal(verified.counter?.quote, '고대역폭 메모리 출하를 확대');
  assert.equal(verified.counter?.publisher, 'Samsung Newsroom');
  assert.deepEqual(verified.views[0].matchedCodes, []);
  assert.deepEqual(verified.counter?.matchedCodes, ['005930']);
  assert.equal(verified.coverage?.attempted, 3);
  assert.equal(verified.coverage?.failed, 1);

  // 4) 복합 회사명·우선주·영문 특수문자·코드 영숫자 경계 및 복합 조사/병기 매칭 검증
  assert.deepEqual(
    matchCandidateCodesInText('현대차증권과 삼성전자우, 한화에어로스페이스, KT&G, SK하이닉스, 상품번호 AB005930CD', candidates),
    [],
  );
  assert.deepEqual(
    matchCandidateCodesInText('삼성전자에서는 반도체를 생산하고 삼성전자로부터 공급받은 현대차/기아와 KT의 실적, 한화에 투자가 늘었다.', candidates),
    ['005930', '030200', '005380', '000880'],
  );

  // 5) 구 보고서 폴백은 LLM finding을 무시하고 원자료(title·quote·동일 URL 뉴스)만 매칭한다
  assert.deepEqual(
    resolveViewCandidateCodes(
      {
        publisher: '미국 연준',
        title: 'Market update',
        url: 'https://www.federalreserve.gov/a',
        publishedAt: '2026-11-20T00:00:00Z',
        finding: '삼성전자에 유리한 금리 경로와 KT 수혜',
        quote: 'rates unchanged across market participants',
      },
      candidates,
    ),
    [],
  );
  assert.deepEqual(
    resolveViewCandidateCodes(
      {
        publisher: 'Samsung Newsroom',
        url: 'https://news.samsung.com/kr/2026-memory/',
        publishedAt: '2026-11-20T02:00:00Z',
        finding: '요약에는 종목명 없음',
        quote: 'shipments increased',
      },
      candidates,
      [
        {
          publisher: 'Samsung Newsroom',
          title: '삼성전자 메모리 공급 확대',
          url: 'https://news.samsung.com/kr/2026-memory',
          publishedAt: '2026-11-20T02:00:00Z',
        },
      ],
    ),
    ['005930'],
  );
});

test('collectPublicDocuments는 기관(hostname)당 1건만 선택하고 전량/부분 실패 집계를 보존한다', async () => {
  const { collectPublicDocuments } = await import('../server/morning-analysis.ts');
  const items = [
    {
      publisher: '미국 연준',
      title: 'Monetary policy statement',
      url: 'https://www.federalreserve.gov/newsevents/pressreleases/monetary.htm',
      publishedAt: '2026-11-20T00:00:00Z',
    },
    {
      publisher: '미 연준 연구진',
      title: 'Inflation projection note',
      url: 'https://www.federalreserve.gov/econres/notes/feds-notes/20261120.htm',
      publishedAt: '2026-11-20T00:00:00Z',
    },
    {
      publisher: '유럽중앙은행',
      title: 'Inflation projection',
      url: 'https://www.ecb.europa.eu/press/pr/date/2026/html/ecb.mp.en.html',
      publishedAt: '2026-11-20T00:00:00Z',
    },
    {
      publisher: 'Untrusted',
      title: 'Earnings rumor',
      url: 'https://evil.example.com/news',
      publishedAt: '2026-11-20T00:00:00Z',
    },
  ];
  // 연준 두 피드는 같은 기관이므로 1건만 선택되어 총 2건 시도
  const partial = await collectPublicDocuments(items, async (item) => {
    if (item.publisher === '유럽중앙은행') throw new Error('timeout');
    return { item, text: 'A'.repeat(250) };
  });
  assert.equal(partial.docs.length, 1);
  assert.deepEqual(partial.coverage, {
    attempted: 2,
    collected: 1,
    failed: 1,
    failedPublishers: ['유럽중앙은행'],
  });
  // 전량 실패 시에도 2/0/2 집계를 예외 없이 반환
  const allFailed = await collectPublicDocuments(items, async () => {
    throw new Error('network down');
  });
  assert.equal(allFailed.docs.length, 0);
  assert.deepEqual(allFailed.coverage, {
    attempted: 2,
    collected: 0,
    failed: 2,
    failedPublishers: ['미국 연준', '유럽중앙은행'],
  });
});

test('generateMorning은 공개 원문 전량 수집 실패 시에도 analysisCoverage 집계를 보고서에 보존한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const beforeOpen = Date.parse(day + 'T08:50:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: beforeOpen });
  const prevModel = process.env.STOCK_MORNING_ANALYST_MODEL;
  process.env.STOCK_MORNING_ANALYST_MODEL = 'claude-opus-5-5';
  const origFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) return origFetch(input, init);
    if (url.includes('federalreserve.gov/feeds/press_all.xml')) {
      return new Response(
        '<rss><item><pubDate>2026-02-01T12:00:00Z</pubDate><link>https://www.federalreserve.gov/newsevents/pressreleases/monetary.htm</link><title>Monetary policy statement</title></item></rss>',
        { status: 200 },
      );
    }
    if (url.includes('ecb.europa.eu/rss/press.html')) {
      return new Response(
        '<rss><item><pubDate>2026-02-01T12:00:00Z</pubDate><link>https://www.ecb.europa.eu/press/pr/date/2026/html/ecb.mp.en.html</link><title>Inflation projection</title></item></rss>',
        { status: 200 },
      );
    }
    if (url.includes('monetary.htm') || url.includes('ecb.mp.en.html')) {
      return new Response('server error', { status: 503 });
    }
    return new Response('<rss></rss>', { status: 200 });
  });
  const store = new Store(':memory:');
  const srv = await startTestServer(
    store,
    new KisClient({ key: '', secret: '', account: '', product: '' }),
    undefined,
    {
      config: { approvalKey: '', htsId: '', session: { date: day, open: '09:00', close: '15:30', verified: true } },
      now: () => beforeOpen,
    },
  );
  try {
    const res = await fetch(`${srv.url}/api/morning/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.report.analysis, undefined);
    assert.deepEqual(body.report.analysisCoverage, {
      attempted: 2,
      collected: 0,
      failed: 2,
      failedPublishers: ['미국 연준', '유럽중앙은행'],
    });
    assert.ok(body.report.gaps.includes('전문가 원문 분석 미확인'));
  } finally {
    if (prevModel === undefined) delete process.env.STOCK_MORNING_ANALYST_MODEL;
    else process.env.STOCK_MORNING_ANALYST_MODEL = prevModel;
    await srv.close();
    store.close();
  }
});

test('buildMorning 경계(정확한 개장 시각·equity=null/0)와 GET/POST 승인 사전검사(WS 설정·구독 충돌·구 보고서)가 일치한다', async (t) => {
  const { EventEmitter } = await import('node:events');
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-02-02';
  const beforeOpen = Date.parse(day + 'T08:50:00+09:00');
  const exactOpen = Date.parse(day + 'T09:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: beforeOpen });
  const store = new Store(':memory:');
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async () => {
      throw new Error('unexpected kis call');
    },
    0,
  );
  // 1) buildMorning 구조화 경계: 정확한 개장 시각 및 잔고 미확인/0원
  const disconnected = disconnectedConnection(true);
  const noBalanceReport = buildMorning(store, disconnected, beforeOpen, [], []);
  assert.equal(noBalanceReport.approvalBlocked, true);
  assert.ok(noBalanceReport.approvalBlockReasons?.includes('장전 잔고 전체 조회 필요'));

  const zeroEquityConn = disconnectedConnection(true);
  zeroEquityConn.balance = { cash: 0, totalEquity: 0, positions: [] };
  zeroEquityConn.status = { ...zeroEquityConn.status, complete: true, phase: 'ready', lastSuccessAt: new Date(beforeOpen).toISOString() };
  const zeroEquityReport = buildMorning(store, zeroEquityConn, beforeOpen, [], []);
  assert.equal(zeroEquityReport.approvalBlocked, true);
  assert.ok(zeroEquityReport.approvalBlockReasons?.includes('장전 잔고 전체 조회 필요'));

  const okConn = disconnectedConnection(true);
  okConn.balance = { cash: 1000000, totalEquity: 1000000, positions: [] };
  okConn.status = { ...okConn.status, complete: true, phase: 'ready', lastSuccessAt: new Date(beforeOpen).toISOString() };
  const exactOpenReport = buildMorning(store, okConn, exactOpen, [], []);
  assert.equal(exactOpenReport.approvalBlocked, true);
  assert.ok(exactOpenReport.approvalBlockReasons?.some((r) => r.includes('당일 승인 불가')));

  // 2) 공백뿐인 WS 키·HTS ID에서도 GET approval.allowed=false와 POST 400이 일치해야 함
  const srvNoWs = await startTestServer(store, kis, undefined, {
    config: { approvalKey: '   ', htsId: '  ', session: { date: day, open: '09:00', close: '15:30', verified: true } },
    now: () => Date.parse(day + 'T09:05:00+09:00'),
  });
  try {
    const valid = buildMorning(store, okConn, beforeOpen, [], []);
    assert.equal(valid.approvalBlocked, false);
    store.saveMorning(kis.accountFingerprint(), valid);
    const getRes = await fetch(`${srvNoWs.url}/api/morning`);
    const getView = await getRes.json();
    assert.equal(getView.approval.allowed, false);
    assert.ok(getView.approval.reasons.includes('당일 실시간 구독 설정이 필요합니다.'));
    const postRes = await fetch(`${srvNoWs.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: valid.id }),
    });
    assert.equal(postRes.status, 400);
  } finally {
    await srvNoWs.close();
  }

  // 3) 구조화 차단·구 보고서 폴백·기존 구독 충돌·승인 후 감시 재개 통합 검증
  class StubSocket extends EventEmitter {
    send() {}
    pong() {}
    terminate() {
      this.emit('close');
    }
  }
  const inSession = Date.parse(day + 'T09:05:00+09:00');
  const srv = await startTestServer(store, kis, undefined, {
    config: { approvalKey: 'key', htsId: 'hts', session: { date: day, open: '09:00', close: '15:30', verified: true } },
    connect: () => new StubSocket() as any,
    now: () => inSession,
  });
  try {
    // (a) 구 저장 보고서(approvalBlocked 필드 없음, gaps 문자열만 존재) 하위 호환 차단
    const legacy = buildMorning(store, okConn, beforeOpen, [], ['장전 마감 후 열람용 보고서 · 당일 승인 불가']);
    delete legacy.approvalBlocked;
    delete legacy.approvalBlockReasons;
    store.saveMorning(kis.accountFingerprint(), legacy);
    const getLegacy = await (await fetch(`${srv.url}/api/morning`)).json();
    assert.equal(getLegacy.approval.allowed, false);
    assert.ok(getLegacy.approval.reasons.some((r: string) => r.includes('당일 승인 불가')));

    // (b) gaps 문구 없이 approvalBlocked boolean만 true여도 GET/POST 모두 차단
    const blocked = buildMorning(store, okConn, beforeOpen, [], []);
    blocked.approvalBlocked = true;
    blocked.approvalBlockReasons = ['구조화 차단 테스트 사유'];
    store.saveMorning(kis.accountFingerprint(), blocked);
    const blockedView = await (await fetch(`${srv.url}/api/morning`)).json();
    assert.equal(blockedView.approval.allowed, false);
    assert.ok(blockedView.approval.reasons.includes('구조화 차단 테스트 사유'));
    const postBlocked = await fetch(`${srv.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: blocked.id }),
    });
    assert.equal(postBlocked.status, 400);

    // (c) 정상 보고서 + 기존 개별 종목 실시간 구독 충돌 → GET allowed=false 및 POST 400
    const valid = buildMorning(store, okConn, beforeOpen, [], []);
    valid.candidates = [
      { code: '005930', name: '삼성전자', held: 0, closes: [], asOf: '20260130', reference: 70000, exit: 65000, limit: 100000, relativeVolume: 2 },
    ];
    store.saveMorning(kis.accountFingerprint(), valid);
    const startRes = await fetch(`${srv.url}/api/kis/realtime/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ code: '000660' }),
    });
    assert.equal(startRes.status, 200);
    const conflictView = await (await fetch(`${srv.url}/api/morning`)).json();
    assert.equal(conflictView.approval.allowed, false);
    assert.ok(conflictView.approval.reasons.some((r: string) => r.includes('기존 실시간 구독을 정지')));
    const conflictPost = await fetch(`${srv.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: valid.id }),
    });
    assert.equal(conflictPost.status, 400);

    // 기존 구독 정지 후 정상 승인 및 승인 후 감시 재개(200)
    await fetch(`${srv.url}/api/kis/realtime/stop`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: '{}',
    });
    const okView = await (await fetch(`${srv.url}/api/morning`)).json();
    assert.equal(okView.approval.allowed, true);
    assert.deepEqual(okView.approval.reasons, []);
    const approve1 = await fetch(`${srv.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: valid.id }),
    });
    assert.equal(approve1.status, 200);
    const resumeApprove = await fetch(`${srv.url}/api/morning/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-workbench': 'local', connection: 'close' },
      body: JSON.stringify({ id: valid.id }),
    });
    assert.equal(resumeApprove.status, 200);
  } finally {
    await srv.close();
    store.close();
  }
});

test('주말에는 기존 일요일 보고서를 열람할 수 있지만 생성은 저장 전에 차단한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const day = '2026-11-22';
  const now = Date.parse(day + 'T16:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const dir = mkdtempSync(join(tmpdir(), 'morning-weekend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.sqlite');
  const store = new Store(path);
  const db = new DatabaseSync(path, { readOnly: true });
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM morning_reports').get()!.n;
  const report = buildMorning(store, disconnectedConnection(false), now, [], []);
  store.saveMorning('unconfigured', report);
  store.approveMorning('unconfigured', day, report.id, report.createdAt);
  const before = count();
  const save = t.mock.method(store, 'saveMorning');
  const srv = await startTestServer(store, new KisClient({ key: '', secret: '', account: '', product: '' }), undefined, { now: () => now });
  try {
    const res = await fetch(srv.url + '/api/morning/generate', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench': 'local' }, body: '{}',
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /평일 공휴일.*차단 대상이 아닙니다/);
    assert.equal(save.mock.callCount(), 0);
    assert.equal(count(), before);
    const get = await fetch(srv.url + '/api/morning?day=' + day);
    assert.equal(get.status, 200);
    const result = await get.json();
    assert.equal(result.report.id, report.id);
    assert.equal(result.closeWarning, null);
  } finally {
    await srv.close();
    db.close();
    store.close();
  }
});

test('장후 마감 경고는 승인과 마감 시각·세션·결과에 따라 조회만 한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const day = '2026-11-23';
  const at = (time: string) => Date.parse(day + 'T' + time + ':00+09:00');
  let now = at('15:59');
  const store = new Store(':memory:');
  const report = buildMorning(store, disconnectedConnection(false), at('08:00'), [], []);
  report.cash = report.equity = 100;
  const kis = new KisClient({ key: 'fixture', secret: 'fixture', account: '12345678', product: '01' });
  const account = kis.accountFingerprint();
  const srv = await startTestServer(store, kis, undefined, {
    now: () => now,
    config: { approvalKey: '', htsId: '', session: { date: day, open: '09:00', close: '16:00', verified: true } },
  });
  const get = async (date = day) => {
    const response = await fetch(srv.url + '/api/morning?day=' + date);
    assert.equal(response.status, 200);
    return (await response.json()).closeWarning;
  };
  const save = t.mock.method(store, 'saveMorningClose');
  try {
    assert.equal(await get(), null);
    store.saveMorning(account, report);
    now = at('16:00');
    assert.equal(await get(), null);
    store.approveMorning(account, day, report.id, report.createdAt);
    now = at('15:59');
    assert.equal(await get(), null);
    now = at('16:00');
    assert.deepEqual(await get(), {
      missing: true, reason: 'missing', canClose: true, reasonCode: 'MISSING_CLOSE',
      reasons: ['장후 마감 기록이 없습니다.'],
    });
    now += 86400000;
    assert.deepEqual(await get(), {
      missing: true, reason: 'missing', canClose: false, reasonCode: 'PAST_TRADING_DAY',
      reasons: ['장후 마감 기록이 없습니다.', '해당 거래일의 수동 마감 기한이 지났습니다.'],
    });
    const next = buildMorning(store, disconnectedConnection(false), now, [], []);
    next.cash = next.equity = 100;
    store.saveMorning(account, next);
    store.approveMorning(account, next.day, next.id, next.createdAt);
    assert.deepEqual(await get(next.day), {
      missing: true, reason: 'missing', canClose: true, reasonCode: 'MISSING_CLOSE',
      reasons: ['장후 마감 기록이 없습니다.'],
    });
    const unconfirmedDay = '2027-01-04';
    now = Date.parse(`${unconfirmedDay}T16:00:00+09:00`);
    const unconfirmedReport = buildMorning(store, disconnectedConnection(false), Date.parse(`${unconfirmedDay}T08:00:00+09:00`), [], []);
    unconfirmedReport.cash = unconfirmedReport.equity = 100;
    store.saveMorning(account, unconfirmedReport);
    store.approveMorning(account, unconfirmedReport.day, unconfirmedReport.id, unconfirmedReport.createdAt);
    assert.deepEqual(await get(unconfirmedReport.day), {
      missing: true, reason: 'missing', canClose: false, reasonCode: 'MISSING_VERIFIED_SESSION',
      reasons: ['장후 마감 기록이 없습니다.', '당일 검증된 거래 세션이 없어 마감할 수 없습니다.'],
    });
    assert.equal(save.mock.callCount(), 0);
    now = at('16:00');
    const result = { at: new Date(now).toISOString(), equity: 100, change: 0, positions: [], predictions: [], difference: null, contribution: null };
    store.saveMorningClose(report.id, { ...result, hold: null });
    assert.deepEqual(await get(), {
      missing: true, reason: 'incomplete', canClose: true, reasonCode: 'MISSING_CLOSE',
      reasons: ['보유 유지 평가액이 없어 장후 마감이 미완성입니다.'],
    });
    store.saveMorningClose(report.id, { ...result, hold: 0 });
    assert.equal(await get(), null);
    assert.equal(save.mock.callCount(), 2);
  } finally {
    await srv.close();
    store.close();
  }
});

test('장후 수동 마감 차단 코드는 실행 모드·계좌 설정·장전 잔고의 이유를 반환한다', async () => {
  const { morningCloseWarning } = await import('../server/morning-close.ts');
  const store = new Store(':memory:');
  try {
    const now = Date.parse('2026-11-23T16:00:00+09:00');
    const report = buildMorning(store, disconnectedConnection(false), now, [], []);
    report.approvedAt = report.createdAt;
    for (const [dedicated, configured, cash, equity, code, message] of [
      [true, true, 100, 100, 'RESTRICTED_MODE', '일반 실행 모드에서만 마감할 수 있습니다.'],
      [false, false, 100, 100, 'UNCONFIGURED_ACCOUNT', 'KIS 모의 계좌 설정이 필요합니다.'],
      [false, true, null, 100, 'MISSING_BALANCE', '장전 잔고가 없어 마감할 수 없습니다.'],
      [false, true, 100, null, 'MISSING_BALANCE', '장전 잔고가 없어 마감할 수 없습니다.'],
    ] as const) {
      assert.deepEqual(morningCloseWarning({ ...report, cash, equity }, null, now, '16:00', dedicated, configured), {
        missing: true, reason: 'missing', canClose: false, reasonCode: code,
        reasons: ['장후 마감 기록이 없습니다.', message],
      });
    }
  } finally {
    store.close();
  }
});

test('UTC 금요일이어도 KST 토요일이면 POST 보고서 생성은 저장 전에 400을 반환한다', async (t) => {
  const { KisClient } = await import('../server/kis.ts');
  const store = new Store(':memory:');
  const now = Date.parse('2026-11-20T15:00:00Z');
  const save = t.mock.method(store, 'saveMorning');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' }, async () => { throw Error('fixture'); });
  const srv = await startTestServer(store, kis, undefined, { now: () => now });
  try {
    const response = await fetch(srv.url + '/api/morning/generate', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench': 'local' }, body: '{}',
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /주말에는 장전 보고서를 생성하지 않습니다/);
    assert.equal(save.mock.callCount(), 0);
  } finally {
    await srv.close();
    store.close();
  }
});

function schedulerGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const scenario of ['clock', 'sync', 'master', 'daily', 'expired'] as const) {
  test('장전 자동 스캔 창과 중복 수집 방지 · ' + scenario, async (t) => {
    const { KisClient } = await import('../server/kis.ts');
    const { MarketDataSync } = await import('../server/market-sync.ts');
    const day = '2026-11-23';
    const opening = Date.parse(day + 'T09:00:00+09:00');
    const minute = 60_000;
    let now = opening - 240 * minute;
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
    const previous = process.env.STOCK_MORNING_REPORT;
    process.env.STOCK_MORNING_REPORT = '1';
    t.after(() => {
      if (previous === undefined) delete process.env.STOCK_MORNING_REPORT;
      else process.env.STOCK_MORNING_REPORT = previous;
    });
    const store = new Store(':memory:');
    const kis = new KisClient({ key: 'fixture', secret: 'fixture', account: '12345678', product: '01' },
      async () => { throw Error('unexpected fixture request'); });
    // An approved report keeps the separate ten-minute reporting job idle at the boundary.
    const report = buildMorning(store, disconnectedConnection(false), now, [], []);
    store.saveMorning(kis.accountFingerprint(), report);
    store.approveMorning(kis.accountFingerprint(), day, report.id, report.createdAt);
    const scanGate = schedulerGate();
    const collect = t.mock.method(MorningScan.prototype, 'collect', () => scanGate.promise);
    let syncRunning = scenario === 'sync' || scenario === 'expired';
    t.mock.getter(MarketDataSync.prototype, 'running', () => syncRunning);
    const transportEntered = schedulerGate();
    const transportGate = schedulerGate();
    const httpFetch = fetch;
    t.mock.method(globalThis, 'fetch', async () => {
      transportEntered.resolve();
      await transportGate.promise;
      return new Response(null, { status: 503 });
    });
    t.mock.method(kis, 'dailyPage', async () => {
      transportEntered.resolve();
      await transportGate.promise;
      return [];
    });
    const srv = await startTestServer(store, kis, undefined, {
      now: () => now, config: { approvalKey: '', htsId: '', session: { date: day, open: '09:00', close: '15:30', verified: true } },
    });
    const tick = (minutes: number) => {
      now = opening - minutes * minute;
      t.mock.timers.tick(minute);
    };
    try {
      let pending: Promise<Response> | undefined;
      if (scenario === 'master' || scenario === 'daily') {
        const { run } = dailyFixture();
        store.saveDaily({ ...run, nextDate: run.from, captureDate: '20261123', coverageComplete: false });
        const path = scenario === 'master' ? 'master/refresh' : 'daily/step';
        pending = httpFetch(srv.url + '/api/data/' + path, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-workbench': 'local' },
          body: JSON.stringify({ id: run.id }),
        });
        await Promise.race([transportEntered.promise, pending.then(() => { throw Error('fixture transport was not reached'); })]);
      }
      if (scenario === 'clock') tick(241);
      else tick(240);
      assert.equal(collect.mock.callCount(), 0, '창 밖이거나 수집 중인 틱');
      syncRunning = false;
      transportGate.resolve();
      if (pending) assert.equal((await pending).status, 200);
      if (scenario === 'expired') {
        tick(10);
        tick(0);
        assert.equal(collect.mock.callCount(), 0);
        return;
      }
      tick(scenario === 'clock' ? 240 : 11);
      assert.equal(collect.mock.callCount(), 1, '첫 허용 틱');
      tick(10.5);
      scanGate.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      tick(10.25);
      assert.equal(collect.mock.callCount(), 1, '진행 중과 완료 후에도 당일 한 번');
    } finally {
      transportGate.resolve();
      scanGate.resolve();
      await srv.close();
      store.close();
    }
  });
}

const dartCutoff = Date.parse('2026-11-26T15:01:00Z');
const dartDay = '20261127';
const dartKey = 'fixture-key';
const dartRow = {
  rcept_no: '20261127000001', rcept_dt: dartDay, stock_code: ' 005930 ', corp_name: '삼성전자',
  report_nm: '[삼성전자] 정기공시', flr_nm: '담당자', rm: '유',
};
const dartEmpty = '금융감독원 DART · 현재 피드에서 기준 시각에 해당하는 항목 없음';
const dartFallback = '금융감독원 DART · OpenDART 폴백(todayRSS 최근 50건 제한)';
function dartPage(list: unknown[], total_page = 1) {
  return Response.json({ status: '000', total_page, list });
}

async function runDart(list: (url: URL, signal: AbortSignal) => Response | Promise<Response>,
  rss = () => new Response('<rss></rss>'), key = dartKey) {
  const pages: number[] = [], signals: AbortSignal[] = [];
  let rssCalls = 0;
  const { news, gaps } = await collectNews(dartCutoff, async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === 'opendart.fss.or.kr') {
      assert.equal(url.pathname, '/api/list.json');
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        crtfc_key: dartKey, bgn_de: dartDay, end_de: dartDay, page_count: '100', page_no: String(pages.length + 1),
      });
      pages.push(Number(url.searchParams.get('page_no')));
      signals.push(init!.signal!);
      return list(url, init!.signal!);
    }
    if (url.href === 'https://dart.fss.or.kr/api/todayRSS.xml') {
      rssCalls++;
      signals.push(init!.signal!);
      return rss();
    }
    return new Response('<rss></rss>');
  }, key);
  return { news, gaps: gaps.filter(g => g.startsWith('금융감독원')), pages, rssCalls, signals };
}

test('OpenDART는 KST 기준일의 상장사 유효 행만 수집하고 페이지 간 접수번호를 중복 제거한다', async () => {
  const result = await runDart(url => url.searchParams.get('page_no') === '1'
    ? dartPage([dartRow, ...[{ rcept_dt: '20261126' }, { stock_code: 'A05930' }, { rcept_no: '1' },
      { report_nm: '  ' }, { corp_name: null }].map(fields => ({ ...dartRow, rcept_no: '20261127000002', ...fields }))], 2)
    : dartPage([dartRow, { ...dartRow, rcept_no: '20261127000003', report_nm: '삼성전자 ' + '가'.repeat(600) }], 2));
  assert.deepEqual(result.pages, [1, 2]);
  assert.equal(result.rssCalls, 0);
  assert.deepEqual(result.gaps, []);
  assert.equal(result.news.length, 2);
  assert.deepEqual(result.news[0], {
    publisher: '금융감독원 DART', publishedAt: new Date(dartCutoff).toISOString(),
    title: '[삼성전자] 정기공시', summary: '삼성전자(005930) · [삼성전자] 정기공시 · 제출인 담당자 · 유',
    url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261127000001',
    stockCode: '005930',
  });
  assert.equal(result.news[1].title, ('[삼성전자] ' + '가'.repeat(600)).slice(0, 500));
  assert.equal(result.news[1].summary?.length, 420);
});

test('OpenDART 013은 RSS 호출 없이 정상 빈 결과, 빈 키와 공백 키는 기존 RSS 한 번', async () => {
  const empty = await runDart(() => Response.json({ status: '013' }));
  assert.deepEqual([empty.pages, empty.rssCalls, empty.gaps], [[1], 0, [dartEmpty]]);
  for (const key of ['', '  ']) {
    const rss = await runDart(() => { throw new Error(); }, undefined, key);
    assert.deepEqual([rss.pages, rss.rssCalls, rss.gaps], [[], 1, [dartEmpty]]);
  }
});

test('OpenDART 페이지 상한에 도달하면 5페이지 결과와 절단 사유를 보존한다', async () => {
  const result = await runDart(url => dartPage([{ ...dartRow, rcept_no: '2026112700000' + url.searchParams.get('page_no') }], 6));
  assert.deepEqual(result.pages, [1, 2, 3, 4, 5]);
  assert.equal(result.news.length, 5);
  assert.deepEqual(result.gaps, ['금융감독원 DART · OpenDART 페이지 상한 도달로 일부 공시 절단']);
  assert.equal(result.rssCalls, 0);
});

test('OpenDART 후속 장애 시 RSS와 기수집 행을 접수번호로 합치고 최초 요청의 예산을 공유한다', async () => {
  const rssItem = (receipt: string) => bokItem('RSS', 'https://dart.fss.or.kr/test?rcpNo=' + receipt, new Date(dartCutoff).toUTCString());
  const result = await runDart(url => url.searchParams.get('page_no') === '1'
    ? dartPage([dartRow], 2) : Response.json({ status: '020' }),
    () => new Response('<rss>' + rssItem(dartRow.rcept_no) + rssItem('20261127000002') + '</rss>'));
  assert.deepEqual(result.news.map(item => item.title), ['[삼성전자] 정기공시', 'RSS']);
  assert.deepEqual(result.gaps, [dartFallback]);
  assert.deepEqual(result.pages, [1, 2]);
  assert.equal(result.rssCalls, 1);
  assert.equal(new Set(result.signals).size, 1);
});

test('OpenDART 스트림이 1MiB를 초과하면 취소하고 RSS까지 실패해도 키와 요청 URL을 노출하지 않는다', async () => {
  let cancelled = 0;
  function oversized() {
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() { cancelled++; },
    }));
  }
  for (const list of [oversized, () => new Response('{'), () => new Response(null, { status: 503 }),
    (url: URL) => { throw new Error(url.href); }]) {
    const result = await runDart(list, oversized);
    assert.deepEqual(result.pages, [1]);
    assert.equal(result.rssCalls, 1);
    assert.deepEqual(result.news, []);
    assert.deepEqual(result.gaps, ['금융감독원 DART 자료 수집 실패']);
    assert.doesNotMatch(JSON.stringify(result), /fixture-key|crtfc_key|list\.json/);
  }
  assert.equal(cancelled, 5);
});

test('OpenDART 후속 스트림이 멈추면 7000ms 단일 신호로 취소하고 기수집 행을 보존한다', async t => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 7000);
    return controller.signal;
  });
  let cancelled = false;
  const result = await runDart(url => url.searchParams.get('page_no') === '1' ? dartPage([dartRow], 2) :
    new Response(new ReadableStream({
      pull() { setImmediate(() => controller.abort()); },
      cancel() { cancelled = true; },
    })));
  assert.ok(cancelled);
  assert.equal(result.news.length, 1);
  assert.equal(result.rssCalls, 0);
  assert.deepEqual(result.gaps, ['금융감독원 DART · OpenDART 시간 제한 도달로 일부 공시 절단']);
});
