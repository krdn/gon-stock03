/**
 * AI Alpha Engine v1 — 평일 장후 일일 스코어(`latest-scores.json`) 자동 갱신 스크립트.
 *
 * ### 동작 단계
 * 1. **Stage 0 (날짜·세션 가드 + 0-비용 안전 스킵 + 단일 인스턴스 락)**:
 *    - 미래일(`asOfDate > todayKst`), Holdout 봉인 구간(`asOfDate <= 2026-12-17`), 달력 만료, 미확정 KRX 세션은
 *      어떠한 파일/DB 변이 전에 즉시 Fail-Closed(`exit 1`) 거부한다.
 *    - KRX 비개장일(주말·공휴일) 또는 정규장 마감 정산 버퍼(`close + 10분`) 이전 실행 시 외부 호출·DB 오픈·추론 없이 `exit 0`.
 *    - 단일 인스턴스 파이프라인 배타 락(`O_EXCL` + PID/스테일 검사)을 획득한 뒤, 당일 유효 `latest-scores.json`이 이미 존재하면
 *      `--force` 미지정 시 0-비용으로 즉시 `exit 0`.
 * 2. **Stage 2 (안전한 `alpha-warehouse.sqlite` 증분 갱신 + 수집 완전성 게이트)**:
 *    - 라이브 운영 DB(`workspace.sqlite`, `research.sqlite`, `account-leases.sqlite`, `kis-ipc.sqlite`) 직접 오픈을 원천 차단한다.
 *    - 갱신 전 `0700` 스냅샷 디렉터리에 Node 24 `node:sqlite` `backup()` API로 사전 스냅샷(`0600` + `fsync` + `PRAGMA integrity_check`)을 생성한다.
 *    - `scripts/collect-alpha-warehouse.ts`의 `runAlphaWarehouseCollection`(`--resume` 증분, KIS IPC `P3` 및
 *      `/tmp/gon-stock03-kis.lock`, OpenDART/FRED 레이트 리밋 준수)을 재사용한다.
 *    - 이번 `runId`의 `bars`/`flows`/`macro` 수집 중 `status === 'failed'`가 1건이라도 존재하면 Fail-Closed 차단한다.
 *    - 갱신 후 무결성 검증 실패 시 사전 스냅샷에서 `fsync` 원자 복원(복원 실패 시 원 오류를 `cause`로 보존)한다.
 * 3. **Stage 3 (5축 최우수 아티팩트 추론 + 피처 계약·커버리지 엄격 검증)**:
 *    - `loadVerifiedAiAlphaArtifact`로 SHA-256 무결성 검증된 아티팩트를 로드하고, `ml/alpha-factory` 읽기 전용 `features` CLI로 당일 6축 PIT 피처를 추출한다.
 *    - `featureSpecVersion === artifact.featureSpecVersion`, `normalize === 'rank'`, `featureNames` 완전성, 모든 행의 `features` plain record 키/유한성,
 *      결측 비율 상한, 직전 영업일·목표 유니버스(230종) 대비 커버리지 하한(`>= 90%`)을 엄격 검증한다.
 *    - 순수 Node 24 추론기(`inferBatch` · `computeAiAlphaDynamicExposure` · `allocateAiAlphaTopK`)로 스코어·예상 승률·목표 비중
 *      (거래정지 및 유동성 하한 미달/결측 제외, 종목당 최대 12% 캡)·시장 레짐 확률(비유한/범위 밖 Fail-Closed)을 산출한다.
 *      (단일일 독립 스코어링에서는 포트폴리오 시계열이 없으므로 동적 노출도 입력에 중립 변동성 `realizedAnnualVol = targetAnnualVol` 및 `currentDrawdown = 0`을 사용한다.)
 * 4. **Stage 4 (사전 검증 + 원자적 교체)**:
 *    - `validateAiAlphaLatestScoresSnapshot`으로 `schemaVersion: 'ai-alpha-latest-scores/1'`, `shadowOnly: true`, `holdoutSealed: true`를 사전 검증한 뒤
 *      `writeAiAlphaLatestScoresAtomic`(같은 디렉터리 임시 파일 + `fsync` + `rename`)으로 원자적 교체한다.
 * 5. **Stage 5 (HTTP 자기 검증 + 실패 시 원자적 롤백)**:
 *    - 교체 직후 `GET http://127.0.0.1:4304/api/research/ai-alpha/latest-scores`로 `HTTP 200`, `available === true`,
 *      `asOfDate`·`artifactId`·`shadowOnly === true`·`holdoutSealed === true` 일치를 검증한다.
 *    - 자기 검증 실패 시 직전 유효 `latest-scores.json` 바이트를 원자적으로 복원(이전 파일이 없었으면 미검증 신규 파일 삭제)하여
 *      기존 파일 무훼손을 유지하고 후속 비-`--force` 실행이 `ALREADY_COMPUTED`로 은폐되는 것을 원천 차단한다.
 *
 * ### 절대 안전 불변식
 * - 주문 0건 · 자동매매 무접촉 (`shadowOnly: true`, `Plane L` 영구 잠금).
 * - Holdout 292거래일(`2025-10-13~2026-12-17`) 봉인 유지 (`asOfDate <= 2026-12-17` 차단, `.holdout*` 미생성).
 * - 라이브 SQLite(`workspace.sqlite`·`research.sqlite`) 직접 오픈 금지 · `4303`/`4304` 재기동 금지 · 민감정보 로그 출력 금지.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  isCalendarSnapshotFresh,
  isKrxTradingDay,
  resolveConfirmedKrxHours,
} from '../shared/krx-calendar.ts';
import {
  AI_ALPHA_LATEST_SCORES_SCHEMA,
  MAX_ARTIFACT_JSON_BYTES,
  TRACK_HARD_MAX_WEIGHT,
  allocateAiAlphaTopK,
  assertIsoDate,
  computeAiAlphaDynamicExposure,
  inferBatch,
  loadVerifiedAiAlphaArtifact,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaFeatureRow,
  type AiAlphaLatestScoreRowV1,
  type AiAlphaLatestScoresSnapshotV1,
  type AiAlphaModelArtifactV1,
  type AiAlphaTrack,
} from '../shared/quant/ai-alpha/index.ts';
import { FORWARD_AI_ALPHA_PORTFOLIO_IDS } from '../shared/research/alpha-forward-paper-types.ts';
import { redactSensitive } from '../server/redact.ts';
import {
  AI_ALPHA_LATEST_SCORES_FILENAME,
  AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA,
  writeAiAlphaLatestScoresAtomic,
} from '../server/research/ai-alpha-store.ts';
import {
  AlphaWarehouseStore,
  addPitCalendarDays,
  normalizePitIsoDate,
  resolveAlphaWarehouseDbPath,
  type WarehouseCollectionSource,
} from '../server/research/alpha-warehouse-store.ts';
import {
  DEFAULT_READONLY_API_ORIGIN,
  DEFAULT_WAREHOUSE_FROM_DATE,
  runAlphaWarehouseCollection,
  type RunAlphaWarehouseCollectionResult,
} from './collect-alpha-warehouse.ts';
import {
  DEFAULT_KIS_FLOCK_PATH,
  formatSystemNowAsKstIso,
} from './run-alpha-forward-paper-daily.ts';

export const DEFAULT_AI_ALPHA_DAILY_TRACK: AiAlphaTrack = 'krx_stock_s';
export const DEFAULT_AI_ALPHA_ARTIFACT_FILENAME = 'ai-alpha-v1-krx_stock_s-h20.artifact.json' as const;
export const DEFAULT_AI_ALPHA_DAILY_API_ORIGIN = DEFAULT_READONLY_API_ORIGIN;
export const DEFAULT_AI_ALPHA_REGIME_LABELS: readonly string[] = Object.freeze([
  '상승/저변동',
  '횡보',
  '하락/고변동',
]);
export const DEFAULT_DAILY_WAREHOUSE_CORE_SOURCES: readonly WarehouseCollectionSource[] = Object.freeze([
  'bars',
  'flows',
  'macro',
  'etf-graph',
  'universe',
]);
export const CORE_REQUIRED_COLLECTION_SOURCES: ReadonlySet<WarehouseCollectionSource> = new Set([
  'bars',
  'flows',
  'macro',
]);
export const DEFAULT_TARGET_TRACK_S_COUNT = 230;
export const DEFAULT_MIN_COVERAGE_RATIO = 0.9;
export const DEFAULT_MAX_ALL_NULL_ROW_RATIO = 0.05;
export const DEFAULT_MAX_OVERALL_FEATURE_MISSING_RATIO = 0.5;
export const DEFAULT_FUNDAMENTALS_LOOKBACK_DAYS = 14;
export const MAX_WAREHOUSE_PRE_UPDATE_SNAPSHOTS = 3;
export const DEFAULT_PIPELINE_LOCK_STALE_MS = 30 * 60 * 1000;
export const HOLDOUT_MARKER_FILENAME = '.holdout-evaluated.lock' as const;
/** 봉인 Holdout 292거래일(`2025-10-13~2026-12-17`) 말일. 이 날짜 이하의 `--date` 실행은 물리 차단한다. */
export const HOLDOUT_SEALED_END_DATE = '2026-12-17' as const;
export const DAILY_FEATURES_SCHEMA_VERSION = 'ai-alpha-daily-features/1' as const;
export const EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE =
  'neutral_vol_and_zero_drawdown(realizedAnnualVol=targetAnnualVol,currentDrawdown=0)' as const;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALPHA_FACTORY_PROJECT_DIR = path.join(REPO_ROOT, 'ml', 'alpha-factory');
const EPS = 1e-12;
const REGIME_PROB_SUM_TOLERANCE = 1e-3;

/** 일일 6축 PIT 피처 추출 결과의 단일 종목 행. */
export interface DailyAiAlphaFeatureRow {
  readonly code: string;
  readonly halted: boolean;
  readonly adv60MedianWon: number | null;
  readonly features: Readonly<Record<string, number | null>>;
}

/** `ml/alpha-factory` `features` CLI 출력 계약 (`ai-alpha-daily-features/1`). */
export interface DailyAiAlphaFeaturePayload {
  readonly schemaVersion: typeof DAILY_FEATURES_SCHEMA_VERSION;
  readonly asOfDate: string;
  readonly track: AiAlphaTrack;
  readonly normalize: 'rank';
  readonly featureSpecVersion: string;
  readonly featureNames: readonly string[];
  readonly rowCount: number;
  readonly rows: readonly DailyAiAlphaFeatureRow[];
}

/** 피처 계약 엄격 검증 옵션 (M2). */
export interface FeaturePayloadContractRequirements {
  readonly expectedFeatureSpecVersion?: string;
  readonly requiredFeatureNames?: readonly string[];
  readonly maxAllNullRowRatio?: number;
  readonly maxOverallMissingRatio?: number;
}

/** 핵심 수집 실패 기록 요약 (M1). */
export interface FailedCoreCollectionRunEntry {
  readonly sourceName: string;
  readonly code: string | null;
  readonly reason: string | null;
}

/** CLI 인자 파싱 결과 계약. */
export interface UpdateAiAlphaDailyScoresCliConfig {
  readonly asOfDate: string;
  readonly force: boolean;
  readonly dryRun: boolean;
  readonly skipWarehouseUpdate: boolean;
  readonly skipFundamentals: boolean;
  readonly skipVerify: boolean;
  readonly json: boolean;
  readonly help: boolean;
  readonly track: AiAlphaTrack;
  readonly warehouseDbPath: string;
  readonly aiAlphaDir: string;
  readonly artifactPath: string;
  readonly snapshotDir: string;
  readonly pipelineLockPath: string;
  readonly apiOrigin: string;
  readonly kisLockPath: string;
  readonly fundamentalsLookbackDays: number;
  readonly targetTrackSCount: number;
  readonly minCoverageRatio: number;
}

/** `runDailyAiAlphaScoresUpdate` 의존성 주입 옵션 (격리 단위/통합 테스트 및 실전 공용). */
export interface RunDailyAiAlphaScoresOptions {
  readonly config: UpdateAiAlphaDailyScoresCliConfig;
  readonly transport?: typeof fetch;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
  readonly updateWarehouseFn?: (params: {
    readonly asOfDate: string;
    readonly warehouseDbPath: string;
    readonly track: AiAlphaTrack;
    readonly apiOrigin: string;
    readonly kisLockPath: string;
    readonly skipFundamentals: boolean;
    readonly fundamentalsLookbackDays: number;
  }) => Promise<WarehouseUpdateOutcome>;
  readonly extractFeaturesFn?: (params: {
    readonly asOfDate: string;
    readonly warehouseDbPath: string;
    readonly track: AiAlphaTrack;
    readonly env: NodeJS.ProcessEnv;
  }) => Promise<DailyAiAlphaFeaturePayload>;
  readonly fetchMasterNamesFn?: (params: {
    readonly apiOrigin: string;
    readonly transport: typeof fetch;
  }) => Promise<ReadonlyMap<string, string>>;
  readonly verifyWarehouseIntegrityFn?: (
    dbPath: string,
  ) => { readonly ok: boolean; readonly detail: string };
  readonly getPreviousDayRowCountFn?: (params: {
    readonly dbPath: string;
    readonly asOfDate: string;
    readonly track: AiAlphaTrack;
  }) => number | null;
  readonly resolveConfirmedKrxHoursFn?: (
    day: string,
  ) => { readonly open: string; readonly close: string } | null;
  readonly restoreWarehouseSnapshotFn?: (snapshotPath: string, targetDbPath: string) => void;
  readonly createPreUpdateSnapshotFn?: (params: {
    readonly dbPath: string;
    readonly snapshotDir: string;
    readonly asOfDate: string;
  }) => Promise<string | null>;
}

