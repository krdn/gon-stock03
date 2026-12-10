/**
 * Alpha AB v1 사전 등록형 모의 전진 검증(Slice 3) — 평일 18:15 KST 장후 읽기 전용 이중 시세(raw + adjusted) 수집 ·
 * 정산·봉인 · 단일 엔드포인트 외부 타임스탬프 증인 게시 · 60거래일 전용 롤링 백업 배치 오케스트레이터.
 *
 * 절대 운영 안전 불변식:
 * 1. 시간·달력 Fail-Closed 가드(`evaluateForwardPaperBatchTimeGuard`):
 *    - 주말·공휴일: KIS 호출·잠금 0건 `SKIPPED_NON_TRADING_DAY` (`exit 0`)
 *    - 미공지 특수 세션일·달력 기한 초과: KIS·원장 접촉 전 `UNVERIFIED_KRX_SESSION_HOURS` (`exit 1`)
 *    - 당일 `max(18:15 KST, confirmedClose + 10분)` 이전 및 장중: `PRE_CLOSE_SETTLEMENT_FORBIDDEN` (`exit 1`)
 *    - 당일 기정산 완료 후 보조 슬롯(19:30 / 21:00 / 익일 07:10): KIS 호출·잠금 0건 `IDEMPOTENT_NOOP`
 *      (단, 미게시 외부 증인 다이제스트가 남아 있고 마감 `T+1 08:30 KST` 이전이면 증인 재전송만 수행)
 * 2. 잠금 및 읽기 전용 방화벽(`M2` & `B3`):
 *    - 오직 KIS 이중 시세(`FID_ORG_ADJ_PRC="1"` 원시 + `"0"` 수정) 수집 구간에서만 `flock`(기본 `/tmp/gon-stock03-kis.lock`,
 *      최대 60초 대기, 경합 타임아웃 시 원장 무오염 `KIS_LOCK_TIMEOUT_RETRY_LATER`)을 획득하고 수집 직후 즉시 해제한다.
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
import { addDays } from '../shared/market-data.ts';
import type { ExchangeNotice } from '../shared/trading-policy.ts';
import type { ResearchDailyBar } from '../shared/research/alpha-2024-2026-types.ts';
import {
  DEFAULT_FORWARD_DUAL_WARMUP_BARS,
  DEFAULT_FULL_RESYNC_CALENDAR_DAYS,
  DEFAULT_INCREMENTAL_OVERLAP_CALENDAR_DAYS,
  buildSanitizedWitnessDigestPayload,
  evaluateForwardPaperBatchTimeGuard,
  evaluateIncrementalDualSeriesMerge,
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
  createForwardPaperRollingBackup,
  loadMergedForwardCorporateActionsReadOnly,
  readDualSymbolBarCache,
  rebuildForwardPaperSqliteView,
  resolveDefaultForwardPaperLedgerDir,
  resolveSafeForwardLedgerPaths,
  verifyForwardPaperChain,
  writeDualSymbolBarCacheAtomic,
  type ForwardRollingBackupResult,
  type ReconstructedForwardChainState,
} from '../shared/research/alpha-forward-paper-ledger.ts';
import {
  FORWARD_ACTUAL_PORTFOLIO_IDS,
  ForwardPaperError,
  freezeAlphaForwardPaperConfig,
  type AlphaForwardPaperConfigInput,
  type ForwardChainRecord,
  type ForwardSymbolBarBundle,
  type FrozenAlphaForwardPaperConfig,
  type SettlementSealedPayload,
} from '../shared/research/alpha-forward-paper-types.ts';
import {
  createReadOnlyCollectorTransport,
  resolveReadOnlyKisCredentials,
} from './collect-alpha-2024-2026-cache.ts';

export const DEFAULT_KIS_FLOCK_PATH = '/tmp/gon-stock03-kis.lock';
export const DEFAULT_KIS_FLOCK_TIMEOUT_MS = 60_000;
const PENDING_WITNESS_STATE_FILENAME = 'pending-witness-state.json';
const FLOCK_CONFLICT_EXIT_CODE = 75;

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
// KST 현재 시각 포매터 및 Git 커밋 SHA 조회기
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

function defaultResolveGitCommitSha(): string {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(out) ? out.toLowerCase() : 'unknown';
  } catch {
    return 'unknown';
  }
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
 * KIS 시세 수집 구간에서만 배타적 커널 `flock(2)` 잠금을 획득하고 동일 `(dev, ino)` 핸들을 반환한다.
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
// B3: 읽기 전용 KIS 이중 시세(`raw` + `adjusted`) 수집 및 260봉 재동기화기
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
 * - 기존 캐시가 충분하면 증분 수집 후 중첩 수정주가·계수 변동 여부를 검사하고,
 *   분할·수정주가 재조정이 감지된 종목은 즉시 260봉 이상 전체 창을 재동기화한다.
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
}): Promise<DualBarCollectionReport> {
  const evalYmd = isoToCompactYmd(params.evalDate);
  const minWarmupBars = params.minWarmupBars ?? DEFAULT_FORWARD_DUAL_WARMUP_BARS;
  const fullLookbackCalendarDays =
    params.fullLookbackCalendarDays ?? DEFAULT_FULL_RESYNC_CALENDAR_DAYS;
  const incrementalOverlapCalendarDays =
    params.incrementalOverlapCalendarDays ?? DEFAULT_INCREMENTAL_OVERLAP_CALENDAR_DAYS;

  const roFirewall = createReadOnlyCollectorTransport(params.baseKisTransport ?? fetch);
  const kis = new KisClient(
    {
      key: params.credentials.key,
      secret: params.credentials.secret,
      account: params.credentials.account,
      product: params.credentials.product,
    },
    roFirewall.transport,
    params.kisSpacingMs ?? 1100,
    PAPER_KIS_REST_ORIGIN,
    params.nowMs ?? Date.now,
  );

  const symbolsByCode = new Map<string, ForwardSymbolBarBundle>();
  const resyncedCodes: string[] = [];
  const incrementalCodes: string[] = [];
  const fullFetchedCodes: string[] = [];

  try {
    for (const spec of params.universeSpecs) {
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

    return {
      symbolsByCode,
      resyncedCodes: Object.freeze(resyncedCodes),
      incrementalCodes: Object.freeze(incrementalCodes),
      fullFetchedCodes: Object.freeze(fullFetchedCodes),
      httpCallCounts: Object.freeze({ ...roFirewall.httpCallCounts }),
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

function findUnanchoredLatestIntentDigest(params: {
  readonly records: readonly ForwardChainRecord[];
  readonly state: ReconstructedForwardChainState;
  readonly fallbackGitCommitSha: string;
  readonly savedPending: PendingWitnessLocalState | null;
  readonly forbiddenSecrets: readonly string[];
  readonly allowReanchorMissing?: boolean;
}): {
  readonly intentRecord: ForwardChainRecord<'INTENT_SEALED'>;
  readonly digest: ForwardWitnessDigestPayload;
} | null {
  const latestIntent = [...params.records]
    .reverse()
    .find(
      (r): r is ForwardChainRecord<'INTENT_SEALED'> => r.recordType === 'INTENT_SEALED',
    );
  if (!latestIntent) return null;

  const witnessState = params.state.witnessByIntentSeq.get(latestIntent.seq);
  if (witnessState?.status === 'anchored') {
    return null;
  }
  if (witnessState?.status === 'missing' && params.allowReanchorMissing !== true) {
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

  return { intentRecord: latestIntent, digest };
}

function collectExtraHeldSpecsFromState(
  state: ReconstructedForwardChainState | null,
): ForwardCollectorSymbolSpec[] {
  if (!state) return [];
  const seen = new Map<string, ForwardCollectorSymbolSpec>();
  for (const pid of FORWARD_ACTUAL_PORTFOLIO_IDS) {
    for (const ledger of [state.portfolios5bp[pid], state.portfolios10bp[pid]]) {
      for (const pos of Object.values(ledger.positions)) {
        if (pos.qty > 0 && !seen.has(pos.code)) {
          seen.set(pos.code, {
            code: pos.code,
            name: pos.code,
            instrumentKind: pos.instrumentKind,
          });
        }
      }
    }
  }
  return Array.from(seen.values());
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
  readonly nowKstIso?: string;
  readonly runId?: string;
  readonly pensionWhitelistFile?: string;
  readonly corporateActionsSqlitePath?: string;
  readonly configInput?: AlphaForwardPaperConfigInput;
  readonly exchangeNotice?: ExchangeNotice;
  readonly witnessMode?: 'disabled' | 'local-only' | 'github-issue-comment' | 'github-gist';
  readonly witnessUrl?: string;
  readonly witnessToken?: string;
  readonly forceHoldOnPendingDeadlineExceeded?: boolean;
}

export interface RunAlphaForwardPaperDailyDeps {
  readonly resolveKisCredentials?: () => Promise<KisCredentials>;
  readonly baseKisTransport?: typeof fetch;
  readonly witnessTransport?: WitnessTransport;
  readonly baseWitnessFetch?: typeof fetch;
  readonly kisSpacingMs?: number;
  readonly minWarmupBars?: number;
  readonly fullLookbackCalendarDays?: number;
  readonly incrementalOverlapCalendarDays?: number;
  readonly resolveGitCommitSha?: () => string;
  readonly acquireKisLock?: (params: {
    readonly lockPath: string;
    readonly timeoutMs: number;
  }) => Promise<AcquiredKisFlockHandle>;
}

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
  readonly witnessStatus: 'disabled' | 'anchored' | 'retry_deferred' | 'missing_expired' | 'not_applicable';
  readonly witnessReceipt: WitnessPublishReceipt | null;
  readonly consecutiveWitnessMissing: number;
  readonly lifecycleStatus: string;
  readonly backup: ForwardRollingBackupResult | null;
  readonly detail: string;
}

/**
 * 모의 전진 검증 Slice 3 장후 일일 배치 오케스트레이터를 실행한다.
 */
