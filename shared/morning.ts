export interface MorningItem {
  summary?: string;
  publisher: string;
  title: string;
  url: string;
  publishedAt: string;
  /** 피드 타임존 오표기(+0000/GMT/UTC) 보정 전 원시 발행 시각(ISO-8601). 보정 미적용 시 생략. */
  rawPublishedAt?: string;
  /** OpenDART 등 구조화 공시 원천에서 검증된 6자리 종목코드(`/^\d{6}$/`). */
  stockCode?: string;
}
export interface MorningIndicator {
  id: string;
  name: string;
  url: string;
  date: string | null;
  latest: number | null;
  previous: number | null;
  /** 최신 공식 관측일이 신선 기준(10일)을 초과한 지연 관측인지 여부. */
  stale?: boolean;
  /** 수집 시각 기준 최신 관측일 경과 일수(소수 첫째 자리). 관측 미확인 시 null. */
  ageDays?: number | null;
  /** 지연 관측 경고 사유(신선 관측 또는 미확인 시 생략). */
  staleReason?: string;
}
export interface MorningCandidate {
  code: string;
  name: string;
  held: number;
  closes: number[];
  asOf: string;
  reference: number;
  exit: number;
  limit: number;
  sector?: string;
  sectorRoom?: number;
  relativeVolume: number;
}
export interface SourcedView {
  publisher: string;
  title?: string;
  url: string;
  publishedAt: string;
  finding: string;
  quote: string;
  matchedCodes?: string[];
}
export interface MorningAnalysisCoverage {
  attempted: number;
  collected: number;
  failed: number;
  failedPublishers?: string[];
}
export interface MorningAnalysis {
  model: string;
  takeaway: string;
  views: SourcedView[];
  counter: SourcedView | null;
  coverage?: MorningAnalysisCoverage;
}
export interface MorningApprovalState {
  allowed: boolean;
  reasons: string[];
}
export interface MorningReport {
  analysis?: MorningAnalysis;
  analysisCoverage?: MorningAnalysisCoverage;
  id: string;
  day: string;
  createdAt: string;
  cutoff: string;
  cash: number | null;
  equity: number | null;
  holdings: { code: string; name: string; qty: number; value: number | null }[];
  conclusion: string;
  sectors?: { sector: string; held: number; planned: number }[];
  exposureComplete: boolean;
  universe: number;
  evaluated: number;
  watch: Omit<MorningCandidate, 'closes'>[];
  candidates: MorningCandidate[];
  retainedCash: number | null;
  research?: {
    chosen: string;
    verified: boolean;
    observations: number;
    testDays: number;
    source: string;
    fraction: number | null;
  };
  costBps?: { buy: number; sell: number };
  dailyLoss: number;
  indicators: MorningIndicator[];
  news: MorningItem[];
  gaps: string[];
  approvalBlocked?: boolean;
  approvalBlockReasons?: string[];
  approvedAt: string | null;
}

export const APPROVAL_BLOCK_TEXT = '당일 승인 불가';
export const AFTER_OPEN_BLOCK_REASON = '장전 마감 후 열람용 보고서 · 당일 승인 불가';
export const MISSING_BALANCE_BLOCK_REASON = '장전 잔고 전체 조회 필요';

/**
 * URL을 기관·문서 비교용 정규 형태로 변환합니다(소문자 origin, 끝 슬래시·해시 제거).
 */
export function canonicalSourceUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

const INSTITUTION_HOST_ALIASES: Readonly<Record<string, string>> = {
  'nvidianews.nvidia.com': 'nvidia.com',
  'blogs.nvidia.com': 'nvidia.com',
};

/**
 * 출처의 기관 식별자(정규화된 공식 기관 ID 또는 URL hostname, 파싱 불가 시 정규화된 발행자명)를 반환합니다.
 * 동일 기관의 복수 공식 호스트(`nvidianews.nvidia.com`, `blogs.nvidia.com`)는 단일 기관 ID(`nvidia.com`)로 통합합니다.
 */
