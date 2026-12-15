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

import { JsonDepthCursor, type JsonDepth } from './redact-json-cursor.ts';

export { JsonDepthCursor, type JsonDepth };

const ENV_SECRET_KEYS = [
  'GON_STOCK_ALERT_WEBHOOK_URL',
  'KIS_APP_KEY',
  'KIS_APP_SECRET',
  'KIS_ACCT_PW',
  'KIS_CANO',
  'KIS_HTS_ID',
  'KIS_WS_APPROVAL_KEY',
  'OPENDART_API_KEY',
  'OPENDART_CRTFC_KEY',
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
  'crtfckey',
  'opendartcrtfckey',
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
  'acctpw',
  'kisacctpw',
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
 * 필드명(camelCase / snake_case / kebab-case 무관)이 민감 자격증명·토큰·계좌·웹훅 키인지 판정한다(`M9`·`#404`).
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
    normalized.endsWith('crtfckey') ||
    normalized.endsWith('secretkey') ||
    normalized.endsWith('privatekey') ||
    normalized.endsWith('approvalkey') ||
    normalized.endsWith('appsecret') ||
    normalized.endsWith('clientsecret') ||
    normalized.endsWith('webhookurl') ||
    normalized.endsWith('password') ||
    normalized.endsWith('passwd') ||
    normalized.endsWith('passphrase') ||
    normalized.endsWith('acctpw')
  );
}

const SENSITIVE_FIELD_PATTERN =
  '(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bot[_-]?token|api[_-]?token|infisical[_-]?token|token|app[_-]?key|kis[_-]?app[_-]?key|api[_-]?key|opendart[_-]?api[_-]?key|opendart[_-]?crtfc[_-]?key|crtfc[_-]?key|approval[_-]?key|kis[_-]?ws[_-]?approval[_-]?key|secret[_-]?key|private[_-]?key|app[_-]?secret|kis[_-]?app[_-]?secret|client[_-]?secret|infisical[_-]?client[_-]?secret|secret|password|passwd|passphrase|kis[_-]?acct[_-]?pw|acct[_-]?pw|proxy[_-]?authorization|authorization|webhook[_-]?url|gon[_-]?stock[_-]?alert[_-]?webhook[_-]?url|alert[_-]?webhook[_-]?url|cano|kis[_-]?cano|acnt[_-]?prdt[_-]?cd|kis[_-]?acnt[_-]?prdt[_-]?cd|account[_-]?no|account[_-]?number|hts[_-]?id|kis[_-]?hts[_-]?id|cust[_-]?id)';

const AUTH_HEADER_KEY_PATTERN = 'proxy[_-]?authorization|authorization';
// RFC 9110 tchar 스킴 문자(., + 포함: OAuth2.0, JWT+DPoP 등) 허용
const AUTH_SCHEME_PATTERN = '[A-Za-z][A-Za-z0-9_.+-]{0,31}';

const PARAM_LIST_AUTH_SCHEMES =
  'AWS4-HMAC-SHA256|SCRAM-SHA-256|SCRAM-SHA-1|OAuth2\\.0|Signature|Digest|Mutual|OAuth|vapid|HOBA|Hawk|MAC';
const MULTI_TOKEN_AUTH_SCHEMES =
  'HMAC-SHA512|HMAC-SHA384|HMAC-SHA256|HMAC-SHA1|SharedKeyLite|SharedKey|Api-Key|ApiKey';
const SINGLE_TOKEN_AUTH_SCHEMES = 'JWT\\+DPoP|Negotiate|Bearer|Basic|Token|DPoP|NTLM|Bot';
const KNOWN_REPEATABLE_AUTH_SCHEMES = `(?:${PARAM_LIST_AUTH_SCHEMES}|${MULTI_TOKEN_AUTH_SCHEMES}|${SINGLE_TOKEN_AUTH_SCHEMES})`;

// JSON.stringify 직렬화 문자열 내 이스케이프 개행·탭(\r\n, \n, \t — 홀수 백슬래시 + [nrt]) 경계 및 수평 공백 패턴.
// 짝수 백슬래시(\\nBearer, \\tLiteral)는 리터럴 역슬래시+문자로 취급해 비오탐을 유지한다.
const ODD_BACKSLASH_PREFIX = '(?<=(?<!\\\\)(?:\\\\\\\\)*)';
const SCHEME_START_BOUNDARY = `(?:\\b|(?<=(?<!\\\\)(?:\\\\\\\\)*\\\\[nrt]))`;
const ESCAPED_TAB_PATTERN = `${ODD_BACKSLASH_PREFIX}\\\\t`;
const HWS_STAR = `(?:[ \\t]|${ESCAPED_TAB_PATTERN})*`;
const HWS_PLUS = `(?:[ \\t]|${ESCAPED_TAB_PATTERN})+`;

// 이중 직렬화(이스케이프 JSON) 본문: 첫 문자 상호 배타적 짝수 이스케이프 DFA (\\\" 조기 종료 및 ReDoS 방지)
const ESCAPED_QUOTE_BODY_PATTERN =
  '(?:\\\\\\\\(?:\\\\\\\\|\\\\"|[^"\\\\\\r\\n])|\\\\[^"\\\\\\r\\n]|[^"\\\\\\r\\n])*';

// 여는 따옴표가 외부 JSON/컨테이너 닫는 구분자(", / "} / "] / ": / \n} / $)일 때는 여는 값으로 취급하지 않는다(C-M2·R5-M2).
// 닫힌 외부 JSON 비이스케이프 '"'는 소비하지 않고(?="), 말미 리터럴 '\'(짝수 백슬래시 \\")는 \\\\(?=")로 소비하며
// 라인/입력 말미(절단 경계 포함) 0~3개 잔여 백슬래시는 \r|\n|$에만 제한 소비한다.
const ESCAPED_QUOTE_VALUE_PATTERN = `\\\\"(?![ \\t\\r\\n]*(?:[,}\\]:]|\\\\[rnt]|$))${ESCAPED_QUOTE_BODY_PATTERN}(?:\\\\"|\\\\\\\\(?=")|(?=")|(?:\\\\\\\\)?\\\\?(?=\\r|\\n|$))`;
const DOUBLE_QUOTE_VALUE_PATTERN = `"(?![ \\t\\r\\n]*(?:[,}\\]:]|$))(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])*(?:"|\\\\?(?=\\r|\\n|$))`;

// 작은따옴표 분기 분리: 닫힌 문자열은 외부 JSON 구분자(", / "} / "] / ":)가 아닌 여는 '"'에 대해
// 균형 잡힌 "..." 쌍 또는 닫힌 "'" 직전 홀수 '"'를 단일 결정론 분기로 소비하고,
// 미닫힘 문자열은 외부 JSON 닫는 '"' 직전에서 정지해 JSON.parse SyntaxError를 방지한다.
const CLOSED_SINGLE_QUOTE_VALUE_PATTERN =
  `'(?![ \\t\\r\\n]*(?:[,;}\\]:]|$))(?![ \\t]*[\\r\\n])(?:\\\\\\\\|\\\\[^\\\\\\r\\n]|"(?![ \\t\\r\\n]*[,}\\]:])(?:(?:\\\\\\\\|\\\\[^\\\\\\r\\n]|[^"\\\\\\r\\n])*"|(?:\\\\\\\\|\\\\[^\\\\\\r\\n]|[^'"\\\\\\r\\n])*(?='))|[^'"\\\\\\r\\n])*'`;
const UNCLOSED_SINGLE_QUOTE_VALUE_PATTERN = `'(?![ \\t\\r\\n]*(?:[,;}\\]:]|$))(?![ \\t]*[\\r\\n])(?:\\\\\\\\|\\\\[^\\\\\\r\\n]|[^'"\\\\\\r\\n])*(?:(?=")|\\\\?(?=\\r|\\n|$))`;
const SINGLE_QUOTE_VALUE_PATTERN = `(?:${CLOSED_SINGLE_QUOTE_VALUE_PATTERN}|${UNCLOSED_SINGLE_QUOTE_VALUE_PATTERN})`;

// 선형 시간(ReDoS 방지) 보장: 4개 분기(\"..., "..., '..., 비인용)의 첫 문자가 상호 배타적이며,
// 파라미터 목록 스캔은 역추적 없는 단방향 스티키 스캐너(`scanBwsAuthParamList`)로 수행한다(R7-M1·R7-M2).
const PARAM_KEY_STEP_REGEX = /[A-Za-z][A-Za-z0-9_.-]*/y;
const SEMI_IDENT_STEP_REGEX = /[A-Za-z0-9_.-]+/y;
const UNQUOTED_AUTH_PARAM_BASE_STEP_REGEX = /[^=\s,;"'{}\]\)\r\n\\][^,\s;"'}\]\)\r\n\\]*/y;
const ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX = /\\"[ \t\r\n]*(?:[,}\]]|\\[rnt]|$)/y;
const DOUBLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX = /"[ \t\r\n]*(?:[,}\]]|$)/y;
const SINGLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX = /'(?:[ \t\r\n]*(?:[,;}\]]|$)|[ \t]*[\r\n])/y;
const SINGLE_QUOTE_VALUE_STEP_REGEX = new RegExp(SINGLE_QUOTE_VALUE_PATTERN, 'y');

// Digest/OAuth/AWS4 파라미터 목록 내 비-인증 로그 메타데이터 키(status=401, retry=false 등)만 원문 보존하고
// 그 앞·뒤의 모든 인증/미등록 파라미터는 콜백에서 빠짐없이 마스킹한다(C-m1·R5-M5, Fail-Open 위험 0).
const NON_AUTH_LOG_METADATA_KEY_SET = new Set<string>([
  'status',
  'httpstatus',
  'http_status',
  'statuscode',
  'status_code',
  'retry',
  'retried',
  'elapsed',
  'elapsedms',
  'duration',
  'durationms',
  'latency',
  'latencyms',
  'code',
  'method',
  'path',
  'requestid',
  'request_id',
  'traceid',
  'trace_id',
  'correlationid',
  'correlation_id',
  'error',
  'reason',
  'host',
  'port',
]);

const AUTH_SINGLE_TOKEN_PATTERN = `(?:\\[REDACTED\\]|${ESCAPED_QUOTE_VALUE_PATTERN}|${DOUBLE_QUOTE_VALUE_PATTERN}|${SINGLE_QUOTE_VALUE_PATTERN}|[^\\s,;'"&}\\]\\)\\r\\n\\\\]+)`;
const AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX = /[^\s,;'"&}\]\)\r\n\\]+/y;

// 다중 토큰 스킴 추가 토큰: 인용 값 및 Base64 후행 패딩(={0,2}) 허용, key=val 로그 필드는 선행 lookahead로 보존(닫는 인용 경계는 값 시작에서 제외)
const AUTH_MULTI_EXTRA_TOKEN_PATTERN = `(?:${ESCAPED_QUOTE_VALUE_PATTERN}|${DOUBLE_QUOTE_VALUE_PATTERN}|${SINGLE_QUOTE_VALUE_PATTERN}|(?![A-Za-z][A-Za-z0-9_.-]*${HWS_STAR}=(?:[^=\\s,;'"&}\\]\\)\\r\\n\\\\]|"(?![ \\t\\r\\n]*(?:[,}\\]]|$))|'(?![ \\t\\r\\n]*(?:[,;}\\]]|$))(?![ \\t]*[\\r\\n])))[^\\s,;'"&}\\]\\)\\r\\n\\\\=]+={0,2})`;
const AUTH_MULTI_EXTRA_TOKEN_STEP_REGEX = new RegExp(
  `(${HWS_PLUS})(${AUTH_MULTI_EXTRA_TOKEN_PATTERN})`,
  'y',
);

export const MAX_REDACT_INPUT_LENGTH = 8_192;
export const REDACT_BOUNDARY_SLACK_LENGTH = 1_024;

const SENSITIVE_FIELD_ANCHOR_REGEX = new RegExp(SENSITIVE_FIELD_PATTERN, 'gi');
const JSON_NUMBER_PRIMITIVE_STEP_REGEX = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const ABS_URL_PREFIX_REGEX = /https?:(?:\/\/|\\+\/\\+\/)/gi;
const ABS_URL_PREFIX_STEP_REGEX = /https?:(?:\/\/|\\+\/\\+\/)/iy;
const REL_API_URL_PREFIX_REGEX = /\/(?:uapi|oauth2)\//gi;
const RESIDUAL_QUERY_ANCHOR_REGEX = /\?([A-Za-z0-9_.-]+)=/g;

// 5a/5c/5d) Authorization / Proxy-Authorization 고정 키워드 앵커 + 스킴 스티키 스텝(R7-M1·R7-M2·R8-M3)
const AUTH_HEADER_KEY_ANCHOR_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${AUTH_HEADER_KEY_PATTERN})`,
  'gi',
);
const KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX = new RegExp(KNOWN_REPEATABLE_AUTH_SCHEMES, 'iy');
const PARAM_LIST_AUTH_SCHEME_STEP_REGEX = new RegExp(PARAM_LIST_AUTH_SCHEMES, 'iy');
const SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX = new RegExp(SINGLE_TOKEN_AUTH_SCHEMES, 'iy');
const AUTH_SCHEME_STEP_REGEX = new RegExp(AUTH_SCHEME_PATTERN, 'y');

// 5b) 공백 다중 토큰 스킴(ApiKey id secret, HMAC-SHA256 appId ts nonce sig 등) — 스킴별 필수 인수·후속 문맥 안전 검증
const AUTH_HEADER_MULTI_TOKEN_KV_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${AUTH_HEADER_KEY_PATTERN})${HWS_STAR}[:=]${HWS_STAR}(?:${KNOWN_REPEATABLE_AUTH_SCHEMES}${HWS_PLUS})?(${MULTI_TOKEN_AUTH_SCHEMES})${HWS_PLUS}${AUTH_SINGLE_TOKEN_PATTERN}((?:${HWS_PLUS}${AUTH_MULTI_EXTRA_TOKEN_PATTERN}){0,5})`,
  'gi',
);

// 자유 텍스트 Bearer/Basic 고정 키워드 앵커 + 단방향 스티키 스텝(직렬화 깊이 0/1/2 일관 지원, R8-M3)
const FREE_TEXT_BEARER_ANCHOR_REGEX = new RegExp(`${SCHEME_START_BOUNDARY}Bearer`, 'gi');
const FREE_TEXT_BEARER_REPEAT_STEP_REGEX = /Bearer/iy;
const FREE_TEXT_BEARER_UNQUOTED_STEP_REGEX = /[A-Za-z0-9._~+/%-]+(?:=[A-Za-z0-9._~+/%-]*)*/y;

const FREE_TEXT_BASIC_ANCHOR_REGEX = new RegExp(`${SCHEME_START_BOUNDARY}Basic`, 'gi');
const FREE_TEXT_BASIC_REPEAT_STEP_REGEX = /Basic/iy;

