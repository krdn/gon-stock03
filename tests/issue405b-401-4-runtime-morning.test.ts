import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { buildStaticCspHeader, makeServer } from '../server/http.ts';
import { KisClient } from '../server/kis.ts';
import { collectPublicDocuments } from '../server/morning-analysis.ts';
import { resolveMorningCloseTime } from '../server/morning-close.ts';
import {
  collectIndicators,
  collectNews,
  FEED_KST_OFFSET_CLOCK_SKEW_MS,
  FRED_RESPONSE_MAX_BYTES,
  parseNews,
  STREAM_CANCEL_TIMEOUT_MS,
} from '../server/morning-news.ts';
import { Store } from '../server/store.ts';
import { extractZipEntry, ZipExtractError } from '../server/zip-extract.ts';
import { addDays, masterUrl } from '../shared/market-data.ts';
import type { ExchangeNotice } from '../shared/trading-policy.ts';
import { dailyFixture } from './backtest-fixture.ts';
import { startTestServer } from './test-server.ts';

const SAMSUNG_FEED = 'https://news.samsung.com/kr/feed';

function rss(items: string): string {
  return `<rss version="2.0"><channel>${items}</channel></rss>`;
}

function rssItem(title: string, link: string, pubDate: string, description = '요약'): string {
  return `<item><title>${title}</title><link><![CDATA[${link}]]></link><pubDate>${pubDate}</pubDate><description><![CDATA[${description}]]></description></item>`;
}

interface CustomZipPart {
  readonly name: string;
  readonly data: Buffer;
  readonly method?: 0 | 8;
  readonly dataDescriptor?: 'none' | 'with-sig' | 'without-sig';
  readonly externalFileAttributes?: number;
}

function encodeLocalEntry(part: CustomZipPart): {
  localBuf: Buffer;
  crc: number;
  compSize: number;
  uncompSize: number;
  flags: number;
  method: 0 | 8;
} {
  const method = part.method ?? 8;
  const descriptor = part.dataDescriptor ?? 'none';
  const flags = descriptor === 'none' ? 0 : 0x0008;
  const compressed = method === 0 ? part.data : deflateRawSync(part.data);
  const crc = crc32(part.data) >>> 0;
  const compSize = compressed.length;
  const uncompSize = part.data.length;
  const nameBuf = Buffer.from(part.name, 'utf8');

  const lfh = Buffer.alloc(30 + nameBuf.length);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(flags, 6);
  lfh.writeUInt16LE(method, 8);
  lfh.writeUInt16LE(0, 10);
  lfh.writeUInt16LE(0, 12);
  lfh.writeUInt32LE(descriptor === 'none' ? crc : 0, 14);
  lfh.writeUInt32LE(descriptor === 'none' ? compSize : 0, 18);
  lfh.writeUInt32LE(descriptor === 'none' ? uncompSize : 0, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);
  lfh.writeUInt16LE(0, 28);
  nameBuf.copy(lfh, 30);

  let dd = Buffer.alloc(0);
  if (descriptor === 'with-sig') {
    dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc, 4);
    dd.writeUInt32LE(compSize, 8);
    dd.writeUInt32LE(uncompSize, 12);
  } else if (descriptor === 'without-sig') {
    dd = Buffer.alloc(12);
    dd.writeUInt32LE(crc, 0);
    dd.writeUInt32LE(compSize, 4);
    dd.writeUInt32LE(uncompSize, 8);
  }

  return {
    localBuf: Buffer.concat([lfh, compressed, dd]),
    crc,
    compSize,
    uncompSize,
    flags,
    method,
  };
}

