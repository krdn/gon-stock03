/**
 * 평일 장전(08:30~08:55 KST) 관찰 전용 `POST /api/morning/generate` 6중 결정론적 안전 가드 스크립트 (#423).
 * HTTP-only(SQLite 무접촉), `http://127.0.0.1:<port>` 루프백 고정, KRX 거래일·시각창·기준잔고·기존보고서/이월·LLM/타임아웃·금지경로 0건 강제.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCalendarFreshness, isKrxTradingDay } from '../shared/krx-calendar.ts';
import { redactSensitive, redactSensitiveValue } from '../server/redact.ts';
export const DEFAULT_MORNING_GUARD_BASE_URL = 'http://127.0.0.1:4304';
export const PRE_OPEN_MORNING_WINDOW_START_MS = (8 * 3_600 + 30 * 60) * 1_000;
export const PRE_OPEN_MORNING_WINDOW_END_MS = (8 * 3_600 + 55 * 60) * 1_000;
/** 루프백 장전 관찰 가드의 HTTP JSON 응답 최대 바이트 상한(16 MiB · `pre-open-auto-arm.ts`와 동일 기준). */
export const MAX_MORNING_GUARD_RESPONSE_BYTES = 16 * 1024 * 1024;
const ALLOWED_ENDPOINTS = new Set(['POST /api/kis/check', 'GET /api/morning', 'POST /api/morning/generate']);
export type PreOpenMorningGenerateStatus =
  | 'GENERATED_OBSERVATION_ONLY' | 'SKIPPED_NON_TRADING_DAY' | 'SKIPPED_EXISTING_REPORT' | 'SKIPPED_PENDING_CARRY'
  | 'CALENDAR_STALE' | 'OUTSIDE_PRE_OPEN_WINDOW' | 'ANALYST_LLM_BLOCKED' | 'INVALID_BASE_URL' | 'INVALID_CLOCK'
  | 'INVALID_CLI_ARGS' | 'KIS_CHECK_FAILED' | 'MORNING_PRECHECK_FAILED' | 'MORNING_GENERATE_FAILED' | 'HTTP_ERROR';
export interface PreOpenMorningGenerateResult {
  readonly event: 'pre_open_morning_generate'; readonly ok: boolean; readonly exitCode: 0 | 1;
  readonly status: PreOpenMorningGenerateStatus; readonly day: string; readonly kstTime: string;
  readonly httpRequests: number; readonly generateCalls: number; readonly analystModelActive: boolean;
  readonly reportCreated: boolean; readonly candidateCount: number | null; readonly reasonCode?: string; readonly detail: string;
}
export interface PreOpenMorningGenerateOptions {
  readonly baseUrl?: string; readonly nowMs?: number; readonly now?: () => number; readonly fetchImpl?: typeof globalThis.fetch;
  readonly env?: NodeJS.ProcessEnv; readonly disallowAnalystLlm?: boolean; readonly kisCheckTimeoutMs?: number;
  readonly morningGetTimeoutMs?: number; readonly generateTimeoutMs?: number; readonly logFn?: (jsonLine: string) => void;
}

export function formatMorningGuardKstClock(nowMs: number): { day: string; kstTime: string; msOfDay: number } | null {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs <= 0) return null;
  const s = new Date(nowMs + 9 * 3_600_000);
  if (!Number.isFinite(s.getTime())) return null;
  const iso = s.toISOString();
  return { day: iso.slice(0, 10), kstTime: iso.slice(11, 19), msOfDay: (s.getUTCHours() * 3_600 + s.getUTCMinutes() * 60 + s.getUTCSeconds()) * 1_000 + s.getUTCMilliseconds() };
}

/** `http://127.0.0.1:<port>` 순수 IPv4 루프백 URL만 허용한다 (`0.0.0.0`·`localhost`·외부 호스트 거부). */
export function assertLoopbackMorningBaseUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('루프백 기본 URL이 비어 있습니다.');
  const p = new URL(rawUrl.trim());
  const port = Number(p.port);
  if (p.protocol !== 'http:' || p.hostname !== '127.0.0.1' || p.username !== '' || p.password !== '' ||
      (p.pathname !== '/' && p.pathname !== '') || p.search !== '' || p.hash !== '' || !p.port || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('장전 관찰 가드는 자격증명·하위경로가 없는 http://127.0.0.1:<port>만 허용합니다.');
  }
  return p.origin;
}

