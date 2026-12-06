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
const DOUBLE_ESCAPED_QUOTE_VALUE_STEP_REGEX =
  /\\\\\\"(?![ \t\r\n]*(?:\\"|[,}\]]|$))(?:[^"\\\r\n]|\\\\(?![\\"])|\\(?![\\"]))*\\\\\\"/y;
const ESCAPED_QUOTE_VALUE_STEP_REGEX = new RegExp(ESCAPED_QUOTE_VALUE_PATTERN, 'y');
const DOUBLE_QUOTE_VALUE_STEP_REGEX = new RegExp(DOUBLE_QUOTE_VALUE_PATTERN, 'y');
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
const AUTH_SINGLE_TOKEN_STEP_REGEX = new RegExp(AUTH_SINGLE_TOKEN_PATTERN, 'y');

// 다중 토큰 스킴 추가 토큰: 인용 값 및 Base64 후행 패딩(={0,2}) 허용, key=val 로그 필드는 선행 lookahead로 보존(닫는 인용 경계는 값 시작에서 제외)
const AUTH_MULTI_EXTRA_TOKEN_PATTERN = `(?:${ESCAPED_QUOTE_VALUE_PATTERN}|${DOUBLE_QUOTE_VALUE_PATTERN}|${SINGLE_QUOTE_VALUE_PATTERN}|(?![A-Za-z][A-Za-z0-9_.-]*${HWS_STAR}=(?:[^=\\s,;'"&}\\]\\)\\r\\n\\\\]|"(?![ \\t\\r\\n]*(?:[,}\\]]|$))|'(?![ \\t\\r\\n]*(?:[,;}\\]]|$))(?![ \\t]*[\\r\\n])))[^\\s,;'"&}\\]\\)\\r\\n\\\\=]+={0,2})`;
const AUTH_MULTI_EXTRA_TOKEN_STEP_REGEX = new RegExp(
  `(${HWS_PLUS})(${AUTH_MULTI_EXTRA_TOKEN_PATTERN})`,
  'y',
);

export const MAX_REDACT_INPUT_LENGTH = 8_192;
export const REDACT_BOUNDARY_SLACK_LENGTH = 1_024;

const JSON_STRING_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*"`,
  'gi',
);

const UNCLOSED_JSON_STRING_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*"(?:\\\\.|[^"\\\\])*\\\\?$`,
  'gi',
);

const ESCAPED_JSON_STRING_KV_REGEX = new RegExp(
  `\\\\"(${SENSITIVE_FIELD_PATTERN})\\\\"[ \\t]*:[ \\t]*\\\\"${ESCAPED_QUOTE_BODY_PATTERN}(?:\\\\"|\\\\\\\\(?=")|(?=")|(?:\\\\\\\\)?\\\\?(?=\\r|\\n|$))`,
  'gi',
);

const SINGLE_QUOTED_KV_REGEX = new RegExp(
  `'(${SENSITIVE_FIELD_PATTERN})'[ \\t]*:[ \\t]*${SINGLE_QUOTE_VALUE_PATTERN}`,
  'gi',
);

const JSON_PRIMITIVE_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_PATTERN})"\\s*:\\s*(?!null\\b|true\\b|false\\b)(-?\\d+(?:\\.\\d+)?)`,
  'gi',
);

// 5a/5d) Authorization / Proxy-Authorization 고정 키워드 앵커 + 스킴 스티키 스텝(R7-M1·R7-M2)
const AUTH_HEADER_KEY_ANCHOR_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${AUTH_HEADER_KEY_PATTERN})`,
  'gi',
);
const KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX = new RegExp(KNOWN_REPEATABLE_AUTH_SCHEMES, 'iy');
const PARAM_LIST_AUTH_SCHEME_STEP_REGEX = new RegExp(PARAM_LIST_AUTH_SCHEMES, 'iy');
const AUTH_SCHEME_STEP_REGEX = new RegExp(AUTH_SCHEME_PATTERN, 'y');

// 5b) 공백 다중 토큰 스킴(ApiKey id secret, HMAC-SHA256 appId ts nonce sig 등) — 스킴별 필수 인수·후속 문맥 안전 검증
const AUTH_HEADER_MULTI_TOKEN_KV_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${AUTH_HEADER_KEY_PATTERN})${HWS_STAR}[:=]${HWS_STAR}(?:${KNOWN_REPEATABLE_AUTH_SCHEMES}${HWS_PLUS})?(${MULTI_TOKEN_AUTH_SCHEMES})${HWS_PLUS}${AUTH_SINGLE_TOKEN_PATTERN}((?:${HWS_PLUS}${AUTH_MULTI_EXTRA_TOKEN_PATTERN}){0,5})`,
  'gi',
);