/** 웨어하우스 증분 갱신 요약. */
export interface WarehouseUpdateOutcome {
  readonly updated: boolean;
  readonly preUpdateSnapshotPath: string | null;
  readonly coreRunId: string | null;
  readonly fundamentalsRunId: string | null;
  readonly failedCoreRuns?: readonly FailedCoreCollectionRunEntry[];
}

/** HTTP 자기 검증 결과. */
export interface HttpSelfVerifyResult {
  readonly ok: boolean;
  readonly status: number;
  readonly available: boolean;
  readonly asOfDate: string | null;
  readonly artifactId: string | null;
  readonly shadowOnly: boolean | null;
  readonly holdoutSealed: boolean | null;
  readonly reason: string | null;
}

/** 일일 스코어 갱신 최종 실행 결과. */
export interface RunDailyAiAlphaScoresResult {
  readonly status: 'updated' | 'skipped' | 'dry_run' | 'failed';
  readonly exitCode: 0 | 1;
  readonly asOfDate: string;
  readonly track: AiAlphaTrack;
  readonly reason: string;
  readonly errorCode?: string;
  readonly latestScoresPath: string;
  readonly artifactId?: string;
  readonly scoredCount?: number;
  readonly targetHoldingsCount?: number;
  readonly exposure?: number;
  readonly exposureAssumptions?: typeof EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE;
  readonly preUpdateSnapshotPath?: string | null;
  readonly httpVerified?: boolean;
  readonly rolledBackLatestScores?: boolean;
}

/** AI Alpha 일일 스코어 갱신 Fail-Closed 오류 (`cause` 보존 지원). */
export class DailyAiAlphaScoresError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = 'DailyAiAlphaScoresError';
    this.code = code;
  }
}

/** 단일 인스턴스 파이프라인 락 핸들. */
export interface PipelineExclusiveLockHandle {
  readonly lockPath: string;
  readonly token: string;
  release(): void;
}

/** 기본 AI Alpha 루트 디렉터리(`~/.local/share/gon-stock03/ai-alpha`). */
export function resolveDefaultAiAlphaDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const fromEnv = env.GON_AI_ALPHA_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return path.resolve(homeDir, '.local', 'share', 'gon-stock03', 'ai-alpha');
}

/** 기본 5축 최우수 아티팩트 파일 경로. */
export function resolveDefaultArtifactPath(
  aiAlphaDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.GON_AI_ALPHA_ARTIFACT_PATH?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return path.resolve(aiAlphaDir, 'artifacts', DEFAULT_AI_ALPHA_ARTIFACT_FILENAME);
}

/** 기본 웨어하우스 사전 스냅샷 보관 디렉터리(`0700`). */
export function resolveDefaultWarehouseSnapshotDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const fromEnv = env.GON_AI_ALPHA_SNAPSHOT_DIR?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  const stateHome = env.XDG_STATE_HOME?.trim() || path.resolve(homeDir, '.local', 'state');
  return path.resolve(stateHome, 'gon-stock03', 'ai-alpha-snapshots');
}

/** 기본 파이프라인 단일 인스턴스 락 파일 경로(`~/.local/state/gon-stock03/ai-alpha-daily-scores.lock`). */
export function resolveDefaultPipelineLockPath(
  snapshotDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.GON_AI_ALPHA_SCORES_LOCK_FILE?.trim();
  if (fromEnv && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
  return path.resolve(path.dirname(snapshotDir), 'ai-alpha-daily-scores.lock');
}

/** 로컬 루프백(`http://127.0.0.1` / `http://localhost`) 전용 읽기 API Origin 검증 (N4). */
export function assertLoopbackApiOrigin(rawOrigin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin.trim());
  } catch {
    throw new DailyAiAlphaScoresError(
      'INVALID_API_ORIGIN',
      `--api-origin이 유효한 URL이 아닙니다('${rawOrigin}').`,
    );
  }
  if (parsed.protocol !== 'http:') {
    throw new DailyAiAlphaScoresError(
      'INVALID_API_ORIGIN',
      `--api-origin은 로컬 루프백 http 스킴만 허용됩니다('${parsed.protocol}').`,
    );
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new DailyAiAlphaScoresError(
      'NON_LOOPBACK_API_ORIGIN',
      `--api-origin은 로컬 루프백(127.0.0.1 또는 localhost)만 허용됩니다('${parsed.hostname}').`,
    );
  }
  return parsed.origin;
}

/**
 * CLI 인자 배열을 파싱·검증하여 `UpdateAiAlphaDailyScoresCliConfig`를 반환한다.
 */
export function parseUpdateAiAlphaDailyScoresCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  nowDate: Date = new Date(),
  homeDir: string = os.homedir(),
): UpdateAiAlphaDailyScoresCliConfig {
  const todayKst = formatSystemNowAsKstIso(nowDate).slice(0, 10);

  let asOfDate = todayKst;
  let force = false;
  let dryRun = false;
  let skipWarehouseUpdate = false;
  let skipFundamentals = false;
  let skipVerify = false;
  let json = false;
  let help = false;
  let track: AiAlphaTrack = DEFAULT_AI_ALPHA_DAILY_TRACK;
  let explicitDbPath: string | undefined;
  let explicitAiAlphaDir: string | undefined;
  let explicitOutPath: string | undefined;
  let explicitArtifactPath: string | undefined;
  let explicitSnapshotDir: string | undefined;
  let explicitPipelineLockPath: string | undefined;
  let rawApiOrigin = env.GON_STOCK_API_BASE_URL?.trim() || DEFAULT_AI_ALPHA_DAILY_API_ORIGIN;
  let kisLockPath = DEFAULT_KIS_FLOCK_PATH;
  let fundamentalsLookbackDays = DEFAULT_FUNDAMENTALS_LOOKBACK_DAYS;
  let targetTrackSCount = DEFAULT_TARGET_TRACK_S_COUNT;
  let minCoverageRatio = DEFAULT_MIN_COVERAGE_RATIO;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const nextVal = (): string => {
      const val = argv[i + 1];
      if (val === undefined || val.startsWith('--')) {
        throw new DailyAiAlphaScoresError('CLI_ARG_MISSING', `옵션 '${arg}'에 인자값이 필요합니다.`);
      }
      i += 1;
      return val;
    };

    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-warehouse-update') {
      skipWarehouseUpdate = true;
    } else if (arg === '--skip-fundamentals') {
      skipFundamentals = true;
    } else if (arg === '--skip-verify') {
      skipVerify = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--date') {
      asOfDate = normalizePitIsoDate(nextVal(), '--date');
    } else if (arg.startsWith('--date=')) {
      asOfDate = normalizePitIsoDate(arg.slice('--date='.length), '--date');
    } else if (arg === '--track') {
      const t = nextVal().trim();
      if (t !== 'krx_stock_s') {
        throw new DailyAiAlphaScoresError(
          'UNSUPPORTED_TRACK',
          `일일 장후 스코어 갱신은 현재 트랙 S('krx_stock_s') 단독만 지원합니다(입력: '${t}').`,
        );
      }
      track = t;
    } else if (arg.startsWith('--track=')) {
      const t = arg.slice('--track='.length).trim();
      if (t !== 'krx_stock_s') {
        throw new DailyAiAlphaScoresError(
          'UNSUPPORTED_TRACK',
          `일일 장후 스코어 갱신은 현재 트랙 S('krx_stock_s') 단독만 지원합니다(입력: '${t}').`,
        );
      }
      track = t;
    } else if (arg === '--warehouse-db' || arg === '--db') {
      explicitDbPath = nextVal();
    } else if (arg.startsWith('--warehouse-db=')) {
      explicitDbPath = arg.slice('--warehouse-db='.length);
    } else if (arg.startsWith('--db=')) {
      explicitDbPath = arg.slice('--db='.length);
    } else if (arg === '--ai-alpha-dir') {
      explicitAiAlphaDir = nextVal();
    } else if (arg.startsWith('--ai-alpha-dir=')) {
      explicitAiAlphaDir = arg.slice('--ai-alpha-dir='.length);
    } else if (arg === '--out') {
      explicitOutPath = nextVal();
    } else if (arg.startsWith('--out=')) {
      explicitOutPath = arg.slice('--out='.length);
    } else if (arg === '--artifact') {
      explicitArtifactPath = nextVal();
    } else if (arg.startsWith('--artifact=')) {
      explicitArtifactPath = arg.slice('--artifact='.length);
    } else if (arg === '--snapshot-dir') {
      explicitSnapshotDir = nextVal();
    } else if (arg.startsWith('--snapshot-dir=')) {
      explicitSnapshotDir = arg.slice('--snapshot-dir='.length);
    } else if (arg === '--lock-file') {
      explicitPipelineLockPath = nextVal();
    } else if (arg.startsWith('--lock-file=')) {
      explicitPipelineLockPath = arg.slice('--lock-file='.length);
    } else if (arg === '--api-origin') {
      rawApiOrigin = nextVal();
    } else if (arg.startsWith('--api-origin=')) {
      rawApiOrigin = arg.slice('--api-origin='.length);
    } else if (arg === '--kis-lock-file') {
      kisLockPath = nextVal().trim();
    } else if (arg.startsWith('--kis-lock-file=')) {
      kisLockPath = arg.slice('--kis-lock-file='.length).trim();
    } else if (arg === '--fundamentals-lookback-days') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1 || n > 365) {
        throw new DailyAiAlphaScoresError(
          'CLI_ARG_INVALID',
          '--fundamentals-lookback-days는 1~365 범위 정수여야 합니다.',
        );
      }
      fundamentalsLookbackDays = n;
    } else if (arg.startsWith('--fundamentals-lookback-days=')) {
      const n = Number(arg.slice('--fundamentals-lookback-days='.length));
      if (!Number.isInteger(n) || n < 1 || n > 365) {
        throw new DailyAiAlphaScoresError(
          'CLI_ARG_INVALID',
          '--fundamentals-lookback-days는 1~365 범위 정수여야 합니다.',
        );
      }
      fundamentalsLookbackDays = n;
    } else if (arg === '--target-track-s-count') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1) {
        throw new DailyAiAlphaScoresError(
          'CLI_ARG_INVALID',
          '--target-track-s-count는 1 이상의 정수여야 합니다.',
        );
      }
      targetTrackSCount = n;
    } else if (arg.startsWith('--target-track-s-count=')) {
      const n = Number(arg.slice('--target-track-s-count='.length));
      if (!Number.isInteger(n) || n < 1) {
        throw new DailyAiAlphaScoresError(
          'CLI_ARG_INVALID',
          '--target-track-s-count는 1 이상의 정수여야 합니다.',
        );
      }
      targetTrackSCount = n;
    } else if (arg === '--min-coverage-ratio') {
      const r = Number(nextVal());
      if (!Number.isFinite(r) || r <= 0 || r > 1) {
        throw new DailyAiAlphaScoresError(
          'CLI_ARG_INVALID',
          '--min-coverage-ratio는 (0, 1] 범위 유한수여야 합니다.',
        );
      }
      minCoverageRatio = r;
    } else if (arg.startsWith('--min-coverage-ratio=')) {
      const r = Number(arg.slice('--min-coverage-ratio='.length));
      if (!Number.isFinite(r) || r <= 0 || r > 1) {
        throw new DailyAiAlphaScoresError(
          'CLI_ARG_INVALID',
          '--min-coverage-ratio는 (0, 1] 범위 유한수여야 합니다.',
        );
      }
      minCoverageRatio = r;
    } else {
      throw new DailyAiAlphaScoresError('CLI_ARG_UNKNOWN', `알 수 없는 CLI 옵션입니다: ${arg}`);
    }
  }

  let aiAlphaDir = explicitAiAlphaDir
    ? path.resolve(explicitAiAlphaDir)
    : resolveDefaultAiAlphaDir(env, homeDir);

  const envOutPath = env.GON_AI_ALPHA_LATEST_SCORES_PATH?.trim();
  const effectiveOut = explicitOutPath?.trim() || envOutPath;
  if (effectiveOut) {
    const resolvedOut = path.resolve(effectiveOut);
    if (path.basename(resolvedOut) !== AI_ALPHA_LATEST_SCORES_FILENAME) {
      throw new DailyAiAlphaScoresError(
        'INVALID_OUT_PATH',
        `출력 파일명은 반드시 '${AI_ALPHA_LATEST_SCORES_FILENAME}'이어야 합니다('${resolvedOut}').`,
      );
    }
    aiAlphaDir = path.dirname(resolvedOut);
  }

  const warehouseDbPath = resolveAlphaWarehouseDbPath({
    dbPath: explicitDbPath,
    env,
    homeDir,
  });
  const artifactPath = explicitArtifactPath
    ? path.resolve(explicitArtifactPath)
    : resolveDefaultArtifactPath(aiAlphaDir, env);
  const snapshotDir = explicitSnapshotDir
    ? path.resolve(explicitSnapshotDir)
    : resolveDefaultWarehouseSnapshotDir(env, homeDir);
  const pipelineLockPath = explicitPipelineLockPath
    ? path.resolve(explicitPipelineLockPath)
    : resolveDefaultPipelineLockPath(snapshotDir, env);
  const apiOrigin = assertLoopbackApiOrigin(rawApiOrigin);

  return {
    asOfDate,
    force,
    dryRun,
    skipWarehouseUpdate,
    skipFundamentals,
    skipVerify,
    json,
    help,
    track,
    warehouseDbPath,
    aiAlphaDir,
    artifactPath,
    snapshotDir,
    pipelineLockPath,
    apiOrigin,
    kisLockPath,
    fundamentalsLookbackDays,
    targetTrackSCount,
    minCoverageRatio,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 단일 파일에 대해 `fsync`를 수행해 디스크 영속성을 보장한다(m6). */
function fsyncFilePath(filePath: string): void {
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const fd = openSync(filePath, fsConstants.O_RDONLY | noFollow);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** 심볼릭 링크·비정규 파일·크기 상한을 검사하며 UTF-8 정규 파일을 안전하게 읽는다. */
function readRegularFileUtf8Safe(filePath: string, maxBytes: number): string | null {
  const abs = path.resolve(filePath);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DailyAiAlphaScoresError(
      'UNSAFE_FILE_PATH',
      `심볼릭 링크 또는 비정규 파일은 읽을 수 없습니다('${abs}').`,
    );
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const nonBlock = fsConstants.O_NONBLOCK ?? 0;
  const fd = openSync(abs, fsConstants.O_RDONLY | noFollow | nonBlock);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new DailyAiAlphaScoresError('UNSAFE_FILE_PATH', `일반 파일이 아닙니다('${abs}').`);
    }
    if (fst.size > maxBytes) {
      throw new DailyAiAlphaScoresError(
        'FILE_TOO_LARGE',
        `파일 크기가 상한(${maxBytes} bytes)을 초과했습니다('${abs}').`,
      );
    }
    const buf = Buffer.alloc(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** 지정 문자열 바이트를 같은 디렉터리 임시 파일 + `fsync` + `rename`으로 원자 복원한다(m2). */
function writeRawBytesAtomic(targetPath: string, content: string): void {
  const absTarget = path.resolve(targetPath);
  const dir = path.dirname(absTarget);
  const base = path.basename(absTarget);
  const tmpPath = path.join(dir, `.${base}.rollback-${randomBytes(8).toString('hex')}.tmp`);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o600,
    );
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, absTarget);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 정리 오류 무시
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // 임시 파일 미존재 시 무시
    }
    throw err;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    // EPERM: 프로세스는 존재하나 시그널 권한이 없음 -> 살아 있음으로 간주(Fail-Closed)
    return code === 'EPERM';
  }
}

