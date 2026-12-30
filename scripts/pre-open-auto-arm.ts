/**
 * 평일 장전(08:40 KST) KIS 모의 전용 결정론적 HTTP-only 자동 무장 스크립트 (`scripts/pre-open-auto-arm.ts`).
 *
 * 핵심 불변식 (10대 가드레일 준수):
 * 1. HTTP-only · SIGBUS 원천 차단: `node:sqlite`·`better-sqlite3`·`server/db`·`server/store`를
 *    직접·간접(전이적 배럴 import 포함) 절대 로드하지 않는다.
 * 2. 루프백 강제 및 요청별 타임아웃: 오직 `http://127.0.0.1:<port>` 루프백 Origin만 허용하며,
 *    모든 HTTP 요청에 `AbortSignal.timeout`과 `redirect: 'error'`를 강제한다.
 * 3. KRX 거래일 및 시각 창 Fail-Closed:
 *    - 달력 만료(`!checkCalendarFreshness(day).fresh`) -> `CALENDAR_STALE` (`exit 1`, HTTP `0건`)
 *    - 비거래일(`!isKrxTradingDay(day)`) -> `SKIPPED_NON_TRADING_DAY` (`exit 0`, HTTP `0건`)
 *    - KST `[08:35:00, 08:55:00)` 범위 밖 -> `OUTSIDE_PRE_OPEN_WINDOW` (`exit 1`, HTTP `0건`)
 * 4. 사전·인증·무장·사후 4단계 검증:
 *    - `GET /api/state` 7대 사전 검증 -> `POST /api/kis/check` -> 최신 `expectedRevision` 재조회 ->
 *      `POST /api/autopilot/arm` (`requirePaperAccount: true`, `expectedExecutionMode: 'live_paper'`,
 *      `requirePreOpenWindow: true` 필수 전송; 시각 창 내 `409 REVISION_CONFLICT`만 최대 1회 제한 재시도) ->
 *      사후 `GET /api/state` 실효 검증(`ARMED_READY` `exit 0` vs 매수 차단 `ARMED_DEGRADED` `exit 1`).
 * 5. 보안 출력 불변식: 구조화 JSON 출력에 계좌번호, 잔고 금액, 앱키, 시크릿, 토큰 원문을 절대 포함하지 않는다.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCalendarFreshness, isKrxTradingDay } from '../shared/krx-calendar.ts';
import { redactSensitive, redactSensitiveValue } from '../server/redact.ts';

export const DEFAULT_AUTO_ARM_BASE_URL = 'http://127.0.0.1:4304';
export const PRE_OPEN_WINDOW_START_MS = (8 * 3_600 + 35 * 60) * 1_000; // 08:35:00.000 KST
export const PRE_OPEN_WINDOW_END_MS = (8 * 3_600 + 55 * 60) * 1_000; // 08:55:00.000 KST

const DEFAULT_STATE_TIMEOUT_MS = 5_000;
const DEFAULT_KIS_CHECK_TIMEOUT_MS = 20_000;
const DEFAULT_ARM_TIMEOUT_MS = 25_000;
/** `state.orders` 최대 보관 상한(10,000건) 및 `events`(1,000건) 포함 `/api/state` 응답을 여유 있게 수용하는 상한(16 MiB). */
export const MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;
const KST_OFFSET_MS = 9 * 3_600_000;

export type PreOpenAutoArmStatus =
  | 'ARMED_READY'
  | 'ARMED_DEGRADED'
  | 'ARM_OUTCOME_UNKNOWN'
  | 'SKIPPED_NON_TRADING_DAY'
  | 'CALENDAR_STALE'
  | 'OUTSIDE_PRE_OPEN_WINDOW'
  | 'INVALID_BASE_URL'
  | 'INVALID_CLOCK'
  | 'INVALID_CLI_ARGS'
  | 'PRECHECK_FAILED'
  | 'KIS_CHECK_FAILED'
  | 'ARM_REJECTED'
  | 'POST_ARM_VERIFICATION_FAILED'
  | 'HTTP_ERROR';

export interface PreOpenAutoArmResult {
  event: 'pre_open_auto_arm';
  ok: boolean;
  exitCode: 0 | 1;
  status: PreOpenAutoArmStatus;
  day: string;
  kstTime: string;
  httpRequests: number;
  armAttempts: number;
  revision: number | null;
  phase: string | null;
  armed: boolean | null;
  ledgerBuyAllowed: boolean | null;
  protectiveOnlyLatch: boolean | null;
  baselineUnverified: boolean | null;
  subscribedCount: number | null;
  candidateCount: number | null;
  reasonCode?: string;
  degradedReasons?: string[];
  detail: string;
}

export interface PreOpenAutoArmOptions {
  baseUrl?: string;
  nowMs?: number;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  fetchImpl?: typeof globalThis.fetch;
  stateTimeoutMs?: number;
  kisCheckTimeoutMs?: number;
  armTimeoutMs?: number;
  logFn?: (jsonLine: string) => void;
}

interface KstClockSnapshot {
  day: string;
  kstTime: string;
  msOfDay: number;
}

/**
 * Epoch 밀리초를 KST(`Asia/Seoul`, UTC+09:00) 기준 일자(`YYYY-MM-DD`), 시각(`HH:MM:SS`), 일중 경과 ms로 변환한다.
 */
