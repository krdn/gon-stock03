/**
 * 전역 공용 민감정보 마스킹 유틸리티 (`server/redact.ts`).
 *
 * 웹훅 URL(경로 내 시크릿 토큰·쿼리 파라미터·자격증명), `Authorization` / `Proxy-Authorization` 헤더
 * (`Basic`·`Bearer`·`Digest`·`OAuth`·`AWS4-HMAC-SHA256` 등 스킴+공백+자격증명 전체),
 * 자유 텍스트 내 스킴-자격증명 패턴,
 * camelCase / snake_case / kebab-case 민감 키(`accessToken`, `access_token`, `appKey`, `appSecret`,
 * `webhookUrl`, `cano`, `acntPrdtCd`, `token`, `secret`, `password`, `apiKey`, `proxyAuthorization` 등)와
 * 한국투자증권(KIS) 자격증명·계좌번호 패턴을 구조화 객체 재귀 마스킹 및 문자열 정규식 양쪽에서 완전히 제거한다.
 */

const ENV_SECRET_KEYS = [
  'GON_STOCK_ALERT_WEBHOOK_URL',
  'KIS_APP_KEY',
  'KIS_APP_SECRET',
  'KIS_CANO',
  'KIS_HTS_ID',
  'KIS_WS_APPROVAL_KEY',
  'OPENDART_API_KEY',
  'INFISICAL_CLIENT_SECRET',
  'INFISICAL_TOKEN',
] as const;

const EXACT_NORMALIZED_SENSITIVE_KEYS = new Set<string>([
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bottoken',
  'apitoken',
  'infisicaltoken',
  'token',
  'appkey',
  'kisappkey',
  'apikey',
  'opendartapikey',
  'approvalkey',
  'kiswsapprovalkey',
  'secretkey',
  'privatekey',
  'appsecret',
  'kisappsecret',
  'clientsecret',
  'infisicalclientsecret',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'authorization',
  'proxyauthorization',
  'webhookurl',
  'gonstockalertwebhookurl',
  'alertwebhookurl',
  'cano',
  'kiscano',
  'acntprdtcd',
  'kisacntprdtcd',
  'accountno',
  'accountnumber',
  'htsid',
  'kishtsid',
  'custid',
]);

/**
 * 필드명(camelCase / snake_case / kebab-case 무관)이 민감 자격증명·토큰·계좌·웹훅 키인지 판정한다(`M9`).
 */
export function isSensitiveFieldName(rawKey: string): boolean {
  if (!rawKey) return false;
  const normalized = rawKey.trim().toLowerCase().replace(/[-_\s]/g, '');
  if (!normalized) return false;
  if (EXACT_NORMALIZED_SENSITIVE_KEYS.has(normalized)) {
    return true;
  }
  return (
    normalized.endsWith('accesstoken') ||
    normalized.endsWith('refreshtoken') ||
    normalized.endsWith('authtoken') ||
    normalized.endsWith('bottoken') ||
    normalized.endsWith('apitoken') ||
    normalized.endsWith('appkey') ||
    normalized.endsWith('apikey') ||
    normalized.endsWith('secretkey') ||
    normalized.endsWith('privatekey') ||
    normalized.endsWith('approvalkey') ||
    normalized.endsWith('appsecret') ||
    normalized.endsWith('clientsecret') ||
    normalized.endsWith('webhookurl') ||
    normalized.endsWith('password') ||
    normalized.endsWith('passphrase')
  );
}

const SENSITIVE_FIELD_PATTERN =
  '(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bot[_-]?token|api[_-]?token|infisical[_-]?token|token|app[_-]?key|kis[_-]?app[_-]?key|api[_-]?key|opendart[_-]?api[_-]?key|approval[_-]?key|kis[_-]?ws[_-]?approval[_-]?key|secret[_-]?key|private[_-]?key|app[_-]?secret|kis[_-]?app[_-]?secret|client[_-]?secret|infisical[_-]?client[_-]?secret|secret|password|passwd|passphrase|proxy[_-]?authorization|authorization|webhook[_-]?url|gon[_-]?stock[_-]?alert[_-]?webhook[_-]?url|alert[_-]?webhook[_-]?url|cano|kis[_-]?cano|acnt[_-]?prdt[_-]?cd|kis[_-]?acnt[_-]?prdt[_-]?cd|account[_-]?no|account[_-]?number|hts[_-]?id|kis[_-]?hts[_-]?id|cust[_-]?id)';

