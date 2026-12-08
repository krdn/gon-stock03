import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../server/store.ts';
import { makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData, MarketDataClosedError } from '../server/market-data.ts';
import { MarketDataSync } from '../server/market-sync.ts';
import {
  DEFAULT_ZIP_EXTRACT_LIMITS,
  ZipExtractError,
  extractZipEntry,
} from '../server/zip-extract.ts';
import { startTestServer } from './test-server.ts';

interface ZipBuilderEntry {
  name: string;
  data: Buffer;
  method?: number;
  flags?: number;
  dataDescriptor?: 'none' | 'with-sig' | 'without-sig';
  externalFileAttributes?: number;
  versionMadeBy?: number;
  overrideCrc32?: number;
  overrideCompSize?: number;
  overrideUncompSize?: number;
  overrideLfhCrc32?: number;
  overrideLfhCompSize?: number;
  overrideLfhUncompSize?: number;
  overrideLfhName?: string;
  overrideLfhMethod?: number;
  overrideLfhFlags?: number;
  overrideCompressedData?: Buffer;
  cdExtra?: Buffer;
  lfhExtra?: Buffer;
  diskNumberStart?: number;
}

interface ZipBuilderOptions {
  comment?: string;
  eocdDiskNumber?: number;
  eocdCdStartDisk?: number;
  eocdEntriesOnDisk?: number;
  eocdTotalEntries?: number;
  prependEocd64Locator?: boolean;
}

/**
 * 단위 테스트용 PKZIP 바이너리 빌더.
 * 정상(stored/deflate/data-descriptor/코멘트) 및 비정상(손상/Zip Bomb/Zip Slip/Zip64/암호화 등) 케이스를 정밀 생성한다.
 */