export function formatKstClock(nowMs: number): KstClockSnapshot | null {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs <= 0) {
    return null;
  }
  const shifted = new Date(nowMs + KST_OFFSET_MS);
  if (!Number.isFinite(shifted.getTime())) {
    return null;
  }
  const iso = shifted.toISOString();
  const day = iso.slice(0, 10);
  const kstTime = iso.slice(11, 19);
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  const millis = shifted.getUTCMilliseconds();
  const msOfDay = ((hours * 3_600 + minutes * 60 + seconds) * 1_000) + millis;
  return { day, kstTime, msOfDay };
}

/**
 * API 기본 URL이 자격증명·경로·쿼리 없는 순수 IPv4 루프백(`http://127.0.0.1:<port>`)인지 검증한다.
 */
export function assertLoopbackBaseUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('루프백 기본 URL이 비어 있습니다.');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('유효하지 않은 기본 URL 형식입니다.');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('루프백 자동 무장 클라이언트는 http://127.0.0.1:<port>만 허용합니다.');
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new Error('호스트는 반드시 127.0.0.1 루프백으로 고정되어야 합니다.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('기본 URL에 자격증명을 포함할 수 없습니다.');
  }
  if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('기본 URL에 하위 경로·쿼리·해시를 포함할 수 없습니다.');
  }
  const portNum = Number(parsed.port);
  if (!parsed.port || !Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
    throw new Error('유효한 루프백 포트 번호(1~65535)가 필요합니다.');
  }
  return parsed.origin;
}

/**
 * 진단 문자열에서 시크릿·토큰·계좌번호·원화 잔고 금액 패턴을 완전히 제거한다.
 */
export function sanitizeAutoArmText(raw: string): string {
  const step1 = redactSensitive(String(raw ?? ''));
  const step2 = step1
    .replace(/\b\d{8}-\d{2}\b/g, '[REDACTED_ACCOUNT]')
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\s*원)?\b/g, '[REDACTED_AMOUNT]')
    .replace(/\b\d+\s*원/g, '[REDACTED_AMOUNT]')
    .replace(
      /\b(?:cash|equity|totalEquity|baselineEquity|currentEquity|balance|drawdown|pnlAmount)\s*[:=]\s*[-+]?[\d,]+(?:\.\d+)?/gi,
      '[REDACTED_BALANCE]',
    )
    .replace(/\b\d{7,}\b/g, '[REDACTED_NUMBER]')
    .replace(/\b(?:appKey|appSecret|secret|token|authorization|cano)\s*[:=]\s*\S+/gi, '[REDACTED_SECRET]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]');
  return step2.length > 240 ? `${step2.slice(0, 240)}...` : step2;
}

/**
 * 허용된 비민감 필드 화이트리스트만 추출하고 모든 문자열을 이중 마스킹하여 단일 행 JSON으로 직렬화한다.
 */
export function serializeSafeAutoArmResult(result: PreOpenAutoArmResult): string {
  const allowlisted: PreOpenAutoArmResult = {
    event: 'pre_open_auto_arm',
    ok: Boolean(result.ok),
    exitCode: result.exitCode === 0 ? 0 : 1,
    status: result.status,
    day: result.day,
    kstTime: result.kstTime,
    httpRequests: result.httpRequests,
    armAttempts: result.armAttempts,
    revision: typeof result.revision === 'number' && Number.isInteger(result.revision) ? result.revision : null,
    phase: typeof result.phase === 'string' ? sanitizeAutoArmText(result.phase) : null,
    armed: typeof result.armed === 'boolean' ? result.armed : null,
    ledgerBuyAllowed: typeof result.ledgerBuyAllowed === 'boolean' ? result.ledgerBuyAllowed : null,
    protectiveOnlyLatch:
      typeof result.protectiveOnlyLatch === 'boolean' ? result.protectiveOnlyLatch : null,
    baselineUnverified:
      typeof result.baselineUnverified === 'boolean' ? result.baselineUnverified : null,
    subscribedCount:
      typeof result.subscribedCount === 'number' && Number.isInteger(result.subscribedCount)
        ? result.subscribedCount
        : null,
    candidateCount:
      typeof result.candidateCount === 'number' && Number.isInteger(result.candidateCount)
        ? result.candidateCount
        : null,
    ...(result.reasonCode ? { reasonCode: sanitizeAutoArmText(result.reasonCode) } : {}),
    ...(Array.isArray(result.degradedReasons) && result.degradedReasons.length > 0
      ? { degradedReasons: result.degradedReasons.map((r) => sanitizeAutoArmText(r)) }
      : {}),
    detail: sanitizeAutoArmText(result.detail),
  };
  const redactedObj = redactSensitiveValue(allowlisted, []);
  return sanitizeAutoArmTextForJsonLine(JSON.stringify(redactedObj));
}

function sanitizeAutoArmTextForJsonLine(jsonLine: string): string {
  return redactSensitive(jsonLine)
    .replace(/\b\d{8}-\d{2}\b/g, '[REDACTED_ACCOUNT]')
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\s*원)?\b/g, '[REDACTED_AMOUNT]');
}

interface StateApiPayload {
  risk?: { halted?: unknown };
  connection?: {
    configured?: unknown;
    mode?: unknown;
    connected?: unknown;
    authentication?: { phase?: unknown };
  };
  paperRisk?: { unresolvedCount?: unknown };
  executionBuyHalt?: { locked?: unknown };
  autopilot?: {
    revision?: unknown;
    day?: unknown;
    armed?: unknown;
    phase?: unknown;
    haltReason?: unknown;
    wsMode?: unknown;
    protectiveOnlyLatch?: unknown;
    calendarFresh?: unknown;
    baselineUnverified?: unknown;
    policy?: { executionMode?: unknown };
    effectiveLimits?: { ledgerBuyAllowed?: unknown };
    lossLatch?: { locked?: unknown };
    signalBook?: {
      subscribedCodes?: unknown[];
      candidates?: unknown[];
    } | null;
    events?: Array<{
      day?: unknown;
      kind?: unknown;
      title?: unknown;
      detail?: unknown;
    }>;
    message?: unknown;
  };
}

