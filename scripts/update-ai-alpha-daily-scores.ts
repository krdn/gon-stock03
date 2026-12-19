/**
 * AI Alpha Engine v1 — 평일 장후 일일 스코어(`latest-scores.json`) 자동 갱신 스크립트.
 *
 * ### 동작 단계
 * 1. **0-비용 안전 스킵**:
 *    - KRX 비개장일(주말·공휴일) 또는 정규장 마감 정산 버퍼(`close + 10분`) 이전 실행 시 외부 호출·추론 없이 즉시 `exit 0`.
 *    - 대상 거래일(`asOfDate`)에 대해 유효한 `latest-scores.json`(`shadowOnly: true`, `holdoutSealed: true`)이 이미 존재하면
 *      `--force` 미지정 시 0-비용으로 즉시 `exit 0`.
 * 2. **안전한 `alpha-warehouse.sqlite` 증분 갱신**:
 *    - 라이브 운영 DB(`workspace.sqlite`, `research.sqlite`, `account-leases.sqlite`, `kis-ipc.sqlite`) 직접 오픈을 원천 차단한다.
 *    - 갱신 전 Node 24 `node:sqlite` `backup()` API로 사전 스냅샷(`0600`)을 생성·무결성 검증(`PRAGMA integrity_check`)한다.
 *    - `scripts/collect-alpha-warehouse.ts`의 `runAlphaWarehouseCollection` (`--resume` 증분, KIS IPC `P3` 및
 *      `/tmp/gon-stock03-kis.lock`, OpenDART/FRED 레이트 리밋 준수)을 재사용한다.
 *    - 갱신 후 무결성 검증 실패 시 사전 스냅샷에서 자동 복원 후 비정상 종료(Fail-Closed)한다.
 * 3. **5축 최우수 아티팩트 추론 (`S5-M5-P100-cal18` · `krx_stock_s`)**:
 *    - 기본 경로 `~/.local/share/gon-stock03/ai-alpha/artifacts/ai-alpha-v1-krx_stock_s-h20.artifact.json`을
 *      `loadVerifiedAiAlphaArtifact`로 SHA-256 무결성 검증 후 로드한다.
 *    - `ml/alpha-factory` 읽기 전용 `features` CLI로 당일 6축 PIT 피처를 추출하고,
 *      순수 Node 24 결정론적 추론기(`inferBatch` · `computeAiAlphaDynamicExposure` · `allocateAiAlphaTopK`)로 스코어·예상 승률·목표 비중·시장 레짐 확률을 산출한다.
 * 4. **원자적 `latest-scores.json` 교체 + 사전 검증**:
 *    - `validateAiAlphaLatestScoresSnapshot`으로 `schemaVersion: 'ai-alpha-latest-scores/1'`, `shadowOnly: true`,
 *      `holdoutSealed: true`, 유한 스코어·비중 합계를 사전 검증한 뒤 `writeAiAlphaLatestScoresAtomic`(임시 파일 + `fsync` + `rename`)으로 교체한다.
 *    - 어떤 단계에서든 실패하면 기존 유효 `latest-scores.json`은 단 1바이트도 훼손되지 않는다.
 * 5. **HTTP 자기 검증**:
 *    - `GET http://127.0.0.1:4304/api/research/ai-alpha/latest-scores`를 호출해 `HTTP 200`, `available === true`,
 *      최신 `asOfDate`·`shadowOnly === true`·`holdoutSealed === true` 일치를 확인한다.
 *
 * ### 절대 안전 불변식
 * - 주문 0건 · 자동매매 무접촉 (`shadowOnly: true`, `Plane L` 영구 잠금).
 * - Holdout 292거래일(`2025-10-13~2026-12-17`) 봉인 유지 (`--evaluate-holdout` / `--allow-holdout-once` 금지, `.holdout*` 미생성).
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
export const DEFAULT_FUNDAMENTALS_LOOKBACK_DAYS = 14;
export const MAX_WAREHOUSE_PRE_UPDATE_SNAPSHOTS = 3;
export const HOLDOUT_MARKER_FILENAME = '.holdout-evaluated.lock' as const;
export const DAILY_FEATURES_SCHEMA_VERSION = 'ai-alpha-daily-features/1' as const;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ALPHA_FACTORY_PROJECT_DIR = path.join(REPO_ROOT, 'ml', 'alpha-factory');
const EPS = 1e-12;

/** 일일 6축 PIT 피처 추출 결과의 단일 종목 행. */
export interface DailyAiAlphaFeatureRow {
  readonly code: string;
  readonly halted: boolean;
  readonly adv60MedianWon: number | null;
  readonly features: AiAlphaFeatureRow;
}

