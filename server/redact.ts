/**
 * 전역 공용 민감정보 마스킹 유틸리티 (`server/redact.ts`).
 *
 * 웹훅 URL(경로 내 시크릿 토큰·쿼리 파라미터·자격증명), `Bearer ...` 토큰,
 * 한국투자증권(KIS) `appkey`/`appsecret`/`access_token`/`approval_key`/계좌번호(`CANO`/`ACNT_PRDT_CD`) 패턴 및
 * 환경변수/주입 시크릿 값을 로그·에러·알림·`/api/state` 스냅샷에서 완전히 제거한다.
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

const SENSITIVE_FIELD_NAMES =
  'appkey|appsecret|secretkey|kis_app_key|kis_app_secret|authorization|access_token|approval_key|kis_ws_approval_key|cano|kis_cano|acnt_prdt_cd|kis_acnt_prdt_cd|hts_id|kis_hts_id|cust_id|webhook_url|gon_stock_alert_webhook_url|bot_token|api_key|client_secret';

const JSON_KV_REGEX = new RegExp(
  `"(${SENSITIVE_FIELD_NAMES})"\\s*:\\s*"[^"]*"`,
  'gi',
);

const PLAIN_KV_REGEX = new RegExp(
  `\\b(${SENSITIVE_FIELD_NAMES})\\s*[:=]\\s*(?:"[^"]*"|'[^']*'|[^\\s,;'"&}\\])]+)`,
  'gi',
);

/**
 * 입력 문자열에서 민감 자격증명·웹훅 URL 토큰·쿼리스트링·계좌번호·Bearer 토큰을 마스킹한다.
 */
export function redactSensitive(
  text: string,
  extraSecrets: readonly (string | undefined | null)[] = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!text) return text;
  let sanitized = text;

  const envCano = env.KIS_CANO?.trim() ?? '';
  const envPrdt = env.KIS_ACNT_PRDT_CD?.trim() ?? '';
  const combinedAccountSecrets =
    envCano && envPrdt ? [`${envCano}-${envPrdt}`, `${envCano}${envPrdt}`] : [];

  const envSecrets: (string | undefined)[] = ENV_SECRET_KEYS.map((k) => env[k]);
  const candidates = [...combinedAccountSecrets, ...envSecrets, ...extraSecrets]
    .filter((secret): secret is string => typeof secret === 'string' && secret.trim().length >= 3)
    .map((secret) => secret.trim())
    .sort((a, b) => b.length - a.length);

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

  // 4) Bearer 토큰 패턴 마스킹
  sanitized = sanitized.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]');

  // 5) JSON 키-값 및 key=value / key:value 민감 파라미터 마스킹
  sanitized = sanitized
    .replace(JSON_KV_REGEX, '"$1":"[REDACTED]"')
    .replace(PLAIN_KV_REGEX, '$1=[REDACTED]');

  // 6) 한국투자증권 계좌번호(8자리-2자리, 예: 50123456-01) 패턴 마스킹
  sanitized = sanitized.replace(/\b\d{8}-\d{2}\b/g, '[REDACTED]');

  // 7) 잔여 다중 쿼리스트링 파라미터(?a=b&c=d) 제거
  sanitized = sanitized.replace(/\?[A-Za-z0-9_.-]+=[^\s"'<>#]+/g, '');

  return sanitized;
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
