/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 3 R2) — 평일 18:15 KST 장후 읽기 전용 이중 시세(raw + adjusted) 수집 ·
 * 정산·봉인 · 단일 엔드포인트 외부 타임스탬프 증인 게시 · 60거래일 전용 롤링 백업 배치 오케스트레이터.
 *
 * 절대 운영 안전 불변식:
 * 1. 시간·달력 Fail-Closed 가드(`evaluateForwardPaperBatchTimeGuard`, `S3-MJ1` · `S3-m1` · `S3-m2`):
 *    - 운영 CLI에서 임의 시각 주입 플래그(`--now-kst`)를 원천 제공하지 않으며, 오직 실시간 시스템 시계만 사용한다(단위 테스트는 프로그래밍 `deps.nowKstFn` 전용).
 *    - 주말·공휴일: KIS 호출·잠금 0건 `SKIPPED_NON_TRADING_DAY` (`exit 0`)
 *    - 익일 아침(`07:00..08:30 KST`) 보조 슬롯: 평일 공휴일·주말을 건너뛴 직전 KRX 개장 거래일(`resolvePreviousKrxTradingDate`) 대상 복구
 *    - 미공지 특수 세션일·달력 기한 초과: KIS·원장 접촉 전 `UNVERIFIED_KRX_SESSION_HOURS` (`exit 1`)
 *    - 당일 `max(18:15 KST, confirmedClose + 10분)` 이전 및 장중: `PRE_CLOSE_SETTLEMENT_FORBIDDEN` (`exit 1`)
 *    - 시세 수집 완료 직후·증인 게시 직전·백업 시점마다 시계를 실시간 재측정하여 아침 복구 중 `08:00 KST` 경과 시 사후 주문서 봉인을 차단(익일 `MISSED_SEAL_HOLD` 전환)하고 `08:30 KST` 경과 시 증인 마감을 엄격 판정한다.
 * 2. 잠금 규율(`M2` · `S3-m3` · `S3-m5`) 및 읽기 전용 방화벽(`B3`):
 *    - 원장 변경 진입 시 `paper-forward/.writer.lock` 비차단 배타 `flock -n`을 먼저 획득해 다중 기록자 체인 분기를 원천 차단한다(`LEDGER_WRITER_BUSY`).
 *    - KIS 시세 수집은 기본 10종목 청크 단위로 `/tmp/gon-stock03-kis.lock`을 획득·조회·즉시 해제·양보하여 장시간 독점(`prod:ctl` 기아)을 방지한다.
 *    - 모든 KIS 호출은 `createReadOnlyCollectorTransport` 방화벽을 통과해야 하며 주문·정정·취소·잔고 경로는 즉시 차단된다.
 * 3. 상시 운영(`4303`/`4304`), 격리 개발(`4323`/`4324`), 라이브 원장(`~/.local/share/gon-stock03/data`) 접근 `0건`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KisClient, PAPER_KIS_REST_ORIGIN } from '../server/kis.ts';
import {
  resolveAiAlphaDirInput,
  writeAiAlphaLatestScoresAtomic,
} from '../server/research/ai-alpha-store.ts';
import { addDays } from '../shared/market-data.ts';
import {
  AI_ALPHA_FORWARD_TRACKS,
  DEFAULT_AI_ALPHA_ACTIVE_FORWARD_TRACKS,
  validateAiAlphaLatestScoresSnapshot,
  type AiAlphaLatestScoresLedgerRefV1,
  type AiAlphaLatestScoresSnapshotV1,
} from '../shared/quant/ai-alpha/index.ts';
import { compareAsciiLex } from '../shared/quant/corporate-actions.ts';
import type { ExchangeNotice } from '../shared/trading-policy.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';
import {
  ALPHA_2024_2026_CANDIDATE_SPECS,
  type ResearchInstrumentKind,
} from '../shared/research/alpha-2024-2026-universe.ts';
import {
  DEFAULT_FORWARD_DUAL_WARMUP_BARS,
  DEFAULT_FULL_RESYNC_CALENDAR_DAYS,
  DEFAULT_INCREMENTAL_OVERLAP_CALENDAR_DAYS,
  buildSanitizedWitnessDigestPayload,
  evaluateForwardPaperBatchTimeGuard,
  evaluateIncrementalDualSeriesMerge,
  hasSettlementSealDeadlineExpired,
  hasWitnessDeadlineExpired,
  isoToCompactYmd,
  parseAndValidatePensionWhitelistText,
  parseIsoTimestampToKst,
  planDualSeriesFetchWindow,
  resolveForwardCollectorUniverseSpecs,
  type ForwardBatchOutcomeCode,
  type ForwardCollectorSymbolSpec,
  type ForwardWitnessDigestPayload,
} from '../shared/research/alpha-forward-paper-batch.ts';
import {
  bootstrapForwardPaperRun,
  catchUpForwardPaperThroughDate,
  recordForwardWitnessResult,
} from '../shared/research/alpha-forward-paper-engine.ts';
import {
  DEFAULT_FORWARD_BACKUP_RETENTION_COUNT,
  appendForwardWitnessReceipt,
  computeAiAlphaLatestScoresSnapshotSha256,
  createForwardPaperRollingBackup,
  loadMergedForwardCorporateActionsReadOnly,
  readDualSymbolBarCache,
  rebuildForwardPaperSqliteView,
  resolveDefaultForwardPaperLedgerDir,
  resolveSafeForwardLedgerPaths,
  verifyAiAlphaLatestScoresAgainstForwardChain,
  verifyForwardPaperChain,
  writeDualSymbolBarCacheAtomic,
  type AiAlphaLatestScoresChainVerificationResult,
  type ForwardRollingBackupResult,
  type ReconstructedForwardChainState,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS,
  FORWARD_ACTUAL_PORTFOLIO_IDS,
  FORWARD_AI_ALPHA_PORTFOLIO_IDS,
  FORWARD_AI_ALPHA_TRACK_IDS,
  FROZEN_2022_TOP40_STOCK_SPECS,
  FROZEN_FULL_1X_110_ETF_SPECS,
  ForwardPaperError,
  buildDualAbTargetWeights,
  freezeAlphaForwardPaperConfig,
  type AlphaForwardPaperConfigInput,
  type DualAbHeldSleeveFallback,
  type ForwardAiAlphaTrackId,
  type ForwardAiAlphaTrackIntent,
  type ForwardAiAlphaTrackRegistration,
  type ForwardChainRecord,
  type ForwardSymbolBarBundle,
  type ForwardWitnessChannelKind,
  type FrozenAlphaForwardPaperConfig,
  type FrozenForwardAiAlphaTrackRegistration,
  type IntentSealedPayload,
  type SettlementSealedPayload,
} from '../shared/research/alpha-forward-paper-types.ts';
import {
  ForwardLedgerWriterBusyError,
  acquireNonBlockingLedgerWriterFlockSync,
  type AcquiredLedgerWriterFlock,
} from './alpha-forward-paper-cli.ts';
import {
  createReadOnlyCollectorTransport,
  resolveReadOnlyKisCredentials,
} from './collect-alpha-2024-2026-cache.ts';

export {
  DEFAULT_AI_ALPHA_ACTIVE_FORWARD_TRACKS,
  DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS,
  ForwardLedgerWriterBusyError,
  acquireNonBlockingLedgerWriterFlockSync,
  computeAiAlphaLatestScoresSnapshotSha256,
  verifyAiAlphaLatestScoresAgainstForwardChain,
  type AcquiredLedgerWriterFlock,
  type AiAlphaLatestScoresChainVerificationResult,
};

export const DEFAULT_KIS_FLOCK_PATH = '/tmp/gon-stock03-kis.lock';
export const DEFAULT_KIS_FLOCK_TIMEOUT_MS = 60_000;
/** S3-m3: KIS 잠금 연속 점유를 ~20-30초 이내로 제한하기 위한 기본 청크 크기(10종목 ≈ 증분 20호출 × 1.1초 ≈ 22초). */
export const DEFAULT_KIS_LOCK_SYMBOL_CHUNK_SIZE = 10;
const PENDING_WITNESS_STATE_FILENAME = 'pending-witness-state.json';
const FLOCK_CONFLICT_EXIT_CODE = 75;
const SCRIPT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export type WitnessAdapterMode =
  | 'disabled'
  | 'local-only'
  | 'github-issue-comment'
  | 'github-gist'
  | 'custom';

export interface WitnessPublishReceipt {
  readonly witnessReceiptId: string;
  readonly publishedAtIso: string;
  readonly targetUrl: string;
}

/** KIS 전송기와 물리적으로 분리된 단일 엔드포인트 외부 증인 전송기 인터페이스 (`M3`). */
export interface WitnessTransport {
  readonly mode: WitnessAdapterMode;
  publish(payload: ForwardWitnessDigestPayload): Promise<WitnessPublishReceipt>;
}

export class ForwardDailyBatchError extends Error {
  readonly code: ForwardBatchOutcomeCode | string;

  constructor(code: ForwardBatchOutcomeCode | string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ForwardDailyBatchError';
    this.code = code;
  }
}

// ============================================================================
// KST 현재 시각 포매터 및 배포본 호환 Git 커밋 SHA 조회기 (`S3-n1`)
// ============================================================================

/** 시스템 시계를 `Asia/Seoul` 타임존 기준 ISO 문자열(`YYYY-MM-DDTHH:MM:SS+09:00`)로 변환한다. */
export function formatSystemNowAsKstIso(nowDate: Date = new Date()): string {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = dtf.formatToParts(nowDate);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}+09:00`;
}

const VALID_HEX_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const RELEASE_MANIFEST_FILENAMES: readonly string[] = Object.freeze([
  'release-manifest.json',
  '.release-meta.json',
]);

/**
 * S3-n1: `.git` 디렉터리가 없는 운영 배포 사본(`~/srv/gon-stock03/active`)에서도 정확한 커밋 해시를 복원한다.
 * 우선순위: `GON_GIT_COMMIT_SHA` 환경변수 → 배포 디렉터리 `release-manifest.json` / `.release-meta.json` → `git rev-parse HEAD` → `'unknown'`.
 */
export function resolveForwardGitCommitSha(options?: {
  readonly env?: NodeJS.ProcessEnv;
  readonly releaseDirs?: readonly string[];
  readonly runGitRevParse?: (cwd: string) => string | null;
}): string {
  const env = options?.env ?? process.env;
  const fromEnv = env.GON_GIT_COMMIT_SHA?.trim() ?? '';
  if (VALID_HEX_COMMIT_RE.test(fromEnv)) {
    return fromEnv.toLowerCase();
  }

  const candidateDirs = options?.releaseDirs ?? [process.cwd(), SCRIPT_REPO_ROOT];
  for (const rawDir of candidateDirs) {
    const dir = resolve(rawDir);
    for (const manifestName of RELEASE_MANIFEST_FILENAMES) {
      const manifestPath = join(dir, manifestName);
      if (!existsSync(manifestPath)) continue;
      try {
        const st = lstatSync(manifestPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > 256 * 1024) continue;
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
          string,
          unknown
        >;
        for (const key of ['gitCommitSha', 'commitSha', 'sha', 'commit']) {
          const val = typeof parsed[key] === 'string' ? parsed[key].trim() : '';
          if (VALID_HEX_COMMIT_RE.test(val)) {
            return val.toLowerCase();
          }
        }
      } catch {
        // ignore malformed manifest and continue fallback chain
      }
    }
  }

  const gitRunner =
    options?.runGitRevParse ??
    ((cwd: string): string | null => {
      try {
        return execFileSync('git', ['rev-parse', 'HEAD'], {
          cwd,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        return null;
      }
    });

  for (const rawDir of candidateDirs) {
    const out = gitRunner(resolve(rawDir));
    if (out && VALID_HEX_COMMIT_RE.test(out)) {
      return out.toLowerCase();
    }
  }
  return 'unknown';
}

// ============================================================================
// M2: `/tmp/gon-stock03-kis.lock` 동일 inode 배타 잠금 획득·즉시 해제기
// ============================================================================

function assertNoSymlinkInLockPath(rawTarget: string): string {
  const abs = resolve(rawTarget);
  const root = parse(abs).root;
  const rel = relative(root, abs);
  const segments = rel === '' ? [] : rel.split(/[\\/]+/).filter((s) => s.length > 0);
  let cur = root;
  for (const seg of segments) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new ForwardDailyBatchError(
        'UNSAFE_LEDGER_PATH',
        `KIS 잠금 경로('${cur}')에 심볼릭 링크는 허용되지 않습니다.`,
      );
    }
  }
  return abs;
}

export interface AcquiredKisFlockHandle {
  readonly lockPath: string;
  readonly fd: number;
  readonly dev: number;
  readonly ino: number;
  release(): Promise<void>;
}

/**
 * KIS 시세 수집 청크 구간에서만 배타적 커널 `flock(2)` 잠금을 획득하고 동일 `(dev, ino)` 핸들을 반환한다.
 * - 심볼릭 링크·비일반 파일·타 UID 소유 파일을 즉시 거부한다.
 * - `timeoutMs` 내 잠금 획득 실패 시 원장을 건드리지 않고 `KIS_LOCK_TIMEOUT_RETRY_LATER` 예외를 던진다.
 */
export async function acquireExclusiveKisFlock(params: {
  readonly lockPath?: string;
  readonly timeoutMs?: number;
  readonly expectedUid?: number | null;
}): Promise<AcquiredKisFlockHandle> {
  const rawLockPath = params.lockPath ?? DEFAULT_KIS_FLOCK_PATH;
  const timeoutMs = Math.max(50, params.timeoutMs ?? DEFAULT_KIS_FLOCK_TIMEOUT_MS);
  const lockPath = assertNoSymlinkInLockPath(rawLockPath);
  const parentDir = dirname(lockPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }

  const expectedUid =
    params.expectedUid !== undefined
      ? params.expectedUid
      : typeof process.getuid === 'function'
        ? process.getuid()
        : null;
  const noFollow =
    typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

  let fd: number;
  try {
    fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_RDONLY | noFollow, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    throw new ForwardDailyBatchError(
      'UNSAFE_LEDGER_PATH',
      `KIS 잠금 파일('${lockPath}') 열기에 실패했습니다(${code ?? 'OPEN_FAILED'}).`,
    );
  }

  let transferred = false;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw new ForwardDailyBatchError(
        'UNSAFE_LEDGER_PATH',
        `KIS 잠금 경로('${lockPath}')가 단일 일반 파일이 아닙니다.`,
      );
    }
    if (expectedUid !== null && st.uid !== expectedUid) {
      throw new ForwardDailyBatchError(
        'UNSAFE_LEDGER_PATH',
        `KIS 잠금 파일('${lockPath}') 소유자 UID(${st.uid})가 현재 UID(${expectedUid})와 일치하지 않습니다.`,
      );
    }
    try {
      fchmodSync(fd, 0o600);
    } catch {
      // 일부 파일시스템 제약 시 기존 소유권 검증 통과 상태 유지
    }

    const waitSecondsStr = (timeoutMs / 1000).toFixed(3);
    const flockExit = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly stderr: string;
      readonly spawnError?: Error;
    }>((resolveWait) => {
      const child = spawn(
        '/usr/bin/flock',
        ['-x', '-w', waitSecondsStr, '-E', String(FLOCK_CONFLICT_EXIT_CODE), '3'],
        {
          stdio: ['ignore', 'ignore', 'pipe', fd],
        },
      );
      let stderr = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.once('error', (spawnError) => {
        resolveWait({ code: null, signal: null, stderr, spawnError });
      });
      child.once('close', (code, signal) => {
        resolveWait({ code, signal, stderr });
      });
    });

    if (flockExit.spawnError) {
      throw new ForwardDailyBatchError(
        'KIS_LOCK_TIMEOUT_RETRY_LATER',
        `flock 실행 실패: ${flockExit.spawnError.message}`,
      );
    }
    if (flockExit.code === FLOCK_CONFLICT_EXIT_CODE || flockExit.code !== 0) {
      throw new ForwardDailyBatchError(
        'KIS_LOCK_TIMEOUT_RETRY_LATER',
        `KIS 잠금('${lockPath}') 획득이 ${waitSecondsStr}초 내에 완료되지 않아 원장 변경 없이 다음 타이머 슬롯으로 연기합니다.`,
      );
    }

    transferred = true;
    let closed = false;
    return {
      lockPath,
      fd,
      dev: Number(st.dev),
      ino: Number(st.ino),
      release: async () => {
        if (!closed) {
          closed = true;
          try {
            closeSync(fd);
          } catch {
            // ignore duplicate close
          }
        }
      },
    };
  } finally {
    if (!transferred) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

// ============================================================================
// M3: 물리 분리된 단일 엔드포인트 외부 타임스탬프 증인 게시 어댑터
// ============================================================================

const GITHUB_ISSUE_COMMENTS_PATH_RE =
  /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9]\d*\/comments$/;
const GITHUB_GIST_PATH_RE = /^\/gists\/[0-9a-fA-F]{8,64}(?:\/comments)?$/;

/**
 * GitHub 증인 게시 대상 URL이 허용된 단일 HTTPS API 엔드포인트 화이트리스트에 속하는지 검증한다.
 */
export function assertAllowedGithubWitnessEndpoint(
  rawUrl: string,
  mode: 'github-issue-comment' | 'github-gist',
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`WITNESS_ENDPOINT_INVALID: 유효하지 않은 URL입니다('${rawUrl}').`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'api.github.com' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error(
      `WITNESS_ENDPOINT_NOT_ALLOWED: 외부 증인은 단일 https://api.github.com 엔드포인트만 허용됩니다('${parsed.origin}${parsed.pathname}').`,
    );
  }
  if (mode === 'github-issue-comment' && !GITHUB_ISSUE_COMMENTS_PATH_RE.test(parsed.pathname)) {
    throw new Error(
      `WITNESS_ENDPOINT_NOT_ALLOWED: GitHub Issue Comment 경로 형식이 아닙니다('${parsed.pathname}').`,
    );
  }
  if (mode === 'github-gist' && !GITHUB_GIST_PATH_RE.test(parsed.pathname)) {
    throw new Error(
      `WITNESS_ENDPOINT_NOT_ALLOWED: GitHub Gist 경로 형식이 아닙니다('${parsed.pathname}').`,
    );
  }
  return parsed;
}