function buildZipArchive(entries: ZipBuilderEntry[], opts: ZipBuilderOptions = {}): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const descriptorMode = entry.dataDescriptor ?? 'none';
    const baseFlags = (entry.flags ?? 0) | (descriptorMode !== 'none' ? 0x0008 : 0);
    const lfhFlags = entry.overrideLfhFlags ?? baseFlags;
    const rawCompressed =
      entry.overrideCompressedData ??
      (method === 0 ? entry.data : method === 8 ? deflateRawSync(entry.data) : entry.data);
    const actualCrc = crc32(entry.data) >>> 0;
    const cdCrc = entry.overrideCrc32 ?? actualCrc;
    const cdCompSize = entry.overrideCompSize ?? rawCompressed.length;
    const cdUncompSize = entry.overrideUncompSize ?? entry.data.length;

    const cdNameBuf = Buffer.from(entry.name, 'utf8');
    const lfhNameBuf = Buffer.from(entry.overrideLfhName ?? entry.name, 'utf8');
    const lfhExtra = entry.lfhExtra ?? Buffer.alloc(0);
    const cdExtra = entry.cdExtra ?? Buffer.alloc(0);

    const lfh = Buffer.alloc(30 + lfhNameBuf.length + lfhExtra.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(lfhFlags, 6);
    lfh.writeUInt16LE(entry.overrideLfhMethod ?? method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(
      entry.overrideLfhCrc32 ?? (descriptorMode !== 'none' ? 0 : cdCrc),
      14,
    );
    lfh.writeUInt32LE(
      entry.overrideLfhCompSize ?? (descriptorMode !== 'none' ? 0 : cdCompSize),
      18,
    );
    lfh.writeUInt32LE(
      entry.overrideLfhUncompSize ?? (descriptorMode !== 'none' ? 0 : cdUncompSize),
      22,
    );
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);
    lfhNameBuf.copy(lfh, 30);
    lfhExtra.copy(lfh, 30 + lfhNameBuf.length);

    let ddBuf = Buffer.alloc(0);
    if (descriptorMode === 'with-sig') {
      ddBuf = Buffer.alloc(16);
      ddBuf.writeUInt32LE(0x08074b50, 0);
      ddBuf.writeUInt32LE(cdCrc, 4);
      ddBuf.writeUInt32LE(cdCompSize, 8);
      ddBuf.writeUInt32LE(cdUncompSize, 12);
    } else if (descriptorMode === 'without-sig') {
      ddBuf = Buffer.alloc(12);
      ddBuf.writeUInt32LE(cdCrc, 0);
      ddBuf.writeUInt32LE(cdCompSize, 4);
      ddBuf.writeUInt32LE(cdUncompSize, 8);
    }

    const cd = Buffer.alloc(46 + cdNameBuf.length + cdExtra.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.versionMadeBy ?? (3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(baseFlags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(cdCrc, 16);
    cd.writeUInt32LE(cdCompSize, 20);
    cd.writeUInt32LE(cdUncompSize, 24);
    cd.writeUInt16LE(cdNameBuf.length, 28);
    cd.writeUInt16LE(cdExtra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(entry.diskNumberStart ?? 0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((entry.externalFileAttributes ?? (0o100644 << 16)) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdNameBuf.copy(cd, 46);
    cdExtra.copy(cd, 46 + cdNameBuf.length);

    localParts.push(lfh, rawCompressed, ddBuf);
    cdParts.push(cd);
    offset += lfh.length + rawCompressed.length + ddBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd64Locator = opts.prependEocd64Locator
    ? (() => {
        const b = Buffer.alloc(20);
        b.writeUInt32LE(0x07064b50, 0);
        return b;
      })()
    : Buffer.alloc(0);

  const commentBuf = Buffer.from(opts.comment ?? '', 'utf8');
  const eocd = Buffer.alloc(22 + commentBuf.length);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.eocdDiskNumber ?? 0, 4);
  eocd.writeUInt16LE(opts.eocdCdStartDisk ?? 0, 6);
  eocd.writeUInt16LE(opts.eocdEntriesOnDisk ?? entries.length, 8);
  eocd.writeUInt16LE(opts.eocdTotalEntries ?? entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  commentBuf.copy(eocd, 22);

  return Buffer.concat([...localParts, cdBuf, eocd64Locator, eocd]);
}

function rawHttpGet(
  port: number,
  path: string,
  method = 'GET',
  headers: Record<string, string> = {},
): Promise<{ status: number | undefined; headers: import('node:http').IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: { Host: `127.0.0.1:${port}`, ...headers },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// ============================================================================
// 1. 무부하 헬스체크 (/api/healthz, /api/readyz)
// ============================================================================

test('1. /api/healthz 및 /api/readyz는 무헤더 로컬 프로브·no-store·민감정보 0·종료/DB 닫힘 Fail-Closed를 보장한다', async () => {
  const store = new Store(':memory:');
  let brokerCalls = 0;
  const kis = new KisClient(
    {
      key: 'secret-app-key-347',
      secret: 'secret-app-secret-347',
      account: '50123456',
      product: '01',
    },
    async () => {
      brokerCalls++;
      throw new Error('Unexpected KIS API call during health probe');
    },
  );
  const { server, port, close } = await startTestServer(store, kis);
  const initialRevision = store.read().revision;

  try {
    // 로컬 무헤더(Origin/X-Workbench/Content-Type 없음) GET · HEAD 프로브
    const hGet = await rawHttpGet(port, '/api/healthz', 'GET');
    assert.equal(hGet.status, 200);
    assert.equal(hGet.headers['cache-control'], 'no-store');
    assert.equal(hGet.headers['x-content-type-options'], 'nosniff');
    assert.equal(hGet.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
    assert.deepEqual(JSON.parse(hGet.body), { ok: true, status: 'alive' });

    const hHead = await rawHttpGet(port, '/api/healthz', 'HEAD');
    assert.equal(hHead.status, 200);
    assert.equal(hHead.headers['cache-control'], 'no-store');
    assert.equal(hHead.body, '');

    const rGet = await rawHttpGet(port, '/api/readyz', 'GET');
    assert.equal(rGet.status, 200);
    assert.equal(rGet.headers['cache-control'], 'no-store');
    assert.equal(rGet.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
    assert.deepEqual(JSON.parse(rGet.body), { ok: true, status: 'ready' });

    const rHead = await rawHttpGet(port, '/api/readyz', 'HEAD');
    assert.equal(rHead.status, 200);
    assert.equal(rHead.body, '');

    // 비허용 메서드(POST)는 405, 교차 출처/외부 Host는 기존 정책대로 403
    const postHealth = await rawHttpGet(port, '/api/healthz', 'POST', {
      'Content-Type': 'application/json',
      'X-Workbench': 'local',
    });
    assert.equal(postHealth.status, 405);
    const postReady = await rawHttpGet(port, '/api/readyz', 'POST', {
      'Content-Type': 'application/json',
      'X-Workbench': 'local',
    });
    assert.equal(postReady.status, 405);

    const foreignHost = await rawHttpGet(port, '/api/healthz', 'GET', { Host: `evil.test:${port}` });
    assert.equal(foreignHost.status, 403);
    const crossSite = await rawHttpGet(port, '/api/readyz', 'GET', { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(crossSite.status, 403);

    // 민감 정보·계좌번호·운영 IP 미노출 및 외부 KIS 호출·DB 쓰기 0건 검증
    for (const payload of [hGet.body, rGet.body]) {
      for (const forbidden of ['secret-app-key-347', 'secret-app-secret-347', '50123456', '192.168.0.5']) {
        assert.ok(!payload.includes(forbidden), `응답에 민감정보(${forbidden})가 포함되면 안 됩니다`);
      }
    }
    assert.equal(brokerCalls, 0);
    assert.equal(store.read().revision, initialRevision);

    // Store가 닫히면 liveness는 200 유지, readiness는 503 Fail-Closed
    store.close();
    const hAfterDbClose = await rawHttpGet(port, '/api/healthz', 'GET');
    assert.equal(hAfterDbClose.status, 200);
    assert.deepEqual(JSON.parse(hAfterDbClose.body), { ok: true, status: 'alive' });

    const rAfterDbClose = await rawHttpGet(port, '/api/readyz', 'GET');
    assert.equal(rAfterDbClose.status, 503);
    assert.equal(rAfterDbClose.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(rAfterDbClose.body), {
      ok: false,
      status: 'not_ready',
      reason: 'store_closed',
    });

    // 서버 종료 시작(shutdownGracefully) 후에는 healthz/readyz 모두 503
    await server.shutdownGracefully(500);
    const hShutting = await rawHttpGet(port, '/api/healthz', 'GET');
    assert.equal(hShutting.status, 503);
    assert.deepEqual(JSON.parse(hShutting.body), { ok: false, status: 'shutting_down' });

    const rShutting = await rawHttpGet(port, '/api/readyz', 'GET');
    assert.equal(rShutting.status, 503);
    assert.deepEqual(JSON.parse(rShutting.body), {
      ok: false,
      status: 'not_ready',
      reason: 'shutting_down',
    });
    assert.equal(brokerCalls, 0);
  } finally {
    await close();
    store.close();
  }
});

test('1-b. Store.checkReady() 내부 catch 분기와 /api/readyz가 SQLite 읽기 예외 시 스택트레이스 없이 503 store_unreadable로 Fail-Closed한다', async (t) => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
  const { port, close } = await startTestServer(store, kis);
  try {
    // 비플라시보: Store.checkReady() 메서드 자체가 아니라 내부 db.prepare를 실패시켜 실제 catch 분기 실행을 검증한다.
    const internalDb = (store as unknown as { db: { prepare: (sql: string) => unknown } }).db;
    const prepareMock = t.mock.method(internalDb, 'prepare', () => {
      throw new Error('SQLITE_CORRUPT: /home/gon/secret/path/workspace.sqlite');
    });

    const directReady = store.checkReady();
    assert.deepEqual(directReady, { ok: false, reason: 'store_unreadable' });

    const res = await rawHttpGet(port, '/api/readyz', 'GET');
    assert.equal(res.status, 503);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      status: 'not_ready',
      reason: 'store_unreadable',
    });
    assert.ok(!res.body.includes('SQLITE_CORRUPT'));
    assert.ok(!res.body.includes('/home/gon'));
    assert.ok(prepareMock.mock.callCount() >= 2);
  } finally {
    await close();
    store.close();
  }
});

// ============================================================================
// 2. MarketDataSync.close() 및 server/http.ts 종료 훅 연결
// ============================================================================

test('2. MarketDataSync.close()는 멱등이며 종료 후 지연 완료·실패 작업이 닫힌 Store에 쓰기를 시도하지 않는다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-26T16:00:00+09:00') });
  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: new Date().toISOString(),
      sha256: 'a'.repeat(64),
      rows: [
        {
          code: '069500',
          exchange: 'KOSPI',
          kind: 'etf',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          group: 'EF',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);

  let releaseDaily!: () => void;
  const dailyGate = new Promise<void>((resolve) => {
    releaseDaily = resolve;
  });
  let dailyReached = false;
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 3600 });
      }
      dailyReached = true;
      await dailyGate;
      return Response.json({
        rt_cd: '0',
        output2: [
          {
            stck_bsop_date: '20261126',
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
  const market = new MarketData(store, kis);
  const sync = new MarketDataSync(store, kis, market, () => false);

  let writesAfterClose = 0;
  let storeClosed = false;
  const origSaveSync = store.saveSync.bind(store);
  const origSaveDaily = store.saveDaily.bind(store);
  const origSaveMasters = store.saveMasters.bind(store);
  t.mock.method(store, 'saveSync', (...args: Parameters<Store['saveSync']>) => {
    if (storeClosed) writesAfterClose++;
    return origSaveSync(...args);
  });
  t.mock.method(store, 'saveDaily', (...args: Parameters<Store['saveDaily']>) => {
    if (storeClosed) writesAfterClose++;
    return origSaveDaily(...args);
  });
  t.mock.method(store, 'saveMasters', (...args: Parameters<Store['saveMasters']>) => {
    if (storeClosed) writesAfterClose++;
    return origSaveMasters(...args);
  });

  const started = sync.start({ trigger: 'manual', targetDate: '20261126', includeMaster: false });
  assert.equal(started.code, 202);
  assert.equal(sync.running, true);

  // 비동기 일봉 조회 진입까지 대기
  for (let i = 0; !dailyReached && i < 100; i++) {
    await delay(5);
  }
  assert.equal(dailyReached, true);

  // close() 멱등 호출 후 store.close() 실행
  sync.close();
  sync.close();
  assert.equal(sync.running, false);

  storeClosed = true;
  store.close();

  // close() 이후 신규 start()는 Store 쓰기 없이 503 반환
  const afterCloseStart = sync.start({ trigger: 'manual', targetDate: '20261126', includeMaster: false });
  assert.equal(afterCloseStart.code, 503);
  assert.equal(afterCloseStart.body.reasonCode, 'SERVER_SHUTTING_DOWN');

  // 종료·store.close 이후 뒤늦게 KIS 응답이 도착해도 닫힌 Store에 쓰기 0건
  releaseDaily();
  await sync.waitForIdle();
  assert.equal(writesAfterClose, 0);
});

test('2-b. server.stopAndCloseStore()가 store.close() 이전에 MarketDataSync.close()를 호출해 지연 응답 시 닫힌 Store 쓰기를 0건으로 차단한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-26T16:00:00+09:00') });
  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: new Date().toISOString(),
      sha256: 'b'.repeat(64),
      rows: [
        {
          code: '069500',
          exchange: 'KOSPI',
          kind: 'etf',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          group: 'EF',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);

  let releaseFetch!: () => void;
  const fetchGate = new Promise<void>((resolve) => {
    releaseFetch = resolve;
  });
  let reachedKis = false;
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 3600 });
      }
      reachedKis = true;
      await fetchGate;
      throw new Error('late network error after shutdown');
    },
    0,
  );

  const server = makeServer(store, kis, [0]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let storeWritesAfterShutdown = 0;
  let closedNow = false;
  const origSaveSync = store.saveSync.bind(store);
  const origSaveDaily = store.saveDaily.bind(store);
  const origStoreClose = store.close.bind(store);
  t.mock.method(store, 'saveSync', (...args: Parameters<Store['saveSync']>) => {
    if (closedNow) storeWritesAfterShutdown++;
    return origSaveSync(...args);
  });
  t.mock.method(store, 'saveDaily', (...args: Parameters<Store['saveDaily']>) => {
    if (closedNow) storeWritesAfterShutdown++;
    return origSaveDaily(...args);
  });
  t.mock.method(store, 'close', (...args: Parameters<Store['close']>) => {
    closedNow = true;
    return origStoreClose(...args);
  });

  const res = await fetch(`${baseUrl}/api/data/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
    body: JSON.stringify({ trigger: 'manual', targetDate: '20261126', includeMaster: false }),
  });
  assert.equal(res.status, 202);
  await res.text();

  for (let i = 0; !reachedKis && i < 100; i++) {
    await delay(5);
  }
  assert.equal(reachedKis, true);

  // KIS 응답이 타임아웃 이후까지 보류되어도 stopAndCloseStore는 sync.close() -> store.close() 순서로 종료를 마친다.
  const stopRes = await server.stopAndCloseStore(150);
  assert.equal(stopRes.steps.includes('stop_accepting_and_workers'), true);
  assert.equal(store.isOpen, false);

  // stopAndCloseStore 이후 지연 실패가 도착해도 닫힌 Store에 쓰기·예외 누수 0건
  releaseFetch();
  await delay(30);
  assert.equal(storeWritesAfterShutdown, 0);
});

test('2-c. server.stopAndCloseStore() 중 다중 종목 동기화가 중단되면 잔여 종목 호출·후속 쓰기 없이 ok=true로 드레인 완료된다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-26T16:00:00+09:00') });
  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: new Date().toISOString(),
      sha256: 'c'.repeat(64),
      rows: ['069500', '229200', '005930'].map((code) => ({
        code,
        exchange: 'KOSPI' as const,
        kind: code === '005930' ? ('stock' as const) : ('etf' as const),
        isin: 'KR7069500007',
        name: code,
        group: code === '005930' ? 'ST' : 'EF',
        tradingHalted: false,
        liquidation: false,
      })),
    },
  ]);

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const requestedCodes: string[] = [];
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async (url) => {
      if (String(url).endsWith('/tokenP')) {
        return Response.json({ access_token: 'tok', expires_in: 3600 });
      }
      const code = new URL(String(url)).searchParams.get('FID_INPUT_ISCD') ?? '';
      requestedCodes.push(code);
      if (requestedCodes.length === 1) {
        await firstGate;
      }
      return Response.json({
        rt_cd: '0',
        output2: [
          {
            stck_bsop_date: '20261126',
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

  const server = makeServer(store, kis, [0]);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let storeWritesAfterClose = 0;
  let storeClosed = false;
  const origSaveSync = store.saveSync.bind(store);
  const origSaveDaily = store.saveDaily.bind(store);
  const origSaveMasters = store.saveMasters.bind(store);
  const origStoreClose = store.close.bind(store);
  t.mock.method(store, 'saveSync', (...args: Parameters<Store['saveSync']>) => {
    if (storeClosed) storeWritesAfterClose++;
    return origSaveSync(...args);
  });
  t.mock.method(store, 'saveDaily', (...args: Parameters<Store['saveDaily']>) => {
    if (storeClosed) storeWritesAfterClose++;
    return origSaveDaily(...args);
  });
  t.mock.method(store, 'saveMasters', (...args: Parameters<Store['saveMasters']>) => {
    if (storeClosed) storeWritesAfterClose++;
    return origSaveMasters(...args);
  });
  t.mock.method(store, 'close', (...args: Parameters<Store['close']>) => {
    storeClosed = true;
    return origStoreClose(...args);
  });

  const res = await fetch(`${baseUrl}/api/data/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
    body: JSON.stringify({ trigger: 'manual', targetDate: '20261126', includeMaster: false }),
  });
  assert.equal(res.status, 202);
  await res.text();

  for (let i = 0; requestedCodes.length === 0 && i < 100; i++) {
    await delay(5);
  }
  assert.deepEqual(requestedCodes, ['069500']);

  const stopPromise = server.stopAndCloseStore(1_500);
  await delay(20);
  releaseFirst();
  const stopRes = await stopPromise;
  await delay(20);
  assert.equal(stopRes.ok, true, `stopAndCloseStore failed: ${JSON.stringify(stopRes)}`);
  assert.equal(stopRes.drained, true);
  assert.equal(store.isOpen, false);
  // sync.close()로 인해 2·3번째 종목(229200, 005930) 수집으로 진행하지 않으며 닫힌 Store 쓰기도 0건이다.
  assert.deepEqual(requestedCodes, ['069500']);
  assert.equal(storeWritesAfterClose, 0);
});