const FREE_TEXT_TOKEN_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}Token(${HWS_PLUS})(?:Token${HWS_PLUS}){0,2}([A-Za-z0-9._~+/%=-]+)`,
  'gi',
);

const DIGEST_FIRST_PARAM_KEY_SET = new Set<string>([
  'username',
  'realm',
  'nonce',
  'uri',
  'response',
  'opaque',
  'qop',
  'nc',
  'cnonce',
  'algorithm',
  'userhash',
]);

const DIGEST_CLIENT_CRED_KEY_SET = new Set<string>([
  'username',
  'response',
  'cnonce',
  'password',
  'secret',
  'token',
]);

const AWS4_FIRST_PARAM_KEY_SET = new Set<string>([
  'credential',
  'signedheaders',
  'signature',
]);

// 자유 텍스트 Digest/OAuth/AWS4 고정 키워드 앵커: 공백·파라미터 목록은 단방향 선형 스캐너로 소비한다(R7-M1).
const FREE_TEXT_DIGEST_ANCHOR_REGEX = new RegExp(`${SCHEME_START_BOUNDARY}Digest`, 'gi');
const FREE_TEXT_OAUTH_ANCHOR_REGEX = new RegExp(`${SCHEME_START_BOUNDARY}OAuth`, 'gi');
const FREE_TEXT_AWS4_ANCHOR_REGEX = new RegExp(`${SCHEME_START_BOUNDARY}AWS4-HMAC-SHA256`, 'gi');

// 다중 토큰 헤더 직후 단독으로 종결되는 명백한 HTTP 오류·문맥 단어(필수 슬롯 이후·후속 자격증명 부재 시만 보존, R5-M3)
const MULTI_TOKEN_LOG_TERMINATORS = new Set<string>([
  'failed',
  'error',
  'denied',
  'rejected',
  'expired',
  'timeout',
  'invalid',
  'unauthorized',
  'forbidden',
  'missing',
  'blocked',
  'aborted',
  'retried',
  'retry',
  'ok',
  'at',
  'on',
  'in',
  'for',
  'from',
  'with',
  'by',
  'to',
  'of',
  'and',
  'or',
  'when',
  'while',
  'after',
  'before',
  'during',
]);

// `/usr/share/dict/words` 220,485종 변형(원본·소문자·대문자·Title-Case + Okta) 전수 실측 시
// 정규 RFC 7617 Base64(`userid:password`, printable ASCII 0x20..0x7e)와 충돌하는 영단어 8개(소문자 1, Title-Case 7)
const CANONICAL_BASIC_DICT_COLLISIONS = new Set<string>([
  'azov',
  'Oils',
  'Oily',
  'Okla',
  'Okta',
  'Omsk',
  'Only',
  'Onto',
]);

const NON_CREDENTIAL_COLON_LABELS = new Set<string>([
  'mode',
  'phase',
  'step',
  'stage',
  'level',
  'type',
  'status',
  'code',
  'port',
  'host',
  'localhost',
  'retry',
  'count',
  'env',
  'plan',
  'tier',
  'version',
  'format',
  'scope',
  'kind',
  'state',
  'role',
  'tag',
  'group',
  'target',
  'source',
  'action',
  'event',
  'reason',
  'error',
  'warn',
  'info',
  'debug',
]);

/**
 * 문자열 끝에서 지정 문자 집합에 속하는 접미사를 역방향 O(k)(불일치 시 O(1))로 분리한다.
 * 비고정 `$` 앵커 정규식의 Θ(N²) ReDoS 지연을 원천 차단한다.
 */
function splitTrailingChars(text: string, chars: string): [string, string] {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1]!)) {
    end -= 1;
  }
  return end === text.length ? [text, ''] : [text.slice(0, end), text.slice(end)];
}

/**
 * 일반 영문 단어·식별자(소문자·대문자·Title-Case·PascalCase·camelCase·kebab/snake/slash·순수 숫자/날짜) 여부를 판정한다.
 */
function isPlainEnglishOrIdentifier(text: string): boolean {
  if (!text) return true;
  if (
    /^[a-z]+$/i.test(text) &&
    (text === text.toLowerCase() ||
      text === text.toUpperCase() ||
      /^[A-Z][a-z]+(?:[A-Z][a-z]+)*$/.test(text) ||
      /^[a-z]+(?:[A-Z][a-z]+)+$/.test(text))
  ) {
    return true;
  }
  if (
    /^[a-z]+(?:[-_/][a-z]+)+$/i.test(text) &&
    (text === text.toLowerCase() || text === text.toUpperCase())
  ) {
    return true;
  }
  if (/^\d+(?:-\d+)*$/.test(text)) {
    return true;
  }
  return false;
}

/**
 * 공백 다중 토큰 스킴(ApiKey/HMAC-SHA* /SharedKey 등)의 후속 토큰이 자격증명 조각인지 판정한다.
 * 인용 토큰과 구분자(`_`, `-`, `/`, `+`, `=`, `.`, `:`) 포함 토큰은 자격증명 조각으로 소비하고,
 * 구분자 없는 짧은 순수 영단어(`failed`, `error`, `denied`, `invalid` 등)와 3자리 상태코드는 보존한다.
 */
function isLikelyExtraCredentialToken(token: string): boolean {
  if (!token || token === '[REDACTED]') return false;
  if (token.startsWith('"') || token.startsWith("'") || token.startsWith('\\"')) {
    return true;
  }
  // 6자리 이상 숫자(타임스탬프·논스 등)는 3자리 HTTP 상태코드(401)와 구분해 자격증명 조각으로 취급한다.
  if (/^\d{6,}$/.test(token)) return true;
  if (/^\d{1,5}$/.test(token)) return false;

  let hasDigit = false;
  let hasSeparator = false;
  let hasUpper = false;
  let hasLower = false;
  for (let i = 0; i < token.length; i += 1) {
    const ch = token.charCodeAt(i);
    if (ch >= 48 && ch <= 57) hasDigit = true;
    else if (ch >= 65 && ch <= 90) hasUpper = true;
    else if (ch >= 97 && ch <= 122) hasLower = true;
    else if (
      ch === 95 || // _
      ch === 45 || // -
      ch === 47 || // /
      ch === 43 || // +
      ch === 61 || // =
      ch === 46 || // .
      ch === 58 // :
    ) {
      hasSeparator = true;
    }
  }
  if (hasSeparator) return true;
  if (hasDigit && (hasUpper || hasLower)) return true;
  if (hasUpper && hasLower && token.length >= 8) return true;
  // 구분자·숫자 없는 20자 이상 순수 영문 시크릿(예: 무작위 알파벳 키)은 소비, 짧은 영단어(failed/error 등)는 보존
  if ((hasUpper || hasLower) && token.length >= 20) return true;
  return false;
}

/**
 * RFC 7617 빈 비밀번호 키 형태(`Basic synth_api_key:`)가 일반 라벨(`Basic mode:`)이 아닌 자격증명인지 판정한다.
 */
function isLikelyEmptyPasswordBasicKey(left: string): boolean {
  if (!left || left.length < 6 || left.length > 128) return false;
  if (NON_CREDENTIAL_COLON_LABELS.has(left.toLowerCase())) return false;
  if (isPlainEnglishOrIdentifier(left)) {
    // `synth_api_key:`처럼 snake_case에 key/token/secret/auth/api 등 자격증명 어근이 포함된 경우만 선별
    return left.includes('_') && /(?:key|tok|sec|pass|cred|api|auth)/i.test(left);
  }
  return /^[A-Za-z0-9._~+-]+$/.test(left);
}

/**
 * 자유 텍스트 내 `Basic <token>` 후보가 실제 자격증명(RFC 7617 Base64 `user:pass`, 평문 `user:pass`,
 * 패딩된 Base64 또는 고엔트로피 합성 토큰)인지 판정한다.
 * `Basic mode`, `Basic Only`, `WWW-Authenticate: Basic realm="KIS"`, `Basic localhost:4303` 등의 오탐을 방지한다.
 */
function isLikelyBasicCredential(rawToken: string): boolean {
  if (!rawToken || rawToken === '[REDACTED]') return false;
  if (rawToken.startsWith('[') || rawToken.startsWith('(') || rawToken.startsWith('{')) {
    return false;
  }
  if (/^https?:\/\//i.test(rawToken)) {
    return false;
  }

  // ISO-8601 타임스탬프(`2026-12-06T18:30:00Z`) 및 시각(`12:34:56`) 제외
  if (
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/i.test(rawToken) ||
    /^\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?$/i.test(rawToken)
  ) {
    return false;
  }

  // 1) 비인코딩 RFC 7617 `user:password` 및 단측 콜론(`:pass`, `api_key:`) 판별
  const colonIdx = rawToken.indexOf(':');
  if (colonIdx >= 0 && !rawToken.includes('://')) {
    const left = rawToken.slice(0, colonIdx);
    const right = rawToken.slice(colonIdx + 1);
    // 단측 `:synth_secret_pass` (빈 사용자 + 비밀번호)
    if (colonIdx === 0) {
      if (
        right.length >= 4 &&
        !/^\d{1,5}$/.test(right) &&
        !isPlainEnglishOrIdentifier(right) &&
        /^[A-Za-z0-9._~+!@#$%^&*-]+$/.test(right)
      ) {
        return true;
      }
      if (right.length >= 8 && right.includes('_') && /^[A-Za-z0-9._~+!@#$%^&*-]+$/.test(right)) {
        return true;
      }
      return false;
    }
    // 단측 `synth_api_key:` (사용자/API 키 + 빈 비밀번호)
    if (colonIdx === rawToken.length - 1) {
      return isLikelyEmptyPasswordBasicKey(left);
    }
    // 양측 `left:right`: `mode:paper`, `phase:1`, `localhost:4303`, `127.0.0.1:4303` 등 비자격증명 제외
    const leftLower = left.toLowerCase();
    const isPortNumber = /^\d{1,5}$/.test(right);
    const isIpv4OrHost =
      leftLower === 'localhost' ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(left) ||
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(left);
    if (NON_CREDENTIAL_COLON_LABELS.has(leftLower) || (isPortNumber && isIpv4OrHost)) {
      return false;
    }
    if (left.length <= 128 && right.length >= 1) {
      return true;
    }
  }

  // URL 퍼센트 인코딩(%2B → +, %2F → /, %3D → =)을 단일 O(n) 패스로 정규화한다.
  const normalizedToken = rawToken.replace(/%(?:2b|2f|3d)/gi, (seq) => {
    const lower = seq.toLowerCase();
    if (lower === '%2b') return '+';
    if (lower === '%2f') return '/';
    return '=';
  });

  if (!/^[A-Za-z0-9+/_-]{4,}={0,2}$/.test(normalizedToken)) {
    return false;
  }

  // 역방향 O(1) 패딩 제거 (비고정 $/+ 정규식 미사용)
  const [noPad, padSuffix] = splitTrailingChars(normalizedToken, '=');
  const hasPad = padSuffix.length > 0;

  // 유효하지 않은 패딩 길이(예: `Basic realm="KIS"`의 `realm=` 6자)를 먼저 배제한다.
  if (hasPad && normalizedToken.length % 4 !== 0) {
    return false;
  }

  // 1.5) 일관된 정규 RFC 7617 Base64(`userid:password`, printable ASCII 0x20..0x7e, 비어있지 않은 password) 검증:
  // 챌린지 속성 예외(`^[a-z]{2,20}=$`) 및 일반 영단어 분기보다 먼저 적용해 단일 `=` 패딩 소문자 Base64(`czpzcmg=` 등)와
  // 특수문자 비밀번호(`s:!`, `r:$`, `b:*` 등)를 누락 없이 마스킹하며, 220,485종 사전 충돌 8개만 명시 제외한다(R5-M4·R6-M1).
  if (isCanonicalRfc7617Base64(noPad)) {
    return true;
  }

  // WWW-Authenticate: Basic charset="UTF-8" 같은 소문자 HTTP 챌린지 속성 오탐 차단
  if (hasPad && /^[a-z]{2,20}=$/.test(normalizedToken)) {
    return false;
  }

  // 일반 영문 단어·Title-Case(Only/Onto/Okta/Otis/Lissajous 등)·식별자 제외
  if (!hasPad && isPlainEnglishOrIdentifier(noPad)) {
    return false;
  }

  // 2) RFC 7617 Base64(`userid:password`) 복호화 판별
  // 6/7/11자 비패딩 Base64(YTpiYw, YWI6Y2Q, YWJjZGVmOnA 등)도 절단 없이 직접 복호화한다.
  if (noPad.length >= 4) {
    const decodeTarget =
      noPad.length % 4 === 1
        ? noPad.length >= 9
          ? noPad.slice(0, noPad.length - 1)
          : ''
        : noPad;
    if (decodeTarget.length >= 4) {
      const b64Normalized = decodeTarget.replace(/-/g, '+').replace(/_/g, '/');
      const decoded = Buffer.from(b64Normalized, 'base64').toString('utf8');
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

  // 3) 유효 Base64 패딩(`=` / `==`, 4의 배수 길이 8자 이상)으로 끝나는 토큰
  if (hasPad && normalizedToken.length >= 8 && normalizedToken.length % 4 === 0) {
    return true;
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
 * 자유 텍스트 내 `Token <value>` 후보가 실제 고엔트로피 인증 토큰(JWT 또는 20자 이상 고엔트로피 토큰)인지 판정한다.
 * 영문 대소문자 랜덤 Base64URL 토큰까지 포착하되 `Token count`, `Token AuthenticationFailed` 같은 일반 문구 오탐을 방지한다.
 */
function isLikelyStandaloneToken(rawToken: string): boolean {
  if (!rawToken || rawToken === '[REDACTED]') return false;
  if (/^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/.test(rawToken)) {
    return true;
  }
  if (rawToken.length < 20) return false;
  if (isPlainEnglishOrIdentifier(rawToken)) return false;

  // 순수 소문자/대문자 key=value 구문(예: very_long_config_key=some_value)은 제외
  const eqIdx = rawToken.indexOf('=');
  if (eqIdx > 0 && eqIdx < rawToken.length - 1) {
    const left = rawToken.slice(0, eqIdx);
    const right = rawToken.slice(eqIdx + 1);
    if (isPlainEnglishOrIdentifier(left) && isPlainEnglishOrIdentifier(right)) {
      return false;
    }
  }

  let upperCount = 0;
  let lowerCount = 0;
  let digitCount = 0;
  let caseTransitions = 0;
  let prevCase: 'u' | 'l' | null = null;
  for (let i = 0; i < rawToken.length; i += 1) {
    const ch = rawToken.charCodeAt(i);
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

  const letters = upperCount + lowerCount;
  if (letters >= 3 && digitCount >= 3) {
    return true;
  }
  if (upperCount >= 2 && lowerCount >= 2 && digitCount >= 1) {
    return true;
  }
  if (caseTransitions >= 5 && upperCount >= 4 && lowerCount >= 4) {
    return true;
  }
  return false;
}

/**
 * 비패딩 Base64 문자열이 정규 RFC 7617 `userid:password`(printable ASCII 0x20..0x7e, 비어있지 않은 password,
 * 재인코딩 canonical 일치)인지 판정한다. `/usr/share/dict/words` 충돌 8개 영단어만 명시 제외한다(R5-M4).
 */
function isCanonicalRfc7617Base64(noPad: string): boolean {
  if (noPad.length < 4 || noPad.length % 4 === 1) return false;
  if (CANONICAL_BASIC_DICT_COLLISIONS.has(noPad)) return false;
  const b64 = noPad.replace(/-/g, '+').replace(/_/g, '/');
  const buf = Buffer.from(b64, 'base64');
  const [reEncodedNoPad] = splitTrailingChars(buf.toString('base64'), '=');
  if (reEncodedNoPad !== b64) return false;
  let colonIdx = -1;
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]!;
    if (b < 0x20 || b > 0x7e) return false;
    if (b === 0x3a && colonIdx === -1) {
      colonIdx = i;
    }
  }
  if (colonIdx < 0) return false;
  return buf.length - colonIdx - 1 >= 1;
}

/**
 * `offset` 직전이 현재 라인(또는 JSON 이스케이프 `\n`/`\r\n` 직후)의
 * `WWW-Authenticate:` / `Proxy-Authenticate:` 헤더 접두인지 역방향 O(k)로 판정한다(R5-m1).
 */
function isPrecededByChallengeHeader(text: string, offset: number): boolean {
  const skipHwsBackward = (start: number): number => {
    let pos = start;
    while (pos > 0) {
      const ch = text[pos - 1]!;
      if (ch === ' ' || ch === '\t') {
        pos -= 1;
        continue;
      }
      if (ch === 't' && pos >= 2 && text[pos - 2] === '\\') {
        let bs = 0;
        let k = pos - 2;
        while (k >= 0 && text[k] === '\\') {
          bs += 1;
          k -= 1;
        }
        if (bs % 2 === 1) {
          pos -= 2;
          continue;
        }
      }
      break;
    }
    return pos;
  };

  let pos = skipHwsBackward(offset);
  if (pos === 0 || text[pos - 1] !== ':') return false;
  pos = skipHwsBackward(pos - 1);

  const nameEnd = pos;
  let nameStart = pos;
  while (nameStart > 0 && nameEnd - nameStart < 24) {
    const ch = text.charCodeAt(nameStart - 1);
    const isNameChar =
      (ch >= 65 && ch <= 90) ||
      (ch >= 97 && ch <= 122) ||
      ch === 45 ||
      ch === 95;
    if (!isNameChar) break;
    nameStart -= 1;
  }
  let headerName = text.slice(nameStart, nameEnd).toLowerCase();
  // JSON 이스케이프 \n / \r / \t 직후(예: "...\nWWW-Authenticate:")에 붙은 선두 이스케이프 문자를 분리한다.
  if (
    headerName.length > 1 &&
    (headerName[0] === 'n' || headerName[0] === 'r' || headerName[0] === 't') &&
    nameStart > 0 &&
    text[nameStart - 1] === '\\'
  ) {
    let bs = 0;
    let k = nameStart - 1;
    while (k >= 0 && text[k] === '\\') {
      bs += 1;
      k -= 1;
    }
    if (bs % 2 === 1) {
      headerName = headerName.slice(1);
    }
  }
  return (
    headerName === 'www-authenticate' ||
    headerName === 'www_authenticate' ||
    headerName === 'proxy-authenticate' ||
    headerName === 'proxy_authenticate'
  );
}

interface ScannedAuthParam {
  sep: string;
  raw: string;
  key: string;
}

type ScanAuthParamListResult =
  | {
      ok: true;
      end: number;
      params: ScannedAuthParam[];
    }
  | {
      ok: false;
      furthestPos: number;
      firstKey: string;
    };

/**
 * `text[pos]` 직전에 연속된 백슬래시 개수를 반환한다.
 */
function countPrecedingBackslashes(text: string, pos: number): number {
  let count = 0;
  let i = pos - 1;
  while (i >= 0 && text.charCodeAt(i) === 92 /* '\\' */) {
    count += 1;
    i -= 1;
  }
  return count;
}

/**
 * `pos`에서 수평 공백(`' '`, `'\t'`) 및 직렬화 깊이별 JSON 이스케이프 탭(`d=0/1`의 `\t`, `d=2`의 `\\t`)을
 * 역추적 없이 단방향 O(k)으로 끝까지 소비한다(R7-M1·R8-M3).
 */
function skipHws(text: string, pos: number, jsonDepth: JsonDepth = 0): number {
  let i = pos;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */) {
      i += 1;
      continue;
    }
    if (ch === 92 /* '\\' */) {
      if (jsonDepth === 2) {
        if (
          i + 2 < len &&
          text.charCodeAt(i + 1) === 92 &&
          text.charCodeAt(i + 2) === 116 /* 't' */ &&
          (i === pos ? countPrecedingBackslashes(text, i) % 4 === 0 : true)
        ) {
          i += 3;
          continue;
        }
        // 단일 JSON 문자열 내부 '["Bearer\t..."]' 형태에서 L2로 진입한 직후의 원시 L1 탭(\t)도 공백으로 소비한다(#371 R2 Minor 1).
        if (
          i + 1 < len &&
          text.charCodeAt(i + 1) === 116 /* 't' */ &&
          (i === pos ? countPrecedingBackslashes(text, i) % 2 === 0 : true)
        ) {
          i += 2;
          continue;
        }
      } else if (
        i + 1 < len &&
        text.charCodeAt(i + 1) === 116 /* 't' */ &&
        (i === pos ? countPrecedingBackslashes(text, i) % 2 === 0 : true)
      ) {
        i += 2;
        continue;
      }
    }
    break;
  }
  return i;
}

/**
 * 파라미터 목록 구분자(선택 BWS + `,`/`;` + 연속 `,`/`;`/BWS)를 역추적 없이 소비한다.
 * 구분자가 없으면 `-1`을 반환한다.
 */
function skipParamListSeparator(text: string, pos: number, jsonDepth: JsonDepth = 0): number {
  let i = skipHws(text, pos, jsonDepth);
  const len = text.length;
  if (i >= len) return -1;
  const first = text.charCodeAt(i);
  if (first !== 44 /* ',' */ && first !== 59 /* ';' */) {
    return -1;
  }
  i += 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 44 /* ',' */ || ch === 59 /* ';' */ || ch === 32 /* ' ' */ || ch === 9 /* '\t' */) {
      i += 1;
      continue;
    }
    if (ch === 92 /* '\\' */) {
      if (
        jsonDepth === 2 &&
        i + 2 < len &&
        text.charCodeAt(i + 1) === 92 &&
        text.charCodeAt(i + 2) === 116 /* 't' */
      ) {
        i += 3;
        continue;
      }
      if (i + 1 < len && text.charCodeAt(i + 1) === 116 /* 't' */) {
        i += 2;
        continue;
      }
    }
    break;
  }
  return i;
}

/**
 * 큰따옴표(`"`) 직전 연속 백슬래시 개수 `bs`로부터 해당 따옴표의 직렬화 깊이 `r = ctz(bs + 1)`을 계산한다(#404).
 * - `bs = 0` (`"`) -> `0`
 * - `bs = 1, 5, ...` (`bs % 4 === 1`, `\"`) -> `1`
 * - `bs = 3, 11, ...` (`bs % 8 === 3`, `\\\"`) -> `2`
 * - `bs = 7, 23, ...` (`bs % 16 === 7`, `\\\\\\\"`) -> `3`
 */