// 5c) 단일 토큰 스킴(Bearer/Basic/Token/DPoP/Negotiate/NTLM/JWT+DPoP 등, 중복 스킴 허용) — 내부 '=' 토큰 뒤 ', status=401' 보존
const AUTH_HEADER_SINGLE_KV_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${AUTH_HEADER_KEY_PATTERN})${HWS_STAR}[:=]${HWS_STAR}(?:${KNOWN_REPEATABLE_AUTH_SCHEMES}${HWS_PLUS})?(?:${SINGLE_TOKEN_AUTH_SCHEMES})${HWS_PLUS}${AUTH_SINGLE_TOKEN_PATTERN}`,
  'gi',
);

const PLAIN_KV_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${SENSITIVE_FIELD_PATTERN})${HWS_STAR}[:=]${HWS_STAR}(?:\\[REDACTED\\]|${ESCAPED_QUOTE_VALUE_PATTERN}|${DOUBLE_QUOTE_VALUE_PATTERN}|${SINGLE_QUOTE_VALUE_PATTERN}|[^\\s,;'"&}\\]\\)\\r\\n\\\\]+(?:\\\\(?:"|\\\\)[^\\s,;'"&}\\]\\)\\r\\n\\\\]*)*)`,
  'gi',
);

const UNCLOSED_PLAIN_KV_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}(${SENSITIVE_FIELD_PATTERN})${HWS_STAR}[:=]${HWS_STAR}(?:\\\\"(?![ \\t\\r\\n]*(?:[,}\\]:]|\\\\[rnt]|$))${ESCAPED_QUOTE_BODY_PATTERN}|"(?![ \\t\\r\\n]*(?:[,}\\]:]|$))(?:\\\\.|[^"\\\\])*|'(?![ \\t\\r\\n]*(?:[,;}\\]:]|$))(?![ \\t]*[\\r\\n])(?:\\\\.|[^'\\\\])*)(?:\\\\\\\\)?\\\\?$`,
  'gi',
);

// HTTP obs-fold(\r?\n[ \t]+), JSON 이스케이프 \t, 중복 스킴(Bearer Bearer) 및 인용/이스케이프 인용 Bearer 토큰 허용
const BEARER_WS_PATTERN = `(?:${HWS_PLUS}|\\r?\\n[ \\t]+)`;
const FREE_TEXT_BEARER_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}Bearer${BEARER_WS_PATTERN}(?:Bearer${BEARER_WS_PATTERN}){0,2}(?:\\\\"(?![ \\t\\r\\n]*(?:[,}\\]:]|\\\\[rnt]|$))${ESCAPED_QUOTE_BODY_PATTERN}\\\\"|"(?![ \\t\\r\\n]*(?:[,}\\]:]|$))(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+"|'(?![ \\t\\r\\n]*(?:[,;}\\]:]|$))(?![ \\t]*[\\r\\n])(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])+'|[A-Za-z0-9._~+/%-]+(?:=[A-Za-z0-9._~+/%-]*)*)`,
  'gi',
);

const FREE_TEXT_BASIC_REGEX = new RegExp(
  `${SCHEME_START_BOUNDARY}Basic(${HWS_PLUS})(?:Basic${HWS_PLUS}){0,2}(\\\\"(?![ \\t\\r\\n]*(?:[,}\\]:]|\\\\[rnt]|$))${ESCAPED_QUOTE_BODY_PATTERN}\\\\"|"(?![ \\t\\r\\n]*(?:[,}\\]:]|$))(?:\\\\[^\\r\\n]|[^"\\\\\\r\\n])+"|'(?![ \\t\\r\\n]*(?:[,;}\\]:]|$))(?![ \\t]*[\\r\\n])(?:\\\\[^\\r\\n]|[^'\\\\\\r\\n])+'|[^\\s,;'"&}\\]\\)\\r\\n\\\\]+)`,
  'gi',
);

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
 * `text[pos]` 직전에 연속된 백슬래시 개수가 짝수인지 판정한다.
 * (`\t`, `\r`, `\n` 등이 실제 이스케이프 시퀀스인지 리터럴 역슬래시 뒤 문자인지 판별)
 */
function hasEvenPrecedingBackslashes(text: string, pos: number): boolean {
  let count = 0;
  let i = pos - 1;
  while (i >= 0 && text.charCodeAt(i) === 92 /* '\\' */) {
    count += 1;
    i -= 1;
  }
  return count % 2 === 0;
}

/**
 * `pos`에서 수평 공백(`' '`, `'\t'`) 및 JSON 이스케이프 탭(`\t`, 짝수 선행 백슬래시)을
 * 역추적 없이 단방향 O(k)으로 끝까지 소비한다(R7-M1).
 */
function skipHws(text: string, pos: number): number {
  let i = pos;
  const len = text.length;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 32 /* ' ' */ || ch === 9 /* '\t' */) {
      i += 1;
      continue;
    }
    if (
      ch === 92 /* '\\' */ &&
      i + 1 < len &&
      text.charCodeAt(i + 1) === 116 /* 't' */ &&
      (i === pos ? hasEvenPrecedingBackslashes(text, i) : true)
    ) {
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * 파라미터 목록 구분자(선택 BWS + `,`/`;` + 연속 `,`/`;`/BWS)를 역추적 없이 소비한다.
 * 구분자가 없으면 `-1`을 반환한다.
 */
function skipParamListSeparator(text: string, pos: number): number {
  let i = skipHws(text, pos);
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
    if (ch === 92 /* '\\' */ && i + 1 < len && text.charCodeAt(i + 1) === 116 /* 't' */) {
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * 커스텀 스킴 첫 파라미터의 오른쪽 공백만 있는 `<lhs>= <rhs>` 형태에서
 * `<lhs>=`가 단일 `=` 패딩 Base64 단일 토큰(`dXNlcjpzZWNyZXQ=`, `czpzcmg=` 등)인지 판정한다(R7-M2).
 */
function isLikelyBase64PaddedSingleToken(lhs: string): boolean {
  if (lhs.length < 3 || (lhs.length + 1) % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/_-]+$/.test(lhs)) return false;
  if (isCanonicalRfc7617Base64(lhs)) return true;
  if (lhs.length < 7) return false;
  if (/[+/]/.test(lhs)) return true;
  // 일반 파라미터 키(소문자/snake/kebab 또는 lowerCamelCase 식별자)는 Base64 단일 토큰으로 오인하지 않는다.
  if (/^[a-z][a-z0-9_-]*$/.test(lhs) || /^[a-z]+(?:[A-Z][a-z0-9]*){1,3}$/.test(lhs)) {
    return false;
  }
  const hasLower = /[a-z]/.test(lhs);
  const hasUpper = /[A-Z]/.test(lhs);
  const hasDigit = /\d/.test(lhs);
  if (hasDigit && (hasLower || hasUpper)) return true;
  if (hasLower && hasUpper) {
    let transitions = 0;
    for (let i = 1; i < lhs.length; i += 1) {
      const prevUpper = lhs.charCodeAt(i - 1) >= 65 && lhs.charCodeAt(i - 1) <= 90;
      const currUpper = lhs.charCodeAt(i) >= 65 && lhs.charCodeAt(i) <= 90;
      if (prevUpper !== currUpper) transitions += 1;
    }
    if (transitions >= 3) return true;
  }
  return false;
}

/**
 * `pos`(이미 `skipHws` 완료, 첫 문자가 수평 공백이 아님이 보장됨)에서 파라미터 값을
 * 상호 배타적 1회 판정으로 스캔한다(실패 경로 역추적 0건, R7-M1).
 */
function scanAuthParamValue(
  text: string,
  pos: number,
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
    if (pos + 1 >= len) return null;
    const next = text.charCodeAt(pos + 1);
    if ((next === 114 /* 'r' */ || next === 110 /* 'n' */) && hasEvenPrecedingBackslashes(text, pos)) {
      return { kind: 'empty', end: pos };
    }
    // 이중 직렬화 JSON 내부 값(`\\\"...\\\"`) 지원(R7-M2)
    if (
      next === 92 /* '\\' */ &&
      pos + 3 < len &&
      text.charCodeAt(pos + 2) === 92 &&
      text.charCodeAt(pos + 3) === 34 /* '"' */
    ) {
      DOUBLE_ESCAPED_QUOTE_VALUE_STEP_REGEX.lastIndex = pos;
      if (DOUBLE_ESCAPED_QUOTE_VALUE_STEP_REGEX.exec(text)) {
        return { kind: 'quoted', end: DOUBLE_ESCAPED_QUOTE_VALUE_STEP_REGEX.lastIndex };
      }
      return null;
    }
    if (next === 34 /* '"' */) {
      ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
      if (ESCAPED_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) {
        return { kind: 'empty', end: pos };
      }
      ESCAPED_QUOTE_VALUE_STEP_REGEX.lastIndex = pos;
      if (ESCAPED_QUOTE_VALUE_STEP_REGEX.exec(text)) {
        return { kind: 'quoted', end: ESCAPED_QUOTE_VALUE_STEP_REGEX.lastIndex };
      }
      return null;
    }
    return null;
  }
  if (ch === 34 /* '"' */) {
    DOUBLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
    if (DOUBLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) {
      return { kind: 'empty', end: pos };
    }
    DOUBLE_QUOTE_VALUE_STEP_REGEX.lastIndex = pos;
    if (DOUBLE_QUOTE_VALUE_STEP_REGEX.exec(text)) {
      return { kind: 'quoted', end: DOUBLE_QUOTE_VALUE_STEP_REGEX.lastIndex };
    }
    return null;
  }
  if (ch === 39 /* '\'' */) {
    SINGLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.lastIndex = pos;
    if (SINGLE_QUOTE_CLOSING_BOUNDARY_STEP_REGEX.exec(text)) {
      return { kind: 'empty', end: pos };
    }
    SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex = pos;
    if (SINGLE_QUOTE_VALUE_STEP_REGEX.exec(text)) {
      return { kind: 'quoted', end: SINGLE_QUOTE_VALUE_STEP_REGEX.lastIndex };
    }
    return null;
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
    const afterWs = skipHws(text, segEnd);
    if (afterWs < len && text.charCodeAt(afterWs) === 61 /* '=' */) {
      break;
    }
    end = segEnd;
  }
  return { kind: 'unquoted', end };
}