/** 진단 문자열에서 시크릿·토큰·계좌번호·원화 금액을 마스킹한다. */
export function sanitizeMorningGuardText(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  const step = redactSensitive(String(raw ?? ''), [], env)
    .replace(/\b\d{8}-\d{2}\b/g, '[REDACTED_ACCOUNT]')
    .replace(/\b\d{1,3}(?:,\d{3})+(?:\s*원)?\b|\b\d+\s*원/g, '[REDACTED_AMOUNT]')
    .replace(/\b(?:cash|equity|totalEquity|baselineEquity|currentEquity|balance|dailyLoss)\s*[:=]\s*[-+]?[\d,]+(?:\.\d+)?/gi, '[REDACTED_BALANCE]')
    .replace(/\b\d{7,}\b/g, '[REDACTED_NUMBER]');
  return step.length > 240 ? `${step.slice(0, 240)}...` : step;
}

export function serializeSafeMorningGuardResult(result: PreOpenMorningGenerateResult, env: NodeJS.ProcessEnv = process.env): string {
  const safeObj: PreOpenMorningGenerateResult = {
    ...result, ok: Boolean(result.ok), exitCode: result.exitCode === 0 ? 0 : 1,
    ...(result.reasonCode ? { reasonCode: sanitizeMorningGuardText(result.reasonCode, env) } : {}),
    detail: sanitizeMorningGuardText(result.detail, env),
  };
  return redactSensitive(JSON.stringify(redactSensitiveValue(safeObj, [], env)), [], env)
    .replace(/\b\d{8}-\d{2}\b/g, '[REDACTED_ACCOUNT]').replace(/\b\d{1,3}(?:,\d{3})+(?:\s*원)?\b/g, '[REDACTED_AMOUNT]');
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) { const txt = await res.text(); if (Buffer.byteLength(txt, 'utf8') > maxBytes) throw new Error('HTTP 응답 크기 상한 초과'); return txt; }
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value?.byteLength) { if ((total += value.byteLength) > maxBytes) { await reader.cancel().catch(() => {}); throw new Error('HTTP 응답 크기 상한 초과'); } chunks.push(value); }
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