function quoteDepthFromBackslashes(bs: number): number {
  let depth = 0;
  let rem = bs;
  while (rem % 2 === 1) {
    depth += 1;
    rem = (rem - 1) / 2;
  }
  return depth;
}

function exactQuoteBackslashes(qDepth: number): number {
  return qDepth <= 0 ? 0 : 2 ** qDepth - 1;
}

function countFactorsOfTwo(bs: number): number {
  let tz = 0;
  let rem = bs;
  while (rem > 0 && rem % 2 === 0) {
    tz += 1;
    rem /= 2;
  }
  return tz;
}

/**
 * 임의 직렬화 깊이 `qDepth >= 0` (`openBs = 2^qDepth - 1`)에 맞춰
 * 큰따옴표(`"`, `\"`, `\\\"`, `\\\\\\\"`, ...) 본문을 역추적 없이 단방향 O(k)으로 스캔한다(R8-M3·#404).
 * - 매칭 닫는 따옴표(`r === qDepth`)는 함께 소비하고 `closed: true`를 반환한다.
 * - 미닫힘 값은 바깥 JSON 종료 따옴표(`r < qDepth`) 직전에서 정지해 모든 직렬화 계층의 `JSON.parse` 무결성을 보존한다.
 */
function scanDoubleQuotedBodyGeneral(
  text: string,
  bodyStart: number,
  qDepth: number,
): { end: number; closed: boolean } {
  const len = text.length;
  let i = bodyStart;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 13 /* '\r' */ || ch === 10 /* '\n' */) {
      return { end: i, closed: false };
    }
    if (ch === 34 /* '"' */) {
      return qDepth === 0 ? { end: i + 1, closed: true } : { end: i, closed: false };
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd >= len) {
        return { end: bsEnd, closed: false };
      }
      const after = text.charCodeAt(bsEnd);
      if (after === 34 /* '"' */) {
        const r = quoteDepthFromBackslashes(bs);
        if (r < qDepth) {
          return { end: bsEnd - exactQuoteBackslashes(r), closed: false };
        }
        if (r === qDepth) {
          return { end: bsEnd + 1, closed: true };
        }
        i = bsEnd + 1;
        continue;
      }
      if (after === 13 /* '\r' */ || after === 10 /* '\n' */) {
        return { end: bsEnd, closed: false };
      }
      i = bsEnd;
      continue;
    }
    i += 1;
  }
  return { end: len, closed: false };
}

function scanDoubleQuotedBodyAtDepth(text: string, bodyStart: number, qDepth: number): number {
  return scanDoubleQuotedBodyGeneral(text, bodyStart, qDepth).end;
}

/**
 * `pos`가 직렬화 깊이 `r`보다 얕은 외곽 계층(`r' < r`)의 닫는 큰따옴표(`"` 또는 `exactQuoteBackslashes(r')` + `"`)인지 O(1)로 확인한다(#424 R3).
 * - 동일 이상 깊이(`r' >= r`, 예: `d2` 리터럴 `""`인 `\\\"\\\"`)와 리터럴 백슬래시가 결합된 비정규 따옴표(`bs !== exactQuoteBackslashes(r')`)는 거부한다.
 */
function isOuterClosingQuoteLessThanDepth(text: string, pos: number, r: number): boolean {
  const len = text.length;
  if (pos >= len) return false;
  const ch = text.charCodeAt(pos);
  if (ch === 34 /* '"' */) {
    return r > 0 && isJsonClosingBoundaryAfterQuote(text, pos + 1);
  }
  if (ch !== 92 /* '\\' */) {
    return false;
  }
  let bsEnd = pos;
  while (bsEnd < len && text.charCodeAt(bsEnd) === 92 /* '\\' */) bsEnd += 1;
  if (bsEnd >= len || text.charCodeAt(bsEnd) !== 34 /* '"' */) {
    return false;
  }
  const bs = bsEnd - pos;
  const outerDepth = quoteDepthFromBackslashes(bs);
  return (
    outerDepth < r &&
    bs === exactQuoteBackslashes(outerDepth) &&
    isJsonClosingBoundaryAfterQuote(text, bsEnd + 1)
  );
}

/**
 * 직렬화 깊이 `r`의 JSON 객체 키 뒤 `:` 다음 위치(`valPos`)가 유효한 RFC 8259 JSON 값 시작 토큰인지 O(1)로 확인한다(#424 R3).
 */
function isValidJsonValueStartAtDepth(
  text: string,
  valPos: number,
  quoteBs: number,
): boolean {
  const len = text.length;
  if (valPos >= len) return true;
  const ch = text.charCodeAt(valPos);
  if (ch === 123 /* '{' */ || ch === 91 /* '[' */) {
    return true;
  }
  if (ch >= 48 && ch <= 57 /* '0'-'9' */) {
    return true;
  }
  if (ch === 45 /* '-' */) {
    return (
      valPos + 1 >= len ||
      (text.charCodeAt(valPos + 1) >= 48 && text.charCodeAt(valPos + 1) <= 57)
    );
  }
  if (ch === 92 /* '\\' */) {
    return hasExactBackslashesBeforeQuote(text, valPos, quoteBs);
  }
  for (const kw of ['true', 'false', 'null'] as const) {
    if (ch === kw.charCodeAt(0)) {
      for (let k = 1; k < kw.length; k += 1) {
        if (valPos + k >= len) return true;
        if (text.charCodeAt(valPos + k) !== kw.charCodeAt(k)) return false;
      }
      const afterKw = valPos + kw.length;
      return afterKw >= len || !isAsciiWordCode(text.charCodeAt(afterKw));
    }
  }
  return false;
}

/**
 * 쉼표(`,`) 직후 위치(`afterCommaPos`)에 직렬화 깊이 `r`의 후속 JSON 키(`exactQuoteBackslashes(r)` + `"` ... 닫는 따옴표 + `:` + 값 시작)가 이어지는지 단방향으로 검증한다(#424 R3).
 */
function hasFollowingJsonKeyAtDepth(text: string, afterCommaPos: number, r: number): boolean {
  const quoteBs = exactQuoteBackslashes(r);
  const keyStart = skipJsonStructWsAtDepth(text, afterCommaPos, r);
  if (!hasExactBackslashesBeforeQuote(text, keyStart, quoteBs)) {
    return false;
  }
  const keyBodyStart = keyStart + quoteBs + 1;
  const keyScan = scanDoubleQuotedBodyGeneral(text, keyBodyStart, r);
  if (!keyScan.closed) {
    return false;
  }
  const colonPos = skipJsonStructWsAtDepth(text, keyScan.end, r);
  if (colonPos >= text.length || text.charCodeAt(colonPos) !== 58 /* ':' */) {
    return false;
  }
  const valPos = skipJsonStructWsAtDepth(text, colonPos + 1, r);
  return isValidJsonValueStartAtDepth(text, valPos, quoteBs);
}

/**
 * `jsonDepth === 2` 포화 구간(`r >= 2`, 예: `\\\"`, `\\\\\\\"`)에서 따옴표 직후 위치(`posAfterQuote`)가
 * `d2` 문자열 내부 리터럴 `"`가 아닌 실제 `d3+` 외곽 JSON 구조 종결 경계인지 엄격히 판정한다(#424 R3).
 *
 * - `:` 단독, `,SYNTH`, `}SYNTH`, `]SYNTH`, 동일 깊이 `\\\"\\\"`(`d2` 리터럴 `""`), `\\t`, `\\n`은 모두 `false`를 반환해
 *   `d2` 작은따옴표 시크릿의 조기 종료 및 시작 오판(Fail-Open)을 차단한다.
 * - 다음 3가지 확실한 `d3+` 외곽 JSON 구조 종결만 `true`로 인정한다:
 *   (a) 선택적 공백 후 `}`/`]`(연쇄 포함) 뒤에 상위 깊이 `r' < r` 닫는 따옴표(`\"` 또는 `"`) 또는 `,` + 깊이 `r` JSON 키+`:`가 이어지는 경우
 *   (b) 선택적 공백 후 `,` 뒤에 깊이 `r` JSON 키(`exactQuoteBackslashes(r)` + `"`)와 닫는 따옴표 + `:`가 이어지는 경우
 *   (c) 선택적 수평 공백(`' '`, `'\t'`) 직후 바로 상위 깊이 `r' < r` 닫는 따옴표(`\"` 또는 `"`)가 이어지는 경우
 */
function isStrictSaturatedJsonClosingBoundary(
  text: string,
  posAfterQuote: number,
  r: number,
): boolean {
  const len = text.length;
  let hwsEnd = posAfterQuote;
  while (hwsEnd < len) {
    const c = text.charCodeAt(hwsEnd);
    if (c === 32 /* ' ' */ || c === 9 /* '\t' */) {
      hwsEnd += 1;
      continue;
    }
    break;
  }
  if (isOuterClosingQuoteLessThanDepth(text, hwsEnd, r)) {
    return true;
  }

  const j = skipJsonStructWsAtDepth(text, hwsEnd, r);
  if (j >= len) return false;
  const next = text.charCodeAt(j);

  if (next === 44 /* ',' */) {
    return hasFollowingJsonKeyAtDepth(text, j + 1, r);
  }

  if (next === 125 /* '}' */ || next === 93 /* ']' */) {
    let k = j + 1;
    while (k < len) {
      k = skipJsonStructWsAtDepth(text, k, r);
      if (
        k < len &&
        (text.charCodeAt(k) === 125 /* '}' */ || text.charCodeAt(k) === 93 /* ']' */)
      ) {
        k += 1;
        continue;
      }
      break;
    }
    if (isOuterClosingQuoteLessThanDepth(text, k, r)) {
      return true;
    }
    if (k < len && text.charCodeAt(k) === 44 /* ',' */) {
      return hasFollowingJsonKeyAtDepth(text, k + 1, r);
    }
  }

  return false;
}

/**
 * 위치 `pos`(`text[pos] === "'"`)가 작은따옴표 인용 값의 시작이 아닌 닫는 경계(구분자·개행·EOF 및 d1/d2/d3 외곽 JSON 닫는 따옴표/개행)인지 O(1)로 판정한다(#424).
 */
function isSingleQuoteClosingBoundary(text: string, pos: number, jsonDepth: JsonDepth): boolean {
  SINGLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
  if (SINGLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) return true;
  if (jsonDepth === 0) return false;
  let j = pos + 1;
  while (j < text.length) {
    const c = text.charCodeAt(j);
    if (c === 32 /* ' ' */ || c === 9 /* '\t' */) {
      j += 1;
      continue;
    }
    if (c === 92 /* '\\' */) {
      let tabBsEnd = j;
      while (tabBsEnd < text.length && text.charCodeAt(tabBsEnd) === 92) tabBsEnd += 1;
      const tabBs = tabBsEnd - j;
      if (tabBsEnd < text.length && text.charCodeAt(tabBsEnd) === 116 /* 't' */) {
        const tz = countFactorsOfTwo(tabBs);
        if (tz < jsonDepth && tabBs === 2 ** tz) {
          j = tabBsEnd + 1;
          continue;
        }
      }
    }
    break;
  }
  if (j >= text.length) return true;
  const ch = text.charCodeAt(j);
  if (
    ch === 34 /* '"' */ ||
    ch === 44 /* ',' */ ||
    ch === 59 /* ';' */ ||
    ch === 125 /* '}' */ ||
    ch === 93 /* ']' */ ||
    ch === 13 /* '\r' */ ||
    ch === 10 /* '\n' */
  ) {
    return true;
  }
  if (ch === 92 /* '\\' */) {
    let bsEnd = j;
    while (bsEnd < text.length && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
    const bs = bsEnd - j;
    if (bsEnd >= text.length) return true;
    const after = text.charCodeAt(bsEnd);
    if (after === 34 /* '"' */) {
      const r = quoteDepthFromBackslashes(bs);
      if (bs !== exactQuoteBackslashes(r)) return false;
      if (r < jsonDepth) {
        return isJsonClosingBoundaryAfterQuote(text, bsEnd + 1);
      }
      return jsonDepth === 2 && isStrictSaturatedJsonClosingBoundary(text, bsEnd + 1, r);
    }
    if (after === 110 /* 'n' */ || after === 114 /* 'r' */) {
      const tz = countFactorsOfTwo(bs);
      return tz < jsonDepth && bs === 2 ** tz;
    }
  }
  return false;
}

/**
 * 직렬화 깊이 `depth ∈ {1, 2}` (`unit = 1 << depth`) 및 다중 직렬화(d3+)에서 작은따옴표(`'...'`) 값을 단방향 O(k)으로 스캔한다(R8-M3 · #424).
 * - 내부 이스케이프 작은따옴표(`d=1`의 `\\'`, `d=2`의 `\\\\'`)와 리터럴 백슬래시 뒤 닫는 `'`(`d=1`의 `\\\\'`)를 정확히 구분한다.
 * - 미닫힘 값도 바깥 JSON 닫는 `"` / `\"` / `\\\"` 직전에서 안전하게 정지해 d1/d2/d3 연쇄 `JSON.parse` 무결성을 보장한다.
 */
function scanSingleQuotedBodyInJson(text: string, bodyStart: number, jsonDepth: 1 | 2): number {
  const len = text.length;
  const unit = 1 << jsonDepth; // 2 (d=1) or 4 (d=2)
  const doubleUnit = unit * 2; // 4 (d=1) or 8 (d=2)
  let i = bodyStart;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 13 /* '\r' */ || ch === 10 /* '\n' */) {
      return i;
    }
    if (ch === 39 /* '\'' */) {
      return i + 1;
    }
    if (ch === 34 /* '"' */) {
      // JSON 내부의 비이스케이프 '"'는 바깥 JSON 종료 따옴표
      return i;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd >= len) {
        return bsEnd;
      }
      const after = text.charCodeAt(bsEnd);
      if (after === 39 /* '\'' */) {
        if (bs % unit === 0) {
          if (bs % doubleUnit === 0) return bsEnd + 1; // 짝수 개 원본 '\' 뒤 닫는 '\''
          i = bsEnd + 1; // 홀수 개 원본 '\' 뒤 이스케이프된 내부 '\''
          continue;
        }
        if (bs % 2 === 1) {
          i = bsEnd + 1;
          continue;
        }
        return bsEnd + 1;
      }
      if (after === 34 /* '"' */) {
        if (bs % 2 === 0) return bsEnd;
        const r = quoteDepthFromBackslashes(bs);
        const outerQuoteBs = exactQuoteBackslashes(r);
        if (r < jsonDepth) {
          return bsEnd - outerQuoteBs;
        }
        if (
          jsonDepth === 2 &&
          bs === outerQuoteBs &&
          isStrictSaturatedJsonClosingBoundary(text, bsEnd + 1, r)
        ) {
          return bsEnd - outerQuoteBs;
        }
        i = bsEnd + 1;
        continue;
      }
      i = bsEnd;
      continue;
    }
    i += 1;
  }
  return len;
}

/**
 * `pos`에서 직렬화 깊이 `jsonDepth`에 따른 인용 값(`"`, `\"`, `\\\"`, `'`) 또는 JSON/컨테이너 닫는 경계를
 * 상호 배타적 1회 판정으로 스캔한다(R8-M3).
 * 인용 시작 문자가 아니면 `undefined`를, 시작했으나 유효하지 않은 경계(`":` 등)면 `null`을 반환한다.
 */
function scanQuotedValueAtDepth(
  text: string,
  pos: number,
  jsonDepth: JsonDepth,
): { kind: 'empty' | 'quoted'; end: number } | null | undefined {
  const len = text.length;
  if (pos >= len) return undefined;
  const ch = text.charCodeAt(pos);

  if (ch === 34 /* '"' */) {
    DOUBLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
    if (DOUBLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) {
      return { kind: 'empty', end: pos };
    }
    if (jsonDepth >= 1) {
      // JSON 문자열 내부의 비이스케이프 '"'가 닫는 경계(':', ',', '}', ']', 개행, EOF)면 보존하되,
      // 비경계 토큰 문자가 바로 이어지는 비-JSON 오판 문맥에서는 Fail-Closed로 depth=0 인용 값 스캔으로 폴백한다(#371 R4).
      let j = pos + 1;
      while (j < len && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) {
        j += 1;
      }
      if (j >= len) return null;
      const next = text.charCodeAt(j);
      if (
        next === 58 /* ':' */ ||
        next === 44 /* ',' */ ||
        next === 125 /* '}' */ ||
        next === 93 /* ']' */ ||
        next === 10 /* '\n' */ ||
        next === 13 /* '\r' */
      ) {
        return null;
      }
      return { kind: 'quoted', end: scanDoubleQuotedBodyAtDepth(text, pos + 1, 0) };
    }
    // `":` 같은 JSON 키 닫는 경계 거부
    let j = pos + 1;
    while (j < len) {
      const c = text.charCodeAt(j);
      if (c === 32 || c === 9 || c === 13 || c === 10) {
        j += 1;
        continue;
      }
      if (c === 58 /* ':' */) return null;
      break;
    }
    return { kind: 'quoted', end: scanDoubleQuotedBodyAtDepth(text, pos + 1, 0) };
  }

  if (ch === 92 /* '\\' */) {
    let bsEnd = pos;
    while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
    const bs = bsEnd - pos;
    if (bsEnd >= len || text.charCodeAt(bsEnd) !== 34 /* '"' */) {
      return undefined;
    }
    const qDepth = quoteDepthFromBackslashes(bs);
    if (qDepth >= 2 && bs === exactQuoteBackslashes(qDepth)) {
      // depth>=2 여는 큰따옴표 (`\\\"`, `\\\\\\\"`, ...) — 닫는 외곽 경계(`\"}"` 등)가 아닐 때 소비
      let j = bsEnd + 1;
      while (j < len && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) {
        j += 1;
      }
      if (j >= len) return { kind: 'empty', end: pos };
      const next = text.charCodeAt(j);
      if (next === 58 /* ':' */) return null;
      return { kind: 'quoted', end: scanDoubleQuotedBodyAtDepth(text, bsEnd + 1, qDepth) };
    }
    if (bs === 1) {
      if (jsonDepth === 2) {
        ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
        if (ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) {
          return { kind: 'empty', end: pos };
        }
        // L2 닫는 경계('"', ':', ',', '}', ']', 개행/이스케이프 개행, EOF)는 보존하고,
        // 비경계 일반 토큰 문자가 바로 이어지는 비-L2 오판 문맥만 Fail-Closed로 depth=1 인용 값 스캔으로 폴백한다(#371 R4).
        let j = bsEnd + 1;
        while (j < len && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) {
          j += 1;
        }
        if (j >= len) return null;
        const next = text.charCodeAt(j);
        if (
          next === 34 /* '"' */ ||
          next === 58 /* ':' */ ||
          next === 44 /* ',' */ ||
          next === 125 /* '}' */ ||
          next === 93 /* ']' */ ||
          next === 10 /* '\n' */ ||
          next === 13 /* '\r' */
        ) {
          return null;
        }
        if (next === 92 /* '\\' */) {
          if (j + 1 >= len) return null;
          const esc = text.charCodeAt(j + 1);
          if (esc === 110 /* 'n' */ || esc === 114 /* 'r' */ || esc === 116 /* 't' */) {
            return null;
          }
        }
        return { kind: 'quoted', end: scanDoubleQuotedBodyAtDepth(text, bsEnd + 1, 1) };
      }
      if (jsonDepth === 0) {
        ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
        if (ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) {
          return { kind: 'empty', end: pos };
        }
      }
      // `\":` 같은 이스케이프 JSON 키 닫는 경계 거부
      let j = bsEnd + 1;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c === 32 || c === 9 || c === 13 || c === 10) {
          j += 1;
          continue;
        }
        if (c === 58 /* ':' */) return null;
        break;
      }
      return { kind: 'quoted', end: scanDoubleQuotedBodyAtDepth(text, bsEnd + 1, 1) };
    }
    return null;
  }

  if (ch === 39 /* '\'' */) {
    const preQuoted = isSingleQuoteClosingBoundary(text, pos, jsonDepth);
    if (preQuoted) return { kind: 'empty', end: pos };
    if (jsonDepth === 0) {
      SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex = pos;
      if (SINGLE_QUOTE_VALUE_STEP_REGEX.exec(text)) {
        return { kind: 'quoted', end: SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex };
      }
      return null;
    }
    return { kind: 'quoted', end: scanSingleQuotedBodyInJson(text, pos + 1, jsonDepth) };
  }

  return undefined;
}