/** 기존 `latest-scores.json`의 부재(`ENOENT`)와 읽기/권한 오류를 명시적으로 분리한다(Minor-2). */
export function capturePreviousLatestScoresState(
  latestScoresPath: string,
): { readonly existed: false; readonly bytes: null } | { readonly existed: true; readonly bytes: string } {
  const abs = path.resolve(latestScoresPath);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st) {
    return { existed: false, bytes: null };
  }
  try {
    const bytes = readRegularFileUtf8Safe(abs, MAX_ARTIFACT_JSON_BYTES);
    if (bytes === null) {
      return { existed: false, bytes: null };
    }
    return { existed: true, bytes };
  } catch (err) {
    throw new DailyAiAlphaScoresError(
      'PREVIOUS_LATEST_SCORES_UNREADABLE',
      `기존 latest-scores.json을 안전하게 읽을 수 없어 교체를 중단합니다(${err instanceof Error ? err.message : String(err)}).`,
      { cause: err },
    );
  }
}

function readCurrentHostBootId(): string | null {
  try {
    const raw = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 전체 파이프라인(스냅샷·수집·추론·교체·복원)의 동시 실행 경합을 차단하는 단일 인스턴스 배타 락을 획득한다(m5 · Minor-1).
 * - `O_CREAT | O_EXCL | O_NOFOLLOW` (`0o600`) 원자 생성 및 Linux `boot_id` 기록으로 재부팅 후 PID 재사용 영구 차단을 방지한다.
 * - 기존 락이 존재할 때 `boot_id` 불일치(재부팅 이후 잔존) · 소유 PID 종료(`ESRCH`) · 타임스탬프 초과 비정상 락인 경우에만
 *   원자적 `rename` 후 정리로 경합 안전하게 회수하고 1회 재시도한다.
 */
export function acquirePipelineExclusiveLock(
  lockPath: string,
  options?: {
    readonly asOfDate?: string;
    readonly now?: () => Date;
    readonly staleMs?: number;
    readonly bootId?: string | null;
  },
): PipelineExclusiveLockHandle {
  const absLock = path.resolve(lockPath);
  const parentDir = path.dirname(absLock);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parentSt = lstatSync(parentDir);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new DailyAiAlphaScoresError(
      'UNSAFE_LOCK_PATH',
      `파이프라인 락 상위 디렉터리가 심볼릭 링크 또는 비정규 경로입니다('${parentDir}').`,
    );
  }
  const existingSt = lstatSync(absLock, { throwIfNoEntry: false });
  if (existingSt && (existingSt.isSymbolicLink() || !existingSt.isFile())) {
    throw new DailyAiAlphaScoresError(
      'UNSAFE_LOCK_PATH',
      `파이프라인 락 경로가 심볼릭 링크 또는 비정규 파일입니다('${absLock}').`,
    );
  }

  const nowFn = options?.now ?? (() => new Date());
  const staleMs = options?.staleMs ?? DEFAULT_PIPELINE_LOCK_STALE_MS;
  const currentBootId = options?.bootId !== undefined ? options.bootId : readCurrentHostBootId();
  const token = randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    bootId: currentBootId,
    token,
    asOfDate: options?.asOfDate ?? null,
    acquiredAt: nowFn().toISOString(),
  });
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;

  const tryCreate = (): boolean => {
    let fd: number | null = null;
    try {
      fd = openSync(
        absLock,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
        0o600,
      );
      writeFileSync(fd, `${payload}\n`, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      return true;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // 정리 오류 무시
        }
      }
      const code = (err as { code?: string } | null)?.code;
      if (code === 'EEXIST') return false;
      throw err;
    }
  };

  if (!tryCreate()) {
    let staleReclaimable = false;
    let holderInfo = 'unknown';
    try {
      const raw = readFileSync(absLock, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (isPlainRecord(parsed) && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid)) {
        const pid = parsed.pid;
        const lockBootId = typeof parsed.bootId === 'string' ? parsed.bootId : null;
        const acquiredMs =
          typeof parsed.acquiredAt === 'string' ? Date.parse(parsed.acquiredAt) : Number.NaN;
        const ageMs = Number.isFinite(acquiredMs) ? nowFn().getTime() - acquiredMs : Number.POSITIVE_INFINITY;
        holderInfo = `pid=${pid}, bootId=${lockBootId ?? 'none'}, acquiredAt=${String(parsed.acquiredAt ?? 'unknown')}`;
        if (currentBootId !== null && lockBootId !== null && lockBootId !== currentBootId) {
          // 재부팅 이후 잔존한 이전 부팅 락은 동일 PID 번호가 재사용되었더라도 안전하게 스테일 판정
          staleReclaimable = true;
        } else if (!isPidAlive(pid)) {
          staleReclaimable = true;
        } else if (ageMs > staleMs && pid !== process.pid) {
          // 동일 부팅에서 살아 있는 프로세스는 장시간 실행을 고려해 Fail-Closed 유지
          staleReclaimable = false;
        }
      } else {
        const st = lstatSync(absLock, { throwIfNoEntry: false });
        const ageMs = st ? nowFn().getTime() - st.mtimeMs : 0;
        if (ageMs > staleMs) {
          staleReclaimable = true;
        }
      }
    } catch {
      const st = lstatSync(absLock, { throwIfNoEntry: false });
      const ageMs = st ? nowFn().getTime() - st.mtimeMs : 0;
      if (!st || ageMs > staleMs) {
        staleReclaimable = true;
      }
    }

    if (!staleReclaimable) {
      throw new DailyAiAlphaScoresError(
        'PIPELINE_LOCK_HELD',
        `다른 AI Alpha 스코어 갱신 프로세스가 실행 중입니다(${holderInfo}, lock=${absLock}).`,
      );
    }

    // 경합 안전한 스테일 락 회수: 직접 unlink 대신 원자적 rename으로 단일 회수자만 스테일 파일을 격리·삭제
    const staleQuarantinePath = `${absLock}.stale-${randomBytes(6).toString('hex')}`;
    try {
      renameSync(absLock, staleQuarantinePath);
      try {
        unlinkSync(staleQuarantinePath);
      } catch {
        // 격리 파일 정리 오류 무시
      }
    } catch {
      // 동시 경합에서 다른 프로세스가 먼저 회수한 경우 무시하고 원자 생성 재시도
    }
    if (!tryCreate()) {
      throw new DailyAiAlphaScoresError(
        'PIPELINE_LOCK_HELD',
        `스테일 락 정리 후 재획득 경합이 발생했습니다(lock=${absLock}).`,
      );
    }
  }

  let released = false;
  return {
    lockPath: absLock,
    token,
    release(): void {
      if (released) return;
      released = true;
      try {
        const raw = readFileSync(absLock, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (isPlainRecord(parsed) && parsed.token === token) {
          unlinkSync(absLock);
        }
      } catch {
        // 이미 삭제되었거나 소유권 불일치 시 무시
      }
    },
  };
}

/**
 * 기존 `latest-scores.json`이 대상 거래일(`asOfDate`)에 대해 유효하게 산출 완료되었는지 읽기 전용으로 점검한다.
 */
export function checkExistingLatestScoresForDate(
  aiAlphaDir: string,
  asOfDate: string,
  track: AiAlphaTrack = DEFAULT_AI_ALPHA_DAILY_TRACK,
): {
  readonly upToDate: boolean;
  readonly existingAsOfDate: string | null;
  readonly existingArtifactId: string | null;
  readonly snapshot: AiAlphaLatestScoresSnapshotV1 | null;
} {
  const targetPath = path.resolve(aiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME);
  let raw: string | null;
  try {
    raw = readRegularFileUtf8Safe(targetPath, MAX_ARTIFACT_JSON_BYTES);
  } catch {
    return {
      upToDate: false,
      existingAsOfDate: null,
      existingArtifactId: null,
      snapshot: null,
    };
  }
  if (raw === null) {
    return {
      upToDate: false,
      existingAsOfDate: null,
      existingArtifactId: null,
      snapshot: null,
    };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const validated = validateAiAlphaLatestScoresSnapshot(parsed);
    const hasTrack = validated.tracks[track] !== undefined;
    const upToDate =
      validated.asOfDate === asOfDate &&
      validated.shadowOnly === true &&
      validated.holdoutSealed === true &&
      hasTrack;
    return {
      upToDate,
      existingAsOfDate: validated.asOfDate,
      existingArtifactId: validated.artifactId,
      snapshot: validated,
    };
  } catch {
    return {
      upToDate: false,
      existingAsOfDate: null,
      existingArtifactId: null,
      snapshot: null,
    };
  }
}

/**
 * 5축 최우수 아티팩트를 심볼릭 링크·SHA-256 무결성 검증과 함께 로드한다.
 */