function redactTokenFromText(text: string, token?: string): string {
  let out = text;
  if (token && token.trim().length >= 4) {
    out = out.split(token.trim()).join('[REDACTED_WITNESS_TOKEN]');
  }
  return out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]');
}

/**
 * 기본 비활성(`disabled`), 로컬 전용(`local-only`), 또는 단일 GitHub API 화이트리스트 엔드포인트를 사용하는
 * 물리 분리 `WitnessTransport` 인스턴스를 생성한다.
 */
export function createWitnessTransport(params: {
  readonly mode: 'disabled' | 'local-only' | 'github-issue-comment' | 'github-gist';
  readonly targetUrl?: string;
  readonly authToken?: string;
  readonly baseFetch?: typeof fetch;
  readonly nowIsoFn?: () => string;
}): WitnessTransport {
  const nowIso = params.nowIsoFn ?? (() => formatSystemNowAsKstIso());

  if (params.mode === 'disabled') {
    return {
      mode: 'disabled',
      async publish(): Promise<WitnessPublishReceipt> {
        throw new Error('WITNESS_DISABLED: 비활성 모드에서는 publish를 호출할 수 없습니다.');
      },
    };
  }

  if (params.mode === 'local-only') {
    return {
      mode: 'local-only',
      async publish(payload: ForwardWitnessDigestPayload): Promise<WitnessPublishReceipt> {
        const sanitized = buildSanitizedWitnessDigestPayload(payload);
        return {
          witnessReceiptId: `local-${sanitized.execDate}-step${sanitized.stepIndex}-${sanitized.nextIntentRecordSha256.slice(0, 12)}`,
          publishedAtIso: nowIso(),
          targetUrl: 'local://witness-receipts.jsonl',
        };
      },
    };
  }

  if (!params.targetUrl || params.targetUrl.trim().length === 0) {
    throw new Error(
      `WITNESS_CONFIG_MISSING: '${params.mode}' 모드에는 --witness-url(또는 FORWARD_WITNESS_API_URL) 지정이 필수입니다.`,
    );
  }
  const allowedUrl = assertAllowedGithubWitnessEndpoint(params.targetUrl, params.mode);
  const token = params.authToken?.trim() ?? '';
  if (token.length === 0) {
    throw new Error(
      `WITNESS_TOKEN_MISSING: '${params.mode}' 모드에는 FORWARD_WITNESS_GITHUB_TOKEN 환경변수 주입이 필요합니다.`,
    );
  }
  const doFetch = params.baseFetch ?? fetch;

  return {
    mode: params.mode,
    async publish(payload: ForwardWitnessDigestPayload): Promise<WitnessPublishReceipt> {
      const sanitized = buildSanitizedWitnessDigestPayload(payload, [token]);
      const digestJson = JSON.stringify(sanitized);
      const isGistRootPatch =
        params.mode === 'github-gist' && !allowedUrl.pathname.endsWith('/comments');
      const method = isGistRootPatch ? 'PATCH' : 'POST';
      const requestBody = isGistRootPatch
        ? JSON.stringify({
            files: {
              [`alpha-forward-witness-${sanitized.execDate}-step${sanitized.stepIndex}.json`]: {
                content: `${JSON.stringify(sanitized, null, 2)}\n`,
              },
            },
          })
        : JSON.stringify({
            body: `\`\`\`json\n${digestJson}\n\`\`\``,
          });

      let resp: Response;
      try {
        resp = await doFetch(allowedUrl.toString(), {
          method,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          body: requestBody,
        });
      } catch (netErr) {
        const msg = netErr instanceof Error ? netErr.message : String(netErr);
        throw new Error(`WITNESS_NETWORK_ERROR: ${redactTokenFromText(msg, token)}`);
      }

      if (!resp.ok) {
        let errSnippet = '';
        try {
          errSnippet = (await resp.text()).slice(0, 200);
        } catch {
          errSnippet = '';
        }
        throw new Error(
          `WITNESS_HTTP_${resp.status}: ${redactTokenFromText(errSnippet, token)}`,
        );
      }

      const bodyJson = (await resp.json()) as {
        id?: string | number;
        html_url?: string;
        url?: string;
        created_at?: string;
        updated_at?: string;
      };
      const rawId = bodyJson.id !== undefined ? String(bodyJson.id).trim() : '';
      if (!rawId) {
        throw new Error('WITNESS_CONTRACT_INVALID: 응답에 영수증 ID(id)가 없습니다.');
      }

      return {
        witnessReceiptId: `gh-${rawId}`,
        publishedAtIso:
          typeof bodyJson.created_at === 'string' && bodyJson.created_at.length > 0
            ? bodyJson.created_at
            : typeof bodyJson.updated_at === 'string' && bodyJson.updated_at.length > 0
              ? bodyJson.updated_at
              : nowIso(),
        targetUrl:
          typeof bodyJson.html_url === 'string' && bodyJson.html_url.startsWith('https://')
            ? bodyJson.html_url
            : allowedUrl.toString(),
      };
    },
  };
}

// ============================================================================
// B3 & S3-m3: 청크 분할 KIS `flock` 양보형 읽기 전용 이중 시세(`raw` + `adjusted`) 수집기
// ============================================================================

export interface KisCredentials {
  readonly key: string;
  readonly secret: string;
  readonly account: string;
  readonly product: string;
}

export interface DualBarCollectionReport {
  readonly symbolsByCode: Map<string, ForwardSymbolBarBundle>;
  readonly resyncedCodes: readonly string[];
  readonly incrementalCodes: readonly string[];
  readonly fullFetchedCodes: readonly string[];
  readonly httpCallCounts: Readonly<Record<string, number>>;
  readonly lockAcquisitionCount: number;
  readonly lastLockedInode: { readonly dev: number; readonly ino: number } | null;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchKisSeriesWindow(params: {
  readonly kis: KisClient;
  readonly tradingValueBySeriesCodeDate: ReadonlyMap<string, number>;
  readonly code: string;
  readonly fromYmd: string;
  readonly toYmd: string;
  readonly adjustment: 'raw' | 'adjusted';
}): Promise<ResearchDailyBar[]> {
  const byDate = new Map<string, ResearchDailyBar>();
  let cursor = params.fromYmd;
  while (cursor <= params.toYmd) {
    // 127 달력일 창은 항상 92거래일 이하(< KIS 100봉 페이지 상한)이므로 누락 0건 보장
    const candEnd = addDays(cursor, 127);
    const chunkEnd = candEnd <= params.toYmd ? candEnd : params.toYmd;
    const page = await params.kis.dailyPage(
      {
        id: randomUUID(),
        code: params.code,
        from: params.fromYmd,
        to: params.toYmd,
        adjustment: params.adjustment,
      },
      cursor,
      chunkEnd,
    );
    for (const bar of page) {
      const pbmn = params.tradingValueBySeriesCodeDate.get(
        `${params.adjustment}:${params.code}:${bar.date}`,
      );
      const isSuspended =
        bar.open === 0 && bar.high === 0 && bar.low === 0 && bar.volume === 0;
      const fallbackTv = isSuspended
        ? 0
        : Math.round(((bar.open + bar.high + bar.low + bar.close) / 4) * bar.volume);
      byDate.set(bar.date, {
        date: bar.date,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        tradingValue: pbmn !== undefined && pbmn >= 0 ? pbmn : fallbackTv,
      });
    }
    cursor = addDays(chunkEnd, 1);
  }
  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * `createReadOnlyCollectorTransport` 가드를 통과한 읽기 전용 시세 조회만으로
 * 동결 유니버스 전 종목의 원시(`raw`, `FID_ORG_ADJ_PRC="1"`) + 수정(`adjusted`, `FID_ORG_ADJ_PRC="0"`) 일봉을 수집한다.
 * - S3-m3: `acquireChunkLock` 전달 시 기본 10종목 청크마다 `flock`을 획득 → 조회 → 즉시 해제하고 청크 사이에 양보하여
 *   150종 전체 수집 중에도 `/tmp/gon-stock03-kis.lock` 연속 독점을 ~20-30초 단위로 제한한다.
 */
export async function collectDualUniverseBarsReadOnly(params: {
  readonly ledgerDir: string;
  readonly evalDate: string; // 'YYYY-MM-DD'
  readonly universeSpecs: readonly ForwardCollectorSymbolSpec[];
  readonly credentials: KisCredentials;
  readonly baseKisTransport?: typeof fetch;
  readonly kisSpacingMs?: number;
  readonly minWarmupBars?: number;
  readonly fullLookbackCalendarDays?: number;
  readonly incrementalOverlapCalendarDays?: number;
  readonly nowMs?: () => number;
  readonly acquireChunkLock?: () => Promise<AcquiredKisFlockHandle>;
  readonly symbolChunkSize?: number;
  readonly chunkYieldMs?: number;
  readonly onBetweenChunks?: (completedChunkIndex: number) => Promise<void> | void;
}): Promise<DualBarCollectionReport> {
  const evalYmd = isoToCompactYmd(params.evalDate);
  const spacingMs = params.kisSpacingMs ?? 1100;
  const minWarmupBars = params.minWarmupBars ?? DEFAULT_FORWARD_DUAL_WARMUP_BARS;
  const fullLookbackCalendarDays =
    params.fullLookbackCalendarDays ?? DEFAULT_FULL_RESYNC_CALENDAR_DAYS;
  const incrementalOverlapCalendarDays =
    params.incrementalOverlapCalendarDays ?? DEFAULT_INCREMENTAL_OVERLAP_CALENDAR_DAYS;
  const chunkSize = Math.max(
    1,
    Math.trunc(params.symbolChunkSize ?? DEFAULT_KIS_LOCK_SYMBOL_CHUNK_SIZE),
  );
  const chunkYieldMs =
    params.chunkYieldMs !== undefined ? Math.max(0, params.chunkYieldMs) : spacingMs > 0 ? 50 : 0;

  const roFirewall = createReadOnlyCollectorTransport(params.baseKisTransport ?? fetch);
  const kis = new KisClient(
    {
      key: params.credentials.key,
      secret: params.credentials.secret,
      account: params.credentials.account,
      product: params.credentials.product,
    },
    roFirewall.transport,
    spacingMs,
    PAPER_KIS_REST_ORIGIN,
    params.nowMs ?? Date.now,
  );

  const symbolsByCode = new Map<string, ForwardSymbolBarBundle>();
  const resyncedCodes: string[] = [];
  const incrementalCodes: string[] = [];
  const fullFetchedCodes: string[] = [];
  let lockAcquisitionCount = 0;
  let lastLockedInode: { readonly dev: number; readonly ino: number } | null = null;

  const chunks: ForwardCollectorSymbolSpec[][] = [];
  for (let i = 0; i < params.universeSpecs.length; i += chunkSize) {
    chunks.push(params.universeSpecs.slice(i, i + chunkSize));
  }

  try {
    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const chunkSpecs = chunks[chunkIdx]!;
      const lockHandle = params.acquireChunkLock
        ? await params.acquireChunkLock()
        : null;
      if (lockHandle) {
        lockAcquisitionCount += 1;
        lastLockedInode = { dev: lockHandle.dev, ino: lockHandle.ino };
      }

      try {
        for (const spec of chunkSpecs) {
          const cached = readDualSymbolBarCache(params.ledgerDir, spec.code);
          const plan = planDualSeriesFetchWindow({
            evalYmd,
            cachedRawBars: cached?.rawBars ?? null,
            cachedAdjustedBars: cached?.adjustedBars ?? null,
            minWarmupBars,
            fullLookbackCalendarDays,
            incrementalOverlapCalendarDays,
          });

          let finalRawBars: ResearchDailyBar[];
          let finalAdjustedBars: ResearchDailyBar[];

          if (plan.mode === 'incremental' && cached) {
            const incRaw = await fetchKisSeriesWindow({
              kis,
              tradingValueBySeriesCodeDate: roFirewall.tradingValueBySeriesCodeDate,
              code: spec.code,
              fromYmd: plan.fromYmd,
              toYmd: plan.toYmd,
              adjustment: 'raw',
            });
            const incAdj = await fetchKisSeriesWindow({
              kis,
              tradingValueBySeriesCodeDate: roFirewall.tradingValueBySeriesCodeDate,
              code: spec.code,
              fromYmd: plan.fromYmd,
              toYmd: plan.toYmd,
              adjustment: 'adjusted',
            });

            const mergeCheck = evaluateIncrementalDualSeriesMerge({
              evalYmd,
              cachedRawBars: cached.rawBars,
              cachedAdjustedBars: cached.adjustedBars,
              incrementalRawBars: incRaw,
              incrementalAdjustedBars: incAdj,
            });

            if (mergeCheck.needsFullResync) {
              resyncedCodes.push(spec.code);
              const fullFromYmd = addDays(evalYmd, -fullLookbackCalendarDays);
              finalRawBars = await fetchKisSeriesWindow({
                kis,
                tradingValueBySeriesCodeDate: roFirewall.tradingValueBySeriesCodeDate,
                code: spec.code,
                fromYmd: fullFromYmd,
                toYmd: evalYmd,
                adjustment: 'raw',
              });
              finalAdjustedBars = await fetchKisSeriesWindow({
                kis,
                tradingValueBySeriesCodeDate: roFirewall.tradingValueBySeriesCodeDate,
                code: spec.code,
                fromYmd: fullFromYmd,
                toYmd: evalYmd,
                adjustment: 'adjusted',
              });
            } else {
              incrementalCodes.push(spec.code);
              finalRawBars = [...mergeCheck.mergedRawBars];
              finalAdjustedBars = [...mergeCheck.mergedAdjustedBars];
            }
          } else {
            fullFetchedCodes.push(spec.code);
            finalRawBars = await fetchKisSeriesWindow({
              kis,
              tradingValueBySeriesCodeDate: roFirewall.tradingValueBySeriesCodeDate,
              code: spec.code,
              fromYmd: plan.fromYmd,
              toYmd: plan.toYmd,
              adjustment: 'raw',
            });
            finalAdjustedBars = await fetchKisSeriesWindow({
              kis,
              tradingValueBySeriesCodeDate: roFirewall.tradingValueBySeriesCodeDate,
              code: spec.code,
              fromYmd: plan.fromYmd,
              toYmd: plan.toYmd,
              adjustment: 'adjusted',
            });
          }

          const rawUpToEval = finalRawBars.filter((b) => b.date <= evalYmd);
          const adjUpToEval = finalAdjustedBars.filter((b) => b.date <= evalYmd);

          writeDualSymbolBarCacheAtomic(params.ledgerDir, {
            schemaVersion: 1,
            code: spec.code,
            name: spec.name,
            instrumentKind: spec.instrumentKind,
            updatedAsOfDate: params.evalDate,
            rawBars: rawUpToEval,
            adjustedBars: adjUpToEval,
          });

          symbolsByCode.set(spec.code, {
            code: spec.code,
            name: spec.name,
            instrumentKind: spec.instrumentKind,
            rawBars: rawUpToEval,
            adjustedBars: adjUpToEval,
          });
        }
      } finally {
        if (lockHandle) {
          await lockHandle.release();
        }
      }

      // 다음 청크 진입 전 잠금 없는 상태에서 다른 KIS/배포 스크립트에 양보
      if (chunkIdx + 1 < chunks.length) {
        if (params.onBetweenChunks) {
          await params.onBetweenChunks(chunkIdx);
        }
        if (chunkYieldMs > 0) {
          await sleepMs(chunkYieldMs);
        }
      }
    }

    return {
      symbolsByCode,
      resyncedCodes: Object.freeze(resyncedCodes),
      incrementalCodes: Object.freeze(incrementalCodes),
      fullFetchedCodes: Object.freeze(fullFetchedCodes),
      httpCallCounts: Object.freeze({ ...roFirewall.httpCallCounts }),
      lockAcquisitionCount,
      lastLockedInode,
    };
  } finally {
    kis.close();
  }
}

// ============================================================================
// 미게시 외부 증인 로컬 재시도 메타데이터 관리 및 체인 기반 다이제스트 복원
// ============================================================================

interface PendingWitnessLocalState {
  readonly intentSeq: number;
  readonly gitCommitSha: string;
  readonly lastFailureReason: string;
  readonly lastAttemptAtIso: string;
}

function readPendingWitnessLocalState(ledgerDir: string): PendingWitnessLocalState | null {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const p = join(paths.ledgerDir, PENDING_WITNESS_STATE_FILENAME);
  if (!existsSync(p)) return null;
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return JSON.parse(readFileSync(p, 'utf8')) as PendingWitnessLocalState;
  } catch {
    return null;
  }
}

function writePendingWitnessLocalState(
  ledgerDir: string,
  data: PendingWitnessLocalState,
): void {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: true });
  const finalPath = join(paths.ledgerDir, PENDING_WITNESS_STATE_FILENAME);
  const tmpPath = join(
    paths.ledgerDir,
    `.${PENDING_WITNESS_STATE_FILENAME}.tmp-${randomUUID().slice(0, 8)}`,
  );
  assertNoSymlinkInLockPath(finalPath);
  assertNoSymlinkInLockPath(tmpPath);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, finalPath);
    chmodSync(finalPath, 0o600);
  } finally {
    if (existsSync(tmpPath)) {
      rmSync(tmpPath, { force: true });
    }
  }
}

function clearPendingWitnessLocalState(ledgerDir: string): void {
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });
  const finalPath = join(paths.ledgerDir, PENDING_WITNESS_STATE_FILENAME);
  if (existsSync(finalPath)) {
    try {
      unlinkSync(finalPath);
    } catch {
      rmSync(finalPath, { force: true });
    }
  }
}

/**
 * 최신 봉인 주문서(`INTENT_SEALED`) 중 아직 증인 레코드가 고정되지 않았거나(`witnessState === undefined`),
 * 채널 승격(`local_only` → `external`) 또는 운영자 명시 재고정(`allowReanchorMissing === true`) 대상인
 * 다이제스트를 복원해 반환한다.
 * - `R2-n2`: 정산·봉인 직후 증인 레코드(`WITNESS_ANCHORED` / `WITNESS_MISSING`) 및 로컬 대기 파일(`pending-witness.json`)
 *   기록 직전에 프로세스가 비정상 종료되고, 이후 `targetExecDate` 정산(`settledExecDates`)이 선행된 희소 창에서도
 *   `witnessState === undefined`인 미고정 최신 주문서를 조기 탈락시키지 않고 누락 없이 복구한다.
 */