/** `ml/alpha-factory` `features` CLI 출력 계약 (`ai-alpha-daily-features/1`). */
export interface DailyAiAlphaFeaturePayload {
  readonly schemaVersion: typeof DAILY_FEATURES_SCHEMA_VERSION;
  readonly asOfDate: string;
  readonly track: AiAlphaTrack;
  readonly normalize: string;
  readonly featureSpecVersion: string;
  readonly featureNames: readonly string[];
  readonly rowCount: number;
  readonly rows: readonly DailyAiAlphaFeatureRow[];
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
  readonly apiOrigin: string;
  readonly kisLockPath: string;
  readonly fundamentalsLookbackDays: number;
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
  readonly verifyWarehouseIntegrityFn?: (dbPath: string) => { readonly ok: boolean; readonly detail: string };
}

/** 웨어하우스 증분 갱신 요약. */
export interface WarehouseUpdateOutcome {
  readonly updated: boolean;
  readonly preUpdateSnapshotPath: string | null;
  readonly coreRunId: string | null;
  readonly fundamentalsRunId: string | null;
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
  readonly preUpdateSnapshotPath?: string | null;
  readonly httpVerified?: boolean;
}

/** AI Alpha 일일 스코어 갱신 Fail-Closed 오류. */
export class DailyAiAlphaScoresError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DailyAiAlphaScoresError';
    this.code = code;
  }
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

/** 로컬 루프백(`127.0.0.1` / `localhost`) 전용 읽기 API Origin 검증. */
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
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DailyAiAlphaScoresError(
      'INVALID_API_ORIGIN',
      `--api-origin은 http/https 스킴만 허용됩니다('${parsed.protocol}').`,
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
  let rawApiOrigin = env.GON_STOCK_API_BASE_URL?.trim() || DEFAULT_AI_ALPHA_DAILY_API_ORIGIN;
  let kisLockPath = DEFAULT_KIS_FLOCK_PATH;
  let fundamentalsLookbackDays = DEFAULT_FUNDAMENTALS_LOOKBACK_DAYS;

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
    apiOrigin,
    kisLockPath,
    fundamentalsLookbackDays,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/**
 * `alpha-warehouse.sqlite` 증분 갱신 전 온라인 스냅샷을 생성하고 무결성을 확인한 뒤 오래된 스냅샷을 회전 정리한다.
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

/** 갱신 후 웨어하우스 무결성 훼손 시 검증된 사전 스냅샷으로 원자적 복원한다. */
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
  copyFileSync(snapshotPath, restoreTmp);
  chmodSync(restoreTmp, 0o600);
  for (const sidecar of ['-wal', '-shm', '-journal'] as const) {
    rmSync(`${safeTarget}${sidecar}`, { force: true });
  }
  renameSync(restoreTmp, safeTarget);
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
        execFileSync(
          'uv',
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
      );
    }
    rawJson = readFileSync(outJsonPath, 'utf8');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_INVALID_JSON',
      'alpha-factory 피처 추출 출력이 유효한 JSON이 아닙니다.',
    );
  }

  return validateDailyFeaturePayload(parsed, params.asOfDate, params.track);
}

/** 피처 추출 페이로드의 계약 일치 여부를 검증한다. */
export function validateDailyFeaturePayload(
  raw: unknown,
  expectedAsOfDate: string,
  expectedTrack: AiAlphaTrack,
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
  if (!Array.isArray(raw.rows) || raw.rows.length === 0) {
    throw new DailyAiAlphaScoresError(
      'FEATURE_PAYLOAD_EMPTY',
      `대상 거래일(${expectedAsOfDate})의 추출된 피처 행이 0건입니다.`,
    );
  }

  const rows: DailyAiAlphaFeatureRow[] = raw.rows.map((item, idx) => {
    if (!isPlainRecord(item)) {
      throw new DailyAiAlphaScoresError('FEATURE_ROW_INVALID', `rows[${idx}]가 객체가 아닙니다.`);
    }
    const code = typeof item.code === 'string' ? item.code.trim() : '';
    if (code.length === 0) {
      throw new DailyAiAlphaScoresError('FEATURE_ROW_INVALID', `rows[${idx}].code가 비어 있습니다.`);
    }
    const halted = Boolean(item.halted);
    const advRaw = item.adv60MedianWon;
    const adv60MedianWon =
      typeof advRaw === 'number' && Number.isFinite(advRaw) && advRaw >= 0 ? advRaw : null;
    if (!isPlainRecord(item.features) && !Array.isArray(item.features)) {
      throw new DailyAiAlphaScoresError(
        'FEATURE_ROW_INVALID',
        `rows[${idx}].features가 유효하지 않습니다.`,
      );
    }
    return {
      code,
      halted,
      adv60MedianWon,
      features: item.features as AiAlphaFeatureRow,
    };
  });

  const featureNames = Array.isArray(raw.featureNames)
    ? raw.featureNames.filter((x): x is string => typeof x === 'string')
    : [];

  return {
    schemaVersion: DAILY_FEATURES_SCHEMA_VERSION,
    asOfDate,
    track: expectedTrack,
    normalize: typeof raw.normalize === 'string' ? raw.normalize : 'rank',
    featureSpecVersion:
      typeof raw.featureSpecVersion === 'string' ? raw.featureSpecVersion : 'ai-alpha-features-v1',
    featureNames,
    rowCount: rows.length,
    rows,
  };
}