test('2-d. includeMaster=false 경로에서도 MarketData.step()이 dailyPage에 AbortSignal을 전달하고 close() 시 즉시 abort 및 waitForIdle 후 닫힌 Store 쓰기 0건을 보장한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-26T16:00:00+09:00') });
  const store = new Store(':memory:');
  store.saveMasters([
    {
      exchange: 'KOSPI',
      source: 'fixture',
      collectedAt: new Date().toISOString(),
      sha256: 'd'.repeat(64),
      rows: [
        {
          code: '069500',
          exchange: 'KOSPI',
          kind: 'etf',
          isin: 'KR7069500007',
          name: 'KODEX 200',
          group: 'EF',
          tradingHalted: false,
          liquidation: false,
        },
      ],
    },
  ]);

  let capturedSignal: AbortSignal | undefined;
  let releaseDaily!: () => void;
  const dailyGate = new Promise<void>((resolve) => {
    releaseDaily = resolve;
  });
  const kis = new KisClient(
    { key: 'k', secret: 's', account: '00000000', product: '01' },
    async () => Response.json({ access_token: 'tok', expires_in: 3600 }),
    0,
  );
  t.mock.method(kis, 'dailyPage', async (_input: unknown, _from: string, _to: string, signal?: AbortSignal) => {
    capturedSignal = signal;
    await dailyGate;
    return [];
  });

  const market = new MarketData(store, kis);
  const sync = new MarketDataSync(store, kis, market, () => false);

  let writesAfterClose = 0;
  let storeClosed = false;
  const origSaveSync = store.saveSync.bind(store);
  const origSaveDaily = store.saveDaily.bind(store);
  const origSaveMasters = store.saveMasters.bind(store);
  t.mock.method(store, 'saveSync', (...args: Parameters<Store['saveSync']>) => {
    if (storeClosed) writesAfterClose++;
    return origSaveSync(...args);
  });
  t.mock.method(store, 'saveDaily', (...args: Parameters<Store['saveDaily']>) => {
    if (storeClosed) writesAfterClose++;
    return origSaveDaily(...args);
  });
  t.mock.method(store, 'saveMasters', (...args: Parameters<Store['saveMasters']>) => {
    if (storeClosed) writesAfterClose++;
    return origSaveMasters(...args);
  });

  const started = sync.start({ trigger: 'manual', targetDate: '20261126', includeMaster: false });
  assert.equal(started.code, 202);

  for (let i = 0; !capturedSignal && i < 100; i++) {
    await delay(5);
  }
  assert.ok(capturedSignal, 'dailyPage에 AbortSignal이 전달되어야 합니다');
  assert.equal(capturedSignal.aborted, false);

  sync.close();
  assert.equal(capturedSignal.aborted, true, 'close() 시 진행 중 dailyPage signal이 즉시 abort되어야 합니다');

  storeClosed = true;
  store.close();
  releaseDaily();
  await sync.waitForIdle();
  assert.equal(writesAfterClose, 0);
});