/** 평일 08:30 장전 관찰 전용 6중 결정론적 가드 실행 진입점. */
export async function runPreOpenMorningGenerate(options: PreOpenMorningGenerateOptions = {}): Promise<PreOpenMorningGenerateResult> {
  const env = options.env ?? process.env;
  const readNowMs = options.now ?? (() => options.nowMs ?? Date.now());
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const analystModelActive = typeof env.STOCK_MORNING_ANALYST_MODEL === 'string' && env.STOCK_MORNING_ANALYST_MODEL.trim().length > 0;
  let httpRequests = 0, generateCalls = 0;
  let currentClock = formatMorningGuardKstClock(readNowMs()) ?? { day: '0000-00-00', kstTime: '00:00:00', msOfDay: -1 };
  const emit = (status: PreOpenMorningGenerateStatus, ok: boolean, detail: string, extra: Partial<PreOpenMorningGenerateResult> = {}) => {
    const res: PreOpenMorningGenerateResult = {
      event: 'pre_open_morning_generate', ok, exitCode: ok ? 0 : 1, status, day: currentClock.day, kstTime: currentClock.kstTime,
      httpRequests, generateCalls, analystModelActive, reportCreated: false, candidateCount: null, detail, ...extra,
    };
    options.logFn?.(serializeSafeMorningGuardResult(res, env));
    return res;
  };
  if (currentClock.msOfDay < 0) return emit('INVALID_CLOCK', false, '유효하지 않은 시스템 시각입니다.', { reasonCode: 'INVALID_CLOCK' });
  let baseUrl: string;
  try { baseUrl = assertLoopbackMorningBaseUrl(options.baseUrl ?? DEFAULT_MORNING_GUARD_BASE_URL); }
  catch (err) { return emit('INVALID_BASE_URL', false, err instanceof Error ? err.message : '루프백 URL 오류', { reasonCode: 'NON_LOOPBACK_BASE_URL' }); }
  if (!checkCalendarFreshness(currentClock.day).fresh) return emit('CALENDAR_STALE', false, 'KRX 달력 만료', { reasonCode: 'CALENDAR_STALE' });
  if (!isKrxTradingDay(currentClock.day)) return emit('SKIPPED_NON_TRADING_DAY', true, 'KRX 비거래일이므로 HTTP 호출 없이 건너뜁니다.');
  const inWindow = (ms: number) => ms >= PRE_OPEN_MORNING_WINDOW_START_MS && ms < PRE_OPEN_MORNING_WINDOW_END_MS;
  if (!inWindow(currentClock.msOfDay)) return emit('OUTSIDE_PRE_OPEN_WINDOW', false, '허용 시각 창(08:30~08:55 KST 미만) 밖입니다.', { reasonCode: 'OUTSIDE_PRE_OPEN_WINDOW' });
  if (options.disallowAnalystLlm && analystModelActive) return emit('ANALYST_LLM_BLOCKED', false, 'STOCK_MORNING_ANALYST_MODEL 정책 차단', { reasonCode: 'ANALYST_LLM_BLOCKED' });

  const callAllowed = async (method: 'GET' | 'POST', pathname: '/api/kis/check' | '/api/morning' | '/api/morning/generate', query: string, body: Record<string, unknown> | undefined, timeoutMs: number) => {
    const key = `${method} ${pathname}`;
    if (!ALLOWED_ENDPOINTS.has(key)) throw new Error(`FORBIDDEN_ENDPOINT_BLOCKED:${key}`);
    httpRequests += 1;
    if (pathname === '/api/morning/generate') generateCalls += 1;
    const res = await fetchImpl(`${baseUrl}${pathname}${query}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(Math.max(250, Math.floor(timeoutMs))),
      headers: { Origin: baseUrl, 'x-workbench': 'local', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const rawText = await readBoundedResponseText(res, MAX_MORNING_GUARD_RESPONSE_BYTES);
    const parsed = rawText ? (JSON.parse(rawText) as unknown) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON 객체 응답이 아닙니다.');
    return { status: res.status, payload: parsed as Record<string, unknown> };
  };

  try {
    const kisRes = await callAllowed('POST', '/api/kis/check', '', {}, options.kisCheckTimeoutMs ?? 20_000);
    const conn = kisRes.payload.connection as Record<string, unknown> | undefined;
    if (
      kisRes.status !== 200 || !conn || conn.configured !== true || conn.connected !== true ||
      conn.mode !== 'paper' || !conn.balance || typeof conn.balance !== 'object' || Array.isArray(conn.balance)
    ) {
      return emit('KIS_CHECK_FAILED', false, String(kisRes.payload.error ?? 'KIS 모의 기준잔고 확인 실패'), { reasonCode: String(kisRes.payload.reasonCode ?? 'KIS_CHECK_FAILED') });
    }
    const initialDay = currentClock.day;
    const morningGet = await callAllowed('GET', '/api/morning', `?day=${encodeURIComponent(initialDay)}`, undefined, options.morningGetTimeoutMs ?? 10_000);
    const rawPc = morningGet.payload.pendingCarry;
    if (morningGet.status !== 200 || (typeof rawPc !== 'boolean' && !Array.isArray(rawPc))) {
      return emit('MORNING_PRECHECK_FAILED', false, String(morningGet.payload.error ?? 'GET /api/morning 비정상'), { reasonCode: 'MORNING_PRECHECK_INVALID' });
    }
    if (morningGet.payload.report !== null && morningGet.payload.report !== undefined) return emit('SKIPPED_EXISTING_REPORT', true, '당일 장전 보고서가 이미 존재합니다.');
    if (Array.isArray(rawPc) ? rawPc.length > 0 : rawPc) return emit('SKIPPED_PENDING_CARRY', true, '미결 이월(pendingCarry) 항목이 존재합니다.');

    currentClock = formatMorningGuardKstClock(readNowMs()) ?? currentClock;
    if (currentClock.day !== initialDay || !inWindow(currentClock.msOfDay)) {
      return emit('OUTSIDE_PRE_OPEN_WINDOW', false, '선행 점검 후 안전창이 경과했습니다.', { reasonCode: 'WINDOW_EXPIRED_BEFORE_GENERATE' });
    }
    const genTimeout = Math.min(options.generateTimeoutMs ?? 45_000, Math.max(1_000, PRE_OPEN_MORNING_WINDOW_END_MS - currentClock.msOfDay));
    const genRes = await callAllowed('POST', '/api/morning/generate', '', { ifAbsentOnly: true }, genTimeout);
    if (genRes.status === 409) {
      const rc = String(genRes.payload.reasonCode ?? '');
      if (rc === 'REPORT_ALREADY_EXISTS' || rc === 'PENDING_CARRY_PRESENT') {
        return emit(rc === 'PENDING_CARRY_PRESENT' ? 'SKIPPED_PENDING_CARRY' : 'SKIPPED_EXISTING_REPORT', true, String(genRes.payload.error ?? '기존 상태 보존'), { reasonCode: rc });
      }
    }
    const report = genRes.payload.report as Record<string, unknown> | undefined;
    if (genRes.status !== 200 || !report || report.approvedAt !== null) {
      return emit('MORNING_GENERATE_FAILED', false, String(genRes.payload.error ?? '관찰 보고서 생성 실패'), { reasonCode: String(genRes.payload.reasonCode ?? 'MORNING_GENERATE_FAILED') });
    }
    return emit('GENERATED_OBSERVATION_ONLY', true, '개장 전 기준잔고 확인 및 미승인 관찰 보고서 생성을 완료했습니다.', {
      reportCreated: true, candidateCount: Array.isArray(report.candidates) ? report.candidates.length : null,
    });
  } catch (err) {
    currentClock = formatMorningGuardKstClock(readNowMs()) ?? currentClock;
    return emit('HTTP_ERROR', false, err instanceof Error ? err.message : 'HTTP 통신 예외', { reasonCode: 'HTTP_TRANSPORT_ERROR' });
  }
}

export function parsePreOpenMorningGenerateArgs(argv: readonly string[]): { baseUrl?: string; disallowAnalystLlm?: boolean } {
  let baseUrl: string | undefined, disallowAnalystLlm = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--base-url') { const val = argv[++i]; if (!val || val.startsWith('--')) throw new Error('--base-url 값 누락'); baseUrl = val; }
    else if (arg === '--disallow-analyst-llm') disallowAnalystLlm = true;
    else throw new Error(`지원하지 않는 CLI 인자입니다: ${arg}`);
  }
  return { ...(baseUrl ? { baseUrl } : {}), ...(disallowAnalystLlm ? { disallowAnalystLlm: true } : {}) };
}

export async function runPreOpenMorningGenerateCli(argv: readonly string[] = process.argv.slice(2), overrides: Omit<PreOpenMorningGenerateOptions, 'baseUrl' | 'disallowAnalystLlm'> = {}): Promise<0 | 1> {
  let parsed: { baseUrl?: string; disallowAnalystLlm?: boolean };
  try { parsed = parsePreOpenMorningGenerateArgs(argv); }
  catch (err) {
    const nowVal = overrides.now ? overrides.now() : (overrides.nowMs ?? Date.now());
    const clock = formatMorningGuardKstClock(nowVal) ?? { day: '0000-00-00', kstTime: '00:00:00' };
    const errLine = serializeSafeMorningGuardResult({
      event: 'pre_open_morning_generate', ok: false, exitCode: 1, status: 'INVALID_CLI_ARGS', day: clock.day, kstTime: clock.kstTime,
      httpRequests: 0, generateCalls: 0, analystModelActive: false, reportCreated: false, candidateCount: null, reasonCode: 'INVALID_CLI_ARGS', detail: err instanceof Error ? err.message : 'CLI 인자 오류',
    }, overrides.env);
    if (overrides.logFn) overrides.logFn(errLine);
    else { console.error(errLine); process.exitCode = 1; }
    return 1;
  }
  let captured = '';
  const res = await runPreOpenMorningGenerate({ ...overrides, ...parsed, logFn: (line) => { captured = line; overrides.logFn?.(line); } });
  if (!overrides.logFn) {
    (res.exitCode === 0 ? console.log : console.error)(captured);
    process.exitCode = res.exitCode;
  }
  return res.exitCode;
}

if (typeof process.argv[1] === 'string' && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) void runPreOpenMorningGenerateCli();
