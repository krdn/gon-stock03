/**
 * PR-B 읽기 전용 `GET /api/research/autopilot-status` · `GET /api/research/paper-feedback`
 * 단위·보안·통합 테스트(`tests/research-feedback-api.test.ts`).
 */
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
    datasetReason: 'observed 300d >= 252d in /home/secretuser/project/.local',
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
      '정상 완료: https://internal.local:4304/secret?token=abc',
      '경로 점검 /home/gon/private/key.pem KIS_APP_SECRET=topsecret123456',
      '메모 3',
      '메모 4',
      '메모 5',
      '메모 6 (상한 5건 초과로 절단되어야 함)',
    ],
    status: 'COMPLETED',
    detail: '완료됨 http://127.0.0.1:4304/api/research/overview /tmp/leak-dir/file.json',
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

test('GET /api/research/autopilot-status 및 /paper-feedback 최초 호출 시 research.sqlite 생성 0건 · 405/400/Cache-Control 검증', async () => {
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

    // 2. GET 외 메서드(POST/DELETE/PUT) → 405 METHOD_NOT_ALLOWED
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

    // 여전히 research.sqlite 미생성 확인
    assert.equal(srv.mount.hasActiveService(), false);
    assert.equal(existsSync(researchDbPath), false);
  } finally {
    await srv.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('autopilot-status-reader: :memory: · missing · ok(비노출·마스킹) · stale(10일 초과) · 손상 JSON · 1 MiB 초과 · 심볼릭 링크 · TOCTOU 차단', () => {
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

    // 3) 정상 리포트 → ok + 허용 필드 추출 + 비허용 내부 필드·경로·URL·비밀 비노출 검증
    writeFileSync(reportPath, JSON.stringify(buildValidAutopilotReport()), 'utf8');
    const okRes = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(okRes.state, 'ok');
    assert.equal(okRes.reason, null);
    assert.equal(okRes.ageHours, 12);
    assert.ok(okRes.report);
    assert.equal(okRes.report.weekKey, '2026-W49');
    assert.equal(okRes.report.status, 'COMPLETED');
    assert.equal(okRes.report.budget, 'quick');
    assert.equal(okRes.report.actualTrialsDelta, 12);
    assert.equal(okRes.report.nCumulativeBefore, 40);
    assert.equal(okRes.report.nCumulativeAfter, 52);
    assert.deepEqual(okRes.report.observedReadiness, {
      tradingDays: 300,
      requiredForResearch: 252,
      requiredForPromotion: 756,
    });
    assert.equal(okRes.report.championSummary.arenaWinnerGenomeId, '3'.repeat(64));
    assert.equal(okRes.report.championSummary.arenaWinnerScore, 88.45);
    assert.equal(okRes.report.notes.length, 5, 'notes는 최대 5개로 제한되어야 합니다.');

    const serialized = JSON.stringify(okRes);
    assert.equal(serialized.includes('127.0.0.1:4304'), false, 'baseUrl/URL이 노출되어서는 안 됩니다.');
    assert.equal(serialized.includes('RAW_INTERNAL_ERROR_MESSAGE_MUST_NOT_LEAK_999'), false, '원문 errorMessage가 노출되어서는 안 됩니다.');
    assert.equal(serialized.includes('campaignCheckpoints'), false, 'campaignCheckpoints가 노출되어서는 안 됩니다.');
    assert.equal(serialized.includes('arena-internal-checkpoint-secret'), false);
    assert.equal(serialized.includes('registeredCandidates'), false, 'registeredCandidates가 노출되어서는 안 됩니다.');
    assert.equal(serialized.includes('cand-internal-secret-detail'), false);
    assert.equal(serialized.includes('topsecret123456'), false, '비밀 토큰이 마스킹되어야 합니다.');
    assert.equal(serialized.includes('/home/gon/private'), false, '호스트 절대경로가 마스킹되어야 합니다.');
    assert.equal(serialized.includes('/tmp/leak-dir'), false, '임시 경로가 마스킹되어야 합니다.');
    assert.equal(serialized.includes(tmpDir), false, '실제 리포트 디렉터리 경로가 노출되어서는 안 됩니다.');

    // 4) stale 경계 검증 (정확히 10일 → ok, 10일 + 1ms → stale)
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

    // 5) TOCTOU inode 교체 차단 (after_open 시점에 파일 교체)
    const toctouRes = readAutopilotStatus({
      workspaceDbPath,
      nowMs: fixedNow,
      onProbeForTest(stage, ctx) {
        if (stage === 'after_open') {
          unlinkSync(ctx.filePath);
          writeFileSync(ctx.filePath, JSON.stringify(buildValidAutopilotReport({ weekKey: '2026-W50' })), 'utf8');
        }
      },
    });
    assert.equal(toctouRes.state, 'error');
    assert.equal(toctouRes.reason, 'FILE_CHANGED_DURING_READ');
    assert.equal(toctouRes.report, null);

    // 6) 손상 JSON → error
    writeFileSync(reportPath, '{broken json', 'utf8');
    const badJson = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(badJson.state, 'error');
    assert.equal(badJson.reason, 'INVALID_JSON');
    assert.equal(JSON.stringify(badJson).includes(tmpDir), false);

    // 7) 잘못된 스키마 버전 → error
    writeFileSync(
      reportPath,
      JSON.stringify(buildValidAutopilotReport({ schemaVersion: 'research-autopilot-report/999' })),
      'utf8',
    );
    const badSchema = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(badSchema.state, 'error');
    assert.equal(badSchema.reason, 'INVALID_SCHEMA');

    // 8) 1 MiB 초과 파일 → error
    writeFileSync(reportPath, ' '.repeat(AUTOPILOT_REPORT_MAX_BYTES + 1), 'utf8');
    const oversized = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(oversized.state, 'error');
    assert.equal(oversized.reason, 'REPORT_TOO_LARGE');

    // 9) 심볼릭 링크 차단 → error
    const externalReport = join(tmpDir, 'external-report.json');
    writeFileSync(externalReport, JSON.stringify(buildValidAutopilotReport()), 'utf8');
    unlinkSync(reportPath);
    symlinkSync(externalReport, reportPath);
    const symlinkRes = readAutopilotStatus({ workspaceDbPath, nowMs: fixedNow });
    assert.equal(symlinkRes.state, 'error');
    assert.equal(symlinkRes.reason, 'SYMLINK_REJECTED');
    assert.equal(symlinkRes.report, null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('paper-feedback-reader: missing(0바이트 사이드카) · empty · ok(체결률·지정가 괴리·시장가 제외·complete/partial·낙폭·계정 비노출·스튜디오 브리지)', () => {
  // 1) :memory: → missing
  const memRes = readPaperFeedback({ workspaceDbPath: ':memory:' });
  assert.equal(memRes.state, 'missing');
  assert.equal(memRes.accountCount, 0);
  assert.equal(memRes.summary, null);

  const tmpDir = mkdtempSync(join(tmpdir(), 'gon-paper-feedback-'));
  const missingDbPath = join(tmpDir, 'nonexistent.sqlite');
  const emptyTablesDbPath = join(tmpDir, 'empty-tables.sqlite');
  const noAutopilotDbPath = join(tmpDir, 'no-autopilot.sqlite');
  const populatedDbPath = join(tmpDir, 'populated.sqlite');

  try {
    // 2) 미존재 파일 → missing + 파일/사이드카 생성 0바이트
    const notFound = readPaperFeedback({ workspaceDbPath: missingDbPath });
    assert.equal(notFound.state, 'missing');
    assert.equal(existsSync(missingDbPath), false);
    assert.equal(existsSync(`${missingDbPath}-wal`), false);
    assert.equal(existsSync(`${missingDbPath}-shm`), false);

    // 3) autopilot 테이블 부재 DB → missing + 사이드카 생성 0건
    {
      const db = new DatabaseSync(noAutopilotDbPath);
      db.exec('CREATE TABLE workspace (id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
      db.close();
    }
    const noTablesRes = readPaperFeedback({ workspaceDbPath: noAutopilotDbPath });
    assert.equal(noTablesRes.state, 'missing');
    assert.equal(existsSync(`${noAutopilotDbPath}-wal`), false);
    assert.equal(existsSync(`${noAutopilotDbPath}-shm`), false);

    // 4) 빈 autopilot 테이블 → empty + 사이드카 생성 0건
    {
      const db = new DatabaseSync(emptyTablesDbPath);
      createAutopilotTables(db);
      db.close();
    }
    const emptyRes = readPaperFeedback({ workspaceDbPath: emptyTablesDbPath });
    assert.equal(emptyRes.state, 'empty');
    assert.equal(emptyRes.accountCount, 0);
    assert.equal(emptyRes.summary, null);
    assert.equal(existsSync(`${emptyTablesDbPath}-wal`), false);
    assert.equal(existsSync(`${emptyTablesDbPath}-shm`), false);

    // 5) 실측 데이터 적재 (2개 계정 — 최신 대표 계정만 집계, 지문 비노출)
    const OLD_ACCOUNT = 'kis-secret-fingerprint-old-account-0001';
    const PRIMARY_ACCOUNT = 'kis-secret-fingerprint-primary-9999';
    {
      const db = new DatabaseSync(populatedDbPath);
      createAutopilotTables(db);

      // 구 계정 기록 (집계 제외, accountCount=2에만 반영)
      db.prepare(
        'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
      ).run(
        OLD_ACCOUNT,
        '2026-11-20',
        JSON.stringify({
          day: '2026-11-20',
          completedAt: '2026-11-20T07:00:00.000Z',
          completeness: 'complete',
          completenessNote: null,
          baselineEquity: 10_000_000,
          closingEquity: 10_500_000,
          closingCash: 5_000_000,
          pnlAmount: 500_000,
          pnlPct: 5.0,
          ordersCount: 99,
          filledBuyCount: 99,
          filledSellCount: 0,
          carriedPositions: [],
          syncTriggered: false,
          syncStatus: null,
          journalId: null,
        }),
        '2026-11-20T07:00:00.000Z',
      );

      // 대표 계정 일별 마감 4일: complete 3일 (10M -> 10.5M -> 9.45M => peak-to-trough DD = (10.5 - 9.45)/10.5 = 10%) + partial 1일 (무시되어야 함)
      const closes = [
        {
          day: '2026-12-01',
          completeness: 'complete',
          closingEquity: 10_000_000,
          pnlAmount: 100_000,
          pnlPct: 1.0,
          ordersCount: 2,
          filledBuyCount: 1,
          filledSellCount: 1,
        },
        {
          day: '2026-12-02',
          completeness: 'complete',
          closingEquity: 10_500_000,
          pnlAmount: 500_000,
          pnlPct: 5.0,
          ordersCount: 3,
          filledBuyCount: 2,
          filledSellCount: 0,
        },
        {
          day: '2026-12-03',
          completeness: 'partial',
          closingEquity: 5_000_000, // partial이므로 latestClosingEquity/DD/PnL 합산에서 제외되어야 함!
          pnlAmount: -5_500_000,
          pnlPct: -52.38,
          ordersCount: 1,
          filledBuyCount: 0,
          filledSellCount: 1,
        },
        {
          day: '2026-12-04',
          completeness: 'complete',
          closingEquity: 9_450_000,
          pnlAmount: -1_050_000,
          pnlPct: -10.0,
          ordersCount: 4,
          filledBuyCount: 1,
          filledSellCount: 2,
        },
      ];
      for (const c of closes) {
        db.prepare(
          'INSERT INTO autopilot_daily_close (account, day, body, created_at) VALUES (?, ?, ?, ?)',
        ).run(
          PRIMARY_ACCOUNT,
          c.day,
          JSON.stringify({
            ...c,
            completedAt: `${c.day}T07:00:00.000Z`,
            completenessNote: c.completeness === 'partial' ? 'baseline unverified' : null,
            baselineEquity: 10_000_000,
            closingCash: 4_000_000,
            carriedPositions: [],
            syncTriggered: true,
            syncStatus: 'succeeded',
            journalId: null,
          }),
          `${c.day}T07:00:00.000Z`,
        );
      }

      // autopilot_claims ↔ paper_orders 6건:
      // 1) 지정가 매수 완전 체결: price=50,000, qty=10, filled=10, fillAmount=501,000 -> avg=50,100 -> +20 bps
      // 2) 지정가 매도 완전 체결: price=60,000, qty=5, filled=5, fillAmount=299,400 -> avg=59,880 -> +20 bps
      // 3) 시장가 매수 완전 체결(price=0, orderType='market'): qty=4, filled=4, fillAmount=200,000 -> 지정가 괴리 표본 제외!
      // 4) 지정가 매수 완전 체결(fillAmount 누락): price=70,000, qty=2, filled=2 -> fillAmountCoverageRate 모수 포함, 분자 제외
      // 5) 부분 체결(partial): qty=10, filled=3, price=50,000 (fillAmount 없음)
      // 6) 거부(rejected): qty=5, filled=0, price=50,000
      const claimsAndOrders = [
        {
          reqId: 'req-1',
          side: 'buy',
          intent: 'entry',
          status: 'filled',
          order: { requestId: 'req-1', side: 'buy', qty: 10, filled: 10, price: 50_000, fillAmount: 501_000, status: 'filled' },
        },
        {
          reqId: 'req-2',
          side: 'sell',
          intent: 'rule_exit',
          status: 'filled',
          order: { requestId: 'req-2', side: 'sell', qty: 5, filled: 5, price: 60_000, fillAmount: 299_400, status: 'filled' },
        },
        {
          reqId: 'req-3',
          side: 'buy',
          intent: 'entry',
          status: 'filled',
          order: { requestId: 'req-3', side: 'buy', orderType: 'market', qty: 4, filled: 4, price: 0, fillAmount: 200_000, status: 'filled' },
        },
        {
          reqId: 'req-4',
          side: 'buy',
          intent: 'entry',
          status: 'filled',
          order: { requestId: 'req-4', side: 'buy', qty: 2, filled: 2, price: 70_000, status: 'filled' },
        },
        {
          reqId: 'req-5',
          side: 'buy',
          intent: 'entry',
          status: 'partial',
          order: { requestId: 'req-5', side: 'buy', qty: 10, filled: 3, price: 50_000, status: 'partial' },
        },
        {
          reqId: 'req-6',
          side: 'buy',
          intent: 'entry',
          status: 'rejected',
          order: { requestId: 'req-6', side: 'buy', qty: 5, filled: 0, price: 50_000, status: 'rejected' },
        },
      ];
      for (const item of claimsAndOrders) {
        db.prepare(
          'INSERT INTO autopilot_claims (signal_key, request_id, account, day, code, side, intent, reserved_amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          `sig-${item.reqId}`,
          item.reqId,
          PRIMARY_ACCOUNT,
          '2026-12-04',
          '005930',
          item.side,
          item.intent,
          500_000,
          item.status,
          '2026-12-04T01:00:00.000Z',
        );
        db.prepare('INSERT INTO paper_orders (request_id, body) VALUES (?, ?)').run(
          item.reqId,
          JSON.stringify(item.order),
        );
      }

      // 포지션 2개
      db.prepare('INSERT INTO autopilot_positions (account, code, body, updated_at) VALUES (?, ?, ?, ?)').run(
        PRIMARY_ACCOUNT,
        '005930',
        JSON.stringify({ code: '005930', qty: 10 }),
        '2026-12-04T05:00:00.000Z',
      );
      db.prepare('INSERT INTO autopilot_positions (account, code, body, updated_at) VALUES (?, ?, ?, ?)').run(
        PRIMARY_ACCOUNT,
        '000660',
        JSON.stringify({ code: '000660', qty: 3 }),
        '2026-12-04T05:00:00.000Z',
      );

      // 손실잠금: locked=1 1일, locked=0 1일
      db.prepare(
        'INSERT INTO autopilot_loss_latch (account, day, baseline_equity, locked, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(PRIMARY_ACCOUNT, '2026-12-04', 10_000_000, 1, '2026-12-04T04:00:00.000Z');
      db.prepare(
        'INSERT INTO autopilot_loss_latch (account, day, baseline_equity, locked, updated_at) VALUES (?, ?, ?, ?, ?)',
      ).run(PRIMARY_ACCOUNT, '2026-12-02', 10_000_000, 0, '2026-12-02T04:00:00.000Z');

      // 시그널북 2일: 스튜디오 고유 후보 2건, 근거 종목 2개
      db.prepare(
        'INSERT INTO autopilot_signal_books (account, day, inputs_hash, body, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        PRIMARY_ACCOUNT,
        '2026-12-02',
        'a'.repeat(64),
        JSON.stringify({
          day: '2026-12-02',
          studioCandidatesUsed: 2,
          candidates: [
            { code: '005930', studioEvidence: { candidateId: 'cand-1', genomeId: 'g1' } },
            { code: '000660', studioEvidence: { candidateId: 'cand-2', genomeId: 'g2' } },
          ],
        }),
        '2026-12-02T00:00:00.000Z',
      );
      db.prepare(
        'INSERT INTO autopilot_signal_books (account, day, inputs_hash, body, created_at) VALUES (?, ?, ?, ?, ?)',
      ).run(
        PRIMARY_ACCOUNT,
        '2026-12-04',
        'b'.repeat(64),
        JSON.stringify({
          day: '2026-12-04',
          studioCandidatesUsed: 1,
          candidates: [
            { code: '005930', studioEvidence: { candidateId: 'cand-1', genomeId: 'g1' } },
          ],
        }),
        '2026-12-04T00:00:00.000Z',
      );

      // 이벤트 3건
      const evs = [
        { id: 'ev-1', kind: 'order_submitted', at: '2026-12-04T01:00:00.000Z' },
        { id: 'ev-2', kind: 'order_submitted', at: '2026-12-04T02:00:00.000Z' },
        { id: 'ev-3', kind: 'loss_latched', at: '2026-12-04T04:00:00.000Z' },
      ];
      for (const ev of evs) {
        db.prepare(
          'INSERT INTO autopilot_events (id, account, day, created_at, body) VALUES (?, ?, ?, ?, ?)',
        ).run(ev.id, PRIMARY_ACCOUNT, '2026-12-04', ev.at, JSON.stringify(ev));
      }

      db.close();
    }

    const res = readPaperFeedback({ workspaceDbPath: populatedDbPath });
    assert.equal(res.state, 'ok');
    assert.equal(res.accountCount, 2);
    assert.ok(res.summary);

    // 계정 지문 비노출 단언
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes(OLD_ACCOUNT), false);
    assert.equal(serialized.includes(PRIMARY_ACCOUNT), false);

    // 주문·체결률 검증
    assert.equal(res.summary.claimsCount, 6);
    assert.equal(res.summary.matchedOrdersCount, 6);
    assert.equal(res.summary.filledOrdersCount, 4);
    assert.equal(res.summary.partialOrOpenOrdersCount, 1);
    assert.equal(res.summary.rejectedOrCancelledOrdersCount, 1);
    assert.equal(res.summary.totalRequestedQty, 36);
    assert.equal(res.summary.totalFilledQty, 24);
    assert.equal(res.summary.qtyFillRate, 0.6667);
    assert.equal(res.summary.closeOrdersCount, 10);
    assert.equal(res.summary.closeFilledBuyCount, 4);
    assert.equal(res.summary.closeFilledSellCount, 4);
    assert.equal(res.summary.closeOrderFillRate, 0.8);
    assert.equal(res.summary.unverifiedReconcileDays, 1);

    // 지정가 대비 괴리 (bps) — 시장가(req-3) 및 fillAmount 누락(req-4, req-5) 제외 → 표본 2건, 평균 +20 bps
    assert.equal(res.summary.limitDeviationSampleCount, 2);
    assert.equal(res.summary.avgLimitDeviationBps, 20);
    assert.equal(res.summary.fillAmountCoverageRate, 0.6); // filled>0 주문 5건 중 fillAmount>0 3건

    // 신호 기준가 슬리피지 & B군 비교 정직 null 고정
    assert.equal(res.summary.realizedSlippageBps, null);
    assert.equal(res.summary.slippageStatus, PAPER_FEEDBACK_SLIPPAGE_STATUS);
    assert.equal(res.summary.bGroupFrictionComparisonBps, null);

    // 일별·누적 관측 손익 및 종가 낙폭 (complete 한정, partial 제외)
    assert.equal(res.summary.daysObserved, 4);
    assert.equal(res.summary.completeDays, 3);
    assert.equal(res.summary.partialDays, 1);
    assert.equal(res.summary.observedDailyPnlSum, -450_000); // 100k + 500k - 1,050k
    assert.equal(res.summary.latestClosingEquity, 9_450_000);
    assert.equal(res.summary.observedPeakToTroughDrawdownPct, 10);
    assert.equal(res.summary.sampleFirstDay, '2026-12-01');
    assert.equal(res.summary.sampleLastDay, '2026-12-04');
    assert.equal(res.summary.isCashFlowAdjusted, false);
    assert.equal(res.recentSessions.length, 4);
    assert.equal(res.recentSessions[0]?.day, '2026-12-04');

    // 리스크·스튜디오 브리지·이벤트 텔레메트리
    assert.equal(res.summary.currentPositionsCount, 2);
    assert.equal(res.summary.lossLatchTriggeredDays, 1);
    assert.equal(res.summary.studioBridgedCandidatesCount, 2);
    assert.equal(res.summary.studioBridgedReflectionsCount, 3);
    assert.equal(res.summary.studioEvidenceSymbolsCount, 2);
    assert.deepEqual(res.summary.recentEventCountsByType, {
      order_submitted: 2,
      loss_latched: 1,
    });
    assert.equal(res.summary.eventsTruncatedLimit, PAPER_FEEDBACK_EVENTS_LIMIT);

    // 읽기 전용 조회 후 사이드카 미생성 검증
    assert.equal(existsSync(`${populatedDbPath}-wal`), false);
    assert.equal(existsSync(`${populatedDbPath}-shm`), false);
    assert.equal(existsSync(`${populatedDbPath}-journal`), false);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