interface PrecheckValidationFailure {
  ok: false;
  reasonCode: string;
  detail: string;
}

interface PrecheckValidationSuccess {
  ok: true;
  revision: number;
}

function validatePrecheckState(state: StateApiPayload | null): PrecheckValidationSuccess | PrecheckValidationFailure {
  if (!state || typeof state !== 'object') {
    return {
      ok: false,
      reasonCode: 'INVALID_STATE_PAYLOAD',
      detail: '/api/state 응답 형식이 유효하지 않습니다.',
    };
  }
  if (state.connection?.configured !== true) {
    return {
      ok: false,
      reasonCode: 'KIS_UNCONFIGURED',
      detail: 'KIS 모의 계좌 자격증명이 주입되지 않았습니다(connection.configured !== true).',
    };
  }
  if (state.connection?.mode !== 'paper') {
    return {
      ok: false,
      reasonCode: 'NON_PAPER_CONNECTION_MODE',
      detail: 'KIS 연결 모드가 paper가 아니어서 자동 무장을 즉시 차단했습니다.',
    };
  }
  if (state.autopilot?.policy?.executionMode !== 'live_paper') {
    return {
      ok: false,
      reasonCode: 'EXECUTION_MODE_NOT_LIVE_PAPER',
      detail: '자율 운용 실행 모드가 live_paper가 아니어서 자동 무장을 차단했습니다.',
    };
  }
  if (state.risk?.halted !== false) {
    return {
      ok: false,
      reasonCode: 'RISK_HALTED',
      detail: '전역 긴급정지(risk.halted)가 활성화되어 있어 자동 무장을 차단했습니다.',
    };
  }
  if (
    state.autopilot?.phase === 'halted' ||
    (state.autopilot?.haltReason !== null && state.autopilot?.haltReason !== undefined)
  ) {
    return {
      ok: false,
      reasonCode: 'AUTOPILOT_HALTED',
      detail:
        '자율 모의매매가 강제 정지(halted) 상태이므로 운영자 수동 점검·재가동 전에는 자동 무장을 차단합니다.',
    };
  }
  if (
    !state.executionBuyHalt ||
    typeof state.executionBuyHalt !== 'object' ||
    typeof state.executionBuyHalt.locked !== 'boolean'
  ) {
    return {
      ok: false,
      reasonCode: 'INVALID_STATE_PAYLOAD',
      detail: '/api/state 응답에 유효한 executionBuyHalt.locked 불리언 필드가 누락되어 Fail-Closed 차단합니다.',
    };
  }
  if (state.executionBuyHalt.locked === true) {
    return {
      ok: false,
      reasonCode: 'EXECUTION_BUY_HALT_LOCKED',
      detail: '포지션 소유자 원장 모순(executionBuyHalt.locked) 상태여서 자동 무장을 차단했습니다.',
    };
  }
  if (state.autopilot?.calendarFresh !== true) {
    return {
      ok: false,
      reasonCode: 'SERVER_CALENDAR_STALE',
      detail: '서버 자율 운용 달력 신선도(autopilot.calendarFresh)가 유효하지 않습니다.',
    };
  }
  if (
    !state.paperRisk ||
    typeof state.paperRisk !== 'object' ||
    typeof state.paperRisk.unresolvedCount !== 'number' ||
    !Number.isInteger(state.paperRisk.unresolvedCount) ||
    state.paperRisk.unresolvedCount < 0
  ) {
    return {
      ok: false,
      reasonCode: 'INVALID_STATE_PAYLOAD',
      detail: '/api/state 응답에 유효한 paperRisk.unresolvedCount 정수 필드가 누락되어 Fail-Closed 차단합니다.',
    };
  }
  if (state.paperRisk.unresolvedCount !== 0) {
    return {
      ok: false,
      reasonCode: 'UNRESOLVED_PAPER_ORDERS',
      detail: '미해결(unknown/sending) KIS 모의 주문이 존재하여 자동 무장을 차단했습니다.',
    };
  }
  const revision = state.autopilot?.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
    return {
      ok: false,
      reasonCode: 'INVALID_AUTOPILOT_REVISION',
      detail: '유효한 autopilot.revision 값을 확인하지 못했습니다.',
    };
  }
  return { ok: true, revision };
}

