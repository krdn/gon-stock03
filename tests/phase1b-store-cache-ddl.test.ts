import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { get as httpGet } from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, constants as sqliteConstants } from 'node:sqlite';
import { test } from 'node:test';
import { KisClient } from '../server/kis.ts';
import { ResearchStore } from '../server/research/research-store.ts';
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
    const reopenedStore = new ResearchStore({
      researchDbPath: resPath,
      workspaceDbPath: wsPath,
      seedsDir: emptySeedsDir,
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
    });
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