const AUTH_HEADER_KEY_PATTERN = 'proxy[_-]?authorization|authorization';
const AUTH_SCHEME_PATTERN = '[A-Za-z][A-Za-z0-9_-]{0,31}';

// 선형 시간(ReDoS 방지) 보장: 4개 분기(\"..., "..., '..., 비인용)의 첫 문자가 상호 배타적이다.
// 비인용 값의 첫 문자에서 '='를 제외해 Base64 패딩(`==`)이 key=value 파라미터로 오인되지 않도록 막는다.
const AUTH_PARAM_VALUE_PATTERN =
  '(?:\\\\"(?:\\\\[^"\\r\\n]|[^"\\\\\\r\\n])*(?:\\\\"|(?=\\r|\\n|$))|"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*(?:"|(?=\\r|\\n|$))|\'[^\'\\r\\n]*(?:\'|(?=\\r|\\n|$))|[^=\\s,"\'{}\\]\\)\\r\\n\\\\][^,\\s"\'}\\]\\)\\r\\n\\\\]*)';

// '=' 뒤에 공백을 허용하지 않아 Base64 패딩(`dXNlcjpzZWNyZXQ= nextWord`)이 파라미터 쌍으로 오인되지 않게 막는다.
const AUTH_PARAM_PAIR_PATTERN = `[A-Za-z][A-Za-z0-9_.-]*=${AUTH_PARAM_VALUE_PATTERN}`;
const AUTH_PARAM_LIST_PATTERN = `${AUTH_PARAM_PAIR_PATTERN}(?:[ \\t]*,[ \\t]*${AUTH_PARAM_PAIR_PATTERN})*`;
const AUTH_SINGLE_TOKEN_PATTERN =
  '(?:\\[REDACTED\\]|\\\\"(?:\\\\[^"\\r\\n]|[^"\\\\\\r\\n])*(?:\\\\"|(?=\\r|\\n|$))|"(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*(?:"|(?=\\r|\\n|$))|\'[^\'\\r\\n]*(?:\'|(?=\\r|\\n|$))|[^\\s,;\'"&}\\]\\)\\r\\n\\\\]+)';

export const MAX_REDACT_INPUT_LENGTH = 8_192;
export const REDACT_BOUNDARY_SLACK_LENGTH = 1_024;

const JSON_STRING_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`,
  'gi',
);

const UNCLOSED_JSON_STRING_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*$`,
  'gi',
);

const ESCAPED_JSON_STRING_KV_REGEX = new RegExp(
  `\\\\"(${SENSITIVE_FIELD_PATTERN})\\\\"[ \\t]*:[ \\t]*\\\\"(?:\\\\[^"\\r\\n]|[^"\\\\\\r\\n])*\\\\"`,
  'gi',
);

const UNCLOSED_ESCAPED_JSON_STRING_KV_REGEX = new RegExp(
  `\\\\"(${SENSITIVE_FIELD_PATTERN})\\\\"[ \\t]*:[ \\t]*\\\\"(?:\\\\[^"\\r\\n]|[^"\\\\\\r\\n])*$`,
  'gi',
);