/** 로컬 `127.0.0.1:4304/api/master`에서 종목명 맵을 읽기 전용(best-effort)으로 조회한다. */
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

function normalizeRegimeProbsForSnapshot(raw: readonly number[], nComponents: number): number[] {
  const k = Math.max(1, nComponents);
  if (raw.length === k && raw.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) {
    const sum = raw.reduce((acc, v) => acc + v, 0);
    if (sum > EPS) {
      return raw.map((v) => Math.max(0, Math.min(1, v / sum)));
    }
  }
  const uniform = 1 / k;
  return Array.from({ length: k }, () => uniform);
}

function resolveRegimeLabels(count: number): readonly string[] {
  if (count === DEFAULT_AI_ALPHA_REGIME_LABELS.length) {
    return [...DEFAULT_AI_ALPHA_REGIME_LABELS];
  }
  return Array.from({ length: count }, (_, idx) => `레짐 ${idx + 1}`);
}

/**
 * 5축 검증 아티팩트와 당일 PIT 피처로부터 `ai-alpha-latest-scores/1` 정본 스냅샷을 추론·조립·검증한다.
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
  readonly targetHoldingsCount: number;
} {
  const { artifact, asOfDate, generatedAt, featurePayload, namesByCode } = params;
  if (artifact.oosAuditSummary.holdoutSealed === false) {
    throw new DailyAiAlphaScoresError(
      'ARTIFACT_HOLDOUT_UNSEALED',
      'Holdout이 봉인 해제된 아티팩트로 latest-scores.json을 생성할 수 없습니다.',
    );
  }

  const validatedFeatures = validateDailyFeaturePayload(featurePayload, asOfDate, artifact.track);
  const featureRows = validatedFeatures.rows.map((r) => r.features);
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

  const regimeProbs = normalizeRegimeProbsForSnapshot(
    sampleRegimeProbs ?? scored[0]!.regimeProbs,
    artifact.metaLabeler.regimeModel.nComponents,
  );
  const regimeLabels = resolveRegimeLabels(regimeProbs.length);

  // 거래 가능(halted=false) 및 유동성 하한(minEntry60dMedianAdvWon) 통과 종목만 목표 비중 배분 후보로 선별
  const eligibleForWeights = scored.filter((item) => {
    if (item.halted) return false;
    if (minAdv60Won > 0 && item.adv60MedianWon !== null && item.adv60MedianWon < minAdv60Won) {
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

  const latestScoresPath = path.resolve(config.aiAlphaDir, AI_ALPHA_LATEST_SCORES_FILENAME);
  const nowKstIso = formatSystemNowAsKstIso(nowFn());
  const todayKst = nowKstIso.slice(0, 10);
  const nowHms = nowKstIso.slice(11, 19).replaceAll(':', '');

  try {
    // -------------------------------------------------------------------------
    // Stage 0: 0-비용 안전 스킵 (달력 신선도 · KRX 개장일 · 마감 버퍼 · 기산출 멱등)
    // -------------------------------------------------------------------------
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

    if (!config.force && config.asOfDate === todayKst) {
      const hours = resolveConfirmedKrxHours(config.asOfDate);
      const closeHm = hours?.close ?? '15:30';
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
    // Stage 2: 사전 스냅샷 + 안전한 alpha-warehouse.sqlite 증분 갱신 + 무결성 확인
    // -------------------------------------------------------------------------
    let preUpdateSnapshotPath: string | null = null;
    if (!config.skipWarehouseUpdate) {
      const verifyIntegrity = options.verifyWarehouseIntegrityFn ?? verifySqliteIntegrityReadOnly;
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
      } else {
        preUpdateSnapshotPath = await createWarehousePreUpdateSnapshot({
          dbPath: config.warehouseDbPath,
          snapshotDir: config.snapshotDir,
          asOfDate: config.asOfDate,
        });

        let coreResult: RunAlphaWarehouseCollectionResult;
        try {
          coreResult = await runAlphaWarehouseCollection({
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
              targetTrackSCount: 230,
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
                targetTrackSCount: 230,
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
        } catch (updateErr) {
          if (preUpdateSnapshotPath && existsSync(config.warehouseDbPath)) {
            const checkAfterErr = verifyIntegrity(config.warehouseDbPath);
            if (!checkAfterErr.ok) {
              restoreWarehouseFromSnapshot(preUpdateSnapshotPath, config.warehouseDbPath);
            }
          }
          throw updateErr;
        }

        const postCheck = verifyIntegrity(config.warehouseDbPath);
        if (!postCheck.ok) {
          if (preUpdateSnapshotPath) {
            restoreWarehouseFromSnapshot(preUpdateSnapshotPath, config.warehouseDbPath);
          }
          throw new DailyAiAlphaScoresError(
            'WAREHOUSE_INTEGRITY_FAILED',
            `웨어하우스 갱신 후 무결성 검증 실패(${postCheck.detail}); 사전 스냅샷 복원 수행 완료.`,
          );
        }

        if (!config.json) {
          log(
            `[ai-alpha-scores] warehouse 증분 갱신 완료: runId=${coreResult.runId}, symbols=${coreResult.plannedSymbolsCount}`,
          );
        }
      }
    }

    // -------------------------------------------------------------------------
    // Stage 3: 당일 PIT 피처 추출 + 순수 Node 24 추론 + 사전 검증
    // -------------------------------------------------------------------------
    const extractFn = options.extractFeaturesFn ?? extractDailyFeaturesViaAlphaFactory;
    const featurePayload = await extractFn({
      asOfDate: config.asOfDate,
      warehouseDbPath: config.warehouseDbPath,
      track: config.track,
      env,
    });

    const namesFn = options.fetchMasterNamesFn ?? fetchMasterNamesReadOnly;
    const namesByCode = await namesFn({ apiOrigin: config.apiOrigin, transport });

    const generatedAt = formatSystemNowAsKstIso(nowFn());
    const { snapshot, exposure, targetHoldingsCount } = buildDailyLatestScoresSnapshot({
      artifact,
      asOfDate: config.asOfDate,
      generatedAt,
      featurePayload,
      namesByCode,
    });

    // -------------------------------------------------------------------------
    // Stage 4: 원자적 교체 (같은 디렉터리 임시 파일 + fsync + rename)
    // -------------------------------------------------------------------------
    writeAiAlphaLatestScoresAtomic(config.aiAlphaDir, snapshot);

    // -------------------------------------------------------------------------
    // Stage 5: HTTP 자기 검증 (GET /api/research/ai-alpha/latest-scores)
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
        throw new DailyAiAlphaScoresError(
          'HTTP_SELF_VERIFY_FAILED',
          verifyRes.reason ?? 'HTTP 자기 검증에 실패했습니다.',
        );
      }
      httpVerified = true;
    }

    const res: RunDailyAiAlphaScoresResult = {
      status: 'updated',
      exitCode: 0,
      asOfDate: config.asOfDate,
      track: config.track,
      reason: 'UPDATED',
      latestScoresPath,
      artifactId: artifact.artifactId,
      scoredCount: snapshot.scores.length,
      targetHoldingsCount,
      exposure,
      preUpdateSnapshotPath,
      httpVerified,
    };
    log(
      config.json
        ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
        : `[ai-alpha-scores] 완료: asOfDate=${res.asOfDate}, scored=${res.scoredCount}, holdings=${res.targetHoldingsCount}, exposure=${exposure.toFixed(4)}, httpVerified=${httpVerified}`,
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
    };
    log(
      config.json
        ? JSON.stringify({ event: 'ai_alpha_daily_scores', ...res })
        : `[ai-alpha-scores] 실패(${errorCode}): ${safeMsg}`,
    );
    return res;
  }
}

function printUsage(): void {
  process.stdout.write(
    [
      '사용법: npm run ai-alpha:scores -- [옵션]',
      '',
      '옵션:',
      '  --date <YYYY-MM-DD>               기준 거래일 (기본: KST 당일)',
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
      '  --api-origin <url>                로컬 루프백 API Origin (기본: http://127.0.0.1:4304)',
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
