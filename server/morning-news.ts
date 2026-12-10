import { canonicalSourceUrl, type MorningIndicator, type MorningItem } from '../shared/morning.ts';

export interface NewsFeedDefinition {
  publisher: string;
  url: string;
  /** 피드 자체 origin 외에 명시 허용할 https 기본 포트 링크 origin 목록. */
  allowedLinkOrigins?: readonly string[];
  /**
   * KST(+09:00) 벽시계 시각을 +0000/GMT/UTC로 오표기하는 피드 여부.
   * 피드 내 KST-as-UTC 미래 오표기 항목이 감지되면 피드 전체 UTC 표기 항목에 일관되게 -9시간 보정을 적용한다.
   */
  fixUtcLabeledKst?: boolean;
}

const KST_OFFSET_MS = 9 * 3600000;
/** 피드 서버와 수집 서버 간 미세 시계 오차(NTP/CMS 드리프트) 허용치(5분). */
export const FEED_KST_OFFSET_CLOCK_SKEW_MS = 5 * 60_000;
/** 오류·중단 경로에서 비정상 응답 스트림의 `reader.cancel()`이 무한 대기하지 않도록 하는 상한(ms). */
export const STREAM_CANCEL_TIMEOUT_MS = 500;
const UTC_TIMEZONE_SUFFIX = /(?:\s(?:GMT|UTC)|(?:\s|\d)[+-]00:?00|\dZ)$/i;
export const FRED_RESPONSE_MAX_BYTES = 16 * 1024;
const RSS_FEED_MAX_BYTES = 1024 * 1024;

export const INDICATOR_FRESH_MAX_DAYS = 10;
export const INDICATOR_STALE_MAX_DAYS = 45;
const INDICATOR_LOOKBACK_DAYS = 60;

const feeds: readonly NewsFeedDefinition[] = [
  { publisher: '삼성전자 뉴스룸', url: 'https://news.samsung.com/kr/feed', fixUtcLabeledKst: true },
  {
    publisher: '엔비디아 뉴스룸',
    url: 'https://nvidianews.nvidia.com/releases.xml',
    allowedLinkOrigins: ['https://blogs.nvidia.com'],
  },
  { publisher: '금융감독원 DART', url: 'https://dart.fss.or.kr/api/todayRSS.xml' },
  // allSettled 결과는 피드 순서이므로 중복 원문은 통화정책 채널 표기를 보존한다.
  { publisher: '한국은행 통화정책', url: 'https://www.bok.or.kr/portal/bbs/P0000559/news.rss?menuNo=200690' },
  { publisher: '한국은행 기타 보도자료', url: 'https://www.bok.or.kr/portal/bbs/B0000502/news.rss?menuNo=201265' },
  { publisher: '미 연준 연구진', url: 'https://www.federalreserve.gov/feeds/feds_notes.xml' },
  { publisher: '미국 연준', url: 'https://www.federalreserve.gov/feeds/press_all.xml' },
  { publisher: '유럽중앙은행', url: 'https://www.ecb.europa.eu/rss/press.html' },
];

function decodeEntities(text: string) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#(?:39|x27);|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function field(item: string, name: string) {
  return decodeEntities(new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>', 'i').exec(item)?.[1] ?? '').trim();
}

function isSafeHttpsDefaultOrigin(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    !url.hostname.includes('*')
  );
}

/**
 * RSS 항목 링크가 해당 피드 자체 origin 또는 피드별 명시 https 기본 포트 화이트리스트 origin인지 검증합니다.
 */
function isAllowedFeedLink(link: string, feed: NewsFeedDefinition): boolean {
  if (!URL.canParse(link) || !URL.canParse(feed.url)) return false;
  const linkUrl = new URL(link);
  const feedUrl = new URL(feed.url);
  if (!isSafeHttpsDefaultOrigin(linkUrl)) return false;
  if (isSafeHttpsDefaultOrigin(feedUrl) && linkUrl.origin === feedUrl.origin) return true;
  if (!feed.allowedLinkOrigins?.length) return false;
  return feed.allowedLinkOrigins.some((allowed) => {
    if (!URL.canParse(allowed)) return false;
    const allowedUrl = new URL(allowed);
    if (
      !isSafeHttpsDefaultOrigin(allowedUrl) ||
      allowedUrl.pathname !== '/' ||
      allowedUrl.search !== '' ||
      allowedUrl.hash !== ''
    ) {
      return false;
    }
    return linkUrl.origin === allowedUrl.origin;
  });
}

