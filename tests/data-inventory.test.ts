import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Store } from '../server/store.ts';
import { MarketData } from '../server/market-data.ts';
import { KisClient } from '../server/kis.ts';
import { dailyDetailSchema, dailyRunsSchema } from '../shared/data-inventory.ts';
import {
  evaluateMasterFreshness,
  MASTER_FRESHNESS_TTL_MS,
  MASTER_STALE_WARN_MS,
  masterUrl,
  type MasterState,
} from '../shared/market-data.ts';
import {
  MasterFreshnessBadge,
  resolveMasterHudTone,
  summarizeMasterFreshness,
} from '../src/components/MasterFreshnessStatus.tsx';
import { startTestServer } from './test-server.ts';

test('inventory GET contracts preserve an earlier successful collection after a later failure without contacting KIS', async () => {
  const store = new Store(':memory:'); let failed = false, calls = 0;
  const kis = new KisClient({ key: 'fixture-key', secret: 'fixture-secret', account: '00000000', product: '01' }, async url => {
    calls++;
    if (String(url).endsWith('/tokenP')) return Response.json({ access_token: 'fixture-token', expires_in: 86400 });
    if (failed) return new Response('', { status: 429 });
    return Response.json({ rt_cd: '0', output2: [{ stck_bsop_date: '20260102', stck_oprc: '100', stck_hgpr: '110', stck_lwpr: '90', stck_clpr: '105', acml_vol: '42' }] });
  }, 0);
  const service = new MarketData(store, kis);
  const config = { id: randomUUID(), code: '005930', from: '20260102', to: '20260102', adjustment: 'raw', calendar: { source: 'https://example.test/calendar', dates: ['20260102'] } };
  service.start(config); const success = await service.step(config.id);
  assert.ok(success.status.lastSuccessAt); failed = true;
  const later = service.start({ ...config, id: randomUUID() }); await service.step(later.id);
  const { url, close } = await startTestServer(store, kis);
  try {
    const beforeCalls = calls;
    const { runs } = dailyRunsSchema.parse(await (await fetch(`${url}/api/data/daily`)).json());
    assert.equal(runs[0].status.phase, 'error'); assert.equal(runs[0].status.lastSuccessAt, null);
    assert.equal(runs[1].status.lastSuccessAt, success.status.lastSuccessAt);
    const detail = dailyDetailSchema.parse(await (await fetch(`${url}/api/data/daily/${success.id}`)).json());
    assert.equal(detail.bars.length, 1); assert.equal(detail.bars[0].date, '20260102'); assert.equal(detail.run.adjustment, 'raw');
    assert.equal(calls, beforeCalls);
    assert.equal(dailyRunsSchema.safeParse({ runs: [{ ...success, source: 'synthetic' }] }).success, false);
    assert.equal(dailyDetailSchema.safeParse({ ...detail, bars: [{ ...detail.bars[0], collectedAt: 'bad date' }] }).success, false);
    const limited = dailyRunsSchema.parse(await (await fetch(`${url}/api/data/daily?limit=1`)).json());
    assert.equal(limited.runs.length, 1);
    assert.equal(limited.runs[0].id, later.id);
    assert.equal((await fetch(`${url}/api/data/daily?limit=999`)).status, 400);
  } finally { await close(); store.close(); }
});