test('2-e. market.close() 단독 호출 이후 Fail-Open 오기록·HTTP 200 빈 응답을 차단하고 MarketDataClosedError/503으로 거부한다', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-26T16:00:00+09:00') });

  // 1) 직접 호출 및 sync.close() 없는 market.close() 시 masterRefreshed 미오염 검증
  const store1 = new Store(':memory:');
  try {
    let capturedStepSignal: AbortSignal | undefined;
    let releaseStep!: () => void;
    const stepGate = new Promise<void>((resolve) => {
      releaseStep = resolve;
    });
    const kis1 = new KisClient(
      { key: 'k', secret: 's', account: '00000000', product: '01' },
      async () => Response.json({ access_token: 'tok', expires_in: 3600 }),
      0,
    );
    t.mock.method(kis1, 'dailyPage', async (_input: unknown, _from: string, _to: string, signal?: AbortSignal) => {
      capturedStepSignal = signal;
      await stepGate;
      return [];
    });
    const market1 = new MarketData(store1, kis1);
    const sync1 = new MarketDataSync(store1, kis1, market1, () => false);

    // step() 진행 중 market.close() → signal.aborted === true + MarketDataClosedError reject
    const dailyRun = market1.start({
      id: '00000000-0000-4000-8000-000000000347',
      code: '069500',
      from: '20261120',
      to: '20261126',
      adjustment: 'raw',
    });
    const stepPromise = market1.step(dailyRun.id);
    for (let i = 0; !capturedStepSignal && i < 100; i++) {
      await delay(5);
    }
    assert.ok(capturedStepSignal);
    assert.equal(capturedStepSignal.aborted, false);

    market1.close();
    assert.equal(capturedStepSignal.aborted, true);
    releaseStep();
    await assert.rejects(
      stepPromise,
      (err: unknown) => err instanceof MarketDataClosedError && err.code === 'MARKET_DATA_CLOSED',
    );

    // market.close() 이후 직접 호출 모두 Fail-Closed 예외
    await assert.rejects(
      () => market1.syncMastersAtomic('sync-after-close'),
      (err: unknown) => err instanceof MarketDataClosedError && err.code === 'MARKET_DATA_CLOSED',
    );
    assert.throws(
      () => market1.refreshMaster(),
      (err: unknown) => err instanceof MarketDataClosedError && err.code === 'MARKET_DATA_CLOSED',
    );
    assert.throws(
      () =>
        market1.start({
          id: '00000000-0000-4000-8000-000000000348',
          code: '069500',
          from: '20261120',
          to: '20261126',
          adjustment: 'raw',
        }),
      (err: unknown) => err instanceof MarketDataClosedError && err.code === 'MARKET_DATA_CLOSED',
    );
    await assert.rejects(
      () => market1.step(dailyRun.id),
      (err: unknown) => err instanceof MarketDataClosedError && err.code === 'MARKET_DATA_CLOSED',
    );

    // sync.close() 없이 market.close()만 된 상태에서 includeMaster: true 실행 시 masterRefreshed=true 오기록 금지
    const started = sync1.start({ trigger: 'manual', targetDate: '20261126', includeMaster: true });
    assert.equal(started.code, 202);
    await sync1.waitForIdle();
    const latestRun = store1.syncRuns(1, true)[0];
    assert.ok(latestRun);
    assert.equal(latestRun.masterRefreshed, false, '닫힌 MarketData에서 masterRefreshed=true가 오기록되면 안 됩니다');
    assert.equal(latestRun.status, 'failed');
    assert.equal(latestRun.reasonCode, 'MARKET_DATA_CLOSED');
  } finally {
    store1.close();
  }

  // 2) HTTP 라우트: shutdownGracefully(market.close()) 이후 503 Service Unavailable + Cache-Control: no-store + 내부 스택 미노출
  const store2 = new Store(':memory:');
  const kis2 = new KisClient({ key: '', secret: '', account: '', product: '' });
  const { server, port, close } = await startTestServer(store2, kis2);
  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    await server.shutdownGracefully(500);

    const endpoints: Array<{ path: string; body: Record<string, unknown> }> = [
      { path: '/api/data/master/refresh', body: {} },
      {
        path: '/api/data/daily',
        body: {
          id: '00000000-0000-4000-8000-000000000349',
          code: '069500',
          from: '20261120',
          to: '20261126',
          adjustment: 'raw',
        },
      },
      {
        path: '/api/data/daily/step',
        body: { id: '00000000-0000-4000-8000-000000000349' },
      },
    ];

    for (const ep of endpoints) {
      const res = await fetch(`${baseUrl}${ep.path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
        body: JSON.stringify(ep.body),
      });
      const text = await res.text();
      assert.equal(res.status, 503, ep.path);
      assert.equal(res.headers.get('cache-control'), 'no-store', ep.path);
      assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'", ep.path);
      const payload = JSON.parse(text) as { code?: string; error?: string };
      assert.equal(payload.code, 'MARKET_DATA_CLOSED', ep.path);
      assert.ok(!text.includes('MarketDataClosedError'), ep.path);
      assert.ok(!text.includes('server/market-data.ts'), ep.path);
    }
  } finally {
    await close();
    store2.close();
  }
});

// ============================================================================
// 3. node:zlib 순수 PKZIP 해제 및 보안 불변식
// ============================================================================

test('3. extractZipEntry는 stored·deflate·data-descriptor(bit 3)·ZIP 코멘트·0바이트·KRX 마스터 픽스처를 정확히 해제한다', async () => {
  // stored (method 0)
  const storedPayload = Buffer.from('005930 Samsung stored content\n', 'utf8');
  const storedZip = buildZipArchive([{ name: 'kospi_code.mst', data: storedPayload, method: 0 }]);
  assert.deepEqual(extractZipEntry(storedZip, 'kospi_code.mst'), storedPayload);

  // deflate (method 8) + ZIP comment
  const deflatePayload = Buffer.from('KRX master row '.repeat(60), 'utf8');
  const deflateZip = buildZipArchive(
    [{ name: 'kosdaq_code.mst', data: deflatePayload, method: 8 }],
    { comment: 'KRX official archive comment' },
  );
  assert.deepEqual(extractZipEntry(deflateZip, 'kosdaq_code.mst'), deflatePayload);

  // data descriptor bit 3 (시그니처 포함 16B & 미포함 12B 모두 지원)
  const ddPayload = Buffer.from('streamed deflate entry with data descriptor', 'utf8');
  const ddSigZip = buildZipArchive([
    { name: 'kospi_code.mst', data: ddPayload, method: 8, dataDescriptor: 'with-sig' },
  ]);
  assert.deepEqual(extractZipEntry(ddSigZip, 'kospi_code.mst'), ddPayload);

  const ddNoSigZip = buildZipArchive([
    { name: 'kospi_code.mst', data: ddPayload, method: 8, dataDescriptor: 'without-sig' },
  ]);
  assert.deepEqual(extractZipEntry(ddNoSigZip, 'kospi_code.mst'), ddPayload);

  // 0바이트 deflate/stored 엔트리
  const emptyDeflateZip = buildZipArchive([{ name: 'empty.mst', data: Buffer.alloc(0), method: 8 }]);
  assert.equal(extractZipEntry(emptyDeflateZip, 'empty.mst').length, 0);
  const emptyStoredZip = buildZipArchive([{ name: 'empty.mst', data: Buffer.alloc(0), method: 0 }]);
  assert.equal(extractZipEntry(emptyStoredZip, 'empty.mst').length, 0);

  // 실제 KRX 마스터 ZIP 픽스처 2종 (EUC-KR/CP949)
  const kospiZip = await readFile(new URL('./fixtures/kospi-master.zip', import.meta.url));
  const kosdaqZip = await readFile(new URL('./fixtures/kosdaq-master.zip', import.meta.url));
  const kospiMst = extractZipEntry(kospiZip, 'kospi_code.mst');
  const kosdaqMst = extractZipEntry(kosdaqZip, 'kosdaq_code.mst');
  assert.ok(new TextDecoder('euc-kr', { fatal: true }).decode(kospiMst).includes('삼성전자'));
  assert.ok(kosdaqMst.length > 0);
});

test('3-b. extractZipEntry는 CRC 불일치·Zip Bomb·Zip Slip·심볼릭 링크·암호화·Zip64·멀티디스크·미지원 압축·중복·잘린 버퍼를 Fail-Closed로 거부한다', () => {
  const sample = Buffer.from('hello krx master');

  // CRC-32 불일치
  const badCrcZip = buildZipArchive([
    { name: 'kospi_code.mst', data: sample, overrideCrc32: 0xdeadbeef },
  ]);
  assert.throws(
    () => extractZipEntry(badCrcZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'CRC_MISMATCH',
  );

  // LFH vs CD 불일치
  const mismatchedLfhZip = buildZipArchive([
    { name: 'kospi_code.mst', data: sample, overrideLfhName: 'other_code.mst' },
  ]);
  assert.throws(
    () => extractZipEntry(mismatchedLfhZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'HEADER_MISMATCH',
  );

  // Zip Bomb #1: 실제 inflate 출력이 헤더 선언 크기 및 maxEntryBytes를 초과 → inflateRawSync maxOutputLength로 즉시 차단
  const realBombData = Buffer.alloc(128 * 1024, 0x41);
  const realBombCompressed = deflateRawSync(realBombData);
  const spoofedBombZip = buildZipArchive([
    {
      name: 'kospi_code.mst',
      data: Buffer.from('short'),
      method: 8,
      overrideCompressedData: realBombCompressed,
      overrideCompSize: realBombCompressed.length,
      overrideUncompSize: 512,
      overrideCrc32: crc32(realBombData) >>> 0,
    },
  ]);
  assert.throws(
    () => extractZipEntry(spoofedBombZip, 'kospi_code.mst', { maxEntryBytes: 1024 }),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'SIZE_LIMIT_EXCEEDED',
  );

  // Zip Bomb #2: 이상 압축비 초과(256 KiB 0x00 -> ~270B, ~970:1 > 100:1)
  const highRatioData = Buffer.alloc(256 * 1024, 0);
  const highRatioZip = buildZipArchive([{ name: 'kospi_code.mst', data: highRatioData, method: 8 }]);
  assert.throws(
    () => extractZipEntry(highRatioZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'COMPRESSION_RATIO_EXCEEDED',
  );

  // Zip Bomb #3: 엔트리 수 상한 초과
  const manyEntries = Array.from({ length: DEFAULT_ZIP_EXTRACT_LIMITS.maxEntries + 1 }, (_, i) => ({
    name: `entry_${i}.txt`,
    data: Buffer.from('x'),
    method: 0,
  }));
  const tooManyZip = buildZipArchive(manyEntries);
  assert.throws(
    () => extractZipEntry(tooManyZip, 'entry_0.txt'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'TOO_MANY_ENTRIES',
  );

  // Zip Bomb #4: 총 해제 크기 상한 초과
  const totalOverflowZip = buildZipArchive([
    { name: 'a.mst', data: Buffer.alloc(600, 1), method: 0 },
    { name: 'b.mst', data: Buffer.alloc(600, 2), method: 0 },
  ]);
  assert.throws(
    () => extractZipEntry(totalOverflowZip, 'a.mst', { maxEntryBytes: 1000, maxTotalBytes: 1000 }),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'SIZE_LIMIT_EXCEEDED',
  );

  // Zip Slip / 경로 탈출 / 절대경로 / 드라이브 문자 / 역슬래시 / NUL
  for (const unsafeName of [
    '../evil.mst',
    'sub/../../evil.mst',
    '/etc/passwd',
    '\\windows\\win.ini',
    'C:evil.mst',
    'bad\0name.mst',
  ]) {
    const zip = buildZipArchive([
      { name: unsafeName, data: sample, method: 0 },
      { name: 'kospi_code.mst', data: sample, method: 0 },
    ]);
    assert.throws(
      () => extractZipEntry(zip, 'kospi_code.mst'),
      (err: unknown) => err instanceof ZipExtractError && err.code === 'UNSAFE_ENTRY_NAME',
      `unsafe name should be rejected: ${JSON.stringify(unsafeName)}`,
    );
  }

  // 심볼릭 링크 거부 (unixMode 0o120777)
  const symlinkZip = buildZipArchive([
    { name: 'kospi_code.mst', data: sample, method: 0, externalFileAttributes: 0o120777 << 16 },
  ]);
  assert.throws(
    () => extractZipEntry(symlinkZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'SYMLINK_FORBIDDEN',
  );

  // 암호화 플래그(bit 0) 거부
  const encryptedZip = buildZipArchive([{ name: 'kospi_code.mst', data: sample, flags: 0x0001 }]);
  assert.throws(
    () => extractZipEntry(encryptedZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'ENCRYPTED_ENTRY',
  );

  // Zip64 (EOCD64 locator 및 Zip64 extra field 0x0001) 거부
  const zip64Locator = buildZipArchive([{ name: 'kospi_code.mst', data: sample }], {
    prependEocd64Locator: true,
  });
  assert.throws(
    () => extractZipEntry(zip64Locator, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'ZIP64_UNSUPPORTED',
  );

  const zip64ExtraBuf = Buffer.alloc(4);
  zip64ExtraBuf.writeUInt16LE(0x0001, 0);
  zip64ExtraBuf.writeUInt16LE(0, 2);
  const zip64Extra = buildZipArchive([
    { name: 'kospi_code.mst', data: sample, cdExtra: zip64ExtraBuf },
  ]);
  assert.throws(
    () => extractZipEntry(zip64Extra, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'ZIP64_UNSUPPORTED',
  );

  // 멀티디스크 거부
  const multiDiskZip = buildZipArchive([{ name: 'kospi_code.mst', data: sample }], {
    eocdDiskNumber: 1,
  });
  assert.throws(
    () => extractZipEntry(multiDiskZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'MULTI_DISK_UNSUPPORTED',
  );

  // 미지원 압축 방식(method 12 = BZIP2) 거부
  const unsupportedMethodZip = buildZipArchive([
    { name: 'kospi_code.mst', data: sample, method: 12 },
  ]);
  assert.throws(
    () => extractZipEntry(unsupportedMethodZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'UNSUPPORTED_COMPRESSION',
  );

  // 중복 엔트리 거부
  const dupZip = buildZipArchive([
    { name: 'kospi_code.mst', data: sample, method: 0 },
    { name: 'kospi_code.mst', data: sample, method: 0 },
  ]);
  assert.throws(
    () => extractZipEntry(dupZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'DUPLICATE_ENTRY',
  );

  // 잘린 버퍼 거부
  const validZip = buildZipArchive([{ name: 'kospi_code.mst', data: sample }]);
  assert.throws(
    () => extractZipEntry(validZip.subarray(0, validZip.length - 5), 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
  );
});

test('3-c. extractZipEntry는 deflate 후행 비검증 바이트·Darwin 특수 파일·무슬래시 UNIX_MODE_DIR·CD bit 13 암호화를 Fail-Closed로 거부한다', () => {
  const payload = Buffer.from('KRX master deflate payload '.repeat(12), 'utf8');
  const cleanDeflate = deflateRawSync(payload);

  // 대조군: 쓰레기 없는 정상 deflate는 통과한다.
  const cleanZip = buildZipArchive([{ name: 'kospi_code.mst', data: payload, method: 8 }]);
  assert.deepEqual(extractZipEntry(cleanZip, 'kospi_code.mst'), payload);

  // [m1] 정상 deflate 데이터 뒤에 1~16바이트 쓰레기를 붙이고 CD/LFH compressedSize를 조작한 ZIP 거부
  for (const trailingBytes of [Buffer.from([0xaa]), Buffer.from([0x00]), Buffer.alloc(16, 0x55)]) {
    const pollutedDeflate = Buffer.concat([cleanDeflate, trailingBytes]);
    const trailingGarbageZip = buildZipArchive([
      {
        name: 'kospi_code.mst',
        data: payload,
        method: 8,
        overrideCompressedData: pollutedDeflate,
        overrideCompSize: pollutedDeflate.length,
      },
    ]);
    assert.throws(
      () => extractZipEntry(trailingGarbageZip, 'kospi_code.mst'),
      (err: unknown) => err instanceof ZipExtractError && err.code === 'DECOMPRESS_FAILED',
      `후행 ${trailingBytes.length}바이트 쓰레기가 거부되어야 합니다`,
    );
  }

  // [Nit] Darwin(hostOs=19) 일반 파일은 허용하되 특수 파일 모드(FIFO 0o010644)는 거부
  const darwinRegularZip = buildZipArchive([
    {
      name: 'kospi_code.mst',
      data: payload,
      method: 0,
      versionMadeBy: (19 << 8) | 20,
      externalFileAttributes: 0o100644 << 16,
    },
  ]);
  assert.deepEqual(extractZipEntry(darwinRegularZip, 'kospi_code.mst'), payload);

  const darwinFifoZip = buildZipArchive([
    {
      name: 'kospi_code.mst',
      data: payload,
      method: 0,
      versionMadeBy: (19 << 8) | 20,
      externalFileAttributes: 0o010644 << 16,
    },
  ]);
  assert.throws(
    () => extractZipEntry(darwinFifoZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'UNSUPPORTED_FILE_TYPE',
  );

  // [Nit] 무슬래시 UNIX_MODE_DIR(0o040755) 거부 (슬래시 포함 정상 디렉터리 엔트리는 허용)
  const slashDirZip = buildZipArchive([
    {
      name: 'subdir/',
      data: Buffer.alloc(0),
      method: 0,
      externalFileAttributes: 0o040755 << 16,
    },
    { name: 'kospi_code.mst', data: payload, method: 0 },
  ]);
  assert.deepEqual(extractZipEntry(slashDirZip, 'kospi_code.mst'), payload);

  const noSlashDirZip = buildZipArchive([
    {
      name: 'kospi_code.mst',
      data: payload,
      method: 0,
      externalFileAttributes: 0o040755 << 16,
    },
  ]);
  assert.throws(
    () => extractZipEntry(noSlashDirZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'UNSUPPORTED_FILE_TYPE',
  );

  // [Nit] CD bit 13 (0x2000, strong/CD encryption) 거부
  const cdEncryptedZip = buildZipArchive([
    { name: 'kospi_code.mst', data: payload, method: 0, flags: 0x2000 },
  ]);
  assert.throws(
    () => extractZipEntry(cdEncryptedZip, 'kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'ENCRYPTED_ENTRY',
  );
});

// ============================================================================
// 4. 정적 MIME 맵 확장(.png/.ico/.woff2/.json 등), .map 미노출, CSP 헤더
// ============================================================================

test('4. 정적 서빙 MIME 맵 확장·.map 404 차단·CSP 헤더(SPA/project-map/API)를 검증한다', async () => {
  const cwd = process.cwd();
  const root = await mkdtemp(join(tmpdir(), 'stock-issue347-static-'));
  const store = new Store(':memory:');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
  const server = makeServer(store, kis, [0]);
  process.chdir(root);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    await mkdir('dist/assets', { recursive: true });
    await writeFile('dist/index.html', '<!doctype html><html><body><div id="root"></div></body></html>');
    await writeFile(
      'dist/project-map.html',
      '<!doctype html><html><head><style>body{margin:0}</style></head><body><script>window.__map=1;</script></body></html>',
    );

    const mimeFixtures: Array<[string, string, string]> = [
      ['assets/icon.png', 'PNGDATA', 'image/png'],
      ['assets/favicon.ico', 'ICODATA', 'image/x-icon'],
      ['assets/font.woff2', 'WOFF2DATA', 'font/woff2'],
      ['assets/font.woff', 'WOFFDATA', 'font/woff'],
      ['assets/manifest.json', '{"ok":true}', 'application/json; charset=utf-8'],
      ['assets/logo.svg', '<svg></svg>', 'image/svg+xml'],
      ['assets/photo.jpg', 'JPGDATA', 'image/jpeg'],
      ['assets/photo.jpeg', 'JPEGDATA', 'image/jpeg'],
      ['assets/image.webp', 'WEBPDATA', 'image/webp'],
      ['assets/UPPER.PNG', 'PNGUPPER', 'image/png'],
    ];
    for (const [rel, body] of mimeFixtures) {
      await writeFile(join('dist', rel), body);
    }
    await writeFile('dist/assets/bundle.js.map', '{"version":3,"sources":["secret.ts"]}');
    await writeFile('dist/assets/bundle.js.MAP', '{"version":3,"sources":["secret-upper.ts"]}');
    await writeFile('dist/assets/.map', '{"version":3,"sources":["secret-dotfile.ts"]}');

    // MIME 타입 및 기본 정적 CSP 검증
    for (const [rel, body, expectedMime] of mimeFixtures) {
      const res = await rawHttpGet(address.port, '/' + rel, 'GET');
      assert.equal(res.status, 200, rel);
      assert.equal(res.body, body, rel);
      assert.equal(res.headers['content-type'], expectedMime, rel);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', rel);
      assert.equal(res.headers['x-frame-options'], 'DENY', rel);
      const csp = String(res.headers['content-security-policy'] ?? '');
      assert.ok(csp.includes("default-src 'self'"), rel);
      assert.ok(csp.includes("script-src 'self';"), rel);
      assert.ok(csp.includes("object-src 'none'"), rel);
      assert.ok(csp.includes("frame-ancestors 'none'"), rel);
      assert.ok(csp.includes("base-uri 'self'"), rel);
      assert.ok(csp.includes("form-action 'self'"), rel);
      const scriptSrcDirective = csp
        .split(';')
        .map((s) => s.trim())
        .find((s) => s.startsWith('script-src'));
      assert.ok(scriptSrcDirective, rel);
      assert.ok(!scriptSrcDirective.includes("'unsafe-inline'"), rel);
      assert.ok(!scriptSrcDirective.includes("'unsafe-eval'"), rel);
    }

    // SPA HTML 응답 CSP 검증
    const spa = await rawHttpGet(address.port, '/dashboard', 'GET');
    assert.equal(spa.status, 200);
    assert.equal(
      spa.headers['content-security-policy'],
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    );

    // /project-map.html: unsafe-inline 없이 정적 <script> SHA-256 해시만 허용
    const mapRes = await rawHttpGet(address.port, '/project-map.html', 'GET');
    assert.equal(mapRes.status, 200);
    const mapCsp = String(mapRes.headers['content-security-policy'] ?? '');
    const mapScriptDirective = mapCsp
      .split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('script-src'));
    assert.ok(mapScriptDirective);
    assert.match(mapScriptDirective, /^script-src 'self' 'sha256-[A-Za-z0-9+/=]+'$/);
    assert.ok(!mapScriptDirective.includes("'unsafe-inline'"));
    assert.ok(!mapScriptDirective.includes("'unsafe-eval'"));

    // 소스맵(.map) 파일(소문자·대문자·확장자 없는 도트파일·퍼센트 인코딩·HEAD)은 디스크에 존재하더라도 404로 미노출
    for (const [mapPath, method] of [
      ['/assets/bundle.js.map', 'GET'],
      ['/assets/bundle.js.map', 'HEAD'],
      ['/assets/bundle.js.MAP', 'GET'],
      ['/assets/.map', 'GET'],
      ['/assets/.map', 'HEAD'],
      ['/assets/bundle.js.%6dap', 'GET'],
      ['/assets/%2emap', 'GET'],
    ] as const) {
      const mapFileRes = await rawHttpGet(address.port, mapPath, method);
      assert.equal(mapFileRes.status, 404, `${method} ${mapPath}`);
      if (method === 'HEAD') {
        assert.equal(mapFileRes.body, '', `${method} ${mapPath}`);
      }
      assert.ok(!mapFileRes.body.includes('secret'), `${method} ${mapPath}`);
    }

    // API JSON 응답 최소 CSP 검증 (/api/state 및 server/research/routes.ts 무수정 직교 /api/research* 포함)
    const apiRes = await rawHttpGet(address.port, '/api/state', 'GET');
    assert.equal(apiRes.status, 200);
    assert.equal(apiRes.headers['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");

    const researchDatasetsRes = await rawHttpGet(address.port, '/api/research/datasets', 'GET');
    assert.equal(researchDatasetsRes.status, 200);
    assert.equal(
      researchDatasetsRes.headers['content-security-policy'],
      "default-src 'none'; frame-ancestors 'none'",
    );
    assert.equal(researchDatasetsRes.headers['x-content-type-options'], 'nosniff');

    const researchMissingRes = await rawHttpGet(address.port, '/api/research/nonexistent-csp-probe', 'GET');
    assert.equal(researchMissingRes.status, 404);
    assert.equal(
      researchMissingRes.headers['content-security-policy'],
      "default-src 'none'; frame-ancestors 'none'",
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    store.close();
    process.chdir(cwd);
    await rm(root, { recursive: true, force: true });
  }
});