function detectBaselineUnverified(autopilot: NonNullable<StateApiPayload['autopilot']>): boolean {
  if (autopilot.baselineUnverified === true) {
    return true;
  }
  if (typeof autopilot.message === 'string' && autopilot.message.includes('baselineUnverified')) {
    return true;
  }
  if (Array.isArray(autopilot.events)) {
    const currentDay = typeof autopilot.day === 'string' ? autopilot.day : null;
    for (const ev of autopilot.events) {
      if (!ev || typeof ev !== 'object') continue;
      if (currentDay !== null && typeof ev.day === 'string' && ev.day !== currentDay) continue;
      if (ev.kind === 'disarmed') {
        break;
      }
      if (ev.kind === 'armed') {
        if (typeof ev.detail === 'string' && ev.detail.includes('baselineUnverified')) {
          return true;
        }
        break;
      }
      if (
        ev.kind === 'order_blocked' &&
        typeof ev.title === 'string' &&
        ev.title.includes('baselineUnverified')
      ) {
        return true;
      }
    }
  }
  return false;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  const matchesSingle = (candidate: unknown): boolean => {
    if (!candidate || typeof candidate !== 'object') return false;
    const name = (candidate as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return true;
    const code = (candidate as { code?: unknown }).code;
    return (
      code === 'ABORT_ERR' ||
      code === 'ETIMEDOUT' ||
      code === 'UND_ERR_HEADERS_TIMEOUT' ||
      code === 'UND_ERR_BODY_TIMEOUT'
    );
  };
  if (matchesSingle(err)) return true;
  if (err && typeof err === 'object' && 'cause' in err) {
    return matchesSingle((err as { cause?: unknown }).cause);
  }
  return false;
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_HTTP_RESPONSE_BYTES) {
      throw new Error('HTTP 응답 크기 상한을 초과했습니다.');
    }
    return text.length > 0 ? (JSON.parse(text) as unknown) : null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_HTTP_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('HTTP 응답 크기 상한을 초과했습니다.');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text.length > 0 ? (JSON.parse(text) as unknown) : null;
}

/**
 * 평일 08:40 KST KIS 모의 전용 결정론적 자동 무장 시퀀스를 실행한다.
 */