export function findUnanchoredLatestIntentDigest(params: {
  readonly records: readonly ForwardChainRecord[];
  readonly state: ReconstructedForwardChainState;
  readonly fallbackGitCommitSha: string;
  readonly savedPending: PendingWitnessLocalState | null;
  readonly forbiddenSecrets: readonly string[];
  readonly desiredWitnessKind: ForwardWitnessChannelKind;
  readonly allowReanchorMissing?: boolean;
}): {
  readonly intentRecord: ForwardChainRecord<'INTENT_SEALED'>;
  readonly digest: ForwardWitnessDigestPayload;
  readonly wasPreviouslyMissing: boolean;
} | null {
  const latestIntent = [...params.records]
    .reverse()
    .find(
      (r): r is ForwardChainRecord<'INTENT_SEALED'> => r.recordType === 'INTENT_SEALED',
    );
  if (!latestIntent) return null;

  const witnessState = params.state.witnessByIntentSeq.get(latestIntent.seq);
  const isUnrecordedCrashOnActiveWitnessChain =
    witnessState === undefined && params.state.witnessByIntentSeq.size > 0;
  if (
    !isUnrecordedCrashOnActiveWitnessChain &&
    params.state.settledExecDates.has(latestIntent.payload.targetExecDate) &&
    params.savedPending?.intentSeq !== latestIntent.seq &&
    params.allowReanchorMissing !== true
  ) {
    return null;
  }

  if (
    witnessState?.status === 'external_anchored' ||
    witnessState?.status === 'external_late_reanchored'
  ) {
    return null;
  }
  if (
    witnessState?.status === 'local_only' &&
    params.desiredWitnessKind === 'local_only'
  ) {
    return null;
  }
  if (
    witnessState?.status === 'missing' &&
    (params.allowReanchorMissing !== true || params.desiredWitnessKind !== 'external')
  ) {
    return null;
  }

  const matchingSettlement = [...params.records]
    .reverse()
    .find(
      (r): r is ForwardChainRecord<'SETTLEMENT_SEALED'> =>
        r.recordType === 'SETTLEMENT_SEALED' &&
        (r.payload as SettlementSealedPayload).execDate === latestIntent.payload.signalDate,
    );

  const commitSha =
    params.savedPending?.intentSeq === latestIntent.seq
      ? params.savedPending.gitCommitSha
      : params.fallbackGitCommitSha;

  const digest = buildSanitizedWitnessDigestPayload(
    {
      runId: latestIntent.runId,
      execDate: latestIntent.payload.signalDate,
      stepIndex: latestIntent.payload.stepIndex,
      configFreezeSha256: latestIntent.configFreezeSha256,
      inputBarsSnapshotSha256: latestIntent.payload.inputBarsSnapshotSha256,
      settlementRecordSha256: matchingSettlement?.recordSha256 ?? null,
      nextIntentRecordSha256: latestIntent.recordSha256,
      gitCommitSha: commitSha,
    },
    params.forbiddenSecrets,
  );

  return {
    intentRecord: latestIntent,
    digest,
    wasPreviouslyMissing: witnessState?.status === 'missing',
  };
}

const SIX_DIGIT_KRX_CODE_RE = /^\d{6}$/;

const KNOWN_COLLECTOR_SPEC_BY_CODE: ReadonlyMap<string, ForwardCollectorSymbolSpec> = (() => {
  const map = new Map<string, ForwardCollectorSymbolSpec>();
  for (const s of FROZEN_2022_TOP40_STOCK_SPECS) {
    map.set(s.code, Object.freeze({ code: s.code, name: s.name, instrumentKind: 'stock' }));
  }
  for (const s of FROZEN_FULL_1X_110_ETF_SPECS) {
    if (!map.has(s.code)) {
      map.set(s.code, Object.freeze({ code: s.code, name: s.name, instrumentKind: 'etf' }));
    }
  }
  for (const s of ALPHA_2024_2026_CANDIDATE_SPECS) {
    if (!map.has(s.code)) {
      const kind: ResearchInstrumentKind =
        s.instrumentKind ?? (s.tier === 'STOCK' ? 'stock' : 'etf');
      map.set(s.code, Object.freeze({ code: s.code, name: s.expectedName, instrumentKind: kind }));
    }
  }
  return map;
})();

function normalizeSixDigitKrxCode(rawCode: unknown): string | null {
  if (typeof rawCode !== 'string') return null;
  const trimmed = rawCode.trim();
  return SIX_DIGIT_KRX_CODE_RE.test(trimmed) ? trimmed : null;
}

export interface CollectExtraHeldSpecsOptions {
  /** 당일 봉인 예정(사전 검증 완료된) AI 트랙별 인텐트 맵(격리/스킵 시 null/undefined). */
  readonly aiAlphaIntents?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, Pick<ForwardAiAlphaTrackIntent, 'trackId' | 'targetWeights'>>>
  > | null;
  /** 당일 검증된 AI 스코어 스냅샷(목표 종목 및 종목명/트랙 메타 보강용, 격리/스킵 시 null/undefined). */
  readonly aiAlphaSnapshot?: AiAlphaLatestScoresSnapshotV1 | null;
  /** 로컬 이중 일봉 캐시(`dual-bars/<code>.json`)에서 기존 `instrumentKind`를 보조 조회할 원장 경로(선택). */
  readonly ledgerDir?: string;
}

/**
 * PR #512 M1: 동결 유니버스 외에 일일 이중 시세(`raw` + `adjusted`) 수집 및 `MN-4` 미검증 기업행위 탐지에
 * 반드시 포함해야 할 추가 종목 스펙을 결정론적·Null-Safe로 수집한다.
 *
 * 수집 대상(수량 > 0 또는 비중 > 0만 포함, 중복 제거 및 6자리 종목코드 정규화):
 * 1. 기준 8/10종 포지션(`state.portfolios5bp` / `state.portfolios10bp`)
 * 2. AI 그림자 원장 포지션(`state.aiAlphaPortfolios5bp` / `state.aiAlphaPortfolios10bp` — 트랙 E 보류·미등록 여부와 무관하게 잔존/이월 포지션 전수 포함)
 * 3. 전일 봉인 미정산 AI 인텐트(`state.latestUnsettledIntent.payload.aiAlphaIntents`) 목표 종목
 * 4. 당일 유효 AI 인텐트/스냅샷(`options.aiAlphaIntents` / `options.aiAlphaSnapshot`) 목표 종목(격리/미제공 시에도 기존 보유분 수집 유지)
 */
export function collectExtraHeldSpecsFromState(
  state: ReconstructedForwardChainState | null,
  options?: CollectExtraHeldSpecsOptions | null,
): ForwardCollectorSymbolSpec[] {
  const seen = new Map<string, ForwardCollectorSymbolSpec>();
  const snapshotMetaByCode = new Map<
    string,
    { readonly instrumentKind: ResearchInstrumentKind; readonly name: string }
  >();

  const snap = options?.aiAlphaSnapshot;
  if (snap && typeof snap === 'object') {
    const ingestScoreRows = (rows: unknown): void => {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const r = row as { code?: unknown; name?: unknown; track?: unknown };
        const code = normalizeSixDigitKrxCode(r.code);
        if (!code || snapshotMetaByCode.has(code)) continue;
        const kind: ResearchInstrumentKind = r.track === 'krx_etf_e' ? 'etf' : 'stock';
        const name =
          typeof r.name === 'string' && r.name.trim().length > 0 ? r.name.trim() : code;
        snapshotMetaByCode.set(code, { instrumentKind: kind, name });
      }
    };
    ingestScoreRows(snap.scores);
    if (snap.tracks && typeof snap.tracks === 'object') {
      for (const trackSnap of Object.values(snap.tracks)) {
        if (trackSnap && typeof trackSnap === 'object') {
          ingestScoreRows((trackSnap as { scores?: unknown }).scores);
        }
      }
    }
  }

  const resolveSpecForCode = (
    code: string,
    explicitKind?: ResearchInstrumentKind,
    trackHint?: string,
  ): ForwardCollectorSymbolSpec => {
    if (explicitKind === 'stock' || explicitKind === 'etf') {
      return {
        code,
        name: KNOWN_COLLECTOR_SPEC_BY_CODE.get(code)?.name ?? code,
        instrumentKind: explicitKind,
      };
    }
    const known = KNOWN_COLLECTOR_SPEC_BY_CODE.get(code);
    if (known) {
      return { code, name: known.name, instrumentKind: known.instrumentKind };
    }
    const snapMeta = snapshotMetaByCode.get(code);
    if (snapMeta) {
      return { code, name: snapMeta.name, instrumentKind: snapMeta.instrumentKind };
    }
    if (options?.ledgerDir && options.ledgerDir.trim().length > 0) {
      try {
        const cached = readDualSymbolBarCache(options.ledgerDir, code);
        if (cached && (cached.instrumentKind === 'stock' || cached.instrumentKind === 'etf')) {
          const cachedName =
            typeof cached.name === 'string' && cached.name.trim().length > 0
              ? cached.name.trim()
              : code;
          return { code, name: cachedName, instrumentKind: cached.instrumentKind };
        }
      } catch {
        // 캐시 경로 미생성·접근 불가 시 안전 폴백 유지
      }
    }
    const inferredKind: ResearchInstrumentKind =
      trackHint === 'krx_etf_e' ? 'etf' : 'stock';
    return {
      code,
      name: code,
      instrumentKind: inferredKind,
    };
  };

  const registerCode = (
    rawCode: unknown,
    explicitKind?: ResearchInstrumentKind,
    trackHint?: string,
  ): void => {
    const code = normalizeSixDigitKrxCode(rawCode);
    if (!code || seen.has(code)) return;
    seen.set(code, resolveSpecForCode(code, explicitKind, trackHint));
  };

  const ingestTargetWeightsMap = (weights: unknown, trackHint?: string): void => {
    if (!weights || typeof weights !== 'object' || Array.isArray(weights)) return;
    for (const [rawCode, rawWeight] of Object.entries(weights as Record<string, unknown>)) {
      if (typeof rawWeight === 'number' && Number.isFinite(rawWeight) && rawWeight > 0) {
        registerCode(rawCode, undefined, trackHint);
      }
    }
  };

  if (state) {
    // 1) 기준 8/10종 활성 보유 포지션 (qty > 0)
    for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
      for (const ledger of [state.portfolios5bp?.[pid], state.portfolios10bp?.[pid]]) {
        if (!ledger || !ledger.positions) continue;
        for (const [keyCode, pos] of Object.entries(ledger.positions)) {
          if (pos && Number.isFinite(pos.qty) && pos.qty > 0) {
            registerCode(pos.code ?? keyCode, pos.instrumentKind);
          }
        }
      }
    }

    // 2) AI 그림자 원장 활성 보유 포지션 (5bp / 10bp, 트랙 E 보류·이월 여부와 무관하게 전체 트랙 키 전수 수집)
    for (const aiMap of [state.aiAlphaPortfolios5bp, state.aiAlphaPortfolios10bp]) {
      if (!aiMap || typeof aiMap !== 'object') continue;
      for (const [trackKey, aiLedger] of Object.entries(aiMap)) {
        if (!aiLedger || !aiLedger.positions || typeof aiLedger.positions !== 'object') continue;
        for (const [keyCode, pos] of Object.entries(aiLedger.positions)) {
          if (pos && Number.isFinite(pos.qty) && pos.qty > 0) {
            registerCode(pos.code ?? keyCode, undefined, aiLedger.trackId ?? trackKey);
          }
        }
      }
    }

    // 3) 전일 봉인되어 당일 시가 정산 예정인 미결 AI 인텐트 목표 종목 (weight > 0)
    const pendingAiIntents = state.latestUnsettledIntent?.payload?.aiAlphaIntents;
    if (pendingAiIntents && typeof pendingAiIntents === 'object') {
      for (const [trackKey, intent] of Object.entries(pendingAiIntents)) {
        if (!intent || typeof intent !== 'object') continue;
        ingestTargetWeightsMap(intent.targetWeights, intent.trackId ?? trackKey);
      }
    }
  }

  // 4) 당일 봉인 예정 AI 인텐트 목표 종목 (weight > 0)
  const todayIntents = options?.aiAlphaIntents;
  if (todayIntents && typeof todayIntents === 'object') {
    for (const [trackKey, intent] of Object.entries(todayIntents)) {
      if (!intent || typeof intent !== 'object') continue;
      ingestTargetWeightsMap(intent.targetWeights, intent.trackId ?? trackKey);
    }
  }

  // 5) 당일 AI 스코어 스냅샷 직접 전달 시 목표 종목 (aiAlphaIntents 미전달 호출에서도 등록 트랙 또는 기본 트랙 S 기준으로 안전 수집)
  if (!todayIntents && snap && typeof snap === 'object') {
    const registeredIds = state?.frozenConfig?.aiAlphaTracks?.map((t) => t.trackId);
    const allowedSnapTracks = new Set<string>(
      registeredIds && registeredIds.length > 0
        ? registeredIds
        : DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS,
    );
    if (snap.tracks && typeof snap.tracks === 'object') {
      for (const [trackKey, trackSnap] of Object.entries(snap.tracks)) {
        if (!allowedSnapTracks.has(trackKey)) continue;
        if (!trackSnap || typeof trackSnap !== 'object') continue;
        ingestTargetWeightsMap(
          (trackSnap as { targetWeights?: unknown }).targetWeights,
          trackKey,
        );
      }
    }
    if (Array.isArray(snap.scores)) {
      for (const row of snap.scores) {
        if (!row || typeof row !== 'object') continue;
        const r = row as { code?: unknown; track?: unknown; targetWeight?: unknown };
        if (typeof r.track === 'string' && !allowedSnapTracks.has(r.track)) continue;
        if (
          typeof r.targetWeight === 'number' &&
          Number.isFinite(r.targetWeight) &&
          r.targetWeight > 0
        ) {
          registerCode(r.code, undefined, typeof r.track === 'string' ? r.track : undefined);
        }
      }
    }
  }

  return Array.from(seen.values()).sort((a, b) => compareAsciiLex(a.code, b.code));
}

// ============================================================================
// 메인 일일 배치 오케스트레이터 (`--bootstrap` / `--run` / `--retry-witness`)
// ============================================================================

export interface RunAlphaForwardPaperDailyOptions {
  readonly mode: 'bootstrap' | 'run' | 'retry-witness';
  readonly ledgerDir?: string;
  readonly backupDir?: string;
  readonly backupRetentionCount?: number;
  readonly kisLockFile?: string;
  readonly lockTimeoutMs?: number;
  readonly t0Date?: string;
  readonly evalDate?: string;
  readonly runId?: string;
  readonly pensionWhitelistFile?: string;
  readonly corporateActionsSqlitePath?: string;
  readonly configInput?: AlphaForwardPaperConfigInput;
  readonly exchangeNotice?: ExchangeNotice;
  readonly witnessMode?: 'disabled' | 'local-only' | 'github-issue-comment' | 'github-gist';
  readonly witnessUrl?: string;
  readonly witnessToken?: string;
  readonly forceHoldOnPendingDeadlineExceeded?: boolean;
  /** PR #508 M-4: AI Alpha 데이터 디렉터리(`GON_AI_ALPHA_DIR` 우선 오버라이드; 빈 문자열/공백/심링크 Fail-Closed). */
  readonly aiAlphaDir?: string;
  /** `INTENT_SEALED` 직후 `latest-scores.json` 원자적 출력 활성화 여부. */
  readonly emitLatestScores?: boolean;
  /** 사전 산출된 `ai-alpha-latest-scores/1` JSON 입력 파일 경로(심링크·비정규 파일 거부; 미지정 시 `FORWARD_AI_ALPHA_SCORES_FILE` 참조). */
  readonly aiAlphaScoresFile?: string;
  /** 프로그래밍 호출용 AI Alpha 최신 스코어 스냅샷(테스트/파이프라인 주입). */
  readonly aiAlphaScoresSnapshot?: AiAlphaLatestScoresSnapshotV1;
  /**
   * 18:15 전진검증 활성 AI Alpha 트랙 목록 (`item:783`: 미지정 시 기본값 `DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS` = `['krx_stock_s']` 단독).
   * 트랙 E(`krx_etf_e`) 또는 `dual_ab`는 명시적 opt-in(`--ai-alpha-tracks` 등) 시에만 허용된다.
   */
  readonly aiAlphaActiveTracks?: readonly ForwardAiAlphaTrackId[];
}

export interface RunAlphaForwardPaperDailyDeps {
  /** S3-MJ1 & S3-m2: 오직 프로그래밍 테스트 주입에만 허용되는 실시간 KST 시계 콜백 (CLI 플래그 노출 금지). */
  readonly nowKstFn?: () => string;
  readonly resolveKisCredentials?: () => Promise<KisCredentials>;
  readonly baseKisTransport?: typeof fetch;
  readonly witnessTransport?: WitnessTransport;
  readonly baseWitnessFetch?: typeof fetch;
  readonly kisSpacingMs?: number;
  readonly kisLockChunkSize?: number;
  readonly kisLockChunkYieldMs?: number;
  readonly onBetweenKisLockChunks?: (completedChunkIndex: number) => Promise<void> | void;
  readonly minWarmupBars?: number;
  readonly fullLookbackCalendarDays?: number;
  readonly incrementalOverlapCalendarDays?: number;
  readonly resolveGitCommitSha?: () => string;
  readonly acquireKisLock?: (params: {
    readonly lockPath: string;
    readonly timeoutMs: number;
  }) => Promise<AcquiredKisFlockHandle>;
  readonly acquireWriterLock?: (ledgerDir: string) => AcquiredLedgerWriterFlock;
  /** PR #512 §1-1: 상류 AI 스냅샷 격리/스킵 시 구조화 경고 로그 수신 콜백(미지정 시 JSON `console.warn`). */
  readonly onAiAlphaIsolationWarning?: (event: AiAlphaIsolationLogEvent) => void;
}

