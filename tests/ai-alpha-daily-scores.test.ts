/**
 * 평일 장후 AI Alpha 스코어(`latest-scores.json`) 자동 갱신 격리 단위·통합 테스트.
 *
 * - 외부 네트워크, 실제 KIS, 실제 호스트 파일(`~/.local/share/gon-stock03/`, `~/.config/systemd/user/`,
 *   `workspace.sqlite`, `research.sqlite`)에 일절 접촉하지 않는다.
 * - 검증 범위:
 *   1. 비개장일(주말·KRX 공휴일) · 마감 버퍼 전 0-비용 스킵 및 m4(--date 미래일·Holdout 봉인 구간·미확정 세션 Fail-Closed)
 *   2. 기산출 당일 스코어 멱등 스킵, --force 재실행, --dry-run 무변이
 *   3. 실패 시 기존 유효 latest-scores.json 무훼손 유지 (피처 실패·룩어헤드·Holdout 봉인 해제·.holdout 마커)
 *   4. M1 웨어하우스 수집 완전성 게이트 (행 수 < 90% INSUFFICIENT_COVERAGE · collectionRuns 실패 차단 · 기존 파일 무훼손)
 *   5. M2 피처 계약 엄격 검증 (featureSpecVersion · normalize='rank' · featureNames · plain record · 결측률 · N4 boolean halted)
 *   6. M2+m7 실제 Python `alpha_factory.cli features` → TS `validateDailyFeaturePayload` 통합 계약 검증
 *   7. m1 유동성 하한 ADV 결측(null) 차단 + m3 레짐 확률 Fail-Closed 검증
 *   8. m2 Stage 5 HTTP 자기 검증 실패 시 직전 latest-scores.json 원자 롤백 및 미검증 신규 파일 제거(재실행 은폐 차단)
 *   9. m5 단일 인스턴스 파이프라인 락 (활성 PID 차단 · 죽은 PID 스테일 정리)
 *  10. m6 alpha-warehouse.sqlite 사전 스냅샷 0700 강제·회전·복원 및 복원 예외 cause 보존·무스냅샷 손상 차단·라이브 DB 거부
 *  11. 정상 원자적 교체 + 실제 루프백 HTTP 자기 검증 엔드투엔드 + HTTP 실패/비루프백/https Origin(N4) 거부
 *  12. deploy/systemd/gon-stock03-ai-alpha-scores.{service,timer} 정적 검증 및 기존 타이머 무변경 확인
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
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
  EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE,
  HOLDOUT_MARKER_FILENAME,
  acquirePipelineExclusiveLock,
  assertLoopbackApiOrigin,
  assertSufficientFeatureCoverage,
  buildDailyLatestScoresSnapshot,
  capturePreviousLatestScoresState,
  createWarehousePreUpdateSnapshot,
  executeWarehouseUpdateWithSnapshotGuard,
  normalizeRegimeProbsStrict,
  parseUpdateAiAlphaDailyScoresCliArgs,
  queryPreviousTradingDayTrackRowCount,
  resolveUvExecutable,
  restoreWarehouseFromSnapshot,
  runDailyAiAlphaScoresUpdate,
  validateDailyFeaturePayload,
  verifyLatestScoresHttpEndpoint,
  verifySqliteIntegrityReadOnly,
  type DailyAiAlphaFeaturePayload,
  type UpdateAiAlphaDailyScoresCliConfig,
} from '../scripts/update-ai-alpha-daily-scores.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = resolve(REPO_ROOT, 'tests', 'fixtures', 'ai-alpha-golden-sample.json');
const FEATURES_GOLDEN_PATH = resolve(
  REPO_ROOT,
  'tests',
  'fixtures',
  'ai-alpha-daily-features-golden.json',
);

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

function makeSampleFeaturePayload(
  asOfDate: string,
  extraRows?: DailyAiAlphaFeaturePayload['rows'],
): DailyAiAlphaFeaturePayload {
  const rows: DailyAiAlphaFeaturePayload['rows'] = extraRows ?? [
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
      // 유동성 하한(20억) 미달 종목: 스코어 목록에는 포함되나 목표 비중은 0
      code: '035420',
      halted: false,
      adv60MedianWon: 500_000_000,
      features: { f_mom: 0.99, f_vol: 0.1, f_val: 0.9, f_zero: 0.0, f_reg0: -0.4, f_reg1: 0.3 },
    },
    {
      // 거래정지 종목: 스코어 목록에는 포함되나 목표 비중은 0
      code: '005380',
      halted: true,
      adv60MedianWon: 50_000_000_000,
      features: { f_mom: 0.97, f_vol: 0.12, f_val: 0.88, f_zero: 0.0, f_reg0: -0.4, f_reg1: 0.3 },
    },
    {
      // m1: 유동성(adv60MedianWon) 결측(null) 종목 -> minAdv60Won > 0 시 하한 미달로 진입 차단
      code: '051910',
      halted: false,
      adv60MedianWon: null,
      features: { f_mom: 0.98, f_vol: 0.11, f_val: 0.85, f_zero: 0.0, f_reg0: -0.4, f_reg1: 0.3 },
    },
  ];
  return {
    schemaVersion: DAILY_FEATURES_SCHEMA_VERSION,
    asOfDate,
    track: 'krx_stock_s',
    normalize: 'rank',
    featureSpecVersion: 'ai-alpha-features-v1',
    featureNames: ['f_mom', 'f_vol', 'f_val', 'f_zero', 'f_reg0', 'f_reg1'],
    rowCount: rows.length,
    rows,
  };
}

function makeExistingValidSnapshot(
  asOfDate: string,
  artifactId = 'b'.repeat(64),
): AiAlphaLatestScoresSnapshotV1 {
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
    pipelineLockPath: join(tmp, 'ai-alpha-daily-scores.lock'),
    apiOrigin: 'http://127.0.0.1:4304',
    kisLockPath: join(tmp, 'kis.lock'),
    fundamentalsLookbackDays: 14,
    // 단위 테스트 5종 픽스처 기준(실전 기본값은 DEFAULT_TARGET_TRACK_S_COUNT = 230)
    targetTrackSCount: 5,
    minCoverageRatio: 0.9,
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
// 1. 비개장일 0-비용 스킵 및 m4(--date 미래일 · Holdout 구간 · 미확정 세션 Fail-Closed)
// ============================================================================

test('1. 주말·공휴일·마감 전 0-비용 스킵 및 m4 미래일·Holdout 봉인 구간·미확정 세션 Fail-Closed 차단', async () => {
  const tmp = makeTempDir('ai-alpha-daily-skip-');
  try {
    let externalCalls = 0;
    const failIfCalled = async () => {
      externalCalls += 1;
      throw new Error('Stage 0 가드 경로에서 호출되면 안 됩니다.');
    };

    // (1-a) 토요일 (2026-12-19) -> 0-비용 스킵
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

    // (1-b) KRX 공식 공휴일 (2026-12-25 성탄절 · 금요일) -> 0-비용 스킵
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

    // (1-c) 평일 개장일(2026-12-18) 정규장 마감+10분 버퍼 이전(15:35 KST) -> 0-비용 스킵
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

    // (1-d) m4: 미래 거래일(asOfDate > todayKst) Fail-Closed 차단
    const resFuture = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, { asOfDate: '2026-12-21' }),
      now: () => new Date('2026-12-19T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: failIfCalled,
      extractFeaturesFn: failIfCalled,
    });
    assert.equal(resFuture.exitCode, 1);
    assert.equal(resFuture.errorCode, 'FUTURE_DATE_NOT_ALLOWED');
    assert.equal(externalCalls, 0);

    // (1-e) m4: Holdout 봉인 구간 말일 이하(<= 2026-12-17) Fail-Closed 차단
    for (const forbiddenDate of ['2026-12-17', '2025-10-13']) {
      const resHo = await runDailyAiAlphaScoresUpdate({
        config: makeBaseConfig(tmp, { asOfDate: forbiddenDate }),
        now: () => new Date('2026-12-19T17:00:00+09:00'),
        log: () => {},
        updateWarehouseFn: failIfCalled,
        extractFeaturesFn: failIfCalled,
      });
      assert.equal(resHo.exitCode, 1);
      assert.equal(resHo.errorCode, 'HOLDOUT_WINDOW_DATE_FORBIDDEN');
    }
    assert.equal(externalCalls, 0);

    // (1-f) m4: 미확정 KRX 세션(resolveConfirmedKrxHours === null) -> 15:30 폴백 없이 Fail-Closed
    const resUnconfirmed = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, { asOfDate: '2026-12-18' }),
      now: () => new Date('2026-12-18T17:00:00+09:00'),
      log: () => {},
      resolveConfirmedKrxHoursFn: () => null,
      updateWarehouseFn: failIfCalled,
      extractFeaturesFn: failIfCalled,
    });
    assert.equal(resUnconfirmed.exitCode, 1);
    assert.equal(resUnconfirmed.errorCode, 'UNCONFIRMED_KRX_SESSION');
    assert.equal(externalCalls, 0);
    // Stage 0 거부 시 파이프라인 락 파일도 생성되지 않아야 함
    assert.equal(existsSync(join(tmp, 'ai-alpha-daily-scores.lock')), false);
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
    assert.equal(forceRes.exposureAssumptions, EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE);
    assert.equal(warehouseCalls, 1);
    assert.equal(featureCalls, 1);
    const updated = JSON.parse(
      readFileSync(join(aiAlphaDir, 'latest-scores.json'), 'utf8'),
    ) as AiAlphaLatestScoresSnapshotV1;
    assert.equal(updated.generatedAt, '2026-12-18T17:05:00+09:00');
    assert.equal(updated.scores.length, 5);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. 실패 시 기존 유효 latest-scores.json 무훼손 유지 (Fail-Closed)
// ============================================================================

test('3. 피처 실패·룩어헤드·Holdout 봉인 해제·.holdout 마커 시 기존 유효 latest-scores.json을 1바이트도 훼손하지 않는다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-preserve-');
  try {
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const { artifactPath } = createArtifactFile(aiAlphaDir, {
      trainedThroughDate: '2025-10-10',
    });
    const prevSnapshot = makeExistingValidSnapshot('2026-12-18');
    writeAiAlphaLatestScoresAtomic(aiAlphaDir, prevSnapshot);
    const scoresPath = join(aiAlphaDir, 'latest-scores.json');
    const baselineBytes = readFileSync(scoresPath, 'utf8');

    // (3-a) 피처 추출 실패
    const rFeatFail = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir,
        artifactPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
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
      trainedThroughDate: '2026-12-21',
    });
    const rLookAhead = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir,
        artifactPath: futureArtPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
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
        asOfDate: '2026-12-21',
        aiAlphaDir,
        artifactPath: unsealedArtPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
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
        asOfDate: '2026-12-21',
        aiAlphaDir: markerDir,
        artifactPath: markerArtPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
      log: () => {},
    });
    assert.equal(rMarker.exitCode, 1);
    assert.equal(rMarker.errorCode, 'HOLDOUT_UNSEALED_MARKER_DETECTED');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. M1 웨어하우스 수집 완전성(coverage) 및 collectionRuns 실패 게이트
// ============================================================================

test('4. [M1] 부분 수집(rowCount < 90%) 또는 이번 runId의 bars/flows/macro 실패 시 차단하고 기존 latest-scores.json을 무훼손 유지한다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-m1-');
  try {
    const aiAlphaDir = join(tmp, 'ai-alpha');
    const { artifactPath } = createArtifactFile(aiAlphaDir, { trainedThroughDate: '2025-10-10' });
    writeAiAlphaLatestScoresAtomic(aiAlphaDir, makeExistingValidSnapshot('2026-12-18'));
    const scoresPath = join(aiAlphaDir, 'latest-scores.json');
    const baselineBytes = readFileSync(scoresPath, 'utf8');

    // (4-a) targetTrackSCount=230 기준 206행(< 207 = ceil(230*0.90)) -> INSUFFICIENT_COVERAGE
    assert.throws(
      () =>
        assertSufficientFeatureCoverage({
          rowCount: 206,
          prevTradingDayRowCount: 225,
          targetTrackSCount: 230,
          minCoverageRatio: 0.9,
        }),
      (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'INSUFFICIENT_COVERAGE',
    );
    // 직전 영업일 대비 90% 미달도 차단
    assert.throws(
      () =>
        assertSufficientFeatureCoverage({
          rowCount: 8,
          prevTradingDayRowCount: 10,
          targetTrackSCount: 5,
          minCoverageRatio: 0.9,
        }),
      (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'INSUFFICIENT_COVERAGE',
    );

    // (4-b) 파이프라인 실행에서 rowCount 미달(5행 vs target 230) -> INSUFFICIENT_COVERAGE & 기존 파일 무훼손
    const rLowCov = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir,
        artifactPath,
        targetTrackSCount: 230,
        minCoverageRatio: 0.9,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'run-ok',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => makeSampleFeaturePayload('2026-12-21'),
      getPreviousDayRowCountFn: () => 228,
    });
    assert.equal(rLowCov.exitCode, 1);
    assert.equal(rLowCov.errorCode, 'INSUFFICIENT_COVERAGE');
    assert.equal(readFileSync(scoresPath, 'utf8'), baselineBytes);

    // (4-c) 실제 warehouse_collection_runs 테이블에 이번 runId의 bars 실패 기록 -> WAREHOUSE_COLLECTION_FAILED & 기존 파일 무훼손
    const dbPath = join(tmp, 'alpha-warehouse.sqlite');
    const store = new AlphaWarehouseStore({ dbPath });
    store.recordCollectionRun({
      runId: 'run-with-failure',
      sourceName: 'bars',
      code: '005930',
      fromDate: '2026-12-15',
      toDate: '2026-12-21',
      status: 'failed',
      rowsWritten: 0,
      reason: 'upstream_timeout',
      startedAt: '2026-12-21T08:00:00Z',
      finishedAt: '2026-12-21T08:00:05Z',
    });
    store.close();

    const rFailedRun = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir,
        artifactPath,
        warehouseDbPath: dbPath,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'run-with-failure',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => makeSampleFeaturePayload('2026-12-21'),
    });
    assert.equal(rFailedRun.exitCode, 1);
    assert.equal(rFailedRun.errorCode, 'WAREHOUSE_COLLECTION_FAILED');
    assert.equal(readFileSync(scoresPath, 'utf8'), baselineBytes);

    // (4-d) Minor-3: queryPreviousTradingDayTrackRowCount 실 SQLite 멀티트랙·멀티일자 정밀 검증
    const prevDbPath = join(tmp, 'prev-count-warehouse.sqlite');
    const prevStore = new AlphaWarehouseStore({ dbPath: prevDbPath });
    prevStore.upsertUniverseMembership([
      { asOfQuarter: '2026Q4', code: '005930', track: 'krx_stock_s', adv20Krw: 50e9, marketCap: 400e12, isDelisted: false },
      { asOfQuarter: '2026Q4', code: '000660', track: 'krx_stock_s', adv20Krw: 40e9, marketCap: 150e12, isDelisted: false },
      { asOfQuarter: '2026Q4', code: '035420', track: 'krx_stock_s', adv20Krw: 20e9, marketCap: 30e12, isDelisted: false },
      { asOfQuarter: '2026Q4', code: '069500', track: 'krx_etf_e', adv20Krw: 80e9, marketCap: 10e12, isDelisted: false },
    ]);
    prevStore.upsertDailyBarsDual([
      ...['005930', '000660'].map((code) => ({
        code,
        date: '2026-12-16',
        rawO: 70000, rawH: 71000, rawL: 69000, rawC: 70500, rawV: 1_000_000,
        adjO: 70000, adjH: 71000, adjL: 69000, adjC: 70500, adjV: 1_000_000,
        adjFactor: 1, halted: false, source: 'naver_dual',
      })),
      ...['005930', '000660', '035420', '069500'].map((code) => ({
        code,
        date: '2026-12-17',
        rawO: 70000, rawH: 71000, rawL: 69000, rawC: 70500, rawV: 1_000_000,
        adjO: 70000, adjH: 71000, adjL: 69000, adjC: 70500, adjV: 1_000_000,
        adjFactor: 1, halted: false, source: 'naver_dual',
      })),
      ...['005930'].map((code) => ({
        code,
        date: '2026-12-18',
        rawO: 70000, rawH: 71000, rawL: 69000, rawC: 70500, rawV: 1_000_000,
        adjO: 70000, adjH: 71000, adjL: 69000, adjC: 70500, adjV: 1_000_000,
        adjFactor: 1, halted: false, source: 'naver_dual',
      })),
    ]);
    prevStore.close();

    // 2026-12-18 기준 직전 영업일(2026-12-17)의 krx_stock_s 종목 수는 ETF(069500) 제외 정확히 3건
    assert.equal(
      queryPreviousTradingDayTrackRowCount({
        dbPath: prevDbPath,
        asOfDate: '2026-12-18',
        track: 'krx_stock_s',
      }),
      3,
    );
    // 2026-12-16 이전 데이터 없음 -> null
    assert.equal(
      queryPreviousTradingDayTrackRowCount({
        dbPath: prevDbPath,
        asOfDate: '2026-12-16',
        track: 'krx_stock_s',
      }),
      null,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. M2 피처 계약 엄격 검증 + N4 boolean halted
// ============================================================================

test('5. [M2 · N4] featureSpecVersion·normalize·featureNames·plain record·결측률·boolean halted 위반을 모두 Fail-Closed 거부한다', () => {
  const valid = makeSampleFeaturePayload('2026-12-18');
  const contract = {
    expectedFeatureSpecVersion: 'ai-alpha-features-v1',
    requiredFeatureNames: ['f_mom', 'f_vol', 'f_val', 'f_zero', 'f_reg0', 'f_reg1'],
  };

  // 정상 계약 통과
  const checked = validateDailyFeaturePayload(valid, '2026-12-18', 'krx_stock_s', contract);
  assert.equal(checked.rowCount, 5);

  // (5-a) featureSpecVersion 불일치 / 누락
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        { ...valid, featureSpecVersion: 'ai-alpha-features-v2' },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_PAYLOAD_SPEC_MISMATCH',
  );
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        { ...valid, featureSpecVersion: undefined },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_PAYLOAD_SPEC_MISMATCH',
  );

  // (5-b) normalize !== 'rank' (zscore / none / 누락)
  for (const badNorm of ['zscore', 'none', undefined]) {
    assert.throws(
      () =>
        validateDailyFeaturePayload(
          { ...valid, normalize: badNorm },
          '2026-12-18',
          'krx_stock_s',
          contract,
        ),
      (err: unknown) =>
        err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_PAYLOAD_NORMALIZE_MISMATCH',
    );
  }

  // (5-c) featureNames 비문자열 원소 (조용히 필터링 금지)
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        { ...valid, featureNames: ['f_mom', 123, 'f_vol'] },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_NAMES_INVALID',
  );

  // (5-d) 아티팩트 필수 피처가 featureNames에서 누락
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        { ...valid, featureNames: ['f_mom', 'f_vol', 'f_val', 'f_zero', 'f_reg0'] },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_NAMES_MISSING',
  );

  // (5-e) 행의 features가 배열이거나 필수 키 누락
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        { ...valid, rows: [{ ...valid.rows[0]!, features: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6] }] },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_ROW_INVALID',
  );
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        {
          ...valid,
          rows: [
            {
              ...valid.rows[0]!,
              features: { f_mom: 0.9, f_vol: 0.1, f_val: 0.5, f_zero: 0.0, f_reg0: 0.0 },
            },
          ],
        },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_ROW_SCHEMA_MISMATCH',
  );

  // (5-f) N4: halted 비-boolean (예: 0/1 숫자 또는 문자열) 거부
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        { ...valid, rows: [{ ...valid.rows[0]!, halted: 0 }] },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_ROW_INVALID',
  );

  // (5-g) 결측 비율 상한 초과 (전 피처 null 행 비율 초과 + Minor-3 전체 피처 결측률 상한 초과)
  const allNullFeatures = {
    f_mom: null,
    f_vol: null,
    f_val: null,
    f_zero: null,
    f_reg0: null,
    f_reg1: null,
  };
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        {
          ...valid,
          rows: [
            valid.rows[0]!,
            { code: '999999', halted: false, adv60MedianWon: 10_000_000_000, features: allNullFeatures },
          ],
        },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_EXCESSIVE_MISSINGNESS',
  );

  // Minor-3: 전 피처 null 행은 0건이지만 전체 피처 셀 결측률(4/6 = 66.7% > 50%)이 상한을 초과한 경우 차단
  const mostlyNullFeatures = {
    f_mom: 0.5,
    f_vol: 0.2,
    f_val: null,
    f_zero: null,
    f_reg0: null,
    f_reg1: null,
  };
  assert.throws(
    () =>
      validateDailyFeaturePayload(
        {
          ...valid,
          rows: [
            { code: '005930', halted: false, adv60MedianWon: 50_000_000_000, features: mostlyNullFeatures },
            { code: '000660', halted: false, adv60MedianWon: 40_000_000_000, features: mostlyNullFeatures },
          ],
        },
        '2026-12-18',
        'krx_stock_s',
        contract,
      ),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'FEATURE_EXCESSIVE_MISSINGNESS',
  );
});

// ============================================================================
// 6. [Major-1 · M2 · m7] 밀폐 Python→TS 골든 픽스처 양방향 계약 & 추론 통합 테스트 (uv 미의존)
// ============================================================================

test('6. [Major-1 · M2 · m7] 커밋된 Python alpha_factory.cli features 골든 JSON이 uv 없이 TS 계약 검증 및 추론 경로를 1:1 통과한다', () => {
  const rawGolden = JSON.parse(readFileSync(FEATURES_GOLDEN_PATH, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(
    Object.keys(rawGolden).sort(),
    ['asOfDate', 'featureNames', 'featureSpecVersion', 'normalize', 'rowCount', 'rows', 'schemaVersion', 'track'],
  );

  const goldenAsOfDate = String(rawGolden.asOfDate);
  const allGoldenFeatures = rawGolden.featureNames as string[];
  assert.ok(allGoldenFeatures.length >= 150, '6축 전체 피처 목록이 포함되어야 합니다.');

  // 1) 전체 211개 피처명과 행별 키 구조를 무손실 검증 (미수집 축 제외 활성 피처 집합 도출)
  const rawRows = rawGolden.rows as Array<{
    code: string;
    halted: boolean;
    adv60MedianWon: number | null;
    features: Record<string, number | null>;
  }>;
  const activeFeatureNames = allGoldenFeatures.filter((name) =>
    rawRows.some((r) => r.features[name] !== null && r.features[name] !== undefined),
  );
  assert.ok(activeFeatureNames.length >= 100, '실제 Python 생성 골든 픽스처에 100개 이상 활성 피처가 존재해야 합니다.');

  const validated = validateDailyFeaturePayload(rawGolden, goldenAsOfDate, 'krx_stock_s', {
    expectedFeatureSpecVersion: 'ai-alpha-features-v1',
    requiredFeatureNames: activeFeatureNames,
  });
  assert.equal(validated.rowCount, 5);
  assert.equal(validated.normalize, 'rank');
  assert.equal(validated.featureSpecVersion, 'ai-alpha-features-v1');
  assert.equal(validated.featureNames.length, allGoldenFeatures.length);
  assert.ok(validated.rows.some((r) => r.halted === true), '거래정지 행 케이스가 포함되어야 합니다.');
  assert.ok(validated.rows.some((r) => r.halted === false), '정상 거래 행 케이스가 포함되어야 합니다.');
  for (const row of validated.rows) {
    assert.equal(typeof row.halted, 'boolean');
    assert.ok(row.adv60MedianWon !== null && row.adv60MedianWon > 0);
    for (const key of allGoldenFeatures) {
      assert.equal(Object.hasOwn(row.features, key), true);
    }
  }

  // 2) 골든 픽스처의 실제 활성 피처 6개를 사용하는 검증된 아티팩트로 buildDailyLatestScoresSnapshot 추론까지 밀폐 통과 확인
  const tmp = makeTempDir('ai-alpha-golden-infer-');
  try {
    const fixture = loadGoldenFixture();
    const artObj = JSON.parse(fixture.artifactRawJson) as Record<string, unknown>;
    const sampleFeats = activeFeatureNames.slice(0, 6);
    const [f0, f1, f2, f3, f4, f5] = sampleFeats as [string, string, string, string, string, string];
    artObj.trainedThroughDate = '2024-01-02';
    artObj.featureNames = sampleFeats;
    const lin = artObj.linearModel as Record<string, unknown>;
    lin.weights = { [f0]: 0.3, [f1]: -0.2, [f2]: 0.1, [f3]: 0.05, [f4]: 0.02, [f5]: -0.01 };
    lin.imputationMedians = { [f0]: 0.5, [f1]: 0.5, [f2]: 0.5, [f3]: 0.5, [f4]: 0.5, [f5]: 0.5 };
    lin.scaleMeans = { [f0]: 0.5, [f1]: 0.5, [f2]: 0.5, [f3]: 0.5, [f4]: 0.5, [f5]: 0.5 };
    lin.scaleStds = { [f0]: 0.25, [f1]: 0.25, [f2]: 0.25, [f3]: 0.25, [f4]: 0.25, [f5]: 0.25 };
    const ml = artObj.metaLabeler as Record<string, Record<string, unknown>>;
    ml.regimeModel.featureNames = [f4, f5];
    const artId = computeArtifactId(artObj);
    const canonicalBody = canonicalizeArtifactBody(artObj);
    const serialized = `{"artifactId":${JSON.stringify(artId)},${canonicalBody.slice(1)}`;
    const artPath = join(tmp, 'golden-contract.artifact.json');
    writeFileSync(artPath, serialized, 'utf8');

    const parsedArt = JSON.parse(serialized) as Record<string, unknown>;
    const snapRes = buildDailyLatestScoresSnapshot({
      artifact: parsedArt as unknown as Parameters<typeof buildDailyLatestScoresSnapshot>[0]['artifact'],
      asOfDate: goldenAsOfDate,
      generatedAt: `${goldenAsOfDate}T17:00:00+09:00`,
      featurePayload: validated,
    });
    assert.equal(snapRes.snapshot.asOfDate, goldenAsOfDate);
    assert.equal(snapRes.snapshot.shadowOnly, true);
    assert.equal(snapRes.snapshot.holdoutSealed, true);
    assert.equal(snapRes.snapshot.scores.length, 5);
    assert.ok(snapRes.targetHoldingsCount >= 1 && snapRes.targetHoldingsCount <= 4);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. [m3] 레짐 확률 Fail-Closed 검증 (침묵 [1/3,1/3,1/3] 폴백 금지)
// ============================================================================

test('7. [m3] normalizeRegimeProbsStrict는 비유한·범위 밖·길이 불일치·합계 이탈 시 침묵 폴백 없이 Fail-Closed 거부한다', () => {
  const ok = normalizeRegimeProbsStrict([0.5, 0.3, 0.2], 3);
  assert.equal(ok.length, 3);
  assert.ok(Math.abs(ok.reduce((a, b) => a + b, 0) - 1) < 1e-12);

  for (const bad of [
    [Number.NaN, 0.5, 0.5],
    [-0.1, 0.6, 0.5],
    [1.2, 0.0, 0.0],
    [0.5, 0.5],
    [0.1, 0.1, 0.1],
    null,
  ]) {
    assert.throws(
      () => normalizeRegimeProbsStrict(bad as number[] | null, 3),
      (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'INVALID_REGIME_PROBS',
    );
  }
});

// ============================================================================
// 8. [m2] HTTP 자기 검증 실패 시 직전 latest-scores.json 원자 롤백 & 재실행 은폐 차단
// ============================================================================

test('8. [m2] Stage 5 HTTP 자기 검증 실패 시 직전 유효 latest-scores.json을 원자 복원하고, 신규 파일은 삭제해 후속 실행 은폐를 차단한다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-m2-rollback-');
  try {
    // (8-a) 직전 유효 파일이 존재했던 경우 -> HTTP 실패 시 직전 바이트 그대로 복원
    const aiAlphaDirA = join(tmp, 'ai-a');
    const { artifactPath: artA } = createArtifactFile(aiAlphaDirA, { trainedThroughDate: '2025-10-10' });
    writeAiAlphaLatestScoresAtomic(aiAlphaDirA, makeExistingValidSnapshot('2026-12-18'));
    const scoresPathA = join(aiAlphaDirA, 'latest-scores.json');
    const prevBytes = readFileSync(scoresPathA, 'utf8');

    const failA = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir: aiAlphaDirA,
        artifactPath: artA,
        skipVerify: false,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'ok',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => makeSampleFeaturePayload('2026-12-21'),
      fetchMasterNamesFn: async () => new Map(),
      transport: (async () => new Response('down', { status: 503 })) as typeof fetch,
    });
    assert.equal(failA.exitCode, 1);
    assert.equal(failA.errorCode, 'HTTP_SELF_VERIFY_FAILED');
    assert.equal(failA.rolledBackLatestScores, true);
    assert.equal(readFileSync(scoresPathA, 'utf8'), prevBytes, '직전 유효 파일 바이트가 복원되어야 합니다.');

    // (8-b) 직전 파일이 없었던 경우 -> HTTP 실패 시 미검증 신규 파일 삭제 -> 후속 비-force 재실행이 ALREADY_COMPUTED로 은폐되지 않음
    const aiAlphaDirB = join(tmp, 'ai-b');
    const { artifactPath: artB } = createArtifactFile(aiAlphaDirB, { trainedThroughDate: '2025-10-10' });
    const scoresPathB = join(aiAlphaDirB, 'latest-scores.json');

    const failB = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir: aiAlphaDirB,
        artifactPath: artB,
        skipVerify: false,
      }),
      now: () => new Date('2026-12-21T17:00:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'ok',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => makeSampleFeaturePayload('2026-12-21'),
      fetchMasterNamesFn: async () => new Map(),
      transport: (async () => new Response('down', { status: 503 })) as typeof fetch,
    });
    assert.equal(failB.exitCode, 1);
    assert.equal(failB.rolledBackLatestScores, true);
    assert.equal(existsSync(scoresPathB), false, '미검증 신규 파일은 삭제되어야 합니다.');

    // 후속 비-force 실행이 ALREADY_COMPUTED로 스킵되지 않고 정상 재실행되는지 확인
    let rerunExtracted = 0;
    const rerunB = await runDailyAiAlphaScoresUpdate({
      config: makeBaseConfig(tmp, {
        asOfDate: '2026-12-21',
        aiAlphaDir: aiAlphaDirB,
        artifactPath: artB,
        force: false,
        skipVerify: true,
      }),
      now: () => new Date('2026-12-21T17:02:00+09:00'),
      log: () => {},
      updateWarehouseFn: async () => ({
        updated: true,
        preUpdateSnapshotPath: null,
        coreRunId: 'ok2',
        fundamentalsRunId: null,
      }),
      extractFeaturesFn: async () => {
        rerunExtracted += 1;
        return makeSampleFeaturePayload('2026-12-21');
      },
      fetchMasterNamesFn: async () => new Map(),
    });
    assert.equal(rerunB.exitCode, 0);
    assert.equal(rerunB.status, 'updated');
    assert.equal(rerunExtracted, 1);

    // (8-c) Minor-2: capturePreviousLatestScoresState가 ENOENT와 읽기/심링크 오류를 명확히 구분한다
    assert.deepEqual(capturePreviousLatestScoresState(join(tmp, 'does-not-exist.json')), {
      existed: false,
      bytes: null,
    });
    const symlinkTarget = join(tmp, 'target.json');
    const symlinkScores = join(tmp, 'linked-latest-scores.json');
    writeFileSync(symlinkTarget, '{}', 'utf8');
    symlinkSync(symlinkTarget, symlinkScores);
    assert.throws(
      () => capturePreviousLatestScoresState(symlinkScores),
      (err: unknown) =>
        err instanceof DailyAiAlphaScoresError && err.code === 'PREVIOUS_LATEST_SCORES_UNREADABLE',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. [m5 · Minor-1] 파이프라인 단일 인스턴스 배타 락(boot_id · 원자 rename 회수) 및 uv 탐색 검증
// ============================================================================

test('9. [m5 · Minor-1] 단일 인스턴스 락이 활성 경합을 차단하고 종료 PID·다른 bootId 스테일 락을 안전 회수하며 uv 경로를 해석한다', () => {
  const tmp = makeTempDir('ai-alpha-daily-lock-');
  try {
    const lockPath = join(tmp, 'pipeline.lock');
    const first = acquirePipelineExclusiveLock(lockPath, {
      asOfDate: '2026-12-18',
      bootId: 'boot-aaa',
    });
    assert.equal(existsSync(lockPath), true);
    assert.equal(statSync(lockPath).mode & 0o777, 0o600);
    const lockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as { bootId: string; pid: number };
    assert.equal(lockJson.bootId, 'boot-aaa');
    assert.equal(lockJson.pid, process.pid);

    // 동일 bootId + 살아 있는 현재 프로세스 보유 -> PIPELINE_LOCK_HELD
    assert.throws(
      () => acquirePipelineExclusiveLock(lockPath, { asOfDate: '2026-12-18', bootId: 'boot-aaa' }),
      (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'PIPELINE_LOCK_HELD',
    );

    // Minor-1: 재부팅 이후 다른 bootId에서는 동일 PID 번호가 살아 있어도 안전하게 원자 rename 회수
    const rebootRecovered = acquirePipelineExclusiveLock(lockPath, {
      asOfDate: '2026-12-18',
      bootId: 'boot-bbb',
    });
    const newLockJson = JSON.parse(readFileSync(lockPath, 'utf8')) as { bootId: string };
    assert.equal(newLockJson.bootId, 'boot-bbb');
    rebootRecovered.release();
    first.release();
    assert.equal(existsSync(lockPath), false);

    // 존재하지 않는 PID(스테일 락) 시뮬레이션 -> 원자 rename 정리 후 재획득 성공
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999_999,
        bootId: 'boot-bbb',
        token: 'dead',
        acquiredAt: '2026-12-18T00:00:00Z',
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    const recovered = acquirePipelineExclusiveLock(lockPath, {
      asOfDate: '2026-12-18',
      bootId: 'boot-bbb',
    });
    recovered.release();
    assert.equal(existsSync(lockPath), false);
    assert.equal(
      readdirSync(tmp).filter((f) => f.includes('.stale-')).length,
      0,
      '스테일 격리 파일이 남지 않아야 합니다.',
    );

    // systemd 축소 PATH 대비 resolveUvExecutable 폴백 검증
    const fakeHome = join(tmp, 'fake-home');
    const fakeUv = join(fakeHome, '.local', 'bin', 'uv');
    mkdirSync(join(fakeHome, '.local', 'bin'), { recursive: true });
    writeFileSync(fakeUv, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(resolveUvExecutable({}, fakeHome), fakeUv);
    assert.equal(resolveUvExecutable({ GON_UV_BIN: '/custom/uv' }, fakeHome), '/custom/uv');
    assert.equal(resolveUvExecutable({}, join(tmp, 'no-uv-home')), 'uv');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. [m6] 웨어하우스 스냅샷 0700 강제·회전·복원 · 복원 실패 cause 보존 · 무스냅샷 손상 차단
// ============================================================================

test('10. [m6] 사전 스냅샷 0700 강제·회전·복원, 복원 예외 cause 보존, 무스냅샷 손상 차단 및 라이브 DB 거부를 검증한다', async () => {
  const tmp = makeTempDir('ai-alpha-daily-wh-');
  try {
    // (10-a) 라이브 운영 DB 대상은 CLI 파싱 단계에서 즉시 거부
    for (const forbidden of ['workspace.sqlite', 'research.sqlite', 'account-leases.sqlite', 'kis-ipc.sqlite']) {
      assert.throws(
        () => parseUpdateAiAlphaDailyScoresCliArgs(['--warehouse-db', join(tmp, forbidden)]),
        /FORBIDDEN_LIVE_DB_TARGET/,
      );
    }

    // (10-b) 기존 스냅샷 디렉터리가 0755여도 0700으로 강제 교정 + 3개 회전 보존
    const dbPath = join(tmp, 'alpha-warehouse.sqlite');
    const snapDir = join(tmp, 'snapshots');
    mkdirSync(snapDir, { recursive: true, mode: 0o755 });
    chmodSync(snapDir, 0o755);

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
    assert.equal(statSync(snapDir).mode & 0o777, 0o700, '스냅샷 디렉터리는 0700으로 강제되어야 합니다.');
    const snapFiles = readdirSync(snapDir).filter((f) => f.endsWith('.sqlite'));
    assert.equal(snapFiles.length, 3);
    assert.equal(statSync(latestSnap).mode & 0o777, 0o600);
    assert.equal(verifySqliteIntegrityReadOnly(latestSnap).ok, true);

    // (10-c) 웨어하우스 손상 -> 복원 후 행 복구 확인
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

    // (10-d) m6: catch(updateErr) 내 복원 실패 시 원 오류를 cause로 보존한 WAREHOUSE_RESTORE_FAILED 발생
    const originalUpdateErr = new Error('original_collection_crash');
    await assert.rejects(
      () =>
        executeWarehouseUpdateWithSnapshotGuard({
          dbPath,
          snapshotDir: snapDir,
          asOfDate: '2026-12-18',
          runUpdate: async () => {
            throw originalUpdateErr;
          },
          createSnapshotFn: async () => latestSnap,
          verifyIntegrityFn: () => ({ ok: false, detail: 'simulated_corruption' }),
          restoreSnapshotFn: () => {
            throw new Error('disk_full_on_restore');
          },
        }),
      (err: unknown) =>
        err instanceof DailyAiAlphaScoresError &&
        err.code === 'WAREHOUSE_RESTORE_FAILED' &&
        err.cause === originalUpdateErr,
    );

    // (10-e) m6: preUpdateSnapshotPath === null 상태에서 무결성 실패 시 WAREHOUSE_CORRUPT_NO_SNAPSHOT 발생
    await assert.rejects(
      () =>
        executeWarehouseUpdateWithSnapshotGuard({
          dbPath,
          snapshotDir: snapDir,
          asOfDate: '2026-12-18',
          runUpdate: async () => 'done',
          createSnapshotFn: async () => null,
          verifyIntegrityFn: () => ({ ok: false, detail: 'fresh_db_corrupted' }),
        }),
      (err: unknown) =>
        err instanceof DailyAiAlphaScoresError && err.code === 'WAREHOUSE_CORRUPT_NO_SNAPSHOT',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 11. 정상 원자적 교체 + m1 ADV 결측 차단 + 실제 루프백 HTTP 자기 검증 + N4 Origin 검증
// ============================================================================

test('11. 정상 실행 시 원자적 교체·m1 ADV 결측 차단·실제 루프백 HTTP 자기 검증을 통과하고 비루프백/https/불일치 응답을 거부한다', async () => {
  // N4: http 루프백 외(https, 원격 IP/도메인) 모두 차단
  assert.throws(
    () => assertLoopbackApiOrigin('https://127.0.0.1:4304'),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'INVALID_API_ORIGIN',
  );
  assert.throws(
    () => assertLoopbackApiOrigin('http://192.168.0.5:4304'),
    (err: unknown) => err instanceof DailyAiAlphaScoresError && err.code === 'NON_LOOPBACK_API_ORIGIN',
  );

  // HTTP 자기 검증 실패 케이스 (503 · available:false · asOfDate 불일치 · holdoutSealed:false)
  assert.equal(
    (
      await verifyLatestScoresHttpEndpoint({
        apiOrigin: 'http://127.0.0.1:4304',
        expectedAsOfDate: '2026-12-18',
        transport: (async () => new Response('down', { status: 503 })) as typeof fetch,
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await verifyLatestScoresHttpEndpoint({
        apiOrigin: 'http://127.0.0.1:4304',
        expectedAsOfDate: '2026-12-18',
        transport: (async () =>
          new Response(
            JSON.stringify({ schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA, available: false }),
            { status: 200 },
          )) as typeof fetch,
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await verifyLatestScoresHttpEndpoint({
        apiOrigin: 'http://127.0.0.1:4304',
        expectedAsOfDate: '2026-12-21',
        transport: (async () =>
          new Response(
            JSON.stringify({
              schemaVersion: AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
              available: true,
              snapshot: makeExistingValidSnapshot('2026-12-18'),
            }),
            { status: 200 },
          )) as typeof fetch,
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await verifyLatestScoresHttpEndpoint({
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
      })
    ).ok,
    false,
  );

  // 실제 루프백 HTTP 서버 통합 테스트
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
              { code: '051910', name: 'LG화학' },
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
    assert.equal(res.scoredCount, 5);
    assert.equal(
      res.targetHoldingsCount,
      2,
      '거래정지(005380)·유동성 미달(035420)·m1 ADV 결측(051910) 3종은 목표 비중에서 제외되어야 합니다.',
    );

    const dirEntries = readdirSync(aiAlphaDir);
    assert.equal(dirEntries.filter((f) => f.includes('.tmp')).length, 0);
    const scoresFile = join(aiAlphaDir, 'latest-scores.json');
    assert.equal(statSync(scoresFile).mode & 0o777, 0o600);

    const diskSnap = validateAiAlphaLatestScoresSnapshot(
      JSON.parse(readFileSync(scoresFile, 'utf8')),
    );
    assert.equal(diskSnap.schemaVersion, 'ai-alpha-latest-scores/1');
    assert.equal(diskSnap.asOfDate, '2026-12-18');
    assert.equal(diskSnap.shadowOnly, true);
    assert.equal(diskSnap.holdoutSealed, true);

    const trackSnap = diskSnap.tracks.krx_stock_s;
    assert.ok(trackSnap && trackSnap.targetWeights);
    assert.equal(trackSnap.targetWeights['035420'], undefined);
    assert.equal(trackSnap.targetWeights['005380'], undefined);
    assert.equal(trackSnap.targetWeights['051910'], undefined, 'm1: adv60MedianWon=null 종목은 비중 배분에서 차단되어야 합니다.');
    assert.ok((trackSnap.targetWeights['005930'] ?? 0) > 0);
    assert.ok((trackSnap.targetWeights['000660'] ?? 0) > 0);
    for (const w of Object.values(trackSnap.targetWeights)) {
      assert.ok(w <= 0.12 + 1e-9);
    }

    assert.equal(existsSync(workspaceDbPath), false);
    assert.equal(existsSync(researchDbPath), false);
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
// 12. deploy/systemd/gon-stock03-ai-alpha-scores.{service,timer} 정적 검증
// ============================================================================

test('12. deploy/systemd/gon-stock03-ai-alpha-scores.{service,timer} 정적 규칙과 기존 타이머 비충돌·무변경을 검증한다', () => {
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
  assert.equal(inaccessible.includes('-%h/.local/share/gon-stock03/data'), false);
  // N2: 거부 목록 성격 및 kis-ipc 허용 사유가 주석에 명시되어 있는지 확인
  assert.ok(svcRaw.includes('거부 목록'));
  assert.ok(svcRaw.includes('kis-ipc'));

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

  assert.deepEqual(tmr.Timer?.OnCalendar, ['Mon..Fri *-*-* 17:00:00 Asia/Seoul']);
  assert.deepEqual(tmr.Timer?.Persistent, ['false']);
  assert.deepEqual(tmr.Timer?.Unit, ['gon-stock03-ai-alpha-scores.service']);
  assert.deepEqual(tmr.Install?.WantedBy, ['timers.target']);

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