export function sourceInstitutionId(source: Pick<SourcedView, 'publisher' | 'url'>): string {
  try {
    const hostname = new URL(source.url).hostname.toLowerCase();
    return INSTITUTION_HOST_ALIASES[hostname] ?? hostname;
  } catch {
    return source.publisher.trim().toLowerCase();
  }
}

/**
 * 반대 근거가 기존 근거들과 문서(URL)·기관(hostname)·발행자명 모두 독립인지 검사합니다.
 */
export function isIndependentCounter(
  views: readonly Pick<SourcedView, 'publisher' | 'url'>[],
  counter: Pick<SourcedView, 'publisher' | 'url'>,
): boolean {
  const counterUrl = canonicalSourceUrl(counter.url);
  const counterInstitution = sourceInstitutionId(counter);
  const counterPublisher = counter.publisher.trim().toLowerCase();
  return views.every(
    (view) =>
      canonicalSourceUrl(view.url) !== counterUrl &&
      sourceInstitutionId(view) !== counterInstitution &&
      view.publisher.trim().toLowerCase() !== counterPublisher,
  );
}

/**
 * 보고서 자체에 기록된 당일 승인 차단 여부와 사유를 반환합니다.
 * 신규 보고서(`approvalBlocked` boolean 존재)는 구조화 필드를 우선 사용하며,
 * 구 저장 보고서(`approvalBlocked === undefined`)에만 `gaps` 문자열 폴백을 적용합니다.
 */
export function reportApprovalBlocked(
  report: Pick<MorningReport, 'approvalBlocked' | 'approvalBlockReasons' | 'gaps' | 'equity'>,
): { blocked: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const pushUnique = (reason: string) => {
    const trimmed = reason.trim();
    if (trimmed && !reasons.includes(trimmed)) reasons.push(trimmed);
  };
  if (typeof report.approvalBlocked === 'boolean') {
    if (report.approvalBlockReasons) {
      for (const reason of report.approvalBlockReasons) pushUnique(reason);
    }
    if (report.equity === null || report.equity <= 0) {
      pushUnique(MISSING_BALANCE_BLOCK_REASON);
    }
    const blocked = report.approvalBlocked || reasons.length > 0;
    return { blocked, reasons };
  }
  for (const gap of report.gaps) {
    if (gap.includes(APPROVAL_BLOCK_TEXT)) pushUnique(gap);
  }
  if (report.equity === null || report.equity <= 0) {
    pushUnique(MISSING_BALANCE_BLOCK_REASON);
  }
  return { blocked: reasons.length > 0, reasons };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function escapeCharClass(chars: string): string {
  return chars.replace(/[\\\]^-]/g, '\\$&');
}

const KOREAN_PARTICLES =
  '에서는|에서도|에서만|으로는|으로도|으로부터|로부터|에게서|에게는|에게도|부터는|까지는|보다는|처럼은|에는|에도|에만|로는|로도|과의|와의|만의|에서|에게|으로|부터|까지|보다|처럼|조차|마저|이나|이랑|이며|하고|은|는|이|가|을|를|의|와|과|도|만|에|로|나|랑|며';
const TRAILING_BOUNDARY = `(?:(?![가-힣A-Za-z0-9&\\-])|(?:${KOREAN_PARTICLES})(?![가-힣A-Za-z0-9]))`;

