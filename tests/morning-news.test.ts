import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectIndicators,
  collectNews,
  INDICATOR_FRESH_MAX_DAYS,
  INDICATOR_STALE_MAX_DAYS,
  parseNews,
} from '../server/morning-news.ts';
import { collectPublicDocuments } from '../server/morning-analysis.ts';
import { buildMorning } from '../server/morning.ts';
import { buildAutopilotSignalBook } from '../server/autopilot/signal-book.ts';
import { DEFAULT_PAPER_AUTOPILOT_POLICY } from '../shared/paper-autopilot.ts';
import { KisClient } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import { disconnectedConnection } from '../shared/status.ts';
import { addDays, masterUrl } from '../shared/market-data.ts';
import {
  APPROVAL_BLOCK_TEXT,
  isIndependentCounter,
  sourceInstitutionId,
  type MorningIndicator,
} from '../shared/morning.ts';
import { dailyFixture } from './backtest-fixture.ts';

const SAMSUNG_FEED = 'https://news.samsung.com/kr/feed';
const NVIDIA_FEED = 'https://nvidianews.nvidia.com/releases.xml';
const FED_FEED = 'https://www.federalreserve.gov/feeds/press_all.xml';
const BOK_POLICY_FEED = 'https://www.bok.or.kr/portal/bbs/P0000559/news.rss?menuNo=200690';

function rss(items: string) {
  return `<rss version="2.0"><channel>${items}</channel></rss>`;
}

function rssItem(title: string, link: string, pubDate: string, description = '요약 본문') {
  return `<item><title>${title}</title><link><![CDATA[${link}]]></link><pubDate>${pubDate}</pubDate><description><![CDATA[${description}]]></description></item>`;
}

function mockFeedTransport(byUrl: Record<string, string>): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const body = byUrl[url] ?? rss('');
    return new Response(body, { status: 200, headers: { 'content-type': 'application/xml' } });
  }) as typeof fetch;
}