export function loadAndVerifyDailyArtifact(
  artifactPath: string,
  aiAlphaDir: string,
  expectedTrack: AiAlphaTrack = DEFAULT_AI_ALPHA_DAILY_TRACK,
): AiAlphaModelArtifactV1 {
  const holdoutMarkerPath = path.resolve(aiAlphaDir, HOLDOUT_MARKER_FILENAME);
  const markerStat = lstatSync(holdoutMarkerPath, { throwIfNoEntry: false });
  if (markerStat) {
    throw new DailyAiAlphaScoresError(
      'HOLDOUT_UNSEALED_MARKER_DETECTED',
      `Holdout 봉인 해제 마커('${HOLDOUT_MARKER_FILENAME}')가 감지되어 실행을 차단합니다.`,
    );
  }

  const raw = readRegularFileUtf8Safe(artifactPath, MAX_ARTIFACT_JSON_BYTES);
  if (raw === null) {
    throw new DailyAiAlphaScoresError(
      'ARTIFACT_NOT_FOUND',
      `AI Alpha 아티팩트 파일을 찾을 수 없습니다('${artifactPath}').`,
    );
  }

  const artifact = loadVerifiedAiAlphaArtifact(raw);
  if (artifact.track !== expectedTrack) {
    throw new DailyAiAlphaScoresError(
      'ARTIFACT_TRACK_MISMATCH',
      `아티팩트 트랙('${artifact.track}')이 기대 트랙('${expectedTrack}')과 불일치합니다.`,
    );
  }
  if (artifact.oosAuditSummary.holdoutSealed === false) {
    throw new DailyAiAlphaScoresError(
      'ARTIFACT_HOLDOUT_UNSEALED',
      '아티팩트 oosAuditSummary.holdoutSealed가 false이므로 실행을 차단합니다.',
    );
  }
  return artifact;
}

/** SQLite 파일의 `PRAGMA integrity_check`를 읽기 전용으로 검증한다. */
export function verifySqliteIntegrityReadOnly(
  dbPath: string,
): { readonly ok: boolean; readonly detail: string } {
  const safePath = resolveAlphaWarehouseDbPath(dbPath);
  if (!existsSync(safePath)) {
    return { ok: false, detail: 'DB 파일이 존재하지 않습니다.' };
  }
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(safePath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    const rows = db.prepare('PRAGMA integrity_check;').all() as Array<Record<string, unknown>>;
    const messages = rows.map((r) => String(Object.values(r)[0] ?? ''));
    const ok = messages.length === 1 && messages[0] === 'ok';
    return { ok, detail: messages.join('; ') || 'empty_result' };
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // 정리 오류 무시
      }
    }
  }
}

/** 이번 `runId`의 핵심 수집(`bars`/`flows`/`macro`) 중 `status === 'failed'` 건을 읽기 전용으로 조회한다(M1). */
export function queryFailedCoreCollectionRuns(params: {
  readonly dbPath: string;
  readonly runId: string;
}): FailedCoreCollectionRunEntry[] {
  const safeDbPath = resolveAlphaWarehouseDbPath(params.dbPath);
  if (!existsSync(safeDbPath)) {
    return [];
  }
  const store = new AlphaWarehouseStore({ dbPath: safeDbPath, readOnly: true });
  try {
    const failed = store.queryCollectionRuns({ runId: params.runId, status: 'failed' });
    return failed
      .filter((r) => CORE_REQUIRED_COLLECTION_SOURCES.has(r.sourceName))
      .map((r) => ({
        sourceName: r.sourceName,
        code: r.code,
        reason: r.reason,
      }));
  } finally {
    store.close();
  }
}

/** 핵심 수집(`bars`/`flows`/`macro`) 실패 건이 1건이라도 존재하면 Fail-Closed 차단한다(M1). */
export function assertCoreCollectionRunsSucceeded(
  failedRuns: readonly FailedCoreCollectionRunEntry[],
): void {
  const blocking = failedRuns.filter((r) =>
    CORE_REQUIRED_COLLECTION_SOURCES.has(r.sourceName as WarehouseCollectionSource),
  );
  if (blocking.length === 0) return;
  const sample = blocking
    .slice(0, 5)
    .map((r) => `${r.sourceName}${r.code ? `(${r.code})` : ''}:${r.reason ?? 'failed'}`)
    .join(', ');
  throw new DailyAiAlphaScoresError(
    'WAREHOUSE_COLLECTION_FAILED',
    `핵심 웨어하우스 수집(bars/flows/macro) 실패 ${blocking.length}건이 감지되어 스코어 교체를 차단합니다: ${sample}`,
  );
}

function isoDateToQuarter(isoDate: string): string {
  const year = isoDate.slice(0, 4);
  const month = Number(isoDate.slice(5, 7));
  const q = Math.floor((month - 1) / 3) + 1;
  return `${year}Q${q}`;
}

/** 직전 영업일(`date < asOfDate` 중 최신 일자)의 대상 트랙 적재 종목 수를 읽기 전용으로 조회한다(M1). */
export function queryPreviousTradingDayTrackRowCount(params: {
  readonly dbPath: string;
  readonly asOfDate: string;
  readonly track: AiAlphaTrack;
}): number | null {
  const safeDbPath = resolveAlphaWarehouseDbPath(params.dbPath);
  if (!existsSync(safeDbPath)) {
    return null;
  }
  const db = new DatabaseSync(safeDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const prevRow = db
      .prepare(`SELECT MAX(date) AS prev_date FROM pit_daily_bars_dual WHERE date < ?`)
      .get(params.asOfDate) as { prev_date?: unknown } | undefined;
    const prevDate = typeof prevRow?.prev_date === 'string' ? prevRow.prev_date : null;
    if (!prevDate) return null;

    const prevQuarter = isoDateToQuarter(prevDate);
    const cntRow = db
      .prepare(
        `SELECT COUNT(DISTINCT b.code) AS cnt
         FROM pit_daily_bars_dual b
         INNER JOIN pit_universe_membership m
           ON m.code = b.code
          AND m.track = ?
          AND m.as_of_quarter = ?
         WHERE b.date = ?`,
      )
      .get(params.track, prevQuarter, prevDate) as { cnt?: unknown } | undefined;
    const cnt = typeof cntRow?.cnt === 'number' ? cntRow.cnt : Number(cntRow?.cnt ?? 0);
    return Number.isFinite(cnt) && cnt > 0 ? cnt : null;
  } finally {
    db.close();
  }
}

/**
 * 추출된 당일 피처 행 수(`rowCount`)가 직전 영업일 행 수 및 목표 유니버스(`targetTrackSCount`) 대비
 * 하한(`minCoverageRatio`, 기본 90%)을 충족하는지 검증한다(M1).
 */
export function assertSufficientFeatureCoverage(params: {
  readonly rowCount: number;
  readonly prevTradingDayRowCount: number | null;
  readonly targetTrackSCount: number;
  readonly minCoverageRatio: number;
}): { readonly minRequired: number; readonly prevTradingDayRowCount: number | null } {
  const minByTarget = Math.ceil(params.targetTrackSCount * params.minCoverageRatio);
  const minByPrev =
    params.prevTradingDayRowCount !== null && params.prevTradingDayRowCount > 0
      ? Math.ceil(params.prevTradingDayRowCount * params.minCoverageRatio)
      : 0;
  const minRequired = Math.max(minByTarget, minByPrev);

  if (params.rowCount < minRequired) {
    throw new DailyAiAlphaScoresError(
      'INSUFFICIENT_COVERAGE',
      `당일 피처 커버리지 부족: rowCount=${params.rowCount} < 최소요구=${minRequired} ` +
        `(target=${params.targetTrackSCount}, prevDay=${String(params.prevTradingDayRowCount ?? 'none')}, ratio=${params.minCoverageRatio}).`,
    );
  }
  return { minRequired, prevTradingDayRowCount: params.prevTradingDayRowCount };
}

/**
 * `alpha-warehouse.sqlite` 증분 갱신 전 온라인 스냅샷을 생성하고 무결성을 확인한 뒤 오래된 스냅샷을 회전 정리한다(m6).
 */
export async function createWarehousePreUpdateSnapshot(params: {
  readonly dbPath: string;
  readonly snapshotDir: string;
  readonly asOfDate: string;
  readonly maxSnapshots?: number;
}): Promise<string | null> {
  const safeDbPath = resolveAlphaWarehouseDbPath(params.dbPath);
  if (!existsSync(safeDbPath)) {
    return null;
  }

  const safeSnapDir = path.resolve(params.snapshotDir);
  mkdirSync(safeSnapDir, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(safeSnapDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new DailyAiAlphaScoresError(
      'UNSAFE_SNAPSHOT_DIR',
      `스냅샷 디렉터리가 심볼릭 링크이거나 일반 디렉터리가 아닙니다('${safeSnapDir}').`,
    );
  }
  // 기존 디렉터리가 완화된 권한(예: 0755)으로 존재하더라도 0700으로 강제 교정(m6)
  chmodSync(safeSnapDir, 0o700);

  const suffix = randomBytes(4).toString('hex');
  const finalName = `alpha-warehouse.pre-${params.asOfDate}-${suffix}.sqlite`;
  const tmpPath = path.join(safeSnapDir, `.${finalName}.tmp`);
  const finalPath = path.join(safeSnapDir, finalName);

  const sourceDb = new DatabaseSync(safeDbPath, { readOnly: true });
  try {
    sourceDb.exec('PRAGMA busy_timeout = 5000;');
    await backup(sourceDb, tmpPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 임시 파일 미존재 시 무시
    }
    throw err;
  } finally {
    sourceDb.close();
  }

  try {
    chmodSync(tmpPath, 0o600);
    fsyncFilePath(tmpPath);
    const check = verifySqliteIntegrityReadOnly(tmpPath);
    if (!check.ok) {
      throw new DailyAiAlphaScoresError(
        'PRE_UPDATE_SNAPSHOT_CORRUPT',
        `사전 스냅샷 무결성 검증 실패: ${check.detail}`,
      );
    }
    renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 정리 오류 무시
    }
    throw err;
  }

  // 오래된 스냅샷 회전 정리 (최신 N개 유지)
  const keepCount = Math.max(1, params.maxSnapshots ?? MAX_WAREHOUSE_PRE_UPDATE_SNAPSHOTS);
  const entries = readdirSync(safeSnapDir)
    .filter((name) => /^alpha-warehouse\.pre-\d{4}-\d{2}-\d{2}-[0-9a-f]{8}\.sqlite$/.test(name))
    .map((name) => {
      const full = path.join(safeSnapDir, name);
      const st = lstatSync(full, { throwIfNoEntry: false });
      return { name, full, mtimeMs: st?.mtimeMs ?? 0 };
    })
    .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));

  for (const stale of entries.slice(keepCount)) {
    try {
      unlinkSync(stale.full);
    } catch {
      // 정리 실패 무시
    }
  }

  return finalPath;
}

/** 갱신 후 웨어하우스 무결성 훼손 시 검증된 사전 스냅샷으로 `fsync` 원자적 복원한다(m6). */
export function restoreWarehouseFromSnapshot(snapshotPath: string, targetDbPath: string): void {
  const safeTarget = resolveAlphaWarehouseDbPath(targetDbPath);
  const check = verifySqliteIntegrityReadOnly(snapshotPath);
  if (!check.ok) {
    throw new DailyAiAlphaScoresError(
      'RESTORE_SNAPSHOT_INVALID',
      `복원용 스냅샷 무결성 검증에 실패했습니다: ${check.detail}`,
    );
  }
  const restoreTmp = `${safeTarget}.restore-${randomBytes(4).toString('hex')}.tmp`;
  try {
    copyFileSync(snapshotPath, restoreTmp);
    chmodSync(restoreTmp, 0o600);
    fsyncFilePath(restoreTmp);
    for (const sidecar of ['-wal', '-shm', '-journal'] as const) {
      rmSync(`${safeTarget}${sidecar}`, { force: true });
    }
    renameSync(restoreTmp, safeTarget);
  } catch (err) {
    try {
      unlinkSync(restoreTmp);
    } catch {
      // 임시 파일 정리 오류 무시
    }
    throw err;
  }
}

/**
 * 사전 스냅샷 생성 → 웨어하우스 수집 실행 → 무결성 검증·자동 복원(원 오류 `cause` 보존)을
 * 단일 트랜잭션 경계로 수행한다(m6).
 */