export type AiAlphaBatchSnapshotStatus =
  | 'not_configured'
  | 'sealed'
  | 'skipped_deadline_exceeded'
  | 'quarantined_date_mismatch'
  | 'quarantined_missing_or_invalid'
  | 'quarantined_config_mismatch'
  | 'quarantined_emit_failed';

export interface AiAlphaBatchIsolationReport {
  readonly status: AiAlphaBatchSnapshotStatus;
  readonly signalDate: string;
  readonly snapshotAsOfDate: string | null;
  readonly snapshotSha256: string | null;
  readonly reasonCode: string | null;
  readonly detail: string | null;
}

export interface AiAlphaIsolationLogEvent extends AiAlphaBatchIsolationReport {
  readonly event: 'ai_alpha_snapshot_quarantined';
  readonly mode: 'bootstrap' | 'run';
  readonly recordedAtKstIso: string;
}

export type ForwardBatchWitnessStatus =
  | 'disabled'
  | 'external_anchored'
  | 'external_late_reanchored'
  | 'local_only'
  | 'retry_deferred'
  | 'missing_expired'
  | 'not_applicable';

export interface AlphaForwardPaperDailyBatchResult {
  readonly ok: boolean;
  readonly exitCode: 0 | 1;
  readonly code: ForwardBatchOutcomeCode;
  readonly mode: 'bootstrap' | 'run' | 'retry-witness';
  readonly evalDate: string;
  readonly recordedAtKstIso: string;
  readonly ledgerDir: string;
  readonly kisHttpCallCounts: Readonly<Record<string, number>>;
  readonly kisTotalHttpCalls: number;
  readonly lockAcquisitionCount: number;
  readonly lastLockedInode: { readonly dev: number; readonly ino: number } | null;
  readonly resyncedCodes: readonly string[];
  readonly sealDeadlineExceeded: boolean;
  readonly witnessStatus: ForwardBatchWitnessStatus;
  readonly witnessReceipt: WitnessPublishReceipt | null;
  readonly consecutiveWitnessMissing: number;
  readonly lifecycleStatus: string;
  readonly backup: ForwardRollingBackupResult | null;
  readonly detail: string;
  /** `emitLatestScores` 활성 및 `INTENT_SEALED` 완료 시 원자 기록된 `latest-scores.json` 경로. */
  readonly aiAlphaLatestScoresPath?: string | null;
  /** PR #512 §1-1: AI Alpha 스냅샷 봉인/격리 상태 요약(AI 기능 활성 또는 트랙 등록 시 포함). */
  readonly aiAlphaIsolation?: AiAlphaBatchIsolationReport;
}

/**
 * PR #510 MJ-1: 스코어 스냅샷의 `asOfDate`가 봉인 `signalDate`와 정확히 일치하는지 Fail-Closed 검증한다.
 * 과거(`asOfDate < signalDate`) 및 미래(`asOfDate > signalDate`) 스냅샷을 모두 차단한다.
 */
export function assertAiAlphaSnapshotMatchesSignalDate(
  snapshot: AiAlphaLatestScoresSnapshotV1,
  signalDate: string,
): void {
  const validated = validateAiAlphaLatestScoresSnapshot(snapshot);
  if (validated.asOfDate !== signalDate) {
    const relation = validated.asOfDate < signalDate ? '과거(stale)' : '미래(look-ahead)';
    throw new ForwardDailyBatchError(
      'AI_ALPHA_SCORES_DATE_MISMATCH',
      `AI Alpha 스냅샷 asOfDate(${validated.asOfDate})가 봉인 signalDate(${signalDate})와 불일치합니다(${relation}).`,
    );
  }
}

/**
 * PR #510 MN-1: `aiAlphaTracks`가 실제 등록되어 체인에 `aiAlphaIntents`가 봉인된 경우에만 `ledgerRef`를 생성한다.
 * 미등록 체인이거나 인텐트 미봉인 시 `null`을 반환해 허위 체인 연결을 차단한다.
 */
export function buildLatestScoresLedgerRefForIntent(
  runId: string,
  intentRec: ForwardChainRecord<'INTENT_SEALED'> | null,
  aiTracksRegistered: boolean,
  snapshotAsOfDate?: string,
): AiAlphaLatestScoresLedgerRefV1 | null {
  if (!aiTracksRegistered || !intentRec || !intentRec.payload.aiAlphaIntents) {
    return null;
  }
  if (snapshotAsOfDate !== undefined && snapshotAsOfDate !== intentRec.payload.signalDate) {
    const relation =
      snapshotAsOfDate < intentRec.payload.signalDate ? '과거(stale)' : '미래(look-ahead)';
    throw new ForwardDailyBatchError(
      'AI_ALPHA_SCORES_DATE_MISMATCH',
      `latest-scores asOfDate(${snapshotAsOfDate})가 봉인 signalDate(${intentRec.payload.signalDate})와 불일치합니다(${relation}).`,
    );
  }
  return {
    runId,
    signalDate: intentRec.payload.signalDate,
    targetExecDate: intentRec.payload.targetExecDate,
    stepIndex: intentRec.payload.stepIndex,
    intentSealSha256: intentRec.recordSha256,
    inputBarsSnapshotSha256: intentRec.payload.inputBarsSnapshotSha256,
  };
}

const VALID_FORWARD_AI_TRACK_ID_SET: ReadonlySet<string> = new Set<string>(
  FORWARD_AI_ALPHA_TRACK_IDS,
);

/**
 * CLI `--ai-alpha-tracks` 또는 환경변수 `FORWARD_AI_ALPHA_TRACKS` 입력을 파싱·검증한다.
 * 미지정(`undefined`) 시 소유자 결정(`item:783`, 트랙 E 보류)에 따라 트랙 S 단독(`['krx_stock_s']`)을 기본 반환한다.
 */
export function parseForwardAiAlphaTrackIds(
  raw: string | readonly string[] | undefined,
): readonly ForwardAiAlphaTrackId[] {
  if (raw === undefined) {
    return DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS;
  }
  const tokens: string[] =
    typeof raw === 'string'
      ? raw.split(',').map((s) => s.trim())
      : Array.isArray(raw)
        ? raw.map((s) => (typeof s === 'string' ? s.trim() : String(s)))
        : [];
  if (tokens.length === 0 || tokens.some((t) => t.length === 0)) {
    throw new ForwardDailyBatchError(
      'AI_ALPHA_TRACKS_INVALID',
      'AI Alpha 활성 트랙 목록이 비어 있거나 공백 항목을 포함하고 있습니다.',
    );
  }
  const deduped: ForwardAiAlphaTrackId[] = [];
  const seen = new Set<ForwardAiAlphaTrackId>();
  for (const tok of tokens) {
    if (!VALID_FORWARD_AI_TRACK_ID_SET.has(tok)) {
      throw new ForwardDailyBatchError(
        'AI_ALPHA_TRACKS_INVALID',
        `허용되지 않은 AI Alpha 전진검증 트랙 식별자입니다('${tok}'; 허용: ${FORWARD_AI_ALPHA_TRACK_IDS.join(', ')}).`,
      );
    }
    const tid = tok as ForwardAiAlphaTrackId;
    if (!seen.has(tid)) {
      seen.add(tid);
      deduped.push(tid);
    }
  }
  return Object.freeze(deduped);
}

/**
 * 검증된 `ai-alpha-latest-scores/1` 스냅샷으로부터 부트스트랩 동결용 `ForwardAiAlphaTrackRegistration[]`을 도출한다.
 * - 기본 활성 트랙은 트랙 S 단독(`DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS` = `['krx_stock_s']`)이므로,
 *   스냅샷에 `krx_etf_e`나 `dual_ab`가 없어도 정상 도출되며 스냅샷에 `krx_etf_e`가 포함되어 있어도 기본 구성에서는 제외한다.
 */
export function deriveForwardAiAlphaTracksFromSnapshot(
  snapshot: AiAlphaLatestScoresSnapshotV1,
  activeTrackIds: readonly ForwardAiAlphaTrackId[] = DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS,
): readonly ForwardAiAlphaTrackRegistration[] {
  const validated = validateAiAlphaLatestScoresSnapshot(snapshot);
  const normalizedIds = parseForwardAiAlphaTrackIds(activeTrackIds);
  const registrations: ForwardAiAlphaTrackRegistration[] = [];

  for (const tid of normalizedIds) {
    const trackSnap = validated.tracks[tid];
    if (!trackSnap) {
      throw new ForwardDailyBatchError(
        'AI_ALPHA_TRACK_MISSING_IN_SNAPSHOT',
        `스냅샷에 요청된 활성 AI Alpha 트랙('${tid}') 엔트리가 존재하지 않습니다.`,
      );
    }
    registrations.push(
      Object.freeze({
        trackId: tid,
        portfolioId: trackSnap.portfolioId || FORWARD_AI_ALPHA_PORTFOLIO_IDS[tid],
        artifactId: trackSnap.artifactId,
        datasetDigest: trackSnap.datasetDigest,
        horizonDays: trackSnap.horizonDays,
        gate1Passed: trackSnap.gate1Passed,
        status: trackSnap.status,
        shadowOnly: true as const,
        ...(tid === 'dual_ab' ? { weightShareA: 0.5, weightShareB: 0.5 } : {}),
      }),
    );
  }

  return Object.freeze(registrations);
}

/**
 * 사전 산출된 `ai-alpha-latest-scores/1` 스냅샷에서 해시체인 봉인용 `ForwardAiAlphaTrackIntent` 맵을 추출한다.
 * `expectedSignalDate`가 전달되면 `asOfDate === expectedSignalDate` 불일치 시 `ForwardDailyBatchError`로 차단한다.
 * `activeTrackIds`가 전달되면 해당 활성 트랙만 추출한다.
 * PR #512 MN-1b: 스냅샷 전체 내용 해시(`snapshotSha256`)를 각 트랙 인텐트에 함께 기록한다.
 */
export function extractAiAlphaIntentsFromSnapshot(
  snapshot: AiAlphaLatestScoresSnapshotV1,
  expectedSignalDate?: string,
  activeTrackIds?: readonly ForwardAiAlphaTrackId[],
): Readonly<Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>> {
  const validated = validateAiAlphaLatestScoresSnapshot(snapshot);
  if (expectedSignalDate !== undefined) {
    assertAiAlphaSnapshotMatchesSignalDate(validated, expectedSignalDate);
  }
  const allowedSet =
    activeTrackIds !== undefined
      ? new Set<ForwardAiAlphaTrackId>(parseForwardAiAlphaTrackIds(activeTrackIds))
      : null;
  const snapshotSha256 = computeAiAlphaLatestScoresSnapshotSha256(validated);
  const out: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>> = {};
  for (const trackId of AI_ALPHA_FORWARD_TRACKS) {
    if (allowedSet && !allowedSet.has(trackId)) continue;
    const t = validated.tracks[trackId];
    if (!t) continue;
    out[trackId] = {
      trackId: t.trackId,
      portfolioId: t.portfolioId,
      artifactId: t.artifactId,
      datasetDigest: t.datasetDigest,
      status: t.status,
      gate1Passed: t.gate1Passed,
      shadowOnly: true,
      asOfDate: validated.asOfDate,
      snapshotSha256,
      targetWeights: t.targetWeights,
      regimeProbs: t.regimeProbs,
      regimeLabels: t.regimeLabels,
    };
  }
  return out;
}

/**
 * `ai-alpha-latest-scores/1` 입력 파일을 심링크·경로 유효성 검증 후 읽기 전용으로 로드·검증한다.
 */
export function loadAiAlphaLatestScoresInputFile(filePath: string): AiAlphaLatestScoresSnapshotV1 {
  const trimmed = filePath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    throw new ForwardDailyBatchError(
      'AI_ALPHA_SCORES_PATH_INVALID',
      'AI Alpha 스코어 입력 파일 경로가 유효하지 않습니다.',
    );
  }
  const abs = resolve(trimmed);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new ForwardDailyBatchError(
      'AI_ALPHA_SCORES_PATH_INVALID',
      `AI Alpha 스코어 입력 파일은 일반 파일이어야 합니다(${abs}).`,
    );
  }
  const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'));
  return validateAiAlphaLatestScoresSnapshot(parsed);
}

/**
 * PR #508 M-4 / PR #510 MN-2: 배치 옵션·환경변수(`GON_AI_ALPHA_DIR`)로부터 AI Alpha 루트 디렉터리를 Fail-Closed 해석한다.
 * - AI Alpha 기능(`aiAlphaTracks` 등록 또는 `aiAlphaDir`/`emitLatestScores`/`aiAlphaScoresFile`/`aiAlphaScoresSnapshot` 지정)이
 *   활성화된 경우에만 검증하며, 미사용 기존 8/10종 일일 배치는 `GON_AI_ALPHA_DIR=""`·심링크로 중단시키지 않는다.
 * - AI Alpha 활성화 시에는 빈 문자열/공백/심링크를 즉시 `AiAlphaStorePathError`로 거부한다.
 */
export function resolveBatchAiAlphaDir(
  options: Pick<
    RunAlphaForwardPaperDailyOptions,
    'aiAlphaDir' | 'emitLatestScores' | 'aiAlphaScoresFile' | 'aiAlphaScoresSnapshot' | 'configInput'
  >,
  envAiAlphaDir: string | undefined = process.env.GON_AI_ALPHA_DIR,
  hasRegisteredAiTracks = false,
): string | null {
  const needsAiAlpha =
    hasRegisteredAiTracks === true ||
    options.aiAlphaDir !== undefined ||
    options.emitLatestScores === true ||
    options.aiAlphaScoresFile !== undefined ||
    options.aiAlphaScoresSnapshot !== undefined ||
    (Array.isArray(options.configInput?.aiAlphaTracks) &&
      options.configInput.aiAlphaTracks.length > 0);
  if (!needsAiAlpha) return null;
  return resolveAiAlphaDirInput(options.aiAlphaDir, envAiAlphaDir);
}

function extractPrevAiSleeveWeightsFromRecords(
  records: readonly ForwardChainRecord[],
): DualAbHeldSleeveFallback {
  let stockWeights: Readonly<Record<string, number>> | undefined;
  let etfWeights: Readonly<Record<string, number>> | undefined;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (rec.recordType !== 'INTENT_SEALED') continue;
    const p = rec.payload as IntentSealedPayload;
    const ai = p.aiAlphaIntents;
    if (!ai) continue;
    if (stockWeights === undefined && ai.krx_stock_s && ai.krx_stock_s.targetWeights !== null) {
      stockWeights = ai.krx_stock_s.targetWeights;
    }
    if (etfWeights === undefined && ai.krx_etf_e && ai.krx_etf_e.targetWeights !== null) {
      etfWeights = ai.krx_etf_e.targetWeights;
    }
    if (stockWeights !== undefined && etfWeights !== undefined) break;
  }
  return {
    ...(stockWeights !== undefined ? { stockWeights } : {}),
    ...(etfWeights !== undefined ? { etfWeights } : {}),
  };
}

interface PreparedIsolatedAiAlphaSeal {
  readonly active: boolean;
  readonly resolvedAiAlphaDir: string | null;
  readonly validatedSnapshot: AiAlphaLatestScoresSnapshotV1 | null;
  readonly shouldEmitLatestScores: boolean;
  readonly aiAlphaIntents?: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>
  >;
  readonly aiAlphaAsOfDate?: string;
  readonly aiAlphaSnapshotSha256?: string;
  readonly aiAlphaQuarantineReason?: string;
  readonly report?: AiAlphaBatchIsolationReport;
}

/**
 * PR #512 §1-1: 상류 AI 스냅샷 누락·스키마 오류·날짜 불일치(`asOfDate !== signalDate`)·동결 아티팩트 불일치를
 * 기준 8/10종 봉인과 완전 분리(격리)한다.
 * - 격리 시 AI 트랙은 Fail-Closed(`targetWeights: null` + `aiAlphaQuarantineReason`)로만 기록되며,
 *   오래되거나 미래인 스냅샷으로 절대 봉인(Fail-Open)되지 않고 `latest-scores.json` 역참조도 기록하지 않는다.
 */