/**
 * RFC 9110 §11.2 BWS 인증 파라미터 목록을 단방향 O(N) 스티키 루프로 스캔한다(R7-M1·R7-M2).
 * 실패 경로에서도 공백을 단 한 번도 되돌아가 재탐색하지 않는다.
 */
function scanBwsAuthParamList(
  text: string,
  start: number,
  options?: {
    firstKeyAllowSet?: ReadonlySet<string>;
    disambiguateCustomRightBws?: boolean;
  },
): ScanAuthParamListResult {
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

  const eqPos = skipHws(text, firstKeyEnd);
  if (eqPos >= text.length || text.charCodeAt(eqPos) !== 61 /* '=' */) {
    return { ok: false, furthestPos: eqPos, firstKey };
  }

  const valStart = skipHws(text, eqPos + 1);
  const firstVal = scanAuthParamValue(text, valStart);
  if (!firstVal) {
    return { ok: false, furthestPos: valStart, firstKey };
  }

  // 커스텀 스킴 첫 파라미터의 오른쪽 공백만 있는 `<lhs>= <rhs>` 형태에서 Base64 패딩 토큰 + 로그 꼬리 오손을 방지한다(R7-M2).
  if (options?.disambiguateCustomRightBws) {
    const hasLeftBws = eqPos > firstKeyEnd;
    const hasRightBws = valStart > eqPos + 1;
    if (!hasLeftBws && hasRightBws) {
      if (isLikelyBase64PaddedSingleToken(firstKey)) {
        return { ok: false, furthestPos: valStart, firstKey };
      }
      if (firstVal.kind === 'unquoted') {
        const rawVal = text.slice(valStart, firstVal.end);
        const eqIdx = rawVal.indexOf('=');
        if (eqIdx > 0 && eqIdx < rawVal.length - 1) {
          const rhsKey = rawVal.slice(0, eqIdx).toLowerCase();
          if (NON_AUTH_LOG_METADATA_KEY_SET.has(rhsKey) || isSensitiveFieldName(rhsKey)) {
            return { ok: false, furthestPos: valStart, firstKey };
          }
        }
      }
    }
  }

  const params: ScannedAuthParam[] = [
    { sep: '', raw: text.slice(start, firstVal.end), key: firstKey },
  ];
  let end = firstVal.end;

  while (end < text.length) {
    const nextKeyStart = skipParamListSeparator(text, end);
    if (nextKeyStart < 0) break;

    PARAM_KEY_STEP_REGEX.lastIndex = nextKeyStart;
    const nextKeyMatch = PARAM_KEY_STEP_REGEX.exec(text);
    if (!nextKeyMatch) break;
    const nextKey = nextKeyMatch[0];
    const nextKeyEnd = PARAM_KEY_STEP_REGEX.lastIndex;

    const nextEqPos = skipHws(text, nextKeyEnd);
    if (nextEqPos >= text.length || text.charCodeAt(nextEqPos) !== 61 /* '=' */) {
      break;
    }

    const nextValStart = skipHws(text, nextEqPos + 1);
    const nextVal = scanAuthParamValue(text, nextValStart);
    if (!nextVal) break;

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
 * 단방향 선형 스캐너로 마스킹한다(R7-M1·R7-M2).
 */
function replaceAuthHeaderKvLinear(text: string, mode: 'param' | 'custom'): string {
  AUTH_HEADER_KEY_ANCHOR_REGEX.lastIndex = 0;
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

    const sepPos = skipHws(text, keyEnd);
    if (sepPos >= text.length) {
      cursor = sepPos;
      continue;
    }
    const sepCh = text.charCodeAt(sepPos);
    if (sepCh !== 58 /* ':' */ && sepCh !== 61 /* '=' */) {
      cursor = keyEnd;
      continue;
    }

    const schemeStart = skipHws(text, sepPos + 1);
    let paramStart = -1;

    if (mode === 'param') {
      // 1) 중복 스킴 오설정(예: Bearer Digest ..., Digest Digest ...) 우선 시도
      KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
      if (KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.exec(text)) {
        const s1End = KNOWN_REPEATABLE_AUTH_SCHEME_STEP_REGEX.lastIndex;
        const s2Start = skipHws(text, s1End);
        if (s2Start > s1End) {
          PARAM_LIST_AUTH_SCHEME_STEP_REGEX.lastIndex = s2Start;
          if (PARAM_LIST_AUTH_SCHEME_STEP_REGEX.exec(text)) {
            const s2End = PARAM_LIST_AUTH_SCHEME_STEP_REGEX.lastIndex;
            const pStart = skipHws(text, s2End);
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
          const pStart = skipHws(text, s1End);
          if (pStart > s1End) {
            paramStart = pStart;
          }
        }
      }
    } else {
      AUTH_SCHEME_STEP_REGEX.lastIndex = schemeStart;
      if (AUTH_SCHEME_STEP_REGEX.exec(text)) {
        const s1End = AUTH_SCHEME_STEP_REGEX.lastIndex;
        const pStart = skipHws(text, s1End);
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
    });
    if (scanned.ok) {
      out += text.slice(lastWritten, matchStart);
      out += redactScannedAuthParamList(scanned.params, `${key}=`, true);
      lastWritten = scanned.end;
      cursor = scanned.end;
      continue;
    }

    AUTH_SINGLE_TOKEN_STEP_REGEX.lastIndex = paramStart;
    if (AUTH_SINGLE_TOKEN_STEP_REGEX.exec(text)) {
      const tokEnd = AUTH_SINGLE_TOKEN_STEP_REGEX.lastIndex;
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
 * 자유 텍스트 내 `Digest` / `OAuth` / `AWS4-HMAC-SHA256` 파라미터 목록을
 * 단일 선형 순회(앵커 + 단방향 스캐너, 스캔 끝 위치로 커서 전진)로 마스킹한다(R7-M1).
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
  let out = '';
  let lastWritten = 0;
  let cursor = 0;

  while (cursor < text.length) {
    anchorRegex.lastIndex = cursor;
    const m = anchorRegex.exec(text);
    if (!m) break;

    const matchStart = m.index;
    const afterScheme = anchorRegex.lastIndex;
    const paramStart = skipHws(text, afterScheme);
    if (paramStart === afterScheme) {
      cursor = afterScheme;
      continue;
    }

    const scanned = scanBwsAuthParamList(text, paramStart, { firstKeyAllowSet });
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

  // 4) JSON 키-값(닫히지 않은 경계 조각·이스케이프 JSON·단일 따옴표 키 포함) 우선 마스킹
  sanitized = sanitized
    .replace(JSON_STRING_KV_REGEX, '"$1":"[REDACTED]"')
    .replace(UNCLOSED_JSON_STRING_KV_REGEX, '"$1":"[REDACTED]"')
    .replace(ESCAPED_JSON_STRING_KV_REGEX, '\\"$1\\":\\"[REDACTED]\\"')
    .replace(SINGLE_QUOTED_KV_REGEX, "'$1':'[REDACTED]'")
    .replace(JSON_PRIMITIVE_KV_REGEX, '"$1":"[REDACTED]"');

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
    )
    .replace(AUTH_HEADER_SINGLE_KV_REGEX, '$1=[REDACTED]');
  sanitized = replaceAuthHeaderKvLinear(sanitized, 'custom');

  // 6) 자유 텍스트 내 인증 스킴+공백+자격증명 패턴(Bearer / Basic / Digest / OAuth / AWS4 / 고엔트로피 Token) 마스킹
  sanitized = sanitized
    .replace(FREE_TEXT_BEARER_REGEX, 'Bearer [REDACTED]')
    .replace(FREE_TEXT_BASIC_REGEX, (match, _ws: string, rawToken: string) => {
      // 인용/이스케이프 인용 형태(`Basic "dXNlcjpzZWNyZXQ="`, `Basic 'dXNlcjpzZWNyZXQ='`, `Basic \"...\"`) 언래핑
      if (rawToken.startsWith('\\"') && rawToken.endsWith('\\"') && rawToken.length >= 4) {
        const inner = rawToken.slice(2, -2);
        return isLikelyBasicCredential(inner) ? 'Basic [REDACTED]' : match;
      }
      if (
        ((rawToken.startsWith('"') && rawToken.endsWith('"')) ||
          (rawToken.startsWith("'") && rawToken.endsWith("'"))) &&
        rawToken.length >= 2
      ) {
        const inner = rawToken.slice(1, -1);
        return isLikelyBasicCredential(inner) ? 'Basic [REDACTED]' : match;
      }

      // 1) 문장 끝 구두점(.?!)은 역방향 O(k)로 분리한다(콜론 없는 토큰 한정).
      let candidate = rawToken;
      let suffix = '';
      if (!candidate.includes(':')) {
        [candidate, suffix] = splitTrailingChars(candidate, '.?!');
        return isLikelyBasicCredential(candidate) ? `Basic [REDACTED]${suffix}` : match;
      }

      // 2) 후행 단독 콜론(`Rejected Basic dXNlcjpzZWNyZXQ=: invalid password` vs `Basic synth_api_key:`) 처리
      if (candidate.endsWith(':') && candidate.indexOf(':') === candidate.length - 1) {
        const withoutColon = candidate.slice(0, -1);
        if (isLikelyBasicCredential(withoutColon)) {
          return 'Basic [REDACTED]:';
        }
        return isLikelyBasicCredential(candidate) ? 'Basic [REDACTED]' : match;
      }

      return isLikelyBasicCredential(candidate) ? 'Basic [REDACTED]' : match;
    });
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