function encodeCentralEntry(meta: {
  name: string;
  crc: number;
  compSize: number;
  uncompSize: number;
  flags: number;
  method: 0 | 8;
  localHeaderOffset: number;
  externalFileAttributes?: number;
}): Buffer {
  const nameBuf = Buffer.from(meta.name, 'utf8');
  const cd = Buffer.alloc(46 + nameBuf.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE((3 << 8) | 20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(meta.flags, 8);
  cd.writeUInt16LE(meta.method, 10);
  cd.writeUInt16LE(0, 12);
  cd.writeUInt16LE(0, 14);
  cd.writeUInt32LE(meta.crc, 16);
  cd.writeUInt32LE(meta.compSize, 20);
  cd.writeUInt32LE(meta.uncompSize, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30);
  cd.writeUInt16LE(0, 32);
  cd.writeUInt16LE(0, 34);
  cd.writeUInt16LE(0, 36);
  cd.writeUInt32LE((meta.externalFileAttributes ?? (0o100644 << 16)) >>> 0, 38);
  cd.writeUInt32LE(meta.localHeaderOffset >>> 0, 42);
  nameBuf.copy(cd, 46);
  return cd;
}

function encodeEocd(entryCount: number, cdSize: number, cdOffset: number, comment = ''): Buffer {
  const commentBuf = Buffer.from(comment, 'utf8');
  const eocd = Buffer.alloc(22 + commentBuf.length);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryCount, 8);
  eocd.writeUInt16LE(entryCount, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  commentBuf.copy(eocd, 22);
  return eocd;
}

// ============================================================================
// 1. #405 섹션 2 — 장전 브리핑·RSS (PR #402 후속 3건)
// ============================================================================

test('[#402-spot m1] fixUtcLabeledKst 피드 단위 일관 오프셋 판정은 정렬 역전과 7일 창 9시간 확대를 차단하고 정상 UTC 전환 시 오보정이 0건이다', async () => {
  // 기준 시각: 2026-12-08 08:55:00 KST (= 2026-12-07T23:55:00.000Z)
  const cutoff = Date.parse('2026-12-08T08:55:00+09:00');
  const samsungFeed = { publisher: '삼성전자 뉴스룸', url: SAMSUNG_FEED, fixUtcLabeledKst: true };

  // 1) KST-as-UTC 피드: 당일 08:10 KST 기사와 전일 23:40 KST 기사가 모두 +0000으로 오표기된 경우
  //    구 부분 보정에서는 전일 23:40(+0000 -> 23:40Z)이 당일 08:10(+0000 - 9h -> 23:10Z)보다 최신으로 역전되었고,
  //    7일 5시간 전 기사(Tue, 01 Dec 2026 03:55:00 +0000)가 7일 창 안으로 새어 들어왔다.
  const kstAsUtcXml = rss(
    [
      rssItem('전일 심야 23:40 KST', 'https://news.samsung.com/kr/prev-2340', 'Mon, 07 Dec 2026 23:40:00 +0000'),
      rssItem('당일 오전 08:10 KST', 'https://news.samsung.com/kr/today-0810', 'Tue, 08 Dec 2026 08:10:00 +0000'),
      rssItem('정확히 7일 전 08:55 KST', 'https://news.samsung.com/kr/exact-7d', 'Tue, 01 Dec 2026 08:55:00 +0000'),
      rssItem('7일 5시간 전 03:55 KST(초과)', 'https://news.samsung.com/kr/over-7d-5h', 'Tue, 01 Dec 2026 03:55:00 +0000'),
    ].join(''),
  );

  const { news } = await collectNews(
    cutoff,
    (async (input: string | URL | Request) =>
      new Response(String(input) === SAMSUNG_FEED ? kstAsUtcXml : rss(''), { status: 200 })) as typeof fetch,
    '',
  );
  assert.deepEqual(
    news.map((item) => item.url),
    [
      'https://news.samsung.com/kr/today-0810',
      'https://news.samsung.com/kr/prev-2340',
      'https://news.samsung.com/kr/exact-7d',
    ],
  );
  assert.equal(news[0]!.publishedAt, '2026-12-07T23:10:00.000Z');
  assert.equal(news[0]!.rawPublishedAt, '2026-12-08T08:10:00.000Z');
  assert.equal(news[1]!.publishedAt, '2026-12-07T14:40:00.000Z');
  assert.equal(news[1]!.rawPublishedAt, '2026-12-07T23:40:00.000Z');
  assert.equal(news[2]!.publishedAt, '2026-11-30T23:55:00.000Z');
  assert.equal(news[2]!.rawPublishedAt, '2026-12-01T08:55:00.000Z');

  // 2) 정상 UTC 전환 피드: 장후(observedAt = 15:40 KST, cutoff = 09:00 KST)에 수집하더라도
  //    장중 실제 UTC 기사(11:00 KST = 02:00 +0000)로 인해 장전 실제 UTC 기사(08:00 KST = 전일 23:00 +0000)가 오보정되지 않는다.
  const openCutoff = Date.parse('2026-12-08T09:00:00+09:00');
  const postCloseObserved = Date.parse('2026-12-08T15:40:00+09:00');
  const realUtcIntradayXml = rss(
    [
      rssItem('장중 실제 UTC 11:00 KST', 'https://news.samsung.com/kr/real-utc-1100', 'Tue, 08 Dec 2026 02:00:00 +0000'),
      rssItem('장전 실제 UTC 08:00 KST', 'https://news.samsung.com/kr/real-utc-0800', 'Mon, 07 Dec 2026 23:00:00 +0000'),
      rssItem('비정상 2일 뒤 예약 오입고', 'https://news.samsung.com/kr/far-future', 'Thu, 10 Dec 2026 08:00:00 +0000'),
    ].join(''),
  );
  const parsedRealUtc = parseNews(realUtcIntradayXml, samsungFeed, openCutoff, postCloseObserved);
  assert.equal(parsedRealUtc.length, 1);
  assert.equal(parsedRealUtc[0]!.url, 'https://news.samsung.com/kr/real-utc-0800');
  assert.equal(parsedRealUtc[0]!.publishedAt, '2026-12-07T23:00:00.000Z');
  assert.equal(parsedRealUtc[0]!.rawPublishedAt, undefined);
});

test('[#402-spot n1] collectPublicDocuments 기본 article 수집기는 정확 미디어 타입 text/html만 허용하고 파라미터 위장·비HTML 응답을 거부한다', async (t) => {
  const validHtmlBody = `<html><body><p>${'한국은행 통화정책 결정문 본문 문단입니다. '.repeat(12)}</p></body></html>`;
  const targetItems = [
    {
      publisher: '미국 연준',
      title: 'Monetary policy statement',
      url: 'https://www.federalreserve.gov/newsevents/pressreleases/ok-html.htm',
      publishedAt: '2026-12-08T00:00:00.000Z',
    },
    {
      publisher: '유럽중앙은행',
      title: 'ECB inflation projection',
      url: 'https://www.ecb.europa.eu/press/pr/date/2026/html/spoof-param.en.html',
      publishedAt: '2026-12-08T00:00:00.000Z',
    },
    {
      publisher: '한국은행 통화정책',
      title: '통화정책방향(2026.12.08)',
      url: 'https://www.bok.or.kr/portal/bbs/P0000559/view.do?nttId=405',
      publishedAt: '2026-12-08T00:00:00.000Z',
    },
    {
      publisher: '삼성전자 뉴스룸',
      title: '삼성전자 실적 전망',
      url: 'https://news.samsung.com/kr/xhtml-reject',
      publishedAt: '2026-12-08T00:00:00.000Z',
    },
    {
      publisher: '엔비디아 뉴스룸',
      title: 'NVIDIA earnings release',
      url: 'https://nvidianews.nvidia.com/news/missing-ct',
      publishedAt: '2026-12-08T00:00:00.000Z',
    },
  ];

  const contentTypeByUrl = new Map<string, string | null>([
    ['https://www.federalreserve.gov/newsevents/pressreleases/ok-html.htm', ' TEXT/HTML ; charset=UTF-8 '],
    // 과거 includes('text/html')에서는 통과하던 파라미터 위장 미디어 타입
    ['https://www.ecb.europa.eu/press/pr/date/2026/html/spoof-param.en.html', 'text/plain; note=text/html'],
    ['https://www.bok.or.kr/portal/bbs/P0000559/view.do?nttId=405', 'text/html+xml; charset=utf-8'],
    ['https://news.samsung.com/kr/xhtml-reject', 'application/xhtml+xml; profile="text/html"'],
    ['https://nvidianews.nvidia.com/news/missing-ct', null],
  ]);

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    const ct = contentTypeByUrl.get(url);
    const headers = new Headers();
    if (ct !== null && ct !== undefined) headers.set('content-type', ct);
    return new Response(validHtmlBody, { status: 200, headers });
  });

  const { docs, coverage } = await collectPublicDocuments(targetItems);
  assert.deepEqual(
    docs.map((d) => d.item.url),
    ['https://www.federalreserve.gov/newsevents/pressreleases/ok-html.htm'],
  );
  assert.equal(coverage.attempted, 5);
  assert.equal(coverage.collected, 1);
  assert.equal(coverage.failed, 4);
});