interface RawParsedFeedCandidate {
  readonly title: string;
  readonly link: string;
  readonly summary: string;
  readonly rawPublished: number;
  readonly hasUtcSuffix: boolean;
}

/**
 * 피드 단위로 KST-as-UTC 오표기 여부를 일관 판정한다.
 * - `feed.fixUtcLabeledKst` 대상 피드에서 미세 시계 오차(`FEED_KST_OFFSET_CLOCK_SKEW_MS`, 5분)를 넘어서는 미래 시각이면서
 *   `+9시간 + 미세 시계 오차` 이내(`referenceTime + skew < rawPublished <= referenceTime + 9h + skew`)인 UTC 접미사 항목이
 *   1건이라도 감지되면 해당 피드 응답 전체를 KST-as-UTC 피드로 판별해 모든 UTC 접미사 항목에 동일하게 `-9시간` 오프셋을 적용한다.
 * - 피드가 향후 정상 `+0900` 또는 실제 UTC로 전환되더라도 발행 서버 시계가 수 분 앞서 있는 정도의 드리프트로는 오보정이 발생하지 않는다(`#417`).
 */
function shouldApplyFeedWideKstOffset(
  candidates: readonly RawParsedFeedCandidate[],
  feed: NewsFeedDefinition,
  referenceTime: number,
): boolean {
  if (!feed.fixUtcLabeledKst) return false;
  const skewCeiling = referenceTime + FEED_KST_OFFSET_CLOCK_SKEW_MS;
  return candidates.some(
    (entry) =>
      entry.hasUtcSuffix &&
      entry.rawPublished > skewCeiling &&
      entry.rawPublished - KST_OFFSET_MS <= skewCeiling,
  );
}

/**
 * RSS 발행 시각을 피드 단위 일관 오프셋 정책으로 정규화하고 `[cutoff - 7일, cutoff]` 범위만 허용한다.
 */
function resolvePublishedTimestamp(
  rawPublished: number,
  hasUtcSuffix: boolean,
  applyFeedKstOffset: boolean,
  cutoff: number,
): { published: number; rawPublishedAt?: string } | null {
  let published = rawPublished;
  let rawPublishedAt: string | undefined;

  if (applyFeedKstOffset && hasUtcSuffix) {
    published = rawPublished - KST_OFFSET_MS;
    rawPublishedAt = new Date(rawPublished).toISOString();
  }

  if (published > cutoff || cutoff - published > 7 * 86400000) return null;
  return { published, rawPublishedAt };
}

export function parseNews(xml: string, feed: NewsFeedDefinition, cutoff: number, observedAt = cutoff) {
  const items: MorningItem[] = [];
  if (!/<rss\b/i.test(xml) || !/<\/rss>/i.test(xml)) throw new Error('공개 자료 형식 오류');
  const candidates: RawParsedFeedCandidate[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const title = field(match[1], 'title'),
      link = field(match[1], 'link'),
      rawPubDate = field(match[1], 'pubDate');
    if (!title || !isAllowedFeedLink(link, feed)) continue;
    const rawPublished = Date.parse(rawPubDate);
    if (!Number.isFinite(rawPublished)) continue;
    const summary = field(match[1], 'description')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    candidates.push({
      title,
      link,
      summary,
      rawPublished,
      hasUtcSuffix: UTC_TIMEZONE_SUFFIX.test(rawPubDate),
    });
  }
  const referenceTime = Number.isFinite(observedAt) ? Math.max(cutoff, observedAt) : cutoff;
  const applyFeedKstOffset = shouldApplyFeedWideKstOffset(candidates, feed, referenceTime);
  for (const candidate of candidates) {
    const resolved = resolvePublishedTimestamp(
      candidate.rawPublished,
      candidate.hasUtcSuffix,
      applyFeedKstOffset,
      cutoff,
    );
    if (!resolved) continue;
    items.push({
      publisher: feed.publisher,
      summary: candidate.summary.slice(0, 420),
      title: candidate.title.slice(0, 500),
      url: candidate.link,
      publishedAt: new Date(resolved.published).toISOString(),
      ...(resolved.rawPublishedAt ? { rawPublishedAt: resolved.rawPublishedAt } : {}),
    });
  }
  return items;
}
const dartPublisher = '금융감독원 DART';
const emptyGap = ' · 현재 피드에서 기준 시각에 해당하는 항목 없음';

