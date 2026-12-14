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
  readdirSync,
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
import { parseAst } from 'vite';
import { calendarSource, krxHistoricalTradingDates } from '../shared/krx-calendar.ts';
import type { DailyPrice, DailyRun } from '../shared/market-data.ts';
import {
  crossCheckCorporateActionFactors,
  type CorporateActionEventRecord,
} from '../shared/quant/corporate-actions.ts';
import { KisClient } from '../server/kis.ts';
import { MarketData } from '../server/market-data.ts';
import { loadObservedDailyDataset } from '../server/research/datasets.ts';
import { parseStrictCorporateActionImportPayload } from '../server/research/research-store.ts';
import { Store } from '../server/store.ts';
import {
  ADJUSTED_SYNC_DRY_RUN_NOTE,
  ADJUSTED_SYNC_PROMOTION_NOTICE,
  ALLOWED_SYNC_ADJUSTMENTS,
  DEFAULT_KIS_LOCK_PATH,
  SYNC_ADJUSTED_DAILY_HELP_TEXT,
  SyncDailyCliError,
  assertAllowedDailyEndpoint,
  assertSafeCrossCheckOutPath,
  assertSafeEventsFilePath,
  assertSafeLockPath,
  buildDeterministicUuid,
  buildExportedCrossCheckPayload,
  checkMidnightSafety,
  computeKernelSocketHash,
  crossCheckDailyBars,
  formatSyncDailyTextReport,
  isJsonMimeContentType,
  isNearKstMidnight,
  loadIndependentCorporateActionEvents,
  parseAndNormalizeCodes,
  parseSyncAdjustment,
  parseSyncDailyArgs,
  resolveDefaultTargetToDate,
  runSyncAdjustedDaily,
  validateLoopbackDailyBaseUrl,
  type SyncDailyReport,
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
  let notifyEnteredSyncGate: (() => void) | null = null;

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      if (holdGate) {
        notifyEnteredSyncGate?.();
        notifyEnteredSyncGate = null;
        await holdGate;
      }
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
  let p1: Promise<SyncDailyReport> | null = null;
  try {
    // 1) 동시 2중 락 경합 검증: 첫 실행이 2중 락을 모두 획득하고 sync 응답 대기 게이트에 진입한 뒤 후속 경합 실행
    holdGate = new Promise<void>((resolve) => {
      holdControl.release = resolve;
    });
    let syncGateEntered = false;
    const enteredSyncGate = new Promise<void>((resolve) => {
      notifyEnteredSyncGate = () => {
        syncGateEntered = true;
        resolve();
      };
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

    p1 = runSyncAdjustedDaily(opts);
    try {
      // p1이 kisLock -> autopilotLock을 모두 획득하고 GET /api/data/sync의 holdGate에 진입할 때까지 결정론적으로 대기
      await Promise.race([
        enteredSyncGate,
        p1.then((report) => {
          if (!syncGateEntered) {
            throw new Error(
              `p1이 GET /api/data/sync 게이트 진입 전에 종료되었습니다(status=${report.status}, detail=${report.detail})`,
            );
          }
        }),
      ]);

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
    } finally {
      holdControl.release?.();
      holdControl.release = null;
      holdGate = null;
      notifyEnteredSyncGate = null;
    }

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
    holdControl.release = null;
    holdGate = null;
    notifyEnteredSyncGate = null;
    await p1?.catch(() => {});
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

test('[PR A-2] --adjustment(adjusted/raw/both) · 교차검증 옵션 파싱 · 보안 경계 · 잘못된 인자 Fail-Closed 거부(CLI 종료 코드 2)를 검증한다', async () => {
  assert.deepEqual([...ALLOWED_SYNC_ADJUSTMENTS], ['adjusted', 'raw', 'both']);
  assert.equal(parseSyncAdjustment('adjusted'), 'adjusted');
  assert.equal(parseSyncAdjustment('raw'), 'raw');
  assert.equal(parseSyncAdjustment('both'), 'both');
  assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /--adjustment <adjusted\|raw\|both>/);
  assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /--events-file/);

  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-adj-args-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'sync-daily-adj-outside-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    writeFileSync(path.join(tmp, '.local', 'events.json'), '{"events":[]}\n', 'utf8');
    writeFileSync(path.join(outside, 'escape.json'), '{"events":[]}\n', 'utf8');
    symlinkSync(path.join(outside, 'escape.json'), path.join(tmp, '.local', 'sym-events.json'));

    // 1) 기본값(옵션 생략)은 100% 하위호환 'adjusted'
    const defaultOpts = parseSyncDailyArgs([], { cwd: tmp, now: AFTER_CLOSE_NOW });
    assert.equal(defaultOpts.adjustment, 'adjusted');
    assert.equal(defaultOpts.eventsFile, null);
    assert.equal(defaultOpts.crossCheckOutPath, null);

    // 2) raw / both 유효 파싱
    const rawOpts = parseSyncDailyArgs(['--adjustment', 'raw'], { cwd: tmp, now: AFTER_CLOSE_NOW });
    assert.equal(rawOpts.adjustment, 'raw');

    const bothOpts = parseSyncDailyArgs(
      [
        '--adjustment',
        'both',
        '--events-file',
        '.local/events.json',
        '--cross-check-tolerance',
        '0.002',
        '--cross-check-out',
        '.local/cc-out.json',
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    assert.equal(bothOpts.adjustment, 'both');
    assert.equal(bothOpts.crossCheckTolerance, 0.002);
    assert.equal(bothOpts.eventsFile, path.join(realpathSync(tmp), '.local', 'events.json'));
    assert.equal(bothOpts.crossCheckOutPath, path.join(realpathSync(tmp), '.local', 'cc-out.json'));

    // 3) 유효하지 않은 --adjustment 값 Fail-Closed 거부
    for (const badVal of ['invalid', 'RAW', 'ADJUSTED', 'unadjusted', '']) {
      assert.throws(
        () => parseSyncDailyArgs(['--adjustment', badVal], { cwd: tmp, now: AFTER_CLOSE_NOW }),
        (err: unknown) =>
          err instanceof SyncDailyCliError &&
          err.code === 'INVALID_ADJUSTMENT' &&
          err.exitCode === 2 &&
          /adjusted, raw, both/.test(err.message),
      );
    }
    assert.throws(
      () => parseSyncDailyArgs(['--adjustment'], { cwd: tmp, now: AFTER_CLOSE_NOW }),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'MISSING_ARG_VALUE' && err.exitCode === 2,
    );

    // 4) both 외 모드에서 교차검증 전용 옵션 지정 시 거부
    assert.throws(
      () =>
        parseSyncDailyArgs(['--adjustment', 'raw', '--events-file', '.local/events.json'], {
          cwd: tmp,
          now: AFTER_CLOSE_NOW,
        }),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_EVENTS_FILE_MODE',
    );
    assert.throws(
      () =>
        parseSyncDailyArgs(['--cross-check-tolerance', '0.001'], {
          cwd: tmp,
          now: AFTER_CLOSE_NOW,
        }),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_CROSS_CHECK_TOLERANCE_MODE',
    );
    assert.throws(
      () =>
        parseSyncDailyArgs(['--adjustment', 'raw', '--cross-check-out', '.local/cc-out.json'], {
          cwd: tmp,
          now: AFTER_CLOSE_NOW,
        }),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_CROSS_CHECK_OUT_MODE',
    );

    // 5) 허용 오차 범위 위반 및 경로 탈출·심볼릭 링크·SQLite 차단
    for (const badTol of ['0', '-0.001', '0.06', 'NaN']) {
      assert.throws(
        () =>
          parseSyncDailyArgs(['--adjustment', 'both', '--cross-check-tolerance', badTol], {
            cwd: tmp,
            now: AFTER_CLOSE_NOW,
          }),
        (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_CROSS_CHECK_TOLERANCE',
      );
    }
    assert.throws(
      () => assertSafeEventsFilePath('../outside.json', tmp),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_JSON_PATH',
    );
    assert.throws(
      () => assertSafeEventsFilePath('.local/sym-events.json', tmp),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_SYMLINK_PATH',
    );
    assert.throws(
      () => assertSafeEventsFilePath('.local/workspace.sqlite.json', tmp),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_PROTECTED_PATH',
    );
    assert.throws(
      () => assertSafeCrossCheckOutPath('root-outside-local.json', tmp),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'FORBIDDEN_JSON_PATH',
    );
    assert.throws(
      () => assertSafeCrossCheckOutPath('.local/not-json.txt', tmp),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_JSON_FILENAME',
    );

    // 6) 실제 CLI 서브프로세스에서 잘못된 --adjustment 거부(비0 종료 코드 2 + 한국어 오류 메시지)
    let cliExitCode = 0;
    let cliStdout = '';
    try {
      await execFileAsync(
        process.execPath,
        [
          '--no-warnings',
          path.resolve('scripts/sync-adjusted-daily.ts'),
          '--adjustment',
          'bogus',
          '--json',
        ],
        { cwd: tmp, encoding: 'utf8', timeout: 10_000 },
      );
    } catch (err) {
      const e = err as { code?: number; stdout?: string };
      cliExitCode = Number(e.code ?? 0);
      cliStdout = String(e.stdout ?? '');
    }
    assert.equal(cliExitCode, 2);
    const parsedErr = JSON.parse(cliStdout) as { ok: boolean; code: string; error: string; exitCode: number };
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.code, 'INVALID_ADJUSTMENT');
    assert.equal(parsedErr.exitCode, 2);
    assert.match(parsedErr.error, /adjusted, raw, both/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

/**
 * 임시 디렉터리 SQLite(`Store` + `MarketData` + 목 `KisClient`)와 로컬 HTTP 목 서버를 결합해
 * 실 KIS 네트워크 호출 0건으로 `/api/data/daily`, `/api/data/daily/step`, `/api/data/daily/:id`,
 * `/api/data/sync`, `/api/research/datasets` 전 경로를 검증하는 헬퍼.
 */
async function createIsolatedTempSqliteDailyServer(options: {
  workspaceDbPath: string;
  barPriceResolver: (code: string, date: string, adjustment: 'adjusted' | 'raw') => number;
  tamperRunAdjustment?: 'adjusted' | 'raw' | null;
}): Promise<{
  server: Server;
  port: number;
  store: Store;
  kisCalls: Array<{ code: string; from: string; to: string; fidOrgAdjPrc: string }>;
}> {
  const store = new Store(options.workspaceDbPath);
  const kisCalls: Array<{ code: string; from: string; to: string; fidOrgAdjPrc: string }> = [];
  const mockKis = new KisClient(
    { key: 'mock-key', secret: 'mock-secret', account: '00000000', product: '01' },
    async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/tokenP')) {
        return Response.json({ access_token: 'mock-token', expires_in: 3600 });
      }
      const q = new URL(urlStr).searchParams;
      const code = q.get('FID_INPUT_ISCD') ?? '';
      const from = q.get('FID_INPUT_DATE_1') ?? '';
      const to = q.get('FID_INPUT_DATE_2') ?? '';
      const fidOrgAdjPrc = q.get('FID_ORG_ADJ_PRC') ?? '';
      kisCalls.push({ code, from, to, fidOrgAdjPrc });
      const adj: 'adjusted' | 'raw' = fidOrgAdjPrc === '0' ? 'adjusted' : 'raw';
      const dates = krxHistoricalTradingDates(from, to);
      return Response.json({
        rt_cd: '0',
        output2: dates.map((d) => {
          const px = options.barPriceResolver(code, d, adj);
          return {
            stck_bsop_date: d,
            stck_oprc: String(px),
            stck_hgpr: String(px + 100),
            stck_lwpr: String(Math.max(100, px - 100)),
            stck_clpr: String(px),
            acml_vol: '10000',
          };
        }),
      });
    },
    0,
  );
  const market = new MarketData(store, mockKis);

  const server = createServer(async (req, res) => {
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, latest: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      const loaded = loadObservedDailyDataset(options.workspaceDbPath, { bypassCache: true });
      res.end(JSON.stringify({ datasets: [loaded.summary] }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily') {
      const body = await readJsonBody(req);
      const run = market.start(body);
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      const body = await readJsonBody(req);
      const run = await market.step(String(body.id));
      res.end(JSON.stringify({ run }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      const run = store.dailyRun(id);
      const bars = store.dailyBars(id);
      const returnedRun =
        run && options.tamperRunAdjustment
          ? { ...run, adjustment: options.tamperRunAdjustment }
          : run;
      res.end(JSON.stringify({ run: returnedRun, bars }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  return { server, port, store, kisCalls };
}

test('[PR A-2] 임시 SQLite 통합: --adjustment raw 단독 수집은 FID_ORG_ADJ_PRC=1 전달·raw 영속화·observed_daily_raw 확인·조정구분 불일치 Fail-Closed를 검증한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-raw-sqlite-'));
  const workspaceDbPath = path.join(tmp, 'workspace.sqlite');
  const shortFrom = '20250520';
  const shortTo = '20250610';
  const expectedDates = krxHistoricalTradingDates(shortFrom, shortTo);

  const { server, port, store, kisCalls } = await createIsolatedTempSqliteDailyServer({
    workspaceDbPath,
    barPriceResolver: (code, _date, adj) => (code === '005930' && adj === 'raw' ? 100000 : 50000),
  });
  try {
    const kisLock = path.join(tmp, '.local', 'kis.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');
    const opts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'raw',
        '--codes',
        '069500,005930',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--allow-short',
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
    assert.equal(report.adjustment, 'raw');
    assert.equal(report.status, 'COMPLETED_PARTIAL_SCOPE');
    assert.equal(report.promotionReady, false);
    assert.equal(report.exitCode, 0);
    assert.equal(report.crossCheck, null);
    assert.equal(report.symbols.length, 2);
    assert.ok(report.symbols.every((s) => s.adjustment === 'raw' && s.status === 'passed'));
    assert.equal(report.referenceCalendarCheck?.adjustment, 'raw');
    assert.equal(report.referenceCalendarCheck?.verified, true);
    assert.equal(report.observedAfter?.datasetKind, 'observed_daily_raw');
    assert.equal(report.observedAfter?.promotable, false);

    // 목 KIS transport가 모든 종목에 FID_ORG_ADJ_PRC='1'(원주가)을 전달했는지 검증
    assert.ok(kisCalls.length >= 2);
    assert.ok(kisCalls.every((c) => c.fidOrgAdjPrc === '1'));

    // 임시 SQLite daily_runs / daily_bars 영속화 실측
    const persistedRuns = store.dailyRuns(10);
    assert.equal(persistedRuns.length, 2);
    assert.ok(persistedRuns.every((r) => r.adjustment === 'raw' && r.quality.state === 'passed'));
    const samsungRun = persistedRuns.find((r) => r.code === '005930')!;
    const rawRunId = buildDeterministicUuid('sync-adjusted-daily', '005930', shortFrom, shortTo, 'raw', '20261203');
    const adjRunId = buildDeterministicUuid('sync-adjusted-daily', '005930', shortFrom, shortTo, 'adjusted', '20261203');
    assert.equal(samsungRun.id, rawRunId);
    assert.notEqual(rawRunId, adjRunId);
    const samsungBars = store.dailyBars(samsungRun.id);
    assert.equal(samsungBars.length, expectedDates.length);
    assert.ok(samsungBars.every((b) => b.close === 100000 && b.adjustment === 'raw'));
  } finally {
    await closeServer(server);
    store.close();
  }

  // 서버가 raw 요청에 adjusted로 위조 응답하면 Fail-Closed 차단
  const tamperDbPath = path.join(tmp, 'workspace-tamper.sqlite');
  const tampered = await createIsolatedTempSqliteDailyServer({
    workspaceDbPath: tamperDbPath,
    barPriceResolver: () => 50000,
    tamperRunAdjustment: 'adjusted',
  });
  try {
    const tamperOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${tampered.port}`,
        '--adjustment',
        'raw',
        '--codes',
        '069500,005930',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--allow-short',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        path.join(tmp, '.local', 'kis-tamper.lock'),
        '--autopilot-lock-path',
        path.join(tmp, '.local', 'auto-tamper.lock'),
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const tamperReport = await runSyncAdjustedDaily(tamperOpts);
    assert.equal(tamperReport.status, 'FAILED_REFERENCE_COLLECTION');
    assert.equal(tamperReport.exitCode, 1);
    assert.match(tamperReport.errorMessage ?? '', /조정구분/);
  } finally {
    await closeServer(tampered.server);
    tampered.store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[PR A-2] 임시 SQLite 통합: --adjustment both 동반 수집 · 1:2 분할/현금배당 교차검증(통과/누락 불일치 Fail-Closed) · --cross-check-out 호환 · 이벤트 파일 무변조를 검증한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-both-sqlite-'));
  const workspaceDbPath = path.join(tmp, 'workspace.sqlite');
  const shortFrom = '20250520';
  const shortTo = '20250610';
  const splitExDateYmd = '20250602'; // 2025-06-02(월, KRX 거래일) 1:2 액면분할
  const expectedDates = krxHistoricalTradingDates(shortFrom, shortTo);
  const preSplitDatesIso = expectedDates
    .filter((d) => d < splitExDateYmd)
    .map((d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`);
  assert.ok(preSplitDatesIso.length >= 5);

  const { server, port, store, kisCalls } = await createIsolatedTempSqliteDailyServer({
    workspaceDbPath,
    barPriceResolver: (code, date, adj) => {
      if (code === '005930') {
        if (adj === 'raw') {
          return date < splitExDateYmd ? 100000 : 50000;
        }
        return 50000;
      }
      return 35000;
    },
  });

  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const kisLock = path.join(tmp, '.local', 'kis.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');
    const ccOutRel = '.local/exported-cross-check.json';

    // 1) --events-file 미지정 기준선(factor=1): 분할 전 구간 불일치 후보 자동 탐지 + --cross-check-out 출력
    const baselineOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
        '--codes',
        '069500,005930',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--allow-short',
        '--cross-check-out',
        ccOutRel,
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );

    const baseReport = await runSyncAdjustedDaily(baselineOpts);
    assert.equal(baseReport.adjustment, 'both');
    assert.equal(baseReport.status, 'COMPLETED_PARTIAL_SCOPE');
    assert.equal(baseReport.exitCode, 0);
    assert.equal(baseReport.symbols.length, 4); // 2종목 × (adjusted + raw)
    assert.equal(baseReport.referenceCalendarCheck?.adjustment, 'adjusted');
    assert.equal(baseReport.referenceRawCalendarCheck?.adjustment, 'raw');
    assert.equal(baseReport.observedAfter?.datasetKind, 'observed_daily_adjusted');
    assert.ok(kisCalls.some((c) => c.fidOrgAdjPrc === '0') && kisCalls.some((c) => c.fidOrgAdjPrc === '1'));

    // 임시 SQLite에 adjusted 2건 + raw 2건 모두 영속화 확인
    const allRuns = store.dailyRuns(20);
    assert.equal(allRuns.filter((r) => r.adjustment === 'adjusted').length, 2);
    assert.equal(allRuns.filter((r) => r.adjustment === 'raw').length, 2);

    // 기준선 교차검증 리포트에서 005930 분할 전 전 일자 불일치 후보 탐지 확인
    assert.ok(baseReport.crossCheck !== null);
    assert.equal(baseReport.crossCheck.eventsSource, 'empty_baseline');
    assert.equal(baseReport.crossCheck.passed, false);
    assert.equal(baseReport.crossCheck.totalMismatchDays, preSplitDatesIso.length);
    assert.deepEqual(
      baseReport.crossCheck.mismatchCandidates.map((m) => m.date),
      preSplitDatesIso,
    );
    assert.ok(
      baseReport.crossCheck.mismatchCandidates.every(
        (m) =>
          m.code === '005930' &&
          m.derivedFactor === 1 &&
          m.rawClose === 100000 &&
          m.adjustedClose === 50000 &&
          m.candidateHint === 'MISSING_OR_MISMATCHED_CORPORATE_ACTION_EVENT',
      ),
    );

    // --cross-check-out 파일이 import-corporate-actions.ts의 crossCheck 스키마와 100% 호환되는지 실검증
    assert.ok(baseReport.crossCheckOutPath !== null && existsSync(baseReport.crossCheckOutPath));
    const exportedCc = JSON.parse(readFileSync(baseReport.crossCheckOutPath, 'utf8')) as Record<string, unknown>;
    const parsedForImport = parseStrictCorporateActionImportPayload({
      status: 'draft',
      events: [],
      crossCheck: exportedCc,
    });
    assert.equal(parsedForImport.crossCheck?.asOf, '2025-06-10');
    assert.equal(parsedForImport.crossCheck?.symbols.length, 2);

    // 2) 독립 공시 이벤트(1:2 분할 + 현금배당) 제공 시 교차검증 통과(0 mismatch) + 파일 무변조 + shared/quant 정합 일치
    const splitAndDivEvents: CorporateActionEventRecord[] = [
      {
        eventId: 'ca-005930-20250602-split-fixture',
        code: '005930',
        eventType: 'split',
        announceDate: '2025-05-01',
        exDate: '2025-06-02',
        ratioNum: 1,
        ratioDen: 2,
        sourceKind: 'dart',
        sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250501000001',
        sourceDocSha256: 'a'.repeat(64),
        ruleVersion: 'krx-ca-asof-v1',
      },
      {
        eventId: 'ca-005930-20250528-cash-div-fixture',
        code: '005930',
        eventType: 'cash_dividend',
        announceDate: '2025-05-10',
        exDate: '2025-05-28',
        ratioNum: 1,
        ratioDen: 1,
        cashAmount: 361,
        sourceKind: 'dart',
        sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250510000002',
        sourceDocSha256: 'b'.repeat(64),
        ruleVersion: 'krx-ca-asof-v1',
      },
    ];
    const verifiedEventsPath = path.join(tmp, '.local', 'verified-events.json');
    const verifiedEventsRaw = `${JSON.stringify({ events: splitAndDivEvents }, null, 2)}\n`;
    writeFileSync(verifiedEventsPath, verifiedEventsRaw, 'utf8');

    const verifiedOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
        '--events-file',
        '.local/verified-events.json',
        '--codes',
        '069500,005930',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--allow-short',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const verifiedReport = await runSyncAdjustedDaily(verifiedOpts);
    assert.equal(verifiedReport.status, 'COMPLETED_PARTIAL_SCOPE');
    assert.equal(verifiedReport.exitCode, 0);
    assert.equal(verifiedReport.crossCheck?.eventsSource, 'events_file');
    assert.equal(verifiedReport.crossCheck?.passed, true);
    assert.equal(verifiedReport.crossCheck?.totalMismatchDays, 0);
    assert.deepEqual(verifiedReport.crossCheck?.mismatchCandidates, []);
    assert.equal(readFileSync(verifiedEventsPath, 'utf8'), verifiedEventsRaw, '이벤트 파일은 읽기 전용으로 무변조여야 합니다.');

    // shared/quant/corporate-actions.ts의 crossCheckCorporateActionFactors 결과와 100% 일치 확인
    const canonicalCc = crossCheckCorporateActionFactors({
      events: splitAndDivEvents,
      asOf: '2025-06-10',
      symbols: parsedForImport.crossCheck!.symbols,
    });
    assert.equal(canonicalCc.passed, verifiedReport.crossCheck?.passed);
    assert.equal(canonicalCc.totalCheckedDays, verifiedReport.crossCheck?.totalCheckedDays);
    assert.equal(canonicalCc.totalMismatchDays, verifiedReport.crossCheck?.totalMismatchDays);

    // 3) 분할 이벤트 누락 시(--events-file에 현금배당만 존재) CROSS_CHECK_MISMATCH(exit 1)로 Fail-Closed + 파일 무변조
    const missingSplitPath = path.join(tmp, '.local', 'missing-split-events.json');
    const missingSplitRaw = `${JSON.stringify({ events: [splitAndDivEvents[1]] }, null, 2)}\n`;
    writeFileSync(missingSplitPath, missingSplitRaw, 'utf8');

    const missingSplitOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
        '--events-file',
        '.local/missing-split-events.json',
        '--codes',
        '069500,005930',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--allow-short',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const mismatchReport = await runSyncAdjustedDaily(missingSplitOpts);
    assert.equal(mismatchReport.status, 'CROSS_CHECK_MISMATCH');
    assert.equal(mismatchReport.errorCode, 'CROSS_CHECK_MISMATCH');
    assert.equal(mismatchReport.promotionReady, false);
    assert.equal(mismatchReport.exitCode, 1);
    assert.equal(mismatchReport.crossCheck?.passed, false);
    assert.equal(mismatchReport.crossCheck?.totalMismatchDays, preSplitDatesIso.length);
    assert.equal(readFileSync(missingSplitPath, 'utf8'), missingSplitRaw, '불일치 발생 시에도 이벤트 파일을 절대 자동 수정하면 안 됩니다.');
  } finally {
    await closeServer(server);
    store.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[PR A-2] crossCheckDailyBars 단위 경계(날짜 누락·supersedesEventId 정정·date>asOf 거부) 및 scripts/sync-adjusted-daily.ts 순환 유도(adjusted/raw 나눗셈) 0건을 AST로 검증한다', () => {
  // 1) 날짜 불일치(raw 누락) 시 거짓 통과 금지
  const missingRawReport = crossCheckDailyBars({
    asOf: '2025-06-03',
    series: [
      {
        code: '005930',
        adjustedBars: [
          { date: '20250602', open: 50000, high: 50500, low: 49500, close: 50000, volume: 1000 },
          { date: '20250603', open: 51000, high: 51500, low: 50500, close: 51000, volume: 1000 },
        ],
        rawBars: [
          { date: '20250602', open: 50000, high: 50500, low: 49500, close: 50000, volume: 1000 },
        ],
      },
    ],
  });
  assert.equal(missingRawReport.passed, false);
  assert.equal(missingRawReport.totalUnmatchedDates, 1);
  assert.deepEqual(missingRawReport.symbolSummaries[0]?.missingRawDates, ['2025-06-03']);

  // 2) supersedesEventId 정정 공시 반영 검증(잘못된 1:5 분할 -> 정정 1:2 분할)
  const supersededReport = crossCheckDailyBars({
    asOf: '2025-06-05',
    events: [
      {
        eventId: 'ca-005930-split-v1',
        code: '005930',
        eventType: 'split',
        announceDate: '2025-05-01',
        exDate: '2025-06-02',
        ratioNum: 1,
        ratioDen: 5,
        sourceKind: 'dart',
        sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250501000010',
        sourceDocSha256: 'c'.repeat(64),
        ruleVersion: 'krx-ca-asof-v1',
      },
      {
        eventId: 'ca-005930-split-v2',
        code: '005930',
        eventType: 'split',
        announceDate: '2025-05-05',
        exDate: '2025-06-02',
        ratioNum: 1,
        ratioDen: 2,
        sourceKind: 'dart',
        sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250505000011',
        sourceDocSha256: 'd'.repeat(64),
        ruleVersion: 'krx-ca-asof-v1',
        supersedesEventId: 'ca-005930-split-v1',
      },
    ],
    series: [
      {
        code: '005930',
        adjustedBars: [
          { date: '20250530', open: 50000, high: 50500, low: 49500, close: 50000, volume: 1000 },
          { date: '20250602', open: 50000, high: 50500, low: 49500, close: 50000, volume: 1000 },
        ],
        rawBars: [
          { date: '20250530', open: 100000, high: 101000, low: 99000, close: 100000, volume: 1000 },
          { date: '20250602', open: 50000, high: 50500, low: 49500, close: 50000, volume: 1000 },
        ],
      },
    ],
  });
  assert.equal(supersededReport.passed, true);
  assert.equal(supersededReport.totalMismatchDays, 0);

  // 3) 관측일 > asOf 차단
  assert.throws(
    () =>
      crossCheckDailyBars({
        asOf: '2025-06-02',
        series: [
          {
            code: '005930',
            adjustedBars: [{ date: '20250603', open: 50000, high: 50000, low: 50000, close: 50000, volume: 100 }],
            rawBars: [{ date: '20250603', open: 50000, high: 50000, low: 50000, close: 50000, volume: 100 }],
          },
        ],
      }),
    (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_CROSS_CHECK_INPUT',
  );

  // 4) scripts/sync-adjusted-daily.ts 및 scripts/sync-adjusted-daily/**/*.ts 전체 AST에서 adjusted / raw 및 raw / adjusted 순환 유도 나눗셈 0건 검증(재귀 탐색)
  const collectSyncTsFiles = (dirPath: string): string[] => {
    if (!existsSync(dirPath)) return [];
    const out: string[] = [];
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        out.push(...collectSyncTsFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        out.push(fullPath);
      }
    }
    return out.sort();
  };
  const nestedScanTmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-n2-'));
  try {
    mkdirSync(path.join(nestedScanTmp, 'nested', 'deep'), { recursive: true });
    writeFileSync(path.join(nestedScanTmp, 'nested', 'deep', 'probe.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(path.join(nestedScanTmp, 'nested', 'deep', 'ignore.d.ts'), 'export type X = 1;\n', 'utf8');
    const foundNested = collectSyncTsFiles(nestedScanTmp);
    assert.deepEqual(
      foundNested,
      [path.join(nestedScanTmp, 'nested', 'deep', 'probe.ts')],
      '재귀 디렉터리 탐색은 중첩 하위 폴더의 .ts 파일을 포함하고 .d.ts를 제외해야 합니다.',
    );
  } finally {
    rmSync(nestedScanTmp, { recursive: true, force: true });
  }
  const syncModulesDir = path.resolve('scripts/sync-adjusted-daily');
  const syncTargetFiles = [
    path.resolve('scripts/sync-adjusted-daily.ts'),
    ...collectSyncTsFiles(syncModulesDir),
  ];
  assert.ok(syncTargetFiles.length >= 8, `분할된 scripts/sync-adjusted-daily/**/*.ts 전체 모듈이 스캔 대상에 포함되어야 합니다(현재: ${syncTargetFiles.length}개).`);
  type AstNode = { type: string; [key: string]: unknown };
  const isNode = (v: unknown): v is AstNode =>
    typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>).type === 'string';
  const walk = (node: unknown, visit: (n: AstNode) => void): void => {
    if (!isNode(node)) return;
    visit(node);
    for (const val of Object.values(node)) {
      if (Array.isArray(val)) {
        for (const item of val) walk(item, visit);
      } else if (isNode(val)) {
        walk(val, visit);
      }
    }
  };
  const collectTokens = (node: unknown, out: string[] = []): string[] => {
    walk(node, (n) => {
      if (n.type === 'Identifier' && typeof n.name === 'string') {
        out.push(n.name.toLowerCase());
      }
    });
    return out;
  };
  const hasAdjPrice = (tokens: readonly string[]): boolean =>
    tokens.some((t) => /(?:^|_)(?:adj|adjusted)(?:bar|close|open|high|low|price)?$/.test(t) || t.includes('adjustedclose'));
  const hasRawPrice = (tokens: readonly string[]): boolean =>
    tokens.some((t) => /(?:^|_)(?:raw)(?:bar|close|open|high|low|price)?$/.test(t) || t.includes('rawclose'));

  const circularFindings: string[] = [];
  for (const targetFile of syncTargetFiles) {
    const scriptSource = readFileSync(targetFile, 'utf8');
    const ast = parseAst(scriptSource, { lang: 'ts' }) as unknown as AstNode;
    walk(ast, (node) => {
      if (
        (node.type === 'BinaryExpression' && node.operator === '/') ||
        (node.type === 'AssignmentExpression' && node.operator === '/=')
      ) {
        const leftTokens = collectTokens(node.left);
        const rightTokens = collectTokens(node.right);
        // 상대오차 정규화식 Math.abs(expected - actual) / Math.max(1, actual)만 예외(분모에 raw 포함 시 차단)
        const isNorm =
          node.type === 'BinaryExpression' &&
          isNode(node.left) &&
          node.left.type === 'CallExpression' &&
          !hasRawPrice(rightTokens);
        if (isNorm) return;
        if ((hasAdjPrice(leftTokens) && hasRawPrice(rightTokens)) || (hasRawPrice(leftTokens) && hasAdjPrice(rightTokens))) {
          circularFindings.push(`${path.basename(targetFile)}: 순환 유도 나눗셈 탐지: left=[${leftTokens.join(',')}] right=[${rightTokens.join(',')}]`);
        }
      }
    });
  }
  assert.deepEqual(circularFindings, [], `순환 유도 나눗셈이 발견되었습니다: ${circularFindings.join('; ')}`);
});

test('[PR A-2] 표준 5종목 4년 --adjustment raw COMPLETED(promotionReady=false) · both 기준 종목 원주가 캘린더 불일치 Fail-Closed · 손상 --events-file 무네트워크 사전 거부를 검증한다', async () => {
  const expectedDates = krxHistoricalTradingDates(TEST_FROM, TEST_TO);
  const runs = new Map<string, DailyRun>();
  const barsByRun = new Map<string, DailyPrice[]>();
  const startedPairs: string[] = [];
  let dropRefRawDate = false;
  let httpCalls = 0;

  const server = createServer(async (req, res) => {
    httpCalls += 1;
    const urlPath = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.method === 'GET' && urlPath === '/api/data/sync') {
      res.end(JSON.stringify({ active: null, runs: [] }));
      return;
    }
    if (req.method === 'GET' && urlPath === '/api/research/datasets') {
      const completed = [...runs.values()].filter((r) => r.coverageComplete && r.quality.state === 'passed');
      const hasAdj = completed.some((r) => r.adjustment === 'adjusted');
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              datasetKind: hasAdj ? 'observed_daily_adjusted' : 'observed_daily_raw',
              available: completed.length > 0,
              promotable: hasAdj && new Set(completed.map((r) => r.code)).size >= 5,
              tradingDays: completed.length > 0 ? expectedDates.length : 0,
              assetCount: new Set(completed.map((r) => r.code)).size,
              datasetSha: completed.length > 0 ? 'sha-std-raw' : null,
              sufficiencyStatus: hasAdj ? 'SUFFICIENT_FOR_PROMOTION' : 'INSUFFICIENT_FOR_PROMOTION',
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
      const adj = body.adjustment === 'raw' ? 'raw' : 'adjusted';
      startedPairs.push(`${code}:${adj}`);
      const run: DailyRun = {
        id,
        code,
        from: String(body.from),
        to: String(body.to),
        adjustment: adj,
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
      const shouldDrop = dropRefRawDate && prev.code === '069500' && prev.adjustment === 'raw';
      const dates = shouldDrop ? expectedDates.slice(1) : expectedDates;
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
        status: { ...prev.status, phase: shouldDrop ? 'partial' : 'ready', complete: !shouldDrop, pages: 1 },
        quality: {
          ...prev.quality,
          state: shouldDrop ? 'failed' : 'passed',
          missingDates: shouldDrop ? [expectedDates[0]!] : [],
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
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-std-raw-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const kisLock = path.join(tmp, '.local', 'kis.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');

    // 1) 표준 5종목·4년 --adjustment raw -> COMPLETED(0), promotionReady=false
    const stdRawOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'raw',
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
    const stdRawReport = await runSyncAdjustedDaily(stdRawOpts);
    assert.equal(stdRawReport.status, 'COMPLETED');
    assert.equal(stdRawReport.promotionReady, false);
    assert.equal(stdRawReport.exitCode, 0);
    assert.equal(stdRawReport.symbols.length, 5);
    assert.ok(stdRawReport.symbols.every((s) => s.adjustment === 'raw' && s.status === 'passed'));
    assert.equal(stdRawReport.observedAfter?.datasetKind, 'observed_daily_raw');

    // 2) both 모드에서 069500 원주가 캘린더 불일치 -> 나머지 4종목 호출 0건 Fail-Closed
    runs.clear();
    barsByRun.clear();
    startedPairs.length = 0;
    dropRefRawDate = true;
    const refRawFailOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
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
    const refRawFailReport = await runSyncAdjustedDaily(refRawFailOpts);
    assert.equal(refRawFailReport.status, 'FAILED_REFERENCE_CALENDAR_MISMATCH');
    assert.equal(refRawFailReport.exitCode, 1);
    assert.equal(refRawFailReport.referenceCalendarCheck?.verified, true);
    assert.equal(refRawFailReport.referenceRawCalendarCheck?.verified, false);
    assert.deepEqual(startedPairs, ['069500:adjusted', '069500:raw']);

    // 3) 손상된 --events-file은 네트워크 호출 0건으로 INVALID_EVENTS_FILE(exit 2) 사전 거부
    const badEventsFile = path.join(tmp, '.local', 'bad-events.json');
    writeFileSync(
      badEventsFile,
      JSON.stringify({
        events: [
          {
            code: '005930',
            eventType: 'split',
            announceDate: '2025-06-05',
            exDate: '2025-06-02', // announceDate > exDate 위반
            ratioNum: 1,
            ratioDen: 2,
            sourceKind: 'dart',
            sourceUrl: 'http://insecure.example.com/bad',
            sourceDocSha256: 'a'.repeat(64),
          },
        ],
      }),
      'utf8',
    );
    httpCalls = 0;
    const badEventsOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
        '--events-file',
        '.local/bad-events.json',
        '--dry-run',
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
    await assert.rejects(
      () => runSyncAdjustedDaily(badEventsOpts),
      (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_EVENTS_FILE' && err.exitCode === 2,
    );
    assert.equal(httpCalls, 0, '손상된 --events-file은 서버 요청 전 Fail-Closed 거부되어야 합니다.');
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #370 M-1] --events-file 허용 키 화이트리스트(오타·__proto__·constructor·prototype 차단) 및 exDate KRX 공식 거래일 검증(주말·휴장일·2028+ Fail-Closed)을 수행한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-m1-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const baseEvent = {
      code: '005930',
      eventType: 'split',
      announceDate: '2025-05-20',
      exDate: '2025-06-02', // 2025-06-02 월요일 (공식 KRX 개장일)
      ratioNum: 1,
      ratioDen: 2,
      sourceKind: 'dart',
      sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250520000100',
      sourceDocSha256: 'a'.repeat(64),
    };

    // 1) import-corporate-actions.ts 호환 최상위 키(status, coverage, ruleVersion, events)는 정상 통과
    const validPath = path.join(tmp, '.local', 'valid-compat.json');
    writeFileSync(
      validPath,
      JSON.stringify({
        status: 'draft',
        ruleVersion: 'krx-ca-asof-v1',
        coverage: { symbols: [{ code: '005930', fromDate: '2025-01-02', toDate: '2025-12-30' }] },
        events: [baseEvent],
      }),
      'utf8',
    );
    const loaded = await loadIndependentCorporateActionEvents(validPath);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.exDate, '2025-06-02');

    // 2) 최상위 미허용 키 및 프로토타입 오염 키 차단
    const badRootPayloads: Array<{ name: string; raw: string }> = [
      {
        name: 'unknownRootField',
        raw: JSON.stringify({ unknownRootField: true, events: [baseEvent] }),
      },
      {
        name: 'root __proto__',
        raw: `{"__proto__":{"polluted":true},"events":[${JSON.stringify(baseEvent)}]}`,
      },
      {
        name: 'root constructor',
        raw: `{"constructor":{"polluted":true},"events":[${JSON.stringify(baseEvent)}]}`,
      },
      {
        name: 'root prototype',
        raw: `{"prototype":{},"events":[${JSON.stringify(baseEvent)}]}`,
      },
    ];
    for (const tc of badRootPayloads) {
      const p = path.join(tmp, '.local', `bad-root-${tc.name.replace(/\W+/g, '_')}.json`);
      writeFileSync(p, tc.raw, 'utf8');
      await assert.rejects(
        () => loadIndependentCorporateActionEvents(p),
        (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_EVENTS_FILE' && err.exitCode === 2,
        `${tc.name} 차단이 누락되었습니다.`,
      );
    }

    // 3) 이벤트 객체 오타 키(supersedeEventId) 및 __proto__/constructor/prototype 차단
    const badEventPayloads: Array<{ name: string; raw: string }> = [
      {
        name: 'typo supersedeEventId',
        raw: JSON.stringify({ events: [{ ...baseEvent, supersedeEventId: 'ca-prev' }] }),
      },
      {
        name: 'event __proto__',
        raw: `{"events":[{${JSON.stringify(baseEvent).slice(1, -1)},"__proto__":{"x":1}}]}`,
      },
      {
        name: 'event constructor',
        raw: `{"events":[{${JSON.stringify(baseEvent).slice(1, -1)},"constructor":{}}]}`,
      },
      {
        name: 'event prototype',
        raw: `{"events":[{${JSON.stringify(baseEvent).slice(1, -1)},"prototype":{}}]}`,
      },
    ];
    for (const tc of badEventPayloads) {
      const p = path.join(tmp, '.local', `bad-ev-${tc.name.replace(/\W+/g, '_')}.json`);
      writeFileSync(p, tc.raw, 'utf8');
      await assert.rejects(
        () => loadIndependentCorporateActionEvents(p),
        (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_EVENTS_FILE' && err.exitCode === 2,
        `${tc.name} 차단이 누락되었습니다.`,
      );
    }

    // 4) exDate KRX 공식 거래일 검증: 주말 · KRX 공식 휴장일 · 2028+ 및 2021 미커버 연도 차단
    const badExDates: Array<{ label: string; announceDate: string; exDate: string; msgRe: RegExp }> = [
      { label: '주말(토요일)', announceDate: '2025-05-20', exDate: '2025-06-07', msgRe: /주말/ },
      { label: 'KRX 현충일 휴장일', announceDate: '2025-05-20', exDate: '2025-06-06', msgRe: /휴장일/ },
      { label: 'KRX 21대 대선 임시공휴일', announceDate: '2025-05-20', exDate: '2025-06-03', msgRe: /휴장일/ },
      { label: '2028+ 미검증 연도 Fail-Closed', announceDate: '2027-12-20', exDate: '2028-01-03', msgRe: /미검증 연도/ },
      { label: '2021 미커버 과거 연도 Fail-Closed', announceDate: '2021-12-20', exDate: '2021-12-30', msgRe: /미검증 연도/ },
    ];
    for (const tc of badExDates) {
      const p = path.join(tmp, '.local', `bad-ex-${tc.exDate}.json`);
      writeFileSync(
        p,
        JSON.stringify({
          events: [{ ...baseEvent, announceDate: tc.announceDate, exDate: tc.exDate }],
        }),
        'utf8',
      );
      await assert.rejects(
        () => loadIndependentCorporateActionEvents(p),
        (err: unknown) =>
          err instanceof SyncDailyCliError &&
          err.code === 'INVALID_EVENTS_FILE' &&
          err.exitCode === 2 &&
          tc.msgRe.test(err.message),
        `${tc.label}(${tc.exDate}) 차단이 누락되었습니다.`,
      );

      assert.throws(
        () =>
          crossCheckDailyBars({
            asOf: '2028-12-31',
            events: [
              {
                eventId: `ca-test-${tc.exDate}`,
                code: '005930',
                eventType: 'split',
                announceDate: tc.announceDate,
                exDate: tc.exDate,
                ratioNum: 1,
                ratioDen: 2,
                sourceKind: 'dart',
                sourceUrl: baseEvent.sourceUrl,
                sourceDocSha256: baseEvent.sourceDocSha256,
                ruleVersion: 'krx-ca-asof-v1',
              },
            ],
            series: [
              {
                code: '005930',
                adjustedBars: [{ date: '20250602', open: 50000, high: 50000, low: 50000, close: 50000, volume: 100 }],
                rawBars: [{ date: '20250602', open: 50000, high: 50000, low: 50000, close: 50000, volume: 100 }],
              },
            ],
          }),
        (err: unknown) => err instanceof SyncDailyCliError && err.code === 'INVALID_EVENTS_FILE' && tc.msgRe.test(err.message),
        `crossCheckDailyBars 직접 호출에서도 ${tc.label}(${tc.exDate})이 차단되어야 합니다.`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #370 M-2] 종목코드 스키마 정합화: 일반 일봉(adjusted/raw) 영숫자 6자리 유지 + 기업행위 교차검증 경로(--adjustment both·crossCheckDailyBars·buildExportedCrossCheckPayload) 숫자 6자리(/^\d{6}$/) 강제', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-m2-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });

    // 1) 일반 일봉 수집(adjusted / raw)에서는 shared/market-data.ts 계약과 동일하게 영숫자 6자리(예: 신종 우선주 00593K) 허용
    assert.deepEqual(parseAndNormalizeCodes('00593K'), ['069500', '00593K']);
    const adjAlphaOpts = parseSyncDailyArgs(
      ['--adjustment', 'adjusted', '--codes', '00593K', '--allow-short', '--from', '20250526', '--to', '20250602'],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    assert.deepEqual(adjAlphaOpts.codes, ['069500', '00593K']);
    const rawAlphaOpts = parseSyncDailyArgs(
      ['--adjustment', 'raw', '--codes', '00593K', '--allow-short', '--from', '20250526', '--to', '20250602'],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    assert.deepEqual(rawAlphaOpts.codes, ['069500', '00593K']);

    // 2) --adjustment both(기업행위 교차검증·원장 호환 경로)에서는 영숫자 종목코드 사전 Fail-Closed 거부(exitCode 2)
    for (const extraArgs of [
      [],
      ['--events-file', '.local/events.json'],
      ['--cross-check-out', '.local/out.json'],
    ]) {
      assert.throws(
        () =>
          parseSyncDailyArgs(
            [
              '--adjustment',
              'both',
              '--codes',
              '069500,00593K',
              '--allow-short',
              '--from',
              '20250526',
              '--to',
              '20250602',
              ...extraArgs,
            ],
            { cwd: tmp, now: AFTER_CLOSE_NOW },
          ),
        (err: unknown) =>
          err instanceof SyncDailyCliError && err.code === 'INVALID_CORPORATE_ACTION_CODE' && err.exitCode === 2,
      );
    }

    // 3) crossCheckDailyBars · buildExportedCrossCheckPayload 직접 호출에서도 영숫자 종목코드 거부
    const sampleBar: DailyPrice = { date: '20250602', open: 50000, high: 50000, low: 50000, close: 50000, volume: 100 };
    assert.throws(
      () =>
        crossCheckDailyBars({
          asOf: '2025-06-02',
          series: [{ code: '00593K', adjustedBars: [sampleBar], rawBars: [sampleBar] }],
        }),
      (err: unknown) =>
        err instanceof SyncDailyCliError && err.code === 'INVALID_CORPORATE_ACTION_CODE' && err.exitCode === 2,
    );
    assert.throws(
      () =>
        buildExportedCrossCheckPayload('2025-06-02', 1e-3, [
          { code: '00593K', adjustedBars: [sampleBar], rawBars: [sampleBar] },
        ]),
      (err: unknown) =>
        err instanceof SyncDailyCliError && err.code === 'INVALID_CORPORATE_ACTION_CODE' && err.exitCode === 2,
    );

    // 4) 숫자 6자리 종목으로 생성한 payload는 research-store.ts parseStrictCorporateActionImportPayload와 100% 호환
    const validPayload = buildExportedCrossCheckPayload('2025-06-02', 1e-3, [
      { code: '005930', adjustedBars: [sampleBar], rawBars: [sampleBar] },
    ]);
    const parsedStrict = parseStrictCorporateActionImportPayload({
      events: [],
      crossCheck: validPayload,
    });
    assert.equal(parsedStrict.crossCheck?.symbols[0]?.code, '005930');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #370 M-3] 서버 응답 run.adjustment 누락(undefined) 또는 비정상 값일 때 raw·adjusted 모두 Fail-Closed 차단한다', async () => {
  const shortFrom = '20250526';
  const shortTo = '20250602';
  const expectedDates = krxHistoricalTradingDates(shortFrom, shortTo);
  let omitAdjustment = true;
  let invalidAdjustmentValue: unknown = undefined;

  const runs = new Map<string, Record<string, unknown>>();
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
      const runRecord: Record<string, unknown> = {
        id,
        code: String(body.code),
        from: String(body.from),
        to: String(body.to),
        adjustment: body.adjustment === 'raw' ? 'raw' : 'adjusted',
        calendar: body.calendar,
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: null,
        coverageComplete: true,
        status: {
          environment: 'kis-paper',
          source: 'kis-rest',
          phase: 'ready',
          complete: true,
          staleAfterMs: 86_400_000,
          observedAt: AFTER_CLOSE_NOW.toISOString(),
          lastSuccessAt: AFTER_CLOSE_NOW.toISOString(),
          error: null,
          pages: 1,
        },
        quality: {
          state: 'passed',
          missingDates: [],
          unexpectedDates: [],
          candidateMissingDates: [],
          duplicates: 0,
          emptyWindows: [],
        },
      };
      runs.set(id, runRecord);
      res.end(JSON.stringify({ run: runRecord }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      const id = urlPath.slice('/api/data/daily/'.length);
      const baseRun = { ...(runs.get(id) ?? {}) };
      if (omitAdjustment) {
        delete baseRun.adjustment;
      } else if (invalidAdjustmentValue !== undefined) {
        baseRun.adjustment = invalidAdjustmentValue;
      }
      const bars = expectedDates.map((date) => ({
        date,
        open: 50000,
        high: 50500,
        low: 49500,
        close: 50000,
        volume: 1000,
      }));
      res.end(JSON.stringify({ run: baseRun, bars }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-m3-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const kisLock = path.join(tmp, '.local', 'kis.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');

    for (const mode of ['raw', 'adjusted'] as const) {
      omitAdjustment = true;
      invalidAdjustmentValue = undefined;
      const opts = parseSyncDailyArgs(
        [
          '--base-url',
          `http://127.0.0.1:${port}`,
          '--adjustment',
          mode,
          '--allow-short',
          '--from',
          shortFrom,
          '--to',
          shortTo,
          '--codes',
          '069500',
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
      assert.equal(report.status, 'FAILED_REFERENCE_COLLECTION', `${mode} 모드에서 run.adjustment 누락 시 차단되어야 합니다.`);
      assert.equal(report.exitCode, 1);
      assert.match(report.errorMessage ?? '', /조정구분\(run\.adjustment\)이 누락/);
    }

    // 비정상 문자열 값(예: 'weird')도 차단
    omitAdjustment = false;
    invalidAdjustmentValue = 'weird';
    const invalidOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'raw',
        '--allow-short',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--codes',
        '069500',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const invalidReport = await runSyncAdjustedDaily(invalidOpts);
    assert.equal(invalidReport.status, 'FAILED_REFERENCE_COLLECTION');
    assert.equal(invalidReport.exitCode, 1);
    assert.match(invalidReport.errorMessage ?? '', /일치하지 않습니다/);
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #370 M-4 + Nit N-1] 부분 수집 실패 시 교차검증 오탐 노트를 수집 실패 사유로 분리 보고하고 TOCTOU SyncDailyCliError(exitCode 2)를 보존한다', async () => {
  const shortFrom = '20250526';
  const shortTo = '20250602';
  const expectedDates = krxHistoricalTradingDates(shortFrom, shortTo);
  let failSamsungRaw = true;
  let triggerRefMismatch = false;
  let poisonOutPathOnAfterDatasets: string | null = null;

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
      res.end(
        JSON.stringify({
          datasets: [
            {
              id: 'observed-daily-local',
              datasetKind: 'observed_daily_adjusted',
              available: completed.length > 0,
              promotable: false,
              tradingDays: completed.length > 0 ? expectedDates.length : 0,
              assetCount: new Set(completed.map((r) => r.code)).size,
              datasetSha: completed.length > 0 ? 'sha-m4' : null,
              sufficiencyStatus: 'INSUFFICIENT_FOR_PROMOTION',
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
      const adj = body.adjustment === 'raw' ? 'raw' : 'adjusted';
      const run: DailyRun = {
        id,
        code,
        from: String(body.from),
        to: String(body.to),
        adjustment: adj,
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
      if (failSamsungRaw && prev.code === '005930' && prev.adjustment === 'raw') {
        const failedRun: DailyRun = {
          ...prev,
          status: { ...prev.status, error: 'KIS 일시 오류(원주가 수집 실패 시뮬레이션)', pages: 1 },
          quality: { ...prev.quality, state: 'failed' },
        };
        runs.set(id, failedRun);
        res.end(JSON.stringify({ run: failedRun }));
        return;
      }
      const closePrice =
        triggerRefMismatch && prev.code === '069500' && prev.adjustment === 'raw' ? 80000 : 50000;
      barsByRun.set(
        id,
        expectedDates.map((date) => ({
          date,
          open: closePrice,
          high: closePrice + 500,
          low: closePrice - 500,
          close: closePrice,
          volume: 10000,
        })),
      );
      const done: DailyRun = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...prev.status, phase: 'ready', complete: true, pages: 1 },
        quality: { ...prev.quality, state: 'passed' },
      };
      runs.set(id, done);
      if (poisonOutPathOnAfterDatasets && prev.code === '069500' && prev.adjustment === 'raw') {
        // 수집 도중 출력 경로에 디렉터리를 생성해 TOCTOU 상황을 재현한다.
        mkdirSync(poisonOutPathOnAfterDatasets, { recursive: true });
      }
      res.end(JSON.stringify({ run: done }));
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
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-m4-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const kisLock = path.join(tmp, '.local', 'kis.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');
    const outPath = path.join(tmp, '.local', 'cc-out.json');

    // 1) M-4 케이스 A: 069500 정상 일치 + 005930 raw 수집 실패 -> COLLECTION_INCOMPLETE 분리, 오탐 노트·미대응 거래일 0건
    failSamsungRaw = true;
    triggerRefMismatch = false;
    const partialOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
        '--allow-short',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--codes',
        '069500,005930',
        '--cross-check-out',
        '.local/cc-out.json',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const partialReport = await runSyncAdjustedDaily(partialOpts);
    assert.equal(partialReport.status, 'PARTIAL');
    assert.equal(partialReport.exitCode, 1);
    assert.equal(partialReport.crossCheckOutPath, null);
    assert.equal(existsSync(outPath), false);
    assert.equal(partialReport.crossCheck?.passed, false);
    assert.equal(partialReport.crossCheck?.failureReason, 'COLLECTION_INCOMPLETE');
    assert.equal(partialReport.crossCheck?.totalUnmatchedDates, 0, '수집 실패 종목이 미대응 거래일 오탐으로 집계되면 안 됩니다.');
    assert.equal(partialReport.crossCheck?.totalMismatchDays, 0);
    assert.deepEqual(partialReport.crossCheck?.skippedIncompleteSymbols, [
      { code: '005930', missingAdjustments: ['raw'] },
    ]);
    assert.ok(
      partialReport.notes.some((n) => n.includes('부분 수집 실패로 교차검증 대상에서 제외된 종목') && n.includes('005930(raw)')),
      `수집 실패 분리 노트가 누락되었습니다: ${partialReport.notes.join(' | ')}`,
    );
    assert.equal(
      partialReport.notes.some((n) => n.includes('DART/KRX KIND 공시 원문을 대조')),
      false,
      '수집 실패만 발생했을 때 공시 불일치 오탐 노트가 추가되면 안 됩니다.',
    );

    // 2) M-4 케이스 B: 069500 실제 가격 불일치 + 005930 수집 실패 -> failureReason='BOTH', 두 노트 모두 명확히 분리
    runs.clear();
    barsByRun.clear();
    failSamsungRaw = true;
    triggerRefMismatch = true;
    const bothReasonReport = await runSyncAdjustedDaily(partialOpts);
    assert.equal(bothReasonReport.status, 'PARTIAL');
    assert.equal(bothReasonReport.crossCheck?.failureReason, 'BOTH');
    assert.equal(bothReasonReport.crossCheck?.totalUnmatchedDates, 0);
    assert.equal(bothReasonReport.crossCheck?.totalMismatchDays, expectedDates.length);
    assert.ok(bothReasonReport.notes.some((n) => n.includes('부분 수집 실패로 교차검증 대상에서 제외된 종목')));
    assert.ok(bothReasonReport.notes.some((n) => n.includes('DART/KRX KIND 공시 원문을 대조')));

    // 3) Nit N-1: 수집 도중 --cross-check-out 대상이 디렉터리로 교체된 TOCTOU 상황에서 SyncDailyCliError.exitCode(2) 보존
    runs.clear();
    barsByRun.clear();
    failSamsungRaw = false;
    triggerRefMismatch = false;
    const toctouOutPath = path.join(tmp, '.local', 'toctou-out.json');
    poisonOutPathOnAfterDatasets = toctouOutPath;
    const toctouOpts = parseSyncDailyArgs(
      [
        '--base-url',
        `http://127.0.0.1:${port}`,
        '--adjustment',
        'both',
        '--allow-short',
        '--from',
        shortFrom,
        '--to',
        shortTo,
        '--codes',
        '069500',
        '--cross-check-out',
        '.local/toctou-out.json',
        '--step-delay-ms',
        '0',
        '--kis-lock-path',
        kisLock,
        '--autopilot-lock-path',
        autoLock,
      ],
      { cwd: tmp, now: AFTER_CLOSE_NOW },
    );
    const toctouReport = await runSyncAdjustedDaily(toctouOpts);
    assert.equal(toctouReport.status, 'FAILED');
    assert.equal(toctouReport.errorCode, 'FORBIDDEN_FILE_TYPE');
    assert.equal(toctouReport.exitCode, 2, 'SyncDailyCliError의 exitCode(2)가 EX_FAIL(1)로 덮어써지면 안 됩니다.');
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #395 m-1 + n-3] --events-file 최상위 호환 키(status/coverage/crossCheck) 값·중첩 키·폐기 초안(rejected) Fail-Closed 차단 및 미허용 키 안전 포맷을 검증한다', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-395-m1-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const baseEvent = {
      code: '005930',
      eventType: 'split',
      announceDate: '2025-05-20',
      exDate: '2025-06-02',
      ratioNum: 1,
      ratioDen: 2,
      sourceKind: 'dart',
      sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20250520000100',
      sourceDocSha256: 'b'.repeat(64),
    };

    // 1) 정상 import-corporate-actions.ts 공용 JSON(camelCase + snake_case, draft/verified) 통과 및 research-store 계약 일치
    const validPayloads = [
      {
        name: 'camelCase verified',
        payload: {
          status: 'verified',
          ruleVersion: 'krx-ca-asof-v1',
          coverage: {
            symbols: [{ code: '005930', fromDate: '2025-01-02', toDate: '2025-12-30' }],
          },
          crossCheck: {
            asOf: '2025-06-02',
            tolerance: 0.001,
            symbols: [
              {
                code: '005930',
                observations: [{ date: '2025-06-02', rawClose: 50000, adjustedClose: 50000 }],
              },
            ],
          },
          events: [baseEvent],
        },
      },
      {
        name: 'snake_case draft',
        payload: {
          status: 'draft',
          rule_version: 'krx-ca-asof-v1',
          coverage: {
            symbols: [{ code: '005930', from_date: '2025-01-02', to_date: '2025-12-30' }],
          },
          cross_check: {
            as_of: '2025-06-02',
            symbols: [
              {
                code: '005930',
                observations: [{ date: '20250602', raw_close: 50000, adjusted_close: 50000 }],
              },
            ],
          },
          events: [baseEvent],
        },
      },
    ];
    for (const tc of validPayloads) {
      const p = path.join(tmp, '.local', `valid-${tc.name.replace(/\W+/g, '_')}.json`);
      writeFileSync(p, JSON.stringify(tc.payload), 'utf8');
      const loaded = await loadIndependentCorporateActionEvents(p);
      assert.equal(loaded.length, 1, `${tc.name} 정상 공용 JSON이 통과해야 합니다.`);
      const storeParsed = parseStrictCorporateActionImportPayload(tc.payload);
      assert.equal(storeParsed.events.length, 1, `${tc.name}은 research-store 계약과도 일치해야 합니다.`);
    }

    // 2) status 오타 / rejected 폐기 초안 / 비문자열, coverage null·오타·__proto__·중복, crossCheck 중첩 미허용 키·범위 위반 거부
    const invalidCases: Array<{ name: string; raw: string; msgRe?: RegExp }> = [
      {
        name: 'status typo verify',
        raw: JSON.stringify({ status: 'verify', events: [baseEvent] }),
      },
      {
        name: 'status rejected discarded draft',
        raw: JSON.stringify({ status: 'rejected', events: [baseEvent] }),
        msgRe: /rejected/,
      },
      {
        name: 'status null',
        raw: JSON.stringify({ status: null, events: [baseEvent] }),
      },
      {
        name: 'coverage null',
        raw: JSON.stringify({ coverage: null, events: [baseEvent] }),
      },
      {
        name: 'coverage typo symbls',
        raw: JSON.stringify({ coverage: { symbls: [] }, events: [baseEvent] }),
      },
      {
        name: 'coverage __proto__',
        raw: `{"coverage":{"symbols":[],"__proto__":{"x":1}},"events":[${JSON.stringify(baseEvent)}]}`,
      },
      {
        name: 'coverage symbol typo key',
        raw: JSON.stringify({
          coverage: { symbols: [{ code: '005930', from_dt: '2025-01-02', toDate: '2025-12-30' }] },
          events: [baseEvent],
        }),
      },
      {
        name: 'coverage symbol __proto__',
        raw: `{"coverage":{"symbols":[{"code":"005930","fromDate":"2025-01-02","toDate":"2025-12-30","__proto__":{"x":1}}]},"events":[${JSON.stringify(baseEvent)}]}`,
      },
      {
        name: 'coverage symbol fromDate > toDate',
        raw: JSON.stringify({
          coverage: { symbols: [{ code: '005930', fromDate: '2025-12-30', toDate: '2025-01-02' }] },
          events: [baseEvent],
        }),
      },
      {
        name: 'coverage duplicate symbol',
        raw: JSON.stringify({
          coverage: {
            symbols: [
              { code: '005930', fromDate: '2025-01-02', toDate: '2025-06-02' },
              { code: '005930', fromDate: '2025-06-03', toDate: '2025-12-30' },
            ],
          },
          events: [baseEvent],
        }),
      },
      {
        name: 'crossCheck null',
        raw: JSON.stringify({ crossCheck: null, events: [baseEvent] }),
      },
      {
        name: 'crossCheck unknown key',
        raw: JSON.stringify({
          crossCheck: {
            asOf: '2025-06-02',
            unknown: 1,
            symbols: [{ code: '005930', observations: [{ date: '2025-06-02', rawClose: 50000, adjustedClose: 50000 }] }],
          },
          events: [baseEvent],
        }),
      },
      {
        name: 'crossCheck symbol __proto__',
        raw: `{"crossCheck":{"asOf":"2025-06-02","symbols":[{"code":"005930","__proto__":{"x":1},"observations":[{"date":"2025-06-02","rawClose":50000,"adjustedClose":50000}]}]},"events":[${JSON.stringify(baseEvent)}]}`,
      },
      {
        name: 'crossCheck observation unknown key',
        raw: JSON.stringify({
          crossCheck: {
            asOf: '2025-06-02',
            symbols: [
              {
                code: '005930',
                observations: [{ date: '2025-06-02', rawClose: 50000, adjustedClose: 50000, extraObs: true }],
              },
            ],
          },
          events: [baseEvent],
        }),
      },
      {
        name: 'cross_check observation date > asOf',
        raw: JSON.stringify({
          cross_check: {
            as_of: '2025-06-02',
            symbols: [
              {
                code: '005930',
                observations: [{ date: '2025-06-03', raw_close: 50000, adjusted_close: 50000 }],
              },
            ],
          },
          events: [baseEvent],
        }),
      },
      {
        name: 'crossCheck non-positive rawClose',
        raw: JSON.stringify({
          crossCheck: {
            asOf: '2025-06-02',
            symbols: [
              {
                code: '005930',
                observations: [{ date: '2025-06-02', rawClose: 0, adjustedClose: 50000 }],
              },
            ],
          },
          events: [baseEvent],
        }),
      },
    ];

    for (const tc of invalidCases) {
      const p = path.join(tmp, '.local', `bad-${tc.name.replace(/\W+/g, '_')}.json`);
      writeFileSync(p, tc.raw, 'utf8');
      await assert.rejects(
        () => loadIndependentCorporateActionEvents(p),
        (err: unknown) =>
          err instanceof SyncDailyCliError &&
          err.code === 'INVALID_EVENTS_FILE' &&
          err.exitCode === 2 &&
          (tc.msgRe ? tc.msgRe.test(err.message) : true),
        `${tc.name} 케이스가 INVALID_EVENTS_FILE(exit 2)로 거부되어야 합니다.`,
      );
    }

    // 3) [n-3] assertAllowedEventsFileKeys: 초장문 키 길이 상한 절단 + 제어문자 이스케이프 + 비밀 패턴 마스킹
    const longKey = 'k'.repeat(160);
    const longKeyPath = path.join(tmp, '.local', 'bad-long-key.json');
    writeFileSync(longKeyPath, JSON.stringify({ [longKey]: 1, events: [baseEvent] }), 'utf8');
    await assert.rejects(
      () => loadIndependentCorporateActionEvents(longKeyPath),
      (err: unknown) =>
        err instanceof SyncDailyCliError &&
        err.code === 'INVALID_EVENTS_FILE' &&
        err.exitCode === 2 &&
        err.message.includes('...(truncated,160chars)') &&
        !err.message.includes(longKey),
    );

    const ctrlKeyPath = path.join(tmp, '.local', 'bad-ctrl-key.json');
    writeFileSync(ctrlKeyPath, JSON.stringify({ ['bad\r\n\u001b[31mkey']: 1, events: [baseEvent] }), 'utf8');
    await assert.rejects(
      () => loadIndependentCorporateActionEvents(ctrlKeyPath),
      (err: unknown) =>
        err instanceof SyncDailyCliError &&
        err.code === 'INVALID_EVENTS_FILE' &&
        err.message.includes('\\x0d\\x0a\\x1b') &&
        !/[\r\n\u001b]/.test(err.message),
    );

    const secretKeyPath = path.join(tmp, '.local', 'bad-secret-key.json');
    writeFileSync(secretKeyPath, JSON.stringify({ ['api_key=supersecret999']: 1, events: [baseEvent] }), 'utf8');
    await assert.rejects(
      () => loadIndependentCorporateActionEvents(secretKeyPath),
      (err: unknown) =>
        err instanceof SyncDailyCliError &&
        err.code === 'INVALID_EVENTS_FILE' &&
        err.message.includes('[redacted]') &&
        !err.message.includes('supersecret999'),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #395 m-2] run.adjustment 불일치·누락을 start/step 단계에서 즉시 Fail-Closed 중단(불필요 페이지네이션 0회)하고 detail run 생략 시 이전 run 폴백을 금지한다', async () => {
  const shortFrom = '20250526';
  const shortTo = '20250602';
  const expectedDates = krxHistoricalTradingDates(shortFrom, shortTo);

  type FaultMode = 'start_mismatch' | 'start_missing' | 'step_mismatch' | 'detail_omit_run' | 'detail_null_run';
  let faultMode: FaultMode = 'start_mismatch';
  let stepCalls = 0;
  let detailCalls = 0;

  const runs = new Map<string, Record<string, unknown>>();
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
      const baseRun: Record<string, unknown> = {
        id,
        code: String(body.code),
        from: String(body.from),
        to: String(body.to),
        adjustment: faultMode === 'start_mismatch' ? 'adjusted' : String(body.adjustment),
        calendar: body.calendar,
        source: 'kis-rest',
        exchange: 'KRX',
        endpoint: '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice',
        startedAt: AFTER_CLOSE_NOW.toISOString(),
        captureDate: '20261203',
        nextDate: shortFrom,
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
      if (faultMode === 'start_missing') {
        delete baseRun.adjustment;
      }
      runs.set(id, baseRun);
      res.end(JSON.stringify({ run: baseRun }));
      return;
    }
    if (req.method === 'POST' && urlPath === '/api/data/daily/step') {
      stepCalls += 1;
      const body = await readJsonBody(req);
      const id = String(body.id);
      const prev = runs.get(id)!;
      if (faultMode === 'step_mismatch') {
        // 여전히 coverageComplete=false, nextDate 존재 -> 즉시 중단하지 않으면 2회 이상 step을 소진하게 된다.
        const poisoned = {
          ...prev,
          adjustment: 'adjusted',
          nextDate: '20250528',
          coverageComplete: false,
          status: { ...(prev.status as Record<string, unknown>), pages: stepCalls },
        };
        runs.set(id, poisoned);
        res.end(JSON.stringify({ run: poisoned }));
        return;
      }
      const done = {
        ...prev,
        nextDate: null,
        coverageComplete: true,
        status: { ...(prev.status as Record<string, unknown>), phase: 'ready', complete: true, pages: stepCalls },
        quality: { ...(prev.quality as Record<string, unknown>), state: 'passed' },
      };
      runs.set(id, done);
      res.end(JSON.stringify({ run: done }));
      return;
    }
    if (req.method === 'GET' && urlPath.startsWith('/api/data/daily/')) {
      detailCalls += 1;
      const bars = expectedDates.map((date) => ({
        date,
        open: 50000,
        high: 50500,
        low: 49500,
        close: 50000,
        volume: 1000,
      }));
      if (faultMode === 'detail_omit_run') {
        res.end(JSON.stringify({ bars }));
        return;
      }
      if (faultMode === 'detail_null_run') {
        res.end(JSON.stringify({ run: null, bars }));
        return;
      }
      const id = urlPath.slice('/api/data/daily/'.length);
      res.end(JSON.stringify({ run: runs.get(id), bars }));
      return;
    }
    res.end('{}');
  });

  const port = await listenEphemeral(server);
  const tmp = mkdtempSync(path.join(tmpdir(), 'sync-daily-395-m2-'));
  try {
    mkdirSync(path.join(tmp, '.local'), { recursive: true });
    const kisLock = path.join(tmp, '.local', 'kis.lock');
    const autoLock = path.join(tmp, '.local', 'autopilot.lock');
    const makeOpts = () =>
      parseSyncDailyArgs(
        [
          '--base-url',
          `http://127.0.0.1:${port}`,
          '--adjustment',
          'raw',
          '--allow-short',
          '--from',
          shortFrom,
          '--to',
          shortTo,
          '--codes',
          '069500',
          '--step-delay-ms',
          '0',
          '--max-steps-per-symbol',
          '10',
          '--kis-lock-path',
          kisLock,
          '--autopilot-lock-path',
          autoLock,
        ],
        { cwd: tmp, now: AFTER_CLOSE_NOW },
      );

    // 1) start 불일치: step 0회, detail 0회 즉시 중단
    faultMode = 'start_mismatch';
    stepCalls = 0;
    detailCalls = 0;
    const startMismatchReport = await runSyncAdjustedDaily(makeOpts());
    assert.equal(startMismatchReport.status, 'FAILED_REFERENCE_COLLECTION');
    assert.equal(startMismatchReport.exitCode, 1);
    assert.equal(stepCalls, 0, 'start 단계 adjustment 불일치 시 step 호출이 0회여야 합니다.');
    assert.equal(detailCalls, 0, 'start 단계 adjustment 불일치 시 detail 호출이 0회여야 합니다.');
    assert.equal(startMismatchReport.symbols[0]?.barsCount, 0);
    assert.match(startMismatchReport.errorMessage ?? '', /일치하지 않습니다.*start/);

    // 2) start 누락: step 0회, detail 0회 즉시 중단
    faultMode = 'start_missing';
    stepCalls = 0;
    detailCalls = 0;
    const startMissingReport = await runSyncAdjustedDaily(makeOpts());
    assert.equal(startMissingReport.status, 'FAILED_REFERENCE_COLLECTION');
    assert.equal(stepCalls, 0);
    assert.equal(detailCalls, 0);
    assert.match(startMissingReport.errorMessage ?? '', /조정구분\(run\.adjustment\)이 누락.*start/);

    // 3) step 1회 불일치: step 정확히 1회, detail 0회 즉시 중단
    faultMode = 'step_mismatch';
    stepCalls = 0;
    detailCalls = 0;
    const stepMismatchReport = await runSyncAdjustedDaily(makeOpts());
    assert.equal(stepMismatchReport.status, 'FAILED_REFERENCE_COLLECTION');
    assert.equal(stepMismatchReport.exitCode, 1);
    assert.equal(stepCalls, 1, 'step 단계 adjustment 불일치 시 1회 직후 즉시 중단해야 합니다.');
    assert.equal(detailCalls, 0, 'step 단계 adjustment 불일치 시 detail 호출이 0회여야 합니다.');
    assert.equal(stepMismatchReport.symbols[0]?.barsCount, 0);
    assert.match(stepMismatchReport.errorMessage ?? '', /일치하지 않습니다.*step/);

    // 4) detail 응답에서 run 생략(undefined) 및 null 시 이전 run 폴백 금지
    for (const mode of ['detail_omit_run', 'detail_null_run'] as const) {
      faultMode = mode;
      stepCalls = 0;
      detailCalls = 0;
      const detailMissingRunReport = await runSyncAdjustedDaily(makeOpts());
      assert.equal(detailMissingRunReport.status, 'FAILED_REFERENCE_COLLECTION', `${mode} 거부 누락`);
      assert.equal(detailMissingRunReport.exitCode, 1);
      assert.equal(stepCalls, 1);
      assert.equal(detailCalls, 1);
      assert.equal(detailMissingRunReport.symbols[0]?.barsCount, 0);
      assert.match(detailMissingRunReport.errorMessage ?? '', /수집 상태 객체\(run\)가 누락.*detail/);
    }
  } finally {
    await closeServer(server);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('[이슈 #395 m-3 + n-1 + n-3] 빈 시계열 EMPTY_SERIES 분리 · 비-JSON ccSummary skipped 표시 · 도움말 2022~2027 · 정규화 코드 결정론 정렬을 검증한다', async () => {
  // 1) [m-3] crossCheckDailyBars 빈 시계열(series: [] 및 bars: []) -> PRICE_OR_DATE_MISMATCH 오탐 대신 EMPTY_SERIES 분리
  const emptySeriesReport = crossCheckDailyBars({ asOf: '2025-06-02', series: [] });
  assert.equal(emptySeriesReport.passed, false);
  assert.equal(emptySeriesReport.totalCheckedDays, 0);
  assert.equal(emptySeriesReport.totalMismatchDays, 0);
  assert.equal(emptySeriesReport.totalUnmatchedDates, 0);
  assert.equal(emptySeriesReport.failureReason, 'EMPTY_SERIES');

  const emptyBarsReport = crossCheckDailyBars({
    asOf: '2025-06-02',
    series: [{ code: '005930', adjustedBars: [], rawBars: [] }],
  });
  assert.equal(emptyBarsReport.passed, false);
  assert.equal(emptyBarsReport.totalCheckedDays, 0);
  assert.equal(emptyBarsReport.totalMismatchDays, 0);
  assert.equal(emptyBarsReport.totalUnmatchedDates, 0);
  assert.equal(emptyBarsReport.failureReason, 'EMPTY_SERIES');

  // 2) [n-3] crossCheckDailyBars / buildExportedCrossCheckPayload 정규화(.trim().toUpperCase()) 기준 결정론 정렬
  const sampleBar: DailyPrice = {
    date: '20250602',
    open: 50000,
    high: 50500,
    low: 49500,
    close: 50000,
    volume: 1000,
  };
  const paddedSeries = [
    { code: ' 005930 ', adjustedBars: [sampleBar], rawBars: [sampleBar] },
    { code: '000660', adjustedBars: [sampleBar], rawBars: [sampleBar] },
  ];
  const sortedCcReport = crossCheckDailyBars({ asOf: '2025-06-02', series: paddedSeries });
  assert.equal(sortedCcReport.passed, true);
  assert.equal(sortedCcReport.failureReason, null);
  assert.deepEqual(
    sortedCcReport.symbolSummaries.map((s) => s.code),
    ['000660', '005930'],
    '공백 패딩 코드도 trim/uppercase 정규화 기준으로 결정론 정렬되어야 합니다.',
  );
  const sortedExported = buildExportedCrossCheckPayload('2025-06-02', 1e-3, paddedSeries);
  assert.deepEqual(
    sortedExported.symbols.map((s) => s.code),
    ['000660', '005930'],
  );

  // 3) [n-3] 도움말 연도 2022~2027 현행화 검증
  assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /KRX 2022~2027 다년 검증/);
  assert.match(SYNC_ADJUSTED_DAILY_HELP_TEXT, /2022~2027 커버 범위/);
  assert.equal(SYNC_ADJUSTED_DAILY_HELP_TEXT.includes('2022~2026'), false);

  // 4) [n-1] 비-JSON 표준출력 첫 줄 ccSummary에 skipped=${N} 포함(COLLECTION_INCOMPLETE / BOTH) 및 미누락 시 생략
  const makeBaseReport = (crossCheck: SyncDailyReport['crossCheck']): SyncDailyReport => ({
    schemaVersion: 'sync-adjusted-daily-report/1',
    generatedAt: AFTER_CLOSE_NOW.toISOString(),
    baseUrl: 'http://127.0.0.1:4304',
    adjustment: 'both',
    status: crossCheck?.passed ? 'COMPLETED_PARTIAL_SCOPE' : 'PARTIAL',
    promotionReady: false,
    detail: 'detail line',
    promotionNotice: ADJUSTED_SYNC_PROMOTION_NOTICE,
    dryRun: false,
    from: '20250526',
    to: '20250602',
    captureDate: '20261203',
    years: 1,
    calendarSource: 'krx-historical-snapshot',
    calendarVersion: 'v1',
    calendarSha256: '0'.repeat(64),
    expectedTradingDays: 5,
    referenceCode: '069500',
    codes: ['069500', '005930'],
    syncRunning: false,
    referenceCalendarCheck: null,
    referenceRawCalendarCheck: null,
    symbols: [],
    crossCheck,
    crossCheckOutPath: null,
    observedBefore: null,
    observedAfter: null,
    notes: [],
    errorCode: null,
    errorMessage: null,
    exitCode: crossCheck?.passed ? 0 : 1,
  });

  const incompleteLine = formatSyncDailyTextReport(
    makeBaseReport({
      ...sortedCcReport,
      passed: false,
      totalCheckedDays: 5,
      totalMismatchDays: 0,
      skippedIncompleteSymbols: [{ code: '005930', missingAdjustments: ['raw'] }],
      failureReason: 'COLLECTION_INCOMPLETE',
    }),
  ).split('\n')[0]!;
  assert.ok(
    incompleteLine.includes('crossCheck=incomplete(checked=5,mismatch=0,skipped=1)'),
    `incomplete 첫 줄 요약선에 skipped=1이 포함되어야 합니다: ${incompleteLine}`,
  );

  const bothLine = formatSyncDailyTextReport(
    makeBaseReport({
      ...sortedCcReport,
      passed: false,
      totalCheckedDays: 5,
      totalMismatchDays: 2,
      skippedIncompleteSymbols: [{ code: '005930', missingAdjustments: ['raw'] }],
      failureReason: 'BOTH',
    }),
  ).split('\n')[0]!;
  assert.ok(
    bothLine.includes('crossCheck=mismatch(checked=5,mismatch=2,skipped=1)'),
    `BOTH 첫 줄 요약선에도 skipped=1이 포함되어야 합니다: ${bothLine}`,
  );

  const passedLine = formatSyncDailyTextReport(
    makeBaseReport({
      ...sortedCcReport,
      passed: true,
      totalCheckedDays: 5,
      totalMismatchDays: 0,
      skippedIncompleteSymbols: [],
      failureReason: null,
    }),
  ).split('\n')[0]!;
  assert.ok(passedLine.includes('crossCheck=passed(checked=5,mismatch=0)'));
  assert.equal(passedLine.includes('skipped='), false);

  const emptyLine = formatSyncDailyTextReport(makeBaseReport(emptySeriesReport)).split('\n')[0]!;
  assert.ok(
    emptyLine.includes('crossCheck=empty(checked=0,mismatch=0)'),
    `EMPTY_SERIES 첫 줄 요약선이 empty로 표시되어야 합니다: ${emptyLine}`,
  );
});