export async function runPreOpenAutoArm(
  options: PreOpenAutoArmOptions = {},
): Promise<PreOpenAutoArmResult> {
  const readNowMs =
    typeof options.now === 'function'
      ? options.now
      : options.nowMs !== undefined
        ? () => options.nowMs!
        : () => Date.now();
  const fetchFn = options.fetch ?? options.fetchImpl ?? globalThis.fetch;
  const stateTimeoutMs = options.stateTimeoutMs ?? DEFAULT_STATE_TIMEOUT_MS;
  const kisCheckTimeoutMs = options.kisCheckTimeoutMs ?? DEFAULT_KIS_CHECK_TIMEOUT_MS;
  const armTimeoutMs = options.armTimeoutMs ?? DEFAULT_ARM_TIMEOUT_MS;

  let httpRequests = 0;
  let armAttempts = 0;

  const finalize = (res: PreOpenAutoArmResult): PreOpenAutoArmResult => {
    const safeLine = serializeSafeAutoArmResult(res);
    options.logFn?.(safeLine);
    return JSON.parse(safeLine) as PreOpenAutoArmResult;
  };

  const initialClock = formatKstClock(readNowMs());
  if (!initialClock) {
    return finalize({
      event: 'pre_open_auto_arm',
      ok: false,
      exitCode: 1,
      status: 'INVALID_CLOCK',
      day: '0000-00-00',
      kstTime: '00:00:00',
      httpRequests: 0,
      armAttempts: 0,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      reasonCode: 'INVALID_CLOCK',
      detail: '유효한 KST 호스트 시각을 확인할 수 없어 Fail-Closed 종료합니다.',
    });
  }

  let baseOrigin: string;
  try {
    baseOrigin = assertLoopbackBaseUrl(
      options.baseUrl ?? process.env.GON_STOCK_API_BASE_URL ?? DEFAULT_AUTO_ARM_BASE_URL,
    );
  } catch (err) {
    return finalize({
      event: 'pre_open_auto_arm',
      ok: false,
      exitCode: 1,
      status: 'INVALID_BASE_URL',
      day: initialClock.day,
      kstTime: initialClock.kstTime,
      httpRequests: 0,
      armAttempts: 0,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      reasonCode: 'INVALID_BASE_URL',
      detail: err instanceof Error ? err.message : '루프백 기본 URL 검증 실패',
    });
  }

  // 1) KRX 달력 신선도 및 거래일 검증 (비거래일은 HTTP 요청 0건으로 exit 0 정상 건너뜀)
  const cal = checkCalendarFreshness(initialClock.day);
  if (!cal.fresh) {
    return finalize({
      event: 'pre_open_auto_arm',
      ok: false,
      exitCode: 1,
      status: 'CALENDAR_STALE',
      day: initialClock.day,
      kstTime: initialClock.kstTime,
      httpRequests: 0,
      armAttempts: 0,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      reasonCode: 'CALENDAR_STALE',
      detail: cal.warning ?? 'KRX 거래일 달력 스냅샷이 만료되어 자동 무장을 차단합니다.',
    });
  }

  if (!isKrxTradingDay(initialClock.day)) {
    return finalize({
      event: 'pre_open_auto_arm',
      ok: true,
      exitCode: 0,
      status: 'SKIPPED_NON_TRADING_DAY',
      day: initialClock.day,
      kstTime: initialClock.kstTime,
      httpRequests: 0,
      armAttempts: 0,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      detail: 'KRX 비거래일(주말·공휴일)이므로 HTTP 호출 없이 자동 무장을 건너뜁니다.',
    });
  }

  // 2) KST 시각 창 [08:35:00, 08:55:00) 검증
  if (
    initialClock.msOfDay < PRE_OPEN_WINDOW_START_MS ||
    initialClock.msOfDay >= PRE_OPEN_WINDOW_END_MS
  ) {
    return finalize({
      event: 'pre_open_auto_arm',
      ok: false,
      exitCode: 1,
      status: 'OUTSIDE_PRE_OPEN_WINDOW',
      day: initialClock.day,
      kstTime: initialClock.kstTime,
      httpRequests: 0,
      armAttempts: 0,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      reasonCode: 'OUTSIDE_PRE_OPEN_WINDOW',
      detail: '장전 자동 무장 허용 시각 창(08:35:00~08:55:00 KST 미만) 밖이므로 차단합니다.',
    });
  }

  const requestJson = async (
    method: 'GET' | 'POST',
    path: string,
    timeoutMs: number,
    bodyObj?: Record<string, unknown>,
  ): Promise<{ status: number; data: unknown }> => {
    httpRequests += 1;
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Origin: baseOrigin,
    };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      headers['X-Workbench'] = 'local';
    }
    const response = await fetchFn(`${baseOrigin}${path}`, {
      method,
      headers,
      ...(method === 'POST' ? { body: JSON.stringify(bodyObj ?? {}) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await readBoundedJson(response);
    return { status: response.status, data };
  };

  try {
    // 3) GET /api/state 1차 사전 검증
    const firstStateRes = await requestJson('GET', '/api/state', stateTimeoutMs);
    if (firstStateRes.status !== 200) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'HTTP_ERROR',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: null,
        phase: null,
        armed: null,
        ledgerBuyAllowed: null,
        protectiveOnlyLatch: null,
        baselineUnverified: null,
        subscribedCount: null,
        candidateCount: null,
        reasonCode: `STATE_HTTP_${firstStateRes.status}`,
        detail: `1차 GET /api/state 조회가 HTTP ${firstStateRes.status}로 실패했습니다.`,
      });
    }

    const precheck1 = validatePrecheckState(firstStateRes.data as StateApiPayload);
    if (!precheck1.ok) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'PRECHECK_FAILED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: null,
        phase: null,
        armed: null,
        ledgerBuyAllowed: null,
        protectiveOnlyLatch: null,
        baselineUnverified: null,
        subscribedCount: null,
        candidateCount: null,
        reasonCode: precheck1.reasonCode,
        detail: precheck1.detail,
      });
    }

    // 4) POST /api/kis/check 1회 실행 -> 모의 연결 및 인증 준비 상태 확인
    const kisCheckRes = await requestJson('POST', '/api/kis/check', kisCheckTimeoutMs, {});
    const checkedConn = (kisCheckRes.data as { connection?: StateApiPayload['connection'] } | null)
      ?.connection;
    if (
      kisCheckRes.status !== 200 ||
      !checkedConn ||
      checkedConn.mode !== 'paper' ||
      checkedConn.connected !== true ||
      checkedConn.authentication?.phase !== 'ready'
    ) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'KIS_CHECK_FAILED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: null,
        phase: null,
        armed: null,
        ledgerBuyAllowed: null,
        protectiveOnlyLatch: null,
        baselineUnverified: null,
        subscribedCount: null,
        candidateCount: null,
        reasonCode: `KIS_CHECK_HTTP_${kisCheckRes.status}`,
        detail:
          'POST /api/kis/check 모의 계좌 인증·연결 확인(mode=paper, connected=true, authentication.phase=ready)에 실패했습니다.',
      });
    }

    // 5) POST /api/kis/check 직후 최신 expectedRevision 재조회 -> POST /api/autopilot/arm
    //    (시각 창 내 409 REVISION_CONFLICT에 한해서만 최대 1회 재시도 허용)
    let armedHttpOk = false;
    let latestRevision: number | null = null;
    let lastArmErrorCode = 'ARM_FAILED';
    let lastArmErrorDetail = 'POST /api/autopilot/arm 요청이 거부되었습니다.';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        const retryClock = formatKstClock(readNowMs());
        if (
          !retryClock ||
          retryClock.day !== initialClock.day ||
          retryClock.msOfDay < PRE_OPEN_WINDOW_START_MS ||
          retryClock.msOfDay >= PRE_OPEN_WINDOW_END_MS
        ) {
          return finalize({
            event: 'pre_open_auto_arm',
            ok: false,
            exitCode: 1,
            status: 'OUTSIDE_PRE_OPEN_WINDOW',
            day: retryClock?.day ?? initialClock.day,
            kstTime: retryClock?.kstTime ?? initialClock.kstTime,
            httpRequests,
            armAttempts,
            revision: latestRevision,
            phase: null,
            armed: null,
            ledgerBuyAllowed: null,
            protectiveOnlyLatch: null,
            baselineUnverified: null,
            subscribedCount: null,
            candidateCount: null,
            reasonCode: 'RETRY_WINDOW_EXPIRED',
            detail: 'REVISION_CONFLICT 재시도 전 장전 시각 창(08:55 KST)이 만료되어 즉시 중단했습니다.',
          });
        }
      }

      const preArmStateRes = await requestJson('GET', '/api/state', stateTimeoutMs);
      if (preArmStateRes.status !== 200) {
        return finalize({
          event: 'pre_open_auto_arm',
          ok: false,
          exitCode: 1,
          status: 'HTTP_ERROR',
          day: initialClock.day,
          kstTime: initialClock.kstTime,
          httpRequests,
          armAttempts,
          revision: latestRevision,
          phase: null,
          armed: null,
          ledgerBuyAllowed: null,
          protectiveOnlyLatch: null,
          baselineUnverified: null,
          subscribedCount: null,
          candidateCount: null,
          reasonCode: `STATE_REFRESH_HTTP_${preArmStateRes.status}`,
          detail: `무장 직전 GET /api/state 재조회가 HTTP ${preArmStateRes.status}로 실패했습니다.`,
        });
      }

      const preArmCheck = validatePrecheckState(preArmStateRes.data as StateApiPayload);
      if (!preArmCheck.ok) {
        return finalize({
          event: 'pre_open_auto_arm',
          ok: false,
          exitCode: 1,
          status: 'PRECHECK_FAILED',
          day: initialClock.day,
          kstTime: initialClock.kstTime,
          httpRequests,
          armAttempts,
          revision: latestRevision,
          phase: null,
          armed: null,
          ledgerBuyAllowed: null,
          protectiveOnlyLatch: null,
          baselineUnverified: null,
          subscribedCount: null,
          candidateCount: null,
          reasonCode: preArmCheck.reasonCode,
          detail: preArmCheck.detail,
        });
      }

      latestRevision = preArmCheck.revision;
      armAttempts += 1;
      let armRes: { status: number; data: unknown };
      try {
        armRes = await requestJson('POST', '/api/autopilot/arm', armTimeoutMs, {
          expectedRevision: latestRevision,
          requirePaperAccount: true,
          expectedExecutionMode: 'live_paper',
          requirePreOpenWindow: true,
        });
      } catch (armErr) {
        if (!isTimeoutOrAbortError(armErr)) {
          throw armErr;
        }
        // [L1] POST /api/autopilot/arm 타임아웃/중단 시 무장 재시도 없이 GET /api/state 1회 사후 대조 후
        //      ARM_OUTCOME_UNKNOWN으로 명확히 구분 기록하고 안전 방향(exit 1)을 유지한다.
        const timeoutClock = formatKstClock(readNowMs()) ?? initialClock;
        try {
          const probeRes = await requestJson('GET', '/api/state', stateTimeoutMs);
          if (probeRes.status === 200 && probeRes.data && typeof probeRes.data === 'object') {
            const probeState = probeRes.data as StateApiPayload;
            const probeAp = probeState.autopilot;
            const probeRevision =
              typeof probeAp?.revision === 'number' && Number.isInteger(probeAp.revision)
                ? probeAp.revision
                : latestRevision;
            const probePhase = typeof probeAp?.phase === 'string' ? probeAp.phase : null;
            const probeArmed = typeof probeAp?.armed === 'boolean' ? probeAp.armed : null;
            const probeProtective = probeAp
              ? Boolean(probeAp.protectiveOnlyLatch) || probeAp.phase === 'protective_only'
              : null;
            const probeLedgerBuy =
              typeof probeAp?.effectiveLimits?.ledgerBuyAllowed === 'boolean'
                ? probeAp.effectiveLimits.ledgerBuyAllowed
                : null;
            const probeBaselineUnverified = probeAp ? detectBaselineUnverified(probeAp) : null;
            const probeSubscribed = Array.isArray(probeAp?.signalBook?.subscribedCodes)
              ? probeAp.signalBook.subscribedCodes.length
              : null;
            const probeCandidates = Array.isArray(probeAp?.signalBook?.candidates)
              ? probeAp.signalBook.candidates.length
              : null;

            const probeDegradedReasons: string[] = [];
            if (probeArmed === true) {
              if (probeProtective) probeDegradedReasons.push('PROTECTIVE_ONLY_LATCH');
              if (probeLedgerBuy !== true) probeDegradedReasons.push('LEDGER_BUY_DISALLOWED');
              if (probeBaselineUnverified) probeDegradedReasons.push('BASELINE_UNVERIFIED');
              if (probeState.executionBuyHalt?.locked === true) {
                probeDegradedReasons.push('EXECUTION_BUY_HALT_LOCKED');
              }
              if (probeAp?.lossLatch?.locked === true) {
                probeDegradedReasons.push('LOSS_LATCH_LOCKED');
              }
              if (probeAp?.wsMode === 'defense_only_rest') {
                probeDegradedReasons.push('DEFENSE_ONLY_REST');
              }
            }

            return finalize({
              event: 'pre_open_auto_arm',
              ok: false,
              exitCode: 1,
              status: 'ARM_OUTCOME_UNKNOWN',
              day: timeoutClock.day,
              kstTime: timeoutClock.kstTime,
              httpRequests,
              armAttempts,
              revision: probeRevision,
              phase: probePhase,
              armed: probeArmed,
              ledgerBuyAllowed: probeLedgerBuy,
              protectiveOnlyLatch: probeProtective,
              baselineUnverified: probeBaselineUnverified,
              subscribedCount: probeSubscribed,
              candidateCount: probeCandidates,
              reasonCode:
                probeArmed === true ? 'ARM_TIMEOUT_OBSERVED_ARMED' : 'ARM_TIMEOUT_OUTCOME_UNKNOWN',
              ...(probeDegradedReasons.length > 0
                ? { degradedReasons: probeDegradedReasons }
                : {}),
              detail:
                probeArmed === true
                  ? 'POST /api/autopilot/arm 클라이언트 타임아웃 후 사후 1회 상태 대조에서 서버 무장(armed=true)이 관측되었으나 응답 타임아웃 이상이 발생하여 안전 방향(ARM_OUTCOME_UNKNOWN, exit 1)으로 보고합니다.'
                  : 'POST /api/autopilot/arm 클라이언트 타임아웃 후 사후 1회 상태 대조에서도 무장 완료가 확정되지 않아 ARM_OUTCOME_UNKNOWN(exit 1)으로 보고합니다.',
            });
          }
        } catch {
          // 사후 상태 대조마저 타임아웃/통신 실패한 경우 아래 미확정(armed: null) 분기로 안전 종료
        }

        return finalize({
          event: 'pre_open_auto_arm',
          ok: false,
          exitCode: 1,
          status: 'ARM_OUTCOME_UNKNOWN',
          day: timeoutClock.day,
          kstTime: timeoutClock.kstTime,
          httpRequests,
          armAttempts,
          revision: latestRevision,
          phase: null,
          armed: null,
          ledgerBuyAllowed: null,
          protectiveOnlyLatch: null,
          baselineUnverified: null,
          subscribedCount: null,
          candidateCount: null,
          reasonCode: 'ARM_OUTCOME_UNKNOWN',
          detail:
            'POST /api/autopilot/arm 클라이언트 타임아웃 후 사후 GET /api/state 대조까지 실패하여 무장 결과를 확정할 수 없습니다(ARM_OUTCOME_UNKNOWN, exit 1).',
        });
      }

      if (armRes.status === 200) {
        armedHttpOk = true;
        break;
      }

      const errPayload = armRes.data as { code?: unknown; error?: unknown } | null;
      const errCode =
        typeof errPayload?.code === 'string' && errPayload.code.length > 0
          ? errPayload.code
          : `ARM_HTTP_${armRes.status}`;
      lastArmErrorCode = errCode;
      lastArmErrorDetail =
        typeof errPayload?.error === 'string' && errPayload.error.length > 0
          ? errPayload.error
          : `POST /api/autopilot/arm HTTP ${armRes.status} 거부 (${errCode})`;

      if (armRes.status === 409 && errCode === 'REVISION_CONFLICT' && attempt === 0) {
        continue;
      }
      break;
    }

    if (!armedHttpOk) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'ARM_REJECTED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: latestRevision,
        phase: null,
        armed: null,
        ledgerBuyAllowed: null,
        protectiveOnlyLatch: null,
        baselineUnverified: null,
        subscribedCount: null,
        candidateCount: null,
        reasonCode: lastArmErrorCode,
        detail: lastArmErrorDetail,
      });
    }

    // 6) 사후 실효 검증 (200 OK 직후 GET /api/state 재조회)
    const postStateRes = await requestJson('GET', '/api/state', stateTimeoutMs);
    if (postStateRes.status !== 200 || !postStateRes.data || typeof postStateRes.data !== 'object') {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'POST_ARM_VERIFICATION_FAILED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: latestRevision,
        phase: null,
        armed: null,
        ledgerBuyAllowed: null,
        protectiveOnlyLatch: null,
        baselineUnverified: null,
        subscribedCount: null,
        candidateCount: null,
        reasonCode: `POST_STATE_HTTP_${postStateRes.status}`,
        detail: '무장 직후 사후 GET /api/state 검증 조회에 실패했습니다.',
      });
    }

    const postState = postStateRes.data as StateApiPayload;
    const postAp = postState.autopilot;
    if (!postAp || postAp.armed !== true) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'POST_ARM_VERIFICATION_FAILED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: typeof postAp?.revision === 'number' ? postAp.revision : latestRevision,
        phase: typeof postAp?.phase === 'string' ? postAp.phase : null,
        armed: postAp?.armed === true,
        ledgerBuyAllowed:
          typeof postAp?.effectiveLimits?.ledgerBuyAllowed === 'boolean'
            ? postAp.effectiveLimits.ledgerBuyAllowed
            : null,
        protectiveOnlyLatch: Boolean(postAp?.protectiveOnlyLatch),
        baselineUnverified: postAp ? detectBaselineUnverified(postAp) : null,
        subscribedCount: null,
        candidateCount: null,
        reasonCode: 'POST_ARM_NOT_ARMED',
        detail: 'POST /api/autopilot/arm 200 응답 후 사후 상태에서 autopilot.armed === true가 확인되지 않았습니다.',
      });
    }

    const postRevision = typeof postAp.revision === 'number' ? postAp.revision : latestRevision;
    const postPhase = typeof postAp.phase === 'string' ? postAp.phase : null;
    const protectiveOnly =
      Boolean(postAp.protectiveOnlyLatch) || postAp.phase === 'protective_only';
    const ledgerBuyAllowed = postAp.effectiveLimits?.ledgerBuyAllowed === true;
    const baselineUnverified = detectBaselineUnverified(postAp);
    const subscribedCount = Array.isArray(postAp.signalBook?.subscribedCodes)
      ? postAp.signalBook.subscribedCodes.length
      : null;
    const candidateCount = Array.isArray(postAp.signalBook?.candidates)
      ? postAp.signalBook.candidates.length
      : null;

    if (
      !postState.executionBuyHalt ||
      typeof postState.executionBuyHalt !== 'object' ||
      typeof postState.executionBuyHalt.locked !== 'boolean' ||
      !postState.paperRisk ||
      typeof postState.paperRisk !== 'object' ||
      typeof postState.paperRisk.unresolvedCount !== 'number' ||
      !Number.isInteger(postState.paperRisk.unresolvedCount) ||
      postState.paperRisk.unresolvedCount < 0
    ) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'POST_ARM_VERIFICATION_FAILED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: postRevision,
        phase: postPhase,
        armed: true,
        ledgerBuyAllowed,
        protectiveOnlyLatch: protectiveOnly,
        baselineUnverified,
        subscribedCount,
        candidateCount,
        reasonCode: 'INVALID_STATE_PAYLOAD',
        detail: '무장 직후 사후 /api/state 응답에 필수 안전 필드(paperRisk.unresolvedCount·executionBuyHalt.locked)가 누락되어 차단합니다.',
      });
    }

    if (
      postState.connection?.mode !== 'paper' ||
      postAp.policy?.executionMode !== 'live_paper' ||
      postState.risk?.halted === true ||
      postAp.calendarFresh !== true ||
      postState.paperRisk.unresolvedCount !== 0
    ) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'POST_ARM_VERIFICATION_FAILED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: postRevision,
        phase: postPhase,
        armed: true,
        ledgerBuyAllowed,
        protectiveOnlyLatch: protectiveOnly,
        baselineUnverified,
        subscribedCount,
        candidateCount,
        reasonCode: 'POST_ARM_SAFETY_INVARIANT_MISMATCH',
        detail: '무장 직후 사후 상태에서 모의 계좌·실행 모드·긴급정지·달력·미결주문 안전 불변식이 깨졌습니다.',
      });
    }

    const degradedReasons: string[] = [];
    if (protectiveOnly) degradedReasons.push('PROTECTIVE_ONLY_LATCH');
    if (!ledgerBuyAllowed) degradedReasons.push('LEDGER_BUY_DISALLOWED');
    if (baselineUnverified) degradedReasons.push('BASELINE_UNVERIFIED');
    if (postState.executionBuyHalt?.locked === true) {
      degradedReasons.push('EXECUTION_BUY_HALT_LOCKED');
    }
    if (postAp.lossLatch?.locked === true) {
      degradedReasons.push('LOSS_LATCH_LOCKED');
    }
    if (postAp.wsMode === 'defense_only_rest') {
      degradedReasons.push('DEFENSE_ONLY_REST');
    }

    if (degradedReasons.length > 0) {
      return finalize({
        event: 'pre_open_auto_arm',
        ok: false,
        exitCode: 1,
        status: 'ARMED_DEGRADED',
        day: initialClock.day,
        kstTime: initialClock.kstTime,
        httpRequests,
        armAttempts,
        revision: postRevision,
        phase: postPhase,
        armed: true,
        ledgerBuyAllowed,
        protectiveOnlyLatch: protectiveOnly,
        baselineUnverified,
        subscribedCount,
        candidateCount,
        reasonCode: degradedReasons[0],
        degradedReasons,
        detail: `무장은 완료되었으나 당일 신규 매수 차단 상태(${degradedReasons.join(', ')})여서 ARMED_DEGRADED(exit 1)로 보고합니다.`,
      });
    }

    return finalize({
      event: 'pre_open_auto_arm',
      ok: true,
      exitCode: 0,
      status: 'ARMED_READY',
      day: initialClock.day,
      kstTime: initialClock.kstTime,
      httpRequests,
      armAttempts,
      revision: postRevision,
      phase: postPhase,
      armed: true,
      ledgerBuyAllowed: true,
      protectiveOnlyLatch: false,
      baselineUnverified: false,
      subscribedCount,
      candidateCount,
      detail: 'KIS 모의 전용 장전 자동 무장 및 사후 매수 가능 상태(ARMED_READY) 검증을 완료했습니다.',
    });
  } catch (err) {
    const endClock = formatKstClock(readNowMs()) ?? initialClock;
    return finalize({
      event: 'pre_open_auto_arm',
      ok: false,
      exitCode: 1,
      status: 'HTTP_ERROR',
      day: endClock.day,
      kstTime: endClock.kstTime,
      httpRequests,
      armAttempts,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      reasonCode: 'HTTP_TRANSPORT_ERROR',
      detail: err instanceof Error ? err.message : '루프백 HTTP 통신 중 예외가 발생했습니다.',
    });
  }
}