/**
 * `pos`에서 단일 인증 토큰(`[REDACTED]` / 깊이 인식 인용 값 / 비인용 토큰)을 스캔해 끝 인덱스를 반환한다.
 * 유효 토큰이 없으면 `-1`을 반환한다(닫는 JSON 따옴표 보존).
 */
function scanSingleAuthToken(text: string, pos: number, jsonDepth: JsonDepth): number {
  if (pos >= text.length) return -1;
  if (text.startsWith('[REDACTED]', pos)) {
    return pos + 10;
  }
  const quoted = scanQuotedValueAtDepth(text, pos, jsonDepth);
  if (quoted !== undefined) {
    return quoted && quoted.kind === 'quoted' ? quoted.end : -1;
  }
  AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX.lastIndex = pos;
  if (AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX.exec(text)) {
    return AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX.lastIndex;
  }
  return -1;
}

const CUSTOM_AUTH_PARAM_KEY_HINT_REGEX =
  /(?:api|key|secret|tok(?:en)?|pwd|pass|acct[_-]?pw|crtfc|auth|sig|jwt|code|pin|mac|cred|hash|salt|nonce|client|user|session|cookie)/i;
const VERIFIED_LOG_TAIL_ARG_STEP_REGEX =
  /(?:\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?|(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}|[A-Za-z0-9.-]+:\d{1,5}|\/[^\s,;'"}\]\)\r\n\\]+|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?|\d{2}:\d{2}:\d{2}|(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|[A-Za-z][A-Za-z0-9_.-]*=[^\s,;'"}\]\)\r\n\\]+)/y;

/**
 * 커스텀 스킴 첫 파라미터의 오른쪽 공백만 있는 `<lhs>= <rhs>` 형태에서
 * `<lhs>=`가 민감 파라미터 키가 아닌 실제 단일 `=` 패딩 Base64 토큰인지 검증한다(R7-M2·R8-M2·R9-M2).
 */
function isLikelyBase64PaddedSingleToken(lhs: string): boolean {
  if (lhs.length < 3 || (lhs.length + 1) % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/_-]+$/.test(lhs)) return false;
  if (CUSTOM_AUTH_PARAM_KEY_HINT_REGEX.test(lhs)) return false;
  if (isCanonicalRfc7617Base64(lhs)) return true;
  if (lhs.length < 7) return false;
  // 일반 식별자(소문자/snake/kebab·lowerCamelCase) 배제 후, 정규 Base64 디코드가 가시 ASCII(0x20..0x7e)인지 검증한다.
  if (/^[a-z][a-z0-9_-]*$/.test(lhs) || /^[a-z]+(?:[A-Z][a-z0-9]*){1,3}$/.test(lhs)) {
    return false;
  }
  const normalized = lhs.replace(/-/g, '+').replace(/_/g, '/');
  const decoded = Buffer.from(`${normalized}=`, 'base64');
  if (decoded.length === 0) return false;
  if (decoded.toString('base64') !== `${normalized}=`) return false;
  for (let i = 0; i < decoded.length; i += 1) {
    const b = decoded[i]!;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

/**
 * 소문자 로그 종결어(`from`/`for`/`at` 등) 뒤에 공백 + 독립 로그 꼬리 근거(IP·host:port·경로·시각·메서드·k=v)가
 * 실제로 이어지는지 확인한다(R9-M2: 단독 종결어는 fail-closed 마스킹).
 */
function hasVerifiedLogTailAfterWord(text: string, wordEnd: number, jsonDepth: JsonDepth): boolean {
  const nextStart = skipHws(text, wordEnd, jsonDepth);
  if (nextStart === wordEnd || nextStart >= text.length) return false;
  VERIFIED_LOG_TAIL_ARG_STEP_REGEX.lastIndex = nextStart;
  return VERIFIED_LOG_TAIL_ARG_STEP_REGEX.exec(text) !== null;
}

/**
 * 파라미터 값 파싱이 실패한 위치 `pos`에서 같은 줄·JSON 문자열 경계를 넘지 않고
 * 다음 파라미터 구분자(`,` 또는 `;`)로 단방향 O(k) 전진한다(R8-M1).
 */
function findNextParamSepOnLine(text: string, pos: number, jsonDepth: JsonDepth): number {
  let i = pos;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 44 /* ',' */ || ch === 59 /* ';' */) {
      return i;
    }
    if (ch === 13 /* '\r' */ || ch === 10 /* '\n' */ || ch === 34 /* '"' */) {
      return -1;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd < len) {
        const after = text.charCodeAt(bsEnd);
        if (after === 34 /* '"' */) {
          if (jsonDepth === 2 && (bs % 4 === 1 || bs % 2 === 0)) return -1;
          if (jsonDepth === 1 && bs % 2 === 0) return -1;
        } else if (after === 114 /* 'r' */ || after === 110 /* 'n' */) {
          if (jsonDepth === 2 && bs % 4 === 2) return -1;
          if (jsonDepth !== 2 && bs % 2 === 1) return -1;
        }
      }
      i = bsEnd;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * `pos`(이미 `skipHws` 완료, 첫 문자가 수평 공백이 아님이 보장됨)에서 파라미터 값을
 * 상호 배타적 1회 판정으로 스캔한다(실패 경로 역추적 0건, R7-M1·R8-M3).
 */
function scanAuthParamValue(
  text: string,
  pos: number,
  jsonDepth: JsonDepth = 0,
): { kind: 'empty' | 'quoted' | 'unquoted'; end: number } | null {
  const len = text.length;
  if (pos >= len) {
    return { kind: 'empty', end: pos };
  }
  const ch = text.charCodeAt(pos);
  if (ch === 44 /* ',' */ || ch === 59 /* ';' */ || ch === 13 /* '\r' */ || ch === 10 /* '\n' */) {
    return { kind: 'empty', end: pos };
  }
  if (ch === 92 /* '\\' */) {
    let bsEnd = pos;
    while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
    const bs = bsEnd - pos;
    if (bsEnd < len) {
      const after = text.charCodeAt(bsEnd);
      if (after === 114 /* 'r' */ || after === 110 /* 'n' */) {
        if (jsonDepth === 2 && bs === 2 && countPrecedingBackslashes(text, pos) % 4 === 0) {
          return { kind: 'empty', end: pos };
        }
        if (jsonDepth !== 2 && bs === 1 && countPrecedingBackslashes(text, pos) % 2 === 0) {
          return { kind: 'empty', end: pos };
        }
      }
      if (after === 34 /* '"' */) {
        const quoted = scanQuotedValueAtDepth(text, pos, jsonDepth);
        return quoted ?? null;
      }
    }
    return null;
  }
  if (ch === 34 /* '"' */ || ch === 39 /* '\'' */) {
    const quoted = scanQuotedValueAtDepth(text, pos, jsonDepth);
    return quoted ?? null;
  }

  UNQUOTED_AUTH_PARAM_BASE_STEP_REGEX.lastIndex = pos;
  if (!UNQUOTED_AUTH_PARAM_BASE_STEP_REGEX.exec(text)) {
    return null;
  }
  let end = UNQUOTED_AUTH_PARAM_BASE_STEP_REGEX.lastIndex;
  // AWS SignedHeaders=host;x-custom.header;x-amz-date 같은 내부 ';' 세그먼트는 소비하되 ';nextKey=' 앞에서 정확히 정지한다.
  while (end < len && text.charCodeAt(end) === 59 /* ';' */) {
    SEMI_IDENT_STEP_REGEX.lastIndex = end + 1;
    if (!SEMI_IDENT_STEP_REGEX.exec(text)) break;
    const segEnd = SEMI_IDENT_STEP_REGEX.lastIndex;
    const afterWs = skipHws(text, segEnd, jsonDepth);
    if (afterWs < len && text.charCodeAt(afterWs) === 61 /* '=' */) {
      break;
    }
    end = segEnd;
  }
  return { kind: 'unquoted', end };
}

/**
 * RFC 9110 §11.2 BWS 인증 파라미터 목록을 단방향 O(N) 스티키 루프로 스캔한다(R7-M1·R7-M2·R8-M1·R8-M2·R8-M3).
 * - 실패 경로에서도 공백을 되돌아가 재탐색하지 않으며, 같은 줄에 후속 구분자(`,`/`;`)가 있으면
 *   해당 파라미터를 불량 항목으로 소비하고 다음 파라미터 스캔을 이어간다(R8-M1).
 */
function scanBwsAuthParamList(
  text: string,
  start: number,
  options?: {
    firstKeyAllowSet?: ReadonlySet<string>;
    disambiguateCustomRightBws?: boolean;
    jsonDepth?: JsonDepth;
  },
): ScanAuthParamListResult {
  const jsonDepth: JsonDepth = options?.jsonDepth ?? 0;

  PARAM_KEY_STEP_REGEX.lastIndex = start;
  const firstKeyMatch = PARAM_KEY_STEP_REGEX.exec(text);
  if (!firstKeyMatch) {
    return { ok: false, furthestPos: start, firstKey: '' };
  }
  const firstKey = firstKeyMatch[0];
  const firstKeyEnd = PARAM_KEY_STEP_REGEX.lastIndex;
  if (options?.firstKeyAllowSet && !options.firstKeyAllowSet.has(firstKey.toLowerCase())) {
    return { ok: false, furthestPos: firstKeyEnd, firstKey };
  }

  const eqPos = skipHws(text, firstKeyEnd, jsonDepth);
  if (eqPos >= text.length || text.charCodeAt(eqPos) !== 61 /* '=' */) {
    return { ok: false, furthestPos: eqPos, firstKey };
  }

  const hasLeftBws = eqPos > firstKeyEnd;
  const valStart = skipHws(text, eqPos + 1, jsonDepth);
  const hasRightBws = valStart > eqPos + 1;

  // 커스텀 스킴에서 `YWJjZA== method=GET` / `YWJjZA== from 10.0.0.1, retry=3` 같은 이중 `==` Base64 단일 토큰을 보존한다.
  if (
    options?.disambiguateCustomRightBws &&
    !hasLeftBws &&
    !hasRightBws &&
    valStart < text.length &&
    text.charCodeAt(valStart) === 61 /* '=' */ &&
    (firstKey.length + 2) % 4 === 0
  ) {
    const afterDoubleEq = valStart + 1;
    if (
      afterDoubleEq >= text.length ||
      text.charCodeAt(afterDoubleEq) === 32 ||
      text.charCodeAt(afterDoubleEq) === 9
    ) {
      return { ok: false, furthestPos: afterDoubleEq, firstKey };
    }
  }

  const firstVal = scanAuthParamValue(text, valStart, jsonDepth);
  let end: number;
  if (!firstVal) {
    // R8-M1: 첫 파라미터 값 파싱 실패 시 같은 줄 다음 구분자(`,`/`;`)로 단방향 복구해 후속 자격증명 누락을 차단한다.
    const recoverSep = findNextParamSepOnLine(text, valStart, jsonDepth);
    if (recoverSep < 0) {
      return { ok: false, furthestPos: valStart, firstKey };
    }
    end = recoverSep;
  } else {
    // R7-M2·R8-M2: 커스텀 스킴 첫 파라미터의 오른쪽 공백만 있는 `<lhs>= <rhs>` 형태는 fail-closed 마스킹을 기본으로 하고,
    // 검증된 비민감 로그 꼬리(`status=401` 등 `k=v` 메타데이터 또는 검증된 Base64 단일 '=' 토큰 뒤 소문자 로그 종결어 `from` 등)만 보존한다.
    if (options?.disambiguateCustomRightBws && !hasLeftBws && hasRightBws && firstVal.kind === 'unquoted') {
      const rawVal = text.slice(valStart, firstVal.end);
      const eqIdx = rawVal.indexOf('=');
      if (eqIdx > 0 && eqIdx < rawVal.length - 1) {
        const rhsKey = rawVal.slice(0, eqIdx).toLowerCase();
        if (NON_AUTH_LOG_METADATA_KEY_SET.has(rhsKey) || isSensitiveFieldName(rhsKey)) {
          return { ok: false, furthestPos: valStart, firstKey };
        }
      } else if (
        isLikelyBase64PaddedSingleToken(firstKey) &&
        rawVal === rawVal.toLowerCase() &&
        MULTI_TOKEN_LOG_TERMINATORS.has(rawVal) &&
        hasVerifiedLogTailAfterWord(text, firstVal.end, jsonDepth)
      ) {
        return { ok: false, furthestPos: valStart, firstKey };
      }
    }
    end = firstVal.end;
  }

  const params: ScannedAuthParam[] = [
    { sep: '', raw: text.slice(start, end), key: firstKey },
  ];

  while (end < text.length) {
    const nextKeyStart = skipParamListSeparator(text, end, jsonDepth);
    if (nextKeyStart < 0) break;

    PARAM_KEY_STEP_REGEX.lastIndex = nextKeyStart;
    const nextKeyMatch = PARAM_KEY_STEP_REGEX.exec(text);
    if (!nextKeyMatch) break;
    const nextKey = nextKeyMatch[0];
    const nextKeyEnd = PARAM_KEY_STEP_REGEX.lastIndex;

    const nextEqPos = skipHws(text, nextKeyEnd, jsonDepth);
    if (nextEqPos >= text.length || text.charCodeAt(nextEqPos) !== 61 /* '=' */) {
      break;
    }

    const nextValStart = skipHws(text, nextEqPos + 1, jsonDepth);
    const nextVal = scanAuthParamValue(text, nextValStart, jsonDepth);
    if (!nextVal) {
      // R8-M1: 중간 파라미터 값 파싱 실패 시에도 같은 줄 다음 구분자로 단방향 복구한다.
      const recoverSep = findNextParamSepOnLine(text, nextValStart, jsonDepth);
      if (recoverSep < 0) break;
      params.push({
        sep: text.slice(end, nextKeyStart),
        raw: text.slice(nextKeyStart, recoverSep),
        key: nextKey,
      });
      end = recoverSep;
      continue;
    }

    params.push({
      sep: text.slice(end, nextKeyStart),
      raw: text.slice(nextKeyStart, nextVal.end),
      key: nextKey,
    });
    end = nextVal.end;
  }

  return { ok: true, end, params };
}

/**
 * 스캔된 인증 파라미터 목록(`Digest`/`OAuth`/`AWS4`/커스텀) 전체를 개별 분류해
 * 비-인증 로그 메타데이터 키(`status=401` 등)만 보존하고 그 앞·뒤의 모든 인증·미등록 파라미터는
 * 빠짐없이 `[REDACTED]`로 치환·축약한다(R5-M5·R6-M3·R7-M1).
 * 명시적 `Authorization`/`Proxy-Authorization` 헤더에서는 `alwaysRedactFirst=true`로 첫 파라미터(`index===0`)를
 * 키 이름(`code`/`host`/`path` 등)과 무관하게 무조건 마스킹한다.
 */
function redactScannedAuthParamList(
  params: readonly ScannedAuthParam[],
  prefix: string,
  alwaysRedactFirst = false,
): string {
  if (params.length === 0) return `${prefix}[REDACTED]`;

  const parts: string[] = [];
  let lastWasRedacted = false;

  const first = params[0]!;
  const firstKey = first.key.toLowerCase();
  if (!alwaysRedactFirst && NON_AUTH_LOG_METADATA_KEY_SET.has(firstKey)) {
    parts.push(`${prefix}[REDACTED], ${first.raw}`);
    lastWasRedacted = false;
  } else {
    parts.push(`${prefix}[REDACTED]`);
    lastWasRedacted = true;
  }

  for (let i = 1; i < params.length; i += 1) {
    const item = params[i]!;
    const key = item.key.toLowerCase();
    if (NON_AUTH_LOG_METADATA_KEY_SET.has(key)) {
      parts.push(`${item.sep}${item.raw}`);
      lastWasRedacted = false;
    } else if (!lastWasRedacted) {
      parts.push(`${item.sep}[REDACTED]`);
      lastWasRedacted = true;
    }
  }

  return parts.join('');
}

/**
 * 5a/5d) `Authorization` / `Proxy-Authorization` 헤더의 파라미터 목록 스킴(5a) 또는 커스텀 스킴(5d)을
 * 깊이 인식 단방향 선형 스캐너로 마스킹한다(R7-M1·R7-M2·R8-M1·R8-M2·R8-M3).
 */
function replaceAuthHeaderKvLinear(text: string, mode: 'param' | 'custom'): string {
  AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex = cursor;
    const m = AUTH_HEADER_KEY_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const key = m[1]!;
    const keyEnd = AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);

    const sepPos = skipHws(text, keyEnd, jsonDepth);
    if (sepPos >= text.length) {
      cursor = sepPos;
      continue;
    }
    const sepCh = text.charCodeAt(sepPos);
    if (sepCh !== 58 /* ':' */ && sepCh !== 61 /* '=' */) {
      cursor = keyEnd;
      continue;
    }

    const schemeStart = skipHws(text, sepPos + 1, jsonDepth);
    let paramStart = -1;

    if (mode === 'param') {
      // 1) 중복 스킴 오설정(예: Bearer Digest ..., Digest Digest ...) 우선 시도
      KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
      if (KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.exec(text)) {
        const s1End = KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.lastIndex;
        const s2Start = skipHws(text, s1End, jsonDepth);
        if (s2Start > s1End) {
          PARAM_LIST_AUTH_SCHEME_STEP_REGEX.lastIndex = s2Start;
          if (PARAM_LIST_AUTH_SCHEME_STEP_REGEX.exec(text)) {
            const s2End = PARAM_LIST_AUTH_SCHEME_STEP_REGEX.lastIndex;
            const pStart = skipHws(text, s2End, jsonDepth);
            if (pStart > s2End) {
              paramStart = pStart;
            }
          }
        }
      }
      // 2) 단일 파라미터 목록 스킴 시도
      if (paramStart < 0) {
        PARAM_LIST_AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
        if (PARAM_LIST_AUTH_SCHEME_STEP_REGEX.exec(text)) {
          const s1End = PARAM_LIST_AUTH_SCHEME_STEP_REGEX.lastIndex;
          const pStart = skipHws(text, s1End, jsonDepth);
          if (pStart > s1End) {
            paramStart = pStart;
          }
        }
      }
    } else {
      AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
      if (AUTH_SCHEME_STEP_REGEX.exec(text)) {
        const s1End = AUTH_SCHEME_STEP_REGEX.lastIndex;
        const pStart = skipHws(text, s1End, jsonDepth);
        if (pStart > s1End) {
          paramStart = pStart;
        }
      }
    }

    if (paramStart < 0) {
      cursor = keyEnd;
      continue;
    }

    const scanned = scanBwsAuthParamList(text, paramStart, {
      disambiguateCustomRightBws: mode === 'custom',
      jsonDepth,
    });
    if (scanned.ok) {
      out += text.slice(lastWritten, matchStart);
      out += redactScannedAuthParamList(scanned.params, `${key}=`, true);
      lastWritten = scanned.end;
      cursor = scanned.end;
      continue;
    }

    const tokEnd = scanSingleAuthToken(text, paramStart, jsonDepth);
    if (tokEnd > paramStart) {
      out += text.slice(lastWritten, matchStart);
      out += `${key}=[REDACTED]`;
      lastWritten = tokEnd;
      cursor = tokEnd;
      continue;
    }

    cursor = paramStart;
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

/**
 * 5c) `Authorization` / `Proxy-Authorization` 헤더의 단일 토큰 스킴(Bearer/Basic/Token/DPoP/Negotiate/NTLM/JWT+DPoP/Bot)을
 * 직렬화 깊이(0/1/2) 인식 단방향 선형 스캐너로 마스킹한다(R8-M3).
 */
function replaceAuthHeaderSingleKvLinear(text: string): string {
  AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex = cursor;
    const m = AUTH_HEADER_KEY_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const key = m[1]!;
    const keyEnd = AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);

    const sepPos = skipHws(text, keyEnd, jsonDepth);
    if (sepPos >= text.length) {
      cursor = sepPos;
      continue;
    }
    const sepCh = text.charCodeAt(sepPos);
    if (sepCh !== 58 /* ':' */ && sepCh !== 61 /* '=' */) {
      cursor = keyEnd;
      continue;
    }

    const schemeStart = skipHws(text, sepPos + 1, jsonDepth);
    let tokStart = -1;

    KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
    if (KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.exec(text)) {
      const s1End = KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.lastIndex;
      const s2Start = skipHws(text, s1End, jsonDepth);
      if (s2Start > s1End) {
        SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX.lastIndex = s2Start;
        if (SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX.exec(text)) {
          const s2End = SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX.lastIndex;
          const pStart = skipHws(text, s2End, jsonDepth);
          if (pStart > s2End) {
            tokStart = pStart;
          }
        }
      }
    }
    if (tokStart < 0) {
      SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
      if (SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX.exec(text)) {
        const s1End = SINGLE_TOKEN_AUTH_SCHEME_STEP_REGEX.lastIndex;
        const pStart = skipHws(text, s1End, jsonDepth);
        if (pStart > s1End) {
          tokStart = pStart;
        }
      }
    }

    if (tokStart < 0) {
      cursor = keyEnd;
      continue;
    }

    const tokEnd = scanSingleAuthToken(text, tokStart, jsonDepth);
    if (tokEnd > tokStart) {
      out += text.slice(lastWritten, matchStart);
      out += `${key}=[REDACTED]`;
      lastWritten = tokEnd;
      cursor = tokEnd;
      continue;
    }

    cursor = tokStart;
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

/**
 * Bearer 직후 공백(수평 공백, 깊이별 이스케이프 탭, HTTP obs-fold `\r?\n[ \t]+`)을 단방향으로 건너뛴다.
 */
function skipBearerWs(text: string, pos: number, jsonDepth: JsonDepth): number {
  let i = skipHws(text, pos, jsonDepth);
  if (i > pos) return i;
  const len = text.length;
  let nlEnd = pos;
  if (nlEnd < len && text.charCodeAt(nlEnd) === 13 /* '\r' */) nlEnd += 1;
  if (nlEnd < len && text.charCodeAt(nlEnd) === 10 /* '\n' */) {
    nlEnd += 1;
    let foldEnd = nlEnd;
    while (foldEnd < len && (text.charCodeAt(foldEnd) === 32 || text.charCodeAt(foldEnd) === 9)) {
      foldEnd += 1;
    }
    if (foldEnd > nlEnd) {
      i = skipHws(text, foldEnd, jsonDepth);
      return i;
    }
  }
  return pos;
}

/**
 * 6a) 자유 텍스트 내 `Bearer` 토큰(중복 스킴·obs-fold·직렬화 깊이 0/1/2 인용/미닫힘/탭 포함)을
 * 단방향 선형 스캐너로 마스킹한다(R8-M3).
 */
function replaceFreeTextBearerLinear(text: string): string {
  FREE_TEXT_BEARER_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    FREE_TEXT_BEARER_ANCHOR_REGEX.lastIndex = cursor;
    const m = FREE_TEXT_BEARER_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const afterScheme = FREE_TEXT_BEARER_ANCHOR_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);

    let tokStart = skipBearerWs(text, afterScheme, jsonDepth);
    if (tokStart === afterScheme) {
      cursor = afterScheme;
      continue;
    }

    // 중복 스킴 `Bearer Bearer` (최대 2회 추가) 소비
    for (let rep = 0; rep < 2; rep += 1) {
      FREE_TEXT_BEARER_REPEAT_STEP_REGEX.lastIndex = tokStart;
      if (!FREE_TEXT_BEARER_REPEAT_STEP_REGEX.exec(text)) break;
      const repEnd = FREE_TEXT_BEARER_REPEAT_STEP_REGEX.lastIndex;
      const nextStart = skipBearerWs(text, repEnd, jsonDepth);
      if (nextStart === repEnd) break;
      tokStart = nextStart;
    }

    let tokEnd = -1;
    const quoted = scanQuotedValueAtDepth(text, tokStart, jsonDepth);
    if (quoted !== undefined) {
      tokEnd = quoted && quoted.kind === 'quoted' ? quoted.end : -1;
    } else {
      FREE_TEXT_BEARER_UNQUOTED_STEP_REGEX.lastIndex = tokStart;
      if (FREE_TEXT_BEARER_UNQUOTED_STEP_REGEX.exec(text)) {
        tokEnd = FREE_TEXT_BEARER_UNQUOTED_STEP_REGEX.lastIndex;
      }
    }

    if (tokEnd > tokStart) {
      out += text.slice(lastWritten, matchStart);
      out += 'Bearer [REDACTED]';
      lastWritten = tokEnd;
      cursor = tokEnd;
      continue;
    }

    cursor = tokStart;
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

/**
 * 6b) 자유 텍스트 내 `Basic` 자격증명(중복 스킴·직렬화 깊이 0/1/2 인용/탭 포함)을
 * 단방향 선형 스캐너로 판별·마스킹한다(R8-M3).
 */
function replaceFreeTextBasicLinear(text: string): string {
  FREE_TEXT_BASIC_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    FREE_TEXT_BASIC_ANCHOR_REGEX.lastIndex = cursor;
    const m = FREE_TEXT_BASIC_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const afterScheme = FREE_TEXT_BASIC_ANCHOR_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);

    let tokStart = skipHws(text, afterScheme, jsonDepth);
    if (tokStart === afterScheme) {
      cursor = afterScheme;
      continue;
    }

    for (let rep = 0; rep < 2; rep += 1) {
      FREE_TEXT_BASIC_REPEAT_STEP_REGEX.lastIndex = tokStart;
      if (!FREE_TEXT_BASIC_REPEAT_STEP_REGEX.exec(text)) break;
      const repEnd = FREE_TEXT_BASIC_REPEAT_STEP_REGEX.lastIndex;
      const nextStart = skipHws(text, repEnd, jsonDepth);
      if (nextStart === repEnd) break;
      tokStart = nextStart;
    }

    const quoted = scanQuotedValueAtDepth(text, tokStart, jsonDepth);
    if (quoted !== undefined) {
      if (quoted && quoted.kind === 'quoted') {
        const rawTok = text.slice(tokStart, quoted.end);
        let inner = rawTok;
        if (rawTok.startsWith('\\\\\\"') && rawTok.endsWith('\\\\\\"') && rawTok.length >= 8) {
          inner = rawTok.slice(4, -4);
        } else if (rawTok.startsWith('\\"') && rawTok.endsWith('\\"') && rawTok.length >= 4) {
          inner = rawTok.slice(2, -2);
        } else if (
          ((rawTok.startsWith('"') && rawTok.endsWith('"')) ||
            (rawTok.startsWith("'") && rawTok.endsWith("'"))) &&
          rawTok.length >= 2
        ) {
          inner = rawTok.slice(1, -1);
        }
        if (isLikelyBasicCredential(inner)) {
          out += text.slice(lastWritten, matchStart);
          out += 'Basic [REDACTED]';
          lastWritten = quoted.end;
          cursor = quoted.end;
          continue;
        }
        cursor = quoted.end;
        continue;
      }
      cursor = tokStart;
      continue;
    }

    AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX.lastIndex = tokStart;
    if (!AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX.exec(text)) {
      cursor = tokStart;
      continue;
    }
    const tokEnd = AUTH_SINGLE_TOKEN_UNQUOTED_STEP_REGEX.lastIndex;
    const rawToken = text.slice(tokStart, tokEnd);

    let replacement: string | null = null;
    if (!rawToken.includes(':')) {
      const [candidate, suffix] = splitTrailingChars(rawToken, '.?!');
      if (isLikelyBasicCredential(candidate)) {
        replacement = `Basic [REDACTED]${suffix}`;
      }
    } else if (rawToken.endsWith(':') && rawToken.indexOf(':') === rawToken.length - 1) {
      const withoutColon = rawToken.slice(0, -1);
      if (isLikelyBasicCredential(withoutColon)) {
        replacement = 'Basic [REDACTED]:';
      } else if (isLikelyBasicCredential(rawToken)) {
        replacement = 'Basic [REDACTED]';
      }
    } else if (isLikelyBasicCredential(rawToken)) {
      replacement = 'Basic [REDACTED]';
    }

    if (replacement !== null) {
      out += text.slice(lastWritten, matchStart);
      out += replacement;
      lastWritten = tokEnd;
    }
    cursor = tokEnd;
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

/**
 * 자유 텍스트 내 `Digest` / `OAuth` / `AWS4-HMAC-SHA256` 파라미터 목록을
 * 단일 선형 순회(앵커 + 깊이 인식 단방향 스캐너, 스캔 끝 위치로 커서 전진)로 마스킹한다(R7-M1·R8-M1·R8-M3).
 */
function replaceFreeTextParamSchemeLinear(
  text: string,
  anchorRegex: RegExp,
  schemeKeywordLower: string,
  prefix: string,
  firstKeyAllowSet: ReadonlySet<string> | undefined,
  shouldRedact: (params: readonly ScannedAuthParam[], matchStart: number) => boolean,
): string {
  anchorRegex.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    anchorRegex.lastIndex = cursor;
    const m = anchorRegex.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const afterScheme = anchorRegex.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);
    const paramStart = skipHws(text, afterScheme, jsonDepth);
    if (paramStart === afterScheme) {
      cursor = afterScheme;
      continue;
    }

    const scanned = scanBwsAuthParamList(text, paramStart, { firstKeyAllowSet, jsonDepth });
    if (!scanned.ok) {
      // 첫 키 자체가 동일 스킴 키워드(`OAuth OAuth oauth_token=...`)인 경우만 paramStart부터 재탐색하고,
      // 그 외 실패 경로는 공백·'=' 구간을 건너뛰어 O(N)을 보장한다.
      cursor =
        scanned.firstKey.toLowerCase() === schemeKeywordLower
          ? paramStart
          : Math.max(paramStart, scanned.furthestPos);
      continue;
    }

    if (shouldRedact(scanned.params, matchStart)) {
      out += text.slice(lastWritten, matchStart);
      out += redactScannedAuthParamList(scanned.params, prefix);
      lastWritten = scanned.end;
      cursor = scanned.end;
      continue;
    }

    // 미마스킹 파라미터 목록은 끝 위치로 바로 전진하되, 마지막 비인용 값이 스킴 키워드로 끝나는 특수 케이스만 1회 재진입 허용
    const lastParam = scanned.params[scanned.params.length - 1];
    const kwLen = schemeKeywordLower.length;
    if (
      lastParam &&
      scanned.end - kwLen > paramStart &&
      text.slice(scanned.end - kwLen, scanned.end).toLowerCase() === schemeKeywordLower
    ) {
      cursor = scanned.end - kwLen;
    } else {
      cursor = scanned.end;
    }
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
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

function isAsciiWordCode(ch: number): boolean {
  return (
    (ch >= 48 && ch <= 57) /* '0'-'9' */ ||
    (ch >= 65 && ch <= 90) /* 'A'-'Z' */ ||
    (ch >= 97 && ch <= 122) /* 'a'-'z' */ ||
    ch === 95 /* '_' */
  );
}

/**
 * 민감 필드 앵커 시작점 `matchStart`가 단어 경계 또는 JSON/로그 이스케이프 개행·탭(`\n`, `\r`, `\t`, `\\n`, `\\\\n` 등) 직후인지 O(1)로 판정한다(#404).
 */
function isSensitiveFieldStartBoundary(
  text: string,
  matchStart: number,
  jsonDepth: JsonDepth,
): boolean {
  if (matchStart <= 0) return true;
  const prev = text.charCodeAt(matchStart - 1);
  if (!isAsciiWordCode(prev)) return true;
  if (prev !== 110 /* 'n' */ && prev !== 114 /* 'r' */ && prev !== 116 /* 't' */) {
    return false;
  }
  const bs = countPrecedingBackslashes(text, matchStart - 1);
  if (bs <= 0) return false;
  if (jsonDepth <= 1) {
    return bs % 2 === 1;
  }
  const tz = countFactorsOfTwo(bs);
  return tz < jsonDepth || bs === 2 ** tz;
}

/**
 * 민감 키-값 주변의 수평 공백(`' '`, `'\t'`) 및 직렬화 깊이별 이스케이프 탭(`\t`, `\\t`, `\\\\t` 등)을 단방향으로 건너뛴다(#404).
 */
function skipSensitiveKvHws(text: string, pos: number, jsonDepth: JsonDepth): number {
  const len = text.length;
  let i = pos;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */) {
      i += 1;
      continue;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd < len && text.charCodeAt(bsEnd) === 116 /* 't' */) {
        const leadingOk =
          i > pos ||
          (jsonDepth <= 1
            ? countPrecedingBackslashes(text, i) % 2 === 0
            : countPrecedingBackslashes(text, i) % 4 === 0);
        if (leadingOk) {
          if (jsonDepth <= 1 && bs === 1) {
            i = bsEnd + 1;
            continue;
          }
          if (jsonDepth >= 2) {
            const tz = countFactorsOfTwo(bs);
            if (bs === 2 ** tz) {
              i = bsEnd + 1;
              continue;
            }
          }
        }
      }
    }
    break;
  }
  return i;
}

