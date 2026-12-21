import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_MORNING_GUARD_RESPONSE_BYTES, assertLoopbackMorningBaseUrl, runPreOpenMorningGenerate, runPreOpenMorningGenerateCli, serializeSafeMorningGuardResult } from '../scripts/pre-open-morning-generate.ts';
import { KisClient } from '../server/kis.ts';
import { Store } from '../server/store.ts';
import { disconnectedConnection } from '../shared/status.ts';
import { startTestServer } from './test-server.ts';
const FORBIDDEN = ['/api/morning/approve', '/api/autopilot/arm', '/api/kis/order', '/api/morning/carry/start'];

test('#423-1. 6중 가드 사전 차단: 비루프백·주말·공휴일·달력 만료·시각창 외·LLM 정책·금지 경로 0건·시크릿 마스킹', async () => {
  assert.equal(MAX_MORNING_GUARD_RESPONSE_BYTES, 16 * 1024 * 1024);
  for (const bad of ['http://0.0.0.0:4304', 'http://localhost:4304', 'https://127.0.0.1:4304']) assert.throws(() => assertLoopbackMorningBaseUrl(bad));
  assert.equal(assertLoopbackMorningBaseUrl('http://127.0.0.1:4304/'), 'http://127.0.0.1:4304');
  assert.equal(/(?:node:sqlite|better-sqlite3|server\/store|server\/db)/.test(readFileSync(resolve(process.cwd(), 'scripts/pre-open-morning-generate.ts'), 'utf8')), false);
  const neverFetch: typeof fetch = async () => { throw new Error('precheck should block before fetch'); };
  for (const iso of ['2026-12-12T08:35:00+09:00', '2026-12-25T08:35:00+09:00']) {
    const r = await runPreOpenMorningGenerate({ nowMs: Date.parse(iso), fetchImpl: neverFetch });
    assert.ok(r.status === 'SKIPPED_NON_TRADING_DAY' && r.httpRequests === 0);
  }
  assert.equal((await runPreOpenMorningGenerate({ nowMs: Date.parse('2099-01-05T08:35:00+09:00'), fetchImpl: neverFetch })).status, 'CALENDAR_STALE');
  for (const t of ['08:29:59', '08:55:00', '09:01:00']) assert.equal((await runPreOpenMorningGenerate({ nowMs: Date.parse(`2026-12-15T${t}+09:00`), fetchImpl: neverFetch })).status, 'OUTSIDE_PRE_OPEN_WINDOW');
  assert.equal((await runPreOpenMorningGenerate({ nowMs: Date.parse('2026-12-15T08:35:00+09:00'), env: { STOCK_MORNING_ANALYST_MODEL: 'claude-opus-5-5' }, disallowAnalystLlm: true, fetchImpl: neverFetch })).status, 'ANALYST_LLM_BLOCKED');

  for (const mode of ['existing_report', 'pending_carry', 'window_expired', 'live_mode', 'missing_balance', 'unconfigured_undef'] as const) {
    const trace: string[] = [];
    let clockMs = Date.parse('2026-12-15T08:35:00+09:00');
    const r = await runPreOpenMorningGenerate({
      baseUrl: 'http://127.0.0.1:19999', now: () => clockMs,
      fetchImpl: async (input) => {
        const p = new URL(String(input)).pathname;
        trace.push(p);
        if (p === '/api/kis/check') {
          if (mode === 'window_expired') clockMs = Date.parse('2026-12-15T08:55:01+09:00');
          return Response.json({
            connection: {
              configured: mode === 'unconfigured_undef' ? undefined : true,
              connected: true,
              mode: mode === 'live_mode' ? 'live' : 'paper',
              balance: mode === 'missing_balance' ? null : { cash: 1, totalEquity: 1, positions: [] },
            },
          });
        }
        return Response.json({ report: mode === 'existing_report' ? { id: 'r1', approvedAt: null } : null, pendingCarry: mode === 'pending_carry' });
      },
    });
    assert.equal(r.generateCalls, 0);
    assert.equal(trace.some((p) => FORBIDDEN.includes(p)), false);
    if (mode === 'existing_report') assert.equal(r.status, 'SKIPPED_EXISTING_REPORT');
    if (mode === 'pending_carry') assert.equal(r.status, 'SKIPPED_PENDING_CARRY');
    if (mode === 'window_expired') assert.equal(r.status, 'OUTSIDE_PRE_OPEN_WINDOW');
    if (mode === 'live_mode' || mode === 'missing_balance' || mode === 'unconfigured_undef') assert.equal(r.status, 'KIS_CHECK_FAILED');
  }

  const prevExitCode = process.exitCode;
  const cliLogs: string[] = [];
  const cliExit = await runPreOpenMorningGenerateCli(['--invalid-flag'], { logFn: (l) => cliLogs.push(l) });
  assert.equal(cliExit, 1);
  assert.equal(process.exitCode, prevExitCode, 'logFn 주입 시 전역 process.exitCode를 오염시키지 않는다');
  assert.equal((JSON.parse(cliLogs[0]!) as { status: string }).status, 'INVALID_CLI_ARGS');

  const line = serializeSafeMorningGuardResult({
    event: 'pre_open_morning_generate', ok: false, exitCode: 1, status: 'KIS_CHECK_FAILED', day: '2026-12-15', kstTime: '08:35:00',
    httpRequests: 1, generateCalls: 0, analystModelActive: false, reportCreated: false, candidateCount: null,
    detail: 'account 50123456-01 cash=12,500,000원 appsecret=SYNTH_GUARD_SEC_99',
  });
  assert.equal(line.includes('50123456-01') || line.includes('12,500,000') || line.includes('SYNTH_GUARD_SEC_99'), false);
});

