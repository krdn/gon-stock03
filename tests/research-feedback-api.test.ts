/**
 * PR-B 읽기 전용 `GET /api/research/autopilot-status` · `GET /api/research/paper-feedback`
 * 단위·보안·통합 테스트(`tests/research-feedback-api.test.ts`).
 */
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AUTOPILOT_MAX_FUTURE_SKEW_MS,
  AUTOPILOT_REPORT_FILENAME,
  AUTOPILOT_REPORT_MAX_BYTES,
  AUTOPILOT_STALE_AFTER_DAYS,
  AUTOPILOT_STALE_AFTER_MS,
  readAutopilotStatus,
} from '../server/research/autopilot-status-reader.ts';
import {
  PAPER_FEEDBACK_EVENTS_LIMIT,
  PAPER_FEEDBACK_SLIPPAGE_STATUS,
  readPaperFeedback,
} from '../server/research/paper-feedback-reader.ts';
import { createResearchMount } from '../server/research/routes.ts';

function buildValidAutopilotReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 'research-autopilot-report/1',
    weekKey: '2026-W49',
    generatedAt: '2026-12-03T00:00:00.000Z',
    baseUrl: 'http://127.0.0.1:4304',
    datasetRequested: 'auto',
    datasetId: 'observed-daily-local',
    datasetReason: 'AUTO_SELECTED_OBSERVED_SUFFICIENT',
    budget: 'quick',
    maxTrials: 65,
    plannedEvoWorstCase: 5,
    plannedInductionWorstCase: 41,
    plannedWorstCaseTrials: 46,
    actualTrialsDelta: 12,
    step2SkippedReason: null,
    dryRun: false,
    reportWritten: true,
    notes: [
      '자유 노트 원문 /home/secret/token=abc123 절대 비노출',
      'https://internal.local:4304/secret?token=xyz',
    ],
    status: 'COMPLETED',
    detail: '자유 상세 원문 /home/secret/token=abc123 Error: ENOENT at /tmp/leak-dir/file.json',
    errorCode: null,
    errorMessage: 'RAW_INTERNAL_ERROR_MESSAGE_MUST_NOT_LEAK_999',
    nCumulativeBefore: 40,
    nCumulativeAfter: 52,
    observedReadiness: {
      tradingDays: 300,
      requiredForResearch: 252,
      requiredForPromotion: 756,
    },
    runIds: {
      evolution: 'run-evo-2026w49',
      guardrailInduction: 'run-ind-2026w49',
    },
    ablationCheckedGenomeIds: ['a'.repeat(64)],
    arenaId: 'arena-2026w49',
    arenaGenomeIds: ['a'.repeat(64), 'b'.repeat(64)],
    arenaReused: false,
    finalLedgerHash: 'deadbeef12345678',
    championSummary: {
      evolutionGenomeId: '1'.repeat(64),
      guardrailGenomeId: '2'.repeat(64),
      arenaWinnerGenomeId: '3'.repeat(64),
      arenaWinnerScore: 88.45,
    },
    candidateRegistered: {
      id: 'cand-2026w49',
      genomeId: '3'.repeat(64),
      eligible: false,
      primaryReason: 'INSUFFICIENT_DATA',
      reused: false,
    },
    registeredCandidates: [
      {
        runId: 'run-evo-2026w49',
        genomeId: '3'.repeat(64),
        candidateId: 'cand-internal-secret-detail',
        eligible: false,
        primaryReason: 'INSUFFICIENT_DATA',
      },
    ],
    campaignCheckpoints: {
      '2026-W49::observed-daily-local': {
        weekKey: '2026-W49',
        datasetId: 'observed-daily-local',
        arenaId: 'arena-internal-checkpoint-secret',
        arenaGenomeIds: [],
        runIds: { evolution: 'run-evo-2026w49', guardrailInduction: null },
        registeredCandidates: [],
        updatedAt: '2026-12-03T00:00:00.000Z',
      },
    },
    exitCode: 0,
    ...overrides,
  };
}

function createAutopilotTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS paper_orders (request_id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS paper_audit (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS autopilot_signal_books (account TEXT NOT NULL, day TEXT NOT NULL, inputs_hash TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(account, day));
    CREATE TABLE IF NOT EXISTS autopilot_claims (signal_key TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, account TEXT NOT NULL, day TEXT NOT NULL, code TEXT NOT NULL, side TEXT NOT NULL, intent TEXT NOT NULL, reserved_amount INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS autopilot_positions (account TEXT NOT NULL, code TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(account, code));
    CREATE TABLE IF NOT EXISTS autopilot_loss_latch (account TEXT NOT NULL, day TEXT NOT NULL, baseline_equity REAL NOT NULL, locked INTEGER NOT NULL DEFAULT 0 CHECK(locked IN (0,1)), updated_at TEXT NOT NULL, PRIMARY KEY(account, day));
    CREATE TABLE IF NOT EXISTS autopilot_events (id TEXT PRIMARY KEY, account TEXT NOT NULL, day TEXT NOT NULL, created_at TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS autopilot_daily_close (account TEXT NOT NULL, day TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(account, day));
  `);
}

async function startMountedResearchHttpServer(options: {
  workspaceDbPath: string;
  researchDbPath: string;
  now?: () => number;
}) {
  const mount = createResearchMount(
    {
      getRiskHalted: () => false,
      getWorkspaceDbPath: () => options.workspaceDbPath,
    },
    {
      researchDbPath: options.researchDbPath,
      now: options.now,
    },
  );

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    void mount.handle(req, res, pathname);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    mount,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await mount.close();
    },
  };
}

test('GET /api/research/autopilot-status 및 /paper-feedback 최초 호출 시 research.sqlite 생성 0건 · 405/400/Cache-Control · 권한 오류 200 격리 검증', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-research-feedback-http-'));
  const workspaceDbPath = join(tmpDir, 'workspace.sqlite');
  const researchDbPath = join(tmpDir, 'research.sqlite');
  const fixedNow = Date.parse('2026-12-03T12:00:00.000Z');

  const srv = await startMountedResearchHttpServer({
    workspaceDbPath,
    researchDbPath,
    now: () => fixedNow,
  });

  try {
    // 1. 최초 GET 두 엔드포인트 호출 → 200 missing + Cache-Control: no-store + research.sqlite 미생성 증명
    const statusRes = await fetch(`${srv.baseUrl}/api/research/autopilot-status`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.headers.get('cache-control'), 'no-store');
    assert.equal(statusRes.headers.get('x-content-type-options'), 'nosniff');
    const statusBody = (await statusRes.json()) as Record<string, unknown>;
    assert.equal(statusBody.state, 'missing');
    assert.equal(statusBody.staleAfterDays, AUTOPILOT_STALE_AFTER_DAYS);
    assert.equal(statusBody.report, null);

    const feedbackRes = await fetch(`${srv.baseUrl}/api/research/paper-feedback`);
    assert.equal(feedbackRes.status, 200);
    assert.equal(feedbackRes.headers.get('cache-control'), 'no-store');
    assert.equal(feedbackRes.headers.get('x-content-type-options'), 'nosniff');
    const feedbackBody = (await feedbackRes.json()) as Record<string, unknown>;
    assert.equal(feedbackBody.state, 'missing');
    assert.equal(feedbackBody.accountCount, 0);
    assert.equal(feedbackBody.summary, null);

    assert.equal(srv.mount.hasActiveService(), false, 'ensureService()가 호출되어서는 안 됩니다.');
    assert.equal(existsSync(researchDbPath), false, 'research.sqlite 파일이 생성되어서는 안 됩니다.');
    assert.equal(existsSync(`${researchDbPath}-wal`), false);
    assert.equal(existsSync(`${researchDbPath}-shm`), false);

    // 2. GET 외 메서드(POST/DELETE) → 405 METHOD_NOT_ALLOWED
    for (const ep of ['/api/research/autopilot-status', '/api/research/paper-feedback']) {
      const postRes = await fetch(`${srv.baseUrl}${ep}`, {
        method: 'POST',
        headers: { 'X-Workbench': 'local', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(postRes.status, 405);
      assert.equal(((await postRes.json()) as { code: string }).code, 'METHOD_NOT_ALLOWED');

      const delRes = await fetch(`${srv.baseUrl}${ep}`, { method: 'DELETE' });
      assert.equal(delRes.status, 405);
      assert.equal(((await delRes.json()) as { code: string }).code, 'METHOD_NOT_ALLOWED');
    }

    // 3. 미허용 쿼리 파라미터 → 400 UNKNOWN_QUERY_PARAM
    for (const ep of ['/api/research/autopilot-status?foo=1', '/api/research/paper-feedback?limit=5']) {
      const badQueryRes = await fetch(`${srv.baseUrl}${ep}`);
      assert.equal(badQueryRes.status, 400);
      assert.equal(((await badQueryRes.json()) as { code: string }).code, 'UNKNOWN_QUERY_PARAM');
    }

    assert.equal(srv.mount.hasActiveService(), false);
    assert.equal(existsSync(researchDbPath), false);
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 4. 권한 오류(EACCES) 디렉터리에서도 HTTP 500 대신 HTTP 200 + state: 'error'로 안전 격리 (비루트 환경)
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedParent = mkdtempSync(join(tmpdir(), 'gon-research-eacces-'));
    const lockedSub = join(lockedParent, 'locked');
    const lockedWs = join(lockedSub, 'workspace.sqlite');
    const isolatedResearch = join(lockedParent, 'research.sqlite');
    mkdirSync(lockedSub, { recursive: true });
    writeFileSync(lockedWs, 'dummy', 'utf8');

    const lockedSrv = await startMountedResearchHttpServer({
      workspaceDbPath: lockedWs,
      researchDbPath: isolatedResearch,
      now: () => fixedNow,
    });
    chmodSync(lockedSub, 0o000);
    try {
      const resPf = await fetch(`${lockedSrv.baseUrl}/api/research/paper-feedback`);
      assert.equal(resPf.status, 200, 'lstat 권한 오류가 HTTP 500으로 전파되어서는 안 됩니다.');
      const bodyPf = (await resPf.json()) as { state: string; reason: string | null };
      assert.equal(bodyPf.state, 'error');
      assert.equal(bodyPf.reason, 'DB_STAT_FAILED');

      const resAuto = await fetch(`${lockedSrv.baseUrl}/api/research/autopilot-status`);
      assert.equal(resAuto.status, 200);
      const bodyAuto = (await resAuto.json()) as { state: string; reason: string | null };
      assert.equal(bodyAuto.state, 'error');
      assert.equal(bodyAuto.reason, 'PERMISSION_DENIED');
    } finally {
      chmodSync(lockedSub, 0o700);
      await lockedSrv.close();
      rmSync(lockedParent, { recursive: true, force: true });
    }
  }
});

test('autopilot-status-reader: 자유 문자열 원문 전면 비노출 · 정형 summaryMessage · 정확히 1 MiB 초과 차단 · 미래 generatedAt 거부 · stale · TOCTOU · 심볼릭 링크 차단', () => {
  const fixedNow = Date.parse('2026-12-03T12:00:00.000Z');

  // 1) :memory: 및 빈 경로 → 디스크 I/O 없이 즉시 missing
  const memRes = readAutopilotStatus({ workspaceDbPath: ':memory:', nowMs: fixedNow });
  assert.equal(memRes.state, 'missing');
  assert.equal(memRes.reason, 'IN_MEMORY_WORKSPACE');
  assert.equal(memRes.staleAfterDays, 10);
  assert.equal(memRes.report, null);

  const emptyRes = readAutopilotStatus({ workspaceDbPath: '   ', nowMs: fixedNow });
  assert.equal(emptyRes.state, 'missing');
  assert.equal(emptyRes.reason, 'IN_MEMORY_WORKSPACE');

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-autopilot-reader-'));
  const workspaceDbPath = join(tmpDir, 'workspace.sqlite');
  const reportPath = join(tmpDir, AUTOPILOT_REPORT_FILENAME);

  try {
    // 2) 파일 부재 → missing
    const notFound = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(notFound.state, 'missing');
    assert.equal(notFound.reason, 'REPORT_NOT_FOUND');
    assert.equal(notFound.report, null);

    // 3) 정상 리포트 → ok + 자유 텍스트(detail/notes) 전면 배제 + 서버 조립 summaryMessage 검증
    writeFileSync(
      reportPath,
      JSON.stringify(
        buildValidAutopilotReport({
          detail: '/home/secret/token=abc123 unexpected raw exception stack',
          notes: ['/home/secret/token=abc123 note leak'],
        }),
      ),
      'utf8',
    );
    const okRes = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(okRes.state, 'ok');
    assert.equal(okRes.reason, null);
    assert.equal(okRes.ageHours, 12);
    assert.ok(okRes.report);
    assert.equal(okRes.report.weekKey, '2026-W49');
    assert.equal(okRes.report.status, 'COMPLETED');
    assert.equal(okRes.report.datasetReason, 'AUTO_SELECTED_OBSERVED_SUFFICIENT');
    assert.equal(okRes.report.budget, 'quick');
    assert.equal(okRes.report.actualTrialsDelta, 12);
    assert.equal(okRes.report.nCumulativeBefore, 40);
    assert.equal(okRes.report.nCumulativeAfter, 52);
    assert.match(okRes.report.summaryMessage, /주간 자동화 정상 완료/);
    assert.match(okRes.report.summaryMessage, /관측 일봉 300일/);
    assert.equal('detail' in okRes.report, false, '자유 텍스트 detail 필드가 DTO에 존재해서는 안 됩니다.');
    assert.equal('notes' in okRes.report, false, '자유 텍스트 notes 필드가 DTO에 존재해서는 안 됩니다.');

    // 주입된 경로·토큰·내부 필드가 응답 JSON 전체에 0바이트 포함됨을 단언
    const serialized = JSON.stringify(okRes);
    for (const forbidden of [
      '/home/secret/token=abc123',
      'unexpected raw exception',
      'note leak',
      '127.0.0.1:4304',
      'RAW_INTERNAL_ERROR_MESSAGE_MUST_NOT_LEAK_999',
      'campaignCheckpoints',
      'arena-internal-checkpoint-secret',
      'registeredCandidates',
      'cand-internal-secret-detail',
      tmpDir,
    ]) {
      assert.equal(serialized.includes(forbidden), false, `금지 문자열(${forbidden})이 응답에 노출되었습니다.`);
    }

    // 비허용 datasetReason 자유 문자열도 null로 배제됨을 검증
    writeFileSync(
      reportPath,
      JSON.stringify(
        buildValidAutopilotReport({
          datasetReason: '/home/secret/leaked_dataset_reason',
          step2SkippedReason: '/home/secret/leaked_step2_reason',
        }),
      ),
      'utf8',
    );
    const sanitizedReasonRes = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(sanitizedReasonRes.state, 'ok');
    assert.equal(sanitizedReasonRes.report?.datasetReason, null);
    assert.equal(sanitizedReasonRes.report?.step2SkippedReason, null);
    assert.equal(JSON.stringify(sanitizedReasonRes).includes('/home/secret'), false);

    // 4) 미래 generatedAt 차단 (Opus m4): 5분 이내 허용, 5분 초과 거부(FUTURE_GENERATED_AT)
    const withinSkewIso = new Date(fixedNow + AUTOPILOT_MAX_FUTURE_SKEW_MS - 1_000).toISOString();
    writeFileSync(
      reportPath,
      JSON.stringify(buildValidAutopilotReport({ generatedAt: withinSkewIso })),
      'utf8',
    );
    const skewOk = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(skewOk.state, 'ok');
    assert.equal(skewOk.ageHours, 0);

    const futureIso = new Date(fixedNow + AUTOPILOT_MAX_FUTURE_SKEW_MS + 60_000).toISOString();
    writeFileSync(
      reportPath,
      JSON.stringify(buildValidAutopilotReport({ generatedAt: futureIso })),
      'utf8',
    );
    const futureRejected = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(futureRejected.state, 'error');
    assert.equal(futureRejected.reason, 'FUTURE_GENERATED_AT');
    assert.equal(futureRejected.report, null);

    // 5) stale 경계 검증 (정확히 10일 → ok, 10일 초과 → stale)
    writeFileSync(reportPath, JSON.stringify(buildValidAutopilotReport()), 'utf8');
    const genMs = Date.parse('2026-12-03T00:00:00.000Z');
    const exactBoundary = readAutopilotStatus({
      workspaceDbPath,
      nowMs: genMs + AUTOPILOT_STALE_AFTER_MS,
    });
    assert.equal(exactBoundary.state, 'ok');
    assert.equal(exactBoundary.ageHours, 240);

    const staleRes = readAutopilotStatus({
      workspaceDbPath,
      nowMs: genMs + AUTOPILOT_STALE_AFTER_MS + 3_600_000,
    });
    assert.equal(staleRes.state, 'stale');
    assert.equal(staleRes.reason, 'STALE_REPORT');
    assert.equal(staleRes.ageHours, 241);
    assert.ok(staleRes.report);

    // 6) TOCTOU inode 교체 차단
    const toctouRes = readAutopilotStatus({
      workspaceDbPath,
      nowMs: fixedNow,
      onProbeForTest(stage, ctx) {
        if (stage === 'after_open') {
          unlinkSync(ctx.filePath);
          writeFileSync(
            ctx.filePath,
            JSON.stringify(buildValidAutopilotReport({ weekKey: '2026-W50' })),
            'utf8',
          );
        }
      },
    });
    assert.equal(toctouRes.state, 'error');
    assert.equal(toctouRes.reason, 'FILE_CHANGED_DURING_READ');
    assert.equal(toctouRes.report, null);

    // 7) 손상 JSON · 스키마 불일치 · 정확히 1 MiB + 1 바이트 초과 · 심볼릭 링크 차단
    writeFileSync(reportPath, '{broken json', 'utf8');
    assert.equal(readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow }).reason, 'INVALID_JSON');

    writeFileSync(
      reportPath,
      JSON.stringify(buildValidAutopilotReport({ schemaVersion: 'research-autopilot-report/999' })),
      'utf8',
    );
    assert.equal(readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow }).reason, 'INVALID_SCHEMA');

    writeFileSync(reportPath, ' '.repeat(AUTOPILOT_REPORT_MAX_BYTES + 1), 'utf8');
    const oversized = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(oversized.state, 'error');
    assert.equal(oversized.reason, 'REPORT_TOO_LARGE');

    const externalReport = join(tmpDir, 'external-report.json');
    writeFileSync(externalReport, JSON.stringify(buildValidAutopilotReport()), 'utf8');
    unlinkSync(reportPath);
    symlinkSync(externalReport, reportPath);
    const symlinkRes = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(symlinkRes.state, 'error');
    assert.equal(symlinkRes.reason, 'SYMLINK_REJECTED');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('paper-feedback-reader: 사이드카 3분기 무생성 보장(-wal 단독/-shm 단독 거부) · paper_audit 유일 일치 체결금액 · 복수/미일치 배제 · 0원 종가 100% 낙폭 · 통합 최신 계정 선정', () => {
  // 1) :memory: → missing
  const memRes = readPaperFeedback({ workspaceDbPath: ':memory:' });
  assert.equal(memRes.state, 'missing');
  assert.equal(memRes.reason, 'IN_MEMORY_WORKSPACE');

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-r1-'));
  const missingDbPath = join(tmpDir, 'nonexistent.sqlite');
  const emptyTablesDbPath = join(tmpDir, 'empty-tables.sqlite');
  const orphanWalDbPath = join(tmpDir, 'orphan-wal.sqlite');
  const orphanShmDbPath = join(tmpDir, 'orphan-shm.sqlite');
  const populatedDbPath = join(tmpDir, 'populated.sqlite');
  const zeroEquityDbPath = join(tmpDir, 'zero-equity.sqlite');
  const latestClaimAcctDbPath = join(tmpDir, 'latest-claim-acct.sqlite');

  try {
    // 2) 미존재 파일 → missing + 0바이트 사이드카
    const notFound = readPaperFeedback({ workspaceDbPath: missingDbPath });
    assert.equal(notFound.state, 'missing');
    assert.equal(existsSync(missingDbPath), false);
    assert.equal(existsSync(`${missingDbPath}-wal`), false);
    assert.equal(existsSync(`${missingDbPath}-shm`), false);

    // 3) 빈 테이블 DB(무사이드카) → empty + 조회 후 -wal/-shm 생성 0건
    {
      const db = new DatabaseSync(emptyTablesDbPath);
      createAutopilotTables(db);
      db.close();
    }
    const emptyRes = readPaperFeedback({ workspaceDbPath: emptyTablesDbPath });
    assert.equal(emptyRes.state, 'empty');
    assert.equal(existsSync(`${emptyTablesDbPath}-wal`), false);
    assert.equal(existsSync(`${emptyTablesDbPath}-shm`), false);

    // 4) [Astra Blocker 1] -wal 단독 존재 시 열기 거부(INCOMPLETE_WAL_SIDECAR) + -shm 생성 0건
    {
      const db = new DatabaseSync(orphanWalDbPath);
      createAutopilotTables(db);
      db.close();
      writeFileSync(`${orphanWalDbPath}-wal`, Buffer.alloc(32));
    }
    const walOnlyRes = readPaperFeedback({ workspaceDbPath: orphanWalDbPath });
    assert.equal(walOnlyRes.state, 'error');
    assert.equal(walOnlyRes.reason, 'INCOMPLETE_WAL_SIDECAR');
    assert.equal(existsSync(`${orphanWalDbPath}-shm`), false, '-wal 단독 DB 조회로 -shm이 생성되어서는 안 됩니다.');

    // 5) [Astra Blocker 1] -shm 단독 존재 시 열기 거부(INCOMPLETE_WAL_SIDECAR) + -wal 생성 0건
    {
      const db = new DatabaseSync(orphanShmDbPath);
      createAutopilotTables(db);
      db.close();
      writeFileSync(`${orphanShmDbPath}-shm`, Buffer.alloc(32));
    }
    const shmOnlyRes = readPaperFeedback({ workspaceDbPath: orphanShmDbPath });
    assert.equal(shmOnlyRes.state, 'error');
    assert.equal(shmOnlyRes.reason, 'INCOMPLETE_WAL_SIDECAR');
    assert.equal(existsSync(`${orphanShmDbPath}-wal`), false, '-shm 단독 DB 조회로 -wal이 생성되어서는 안 됩니다.');

    // 6) [Astra Major 1 + Opus M1] paper_orders.body에는 fillAmount 미저장, 오직 paper_audit 유일 일치에서만 산출!
    const OLD_ACCOUNT = 'kis-secret-old-account-0001';
    const PRIMARY_ACCOUNT = 'kis-secret-primary-account-9999';
    {
      const db = new DatabaseSync(populatedDbPath);
      createAutopilotTables(db);

      // 구 계정 (2026-11-20)
      db.prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      ).run(
        OLD_ACCOUNT,
        '2026-11-20',
        JSON.stringify({
          day: '2026-11-20',
          completedAt: '2026-11-20T07:00:00.000Z',
          completeness: 'complete',
          closingEquity: 10_000_000,
          pnlAmount: 100_000,
          pnlPct: 1.0,
          ordersCount: 99,
          filledBuyCount: 99,
          filledSellCount: 0,
        }),
        '2026-11-20T07:00:00.000Z',
      );

      // 대표 계정 일별 마감 (complete 3일 + partial 1일)
      const closes = [
        { day: '2026-12-01', completeness: 'complete', closingEquity: 10_000_000, pnlAmount: 100_000, pnlPct: 1.0, ordersCount: 2, filledBuyCount: 1, filledSellCount: 1 },
        { day: '2026-12-02', completeness: 'complete', closingEquity: 10_500_000, pnlAmount: 500_000, pnlPct: 5.0, ordersCount: 3, filledBuyCount: 2, filledSellCount: 0 },
        { day: '2026-12-03', completeness: 'partial', closingEquity: 5_000_000, pnlAmount: -5_500_000, pnlPct: -52.38, ordersCount: 1, filledBuyCount: 0, filledSellCount: 1 },
        { day: '2026-12-04', completeness: 'complete', closingEquity: 9_450_000, pnlAmount: -1_050_000, pnlPct: -10.0, ordersCount: 4, filledBuyCount: 1, filledSellCount: 2 },
      ];
      for (const c of closes) {
        db.prepare(
          'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
        ).run(PRIMARY_ACCOUNT, c.day, JSON.stringify(c), `${c.day}T07:00:00.000Z`);
      }

      const insertOrderAndClaim = (
        reqId: string,
        orderBody: Record<string, unknown>,
        claimStatus: string,
      ) => {
        db.prepare(
          'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          `sig-${reqId}`,
          reqId,
          PRIMARY_ACCOUNT,
          '2026-12-04',
          String(orderBody.code ?? '005930'),
          String(orderBody.side ?? 'buy'),
          'entry',
          500_000,
          claimStatus,
          '2026-12-04T01:00:00.000Z',
        );
        db.prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)').run(
          reqId,
          JSON.stringify(orderBody),
        );
      };

      const insertAudit = (
        auditId: string,
        reqId: string,
        orders: Array<Record<string, unknown>>,
      ) => {
        db.prepare('INSERT INTO paper_audit (id, request_id, body) VALUES (?, ?, ?)').run(
          auditId,
          reqId,
          JSON.stringify({
            id: auditId,
            requestId: reqId,
            at: '2026-12-04T01:05:00.000Z',
            actor: 'system',
            action: 'reconcile',
            before: 'accepted',
            after: 'filled',
            evidence: {
              observedAt: '2026-12-04T01:05:00.000Z',
              tradeDate: '20261204',
              orders,
              balance: { cash: 5_000_000, totalEquity: 10_000_000, positions: [] },
            },
          }),
        );
      };

      // req-1: 지정가 매수 (paper_orders.body에 fillAmount 없음 → paper_audit 유일 일치 501,000 → +20 bps)
      insertOrderAndClaim(
        'req-1',
        {
          requestId: 'req-1',
          code: '005930',
          side: 'buy',
          qty: 10,
          price: 50_000,
          filled: 10,
          remaining: 0,
          status: 'filled',
          tradeDate: '20261204',
          brokerId: '00001001',
          organization: '91252',
        },
        'filled',
      );
      insertAudit('aud-1', 'req-1', [
        {
          brokerId: '1001',
          organization: '91252',
          date: '20261204',
          code: '005930',
          side: 'buy',
          qty: 10,
          price: 50_000,
          filled: 10,
          remaining: 0,
          fillAmount: 501_000,
        },
      ]);

      // req-2: 지정가 매도 (paper_audit 유일 일치 299,400 → +20 bps)
      insertOrderAndClaim(
        'req-2',
        {
          requestId: 'req-2',
          code: '005930',
          side: 'sell',
          qty: 5,
          price: 60_000,
          filled: 5,
          remaining: 0,
          status: 'filled',
          tradeDate: '20261204',
          brokerId: '00001002',
          organization: '91252',
        },
        'filled',
      );
      insertAudit('aud-2', 'req-2', [
        {
          brokerId: '1002',
          organization: '91252',
          date: '20261204',
          code: '005930',
          side: 'sell',
          qty: 5,
          price: 60_000,
          filled: 5,
          remaining: 0,
          fillAmount: 299_400,
        },
      ]);

      // req-3: 시장가 매수 (paper_audit 유일 일치 200,000 → 커버리지 포함, 지정가 괴리 표본 제외!)
      insertOrderAndClaim(
        'req-3',
        {
          requestId: 'req-3',
          code: '005930',
          side: 'buy',
          orderType: 'market',
          qty: 4,
          price: 0,
          filled: 4,
          remaining: 0,
          status: 'filled',
          tradeDate: '20261204',
          brokerId: '00001003',
          organization: '91252',
        },
        'filled',
      );
      insertAudit('aud-3', 'req-3', [
        {
          brokerId: '1003',
          organization: '91252',
          date: '20261204',
          code: '005930',
          side: 'buy',
          orderType: 'market',
          qty: 4,
          price: 0,
          filled: 4,
          remaining: 0,
          fillAmount: 200_000,
        },
      ]);

      // req-4: 복수 일치(ambiguous) audit 후보 2건 → 보수적으로 제외!
      insertOrderAndClaim(
        'req-4',
        {
          requestId: 'req-4',
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 70_000,
          filled: 2,
          remaining: 0,
          status: 'filled',
          tradeDate: '20261204',
          brokerId: '00001004',
          organization: '91252',
        },
        'filled',
      );
      insertAudit('aud-4', 'req-4', [
        {
          brokerId: '1004',
          organization: '91252',
          date: '20261204',
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 70_000,
          filled: 2,
          remaining: 0,
          fillAmount: 150_000,
        },
        {
          brokerId: '00001004',
          organization: '91252',
          date: '20261204',
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 70_000,
          filled: 2,
          remaining: 0,
          fillAmount: 155_000,
        },
      ]);

      // req-5: paper_audit 부재 + paper_orders.body에 위조 fillAmount 주입 → 신뢰 금지(제외)!
      insertOrderAndClaim(
        'req-5',
        {
          requestId: 'req-5',
          code: '005930',
          side: 'buy',
          qty: 2,
          price: 50_000,
          filled: 2,
          remaining: 0,
          fillAmount: 999_999, // paper_orders.body 단독 값은 반드시 무시되어야 함!
          status: 'filled',
          tradeDate: '20261204',
          brokerId: '00001005',
          organization: '91252',
        },
        'filled',
      );

      db.close();
    }

    const res = readPaperFeedback({ workspaceDbPath: populatedDbPath });
    assert.equal(res.state, 'ok');
    assert.equal(res.reason, null);
    assert.equal(res.accountCount, 2);
    assert.ok(res.summary);
    assert.equal(JSON.stringify(res).includes(OLD_ACCOUNT), false);
    assert.equal(JSON.stringify(res).includes(PRIMARY_ACCOUNT), false);

    // 체결 주문 5건 중 paper_audit 유일 일치 3건(req-1, req-2, req-3) → 커버리지 3/5 = 0.6
    // 그중 지정가 2건(req-1, req-2)만 괴리 표본 → limitDeviationSampleCount=2, avg=+20 bps
    assert.equal(res.summary.filledOrdersCount, 5);
    assert.equal(res.summary.fillAmountCoverageRate, 0.6);
    assert.equal(res.summary.limitDeviationSampleCount, 2);
    assert.equal(res.summary.avgLimitDeviationBps, 20);
    assert.equal(res.summary.realizedSlippageBps, null);
    assert.equal(res.summary.slippageStatus, PAPER_FEEDBACK_SLIPPAGE_STATUS);
    assert.equal(res.summary.bGroupFrictionComparisonBps, null);
    assert.equal(res.summary.eventsTruncatedLimit, PAPER_FEEDBACK_EVENTS_LIMIT);
    assert.equal(existsSync(`${populatedDbPath}-wal`), false);
    assert.equal(existsSync(`${populatedDbPath}-shm`), false);

    // 7) [Astra Major 3] 완전 마감 closingEquity: 100 → 0에서 100% 낙폭 정확 산출
    {
      const db = new DatabaseSync(zeroEquityDbPath);
      createAutopilotTables(db);
      db.prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      ).run(
        'acct-zero',
        '2026-12-01',
        JSON.stringify({
          day: '2026-12-01',
          completeness: 'complete',
          closingEquity: 100,
          pnlAmount: 0,
          pnlPct: 0,
          ordersCount: 0,
          filledBuyCount: 0,
          filledSellCount: 0,
        }),
        '2026-12-01T07:00:00.000Z',
      );
      db.prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      ).run(
        'acct-zero',
        '2026-12-02',
        JSON.stringify({
          day: '2026-12-02',
          completeness: 'complete',
          closingEquity: 0,
          pnlAmount: -100,
          pnlPct: -100,
          ordersCount: 1,
          filledBuyCount: 0,
          filledSellCount: 1,
        }),
        '2026-12-02T07:00:00.000Z',
      );
      db.close();
    }
    const zeroRes = readPaperFeedback({ workspaceDbPath: zeroEquityDbPath });
    assert.equal(zeroRes.state, 'ok');
    assert.equal(zeroRes.summary?.latestClosingEquity, 0);
    assert.equal(zeroRes.summary?.observedPeakToTroughDrawdownPct, 100);

    // 8) [Astra Major 2] 과거 계정 마감 2건 + 최신 계정 체결 1건 → 최신 활동 계정 정확 선정
    {
      const db = new DatabaseSync(latestClaimAcctDbPath);
      createAutopilotTables(db);
      for (const day of ['2026-12-01', '2026-12-02']) {
        db.prepare(
          'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
        ).run(
          'acct-old-closes',
          day,
          JSON.stringify({
            day,
            completeness: 'complete',
            closingEquity: 10_000_000,
            pnlAmount: 50_000,
            pnlPct: 0.5,
            ordersCount: 2,
            filledBuyCount: 1,
            filledSellCount: 1,
          }),
          `${day}T07:00:00.000Z`,
        );
      }
      db.prepare(
        'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        'sig-new-1',
        'req-new-1',
        'acct-newer-claim',
        '2026-12-04',
        '005930',
        'buy',
        'entry',
        500_000,
        'accepted',
        '2026-12-04T02:00:00.000Z',
      );
      db.close();
    }
    const latestAcctRes = readPaperFeedback({ workspaceDbPath: latestClaimAcctDbPath });
    assert.equal(latestAcctRes.state, 'ok');
    assert.equal(latestAcctRes.accountCount, 2);
    assert.equal(latestAcctRes.summary?.claimsCount, 1, '최신 활동 계정(acct-newer-claim)이 대표 계정으로 선택되어야 합니다.');
    assert.equal(latestAcctRes.summary?.daysObserved, 0, '과거 계정 마감 2건이 혼입되어서는 안 됩니다.');
    assert.equal(JSON.stringify(latestAcctRes).includes('acct-old-closes'), false);
    assert.equal(JSON.stringify(latestAcctRes).includes('acct-newer-claim'), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[R3 Blocker 1] paper-feedback-reader: 활성 WAL 미체크포인트 격리 읽기 · writer 종료 경합 0사이드카 재시도 · immutable 중 WAL 커밋 오래된 스냅샷 폐기/차단', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-r3-b1-'));
  try {
    // ① 활성 WAL writer가 wal_autocheckpoint=0으로 미체크포인트 행을 기록한 상태에서 격리 스냅샷 읽기 성공 + liveDir 추가 파일 0건
    const liveDir1 = join(tmpDir, 'live1');
    mkdirSync(liveDir1, { recursive: true });
    const dbPath1 = join(liveDir1, 'workspace.sqlite');
    const writer1 = new DatabaseSync(dbPath1);
    writer1.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    createAutopilotTables(writer1);
    writer1.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    // 미체크포인트 행을 WAL에만 기록
    writer1
      .prepare(
        'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('sig-wal-1', 'req-wal-1', 'REAL_WAL_ACC', '2026-12-04', '005930', 'buy', 'entry', 500_000, 'accepted', '2026-12-04T01:00:00.000Z');
    writer1
      .prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        'REAL_WAL_ACC',
        '2026-12-04',
        JSON.stringify({
          day: '2026-12-04',
          completeness: 'complete',
          closingEquity: 10_000_000,
          pnlAmount: 120_000,
          pnlPct: 1.2,
          ordersCount: 1,
          filledBuyCount: 1,
          filledSellCount: 0,
        }),
        '2026-12-04T07:00:00.000Z',
      );

    try {
      assert.equal(existsSync(`${dbPath1}-wal`), true);
      assert.equal(existsSync(`${dbPath1}-shm`), true);
      const filesBefore = readdirSync(liveDir1).sort();

      const res1 = readPaperFeedback({ workspaceDbPath: dbPath1 });
      assert.equal(res1.state, 'ok');
      assert.equal(res1.accountCount, 1);
      assert.equal(res1.summary?.claimsCount, 1, 'WAL 미체크포인트 claim이 격리 스냅샷에서 읽혀야 합니다.');
      assert.equal(res1.summary?.daysObserved, 1, 'WAL 미체크포인트 daily_close가 격리 스냅샷에서 읽혀야 합니다.');
      assert.deepEqual(readdirSync(liveDir1).sort(), filesBefore, 'liveDir에 추가 파일이 생성되어서는 안 됩니다.');
    } finally {
      writer1.close();
    }

    // ② 사이드카 확인 직후 writer 정상 종료(WAL/SHM 소멸) 경합 → liveDir에 -wal/-shm 0건 생성 + 분기 A 재시도 정상 성공
    const liveDir2 = join(tmpDir, 'live2');
    mkdirSync(liveDir2, { recursive: true });
    const dbPath2 = join(liveDir2, 'workspace.sqlite');
    const writer2 = new DatabaseSync(dbPath2);
    writer2.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
    createAutopilotTables(writer2);
    writer2
      .prepare(
        'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run('sig-race-close', 'req-race-close', 'REAL_RACE_ACC', '2026-12-04', '005930', 'buy', 'entry', 300_000, 'filled', '2026-12-04T02:00:00.000Z');

    let writer2Closed = false;
    const seenModes2: string[] = [];
    try {
      const res2 = readPaperFeedback({
        workspaceDbPath: dbPath2,
        onAfterBeforeProbe(attempt, mode) {
          seenModes2.push(`${attempt}:${mode}`);
          if (attempt === 1 && mode === 'active_wal_shm' && !writer2Closed) {
            writer2Closed = true;
            writer2.close();
          }
        },
      });
      assert.equal(res2.state, 'ok');
      assert.equal(res2.summary?.claimsCount, 1);
      assert.deepEqual(seenModes2, ['1:active_wal_shm', '2:sidecar_free']);
      assert.equal(existsSync(`${dbPath2}-wal`), false, 'writer 종료 경합 후 liveDir에 -wal이 재생성되어서는 안 됩니다.');
      assert.equal(existsSync(`${dbPath2}-shm`), false, 'writer 종료 경합 후 liveDir에 -shm이 재생성되어서는 안 됩니다.');
    } finally {
      if (!writer2Closed) writer2.close();
    }

    // ③-a ?immutable=1 읽기 직후 writer가 WAL을 생성·커밋한 경합 → 오래된 스냅샷(1일) 폐기 후 재시도하여 최신 스냅샷(2일) 반환
    const liveDir3 = join(tmpDir, 'live3');
    mkdirSync(liveDir3, { recursive: true });
    const dbPath3 = join(liveDir3, 'workspace.sqlite');
    {
      const initDb = new DatabaseSync(dbPath3);
      createAutopilotTables(initDb);
      initDb
        .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
        .run(
          'REAL_IMMUT_ACC',
          '2026-12-01',
          JSON.stringify({ day: '2026-12-01', completeness: 'complete', closingEquity: 10_000_000, pnlAmount: 100_000, pnlPct: 1.0, ordersCount: 1, filledBuyCount: 1, filledSellCount: 0 }),
          '2026-12-01T07:00:00.000Z',
        );
      initDb.close();
    }

    const writer3Holder: { db: DatabaseSync | null } = { db: null };
    try {
      const res3 = readPaperFeedback({
        workspaceDbPath: dbPath3,
        onBeforeAfterFingerprint(attempt, mode) {
          if (attempt === 1 && mode === 'sidecar_free' && !writer3Holder.db) {
            const w = new DatabaseSync(dbPath3);
            writer3Holder.db = w;
            w.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
            w.prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
              .run(
                'REAL_IMMUT_ACC',
                '2026-12-02',
                JSON.stringify({ day: '2026-12-02', completeness: 'complete', closingEquity: 10_200_000, pnlAmount: 200_000, pnlPct: 2.0, ordersCount: 1, filledBuyCount: 1, filledSellCount: 0 }),
                '2026-12-02T07:00:00.000Z',
              );
          }
        },
      });
      assert.equal(res3.state, 'ok');
      assert.equal(res3.summary?.daysObserved, 2, '오래된 immutable 1일 스냅샷 대신 최신 2일 스냅샷을 반환해야 합니다.');
    } finally {
      writer3Holder.db?.close();
    }

    // ③-b 재시도 중에도 쓰기가 지속되면 오래된 스냅샷 200 대신 state:'error'(DB_SNAPSHOT_CHANGED) 반환
    const liveDir4 = join(tmpDir, 'live4');
    mkdirSync(liveDir4, { recursive: true });
    const dbPath4 = join(liveDir4, 'workspace.sqlite');
    {
      const initDb = new DatabaseSync(dbPath4);
      createAutopilotTables(initDb);
      initDb
        .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
        .run(
          'REAL_CHURN_ACC',
          '2026-12-01',
          JSON.stringify({ day: '2026-12-01', completeness: 'complete', closingEquity: 10_000_000, pnlAmount: 0, pnlPct: 0, ordersCount: 0, filledBuyCount: 0, filledSellCount: 0 }),
          '2026-12-01T07:00:00.000Z',
        );
      initDb.close();
    }
    const churnHolder: { db: DatabaseSync | null } = { db: null };
    try {
      const res4 = readPaperFeedback({
        workspaceDbPath: dbPath4,
        onBeforeAfterFingerprint(attempt) {
          if (!churnHolder.db) {
            const w = new DatabaseSync(dbPath4);
            churnHolder.db = w;
            w.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
          }
          churnHolder.db
            .prepare('INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)')
            .run(
              'REAL_CHURN_ACC',
              `2026-12-0${attempt + 1}`,
              JSON.stringify({ day: `2026-12-0${attempt + 1}`, completeness: 'complete', closingEquity: 10_000_000 + attempt * 10_000, pnlAmount: 10_000, pnlPct: 0.1, ordersCount: 0, filledBuyCount: 0, filledSellCount: 0 }),
              `2026-12-0${attempt + 1}T07:00:00.000Z`,
            );
        },
      });
      assert.equal(res4.state, 'error');
      assert.equal(res4.reason, 'DB_SNAPSHOT_CHANGED');
      assert.equal(res4.summary, null);
    } finally {
      churnHolder.db?.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[R3 Blocker 2] autopilot-status-reader: 정규식 통과 비화이트리스트 합성 코드(errorCode·datasetReason·step2SkippedReason·primaryReason) 원문 전면 차단 및 UNKNOWN_ERROR_CODE 정규화', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-autopilot-r3-b2-'));
  const workspaceDbPath = join(tmpDir, 'workspace.sqlite');
  const reportPath = join(tmpDir, AUTOPILOT_REPORT_FILENAME);
  const fixedNow = Date.parse('2026-12-03T12:00:00.000Z');
  const SYNTHETIC_LEAK = 'SYNTHETIC_LEAK_TOKEN_XYZ_999';

  try {
    writeFileSync(
      reportPath,
      JSON.stringify(
        buildValidAutopilotReport({
          status: 'FAILED',
          errorCode: SYNTHETIC_LEAK,
          datasetReason: SYNTHETIC_LEAK,
          step2SkippedReason: SYNTHETIC_LEAK,
          candidateRegistered: {
            id: 'cand-r3',
            genomeId: '3'.repeat(64),
            eligible: false,
            primaryReason: SYNTHETIC_LEAK,
            reused: false,
          },
          exitCode: 1,
        }),
      ),
      'utf8',
    );

    const res = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(res.state, 'ok');
    assert.ok(res.report);
    assert.equal(res.report.errorCode, 'UNKNOWN_ERROR_CODE');
    assert.equal(res.report.datasetReason, null);
    assert.equal(res.report.step2SkippedReason, null);
    assert.equal(res.report.candidateRegistered?.primaryReason, null);
    assert.match(res.report.summaryMessage, /미분류 오류 코드/);
    assert.equal(
      JSON.stringify(res).includes(SYNTHETIC_LEAK),
      false,
      '화이트리스트에 없는 합성 코드가 DTO 또는 summaryMessage에 노출되어서는 안 됩니다.',
    );

    // 반대로 화이트리스트에 등재된 공식 코드는 정확히 유지됨을 대조 검증
    writeFileSync(
      reportPath,
      JSON.stringify(
        buildValidAutopilotReport({
          status: 'FAILED',
          errorCode: 'HTTP_503',
          exitCode: 1,
        }),
      ),
      'utf8',
    );
    const officialRes = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(officialRes.state, 'ok');
    assert.equal(officialRes.report?.errorCode, 'HTTP_503');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[R3 Major 1] paper-feedback-reader: 손상된 paper_orders.body 누락/비정상/불일치 side를 claim.side로 보충하지 않고 괴리 표본 및 커버리지에서 제외한다', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-r3-m1-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');

  try {
    const db = new DatabaseSync(dbPath);
    createAutopilotTables(db);

    const badOrders: Array<{ reqId: string; brokerId: string; orderSide: unknown }> = [
      { reqId: 'req-missing-side', brokerId: '00002001', orderSide: undefined },
      { reqId: 'req-invalid-side', brokerId: '00002002', orderSide: 'invalid' },
      { reqId: 'req-mismatch-side', brokerId: '00002003', orderSide: 'sell' },
    ];

    for (const item of badOrders) {
      db.prepare(
        'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        `sig-${item.reqId}`,
        item.reqId,
        'REAL_SIDE_ACC',
        '2026-12-04',
        '005930',
        'buy',
        'entry',
        500_000,
        'filled',
        '2026-12-04T01:00:00.000Z',
      );
      const bodyObj: Record<string, unknown> = {
        requestId: item.reqId,
        code: '005930',
        qty: 10,
        price: 50_000,
        filled: 10,
        remaining: 0,
        status: 'filled',
        tradeDate: '20261204',
        brokerId: item.brokerId,
        organization: '91252',
      };
      if (item.orderSide !== undefined) {
        bodyObj.side = item.orderSide;
      }
      db.prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)').run(
        item.reqId,
        JSON.stringify(bodyObj),
      );
      db.prepare('INSERT INTO paper_audit (id, request_id, body) VALUES (?, ?, ?)').run(
        `aud-${item.reqId}`,
        item.reqId,
        JSON.stringify({
          id: `aud-${item.reqId}`,
          requestId: item.reqId,
          at: '2026-12-04T01:05:00.000Z',
          actor: 'system',
          action: 'reconcile',
          before: 'accepted',
          after: 'filled',
          evidence: {
            observedAt: '2026-12-04T01:05:00.000Z',
            tradeDate: '20261204',
            orders: [
              {
                brokerId: item.brokerId,
                organization: '91252',
                date: '20261204',
                code: '005930',
                side: 'buy',
                qty: 10,
                price: 50_000,
                filled: 10,
                remaining: 0,
                fillAmount: 501_000,
              },
            ],
            balance: { cash: 5_000_000, totalEquity: 10_000_000, positions: [] },
          },
        }),
      );
    }
    db.close();

    const res = readPaperFeedback({ workspaceDbPath: dbPath });
    assert.equal(res.state, 'ok');
    assert.equal(res.summary?.filledOrdersCount, 3);
    assert.equal(res.summary?.limitDeviationSampleCount, 0);
    assert.equal(res.summary?.avgLimitDeviationBps, null);
    assert.equal(res.summary?.fillAmountCoverageRate, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[R3 Major 2] paper-feedback-reader: 비계정 센티널 키 'unconfigured' 배제 — 최신 unconfigured 이벤트가 유효 계정을 밀어내지 않으며 단독 존재 시 empty 반환", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-r3-m2-'));
  const mixedDbPath = join(tmpDir, 'mixed.sqlite');
  const unconfiguredOnlyDbPath = join(tmpDir, 'unconfigured-only.sqlite');

  try {
    // 1) 유효 계정 REAL_ACC_01(체결 1건 + 100→0 낙폭) + 더 최신 타임스탬프의 unconfigured 이벤트
    {
      const db = new DatabaseSync(mixedDbPath);
      createAutopilotTables(db);
      db.prepare(
        'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run('sig-real-1', 'req-real-1', 'REAL_ACC_01', '2026-12-02', '005930', 'buy', 'entry', 500_000, 'filled', '2026-12-02T01:00:00.000Z');
      db.prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      ).run(
        'REAL_ACC_01',
        '2026-12-01',
        JSON.stringify({ day: '2026-12-01', completeness: 'complete', closingEquity: 100, pnlAmount: 0, pnlPct: 0, ordersCount: 0, filledBuyCount: 0, filledSellCount: 0 }),
        '2026-12-01T07:00:00.000Z',
      );
      db.prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      ).run(
        'REAL_ACC_01',
        '2026-12-02',
        JSON.stringify({ day: '2026-12-02', completeness: 'complete', closingEquity: 0, pnlAmount: -100, pnlPct: -100, ordersCount: 1, filledBuyCount: 0, filledSellCount: 1 }),
        '2026-12-02T07:00:00.000Z',
      );
      // 더 최신 시각의 'unconfigured' / 'UNCONFIGURED' / 공백 센티널 이벤트
      db.prepare(
        'INSERT INTO autopilot_events (id, account, day, created_at, body) VALUES (?, ?, ?, ?, ?)',
      ).run('ev-unconf-1', 'unconfigured', '2026-12-04', '2026-12-04T09:00:00.000Z', JSON.stringify({ id: 'ev-unconf-1', kind: 'disarmed' }));
      db.prepare(
        'INSERT INTO autopilot_events (id, account, day, created_at, body) VALUES (?, ?, ?, ?, ?)',
      ).run('ev-unconf-2', 'UNCONFIGURED', '2026-12-04', '2026-12-04T09:01:00.000Z', JSON.stringify({ id: 'ev-unconf-2', kind: 'disarmed' }));
      db.close();
    }

    const mixedRes = readPaperFeedback({ workspaceDbPath: mixedDbPath });
    assert.equal(mixedRes.state, 'ok');
    assert.equal(mixedRes.accountCount, 1, "'unconfigured' 센티널은 accountCount에 포함되지 않아야 합니다.");
    assert.equal(mixedRes.summary?.claimsCount, 1);
    assert.equal(mixedRes.summary?.observedPeakToTroughDrawdownPct, 100);
    assert.equal(JSON.stringify(mixedRes).includes('REAL_ACC_01'), false);

    // 2) 'unconfigured' 이벤트만 존재하는 원장 → state === 'empty', accountCount === 0
    {
      const db = new DatabaseSync(unconfiguredOnlyDbPath);
      createAutopilotTables(db);
      db.prepare(
        'INSERT INTO autopilot_events (id, account, day, created_at, body) VALUES (?, ?, ?, ?, ?)',
      ).run('ev-only-unconf', 'unconfigured', '2026-12-04', '2026-12-04T09:00:00.000Z', JSON.stringify({ id: 'ev-only-unconf', kind: 'disarmed' }));
      db.close();
    }

    const onlyUnconfRes = readPaperFeedback({ workspaceDbPath: unconfiguredOnlyDbPath });
    assert.equal(onlyUnconfRes.state, 'empty');
    assert.equal(onlyUnconfRes.accountCount, 0);
    assert.equal(onlyUnconfRes.summary, null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[R4 Blocker 1] paper-feedback-reader: 사후 역순 샌드위치(-wal → -shm → main + 100B 헤더)가 체크포인트·종료(사이드카 소멸 + main 갱신) 경합 시 오래된 immutable 스냅샷 200 승인을 100% 차단한다', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-r4-b1-'));

  const seedInitialDay = (dbPath: string, account: string) => {
    const db = new DatabaseSync(dbPath);
    createAutopilotTables(db);
    db.prepare(
      'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
    ).run(
      account,
      '2026-12-01',
      JSON.stringify({
        day: '2026-12-01',
        completeness: 'complete',
        closingEquity: 10_000_000,
        pnlAmount: 100_000,
        pnlPct: 1.0,
        ordersCount: 1,
        filledBuyCount: 1,
        filledSellCount: 0,
      }),
      '2026-12-01T07:00:00.000Z',
    );
    db.close();
  };

  const commitCheckpointAndClose = (dbPath: string, account: string, day: string, equity: number) => {
    const writer = new DatabaseSync(dbPath);
    writer.exec('PRAGMA journal_mode = WAL;');
    writer
      .prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      )
      .run(
        account,
        day,
        JSON.stringify({
          day,
          completeness: 'complete',
          closingEquity: equity,
          pnlAmount: equity - 10_000_000,
          pnlPct: ((equity - 10_000_000) / 10_000_000) * 100,
          ordersCount: 1,
          filledBuyCount: 1,
          filledSellCount: 0,
        }),
        `${day}T07:00:00.000Z`,
      );
    writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    writer.close();
  };

  try {
    // 1) 사후 지문 계측의 -wal/-shm 확인 직후 · main 확인 직전(onAfterAfterSidecarProbe)에
    //    writer가 WAL 커밋 + 체크포인트 + close()(사이드카 소멸 + main 100B 헤더 갱신)를 완료 → 1차 폐기 후 2차 재시도로 최신 2일 반환!
    const dbPath1 = join(tmpDir, 'r4-retry-ok.sqlite');
    seedInitialDay(dbPath1, 'REAL_R4_ACC1');
    let injectedOnce = false;

    const res1 = readPaperFeedback({
      workspaceDbPath: dbPath1,
      onAfterAfterSidecarProbe(attempt, mode) {
        if (attempt === 1 && mode === 'sidecar_free' && !injectedOnce) {
          injectedOnce = true;
          commitCheckpointAndClose(dbPath1, 'REAL_R4_ACC1', '2026-12-02', 10_300_000);
        }
      },
    });
    assert.equal(injectedOnce, true);
    assert.equal(res1.state, 'ok');
    assert.equal(res1.summary?.daysObserved, 2, '오래된 1일 스냅샷을 200으로 승인하지 않고 재시도해 최신 2일 결과를 반환해야 합니다.');
    assert.equal(existsSync(`${dbPath1}-wal`), false);
    assert.equal(existsSync(`${dbPath1}-shm`), false);

    // 2) 1차·2차 사후 계측 모두에서 체크포인트·종료 경합이 지속되면 오래된 200 대신 state:'error'(DB_SNAPSHOT_CHANGED) 반환
    const dbPath2 = join(tmpDir, 'r4-persistent-churn.sqlite');
    seedInitialDay(dbPath2, 'REAL_R4_ACC2');

    const res2 = readPaperFeedback({
      workspaceDbPath: dbPath2,
      onAfterAfterSidecarProbe(attempt, mode) {
        if (mode === 'sidecar_free') {
          commitCheckpointAndClose(
            dbPath2,
            'REAL_R4_ACC2',
            `2026-12-0${attempt + 1}`,
            10_000_000 + attempt * 100_000,
          );
        }
      },
    });
    assert.equal(res2.state, 'error');
    assert.equal(res2.reason, 'DB_SNAPSHOT_CHANGED');
    assert.equal(res2.summary, null);
    assert.equal(existsSync(`${dbPath2}-wal`), false);
    assert.equal(existsSync(`${dbPath2}-shm`), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("[R4 Major 1] paper-feedback-reader: 비정상 autopilot_claims.side('unrecognized')와 정상 paper_orders.body.side='buy' 조합을 표본 및 커버리지에서 엄격 배제한다", () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-r4-m1-'));
  const dbPath = join(tmpDir, 'workspace.sqlite');

  try {
    const db = new DatabaseSync(dbPath);
    createAutopilotTables(db);

    db.prepare(
      'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      'sig-bad-claim-side',
      'req-bad-claim-side',
      'REAL_CLAIM_SIDE_ACC',
      '2026-12-04',
      '005930',
      'unrecognized',
      'entry',
      500_000,
      'filled',
      '2026-12-04T01:00:00.000Z',
    );
    db.prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)').run(
      'req-bad-claim-side',
      JSON.stringify({
        requestId: 'req-bad-claim-side',
        code: '005930',
        side: 'buy',
        qty: 10,
        price: 50_000,
        filled: 10,
        remaining: 0,
        status: 'filled',
        tradeDate: '20261204',
        brokerId: '00003001',
        organization: '91252',
      }),
    );
    db.prepare('INSERT INTO paper_audit (id, request_id, body) VALUES (?, ?, ?)').run(
      'aud-bad-claim-side',
      'req-bad-claim-side',
      JSON.stringify({
        id: 'aud-bad-claim-side',
        requestId: 'req-bad-claim-side',
        at: '2026-12-04T01:05:00.000Z',
        actor: 'system',
        action: 'reconcile',
        before: 'accepted',
        after: 'filled',
        evidence: {
          observedAt: '2026-12-04T01:05:00.000Z',
          tradeDate: '20261204',
          orders: [
            {
              brokerId: '3001',
              organization: '91252',
              date: '20261204',
              code: '005930',
              side: 'buy',
              qty: 10,
              price: 50_000,
              filled: 10,
              remaining: 0,
              fillAmount: 501_000,
            },
          ],
          balance: { cash: 5_000_000, totalEquity: 10_000_000, positions: [] },
        },
      }),
    );
    db.close();

    const res = readPaperFeedback({ workspaceDbPath: dbPath });
    assert.equal(res.state, 'ok');
    assert.equal(res.summary?.filledOrdersCount, 1);
    assert.equal(res.summary?.limitDeviationSampleCount, 0);
    assert.equal(res.summary?.avgLimitDeviationBps, null);
    assert.equal(res.summary?.fillAmountCoverageRate, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