/**
 * 직렬화 깊이 `qDepth >= 0`의 JSON 구조 공백(`' '`, `'\t'`, `\r`, `\n`, 이스케이프 `\n`·`\r`·`\t`)을 단방향으로 건너뛴다(#404).
 */
function skipJsonStructWsAtDepth(text: string, pos: number, qDepth: number): number {
  const len = text.length;
  let i = pos;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (
      ch === 32 /* ' ' */ ||
      ch === 9 /* '\t' */ ||
      ch === 13 /* '\r' */ ||
      ch === 10 /* '\n' */
    ) {
      i += 1;
      continue;
    }
    if (qDepth >= 1 && ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd < len) {
        const after = text.charCodeAt(bsEnd);
        if (after === 110 /* 'n' */ || after === 114 /* 'r' */ || after === 116 /* 't' */) {
          const tz = countFactorsOfTwo(bs);
          if (tz < qDepth && bs === 2 ** tz) {
            i = bsEnd + 1;
            continue;
          }
        }
      }
    }
    break;
  }
  return i;
}

function hasExactBackslashesBeforeQuote(text: string, pos: number, expectedBs: number): boolean {
  if (pos + expectedBs >= text.length) return false;
  for (let k = 0; k < expectedBs; k += 1) {
    if (text.charCodeAt(pos + k) !== 92 /* '\\' */) return false;
  }
  return text.charCodeAt(pos + expectedBs) === 34 /* '"' */;
}