export function parsePreOpenAutoArmCliArgs(argv: readonly string[]): { baseUrl?: string } {
  let baseUrl: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--base-url') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        throw new Error('--base-url 옵션에 루프백 URL 인자가 필요합니다.');
      }
      baseUrl = val;
    } else {
      throw new Error(`지원하지 않는 CLI 인자입니다: ${arg}`);
    }
  }
  return { ...(baseUrl !== undefined ? { baseUrl } : {}) };
}

export async function runPreOpenAutoArmCli(
  argv: readonly string[] = process.argv.slice(2),
  overrides: Omit<PreOpenAutoArmOptions, 'baseUrl'> = {},
): Promise<0 | 1> {
  let parsedArgs: { baseUrl?: string };
  try {
    parsedArgs = parsePreOpenAutoArmCliArgs(argv);
  } catch (err) {
    const clock = formatKstClock(Date.now()) ?? {
      day: '0000-00-00',
      kstTime: '00:00:00',
      msOfDay: 0,
    };
    const errLine = serializeSafeAutoArmResult({
      event: 'pre_open_auto_arm',
      ok: false,
      exitCode: 1,
      status: 'INVALID_CLI_ARGS',
      day: clock.day,
      kstTime: clock.kstTime,
      httpRequests: 0,
      armAttempts: 0,
      revision: null,
      phase: null,
      armed: null,
      ledgerBuyAllowed: null,
      protectiveOnlyLatch: null,
      baselineUnverified: null,
      subscribedCount: null,
      candidateCount: null,
      reasonCode: 'INVALID_CLI_ARGS',
      detail: err instanceof Error ? err.message : 'CLI 인자 오류',
    });
    console.error(errLine);
    process.exitCode = 1;
    return 1;
  }

  let capturedLine = '';
  const result = await runPreOpenAutoArm({
    ...overrides,
    ...(parsedArgs.baseUrl !== undefined ? { baseUrl: parsedArgs.baseUrl } : {}),
    logFn: (line) => {
      capturedLine = line;
      overrides.logFn?.(line);
    },
  });

  if (!overrides.logFn) {
    if (result.exitCode === 0) {
      console.log(capturedLine);
    } else {
      console.error(capturedLine);
    }
  }
  process.exitCode = result.exitCode;
  return result.exitCode;
}

const isDirectEntry = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return resolve(entryArg) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  void runPreOpenAutoArmCli();
}