function prepareIsolatedAiAlphaSealForBatch(params: {
  readonly mode: 'bootstrap' | 'run';
  readonly options: RunAlphaForwardPaperDailyOptions;
  readonly evalDate: string;
  readonly recordedAtKstIso: string;
  readonly sealDeadlineExceeded: boolean;
  readonly registeredTracks: readonly FrozenForwardAiAlphaTrackRegistration[] | undefined;
  readonly prevRecords: readonly ForwardChainRecord[];
  readonly emitIsolationWarning: (event: AiAlphaIsolationLogEvent) => void;
  readonly preloadedSnapshotError?: unknown;
}): PreparedIsolatedAiAlphaSeal {
  const {
    mode,
    options,
    evalDate,
    recordedAtKstIso,
    sealDeadlineExceeded,
    registeredTracks,
    prevRecords,
    emitIsolationWarning,
    preloadedSnapshotError,
  } = params;
  const tracks = registeredTracks ?? [];
  const hasRegisteredAiTracks = tracks.length > 0;
  const hasExplicitSnapshotInput =
    options.aiAlphaScoresSnapshot !== undefined || options.aiAlphaScoresFile !== undefined;
  const needsAiAlpha =
    hasRegisteredAiTracks ||
    hasExplicitSnapshotInput ||
    options.emitLatestScores === true ||
    options.aiAlphaDir !== undefined;

  if (!needsAiAlpha) {
    return {
      active: false,
      resolvedAiAlphaDir: null,
      validatedSnapshot: null,
      shouldEmitLatestScores: false,
    };
  }

  if (sealDeadlineExceeded) {
    return {
      active: true,
      resolvedAiAlphaDir: null,
      validatedSnapshot: null,
      shouldEmitLatestScores: false,
      report: {
        status: 'skipped_deadline_exceeded',
        signalDate: evalDate,
        snapshotAsOfDate: null,
        snapshotSha256: null,
        reasonCode: 'SEAL_DEADLINE_EXCEEDED',
        detail: `봉인 마감(08:00 KST) 도과로 당일 주문서 및 AI 스냅샷 봉인을 생략했습니다(${evalDate}).`,
      },
    };
  }

  const quarantine = (
    status:
      | 'quarantined_date_mismatch'
      | 'quarantined_missing_or_invalid'
      | 'quarantined_config_mismatch',
    reasonCode: string,
    detail: string,
    snapshotAsOfDate: string | null = null,
    snapshotSha256: string | null = null,
  ): PreparedIsolatedAiAlphaSeal => {
    const report: AiAlphaBatchIsolationReport = {
      status,
      signalDate: evalDate,
      snapshotAsOfDate,
      snapshotSha256,
      reasonCode,
      detail,
    };
    emitIsolationWarning({
      event: 'ai_alpha_snapshot_quarantined',
      mode,
      recordedAtKstIso,
      ...report,
    });
    const quarantineReason = `${reasonCode}: ${detail}`;
    return {
      active: true,
      resolvedAiAlphaDir: null,
      validatedSnapshot: null,
      shouldEmitLatestScores: false,
      ...(hasRegisteredAiTracks ? { aiAlphaQuarantineReason: quarantineReason } : {}),
      report,
    };
  };

  let resolvedAiAlphaDir: string | null = null;
  try {
    resolvedAiAlphaDir = resolveBatchAiAlphaDir(
      options,
      process.env.GON_AI_ALPHA_DIR,
      hasRegisteredAiTracks,
    );
  } catch (err) {
    const code = (err as { code?: string } | null)?.code ?? 'UNSAFE_AI_ALPHA_PATH';
    const msg = err instanceof Error ? err.message : String(err);
    return quarantine('quarantined_missing_or_invalid', code, msg);
  }

  if (!hasExplicitSnapshotInput) {
    if (hasRegisteredAiTracks) {
      return quarantine(
        'quarantined_missing_or_invalid',
        'AI_ALPHA_SCORES_NOT_PROVIDED',
        `AI Alpha 트랙이 등록되어 있으나 평가일(${evalDate}) 스코어 스냅샷이 제공되지 않아 보유 유지로 격리합니다.`,
      );
    }
    return {
      active: true,
      resolvedAiAlphaDir,
      validatedSnapshot: null,
      shouldEmitLatestScores: false,
      report: {
        status: 'not_configured',
        signalDate: evalDate,
        snapshotAsOfDate: null,
        snapshotSha256: null,
        reasonCode: null,
        detail: null,
      },
    };
  }

  let validatedSnapshot: AiAlphaLatestScoresSnapshotV1;
  try {
    if (preloadedSnapshotError !== undefined && preloadedSnapshotError !== null) {
      throw preloadedSnapshotError;
    }
    validatedSnapshot =
      options.aiAlphaScoresSnapshot !== undefined
        ? validateAiAlphaLatestScoresSnapshot(options.aiAlphaScoresSnapshot)
        : loadAiAlphaLatestScoresInputFile(options.aiAlphaScoresFile!);
  } catch (err) {
    const code =
      err instanceof ForwardDailyBatchError
        ? err.code
        : (err as { name?: string } | null)?.name === 'ArtifactValidationError'
          ? 'AI_ALPHA_SCORES_SCHEMA_INVALID'
          : 'AI_ALPHA_SCORES_LOAD_FAILED';
    const msg = err instanceof Error ? err.message : String(err);
    return quarantine('quarantined_missing_or_invalid', code, msg);
  }

  try {
    assertAiAlphaSnapshotMatchesSignalDate(validatedSnapshot, evalDate);
  } catch (err) {
    const code =
      err instanceof ForwardDailyBatchError ? err.code : 'AI_ALPHA_SCORES_DATE_MISMATCH';
    const msg = err instanceof Error ? err.message : String(err);
    return quarantine('quarantined_date_mismatch', code, msg, validatedSnapshot.asOfDate);
  }

  const snapshotSha256 = computeAiAlphaLatestScoresSnapshotSha256(validatedSnapshot);
  const extractedIntents = extractAiAlphaIntentsFromSnapshot(
    validatedSnapshot,
    evalDate,
    options.aiAlphaActiveTracks,
  );
  const shouldEmitLatestScores = options.emitLatestScores === true || hasExplicitSnapshotInput;

  if (!hasRegisteredAiTracks) {
    return {
      active: true,
      resolvedAiAlphaDir,
      validatedSnapshot,
      shouldEmitLatestScores,
      report: {
        status: 'not_configured',
        signalDate: evalDate,
        snapshotAsOfDate: validatedSnapshot.asOfDate,
        snapshotSha256,
        reasonCode: null,
        detail: '동결 설정에 등록된 AI Alpha 트랙이 없어 기준 전략만 봉인합니다.',
      },
    };
  }

  // 등록된 동결 AI 트랙과의 계약 정합(artifactId, datasetDigest, dual_ab 편측 null) 사전 검증
  const regById = new Map<ForwardAiAlphaTrackId, FrozenForwardAiAlphaTrackRegistration>();
  for (const reg of tracks) {
    regById.set(reg.trackId, reg);
  }
  const filteredIntents: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>> = {};
  for (const tid of FORWARD_AI_ALPHA_TRACK_IDS) {
    const reg = regById.get(tid);
    const intent = extractedIntents[tid];
    if (!reg || !intent) continue;
    if (intent.artifactId !== reg.artifactId || intent.datasetDigest !== reg.datasetDigest) {
      return quarantine(
        'quarantined_config_mismatch',
        'AI_ALPHA_TRACK_CONFIG_MISMATCH',
        `AI Alpha 트랙(${tid}) 스냅샷의 artifactId/datasetDigest가 동결 설정과 불일치하여 격리합니다.`,
        validatedSnapshot.asOfDate,
        snapshotSha256,
      );
    }
    filteredIntents[tid] = intent;
  }

  if (Object.keys(filteredIntents).length === 0) {
    return quarantine(
      'quarantined_config_mismatch',
      'AI_ALPHA_TRACK_MISSING_IN_SNAPSHOT',
      `스냅샷에 등록된 AI Alpha 트랙(${tracks.map((t) => t.trackId).join(', ')}) 엔트리가 없어 격리합니다.`,
      validatedSnapshot.asOfDate,
      snapshotSha256,
    );
  }

  const dualReg = regById.get('dual_ab');
  if (dualReg && filteredIntents.dual_ab === undefined) {
    try {
      const prevSleeves = extractPrevAiSleeveWeightsFromRecords(prevRecords);
      buildDualAbTargetWeights(
        filteredIntents.krx_stock_s?.targetWeights ?? null,
        filteredIntents.krx_etf_e?.targetWeights ?? null,
        dualReg.weightShareA ?? 0.5,
        dualReg.weightShareB ?? 0.5,
        prevSleeves,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return quarantine(
        'quarantined_config_mismatch',
        'AI_ALPHA_DUAL_AB_ASYMMETRIC_HOLD',
        msg,
        validatedSnapshot.asOfDate,
        snapshotSha256,
      );
    }
  }

  return {
    active: true,
    resolvedAiAlphaDir,
    validatedSnapshot,
    shouldEmitLatestScores,
    aiAlphaIntents: filteredIntents,
    aiAlphaAsOfDate: validatedSnapshot.asOfDate,
    aiAlphaSnapshotSha256: snapshotSha256,
    report: {
      status: 'sealed',
      signalDate: evalDate,
      snapshotAsOfDate: validatedSnapshot.asOfDate,
      snapshotSha256,
      reasonCode: null,
      detail: null,
    },
  };
}

/**
 * PR #512 M1: KIS 이중 시세 수집(`collectDualUniverseBarsReadOnly`) 직전에 호출되어,
 * 당일 AI 스냅샷이 유효하고 `asOfDate === evalDate` 및 동결 설정과 정합할 때만 목표 종목 추출 입력을 반환한다.
 * 스냅샷 미제공·누락·스키마 오류·날짜 불일치 등 격리 대상일 때는 예외나 중복 경고 없이 `null`을 반환해(Fail-Closed · Null-Safe),
 * 기준 8/10종 및 기존 `aiAlphaPortfolios5bp/10bp` 보유 종목 수집이 절대 중단되지 않도록 보장한다.
 */
function previewValidAiAlphaTargetsForCollection(params: {
  readonly options: RunAlphaForwardPaperDailyOptions;
  readonly evalDate: string;
  readonly registeredTracks: readonly FrozenForwardAiAlphaTrackRegistration[] | undefined;
}): {
  readonly aiAlphaIntents: Readonly<
    Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>>
  >;
  readonly aiAlphaSnapshot: AiAlphaLatestScoresSnapshotV1;
} | null {
  const { options, evalDate, registeredTracks } = params;
  const tracks = registeredTracks ?? [];
  if (tracks.length === 0) return null;
  if (options.aiAlphaScoresSnapshot === undefined && options.aiAlphaScoresFile === undefined) {
    return null;
  }

  let validatedSnapshot: AiAlphaLatestScoresSnapshotV1;
  try {
    validatedSnapshot =
      options.aiAlphaScoresSnapshot !== undefined
        ? validateAiAlphaLatestScoresSnapshot(options.aiAlphaScoresSnapshot)
        : loadAiAlphaLatestScoresInputFile(options.aiAlphaScoresFile!);
    assertAiAlphaSnapshotMatchesSignalDate(validatedSnapshot, evalDate);
  } catch {
    return null;
  }

  const extractedIntents = extractAiAlphaIntentsFromSnapshot(
    validatedSnapshot,
    evalDate,
    options.aiAlphaActiveTracks,
  );
  const regById = new Map<ForwardAiAlphaTrackId, FrozenForwardAiAlphaTrackRegistration>();
  for (const reg of tracks) {
    regById.set(reg.trackId, reg);
  }
  const filteredIntents: Partial<Record<ForwardAiAlphaTrackId, ForwardAiAlphaTrackIntent>> = {};
  for (const tid of FORWARD_AI_ALPHA_TRACK_IDS) {
    const reg = regById.get(tid);
    const intent = extractedIntents[tid];
    if (!reg || !intent) continue;
    if (intent.artifactId !== reg.artifactId || intent.datasetDigest !== reg.datasetDigest) {
      return null;
    }
    filteredIntents[tid] = intent;
  }
  if (Object.keys(filteredIntents).length === 0) {
    return null;
  }
  return {
    aiAlphaIntents: filteredIntents,
    aiAlphaSnapshot: validatedSnapshot,
  };
}

/**
 * 모의 전진 검증 Slice 3 장후 일일 배치 오케스트레이터를 실행한다.
 */
export async function runAlphaForwardPaperDailyBatch(
  rawOptions: RunAlphaForwardPaperDailyOptions,
  deps: RunAlphaForwardPaperDailyDeps = {},
): Promise<AlphaForwardPaperDailyBatchResult> {
  const envScoresFile = process.env.FORWARD_AI_ALPHA_SCORES_FILE?.trim();
  const envActiveTracksRaw = process.env.FORWARD_AI_ALPHA_TRACKS?.trim();
  const hasExplicitCallerAiTracksOption = rawOptions.aiAlphaActiveTracks !== undefined;
  // R2 m2 & m3:
  // - FORWARD_AI_ALPHA_TRACKS 환경변수는 --bootstrap 기본 트랙 도출 시에만 지연 파싱하여,
  //   AI 미사용 기준 8/10종 배치가 환경변수 오타로 중단되거나 기동결 3트랙 원장의 --run이 무단 축소·격리되는 것을 차단한다.
  const options: RunAlphaForwardPaperDailyOptions = {
    ...rawOptions,
    ...(rawOptions.aiAlphaScoresFile === undefined && envScoresFile
      ? { aiAlphaScoresFile: envScoresFile }
      : {}),
    ...(hasExplicitCallerAiTracksOption
      ? { aiAlphaActiveTracks: parseForwardAiAlphaTrackIds(rawOptions.aiAlphaActiveTracks) }
      : {}),
  };

  // R2 m1: 시세 수집 전 프리뷰와 수집 후 봉인 간 디스크 스코어 파일 TOCTOU를 막기 위해 파일 입력을 단 1회만 읽어 고정한다.
  const pinSnapshotInputOnce = (
    baseOpts: RunAlphaForwardPaperDailyOptions,
  ): {
    readonly pinnedOptions: RunAlphaForwardPaperDailyOptions;
    readonly preloadError: unknown;
  } => {
    if (baseOpts.aiAlphaScoresSnapshot !== undefined || baseOpts.aiAlphaScoresFile === undefined) {
      return { pinnedOptions: baseOpts, preloadError: null };
    }
    try {
      const loaded = loadAiAlphaLatestScoresInputFile(baseOpts.aiAlphaScoresFile);
      return {
        pinnedOptions: { ...baseOpts, aiAlphaScoresSnapshot: loaded },
        preloadError: null,
      };
    } catch (err) {
      return { pinnedOptions: baseOpts, preloadError: err };
    }
  };
  const ledgerDir = resolve(
    options.ledgerDir && options.ledgerDir.trim().length > 0
      ? options.ledgerDir.trim()
      : process.env.FORWARD_PAPER_LEDGER_DIR?.trim() ||
          resolveDefaultForwardPaperLedgerDir(),
  );
  const kisLockPath = options.kisLockFile?.trim() || DEFAULT_KIS_FLOCK_PATH;
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_KIS_FLOCK_TIMEOUT_MS;
  const nowKstFn = deps.nowKstFn ?? (() => formatSystemNowAsKstIso());
  const readNowKst = () => parseIsoTimestampToKst(nowKstFn());
  const emitAiIsolationWarning =
    deps.onAiAlphaIsolationWarning ??
    ((event: AiAlphaIsolationLogEvent) => {
      console.warn(JSON.stringify(event));
    });

  const emitLatestScoresForPreparedSeal = (
    prepared: PreparedIsolatedAiAlphaSeal,
    mode: 'bootstrap' | 'run',
    recordedAtKstIso: string,
    runId: string,
    intentRec: ForwardChainRecord<'INTENT_SEALED'> | null,
    aiTracksRegistered: boolean,
  ): {
    readonly filePath: string | null;
    readonly report?: AiAlphaBatchIsolationReport;
  } => {
    if (
      !prepared.shouldEmitLatestScores ||
      !prepared.validatedSnapshot ||
      !prepared.resolvedAiAlphaDir
    ) {
      return { filePath: null, report: prepared.report };
    }
    try {
      const ledgerRef = buildLatestScoresLedgerRefForIntent(
        runId,
        intentRec,
        aiTracksRegistered,
        prepared.validatedSnapshot.asOfDate,
      );
      const written = writeAiAlphaLatestScoresAtomic(prepared.resolvedAiAlphaDir, {
        ...prepared.validatedSnapshot,
        ledgerRef,
      });
      if (aiTracksRegistered && ledgerRef !== null) {
        const diskCheck = verifyAiAlphaLatestScoresAgainstForwardChain({
          ledgerDir,
          latestScoresFilePath: written.filePath,
        });
        if (!diskCheck.valid) {
          throw new ForwardDailyBatchError(
            diskCheck.errorCode ?? 'LATEST_SCORES_SNAPSHOT_SHA256_MISMATCH',
            diskCheck.detail,
          );
        }
      }
      return { filePath: written.filePath, report: prepared.report };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failReport: AiAlphaBatchIsolationReport = {
        status: 'quarantined_emit_failed',
        signalDate: intentRec?.payload.signalDate ?? prepared.validatedSnapshot.asOfDate,
        snapshotAsOfDate: prepared.validatedSnapshot.asOfDate,
        snapshotSha256: prepared.aiAlphaSnapshotSha256 ?? null,
        reasonCode: 'AI_ALPHA_LATEST_SCORES_EMIT_FAILED',
        detail: msg,
      };
      emitAiIsolationWarning({
        event: 'ai_alpha_snapshot_quarantined',
        mode,
        recordedAtKstIso,
        ...failReport,
      });
      return { filePath: null, report: failReport };
    }
  };

  const entryKst = readNowKst();
  const explicitTargetDate =
    options.mode === 'bootstrap' ? options.t0Date : options.evalDate;
  if (
    options.mode === 'bootstrap' &&
    (!options.t0Date || options.t0Date.trim().length === 0)
  ) {
    throw new ForwardDailyBatchError(
      'INVALID_PENSION_WHITELIST',
      '--bootstrap 모드에는 --t0 <YYYY-MM-DD> 기준 거래일 지정이 필수입니다.',
    );
  }

  // 1) 시간·달력 Fail-Closed 가드 (KIS 호출·잠금 및 원장 디렉터리 생성 0건 선검증)
  const timeGuard = evaluateForwardPaperBatchTimeGuard({
    todayKst: entryKst.todayKst,
    nowKstMinutes: entryKst.nowKstMinutes,
    explicitEvalDate: explicitTargetDate,
    exchangeNotice: options.exchangeNotice,
    mode: options.mode,
  });

  if (!timeGuard.allowed) {
    const outcomeCode: ForwardBatchOutcomeCode =
      timeGuard.code === 'SKIPPED_NON_TRADING_DAY'
        ? 'SKIPPED_NON_TRADING_DAY'
        : timeGuard.code === 'UNVERIFIED_KRX_SESSION_HOURS'
          ? 'UNVERIFIED_KRX_SESSION_HOURS'
          : 'PRE_CLOSE_SETTLEMENT_FORBIDDEN';
    return {
      ok: timeGuard.exitCode === 0,
      exitCode: timeGuard.exitCode,
      code: outcomeCode,
      mode: options.mode,
      evalDate: timeGuard.evalDate,
      recordedAtKstIso: entryKst.normalizedKstIso,
      ledgerDir,
      kisHttpCallCounts: {},
      kisTotalHttpCalls: 0,
      lockAcquisitionCount: 0,
      lastLockedInode: null,
      resyncedCodes: [],
      sealDeadlineExceeded: false,
      witnessStatus: 'not_applicable',
      witnessReceipt: null,
      consecutiveWitnessMissing: 0,
      lifecycleStatus: 'untouched',
      backup: null,
      detail: timeGuard.detail,
    };
  }

  const evalDate = timeGuard.evalDate;
  const paths = resolveSafeForwardLedgerPaths(ledgerDir, { ensureDir: false });

  // 미초기화 원장에 대한 --run / --retry-witness 호출은 디렉터리·.writer.lock 생성 없이 즉시 거부
  if (options.mode !== 'bootstrap' && !existsSync(paths.chainPath)) {
    return {
      ok: false,
      exitCode: 1,
      code: 'RUN_NOT_BOOTSTRAPPED',
      mode: options.mode,
      evalDate,
      recordedAtKstIso: entryKst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts: {},
      kisTotalHttpCalls: 0,
      lockAcquisitionCount: 0,
      lastLockedInode: null,
      resyncedCodes: [],
      sealDeadlineExceeded: false,
      witnessStatus: 'not_applicable',
      witnessReceipt: null,
      consecutiveWitnessMissing: 0,
      lifecycleStatus: 'empty',
      backup: null,
      detail: `원장('${paths.ledgerDir}')이 아직 부트스트랩되지 않았습니다(--bootstrap --t0 <YYYY-MM-DD> 선행 필요).`,
    };
  }

  // --bootstrap의 연금 화이트리스트 파일 사전 검증 (오류 시 원장 디렉터리 미생성 유지)
  let bootstrapWhitelistCodes: readonly string[] | undefined;
  if (
    options.mode === 'bootstrap' &&
    options.pensionWhitelistFile &&
    options.pensionWhitelistFile.trim().length > 0
  ) {
    let wlPath: string;
    try {
      wlPath = assertNoSymlinkInLockPath(options.pensionWhitelistFile.trim());
    } catch (symErr) {
      return {
        ok: false,
        exitCode: 1,
        code: 'INVALID_PENSION_WHITELIST',
        mode: 'bootstrap',
        evalDate,
        recordedAtKstIso: entryKst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        sealDeadlineExceeded: false,
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing: 0,
        lifecycleStatus: 'empty',
        backup: null,
        detail: symErr instanceof Error ? symErr.message : String(symErr),
      };
    }
    const noFollow =
      typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    const nonBlock =
      typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
    let wlFd: number | null = null;
    try {
      const wlLst = lstatSync(wlPath);
      if (wlLst.isSymbolicLink() || !wlLst.isFile() || wlLst.size > 4 * 1024 * 1024) {
        throw new Error(
          `연금 화이트리스트 파일('${wlPath}')이 유효한 일반 파일(<=4MiB)이 아닙니다.`,
        );
      }
      wlFd = openSync(wlPath, fsConstants.O_RDONLY | noFollow | nonBlock);
      const wlFst = fstatSync(wlFd);
      if (!wlFst.isFile() || wlFst.ino !== wlLst.ino || wlFst.size > 4 * 1024 * 1024) {
        throw new Error(`연금 화이트리스트 파일('${wlPath}') 디스크립터 검증에 실패했습니다.`);
      }
      const wlText = readFileSync(wlFd, 'utf8');
      bootstrapWhitelistCodes = parseAndValidatePensionWhitelistText(wlText);
    } catch (wlErr) {
      return {
        ok: false,
        exitCode: 1,
        code: 'INVALID_PENSION_WHITELIST',
        mode: 'bootstrap',
        evalDate,
        recordedAtKstIso: entryKst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        sealDeadlineExceeded: false,
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing: 0,
        lifecycleStatus: 'empty',
        backup: null,
        detail: wlErr instanceof Error ? wlErr.message : String(wlErr),
      };
    } finally {
      if (wlFd !== null) {
        try {
          closeSync(wlFd);
        } catch {
          // ignore
        }
      }
    }
  }

  // 외부 증인 어댑터 구성 (KIS transport와 물리 분리, 원장 잠금 전 유효성 선검증)
  const effectiveWitnessMode =
    options.witnessMode ??
    (process.env.FORWARD_WITNESS_MODE?.trim() as
      | 'disabled'
      | 'local-only'
      | 'github-issue-comment'
      | 'github-gist'
      | undefined) ??
    'disabled';
  const effectiveWitnessToken =
    options.witnessToken ?? process.env.FORWARD_WITNESS_GITHUB_TOKEN ?? '';
  const witnessTransport: WitnessTransport =
    deps.witnessTransport ??
    createWitnessTransport({
      mode: effectiveWitnessMode,
      targetUrl: options.witnessUrl ?? process.env.FORWARD_WITNESS_API_URL,
      authToken: effectiveWitnessToken,
      baseFetch: deps.baseWitnessFetch,
      nowIsoFn: () => readNowKst().normalizedKstIso,
    });
  const witnessEnabled = witnessTransport.mode !== 'disabled';
  const witnessChannelKind: ForwardWitnessChannelKind =
    witnessTransport.mode === 'local-only' ? 'local_only' : 'external';

  // S3-m5: 원장 단일 기록자 배타 잠금(`paper-forward/.writer.lock`, `flock -n`) 획득
  const acquireWriter =
    deps.acquireWriterLock ?? acquireNonBlockingLedgerWriterFlockSync;
  let writerLock: AcquiredLedgerWriterFlock;
  try {
    writerLock = acquireWriter(paths.ledgerDir);
  } catch (err) {
    if (err instanceof ForwardLedgerWriterBusyError) {
      return {
        ok: false,
        exitCode: 1,
        code: 'LEDGER_WRITER_BUSY',
        mode: options.mode,
        evalDate,
        recordedAtKstIso: readNowKst().normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        sealDeadlineExceeded: false,
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing: 0,
        lifecycleStatus: 'writer_busy',
        backup: null,
        detail: err.message,
      };
    }
    throw err;
  }

  try {
    const gitCommitSha = (deps.resolveGitCommitSha ?? (() => resolveForwardGitCommitSha()))();
    const acquireKisLockFn =
      deps.acquireKisLock ??
      ((p: { readonly lockPath: string; readonly timeoutMs: number }) =>
        acquireExclusiveKisFlock(p));

    const runSnapshotAndBackup = (snapshotDate: string): ForwardRollingBackupResult => {
      const backupKst = readNowKst();
      rebuildForwardPaperSqliteView(paths.ledgerDir);
      return createForwardPaperRollingBackup({
        ledgerDir: paths.ledgerDir,
        snapshotDate,
        createdAtIso: backupKst.normalizedKstIso,
        backupRootDir: options.backupDir,
        retentionCount:
          options.backupRetentionCount ?? DEFAULT_FORWARD_BACKUP_RETENTION_COUNT,
      });
    };

    // ========================================================================
    // A. `--bootstrap --t0 <YYYY-MM-DD>` 초기 사전 등록 봉인
    // ========================================================================
    if (options.mode === 'bootstrap') {
      const existingReport = verifyForwardPaperChain(paths.ledgerDir);
      if (!existingReport.valid) {
        throw new ForwardPaperError(
          existingReport.errorCode ?? 'HASH_TAMPER_DETECTED',
          existingReport.detail,
        );
      }
      if (existingReport.recordCount > 0) {
        return {
          ok: false,
          exitCode: 1,
          code: 'ALREADY_BOOTSTRAPPED',
          mode: 'bootstrap',
          evalDate,
          recordedAtKstIso: readNowKst().normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
          sealDeadlineExceeded: false,
          witnessStatus: 'not_applicable',
          witnessReceipt: null,
          consecutiveWitnessMissing:
            existingReport.state?.consecutiveWitnessMissing ?? 0,
          lifecycleStatus: existingReport.state?.status ?? 'active',
          backup: null,
          detail: `원장('${paths.ledgerDir}')이 이미 부트스트랩되어 있습니다(records=${existingReport.recordCount}).`,
        };
      }

      const bootPinned = pinSnapshotInputOnce(options);
      const bootEffectiveOptions = bootPinned.pinnedOptions;
      const hasExplicitBootSnapshot =
        bootEffectiveOptions.aiAlphaScoresSnapshot !== undefined ||
        bootEffectiveOptions.aiAlphaScoresFile !== undefined;
      let autoDerivedBootAiTracks: readonly ForwardAiAlphaTrackRegistration[] | undefined;
      if (
        bootEffectiveOptions.configInput?.aiAlphaTracks === undefined &&
        (hasExplicitBootSnapshot || hasExplicitCallerAiTracksOption)
      ) {
        if (!hasExplicitBootSnapshot) {
          throw new ForwardDailyBatchError(
            'AI_ALPHA_SCORES_NOT_PROVIDED',
            'AI Alpha 트랙 기본 구성 부트스트랩에는 --ai-alpha-scores-file(또는 configInput.aiAlphaTracks)이 필요합니다.',
          );
        }
        if (bootPinned.preloadError !== null) {
          throw bootPinned.preloadError;
        }
        const bootSnap = validateAiAlphaLatestScoresSnapshot(
          bootEffectiveOptions.aiAlphaScoresSnapshot!,
        );
        assertAiAlphaSnapshotMatchesSignalDate(bootSnap, evalDate);
        const bootActiveTrackIds =
          bootEffectiveOptions.aiAlphaActiveTracks ??
          (envActiveTracksRaw
            ? parseForwardAiAlphaTrackIds(envActiveTracksRaw)
            : DEFAULT_FORWARD_AI_ALPHA_ACTIVE_TRACK_IDS);
        autoDerivedBootAiTracks = deriveForwardAiAlphaTracksFromSnapshot(
          bootSnap,
          bootActiveTrackIds,
        );
      }

      const mergedConfigInput: AlphaForwardPaperConfigInput = {
        ...bootEffectiveOptions.configInput,
        ...(bootstrapWhitelistCodes !== undefined
          ? { pensionEligibleWhitelist: bootstrapWhitelistCodes }
          : {}),
        ...(autoDerivedBootAiTracks !== undefined
          ? { aiAlphaTracks: autoDerivedBootAiTracks }
          : {}),
      };
      const previewFrozen = freezeAlphaForwardPaperConfig(mergedConfigInput).config;
      const bootAiTargetPreview =
        bootPinned.preloadError !== null
          ? null
          : previewValidAiAlphaTargetsForCollection({
              options: bootEffectiveOptions,
              evalDate,
              registeredTracks: previewFrozen.aiAlphaTracks,
            });
      const bootExtraSpecs = collectExtraHeldSpecsFromState(null, {
        ...(bootAiTargetPreview ?? {}),
        ledgerDir: paths.ledgerDir,
      });
      const universeSpecs = resolveForwardCollectorUniverseSpecs(previewFrozen, bootExtraSpecs);

      const creds = await (deps.resolveKisCredentials ?? resolveReadOnlyKisCredentials)();
      let collected: DualBarCollectionReport;
      let partialLocks = 0;
      let partialInode: { readonly dev: number; readonly ino: number } | null = null;
      try {
        collected = await collectDualUniverseBarsReadOnly({
          ledgerDir: paths.ledgerDir,
          evalDate,
          universeSpecs,
          credentials: creds,
          baseKisTransport: deps.baseKisTransport,
          kisSpacingMs: deps.kisSpacingMs,
          minWarmupBars: deps.minWarmupBars,
          fullLookbackCalendarDays: deps.fullLookbackCalendarDays,
          incrementalOverlapCalendarDays: deps.incrementalOverlapCalendarDays,
          symbolChunkSize: deps.kisLockChunkSize,
          chunkYieldMs: deps.kisLockChunkYieldMs,
          onBetweenChunks: deps.onBetweenKisLockChunks,
          acquireChunkLock: async () => {
            const h = await acquireKisLockFn({
              lockPath: kisLockPath,
              timeoutMs: lockTimeoutMs,
            });
            partialLocks += 1;
            partialInode = { dev: h.dev, ino: h.ino };
            return h;
          },
        });
      } catch (err) {
        if (
          err instanceof ForwardDailyBatchError &&
          err.code === 'KIS_LOCK_TIMEOUT_RETRY_LATER'
        ) {
          return {
            ok: false,
            exitCode: 1,
            code: 'KIS_LOCK_TIMEOUT_RETRY_LATER',
            mode: 'bootstrap',
            evalDate,
            recordedAtKstIso: readNowKst().normalizedKstIso,
            ledgerDir: paths.ledgerDir,
            kisHttpCallCounts: {},
            kisTotalHttpCalls: 0,
            lockAcquisitionCount: partialLocks,
            lastLockedInode: partialInode,
            resyncedCodes: [],
            sealDeadlineExceeded: false,
            witnessStatus: 'not_applicable',
            witnessReceipt: null,
            consecutiveWitnessMissing: 0,
            lifecycleStatus: 'empty',
            backup: null,
            detail: err.message,
          };
        }
        throw err;
      }

      const kisTotalCalls = Object.values(collected.httpCallCounts).reduce(
        (a, b) => a + b,
        0,
      );

      // S3-m2: 수집 완료 직후 실제 시계를 재측정하여 T_1 08:00 봉인 마감 도과 여부 확인
      const preSealKst = readNowKst();
      if (
        hasSettlementSealDeadlineExpired({
          evalDate,
          todayKst: preSealKst.todayKst,
          nowKstMinutes: preSealKst.nowKstMinutes,
        })
      ) {
        return {
          ok: false,
          exitCode: 1,
          code: 'PRE_CLOSE_SETTLEMENT_FORBIDDEN',
          mode: 'bootstrap',
          evalDate,
          recordedAtKstIso: preSealKst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: collected.httpCallCounts,
          kisTotalHttpCalls: kisTotalCalls,
          lockAcquisitionCount: collected.lockAcquisitionCount,
          lastLockedInode: collected.lastLockedInode,
          resyncedCodes: collected.resyncedCodes,
          sealDeadlineExceeded: true,
          witnessStatus: 'not_applicable',
          witnessReceipt: null,
          consecutiveWitnessMissing: 0,
          lifecycleStatus: 'empty',
          backup: null,
          detail: `T_0(${evalDate}) 시세 수집 완료 시점(${preSealKst.normalizedKstIso})에 이미 익일 봉인 마감(08:00 KST)이 경과하여 부트스트랩을 거부했습니다.`,
        };
      }

      const corporateActions = loadMergedForwardCorporateActionsReadOnly({
        ledgerDir: paths.ledgerDir,
        corporateActionsSqlitePath: options.corporateActionsSqlitePath,
      });

      const bootFrozenPreview = freezeAlphaForwardPaperConfig(mergedConfigInput).config;
      const bootHasAiTracks = Boolean(bootFrozenPreview.aiAlphaTracks?.length);
      const bootPreparedAi = prepareIsolatedAiAlphaSealForBatch({
        mode: 'bootstrap',
        options: bootEffectiveOptions,
        evalDate,
        recordedAtKstIso: preSealKst.normalizedKstIso,
        sealDeadlineExceeded: false,
        registeredTracks: bootFrozenPreview.aiAlphaTracks,
        prevRecords: [],
        emitIsolationWarning: emitAiIsolationWarning,
        preloadedSnapshotError: bootPinned.preloadError,
      });
      const boot = bootstrapForwardPaperRun({
        ledgerDir: paths.ledgerDir,
        runId: options.runId ?? 'alpha-ab-v1-forward-paper',
        startedDate: evalDate,
        recordedAtIso: preSealKst.normalizedKstIso,
        configInput: mergedConfigInput,
        initialSymbolsByCode: collected.symbolsByCode,
        corporateActions,
        exchangeNotice: options.exchangeNotice,
        ...(bootPreparedAi.aiAlphaIntents
          ? {
              aiAlphaIntents: bootPreparedAi.aiAlphaIntents,
              aiAlphaAsOfDate: bootPreparedAi.aiAlphaAsOfDate,
              aiAlphaSnapshotSha256: bootPreparedAi.aiAlphaSnapshotSha256,
            }
          : bootPreparedAi.aiAlphaQuarantineReason
            ? { aiAlphaQuarantineReason: bootPreparedAi.aiAlphaQuarantineReason }
            : {}),
      });

      let witnessStatus: ForwardBatchWitnessStatus = witnessEnabled
        ? 'retry_deferred'
        : 'disabled';
      let witnessReceipt: WitnessPublishReceipt | null = null;

      if (witnessEnabled && boot.initialIntentRecord) {
        const t0Intent = boot.initialIntentRecord;
        const preWitnessKst = readNowKst();
        const forbiddenSecrets = [
          creds.key,
          creds.secret,
          creds.account,
          effectiveWitnessToken,
        ];
        const digest = buildSanitizedWitnessDigestPayload(
          {
            runId: boot.runId,
            execDate: evalDate,
            stepIndex: t0Intent.payload.stepIndex,
            configFreezeSha256: boot.configFreezeSha256,
            inputBarsSnapshotSha256: t0Intent.payload.inputBarsSnapshotSha256,
            settlementRecordSha256: null,
            nextIntentRecordSha256: t0Intent.recordSha256,
            gitCommitSha,
          },
          forbiddenSecrets,
        );

        // R2-n2: T_0 봉인 직후 증인 게시·기록 도중 비정상 종료되더라도 미고정 주문서를 추적할 수 있도록 선행 기록
        writePendingWitnessLocalState(paths.ledgerDir, {
          intentSeq: t0Intent.seq,
          gitCommitSha,
          lastFailureReason: 'WITNESS_ANCHOR_IN_PROGRESS',
          lastAttemptAtIso: preWitnessKst.normalizedKstIso,
        });

        if (
          witnessChannelKind === 'external' &&
          hasWitnessDeadlineExpired({
            targetExecDate: t0Intent.payload.targetExecDate,
            todayKst: preWitnessKst.todayKst,
            nowKstMinutes: preWitnessKst.nowKstMinutes,
          })
        ) {
          recordForwardWitnessResult({
            ledgerDir: paths.ledgerDir,
            recordedAtIso: preWitnessKst.normalizedKstIso,
            intentSeq: t0Intent.seq,
            outcome: {
              status: 'missing',
              failureReason: `T_0 증인 게시 시점(${preWitnessKst.normalizedKstIso})이 마감(${t0Intent.payload.targetExecDate} 08:30 KST)을 초과함`,
            },
          });
          clearPendingWitnessLocalState(paths.ledgerDir);
          witnessStatus = 'missing_expired';
        } else {
          try {
            const receipt = await witnessTransport.publish(digest);
            const postWitnessKst = readNowKst();
            appendForwardWitnessReceipt(paths.ledgerDir, {
              witnessReceiptId: receipt.witnessReceiptId,
              publishedAtIso: receipt.publishedAtIso,
              targetUrl: receipt.targetUrl,
              intentSeq: t0Intent.seq,
              intentSealSha256: t0Intent.recordSha256,
              signalDate: t0Intent.payload.signalDate,
              targetExecDate: t0Intent.payload.targetExecDate,
              digest,
              witnessKind: witnessChannelKind,
              lateReanchored: false,
            });
            recordForwardWitnessResult({
              ledgerDir: paths.ledgerDir,
              recordedAtIso: postWitnessKst.normalizedKstIso,
              intentSeq: t0Intent.seq,
              outcome: {
                status: 'anchored',
                witnessReceiptId: receipt.witnessReceiptId,
                witnessKind: witnessChannelKind,
                lateReanchored: false,
              },
            });
            clearPendingWitnessLocalState(paths.ledgerDir);
            witnessStatus =
              witnessChannelKind === 'local_only' ? 'local_only' : 'external_anchored';
            witnessReceipt = receipt;
          } catch (wErr) {
            const failKst = readNowKst();
            writePendingWitnessLocalState(paths.ledgerDir, {
              intentSeq: t0Intent.seq,
              gitCommitSha,
              lastFailureReason: wErr instanceof Error ? wErr.message : String(wErr),
              lastAttemptAtIso: failKst.normalizedKstIso,
            });
            witnessStatus = 'retry_deferred';
          }
        }
      }

      const bootEmitRes = emitLatestScoresForPreparedSeal(
        bootPreparedAi,
        'bootstrap',
        preSealKst.normalizedKstIso,
        boot.runId,
        boot.initialIntentRecord,
        bootHasAiTracks,
      );
      const aiAlphaLatestScoresPath = bootEmitRes.filePath;
      const backup = runSnapshotAndBackup(evalDate);
      const afterVerify = verifyForwardPaperChain(paths.ledgerDir);

      return {
        ok: true,
        exitCode: 0,
        code: 'BOOTSTRAPPED_AND_SEALED',
        mode: 'bootstrap',
        evalDate,
        recordedAtKstIso: preSealKst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: collected.httpCallCounts,
        kisTotalHttpCalls: kisTotalCalls,
        lockAcquisitionCount: collected.lockAcquisitionCount,
        lastLockedInode: collected.lastLockedInode,
        resyncedCodes: collected.resyncedCodes,
        sealDeadlineExceeded: false,
        witnessStatus,
        witnessReceipt,
        consecutiveWitnessMissing:
          afterVerify.state?.consecutiveWitnessMissing ?? 0,
        lifecycleStatus: afterVerify.state?.status ?? 'active',
        backup,
        ...(aiAlphaLatestScoresPath !== null ? { aiAlphaLatestScoresPath } : {}),
        ...(bootEmitRes.report !== undefined ? { aiAlphaIsolation: bootEmitRes.report } : {}),
        detail: `T_0(${evalDate}) 부트스트랩 및 첫 주문서 봉인 완료(configSha=${boot.configFreezeSha256.slice(0, 12)}, witness=${witnessStatus}).`,
      };
    }

    // ========================================================================
    // B. `--run` / `--retry-witness`: 기존 정본 체인 무결성 및 멱등성·증인 마감 선점검
    // ========================================================================
    let verified = verifyForwardPaperChain(paths.ledgerDir);
    if (!verified.valid) {
      throw new ForwardPaperError(
        verified.errorCode ?? 'HASH_TAMPER_DETECTED',
        verified.detail,
      );
    }
    if (!verified.state || verified.recordCount === 0) {
      return {
        ok: false,
        exitCode: 1,
        code: 'RUN_NOT_BOOTSTRAPPED',
        mode: options.mode,
        evalDate,
        recordedAtKstIso: readNowKst().normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        sealDeadlineExceeded: false,
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing: 0,
        lifecycleStatus: 'empty',
        backup: null,
        detail: `원장('${paths.ledgerDir}')이 아직 부트스트랩되지 않았습니다.`,
      };
    }

    const savedPendingWitness = readPendingWitnessLocalState(paths.ledgerDir);

    // B-1) 이전 봉인 주문서의 외부 증인 마감(targetExecDate 08:30 KST) 도과 여부 선확정 (`n3`)
    if (witnessEnabled && witnessChannelKind === 'external') {
      const checkKst = readNowKst();
      const unanchoredBefore = findUnanchoredLatestIntentDigest({
        records: verified.records,
        state: verified.state,
        fallbackGitCommitSha: gitCommitSha,
        savedPending: savedPendingWitness,
        forbiddenSecrets: [effectiveWitnessToken],
        desiredWitnessKind: witnessChannelKind,
      });
      if (
        unanchoredBefore &&
        hasWitnessDeadlineExpired({
          targetExecDate: unanchoredBefore.intentRecord.payload.targetExecDate,
          todayKst: checkKst.todayKst,
          nowKstMinutes: checkKst.nowKstMinutes,
        })
      ) {
        const reason =
          savedPendingWitness?.intentSeq === unanchoredBefore.intentRecord.seq
            ? `마감(${unanchoredBefore.intentRecord.payload.targetExecDate} 08:30 KST) 초과: ${savedPendingWitness.lastFailureReason}`
            : `마감(${unanchoredBefore.intentRecord.payload.targetExecDate} 08:30 KST)까지 외부 증인 미게시`;
        const missRes = recordForwardWitnessResult({
          ledgerDir: paths.ledgerDir,
          recordedAtIso: checkKst.normalizedKstIso,
          intentSeq: unanchoredBefore.intentRecord.seq,
          outcome: { status: 'missing', failureReason: reason },
        });
        clearPendingWitnessLocalState(paths.ledgerDir);
        const missBackup = runSnapshotAndBackup(
          unanchoredBefore.intentRecord.payload.signalDate,
        );
        verified = verifyForwardPaperChain(paths.ledgerDir);

        if (
          (missRes.pausedByWitnessOutage ||
            verified.state?.status === 'paused_witness_outage') &&
          options.mode !== 'retry-witness'
        ) {
          return {
            ok: false,
            exitCode: 1,
            code: 'PAUSED_WITNESS_OUTAGE',
            mode: options.mode,
            evalDate,
            recordedAtKstIso: checkKst.normalizedKstIso,
            ledgerDir: paths.ledgerDir,
            kisHttpCallCounts: {},
            kisTotalHttpCalls: 0,
            lockAcquisitionCount: 0,
            lastLockedInode: null,
            resyncedCodes: [],
            sealDeadlineExceeded: false,
            witnessStatus: 'missing_expired',
            witnessReceipt: null,
            consecutiveWitnessMissing: missRes.consecutiveWitnessMissing,
            lifecycleStatus: verified.state?.status ?? 'paused_witness_outage',
            backup: missBackup,
            detail: `외부 타임스탬프 증인 영수증이 연속 ${missRes.consecutiveWitnessMissing}회 마감 초과 누락되어 paused_witness_outage 보류로 전환했습니다.`,
          };
        }
      }
    }

    const state = verified.state!;

    // B-2) 비활성 원장 생애주기(`halted_kill_switch`, `completed_244d`, `paused_*`) 확인 (KIS·잠금 0건)
    if (state.status !== 'active') {
      const allowExternalUnpause =
        options.mode === 'retry-witness' &&
        state.status === 'paused_witness_outage' &&
        witnessEnabled &&
        witnessChannelKind === 'external';
      if (!allowExternalUnpause) {
        return {
          ok: false,
          exitCode: 1,
          code:
            state.status === 'paused_witness_outage'
              ? 'PAUSED_WITNESS_OUTAGE'
              : 'SKIPPED_INACTIVE_LIFECYCLE',
          mode: options.mode,
          evalDate,
          recordedAtKstIso: readNowKst().normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
          sealDeadlineExceeded: false,
          witnessStatus: 'not_applicable',
          witnessReceipt: null,
          consecutiveWitnessMissing: state.consecutiveWitnessMissing,
          lifecycleStatus: state.status,
          backup: null,
          detail: `원장 상태가 active가 아닙니다(${state.status}: ${state.haltReason ?? 'no-reason'}).`,
        };
      }
    }

    // B-3) 당일 기정산 완료 시 멱등성(`IDEMPOTENT_NOOP`) 및 보조 슬롯 미전송 증인 단독 재시도(KIS·잠금 0건!)
    const alreadyCompletedForEvalDate =
      state.settledExecDates.has(evalDate) ||
      (evalDate === state.startedDate && state.sealedSignalDates.has(evalDate));

    if (alreadyCompletedForEvalDate || options.mode === 'retry-witness') {
      const isExplicitOperatorRetry = options.mode === 'retry-witness';
      const pendingWitness = witnessEnabled
        ? findUnanchoredLatestIntentDigest({
            records: verified.records,
            state,
            fallbackGitCommitSha: gitCommitSha,
            savedPending: readPendingWitnessLocalState(paths.ledgerDir),
            forbiddenSecrets: [effectiveWitnessToken],
            desiredWitnessKind: witnessChannelKind,
            allowReanchorMissing: isExplicitOperatorRetry,
          })
        : null;

      const preRetryKst = readNowKst();
      const deadlineAlreadyExpired =
        witnessChannelKind === 'external' && pendingWitness
          ? hasWitnessDeadlineExpired({
              targetExecDate: pendingWitness.intentRecord.payload.targetExecDate,
              todayKst: preRetryKst.todayKst,
              nowKstMinutes: preRetryKst.nowKstMinutes,
            })
          : false;

      if (
        pendingWitness &&
        timeGuard.allowWitnessRetry &&
        (isExplicitOperatorRetry || !deadlineAlreadyExpired)
      ) {
        const isLateReanchor =
          witnessChannelKind === 'external' &&
          (deadlineAlreadyExpired || pendingWitness.wasPreviouslyMissing);
        try {
          const receipt = await witnessTransport.publish(pendingWitness.digest);
          const postRetryKst = readNowKst();
          const finalLateFlag =
            isLateReanchor ||
            (witnessChannelKind === 'external' &&
              hasWitnessDeadlineExpired({
                targetExecDate: pendingWitness.intentRecord.payload.targetExecDate,
                todayKst: postRetryKst.todayKst,
                nowKstMinutes: postRetryKst.nowKstMinutes,
              }));

          appendForwardWitnessReceipt(paths.ledgerDir, {
            witnessReceiptId: receipt.witnessReceiptId,
            publishedAtIso: receipt.publishedAtIso,
            targetUrl: receipt.targetUrl,
            intentSeq: pendingWitness.intentRecord.seq,
            intentSealSha256: pendingWitness.intentRecord.recordSha256,
            signalDate: pendingWitness.intentRecord.payload.signalDate,
            targetExecDate: pendingWitness.intentRecord.payload.targetExecDate,
            digest: pendingWitness.digest,
            witnessKind: witnessChannelKind,
            ...(finalLateFlag ? { lateReanchored: true } : {}),
          });
          recordForwardWitnessResult({
            ledgerDir: paths.ledgerDir,
            recordedAtIso: postRetryKst.normalizedKstIso,
            intentSeq: pendingWitness.intentRecord.seq,
            outcome: {
              status: 'anchored',
              witnessReceiptId: receipt.witnessReceiptId,
              witnessKind: witnessChannelKind,
              lateReanchored: finalLateFlag,
            },
          });
          clearPendingWitnessLocalState(paths.ledgerDir);
          const backup = runSnapshotAndBackup(
            pendingWitness.intentRecord.payload.signalDate,
          );
          const refreshed = verifyForwardPaperChain(paths.ledgerDir);
          const resultWitnessStatus: ForwardBatchWitnessStatus =
            witnessChannelKind === 'local_only'
              ? 'local_only'
              : finalLateFlag
                ? 'external_late_reanchored'
                : 'external_anchored';
          return {
            ok: true,
            exitCode: 0,
            code: 'WITNESS_RETRY_ANCHORED',
            mode: options.mode,
            evalDate,
            recordedAtKstIso: postRetryKst.normalizedKstIso,
            ledgerDir: paths.ledgerDir,
            kisHttpCallCounts: {},
            kisTotalHttpCalls: 0,
            lockAcquisitionCount: 0,
            lastLockedInode: null,
            resyncedCodes: [],
            sealDeadlineExceeded: false,
            witnessStatus: resultWitnessStatus,
            witnessReceipt: receipt,
            consecutiveWitnessMissing:
              refreshed.state?.consecutiveWitnessMissing ?? 0,
            lifecycleStatus: refreshed.state?.status ?? 'active',
            backup,
            detail: `보조 슬롯에서 미게시 증인 다이제스트(intentSeq=${pendingWitness.intentRecord.seq}, status=${resultWitnessStatus}) 재전송 및 봉인에 성공했습니다(KIS 호출·잠금 0건).`,
          };
        } catch (retryErr) {
          const failKst = readNowKst();
          const reason =
            retryErr instanceof Error ? retryErr.message : String(retryErr);
          writePendingWitnessLocalState(paths.ledgerDir, {
            intentSeq: pendingWitness.intentRecord.seq,
            gitCommitSha: pendingWitness.digest.gitCommitSha,
            lastFailureReason: reason,
            lastAttemptAtIso: failKst.normalizedKstIso,
          });
          return {
            ok: true,
            exitCode: 0,
            code: 'WITNESS_RETRY_DEFERRED',
            mode: options.mode,
            evalDate,
            recordedAtKstIso: failKst.normalizedKstIso,
            ledgerDir: paths.ledgerDir,
            kisHttpCallCounts: {},
            kisTotalHttpCalls: 0,
            lockAcquisitionCount: 0,
            lastLockedInode: null,
            resyncedCodes: [],
            sealDeadlineExceeded: false,
            witnessStatus: 'retry_deferred',
            witnessReceipt: null,
            consecutiveWitnessMissing: state.consecutiveWitnessMissing,
            lifecycleStatus: state.status,
            backup: null,
            detail: `외부 증인 보조 재시도가 일시 실패하여 로컬 봉인 원장을 보존하고 차기 슬롯으로 연기합니다(${reason}).`,
          };
        }
      }

      const latestIntentRec = [...verified.records]
        .reverse()
        .find((r) => r.recordType === 'INTENT_SEALED');
      const existingW = latestIntentRec
        ? state.witnessByIntentSeq.get(latestIntentRec.seq)
        : undefined;
      const noopWitnessStatus: ForwardBatchWitnessStatus = !witnessEnabled
        ? 'disabled'
        : existingW?.status === 'missing'
          ? 'missing_expired'
          : (existingW?.status ?? 'not_applicable');

      return {
        ok: true,
        exitCode: 0,
        code: 'IDEMPOTENT_NOOP',
        mode: options.mode,
        evalDate,
        recordedAtKstIso: preRetryKst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        sealDeadlineExceeded: false,
        witnessStatus: noopWitnessStatus,
        witnessReceipt: null,
        consecutiveWitnessMissing: state.consecutiveWitnessMissing,
        lifecycleStatus: state.status,
        backup: null,
        detail: `평가일(${evalDate}) 정산·봉인 및 증인 상태(${noopWitnessStatus})가 이미 완료되어 KIS 호출·잠금 0건으로 즉시 종료합니다.`,
      };
    }

    // B-4) `08:00..08:30 KST` 증인 전용 창에서 미정산 KIS 수집 시도는 Fail-Closed 거부
    if (!timeGuard.allowSettlementCollection) {
      return {
        ok: false,
        exitCode: 1,
        code: 'PRE_CLOSE_SETTLEMENT_FORBIDDEN',
        mode: options.mode,
        evalDate,
        recordedAtKstIso: readNowKst().normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        sealDeadlineExceeded: true,
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing: state.consecutiveWitnessMissing,
        lifecycleStatus: state.status,
        backup: null,
        detail: `익일 정산 복구 마감(08:00 KST)이 경과하여 신규 시세 수집·정산이 거부되었습니다.`,
      };
    }

    // ========================================================================
    // C. 청크 단위 `flock` 획득·양보(`S3-m3`)로 이중 시세(`raw` + `adjusted`) 수집
    // ========================================================================
    const frozenConfig: FrozenAlphaForwardPaperConfig = state.frozenConfig;
    const runPinned = pinSnapshotInputOnce(options);
    const runEffectiveOptions = runPinned.pinnedOptions;
    const runAiTargetPreview =
      runPinned.preloadError !== null
        ? null
        : previewValidAiAlphaTargetsForCollection({
            options: runEffectiveOptions,
            evalDate,
            registeredTracks: frozenConfig.aiAlphaTracks,
          });
    const extraHeldSpecs = collectExtraHeldSpecsFromState(state, {
      ...(runAiTargetPreview ?? {}),
      ledgerDir: paths.ledgerDir,
    });
    const universeSpecs = resolveForwardCollectorUniverseSpecs(
      frozenConfig,
      extraHeldSpecs,
    );
    const creds = await (deps.resolveKisCredentials ?? resolveReadOnlyKisCredentials)();

    let collected: DualBarCollectionReport;
    let partialLocks = 0;
    let partialInode: { readonly dev: number; readonly ino: number } | null = null;
    try {
      collected = await collectDualUniverseBarsReadOnly({
        ledgerDir: paths.ledgerDir,
        evalDate,
        universeSpecs,
        credentials: creds,
        baseKisTransport: deps.baseKisTransport,
        kisSpacingMs: deps.kisSpacingMs,
        minWarmupBars: deps.minWarmupBars,
        fullLookbackCalendarDays: deps.fullLookbackCalendarDays,
        incrementalOverlapCalendarDays: deps.incrementalOverlapCalendarDays,
        symbolChunkSize: deps.kisLockChunkSize,
        chunkYieldMs: deps.kisLockChunkYieldMs,
        onBetweenChunks: deps.onBetweenKisLockChunks,
        acquireChunkLock: async () => {
          const h = await acquireKisLockFn({
            lockPath: kisLockPath,
            timeoutMs: lockTimeoutMs,
          });
          partialLocks += 1;
          partialInode = { dev: h.dev, ino: h.ino };
          return h;
        },
      });
    } catch (err) {
      if (
        err instanceof ForwardDailyBatchError &&
        err.code === 'KIS_LOCK_TIMEOUT_RETRY_LATER'
      ) {
        return {
          ok: false,
          exitCode: 1,
          code: 'KIS_LOCK_TIMEOUT_RETRY_LATER',
          mode: options.mode,
          evalDate,
          recordedAtKstIso: readNowKst().normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: partialLocks,
          lastLockedInode: partialInode,
          resyncedCodes: [],
          sealDeadlineExceeded: false,
          witnessStatus: 'not_applicable',
          witnessReceipt: null,
          consecutiveWitnessMissing: state.consecutiveWitnessMissing,
          lifecycleStatus: state.status,
          backup: null,
          detail: err.message,
        };
      }
      throw err;
    }

    const kisTotalCalls = Object.values(collected.httpCallCounts).reduce(
      (a, b) => a + b,
      0,
    );

    // ========================================================================
    // D. 수집 완료 직후 실시간 시계 재측정(`S3-m2`) -> 정산·봉인 -> 증인 게시 -> SQLite & 백업
    // ========================================================================
    const preSealKst = readNowKst();
    const sealDeadlineExceeded = hasSettlementSealDeadlineExpired({
      evalDate,
      todayKst: preSealKst.todayKst,
      nowKstMinutes: preSealKst.nowKstMinutes,
    });

    const corporateActions = loadMergedForwardCorporateActionsReadOnly({
      ledgerDir: paths.ledgerDir,
      corporateActionsSqlitePath: options.corporateActionsSqlitePath,
    });

    const runHasAiTracks = Boolean(frozenConfig.aiAlphaTracks?.length);
    const runPreparedAi = prepareIsolatedAiAlphaSealForBatch({
      mode: 'run',
      options: runEffectiveOptions,
      evalDate,
      recordedAtKstIso: preSealKst.normalizedKstIso,
      sealDeadlineExceeded,
      registeredTracks: frozenConfig.aiAlphaTracks,
      prevRecords: verified.records,
      emitIsolationWarning: emitAiIsolationWarning,
      preloadedSnapshotError: runPinned.preloadError,
    });
    const catchUpRes = catchUpForwardPaperThroughDate({
      ledgerDir: paths.ledgerDir,
      targetEvalDate: evalDate,
      recordedAtIso: preSealKst.normalizedKstIso,
      symbolsByCode: collected.symbolsByCode,
      corporateActions,
      expectedConfig: frozenConfig,
      exchangeNotice: options.exchangeNotice,
      forceMissedSealHoldOnPendingDeadlineExceeded:
        options.forceHoldOnPendingDeadlineExceeded,
      skipFinalIntentSeal: sealDeadlineExceeded,
      ...(runPreparedAi.aiAlphaIntents
        ? {
            aiAlphaIntents: runPreparedAi.aiAlphaIntents,
            aiAlphaAsOfDate: runPreparedAi.aiAlphaAsOfDate,
            aiAlphaSnapshotSha256: runPreparedAi.aiAlphaSnapshotSha256,
          }
        : runPreparedAi.aiAlphaQuarantineReason
          ? { aiAlphaQuarantineReason: runPreparedAi.aiAlphaQuarantineReason }
          : {}),
    });
    const finalStep = catchUpRes.finalStep;

    if (finalStep.status === 'CORP_ACTION_PENDING') {
      const afterHoldCheck = verifyForwardPaperChain(paths.ledgerDir);
      const partialBackup =
        catchUpRes.caughtUpIntermediateDates.length > 0
          ? runSnapshotAndBackup(
              catchUpRes.caughtUpIntermediateDates[
                catchUpRes.caughtUpIntermediateDates.length - 1
              ]!,
            )
          : null;
      return {
        ok: false,
        exitCode: 1,
        code: 'CORP_ACTION_PENDING',
        mode: options.mode,
        evalDate: finalStep.evalDate,
        recordedAtKstIso: preSealKst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: collected.httpCallCounts,
        kisTotalHttpCalls: kisTotalCalls,
        lockAcquisitionCount: collected.lockAcquisitionCount,
        lastLockedInode: collected.lastLockedInode,
        resyncedCodes: collected.resyncedCodes,
        sealDeadlineExceeded,
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing:
          afterHoldCheck.state?.consecutiveWitnessMissing ?? 0,
        lifecycleStatus: 'corp_action_pending',
        backup: partialBackup,
        detail: `미검증 기업행위 의심 종목(${finalStep.pendingCorporateActions.map((s) => s.code).join(', ')})이 감지되어 정산·봉인을 Fail-Closed 보류했습니다.`,
      };
    }

    let witnessStatus: ForwardBatchWitnessStatus = witnessEnabled
      ? 'not_applicable'
      : 'disabled';
    let witnessReceipt: WitnessPublishReceipt | null = null;

    if (witnessEnabled && finalStep.intentRecord) {
      const preWitnessKst = readNowKst();
      const forbiddenSecrets = [
        creds.key,
        creds.secret,
        creds.account,
        effectiveWitnessToken,
      ];
      const digest = buildSanitizedWitnessDigestPayload(
        {
          runId: state.runId,
          execDate: finalStep.evalDate,
          stepIndex: finalStep.intentRecord.payload.stepIndex,
          configFreezeSha256: state.configFreezeSha256,
          inputBarsSnapshotSha256:
            finalStep.intentRecord.payload.inputBarsSnapshotSha256,
          settlementRecordSha256: finalStep.settlementRecord?.recordSha256 ?? null,
          nextIntentRecordSha256: finalStep.intentRecord.recordSha256,
          gitCommitSha,
        },
        forbiddenSecrets,
      );

      // R2-n2: 정산·봉인 직후 증인 게시·기록 도중 프로세스 비정상 종료 시에도 미고정 최신 주문서를 복구할 수 있도록 선행 기록
      writePendingWitnessLocalState(paths.ledgerDir, {
        intentSeq: finalStep.intentRecord.seq,
        gitCommitSha,
        lastFailureReason: 'WITNESS_ANCHOR_IN_PROGRESS',
        lastAttemptAtIso: preWitnessKst.normalizedKstIso,
      });

      // S3-m2: 정산 완료 후 증인 게시 진입 시점에 08:30 KST 마감이 이미 경과했는지 실시간 재검증
      if (
        witnessChannelKind === 'external' &&
        hasWitnessDeadlineExpired({
          targetExecDate: finalStep.intentRecord.payload.targetExecDate,
          todayKst: preWitnessKst.todayKst,
          nowKstMinutes: preWitnessKst.nowKstMinutes,
        })
      ) {
        recordForwardWitnessResult({
          ledgerDir: paths.ledgerDir,
          recordedAtIso: preWitnessKst.normalizedKstIso,
          intentSeq: finalStep.intentRecord.seq,
          outcome: {
            status: 'missing',
            failureReason: `증인 게시 진입 시점(${preWitnessKst.normalizedKstIso})이 마감(${finalStep.intentRecord.payload.targetExecDate} 08:30 KST)을 초과함`,
          },
        });
        clearPendingWitnessLocalState(paths.ledgerDir);
        witnessStatus = 'missing_expired';
      } else {
        try {
          const receipt = await witnessTransport.publish(digest);
          const postWitnessKst = readNowKst();
          appendForwardWitnessReceipt(paths.ledgerDir, {
            witnessReceiptId: receipt.witnessReceiptId,
            publishedAtIso: receipt.publishedAtIso,
            targetUrl: receipt.targetUrl,
            intentSeq: finalStep.intentRecord.seq,
            intentSealSha256: finalStep.intentRecord.recordSha256,
            signalDate: finalStep.intentRecord.payload.signalDate,
            targetExecDate: finalStep.intentRecord.payload.targetExecDate,
            digest,
            witnessKind: witnessChannelKind,
            lateReanchored: false,
          });
          recordForwardWitnessResult({
            ledgerDir: paths.ledgerDir,
            recordedAtIso: postWitnessKst.normalizedKstIso,
            intentSeq: finalStep.intentRecord.seq,
            outcome: {
              status: 'anchored',
              witnessReceiptId: receipt.witnessReceiptId,
              witnessKind: witnessChannelKind,
              lateReanchored: false,
            },
          });
          clearPendingWitnessLocalState(paths.ledgerDir);
          witnessStatus =
            witnessChannelKind === 'local_only' ? 'local_only' : 'external_anchored';
          witnessReceipt = receipt;
        } catch (wErr) {
          // n3: 외부 증인 장애 시 이미 봉인된 로컬 원장은 절대 롤백하지 않고 다음 보조 슬롯(19:30 / 21:00 / 07:10)으로 재시도를 예약한다.
          const failKst = readNowKst();
          const reason = wErr instanceof Error ? wErr.message : String(wErr);
          writePendingWitnessLocalState(paths.ledgerDir, {
            intentSeq: finalStep.intentRecord.seq,
            gitCommitSha,
            lastFailureReason: reason,
            lastAttemptAtIso: failKst.normalizedKstIso,
          });
          witnessStatus = 'retry_deferred';
        }
      }
    }

    const runEmitRes = finalStep.intentRecord
      ? emitLatestScoresForPreparedSeal(
          runPreparedAi,
          'run',
          preSealKst.normalizedKstIso,
          state.runId,
          finalStep.intentRecord,
          runHasAiTracks,
        )
      : { filePath: null, report: runPreparedAi.report };
    const aiAlphaLatestScoresPath = runEmitRes.filePath;
    const backup = runSnapshotAndBackup(finalStep.evalDate);
    const finalVerified = verifyForwardPaperChain(paths.ledgerDir);

    const outcomeCode: ForwardBatchOutcomeCode =
      finalStep.status === 'SETTLED_AND_HALTED'
        ? 'SETTLED_AND_HALTED'
        : finalStep.status === 'SETTLED_AND_PAUSED' ||
            finalVerified.state?.status === 'paused_witness_outage'
          ? finalVerified.state?.status === 'paused_witness_outage'
            ? 'PAUSED_WITNESS_OUTAGE'
            : 'SETTLED_AND_PAUSED'
          : finalStep.status === 'COMPLETED_244D'
            ? 'COMPLETED_244D'
            : sealDeadlineExceeded
              ? 'SETTLED_SEAL_SKIPPED_DEADLINE'
              : 'SETTLED_AND_SEALED';

    const isSuccessOutcome =
      outcomeCode === 'SETTLED_AND_SEALED' ||
      outcomeCode === 'SETTLED_SEAL_SKIPPED_DEADLINE' ||
      outcomeCode === 'COMPLETED_244D';

    return {
      ok: isSuccessOutcome,
      exitCode: isSuccessOutcome ? 0 : 1,
      code: outcomeCode,
      mode: options.mode,
      evalDate: finalStep.evalDate,
      recordedAtKstIso: preSealKst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts: collected.httpCallCounts,
      kisTotalHttpCalls: kisTotalCalls,
      lockAcquisitionCount: collected.lockAcquisitionCount,
      lastLockedInode: collected.lastLockedInode,
      resyncedCodes: collected.resyncedCodes,
      sealDeadlineExceeded,
      witnessStatus,
      witnessReceipt,
      consecutiveWitnessMissing:
        finalVerified.state?.consecutiveWitnessMissing ?? 0,
      lifecycleStatus: finalVerified.state?.status ?? 'active',
      backup,
      ...(aiAlphaLatestScoresPath !== null ? { aiAlphaLatestScoresPath } : {}),
      ...(runEmitRes.report !== undefined ? { aiAlphaIsolation: runEmitRes.report } : {}),
      detail: sealDeadlineExceeded
        ? `평가일(${finalStep.evalDate}) 시세 수집 완료 시점(${preSealKst.normalizedKstIso})에 봉인 마감(08:00 KST)이 경과하여 당일 정산만 확정하고 사후 주문서 봉인을 생략했습니다(익일 MISSED_SEAL_HOLD 전환).`
        : `평가일(${finalStep.evalDate}) 정산·봉인 및 백업 완료(outcome=${outcomeCode}, resynced=${collected.resyncedCodes.length}종, witness=${witnessStatus}).`,
    };
  } finally {
    writerLock.release();
  }
}

// ============================================================================
// CLI 인자 파서 및 직접 진입점 (`S3-MJ1`: `--now-kst` 플래그 전면 제거!)
// ============================================================================

export interface ParsedAlphaForwardDailyCliArgs {
  readonly options: RunAlphaForwardPaperDailyOptions;
  readonly json: boolean;
}

export function parseAlphaForwardPaperDailyCliArgs(
  argv: readonly string[],
): ParsedAlphaForwardDailyCliArgs {
  let mode: 'bootstrap' | 'run' | 'retry-witness' = 'run';
  let ledgerDir: string | undefined;
  let backupDir: string | undefined;
  let backupRetentionCount: number | undefined;
  let kisLockFile: string | undefined;
  let lockTimeoutMs: number | undefined;
  let t0Date: string | undefined;
  let evalDate: string | undefined;
  let runId: string | undefined;
  let pensionWhitelistFile: string | undefined;
  let corporateActionsSqlitePath: string | undefined;
  let witnessMode:
    | 'disabled'
    | 'local-only'
    | 'github-issue-comment'
    | 'github-gist'
    | undefined;
  let witnessUrl: string | undefined;
  let forceHoldOnPendingDeadlineExceeded = false;
  let aiAlphaDir: string | undefined;
  let emitLatestScores = false;
  let aiAlphaScoresFile: string | undefined;
  let aiAlphaActiveTracks: readonly ForwardAiAlphaTrackId[] | undefined;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const nextVal = (): string => {
      const val = argv[++i];
      if (!val || val.startsWith('--')) {
        throw new Error(`옵션 '${arg}'의 인자 값이 필요합니다.`);
      }
      return val;
    };

    if (arg === '--bootstrap' || arg === 'bootstrap') {
      mode = 'bootstrap';
    } else if (arg === '--run' || arg === '--post-close-seal' || arg === 'run') {
      mode = 'run';
    } else if (
      arg === '--retry-witness' ||
      arg === '--anchor-witness' ||
      arg === 'retry-witness'
    ) {
      mode = 'retry-witness';
    } else if (arg === '--ledger-dir') {
      ledgerDir = nextVal();
    } else if (arg === '--backup-dir') {
      backupDir = nextVal();
    } else if (arg === '--backup-retention') {
      const n = Number(nextVal());
      if (!Number.isInteger(n) || n < 1) {
        throw new Error('--backup-retention 값은 1 이상의 정수여야 합니다.');
      }
      backupRetentionCount = n;
    } else if (arg === '--kis-lock-file') {
      kisLockFile = nextVal();
    } else if (arg === '--lock-timeout-sec') {
      const sec = Number(nextVal());
      if (!Number.isFinite(sec) || sec <= 0) {
        throw new Error('--lock-timeout-sec 값은 0보다 큰 숫자여야 합니다.');
      }
      lockTimeoutMs = Math.round(sec * 1000);
    } else if (arg === '--t0') {
      t0Date = nextVal();
    } else if (arg === '--eval-date') {
      evalDate = nextVal();
    } else if (arg === '--run-id') {
      runId = nextVal();
    } else if (arg === '--pension-whitelist-file') {
      pensionWhitelistFile = nextVal();
    } else if (arg === '--corporate-actions-db') {
      corporateActionsSqlitePath = nextVal();
    } else if (arg === '--witness-mode') {
      const rawMode = nextVal();
      if (
        rawMode !== 'disabled' &&
        rawMode !== 'local-only' &&
        rawMode !== 'github-issue-comment' &&
        rawMode !== 'github-gist'
      ) {
        throw new Error(
          `지원되지 않는 --witness-mode('${rawMode}')입니다(disabled | local-only | github-issue-comment | github-gist).`,
        );
      }
      witnessMode = rawMode;
    } else if (arg === '--witness-url') {
      witnessUrl = nextVal();
    } else if (arg === '--force-hold-on-pending') {
      forceHoldOnPendingDeadlineExceeded = true;
    } else if (arg === '--ai-alpha-dir') {
      if (i + 1 >= argv.length) {
        throw new Error("옵션 '--ai-alpha-dir'의 인자 값이 필요합니다.");
      }
      aiAlphaDir = argv[++i]!;
    } else if (arg === '--emit-latest-scores') {
      emitLatestScores = true;
    } else if (arg === '--ai-alpha-scores-file') {
      aiAlphaScoresFile = nextVal();
    } else if (arg === '--ai-alpha-tracks') {
      aiAlphaActiveTracks = parseForwardAiAlphaTrackIds(nextVal());
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`알 수 없는 CLI 인자입니다: ${arg}`);
    }
  }

  return {
    options: {
      mode,
      ledgerDir,
      backupDir,
      backupRetentionCount,
      kisLockFile,
      lockTimeoutMs,
      t0Date,
      evalDate,
      runId,
      pensionWhitelistFile,
      corporateActionsSqlitePath,
      witnessMode,
      witnessUrl,
      forceHoldOnPendingDeadlineExceeded,
      ...(aiAlphaDir !== undefined ? { aiAlphaDir } : {}),
      ...(emitLatestScores ? { emitLatestScores } : {}),
      ...(aiAlphaScoresFile !== undefined ? { aiAlphaScoresFile } : {}),
      ...(aiAlphaActiveTracks !== undefined ? { aiAlphaActiveTracks } : {}),
    },
    json,
  };
}

const isDirectEntry = (() => {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return resolve(entryArg) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectEntry) {
  (async () => {
    const parsed = parseAlphaForwardPaperDailyCliArgs(process.argv.slice(2));
    const result = await runAlphaForwardPaperDailyBatch(parsed.options);
    if (parsed.json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(
        `[alpha-forward-paper-daily] code=${result.code} evalDate=${result.evalDate} kisCalls=${result.kisTotalHttpCalls} locks=${result.lockAcquisitionCount} witness=${result.witnessStatus} detail=${result.detail}\n`,
      );
    }
    process.exitCode = result.exitCode;
  })().catch((err) => {
    const code =
      err instanceof ForwardPaperError
        ? err.code
        : err instanceof ForwardDailyBatchError
          ? err.code
          : err instanceof ForwardLedgerWriterBusyError
            ? err.code
            : 'DAILY_BATCH_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({ ok: false, errorCode: code, message })}\n`,
    );
    process.exitCode = 1;
  });
}