export async function executeWarehouseUpdateWithSnapshotGuard<T>(params: {
  readonly dbPath: string;
  readonly snapshotDir: string;
  readonly asOfDate: string;
  readonly runUpdate: () => Promise<T>;
  readonly createSnapshotFn?: typeof createWarehousePreUpdateSnapshot;
  readonly verifyIntegrityFn?: typeof verifySqliteIntegrityReadOnly;
  readonly restoreSnapshotFn?: typeof restoreWarehouseFromSnapshot;
}): Promise<{ readonly result: T; readonly preUpdateSnapshotPath: string | null }> {
  const createSnapshot = params.createSnapshotFn ?? createWarehousePreUpdateSnapshot;
  const verifyIntegrity = params.verifyIntegrityFn ?? verifySqliteIntegrityReadOnly;
  const restoreSnapshot = params.restoreSnapshotFn ?? restoreWarehouseFromSnapshot;

  const preUpdateSnapshotPath = await createSnapshot({
    dbPath: params.dbPath,
    snapshotDir: params.snapshotDir,
    asOfDate: params.asOfDate,
  });

  let result: T;
  try {
    result = await params.runUpdate();
  } catch (updateErr) {
    if (existsSync(params.dbPath)) {
      const checkAfterErr = verifyIntegrity(params.dbPath);
      if (!checkAfterErr.ok) {
        if (preUpdateSnapshotPath !== null) {
          try {
            restoreSnapshot(preUpdateSnapshotPath, params.dbPath);
          } catch (restoreErr) {
            throw new DailyAiAlphaScoresError(
              'WAREHOUSE_RESTORE_FAILED',
              `웨어하우스 갱신 실패 후 사전 스냅샷 복원에도 실패했습니다(${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}).`,
              { cause: updateErr },
            );
          }
        } else {
          throw new DailyAiAlphaScoresError(
            'WAREHOUSE_CORRUPT_NO_SNAPSHOT',
            `웨어하우스 갱신 실패 후 DB 무결성이 훼손되었으나 사전 스냅샷이 없어 복원할 수 없습니다(${checkAfterErr.detail}).`,
            { cause: updateErr },
          );
        }
      }
    }
    throw updateErr;
  }

  const postCheck = verifyIntegrity(params.dbPath);
  if (!postCheck.ok) {
    if (preUpdateSnapshotPath !== null) {
      try {
        restoreSnapshot(preUpdateSnapshotPath, params.dbPath);
      } catch (restoreErr) {
        throw new DailyAiAlphaScoresError(
          'WAREHOUSE_RESTORE_FAILED',
          `웨어하우스 무결성 검증 실패(${postCheck.detail}) 후 사전 스냅샷 복원에도 실패했습니다(${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}).`,
          { cause: restoreErr },
        );
      }
      throw new DailyAiAlphaScoresError(
        'WAREHOUSE_INTEGRITY_FAILED',
        `웨어하우스 갱신 후 무결성 검증 실패(${postCheck.detail}); 사전 스냅샷 복원 수행 완료.`,
      );
    }
    throw new DailyAiAlphaScoresError(
      'WAREHOUSE_CORRUPT_NO_SNAPSHOT',
      `웨어하우스 갱신 후 무결성 검증 실패(${postCheck.detail}); 사전 스냅샷이 없어 복원할 수 없습니다.`,
    );
  }

  return { result, preUpdateSnapshotPath };
}

/** `systemd --user` 등 축소 PATH 환경에서도 `~/.local/bin/uv`를 안전하게 탐색한다. */
export function resolveUvExecutable(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = env.GON_UV_BIN?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const localUv = path.join(homeDir, '.local', 'bin', 'uv');
  if (existsSync(localUv)) {
    return localUv;
  }
  return 'uv';
}

/** `alpha-factory` 읽기 전용 `features` CLI로 지정 거래일 6축 PIT 피처를 추출한다. */
export async function extractDailyFeaturesViaAlphaFactory(params: {
  readonly asOfDate: string;
  readonly warehouseDbPath: string;
  readonly track: AiAlphaTrack;
  readonly env: NodeJS.ProcessEnv;
}): Promise<DailyAiAlphaFeaturePayload> {
  const safeDbPath = resolveAlphaWarehouseDbPath(params.warehouseDbPath);
  const venvPython = path.join(ALPHA_FACTORY_PROJECT_DIR, '.venv', 'bin', 'python');
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gon-ai-alpha-feat-'));
  chmodSync(tmpDir, 0o700);
  const outJsonPath = path.join(tmpDir, 'daily-features.json');

  const cliArgs = [
    '-m',
    'alpha_factory.cli',
    'features',
    '--track',
    params.track,
    '--as-of-date',
    params.asOfDate,
    '--db-path',
    safeDbPath,
    '--normalize',
    'rank',
    '--out',
    outJsonPath,
  ];

  const childEnv: NodeJS.ProcessEnv = {
    ...params.env,
    GON_ALPHA_WAREHOUSE_DB_PATH: safeDbPath,
    PYTHONUNBUFFERED: '1',
  };

  let rawJson: string;
  try {
    try {
      if (existsSync(venvPython)) {
        execFileSync(venvPython, cliArgs, {
          cwd: ALPHA_FACTORY_PROJECT_DIR,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 16 * 1024 * 1024,
          timeout: 180_000,
        });
      } else {
        const uvBin = resolveUvExecutable(params.env);
        execFileSync(
          uvBin,
          ['run', '--project', ALPHA_FACTORY_PROJECT_DIR, 'python', ...cliArgs],
          {
            cwd: REPO_ROOT,
            env: childEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer: 16 * 1024 * 1024,
            timeout: 180_000,
          },
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new DailyAiAlphaScoresError(
        'FEATURE_EXTRACTION_FAILED',
        `alpha-factory 피처 추출 실행에 실패했습니다: ${detail}`,
        { cause: err },
      );
    }
    rawJson = readFileSync(outJsonPath, 'utf8');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_INVALID_JSON',
      'alpha-factory 피처 추출 출력이 유효한 JSON이 아닙니다.',
      { cause: err },
    );
  }

  return validateDailyFeaturePayload(parsed, params.asOfDate, params.track);
}

/**
 * 피처 추출 페이로드의 스키마·계약(`featureSpecVersion`·`normalize === 'rank'`·`featureNames`·행 키·결측 비율)을
 * 엄격 Fail-Closed로 검증한다(M2 · N4).
 */
export function validateDailyFeaturePayload(
  raw: unknown,
  expectedAsOfDate: string,
  expectedTrack: AiAlphaTrack,
  contract?: FeaturePayloadContractRequirements,
): DailyAiAlphaFeaturePayload {
  if (!isPlainRecord(raw)) {
    throw new DailyAiAlphaScoresError('FEATURE_PAYLOAD_INVALID', '피처 페이로드는 객체여야 합니다.');
  }
  if (raw.schemaVersion !== DAILY_FEATURES_SCHEMA_VERSION) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_SCHEMA_MISMATCH',
      `피처 페이로드 schemaVersion 불일치(기대=${DAILY_FEATURES_SCHEMA_VERSION}, 실제=${String(raw.schemaVersion)}).`,
    );
  }
  const asOfDate = assertIsoDate(raw.asOfDate, 'featurePayload.asOfDate');
  if (asOfDate !== expectedAsOfDate) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_DATE_MISMATCH',
      `피처 페이로드 날짜(${asOfDate})가 대상 거래일(${expectedAsOfDate})과 불일치합니다.`,
    );
  }
  if (raw.track !== expectedTrack) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_TRACK_MISMATCH',
      `피처 페이로드 트랙(${String(raw.track)})이 대상 트랙(${expectedTrack})과 불일치합니다.`,
    );
  }
  if (raw.normalize !== 'rank') {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_NORMALIZE_MISMATCH',
      `피처 페이로드 normalize는 반드시 'rank'여야 합니다(실제=${String(raw.normalize)}).`,
    );
  }
  if (
    typeof raw.featureSpecVersion !== 'string' ||
    raw.featureSpecVersion.trim().length === 0 ||
    raw.featureSpecVersion.trim() !== raw.featureSpecVersion
  ) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_SPEC_MISMATCH',
      `피처 페이로드 featureSpecVersion이 누락되었거나 유효하지 않습니다(실제=${String(raw.featureSpecVersion)}).`,
    );
  }
  const featureSpecVersion = raw.featureSpecVersion;
  if (
    contract?.expectedFeatureSpecVersion !== undefined &&
    featureSpecVersion !== contract.expectedFeatureSpecVersion
  ) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_SPEC_MISMATCH',
      `featureSpecVersion 불일치(아티팩트=${contract.expectedFeatureSpecVersion}, 피처=${featureSpecVersion}).`,
    );
  }

  if (!Array.isArray(raw.featureNames) || raw.featureNames.length === 0) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_NAMES_INVALID',
      '피처 페이로드 featureNames는 비어 있지 않은 문자열 배열이어야 합니다.',
    );
  }
  const featureNames: string[] = [];
  const featureNameSet = new Set<string>();
  for (let i = 0; i < raw.featureNames.length; i += 1) {
    const item = raw.featureNames[i];
    if (typeof item !== 'string' || item.trim().length === 0 || item.trim() !== item) {
      throw new DailyAiAlphaScoresError(
        'FEATURE_NAMES_INVALID',
        `featureNames[${i}]가 유효한 비공백 문자열이 아닙니다(실제=${String(item)}).`,
      );
    }
    if (featureNameSet.has(item)) {
      throw new DailyAiAlphaScoresError(
        'FEATURE_NAMES_INVALID',
        `featureNames에 중복 피처명('${item}')이 존재합니다.`,
      );
    }
    featureNameSet.add(item);
    featureNames.push(item);
  }

  const requiredFeatureNames = contract?.requiredFeatureNames;
  if (requiredFeatureNames !== undefined) {
    const missingInHeader = requiredFeatureNames.filter((name) => !featureNameSet.has(name));
    if (missingInHeader.length > 0) {
      throw new DailyAiAlphaScoresError(
        'FEATURE_NAMES_MISSING',
        `아티팩트 필수 피처 ${missingInHeader.length}종이 payload.featureNames에 누락되었습니다: ${missingInHeader.slice(0, 5).join(', ')}`,
      );
    }
  }

  if (!Array.isArray(raw.rows) || raw.rows.length === 0) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_EMPTY',
      `대상 거래일(${expectedAsOfDate})의 추출된 피처 행이 0건입니다.`,
    );
  }

  const keysToVerify = requiredFeatureNames ?? featureNames;
  let tradableRowCount = 0;
  let allNullTradableRowCount = 0;
  let totalCheckedCells = 0;
  let totalNullCells = 0;

  const rows: DailyAiAlphaFeatureRow[] = raw.rows.map((item, idx) => {
    if (!isPlainRecord(item)) {
      throw new DailyAiAlphaScoresError('FEATURE_ROW_INVALID', `rows[${idx}]가 객체가 아닙니다.`);
    }
    const code = typeof item.code === 'string' ? item.code.trim() : '';
    if (code.length === 0 || code !== item.code) {
      throw new DailyAiAlphaScoresError('FEATURE_ROW_INVALID', `rows[${idx}].code가 유효하지 않습니다.`);
    }
    if (typeof item.halted !== 'boolean') {
      throw new DailyAiAlphaScoresError(
        'FEATURE_ROW_INVALID',
        `rows[${idx}].halted는 boolean이어야 합니다(실제=${typeof item.halted}).`,
      );
    }
    const advRaw = item.adv60MedianWon;
    let adv60MedianWon: number | null;
    if (advRaw === null || advRaw === undefined) {
      adv60MedianWon = null;
    } else if (typeof advRaw === 'number' && Number.isFinite(advRaw) && advRaw >= 0) {
      adv60MedianWon = advRaw;
    } else {
      throw new DailyAiAlphaScoresError(
        'FEATURE_ROW_INVALID',
        `rows[${idx}].adv60MedianWon이 유효한 비음수 유한수 또는 null이 아닙니다.`,
      );
    }

    if (!isPlainRecord(item.features)) {
      throw new DailyAiAlphaScoresError(
        'FEATURE_ROW_INVALID',
        `rows[${idx}].features는 일반 객체(plain record)여야 합니다(배열·null 금지).`,
      );
    }

    const cleanFeatures: Record<string, number | null> = Object.create(null) as Record<
      string,
      number | null
    >;
    let rowNullCount = 0;
    for (const featName of keysToVerify) {
      if (!Object.hasOwn(item.features, featName)) {
        throw new DailyAiAlphaScoresError(
          'FEATURE_ROW_SCHEMA_MISMATCH',
          `rows[${idx}](${code}).features에 필수 피처 키('${featName}')가 누락되었습니다.`,
        );
      }
      const val = item.features[featName];
      if (val === null) {
        cleanFeatures[featName] = null;
        rowNullCount += 1;
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        cleanFeatures[featName] = val;
      } else {
        throw new DailyAiAlphaScoresError(
          'FEATURE_ROW_SCHEMA_MISMATCH',
          `rows[${idx}](${code}).features.${featName} 값이 유한수 또는 null이 아닙니다.`,
        );
      }
    }
    // 필수 검증 외 추가 피처 키도 유한수/null로 정규 보존
    for (const key of Object.keys(item.features)) {
      if (Object.hasOwn(cleanFeatures, key)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const val = item.features[key];
      if (val === null || (typeof val === 'number' && Number.isFinite(val))) {
        cleanFeatures[key] = val;
      }
    }

    // 거래정지(halted=true) 종목은 pipeline.py tradable_cs_rank 규약상 횡단면 정규화 피처가 의도적으로 null이므로
    // 결측률 품질 게이트는 거래 가능(halted=false) 종목 기준으로 판정한다.
    if (!item.halted) {
      tradableRowCount += 1;
      totalCheckedCells += keysToVerify.length;
      totalNullCells += rowNullCount;
      if (keysToVerify.length > 0 && rowNullCount === keysToVerify.length) {
        allNullTradableRowCount += 1;
      }
    }

    return {
      code,
      halted: item.halted,
      adv60MedianWon,
      features: cleanFeatures,
    };
  });

  if (tradableRowCount === 0) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_EXCESSIVE_MISSINGNESS',
      `거래 가능(halted=false) 종목이 0건입니다(전체 행=${rows.length}).`,
    );
  }

  const maxAllNullRowRatio = contract?.maxAllNullRowRatio ?? DEFAULT_MAX_ALL_NULL_ROW_RATIO;
  const maxOverallMissingRatio =
    contract?.maxOverallMissingRatio ?? DEFAULT_MAX_OVERALL_FEATURE_MISSING_RATIO;
  const allNullRowRatio = allNullTradableRowCount / tradableRowCount;
  const overallMissingRatio = totalCheckedCells > 0 ? totalNullCells / totalCheckedCells : 1;

  // 전 피처 결측 행 비율은 항상 검사하고, 전체 결측 비율 상한은 아티팩트 필수 피처 집합(requiredFeatureNames) 또는 명시적 상한 지정 시 적용한다.
  // (원시 6축 출력에는 --drop-all-null-features로 제외된 미수집 축 컬럼이 포함될 수 있으므로 아티팩트 피처 계약 기준으로 판정한다.)
  if (allNullTradableRowCount > 0 && allNullRowRatio > maxAllNullRowRatio) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_EXCESSIVE_MISSINGNESS',
      `전 피처 결측 행 비율 초과: ${allNullTradableRowCount}/${tradableRowCount} (${(allNullRowRatio * 100).toFixed(1)}% > ${(maxAllNullRowRatio * 100).toFixed(1)}%).`,
    );
  }
  if (
    (requiredFeatureNames !== undefined || contract?.maxOverallMissingRatio !== undefined) &&
    overallMissingRatio > maxOverallMissingRatio
  ) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_EXCESSIVE_MISSINGNESS',
      `전체 피처 결측 비율 초과: ${(overallMissingRatio * 100).toFixed(1)}% > ${(maxOverallMissingRatio * 100).toFixed(1)}%.`,
    );
  }

  return {
    schemaVersion: DAILY_FEATURES_SCHEMA_VERSION,
    asOfDate,
    track: expectedTrack,
    normalize: 'rank',
    featureSpecVersion,
    featureNames,
    rowCount: rows.length,
    rows,
  };
}