function maskedCredential(url: URL) {
  return url.searchParams.has('crtfc_key') ? ' (crtfc_key=***)' : '';
}

async function readLimitedText(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  maxBytes = RSS_FEED_MAX_BYTES,
) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    signal.throwIfAborted();
    const { value, done } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    bytes += value.byteLength;
    if (bytes > maxBytes) throw new Error('자료 크기 초과');
    chunks.push(value);
  }
}

async function cancelReaderWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
  timeoutMs = STREAM_CANCEL_TIMEOUT_MS,
): Promise<void> {
  if (!reader) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      reader.cancel().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readFeed(url: URL, transport: typeof fetch, signal: AbortSignal, maxBytes = RSS_FEED_MAX_BYTES) {
  signal.throwIfAborted();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('수집 시간 초과'));
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const res = await Promise.race([transport(url.href, { redirect: 'error', signal }), cancelled]);
    reader = res.body?.getReader();
    if (!res.ok || !reader) throw new Error();
    return await Promise.race([readLimitedText(reader, signal, maxBytes), cancelled]);
  } catch {
    await cancelReaderWithTimeout(reader);
    // Transport errors may contain the full request URL.
    throw new Error('수집 실패' + maskedCredential(url));
  } finally {
    signal.removeEventListener('abort', abort);
    try {
      reader?.releaseLock();
    } catch {
      // 스트림 취소 경합 시 잠금 해제 예외를 무시한다.
    }
  }
}

function dartItem(row: Record<string, unknown>, day: string, publishedAt: string): MorningItem | undefined {
  const field = (key: string) => typeof row[key] === 'string' ? row[key].trim() : '';
  const code = field('stock_code'), receipt = field('rcept_no');
  const company = field('corp_name'), report = field('report_nm');
  if (!/^\d{6}$/.test(code) || !/^\d{14}$/.test(receipt) || field('rcept_dt') !== day || !company || !report) return;
  const prefix = '[' + company + ']';
  const title = report.startsWith(prefix) ? report : prefix + ' ' +
    (report.startsWith(company + ' ') ? report.slice(company.length).trimStart() : report);
  const filer = field('flr_nm');
  return {
    publisher: dartPublisher, publishedAt, title: title.slice(0, 500),
    summary: [company + '(' + code + ')', report, filer && '제출인 ' + filer, field('rm')].filter(Boolean).join(' · ').slice(0, 420),
    url: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=' + receipt,
    stockCode: code,
  };
}

async function collectDart(feed: NewsFeedDefinition, cutoff: number, transport: typeof fetch, key: string, signal: AbortSignal) {
  const publishedAt = new Date(cutoff).toISOString();
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(cutoff).replaceAll('-', '');
  const url = new URL('https://opendart.fss.or.kr/api/list.json');
  url.search = new URLSearchParams({ crtfc_key: key, bgn_de: day, end_de: day, page_count: '100' }).toString();
  const items = new Map<string, MorningItem>();
  const result = (gap?: string) => ({ items: [...items.values()], gap });
  let page = 1;
  try {
    for (; page <= 5; page++) {
      url.searchParams.set('page_no', String(page));
      const data = JSON.parse(await readFeed(url, transport, signal));
      if (data.status === '013') break;
      const pages = Number(data.total_page);
      if (data.status !== '000' || !Array.isArray(data.list) || !Number.isSafeInteger(pages) || pages < 1) throw new Error();
      for (const row of data.list) {
        if (!row || typeof row !== 'object') continue;
        const item = dartItem(row, day, publishedAt);
        if (item && !items.has(item.url)) items.set(item.url, item);
      }
      if (page >= pages) break;
      if (page === 5) return result(dartPublisher + ' · OpenDART 페이지 상한 도달로 일부 공시 절단');
    }
    return result();
  } catch {
    if (signal.aborted && page > 1) return result(dartPublisher + ' · OpenDART 시간 제한 도달로 일부 공시 절단');
    try {
      const xml = await readFeed(new URL(feed.url), transport, signal);
      for (const item of parseNews(xml, feed, cutoff)) {
        const receipt = new URL(item.url).searchParams.get('rcpNo');
        const id = receipt ? 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=' + receipt : item.url;
        if (!items.has(id)) items.set(id, item);
      }
      return result(dartPublisher + ' · OpenDART 폴백(todayRSS 최근 50건 제한)');
    } catch {
      if (items.size) return result(dartPublisher + ' · OpenDART 후속 페이지와 todayRSS 수집 실패로 일부 공시 절단');
      throw new Error('수집 실패');
    }
  }
}