test('[#402-spot n2] collectIndicators는 FRED 응답을 16KiB 청크 스트림 상한으로 읽어 대용량 스트림을 조기 취소·차단한다', async () => {
  const now = Date.parse('2026-12-08T08:50:00+09:00');
  assert.equal(FRED_RESPONSE_MAX_BYTES, 16 * 1024);

  let oversizedPullCount = 0;
  let oversizedCancelled = false;

  const transport = (async (input: string | URL | Request) => {
    const id = new URL(String(input)).searchParams.get('id')!;
    if (id === 'SP500') {
      // 정확히 16,384B (16KiB) 정상 CSV
      const base = 'observation_date,SP500\n2026-12-04,6000.00\n2026-12-07,6050.50\n';
      const commentFillerLines: string[] = [];
      let total = Buffer.byteLength(base, 'utf8');
      while (total + 16 <= FRED_RESPONSE_MAX_BYTES) {
        const row = '2020-01-01,1000\n';
        commentFillerLines.push(row);
        total += row.length;
      }
      const rem = FRED_RESPONSE_MAX_BYTES - total;
      const tail = rem > 0 ? ' '.repeat(rem) : '';
      const exact16KiB = base + commentFillerLines.join('') + tail;
      assert.equal(Buffer.byteLength(exact16KiB, 'utf8'), FRED_RESPONSE_MAX_BYTES);
      return new Response(exact16KiB, { status: 200 });
    }
    if (id === 'DEXKOUS') {
      // 16,385B (16KiB + 1B) -> 초과 거부
      const header = 'observation_date,DEXKOUS\n2026-12-04,1400\n2026-12-07,1405\n';
      const overByOne = header + ' '.repeat(FRED_RESPONSE_MAX_BYTES + 1 - header.length);
      assert.equal(Buffer.byteLength(overByOne, 'utf8'), FRED_RESPONSE_MAX_BYTES + 1);
      return new Response(overByOne, { status: 200 });
    }
    // DGS10: 8KiB 청크를 1,000번(총 ~8MiB) 흘리려는 비정상 폭주 스트림 -> 3번째 청크(24KiB)에서 즉시 중단·cancel 필수
    const chunk8KiB = new Uint8Array(8 * 1024).fill(0x31);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        oversizedPullCount += 1;
        if (oversizedPullCount > 1000) {
          controller.close();
          return;
        }
        controller.enqueue(chunk8KiB);
      },
      cancel() {
        oversizedCancelled = true;
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;

  const indicators = await collectIndicators(now, transport);
  const sp500 = indicators.find((i) => i.id === 'SP500')!;
  const dexkous = indicators.find((i) => i.id === 'DEXKOUS')!;
  const dgs10 = indicators.find((i) => i.id === 'DGS10')!;

  assert.equal(sp500.latest, 6050.5);
  assert.equal(sp500.previous, 6000);
  assert.equal(dexkous.latest, null);
  assert.equal(dgs10.latest, null);
  assert.equal(oversizedCancelled, true, '16KiB 초과 즉시 ReadableStream.cancel()이 호출되어야 합니다');
  assert.ok(
    oversizedPullCount <= 4,
    `대용량 스트림을 전량 버퍼링하지 않고 조기 중단해야 합니다 (실측 pull=${oversizedPullCount})`,
  );
});

// ============================================================================
// 2. #405 섹션 5 — 런타임 위생 (PR #397 후속: CSP CRLF 정규화 · ZIP 연속 구조 검증)
// ============================================================================

test('[#397 n1 · n5] buildStaticCspHeader와 정적 서빙은 CRLF·CR·LF 인라인 스크립트에 대해 동일한 WHATWG 정규화 SHA-256 해시를 생성한다', async () => {
  const scriptLf = "const title = 'gon-stock03';\nwindow.__ready = true;\n";
  const scriptCrlf = scriptLf.replaceAll('\n', '\r\n');
  const scriptCr = scriptLf.replaceAll('\n', '\r');

  const expectedDigest = createHash('sha256').update(scriptLf, 'utf8').digest('base64');
  const unnormalizedCrlfDigest = createHash('sha256').update(scriptCrlf, 'utf8').digest('base64');
  assert.notEqual(expectedDigest, unnormalizedCrlfDigest);

  const htmlFrom = (script: string) =>
    Buffer.from(
      `<!doctype html>\r\n<html><body><script src="/assets/app.js"></script><script>${script}</script></body></html>`,
      'utf8',
    );

  const cspLf = buildStaticCspHeader('/project-map.html', htmlFrom(scriptLf));
  const cspCrlf = buildStaticCspHeader('/project-map.html', htmlFrom(scriptCrlf));
  const cspCr = buildStaticCspHeader('/project-map.html', htmlFrom(scriptCr));

  assert.equal(cspCrlf, cspLf);
  assert.equal(cspCr, cspLf);
  assert.ok(cspCrlf.includes(`'sha256-${expectedDigest}'`));
  assert.ok(!cspCrlf.includes(`'sha256-${unnormalizedCrlfDigest}'`));

  // 실제 HTTP 정적 파일 서빙(CRLF 파일 디스크 기록) 및 API CSP 헤더 통합 확인
  const prevCwd = process.cwd();
  const tempRoot = await mkdtemp(join(tmpdir(), 'stock-405b-csp-'));
  const store = new Store(':memory:');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
  const server = makeServer(store, kis, [0]);
  process.chdir(tempRoot);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    await mkdir('dist', { recursive: true });
    await writeFile('dist/project-map.html', htmlFrom(scriptCrlf));

    const mapRes = await fetch(`http://127.0.0.1:${addr.port}/project-map.html`);
    assert.equal(mapRes.status, 200);
    assert.equal(mapRes.headers.get('content-security-policy'), cspLf);

    const apiRes = await fetch(`http://127.0.0.1:${addr.port}/api/healthz`);
    assert.equal(apiRes.status, 200);
    assert.equal(
      apiRes.headers.get('content-security-policy'),
      "default-src 'none'; frame-ancestors 'none'",
    );
  } finally {
    await server.stopAndCloseStore(500);
    process.chdir(prevCwd);
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('[#397 n2] extractZipEntry는 표준 단일·다중 엔트리 및 KRX 마스터 ZIP 호환성을 유지하면서 범위 겹침·LFH 에일리어싱·SFX 접두·미해석 공백(위장 Zip64 포함)을 Fail-Closed 거부한다', async () => {
  // A. 실제 KRX 공식 마스터 ZIP 픽스처 2종 호환성 100% 유지
  const kospiZip = await readFile(new URL('./fixtures/kospi-master.zip', import.meta.url));
  const kosdaqZip = await readFile(new URL('./fixtures/kosdaq-master.zip', import.meta.url));
  assert.ok(
    new TextDecoder('euc-kr', { fatal: true })
      .decode(extractZipEntry(kospiZip, 'kospi_code.mst'))
      .includes('삼성전자'),
  );
  assert.ok(extractZipEntry(kosdaqZip, 'kosdaq_code.mst').length > 0);

  // B. 표준 다중 엔트리(디렉터리 + deflate + stored + data-descriptor 16B/12B + 역순 Central Directory) 호환성
  const dirPart = encodeLocalEntry({
    name: 'master/',
    data: Buffer.alloc(0),
    method: 0,
    externalFileAttributes: 0o040755 << 16,
  });
  const firstPayload = Buffer.from('KOSPI row 005930\n'.repeat(20), 'utf8');
  const secondPayload = Buffer.from('KOSDAQ row 035720\n'.repeat(18), 'utf8');
  const thirdPayload = Buffer.from('KONEX metadata stored\n', 'utf8');
  const p1 = encodeLocalEntry({ name: 'master/kospi_code.mst', data: firstPayload, method: 8, dataDescriptor: 'with-sig' });
  const p2 = encodeLocalEntry({ name: 'master/kosdaq_code.mst', data: secondPayload, method: 8, dataDescriptor: 'without-sig' });
  const p3 = encodeLocalEntry({ name: 'master/readme.txt', data: thirdPayload, method: 0 });

  const o0 = 0;
  const o1 = o0 + dirPart.localBuf.length;
  const o2 = o1 + p1.localBuf.length;
  const o3 = o2 + p2.localBuf.length;
  const cdOffsetValid = o3 + p3.localBuf.length;

  // Central Directory 순서가 디스크 로컬 오프셋 역순이어도 유효한 연속 파티션이면 표준 호환
  const validCdsReversed = Buffer.concat([
    encodeCentralEntry({ name: 'master/readme.txt', ...p3, localHeaderOffset: o3 }),
    encodeCentralEntry({ name: 'master/kosdaq_code.mst', ...p2, localHeaderOffset: o2 }),
    encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: o1 }),
    encodeCentralEntry({
      name: 'master/',
      ...dirPart,
      localHeaderOffset: o0,
      externalFileAttributes: 0o040755 << 16,
    }),
  ]);
  const validMultiZip = Buffer.concat([
    dirPart.localBuf,
    p1.localBuf,
    p2.localBuf,
    p3.localBuf,
    validCdsReversed,
    encodeEocd(4, validCdsReversed.length, cdOffsetValid, 'standard multi-entry zip'),
  ]);
  assert.deepEqual(extractZipEntry(validMultiZip, 'master/kospi_code.mst'), firstPayload);
  assert.deepEqual(extractZipEntry(validMultiZip, 'master/kosdaq_code.mst'), secondPayload);
  assert.deepEqual(extractZipEntry(validMultiZip, 'master/readme.txt'), thirdPayload);

  // ① 엔트리 바이트 범위 겹침 (overlapping entry ranges): 첫 번째 LFH(51B) 뒤 압축 페이로드 내부에 두 번째 LFH를 중첩 배치
  const p1LfhEnd = 30 + Buffer.byteLength('master/kospi_code.mst', 'utf8');
  assert.ok(p1.localBuf.length > p1LfhEnd + 8);
  const overlapStart = p1LfhEnd + 4;
  const overlappedLocal = Buffer.alloc(Math.max(p1.localBuf.length, overlapStart + p2.localBuf.length));
  p1.localBuf.copy(overlappedLocal, 0);
  p2.localBuf.copy(overlappedLocal, overlapStart);
  const overlapCd = Buffer.concat([
    encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: 0 }),
    encodeCentralEntry({ name: 'master/kosdaq_code.mst', ...p2, localHeaderOffset: overlapStart }),
  ]);
  const overlappingZip = Buffer.concat([
    overlappedLocal,
    overlapCd,
    encodeEocd(2, overlapCd.length, overlappedLocal.length),
  ]);
  assert.throws(
    () => extractZipEntry(overlappingZip, 'master/kosdaq_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
  );

  // ② 동일 LFH 오프셋 에일리어싱 (duplicate/aliased local header offset)
  const aliasedCd = Buffer.concat([
    encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: 0 }),
    encodeCentralEntry({ name: 'alias_kospi_code.mst', ...p1, localHeaderOffset: 0 }),
  ]);
  const aliasedZip = Buffer.concat([
    p1.localBuf,
    aliasedCd,
    encodeEocd(2, aliasedCd.length, p1.localBuf.length),
  ]);
  assert.throws(
    () => extractZipEntry(aliasedZip, 'master/kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
  );

  // ③ 비허용 SFX 앞부분 접두 바이트 (leading garbage / SFX prefix)
  for (const prefix of [Buffer.from('#!/bin/sh\nexit 0\n', 'utf8'), Buffer.from([0x00])]) {
    const sfxCdOffset = prefix.length + p1.localBuf.length;
    const sfxCd = encodeCentralEntry({
      name: 'master/kospi_code.mst',
      ...p1,
      localHeaderOffset: prefix.length,
    });
    const sfxZip = Buffer.concat([
      prefix,
      p1.localBuf,
      sfxCd,
      encodeEocd(1, sfxCd.length, sfxCdOffset),
    ]);
    assert.throws(
      () => extractZipEntry(sfxZip, 'master/kospi_code.mst'),
      (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
    );
  }

  // ④-a 마지막 엔트리 끝과 Central Directory 시작 사이의 미해석 공백 (임의 패딩 & Archive Extra Data Record 0x08064b50)
  for (const gap of [
    Buffer.alloc(12, 0xaa),
    (() => {
      const b = Buffer.alloc(12);
      b.writeUInt32LE(0x08064b50, 0);
      b.writeUInt32LE(4, 4);
      return b;
    })(),
  ]) {
    const gapCdOffset = p1.localBuf.length + gap.length;
    const gapCd = encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: 0 });
    const gapBeforeCdZip = Buffer.concat([
      p1.localBuf,
      gap,
      gapCd,
      encodeEocd(1, gapCd.length, gapCdOffset),
    ]);
    assert.throws(
      () => extractZipEntry(gapBeforeCdZip, 'master/kospi_code.mst'),
      (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
    );
  }

  // ④-b 마지막 엔트리 끝과 Central Directory 사이에 위장 삽입된 Zip64 EOCD 레코드(0x06064b50)
  const disguisedZip64 = Buffer.alloc(56);
  disguisedZip64.writeUInt32LE(0x06064b50, 0);
  const zip64GapCd = encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: 0 });
  const zip64GapArchive = Buffer.concat([
    p1.localBuf,
    disguisedZip64,
    zip64GapCd,
    encodeEocd(1, zip64GapCd.length, p1.localBuf.length + disguisedZip64.length),
  ]);
  assert.throws(
    () => extractZipEntry(zip64GapArchive, 'master/kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'ZIP64_UNSUPPORTED',
  );

  // ④-c 두 엔트리 사이의 미해석 공백 & Central Directory 끝과 EOCD 사이의 미해석 공백
  const betweenGap = Buffer.alloc(8, 0x7f);
  const betweenGapCd = Buffer.concat([
    encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: 0 }),
    encodeCentralEntry({
      name: 'master/kosdaq_code.mst',
      ...p2,
      localHeaderOffset: p1.localBuf.length + betweenGap.length,
    }),
  ]);
  const betweenGapZip = Buffer.concat([
    p1.localBuf,
    betweenGap,
    p2.localBuf,
    betweenGapCd,
    encodeEocd(2, betweenGapCd.length, p1.localBuf.length + betweenGap.length + p2.localBuf.length),
  ]);
  assert.throws(
    () => extractZipEntry(betweenGapZip, 'master/kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
  );

  const singleCd = encodeCentralEntry({ name: 'master/kospi_code.mst', ...p1, localHeaderOffset: 0 });
  const afterCdGapZip = Buffer.concat([
    p1.localBuf,
    singleCd,
    Buffer.alloc(10, 0x33),
    encodeEocd(1, singleCd.length, p1.localBuf.length),
  ]);
  assert.throws(
    () => extractZipEntry(afterCdGapZip, 'master/kospi_code.mst'),
    (err: unknown) => err instanceof ZipExtractError && err.code === 'INVALID_ARCHIVE',
  );
});