test('sync inventory stores unconfigured skips and validates local POST and limits', async t => {
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-26T10:00:00+09:00')});
  const realFetch = globalThis.fetch;
  let externalCalls = 0;
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) => {
    if (new URL(url).hostname !== '127.0.0.1') { externalCalls++; throw Error('unexpected network'); }
    return realFetch(url,init);
  });
  const store = new Store(':memory:');
  const server = await startTestServer(store, new KisClient({key:'',secret:'',account:'',product:''}, async () => { throw Error('unexpected transport'); }));
  const url = server.url + '/api/data/sync';
  const post = (limit: number, header = 'local') => fetch(url, {method:'POST', headers:{'content-type':'application/json','x-workbench':header}, body:JSON.stringify({targetDate:'20261102',limit})});
  try {
    assert.equal((await post(1,'other')).status,403);
    assert.equal((await post(51)).status,400);
    const response = await post(1);
    assert.equal(response.status,200);
    assert.equal((await response.json()).reasonCode,'KIS_UNCONFIGURED');
    assert.equal((await fetch(url+'?limit=101')).status,400);
    const data = await (await fetch(url)).json();
    assert.equal(data.runs.length,1);
    assert.equal(data.active,null);
    assert.equal(data.latest.status,'skipped');
    assert.equal(data.latest.masterRefreshed,false);
    assert.equal(data.scopeNotice,'우선 범위 수집 기준(범위 밖 미검증)');
    const early = await fetch(url,{method:'POST',headers:{'x-workbench':'local','content-type':'application/json'},body:'{}'});
    assert.equal(early.status,200);
    assert.equal((await early.json()).reasonCode,'BEFORE_CLOSE_BUFFER');
    assert.equal(externalCalls,0);
  } finally { await server.close(); store.close(); }
});

