/**
 * 장기 수정주가 일봉 수집 오케스트레이터 CLI (`scripts/sync-adjusted-daily.ts`) 단위·통합 테스트.
 * - `--help` / `-h` 무네트워크·무파일 exitCode 0
 * - SSRF · 4303 · 비루프백 · 경로/쿼리 주입 · 비허용 API 경로 · SQLite/심볼릭/비정규 락 경로 차단
 * - 23:55 KST 자정 경계 차단(`SKIPPED_NEAR_MIDNIGHT`)
 * - `sync.running` 충돌 보류(`SKIPPED_SYNC_RUNNING`, exitCode 75) 및 4304 미기동(`SKIPPED_SERVER_UNAVAILABLE`, exitCode 75)
 * - `--dry-run` 쓰기 POST 0건
 * - 결정론 UUID 재현성(동일 날짜 동일 ID, 다른 날짜 새 ID)
 * - `069500` 캘린더 불일치 시 나머지 종목 호출 0건 Fail-Closed 중단(`FAILED_REFERENCE_CALENDAR_MISMATCH`)
 * - 정상 전체 수집 완료(`COMPLETED`, `calendar` 전달, `passed`, `datasets` 재조회, 승격 안내 문구) 및 부분 실패(`PARTIAL`)
 * - 2중 커널 소켓 뮤텍스 동시 경합 시 1건 실행·나머지 `SKIPPED_LOCK_HELD`
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { calendarSource, krxHistoricalTradingDates } from '../shared/krx-calendar.ts';
import type { DailyPrice, DailyRun } from '../shared/market-data.ts';
import {
  ADJUSTED_SYNC_DRY_RUN_NOTE,
  ADJUSTED_SYNC_PROMOTION_NOTICE,
  DEFAULT_KIS_LOCK_PATH,
  SYNC_ADJUSTED_DAILY_HELP_TEXT,
  SyncDailyCliError,
  assertAllowedDailyEndpoint,
  assertSafeLockPath,
  buildDeterministicUuid,
  checkMidnightSafety,
  computeKernelSocketHash,
  isJsonMimeContentType,
  isNearKstMidnight,
  parseAndNormalizeCodes,
  parseSyncDailyArgs,
  resolveDefaultTargetToDate,
  runSyncAdjustedDaily,
  validateLoopbackDailyBaseUrl,
} from '../scripts/sync-adjusted-daily.ts';

const execFileAsync = promisify(execFile);

async function listenEphemeral(server: Server): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('임시 포트 바인딩 주소를 확인할 수 없습니다.'));
        return;
      }
      resolve(addr.port);
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

const AFTER_CLOSE_NOW = new Date('2026-12-03T16:10:00+09:00');
const TEST_FROM = '20221205';
const TEST_TO = '20261203';
const FIVE_CODES = '069500,229200,005930,000660,005380';

test('--help / -h는 네트워크·파일 접근 0건으로 exitCode 0 종료한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-help-'));
  try {
    assert.equal(parseSyncDailyArgs(['--help'], { cwd: tmp }).help, true);
    assert.equal(parseSyncDailyArgs(['-h'], { cwd: tmp }).help, true);
    assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /--dry-run/);
    assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /75/);

    const { stdout } = await execFileAsync(
      process.execPath,
      ['--no-warnings', path.resolve('scripts/sync-adjusted-daily.ts'), '--help'],
      { cwd: tmp, encoding: 'utf8', timeout: 10_000 },
    );
    assert.match(stdout, /사용법:/);
    assert.match(stdout, /종료 코드:/);
    assert.equal(existsSync(path.join(tmp, '.local')), false, '--help 실행 시 .local을 생성하면 안 됩니다.');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('SSRF · 4303 · 비루프백 · 경로/쿼리 주입 · 금지 API · SQLite/심볼릭/디렉터리 락 · 종목 정규화 · KST 기본 종료일 규칙을 검증한다', () => {
  // 1) base-url SSRF 및 포트 경계 검증
  assert.equal(validateLoopbackDailyBaseUrl('http://127.0.0.1:4304'), 'http://127.0.0.1:4304');
  assert.equal(validateLoopbackDailyBaseUrl('http://localhost:45123'), 'http://localhost:45123');
  assert.equal(validateLoopbackDailyBaseUrl('http://[::1]:45123'), 'http://[::1]:45123');

  assert.throws(() => validateLoopbackDailyBaseUrl('https://127.0.0.1:4304'), /http:/);
  assert.throws(() => validateLoopbackDailyBaseUrl('http://192.168.0.5:4304'), /루프백/);
  assert.throws(() => validateLoopbackDailyBaseUrl('http://example.com:4304'), /루프백/);
  assert.throws(() => validateLoopbackDailyBaseUrl('http://127.0.0.1:4303'), /프론트엔드 포트/);
  assert.throws(() => validateLoopbackDailyBaseUrl('http://user:pass@127.0.0.1:4304'), /자격증명/);
  assert.throws(() => validateLoopbackDailyBaseUrl('http://127.0.0.1:4304/api'), /경로/);
  assert.throws(() => validateLoopbackDailyBaseUrl('http://127.0.0.1:4304?foo=bar'), /경로/);

  // 2) 허용 화이트리스트 및 금지 API 경로 검증
  const sampleUuid = buildDeterministicUuid('sync-adjusted-daily', '069500', TEST_FROM, TEST_TO, 'adjusted', '20261203');
  assert.equal(assertAllowedDailyEndpoint('GET', '/api/data/sync'), '/api/data/sync');
  assert.equal(assertAllowedDailyEndpoint('GET', '/api/data/daily'), '/api/data/daily');
  assert.equal(assertAllowedDailyEndpoint('GET', '/api/data/daily?limit=20'), '/api/data/daily?limit=20');
  assert.equal(assertAllowedDailyEndpoint('GET', `/api/data/daily/${sampleUuid}`), `/api/data/daily/${sampleUuid}`);
  assert.equal(assertAllowedDailyEndpoint('GET', '/api/research/datasets'), '/api/research/datasets');
  assert.equal(assertAllowedDailyEndpoint('POST', '/api/data/daily'), '/api/data/daily');
  assert.equal(assertAllowedDailyEndpoint('POST', '/api/data/daily/step'), '/api/data/daily/step');

  assert.throws(() => assertAllowedDailyEndpoint('POST', '/api/orders'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedDailyEndpoint('POST', '/api/kis/order'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedDailyEndpoint('POST', '/api/autopilot/arm'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedDailyEndpoint('POST', '/api/trading-settings/draft'), /허용되지 않은 API 경로/);
  assert.throws(() => assertAllowedDailyEndpoint('POST', '/api/data/sync'), /화이트리스트 외/);
  assert.throws(() => assertAllowedDailyEndpoint('GET', '/api/data/daily/../kis/order'), /경로 순회/);

  // 3) 종목코드 정규화(069500 항상 선행)
  assert.deepEqual(parseAndNormalizeCodes('005930,000660'), ['069500', '005930', '000660']);
  assert.deepEqual(parseAndNormalizeCodes('005930,069500,005930'), ['069500', '005930']);
  assert.throws(() => parseAndNormalizeCodes('BAD!'), (err: unknown) => err instanceof SyncDailyCliError);

  // 4) KST 마감 버퍼(15:45) 기준 기본 종료일 및 자정 경계(23:55) 판정
  assert.equal(resolveDefaultTargetToDate(new Date('2026-12-03T15:44:00+09:00')), '20261202');
  assert.equal(resolveDefaultTargetToDate(new Date('2026-12-03T15:45:00+09:00')), '20261203');
  assert.equal(resolveDefaultTargetToDate(new Date('2026-12-05T18:00:00+09:00')), '20261204'); // 토요일 -> 직전 금요일
  assert.equal(isNearKstMidnight(new Date('2026-12-03T23:54:59+09:00')), false);
  assert.equal(isNearKstMidnight(new Date('2026-12-03T23:55:00+09:00')), true);

  // 5) 락 파일 보안 검증(SQLite, 심볼릭 링크, 디렉터리, 비-.lock 확장자, 동일 경로)
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-locksec-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'sync-daily-outside-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    mkdirSync(path.join(tmp, '.local', 'dir.lock'));
    writeFileSync(path.join(outside, 'target.lock'), '{}', 'utf8');
    const symFile = path.join(tmp, '.local', 'sym.lock');
    symlinkSync(path.join(outside, 'target.lock'), symFile);

    assert.throws(
      () => assertSafeLockPath('.local/workspace.sqlite', tmp, '--autopilot-lock-path', false),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_PROTECTED_PATH',
    );
    assert.throws(
      () => assertSafeLockPath('/tmp/workspace.sqlite.lock', tmp, '--kis-lock-path', true),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_PROTECTED_PATH',
    );
    assert.throws(
      () => assertSafeLockPath('.local/bad.txt', tmp, '--autopilot-lock-path', false),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_LOCK_FILENAME',
    );
    assert.throws(
      () => assertSafeLockPath('.local/dir.lock', tmp, '--autopilot-lock-path', false),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_FILE_TYPE',
    );
    assert.throws(
      () => assertSafeLockPath(symFile, tmp, '--autopilot-lock-path', false),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_SYMLINK_PATH',
    );
    assert.throws(
      () =>
        parseSyncDailyArgs(
          [
            '--kis-lock-path',
            '.local/shared.lock',
            '--autopilot-lock-path',
            '.local/shared.lock',
          ],
          { cwd: tmp, now: AFTER_CLOSE_NOW },
        ),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'SAME_LOCK_PATHS',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('결정론 UUID는 동일 (code, from, to, adjusted, captureDate)에서 100% 재현되고 captureDate가 바뀌면 새 ID를 생성한다', () => {
  const id1 = buildDeterministicUuid('sync-adjusted-daily', '069500', TEST_FROM, TEST_TO, 'adjusted', '20261203');
  const id2 = buildDeterministicUuid('sync-adjusted-daily', '069500', TEST_FROM, TEST_TO, 'adjusted', '20261203');
  const idNextDay = buildDeterministicUuid('sync-adjusted-daily', '069500', TEST_FROM, TEST_TO, 'adjusted', '20261204');
  const idOtherCode = buildDeterministicUuid('sync-adjusted-daily', '005930', TEST_FROM, TEST_TO, 'adjusted', '20261203');

  assert.equal(id1, id2);
  assert.notEqual(id1, idNextDay);
  assert.notEqual(id1, idOtherCode);
  assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('23:55 KST 자정 경계에서는 HTTP 호출·락 생성 없이 SKIPPED_NEAR_MIDNIGHT(exit 75)로 즉시 종료하고 --dry-run은 /api/research/datasets만 조회(쓰기·/api/data/sync 0건)한다', async () => {
  const seenRequests: string[] = [];
  const server = createServer((req, res) => {
    seenRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, latest: null, runs: [] }));
      return;
    }
    if (req.url === '/api/research/datasets') {
      res.end(JSON.stringify({ datasets: [] }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-midnight-'));
  const kisLock = path.join(tmp, '.local', 'kis.lock');
  const autoLock = path.join(tmp, '.local', 'autopilot.lock');
  const nearMidnight = new Date('2026-12-03T23:55:30+09:00');
  try {
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: nearMidnight },
    );
    const report = await runSyncAdjustedDaily(opts);
    assert.equal(report.status, 'SKIPPED_NEAR_MIDNIGHT');
    assert.equal(report.exitCode, 75);
    assert.deepEqual(seenRequests, []);
    assert.equal(existsSync(kisLock), false);
    assert.equal(existsSync(autoLock), false);

    // --dry-run은 23:55 KST에서도 순수 readOnly /api/research/datasets 1건만 조회하고 /api/data/sync 및 POST는 0건
    const dryOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
        '--dry-run',
      ],
      { cwd: tmp, now: nearMidnight },
    );
    const dryReport = await runSyncAdjustedDaily(dryOpts);
    assert.equal(dryReport.status, 'DRY_RUN_OK');
    assert.equal(dryReport.exitCode, 0);
    assert.equal(seenRequests.some((r: string) => r.startsWith('POST ')), false);
    assert.equal(seenRequests.some((r: string) => r.includes('/api/data/sync')), false);
    assert.deepEqual(seenRequests, ['GET /api/research/datasets']);
    assert.ok(dryReport.notes.includes(ADJUSTED_SYNC_DRY_RUN_NOTE));
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('sync.running 상태에서는 쓰기 없이 SKIPPED_SYNC_RUNNING(75), 백엔드 미기동 시 SKIPPED_SERVER_UNAVAILABLE(75)를 반환한다', async () => {
  const seenRequests: string[] = [];
  const server = createServer((req, res) => {
    seenRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/data/sync') {
      res.end(JSON.stringify({ running: true, active: { runId: 'sync-1', status: 'running' } }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-running-'));
  const kisLock = path.join(tmp, '.local', 'kis.lock');
  const autoLock = path.join(tmp, '.local', 'autopilot.lock');
  try {
    const runningOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const runningReport = await runSyncAdjustedDaily(runningOpts);
    assert.equal(runningReport.status, 'SKIPPED_SYNC_RUNNING');
    assert.equal(runningReport.exitCode, 75);
    assert.deepEqual(seenRequests, ['GET /api/data/sync']);

    // 서버 종료 후 연결 불가 포트에서 SKIPPED_SERVER_UNAVAILABLE(75) 확인
    await closeServer(server);
    const unavailableReport = await runSyncAdjustedDaily(runningOpts);
    assert.equal(unavailableReport.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(unavailableReport.exitCode, 75);
  } finally {
    if (server.listening) await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('격리 목 서버에서 069500 캘린더 불일치 시 나머지 종목을 단 1건도 호출하지 않고 FAILED_REFERENCE_CALENDAR_MISMATCH로 Fail-Closed 중단한다', async () => {
  const startedCodes: string[] = [];
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const droppedDate = expectedDates[10]!;

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      res.end(JSON.stringify({ datasets: [] }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const code = String(body.code);
      startedCodes.push(code);
      const run: DailyRun = {
        id,
        code,
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: String(body.from),
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, run);
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      // 069500에서 거래일 1건을 누락시켜 불일치 유도
      const bars = expectedDates
        .filter((d) => d !== droppedDate)
        .map((date) => ({ date, open: 35000, high: 35500, low: 34500, close: 35100, volume: 10000 }));
      barsByRun.set(id, bars);
      const completed: DailyRun = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...prev.status, phase: 'partial', complete: false, pages: 1 },
        quality: {
          ...prev.quality,
          state: 'failed',
          missingDates: [droppedDate],
        },
      };
      runs.set(id, completed);
      res.end(JSON.stringify({ run: completed }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-ref-mismatch-'));
  try {
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'autopilot.lock'),
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const report = await runSyncAdjustedDaily(opts);
    assert.equal(report.status, 'FAILED_REFERENCE_CALENDAR_MISMATCH');
    assert.equal(report.exitCode, 1);
    assert.deepEqual(startedCodes, ['069500'], '069500 불일치 시 나머지 종목 호출은 0건이어야 합니다.');
    assert.ok(report.referenceCalendarCheck);
    assert.equal(report.referenceCalendarCheck.verified, false);
    assert.deepEqual(report.referenceCalendarCheck.mismatch, [droppedDate]);
    assert.equal(report.promotionNotice, ADJUSTED_SYNC_PROMOTION_NOTICE);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('정상 전체 수집 완료 시 전 종목 calendar 전달·다중 스텝·quality passed·datasets 재조회·COMPLETED(0) 및 2중 락 동시 경합 시 SKIPPED_LOCK_HELD를 검증한다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();
  const stepCounts = new Map<string, number>();
  const startPayloads: Array<{ code: string; adjustment: string; calendarSource?: string; calendarDatesLen: number; workbenchHeader: string | undefined }> = [];
  let datasetReadCount = 0;
  const holdControl: { release: (() => void) | null } = { release: null };
  let holdGate: Promise<void> | null = null;

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      if (holdGate) await holdGate;
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      datasetReadCount += 1;
      const completedCodes = [...runs.values()].filter((r) => r.coverageComplete && r.quality.state === 'passed').map((r) => r.code);
      const uniqueCodes = [...new Set(completedCodes)];
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              label: '로컬 관측 일봉 데이터셋 (읽기 전용)',
              datasetKind: uniqueCodes.length > 0 ? 'observed_daily_adjusted' : 'observed_daily_raw',
              available: uniqueCodes.length > 0,
              promotable: uniqueCodes.length >= 5,
              tradingDays: uniqueCodes.length > 0 ? expectedDates.length : 0,
              assetCount: uniqueCodes.length,
              datasetSha: uniqueCodes.length > 0 ? 'sha-observed-adjusted' : null,
              sufficiencyStatus: uniqueCodes.length > 0 ? 'SUFFICIENT_FOR_PROMOTION' : 'INSUFFICIENT_DATA',
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const code = String(body.code);
      const cal = body.calendar as { source?: string; dates?: string[] } | undefined;
      startPayloads.push({
        code,
        adjustment: String(body.adjustment),
        calendarSource: cal?.source,
        calendarDatesLen: Array.isArray(cal?.dates) ? cal.dates.length : 0,
        workbenchHeader: req.headers['x-workbench'] as string | undefined,
      });
      const run: DailyRun = {
        id,
        code,
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: String(body.from),
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, run);
      stepCounts.set(id, 0);
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      const stepNo = (stepCounts.get(id) ?? 0) + 1;
      stepCounts.set(id, stepNo);
      // 2스텝 만에 완료되는 다중 페이지 시뮬레이션
      const done = stepNo >= 2;
      if (done) {
        barsByRun.set(
          id,
          expectedDates.map((date) => ({
            date,
            open: 50000,
            high: 50500,
            low: 49500,
            close: 50200,
            volume: 20000,
          })),
        );
      }
      const next: DailyRun = {
        ...prev,
        nextDate: done ? null : expectedDates[Math.floor(expectedDates.length / 2)]!,
        coverageComplete: done,
        status: {
          ...prev.status,
          phase: done ? 'ready' : 'partial',
          complete: done,
          pages: stepNo,
        },
        quality: {
          ...prev.quality,
          state: done ? 'passed' : 'pending',
        },
      };
      runs.set(id, next);
      res.end(JSON.stringify({ run: next }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-e2e-'));
  const kisLock = path.join(tmp, '.local', 'kis.lock');
  const autoLock = path.join(tmp, '.local', 'autopilot.lock');
  try {
    // 1) 동시 2중 락 경합 검증: 첫 실행이 sync 응답 대기 중일 때 두 번째 실행은 SKIPPED_LOCK_HELD
    holdGate = new Promise<void>((resolve) => {
      holdControl.release = resolve;
    });

    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        '005930,229200,069500,000660,005380',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );

    const p1 = runSyncAdjustedDaily(opts);
    // 첫 번째 인스턴스가 2중 커널 락을 잡고 서버 응답을 기다릴 짧은 시간 대기
    await new Promise((r) => setTimeout(r, 40));
    const p2 = runSyncAdjustedDaily(opts);
    const secondReport = await p2;
    assert.equal(secondReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(secondReport.exitCode, 0);

    // autopilotLockPath만 겹치는 경합(서로 다른 kisLockPath)도 SKIPPED_LOCK_HELD + 자체 kisLock 해제 확인
    const altKisLock = path.join(tmp, '.local', 'kis-alt.lock');
    const p3 = runSyncAdjustedDaily({ ...opts, kisLockPath: altKisLock });
    const thirdReport = await p3;
    assert.equal(thirdReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(thirdReport.exitCode, 0);
    assert.equal(existsSync(altKisLock), false, 'autopilotLock 경합 시 선획득 kisLock은 즉시 해제되어야 합니다.');

    holdControl.release?.();
    holdControl.release = null;
    holdGate = null;
    const firstReport = await p1;

    assert.equal(firstReport.status, 'COMPLETED');
    assert.equal(firstReport.exitCode, 0);
    assert.equal(firstReport.referenceCode, '069500');
    assert.deepEqual(firstReport.codes, ['069500', '005930', '229200', '000660', '005380']);
    assert.equal(firstReport.symbols.length, 5);
    assert.ok(firstReport.symbols.every((s) => s.status === 'passed' && s.qualityState === 'passed' && s.pages === 2));
    assert.ok(firstReport.referenceCalendarCheck?.verified);
    assert.deepEqual(firstReport.referenceCalendarCheck?.mismatch, []);
    assert.equal(startPayloads.length, 5);
    assert.equal(startPayloads[0]!.code, '069500');
    for (const p of startPayloads) {
      assert.equal(p.adjustment, 'adjusted');
      assert.equal(p.calendarSource, calendarSource);
      assert.equal(p.calendarDatesLen, expectedDates.length);
      assert.equal(p.workbenchHeader, 'local');
    }
    assert.ok(datasetReadCount >= 2, '수집 전·후 GET /api/research/datasets가 재조회되어야 합니다.');
    assert.equal(firstReport.observedAfter?.datasetKind, 'observed_daily_adjusted');
    assert.equal(firstReport.observedAfter?.tradingDays, expectedDates.length);
    assert.equal(firstReport.observedAfter?.assetCount, 5);
    assert.equal(firstReport.observedAfter?.promotable, true);
    assert.equal(firstReport.promotionNotice, ADJUSTED_SYNC_PROMOTION_NOTICE);
    assert.equal(existsSync(kisLock), false, '종료 후 kisLock은 해제되어야 합니다.');
    assert.equal(existsSync(autoLock), false, '종료 후 autopilotLock은 해제되어야 합니다.');
  } finally {
    holdControl.release?.();
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('069500 통과 후 일부 비기준 종목에서 step 오류가 발생하면 나머지 종목을 계속 처리하고 PARTIAL(exit 1)을 반환한다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              datasetKind: 'observed_daily_adjusted',
              available: true,
              promotable: false,
              tradingDays: expectedDates.length,
              assetCount: 4,
              datasetSha: 'sha-partial',
              sufficiencyStatus: 'SUFFICIENT_FOR_PROMOTION',
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const code = String(body.code);
      const run: DailyRun = {
        id,
        code,
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: String(body.from),
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, run);
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      if (prev.code === '000660') {
        const failed: DailyRun = {
          ...prev,
          status: { ...prev.status, phase: 'error', complete: false, error: 'KIS 속도 제한 초과' },
        };
        runs.set(id, failed);
        res.end(JSON.stringify({ run: failed }));
        return;
      }
      barsByRun.set(
        id,
        expectedDates.map((date) => ({
          date,
          open: 50000,
          high: 50500,
          low: 49500,
          close: 50200,
          volume: 10000,
        })),
      );
      const next: DailyRun = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
        quality: { ...prev.quality, state: 'passed' },
      };
      runs.set(id, next);
      res.end(JSON.stringify({ run: next }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-partial-'));
  try {
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'autopilot.lock'),
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const report = await runSyncAdjustedDaily(opts);
    assert.equal(report.status, 'PARTIAL');
    assert.equal(report.exitCode, 1);
    assert.equal(report.symbols.filter((s) => s.status === 'passed').length, 4);
    const failedSym = report.symbols.find((s) => s.code === '000660');
    assert.ok(failedSym);
    assert.equal(failedSym.status, 'failed');
    assert.match(failedSym.error ?? '', /속도 제한/);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R1 Astra Major 1 + Carbon Minor 1] 23:54:59 시작 후 다음 step/종목 직전 23:55:00 또는 자정(00:00:01) 도달 시 추가 POST 0건으로 즉시 중단(exit 75)하고 실행 시점 runCaptureDate를 단일 기준으로 사용한다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  let currentNow = new Date('2026-12-03T23:54:59+09:00');
  let postCount = 0;
  let capturedRunId: string | null = null;
  let nextClockOnPost: Date | null = null;

  assert.equal(checkMidnightSafety(() => new Date('2026-12-03T23:54:59+09:00'), '20261203').ok, true);
  assert.equal(checkMidnightSafety(() => new Date('2026-12-03T23:55:00+09:00'), '20261203').ok, false);
  const rolloverCheck = checkMidnightSafety(() => new Date('2026-12-04T00:00:01+09:00'), '20261203');
  assert.equal(rolloverCheck.ok, false);
  if (!rolloverCheck.ok) {
    assert.equal(rolloverCheck.status, 'ABORTED_MIDNIGHT_ROLLOVER');
    assert.equal(rolloverCheck.exitCode, 75);
  }

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      res.end(JSON.stringify({ datasets: [] }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      postCount += 1;
      const body = await readJsonBody(req);
      capturedRunId = String(body.id);
      if (nextClockOnPost) {
        currentNow = nextClockOnPost;
      }
      const run: DailyRun = {
        id: capturedRunId,
        code: String(body.code),
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: currentNow.toISOString(),
        captureDate: '20261203',
        nextDate: expectedDates[0]!,
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: currentNow.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      postCount += 1;
      res.end(JSON.stringify({ error: 'step POST는 자정 가드로 호출되면 안 됩니다.' }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r1-midnight-'));
  try {
    const baseOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'autopilot.lock'),
      ],
      { cwd: tmp, now: new Date('2026-12-02T16:00:00+09:00') },
    );

    // 시나리오 A: 23:54:59 시작 -> POST /api/data/daily 직후 23:55:00 도달 -> step POST 0건으로 SKIPPED_NEAR_MIDNIGHT(75)
    postCount = 0;
    currentNow = new Date('2026-12-03T23:54:59+09:00');
    nextClockOnPost = new Date('2026-12-03T23:55:00+09:00');
    const rNear = await runSyncAdjustedDaily({ ...baseOpts, now: () => currentNow });
    assert.equal(rNear.status, 'SKIPPED_NEAR_MIDNIGHT');
    assert.equal(rNear.exitCode, 75);
    assert.equal(postCount, 1, '23:55:00 도달 직후 step POST는 0건이어야 합니다.');
    assert.equal(rNear.captureDate, '20261203', '파싱 시점(20261202)이 아닌 실행 시점 runCaptureDate(20261203)를 사용해야 합니다.');
    assert.equal(
      capturedRunId,
      buildDeterministicUuid('sync-adjusted-daily', '069500', TEST_FROM, TEST_TO, 'adjusted', '20261203'),
    );

    // 시나리오 B: 23:54:59 시작 -> POST /api/data/daily 직후 자정 경과(00:00:01) -> step POST 0건으로 ABORTED_MIDNIGHT_ROLLOVER(75)
    postCount = 0;
    currentNow = new Date('2026-12-03T23:54:59+09:00');
    nextClockOnPost = new Date('2026-12-04T00:00:01+09:00');
    const rRollover = await runSyncAdjustedDaily({ ...baseOpts, now: () => currentNow });
    assert.equal(rRollover.status, 'ABORTED_MIDNIGHT_ROLLOVER');
    assert.equal(rRollover.exitCode, 75);
    assert.equal(postCount, 1, '자정 경과 직후 step POST는 0건이어야 합니다.');
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R1 Carbon Major 3] 2번째 종목 step 중 409 COLLECTION_ACTIVE 또는 연결 단절 시 3번째 종목 호출 0건 및 exitCode 75로 즉시 중단한다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const startedCodes: string[] = [];
  let mode: 'conflict409' | 'dropConn' = 'conflict409';
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();

  const makeMockServer = () =>
    createServer(async (req, res) => {
      const urlPath = req.url ?? '/';
      if (req.method === 'GET' && urlPath === '/api/data/sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ active: null, runs: [] }));
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/research/datasets') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ datasets: [] }));
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/data/daily') {
        const body = await readJsonBody(req);
        const id = String(body.id);
        const code = String(body.code);
        startedCodes.push(code);
        const run: DailyRun = {
          id,
          code,
          from: String(body.from),
          to: String(body.to),
          adjustment: 'adjusted',
          calendar: body.calendar as DailyRun['calendar'],
          source: 'kis-rest',
          exchange: 'KRX',
          endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
          startedAt: AFTER_CLOSE_NOW.toISOString(),
          captureDate: '20261203',
          nextDate: String(body.from),
          coverageComplete: false,
          status: {
            environment: 'kis-paper',
            source: 'kis-rest',
            phase: 'partial',
            complete: false,
            staleAfterMs: 86_400_000,
            observedAt: AFTER_CLOSE_NOW.toISOString(),
            lastSuccessAt: null,
            error: null,
            pages: 0,
          },
          quality: {
            state: 'pending',
            missingDates: [],
            unexpectedDates: [],
            candidateMissingDates: [],
            duplicates: 0,
            emptyWindows: [],
          },
        };
        runs.set(id, run);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ run }));
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
        const body = await readJsonBody(req);
        const id = String(body.id);
        const prev = runs.get(id)!;
        if (prev.code === '229200') {
          if (mode === 'conflict409') {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ reasonCode: 'COLLECTION_ACTIVE', error: '장후 시세 동기화가 진행 중입니다.' }));
            return;
          }
          req.socket.destroy();
          return;
        }
        barsByRun.set(
          id,
          expectedDates.map((date) => ({
            date,
            open: 50000,
            high: 50500,
            low: 49500,
            close: 50200,
            volume: 10000,
          })),
        );
        const next: DailyRun = {
          ...prev,
          nextDate: null,
          coverageComplete: true,
          status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
          quality: { ...prev.quality, state: 'passed' },
        };
        runs.set(id, next);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ run: next }));
        return;
      }
      if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
        const id = urlPath.slice('/api/data/daily/'.length);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });

  const server = makeMockServer();
  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r1-abort-'));
  try {
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'autopilot.lock'),
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );

    // 1) 409 COLLECTION_ACTIVE -> SKIPPED_SYNC_RUNNING (75), 3번째 종목(005930 등) 호출 0건
    startedCodes.length = 0;
    mode = 'conflict409';
    const r409 = await runSyncAdjustedDaily(opts);
    assert.equal(r409.status, 'SKIPPED_SYNC_RUNNING');
    assert.equal(r409.exitCode, 75);
    assert.deepEqual(startedCodes, ['069500', '229200']);

    // 2) 소켓 연결 단절 -> SKIPPED_SERVER_UNAVAILABLE (75), 3번째 종목 호출 0건
    startedCodes.length = 0;
    mode = 'dropConn';
    const rDrop = await runSyncAdjustedDaily(opts);
    assert.equal(rDrop.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(rDrop.exitCode, 75);
    assert.deepEqual(startedCodes, ['069500', '229200']);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R1 Carbon Major 2 + Astra Minor 2 + Astra Minor 1] --years 3 제한 · promotable=false PARTIAL · 단기/부분 범위 COMPLETED_PARTIAL_SCOPE(0) · HTTP 200 HTML 비-JSON 거부를 검증한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r1-scope-'));
  try {
    // 1) 표준 모드에서 --years 3 거부, --years 3 --allow-short 허용
    assert.throws(
      () => parseSyncDailyArgs(['--years', '3'], { cwd: tmp, now: AFTER_CLOSE_NOW }),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_YEARS',
    );
    const shortParsed = parseSyncDailyArgs(['--years', '3', '--allow-short'], {
      cwd: tmp,
      now: AFTER_CLOSE_NOW,
    });
    assert.equal(shortParsed.years, 3);
    assert.equal(shortParsed.allowShort, true);
    assert.ok(shortParsed.expectedDates.length > 700 && shortParsed.expectedDates.length < 756);

    let mockPromotable = false;
    let mockHtmlMode: 'none' | 'html200' | 'array200' = 'none';
    const runs = new Map<string, DailyRun>();
    const barsByRun = new Map<string, DailyPrice[]>();

    const server = createServer(async (req, res) => {
      const urlPath = req.url ?? '/';
      if (mockHtmlMode === 'html200') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>Vite index fallback</body></html>');
        return;
      }
      if (mockHtmlMode === 'array200') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('[]');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.method === 'GET' && urlPath === '/api/data/sync') {
        res.end(JSON.stringify({ active: null, runs: [] }));
        return;
      }
      if (req.method === 'GET' && urlPath === '/api/research/datasets') {
        const completed = [...runs.values()].filter((r) => r.coverageComplete && r.quality.state === 'passed');
        const lastRun = completed[completed.length - 1];
        const days = lastRun?.calendar?.dates.length ?? 0;
        res.end(
          JSON.stringify({
            datasets: [
              {
                id: 'observed-daily-local',
                datasetKind: completed.length > 0 ? 'observed_daily_adjusted' : 'observed_daily_raw',
                available: completed.length > 0,
                promotable: mockPromotable,
                tradingDays: days,
                assetCount: new Set(completed.map((r) => r.code)).size,
                datasetSha: completed.length > 0 ? 'sha-test' : null,
                sufficiencyStatus: days >= 756 ? 'SUFFICIENT_FOR_PROMOTION' : 'INSUFFICIENT_FOR_PROMOTION',
              },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/data/daily') {
        const body = await readJsonBody(req);
        const id = String(body.id);
        const run: DailyRun = {
          id,
          code: String(body.code),
          from: String(body.from),
          to: String(body.to),
          adjustment: 'adjusted',
          calendar: body.calendar as DailyRun['calendar'],
          source: 'kis-rest',
          exchange: 'KRX',
          endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
          startedAt: AFTER_CLOSE_NOW.toISOString(),
          captureDate: '20261203',
          nextDate: String(body.from),
          coverageComplete: false,
          status: {
            environment: 'kis-paper',
            source: 'kis-rest',
            phase: 'partial',
            complete: false,
            staleAfterMs: 86_400_000,
            observedAt: AFTER_CLOSE_NOW.toISOString(),
            lastSuccessAt: null,
            error: null,
            pages: 0,
          },
          quality: {
            state: 'pending',
            missingDates: [],
            unexpectedDates: [],
            candidateMissingDates: [],
            duplicates: 0,
            emptyWindows: [],
          },
        };
        runs.set(id, run);
        res.end(JSON.stringify({ run }));
        return;
      }
      if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
        const body = await readJsonBody(req);
        const id = String(body.id);
        const prev = runs.get(id)!;
        const dates = prev.calendar?.dates ?? [];
        barsByRun.set(
          id,
          dates.map((date) => ({
            date,
            open: 50000,
            high: 50500,
            low: 49500,
            close: 50200,
            volume: 10000,
          })),
        );
        const next: DailyRun = {
          ...prev,
          nextDate: null,
          coverageComplete: true,
          status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
          quality: { ...prev.quality, state: 'passed' },
        };
        runs.set(id, next);
        res.end(JSON.stringify({ run: next }));
        return;
      }
      if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
        const id = urlPath.slice('/api/data/daily/'.length);
        res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
        return;
      }
      res.end('{}');
    });

    const port = await listenEphemeral(server);
    try {
      // 2) [Astra Minor 1] HTTP 200 HTML 응답 거부 (DRY_RUN_OK 오인 금지)
      mockHtmlMode = 'html200';
      const dryHtmlOpts = parseSyncDailyArgs(
        [
          '--base-url',
          `http://127.0.0.1:${port}`,
          '--from',
          TEST_FROM,
          '--to',
          TEST_TO,
          '--dry-run',
          '--kis-lock-path',
          path.join(tmp, '.local', 'kis.lock'),
          '--autopilot-lock-path',
          path.join(tmp, '.local', 'autopilot.lock'),
        ],
        { cwd: tmp, now: AFTER_CLOSE_NOW },
      );
      const htmlRes = await runSyncAdjustedDaily(dryHtmlOpts);
      assert.equal(htmlRes.status, 'FAILED');
      assert.equal(htmlRes.errorCode, 'INVALID_CONTENT_TYPE');
      assert.equal(htmlRes.exitCode, 1);

      mockHtmlMode = 'array200';
      const arrRes = await runSyncAdjustedDaily(dryHtmlOpts);
      assert.equal(arrRes.status, 'FAILED');
      assert.equal(arrRes.errorCode, 'INVALID_JSON_RESPONSE');
      assert.equal(arrRes.exitCode, 1);
      mockHtmlMode = 'none';

      // 3) 표준 모드에서 observed.promotable === false -> COMPLETED가 아닌 PARTIAL(1)
      runs.clear();
      barsByRun.clear();
      mockPromotable = false;
      const stdOpts = parseSyncDailyArgs(
        [
          '--base-url',
          `http://127.0.0.1:${port}`,
          '--from',
          TEST_FROM,
          '--to',
          TEST_TO,
          '--codes',
          FIVE_CODES,
          '--step-delay-ms',
          '0',
          '--kis-lock-path',
          path.join(tmp, '.local', 'kis.lock'),
          '--autopilot-lock-path',
          path.join(tmp, '.local', 'autopilot.lock'),
        ],
        { cwd: tmp, now: AFTER_CLOSE_NOW },
      );
      const notPromotableRes = await runSyncAdjustedDaily(stdOpts);
      assert.equal(notPromotableRes.status, 'PARTIAL');
      assert.equal(notPromotableRes.promotionReady, false);
      assert.equal(notPromotableRes.exitCode, 1);

      // 4) --years 3 --allow-short 전 종목 passed -> COMPLETED_PARTIAL_SCOPE(0), promotionReady: false
      runs.clear();
      barsByRun.clear();
      const shortRunOpts = parseSyncDailyArgs(
        [
          '--base-url',
          `http://127.0.0.1:${port}`,
          '--years',
          '3',
          '--allow-short',
          '--codes',
          FIVE_CODES,
          '--step-delay-ms',
          '0',
          '--kis-lock-path',
          path.join(tmp, '.local', 'kis.lock'),
          '--autopilot-lock-path',
          path.join(tmp, '.local', 'autopilot.lock'),
        ],
        { cwd: tmp, now: AFTER_CLOSE_NOW },
      );
      const shortRes = await runSyncAdjustedDaily(shortRunOpts);
      assert.equal(shortRes.status, 'COMPLETED_PARTIAL_SCOPE');
      assert.equal(shortRes.promotionReady, false);
      assert.equal(shortRes.exitCode, 0);

      // 5) 3종목(<5종목) 부분 수집 전 종목 passed -> COMPLETED_PARTIAL_SCOPE(0), promotionReady: false
      runs.clear();
      barsByRun.clear();
      const threeCodesOpts = parseSyncDailyArgs(
        [
          '--base-url',
          `http://127.0.0.1:${port}`,
          '--from',
          TEST_FROM,
          '--to',
          TEST_TO,
          '--codes',
          '069500,229200,005930',
          '--step-delay-ms',
          '0',
          '--kis-lock-path',
          path.join(tmp, '.local', 'kis.lock'),
          '--autopilot-lock-path',
          path.join(tmp, '.local', 'autopilot.lock'),
        ],
        { cwd: tmp, now: AFTER_CLOSE_NOW },
      );
      const threeRes = await runSyncAdjustedDaily(threeCodesOpts);
      assert.equal(threeRes.status, 'COMPLETED_PARTIAL_SCOPE');
      assert.equal(threeRes.promotionReady, false);
      assert.equal(threeRes.exitCode, 0);
    } finally {
      await closeServer(server);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R3 Astra Major 1] 2번째 종목 step이 HTTP 200 헤더 전송 후 본문 읽기에서 ECONNRESET 단절 시 후속 종목 POST 0건 · exitCode 75 · 두 락 해제를 보장한다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const startedCodes: string[] = [];
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ datasets: [] }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const code = String(body.code);
      startedCodes.push(code);
      const run: DailyRun = {
        id,
        code,
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: String(body.from),
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, run);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      if (prev.code === '229200') {
        // HTTP 200 JSON 헤더 및 일부 본문 전송 후 소켓 RST(ECONNRESET)로 스트림 단절 재현
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': '512',
        });
        res.write('{"run":{"id":"truncated');
        res.socket?.resetAndDestroy();
        return;
      }
      barsByRun.set(
        id,
        expectedDates.map((date) => ({
          date,
          open: 50000,
          high: 50500,
          low: 49500,
          close: 50200,
          volume: 10000,
        })),
      );
      const next: DailyRun = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
        quality: { ...prev.quality, state: 'passed' },
      };
      runs.set(id, next);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run: next }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r3-econnreset-'));
  const kisLock = path.join(tmp, '.local', 'kis.lock');
  const autoLock = path.join(tmp, '.local', 'autopilot.lock');
  try {
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const report = await runSyncAdjustedDaily(opts);
    assert.equal(report.status, 'SKIPPED_SERVER_UNAVAILABLE');
    assert.equal(report.exitCode, 75);
    assert.deepEqual(
      startedCodes,
      ['069500', '229200'],
      '2번째 종목 본문 스트림 ECONNRESET 후 3~5번째 종목 POST는 0건이어야 합니다.',
    );
    assert.equal(existsSync(autoLock), false, 'autopilotLock은 해제되어야 합니다.');
    assert.equal(existsSync(kisLock), false, 'kisLock은 해제되어야 합니다.');
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R3 Astra Major 2 + Carbon Minor 1] MIME essence 엄격 검사 · --dry-run 200 {} 스키마 거부 · observed.promotable="false" 문자열 비승격(PARTIAL 1)을 검증한다', async () => {
  // 1) MIME essence 단위 검증
  assert.equal(isJsonMimeContentType('application/json'), true);
  assert.equal(isJsonMimeContentType('application/json; charset=utf-8'), true);
  assert.equal(isJsonMimeContentType('application/problem+json; charset=utf-8'), true);
  assert.equal(isJsonMimeContentType('text/plain; charset=utf-8; hint=application/json'), false);
  assert.equal(isJsonMimeContentType('text/plain; profile=application/json'), false);
  assert.equal(isJsonMimeContentType('text/html; charset=utf-8'), false);
  assert.equal(isJsonMimeContentType(''), false);

  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();
  let datasetScenario: 'spoofedMime' | 'emptyObj' | 'stringFalsePromotable' = 'spoofedMime';

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      if (datasetScenario === 'spoofedMime') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8; hint=application/json' });
        res.end(JSON.stringify({ datasets: [] }));
        return;
      }
      if (datasetScenario === 'emptyObj') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              datasetKind: 'observed_daily_adjusted',
              available: true,
              promotable: 'false',
              tradingDays: expectedDates.length,
              assetCount: 5,
              datasetSha: 'sha-string-false',
              sufficiencyStatus: 'SUFFICIENT_FOR_PROMOTION',
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const run: DailyRun = {
        id,
        code: String(body.code),
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: String(body.from),
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, run);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      barsByRun.set(
        id,
        expectedDates.map((date) => ({
          date,
          open: 50000,
          high: 50500,
          low: 49500,
          close: 50200,
          volume: 10000,
        })),
      );
      const next: DailyRun = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
        quality: { ...prev.quality, state: 'passed' },
      };
      runs.set(id, next);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run: next }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r3-mime-schema-'));
  try {
    const dryOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--dry-run',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'autopilot.lock'),
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );

    // 2) text/plain; charset=utf-8; hint=application/json 거부
    datasetScenario = 'spoofedMime';
    const spoofedRes = await runSyncAdjustedDaily(dryOpts);
    assert.equal(spoofedRes.status, 'FAILED');
    assert.equal(spoofedRes.errorCode, 'INVALID_CONTENT_TYPE');
    assert.equal(spoofedRes.exitCode, 1);

    // 3) --dry-run 200 application/json {} 스키마 미달 거부 (DRY_RUN_OK 오인 차단)
    datasetScenario = 'emptyObj';
    const emptyRes = await runSyncAdjustedDaily(dryOpts);
    assert.equal(emptyRes.status, 'FAILED');
    assert.equal(emptyRes.errorCode, 'INVALID_DATASETS_SCHEMA');
    assert.equal(emptyRes.exitCode, 1);

    // 4) observed.promotable = "false" (문자열) -> COMPLETED(0)이 아닌 PARTIAL(1), promotionReady === false
    datasetScenario = 'stringFalsePromotable';
    const stdOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'autopilot.lock'),
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const stringFalseRes = await runSyncAdjustedDaily(stdOpts);
    assert.equal(stringFalseRes.status, 'PARTIAL');
    assert.equal(stringFalseRes.promotionReady, false);
    assert.equal(stringFalseRes.observedAfter?.promotable, false);
    assert.equal(stringFalseRes.exitCode, 1);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R4 M-1] 0바이트 OS flock 모사 파일(mtime 20초 과거) 및 비-JSON 외부 락 파일은 절대 rename/unlink되지 않고 원본 inode·크기가 100% 보존된다', async () => {
  assert.equal(DEFAULT_KIS_LOCK_PATH, '/tmp/gon-stock03-kis-sync.lock');
  assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /flock -n \/tmp\/gon-stock03-kis\.lock/);

  let httpCalls = 0;
  const server = createServer((_req, res) => {
    httpCalls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ active: null, runs: [] }));
  });
  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r4-flock-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const flockFile = path.join(tmp, '.local', 'external-flock.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');

    // 1) 0바이트 flock 파일 + mtime 20초 과거 설정
    writeFileSync(flockFile, '', 'utf8');
    const past = new Date(Date.now() - 20_000);
    utimesSync(flockFile, past, past);
    const beforeZeroStat = lstatSync(flockFile);
    assert.equal(beforeZeroStat.size, 0);

    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--kis-lock',
        flockFile,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const zeroReport = await runSyncAdjustedDaily(opts);
    assert.equal(zeroReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(zeroReport.errorCode, 'FOREIGN_LOCK_FILE');
    assert.equal(httpCalls, 0);
    const afterZeroStat = lstatSync(flockFile);
    assert.equal(afterZeroStat.ino, beforeZeroStat.ino, '0바이트 flock 파일 inode가 절대 교체되어서는 안 됩니다.');
    assert.equal(afterZeroStat.size, 0, '0바이트 flock 파일 크기가 1바이트도 변경되어서는 안 됩니다.');

    // 2) 비-JSON 외부 텍스트 락 파일(mtime 20초 과거)도 동일하게 원본 inode·내용 100% 보존
    const textLockFile = path.join(tmp, '.local', 'foreign-text.lock');
    writeFileSync(textLockFile, 'external-worker-lock\n', 'utf8');
    utimesSync(textLockFile, past, past);
    const beforeTextStat = lstatSync(textLockFile);

    const textReport = await runSyncAdjustedDaily({ ...opts, kisLockPath: textLockFile });
    assert.equal(textReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(textReport.errorCode, 'FOREIGN_LOCK_FILE');
    assert.equal(httpCalls, 0);
    const afterTextStat = lstatSync(textLockFile);
    assert.equal(afterTextStat.ino, beforeTextStat.ino);
    assert.equal(readFileSync(textLockFile, 'utf8'), 'external-worker-lock\n');
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R4 M-2] 심볼릭 링크 cwd 경유 락 경로와 실경로가 동일한 realpathSync 정규화 경로 및 커널 추상 소켓 SHA-256 해시를 산출한다', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'sync-daily-r4-realpath-'));
  try {
    const realCwd = path.join(base, 'real-workspace');
    const symCwd = path.join(base, 'sym-workspace');
    mkdirSync(path.join(realCwd, '.local'), { recursive: true });
    symlinkSync(realCwd, symCwd);

    // 기존 디렉터리 존재 시
    const resolvedFromReal = assertSafeLockPath(
      '.local/research-autopilot.lock',
      realCwd,
      '--autopilot-lock-path',
      false,
    );
    const resolvedFromSym = assertSafeLockPath(
      '.local/research-autopilot.lock',
      symCwd,
      '--autopilot-lock-path',
      false,
    );
    const expectedRealPath = path.join(realpathSync(realCwd), '.local', 'research-autopilot.lock');
    assert.equal(resolvedFromReal, expectedRealPath);
    assert.equal(resolvedFromSym, expectedRealPath);
    assert.equal(
      computeKernelSocketHash(resolvedFromSym),
      computeKernelSocketHash(resolvedFromReal),
    );

    // 미생성 하위 디렉터리(.local/nested/k.lock)에서도 동일한 실경로·소켓 해시 보장
    const nestedFromReal = assertSafeLockPath(
      '.local/nested/kis-sync.lock',
      realCwd,
      '--kis-lock-path',
      true,
    );
    const nestedFromSym = assertSafeLockPath(
      '.local/nested/kis-sync.lock',
      symCwd,
      '--kis-lock-path',
      true,
    );
    assert.equal(nestedFromSym, nestedFromReal);
    assert.equal(
      computeKernelSocketHash(nestedFromSym),
      computeKernelSocketHash(nestedFromReal),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('[R4 m-3] 커널 소켓 미바인딩 상태에서 expiresAt이 만료된 유효 JSON .lock(살아있는 process.pid 포함)은 안전 회수되어 실행되고, 미만료 락은 보존 스킵된다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      const completed = [...runs.values()].filter((r) => r.coverageComplete && r.quality.state === 'passed');
      const count = new Set(completed.map((r) => r.code)).size;
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              datasetKind: count > 0 ? 'observed_daily_adjusted' : 'observed_daily_raw',
              available: count > 0,
              promotable: count >= 5,
              tradingDays: count > 0 ? expectedDates.length : 0,
              assetCount: count,
              datasetSha: count > 0 ? 'sha-ttl' : null,
              sufficiencyStatus: count >= 5 ? 'SUFFICIENT_FOR_PROMOTION' : 'INSUFFICIENT_DATA',
            },
          ],
        }),
      );
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const run: DailyRun = {
        id,
        code: String(body.code),
        from: String(body.from),
        to: String(body.to),
        adjustment: 'adjusted',
        calendar: body.calendar as DailyRun['calendar'],
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: String(body.from),
        coverageComplete: false,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'partial',
          complete: false,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: null,
          error: null,
          pages: 0,
        },
        quality: {
          state: 'pending',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, run);
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      barsByRun.set(
        id,
        expectedDates.map((date) => ({
          date,
          open: 50000,
          high: 50500,
          low: 49500,
          close: 50200,
          volume: 10000,
        })),
      );
      const next: DailyRun = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
        quality: { ...prev.quality, state: 'passed' },
      };
      runs.set(id, next);
      res.end(JSON.stringify({ run: next }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      res.end(JSON.stringify({ run: runs.get(id), bars: barsByRun.get(id) ?? [] }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-r4-ttl-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const kisLock = path.join(tmp, '.local', 'kis-sync.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--from',
        TEST_FROM,
        '--to',
        TEST_TO,
        '--codes',
        FIVE_CODES,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );

    // 1) 미만료(expiresAt 미래) + 생존 PID -> 회수하지 않고 SKIPPED_LOCK_HELD
    writeFileSync(
      kisLock,
      JSON.stringify({
        pid: process.pid,
        token: 'active-live-token',
        owner: 'sync-adjusted-daily',
        startedAt: new Date(AFTER_CLOSE_NOW.getTime() - 60_000).toISOString(),
        expiresAt: new Date(AFTER_CLOSE_NOW.getTime() + 600_000).toISOString(),
      }),
      'utf8',
    );
    const activeReport = await runSyncAdjustedDaily(opts);
    assert.equal(activeReport.status, 'SKIPPED_LOCK_HELD');
    assert.equal(activeReport.errorCode, null);

    // 2) 만료(expiresAt 과거) + 생존 PID(PID 재사용 시나리오) -> 스테일 회수 후 정상 COMPLETED(0)
    writeFileSync(
      kisLock,
      JSON.stringify({
        pid: process.pid,
        token: 'expired-stale-token',
        owner: 'sync-adjusted-daily',
        startedAt: new Date(AFTER_CLOSE_NOW.getTime() - 7_200_000).toISOString(),
        expiresAt: new Date(AFTER_CLOSE_NOW.getTime() - 600_000).toISOString(),
      }),
      'utf8',
    );
    const recoveredReport = await runSyncAdjustedDaily(opts);
    assert.equal(recoveredReport.status, 'COMPLETED');
    assert.equal(recoveredReport.promotionReady, true);
    assert.equal(recoveredReport.exitCode, 0);
    assert.equal(existsSync(kisLock), false);
    assert.equal(existsSync(autoLock), false);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[R5 Astra R4 M-2] 심볼릭 링크 cwd에서 parseSyncDailyArgs + runSyncAdjustedDaily(--dry-run) end-to-end 실행 시 자가 거절 없이 DRY_RUN_OK(GET 1건)로 성공하고 realCwd와 동일한 락 경로·소켓 해시를 유지한다', async () => {
  const seenRequests: string[] = [];
  const server = createServer((req, res) => {
    seenRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/research/datasets') {
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              datasetKind: 'observed_daily_adjusted',
              available: true,
              promotable: true,
              tradingDays: 950,
              assetCount: 5,
              datasetSha: 'sha-sym-cwd',
              sufficiencyStatus: 'SUFFICIENT_FOR_PROMOTION',
            },
          ],
        }),
      );
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const base = mkdtempSync(path.join(tmpdir(), 'sync-daily-r5-symcwd-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'sync-daily-r5-outside-'));
  try {
    const realCwd = path.join(base, 'real-repo');
    const symlinkCwd = path.join(base, 'symlink-repo');
    mkdirSync(path.join(realCwd, '.local'), { recursive: true });
    symlinkSync(realCwd, symlinkCwd);

    const commonArgs = [
      '--base-url',
      `http://127.0.0.1:${port}`,
      '--from',
      TEST_FROM,
      '--to',
      TEST_TO,
      '--codes',
      FIVE_CODES,
      '--dry-run',
    ];

    // 1) 심볼릭 링크 cwd end-to-end (--dry-run) -> FORBIDDEN_LOCK_PATH 없이 DRY_RUN_OK + GET /api/research/datasets 1회
    const symOpts = parseSyncDailyArgs(commonArgs, { cwd: symlinkCwd, now: AFTER_CLOSE_NOW });
    assert.equal(symOpts.cwd, path.resolve(symlinkCwd));
    const symReport = await runSyncAdjustedDaily(symOpts);
    assert.equal(symReport.status, 'DRY_RUN_OK');
    assert.equal(symReport.exitCode, 0);
    assert.deepEqual(seenRequests, ['GET /api/research/datasets']);

    // 2) 실경로 realCwd 실행과 정규화 락 경로 및 커널 추상 소켓 SHA-256 해시 100% 일치
    const realOpts = parseSyncDailyArgs(commonArgs, { cwd: realCwd, now: AFTER_CLOSE_NOW });
    const realReport = await runSyncAdjustedDaily(realOpts);
    assert.equal(realReport.status, 'DRY_RUN_OK');
    assert.equal(realReport.exitCode, 0);
    assert.equal(symOpts.autopilotLockPath, realOpts.autopilotLockPath);
    assert.equal(symOpts.kisLockPath, realOpts.kisLockPath);
    assert.equal(
      computeKernelSocketHash(symOpts.autopilotLockPath),
      computeKernelSocketHash(realOpts.autopilotLockPath),
    );
    assert.equal(
      computeKernelSocketHash(symOpts.kisLockPath),
      computeKernelSocketHash(realOpts.kisLockPath),
    );

    // 3) 심볼릭 cwd에서도 경계 밖 탈출(../outside.lock) 및 .local 내부 외부 심볼릭 디렉터리는 여전히 엄격 차단
    assert.throws(
      () => assertSafeLockPath('../outside.lock', symlinkCwd, '--autopilot-lock-path', false),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_LOCK_PATH',
    );
    const escapeLink = path.join(realCwd, '.local', 'escape-dir');
    symlinkSync(outside, escapeLink);
    assert.throws(
      () =>
        assertSafeLockPath(
          '.local/escape-dir/hijack.lock',
          symlinkCwd,
          '--autopilot-lock-path',
          false,
        ),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_SYMLINK_PATH',
    );
  } finally {
    await closeServer(server);
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