function textMatchesCandidate(text: string, candidate: Pick<MorningCandidate, 'code' | 'name'>): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  const code = candidate.code.trim();
  if (/^\d{6}$/.test(code)) {
    const codePattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(code)}(?![A-Za-z0-9])`);
    if (codePattern.test(normalized)) return true;
  }
  const name = candidate.name.replace(/\s+/g, ' ').trim();
  if (name.length < 2) return false;
  const escaped = escapeRegExp(name);
  if (/^[A-Za-z0-9 .&+\-]+$/.test(name)) {
    const tokenPattern = new RegExp(`(?<![가-힣A-Za-z0-9&_\\-])${escaped}${TRAILING_BOUNDARY}`, 'i');
    return tokenPattern.test(normalized);
  }
  const hangulPattern = new RegExp(`(?<![가-힣A-Za-z0-9])${escaped}${TRAILING_BOUNDARY}`, 'i');
  return hangulPattern.test(normalized);
}

/**
 * 원문 텍스트에서 후보 종목명 또는 6자리 종목코드가 결정론적으로 일치하는 코드 목록을 추출합니다.
 * 복합 회사명(예: 현대차증권·한화에어로스페이스·삼성전자우·KT&G) 오매칭을 막기 위해 앞뒤 경계와 조사만 허용합니다.
 */
export function matchCandidateCodesInText(
  text: string,
  candidates: readonly Pick<MorningCandidate, 'code' | 'name'>[],
): string[] {
  const matched: string[] = [];
  for (const candidate of candidates) {
    if (textMatchesCandidate(text, candidate) && !matched.includes(candidate.code)) {
      matched.push(candidate.code);
    }
  }
  return matched;
}

const AMBIGUOUS_DISCLOSURE_NOUNS = new Set([
  '대상',
  '고려',
  '우리',
  '거래소',
  '관리종목',
  '투자자',
  '우선주',
  '보통주',
  '상장사',
  '발행회사',
  '지배회사',
  '종속회사',
  '관계사',
]);

const UNICODE_DASH_CHARS = '-–—―−‐‑﹣－';
const ESCAPED_UNICODE_DASH_CHARS = escapeCharClass(UNICODE_DASH_CHARS);
const UNICODE_DASH_CLASS = `[${ESCAPED_UNICODE_DASH_CHARS}]`;

const CORPORATE_AFFILIATE_SUFFIX_CORE =
  '홀딩스|지주|투자증권|증권|생명|손해보험|화재|카드|캐피탈|건설|중공업|전자|바이오|제약|화학|물산|엔터테인먼트|엔터|모빌리티|텔레콤|알파|이노베이션|솔루션|네트웍스|로지스틱스|디스플레이|엔지니어링|에어로스페이스|오토에버|모비스|글로비스|위아|로템|하이닉스|전기|리츠|스팩|에프앤비|베스트코|SDI|SDS|2우B|1우|우';

const CORPORATE_AFFILIATE_FOLLOWING = new RegExp(
  `^(?:${CORPORATE_AFFILIATE_SUFFIX_CORE})(?:(?![가-힣A-Za-z0-9])|(?:${KOREAN_PARTICLES})(?![가-힣A-Za-z0-9]))`,
  'i',
);

const DISCLOSURE_PARTICLE_PREFIX = new RegExp(`^(?:${KOREAN_PARTICLES})(?![가-힣A-Za-z0-9])`);
const DASH_OR_SPACE_SEP_PREFIX = new RegExp(`^(?:\\s*${UNICODE_DASH_CLASS}\\s*|\\s+)`);
const LEADING_DASH_PREFIX = new RegExp(`^${UNICODE_DASH_CLASS}`);

function isValidDisclosureAfterBoundary(tail: string, isAsciiName: boolean): boolean {
  if (tail.length === 0) return true;
  if (DISCLOSURE_PARTICLE_PREFIX.test(tail)) return true;

  const sepMatch = DASH_OR_SPACE_SEP_PREFIX.exec(tail);
  if (sepMatch) {
    const afterSep = tail.slice(sepMatch[0].length);
    if (CORPORATE_AFFILIATE_FOLLOWING.test(afterSep)) {
      return false;
    }
    if (LEADING_DASH_PREFIX.test(tail) && isAsciiName && /^[A-Za-z0-9]/.test(afterSep)) {
      return false;
    }
    return true;
  }

  return !/^[가-힣A-Za-z0-9&_]/.test(tail[0]);
}

function matchesExplicitIssuerInDisclosure(
  normalizedTitle: string,
  name: string,
  isAsciiName: boolean,
): boolean {
  const escaped = escapeRegExp(name);

  // 1) 괄호 발행사 표기: [대상], 【대상】, 〈대상〉, <대상>
  if (new RegExp(`(?:\\[|【|〈|<)\\s*${escaped}\\s*(?:\\]|】|〉|>)`, 'i').test(normalizedTitle)) {
    return true;
  }

  // 2) 법인격 접두 표기: (주)대상, (주) 대상, ㈜ 대상, (유) 대상, 주식회사 대상 (복합명·계열사 배제)
  const corpPrefixRe = new RegExp(`(?:㈜|\\(주\\)|\\(유\\)|주식회사)\\s*${escaped}`, 'gi');
  for (const m of normalizedTitle.matchAll(corpPrefixRe)) {
    const end = (m.index ?? 0) + m[0].length;
    if (isValidDisclosureAfterBoundary(normalizedTitle.slice(end), isAsciiName)) {
      return true;
    }
  }

  // 3) 법인격 접미 표기: 대상(주), 대상 (주), 대상㈜, 대상 주식회사
  if (
    new RegExp(`(?<![가-힣A-Za-z0-9])${escaped}\\s*(?:㈜|\\(주\\)|\\(유\\)|주식회사)`, 'i').test(
      normalizedTitle,
    )
  ) {
    return true;
  }

  // 4) 따옴표·낫표 발행사 표기: '대상', "대상", ‘대상’, “대상”, 「대상」, 『대상』
  if (
    new RegExp(
      `(?:'${escaped}'|"${escaped}"|‘${escaped}’|“${escaped}”|「${escaped}」|『${escaped}』)`,
      'i',
    ).test(normalizedTitle)
  ) {
    return true;
  }

  // 5) 제목 선두 발행사 + 구분자 표기: ^대상-..., ^대상 - ..., ^대상: ..., ^[공시] 대상-거래정지
  //    단, 모든 유니코드 대시 변형(-, –, — 등) 뒤에 계열사 접미어(+조사)가 이어지면 부모사 매칭 배제
  const leadingRe = new RegExp(
    `^(?:(?:\\[[^\\]]+\\]|【[^】]+】)\\s*)*${escaped}(\\s*(?:${UNICODE_DASH_CLASS}|[:·|,/]))`,
    'i',
  );
  const leadingMatch = leadingRe.exec(normalizedTitle);
  if (leadingMatch) {
    const delim = leadingMatch[1].trim();
    const afterDelim = normalizedTitle.slice(leadingMatch[0].length).trimStart();
    if (new RegExp(`^${UNICODE_DASH_CLASS}$`).test(delim)) {
      if (CORPORATE_AFFILIATE_FOLLOWING.test(afterDelim)) {
        return false;
      }
      if (isAsciiName && /^[A-Za-z0-9]/.test(afterDelim)) {
        return false;
      }
    }
    return true;
  }

  return false;
}

/**
 * 공시·뉴스 항목이 대상 종목(`{ code, name }`)에 해당하는지 결정론적으로 판별합니다.
 * - `item.stockCode`가 유효한 6자리 종목코드(`/^\d{6}$/`)이면 `item.stockCode === code` 정확 일치만 허용합니다.
 * - `item.stockCode`가 없는 항목(RSS 뉴스 등)에서는:
 *   1. 제목 내 6자리 종목코드 경계 일치(`대상(001680)` 등)를 우선 허용합니다.
 *   2. 영문 대문자 단명(`KT`, `SK`, `LG` 등)은 대소문자 구분 및 엄격한 영숫자·계열사 경계로 매칭합니다.
 *   3. 한국어 2글자 이하 단명·공시 일반명사(`대상`, `고려`, `우리` 등)는 일반 문장 중간 오탐을 막기 위해
 *      명시적 발행사 표기(`[대상]`, `(주) 대상`, `주식회사 대상`, `'대상'`, `^대상[-–—:·|,/]`)만 매칭합니다.
 *   4. 모든 유니코드 대시 변형과 공백 뒤 계열사 접미어(+조사)가 이어지는 복합 상호명(`대상–홀딩스`, `현대차-증권의`)은 배제합니다.
 */
export function matchesDisclosureItem(
  item: Pick<MorningItem, 'title' | 'stockCode'>,
  candidate: Pick<MorningCandidate, 'code' | 'name'>,
): boolean {
  const normalizedItemCode = typeof item.stockCode === 'string' ? item.stockCode.trim() : '';
  const code = candidate.code.trim();
  if (/^\d{6}$/.test(normalizedItemCode)) {
    return normalizedItemCode === code;
  }

  const normalizedTitle = item.title.replace(/\s+/g, ' ').trim();
  if (!normalizedTitle) return false;

  if (/^\d{6}$/.test(code)) {
    const codePattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(code)}(?![A-Za-z0-9])`);
    if (codePattern.test(normalizedTitle)) return true;
  }

  const name = candidate.name.replace(/\s+/g, ' ').trim();
  if (name.length < 2) return false;
  const isAsciiName = /^[A-Za-z0-9 .&+\-]+$/.test(name);
  const isAsciiUpperShortTicker = /^[A-Z][A-Z0-9]{1,3}$/.test(name);

  if (!isAsciiUpperShortTicker && (name.length <= 2 || AMBIGUOUS_DISCLOSURE_NOUNS.has(name))) {
    return matchesExplicitIssuerInDisclosure(normalizedTitle, name, isAsciiName);
  }

  const escaped = escapeRegExp(name);
  const leadingLookbehind = isAsciiName
    ? `(?<![가-힣A-Za-z0-9&_${ESCAPED_UNICODE_DASH_CHARS}])`
    : '(?<![가-힣A-Za-z0-9])';
  const flags = isAsciiUpperShortTicker ? 'g' : 'gi';
  const namePattern = new RegExp(`${leadingLookbehind}${escaped}`, flags);
  for (const m of normalizedTitle.matchAll(namePattern)) {
    const end = (m.index ?? 0) + m[0].length;
    if (isValidDisclosureAfterBoundary(normalizedTitle.slice(end), isAsciiName)) {
      return true;
    }
  }
  return false;
}