test('issue #541: 마스터 신선도 SSOT(4일 주의 · 7일 만료) 경계 판정과 DataInventory HUD/카드 노후 경고 렌더링 검증', () => {
  assert.equal(MASTER_STALE_WARN_MS, 4 * 86_400_000);
  assert.equal(MASTER_FRESHNESS_TTL_MS, 7 * 86_400_000);

  const nowMs = Date.parse('2026-12-24T09:30:18.000Z');
  const isoAgo = (ms: number) => new Date(nowMs - ms).toISOString();

  // 경계값: 4일 정각 fresh / 4일+1ms warn / 7일 정각 warn / 7일+1ms expired / 무효·미래 unknown
  assert.equal(evaluateMasterFreshness(isoAgo(MASTER_STALE_WARN_MS), nowMs).phase, 'fresh');
  assert.equal(evaluateMasterFreshness(isoAgo(MASTER_STALE_WARN_MS + 1), nowMs).phase, 'warn');
  assert.equal(evaluateMasterFreshness(isoAgo(MASTER_FRESHNESS_TTL_MS), nowMs).phase, 'warn');
  assert.equal(evaluateMasterFreshness(isoAgo(MASTER_FRESHNESS_TTL_MS + 1), nowMs).phase, 'expired');
  assert.equal(evaluateMasterFreshness(null, nowMs).phase, 'unknown');
  assert.equal(evaluateMasterFreshness(isoAgo(1_000), null).phase, 'unknown');
  assert.equal(evaluateMasterFreshness(new Date(nowMs + 1_000).toISOString(), nowMs).phase, 'unknown');

  const makeSource = (exchange: 'KOSPI' | 'KOSDAQ', lastSuccessAt: string | null): MasterState => ({
    exchange,
    source: masterUrl(exchange),
    phase: 'ready',
    observedAt: new Date(nowMs).toISOString(),
    lastSuccessAt,
    error: null,
    sha256: 'a'.repeat(64),
    count: 1000,
  });

  // 1) 3일 경과(신선): 경고 배지 미렌더 + HUD 톤 정상('')
  const freshSources = [
    makeSource('KOSPI', isoAgo(3 * 86_400_000)),
    makeSource('KOSDAQ', isoAgo(3 * 86_400_000)),
  ];
  const freshSummary = summarizeMasterFreshness(freshSources, nowMs);
  assert.equal(freshSummary.hasWarn, false);
  assert.equal(freshSummary.hasExpired, false);
  assert.deepEqual(freshSummary.hudWarnings, []);
  assert.equal(
    resolveMasterHudTone({
      masterKnown: true,
      hasErrorSource: false,
      hasMissingExchanges: false,
      hasHalted: false,
      hasLiquidation: false,
      hasRemoved: false,
      hasUnknownFlags: false,
      hasExpiredFreshness: freshSummary.hasExpired,
      hasWarnFreshness: freshSummary.hasWarn,
    }),
    '',
  );
  assert.equal(
    renderToStaticMarkup(
      React.createElement(MasterFreshnessBadge, {
        exchange: 'KOSPI',
        freshness: freshSummary.byExchange.KOSPI,
      }),
    ),
    '',
  );

  // 2) 5일 경과(4일 초과 주의): warn 배지 렌더 + HUD 톤 tone-warn
  const warnSources = [
    makeSource('KOSPI', isoAgo(5 * 86_400_000)),
    makeSource('KOSDAQ', isoAgo(2 * 86_400_000)),
  ];
  const warnSummary = summarizeMasterFreshness(warnSources, nowMs);
  assert.equal(warnSummary.hasWarn, true);
  assert.equal(warnSummary.hasExpired, false);
  assert.match(warnSummary.hudWarnings[0] ?? '', /노후 주의 \(KOSPI 5일 경과\)/);
  assert.equal(warnSummary.healthAxisSuffix, ' · 노후 주의(4일 초과)');
  assert.equal(
    resolveMasterHudTone({
      masterKnown: true,
      hasErrorSource: false,
      hasMissingExchanges: false,
      hasHalted: false,
      hasLiquidation: false,
      hasRemoved: false,
      hasUnknownFlags: false,
      hasExpiredFreshness: warnSummary.hasExpired,
      hasWarnFreshness: warnSummary.hasWarn,
    }),
    'tone-warn',
  );
  const warnHtml = renderToStaticMarkup(
    React.createElement(MasterFreshnessBadge, {
      exchange: 'KOSPI',
      freshness: warnSummary.byExchange.KOSPI,
    }),
  );
  assert.match(warnHtml, /data-pill--warn/);
  assert.match(warnHtml, /role="status"/);
  assert.match(warnHtml, /노후 주의 · 4일 초과 \(5일 경과\)/);

  // 3) 14일 경과(7일 초과 만료 · #541 재현 조건): danger 배지 + HUD 톤 tone-danger + 차기 장전 후보 제외 문구
  const expiredSources = [
    makeSource('KOSPI', '2026-12-10T09:30:18.000Z'),
    makeSource('KOSDAQ', '2026-12-10T09:30:18.000Z'),
  ];
  const expiredSummary = summarizeMasterFreshness(expiredSources, nowMs);
  assert.equal(expiredSummary.hasExpired, true);
  assert.equal(expiredSummary.hasWarn, false);
  assert.match(
    expiredSummary.hudWarnings[0] ?? '',
    /7일 신선도 초과 · 차기 장전 후보 제외 \(KOSPI 14일 경과, KOSDAQ 14일 경과\)/,
  );
  assert.equal(expiredSummary.healthAxisSuffix, ' · 7일 신선도 초과 · 차기 장전 후보 제외');
  assert.equal(
    resolveMasterHudTone({
      masterKnown: true,
      hasErrorSource: false,
      hasMissingExchanges: false,
      hasHalted: false,
      hasLiquidation: false,
      hasRemoved: false,
      hasUnknownFlags: false,
      hasExpiredFreshness: expiredSummary.hasExpired,
      hasWarnFreshness: expiredSummary.hasWarn,
    }),
    'tone-danger',
  );
  const expiredHtml = renderToStaticMarkup(
    React.createElement(MasterFreshnessBadge, {
      exchange: 'KOSPI',
      freshness: expiredSummary.byExchange.KOSPI,
    }),
  );
  assert.match(expiredHtml, /data-pill--danger/);
  assert.match(expiredHtml, /role="alert"/);
  assert.match(expiredHtml, /7일 신선도 초과 · 차기 장전 후보 제외 \(14일 경과\)/);
  assert.match(expiredHtml, /정규 개장 시각\(통상 09:00 KST\) 기준 7일 초과/);

  // 4) 기준 시각 무효(validServerNow=null) 시 오탐 경고 차단
  const unknownSummary = summarizeMasterFreshness(expiredSources, null);
  assert.equal(unknownSummary.hasExpired, false);
  assert.equal(unknownSummary.hasWarn, false);
  assert.equal(
    renderToStaticMarkup(
      React.createElement(MasterFreshnessBadge, {
        exchange: 'KOSPI',
        freshness: unknownSummary.byExchange.KOSPI,
      }),
    ),
    '',
  );
});