// ============================================================================
// 3. #401-4 — 상시 운영 서버 POST /api/morning/close KRX 공식 마감 시각 폴백 분리
// ============================================================================

test('[#401-4 단위] resolveMorningCloseTime은 수동 세션 우선·검증된 KRX 거래일 공식 마감 폴백·주말/휴장일/미확정 특수일 Fail-Closed를 보장한다', () => {
  // 수동 실시간 세션 마감 시각이 있으면 최우선 사용
  assert.equal(resolveMorningCloseTime('2026-12-08', '16:00'), '16:00');

  // realtimeClose === null 인 상시 운영 폴백
  assert.equal(resolveMorningCloseTime('2026-12-08', null), '15:30'); // 일반 화요일 거래일
  assert.equal(resolveMorningCloseTime('2026-11-19', null), '16:30'); // 수능 특별 개장일 내장 공지

  const customNotice: ExchangeNotice = {
    date: '2027-01-04',
    open: '10:00',
    close: '15:30',
    source: 'https://kind.krx.co.kr/external/2027/01/02/notice.htm',
  };
  assert.equal(resolveMorningCloseTime('2027-01-04', null, customNotice), '15:30');

  // 비거래일·평일 휴장일·공지 미확정 특수일·미검증 연도 -> null (Fail-Closed)
  assert.equal(resolveMorningCloseTime('2026-12-06', null), null); // 일요일
  assert.equal(resolveMorningCloseTime('2026-12-25', null), null); // 성탄절(금요일 휴장일)
  assert.equal(resolveMorningCloseTime('2026-12-31', null), null); // 연말 휴장일(목요일)
  assert.equal(resolveMorningCloseTime('2026-10-09', null), null); // 한글날(금요일)
  assert.equal(resolveMorningCloseTime('2027-01-04', null), '15:30'); // 2027 연초 개장일 내장 세션
  assert.equal(resolveMorningCloseTime('2027-11-18', null), '16:30'); // 2028학년도 수능일 내장 세션
  assert.equal(resolveMorningCloseTime('2027-05-03', null), null); // 2027 노동절 대체공휴일
  assert.equal(resolveMorningCloseTime('2025-12-08', null), null); // 미검증 연도
  assert.equal(resolveMorningCloseTime('2028-01-05', null), null); // 미검증 연도
});