const JSON_PRIMITIVE_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*(?!null\\b|true\\b|false\\b)(-?\\d+(?:\\.\\d+)?)`,
  'gi',
);

const AUTH_HEADER_KV_REGEX = new RegExp(
  `\\b(${AUTH_HEADER_KEY_PATTERN})[ \\t]*[:=][ \\t]*${AUTH_SCHEME_PATTERN}[ \\t]+(?:${AUTH_PARAM_LIST_PATTERN}|${AUTH_SINGLE_TOKEN_PATTERN})`,
  'gi',
);

const PLAIN_KV_REGEX = new RegExp(
  `\\b(${SENSITIVE_FIELD_PATTERN})[ \\t]*[:=][ \\t]*(?:\\[REDACTED\\]|\\\\"(?:\\\\\\\\|\\\\"|[^"\\\\])*\\\\"|"(?:\\\\.|[^"\\\\])*"|'[^']*'|[^\\s,;'"&}\\])]+)`,
  'gi',
);

const UNCLOSED_PLAIN_KV_REGEX = new RegExp(
  `\\b(${SENSITIVE_FIELD_PATTERN})[ \\t]*[:=][ \\t]*(?:\\\\"(?:\\\\\\\\|\\\\"|[^"\\\\])*|"(?:\\\\.|[^"\\\\])*|'[^']*)$`,
  'gi',
);

const FREE_TEXT_BEARER_REGEX = /\bBearer[ \t]+[A-Za-z0-9._~+/%-]+=*/gi;
const FREE_TEXT_BASIC_REGEX = /\bBasic([ \t]+)([^\s,;'"&}\])\r\n\\]+)/gi;
const FREE_TEXT_TOKEN_REGEX = /\bToken([ \t]+)([A-Za-z0-9._~+/-]+=*)/gi;

const DIGEST_FIRST_PARAM_KEYS =
  'username|realm|nonce|uri|response|opaque|qop|nc|cnonce|algorithm|userhash';

const FREE_TEXT_DIGEST_REGEX = new RegExp(
  `\\bDigest[ \\t]+(?:${DIGEST_FIRST_PARAM_KEYS})[ \\t]*=[ \\t]*${AUTH_PARAM_VALUE_PATTERN}(?:[ \\t]*,[ \\t]*${AUTH_PARAM_PAIR_PATTERN})*`,
  'gi',
);

const FREE_TEXT_OAUTH_REGEX = new RegExp(
  `\\bOAuth[ \\t]+oauth_[a-z0-9_]+[ \\t]*=[ \\t]*${AUTH_PARAM_VALUE_PATTERN}(?:[ \\t]*,[ \\t]*${AUTH_PARAM_PAIR_PATTERN})*`,
  'gi',
);

const FREE_TEXT_AWS4_REGEX = new RegExp(
  `\\bAWS4-HMAC-SHA256[ \\t]+Credential[ \\t]*=[ \\t]*${AUTH_PARAM_VALUE_PATTERN}(?:[ \\t]*,[ \\t]*${AUTH_PARAM_PAIR_PATTERN})*`,
  'gi',
);

/**
 * 자유 텍스트 내 `Basic <token>` 후보가 실제 자격증명(RFC 7617 Base64 `user:pass`, 평문 `user:pass`,
 * 패딩된 Base64 또는 고엔트로피 합성 토큰)인지 판정한다.
 * `Basic mode`, `Basic auth`, `Basic AuthHeader` 같은 일반 영어 문구의 오탐 마스킹을 방지한다.
 */
function isLikelyBasicCredential(rawToken: string): boolean {
  if (!rawToken || rawToken === '[REDACTED]') return false;
  if (rawToken.startsWith('[') || rawToken.startsWith('(') || rawToken.startsWith('{')) {
    return false;
  }
  if (/^https?:\/\//i.test(rawToken)) {
    return false;
  }

  // 1) 비인코딩 `user:password` 평문 형태 (시간 표기 `12:34`·`12:34:56`은 제외)
  const colonIdx = rawToken.indexOf(':');
  if (colonIdx > 0 && colonIdx < rawToken.length - 1 && !rawToken.includes('://')) {
    const left = rawToken.slice(0, colonIdx);
    const right = rawToken.slice(colonIdx + 1);
    if (left.length <= 128 && right.length >= 1) {
      if (!/^\d+$/.test(left) || !/^\d{1,2}(?::\d{2}){1,2}$/.test(rawToken)) {
        return true;
      }
    }
  }

  // URL 퍼센트 인코딩 패딩(`%3D`)을 `=`로 정규화한다.
  const normalizedToken = rawToken.replace(/(?:%3d)+$/i, (m) => '='.repeat(m.length / 3));
  if (!/^[A-Za-z0-9+/_-]{4,}={0,2}$/.test(normalizedToken)) {
    return false;
  }

  const noPad = normalizedToken.replace(/=+$/, '');

  // 2) RFC 7617 Base64(`userid:password`) 복호화 판별 (완전한 4배수 길이 또는 절단된 8자 이상 접두)
  if (normalizedToken.length % 4 === 0 || noPad.length >= 8) {
    const alignedLen = Math.floor(noPad.length / 4) * 4;
    if (alignedLen >= 4) {
      const b64Slice = noPad.slice(0, alignedLen).replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(b64Slice, 'base64').toString('utf8');
      if (
        decoded.length >= 2 &&
        decoded.includes(':') &&
        !decoded.includes('\uFFFD') &&
        !/[\x00-\x08\x0a-\x1f\x7f]/.test(decoded)
      ) {
        return true;
      }
    }
  }

  // 3) Base64 패딩(`=` / `==`)으로 끝나는 6자 이상 토큰
  if (normalizedToken.endsWith('=') && normalizedToken.length >= 6) {
    return true;
  }

  // 일반 영문 단어·식별자(소문자·대문자·PascalCase·camelCase·kebab/snake/slash·순수 숫자/날짜) 제외
  if (
    /^[a-z]+$/i.test(noPad) &&
    (noPad === noPad.toLowerCase() ||
      noPad === noPad.toUpperCase() ||
      /^[A-Z][a-z]+(?:[A-Z][a-z]+)*$/.test(noPad) ||
      /^[a-z]+(?:[A-Z][a-z]+)+$/.test(noPad))
  ) {
    return false;
  }
  if (
    /^[a-z]+(?:[-_/][a-z]+)+$/i.test(noPad) &&
    (noPad === noPad.toLowerCase() || noPad === noPad.toUpperCase())
  ) {
    return false;
  }
  if (/^\d+(?:-\d+)*$/.test(noPad)) {
    return false;
  }

  // 4) 비패딩·합성 자격증명 토큰 휴리스틱 (O(n) 단일 순회)
  let upperCount = 0;
  let lowerCount = 0;
  let digitCount = 0;
  let caseTransitions = 0;
  let prevCase: 'u' | 'l' | null = null;
  for (let i = 0; i < noPad.length; i += 1) {
    const ch = noPad.charCodeAt(i);
    if (ch >= 65 && ch <= 90) {
      upperCount += 1;
      if (prevCase === 'l') caseTransitions += 1;
      prevCase = 'u';
    } else if (ch >= 97 && ch <= 122) {
      lowerCount += 1;
      if (prevCase === 'u') caseTransitions += 1;
      prevCase = 'l';
    } else if (ch >= 48 && ch <= 57) {
      digitCount += 1;
      prevCase = null;
    } else {
      prevCase = null;
    }
  }

  const letterCount = upperCount + lowerCount;
  if (noPad.length >= 8 && digitCount >= 3 && letterCount >= 2) {
    return true;
  }
  if (noPad.length >= 10 && upperCount >= 1 && lowerCount >= 1 && digitCount >= 1) {
    return true;
  }
  if (noPad.length >= 12 && caseTransitions >= 3) {
    return true;
  }

  return false;
}

/**
 * 자유 텍스트 내 `Token <value>` 후보가 실제 고엔트로피 인증 토큰(JWT 또는 20자 이상 영숫자 혼합 토큰)인지 판정한다.
 * `Token count`, `Token expired`, `Token 12345` 같은 일반 문구 오탐을 방지한다.
 */
function isLikelyStandaloneToken(rawToken: string): boolean {
  if (!rawToken || rawToken === '[REDACTED]') return false;
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/.test(rawToken)) {
    return true;
  }
  if (rawToken.length < 20) return false;
  let letters = 0;
  let digits = 0;
  for (let i = 0; i < rawToken.length; i += 1) {
    const ch = rawToken.charCodeAt(i);
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      letters += 1;
    } else if (ch >= 48 && ch <= 57) {
      digits += 1;
    }
  }
  return letters >= 3 && digits >= 3;
}

/**
 * UTF-16 서로게이트 쌍(4바이트 UTF-8 코드포인트)이 절단 경계에서 쪼개지지 않도록 안전하게 문자열을 자른다.
 */
export function sliceCodePointSafe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const prev = text.charCodeAt(end - 1);
  const curr = text.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function runRedactionPass(input: string, candidates: readonly string[]): string {
  let sanitized = input;
  for (const secret of candidates) {
    if (sanitized.includes(secret)) {
      sanitized = sanitized.replaceAll(secret, '[REDACTED]');
    }
  }

  // 1) URL 내 사용자 자격증명(user:pass@host) 마스킹
  sanitized = sanitized.replace(/(https?:\/\/)[^\s"'<>/@]+@/gi, '$1[REDACTED]@');

  // 2) 대표 웹훅 서비스 및 일반 웹훅 경로 내 시크릿 토큰 마스킹
  sanitized = sanitized
    .replace(
      /(https?:\/\/hooks\.slack\.com\/services\/)[^\s"'<>?#]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/)[^\s"'<>?#]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(https?:\/\/api\.telegram\.org\/)bot[^\s"'<>?#/]+(?:\/[^\s"'<>?#]*)?/gi,
      '$1bot[REDACTED]',
    )
    .replace(
      /(https?:\/\/[^\s"'<>?#/]+)\/(?:webhooks?|hooks?|incoming-webhooks?|tokens?)\/[^\s"'<>?#]+/gi,
      '$1/[REDACTED]',
    );

  // 3) URL 경로 뒤 쿼리스트링 제거
  sanitized = sanitized
    .replace(/(https?:\/\/[^\s"'<>?]+)\?[^\s"'<>#]+/gi, '$1')
    .replace(/(\/(?:uapi|oauth2)\/[^\s"'<>?]+)\?[^\s"'<>#]+/gi, '$1');

  // 4) JSON 키-값(닫히지 않은 경계 조각·이스케이프 JSON 포함) 우선 마스킹
  sanitized = sanitized
    .replace(JSON_STRING_KV_REGEX, '"$1":"[REDACTED]"')
    .replace(UNCLOSED_JSON_STRING_KV_REGEX, '"$1":"[REDACTED]"')
    .replace(ESCAPED_JSON_STRING_KV_REGEX, '\\"$1\\":\\"[REDACTED]\\"')
    .replace(UNCLOSED_ESCAPED_JSON_STRING_KV_REGEX, '\\"$1\\":\\"[REDACTED]\\"')
    .replace(JSON_PRIMITIVE_KV_REGEX, '"$1":"[REDACTED]"');

  // 5) Authorization / Proxy-Authorization 헤더(스킴+공백+단일 토큰 또는 키=값 파라미터 목록 전체) 마스킹
  sanitized = sanitized.replace(AUTH_HEADER_KV_REGEX, '$1=[REDACTED]');

  // 6) 자유 텍스트 내 인증 스킴+공백+자격증명 패턴(Bearer / Basic / Digest / OAuth / AWS4 / 고엔트로피 Token) 마스킹
  sanitized = sanitized
    .replace(FREE_TEXT_BEARER_REGEX, 'Bearer [REDACTED]')
    .replace(FREE_TEXT_BASIC_REGEX, (match, _ws: string, rawToken: string) => {
      let candidate = rawToken;
      let suffix = '';
      if (!candidate.includes(':')) {
        const trailingMatch = /[.?!]+$/.exec(candidate);
        if (trailingMatch) {
          suffix = trailingMatch[0];
          candidate = candidate.slice(0, candidate.length - suffix.length);
        }
      }
      return isLikelyBasicCredential(candidate) ? `Basic [REDACTED]${suffix}` : match;
    })
    .replace(FREE_TEXT_DIGEST_REGEX, 'Digest [REDACTED]')
    .replace(FREE_TEXT_OAUTH_REGEX, 'OAuth [REDACTED]')
    .replace(FREE_TEXT_AWS4_REGEX, 'AWS4-HMAC-SHA256 [REDACTED]')
    .replace(FREE_TEXT_TOKEN_REGEX, (match, _ws: string, rawToken: string) => {
      const trailingMatch = /\.+$/.exec(rawToken);
      const suffix = trailingMatch ? trailingMatch[0] : '';
      const candidate = suffix ? rawToken.slice(0, rawToken.length - suffix.length) : rawToken;
      return isLikelyStandaloneToken(candidate) ? `Token [REDACTED]${suffix}` : match;
    });

  // 7) 일반 key=value / key:value 마스킹 (닫히지 않은 경계 조각 포함)
  sanitized = sanitized
    .replace(PLAIN_KV_REGEX, '$1=[REDACTED]')
    .replace(UNCLOSED_PLAIN_KV_REGEX, '$1=[REDACTED]');

  // 8) 한국투자증권 계좌번호(8자리-2자리, 예: 50123456-01) 패턴 마스킹
  sanitized = sanitized.replace(/\b\d{8}-\d{2}\b/g, '[REDACTED]');

  // 9) 잔여 다중 쿼리스트링 파라미터(?a=b&c=d) 제거
  sanitized = sanitized.replace(/\?[A-Za-z0-9_.-]+=[^\s"'<>#]+/g, '');

  return sanitized;
}

/**
 * 입력 문자열에서 민감 자격증명·웹훅 URL 토큰·쿼리스트링·계좌번호·Bearer 토큰·민감 키-값을 마스킹한다.
 * - 거대 입력에 의한 ReDoS성 지연을 방지하되 절단 경계에 걸친 비밀값 조각이 남지 않도록
 *   `선행 마스킹(윈도우 상한 내) → 코드포인트 안전 절단 → 잔여 조각 재마스킹` 순서로 정화한다.
 */
export function redactSensitive(
  text: string,
  extraSecrets: readonly (string | undefined | null)[] = [],
  env: NodeJS.ProcessEnv = process.env,
  maxLength = MAX_REDACT_INPUT_LENGTH,
): string {
  if (!text) return text;
  const effectiveMax =
    typeof maxLength === 'number' && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : MAX_REDACT_INPUT_LENGTH;

  const envCano = env.KIS_CANO?.trim() ?? '';
  const envPrdt = env.KIS_ACNT_PRDT_CD?.trim() ?? '';
  const combinedAccountSecrets =
    envCano && envPrdt ? [`${envCano}-${envPrdt}`, `${envCano}${envPrdt}`] : [];

  const envSecrets: (string | undefined)[] = ENV_SECRET_KEYS.map((k) => env[k]);
  const candidates = [...combinedAccountSecrets, ...envSecrets, ...extraSecrets]
    .filter((secret): secret is string => typeof secret === 'string' && secret.trim().length >= 3)
    .map((secret) => secret.trim())
    .sort((a, b) => b.length - a.length);

  if (text.length <= effectiveMax) {
    return runRedactionPass(text, candidates);
  }

  const maxCandidateLen = candidates.length > 0 ? Math.min(4_096, candidates[0]!.length) : 0;
  const slack = Math.max(REDACT_BOUNDARY_SLACK_LENGTH, maxCandidateLen + 64);
  const windowText = sliceCodePointSafe(text, effectiveMax + slack);
  const preRedacted = runRedactionPass(windowText, candidates);

  if (preRedacted.length <= effectiveMax) {
    return `${runRedactionPass(preRedacted, candidates)}…`;
  }

  let truncated = sliceCodePointSafe(preRedacted, effectiveMax);
  const lastBracket = truncated.lastIndexOf('[');
  if (
    lastBracket >= 0 &&
    lastBracket > truncated.length - '[REDACTED]'.length &&
    preRedacted.slice(lastBracket, lastBracket + '[REDACTED]'.length) === '[REDACTED]'
  ) {
    const prefix = truncated.slice(0, lastBracket);
    truncated =
      prefix.length + '[REDACTED]'.length <= effectiveMax
        ? `${prefix}[REDACTED]`
        : prefix;
  }

  const reRedacted = runRedactionPass(truncated, candidates);
  return `${reRedacted}…`;
}

/**
 * 구조화 객체·배열·Error·원시값을 재귀 순회하여 민감 필드 키(`isSensitiveFieldName`)의 값을 `'[REDACTED]'`로 치환하고,
 * 모든 문자열 리프 값 및 `Error.cause` 체인에 `redactSensitive`를 적용한 안전 복제본을 반환한다(`M9`·`m1`).
 */
export function redactSensitiveValue<T>(
  value: T,
  extraSecrets: readonly (string | undefined | null)[] = [],
  env: NodeJS.ProcessEnv = process.env,
  customRedactor?: (text: string) => string,
): T {
  const seen = new WeakMap<object, unknown>();
  const activeErrors = new WeakSet<Error>();
  const applyText = (raw: string): string => {
    const step1 = redactSensitive(raw, extraSecrets, env);
    return customRedactor ? customRedactor(step1) : step1;
  };

  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return applyText(node);
    }
    if (node === null || node === undefined || typeof node !== 'object') {
      return node;
    }
    if (node instanceof Error) {
      if (activeErrors.has(node)) {
        return '[Circular]';
      }
      if (seen.has(node)) {
        return seen.get(node);
      }
      activeErrors.add(node);
      try {
        const errRecord = node as Error & Record<string, unknown>;
        const safeErr: Record<string, unknown> = {
          name: applyText(typeof node.name === 'string' ? node.name : 'Error'),
          message: applyText(typeof node.message === 'string' ? node.message : ''),
        };
        seen.set(node, safeErr);
        if (typeof errRecord.code === 'string') {
          safeErr.code = isSensitiveFieldName('code') ? '[REDACTED]' : applyText(errRecord.code);
        } else if (typeof errRecord.code === 'number' && Number.isFinite(errRecord.code)) {
          safeErr.code = errRecord.code;
        }
        if (typeof errRecord.status === 'number' && Number.isFinite(errRecord.status)) {
          safeErr.status = errRecord.status;
        }
        if (typeof errRecord.httpStatus === 'number' && Number.isFinite(errRecord.httpStatus)) {
          safeErr.httpStatus = errRecord.httpStatus;
        }
        if ('cause' in node && node.cause !== undefined) {
          safeErr.cause =
            node.cause instanceof Error && activeErrors.has(node.cause)
              ? '[Circular]'
              : visit(node.cause);
        }
        return safeErr;
      } finally {
        activeErrors.delete(node);
      }
    }
    if (seen.has(node)) {
      return seen.get(node);
    }
    if (Array.isArray(node)) {
      const arrOut: unknown[] = [];
      seen.set(node, arrOut);
      for (const elem of node) {
        arrOut.push(visit(elem));
      }
      return arrOut;
    }
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) {
      return node;
    }
    const objOut: Record<string, unknown> = {};
    seen.set(node, objOut);
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const safeKey = applyText(k);
      if (isSensitiveFieldName(k)) {
        objOut[safeKey] = v === null || v === undefined ? v : '[REDACTED]';
      } else {
        objOut[safeKey] = visit(v);
      }
    }
    return objOut;
  };

  return visit(value) as T;
}

/**
 * 웹훅 URL을 원문 경로·토큰·쿼리스트링 노출 없이 안전한 호스트 요약(`https://host/[REDACTED]`)으로 변환한다.
 * 유효하지 않은 URL이면 `null`을 반환한다.
 */
export function summarizeMaskedWebhookTarget(rawUrl: string | undefined | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    return `${parsed.origin}/[REDACTED]`;
  } catch {
    return null;
  }
}
