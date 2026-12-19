/**
 * 평일 장후 AI Alpha 스코어(`latest-scores.json`) 자동 갱신 격리 단위·통합 테스트.
 *
 * - 외부 네트워크, 실제 KIS, 실제 호스트 파일(`~/.local/share/gon-stock03/`, `~/.config/systemd/user/`,
 *   `workspace.sqlite`, `research.sqlite`)에 일절 접촉하지 않는다.
 * - 검증 범위:
 *   1. 비개장일(주말·KRX 공휴일) 및 장마감 버퍼 이전 0-비용 안전 스킵
 *   2. 당일 `asOfDate` 유효 산출 완료 시 멱등 스킵 및 `--force` 재실행·`--dry-run` 무변이 검증
 *   3. 추론·피처·웨어하우스·Holdout 봉인 검증 실패 시 기존 유효 `latest-scores.json` 바이트 단위 무훼손 유지
 *   4. `alpha-warehouse.sqlite` 사전 온라인 스냅샷·무결성 복원 및 라이브 DB(`workspace.sqlite`/`research.sqlite`) 차단
 *   5. 정상 시 원자적 교체(`tmp + fsync + rename`, 잔존 `.tmp` 0건) 및 실제 루프백 HTTP 자기 검증
 *      (`GET /api/research/ai-alpha/latest-scores` 200 + `available: true` + `asOfDate`·`shadowOnly`·`holdoutSealed` 일치)
 *   6. HTTP 자기 검증 실패/불일치(500, `available: false`, `asOfDate` 불일치, `holdoutSealed: false`, 비루프백 Origin) Fail-Closed
 *   7. `deploy/systemd/gon-stock03-ai-alpha-scores.{service,timer}` 정적 검증 및 `gon-stock03-alpha-forward-paper.timer` 무변경 확인
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
  clearAiAlphaStoreCache,
  writeAiAlphaLatestScoresAtomic,
} from '../server/research/ai-alpha-store.ts';
import { AlphaWarehouseStore } from '../server/research/alpha-warehouse-store.ts';
import { createResearchMount } from '../server/research/routes.ts';
import {
  AI_ALPHA_LATEST_SCORES_SCHEMA,
  canonicalizeArtifactBody,
  computeArtifactId,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaLatestScoresSnapshotV1,
} from '../shared/quant/ai-alpha/index.ts';
import {
  DAILY_FEATURES_SCHEMA_VERSION,
  DailyAiAlphaScoresError,
  HOLDOUT_MARKER_FILENAME,
  assertLoopbackApiOrigin,
  createWarehousePreUpdateSnapshot,
  parseUpdateAiAlphaDailyScoresCliArgs,
  restoreWarehouseFromSnapshot,
  runDailyAiAlphaScoresUpdate,
  verifyLatestScoresHttpEndpoint,
  verifySqliteIntegrityReadOnly,
  type DailyAiAlphaFeaturePayload,
  type UpdateAiAlphaDailyScoresCliConfig,
} from '../scripts/update-ai-alpha-daily-scores.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'tests', 'fixtures', 'ai-alpha-golden-sample.json');

interface GoldenFixture {
  readonly artifactRawJson: string;
  readonly artifactId: string;
  readonly asOfDate: string;
  readonly vectors: readonly { readonly features: readonly (number | null)[] }[];
}

function loadGoldenFixture(): GoldenFixture {
  return JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as GoldenFixture;
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createArtifactFile(
  aiAlphaDir: string,
  overrides?: {
    readonly trainedThroughDate?: string;
    readonly holdoutSealed?: boolean;
    readonly minEntry60dMedianAdvWon?: number;
    readonly topK?: number;
    readonly gate1Passed?: boolean;
  },
): { readonly artifactPath: string; readonly artifactId: string; readonly featureNames: string[] } {
  const fixture = loadGoldenFixture();
  const obj = JSON.parse(fixture.artifactRawJson) as Record<string, unknown>;
  if (overrides?.trainedThroughDate) {
    obj.trainedThroughDate = overrides.trainedThroughDate;
  }
  const summary = { ...((obj.oosAuditSummary as Record<string, unknown>) ?? {}) };
  if (overrides?.holdoutSealed !== undefined) {
    summary.holdoutSealed = overrides.holdoutSealed;
  }
  if (overrides?.gate1Passed !== undefined) {
    summary.gate1Passed = overrides.gate1Passed;
  }
  obj.oosAuditSummary = summary;
  const pp = { ...((obj.portfolioPolicy as Record<string, unknown>) ?? {}) };
  if (overrides?.minEntry60dMedianAdvWon !== undefined) {
    pp.minEntry60dMedianAdvWon = overrides.minEntry60dMedianAdvWon;
  }
  if (overrides?.topK !== undefined) {
    pp.topK = overrides.topK;
  }
  obj.portfolioPolicy = pp;
  const artifactId = computeArtifactId(obj);
  const canonicalBody = canonicalizeArtifactBody(obj);
  // canonicalBody는 '{...}' 형태이며 artifactId를 제외한 정규 Python-float JSON이므로 최상위에 artifactId를 삽입한다.
  const serialized = `{"artifactId":${JSON.stringify(artifactId)},${canonicalBody.slice(1)}`;

  const artifactsDir = join(aiAlphaDir, 'artifacts');
  mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
  const artifactPath = join(artifactsDir, 'ai-alpha-v1-krx_stock_s-h20.artifact.json');
  writeFileSync(artifactPath, serialized, { encoding: 'utf8', mode: 0o600 });
  return {
    artifactPath,
    artifactId,
    featureNames: obj.featureNames as string[],
  };
}

function makeSampleFeaturePayload(asOfDate: string): DailyAiAlphaFeaturePayload {
  return {
    schemaVersion: DAILY_FEATURES_SCHEMA_VERSION,
    asOfDate,
    track: 'krx_stock_s',
    normalize: 'rank',
    featureSpecVersion: 'ai-alpha-features-v1',
    featureNames: ['f_mom', 'f_vol', 'f_val', 'f_zero', 'f_reg0', 'f_reg1'],
    rowCount: 4,
    rows: [
      {
        code: '005930',
        halted: false,
        adv60MedianWon: 120_000_000_000,
        features: { f_mom: 0.92, f_vol: 0.15, f_val: 0.75, f_zero: 0.1, f_reg0: -0.4, f_reg1: 0.3 },
      },
      {
        code: '000660',
        halted: false,
        adv60MedianWon: 95_000_000_000,
        features: { f_mom: 0.85, f_vol: 0.22, f_val: 0.6, f_zero: 0.05, f_reg0: -0.4, f_reg1: 0.3 },
      },
      {
        // 유동성 하한(20억) 미달 종목: 스코어 목록에는 포함되나 목표 비중은 0이어야 함
        code: '035420',
        halted: false,
        adv60MedianWon: 500_000_000,
        features: { f_mom: 0.99, f_vol: 0.1, f_val: 0.9, f_zero: 0.0, f_reg0: -0.4, f_reg1: 0.3 },
      },
      {
        // 거래정지 종목: 스코어 목록에는 포함되나 목표 비중은 0이어야 함
        code: '005380',
        halted: true,
        adv60MedianWon: 50_000_000_000,
        features: { f_mom: 0.97, f_vol: 0.12, f_val: 0.88, f_zero: 0.0, f_reg0: -0.4, f_reg1: 0.3 },
      },
    ],
  };
}

function makeExistingValidSnapshot(asOfDate: string, artifactId = 'b'.repeat(64)): AiAlphaLatestScoresSnapshotV1 {
  return {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA,
    asOfDate,
    generatedAt: `${asOfDate}T17:00:05+09:00`,
    track: 'krx_stock_s',
    artifactId,
    datasetDigest: 'a'.repeat(64),
    holdoutSealed: true,
    shadowOnly: true,
    regimeProbs: [0.6, 0.3, 0.1],
    regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
    scores: [
      {
        rank: 1,
        code: '005930',
        name: '삼성전자',
        track: 'krx_stock_s',
        alphaScore: 0.88,
        metaWinProb: 0.62,
        targetWeight: 0.1,
      },
    ],
    tracks: {
      krx_stock_s: {
        trackId: 'krx_stock_s',
        portfolioId: 'ai_alpha_krx_stock_s',
        artifactId,
        datasetDigest: 'a'.repeat(64),
        horizonDays: 20,
        gate1Passed: false,
        status: 'research_only',
        shadowOnly: true,
        regimeProbs: [0.6, 0.3, 0.1],
        regimeLabels: ['상승/저변동', '횡보', '하락/고변동'],
        targetWeights: { '005930': 0.1 },
        scores: [
          {
            rank: 1,
            code: '005930',
            name: '삼성전자',
            track: 'krx_stock_s',
            alphaScore: 0.88,
            metaWinProb: 0.62,
            targetWeight: 0.1,
          },
        ],
      },
    },
  };
}

function makeBaseConfig(
  tmp: string,
  overrides: Partial<UpdateAiAlphaDailyScoresCliConfig> = {},
): UpdateAiAlphaDailyScoresCliConfig {
  const aiAlphaDir = join(tmp, 'ai-alpha');
  return {
    asOfDate: '2026-12-18',
    force: false,
    dryRun: false,
    skipWarehouseUpdate: false,
    skipFundamentals: true,
    skipVerify: false,
    json: true,
    help: false,
    track: 'krx_stock_s',
    warehouseDbPath: join(tmp, 'alpha-warehouse.sqlite'),
    aiAlphaDir,
    artifactPath: join(aiAlphaDir, 'artifacts', 'ai-alpha-v1-krx_stock_s-h20.artifact.json'),
    snapshotDir: join(tmp, 'snapshots'),
    apiOrigin: 'http://127.0.0.1:4304',
    kisLockPath: join(tmp, 'kis.lock'),
    fundamentalsLookbackDays: 14,
    ...overrides,
  };
}

function parseSystemdUnitSections(raw: string): Record<string, Record<string, string[]>> {
  const sections: Record<string, Record<string, string[]>> = {};
  let current = '';
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(line);
    if (secMatch) {
      current = secMatch[1]!;
      sections[current] ??= {};
      continue;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx > 0 && current) {
      const key = line.slice(0, eqIdx).trim();
      const val = line.slice(eqIdx + 1).trim();
      sections[current]![key] ??= [];
      sections[current]![key]!.push(val);
    }
  }
  return sections;
}

// ============================================================================
// 1. 비개장일(주말·KRX 공휴일) 및 장마감 전 0-비용 안전 스킵
// ============================================================================

test('1. 주말·KRX 공휴일·정규장 마감 버퍼 이전에는 외부 호출·DB 오픈·추론 0건으로 안전 스킵한다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-skip-');
  try {
    let externalCalls = 0;
    const failIfCalled = async () => {
      externalCalls += 1;
      throw new Error('0-비용 스킵 경로에서 호출되면 안 됩니다.');
    };

    // (1-a) 토요일 (2026-12-19)
    const logsSat: string[] = [];
    const resSat = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, { asOfDate: '2026-12-19' }),
      now: () => new Date('2026-12-19T17:00:00+09:00'),
      log: (line) => logsSat.push(line),
      updateWarehouseFn: failIfCalled,
      extractFeaturesFn: failIfCalled,
      transport: failIfCalled as unknown as typeof fetch,
    });
    assert.equal(resSat.exitCode, 0);
    assert.equal(resSat.status, 'skipped');
    assert.equal(resSat.reason, 'NON_TRADING_DAY');
    assert.equal(externalCalls, 0);
    assert.ok(logsSat.some((l) => l.includes('NON_TRADING_DAY')));

    // (1-b) KRX 공식 공휴일 (2026-12-25 성탄절 · 금요일)
    const resHoliday = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, { asOfDate: '2026-12-25' }),
      now: () => new Date('2026-12-25T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: failIfCalled,
      extractFeaturesFn: failIfCalled,
      transport: failIfCalled as unknown as typeof fetch,
    });
    assert.equal(resHoliday.exitCode, 0);
    assert.equal(resHoliday.status, 'skipped');
    assert.equal(resHoliday.reason, 'NON_TRADING_DAY');
    assert.equal(externalCalls, 0);

    // (1-c) 평일 개장일(2026-12-18) 정규장 마감+10분 버퍼 이전(15:35 KST)
    const resPreClose = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, { asOfDate: '2026-12-18', force: false }),
      now: () => new Date('2026-12-18T15:35:00+09:00'),
      log: () => {},
      updateWarehouseFn: failIfCalled,
      extractFeaturesFn: failIfCalled,
      transport: failIfCalled as unknown as typeof fetch,
    });
    assert.equal(resPreClose.exitCode, 0);
    assert.equal(resPreClose.status, 'skipped');
    assert.equal(resPreClose.reason, 'BEFORE_MARKET_CLOSE_SETTLE');
    assert.equal(externalCalls, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. 기산출 당일 스코어 멱등 스킵 및 --force / --dry-run 동작
// ============================================================================

test('2. 당일 유효 latest-scores.json이 이미 존재하면 0-비용 멱등 스킵하고 --force/--dry-run이 규약대로 동작한다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-idempotent-');
  try {
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const { artifactPath, artifactId } = createArtifactFile(aiAlphaDir, {
      trainedThroughDate: '2025-10-10',
    });
    const existing = makeExistingValidSnapshot('2026-12-18', artifactId);
    writeAiAlphaLatestScoresAtomic(aiAlphaDir, existing);

    let warehouseCalls = 0;
    let featureCalls = 0;

    // (2-a) 동일 거래일 재실행 (--force 없음) -> 0-비용 멱등 스킵
    const skipRes = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir,
        artifactPath,
        force: false,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => {
        warehouseCalls += 1;
        return { updated: true, preUpdateSnapshotPath: null, coreRunId: 'r1', fundamentalsRunId: null };
      },
      extractFeaturesFn: async () => {
        featureCalls += 1;
        return makeSampleFeaturePayload('2026-12-18');
      },
    });
    assert.equal(skipRes.exitCode, 0);
    assert.equal(skipRes.status, 'skipped');
    assert.equal(skipRes.reason, 'ALREADY_COMPUTED');
    assert.equal(warehouseCalls, 0);
    assert.equal(featureCalls, 0);

    // (2-b) --force --dry-run -> 아티팩트 사전 검증만 통과하고 파일·DB 변이 0건
    const beforeDryBytes = readFileSync(join(aiAlphaDir, 'latest-scores.json'), 'utf8');
    const dryRes = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir,
        artifactPath,
        force: true,
        dryRun: true,
      }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => {
        warehouseCalls += 1;
        return { updated: true, preUpdateSnapshotPath: null, coreRunId: 'r2', fundamentalsRunId: null };
      },
      extractFeaturesFn: async () => {
        featureCalls += 1;
        return makeSampleFeaturePayload('2026-12-18');
      },
    });
    assert.equal(dryRes.exitCode, 0);
    assert.equal(dryRes.status, 'dry_run');
    assert.equal(warehouseCalls, 0);
    assert.equal(featureCalls, 0);
    assert.equal(readFileSync(join(aiAlphaDir, 'latest-scores.json'), 'utf8'), beforeDryBytes);

    // (2-c) --force 실실행 -> 재추론 및 원자적 교체 수행
    const forceRes = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir,
        artifactPath,
        force: true,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-18T17:05:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => {
        warehouseCalls += 1;
        return { updated: true, preUpdateSnapshotPath: null, coreRunId: 'r3', fundamentalsRunId: null };
      },
      extractFeaturesFn: async () => {
        featureCalls += 1;
        return makeSampleFeaturePayload('2026-12-18');
      },
      fetchMasterNamesFn: async () => new Map([['005930', '삼성전자']]),
    });
    assert.equal(forceRes.exitCode, 0);
    assert.equal(forceRes.status, 'updated');
    assert.equal(warehouseCalls, 1);
    assert.equal(featureCalls, 1);
    const updated = JSON.parse(
      readFileSync(join(aiAlphaDir, 'latest-scores.json'), 'utf8'),
    ) as AiAlphaLatestScoresSnapshotV1;
    assert.equal(updated.generatedAt, '2026-12-18T17:05:00+09:00');
    assert.equal(updated.scores.length, 4);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. 실패 시 기존 유효 latest-scores.json 무훼손 유지 (Fail-Closed)
// ============================================================================

test('3. 웨어하우스·피처·룩어헤드·Holdout 봉인 해제 실패 시 기존 유효 latest-scores.json을 1바이트도 훼손하지 않는다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-preserve-');
  try {
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const { artifactPath } = createArtifactFile(aiAlphaDir, {
      trainedThroughDate: '2025-10-10',
    });
    const prevSnapshot = makeExistingValidSnapshot('2026-12-17');
    writeAiAlphaLatestScoresAtomic(aiAlphaDir, prevSnapshot);
    const scoresPath = join(aiAlphaDir, 'latest-scores.json');
    const baselineBytes = readFileSync(scoresPath, 'utf8');

    // (3-a) 피처 추출 실패
    const rFeatFail = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, { asOfDate: '2026-12-18', aiAlphaDir, artifactPath, skipVerify: true }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'ok',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => {
        throw new Error('python feature pipeline crashed with KIS_APP_KEY=secret123');
      },
    });
    assert.equal(rFeatFail.exitCode, 1);
    assert.equal(rFeatFail.status, 'failed');
    assert.equal(rFeatFail.reason.includes('secret123'), false, '민감정보가 마스킹되어야 합니다.');
    assert.equal(readFileSync(scoresPath, 'utf8'), baselineBytes);

    // (3-b) 아티팩트 trainedThroughDate >= asOfDate (룩어헤드 차단)
    const { artifactPath: futureArtPath } = createArtifactFile(join(tmp, 'art-future'), {
      trainedThroughDate: '2026-12-18',
    });
    const rLookAhead = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir,
        artifactPath: futureArtPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
    });
    assert.equal(rLookAhead.exitCode, 1);
    assert.equal(rLookAhead.errorCode, 'LOOK_AHEAD_VIOLATION');
    assert.equal(readFileSync(scoresPath, 'utf8'), baselineBytes);

    // (3-c) 아티팩트 holdoutSealed: false 차단
    const { artifactPath: unsealedArtPath } = createArtifactFile(join(tmp, 'art-unsealed'), {
      trainedThroughDate: '2025-10-10',
      holdoutSealed: false,
    });
    const rUnsealed = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir,
        artifactPath: unsealedArtPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
    });
    assert.equal(rUnsealed.exitCode, 1);
    assert.equal(rUnsealed.errorCode, 'ARTIFACT_HOLDOUT_UNSEALED');
    assert.equal(readFileSync(scoresPath, 'utf8'), baselineBytes);

    // (3-d) .holdout-evaluated.lock 감지 시 차단
    const markerDir = join(tmp, 'ai-alpha-marker');
    const { artifactPath: markerArtPath } = createArtifactFile(markerDir, {
      trainedThroughDate: '2025-10-10',
    });
    writeFileSync(join(markerDir, HOLDOUT_MARKER_FILENAME), 'locked', 'utf8');
    const rMarker = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir: markerDir,
        artifactPath: markerArtPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
    });
    assert.equal(rMarker.exitCode, 1);
    assert.equal(rMarker.errorCode, 'HOLDOUT_UNSEALED_MARKER_DETECTED');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. alpha-warehouse.sqlite 사전 스냅샷 · 복원 · 라이브 DB 차단 검증
// ============================================================================

test('4. alpha-warehouse.sqlite 사전 온라인 스냅샷·회전·손상 복원이 동작하고 라이브 운영 DB 대상은 Fail-Closed 거부된다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-wh-');
  try {
    // (4-a) 라이브 운영 DB 대상은 CLI 파싱 단계에서 즉시 거부
    for (const forbidden of ['workspace.sqlite', 'research.sqlite', 'account-leases.sqlite', 'kis-ipc.sqlite']) {
      assert.throws(
        () => parseUpdateAiAlphaDailyScoresCliArgs(['--warehouse-db', join(tmp, forbidden)]),
        /FORBIDDEN_LIVE_DB_TARGET/,
      );
    }

    // (4-b) 실제 격리 alpha-warehouse.sqlite 생성 -> 사전 스냅샷 4회 생성 시 최신 3개만 회전 보존
    const dbPath = join(tmp, 'alpha-warehouse.sqlite');
    const snapDir = join(tmp, 'snapshots');
    const store = new AlphaWarehouseStore({ dbPath });
    store.upsertDailyBarsDual([
      {
        code: '005930',
        date: '2026-12-17',
        rawO: 70000,
        rawH: 71000,
        rawL: 69500,
        rawC: 70500,
        rawV: 10_000_000,
        adjO: 70000,
        adjH: 71000,
        adjL: 69500,
        adjC: 70500,
        adjV: 10_000_000,
        adjFactor: 1,
        halted: false,
        source: 'naver_dual',
      },
    ]);
    store.close();

    let latestSnap: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      latestSnap = await createWarehousePreUpdateSnapshot({
        dbPath,
        snapshotDir: snapDir,
        asOfDate: '2026-12-18',
        maxSnapshots: 3,
      });
    }
    assert.ok(latestSnap && existsSync(latestSnap));
    const snapFiles = readdirSync(snapDir).filter((f) => f.endsWith('.sqlite'));
    assert.equal(snapFiles.length, 3, '최신 3개 스냅샷만 회전 보존해야 합니다.');
    assert.equal(statSync(latestSnap).mode & 0o777, 0o600);
    assert.equal(verifySqliteIntegrityReadOnly(latestSnap).ok, true);

    // (4-c) 웨어하우스 손상 시뮬레이션 -> 사전 스냅샷에서 복원 후 무결성·행 복구 확인
    writeFileSync(dbPath, Buffer.from('corrupted-sqlite-header-bytes'));
    assert.equal(verifySqliteIntegrityReadOnly(dbPath).ok, false);
    restoreWarehouseFromSnapshot(latestSnap, dbPath);
    assert.equal(verifySqliteIntegrityReadOnly(dbPath).ok, true);
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verifyDb
        .prepare("SELECT COUNT(*) AS cnt FROM pit_daily_bars_dual WHERE code = '005930'")
        .get() as { cnt: number };
      assert.equal(row.cnt, 1);
    } finally {
      verifyDb.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. 정상 원자적 교체 + 실제 루프백 HTTP 자기 검증 엔드투엔드
// ============================================================================

test('5. 정상 실행 시 latest-scores.json을 원자적 교체하고 실제 /api/research/ai-alpha/latest-scores HTTP 자기 검증을 통과한다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-e2e-');
  clearAiAlphaStoreCache();
  let server: Server | null = null;
  let mount: ReturnType<typeof createResearchMount> | null = null;

  try {
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const emptyForwardDir = join(tmp, 'paper-forward-absent');
    const { artifactPath, artifactId } = createArtifactFile(aiAlphaDir, {
      trainedThroughDate: '2025-10-10',
      minEntry60dMedianAdvWon: 2_000_000_000,
      topK: 15,
      gate1Passed: false,
    });

    const workspaceDbPath = join(tmp, 'workspace.sqlite');
    const researchDbPath = join(tmp, 'research.sqlite');
    const researchMount = createResearchMount(
      {
        getRiskHalted: () => false,
        getWorkspaceDbPath: () => workspaceDbPath,
      },
      {
        workspaceDbPath,
        researchDbPath,
        aiAlphaDir,
        forwardPaperDir: emptyForwardDir,
      },
    );
    mount = researchMount;

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/master') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            items: [
              { code: '005930', name: '삼성전자' },
              { code: '000660', name: 'SK하이닉스' },
              { code: '035420', name: 'NAVER' },
              { code: '005380', name: '현대차' },
            ],
          }),
        );
        return;
      }
      void researchMount.handle(req, res, pathname);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const apiOrigin = `http://127.0.0.1:${addr.port}`;

    const res = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-18',
        aiAlphaDir,
        artifactPath,
        apiOrigin,
        skipVerify: false,
      }),
      now: () => new Date('2026-12-18T17:00:02+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'test-run',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => makeSampleFeaturePayload('2026-12-18'),
    });

    assert.equal(res.exitCode, 0);
    assert.equal(res.status, 'updated');
    assert.equal(res.httpVerified, true);
    assert.equal(res.artifactId, artifactId);
    assert.equal(res.scoredCount, 4);
    assert.equal(res.targetHoldingsCount, 2, '거래정지(005380) 및 유동성 미달(035420)은 목표 비중에서 제외되어야 합니다.');

    // 원자적 교체 후 잔존 .tmp 파일 0건 및 0600 권한 확인
    const dirEntries = readdirSync(aiAlphaDir);
    assert.equal(
      dirEntries.filter((f) => f.includes('.tmp')).length,
      0,
      '원자적 교체 후 임시 파일이 남아 있으면 안 됩니다.',
    );
    const scoresFile = join(aiAlphaDir, 'latest-scores.json');
    assert.equal(statSync(scoresFile).mode & 0o777, 0o600);

    // 스냅샷 스키마·불변식 정밀 검증
    const diskSnap = validateAiAlphaLatestScoresSnapshot(
      JSON.parse(readFileSync(scoresFile, 'utf8')),
    );
    assert.equal(diskSnap.schemaVersion, 'ai-alpha-latest-scores/1');
    assert.equal(diskSnap.asOfDate, '2026-12-18');
    assert.equal(diskSnap.shadowOnly, true);
    assert.equal(diskSnap.holdoutSealed, true);
    assert.equal(diskSnap.track, 'krx_stock_s');
    assert.equal(diskSnap.ledgerRef, undefined);
    assert.equal(diskSnap.regimeProbs.length, 3);
    assert.deepEqual(diskSnap.regimeLabels, ['상승/저변동', '횡보', '하락/고변동']);

    const trackSnap = diskSnap.tracks.krx_stock_s;
    assert.ok(trackSnap);
    assert.equal(trackSnap.portfolioId, 'ai_alpha_krx_stock_s');
    assert.equal(trackSnap.shadowOnly, true);
    assert.equal(trackSnap.status, 'research_only');
    assert.ok(trackSnap.targetWeights);
    assert.equal(trackSnap.targetWeights['035420'], undefined);
    assert.equal(trackSnap.targetWeights['005380'], undefined);
    assert.ok((trackSnap.targetWeights['005930'] ?? 0) > 0);
    assert.ok((trackSnap.targetWeights['000660'] ?? 0) > 0);
    for (const w of Object.values(trackSnap.targetWeights)) {
      assert.ok(w <= 0.12 + 1e-9, `종목당 최대 비중 캡 12% 초과(${w})`);
    }
    const samsungRow = diskSnap.scores.find((s) => s.code === '005930');
    assert.equal(samsungRow?.name, '삼성전자');

    // 라이브 DB 미생성 확인
    assert.equal(existsSync(join(tmp, 'workspace.sqlite')), false);
    assert.equal(existsSync(join(tmp, 'research.sqlite')), false);
  } finally {
    if (server) {
      server.close();
      await once(server, 'close');
    }
    if (mount) {
      await mount.close();
    }
    clearAiAlphaStoreCache();
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. HTTP 자기 검증 실패·불일치 및 비루프백 Origin Fail-Closed
// ============================================================================

test('6. HTTP 자기 검증이 500·available:false·asOfDate 불일치·holdoutSealed:false·비루프백 Origin을 Fail-Closed로 거부한다', async () => {
  assert.throws(
    () => assertLoopbackApiOrigin('http://192.168.0.5:4304'),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'NON_LOOPBACK_API_ORIGIN',
  );
  assert.throws(
    () => assertLoopbackApiOrigin('https://example.com'),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'NON_LOOPBACK_API_ORIGIN',
  );

  // (6-a) HTTP 503
  const r503 = await verifyLatestScoresHttpEndpoint({
    apiOrigin: 'http://127.0.0.1:4304',
    expectedAsOfDate: '2026-12-18',
    transport: (async () => new Response('down', { status: 503 })) as typeof fetch,
  });
  assert.equal(r503.ok, false);
  assert.equal(r503.status, 503);

  // (6-b) available: false
  const rUnavail = await verifyLatestScoresHttpEndpoint({
    apiOrigin: 'http://127.0.0.1:4304',
    expectedAsOfDate: '2026-12-18',
    transport: (async () =>
      new Response(
        JSON.stringify({
          schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
          available: false,
          reason: 'latest-scores.json이 아직 생성되지 않았습니다.',
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(rUnavail.ok, false);

  // (6-c) asOfDate 불일치
  const rMismatch = await verifyLatestScoresHttpEndpoint({
    apiOrigin: 'http://127.0.0.1:4304',
    expectedAsOfDate: '2026-12-18',
    transport: (async () =>
      new Response(
        JSON.stringify({
          schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
          available: true,
          snapshot: makeExistingValidSnapshot('2026-12-17'),
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(rMismatch.ok, false);
  assert.match(rMismatch.reason ?? '', /asOfDate 불일치/);

  // (6-d) holdoutSealed: false 변조 응답
  const rUnsealed = await verifyLatestScoresHttpEndpoint({
    apiOrigin: 'http://127.0.0.1:4304',
    expectedAsOfDate: '2026-12-18',
    transport: (async () =>
      new Response(
        JSON.stringify({
          schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
          available: true,
          snapshot: { ...makeExistingValidSnapshot('2026-12-18'), holdoutSealed: false },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(rUnsealed.ok, false);
  assert.match(rUnsealed.reason ?? '', /holdoutSealed/);

  // (6-e) 정상 응답
  const rOk = await verifyLatestScoresHttpEndpoint({
    apiOrigin: 'http://127.0.0.1:4304',
    expectedAsOfDate: '2026-12-18',
    expectedArtifactId: 'b'.repeat(64),
    transport: (async () =>
      new Response(
        JSON.stringify({
          schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
          available: true,
          snapshot: makeExistingValidSnapshot('2026-12-18', 'b'.repeat(64)),
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(rOk.ok, true);
  assert.equal(rOk.asOfDate, '2026-12-18');
  assert.equal(rOk.shadowOnly, true);
  assert.equal(rOk.holdoutSealed, true);
});

// ============================================================================
// 7. deploy/systemd/gon-stock03-ai-alpha-scores.{service,timer} 정적 검증
// ============================================================================

test('7. deploy/systemd/gon-stock03-ai-alpha-scores.{service,timer} 정적 규칙과 기존 타이머 비충돌·무변경을 검증한다', () => {
  const svcPath = join(REPO_ROOT, 'deploy', 'systemd', 'gon-stock03-ai-alpha-scores.service');
  const tmrPath = join(REPO_ROOT, 'deploy', 'systemd', 'gon-stock03-ai-alpha-scores.timer');
  const backupTmrPath = join(REPO_ROOT, 'deploy', 'systemd', 'gon-stock03-backup.timer');
  const forwardTmrPath = join(REPO_ROOT, 'deploy', 'systemd', 'gon-stock03-alpha-forward-paper.timer');

  const svcRaw = readFileSync(svcPath, 'utf8');
  const tmrRaw = readFileSync(tmrPath, 'utf8');
  const backupTmrRaw = readFileSync(backupTmrPath, 'utf8');
  const forwardTmrRaw = readFileSync(forwardTmrPath, 'utf8');

  const svc = parseSystemdUnitSections(svcRaw);
  const tmr = parseSystemdUnitSections(tmrRaw);
  const backupTmr = parseSystemdUnitSections(backupTmrRaw);
  const forwardTmr = parseSystemdUnitSections(forwardTmrRaw);

  // (7-a) Service 유닛 하드닝·실행 규약 검증
  assert.deepEqual(svc.Service?.Type, ['oneshot']);
  assert.deepEqual(svc.Service?.Restart, ['no']);
  assert.deepEqual(svc.Service?.PrivateTmp, ['no']);
  assert.deepEqual(svc.Service?.NoNewPrivileges, ['yes']);
  assert.deepEqual(svc.Service?.UMask, ['0077']);
  assert.deepEqual(svc.Service?.StandardOutput, ['journal']);
  assert.deepEqual(svc.Service?.StandardError, ['journal']);
  assert.equal(svc.Service?.User, undefined);
  assert.equal(svc.Service?.Group, undefined);

  const inaccessible = svc.Service?.InaccessiblePaths ?? [];
  assert.ok(inaccessible.includes('-%h/.local/share/gon-stock03/data/workspace.sqlite'));
  assert.ok(inaccessible.includes('-%h/.local/share/gon-stock03/data/research.sqlite'));
  assert.ok(inaccessible.includes('-%h/.local/share/gon-stock03/paper-forward'));
  assert.ok(inaccessible.includes('-%h/.local/state/gon-stock03/backups'));
  assert.ok(inaccessible.includes('-%h/.local/state/gon-stock03/account-leases'));
  // alpha-warehouse.sqlite는 접근 가능해야 하므로 data 디렉터리 전체를 차단하지 않아야 함
  assert.equal(inaccessible.includes('-%h/.local/share/gon-stock03/data'), false);

  const execStart = (svc.Service?.ExecStart ?? []).join(' ');
  assert.ok(execStart.includes('scripts/update-ai-alpha-daily-scores.ts'));
  assert.ok(execStart.includes('--chdir=%h/srv/gon-stock03/active'));

  for (const forbidden of [
    '--evaluate-holdout',
    '--allow-holdout-once',
    '0.0.0.0',
    'TTTC',
    'Restart=always',
    'PrivateTmp=yes',
    'User=root',
    '192.168.0.5',
  ]) {
    assert.equal(
      svcRaw.includes(forbidden),
      false,
      `service 유닛에 금지 토큰('${forbidden}')이 포함되면 안 됩니다.`,
    );
  }

  // (7-b) Timer 유닛 스케줄·Persistent=false·기존 타이머 비충돌 검증
  assert.deepEqual(tmr.Timer?.OnCalendar, ['Mon..Fri *-*-* 17:00:00 Asia/Seoul']);
  assert.deepEqual(tmr.Timer?.Persistent, ['false']);
  assert.deepEqual(tmr.Timer?.Unit, ['gon-stock03-ai-alpha-scores.service']);
  assert.deepEqual(tmr.Install?.WantedBy, ['timers.target']);

  // 기존 16:10 백업 타이머 및 18:15 전진검증 타이머 무변경·시각 비충돌 확인
  assert.deepEqual(backupTmr.Timer?.OnCalendar, ['Mon..Fri *-*-* 16:10:00 Asia/Seoul']);
  assert.deepEqual(forwardTmr.Timer?.OnCalendar, [
    'Mon..Fri *-*-* 18:15:00 Asia/Seoul',
    'Mon..Fri *-*-* 19:30:00 Asia/Seoul',
    'Mon..Fri *-*-* 21:00:00 Asia/Seoul',
    'Tue..Sat *-*-* 07:10:00 Asia/Seoul',
  ]);
  assert.equal(
    (forwardTmr.Timer?.OnCalendar ?? []).includes('Mon..Fri *-*-* 17:00:00 Asia/Seoul'),
    false,
  );
});