function seedMasterAndBarsForDay(store: Store, code: string, lastBarYmd: string, collectedIso: string) {
  const { run, bars } = dailyFixture();
  const startYmd = addDays(lastBarYmd, -20);
  const rows = Array.from({ length: 21 }, (_, idx) => ({
    ...bars[0]!,
    code,
    date: addDays(startYmd, idx),
    collectedAt: collectedIso,
    open: 70_000,
    high: idx === 20 ? 73_000 : 71_000,
    low: 69_000,
    close: idx === 20 ? 73_000 : 70_500,
    volume: idx === 20 ? 250_000 : 100_000,
  }));
  store.saveDaily(
    {
      ...run,
      id: '00000000-0000-4000-8000-000000000401',
      code,
      from: rows[0]!.date,
      to: rows[20]!.date,
      status: { ...run.status, complete: true, phase: 'ready', lastSuccessAt: collectedIso },
    },
    rows,
  );
  store.saveMasters([
    {
      exchange: 'KOSPI',
      collectedAt: collectedIso,
      sha256: 'a'.repeat(64),
      source: masterUrl('KOSPI'),
      rows: [
        {
          code,
          kind: 'stock',
          group: 'ST',
          isin: 'KR7005930003',
          exchange: 'KOSPI',
          name: '삼성전자',
          liquidation: false,
          tradingHalted: false,
        },
      ],
    },
    {
      exchange: 'KOSDAQ',
      collectedAt: collectedIso,
      sha256: 'b'.repeat(64),
      source: masterUrl('KOSDAQ'),
      rows: [],
    },
  ]);
}