test('#423-2. 실제 makeServer E2E: 기준잔고 확인 -> ifAbsentOnly 단건 관찰 생성 -> 재호출 409 덮어쓰기 차단 및 금지 경로 0건', async (t) => {
  const day = '2026-12-15';
  const nowMs = Date.parse(`${day}T08:35:00+09:00`);
  const origFetch = globalThis.fetch;
  const seenPaths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (u.startsWith('http://127.0.0.1:')) { seenPaths.push(new URL(u).pathname); return origFetch(input, init); }
    return new Response('<rss></rss>', { status: 200 });
  });
  const store = new Store(':memory:');
  const kis = new KisClient({ key: 'k', secret: 's', account: '50123456', product: '01' });
  const conn = { ...disconnectedConnection(true), configured: true, connected: true, mode: 'paper' as const, balance: { cash: 10_000_000, totalEquity: 10_000_000, positions: [] } };
  t.mock.method(kis, 'balance', async () => conn);
  t.mock.method(kis, 'connection', () => conn);
  const srv = await startTestServer(store, kis, undefined, {
    now: () => nowMs, config: { approvalKey: '', htsId: '', session: { date: day, open: '09:00', close: '15:30', verified: true } },
  });
  try {
    const first = await runPreOpenMorningGenerate({ baseUrl: srv.url, nowMs });
    assert.equal(first.status, 'GENERATED_OBSERVATION_ONLY');
    assert.equal(first.reportCreated, true);
    assert.ok(store.morning(kis.accountFingerprint(), day)?.approvedAt === null);

    const raceRes = await origFetch(`${srv.url}/api/morning/generate`, {
      method: 'POST', headers: { Origin: srv.url, 'Content-Type': 'application/json', 'x-workbench': 'local' }, body: JSON.stringify({ ifAbsentOnly: true }),
    });
    assert.equal(raceRes.status, 409);
    assert.equal(((await raceRes.json()) as { reasonCode?: string }).reasonCode, 'REPORT_ALREADY_EXISTS');

    const second = await runPreOpenMorningGenerate({ baseUrl: srv.url, nowMs });
    assert.equal(second.status, 'SKIPPED_EXISTING_REPORT');
    assert.equal(second.generateCalls, 0);
    assert.equal(seenPaths.some((p) => FORBIDDEN.includes(p)), false);
  } finally { await srv.close(); store.close(); }
});