/** 로컬 `http://127.0.0.1:4304/api/master`에서 종목명 맵을 읽기 전용(best-effort)으로 조회한다. */
export async function fetchMasterNamesReadOnly(params: {
  readonly apiOrigin: string;
  readonly transport: typeof fetch;
}): Promise<ReadonlyMap<string, string>> {
  const names = new Map<string, string>();
  const origin = assertLoopbackApiOrigin(params.apiOrigin);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const resp = await params.transport(`${origin}/api/master`, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!resp.ok) return names;
    const body = (await resp.json()) as unknown;
    const list = Array.isArray(body)
      ? body
      : isPlainRecord(body) && Array.isArray(body.items)
        ? body.items
        : isPlainRecord(body) && Array.isArray(body.instruments)
          ? body.instruments
          : [];
    for (const item of list) {
      if (!isPlainRecord(item)) continue;
      const code = typeof item.code === 'string' ? item.code.trim() : '';
      const name = typeof item.name === 'string' ? item.name.trim() : '';
      if (code.length > 0 && name.length > 0) {
        names.set(code, name);
      }
    }
  } catch {
    // 종목명 조회는 표시 보강용(best-effort)이므로 실패해도 스코어링을 중단하지 않는다.
  } finally {
    clearTimeout(timer);
  }
  return names;
}

function extractGate1Passed(artifact: AiAlphaModelArtifactV1): boolean {
  const summary = artifact.oosAuditSummary;
  if (summary.gate1Passed === true) return true;
  const kc = summary.killCriteria;
  if (isPlainRecord(kc) && kc.overallGate1 === 'PASS') return true;
  return false;
}

/**
 * 추론된 레짐 확률 벡터를 Fail-Closed 검증 후 정규화한다(m3).
 * - 비유한·범위 밖(`[0, 1]` 이탈)·길이 불일치·합계 0 또는 1.0 이탈 시 침묵 폴백 없이 즉시 예외를 던진다.
 */
export function normalizeRegimeProbsStrict(
  raw: readonly number[] | null | undefined,
  nComponents: number,
): number[] {
  const k = Math.max(1, nComponents);
  if (!raw || raw.length !== k) {
    throw new DailyAiAlphaScoresError(
      'INVALID_REGIME_PROBS',
      `레짐 확률 길이가 기대 상태 수(${k})와 불일치합니다(실제=${String(raw?.length ?? 'null')}).`,
    );
  }
  let sum = 0;
  for (let i = 0; i < k; i += 1) {
    const v = raw[i]!;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new DailyAiAlphaScoresError(
        'INVALID_REGIME_PROBS',
        `regimeProbs[${i}]가 유효한 [0, 1] 확률이 아닙니다(실제=${String(v)}).`,
      );
    }
    sum += v;
  }
  if (!Number.isFinite(sum) || sum <= EPS || Math.abs(sum - 1) > REGIME_PROB_SUM_TOLERANCE) {
    throw new DailyAiAlphaScoresError(
      'INVALID_REGIME_PROBS',
      `regimeProbs 합계(${sum})가 1.0(±${REGIME_PROB_SUM_TOLERANCE})을 벗어났습니다.`,
    );
  }
  return raw.map((v) => Math.max(0, Math.min(1, v / sum)));
}

function resolveRegimeLabels(count: number): readonly string[] {
  if (count === DEFAULT_AI_ALPHA_REGIME_LABELS.length) {
    return [...DEFAULT_AI_ALPHA_REGIME_LABELS];
  }
  return Array.from({ length: count }, (_, idx) => `레짐 ${idx + 1}`);
}

/**
 * 5축 검증 아티팩트와 당일 PIT 피처로부터 `ai-alpha-latest-scores/1` 정본 스냅샷을 추론·조립·검증한다.
 *
 * - 단일일 독립 스코어 산출 특성상 포트폴리오 실현 수익률/낙폭 궤적이 부재하므로,
 *   동적 노출도(`computeAiAlphaDynamicExposure`)에는 중립 변동성(`realizedAnnualVol = targetAnnualVol`)과
 *   `currentDrawdown = 0.0`을 입력한다(`EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE`). 실제 멀티데이 변동성·낙폭
 *   스로틀링은 하류 백테스트/전진검증 시뮬레이터에서 적용한다(m3).
 */
export function buildDailyLatestScoresSnapshot(params: {
  readonly artifact: AiAlphaModelArtifactV1;
  readonly asOfDate: string;
  readonly generatedAt: string;
  readonly featurePayload: DailyAiAlphaFeaturePayload;
  readonly namesByCode?: ReadonlyMap<string, string>;
}): {
  readonly snapshot: AiAlphaLatestScoresSnapshotV1;
  readonly exposure: number;
  readonly exposureAssumptions: typeof EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE;
  readonly targetHoldingsCount: number;
} {
  const { artifact, asOfDate, generatedAt, featurePayload, namesByCode } = params;
  if (artifact.oosAuditSummary.holdoutSealed === false) {
    throw new DailyAiAlphaScoresError(
      'ARTIFACT_HOLDOUT_UNSEALED',
      'Holdout이 봉인 해제된 아티팩트로 latest-scores.json을 생성할 수 없습니다.',
    );
  }

  const validatedFeatures = validateDailyFeaturePayload(featurePayload, asOfDate, artifact.track, {
    expectedFeatureSpecVersion: artifact.featureSpecVersion,
    requiredFeatureNames: artifact.featureNames,
  });
  const featureRows: AiAlphaFeatureRow[] = validatedFeatures.rows.map((r) => r.features);
  // 순수 Node 24 결정론적 추론 (asOfDate <= trainedThroughDate 시 LookAheadViolationError 즉시 발생)
  const outputs = inferBatch(artifact, asOfDate, featureRows);

  const policy = artifact.portfolioPolicy;
  const maxWeightCap = Math.min(policy.maxWeight, TRACK_HARD_MAX_WEIGHT[artifact.track]);
  const minAdv60Won =
    typeof policy.minEntry60dMedianAdvWon === 'number' &&
    Number.isFinite(policy.minEntry60dMedianAdvWon) &&
    policy.minEntry60dMedianAdvWon > 0
      ? policy.minEntry60dMedianAdvWon
      : 0;

  interface ScoredCandidate {
    readonly code: string;
    readonly halted: boolean;
    readonly adv60MedianWon: number | null;
    readonly alphaScore: number;
    readonly metaWinProb: number;
    readonly regimeProbs: readonly number[];
  }

  const scored: ScoredCandidate[] = [];
  let sampleRegimeProbs: readonly number[] | null = null;

  for (let i = 0; i < validatedFeatures.rows.length; i += 1) {
    const row = validatedFeatures.rows[i]!;
    const out = outputs[i]!;
    if (!Number.isFinite(out.alphaScore)) continue;
    const metaWinProb = Number.isFinite(out.metaWinProb)
      ? Math.max(0, Math.min(1, out.metaWinProb))
      : 0.5;
    scored.push({
      code: row.code,
      halted: row.halted,
      adv60MedianWon: row.adv60MedianWon,
      alphaScore: out.alphaScore,
      metaWinProb,
      regimeProbs: out.regimeProbs,
    });
    if (!row.halted && sampleRegimeProbs === null && out.regimeProbs.length > 0) {
      sampleRegimeProbs = out.regimeProbs;
    }
  }

  if (scored.length === 0) {
    throw new DailyAiAlphaScoresError(
      'NO_FINITE_SCORES',
      `거래일(${asOfDate})에 유효한(유한) 추론 스코어가 0건입니다.`,
    );
  }

  // m3: 비유한·범위 밖 레짐 확률에 대한 침묵 [1/3,1/3,1/3] 폴백 금지 (Fail-Closed)
  const regimeProbs = normalizeRegimeProbsStrict(
    sampleRegimeProbs ?? scored[0]!.regimeProbs,
    artifact.metaLabeler.regimeModel.nComponents,
  );
  const regimeLabels = resolveRegimeLabels(regimeProbs.length);

  // m1: 거래 가능(halted=false) 및 유동성 하한(minEntry60dMedianAdvWon) 통과 종목만 목표 비중 배분.
  // Python meta_sizer.py와 동일하게 minAdv60Won > 0에서 adv60MedianWon === null은 하한 미달로 진입 차단한다.
  const eligibleForWeights = scored.filter((item) => {
    if (item.halted) return false;
    if (minAdv60Won > 0 && (item.adv60MedianWon === null || item.adv60MedianWon < minAdv60Won)) {
      return false;
    }
    return true;
  });

  const topKForMeta = [...eligibleForWeights]
    .sort((a, b) =>
      b.alphaScore !== a.alphaScore ? b.alphaScore - a.alphaScore : a.code.localeCompare(b.code),
    )
    .slice(0, policy.topK);

  const meanMetaProb =
    topKForMeta.length > 0
      ? topKForMeta.reduce((acc, item) => acc + item.metaWinProb, 0) / topKForMeta.length
      : 0.55;

  // m3: 단일일 스코어링 중립 가정 (realizedAnnualVol = targetAnnualVol, currentDrawdown = 0.0)
  const exposure = computeAiAlphaDynamicExposure({
    regimeProbs,
    meanMetaProb,
    realizedAnnualVol: artifact.metaLabeler.targetAnnualVol,
    currentDrawdown: 0.0,
    regimeWeights: artifact.metaLabeler.regimeWeights,
    thresholdProb: artifact.metaLabeler.thresholdProb,
    targetAnnualVol: artifact.metaLabeler.targetAnnualVol,
    maxDdThrottle: artifact.metaLabeler.drawdownThrottleMaxDd,
    sizingMode: artifact.metaLabeler.sizingMode ?? 'legacy_kelly',
  });

  const targetWeights = allocateAiAlphaTopK(
    eligibleForWeights.map((item) => ({ code: item.code, score: item.alphaScore })),
    policy.topK,
    maxWeightCap,
    exposure,
  );

  // 전체 종목을 alphaScore 내림차순, 동률 시 종목코드 오름차순으로 정렬하여 1-based rank 부여
  const sortedScored = [...scored].sort((a, b) =>
    b.alphaScore !== a.alphaScore ? b.alphaScore - a.alphaScore : a.code.localeCompare(b.code),
  );

  const scoreRows: AiAlphaLatestScoreRowV1[] = sortedScored.map((item, idx) => {
    const rawW = Object.hasOwn(targetWeights, item.code) ? targetWeights[item.code]! : 0;
    return {
      rank: idx + 1,
      code: item.code,
      name: namesByCode?.get(item.code) ?? null,
      track: artifact.track,
      alphaScore: item.alphaScore,
      metaWinProb: item.metaWinProb,
      targetWeight: Number.isFinite(rawW) ? Math.max(0, Math.min(1, rawW)) : 0,
    };
  });

  const gate1Passed = extractGate1Passed(artifact);
  const trackStatus = gate1Passed ? 'candidate' : 'research_only';
  const portfolioId = FORWARD_AI_ALPHA_PORTFOLIO_IDS[artifact.track];

  const candidateSnapshot: AiAlphaLatestScoresSnapshotV1 = {
    schemaVersion: AI_ALPHA_LATEST_SCORES_SCHEMA,
    asOfDate,
    generatedAt,
    track: artifact.track,
    artifactId: artifact.artifactId,
    datasetDigest: artifact.datasetDigest,
    holdoutSealed: true,
    shadowOnly: true,
    regimeProbs,
    regimeLabels,
    scores: scoreRows,
    tracks: {
      [artifact.track]: {
        trackId: artifact.track,
        portfolioId,
        artifactId: artifact.artifactId,
        datasetDigest: artifact.datasetDigest,
        horizonDays: artifact.horizonDays,
        gate1Passed,
        status: trackStatus,
        shadowOnly: true,
        regimeProbs,
        regimeLabels,
        targetWeights,
        scores: scoreRows,
      },
    },
  };

  // 교체 전 정본 스키마·비중 합계·shadowOnly·유한성 Fail-Closed 사전 검증
  const validated = validateAiAlphaLatestScoresSnapshot(candidateSnapshot);
  if (validated.holdoutSealed !== true || validated.shadowOnly !== true) {
    throw new DailyAiAlphaScoresError(
      'SNAPSHOT_INVARIANT_VIOLATION',
      'latest-scores 스냅샷은 반드시 shadowOnly=true 및 holdoutSealed=true여야 합니다.',
    );
  }

  return {
    snapshot: validated,
    exposure,
    exposureAssumptions: EXPOSURE_NEUTRAL_ASSUMPTIONS_NOTE,
    targetHoldingsCount: Object.keys(targetWeights).length,
  };
}

