import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { get as httpGet } from 'node:http';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { test } from 'node:test';
import { KisClient } from '../server/kis.ts';
import {
  CORPORATE_ACTION_RULE_VERSION,
  deriveDeterministicCorporateActionEventId,
} from '../shared/quant/corporate-actions.ts';
import {
  DEFAULT_BASELINE_GENOME_ID,
  ResearchStore,
  createResearchStoreForTesting,
  ensureMainQualifiedCreateSql,
  ensureTempCreateSql,
  tightenRegularSqliteFileMode,
  tokenizeSqliteSql,
} from '../server/research/research-store.ts';
import { ResearchHttpError } from '../server/research/types.ts';
import { Store } from '../server/store.ts';
import { stateSnapshotSchema } from '../shared/contracts.ts';
import { startTestServer } from './test-server.ts';

function fetchRawHttpBody(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: raw });
      });
    });
    req.on('error', reject);
  });
}

function createLegacyTypelessResearchDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE research_runs (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      request_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','running','paused','completed','cancelled','failed')),
      revision INTEGER NOT NULL DEFAULT 1,
      lease_owner TEXT,
      lease_expires_at TEXT,
      fencing_token INTEGER NOT NULL DEFAULT 0,
      dataset_id TEXT NOT NULL,
      dataset_kind TEXT NOT NULL,
      dataset_sha TEXT,
      seed TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('evolution','guardrail_induction','ablation')),
      budget_preset TEXT NOT NULL CHECK(budget_preset IN ('quick','standard','deep')),
      parent_genome_id TEXT,
      config_json TEXT NOT NULL,
      progress_json TEXT NOT NULL,
      checkpoint_json TEXT,
      summary_json TEXT,
      error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE research_genomes (
      genome_id PRIMARY KEY,
      parent_genome_id TEXT,
      lineage_id TEXT NOT NULL,
      stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
      family TEXT NOT NULL,
      unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
      genome_json TEXT NOT NULL,
      latest_metrics_json TEXT,
      ablation_json TEXT,
      guardrail_evidence_json TEXT,
      wfo_json TEXT,
      cpcv_json TEXT,
      stress_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX idx_research_genomes_lineage ON research_genomes(lineage_id, created_at ASC);
    CREATE INDEX idx_research_genomes_custom_stage ON research_genomes(stage, updated_at DESC);

    CREATE TABLE research_candidates (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES research_runs(id),
      genome_id TEXT NOT NULL REFERENCES research_genomes(genome_id),
      artifact_hash TEXT NOT NULL,
      eligible INTEGER NOT NULL CHECK(eligible IN (0, 1)),
      recommended_stage TEXT NOT NULL CHECK(recommended_stage IN ('research','arena','candidate','paper_probation')),
      primary_reason TEXT,
      reasons_json TEXT NOT NULL,
      compatible_contract_dto_json TEXT,
      evidence_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  return db;
}

test('1-1(a) [PRAGMA data_version 무효화]: 외부 DatabaseSync 커넥션·별도 Store 인스턴스·자식 프로세스가 workspace를 수정한 직후 첫 read()에서 즉시 최신 상태를 반환한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-ext-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const storeA = new Store(dbPath);
  const storeB = new Store(dbPath);
  const extDb = new DatabaseSync(dbPath);

  try {
    const initial = storeA.read();
    assert.equal(initial.risk.halted, false);

    // 1) 별도 DatabaseSync 커넥션 직접 UPDATE 직후 첫 read() 즉시 무효화 확인
    const extMutated = structuredClone(initial);
    extMutated.cash = 77_777_777;
    extMutated.risk.halted = true;
    extMutated.revision += 1;
    extDb.prepare('UPDATE workspace SET body = ? WHERE id = 1').run(JSON.stringify(extMutated));

    const afterExtConn = storeA.read();
    assert.equal(afterExtConn.cash, 77_777_777);
    assert.equal(afterExtConn.risk.halted, true);

    // 2) 별도 Store 인스턴스(storeB.update) 커밋 직후 storeA.read() 즉시 무효화 확인
    storeB.update((s) => {
      s.cash = 88_888_888;
      s.watchlist.push('000660');
    });
    const afterStoreB = storeA.read();
    assert.equal(afterStoreB.cash, 88_888_888);
    assert.ok(afterStoreB.watchlist.includes('000660'));

    // 3) 완전히 분리된 자식 OS 프로세스에서 SQLite workspace 수정 직후 storeA.read() 즉시 무효화 확인
    execFileSync(
      process.execPath,
      [
        '--no-warnings',
        '-e',
        `
        import('node:sqlite').then(({ DatabaseSync }) => {
          const db = new DatabaseSync(process.argv[1]);
          const row = db.prepare('SELECT body FROM workspace WHERE id = 1').get();
          const state = JSON.parse(String(row.body));
          state.cash = 99_123_456;
          state.revision += 1;
          db.prepare('UPDATE workspace SET body = ? WHERE id = 1').run(JSON.stringify(state));
          db.close();
        });
        `,
        dbPath,
      ],
      { encoding: 'utf8', timeout: 10_000 },
    );

    const afterChildProc = storeA.read();
    assert.equal(afterChildProc.cash, 99_123_456);
  } finally {
    extDb.close();
    storeB.close();
    storeA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1-1(b) [트랜잭션 격리·ROLLBACK 미오염·로컬 5경로 세대 갱신]: 트랜잭션 내부 read()는 캐시를 우회하며 ROLLBACK/예외 시 캐시가 오염되지 않고 로컬 커밋 경로는 즉시 반영된다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-tx-'));
  const dbPath = join(dir, 'workspace.sqlite');
  const store = new Store(dbPath);

  try {
    // 초기 캐시 워밍
    const base = store.read();
    const baseCash = base.cash;
    const baseRevision = base.revision;

    // 1) update() 도중 예외 발생(ROLLBACK) 시 캐시 미오염 확인
    assert.throws(
      () =>
        store.update((state) => {
          state.cash = 111;
          state.risk.halted = true;
          throw new Error('forced-update-rollback');
        }),
      /forced-update-rollback/,
    );
    const afterRollback = store.read();
    assert.equal(afterRollback.cash, baseCash);
    assert.equal(afterRollback.risk.halted, false);
    assert.equal(afterRollback.revision, baseRevision);

    // 2) 중첩 SAVEPOINT가 성공했더라도 최외곽 트랜잭션이 ROLLBACK되면 캐시·세대가 오염되지 않음 확인
    assert.throws(
      () =>
        store.runInImmediateTx(() => {
          store.update((state) => {
            state.cash = 222_333;
          });
          // 트랜잭션 내부(db.isTransaction === true) read()는 캐시를 우회해 미커밋 변경(222_333)을 읽어야 함
          assert.equal(store.read().cash, 222_333);
          throw new Error('outer-tx-abort');
        }),
      /outer-tx-abort/,
    );
    // 최외곽 ROLLBACK 후 외부 read()는 직전 커밋 상태(baseCash)를 정확히 반환해야 함
    assert.equal(store.read().cash, baseCash);
    assert.equal(store.read().revision, baseRevision);

    // 3) 트랜잭션 내부 직접 UPDATE 후 read() 캐시 우회 확인 + ROLLBACK 후 미오염 확인
    assert.throws(() => {
      store.runInImmediateTx(() => {
        const uncommitted = store.read();
        uncommitted.risk.halted = true;
        uncommitted.cash = 444_555;
        (store as unknown as { db: DatabaseSync }).db
          .prepare('UPDATE workspace SET body = ? WHERE id = 1')
          .run(JSON.stringify(uncommitted));

        // 동일 트랜잭션 내부 read()는 캐시 우회로 미커밋 값을 즉시 관측
        const seenInsideTx = store.read();
        assert.equal(seenInsideTx.risk.halted, true);
        assert.equal(seenInsideTx.cash, 444_555);
        throw new Error('direct-tx-rollback');
      });
    }, /direct-tx-rollback/);
    assert.equal(store.read().risk.halted, false);
    assert.equal(store.read().cash, baseCash);

    // 4) 로컬 workspace 쓰기 경로들의 COMMIT 직후 동일 커넥션 내 commitGeneration 갱신 확인
    // 4-1) recordPaperContradictionAtomic
    const recorded = store.recordPaperContradictionAtomic({
      requestId: '00000000-0000-4000-8000-000000000001',
      signature: 'sig-1',
      observedAt: '2026-12-05T01:00:00.000Z',
      accountFingerprint: 'acc-test',
      audit: {
        requestId: '00000000-0000-4000-8000-000000000001',
        actor: 'system',
        action: 'reconcile_contradiction',
        before: 'filled',
        after: 'filled',
      },
      mutateState: (s) => {
        s.cash = 55_000_000;
      },
    });
    assert.equal(recorded, true);
    assert.equal(store.read().cash, 55_000_000);

    // 4-2) saveAutopilotDailyCloseWithJournal (중간 스키마 오류 시 ROLLBACK 미오염 + 정상 COMMIT 시 세대 갱신 모두 검증)
    assert.throws(() =>
      store.saveAutopilotDailyCloseWithJournal({
        account: 'acc-test-123456',
        day: '2026-12-04',
        closeWithoutJournal: {
          day: '2026-12-04',
          completedAt: 'not-an-iso-datetime',
          completeness: 'complete',
          completenessNote: null,
          baselineEquity: 10_000_000,
          closingEquity: 10_050_000,
          closingCash: 9_000_000,
          pnlAmount: 50_000,
          pnlPct: 0.5,
          ordersCount: 2,
          filledBuyCount: 1,
          filledSellCount: 1,
          carriedPositions: [],
          syncTriggered: false,
          syncStatus: null,
        },
        journalCode: '005930',
        journalText: '롤백되어야 할 일지',
        createdAt: '2026-12-04T06:40:00.000Z',
      }),
    );
    assert.equal(
      store.read().journal.some((j) => j.text === '롤백되어야 할 일지'),
      false,
      'saveAutopilotDailyCloseWithJournal 도중 예외 발생 시 UPDATE workspace도 함께 ROLLBACK되고 캐시도 오염되지 않아야 한다',
    );

    const closeRes = store.saveAutopilotDailyCloseWithJournal({
      account: 'acc-test-123456',
      day: '2026-12-04',
      closeWithoutJournal: {
        day: '2026-12-04',
        completedAt: '2026-12-04T06:40:00.000Z',
        completeness: 'complete',
        completenessNote: null,
        baselineEquity: 10_000_000,
        closingEquity: 10_050_000,
        closingCash: 9_000_000,
        pnlAmount: 50_000,
        pnlPct: 0.5,
        ordersCount: 2,
        filledBuyCount: 1,
        filledSellCount: 1,
        carriedPositions: [],
        syncTriggered: false,
        syncStatus: null,
      },
      journalCode: '005930',
      journalText: '일일 마감 일지 자동 기록 검증',
      createdAt: '2026-12-04T06:40:00.000Z',
    });
    assert.equal(closeRes.inserted, true);
    assert.ok(store.read().journal.some((j) => j.text === '일일 마감 일지 자동 기록 검증'));

    // 4-3) flushPendingRotationWarnings 실제 쓰기 시 commitGeneration 갱신 확인
    store.read(); // 캐시 적재
    (store as unknown as { pendingRotationWarnings: string[] }).pendingRotationWarnings.push(
      'ROTATE_TEST_ERR',
    );
    const afterFlush = store.read();
    assert.ok(
      afterFlush.events.some(
        (ev) =>
          ev.title === '주문 원장 아카이브 회전 예외 격리' &&
          ev.detail.includes('ROTATE_TEST_ERR'),
      ),
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1-1(c) [참조 변이 오염 0건]: read() 및 events() 반환 객체를 깊게 인플레이스 변형해도 캐시 원본과 후속 호출에 영향이 없다', () => {
  const store = new Store(':memory:');
  try {
    store.update((s) => {
      s.journal.push({
        id: 'j-1',
        date: '2026-12-05',
        code: '005930',
        text: '원본 일지',
      });
    });

    const snap1 = store.read();
    const origCash = snap1.cash;
    const origFirstPrice = snap1.instruments[0].price;
    const origFirstBar = snap1.instruments[0].history[0];
    const origStrategyName = snap1.strategies[0].name;
    const origWatchlistLen = snap1.watchlist.length;
    const origJournalText = snap1.journal[0].text;

    // 호출자가 반환 객체를 최상위부터 중첩 배열·객체까지 파괴적으로 인플레이스 변형
    snap1.cash = -123_456;
    snap1.risk.halted = true;
    snap1.risk.dailyLoss = 0;
    snap1.watchlist.push('999999');
    snap1.instruments[0].price = 1;
    snap1.instruments[0].history[0] = -999;
    snap1.instruments[0].history.push(777_777);
    snap1.strategies[0].name = 'MUTATED_STRATEGY';
    snap1.journal[0].text = 'MUTATED_JOURNAL';
    snap1.events.push({
      id: 'mut-ev',
      time: '2026-12-05T00:00:00.000Z',
      level: 'error',
      title: 'MUTATED_EVENT',
      detail: '오염 시도',
      read: false,
    });

    const snap2 = store.read();
    assert.equal(snap2.cash, origCash);
    assert.equal(snap2.risk.halted, false);
    assert.equal(snap2.watchlist.length, origWatchlistLen);
    assert.equal(snap2.instruments[0].price, origFirstPrice);
    assert.equal(snap2.instruments[0].history[0], origFirstBar);
    assert.equal(snap2.strategies[0].name, origStrategyName);
    assert.equal(snap2.journal[0].text, origJournalText);
    assert.equal(
      snap2.events.some((e) => e.id === 'mut-ev'),
      false,
    );

    // events() 반환 슬라이스 인플레이스 변형 시에도 후속 events()/read() 무오염 검증
    const evList1 = store.events();
    assert.ok(evList1.length > 0);
    const origEvTitle = evList1[0].title;
    evList1[0].title = 'CORRUPTED_TITLE';
    evList1.length = 0;

    const evList2 = store.events();
    assert.ok(evList2.length > 0);
    assert.equal(evList2[0].title, origEvTitle);
  } finally {
    store.close();
  }
});

test('1-1(d) [JSON.parse 계측 증명]: 실제 GET /api/state 1회당 JSON.parse 호출이 최초 1회 이하(캐시 히트 시 0회)로 감소한다', async (t) => {
  const store = new Store(':memory:');
  const kis = new KisClient({ key: '', secret: '', account: '', product: '' });
  const { url: baseUrl, close } = await startTestServer(store, kis);

  try {
    // 1) Store.read() / Store.events() 직접 연속 호출 계측
    // 새 Store가 아니라 update 직후 캐시 미스 상태를 만든 뒤 측정
    store.update((s) => {
      s.cash = 42_000_000;
    });

    const parseSpy = t.mock.method(JSON, 'parse');
    parseSpy.mock.resetCalls();

    // 첫 read(): 캐시 미스 → JSON.parse 정확히 1회
    const r1 = store.read();
    assert.equal(r1.cash, 42_000_000);
    assert.equal(parseSpy.mock.callCount(), 1, '캐시 미스 시 첫 read()의 JSON.parse는 정확히 1회여야 한다');

    // 후속 read() 4회 + events() 4회(캐시 히트): JSON.parse 0회!
    parseSpy.mock.resetCalls();
    for (let i = 0; i < 4; i++) {
      assert.equal(store.read().cash, 42_000_000);
      assert.ok(Array.isArray(store.events()));
    }
    assert.equal(
      parseSpy.mock.callCount(),
      0,
      '캐시 히트 상태에서 연속 read()/events() 호출 시 JSON.parse는 0회여야 한다',
    );

    // 2) 실제 HTTP GET /api/state 엔드포인트 요청당 서버 측 JSON.parse 계측
    // 상태 갱신으로 캐시 무효화 후 1번째 GET /api/state (캐시 미스) 측정
    store.update((s) => {
      s.cash = 43_000_000;
    });

    parseSpy.mock.resetCalls();
    const firstHttp = await fetchRawHttpBody(`${baseUrl}/api/state`);
    const firstServerParseCount = parseSpy.mock.callCount();
    assert.equal(firstHttp.status, 200);
    assert.ok(
      firstServerParseCount <= 1,
      `최초 GET /api/state의 서버 JSON.parse 호출 횟수는 1회 이하여야 한다(실측=${firstServerParseCount})`,
    );
    assert.equal(firstServerParseCount, 1);

    // 2번째 연속 GET /api/state (캐시 히트): 서버 JSON.parse 0회!
    parseSpy.mock.resetCalls();
    const secondHttp = await fetchRawHttpBody(`${baseUrl}/api/state`);
    const secondServerParseCount = parseSpy.mock.callCount();
    assert.equal(secondHttp.status, 200);
    assert.equal(
      secondServerParseCount,
      0,
      `캐시 히트 시 GET /api/state의 서버 JSON.parse 호출 횟수는 0회여야 한다(실측=${secondServerParseCount})`,
    );

    // 스파이 복원 후 응답 스키마 유효성 검증
    parseSpy.mock.restore();
    const parsedSnap = stateSnapshotSchema.parse(JSON.parse(secondHttp.body));
    assert.equal(parsedSnap.cash, 43_000_000);
  } finally {
    await close();
    store.close();
  }
});

test('1-2(a) [무손실 마이그레이션 & 멱등성]: 구 타입리스 research_genomes DB에서 일반·숫자형 문자열(leading zero)·FK 자식을 무손실 TEXT PK로 마이그레이션하고 0o600 백업 생성 및 2차 재오픈 0-쓰기 no-op을 보장한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-ddl-'));
  const resPath = join(dir, 'research.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // 1) 구 스키마(genome_id PRIMARY KEY 타입리스) 생성 및 문자열·숫자형 문자열·FK 자식 삽입
    const legacyDb = createLegacyTypelessResearchDb(resPath);
    try {
      const preCols = legacyDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
        name: string;
        type: string;
        pk: number;
      }>;
      const prePk = preCols.find((c) => c.name === 'genome_id')!;
      assert.equal(prePk.type, '', '구 스키마의 genome_id 컬럼은 타입리스("")여야 한다');

      const nowIso = '2026-12-05T00:00:00.000Z';
      legacyDb
        .prepare(
          `INSERT INTO research_runs (
            id, idempotency_key, request_hash, state, revision, dataset_id, dataset_kind,
            seed, mode, budget_preset, config_json, progress_json, created_at, updated_at
          ) VALUES (?, NULL, 'hash-1', 'completed', 1, 'ds-1', 'synthetic_regime_benchmark', 'seed-1', 'evolution', 'quick', '{}', '{}', ?, ?)`,
        )
        .run('run-legacy-1', nowIso, nowIso);

      const insGenome = legacyDb.prepare(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, latest_metrics_json, ablation_json, guardrail_evidence_json,
          wfo_json, cpcv_json, stress_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'trend_following', 1, ?, '{"sharpe":1.2}', NULL, NULL, NULL, NULL, NULL, ?, ?)
      `);
      insGenome.run('gen-alpha-001', null, 'lin-alpha', 'research', '{"id":"gen-alpha-001"}', nowIso, nowIso);
      insGenome.run('000123', 'gen-alpha-001', 'lin-num-zero', 'candidate', '{"id":"000123"}', nowIso, nowIso);
      insGenome.run('999999', '000123', 'lin-num-nine', 'candidate', '{"id":"999999"}', nowIso, nowIso);

      const insCand = legacyDb.prepare(`
        INSERT INTO research_candidates (
          id, run_id, genome_id, artifact_hash, eligible, recommended_stage,
          primary_reason, reasons_json, compatible_contract_dto_json, evidence_json, created_at
        ) VALUES (?, 'run-legacy-1', ?, 'art-hash', 0, 'candidate', 'SYNTHETIC_NOT_PROMOTABLE', '["SYNTHETIC_NOT_PROMOTABLE"]', NULL, '{}', ?)
      `);
      insCand.run('cand-000123', '000123', nowIso);
      insCand.run('cand-999999', '999999', nowIso);
    } finally {
      legacyDb.close();
    }

    // 2) ResearchStore 오픈으로 자동 무손실 마이그레이션 실행
    const migratedStore = new ResearchStore({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    const backupPath = migratedStore.preMigrationBackupPath;
    try {
      assert.ok(backupPath, '파일 기반 DB 마이그레이션 시 pre-migration 백업 경로가 기록되어야 한다');
      assert.equal(backupPath, `${resPath}.pre-text-pk.bak`);
      assert.equal(existsSync(backupPath!), true);
      const bakStat = lstatSync(backupPath!);
      assert.equal(bakStat.isFile(), true);
      assert.equal(bakStat.isSymbolicLink(), false);
      assert.equal(bakStat.mode & 0o777, 0o600, 'pre-migration 백업 파일 권한은 정확히 0o600이어야 한다');

      // 백업 파일에는 마이그레이션 전 타입리스 원본 스키마와 3행이 그대로 보존되어 있어야 함
      const bakRoDb = new DatabaseSync(backupPath!, { readOnly: true });
      try {
        const bakCols = bakRoDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
          name: string;
          type: string;
        }>;
        assert.equal(bakCols.find((c) => c.name === 'genome_id')?.type, '');
        const bakIds = (
          bakRoDb
            .prepare('SELECT genome_id FROM research_genomes ORDER BY rowid ASC')
            .all() as Array<{ genome_id: string }>
        ).map((r) => r.genome_id);
        assert.deepEqual(bakIds, ['gen-alpha-001', '000123', '999999']);
      } finally {
        bakRoDb.close();
      }

      // 마이그레이션된 연결 내부 상태 검증
      const internalDb = (migratedStore as unknown as { db: DatabaseSync }).db;
      const postCols = internalDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
        name: string;
        type: string;
        pk: number;
      }>;
      const postPk = postCols.find((c) => c.name === 'genome_id')!;
      assert.equal(postPk.type, 'TEXT');
      assert.equal(postPk.pk, 1);

      const fkRow = internalDb.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
      assert.equal(fkRow.foreign_keys, 1, '마이그레이션 후 PRAGMA foreign_keys는 반드시 1로 복원되어야 한다');

      const fkCheckRows = internalDb.prepare('PRAGMA foreign_key_check').all();
      assert.deepEqual(fkCheckRows, [], 'PRAGMA foreign_key_check 결과는 0행이어야 한다');

      const migratedRows = internalDb
        .prepare(
          'SELECT genome_id, typeof(genome_id) AS id_type, parent_genome_id, lineage_id, stage FROM research_genomes ORDER BY rowid ASC',
        )
        .all() as Array<{
        genome_id: string;
        id_type: string;
        parent_genome_id: string | null;
        lineage_id: string;
        stage: string;
      }>;
      assert.equal(migratedRows.length, 3);
      assert.deepEqual(
        migratedRows.map((r) => ({ id: r.genome_id, type: r.id_type })),
        [
          { id: 'gen-alpha-001', type: 'text' },
          { id: '000123', type: 'text' },
          { id: '999999', type: 'text' },
        ],
      );

      // 기존 보조 인덱스(idx_research_genomes_lineage 및 커스텀 인덱스) 재생성 확인
      const indexNames = (
        internalDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'research_genomes' AND sql IS NOT NULL ORDER BY name ASC",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.deepEqual(indexNames, [
        'idx_research_genomes_custom_stage',
        'idx_research_genomes_lineage',
      ]);

      // FK 강제 동작 실증(존재하지 않는 genome_id로 후보 삽입 시 FOREIGN KEY constraint failed)
      assert.throws(
        () =>
          internalDb
            .prepare(
              `INSERT INTO research_candidates (
                id, run_id, genome_id, artifact_hash, eligible, recommended_stage,
                primary_reason, reasons_json, compatible_contract_dto_json, evidence_json, created_at
              ) VALUES ('cand-bad', 'run-legacy-1', 'nonexistent-genome', 'h', 0, 'research', NULL, '[]', NULL, '{}', '2026-12-05T00:00:00.000Z')`,
            )
            .run(),
        /FOREIGN KEY constraint failed/i,
      );
    } finally {
      migratedStore.close();
    }

    // 3) 2차 재오픈 멱등성 검증: 이미 TEXT PK이면 DROP/ALTER/CREATE TABLE 쓰기 0회 및 추가 백업 미생성
    const { SQLITE_OK, SQLITE_DENY, SQLITE_DROP_TABLE, SQLITE_ALTER_TABLE } = sqliteConstants;
    let dropTableAttempts = 0;
    let alterTableAttempts = 0;
    const reopenedStore = createResearchStoreForTesting(
      {
        researchDbPath: resPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase: (db) => {
          db.setAuthorizer((actionCode) => {
            if (actionCode === SQLITE_DROP_TABLE) {
              dropTableAttempts += 1;
              return SQLITE_DENY;
            }
            if (actionCode === SQLITE_ALTER_TABLE) {
              alterTableAttempts += 1;
              return SQLITE_DENY;
            }
            return SQLITE_OK;
          });
        },
      },
    );
    try {
      assert.equal(reopenedStore.preMigrationBackupPath, null, '2차 재오픈 시 백업을 재생성하지 않아야 한다');
      assert.equal(dropTableAttempts, 0);
      assert.equal(alterTableAttempts, 0);
      assert.equal(reopenedStore.getGenome('000123')?.genomeId, '000123');
      assert.equal(reopenedStore.getGenome('999999')?.genomeId, '999999');
      assert.equal(reopenedStore.getCandidate('cand-000123')?.genomeId, '000123');
    } finally {
      reopenedStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('1-2(b) [Fail-Closed 무손실 보존]: 비문자열(BLOB·INTEGER 혼재/충돌) 및 심볼릭 링크 백업 경로·FK 위반 시 마이그레이션이 즉시 중단·롤백되고 원본 테이블과 행이 완벽 보존된다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-failclosed-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // Case 1: BLOB genome_id 행 혼재 시 즉시 Fail-Closed 거부 및 원본 무변경 보존
    const blobDbPath = join(dir, 'research-blob.sqlite');
    const blobDb = createLegacyTypelessResearchDb(blobDbPath);
    try {
      const ins = blobDb.prepare(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES (?, NULL, 'lin-1', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
      `);
      ins.run('000123');
      ins.run(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    } finally {
      blobDb.close();
    }

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: blobDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_NON_TEXT_GENOME_ID',
    );
    assert.equal(
      existsSync(`${blobDbPath}.pre-text-pk.bak`),
      false,
      '1차 비문자열 사전 검사 차단 시 불필요한 백업 파일도 생성하지 않아야 한다',
    );

    const verifyBlobDb = new DatabaseSync(blobDbPath, { readOnly: true });
    try {
      const cols = verifyBlobDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
        name: string;
        type: string;
      }>;
      assert.equal(cols.find((c) => c.name === 'genome_id')?.type, '');
      const rows = verifyBlobDb
        .prepare('SELECT genome_id, typeof(genome_id) AS t FROM research_genomes ORDER BY rowid ASC')
        .all() as Array<{ genome_id: unknown; t: string }>;
      assert.equal(rows.length, 2);
      assert.equal(rows[0].genome_id, '000123');
      assert.equal(rows[0].t, 'text');
      assert.equal(rows[1].t, 'blob');
      assert.deepEqual(
        Array.from(rows[1].genome_id as Uint8Array),
        [0xde, 0xad, 0xbe, 0xef],
      );
    } finally {
      verifyBlobDb.close();
    }

    // Case 2: INTEGER 999999와 TEXT '999999' 동시 존재(중복 충돌 + 비문자열 혼재) 시 Fail-Closed 보존
    const intDupDbPath = join(dir, 'research-int-dup.sqlite');
    const intDupDb = createLegacyTypelessResearchDb(intDupDbPath);
    try {
      const ins = intDupDb.prepare(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES (?, NULL, 'lin-dup', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
      `);
      ins.run('999999');
      ins.run(999999n);
      ins.run(123.45);
    } finally {
      intDupDb.close();
    }

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: intDupDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_NON_TEXT_GENOME_ID',
    );

    const verifyIntDupDb = new DatabaseSync(intDupDbPath, { readOnly: true });
    try {
      const rows = (
        verifyIntDupDb
          .prepare('SELECT genome_id, typeof(genome_id) AS t FROM research_genomes ORDER BY rowid ASC')
          .all() as Array<{ genome_id: unknown; t: string }>
      ).map((r) => ({ genome_id: r.genome_id, t: r.t }));
      assert.deepEqual(rows, [
        { genome_id: '999999', t: 'text' },
        { genome_id: 999999, t: 'integer' },
        { genome_id: 123.45, t: 'real' },
      ]);
    } finally {
      verifyIntDupDb.close();
    }

    // Case 3: 고아 FK 자식(PRAGMA foreign_key_check 위반) 존재 시 트랜잭션 내 throw + ROLLBACK으로 원본 보존
    const fkBrokenDbPath = join(dir, 'research-fk-broken.sqlite');
    const fkBrokenDb = createLegacyTypelessResearchDb(fkBrokenDbPath);
    try {
      fkBrokenDb.exec('PRAGMA foreign_keys = OFF');
      fkBrokenDb.exec(`
        INSERT INTO research_runs (
          id, idempotency_key, request_hash, state, revision, dataset_id, dataset_kind,
          seed, mode, budget_preset, config_json, progress_json, created_at, updated_at
        ) VALUES ('run-1', NULL, 'h', 'completed', 1, 'ds-1', 'synthetic_regime_benchmark', 's', 'evolution', 'quick', '{}', '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000123', NULL, 'lin-ok', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
        INSERT INTO research_candidates (
          id, run_id, genome_id, artifact_hash, eligible, recommended_stage,
          primary_reason, reasons_json, compatible_contract_dto_json, evidence_json, created_at
        ) VALUES ('orphan-cand', 'run-1', 'missing-genome-id', 'h', 0, 'research', NULL, '[]', NULL, '{}', '2026-12-05T00:00:00.000Z');
        PRAGMA foreign_keys = ON;
      `);
    } finally {
      fkBrokenDb.close();
    }

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: fkBrokenDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_FK_VIOLATION',
    );

    const verifyFkRollbackDb = new DatabaseSync(fkBrokenDbPath, { readOnly: true });
    try {
      const cols = verifyFkRollbackDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
        name: string;
        type: string;
      }>;
      assert.equal(
        cols.find((c) => c.name === 'genome_id')?.type,
        '',
        'PRAGMA foreign_key_check 실패 시 ROLLBACK으로 원본 타입리스 테이블이 그대로 복원되어야 한다',
      );
      const genomeRows = (
        verifyFkRollbackDb
          .prepare('SELECT genome_id FROM research_genomes')
          .all() as Array<{ genome_id: string }>
      ).map((r) => ({ genome_id: r.genome_id }));
      assert.deepEqual(genomeRows, [{ genome_id: '000123' }]);
    } finally {
      verifyFkRollbackDb.close();
    }

    // Case 4: 백업 경로에 심볼릭 링크가 미리 심어져 있으면 즉시 거부하고 원본 DB 무변경
    const symDbPath = join(dir, 'research-sym.sqlite');
    const symDb = createLegacyTypelessResearchDb(symDbPath);
    try {
      symDb.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000777', NULL, 'lin-sym', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      `);
    } finally {
      symDb.close();
    }
    const victimFile = join(dir, 'victim.txt');
    writeFileSync(victimFile, 'DO_NOT_OVERWRITE', 'utf8');
    symlinkSync(victimFile, `${symDbPath}.pre-text-pk.bak`);

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: symDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_BACKUP_SYMLINK',
    );
    assert.equal(
      lstatSync(victimFile).size,
      'DO_NOT_OVERWRITE'.length,
      '심볼릭 링크 타깃 파일은 절대 덮어쓰여서는 안 된다',
    );

    // Case 5: 신규 생성 DB는 마이그레이션 없이 즉시 genome_id TEXT PRIMARY KEY로 생성되고 백업 파일이 없음
    const freshDbPath = join(dir, 'research-fresh.sqlite');
    const freshStore = new ResearchStore({
      researchDbPath: freshDbPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      assert.equal(freshStore.preMigrationBackupPath, null);
      assert.equal(existsSync(`${freshDbPath}.pre-text-pk.bak`), false);
      const freshInternalDb = (freshStore as unknown as { db: DatabaseSync }).db;
      const freshCols = freshInternalDb
        .prepare('PRAGMA table_info(research_genomes)')
        .all() as Array<{ name: string; type: string; pk: number }>;
      const freshPk = freshCols.find((c) => c.name === 'genome_id')!;
      assert.equal(freshPk.type, 'TEXT');
      assert.equal(freshPk.pk, 1);
    } finally {
      freshStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-B1(1) [쓰기 잠금 전 외부 컬럼·행 커밋 레이스 차단]: pre-check 직후 BEGIN IMMEDIATE 직전에 타 연결이 external_note 컬럼과 행을 커밋하면 잠금 후 재조회로 중단하고 원본·컬럼·행을 100% 보존한다(백업 0건)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-b1-race-'));
  const resPath = join(dir, 'research.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const seedDb = createLegacyTypelessResearchDb(resPath);
    try {
      seedDb.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000111', NULL, 'lin-1', 'research', 'trend_following', 1, '{"id":"000111"}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      `);
    } finally {
      seedDb.close();
    }

    const { SQLITE_OK, SQLITE_TRANSACTION } = sqliteConstants;
    let interceptedBeforeBegin = false;

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: resPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase: (db) => {
              db.setAuthorizer((actionCode, arg1) => {
                if (!interceptedBeforeBegin && actionCode === SQLITE_TRANSACTION && arg1 === 'BEGIN') {
                  interceptedBeforeBegin = true;
                  // A의 pre-check 완료 직후 ~ BEGIN IMMEDIATE 잠금 획득 직전에 외부 연결 B가 스키마+데이터 변경 커밋!
                  const connB = new DatabaseSync(resPath);
                  try {
                    connB.exec("ALTER TABLE research_genomes ADD COLUMN external_note TEXT");
                    connB.exec("UPDATE research_genomes SET external_note = 'committed' WHERE genome_id = '000111'");
                    connB.exec(`
                    INSERT INTO research_genomes (
                      genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
                      genome_json, created_at, updated_at, external_note
                    ) VALUES ('000222', '000111', 'lin-1', 'research', 'mean_reversion', 0, '{"id":"000222"}', '2026-12-05T00:01:00.000Z', '2026-12-05T00:01:00.000Z', 'committed-row-2');
                  `);
                  } finally {
                    connB.close();
                  }
                }
                return SQLITE_OK;
              });
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA',
    );
    assert.equal(interceptedBeforeBegin, true);

    const backupFiles = readdirSync(dir).filter((f) => f.includes('.bak') || f.includes('.stage-'));
    assert.deepEqual(backupFiles, [], '미지원 스키마 중단 시 잔류 백업·스테이징 파일이 0개여야 한다');

    const verifyDb = new DatabaseSync(resPath, { readOnly: true });
    try {
      const cols = verifyDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{ name: string }>;
      assert.ok(cols.some((c) => c.name === 'external_note'), '원본의 external_note 컬럼이 보존되어야 한다');
      const rows = (
        verifyDb
          .prepare('SELECT genome_id, external_note FROM research_genomes ORDER BY rowid ASC')
          .all() as Array<{ genome_id: string; external_note: string }>
      ).map((r) => ({ genome_id: r.genome_id, external_note: r.external_note }));
      assert.deepEqual(rows, [
        { genome_id: '000111', external_note: 'committed' },
        { genome_id: '000222', external_note: 'committed-row-2' },
      ]);
    } finally {
      verifyDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-B1(2) [동시 초기화 단일 재구축 보장]: 두 연결 인터리빙 및 두 OS 자식 프로세스 BEGIN 직전 배리어 동기화 시 양쪽 모두 성공하고 백업 1개·재구축 1회만 수행된다(WAL·DELETE 양쪽 검증)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-b1-mp-'));
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // 1) 동일 프로세스 내 두 연결 인터리빙(A의 BEGIN 직전에 B가 먼저 이관 완료)
    const interleaveDbPath = join(dir, 'research-interleave.sqlite');
    const interleaveWsPath = join(dir, 'ws-interleave.sqlite');
    const s1 = createLegacyTypelessResearchDb(interleaveDbPath);
    s1.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000123', NULL, 'lin-1', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
    `);
    s1.close();

    const { SQLITE_OK, SQLITE_TRANSACTION, SQLITE_DROP_TABLE } = sqliteConstants;
    let connADropCount = 0;
    let connBBuiltBackup: string | null = null;
    let hookedOnce = false;

    const storeA = createResearchStoreForTesting(
      {
        researchDbPath: interleaveDbPath,
        workspaceDbPath: interleaveWsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase: (db) => {
          db.setAuthorizer((actionCode, arg1) => {
            if (actionCode === SQLITE_DROP_TABLE && arg1 === 'research_genomes') {
              connADropCount += 1;
            }
            if (!hookedOnce && actionCode === SQLITE_TRANSACTION && arg1 === 'BEGIN') {
              hookedOnce = true;
              const storeB = new ResearchStore({
                researchDbPath: interleaveDbPath,
                workspaceDbPath: interleaveWsPath,
                seedsDir: emptySeedsDir,
              });
              connBBuiltBackup = storeB.preMigrationBackupPath;
              storeB.close();
            }
            return SQLITE_OK;
          });
        },
      },
    );
    try {
      assert.ok(connBBuiltBackup, '선행 연결 B가 1회 백업을 생성해야 한다');
      assert.equal(storeA.preMigrationBackupPath, null, '후행 연결 A는 백업을 중복 생성하지 않아야 한다');
      assert.equal(connADropCount, 0, '후행 연결 A는 테이블 DROP/재구축을 0회 수행해야 한다');
      const interleaveBaks = readdirSync(dir).filter(
        (f) => f.startsWith('research-interleave.sqlite') && f.includes('.bak'),
      );
      assert.equal(interleaveBaks.length, 1);
    } finally {
      storeA.close();
    }

    // 2) 두 OS 자식 프로세스를 BEGIN IMMEDIATE 직전 배리어 동기화 (WAL 모드 & DELETE 모드 각각 실증)
    const workerEntryPath = join(dir, 'mp-worker.ts');
    const storeModulePath = join(import.meta.dirname, '..', 'server', 'research', 'research-store.ts');
    writeFileSync(
      workerEntryPath,
      `
      import fs from 'node:fs';
      import { constants as sqliteConstants } from 'node:sqlite';
      import { createResearchStoreForTesting } from ${JSON.stringify(storeModulePath)};

      const [resPath, wsPath, seedsDir, readyFile, goFile] = process.argv.slice(2);
      let dropGenomesCount = 0;
      let synced = false;
      const store = createResearchStoreForTesting(
        {
          researchDbPath: resPath,
          workspaceDbPath: wsPath,
          seedsDir,
        },
        {
          configureDatabase: (db) => {
            db.setAuthorizer((code, arg1) => {
              if (code === sqliteConstants.SQLITE_DROP_TABLE && arg1 === 'research_genomes') {
                dropGenomesCount += 1;
              }
              if (!synced && code === sqliteConstants.SQLITE_TRANSACTION && arg1 === 'BEGIN') {
                synced = true;
                fs.writeFileSync(readyFile, '1');
                const sab = new Int32Array(new SharedArrayBuffer(4));
                const deadline = Date.now() + 4000;
                while (!fs.existsSync(goFile) && Date.now() < deadline) {
                  Atomics.wait(sab, 0, 0, 5);
                }
              }
              return sqliteConstants.SQLITE_OK;
            });
          },
        },
      );
      const out = {
        dropGenomesCount,
        backupCreated: store.preMigrationBackupPath !== null,
        genomeFound: store.getGenome('000987')?.genomeId === '000987',
      };
      store.close();
      process.stdout.write(JSON.stringify(out) + '\\n');
      `,
      'utf8',
    );

    for (const journalMode of ['WAL', 'DELETE'] as const) {
      const mpDbPath = join(dir, `research-mp-${journalMode}.sqlite`);
      const mpWsPath = join(dir, `ws-mp-${journalMode}.sqlite`);
      const setupDb = createLegacyTypelessResearchDb(mpDbPath);
      setupDb.exec(`PRAGMA journal_mode = ${journalMode};`);
      setupDb.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000987', NULL, 'lin-mp', 'research', 'trend_following', 1, '{"id":"000987"}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      `);
      setupDb.close();

      const r1 = join(dir, `ready1-${journalMode}`);
      const r2 = join(dir, `ready2-${journalMode}`);
      const go = join(dir, `go-${journalMode}`);

      const runChild = (readyPath: string) =>
        new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--no-warnings', '--import', 'tsx', workerEntryPath, mpDbPath, mpWsPath, emptySeedsDir, readyPath, go],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (c) => { stdout += c; });
          child.stderr.on('data', (c) => { stderr += c; });
          child.on('error', reject);
          child.on('exit', (code) => resolve({ code, stdout, stderr }));
        });

      const p1 = runChild(r1);
      const p2 = runChild(r2);
      const waitDeadline = Date.now() + 8_000;
      while ((!existsSync(r1) || !existsSync(r2)) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(existsSync(r1) && existsSync(r2), true, `${journalMode}: 두 자식 프로세스 모두 BEGIN 직전 배리어에 도달해야 한다`);
      writeFileSync(go, 'go', 'utf8');

      const [res1, res2] = await Promise.all([p1, p2]);
      assert.equal(res1.code, 0, `${journalMode} child1 실패: ${res1.stderr}`);
      assert.equal(res2.code, 0, `${journalMode} child2 실패: ${res2.stderr}`);

      const parsed1 = JSON.parse(res1.stdout.trim()) as {
        dropGenomesCount: number;
        backupCreated: boolean;
        genomeFound: boolean;
      };
      const parsed2 = JSON.parse(res2.stdout.trim()) as {
        dropGenomesCount: number;
        backupCreated: boolean;
        genomeFound: boolean;
      };
      assert.equal(parsed1.genomeFound, true);
      assert.equal(parsed2.genomeFound, true);
      assert.equal(
        parsed1.dropGenomesCount + parsed2.dropGenomesCount,
        1,
        `${journalMode}: 두 프로세스 합산 테이블 재구축(DROP)은 정확히 1회여야 한다`,
      );
      assert.equal(
        Number(parsed1.backupCreated) + Number(parsed2.backupCreated),
        1,
        `${journalMode}: 두 프로세스 합산 백업 생성은 정확히 1회여야 한다`,
      );

      const modeBaks = readdirSync(dir).filter(
        (f) => f.startsWith(`research-mp-${journalMode}.sqlite`) && f.includes('.bak'),
      );
      assert.equal(modeBaks.length, 1, `${journalMode}: 디스크 백업 파일은 정확히 1개여야 한다`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-M1 [NOT NULL 기본키 · 빈/공백 ID 차단 · 약한 TEXT PK 자동 강화]: 신규·이관 DB 모두 NULL 및 빈/공백 ID 삽입을 거부하고 구 DB의 빈 ID는 Fail-Closed 중단하며 notnull=0 약한 TEXT PK DB도 자동 강화 이관한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-m1-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  const assertStrictPkEnforced = (db: DatabaseSync) => {
    const cols = db.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }>;
    const pk = cols.find((c) => c.name === 'genome_id')!;
    assert.equal(pk.pk, 1);
    assert.equal(pk.type, 'TEXT');
    assert.equal(pk.notnull, 1, 'genome_id는 반드시 NOT NULL(notnull=1)이어야 한다');

    const ins = db.prepare(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES (?, NULL, 'lin-check', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
    `);
    assert.throws(() => ins.run(null), /NOT NULL constraint failed/i);
    assert.throws(() => ins.run(''), /CHECK constraint failed/i);
    assert.throws(() => ins.run('   '), /CHECK constraint failed/i);
    assert.throws(() => ins.run('\t\n\r'), /CHECK constraint failed/i);
  };

  try {
    // 1) 신규 DB 검증
    const freshPath = join(dir, 'fresh.sqlite');
    const freshStore = new ResearchStore({
      researchDbPath: freshPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      assertStrictPkEnforced((freshStore as unknown as { db: DatabaseSync }).db);
    } finally {
      freshStore.close();
    }

    // 2) 구 타입리스 DB 이관 후 제약 검증
    const migPath = join(dir, 'migrated.sqlite');
    const migSeed = createLegacyTypelessResearchDb(migPath);
    migSeed.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000123', NULL, 'lin-1', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
    `);
    migSeed.close();

    const migStore = new ResearchStore({
      researchDbPath: migPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      assertStrictPkEnforced((migStore as unknown as { db: DatabaseSync }).db);
    } finally {
      migStore.close();
    }

    // 3) 구 DB에 빈 문자열('') 또는 공백('   ') genome_id가 있는 경우 원본 변경 전 Fail-Closed 거부(백업 0건)
    for (const [idx, badId] of ['', '   ', '\t\n'].entries()) {
      const emptyIdPath = join(dir, `bad-empty-${idx}.sqlite`);
      const badDb = createLegacyTypelessResearchDb(emptyIdPath);
      badDb
        .prepare(
          `INSERT INTO research_genomes (
            genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
            genome_json, created_at, updated_at
          ) VALUES (?, NULL, 'lin-bad', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`,
        )
        .run(badId);
      badDb.close();

      assert.throws(
        () =>
          new ResearchStore({
            researchDbPath: emptyIdPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          }),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_EMPTY_GENOME_ID',
      );
      assert.equal(existsSync(`${emptyIdPath}.pre-text-pk.bak`), false);
    }

    // 4) 이미 genome_id TEXT PRIMARY KEY이지만 notnull=0(및 CHECK 누락)인 약한 스키마 DB도 놓치지 않고 강화 이관
    const weakTextPath = join(dir, 'weak-text.sqlite');
    const weakDb = new DatabaseSync(weakTextPath);
    weakDb.exec(`
      CREATE TABLE research_genomes (
        genome_id TEXT PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('weak-id-1', NULL, 'lin-weak', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
    `);
    weakDb.close();

    const upgradedWeakStore = new ResearchStore({
      researchDbPath: weakTextPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      assert.ok(upgradedWeakStore.preMigrationBackupPath, '약한 TEXT PK 스키마 강화 시에도 백업이 생성되어야 한다');
      assertStrictPkEnforced((upgradedWeakStore as unknown as { db: DatabaseSync }).db);
      assert.equal(upgradedWeakStore.getGenome('weak-id-1')?.genomeId, 'weak-id-1');
    } finally {
      upgradedWeakStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-M2 [커스텀 인라인 제약·COLLATE·UNIQUE·DEFAULT·CHECK 보존 Fail-Closed]: 비공식 인라인 제약이나 자동 인덱스가 있는 research_genomes는 백업·변경 전 UNSUPPORTED_SCHEMA로 중단하고 원본 제약을 100% 보존한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-m2-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const customDbPath = join(dir, 'custom-constraints.sqlite');
    const customDb = new DatabaseSync(customDbPath);
    customDb.exec(`
      CREATE TABLE research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL DEFAULT 'sam' COLLATE NOCASE UNIQUE CHECK(length(family) <= 10),
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO research_genomes (
        genome_id, lineage_id, stage, unconstrained, genome_json, created_at, updated_at
      ) VALUES ('g-1', 'lin-1', 'research', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
    `);
    customDb.close();

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: customDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA' &&
        err.message.includes('UNSUPPORTED_SCHEMA'),
    );

    const baks = readdirSync(dir).filter((f) => f.includes('.bak') || f.includes('.stage-'));
    assert.deepEqual(baks, [], 'UNSUPPORTED_SCHEMA 중단 시 잔류 백업이 0개여야 한다');

    // 원본의 DEFAULT 'sam', COLLATE NOCASE UNIQUE, CHECK(length(family) <= 10) 제약이 모두 그대로 살아있는지 실증
    const checkDb = new DatabaseSync(customDbPath);
    try {
      const row = checkDb
        .prepare("SELECT family FROM research_genomes WHERE genome_id = 'g-1'")
        .get() as { family: string };
      assert.equal(row.family, 'sam');

      // COLLATE NOCASE + UNIQUE: 'SAM' 삽입 시 거부되어야 함
      assert.throws(
        () =>
          checkDb.exec(`
            INSERT INTO research_genomes (
              genome_id, lineage_id, stage, family, unconstrained, genome_json, created_at, updated_at
            ) VALUES ('g-2', 'lin-2', 'research', 'SAM', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
          `),
        /UNIQUE constraint failed/i,
      );

      // 길이 CHECK(<= 10): 11자 UPDATE 시 거부되어야 함
      assert.throws(
        () => checkDb.exec("UPDATE research_genomes SET family = 'elevenchars' WHERE genome_id = 'g-1'"),
        /CHECK constraint failed/i,
      );
    } finally {
      checkDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-M3 [종속 뷰 · 중첩 뷰 · 타 테이블/뷰 트리거 보존 및 조회 검증]: research_genomes 참조 뷰·중첩 뷰·타 테이블 트리거·INSTEAD OF 트리거를 모두 무손실 복원하고 검증한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-m3-'));
  const resPath = join(dir, 'research-views.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const legacyDb = createLegacyTypelessResearchDb(resPath);
    const viewVgSql = 'CREATE VIEW vg AS SELECT genome_id, family, stage FROM research_genomes';
    const viewVg2Sql =
      'CREATE VIEW "vg_nested ""quoted""" AS SELECT genome_id, family FROM vg WHERE stage = \'research\'';
    const viewLiteralSql = "CREATE VIEW v_literal_only AS SELECT 'research_genomes' AS table_label";
    const extTrgSql = `CREATE TRIGGER trg_runs_audit_genomes AFTER INSERT ON research_runs
      BEGIN
        INSERT INTO ext_audit_log (note)
        SELECT 'run:' || NEW.id || ':genomes:' || COUNT(*) FROM vg;
      END`;
    const insteadTrgSql = `CREATE TRIGGER trg_vg_instead INSTEAD OF INSERT ON vg
      BEGIN
        INSERT INTO ext_audit_log (note) VALUES ('instead:' || NEW.genome_id);
      END`;

    try {
      legacyDb.exec(`
        CREATE TABLE ext_audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT NOT NULL);
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000123', NULL, 'lin-view', 'research', 'trend_following', 1, '{"id":"000123"}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
        ${viewVgSql};
        ${viewVg2Sql};
        ${viewLiteralSql};
        ${extTrgSql};
        ${insteadTrgSql};
      `);
    } finally {
      legacyDb.close();
    }

    const store = new ResearchStore({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const vgRows = (
        db.prepare('SELECT genome_id, family FROM vg').all() as Array<{
          genome_id: string;
          family: string;
        }>
      ).map((r) => ({ genome_id: r.genome_id, family: r.family }));
      assert.deepEqual(vgRows, [{ genome_id: '000123', family: 'trend_following' }]);

      const nestedRows = (
        db.prepare('SELECT genome_id, family FROM "vg_nested ""quoted"""').all() as Array<{
          genome_id: string;
          family: string;
        }>
      ).map((r) => ({ genome_id: r.genome_id, family: r.family }));
      assert.deepEqual(nestedRows, [{ genome_id: '000123', family: 'trend_following' }]);

      const litRows = (
        db.prepare('SELECT table_label FROM v_literal_only').all() as Array<{ table_label: string }>
      ).map((r) => r.table_label);
      assert.deepEqual(litRows, ['research_genomes']);

      // 뷰 및 트리거 원본 SQL 보존 확인
      const masterObjects = new Map(
        (
          db
            .prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('view', 'trigger') AND sql IS NOT NULL")
            .all() as Array<{ name: string; sql: string }>
        ).map((r) => [r.name, r.sql]),
      );
      assert.equal(masterObjects.get('vg'), viewVgSql);
      assert.equal(masterObjects.get('vg_nested "quoted"'), viewVg2Sql);
      assert.equal(masterObjects.get('v_literal_only'), viewLiteralSql);
      assert.equal(masterObjects.get('trg_runs_audit_genomes'), extTrgSql);
      assert.equal(masterObjects.get('trg_vg_instead'), insteadTrgSql);

      // 복원된 타 테이블 트리거 & INSTEAD OF 뷰 트리거 실제 발화 검증
      db.exec(`
        INSERT INTO research_runs (
          id, idempotency_key, request_hash, state, revision, dataset_id, dataset_kind,
          seed, mode, budget_preset, config_json, progress_json, created_at, updated_at
        ) VALUES ('run-v1', NULL, 'h', 'completed', 1, 'ds-1', 'synthetic_regime_benchmark', 's', 'evolution', 'quick', '{}', '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
        INSERT INTO vg (genome_id, family, stage) VALUES ('000999', 'mean_reversion', 'research');
      `);
      const notes = (
        db.prepare('SELECT note FROM ext_audit_log ORDER BY id ASC').all() as Array<{ note: string }>
      ).map((r) => r.note);
      assert.deepEqual(notes, ['run:run-v1:genomes:1', 'instead:000999']);
    } finally {
      store.close();
    }

    // 순환 참조 뷰(vc1 <-> vc2)가 존재하는 비정상 구 DB는 백업·원본 변경 전 SCHEMA_MIGRATION_DEPENDENCY_CYCLE로 중단
    const cycleDbPath = join(dir, 'research-cycle.sqlite');
    const cycleDb = createLegacyTypelessResearchDb(cycleDbPath);
    cycleDb.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000123', NULL, 'lin-cyc', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      CREATE VIEW vc1 AS SELECT genome_id FROM research_genomes UNION ALL SELECT genome_id FROM vc2;
      CREATE VIEW vc2 AS SELECT genome_id FROM vc1;
    `);
    cycleDb.close();

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: cycleDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_DEPENDENCY_CYCLE',
    );
    assert.equal(existsSync(`${cycleDbPath}.pre-text-pk.bak`), false);

    // 종속 뷰가 깨진 참조(missing_table)를 포함해 복원 후 SELECT ... LIMIT 0 검증에 실패하면 전체 ROLLBACK 및 잔류 백업 회수
    const brokenViewDbPath = join(dir, 'research-broken-view.sqlite');
    const brokenViewDb = createLegacyTypelessResearchDb(brokenViewDbPath);
    brokenViewDb.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000123', NULL, 'lin-bv', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      CREATE VIEW v_broken AS SELECT g.genome_id FROM research_genomes g JOIN ghost_missing_tbl m ON m.id = g.genome_id;
    `);
    brokenViewDb.close();

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: brokenViewDbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      /no such table: (?:main\.)?ghost_missing_tbl/i,
    );
    assert.equal(existsSync(`${brokenViewDbPath}.pre-text-pk.bak`), false);
    const verifyBrokenRollback = new DatabaseSync(brokenViewDbPath, { readOnly: true });
    try {
      const cols = verifyBrokenRollback
        .prepare('PRAGMA table_info(research_genomes)')
        .all() as Array<{ name: string; type: string }>;
      assert.equal(cols.find((c) => c.name === 'genome_id')?.type, '');
      const vRow = verifyBrokenRollback
        .prepare("SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'v_broken'")
        .get() as { name: string } | undefined;
      assert.equal(vRow?.name, 'v_broken');
    } finally {
      verifyBrokenRollback.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-M4 [DatabaseSync.serialize 무의존 Node 24.0+ 백업]: serialize 부재 환경에서도 WAL(미체크포인트 포함) 및 DELETE 저널 모드 모두 0600 무결성 백업과 무손실 이관에 성공한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-m4-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  const proto = DatabaseSync.prototype as unknown as Record<string, unknown>;
  const origDescriptor = Object.getOwnPropertyDescriptor(proto, 'serialize');
  Object.defineProperty(proto, 'serialize', {
    value: undefined,
    writable: true,
    configurable: true,
  });

  try {
    assert.equal(typeof (DatabaseSync.prototype as { serialize?: unknown }).serialize, 'undefined');

    for (const mode of ['WAL', 'DELETE'] as const) {
      const dbPath = join(dir, `research-${mode}.sqlite`);
      const holderOrSetup = createLegacyTypelessResearchDb(dbPath);
      holderOrSetup.exec(`PRAGMA journal_mode = ${mode};`);
      if (mode === 'WAL') {
        holderOrSetup.exec('PRAGMA wal_autocheckpoint = 0;');
      }
      holderOrSetup.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES
          ('000123', NULL, 'lin-m4', 'research', 'trend_following', 1, '{"id":"000123"}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'),
          ('999999', '000123', 'lin-m4', 'candidate', 'mean_reversion', 0, '{"id":"999999"}', '2026-12-05T00:01:00.000Z', '2026-12-05T00:01:00.000Z');
      `);
      // WAL 모드에서는 별도 읽기 연결을 열어 두어 미체크포인트 WAL 프레임을 강제 유지한 채 테스트
      if (mode === 'DELETE') {
        holderOrSetup.close();
      }

      let migratedStore: ResearchStore | null = null;
      try {
        migratedStore = new ResearchStore({
          researchDbPath: dbPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        });
        const bakPath = migratedStore.preMigrationBackupPath;
        assert.ok(bakPath, `${mode}: 백업 파일이 생성되어야 한다`);
        const bakStat = lstatSync(bakPath!);
        assert.equal(bakStat.mode & 0o777, 0o600, `${mode}: 백업 권한은 0o600이어야 한다`);

        const bakDb = new DatabaseSync(bakPath!, { readOnly: true });
        try {
          const integ = bakDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
          assert.equal(integ.integrity_check, 'ok');
          const bakCols = bakDb.prepare('PRAGMA table_info(research_genomes)').all() as Array<{
            name: string;
            type: string;
          }>;
          assert.equal(bakCols.find((c) => c.name === 'genome_id')?.type, '');
          const bakIds = (
            bakDb
              .prepare('SELECT genome_id FROM research_genomes ORDER BY rowid ASC')
              .all() as Array<{ genome_id: string }>
          ).map((r) => r.genome_id);
          assert.deepEqual(bakIds, ['000123', '999999']);
        } finally {
          bakDb.close();
        }

        assert.equal(migratedStore.getGenome('000123')?.genomeId, '000123');
        assert.equal(migratedStore.getGenome('999999')?.genomeId, '999999');
      } finally {
        migratedStore?.close();
        if (mode === 'WAL') {
          holderOrSetup.close();
        }
      }
    }
  } finally {
    if (origDescriptor) {
      Object.defineProperty(proto, 'serialize', origDescriptor);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R2-m1 [0400 읽기 전용 파일 및 query_only 연결 실패 시 잔류 백업 0개]: SQLITE_READONLY로 중단될 때 디렉터리에 백업·임시 파일이 단 1개도 남지 않는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r2-m1-ro-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // 1) 0400 읽기 전용 파일 (WAL 모드 & DELETE 모드 각각 검증)
    for (const mode of ['WAL', 'DELETE'] as const) {
      const roFileDbPath = join(dir, `ro-file-${mode}.sqlite`);
      const setup = createLegacyTypelessResearchDb(roFileDbPath);
      setup.exec(`PRAGMA journal_mode = ${mode};`);
      setup.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000123', NULL, 'lin-ro', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      `);
      setup.close();

      chmodSync(roFileDbPath, 0o400);
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          assert.throws(
            () =>
              new ResearchStore({
                researchDbPath: roFileDbPath,
                workspaceDbPath: wsPath,
                seedsDir: emptySeedsDir,
              }),
            (err: unknown) =>
              typeof err === 'object' &&
              err !== null &&
              'errcode' in err &&
              ((err as { errcode: number }).errcode & 0xff) === 8,
          );
        }

        const leftover = readdirSync(dir).filter(
          (f) => f.startsWith(`ro-file-${mode}.sqlite`) && (f.includes('.bak') || f.includes('.stage-')),
        );
        assert.deepEqual(leftover, [], `${mode} 0400 실패 후 잔류 백업·스테이징 파일은 0개여야 한다`);
      } finally {
        chmodSync(roFileDbPath, 0o600);
      }
    }

    // 2) PRAGMA query_only = ON 연결 실패 검증
    const queryOnlyDbPath = join(dir, 'query-only.sqlite');
    const qSetup = createLegacyTypelessResearchDb(queryOnlyDbPath);
    qSetup.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000123', NULL, 'lin-qo', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
    `);
    qSetup.close();

    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(
        () =>
          createResearchStoreForTesting(
            {
              researchDbPath: queryOnlyDbPath,
              workspaceDbPath: wsPath,
              seedsDir: emptySeedsDir,
            },
            {
              configureDatabase: (db) => {
                db.exec('PRAGMA query_only = ON');
              },
            },
          ),
        (err: unknown) =>
          typeof err === 'object' &&
          err !== null &&
          'errcode' in err &&
          ((err as { errcode: number }).errcode & 0xff) === 8,
      );
    }

    const qoLeftover = readdirSync(dir).filter(
      (f) => f.startsWith('query-only.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
    );
    assert.deepEqual(qoLeftover, [], 'query_only=ON 실패 후 잔류 백업·스테이징 파일은 0개여야 한다');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-1 [rowid 명시 보존]: 삭제 후 간격 있는 rowid(2->x, 3->y) 및 외부 메모 테이블 rowid 조인 뷰 결과가 이관 전후 100% 일치한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r3-1-rowid-'));
  const resPath = join(dir, 'research-rowid.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const seedDb = createLegacyTypelessResearchDb(resPath);
    try {
      seedDb.exec(`
        CREATE TABLE genome_rowid_notes (
          target_rowid INTEGER NOT NULL,
          memo TEXT NOT NULL
        );
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES
          ('retired', NULL, 'lin-r', 'research', 'old_fam', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'),
          ('x', NULL, 'lin-x', 'research', 'fam_x', 1, '{}', '2026-12-05T00:01:00.000Z', '2026-12-05T00:01:00.000Z'),
          ('y', NULL, 'lin-y', 'arena', 'fam_y', 0, '{}', '2026-12-05T00:02:00.000Z', '2026-12-05T00:02:00.000Z');
        DELETE FROM research_genomes WHERE genome_id = 'retired';
        INSERT INTO genome_rowid_notes VALUES (2, 'for x');
        CREATE VIEW v_rowid_memo AS
          SELECT n.memo, g.genome_id
          FROM genome_rowid_notes n
          JOIN research_genomes g ON g.rowid = n.target_rowid;
      `);

      const preJoined = (
        seedDb.prepare('SELECT memo, genome_id FROM v_rowid_memo').all() as Array<{
          memo: string;
          genome_id: string;
        }>
      ).map((r) => ({ memo: r.memo, genome_id: r.genome_id }));
      assert.deepEqual(preJoined, [{ memo: 'for x', genome_id: 'x' }]);
    } finally {
      seedDb.close();
    }

    const store = new ResearchStore({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const postRowIds = (
        db
          .prepare('SELECT rowid, genome_id FROM research_genomes ORDER BY rowid ASC')
          .all() as Array<{ rowid: number; genome_id: string }>
      ).map((r) => ({ rowid: Number(r.rowid), genome_id: r.genome_id }));
      assert.deepEqual(postRowIds, [
        { rowid: 2, genome_id: 'x' },
        { rowid: 3, genome_id: 'y' },
      ]);

      const postJoined = (
        db.prepare('SELECT memo, genome_id FROM v_rowid_memo').all() as Array<{
          memo: string;
          genome_id: string;
        }>
      ).map((r) => ({ memo: r.memo, genome_id: r.genome_id }));
      assert.deepEqual(postJoined, [{ memo: 'for x', genome_id: 'x' }]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-2 [컬럼명 동일 상호독립 뷰 · 싱글쿼트 테이블명 뷰 · rowid 순서 복원]: family/stage 동명 컬럼 뷰와 FROM \'research_genomes\' 뷰가 오판 없이 이관되고 깨진 뷰는 백업 0건·FK=1로 즉시 차단된다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r3-2-views-'));
  const resPath = join(dir, 'research-r3-views.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const vFamilySql = 'CREATE VIEW family AS SELECT stage FROM research_genomes';
    const vStageSql = 'CREATE VIEW stage AS SELECT family FROM research_genomes';
    const vQuotedTblSql = "CREATE VIEW vq AS SELECT genome_id FROM 'research_genomes'";
    const vEmojiOuterSql = 'CREATE VIEW "v_🧪_""outer""" AS SELECT * FROM vq';

    const legacyDb = createLegacyTypelessResearchDb(resPath);
    try {
      legacyDb.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('g', NULL, 'lin-g', 'research', 'f', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
        ${vFamilySql};
        ${vStageSql};
        ${vQuotedTblSql};
        ${vEmojiOuterSql};
      `);
    } finally {
      legacyDb.close();
    }

    const store = new ResearchStore({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const familyRows = (
        db.prepare('SELECT * FROM family').all() as Array<{ stage: string }>
      ).map((r) => r.stage);
      const stageRows = (
        db.prepare('SELECT * FROM stage').all() as Array<{ family: string }>
      ).map((r) => r.family);
      const vqRows = (
        db.prepare('SELECT * FROM vq').all() as Array<{ genome_id: string }>
      ).map((r) => r.genome_id);
      const emojiRows = (
        db.prepare('SELECT * FROM "v_🧪_""outer"""').all() as Array<{ genome_id: string }>
      ).map((r) => r.genome_id);

      assert.deepEqual(familyRows, ['research']);
      assert.deepEqual(stageRows, ['f']);
      assert.deepEqual(vqRows, ['g']);
      assert.deepEqual(emojiRows, ['g']);

      const restoredViews = (
        db
          .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'view' ORDER BY rowid ASC")
          .all() as Array<{ name: string; sql: string }>
      ).map((r) => ({ name: r.name, sql: r.sql }));
      assert.deepEqual(restoredViews, [
        { name: 'family', sql: vFamilySql },
        { name: 'stage', sql: vStageSql },
        { name: 'vq', sql: vQuotedTblSql },
        { name: 'v_🧪_"outer"', sql: vEmojiOuterSql },
      ]);
    } finally {
      store.close();
    }

    // 기존부터 깨진 컬럼 참조 뷰가 있는 구 DB: 백업 생성 전 즉시 중단(백업 0건, 원본·카탈로그 보존, finally에서 FK=1 복원)
    const badColViewPath = join(dir, 'bad-col-view.sqlite');
    const badColDb = createLegacyTypelessResearchDb(badColViewPath);
    badColDb.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('g1', NULL, 'lin-1', 'research', 'f1', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      CREATE VIEW v_missing_col AS SELECT nonexistent_column FROM research_genomes;
    `);
    badColDb.close();

    let fkRestoredBeforeClose: number | null = null;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: badColViewPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase: (db) => {
              const origClose = db.close.bind(db);
              db.close = () => {
                const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
                fkRestoredBeforeClose = row.foreign_keys;
                return origClose();
              };
            },
          },
        ),
      /no such column: nonexistent_column/i,
    );
    assert.equal(fkRestoredBeforeClose, 1, '뷰 사전 검증 실패 후 finally에서 PRAGMA foreign_keys=1이 복원되어야 한다');
    const badViewBaks = readdirSync(dir).filter(
      (f) => f.startsWith('bad-col-view.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
    );
    assert.deepEqual(badViewBaks, [], '깨진 뷰 사전 검증 차단 시 백업 파일은 0개여야 한다');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R3-3 [ASCII 대소문자 식별자 & 동등 약한 PK 선언 허용]: RESEARCH_GENOMES·FAMILY 대문자 식별자 및 TEXT NOT NULL PRIMARY KEY 등 동등 PK 선언을 무손실 강화 이관하고 비-ASCII 식별자 오폴딩을 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r3-3-ident-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  const supportedVariants: Array<{ label: string; createSql: string }> = [
    {
      label: 'uppercase-table-name',
      createSql: `
        CREATE TABLE RESEARCH_GENOMES (
          genome_id PRIMARY KEY,
          parent_genome_id TEXT,
          lineage_id TEXT NOT NULL,
          stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
          family TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          genome_json TEXT NOT NULL,
          latest_metrics_json TEXT,
          ablation_json TEXT,
          guardrail_evidence_json TEXT,
          wfo_json TEXT,
          cpcv_json TEXT,
          stress_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
    },
    {
      label: 'uppercase-column-names',
      createSql: `
        CREATE TABLE research_genomes (
          GENOME_ID PRIMARY KEY,
          parent_genome_id TEXT,
          lineage_id TEXT NOT NULL,
          STAGE TEXT NOT NULL CHECK(STAGE IN ('research','arena','candidate','paper_probation')),
          FAMILY TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          genome_json TEXT NOT NULL,
          latest_metrics_json TEXT,
          ablation_json TEXT,
          guardrail_evidence_json TEXT,
          wfo_json TEXT,
          cpcv_json TEXT,
          stress_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
    },
    {
      label: 'text-not-null-primary-key-order',
      createSql: `
        CREATE TABLE research_genomes (
          genome_id TEXT NOT NULL PRIMARY KEY,
          parent_genome_id TEXT,
          lineage_id TEXT NOT NULL,
          stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
          family TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          genome_json TEXT NOT NULL,
          latest_metrics_json TEXT,
          ablation_json TEXT,
          guardrail_evidence_json TEXT,
          wfo_json TEXT,
          cpcv_json TEXT,
          stress_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
    },
    {
      label: 'not-null-primary-key-typeless-order',
      createSql: `
        CREATE TABLE research_genomes (
          genome_id NOT NULL PRIMARY KEY,
          parent_genome_id TEXT,
          lineage_id TEXT NOT NULL,
          stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
          family TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          genome_json TEXT NOT NULL,
          latest_metrics_json TEXT,
          ablation_json TEXT,
          guardrail_evidence_json TEXT,
          wfo_json TEXT,
          cpcv_json TEXT,
          stress_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`,
    },
    {
      label: 'table-level-primary-key',
      createSql: `
        CREATE TABLE research_genomes (
          genome_id TEXT NOT NULL,
          parent_genome_id TEXT,
          lineage_id TEXT NOT NULL,
          stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
          family TEXT NOT NULL,
          unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
          genome_json TEXT NOT NULL,
          latest_metrics_json TEXT,
          ablation_json TEXT,
          guardrail_evidence_json TEXT,
          wfo_json TEXT,
          cpcv_json TEXT,
          stress_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (genome_id)
        )`,
    },
  ];

  try {
    for (const variant of supportedVariants) {
      const dbPath = join(dir, `var-${variant.label}.sqlite`);
      const vDb = new DatabaseSync(dbPath);
      vDb.exec(variant.createSql);
      vDb.exec(`
        INSERT INTO research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000777', NULL, 'lin-v', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');
      `);
      vDb.close();

      const store = new ResearchStore({
        researchDbPath: dbPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      });
      try {
        const fetched = store.getGenome('000777');
        assert.equal(fetched?.genomeId, '000777', `${variant.label} 행 보존 실패`);
        assert.equal(fetched?.stage, 'research', `${variant.label} stage 매핑 실패`);
        assert.equal(fetched?.family, 'trend_following', `${variant.label} family 매핑 실패`);
        const db = (store as unknown as { db: DatabaseSync }).db;
        const cols = db.prepare('PRAGMA main.table_info(research_genomes)').all() as Array<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>;
        const pk = cols.find((c) => c.name.toLowerCase() === 'genome_id')!;
        assert.ok(pk, `${variant.label}: genome_id 컬럼 존재`);
        assert.equal(pk.pk, 1, `${variant.label}: pk=1`);
        assert.equal(pk.type, 'TEXT', `${variant.label}: type='TEXT'`);
        assert.equal(pk.notnull, 1, `${variant.label}: notnull=1`);
        if (variant.label === 'uppercase-column-names') {
          assert.equal(pk.name, 'GENOME_ID', '대문자 PK 컬럼 철자 보존');
          assert.ok(cols.some((c) => c.name === 'STAGE'), '대문자 STAGE 컬럼 철자 보존');
          assert.ok(cols.some((c) => c.name === 'FAMILY'), '대문자 FAMILY 컬럼 철자 보존');
        }
        if (variant.label === 'uppercase-table-name') {
          const masterRow = db
            .prepare(
              "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name = 'research_genomes' COLLATE NOCASE",
            )
            .get() as { name: string };
          assert.equal(masterRow.name, 'RESEARCH_GENOMES', '대문자 테이블명 철자 보존');
        }

        const ins = db.prepare(`
          INSERT INTO research_genomes (
            genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
            genome_json, created_at, updated_at
          ) VALUES (?, NULL, 'lin-v', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
        `);
        assert.throws(() => ins.run(null), /NOT NULL constraint failed/i);
        assert.throws(() => ins.run(''), /CHECK constraint failed/i);
        assert.throws(() => ins.run(' '), /CHECK constraint failed/i);
      } finally {
        store.close();
      }

      // 2차 재오픈 시 추가 백업 파일 생성 없이 목표 스키마('target')로 멱등 기동 확인
      const bakFilesBeforeReopen = readdirSync(dir).filter((f) => f.startsWith(`var-${variant.label}.sqlite`) && f.endsWith('.bak'));
      assert.equal(bakFilesBeforeReopen.length, 1);
      const reopened = new ResearchStore({
        researchDbPath: dbPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      });
      try {
        assert.equal(reopened.preMigrationBackupPath, null, `${variant.label}: 2차 재오픈 시 재마이그레이션 없어야 함`);
        assert.equal(reopened.getGenome('000777')?.family, 'trend_following');
      } finally {
        reopened.close();
      }
      const bakFilesAfterReopen = readdirSync(dir).filter((f) => f.startsWith(`var-${variant.label}.sqlite`) && f.endsWith('.bak'));
      assert.equal(bakFilesAfterReopen.length, 1);
    }

    // 비-ASCII 유니코드 켈빈 기호(K = \u212a, JS toLowerCase()는 'k'이지만 SQLite ASCII 비교에서는 불일치)는 거부되어야 함
    const nonAsciiPath = join(dir, 'non-ascii-col.sqlite');
    const nonAsciiDb = new DatabaseSync(nonAsciiPath);
    nonAsciiDb.exec(`
      CREATE TABLE research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        "wfo_\u212ason" TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    nonAsciiDb.close();

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: nonAsciiPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_SCHEMA',
    );
    assert.equal(existsSync(`${nonAsciiPath}.pre-text-pk.bak`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R4-M1 [연결별 커스텀 UDF·콜레이션 사용 뷰 허용]: 미등록 확장 참조 영속 뷰가 있어도 기본 ResearchStore 이관이 성공·보존되며 구조 결함 뷰는 계속 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r4-m1-udf-'));
  const dbPath = join(dir, 'udf-view.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    let origReportingSql = '';
    let origGenomeUdfSql = '';
    let origGenomeCollSql = '';

    const setupDb = new DatabaseSync(dbPath);
    setupDb.function('viewer_label', (v: unknown) => `label ${String(v)}`);
    setupDb.exec(`
      CREATE TABLE independent (
        id INTEGER PRIMARY KEY,
        val INTEGER NOT NULL
      );
      INSERT INTO independent (id, val) VALUES (1, 3);

      CREATE TABLE research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-r4-m1', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');

      CREATE VIEW reporting AS SELECT viewer_label(val) AS label_out FROM independent;
      CREATE VIEW genome_udf_view AS SELECT genome_id, viewer_label(family) AS fam_label FROM research_genomes;
      CREATE VIEW genome_coll_view AS SELECT genome_id FROM research_genomes ORDER BY family COLLATE custom_coll_seq;
    `);
    const beforeRow = setupDb.prepare('SELECT label_out FROM reporting').get() as { label_out: string };
    assert.equal(beforeRow.label_out, 'label 3');
    origReportingSql = String(
      (setupDb.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'reporting'").get() as { sql: string }).sql,
    );
    origGenomeUdfSql = String(
      (setupDb.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'genome_udf_view'").get() as { sql: string }).sql,
    );
    origGenomeCollSql = String(
      (setupDb.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'genome_coll_view'").get() as { sql: string }).sql,
    );
    setupDb.close();

    // viewer_label을 등록하지 않은 기본 ResearchStore 생성자에서도 이관이 정상 완료되어야 함
    const store = new ResearchStore({
      researchDbPath: dbPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      assert.equal(store.getGenome('000593')?.genomeId, '000593');
      const db = (store as unknown as { db: DatabaseSync }).db;
      const pkCol = (
        db.prepare('PRAGMA main.table_info(research_genomes)').all() as Array<{
          name: string;
          type: string;
          notnull: number;
          pk: number;
        }>
      ).find((c) => c.name === 'genome_id')!;
      assert.equal(pkCol.type, 'TEXT');
      assert.equal(pkCol.notnull, 1);

      const postReportingSql = String(
        (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'reporting'").get() as { sql: string }).sql,
      );
      const postGenomeUdfSql = String(
        (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'genome_udf_view'").get() as { sql: string }).sql,
      );
      const postGenomeCollSql = String(
        (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'genome_coll_view'").get() as { sql: string }).sql,
      );
      assert.equal(postReportingSql, origReportingSql, 'reporting 뷰 원본 SQL 바이트 일치');
      assert.equal(postGenomeUdfSql, origGenomeUdfSql, 'genome_udf_view 원본 SQL 바이트 일치');
      assert.equal(postGenomeCollSql, origGenomeCollSql, 'genome_coll_view 원본 SQL 바이트 일치');
    } finally {
      store.close();
    }

    // UDF를 등록한 별도 연결에서 이관 전과 동일한 결과가 정상 조회되는지 확인
    const readerDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      readerDb.function('viewer_label', (v: unknown) => `label ${String(v)}`);
      const r1 = readerDb.prepare('SELECT label_out FROM reporting').get() as { label_out: string };
      assert.equal(r1.label_out, 'label 3');
      const r2 = readerDb.prepare("SELECT fam_label FROM genome_udf_view WHERE genome_id = '000593'").get() as {
        fam_label: string;
      };
      assert.equal(r2.fam_label, 'label trend_following');
    } finally {
      readerDb.close();
    }

    // 반면 미등록 함수와 함께 없는 테이블을 참조하는 구조 결함 뷰는 여전히 백업 0개로 즉시 차단
    const badPath = join(dir, 'udf-with-missing-table.sqlite');
    const badDb = new DatabaseSync(badPath);
    badDb.exec(`
      CREATE TABLE research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE VIEW bad_udf_tbl AS SELECT viewer_label(x) FROM missing_ghost_tbl;
    `);
    badDb.close();

    assert.throws(
      () =>
        new ResearchStore({
          researchDbPath: badPath,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        }),
      /no such table: (?:main\.)?missing_ghost_tbl/i,
    );
    const badBaks = readdirSync(dir).filter(
      (f) => f.startsWith('udf-with-missing-table.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
    );
    assert.deepEqual(badBaks, [], '구조 결함 뷰 차단 시 백업 잔류물 0개');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R4-M2 [구 테이블 컬럼 대소문자 철자 보존 & 뷰 출력 컬럼명 유지]: FAMILY 대문자 컬럼 및 참조 뷰의 반환 키 대문자가 보존되고 ResearchStore 조회도 정상 동작한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r4-m2-case-'));
  const dbPath = join(dir, 'family-case.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const legDb = new DatabaseSync(dbPath);
    legDb.exec(`
      CREATE TABLE research_genomes (
        GENOME_ID PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        STAGE TEXT NOT NULL CHECK(STAGE IN ('research','arena','candidate','paper_probation')),
        FAMILY TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO research_genomes (
        GENOME_ID, parent_genome_id, lineage_id, STAGE, FAMILY, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES (
        '000593', NULL, 'lin-case', 'research', 'single_rule', 1,
        '{"version":"1.0","family":"single_rule"}',
        '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'
      );
      INSERT INTO research_genomes (
        GENOME_ID, parent_genome_id, lineage_id, STAGE, FAMILY, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES (
        '000594', '000593', 'lin-case', 'arena', 'portfolio_allocation', 0,
        '{"version":"1.0","family":"portfolio_allocation"}',
        '2026-12-05T01:00:00.000Z', '2026-12-05T01:00:00.000Z'
      );
      CREATE VIEW family_report AS SELECT FAMILY FROM research_genomes ORDER BY GENOME_ID ASC;
    `);
    const preViewInfo = legDb.prepare('PRAGMA main.table_info("family_report")').all() as Array<{ name: string }>;
    assert.deepEqual(preViewInfo.map((c) => c.name), ['FAMILY']);
    const preRow = legDb.prepare('SELECT * FROM family_report LIMIT 1').get() as Record<string, unknown>;
    assert.deepEqual(Object.keys(preRow), ['FAMILY']);
    assert.equal(preRow.FAMILY, 'single_rule');
    legDb.close();

    const store = new ResearchStore({
      researchDbPath: dbPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;

      // 1) 뷰 반환 컬럼명('FAMILY') 대소문자 철자 100% 보존 확인
      const postViewInfo = db.prepare('PRAGMA main.table_info("family_report")').all() as Array<{ name: string }>;
      assert.deepEqual(postViewInfo.map((c) => c.name), ['FAMILY']);

      const postRows = db.prepare('SELECT * FROM family_report').all() as Array<Record<string, unknown>>;
      assert.equal(postRows.length, 2);
      assert.deepEqual(Object.keys(postRows[0]), ['FAMILY']);
      assert.equal(postRows[0].FAMILY, 'single_rule');
      assert.equal(postRows[0].family, undefined);
      assert.equal(postRows[1].FAMILY, 'portfolio_allocation');

      // 2) ResearchStore 내부 조회 메서드(getGenome / listGenomes / listChildGenomes) 대소문자 무관 정상 매핑 확인
      const g1 = store.getGenome('000593');
      assert.ok(g1);
      assert.equal(g1.genomeId, '000593');
      assert.equal(g1.parentGenomeId, null);
      assert.equal(g1.stage, 'research');
      assert.equal(g1.family, 'single_rule');
      assert.equal(g1.unconstrained, true);

      const children = store.listChildGenomes('000593');
      assert.equal(children.length, 1);
      assert.equal(children[0].genomeId, '000594');
      assert.equal(children[0].parentGenomeId, '000593');
      assert.equal(children[0].stage, 'arena');
      assert.equal(children[0].family, 'portfolio_allocation');
      assert.equal(children[0].unconstrained, false);

      const listed = store.listGenomes({ family: 'single_rule' });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].genomeId, '000593');
      assert.equal(listed[0].family, 'single_rule');
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R4-m1 [main 스키마 한정 명시 & 동명 TEMP 뷰/트리거 무충돌 보존]: 연결에 동명 TEMP VIEW·TEMP TRIGGER가 있어도 main과 TEMP 양쪽 모두 원본 SQL 그대로 보존된다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-2a-r4-min1-temp-'));
  const dbPath = join(dir, 'temp-collision.sqlite');
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const legDb = new DatabaseSync(dbPath);
    legDb.exec(`
      CREATE TABLE main_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        logged_id TEXT NOT NULL
      );
      CREATE TABLE research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-temp', 'research', 'trend_following', 1, '{}', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z');

      CREATE VIEW local_summary AS SELECT genome_id, family FROM research_genomes;
      CREATE TRIGGER changed AFTER INSERT ON research_genomes
      BEGIN
        INSERT INTO main_audit (logged_id) VALUES (NEW.genome_id);
      END;
    `);
    const origMainViewSql = String(
      (legDb.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'local_summary'").get() as { sql: string }).sql,
    );
    const origMainTrgSql = String(
      (legDb.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'trigger' AND name = 'changed'").get() as { sql: string }).sql,
    );
    legDb.close();

    let origTempViewSql = '';
    let origTempPeekSql = '';
    let origTempTrgSql = '';

    const store = createResearchStoreForTesting(
      {
        researchDbPath: dbPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase(db) {
          db.exec(`
          CREATE TEMP TABLE temp_notes (note TEXT NOT NULL);
          INSERT INTO temp_notes (note) VALUES ('temp-only-row');
          CREATE TEMP TABLE temp_audit (logged_id TEXT NOT NULL);

          CREATE TEMP VIEW local_summary AS SELECT note FROM temp_notes;
          CREATE TEMP VIEW temp_genome_peek AS SELECT genome_id FROM main.research_genomes;
          CREATE TEMP TRIGGER changed AFTER INSERT ON main.research_genomes
          BEGIN
            INSERT INTO temp_audit (logged_id) VALUES ('temp:' || NEW.genome_id);
          END;
        `);
          origTempViewSql = String(
            (db.prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'view' AND name = 'local_summary'").get() as { sql: string }).sql,
          );
          origTempPeekSql = String(
            (db.prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'view' AND name = 'temp_genome_peek'").get() as { sql: string }).sql,
          );
          origTempTrgSql = String(
            (db.prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'trigger' AND name = 'changed'").get() as { sql: string }).sql,
          );
        },
      },
    );

    try {
      const db = (store as unknown as { db: DatabaseSync }).db;

      // 1) main.sqlite_master와 sqlite_temp_master 양쪽 모두 원본 SQL이 바이트 단위로 유지되었는지 검증
      const postMainViewSql = String(
        (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'view' AND name = 'local_summary'").get() as { sql: string }).sql,
      );
      const postMainTrgSql = String(
        (db.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'trigger' AND name = 'changed'").get() as { sql: string }).sql,
      );
      const postTempViewSql = String(
        (db.prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'view' AND name = 'local_summary'").get() as { sql: string }).sql,
      );
      const postTempPeekSql = String(
        (db.prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'view' AND name = 'temp_genome_peek'").get() as { sql: string }).sql,
      );
      const postTempTrgSql = String(
        (db.prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'trigger' AND name = 'changed'").get() as { sql: string }).sql,
      );
      assert.equal(postMainViewSql, origMainViewSql, 'main.local_summary 원본 SQL 일치');
      assert.equal(postMainTrgSql, origMainTrgSql, 'main.changed 원본 SQL 일치');
      assert.equal(postTempViewSql, origTempViewSql, 'temp.local_summary 원본 SQL 일치');
      assert.equal(postTempPeekSql, origTempPeekSql, 'temp.temp_genome_peek 원본 SQL 일치');
      assert.equal(postTempTrgSql, origTempTrgSql, 'temp.changed 원본 SQL 일치');

      // 2) main 뷰와 temp 뷰 각각 독립 조회 정상 확인
      const mainSummary = (db.prepare('SELECT * FROM main.local_summary').all() as Array<{ genome_id: string; family: string }>).map(
        (r) => ({ ...r }),
      );
      assert.deepEqual(mainSummary, [{ genome_id: '000593', family: 'trend_following' }]);

      const tempSummary = (db.prepare('SELECT * FROM temp.local_summary').all() as Array<{ note: string }>).map(
        (r) => ({ ...r }),
      );
      assert.deepEqual(tempSummary, [{ note: 'temp-only-row' }]);

      const tempPeek = (db.prepare('SELECT * FROM temp.temp_genome_peek').all() as Array<{ genome_id: string }>).map(
        (r) => ({ ...r }),
      );
      assert.deepEqual(tempPeek, [{ genome_id: '000593' }]);

      // 3) 새 게놈 INSERT 시 main.changed 트리거와 temp.changed 트리거가 둘 다 정상 발화되는지 검증
      db.exec(`
        INSERT INTO main.research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('005380', NULL, 'lin-temp', 'research', 'mean_reversion', 0, '{}', '2026-12-05T02:00:00.000Z', '2026-12-05T02:00:00.000Z');
      `);
      const mainAuditRows = (
        db.prepare('SELECT logged_id FROM main_audit ORDER BY seq ASC').all() as Array<{ logged_id: string }>
      ).map((r) => ({ ...r }));
      assert.deepEqual(mainAuditRows, [{ logged_id: '005380' }]);

      const tempAuditRows = (db.prepare('SELECT logged_id FROM temp_audit').all() as Array<{ logged_id: string }>).map(
        (r) => ({ ...r }),
      );
      assert.deepEqual(tempAuditRows, [{ logged_id: 'temp:005380' }]);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#357 [TEMP 트리거 스키마 생략 재바인딩 방지]: main.signal 기준 스키마 생략 TEMP 트리거 등록 후 temp.signal 추가 시 Fail-Closed 차단하고, 단일 스키마·명시 스키마 TEMP 트리거는 정상 보존한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue357-temp-trigger-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  const seedLegacyWithSignal = (dbPath: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE signal (
        id INTEGER PRIMARY KEY,
        "on" TEXT NOT NULL DEFAULT 'ok',
        val TEXT NOT NULL
      );
      CREATE TABLE research_genomes (
        genome_id PRIMARY KEY,
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-357', 'research', 'trend_following', 1, '{}', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
    `);
    db.close();
  };

  try {
    // (1) 이슈 #357 핵심 재현: main.signal 기준 스키마 생략 TEMP 트리거 등록 후 동명 temp.signal을 뒤늦게 추가한 경우
    //     재생성 시 temp.signal로 오재바인딩될 위험이 있으므로 백업·DDL 변경 전 Fail-Closed(409) 중단해야 한다.
    const ambiguousPath = join(dir, 'ambiguous-signal.sqlite');
    seedLegacyWithSignal(ambiguousPath);

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: ambiguousPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_sig AFTER INSERT ON signal
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('main:' || NEW.val);
                END;
                CREATE TEMP TABLE signal (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );

    const ambBackups = readdirSync(dir).filter(
      (f) => f.startsWith('ambiguous-signal.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
    );
    assert.deepEqual(ambBackups, [], '모호한 TEMP 트리거 Fail-Closed 중단 시 백업 파일은 0개여야 한다');

    const verifyUnchangedDb = new DatabaseSync(ambiguousPath, { readOnly: true });
    try {
      const schemaRow = verifyUnchangedDb
        .prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = 'research_genomes'")
        .get() as { sql: string };
      assert.ok(
        schemaRow.sql.includes('genome_id PRIMARY KEY'),
        'Fail-Closed 중단 시 원본 레거시 research_genomes 스키마가 변경되지 않아야 한다',
      );
      const countRow = verifyUnchangedDb
        .prepare('SELECT COUNT(*) AS cnt FROM main.research_genomes')
        .get() as { cnt: number };
      assert.equal(countRow.cnt, 1);
    } finally {
      verifyUnchangedDb.close();
    }

    // (2) 인용 식별자("on"/[Signal])·대소문자·주석(/* ON main.signal */)·UPDATE OF "on"·WHEN/BEGIN 리터럴이 섞인
    //     복합 스키마 생략 TEMP 트리거도 오파싱 없이 정확히 모호성을 감지해 Fail-Closed(409) 차단해야 한다.
    const quotedAmbiguousPath = join(dir, 'quoted-ambiguous-signal.sqlite');
    seedLegacyWithSignal(quotedAmbiguousPath);

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: quotedAmbiguousPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER "on" AFTER UPDATE OF "on", val /* ON main.signal */ ON [Signal]
                WHEN NEW.val <> 'ON main.signal'
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('ON main.signal:' || NEW.val);
                END;
                CREATE TEMP TABLE "SIGNAL" (id INTEGER PRIMARY KEY, "on" TEXT, val TEXT NOT NULL);
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );

    // (3) 단일 스키마(main.signal만 존재, temp.signal 부재)의 스키마 생략 TEMP 트리거는 모호하지 않으므로
    //     정상 마이그레이션·원본 SQL 바이트 일치·main.signal 발화 보존이 유지되어야 한다.
    const singleSchemaPath = join(dir, 'single-schema-signal.sqlite');
    seedLegacyWithSignal(singleSchemaPath);

    let origSingleTempSql = '';
    const singleStore = createResearchStoreForTesting(
      {
        researchDbPath: singleSchemaPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase(db) {
          db.exec(`
            CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
            CREATE TEMP TRIGGER tr_sig_unambiguous AFTER INSERT ON signal
            BEGIN
              INSERT INTO temp_log (src) VALUES ('main:' || NEW.val);
            END;
          `);
          origSingleTempSql = String(
            (
              db
                .prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'trigger' AND name = 'tr_sig_unambiguous'")
                .get() as { sql: string }
            ).sql,
          );
        },
      },
    );
    try {
      const db = (singleStore as unknown as { db: DatabaseSync }).db;
      const postSql = String(
        (
          db
            .prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'trigger' AND name = 'tr_sig_unambiguous'")
            .get() as { sql: string }
        ).sql,
      );
      assert.equal(postSql, origSingleTempSql);
      db.exec("INSERT INTO main.signal (id, val) VALUES (1, 'alpha')");
      const logs = (db.prepare('SELECT src FROM temp_log').all() as Array<{ src: string }>).map((r) => r.src);
      assert.deepEqual(logs, ['main:alpha']);
    } finally {
      singleStore.close();
    }

    // (4) 스키마를 명시(ON main.signal)한 TEMP 트리거는 동명 temp.signal이 공존해도 모호하지 않으므로
    //     정상 마이그레이션되고, main.signal INSERT에만 발화하며 temp.signal INSERT에는 발화하지 않아야 한다.
    const qualifiedPath = join(dir, 'qualified-main-signal.sqlite');
    seedLegacyWithSignal(qualifiedPath);

    let origQualifiedTempSql = '';
    const qualifiedStore = createResearchStoreForTesting(
      {
        researchDbPath: qualifiedPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase(db) {
          db.exec(`
            CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
            CREATE TEMP TRIGGER tr_sig_qualified AFTER INSERT ON main.signal
            BEGIN
              INSERT INTO temp_log (src) VALUES ('main:' || NEW.val);
            END;
            CREATE TEMP TABLE signal (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
          `);
          origQualifiedTempSql = String(
            (
              db
                .prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'trigger' AND name = 'tr_sig_qualified'")
                .get() as { sql: string }
            ).sql,
          );
        },
      },
    );
    try {
      const db = (qualifiedStore as unknown as { db: DatabaseSync }).db;
      const postSql = String(
        (
          db
            .prepare("SELECT sql FROM sqlite_temp_master WHERE type = 'trigger' AND name = 'tr_sig_qualified'")
            .get() as { sql: string }
        ).sql,
      );
      assert.equal(postSql, origQualifiedTempSql);
      db.exec("INSERT INTO temp.signal (id, val) VALUES (1, 'from-temp')");
      db.exec("INSERT INTO main.signal (id, val) VALUES (2, 'from-main')");
      const logs = (db.prepare('SELECT src FROM temp_log').all() as Array<{ src: string }>).map((r) => r.src);
      assert.deepEqual(logs, ['main:from-main']);
    } finally {
      qualifiedStore.close();
    }

    // (5) [C-M1] 빈 문자열 ATTACH 별칭("")의 동명 테이블에 스키마 생략 TEMP 트리거를 등록한 뒤
    //     temp 동명 테이블을 추가하면 빈 별칭 누락 없이 충돌을 감지해 409 Fail-Closed(백업 0건·원본 무변이)해야 한다.
    const emptyAliasDbPath = join(dir, 'empty-alias-main.sqlite');
    const emptyAliasAuxPath = join(dir, 'empty-alias-aux.sqlite');
    seedLegacyWithSignal(emptyAliasDbPath);
    const eaAuxInit = new DatabaseSync(emptyAliasAuxPath);
    eaAuxInit.exec('CREATE TABLE empty_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
    eaAuxInit.close();

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: emptyAliasDbPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS ""').run(emptyAliasAuxPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_empty_alias AFTER INSERT ON empty_sig
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('empty-alias:' || NEW.val);
                END;
                CREATE TEMP TABLE empty_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('empty-alias-main.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
      '빈 ATTACH 별칭 충돌 중단 시 백업·스테이징 파일은 0건이어야 한다',
    );
    const verifyEmptyAliasDb = new DatabaseSync(emptyAliasDbPath, { readOnly: true });
    try {
      const ddl = (
        verifyEmptyAliasDb
          .prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = 'research_genomes'")
          .get() as { sql: string }
      ).sql;
      assert.ok(ddl.includes('genome_id PRIMARY KEY'), '빈 별칭 충돌 중단 시 원본 스키마가 보존되어야 한다');
    } finally {
      verifyEmptyAliasDb.close();
    }

    // (6) [C-M2 ①] ATTACH DB에 스키마 생략 TEMP 트리거 등록 후 DETACH하여 고아 비발화 상태가 된 트리거는
    //     main에 유일한 동명 테이블이 있더라도 EXPLAIN 실바인딩 검증으로 재활성화(0->1)를 409 Fail-Closed 차단해야 한다.
    const detachUnqMainPath = join(dir, 'detach-unq-main.sqlite');
    const detachUnqAuxPath = join(dir, 'detach-unq-aux.sqlite');
    seedLegacyWithSignal(detachUnqMainPath);
    const duAuxInit = new DatabaseSync(detachUnqAuxPath);
    duAuxInit.exec('CREATE TABLE signal (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
    duAuxInit.close();

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: detachUnqMainPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(detachUnqAuxPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TABLE aux.only_aux_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_orphan_omitted AFTER INSERT ON only_aux_sig
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('orphan-omitted:' || NEW.val);
                END;
                DETACH DATABASE aux;
                CREATE TABLE main.only_aux_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('detach-unq-main.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
      'DETACH 스키마 생략 고아 트리거 차단 시 백업 파일은 0건이어야 한다',
    );

    // (7) [C-M2 ②] ATTACH DB에 스키마 명시(ON aux.sig) TEMP 트리거 등록 → DETACH → 동일 별칭 aux로 새 DB 재ATTACH 시
    //     고아 트리거 재활성화(0->1)를 EXPLAIN 실바인딩 검증으로 409 Fail-Closed 차단해야 한다.
    const detachQualMainPath = join(dir, 'detach-qual-main.sqlite');
    const detachQualAux1Path = join(dir, 'detach-qual-aux1.sqlite');
    const detachQualAux2Path = join(dir, 'detach-qual-aux2.sqlite');
    seedLegacyWithSignal(detachQualMainPath);
    for (const p of [detachQualAux1Path, detachQualAux2Path]) {
      const aDb = new DatabaseSync(p);
      aDb.exec('CREATE TABLE sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
      aDb.close();
    }

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: detachQualMainPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(detachQualAux1Path);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_orphan_qual AFTER INSERT ON aux.sig
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('orphan-qual:' || NEW.val);
                END;
                DETACH DATABASE aux;
              `);
              db.prepare('ATTACH DATABASE ? AS aux').run(detachQualAux2Path);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('detach-qual-main.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
      'DETACH 후 재ATTACH 고아 트리거 차단 시 백업 파일은 0건이어야 한다',
    );

    // (8) [C-M2 ③] main에 동명 영속 트리거(main.dup)가 살아있고 temp.dup가 DETACH 고아인 경우에도
    //     EXPLAIN 직계 트리거 개수(1 < 기대 2)로 고아 temp.dup를 정확히 적발해 409 Fail-Closed 차단해야 한다.
    const detachSameNameMainPath = join(dir, 'detach-samename-main.sqlite');
    const detachSameNameAuxPath = join(dir, 'detach-samename-aux.sqlite');
    seedLegacyWithSignal(detachSameNameMainPath);
    const dsnAux = new DatabaseSync(detachSameNameAuxPath);
    dsnAux.exec('CREATE TABLE sig_dup (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
    dsnAux.close();

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: detachSameNameMainPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(detachSameNameAuxPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER dup AFTER INSERT ON sig_dup
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('orphan-dup:' || NEW.val);
                END;
                DETACH DATABASE aux;
                CREATE TABLE main.sig_dup (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
                CREATE TABLE main.sig_dup_audit (val TEXT NOT NULL);
                CREATE TRIGGER main.dup AFTER INSERT ON sig_dup
                BEGIN
                  INSERT INTO sig_dup_audit (val) VALUES (NEW.val);
                END;
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );

    // (9) [C-M1/C-M2 정상 보존] 살아있는 main·temp·ATTACH(aux 및 빈 별칭 "") TEMP 트리거(INSERT·UPDATE OF·DELETE·INSTEAD OF 뷰)는
    //     EXPLAIN 검증을 통과해 정상 마이그레이션되고 원본 발화 대상이 100% 유지되어야 한다.
    const liveAllMainPath = join(dir, 'live-all-main.sqlite');
    const liveAllAuxPath = join(dir, 'live-all-aux.sqlite');
    const liveAllEmptyAliasPath = join(dir, 'live-all-empty-alias.sqlite');
    seedLegacyWithSignal(liveAllMainPath);
    const liveAuxInit = new DatabaseSync(liveAllAuxPath);
    liveAuxInit.exec('CREATE TABLE aux_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
    liveAuxInit.close();
    const liveEaInit = new DatabaseSync(liveAllEmptyAliasPath);
    liveEaInit.exec('CREATE TABLE ea_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL)');
    liveEaInit.close();

    const liveStore = createResearchStoreForTesting(
      {
        researchDbPath: liveAllMainPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase(db) {
          db.prepare('ATTACH DATABASE ? AS aux').run(liveAllAuxPath);
          db.prepare('ATTACH DATABASE ? AS ""').run(liveAllEmptyAliasPath);
          db.exec(`
            CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
            CREATE TEMP TABLE temp_only (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
            CREATE TABLE main.rowid_tbl (val TEXT NOT NULL);
            CREATE VIEW main.v_sig AS SELECT id, val FROM main.signal;

            CREATE TEMP TRIGGER tr_live_main_upd AFTER UPDATE OF val ON main.signal
            BEGIN
              INSERT INTO temp_log (src) VALUES ('main-upd:' || NEW.val);
            END;
            CREATE TEMP TRIGGER tr_live_rowid_upd AFTER UPDATE OF rowid ON main.rowid_tbl
            BEGIN
              INSERT INTO temp_log (src) VALUES ('rowid-upd:' || NEW.rowid);
            END;
            CREATE TEMP TRIGGER tr_live_under_rowid_upd AFTER UPDATE OF _rowid_ ON main.rowid_tbl
            BEGIN
              INSERT INTO temp_log (src) VALUES ('under-rowid-upd:' || NEW._rowid_);
            END;
            CREATE TEMP TRIGGER tr_live_oid_upd AFTER UPDATE OF oid ON main.rowid_tbl
            BEGIN
              INSERT INTO temp_log (src) VALUES ('oid-upd:' || NEW.oid);
            END;
            CREATE TEMP TRIGGER tr_live_temp_del BEFORE DELETE ON temp.temp_only
            BEGIN
              INSERT INTO temp_log (src) VALUES ('temp-del:' || OLD.val);
            END;
            CREATE TEMP TRIGGER tr_live_aux_ins AFTER INSERT ON aux.aux_sig
            BEGIN
              INSERT INTO temp_log (src) VALUES ('aux-ins:' || NEW.val);
            END;
            CREATE TEMP TRIGGER tr_live_ea_ins AFTER INSERT ON "".ea_sig
            BEGIN
              INSERT INTO temp_log (src) VALUES ('ea-ins:' || NEW.val);
            END;
            CREATE TEMP TRIGGER tr_live_view_ins INSTEAD OF INSERT ON main.v_sig
            BEGIN
              INSERT INTO temp_log (src) VALUES ('view-ins:' || NEW.val);
            END;
            CREATE TEMP TRIGGER tr_live_view_upd INSTEAD OF UPDATE OF val ON main.v_sig
            BEGIN
              INSERT INTO temp_log (src) VALUES ('view-upd:' || NEW.val);
            END;
          `);
        },
      },
    );
    try {
      const db = (liveStore as unknown as { db: DatabaseSync }).db;
      db.exec("INSERT INTO main.signal (id, val) VALUES (1, 'v0')");
      db.exec("UPDATE main.signal SET val = 'v1' WHERE id = 1");
      db.exec("INSERT INTO main.rowid_tbl (rowid, val) VALUES (1, 'r0')");
      db.exec('UPDATE main.rowid_tbl SET rowid = 10 WHERE rowid = 1');
      db.exec('UPDATE main.rowid_tbl SET _rowid_ = 11 WHERE rowid = 10');
      db.exec('UPDATE main.rowid_tbl SET oid = 12 WHERE rowid = 11');
      db.exec("INSERT INTO temp.temp_only (id, val) VALUES (1, 't1')");
      db.exec('DELETE FROM temp.temp_only WHERE id = 1');
      db.exec("INSERT INTO aux.aux_sig (id, val) VALUES (1, 'a1')");
      db.exec(`INSERT INTO "".ea_sig (id, val) VALUES (1, 'e1')`);
      db.exec("INSERT INTO main.v_sig (id, val) VALUES (2, 'vw1')");
      db.exec("UPDATE main.v_sig SET val = 'vw2' WHERE id = 1");
      const logs = (db.prepare('SELECT src FROM temp_log').all() as Array<{ src: string }>).map((r) => r.src);
      assert.deepEqual(logs, [
        'main-upd:v1',
        'rowid-upd:10',
        'under-rowid-upd:11',
        'oid-upd:12',
        'temp-del:t1',
        'aux-ins:a1',
        'ea-ins:e1',
        'view-ins:vw1',
        'view-upd:vw2',
      ]);
    } finally {
      liveStore.close();
    }

    // (10) [R3 Major] recursive_triggers=ON + UNIQUE ON CONFLICT REPLACE 2개 테이블의 부수 DELETE 연쇄 트리거가
    //      DETACH 고아 TEMP 트리거와 동명이어도 OR ABORT 프로브로 부수 DELETE를 배제해 409 Fail-Closed 차단해야 한다.
    const conflictMainPath = join(dir, 'conflict-replace-main.sqlite');
    const conflictAuxPath = join(dir, 'conflict-replace-aux.sqlite');
    seedLegacyWithSignal(conflictMainPath);
    const conflictAuxInit = new DatabaseSync(conflictAuxPath);
    conflictAuxInit.exec(
      'CREATE TABLE u2 (a INT UNIQUE ON CONFLICT REPLACE, b INT UNIQUE ON CONFLICT REPLACE)',
    );
    conflictAuxInit.close();

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: conflictMainPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.exec('PRAGMA recursive_triggers = ON');
              db.prepare('ATTACH DATABASE ? AS aux').run(conflictAuxPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_chain_spoof AFTER INSERT ON u2
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('orphan-spoof:' || COALESCE(NEW.a, 0));
                END;
                DETACH DATABASE aux;

                CREATE TABLE main.u2 (
                  a INT UNIQUE ON CONFLICT REPLACE,
                  b INT UNIQUE ON CONFLICT REPLACE
                );
                CREATE TABLE main.c2 (x INT);
                CREATE TABLE main.c2_audit (x INT);
                CREATE TRIGGER main.u2_del AFTER DELETE ON u2
                BEGIN
                  INSERT INTO c2 VALUES (OLD.a);
                END;
                CREATE TRIGGER main.tr_chain_spoof AFTER INSERT ON c2
                BEGIN
                  INSERT INTO c2_audit VALUES (NEW.x);
                END;
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('conflict-replace-main.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
      'ON CONFLICT REPLACE 연쇄 오인 차단 시 백업 파일은 0건이어야 한다',
    );

    // (11) [R3 Minor 1] DETACH 고아 UPDATE OF rowid TEMP 트리거도 409 Fail-Closed 차단해야 한다.
    const rowidOrphanMainPath = join(dir, 'rowid-orphan-main.sqlite');
    const rowidOrphanAuxPath = join(dir, 'rowid-orphan-aux.sqlite');
    seedLegacyWithSignal(rowidOrphanMainPath);
    const rowidAuxInit = new DatabaseSync(rowidOrphanAuxPath);
    rowidAuxInit.exec('CREATE TABLE rt_orphan (val TEXT NOT NULL)');
    rowidAuxInit.close();

    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: rowidOrphanMainPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(rowidOrphanAuxPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_rowid_orphan AFTER UPDATE OF rowid ON rt_orphan
                BEGIN
                  INSERT INTO temp_log (src) VALUES ('orphan-rowid:' || NEW.rowid);
                END;
                DETACH DATABASE aux;
                CREATE TABLE main.rt_orphan (val TEXT NOT NULL);
              `);
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#372-1 [tokenizeSqliteSql 공백 생략 ON[signal] 계열 정밀 토큰화]: 비인용 키워드 직후 인용 식별자·주석·구두점 즉시 분리 및 공백 생략 main/TEMP 트리거 정상 판별(유효 허용 · 모호 409)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue372-tokenize-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // 1) 토크나이저 단위 검증: 공백이 생략된 인용/대괄호/백틱/주석/구두점 경계에서 키워드가 뭉치지 않아야 한다.
    assert.deepEqual(
      tokenizeSqliteSql('ON[signal]').map((t) => ({ kind: t.kind, value: t.value, quoted: t.quoted })),
      [
        { kind: 'ident', value: 'ON', quoted: false },
        { kind: 'ident', value: 'signal', quoted: true },
      ],
    );
    assert.deepEqual(
      tokenizeSqliteSql('TRIGGER[t]ON[signal]').map((t) => ({
        kind: t.kind,
        value: t.value,
        quoted: t.quoted,
      })),
      [
        { kind: 'ident', value: 'TRIGGER', quoted: false },
        { kind: 'ident', value: 't', quoted: true },
        { kind: 'ident', value: 'ON', quoted: false },
        { kind: 'ident', value: 'signal', quoted: true },
      ],
    );
    assert.deepEqual(
      tokenizeSqliteSql('ON"signal"').map((t) => t.value),
      ['ON', 'signal'],
    );
    assert.deepEqual(
      tokenizeSqliteSql('ON`signal`').map((t) => t.value),
      ['ON', 'signal'],
    );
    assert.deepEqual(
      tokenizeSqliteSql("ON'signal'").map((t) => ({ kind: t.kind, value: t.value })),
      [
        { kind: 'ident', value: 'ON' },
        { kind: 'string', value: "'signal'" },
      ],
    );
    assert.deepEqual(
      tokenizeSqliteSql('UPDATE OF[c1],[c2]/*comment*/ON--line\n[main].[signal]WHEN(NEW.[c1]=1+2)').map(
        (t) => t.value,
      ),
      ['UPDATE', 'OF', 'c1', ',', 'c2', 'ON', 'main', '.', 'signal', 'WHEN', '(', 'NEW', '.', 'c1', '=', '1', '+', '2', ')'],
    );
    assert.equal(
      tokenizeSqliteSql('CREATE TRIGGER [unclosed').some((t) => t.kind === 'unknown'),
      true,
      '닫히지 않은 대괄호 식별자는 unknown 토큰으로 표기해 오파싱을 차단해야 한다',
    );

    const seedLegacyWithSignal = (dbPath: string) => {
      const db = createLegacyTypelessResearchDb(dbPath);
      db.exec(`
        CREATE TABLE main.signal (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
        INSERT INTO main.research_genomes (
          genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
          genome_json, created_at, updated_at
        ) VALUES ('000593', NULL, 'lin-372-1', 'research', 'trend_following', 1, '{}', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
      `);
      db.close();
    };

    // 2) 공백이 생략된 유효 영속(main) 트리거 및 단일/명시 스키마 TEMP 트리거는 500 없이 정상 이관·발화 보존
    const validPath = join(dir, 'compact-valid.sqlite');
    seedLegacyWithSignal(validPath);
    const seedMainCompact = new DatabaseSync(validPath);
    seedMainCompact.exec(`
      CREATE TABLE main.main_log (src TEXT NOT NULL);
      CREATE TRIGGER[tr_main_compact]AFTER INSERT ON[signal]BEGIN INSERT INTO main_log(src)VALUES('m:'||NEW.val);END;
    `);
    seedMainCompact.close();

    const validStore = createResearchStoreForTesting(
      {
        researchDbPath: validPath,
        workspaceDbPath: wsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase(db) {
          db.exec(`
            CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
            CREATE TEMP TRIGGER[tr_temp_compact]AFTER INSERT ON"signal"BEGIN INSERT INTO temp_log(src)VALUES('t1:'||NEW.val);END;
            CREATE TEMP TRIGGER\`tr_qual_compact\`AFTER INSERT ON\`main\`.\`signal\`BEGIN INSERT INTO temp_log(src)VALUES('t2:'||NEW.val);END;
          `);
        },
      },
    );
    try {
      const internalDb = (validStore as unknown as { db: DatabaseSync }).db;
      internalDb.exec("INSERT INTO main.signal (id, val) VALUES (1, 'compact-ok')");
      const mainRows = (internalDb.prepare('SELECT src FROM main.main_log').all() as Array<{ src: string }>).map(
        (r) => r.src,
      );
      const tempRows = (internalDb.prepare('SELECT src FROM temp.temp_log ORDER BY rowid ASC').all() as Array<{ src: string }>).map(
        (r) => r.src,
      );
      assert.deepEqual(mainRows, ['m:compact-ok']);
      assert.deepEqual(tempRows, ['t1:compact-ok', 't2:compact-ok']);
    } finally {
      validStore.close();
    }

    // 3) 동명 temp.signal 공존 상태에서 공백 생략 TEMP 트리거(ON[signal], ON"signal", ON`signal`)는 500이 아닌 정확히 409 반환
    for (const [idx, triggerDdl] of [
      `CREATE TEMP TRIGGER[tr_amb_b]AFTER INSERT ON[signal]BEGIN INSERT INTO temp_log(src)VALUES(NEW.val);END;`,
      `CREATE TEMP TRIGGER"tr_amb_q"AFTER INSERT ON"signal"BEGIN INSERT INTO temp_log(src)VALUES(NEW.val);END;`,
      'CREATE TEMP TRIGGER`tr_amb_bt`AFTER INSERT ON`signal`BEGIN INSERT INTO temp_log(src)VALUES(NEW.val);END;',
    ].entries()) {
      const ambPath = join(dir, `compact-amb-${idx}.sqlite`);
      seedLegacyWithSignal(ambPath);
      assert.throws(
        () =>
          createResearchStoreForTesting(
            {
              researchDbPath: ambPath,
              workspaceDbPath: wsPath,
              seedsDir: emptySeedsDir,
            },
            {
              configureDatabase(db) {
                db.exec(`
                  CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                  ${triggerDdl}
                  CREATE TEMP TABLE signal (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
                `);
              },
            },
          ),
        (err: unknown) =>
          err instanceof ResearchHttpError &&
          err.status === 409 &&
          err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
      );
      assert.deepEqual(
        readdirSync(dir).filter(
          (f) => f.startsWith(`compact-amb-${idx}.sqlite`) && (f.includes('.bak') || f.includes('.stage-')),
        ),
        [],
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#372-2 [명시 스키마 TEMP 트리거 사전 조기 검사]: 미존재 스키마·테이블 및 삭제된 UPDATE OF 컬럼 참조 TEMP 트리거를 백업/임시테이블 생성 전에 조기 409 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue372-early-temp-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // 1) UPDATE OF 일부 컬럼이 DROP COLUMN으로 소실된 명시 스키마 TEMP 트리거 -> 백업(VACUUM INTO) 및 CREATE TABLE research_genomes_new 진입 전 조기 409 차단
    const dropColDbPath = join(dir, 'drop-col-early.sqlite');
    const seed1 = createLegacyTypelessResearchDb(dropColDbPath);
    seed1.exec(`
      CREATE TABLE main.sig_cols (id INTEGER PRIMARY KEY, keep_col TEXT, dropped_col TEXT);
      INSERT INTO main.research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-372-2', 'research', 'trend_following', 1, '{}', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
    `);
    seed1.close();

    let createdTempMigrationTable = false;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: dropColDbPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_partial_drop AFTER UPDATE OF keep_col, dropped_col ON main.sig_cols
                BEGIN
                  INSERT INTO temp_log (src) VALUES (COALESCE(NEW.keep_col, ''));
                END;
                ALTER TABLE main.sig_cols DROP COLUMN dropped_col;
              `);
              db.setAuthorizer((code, arg1) => {
                if (code === sqliteConstants.SQLITE_CREATE_TABLE && arg1 === 'research_genomes_new') {
                  createdTempMigrationTable = true;
                }
                return sqliteConstants.SQLITE_OK;
              });
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
    assert.equal(
      createdTempMigrationTable,
      false,
      '백업 및 임시 재구축 테이블 생성 단계로 내려가기 전에 사전 검증에서 조기 차단되어야 한다',
    );
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('drop-col-early.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
    );

    // 2) ATTACH aux(테이블 swap_target)에 BEFORE INSERT TEMP 트리거 등록 -> DETACH -> 동명 VIEW swap_target을 가진 aux2 재ATTACH 시
    //    백업 전 조기 검증에서 객체 유형 불일치(view vs before)를 즉시 감지해 409 차단해야 한다.
    const kindSwapDbPath = join(dir, 'kind-swap-early.sqlite');
    const swapAuxTablePath = join(dir, 'kind-swap-aux-tbl.sqlite');
    const swapAuxViewPath = join(dir, 'kind-swap-aux-view.sqlite');
    const seed2 = createLegacyTypelessResearchDb(kindSwapDbPath);
    seed2.exec(`
      INSERT INTO main.research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-372-2b', 'research', 'trend_following', 1, '{}', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
    `);
    seed2.close();

    const auxTblDb = new DatabaseSync(swapAuxTablePath);
    auxTblDb.exec('CREATE TABLE swap_target (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
    auxTblDb.close();

    const auxViewDb = new DatabaseSync(swapAuxViewPath);
    auxViewDb.exec(`
      CREATE TABLE base_sig (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
      CREATE VIEW swap_target AS SELECT id, val FROM base_sig;
    `);
    auxViewDb.close();

    let createdTempMigrationTable2 = false;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: kindSwapDbPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(swapAuxTablePath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_swap_orphan BEFORE INSERT ON aux.swap_target
                BEGIN
                  INSERT INTO temp_log (src) VALUES (NEW.val);
                END;
                DETACH DATABASE aux;
              `);
              db.prepare('ATTACH DATABASE ? AS aux').run(swapAuxViewPath);
              db.setAuthorizer((code, arg1) => {
                if (code === sqliteConstants.SQLITE_CREATE_TABLE && arg1 === 'research_genomes_new') {
                  createdTempMigrationTable2 = true;
                }
                return sqliteConstants.SQLITE_OK;
              });
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER',
    );
    assert.equal(createdTempMigrationTable2, false);
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('kind-swap-early.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#372-3 & #372-4 [initSchema main. 한정자 일관성 & 신규 파일 DB 0o600 권한 강화]: 동명 TEMP 테이블 무간섭(:memory:·대문자 레거시 포함) 및 신규 파일 0o600·기존 파일 권한 보존·/proc/locks 유지', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue372-main-perm-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });
  const prevUmask = process.umask(0o022);

  try {
    // 1) 동명 TEMP 테이블(temp.research_runs, temp.research_trials)이 존재해도 :memory: 및 파일 DB 모두 main 스키마에만 테이블·보조 컬럼·인덱스를 생성한다.
    for (const dbTarget of [':memory:', join(dir, 'main-qualified-file.sqlite')]) {
      const store = createResearchStoreForTesting(
        {
          researchDbPath: dbTarget,
          workspaceDbPath: wsPath,
          seedsDir: emptySeedsDir,
        },
        {
          configureDatabase(db) {
            db.exec(`
              CREATE TEMP TABLE research_runs (temp_only_col INTEGER);
              CREATE TEMP TABLE research_trials (temp_only_col INTEGER);
            `);
          },
        },
      );
      try {
        const internalDb = (store as unknown as { db: DatabaseSync }).db;
        const mainTables = (
          internalDb
            .prepare("SELECT name FROM main.sqlite_master WHERE type = 'table' ORDER BY name ASC")
            .all() as Array<{ name: string }>
        ).map((r) => r.name);
        for (const expectedTable of [
          'corporate_action_events',
          'corporate_action_ledger_versions',
          'research_arena_sessions',
          'research_candidates',
          'research_genomes',
          'research_run_events',
          'research_runs',
          'research_trials',
        ]) {
          assert.ok(
            mainTables.includes(expectedTable),
            `${dbTarget}: main.${expectedTable} 테이블이 생성되어야 한다`,
          );
        }
        const tempRunCols = (
          internalDb.prepare('PRAGMA temp.table_info(research_runs)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        assert.deepEqual(
          tempRunCols,
          ['temp_only_col'],
          'ensureColumn이 temp.research_runs를 오염시키지 않고 main.research_runs만 대상으로 해야 한다',
        );
        const mainTrialCols = (
          internalDb.prepare('PRAGMA main.table_info(research_trials)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        assert.ok(mainTrialCols.includes('trial_key'));
        assert.ok(mainTrialCols.includes('trial_evidence_json'));
      } finally {
        store.close();
      }
    }

    // 2) 대문자 레거시 RESEARCH_GENOMES DDL에서도 initSchema의 main.idx_research_genomes_lineage 생성이 정상 호환된다.
    const upperPath = join(dir, 'upper-legacy.sqlite');
    const upperSeed = new DatabaseSync(upperPath);
    upperSeed.exec(`
      CREATE TABLE RESEARCH_GENOMES (
        GENOME_ID PRIMARY KEY,
        PARENT_GENOME_ID TEXT,
        LINEAGE_ID TEXT NOT NULL,
        STAGE TEXT NOT NULL CHECK(STAGE IN ('research','arena','candidate','paper_probation')),
        FAMILY TEXT NOT NULL,
        UNCONSTRAINED INTEGER NOT NULL CHECK(UNCONSTRAINED IN (0, 1)),
        GENOME_JSON TEXT NOT NULL,
        LATEST_METRICS_JSON TEXT,
        ABLATION_JSON TEXT,
        GUARDRAIL_EVIDENCE_JSON TEXT,
        WFO_JSON TEXT,
        CPCV_JSON TEXT,
        STRESS_JSON TEXT,
        CREATED_AT TEXT NOT NULL,
        UPDATED_AT TEXT NOT NULL
      );
    `);
    upperSeed.close();
    chmodSync(upperPath, 0o644);

    const upperStore = new ResearchStore({
      researchDbPath: upperPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    try {
      assert.equal(
        statSync(upperPath).mode & 0o777,
        0o644,
        '이미 존재하던 기존 DB 파일의 권한(0644)은 임의로 변경하지 않아야 한다',
      );
    } finally {
      upperStore.close();
    }

    // 3) 신규 생성 파일 DB는 umask(0022) 환경에서도 본체 및 -wal/-shm 사이드카가 즉시 0o600으로 설정되고 /proc/locks 잠금이 보존된다.
    const freshPermPath = join(dir, 'fresh-0600.sqlite');
    let capturedFreshDb: DatabaseSync | null = null;
    const freshPermStore = createResearchStoreForTesting(
      {
        researchDbPath: freshPermPath,
        workspaceDbPath: wsPath,
      },
      {
        configureDatabase(db) {
          capturedFreshDb = db;
        },
      },
    );
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        const target = `${freshPermPath}${suffix}`;
        assert.equal(existsSync(target), true, `신규 WAL DB 파일(${suffix || 'main'})이 존재해야 한다`);
        assert.equal(
          statSync(target).mode & 0o777,
          0o600,
          `신규 생성 파일(${suffix || 'main'}) 권한은 0o600이어야 한다`,
        );
      }
      assert.ok(capturedFreshDb !== null);
      (capturedFreshDb as DatabaseSync).exec('BEGIN IMMEDIATE;');
      try {
        const mainIno = statSync(freshPermPath).ino;
        const shmIno = statSync(`${freshPermPath}-shm`).ino;
        const lockLines = readFileSync('/proc/locks', 'utf8').split('\n');
        const mainLocks = lockLines.filter(
          (l) => l.includes(`:${mainIno} `) && l.includes(` ${process.pid} `),
        );
        const shmLocks = lockLines.filter(
          (l) => l.includes(`:${shmIno} `) && l.includes(` ${process.pid} `),
        );
        assert.equal(mainLocks.length, 1, 'WAL 모드 본체 /proc/locks 잠금 수는 1이어야 한다');
        assert.equal(shmLocks.length, 3, 'WAL 모드 -shm /proc/locks 잠금 수는 3이어야 한다');
      } finally {
        (capturedFreshDb as DatabaseSync).exec('ROLLBACK;');
      }
    } finally {
      freshPermStore.close();
    }
  } finally {
    process.umask(prevUmask);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#380-5 [멀티프로세스 DELETE -> WAL 동시 기동 SQLITE_BUSY 해소]: 타 프로세스 BEGIN IMMEDIATE 보유 중 Lock-Upgrade 경합 및 3-프로세스 DELETE 동시 기동 배리어에서 SQLITE_BUSY 없이 100% WAL 전환된다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue380-delete-wal-mp-'));
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    // 1) 결정론적 Lock-Upgrade 충돌 재현:
    //    자식 프로세스가 DELETE 모드 DB에서 BEGIN IMMEDIATE(RESERVED 잠금)를 200ms 보유한 뒤 COMMIT할 때,
    //    동시에 기동하는 ResearchStore가 ensureWalJournalMode 재시도로 SQLITE_BUSY(0ms fast-fail)를 흡수하고 성공해야 한다.
    const lockRaceDbPath = join(dir, 'delete-lock-upgrade.sqlite');
    const lockRaceWsPath = join(dir, 'ws-lock-upgrade.sqlite');
    const seedDb = new DatabaseSync(lockRaceDbPath);
    seedDb.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE main.research_genomes (
        genome_id TEXT PRIMARY KEY NOT NULL CHECK(typeof(genome_id) = 'text' AND length(trim(genome_id, ' ' || char(9) || char(10) || char(13))) > 0),
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    seedDb.close();

    const holderEntryPath = join(dir, 'delete-reserved-holder.mjs');
    const lockedFlagPath = join(dir, 'holder-locked');
    writeFileSync(
      holderEntryPath,
      `
      import fs from 'node:fs';
      import { DatabaseSync } from 'node:sqlite';
      const [dbPath, flagPath] = process.argv.slice(2);
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('BEGIN IMMEDIATE;');
      fs.writeFileSync(flagPath, '1');
      const sab = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(sab, 0, 0, 200);
      db.exec('COMMIT;');
      db.close();
      `,
      'utf8',
    );

    const holderProc = spawn(process.execPath, [holderEntryPath, lockRaceDbPath, lockedFlagPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const holderExitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
      holderProc.on('error', rejectExit);
      holderProc.on('exit', (code) => resolveExit(code));
    });

    const lockWaitDeadline = Date.now() + 5_000;
    while (!existsSync(lockedFlagPath) && Date.now() < lockWaitDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(existsSync(lockedFlagPath), true, '자식 홀더가 RESERVED 잠금을 획득해야 한다');

    let capturedRaceDb: DatabaseSync | null = null;
    const raceStore = createResearchStoreForTesting(
      {
        researchDbPath: lockRaceDbPath,
        workspaceDbPath: lockRaceWsPath,
        seedsDir: emptySeedsDir,
      },
      {
        configureDatabase(db) {
          capturedRaceDb = db;
          // SHARED 읽기 스냅샷을 먼저 열어 PRAGMA main.journal_mode = WAL 내부의 SHARED->RESERVED 즉시 충돌 경로를 결정론적으로 유발
          db.prepare('SELECT COUNT(*) FROM main.sqlite_master').get();
        },
      },
    );
    try {
      assert.ok(capturedRaceDb !== null);
      const jMode = (
        (capturedRaceDb as DatabaseSync).prepare('PRAGMA main.journal_mode').get() as {
          journal_mode?: string;
        }
      ).journal_mode;
      assert.equal(String(jMode).toLowerCase(), 'wal');
      const bTimeout = (
        (capturedRaceDb as DatabaseSync).prepare('PRAGMA busy_timeout').get() as {
          timeout?: number;
        }
      ).timeout;
      assert.equal(bTimeout, 5_000, 'WAL 전환 재시도 후 busy_timeout=5000이 복원되어야 한다');
    } finally {
      raceStore.close();
    }
    assert.equal(await holderExitPromise, 0);

    // 2) 3개의 OS 자식 프로세스가 DELETE 모드 레거시 DB를 동시에 배리어 동기화 후 기동해도 전원 exit 0으로 성공해야 한다.
    const stormDbPath = join(dir, 'delete-3proc-storm.sqlite');
    const stormWsPath = join(dir, 'ws-3proc-storm.sqlite');
    const stormSetup = createLegacyTypelessResearchDb(stormDbPath);
    stormSetup.exec('PRAGMA journal_mode = DELETE;');
    stormSetup.exec(`
      INSERT INTO research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000777', NULL, 'lin-storm', 'research', 'trend_following', 1, '{"id":"000777"}', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
    `);
    stormSetup.close();

    const stormWorkerPath = join(dir, 'storm-worker.ts');
    const storeModulePath = join(import.meta.dirname, '..', 'server', 'research', 'research-store.ts');
    writeFileSync(
      stormWorkerPath,
      `
      import fs from 'node:fs';
      import { createResearchStoreForTesting } from ${JSON.stringify(storeModulePath)};
      const [resPath, wsPath, seedsDir, readyFile, goFile] = process.argv.slice(2);
      const store = createResearchStoreForTesting(
        { researchDbPath: resPath, workspaceDbPath: wsPath, seedsDir },
        {
          configureDatabase(db) {
            db.prepare('SELECT COUNT(*) FROM main.sqlite_master').get();
            fs.writeFileSync(readyFile, '1');
            const sab = new Int32Array(new SharedArrayBuffer(4));
            const dl = Date.now() + 5000;
            while (!fs.existsSync(goFile) && Date.now() < dl) {
              Atomics.wait(sab, 0, 0, 2);
            }
          },
        },
      );
      const found = store.getGenome('000777')?.genomeId === '000777';
      store.close();
      process.stdout.write(JSON.stringify({ ok: found }) + '\\n');
      `,
      'utf8',
    );

    const goStorm = join(dir, 'go-storm');
    const readyFiles = [0, 1, 2].map((idx) => join(dir, `ready-storm-${idx}`));
    const spawnStormChild = (rf: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveChild, rejectChild) => {
        const p = spawn(
          process.execPath,
          ['--no-warnings', '--import', 'tsx', stormWorkerPath, stormDbPath, stormWsPath, emptySeedsDir, rf, goStorm],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let stdout = '';
        let stderr = '';
        p.stdout.setEncoding('utf8');
        p.stderr.setEncoding('utf8');
        p.stdout.on('data', (c) => {
          stdout += c;
        });
        p.stderr.on('data', (c) => {
          stderr += c;
        });
        p.on('error', rejectChild);
        p.on('exit', (code) => resolveChild({ code, stdout, stderr }));
      });

    const stormPromises = readyFiles.map((rf) => spawnStormChild(rf));
    const stormReadyDeadline = Date.now() + 8_000;
    while (!readyFiles.every((rf) => existsSync(rf)) && Date.now() < stormReadyDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(readyFiles.every((rf) => existsSync(rf)), true, '3개 자식 프로세스 모두 배리어에 도달해야 한다');
    writeFileSync(goStorm, 'go', 'utf8');

    const stormResults = await Promise.all(stormPromises);
    for (let idx = 0; idx < stormResults.length; idx += 1) {
      assert.equal(
        stormResults[idx].code,
        0,
        `DELETE->WAL 3-proc storm child[${idx}] 실패: ${stormResults[idx].stderr}`,
      );
      assert.deepEqual(JSON.parse(stormResults[idx].stdout.trim()), { ok: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#386-1 & Nit-2 [tightenRegularSqliteFileMode ENOENT 경합 방어 & POSIX 잠금 불변식]: 일시적 -journal 소멸 ENOENT만 무시하고 깨진 심볼릭 링크·EACCES·EPERM은 즉시 차단하며 /proc/locks 잠금을 보존한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue386-tighten-mode-'));
  const prevUmask = process.umask(0o022);

  try {
    // 1) 미존재 사이드카(lstat undefined 및 lstat ENOENT throw) 안전 무시
    tightenRegularSqliteFileMode(join(dir, 'absent.sqlite-journal'));
    tightenRegularSqliteFileMode(join(dir, 'lstat-enoent.sqlite-journal'), {
      lstatSync: (() => {
        const err = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        throw err;
      }) as unknown as typeof lstatSync,
      chmodSync,
    });

    // 2) lstatSync 직후 · chmodSync 직전 일시적 -journal 파일이 삭제되어 실제 chmodSync가 ENOENT를 던지는 경합 -> 안전 무시
    const transientJournal = join(dir, 'transient.sqlite-journal');
    writeFileSync(transientJournal, 'journal-bytes', { mode: 0o644 });
    let chmodRaceTriggered = false;
    tightenRegularSqliteFileMode(transientJournal, {
      lstatSync,
      chmodSync: ((targetPath, mode) => {
        chmodRaceTriggered = true;
        unlinkSync(targetPath);
        chmodSync(targetPath, mode);
      }) as typeof chmodSync,
    });
    assert.equal(chmodRaceTriggered, true);
    assert.equal(existsSync(transientJournal), false);

    // 3) 보안 방어(TOCTOU): lstatSync 직후 깨진(dangling) 심볼릭 링크로 치환되어 chmodSync에서 ENOENT가 발생한 경우 절대 삼키지 않고 409 INVALID_DB_PATH 차단
    const danglingSwapPath = join(dir, 'dangling-swap.sqlite-journal');
    writeFileSync(danglingSwapPath, 'before-swap', { mode: 0o644 });
    assert.throws(
      () =>
        tightenRegularSqliteFileMode(danglingSwapPath, {
          lstatSync,
          chmodSync: ((targetPath, mode) => {
            unlinkSync(targetPath);
            symlinkSync(join(dir, 'nonexistent-dangling-target'), targetPath);
            chmodSync(targetPath, mode);
          }) as typeof chmodSync,
        }),
      (err: unknown) => err instanceof ResearchHttpError && err.status === 409 && err.code === 'INVALID_DB_PATH',
    );

    // 4) 기존 심볼릭 링크 및 디렉터리 경로는 즉시 409 INVALID_DB_PATH 차단
    const realTarget = join(dir, 'real-target.txt');
    const symPath = join(dir, 'symlink.sqlite-wal');
    const subDirPath = join(dir, 'not-a-file-dir');
    writeFileSync(realTarget, 'x', { mode: 0o644 });
    symlinkSync(realTarget, symPath);
    mkdirSync(subDirPath);
    for (const invalidTarget of [symPath, subDirPath]) {
      assert.throws(
        () => tightenRegularSqliteFileMode(invalidTarget),
        (err: unknown) => err instanceof ResearchHttpError && err.status === 409 && err.code === 'INVALID_DB_PATH',
      );
    }
    assert.equal(
      statSync(realTarget).mode & 0o777,
      0o644,
      '심볼릭 링크 대상 파일의 권한은 변조되지 않아야 한다',
    );

    // 5) EACCES / EPERM 등 권한·시스템 오류는 절대 삼키지 않고 원본 예외 그대로 전파
    const permTarget = join(dir, 'perm-check.sqlite');
    writeFileSync(permTarget, 'db', { mode: 0o644 });
    for (const errCode of ['EACCES', 'EPERM'] as const) {
      assert.throws(
        () =>
          tightenRegularSqliteFileMode(permTarget, {
            lstatSync,
            chmodSync: (() => {
              throw Object.assign(new Error(`${errCode}: simulated permission denial`), {
                code: errCode,
              });
            }) as unknown as typeof chmodSync,
          }),
        (err: NodeJS.ErrnoException) => err?.code === errCode,
      );
    }

    // 6) 정규 SQLite 파일이 BEGIN IMMEDIATE 잠금을 보유한 상태에서 tightenRegularSqliteFileMode 호출 시
    //    0o644 -> 0o600 강화 및 /proc/locks POSIX 잠금 개수 100% 보존(openSync/closeSync 미호출 증명)
    const liveLockedDbPath = join(dir, 'locked-posix.sqlite');
    const db = new DatabaseSync(liveLockedDbPath);
    try {
      db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (x INT);');
      chmodSync(liveLockedDbPath, 0o644);
      db.exec('BEGIN IMMEDIATE;');
      db.exec('INSERT INTO t VALUES (1);');
      const ino = statSync(liveLockedDbPath).ino;
      const countLocks = () =>
        readFileSync('/proc/locks', 'utf8')
          .split('\n')
          .filter((l) => l.includes(`:${ino} `) && l.includes(` ${process.pid} `)).length;
      const locksBefore = countLocks();
      assert.ok(locksBefore >= 1, 'BEGIN IMMEDIATE 중 본체 POSIX 잠금이 존재해야 한다');

      tightenRegularSqliteFileMode(liveLockedDbPath);

      assert.equal(statSync(liveLockedDbPath).mode & 0o777, 0o600);
      assert.equal(
        countLocks(),
        locksBefore,
        'tightenRegularSqliteFileMode는 raw FD를 닫지 않으므로 /proc/locks 잠금이 해제되어서는 안 된다',
      );
      db.exec('ROLLBACK;');
    } finally {
      db.close();
    }
  } finally {
    process.umask(prevUmask);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#386-2 [ensureTempCreateSql ↔ ensureMainQualifiedCreateSql 대칭성 보강]: TEMP/TEMPORARY 헤더 재검증·null/NUL/제어문자·unknown 토큰·스키마 한정 규칙 대칭 검증', () => {
  // 1) 유효 DDL 재작성 및 기존 한정 DDL 보존
  assert.equal(
    ensureTempCreateSql('CREATE VIEW v_ok AS SELECT 1', 'view'),
    'CREATE TEMP VIEW v_ok AS SELECT 1',
  );
  assert.equal(
    ensureTempCreateSql('CREATE VIEW [v_cols]([c1], "c2") AS SELECT 1, 2', 'view'),
    'CREATE TEMP VIEW [v_cols]([c1], "c2") AS SELECT 1, 2',
  );
  assert.equal(
    ensureTempCreateSql('CREATE TEMP VIEW v_already AS SELECT 1', 'view'),
    'CREATE TEMP VIEW v_already AS SELECT 1',
  );
  assert.equal(
    ensureTempCreateSql('CREATE TEMPORARY VIEW IF NOT EXISTS temp.v_temp_qual AS SELECT 1', 'view'),
    'CREATE TEMPORARY VIEW IF NOT EXISTS temp.v_temp_qual AS SELECT 1',
  );
  assert.equal(
    ensureTempCreateSql('CREATE VIEW temp.v_qual AS SELECT 1', 'view'),
    'CREATE VIEW temp.v_qual AS SELECT 1',
  );
  assert.equal(
    ensureTempCreateSql(
      'CREATE TRIGGER[tr_c]AFTER INSERT ON[sig]BEGIN SELECT 1;END',
      'trigger',
    ),
    'CREATE TEMP TRIGGER[tr_c]AFTER INSERT ON[sig]BEGIN SELECT 1;END',
  );
  assert.equal(
    ensureTempCreateSql(
      'CREATE TEMP TRIGGER[tr_tc]AFTER INSERT ON[sig]BEGIN SELECT 1;END',
      'trigger',
    ),
    'CREATE TEMP TRIGGER[tr_tc]AFTER INSERT ON[sig]BEGIN SELECT 1;END',
  );
  assert.equal(
    ensureMainQualifiedCreateSql('CREATE VIEW [v_m]([c1]) AS SELECT 1', 'view'),
    'CREATE VIEW main.[v_m]([c1]) AS SELECT 1',
  );
  assert.equal(
    ensureMainQualifiedCreateSql('CREATE UNIQUE INDEX IF NOT EXISTS idx_u ON sig(id)', 'index'),
    'CREATE UNIQUE INDEX IF NOT EXISTS main.idx_u ON sig(id)',
  );

  // 2) TEMP / TEMPORARY 키워드가 이미 있어도 뒤따르는 유형·식별자·스키마·본문 헤더를 반드시 재검증해야 한다
  const invalidTempDdls: ReadonlyArray<{ sql: unknown; kind: 'view' | 'trigger'; reason: string }> = [
    { sql: 'CREATE TEMP TABLE bogus (id INT)', kind: 'view', reason: 'TEMP TABLE을 view로 위장' },
    { sql: 'CREATE TEMPORARY INDEX idx_bad ON sig(id)', kind: 'trigger', reason: 'TEMPORARY INDEX를 trigger로 위장' },
    { sql: 'CREATE TEMP TRIGGER tr_wrong AFTER INSERT ON sig BEGIN SELECT 1; END', kind: 'view', reason: 'TEMP TRIGGER를 view로 전달' },
    { sql: 'CREATE TEMP VIEW v_wrong AS SELECT 1', kind: 'trigger', reason: 'TEMP VIEW를 trigger로 전달' },
    { sql: 'CREATE TEMP VIEW', kind: 'view', reason: '객체 식별자 누락' },
    { sql: 'CREATE TEMP VIEW "" AS SELECT 1', kind: 'view', reason: '빈 객체 식별자' },
    { sql: 'CREATE TEMP VIEW v_no_as', kind: 'view', reason: 'VIEW AS 절 누락' },
    { sql: 'CREATE TEMP VIEW v_empty_as AS', kind: 'view', reason: 'VIEW AS 뒤 SELECT 본문 누락' },
    { sql: 'CREATE TEMP VIEW main.v_contradict AS SELECT 1', kind: 'view', reason: 'TEMP + main. 모순 스키마 한정' },
    { sql: 'CREATE VIEW main.v_not_temp AS SELECT 1', kind: 'view', reason: '비-temp 스키마 한정' },
    {
      sql: 'CREATE TEMP TRIGGER temp.tr_qual_forbidden AFTER INSERT ON sig BEGIN SELECT 1; END',
      kind: 'trigger',
      reason: 'SQLite에서 금지된 CREATE TEMP TRIGGER schema.tr 구문',
    },
    {
      sql: 'CREATE TEMP TRIGGER tr_no_on AFTER INSERT',
      kind: 'trigger',
      reason: '불완전한 TEMP TRIGGER 헤더',
    },
  ];

  for (const item of invalidTempDdls) {
    assert.throws(
      () => ensureTempCreateSql(item.sql as string, item.kind),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 500 &&
        err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `ensureTempCreateSql 거부 필요(${item.reason}): ${String(item.sql)}`,
    );
  }

  // 3) null / 비문자열 / 빈 문자열 / NUL(\0) 및 제어문자 / unknown 토큰(미종결 인용·주석·블롭) 대칭 거부
  const sharedMalformedInputs: ReadonlyArray<unknown> = [
    null,
    undefined,
    '',
    '   \t\n  ',
    'CREATE VIEW v\u0000trunc AS SELECT 1',
    'CREATE TEMP VIEW "v\u0000hidden" AS SELECT 1',
    'CREATE VIEW v AS SELECT 1 -- comment\u0000tail',
    'CREATE VIEW "v\u0001ctrl" AS SELECT 1',
    'CREATE TEMP VIEW [unclosed_ident AS SELECT 1',
    'CREATE VIEW "unclosed_quote AS SELECT 1',
    "CREATE VIEW v AS SELECT 'unclosed_str",
    'CREATE TEMP VIEW v AS SELECT 1 /* unclosed comment',
    "CREATE VIEW v AS SELECT X'0G'",
    'CREATE VIEW v AS SELECT 0x',
  ];

  for (const badSql of sharedMalformedInputs) {
    assert.throws(
      () => ensureTempCreateSql(badSql as string, 'view'),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `ensureTempCreateSql이 비정상 입력(${JSON.stringify(badSql)})을 거부해야 한다`,
    );
    assert.throws(
      () => ensureMainQualifiedCreateSql(badSql as string, 'view'),
      (err: unknown) =>
        err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      `ensureMainQualifiedCreateSql이 비정상 입력(${JSON.stringify(badSql)})을 거부해야 한다`,
    );
  }
});

test('#386-3 [ensureWalJournalMode performance.now 단조 시계 전환]: 시스템 벽시계(Date.now) 역행·급증 간섭에도 단조 시계 예산으로 정확히 재시도·타임아웃한다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue386-wal-monotonic-'));
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  const seedDeleteDb = (targetPath: string) => {
    const db = new DatabaseSync(targetPath);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE main.research_genomes (
        genome_id TEXT PRIMARY KEY NOT NULL CHECK(typeof(genome_id) = 'text' AND length(trim(genome_id, ' ' || char(9) || char(10) || char(13))) > 0),
        parent_genome_id TEXT,
        lineage_id TEXT NOT NULL,
        stage TEXT NOT NULL CHECK(stage IN ('research','arena','candidate','paper_probation')),
        family TEXT NOT NULL,
        unconstrained INTEGER NOT NULL CHECK(unconstrained IN (0, 1)),
        genome_json TEXT NOT NULL,
        latest_metrics_json TEXT,
        ablation_json TEXT,
        guardrail_evidence_json TEXT,
        wfo_json TEXT,
        cpcv_json TEXT,
        stress_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    db.close();
  };

  const holderScriptPath = join(dir, 'hold-delete-lock.mjs');
  writeFileSync(
    holderScriptPath,
    `
    import fs from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const [dbPath, flagPath, holdMsStr] = process.argv.slice(2);
    const db = new DatabaseSync(dbPath);
    db.exec('BEGIN IMMEDIATE;');
    fs.writeFileSync(flagPath, '1');
    setTimeout(() => {
      try { db.exec('COMMIT;'); } finally { db.close(); }
    }, Number(holdMsStr));
    `,
    'utf8',
  );

  const origDateNow = Date.now;
  try {
    // 1) Date.now()가 호출마다 +1시간 급증해 기존 Date.now 기반이었다면 첫 실패 즉시 예산 만료될 상황에서도
    //    performance.now() 단조 시계 덕분에 120ms 잠금 해제를 기다려 정상 WAL 전환에 성공해야 한다.
    const jumpForwardDbPath = join(dir, 'clock-jump-forward.sqlite');
    const jumpForwardWsPath = join(dir, 'ws-forward.sqlite');
    const forwardFlag = join(dir, 'locked-forward');
    seedDeleteDb(jumpForwardDbPath);

    const holder1 = spawn(
      process.execPath,
      ['--no-warnings', holderScriptPath, jumpForwardDbPath, forwardFlag, '120'],
      { stdio: 'ignore' },
    );
    const waitDeadline = origDateNow() + 5_000;
    while (!existsSync(forwardFlag) && origDateNow() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(existsSync(forwardFlag), true);

    let fakeWallMs = origDateNow();
    Date.now = () => {
      fakeWallMs += 3_600_000; // 호출마다 +1시간 점프
      return fakeWallMs;
    };
    let store1: ResearchStore | null = null;
    try {
      store1 = new ResearchStore({
        researchDbPath: jumpForwardDbPath,
        workspaceDbPath: jumpForwardWsPath,
        seedsDir: emptySeedsDir,
      });
      const internalDb1 = (store1 as unknown as { db: DatabaseSync }).db;
      const modeRow = internalDb1.prepare('PRAGMA main.journal_mode').get() as {
        journal_mode?: string;
      };
      assert.equal(modeRow.journal_mode?.toLowerCase(), 'wal');
    } finally {
      Date.now = origDateNow;
      store1?.close();
      await new Promise<void>((res) => {
        if (holder1.exitCode !== null) res();
        else holder1.once('exit', () => res());
      });
    }

    // 2) Date.now()가 호출마다 -1시간 역행하더라도 ensureWalJournalMode(60ms 단조 예산)가 무한 루프에 빠지지 않고
    //    단조 시계 예산 소진 직후 즉시 SQLITE_BUSY로 종료하며 busy_timeout=5000을 원복해야 한다.
    const jumpBackDbPath = join(dir, 'clock-jump-backward.sqlite');
    const jumpBackWsPath = join(dir, 'ws-backward.sqlite');
    const backwardFlag = join(dir, 'locked-backward');
    seedDeleteDb(jumpBackDbPath);

    const baseStore = new ResearchStore({
      researchDbPath: ':memory:',
      workspaceDbPath: jumpBackWsPath,
      seedsDir: emptySeedsDir,
    });
    const rawDeleteDb = new DatabaseSync(jumpBackDbPath);
    const holder2 = spawn(
      process.execPath,
      ['--no-warnings', holderScriptPath, jumpBackDbPath, backwardFlag, '1500'],
      { stdio: 'ignore' },
    );
    try {
      const waitDeadline2 = origDateNow() + 5_000;
      while (!existsSync(backwardFlag) && origDateNow() < waitDeadline2) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(existsSync(backwardFlag), true);

      let backwardWallMs = origDateNow();
      Date.now = () => {
        backwardWallMs -= 3_600_000; // 호출마다 -1시간 역행
        return backwardWallMs;
      };

      const rebound = {
        researchDbPath: jumpBackDbPath,
        db: rawDeleteDb,
      };
      const ensureFn = (
        baseStore as unknown as {
          ensureWalJournalMode: (budgetMs?: number, monotonicNow?: () => number) => void;
        }
      ).ensureWalJournalMode;

      const t0 = performance.now();
      assert.throws(
        () => ensureFn.call(rebound, 60),
        (err: { errcode?: number; message?: string }) =>
          err?.errcode === 5 || /locked|busy/i.test(String(err?.message ?? '')),
      );
      const elapsedMs = performance.now() - t0;
      assert.ok(
        elapsedMs >= 50 && elapsedMs < 1_200,
        `Date.now 역행 중에도 단조 예산(60ms)을 준수해 holder2(1500ms)·기본 busy_timeout(5000ms) 이전에 종료해야 한다(실측=${elapsedMs.toFixed(1)}ms)`,
      );
      const restored = rawDeleteDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
      assert.equal(restored.timeout, 5_000);
    } finally {
      Date.now = origDateNow;
      rawDeleteDb.close();
      baseStore.close();
      await new Promise<void>((res) => {
        if (holder2.exitCode !== null) res();
        else holder2.once('exit', () => res());
      });
    }
  } finally {
    Date.now = origDateNow;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#386-4 [일반 table 대상 CREATE TEMP TRIGGER ... INSTEAD OF ... 조기 409 차단]: 명시·생략 스키마 모두 백업 및 임시 재구축 테이블 생성 전에 409로 Fail-Closed 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue386-instead-of-table-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const auxViewPath = join(dir, 'instead-aux-view.sqlite');
    const auxTablePath = join(dir, 'instead-aux-table.sqlite');

    const auxViewDb = new DatabaseSync(auxViewPath);
    auxViewDb.exec(`
      CREATE TABLE base_rows (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
      CREATE VIEW swap_target AS SELECT id, val FROM base_rows;
    `);
    auxViewDb.close();

    const auxTblDb = new DatabaseSync(auxTablePath);
    auxTblDb.exec('CREATE TABLE swap_target (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
    auxTblDb.close();

    // 1) 명시 스키마(ON aux.swap_target): 뷰 대상 INSTEAD OF TEMP 트리거 등록 -> DETACH -> 일반 테이블 swap_target을 가진 aux 재ATTACH
    const explicitDbPath = join(dir, 'instead-explicit-table.sqlite');
    const seedExplicit = createLegacyTypelessResearchDb(explicitDbPath);
    seedExplicit.exec(`
      INSERT INTO main.research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-386-4a', 'research', 'trend_following', 1, '{}', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
    `);
    seedExplicit.close();

    let createdMigrationTableExplicit = false;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: explicitDbPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(auxViewPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_instead_on_regular_tbl INSTEAD OF INSERT ON aux.swap_target
                BEGIN
                  INSERT INTO temp_log (src) VALUES (NEW.val);
                END;
                DETACH DATABASE aux;
              `);
              db.prepare('ATTACH DATABASE ? AS aux').run(auxTablePath);
              db.setAuthorizer((code, arg1) => {
                if (code === sqliteConstants.SQLITE_CREATE_TABLE && arg1 === 'research_genomes_new') {
                  createdMigrationTableExplicit = true;
                }
                return sqliteConstants.SQLITE_OK;
              });
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER' &&
        err.message.includes('INSTEAD OF') &&
        err.message.includes('일반 테이블'),
    );
    assert.equal(
      createdMigrationTableExplicit,
      false,
      '명시 스키마 일반 table 대상 INSTEAD OF TEMP 트리거는 research_genomes_new 생성 전에 조기 409 차단되어야 한다',
    );
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('instead-explicit-table.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
    );

    // 2) 생략 스키마(ON swap_target): aux 뷰 기준으로 INSTEAD OF TEMP 트리거 생성 -> DETACH aux -> main.swap_target 일반 테이블만 존재
    const unqualDbPath = join(dir, 'instead-unqual-table.sqlite');
    const seedUnqual = createLegacyTypelessResearchDb(unqualDbPath);
    seedUnqual.exec(`
      INSERT INTO main.research_genomes (
        genome_id, parent_genome_id, lineage_id, stage, family, unconstrained,
        genome_json, created_at, updated_at
      ) VALUES ('000593', NULL, 'lin-386-4b', 'research', 'trend_following', 1, '{}', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z');
    `);
    seedUnqual.close();

    let createdMigrationTableUnqual = false;
    assert.throws(
      () =>
        createResearchStoreForTesting(
          {
            researchDbPath: unqualDbPath,
            workspaceDbPath: wsPath,
            seedsDir: emptySeedsDir,
          },
          {
            configureDatabase(db) {
              db.prepare('ATTACH DATABASE ? AS aux').run(auxViewPath);
              db.exec(`
                CREATE TEMP TABLE temp_log (src TEXT NOT NULL);
                CREATE TEMP TRIGGER tr_instead_unqual_tbl INSTEAD OF INSERT ON swap_target
                BEGIN
                  INSERT INTO temp_log (src) VALUES (NEW.val);
                END;
                DETACH DATABASE aux;
                CREATE TABLE main.swap_target (id INTEGER PRIMARY KEY, val TEXT NOT NULL);
              `);
              db.setAuthorizer((code, arg1) => {
                if (code === sqliteConstants.SQLITE_CREATE_TABLE && arg1 === 'research_genomes_new') {
                  createdMigrationTableUnqual = true;
                }
                return sqliteConstants.SQLITE_OK;
              });
            },
          },
        ),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'SCHEMA_MIGRATION_AMBIGUOUS_TEMP_TRIGGER' &&
        err.message.includes('INSTEAD OF') &&
        err.message.includes('일반 테이블'),
    );
    assert.equal(createdMigrationTableUnqual, false);
    assert.deepEqual(
      readdirSync(dir).filter(
        (f) => f.startsWith('instead-unqual-table.sqlite') && (f.includes('.bak') || f.includes('.stage-')),
      ),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#386-5a [비-부팅 런타임 일반 쿼리 경로 main. 스키마 수식 통일]: 8대 연구 테이블 전체에 동명 비호환 TEMP 테이블이 공존해도 런타임 CRUD·집계·원장 임포트가 main.*만 참조한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-issue386-runtime-main-schema-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'runtime-main.sqlite');

  let capturedDb: DatabaseSync | null = null;
  const store = createResearchStoreForTesting(
    {
      researchDbPath: dbPath,
      workspaceDbPath: wsPath,
    },
    {
      configureDatabase(db) {
        capturedDb = db;
      },
    },
  );

  try {
    assert.ok(capturedDb !== null);
    const db = capturedDb as DatabaseSync;

    // 부팅 이후 동일 연결에 8대 테이블 모두 비호환 단일 컬럼(poison_only)을 가진 동명 TEMP 테이블로 섀도잉
    const shadowedTables = [
      'research_genomes',
      'research_runs',
      'research_trials',
      'research_run_events',
      'research_arena_sessions',
      'research_candidates',
      'corporate_action_events',
      'corporate_action_ledger_versions',
    ] as const;
    for (const tbl of shadowedTables) {
      db.exec(`CREATE TEMP TABLE ${tbl} (poison_only INTEGER NOT NULL); INSERT INTO temp.${tbl} VALUES (999);`);
    }

    // 1) 게놈 조회·목록·신규 저장
    const baseline = store.getGenomeOrThrow(DEFAULT_BASELINE_GENOME_ID);
    assert.equal(baseline.genomeId, DEFAULT_BASELINE_GENOME_ID);
    const listedGenomes = store.listGenomes({ limit: 10 });
    assert.ok(listedGenomes.length >= 1);

    const draftGenome = structuredClone(baseline.genome) as unknown as Record<string, any>;
    delete draftGenome.id;
    draftGenome.parentId = baseline.genomeId;
    draftGenome.parents = [baseline.genomeId];
    draftGenome.execution = {
      ...baseline.genome.execution,
      rebalanceDays: (baseline.genome.execution.rebalanceDays ?? 1) + 2,
    };
    draftGenome.provenance = {
      ...baseline.genome.provenance,
      notes: 'runtime-main-schema-check',
    };
    const savedGenome = store.saveGenome({
      rawGenome: draftGenome,
      parentGenomeId: baseline.genomeId,
    });
    assert.equal(store.listChildGenomes(baseline.genomeId).some((g) => g.genomeId === savedGenome.genomeId), true);

    // 2) 라운드 생성·임대·시행 등록·이벤트·취소
    const { run } = store.createOrReplayRun({
      idempotencyKey: 'idem-386-main-schema',
      requestHash: 'hash-386-main-schema',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-386',
      seed: 'seed-386',
      mode: 'evolution',
      budgetPreset: 'quick',
      parentGenomeId: baseline.genomeId,
      lineageId: baseline.lineageId,
      config: {},
    });
    const leased = store.acquireRunLease(run.id, 60_000);
    assert.equal(leased?.state, 'running');
    assert.equal(
      store.renewRunLease({ runId: run.id, fencingToken: leased!.fencingToken }),
      true,
    );

    const reg = store.registerTrialBeforeEval({
      runId: run.id,
      fencingToken: leased!.fencingToken,
      iteration: 1,
      trialKey: 'tk-386-1',
      lineageId: baseline.lineageId,
      genome: savedGenome.genome,
      genomeId: savedGenome.genomeId,
      parentGenomeId: baseline.genomeId,
      family: savedGenome.family,
      unconstrained: savedGenome.unconstrained,
    });
    assert.equal(reg.allowed, true);
    assert.equal(store.countCumulativeTrials(), 1);
    assert.equal(store.listTrialsForRun(run.id).length, 1);
    assert.ok(store.listRunEventsAfter(run.id, 0).events.length >= 2);
    assert.equal(store.listRuns({ state: 'running' }).length, 1);

    // 3) Arena 세션 & Candidate CRUD
    const nowIso = '2026-12-07T08:00:00.000Z';
    store.createArenaSession({
      id: 'arena-386-main',
      datasetId: 'synthetic-regime-benchmark',
      datasetKind: 'synthetic_regime_benchmark',
      datasetSha: 'sha-386',
      speedMode: 'batch',
      state: 'running',
      revision: 1,
      tapeCursor: 0,
      totalBars: 50,
      haltedAtSeq: null,
      finalLedgerHash: null,
      genomeIds: [baseline.genomeId],
      standings: [],
      telemetry: {},
      events: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    assert.equal(store.listArenaSessions({ state: 'running' }).length, 1);

    store.insertCandidate({
      id: 'cand-386-main',
      runId: run.id,
      genomeId: savedGenome.genomeId,
      artifactHash: 'art-386',
      eligible: false,
      recommendedStage: 'research',
      primaryReason: 'SYNTHETIC_NOT_PROMOTABLE',
      reasons: ['SYNTHETIC_NOT_PROMOTABLE'],
      compatibleContractDto: null,
      evidence: {},
      createdAt: nowIso,
    });
    assert.equal(store.listCandidates({ eligible: false }).length, 1);

    // 4) 기업행위 원장 임포트·조회
    const docSha = 'a'.repeat(64);
    const evDraft = {
      code: '005930',
      eventType: 'split' as const,
      announceDate: '2024-04-01',
      exDate: '2024-04-15',
      ratioNum: 1,
      ratioDen: 5,
      sourceKind: 'dart' as const,
      sourceUrl: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20240401000001',
      sourceDocSha256: docSha,
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
    };
    const importRes = store.importCorporateActions({
      ruleVersion: CORPORATE_ACTION_RULE_VERSION,
      events: [
        {
          ...evDraft,
          eventId: deriveDeterministicCorporateActionEventId(evDraft),
        },
      ],
      coverage: {
        symbols: [
          {
            code: '005930',
            fromDate: '2024-01-01',
            toDate: '2024-12-31',
          },
        ],
      },
    });
    assert.equal(importRes.insertedCount, 1);
    assert.equal(store.listCorporateActionEvents({ code: '005930' }).length, 1);
    assert.equal(store.listCorporateActionLedgerVersions().length, 1);

    // 5) Overview 집계 및 TEMP 테이블 무오염 확인
    const counts = store.getOverviewCounts();
    assert.equal(counts.runs, 1);
    assert.equal(counts.trialsCumulative, 1);
    assert.equal(counts.arenaSessions, 1);
    assert.equal(counts.candidates, 1);

    store.cancelRun(run.id);
    assert.equal(store.getRunOrThrow(run.id).state, 'cancelled');

    for (const tbl of shadowedTables) {
      const tempRows = (
        db.prepare(`SELECT poison_only FROM temp.${tbl}`).all() as Array<{
          poison_only: number;
        }>
      ).map((r) => r.poison_only);
      assert.deepEqual(
        tempRows,
        [999],
        `temp.${tbl} 섀도 테이블이 런타임 쿼리에 의해 읽히거나 변조되어서는 안 된다`,
      );
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#393-R2-m1 [tightenRegularSqliteFileMode 재생성 경합 chmod 재시도 & 상한 초과 차단]: ENOENT 직후 새 정규 파일 재생성 시 0o600 재강화하고 상한 초과 시 409로 0o644 방치를 차단한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-pr393-m1-tighten-retry-'));
  const prevUmask = process.umask(0o022);

  try {
    // 1) 1회 재생성 경합: 1차 chmod 직전 파일 소멸(ENOENT) 직후 새 정규 파일(0o644) 재생성 -> 재시도에서 0o600 강화 성공
    const recreateOncePath = join(dir, 'recreate-once.sqlite-wal');
    writeFileSync(recreateOncePath, 'v1', { mode: 0o644 });
    let onceChmodCalls = 0;
    tightenRegularSqliteFileMode(recreateOncePath, {
      lstatSync,
      chmodSync: ((targetPath, mode) => {
        onceChmodCalls += 1;
        if (onceChmodCalls === 1) {
          unlinkSync(targetPath);
          writeFileSync(targetPath, 'v2-recreated', { mode: 0o644 });
          throw Object.assign(new Error('ENOENT: simulated unlink before chmod'), {
            code: 'ENOENT',
          });
        }
        chmodSync(targetPath, mode);
      }) as typeof chmodSync,
    });
    assert.equal(onceChmodCalls, 2);
    assert.equal(
      statSync(recreateOncePath).mode & 0o777,
      0o600,
      '1회 재생성 경합 후 재시도로 최종 파일 권한이 0o600이어야 한다',
    );

    // 2) 2회 연속 재생성 경합(재시도 상한 2회 이내): 3차 chmod에서 0o600 강화 성공
    const recreateTwicePath = join(dir, 'recreate-twice.sqlite-wal');
    writeFileSync(recreateTwicePath, 'v1', { mode: 0o644 });
    let twiceChmodCalls = 0;
    tightenRegularSqliteFileMode(recreateTwicePath, {
      lstatSync,
      chmodSync: ((targetPath, mode) => {
        twiceChmodCalls += 1;
        if (twiceChmodCalls <= 2) {
          unlinkSync(targetPath);
          writeFileSync(targetPath, `v-recreated-${twiceChmodCalls}`, { mode: 0o644 });
          throw Object.assign(new Error('ENOENT: simulated race'), { code: 'ENOENT' });
        }
        chmodSync(targetPath, mode);
      }) as typeof chmodSync,
    });
    assert.equal(twiceChmodCalls, 3);
    assert.equal(statSync(recreateTwicePath).mode & 0o777, 0o600);

    // 3) 상한(2회 재시도 = 총 3회 시도) 초과 지속 경합: 0o644 무음 방치 대신 409 INVALID_DB_PATH 예외 발생
    const endlessRacePath = join(dir, 'recreate-endless.sqlite-wal');
    writeFileSync(endlessRacePath, 'v1', { mode: 0o644 });
    let endlessChmodCalls = 0;
    assert.throws(
      () =>
        tightenRegularSqliteFileMode(endlessRacePath, {
          lstatSync,
          chmodSync: ((targetPath) => {
            endlessChmodCalls += 1;
            unlinkSync(targetPath);
            writeFileSync(targetPath, `v-endless-${endlessChmodCalls}`, { mode: 0o644 });
            throw Object.assign(new Error('ENOENT: persistent race'), { code: 'ENOENT' });
          }) as typeof chmodSync,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'INVALID_DB_PATH',
    );
    assert.equal(endlessChmodCalls, 3);

    // 4) 재시도 도중 깨진 심볼릭 링크 또는 디렉터리(비정규 파일)로 치환된 경우에도 즉시 409 INVALID_DB_PATH 차단
    const retryDanglingPath = join(dir, 'retry-dangling.sqlite-journal');
    writeFileSync(retryDanglingPath, 'v1', { mode: 0o644 });
    let retryDanglingCalls = 0;
    assert.throws(
      () =>
        tightenRegularSqliteFileMode(retryDanglingPath, {
          lstatSync,
          chmodSync: ((targetPath, mode) => {
            retryDanglingCalls += 1;
            if (retryDanglingCalls === 1) {
              unlinkSync(targetPath);
              writeFileSync(targetPath, 'v2-regular', { mode: 0o644 });
              throw Object.assign(new Error('ENOENT: race 1'), { code: 'ENOENT' });
            }
            unlinkSync(targetPath);
            symlinkSync(join(dir, 'missing-target-on-retry'), targetPath);
            chmodSync(targetPath, mode);
          }) as typeof chmodSync,
        }),
      (err: unknown) =>
        err instanceof ResearchHttpError &&
        err.status === 409 &&
        err.code === 'INVALID_DB_PATH',
    );
    assert.equal(retryDanglingCalls, 2);
  } finally {
    process.umask(prevUmask);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#393-R2-m4 [ensureWalJournalMode 비유한 budgetMs · monotonicNow 방어]: NaN/Infinity 입력에서도 Atomics.wait 무한 대기 없이 안전 폴백·즉시 만료하고 busy_timeout=5000을 복원한다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-pr393-m4-wal-nonfinite-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'wal-guard.sqlite');
  const emptySeedsDir = join(dir, 'empty-seeds');
  mkdirSync(emptySeedsDir, { recursive: true });

  try {
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (id INT);');
    seedDb.close();

    const baseStore = new ResearchStore({
      researchDbPath: ':memory:',
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
    });
    const ensureFn = (
      baseStore as unknown as {
        ensureWalJournalMode: (budgetMs?: number, monotonicNow?: () => number) => void;
      }
    ).ensureWalJournalMode;

    const targetDb = new DatabaseSync(dbPath);
    const lockHolder = new DatabaseSync(dbPath);
    lockHolder.exec('BEGIN IMMEDIATE; INSERT INTO t VALUES (1);');

    try {
      const rebound = { researchDbPath: dbPath, db: targetDb };

      // 1) monotonicNow()가 초기 또는 에러 직후 NaN / ±Infinity를 반환해도 Atomics.wait(..., NaN) 영구 블로킹 없이 즉시 종료
      const badClocks: ReadonlyArray<{ label: string; clock: () => number }> = [
        { label: '항상 NaN', clock: () => Number.NaN },
        { label: '항상 +Infinity', clock: () => Number.POSITIVE_INFINITY },
        { label: '항상 -Infinity', clock: () => Number.NEGATIVE_INFINITY },
        {
          label: '초기 유한 -> 루프 중 NaN',
          clock: (() => {
            let calls = 0;
            return () => {
              calls += 1;
              return calls <= 2 ? 1_000 : Number.NaN;
            };
          })(),
        },
        {
          label: '오버플로(1e308 -> -1e308)',
          clock: (() => {
            let calls = 0;
            return () => {
              calls += 1;
              return calls === 1 ? 1e308 : -1e308;
            };
          })(),
        },
        { label: '[#393 n5] 고정 상수 시계(0)', clock: () => 0 },
        { label: '[#393 n5] 고정 상수 시계(1000)', clock: () => 1_000 },
        { label: '[#393 n5] 고정 유닉스 상수 시계(1700000000000)', clock: () => 1_700_000_000_000 },
        { label: '[#393 n5] 음수 시계(-50)', clock: () => -50 },
        {
          label: '[#393 n5] 역행 비단조 시계(1000 -> 999)',
          clock: (() => {
            let calls = 0;
            return () => {
              calls += 1;
              return calls <= 2 ? 1_000 : 999;
            };
          })(),
        },
        {
          label: '[#393 n5] 예외 throw 시계',
          clock: () => {
            throw new Error('broken injected clock');
          },
        },
      ];

      for (const item of badClocks) {
        const t0 = performance.now();
        assert.throws(
          () => ensureFn.call(rebound, 500, item.clock),
          (err: { errcode?: number; message?: string }) =>
            err?.errcode === 5 || /locked|busy/i.test(String(err?.message ?? '')),
          `비유한 monotonicNow(${item.label}) 시 즉시 SQLITE_BUSY로 Fail-Closed 종료해야 한다`,
        );
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 250, `${item.label}: 무한 대기 없이 신속히 종료해야 한다(${elapsed.toFixed(1)}ms)`);
        const restored = targetDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
        assert.equal(restored.timeout, 5_000);
      }

      // 2) budgetMs가 NaN / +Infinity / -Infinity이면 DEFAULT_SYNC_BUSY_TIMEOUT_MS(5000ms)로 안전 폴백(무한 루프 차단)
      for (const badBudget of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        let syntheticNow = 0;
        let clockReads = 0;
        const steppingClock = () => {
          clockReads += 1;
          // startMs=0, 1차 시도 후 +2600ms(재시도 1회, waitMs<=53ms), 2차 시도 후 +5200ms(5000ms 예산 만료)
          if (clockReads >= 3) {
            syntheticNow += 2_600;
          }
          return syntheticNow;
        };
        const t0 = performance.now();
        assert.throws(
          () => ensureFn.call(rebound, badBudget, steppingClock),
          (err: { errcode?: number; message?: string }) =>
            err?.errcode === 5 || /locked|busy/i.test(String(err?.message ?? '')),
        );
        const elapsed = performance.now() - t0;
        assert.ok(
          clockReads >= 4 && elapsed < 1_000,
          `비유한 budgetMs(${String(badBudget)})는 5000ms 기본 예산으로 폴백해 유한 재시도 후 종료해야 한다(reads=${clockReads}, elapsed=${elapsed.toFixed(1)}ms)`,
        );
        const restored = targetDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
        assert.equal(restored.timeout, 5_000);
      }

      // 3) [#393 n5] 0.001ms씩만 미세 증가하는 병적 모의 시계도 누적 Atomics.wait 하한으로 예산 내 유한 종료
      {
        let microNow = 100;
        const t0 = performance.now();
        assert.throws(
          () =>
            ensureFn.call(rebound, 60, () => {
              microNow += 0.001;
              return microNow;
            }),
          (err: { errcode?: number; message?: string }) =>
            err?.errcode === 5 || /locked|busy/i.test(String(err?.message ?? '')),
        );
        const elapsed = performance.now() - t0;
        assert.ok(elapsed < 400, `미세 증가 시계도 누적 대기 하한으로 신속히 종료해야 한다(${elapsed.toFixed(1)}ms)`);
        const restored = targetDb.prepare('PRAGMA busy_timeout').get() as { timeout?: number };
        assert.equal(restored.timeout, 5_000);
      }
    } finally {
      lockHolder.exec('ROLLBACK;');
      lockHolder.close();
      targetDb.close();
      baseStore.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#393-R2-m5 [DDL 검증기 수직 탭(\\u000B)·다중 문장·빈 VIEW·INDEX/TRIGGER 본문 및 ON 스키마 규칙 강화]: 프로젝트 실제 DDL 전수 node:sqlite 통과 및 공격·비문 DDL 전수 차단', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1b-pr393-m5-ddl-hardening-'));
  const wsPath = join(dir, 'workspace.sqlite');
  const dbPath = join(dir, 'real-catalog.sqlite');

  try {
    // 1) 수직 탭(\u000B, \v): SQLite 3 sqlite3Isspace와 일치하게 tokenizeSqliteSql은 unknown 토큰을 생성하고 두 DDL 검증기는 즉시 거부
    assert.equal(
      tokenizeSqliteSql('CREATE\u000BVIEW v AS SELECT 1').some((t) => t.kind === 'unknown'),
      true,
      '수직 탭(\\u000B)은 SQLite lexer와 동일하게 공백이 아닌 unknown 토큰으로 분류되어야 한다',
    );
    assert.equal(
      tokenizeSqliteSql('CREATE\fVIEW v AS SELECT 1').some((t) => t.kind === 'unknown'),
      false,
      '폼 피드(\\f, \\u000C)는 SQLite sqlite3Isspace 공백으로 정상 허용되어야 한다',
    );
    for (const vTabSql of [
      'CREATE\u000BVIEW v AS SELECT 1',
      'CREATE VIEW v\u000B AS SELECT 1',
      "CREATE VIEW v AS SELECT 'a\u000Bb'",
      'CREATE TRIGGER tr\u000B AFTER INSERT ON sig BEGIN SELECT 1; END',
      'CREATE INDEX idx\u000B ON sig(id)',
    ]) {
      assert.throws(
        () => ensureMainQualifiedCreateSql(vTabSql, vTabSql.includes('INDEX') ? 'index' : vTabSql.includes('TRIGGER') ? 'trigger' : 'view'),
        (err: unknown) =>
          err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
      );
      if (!vTabSql.includes('INDEX')) {
        assert.throws(
          () => ensureTempCreateSql(vTabSql, vTabSql.includes('TRIGGER') ? 'trigger' : 'view'),
          (err: unknown) =>
            err instanceof ResearchHttpError && err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        );
      }
    }

    // 2) 정상 프로젝트 카탈로그(ResearchStore 실제 생성 트리거 6종 + 인덱스 전수) 및 복합 CASE...END/다중 문장 TRIGGER 본문 node:sqlite 통과 확인
    const realStore = new ResearchStore({ researchDbPath: dbPath, workspaceDbPath: wsPath });
    realStore.close();

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    let projectTriggers: Array<{ name: string; sql: string }> = [];
    let projectIndexes: Array<{ name: string; sql: string }> = [];
    try {
      projectTriggers = inspectDb
        .prepare("SELECT name, sql FROM main.sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL")
        .all() as Array<{ name: string; sql: string }>;
      projectIndexes = inspectDb
        .prepare("SELECT name, sql FROM main.sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
        .all() as Array<{ name: string; sql: string }>;
    } finally {
      inspectDb.close();
    }
    assert.equal(projectTriggers.length, 6, '기업행위 append-only 트리거 6종이 모두 조회되어야 한다');
    assert.ok(projectIndexes.length >= 7, '연구 저장소 보조 인덱스들이 모두 조회되어야 한다');

    const sandboxDb = new DatabaseSync(':memory:');
    try {
      sandboxDb.exec(`
        CREATE TABLE research_runs (id TEXT, state TEXT, created_at TEXT);
        CREATE TABLE research_run_events (run_id TEXT, seq INT);
        CREATE TABLE research_trials (run_id TEXT, trial_key TEXT, dataset_family TEXT, created_at TEXT);
        CREATE TABLE research_genomes (lineage_id TEXT, created_at TEXT);
        CREATE TABLE research_candidates (run_id TEXT, created_at TEXT);
        CREATE TABLE corporate_action_ledger_versions (version INT);
        CREATE TABLE corporate_action_events (
          event_id TEXT, code TEXT, ex_date TEXT, event_type TEXT,
          source_doc_sha256 TEXT, supersedes_event_id TEXT
        );
        CREATE TABLE sig (id INT, val TEXT, "end" INT);
        CREATE TABLE audit_log (msg TEXT);
      `);

      for (const trg of projectTriggers) {
        const rewrittenMain = ensureMainQualifiedCreateSql(trg.sql, 'trigger');
        sandboxDb.exec(rewrittenMain);
        const rewrittenTemp = ensureTempCreateSql(
          trg.sql.replace(trg.name, `tmp_${trg.name}`),
          'trigger',
        );
        sandboxDb.exec(rewrittenTemp);
      }
      for (const idx of projectIndexes) {
        const rewrittenIdx = ensureMainQualifiedCreateSql(idx.sql, 'index');
        sandboxDb.exec(rewrittenIdx);
      }

      // 단일 후행 ';', TRIGGER BEGIN...;...END 다중 내부 문장, 중첩 CASE...END, WHEN CASE...END, 문자열 내 '; END;', 컬럼명 .end / AS end 모두 통과 및 node:sqlite 실행 성공
      const validComplexDdls: ReadonlyArray<{
        kind: 'view' | 'trigger' | 'index';
        sql: string;
        alsoTemp: boolean;
      }> = [
        {
          kind: 'view',
          sql: "CREATE\fVIEW v_case AS WITH cte(x) AS (SELECT 1) SELECT CASE WHEN x = 1 THEN 'a;b' ELSE 'c' END AS end FROM cte;",
          alsoTemp: true,
        },
        {
          kind: 'view',
          sql: 'CREATE VIEW v_values(c1, c2) AS VALUES (1, 2);',
          alsoTemp: true,
        },
        {
          kind: 'index',
          sql: 'CREATE UNIQUE INDEX idx_partial_case ON sig((CASE WHEN id > 0 THEN id ELSE 0 END)) WHERE id IS NOT NULL;',
          alsoTemp: false,
        },
        {
          kind: 'trigger',
          sql: `CREATE TRIGGER tr_complex_case
            AFTER INSERT ON sig
            FOR EACH ROW
            WHEN CASE WHEN NEW.id > 0 THEN (CASE WHEN NEW.id > 10 THEN 2 ELSE 1 END) ELSE 0 END >= 1
            BEGIN
              INSERT INTO audit_log (msg) VALUES (
                CASE WHEN NEW.id = 1 THEN CASE WHEN 1 THEN 'inner; END; DROP TABLE sig;' END ELSE 'other' END
              );
              UPDATE sig SET val = 'ok' WHERE id = NEW.id AND sig.end IS NULL;
              SELECT 1 AS end;
            END;`,
          alsoTemp: true,
        },
      ];

      for (const item of validComplexDdls) {
        const mainSql = ensureMainQualifiedCreateSql(item.sql, item.kind);
        sandboxDb.exec(mainSql);
        if (item.alsoTemp && item.kind !== 'index') {
          const tempInput = item.sql.replace(/\b(v_case|v_values|tr_complex_case)\b/, 'tmp_$1');
          const tempSql = ensureTempCreateSql(tempInput, item.kind);
          sandboxDb.exec(tempSql);
        }
      }
    } finally {
      sandboxDb.close();
    }

    // 3) 공격·잘못된 DDL 구문 거부 검증 (다중 문장 세미콜론, 빈 VIEW AS ;, INDEX ON main.t / '(' 누락, TRIGGER BEGIN...END 누락 및 main TRIGGER ON 한정자)
    const rejectedMainDdls: ReadonlyArray<{
      kind: 'view' | 'trigger' | 'index';
      sql: string;
      reason: string;
    }> = [
      { kind: 'view', sql: 'CREATE VIEW v_empty_semi AS ;', reason: 'VIEW AS ; 빈 본문' },
      { kind: 'view', sql: 'CREATE VIEW v_double_semi AS SELECT 1;;', reason: 'VIEW 이중 후행 세미콜론' },
      { kind: 'view', sql: 'CREATE VIEW v_inj AS SELECT 1; DROP TABLE research_genomes;', reason: 'VIEW 다중 문장 주입' },
      { kind: 'view', sql: 'CREATE VIEW v_unclosed_case AS SELECT CASE WHEN 1 THEN 2;', reason: 'VIEW 미종결 CASE' },
      { kind: 'view', sql: 'CREATE VIEW v_bad_starter AS (SELECT 1);', reason: 'SQLite 비허용 VIEW AS (SELECT ...)' },
      { kind: 'index', sql: 'CREATE INDEX idx_qual_tbl ON main.sig(id)', reason: 'SQLite 금지 INDEX ON main.table' },
      { kind: 'index', sql: 'CREATE UNIQUE INDEX idx_aux_tbl ON aux.sig(id)', reason: 'SQLite 금지 INDEX ON aux.table' },
      { kind: 'index', sql: 'CREATE INDEX idx_no_paren ON sig', reason: 'INDEX 컬럼 괄호 누락' },
      { kind: 'index', sql: 'CREATE INDEX idx_no_paren_semi ON sig;', reason: 'INDEX 컬럼 괄호 누락 + 세미콜론' },
      { kind: 'index', sql: 'CREATE INDEX idx_empty_paren ON sig()', reason: 'INDEX 빈 컬럼 괄호' },
      { kind: 'index', sql: 'CREATE INDEX idx_inj ON sig(id); DROP TABLE sig;', reason: 'INDEX 다중 문장 주입' },
      { kind: 'index', sql: 'CREATE INDEX idx_bad_tail ON sig(id) ORDER BY id', reason: 'INDEX 비허용 후행 절' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_no_body AFTER INSERT ON sig', reason: 'TRIGGER BEGIN...END 누락' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_empty_body AFTER INSERT ON sig BEGIN END;', reason: 'TRIGGER 빈 BEGIN END' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_no_stmt_semi AFTER INSERT ON sig BEGIN SELECT 1 END', reason: 'TRIGGER 내부 문장 세미콜론 누락' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_nested_begin AFTER INSERT ON sig BEGIN BEGIN SELECT 1; END; END;', reason: 'TRIGGER 중첩 BEGIN' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_drop_inside AFTER INSERT ON sig BEGIN DROP TABLE sig; END;', reason: 'TRIGGER 내부 DDL(DROP) 금지' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_inj AFTER INSERT ON sig BEGIN SELECT 1; END; DROP TABLE sig;', reason: 'TRIGGER END 이후 다중 문장 주입' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_double_semi AFTER INSERT ON sig BEGIN SELECT 1; END;;', reason: 'TRIGGER 이중 후행 세미콜론' },
      { kind: 'trigger', sql: 'CREATE TRIGGER main.tr_aux AFTER INSERT ON aux.sig BEGIN SELECT 1; END', reason: '영속 TRIGGER ON aux.table 금지' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_temp_on AFTER INSERT ON temp.sig BEGIN SELECT 1; END', reason: '영속 TRIGGER ON temp.table 금지' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_main_on AFTER INSERT ON main.sig BEGIN SELECT 1; END', reason: '영속 TRIGGER ON main.table 한정 금지' },
      { kind: 'trigger', sql: 'CREATE TRIGGER tr_for_stmt AFTER INSERT ON sig FOR EACH STATEMENT BEGIN SELECT 1; END', reason: 'FOR EACH STATEMENT 금지' },
    ];

    for (const item of rejectedMainDdls) {
      assert.throws(
        () => ensureMainQualifiedCreateSql(item.sql, item.kind),
        (err: unknown) =>
          err instanceof ResearchHttpError &&
          err.status === 500 &&
          err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `ensureMainQualifiedCreateSql 거부 필요(${item.reason}): ${item.sql}`,
      );
    }

    const rejectedTempDdls: ReadonlyArray<{
      kind: 'view' | 'trigger';
      sql: string;
      reason: string;
    }> = [
      { kind: 'view', sql: 'CREATE TEMP VIEW v_empty_semi AS ;', reason: 'TEMP VIEW AS ; 빈 본문' },
      { kind: 'view', sql: 'CREATE VIEW v_empty_semi AS ;', reason: 'VIEW->TEMP VIEW AS ; 빈 본문' },
      { kind: 'view', sql: 'CREATE TEMP VIEW v_inj AS SELECT 1; DROP TABLE sig;', reason: 'TEMP VIEW 다중 문장 주입' },
      { kind: 'trigger', sql: 'CREATE TEMP TRIGGER tr_no_body AFTER INSERT ON sig', reason: 'TEMP TRIGGER BEGIN...END 누락' },
      { kind: 'trigger', sql: 'CREATE TEMP TRIGGER tr_empty_body AFTER INSERT ON sig BEGIN END', reason: 'TEMP TRIGGER 빈 BEGIN END' },
      { kind: 'trigger', sql: 'CREATE TEMP TRIGGER tr_no_semi AFTER INSERT ON sig BEGIN SELECT 1 END', reason: 'TEMP TRIGGER 문장 세미콜론 누락' },
      { kind: 'trigger', sql: 'CREATE TEMP TRIGGER tr_inj AFTER INSERT ON sig BEGIN SELECT 1; END; DROP TABLE sig;', reason: 'TEMP TRIGGER END 이후 다중 문장 주입' },
      { kind: 'trigger', sql: 'CREATE TEMP TRIGGER tr_3dot AFTER INSERT ON a.b.c BEGIN SELECT 1; END', reason: 'TEMP TRIGGER 3단계 ON a.b.c 구문 오류' },
    ];

    for (const item of rejectedTempDdls) {
      assert.throws(
        () => ensureTempCreateSql(item.sql, item.kind),
        (err: unknown) =>
          err instanceof ResearchHttpError &&
          err.status === 500 &&
          err.code === 'SCHEMA_MIGRATION_UNSUPPORTED_DEPENDENCY',
        `ensureTempCreateSql 거부 필요(${item.reason}): ${item.sql}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