test('[#401-4 통합] 상시 서비스 모드(realtime 세션 null, autopilot 가동 중)에서 장후 POST /api/morning/close가 KRX 마감 폴백으로 기록되고 조기 호출·휴장일·approve 배타 가드는 엄격 차단된다', async (t) => {
  const tradingDay = '2026-12-08'; // 화요일 정상 KRX 거래일 (공식 마감 15:30)
  const at = (day: string, hhmmss: string) => Date.parse(`${day}T${hhmmss}+09:00`);
  let now = at(tradingDay, '08:50:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const setClock = (nextMs: number) => {
    now = nextMs;
    t.mock.timers.setTime(nextMs);
  };

  // RSS/FRED 외부 네트워크 오프라인 스텁
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('http://127.0.0.1:')) {
      return originalFetch(input, init);
    }
    if (url.includes('fredgraph.csv')) {
      const id = new URL(url).searchParams.get('id') ?? 'SP500';
      return new Response(`observation_date,${id}\n2026-12-04,6000\n2026-12-07,6020\n`, { status: 200 });
    }
    return new Response(rss(''), { status: 200, headers: { 'content-type': 'application/xml' } });
  });

  const store = new Store(':memory:');
  seedMasterAndBarsForDay(store, '005930', '20261207', new Date(at(tradingDay, '08:40:00')).toISOString());

  let currentTotalEquity = 10_000_000;
  let currentCash = 3_000_000;
  let currentHoldingPrice = 70_000;
  const kis = new KisClient(
    { key: 'paper-key', secret: 'paper-secret', account: '50123456', product: '01' },
    async (input) => {
      const url = String(input);
      if (url.endsWith('/tokenP')) {
        return Response.json({ access_token: 'paper-tok', expires_in: 3600 });
      }
      if (url.includes('/inquire-balance')) {
        return Response.json({
          rt_cd: '0',
          msg1: '정상',
          output1: [
            {
              pdno: '005930',
              prdt_name: '삼성전자',
              hldg_qty: '100',
              ord_psbl_qty: '100',
              pchs_avg_pric: '70000',
              prpr: String(currentHoldingPrice),
              evlu_amt: String(100 * currentHoldingPrice),
              evlu_pfls_amt: String(100 * (currentHoldingPrice - 70_000)),
            },
          ],
          output2: [
            {
              dnca_tot_amt: String(currentCash),
              tot_evlu_amt: String(currentTotalEquity),
            },
          ],
        });
      }
      if (url.includes('/inquire-daily-ccld')) {
        return Response.json({ rt_cd: '0', msg1: '정상', output1: [] });
      }
      if (url.includes('/inquire-daily-itemchartprice')) {
        const parsed = new URL(url);
        const toDate = parsed.searchParams.get('FID_INPUT_DATE_2') ?? '20261208';
        return Response.json({
          rt_cd: '0',
          msg1: '정상',
          output2: [
            {
              stck_bsop_date: toDate,
              stck_oprc: '73000',
              stck_hgpr: '75500',
              stck_lwpr: '72500',
              stck_clpr: '75000',
              acml_vol: '320000',
            },
          ],
        });
      }
      throw new Error(`Unexpected KIS endpoint: ${url}`);
    },
    0,
  );

  // realtimeOptions.config를 주입하지 않아 상시 서비스(realtime.config === undefined, morningCloseTime === null) 상태 재현
  const srv = await startTestServer(store, kis, undefined, { now: () => now });
  const postApi = async (path: string, payload: Record<string, unknown> = {}) => {
    const res = await originalFetch(`${srv.url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Workbench': 'local' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  try {
    // 1) 상시 운영 자율 모의매매 가동 상태(autopilot.isArmed() === true) 활성화
    const armRes = await postApi('/api/autopilot/arm', {});
    assert.equal(armRes.status, 200);
    assert.equal(srv.server.autopilot.isArmed(), true);

    // 2) 장전(08:50 KST) POST /api/morning/generate -> 잔고·후보 정상 기록
    const genMorningRes = await postApi('/api/morning/generate');
    assert.equal(genMorningRes.status, 200);
    const report = genMorningRes.body.report as { id: string; day: string; cash: number; equity: number };
    assert.equal(report.day, tradingDay);
    assert.equal(report.cash, 3_000_000);
    assert.equal(report.equity, 10_000_000);

    // 3) 주문·승인 경로 배타 가드 100% 유지: autopilot 가동 중 approve 및 carry/start는 409 MODE_CONFLICT
    const approveConflict = await postApi('/api/morning/approve', { id: report.id });
    assert.equal(approveConflict.status, 409);
    assert.equal(approveConflict.body.code, 'MODE_CONFLICT');

    const carryStartConflict = await postApi('/api/morning/carry/start');
    assert.equal(carryStartConflict.status, 409);
    assert.equal(carryStartConflict.body.code, 'MODE_CONFLICT');

    // 4) 장 마감 시각 이전(15:29:59 KST) 조기 POST /api/morning/close 호출은 400 거부
    setClock(at(tradingDay, '15:29:59'));
    const earlyClose = await postApi('/api/morning/close', { id: report.id });
    assert.equal(earlyClose.status, 400);
    assert.match(String(earlyClose.body.error), /당일 장 마감과 장전 잔고가 필요합니다/);
    assert.equal(store.morningClose(report.id), null);

    // 5) 장 마감 시각 이후(15:35:00 KST, autopilot 계속 가동 중):
    //    장후 POST /api/morning/generate(당일 보고서 멱등 반환) -> POST /api/morning/close 성과 기록 정상 완료
    setClock(at(tradingDay, '15:35:00'));
    currentHoldingPrice = 75_000;
    currentTotalEquity = 10_500_000; // 3,000,000 현금 + 100주 * 75,000원 = 10,500,000원

    const postCloseGen = await postApi('/api/morning/generate');
    assert.equal(postCloseGen.status, 200);
    assert.equal((postCloseGen.body.report as { id: string }).id, report.id);

    const closeRes = await postApi('/api/morning/close', { id: report.id });
    assert.equal(closeRes.status, 200);
    assert.equal(closeRes.body.message, '장후 계좌와 보유 유지 결과를 기록했습니다.');

    const morningViewRes = await originalFetch(`${srv.url}/api/morning?day=${tradingDay}`);
    assert.equal(morningViewRes.status, 200);
    const morningView = (await morningViewRes.json()) as {
      report: { id: string } | null;
      close: {
        equity: number;
        change: number;
        hold: number;
        difference: number;
        predictions: Array<{ code: string; close: number | null }>;
      } | null;
    };
    assert.equal(morningView.report?.id, report.id);
    assert.ok(morningView.close);
    assert.equal(morningView.close.equity, 10_500_000);
    assert.equal(morningView.close.change, 500_000);
    assert.equal(morningView.close.hold, 10_500_000);
    assert.equal(morningView.close.difference, 0);
    assert.equal(morningView.close.predictions[0]?.code, '005930');
    assert.equal(morningView.close.predictions[0]?.close, 75_000);

    // autopilot을 해제한 상태에서도 수동 realtime 세션이 없으므로 approve·carry/start는 계속 400 차단
    const disarmRes = await postApi('/api/autopilot/disarm', {});
    assert.equal(disarmRes.status, 200);
    const approveWithoutRealtime = await postApi('/api/morning/approve', { id: report.id });
    assert.equal(approveWithoutRealtime.status, 400);
    const carryWithoutRealtime = await postApi('/api/morning/carry/start');
    assert.equal(carryWithoutRealtime.status, 400);

    // 6) 수능 특별 개장일(2026-11-19, 공식 마감 16:30): 15:45 조기 마감 차단 -> 16:30 정상 마감
    const csatDay = '2026-11-19';
    setClock(at(csatDay, '08:50:00'));
    const csatGen = await postApi('/api/morning/generate');
    assert.equal(csatGen.status, 200);
    const csatId = (csatGen.body.report as { id: string }).id;

    setClock(at(csatDay, '15:45:00'));
    const csatEarly = await postApi('/api/morning/close', { id: csatId });
    assert.equal(csatEarly.status, 400);
    assert.equal(store.morningClose(csatId), null);

    setClock(at(csatDay, '16:30:00'));
    const csatOk = await postApi('/api/morning/close', { id: csatId });
    assert.equal(csatOk.status, 200);
    assert.ok(store.morningClose(csatId));

    // 7) 평일 KRX 휴장일(2026-12-25 성탄절 금요일 · 2027-05-03 노동절 대체공휴일 월요일) 및 미검증 연도(2028-01-03 월요일):
    //    보고서가 존재하고 16:00 KST가 되어도 POST /api/morning/close는 Fail-Closed 400 거부
    for (const blockedDay of ['2026-12-25', '2027-05-03', '2028-01-03']) {
      setClock(at(blockedDay, '08:50:00'));
      const holidayGen = await postApi('/api/morning/generate');
      assert.equal(holidayGen.status, 200);
      const holidayReportId = (holidayGen.body.report as { id: string }).id;

      setClock(at(blockedDay, '16:00:00'));
      const holidayClose = await postApi('/api/morning/close', { id: holidayReportId });
      assert.equal(holidayClose.status, 400, `${blockedDay} 비거래일/미확정일 마감이 거부되어야 합니다`);
      assert.match(String(holidayClose.body.error), /당일 계획과 공식 거래시간을 확인하세요/);
      assert.equal(store.morningClose(holidayReportId), null);
    }
  } finally {
    await srv.close();
    store.close();
  }
});

test('[#417-B] reader.cancel() 무한 대기 타임아웃 방어, 미세 시계 오차 허용치, GET /api/morning closeWarning 세션 유실 정합화를 검증한다', async (t) => {
  // 1) 스트림 크기 초과 시 reader.cancel()이 영구 미해결(hung)되어도 STREAM_CANCEL_TIMEOUT_MS 내에 안전 탈출
  assert.equal(STREAM_CANCEL_TIMEOUT_MS, 500);
  const nowMs = Date.parse('2026-12-08T08:50:00+09:00');
  let cancelCalled = false;
  const hungCancelTransport = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(FRED_RESPONSE_MAX_BYTES + 1024));
      },
      cancel() {
        cancelCalled = true;
        return new Promise<void>(() => {
          // 의도적 무한 대기: cancelReaderWithTimeout이 없으면 영구 블로킹됨
        });
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;

  const t0 = Date.now();
  const indicators = await collectIndicators(nowMs, hungCancelTransport);
  const elapsedMs = Date.now() - t0;
  assert.equal(cancelCalled, true);
  assert.ok(elapsedMs < 3_000, `hung reader.cancel() 타임아웃 방어 실패(elapsed=${elapsedMs}ms)`);
  assert.equal(indicators.every((ind) => ind.latest === null), true);

  // 2) shouldApplyFeedWideKstOffset 미세 시계 오차(5분) 허용치 검증
  assert.equal(FEED_KST_OFFSET_CLOCK_SKEW_MS, 5 * 60_000);
  const samsungFeed = { publisher: '삼성전자 뉴스룸', url: SAMSUNG_FEED, fixUtcLabeledKst: true };
  const cutoff = Date.parse('2026-12-08T08:55:00+09:00'); // 2026-12-07T23:55:00.000Z

  // (2-a) 실제 UTC로 전환된 피드에서 발행 서버 시계가 +3분 앞서 있는 경우(23:58:00 +0000):
  //       과거 0초 임계치에서는 피드 전체에 -9h가 오적용되었으나, 5분 허용치 내에서는 오보정 0건으로 유지됨
  const slightlyAheadTrueUtcXml = rss(
    [
      rssItem('시계 +3분 드리프트 최신 UTC', 'https://news.samsung.com/kr/skew-3m', 'Mon, 07 Dec 2026 23:58:00 +0000'),
      rssItem('1시간 전 정상 UTC 기사', 'https://news.samsung.com/kr/real-utc-prev', 'Mon, 07 Dec 2026 22:55:00 +0000'),
    ].join(''),
  );
  const parsedTrueUtcSkew = parseNews(slightlyAheadTrueUtcXml, samsungFeed, cutoff, cutoff);
  assert.equal(parsedTrueUtcSkew.length, 1);
  assert.equal(parsedTrueUtcSkew[0]!.url, 'https://news.samsung.com/kr/real-utc-prev');
  assert.equal(parsedTrueUtcSkew[0]!.publishedAt, '2026-12-07T22:55:00.000Z');
  assert.equal(parsedTrueUtcSkew[0]!.rawPublishedAt, undefined);

  // (2-b) KST-as-UTC 피드에서 최신 기사 1건만 있고 발행 서버 시계가 +2분 앞서 있는 경우(08:57:00 +0000):
  //       rawPublished - 9h = cutoff + 2m <= cutoff + 5m 이므로 피드 단위 KST-as-UTC 감지가 누락되지 않고,
  //       같은 피드의 전일 심야 기사(23:10 +0000)는 정상 -9h 보정되며 미래 기사(08:57) 자체는 cutoff 가드로 제외됨
  const kstAsUtcWith2mSkewXml = rss(
    [
      rssItem('KST-as-UTC +2분 드리프트', 'https://news.samsung.com/kr/kst-skew-2m', 'Tue, 08 Dec 2026 08:57:00 +0000'),
      rssItem('전일 심야 KST-as-UTC', 'https://news.samsung.com/kr/kst-prev-night', 'Mon, 07 Dec 2026 23:10:00 +0000'),
    ].join(''),
  );
  const parsedKstSkew = parseNews(kstAsUtcWith2mSkewXml, samsungFeed, cutoff, cutoff);
  assert.equal(parsedKstSkew.length, 1);
  assert.equal(parsedKstSkew[0]!.url, 'https://news.samsung.com/kr/kst-prev-night');
  assert.equal(parsedKstSkew[0]!.publishedAt, '2026-12-07T14:10:00.000Z');
  assert.equal(parsedKstSkew[0]!.rawPublishedAt, '2026-12-07T23:10:00.000Z');

  // 3) 승인된 장전 보고서가 존재하는 상태에서 서버 재기동 등으로 수동 realtime 세션이 유실(morningCloseTime === null)되었을 때
  //    GET /api/morning의 closeWarning이 POST /api/morning/close와 동일하게 공식 KRX 마감 폴백을 반영하는지 검증
  const tradingDay = '2026-12-08';
  const at = (day: string, hhmmss: string) => Date.parse(`${day}T${hhmmss}+09:00`);
  let clockMs = at(tradingDay, '15:29:00');
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'paper-k', secret: 'paper-s', account: '50123456', product: '01' });
  const account = kis.accountFingerprint();
  seedMasterAndBarsForDay(store, '005930', '20261207', new Date(at(tradingDay, '08:40:00')).toISOString());

  // realtime config 미주입 = 세션 유실 상태
  const srv = await startTestServer(store, kis, undefined, { now: () => clockMs });
  try {
    const { buildMorning } = await import('../server/morning.ts');
    const { disconnectedConnection } = await import('../shared/status.ts');
    const approvedReport = buildMorning(store, disconnectedConnection(false), at(tradingDay, '08:30:00'), [], []);
    approvedReport.cash = 3_000_000;
    approvedReport.equity = 10_000_000;
    store.saveMorning(account, approvedReport);
    store.approveMorning(account, tradingDay, approvedReport.id, approvedReport.createdAt);

    // 마감 전(15:29 KST)에는 closeWarning === null
    const beforeCloseRes = await fetch(`${srv.url}/api/morning?day=${tradingDay}`);
    assert.equal(beforeCloseRes.status, 200);
    assert.equal(((await beforeCloseRes.json()) as { closeWarning: unknown }).closeWarning, null);

    // 마감 직후(15:30 KST): realtime 세션이 유실되었더라도 확정 KRX 거래일(15:30) 폴백으로 MISSING_CLOSE(canClose: true) 표시
    clockMs = at(tradingDay, '15:30:00');
    const afterCloseRes = await fetch(`${srv.url}/api/morning?day=${tradingDay}`);
    assert.equal(afterCloseRes.status, 200);
    const afterCloseJson = (await afterCloseRes.json()) as { closeWarning: Record<string, unknown> | null };
    assert.deepEqual(afterCloseJson.closeWarning, {
      missing: true,
      reason: 'missing',
      canClose: true,
      reasonCode: 'MISSING_CLOSE',
      reasons: ['장후 마감 기록이 없습니다.'],
    });
  } finally {
    await srv.close();
    store.close();
  }
});