export async function runAlphaForwardPaperDailyBatch(
  options: RunAlphaForwardPaperDailyOptions,
  deps: RunAlphaForwardPaperDailyDeps = {},
): Promise<AlphaForwardPaperDailyBatchResult> {
  const ledgerDir = resolve(
    options.ledgerDir && options.ledgerDir.trim().length > 0
      ? options.ledgerDir.trim()
      : process.env.FORWARD_PAPER_LEDGER_DIR?.trim() ||
          resolveDefaultForwardPaperLedgerDir(),
  );
  const kisLockPath =
    options.kisLockFile?.trim() || DEFAULT_KIS_FLOCK_PATH;
  const lockTimeoutMs =
    options.lockTimeoutMs ?? DEFAULT_KIS_FLOCK_TIMEOUT_MS;
  const rawNowKst = options.nowKstIso?.trim() || formatSystemNowAsKstIso();
  const kst = parseIsoTimestampToKst(rawNowKst);

  const explicitTargetDate =
    options.mode === 'bootstrap' ? options.t0Date : options.evalDate;
  if (options.mode === 'bootstrap' && (!options.t0Date || options.t0Date.trim().length === 0)) {
    throw new ForwardDailyBatchError(
      'INVALID_PENSION_WHITELIST',
      '--bootstrap 모드에는 --t0 <YYYY-MM-DD> 기준 거래일 지정이 필수입니다.',
    );
  }

  // 1) 시간·달력 Fail-Closed 가드 (KIS 호출 및 원장 쓰기 0건 선검증)
  const timeGuard = evaluateForwardPaperBatchTimeGuard({
    todayKst: kst.todayKst,
    nowKstMinutes: kst.nowKstMinutes,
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
      recordedAtKstIso: kst.normalizedKstIso,
      ledgerDir,
      kisHttpCallCounts: {},
      kisTotalHttpCalls: 0,
      lockAcquisitionCount: 0,
      lastLockedInode: null,
      resyncedCodes: [],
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
  const gitCommitSha = (deps.resolveGitCommitSha ?? defaultResolveGitCommitSha)();

  // 외부 증인 어댑터 구성 (KIS transport와 물리 분리)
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
      nowIsoFn: () => kst.normalizedKstIso,
    });
  const witnessEnabled = witnessTransport.mode !== 'disabled';

  const acquireLock =
    deps.acquireKisLock ??
    ((p: { readonly lockPath: string; readonly timeoutMs: number }) =>
      acquireExclusiveKisFlock(p));

  let lockAcquisitionCount = 0;
  let lastLockedInode: { readonly dev: number; readonly ino: number } | null = null;
  let kisHttpCallCounts: Readonly<Record<string, number>> = {};
  let resyncedCodes: readonly string[] = [];

  const runSnapshotAndBackup = (snapshotDate: string): ForwardRollingBackupResult => {
    rebuildForwardPaperSqliteView(paths.ledgerDir);
    return createForwardPaperRollingBackup({
      ledgerDir: paths.ledgerDir,
      snapshotDate,
      createdAtIso: kst.normalizedKstIso,
      backupRootDir: options.backupDir,
      retentionCount:
        options.backupRetentionCount ?? DEFAULT_FORWARD_BACKUP_RETENTION_COUNT,
    });
  };

  // ==========================================================================
  // A. `--bootstrap --t0 <YYYY-MM-DD>` 초기 사전 등록 봉인
  // ==========================================================================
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
        recordedAtKstIso: kst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
        witnessStatus: 'not_applicable',
        witnessReceipt: null,
        consecutiveWitnessMissing:
          existingReport.state?.consecutiveWitnessMissing ?? 0,
        lifecycleStatus: existingReport.state?.status ?? 'active',
        backup: null,
        detail: `원장('${paths.ledgerDir}')이 이미 부트스트랩되어 있습니다(records=${existingReport.recordCount}).`,
      };
    }

    let whitelistCodes: readonly string[] | undefined;
    if (options.pensionWhitelistFile && options.pensionWhitelistFile.trim().length > 0) {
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
          recordedAtKstIso: kst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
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
      let wlText = '';
      let wlFd: number | null = null;
      try {
        const wlLst = lstatSync(wlPath);
        if (wlLst.isSymbolicLink() || !wlLst.isFile() || wlLst.size > 4 * 1024 * 1024) {
          throw new Error(`연금 화이트리스트 파일('${wlPath}')이 유효한 일반 파일(<=4MiB)이 아닙니다.`);
        }
        wlFd = openSync(wlPath, fsConstants.O_RDONLY | noFollow | nonBlock);
        const wlFst = fstatSync(wlFd);
        if (!wlFst.isFile() || wlFst.ino !== wlLst.ino || wlFst.size > 4 * 1024 * 1024) {
          throw new Error(`연금 화이트리스트 파일('${wlPath}') 디스크립터 검증에 실패했습니다.`);
        }
        wlText = readFileSync(wlFd, 'utf8');
        whitelistCodes = parseAndValidatePensionWhitelistText(wlText);
      } catch (wlErr) {
        return {
          ok: false,
          exitCode: 1,
          code: 'INVALID_PENSION_WHITELIST',
          mode: 'bootstrap',
          evalDate,
          recordedAtKstIso: kst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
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

    const mergedConfigInput: AlphaForwardPaperConfigInput = {
      ...options.configInput,
      ...(whitelistCodes !== undefined
        ? { pensionEligibleWhitelist: whitelistCodes }
        : {}),
    };
    const previewFrozen = freezeAlphaForwardPaperConfig(mergedConfigInput).config;
    const universeSpecs = resolveForwardCollectorUniverseSpecs(previewFrozen);

    const creds = await (deps.resolveKisCredentials ?? resolveReadOnlyKisCredentials)();
    let collected: DualBarCollectionReport;
    try {
      const lockHandle = await acquireLock({
        lockPath: kisLockPath,
        timeoutMs: lockTimeoutMs,
      });
      lockAcquisitionCount += 1;
      lastLockedInode = { dev: lockHandle.dev, ino: lockHandle.ino };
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
        });
      } finally {
        await lockHandle.release();
      }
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
          recordedAtKstIso: kst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount,
          lastLockedInode,
          resyncedCodes: [],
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

    kisHttpCallCounts = collected.httpCallCounts;
    resyncedCodes = collected.resyncedCodes;
    const kisTotalCalls = Object.values(kisHttpCallCounts).reduce((a, b) => a + b, 0);

    const corporateActions = loadMergedForwardCorporateActionsReadOnly({
      ledgerDir: paths.ledgerDir,
      corporateActionsSqlitePath: options.corporateActionsSqlitePath,
    });

    const boot = bootstrapForwardPaperRun({
      ledgerDir: paths.ledgerDir,
      runId: options.runId ?? 'alpha-ab-v1-forward-paper',
      startedDate: evalDate,
      recordedAtIso: kst.normalizedKstIso,
      configInput: mergedConfigInput,
      initialSymbolsByCode: collected.symbolsByCode,
      corporateActions,
      exchangeNotice: options.exchangeNotice,
    });

    let witnessStatus: AlphaForwardPaperDailyBatchResult['witnessStatus'] =
      witnessEnabled ? 'retry_deferred' : 'disabled';
    let witnessReceipt: WitnessPublishReceipt | null = null;

    if (witnessEnabled && boot.initialIntentRecord) {
      const t0Intent = boot.initialIntentRecord;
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
      try {
        const receipt = await witnessTransport.publish(digest);
        appendForwardWitnessReceipt(paths.ledgerDir, {
          witnessReceiptId: receipt.witnessReceiptId,
          publishedAtIso: receipt.publishedAtIso,
          targetUrl: receipt.targetUrl,
          intentSeq: t0Intent.seq,
          intentSealSha256: t0Intent.recordSha256,
          signalDate: t0Intent.payload.signalDate,
          targetExecDate: t0Intent.payload.targetExecDate,
          digest,
        });
        recordForwardWitnessResult({
          ledgerDir: paths.ledgerDir,
          recordedAtIso: kst.normalizedKstIso,
          intentSeq: t0Intent.seq,
          outcome: { status: 'anchored', witnessReceiptId: receipt.witnessReceiptId },
        });
        clearPendingWitnessLocalState(paths.ledgerDir);
        witnessStatus = 'anchored';
        witnessReceipt = receipt;
      } catch (wErr) {
        writePendingWitnessLocalState(paths.ledgerDir, {
          intentSeq: t0Intent.seq,
          gitCommitSha,
          lastFailureReason: wErr instanceof Error ? wErr.message : String(wErr),
          lastAttemptAtIso: kst.normalizedKstIso,
        });
        witnessStatus = 'retry_deferred';
      }
    }

    const backup = runSnapshotAndBackup(evalDate);
    const afterVerify = verifyForwardPaperChain(paths.ledgerDir);

    return {
      ok: true,
      exitCode: 0,
      code: 'BOOTSTRAPPED_AND_SEALED',
      mode: 'bootstrap',
      evalDate,
      recordedAtKstIso: kst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts,
      kisTotalHttpCalls: kisTotalCalls,
      lockAcquisitionCount,
      lastLockedInode,
      resyncedCodes,
      witnessStatus,
      witnessReceipt,
      consecutiveWitnessMissing:
        afterVerify.state?.consecutiveWitnessMissing ?? 0,
      lifecycleStatus: afterVerify.state?.status ?? 'active',
      backup,
      detail: `T_0(${evalDate}) 부트스트랩 및 첫 주문서 봉인 완료(configSha=${boot.configFreezeSha256.slice(0, 12)}).`,
    };
  }

  // ==========================================================================
  // B. `--run` / `--retry-witness`: 기존 정본 체인 무결성 및 멱등성·증인 마감 선점검
  // ==========================================================================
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
      recordedAtKstIso: kst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts: {},
      kisTotalHttpCalls: 0,
      lockAcquisitionCount: 0,
      lastLockedInode: null,
      resyncedCodes: [],
      witnessStatus: 'not_applicable',
      witnessReceipt: null,
      consecutiveWitnessMissing: 0,
      lifecycleStatus: 'empty',
      backup: null,
      detail: `원장('${paths.ledgerDir}')이 아직 부트스트랩되지 않았습니다(--bootstrap --t0 <YYYY-MM-DD> 선행 필요).`,
    };
  }

  const savedPendingWitness = readPendingWitnessLocalState(paths.ledgerDir);

  // B-1) 이전 봉인 주문서의 외부 증인 마감(targetExecDate 08:30 KST) 도과 여부 선확정 (`n3`)
  if (witnessEnabled) {
    const unanchoredBefore = findUnanchoredLatestIntentDigest({
      records: verified.records,
      state: verified.state,
      fallbackGitCommitSha: gitCommitSha,
      savedPending: savedPendingWitness,
      forbiddenSecrets: [effectiveWitnessToken],
    });
    if (
      unanchoredBefore &&
      hasWitnessDeadlineExpired({
        targetExecDate: unanchoredBefore.intentRecord.payload.targetExecDate,
        todayKst: kst.todayKst,
        nowKstMinutes: kst.nowKstMinutes,
      })
    ) {
      const reason =
        savedPendingWitness?.intentSeq === unanchoredBefore.intentRecord.seq
          ? `마감(${unanchoredBefore.intentRecord.payload.targetExecDate} 08:30 KST) 초과: ${savedPendingWitness.lastFailureReason}`
          : `마감(${unanchoredBefore.intentRecord.payload.targetExecDate} 08:30 KST)까지 외부 증인 미게시`;
      const missRes = recordForwardWitnessResult({
        ledgerDir: paths.ledgerDir,
        recordedAtIso: kst.normalizedKstIso,
        intentSeq: unanchoredBefore.intentRecord.seq,
        outcome: { status: 'missing', failureReason: reason },
      });
      clearPendingWitnessLocalState(paths.ledgerDir);
      const missBackup = runSnapshotAndBackup(
        unanchoredBefore.intentRecord.payload.signalDate,
      );
      verified = verifyForwardPaperChain(paths.ledgerDir);

      if (missRes.pausedByWitnessOutage || verified.state?.status === 'paused_witness_outage') {
        return {
          ok: false,
          exitCode: 1,
          code: 'PAUSED_WITNESS_OUTAGE',
          mode: options.mode,
          evalDate,
          recordedAtKstIso: kst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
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
    if (options.mode !== 'retry-witness' || state.status !== 'paused_witness_outage') {
      return {
        ok: false,
        exitCode: 1,
        code:
          state.status === 'paused_witness_outage'
            ? 'PAUSED_WITNESS_OUTAGE'
            : 'SKIPPED_INACTIVE_LIFECYCLE',
        mode: options.mode,
        evalDate,
        recordedAtKstIso: kst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount: 0,
        lastLockedInode: null,
        resyncedCodes: [],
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
          allowReanchorMissing: isExplicitOperatorRetry,
        })
      : null;

    if (
      pendingWitness &&
      timeGuard.allowWitnessRetry &&
      (isExplicitOperatorRetry ||
        !hasWitnessDeadlineExpired({
          targetExecDate: pendingWitness.intentRecord.payload.targetExecDate,
          todayKst: kst.todayKst,
          nowKstMinutes: kst.nowKstMinutes,
        }))
    ) {
      try {
        const receipt = await witnessTransport.publish(pendingWitness.digest);
        appendForwardWitnessReceipt(paths.ledgerDir, {
          witnessReceiptId: receipt.witnessReceiptId,
          publishedAtIso: receipt.publishedAtIso,
          targetUrl: receipt.targetUrl,
          intentSeq: pendingWitness.intentRecord.seq,
          intentSealSha256: pendingWitness.intentRecord.recordSha256,
          signalDate: pendingWitness.intentRecord.payload.signalDate,
          targetExecDate: pendingWitness.intentRecord.payload.targetExecDate,
          digest: pendingWitness.digest,
        });
        recordForwardWitnessResult({
          ledgerDir: paths.ledgerDir,
          recordedAtIso: kst.normalizedKstIso,
          intentSeq: pendingWitness.intentRecord.seq,
          outcome: { status: 'anchored', witnessReceiptId: receipt.witnessReceiptId },
        });
        clearPendingWitnessLocalState(paths.ledgerDir);
        const backup = runSnapshotAndBackup(
          pendingWitness.intentRecord.payload.signalDate,
        );
        const refreshed = verifyForwardPaperChain(paths.ledgerDir);
        return {
          ok: true,
          exitCode: 0,
          code: 'WITNESS_RETRY_ANCHORED',
          mode: options.mode,
          evalDate,
          recordedAtKstIso: kst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
          witnessStatus: 'anchored',
          witnessReceipt: receipt,
          consecutiveWitnessMissing:
            refreshed.state?.consecutiveWitnessMissing ?? 0,
          lifecycleStatus: refreshed.state?.status ?? 'active',
          backup,
          detail: `보조 슬롯에서 미게시 외부 증인 다이제스트(intentSeq=${pendingWitness.intentRecord.seq}) 재전송 및 영수증 봉인에 성공했습니다(KIS 호출·잠금 0건).`,
        };
      } catch (retryErr) {
        const reason =
          retryErr instanceof Error ? retryErr.message : String(retryErr);
        writePendingWitnessLocalState(paths.ledgerDir, {
          intentSeq: pendingWitness.intentRecord.seq,
          gitCommitSha: pendingWitness.digest.gitCommitSha,
          lastFailureReason: reason,
          lastAttemptAtIso: kst.normalizedKstIso,
        });
        return {
          ok: true,
          exitCode: 0,
          code: 'WITNESS_RETRY_DEFERRED',
          mode: options.mode,
          evalDate,
          recordedAtKstIso: kst.normalizedKstIso,
          ledgerDir: paths.ledgerDir,
          kisHttpCallCounts: {},
          kisTotalHttpCalls: 0,
          lockAcquisitionCount: 0,
          lastLockedInode: null,
          resyncedCodes: [],
          witnessStatus: 'retry_deferred',
          witnessReceipt: null,
          consecutiveWitnessMissing: state.consecutiveWitnessMissing,
          lifecycleStatus: state.status,
          backup: null,
          detail: `외부 증인 보조 재시도가 일시 실패하여 로컬 봉인 원장을 보존하고 차기 슬롯으로 연기합니다(${reason}).`,
        };
      }
    }

    return {
      ok: true,
      exitCode: 0,
      code: 'IDEMPOTENT_NOOP',
      mode: options.mode,
      evalDate,
      recordedAtKstIso: kst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts: {},
      kisTotalHttpCalls: 0,
      lockAcquisitionCount: 0,
      lastLockedInode: null,
      resyncedCodes: [],
      witnessStatus: witnessEnabled ? 'anchored' : 'disabled',
      witnessReceipt: null,
      consecutiveWitnessMissing: state.consecutiveWitnessMissing,
      lifecycleStatus: state.status,
      backup: null,
      detail: `평가일(${evalDate}) 정산·봉인 및 외부 증인이 이미 완료되어 KIS 호출·잠금 0건으로 즉시 종료합니다.`,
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
      recordedAtKstIso: kst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts: {},
      kisTotalHttpCalls: 0,
      lockAcquisitionCount: 0,
      lastLockedInode: null,
      resyncedCodes: [],
      witnessStatus: 'not_applicable',
      witnessReceipt: null,
      consecutiveWitnessMissing: state.consecutiveWitnessMissing,
      lifecycleStatus: state.status,
      backup: null,
      detail: `익일 정산 복구 마감(08:00 KST)이 경과하여 신규 시세 수집·정산이 거부되었습니다.`,
    };
  }

  // ==========================================================================
  // C. 시세 수집 구간 단독 `flock` 획득 -> 이중 시세 수집 -> 즉시 잠금 해제
  // ==========================================================================
  const frozenConfig: FrozenAlphaForwardPaperConfig = state.frozenConfig;
  const extraHeldSpecs = collectExtraHeldSpecsFromState(state);
  const universeSpecs = resolveForwardCollectorUniverseSpecs(
    frozenConfig,
    extraHeldSpecs,
  );
  const creds = await (deps.resolveKisCredentials ?? resolveReadOnlyKisCredentials)();

  let collected: DualBarCollectionReport;
  try {
    const lockHandle = await acquireLock({
      lockPath: kisLockPath,
      timeoutMs: lockTimeoutMs,
    });
    lockAcquisitionCount += 1;
    lastLockedInode = { dev: lockHandle.dev, ino: lockHandle.ino };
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
      });
    } finally {
      await lockHandle.release();
    }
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
        recordedAtKstIso: kst.normalizedKstIso,
        ledgerDir: paths.ledgerDir,
        kisHttpCallCounts: {},
        kisTotalHttpCalls: 0,
        lockAcquisitionCount,
        lastLockedInode,
        resyncedCodes: [],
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

  kisHttpCallCounts = collected.httpCallCounts;
  resyncedCodes = collected.resyncedCodes;
  const kisTotalCalls = Object.values(kisHttpCallCounts).reduce((a, b) => a + b, 0);

  // ==========================================================================
  // D. 기업행위 병합 -> 순차 Catch-Up 정산·봉인 -> 외부 증인 게시 -> SQLite & 60일 백업
  // ==========================================================================
  const corporateActions = loadMergedForwardCorporateActionsReadOnly({
    ledgerDir: paths.ledgerDir,
    corporateActionsSqlitePath: options.corporateActionsSqlitePath,
  });

  const catchUpRes = catchUpForwardPaperThroughDate({
    ledgerDir: paths.ledgerDir,
    targetEvalDate: evalDate,
    recordedAtIso: kst.normalizedKstIso,
    symbolsByCode: collected.symbolsByCode,
    corporateActions,
    expectedConfig: frozenConfig,
    exchangeNotice: options.exchangeNotice,
    forceMissedSealHoldOnPendingDeadlineExceeded:
      options.forceHoldOnPendingDeadlineExceeded,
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
      recordedAtKstIso: kst.normalizedKstIso,
      ledgerDir: paths.ledgerDir,
      kisHttpCallCounts,
      kisTotalHttpCalls: kisTotalCalls,
      lockAcquisitionCount,
      lastLockedInode,
      resyncedCodes,
      witnessStatus: 'not_applicable',
      witnessReceipt: null,
      consecutiveWitnessMissing:
        afterHoldCheck.state?.consecutiveWitnessMissing ?? 0,
      lifecycleStatus: 'corp_action_pending',
      backup: partialBackup,
      detail: `미검증 기업행위 의심 종목(${finalStep.pendingCorporateActions.map((s) => s.code).join(', ')})이 감지되어 정산·봉인을 Fail-Closed 보류했습니다.`,
    };
  }

  let witnessStatus: AlphaForwardPaperDailyBatchResult['witnessStatus'] =
    witnessEnabled ? 'not_applicable' : 'disabled';
  let witnessReceipt: WitnessPublishReceipt | null = null;

  if (witnessEnabled && finalStep.intentRecord) {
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

    try {
      const receipt = await witnessTransport.publish(digest);
      appendForwardWitnessReceipt(paths.ledgerDir, {
        witnessReceiptId: receipt.witnessReceiptId,
        publishedAtIso: receipt.publishedAtIso,
        targetUrl: receipt.targetUrl,
        intentSeq: finalStep.intentRecord.seq,
        intentSealSha256: finalStep.intentRecord.recordSha256,
        signalDate: finalStep.intentRecord.payload.signalDate,
        targetExecDate: finalStep.intentRecord.payload.targetExecDate,
        digest,
      });
      recordForwardWitnessResult({
        ledgerDir: paths.ledgerDir,
        recordedAtIso: kst.normalizedKstIso,
        intentSeq: finalStep.intentRecord.seq,
        outcome: { status: 'anchored', witnessReceiptId: receipt.witnessReceiptId },
      });
      clearPendingWitnessLocalState(paths.ledgerDir);
      witnessStatus = 'anchored';
      witnessReceipt = receipt;
    } catch (wErr) {
      // n3: 외부 증인 장애 시 이미 봉인된 로컬 원장은 절대 롤백하지 않고 다음 보조 슬롯(19:30 / 21:00 / 07:10)으로 재시도를 예약한다.
      const reason = wErr instanceof Error ? wErr.message : String(wErr);
      writePendingWitnessLocalState(paths.ledgerDir, {
        intentSeq: finalStep.intentRecord.seq,
        gitCommitSha,
        lastFailureReason: reason,
        lastAttemptAtIso: kst.normalizedKstIso,
      });
      witnessStatus = 'retry_deferred';
    }
  }

  const backup = runSnapshotAndBackup(finalStep.evalDate);
  const finalVerified = verifyForwardPaperChain(paths.ledgerDir);

  const outcomeCode: ForwardBatchOutcomeCode =
    finalStep.status === 'SETTLED_AND_HALTED'
      ? 'SETTLED_AND_HALTED'
      : finalStep.status === 'SETTLED_AND_PAUSED'
        ? 'SETTLED_AND_PAUSED'
        : finalStep.status === 'COMPLETED_244D'
          ? 'COMPLETED_244D'
          : 'SETTLED_AND_SEALED';

  return {
    ok: outcomeCode === 'SETTLED_AND_SEALED' || outcomeCode === 'COMPLETED_244D',
    exitCode:
      outcomeCode === 'SETTLED_AND_SEALED' || outcomeCode === 'COMPLETED_244D'
        ? 0
        : 1,
    code: outcomeCode,
    mode: options.mode,
    evalDate: finalStep.evalDate,
    recordedAtKstIso: kst.normalizedKstIso,
    ledgerDir: paths.ledgerDir,
    kisHttpCallCounts,
    kisTotalHttpCalls: kisTotalCalls,
    lockAcquisitionCount,
    lastLockedInode,
    resyncedCodes,
    witnessStatus,
    witnessReceipt,
    consecutiveWitnessMissing:
      finalVerified.state?.consecutiveWitnessMissing ?? 0,
    lifecycleStatus: finalVerified.state?.status ?? 'active',
    backup,
    detail: `평가일(${finalStep.evalDate}) 정산·봉인 및 백업 완료(outcome=${outcomeCode}, resynced=${resyncedCodes.length}종, witness=${witnessStatus}).`,
  };
}

// ============================================================================
// CLI 인자 파서 및 직접 진입점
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
  let nowKstIso: string | undefined;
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
    } else if (arg === '--now-kst') {
      nowKstIso = nextVal();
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
      nowKstIso,
      runId,
      pensionWhitelistFile,
      corporateActionsSqlitePath,
      witnessMode,
      witnessUrl,
      forceHoldOnPendingDeadlineExceeded,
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
          : 'DAILY_BATCH_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({ ok: false, errorCode: code, message })}\n`,
    );
    process.exitCode = 1;
  });
}