/**
 * 로컬 루프백 `GET /api/research/ai-alpha/latest-scores` 응답을 자기 검증한다.
 */
export async function verifyLatestScoresHttpEndpoint(params: {
  readonly apiOrigin: string;
  readonly expectedAsOfDate: string;
  readonly expectedArtifactId?: string;
  readonly transport?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<HttpSelfVerifyResult> {
  const origin = assertLoopbackApiOrigin(params.apiOrigin);
  const transport = params.transport ?? fetch;
  const timeoutMs = params.timeoutMs ?? 10_000;
  const url = `${origin}/api/research/ai-alpha/latest-scores`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await transport(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (resp.status !== 200) {
      return {
        ok: false,
        status: resp.status,
        available: false,
        asOfDate: null,
        artifactId: null,
        shadowOnly: null,
        holdoutSealed: null,
        reason: `HTTP ${resp.status} 응답(기대 200)`,
      };
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      return {
        ok: false,
        status: resp.status,
        available: false,
        asOfDate: null,
        artifactId: null,
        shadowOnly: null,
        holdoutSealed: null,
        reason: '응답 본문이 유효한 JSON이 아닙니다.',
      };
    }

    if (!isPlainRecord(body) || body.schemaVersion !== AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA) {
      return {
        ok: false,
        status: resp.status,
        available: false,
        asOfDate: null,
        artifactId: null,
        shadowOnly: null,
        holdoutSealed: null,
        reason: `응답 schemaVersion이 '${AI_ALPHA_LATEST_SCORES_VIEW_SCHEMA}'과 불일치합니다.`,
      };
    }

    const available = body.available === true;
    if (!available || !isPlainRecord(body.snapshot)) {
      const serverReason = typeof body.reason === 'string' ? body.reason : 'available=false';
      return {
        ok: false,
        status: resp.status,
        available: false,
        asOfDate: null,
        artifactId: null,
        shadowOnly: null,
        holdoutSealed: null,
        reason: `HTTP 자기 검증 실패(available=false): ${serverReason}`,
      };
    }

    const snap = body.snapshot;
    const snapSchema = typeof snap.schemaVersion === 'string' ? snap.schemaVersion : null;
    const snapDate = typeof snap.asOfDate === 'string' ? snap.asOfDate : null;
    const snapArtifactId = typeof snap.artifactId === 'string' ? snap.artifactId : null;
    const shadowOnly = typeof snap.shadowOnly === 'boolean' ? snap.shadowOnly : null;
    const holdoutSealed = typeof snap.holdoutSealed === 'boolean' ? snap.holdoutSealed : null;

    if (snapSchema !== AI_ALPHA_LATEST_SCORES_SCHEMA) {
      return {
        ok: false,
        status: resp.status,
        available,
        asOfDate: snapDate,
        artifactId: snapArtifactId,
        shadowOnly,
        holdoutSealed,
        reason: `snapshot.schemaVersion 불일치(실제=${String(snapSchema)})`,
      };
    }
    if (snapDate !== params.expectedAsOfDate) {
      return {
        ok: false,
        status: resp.status,
        available,
        asOfDate: snapDate,
        artifactId: snapArtifactId,
        shadowOnly,
        holdoutSealed,
        reason: `snapshot.asOfDate 불일치(기대=${params.expectedAsOfDate}, 실제=${String(snapDate)})`,
      };
    }
    if (shadowOnly !== true) {
      return {
        ok: false,
        status: resp.status,
        available,
        asOfDate: snapDate,
        artifactId: snapArtifactId,
        shadowOnly,
        holdoutSealed,
        reason: `snapshot.shadowOnly가 true가 아닙니다(실제=${String(shadowOnly)})`,
      };
    }
    if (holdoutSealed !== true) {
      return {
        ok: false,
        status: resp.status,
        available,
        asOfDate: snapDate,
        artifactId: snapArtifactId,
        shadowOnly,
        holdoutSealed,
        reason: `snapshot.holdoutSealed가 true가 아닙니다(실제=${String(holdoutSealed)})`,
      };
    }
    if (params.expectedArtifactId && snapArtifactId !== params.expectedArtifactId) {
      return {
        ok: false,
        status: resp.status,
        available,
        asOfDate: snapDate,
        artifactId: snapArtifactId,
        shadowOnly,
        holdoutSealed,
        reason: `snapshot.artifactId 불일치(기대=${params.expectedArtifactId}, 실제=${String(snapArtifactId)})`,
      };
    }

    return {
      ok: true,
      status: resp.status,
      available: true,
      asOfDate: snapDate,
      artifactId: snapArtifactId,
      shadowOnly: true,
      holdoutSealed: true,
      reason: null,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 0,
      available: false,
      asOfDate: null,
      artifactId: null,
      shadowOnly: null,
      holdoutSealed: null,
      reason: `HTTP 자기 검증 연결 오류: ${detail}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 평일 장후 AI Alpha 스코어(`latest-scores.json`) 일일 증분 갱신 전체 파이프라인을 실행한다.
 */
export async function runDailyAiAlphaScoresUpdate(
  options: RunDailyAiAlphaScoresOptions,
): Promise<RunDailyAiAlphaScoresResult> {
  const { config } = options;
  const env = options.env ?? process.env;
  const nowFn = options.now ?? (() => new Date());
  const transport = options.transport ?? fetch;
  const rawLog = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const safeRedact = (msg: string): string => redactSensitive(msg, [], env);
  const log = (line: string): void => rawLog(safeRedact(line));
  const resolveHours = options.resolveConfirmedKrxHoursFn ?? resolveConfirmedKrxHours;

  const latestScoresPath = path.resolve(config.aiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME);
  const nowKstIso = formatSystemNowAsKstIso(nowFn());
  const todayKst = nowKstIso.slice(0, 10);
  const nowHms = nowKstIso.slice(11, 19).replaceAll(':', '');

  let lockHandle: PipelineExclusiveLockHandle | null = null;
  let rolledBackLatestScores = false;

  try {
    // -------------------------------------------------------------------------
    // Stage 0: 날짜 범위·세션 확정·비개장일 0-비용 가드 (어떠한 파일/DB 변이 전) (m4)
    // -------------------------------------------------------------------------
    if (config.asOfDate > todayKst) {
      throw new DailyAiAlphaScoresError(
        'FUTURE_DATE_NOT_ALLOWED',
        `미래 거래일(${config.asOfDate})은 실행할 수 없습니다(현재 KST=${todayKst}).`,
      );
    }

    if (config.asOfDate <= HOLDOUT_SEALED_END_DATE) {
      throw new DailyAiAlphaScoresError(
        'HOLDOUT_WINDOW_DATE_FORBIDDEN',
        `봉인 Holdout 구간 말일(${HOLDOUT_SEALED_END_DATE}) 이하 날짜(${config.asOfDate})는 실행할 수 없습니다.`,
      );
    }

    if (!isCalendarSnapshotFresh(config.asOfDate)) {
      throw new DailyAiAlphaScoresError(
        'CALENDAR_SNAPSHOT_EXPIRED',
        `KRX 거래일 달력 스냅샷이 ${config.asOfDate}를 검증하지 못했습니다(Fail-Closed).`,
      );
    }

    if (!isKrxTradingDay(config.asOfDate)) {
      const res: RunDailyAiAlphaScoresResult = {
        status: 'skipped',
        exitCode: 0,
        asOfDate: config.asOfDate,
        track: config.track,
        reason: 'NON_TRADING_DAY',
        latestScoresPath,
      };
      log(
        config.json
          ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
          : `[ai-alpha-scores] skip(NON_TRADING_DAY): ${config.asOfDate}는 KRX 비개장일(주말·공휴일)입니다.`,
      );
      return res;
    }

    // m4: 미확정 특별 개장일 등은 '15:30' 침묵 폴백 없이 즉시 Fail-Closed 거부
    const confirmedHours = resolveHours(config.asOfDate);
    if (confirmedHours === null) {
      throw new DailyAiAlphaScoresError(
        'UNCONFIRMED_KRX_SESSION',
        `거래일(${config.asOfDate})의 공식 KRX 정규장 세션 시각이 확정되지 않아 실행을 차단합니다.`,
      );
    }

    if (!config.force && config.asOfDate === todayKst) {
      const closeHm = confirmedHours.close;
      const settleMins = Number(closeHm.slice(0, 2)) * 60 + Number(closeHm.slice(3, 5)) + 10;
      const settleHms = `${String(Math.floor(settleMins / 60)).padStart(2, '0')}${String(settleMins % 60).padStart(2, '0')}00`;
      if (nowHms < settleHms) {
        const res: RunDailyAiAlphaScoresResult = {
          status: 'skipped',
          exitCode: 0,
          asOfDate: config.asOfDate,
          track: config.track,
          reason: 'BEFORE_MARKET_CLOSE_SETTLE',
          latestScoresPath,
        };
        log(
          config.json
            ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
            : `[ai-alpha-scores] skip(BEFORE_MARKET_CLOSE_SETTLE): 정규장 마감 정산 시각(${closeHm}+10m KST) 이전입니다.`,
        );
        return res;
      }
    }

    // m5: 수동 실행↔systemd 타이머 동시 실행 경합 방지를 위한 단일 인스턴스 배타 락 획득
    if (!config.dryRun) {
      lockHandle = acquirePipelineExclusiveLock(config.pipelineLockPath, {
        asOfDate: config.asOfDate,
        now: nowFn,
      });
    }

    if (!config.force) {
      const existing = checkExistingLatestScoresForDate(
        config.aiAlphaDir,
        config.asOfDate,
        config.track,
      );
      if (existing.upToDate) {
        const res: RunDailyAiAlphaScoresResult = {
          status: 'skipped',
          exitCode: 0,
          asOfDate: config.asOfDate,
          track: config.track,
          reason: 'ALREADY_COMPUTED',
          latestScoresPath,
          artifactId: existing.existingArtifactId ?? undefined,
        };
        log(
          config.json
            ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
            : `[ai-alpha-scores] skip(ALREADY_COMPUTED): ${config.asOfDate} 스코어가 이미 유효하게 산출되어 있습니다.`,
        );
        return res;
      }
    }

    // -------------------------------------------------------------------------
    // Stage 1: 아티팩트 무결성·Holdout 봉인·룩어헤드 사전 검증 (변이 전 Fail-Closed)
    // -------------------------------------------------------------------------
    const artifact = loadAndVerifyDailyArtifact(config.artifactPath, config.aiAlphaDir, config.track);
    if (config.asOfDate <= artifact.trainedThroughDate) {
      throw new DailyAiAlphaScoresError(
        'LOOK_AHEAD_VIOLATION',
        `인샘플 누수 차단: asOfDate(${config.asOfDate}) <= artifact.trainedThroughDate(${artifact.trainedThroughDate})`,
      );
    }

    if (config.dryRun) {
      const res: RunDailyAiAlphaScoresResult = {
        status: 'dry_run',
        exitCode: 0,
        asOfDate: config.asOfDate,
        track: config.track,
        reason: 'DRY_RUN_READY',
        latestScoresPath,
        artifactId: artifact.artifactId,
      };
      log(
        config.json
          ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
          : `[ai-alpha-scores] dry-run 통과: asOfDate=${config.asOfDate}, artifactId=${artifact.artifactId}, warehouse=${config.warehouseDbPath}`,
      );
      return res;
    }

    // -------------------------------------------------------------------------
    // Stage 2: 사전 스냅샷 + 안전한 alpha-warehouse.sqlite 증분 갱신 + 완전성·무결성 확인
    // -------------------------------------------------------------------------
    let preUpdateSnapshotPath: string | null = null;
    if (!config.skipWarehouseUpdate) {
      const verifyIntegrity = options.verifyWarehouseIntegrityFn ?? verifySqliteIntegrityReadOnly;
      const createSnapshot =
        options.createPreUpdateSnapshotFn ?? createWarehousePreUpdateSnapshot;
      const restoreSnapshot = options.restoreWarehouseSnapshotFn ?? restoreWarehouseFromSnapshot;

      if (options.updateWarehouseFn) {
        const outcome = await options.updateWarehouseFn({
          asOfDate: config.asOfDate,
          warehouseDbPath: config.warehouseDbPath,
          track: config.track,
          apiOrigin: config.apiOrigin,
          kisLockPath: config.kisLockPath,
          skipFundamentals: config.skipFundamentals,
          fundamentalsLookbackDays: config.fundamentalsLookbackDays,
        });
        preUpdateSnapshotPath = outcome.preUpdateSnapshotPath;
        // M1: 주입된 수집기에서도 coreRunId 또는 failedCoreRuns 기준 핵심 수집 실패 엄격 차단
        if (outcome.failedCoreRuns && outcome.failedCoreRuns.length > 0) {
          assertCoreCollectionRunsSucceeded(outcome.failedCoreRuns);
        } else if (outcome.coreRunId && existsSync(config.warehouseDbPath)) {
          const failedCore = queryFailedCoreCollectionRuns({
            dbPath: config.warehouseDbPath,
            runId: outcome.coreRunId,
          });
          assertCoreCollectionRunsSucceeded(failedCore);
        }
      } else {
        const guarded = await executeWarehouseUpdateWithSnapshotGuard({
          dbPath: config.warehouseDbPath,
          snapshotDir: config.snapshotDir,
          asOfDate: config.asOfDate,
          createSnapshotFn: createSnapshot,
          verifyIntegrityFn: verifyIntegrity,
          restoreSnapshotFn: restoreSnapshot,
          runUpdate: async () => {
            const coreResult: RunAlphaWarehouseCollectionResult =
              await runAlphaWarehouseCollection({
                config: {
                  dbPath: config.warehouseDbPath,
                  dryRun: false,
                  tracks: [config.track],
                  fromDate: DEFAULT_WAREHOUSE_FROM_DATE,
                  toDate: config.asOfDate,
                  sources: [...DEFAULT_DAILY_WAREHOUSE_CORE_SOURCES],
                  limit: null,
                  resume: true,
                  concurrency: 8,
                  delayMs: 20,
                  apiOrigin: config.apiOrigin,
                  targetTrackSCount: config.targetTrackSCount,
                  kisFlowsMaxSymbols: 40,
                  help: false,
                },
                transport,
                env,
                now: nowFn,
                kisLockPath: config.kisLockPath,
                log: config.json ? () => {} : log,
              });

            if (!config.skipFundamentals) {
              const fundFromDate = addPitCalendarDays(
                config.asOfDate,
                -config.fundamentalsLookbackDays,
              );
              await runAlphaWarehouseCollection({
                config: {
                  dbPath: config.warehouseDbPath,
                  dryRun: false,
                  tracks: [config.track],
                  fromDate: fundFromDate,
                  toDate: config.asOfDate,
                  sources: ['fundamentals'],
                  limit: null,
                  resume: true,
                  concurrency: 2,
                  delayMs: 250,
                  apiOrigin: config.apiOrigin,
                  targetTrackSCount: config.targetTrackSCount,
                  kisFlowsMaxSymbols: 40,
                  help: false,
                },
                transport,
                env,
                now: nowFn,
                kisLockPath: config.kisLockPath,
                log: config.json ? () => {} : log,
              });
            }
            return coreResult;
          },
        });
        preUpdateSnapshotPath = guarded.preUpdateSnapshotPath;
        const coreResult = guarded.result;

        // M1: 이번 runId의 bars/flows/macro 핵심 수집 실패 건 엄격 Fail-Closed 검사
        const failedCore = queryFailedCoreCollectionRuns({
          dbPath: config.warehouseDbPath,
          runId: coreResult.runId,
        });
        assertCoreCollectionRunsSucceeded(failedCore);

        if (!config.json) {
          log(
            `[ai-alpha-scores] warehouse 증분 갱신 완료: runId=${coreResult.runId}, symbols=${coreResult.plannedSymbolsCount}`,
          );
        }
      }
    }

    // -------------------------------------------------------------------------
    // Stage 3: 당일 PIT 피처 추출 + M1 커버리지 게이트 + M2 계약 검증 + 순수 Node 24 추론
    // -------------------------------------------------------------------------
    const extractFn = options.extractFeaturesFn ?? extractDailyFeaturesViaAlphaFactory;
    const rawFeaturePayload = await extractFn({
      asOfDate: config.asOfDate,
      warehouseDbPath: config.warehouseDbPath,
      track: config.track,
      env,
    });

    // M2: 아티팩트 계약(featureSpecVersion, normalize='rank', featureNames, 행 키, 결측률) 엄격 검증
    const featurePayload = validateDailyFeaturePayload(
      rawFeaturePayload,
      config.asOfDate,
      config.track,
      {
        expectedFeatureSpecVersion: artifact.featureSpecVersion,
        requiredFeatureNames: artifact.featureNames,
      },
    );

    // M1: 직전 영업일 행 수 및 targetTrackSCount 대비 커버리지 하한(>= 90%) 검증
    const prevCountFn = options.getPreviousDayRowCountFn ?? queryPreviousTradingDayTrackRowCount;
    const prevTradingDayRowCount = prevCountFn({
      dbPath: config.warehouseDbPath,
      asOfDate: config.asOfDate,
      track: config.track,
    });
    assertSufficientFeatureCoverage({
      rowCount: featurePayload.rowCount,
      prevTradingDayRowCount,
      targetTrackSCount: config.targetTrackSCount,
      minCoverageRatio: config.minCoverageRatio,
    });

    const namesFn = options.fetchMasterNamesFn ?? fetchMasterNamesReadOnly;
    const namesByCode = await namesFn({ apiOrigin: config.apiOrigin, transport });

    const generatedAt = formatSystemNowAsKstIso(nowFn());
    const { snapshot, exposure, exposureAssumptions, targetHoldingsCount } =
      buildDailyLatestScoresSnapshot({
        artifact,
        asOfDate: config.asOfDate,
        generatedAt,
        featurePayload,
        namesByCode,
      });

    // -------------------------------------------------------------------------
    // Stage 4: 직전 바이트 상태 명시 캡처(ENOENT vs 읽기 오류 분리, Minor-2) 후 원자적 교체
    // -------------------------------------------------------------------------
    const previousState = capturePreviousLatestScoresState(latestScoresPath);
    writeAiAlphaLatestScoresAtomic(config.aiAlphaDir, snapshot);

    // -------------------------------------------------------------------------
    // Stage 5: HTTP 자기 검증 (실패 시 직전 유효 latest-scores.json 원자 롤백 / 미검증 신규 파일 제거) (m2)
    // -------------------------------------------------------------------------
    let httpVerified = false;
    if (!config.skipVerify) {
      const verifyRes = await verifyLatestScoresHttpEndpoint({
        apiOrigin: config.apiOrigin,
        expectedAsOfDate: config.asOfDate,
        expectedArtifactId: artifact.artifactId,
        transport,
      });
      if (!verifyRes.ok) {
        try {
          if (previousState.existed) {
            writeRawBytesAtomic(latestScoresPath, previousState.bytes);
          } else {
            rmSync(latestScoresPath, { force: true });
          }
          rolledBackLatestScores = true;
        } catch (rollbackErr) {
          throw new DailyAiAlphaScoresError(
            'HTTP_SELF_VERIFY_ROLLBACK_FAILED',
            `HTTP 자기 검증 실패(${verifyRes.reason ?? 'unknown'}) 후 latest-scores.json 롤백에도 실패했습니다(${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}).`,
            { cause: rollbackErr },
          );
        }
        throw new DailyAiAlphaScoresError(
          'HTTP_SELF_VERIFY_FAILED',
          `${verifyRes.reason ?? 'HTTP 자기 검증에 실패했습니다.'} (직전 latest-scores.json 상태 롤백 완료)`,
        );
      }
      httpVerified = true;
    }

    const res: RunDailyAiAlphaScoresResult = {
      status: 'updated',
      exitCode: 0,
      asOfDate: config.asOfDate,
      track: config.track,
      reason: `UPDATED(${exposureAssumptions})`,
      latestScoresPath,
      artifactId: artifact.artifactId,
      scoredCount: snapshot.scores.length,
      targetHoldingsCount,
      exposure,
      exposureAssumptions,
      preUpdateSnapshotPath,
      httpVerified,
    };
    log(
      config.json
        ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
        : `[ai-alpha-scores] 완료: asOfDate=${res.asOfDate}, scored=${res.scoredCount}, holdings=${res.targetHoldingsCount}, exposure=${exposure.toFixed(4)} (${exposureAssumptions}), httpVerified=${httpVerified}`,
    );
    return res;
  } catch (err) {
    const errorCode =
      err instanceof DailyAiAlphaScoresError
        ? err.code
        : err instanceof Error && err.name
          ? err.name
          : 'UNEXPECTED_ERROR';
    const safeMsg = safeRedact(err instanceof Error ? err.message : String(err));
    const res: RunDailyAiAlphaScoresResult = {
      status: 'failed',
      exitCode: 1,
      asOfDate: config.asOfDate,
      track: config.track,
      reason: safeMsg,
      errorCode,
      latestScoresPath,
      ...(rolledBackLatestScores ? { rolledBackLatestScores: true } : {}),
    };
    log(
      config.json
        ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
        : `[ai-alpha-scores] 실패(${errorCode}): ${safeMsg}`,
    );
    return res;
  } finally {
    if (lockHandle) {
      lockHandle.release();
    }
  }
}

function printUsage(): void {
  process.stdout.write(
    [
      '사용법: npm run ai-alpha:scores -- [옵션]',
      '',
      '옵션:',
      '  --date <YYYY-MM-DD>               기준 거래일 (기본: KST 당일, 2026-12-18 이후·미래일 금지)',
      '  --force                           당일 기산출 스킵 및 마감 버퍼 우회 재실행',
      '  --dry-run                         파일·DB 변이 없이 사전 검증·실행 계획만 점검',
      '  --skip-warehouse-update           alpha-warehouse.sqlite 증분 갱신 생략',
      '  --skip-fundamentals               OpenDART 최근 공시 증분 확인 생략',
      '  --skip-verify                     HTTP 자기 검증 생략 (테스트/오프라인 전용)',
      '  --warehouse-db <path>             alpha-warehouse.sqlite 경로 오버라이드',
      '  --ai-alpha-dir <dir>              AI Alpha 루트 디렉터리 오버라이드',
      '  --artifact <path>                 5축 최우수 아티팩트 파일 경로 오버라이드',
      '  --out <path>                      latest-scores.json 출력 경로 오버라이드',
      '  --snapshot-dir <dir>              웨어하우스 사전 스냅샷 디렉터리 오버라이드',
      '  --lock-file <path>                파이프라인 단일 인스턴스 락 파일 경로 오버라이드',
      '  --target-track-s-count <N>        트랙 S 목표 종목 수 (기본: 230)',
      '  --min-coverage-ratio <0..1>       최소 피처 커버리지 비율 (기본: 0.90)',
      '  --api-origin <url>                로컬 루프백 HTTP API Origin (기본: http://127.0.0.1:4304)',
      '  --kis-lock-file <path>            KIS 외부 배치 직렬화 락 경로 (기본: /tmp/gon-stock03-kis.lock)',
      '  --json                            구조화 JSON 1줄 로그 출력',
      '  --help, -h                        도움말 출력',
    ].join('\n') + '\n',
  );
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  try {
    const config = parseUpdateAiAlphaDailyScoresCliArgs(process.argv.slice(2));
    if (config.help) {
      printUsage();
      process.exit(0);
    }
    const result = await runDailyAiAlphaScoresUpdate({ config });
    process.exit(result.exitCode);
  } catch (err) {
    const msg = redactSensitive(err instanceof Error ? err.message : String(err), [], process.env);
    process.stderr.write(
      `${JSON.stringify({ event: 'ai_alpha_daily_scores', status: 'failed', error: msg })}\n`,
    );
    process.exit(1);
  }
}