function isJsonClosingBoundaryAfterQuote(text: string, afterQuotePos: number): boolean {
  const len = text.length;
  let j = afterQuotePos;
  while (j < len) {
    const c = text.charCodeAt(j);
    if (c === 32 /* ' ' */ || c === 9 /* '\t' */) {
      j += 1;
      continue;
    }
    break;
  }
  if (j >= len) return true;
  const next = text.charCodeAt(j);
  if (
    next === 44 /* ',' */ ||
    next === 125 /* '}' */ ||
    next === 93 /* ']' */ ||
    next === 58 /* ':' */ ||
    next === 34 /* '"' */ ||
    next === 13 /* '\r' */ ||
    next === 10 /* '\n' */
  ) {
    return true;
  }
  if (next === 92 /* '\\' */) {
    let bsEnd = j;
    while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
    if (bsEnd >= len) return true;
    const esc = text.charCodeAt(bsEnd);
    return (
      esc === 34 /* '"' */ ||
      esc === 110 /* 'n' */ ||
      esc === 114 /* 'r' */ ||
      esc === 116 /* 't' */ ||
      esc === 13 /* '\r' */ ||
      esc === 10 /* '\n' */
    );
  }
  return false;
}

function isJsonKeyIdentCode(ch: number): boolean {
  return (
    isAsciiWordCode(ch) ||
    ch === 45 /* '-' */ ||
    ch === 46 /* '.' */
  );
}

/**
 * 4) 모든 직렬화 깊이(`qDepth >= 0`: `"key"`, `\"key\"`, `\\\"key\\\"`, ...)의 JSON 문자열·미닫힘 문자열·숫자 원시값 및
 * 단일 따옴표(`'key': '...'`) 민감 키-값(접미 민감 키 `"acct_password"` 등 포함)을 단방향 O(N) 선형 스캔으로 마스킹한다(#404 · #417).
 * - 정규식에 선행 와일드카드 접두어를 두지 않고, 닫는 따옴표+`:`가 확인된 매칭에서만 역방향으로 식별자 구간을 최대 1회 순회해
 *   정규식 백트래킹 위험 0건 및 엄격한 O(N) 시간을 보장한다.
 */
function replaceJsonSensitiveKvLinear(text: string): string {
  SENSITIVE_FIELD_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    SENSITIVE_FIELD_ANCHOR_REGEX.lastIndex = cursor;
    const m = SENSITIVE_FIELD_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const matchedSuffix = m[0]!;
    const keyNameEnd = SENSITIVE_FIELD_ANCHOR_REGEX.lastIndex;
    if (keyNameEnd >= text.length) break;

    const nextAfterName = text.charCodeAt(keyNameEnd);
    if (nextAfterName !== 34 /* '"' */ && nextAfterName !== 92 /* '\\' */ && nextAfterName !== 39 /* '\'' */) {
      cursor = keyNameEnd;
      continue;
    }

    if (nextAfterName === 34 /* '"' */ || nextAfterName === 92 /* '\\' */) {
      let idStart = matchStart;
      while (idStart > lastWritten && isJsonKeyIdentCode(text.charCodeAt(idStart - 1))) {
        idStart -= 1;
      }
      if (idStart <= lastWritten || text.charCodeAt(idStart - 1) !== 34 /* '"' */) {
        cursor = keyNameEnd;
        continue;
      }
      const quotePos = idStart - 1;
      const key = idStart === matchStart ? matchedSuffix : text.slice(idStart, keyNameEnd);
      if (idStart < matchStart && !isSensitiveFieldName(key)) {
        cursor = keyNameEnd;
        continue;
      }

      const leadBs = countPrecedingBackslashes(text, quotePos);
      const qDepth = quoteDepthFromBackslashes(leadBs);
      const keyQuoteBs = exactQuoteBackslashes(qDepth);
      const keyStart = quotePos - keyQuoteBs;
      if (keyStart < lastWritten || !hasExactBackslashesBeforeQuote(text, keyNameEnd, keyQuoteBs)) {
        cursor = keyNameEnd;
        continue;
      }

      const afterKeyQuote = keyNameEnd + keyQuoteBs + 1;
      const colonPos = skipJsonStructWsAtDepth(text, afterKeyQuote, qDepth);
      if (colonPos >= text.length || text.charCodeAt(colonPos) !== 58 /* ':' */) {
        cursor = afterKeyQuote;
        continue;
      }

      const valStart = skipJsonStructWsAtDepth(text, colonPos + 1, qDepth);
      if (valStart >= text.length) {
        cursor = colonPos + 1;
        continue;
      }

      const qStr = `${'\\'.repeat(keyQuoteBs)}"`;

      // 4a) 동일 직렬화 깊이의 JSON 문자열(닫힘 및 미닫힘 경계 조각 포함)
      if (hasExactBackslashesBeforeQuote(text, valStart, keyQuoteBs)) {
        let valBsEnd = valStart;
        while (valBsEnd < text.length && text.charCodeAt(valBsEnd) === 92 /* '\\' */) {
          valBsEnd += 1;
        }
        if (valBsEnd - valStart === keyQuoteBs) {
          const scanned = scanDoubleQuotedBodyGeneral(text, valStart + keyQuoteBs + 1, qDepth);
          out += text.slice(lastWritten, keyStart);
          out += `${qStr}${key}${qStr}:${qStr}[REDACTED]${qStr}`;
          lastWritten = scanned.end;
          cursor = scanned.end;
          continue;
        }
      }

      // 4b) JSON 숫자 원시값("cano": 50123456, \"acct_pw\": 123456 등)
      JSON_NUMBER_PRIMITIVE_STEP_REGEX.lastIndex = valStart;
      if (JSON_NUMBER_PRIMITIVE_STEP_REGEX.exec(text)) {
        const numEnd = JSON_NUMBER_PRIMITIVE_STEP_REGEX.lastIndex;
        if (numEnd >= text.length || !isAsciiWordCode(text.charCodeAt(numEnd))) {
          out += text.slice(lastWritten, keyStart);
          out += `${qStr}${key}${qStr}:${qStr}[REDACTED]${qStr}`;
          lastWritten = numEnd;
          cursor = numEnd;
          continue;
        }
      }

      cursor = afterKeyQuote;
      continue;
    }

    // 4c) 단일 따옴표 키-값 ('key': '...') — 직렬화 깊이 0/1/2 이스케이프 아포스트로피 및 외곽 JSON 경계 인식
    let idStart = matchStart;
    while (idStart > lastWritten && isJsonKeyIdentCode(text.charCodeAt(idStart - 1))) {
      idStart -= 1;
    }
    if (idStart <= lastWritten || text.charCodeAt(idStart - 1) !== 39 /* '\'' */) {
      cursor = keyNameEnd;
      continue;
    }
    const quotePos = idStart - 1;
    const key = idStart === matchStart ? matchedSuffix : text.slice(idStart, keyNameEnd);
    if (idStart < matchStart && !isSensitiveFieldName(key)) {
      cursor = keyNameEnd;
      continue;
    }

    const jsonDepth = depthCursor.depthAt(quotePos);
    const leadBs = countPrecedingBackslashes(text, quotePos);
    const isEscapedSingleQuote =
      jsonDepth === 0
        ? leadBs % 2 === 1
        : leadBs % ((1 << jsonDepth) * 2) === 1 << jsonDepth;
    if (
      isEscapedSingleQuote ||
      quotePos < lastWritten ||
      keyNameEnd >= text.length ||
      text.charCodeAt(keyNameEnd) !== 39 /* '\'' */
    ) {
      cursor = keyNameEnd;
      continue;
    }

    const colonPos = skipSensitiveKvHws(text, keyNameEnd + 1, jsonDepth);
    if (colonPos >= text.length || text.charCodeAt(colonPos) !== 58 /* ':' */) {
      cursor = keyNameEnd + 1;
      continue;
    }

    const valStart = skipSensitiveKvHws(text, colonPos + 1, jsonDepth);
    if (valStart >= text.length || text.charCodeAt(valStart) !== 39 /* '\'' */) {
      cursor = colonPos + 1;
      continue;
    }

    if (isSingleQuoteClosingBoundary(text, valStart, jsonDepth)) { cursor = valStart; continue; }

    let valEnd = -1;
    if (jsonDepth === 0) {
      SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex = valStart;
      if (SINGLE_QUOTE_VALUE_STEP_REGEX.exec(text)) {
        valEnd = SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex;
      }
    } else {
      valEnd = scanSingleQuotedBodyInJson(text, valStart + 1, jsonDepth);
    }

    if (valEnd > valStart) {
      out += text.slice(lastWritten, quotePos);
      out += `'${key}':'[REDACTED]'`;
      lastWritten = valEnd;
      cursor = valEnd;
      continue;
    }

    cursor = valStart + 1;
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

/**
 * `k=v` / `k:v` 위치 `pos`에서 임의 직렬화 깊이(`"`, `\"`, `\\\"`, `\\\\\\\"`, `'...'`)의 인용 민감 값을 스캔한다(#404).
 * - 외곽 JSON 닫는 따옴표(`qDepth < jsonDepth` 또는 미닫힘/후속 JSON 키가 이어지는 닫는 경계)는 보존해 `JSON.parse` 파괴를 차단한다.
 * - 구두점(`,`, `:`, `}`, `]`)으로 시작하는 실제 인용 시크릿(`appsecret=",SECRET"`)은 닫힘 구조를 확인해 Fail-Closed로 마스킹한다.
 */
function scanPlainKvQuotedValue(
  text: string,
  pos: number,
  jsonDepth: JsonDepth,
): number | null | undefined {
  const len = text.length;
  if (pos >= len) return undefined;
  const ch = text.charCodeAt(pos);

  if (ch === 39 /* '\'' */) {
    if (isSingleQuoteClosingBoundary(text, pos, jsonDepth)) return null;
    if (jsonDepth === 0) {
      SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex = pos;
      return SINGLE_QUOTE_VALUE_STEP_REGEX.exec(text)
        ? SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex
        : null;
    }
    return scanSingleQuotedBodyInJson(text, pos + 1, jsonDepth);
  }

  let qDepth = -1;
  let bodyStart = -1;
  if (ch === 34 /* '"' */) {
    qDepth = 0;
    bodyStart = pos + 1;
  } else if (ch === 92 /* '\\' */) {
    let bsEnd = pos;
    while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
    const bs = bsEnd - pos;
    if (bsEnd >= len || text.charCodeAt(bsEnd) !== 34 /* '"' */) {
      return undefined;
    }
    const candidateDepth = quoteDepthFromBackslashes(bs);
    if (bs !== exactQuoteBackslashes(candidateDepth)) {
      return null;
    }
    qDepth = candidateDepth;
    bodyStart = bsEnd + 1;
  } else {
    return undefined;
  }

  if (qDepth > 6) {
    return null;
  }

  // qDepth < jsonDepth: 바깥 JSON 컨테이너 닫는 따옴표(예: {"msg":"appsecret="}, {"msg":"{\"a\":\"appsecret=\"}"}) 보존
  if (qDepth < jsonDepth) {
    if (isJsonClosingBoundaryAfterQuote(text, bodyStart)) {
      return null;
    }
    return scanDoubleQuotedBodyGeneral(text, bodyStart, qDepth).end;
  }

  if (!isJsonClosingBoundaryAfterQuote(text, bodyStart)) {
    return scanDoubleQuotedBodyGeneral(text, bodyStart, qDepth).end;
  }

  // 따옴표 직후가 JSON 닫는 경계 문자(',', '}', ']', ':', '"', 개행, EOF)인 경우:
  // O(1) 선행 판정으로 EOF·개행·바깥 따옴표·형제 JSON 필드(`"appsecret=", "other": ...`)를 스캔 없이 즉시 제외한다.
  const firstNonWs = skipJsonStructWsAtDepth(text, bodyStart, qDepth);
  if (firstNonWs >= len) return null;
  const boundaryCh = text.charCodeAt(firstNonWs);
  if (
    boundaryCh === 34 /* '"' */ ||
    boundaryCh === 13 /* '\r' */ ||
    boundaryCh === 10 /* '\n' */ ||
    boundaryCh === 92 /* '\\' */
  ) {
    return null;
  }
  const quoteBs = exactQuoteBackslashes(qDepth);
  if (boundaryCh === 44 /* ',' */ || boundaryCh === 58 /* ':' */) {
    const afterSep = skipJsonStructWsAtDepth(text, firstNonWs + 1, qDepth);
    if (afterSep >= len || hasExactBackslashesBeforeQuote(text, afterSep, quoteBs)) {
      return null;
    }
  }

  const scanned = scanDoubleQuotedBodyGeneral(text, bodyStart, qDepth);
  if (!scanned.closed) {
    return null;
  }
  if (boundaryCh === 125 /* '}' */ || boundaryCh === 93 /* ']' */) {
    const afterBoundaryWs = skipJsonStructWsAtDepth(text, firstNonWs + 1, qDepth);
    if (afterBoundaryWs >= scanned.end - quoteBs - 1) {
      return null;
    }
  }
  return scanned.end;
}

/**
 * 비인용 민감 값 내부 쉼표(`,`) 직후 위치 `afterComma`가 값 종료 경계(공백·구분자·따옴표·이스케이프 JSON 키/닫는 따옴표·개행)인지 O(1)로 판정한다(#417 · R1-m1).
 */
function isPlainUnquotedBoundaryAfterComma(
  text: string,
  afterComma: number,
  jsonDepth: JsonDepth,
): boolean {
  const len = text.length;
  if (afterComma >= len) return true;
  const ch = text.charCodeAt(afterComma);
  if (
    ch === 32 /* ' ' */ ||
    ch === 9 /* '\t' */ ||
    ch === 13 /* '\r' */ ||
    ch === 10 /* '\n' */ ||
    ch === 44 /* ',' */ ||
    ch === 59 /* ';' */ ||
    ch === 39 /* '\'' */ ||
    ch === 34 /* '"' */ ||
    ch === 38 /* '&' */ ||
    ch === 125 /* '}' */ ||
    ch === 93 /* ']' */ ||
    ch === 41 /* ')' */
  ) {
    return true;
  }
  if (ch === 92 /* '\\' */) {
    let bsEnd = afterComma;
    while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
    const bs = bsEnd - afterComma;
    if (bsEnd >= len) return true;
    const after = text.charCodeAt(bsEnd);
    if (after === 34 /* '"' */) {
      const r = quoteDepthFromBackslashes(bs);
      const outerQuoteBs = exactQuoteBackslashes(r);
      // 홀수 이스케이프 따옴표(`\"`, `\\\"`, `\\\\\\\"`: bs === 2^r - 1)는 외곽 닫는 따옴표이거나
      // d1/d2/d3 이스케이프 JSON 후속 키(`\"next\":1`)의 여는 따옴표이므로 쉼표 직전에서 정지하고,
      // 짝수 백슬래시(`\\"`: 값 말미 리터럴 `\` + 외곽 `"`)만 값의 일부로 계속 소비한다.
      return bs === outerQuoteBs;
    }
    if (after === 39 /* '\'' */) {
      return bs % 2 === 1;
    }
    if (after === 110 /* 'n' */ || after === 114 /* 'r' */ || after === 116 /* 't' */) {
      const tz = countFactorsOfTwo(bs);
      return tz < jsonDepth && bs === 2 ** tz;
    }
    if (after === 13 /* '\r' */ || after === 10 /* '\n' */) {
      return true;
    }
  }
  return false;
}

/**
 * `k=v` / `k:v` 비인용 민감 값을 직렬화 깊이(`jsonDepth`)에 맞춰 단방향 O(k)으로 스캔한다(#404 · R2-n1 · #417 · R1-m1).
 * - 외곽 JSON 닫는 따옴표(`"`, `\"`, `\\\"`)와 검증된 외곽 직렬화 계층의 JSON 이스케이프 개행·탭(`tz < jsonDepth`: d1의 `\n`·`\t`, d2의 `\n`·`\\n`·`\\t`) 직전에서 정지한다.
 * - 평문(`d0`, `jsonDepth === 0`)의 리터럴 `\n`·`\r`·`\t` 및 다중 직렬화(d1/d2/d3) 내부의 리터럴 백슬래시+`n`/`r`/`t`(`tz >= jsonDepth`)에서는
 *   조기 정지하지 않고 끝까지 소비해 리터럴 `\n`/`\t` 뒤 시크릿 꼬리 잔류를 Fail-Closed로 원천 차단한다.
 * - 비인용 값 내부의 쉼표(`password: Abc=12,3xyz`)는 계속 소비하되, 쉼표 직후 새 `key=val`/`key:val`(`password=abc,user=bob`),
 *   인용 경계(`"`/`'`), 또는 이스케이프 JSON 키(`{"msg":"password=abc,\"next\":1"}`)가 시작되면 소비를 중단해 후속 구조를 보존한다(재스캔 없는 엄격한 O(N)).
 *   ※ 설계 한계 명시(#424): 구분자 없이 평문으로 기록된 비인용 시크릿 내부에 `,key=`/`,key:`/`,'`/`,"` 패턴이 그대로 포함된 경우
 *   (예: `password=P@ss,w0rd=LEAK`)는 후속 `k=v` 로그 필드와의 구문적 구별이 본질적으로 불가능(기존 `main` 동일)하므로 첫 쉼표 직전에서 중단된다.
 *   해당 문자를 포함할 수 있는 민감 값은 호출부에서 JSON/따옴표 인용 직렬화를 사용해야 한다.
 * - 값 내부의 리터럴 이스케이프 따옴표(`foo\"bar_secret`) 및 말미 리터럴 백슬래시(`SECRET\\"` -> `\\`)는 빠짐없이 소비한다.
 */
function scanPlainKvUnquotedValue(text: string, valStart: number, jsonDepth: JsonDepth): number {
  const len = text.length;
  let i = valStart;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (
      (ch === 34 /* '"' */ || ch === 39 /* '\'' */) &&
      i > valStart &&
      text.charCodeAt(i - 1) === 61 /* '=' */
    ) {
      const attachedQuoted = scanPlainKvQuotedValue(text, i, jsonDepth);
      if (attachedQuoted !== undefined && attachedQuoted !== null && attachedQuoted > i) {
        i = attachedQuoted;
        continue;
      }
    }
    if (ch === 44 /* ',' */) {
      if (i === valStart || isPlainUnquotedBoundaryAfterComma(text, i + 1, jsonDepth)) {
        return i;
      }
      const afterComma = i + 1;
      PARAM_KEY_STEP_REGEX.lastIndex = afterComma;
      if (PARAM_KEY_STEP_REGEX.exec(text)) {
        const rhsKeyEnd = PARAM_KEY_STEP_REGEX.lastIndex;
        const rhsSepPos = skipSensitiveKvHws(text, rhsKeyEnd, jsonDepth);
        if (rhsSepPos < len) {
          const rhsSep = text.charCodeAt(rhsSepPos);
          if (rhsSep === 58 /* ':' */) {
            // `,https://...` / `,https:\/\/...` 같은 URL 스킴 접두는 key:val이 아니므로 값의 일부로 계속 소비한다.
            const isUrlScheme =
              (rhsSepPos + 2 < len &&
                text.charCodeAt(rhsSepPos + 1) === 47 /* '/' */ &&
                text.charCodeAt(rhsSepPos + 2) === 47 /* '/' */) ||
              (rhsSepPos + 2 < len &&
                text.charCodeAt(rhsSepPos + 1) === 92 /* '\\' */ &&
                text.charCodeAt(rhsSepPos + 2) === 47 /* '/' */);
            if (!isUrlScheme) {
              return i;
            }
          } else if (rhsSep === 61 /* '=' */) {
            const immediateAfterEq = rhsSepPos + 1;
            // `,YWJjZA==` 또는 말미 단일 패딩 `,YWJjZGU=` 같은 Base64 패딩 조각만 시크릿 일부로 계속 소비하고,
            // 새 `key=val`(`password=abc,user=bob`, `appkey=k1,token=t2`)은 쉼표 직전에서 정지해 구조를 보존한다.
            const isTrailingBase64Padding =
              rhsSepPos === rhsKeyEnd &&
              ((immediateAfterEq < len &&
                text.charCodeAt(immediateAfterEq) === 61 /* '=' */ &&
                (immediateAfterEq + 1 >= len ||
                  isPlainUnquotedBoundaryAfterComma(text, immediateAfterEq + 1, jsonDepth))) ||
                ((immediateAfterEq >= len ||
                  isPlainUnquotedBoundaryAfterComma(text, immediateAfterEq, jsonDepth)) &&
                  isLikelyBase64PaddedSingleToken(text.slice(afterComma, rhsKeyEnd))));
            if (!isTrailingBase64Padding) {
              return i;
            }
          }
        }
        i = rhsKeyEnd;
        continue;
      }
      i += 1;
      continue;
    }
    if (
      ch === 32 /* ' ' */ ||
      ch === 9 /* '\t' */ ||
      ch === 13 /* '\r' */ ||
      ch === 10 /* '\n' */ ||
      ch === 59 /* ';' */ ||
      ch === 39 /* '\'' */ ||
      ch === 34 /* '"' */ ||
      ch === 38 /* '&' */ ||
      ch === 125 /* '}' */ ||
      ch === 93 /* ']' */ ||
      ch === 41 /* ')' */
    ) {
      return i;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd >= len) {
        return i === valStart ? valStart : bsEnd;
      }
      const after = text.charCodeAt(bsEnd);
      if (after === 34 /* '"' */) {
        const r = quoteDepthFromBackslashes(bs);
        const outerQuoteBs = exactQuoteBackslashes(r);
        if (r < jsonDepth) {
          return bsEnd - outerQuoteBs;
        }
        if (i > valStart && text.charCodeAt(i - 1) === 61 /* '=' */ && bs === outerQuoteBs) {
          const attachedQuoted = scanPlainKvQuotedValue(text, i, jsonDepth);
          if (attachedQuoted !== undefined && attachedQuoted !== null && attachedQuoted > i) {
            i = attachedQuoted;
            continue;
          }
        }
        if (isJsonClosingBoundaryAfterQuote(text, bsEnd + 1)) {
          return bsEnd - outerQuoteBs;
        }
        i = bsEnd + 1;
        continue;
      }
      if (after === 110 /* 'n' */ || after === 114 /* 'r' */ || after === 116 /* 't' */) {
        const tz = countFactorsOfTwo(bs);
        // R2-n1 · #417 Fail-Closed: 평문(d0, jsonDepth === 0) 및 d1/d2/d3 리터럴 `\n`/`\r`/`\t`(`tz >= jsonDepth`)에서는
        // 조기 정지하지 않고 오직 외곽 직렬화 계층의 실제 제어문자 이스케이프(`tz < jsonDepth`)에서만 정지한다.
        if (tz < jsonDepth) {
          return bsEnd - 2 ** tz;
        }
        i = bsEnd + 1;
        continue;
      }
      if (after === 13 /* '\r' */ || after === 10 /* '\n' */) {
        return i;
      }
      i = bsEnd;
      continue;
    }
    i += 1;
  }
  return len;
}