test('엔비디아 RSS는 명시 허용된 https://blogs.nvidia.com 링크만 수집하고 미허용 외부 호스트·스킴·포트·userinfo를 모두 차단한다', async () => {
  const cutoff = Date.parse('2026-12-08T08:55:00+09:00');
  const validDate = 'Mon, 07 Dec 2026 20:00:00 +0000';
  const nvidiaXml = rss(
    [
      rssItem('블로그 공식 발표', 'https://blogs.nvidia.com/blog/blackwell-ultra/', validDate),
      rssItem('뉴스룸 원 출처 발표', 'https://nvidianews.nvidia.com/news/release-2026', validDate),
      rssItem('악성 외부 호스트', 'https://evil.example.com/blog/phish', validDate),
      rssItem('접미어 스푸핑 호스트', 'https://blogs.nvidia.com.evil.com/blog/spoof', validDate),
      rssItem('동일 등록 도메인 타 서브도메인', 'https://developer.nvidia.com/blog/not-allowed', validDate),
      rssItem('HTTP 다운그레이드', 'http://blogs.nvidia.com/blog/insecure', validDate),
      rssItem('비표준 포트 차단', 'https://blogs.nvidia.com:8443/blog/port', validDate),
      rssItem('userinfo 포함 차단', 'https://user@blogs.nvidia.com/blog/userinfo', validDate),
      rssItem('username+password 포함 차단', 'https://user:pass@blogs.nvidia.com/blog/cred', validDate),
      rssItem('위험 스킴 차단', 'javascript:alert(1)', validDate),
    ].join(''),
  );
  // 타 피드에 blogs.nvidia.com이 삽입되어도 전역 완화가 없으므로 반드시 차단되어야 한다.
  const fedXml = rss(
    [
      rssItem('타 피드 내 엔비디아 블로그 위장 링크', 'https://blogs.nvidia.com/blog/cross-feed', validDate),
      rssItem('연준 정상 기사', 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261207a.htm', validDate),
    ].join(''),
  );

  const { news } = await collectNews(cutoff, mockFeedTransport({ [NVIDIA_FEED]: nvidiaXml, [FED_FEED]: fedXml }), '');

  const nvidiaItems = news.filter((item) => item.publisher === '엔비디아 뉴스룸');
  assert.deepEqual(
    nvidiaItems.map((item) => item.url).sort(),
    ['https://blogs.nvidia.com/blog/blackwell-ultra/', 'https://nvidianews.nvidia.com/news/release-2026'],
  );

  const fedItems = news.filter((item) => item.publisher === '미국 연준');
  assert.deepEqual(
    fedItems.map((item) => item.url),
    ['https://www.federalreserve.gov/newsevents/pressreleases/monetary20261207a.htm'],
  );
});

test('parseNews는 비안전한 allowedLinkOrigins(http·비표준 포트·userinfo·경로·와일드카드)를 Fail-Closed 차단한다', () => {
  const cutoff = Date.parse('2026-12-08T08:55:00+09:00');
  const validDate = 'Mon, 07 Dec 2026 20:00:00 +0000';
  const xml = rss(
    [
      rssItem('http 링크', 'http://blogs.nvidia.com/post', validDate),
      rssItem('포트 링크', 'https://blogs.nvidia.com:8443/post', validDate),
      rssItem('userinfo 링크', 'https://user@blogs.nvidia.com/post', validDate),
      rssItem('경로 허용 시도', 'https://blogs.nvidia.com/post', validDate),
      rssItem('와일드카드 시도', 'https://sub.nvidia.com/post', validDate),
    ].join(''),
  );

  const items = parseNews(
    xml,
    {
      publisher: '엔비디아 뉴스룸',
      url: NVIDIA_FEED,
      allowedLinkOrigins: [
        'http://blogs.nvidia.com',
        'https://blogs.nvidia.com:8443',
        'https://user@blogs.nvidia.com',
        'https://blogs.nvidia.com/blog',
        'https://*.nvidia.com',
      ],
    },
    cutoff,
  );
  assert.equal(items.length, 0);
});

test('collectPublicDocuments는 https://blogs.nvidia.com 원문을 허용하되 비표준 포트·userinfo·http는 차단한다', async () => {
  const items = [
    {
      publisher: '엔비디아 뉴스룸',
      title: 'NVIDIA Blackwell earnings guidance',
      url: 'https://blogs.nvidia.com/blog/blackwell-earnings/',
      publishedAt: '2026-12-07T20:00:00.000Z',
    },
    {
      publisher: '엔비디아 뉴스룸',
      title: '포트 우회 시도',
      url: 'https://blogs.nvidia.com:8443/blog/port',
      publishedAt: '2026-12-07T20:00:00.000Z',
    },
    {
      publisher: '엔비디아 뉴스룸',
      title: 'userinfo 우회 시도',
      url: 'https://user@blogs.nvidia.com/blog/userinfo',
      publishedAt: '2026-12-07T20:00:00.000Z',
    },
    {
      publisher: '엔비디아 뉴스룸',
      title: 'http 우회 시도',
      url: 'http://blogs.nvidia.com/blog/http',
      publishedAt: '2026-12-07T20:00:00.000Z',
    },
  ];
  const { docs, coverage } = await collectPublicDocuments(items, async (item) => ({ item, text: 'A'.repeat(250) }));
  assert.deepEqual(
    docs.map((d) => d.item.url),
    ['https://blogs.nvidia.com/blog/blackwell-earnings/'],
  );
  assert.equal(coverage.attempted, 1);
  assert.equal(coverage.collected, 1);
});

test('엔비디아 복수 공식 호스트는 단일 기관 슬롯(nvidia.com)으로 통합되고 failedPublishers 중복을 제거한다', async () => {
  const newsroom = {
    publisher: '엔비디아 뉴스룸',
    title: 'NVIDIA quarterly earnings release',
    url: 'https://nvidianews.nvidia.com/news/earnings-2026',
    publishedAt: '2026-12-07T20:00:00.000Z',
  };
  const blog = {
    publisher: '엔비디아 뉴스룸',
    title: 'NVIDIA Blackwell architecture projection',
    url: 'https://blogs.nvidia.com/blog/blackwell-projection/',
    publishedAt: '2026-12-07T19:00:00.000Z',
  };

  assert.equal(sourceInstitutionId(newsroom), 'nvidia.com');
  assert.equal(sourceInstitutionId(blog), 'nvidia.com');
  // 명시적 매핑만 허용(와일드카드 금지)
  assert.equal(
    sourceInstitutionId({ publisher: 'NVIDIA Dev', url: 'https://developer.nvidia.com/blog/post' }),
    'developer.nvidia.com',
  );
  assert.equal(isIndependentCounter([newsroom], blog), false);

  const items = [
    newsroom,
    blog,
    {
      publisher: '미국 연준',
      title: 'Federal Reserve monetary policy statement',
      url: 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261207a.htm',
      publishedAt: '2026-12-07T18:00:00.000Z',
    },
    {
      publisher: '유럽중앙은행',
      title: 'ECB inflation projection update',
      url: 'https://www.ecb.europa.eu/press/pr/date/2026/html/ecb.mp261207.en.html',
      publishedAt: '2026-12-07T17:00:00.000Z',
    },
    {
      publisher: '한국은행 통화정책',
      title: '통화정책방향(2026.12.07)',
      url: 'https://www.bok.or.kr/portal/bbs/P0000559/view.do?nttId=1207',
      publishedAt: '2026-12-07T16:00:00.000Z',
    },
    {
      publisher: '삼성전자 뉴스룸',
      title: '삼성전자 4분기 실적 전망 발표',
      url: 'https://news.samsung.com/kr/earnings-outlook-2026',
      publishedAt: '2026-12-07T15:00:00.000Z',
    },
  ];

  const { docs, coverage } = await collectPublicDocuments(items, async (item) => ({ item, text: 'A'.repeat(250) }));
  assert.equal(docs.length, 5);
  assert.equal(coverage.attempted, 5);
  assert.equal(coverage.collected, 5);
  const institutions = docs.map((d) => sourceInstitutionId(d.item));
  assert.equal(new Set(institutions).size, 5);
  assert.equal(institutions.filter((id) => id === 'nvidia.com').length, 1);

  // 두 엔비디아 URL 수집이 모두 실패해도 기관 슬롯 단일화로 failedPublishers에 1회만 기록
  const nvidiaFailed = await collectPublicDocuments([newsroom, blog], async () => {
    throw new Error('upstream timeout');
  });
  assert.deepEqual(nvidiaFailed.coverage, {
    attempted: 1,
    collected: 0,
    failed: 1,
    failedPublishers: ['엔비디아 뉴스룸'],
  });

  // 서로 다른 기관이 동일 발행자명을 갖더라도 failedPublishers 중복 제거 및 failed 건수 보존
  const duplicatePublisherFailed = await collectPublicDocuments(
    [
      {
        publisher: '공통 발행처',
        title: 'Fed policy',
        url: 'https://www.federalreserve.gov/newsevents/pressreleases/dup1.htm',
        publishedAt: '2026-12-07T18:00:00.000Z',
      },
      {
        publisher: '공통 발행처',
        title: 'ECB policy',
        url: 'https://www.ecb.europa.eu/press/pr/date/2026/html/dup2.en.html',
        publishedAt: '2026-12-07T17:00:00.000Z',
      },
    ],
    async () => {
      throw new Error('network error');
    },
  );
  assert.deepEqual(duplicatePublisherFailed.coverage, {
    attempted: 2,
    collected: 0,
    failed: 2,
    failedPublishers: ['공통 발행처'],
  });
});

test('삼성전자 뉴스룸 KST-as-UTC 피드는 피드 전체 UTC 표기 항목에 일관 -9h 보정을 적용하고 정상 UTC 전환 피드는 오보정이 0건이다', async () => {
  // 2026-12-08 08:55:00 KST (= 2026-12-07T23:55:00.000Z)
  const cutoffMorning = Date.parse('2026-12-08T08:55:00+09:00');
  const samsungXml = rss(
    [
      // 당일 08:00 KST 기사를 +0000으로 오표기 (-9h 보정 시 08:00 KST <= 08:55 KST)
      rssItem('삼성 당일 오전 +0000 오표기', 'https://news.samsung.com/kr/morning-plus0000', 'Tue, 08 Dec 2026 08:00:00 +0000'),
      // GMT 표기 오표기
      rssItem('삼성 당일 오전 GMT 오표기', 'https://news.samsung.com/kr/morning-gmt', 'Tue, 08 Dec 2026 08:30:00 GMT'),
      // 정확히 cutoff 경계 (08:55 KST)
      rssItem('삼성 cutoff 경계 +0000', 'https://news.samsung.com/kr/morning-boundary', 'Tue, 08 Dec 2026 08:55:00 +0000'),
      // cutoff 1초 초과 미래 (08:55:01 KST) -> 차단
      rssItem('삼성 cutoff 1초 초과 미래', 'https://news.samsung.com/kr/future-1s', 'Tue, 08 Dec 2026 08:55:01 +0000'),
      // 내일 기사 -> 차단
      rssItem('삼성 내일 기사', 'https://news.samsung.com/kr/future-tomorrow', 'Wed, 09 Dec 2026 08:00:00 +0000'),
      // 같은 KST-as-UTC 피드 내 전일 심야 기사(23:00 KST 오표기) -> 피드 단위 일관 -9h 보정으로 정렬 역전 방지
      rssItem('삼성 전일 심야 KST-as-UTC', 'https://news.samsung.com/kr/prev-night-kst', 'Mon, 07 Dec 2026 23:00:00 +0000'),
    ].join(''),
  );
  // 타 피드(한국은행)에 동일한 +0000 미래 시각이 주어져도 절대 보정되지 않고 차단되어야 한다.
  const bokXml = rss(
    rssItem('한국은행 +0000 미래 기사', 'https://www.bok.or.kr/portal/bbs/P0000559/view.do?nttId=999', 'Tue, 08 Dec 2026 08:00:00 +0000'),
  );

  const { news } = await collectNews(
    cutoffMorning,
    mockFeedTransport({ [SAMSUNG_FEED]: samsungXml, [BOK_POLICY_FEED]: bokXml }),
    '',
  );

  assert.equal(news.filter((n) => n.publisher === '한국은행 통화정책').length, 0);

  const byUrl = new Map(news.map((item) => [item.url, item]));
  assert.equal(byUrl.size, 4);

  const plus0000 = byUrl.get('https://news.samsung.com/kr/morning-plus0000')!;
  assert.equal(plus0000.publishedAt, '2026-12-07T23:00:00.000Z');
  assert.equal(plus0000.rawPublishedAt, '2026-12-08T08:00:00.000Z');
  assert.ok(Date.parse(plus0000.publishedAt) <= cutoffMorning);

  const gmt = byUrl.get('https://news.samsung.com/kr/morning-gmt')!;
  assert.equal(gmt.publishedAt, '2026-12-07T23:30:00.000Z');
  assert.equal(gmt.rawPublishedAt, '2026-12-08T08:30:00.000Z');

  const boundary = byUrl.get('https://news.samsung.com/kr/morning-boundary')!;
  assert.equal(boundary.publishedAt, '2026-12-07T23:55:00.000Z');
  assert.equal(boundary.rawPublishedAt, '2026-12-08T08:55:00.000Z');

  const prevNight = byUrl.get('https://news.samsung.com/kr/prev-night-kst')!;
  assert.equal(prevNight.publishedAt, '2026-12-07T14:00:00.000Z');
  assert.equal(prevNight.rawPublishedAt, '2026-12-07T23:00:00.000Z');
  assert.ok(plus0000.publishedAt > prevNight.publishedAt);

  assert.equal(byUrl.has('https://news.samsung.com/kr/future-1s'), false);
  assert.equal(byUrl.has('https://news.samsung.com/kr/future-tomorrow'), false);

  // 정상 UTC로 전환된 피드(미래 오표기 항목 없음)는 오보정 0건으로 원시 UTC 시각을 그대로 유지한다.
  const convertedUtcXml = rss(
    rssItem('삼성 정상 UTC 전환 기사', 'https://news.samsung.com/kr/normal-utc', 'Mon, 07 Dec 2026 23:00:00 +0000'),
  );
  const { news: convertedNews } = await collectNews(
    cutoffMorning,
    mockFeedTransport({ [SAMSUNG_FEED]: convertedUtcXml }),
    '',
  );
  assert.equal(convertedNews.length, 1);
  assert.equal(convertedNews[0]!.publishedAt, '2026-12-07T23:00:00.000Z');
  assert.equal(convertedNews[0]!.rawPublishedAt, undefined);
});

test('삼성전자 뉴스룸이 향후 정상 +0900으로 발행하면 보정이 적용되지 않고 +0900 미래 기사는 엄격 차단된다', async () => {
  const cutoff = Date.parse('2026-12-08T08:55:00+09:00');
  const samsungXml = rss(
    [
      rssItem('삼성 정상 +0900 과거 기사', 'https://news.samsung.com/kr/kst-past', 'Tue, 08 Dec 2026 08:00:00 +0900'),
      rssItem('삼성 정상 +0900 미래 기사(10시)', 'https://news.samsung.com/kr/kst-future-10', 'Tue, 08 Dec 2026 10:00:00 +0900'),
      rssItem('삼성 정상 +0900 미래 기사(16시)', 'https://news.samsung.com/kr/kst-future-16', 'Tue, 08 Dec 2026 16:00:00 +0900'),
    ].join(''),
  );

  const { news } = await collectNews(cutoff, mockFeedTransport({ [SAMSUNG_FEED]: samsungXml }), '');
  assert.equal(news.length, 1);
  assert.equal(news[0]!.url, 'https://news.samsung.com/kr/kst-past');
  assert.equal(news[0]!.publishedAt, '2026-12-07T23:00:00.000Z');
  assert.equal(news[0]!.rawPublishedAt, undefined);
});

test('collectIndicators는 10일 이내 신선 관측, 10~45일 지연(stale) 관측, 45일 초과 Fail-Closed null을 정확히 구분한다', async () => {
  // 2026-12-08 16:00:00 KST (= 2026-12-08T07:00:00.000Z) — 이슈 #399 실측 기준(2026-11-23 -> 15.3일 경과)
  const now = Date.parse('2026-12-08T16:00:00+09:00');
  const requestedUrls: string[] = [];

  const transport = (async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes('id=SP500')) {
      return new Response(
        [
          'observation_date,SP500',
          '2026-12-04,6050.25',
          '2026-12-07,6012.50',
          '2026-12-09,9999.00', // 미래 관측일 제외
        ].join('\n'),
        { status: 200 },
      );
    }
    if (url.includes('id=DEXKOUS')) {
      return new Response(
        [
          'observation_date,DEXKOUS',
          '2026-11-20,1398.40',
          '2026-11-23,1405.20',
          '2026-11-26,.', // FRED 공휴일 결측치 무시
          '2026-02-30,1500.00', // 비유효 달력 날짜 무시
        ].join('\n'),
        { status: 200 },
      );
    }
    if (url.includes('id=DGS10')) {
      // 46일 전(45일 상한 초과) -> Fail-Closed null
      return new Response(
        [
          'observation_date,DGS10',
          '2026-10-22,4.15',
          '2026-10-23,4.22',
        ].join('\n'),
        { status: 200 },
      );
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const indicators = await collectIndicators(now, transport);
  assert.equal(requestedUrls.length, 3);
  assert.ok(requestedUrls.every((u) => u.includes('cosd=2026-10-09')));

  const sp500 = indicators.find((i) => i.id === 'SP500')!;
  assert.equal(sp500.date, '2026-12-07');
  assert.equal(sp500.latest, 6012.5);
  assert.equal(sp500.previous, 6050.25);
  assert.equal(sp500.stale, false);
  assert.equal(sp500.ageDays, 1.3);
  assert.equal(sp500.staleReason, undefined);

  const krw = indicators.find((i) => i.id === 'DEXKOUS')!;
  assert.equal(krw.date, '2026-11-23');
  assert.equal(krw.latest, 1405.2);
  assert.equal(krw.previous, 1398.4);
  assert.equal(krw.stale, true);
  assert.equal(krw.ageDays, 15.3);
  assert.ok(krw.staleReason?.includes('2026-11-23'));
  assert.ok(krw.staleReason?.includes('15.3'));

  const dgs10 = indicators.find((i) => i.id === 'DGS10')!;
  assert.equal(dgs10.date, null);
  assert.equal(dgs10.latest, null);
  assert.equal(dgs10.previous, null);
  assert.equal(dgs10.stale, false);
  assert.equal(dgs10.ageDays, null);
  assert.equal(dgs10.staleReason, undefined);
});

test('collectIndicators는 정확히 10일·45일 경계와 오염 CSV 헤더를 엄격 판정한다', async () => {
  const baseDate = '2026-11-01';
  const baseMs = Date.parse(baseDate);
  const csvFor = (id: string) => `observation_date,${id}\n2026-10-30,100\n${baseDate},105`;

  // 정확히 10일(신선) vs 10일+1초(지연)
  const freshAtExact10 = await collectIndicators(
    baseMs + INDICATOR_FRESH_MAX_DAYS * 86400000,
    (async (input: string | URL | Request) => {
      const id = new URL(String(input)).searchParams.get('id')!;
      return new Response(csvFor(id), { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(freshAtExact10.find((i) => i.id === 'DEXKOUS')!.stale, false);
  assert.equal(freshAtExact10.find((i) => i.id === 'DEXKOUS')!.ageDays, 10);

  const staleJustOver10 = await collectIndicators(
    baseMs + INDICATOR_FRESH_MAX_DAYS * 86400000 + 1000,
    (async (input: string | URL | Request) => {
      const id = new URL(String(input)).searchParams.get('id')!;
      return new Response(csvFor(id), { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(staleJustOver10.find((i) => i.id === 'DEXKOUS')!.stale, true);

  // 정확히 45일(지연 허용) vs 45일+1초(Fail-Closed null)
  const staleAtExact45 = await collectIndicators(
    baseMs + INDICATOR_STALE_MAX_DAYS * 86400000,
    (async (input: string | URL | Request) => {
      const id = new URL(String(input)).searchParams.get('id')!;
      return new Response(csvFor(id), { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(staleAtExact45.find((i) => i.id === 'DEXKOUS')!.stale, true);
  assert.equal(staleAtExact45.find((i) => i.id === 'DEXKOUS')!.ageDays, 45);
  assert.equal(staleAtExact45.find((i) => i.id === 'DEXKOUS')!.latest, 105);

  const nullOver45 = await collectIndicators(
    baseMs + INDICATOR_STALE_MAX_DAYS * 86400000 + 1000,
    (async (input: string | URL | Request) => {
      const id = new URL(String(input)).searchParams.get('id')!;
      return new Response(csvFor(id), { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(nullOver45.find((i) => i.id === 'DEXKOUS')!.latest, null);
  assert.equal(nullOver45.find((i) => i.id === 'DEXKOUS')!.date, null);

  // 접두사 위장 CSV 헤더 차단
  const badHeader = await collectIndicators(
    baseMs + 86400000,
    (async (input: string | URL | Request) => {
      const id = new URL(String(input)).searchParams.get('id')!;
      return new Response(`observation_date,${id}_FAKE\n2026-10-30,100\n${baseDate},105`, { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(badHeader.every((i) => i.latest === null), true);

  // UTF-8 BOM(\uFEFF 및 원시 바이트 EF BB BF)이 선두에 포함된 FRED CSV도 정상 파싱
  const bomParsed = await collectIndicators(
    baseMs + 86400000,
    (async (input: string | URL | Request) => {
      const id = new URL(String(input)).searchParams.get('id')!;
      if (id === 'SP500') {
        const bytes = Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(csvFor(id), 'utf8'),
        ]);
        return new Response(bytes, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
      }
      return new Response('\uFEFF' + csvFor(id), { status: 200 });
    }) as typeof fetch,
  );
  assert.equal(bomParsed.every((i) => i.date === baseDate && i.latest === 105 && i.previous === 100), true);
});

test('buildMorning은 stale DEXKOUS를 거시 주의(50% 축소)로 오판하지 않고 경고 분리 및 삼성 보정 기사를 보존한다', () => {
  const store = new Store(':memory:');
  try {
    const now = Date.parse('2026-12-08T08:55:00+09:00');
    const at = new Date(now).toISOString();
    const { run, bars } = dailyFixture();
    const rows = Array.from({ length: 21 }, (_, i) => ({
      ...bars[0],
      date: addDays('20261115', i),
      collectedAt: at,
      high: 20,
      low: 10,
      close: i === 20 ? 20 : 12,
      volume: i === 20 ? 200 : 100,
    }));
    store.saveDaily({ ...run, to: rows[20]!.date, status: { ...run.status, lastSuccessAt: at } }, rows);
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
            name: '삼성전자',
            liquidation: false,
            tradingHalted: false,
          },
        ],
      },
    ]);
    const conn = disconnectedConnection(true);
    conn.balance = { cash: 1_000_000, totalEquity: 1_000_000, positions: [] };
    conn.status = { ...conn.status, complete: true, phase: 'ready', lastSuccessAt: at };

    const freshIndicators: MorningIndicator[] = [
      { id: 'SP500', name: '미국 S&P 500 지수', url: 'https://fred.stlouisfed.org/sp500', date: '2026-12-07', latest: 5900, previous: 6000, stale: false, ageDays: 1 },
      { id: 'DEXKOUS', name: '달러당 원화 환율', url: 'https://fred.stlouisfed.org/krw', date: '2026-12-07', latest: 1415, previous: 1395, stale: false, ageDays: 1 },
    ];
    const staleKrwIndicators: MorningIndicator[] = [
      freshIndicators[0]!,
      {
        id: 'DEXKOUS',
        name: '달러당 원화 환율',
        url: 'https://fred.stlouisfed.org/krw',
        date: '2026-11-23',
        latest: 1415,
        previous: 1395,
        stale: true,
        ageDays: 15.3,
        staleReason: '지연 관측',
      },
    ];
    const samsungCorrectedNews = parseNews(
      rss(rssItem('삼성전자 당일 오전 보도', 'https://news.samsung.com/kr/morning', 'Tue, 08 Dec 2026 08:00:00 +0000')),
      { publisher: '삼성전자 뉴스룸', url: SAMSUNG_FEED, fixUtcLabeledKst: true },
      now,
    );

    const cautiousReport = buildMorning(store, conn, now, samsungCorrectedNews, [], freshIndicators);
    const staleKrwReport = buildMorning(store, conn, now, samsungCorrectedNews, [], staleKrwIndicators);

    assert.equal(cautiousReport.candidates[0]!.limit, 500_000);
    assert.equal(staleKrwReport.candidates[0]!.limit, 1_000_000);
    assert.equal(staleKrwReport.approvalBlocked, false);
    assert.ok(staleKrwReport.gaps.some((g) => g.includes('DEXKOUS') && g.includes('지연 관측')));
    assert.equal(staleKrwReport.news.length, 1);
    assert.equal(staleKrwReport.news[0]!.rawPublishedAt, '2026-12-08T08:00:00.000Z');

    // 비레짐 지표(DGS10) 지연 경고는 '거시 주의 판정 제외'를 포함하지 않고, SP500/DEXKOUS만 포함한다.
    const mixedStaleIndicators: MorningIndicator[] = [
      {
        id: 'SP500',
        name: '미국 S&P 500 지수',
        url: 'https://fred.stlouisfed.org/sp500',
        date: '2026-11-22',
        latest: 5900,
        previous: 6000,
        stale: true,
        ageDays: 16.3,
      },
      {
        id: 'DEXKOUS',
        name: '달러당 원화 환율',
        url: 'https://fred.stlouisfed.org/krw',
        date: '2026-11-23',
        latest: 1415,
        previous: 1395,
        stale: true,
        ageDays: 15.3,
      },
      {
        id: 'DGS10',
        name: '미국 10년 국채 금리',
        url: 'https://fred.stlouisfed.org/dgs10',
        date: '2026-11-24',
        latest: 4.25,
        previous: 4.18,
        stale: true,
        ageDays: 14.3,
      },
    ];
    const mixedStaleReport = buildMorning(store, conn, now, [], [], mixedStaleIndicators);
    assert.equal(mixedStaleReport.approvalBlocked, false);
    const sp500Warn = mixedStaleReport.gaps.find((g) => g.includes('(SP500)'));
    const krwWarn = mixedStaleReport.gaps.find((g) => g.includes('(DEXKOUS)'));
    const dgs10Warn = mixedStaleReport.gaps.find((g) => g.includes('(DGS10)'));
    assert.ok(sp500Warn?.includes('지연 관측(2026-11-22, 16.3일 경과)') && sp500Warn.includes('거시 주의 판정 제외'));
    assert.ok(krwWarn?.includes('지연 관측(2026-11-23, 15.3일 경과)') && krwWarn.includes('거시 주의 판정 제외'));
    assert.ok(dgs10Warn?.includes('지연 관측(2026-11-24, 14.3일 경과)'));
    assert.equal(dgs10Warn?.includes('거시 주의 판정 제외'), false);
    assert.equal(
      [sp500Warn, krwWarn, dgs10Warn].some((w) => w?.includes(APPROVAL_BLOCK_TEXT)),
      false,
    );
  } finally {
    store.close();
  }
});

test('buildAutopilotSignalBook은 stale DEXKOUS를 신선 거시 주의 레짐으로 오판하지 않고 경고로 기록한다', async () => {
  const store = new Store(':memory:');
  try {
    const now = Date.parse('2026-12-08T08:55:00+09:00');
    const at = new Date(now).toISOString();
    const kis = new KisClient(
      { key: 'test', secret: 'test', account: '00000000', product: '01' },
      (async () => {
        throw new Error('offline fixture');
      }) as typeof fetch,
      0,
    );
    const conn = disconnectedConnection(true);
    conn.balance = { cash: 10_000_000, totalEquity: 10_000_000, positions: [] };
    conn.status = { ...conn.status, complete: true, phase: 'ready', lastSuccessAt: at };

    const freshIndicators: MorningIndicator[] = [
      { id: 'SP500', name: '미국 S&P 500 지수', url: 'https://fred.example/sp500', date: '2026-12-07', latest: 5900, previous: 6000, stale: false, ageDays: 1 },
      { id: 'DEXKOUS', name: '달러당 원화 환율', url: 'https://fred.example/krw', date: '2026-12-07', latest: 1415, previous: 1395, stale: false, ageDays: 1 },
    ];
    const staleKrwIndicators: MorningIndicator[] = [
      freshIndicators[0]!,
      { id: 'DEXKOUS', name: '달러당 원화 환율', url: 'https://fred.example/krw', date: '2026-11-23', latest: 1415, previous: 1395, stale: true, ageDays: 15.3 },
    ];

    const bookFresh = await buildAutopilotSignalBook({
      store,
      kis,
      account: kis.accountFingerprint(),
      day: '2026-12-08',
      nowMs: now,
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: conn,
      extraIndicators: freshIndicators,
    });
    assert.equal(bookFresh.cautiousMacro, true);

    const bookStale = await buildAutopilotSignalBook({
      store,
      kis,
      account: kis.accountFingerprint(),
      day: '2026-12-08',
      nowMs: now,
      openTime: '09:00',
      policy: DEFAULT_PAPER_AUTOPILOT_POLICY,
      connection: conn,
      extraIndicators: staleKrwIndicators,
    });
    assert.equal(bookStale.cautiousMacro, false);
    assert.ok(bookStale.warnings.some((w) => w.includes('DEXKOUS') && w.includes('지연 관측')));
  } finally {
    store.close();
  }
});