/**
 * 단일 공개 근거(`SourcedView`)에 연결된 후보 종목코드 목록을 결정론적으로 해석합니다.
 * 서버가 원문 전체로 계산한 `matchedCodes`가 있으면 우선 사용하고,
 * 구 보고서 폴백에서는 LLM 요약(`finding`)을 배제하고 원자료(`title`·검증된 `quote`·동일 정규 URL 뉴스)만 사용합니다.
 */
export function resolveViewCandidateCodes(
  view: SourcedView,
  candidates: readonly Pick<MorningCandidate, 'code' | 'name'>[],
  news: readonly MorningItem[] = [],
): string[] {
  if (!candidates.length) return [];
  const validCodes = new Set(candidates.map((c) => c.code));
  if (Array.isArray(view.matchedCodes)) {
    return [...new Set(view.matchedCodes.filter((code) => validCodes.has(code)))];
  }
  const targetUrl = canonicalSourceUrl(view.url);
  const relatedNews = news.filter((item) => canonicalSourceUrl(item.url) === targetUrl);
  const combined = [
    view.title ?? '',
    view.quote,
    ...relatedNews.flatMap((item) => [item.title, item.summary ?? '']),
  ].join('\n');
  return matchCandidateCodesInText(combined, candidates);
}

/** 승인된 평일 보고서의 장후 마감 경고. GET 응답의 closeWarning은 경고가 없으면 null이다. */
export interface MorningCloseWarning {
  /** 경고가 있을 때만 객체를 내려준다. */
  missing: true;
  /** 마감 기록 부재(missing) 또는 보유 유지 평가액 부재(incomplete). */
  reason: 'missing' | 'incomplete';
  /** 현재 서버가 아는 조건에서 수동 마감을 요청할 수 있는지 표시한다. */
  canClose: boolean;
  reasonCode: 'MISSING_CLOSE' | 'PAST_TRADING_DAY' | 'MISSING_VERIFIED_SESSION' | 'RESTRICTED_MODE' | 'MISSING_BALANCE' | 'UNCONFIGURED_ACCOUNT';
  /** 경고 및 수동 마감 불가 사유를 표시할 한국어 문구. */
  reasons: string[];
}