/**
 * 빈 `key= ` 직후에 이어진 `<rhsKey>=<rhsVal>`에서 `<rhsVal>`이 명백히 안전한 비민감 로그 메타데이터 리터럴인지 O(1)(최대 24자)로 검증한다(#404 R3 R2-m1).
 * - `status=hunter2`, `code=SYNTHPW9`, `host=SYNTHPW9` 등 자유 문자열이나 시크릿 후보 값은 모두 `false`로 거부해 Fail-Closed 마스킹한다.
 */
function isSafeFollowingLogMetadataValue(
  text: string,
  rhsKeyLower: string,
  metaValStart: number,
): boolean {
  const len = text.length;
  if (metaValStart >= len) return false;
  const maxScanEnd = Math.min(len, metaValStart + 25);
  let k = metaValStart;
  while (k < maxScanEnd) {
    const ch = text.charCodeAt(k);
    if (
      ch === 32 /* ' ' */ ||
      ch === 9 /* '\t' */ ||
      ch === 13 /* '\r' */ ||
      ch === 10 /* '\n' */ ||
      ch === 44 /* ',' */ ||
      ch === 59 /* ';' */ ||
      ch === 38 /* '&' */ ||
      ch === 125 /* '}' */ ||
      ch === 93 /* ']' */ ||
      ch === 41 /* ')' */ ||
      ch === 34 /* '"' */ ||
      ch === 39 /* '\'' */
    ) {
      break;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = k;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      if (bsEnd < len) {
        const after = text.charCodeAt(bsEnd);
        if (
          after !== 34 /* '"' */ &&
          after !== 110 /* 'n' */ &&
          after !== 114 /* 'r' */ &&
          after !== 116 /* 't' */ &&
          after !== 13 /* '\r' */ &&
          after !== 10 /* '\n' */
        ) {
          return false;
        }
      }
      break;
    }
    k += 1;
  }
  if (k === metaValStart || k - metaValStart > 24) {
    return false;
  }
  const rawVal = text.slice(metaValStart, k);

  switch (rhsKeyLower) {
    case 'status':
    case 'httpstatus':
    case 'http_status':
    case 'statuscode':
    case 'status_code':
    case 'code':
    case 'port':
    case 'attempt':
    case 'count':
      return /^\d{1,6}$/.test(rawVal);
    case 'retry':
    case 'retried':
      return /^(?:true|false|\d{1,3})$/i.test(rawVal);
    case 'method':
      return /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/i.test(rawVal);
    case 'elapsed':
    case 'elapsedms':
    case 'duration':
    case 'durationms':
    case 'latency':
    case 'latencyms':
      return /^\d+(?:\.\d+)?(?:ms|s)?$/i.test(rawVal);
    case 'level':
      return /^(?:info|warn|warning|error|debug|trace|fatal)$/i.test(rawVal);
    case 'host':
      return /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/i.test(rawVal);
    default:
      return false;
  }
}

/**
 * `key=` / `key:` 뒤 공백(`valStart > sepPos + 1`)이 있을 때 `valStart`의 토큰이 빈 값 뒤 이어지는 별도 필드인지 판정한다(#404 R2 M1 · R3 R2-m1).
 * - `rhsKey`가 등록된 민감 필드(`isSensitiveFieldName`)이면 다음 루프에서 즉시 마스킹되므로 항상 별도 필드로 인정한다.
 * - 비민감 로그 메타데이터 키는 ① 앞 구분자가 `=`인 빈 값 패턴(`appsecret= status=401`)이고 ② `=` 앞 공백이 없으며
 *   ③ 키별 안전 리터럴 형식(`isSafeFollowingLogMetadataValue`)을 충족할 때만 별도 필드로 인정하고,
 *   `password: status=hunter2`, `password= code=SYNTHPW9`, `password: host=SYNTHPW9` 등은 모두 Fail-Closed 마스킹한다.
 */
function isSeparateFollowingKvAt(
  text: string,
  sepCh: number,
  valStart: number,
  jsonDepth: JsonDepth,
): boolean {
  PARAM_KEY_STEP_REGEX.lastIndex = valStart;
  const m = PARAM_KEY_STEP_REGEX.exec(text);
  if (!m) return false;
  const rhsKey = m[0];
  const rhsKeyEnd = PARAM_KEY_STEP_REGEX.lastIndex;
  const eqPos = skipSensitiveKvHws(text, rhsKeyEnd, jsonDepth);
  if (eqPos >= text.length) {
    return false;
  }
  const rhsSepCh = text.charCodeAt(eqPos);
  if (rhsSepCh !== 61 /* '=' */ && rhsSepCh !== 58 /* ':' */) {
    return false;
  }
  if (isSensitiveFieldName(rhsKey)) {
    return true;
  }
  if (rhsSepCh !== 61 /* '=' */ || sepCh !== 61 /* '=' */ || eqPos !== rhsKeyEnd) {
    return false;
  }
  return isSafeFollowingLogMetadataValue(text, rhsKey.toLowerCase(), eqPos + 1);
}

/**
 * 평문(`d0`, `jsonDepth === 0`)에서 구분자(`:`/`=`) 직후 수평 공백 및 리터럴 `\r`·`\n`·`\t`(2문자 `\`+`r`/`n`/`t`)를 단방향으로 건너뛴다(#417).
 * - `password:\n"SYNTH"`·`password: \nSYNTH` 같은 평문 리터럴 개행 뒤 인용/비인용 값을 빠짐없이 포착하면서도
 *   `appsecret=\nacct_password=SYNTH`처럼 다음 민감 키가 바로 이어질 때는 `isSeparateFollowingKvAt`가 분리 처리할 수 있게 한다.
 */
function skipPlainKvValueLeadWs(text: string, pos: number, jsonDepth: JsonDepth): number {
  let i = skipSensitiveKvHws(text, pos, jsonDepth);
  if (jsonDepth !== 0) return i;
  const len = text.length;
  while (i < len) {
    if (text.charCodeAt(i) === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bs === 1 && bsEnd < len) {
        const after = text.charCodeAt(bsEnd);
        if (after === 110 /* 'n' */ || after === 114 /* 'r' */ || after === 116 /* 't' */) {
          i = skipSensitiveKvHws(text, bsEnd + 1, 0);
          continue;
        }
      }
    }
    break;
  }
  return i;
}

/**
 * 7) 일반 및 다중 직렬화 JSON 문자열 내부의 `key=value` / `key:value` (접미 민감 키 `acct_password=` 등,
 * 인용 `"`·`\"`·`\\\"`·`'...'`·미닫힘·비인용·쉼표 내장·`= ` 공백 분절 모두 포함)를
 * 깊이 인식 단방향 O(N) 선형 스캔으로 Fail-Closed 마스킹한다(#404 · #417).
 */
function replacePlainSensitiveKvLinear(text: string): string {
  SENSITIVE_FIELD_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    SENSITIVE_FIELD_ANCHOR_REGEX.lastIndex = cursor;
    const m = SENSITIVE_FIELD_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const matchedSuffix = m[0]!;
    const keyEnd = SENSITIVE_FIELD_ANCHOR_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);

    const sepPos = skipSensitiveKvHws(text, keyEnd, jsonDepth);
    if (sepPos >= text.length) {
      cursor = sepPos;
      continue;
    }
    const sepCh = text.charCodeAt(sepPos);
    if (sepCh !== 58 /* ':' */ && sepCh !== 61 /* '=' */) {
      cursor = keyEnd;
      continue;
    }

    let effectiveStart = matchStart;
    let key = matchedSuffix;
    if (!isSensitiveFieldStartBoundary(text, matchStart, jsonDepth)) {
      let idStart = matchStart;
      while (idStart > lastWritten && isAsciiWordCode(text.charCodeAt(idStart - 1))) {
        const prevCh = text.charCodeAt(idStart - 1);
        if (
          (prevCh === 110 /* 'n' */ || prevCh === 114 /* 'r' */ || prevCh === 116 /* 't' */) &&
          isSensitiveFieldStartBoundary(text, idStart, jsonDepth)
        ) {
          break;
        }
        idStart -= 1;
      }
      if (idStart < lastWritten || !isSensitiveFieldStartBoundary(text, idStart, jsonDepth)) {
        cursor = keyEnd;
        continue;
      }
      const fullKey = text.slice(idStart, keyEnd);
      if (!isSensitiveFieldName(fullKey)) {
        cursor = keyEnd;
        continue;
      }
      effectiveStart = idStart;
      key = fullKey;
    } else if (matchStart < lastWritten) {
      cursor = keyEnd;
      continue;
    }

    const valStart = skipPlainKvValueLeadWs(text, sepPos + 1, jsonDepth);
    if (valStart >= text.length) {
      cursor = valStart;
      continue;
    }

    if (valStart > sepPos + 1 && isSeparateFollowingKvAt(text, sepCh, valStart, jsonDepth)) {
      cursor = valStart;
      continue;
    }

    if (text.startsWith('[REDACTED]', valStart)) {
      const valEnd = valStart + 10;
      out += text.slice(lastWritten, effectiveStart);
      out += `${key}=[REDACTED]`;
      lastWritten = valEnd;
      cursor = valEnd;
      continue;
    }

    const quotedEnd = scanPlainKvQuotedValue(text, valStart, jsonDepth);
    if (quotedEnd !== undefined) {
      if (quotedEnd !== null && quotedEnd > valStart) {
        out += text.slice(lastWritten, effectiveStart);
        out += `${key}=[REDACTED]`;
        lastWritten = quotedEnd;
        cursor = quotedEnd;
        continue;
      }
      cursor = valStart;
      continue;
    }

    let unquotedEnd = scanPlainKvUnquotedValue(text, valStart, jsonDepth);
    if (unquotedEnd > valStart) {
      // `password: abc = def` 및 `password: abc= defpw`처럼 공백으로 분절된 `=` 값 조각을 단방향 O(N)으로 함께 Fail-Closed 마스킹한다(#404 R2 M1 · #417).
      let segStart = valStart;
      while (unquotedEnd < text.length) {
        const afterTokHws = skipSensitiveKvHws(text, unquotedEnd, jsonDepth);
        if (afterTokHws <= unquotedEnd || afterTokHws >= text.length) {
          break;
        }
        if (text.charCodeAt(afterTokHws) === 61 /* '=' */) {
          const rhsValStart = skipSensitiveKvHws(text, afterTokHws + 1, jsonDepth);
          const rhsQuoted = scanPlainKvQuotedValue(text, rhsValStart, jsonDepth);
          let nextEnd = -1;
          if (rhsQuoted !== undefined) {
            if (rhsQuoted !== null && rhsQuoted > rhsValStart) {
              nextEnd = rhsQuoted;
            }
          } else {
            const rhsUnquoted = scanPlainKvUnquotedValue(text, rhsValStart, jsonDepth);
            if (rhsUnquoted > rhsValStart) {
              nextEnd = rhsUnquoted;
            }
          }
          if (nextEnd > unquotedEnd) {
            segStart = rhsValStart;
            unquotedEnd = nextEnd;
            continue;
          }
          break;
        }

        if (text.charCodeAt(unquotedEnd - 1) === 61 /* '=' */) {
          if (
            text.charCodeAt(afterTokHws) === 124 /* '|' */ ||
            isSeparateFollowingKvAt(text, 61 /* '=' */, afterTokHws, jsonDepth)
          ) {
            break;
          }
          const lhsSlice = text.slice(segStart, unquotedEnd);
          const lastCommaIdx = lhsSlice.lastIndexOf(',');
          const tailToken = lastCommaIdx >= 0 ? lhsSlice.slice(lastCommaIdx + 1) : lhsSlice;
          const [lhsNoPad, eqPad] = splitTrailingChars(tailToken, '=');
          if (
            eqPad.length === 2 &&
            lhsNoPad.length >= 2 &&
            (lhsNoPad.length + 2) % 4 === 0 &&
            /^[A-Za-z0-9+/_-]+$/.test(lhsNoPad)
          ) {
            break;
          }
          const rhsQuoted = scanPlainKvQuotedValue(text, afterTokHws, jsonDepth);
          if (rhsQuoted !== undefined) {
            if (rhsQuoted !== null && rhsQuoted > afterTokHws) {
              segStart = afterTokHws;
              unquotedEnd = rhsQuoted;
              continue;
            }
            break;
          }
          const rhsUnquoted = scanPlainKvUnquotedValue(text, afterTokHws, jsonDepth);
          if (rhsUnquoted <= afterTokHws) {
            break;
          }
          const rhsRaw = text.slice(afterTokHws, rhsUnquoted);
          const isVerifiedBase64LogTail =
            eqPad.length === 1 &&
            isLikelyBase64PaddedSingleToken(lhsNoPad) &&
            (/^[A-Za-z][A-Za-z0-9_.-]*=.+/.test(rhsRaw) ||
              (rhsRaw === rhsRaw.toLowerCase() &&
                MULTI_TOKEN_LOG_TERMINATORS.has(rhsRaw) &&
                hasVerifiedLogTailAfterWord(text, rhsUnquoted, jsonDepth)));
          if (isVerifiedBase64LogTail) {
            break;
          }
          segStart = afterTokHws;
          unquotedEnd = rhsUnquoted;
          continue;
        }

        break;
      }
      out += text.slice(lastWritten, effectiveStart);
      out += `${key}=[REDACTED]`;
      lastWritten = unquotedEnd;
      cursor = unquotedEnd;
      continue;
    }

    cursor = Math.max(keyEnd, valStart);
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

function isUrlClosingBoundaryAfterEscapedQuote(text: string, afterQuotePos: number): boolean {
  if (afterQuotePos >= text.length) return true;
  const c = text.charCodeAt(afterQuotePos);
  if (
    c === 32 /* ' ' */ ||
    c === 9 /* '\t' */ ||
    c === 44 /* ',' */ ||
    c === 59 /* ';' */ ||
    c === 41 /* ')' */ ||
    c === 125 /* '}' */ ||
    c === 93 /* ']' */ ||
    c === 58 /* ':' */ ||
    c === 34 /* '"' */ ||
    c === 13 /* '\r' */ ||
    c === 10 /* '\n' */
  ) {
    return true;
  }
  return isJsonClosingBoundaryAfterQuote(text, afterQuotePos);
}