export async function collectNews(
  cutoff: number,
  transport = fetch,
  dartKey = process.env.OPENDART_API_KEY ?? '',
  observedAt = cutoff,
) {
  const results = await Promise.allSettled(
    feeds.map(async (feed) => {
      const signal = AbortSignal.timeout(7000);
      if (feed.publisher === dartPublisher && dartKey.trim()) return collectDart(feed, cutoff, transport, dartKey.trim(), signal);
      const xml = await readFeed(new URL(feed.url), transport, signal);
      return { items: parseNews(xml, feed, cutoff, observedAt), gap: undefined };
    }),
  );
  const news: MorningItem[] = [], gaps: string[] = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      gaps.push(feeds[i].publisher + ' 자료 수집 실패');
      return;
    }
    news.push(...r.value.items);
    if (r.value.gap) gaps.push(r.value.gap);
    else if (!r.value.items.length) gaps.push(feeds[i].publisher + emptyGap);
  });
  const seenBok = new Set<string>();
  const unique = news.filter((item) => {
    const url = new URL(item.url);
    if (url.origin !== 'https://www.bok.or.kr') return true;
    url.searchParams.sort();
    const key = canonicalSourceUrl(url.href);
    if (seenBok.has(key)) return false;
    seenBok.add(key);
    return true;
  });
  return { news: unique.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)), gaps };
}

const series = [
  { id: 'SP500', name: '미국 S&P 500 지수' },
  { id: 'DEXKOUS', name: '달러당 원화 환율' },
  { id: 'DGS10', name: '미국 10년 국채 금리' },
] as const;

export async function collectIndicators(now: number, transport = fetch): Promise<MorningIndicator[]> {
  const from = new Date(now - INDICATOR_LOOKBACK_DAYS * 86400000).toISOString().slice(0, 10);
  return Promise.all(
    series.map(async (s): Promise<MorningIndicator> => {
      const url = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + s.id + '&cosd=' + from;
      const empty: MorningIndicator = { ...s, url, date: null, latest: null, previous: null, stale: false, ageDays: null };
      try {
        const signal = AbortSignal.timeout(7000);
        const rawText = await readFeed(new URL(url), transport, signal, FRED_RESPONSE_MAX_BYTES);
        const text = rawText.replace(/^\uFEFF/, '').trim();
        const lines = text.split(/\r?\n/);
        if (lines[0]?.trim() !== 'observation_date,' + s.id) return empty;
        const byDate = new Map<string, number>();
        for (const line of lines.slice(1)) {
          const cols = line.split(',');
          if (cols.length !== 2) continue;
          const [rawDate, rawValue] = cols;
          const date = rawDate.trim();
          const trimmedValue = rawValue.trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || !trimmedValue) continue;
          const parsedDate = Date.parse(date);
          if (
            !Number.isFinite(parsedDate) ||
            new Date(parsedDate).toISOString().slice(0, 10) !== date ||
            parsedDate > now
          ) {
            continue;
          }
          const value = Number(trimmedValue);
          if (!Number.isFinite(value)) continue;
          byDate.set(date, value);
        }
        const rows = [...byDate.entries()].sort(([a], [b]) => a.localeCompare(b));
        if (rows.length < 2) return empty;
        const [latestDate, latestValue] = rows.at(-1)!;
        const [, previousValue] = rows.at(-2)!;
        const ageMs = now - Date.parse(latestDate);
        if (ageMs < 0 || ageMs > INDICATOR_STALE_MAX_DAYS * 86400000) return empty;
        const ageDays = Math.round((ageMs / 86400000) * 10) / 10;
        const stale = ageMs > INDICATOR_FRESH_MAX_DAYS * 86400000;
        return {
          ...s,
          url,
          date: latestDate,
          latest: latestValue,
          previous: previousValue,
          stale,
          ageDays,
          ...(stale
            ? {
                staleReason: `최신 공식 관측일(${latestDate})이 ${ageDays}일 경과해 신선 기준(${INDICATOR_FRESH_MAX_DAYS}일)을 초과했습니다.`,
              }
            : {}),
        };
      } catch {
        return empty;
      }
    }),
  );
}