/**
 * URL 쿼리스트링(`?...`) 끝 인덱스를 직렬화 깊이(`jsonDepth`)에 맞춰 단방향 O(k)으로 스캔한다(#404 · R2-n1).
 * - 외곽 JSON 닫는 따옴표(`"`, `\"`, `\\\"`) 및 외곽 직렬화 계층의 이스케이프 개행·탭(`tz < jsonDepth`)을 침범하지 않아 `JSON.parse` 무결성을 유지한다.
 * - 다중 직렬화(d2/d3) 쿼리 값 내 리터럴 백슬래시+`n`/`r`/`t`(`\\\\n`, `\\\\t` 등 `tz >= jsonDepth`)에서는 조기 정지하지 않고
 *   후행 쿼리 파라미터 시크릿까지 Fail-Closed로 완전히 제거한다.
 * - 쿼리 값 내부의 인용(`?appsecret=\"...\"`, `&appsecret=\\\"...\\\"`)은 닫는 인용까지 함께 제거해 잔여 조각 누출을 차단한다.
 */
function scanUrlQueryEnd(text: string, qMarkPos: number, jsonDepth: JsonDepth): number {
  const len = text.length;
  let i = qMarkPos + 1;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (
      ch === 32 /* ' ' */ ||
      ch === 9 /* '\t' */ ||
      ch === 13 /* '\r' */ ||
      ch === 10 /* '\n' */ ||
      ch === 34 /* '"' */ ||
      ch === 39 /* '\'' */ ||
      ch === 60 /* '<' */ ||
      ch === 62 /* '>' */ ||
      ch === 35 /* '#' */
    ) {
      return i;
    }
    if (ch === 92 /* '\\' */) {
      let bsEnd = i;
      while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
      const bs = bsEnd - i;
      if (bsEnd >= len) {
        return jsonDepth === 0 ? bsEnd : i;
      }
      const after = text.charCodeAt(bsEnd);
      if (after === 34 /* '"' */) {
        const r = quoteDepthFromBackslashes(bs);
        const outerQuoteBs = exactQuoteBackslashes(r);
        if (r < jsonDepth) {
          return bsEnd - outerQuoteBs;
        }
        if (i > qMarkPos + 1 && text.charCodeAt(i - 1) === 61 /* '=' */ && bs === outerQuoteBs) {
          i = scanDoubleQuotedBodyGeneral(text, bsEnd + 1, r).end;
          continue;
        }
        if (isUrlClosingBoundaryAfterEscapedQuote(text, bsEnd + 1)) {
          return bsEnd - outerQuoteBs;
        }
        i = bsEnd + 1;
        continue;
      }
      if (after === 110 /* 'n' */ || after === 114 /* 'r' */ || after === 116 /* 't' */) {
        const tz = countFactorsOfTwo(bs);
        // R2-n1 · #417 Fail-Closed: 평문(d0, jsonDepth === 0) 및 d1/d2/d3 리터럴 `\n`/`\r`/`\t`(`tz >= jsonDepth`)에서는
        // 조기 정지하지 않고 오직 외곽 직렬화 계층의 실제 제어문자 이스케이프(`tz < jsonDepth`)에서만 정지한다.
        if (tz < jsonDepth) {
          return bsEnd - 2 ** tz;
        }
        i = bsEnd + 1;
        continue;
      }
      if (after === 13 /* '\r' */ || after === 10 /* '\n' */) {
        return i;
      }
      i = bsEnd;
      continue;
    }
    i += 1;
  }
  return len;
}

/**
 * 1) URL userinfo(`https://user:pass@host`)를 직렬화 깊이 인식 단방향 O(N) 스캐너로 마스킹한다(#404 R2 m1).
 * - 리터럴 백슬래시(`pa\ss`, JSON 직렬화 `pa\\ss`, `pass\@` 등)가 포함된 자격증명도 누락 없이 `[REDACTED]@`로 마스킹한다.
 * - 이스케이프 닫는 따옴표(`\"`, `\\\"`), 경로 슬래시(`\/`), JSON 개행(`\n`, `\\n`)에서는 즉시 정지해 외곽 `JSON.parse` 무결성과 후속 필드를 보존한다.
 */
function replaceUrlUserinfoLinear(text: string): string {
  ABS_URL_PREFIX_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  const len = text.length;
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < len) {
    ABS_URL_PREFIX_REGEX.lastIndex = cursor;
    const m = ABS_URL_PREFIX_REGEX.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const userinfoStart = ABS_URL_PREFIX_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(matchStart);

    let i = userinfoStart;
    let atPos = -1;
    let slashStopColonAfterPos = -1;
    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 64 /* '@' */) {
        atPos = i;
        break;
      }
      if (ch === 47 /* '/' */) {
        slashStopColonAfterPos = i;
        break;
      }
      if (
        ch === 32 /* ' ' */ ||
        ch === 9 /* '\t' */ ||
        ch === 13 /* '\r' */ ||
        ch === 10 /* '\n' */ ||
        ch === 63 /* '?' */ ||
        ch === 35 /* '#' */ ||
        ch === 60 /* '<' */ ||
        ch === 62 /* '>' */ ||
        ch === 34 /* '"' */ ||
        ch === 39 /* '\'' */
      ) {
        break;
      }
      if (ch === 92 /* '\\' */) {
        let bsEnd = i;
        while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
        const bs = bsEnd - i;
        if (bsEnd >= len) {
          i = bsEnd;
          break;
        }
        const after = text.charCodeAt(bsEnd);
        if (after === 47 /* '/' */) {
          slashStopColonAfterPos = i;
          i = bsEnd;
          break;
        }
        if (
          after === 34 /* '"' */ ||
          after === 13 /* '\r' */ ||
          after === 10 /* '\n' */
        ) {
          i = bsEnd;
          break;
        }
        if (
          jsonDepth >= 1 &&
          (after === 110 /* 'n' */ || after === 114 /* 'r' */ || after === 116 /* 't' */)
        ) {
          const tz = countFactorsOfTwo(bs);
          if (tz < jsonDepth) {
            i = bsEnd;
            break;
          }
        }
        i = bsEnd;
        continue;
      }
      i += 1;
    }

    if (atPos > userinfoStart) {
      out += text.slice(lastWritten, userinfoStart);
      out += '[REDACTED]@';
      lastWritten = atPos + 1;
      cursor = atPos + 1;
      continue;
    }

    if (atPos === userinfoStart) {
      cursor = atPos + 1;
      continue;
    }

    // R2-M1: 첫 URL에 '@'가 없고 ',', ';', '|', ')' 또는 인접 스킴 뒤 두 번째 'https?://'의 '/'에서 정지한 경우,
    // 해당 슬래시 직전(5='http:' 또는 6='https:')에서 시작하는 다음 스킴 접두 위치를 O(1)로 복원해 두 번째 URL userinfo 누락을 차단한다.
    let nextPrefixPos = -1;
    if (slashStopColonAfterPos >= userinfoStart + 5) {
      const cand6 = slashStopColonAfterPos - 6;
      if (cand6 >= userinfoStart) {
        ABS_URL_PREFIX_STEP_REGEX.lastIndex = cand6;
        if (ABS_URL_PREFIX_STEP_REGEX.exec(text)) {
          nextPrefixPos = cand6;
        }
      }
      if (nextPrefixPos < 0) {
        const cand5 = slashStopColonAfterPos - 5;
        ABS_URL_PREFIX_STEP_REGEX.lastIndex = cand5;
        if (ABS_URL_PREFIX_STEP_REGEX.exec(text)) {
          nextPrefixPos = cand5;
        }
      }
    }
    cursor = nextPrefixPos >= 0 ? nextPrefixPos : Math.max(userinfoStart, i);
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

/**
 * 3) 알려진 URL 접두(`https?://`, `/uapi/`, `/oauth2/`) 뒤의 호스트·경로와 쿼리스트링을 단방향 커서로 스캔해 제거한다(#404 R2 m3).
 * - `?`가 없는 대량 반복 URL(`'http://'.repeat(N)` 등)에서도 이미 소비한 구간을 되돌아가지 않고 즉시 점프해 엄격한 O(N) 선형 시간을 보장한다.
 */
function stripPrefixedUrlQuerystringLinear(text: string, prefixRegex: RegExp): string {
  prefixRegex.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  const len = text.length;
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < len) {
    prefixRegex.lastIndex = cursor;
    const m = prefixRegex.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const pathStart = prefixRegex.lastIndex;
    let i = pathStart;
    let qMarkPos = -1;

    while (i < len) {
      const ch = text.charCodeAt(i);
      if (ch === 63 /* '?' */) {
        qMarkPos = i;
        break;
      }
      if (
        ch === 32 /* ' ' */ ||
        ch === 9 /* '\t' */ ||
        ch === 13 /* '\r' */ ||
        ch === 10 /* '\n' */ ||
        ch === 34 /* '"' */ ||
        ch === 39 /* '\'' */ ||
        ch === 60 /* '<' */ ||
        ch === 62 /* '>' */
      ) {
        i += 1;
        break;
      }
      if (ch === 92 /* '\\' */) {
        let bsEnd = i;
        while (bsEnd < len && text.charCodeAt(bsEnd) === 92) bsEnd += 1;
        if (bsEnd < len && text.charCodeAt(bsEnd) === 47 /* '/' */) {
          i = bsEnd + 1;
          continue;
        }
        i = bsEnd;
        break;
      }
      i += 1;
    }

    if (qMarkPos > pathStart) {
      const jsonDepth = depthCursor.depthAt(matchStart);
      const queryEnd = scanUrlQueryEnd(text, qMarkPos, jsonDepth);
      if (queryEnd > qMarkPos + 1) {
        out += text.slice(lastWritten, qMarkPos);
        lastWritten = queryEnd;
        cursor = queryEnd;
        continue;
      }
      cursor = qMarkPos + 1;
      continue;
    }

    cursor = qMarkPos === pathStart ? qMarkPos + 1 : Math.max(pathStart, i);
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

function stripResidualQuerystringLinear(text: string): string {
  RESIDUAL_QUERY_ANCHOR_REGEX.lastIndex = 0;
  const depthCursor = new JsonDepthCursor(text);
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    RESIDUAL_QUERY_ANCHOR_REGEX.lastIndex = cursor;
    const m = RESIDUAL_QUERY_ANCHOR_REGEX.exec(text);
    if (!m) break;

    const qMarkPos = m.index;
    const afterAnchor = RESIDUAL_QUERY_ANCHOR_REGEX.lastIndex;
    const jsonDepth = depthCursor.depthAt(qMarkPos);
    const queryEnd = scanUrlQueryEnd(text, qMarkPos, jsonDepth);

    if (queryEnd > afterAnchor) {
      out += text.slice(lastWritten, qMarkPos);
      lastWritten = queryEnd;
      cursor = queryEnd;
      continue;
    }

    cursor = afterAnchor;
  }

  if (lastWritten === 0) return text;
  return out + text.slice(lastWritten);
}

function runRedactionPass(input: string, candidates: readonly string[]): string {
  let sanitized = input;
  for (const secret of candidates) {
    if (sanitized.includes(secret)) {
      sanitized = sanitized.replaceAll(secret, '[REDACTED]');
    }
  }

  // 1) URL 내 사용자 자격증명(user:pass@host) 마스킹(리터럴 백슬래시 지원 및 닫는 \" 경계 보존)
  sanitized = replaceUrlUserinfoLinear(sanitized);

  // 2) 대표 웹훅 서비스 및 일반 웹훅 경로 내 시크릿 토큰 마스킹(이중 직렬화 닫는 \" 경계 보존)
  sanitized = sanitized
    .replace(
      /(https?:\/\/hooks\.slack\.com\/services\/)(?:[^\s"'<>?#\\]|\\+\/)+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/webhooks\/)(?:[^\s"'<>?#\\]|\\+\/)+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(https?:\/\/api\.telegram\.org\/)bot[^\s"'<>?#/\\]+(?:\/(?:[^\s"'<>?#\\]|\\+\/)*)?/gi,
      '$1bot[REDACTED]',
    )
    .replace(
      /(https?:\/\/[^\s"'<>?#/\\]+)\/(?:webhooks?|hooks?|incoming-webhooks?|tokens?)\/(?:[^\s"'<>?#\\]|\\+\/)+/gi,
      '$1/[REDACTED]',
    );

  // 3) URL 경로 뒤 쿼리스트링 제거(단방향 O(N) 커서 · 직렬화 깊이별 닫는 따옴표·개행 경계 보존)
  sanitized = stripPrefixedUrlQuerystringLinear(sanitized, ABS_URL_PREFIX_REGEX);
  sanitized = stripPrefixedUrlQuerystringLinear(sanitized, REL_API_URL_PREFIX_REGEX);

  // 4) JSON 키-값(모든 직렬화 깊이·미닫힘 경계 조각·단일 따옴표 키·숫자 원시값 포함) 우선 마스킹
  sanitized = replaceJsonSensitiveKvLinear(sanitized);

  // 5) Authorization / Proxy-Authorization 헤더(파라미터 목록·다중 토큰·단일 토큰·커스텀 스킴 전체) 마스킹
  sanitized = replaceAuthHeaderKvLinear(sanitized, 'param')
    .replace(
      AUTH_HEADER_MULTI_TOKEN_KV_REGEX,
      (_match, key: string, scheme: string, extraTail: string) => {
        if (!extraTail) return `${key}=[REDACTED]`;
        // 인용 값(공백 포함 가능)과 비인용 토큰을 스티키 스캔으로 파싱해 스킴별 필수 슬롯 및 후속 자격증명을 소비한다(C-M3·R5-M3).
        const parsedTokens: Array<{ start: number; end: number; tok: string }> = [];
        let cursor = 0;
        while (cursor < extraTail.length) {
          AUTH_MULTI_EXTRA_TOKEN_STEP_REGEX.lastIndex = cursor;
          const step = AUTH_MULTI_EXTRA_TOKEN_STEP_REGEX.exec(extraTail);
          if (!step) break;
          parsedTokens.push({
            start: cursor,
            end: AUTH_MULTI_EXTRA_TOKEN_STEP_REGEX.lastIndex,
            tok: step[2]!,
          });
          cursor = AUTH_MULTI_EXTRA_TOKEN_STEP_REGEX.lastIndex;
        }
        if (parsedTokens.length === 0) {
          return `${key}=[REDACTED]${extraTail}`;
        }

        const schemeLower = scheme.toLowerCase();
        const isHmac = schemeLower.startsWith('hmac-');
        // ApiKey/SharedKey 계열은 최소 2토큰(extra 1개), HMAC-SHA*는 최소 3토큰(extra 2개)을 필수 슬롯으로 무조건 소비한다.
        const requiredExtra = isHmac ? 2 : 1;
        let lastCredIdx = -1;
        for (let i = 0; i < parsedTokens.length; i += 1) {
          if (isLikelyExtraCredentialToken(parsedTokens[i]!.tok)) {
            lastCredIdx = i;
          }
        }

        let consumedEnd = 0;
        for (let i = 0; i < parsedTokens.length; i += 1) {
          const item = parsedTokens[i]!;
          // 필수 슬롯 위치이거나 뒤에 자격증명 토큰이 더 이어지면 종결어 여부와 무관하게 소비한다(R5-M3).
          if (i < requiredExtra || i <= lastCredIdx) {
            consumedEnd = item.end;
            continue;
          }
          // 4토큰 HMAC(appId ts nonce sig)에서 4번째 토큰이 명시 오류 종결어/상태코드가 아닌 경우 소비
          if (
            isHmac &&
            i === 2 &&
            !MULTI_TOKEN_LOG_TERMINATORS.has(item.tok.toLowerCase()) &&
            !/^\d{1,5}$/.test(item.tok)
          ) {
            consumedEnd = item.end;
            continue;
          }
          break;
        }

        return `${key}=[REDACTED]${extraTail.slice(consumedEnd)}`;
      },
    );
  sanitized = replaceAuthHeaderSingleKvLinear(sanitized);
  sanitized = replaceAuthHeaderKvLinear(sanitized, 'custom');

  // 6) 자유 텍스트 내 인증 스킴+공백+자격증명 패턴(Bearer / Basic / Digest / OAuth / AWS4 / 고엔트로피 Token) 마스킹
  sanitized = replaceFreeTextBearerLinear(sanitized);
  sanitized = replaceFreeTextBasicLinear(sanitized);
  sanitized = replaceFreeTextParamSchemeLinear(
    sanitized,
    FREE_TEXT_DIGEST_ANCHOR_REGEX,
    'digest',
    'Digest ',
    DIGEST_FIRST_PARAM_KEY_SET,
    (params, matchStart) =>
      !isPrecededByChallengeHeader(sanitized, matchStart) ||
      params.some((p) => DIGEST_CLIENT_CRED_KEY_SET.has(p.key.toLowerCase())),
  );
  sanitized = replaceFreeTextParamSchemeLinear(
    sanitized,
    FREE_TEXT_OAUTH_ANCHOR_REGEX,
    'oauth',
    'OAuth ',
    undefined,
    (params) => params.some((p) => p.key.toLowerCase().startsWith('oauth_')),
  );
  sanitized = replaceFreeTextParamSchemeLinear(
    sanitized,
    FREE_TEXT_AWS4_ANCHOR_REGEX,
    'aws4-hmac-sha256',
    'AWS4-HMAC-SHA256 ',
    AWS4_FIRST_PARAM_KEY_SET,
    (params) =>
      params.some((p) => {
        const k = p.key.toLowerCase();
        return k === 'credential' || k === 'signature';
      }),
  );
  sanitized = sanitized.replace(FREE_TEXT_TOKEN_REGEX, (match, _ws: string, rawToken: string) => {
    const [candidate, suffix] = splitTrailingChars(rawToken, '.');
    return isLikelyStandaloneToken(candidate) ? `Token [REDACTED]${suffix}` : match;
  });

  // 7) 일반 및 다중 직렬화 key=value / key:value 마스킹 (닫히지 않은 경계 조각 포함)
  sanitized = replacePlainSensitiveKvLinear(sanitized);

  // 8) 한국투자증권 계좌번호(8자리-2자리, 예: 50123456-01) 패턴 마스킹
  sanitized = sanitized.replace(/\b\d{8}-\d{2}\b/g, '[REDACTED]');

  // 9) 잔여 다중 쿼리스트링 파라미터(?a=b&c=d) 제거(직렬화 깊이 경계 보존)
  sanitized = stripResidualQuerystringLinear(sanitized);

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
